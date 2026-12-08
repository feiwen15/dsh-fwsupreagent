/**
 * worker-lifecycle.js — 早期版本 R3 D2/P1：worker 收尾「停会话/归档」时机判定（纯逻辑+可注入 IO）。
 *
 * 背景（【已核实】任务卡 D2）：`plugin/index.js` onReport 在报告落账后**立即** `workers.stop` +
 * `hideWorkerSession`（→ `workspaceRegistry.archiveSession(sessionId,{stopActivity:true})`）⇒ 执行者回合
 * 还在飞就被 abort ⇒ DSH 对父会话发「Background subagent … was stopped before it finished.」
 * 假停止通知（真机 13/18 是正常完成）。DSH 文案不可改 ⇒ 只能**避免触发**：
 *  - 正常完成 / 审阅门（`to==='done'` / `reviewPending===true`）：报告已落账 ⇒ **deferred**：不 abort，
 * 让该轮自然结束，由 worker settle 归档（`afterSettle`）；
 *  - 失败/停止/暂停（`needsYouReason∈{failed,memory-blocked}` / `paused===true`）：**immediate**（保持旧即时停）；
 *  - 其它（如 needs_you(user-question)，worker 仍在等回答）：**none**（既不停也不归档，旧行为）。
 *  - 例外：报告是 **settle 路径合成**的（`fromSettle:true`，turn 已自然结束）⇒ done/审阅门也 immediate
 *    （此刻停不触发 stopped 假通知；不这样做会话会永远留在侧边栏）——这个入口由 createSettledProcessor 标记。
 *
 * 防重复落账（R3 总管审阅要求 + createSettledProcessor 的 settle 二次合成风险）：
 * 报告工具路径 deferred 时在门内登记 pending 归档；settle 到达时 `afterSettle` **先消费该登记** ⇒ 调用方
 * 跳过 settled 处理器（不二次合成 report/不重复 onReport），直接 stop+archive+drain。settle 迟到且票已指向
 * 新 worker（superseded）/会话不一致 ⇒ 不归档，交回既有 superseded 判据处理。
 *
 * 零 `@deepseek-ai/*` import；纯函数 + 注入 IO（单测可 fake）。
 */
import { SUPERAGENT_DIR } from './workspace-root.js'

/** 收尾动作（三态；调用方按值执行）。 */
export const WORKER_STOP_ACTIONS = Object.freeze({ IMMEDIATE: 'immediate', DEFERRED: 'deferred', NONE: 'none' })

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const errorText = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 报告落账后的收尾动作判定（纯函数）。
 *
 * 判定顺序（与旧 onReport 条件集合对齐，但正常完成改为延迟）：
 *  0) `fromManager===true`（总管面 report 收口）⇒ **none**（⛔ 绝不停/归档总管会话；
 *     总管是长会话、且收口后还要继续审阅/派单；本条在失败/暂停判定**之前**，任何 outcome 都不动会话）；
 *  1) 失败族（failed/memory-blocked）⇒ immediate；
 *  2) 暂停边界冻结（paused===true）⇒ immediate（⛔ 暂停路径保留即时停）；
 *  3) done / 审阅门 ⇒ `fromSettle ? immediate : deferred`；
 *  4) 其它 ⇒ none。
 * @param {object} outcome flow.handleReport 结果（至少 to/reviewPending/needsYouReason/paused）
 * @param {{fromSettle?:boolean, fromManager?:boolean}} [options] fromSettle=报告来自 settle 合成（turn 已自然结束）；
 *   fromManager=总管面 `superagent_report` 收口（⛔ 不适用 worker 停会话/归档口径）
 * @returns {{action:'immediate'|'deferred'|'none', reason:string}}
 */
export function workerStopPlanOf(outcome, options = {}) {
  const source = isObject(outcome) ? outcome : {}
  const fromSettle = isObject(options) && options.fromSettle === true
  // 早期版本 / R2a：总管面 report 收口 ⇒ 永不停/归档总管会话（先于失败/暂停判定；执行者面 fromManager 恒 false）。
  if (isObject(options) && options.fromManager === true) {
    return { action: WORKER_STOP_ACTIONS.NONE, reason: 'manager-report' }
  }
  if (source.needsYouReason === 'failed' || source.needsYouReason === 'memory-blocked') {
    return { action: WORKER_STOP_ACTIONS.IMMEDIATE, reason: source.needsYouReason }
  }
  if (source.paused === true) return { action: WORKER_STOP_ACTIONS.IMMEDIATE, reason: 'paused' }
  if (source.to === 'done') {
    return { action: fromSettle ? WORKER_STOP_ACTIONS.IMMEDIATE : WORKER_STOP_ACTIONS.DEFERRED, reason: fromSettle ? 'settled-done' : 'done' }
  }
  if (source.reviewPending === true) {
    return { action: fromSettle ? WORKER_STOP_ACTIONS.IMMEDIATE : WORKER_STOP_ACTIONS.DEFERRED, reason: fromSettle ? 'settled-review-pending' : 'review-pending' }
  }
  return { action: WORKER_STOP_ACTIONS.NONE, reason: 'worker-waits-answer' }
}

/**
 * 收尾门（报告路径与 settle 路径共用；登记表在内存，插件生命周期内有效）。
 *
 * @param {object} deps
 * @param {(ticketId:string)=>any} deps.stopWorker 停执行者（生产=workers.stop(...).catch 包装；不抛）
 * @param {(sessionId:string)=>any} deps.hideWorkerSession 归档隐藏执行者会话（生产=archiveSession）
 * @param {(ticketId:string, record:object)=>Promise<string|undefined>} [deps.liveWorkerSessionOf]
 * 票当前 workerSessionId（settle 时校验未被新 attempt 取代；缺省 ⇒ 不校验）
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>number} [deps.now]
 * @returns {{afterReport:Function, afterSettle:Function, pendingOf:Function, pendingCount:Function, clear:Function}}
 */
export function createWorkerStopGate(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const stopWorker = typeof d.stopWorker === 'function' ? d.stopWorker : async () => undefined
  const hideWorkerSessionFn = typeof d.hideWorkerSession === 'function' ? d.hideWorkerSession : async () => undefined
  const liveWorkerSessionOf = typeof d.liveWorkerSessionOf === 'function' ? d.liveWorkerSessionOf : undefined
  const trace = typeof d.trace === 'function' ? d.trace : () => {}
  const now = typeof d.now === 'function' ? d.now : () => Date.now()
  /** ticketId -> { sessionId, at }（报告已落账但该轮尚未结束：settle 后归档） */
  const pending = new Map()

  /** 调用注入步骤（永不抛；返回 true/false）。 */
  async function step(fn, arg, label) {
    try {
      await fn(arg)
      return true
    } catch (error) {
      trace(`worker ${label} failed: ${errorText(error).slice(0, 160)}`)
      return false
    }
  }

  /**
   * 报告落账后调用（`superagent_report` 工具路径 / settle 合成路径）。
   * @param {{ticketId:string, sessionId?:string, outcome:object, fromSettle?:boolean, fromManager?:boolean}} input
   *   fromManager=总管面 report 收口（⛔ 不停/归档总管会话，见 workerStopPlanOf）
   * @returns {Promise<{action:string, reason:string, stopped?:boolean, archived?:boolean, pending?:boolean, ticketId:string}>}
   */
  async function afterReport(input = {}) {
    const i = isObject(input) ? input : {}
    const ticketId = textOf(i.ticketId)
    const sessionId = textOf(i.sessionId)
    const plan = workerStopPlanOf(i.outcome, {
      fromSettle: i.fromSettle === true,
      // R2a：总管面 report 收口 ⇒ 收尾门恒 none（执行者面不传 ⇒ false，行为逐字不变）。
      fromManager: i.fromManager === true,
    })
    if (plan.action === WORKER_STOP_ACTIONS.IMMEDIATE) {
      pending.delete(ticketId)
      const stopped = await step(stopWorker, ticketId, 'stop')
      const archived = await step(hideWorkerSessionFn, sessionId, 'archive')
      trace(`worker report ${ticketId}: immediate stop+archive (reason=${plan.reason}) stopped=${stopped} archived=${archived}${i.fromSettle === true ? ' fromSettle' : ''}${i.fromManager === true ? ' fromManager' : ''}`)
      return { action: plan.action, reason: plan.reason, stopped, archived, ticketId }
    }
    if (plan.action === WORKER_STOP_ACTIONS.DEFERRED) {
      pending.set(ticketId, { sessionId, at: now() })
      trace(`worker report ${ticketId}: deferred stop until settle (reason=${plan.reason}; 正常完成不 abort 在飞轮次)`)
      return { action: plan.action, reason: plan.reason, pending: true, ticketId }
    }
    trace(`worker report ${ticketId}: no stop (reason=${plan.reason}; 会话保留${plan.reason === 'manager-report' ? '（总管面 report 收口）' : '等回答'})`)
    return { action: plan.action, reason: plan.reason, ticketId }
  }

  /**
   * worker settle 到达时**先**调用：命中 pending 登记 ⇒ 消费并归档（调用方跳过 settled 处理器，防重复落账）。
   * @param {object} record worker 记录（至少 ticketId/sessionId/workspaceDir）
   * @returns {Promise<{handled:boolean, reason?:string, ticketId?:string, sessionId?:string|null}>}
   */
  async function afterSettle(record = {}) {
    const r = isObject(record) ? record : {}
    const ticketId = textOf(r.ticketId)
    if (ticketId === '' || pending.size === 0) return { handled: false, reason: 'not-pending' }
    const row = pending.get(ticketId)
    if (!isObject(row)) return { handled: false, reason: 'not-pending' }
    const recordSessionId = textOf(r.sessionId)
    if (row.sessionId !== '' && recordSessionId !== '' && recordSessionId !== row.sessionId) {
      return { handled: false, reason: 'session-mismatch' }
    }
    if (liveWorkerSessionOf !== undefined) {
      let liveSession
      try {
        liveSession = await liveWorkerSessionOf(ticketId, r)
      } catch {
        liveSession = undefined
      }
      const liveText = textOf(liveSession)
      if (liveText !== '' && recordSessionId !== '' && liveText !== recordSessionId) {
        pending.delete(ticketId)
        trace(`worker settle ${ticketId}: pending archive skipped (superseded live=${liveText} settle=${recordSessionId})`)
        return { handled: false, reason: 'superseded', ticketId }
      }
    }
    pending.delete(ticketId)
    const stopped = await step(stopWorker, ticketId, 'settle-stop')
    const archived = await step(hideWorkerSessionFn, recordSessionId, 'settle-archive')
    trace(`worker settle ${ticketId}: archived after report (session=${recordSessionId || '-'} stopped=${stopped} archived=${archived})`)
    return { handled: true, reason: 'settled-after-report', ticketId, sessionId: recordSessionId || null, stopped, archived }
  }

  return {
    afterReport,
    afterSettle,
    pendingOf: (ticketId) => pending.get(textOf(ticketId)),
    pendingCount: () => pending.size,
    clear: () => pending.clear(),
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / F9-D R1
//
//
// 两块**单一来源**（都在本叶子模块；零 `@deepseek-ai/*` import、零 IO、纯函数 + 可注入 IO）：
//
// ① **worker 生命周期五态派生**：`workerLifecycleStateOf(record)` 是唯一派生函数
//    （spawned/running/done/failed/lost）。展示/计数消费点（`workers.publicRecord`、`board.js` 的
//    worker 行/active 计数）只读它，⛔ 不再各自按原始 `record.status` 拼第二套映射；调度内部判据
//    （并发槽 `countRunningWorkersForWorkspace`、复用闸 `isReusableWorkerRecord`、`decideInFlightDispatch`）
// 仍用**原始 status**（那是派发调度语义，不是生命周期展示，见各调用点注释）。
//
// ② **settle 无报告即时判定**：纯判定 `workerNoReportVerdictOf` + 注入 IO 的落地器
//    `createWorkerSettleNoReportGuard`。worker 会话 settle 时若票仍 `running` 且无有效报告
//    （无 report 工具落账、无文本兜底结构化报告）⇒ 立即 `needs_you(reason=worker-no-report)`
//    + 注入总管一行 + 看板 attention + 审计（复用既有 `watchdog/alert` 事件 ⇒ ⛔ 不新增事件 kind），
//    ⛔ 不等 `running-timeout` 的 20min。
//    job-teardown 签名：settle 时名下仍有未完成后台 job / host jobs 事件显示 teardown ⇒ **只标注风险**
//    （「后台 job 可能被宿主 teardown」）；jobs API 不可得 ⇒ 不判定（⛔ 不伪造因果）。
//    （D3 补）：命中后对执行者会话补**幂等** stop+归档（复用 workers.stop/hideWorkerSession；失败 fail-soft，
// 不阻断判定），落地结果记入 `ticket.flow.noReport.settleTeardown`。
// ---------------------------------------------------------------------------

/** worker 生命周期五态（派生值；⛔ 不是 state 字段、⛔ 不是新事件 kind）。 */
export const WORKER_LIFECYCLE_STATE = Object.freeze({
  SPAWNED: 'spawned',
  RUNNING: 'running',
  DONE: 'done',
  FAILED: 'failed',
  LOST: 'lost',
})

/**
 * 原始 `record.status` → 生命周期五态（**唯一映射表**）。
 *
 * 口径（消费方只读派生结果，不再自行判断）：
 *  - `starting`/`idle`/`paused` ⇒ `spawned`：会话已创建、当前无在飞 turn（idle 等下一轮 / paused 被暂停）；
 *  - `running` ⇒ `running`：turn 在飞；
 *  - `settled` ⇒ `done`；`settle-error`/`error`/`card-failed` ⇒ `failed`；
 *  - `stopped`/`disposed`/`missing` ⇒ `lost`（会话已注销/不可解析/停止）。
 *  - 未知/缺失 status：有 `settledAt` ⇒ done；否则 `lost`（保守：未证实在跑，仅影响展示，不触发任何动作）。
 */
const WORKER_LIFECYCLE_BY_RAW_STATUS = Object.freeze({
  starting: Object.freeze({ state: 'spawned', reason: 'starting' }),
  idle: Object.freeze({ state: 'spawned', reason: 'idle' }),
  paused: Object.freeze({ state: 'spawned', reason: 'paused' }),
  running: Object.freeze({ state: 'running', reason: 'running' }),
  settled: Object.freeze({ state: 'done', reason: 'settled' }),
  'settle-error': Object.freeze({ state: 'failed', reason: 'settle-error' }),
  error: Object.freeze({ state: 'failed', reason: 'error' }),
  'card-failed': Object.freeze({ state: 'failed', reason: 'card-failed' }),
  stopped: Object.freeze({ state: 'lost', reason: 'stopped' }),
  disposed: Object.freeze({ state: 'lost', reason: 'disposed' }),
  missing: Object.freeze({ state: 'lost', reason: 'missing' }),
})

/**
 * worker 记录 → 生命周期五态（**唯一派生函数**；纯函数、永不抛）。
 *
 * @param {object} record worker 记录（`workers.getWorker()` / `listWorkers()` / board 行）
 * @returns {{state:'spawned'|'running'|'done'|'failed'|'lost', reason:string, rawStatus:string}}
 */
export function workerLifecycleStateOf(record) {
  const row = isObject(record) ? record : {}
  const rawStatus = textOf(row.status)
  const mapped = Object.hasOwn(WORKER_LIFECYCLE_BY_RAW_STATUS, rawStatus)
    ? WORKER_LIFECYCLE_BY_RAW_STATUS[rawStatus]
    : undefined
  if (isObject(mapped)) return { state: mapped.state, reason: mapped.reason, rawStatus }
  if (textOf(row.settledAt) !== '') return { state: WORKER_LIFECYCLE_STATE.DONE, reason: 'settled-at', rawStatus }
  return { state: WORKER_LIFECYCLE_STATE.LOST, reason: 'unknown-status', rawStatus }
}

/** settle 无报告判定的 suppress reason 表（测试/报告引用；⛔ 不是状态值）。 */
export const WORKER_NO_REPORT_SUPPRESS = Object.freeze({
  TICKET_MISSING: 'ticket-missing',
  TICKET_NOT_RUNNING: 'ticket-not-running',
  SESSION_MISMATCH: 'session-mismatch',
  PAUSE_REQUESTED: 'pause-requested',
  CHAIN_PAUSED: 'chain-paused',
  CHAIN_NEEDS_YOU: 'chain-needs-you',
  INSTALL_GATE: 'install-gate',
  TEXT_REPORT: 'text-report',
  REPORT_LANDED: 'report-landed',
  SETTLE_ERROR: 'settle-error',
  NO_RECORD: 'no-record',
})

/** `needs_you` 原因（worker 结算但无有效报告；status-normalize 已登记为合法 reason）。 */
export const WORKER_NO_REPORT_REASON = 'worker-no-report'

/** 看板 attention 告警 kind（落 `state.watchdog.alerts`；`watchdog/alert` 事件 kind 不变）。 */
export const WORKER_NO_REPORT_ALERT_KIND = 'worker-no-report'

/** job-teardown 证据新鲜度窗口（settle 即时判定只认窗口内的 teardown/消失证据）。 */
export const WORKER_JOB_TEARDOWN_WINDOW_MS = 30 * 60 * 1000

/** 注入/告警文案里的风险标注（用户/总管可见；⛔ 不作因果结论）。 */
export const WORKER_JOB_TEARDOWN_NOTE = '后台 job 可能被宿主 teardown（只标注风险，不作因果结论）'

const toNumberOrUndefined = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
const isoOf = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null)
const msOf = (value) => {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/** 票最近一次 attempt 的 `startedAt`（毫秒；无 ⇒ undefined）。 */
function lastAttemptStartedMsOf(ticket) {
  const rows = isObject(ticket) && Array.isArray(ticket.attempts) ? ticket.attempts : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (!isObject(rows[index])) continue
    const ms = msOf(rows[index].startedAt)
    if (ms !== undefined) return ms
  }
  return undefined
}

/**
 * 票面是否已有 **report 工具落账**证据（用于 settle 判定「有报告不误报」；纯函数、永不抛）。
 *
 * 证据 = `result.reportedAt` / `flow.reportedAt` / `review.requestedAt` 中最新者；
 * 与**最后一条 attempt 的 startedAt** 比较（旧 attempt 残留的 reportedAt 不算本 attempt 的报告；
 * 与 `tickets.js#isStaleResult` 同口径的时序思路）。时间缺失 ⇒ 保守 `true`（有证据字段就算有报告，
 * 宁可少报 worker-no-report，也不误判正常交付的 worker）。
 *
 * @param {object} ticket 票 raw 行
 * @returns {boolean}
 */
export function workerReportLandedOf(ticket) {
  if (!isObject(ticket)) return false
  const result = isObject(ticket.result) ? ticket.result : {}
  const flow = isObject(ticket.flow) ? ticket.flow : {}
  const review = isObject(ticket.review) ? ticket.review : {}
  const stamps = [msOf(result.reportedAt), msOf(flow.reportedAt), msOf(review.requestedAt)].filter((value) => value !== undefined)
  if (stamps.length === 0) return false
  const reportedMs = Math.max(...stamps)
  const attemptStartMs = lastAttemptStartedMsOf(ticket)
  if (attemptStartMs === undefined) return true
  // 1s 容差：同一事件链里 reportedAt 可能略早于 attempt.startedAt（同一 now() 两次取值）。
  return reportedMs >= attemptStartMs - 1000
}

/**
 * job-teardown 签名判定（纯函数；⛔ 不伪造因果）。
 *
 * @param {{jobs?:object, sessionId?:string, nowMs?:number, windowMs?:number, ticketLastActivityMs?:number}} input
 *   `jobs` = `{apiAvailable:boolean, unfinishedCount:number, teardown?:{jobId,cause,atMs,inferred}}`
 * @returns {{suspected:boolean, cause:string, jobId:string, unfinishedCount:number, apiAvailable:boolean, inferred:boolean, note:string}}
 */
export function workerJobTeardownRiskOf(input = {}) {
  const i = isObject(input) ? input : {}
  const jobs = isObject(i.jobs) ? i.jobs : {}
  const apiAvailable = jobs.apiAvailable === true
  const nowMs = toNumberOrUndefined(i.nowMs) ?? Date.now()
  const windowMs = toNumberOrUndefined(i.windowMs) !== undefined && i.windowMs > 0 ? i.windowMs : WORKER_JOB_TEARDOWN_WINDOW_MS
  const unfinishedCount = Number.isInteger(jobs.unfinishedCount) && jobs.unfinishedCount > 0 ? jobs.unfinishedCount : 0
  const teardown = isObject(jobs.teardown) ? jobs.teardown : undefined
  const base = { suspected: false, cause: '', jobId: '', unfinishedCount: 0, apiAvailable, inferred: false, note: '' }
  if (!apiAvailable) {
    // 宿主 jobs API 不可得 ⇒ 不判定（⛔ 不把「看不到」当「没有」、⛔ 不误报）。
    return { ...base, note: 'jobs-api-unavailable' }
  }
  const jobId = textOf(teardown?.jobId)
  const atMs = toNumberOrUndefined(teardown?.atMs)
  const fresh = atMs === undefined || Math.max(0, nowMs - atMs) <= windowMs
  if (unfinishedCount > 0) {
    return {
      suspected: true,
      cause: 'unfinished-job',
      jobId,
      unfinishedCount,
      apiAvailable,
      inferred: teardown?.inferred === true,
      note: WORKER_JOB_TEARDOWN_NOTE,
    }
  }
  if (teardown !== undefined && fresh) {
    return {
      suspected: true,
      cause: textOf(teardown.cause) || 'teardown',
      jobId,
      unfinishedCount: 0,
      apiAvailable,
      inferred: teardown.inferred === true,
      note: WORKER_JOB_TEARDOWN_NOTE,
    }
  }
  return { ...base, note: teardown !== undefined ? 'teardown-stale' : 'no-job-evidence' }
}

/**
 * settle 无报告**纯判定**（⛔ 无 IO / 无 timer / 0 等待；单测 fixture 直接断言）。
 *
 * 判定顺序（命中即 suppress；告警条件见最后）：
 *  1) 票不存在/票状态非 running（含 done/paused/needs_you/queued/stopped/abandoned 等）；
 *  2) 无 settle 记录（record.ticketId 空）；
 *  3) settle 带 host error（既有失败上报路径会转 needs_you(failed) ⇒ 不抢语义）；
 *  4) superseded：票当前 workerSessionId 与本条 settle 会话不一致（迟到/旧 worker；交既有 superseded 抑制）；
 *  5) 暂停/门禁态：`pauseRequested` / 链 paused / 链 needs_you / 安装门 pending；
 *  6) 文本兜底成功（结构化【执行者文本报告】被解析）；
 *  7) report 工具已落账（result/flow/review 时间戳 ≥ 本 attempt 起点）。

 *
 * @param {object} input
 * @param {object} [input.ticket] 票 raw 行（running）
 * @param {object} [input.chain] 链 raw 行（可缺）
 * @param {object} [input.record] worker 记录（ticketId/sessionId/lastEventAt）
 * @param {{error?:any, stopReason?:string}} [input.settle]
 * @param {boolean} [input.textReportFound] 文本兜底结构化报告解析成功
 * @param {boolean} [input.reportLanded] report 工具落账（缺省用 {@link workerReportLandedOf} 现算）
 * @param {object} [input.jobs] job 风险输入（见 {@link workerJobTeardownRiskOf}）
 * @param {number} [input.nowMs]
 * @returns {{alarm:boolean, reason:string, ticketId:string, chainId:string, sessionId:string,
 *   lastActivityAt:string|null, lastActivityMs:number|undefined, ageMs:number|undefined, retryable:boolean,
 *   stopReason:string, jobRisk:object}}
 */
export function workerNoReportVerdictOf(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = toNumberOrUndefined(i.nowMs) ?? Date.now()
  const record = isObject(i.record) ? i.record : {}
  const ticket = isObject(i.ticket) ? i.ticket : undefined
  const chain = isObject(i.chain) ? i.chain : undefined
  const settle = isObject(i.settle) ? i.settle : {}
  const base = {
    alarm: false,
    reason: '',
    ticketId: textOf(ticket?.id) || textOf(record.ticketId),
    chainId: textOf(ticket?.chainId) || textOf(chain?.id),
    sessionId: textOf(record.sessionId),
    lastActivityAt: null,
    lastActivityMs: undefined,
    ageMs: undefined,
    retryable: true,
    stopReason: textOf(settle.stopReason) || 'completed',
    jobRisk: { suspected: false, cause: '', jobId: '', unfinishedCount: 0, apiAvailable: false, inferred: false, note: 'not-evaluated' },
  }
  if (textOf(record.ticketId) === '') return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.NO_RECORD }
  if (ticket === undefined) return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.TICKET_MISSING }
  if (textOf(ticket.status) !== 'running') return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.TICKET_NOT_RUNNING }
  if (settle.error !== undefined) return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.SETTLE_ERROR }
  const liveSessionId = textOf(ticket.workerSessionId)
  const recordSessionId = textOf(record.sessionId)
  if (liveSessionId !== '' && recordSessionId !== '' && liveSessionId !== recordSessionId) {
    return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.SESSION_MISMATCH }
  }
  if (isObject(ticket.pauseRequested)) return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.PAUSE_REQUESTED }
  if (chain !== undefined) {
    const chainStatus = textOf(chain.status)
    if (chainStatus === 'paused') return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.CHAIN_PAUSED }
    if (chainStatus === 'needs_you') return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.CHAIN_NEEDS_YOU }
    if (isObject(chain.installGate) && textOf(chain.installGate.state) === 'pending') {
      return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.INSTALL_GATE }
    }
  }
  if (i.textReportFound === true) return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.TEXT_REPORT }
  const reportLanded = i.reportLanded === undefined ? workerReportLandedOf(ticket) : i.reportLanded === true
  if (reportLanded) return { ...base, reason: WORKER_NO_REPORT_SUPPRESS.REPORT_LANDED }
  // 上次活动（settle 文案/告警要写「上次活动时间」）：worker 最后事件 > 票 updatedAt > 本 attempt 起点。
  const activityCandidates = [msOf(record.lastEventAt), msOf(ticket.updatedAt), msOf(ticket.result?.reportedAt), lastAttemptStartedMsOf(ticket)]
    .filter((value) => value !== undefined)
  const lastActivityMs = activityCandidates.length === 0 ? undefined : Math.max(...activityCandidates)
  const jobRisk = workerJobTeardownRiskOf({ jobs: i.jobs, nowMs, ticketLastActivityMs: lastActivityMs })
  return {
    ...base,
    alarm: true,
    reason: WORKER_NO_REPORT_REASON,
    lastActivityAt: isoOf(lastActivityMs),
    lastActivityMs,
    ageMs: lastActivityMs === undefined ? undefined : Math.max(0, nowMs - lastActivityMs),
    jobRisk,
  }
}

/** 时长短文案（settle 文案用；例 `3m` / `2h10m`）。 */
function humanAgeOf(ms) {
  const total = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
  if (total <= 0) return '0s'
  const minutes = Math.floor(total / 60)
  if (minutes < 1) return `${total}s`
  const hours = Math.floor(minutes / 60)
  if (hours === 0) return `${minutes}m`
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h${rest}m`
}

/**
 * worker-no-report 注入/告警文案（含**票号/指针/上次活动/建议动作**；job-teardown 只标风险）。
 *
 * @param {object} input verdict + `{workspace?, pointer?, managerSessionId?}`
 * @returns {string} ≤900 字符
 */
export function workerNoReportAlertTextOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticketId = textOf(i.ticketId) || '?'
  const chainId = textOf(i.chainId)
  const sessionId = textOf(i.sessionId) || '?'
  const stopReason = textOf(i.stopReason) || 'completed'
  const lastActivityAt = textOf(i.lastActivityAt)
  const ageMs = toNumberOrUndefined(i.ageMs)
  const pointer = textOf(i.pointer)
  const jobRisk = isObject(i.jobRisk) ? i.jobRisk : {}
  const lines = [
    `【执行者无报告】${ticketId}${chainId === '' ? '' : `（链 ${chainId}）`}：执行者会话 ${sessionId} 已结算（${stopReason}），但票仍 running 且无有效报告（settle 时无 report 工具落账、无文本兜底结构化报告）。`,
    `上次活动：${lastActivityAt || '未知'}${ageMs === undefined ? '' : `（约 ${humanAgeOf(ageMs)} 前）`}｜已即时置 needs_you(reason=${WORKER_NO_REPORT_REASON})，不等 running-timeout 阈值。`,
  ]
  if (jobRisk.suspected === true) {
    const detail = [
      `证据=${textOf(jobRisk.cause) || 'teardown'}`,
      textOf(jobRisk.jobId) === '' ? '' : `job=${textOf(jobRisk.jobId)}`,
      Number.isInteger(jobRisk.unfinishedCount) && jobRisk.unfinishedCount > 0 ? `未完成=${jobRisk.unfinishedCount}` : '',
      jobRisk.inferred === true ? '【推断】' : '',
    ].filter((row) => row !== '')
    lines.push(`后台 job：${WORKER_JOB_TEARDOWN_NOTE}（${detail.join('，')}）。`)
  } else if (jobRisk.apiAvailable !== true) {
    lines.push('后台 job：宿主 jobs API 不可得 ⇒ 不判定（⛔ 不误报，也⛔ 不编造 teardown 因果）。')
  }
  lines.push(`建议动作：retry=superagent_ticket_retry({id:"${ticketId}"}) 重派新执行者（首选）｜stop=superagent_ticket_stop 终止；先看子会话与 ${pointer || 'state.json'} 证据再定。`)
  if (textOf(i.managerSessionId) === '') {
    lines.push('总管目标不可解析：本行未直投总管；已落看板 attention（watchdog 告警通道会向秘书注入）。')
  }
  const text = lines.join('\n')
  return text.length > 900 ? `${text.slice(0, 899)}…` : text
}

/**
 * settle 无报告落地器（IO 全部注入 ⇒ 单测 0 等待、无 timer）。
 *
 * deps（除 trace/now 外都可用 fake；生产接线见 `plugin/index.js#handleSettled`）：
 *  - `readLive({record}) -> {workspace, ticket, chain}`（只读取一次 state 快照）
 *  - `jobsSnapshot({record, sessionId, workspace}) -> {apiAvailable, unfinishedCount, teardown}`
 *  - `textOfResult(result) -> string`（生产=`settledTextOf`）
 *  - `isTextReport(text) -> boolean`（生产=`parseWorkerTextReport(text).found===true`）
 *  - `markNeedsYou({workspace, ticket, chain, verdict, text}) -> {ok, ticket?, code?}`
 *    （生产=withState 事务内 `tickets.transition(...,'needs_you',{needsYouReason:worker-no-report,flow:{...}})`）
 *  - `advanceChain({workspace, ticket, record}) -> any`（生产=`flow.advance`，把链置 needs_you(reason 透传)）
 *  - `resolveManager({workspace, ticket, chain}) -> {sessionId, name?, via?}`
 *  - `injectManager({workspace, sessionId, text, ticketId, chainId, verdict}) -> {delivered, mode?, reason?}`
 *  - `pushAlert({workspace, ticketId, chainId, sessionId, text, verdict}) -> {ok, key?}`
 *  - `stopWorker({ticketId, sessionId}) -> any`｜`hideWorkerSession(sessionId) -> any`
 *    （guard 命中后的**幂等**收尾；生产复用 `workers.stop`/`hideWorkerSession`，失败 fail-soft）
 *  - `recordOutcome({workspace, ticketId, verdict, injection, alert, advanced, settleTeardown}) -> any`（best-effort 落票面证据）
 *  - `pointerOf({workspace, ticketId, ticket}) -> string`
 *
 * @param {object} [deps]
 * @returns {{handleSettled:(record?:object, result?:any, error?:any)=>Promise<object>}}
 */
export function createWorkerSettleNoReportGuard(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readLive = typeof d.readLive === 'function' ? d.readLive : undefined
  const jobsSnapshot = typeof d.jobsSnapshot === 'function' ? d.jobsSnapshot : undefined
  const textOfResult = typeof d.textOfResult === 'function' ? d.textOfResult : () => ''
  const isTextReport = typeof d.isTextReport === 'function' ? d.isTextReport : () => false
  const markNeedsYou = typeof d.markNeedsYou === 'function' ? d.markNeedsYou : undefined
  const advanceChain = typeof d.advanceChain === 'function' ? d.advanceChain : undefined
  const resolveManager = typeof d.resolveManager === 'function' ? d.resolveManager : undefined
  const injectManager = typeof d.injectManager === 'function' ? d.injectManager : undefined
  const pushAlert = typeof d.pushAlert === 'function' ? d.pushAlert : undefined
  const stopWorker = typeof d.stopWorker === 'function' ? d.stopWorker : undefined
  const hideWorkerSession = typeof d.hideWorkerSession === 'function' ? d.hideWorkerSession : undefined
  const recordOutcome = typeof d.recordOutcome === 'function' ? d.recordOutcome : undefined
  const pointerOf = typeof d.pointerOf === 'function'
    ? d.pointerOf
    : ({ workspace, ticketId }) => (textOf(workspace) === '' ? '' : `${textOf(workspace)}/${SUPERAGENT_DIR}/state.json tickets/${textOf(ticketId)}`)
  const trace = typeof d.trace === 'function' ? d.trace : () => {}
  const now = typeof d.now === 'function' ? d.now : () => Date.now()
  /**
   * 幂等登记：`ticketId|sessionId` ⇒ 已执行过 stop/hide（重复 settle/竞态重入不重复停；
   * 报告路径的 `workerStopGate` 另有一套 pending 登记，二者入口互斥见 `plugin/index.js#handleSettled`）。
   */
  const finalized = new Set()

  /**
   *guard 命中后的**幂等**收尾（stop + 归档隐藏执行者会话）。
   *
   * 背景（lead 早期 D1 复核）：guard 命中后直接 return 会跳过旧路径
   * `settledProcessor → onReport → workerStopGate.afterReport`（即时停 + 归档）⇒ 执行者会话可能残留侧栏/registry。
   * settle 已到达 ⇒ 此处停会话不会触发宿主「Background subagent … was stopped before it finished」假通知。
   * 两个依赖都 fail-soft：异常只 trace/返回 false，⛔ 不影响判定结果与 needs_you 落账。
   *
   * @param {{ticketId:string, sessionId:string}} input
   * @returns {Promise<{attempted:boolean, deduped:boolean, stopped:boolean, archived:boolean, reason?:string}>}
   */
  async function finalizeSettledWorker(input = {}) {
    const i = isObject(input) ? input : {}
    const ticketId = textOf(i.ticketId)
    const sessionId = textOf(i.sessionId)
    const key = `${ticketId}|${sessionId}`
    if (finalized.has(key)) return { attempted: false, deduped: true, stopped: false, archived: false }
    // 先登记再 await：并发重复 settle 在第一个 await 前已去重。
    finalized.add(key)
    if (stopWorker === undefined && hideWorkerSession === undefined) {
      return { attempted: false, deduped: false, stopped: false, archived: false, reason: 'teardown-not-wired' }
    }
    let stopped = false
    let archived = false
    if (stopWorker !== undefined && ticketId !== '') {
      try {
        stopped = (await stopWorker({ ticketId, sessionId })) !== false
      } catch (stopError) {
        trace(`worker settle ${ticketId}: teardown stop failed: ${errorText(stopError).slice(0, 160)}`)
      }
    }
    if (hideWorkerSession !== undefined && sessionId !== '') {
      try {
        archived = (await hideWorkerSession(sessionId)) !== false
      } catch (archiveError) {
        trace(`worker settle ${ticketId}: teardown archive failed: ${errorText(archiveError).slice(0, 160)}`)
      }
    }
    trace(`worker settle ${ticketId}: teardown after worker-no-report (session=${sessionId || '-'} stopped=${stopped} archived=${archived})`)
    return { attempted: true, deduped: false, stopped, archived }
  }

  /**
   * settle 入口（在既有 `settledProcessor` 之前调用；命中 ⇒ 调用方必须跳过 settled 处理器，
   * 否则会二次合成 report 把刚置的 needs_you 覆盖成 done）。
   */
  async function handleSettled(record = {}, result, error) {
    if (readLive === undefined || markNeedsYou === undefined || pushAlert === undefined) {
      return { handled: false, reason: 'guard-not-wired' }
    }
    try {
      const ticketId = textOf(record?.ticketId)
      if (ticketId === '') return { handled: false, reason: WORKER_NO_REPORT_SUPPRESS.NO_RECORD }
      const live = await readLive({ record, result, error })
      if (!isObject(live) || !isObject(live.ticket)) return { handled: false, reason: WORKER_NO_REPORT_SUPPRESS.TICKET_MISSING }
      const workspace = textOf(live.workspace)
      if (workspace === '') return { handled: false, reason: 'no-workspace' }
      let text = ''
      try { text = textOfResult(result) } catch { text = '' }
      let textReportFound = false
      try { textReportFound = isTextReport(text) === true } catch { textReportFound = false }
      let jobs = { apiAvailable: false }
      if (jobsSnapshot !== undefined) {
        try { jobs = await jobsSnapshot({ record, sessionId: textOf(record?.sessionId), workspace }) } catch { jobs = { apiAvailable: false } }
      }
      const nowMs = now()
      const verdict = workerNoReportVerdictOf({
        ticket: live.ticket,
        chain: live.chain,
        record,
        settle: { error, stopReason: textOf(result?.stopReason) },
        textReportFound,
        reportLanded: workerReportLandedOf(live.ticket),
        jobs,
        nowMs,
      })
      if (verdict.alarm !== true) {
        trace(`worker settle ${ticketId}: no-report judge skipped (${verdict.reason})`)
        return { handled: false, reason: verdict.reason, verdict }
      }
      let manager
      if (resolveManager !== undefined) {
        try { manager = await resolveManager({ workspace, ticket: live.ticket, chain: live.chain }) } catch { manager = undefined }
      }
      const managerSessionId = textOf(manager?.sessionId)
      const textLine = workerNoReportAlertTextOf({
        ...verdict,
        stopReason: verdict.stopReason,
        managerSessionId,
        pointer: pointerOf({ workspace, ticketId, ticket: live.ticket }),
      })
      const marked = await markNeedsYou({ workspace, ticket: live.ticket, chain: live.chain, verdict, text: textLine, managerSessionId })
      const markedCode = textOf(marked?.code)
      if (marked?.ok === false && markedCode.startsWith('ticket-')) {
        // 并发/竞态：settle 处理期间票已被其它路径移出 running ⇒ 不抢语义、不告警。
        trace(`worker settle ${ticketId}: no-report judge raced (${markedCode})`)
        return { handled: false, reason: `race-${markedCode}`, verdict }
      }
      let advanced
      if (marked?.ok !== false && advanceChain !== undefined) {
        try { advanced = await advanceChain({ workspace, ticket: marked?.ticket ?? live.ticket, record }) } catch (advanceError) {
          trace(`worker settle ${ticketId}: chain advance after worker-no-report failed: ${errorText(advanceError).slice(0, 160)}`)
        }
      }
      let injection = { attempted: false, delivered: false, reason: managerSessionId === '' ? 'manager-unresolvable' : 'not-attempted' }
      if (managerSessionId !== '' && injectManager !== undefined) {
        try {
          const sent = await injectManager({ workspace, sessionId: managerSessionId, text: textLine, ticketId, chainId: verdict.chainId, verdict })
          injection = {
            attempted: true,
            delivered: sent?.delivered === true,
            ...(textOf(sent?.mode) === '' ? {} : { mode: textOf(sent.mode) }),
            ...(textOf(sent?.reason) === '' && textOf(sent?.code) === '' ? {} : { reason: textOf(sent?.reason) || textOf(sent?.code) }),
          }
        } catch (injectError) {
          injection = { attempted: true, delivered: false, reason: `inject-threw:${errorText(injectError).slice(0, 120)}` }
        }
      }
      let alert = { ok: false, key: '', code: 'not-attempted' }
      try {
        const pushed = await pushAlert({ workspace, ticketId, chainId: verdict.chainId, sessionId: verdict.sessionId, text: textLine, verdict })
        alert = { ok: pushed?.ok !== false, key: textOf(pushed?.key), code: '' }
      } catch (alertError) {
        alert = { ok: false, key: '', code: `alert-threw:${errorText(alertError).slice(0, 120)}` }
        trace(`worker settle ${ticketId}: watchdog attention push failed: ${errorText(alertError).slice(0, 160)}`)
      }
      // 早期版本 F9-D D3：判定命中后补**幂等**收尾（stop+归档；settle 已到达 ⇒ 不触发假停止通知）。
      // ⛔ 不阻断判定：收尾失败只影响 settleTeardown 记录，needs_you/attention/注入照常。
      const settleTeardown = await finalizeSettledWorker({ ticketId, sessionId: verdict.sessionId })
      const markedOk = marked?.ok !== false
      const outcome = {
        ticketId,
        chainId: verdict.chainId,
        sessionId: verdict.sessionId,
        needsYouReason: WORKER_NO_REPORT_REASON,
        stateUpdated: markedOk,
        lastActivityAt: verdict.lastActivityAt,
        ageMs: verdict.ageMs ?? null,
        jobRisk: verdict.jobRisk,
        managerSessionId,
        injection,
        alert,
        settleTeardown,
        advanced: isObject(advanced) ? { action: textOf(advanced.action), reason: textOf(advanced.reason), status: textOf(advanced.status) } : null,
        at: isoOf(nowMs),
      }
      if (recordOutcome !== undefined) {
        try { await recordOutcome({ workspace, ticketId, verdict, outcome }) } catch { /* best-effort */ }
      }
      trace(`worker settle ${ticketId}: WORKER-NO-REPORT -> needs_you(${WORKER_NO_REPORT_REASON}) attention=${alert.ok} manager=${managerSessionId || '-'} injected=${injection.delivered} jobRisk=${textOf(verdict.jobRisk?.cause) || 'none'} stateUpdated=${markedOk} stopped=${settleTeardown.stopped} archived=${settleTeardown.archived}`)
      return { handled: true, reason: WORKER_NO_REPORT_REASON, verdict, outcome, injection, alert, advanced, marked, settleTeardown }
    } catch (guardError) {
      try { trace(`worker settle no-report guard failed: ${errorText(guardError).slice(0, 160)}`) } catch { /* ignore */ }
      return { handled: false, reason: 'guard-error' }
    }
  }

  return { handleSettled }
}
