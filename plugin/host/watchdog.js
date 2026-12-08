/**
 * watchdog.js — Superagent M4 watchdog (pure rules + optional timer).
 *
 * 零 `@deepseek-ai/*` import；`scan()` 是纯函数（只读 state，不写文件、不调 ctx），
 * 便于单测与看板复用。定时器只是可选的 `start()/stop()` 包装：
 *   - `setInterval` + `.unref()`：不阻塞进程退出，不在前台等待；
 *   - 每次 tick 用注入的 `loadState()` 读状态、`onAlerts()` 回调，异常只记录不抛。
 *
 * 规则与默认阈值（M4，可被 options 覆盖）：
 *   | 规则 | 默认阈值 | severity |
 *   |---|---|---|
 *   | 工单 running 超时 | 20 分钟（按最后活动时间） | warning |
 *   | 工单 needs_you 等你决定超时 | 60 分钟 | warning |
 *   | 工单 failed 未处理 | 立即（grace 0） | critical |
 *   | 工单 interrupted 未处理 | 立即（grace 0） | warning |
 *   | 工单 blocked_memory（档案阻塞死信） | 立即（阈值 0） | critical |
 *   | 执行者会话丢失（可注入探测） | 立即 | critical |
 *   | 链 paused 超时 | 2 小时 | warning |
 *
 * 语义来源：项目计划 §5.5/§5.6；实现稿 §6.3/§7/§12；analysis/04-t1-chain.md
 *（T1 的 watchdog/heartbeat/day report 语义，只借思路，代码本文件重写）。
 *
 * 早期版本 O3：**链父单 running-timeout 误报收窄**——
 * `route==='manager'` 且无 worker 会话且 chainId 非空的链父单，只要所属链 status=running/paused
 * 就视为「正常长跑」不报 running-timeout（判据单一口径见 `ticket-identity.js#chainParentTimeoutVerdict`）；
 * 链异常态 / 父单孤立（chainId 指向不存在的链）/ 顶层 manager 票仍然按原阈值告警；
 * `needs_you` / `interrupted` 状态分支**不放行**（照常走各自超时判定，避免掩盖真卡死）。
 *
 * 早期版本 / 0.6.35 Ring2（scope P1-1 +）：
 *  - **B1**：链父单补「expected-wait 标记」+「链父单反向指针（chain.parentAssignmentTicketId）」+
 *    「顶层 manager 票按总管会话存活/近期活跃豁免（无活动/孤立照报）」三类判据（见 ticket-identity）；
 *  - **E**：`interrupted-unhandled` 对历史票（`supersededBy` 标记 或 无活跃链+updatedAt 超龄 24h）
 * 豁免（不 fail-open；判定见 `historicalTicketVerdict`）。
 */
import {
  chainParentTimeoutVerdict,
  historicalTicketVerdict,
  MANAGER_ACTIVITY_SILENT_MS,
  HISTORICAL_TICKET_AGE_MS,
} from './ticket-identity.js'
// 早期版本 / 0.6.37 环2：统一六态 + needs_you reason 归因
// （ALERT_KIND 收敛：failed-unhandled/interrupted-unhandled/memory-blocked/worker-session-lost ⇒ needs-you-*）。
import {
  isNonEmptyString,
  textOf,
  deriveChainNeedsYouReason,
  deriveTicketNeedsYouReason,
  fromChainStatus,
  fromTicketStatus,
  isReviewPending,
  normalizeTicket,
  toMs,
  HOLD_NEXT_RING_PAUSED_REASON,
  UNIFIED_STATUS,
  isInstallGatePendingOf,
} from './status-normalize.js'
// F11/R6：上下文归属积压告警的**单一常量来源**（context-attribution.js；
// 触发体=归属 driver，扫描器每轮按 state.contextAttribution.rounds 重探同一 key ⇒ 看板/dismiss 常驻）。
import {
  CONTEXT_BACKLOG_ALERT_KEY_PREFIX,
  CONTEXT_BACKLOG_ALERT_KIND,
  CONTEXT_BACKLOG_THRESHOLD,
} from './context-attribution.js'

/** Default thresholds (ms). Override per watchdog instance. */
export const DEFAULT_THRESHOLDS = Object.freeze({
  runningTimeoutMs: 20 * 60_000,
  needsYouTimeoutMs: 60 * 60_000,
  chainPausedTimeoutMs: 2 * 3_600_000,
  terminalGraceMs: 0,
  memoryBlockedTimeoutMs: 0,
  scanIntervalMs: 60_000,
  // 早期版本 Ring2 B1：顶层 manager 票「总管会话近期活跃」阈值（10min 无活动 ⇒ 不豁免）。
  managerSilentMs: MANAGER_ACTIVITY_SILENT_MS,
  // 早期版本 Ring2 E：历史 interrupted 票「无活跃链 + updatedAt 超龄」豁免阈值（默认 24h）。
  historicalTicketAgeMs: HISTORICAL_TICKET_AGE_MS,
  // 早期环3：pauseRequested 后执行者迟迟不到边界
  // （报告/审阅注入/派发结算）⇒ 只告警不改状态（默认 10min，与 pause-core.PAUSE_FREEZE_TIMEOUT_MS 同值）。
  pauseFreezeTimeoutMs: 10 * 60_000,
})

/**
 * Alert kinds（稳定字符串；早期环2 按 needs_you reason 收敛）。
 *
 * 新扫描只产出：`running-timeout` / `needs-you-timeout` / `needs-you-failed` / `needs-you-interrupted` /
 * `needs-you-memory-blocked` / `needs-you-worker-lost` / `needs-you-unknown` / `chain-paused-timeout` /
 * `pause-freeze-timeout`（早期环3：pauseRequested 后执行者未到边界，只告警不改状态）。
 * 旧 kind（`failed-unhandled`/`interrupted-unhandled`/`memory-blocked`/`worker-session-lost`）保留导出仅作
 * **读兼容**（既有 dismissed/alerts 行仍可识别，design-card §F.4「旧 kind 读兼容 24h」），新扫描不再产出。
 */
export const ALERT_KIND = Object.freeze({
  RUNNING_TIMEOUT: 'running-timeout',
  NEEDS_YOU_TIMEOUT: 'needs-you-timeout',
  NEEDS_YOU_FAILED: 'needs-you-failed',
  NEEDS_YOU_INTERRUPTED: 'needs-you-interrupted',
  NEEDS_YOU_MEMORY_BLOCKED: 'needs-you-memory-blocked',
  NEEDS_YOU_WORKER_LOST: 'needs-you-worker-lost',
  NEEDS_YOU_UNKNOWN: 'needs-you-unknown',
  CHAIN_PAUSED_TIMEOUT: 'chain-paused-timeout',
  // 早期环3：暂停请求后执行者未到边界（只告警，不打断/不改状态）。
  PAUSE_FREEZE_TIMEOUT: 'pause-freeze-timeout',
  // 早期版本 / F9-D R2：**settle 无报告**告警 kind。
  // 该 kind 由 settle 即时判定（`worker-lifecycle.js#createWorkerSettleNoReportGuard`）首发；
  // 起扫描器在票仍 needs_you(worker-no-report) 时**每轮重探同一 key**（`worker-no-report:<ticketId>`）
  // ⇒ 告警行不再因 20min 冷却被 merge 丢弃（看板 attention 持续可见；⛔ 非新事件 kind）。
  WORKER_NO_REPORT: 'worker-no-report',
  // 早期版本 R1-A：**长命令托管登记超时未执行**告警行 kind
  // （⚠ 这是 `state.watchdog.alerts` 数据行 kind，不是 events.jsonl 事件 kind；复用既有 `watchdog/alert`
  // 事件/账本/dismiss/TTL/注入通道；key=`longrun:<id>`；⛔ 新事件 kind/字段）。
  // 扫描/判定在 `host/longrun.js#longrunOverdueRowsOf`，接线在 `watchdog-runner.js#scanOnce`。
  LONGRUN_PENDING: 'longrun-pending',
  // W5 ③：**文件写锁冲突**告警行 kind（`tools/write-lock.mjs acquire` 冲突 exit 2 时落行）
  // （⚠ 这是 `state.watchdog.alerts` 数据行 kind，**不是** events.jsonl 事件 kind；复用既有 `watchdog/alert`
  // 事件/账本/dismiss/TTL 通道；key=`write-lock:<pathKey>`；⛔ 新事件 kind；⛔ 面板 `writeLocks` 段）。
  // 构造侧在 `host/write-lock.js#buildWriteLockConflictAlert`，落账在 `write-lock.js#recordWriteLockConflictAlert`。
  WRITE_LOCK_CONFLICT: 'write-lock-conflict',
  // F11/R6：上下文归属积压（本会话 pending 轮次 > 阈值）。
  // ⚠ 这是**告警行 kind**（state.watchdog.alerts 数据），不是 events.jsonl 事件 kind；advisory info 行
  // 沿用既有看板/dismiss/TTL，⛔ 不走既有告警注入通道（lead 提醒由归属唤醒文本按 signature 注入一次）。
  CONTEXT_UNOWNED_BACKLOG: CONTEXT_BACKLOG_ALERT_KIND,
  // 旧 kind（读兼容；新扫描不产出）
  LEGACY_FAILED_UNHANDLED: 'failed-unhandled',
  LEGACY_INTERRUPTED_UNHANDLED: 'interrupted-unhandled',
  LEGACY_MEMORY_BLOCKED: 'memory-blocked',
  LEGACY_WORKER_SESSION_LOST: 'worker-session-lost',
})

/** 旧 kind → 新 kind（读兼容；merge/dismissed 归一用）。 */
export const LEGACY_ALERT_KIND_MAP = Object.freeze({
  'failed-unhandled': ALERT_KIND.NEEDS_YOU_FAILED,
  'interrupted-unhandled': ALERT_KIND.NEEDS_YOU_INTERRUPTED,
  'memory-blocked': ALERT_KIND.NEEDS_YOU_MEMORY_BLOCKED,
  'worker-session-lost': ALERT_KIND.NEEDS_YOU_WORKER_LOST,
})

/** needs_you reason → alert kind（收敛表；review-pending 静默；user-question 沿用 needs-you-timeout）。 */
function alertKindOfNeedsYouReason(reason) {
  const key = String(reason ?? '')
  if (key === 'failed') return ALERT_KIND.NEEDS_YOU_FAILED
  if (key === 'interrupted') return ALERT_KIND.NEEDS_YOU_INTERRUPTED
  if (key === 'memory-blocked') return ALERT_KIND.NEEDS_YOU_MEMORY_BLOCKED
  if (key === 'worker-lost') return ALERT_KIND.NEEDS_YOU_WORKER_LOST
  if (key === 'user-question') return ALERT_KIND.NEEDS_YOU_TIMEOUT
  if (key === 'review-pending') return null
  return ALERT_KIND.NEEDS_YOU_UNKNOWN
}

/** Severity ordering used for sorting (smaller = more urgent). */
const SEVERITY_RANK = Object.freeze({ critical: 0, warning: 1, info: 2 })

// R2（T-20261205-654）：删除本模块私有旧词表副本（含已删的 stopped / 旧 failed 族）；
// 状态值单一来源 = status-normalize#UNIFIED_STATUS（本文件只用 RUNNING/NEEDS_YOU/PAUSED）。
const TICKET_STATUS = UNIFIED_STATUS
const CHAIN_STATUS = UNIFIED_STATUS

/* 早期版本 R7-B2 / R3-F03：安装门/hold 暂停原因常量与判定**单源**
 * （status-normalize.js 导出；旧本地常量副本删除）。 */

/**
 * 早期版本 A②：链暂停是否属于「待 lead 放行」（holdNextRing）。
 *
 * 背景：总管 approve 带 `holdNextRing:true` ⇒ 链 paused + pausedReason='hold-next-ring'，
 * 是**设计内的 lead 放行等待**（等 lead 决定何时开下一环），不是链卡死 ⇒ 不产生
 * `chain-paused-timeout`（不反复注入、不升 critical）。
 *
 * @param {object} chain 链快照
 * @returns {boolean}
 */
export function isHoldNextRingWaitingChain(chain) {
  if (!isPlainObject(chain)) return false
  return typeof chain.pausedReason === 'string' && chain.pausedReason.trim() === HOLD_NEXT_RING_PAUSED_REASON
}

/**
 * 早期版本 A②：链暂停是否属于「安装门等待」。
 *
 * 背景（真机误报）： 因 `awaiting-install-approval` 暂停满 2h（按用户要求明确
 * 「禁止安装和重启」并离开）⇒ watchdog 报 `chain-paused-timeout` warning，20min 冷却后会继续、连续 2 轮
 * 可升级 critical **上报 lead/用户**。但安装门等待是**设计内的用户门禁等待**（state.selfCheck 另有
 * `installGatePending=1` 独立计数），不是链卡死。
 *
 * 判据（两种既有写法都认；任一命中即豁免）：
 *  1. `chain.pausedReason === 'awaiting-install-approval'`；
 *  2. `chain.installGate.state === 'pending'`。
 * `installGate.state` 为 approved/cleared/cancelled 等其它值、且 pausedReason 不是门禁原因 ⇒ **不豁免**
 * （仍按原逻辑报 chain-paused-timeout，其它 pausedReason 也照旧）。
 *
 * @param {object} chain 链快照
 * @returns {boolean}
 */
export function isInstallGateWaitingChain(chain) {
  // 早期版本 R7-B2 / R3-F03：单一派生 = status-normalize#isInstallGatePendingOf（两字段 trim 判据逐字等价）。
  return isInstallGatePendingOf(chain)
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

const iso = (ms) => new Date(ms).toISOString()

function truncate(text, max = 60) {
  const value = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/** Human-readable duration, e.g. 25m / 2h10m. */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const totalMinutes = Math.floor(ms / 60_000)
  if (totalMinutes < 1) return `${Math.max(1, Math.floor(ms / 1000))}s`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours === 0) return `${minutes}m`
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`
}

/** Session id recorded for a running ticket (workerSessionId / last attempt). */
export function ticketSessionId(ticket) {
  if (!isPlainObject(ticket)) return undefined
  if (isNonEmptyString(ticket.workerSessionId)) return ticket.workerSessionId
  if (isNonEmptyString(ticket.executor?.sessionId)) return ticket.executor.sessionId
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts : []
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const sessionId = attempts[index]?.sessionId
    if (isNonEmptyString(sessionId)) return sessionId
  }
  return undefined
}

/** Latest meaningful timestamp on a ticket (activity proxy). */
function lastActivityMs(ticket) {
  if (!isPlainObject(ticket)) return undefined
  const candidates = [
    toMs(ticket.updatedAt),
    toMs(ticket.endedAt),
    toMs(ticket.pendingDecision?.at),
    toMs(ticket.result?.reportedAt),
    toMs(ticket.lastRetryAt),
    toMs(ticket.createdAt),
  ]
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts : []
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const started = toMs(attempts[index]?.startedAt)
    if (started !== undefined) candidates.push(started)
  }
  const valid = candidates.filter((value) => value !== undefined)
  return valid.length === 0 ? undefined : Math.max(...valid)
}

function chainLastActivityMs(chain) {
  if (!isPlainObject(chain)) return undefined
  const candidates = [toMs(chain.updatedAt), toMs(chain.pausedAt), toMs(chain.endedAt), toMs(chain.createdAt)]
    .filter((value) => value !== undefined)
  return candidates.length === 0 ? undefined : Math.max(...candidates)
}

function resolveNowMs(now) {
  return toMs(now) ?? Date.now()
}

/** Build one alert record (always JSON-safe). */
function makeAlert({ ticketId = null, chainId = null, kind, severity = 'warning', ageMs = 0, message, status, sessionId }) {
  const alert = {
    ticketId: ticketId ?? null,
    chainId: chainId ?? null,
    kind,
    severity,
    ageMs: Number.isFinite(ageMs) && ageMs > 0 ? Math.floor(ageMs) : 0,
    message: String(message ?? ''),
  }
  if (status !== undefined) alert.status = status
  if (sessionId !== undefined) alert.sessionId = sessionId
  return alert
}

/**
 * Suggest a short Chinese action string for one alert (board display / tool output).
 * Pure and total: unknown kinds get a generic guidance string.
 *
 * @param {{kind?:string, ticketId?:string|null, chainId?:string|null}} alert
 * @returns {string}
 */
export function suggestActions(alert) {
  const kind = typeof alert?.kind === 'string' ? alert.kind : ''
  switch (kind) {
    case ALERT_KIND.RUNNING_TIMEOUT:
      return '查看执行者会话是否卡住：可在看板停止/重试，或确认还在跑后延长超时'
    case ALERT_KIND.NEEDS_YOU_TIMEOUT:
      return '工单在等你的决定：打开看板回答/重试/停止（不要让它一直挂着）'
    case ALERT_KIND.NEEDS_YOU_FAILED:
      return '失败工单未处理：看板重试（新建执行者会话）或停止'
    case ALERT_KIND.NEEDS_YOU_INTERRUPTED:
      return '中断工单未处理：重试（新会话）或停止'
    case ALERT_KIND.NEEDS_YOU_MEMORY_BLOCKED:
      return '档案写入受阻：修复 .superagent/memory（权限/内容）后重试，或在看板豁免并留审计'
    case ALERT_KIND.NEEDS_YOU_WORKER_LOST:
      return '执行者会话已丢失：重试（会新建执行者会话）或停止；若刚重启 DSH，先确认历史状态'
    case ALERT_KIND.NEEDS_YOU_UNKNOWN:
      return '状态无法判定：看板核查工单/证据后重试或停止（不要静默挂起）'
    case ALERT_KIND.CHAIN_PAUSED_TIMEOUT:
      return '链暂停超时：看板继续（resume）或停止链；如果是等你决定，先处理那张 needs_you 工单'
    case ALERT_KIND.WORKER_NO_REPORT:
      return '执行者已结束但没有有效报告：看板重试（新建执行者会话）或停止；先查 state.json tickets/<id>/flow.noReport 与子会话'
    // F11/R6：上下文归属积压（本会话 pending 轮次 > 阈值）。
    case ALERT_KIND.CONTEXT_UNOWNED_BACKLOG:
      return '用 superagent_context_attribution(action:"check") 查看未 ack 轮次并补 ack（判不了 ⇒ noOwner:true）'
    // 早期版本 R1-A：长命令托管登记超时未执行（pending / injected 未收到执行记录）。
    case ALERT_KIND.LONGRUN_PENDING:
      return '确认秘书已用后台 job 执行该长命令（看落盘文件）；未执行请补跑，已执行请取消该登记'
    // W5 ③：文件写锁冲突（acquire 已 fail-closed 拒绝；此处只给处置建议）。
    case ALERT_KIND.WRITE_LOCK_CONFLICT:
      return '等对方 release 或改用未冲突文件；⛔ 硬抢；需要时找总管协调环序（冲突明细见 .superagent/tmp/filelock/conflicts.log）'
    default:
      return '打开 fw supreagent 看板查看详情并决定停止/重试/继续'
  }
}

/**
 * Probe one running ticket's worker session. `probeWorker` is injected by the
 * caller (createWatchdog binds ctx/workers); scanAlerts stays pure.
 *
 * @param {object} ticket
 * @param {Function|undefined} probeWorker `(ticket) => 'alive'|'lost'|'unknown'`
 * @returns {'alive'|'lost'|'unknown'}
 */
function probeWorkerState(ticket, probeWorker) {
  if (typeof probeWorker !== 'function') return 'unknown'
  try {
    const result = probeWorker(ticket)
    if (result === true) return 'alive'
    if (result === false) return 'lost'
    if (result === 'alive' || result === 'lost' || result === 'unknown') return result
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * Probe one running manager ticket's manager session (早期版本 Ring2 B1).
 * `options.managerProbe` is injected by the caller (index.js binds agents/live 活动表);
 * scanAlerts stays pure. Returns `{state:'alive'|'lost'|'unknown', lastActivityMs?:number}`.
 *
 * @param {object} ticket
 * @param {object} options scanAlerts options
 * @returns {{state:'alive'|'lost'|'unknown', lastActivityMs?:number}}
 */
function probeManagerSignal(ticket, options) {
  const probe = options?.managerProbe
  if (typeof probe !== 'function') return { state: 'unknown' }
  try {
    const result = probe(ticket)
    if (result === true) return { state: 'alive' }
    if (result === false) return { state: 'lost' }
    if (typeof result === 'string' && ['alive', 'lost', 'unknown'].includes(result)) return { state: result }
    if (isPlainObject(result)) {
      const state = ['alive', 'lost', 'unknown'].includes(result.state) ? result.state : 'unknown'
      const lastActivityMs = typeof result.lastActivityMs === 'number' && Number.isFinite(result.lastActivityMs)
        ? result.lastActivityMs
        : undefined
      return lastActivityMs === undefined ? { state } : { state, lastActivityMs }
    }
    return { state: 'unknown' }
  } catch {
    return { state: 'unknown' }
  }
}

/**
 * Build the ctx-bound manager-session probe used as the default `managerProbe`
 * (早期版本 Ring2 B1). Precedence: explicit `managerAlive` / `managerActivityMs`
 * injectors → `ctx.get('agents')` 存活 + `agents.list()` 不支持活动 ⇒ unknown。
 * 返回 `{state,lastActivityMs?}`；环境答不出 ⇒ `unknown`（**绝不猜 lost/active**）。
 *
 * @param {object} ctx plugin context
 * @param {object} options watchdog options
 * @returns {(ticket:object)=>{state:'alive'|'lost'|'unknown', lastActivityMs?:number}}
 */
export function makeManagerProbe(ctx, options = {}) {
  return (ticket) => {
    const sessionId = isNonEmptyString(ticket?.managerSessionId) ? ticket.managerSessionId : ''
    let lastActivityMs
    if (typeof options.managerActivityMs === 'function') {
      try {
        const value = options.managerActivityMs({ ticketId: ticket?.id, sessionId, ticket })
        if (typeof value === 'number' && Number.isFinite(value)) lastActivityMs = value
      } catch { /* fail-soft */ }
    }
    if (sessionId === '') return lastActivityMs === undefined ? { state: 'unknown' } : { state: 'unknown', lastActivityMs }
    if (typeof options.managerAlive === 'function') {
      try {
        const alive = options.managerAlive({ ticketId: ticket?.id, sessionId, ticket })
        if (alive === false) return lastActivityMs === undefined ? { state: 'lost' } : { state: 'lost', lastActivityMs }
        if (alive === true) return lastActivityMs === undefined ? { state: 'alive' } : { state: 'alive', lastActivityMs }
        return lastActivityMs === undefined ? { state: 'unknown' } : { state: 'unknown', lastActivityMs }
      } catch {
        return lastActivityMs === undefined ? { state: 'unknown' } : { state: 'unknown', lastActivityMs }
      }
    }
    try {
      const agents = ctx?.get?.('agents')
      if (!agents || typeof agents.get !== 'function') return lastActivityMs === undefined ? { state: 'unknown' } : { state: 'unknown', lastActivityMs }
      const agent = agents.get(sessionId)
      const state = agent ? 'alive' : 'lost'
      return lastActivityMs === undefined ? { state } : { state, lastActivityMs }
    } catch {
      return lastActivityMs === undefined ? { state: 'unknown' } : { state: 'unknown', lastActivityMs }
    }
  }
}
/**
 * Pure scan: read a state document and return anomaly alerts.
 *
 * @param {object} state state document from `<workspace>/.superagent/state.json`
 * @param {object} [options]
 * @param {number|string|Date} [options.now] clock (ms / ISO / Date); defaults to Date.now()
 * @param {object} [options.thresholds] overrides for DEFAULT_THRESHOLDS
 * @param {(ticket:object)=>('alive'|'lost'|'unknown'|boolean)} [options.probeWorker]
 * @param {(ticket:object)=>({state:'alive'|'lost'|'unknown', lastActivityMs?:number}|'alive'|'lost'|'unknown'|boolean)} [options.managerProbe]
 * 早期版本 Ring2 B1：顶层 manager 票的总管会话存活/活动探测（缺省 ⇒ unknown ⇒ 保持 O3 旧行为）
 * @returns {{ok:boolean, alerts:Array<object>, scannedAt:string, counts?:object, message?:string}}
 */
export function scanAlerts(state, options = {}) {
  const thresholdOverrides = isPlainObject(options.thresholds) ? options.thresholds : options
  const thresholds = { ...DEFAULT_THRESHOLDS, ...thresholdOverrides }
  const nowMs = resolveNowMs(options.now)
  const scannedAt = iso(nowMs)
  try {
    const alerts = []
    const tickets = isPlainObject(state?.tickets) ? Object.values(state.tickets).filter(isPlainObject) : []
    for (const ticket of tickets) {
      // 早期环2：先做六态归一化（旧 failed/interrupted/blocked_memory ⇒ needs_you(+reason)）。
      const view = normalizeTicket(ticket)
      const status = fromTicketStatus(view.status)
      const needsYouReason = status === 'needs_you' ? deriveTicketNeedsYouReason(view) : ''
      // lead 裁定 7：worker 已交付、等总管审阅（review.state=pending）= 正常进行 ⇒ 不告警。
      const reviewWaiting = status === 'running' && isReviewPending(view)
      const ticketId = isNonEmptyString(view.id) ? view.id : null
      const chainId = isNonEmptyString(view.chainId) ? view.chainId : null
      const activityMs = lastActivityMs(view)
      const ageMs = activityMs === undefined ? 0 : Math.max(0, nowMs - activityMs)
      const title = truncate(view.title)

      if (status === TICKET_STATUS.RUNNING) {
        // 早期环3：用户统一暂停请求已到、等当前步边界冻结 ⇒
        // 该等待是**预期**的（不算 running-timeout / worker-lost）；只有超过冻结阈值仍未到边界才 warning 一条
        // 「执行者未在暂停请求后到边界」（⛔ 不改状态、不打断/不杀会话，人工可 stop）。
        if (isPlainObject(view.pauseRequested)) {
          const requestedMs = toMs(view.pauseRequested.at)
          const freezeAgeMs = requestedMs === undefined ? 0 : Math.max(0, nowMs - requestedMs)
          if (freezeAgeMs >= thresholds.pauseFreezeTimeoutMs) {
            alerts.push(makeAlert({
              ticketId,
              chainId,
              kind: ALERT_KIND.PAUSE_FREEZE_TIMEOUT,
              severity: 'warning',
              ageMs: freezeAgeMs,
              status,
              message: `工单 ${ticketId ?? '?'}${title ? `「${title}」` : ''} 收到暂停请求 ${formatDuration(freezeAgeMs)} 仍未到冻结边界（执行者未报告/审阅未注入/未结算）；暂停请求不会打断执行者，可人工确认后 stop 或等其自然结束。`,
            }))
          }
          continue
        }
        if (reviewWaiting) continue
        // 早期版本 O3：链父单/manager 票正常长跑豁免（链活跃；链异常/孤儿仍告警）。
        // 早期版本 Ring2 B1：补 expected-wait / 链父单反向指针 / 顶层 manager 票会话活动三类判据。
        const managerSignal = view.route === 'manager' ? probeManagerSignal(view, options) : { state: 'unknown' }
        const parentVerdict = chainParentTimeoutVerdict(view, state?.chains, {
          nowMs,
          managerState: managerSignal.state,
          managerLastActivityMs: managerSignal.lastActivityMs,
          managerSilentMs: thresholds.managerSilentMs,
        })
        const exemptParentTimeout = parentVerdict.exempt === true
        if (ageMs >= thresholds.runningTimeoutMs && !exemptParentTimeout) {
          alerts.push(makeAlert({
            ticketId,
            chainId,
            kind: ALERT_KIND.RUNNING_TIMEOUT,
            severity: 'warning',
            ageMs,
            status,
            message: `工单 ${ticketId ?? '?'}${title ? `「${title}」` : ''} 已运行 ${formatDuration(ageMs)}（阈值 ${formatDuration(thresholds.runningTimeoutMs)}），可能卡住。`,
          }))
        }
        const sessionId = ticketSessionId(view)
        if (sessionId !== undefined) {
          const probe = probeWorkerState(view, options.probeWorker)
          if (probe === 'lost') {
            alerts.push(makeAlert({
              ticketId,
              chainId,
              kind: ALERT_KIND.NEEDS_YOU_WORKER_LOST,
              severity: 'critical',
              ageMs,
              status,
              sessionId,
              message: `工单 ${ticketId ?? '?'} 的执行者会话 ${sessionId} 已丢失（进程重启/崩溃或会话已关闭），需要重试或停止。`,
            }))
          }
        }
        continue
      }
      if (status === TICKET_STATUS.NEEDS_YOU) {
        // review-pending = 内部等待（等总管审阅），不计需要人、不告警（lead 裁定 3/7）。
        if (needsYouReason === 'review-pending') continue
        // 早期版本 / F9-D R2：`worker-no-report` **扫描器重探**。
        // D1 时本扫描跳过该 reason（避免 settle 当刻即时告警 + 扫描 needs_you 超时双报）；但 guard 只 pushAlert
        // 一次、`mergeWatchdogAlerts` 在 20min 冷却后会把未再产出的行丢弃 ⇒ 票仍 needs_you 而看板 attention 消失。
        // 口径：票仍 `needs_you(worker-no-report)` ⇒ 每轮产出**同一 key**（`worker-no-report:<ticketId>`）的
        // 告警行（merge 同 key 刷新；注入仍受 merge 既有 20min 冷却/提醒语义约束，⛔ 不每轮注入）。
        // ⛔ 不改票状态（needs_you 由 settle guard 落账）、⛔ 新事件 kind（沿用既有 `watchdog/alert`）。
        if (needsYouReason === 'worker-no-report') {
          alerts.push(makeAlert({
            ticketId,
            chainId,
            kind: ALERT_KIND.WORKER_NO_REPORT,
            severity: 'critical',
            ageMs,
            status,
            message: `工单 ${ticketId ?? '?'}${title ? `「${title}」` : ''} 执行者已结束但无有效报告（reason=worker-no-report），已 ${formatDuration(ageMs)} 未处理；重试或停止。`,
          }))
          continue
        }
        const alertKind = alertKindOfNeedsYouReason(needsYouReason)
        if (alertKind === null) continue
        if (needsYouReason === 'interrupted') {
          // 早期版本 Ring2 E：历史票豁免——显式 supersededBy 标记，或「无活跃链 + updatedAt 超龄 N 天」
          // （默认 24h）。真未处理（近期 / 活跃链内 / 无标记）仍报，不 fail-open。
          const historical = historicalTicketVerdict(view, state?.chains, {
            nowMs,
            historicalTicketAgeMs: thresholds.historicalTicketAgeMs,
          })
          if (historical.historical === true) continue
        }
        const thresholdMs = needsYouReason === 'memory-blocked'
          ? thresholds.memoryBlockedTimeoutMs
          : (needsYouReason === 'failed' || needsYouReason === 'interrupted' || needsYouReason === 'worker-lost')
            ? thresholds.terminalGraceMs
            : thresholds.needsYouTimeoutMs
        if (ageMs < thresholdMs) continue
        const reasonLabel = needsYouReason
        const severity = needsYouReason === 'failed' || needsYouReason === 'memory-blocked' || needsYouReason === 'worker-lost'
          ? 'critical'
          : 'warning'
        alerts.push(makeAlert({
          ticketId,
          chainId,
          kind: alertKind,
          severity,
          ageMs,
          status,
          message: `工单 ${ticketId ?? '?'}${title ? `「${title}」` : ''} 处于 needs_you（reason=${reasonLabel}），已 ${formatDuration(ageMs)} 未处理。`,
        }))
        continue
      }
    }

    const chains = isPlainObject(state?.chains) ? Object.values(state.chains).filter(isPlainObject) : []
    for (const chain of chains) {
      // 早期环2 六态：只有 paused 链有「暂停超时」；needs_you 链由票级 needs-you-* 告警覆盖。
      if (fromChainStatus(chain) !== CHAIN_STATUS.PAUSED) continue
      // 早期版本 A②：安装门等待=设计内的用户门禁等待（selfCheck 另计
      // installGatePending），不是链卡死 ⇒ 不产生 chain-paused-timeout（不反复注入、不升级 critical）。
      // 早期版本 A②：hold-next-ring（待 lead 放行）同属设计内等待 ⇒ 同样豁免。
      // 早期环2：用户统一暂停（pauseReason=user）也是预期等待 ⇒ 豁免（design-card §F.4）。
      if (isInstallGateWaitingChain(chain)) continue
      if (isHoldNextRingWaitingChain(chain)) continue
      if (textOf(chain.pauseReason) === 'user' || textOf(chain.pausedReason) === 'user') continue
      if (textOf(chain.pausedReason) === 'review-pending') continue
      const chainId = isNonEmptyString(chain.id) ? chain.id : null
      const activityMs = chainLastActivityMs(chain)
      const ageMs = activityMs === undefined ? 0 : Math.max(0, nowMs - activityMs)
      if (ageMs >= thresholds.chainPausedTimeoutMs) {
        const progress = `${Number.isInteger(chain.cursor) ? chain.cursor + 1 : '?'}/${Array.isArray(chain.tasks) ? chain.tasks.length : Array.isArray(chain.ticketIds) ? chain.ticketIds.length : '?'}`
        alerts.push(makeAlert({
          chainId,
          kind: ALERT_KIND.CHAIN_PAUSED_TIMEOUT,
          severity: 'warning',
          ageMs,
          status: fromChainStatus(chain),
          message: `链 ${chainId ?? '?'}${isNonEmptyString(chain.title) ? `「${truncate(chain.title)}」` : ''} 已暂停 ${formatDuration(ageMs)}（阈值 ${formatDuration(thresholds.chainPausedTimeoutMs)}，进度 ${progress}）。`,
        }))
      }
    }

    // F11/R6：**未归属轮积压**（逐会话 pending > 阈值）。
    // 告警行沿用既有 watchdog 账本/merge/看板/dismiss/TTL 机制（⚠ 这是告警行数据，不是 events.jsonl 事件 kind）；
    // advisory info ⇒ 既有告警注入通道按既有语义不重复注入（lead 一行提醒由归属 driver 在同一唤醒注入点按
    // `state.contextAttribution.backlog[sessionId].signature` 去重注入）；扫描器每轮重探同一 key ⇒ 看板常驻。
    {
      const attributionDoc = isPlainObject(state?.contextAttribution) ? state.contextAttribution : {}
      const attributionRounds = Array.isArray(attributionDoc.rounds) ? attributionDoc.rounds.filter(isPlainObject) : []
      const pendingBySession = new Map()
      for (const row of attributionRounds) {
        if (textOf(row.status) === 'acked') continue
        const sessionId = textOf(row.sessionId) || 'legacy'
        const group = pendingBySession.get(sessionId) ?? []
        group.push(row)
        pendingBySession.set(sessionId, group)
      }
      for (const [sessionId, rows] of pendingBySession) {
        if (rows.length <= CONTEXT_BACKLOG_THRESHOLD) continue
        let oldestMs = nowMs
        for (const row of rows) {
          const at = toMs(row.closedAt)
          if (at !== undefined && at < oldestMs) oldestMs = at
        }
        const realSessionId = sessionId === 'legacy' ? '' : sessionId
        alerts.push({
          key: `${CONTEXT_BACKLOG_ALERT_KEY_PREFIX}${sessionId}`,
          kind: ALERT_KIND.CONTEXT_UNOWNED_BACKLOG,
          severity: 'info',
          // advisory：只首次出现时通知（既有注入通道亦会因 advisory 抑制）⇒ ⛔ 不升级 critical、不刷屏。
          advisory: true,
          ticketId: null,
          chainId: null,
          sessionId: realSessionId === '' ? null : realSessionId,
          ageMs: Math.max(0, nowMs - oldestMs),
          message: `上下文归属积压：有 ${rows.length} 轮未标记，请补 ack（阈值 >${CONTEXT_BACKLOG_THRESHOLD}）`,
          suggestAction: '用 superagent_context_attribution(action:"ack", rounds:[…], targets:[…]) 补标记',
          title: `上下文积压 ${rows.length} 轮`,
        })
      }
    }

    alerts.sort((left, right) => {
      const rank = (SEVERITY_RANK[left.severity] ?? 9) - (SEVERITY_RANK[right.severity] ?? 9)
      if (rank !== 0) return rank
      return right.ageMs - left.ageMs
    })
    const counts = { total: alerts.length, critical: 0, warning: 0, info: 0 }
    for (const alert of alerts) counts[alert.severity] = (counts[alert.severity] ?? 0) + 1
    return { ok: true, alerts, scannedAt, counts }
  } catch (error) {
    return {
      ok: false,
      alerts: [],
      scannedAt,
      code: 'internal',
      message: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Build the ctx-bound session probe used as the default `probeWorker`.
 * Precedence: explicit `workerAlive` → `getWorker` → `ctx.get('agents').get(sessionId)`.
 * Returns 'unknown' whenever the environment cannot answer (never guesses "lost").
 *
 * @param {object} ctx plugin context
 * @param {object} options watchdog options
 * @returns {(ticket:object)=>{state:'alive'|'lost'|'unknown', sessionId?:string}}
 */
function makeWorkerProbe(ctx, options = {}) {
  return (ticket) => {
    const sessionId = ticketSessionId(ticket)
    if (sessionId === undefined) return { state: 'unknown' }
    if (typeof options.workerAlive === 'function') {
      try {
        const alive = options.workerAlive({ ticketId: ticket?.id, sessionId, ticket })
        if (alive === false) return { state: 'lost', sessionId }
        if (alive === true) return { state: 'alive', sessionId }
        return { state: 'unknown', sessionId }
      } catch {
        return { state: 'unknown', sessionId }
      }
    }
    if (typeof options.getWorker === 'function') {
      try {
        const record = options.getWorker(ticket?.id)
        return { state: record ? 'alive' : 'lost', sessionId }
      } catch {
        return { state: 'unknown', sessionId }
      }
    }
    try {
      const agents = ctx?.get?.('agents')
      if (!agents || typeof agents.get !== 'function') return { state: 'unknown', sessionId }
      return { state: agents.get(sessionId) ? 'alive' : 'lost', sessionId }
    } catch {
      return { state: 'unknown', sessionId }
    }
  }
}

/**
 * Create the M4 watchdog.
 *
 * @param {object} ctx plugin context (`ctx.get('agents')` for the default probe)
 * @param {object} [options]
 * @param {object} [options.thresholds] overrides for DEFAULT_THRESHOLDS
 * @param {number} [options.scanIntervalMs=60000] timer period
 * @param {()=>Promise<object>|object} [options.loadState] state provider for `start()` (e.g. storage.readState bound to workspace)
 * @param {(result:{ok:boolean,alerts:object[],scannedAt:string,counts?:object})=>any} [options.onAlerts]
 *        called on each timer scan when alerts exist (or always when `onAlertsAlways` is true)
 * @param {boolean} [options.onAlertsAlways=false]
 * @param {(input:{ticketId?:string,sessionId:string,ticket:object})=>boolean} [options.workerAlive]
 * @param {(ticketId:string)=>object|undefined} [options.getWorker]
 * @param {{info?:Function,warn?:Function}} [options.logger]
 * @param {Function} [options.now] clock (tests)
 * @returns {object} `{scan, suggestActions, start, stop, status, rules, makeProbe}`
 */
export function createWatchdog(ctx, options = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(isPlainObject(options.thresholds) ? options.thresholds : {}) }
  const config = {
    thresholds,
    scanIntervalMs: Number.isInteger(options.scanIntervalMs) && options.scanIntervalMs > 0 ? options.scanIntervalMs : thresholds.scanIntervalMs,
    loadState: typeof options.loadState === 'function' ? options.loadState : undefined,
    onAlerts: typeof options.onAlerts === 'function' ? options.onAlerts : undefined,
    onAlertsAlways: options.onAlertsAlways === true,
    logger: options.logger,
    now: typeof options.now === 'function' ? options.now : undefined,
  }
  const probe = makeWorkerProbe(ctx, options)
  // 早期版本 Ring2 B1：顶层 manager 票的总管会话探测（缺省用 ctx agents 存活；活动信号由注入方提供）。
  const managerProbe = typeof options.managerProbe === 'function' ? options.managerProbe : makeManagerProbe(ctx, options)
  const state = {
    running: false,
    timer: null,
    inFlight: false,
    lastScanAt: null,
    lastAlertCount: 0,
    lastCounts: { total: 0, critical: 0, warning: 0, info: 0 },
    lastError: null,
    scans: 0,
  }

  const clockNow = () => (config.now ? config.now() : Date.now())

  /**
   * Pure scan bound to this watchdog's thresholds + worker probe.
   * @param {object} stateDoc state document
   * @param {number|string|Date} [now]
   */
  const scan = (stateDoc, now) => scanAlerts(stateDoc, {
    now: now ?? clockNow(),
    thresholds: config.thresholds,
    probeWorker: (ticket) => probe(ticket).state,
    managerProbe: (ticket) => managerProbe(ticket),
  })

  const tick = async () => {
    if (state.inFlight) return
    state.inFlight = true
    try {
      if (typeof config.loadState !== 'function') {
        state.lastError = 'no-state-provider'
        return
      }
      const stateDoc = await config.loadState()
      const result = scan(stateDoc)
      state.scans += 1
      state.lastScanAt = result.scannedAt
      state.lastAlertCount = result.alerts.length
      if (result.counts) state.lastCounts = { ...result.counts }
      if (result.alerts.length > 0 || config.onAlertsAlways) {
        if (typeof config.onAlerts === 'function') {
          try {
            await config.onAlerts(result)
          } catch (error) {
            state.lastError = `onAlerts: ${error instanceof Error ? error.message : String(error)}`
            config.logger?.warn?.(`superagent watchdog onAlerts failed: ${state.lastError}`)
          }
        }
      }
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error)
      config.logger?.warn?.(`superagent watchdog scan failed: ${state.lastError}`)
    } finally {
      state.inFlight = false
    }
  }

  /**
   * Start the optional non-blocking timer. Never throws.
   * @returns {{ok:boolean, running?:boolean, already?:boolean, code?:string, message?:string}}
   */
  const start = () => {
    if (state.running) return { ok: true, running: true, already: true }
    if (typeof config.loadState !== 'function') {
      return { ok: false, code: 'no-state-provider', message: 'watchdog.start(): options.loadState is required' }
    }
    try {
      state.timer = setInterval(() => { tick().catch(() => {}) }, config.scanIntervalMs)
      state.timer?.unref?.()
      state.running = true
      state.lastError = null
      return { ok: true, running: true, intervalMs: config.scanIntervalMs }
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error)
      return { ok: false, code: 'timer-failed', message: state.lastError }
    }
  }

  /** Stop the timer (idempotent). */
  const stop = () => {
    if (state.timer !== null) {
      try {
        clearInterval(state.timer)
      } catch {
        /* ignore */
      }
      state.timer = null
    }
    state.running = false
    return { ok: true, running: false }
  }

  /** Read-only status for the board/probes. */
  const status = () => ({
    ok: true,
    running: state.running,
    intervalMs: config.scanIntervalMs,
    scans: state.scans,
    inFlight: state.inFlight,
    lastScanAt: state.lastScanAt,
    lastAlertCount: state.lastAlertCount,
    lastCounts: { ...state.lastCounts },
    lastError: state.lastError,
    thresholds: { ...config.thresholds },
  })

  return {
    scan,
    suggestActions,
    start,
    stop,
    status,
    rules: { ...config.thresholds },
    makeProbe: () => makeWorkerProbe(ctx, options),
    makeManagerProbe: () => makeManagerProbe(ctx, options),
  }
}
