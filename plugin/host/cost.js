import { numberAt } from './status-normalize.js'
/**
 * cost.js — 成本采集（用户裁决：**只算总 token**）。
 *
 * 早期版本初版：`ticket.cost.*` / `result.*` / `attempts[].*` 兜底汇总。
 * 早期版本 / 0.6.30：DSH 会话用量真实接入（`host/session-usage.js`：
 * 官方 host 入口优先 + `session_projcache` 文件后备），本模块只保留：
 *  - `summarizeCost(state)`：旧 state.tickets 兜底（**B4 不删**，兼容旧 state/旧客户端）；
 *  - `mergeCostSnapshot({sessionUsage, workspaceTotals, legacy})`：合成看板 `cost` 快照 ——
 * 新字段 `sessionUsage`/`workspaceTotals` + 旧字段 `available/totalTokens/reason/tickets/withTokens/source/note` 兼容；
 * 取不到才 `reason:'session-usage-unavailable'`；部分成功 `available:true` + note 如实说明（不造假）。
 *
 * 纯函数、零 IO、零 `@deepseek-ai/*` import。
 */

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 从一条工单里尽力取总 token（取不到 ⇒ 0/undefined，不猜）。 */
function ticketTokensOf(ticket) {
  if (!isObject(ticket)) return undefined
  const direct = numberAt(ticket.cost?.totalTokens) ?? numberAt(ticket.cost?.tokens)
  if (direct !== undefined) return direct
  const fromResult = numberAt(ticket.result?.cost?.totalTokens)
    ?? numberAt(ticket.result?.usage?.totalTokens)
    ?? numberAt(ticket.result?.tokens)
  if (fromResult !== undefined) return fromResult
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  let sum
  for (const attempt of attempts) {
    const value = numberAt(attempt.cost?.totalTokens)
      ?? numberAt(attempt.usage?.totalTokens)
      ?? numberAt(attempt.tokens)
    if (value !== undefined) sum = (sum ?? 0) + value
  }
  return sum
}

/**
 * 汇总成本（只总 token）。
 *
 * @param {object} state storage.readState() 结果
 * @returns {{available:boolean, totalTokens:number|null, tickets:number, withTokens:number,
 *   source:'state.tickets'|null, reason:string|null, note:string}}
 */
export function summarizeCost(state) {
  const tickets = isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
  let total = 0
  let withTokens = 0
  for (const ticket of tickets) {
    const tokens = ticketTokensOf(ticket)
    if (tokens !== undefined) {
      total += tokens
      withTokens += 1
    }
  }
  if (withTokens === 0) {
    return {
      available: false,
      totalTokens: null,
      tickets: tickets.length,
      withTokens: 0,
      source: null,
      reason: 'session-usage-unavailable',
      note: 'DSH 会话用量字段在 host 插件侧不可得 ⇒ 总 token 如实标不可得（不估算）',
    }
  }
  return {
    available: true,
    totalTokens: total,
    tickets: tickets.length,
    withTokens,
    source: 'state.tickets',
    reason: null,
    note: `总 token 来自 ${withTokens}/${tickets.length} 张工单的 host 侧用量记账（DSH 会话用量字段不可得部分不计）`,
  }
}

/** 会话用量是否真的可展示（四字段总和必须是有限数）。 */
function sessionUsageOf(value) {
  if (!isObject(value) || value.available !== true || !isObject(value.totals)) return undefined
  return Number.isFinite(value.totals.totalTokens) ? value : undefined
}

/**
 * 早期版本 / 0.6.30：合成看板 cost 快照（纯函数）。
 *
 * 兼容口径：
 *  - 旧字段 `available/totalTokens/reason/tickets/withTokens/source/note` **保留**（旧客户端/旧测试）；
 *  - 新字段 `sessionUsage`（单会话真实用量，来自官方 host 入口或 projcache）、`workspaceTotals`
 *    （本工作区合计：60s 缓存 + 文件数上限 + 时间预算，可能 partial）；
 *  - 只有**全部取不到**才 `available:false + reason:'session-usage-unavailable'`；
 * 会话用量取不到但工作区合计/旧账本可用 ⇒ `available:true` + note 如实标注缺失部分（不造假）。
 *
 * @param {{sessionUsage?:object, workspaceTotals?:object, legacy?:object}} [input]
 * @returns {object}
 */
export function mergeCostSnapshot(input = {}) {
  const source = isObject(input) ? input : {}
  const legacy = isObject(source.legacy) ? source.legacy : summarizeCost(undefined)
  const sessionAvailable = sessionUsageOf(source.sessionUsage)
  const workspace = isObject(source.workspaceTotals) ? source.workspaceTotals : undefined
  const workspaceAvailable = workspace !== undefined
    && workspace.ok === true
    && workspace.available === true
    && Number.isFinite(workspace.totalTokens)
  const legacyAvailable = legacy.available === true && Number.isFinite(legacy.totalTokens)
  const available = sessionAvailable !== undefined || workspaceAvailable || legacyAvailable
  const totalTokens = sessionAvailable !== undefined
    ? sessionAvailable.totals.totalTokens
    : (legacyAvailable ? legacy.totalTokens : (workspaceAvailable ? workspace.totalTokens : null))
  const notes = []
  if (sessionAvailable !== undefined) {
    notes.push(`会话用量来源=${sessionAvailable.source ?? 'unknown'}${Number.isFinite(sessionAvailable.seq) ? `｜seq=${sessionAvailable.seq}` : ''}`)
  } else if (isObject(source.sessionUsage)) {
    const note = typeof source.sessionUsage.note === 'string' && source.sessionUsage.note !== '' ? `：${source.sessionUsage.note}` : ''
    notes.push(`会话用量不可得（${source.sessionUsage.reason ?? 'session-usage-unavailable'}）${note}`)
  }
  if (workspaceAvailable) {
    notes.push(`工作区合计 ${workspace.totalTokens} tok / ${workspace.sessionCount ?? 0} 会话${workspace.partial === true ? '（partial）' : ''}${typeof workspace.note === 'string' && workspace.note !== '' && workspace.partial === true ? `：${workspace.note}` : ''}`)
  } else if (workspace !== undefined && workspace.ok === false) {
    notes.push(`工作区合计不可得${typeof workspace.note === 'string' && workspace.note !== '' ? `：${workspace.note}` : ''}`)
  }
  if (legacyAvailable) notes.push(legacy.note)
  return {
    // 旧字段（兼容 早期版本面板/脚本/测试）。
    available,
    totalTokens,
    reason: available ? null : 'session-usage-unavailable',
    tickets: Number.isFinite(legacy.tickets) ? legacy.tickets : 0,
    withTokens: Number.isFinite(legacy.withTokens) ? legacy.withTokens : 0,
    source: sessionAvailable !== undefined ? 'session' : (legacyAvailable ? 'state.tickets' : (workspaceAvailable ? 'workspace' : 'none')),
    note: notes.length > 0 ? notes.join('；') : 'DSH 会话用量不可得 ⇒ 如实标不可得（不估算）',
    // 新字段（早期版本面板第二行/诊断用）。
    sessionUsage: isObject(source.sessionUsage)
      ? source.sessionUsage
      : { available: false, reason: 'session-usage-unavailable', totals: null, cacheHitPercent: null, source: null, sessionId: null, checkedPath: null },
    workspaceTotals: workspace ?? { ok: false, available: false, reason: 'session-usage-unavailable', sessionCount: 0, totalTokens: null, sessions: [], partial: false, note: '工作区合计未提供' },
  }
}
