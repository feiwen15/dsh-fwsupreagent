/**
 * followup-view.js — 早期版本 / 0.6.56 批1 B2
 *
 * **followup 只读视图单一来源**（纯函数，零 IO）：
 *  - `followupRow` / `followupSourceBadge` / `summarizeFollowupRows`：早期版本/早期版本/早期版本既有看板行投影；
 *  - `buildFollowupListView`：早期版本新增的 **status followups 读入口**（推荐待办/待你裁定明细）。
 *
 * 为什么独立成文件（口径偏差说明）：计划原文写「`host/board.js` 新增导出 `buildFollowupListView`」，
 * 但既有硬约束（早期版本 S3 / m78-10）要求**工具层零看板依赖（tools-main 不 import board.js）**；
 * 故把纯投影逻辑下沉到本模块，`board.js` 保留同名 re-export（既有 import 契约不变），
 * `tools-main.js` 从本模块 import。功能与行形状不变，`board.buildFollowupListView` 仍可用。
 *
 * 行形状/排序/上限与看板同源：`followupRow` 白名单字段（id/content≤200/title/sourceBadge/kind/status/
 * needsUser/disposition/evidence 指针/pointer/chainId/chainTitle/origin…）；无副作用、永不抛。
 */

import { FOLLOWUP_KINDS, listFollowups } from './chain-followups.js'
// 早期版本 C9b：短标题（≤24）与 host 注入文本同口径。
import { shortAlertText } from './watchdog-runner.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 自有键查表（⛔ 不吃原型链）。
 * 早期版本 / F9-C R4：`FOLLOWUP_STATUS_RANK['constructor']` 会返回 Function
 * ⇒ 排序出现 NaN；统一经本函数（未命中 ⇒ undefined，调用方按未知秩 3）。
 */
const ownValueOf = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined)

/**
 * 早期版本 / 0.6.34 Ring1 C9b-2：
 * followup 来源徽标（**≤12 字**）——`suggestedBatch` 优先（如 `早期版本`），否则 `chainId` 归一（如 `C-012`）。
 * 面板只显示这个极短徽标，**不拼接完整链标题**；完整 `chainTitle`/`content` 仍在行里供工具/API/秘书查询。
 */
export const FOLLOWUP_SOURCE_BADGE_MAX = 12

/**
 * 由 followup 行派生来源徽标（纯函数，永不抛）。
 * @param {object} row followup 行
 * @returns {string|null} ≤12 字徽标；无可用来源 ⇒ null
 */
export function followupSourceBadge(row) {
  if (!isObject(row)) return null
  const clip = (text) => (typeof text === 'string' && text.length > FOLLOWUP_SOURCE_BADGE_MAX
    ? `${text.slice(0, FOLLOWUP_SOURCE_BADGE_MAX - 1)}…`
    : text)
  const batch = typeof row.suggestedBatch === 'string' ? row.suggestedBatch.trim() : ''
  if (batch !== '') return clip(batch)
  const chainId = typeof row.chainId === 'string' ? row.chainId.trim() : ''
  if (chainId === '') return null
  // `早期编号` → `C-012`（末段全数字时归一；其它形态原样裁剪）。
  const parts = chainId.split('-').filter((part) => part !== '')
  if (parts.length > 1 && /^\d+$/.test(parts[parts.length - 1])) {
    const head = parts[0].length === 1 ? parts[0] : (parts[0].slice(0, 1) || 'C')
    return clip(`${head}-${parts[parts.length - 1]}`)
  }
  return clip(chainId)
}

/**
 * 早期版本：单条 followup → 看板只读行（体积受控、字段白名单；永不抛）。
 * 兼容顶层 `state.followups` 行（含 chainId/chainTitle）与旧链 `chains[].followups` 行。
 *
 * @param {object} row followup 行
 * @param {'state'|'chain'} [origin] 来源（顶层数组 / 旧链聚合）
 * @returns {object|null}
 */
export function followupRow(row, origin) {
  if (!isObject(row)) return null
  // 早期版本 C9b-2：数据层补「短标题」字段（≤24，与 C9b 告警同口径 `shortAlertText`），
  // 面板「待你裁定」行只渲染它；完整 content（下方 200 字截断后的展示副本）与 chainTitle 原样保留供查询。
  const shortTitle = shortAlertText(typeof row.content === 'string' ? row.content : (typeof row.id === 'string' ? row.id : ''))
  return {
    id: row.id ?? null,
    content: typeof row.content === 'string' ? row.content.slice(0, 200) : '',
    // 早期版本 C9b-2：短标题（≤24）+ 来源徽标（≤12）；长文不进渲染路径。
    title: shortTitle === '' ? null : shortTitle,
    sourceBadge: followupSourceBadge(row),
    kind: row.kind ?? null,
    status: row.status ?? null,
    suggestedBatch: row.suggestedBatch ?? null,
    source: isObject(row.source) ? { ...row.source } : null,
    chainId: row.chainId ?? null,
    chainTitle: row.chainTitle ?? null,
    createdAt: row.createdAt ?? null,
    updatedAt: row.updatedAt ?? null,
    // 早期版本 [追加要求 A/B/C]：triage 处置与"待你裁定"单列字段（看板显示/后续归档动作 API 先就位）。
    disposition: row.disposition ?? null,
    needsUser: row.needsUser === true,
    // 早期版本 ⑫：顶层 followup 的 evidence 支持**路径数组**（旧行为字符串兼容）；看板行体积受控。
    evidence: Array.isArray(row.evidence)
      ? row.evidence.filter((item) => typeof item === 'string').slice(0, 20).map((item) => item.slice(0, 300))
      : (typeof row.evidence === 'string' ? row.evidence.slice(0, 300) : null),
    pointer: typeof row.pointer === 'string' ? row.pointer.slice(0, 200) : null,
    ticketId: isObject(row.source) && typeof row.source.ticketId === 'string' ? row.source.ticketId : null,
    // 早期版本：stale（>14 天无进展）与待 triage 队列标记（未 triage 不再永久 skipped）。
    // 只在为真时出现，保持既有行形状兼容（m3/m14 的字段白名单断言不漂移）。
    ...(row.stale === true ? { stale: true, staleAt: row.staleAt ?? null } : {}),
    ...(row.triagePending === true ? { triagePending: true } : {}),
    origin: origin === 'chain' ? 'chain' : 'state',
  }
}

/**
 * 早期版本：纯数组 followups 统计（与 chain-followups.summarizeFollowups 同形，供顶层列表用）。
 *
 * @param {object[]} rows
 * @returns {{total:number, pending:number, scheduled:number, done:number, byKind:object}}
 */
export function summarizeFollowupRows(rows) {
  const summary = { total: 0, pending: 0, scheduled: 0, done: 0, needsUser: 0, byKind: {}, byDisposition: { done: 0, scheduled: 0, escalated: 0, untriaged: 0 } }
  try {
    for (const kind of FOLLOWUP_KINDS) summary.byKind[kind] = 0
    for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) {
      summary.total += 1
      if (row.status === 'pending' || row.status === 'scheduled' || row.status === 'done') summary[row.status] += 1
      if (FOLLOWUP_KINDS.includes(row.kind)) summary.byKind[row.kind] += 1
      // 早期版本：待你裁定（escalated/needsUser）单列统计 + triage 处置分布。
      if (row.needsUser === true) summary.needsUser += 1
      const disposition = ['done', 'scheduled', 'escalated'].includes(row.disposition) ? row.disposition : null
      if (disposition !== null) summary.byDisposition[disposition] += 1
      // 早期版本 ⑫：`dismissed`（明确撤销/忽略）与 done 同属终态，不算未 triage。
      else if (row.status !== 'done' && row.status !== 'dismissed' && row.needsUser !== true) summary.byDisposition.untriaged += 1
    }
    return summary
  } catch {
    return summary
  }
}

/** followup 排序权重：pending 优先，其次 scheduled，最后 done（同权重按 updatedAt 倒序）。 */
export const FOLLOWUP_STATUS_RANK = Object.freeze({ pending: 0, scheduled: 1, done: 2 })

// ---------------------------------------------------------------------------
// 早期批1 B2：status followups 读入口（⛔ 不新增独立 followup 工具，只扩 status 返回体）。
// 数据源与看板同源（顶层 `state.followups` 权威 + 旧账本 `chains[].followups` 兼容聚合，复用
// `listFollowups` / `followupRow`）；**有界**：行 ≤50 + 字节预算（全量 status <30KB 的硬保证；
// 截断只影响 rows，summary.total 始终是全量去重计数）。
// ---------------------------------------------------------------------------

/** 读入口行数上限（= 看板/工具既有 followups 明细同量级）。 */
export const FOLLOWUP_LIST_VIEW_LIMIT = 50
/** 读入口 rows 字节预算（UTF-8；留出 status 其余字段空间，保证全量 <30KB）。 */
export const FOLLOWUP_LIST_VIEW_MAX_BYTES = 24_000

/**
 * `superagent_status({compact:false}).followups` = 推荐待办 / 待你裁定明细读视图（纯函数；永不抛）。
 *
 * 行：`followupRow()` 白名单形状。排序与看板一致：pending → scheduled → 其余，同级 updatedAt 倒序。
 * 同 id 去重（顶层优先）。
 *
 * @param {object} state storage.readState() 结果
 * @param {{limit?:number, maxBytes?:number}} [options]
 * @returns {{summary:object, rows:object[], total:number, rowsCount:number, rowsLimit:number,
 *   truncated:boolean, truncatedReason:string|null, maxBytes:number, pointer:string}}
 */
export function buildFollowupListView(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? Math.min(opts.limit, FOLLOWUP_LIST_VIEW_LIMIT) : FOLLOWUP_LIST_VIEW_LIMIT
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : FOLLOWUP_LIST_VIEW_MAX_BYTES
  const empty = { total: 0, pending: 0, scheduled: 0, done: 0, needsUser: 0, byKind: {}, byDisposition: { done: 0, scheduled: 0, escalated: 0, untriaged: 0 } }
  try {
    const raw = []
    const seen = new Set()
    const push = (row, origin, chain) => {
      if (!isObject(row)) return
      const id = typeof row.id === 'string' && row.id !== '' ? row.id : undefined
      if (id !== undefined) {
        if (seen.has(id)) return // 同 id 去重（顶层先入 ⇒ 顶层优先，与看板同口径）
        seen.add(id)
      }
      raw.push({
        row,
        origin,
        // 旧链路行缺 chainId/chainTitle 时用所属链补齐（看板 collectBoardFollowups 同口径）。
        chainId: row.chainId ?? chain?.id ?? null,
        chainTitle: row.chainTitle ?? chain?.title ?? null,
      })
    }
    const topRows = Array.isArray(state?.followups) ? state.followups : []
    for (const row of listFollowups({ followups: topRows }, { limit: Math.max(1, topRows.length) })) push(row, 'state')
    const chains = isObject(state?.chains) ? Object.values(state.chains).filter(isObject) : []
    for (const chain of chains) {
      const chainRows = Array.isArray(chain.followups) ? chain.followups : []
      for (const row of listFollowups(chain, { limit: Math.max(1, chainRows.length) })) push(row, 'chain', chain)
    }
    // 排序：与看板同口径（pending 优先 → scheduled → 其余；同级按 updatedAt/createdAt 倒序，再 id 倒序）。
    const sorted = raw.sort((a, b) => {
      const rankA = ownValueOf(FOLLOWUP_STATUS_RANK, a.row.status) ?? 3
      const rankB = ownValueOf(FOLLOWUP_STATUS_RANK, b.row.status) ?? 3
      if (rankA !== rankB) return rankA - rankB
      const at = String(a.row.updatedAt ?? a.row.createdAt ?? '')
      const bt = String(b.row.updatedAt ?? b.row.createdAt ?? '')
      if (at !== bt) return at < bt ? 1 : -1
      return String(b.row.id ?? '').localeCompare(String(a.row.id ?? ''))
    })
    // 汇总按**全量去重行**算（截断只影响 rows，不影响 total/pending/scheduled）。
    const summary = summarizeFollowupRows(sorted.map((entry) => ({ ...entry.row })))
    const rows = []
    let used = 0
    let truncatedReason = null
    for (const entry of sorted) {
      if (rows.length >= limit) { truncatedReason = 'rows-limit'; break }
      const viewRow = followupRow({ ...entry.row, chainId: entry.chainId, chainTitle: entry.chainTitle }, entry.origin)
      if (!isObject(viewRow)) continue
      const cost = Buffer.byteLength(JSON.stringify(viewRow), 'utf8') + 1
      if (used + cost > maxBytes) { truncatedReason = 'bytes-limit'; break }
      rows.push(viewRow)
      used += cost
    }
    return {
      summary,
      rows,
      total: sorted.length,
      rowsCount: rows.length,
      rowsLimit: limit,
      truncated: rows.length < sorted.length,
      truncatedReason,
      maxBytes,
      pointer: 'state.json#followups（明细；⛔ 不直接读 state.json）',
    }
  } catch {
    return { summary: empty, rows: [], total: 0, rowsCount: 0, rowsLimit: limit, truncated: false, truncatedReason: null, maxBytes, pointer: 'state.json#followups' }
  }
}
