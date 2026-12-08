/**
 * dispatch-reliability.js — 早期环6 / 0.6.50 R6 A4
 *
 * **派发补推可靠性**（deferred/queued 在槽位释放/resume/补推不因 `parent-agent-missing` 卡住）的纯逻辑：
 *  - `planDispatchParentCandidates`：派发时持久化 parent/origin 解析的**回退候选顺序**（后台上下文/冷唤醒
 * 调用方没拿 live agent 时，按 持久化 parent → originSessionId → 票 origin 逐个解析；⛔ 不直接放弃）；
 *  - `buildDispatchResolveRecord`：把本次派发的 parent/origin 解析事实写进 `ticket.flow.dispatchResolve`
 *    （下一次补推/重派可复用，不再依赖调用方上下文）；
 *  - `planDispatchRetry`：失败（parent-agent-missing / 启动不可验证）⇒ **有界自动 drain 重试**记录
 *    （attempts 递增、达上限 exhausted=true ⇒ 不无限重试；事件/看板可见）；
 *  - `buildDispatchRetryEvent`：审计事件 payload（`dispatch/retry-scheduled` / `dispatch/retry-exhausted`）。
 *
 * 真机事故（早期， resume 幻影）：resume/redispatch 只写账本 running、
 * attempts 重复 n=1、事件面无 `worker/alias-registered`/`worker-started`、worker projcache 停在暂停时刻
 * ⇒ 账本 running / 实际无活执行者。根因：派发用旧票快照 + 宿主 startActivation 命中已 dispose 旧激活。
 * 本模块 + `workers.js`（attempts 编号/childId 去撞/真启动校验）共同治该族。
 *
 * 早期环1 G1：在上面的「派发」校验之外，补 **resume wake 路径**
 * 的账本一致性 —— `planWakeResumeReconcile`（纯策略）+ `createWakeResumeReconciler`（执行器，依赖全注入）：
 * wake 成功只代表"注入被 live 会话接收"，**必须真启动校验**（live + 会话活动时间前进）后：
 *  - 通过（含探测不可用=unknown，与派发校验门同口径）⇒ 票 `queued → running` 回写（attempts **不追加**：wake 非新派发）；
 *  - 失败 ⇒ **明确放弃**：票保持 queued，但写可见原因（`flow.lastStartVerify.ok=false` + `flow.resumeWake.action=abandoned`
 *    + 既有 `worker/start-verify(ok:false)` 与 `resume/redispatch(action=resume-lost)` 事件），⛔ 不裸写 running、不静默。
 * ⓘ 事件 kind 全部复用既有（worker/started、worker/start-verify、resume/redispatch）⇒ 不新增事件/出口/注入点。
 *
 * 零 `@deepseek-ai/*` import；纯函数、永不抛。
 */

/** 派发失败自动 drain 重试上限（同一票连续失败次数；达上限 ⇒ exhausted，⛔ 不无限重试）。 */
export const DISPATCH_RETRY_MAX_ATTEMPTS = 5

/** `ticket.flow.dispatchRetry` 的事件 kind。 */
export const DISPATCH_RETRY_EVENT = 'dispatch/retry-scheduled'
export const DISPATCH_RETRY_EXHAUSTED_EVENT = 'dispatch/retry-exhausted'

/** parent/origin 回退解析成功的事件 kind。 */
export const DISPATCH_PARENT_RECOVERED_EVENT = 'dispatch/parent-recovered'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * 派发 parent 回退候选（去重、顺序：持久化 parent → 调用方 origin → 票 origin）。
 * 后台上下文（drain/resume/settle）没有 live agent 时，startWorkerInner 按此顺序 `resolveMainAgent`。
 * @param {{ticket?:object, originSessionId?:string}} [input]
 * @returns {string[]}
 */
export function planDispatchParentCandidates(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const flow = isObject(ticket.flow) ? ticket.flow : {}
  const persisted = isObject(flow.dispatchResolve) ? flow.dispatchResolve : undefined
  const out = []
  const push = (value) => {
    const id = textOf(value)
    if (id === '' || out.includes(id)) return
    out.push(id)
  }
  push(persisted?.parentSessionId)
  push(i.originSessionId)
  push(ticket.originSessionId)
  push(flow.dispatchResolve?.originSessionId)
  return out
}

/**
 * 构造 `ticket.flow.dispatchResolve`（派发时持久化 parent/origin 解析事实；只增字段）。
 * @param {{at?:string, originSessionId?:string, parentSessionId?:string, parentSource?:string,
 *   parentResolved?:boolean, previousLastActivityAt?:string}} [input]
 * @returns {object}
 */
export function buildDispatchResolveRecord(input = {}) {
  const i = isObject(input) ? input : {}
  return {
    at: textOf(i.at) || new Date().toISOString(),
    originSessionId: textOf(i.originSessionId) || null,
    parentSessionId: textOf(i.parentSessionId) || null,
    parentSource: textOf(i.parentSource) || 'call-context',
    parentResolved: i.parentResolved === true,
    ...(textOf(i.previousLastActivityAt) === '' ? {} : { previousLastActivityAt: textOf(i.previousLastActivityAt) }),
  }
}

/**
 * 规划失败自动 drain 重试（有界）。
 * - `attempts` = 已发生次数 + 1（上限 `maxAttempts`，默认 {@link DISPATCH_RETRY_MAX_ATTEMPTS}）；
 * - `exhausted` = 达到上限 ⇒ 调用方**不再 scheduleDispatchDrain**（改为告警/失败上报）；
 * - 返回 `record` 直接写 `ticket.flow.dispatchRetry`。
 * @param {{ticket?:object, code?:string, at?:string, maxAttempts?:number, skipSchedule?:boolean}} [input]
 * @returns {{record:object, exhausted:boolean, attempt:number, eventKind:string, scheduled:boolean}}
 */
export function planDispatchRetry(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const flow = isObject(ticket.flow) ? ticket.flow : {}
  const prior = isObject(flow.dispatchRetry) ? flow.dispatchRetry : {}
  const maxAttempts = Number.isInteger(i.maxAttempts) && i.maxAttempts > 0 ? i.maxAttempts : DISPATCH_RETRY_MAX_ATTEMPTS
  const priorAttempts = Number.isFinite(prior.attempts) ? Math.max(0, Math.floor(prior.attempts)) : 0
  const attempt = priorAttempts + 1
  const exhausted = attempt >= maxAttempts
  const scheduled = exhausted !== true && i.skipSchedule !== true
  return {
    attempt,
    exhausted,
    scheduled,
    eventKind: exhausted ? DISPATCH_RETRY_EXHAUSTED_EVENT : DISPATCH_RETRY_EVENT,
    record: {
      attempts: attempt,
      maxAttempts,
      exhausted,
      code: textOf(i.code) || 'dispatch-failed',
      at: textOf(i.at) || new Date().toISOString(),
      ...(textOf(prior.at) === '' ? {} : { firstAt: textOf(prior.firstAt) || textOf(prior.at) }),
    },
  }
}

/**
 * 构造派发失败/重试审计事件（`dispatch/retry-scheduled`|`dispatch/retry-exhausted`|`dispatch/parent-recovered`）。
 * @param {{kind?:string, ticketId?:string, chainId?:string, code?:string, attempt?:number, maxAttempts?:number,
 *   exhausted?:boolean, scheduled?:boolean, via?:string, message?:string, at?:string}} [input]
 * @returns {object}
 */
export function buildDispatchRetryEvent(input = {}) {
  const i = isObject(input) ? input : {}
  const kind = textOf(i.kind) || (i.exhausted === true ? DISPATCH_RETRY_EXHAUSTED_EVENT : DISPATCH_RETRY_EVENT)
  return {
    kind,
    ...(textOf(i.ticketId) === '' ? {} : { ticketId: textOf(i.ticketId) }),
    ...(textOf(i.chainId) === '' ? {} : { chainId: textOf(i.chainId) }),
    code: textOf(i.code) || 'dispatch-failed',
    ...(Number.isInteger(i.attempt) ? { attempt: i.attempt } : {}),
    ...(Number.isInteger(i.maxAttempts) ? { maxAttempts: i.maxAttempts } : {}),
    ...(i.exhausted === true ? { exhausted: true } : {}),
    ...(i.scheduled === true ? { scheduled: true } : {}),
    ...(textOf(i.via) === '' ? {} : { via: textOf(i.via) }),
    ...(textOf(i.message) === '' ? {} : { message: textOf(i.message).slice(0, 500) }),
    at: textOf(i.at) || new Date().toISOString(),
  }
}

/**
 * 早期版本 R4 附加项：
 * 派发成功/票进入 running 时**幂等清空过时 queued 原因**（`queuedReason`/`queuedAt`）。
 *
 * 背景（真机观察）：per-ticket 补派成功后 `ticket.queuedReason` 未清——T-163 done 仍带
 * `manager-managers-pending`、T-164/T-165 running 仍带 `manager-ring-unregistered` ⇒ 看板显示
 * 过时「等建总管」原因。既有派单成功先例（`createManagerAssigner` 内 manager assign 成功段）
 * 同口径只删这两个字段（⛔ 不动其它字段、不新增字段/事件）。
 *
 * @param {object} ticket live ticket（就地清理；非对象 ⇒ no-op）
 * @returns {boolean} 是否有字段被清（幂等；重复调用第二次返回 false）
 */
export function clearQueuedMarkerOf(ticket) {
  if (!isObject(ticket)) return false
  let changed = false
  if (ticket.queuedReason !== undefined) {
    delete ticket.queuedReason
    changed = true
  }
  if (ticket.queuedAt !== undefined) {
    delete ticket.queuedAt
    changed = true
  }
  return changed
}

/**
 * 早期环1 G1：resume wake 回写来源标记（审计事件 `via/source` 用；不新增事件 kind）。
 */
export const RESUME_WAKE_SOURCE = 'resume-wake'

/**
 * 早期环1 G1：resume wake 成功后「queued 与 worker 实跑不一致」的**回写策略**（纯函数）。
 *
 * @param {{ticket?:object, status?:string, verify?:object, sessionId?:string}} [input]
 *        `status` = 归一化后的票状态（缺省读 `ticket.status`）；`verify` = 真启动校验结果
 *        `{verified:'true'|'false'|'unknown', code?:string}`（复用 `workers.verifyWorkerStartOf` 口径）。
 * @returns {{action:'adopt-running'|'abandon'|'none', reason:string, code:string}}
 *   - `adopt-running`：票仍 queued 且校验未失败 ⇒ 回写 running；
 *   - `abandon`：票仍 queued 且校验 failed ⇒ 明确放弃（保持 queued + 可见原因）；
 *   - `none`：票不在 queued（已由 drain/报告等路径推进）或缺票 ⇒ 不写。
 */
export function planWakeResumeReconcile(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  if (textOf(ticket.id) === '') return { action: 'none', reason: 'ticket-missing', code: 'ticket-missing' }
  const status = textOf(i.status) || textOf(ticket.status)
  if (status !== 'queued') {
    const code = `ticket-${status === '' ? 'unknown' : status}`
    return { action: 'none', reason: code, code }
  }
  const verify = isObject(i.verify) ? i.verify : {}
  const verified = textOf(verify.verified) || 'unknown'
  if (verified === 'false') {
    const code = textOf(verify.code) || 'worker-start-unverified'
    return { action: 'abandon', reason: code, code }
  }
  return {
    action: 'adopt-running',
    reason: verified === 'unknown' ? 'wake-verify-unknown' : 'wake-verified',
    code: textOf(verify.code) || 'worker-start-verified',
  }
}

/**
 * 早期环1 G1：**resume wake 后的账本一致性执行器**（依赖全注入，永不抛）。
 *
 * 顺序（一次 wake 回写）：读票（只认 queued）→ 真启动校验 → 纯策略 `planWakeResumeReconcile`
 * → `withState` 事务回写（adopt：queued→running + 清 queuedReason/queuedAt + workerSessionId 对齐；
 *    abandon：保持 queued）→ 审计事件（复用既有 kind）→ adopt 时幂等补登记 worker 别名。
 *
 * @param {object} [deps]
 *   - withState/readState（必需）、getTicket(state,id)、transition(state,ticket,to,extra)、statusOf(ticket)
 *   - verifyWorkerStart({ticket,sessionId,at,previousActivityAt}) ⇒ `workers.verifyWorkerStartOf` 结果（必需）
 *   - recordWorkerAlias({workspace,ticketId,sessionId,reason})（可选；幂等）
 *   - appendEvent(workspace,event) / trace / now
 * @returns {(input:{workspace:string, ticketId:string, sessionId:string, at?:string, previousActivityAt?:string}) => Promise<object>}
 */
export function createWakeResumeReconciler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const readStateFn = typeof d.readState === 'function' ? d.readState : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const getTicketFn = typeof d.getTicket === 'function'
    ? d.getTicket
    : (state, ticketId) => (isObject(state) && isObject(state.tickets) ? state.tickets[ticketId] : undefined)
  const transitionFn = typeof d.transition === 'function' ? d.transition : () => ({ ok: false, code: 'no-transition' })
  const statusOfFn = typeof d.statusOf === 'function' ? d.statusOf : (ticket) => textOf(ticket?.status)
  const verifyFn = typeof d.verifyWorkerStart === 'function'
    ? d.verifyWorkerStart
    : async () => ({ verified: 'unknown', live: null, activityMoved: null, code: 'live-probe-unavailable', at: null, previousAt: null })
  const recordAliasFn = typeof d.recordWorkerAlias === 'function' ? d.recordWorkerAlias : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()

  /** 既有 attempts 的最新编号（wake 不追加 attempt，仅用于在 worker/started 事件里如实带 attempt）。 */
  const latestAttemptNumberOf = (attempts) => {
    const rows = Array.isArray(attempts) ? attempts.filter(isObject) : []
    let max = 0
    for (const row of rows) {
      const n = Number.isFinite(row.n) ? Math.floor(row.n) : 0
      if (n > max) max = n
    }
    if (max > 0) return max
    return rows.length > 0 ? rows.length : null
  }

  return async function reconcileResumedWorker(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const ticketId = textOf(i.ticketId)
    const sessionId = textOf(i.sessionId)
    const at = textOf(i.at) || nowFn()
    const previousActivityAt = textOf(i.previousActivityAt)
    if (workspace === '' || ticketId === '' || sessionId === '') return { ok: false, action: 'none', code: 'bad-target' }
    if (readStateFn === undefined || withStateFn === undefined) return { ok: false, action: 'none', code: 'state-unavailable' }
    let ticket
    try {
      ticket = getTicketFn(await readStateFn(workspace), ticketId)
    } catch (error) {
      traceFn(`wake resume reconcile read failed ${ticketId}: ${String(error).slice(0, 160)}`)
      return { ok: false, action: 'none', code: 'read-failed' }
    }
    if (!isObject(ticket)) return { ok: false, action: 'none', code: 'ticket-missing' }
    const status = statusOfFn(ticket)
    if (status !== 'queued') return { ok: true, action: 'none', code: `ticket-${status === '' ? 'unknown' : status}` }
    // 真启动校验（live + 会话活动时间前进；探测不可用=unknown，⛔ 不伪造 true）。
    let verify
    try {
      verify = await verifyFn({ ticket, sessionId, at, previousActivityAt })
    } catch (error) {
      traceFn(`wake resume verify failed ${ticketId}: ${String(error).slice(0, 160)}`)
      verify = { verified: 'unknown', live: null, activityMoved: null, code: 'verify-failed', at: null, previousAt: previousActivityAt || null }
    }
    const verifyRow = isObject(verify) ? verify : {}
    const decision = planWakeResumeReconcile({ ticket, status, verify: verifyRow, sessionId })
    if (decision.action === 'none') return { ok: true, ...decision }
    const ts = nowFn()
    const chainId = textOf(ticket.chainId)
    const lastStartVerify = {
      ok: decision.action === 'adopt-running',
      verified: textOf(verifyRow.verified) || 'unknown',
      live: verifyRow.live === true ? true : (verifyRow.live === false ? false : null),
      code: decision.code,
      activityAt: textOf(verifyRow.at) === '' ? null : textOf(verifyRow.at),
      previousActivityAt: textOf(verifyRow.previousAt) || previousActivityAt || null,
      activityMoved: verifyRow.activityMoved === true ? true : (verifyRow.activityMoved === false ? false : null),
      sessionId,
      source: RESUME_WAKE_SOURCE,
      at: ts,
    }
    const resumeWake = {
      action: decision.action === 'adopt-running' ? 'running' : 'abandoned',
      sessionId,
      verified: lastStartVerify.verified,
      code: decision.code,
      at: ts,
    }
    let patched
    let attemptN = null
    try {
      patched = await withStateFn(workspace, (state) => {
        const live = getTicketFn(state, ticketId)
        if (!isObject(live)) return 'missing'
        if (statusOfFn(live) !== 'queued') return 'not-queued'
        if (decision.action === 'adopt-running') {
          const moved = transitionFn(state, live, 'running')
          if (!isObject(moved) || moved.ok === false) return 'transition-failed'
          // wake 回写：清过期 queued 原因 + 账本 workerSessionId 对齐实际在跑的会话（attempts 不追加）。
          delete live.queuedReason
          delete live.queuedAt
          live.workerSessionId = sessionId
        }
        live.flow = {
          ...(isObject(live.flow) ? live.flow : {}),
          lastStartVerify,
          resumeWake,
        }
        live.updatedAt = ts
        attemptN = latestAttemptNumberOf(live.attempts)
        return decision.action === 'adopt-running' ? 'adopted' : 'abandoned'
      })
    } catch (error) {
      traceFn(`wake resume reconcile write failed ${ticketId}: ${String(error).slice(0, 160)}`)
      return { ok: false, action: 'none', code: 'write-failed' }
    }
    const adopted = patched === 'adopted'
    const abandoned = patched === 'abandoned'
    if (adopted !== true && abandoned !== true) {
      traceFn(`wake resume reconcile skipped ${ticketId}: ${String(patched)}`)
      return { ok: false, action: 'none', code: `write-${String(patched)}` }
    }
    if (appendEventFn !== undefined) {
      try {
        await appendEventFn(workspace, {
          kind: 'worker/start-verify',
          ticketId,
          ...(chainId === '' ? {} : { chainId }),
          sessionId,
          ok: adopted,
          verified: lastStartVerify.verified,
          live: lastStartVerify.live,
          code: lastStartVerify.code,
          activityAt: lastStartVerify.activityAt,
          previousActivityAt: lastStartVerify.previousActivityAt,
          activityMoved: lastStartVerify.activityMoved,
          source: RESUME_WAKE_SOURCE,
          at: ts,
        })
      } catch (error) {
        traceFn(`wake resume verify event failed ${ticketId}: ${String(error).slice(0, 160)}`)
      }
      try {
        if (adopted) {
          // 真启动证据（复用既有 worker/started 事件；与派发路径同口径 + via 区分来源）。
          await appendEventFn(workspace, {
            kind: 'worker/started',
            ticketId,
            ...(chainId === '' ? {} : { chainId }),
            sessionId,
            attempt: attemptN,
            verified: lastStartVerify.verified,
            live: lastStartVerify.live,
            activityAt: lastStartVerify.activityAt,
            previousActivityAt: lastStartVerify.previousActivityAt,
            activityMoved: lastStartVerify.activityMoved,
            via: RESUME_WAKE_SOURCE,
            at: ts,
          })
        } else {
          // 明确放弃的可见原因（复用既有 resume/redispatch + resume-lost 语义，不新增事件 kind）。
          await appendEventFn(workspace, {
            kind: 'resume/redispatch',
            ticketId,
            ...(chainId === '' ? {} : { chainId }),
            sessionId,
            action: 'resume-lost',
            code: decision.code,
            at: ts,
          })
        }
      } catch (error) {
        traceFn(`wake resume audit event failed ${ticketId}: ${String(error).slice(0, 160)}`)
      }
    }
    if (adopted && recordAliasFn !== undefined) {
      try {
        await recordAliasFn({ workspace, ticketId, sessionId, reason: RESUME_WAKE_SOURCE })
      } catch (error) {
        traceFn(`wake resume alias register failed ${ticketId}: ${String(error).slice(0, 160)}`)
      }
    }
    traceFn(`wake resume reconcile ${ticketId} ${sessionId}: ${decision.action} code=${decision.code} verified=${lastStartVerify.verified}`)
    return { ok: adopted, action: decision.action, code: decision.code, verify: lastStartVerify, patched }
  }
}
