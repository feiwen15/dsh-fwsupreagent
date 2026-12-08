/**
 * panel-tidy.js — 早期版本 / 0.6.35 Ring3 C2
 *
 * 用户口径（lead 转达）：**做** `panel.tidy`：把 stale/已办结/已排期项从「待你处理」视图移出
 *   （幂等、审计 `panel/tidy`、**不动账本结论**）；秘书激活时插件注入**简短一行**
 *   「请先盘点并在必要时 tidy」（幂等去重）。**不做 leadBrief 卡**（用户明确不需要）。
 *
 * 本模块只做**纯规划/归一化**（零 IO、零 `@deepseek-ai/*` import），由 board.js/index.js 接线：
 *  - `planPanelTidy(state, …)`：按 stale/已办结/已排期 计算**显示侧忽略集合**（写 `state.panelTidy.hidden`），
 *    **不删除/不修改** tickets/chains/followups/escalations/waitdog 账本数据 ⇒ 数据层随时可取；
 *  - `planTidyActivationHint(state, …)`：秘书激活注入一行的幂等去重（同 sessionId 只提示一次）；
 *  - `panelTidyOf(state)`：看板快照只读视图（client 用 `hidden` 键过滤「需要你做什么」渲染）。
 *
 * 注意：`hidden` 的 key 必须与 `client.js#deriveAttention` 生成的 item.key **逐字一致**，否则过滤不生效。
 * 关键 key 口径（与 client 同步的固定契约，m46 单测锁死）：
 *   ticket-needs-<id> / ticket-failed-<id> / ticket-wake-blocked-<id>
 *   chain-paused-<id> / chain-wake-blocked-<id> / chain-install-gate-<id>
 *   escalation-<row.key> / followup-needs-user-<row.id> / watchdog-<alert.key>
 */

/** 面板整理 schema 版本。 */
const PANEL_TIDY_SCHEMA_VERSION = 1
/** state 键（显示侧忽略集合；不碰账本）。 */
export const PANEL_TIDY_STATE_KEY = 'panelTidy'
/** 审计事件 kind（`appendEvent` 写 events.jsonl）。 */
export const PANEL_TIDY_EVENT_KIND = 'panel/tidy'
/**
 * 已办结判定（工单/链终态；单一来源 = status-normalize#TERMINAL_STATUSES = done/stopped/abandoned）。
 * 早期版本 / F9-C R2：`abandoned`（显式废弃）同属终态——tidy 只把
 * 「已办结/已排期/stale」项移出显示视图，不动账本；废弃行本就不产生 attention key，行为只在
 * 「升级行指向的票已废弃」等派生处生效。
 */
const TICKET_TERMINAL_STATUSES = TERMINAL_STATUSES
const CHAIN_TERMINAL_STATUSES = TERMINAL_STATUSES
/** stale 口径：最后一次更新超过 N 天（可在 action payload 覆盖，范围 1–365）。 */
export const PANEL_TIDY_DEFAULT_STALE_DAYS = 3
/** hidden 记录保留 30 天后自动剪除（防 state 无限增长）、总量上限。 */
const PANEL_TIDY_PRUNE_DAYS = 30
const PANEL_TIDY_HIDDEN_CAP = 500
/** 激活提示去重记录上限。 */
const PANEL_TIDY_PROMPT_CAP = 20
/** hidden 原因枚举（面板/审计可读）。 */
const PANEL_TIDY_REASONS = Object.freeze(['finished', 'stale', 'scheduled', 'manual'])

// 早期版本 / 0.6.37 环2：attention/办结判定走统一六态（needs_you reason 区分审阅等待）。
import { isNonEmptyString as isText, deriveTicketNeedsYouReason, fromChainStatus, fromTicketStatus, isTerminalEquivalentTicket, isHumanNeedsYou, normalizeChain, normalizeTicket, TERMINAL_STATUSES } from './status-normalize.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 安全日期解析（非法 ⇒ NaN）。 */
function timeOf(value) {
  if (typeof value !== 'string' || value === '') return Number.NaN
  return Date.parse(value)
}

/** 工单行的「需要你处理」key（与 client deriveAttention 对齐；无 attention 键 ⇒ []）。 */
export function ticketAttentionKeysOf(ticket) {
  if (!isObject(ticket)) return []
  const view = normalizeTicket(ticket)
  const id = isText(view.id) ? view.id.trim() : ''
  if (id === '') return []
  if (isObject(view.wakeBlocked)) return [`ticket-wake-blocked-${id}`]
  const status = isText(view.status) ? view.status.trim() : ''
  // 早期环2：统一 needs_you（含旧 failed/interrupted/blocked_memory）；review-pending=内部等待 ⇒ 不算用户待办。
  if (status === 'needs_you') {
    if (deriveTicketNeedsYouReason(view) === 'review-pending') return []
    return [`ticket-needs-${id}`]
  }
  if (status === 'paused') return [`ticket-paused-${id}`]
  return []
}

/** 链行的「需要你处理」key（与 client deriveAttention 对齐）。 */
export function chainAttentionKeysOf(chain) {
  if (!isObject(chain)) return []
  const view = normalizeChain(chain)
  const id = isText(view.id) ? view.id.trim() : ''
  if (id === '') return []
  if (isObject(view.wakeBlocked)) return [`chain-wake-blocked-${id}`]
  // 早期环2：六态口径——paused（gate/hold/user）与 needs_you（失败族）都是「等你处理」；running/queued 正常进行。
  const status = fromChainStatus(view)
  if (status === 'needs_you') return [`chain-needs-${id}`]
  if (status !== 'paused') return []
  const gate = isObject(view.installGate) ? view.installGate : undefined
  if (gate !== undefined && gate.state === 'pending') return [`chain-install-gate-${id}`]
  return [`chain-paused-${id}`]
}

/** 归一化 state.panelTidy（缺失/非法 ⇒ 空结构；不抛）。 */
export function normalizePanelTidy(raw) {
  const source = isObject(raw) ? raw : {}
  const hiddenRaw = isObject(source.hidden) ? source.hidden : {}
  const hidden = {}
  for (const [key, meta] of Object.entries(hiddenRaw)) {
    if (!isText(key)) continue
    const row = isObject(meta) ? meta : {}
    hidden[key] = {
      at: isText(row.at) ? row.at : null,
      by: isText(row.by) ? row.by : null,
      reason: PANEL_TIDY_REASONS.includes(row.reason) ? row.reason : 'manual',
    }
  }
  const promptedRaw = isObject(source.promptedSessions) ? source.promptedSessions : {}
  const promptedSessions = {}
  for (const [sessionId, at] of Object.entries(promptedRaw)) {
    if (!isText(sessionId) || !isText(at)) continue
    promptedSessions[sessionId] = at
  }
  return {
    schemaVersion: PANEL_TIDY_SCHEMA_VERSION,
    hidden,
    promptedSessions,
    lastAt: isText(source.lastAt) ? source.lastAt : null,
    lastBy: isText(source.lastBy) ? source.lastBy : null,
    lastRows: Number.isInteger(source.lastRows) ? source.lastRows : 0,
    lastHidden: Number.isInteger(source.lastHidden) ? Number(source.lastHidden) : Object.keys(hidden).length,
    lastReasons: isObject(source.lastReasons) ? { ...source.lastReasons } : {},
    lastHintAt: isText(source.lastHintAt) ? source.lastHintAt : null,
  }
}

/** 看板快照只读视图（client 用 `hidden` 键过滤渲染；不暴露 promptedSessions 明细）。 */
export function panelTidyOf(state) {
  const normalized = normalizePanelTidy(isObject(state) ? state[PANEL_TIDY_STATE_KEY] : undefined)
  const hiddenKeys = Object.keys(normalized.hidden)
  return {
    schemaVersion: PANEL_TIDY_SCHEMA_VERSION,
    hidden: normalized.hidden,
    count: hiddenKeys.length,
    lastAt: normalized.lastAt,
    lastBy: normalized.lastBy,
    lastRows: normalized.lastRows,
    lastReasons: normalized.lastReasons,
    defaultStaleDays: PANEL_TIDY_DEFAULT_STALE_DAYS,
  }
}

/**
 * 计算一次 tidy 的结果（纯函数，不改入参）。
 *
 * @param {object} state `.superagent/state.json` 内容
 * @param {{now?: Date|string|number|Function, staleDays?: number, keys?: string[], by?: string}} [options]
 * @returns {{ok:true, changed:boolean, state:object, hidden:object, hiddenKeys:string[], newKeys:number,
 *   totalHidden:number, counts:object, staleDays:number, at:string, pruned:number, released:string[]}}
 */
export function planPanelTidy(state, options = {}) {
  const o = isObject(options) ? options : {}
  let now
  if (typeof o.now === 'function') now = o.now()
  else if (o.now instanceof Date) now = o.now
  else if (typeof o.now === 'string' || typeof o.now === 'number') now = new Date(o.now)
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) now = new Date()
  const at = now.toISOString()
  const staleDaysRaw = Number.isInteger(o.staleDays) ? o.staleDays : PANEL_TIDY_DEFAULT_STALE_DAYS
  const staleDays = Math.min(365, Math.max(1, staleDaysRaw))
  const staleMs = staleDays * 24 * 60 * 60 * 1000
  const by = isText(o.by) ? o.by.trim() : 'board'
  const prev = normalizePanelTidy(isObject(state) ? state[PANEL_TIDY_STATE_KEY] : undefined)
  const hidden = { ...prev.hidden }
  /** 候选：key ⇒ reason（本次计算出的「应移出」集合）。 */
  const candidates = new Map()
  const add = (key, reason) => {
    if (!isText(key)) return
    if (!candidates.has(key)) candidates.set(key, reason)
  }
  /**
   * G4-R2a：**撤销**旧口径留下的 hidden 记录（规则变更后立即生效；仍会写 `panel/tidy` 审计）。
   * 只删本规则判定覆盖的键、且只在记录原因不是 manual（人工点名）时删——⛔ 不动人工整理结果。
   */
  const released = new Set()
  const release = (key) => {
    if (!isText(key)) return
    if (candidates.has(key) || released.has(key)) return
    const existing = hidden[key]
    if (!isObject(existing) || existing.reason === 'manual') return
    delete hidden[key]
    released.add(key)
  }
  const ageMsOf = (value) => {
    const time = timeOf(value)
    return Number.isFinite(time) ? now.getTime() - time : Number.NaN
  }
  // ① 工单：已办结 / stale（needs_you 必须保留——那是"等你决定"，不 tidy）
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  for (const ticket of Object.values(tickets)) {
    if (!isObject(ticket)) continue
    const keys = ticketAttentionKeysOf(ticket)
    if (keys.length === 0) continue
    const status = fromTicketStatus(ticket.status)
    // 早期环2：tidy 的「已办结」= 七态真终态 done/stopped/abandoned（单一来源 status-normalize）；
    // needs_you（含 terminal-equivalent 失败族）仍是「等你决定」⇒ 必须保留（不 tidy）。
    const terminal = TICKET_TERMINAL_STATUSES.includes(status)
    const ageMs = ageMsOf(ticket.updatedAt ?? ticket.endedAt ?? ticket.createdAt)
    const stale = Number.isFinite(ageMs) && ageMs > staleMs
    if (terminal) {
      for (const key of keys) add(key, 'finished')
      continue
    }
    if (stale && status !== 'needs_you' && status !== 'paused') {
      for (const key of keys) add(key, 'stale')
    }
  }
  // ② 链：已办结 / stale paused
  // G4-R2a（2026-12-02 · 状态入口统一）：**hold-next-ring 不再归 `scheduled`**——
  // 该 hold = 总管 approve 带 `holdNextRing:true` 后**等秘书 `chain_start` 放行**，是**用户/秘书的待办**
  // （用户原话：「holdNextRing 算用户待办（并同步改 panel-tidy 归类）」；needs you 统一看板已把它并入
  // `counts.needsAttention`），tidy 若把它移出显示视图 ⇒ 聚合计了却在面板看不到（徽标与行不一致）。
  // 现口径：hold-next-ring 链行**保留**（同其它 paused 链）；已存在的旧 `hidden` 记录（scheduled）由
  // 下方 `#released` 一并撤销，使规则变更对存量面板即刻生效（不新增 state 字段/键）。
  const chains = isObject(state?.chains) ? state.chains : {}
  for (const chain of Object.values(chains)) {
    if (!isObject(chain)) continue
    const keys = chainAttentionKeysOf(chain)
    if (keys.length === 0) continue
    const status = fromChainStatus(chain)
    const pausedReason = isText(chain.pausedReason) ? chain.pausedReason.trim() : ''
    if (CHAIN_TERMINAL_STATUSES.includes(status)) {
      for (const key of keys) add(key, 'finished')
      continue
    }
    const ageMs = ageMsOf(chain.updatedAt ?? chain.createdAt)
    if (Number.isFinite(ageMs) && ageMs > staleMs) {
      for (const key of keys) add(key, 'stale')
    }
    // 撤销旧口径留下的 scheduled 记录（hold-next-ring 链仍活跃 ⇒ 不再移出显示视图）。
    if (status === 'paused' && pausedReason === 'hold-next-ring') {
      for (const key of keys) release(key)
    }
  }
  // ③ L3 升级行：目标工单已办结 / 行本身 stale（旧行）
  const escalationRows = Array.isArray(state?.escalations) ? state.escalations : []
  for (const row of escalationRows) {
    if (!isObject(row)) continue
    if (row.state !== 'open' || row.needsUser !== true) continue
    const key = isText(row.key) ? `escalation-${row.key.trim()}` : (isText(row.id) ? `escalation-${row.id.trim()}` : undefined)
    if (key === undefined) continue
    const ticketId = isText(row.ticketId) ? row.ticketId.trim() : ''
    const ticket = ticketId !== '' && isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
    // 早期环2：只有七态真终态（done/stopped/abandoned）算「目标已办结」；needs_you 等仍在流水线，不 tidy。
    if (ticket !== undefined && TICKET_TERMINAL_STATUSES.includes(fromTicketStatus(ticket.status))) {
      add(key, 'finished')
      continue
    }
    const ageMs = ageMsOf(row.updatedAt ?? row.createdAt)
    if (Number.isFinite(ageMs) && ageMs > staleMs) add(key, 'stale')
  }
  // ④ 顶层推荐待办（needsUser 单列）：已办结 / 已排期 / stale
  const followups = Array.isArray(state?.followups) ? state.followups : []
  for (const row of followups) {
    if (!isObject(row)) continue
    const id = isText(row.id) ? row.id.trim() : ''
    if (id === '') continue
    const needsUserRow = row.needsUser === true || row.disposition === 'escalated'
    if (!needsUserRow) continue
    const key = `followup-needs-user-${id}`
    const status = isText(row.status) ? row.status.trim() : ''
    if (status === 'done') {
      add(key, 'finished')
      continue
    }
    if (status === 'scheduled' || row.disposition === 'scheduled') {
      add(key, 'scheduled')
      continue
    }
    if (row.stale === true) {
      add(key, 'stale')
      continue
    }
    const ageMs = ageMsOf(row.updatedAt ?? row.createdAt)
    if (Number.isFinite(ageMs) && ageMs > staleMs) add(key, 'stale')
  }
  // ⑤ watchdog 告警行（面板默认 lead-first 隐藏；显式 tidy 时清掉旧告警行）
  const alerts = Array.isArray(state?.watchdog?.alerts) ? state.watchdog.alerts : []
  for (const alert of alerts) {
    if (!isObject(alert)) continue
    const alertKey = isText(alert.key) ? alert.key.trim() : ''
    if (alertKey === '') continue
    const ageMs = ageMsOf(alert.firstAt ?? alert.lastAt)
    if (Number.isFinite(ageMs) && ageMs > staleMs) add(`watchdog-${alertKey}`, 'stale')
  }
  // ⑥ 显式 keys（看板/工具调用方可直接点名；幂等——重复传同一 key 结果不变）
  if (Array.isArray(o.keys)) {
    for (const key of o.keys) {
      if (!isText(key)) continue
      add(key.trim(), 'manual')
    }
  }
  // 剪除超龄 hidden（30 天）→ 防 state 无限增长
  const pruneMs = PANEL_TIDY_PRUNE_DAYS * 24 * 60 * 60 * 1000
  const pruned = []
  for (const [key, meta] of Object.entries(hidden)) {
    const time = timeOf(meta?.at)
    if (Number.isFinite(time) && now.getTime() - time > pruneMs) {
      delete hidden[key]
      pruned.push(key)
    }
  }
  let changed = pruned.length > 0 || released.size > 0
  for (const [key, reason] of candidates) {
    const existing = hidden[key]
    if (existing === undefined) {
      hidden[key] = { at, by, reason }
      changed = true
      continue
    }
    if (existing.reason !== reason) {
      hidden[key] = { ...existing, at, by, reason }
      changed = true
    }
  }
  // 上限：只保留最近 HIDDEN_CAP 条（按 at 升序丢最老）
  const keysAll = Object.keys(hidden)
  if (keysAll.length > PANEL_TIDY_HIDDEN_CAP) {
    const ordered = keysAll.slice().sort((left, right) => String(hidden[left]?.at ?? '').localeCompare(String(hidden[right]?.at ?? '')))
    for (const key of ordered.slice(0, ordered.length - PANEL_TIDY_HIDDEN_CAP)) delete hidden[key]
    changed = true
  }
  const counts = { finished: 0, stale: 0, scheduled: 0, manual: 0 }
  for (const reason of candidates.values()) counts[reason] = (counts[reason] ?? 0) + 1
  const next = {
    schemaVersion: PANEL_TIDY_SCHEMA_VERSION,
    hidden,
    promptedSessions: { ...prev.promptedSessions },
    lastAt: at,
    lastBy: by,
    lastRows: candidates.size,
    lastHidden: Object.keys(hidden).length,
    lastReasons: counts,
    lastHintAt: prev.lastHintAt,
  }
  return {
    ok: true,
    changed,
    state: next,
    hidden,
    hiddenKeys: Object.keys(hidden),
    newKeys: candidates.size,
    totalHidden: Object.keys(hidden).length,
    counts,
    staleDays,
    at,
    pruned: pruned.length,
    // G4-R2a：本次撤销的旧口径 hidden 键（hold-next-ring 不再归 scheduled；规则变更即刻生效的留痕）。
    released: [...released],
  }
}

/**
 * 秘书激活注入一行「请先盘点并在必要时 tidy」（**幂等去重**：同 sessionId 只提示一次）。
 *
 * @param {object} state
 * @param {{sessionId?: string, now?: Date|string|Function}} [options]
 * @returns {{ok:true, changed:boolean, text:string, state:object, sessionId:string|null}}
 */
export function planTidyActivationHint(state, options = {}) {
  const o = isObject(options) ? options : {}
  let now
  if (typeof o.now === 'function') now = o.now()
  else if (o.now instanceof Date) now = o.now
  else if (typeof o.now === 'string' || typeof o.now === 'number') now = new Date(o.now)
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) now = new Date()
  const at = now.toISOString()
  const prev = normalizePanelTidy(isObject(state) ? state[PANEL_TIDY_STATE_KEY] : undefined)
  const sessionId = isText(o.sessionId) ? o.sessionId.trim() : ''
  if (sessionId !== '' && isText(prev.promptedSessions[sessionId])) {
    return { ok: true, changed: false, text: '', state: prev, sessionId }
  }
  const text = '【面板】激活自检：先盘点看板「需要你做什么」；stale/已办结/已排期项需要移出时调用 board action `panel.tidy`（幂等、审计 panel/tidy、不动账本；盘点视图 `board#panelTidy`）。'
  const promptedSessions = { ...prev.promptedSessions }
  const key = sessionId === '' ? 'unknown' : sessionId
  delete promptedSessions[key]
  promptedSessions[key] = at
  const ordered = Object.entries(promptedSessions).sort((left, right) => String(left[1]).localeCompare(String(right[1])))
  const kept = ordered.slice(Math.max(0, ordered.length - PANEL_TIDY_PROMPT_CAP))
  const next = {
    ...prev,
    schemaVersion: PANEL_TIDY_SCHEMA_VERSION,
    promptedSessions: Object.fromEntries(kept),
    lastHintAt: at,
  }
  return { ok: true, changed: true, text, state: next, sessionId: sessionId === '' ? null : sessionId }
}
