import test from 'node:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'

function temporaryMemory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'naiwa-memory-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'pet.sqlite')
}
import assert from 'node:assert/strict'
import { petChatRoute } from '../plugin/lib/pet-chat.js'
import { recheckProgress, savedReasoning, sessionActivity } from '../plugin/lib/pet-progress.js'

function petChatCommand(ctx, file) {
  let current
  const route = petChatRoute({...ctx, sessionController: {resolveAgent: async id => ({agent: current?.session.id === id ? current : undefined})}}, file)
  return {async handler({agent, rawInput}) {
    current = agent
    const request = new Request('http://localhost' + route.path, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({sessionId: agent.session.id, ...JSON.parse(rawInput)})})
    return (await route.fetch(request)).json()
  }}
}

test('闲聊与看进度都读取当前会话的近期活动，切换会话不带入旧记录', async t => {
  const requests = []
  let reads = 0
  const command = petChatCommand({ llm: { async *stream(request) {
    requests.push(request)
    yield { type: 'text-delta', text: '在呢。' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } } }, temporaryMemory(t))
  const session = { id: 'one', seq:2, snapshotEvents() {
    reads++
    return [{type:'tool/result',data:{message:{callId:'test-1',content:[{type:'text',text:'68 tests passed'}]}}}, { type: 'assistant/message', data: { message: { content: [{type:'text', text:'代码已提交'}] } } }]
  } }
  const agent = { session, model: {current: () => ({provider:'deepseek-official', model:'deepseek-v4-flash'})} }
  const ask = (mode, question) => command.handler({agent, rawInput: JSON.stringify({mode, question})})
  assert.equal((await ask('chat','你好')).text, '在呢。')
  await ask('chat','还记得吗')
  assert.equal(reads, 2)
  assert.match(JSON.stringify(requests[1].messages), /68 tests passed/)
  assert.equal(requests[1].messages.length, 3)
  assert.deepEqual(requests[1].messages[1].source, {kind:'model', provider:'deepseek-official', model:'deepseek-v4-flash'})
  assert.ok(requests[1].messages[1].id)
  await ask('progress','到哪里了')
  assert.equal(reads, 3)
  assert.match(JSON.stringify(requests[2].messages), /代码已提交/)
  agent.session = {id:'two'}
  await ask('chat','另一个会话')
  assert.equal(requests[3].messages.length, 1)
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /68 tests passed|代码已提交/)
  assert.equal(requests[3].tools, undefined)
})


test('重新加载后用稳定会话 ID 恢复超过 64 轮，其他会话保持独立', async t => {
  const file = temporaryMemory(t)
  let last
  const ctx = {llm: {async *stream(request) {
    last = request.messages
    yield {type:'text-delta', text:'收到'}
    yield {type:'finish', reason:{kind:'stop'}}
  }}}
  function ask(command, id, question) {
    const agent = {session:{id}, model:{current:()=>({provider:'deepseek-official',model:'deepseek-v4-flash'})}}
    return command.handler({agent,rawInput:JSON.stringify({mode:'chat',question})})
  }
  const first = petChatCommand(ctx, file)
  for (let i = 0; i < 66; i++) assert.equal((await ask(first, 'project-a', '问题' + i)).kind, 'success')
  const restarted = petChatCommand(ctx, file)
  await ask(restarted, 'project-b', '你好')
  assert.equal(last.length, 1)
  await ask(restarted, 'project-a', '接着聊')
  assert.equal(last.length, 133)
  assert.equal(last[0].content[0].text, '问题0')
  assert.equal(last.at(-3).content[0].text, '问题65')
})


test('摘要失败不推进检查点；重试、再次压缩和重启均保留原文', async t => {
  const file = temporaryMemory(t)
  let fail = true
  let summaries = 0
  let last
  const llm = {
    resolveModelInfo: async () => ({context: {contextWindow: 4500}}),
    async *stream(request) {
      const compressing = request.system.startsWith('把先前摘要')
      if (compressing && fail) {
        yield {type:'finish', reason: {kind:'error', failure:{message:'offline'}}}
        return
      }
      if (compressing) summaries++
      else last = request.messages
      yield {type:'text-delta', text:compressing ? '喜欢蓝色单车' : '收到'}
      yield {type:'finish', reason:{kind:'stop'}}
    },
  }
  const agent = {session:{id:'persistent'},model:{current:()=>({provider:'deepseek-official', model:'deepseek-v4-flash'})}}
  let command = petChatCommand({llm}, file)
  const ask = question => command.handler({agent,rawInput:JSON.stringify({mode:'chat',question})})
  const db = () => new DatabaseSync(file, {readOnly:true})
  let i = 0
  const question = i => i + '我喜欢蓝色单车'.repeat(48)
  while (i < 20 && (await ask(question(i))).kind === 'success') i++
  assert.ok(i > 0 && i < 20)
  let probe = db()
  assert.equal(probe.prepare('SELECT count(*) AS n FROM turns').get().n, i)
  assert.equal(probe.prepare('SELECT count(*) AS n FROM summaries').get().n, 0)
  probe.close()
  fail = false
  for (; i < 24; i++) assert.equal((await ask(question(i))).kind, 'success')
  assert.ok(summaries > 1)
  command = petChatCommand({llm}, file)
  assert.equal((await ask('还记得吗')).kind, 'success')
  assert.match(last[0].content[0].text, /早期桌宠对话摘要.*|喜欢蓝色单车/)
  assert.equal(last.at(-3).content[0].text, question(23))
  probe = db()
  assert.equal(probe.prepare('SELECT count(*) AS n FROM turns').get().n, 25)
  assert.equal(probe.prepare('SELECT question FROM turns ORDER BY seq LIMIT 1').get().question, question(0))
  probe.close()
})

test('会话记录随模型窗口扩展，保留较早的活动并按时间排序', async t => {
  let input
  let contextWindow = 131072
  const command = petChatCommand({llm: {
    resolveModelInfo: async () => ({context: {contextWindow}}),
    async *stream(request) {
      input = request.messages.at(-1).content[0].text
      yield {type:'text-delta', text:'收到'}
      yield {type:'finish', reason:{kind:'stop'}}
    },
  }}, temporaryMemory(t))
  const events = Array.from({length:400}, (_, i) => ({
    type:'user/message', data:{content:[{type:'text', text:'event-' + i + ' ' + 'x'.repeat(60)}]},
  }))
  const agent = {session:{id:'long', snapshotEvents:() => events},
    model:{current:() => ({provider:'deepseek-official', model:'deepseek-v4-flash'})}}
  for (const mode of ['chat', 'progress']) {
    const reply = await command.handler({agent, rawInput:JSON.stringify({mode, question:'进度？'})})
    assert.equal(reply.kind, 'success')
    const ids = Array.from(input.matchAll(/event-(\d+) /g), m => Number(m[1]))
    assert.equal(ids.at(-1), 399)
    if (mode === 'chat') assert.deepEqual(ids, events.map((_, i) => i))
    else {
      assert.ok(ids[0] > 0)
      assert.deepEqual(ids, events.slice(ids[0]).map((_, i) => i + ids[0]))
    }
    contextWindow = 4096
  }
})

test('图片单独发送时使用宿主附件引用，纯文字模型给出可重试提示', async t => {
  const ref = {attachmentId:'test-image'}
  let parts, request, modalities = ['text', 'image']
  const store = {async admitPromptContent(input) { parts = input; return [{type:'image', attachment:ref}] }}
  const command = petChatCommand({get:key => key === 'attachments' ? store : undefined, llm:{
    resolveModelInfo:async () => ({inputModalities:modalities}),
    async *stream(input) {
      request = input
      yield {type:'text-delta', text:'看到了'}
      yield {type:'finish', reason:{kind:'stop'}}
    },
  }}, temporaryMemory(t))
  const agent = {session:{id:'image-session'}, model:{current:()=>({provider:'deepseek',model:'vision'})}}
  const image = {name:'screen.png', mediaType:'image/png', data:'aQ=='}
  const ask = () => command.handler({agent,rawInput:JSON.stringify({mode:'chat', question:'', image})})
  assert.equal((await ask()).kind,'success')
  assert.deepEqual(parts,[{type:'image', ...image}])
  assert.deepEqual(request.messages.at(-1).content.at(-1),{type:'image',attachment:ref})
  modalities = ['text']
  request = undefined
  assert.match((await ask()).text,/仅支持文字/)
  assert.equal(request,undefined)
})

test('实时查询只执行声明的联网工具，拒绝模型伪造的写文件调用', async t => {
  const searches = []
  const web = {searchReady:async () => true, fetchReady:async () => true,
    async search(request) {
      searches.push(request)
      return {content:'深圳：多云', sources:[]}
    },
    async fetch({url}) { return {url, statusCode:200, body:{content:'天气预报'}} },
  }
  let rounds = 0
  const command = petChatCommand({get:key => key === 'web' ? web : undefined,
    llm:{async *stream(request) {
      if (++rounds === 1) {
        assert.deepEqual(request.tools.map(t => t.name), ['web_search','web_fetch'])
        for (const [id,name,args] of [['1','web_search',{query:'深圳今日天气'}],['2','write_file',{path:'test'}],
          ['3','web_fetch',{url:'file:///local'}],['4','web_fetch',{url:'https://example.org/forecast'}]]) {
          yield {type:'block-end',block:{type:'tool-call', id, name, arguments:JSON.stringify(args)}}
        }
        yield {type:'finish',reason:{kind:'tool-calls'}}
      } else {
        const results = request.messages.slice(-4)
        assert.deepEqual(results.map(r => r.isError),[false,true,true,false])
        assert.match(results[0].content[0].text,/多云/)
        assert.match(results[3].content[0].text,/天气预报/)
        yield {type:'text-delta',text:'深圳多云'}
        yield {type:'finish',reason:{kind:'stop'}}
      }
    }}},temporaryMemory(t))
  const agent = {session:{id:'weather'},model:{current:()=>({provider:'deepseek',model:'vision'})}}
  const reply = await command.handler({agent,rawInput:JSON.stringify({mode:'chat',question:'深圳今天的天气？'})})
  assert.equal(reply.text,'深圳多云')
  assert.deepEqual(searches,[{query:'深圳今日天气',maxResults:5,llmProvider:'deepseek'}])
})

function petApi(ctx, file, events = []) {
  const route = petChatRoute({...ctx, sessionController:{resolveAgent:async id => ({agent:{
    session:{id, snapshotEvents:() => events}, model:{current:() => ({provider:'deepseek',model:'vision'})},
  }})}}, file)
  const url = 'http://localhost' + route.path
  const post = (body, stream) => route.fetch(new Request(url, {method:'POST', headers:{
    'Content-Type':'application/json', Accept:stream ? 'application/x-ndjson' : 'application/json',
  }, body:JSON.stringify({sessionId:'a', ...body})}))
  return {post, json:async body => (await post(body)).json(),
    preview:(seq, id) => route.fetch(new Request(url + '?sessionId=' + id + '&seq=' + seq))}
}

test('进度将已保存思考和实际结果分开，只将数量和工具证据返回给面板', async t => {
  const file = temporaryMemory(t)
  const events = [
    {seq:1,type:'user/message',data:{content:[{type:'text',text:'验证构建'}]}},
    {seq:2,type:'assistant/message',data:{turn:1,step:1,message:{role:'assistant',content:[
      {type:'reasoning',text:'SAVED_BLOCK_1'}, {type:'text',text:'准备构建'},
      {type:'reasoning',text:'SAVED_BLOCK_2'},
    ]}}},
    {seq:3,type:'tool/call',data:{turn:1,callId:'c',name:'shell',arguments:'{"command":"npm run build"}'}},
    {seq:4,type:'tool/result',data:{turn:1,callId:'c',message:{content:[
      {type:'text',text:'Missing module\n[exit code: 1]'}, {type:'reasoning',text:'TOOL_BLOCK'},
    ]}}},
  ]
  const calls = []
  const api = petApi({get:key => key === 'web' ? {searchReady:async()=>true} : undefined,
    llm:{async *stream(request) {
      calls.push(request)
      yield {type:'text-delta',text:'构建失败。'}
      yield {type:'finish',reason:{kind:'stop'}}
    }}}, file, events)
  const stream = await (await api.post({mode:'progress',question:'进度？'},true)).text()
  const frames = stream.trim().split('\n').map(JSON.parse)
  assert.equal(calls.length,1)
  const lastInput = calls[0].messages.at(-1).content[0].text
  assert.match(lastInput,/准备构建/)
  assert.match(lastInput,/Missing module/)
  assert.match(lastInput,/思考摘录.*\n.*SAVED_BLOCK_1.*\n.*SAVED_BLOCK_2/)
  assert.doesNotMatch(lastInput,/TOOL_BLOCK/)
  assert.match(calls[0].system,/区分计划和已完成/)
  assert.equal(calls[0].tools,undefined)
  assert.equal(frames.at(-1).reasoningCount,2)
  assert.equal(frames.at(-1).evidence[0].status,'failed')
  assert.doesNotMatch(stream,/SAVED_BLOCK|TOOL_BLOCK/)
  assert.equal((await api.post({mode:'log',seq:2})).status,404)
  assert.doesNotMatch((await api.json({mode:'log',seq:4})).text,/TOOL_BLOCK/)
  const history = await petApi({},file).json({mode:'history'})
  assert.equal(history.turns[0].reasoningCount,2)
  assert.doesNotMatch(JSON.stringify(history),/SAVED_BLOCK/)
  assert.ok(!readFileSync(file).includes('SAVED_BLOCK'))
})

test('询问主会话思路按需读取，闲聊、转达草稿和其他会话不附带思考摘录', async t => {
  const calls = []
  const command = petChatCommand({llm:{async *stream(request) {
    calls.push(request.messages.at(-1).content[0].text)
    yield {type:'text-delta',text:'{"instruction":"核对日志"}'}
    yield {type:'finish',reason:{kind:'stop'}}
  }}},temporaryMemory(t))
  let reads = 0
  const events = [{seq:10,type:'assistant/message',data:{message:{content:[{type:'reasoning',text:'ONLY_IN_ONE'}]}}}]
  const agent = {session:{id:'one',get seq(){return events.length},snapshotEvents() { reads++; return events.slice() }},
    model:{current:()=>({provider:'deepseek',model:'test'})}}
  const ask = (question,mode = 'chat') => command.handler({agent,rawInput:JSON.stringify({mode,question})})
  assert.equal((await ask('你好')).reasoningCount,undefined)
  assert.doesNotMatch(calls.at(-1),/ONLY_IN_ONE/)
  assert.equal((await ask('什么是思维链？')).reasoningCount,undefined)
  assert.doesNotMatch(calls.at(-1),/ONLY_IN_ONE/)
  for (const question of ['主 Agent 在想什么？','它为什么这么做？','What is the main agent thinking?']) {
    assert.equal((await ask(question)).reasoningCount,1)
    assert.match(calls.at(-1),/ONLY_IN_ONE/)
  }
  await ask('把刚才的讨论发给主会话','relay-draft')
  assert.doesNotMatch(calls.at(-1),/ONLY_IN_ONE/)
  assert.equal(reads,6)
  events.push({type:'turn/start',data:{turn:2}})
  assert.equal((await ask('进度？','progress')).reasoningCount,0)
  assert.doesNotMatch(calls.at(-1),/ONLY_IN_ONE/)
  agent.session = {id:'two',snapshotEvents:()=>[]}
  assert.equal((await ask('进度？','progress')).reasoningCount,0)
  assert.doesNotMatch(calls.at(-1),/ONLY_IN_ONE/)
})

test('流式汇报结束后只查一次增量，更新原工具卡片并单独保存提醒，原答不变', async t => {
  const file = temporaryMemory(t)
  const log = [
    {seq:0,type:'turn/start',data:{turn:1}},
    {seq:1,type:'tool/call',data:{turn:1,callId:'test',name:'run_tests',arguments:'{"command":"node --test"}'}},
  ]
  const reads = []
  const session = {id:'quick', get seq(){return log.length}, snapshotEvents(...range){
    reads.push(range)
    return log.slice(...range)
  }}
  const agent = {session,model:{current:()=>({provider:'deepseek',model:'flash'})}}
  let calls = 0
  const route = petChatRoute({sessionController:{resolveAgent:async()=>({agent})},llm:{async *stream(){
    calls++
    yield {type:'text-delta',text:'测试还在跑。'}
    log.push({seq:2,type:'tool/result',data:{turn:1,message:{toolCallId:'test',content:[
      {type:'text',text:'ℹ tests 8\nℹ pass 8\nℹ fail 0\n[exit code: 0]'},
    ]}}},{seq:3,type:'assistant/message',data:{turn:1,message:{content:[
      {type:'reasoning',text:'NEW_PRIVATE_BLOCK'}, {type:'text',text:'NEW_ANSWER_TEXT'},
    ]}}},{seq:4,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}})
    yield {type:'finish',reason:{kind:'stop'}}
  }}},file)
  const response = await route.fetch(new Request('http://localhost'+route.path,{method:'POST',
    headers:{'content-type':'application/json',accept:'application/x-ndjson'},
    body:JSON.stringify({sessionId:'quick',mode:'progress',question:'看进度'})}))
  const raw = await response.text()
  const frames = raw.trim().split('\n').map(JSON.parse)
  const done = frames.at(-1)
  assert.equal(calls,1)
  assert.deepEqual(reads,[[],[2,5]])
  assert.equal(frames.find(f=>f.type==='evidence').evidence[0].status,'running')
  assert.equal(frames.filter(f=>f.progressUpdate).length,1)
  assert.equal(done.type,'done')
  assert.equal(done.text,'测试还在跑。')
  assert.equal(done.reasoningCount,0)
  assert.match(done.progressUpdate,/run_tests #1.*进行中 → 已完成.*8 项通过，0 项失败.*本轮已结束/)
  assert.deepEqual(done.evidence.map(s=>[s.command,s.status,s.callSeq,s.resultSeq]),[['node --test','completed',1,2]])
  assert.doesNotMatch(raw,/NEW_PRIVATE_BLOCK|NEW_ANSWER_TEXT/)
  const history = await petApi({},file).json({mode:'history',sessionId:'quick'})
  assert.equal(history.turns.length,1)
  assert.equal(history.turns[0].reply,done.text)
  assert.equal(history.turns[0].progressUpdate,done.progressUpdate)
  assert.deepEqual(history.turns[0].evidence,done.evidence)
  assert.ok(!readFileSync(file).includes('NEW_PRIVATE_BLOCK'))
})

test('复查按轮次和调用编号匹配并行结果，并保留失败、新步骤及中断状态', () => {
  const call = (seq,turn,callId,name)=>({seq,type:'tool/call',data:{turn,callId,name,arguments:'{}'}})
  const result = (seq,turn,callId,text)=>({seq,type:'tool/result',data:{turn,callId,message:{content:[{type:'text',text}]}}})
  const before = [call(0,1,'a','compile'),call(1,1,'b','lint')]
  const check = delta=>recheckProgress({seq:before.length+delta.length,snapshotEvents:()=>delta},before.length,sessionActivity(before),'en')
  const update = check([result(2,1,'b','[exit code: 3]'),call(3,1,'c','fix')])
  assert.match(update.text,/lint #1 · running → failed \(exit 3\).*fix #3 · running/)
  assert.deepEqual(update.evidence.map(s=>[s.tool,s.status]),[['fix','running'],['lint','failed'],['compile','running']])
  const stopped = check([result(2,1,'a','[stopped: cancelled]'),{seq:3,type:'turn/end',data:{turn:1,reason:{kind:'aborted'}}}])
  assert.match(stopped.text,/compile #0 · running → interrupted.*main turn was interrupted/)
  assert.equal(stopped.evidence[1].status,'unconfirmed')
  const next = check([{seq:2,type:'turn/end',data:{turn:1,reason:{kind:'completed'}}},
    {seq:3,type:'turn/start',data:{turn:2}},call(4,2,'a','next'),result(5,2,'a','ok')])
  assert.match(next.text,/next #4 · finished.*new turn/)
  assert.doesNotMatch(next.text,/compile|running →/)
  assert.equal(check([result(2,1,'b','[still running after 3s]')]),undefined)
})

test('只检查最后 48 个新事件，内部事件和新增的思考块不触发提示', () => {
  const before = sessionActivity([])
  const reads = []
  const session = {seq:9000,snapshotEvents(start,end) {
    reads.push([start,end])
    return [{type:'step/start',data:{}},{type:'assistant/attempt',data:{}},{type:'request/header',data:{}},
      {type:'assistant/message',data:{message:{content:[{type:'reasoning',text:'PRIVATE'}]}}},
      {type:'assistant/message',data:{interrupted:true,message:{content:[{type:'text',text:'unfinished'}]}}}]
  }}
  assert.equal(recheckProgress(session,9000,before),undefined)
  assert.equal(recheckProgress(session,12,before),undefined)
  assert.deepEqual(reads,[[8952,9000]])
})

test('普通问进度与续答支持增量提示，闲聊不提醒，无序号宿主不把旧记录当作变化', async t => {
  const events = [{seq:10,type:'turn/start',data:{turn:1}}]
  let count = 0
  const api = petApi({llm:{async *stream(){
    count++
    if (count !== 2) events.push({type:'tool/call',data:{turn:1,callId:'t'+count,name:'op'+count,arguments:'{}'}})
    yield {type:'text-delta',text:'原答'}
    yield {type:'finish',reason:{kind:count===3?'max-tokens':'stop'}}
  }}},temporaryMemory(t),events)
  assert.equal((await api.json({mode:'chat',question:'你好'})).progressUpdate,undefined)
  assert.equal((await api.json({mode:'progress',question:'进度？'})).progressUpdate,undefined)
  const first = await api.json({mode:'chat',question:'主 Agent 在做什么？'})
  assert.match(first.progressUpdate,/op3.*进行中/)
  assert.equal(first.evidence,undefined)
  const more = await api.json({mode:'continue',seq:first.seq,question:'继续回答'})
  assert.match(more.progressUpdate,/op4.*进行中/)
  assert.doesNotMatch(more.progressUpdate,/op3/)
})

test('复查异常或会话被替换时保留成功答复，不读别的会话', async t => {
  const original = {id:'one',seq:0,snapshotEvents(start){
    if(start!=null) throw new Error('tail unavailable')
    return []
  }}
  const agent = {session:original,model:{current:()=>({provider:'deepseek',model:'test'})}}
  let otherReads=0
  const ask=petChatCommand({llm:{async *stream(){
    if(original.seq++>0) agent.session={id:'two',snapshotEvents(){otherReads++;return []}}
    yield {type:'text-delta',text:'原答'}
    yield {type:'finish',reason:{kind:'stop'}}
  }}},temporaryMemory(t))
  for(let i=0;i<2;i++){
    const reply=await ask.handler({agent,rawInput:JSON.stringify({mode:'progress',question:'看进度'})})
    assert.equal(reply.kind,'success')
    assert.equal(reply.text,'原答')
    assert.equal(reply.progressUpdate,undefined)
  }
  assert.equal(otherReads,0)
})

test('仅取最近三段已提交的模型思考，排除继承记录、其他角色、失败尝试与未完成的流', () => {
  const message = (seq,text) => ({seq,type:'assistant/message',data:{turn:2,step:seq,message:{content:[{type:'reasoning',text}]}}})
  const events = [
    message(1,'inherited'), message(2,'a'), message(3,'b'), message(4,'c'), message(5,'d'),
    {...message(6,'attempt'),type:'assistant/attempt'},
    {type:'assistant/message',data:{message:{role:'user',content:[{type:'reasoning',text:'user'}]}}},
    {type:'assistant/message',data:{interrupted:true,message:message(8,'interrupted').data.message}},
    {type:'assistant/message',data:{message:{content:[null,{type:'reasoning',text:'  '},{type:'reasoning',text:9},
      {type:'text',text:'visible'},{type:'redacted_thinking',text:'redacted'}],source:{replayState:{text:'opaque'}}},
      stream:[{type:'reasoning-delta',text:'delta'}]}},
  ]
  const read = (offset, source = events) => savedReasoning(source,offset,3072).map(line=>JSON.parse(line).text)
  assert.deepEqual(read(0),['b','c','d'])
  assert.deepEqual(read(4),['d'])
  assert.deepEqual(read(1,events.slice(0,1)),[])
  assert.deepEqual(read(0,[...events,{type:'user/message',data:{content:[{type:'reasoning',text:'user'}]}}]),[])
})

test('长思考按字节限制，窗口溢出重试保留工具结果，序号没变时只读取一次快照', async t => {
  const events = [
    {seq:5,type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'HEAD' + '长文\n"'.repeat(5000) + 'TAIL'}]}}},
    {seq:6,type:'tool/result',data:{turn:1,message:{isError:true,content:[{type:'text',text:'ERROR_EVIDENCE'}]}}},
  ]
  const cap = 200
  const short = savedReasoning(events,0,cap)
  assert.equal(short.length,1)
  assert.ok(Buffer.byteLength(short.join('\n')) <= cap)
  assert.match(JSON.parse(short[0]).text,/^HEAD[\s\S]+TAIL$/)
  const inputs = []
  let reads = 0
  const agent = {session:{id:'short',get seq(){return events.length},snapshotEvents(){reads++; return events.slice()}},
    model:{current:()=>({provider:'deepseek',model:'test'})}}
  const command = petChatCommand({llm:{resolveModelInfo:async()=>({context:{contextWindow:8192}}),
    async *stream({messages}) {
      inputs.push(messages.at(-1).content[0].text)
      if (inputs.length === 1) {
        yield {type:'finish',reason:{kind:'error',failure:{message:'context length exceeded'}}}
        return
      }
      yield {type:'text-delta',text:'有错误。'}
      yield {type:'finish',reason:{kind:'stop'}}
    }}},temporaryMemory(t))
  const result = await command.handler({agent,rawInput:JSON.stringify({mode:'progress',question:'进度？'})})
  assert.equal(result.kind,'success')
  assert.equal(result.reasoningCount,1)
  assert.equal(reads,1)
  assert.equal(inputs.length,2)
  for (const input of inputs) assert.match(input,/ERROR_EVIDENCE[\s\S]+HEAD[\s\S]+TAIL/)
  assert.ok(inputs[1].length < inputs[0].length)
})

test('小窗口中的长用户目标不会挤掉工具结果或导致看进度失败', async t => {
  let input
  const api = petApi({llm:{resolveModelInfo:async()=>({context:{contextWindow:4096}}),
    async *stream({messages}) {
      input = messages.at(-1).content[0].text
      yield {type:'text-delta',text:'构建已失败。'}
      yield {type:'finish',reason:{kind:'stop'}}
    }}},temporaryMemory(t),[
    {type:'user/message',data:{content:[{type:'text',text:'检查项目情况。'.repeat(100)}]}},
    {type:'assistant/message',data:{turn:1,message:{content:[{type:'reasoning',text:'思路。'.repeat(500)}]}}},
    {type:'tool/result',data:{turn:1,message:{content:[{type:'text',text:'x'.repeat(1200)+'\n[exit code: 1]'}]}}},
  ])
  const result = await api.json({mode:'progress',question:'看看这个项目目前做到了哪里？'})
  assert.equal(result.kind,'success')
  assert.equal(result.evidence[0].status,'failed')
  assert.match(input,/exit code: 1/)
  assert.equal(result.reasoningCount,1)
})

test('进度配对并行调用，保留末尾错误，按事件号读取完整原文', async t => {
  const events = []
  const call = (id, cmd) => events.push({seq:events.length, type:'tool/call',data:{
    turn:2, callId:id, name:'bash', arguments:JSON.stringify({command:cmd})}})
  const result = (id, text) => events.push({seq:events.length, type:'tool/result',data:{turn:2,
    message:{toolCallId:id, content:[{type:'text', text}]}}})
  call('build', 'npm run build')
  call('publish', 'npm publish')
  const output = 'packaging\n' + 'a'.repeat(1600) + 'middle-of-raw-log' + 'b'.repeat(1600) + '\nMissing LICENSE\n[exit code: 1]'
  result('publish', output)
  result('build', 'ok')
  call('watch', 'watch')
  let modelInput
  const api = petApi({llm:{async *stream({messages}) {
    modelInput = messages.at(-1).content[0].text
    yield {type:'text-delta',text:'发布失败。'}
    yield {type:'finish',reason:{kind:'stop'}}
  }}}, temporaryMemory(t), events)
  const answer = await api.json({mode:'progress', question:'进度？'})
  assert.equal(answer.kind,'success')
  assert.deepEqual(answer.evidence.map(s => [s.command,s.status,s.callSeq,s.resultSeq]), [
    ['watch','running',4,undefined], ['npm run build','completed',0,3], ['npm publish','failed',1,2],
  ])
  assert.match(modelInput,/Missing LICENSE/)
  assert.doesNotMatch(modelInput,/middle-of-raw-log/)
  assert.deepEqual((await api.json({mode:'history'})).turns[0].evidence,answer.evidence)
  assert.equal((await api.json({mode:'log', seq:2})).text,output)
  assert.equal((await api.json({mode:'log', seq:1})).text,'{"command":"npm publish"}')
  assert.equal((await api.post({mode:'log',seq:12})).status,404)
})

test('转达回执取自本会话的入箱消息，重试只存一轮，刷新后可见', async t => {
  const file = temporaryMemory(t)
  const admitted = {source:{kind:'user',rpcId:'r1'}, content:[{type:'text',text:'检查桌面端再改代码'}]}
  const events = [{type:'agent/inbox/spliced',data:{inserted:[admitted]}}]
  const api = petApi({}, file, events)
  const request = {mode:'relay-receipt',question:'告诉主会话：检查桌面端再改代码',requestId:'r1',language:'zh'}
  const receipt = await api.json(request)
  assert.equal(receipt.kind,'success')
  assert.match(receipt.text,/检查桌面端再改代码/)
  events.push({type:'user/message',data:admitted})
  assert.equal((await api.json(request)).seq,receipt.seq)
  const restored = petApi({}, file)
  const {turns} = await restored.json({mode:'history'})
  assert.deepEqual(turns,[{seq:receipt.seq,question:request.question,reply:receipt.text,steered:true}])
  assert.equal((await restored.post({...request,sessionId:'other'})).status,404)
  assert.equal((await restored.post({...request,requestId:'unknown'})).status,404)
})

test('按上下文整理插话时读取桌宠讨论和进度，草稿及澄清都不会当作已发送保存', async t => {
  let response = '先复现，再修复。', last
  const api = petApi({llm:{async *stream(request) {
    last = request
    yield {type:'text-delta',text:response}
    yield {type:'finish',reason:{kind:'stop'}}
  }}}, temporaryMemory(t), [{type:'assistant/message',data:{message:{content:[{type:'text',text:'已开始检查窗口。'}]}}}])
  await api.json({mode:'progress',question:'有何建议？'})
  const turn = {mode:'relay-draft',question:'把刚才的分析总结成一句发给主会话'}
  response = '{"instruction":"先复现桌面窗口问题。"}'
  assert.deepEqual(await api.json(turn),{kind:'success',text:'先复现桌面窗口问题。'})
  assert.match(JSON.stringify(last.messages),/先复现，再修复/)
  assert.match(JSON.stringify(last.messages),/已开始检查窗口/)
  assert.equal(last.tools,undefined)
  response = '{"clarification":"你要转达哪一条建议？"}'
  assert.deepEqual(await api.json(turn),{kind:'error',text:'你要转达哪一条建议？'})
  assert.equal((await api.json({mode:'history'})).turns.length,1)
})

test('截断标记可跨重启，续答仅限原会话的指定片段，支持再次截断和失败重试', async t => {
  const file = temporaryMemory(t)
  let finish = 'max-tokens', response = '第一段还没有', last, calls = 0
  const ctx = {llm:{async *stream({messages}) {
    calls++
    last = messages.at(-1).content[0].text
    yield {type:'text-delta', text:response}
    yield {type:'finish',reason:{kind:finish}}
  }}}
  let api = petApi(ctx,file)
  const first = await api.json({mode:'progress',question:'原问题：任务完成了吗？'})
  assert.equal(first.kind,'partial')
  assert.equal(first.text,response)
  api = petApi(ctx,file)
  const [saved] = (await api.json({mode:'history'})).turns
  assert.equal(saved.truncated,true)
  assert.equal(saved.continued,false)
  assert.equal(saved.reply,response)
  const more = {mode:'continue',question:'继续回答',seq:first.seq}
  assert.equal((await api.json({...more,sessionId:'b'})).kind,'error')
  assert.equal((await api.post({...more,seq:0})).status,400)
  assert.equal(calls,1)
  finish = 'stop'
  response = '普通闲聊'
  const other = await api.json({mode:'chat',question:'换个话题'})
  assert.equal((await api.json({...more,seq:other.seq})).kind,'error')
  finish = 'error'
  assert.equal((await api.json(more)).kind,'error')
  assert.equal((await api.json({mode:'history'})).turns[0].continued,false)
  finish = 'max-tokens'
  response = '结束，第二段也'
  const second = await api.json(more)
  assert.match(last,/原问题：任务完成了吗？/)
  assert.match(last,/第一段还没有/)
  assert.doesNotMatch(last,/普通闲聊/)
  assert.equal(second.kind,'partial')
  assert.equal((await api.json(more)).kind,'error')
  finish = 'stop'
  response = '结束了。'
  const third = await api.json({...more,seq:second.seq})
  assert.equal(third.kind,'success')
  assert.match(last,/原问题：任务完成了吗？/)
  assert.match(last,/结束，第二段也/)
  api = petApi(ctx,file)
  const {turns} = await api.json({mode:'history'})
  assert.deepEqual(turns.map(r => [r.reply, r.truncated, r.continued]),[
    [first.text,true,true], [other.text,undefined,undefined], [second.text,true,true], [third.text,undefined,undefined],
  ])
})

test('续答只引用原问题的图片，不会误用后来发送的图片', async t => {
  let last, finish = 'max-tokens'
  const attachments = {async admitPromptContent([image]) {
    return [{type:'image',attachment:{attachmentId:image.name,name:image.name,mediaType:image.mediaType}}]
  }}
  const api = petApi({get:key => key === 'attachments' ? attachments : undefined, llm:{async *stream({messages}) {
    last = messages.at(-1).content
    yield {type:'text-delta',text:'说明'}
    yield {type:'finish',reason:{kind:finish}}
  }}}, temporaryMemory(t))
  const send = name => api.json({mode:'chat',question:'看图',image:{name,mediaType:'image/png',data:'aQ=='}})
  const first = await send('old.png')
  const followup = await api.json({mode:'chat',question:'这张图右边呢？'})
  finish = 'stop'
  await send('new.png')
  for (const {seq} of [first,followup]) {
    assert.equal((await api.json({mode:'continue',seq,question:'继续回答'})).kind,'success')
    assert.equal(last.at(-1).attachment.attachmentId,'old.png')
  }
})

test('即使截断的转达草稿是合法 JSON，也不当成可以提交的指令', async t => {
  const api = petApi({llm:{async *stream() {
    yield {type:'text-delta',text:'{"instruction":"先重启"}'}
    yield {type:'finish',reason:{kind:'max-tokens'}}
  }}},temporaryMemory(t))
  const result = await api.json({mode:'relay-draft',question:'把讨论总结成一句发给主会话'})
  assert.equal(result.kind,'error')
  assert.equal((await api.json({mode:'history'})).turns.length,0)
})

test('旧库分页、重启后预览与引用原图、跨会话隔离，图片只接收一次', async t => {
  const file = temporaryMemory(t)
  const legacy = new DatabaseSync(file)
  legacy.exec(`CREATE TABLE turns(seq INTEGER PRIMARY KEY, session TEXT, question TEXT, reply TEXT,
    model TEXT, provider TEXT, message_id TEXT)`)
  for (let i = 0; i < 22; i++) legacy.prepare('INSERT INTO turns VALUES(NULL, ?, ?, ?, ?, ?, ?)')
    .run('a', 'old ' + i, 'old reply', 'vision', 'deepseek', String(i))
  legacy.close()
  let admissions = 0, lastParts
  const store = {
    async admitPromptContent([image]) {
      admissions++
      return [{type:'image',attachment:{attachmentId:image.name, name:image.name, mediaType:image.mediaType}}]
    },
    async readImage(ref) { return {data:Buffer.from(ref.name)} },
  }
  const ctx = {get:key => key === 'attachments' ? store : undefined, llm:{async *stream({messages}) {
    lastParts = messages.at(-1).content
    yield {type:'text-delta', text:'收到'}
    yield {type:'finish',reason:{kind:'stop'}}
  }}}
  let api = petApi(ctx,file)
  const send = name => api.json({mode:'chat',question:'',image:{name,mediaType:'image/png',data:'aQ=='}})
  const first = await send('first.png')
  const second = await send('second.png')
  api = petApi(ctx,file)
  const page = await api.json({mode:'history'})
  assert.equal(page.turns.length,20)
  assert.equal(page.turns.at(-2).imageName,'first.png')
  assert.equal(page.turns.at(-1).seq,second.seq)
  const older = await api.json({mode:'history',before:page.before})
  assert.deepEqual(older.turns.map(row => row.question), ['old 0','old 1','old 2','old 3'])
  assert.equal(older.before,null)
  assert.equal(await (await api.preview(first.seq,'a')).text(),'first.png')
  assert.equal((await api.preview(first.seq,'b')).status,404)
  assert.deepEqual((await api.json({sessionId:'b',mode:'history'})).turns,[])
  await api.json({mode:'chat',question:'右下角是什么？'})
  assert.equal(lastParts.at(-1).attachment.attachmentId,'second.png')
  await api.json({mode:'chat',question:'这张呢？',imageSeq:first.seq})
  assert.equal(lastParts.at(-1).attachment.attachmentId,'first.png')
  assert.equal((await api.json({sessionId:'b',mode:'chat',question:'?',imageSeq:first.seq})).kind,'error')
  assert.equal(admissions,2)
})

test('流式返回真实联网阶段和首段文字，完成前不写入半条回复', async t => {
  let release, round = 0
  const gate = new Promise(resolve => { release = resolve })
  const web = {searchReady:async () => true, search:async () => ({content:'ok'})}
  const api = petApi({get:key => key === 'web' ? web : undefined, llm:{async *stream() {
    if (++round === 1) {
      yield {type:'block-end',block:{type:'tool-call',id:'w',name:'web_search',arguments:'{"query":"天气"}'}}
      yield {type:'finish',reason:{kind:'tool-calls'}}
    } else {
      yield {type:'text-delta',text:'深圳'}
      await gate
      yield {type:'text-delta',text:'晴'}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }}}, temporaryMemory(t))
  const response = await api.post({mode:'chat',question:'天气'}, true)
  const reader = response.body.getReader(), seen = []
  while (!seen.some(e => e.type === 'delta')) {
    const chunk = await reader.read()
    assert.equal(chunk.done,false)
    seen.push(...new TextDecoder().decode(chunk.value).trim().split('\n').map(JSON.parse))
  }
  assert.deepEqual(seen.filter(e => e.type === 'status').map(e => e.stage),['reading','thinking','web_search','thinking'])
  assert.equal(seen.at(-1).text,'深圳')
  assert.equal((await api.json({mode:'history'})).turns.length,0)
  release()
  const rest = []
  for (let chunk; !(chunk = await reader.read()).done;) rest.push(JSON.parse(new TextDecoder().decode(chunk.value)))
  assert.equal(rest.at(-1).text,'深圳晴')
  assert.equal((await api.json({mode:'history'})).turns.length,1)
})
