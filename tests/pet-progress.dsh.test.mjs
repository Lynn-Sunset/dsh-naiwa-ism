import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { petChatRoute } from '../plugin/lib/pet-chat.js'

test('DSH 快照在消息提交后才提供思考，读取进度不会向主会话追加事件', {
  skip:!process.env.DSH_SOURCE, timeout:15000,
}, async t => {
  const resolve = createRequire(join(process.env.DSH_SOURCE, 'packages/session/session-checkpoint-policy/package.json')).resolve
  const load = name => import(pathToFileURL(resolve('@deepseek-ai/' + name)).href)
  const [{Context}, {mountAgentLoopTestDependencies}, {default:AgentLoop}, jsonl, {LlmAdapter, createUserMessage}] =
    await Promise.all(['cordis','dsh-agent-loop-testkit','dsh-agent-loop','dsh-session-persistence-jsonl','dsh-llm'].map(load))
  const dir = await mkdtemp(join(tmpdir(),'naiwa-dsh-snapshot-'))
  const ctx = new Context()
  const ready = Promise.withResolvers(), release = Promise.withResolvers()
  let agent
  t.after(async () => {
    release.resolve()
    agent?.cancel({kind:'user'})
    await agent?.whenIdle()
    await ctx.fiber.dispose()
    await rm(dir,{recursive:true,force:true})
  })
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop,{agents:[]})
  await ctx.plugin(jsonl,{root:dir,compression:'none'})
  const inputs = []
  let finishDuringReply = false
  class Adapter extends LlmAdapter {
    async *stream(options) {
      const pet = options.system?.startsWith('你是奶蛙')
      if (pet) {
        inputs.push(options.messages.at(-1).content[0].text)
        if (finishDuringReply) {
          release.resolve()
          await agent.whenIdle()
        }
      }
      else {
        yield {type:'block-start',index:0,blockType:'reasoning'}
        yield {type:'reasoning-delta',index:0,text:'DSH_SAVED_BLOCK'}
        yield {type:'block-end',index:0,block:{type:'reasoning',text:'DSH_SAVED_BLOCK'}}
        ready.resolve()
        await release.promise
      }
      const index = pet ? 0 : 1
      const text = pet ? 'Progress summary' : 'MAIN_TEXT'
      yield {type:'block-start',index,blockType:'text'}
      yield {type:'text-delta',index,text}
      yield {type:'block-end',index,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  ctx.llm.registerAdapter(['deepseek-mock'],new Adapter())
  const sessionId = 'pet-snapshot'
  ;({agent} = await ctx.agents.create({sessionId,agentOptions:{provider:'deepseek-mock',model:'mock'}}))
  const route = petChatRoute({on:ctx.on.bind(ctx), get:ctx.get.bind(ctx),
    sessionController:{resolveAgent:async () => ({agent})}},join(dir,'pet.sqlite'))
  const check = async () => (await route.fetch(new Request('http://localhost'+route.path,{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify({sessionId,mode:'progress',question:'进度？'})}))).json()
  agent.followup(createUserMessage({content:[{type:'text',text:'Main task'}],source:{kind:'user',rpcId:'initial'}}))
  await ready.promise
  assert.deepEqual(inputs,[])
  const during = await check()
  assert.equal(during.kind,'success',during.text)
  assert.equal(during.reasoningCount,0)
  assert.doesNotMatch(inputs[0],/DSH_SAVED_BLOCK/)
  assert.equal(during.progressUpdate,undefined)
  finishDuringReply = true
  const racing = await check()
  finishDuringReply = false
  assert.equal(racing.kind,'success',racing.text)
  assert.equal(racing.reasoningCount,0)
  assert.match(racing.progressUpdate,/本轮已结束/)
  assert.doesNotMatch(JSON.stringify(racing),/DSH_SAVED_BLOCK|MAIN_TEXT/)
  assert.equal(inputs.length,2)
  assert.equal(await ctx.sessions.flush(agent.session),true)
  const before = agent.session.seq
  const after = await check()
  assert.equal(after.reasoningCount,1)
  assert.equal(agent.session.seq,before)
  assert.equal(after.progressUpdate,undefined)
  assert.match(inputs[2],/DSH_SAVED_BLOCK/)
  assert.match(inputs[2],/MAIN_TEXT/)
  assert.doesNotMatch(JSON.stringify(after),/DSH_SAVED_BLOCK/)
})
