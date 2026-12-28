// The host assigns monotonic seqs and pairs tool results by callId within a turn.
function clipped(text, limit) {
  if (text.length <= limit) return text
  const head = Math.floor(limit / 3)
  return text.slice(0, head) + '\n…\n' + text.slice(-(limit - head))
}

function content(data) {
  return ((data.message ?? data).content ?? []).filter(b => b?.type === 'text').map(b => b.text).join('\n')
}

// Use only the typed blocks that DSH committed to this session. Keep them separate
// from tool evidence, text history, live frames and provider replay metadata.
export function savedReasoning(events, inheritedEventCount, byteLimit) {
  const lines = []
  let turn
  for (let i = events.length - 1; i >= inheritedEventCount && lines.length < 3 && byteLimit >= 64; i--) {
    const {type, data, seq = i} = events[i]
    if (type === 'turn/start' || type === 'user/message') break
    if (data.turn != null) {
      turn ??= data.turn
      if (data.turn !== turn) break
    }
    if (type !== 'assistant/message' || data.interrupted) continue
    const message = data.message ?? data
    if ((message.role && message.role !== 'assistant') || (message.source?.kind && message.source.kind !== 'model')) continue
    const blocks = message.content
    if (!Array.isArray(blocks)) continue
    for (let j = blocks.length - 1; j >= 0 && lines.length < 3 && byteLimit >= 64; j--) {
      const block = blocks[j]
      if (block?.type !== 'reasoning' || typeof block.text !== 'string') continue
      const text = block.text.trim()
      if (!text) continue
      // Prefer the newest blocks, including the conclusion of a long block.
      // Charge actual UTF-8 bytes after escaping quotes, line breaks, etc.
      for (let limit = 480; limit >= 15; limit = Math.floor(limit / 2)) {
        const line = JSON.stringify({seq, turn:data.turn, step:data.step, text:clipped(text, limit)})
        const cost = Buffer.byteLength(line) + 1
        if (cost > byteLimit) continue
        lines.push(line)
        byteLimit -= cost
        break
      }
    }
  }
  return lines.reverse()
}

function argsText(data) {
  return typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
}

function commandLabel(call) {
  if (!call) return ''
  try {
    const args = JSON.parse(argsText(call))
    const label = args.command ?? args.cmd ?? args.script ?? args.path ?? args.query
    if (typeof label === 'string') return clipped(label, 160)
  } catch { /* An incomplete call can still be shown verbatim. */ }
  return clipped(argsText(call), 160)
}

export function sessionActivity(events, baseline) {
  const calls = new Map(), entries = [], steps = []
  const resolved = new Set()
  let goal = '', currentTurn
  for (const [index, event] of events.entries()) {
    const {type, data} = event
    const seq = event.seq ?? index
    if (data.turn !== undefined) currentTurn = data.turn
    if (type === 'turn/start' || type === 'turn/end') {
      entries.push([type, data.turn, data.reason?.kind])
      if (type === 'turn/end') {
        for (const [key, pending] of calls) {
          if (pending.call.turn !== data.turn) continue
          steps[pending.step].status = 'unconfirmed'
          calls.delete(key)
        }
      }
    } else if (type === 'user/message' || type === 'assistant/message') {
      const text = clipped(content(data), 450)
      if (text) entries.push([type, text])
      if (type === 'user/message' && text) goal = text
    } else if (type === 'todo/write') {
      entries.push([type, data.todos.slice(0, 8).map(t => [t.status, clipped(t.content, 250)])])
    } else if (type === 'goal/change') {
      entries.push([type, data.operation, data.goal?.phase, data.goal?.objective && clipped(data.goal.objective, 450)])
    } else if (type === 'tool/call' || type === 'tool/result') {
      const result = type === 'tool/result'
      const id = data.callId ?? data.message?.toolCallId ?? data.message?.source?.callId ?? data.message?.callId
      const key = JSON.stringify([data.turn, id])
      const previous = result && id != null ? calls.get(key) : undefined
      // A result can arrive while the pet is replying, after the original call was logged.
      const origin = previous ?? (result && id != null ? baseline?.calls.get(key) : undefined)
      if (origin && !previous) resolved.add(origin.seq)
      const call = result ? origin?.call : data
      const output = result ? content(data).trimEnd() : ''
      const marker = /\[(?:exit code:\s*|shell exited: code\s+)(-?\d+)\]$/i.exec(output)
      const failed = result && (data.error || data.message?.isError || (marker && Number(marker[1]) !== 0))
      const tail = output.slice(-350)
      const interrupted = /(?:^|\n)\[(?:timed out after |stopped: |(?:shell )?killed by signal: )[^\]]+\](?:\n\[exit code: -?\d+\])?$/.test(tail)
      const ongoing = /(?:^|\n)(?:\[still running after [^\]]+\]|started background job \S+)$/.test(tail)
      const status = !result || ongoing ? 'running' : interrupted ? 'interrupted' : failed ? 'failed' : 'completed'
      const reason = [data.error?.code ?? data.error?.name, data.error?.reason].filter(Boolean).join(' · ')
      const step = {tool:call?.name ?? 'tool', command:commandLabel(call), status, turn:data.turn,
        callSeq:result ? origin?.seq : seq, resultSeq:result ? seq : undefined,
        output:clipped([output, reason].filter(Boolean).join('\n'), 600)}
      // Emit a paired record at result time, including for interleaved parallel calls.
      if (previous) { entries[previous.entry] = null; steps[previous.step] = null; calls.delete(key) }
      if (!result) calls.set(key, {call, seq, entry:entries.length, step:steps.length})
      entries.push([type, step])
      steps.push(step)
    }
  }
  const recent = steps.filter(Boolean)
  return {entries:entries.filter(Boolean), evidence:recentEvidence(recent, currentTurn), goal, calls, currentTurn, recent, resolved}
}

function recentEvidence(recent, currentTurn) {
  const evidence = recent.slice(-3)
  const failed = recent.findLast(s => s.turn === currentTurn && s.status === 'failed')
  if (failed && !evidence.includes(failed)) evidence.unshift(failed)
  return evidence.reverse()
}

// Use only fixed labels, tool identifiers and verified numeric fields in the notice.
// The model's original text remains separate, including for copy, relay and continuation.
function describeChange(step, running, en) {
  const label = clipped(step.tool === 'tool' ? (en ? 'Tool' : '工具') : step.tool, 40)
  const seq = step.callSeq ?? step.resultSeq
  const name = label + (seq == null ? '' : ' #' + seq)
  const state = {
    completed: en ? 'finished' : '已完成', failed: en ? 'failed' : '失败',
    interrupted: en ? 'interrupted' : '已中断', running: en ? 'running' : '进行中',
    unconfirmed: en ? 'no result confirmed' : '未确认结果',
  }[step.status]
  let text = name + (running ? (en ? ' · running → ' : ' · 进行中 → ') : ' · ') + state
  const pass = /^(?:ℹ|#)\s+pass\s+(\d{1,9})\s*$/m.exec(step.output)
  const fail = /^(?:ℹ|#)\s+fail\s+(\d{1,9})\s*$/m.exec(step.output)
  const code = /\[(?:exit code:\s*|shell exited: code\s+)(-?\d+)\]$/i.exec(step.output)
  if (pass && fail) text += en ? ', ' + pass[1] + ' passed, ' + fail[1] + ' failed' : '，' + pass[1] + ' 项通过，' + fail[1] + ' 项失败'
  else if (code) text += en ? ' (exit ' + code[1] + ')' : '（退出码 ' + code[1] + '）'
  return text + (en ? '.' : '。')
}

// DSH uses zero-based contiguous sequence numbers. One offset check, at most one
// bounded tail read, no polling and no access to newly generated reasoning.
export function recheckProgress(session, offset, baseline, language) {
  let end = session.seq
  const limit = 48
  let tail
  if (Number.isSafeInteger(end)) {
    if (end <= offset) return
    const start = Math.max(offset, end - limit)
    tail = session.snapshotEvents(start, end).slice(start - end)
  } else {
    // Older hosts may only offer a full snapshot without an offset.
    const records = session.snapshotEvents()
    end = records.length
    tail = records.slice(Math.max(offset, end - limit))
  }
  if (!tail.length) return
  const first = end - tail.length
  const en = language === 'en'
  const changes = [], ended = new Set()
  let turn, other
  for (const [i, event] of tail.entries()) {
    const {type, data} = event
    if (type === 'turn/start') {
      turn = en ? 'The main chat started a new turn.' : '主会话已开始新一轮。'
    } else if (type === 'turn/end') {
      ended.add(data.turn)
      const reason = data.reason?.kind
      if (reason === 'error') turn = en ? 'The main turn ended with an error.' : '主会话本轮出错结束。'
      else if (reason === 'blocked') turn = en ? 'The main turn was blocked.' : '主会话本轮受阻。'
      else if (reason === 'max-tokens') turn = en ? 'The main chat reached its output limit.' : '主会话本轮达到输出上限。'
      else if (['aborted','interrupted'].includes(reason)) turn = en ? 'The main turn was interrupted.' : '主会话本轮已中断。'
      else turn = en ? 'The main turn ended.' : '主会话本轮已结束。'
    } else if (type === 'assistant/message' && !data.interrupted &&
      (data.message ?? data).content?.some(b => b?.type === 'text' && b.text?.trim())) {
      other = en ? 'The main chat posted a new reply.' : '主会话发出了新回复。'
    } else if (type === 'goal/change' || type === 'todo/write') {
      other = en ? 'The main chat updated its plan.' : '主会话更新了任务计划。'
    }
    if (type === 'tool/call' || type === 'tool/result' || type === 'turn/end' || type === 'turn/start') {
      changes.push(event.seq == null ? {...event, seq:first+i} : event)
    }
  }
  const {recent, currentTurn, resolved} = sessionActivity(changes, baseline)
  const updated = new Set(recent.map(s => s.callSeq).filter(seq => seq != null))
  const retained = baseline.evidence.filter(s => !updated.has(s.callSeq)).reverse().map(s =>
    s.status === 'running' && ended.has(s.turn) && s.resultSeq == null ? {...s,status:'unconfirmed'} : s)
  const changed = recent.filter(s => !(s.status === 'running' && resolved.has(s.callSeq)))
  const latest = changed.at(-1)
  const previous = changed.findLast(s => s !== latest && (s.status === 'failed' || resolved.has(s.callSeq)))
  const parts = [previous,latest].filter(Boolean).map(s => describeChange(s, resolved.has(s.callSeq), en))
  if (turn) parts.push(turn)
  else if (!parts.length && other) parts.push(other)
  if (!parts.length) return
  return {text:parts.join(en ? ' ' : ''), evidence:recentEvidence([...retained,...recent], currentTurn ?? baseline.currentTurn)}
}

export function originalToolLog(events, seq) {
  const event = events.find((e, i) => (e.seq ?? i) === seq)
  if (event?.type === 'tool/call') return argsText(event.data)
  if (event?.type === 'tool/result') {
    const {error} = event.data
    return [content(event.data), error && JSON.stringify(error)].filter(Boolean).join('\n')
  }
}
