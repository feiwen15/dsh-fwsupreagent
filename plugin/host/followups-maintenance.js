/**
 * followups-maintenance.js — 早期版本顶层推荐待办（state.followups）自动清理。
 *
 * 按用户要求。
 *
 * 里程碑触发（链终态 cleanup / 顶层工单终态）：
 *   ① done 条目按 30 天规则移入 `<workspace>/.superagent/archive/followups/`（只移动 + README，**不删除**）；
 *   ② 按 dedupeKey/规范化内容去重（保留最早一条；done 与 pending 冲突时保留 done 事实）；
 *   ③ 按 suggestedBatch 折叠显示（看板分组；本模块给纯函数，client 渲染）；
 *   ④ stale pending（>14 天无进展）标 `stale:true` + 升级为 needsUser（待你裁定队列）；
 *   ⑤ 终态链 followups 自动归档清空：已 triage 的迁移顶层（沿用 chain-followups 迁移），
 * 未 triage 的进入**待 triage 队列**（顶层 + `triagePending:true`），链内清空；
 *   ⑥ `followupsMigration skipped untriaged` 修正：不再"永久跳过"，而是入队（⑤）；
 *   ⑦ 看板计数口径见 board.js（默认只数 pending/待裁定；done 折叠「已办结 N」）。
 *
 * 早期版本 / 0.6.39 Ring2 C4：`triagePending` **残留清理**（旧版只写不清 ⇒
 * 真机 36 行幽灵：28 行已终态、8 行已 disposition）：维护期 `clearTriagedTriagePending` +
 * `followup-update.updateTopLevelFollowup` 写入时即时清 + board 计数只数**有效行**
 * （`isTriagePendingEffective`）。⛔ 不手改 state.json；不改 F-TIDY triage 统计口径。
 *
 * 早期版本 / F9-E E3：followups 账本已归档删除 ⇒ 本模块只保留
 * **纯逻辑遗留函数**（去重/stale/done 归档计划/分组；旧测试与历史回放用）；⛔ 生产不再调用本模块
 * （E1 起里程碑维护/归档已停写，E3 删除写文件函数）。
 * 零 `@deepseek-ai/*` import；永不抛（失败返回 error 字段）。
 */
import { isNonEmptyString as isText, toMs } from './status-normalize.js'

/** stale 判定阈值（天）：pending/scheduled 超过该天数无进展 ⇒ stale。 */
const STALE_AFTER_DAYS = 14
/** done 归档阈值（天）：按用户 30 天规则移入 archive（只移动不删）。 */
const DONE_ARCHIVE_AFTER_DAYS = 30

const DAY_MS = 24 * 60 * 60 * 1000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 规范化内容键（与 chain-followups.followupDedupeKey 同口径；本模块自带一份避免循环依赖）。 */
function normalizeFollowupKey(text) {
  if (typeof text !== 'string') return ''
  let out = ''
  for (const ch of text.toLowerCase()) out += /[\s\p{P}\p{S}]/u.test(ch) ? ' ' : ch
  return out.replace(/\s+/g, ' ').trim()
}

/** 行去重键：优先显式 dedupeKey，其次规范化内容。 */
function dedupeKeyOf(row) {
  if (!isObject(row)) return ''
  const explicit = isText(row.dedupeKey) ? normalizeFollowupKey(row.dedupeKey) : ''
  if (explicit !== '') return explicit
  return normalizeFollowupKey(row.content)
}

/** 顶层 followup 终态（与 followup-update.TERMINAL_FOLLOWUP_STATUSES 同口径；本模块零依赖不 import 以免环）。 */
const TERMINAL_FOLLOWUP_STATUSES = Object.freeze(['done', 'dismissed'])

/**
 * 早期版本 / 0.6.39 Ring2 C4：`triagePending` 是否**仍然有效**（还待分诊）。
 *
 * 背景：`triagePending` 由 `finalizeChainFollowups`（本文件 :222-243）/ 去重合并写入，**旧版无清除代码** ⇒
 * 真机 `state.followups` 36 行残留（其中 28 行已 done/dismissed、8 行已给 disposition=scheduled/done），
 * 看板 `followups.triagePending` 计数（board.js:1463）仍显示「待分诊」= 幽灵数字。
 * 口径（与 「未 triage 入队」语义一致，不影响既有 triage 统计）：
 *  - 已终态（done/dismissed）⇒ 不算待分诊（已办结，无需 triage）；
 *  - 已给 `disposition`（done/scheduled/escalated）⇒ 已 triage ⇒ 不算待分诊；
 *  - 其余 `triagePending===true` ⇒ 仍有效。
 * @param {object} row
 * @returns {boolean}
 */
export function isTriagePendingEffective(row) {
  if (!isObject(row) || row.triagePending !== true) return false
  const status = isText(row.status) ? row.status : 'pending'
  if (TERMINAL_FOLLOWUP_STATUSES.includes(status)) return false
  if (isText(row.disposition)) return false
  return true
}

/**
 * 早期版本 Ring2 C4：**维护期清理** —— 已终态/已 triage 行的 `triagePending` 残留标记就地清除
 * （只清当前标记，不动 status/disposition/updatedAt/历史字段；幂等）。
 *
 * 调用点：`maintainTopLevelFollowups`（里程碑/工单终态触发的既有维护路径）⇒ 不改 state.json 实体、
 * 不新增迁移脚本；`superagent_followup_update` 写入时也会即时清（见 followup-update.js）。
 *
 * @param {object[]} rows
 * @returns {{rows:object[], cleared:string[]}} cleared=被清理的行 id（便于 trace/测试断言）
 */
export function clearTriagedTriagePending(rows) {
  const cleared = []
  const next = []
  for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) {
    if (row.triagePending !== true || isTriagePendingEffective(row) === true) {
      next.push(row)
      continue
    }
    const copy = { ...row }
    delete copy.triagePending
    if (isText(row.id)) cleared.push(row.id)
    next.push(copy)
  }
  return { rows: next, cleared }
}

/**
 * 顶层 followups 去重（就地替换 state.followups）。
 *
 * 规则：同键多行 ⇒ 保留**最早一条**；若任意一条是 done ⇒ 合并后 status='done'（保留办结事实）；
 * needsUser=true 合并保留；source/chainIds 简单合并。`triagePending` 不被覆盖。
 *
 * @param {object[]} rows state.followups
 * @returns {{rows:object[], deduped:number, removedIds:string[]}}
 */
export function dedupeFollowups(rows) {
  const out = []
  const seen = new Map()
  const removedIds = []
  let deduped = 0
  for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) {
    const key = dedupeKeyOf(row)
    if (key === '' || !seen.has(key)) {
      const copy = { ...row, ...(key === '' ? {} : { dedupeKey: key }) }
      if (key !== '') seen.set(key, copy)
      out.push(copy)
      continue
    }
    const existing = seen.get(key)
    if (existing.status === 'done' || row.status === 'done') existing.status = 'done'
    else if (isText(row.status) && !isText(existing.status)) existing.status = row.status
    if (row.needsUser === true) existing.needsUser = true
    if (row.triagePending === true) existing.triagePending = true
    if (!isText(existing.suggestedBatch) && isText(row.suggestedBatch)) existing.suggestedBatch = row.suggestedBatch
    if (!isText(existing.evidence) && isText(row.evidence)) existing.evidence = row.evidence
    const chainIds = new Set([
      ...(Array.isArray(existing.chainIds) ? existing.chainIds : []),
      ...(isText(existing.chainId) ? [existing.chainId] : []),
      ...(Array.isArray(row.chainIds) ? row.chainIds : []),
      ...(isText(row.chainId) ? [row.chainId] : []),
    ])
    if (chainIds.size > 0) existing.chainIds = [...chainIds]
    if (isText(row.updatedAt)) existing.updatedAt = row.updatedAt
    deduped += 1
    if (isText(row.id)) removedIds.push(row.id)
  }
  return { rows: out, deduped, removedIds }
}

/**
 * stale pending：pending/scheduled 且超过 `staleAfterDays` 天无进展（updatedAt/createdAt）⇒
 * `stale:true, staleAt, needsUser:true`（升级到待你裁定）。已 done / 已 needsUser / 已 triage 完成的不动。
 *
 * @param {object[]} rows
 * @param {{now?:string, staleAfterDays?:number}} [options]
 * @returns {{rows:object[], marked:string[], skipped:number}}
 */
export function markStaleFollowups(rows, options = {}) {
  const nowMs = toMs(options.now) ?? Date.now()
  const nowIso = new Date(nowMs).toISOString()
  const days = Number.isFinite(options.staleAfterDays) && options.staleAfterDays > 0 ? options.staleAfterDays : STALE_AFTER_DAYS
  const marked = []
  let skipped = 0
  const next = []
  for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) {
    const status = isText(row.status) ? row.status : 'pending'
    const lastMs = toMs(row.updatedAt) ?? toMs(row.createdAt)
    // 早期版本 ⑫：`dismissed` 与 done 同属终态（不再 stale 升级为待你裁定）。
    const eligible = status !== 'done' && status !== 'dismissed' && row.needsUser !== true && row.stale !== true && lastMs !== undefined && (nowMs - lastMs) >= days * DAY_MS
    if (!eligible) {
      skipped += 1
      next.push({ ...row })
      continue
    }
    marked.push(isText(row.id) ? row.id : '?')
    next.push({ ...row, stale: true, staleAt: nowIso, staleSince: row.updatedAt ?? row.createdAt ?? null, needsUser: true })
  }
  return { rows: next, marked, skipped }
}

/**
 * done 30 天规则：把 `done` 且 overDays 天前更新的行挑出来归档（调用方从 state.followups 移除并写文件）。
 *
 * @param {object[]} rows
 * @param {{now?:string, doneArchiveAfterDays?:number}} [options]
 * @returns {{keep:object[], archived:object[]}}
 */
export function planDoneArchive(rows, options = {}) {
  const nowMs = toMs(options.now) ?? Date.now()
  const days = Number.isFinite(options.doneArchiveAfterDays) && options.doneArchiveAfterDays > 0
    ? options.doneArchiveAfterDays
    : DONE_ARCHIVE_AFTER_DAYS
  const keep = []
  const archived = []
  for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) {
    const lastMs = toMs(row.updatedAt) ?? toMs(row.createdAt)
    // 早期版本 ⑫：dismissed 同按 30 天规则归档（只移动不删）。
    const eligible = (row.status === 'done' || row.status === 'dismissed') && lastMs !== undefined && (nowMs - lastMs) >= days * DAY_MS
    if (eligible) archived.push({ ...row })
    else keep.push({ ...row })
  }
  return { keep, archived }
}

/**
 * 顶层维护 = 去重 → **triagePending 残留清理**（C4）→ stale 标注 → done 归档计划
 * （就地返回新 rows；不写文件）。
 *
 * 早期版本 Ring2 C4：第二步清理「已终态/已 triage 行仍带 triagePending」的残留（真机 36 行幽灵），
 * 不改既有 F-TIDY triage 口径（真正未 triage 的行标记保留）。
 *
 * @param {object[]} rows
 * @param {{now?:string, staleAfterDays?:number, doneArchiveAfterDays?:number}} [options]
 * @returns {{rows:object[], deduped:number, staleMarked:string[], archived:object[], triagePendingCleared:string[]}}
 */
export function maintainTopLevelFollowups(rows, options = {}) {
  const deduped = dedupeFollowups(rows)
  const triageCleared = clearTriagedTriagePending(deduped.rows)
  const stale = markStaleFollowups(triageCleared.rows, options)
  const archive = planDoneArchive(stale.rows, options)
  return {
    rows: archive.keep,
    deduped: deduped.deduped,
    staleMarked: stale.marked,
    archived: archive.archived,
    triagePendingCleared: triageCleared.cleared,
  }
}

/**
 * 按 suggestedBatch 分组（看板折叠「批次名 · N 条」；纯函数）。
 *
 * 排序：批次名非空优先（字母序），「（未分批次）」最后；组内保持传入顺序。
 *
 * @param {object[]} rows
 * @returns {Array<{batch:string, label:string, count:number, rows:object[]}>}
 */
export function groupFollowupsByBatch(rows) {
  const groups = new Map()
  for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) {
    const batch = isText(row.suggestedBatch) ? row.suggestedBatch.trim() : ''
    if (!groups.has(batch)) groups.set(batch, [])
    groups.get(batch).push(row)
  }
  return [...groups.entries()]
    .sort((a, b) => {
      if (a[0] === '' && b[0] !== '') return 1
      if (b[0] === '' && a[0] !== '') return -1
      return a[0].localeCompare(b[0])
    })
    .map(([batch, list]) => ({ batch, label: batch === '' ? '（未分批次）' : batch, count: list.length, rows: list }))
}

/**
 * 早期版本 / F9-E E3：`finalizeChainFollowups` 已删除（E1 停写过渡口/legacyWrite 回放口一并清退；
 * 存量链内行已由 `tools/migrate-followups-e3.mjs` 归档快照后删除）。
 */

/**
 * 早期版本 / F9-E E3：`archiveFollowupsToFiles` / `archiveFileName` / `FOLLOWUPS_ARCHIVE_DIR` 已删除
 * （E1 起里程碑归档停写；followups 账本已归档快照后删除，⛔ 不再写 `.superagent/archive/followups/`）。
 */
