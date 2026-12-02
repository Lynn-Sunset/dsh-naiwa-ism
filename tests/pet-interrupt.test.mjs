import test from 'node:test'
import assert from 'node:assert/strict'
import { petInterruptPolicy } from '../plugin/lib/pet-interrupt.js'

function fixture() {
  const hooks = {}, services = {}
  const policy = petInterruptPolicy({on:(name, fn) => { hooks[name] = fn }, get:key => services[key]})
  const message = {id:'m', role:'user', source:{kind:'user', rpcId:'r'}, content:[{type:'text', text:'New direction'}]}
  const event = {seq:5, type:'agent/inbox/spliced', data:{target:'next-step', inserted:[message]}}
  const agent = {status:'running', session:{id:'main', seq:5}, inbox:{nextStep:[], nextTurn:[]},
    cancel() { throw new Error('unexpected cancellation') },
    followup() { throw new Error('unexpected continuation') }}
  const generation = new AbortController(), client = new AbortController()
  const request = () => hooks['agent/request']({agent, turn:1, step:1, signal:generation.signal}, () => {})
  const frame = data => hooks['agent/assistant-stream']({agent, frame:{attemptId:'a', ...data}})
  const start = () => { request(); frame({type:'start', turn:1, step:1}) }
  const prepare = (id = 'r') => policy.prepare(agent, id)
  const admit = () => { agent.inbox.nextStep.push(message); agent.session.seq++ }
  const review = () => policy.review(agent, 'r', event, message, client.signal)
  const f = {agent, message, event, generation, client, services, start, frame, prepare, admit, review, closed:0, flushes:0}
  services.sessions = {async flush() { f.flushes++; return true }}
  services.sessionPersistence = {async open() {
    return {read:async () => ({events:[structuredClone(event)]}), close() { f.closed++ }}
  }}
  return f
}

const refusal = [
  ['存档服务缺失', f => { delete f.services.sessionPersistence }, 'checkpoint'],
  ['没有存档监听器', f => { f.services.sessions.flush = async () => false }, 'checkpoint'],
  ['存档写入失败', f => { f.services.sessions.flush = async () => { throw Error('disk full') } }, 'checkpoint'],
  ['读回的指令不匹配', f => {
    const foreign = structuredClone(f.event)
    foreign.data.inserted[0].content[0].text = 'Other instruction'
    f.services.sessionPersistence.open = async () => ({read:async () => ({events:[foreign]}), close() { f.closed++ }})
  }, 'checkpoint'],
  ['另有用户输入排队', f => f.agent.inbox.nextTurn.push({id:'another prompt'}), 'changed'],
  ['共享会话访客插话', f => { f.message.source.principal = {kind:'guest'} }, 'changed'],
  ['存档期间队列被编辑', f => {
    f.services.sessions.flush = async () => {
      f.agent.inbox.nextStep = [{...f.message, content:[{type:'text', text:'Edited'}]}]
      return true
    }
  }, 'changed'],
  ['存档期间模型开始调用工具', f => {
    f.services.sessions.flush = async () => {
      f.frame({type:'chunk', chunk:{type:'tool-call-delta'}})
      return true
    }
  }, 'changed'],
  ['存档期间目标启动', f => {
    f.services.sessions.flush = async () => {
      f.services.goals = {get:() => ({phase:'active'})}
      return true
    }
  }, 'goal'],
]

for (const [name, change, expected] of refusal) test('自动插话等待下一步：' + name, async () => {
  const f = fixture()
  f.start(); f.prepare(); f.admit(); change(f)
  assert.equal(await f.review(), expected)
  if (name === '读回的指令不匹配') assert.equal(f.closed, 1)
  assert.equal(f.generation.signal.aborted, false)
})

test('已存档的旧插话和未从桌宠准备的输入不能触发中断', async () => {
  const f = fixture()
  f.start(); f.admit()
  assert.equal(await f.review(), 'unknown')
  f.prepare()
  assert.equal(await f.review(), 'unknown')
  assert.equal(f.flushes, 0)
})

test('正在执行目标或宿主尚未观察到本次生成时，保留原生插话', async () => {
  for (const mode of ['goal', 'unknown', 'idle']) {
    const f = fixture()
    if (mode === 'goal') { f.start(); f.services.goals = {get:() => ({phase:'active'})} }
    if (mode === 'idle') f.agent.status = 'idle'
    f.prepare(); f.admit()
    assert.equal(await f.review(), mode)
    assert.equal(f.flushes, 0)
  }
})

test('客户端退出时结束存档等待，迟到的成功结果不能触发中断', async () => {
  const f = fixture()
  const release = Promise.withResolvers()
  f.services.sessions.flush = () => release.promise
  f.start(); f.prepare(); f.admit()
  const pending = f.review()
  f.client.abort()
  assert.equal(await pending, 'checkpoint')
  release.resolve(true)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.generation.signal.aborted, false)
  assert.equal(f.closed, 0)
})
