/**
 * agents-panel.js — 早期版本 R6；O5-R2（2026-12-02 用户裁定 v2 Q1/D3）回收站下线 ⇒ **四数口径**
 *
 * 面板「子代理」区**四数口径**（纯函数；零 IO、永不抛）：
 *   `子代理：在册 N · 活跃 n · 待命 n · 已删除 N`
 *
 * 口径（按用户要求定稿；scope `早期范围` P1–P3；O5-R2 v2 Q1/D3 收窄）：
 *  - **分母 = DSH `subagentCatalog` 全量**（从 root 会话递归读；读不全 ⇒ `partial:true` 标脏，不伪造）；
 *  - **在册 onDuty = catalog 总数 − 已删除**（purge manifests 的 sessionId 去重；回收站列已随 Q1 下线）；
 *  - **等式**：`在册 + 已删除 === catalog 总数`（本模块同时返回 `equationOk` 供断言/自检）；
 *  - **活跃 active**（早期版本 F 追加）：①执行中工单（running/queued/needs_you-reviewPending）的
 *    `workerSessionId`；②运行中/暂停（含 await-install）链的 `managerSessionId` +
 *    `chain.managers[]` 在岗环总管；③上述链的执行中环票 worker（⊂ ①，口径单列不重复计）。
 *    「在用」优先：命中活跃即算活跃（不再按归档状态剔除）；
 *  - **待命 standby = 在册 − 活跃**（不为负）；
 *  - 读不全/不可用 ⇒ `available:false`/`partial:true` + 结构化 reason；数字不编造（null）。
 *
 * 旧 `agentsStatsOf`（插件账本已知成员口径）字段保持不变（API 内部字段保留，P3）；本模块是**面板展示口径**。
 */

import { fromChainStatus, fromTicketStatus, isReviewPending, textOf } from './status-normalize.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 面板口径说明（note；面板一行展示）。 */
export const AGENTS_PANEL_NOTE = '口径=DSH 子代理目录总数；活跃=当前在用（执行中工单+运行中/暂停链的总管/执行者）；已删除=purge 不可恢复（manifest 可查；回收站列已随 Q1 下线）'
/** 面板四数等式的稳定文本（测试/报告引用）。 */
export const AGENTS_PANEL_EQUATION = '在册 + 已删除 = DSH 子代理目录总数'
/** 视为「执行中」的工单状态（needs_you 仅 review-pending 计入活跃）。 */
const AGENTS_PANEL_ACTIVE_TICKET_STATUSES = Object.freeze(['running', 'queued'])
/** 视为活跃链的链状态（paused 含 await-install/安装门 pending）。 */
const AGENTS_PANEL_ACTIVE_CHAIN_STATUSES = Object.freeze(['running', 'paused'])

/** 读取 catalog 输入里的 sessionId 集合（去重；容忍 `{sessionId}|{id}|{childId}` 多形态）。 */
export function catalogSessionIdsOf(catalog) {
  const out = new Set()
  const members = Array.isArray(catalog?.members) ? catalog.members : []
  for (const row of members) {
    if (!isObject(row)) continue
    const id = textOf(row.sessionId) || textOf(row.id) || textOf(row.childId)
    if (id !== '') out.add(id)
  }
  return out
}

/** 输入 ids 归一（数组/Set/字符串；去空去重）。 */
function idsSetOf(value) {
  const out = new Set()
  try {
    if (value === null || value === undefined) return out
    if (typeof value === 'string') { if (value !== '') out.add(value); return out }
    if (typeof value[Symbol.iterator] === 'function') {
      for (const item of value) {
        const id = textOf(item)
        if (id !== '') out.add(id)
      }
    }
  } catch { /* 非法输入 ⇒ 空集（fail-soft） */ }
  return out
}

/**
 * 活跃会话集合（见模块头 ①–③；纯只读派生）。
 * @param {object} state 账本
 * @returns {{sessionIds:Set<string>, chains:string[], tickets:string[], note:string}}
 */
export function activeSessionsOfState(state) {
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const chains = isObject(state?.chains) ? state.chains : {}
  const sessionIds = new Set()
  const activeChainIds = new Set()
  const activeTicketIds = []
  const activeChainKeys = []
  // ② 运行中/暂停（含 await-install）链：managerSessionId + chain.managers[] 在岗环总管。
  for (const chain of Object.values(chains)) {
    if (!isObject(chain)) continue
    const status = fromChainStatus(chain)
    if (!AGENTS_PANEL_ACTIVE_CHAIN_STATUSES.includes(status)) continue
    const chainId = textOf(chain.id)
    if (chainId !== '') activeChainIds.add(chainId)
    activeChainKeys.push(chainId || '?')
    const managerId = textOf(chain.managerSessionId)
    if (managerId !== '') sessionIds.add(managerId)
    for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
      if (!isObject(row)) continue
      if (textOf(row.archivedAt) !== '') continue
      const ringManagerId = textOf(row.sessionId)
      if (ringManagerId !== '') sessionIds.add(ringManagerId)
    }
  }
  // ① 执行中工单（running/queued/needs_you-reviewPending）的 workerSessionId；
  // ③ 上述链的执行中环票 worker（⊂ ①，并入 sessionIds 后不影响计数）。
  for (const ticket of Object.values(tickets)) {
    if (!isObject(ticket)) continue
    const status = fromTicketStatus(ticket.status)
    const reviewPending = status === 'needs_you'
      && (textOf(ticket.needsYouReason) === 'review-pending' || isReviewPending(ticket))
    const executing = AGENTS_PANEL_ACTIVE_TICKET_STATUSES.includes(status) || reviewPending
    if (!executing) continue
    const workerId = textOf(ticket.workerSessionId)
    if (workerId === '') continue
    sessionIds.add(workerId)
    activeTicketIds.push(textOf(ticket.id) || '?')
  }
  return { sessionIds, chains: activeChainKeys, tickets: activeTicketIds }
}

/**
 * 面板子代理区四数（纯函数；输入缺失/不可用 ⇒ 标脏不伪造）。
 *
 * @param {object} input
 * @param {object} [input.state] 账本（活跃派生用）
 * @param {{available?:boolean, members?:object[], truncated?:boolean, scanned?:number, source?:string, reason?:string}} [input.catalog]
 *   DSH subagentCatalog 递归读结果（`available:true` 才可信）
 * @param {{available?:boolean, ids?:string[]|Set<string>, reason?:string}} [input.purged] purge manifests（listPurgedSessionIds）
 * @returns {{available:boolean, partial:boolean, reason:string|null,
 *   onDuty:number|null, active:number|null, standby:number|null, purged:number|null,
 *   catalogTotal:number|null, equationOk:boolean|null,
 *   catalog:{available:boolean, total:number|null, truncated:boolean, scanned:number|null, source:string|null, reason:string|null},
 *   purgedAvailable:boolean, note:string, equation:string}}
 */
export function buildAgentsPanelStats(input = {}) {
  const i = isObject(input) ? input : {}
  const catalog = isObject(i.catalog) ? i.catalog : {}
  const catalogAvailable = catalog.available === true
  const catalogIds = catalogAvailable ? catalogSessionIdsOf(catalog) : new Set()
  const catalogTotal = catalogAvailable ? catalogIds.size : null
  const partial = catalog.truncated === true
  const catalogView = {
    available: catalogAvailable,
    total: catalogTotal,
    truncated: partial,
    scanned: Number.isInteger(catalog.scanned) ? catalog.scanned : null,
    source: textOf(catalog.source) || null,
    reason: textOf(catalog.reason) || null,
  }
  const base = {
    available: false,
    partial,
    reason: null,
    onDuty: null,
    active: null,
    standby: null,
    purged: null,
    catalogTotal,
    equationOk: null,
    catalog: catalogView,
    purgedAvailable: false,
    note: AGENTS_PANEL_NOTE,
    equation: AGENTS_PANEL_EQUATION,
  }
  if (!catalogAvailable) {
    return { ...base, reason: textOf(catalog.reason) || 'catalog-unavailable' }
  }
  const purgedAvailable = isObject(i.purged) && i.purged.available === true
  if (!purgedAvailable) {
    return {
      ...base,
      reason: textOf(i.purged?.reason) || 'purged-unavailable',
      purgedAvailable,
    }
  }
  const purgedIds = idsSetOf(i.purged?.ids)
  let purged = 0
  for (const id of purgedIds) if (catalogIds.has(id)) purged += 1
  const onDuty = Math.max(0, catalogTotal - purged)
  // 活跃 = 活跃集合 ∩ 在册（catalog − purge 后集合）。
  const onDutyIds = new Set()
  for (const id of catalogIds) {
    if (purgedIds.has(id)) continue
    onDutyIds.add(id)
  }
  const active = activeSessionsOfState(i.state)
  let activeCount = 0
  for (const id of active.sessionIds) if (onDutyIds.has(id)) activeCount += 1
  const standby = Math.max(0, onDuty - activeCount)
  return {
    ...base,
    available: true,
    reason: partial ? 'catalog-truncated' : null,
    onDuty,
    active: activeCount,
    standby,
    purged,
    equationOk: onDuty + purged === catalogTotal,
    purgedAvailable,
  }
}
