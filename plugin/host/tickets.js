/**
 * tickets.js — Superagent ticket state machine (pure in-memory logic).
 *
 * 约束（docs/M1-接口约定.md §2）：
 *  - 零 `@deepseek-ai/*` import；不 import ctx；不读写文件；只用纯 JS 逻辑；
 *  - 状态文档由 storage.js 的 `withState(workspace, state => ...)` 持有，本模块只改内存里的
 *    `state.tickets` / `state.counters`（id 用 `storage.nextTicketId(state)` 分配）；
 *  - 合法迁移返回 `{ ok: true, ticket, from, to }`；非法迁移返回 `{ ok: false, code, message }`，**不抛**。
 *
 * 早期版本 / 0.6.37 环2：**统一六态状态机**。
 *  - `TICKET_STATUS` 只有六态：queued/running/paused/needs_you/done/abandoned（⛔ 不自造第七态）；
 *  - R2（T-20261205-654）：删除 `stopped`（与 paused 重叠）⇒ 旧 `stopped` 读时归一为 paused；
 *    写路径 `transition(...,'stopped')` 兼容别名归一为 paused（⛔ 不再产生 stopped）；
 *  - 旧 failed/interrupted/blocked_memory **不再作为状态写入**：读时由 `status-normalize.js` 归一化为
 *    needs_you(+reason)；本模块写路径只写新态（needs_you + needsYouReason）；
 *  - 进入 needs_you 时保留原 `error/result/attempts/evidence/flow/review/pendingDecision` 证据（§A.6）；
 *  - `paused` 可恢复（保留 pausedFrom）；`done`/`abandoned` 真终态不可迁出（重试走 resetForRetry）。
 *
 * 设计来源（只借思路，代码为本项目重写）：
 *  - `实现稿.md §3.1/§3.2`：Ticket 字段与状态机表；
 *  - `项目计划.md §4.3`：状态与"完成必须有结果摘要"的意图；
 *  - 官方原型 `dsh-superagent-prototype src/core/tickets.ts`、`src/core/model.ts:271-320`（MIT，见 THIRD_PARTY_NOTICES.md）。
 */
import { clone as cloneJson, nextTicketId } from './storage.js'
// 早期环 12 /：票类型（类A/B/C）落票；
// 判定/门禁/审阅豁免的单一来源在 `ticket-class.js`（本文件只存字段，缺省不写 = 类A）。
import { normalizeDeliveryClass } from './ticket-class.js'
// 早期版本 / F9-B R4：票状态=唯一权威 ⇒ 每次成功
// transition 同事务驱动 scope item 持久 state（v2 才写；幂等；⛔ 覆盖 lead 显式 abandoned）。
// 驱动放在叶子模块（`scope-item-driver.js`）避免 tickets→scopes→chain→tickets 循环依赖。
import { applyTicketDrivenItemStatesOf } from './scope-item-driver.js'
import {
  isNonEmptyString,
  NEEDS_YOU_REASON,
  deriveTicketNeedsYouReason,
  fromChainStatus,
  fromTicketStatus,
  isLegacyPauseStatus,
  isNeedsYouReason,
  isReviewPending,
  isRetryableStatus,
  isTerminalStatus,
  legacyTicketMappingOf,
  normalizeTicket,
  RETRYABLE_STATUSES,
  TERMINAL_STATUSES,
  toMs,
} from './status-normalize.js'

/** 工单状态（字符串常量表，避免各处硬编码拼写；六态唯一权威见 status-normalize.js）。 */
export const TICKET_STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  PAUSED: 'paused',
  NEEDS_YOU: 'needs_you',
  DONE: 'done',
  // 早期版本 / F9-C R1：
  // 废弃＝需求取消/放弃（⛔ 失败/完成）；仅 lead 明话后经 `superagent_ticket_abandon` 写入；
  // done 不可废弃（只能归档隐藏）；误废走显式 restore（⛔ retry）。
  ABANDONED: 'abandoned',
})

/** 全部合法状态值（按状态机表的顺序）。 */
export const TICKET_STATUSES = Object.freeze(Object.values(TICKET_STATUS))

/**
 * 状态机表：`from → 允许的 to[]`（**只表达前向迁移**；同态视为幂等 patch）。
 *  - `queued`: 派发→running；用户暂停→paused；派发/启动失败→needs_you(reason=failed)；
 *    lead 明话废弃→abandoned。
 *  - `running`: 用户暂停→paused；报告/门禁→needs_you(+reason)；完成→done；
 *    lead 明话废弃→abandoned（工具层对在飞票要求先 stop=paused，⛔ 不直接断在飞 worker）。
 *  - `paused`: resume 补派→queued（pausedFrom=queued）；resume→running（pausedFrom=running）；
 * 暂停期间异常→needs_you；resume 后重新暂停→paused（同态 patch）；lead 明话废弃→abandoned。
 *  - `needs_you`: 人工 retry/继续→queued/running；用户暂停→paused（resumeToReason 记录）；
 *    **仅审阅 approve finalize 路径**可 done；lead 明话废弃→abandoned。
 *  - `done`: 真终态（重试走 resetForRetry / transition(...,'queued')，不在此表）；⛔ 不可废弃。
 *  - `abandoned`: 真终态（普通迁移不可出）；误废恢复走**专用** `restoreAbandonedTicket`（⛔ 不是 transition）。
 *  - 旧 failed/interrupted/blocked_memory 经归一化为 needs_you ⇒ 用 needs_you 行口径。
 *  - R2：`stopped` 不在词表；`transition(...,'stopped')` 在入口归一为 paused（兼容别名）。
 */
const TICKET_TRANSITIONS = Object.freeze({
  [TICKET_STATUS.QUEUED]: Object.freeze([TICKET_STATUS.RUNNING, TICKET_STATUS.PAUSED, TICKET_STATUS.NEEDS_YOU, TICKET_STATUS.ABANDONED]),
  // running → queued 只给「retry 重置路径」（审阅打回换新 attempt / 退避重派），transition() 内按重试重置处理。
  [TICKET_STATUS.RUNNING]: Object.freeze([TICKET_STATUS.QUEUED, TICKET_STATUS.PAUSED, TICKET_STATUS.NEEDS_YOU, TICKET_STATUS.DONE, TICKET_STATUS.ABANDONED]),
  [TICKET_STATUS.PAUSED]: Object.freeze([TICKET_STATUS.QUEUED, TICKET_STATUS.RUNNING, TICKET_STATUS.NEEDS_YOU, TICKET_STATUS.ABANDONED]),
  [TICKET_STATUS.NEEDS_YOU]: Object.freeze([TICKET_STATUS.QUEUED, TICKET_STATUS.RUNNING, TICKET_STATUS.PAUSED, TICKET_STATUS.DONE, TICKET_STATUS.ABANDONED]),
  [TICKET_STATUS.DONE]: Object.freeze([]),
  [TICKET_STATUS.ABANDONED]: Object.freeze([]),
})

/**
 * 真终态：不可直接迁移出去（重试用 resetForRetry 重置为 queued；废弃用专用 restore）。
 * 早期版本 / F9-C R1：+abandoned；R2：删除 stopped（单一权威 = status-normalize#TERMINAL_STATUSES）。
 */
export const TERMINAL_STATUS = TERMINAL_STATUSES

/**
 * 可重试状态：done/needs_you（实现稿 §3.2 retry 行；旧 failed/interrupted/blocked_memory
 * 读时归一化为 needs_you ⇒ 视为可重试；paused 走 resume 不在此列）。
 */
export const RETRYABLE_STATUS = RETRYABLE_STATUSES

/** `transition` 允许通过 patch 写入的字段（白名单；未列出的键被忽略，防止误写状态字段）。 */
const PATCHABLE_FIELDS = Object.freeze([
  'title',
  'verbatim',
  'task',
  'delivery',
  'route',
  'originSessionId',
  'workspaceRoot',
  'chainId',
  'result',
  'evidence',
  'pendingDecision',
  'error',
  'cost',
  // 链运行固定流程的账本字段：
  //  - `review`：审阅门状态 {state, requestedAt, reviewerSessionId, decidedAt, note, rejectCount}；
  //  - `flow`：流程戳 {reportedAt, reviewedAt, chainUpdatedAt, memoryWindowAt, convertedAt, injections[]}。
  'review',
  'flow',
  // 工具层（host/tools-main.js）与 M2 使用的扩展字段
  'reason',
  'notes',
  'lastRetryAt',
  'retriedBy',
  // 早期环2：六态新增白名单字段
  'needsYouReason',
  'needsYouAt',
  'lastNeedsYouReason',
  'lastEndedAt',
  'pausedFrom',
  'pausedAt',
  'pausedBy',
  'pauseReason',
  'pauseRequested',
  'pauseAppliedAt',
  'resumeToReason',
  'convertedToChain',
  // 早期版本 R4：面板统一整理自动收口写入的审计/证据指针
  // （panel-organize#applyTicketClose 的 patch.panelOrganize：reason/evidence/at/by）。
  // 若不进白名单会被 transition 静默丢弃 ⇒ 「自动收口」缺证据指针（审阅可复查性受损）。
  'panelOrganize',
  // 早期环2：审阅交不到总管时「该等待表示为 queued」的原因（manager-ring-unregistered/manager-busy）。
  'queuedReason',
  'queuedAt',
  // 早期版本 / F9-C R1：废弃审计字段（by/reason 由工具层显式传；
  // from/at 由 transition 写入 ⇒ 误废 restore 可保留原状态/原票/证据）。
  'abandonedBy',
  'abandonReason',
  'abandonedFromChainId',
])

const STATUS_SET = new Set(TICKET_STATUSES)
const TERMINAL_SET = new Set(TERMINAL_STATUS)

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const asText = value => (typeof value === 'string' ? value : '')
const nowIso = () => new Date().toISOString()
/**
 * 是否合法**新态**状态值（只认六态；旧值经 status-normalize 归一化后判断）。
 * 需要兼容旧值判定时用 `isTicketStatusLike` 或 status-normalize.isRetryableStatus 等。
 */
export function isTicketStatus(value) {
  return STATUS_SET.has(value)
}

/** 是否已知状态（六态或旧值；用于写前校验/兼容读）。 */
export function isTicketStatusLike(value) {
  return STATUS_SET.has(value) || legacyTicketMappingOf(value) !== undefined
}

/** 是否真终态（旧值经归一化后判断：旧 failed/interrupted/blocked_memory 不是终态）。 */
function isTerminal(value) {
  return isTerminalStatus(value)
}

/** 逻辑状态（旧值→六态；未知⇒needs_you）。 */
function logicalStatusOf(value) {
  return fromTicketStatus(value)
}

/** `from → to` 是否在状态机表内（from 可为旧值，先归一化；to 必须是六态）。 */
function canTransition(from, to) {
  const allowed = TICKET_TRANSITIONS[fromTicketStatus(from)]
  return Array.isArray(allowed) && allowed.includes(to)
}

/** 确保 state 有 tickets/counters 容器（纯内存；不写文件）。返回 false 表示 state 不可用。 */
function ensureState(state) {
  if (!isObject(state)) return false
  if (!isObject(state.tickets)) state.tickets = {}
  if (!isObject(state.counters)) state.counters = { ticket: 0, chain: 0 }
  if (!Number.isInteger(state.counters.ticket)) state.counters.ticket = 0
  return true
}

/** 按 id 或 ticket 对象解析出 state 里的那张工单；不在 state 里返回 undefined。 */
function resolveTicket(state, ticketOrId) {
  const id = typeof ticketOrId === 'string' ? ticketOrId : (isObject(ticketOrId) ? ticketOrId.id : undefined)
  if (!isNonEmptyString(id)) return undefined
  return getTicket(state, id)
}

/**
 * 早期版本 R5：建票时随票写入初始 notes（环票 SPEC 自动附注）。
 * 只接受对象行且 `text` 非空字符串；结构保持 `{at,text,sessionId}` 既有口径（可带 kind/auto 审计字段）。
 * 上限 20 行（超出截断；⛔ 不抛，非法行静默丢弃——建票主流程不因附注失败而失败）。
 * @param {unknown} raw
 * @returns {object[]}
 */
function normalizeInitialNotes(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const row of raw) {
    if (out.length >= 20) break
    if (!isObject(row)) continue
    const text = asText(row.text)
    if (text === '') continue
    out.push({ ...row, text })
  }
  return out
}

/**
 * 新建一张工单（queued）。不写文件；state 的容器由调用方（withState）持有。
 * 传入字段宽松归一：缺失/类型不对的字段用安全默认值，不抛。
 */
export function createTicket(state, input) {
  if (!ensureState(state)) return { ok: false, code: 'bad_state', message: 'createTicket: state must be an object with tickets/counters' }
  const source = isObject(input) ? input : {}
  const now = nowIso()
  const id = nextTicketId(state)
  // 早期版本两级派单：route 增加 'manager'（秘书→总管的排链工单）。
  const route = source.route === 'self' ? 'self' : source.route === 'manager' ? 'manager' : 'executor'
  const ticket = {
    id,
    title: isNonEmptyString(source.title) ? source.title.trim() : '未命名工单',
    verbatim: asText(source.verbatim),
    task: asText(source.task),
    delivery: asText(source.delivery),
    originSessionId: asText(source.originSessionId),
    workspaceRoot: asText(source.workspaceRoot),
    route,
    status: TICKET_STATUS.QUEUED,
    chainId: isNonEmptyString(source.chainId) ? source.chainId : null,
    // 归属树补全 U3-①：票所属 scope（来源＝`scope_release` 的 buildReleaseTicketInput / 链内票由
    // `ticketInputFor` 从 `chain.scopeId` 透传）。缺省**不写字段**（旧票形状逐字不变；读侧 null 安全）。
    ...(isNonEmptyString(source.scopeId) && source.scopeId.trim() !== '' ? { scopeId: source.scopeId.trim() } : {}),
    // 早期环 12：显式票类型（类A/B/C）；缺省**不写字段**（旧票形状不变，
    // 读侧 `deliveryClassOf` 缺省按类A）。非法值在此静默忽略（工具层已先做结构化拒绝）。
    ...(normalizeDeliveryClass(source.deliveryClass) !== ''
      ? { deliveryClass: normalizeDeliveryClass(source.deliveryClass) }
      : {}),
    // 早期环 T：动工前必读上下文指针。
    // 缺省**不写字段**（旧票形状不变）；`contextRefs`=原始声明（相对/绝对），
    // `contextRefsResolved`=创建时解析后的绝对路径 + 字节/行数（任务卡注入用，注入不截断）。
    ...(Array.isArray(source.contextRefs) && source.contextRefs.length > 0
      ? { contextRefs: source.contextRefs.filter((row) => typeof row === 'string' && row.trim() !== '') }
      : {}),
    ...(Array.isArray(source.contextRefsResolved) && source.contextRefsResolved.length > 0
      ? { contextRefsResolved: source.contextRefsResolved.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row)) }
      : {}),
    attempts: [],
    result: null,
    evidence: [],
    pendingDecision: null,
    error: null,
    // 扩展字段（工具层/M2 使用；接口约定 §2 的最小集之外，保持默认值避免 undefined 漂移）
    reason: null,
    notes: normalizeInitialNotes(source.notes),
    lastRetryAt: null,
    retriedBy: null,
    cost: null,
    createdAt: now,
    updatedAt: now,
    endedAt: null,
  }
  state.tickets[id] = ticket
  state.updatedAt = now
  return ticket
}

/**
 * 取一张工单；未知 id 返回 undefined。
 * @param {object} state
 * @param {string} id
 */
export function getTicket(state, id) {
  if (!isObject(state) || !isObject(state.tickets) || !isNonEmptyString(id)) return undefined
  // 早期版本 / F9-C R1（最小防线）：普通对象下标会把 `__proto__`/`constructor` 等原型键当命中
  // ⇒ 只认**自有键**（⛔ 返回 Object.prototype 并污染原型）。
  return Object.hasOwn(state.tickets, id) ? state.tickets[id] : undefined
}

/**
 * 列出工单（默认按 createdAt 倒序、再按 id 倒序，即最新在前）。
 *
 * filter 支持：
 *  - 省略/`null`/`'all'`：全部；
 *  - 字符串状态：`'queued'`（旧值 failed/interrupted/blocked_memory 按归一化后状态匹配）；
 *  - 状态数组：`['needs_you','done']`；
 *  - 对象：`{status?, statuses?, route?, chainId?, originSessionId?, limit?, offset?, order?:'asc'|'desc'}`；
 *  - 函数：`ticket => boolean`。
 * 非法 filter 视为"全部"（不抛）；非法 state 返回 `[]`。
 */
export function listTickets(state, filter) {
  if (!isObject(state) || !isObject(state.tickets)) return []
  const all = Object.values(state.tickets).filter(isObject)
  const logicalOf = (ticket) => fromTicketStatus(ticket.status)
  const normalizeWanted = (values) => new Set(values.filter(isTicketStatusLike).map((value) => fromTicketStatus(value)))
  let items = all
  let order = 'desc'
  let limit = Infinity
  let offset = 0

  if (typeof filter === 'function') {
    items = all.filter(ticket => {
      try { return filter(ticket) === true } catch { return false }
    })
  } else if (typeof filter === 'string') {
    if (filter !== 'all') {
      const wanted = normalizeWanted([filter])
      items = all.filter(ticket => wanted.has(logicalOf(ticket)))
    }
  } else if (Array.isArray(filter)) {
    const wanted = normalizeWanted(filter)
    items = wanted.size ? all.filter(ticket => wanted.has(logicalOf(ticket))) : all
  } else if (isObject(filter)) {
    const wanted = normalizeWanted([
      ...(Array.isArray(filter.statuses) ? filter.statuses : []),
      ...(isTicketStatusLike(filter.status) ? [filter.status] : []),
    ])
    if (wanted.size) items = items.filter(ticket => wanted.has(logicalOf(ticket)))
    if (isNonEmptyString(filter.route)) items = items.filter(ticket => ticket.route === filter.route)
    if (isNonEmptyString(filter.chainId)) items = items.filter(ticket => ticket.chainId === filter.chainId)
    if (isNonEmptyString(filter.originSessionId)) items = items.filter(ticket => ticket.originSessionId === filter.originSessionId)
    if (filter.order === 'asc') order = 'asc'
    if (Number.isInteger(filter.limit) && filter.limit >= 0) limit = filter.limit
    if (Number.isInteger(filter.offset) && filter.offset > 0) offset = filter.offset
  }

  const compare = (a, b) => {
    const at = asText(a.createdAt) || ''
    const bt = asText(b.createdAt) || ''
    if (at !== bt) return at < bt ? -1 : 1
    return asText(a.id) < asText(b.id) ? -1 : 1
  }
  items = items.slice().sort(compare)
  if (order === 'desc') items.reverse()
  return items.slice(offset, offset + limit)
}

/**
 * 状态迁移（唯一改 `status` 的入口；非法迁移不抛）。
 *
 * 成功：`{ ok: true, ticket, from, to, fromLegacy?, unchanged?, retried? }`
 *   - `from` 是**逻辑状态**（旧 failed/interrupted/blocked_memory 归一化为 needs_you；原值放 `fromLegacy`）；
 *   - `from === to` 视为"同状态更新"：只应用 patch + updatedAt（幂等，方便工具层更新 result/notes）；
 *   - `to === 'queued'` 且 from 可重试（done/needs_you，含旧失败族）⇒ 执行"重试重置"：
 * 清 endedAt/error/pendingDecision/paused 字段，保留 attempts/evidence，结果带 `retried: true`；
 *     **D8**：旧 `result.summary` 逐字迁入 `attempts[]`（`resultSummary`+`resultAt`），主 result 只删 summary；
 *   - 「新 attempt 起点」迁移（D8，见 `resultMigrationReasonOf`）：retry 重置 / interrupted 恢复重派
 *     `paused→queued` / `queued|paused|needs_you→running` 同样迁移旧摘要；⛔ 同态 patch（running→running）
 * 与 `review.state=pending`（当前报告待审）不迁移；
 *   - 进入 `needs_you` ⇒ 写 `needsYouReason`（patch 显式给值优先；否则按 review/pendingDecision 派生；
 * 缺省 unknown）+ `needsYouAt`；`endedAt=null`，原 endedAt 转存 `lastEndedAt`（证据保留）；
 *   - 进入 `paused` ⇒ 写 `pausedFrom`（逻辑 from）+ `pausedAt` + `pauseReason='user'`；
 *   - **resume 出 `paused`**（to=queued/running/needs_you）⇒ 清当前 paused* 字段
 *     （早期版本 Ring2 C1：与 `host/chain.js:672-677` 链侧 resume 同口径；只清票当前字段，不动历史事件）；
 *     R2：`paused → stopped` 终态迁移已删除；旧 stop 调用归一为同态 paused patch（只刷新时间），
 *     ⛔ 不走 C1 的 from=paused 清理分支（分支顺序：终态判定优先，0.6.39 环2 审阅阻断修复）；
 *   - 进入 `done/abandoned`（真终态）⇒ `endedAt`（patch 显式给值优先）；清 paused 字段，needsYouReason 转存 lastNeedsYouReason。
 * 失败：`{ ok: false, code, message }`，code ∈
 *   `not_found | unknown_status | bad_patch | terminal | invalid_transition | not_retryable | bad_state`
 *
 * patch 只接受白名单字段（见 PATCHABLE_FIELDS），其它键忽略。⛔ 写路径只写六态，绝不写旧失败族状态。
 *
 * @param {object} state
 * @param {object|string} ticketOrId
 * @param {string} to 目标状态（六态）
 * @param {object} [patch]
 */
export function transition(state, ticketOrId, to, patch) {
  if (!isObject(state) || !isObject(state.tickets)) return { ok: false, code: 'bad_state', message: 'transition: state must be an object with a tickets map' }
  const ticket = resolveTicket(state, ticketOrId)
  if (!ticket) return { ok: false, code: 'not_found', message: `transition: unknown ticket "${typeof ticketOrId === 'string' ? ticketOrId : ticketOrId?.id ?? ''}"` }
  // R2（T-20261205-654）：旧 `stopped` 作为**兼容别名**归一为 `paused`（可恢复；⛔ 不再产生 stopped）。
  // 旧账本 raw stopped 行经 fromTicketStatus 同样得到 paused ⇒ 幂等 stop 调用走同态 patch。
  if (isLegacyPauseStatus(to)) to = TICKET_STATUS.PAUSED
  if (!isTicketStatus(to)) {
    return {
      ok: false,
      code: 'unknown_status',
      message: `transition: unknown target status "${String(to)}"（只允许六态：${TICKET_STATUSES.join('/')}；旧 failed/interrupted/blocked_memory 请写 needs_you + needsYouReason）`,
    }
  }
  if (patch !== undefined && !isObject(patch)) return { ok: false, code: 'bad_patch', message: 'transition: patch must be an object when given' }

  const rawFrom = asText(ticket.status)
  const from = fromTicketStatus(rawFrom) // 逻辑 from（旧值归一化）
  const fromLegacy = rawFrom !== '' && rawFrom !== from ? rawFrom : undefined
  const mappedLegacy = legacyTicketMappingOf(rawFrom)
  // 重试重置：`to === 'queued'` 且 from 非 queued（done/needs_you；旧失败族读时归一化为 needs_you；
  // running → queued 只给「审阅打回换新 attempt」等显式重置路径）。paused → queued 是 resume 补派（普通迁移）。
  const retrying = to === TICKET_STATUS.QUEUED && from !== TICKET_STATUS.QUEUED
    && (isRetryableStatus(from) || from === TICKET_STATUS.RUNNING)
  if (to !== from && !retrying && !canTransition(from, to)) {
    const terminal = TERMINAL_SET.has(from)
    const message = terminal
      ? `transition: ticket ${ticket.id} is ${from} (terminal); retry with resetForRetry()/transition(...,'queued') or create a new ticket`
      : `transition: ticket ${ticket.id} cannot go ${from} -> ${to}`
    return { ok: false, code: terminal ? 'terminal' : 'invalid_transition', message }
  }

  const now = nowIso()
  const fields = isObject(patch) ? patch : {}
  const has = name => Object.prototype.hasOwnProperty.call(fields, name)
  // 早期版本 B3：进入「新 attempt 起点」的状态迁移（retry 重置 /
  // interrupt 恢复重派 / queued|paused|needs_you → running）先把旧 `result.summary` 逐字迁入 `attempts[]`
  // （历史摘要保留、不丢证据），再清主 result 里的摘要（queued/running 读侧不再把上一 attempt 的摘要
  // 当当前结果）。必须在 patch 写入**之前**取旧值（patch 可覆写 result）；触发/防误吞判据见
  // `resultMigrationReasonOf`（同态 running→running 与 review-pending 当前结果不迁移）。
  const resultMigrationReason = resultMigrationReasonOf({ from, to, retrying, has, ticket })
  if (resultMigrationReason !== '') {
    migrateResultSummaryToAttempts(ticket, { at: now, reason: resultMigrationReason })
  }
  for (const field of PATCHABLE_FIELDS) {
    if (has(field)) ticket[field] = cloneJson(fields[field])
  }
  // 先记证据：进入非 needs_you 状态时把 needsYouReason 转存（不丢）。
  if (to !== TICKET_STATUS.NEEDS_YOU && isNeedsYouReason(ticket.needsYouReason)) {
    ticket.lastNeedsYouReason = ticket.needsYouReason
  }
  ticket.status = to
  delete ticket.legacyStatus // 写路径抹掉读视图遗留标记（若调用方把视图写回；正常 raw 行没有）
  ticket.updatedAt = now
  if (fromLegacy !== undefined) {
    // 旧行被真实操作触达 ⇒ 只写本次操作影响字段（这里仅状态/时间），保留其它历史字段原样。
    ticket.legacyFromStatus = fromLegacy
  }

  if (to === TICKET_STATUS.RUNNING) {
    ticket.endedAt = null
    // 继续执行：清暂停/在飞暂停标记，needs_you 原因已转存 lastNeedsYouReason。
    if (!has('pausedFrom')) delete ticket.pausedFrom
    delete ticket.pausedAt
    delete ticket.pausedBy
    delete ticket.pauseReason
    delete ticket.pauseRequested
    delete ticket.pauseAppliedAt
    delete ticket.resumeToReason
    if (!has('needsYouReason')) delete ticket.needsYouReason
    delete ticket.needsYouAt
  } else if (to === TICKET_STATUS.PAUSED) {
    const logicalPausedFrom = has('pausedFrom') && typeof fields.pausedFrom === 'string' && fields.pausedFrom !== ''
      ? fields.pausedFrom
      : from
    ticket.pausedFrom = logicalPausedFrom
    if (!has('pausedAt')) ticket.pausedAt = now
    if (!has('pauseReason')) ticket.pauseReason = 'user'
    ticket.endedAt = null
    if (!has('needsYouReason')) delete ticket.needsYouReason
    delete ticket.needsYouAt
  } else if (to === TICKET_STATUS.NEEDS_YOU) {
    const reason = has('needsYouReason') && isNeedsYouReason(fields.needsYouReason)
      ? fields.needsYouReason
      : deriveNeedsYouReasonFromPatch(ticket, fields)
    ticket.needsYouReason = reason
    if (!has('needsYouAt')) ticket.needsYouAt = now
    // 进入 needs_you 非终态：endedAt 置 null，原终态时刻转存 lastEndedAt（审计/归档 cutoff 用）。
    if (typeof ticket.endedAt === 'string' && ticket.endedAt !== '') ticket.lastEndedAt = ticket.endedAt
    ticket.endedAt = null
    if (from === TICKET_STATUS.PAUSED) {
      delete ticket.pausedFrom
      delete ticket.pausedAt
      delete ticket.pausedBy
      delete ticket.pauseReason
      delete ticket.pauseRequested
      delete ticket.pauseAppliedAt
      // 早期版本 Ring2 C1：resume 出 paused 的 needs_you 分支同样清 resumeToReason（沿用 host/chain.js:677 链侧口径）。
      delete ticket.resumeToReason
    }
  } else if (retrying) {
    // 重试 = 回到排队：清掉上一轮的结束时间/错误/待决问题（patch 显式给了就用 patch），保留证据。
    if (!has('endedAt')) ticket.endedAt = null
    if (!has('error')) ticket.error = null
    if (!has('pendingDecision')) ticket.pendingDecision = null
    if (!has('needsYouReason')) delete ticket.needsYouReason
    delete ticket.needsYouAt
    delete ticket.pausedFrom
    delete ticket.pausedAt
    delete ticket.pausedBy
    delete ticket.pauseReason
    delete ticket.pauseRequested
    delete ticket.pauseAppliedAt
    delete ticket.resumeToReason
  } else if (TERMINAL_SET.has(to)) {
    if (has('endedAt') && typeof fields.endedAt === 'string') ticket.endedAt = fields.endedAt
    else if (typeof ticket.endedAt === 'string' && ticket.endedAt !== '') { /* 保留已有结束时间 */ }
    else ticket.endedAt = now
    delete ticket.pausedFrom
    delete ticket.pausedAt
    delete ticket.pausedBy
    delete ticket.pauseReason
    delete ticket.pauseRequested
    delete ticket.pauseAppliedAt
    delete ticket.resumeToReason
    if (!has('needsYouReason')) delete ticket.needsYouReason
    delete ticket.needsYouAt
    // 早期版本 / F9-C R1：进入废弃 ⇒ 记录原状态/时刻（restore 保留原状态；⛔ 物理删除票/证据）。
    // `abandonedBy`/`abandonReason` 若 patch 显式给出已在上面白名单循环写入；这里只补不可覆写的 from/at
    // 与 patch.reason 的审计别名（工具层 `{reason}` 与 B 批字段兼容）。
    if (to === TICKET_STATUS.ABANDONED) {
      if (!isNonEmptyString(ticket.abandonedFrom)) ticket.abandonedFrom = from
      ticket.abandonedAt = now
      if (!has('abandonReason') && typeof fields.reason === 'string' && fields.reason.trim() !== '') {
        ticket.abandonReason = fields.reason.slice(0, 2000)
      }
    }
  } else if (from === TICKET_STATUS.PAUSED) {
    // 早期版本 / 0.6.39 Ring2 C1：
    // 票 `resume(pausedFrom=queued)` 走这里（from=paused → to=queued；paused 不在 RETRYABLE_STATUS
    // ⇒ 不走上面的 retrying 分支），旧实现只有 `to===running`/needs_you/终态分支清 paused* ⇒
    // **queued 窗口残留**（链侧 host/chain.js:672-677 一直清 ⇒ 链清/票不清口径不一致）。
    // 本分支按链侧同口径清**当前** paused* 字段；历史审计事件（pause/applied、pause/cleared …）
    // 与 notes/attempts 证据不动（只清票当前字段）。
    //
    // R2：`paused → stopped` 终态迁移已不存在（stopped 归一为 paused，同态 patch）⇒ 本分支只承担
    // resume 出 paused 时清理 paused* 的职责；位置保持在终态分支之后（历史审阅阻断修复口径不变）。
    delete ticket.pausedFrom
    delete ticket.pausedAt
    delete ticket.pausedBy
    delete ticket.pauseReason
    delete ticket.pauseRequested
    delete ticket.pauseAppliedAt
    delete ticket.resumeToReason
  }
  state.tickets[ticket.id] = ticket
  state.updatedAt = now
  // 早期版本 / F9-B R4：票/链驱动 scope item 持久 state（B4）。在**同一事务**内执行 ⇒ 票状态与
  // item.state 原子一致（⛔ 事后补写窗口）；v1 账本由驱动自身短路（B3 dual-read 回退旧派生）。
  // 返回 `scopeItemStates`（before/after）供工具/装配层落既有 `scope/updated` 审计（⛔ 新事件 kind）。
  const driven = applyTicketDrivenItemStatesOf(state, {
    ticketId: ticket.id,
    at: now,
    source: 'ticket-transition',
  })
  const result = { ok: true, ticket, from, to }
  if (fromLegacy !== undefined) {
    result.fromLegacy = fromLegacy
    if (mappedLegacy !== undefined) result.mappedFrom = { ...mappedLegacy }
  }
  if (from === to) result.unchanged = true
  if (retrying) result.retried = true
  if (driven.changed.length > 0) result.scopeItemStates = driven.changed
  return result
}

// ---------------------------------------------------------------------------
// 早期版本 B3：attempt 残留摘要（retry/interrupt 迁移 + 读侧 stale）
// 真机根因（早期环卡 §B3 / 环总管 plan §0 #7）：`resetForRetry` 与 `transition(...,'queued')` 重试
// 重置保留上一轮 `result`，而摘要投影由 `result.summary` 派生 ⇒ 票回 queued/running（新 attempt 尚未
// 落报告）时仍显示**上一 attempt 的旧摘要**。本段口径（= 环总管 plan §3 D8-A）：
//  - 写路径：回到"新 attempt 起点"的状态迁移（retry 重置 / interrupt 恢复重派 / queued|paused|needs_you
//    → running）把旧 `result.summary` **逐字**迁入 `attempts[]` 当前最后一条 attempt 行（历史摘要可回捞），
// 主 `result` 只删 `summary`（tests/evidence/reportedAt 等其它证据保留，⛔ 不删历史证据）；
//  - 读路径：`isStaleResult(ticket)` 判定 queued/running 下仍带旧摘要的 legacy 行（review.pending =
// 本轮报告待审 ⇒ 当前结果；progress 报告按 reportedAt/attempt.startedAt 时序区分）⇒ 供 A 侧读点
//    （board/tools-main/client，A 文件，本环⛔ 不硬改，见 `早期证据目录`）消费。
// ---------------------------------------------------------------------------

/** attempts[] 行 `n` 的下一个可用编号（`max(n)+1`；与 host/workers.js#nextAttemptNumber 同口径，本模块零依赖自算）。 */
function nextAttemptNumberOf(rows) {
  let max = 0
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue
    const n = Number.isFinite(row.n) ? Math.floor(row.n) : 0
    if (n > max) max = n
  }
  return max + 1
}

/** 最后一条 attempt 行的 `startedAt`（读侧 stale 时序判据；按环总管 plan A-5 口径只取**最后一条 attempt 行**，
 * 该行缺失/不可解析 ⇒ undefined ⇒ stale 判据保守 true（不把旧摘要当当前结果））。 */
function lastAttemptStartedAtOf(ticket) {
  const rows = isObject(ticket) && Array.isArray(ticket.attempts) ? ticket.attempts : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    if (!isObject(rows[index])) continue
    return typeof rows[index].startedAt === 'string' ? toMs(rows[index].startedAt) : undefined
  }
  return undefined
}

/**
 * 本次状态迁移是否需要把旧 resultSummary 迁入 attempts[]（返回迁移原因；'' = 不迁移）。
 * 触发面 = 环总管 plan §3 A-1 四条（挂接点：本函数 + resetForRetry）：
 *  - `retry`：① `transition(...,'queued')` 的 retrying 分支 —— retryable（done/needs_you，含旧失败族）
 *    ⇒ result 必属上一 attempt；`running → queued` 仅当 patch 带显式重试信号（`lastRetryAt`/`retriedBy`，
 * 即 ticket_retry / 看板重试 / 审阅 reject 打回）时迁移；**审阅等待转 queued**（deferReviewHandoff：
 * 无重试信号、review=pending）不迁移（那是本轮报告在等总管接手）；
 *  - `interrupt-resume`：② `paused → queued`（pause-core resume 补派/重派，经 transition）⇒ 新 attempt 起点；
 *  - `attempt-start`：③ `queued|paused|needs_you → running`（新 attempt 开始 / 中断恢复）⇒ 迁移；
 * 仅 `review.pending`（回放/续跑等当前报告场景）不迁移。
 * ⛔ 误吞防线（A-2）：同态迁移（`to === from`，尤其 running→running 的「报告落 result → review pending」
 * 同态 patch，index.js:1850）绝不迁移；patch 显式带 `result`（新结果）绝不迁移。
 */
function resultMigrationReasonOf(input = {}) {
  const { from, to, retrying, has, ticket } = input
  if (typeof has !== 'function') return ''
  if (has('result')) return '' // ⛔ 新结果（当前 attempt）不得迁走
  if (to === from) return '' // ⛔ 同态 patch（running→running 等）绝不迁移
  if (retrying === true) {
    if (isRetryableStatus(from)) return 'retry'
    if (from === TICKET_STATUS.RUNNING && (has('lastRetryAt') || has('retriedBy'))) return 'retry'
    return ''
  }
  if (from === TICKET_STATUS.PAUSED && to === TICKET_STATUS.QUEUED && !isReviewPending(ticket)) return 'interrupt-resume'
  if (to === TICKET_STATUS.RUNNING && !isReviewPending(ticket)
    && (from === TICKET_STATUS.QUEUED || from === TICKET_STATUS.PAUSED || from === TICKET_STATUS.NEEDS_YOU)) {
    return 'attempt-start'
  }
  return ''
}

/**
 * 把主 `result.summary` **逐字**迁入 `attempts[]`，并清掉主 result 里的旧摘要（数据层写侧归一，D8-A-3）。
 *
 * 落点 = **当前最后一条对象型 attempt 行**（⛔ 不新增行 ⇒ `attempts.length` 保持"真实派发次数"语义：
 * I1 幂等键 / 看板尝试数 / MAX_REVIEW_ATTEMPTS / nextAttemptNumber 全不变）；旧账本 attempts 为空/
 * 非数组 ⇒ 允许补 **1 条**恢复行 `{n:1, resultSummary, resultAt, restored:true}`（⛔ 不伪造 sessionId）。
 * 新字段（环总管 plan §1 披露口径）：`resultSummary`（旧 summary 逐字）+ `resultAt`（= `result.reportedAt`，
 * 缺失回退 `ticket.updatedAt`，再缺失迁移时刻）。
 * ⛔ 不抛；summary 空 ⇒ no-op（幂等：重复 retry 不产生重复 resultSummary）。
 *
 * @param {object} ticket 直接改这张票（调用方在 withState 事务内）
 * @param {{at?:string, reason?:string}} [options]
 * @returns {{ok:boolean, moved:boolean, code?:string, summary?:string, resultAt?:string}}
 */
function migrateResultSummaryToAttempts(ticket, options = {}) {
  if (!isObject(ticket)) return { ok: false, moved: false, code: 'bad_ticket' }
  const result = isObject(ticket.result) ? ticket.result : null
  const summary = result !== null && typeof result.summary === 'string' ? result.summary : ''
  if (summary.trim() === '') return { ok: true, moved: false, code: 'no-result-summary' }
  const at = isNonEmptyString(options.at) ? options.at : nowIso()
  // resultAt：旧 result.reportedAt（逐字）→ ticket.updatedAt → 迁移时刻（plan A-3 回退链）。
  const reportedAt = result !== null && typeof result.reportedAt === 'string' && result.reportedAt.trim() !== '' ? result.reportedAt : ''
  const updatedAt = typeof ticket.updatedAt === 'string' && ticket.updatedAt.trim() !== '' ? ticket.updatedAt : ''
  const resultAt = reportedAt !== '' ? reportedAt : (updatedAt !== '' ? updatedAt : at)
  const rows = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  const last = rows.length > 0 ? rows[rows.length - 1] : undefined
  let moved = false
  if (last !== undefined) {
    // 挂到产出该结果的那条 attempt 行（只写摘要证据字段；⛔ 不伪造 sessionId/不新增行）。
    if (last.resultSummary !== summary || last.resultAt !== resultAt) {
      last.resultSummary = summary
      last.resultAt = resultAt
      moved = true
    }
  } else {
    // legacy 行（attempts 空/非数组）：补 1 条恢复行（如实标 restored，无 sessionId）。
    if (!Array.isArray(ticket.attempts)) ticket.attempts = []
    ticket.attempts.push({ n: nextAttemptNumberOf(ticket.attempts), resultSummary: summary, resultAt, restored: true })
    moved = true
  }
  // 主 result 不残留旧摘要：只删 summary（tests/files/evidence/reportedAt 等证据字段保留，⛔ 不丢证据）；
  // result 变空对象才置 null（避免 queued/running 行残留空壳 result）。
  const next = { ...ticket.result }
  delete next.summary
  ticket.result = Object.keys(next).length > 0 ? next : null
  return { ok: true, moved, summary, resultAt }
}

/**
 * 读侧：结果摘要是否 **stale（上一 attempt 残留）**（D8-A-5；导出供 A 侧读点消费）。
 *
 * 判据（环总管 plan §3 A-5，严格按此实现）：
 *  1) status ∉ {queued, running} ⇒ false；
 *  2) `result.summary` 为空 ⇒ false；
 *  3) `review.state === 'pending'` ⇒ false（本轮报告已落账、等总管审阅 = 当前结果）；
 *  4) `queued` 且有摘要 ⇒ true（queued 不可能有当前 attempt 结果）；
 *  5) `running`：`result.reportedAt < 最后一条 attempt.startedAt` ⇒ true（摘要早于本 attempt 开始 = 上一轮残留；
 * 进度报告 `state=progress` 的 reportedAt 晚于 startedAt ⇒ false，不误伤）；时间缺失（reportedAt 或
 *     startedAt 不可解析）且非 review-pending ⇒ 保守 true；否则 false。
 *
 * @param {object} ticket state.tickets raw 行 / normalizeTicket 视图
 * @returns {boolean}
 */
export function isStaleResult(ticket) {
  if (!isObject(ticket)) return false
  const view = normalizeTicket(ticket)
  const status = asText(view.status)
  if (status !== TICKET_STATUS.QUEUED && status !== TICKET_STATUS.RUNNING) return false
  const result = isObject(view.result) ? view.result : null
  const summary = result !== null && typeof result.summary === 'string' ? result.summary : ''
  if (summary === '') return false
  if (isReviewPending(view)) return false
  if (status === TICKET_STATUS.QUEUED) return true
  const reportedAtMs = typeof result.reportedAt === 'string' ? toMs(result.reportedAt) : undefined
  const startedAtMs = lastAttemptStartedAtOf(view)
  if (reportedAtMs === undefined || startedAtMs === undefined) return true // 时间缺失 ⇒ 保守 stale（不把旧摘要当当前）
  return reportedAtMs < startedAtMs
}

/**
 * 进入 needs_you 时从 patch 派生 reason（patch.review/pendingDecision/needsYouReason 均已写入）。
 * 早期版本 R2-A2：写侧归一到读侧 `deriveTicketNeedsYouReason`（单一派生实现）：
 *  - patch 显式合法 `needsYouReason` 优先（调用点 :transition 已短路；此处保留同优先级兜底）；
 *  - 旧 `ticket.needsYouReason` **不算已有结论**：needs_you→needs_you 同态再入不清理旧值，
 * 朴素委托会把旧 reason 当结论 ⇒ 委托前从视图剔除，按 review/pendingDecision 重新派生
 *    （与读视图口径一致，避免旧 reason 泄漏）。
 */
function deriveNeedsYouReasonFromPatch(ticket, fields) {
  if (isObject(fields) && isNeedsYouReason(fields.needsYouReason)) return fields.needsYouReason
  if (!isObject(ticket)) return NEEDS_YOU_REASON.UNKNOWN
  const view = { ...ticket }
  delete view.needsYouReason
  return deriveTicketNeedsYouReason(view)
}

/**
 * 把一张可重试的工单重置回 `queued`（重试的便捷入口；与 `transition(state, ticket, 'queued', patch)`
 * 语义相同，但不依赖 state —— 适合拿到 ticket 引用就重置的场景）。
 *
 * 规则：
 *  - `done / needs_you` → `queued`（旧 failed/interrupted/blocked_memory 经归一化为 needs_you；paused 走 resume 不走 retry）；
 * 其它状态（queued/running/paused）不可直接重试；
 *  - **D8**：旧 `result.summary` 逐字迁入 `attempts[]` 当前最后一条 attempt 行（`resultSummary`+`resultAt`；
 * 历史摘要保留不丢证据），主 `result` 只删 summary（tests/evidence 等其它证据字段保留）；
 *  - 保留 `attempts` / `evidence`；`needsYouReason` 转存 `lastNeedsYouReason`（证据不丢）；
 *  - 清空 `error` / `pendingDecision` / `endedAt` / paused 字段；`updatedAt` 刷新。
 */
export function resetForRetry(ticket) {
  if (!isObject(ticket) || !isNonEmptyString(ticket.id)) return { ok: false, code: 'bad_ticket', message: 'resetForRetry: ticket object required' }
  const previousStatus = asText(ticket.status)
  if (!isRetryableStatus(previousStatus)) {
    return { ok: false, code: 'not_retryable', message: `resetForRetry: ticket ${ticket.id} in status "${String(previousStatus)}" cannot be retried` }
  }
  if (isNeedsYouReason(ticket.needsYouReason)) ticket.lastNeedsYouReason = ticket.needsYouReason
  const now = nowIso()
  // 早期版本 B3 [D8-A-1④]：重试前把旧 result.summary 迁入 attempts[]（历史摘要保留），主 result 不残留旧摘要。
  migrateResultSummaryToAttempts(ticket, { at: now, reason: 'reset-for-retry' })
  ticket.status = TICKET_STATUS.QUEUED
  ticket.endedAt = null
  ticket.error = null
  ticket.pendingDecision = null
  delete ticket.needsYouReason
  delete ticket.needsYouAt
  delete ticket.pausedFrom
  delete ticket.pausedAt
  delete ticket.pausedBy
  delete ticket.pauseReason
  delete ticket.pauseRequested
  delete ticket.pauseAppliedAt
  delete ticket.resumeToReason
  delete ticket.legacyStatus
  ticket.updatedAt = now
  return { ok: true, ticket, previousStatus: fromTicketStatus(previousStatus), previousRawStatus: previousStatus }
}

/**
 * 早期版本 / F9-C R1：**误废恢复（abandoned → 原状态）**。
 *
 * 语义（⛔ 物理删除；保留原票/attempts/evidence/notes/result）：
 *  - 仅 `abandoned` 票可恢复（非废弃票 ⇒ `not_abandoned`，零写入）；⛔ 不是 retry 路径（RETRYABLE 不含 abandoned）。
 *  - 目标状态＝废弃时记录的 `abandonedFrom`（queued/running/paused/needs_you；旧 stopped ⇒ paused）：
 *    `running` 不可凭空造回（无 worker）⇒ 恢复为 `queued`（可重派）；缺失/非法 ⇒ `queued`。
 *  - 链仍 `abandoned` 时拒绝（先恢复链，避免票挂在废弃链下永卡）。
 *  - 清 `abandoned*` 字段 + 写 `restoredAt/restoredBy/restoreReason`；同事务驱动 scope item.state（v2）。
 *  - 返回 `{ok:true, ticket, from:'abandoned', to, preferred}`；非法/不存在 ⇒ `{ok:false, code, message}`。
 *
 * @param {object} state
 * @param {object|string} ticketOrId
 * @param {{by?:string, at?:string, reason?:string, needsYouReason?:string}} [options]
 */
export function restoreAbandonedTicket(state, ticketOrId, options = {}) {
  if (!isObject(state) || !isObject(state.tickets)) return { ok: false, code: 'bad_state', message: 'restoreAbandonedTicket: state must be an object with a tickets map' }
  const ticket = resolveTicket(state, ticketOrId)
  if (!ticket) return { ok: false, code: 'not_found', message: `restoreAbandonedTicket: unknown ticket "${typeof ticketOrId === 'string' ? ticketOrId : ticketOrId?.id ?? ''}"` }
  const from = fromTicketStatus(ticket.status)
  if (from !== TICKET_STATUS.ABANDONED) {
    return { ok: false, code: 'not_abandoned', message: `restoreAbandonedTicket: ticket ${ticket.id} is "${from}"（仅 abandoned 可恢复；⛔ 不是 retry）` }
  }
  const chainId = asText(ticket.chainId)
  const chainRow = chainId !== '' && isObject(state.chains) && Object.hasOwn(state.chains, chainId) ? state.chains[chainId] : undefined
  if (isObject(chainRow) && fromChainStatus(chainRow) === 'abandoned') {
    return {
      ok: false,
      code: 'chain-abandoned',
      message: `restoreAbandonedTicket: ticket ${ticket.id} 属链 ${chainId}，链仍 abandoned ⇒ 先恢复链（superagent_chain_abandon({action:'restore'})）再恢复票`,
      chainId,
    }
  }
  const opts = isObject(options) ? options : {}
  const now = isNonEmptyString(opts.at) ? opts.at : nowIso()
  // R2：旧 `abandonedFrom='stopped'` 归一为 paused（可恢复停止）；running 不凭空复活 ⇒ queued。
  const preferredRaw = asText(ticket.abandonedFrom)
  const preferred = isLegacyPauseStatus(preferredRaw) ? TICKET_STATUS.PAUSED : preferredRaw
  const target = ['queued', 'paused', 'needs_you'].includes(preferred) ? preferred : TICKET_STATUS.QUEUED
  ticket.status = target
  ticket.updatedAt = now
  ticket.restoredAt = now
  if (isNonEmptyString(opts.by)) ticket.restoredBy = opts.by
  if (isNonEmptyString(opts.reason)) ticket.restoreReason = opts.reason.slice(0, 500)
  delete ticket.abandonedFrom
  delete ticket.abandonedAt
  delete ticket.abandonedBy
  delete ticket.abandonReason
  delete ticket.abandonedFromChainId
  delete ticket.legacyStatus
  if (target === TICKET_STATUS.QUEUED) {
    ticket.endedAt = null
    delete ticket.needsYouReason
    delete ticket.needsYouAt
    delete ticket.pausedFrom
    delete ticket.pausedAt
    delete ticket.pausedBy
    delete ticket.pauseReason
    delete ticket.pauseRequested
    delete ticket.pauseAppliedAt
    delete ticket.resumeToReason
  } else if (target === TICKET_STATUS.PAUSED) {
    ticket.endedAt = null
    ticket.pausedFrom = TICKET_STATUS.QUEUED
    ticket.pausedAt = now
    ticket.pauseReason = 'user'
    delete ticket.needsYouReason
    delete ticket.needsYouAt
  } else if (target === TICKET_STATUS.NEEDS_YOU) {
    ticket.endedAt = null
    ticket.needsYouReason = isNeedsYouReason(opts.needsYouReason) ? opts.needsYouReason : NEEDS_YOU_REASON.UNKNOWN
    ticket.needsYouAt = now
  } else {
    // 防御分支（target 只会是 queued/paused/needs_you）：保持结束事实；无 endedAt 则补 now。
    if (typeof ticket.endedAt !== 'string' || ticket.endedAt === '') ticket.endedAt = now
    delete ticket.needsYouReason
    delete ticket.needsYouAt
  }
  state.tickets[ticket.id] = ticket
  state.updatedAt = now
  const driven = applyTicketDrivenItemStatesOf(state, { ticketId: ticket.id, at: now, source: 'ticket-restored' })
  return {
    ok: true,
    ticket,
    from: TICKET_STATUS.ABANDONED,
    to: target,
    preferred: preferred === '' ? null : preferred,
    ...(driven.changed.length > 0 ? { scopeItemStates: driven.changed } : {}),
  }
}

/**
 * 给工具层/看板用的紧凑摘要（不含 attempts/evidence 细节；JSON 安全）。
 *
 * 早期版本 B3 [D8-A-5]：新增 `resultSummaryStale = isStaleResult(view)`——`resultSummary` 值/语义**不变**
 * （仍有旧摘要时照常返回原文），读侧据 stale 标记决定「隐藏 / 显示为上一 attempt 摘要（已归档）」。
 * 原为模块内私有且无调用方；本环导出为数据层读侧口径样板（A 侧补差单可切换至该契约）。
 * @param {object} ticket
 */
export function ticketSummary(ticket) {
  if (!isObject(ticket)) return null
  const view = normalizeTicket(ticket)
  const result = isObject(view.result) ? view.result : null
  const summary = result && typeof result.summary === 'string' ? result.summary : ''
  return {
    id: view.id,
    title: view.title,
    status: view.status,
    ...(view.status === 'needs_you' ? { needsYouReason: view.needsYouReason } : {}),
    ...(view.status === 'paused' && typeof view.pauseReason === 'string' ? { pauseReason: view.pauseReason } : {}),
    ...(typeof view.legacyStatus === 'string' ? { legacyStatus: view.legacyStatus } : {}),
    route: view.route,
    chainId: view.chainId ?? null,
    originSessionId: view.originSessionId,
    resultSummary: summary || null,
    resultSummaryStale: isStaleResult(view),
    attempts: Array.isArray(view.attempts) ? view.attempts.length : 0,
    evidenceCount: Array.isArray(view.evidence) ? view.evidence.length : 0,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    endedAt: view.endedAt ?? null,
  }
}
