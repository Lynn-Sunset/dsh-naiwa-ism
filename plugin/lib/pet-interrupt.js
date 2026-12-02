import { randomUUID } from 'node:crypto'

// DSH persists the conversation, but a session checkpoint is not a restore point for an external tool.
const explanations = {
  idle: ['会话当时空闲，按正常流程接收指令。', 'The session was idle and received the instruction normally.'],
  consumed: ['插话已进入主会话的处理流程，无需中断。', 'The main chat has already picked up the instruction.'],
  tool: ['等下一步：当前步骤涉及工具，无法确认中断后能恢复工具的工作。', 'Waiting for the next step: this step involves a tool whose work may not be recoverable.'],
  goal: ['等下一步：主会话有正在执行的目标，中断可能让 DSH 暂停目标。', 'Waiting for the next step: interrupting could pause the active DSH goal.'],
  unknown: ['等下一步：无法确认当前步骤可安全中断。', 'Waiting for the next step: the current operation could not be verified as safe to interrupt.'],
  checkpoint: ['等下一步：未能验证包含本次插话的会话存档。', 'Waiting for the next step: a checkpoint containing this instruction could not be verified.'],
  changed: ['判定期间步骤或待处理输入发生了变化，已交由主会话按正常流程处理。', 'The active step or pending input changed during the check. The main chat will handle the instruction normally.'],
  interrupt: ['已验证会话存档。已中断当前模型生成，并请求主会话按插话继续。', 'Checkpoint verified. The current generation was interrupted and the main chat was asked to continue with the instruction.'],
  parked: ['未能确认中断及自动继续的状态，请查看主会话进度。', 'Automatic continuation could not be confirmed. Check the main chat’s progress.'],
}

export function explainDecision(decision, language) {
  return explanations[decision][language === 'en' ? 1 : 0]
}

function goalRisk(ctx, agent) {
  try {
    const goals = agent.ctx?.get?.('goals') ?? ctx.get?.('goals')
    if (goals && goals.get(agent)?.phase === 'active') return 'goal'
  } catch { return 'unknown' }
}

function sameInstruction(item, message) {
  return typeof message.id === 'string' && item?.id === message.id && item.source?.kind === 'user' &&
    !item.source.principal && item.source.rpcId === message.source.rpcId &&
    JSON.stringify(item.content) === JSON.stringify(message.content)
}

function ownsInput(agent, message) {
  return agent.inbox?.nextStep?.length === 1 && agent.inbox.nextTurn?.length === 0 &&
    sameInstruction(agent.inbox.nextStep[0], message)
}

async function verifyCheckpoint(ctx, agent, seq, message, signal) {
  const session = agent.session
  const store = agent.ctx?.get?.('sessions') ?? ctx.get?.('sessions')
  const persistence = agent.ctx?.get?.('sessionPersistence') ?? ctx.get?.('sessionPersistence')
  if (!store?.flush || !persistence?.open || await store.flush(session) !== true) return false
  signal.throwIfAborted()
  const handle = await persistence.open(session.id, 'read', {signal})
  try {
    const {events} = await handle.read(seq, 1, {signal})
    const e = events[0]
    return e?.seq === seq && e.type === 'agent/inbox/spliced' && e.data.target === 'next-step' &&
      e.data.inserted.some(m => sameInstruction(m, message))
  } finally { await handle.close() }
}

export function petInterruptPolicy(ctx) {
  const requests = new WeakMap(), reservations = new WeakMap()
  ctx.on?.('agent/request', ({agent, turn, step, signal}, next) => {
    requests.set(agent.session, {turn, step, signal})
    return next()
  }, {global:true})
  ctx.on?.('agent/assistant-stream', ({agent, frame}) => {
    const state = requests.get(agent.session)
    if (!state) return
    if (frame.type === 'start' && frame.turn === state.turn && frame.step === state.step) {
      state.attempt = {id:frame.attemptId, tool:false}
    } else if (state.attempt && state.attempt.id === frame.attemptId) {
      if (frame.type === 'end' || frame.chunk?.type === 'finish') {
        state.toolPending = state.attempt.tool
        state.attempt = undefined
      } else if (frame.chunk?.type === 'tool-call-delta' || frame.chunk?.blockType === 'tool-call' ||
        frame.chunk?.block?.type === 'tool-call') state.attempt.tool = true
    }
  }, {global:true})

  function prepare(agent, requestId) {
    const session = agent.session
    const old = reservations.get(session)
    if (old?.requestId === requestId) return
    // Bound the plan to this session, one not-yet-admitted prompt and this exact provider attempt.
    const state = requests.get(session)
    const attempt = state?.attempt
    let wait
    if (agent.status === 'idle') wait = 'idle'
    else if (session.header?.origin === 'subagent' || agent.status !== 'running') wait = 'unknown'
    else if (attempt?.tool || state?.toolPending) wait = 'tool'
    else if (!attempt || !state.signal || state.signal.aborted) wait = 'unknown'
    else wait = goalRisk(ctx, agent)
    reservations.set(session, {requestId, offset:session.seq, state, attempt, wait})
  }

  async function decide(agent, plan, event, message, signal, language) {
    if (!Number.isSafeInteger(plan.offset) || !Number.isSafeInteger(event.seq) || event.seq < plan.offset) return 'unknown'
    if (plan.wait === 'idle') return 'idle'
    if (event.data.target !== 'next-step' || event.data.removedCount > 0) return 'changed'
    if (!agent.inbox?.nextStep?.some(m => m.id === message.id)) return 'changed'
    if (plan.wait) return plan.wait
    const deadline = AbortSignal.any([signal, plan.state.signal, AbortSignal.timeout(2500)])
    const unchanged = () => !deadline.aborted && agent.status === 'running' &&
      reservations.get(agent.session) === plan && requests.get(agent.session) === plan.state &&
      plan.state.attempt === plan.attempt && !plan.attempt.tool && ownsInput(agent, message)
    if (!unchanged() || !agent.cancel || !agent.followup) return 'changed'
    const stopped = Promise.withResolvers()
    const stopWaiting = () => stopped.resolve(false)
    deadline.addEventListener('abort', stopWaiting, {once:true})
    try {
      if (!await Promise.race([verifyCheckpoint(ctx, agent, event.seq, message, deadline), stopped.promise])) return 'checkpoint'
    } catch { return 'checkpoint' }
    finally { deadline.removeEventListener('abort', stopWaiting) }
    if (!unchanged()) return 'changed'
    const risk = goalRisk(ctx, agent)
    if (risk) return risk
    // cancel(keepInbox) alone parks work in DSH. A waking followup after the abort drives the new
    // turn and claims the original steering input. Never remove, copy or replay the user's prompt.
    const summary = language === 'en' ? 'Continue with the user’s steering instruction.' : '请根据用户刚转达的指令继续。'
    const notice = {id:randomUUID(), role:'user', source:{kind:'plugin:naiwa-ism/resume', form:'notice', summary},
      content:[{type:'text', text:summary}]}
    try {
      agent.cancel({kind:'user'}, {keepInbox:true})
      if (!plan.state.signal.aborted || !ownsInput(agent, message)) return 'parked'
      agent.followup(notice)
      return 'interrupt'
    } catch { return 'parked' }
  }

  function review(agent, requestId, event, message, signal, language) {
    const plan = reservations.get(agent.session)
    if (plan?.requestId !== requestId) return 'unknown'
    if (!plan.result) plan.result = event.type === 'user/message' ? (plan.wait === 'idle' ? 'idle' : 'consumed') :
      decide(agent, plan, event, message, signal, language)
    return plan.result
  }
  return {prepare, review}
}
