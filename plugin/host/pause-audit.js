/**
 * pause-audit.js — 早期版本 / 0.6.50 环4
 *
 * **暂停审核 AI 门**（暂停请求两方一致才 applied）的纯逻辑核心：
 *  - 秘书/lead 的**自主** `superagent_pause` 不再立即真暂停：先在账本登记 `pending-audit`
 *    （`state.pauseAudit.pending` + 目标行 `pauseAuditPending` 标记），**只冻结新派发/新环，不打断在飞**；
 *  - 由独立审核 AI（host 层创建/复用**独立会话**，见 index.js `createPauseAuditSessionRunner`）复核并给
 *    approve/reject + 理由 + 证据；approve ⇒ 走既有 pause-core applied 路径；reject ⇒ 不暂停 + 理由留痕；
 *  - 审核超时 / 审核 AI 不可用 ⇒ **默认口径=不暂停 + 告警**（⛔ 绝不静默 applied；口径由 lead 裁定，见环4 plan）；
 *  - 用户明话暂停 / 作息定时暂停 / 旧 `chain_pause` 等内部调用 ⇒ **直通 applied 不过审**
 *    （`source` 归一：user|rhythm|legacy ⇒ direct；仅 secretary ⇒ 过审）。
 *
 * 设计约束（与 早期环4 plan §2 一致）：
 *  - 本模块**纯逻辑**：只改传入的 state 文档，零 IO、零 `@deepseek-ai/*`、永不抛（失败返回 `{ok:false,code,message}`）；
 *  - 不新增注入点（INJECTION_POINTS 仍 I1–I6）；审核 prompt 走会话创建通道，不进注入点清单；
 *  - 审核记录落盘可核：`state.pauseAudit.history[]`（cap `PAUSE_AUDIT_HISTORY_CAP`）+ host 层 `events.jsonl`
 * 事件（`pause/audit-*`）+ 看板只读视图（`pauseAuditViewOf`）。
 *
 * 账本形状（只增字段，不动既有 pauseState/chains/tickets 语义字段）：
 * ```
 * state.pauseAudit = {
 *   schemaVersion: 1,
 *   pending: {
 *     auditId, status:'pending', source:'secretary', scope:'chain'|'ticket'|'workspace', id,
 *     reason, note, by, requestedAt, timeoutMs,
 *     snapshot: { at, scope, id, chain?, tickets[], counts, lastActivityAt },
 *     sessionId,  // 审核 AI 会话 id（host 创建成功后回填；失败/不可用 ⇒ null）
 *   } | null,
 *   history: [ ...同形状记录 + status('applied'|'rejected'|'timeout'|'unavailable'|'cancelled'|'apply-failed')
 *              + decision/decisionReason/evidence/raw/decidedAt/appliedAt/error/auditSessionId ],
 * }
 * ```
 * 目标行标记（只增字段）：`chain.pauseAuditPending = {auditId, at, source, by}` /
 * `ticket.pauseAuditPending = {...}`；dispatcher/advance 经 `dispatchAuditBlockOf` 拒绝新派发。
 */

// 早期版本 R2：生效暂停原因判定单源化 —— 删除 早期环6 的本地镜像，
// 统一委托 pause-core §C.6 `isUserPaused`（pause-core 同为纯逻辑模块：零 IO/零 @deepseek-ai/*，不破坏本模块纯逻辑约束）。
import { isUserPaused } from './pause-core.js'

export const PAUSE_AUDIT_SCHEMA_VERSION = 1

/** 本模块暴露的暂停来源（工具面只允许显式传 secretary|user|rhythm；legacy 由内部调用缺省）。 */
export const PAUSE_AUDIT_SOURCES = Object.freeze(['secretary', 'user', 'rhythm', 'legacy'])
/** 工具面可传的来源（`superagent_pause` 参数 enum）。 */
export const PAUSE_AUDIT_TOOL_SOURCES = Object.freeze(['secretary', 'user', 'rhythm'])
/** 直通 applied（不过审核门）的来源：用户明话 / 作息定时 / 旧内部调用。 */
export const PAUSE_AUDIT_DIRECT_SOURCES = Object.freeze(['user', 'rhythm', 'legacy'])
/** 审核状态（账本记录 status）。 */
export const PAUSE_AUDIT_STATES = Object.freeze([
  'pending', 'applied', 'rejected', 'timeout', 'unavailable', 'cancelled', 'apply-failed',
])
/**
 * 审核超时阈值（毫秒）。
 *
 * 早期版本 R4 E4A-3：90s → **180s**。
 * 依据【已核实】（`早期证据目录` §1）：真机审核子会话 turns=1、steps=**15**、
 * llmMs=**74938**、toolMs=**28090**、decodeMs=57486 ⇒ 总耗时 ≈103s > 旧 90s 兜底 ⇒ 必然 timeout
 * （`settledMs=90006, lastTurnCompleted=false`）。本环同时从 prompt（禁一切工具）+ 工具面（默认全 deny）
 * 两层把审核压回 1 步；180s 覆盖「单步裁决 + 模型/网络抖动」预算。
 * 「可配」= **既有依赖注入口**：`createPauseResumeHooks({pauseAuditTimeoutMs})`（index.js host deps 接线）
 * + runner 入参 `timeoutMs`（单测用小值）；常量仅作缺省回落。
 * ⛔ 不新增 settings 键（settings schema 单一来源 `board.js#SETTINGS_RULES` 属 R2 写面；batch-plan §5 允许「常量+披露」）。
 * 超时口径不变：超时 ⇒ **不暂停 + 告警**（⛔ 绝不静默 applied），由既有 watchdog 巡检扫描驱动。
 */
export const PAUSE_AUDIT_TIMEOUT_MS = 180 * 1000

// ---------------------------------------------------------------------------
// 早期版本 R4 E4A-4：审核会话统计（审计事件可观测）。
//
// 真机定位本次超时靠人翻宿主 session 记录（`~/.dsh/storages/session_projcache/sessions/pause-audit-*.json`
// 的 `sessionStats`/`contextBreakdown`）——插件侧应**自证**：`pause/audit-*` 事件直接带
// steps/llmMs/toolMs/ttftMs/messageTokens。本模块只做**纯归一**（不 IO、不探测宿主）：
//   - 数据来源由 index.js runner 探测宿主只读服务（`ctx.get('sessionQuery').observeSession`）后传入；
//   - 不可得 ⇒ 5 字段 null + `statsSource='unavailable'` + `statsNote` 原因（⛔ 不伪造/不估算；
//     ⛔ 不用宿主 session 记录文件回填冒充自证 —— 违反 P3 口径）。
// ---------------------------------------------------------------------------

/** 审核会话统计字段（顺序稳定；审计事件逐字段落账）。 */
export const PAUSE_AUDIT_STATS_FIELDS = Object.freeze(['steps', 'llmMs', 'toolMs', 'ttftMs', 'messageTokens'])
/** 统计来源标记（如实披露，供审计/报告核对）。 */
export const PAUSE_AUDIT_STATS_SOURCES = Object.freeze({
  /** 宿主只读服务 sessionQuery.observeSession（投影 sessionStats + contextBreakdown）。 */
  HOST_QUERY: 'host-api:sessionQuery',
  /** 审核会话结果对象自带统计（宿主扩展形状；容器测试 fake 可注入）。 */
  RESULT: 'activation-result',
  /** 未裁决/未创建会话/超时前无统计。 */
  PENDING: 'pending',
  /** 不可得（服务缺失/超时/形状不符等；note 写原因）。 */
  UNAVAILABLE: 'unavailable',
})

const statsNumberOf = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)

/**
 * 空统计（不可得/未就绪；5 字段全 null + 原因，⛔ 绝不伪造 0）。
 * @param {string} [reason] 机器可读原因
 * @param {string} [note] 人读原因
 * @param {string} [source] 来源标记（缺省=unavailable）
 * @returns {{steps:number|null, llmMs:number|null, toolMs:number|null, ttftMs:number|null,
 *   messageTokens:number|null, source:string, reason:string, note:string|null, missing:string[]}}
 */
export function emptyPauseAuditSessionStats(reason, note, source) {
  return {
    steps: null,
    llmMs: null,
    toolMs: null,
    ttftMs: null,
    messageTokens: null,
    source: textOf(source) || PAUSE_AUDIT_STATS_SOURCES.UNAVAILABLE,
    reason: textOf(reason) || 'unavailable',
    note: textOf(note) === '' ? null : textOf(note).slice(0, 300),
    missing: [...PAUSE_AUDIT_STATS_FIELDS],
  }
}

/**
 * 归一审审核会话统计（纯函数；接受宿主 `sessionQuery` 投影值或扁平对象；永不抛）。
 *
 * 支持输入形状：
 *  - `{sessionStats:{steps,llmMs,toolMs,ttftMs,...}, contextBreakdown:{messageTokens,...}}`（宿主投影 values）；
 *  - 扁平 `{steps,llmMs,toolMs,ttftMs,messageTokens}`（fake/容器 result 自带统计）；
 *  - 上述任一 .val 包装（projcache 行形状 `{val:{...}}`；只作为兼容读取，不作生产数据源）。
 *
 * @param {object} input
 * @param {{source?:string}} [meta]
 * @returns {{steps:number|null, llmMs:number|null, toolMs:number|null, ttftMs:number|null,
 *   messageTokens:number|null, source:string, reason:string, note:string|null, missing:string[]}}
 */
export function normalizePauseAuditSessionStats(input, meta = {}) {
  const src = isObject(input) ? input : {}
  const m = isObject(meta) ? meta : {}
  const sessionStatsRaw = isObject(src.sessionStats) ? src.sessionStats : (isObject(src.sessionStats?.val) ? src.sessionStats.val : undefined)
  const breakdownRaw = isObject(src.contextBreakdown) ? src.contextBreakdown : (isObject(src.contextBreakdown?.val) ? src.contextBreakdown.val : undefined)
  const pick = (field) => {
    if (isObject(sessionStatsRaw) && sessionStatsRaw[field] !== undefined) return statsNumberOf(sessionStatsRaw[field])
    if (field === 'messageTokens' && isObject(breakdownRaw) && breakdownRaw[field] !== undefined) return statsNumberOf(breakdownRaw[field])
    return statsNumberOf(src[field])
  }
  const out = emptyPauseAuditSessionStats('no-stats-fields', '未从宿主只读服务/结果对象读到任何统计字段')
  out.source = textOf(m.source) || (isObject(src.sessionStats) || isObject(src.contextBreakdown) ? PAUSE_AUDIT_STATS_SOURCES.HOST_QUERY : PAUSE_AUDIT_STATS_SOURCES.RESULT)
  for (const field of PAUSE_AUDIT_STATS_FIELDS) out[field] = pick(field)
  out.missing = PAUSE_AUDIT_STATS_FIELDS.filter((field) => out[field] === null)
  if (out.missing.length === 0) {
    out.reason = 'available'
    out.note = null
  } else if (out.missing.length === PAUSE_AUDIT_STATS_FIELDS.length) {
    out.reason = 'no-stats-fields'
  } else {
    out.reason = 'partial'
    out.note = `缺字段：${out.missing.join(',')}`
  }
  return out
}

/**
 * 审计事件统计字段（展开进 `pause/audit-*` 事件 payload；5 主字段 + 来源/缺项/说明）。
 * @param {object} [stats] normalizePauseAuditSessionStats / emptyPauseAuditSessionStats 的结果
 * @returns {{steps:number|null, llmMs:number|null, toolMs:number|null, ttftMs:number|null,
 *   messageTokens:number|null, statsSource:string, statsMissing:string[], statsNote:string|null}}
 */
export function pauseAuditStatsEventFields(stats) {
  const row = isObject(stats) ? stats : emptyPauseAuditSessionStats('unavailable')
  return {
    steps: statsNumberOf(row.steps),
    llmMs: statsNumberOf(row.llmMs),
    toolMs: statsNumberOf(row.toolMs),
    ttftMs: statsNumberOf(row.ttftMs),
    messageTokens: statsNumberOf(row.messageTokens),
    statsSource: textOf(row.source) || PAUSE_AUDIT_STATS_SOURCES.UNAVAILABLE,
    statsMissing: Array.isArray(row.missing) ? row.missing.map((field) => textOf(field)).filter((field) => field !== '') : [...PAUSE_AUDIT_STATS_FIELDS],
    statsNote: textOf(row.note) === '' ? null : textOf(row.note).slice(0, 300),
  }
}
/**
 * 早期版本 R4 G7：审核会话**清理**（`activation.dispose()` /
 * `workspaceRegistry.archiveSession()`）单步有界超时（毫秒）。
 *
 * 背景（FU 原文「审核会话卡死（宿主 result 不 settle）时的会话清理/句柄残留」）：宿主
 * `activation.dispose()` 会「等待整个子树完全停稳」（ASAR `dsh-subagent-spawn-in-process` README
 * 已核实）；子会话卡死时 dispose/archive 也可能长时间不返回。后台审核任务若无限 await 清理，
 * 任务永不 settle ⇒ `inflightPauseAudits` 残留、`drainPauseAudits()`（卸载/测试）被阻塞。
 * ⇒ 单步清理有界：超时只记 trace + 结构化 `cleanup` 结果，**不阻塞主流程**（超时口径不变=不暂停）。
 * ⛔ 不改 watchdog 超时扫描（`sweepPauseAuditTimeouts`）的兜底结算语义。
 */
export const PAUSE_AUDIT_CLEANUP_TIMEOUT_MS = 5000
/**
 * 早期版本 R4 G8：独立审核会话 sessionId 前缀（单一来源）。
 *
 * 生产 runner 用 `PAUSE_AUDIT_SESSION_PREFIX + <auditId>` 生成 childId（`pause-audit-<auditId>`）；
 * `host/decorate.js` 在 `agent/created` 分类时按同一前缀识别审核会话并装**代码级只读 deny 面**
 * （`AUDIT_FACE_DENY_TOOL_NAMES`）。⛔ 两处不得各写一份前缀字面量（防漂移）。
 */
export const PAUSE_AUDIT_SESSION_PREFIX = 'pause-audit-'
/** 审核历史保留上限（超限丢最旧；审计主档在 events.jsonl）。 */
export const PAUSE_AUDIT_HISTORY_CAP = 20
/** 审核事件 kind（沿用 pause/requested|pause/applied 命名风格）。 */
export const PAUSE_AUDIT_EVENTS = Object.freeze({
  REQUESTED: 'pause/audit-requested',
  APPROVED: 'pause/audit-approved',
  REJECTED: 'pause/audit-rejected',
  TIMEOUT: 'pause/audit-timeout',
  UNAVAILABLE: 'pause/audit-unavailable',
  CANCELLED: 'pause/audit-cancelled',
})
/** 派发/推进冻结的拒绝 code。 */
export const PAUSE_AUDIT_PENDING_CODE = 'pause-audit-pending'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const isoOf = (ms) => new Date(ms).toISOString()

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...(isObject(extra) ? extra : {}) }
}

function ensureState(state) {
  if (!isObject(state)) return undefined
  if (!isObject(state.chains)) state.chains = {}
  if (!isObject(state.tickets)) state.tickets = {}
  return state
}

/** 读暂停审核账本（只读快照；非法/缺失 ⇒ 空壳，不写 state）。 */
export function pauseAuditStateOf(state) {
  const empty = { schemaVersion: PAUSE_AUDIT_SCHEMA_VERSION, pending: null, history: [] }
  if (!isObject(state) || !isObject(state.pauseAudit)) return empty
  const raw = state.pauseAudit
  const pending = isObject(raw.pending) && textOf(raw.pending.auditId) !== '' ? raw.pending : null
  const history = Array.isArray(raw.history) ? raw.history.filter((row) => isObject(row) && textOf(row.auditId) !== '') : []
  return { schemaVersion: PAUSE_AUDIT_SCHEMA_VERSION, pending, history }
}

/** 当前待审记录（无 ⇒ null）。 */
export function pendingPauseAuditOf(state) {
  return pauseAuditStateOf(state).pending
}

/** 是否处于 pending-audit（新派发冻结窗口）。 */
export function hasPendingPauseAudit(state) {
  return pendingPauseAuditOf(state) !== null
}

/** 来源归一：只认 secretary 过审；缺省/未知 ⇒ legacy（直通，保持既有语义）。 */
export function normalizePauseAuditSource(value) {
  const source = textOf(value)
  if (source === 'secretary') return 'secretary'
  if (source === 'user') return 'user'
  if (source === 'rhythm') return 'rhythm'
  return 'legacy'
}

/** 该来源是否需要过审核门（仅秘书自主暂停）。 */
export function requiresPauseAudit(source) {
  return normalizePauseAuditSource(source) === 'secretary'
}

/** 目标匹配：pending 记录是否覆盖同一 scope+id。 */
function pauseAuditMatchesTarget(audit, { scope, id } = {}) {
  if (!isObject(audit)) return false
  const auditScope = textOf(audit.scope)
  const auditId = textOf(audit.id)
  const wantScope = textOf(scope)
  const wantId = textOf(id)
  if (auditScope === '' || auditScope !== wantScope) return false
  if (auditScope === 'workspace') return wantId === ''
  return auditId !== '' && auditId === wantId
}

/**
 * 构造暂停请求快照（审核 AI 的输入；只读、JSON-safe）。
 * @param {object} state
 * @param {{scope:string, id?:string, now?:string}} options
 */
export function buildPauseAuditSnapshot(state, options = {}) {
  const o = isObject(options) ? options : {}
  const scope = textOf(o.scope)
  const id = textOf(o.id)
  const at = textOf(o.now) || new Date().toISOString()
  const snapshot = { at, scope, id, chain: null, tickets: [], counts: { activeChains: 0, activeTickets: 0, runningTickets: 0, queuedTickets: 0 }, lastActivityAt: null }
  if (!isObject(state)) return snapshot
  const chains = isObject(state.chains) ? state.chains : {}
  const tickets = isObject(state.tickets) ? state.tickets : {}
  const activeTicketStatuses = ['queued', 'running', 'needs_you']
  const chainIds = new Set()
  const chainOfId = (chainId) => (isObject(chains[chainId]) ? chains[chainId] : undefined)
  if (scope === 'chain' && id !== '') {
    const chain = chainOfId(id)
    if (isObject(chain)) {
      chainIds.add(id)
      const ticketIds = Array.isArray(chain.tickets) ? chain.tickets.map((row) => textOf(row)) : []
      if (Array.isArray(chain.tasks)) for (const task of chain.tasks) if (isObject(task) && textOf(task.ticketId) !== '') ticketIds.push(textOf(task.ticketId))
      snapshot.chain = {
        id,
        title: textOf(chain.title).slice(0, 200),
        status: textOf(chain.status),
        cursor: Number.isInteger(chain.cursor) ? chain.cursor : null,
        ringCount: Array.isArray(chain.tasks) ? chain.tasks.length : null,
        managerSessionId: textOf(chain.managerSessionId) || null,
        createdAt: textOf(chain.createdAt) || null,
        updatedAt: textOf(chain.updatedAt) || null,
        ticketIds: [...new Set(ticketIds)].slice(0, 50),
      }
    }
  } else if (scope === 'workspace') {
    for (const key of Object.keys(chains)) {
      const chain = chains[key]
      if (!isObject(chain)) continue
      if (['queued', 'running'].includes(textOf(chain.status))) chainIds.add(key)
    }
  }
  const collect = (ticket) => {
    if (!isObject(ticket)) return
    const status = textOf(ticket.status)
    const ticketChainId = textOf(ticket.chainId)
    const inChain = ticketChainId !== '' && chainIds.has(ticketChainId)
    const isTarget = scope === 'ticket' ? textOf(ticket.id) === id : (scope === 'workspace' ? true : inChain)
    if (!isTarget) return
    if (scope === 'chain' && !activeTicketStatuses.includes(status)) return
    if (scope === 'ticket') { /* 单票不论状态都进快照（审核需看当前状态） */ }
    snapshot.tickets.push({
      id: textOf(ticket.id),
      title: textOf(ticket.title).slice(0, 200),
      status,
      chainId: ticketChainId || null,
      ring: Number.isInteger(ticket.ring) ? ticket.ring : null,
      workerSessionId: textOf(ticket.workerSessionId) || null,
      managerSessionId: textOf(ticket.managerSessionId) || null,
      createdAt: textOf(ticket.createdAt) || null,
      updatedAt: textOf(ticket.updatedAt) || null,
      pauseRequestedAt: isObject(ticket.pauseRequested) && textOf(ticket.pauseRequested.at) !== '' ? textOf(ticket.pauseRequested.at) : null,
    })
  }
  for (const ticket of Object.values(tickets)) collect(ticket)
  snapshot.tickets = snapshot.tickets.slice(0, 50)
  snapshot.counts.activeTickets = snapshot.tickets.filter((row) => activeTicketStatuses.includes(row.status)).length
  snapshot.counts.runningTickets = snapshot.tickets.filter((row) => row.status === 'running').length
  snapshot.counts.queuedTickets = snapshot.tickets.filter((row) => row.status === 'queued').length
  snapshot.counts.activeChains = chainIds.size
  const stamps = []
  for (const row of [snapshot.chain, ...snapshot.tickets]) {
    if (!isObject(row)) continue
    for (const key of ['updatedAt', 'createdAt', 'pauseRequestedAt']) if (textOf(row[key]) !== '') stamps.push(row[key])
  }
  if (textOf(state.updatedAt) !== '') stamps.push(state.updatedAt)
  const parsed = stamps.map((value) => ({ value, ms: Date.parse(value) })).filter((row) => Number.isFinite(row.ms))
  if (parsed.length > 0) {
    parsed.sort((left, right) => right.ms - left.ms)
    snapshot.lastActivityAt = parsed[0].value
  }
  return snapshot
}

function markerOf(audit) {
  return { auditId: textOf(audit.auditId), at: textOf(audit.requestedAt) || new Date().toISOString(), source: textOf(audit.source) || 'secretary', by: textOf(audit.by) || null }
}

function applyPendingMarkers(state, audit) {
  const marker = markerOf(audit)
  const scope = textOf(audit.scope)
  const id = textOf(audit.id)
  if (scope === 'chain') {
    const chain = isObject(state.chains) && isObject(state.chains[id]) ? state.chains[id] : undefined
    if (isObject(chain)) chain.pauseAuditPending = marker
  } else if (scope === 'ticket') {
    const ticket = isObject(state.tickets) && isObject(state.tickets[id]) ? state.tickets[id] : undefined
    if (isObject(ticket)) ticket.pauseAuditPending = marker
  }
  // workspace：只靠 state.pauseAudit.pending（全局）；不在每行打标（避免大账本全量写）。
}

/** 清除本次审核在目标行上的标记（auditId 匹配才清，防误清后一轮）。 */
function clearPauseAuditMarkers(state, auditId) {
  const want = textOf(auditId)
  if (want === '' || !isObject(state)) return 0
  let cleared = 0
  for (const row of Object.values(isObject(state.chains) ? state.chains : {})) {
    if (isObject(row) && isObject(row.pauseAuditPending) && textOf(row.pauseAuditPending.auditId) === want) {
      delete row.pauseAuditPending
      cleared += 1
    }
  }
  for (const row of Object.values(isObject(state.tickets) ? state.tickets : {})) {
    if (isObject(row) && isObject(row.pauseAuditPending) && textOf(row.pauseAuditPending.auditId) === want) {
      delete row.pauseAuditPending
      cleared += 1
    }
  }
  return cleared
}

/**
 * 登记 pending-audit（幂等：同目标已有 pending ⇒ duplicate）。
 * @returns {{ok:true, changed:boolean, duplicate:boolean, audit:object} | {ok:false, code:string, message:string}}
 */
export function beginPauseAudit(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'beginPauseAudit: state must be an object')
    const o = isObject(options) ? options : {}
    const scope = textOf(o.scope)
    if (!['chain', 'ticket', 'workspace'].includes(scope)) return fail('invalid-scope', `beginPauseAudit: invalid scope ${scope}`)
    const id = scope === 'workspace' ? '' : textOf(o.id)
    if (scope !== 'workspace' && id === '') return fail('id-required', `beginPauseAudit: scope=${scope} 需要 id`)
    if (scope === 'chain' && (!isObject(doc.chains) || !isObject(doc.chains[id]))) return fail('chain-not-found', `beginPauseAudit: unknown chain ${id}`)
    if (scope === 'ticket' && (!isObject(doc.tickets) || !isObject(doc.tickets[id]))) return fail('ticket-not-found', `beginPauseAudit: unknown ticket ${id}`)
    const at = textOf(o.at) || new Date().toISOString()
    const current = pauseAuditStateOf(doc)
    if (isObject(current.pending) && pauseAuditMatchesTarget(current.pending, { scope, id })) {
      return { ok: true, changed: false, duplicate: true, audit: { ...current.pending } }
    }
    // 同目标若已有 pending（scope 不同但覆盖同一对象）⇒ 也按 duplicate 处理（不叠两层审核门）。
    if (isObject(current.pending)) {
      const pending = current.pending
      const pendingCovers = pauseAuditMatchesTarget(pending, { scope, id })
        || (scope === 'chain' && textOf(pending.scope) === 'ticket' && (isObject(doc.tickets[pending.id]) && textOf(doc.tickets[pending.id].chainId) === id))
        || (scope === 'workspace')
      if (pendingCovers) return { ok: true, changed: false, duplicate: true, audit: { ...pending } }
      // 早期环6：**不同目标第二次暂停请求不得覆盖旧 pending**。
      // 旧实现直接覆盖 state.pauseAudit.pending ⇒ 旧记录丢进 history、旧目标行 `pauseAuditPending`
      // 标记残留 ⇒ dispatchAuditBlockOf 按行标记兜底会**永久冻结**旧目标（R4 §4.1-1）。
      // 处置：只允许单 pending（结构化拒绝 audit-busy，旧 pending/旧标记原样保留）；裁决/取消后可再请求。
      return fail('audit-busy', `已有待审暂停请求 ${textOf(pending.auditId)}（scope=${textOf(pending.scope)} id=${textOf(pending.id) || '(工作区)'}，requestedAt=${textOf(pending.requestedAt) || '-'}）；⛔ 不覆盖旧待审（防旧目标冻结残留），请等其裁决/超时，或先 resume 取消旧请求后再发起`, {
        existing: {
          auditId: textOf(pending.auditId),
          scope: textOf(pending.scope),
          id: textOf(pending.id) || null,
          requestedAt: textOf(pending.requestedAt) || null,
          sessionId: textOf(pending.sessionId) || null,
        },
      })
    }
    const auditId = textOf(o.auditId) || `PA-${at.replace(/[^0-9]/g, '').slice(0, 14)}-${String(current.history.length + 1).padStart(2, '0')}`
    const timeoutMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : PAUSE_AUDIT_TIMEOUT_MS
    const audit = {
      auditId,
      status: 'pending',
      source: 'secretary',
      scope,
      id,
      reason: textOf(o.reason) || 'user',
      note: textOf(o.note).slice(0, 2000),
      by: textOf(o.by) || 'secretary',
      requestedAt: at,
      timeoutMs,
      snapshot: isObject(o.snapshot) ? o.snapshot : buildPauseAuditSnapshot(doc, { scope, id, now: at }),
      sessionId: null,
      decision: null,
      decisionReason: null,
      evidence: [],
      decidedAt: null,
      appliedAt: null,
      raw: null,
      error: null,
    }
    doc.pauseAudit = {
      schemaVersion: PAUSE_AUDIT_SCHEMA_VERSION,
      pending: audit,
      history: Array.isArray(current.history) ? current.history : [],
    }
    applyPendingMarkers(doc, audit)
    doc.updatedAt = at
    return { ok: true, changed: true, duplicate: false, audit: { ...audit } }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/** 回填审核 AI 会话 id（host 创建成功后；只更新仍 pending 的同 auditId 记录）。 */
export function attachPauseAuditSession(state, { auditId, sessionId, at, error } = {}) {
  if (!isObject(state) || !isObject(state.pauseAudit) || !isObject(state.pauseAudit.pending)) return { ok: false, code: 'no-pending' }
  if (textOf(state.pauseAudit.pending.auditId) !== textOf(auditId)) return { ok: false, code: 'audit-mismatch' }
  state.pauseAudit.pending.sessionId = textOf(sessionId) || null
  if (textOf(error) !== '') state.pauseAudit.pending.error = textOf(error).slice(0, 500)
  if (textOf(at) !== '') state.pauseAudit.pending.sessionAt = textOf(at)
  return { ok: true }
}

function recordPatch(state, auditId, patch) {
  const want = textOf(auditId)
  if (want === '' || !isObject(state) || !isObject(state.pauseAudit)) return undefined
  const rows = [state.pauseAudit.pending, ...(Array.isArray(state.pauseAudit.history) ? state.pauseAudit.history : [])]
  for (const row of rows) {
    if (isObject(row) && textOf(row.auditId) === want) {
      Object.assign(row, patch)
      return row
    }
  }
  return undefined
}

/**
 * 结算 pending-audit（把 pending 移入 history + 清目标行标记）。
 * `status` ∈ applied|rejected|timeout|unavailable|cancelled|apply-failed（approved 为中间态，由 host 两步调用）。
 * 幂等：找不到 pending（已被超时/取消结算）⇒ `{ok:true, already:true}`（⛔ 不二次 applied）。
 */
export function resolvePauseAudit(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'resolvePauseAudit: state must be an object')
    const o = isObject(options) ? options : {}
    const auditId = textOf(o.auditId)
    if (auditId === '') return fail('audit-id-required', 'resolvePauseAudit: auditId required')
    const status = textOf(o.status)
    if (!PAUSE_AUDIT_STATES.includes(status)) return fail('invalid-status', `resolvePauseAudit: invalid status ${status}`)
    const at = textOf(o.at) || new Date().toISOString()
    const current = pauseAuditStateOf(doc)
    if (!isObject(current.pending) || textOf(current.pending.auditId) !== auditId) {
      // 迟到的审核结果（已超时/已取消）⇒ 幂等 no-op（⛔ 不再 applied）。
      if (textOf(status) === 'applied' || textOf(status) === 'rejected') {
        const existing = current.history.find((row) => textOf(row.auditId) === auditId)
        if (isObject(existing)) return { ok: true, already: true, audit: { ...existing } }
      }
      return { ok: true, changed: false, audit: null }
    }
    const pending = current.pending
    const patch = {
      status,
      decision: textOf(o.decision) || (status === 'applied' ? 'approve' : (status === 'rejected' ? 'reject' : (status === 'pending' ? null : status))),
      decisionReason: textOf(o.decisionReason).slice(0, 2000),
      evidence: (Array.isArray(o.evidence) ? o.evidence : []).map((row) => (typeof row === 'string' ? row.slice(0, 500) : row)).slice(0, 20),
      decidedAt: at,
      ...(textOf(o.sessionId) !== '' ? { sessionId: textOf(o.sessionId) } : {}),
      ...(textOf(o.raw) !== '' ? { raw: textOf(o.raw).slice(0, 8000) } : {}),
      ...(textOf(o.error) !== '' ? { error: textOf(o.error).slice(0, 1000) } : {}),
      ...(status === 'applied' ? { appliedAt: at } : {}),
      ...(isObject(o.applied) ? { applied: o.applied } : {}),
    }
    Object.assign(pending, patch)
    doc.pauseAudit = {
      schemaVersion: PAUSE_AUDIT_SCHEMA_VERSION,
      pending: null,
      history: [pending, ...(Array.isArray(current.history) ? current.history : [])].slice(0, PAUSE_AUDIT_HISTORY_CAP),
    }
    const cleared = clearPauseAuditMarkers(doc, auditId)
    doc.updatedAt = at
    return { ok: true, changed: true, audit: { ...pending }, clearedMarkers: cleared }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 局部回填历史记录（applied 后补真实结算结果用；只更新同 auditId 的 history/pending 行）。
 * @returns {{ok:true, audit:object|null} | {ok:false, code:string, message:string}}
 */
export function patchPauseAuditRecord(state, { auditId, patch } = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'patchPauseAuditRecord: state must be an object')
    const want = textOf(auditId)
    if (want === '') return fail('audit-id-required', 'patchPauseAuditRecord: auditId required')
    const row = recordPatch(doc, want, isObject(patch) ? patch : {})
    if (row === undefined) return { ok: true, audit: null }
    return { ok: true, audit: { ...row } }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/** 取消同目标的 pending-audit（resume / 用户明话暂停覆盖 / 目标被停止）。 */
export function cancelPauseAuditForTarget(state, { scope, id, at, by, reason } = {}) {
  const current = pauseAuditStateOf(state)
  if (!isObject(current.pending)) return { ok: true, cancelled: null }
  if (!pauseAuditMatchesTarget(current.pending, { scope, id })) return { ok: true, cancelled: null }
  const result = resolvePauseAudit(state, {
    auditId: current.pending.auditId,
    status: 'cancelled',
    decision: 'cancel',
    decisionReason: textOf(reason) || 'cancelled',
    at,
  })
  return { ok: true, cancelled: result.audit ?? null }
}

/**
 * 超时扫描（由既有 host watchdog 巡检驱动，⛔ 不新起 timer）：
 * pending.requestedAt + timeoutMs 已过 ⇒ 结算 status='timeout'（默认口径=不暂停）。
 * @returns {{ok:true, timedOut:object[]}}
 */
export function sweepPauseAuditTimeouts(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'sweepPauseAuditTimeouts: state must be an object')
    const o = isObject(options) ? options : {}
    const nowMs = Number.isFinite(o.nowMs) ? o.nowMs : Date.now()
    const current = pauseAuditStateOf(doc)
    if (!isObject(current.pending)) return { ok: true, timedOut: [] }
    const pending = current.pending
    const requestedMs = Date.parse(textOf(pending.requestedAt))
    if (!Number.isFinite(requestedMs)) return { ok: true, timedOut: [] }
    const timeoutMs = Number.isFinite(pending.timeoutMs) && pending.timeoutMs > 0 ? pending.timeoutMs : PAUSE_AUDIT_TIMEOUT_MS
    const timeoutCapMs = Number.isFinite(o.timeoutMs) && o.timeoutMs > 0 ? o.timeoutMs : timeoutMs
    if (nowMs - requestedMs < timeoutCapMs) return { ok: true, timedOut: [] }
    const result = resolvePauseAudit(doc, {
      auditId: pending.auditId,
      status: 'timeout',
      decision: 'timeout',
      decisionReason: `审核超时（>${Math.round(timeoutCapMs / 1000)}s 未裁决）⇒ 按默认口径不暂停`,
      at: isoOf(nowMs),
    })
    return { ok: true, timedOut: result.audit === null ? [] : [result.audit] }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 派发/推进冻结判据（供 dispatcher / chain advance / 任何新派发漏斗调用）：
 * pending-audit 覆盖该链/票/工作区 ⇒ 返回结构化拒绝；否则 undefined。
 * @param {object} state
 * @param {{ticket?:object, chain?:object}} targets
 * @returns {undefined | {code:string, auditId:string, scope:string, targetId:string, message:string}}
 */
export function dispatchAuditBlockOf(state, targets = {}) {
  if (!isObject(state)) return undefined
  const pending = pendingPauseAuditOf(state)
  if (pending === null) return undefined
  const t = isObject(targets) ? targets : {}
  const ticket = isObject(t.ticket) ? t.ticket : undefined
  const chain = isObject(t.chain) ? t.chain : undefined
  const chainIdOf = () => (chain !== undefined && textOf(chain.id) !== '' ? textOf(chain.id) : (ticket !== undefined ? textOf(ticket.chainId) : ''))
  const block = (scope, targetId) => ({
    code: PAUSE_AUDIT_PENDING_CODE,
    auditId: textOf(pending.auditId),
    scope,
    targetId,
    message: `暂停审核中（${textOf(pending.auditId)}）：只冻结新派发/新环，等审核 AI 裁决（approve 才真暂停）`,
  })
  // 全局 pending.dispatchBlockedAt（workspace scope）优先按账本判。
  if (textOf(pending.scope) === 'workspace') return block('workspace', '')
  if (textOf(pending.scope) === 'chain') {
    const pendingChainId = textOf(pending.id)
    if (chainIdOf() === pendingChainId) return block('chain', pendingChainId)
    if (ticket !== undefined && textOf(ticket.chainId) === pendingChainId) return block('chain', pendingChainId)
  }
  if (textOf(pending.scope) === 'ticket') {
    const pendingTicketId = textOf(pending.id)
    if (ticket !== undefined && textOf(ticket.id) === pendingTicketId) return block('ticket', pendingTicketId)
    if (chain !== undefined) {
      const chainTicketIds = Array.isArray(chain.tickets) ? chain.tickets.map((row) => textOf(row)) : []
      if (chainTicketIds.includes(pendingTicketId)) return block('ticket', pendingTicketId)
    }
  }
  // 行标记兜底（pending 记录异常缺失时仍冻结；fail-safe 不放大）。
  if (ticket !== undefined && isObject(ticket.pauseAuditPending)) return block(textOf(ticket.pauseAuditPending.auditId) || pending.auditId, textOf(ticket.id))
  if (chain !== undefined && isObject(chain.pauseAuditPending)) return block(textOf(chain.pauseAuditPending.auditId) || pending.auditId, textOf(chain.id))
  return undefined
}

/**
 * 目标是否已处于「用户生效暂停」（幂等：已暂停不再过审/不重复创建审核会话）。
 *
 * 早期版本 R2：**生效暂停原因判定单源化** —— 早期环6 曾在本模块保留
 * `effectivePauseReasonOfRow` 作为 pause-core §C.6 `effectivePauseReasonOf` 的本地镜像，该镜像在旧账本
 * 边界形态（`status=paused + pausedReason='paused' + pausedFrom 非空`）与 pause-core 漂移（旧镜像误判 user，
 * 见 `早期证据目录` §4.2 /）。本环删除镜像，直接复用 pause-core 已导出的
 * `isUserPaused`（单一实现），两侧不再可能分叉；针对同 fixture 的等价断言见
 * `plugin/test/m81-早期版本-ring2.test.mjs`（g4-01/02/03）。
 *
 * 早期环6：旧实现把**安装门/hold-next-ring 的 paused 也当 already-paused** ⇒
 * `superagent_pause` 直接返回 already-paused、不再走 applyPauseNow ⇒ **丢失 pauseOverlay 旧语义**
 * （设计卡 §C.3/C.6：对设计内暂停只叠加 overlay 记录、不覆盖原原因）。现在只有 user 暂停算已暂停；
 * 设计内暂停继续走审核门 → approve 后 applyPauseNow 写 `pauseOverlay`。
 */
export function isTargetPaused(state, { scope, id } = {}) {
  const s = textOf(scope)
  const targetId = textOf(id)
  if (!isObject(state)) return false
  if (s === 'chain') return isUserPaused(isObject(state.chains) ? state.chains[targetId] : undefined)
  if (s === 'ticket') return isUserPaused(isObject(state.tickets) ? state.tickets[targetId] : undefined)
  const chains = Object.values(isObject(state.chains) ? state.chains : {})
  const tickets = Object.values(isObject(state.tickets) ? state.tickets : {})
  return chains.some((row) => isUserPaused(row)) || tickets.some((row) => isUserPaused(row))
}

/**
 * 归一审核 AI 的**逐条理由**（早期环 T）：
 * `reasons:[{item, verdict:'pass'|'fail', why, pointer}]`；item=条目 key/维度，why=为什么通过/不行的具体理由，
 * pointer=file:line / 证据路径 / item key。容忍别名（key/reason/result/reasoning/evidence）。
 * @param {unknown} value
 * @returns {Array<{item:string, verdict:'pass'|'fail', why:string, pointer:string}>}
 */
export function normalizePauseAuditReasons(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const row of value) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const verdictSource = row.verdict ?? row.result ?? (row.pass === true ? 'pass' : row.pass === false ? 'fail' : '')
    const verdictRaw = textOf(verdictSource).toLowerCase()
    const verdict = ['pass', 'ok', 'met', 'true', '通过'].includes(verdictRaw)
      ? 'pass'
      : (['fail', 'failed', 'gap', 'false', '不通过', '不行'].includes(verdictRaw) ? 'fail' : '')
    const item = textOf(row.item ?? row.key ?? row.target ?? row.check).slice(0, 300)
    const why = textOf(row.why ?? row.reason ?? row.notes ?? row.note ?? row.message).slice(0, 1000)
    const pointer = textOf(row.pointer ?? row.evidence ?? row.ref ?? row.path).slice(0, 500)
    if (item === '' && why === '') continue
    out.push({ item: item || '（未标注条目）', verdict: verdict || 'fail', why, pointer })
  }
  return out.slice(0, 40)
}

/**
 * 从文本提取 JSON 对象候选（**花括号平衡 + 字符串感知**；早期环 T [Q12] 起裁决含嵌套
 * `reasons:[{...}]`，旧 `/\\{...\\}/` 非贪婪正则会在内层 `}` 处截断 ⇒ 解析失败）。
 * @param {string} raw
 * @returns {string[]}
 */
export function jsonObjectCandidatesOf(raw) {
  const out = []
  const text = typeof raw === 'string' ? raw : ''
  let index = 0
  while (index < text.length) {
    const start = text.indexOf('{', index)
    if (start < 0) break
    let depth = 0
    let inString = false
    let escaped = false
    let end = -1
    for (let cursor = start; cursor < text.length; cursor += 1) {
      const ch = text[cursor]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) { end = cursor; break }
      }
    }
    if (end < 0) break
    out.push(text.slice(start, end + 1))
    index = end + 1
  }
  return out
}

/**
 * 解析审核 AI 结构化回执：优先最后一个含 decision 的 JSON 对象；容忍 Markdown 代码块包裹；
 * 兜底识别「decision: approve/reject」或中文「批准/驳回」明确表态。
 * @returns {{decision:'approve'|'reject', reason:string, evidence:string[], reasons:object[], raw:string} | null}
 */
export function parsePauseAuditVerdict(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw.trim() === '') return null
  const normalizeDecision = (value) => {
    const v = textOf(value).toLowerCase()
    if (['approve', 'approved', '通过', '同意', '批准'].includes(v)) return 'approve'
    if (['reject', 'rejected', '驳回', '拒绝', '不同意'].includes(v)) return 'reject'
    return ''
  }
  const candidates = jsonObjectCandidatesOf(raw)
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    let parsed
    try { parsed = JSON.parse(candidates[index]) } catch { continue }
    if (!isObject(parsed)) continue
    const decision = normalizeDecision(parsed.decision ?? parsed.verdict ?? parsed.result)
    if (decision === '') continue
    const evidenceRaw = Array.isArray(parsed.evidence) ? parsed.evidence : (textOf(parsed.evidence) === '' ? [] : [parsed.evidence])
    return {
      decision,
      reason: textOf(parsed.reason ?? parsed.why ?? parsed.message).slice(0, 2000) || (decision === 'approve' ? '审核通过' : '审核驳回'),
      evidence: evidenceRaw.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).slice(0, 20),
      // 早期环 T [Q12]：逐条理由（结构化；带 item key / file:line / 证据路径指针）。
      reasons: normalizePauseAuditReasons(parsed.reasons ?? parsed.reasonList ?? parsed.items),
      raw,
    }
  }
  const lineRe = /(?:decision|verdict|裁决|结论)\s*[:：=]\s*(approve|reject|approved|rejected|批准|驳回|通过|拒绝|同意|不同意)/i
  const lineMatch = raw.match(lineRe)
  if (lineMatch !== null) {
    const decision = normalizeDecision(lineMatch[1])
    if (decision !== '') {
      const reasonMatch = raw.match(/(?:reason|理由)\s*[:：=]\s*(.+)/)
      return {
        decision,
        reason: (reasonMatch === null ? (decision === 'approve' ? '审核通过' : '审核驳回') : reasonMatch[1].trim()).slice(0, 2000),
        evidence: [],
        reasons: [],
        raw,
      }
    }
  }
  return null
}

/** 构造审核 AI 会话 prompt（独立会话；输入=暂停理由+快照；输出=结构化裁决 JSON）。 */
export function buildPauseAuditPrompt({ audit, snapshot, workspace } = {}) {
  const a = isObject(audit) ? audit : {}
  const snap = isObject(snapshot) ? snapshot : (isObject(a.snapshot) ? a.snapshot : {})
  const scope = textOf(a.scope)
  const target = scope === 'workspace' ? '整个工作区' : `${scope === 'chain' ? '任务链' : '工单'} ${textOf(a.id)}`
  return [
    '【独立暂停审核】你是独立审核 AI，职责：依据下方「暂停请求快照 + 理由」**直接裁决**「秘书自主暂停请求」是否合理，输出结构化裁决。',
    // 早期版本 R4 E4A-1：**明确禁一切工具**（旧文案「只做只读判断」被真机审核 AI 理解为
    // 「允许只读工具」⇒ steps=15/toolMs=28090/messageTokens=76199，把上下文翻大后 103s 未裁决 ⇒ 超时；
    // 见 `早期证据目录` §1）。与工具面默认全 deny（audit-deny-policy allowMode='none'）同口径。
    '⛔ 不调用任何工具（含 read/read_image/glob/grep/job_list/session_search 等一切只读工具，无一例外）：不要翻账本/文件/会话记录，不要查看其它会话；你的工具面已全部禁用，任何工具调用都会被拒绝并留痕。',
    '⛔ 不得修改任何文件、账本或状态；⛔ 不得调用暂停/恢复/派发类工具。',
    '⛔ 不要多步探索、不要补充取证：下方「暂停请求快照」就是唯一事实来源，**一步直接给结论**（目标 1 步完成）。',
    '',
    `工作区：${textOf(workspace) || '-'}`,
    `审核请求：${textOf(a.auditId) || '-'}（来源=${textOf(a.source) || 'secretary'}，发起=${textOf(a.by) || '-'}，请求时间=${textOf(a.requestedAt) || '-'}）`,
    `暂停范围：scope=${scope}｜目标=${target}`,
    `暂停理由：${textOf(a.reason) || '-'}`,
    `备注：${textOf(a.note) || '-'}`,
    `超时阈值：${Math.round((Number.isFinite(a.timeoutMs) ? a.timeoutMs : PAUSE_AUDIT_TIMEOUT_MS) / 1000)} 秒（超时按默认口径=不暂停+告警）`,
    '',
    '暂停请求快照（JSON，只读）：',
    JSON.stringify(snap, null, 2).slice(0, 12000),
    '',
    // 早期环 T：
    // 审核 AI 继承 lead 已完成轮次上下文（fork provider 前缀继承；继承失败时用下方摘录兜底），
    // 依据同一上下文复核 scope，**不是只看派生状态**。
    // R2：同一摘录同批补「触发时刻最新用户原文」段（含它时以该段为最新用户口径）。
    '继承的秘书上下文（已完成轮次，只读；含【触发时刻最新用户原话】段时以该段为最新用户口径；审核要基于这份上下文复核 scope，⛔ 不是只看派生状态）：',
    textOf(a.leadContext).slice(0, 12000) || '（无可用秘书上下文摘录：按下方快照与理由独立复核，并在理由中注明上下文不可得）',
    '',
    '审核标准（仅据上方快照与理由逐条判断题，⛔ 不调工具取证）：',
    '1) 暂停范围与理由是否匹配（是否夹带无关对象/过大范围）；',
    '2) 是否有在飞工作/交付会被不必要打断或丢失（keep 语义不打断在飞，但新派发会被冻结）；',
    '3) 是否与用户明确指示冲突（如用户要求继续推进/尽快交付）；',
    '4) 暂停是否会造成不可逆损失（数据/进度/交付）；',
    '5) 证据是否充分（理由是否具体、可核；快照不足时按「理由不充分」裁决，⛔ 不调工具补证）。',
    '',
    '输出要求（必须严格按此格式，最终回复的最后一行是一个 JSON 对象，不要 markdown 代码块/不要前后说明）：',
    // 早期环 T [Q12]：结论 + **逐条理由**（为什么通过/为什么不行；带 item key / file:line / 证据路径指针）。
    '{"decision":"approve","reason":"≤200字具体理由","reasons":[{"item":"条目 key/维度","verdict":"pass","why":"为什么通过/不行（具体可核）","pointer":"file:line 或证据路径或 item key"}],"evidence":["证据1","证据2"]}',
    'decision 只能是 "approve"（同意暂停）或 "reject"（不同意暂停）。reasons 必须逐条给「为什么通过 / 为什么不行」并带指针（item key / file:line / 证据路径）；理由必须具体、可核；不得模棱两可。',
    'Q12 审核门追加审阅项（有 contextRefs 的票/链）：逐票核对 `superagent_report.contextRead` 是否覆盖全部 contextRefs；未声明/漏读/无关键用户原话引用 ⇒ reject 且对应 reason 标 `context-not-read`。',
  ].join('\n')
}

/** 看板只读视图（待审/已拒/超时 可读；不写 state）。 */
export function pauseAuditViewOf(state) {
  const book = pauseAuditStateOf(state)
  const briefOf = (row) => ({
    auditId: textOf(row.auditId),
    state: textOf(row.status) || 'pending',
    source: textOf(row.source) || 'secretary',
    scope: textOf(row.scope),
    targetId: textOf(row.id) || null,
    reason: textOf(row.reason) || null,
    note: textOf(row.note) || null,
    by: textOf(row.by) || null,
    requestedAt: textOf(row.requestedAt) || null,
    decidedAt: textOf(row.decidedAt) || null,
    appliedAt: textOf(row.appliedAt) || null,
    timeoutMs: Number.isFinite(row.timeoutMs) ? row.timeoutMs : null,
    decision: textOf(row.decision) || null,
    decisionReason: textOf(row.decisionReason) || null,
    evidence: Array.isArray(row.evidence) ? row.evidence.slice(0, 10) : [],
    sessionId: textOf(row.sessionId) || null,
    error: textOf(row.error) || null,
  })
  const recent = book.history.slice(0, 5).map(briefOf)
  const counts = { pending: book.pending === null ? 0 : 1, applied: 0, rejected: 0, timeout: 0, unavailable: 0, cancelled: 0, 'apply-failed': 0 }
  for (const row of book.history) {
    const status = textOf(row.status)
    if (Object.prototype.hasOwnProperty.call(counts, status)) counts[status] += 1
  }
  return {
    pending: book.pending === null ? null : briefOf(book.pending),
    recent,
    counts,
    // 看板一行摘要（面板渲染用；无待审/最近记录 ⇒ null，不伪造）。
    line: book.pending !== null
      ? `暂停审核中：${textOf(book.pending.scope)} ${textOf(book.pending.id) || '(工作区)'}（${textOf(book.pending.auditId)}，等独立审核 AI 裁决）`
      : (recent.length === 0 ? null : `最近暂停审核：${recent[0].state}${recent[0].decisionReason === null ? '' : ` · ${recent[0].decisionReason.slice(0, 80)}`}`),
  }
}
