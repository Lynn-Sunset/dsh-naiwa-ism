import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { petChatRoute } from '../plugin/lib/pet-chat.js'

// Point DSH_SOURCE at a built Harness checkout to exercise its actual loop and JSONL archive.
const cases = [
  ['DSH 中断模型后，同一会话实际按已存档的插话继续且只消费一次', false],
  ['DSH 工具执行途中插话，工具完成后同一轮的下一步接到指令', true],
]
for (const [label, duringTool] of cases) test(label, {skip:!process.env.DSH_SOURCE, timeout:10000}, async t => {
  const resolve = createRequire(join(process.env.DSH_SOURCE, 'packages/session/session-checkpoint-policy/package.json')).resolve
  const load = name => import(pathToFileURL(resolve('@deepseek-ai/' + name)).href)
  const [{Context}, {mountAgentLoopTestDependencies}, {default:AgentLoop}, jsonl, {LlmAdapter, createUserMessage}] =
    await Promise.all(['cordis','dsh-agent-loop-testkit','dsh-agent-loop','dsh-session-persistence-jsonl','dsh-llm'].map(load))
  const dir = await mkdtemp(join(tmpdir(), 'naiwa-dsh-steer-'))
  const ctx = new Context()
  const ready = Promise.withResolvers(), releaseTool = Promise.withResolvers()
  let agent
  t.after(async () => {
    releaseTool.resolve()
    agent?.cancel({kind:'user'})
    await agent?.whenIdle()
    await ctx.fiber.dispose()
    await rm(dir, {recursive:true, force:true})
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, {agents:[]})
  await ctx.plugin(jsonl, {root:dir, compression:'none'})
  let toolCompleted = false
  ctx.tools.register({
    name:'test_operation', description:'Wait for the test to release this operation.', parameters:{},
    output:{schema:{type:'null'}, render:() => []},
    async execute(_args, {signal}) {
      ready.resolve()
      await releaseTool.promise
      signal.throwIfAborted()
      toolCompleted = true
      return null
    },
  })
  const requests = []
  class Adapter extends LlmAdapter {
    async *stream(options) {
      requests.push(options)
      if (duringTool && requests.length === 1) {
        yield {type:'block-start', index:0, blockType:'tool-call'}
        yield {type:'block-end', index:0, block:{type:'tool-call', id:'call-1', name:'test_operation', arguments:'{}'}}
        yield {type:'finish', reason:{kind:'tool-calls'}}
        return
      }
      yield {type:'block-start', index:0, blockType:'text'}
      if (requests.length === 1) {
        yield {type:'text-delta', index:0, text:'Working'}
        ready.resolve()
        await new Promise(resolve => options.signal.addEventListener('abort', resolve, {once:true}))
        options.signal.throwIfAborted()
      }
      yield {type:'text-delta', index:0, text:'New direction'}
      yield {type:'block-end', index:0, block:{type:'text', text:'New direction'}}
      yield {type:'finish', reason:{kind:'stop'}}
    }
  }
  ctx.llm.registerAdapter(['test'], new Adapter())
  const sessionId = 'pet-steering'
  ;({agent} = await ctx.agents.create({sessionId, agentOptions:{provider:'test', model:'test'}}))
  const file = join(dir, 'pet.sqlite')
  const route = petChatRoute({on:ctx.on.bind(ctx), get:ctx.get.bind(ctx),
    sessionController:{resolveAgent:async () => ({agent})}}, file)
  const requestId = 'r1'
  const post = async body => (await route.fetch(new Request('http://localhost' + route.path, {method:'POST',
    headers:{'content-type':'application/json'}, body:JSON.stringify({sessionId, requestId, ...body})}))).json()
  const message = (text, rpcId) => createUserMessage({content:[{type:'text', text}], source:{kind:'user', rpcId}})
  agent.followup(message('Original task', 'initial'))
  await ready.promise
  assert.equal((await post({mode:'relay-prepare'})).kind, 'success')
  agent.steer(message('Check Windows first', requestId))
  const receipt = {mode:'relay-receipt', autoInterrupt:true, language:'en', question:'Tell it to check Windows first'}
  const [first, retry] = await Promise.all([post(receipt), post(receipt)])
  assert.match(first.text, duringTool ? /Waiting for the next step: this step involves a tool/ : /generation was interrupted/)
  assert.deepEqual(first, retry)
  if (duringTool) {
    assert.equal(toolCompleted, false)
    releaseTool.resolve()
  }
  await agent.whenIdle()
  assert.equal(requests.length, 2)
  const delivered = requests[1].messages.filter(m => m.source?.rpcId === requestId)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].content[0].text, 'Check Windows first')
  const events = agent.session.snapshotEvents()
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.rpcId === requestId).length, 1)
  assert.equal(events.filter(e => e.type === 'turn/end').length, duringTool ? 1 : 2)
  assert.equal(toolCompleted, duringTool)
  if (duringTool) assert.ok(events.some(e => e.type === 'tool/result' && !e.data.error))
  assert.deepEqual(await post(receipt), first)
})
