/**
 * next-batch.js — 早期版本 / 0.6.50 R3 / D2b-3
 *
 * **批边界「下一步候选」单一来源**（只读提示块；⛔ 不落账、不写 followups——followups 机制已随
 * F9-E E3 归档删除，原 `planNextBatchFollowups`/`applyNextBatchFollowups`/`buildNextBatchMarker`
 * 与 `batch-boundary/followups-recorded` 事件已物理删除）：
 *  ① scope 未完成项 = 非 archived scope 的 `buildClosureItemsLeft(view)`（与 D1 条件①同源）；
 *  ② 待答复项 = `state.escalations` open 行（followups 账本已退役，不再有 followup 来源）；
 *  ③ 只读可做项 = ① 中 kind ∈ {unmaterialized, deferred}（gates 未满足/已排期待放行；可免用户明话先开
 * 只读准备——【推断】依据：scope 派生状态只把 needsUser/failed 判为需人；本桶不新造 state 字段）。
 *
 * 产出：`renderNextBatchBlock()`：I5 链终态文本追加的**只读展示块**（D2；不执行动作）。
 * 零 IO / 零副作用；永不抛。
 */

import { openScopeSummaryOf } from './idle-activation.js'
import { summarizeEscalations } from './escalation.js'
import { textOf } from './status-normalize.js'

/** 每桶展示/引用条目上限（text 内引用）。 */
const BATCH_BOUNDARY_ITEM_REFS = 6
/** suggestedBatch 缺省值（无法派生具体批号时的可读标签）。 */
const DEFAULT_SUGGESTED_BATCH = '下一批'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** FNV-1a 32bit（稳定去重键/签名；不承载安全语义）。 */
function shortHashOf(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}
const clip = (value, max) => {
  const text = String(value ?? '')
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 只读可做 kind 集合（【推断】口径见文件头）。 */
export const READ_ONLY_DOABLE_KINDS = Object.freeze(['unmaterialized', 'deferred'])

/**
 * 派生下一批候选（D2/D5 单一来源，纯函数）。
 *
 * @param {object} state storage.readState() 结果
 * @param {{nowMs?:number, sources?:object, suggestedBatch?:string, chainId?:string}} [options]
 * @returns {{suggestedBatch:string, scopeOpen:object[], awaitingReply:object[], readOnlyDoable:object[],
 *   counts:{scopeOpen:number, awaitingReply:number, readOnlyDoable:number}, scopeSummary:object,
 *   signature:string, pointers:{scopes:string, followups:string, escalations:string}}}
 */
export function deriveNextBatchCandidates(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const suggestedBatch = textOf(opts.suggestedBatch) || DEFAULT_SUGGESTED_BATCH
  const scopeSummary = openScopeSummaryOf(state, { nowMs, sources: opts.sources })
  const scopeOpen = []
  const readOnlyDoable = []
  for (const scope of scopeSummary.openScopes) {
    for (const item of scope.itemsLeft) {
      const row = {
        scopeId: scope.id,
        scopeTitle: scope.title,
        key: textOf(item.key),
        title: textOf(item.title) || textOf(item.key),
        state: textOf(item.state) || 'unknown',
        kind: textOf(item.kind) || 'unmaterialized',
        reason: textOf(item.reason) || null,
        pointer: `state.scopes#${scope.id}.items.${textOf(item.key)}`,
      }
      scopeOpen.push(row)
      if (READ_ONLY_DOABLE_KINDS.includes(row.kind)) readOnlyDoable.push(row)
    }
  }
  // 待答复：escalations open（followups 账本已随 E3 归档删除；⛔ 不再读 state.followups）。
  const awaitingReply = []
  try {
    const summary = summarizeEscalations(state)
    for (const row of Array.isArray(summary.rows) ? summary.rows : []) {
      if (!isObject(row)) continue
      if (textOf(row.state) !== 'open') continue
      awaitingReply.push({
        kind: 'escalation',
        id: textOf(row.key) || textOf(row.id),
        title: clip(textOf(row.title) || textOf(row.reason), 160),
        layer: textOf(row.layer) || null,
        pointer: `state.escalations#${textOf(row.key) || textOf(row.id)}`,
      })
    }
  } catch { /* fail-soft */ }
  const signature = shortHashOf(JSON.stringify({
    scopes: scopeOpen.map((row) => [row.scopeId, row.key, row.state, row.kind]),
    awaiting: awaitingReply.map((row) => [row.kind, row.id]),
  }))
  return {
    suggestedBatch,
    scopeOpen,
    awaitingReply,
    readOnlyDoable,
    counts: { scopeOpen: scopeOpen.length, awaitingReply: awaitingReply.length, readOnlyDoable: readOnlyDoable.length },
    scopeSummary,
    signature,
    pointers: {
      scopes: 'state.json#scopes[].closure / docs 授权范围源文档',
      escalations: 'state.json#escalations（open 行）',
    },
  }
}

/** 短引用：`key(kind)` / `id` 列表（≤max 条 + 省略计数）。 */
function itemRefsOf(rows, refOf, max) {
  const list = (Array.isArray(rows) ? rows : []).slice(0, max).map(refOf).filter((text) => text !== '')
  const extra = (Array.isArray(rows) ? rows.length : 0) - list.length
  return `${list.join('、')}${extra > 0 ? `…等 ${rows.length} 项` : ''}`
}

/**
 * 渲染「下一步候选（只读）」块（D2；I5 文本追加 + 报告渲染共用）。
 * @param {object} candidates deriveNextBatchCandidates 结果
 * @returns {string}
 */
export function renderNextBatchBlock(candidates) {
  const c = isObject(candidates) ? candidates : {}
  const counts = isObject(c.counts) ? c.counts : { scopeOpen: 0, awaitingReply: 0, readOnlyDoable: 0 }
  const lines = []
  lines.push('## 下一步候选（只读展示；⛔ 不自动建链/不自动派单）')
  if (counts.scopeOpen > 0) {
    const scopeIds = Array.isArray(c.scopeSummary?.openScopes)
      ? [...new Set(c.scopeSummary.openScopes.map((row) => `${row.id} ${row.progress?.text ?? ''}`.trim()))].slice(0, 4)
      : []
    lines.push(`- scope 未完成：${counts.scopeOpen} 项未勾销（${scopeIds.join('；') || '见 state.scopes'}）｜示例：${itemRefsOf(c.scopeOpen, (row) => `${row.key}(${row.kind})`, BATCH_BOUNDARY_ITEM_REFS)}｜指针：${c.pointers?.scopes ?? 'state.json#scopes'}`)
  } else {
    lines.push('- scope 未完成：0 项（当前 scope 均已收口）')
  }
  lines.push(`- 待答复：${counts.awaitingReply} 项${counts.awaitingReply > 0 ? `（${itemRefsOf(c.awaitingReply, (row) => (row.kind === 'escalation' ? `升级${row.layer ? ` ${row.layer}` : ''} ${row.id}` : row.id), BATCH_BOUNDARY_ITEM_REFS)}；指针：${c.pointers?.escalations ?? 'state.json#escalations'}）` : '（无）'}`)
  lines.push(`- 只读可做：${counts.readOnlyDoable} 项（免用户明话的只读准备/已排期待放行；${counts.readOnlyDoable > 0 ? itemRefsOf(c.readOnlyDoable, (row) => `${row.key}(${row.kind})`, BATCH_BOUNDARY_ITEM_REFS) : '无'}）｜指针：${c.pointers?.scopes ?? 'state.json#scopes'}`)
  lines.push(`- 建议批次：${textOf(c.suggestedBatch) || DEFAULT_SUGGESTED_BATCH}（仅建议；是否开下一批/如何建链由秘书决定）`)
  lines.push('- 批边界 SOP：链终态 ⇒ 只读准备类可**免用户同意先开**；不可逆项（commit/安装/删除/合并/发布）**单项等用户明话**；⛔ 本块只读展示，插件不建票不建链。')
  return lines.join('\n')
}

/**
 * 早期版本 / F9-E E3：`planNextBatchFollowups` / `applyNextBatchFollowups` / `buildNextBatchMarker`
 * 已物理删除（E1 已停写、E3 随 followups 账本归档删账一并清退；批边界只剩上面的只读展示块）。
 */
