/**
 * scope-purge.js — 早期环 V
 * **excluded（软删）scope 项 30 天保留期后真删执行体**（纯接线层：计划/变更在 `host/scopes.js`）。
 *
 * 按用户要求。
 *
 * 口径（任务卡 ④ / 规格 `早期证据目录`）：
 *  - 删除单元＝`excluded===true` 且 `droppedAt` 满 `retentionDays`（默认 30；29d 保留、31d 真删）的 item；
 *  - **复用既有 30 天清理扫描路径**＝里程碑整理管道（`index.js#runMilestoneOrganize` →
 *    `panel-organize.js` 步骤 `scope-item-purge`；链终态/批次收口/安装门结算/人工整理触发）——
 *    ⛔ 不新建 timer、⛔ 不新增 settings 键；保留天数沿用 `settings.artifactRetentionDays` 解析值；
 *  - **删除前**写审计：① manifest 快照 → `<workspace>/.superagent/归档/<YYYY-MM-DD>/scope-item-purge-<runId>.json`
 *    （逐条 scopeId/key/title/droppedAt/droppedBy/droppedReason/ageDays；fail-closed：manifest 写失败 ⇒ 不删）；
 *    ② state 内真删（withState；事务内按最新 state 复算候选，幂等）；③ 事件 `scope/item-purged`；
 *  - 幂等、fail-soft、可复跑（候选在事务内重算 ⇒ 重复/并发调用不会重复删）；
 *  - 边界：⛔ 不碰票/链/其它 item；deps 仍被引用的 excluded 项跳过（fail-soft 保护）。
 *
 * 硬约束：零 `@deepseek-ai/*` import；state 读写只经注入的 `readState`/`withState`（⛔ 不手改 state）；
 * 对外入口永不抛（失败返回 `{ok:false, code, message}`）。
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  SCOPE_EVENTS,
  SCOPE_ITEM_PURGE_RETENTION_DAYS,
  applyScopeItemPurge,
  normalizeScopes,
  planScopeItemPurge,
} from './scopes.js'
import { SUPERAGENT_ARCHIVE_DIR } from './workspace-root.js'
// 日期 helper 单源 = host/time.js（⛔ 不新造本地副本；m87-r7 R7-03 静态门禁）。
import { localDateOf } from './time.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/** 运行 id（manifest 文件名去重；时间戳 + 随机后缀）。 */
function runIdOf(now) {
  return `${now.toISOString().replace(/[:.]/g, '').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`
}

/**
 * 写 manifest 快照（删除前；fail-closed：写失败 ⇒ 调用方不执行删除）。
 * @returns {Promise<{ok:true, relPath:string, absolutePath:string, bytes:number} | {ok:false, code:string, message:string}>}
 */
export async function writeScopePurgeManifest(workspace, input = {}) {
  const w = textOf(workspace)
  if (w === '') return { ok: false, code: 'no-workspace', message: '缺少 workspace，无法写归档 manifest' }
  const at = textOf(input.at) || new Date().toISOString()
  const plan = isObject(input.plan) ? input.plan : {}
  const candidates = Array.isArray(plan.candidates) ? plan.candidates : []
  const dateDir = localDateOf(at)
  const relDir = join(SUPERAGENT_ARCHIVE_DIR, dateDir)
  const relPath = join(relDir, `scope-item-purge-${runIdOf(new Date(at))}.json`)
  const absolutePath = join(w, relPath)
  const doc = {
    kind: 'scope-item-purge-manifest',
    at,
    trigger: textOf(input.trigger) || null,
    milestoneKey: textOf(input.milestoneKey) || null,
    retentionDays: Number.isInteger(input.retentionDays) ? input.retentionDays : SCOPE_ITEM_PURGE_RETENTION_DAYS,
    cutoffAt: textOf(plan.cutoffAt) || null,
    counts: { purge: candidates.length, scannedScopes: plan.counts?.scannedScopes ?? 0 },
    items: candidates.slice(0, 500).map((row) => ({
      scopeId: textOf(row.scopeId),
      scopeTitle: textOf(row.scopeTitle),
      key: textOf(row.key),
      title: textOf(row.title),
      droppedAt: textOf(row.droppedAt),
      droppedBy: textOf(row.droppedBy),
      droppedReason: textOf(row.droppedReason),
      ageDays: Number.isFinite(row.ageDays) ? row.ageDays : null,
      retentionDays: Number.isInteger(row.retentionDays) ? row.retentionDays : null,
    })),
    note: 'excluded scope 项 30 天保留期后真删前快照（复用里程碑 30 天清理管道；可复跑，幂等）。',
  }
  try {
    await mkdir(join(w, relDir), { recursive: true })
    const text = JSON.stringify(doc, null, 2)
    await writeFile(absolutePath, text, 'utf8')
    return { ok: true, relPath, absolutePath, bytes: Buffer.byteLength(text, 'utf8') }
  } catch (error) {
    return { ok: false, code: 'manifest-write-failed', message: `写归档 manifest 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 执行 scope 项 30 天真删（dryRun 默认 false 由管道传入；⛔ 本模块不注册任何触发器）。
 *
 * @param {{workspace:string, dryRun?:boolean, retentionDays?:number, trigger?:string, milestoneKey?:string,
 *   now?:Date|string, deps?:{readState?:Function, withState?:Function, appendEvent?:Function, trace?:Function}}} input
 * @returns {Promise<object>} 永不抛；`{ok, dryRun, retentionDays, counts, purged, purgedItems?, manifestPath?, changed, audit}`
 */
export async function runScopeItemPurge(input = {}) {
  const workspace = textOf(input.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace' }
  const dryRun = input.dryRun !== false
  const retentionDays = Number.isInteger(input.retentionDays) && input.retentionDays > 0
    ? input.retentionDays
    : SCOPE_ITEM_PURGE_RETENTION_DAYS
  const trigger = textOf(input.trigger) || 'milestone'
  const milestoneKey = textOf(input.milestoneKey)
  const nowMs = (() => {
    if (input.now instanceof Date) return input.now.getTime()
    if (typeof input.now === 'string' || Number.isFinite(input.now)) {
      const parsed = new Date(input.now).getTime()
      if (Number.isFinite(parsed)) return parsed
    }
    return Date.now()
  })()
  const deps = isObject(input.deps) ? input.deps : {}
  const readStateFn = typeof deps.readState === 'function' ? deps.readState : undefined
  const withStateFn = typeof deps.withState === 'function' ? deps.withState : undefined
  const appendEventFn = typeof deps.appendEvent === 'function' ? deps.appendEvent : undefined
  const traceFn = typeof deps.trace === 'function' ? deps.trace : () => {}
  if (readStateFn === undefined || withStateFn === undefined) {
    return { ok: false, code: 'state-deps-missing', message: '缺少 readState/withState 依赖（scope purge 不裸写 state）' }
  }
  try {
    const state = await readStateFn(workspace)
    const plan = planScopeItemPurge(normalizeScopes(state), { retentionDays, nowMs })
    const base = {
      ok: true,
      dryRun,
      retentionDays,
      trigger,
      milestoneKey: milestoneKey === '' ? null : milestoneKey,
      cutoffAt: plan.cutoffAt,
      counts: { ...plan.counts },
      skipped: plan.skipped.slice(0, 200),
      changed: false,
      purged: 0,
      audit: false,
      manifestPath: null,
    }
    if (dryRun === true) {
      return {
        ...base,
        candidates: plan.candidates.slice(0, 500),
        note: plan.candidates.length === 0
          ? `dryRun：无满 ${retentionDays} 天的 excluded 项（保留期内不删）`
          : `dryRun：${plan.candidates.length} 项 excluded 满 ${retentionDays} 天（未删；apply 时先写 manifest 再真删）`,
      }
    }
    if (plan.candidates.length === 0) return base
    const at = new Date(nowMs).toISOString()
    const manifest = await writeScopePurgeManifest(workspace, { at, plan, retentionDays, trigger, milestoneKey })
    if (manifest.ok !== true) {
      return {
        ...base,
        ok: false,
        code: manifest.code ?? 'manifest-failed',
        message: `${manifest.message ?? 'manifest 写失败'} ⇒ ⛔ 不执行真删（删除前必须留审计 manifest）`,
      }
    }
    // 事务内按**最新 state** 复算候选 ⇒ 幂等/可复跑（并发不会重复删；候选消失 ⇒ 零变更）。
    const applied = await withStateFn(workspace, (liveState) => {
      const livePlan = planScopeItemPurge(normalizeScopes(liveState), { retentionDays, nowMs: Date.now() })
      return applyScopeItemPurge(liveState, livePlan, { at })
    })
    const purgedRows = Array.isArray(applied?.purged) ? applied.purged : []
    if (purgedRows.length > 0 && typeof appendEventFn === 'function') {
      try {
        await appendEventFn(workspace, {
          kind: SCOPE_EVENTS.ITEM_PURGED,
          at,
          trigger,
          ...(milestoneKey === '' ? {} : { milestoneKey }),
          retentionDays,
          purgedCount: purgedRows.length,
          manifestPath: manifest.relPath,
          items: purgedRows.slice(0, 200).map((row) => ({
            scopeId: textOf(row.scopeId),
            key: textOf(row.key),
            title: textOf(row.title),
            droppedAt: textOf(row.droppedAt),
            droppedBy: textOf(row.droppedBy),
            droppedReason: textOf(row.droppedReason),
            ageDays: Number.isFinite(row.ageDays) ? row.ageDays : null,
          })),
          origin: 'milestone-cleanup',
        })
      } catch (error) {
        traceFn(`scope purge event failed: ${String(error)}`)
      }
    }
    return {
      ...base,
      changed: purgedRows.length > 0,
      purged: purgedRows.length,
      purgedItems: purgedRows.slice(0, 200),
      counts: { ...plan.counts, purged: purgedRows.length },
      manifestPath: manifest.relPath,
      manifestBytes: manifest.bytes,
      audit: purgedRows.length > 0,
      note: purgedRows.length === 0
        ? '候选在事务内已消失（并发/重复执行）⇒ 零变更（幂等）'
        : `已真删 ${purgedRows.length} 项 excluded（manifest 快照已落盘；事件 ${SCOPE_EVENTS.ITEM_PURGED}）`,
    }
  } catch (error) {
    return { ok: false, code: 'scope-purge-failed', message: `scope purge 执行失败（fail-soft）：${error instanceof Error ? error.message : String(error)}` }
  }
}
