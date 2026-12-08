// 来源：[AI生成]
/**
 * revert-retention.js — **C7 回退保留面**（链 C-20261204-161 环 7/9）：`artifact-retention.js#RETENTION_SURFACES`
 * 里的 `revert` 面（`engine:'purge-now'` + `minKeep` + `newestProtect` + `protect`）的**计算体**：
 * **blob 引用计数** ＋ **三重上限**（每链 10 环 / 30 天 / 总容量 `revertCapacityMb`）＋ **当前环 KEEP**。
 *
 * 契约来源：
 * - `docs/开批方案-2026-12-04-一环一回退点.md` §10.1「保留与清理口径」＋ §一 C 表 **C7** 行
 *   （用户 2026-12-04 20:0x 定档 N=10 与「总容量搞一个设置，写成可变的」）：
 *   ```
 *   | 每链环数       | 10      | settings 键 | 最近 10 环可退            |
 *   | 时间           | 30 天   | settings 键 | 与既有保留面一致           |
 *   | 每工作区总容量 | 500 MB  | revertCapacityMb（可变） | 超限按最旧先删 |
 *   清理机制：独立保留面（engine:'purge-now' + minKeep + newestProtect + protect）
 *   blob 引用计数必做：多个环可能引用同一份内容（sha 相同只存一份）⇒ 删一环不得删别环仍引用的 pre；引用归零才可删
 *   触发：里程碑（chain-terminal / batch-close / manual），⛔ 无定时器
 *   KEEP：当前环（正在运行的那一环）的 pre/post 永不清理
 *   删前：dryRun 清单 + purge manifest（path/sha256/bytes）+ 审计事件
 *   ⛔ 不删日期目录本身（空目录保留，与既有口径一致）
 *   ```
 * - `_tmp/review-b3/B3-比对与修订清单.md` **H-31**（保留 = 每单元最近 N 环 + 30 天；新建 `revert` 保留面；
 *   **blob 引用计数/标记-清除**：「按所有保留单元的 pre/post 计算引用；删一单元不得删别单元仍引用的 blob」）。
 *
 * 硬边界（本环授权面）：
 * - **唯一允许的新 settings 键 = `revertCapacityMb`**（⛔ 其它键；本模块自带解析 + 范围校验，缺失/非法 ⇒ 默认 500）；
 * - ⛔ **定时器**：本模块零 `setInterval`/`setTimeout`，只由既有里程碑管道调用；
 * - ⛔ **删日期目录本身**：单元目录与 blob 目录只删**条目**（文件/单目录单元），目录结构保留；
 * - ⛔ **改 state 形状**：本模块**零账本访问**（不 import 账本/storage、不写 `state.json`/`events.jsonl`）；
 *   审计行写 `<工作区>/.superagent/revert/journal/journal.jsonl`（与 C5/C6 已有行同文件、同 `kind` 命名空间，
 *   ⛔ 新事件 kind、⛔ 新文件）。
 *
 * 叶子约束：只用 node 内置 ＋ 本仓 leaf（`revert-target.js` / `revert-ring.js`）；本模块**永不抛**。
 */

import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'

import { appendRevertJournalRow } from './revert-ring.js'
import {
  describeRingKey,
  isSafeRingKey,
  listRevertUnitKeys,
  revertLayoutOf,
  revertUnitPathsOf,
} from './revert-target.js'

const asText = (value) => (typeof value === 'string' ? value : '')
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isSha = (value) => /^[0-9a-f]{64}$/.test(asText(value))

/** MB → bytes 的进制（settings 键口径：**二进制 MB**，与 `REVERT_MAX_FILE_BYTES` 同源；界面上写清 500 MB）。 */
export const REVERT_MB_BYTES = 1024 * 1024

/**
 * **每链可退环数上限 N = 10**（用户 2026-12-04 20:0x 定档）。
 * 口径「三重上限同时生效（缺一不可）」⇒ 本值是**代码常量安全上限**：settings 只能把窗口**收紧**、不能放宽
 * （⛔ 拿 settings 当第四个键换 N；⛔ 用户明话改 N 之前不变成配置项）。
 */
export const REVERT_KEEP_RINGS_PER_CHAIN = 10

/** **总容量 settings 键**（唯一允许的新键；用户明话「总容量搞一个设置，写成可变的」）。 */
export const REVERT_CAPACITY_SETTING_KEY = 'revertCapacityMb'
/** 总容量默认值（MB）= 500。 */
export const REVERT_CAPACITY_DEFAULT_MB = 500
/** 总容量允许范围（MB）：1–102400（= 100 GB）。 */
export const REVERT_CAPACITY_MIN_MB = 1
export const REVERT_CAPACITY_MAX_MB = 102400

/** 保留天数（与既有保留面一致：沿用 `artifactRetentionDays` 解析值，⛔ 新键）。 */
export const REVERT_RETENTION_DAYS_SOURCE = 'artifactRetentionDays'

/** 保留面 id（`RETENTION_SURFACES` 里那一行的 `id`/`face`）。 */
export const REVERT_RETENTION_SURFACE_ID = 'revert'
/** 工作区相对根（posix；`.superagent/revert`）。 */
export const REVERT_RETENTION_ROOT_REL = '.superagent/revert'
/** 单元目录名 / blob 目录名（与 `revert-target.js` 布局一致）。 */
export const REVERT_UNITS_DIRNAME = 'units'
export const REVERT_BLOBS_DIRNAME = 'blobs'
/** journal 文件名（审计行本体；⛔ 不动，本模块只追加）。 */
export const REVERT_JOURNAL_NAME = ['journal', 'jsonl'].join('.')
/** 保留面 manifest 目录（`.superagent/revert/retention/`；dryRun 清单 + purge manifest 落这里）。 */
export const REVERT_RETENTION_AUDIT_DIRNAME = 'retention'

/** 审计行 `kind`（与 C5 的 `ring/close` / `ring/close-failed`、C6 的 restore 行同一命名空间；⛔ 事件 kind）。 */
export const REVERT_RETENTION_JOURNAL_KIND = 'revert/retention'

/** 保护原因（写进 dryRun/manifest/journal，便于审计逐条追溯）。 */
export const REVERT_PROTECT_REASONS = Object.freeze({
  /** 当前环（正在运行的那一环）的 pre/post 永不清理。 */
  CURRENT_RING: 'revert-current-ring',
  /** 最近 `REVERT_KEEP_RINGS_PER_CHAIN` 环保护（minKeep）。 */
  NEWEST_RING: 'revert-newest-ring',
  /** 单元未收口（环仍在写/收口失败待重试）⇒ ⛔ 不清理（保护优先）。 */
  UNCLOSED: 'revert-unclosed-unit',
  /** 索引缺失/坏 ⇒ ⛔ 不清理（说不清就保护）。 */
  UNREADABLE: 'revert-unreadable-index',
  /** blob 仍被其它保留单元引用（引用计数 > 0）。 */
  BLOB_REFERENCED: 'revert-blob-referenced',
})

/** 判定结果码（字符串码；⛔ 事件 kind / ⛔ 门禁码）。 */
export const REVERT_RETENTION_CODES = Object.freeze({
  OK: 'revert-retention-ok',
  BAD_INPUT: 'revert-retention/bad-input',
  NO_WORKSPACE: 'revert-retention/no-workspace',
})

// ---------------------------------------------------------------------------
// settings：revertCapacityMb 解析（缺失/非法 ⇒ 默认 500；⛔ 静默当作 0）
// ---------------------------------------------------------------------------

/**
 * 解析 `revertCapacityMb`：整数且 1–102400 ⇒ `{ok:true, mb}`；
 * 缺失/非整数/越界 ⇒ `{ok:false, code:'revert-capacity/invalid', mb:500}`（**回落默认值**，并把原因带回给调用方）。
 *
 * 口径说明：与 `parseArtifactRetentionDays` 的「fail-closed」不同——容量上限**收紧不会误删**（默认值即安全值），
 * 而容量非法时若放大成 Infinity 反而会让面失效；⇒ 回落默认并**如实报 invalid**。
 * @param {unknown} value
 * @returns {{ok:true, mb:number, source:'settings'}|{ok:false, code:string, reason:string, mb:number, source:'default'}}
 */
export function parseRevertCapacityMb(value) {
  if (typeof value === 'number' && Number.isInteger(value)
    && value >= REVERT_CAPACITY_MIN_MB && value <= REVERT_CAPACITY_MAX_MB) {
    return { ok: true, mb: value, source: 'settings' }
  }
  const reason = value === undefined || value === null
    ? `${REVERT_CAPACITY_SETTING_KEY} 未设置 ⇒ 默认 ${REVERT_CAPACITY_DEFAULT_MB}`
    : `${REVERT_CAPACITY_SETTING_KEY} 必须是 ${REVERT_CAPACITY_MIN_MB}–${REVERT_CAPACITY_MAX_MB} 的整数（实际 ${JSON.stringify(value)}）⇒ 回落默认 ${REVERT_CAPACITY_DEFAULT_MB}`
  return { ok: false, code: 'revert-capacity/invalid', reason, mb: REVERT_CAPACITY_DEFAULT_MB, source: 'default' }
}

/** `revertCapacityMb`（MB）→ 字节硬上限。@param {number} mb @returns {number} */
export function revertCapacityBytesOf(mb) {
  const value = Number(mb)
  const safe = Number.isFinite(value) && value > 0 ? Math.min(Math.floor(value), REVERT_CAPACITY_MAX_MB) : REVERT_CAPACITY_DEFAULT_MB
  return safe * REVERT_MB_BYTES
}

// ---------------------------------------------------------------------------
// 只读：列单元 / 读索引 / 算 blob 引用
// ---------------------------------------------------------------------------

/** 一次 `lstat`（失败 ⇒ null）。 */
function statOf(path) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/** 单元目录里的文件大小（`index.json` + `meta.json`；缺 ⇒ 0）。 */
function unitMetaBytesOf(paths) {
  let bytes = 0
  for (const path of [paths.indexPath, paths.metaPath]) {
    const info = statOf(path)
    if (info !== null && info.isFile() === true) bytes += info.size
  }
  return bytes
}

/**
 * 一个单元引用的 blob 集合（**按 pre/post 两侧**取 `blob ?? sha256`；`existed:false` 无 blob）。
 * ⚠ 引用计数口径 = **索引里登记的全部引用**（B3 H-31「按所有保留单元的 pre/post 计算引用」），
 * 不按 blob 文件是否存在过滤 —— 少算引用就会删掉别环仍引用的内容（宁多保留）。
 * @param {object} index
 * @returns {string[]} 去重后的 sha 列表
 */
export function blobRefsOfRevertIndex(index) {
  const out = new Set()
  const entries = isObject(index?.entries) ? index.entries : {}
  for (const row of Object.values(entries)) {
    if (!isObject(row)) continue
    for (const phase of ['pre', 'post']) {
      const side = row[phase]
      if (!isObject(side) || side.existed !== true) continue
      const blob = asText(side.blob).trim().toLowerCase()
      if (isSha(blob)) {
        out.add(blob)
        continue
      }
      const sha = asText(side.sha256).trim().toLowerCase()
      if (isSha(sha)) out.add(sha)
    }
  }
  return [...out].sort()
}

/** 读一个单元索引（不存在/坏 ⇒ `{ok:false}`；永不抛）。 */
function readIndexOf(workspace, ringKey) {
  const paths = revertUnitPathsOf(workspace, ringKey)
  if (paths.ok !== true) return { ok: false, code: 'revert-retention/bad-unit', message: asText(paths.message) }
  let raw
  try {
    raw = readFileSync(paths.indexPath, 'utf8')
  } catch {
    return { ok: false, code: 'revert-retention/missing-index', message: `缺 index.json：${paths.indexPath}` }
  }
  try {
    const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
    if (!isObject(parsed)) return { ok: false, code: 'revert-retention/bad-index', message: 'index.json 不是对象' }
    return { ok: true, index: parsed, path: paths.indexPath }
  } catch (error) {
    return { ok: false, code: 'revert-retention/bad-index', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 单元时间（判龄单源）：优先收口时间 `closedAt`，其次 `startedAt`；都不可解析 ⇒ 文件 mtime。
 * （未收口单元由保护规则挡在清理面之外，这里的 mtime 只用于排序/展示。）
 */
function unitTimeMsOf(index, paths) {
  for (const key of ['closedAt', 'startedAt']) {
    const ms = Date.parse(asText(index?.[key]))
    if (Number.isFinite(ms)) return ms
  }
  for (const path of [paths.indexPath, paths.metaPath]) {
    const info = statOf(path)
    if (info !== null) return info.mtimeMs
  }
  return Number.NaN
}

/**
 * **列回退单元**（只读）：每个单元一棵记录树，供清理判定使用。
 *
 * `state`（当前环判定输入）口径：
 * - `openRingKeys`：显式列出的「正在运行的那一环」单元键（由调用方从账本/调用上下文给出）；
 * - `currentChainIds`：正在运行的链 id ⇒ 该链 `captureLock` 新鲜 / 未收口的单元也算**当前环**。
 * ⚠ 账本零改动的另一面：本模块**不读 state.json**；当前环由调用方（里程碑管道）显式传入，
 * 缺省退化为「未收口 + `captureLock` 新鲜」这条结构性判据（看不到账本也**不会误删在跑的环**）。
 *
 * @param {{workspace:string, now?:number}} input
 * @returns {Array<object>}
 */
export function listRevertUnitsOf(input = {}) {
  const workspace = asText(input.workspace).trim()
  if (workspace === '') return []
  const out = []
  for (const ringKey of listRevertUnitKeys(workspace)) {
    const paths = revertUnitPathsOf(workspace, ringKey)
    if (paths.ok !== true) continue
    const read = readIndexOf(workspace, ringKey)
    const described = describeRingKey(ringKey)
    const base = {
      ringKey,
      unitDir: paths.dir,
      chainId: described === null ? null : described.chainId,
      ring: described === null ? null : described.ring,
      ticketId: described === null ? null : described.ticketId,
      bytes: unitMetaBytesOf(paths),
      refs: [],
      status: null,
      closedAt: null,
      captureLockFresh: false,
    }
    if (read.ok !== true) {
      out.push({ ...base, readable: false, index: null, timeMs: unitTimeMsOf(null, paths), readCode: read.code, readMessage: read.message })
      continue
    }
    const index = read.index
    const lock = isObject(index.captureLock) ? index.captureLock : null
    const expiresAt = Number(lock?.expiresAt)
    const now = Number.isFinite(Number(input.now)) ? Number(input.now) : Date.now()
    out.push({
      ...base,
      readable: true,
      index,
      status: asText(index.status) || 'open',
      closedAt: asText(index.closedAt) || null,
      captureLockFresh: lock !== null && Number.isFinite(expiresAt) && expiresAt > now,
      refs: blobRefsOfRevertIndex(index),
      timeMs: unitTimeMsOf(index, paths),
    })
  }
  return out
}

/** blob 目录里的文件清单（`name → bytes`；目录缺失 ⇒ 空；只认 64 位 hex 文件名）。 */
export function listRevertBlobsOf(workspace) {
  const layout = revertLayoutOf(workspace)
  if (layout === null) return []
  let entries
  try {
    entries = readdirSync(layout.blobsDir, { withFileTypes: true })
  } catch {
    return []
  }
  const out = []
  for (const entry of entries) {
    if (entry.isFile() !== true) continue
    if (!isSha(entry.name)) continue
    const info = statOf(join(layout.blobsDir, entry.name))
    out.push({ name: entry.name, bytes: info !== null ? info.size : 0, path: join(layout.blobsDir, entry.name) })
  }
  out.sort((left, right) => left.name.localeCompare(right.name))
  return out
}

/**
 * 引用计数表（`sha → Set(unitRingKey)`）。**全量**按所有保留单元的 pre/post 计算（B3 H-31）。
 * @param {Array<object>} units `listRevertUnitsOf` 结果
 * @returns {Map<string, Set<string>>}
 */
export function blobRefCountOf(units) {
  const map = new Map()
  for (const unit of Array.isArray(units) ? units : []) {
    if (!isObject(unit) || unit.readable !== true) continue
    for (const sha of unit.refs) {
      if (!map.has(sha)) map.set(sha, new Set())
      map.get(sha).add(unit.ringKey)
    }
  }
  return map
}

// ---------------------------------------------------------------------------
// 保护判定（三重上限 + KEEP）
// ---------------------------------------------------------------------------

/**
 * 当前环 KEEP 判定（**纯结构判定**，⛔ IO）。
 *
 * 命中任一条 ⇒ 该单元是「正在运行的那一环」⇒ pre/post **永不清理**：
 * 1. 显式点名：`ringKey ∈ openRingKeys`；
 * 2. 未收口（`status === 'open'`）**且**环写者锁新鲜（`captureLock.expiresAt > now`）——「正在写」；
 * 3. 归属在跑链（`chainId ∈ currentChainIds`）**且**未收口。
 * @param {object} unit
 * @param {{now?:number, openRingKeys?:Iterable<string>, currentChainIds?:Iterable<string>}} [state]
 * @returns {boolean}
 */
export function isCurrentRevertRing(unit, state = {}) {
  if (!isObject(unit)) return false
  const s = isObject(state) ? state : {}
  const openKeys = s.openRingKeys instanceof Set ? s.openRingKeys : new Set(Array.isArray(s.openRingKeys) ? s.openRingKeys : [])
  if (openKeys.has(unit.ringKey)) return true
  const unclosed = asText(unit.status) !== 'closed' && asText(unit.status) !== 'closed-no-post'
  if (unclosed !== true) return false
  if (unit.captureLockFresh === true) return true
  const running = s.currentChainIds instanceof Set ? s.currentChainIds : new Set(Array.isArray(s.currentChainIds) ? s.currentChainIds : [])
  return unit.chainId !== null && running.has(unit.chainId)
}

/** 每链已收口环的新旧次序（每组**降序**=新 → 旧；同时间按环号降序）。 */
function groupsByChainOf(units) {
  const groups = new Map()
  for (const unit of units) {
    if (!isObject(unit) || unit.readable !== true) continue
    if (asText(unit.status) !== 'closed' && asText(unit.status) !== 'closed-no-post') continue
    const key = unit.chainId === null ? `ticket:${unit.ringKey}` : `chain:${unit.chainId}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(unit)
  }
  for (const rows of groups.values()) {
    rows.sort((left, right) => {
      const diff = (Number.isFinite(right.timeMs) ? right.timeMs : 0) - (Number.isFinite(left.timeMs) ? left.timeMs : 0)
      if (diff !== 0) return diff
      return (Number(right.ring) || 0) - (Number(left.ring) || 0)
    })
  }
  return groups
}

/**
 * **三重上限判定**（纯函数，⛔ IO —— 便于单测与判别力）：返回「哪些单元该留、哪些可列为候选、为什么」。
 *
 * 依序生效（任一命中 ⇒ 保留）：
 * 1. **KEEP 当前环**（`isCurrentRevertRing`）：pre/post 永不清理；
 * 2. **每链最近 `minKeep` 环**（`newestProtect === 0` 时 minKeep 即「最近 N 环」地板）：每链留最新 N 个已收口单元；
 * 3. **`newestProtect` 份最新**（跨链全局，按时间取最新 K 个）；
 * 4. **30 天**：时间 ≥ cutoff ⇒ 未到期，保留；
 * 5. **总容量 `revertCapacityMb`**：在「其余（到期且超 N）」里按**最旧先删**，累计释放字节至 ≤ 上限 ⇒ 更旧的删、更新的留。
 *    容量统计 = 单元元数据字节 + 该单元**独占**引用的 blob 字节（共享 blob 只在引用归零时才释放）。
 *
 * 删后仍会做**引用计数**复核：候选里被其它**保留**单元引用的 blob 一律不删（见 `planRevertPurgeOf`）。
 *
 * @param {{units:Array<object>, blobs:Array<object>, cutoffMs:number, minKeep?:number, newestProtect?:number,
 *          capacityBytes:number, now?:number, openRingKeys?:Iterable<string>, currentChainIds?:Iterable<string>}} input
 * @returns {{protectedUnits:Array<{ringKey:string, reason:string}>, candidates:Array<object>,
 *            keptByRules:object, capacityBytes:number}}
 */
export function planRevertRetentionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const units = Array.isArray(i.units) ? i.units.filter((unit) => isObject(unit)) : []
  const blobs = Array.isArray(i.blobs) ? i.blobs.filter((blob) => isObject(blob)) : []
  const cutoffMs = Number.isFinite(Number(i.cutoffMs)) ? Number(i.cutoffMs) : 0
  // `minKeep` 显式给出（含 0，测试判据力用）⇒ 用它；缺省 ⇒ 每链 10 环。
  const minKeep = Number.isInteger(i.minKeep) && i.minKeep >= 0 ? i.minKeep : REVERT_KEEP_RINGS_PER_CHAIN
  const newestProtect = Number.isInteger(i.newestProtect) && i.newestProtect >= 0 ? i.newestProtect : 0
  const capacityBytes = Number.isFinite(Number(i.capacityBytes)) && Number(i.capacityBytes) > 0
    ? Number(i.capacityBytes)
    : revertCapacityBytesOf(REVERT_CAPACITY_DEFAULT_MB)
  const now = Number.isFinite(Number(i.now)) ? Number(i.now) : Date.now()
  const state = { now, openRingKeys: i.openRingKeys, currentChainIds: i.currentChainIds }

  const protectedUnits = []
  const keep = new Set()
  const protect = (unit, reason) => {
    if (!isObject(unit) || keep.has(unit.ringKey)) return
    keep.add(unit.ringKey)
    protectedUnits.push({ ringKey: unit.ringKey, reason })
  }

  // ① 不可读索引 / 未收口 ⇒ 说不清就保护（⛔ 拿坏索引当删除依据）。
  for (const unit of units) {
    if (unit.readable !== true) protect(unit, REVERT_PROTECT_REASONS.UNREADABLE)
    else if (asText(unit.status) !== 'closed' && asText(unit.status) !== 'closed-no-post') protect(unit, REVERT_PROTECT_REASONS.UNCLOSED)
  }
  // ② KEEP：当前环（正在运行的那一环）的 pre/post 永不清理。
  for (const unit of units) {
    if (unit.readable === true && isCurrentRevertRing(unit, state)) protect(unit, REVERT_PROTECT_REASONS.CURRENT_RING)
  }
  // ③ 每链最近 minKeep 环。
  const groups = groupsByChainOf(units)
  let keptByNewest = 0
  for (const rows of groups.values()) {
    for (let index = 0; index < rows.length && index < minKeep; index += 1) {
      if (keep.has(rows[index].ringKey)) continue
      protect(rows[index], REVERT_PROTECT_REASONS.NEWEST_RING)
      keptByNewest += 1
    }
  }
  // ④ newestProtect 份最新（跨链全局）。
  let keptByNewestProtect = 0
  if (newestProtect > 0) {
    const closed = units
      .filter((unit) => unit.readable === true && (asText(unit.status) === 'closed' || asText(unit.status) === 'closed-no-post'))
      .slice()
      .sort((left, right) => (Number.isFinite(right.timeMs) ? right.timeMs : 0) - (Number.isFinite(left.timeMs) ? left.timeMs : 0))
    for (const unit of closed.slice(0, newestProtect)) {
      if (keep.has(unit.ringKey)) continue
      protect(unit, REVERT_PROTECT_REASONS.NEWEST_RING)
      keptByNewestProtect += 1
    }
  }

  // ⑤ 到期判定（30 天）：时间 ≥ cutoff ⇒ 未到期 ⇒ 保留。
  const refCount = blobRefCountOf(units)
  const blobBytes = new Map(blobs.map((blob) => [blob.name, Number(blob.bytes) || 0]))
  const rest = []
  for (const unit of units) {
    if (keep.has(unit.ringKey) || unit.readable !== true) continue
    const timeMs = Number.isFinite(unit.timeMs) ? unit.timeMs : 0
    if (timeMs >= cutoffMs) continue
    rest.push(unit)
  }
  // 最旧先删：被 KEEP/未到期/未收口的单元**仍占容量** ⇒ 它们的字节不计入「可释放」，但**计入已占用**；
  // 剩给「超 N 且已到期」的可删单元的容量 = 上限 − 其余占用（≤0 ⇒ 全部进候选）。
  const oldestFirst = rest.slice().sort((left, right) => (Number.isFinite(left.timeMs) ? left.timeMs : 0) - (Number.isFinite(right.timeMs) ? right.timeMs : 0))
  const releasableBytesOf = (unit) => {
    let bytes = Number(unit.bytes) || 0
    for (const sha of Array.isArray(unit.refs) ? unit.refs : []) {
      if ((refCount.get(sha)?.size ?? 0) <= 1) bytes += blobBytes.get(sha) ?? 0
    }
    return bytes
  }
  // ① 不可删但**占容量**的单元（KEEP / 未到期 / 未收口）⇒ 占用 = 它们的可释放字节。
  let retainedBytes = 0
  for (const unit of units) {
    if (unit.readable !== true) continue
    if (keep.has(unit.ringKey)) {
      retainedBytes += releasableBytesOf(unit)
      continue
    }
    const timeMs = Number.isFinite(unit.timeMs) ? unit.timeMs : 0
    if (timeMs >= cutoffMs) retainedBytes += releasableBytesOf(unit)
  }
  // ② 可删队列（已到期 + 超 N）从**最新**往**最旧**累加：**累计 > 容量上限**的那一刻起，
  //    该单元与**更旧**的全部进入候选（最旧先删）。
  // ⚠ 若「全部保留」也不超限 ⇒ 零候选（容量规则不触发，删除零个 = 面失效的风险归零）。
  const newestFirst = oldestFirst.slice().reverse()
  let capacityFrom = newestFirst.length
  for (let index = 0; index < newestFirst.length; index += 1) {
    retainedBytes += releasableBytesOf(newestFirst[index])
    if (retainedBytes > capacityBytes) {
      capacityFrom = index
      break
    }
  }
  const candidates = []
  for (let index = 0; index < oldestFirst.length; index += 1) {
    const unit = oldestFirst[index]
    // newestFirst 中的位置（从新到旧的序号）；序号 ≥ capacityFrom ⇒ 容量超限 ⇒ 候选。
    const order = newestFirst.indexOf(unit)
    if (order >= capacityFrom) {
      candidates.push({ ...unit, purgeReason: 'capacity' })
      continue
    }
    // 容量未超限，但「到期 + 超 N」本身**不构成**删除依据（口径：保留期 = 30 天/容量/环数三重上限「同时生效」；
    // 环数只保护最近 N 环、不删其它）⇒ 不进候选。
  }
  // ③ 兜底：容量超限时，即使超限由「不可删的占用」造成（KEEP/未到期很大），也要把可删的旧单元**按最旧先删**
  //    直到估算总量不再超限 —— ⛔ 让「容量上限」在名存实亡。
  if (capacityFrom === newestFirst.length && retainedBytes > capacityBytes && oldestFirst.length > 0) {
    let probe = retainedBytes
    const extra = []
    for (let index = newestFirst.length - 1; index >= 0; index -= 1) {
      if (probe <= capacityBytes) break
      probe -= releasableBytesOf(newestFirst[index])
      extra.push(newestFirst[index])
    }
    for (const unit of extra) {
      if (candidates.some((row) => row.ringKey === unit.ringKey)) continue
      candidates.push({ ...unit, purgeReason: 'capacity' })
    }
  }
  return {
    protectedUnits,
    candidates,
    keptByRules: { currentRing: protectedUnits.filter((row) => row.reason === REVERT_PROTECT_REASONS.CURRENT_RING).length, newestRing: keptByNewest + keptByNewestProtect },
    capacityBytes,
  }
}

// ---------------------------------------------------------------------------
// 计划（dryRun）+ 执行（apply）
// ---------------------------------------------------------------------------

/** 工作区相对 posix 路径（仅用于清单展示；失败 ⇒ 原路径）。 */
function relOf(workspace, abs) {
  try {
    return resolve(abs).slice(resolve(workspace).length + 1).replace(/\\/g, '/')
  } catch {
    return asText(abs)
  }
}

/** manifest 文件名（`<revert>/retention/<kind>-<runId>.json`）。 */
export function revertRetentionManifestPathOf(workspace, runId, kind = 'purge-manifest') {
  const layout = revertLayoutOf(workspace)
  if (layout === null) return ''
  return join(layout.root, REVERT_RETENTION_AUDIT_DIRNAME, `${kind}-${asText(runId)}.json`)
}

/**
 * 只读计划（dryRun 清单）：单元候选 + blob 候选（引用归零才进）+ 保护清单 + 引用计数表 + 容量读数。
 *
 * @param {{workspace:string, now?:Date|number|string, retentionDays?:number, capacityMb?:number,
 *          units?:Array<object>, blobs?:Array<object>, openRingKeys?:string[], currentChainIds?:string[]}} input
 * @returns {object}
 */
export function planRevertPurgeOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = asText(i.workspace).trim()
  const parsedCapacity = parseRevertCapacityMb(i.capacityMb)
  const capacityBytes = revertCapacityBytesOf(parsedCapacity.mb)
  const days = Number.isInteger(i.retentionDays) && i.retentionDays > 0 ? i.retentionDays : 30
  const nowMs = (() => {
    if (typeof i.now === 'number' && Number.isFinite(i.now)) return i.now
    const parsed = i.now instanceof Date ? i.now.getTime() : Date.parse(asText(i.now))
    return Number.isFinite(parsed) ? parsed : Date.now()
  })()
  const cutoffMs = nowMs - days * 24 * 60 * 60 * 1000
  const base = {
    ok: workspace !== '',
    code: workspace === '' ? REVERT_RETENTION_CODES.NO_WORKSPACE : REVERT_RETENTION_CODES.OK,
    workspace,
    now: new Date(nowMs).toISOString(),
    retentionDays: days,
    cutoff: { cutoffMs, cutoffDate: new Date(cutoffMs).toISOString().slice(0, 10) },
    capacity: { key: REVERT_CAPACITY_SETTING_KEY, mb: parsedCapacity.mb, bytes: capacityBytes, source: parsedCapacity.source, ...(parsedCapacity.ok === false ? { invalid: true, reason: parsedCapacity.reason } : {}) },
    minKeep: Number.isInteger(i.minKeep) && i.minKeep >= 0 ? i.minKeep : REVERT_KEEP_RINGS_PER_CHAIN,
    unitCandidates: [],
    blobCandidates: [],
    candidates: [],
    protectedUnits: [],
    blobRefs: [],
    counts: { units: 0, unitCandidates: 0, blobs: 0, blobCandidates: 0, protectedUnits: 0, blobBytes: 0, candidateBytes: 0, candidateUnitBytes: 0 },
  }
  if (workspace === '') return base
  const units = Array.isArray(i.units) ? i.units : listRevertUnitsOf({ workspace, now: nowMs })
  const blobs = Array.isArray(i.blobs) ? i.blobs : listRevertBlobsOf(workspace)
  // 面登记表 `minKeep` 为单源；显式传入（含 0，测试判据力用）⇒ 用它。
  const minKeep = Number.isInteger(i.minKeep) && i.minKeep >= 0 ? i.minKeep : REVERT_KEEP_RINGS_PER_CHAIN
  const planned = planRevertRetentionOf({
    units,
    blobs,
    cutoffMs,
    minKeep,
    newestProtect: 0,
    capacityBytes,
    now: nowMs,
    openRingKeys: i.openRingKeys,
    currentChainIds: i.currentChainIds,
  })
  const refCount = blobRefCountOf(units)
  const blobBytes = new Map(blobs.map((blob) => [blob.name, Number(blob.bytes) || 0]))
  const candidateKeys = new Set(planned.candidates.map((unit) => unit.ringKey))
  // 删单元后**仍存活**的引用（来自保留单元）⇒ 那些 blob ⛔ 不删（引用计数核心）。
  const survivingRefs = new Set()
  for (const unit of units) {
    if (unit.readable !== true) continue
    if (candidateKeys.has(unit.ringKey)) continue
    for (const sha of unit.refs) survivingRefs.add(sha)
  }
  const unitCandidates = planned.candidates.map((unit) => ({
    ringKey: unit.ringKey,
    relPath: relOf(workspace, unit.unitDir),
    absPath: unit.unitDir,
    kind: 'dir',
    chainId: unit.chainId,
    ring: unit.ring,
    status: unit.status,
    closedAt: unit.closedAt,
    timeMs: Number.isFinite(unit.timeMs) ? unit.timeMs : null,
    bytes: Number(unit.bytes) || 0,
    refs: unit.refs,
    purgeReason: asText(unit.purgeReason) || 'capacity',
  }))
  const blobCandidates = []
  // ⚠ **当前环 KEEP / 被保留单元仍引用的 blob ⛔ 不删**（与计划阶段同口径；`survivingRefs` 已覆盖
  //   「不在候选里的单元」——含 KEEP、未收口、未到期的单元，因为它们在 candidateKeys 之外）。
  for (const blob of blobs) {
    const holders = refCount.get(blob.name) ?? new Set()
    const keptHolders = [...holders].filter((ringKey) => !candidateKeys.has(ringKey))
    if (holders.size === 0 || keptHolders.length > 0 || survivingRefs.has(blob.name)) continue
    blobCandidates.push({
      sha256: blob.name,
      relPath: relOf(workspace, blob.path),
      absPath: blob.path,
      kind: 'file',
      bytes: Number(blob.bytes) || 0,
      refsTotal: holders.size,
      referencedBy: [...holders].sort(),
    })
  }
  const candidateUnitBytes = unitCandidates.reduce((sum, row) => sum + row.bytes, 0)
  const candidateBlobBytes = blobCandidates.reduce((sum, row) => sum + row.bytes, 0)
  return {
    ...base,
    unitCandidates,
    blobCandidates,
    // 统一候选清单（与既有保留面同形状：relPath/absPath/kind/bytes/…）⇒ 上层可直接并入 purge 循环。
    candidates: [...unitCandidates, ...blobCandidates.map((row) => ({ ...row, purgeReason: 'blob-unreferenced' }))],
    protectedUnits: planned.protectedUnits,
    blobRefs: [...refCount.entries()]
      .map(([sha256, holders]) => ({ sha256, bytes: blobBytes.get(sha256) ?? 0, refs: holders.size, units: [...holders].sort(), deletable: !survivingRefs.has(sha256) && [...holders].every((ringKey) => candidateKeys.has(ringKey)) }))
      .sort((left, right) => left.sha256.localeCompare(right.sha256)),
    counts: {
      units: units.length,
      unitCandidates: unitCandidates.length,
      blobs: blobs.length,
      blobCandidates: blobCandidates.length,
      protectedUnits: planned.protectedUnits.length,
      blobBytes: [...blobBytes.values()].reduce((sum, value) => sum + value, 0),
      candidateBytes: candidateUnitBytes + candidateBlobBytes,
      candidateUnitBytes,
    },
  }
}

/** 小写 hex 摘要（清单自校验用；纯内置）。 */
function sha256OfText(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 删一个条目（文件/目录；⛔ 不递归到单元根之外 —— 路径白名单在调用方）。 */
function removeEntryOf(absPath) {
  try {
    rmSync(absPath, { recursive: true, force: true })
    return { ok: true }
  } catch (error) {
    return { ok: false, code: 'revert-retention/delete-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * **执行清理**（apply）：删前先落 dryRun 清单 + purge manifest（path/sha256/bytes），再删单元、再删引用归零的 blob，
 * 最后追加一条审计行到 `<revert>/journal/journal.jsonl`。
 *
 * 硬约束：
 * - 单元/ blob 目标必须落在 `<revert>/units/<安全 ringKey>/` 与 `<revert>/blobs/<64hex>` 内（⛔ 越界、⛔ 删目录本身）；
 * - ⛔ 删日期目录：`units/`、`blobs/` 两个容器目录**永不**在候选里（只删条目）；
 * - **空目录保留**：删完后 `units/`、`blobs/`、`retention/` 即便为空也**不删**；
 * - `dryRun !== false` ⇒ **零写入零删除**（只返回计划）；
 * - 永不抛（失败逐条记录在 `failures`）。
 *
 * @param {{workspace:string, dryRun?:boolean, now?:Date|number|string, retentionDays?:number, capacityMb?:number,
 *          trigger?:string, milestoneKey?:string, runId?:string, openRingKeys?:string[], currentChainIds?:string[],
 *          units?:Array<object>, blobs?:Array<object>}} input
 * @returns {object}
 */
export function runRevertRetention(input = {}) {
  const i = isObject(input) ? input : {}
  const dryRun = i.dryRun !== false
  const plan = planRevertPurgeOf({
    workspace: i.workspace,
    now: i.now,
    retentionDays: i.retentionDays,
    capacityMb: i.capacityMb,
    minKeep: i.minKeep,
    openRingKeys: i.openRingKeys,
    currentChainIds: i.currentChainIds,
    units: i.units,
    blobs: i.blobs,
  })
  const workspace = asText(i.workspace).trim()
  const stamp = `${plan.now.replace(/[:.]/g, '').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`
  const runId = asText(i.runId).trim() === '' ? `revert-${stamp}` : asText(i.runId).trim()
  const result = {
    ...plan,
    dryRun,
    runId,
    trigger: asText(i.trigger) || 'manual',
    milestoneKey: asText(i.milestoneKey) || null,
    dryRunPath: null,
    purgeManifestPath: null,
    audit: false,
    deletedUnits: [],
    deletedBlobs: [],
    failures: [],
    ids: [],
    skipped: dryRun === true ? 'dry-run' : null,
  }
  if (workspace === '' || dryRun === true) return result
  if (plan.unitCandidates.length === 0 && plan.blobCandidates.length === 0) {
    // 无候选 ⇒ 不落清单、不写审计行（幂等：与既有保留面一致）。
    result.idempotent = true
    return result
  }
  const layout = revertLayoutOf(workspace)
  if (layout === null) return result
  const unitsRoot = resolve(layout.unitsDir)
  const blobsRoot = resolve(layout.blobsDir)
  const auditRoot = join(layout.root, REVERT_RETENTION_AUDIT_DIRNAME)
  const manifestBody = {
    schemaVersion: 1,
    writer: 'revert-retention',
    kind: 'revert-retention',
    runId,
    at: plan.now,
    trigger: result.trigger,
    milestoneKey: result.milestoneKey,
    retentionDays: plan.retentionDays,
    cutoff: plan.cutoff,
    capacity: plan.capacity,
    minKeep: plan.minKeep,
    unitCandidates: plan.unitCandidates.map((row) => ({ ringKey: row.ringKey, relPath: row.relPath, bytes: row.bytes, timeMs: row.timeMs, purgeReason: row.purgeReason, refs: row.refs })),
    blobCandidates: plan.blobCandidates.map((row) => ({ sha256: row.sha256, relPath: row.relPath, bytes: row.bytes, refsTotal: row.refsTotal })),
    protectedUnits: plan.protectedUnits,
  }
  // ① 删前 dryRun 清单落盘。
  try {
    mkdirSync(auditRoot, { recursive: true })
    const dryRunPath = revertRetentionManifestPathOf(workspace, runId, 'dry-run')
    writeFileSync(dryRunPath, `${JSON.stringify({ ...manifestBody, stage: 'pre-delete' }, null, 2)}\n`, 'utf8')
    result.dryRunPath = relOf(workspace, dryRunPath)
  } catch (error) {
    result.failures.push({ code: 'revert-retention/manifest-failed', message: error instanceof Error ? error.message : String(error) })
  }
  // ② 删单元（⛔ 只删 units/<ringKey> 本身；容器目录 units/ 永不在候选里）。
  for (const row of plan.unitCandidates) {
    const target = resolve(row.absPath)
    if (!target.startsWith(`${unitsRoot}${sep}`)) {
      result.failures.push({ path: row.relPath, code: 'revert-retention/out-of-root' })
      continue
    }
    if (!isSafeRingKey(row.ringKey)) {
      result.failures.push({ path: row.relPath, code: 'revert-retention/unsafe-key' })
      continue
    }
    const removed = removeEntryOf(target)
    if (removed.ok !== true) {
      result.failures.push({ path: row.relPath, code: removed.code ?? 'revert-retention/delete-failed', message: removed.message ?? '' })
      continue
    }
    result.deletedUnits.push({ relPath: row.relPath, ringKey: row.ringKey, bytes: row.bytes, sha256: sha256OfText(JSON.stringify(row)), purgeReason: row.purgeReason })
  }
  // ③ 删引用归零的 blob（content-addressed；删前再核一次现盘仍在）。
  for (const row of plan.blobCandidates) {
    const target = resolve(row.absPath)
    if (!target.startsWith(`${blobsRoot}${sep}`) || !isSha(row.sha256)) {
      result.failures.push({ path: row.relPath, code: 'revert-retention/out-of-root' })
      continue
    }
    if (existsSync(target) !== true) continue
    const removed = removeEntryOf(target)
    if (removed.ok !== true) {
      result.failures.push({ path: row.relPath, code: removed.code ?? 'revert-retention/delete-failed', message: removed.message ?? '' })
      continue
    }
    result.deletedBlobs.push({ relPath: row.relPath, sha256: row.sha256, bytes: row.bytes, refsTotal: row.refsTotal })
  }
  // ④ purge manifest（path/sha256/bytes）落盘。
  try {
    const purgeManifestPath = revertRetentionManifestPathOf(workspace, runId, 'purge-manifest')
    writeFileSync(purgeManifestPath, `${JSON.stringify({
      ...manifestBody,
      stage: 'post-delete',
      deletedUnits: result.deletedUnits,
      deletedBlobs: result.deletedBlobs,
      failures: result.failures,
    }, null, 2)}\n`, 'utf8')
    result.purgeManifestPath = relOf(workspace, purgeManifestPath)
  } catch (error) {
    result.failures.push({ code: 'revert-retention/manifest-failed', message: error instanceof Error ? error.message : String(error) })
  }
  // ⑤ 审计行（同文件、同 kind 命名空间；⛔ 事件账本）。
  result.audit = appendRevertJournalRow(workspace, {
    at: plan.now,
    kind: REVERT_RETENTION_JOURNAL_KIND,
    stage: 'purge',
    runId,
    trigger: result.trigger,
    milestoneKey: result.milestoneKey,
    retentionDays: plan.retentionDays,
    capacityMb: plan.capacity.mb,
    capacityBytes: plan.capacity.bytes,
    minKeep: plan.minKeep,
    unitsDeleted: result.deletedUnits.length,
    blobsDeleted: result.deletedBlobs.length,
    unitsProtected: plan.protectedUnits.length,
    bytesDeleted: result.deletedUnits.reduce((sum, row) => sum + (Number(row.bytes) || 0), 0) + result.deletedBlobs.reduce((sum, row) => sum + (Number(row.bytes) || 0), 0),
    dryRunPath: result.dryRunPath,
    purgeManifestPath: result.purgeManifestPath,
    failures: result.failures.length,
  })
  return result
}
