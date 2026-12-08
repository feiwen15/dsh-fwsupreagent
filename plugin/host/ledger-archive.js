/**
 * ledger-archive.js — 早期版本 / 0.6.36 环3
 *
 * 账本全量归档 R1（只移不删 + manifest + README + dryRun 默认 + 幂等 + fail-soft）。
 *
 * 归档根：`<workspace>/.superagent/归档/<YYYY-MM-DD>/`（中文目录；本地日期）。
 * 与既有目录的关系（README 里也写明）：
 *  - `<workspace>/.superagent/archive/<date>/`（英文、agents-cleanup 早期版本既有会话/工单归档，**本模块不改不搬**）；
 *  - `<workspace>/<settings.archiveDir>/归档/<date>/`（早期版本 F2 存档旧版本归档；scope=`archives` 只把其中**更旧的版本**
 * 继续下沉到本模块归档根，**保留最新版本在原位**，不删不改写）。
 *
 * scope：
 *  - `ledger`：终态链/票（done/stopped + 终态等价 needs_you）超期摘除；followups done/dismissed 超期；
 *    escalations acked/cleared 超期；watchdog.dismissed 超期；state.managers 已归档行；
 *    selfCheck / 压缩记录 / leadBrief（promptLayersMilestone）旧快照；compressionDelegations 超期行；
 *  - `events`：`events.jsonl` 按日期切分，保留最近 N 天/N 行，其余移入归档（原文件重写为保留行）；
 *  - `archives`：存档旧版本目录（`<archiveDir>/归档/`）同名多版本中**保留最新**，更旧的移入本模块归档根
 *    （A1：目标子目录取实际 archiveDir 末段；默认存档目录 ⇒ `archive-docs/`，⛔ 不再嵌套 `.superagent`）；
 *  - `evidence`：`.superagent/tmp/`（迁移前 `_tmp/`）超期证据目录（安全白名单；⛔ 不碰 `dist` / `m0` / `dsh-*` 等探测/测试目录）；
 *  - `all`：按 ledger → events → archives → evidence 顺序执行。
 *
 * 铁律：
 *  1) **只移不删**（move/rename；跨卷 fallback=copy+unlink，内容不丢）；同名冲突加后缀，绝不覆盖；
 *  2) **写入路径只走 withState**（state 摘除/落指针都经 deps.withState；本模块绝不直接写 state.json）；
 *  3) 顺序：先算清单（dryRun 默认 true，零写入）→ 先落归档文件（可恢复线索）→ 再 withState 摘除并落
 *     `state.archiveFiles.__ledger__` 指针（runs 上限 20）；withState 失败 ⇒ 归档文件保留、state 不动、如实报失败；
 *  4) **幂等**：重复 apply 不重复搬（第二次 moved=0；归档文件名/内容确定性 + 指针去重）；
 *  5) **fail-soft**：单个 scope/单文件失败不破坏账本，失败记入结果与 manifest `failures`，不假成功；
 *  6) 审计事件 `archive/run`（apply 时 append；dryRun 只返回清单）。
 *
 * 早期版本 R5：
 *  - **恢复/撤销入口（manifest 回注）**：`planLedgerRestore`（只读规划；校验 manifest 完整性
 *    path/sha256/bytes/movedFrom + 逐行 可回注/已存在/冲突）+ `runLedgerRestore`（apply 回注到
 *    `state`，只加不删、不动归档文件、冲突 fail-closed 跳过、幂等）+ 工具 `superagent_archive`
 *    的 `action=restore`（仅秘书面；`action` 缺省 list=只读，restore 缺省 dryRun=true；
 *    O4-R2 起原 `superagent_archive_restore` 已并入该单工具）；
 *  - **按批次切点**：`cutoffOf` 新增可选 `batchCutoff`（里程碑链终态/批次收口时传批次结束时间；
 * 与 30 天滚动取更早者 ⇒ 只会更保守，不会越过滚动保护）+ `batchCutoffOf` 纯函数（从
 *    trigger/ref/state 取切点，panel-organize ① ledger 归档步骤透传）。
 *  - `runLedgerRestore` 只经 `deps.withState` 写账本；归档文件**只读不删**（恢复≠撤销归档目录）。
 *
 * 零 `@deepseek-ai/*` import；IO/状态经 deps 注入（默认 node:fs + storage.js）；对外入口永不抛。
 */
import { createHash } from 'node:crypto'
import { copyFile, mkdir, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { listOf as rowArrayOf, appendEvent as defaultAppendEvent, readState as defaultReadState, withState as defaultWithState } from './storage.js'
// 早期版本 R9/H2 [R4-07]：archiveDir 归一**单源** = archive-store.archiveSettingsOf（⛔ 本模块旧归一副本删除）。
import { archiveSettingsOf } from './archive-store.js'
// 早期版本 / 0.6.37 环2：可归档判定走统一六态（终态 + 终态等价 needs_you）。
import { isArchivableChain, isArchivableTicket } from './status-normalize.js'
import { DEFAULT_ARCHIVE_DIR, LEGACY_ARCHIVE_DIR, SUPERAGENT_ARCHIVE_DIR, SUPERAGENT_DIR, TMP_DIR, archiveLayoutOf, normalizeArchiveDirName } from './workspace-root.js'
// 早期版本 R7-B2 / M-03：时间/日期 helper 单源（原 msOf 自解析 / localDateOf / nowDateOf 副本收口）。
import { localDateOf, nowDateOf, toMs } from './time.js'
import { isPathWithin, relativePosixPathOrRaw } from './path-containment.js'
import { writeTextAtomic } from './atomic-write.js'
/**
 * 归档根（相对 workspace；中文目录）。**单一字面量来源 = workspace-root.SUPERAGENT_ARCHIVE_DIR**
 * （早期版本 R8/R2-11；本导出为对外 API 兼容别名，不再直接拼 `'.superagent' + '归档'`）。
 */
export const LEDGER_ARCHIVE_DIRNAME = SUPERAGENT_ARCHIVE_DIR
/** 每日归档目录里的 manifest 文件名。 */
const LEDGER_ARCHIVE_MANIFEST_NAME = 'manifest.json'
/** README 文件名（每日归档目录 + 根目录各一份）。 */
const LEDGER_ARCHIVE_README_NAME = 'README.md'
/** manifest schema 版本。 */
const LEDGER_ARCHIVE_SCHEMA_VERSION = 1
/** writer 标识。 */
const LEDGER_ARCHIVE_WRITER = 'dsh-superagent/ledger-archive'
/** 审计事件 kind。 */
export const LEDGER_ARCHIVE_EVENT = 'archive/run'
/** state 指针键（`state.archiveFiles.__ledger__`；与 archive-store 的按 id 哈希表同 dict 但独立命名空间）。 */
export const LEDGER_POINTER_KEY = '__ledger__'
/** 指针里保留的最近 run 数。 */
const LEDGER_POINTER_RUNS_CAP = 20
/** 合法 scope。 */
export const LEDGER_ARCHIVE_SCOPES = Object.freeze(['ledger', 'events', 'archives', 'evidence', 'all'])
/** 默认 scope（最小破坏面：账本行）。 */
export const DEFAULT_LEDGER_ARCHIVE_SCOPE = 'ledger'
/** 恢复/回注审计事件 kind（早期版本 R5；apply 才写）。 */
export const LEDGER_RESTORE_EVENT = 'archive/restore'
/**
 * 账本归档数据文件 kind → state 回注落点（早期版本 R5：恢复口径单一来源，⛔ 不各写一套）。
 * - mode=`map`：state.<collection> 是 { id: row }；`array`：state.<collection> 是 row[]；
 * - mode=`snapshot`：归档 payload.entries=[{key,row}] ⇒ state.<key> = row（单对象旧快照）；
 * - keyOf 取行稳定键（用于 已存在/冲突 判定与幂等）。
 */
export const LEDGER_RESTORE_TARGETS = Object.freeze({
  'ledger-tickets': { collection: 'tickets', mode: 'map', label: '票', keyOf: (row) => textOf(row?.id) },
  'ledger-chains': { collection: 'chains', mode: 'map', label: '链', keyOf: (row) => textOf(row?.id) },
  'ledger-followups': { collection: 'followups', mode: 'array', label: 'followups', keyOf: (row) => textOf(row?.id) },
  'ledger-escalations': { collection: 'escalations', mode: 'array', label: 'escalations', keyOf: (row) => textOf(row?.id) || textOf(row?.key) },
  'ledger-watchdog-dismissed': { collection: 'watchdog.dismissed', mode: 'array', label: 'watchdog.dismissed', keyOf: (row) => `${textOf(row?.key)}|${textOf(row?.at)}` },
  'ledger-managers': { collection: 'managers', mode: 'array', label: 'managers', keyOf: (row) => textOf(row?.sessionId) },
  'ledger-compression-delegations': { collection: 'compressionDelegations', mode: 'map', label: 'compressionDelegations', keyOf: (row) => textOf(row?.key) },
  'ledger-snapshots': { collection: 'snapshots', mode: 'snapshot', label: '旧快照', keyOf: (entry) => textOf(entry?.key) },
})
/**
 * 保留策略默认值：最近 30 天 + 每类至少保留最近 N 条（超出部分才归档）。
 * 早期版本 R8 [R2-27]：导出为**账本域保留天数单源**——`artifactRetentionDays` 只约束产物/会话清理，
 * ⛔ 不再作为 ledger/events 归档窗口（index.js 里程碑接线不再跨域传参；见 panel-organize 同注释）。
 */
export const DEFAULT_KEEP_RECENT_DAYS = 30
export const MIN_KEEP_ROWS = Object.freeze({ tickets: 20, chains: 5 })
/** events 滚动默认保留（最近 30 天且至少最近 2000 行）。 */
const DEFAULT_EVENTS_KEEP_DAYS = 30
const DEFAULT_EVENTS_KEEP_LINES = 2000
/** 可归档票判定（R2：终态单一来源 = status-normalize#isArchivableTicket；含终态等价 needs_you）。 */
const isArchivableTicketRow = (row) => isArchivableTicket(row)
const ARCHIVABLE_FOLLOWUP_STATUSES = Object.freeze(['done', 'dismissed'])
const ARCHIVABLE_ESCALATION_STATES = Object.freeze(['acked', 'cleared', 'closed'])
/** `.superagent/tmp` 证据白名单前缀（目录名）；deny 优先。 */
// 早期版本 R3：导出供 artifact-retention 复用同一名单（⛔ 不另发明名单）。
export const EVIDENCE_ALLOW_PREFIXES = Object.freeze([
  'dev', 'm', 'verify-', 'lead-verify-', 'review-', 'manager-', 'acceptance-', 'legacy-',
  'compress-', 'cleanup-', 'pack-verify', 'asar-extract',
])
/** `.superagent/tmp` 证据目录黑名单（探测/分发/排队/测试工作区一律不碰）。 */
export const EVIDENCE_DENY_PREFIXES = Object.freeze(['dist', 'm0', '_queue', 'dsh-', 'rstest'])
/** manifest/结果里单次返回的文件明细上限。 */
const MAX_RESULT_FILES = 200
/** evidence 单目录 manifest 明细上限。 */
const MAX_EVIDENCE_MANIFEST_FILES = 500
/** 一天毫秒数。 */
const DAY_MS = 24 * 60 * 60 * 1000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * 早期版本 / v1 兼容退役 R2：账本 schema 闸错误（`state/schema-*`）必须保留原 code，
 * ⛔ 吞成 `archive/*`/`retention-purge/*` 后继续按 v1 行归档/真删（不可逆面 fail-closed）。
 */
const isSchemaGateErrorOf = (error) => error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-')

/** schema 闸错误 → 结果对象附加字段（code/message 由调用方写）。 */
function schemaBlockedFieldsOf(error) {
  return {
    message: error instanceof Error ? error.message : String(error),
    ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
    ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
    schemaVersion: error.schemaVersion ?? null,
    reason: error.reason ?? null,
  }
}

/** 解析 `before`（YYYY-MM-DD 本地 00:00 或 ISO 时间）⇒ 毫秒；非法 ⇒ null。 */
export function parseBeforeMs(before) {
  const value = textOf(before).trim()
  if (value === '') return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map((part) => Number(part))
    const date = new Date(y, m - 1, d, 0, 0, 0, 0)
    return Number.isFinite(date.getTime()) ? date.getTime() : null
  }
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/** sha256（字符串）。 */
function sha256Of(text) {
  return createHash('sha256').update(typeof text === 'string' ? Buffer.from(text, 'utf8') : text).digest('hex')
}

/** sha256 + bytes（字符串内容）。 */
function digestOf(text) {
  const buffer = Buffer.from(textOf(text), 'utf8')
  return { sha256: createHash('sha256').update(buffer).digest('hex'), bytes: buffer.length }
}

/** sha256 + bytes（文件二进制内容；缺失/失败 ⇒ null）。 */
async function digestFileOf(path, deps = {}) {
  try {
    const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
    const raw = await readFileFn(path)
    const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
    return { sha256: createHash('sha256').update(buffer).digest('hex'), bytes: buffer.length }
  } catch {
    return null
  }
}

/** 时间戳解析（失败 ⇒ 0；解析器单源 = time.js#toMs）。 */
const msOf = (value) => toMs(value) ?? 0

/** 行最近活动时间（取多个候选字段最大值）。 */
function latestMsOfRow(row, keys) {
  let best = 0
  for (const key of Array.isArray(keys) ? keys : []) {
    const ms = msOf(isObject(row) ? row[key] : undefined)
    if (ms > best) best = ms
  }
  return best
}

/** 稳定 JSON（键排序；用于内容 sha 对比）。 */
function stableJson(value) {
  const seen = new WeakSet()
  const walk = (item) => {
    if (item === null || typeof item !== 'object') return item
    if (seen.has(item)) return '[circular]'
    seen.add(item)
    if (Array.isArray(item)) return item.map(walk)
    const out = {}
    for (const key of Object.keys(item).sort()) out[key] = walk(item[key])
    return out
  }
  try {
    return JSON.stringify(walk(value))
  } catch {
    return JSON.stringify(String(value))
  }
}

function shaOfRow(row) {
  return sha256Of(stableJson(row))
}

/* 早期版本 R7-B2 / R2-19：路径包含/相对化单源（path-containment.js）。
 * 旧实现删除；本地名保留为薄别名（relPathOf = 相对 posix 展示路径；isInsideWorkspace = path.relative 严格口径）。 */
const relPathOf = relativePosixPathOrRaw
const isInsideWorkspace = isPathWithin

/** 归档根（绝对路径；不创建）。 */
function ledgerArchiveRootOf(workspace) {
  return join(workspace, LEDGER_ARCHIVE_DIRNAME)
}

/** 某日归档目录（绝对路径；不创建）。 */
export function ledgerArchiveDateDirOf(workspace, date) {
  return join(ledgerArchiveRootOf(workspace), textOf(date) || localDateOf(new Date()))
}

/** manifest 路径。 */
function ledgerArchiveManifestPathOf(workspace, date) {
  return join(ledgerArchiveDateDirOf(workspace, date), LEDGER_ARCHIVE_MANIFEST_NAME)
}

/** README 路径。 */
function ledgerArchiveReadmePathOf(workspace, date) {
  return join(ledgerArchiveDateDirOf(workspace, date), LEDGER_ARCHIVE_README_NAME)
}

/** 安全文件/目录名（不得含路径分隔符，不得为 . / ..）。 */
function safeArchiveNameOf(name) {
  let value = textOf(name).trim()
  if (value === '' || value === '.' || value === '..') return ''
  if (/[\\/]/.test(value) || value.includes('..')) return ''
  if (process.platform === 'win32') value = value.replace(/[:*?"<>|]/g, '_')
  return value
}

// ---------------------------------------------------------------------------
// 底层 IO（deps 可注入；全部 fail-soft）
// ---------------------------------------------------------------------------

async function readFileTextSafe(path, deps = {}) {
  try {
    const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
    return await readFileFn(path, 'utf8')
  } catch {
    return undefined
  }
}

async function readJsonSafe(path, deps = {}) {
  const text = await readFileTextSafe(path, deps)
  if (text === undefined) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

async function listDirSafe(path, deps = {}) {
  try {
    const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
    const names = await readdirFn(path)
    return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []
  } catch {
    return []
  }
}

async function statSafe(path, deps = {}) {
  try {
    const statFn = typeof deps.stat === 'function' ? deps.stat : stat
    return await statFn(path)
  } catch {
    return null
  }
}

async function mkdirp(path, deps = {}) {
  const mkdirFn = typeof deps.mkdir === 'function' ? deps.mkdir : mkdir
  return mkdirFn(path, { recursive: true })
}

/** 原子写文本（单源 = atomic-write.js#writeTextAtomic：唯一临时名+rename+失败清理；
 *  Windows rename-over-existing 失败 ⇒ copy+unlink 兜底（fallbackCopy=true，与旧实现一致））。 */
async function atomicWriteText(path, text, deps = {}) {
  return writeTextAtomic(path, text, { fs: deps, fallbackCopy: true })
}

/** 移动文件/目录（同卷 rename；跨卷/占用 fallback copy+unlink，内容不丢）。 */
async function movePath(source, destination, deps = {}) {
  const renameFn = typeof deps.rename === 'function' ? deps.rename : rename
  try {
    await renameFn(source, destination)
    return { ok: true }
  } catch (error) {
    const code = error?.code
    try {
      const copyFileFn = typeof deps.copyFile === 'function' ? deps.copyFile : copyFile
      const unlinkFn = typeof deps.unlink === 'function' ? deps.unlink : unlink
      await copyFileFn(source, destination)
      await unlinkFn(source)
      return { ok: true, via: 'copy' }
    } catch (copyError) {
      return { ok: false, code: copyError?.code ?? code ?? 'move-failed', message: String(copyError) }
    }
  }
}

/** 不覆盖命名：`a.json` 已存在 ⇒ `a-2.json`… */
function freeFileName(baseName, ext, taken) {
  let counter = 1
  let candidate = `${baseName}${ext}`
  while (taken.has(candidate)) {
    counter += 1
    candidate = `${baseName}-${counter}${ext}`
  }
  taken.add(candidate)
  return candidate
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 写归档内容文件（内部）：内容相同 ⇒ 复用（幂等，不重复写）；不同 ⇒ 加后缀不覆盖。
 * @returns {Promise<object>} `{ok, relPath, sha256, bytes, ...}`（外部规范形状）
 */
async function writeArchiveContentFile({ workspace, dir, baseName, ext, content, deps, source, rule, movedFrom }) {
  await mkdirp(dir, deps)
  const digest = digestOf(content)
  const taken = new Set(await listDirSafe(dir, deps))
  const safeBase = safeArchiveNameOf(baseName) || 'archive'
  const namePattern = new RegExp(`^${escapeRegExp(safeBase)}(-\\d+)?${escapeRegExp(ext)}$`)
  for (const name of taken) {
    if (!namePattern.test(name)) continue
    const existing = await readFileTextSafe(join(dir, name), deps)
    if (existing !== undefined && sha256Of(existing) === digest.sha256) {
      return {
        ok: true,
        written: false,
        reused: true,
        path: relPathOf(workspace, join(dir, name)),
        sha256: digest.sha256,
        bytes: digest.bytes,
        source: Array.isArray(source) ? source : [textOf(source)],
        rule,
        movedFrom,
      }
    }
  }
  const name = freeFileName(safeBase, ext, taken)
  const absolute = join(dir, name)
  await atomicWriteText(absolute, content, deps)
  return {
    ok: true,
    written: true,
    reused: false,
    path: relPathOf(workspace, absolute),
    sha256: digest.sha256,
    bytes: digest.bytes,
    source: Array.isArray(source) ? source : [textOf(source)],
    rule,
    movedFrom,
  }
}

// ---------------------------------------------------------------------------
// 保留策略 / 规划（纯函数；dryRun 与 apply 共用）
// ---------------------------------------------------------------------------

/**
 * 计算 cutoff：`before` 显式优先；否则 now − keepRecentDays；两者都给 ⇒ 取**更早**者
 * （保证"最近 keepRecent 天内的行永不被归档"）。非法 before ⇒ {ok:false}。
 *
 * 早期版本 R5：新增可选 `batchCutoff`（按批次切点归档；里程碑链终态/批次收口
 * 传批次结束时间）。与 `before`/`keepRecent` 同口径取**更早**者 ⇒ 批次切点只会更保守（不会越过
 * 「最近 N 天永不归档」保护）；batchCutoff 才是生效截止时 source=`batch-cutoff`。
 */
export function cutoffOf({ now, before, keepRecent, batchCutoff } = {}) {
  const nowDate = nowDateOf(now)
  const keepRecentDays = Number.isInteger(keepRecent) && keepRecent > 0 ? keepRecent : DEFAULT_KEEP_RECENT_DAYS
  const keepCutoffMs = nowDate.getTime() - keepRecentDays * DAY_MS
  const beforeMs = before === undefined || before === null || before === '' ? null : parseBeforeMs(before)
  if (before !== undefined && before !== null && before !== '' && beforeMs === null) {
    return { ok: false, code: 'archive/invalid-before', message: '`before` 必须是 YYYY-MM-DD 或 ISO 时间字符串' }
  }
  const batchMs = batchCutoff === undefined || batchCutoff === null || batchCutoff === '' ? null : parseBeforeMs(batchCutoff)
  if (batchCutoff !== undefined && batchCutoff !== null && batchCutoff !== '' && batchMs === null) {
    return { ok: false, code: 'archive/invalid-batch-cutoff', message: '`batchCutoff` 必须是 YYYY-MM-DD 或 ISO 时间字符串' }
  }
  const explicitMs = [beforeMs, batchMs].filter((value) => value !== null).sort((left, right) => left - right)[0] ?? null
  const cutoffMs = explicitMs !== null ? Math.min(explicitMs, keepCutoffMs) : keepCutoffMs
  const batchEffective = batchMs !== null && batchMs === explicitMs && batchMs <= keepCutoffMs
  return {
    ok: true,
    cutoffMs,
    cutoffIso: new Date(cutoffMs).toISOString(),
    source: explicitMs === null ? 'keep-recent' : (batchEffective ? 'batch-cutoff' : (explicitMs <= keepCutoffMs ? 'before' : 'keep-recent')),
    batchCutoffIso: batchMs === null ? null : new Date(batchMs).toISOString(),
    keepRecentDays,
  }
}

/**
 * 早期版本 R5：按批次切点（纯函数）——从里程碑 trigger/ref/state 取批次结束时间。
 *  - `chain-terminal`：ref=链号 ⇒ `state.chains[chainId].endedAt`（缺失回退 updatedAt/createdAt）；
 *  - `batch-close`：ref=工单号 ⇒ `state.tickets[ticketId].endedAt`（缺失回退 updatedAt/createdAt）；
 *  - 其它 trigger（install-gate-settled/manual）⇒ null（不引入批次切点，按滚动保留）。
 * 返回 ISO 字符串或 null；永不抛。
 */
export function batchCutoffOf({ trigger, ref, state } = {}) {
  const triggerName = textOf(trigger)
  const id = textOf(ref)
  const doc = isObject(state) ? state : {}
  try {
    if (triggerName === 'chain-terminal') {
      const row = id !== '' && isObject(doc.chains) && isObject(doc.chains[id]) ? doc.chains[id] : null
      // 批次结束时间：优先 endedAt（链终态时刻），缺失才回退 updatedAt/createdAt。
      const ms = msOf(row?.endedAt) || latestMsOfRow(row, ['updatedAt', 'createdAt'])
      return ms > 0 ? new Date(ms).toISOString() : null
    }
    if (triggerName === 'batch-close') {
      const row = id !== '' && isObject(doc.tickets) && isObject(doc.tickets[id]) ? doc.tickets[id] : null
      const ms = msOf(row?.endedAt) || latestMsOfRow(row, ['updatedAt', 'createdAt'])
      return ms > 0 ? new Date(ms).toISOString() : null
    }
  } catch {
    /* fail-soft：切点取不到 ⇒ 按滚动保留 */
  }
  return null
}

/** 通用挑选：超期行中**保留最近 keepMin 条**，其余归档。rows=[{row,id}]（id 来自 map 键/显式字段）。 */
function pickEligibleRows(rows, { cutoffMs, keepMin = 0, tsKeys } = {}) {
  const eligible = rows
    .filter((item) => isObject(item) && isObject(item.row))
    .map((item) => ({ row: item.row, id: textOf(item.id), ts: latestMsOfRow(item.row, tsKeys) }))
    .filter((item) => item.ts > 0 && item.ts < cutoffMs)
    .sort((left, right) => right.ts - left.ts)
  const kept = eligible.slice(0, Math.max(0, keepMin))
  const picked = eligible.slice(Math.max(0, keepMin))
  return { picked, kept }
}

/** 挑选结果 → 带 sha 的条目（state 摘除前复核内容一致）。 */
function rowEntriesOf(picked) {
  return picked.map((item) => ({ row: item.row, id: textOf(item.id), ts: item.ts, sha256: shaOfRow(item.row) }))
}

/**
 * 规划 ledger scope（纯函数：不读写文件）。
 * @param {object} state
 * @param {{cutoffMs:number, minKeep?:{tickets?:number,chains?:number}}} options
 */
export function planLedgerArchive(state, options = {}) {
  const doc = isObject(state) ? state : {}
  const cutoffMs = Number.isFinite(options.cutoffMs) ? options.cutoffMs : Date.now() - DEFAULT_KEEP_RECENT_DAYS * DAY_MS
  const minKeep = { ...MIN_KEEP_ROWS, ...(isObject(options.minKeep) ? options.minKeep : {}) }
  const plan = {
    cutoffMs,
    tickets: [],
    chains: [],
    followups: [],
    escalations: [],
    watchdogDismissed: [],
    managers: [],
    snapshots: {},
    compressionDelegations: [],
    skipped: { ticketChainRetained: [] },
  }

  // chains：终态 + 超期；保留最近 minKeep.chains 条。
  const chainRows = Object.entries(isObject(doc.chains) ? doc.chains : {})
    .map(([id, row]) => ({ row: isObject(row) ? row : {}, id }))
    .filter((item) => isArchivableChain(item.row))
  const chainPick = pickEligibleRows(chainRows, { cutoffMs, keepMin: minKeep.chains, tsKeys: ['endedAt', 'updatedAt', 'createdAt'] })
  plan.chains = rowEntriesOf(chainPick.picked)
  const pickedChainIds = new Set(plan.chains.map((entry) => entry.id))

  // tickets：终态 + 超期；保留最近 minKeep.tickets 条。
  const ticketRows = Object.entries(isObject(doc.tickets) ? doc.tickets : {})
    .map(([id, row]) => ({ row: isObject(row) ? row : {}, id }))
    .filter((item) => isArchivableTicketRow(item.row))
  const ticketPick = pickEligibleRows(ticketRows, { cutoffMs, keepMin: minKeep.tickets, tsKeys: ['endedAt', 'updatedAt', 'createdAt'] })
  const chainMap = isObject(doc.chains) ? doc.chains : {}
  for (const entry of rowEntriesOf(ticketPick.picked)) {
    const chainId = textOf(entry.row.chainId)
    // 引用完整性：链仍在账本且本次不归档 ⇒ 该环票保留（避免 board 环视图悬空引用）。
    if (chainId !== '' && isObject(chainMap[chainId]) && !pickedChainIds.has(chainId)) {
      plan.skipped.ticketChainRetained.push(entry.id)
      continue
    }
    plan.tickets.push(entry)
  }

  // followups：done/dismissed 超期（scheduled/pending 永远保留）。
  const followupRows = rowArrayOf(doc.followups)
    .filter((row) => ARCHIVABLE_FOLLOWUP_STATUSES.includes(textOf(row.status)))
    .map((row) => ({ row, id: textOf(row.id) }))
  const followupPick = pickEligibleRows(followupRows, { cutoffMs, keepMin: 0, tsKeys: ['completedAt', 'updatedAt', 'createdAt'] })
  plan.followups = rowEntriesOf(followupPick.picked)

  // escalations：acked/cleared/closed 超期（open 永远保留）。
  const escalationRows = rowArrayOf(doc.escalations)
    .filter((row) => ARCHIVABLE_ESCALATION_STATES.includes(textOf(row.state)))
    .map((row) => ({ row, id: textOf(row.id) || textOf(row.key) }))
  const escalationPick = pickEligibleRows(escalationRows, { cutoffMs, keepMin: 0, tsKeys: ['clearedAt', 'ackedAt', 'updatedAt', 'createdAt'] })
  plan.escalations = rowEntriesOf(escalationPick.picked)

  // watchdog.dismissed：超期 dismiss 记录（alerts 不动）。
  const watchdog = isObject(doc.watchdog) ? doc.watchdog : {}
  const dismissedRows = rowArrayOf(watchdog.dismissed)
    .filter((row) => msOf(row.at) > 0)
    .map((row) => ({ row, id: textOf(row.key) }))
  plan.watchdogDismissed = rowEntriesOf(pickEligibleRows(dismissedRows, { cutoffMs, keepMin: 0, tsKeys: ['at'] }).picked)

  // managers：已归档行（archived/archivedAt 标记，或 lastAgentCleanup.registryRows 记 archived:true）
  //           + 超期 + 未被活跃链/票引用。
  const archivedSessionIds = new Set()
  // readState 对 registry store 缺失会 fail-soft 成
  // 空表 + `registryRowsUnresolved`/`storeMissing` —— 该空表**不是**「没有已归档行」的证据；
  // 未解析时不把该来源当权威空集（跳过派生，其余来源照常），避免误判无 cleanup。
  const cleanupRowsResolved = isObject(doc.lastAgentCleanup)
    && doc.lastAgentCleanup.registryRowsUnresolved !== true
    && doc.lastAgentCleanup.storeMissing !== true
  if (cleanupRowsResolved) {
    for (const row of rowArrayOf(doc.lastAgentCleanup.registryRows)) {
      if (row.archived === true && textOf(row.sessionId) !== '') archivedSessionIds.add(textOf(row.sessionId))
    }
  }
  const referencedByActive = new Set()
  for (const row of Object.values(isObject(doc.tickets) ? doc.tickets : {})) {
    if (!isObject(row) || isArchivableTicketRow(row)) continue
    const sessionId = textOf(row.managerSessionId)
    if (sessionId !== '') referencedByActive.add(sessionId)
  }
  for (const row of Object.values(isObject(doc.chains) ? doc.chains : {})) {
    if (!isObject(row) || isArchivableChain(row)) continue
    const sessionId = textOf(row.managerSessionId)
    if (sessionId !== '') referencedByActive.add(sessionId)
    for (const managerRow of rowArrayOf(row.managers)) {
      if (isObject(managerRow) && textOf(managerRow.archivedAt) === '' && textOf(managerRow.sessionId) !== '') {
        referencedByActive.add(textOf(managerRow.sessionId))
      }
    }
  }
  const managerRows = rowArrayOf(doc.managers)
    .filter((row) => {
      const sessionId = textOf(row.sessionId)
      if (sessionId === '' || referencedByActive.has(sessionId)) return false
      return row.archived === true || textOf(row.archivedAt) !== '' || archivedSessionIds.has(sessionId)
    })
    .map((row) => ({ row, id: textOf(row.sessionId) }))
  const managerPick = pickEligibleRows(managerRows, { cutoffMs, keepMin: 0, tsKeys: ['archivedAt', 'updatedAt', 'createdAt'] })
  plan.managers = rowEntriesOf(managerPick.picked)

  // 压缩 delegation 超期行（compressionCounters 保留：是计数器不是旧快照）。
  const delegations = isObject(doc.compressionDelegations) ? doc.compressionDelegations : {}
  for (const [key, row] of Object.entries(delegations)) {
    if (!isObject(row)) continue
    const ts = Math.max(msOf(row.injectedAt), msOf(row.requestedAt), msOf(row.at))
    if (ts > 0 && ts < cutoffMs) plan.compressionDelegations.push({ key, row, ts, sha256: shaOfRow(row) })
  }

  // 单对象旧快照：selfCheck / 压缩记录 / leadBrief（promptLayersMilestone）。
  const snapshotCandidates = [
    { key: 'selfCheck', row: doc.selfCheck, tsKeys: ['lastCheckAt', 'injectedAt'], rule: 'snapshot-self-check-stale' },
    { key: 'lastCompression', row: doc.lastCompression, tsKeys: ['at'], rule: 'snapshot-compression-stale' },
    { key: 'lastCompressionSuccess', row: doc.lastCompressionSuccess, tsKeys: ['at'], rule: 'snapshot-compression-stale' },
    { key: 'lastCompressionFailure', row: doc.lastCompressionFailure, tsKeys: ['at'], rule: 'snapshot-compression-stale' },
    { key: 'promptLayersMilestone', row: doc.promptLayersMilestone, tsKeys: ['at', 'injectedAt'], rule: 'snapshot-lead-brief-stale' },
  ]
  for (const candidate of snapshotCandidates) {
    if (!isObject(candidate.row)) continue
    const ts = latestMsOfRow(candidate.row, candidate.tsKeys)
    if (ts > 0 && ts < cutoffMs) {
      plan.snapshots[candidate.key] = { key: candidate.key, row: candidate.row, ts, rule: candidate.rule, sha256: shaOfRow(candidate.row) }
    }
  }

  plan.counts = {
    tickets: plan.tickets.length,
    chains: plan.chains.length,
    followups: plan.followups.length,
    escalations: plan.escalations.length,
    watchdogDismissed: plan.watchdogDismissed.length,
    managers: plan.managers.length,
    compressionDelegations: plan.compressionDelegations.length,
    snapshots: Object.keys(plan.snapshots).length,
  }
  plan.total = Object.values(plan.counts).reduce((sum, value) => sum + value, 0)
  return plan
}

/** ledger 归档数据文件规划（每个非空集合一个 JSON 文件；内容确定性 ⇒ 幂等复用）。 */
function ledgerArchiveFilesOf(plan, at) {
  const files = []
  const dateOnly = localDateOf(at)
  const push = (name, source, rule, payload, count) => {
    if (count > 0) files.push({ name, source, rule, payload })
  }
  const cutoffIso = new Date(plan.cutoffMs).toISOString()
  push('ledger/tickets.json', ['state.tickets'], 'ledger-terminal-ticket-older-than-cutoff', {
    kind: 'ledger-tickets',
    archivedAt: dateOnly,
    cutoff: cutoffIso,
    rule: '终态票（done/stopped + 终态等价 needs_you）超期归档；保留活跃行与最近 N 条；链未归档时环票保留',
    schemaVersion: LEDGER_ARCHIVE_SCHEMA_VERSION,
    rows: plan.tickets.map((entry) => entry.row),
  }, plan.tickets.length)
  push('ledger/chains.json', ['state.chains'], 'ledger-terminal-chain-older-than-cutoff', {
    kind: 'ledger-chains',
    archivedAt: dateOnly,
    cutoff: cutoffIso,
    rule: '终态链（done/stopped）超期归档；保留活跃行与最近 N 条',
    schemaVersion: LEDGER_ARCHIVE_SCHEMA_VERSION,
    rows: plan.chains.map((entry) => entry.row),
  }, plan.chains.length)
  push('ledger/followups.json', ['state.followups'], 'ledger-followup-done-older-than-cutoff', {
    kind: 'ledger-followups',
    archivedAt: dateOnly,
    cutoff: cutoffIso,
    rows: plan.followups.map((entry) => entry.row),
  }, plan.followups.length)
  push('ledger/escalations.json', ['state.escalations'], 'ledger-escalation-closed-older-than-cutoff', {
    kind: 'ledger-escalations',
    archivedAt: dateOnly,
    cutoff: cutoffIso,
    rows: plan.escalations.map((entry) => entry.row),
  }, plan.escalations.length)
  push('ledger/watchdog-dismissed.json', ['state.watchdog.dismissed'], 'ledger-watchdog-dismissed-stale', {
    kind: 'ledger-watchdog-dismissed',
    archivedAt: dateOnly,
    cutoff: cutoffIso,
    rows: plan.watchdogDismissed.map((entry) => entry.row),
  }, plan.watchdogDismissed.length)
  push('ledger/managers.json', ['state.managers'], 'ledger-manager-archived-row', {
    kind: 'ledger-managers',
    archivedAt: dateOnly,
    cutoff: cutoffIso,
    rows: plan.managers.map((entry) => entry.row),
  }, plan.managers.length)
  push('ledger/compression-delegations.json', ['state.compressionDelegations'], 'ledger-compression-delegation-older-than-cutoff', {
    kind: 'ledger-compression-delegations',
    archivedAt: dateOnly,
    cutoff: cutoffIso,
    rows: plan.compressionDelegations.map((entry) => entry.row),
  }, plan.compressionDelegations.length)
  const snapshots = Object.values(plan.snapshots)
  if (snapshots.length > 0) {
    files.push({
      name: 'ledger/snapshots.json',
      source: snapshots.map((entry) => `state.${entry.key}`),
      rule: 'snapshot-stale',
      payload: {
        kind: 'ledger-snapshots',
        archivedAt: dateOnly,
        cutoff: cutoffIso,
        entries: snapshots.map((entry) => ({ key: entry.key, rule: entry.rule, at: new Date(entry.ts).toISOString(), row: entry.row })),
      },
    })
  }
  return files
}

/**
 * 规划 events.jsonl 滚动（纯函数）。
 * 归档 = `at` 早于 cutoff **且**不在最近 keepLines 行内；无法解析的行一律保留（不冒险丢内容）。
 */
export function planEventsRolling(text, options = {}) {
  const cutoffMs = Number.isFinite(options.cutoffMs) ? options.cutoffMs : Date.now() - DEFAULT_EVENTS_KEEP_DAYS * DAY_MS
  const keepLines = Number.isInteger(options.keepLines) && options.keepLines >= 0 ? options.keepLines : DEFAULT_EVENTS_KEEP_LINES
  const lineRows = []
  for (const line of textOf(text).split('\n')) {
    if (line.trim() === '') continue
    let at = 0
    try {
      at = msOf(JSON.parse(line)?.at)
    } catch {
      at = 0
    }
    lineRows.push({ line, at })
  }
  const total = lineRows.length
  const keepStart = Math.max(0, total - keepLines)
  const archived = []
  const kept = []
  for (let index = 0; index < total; index += 1) {
    const row = lineRows[index]
    const stale = row.at > 0 && row.at < cutoffMs
    if (stale && index < keepStart) archived.push(row)
    else kept.push(row.line)
  }
  const groups = new Map()
  for (const row of archived) {
    const date = localDateOf(new Date(row.at))
    if (!groups.has(date)) groups.set(date, [])
    groups.get(date).push(row.line)
  }
  return {
    total,
    keptCount: kept.length,
    archivedCount: archived.length,
    keptLines: kept,
    groups: [...groups.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([date, groupLines]) => ({ date, lines: groupLines })),
    cutoffIso: new Date(cutoffMs).toISOString(),
  }
}

// ---------------------------------------------------------------------------
// 目录扫描（archives / evidence scope）
// ---------------------------------------------------------------------------

/** 递归收集目录内文件（有界）。 */
async function collectFilesBounded(rootDir, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) ? options.maxFiles : MAX_EVIDENCE_MANIFEST_FILES * 4
  const maxDepth = Number.isInteger(options.maxDepth) ? options.maxDepth : 8
  const deps = options.deps ?? {}
  const files = []
  let truncated = false
  let latestMs = 0
  const walk = async (dir, depth) => {
    if (files.length >= maxFiles || depth > maxDepth) {
      truncated = true
      return
    }
    const names = await listDirSafe(dir, deps)
    for (const name of names) {
      if (files.length >= maxFiles) {
        truncated = true
        return
      }
      const path = join(dir, name)
      const info = await statSafe(path, deps)
      if (info === null) continue
      if (info.isDirectory()) await walk(path, depth + 1)
      else if (info.isFile()) {
        files.push({ path, relPath: relPathOf(options.workspace ?? '', path), bytes: Number.isFinite(info.size) ? info.size : 0, mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0 })
        if (Number.isFinite(info.mtimeMs) && info.mtimeMs > latestMs) latestMs = info.mtimeMs
      }
    }
  }
  await walk(rootDir, 0)
  return { files, latestMs, truncated }
}

/** 规避「测试工作区」：目录根含 `.superagent` ⇒ 不当证据搬（可能是另一个账本）。 */
async function looksLikeWorkspaceDir(dir, deps = {}) {
  const info = await statSafe(join(dir, SUPERAGENT_DIR), deps)
  return info !== null && info.isDirectory()
}

/** 规划 evidence 目录（超期 + 白名单 + 非测试工作区）。 */
async function planEvidenceScope(workspace, { cutoffMs, deps }) {
  const tmpDir = join(workspace, TMP_DIR)
  const names = await listDirSafe(tmpDir, deps)
  const planned = []
  const skipped = []
  for (const name of names) {
    const safe = safeArchiveNameOf(name)
    if (safe === '') { skipped.push({ name, reason: 'unsafe-name' }); continue }
    if (EVIDENCE_DENY_PREFIXES.some((prefix) => name === prefix || name.startsWith(prefix))) {
      skipped.push({ name, reason: 'deny-list' })
      continue
    }
    if (!EVIDENCE_ALLOW_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      skipped.push({ name, reason: 'not-whitelisted' })
      continue
    }
    const path = join(tmpDir, name)
    const info = await statSafe(path, deps)
    if (info === null || !info.isDirectory()) {
      skipped.push({ name, reason: 'not-directory' })
      continue
    }
    if (await looksLikeWorkspaceDir(path, deps)) {
      skipped.push({ name, reason: 'looks-like-workspace' })
      continue
    }
    const collected = await collectFilesBounded(path, { deps, workspace })
    // 目录年龄：优先取目录内文件的最新 mtime（更贴近"证据是否还在更新"）；空目录回退目录自身 mtime。
    const latestMs = collected.latestMs > 0 ? collected.latestMs : (Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0)
    if (latestMs === 0 || latestMs >= cutoffMs) {
      skipped.push({ name, reason: 'recent' })
      continue
    }
    planned.push({
      name,
      path,
      relPath: relPathOf(workspace, path),
      bytes: collected.files.reduce((sum, file) => sum + file.bytes, 0),
      files: collected.files.map((file) => ({ path: file.relPath, absPath: file.path, bytes: file.bytes })),
      truncated: collected.truncated,
      latestMs,
    })
  }
  return { planned, skipped }
}

/**
 * 读 settings.archiveDir（**单源** = archive-store.archiveSettingsOf；缺失/非法 ⇒ DEFAULT_ARCHIVE_DIR）。
 * 早期版本 R9/H2 [R4-07]：本模块旧归一副本（isAbsolute/../. 手写判定）删除，与 archive-store 同口径。
 */
async function archiveDirNameOf(workspace, deps = {}) {
  const settings = await readJsonSafe(join(workspace, SUPERAGENT_DIR, 'settings.json'), deps)
  return archiveSettingsOf(settings).archiveDir.replace(/\\/g, '/')
}

/**
 * A1/D5：深归档目标**末段名**（日期目录下的单段可读子目录；⛔ 不再把整段 archiveDir 拼进去，
 * 否则新默认 `.superagent/artifacts/archive-docs` 会生成嵌套 `.superagent/归档/<date>/.superagent/...`）。
 * 规则（`_tmp/dir-consolidate/a1-ring-plan.md` D5）：取归一 archiveDir 最后一段 → 白名单
 * `^[A-Za-z0-9][A-Za-z0-9._-]*$`；非法/空 ⇒ `archive`；默认 ⇒ `archive-docs`；旧默认 ⇒ `fw-supreagent`。
 * @param {unknown} archiveDirName settings.archiveDir 归一值
 * @returns {string}
 */
function archiveDeepSubdirOf(archiveDirName) {
  const normalized = normalizeArchiveDirName(archiveDirName) || DEFAULT_ARCHIVE_DIR
  if (normalized === DEFAULT_ARCHIVE_DIR) return DEFAULT_ARCHIVE_DIR.split('/').filter((part) => part !== '').pop() || 'archive'
  if (normalized === LEGACY_ARCHIVE_DIR) return LEGACY_ARCHIVE_DIR
  const last = normalized.split('/').filter((part) => part !== '').pop() || ''
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(last) ? last : 'archive'
}

/** 规划 archives scope：存档旧版本目录（`archiveLayoutOf().oldVersionsDir`）内同名（id）多版本，保留最新，更旧的移入深归档。
 * A1/R2（T-20261201-366 追加口径）：扫描源与写入端（archive-store.archiveOldDirOf）统一走 layout——
 * 默认布局 = `<ARTIFACTS_DIR>/old-versions`（R1 起写入端已改此路径；⛔ 若仍扫 `<archiveDir>/归档` 则新默认下永远扫不到旧版）；
 * 旧/自定义 archiveDir ⇒ layout.oldVersionsDir = `<archiveDir>/归档`，旧工作区行为逐字不变。 */
async function planArchivesScope(workspace, { cutoffMs, deps }) {
  const archiveDirName = await archiveDirNameOf(workspace, deps)
  const layout = archiveLayoutOf(archiveDirName)
  const oldRoot = join(workspace, layout.oldVersionsDir)
  const plannedFiles = []
  const dateDirs = await listDirSafe(oldRoot, deps)
  const byId = new Map()
  for (const dateName of dateDirs) {
    const dateDir = join(oldRoot, dateName)
    const info = await statSafe(dateDir, deps)
    if (info === null || !info.isDirectory()) continue
    const names = await listDirSafe(dateDir, deps)
    for (const name of names) {
      if (!/\.md$/i.test(name) || name === LEDGER_ARCHIVE_README_NAME) continue
      const path = join(dateDir, name)
      const fileInfo = await statSafe(path, deps)
      if (fileInfo === null || !fileInfo.isFile()) continue
      const id = name.replace(/\.md$/i, '').replace(/-\d+$/, '')
      const sortKey = `${dateName}|${String(fileInfo.mtimeMs ?? 0).padStart(16, '0')}|${name}`
      if (!byId.has(id)) byId.set(id, [])
      byId.get(id).push({
        id,
        name,
        path,
        dateName,
        mtimeMs: Number.isFinite(fileInfo.mtimeMs) ? fileInfo.mtimeMs : 0,
        sortKey,
        bytes: Number.isFinite(fileInfo.size) ? fileInfo.size : 0,
      })
    }
  }
  for (const versions of byId.values()) {
    if (versions.length <= 1) continue
    versions.sort((left, right) => left.sortKey.localeCompare(right.sortKey))
    const newest = versions[versions.length - 1]
    for (const version of versions.slice(0, -1)) {
      const oldEnough = version.mtimeMs > 0 && version.mtimeMs < cutoffMs
      if (!oldEnough || version.path === newest.path) continue
      plannedFiles.push({ ...version, newestPath: newest.path })
    }
  }
  return { plannedFiles, archiveDirName, oldVersionsDir: layout.oldVersionsDir }
}

// ---------------------------------------------------------------------------
// manifest / README / history
// ---------------------------------------------------------------------------

function readmeTextOf(date) {
  return [
    '# 账本归档（fw supreagent · dev64 全量归档能力）',
    '',
    `- 日期目录：\`.superagent/归档/${textOf(date)}/\``,
    '- 规则：本模块**只移不删**（归档=把超期/终态数据从账本/日志/可见目录**移动**到本目录；同名冲突加后缀，绝不覆盖）。',
    '- 保留期清理（dev87 R8/H1）：归档根下**满 N 天的条目**由产物保留机制（artifact-retention stage B）**逐条**永久删除；',
    '  ⛔ **不删日期目录**（空目录/本 README 保留）；`artifact-retention/audit/` 留删除前 dryRun 清单 + purge manifest(path/sha256/bytes)；',
    '  ⇒ 恢复/回注（runLedgerRestore）仅对**仍在保留期内**的归档有效（超期条目删除后无法回注）。',
    '- 谁写的：插件工具 `superagent_archive`（`action=apply`）/ 看板 action `archive.run`（同一实现；`dryRun` 缺省 true；apply 需显式确认）。',
    '- 为什么：用户 2026-11-16「需要清理历史链和工单，我个人到里程碑了，想要重置整个面板」；dev64 交付「所有内容的归档能力」。',
    '',
    '## 范围（scope）',
    '- `ledger`：终态票（done/stopped + 终态等价 needs_you）与终态链（done/stopped）超期行；followups done/dismissed 超期；',
    '  escalations acked/cleared 超期；watchdog.dismissed 超期；managers 已归档行；selfCheck / 压缩记录 / leadBrief 旧快照。',
    '  - 保留策略：默认最近 30 天；且每类至少保留最近 N 条（票 20 / 链 5，见 `MIN_KEEP_ROWS`）——活跃行永不归档。',
    '- `events`：`events.jsonl` 按日期切分；默认保留最近 30 天且至少最近 2000 行，其余移入 `events/`。',
    '- `archives`：存档旧版本目录（默认 `<ARTIFACTS_DIR>/old-versions/`；旧/自定义 archiveDir 仍 `<archiveDir>/归档/`）内同名多版本**保留最新**，更旧的版本下沉到本目录的**存档末段子目录**（默认 `archive-docs/`；取实际 archiveDir 末段）。',
    '- `evidence`：`.superagent/tmp/`（迁移前 `_tmp/`）超期证据目录（安全白名单；**不碰** `dist`、`m0`、`dsh-*` 等探测/分发目录）。',
    '',
    '## 与既有归档目录的关系（并存，不互相迁移）',
    '- `.superagent/archive/<date>/`（英文）：dev50 agents-cleanup 既有的会话/工单归档，本模块**不读不写不搬**。',
    '- 存档旧版本目录（默认 `<ARTIFACTS_DIR>/old-versions/<date>/`；旧/自定义 archiveDir 仍 `<archiveDir>/归档/<date>/`，dev62 F2）：存档重写时的旧版本；本模块只在 `archives` scope 把其中**更旧的版本**继续下沉。',
    '- 本目录（`.superagent/归档/<date>/`）：dev64 全量归档（账本行/事件/证据）。三者按来源分工，互不覆盖。',
    '',
    '## 同日归档策略（`.superagent/归档/<date>/` 多 writer 共用，manifest 按 writer 归属）',
    '- 本模块写：`ledger/`、`events/`、`evidence/`、`<实际存档目录末段>/`（archives scope 下沉件），并在**日期目录根**写 `manifest.json`（只覆盖本模块本次 run 的文件）。',
    '- memory 模块写：`memory-backup/`（memory .backup 旧快照迁移/超份数归档）——迁移清单在 `memory-backup/manifest.json`；',
    '  日常 delta 链超份数归档文件与迁移清单同规则「只移不删/字节不变」，按文件名可原样搬回，不依赖根 manifest。',
    '- 其它机制写：`artifact-retention/`、`panel-organize/` 等独立子目录（各自 manifest/审计）；memory 按天切片归档在 `.superagent/memory/归档/<date>/`（不同根）。',
    '- 因此：**日期目录无根 `manifest.json` ≠ 数据缺失**，只说明该日未跑账本归档；判断可回退性看对应 writer 的 manifest/清单。',
    '  历史例子：`.superagent/归档/2026-11-18/` 只有 `memory-backup/`（memory writer）⇒ 无需账本 manifest（dev77 R5 F-39 只读核实）。',
    '',
    '## 文件',
    '- `manifest.json`：每次 run 的文件清单（path / sha256 / bytes / movedFrom / source / rule）+ 失败记录；追加式，`files` 为扁平汇总。',
    '- `ledger/*.json`：从 state 摘除的行（原样 JSON，可人工核对）。',
    '- `events/events-<date>-<sha16>.jsonl`：从 events.jsonl 切出的历史行（原样行）。',
    '- `evidence/<目录名>/`：从 `.superagent/tmp/` 移入的超期证据。',
    '- `<实际存档目录末段>/<原归档日期>/<文件名>.md`：从存档旧版本目录（`<archiveDir>/归档/`）下沉的更旧版本。',
    '',
    '## 恢复/撤销（manifest 回注；dev77 R5 F-38）',
    '- 自动入口：工具 `superagent_archive` 的 `action=restore`（仅秘书面；`action` 缺省 `list` 只读列归档，`restore` 缺省 `dryRun:true`）',
    '  —— 先 dryRun 校验 manifest 完整性（path/sha256/bytes/movedFrom）+ 逐行 可回注/已存在/冲突，确认后显式 `dryRun:false` 才回注。',
    '- 回注口径：只把 `ledger/*.json` 里的行**加回** state 对应集合（只加缺失行，不覆盖现行行）——',
    '  ⛔ 不覆盖账本现行行（冲突跳过并报告）、⛔ 不删/不改归档文件、幂等（重复 apply restored=0）；完整性失败 ⇒ 整批不写。',
    '- events / evidence / 存档下沉件三类归档文件不在自动回注面：按 manifest 的 `path`/`movedFrom` 人工搬回（见下「回滚步骤」）。',
    '',
    '## 回滚步骤（自动回注失败时的人工兜底）',
    '1. 先**退出 DSH / 停插件**（保证账本单写者）；',
    '2. 备份当前 `.superagent/state.json` 与 `.superagent/events.jsonl`；',
    '3. 账本行：把 `ledger/*.json` 里的 `rows` 按 `id`（票/链）或原字段合并回 `state.json` 对应集合；',
    '4. 事件：把 `events/events-*.jsonl` 的行按时间顺序插回 `events.jsonl`（或替换当前文件）；',
    '5. 证据：把 `evidence/<目录名>/` 移回 `.superagent/tmp/<目录名>/`；',
    '6. 重启 DSH，面板计数会重新包含回灌行。',
    '   ⚠️ 回滚必须停机人工做：插件运行期**只允许经 withState 写账本**（铁律），不要热改 state.json。',
    '',
    '## 注意',
    '- 本目录由插件生成；旧数据在此**保留 N 天**（`settings.artifactRetentionDays`），之后由产物保留机制按**条目**永久清理：',
    '  删除前落 dryRun 清单 + purge manifest(path/sha256/bytes) + 审计事件到 `artifact-retention/audit/`；',
    '  ⛔ 不删日期目录（空目录/README 保留）；回收站会话条目由 session-cleanup purge 逐条删除（手动 purge 仍需二次确认）。',
    '- `manifest.json` 的 `files[].path` 均为 workspace 相对路径（便于搬工作区后追溯）。',
    '',
  ].join('\n')
}

const ROOT_README = [
  '# .superagent/归档 —— 账本全量归档（dev64）',
  '',
  '- 每个日期一个子目录 `<YYYY-MM-DD>/`，内含 `manifest.json` / `README.md` / 按 scope 归档的数据。',
  '- 规则：本模块**只移不删**；同名冲突加后缀；重复执行幂等（不重复搬）。',
  '- 保留期清理（dev87 R8/H1）：满 N 天后由 artifact-retention **逐条目**永久删除（⛔ 不删日期目录；删除清单见 `artifact-retention/audit/`）。',
  '- 与 `.superagent/archive/`（dev50 英文目录，agents-cleanup 既有归档）**并存**，互不迁移。',
  '- 入口：工具 `superagent_archive`（`action=apply`）/ 看板 action `archive.run`（dryRun 缺省 true；apply 需显式确认）。',
  '- 恢复/撤销（dev77 R5 F-38）：工具 `superagent_archive` 的 `action=restore`（仅秘书面；manifest 回注，缺省只读/dryRun，apply 需显式）；',
  '  ⛔ 恢复只加缺失行、不覆盖现行行、不删归档文件。',
  '- 同日多 writer（dev77 R5 F-39 文档化）：根 `manifest.json` 只覆盖账本归档的文件；`memory-backup/` 等子目录由各自 writer 写、',
  '  归属各自 manifest/命名规则 ⇒ **日期目录无根 manifest ≠ 数据缺失**（详见各日期 README「同日归档策略」）。',
  '',
].join('\n')

/** 读 manifest（缺失/损坏 ⇒ 空骨架；永不抛）。 */
async function readManifestSafe(workspace, date, deps = {}) {
  const path = ledgerArchiveManifestPathOf(workspace, date)
  const doc = await readJsonSafe(path, deps)
  if (isObject(doc)) {
    return {
      ...doc,
      schemaVersion: LEDGER_ARCHIVE_SCHEMA_VERSION,
      date: textOf(doc.date) || textOf(date),
      runs: Array.isArray(doc.runs) ? doc.runs : [],
      files: Array.isArray(doc.files) ? doc.files : [],
    }
  }
  return {
    schemaVersion: LEDGER_ARCHIVE_SCHEMA_VERSION,
    writer: LEDGER_ARCHIVE_WRITER,
    date: textOf(date) || localDateOf(new Date()),
    createdAt: new Date().toISOString(),
    runs: [],
    files: [],
  }
}

/** 追加 run 到 manifest（0 文件且无 state 变化的 run 不写 ⇒ 幂等不产生空 run）。 */
async function appendManifestRun(workspace, date, run, deps = {}) {
  const manifest = await readManifestSafe(workspace, date, deps)
  manifest.updatedAt = new Date().toISOString()
  manifest.runs = [...manifest.runs, run].slice(-200)
  manifest.files = [...manifest.files, ...run.files].slice(-5000)
  await mkdirp(ledgerArchiveDateDirOf(workspace, date), deps)
  await atomicWriteText(ledgerArchiveManifestPathOf(workspace, date), `${JSON.stringify(manifest, null, 2)}\n`, deps)
  return { ok: true, manifestPath: ledgerArchiveManifestPathOf(workspace, date), runs: manifest.runs.length, files: manifest.files.length }
}

/** 写 README（内容不变 ⇒ 不重写；幂等）。 */
async function ensureReadme(workspace, date, deps = {}) {
  const result = { dateReadme: null, rootReadme: null }
  try {
    const datePath = ledgerArchiveReadmePathOf(workspace, date)
    const dateWanted = readmeTextOf(date)
    if ((await readFileTextSafe(datePath, deps)) !== dateWanted) {
      await mkdirp(ledgerArchiveDateDirOf(workspace, date), deps)
      await atomicWriteText(datePath, dateWanted, deps)
    }
    result.dateReadme = datePath
  } catch {
    result.dateReadme = null
  }
  try {
    const rootPath = join(ledgerArchiveRootOf(workspace), LEDGER_ARCHIVE_README_NAME)
    if ((await readFileTextSafe(rootPath, deps)) !== ROOT_README) {
      await mkdirp(ledgerArchiveRootOf(workspace), deps)
      await atomicWriteText(rootPath, ROOT_README, deps)
    }
    result.rootReadme = rootPath
  } catch {
    result.rootReadme = null
  }
  return result
}

/** 读归档历史（只读；看板 `archiveHistory` 数据源，不重载 state，cap 默认 50）。 */
export async function listArchiveHistory(workspace, options = {}) {
  const ws = textOf(workspace)
  const cap = Number.isInteger(options.cap) && options.cap > 0 ? options.cap : 50
  const deps = isObject(options.deps) ? options.deps : {}
  if (ws === '') return []
  const root = ledgerArchiveRootOf(ws)
  const names = await listDirSafe(root, deps)
  const rows = []
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue
    const manifestPath = join(root, name, LEDGER_ARCHIVE_MANIFEST_NAME)
    const manifest = await readJsonSafe(manifestPath, deps)
    if (!isObject(manifest)) continue
    const files = (Array.isArray(manifest.files) ? manifest.files : []).filter(isObject)
    const scopes = new Set()
    for (const run of Array.isArray(manifest.runs) ? manifest.runs : []) {
      if (isObject(run) && textOf(run.scope) !== '') scopes.add(textOf(run.scope))
    }
    for (const file of files) if (textOf(file.scope) !== '') scopes.add(textOf(file.scope))
    rows.push({
      date: name,
      scope: scopes.size > 0 ? [...scopes].sort().join(',') : null,
      scopes: [...scopes].sort(),
      files: files.length,
      bytes: files.reduce((sum, file) => sum + (Number.isFinite(file.bytes) ? file.bytes : 0), 0),
      runs: Array.isArray(manifest.runs) ? manifest.runs.length : 0,
      manifestPath: relPathOf(ws, manifestPath),
      updatedAt: textOf(manifest.updatedAt) || null,
    })
  }
  rows.sort((left, right) => right.date.localeCompare(left.date))
  return rows.slice(0, cap)
}

// ---------------------------------------------------------------------------
// 恢复 / 撤销（manifest 回注）—— 早期版本 R5
//
// 设计（只读工具面优先）：
//  - `listLedgerArchives`：只读列出归档日期与账本文件/行数（零写入；工具 action 缺省=list）；
//  - `planLedgerRestore`：只读规划——校验 manifest 完整性（path/sha256/bytes/movedFrom）、
// 逐文件重算 sha256/bytes、逐行判定 可回注/已存在/冲突/非法（零写入；工具 restore 缺省 dryRun=true）；
//  - `runLedgerRestore`：显式 dryRun:false 才回注——只经 deps.withState 把缺失行**加回** state
//    （已存在/冲突行不覆盖；归档目录文件**只读不删**）；幂等；fail-soft（完整性失败 ⇒ 整批不写）。
// 口径：归档 manifest 是唯一权威（manifest 完整 ⇒ 可回注）；events/环境证据不在本恢复面（见 README）。
// ---------------------------------------------------------------------------

/** 日期目录 manifest 里的条目是否账本 scope 文件（manifest 可能同日含 events/archives/evidence 条目）。 */
function isLedgerManifestEntry(row) {
  if (!isObject(row)) return false
  const path = textOf(row.path)
  if (path === '') return false
  if (textOf(row.scope) === 'ledger') return true
  if (path.includes('/ledger/')) return true
  return textOf(row.rule).startsWith('ledger-')
}

/** 点分集合读取（如 `watchdog.dismissed`）。 */
function collectionOf(state, collection) {
  let current = isObject(state) ? state : {}
  for (const part of textOf(collection).split('.')) {
    if (!isObject(current)) return undefined
    current = current[part]
  }
  return current
}

/** 集合归一视图（map ⇒ {}；array ⇒ []；snapshot ⇒ undefined）。 */
function collectionViewOf(state, target) {
  const current = collectionOf(state, target.collection)
  if (target.mode === 'map') return isObject(current) ? current : {}
  if (target.mode === 'array') return Array.isArray(current) ? current : []
  return undefined
}

/** 判断一行在 live state 中的状态（restorable/existing/conflict/invalid）。 */
function restoreRowStateOf(state, target, item) {
  const key = target.keyOf(item)
  if (key === '') return 'invalid'
  // snapshot 条目形状 = { key, row, rule }（回注 body 是 item.row）；行种类形状 = row 本体。
  const row = target.mode === 'snapshot' && isObject(item?.row) ? item.row : item
  if (target.mode === 'snapshot') {
    const current = isObject(state) ? state[key] : undefined
    if (current === undefined) return 'restorable'
    return shaOfRow(current) === shaOfRow(row) ? 'existing' : 'conflict'
  }
  const view = collectionViewOf(state, target)
  if (target.mode === 'map') {
    const current = isObject(view) ? view[key] : undefined
    if (current === undefined) return 'restorable'
    return shaOfRow(current) === shaOfRow(row) ? 'existing' : 'conflict'
  }
  const current = Array.isArray(view) ? view.find((candidate) => isObject(candidate) && target.keyOf(candidate) === key) : undefined
  if (current === undefined) return 'restorable'
  return shaOfRow(current) === shaOfRow(row) ? 'existing' : 'conflict'
}

/** 把一行加回 live state（只加不覆盖；返回是否新增）。 */
function addRestoreRowToState(live, target, item) {
  const key = target.keyOf(item)
  if (key === '') return false
  if (!isObject(live)) return false
  if (target.mode === 'snapshot') {
    const row = isObject(item?.row) ? item.row : item
    if (live[key] === undefined) { live[key] = row; return true }
    return false
  }
  const row = item
  if (target.mode === 'map') {
    if (!isObject(live[target.collection])) live[target.collection] = {}
    if (live[target.collection][key] === undefined) { live[target.collection][key] = row; return true }
    return false
  }
  const parts = textOf(target.collection).split('.')
  let current = live
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]
    if (index === parts.length - 1) {
      if (!Array.isArray(current[part])) current[part] = []
      current[part].push(row)
      return true
    }
    if (!isObject(current[part])) current[part] = {}
    current = current[part]
  }
  return false
}

/** manifest 条目的完整性检查（path/sha256/bytes/movedFrom 均为回注必需；缺失即完整性失败）。 */
function manifestEntryCompletenessOf(entry) {
  const missing = []
  if (textOf(entry.path) === '') missing.push('path')
  if (!/^[0-9a-f]{64}$/i.test(textOf(entry.sha256))) missing.push('sha256')
  if (!Number.isFinite(entry.bytes) || entry.bytes < 0) missing.push('bytes')
  if (textOf(entry.movedFrom) === '') missing.push('movedFrom')
  return { complete: missing.length === 0, missing }
}

/** 解析归档数据文件 payload ⇒ 回注行（row 种类）或快照项（snapshot 种类）；失败 ⇒ null。 */
function restoreRowsOfPayload(kind, payload) {
  // 早期版本 / F9-C R4：只认自有键（归档 payload 的 kind 为 `constructor` 等原型键 ⇒ 不当作合法种类）。
  const target = Object.hasOwn(LEDGER_RESTORE_TARGETS, kind) ? LEDGER_RESTORE_TARGETS[kind] : undefined
  if (target === undefined || !isObject(payload)) return null
  if (target.mode === 'snapshot') {
    const entries = Array.isArray(payload.entries) ? payload.entries : []
    const rows = entries
      .filter((entry) => isObject(entry) && isObject(entry.row) && textOf(entry.key) !== '')
      .map((entry) => ({ key: textOf(entry.key), row: entry.row, rule: textOf(entry.rule) }))
    return { target, rows }
  }
  const rows = (Array.isArray(payload.rows) ? payload.rows : []).filter((row) => isObject(row))
  return { target, rows }
}

/**
 * 只读列出 `.superagent/归档/<date>/` 的账本归档（工具 action=list；零写入）。
 * 返回新→旧：date / manifestPath / manifestPresent / runs / ledgerFiles / rows / bytes / files 清单。
 */
export async function listLedgerArchives(workspace, options = {}) {
  const ws = textOf(workspace)
  const deps = isObject(options.deps) ? options.deps : {}
  const cap = Number.isInteger(options.cap) && options.cap > 0 ? options.cap : 50
  const onlyDate = textOf(options.date)
  if (ws === '') return []
  const root = ledgerArchiveRootOf(ws)
  const names = await listDirSafe(root, deps)
  const rows = []
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(name)) continue
    if (onlyDate !== '' && name !== onlyDate) continue
    const manifestPath = join(root, name, LEDGER_ARCHIVE_MANIFEST_NAME)
    const manifest = await readJsonSafe(manifestPath, deps)
    const entries = ledgerEntriesOfManifest(manifest)
    let rowCount = 0
    let bytes = 0
    const files = []
    for (const entry of entries) {
      const completeness = manifestEntryCompletenessOf(entry)
      const rel = textOf(entry.path)
      const absolute = join(ws, rel.split('/').join('\\'))
      const payload = completeness.complete && isInsideWorkspace(ws, absolute) ? await readJsonSafe(absolute, deps) : undefined
      const parsed = isObject(payload) ? restoreRowsOfPayload(textOf(payload.kind), payload) : null
      const count = parsed === null ? 0 : parsed.rows.length
      rowCount += count
      if (Number.isFinite(entry.bytes)) bytes += entry.bytes
      files.push({ path: rel, sha256: textOf(entry.sha256) || null, bytes: Number.isFinite(entry.bytes) ? entry.bytes : null, movedFrom: textOf(entry.movedFrom) || null, complete: completeness.complete, rows: count, present: payload !== undefined })
    }
    rows.push({
      date: name,
      manifestPath: relPathOf(ws, manifestPath),
      manifestPresent: isObject(manifest),
      runs: isObject(manifest) && Array.isArray(manifest.runs) ? manifest.runs.length : 0,
      updatedAt: isObject(manifest) ? (textOf(manifest.updatedAt) || null) : null,
      ledgerFiles: entries.length,
      rows: rowCount,
      bytes,
      files,
    })
  }
  rows.sort((left, right) => right.date.localeCompare(left.date))
  return rows.slice(0, cap)
}

/** manifest 去重（同 path 多次 run 重复登记 ⇒ 取最新一条；sha 不一致 ⇒ 标记冲突）。 */
function ledgerEntriesOfManifest(manifest) {
  const entries = (Array.isArray(manifest?.files) ? manifest.files : []).filter((row) => isLedgerManifestEntry(row))
  const byPath = new Map()
  for (const entry of entries) {
    const path = textOf(entry.path)
    const existing = byPath.get(path)
    // 同一 path 多次 run（文件内容确定性 ⇒ sha 应一致）；sha 不同 ⇒ 保留全部条目让完整性检查报错。
    if (existing === undefined) byPath.set(path, [])
    byPath.get(path).push(entry)
  }
  const out = []
  for (const versions of byPath.values()) {
    const shas = new Set(versions.map((entry) => textOf(entry.sha256)))
    out.push(shas.size <= 1 ? versions[versions.length - 1] : { ...versions[versions.length - 1], sha256: '__conflict__' })
  }
  return out
}

/**
 * 只读规划恢复（dryRun；零写入）。校验 manifest 完整性 + 归档文件 sha256/bytes + 逐行状态。
 * @param {{workspace:string, date:string, deps?:object}} input
 */
export async function planLedgerRestore(input = {}) {
  const workspace = textOf(input.workspace)
  const date = textOf(input.date)
  const deps = isObject(input.deps) ? input.deps : {}
  const result = {
    ok: true,
    dryRun: true,
    workspace,
    date,
    archiveDir: null,
    manifestPath: null,
    manifestPresent: false,
    runs: 0,
    files: [],
    integrity: { checked: 0, verified: 0, failed: 0, complete: true, failures: [] },
    counts: { files: 0, rows: 0, restorable: 0, existing: 0, conflicts: 0, invalid: 0 },
    pending: {},
    conflicts: [],
    notes: [],
  }
  try {
    if (workspace === '') return { ...result, ok: false, code: 'archive/no-workspace', message: 'workspace is required' }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { ...result, ok: false, code: 'archive/restore-invalid-date', message: '`date` 必须是 YYYY-MM-DD（归档日期目录）' }
    }
    result.archiveDir = relPathOf(workspace, ledgerArchiveDateDirOf(workspace, date))
    result.manifestPath = relPathOf(workspace, ledgerArchiveManifestPathOf(workspace, date))
    const manifest = await readJsonSafe(ledgerArchiveManifestPathOf(workspace, date), deps)
    if (!isObject(manifest)) {
      return { ...result, ok: false, code: 'archive/restore-no-manifest', message: '该日期目录没有 manifest.json（无账本归档可回注；memory-backup 等其它 writer 不在本恢复面，见 README「同日归档策略」）' }
    }
    result.manifestPresent = true
    result.runs = Array.isArray(manifest.runs) ? manifest.runs.length : 0
    const entries = ledgerEntriesOfManifest(manifest)
    result.counts.files = entries.length
    if (entries.length === 0) {
      result.notes.push('该日期 manifest 无账本 scope 条目（可能只归档了 events/archives/evidence 或属其它 writer）')
      return result
    }
    const state = typeof deps.readState === 'function' ? await deps.readState(workspace) : await defaultReadState(workspace)
    for (const entry of entries) {
      const completeness = manifestEntryCompletenessOf(entry)
      const file = {
        path: textOf(entry.path),
        sha256: textOf(entry.sha256) || null,
        bytes: Number.isFinite(entry.bytes) ? entry.bytes : null,
        movedFrom: textOf(entry.movedFrom) || null,
        rule: textOf(entry.rule),
        kind: null,
        collection: null,
        state: 'pending',
        rows: 0,
        restorable: 0,
        existing: 0,
        conflicts: 0,
        invalid: 0,
      }
      result.files.push(file)
      result.integrity.checked += 1
      if (!completeness.complete) {
        file.state = 'manifest-incomplete'
        result.integrity.failed += 1
        result.integrity.failures.push({ path: file.path, code: 'archive/restore-manifest-incomplete', missing: completeness.missing })
        continue
      }
      const absolute = join(workspace, file.path.split('/').join('\\'))
      if (!isInsideWorkspace(workspace, absolute)) {
        file.state = 'outside-workspace'
        result.integrity.failed += 1
        result.integrity.failures.push({ path: file.path, code: 'archive/restore-outside-workspace' })
        continue
      }
      const digest = await digestFileOf(absolute, deps)
      if (digest === null) {
        file.state = 'missing'
        result.integrity.failed += 1
        result.integrity.failures.push({ path: file.path, code: 'archive/restore-file-missing' })
        continue
      }
      if (digest.sha256 !== file.sha256) {
        file.state = 'sha-mismatch'
        result.integrity.failed += 1
        result.integrity.failures.push({ path: file.path, code: 'archive/restore-sha-mismatch', expected: file.sha256, actual: digest.sha256 })
        continue
      }
      if (digest.bytes !== file.bytes) {
        file.state = 'bytes-mismatch'
        result.integrity.failed += 1
        result.integrity.failures.push({ path: file.path, code: 'archive/restore-bytes-mismatch', expected: file.bytes, actual: digest.bytes })
        continue
      }
      const payload = await readJsonSafe(absolute, deps)
      const kind = isObject(payload) ? textOf(payload.kind) : ''
      const parsed = isObject(payload) ? restoreRowsOfPayload(kind, payload) : null
      if (parsed === null) {
        file.state = 'unsupported'
        result.integrity.failed += 1
        result.integrity.failures.push({ path: file.path, code: 'archive/restore-unsupported-kind', kind })
        continue
      }
      result.integrity.verified += 1
      file.state = 'verified'
      file.kind = kind
      file.collection = parsed.target.collection
      file.rows = parsed.rows.length
      result.counts.rows += parsed.rows.length
      for (const row of parsed.rows) {
        const rowState = restoreRowStateOf(state, parsed.target, row)
        const countKey = rowState === 'restorable' ? 'restorable' : rowState === 'existing' ? 'existing' : rowState === 'conflict' ? 'conflicts' : 'invalid'
        file[countKey] += 1
        result.counts[countKey] += 1
        if (rowState === 'restorable') {
          const key = parsed.target.keyOf(row)
          if (!Array.isArray(result.pending[parsed.target.collection])) result.pending[parsed.target.collection] = []
          if (result.pending[parsed.target.collection].length < 200) result.pending[parsed.target.collection].push(key)
        } else if (rowState === 'conflict') {
          if (result.conflicts.length < 200) result.conflicts.push({ kind, collection: parsed.target.collection, key: parsed.target.keyOf(row), path: file.path })
        }
      }
    }
    result.integrity.complete = result.integrity.failed === 0
    if (!result.integrity.complete) {
      result.ok = false
      result.code = 'archive/restore-integrity-failed'
      result.message = '归档 manifest/文件完整性校验未通过（fail-closed：apply 将整批不写；明细见 integrity.failures）'
      result.notes.push('完整性失败 ⇒ 不允许 apply（防把损坏/不完整数据回注账本）；先人工核对归档文件或修复 manifest')
    }
    if (result.counts.conflicts > 0) result.notes.push(`存在 ${result.counts.conflicts} 行与账本现行内容冲突 ⇒ apply 默认跳过（不覆盖现行行；清单见 conflicts）`)
    if (result.counts.invalid > 0) result.notes.push(`存在 ${result.counts.invalid} 行缺稳定键/非法 ⇒ 跳过（不猜测回注）`)
    return result
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 按 v1 行规划恢复）。
    if (isSchemaGateErrorOf(error)) return { ...result, ok: false, code: error.code, ...schemaBlockedFieldsOf(error) }
    return { ...result, ok: false, code: 'archive/restore-plan-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 恢复/回注执行（dryRun 缺省 true；apply 需显式 dryRun:false）。
 * - 先 plan 校验（完整性失败 ⇒ 整批不写）；apply 在 withState 事务内**重新判定并只加缺失行**；
 * - 已存在/冲突行不覆盖（幂等：第二次 apply restored=0）；归档文件只读不删；
 * - 审计事件 `archive/restore`（apply 且 restored>0 才写）。
 * @param {{workspace:string, date:string, dryRun?:boolean, now?:Date|string|number|Function, deps?:object}} input
 */
export async function runLedgerRestore(input = {}) {
  const workspace = textOf(input.workspace)
  const date = textOf(input.date)
  const dryRun = input.dryRun !== false
  const deps = archiveDepsOf(isObject(input.deps) ? input.deps : {})
  const at = nowDateOf(input.now).toISOString()
  const plan = await planLedgerRestore({ workspace, date, deps })
  const result = {
    ...plan,
    dryRun,
    applied: false,
    restored: 0,
    idempotent: false,
    restoredIds: {},
    skipped: { conflicts: [], invalid: [] },
    audit: false,
    at,
  }
  if (plan.ok !== true) return result
  if (dryRun === true) {
    result.notes.push('dryRun：只出恢复清单，未写任何 state（apply 传 dryRun:false）')
    return result
  }
  const counts = plan.counts
  if (counts.restorable === 0) {
    result.idempotent = true
    result.notes.push(counts.existing > 0 ? '幂等：可回注行均已存在（restored=0）' : '无可回注行（restored=0）')
    return result
  }
  // apply：事务内重读归档文件并按 live state 重新判定（只加缺失行；⛔ 不覆盖现行行）。
  const verified = plan.files.filter((file) => file.state === 'verified')
  const loads = []
  for (const file of verified) {
    const absolute = join(workspace, file.path.split('/').join('\\'))
    const payload = await readJsonSafe(absolute, deps)
    const parsed = isObject(payload) ? restoreRowsOfPayload(textOf(payload.kind), payload) : null
    if (parsed !== null) loads.push({ file, parsed })
  }
  try {
    const outcome = await deps.withState(workspace, (live) => {
      const restoredIds = {}
      let restored = 0
      const conflicts = []
      const invalid = []
      for (const { file, parsed } of loads) {
        for (const row of parsed.rows) {
          const rowState = restoreRowStateOf(live, parsed.target, row)
          const key = parsed.target.keyOf(row)
          if (rowState === 'restorable') {
            if (addRestoreRowToState(live, parsed.target, row)) {
              restored += 1
              const list = Array.isArray(restoredIds[parsed.target.collection]) ? restoredIds[parsed.target.collection] : []
              if (list.length < 200) list.push(key)
              restoredIds[parsed.target.collection] = list
            }
          } else if (rowState === 'conflict') {
            if (conflicts.length < 200) conflicts.push({ collection: parsed.target.collection, key, path: file.path })
          } else if (rowState === 'invalid') {
            if (invalid.length < 200) invalid.push({ collection: parsed.target.collection, key, path: file.path })
          }
        }
      }
      return { restored, restoredIds, conflicts, invalid }
    })
    result.restored = Number.isFinite(outcome?.restored) ? outcome.restored : 0
    result.restoredIds = isObject(outcome?.restoredIds) ? outcome.restoredIds : {}
    result.skipped.conflicts = Array.isArray(outcome?.conflicts) ? outcome.conflicts : []
    result.skipped.invalid = Array.isArray(outcome?.invalid) ? outcome.invalid : []
    result.applied = result.restored > 0
    result.idempotent = result.restored === 0
    result.stateApplied = result.applied
    if (result.restored === 0) {
      result.notes.push('幂等：事务内复核后可回注行均已存在（restored=0；可能被并发写入）')
      return result
    }
    result.notes.push(`已回注 ${result.restored} 行到账本（只加不删；归档目录文件未改动）`)
    try {
      if (typeof deps.appendEvent === 'function') {
        await deps.appendEvent(workspace, {
          kind: LEDGER_RESTORE_EVENT,
          date,
          dryRun: false,
          restored: result.restored,
          collections: Object.keys(result.restoredIds),
          conflicts: result.skipped.conflicts.length,
          invalid: result.skipped.invalid.length,
          manifestPath: result.manifestPath,
          at,
        })
        result.audit = true
      }
    } catch {
      result.audit = false
    }
    return result
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code（withState 读事务被版本闸拒绝，账本零写入）。
    if (isSchemaGateErrorOf(error)) return { ...result, ok: false, code: error.code, ...schemaBlockedFieldsOf(error) }
    return {
      ...result,
      ok: false,
      code: 'archive/restore-state-write-failed',
      message: `回注事务失败，账本未被破坏（withState 原子；可重试）：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

// ---------------------------------------------------------------------------
// 主入口
// ---------------------------------------------------------------------------

/** 默认 deps（工具/看板可覆盖注入；测试可完全 fake）。 */
function archiveDepsOf(extra = {}) {
  return {
    readState: defaultReadState,
    withState: defaultWithState,
    appendEvent: defaultAppendEvent,
    ...extra,
  }
}

function emptyCounts() {
  return {
    tickets: 0,
    chains: 0,
    followups: 0,
    escalations: 0,
    watchdogDismissed: 0,
    managers: 0,
    compressionDelegations: 0,
    snapshots: 0,
    stateRows: 0,
    ledgerFiles: 0,
    eventsLines: 0,
    eventFiles: 0,
    archives: 0,
    evidenceDirs: 0,
    evidenceFiles: 0,
    files: 0,
    bytes: 0,
  }
}

/** 内部文件条目 → 对外规范条目（manifest 与工具/看板共用）。 */
function publicFileOf(entry, scopeName) {
  const row = {
    path: textOf(entry.path),
    movedFrom: textOf(entry.movedFrom),
    sha256: textOf(entry.sha256) || null,
    bytes: Number.isFinite(entry.bytes) ? entry.bytes : null,
    source: Array.isArray(entry.source) ? entry.source.map(textOf).filter((item) => item !== '') : (textOf(entry.source) !== '' ? [textOf(entry.source)] : []),
    rule: textOf(entry.rule),
    scope: scopeName,
    planned: entry.planned === true,
  }
  if (Number.isFinite(entry.files)) row.files = entry.files
  if (entry.filesTruncated === true) row.filesTruncated = true
  if (Array.isArray(entry.perFile)) row.perFile = entry.perFile.slice(0, MAX_EVIDENCE_MANIFEST_FILES)
  return row
}

/**
 * 执行归档（dryRun 默认 true；永不抛）。
 *
 * @param {{workspace:string, scope?:string, before?:string, keepRecent?:number, dryRun?:boolean,
 *   batchCutoff?:string, now?:Date|string|number|Function, minKeep?:object, eventsKeepDays?:number,
 *   eventsKeepLines?:number, deps?:object}} input
 */
export async function runArchive(input = {}) {
  const workspace = textOf(input.workspace)
  const scope = textOf(input.scope) || DEFAULT_LEDGER_ARCHIVE_SCOPE
  const dryRun = input.dryRun !== false
  const deps = archiveDepsOf(isObject(input.deps) ? input.deps : {})
  const now = nowDateOf(input.now)
  const date = localDateOf(now)
  const at = now.toISOString()
  const runId = `run-${date.replace(/-/g, '')}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
  const aggregate = {
    files: [],
    failures: [],
    counts: emptyCounts(),
    stateApplied: false,
    skipped: { ticketChainRetained: [], evidence: [], archives: [] },
    notes: [],
  }
  const result = {
    ok: true,
    dryRun,
    idempotent: false,
    workspace,
    scope,
    runId,
    date,
    at,
    archiveDir: relPathOf(workspace, ledgerArchiveDateDirOf(workspace, date)),
    manifestPath: relPathOf(workspace, ledgerArchiveManifestPathOf(workspace, date)),
    readmePath: relPathOf(workspace, ledgerArchiveReadmePathOf(workspace, date)),
    cutoff: null,
    counts: aggregate.counts,
    files: [],
    failures: aggregate.failures,
    skipped: aggregate.skipped,
    stateApplied: false,
    notes: aggregate.notes,
    manifestWritten: false,
    audit: false,
  }
  try {
    if (workspace === '') return { ...result, ok: false, code: 'archive/no-workspace', message: 'workspace is required' }
    if (!LEDGER_ARCHIVE_SCOPES.includes(scope)) {
      return { ...result, ok: false, code: 'archive/invalid-scope', message: `scope 必须是 ${LEDGER_ARCHIVE_SCOPES.join('/')} 之一` }
    }
    const cutoff = cutoffOf({ now, before: input.before, keepRecent: input.keepRecent, batchCutoff: input.batchCutoff })
    if (cutoff.ok !== true) return { ...result, ok: false, code: cutoff.code, message: cutoff.message }
    result.cutoff = {
      iso: cutoff.cutoffIso,
      source: cutoff.source,
      keepRecentDays: cutoff.keepRecentDays,
      batchCutoff: cutoff.batchCutoffIso ?? null,
    }
    const scopes = scope === 'all' ? ['ledger', 'events', 'archives', 'evidence'] : [scope]

    for (const current of scopes) {
      try {
        const ctx = { workspace, date, at, now, runId, dryRun, cutoff, deps, input }
        const outcome = current === 'ledger'
          ? await runLedgerScope(ctx)
          : current === 'events'
            ? await runEventsScope(ctx)
            : current === 'archives'
              ? await runArchivesScope(ctx)
              : await runEvidenceScope(ctx)
        if (isObject(outcome) !== true) continue
        for (const file of Array.isArray(outcome.files) ? outcome.files : []) aggregate.files.push(publicFileOf(file, current))
        for (const failure of Array.isArray(outcome.failures) ? outcome.failures : []) aggregate.failures.push(failure)
        for (const [key, value] of Object.entries(isObject(outcome.counts) ? outcome.counts : {})) {
          if (Number.isFinite(value) && Object.prototype.hasOwnProperty.call(aggregate.counts, key)) aggregate.counts[key] += value
        }
        if (outcome.stateApplied === true) aggregate.stateApplied = true
        if (current === 'ledger' && isObject(outcome.skipped)) {
          aggregate.skipped.ticketChainRetained = Array.isArray(outcome.skipped.ticketChainRetained) ? outcome.skipped.ticketChainRetained : []
        } else if (Array.isArray(outcome.skipped)) {
          aggregate.skipped[current === 'archives' ? 'archives' : current] = outcome.skipped
        }
        if (Array.isArray(outcome.notes)) aggregate.notes.push(...outcome.notes)
      } catch (error) {
        aggregate.failures.push({ scope: current, code: 'archive/scope-failed', message: String(error) })
      }
    }
    aggregate.counts.files = aggregate.files.length
    aggregate.counts.bytes = aggregate.files.reduce((sum, file) => sum + (Number.isFinite(file.bytes) ? file.bytes : 0), 0)

    const hasWork = aggregate.files.length > 0 || aggregate.stateApplied === true
    if (dryRun !== true && hasWork) {
      try {
        const readmes = await ensureReadme(workspace, date, deps)
        result.readmePaths = {
          date: readmes.dateReadme === null ? null : relPathOf(workspace, readmes.dateReadme),
          root: readmes.rootReadme === null ? null : relPathOf(workspace, readmes.rootReadme),
        }
      } catch (error) {
        aggregate.failures.push({ scope: 'readme', code: 'archive/readme-failed', message: String(error) })
      }
      const runEntry = {
        runId,
        scope,
        startedAt: at,
        finishedAt: new Date().toISOString(),
        dryRun: false,
        cutoff: result.cutoff,
        counts: { ...aggregate.counts },
        stateApplied: aggregate.stateApplied,
        files: aggregate.files,
        failures: aggregate.failures,
      }
      try {
        await appendManifestRun(workspace, date, runEntry, deps)
        result.manifestWritten = true
      } catch (error) {
        aggregate.failures.push({ scope: 'manifest', code: 'archive/manifest-failed', message: String(error) })
        result.manifestWritten = false
      }
      try {
        if (typeof deps.appendEvent === 'function') {
          await deps.appendEvent(workspace, {
            kind: LEDGER_ARCHIVE_EVENT,
            scope,
            runId,
            date,
            dryRun: false,
            counts: { ...aggregate.counts },
            bytes: aggregate.counts.bytes,
            stateApplied: aggregate.stateApplied,
            failed: aggregate.failures.length,
            manifestPath: result.manifestPath,
            at,
          })
          result.audit = true
        }
      } catch {
        result.audit = false
      }
    }
    result.stateApplied = aggregate.stateApplied
    result.files = aggregate.files.slice(0, MAX_RESULT_FILES)
    if (aggregate.files.length > MAX_RESULT_FILES) result.filesTruncated = aggregate.files.length - MAX_RESULT_FILES
    result.ok = aggregate.failures.length === 0
    result.idempotent = dryRun !== true && hasWork === false
    if (result.idempotent) result.notes.push('幂等：无可归档内容（已归档或不满足保留策略阈值），未产生搬运/manifest run')
    if (dryRun === true) result.notes.push('dryRun：只出清单，未写任何文件/state（apply 传 dryRun:false，看板 apply 还需 confirm:true）')
    if (aggregate.failures.length > 0) {
      result.code = aggregate.failures[0].code
      result.message = `${aggregate.failures.length} 个失败（账本未被破坏；明细见 failures）`
    }
    return result
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 按 v1 行归档）。
    if (isSchemaGateErrorOf(error)) return { ...result, ok: false, code: error.code, ...schemaBlockedFieldsOf(error) }
    return { ...result, ok: false, code: 'archive/internal', message: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// scope: ledger
// ---------------------------------------------------------------------------

async function runLedgerScope(ctx) {
  const { workspace, date, at, dryRun, cutoff, deps, input } = ctx
  const outcome = { ok: true, files: [], failures: [], counts: {}, skipped: { ticketChainRetained: [] }, stateApplied: false, notes: [] }
  const state = typeof deps.readState === 'function' ? await deps.readState(workspace) : {}
  const plan = planLedgerArchive(state, { cutoffMs: cutoff.cutoffMs, minKeep: input.minKeep })
  outcome.skipped.ticketChainRetained = plan.skipped.ticketChainRetained
  outcome.counts = {
    tickets: plan.counts.tickets,
    chains: plan.counts.chains,
    followups: plan.counts.followups,
    escalations: plan.counts.escalations,
    watchdogDismissed: plan.counts.watchdogDismissed,
    managers: plan.counts.managers,
    compressionDelegations: plan.counts.compressionDelegations,
    snapshots: plan.counts.snapshots,
    stateRows: plan.total,
  }
  const ledgerFiles = ledgerArchiveFilesOf(plan, at)
  outcome.counts.ledgerFiles = ledgerFiles.length
  if (plan.total === 0) return outcome
  const dir = join(ledgerArchiveDateDirOf(workspace, date), 'ledger')

  if (dryRun === true) {
    for (const file of ledgerFiles) {
      const content = `${JSON.stringify(file.payload, null, 2)}\n`
      const digest = digestOf(content)
      outcome.files.push({
        path: relPathOf(workspace, join(dir, file.name)),
        movedFrom: 'state',
        sha256: digest.sha256,
        bytes: digest.bytes,
        source: file.source,
        rule: file.rule,
        planned: true,
      })
    }
    return outcome
  }

  // apply：先落归档文件（可恢复线索），再 withState 摘除 + 落指针（失败保留文件、state 不动）。
  const written = []
  for (const file of ledgerFiles) {
    try {
      const content = `${JSON.stringify(file.payload, null, 2)}\n`
      const entry = await writeArchiveContentFile({
        workspace,
        dir,
        baseName: textOf(file.name).split('/').pop().replace(/\.json$/, ''),
        ext: '.json',
        content,
        deps,
        source: file.source,
        rule: file.rule,
        movedFrom: 'state',
      })
      if (entry.ok !== true) {
        outcome.failures.push({ scope: 'ledger', code: 'archive/write-failed', file: file.name, message: textOf(entry.message) })
        continue
      }
      written.push({ file, entry })
      outcome.files.push(entry)
    } catch (error) {
      outcome.failures.push({ scope: 'ledger', code: 'archive/write-failed', file: file.name, message: String(error) })
    }
  }
  if (written.length === 0) {
    outcome.failures.push({ scope: 'ledger', code: 'archive/ledger-files-unavailable', message: '归档文件全部写入失败，state 未改动（可重试）' })
    return outcome
  }

  const removalPlan = {
    tickets: plan.tickets.map((entry) => ({ id: entry.id, sha256: entry.sha256 })),
    chains: plan.chains.map((entry) => ({ id: entry.id, sha256: entry.sha256 })),
    followups: plan.followups.map((entry) => ({ id: entry.id, sha256: entry.sha256 })),
    escalations: plan.escalations.map((entry) => ({ id: entry.id, sha256: entry.sha256 })),
    watchdogDismissed: plan.watchdogDismissed.map((entry) => ({ key: textOf(entry.row.key), at: textOf(entry.row.at), sha256: entry.sha256 })),
    managers: plan.managers.map((entry) => ({ sessionId: entry.id, sha256: entry.sha256 })),
    compressionDelegations: plan.compressionDelegations.map((entry) => ({ key: entry.key, sha256: entry.sha256 })),
    snapshots: Object.values(plan.snapshots).map((entry) => ({ key: entry.key, sha256: entry.sha256 })),
  }
  const pointer = {
    runId: ctx.runId,
    scope: 'ledger',
    date,
    at,
    cutoff: cutoff.cutoffIso,
    manifestPath: relPathOf(workspace, ledgerArchiveManifestPathOf(workspace, date)),
    archiveDir: relPathOf(workspace, ledgerArchiveDateDirOf(workspace, date)),
    counts: { ...outcome.counts },
    files: written.map((item) => ({ path: item.entry.path, sha256: item.entry.sha256, bytes: item.entry.bytes })),
  }
  try {
    const removed = await deps.withState(workspace, (live) => {
      const removedIds = { tickets: [], chains: [], followups: [], escalations: [], watchdogDismissed: [], managers: [], compressionDelegations: [], snapshots: [] }
      const changed = { tickets: [], chains: [], followups: [], escalations: [], watchdogDismissed: [], managers: [], compressionDelegations: [], snapshots: [] }
      const matches = (row, sha) => isObject(row) && shaOfRow(row) === sha
      const allowed = (row, statuses) => isObject(row) && statuses.includes(textOf(row.status))
      if (isObject(live.tickets)) {
        for (const item of removalPlan.tickets) {
          const row = live.tickets[item.id]
          if (!isArchivableTicketRow(row) || !matches(row, item.sha256)) { changed.tickets.push(item.id); continue }
          delete live.tickets[item.id]
          removedIds.tickets.push(item.id)
        }
      }
      if (isObject(live.chains)) {
        for (const item of removalPlan.chains) {
          const row = live.chains[item.id]
          if (!isArchivableChain(row) || !matches(row, item.sha256)) { changed.chains.push(item.id); continue }
          delete live.chains[item.id]
          removedIds.chains.push(item.id)
        }
      }
      if (Array.isArray(live.followups)) {
        const plannedById = new Map(removalPlan.followups.map((item) => [item.id, item]))
        live.followups = live.followups.filter((row) => {
          const planned = plannedById.get(textOf(row?.id))
          if (planned === undefined) return true
          if (!matches(row, planned.sha256)) { changed.followups.push(planned.id); return true }
          removedIds.followups.push(planned.id)
          return false
        })
      }
      if (Array.isArray(live.escalations)) {
        const plannedById = new Map(removalPlan.escalations.map((item) => [item.id, item]))
        live.escalations = live.escalations.filter((row) => {
          const planned = plannedById.get(textOf(row?.id) || textOf(row?.key))
          if (planned === undefined) return true
          if (!matches(row, planned.sha256)) { changed.escalations.push(planned.id); return true }
          removedIds.escalations.push(planned.id)
          return false
        })
      }
      if (isObject(live.watchdog) && Array.isArray(live.watchdog.dismissed)) {
        const plannedRows = removalPlan.watchdogDismissed
        live.watchdog.dismissed = live.watchdog.dismissed.filter((row) => {
          const planned = plannedRows.find((item) => item.key === textOf(row?.key) && item.at === textOf(row?.at))
          if (planned === undefined) return true
          if (!matches(row, planned.sha256)) { changed.watchdogDismissed.push(planned.key); return true }
          removedIds.watchdogDismissed.push(planned.key)
          return false
        })
      }
      if (Array.isArray(live.managers)) {
        const plannedBySession = new Map(removalPlan.managers.map((item) => [item.sessionId, item]))
        live.managers = live.managers.filter((row) => {
          const planned = plannedBySession.get(textOf(row?.sessionId))
          if (planned === undefined) return true
          if (!matches(row, planned.sha256)) { changed.managers.push(planned.sessionId); return true }
          removedIds.managers.push(planned.sessionId)
          return false
        })
      }
      if (isObject(live.compressionDelegations)) {
        for (const item of removalPlan.compressionDelegations) {
          const row = live.compressionDelegations[item.key]
          if (!matches(row, item.sha256)) { changed.compressionDelegations.push(item.key); continue }
          delete live.compressionDelegations[item.key]
          removedIds.compressionDelegations.push(item.key)
        }
      }
      for (const item of removalPlan.snapshots) {
        const row = live[item.key]
        if (!matches(row, item.sha256)) { changed.snapshots.push(item.key); continue }
        delete live[item.key]
        removedIds.snapshots.push(item.key)
      }
      const removedTotal = Object.values(removedIds).reduce((sum, list) => sum + list.length, 0)
      // 指针：`state.archiveFiles.__ledger__`（与 archive-store 按 id 哈希表同 dict，独立命名空间）。
      const archiveFiles = isObject(live.archiveFiles) ? { ...live.archiveFiles } : {}
      const pointerBlock = isObject(archiveFiles[LEDGER_POINTER_KEY]) ? archiveFiles[LEDGER_POINTER_KEY] : { schemaVersion: 1, runs: [] }
      pointerBlock.runs = [...(Array.isArray(pointerBlock.runs) ? pointerBlock.runs : []), { ...pointer, removed: removedIds, removedTotal }].slice(-LEDGER_POINTER_RUNS_CAP)
      pointerBlock.updatedAt = at
      archiveFiles[LEDGER_POINTER_KEY] = pointerBlock
      live.archiveFiles = archiveFiles
      return { removed: removedIds, removedTotal, changed }
    })
    const skippedChanged = Object.values(isObject(removed?.changed) ? removed.changed : {}).flat()
    if (skippedChanged.length > 0) {
      outcome.failures.push({
        scope: 'ledger',
        code: 'archive/rows-changed-during-run',
        ids: skippedChanged.slice(0, 50),
        count: skippedChanged.length,
        message: '行内容/状态在规划后变化 ⇒ 未摘除（归档文件已保留，可复查/下次重试）',
      })
    }
    outcome.stateApplied = (removed?.removedTotal ?? 0) > 0
    outcome.counts.stateRows = removed?.removedTotal ?? 0
    if (outcome.stateApplied) {
      outcome.notes.push(`已摘除账本行 ${removed.removedTotal} 条（票 ${removed.removed.tickets.length} / 链 ${removed.removed.chains.length} / followups ${removed.removed.followups.length} / 其它 ${removed.removedTotal - removed.removed.tickets.length - removed.removed.chains.length - removed.removed.followups.length}），指针落 state.archiveFiles.__ledger__`)
    }
  } catch (error) {
    outcome.failures.push({
      scope: 'ledger',
      code: 'archive/state-write-failed',
      message: String(error),
      recoverable: written.map((item) => item.entry.path),
    })
    outcome.stateApplied = false
  }
  return outcome
}

// ---------------------------------------------------------------------------
// scope: events
// ---------------------------------------------------------------------------

async function runEventsScope(ctx) {
  const { workspace, date, dryRun, cutoff, deps, input } = ctx
  const outcome = { ok: true, files: [], failures: [], counts: {}, skipped: [] }
  const eventsPath = join(workspace, SUPERAGENT_DIR, 'events.jsonl')
  const beforeStat = await statSafe(eventsPath, deps)
  if (beforeStat === null) return outcome
  const text = await readFileTextSafe(eventsPath, deps)
  if (text === undefined) return outcome
  const keepDays = Number.isInteger(input.eventsKeepDays) ? input.eventsKeepDays : cutoff.keepRecentDays
  const eventsCutoffMs = Math.min(cutoff.cutoffMs, ctx.now.getTime() - keepDays * DAY_MS)
  const plan = planEventsRolling(text, {
    cutoffMs: eventsCutoffMs,
    keepLines: Number.isInteger(input.eventsKeepLines) ? input.eventsKeepLines : DEFAULT_EVENTS_KEEP_LINES,
  })
  outcome.counts.eventsLines = plan.archivedCount
  outcome.counts.eventFiles = plan.groups.length
  if (plan.archivedCount === 0) return outcome
  const dir = join(ledgerArchiveDateDirOf(workspace, date), 'events')
  if (dryRun === true) {
    for (const group of plan.groups) {
      const content = `${group.lines.join('\n')}\n`
      const digest = digestOf(content)
      outcome.files.push({
        path: relPathOf(workspace, join(dir, `events-${group.date}-${digest.sha256.slice(0, 16)}.jsonl`)),
        movedFrom: `${SUPERAGENT_DIR}/events.jsonl`,
        sha256: digest.sha256,
        bytes: digest.bytes,
        source: [`${SUPERAGENT_DIR}/events.jsonl`],
        rule: 'events-rolling-by-date',
        planned: true,
      })
    }
    return outcome
  }
  const writtenGroups = []
  for (const group of plan.groups) {
    try {
      const content = `${group.lines.join('\n')}\n`
      const entry = await writeArchiveContentFile({
        workspace,
        dir,
        baseName: `events-${group.date}-${sha256Of(content).slice(0, 16)}`,
        ext: '.jsonl',
        content,
        deps,
        source: [`${SUPERAGENT_DIR}/events.jsonl`],
        rule: 'events-rolling-by-date',
        movedFrom: `${SUPERAGENT_DIR}/events.jsonl`,
      })
      if (entry.ok !== true) {
        outcome.failures.push({ scope: 'events', code: 'archive/write-failed', date: group.date, message: textOf(entry.message) })
        continue
      }
      writtenGroups.push(entry)
      outcome.files.push(entry)
    } catch (error) {
      outcome.failures.push({ scope: 'events', code: 'archive/write-failed', date: group.date, message: String(error) })
    }
  }
  if (writtenGroups.length === 0) {
    outcome.failures.push({ scope: 'events', code: 'archive/events-files-unavailable', message: '事件归档文件全部写入失败，events.jsonl 未改动' })
    return outcome
  }
  // 并发保护：写归档期间 events.jsonl 被追加/改写 ⇒ 放弃重写（fail-soft；归档文件保留，下次幂等复用）。
  const afterStat = await statSafe(eventsPath, deps)
  if (afterStat === null || afterStat.size !== beforeStat.size || Number(afterStat.mtimeMs) !== Number(beforeStat.mtimeMs)) {
    outcome.failures.push({ scope: 'events', code: 'archive/events-changed', message: 'events.jsonl 在归档期间发生变化 ⇒ 本次不重写（下次运行重试；归档文件已保留）' })
    return outcome
  }
  const keptText = plan.keptLines.length > 0 ? `${plan.keptLines.join('\n')}\n` : ''
  try {
    await atomicWriteText(eventsPath, keptText, deps)
  } catch (error) {
    outcome.failures.push({ scope: 'events', code: 'archive/events-rewrite-failed', message: String(error) })
  }
  return outcome
}

// ---------------------------------------------------------------------------
// scope: archives
// ---------------------------------------------------------------------------

async function runArchivesScope(ctx) {
  const { workspace, date, dryRun, cutoff, deps } = ctx
  const outcome = { ok: true, files: [], failures: [], counts: {}, skipped: [] }
  const { plannedFiles, archiveDirName, oldVersionsDir } = await planArchivesScope(workspace, { cutoffMs: cutoff.cutoffMs, deps })
  outcome.counts.archives = plannedFiles.length
  if (plannedFiles.length === 0) return outcome
  // A1/D5：目标 = `<归档日期目录>/<实际 archiveDir 末段>/`（默认 `archive-docs/`；⛔ 不嵌套 `.superagent`）。
  const destRoot = join(ledgerArchiveDateDirOf(workspace, date), archiveDeepSubdirOf(archiveDirName))
  if (dryRun === true) {
    for (const item of plannedFiles) {
      const content = await readFileTextSafe(item.path, deps)
      if (content === undefined) continue
      const digest = digestOf(content)
      outcome.files.push({
        path: relPathOf(workspace, join(destRoot, item.dateName, item.name)),
        movedFrom: relPathOf(workspace, item.path),
        sha256: digest.sha256,
        bytes: digest.bytes,
        source: [oldVersionsDir],
        rule: 'archives-keep-latest',
        planned: true,
      })
    }
    return outcome
  }
  for (const item of plannedFiles) {
    try {
      await mkdirp(destRoot, deps)
      const content = await readFileTextSafe(item.path, deps)
      if (content === undefined) {
        outcome.failures.push({ scope: 'archives', code: 'archive/read-failed', file: item.name })
        continue
      }
      const digest = digestOf(content)
      const destDir = join(destRoot, safeArchiveNameOf(item.dateName) || 'unknown-date')
      await mkdirp(destDir, deps)
      const taken = new Set(await listDirSafe(destDir, deps))
      const name = freeFileName(safeArchiveNameOf(item.name.replace(/\.md$/i, '')) || 'archive', '.md', taken)
      const destination = join(destDir, name)
      if (!isInsideWorkspace(workspace, destination)) {
        outcome.failures.push({ scope: 'archives', code: 'archive/outside-workspace', file: item.name })
        continue
      }
      const moved = await movePath(item.path, destination, deps)
      if (moved.ok !== true) {
        outcome.failures.push({ scope: 'archives', code: 'archive/move-failed', file: item.name, message: textOf(moved.message) })
        continue
      }
      outcome.files.push({
        path: relPathOf(workspace, destination),
        movedFrom: relPathOf(workspace, item.path),
        sha256: digest.sha256,
        bytes: digest.bytes,
        source: [oldVersionsDir],
        rule: 'archives-keep-latest',
      })
    } catch (error) {
      outcome.failures.push({ scope: 'archives', code: 'archive/move-failed', file: item.name, message: String(error) })
    }
  }
  outcome.counts.archives = outcome.files.length
  return outcome
}

// ---------------------------------------------------------------------------
// scope: evidence
// ---------------------------------------------------------------------------

async function runEvidenceScope(ctx) {
  const { workspace, date, dryRun, cutoff, deps } = ctx
  const outcome = { ok: true, files: [], failures: [], counts: {}, skipped: [] }
  const { planned, skipped } = await planEvidenceScope(workspace, { cutoffMs: cutoff.cutoffMs, deps })
  outcome.skipped = skipped.map((row) => row.name)
  outcome.counts.evidenceDirs = planned.length
  outcome.counts.evidenceFiles = planned.reduce((sum, item) => sum + item.files.length, 0)
  if (planned.length === 0) return outcome
  const destRoot = join(ledgerArchiveDateDirOf(workspace, date), 'evidence')
  if (dryRun === true) {
    for (const item of planned) {
      outcome.files.push({
        path: relPathOf(workspace, join(destRoot, item.name)),
        movedFrom: item.relPath,
        sha256: null,
        bytes: item.bytes,
        source: ['_tmp'],
        rule: 'evidence-expired-whitelist',
        planned: true,
        files: item.files.length,
      })
    }
    return outcome
  }
  for (const item of planned) {
    try {
      await mkdirp(destRoot, deps)
      const taken = new Set(await listDirSafe(destRoot, deps))
      const name = freeFileName(safeArchiveNameOf(item.name) || 'evidence', '', taken)
      const destination = join(destRoot, name)
      if (!isInsideWorkspace(workspace, destination)) {
        outcome.failures.push({ scope: 'evidence', code: 'archive/outside-workspace', dir: item.relPath })
        continue
      }
      // 文件级 sha 明细（移动前算；有界，超限 truncated 如实标；二进制按字节 sha）。
      const perFile = []
      for (const file of item.files.slice(0, MAX_EVIDENCE_MANIFEST_FILES)) {
        const digest = await digestFileOf(file.absPath, deps)
        perFile.push({ path: file.path, sha256: digest === null ? null : digest.sha256, bytes: digest === null ? file.bytes : digest.bytes })
      }
      const moved = await movePath(item.path, destination, deps)
      if (moved.ok !== true) {
        outcome.failures.push({ scope: 'evidence', code: 'archive/move-failed', dir: item.relPath, message: textOf(moved.message) })
        continue
      }
      outcome.files.push({
        path: relPathOf(workspace, destination),
        movedFrom: item.relPath,
        sha256: perFile.length > 0 ? sha256Of(perFile.map((row) => row.sha256).join('')) : null,
        bytes: item.bytes,
        source: ['_tmp'],
        rule: 'evidence-expired-whitelist',
        files: perFile.length,
        filesTruncated: item.truncated || item.files.length > MAX_EVIDENCE_MANIFEST_FILES,
        perFile,
      })
    } catch (error) {
      outcome.failures.push({ scope: 'evidence', code: 'archive/move-failed', dir: item.relPath, message: String(error) })
    }
  }
  outcome.counts.evidenceDirs = outcome.files.length
  outcome.counts.evidenceFiles = outcome.files.reduce((sum, file) => sum + (Number.isFinite(file.files) ? file.files : 0), 0)
  return outcome
}

// ---------------------------------------------------------------------------
// 默认导出（测试/诊断用）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 早期环 W：统一保留期**账本行/events 行真删**
//
// 按用户要求
// 语义纠正：里程碑管道原 ① ledger 归档/⑥ events 归档是「只移不删」（先移入
// `.superagent/归档/`，再满 30 天由产物面删 = **60 天口径**）；本环改为**满 30 天直接真删**：
//  - 账本行（终态票/链、done/dismissed followups、acked/cleared escalations、dismissed watchdog、
// 已归档 managers、旧压缩 delegation、旧快照）**按对象自身时间**（endedAt/updatedAt/completedAt/
//    clearedAt/ackedAt/archivedAt/最后活动时间）满期 ⇒ 删前 manifest（行 id 快照 + sha256 + 数量）→
//    withState 事务内按**最新 state 复算**并删除（幂等）→ 事件 `retention/purge`；
//  - events.jsonl 超期行（`at` 满期）**原子重写真删**（⛔ 不再写归档文件），并发变化保护 + manifest 计数；
//  - 删前查引用（未归档 scope item 的 ticketId/chainId、未终态票的 chainId、保留中 followups/escalations
// 的 ticket/chain 引用、暂停态）⇒ 跳过并上报（fail-soft，绝不删被活跃行引用的行）。
//
// 安全边界：⛔ 不删活跃/未终态行；⛔ 不删 `plugin/**`、`docs/**`、工作区用户文件、`.dsh/sessions`；
// 复用同一 `planLedgerArchive` 可归档判定（六态终态 + 终态等价 needs_you）⇒ 单一实现、无第二套名单。
// 只里程碑触发（⛔ 不新建 timer / ⛔ 不新增 settings 键；保留期沿用 `artifactRetentionDays` 解析值）。
// 对外入口永不抛（失败返回 `{ok:false,code,message}`；删除前 manifest 失败 ⇒ 不删）。

/** 早期环 W：账本行/events 行满期真删审计事件 kind（与产物面 `artifact/retention` 并列）。 */
export const RETENTION_PURGE_EVENT = 'retention/purge'
/** 真删触发白名单（只里程碑/人工整理入口；⛔ 会话激活/子代理通知/定时器不得触发）。 */
export const RETENTION_PURGE_TRIGGERS = Object.freeze(['chain-terminal', 'batch-close', 'install-gate-settled', 'manual'])
/** 单域 manifest 明细上限（行 id 快照；超出只记计数并标 truncated）。 */
export const RETENTION_PURGE_MANIFEST_MAX = 2000
/** 引用扫描文本里的票/链号正则（followups/escalations 文本指针用；保守多保护）。 */
const TICKET_ID_PATTERN = /T-\d{8}-\d{3}/g
const CHAIN_ID_PATTERN = /C-\d{8}-\d{3}/g

/** 从任意文本/对象提取票/链号（纯函数；有界）。 */
function idsOf(value, out = { tickets: new Set(), chains: new Set() }) {
  if (value === null || value === undefined) return out
  if (typeof value === 'string') {
    for (const id of value.match(TICKET_ID_PATTERN) ?? []) out.tickets.add(id)
    for (const id of value.match(CHAIN_ID_PATTERN) ?? []) out.chains.add(id)
    return out
  }
  if (Array.isArray(value)) {
    for (const item of value) idsOf(item, out)
    return out
  }
  if (isObject(value)) {
    for (const item of Object.values(value)) idsOf(item, out)
  }
  return out
}

/**
 * 收集「真删被引用保护」清单（纯函数）：删账本行前查引用（任务卡 ⑤）。
 *
 * 引用来源：
 *  - **未归档 scope** items 的 `ticketId`/`chainId`（scope 绑定）；
 *  - **未终态票** 的 `chainId`（链视图悬空保护）；
 *  - **保留中的 followups**（非 done/dismissed 行）的 `ticketId`/`chainId`/`source.*` 及文本指针；
 *  - **未关闭 escalations**（非 acked/cleared/closed 行）的 `ticketId`/`chainId`；
 *  - **暂停态**（`state.pauseState`）的 chain/scope 指针。
 *
 * @param {object} state
 * @returns {{tickets:Set<string>, chains:Set<string>, reasons:Map<string,string>}}
 */
export function collectLedgerPurgeReferences(state) {
  const tickets = new Set()
  const chains = new Set()
  const reasons = new Map()
  const doc = isObject(state) ? state : {}
  const addTicket = (id, reason) => {
    const value = textOf(id)
    if (value === '') return
    tickets.add(value)
    if (!reasons.has(`ticket:${value}`)) reasons.set(`ticket:${value}`, reason)
  }
  const addChain = (id, reason) => {
    const value = textOf(id)
    if (value === '') return
    chains.add(value)
    if (!reasons.has(`chain:${value}`)) reasons.set(`chain:${value}`, reason)
  }
  // ① 未归档 scope items（scope 绑定引用）
  for (const scope of Array.isArray(doc.scopes) ? doc.scopes : []) {
    if (!isObject(scope) || scope.archived === true) continue
    const scopeId = textOf(scope.id)
    for (const item of Array.isArray(scope.items) ? scope.items : []) {
      if (!isObject(item)) continue
      const key = textOf(item.key)
      addTicket(item.ticketId, `scope:${scopeId}/${key}`)
      addChain(item.chainId, `scope:${scopeId}/${key}`)
    }
  }
  // ② 未终态票的链引用（终态票自身若被删，链视图不因活跃票悬空）
  for (const [id, row] of Object.entries(isObject(doc.tickets) ? doc.tickets : {})) {
    if (!isObject(row) || isArchivableTicketRow(row)) continue
    addChain(row.chainId, `active-ticket:${id}`)
  }
  // ③ 保留中的 followups（非 done/dismissed ⇒ 不会被本批删；其指向的票/链受保护）
  for (const row of Array.isArray(doc.followups) ? doc.followups : []) {
    if (!isObject(row)) continue
    if (ARCHIVABLE_FOLLOWUP_STATUSES.includes(textOf(row.status))) continue
    const id = textOf(row.id)
    addTicket(row.ticketId, `followup:${id}`)
    addChain(row.chainId, `followup:${id}`)
    addTicket(row?.source?.ticketId, `followup:${id}`)
    addChain(row?.source?.chainId, `followup:${id}`)
    const found = idsOf([row.evidence, row.pointer, row.note, row.content, row.lastReason])
    for (const ref of found.tickets) addTicket(ref, `followup:${id}`)
    for (const ref of found.chains) addChain(ref, `followup:${id}`)
  }
  // ④ 未关闭 escalations（acked/cleared/closed 之外 ⇒ 保留；引用保护）
  for (const row of Array.isArray(doc.escalations) ? doc.escalations : []) {
    if (!isObject(row)) continue
    if (ARCHIVABLE_ESCALATION_STATES.includes(textOf(row.state))) continue
    addTicket(row.ticketId, `escalation:${textOf(row.id) || textOf(row.key)}`)
    addChain(row.chainId, `escalation:${textOf(row.id) || textOf(row.key)}`)
  }
  // ⑤ 暂停态（暂停中的链/scope 引用保护）
  if (isObject(doc.pauseState)) {
    addChain(doc.pauseState.chainId, 'paused')
    addChain(doc.pauseState.scope, 'paused-scope')
  }
  return { tickets, chains, reasons }
}

/** 计划行快照（manifest/返回用；行快照有界）。 */
function purgeEntryOf(category, id, row, ts, timestampSource, reason) {
  return {
    category,
    id,
    timestamp: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString() : null,
    timestampSource,
    ageDays: Number.isFinite(ts) && ts > 0 ? Math.floor((Date.now() - ts) / DAY_MS) : null,
    sha256: shaOfRow(row),
    ...(reason === undefined ? {} : { reason }),
  }
}

/**
 * 纯计划：账本行「满 N 天直接真删」清单（复用 `planLedgerArchive` 可归档判定；minKeep=0 ⇒ 满期全删）。
 *
 * @param {object} state
 * @param {{cutoffMs?:number}} [options]
 * @returns {{cutoffMs:number, tickets:object[], chains:object[], followups:object[], escalations:object[],
 *   watchdogDismissed:object[], managers:object[], compressionDelegations:object[], snapshots:object[],
 *   skipped:{tickets:object[],chains:object[]}, counts:object, total:number}}
 */
export function planLedgerPurge(state, options = {}) {
  const cutoffMs = Number.isFinite(options.cutoffMs) ? options.cutoffMs : Date.now() - DEFAULT_KEEP_RECENT_DAYS * DAY_MS
  // 复用既有可归档判定/时间字段/引用完整性（⛔ 不另写第二套名单）；minKeep=0 ⇒ 满期行全部进真删面。
  const legacy = planLedgerArchive(state, { cutoffMs, minKeep: { tickets: 0, chains: 0 } })
  const references = collectLedgerPurgeReferences(state)
  const plan = {
    cutoffMs,
    tickets: [],
    chains: [],
    followups: [],
    escalations: [],
    watchdogDismissed: [],
    managers: [],
    compressionDelegations: [],
    snapshots: [],
    skipped: { tickets: [], chains: [] },
  }
  for (const entry of legacy.tickets) {
    const chainId = textOf(entry.row.chainId)
    const ticketRef = references.reasons.get(`ticket:${entry.id}`)
    const chainRef = chainId === '' ? undefined : references.reasons.get(`chain:${chainId}`)
    if (ticketRef !== undefined || chainRef !== undefined) {
      plan.skipped.tickets.push({ id: entry.id, reason: ticketRef ?? chainRef, chainId: chainId === '' ? null : chainId })
      continue
    }
    plan.tickets.push({ ...purgeEntryOf('ticket', entry.id, entry.row, entry.ts, 'endedAt|updatedAt|createdAt'), row: entry.row })
  }
  for (const entry of legacy.chains) {
    const chainRef = references.reasons.get(`chain:${entry.id}`)
    if (chainRef !== undefined) {
      plan.skipped.chains.push({ id: entry.id, reason: chainRef })
      continue
    }
    plan.chains.push({ ...purgeEntryOf('chain', entry.id, entry.row, entry.ts, 'endedAt|updatedAt|createdAt'), row: entry.row })
  }
  for (const entry of legacy.followups) {
    plan.followups.push({ ...purgeEntryOf('followup', entry.id, entry.row, entry.ts, 'completedAt|updatedAt|createdAt'), row: entry.row })
  }
  for (const entry of legacy.escalations) {
    plan.escalations.push({ ...purgeEntryOf('escalation', entry.id, entry.row, entry.ts, 'clearedAt|ackedAt|updatedAt|createdAt'), row: entry.row })
  }
  for (const entry of legacy.watchdogDismissed) {
    plan.watchdogDismissed.push({ key: textOf(entry.row.key), at: textOf(entry.row.at), timestamp: new Date(entry.ts).toISOString(), ageDays: Math.floor((Date.now() - entry.ts) / DAY_MS), sha256: entry.sha256, row: entry.row })
  }
  for (const entry of legacy.managers) {
    plan.managers.push({ sessionId: entry.id, timestamp: new Date(entry.ts).toISOString(), ageDays: Math.floor((Date.now() - entry.ts) / DAY_MS), sha256: entry.sha256, row: entry.row })
  }
  for (const entry of legacy.compressionDelegations) {
    plan.compressionDelegations.push({ key: entry.key, timestamp: new Date(entry.ts).toISOString(), ageDays: Math.floor((Date.now() - entry.ts) / DAY_MS), sha256: entry.sha256, row: entry.row })
  }
  for (const entry of Object.values(legacy.snapshots)) {
    plan.snapshots.push({ key: entry.key, rule: entry.rule, timestamp: new Date(entry.ts).toISOString(), ageDays: Math.floor((Date.now() - entry.ts) / DAY_MS), sha256: entry.sha256, row: entry.row })
  }
  plan.counts = {
    tickets: plan.tickets.length,
    chains: plan.chains.length,
    followups: plan.followups.length,
    escalations: plan.escalations.length,
    watchdogDismissed: plan.watchdogDismissed.length,
    managers: plan.managers.length,
    compressionDelegations: plan.compressionDelegations.length,
    snapshots: plan.snapshots.length,
    skippedReferenced: plan.skipped.tickets.length + plan.skipped.chains.length,
  }
  plan.total = Object.entries(plan.counts).reduce((sum, [key, value]) => (key === 'skippedReferenced' ? sum : sum + value), 0)
  return plan
}

/** manifest 行快照（每类上限；计数不丢）。 */
function purgeManifestDoc(plan, input = {}) {
  const cap = (rows) => (Array.isArray(rows) ? rows.slice(0, RETENTION_PURGE_MANIFEST_MAX) : [])
  const entries = []
  for (const row of cap(plan.tickets)) entries.push({ category: 'ticket', id: row.id, timestamp: row.timestamp, timestampSource: row.timestampSource, ageDays: row.ageDays, sha256: row.sha256 })
  for (const row of cap(plan.chains)) entries.push({ category: 'chain', id: row.id, timestamp: row.timestamp, timestampSource: row.timestampSource, ageDays: row.ageDays, sha256: row.sha256 })
  for (const row of cap(plan.followups)) entries.push({ category: 'followup', id: row.id, timestamp: row.timestamp, timestampSource: row.timestampSource, ageDays: row.ageDays, sha256: row.sha256 })
  for (const row of cap(plan.escalations)) entries.push({ category: 'escalation', id: row.id, timestamp: row.timestamp, timestampSource: row.timestampSource, ageDays: row.ageDays, sha256: row.sha256 })
  for (const row of cap(plan.watchdogDismissed)) entries.push({ category: 'watchdog-dismissed', id: `${row.key}|${row.at}`, timestamp: row.timestamp, timestampSource: 'at', ageDays: row.ageDays, sha256: row.sha256 })
  for (const row of cap(plan.managers)) entries.push({ category: 'manager', id: row.sessionId, timestamp: row.timestamp, timestampSource: 'archivedAt|updatedAt|createdAt', ageDays: row.ageDays, sha256: row.sha256 })
  for (const row of cap(plan.compressionDelegations)) entries.push({ category: 'compression-delegation', id: row.key, timestamp: row.timestamp, timestampSource: 'injectedAt|requestedAt|at', ageDays: row.ageDays, sha256: row.sha256 })
  for (const row of cap(plan.snapshots)) entries.push({ category: 'snapshot', id: row.key, timestamp: row.timestamp, timestampSource: 'at|injectedAt|lastCheckAt', ageDays: row.ageDays, sha256: row.sha256 })
  return {
    kind: 'retention-purge-manifest',
    domain: 'ledger',
    runId: textOf(input.runId) || null,
    at: textOf(input.at) || null,
    trigger: textOf(input.trigger) || null,
    milestoneKey: textOf(input.milestoneKey) || null,
    retentionDays: Number.isInteger(input.retentionDays) ? input.retentionDays : DEFAULT_KEEP_RECENT_DAYS,
    cutoff: new Date(plan.cutoffMs).toISOString(),
    counts: { ...plan.counts },
    skippedReferenced: { tickets: plan.skipped.tickets.slice(0, 500), chains: plan.skipped.chains.slice(0, 500) },
    items: entries.slice(0, RETENTION_PURGE_MANIFEST_MAX * 2),
    itemsTruncated: entries.length > RETENTION_PURGE_MANIFEST_MAX * 2,
    note: '账本行满保留期**真删**前快照（用户 2026-11-22：「……就真删」；行 id+sha256+数量；不可恢复）；'
      + '删除前查引用（未归档 scope/活跃票链/保留 followups/escalations/暂停态）⇒ 被引用行跳过。',
  }
}

/**
 * 执行账本行真删（dryRun 默认 true；manifest 先落盘，withState 事务内复算 ⇒ 幂等/可复跑；⛔ 永不抛）。
 *
 * @param {{workspace:string, dryRun?:boolean, retentionDays?:number, trigger?:string, milestoneKey?:string,
 *   now?:Date|string, deps?:{readState?:Function, withState?:Function, appendEvent?:Function, trace?:Function}}} input
 * @returns {Promise<object>}
 */
export async function runLedgerPurge(input = {}) {
  const workspace = textOf(input.workspace)
  const dryRun = input.dryRun !== false
  const trigger = textOf(input.trigger) || 'manual'
  const milestoneKey = textOf(input.milestoneKey)
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const now = nowDateOf(input.now)
  const retentionDays = Number.isInteger(input.retentionDays) && input.retentionDays > 0 ? input.retentionDays : DEFAULT_KEEP_RECENT_DAYS
  const cutoffMs = now.getTime() - retentionDays * DAY_MS
  const runId = `retention-ledger-${now.toISOString().replace(/[:.]/g, '').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`
  const result = {
    ok: true,
    dryRun,
    domain: 'ledger',
    runId,
    workspace,
    trigger,
    milestoneKey: milestoneKey === '' ? null : milestoneKey,
    retentionDays,
    cutoff: new Date(cutoffMs).toISOString(),
    counts: {},
    deleted: { tickets: [], chains: [], followups: [], escalations: [], watchdogDismissed: [], managers: [], compressionDelegations: [], snapshots: [] },
    skippedReferenced: { tickets: [], chains: [] },
    changed: false,
    manifestPath: null,
    audit: false,
    stateApplied: false,
    notes: [],
  }
  try {
    if (workspace === '') return { ...result, ok: false, code: 'retention-purge/no-workspace' }
    if (!RETENTION_PURGE_TRIGGERS.includes(trigger)) {
      return { ...result, ok: false, code: 'retention-purge/non-milestone-trigger', message: `trigger 必须是 ${RETENTION_PURGE_TRIGGERS.join('|')} 之一（⛔ 会话激活/子代理通知/定时器不得触发真删）` }
    }
    if (trigger !== 'manual' && milestoneKey === '') {
      return { ...result, ok: false, code: 'retention-purge/milestone-key-required', message: '里程碑触发必须带 milestoneKey（同一里程碑幂等一次）' }
    }
    const readStateFn = typeof deps.readState === 'function' ? deps.readState : undefined
    const withStateFn = typeof deps.withState === 'function' ? deps.withState : undefined
    const appendEventFn = typeof deps.appendEvent === 'function' ? deps.appendEvent : undefined
    if (readStateFn === undefined || withStateFn === undefined) {
      return { ...result, ok: false, code: 'retention-purge/state-deps-missing', message: '缺少 readState/withState（真删不裸写 state）' }
    }
    const state = await readStateFn(workspace)
    const plan = planLedgerPurge(state, { cutoffMs })
    result.counts = { ...plan.counts }
    result.skippedReferenced = { tickets: plan.skipped.tickets.slice(0, 200), chains: plan.skipped.chains.slice(0, 200) }
    const sample = (category) => plan[category].slice(0, MAX_RESULT_FILES).map((row) => ({ category, id: row.id ?? row.key ?? row.sessionId ?? null, timestamp: row.timestamp ?? null, timestampSource: row.timestampSource ?? null, ageDays: row.ageDays ?? null }))
    result.deleted = {
      tickets: sample('tickets'),
      chains: sample('chains'),
      followups: sample('followups'),
      escalations: sample('escalations'),
      watchdogDismissed: sample('watchdogDismissed'),
      managers: sample('managers'),
      compressionDelegations: sample('compressionDelegations'),
      snapshots: sample('snapshots'),
    }
    if (plan.skipped.tickets.length + plan.skipped.chains.length > 0) {
      result.notes.push(`引用保护跳过 ${plan.skipped.tickets.length + plan.skipped.chains.length} 行（未归档 scope/活跃票链/followups/escalations/暂停态引用 ⇒ ⛔ 不删；明文见 skippedReferenced）`)
    }
    if (dryRun === true) {
      result.notes.push(`dryRun：${plan.total} 行满 ${retentionDays} 天（未删；apply 时先写 manifest 再事务内真删）`)
      return result
    }
    if (plan.total === 0) {
      result.notes.push('幂等：无满期账本行（已处理或未到保留期）')
      return result
    }
    // ① 删除前 manifest（行 id/sha256/数量）→ `.superagent/归档/<date>/purge-manifest-ledger-<runId>.json`
    const date = localDateOf(now)
    const archiveDir = ledgerArchiveDateDirOf(workspace, date)
    const manifestPath = join(archiveDir, `purge-manifest-ledger-${runId}.json`)
    try {
      await mkdirp(archiveDir, deps)
      await atomicWriteText(manifestPath, `${JSON.stringify(purgeManifestDoc(plan, { runId, at: now.toISOString(), trigger, milestoneKey: result.milestoneKey, retentionDays }), null, 2)}\n`, deps)
      result.manifestPath = relPathOf(workspace, manifestPath)
    } catch (error) {
      return { ...result, ok: false, code: 'retention-purge/manifest-failed', message: `写 purge manifest 失败 ⇒ ⛔ 不执行真删：${String(error)}` }
    }
    // ② 事务内按**最新 state** 复算（幂等/并发安全），逐类删除 + 清同 id 的 archiveFiles 指针（派生面自洽）。
    const applied = await withStateFn(workspace, (live) => {
      const livePlan = planLedgerPurge(live, { cutoffMs: Date.now() - retentionDays * DAY_MS })
      const removed = { tickets: [], chains: [], followups: [], escalations: [], watchdogDismissed: [], managers: [], compressionDelegations: [], snapshots: [] }
      const matches = (row, sha) => isObject(row) && shaOfRow(row) === sha
      for (const row of livePlan.tickets) {
        const current = isObject(live.tickets) ? live.tickets[row.id] : undefined
        if (!matches(current, row.sha256) || !isArchivableTicketRow(current)) continue
        delete live.tickets[row.id]
        removed.tickets.push(row.id)
      }
      for (const row of livePlan.chains) {
        const current = isObject(live.chains) ? live.chains[row.id] : undefined
        if (!matches(current, row.sha256) || !isArchivableChain(current)) continue
        delete live.chains[row.id]
        removed.chains.push(row.id)
      }
      const followupShas = new Map(livePlan.followups.map((row) => [row.id, row.sha256]))
      if (Array.isArray(live.followups)) {
        live.followups = live.followups.filter((row) => {
          const sha = followupShas.get(textOf(row?.id))
          if (sha === undefined || !matches(row, sha) || !ARCHIVABLE_FOLLOWUP_STATUSES.includes(textOf(row?.status))) return true
          removed.followups.push(textOf(row?.id))
          return false
        })
      }
      const escalationShas = new Map(livePlan.escalations.map((row) => [row.id, row.sha256]))
      if (Array.isArray(live.escalations)) {
        live.escalations = live.escalations.filter((row) => {
          const id = textOf(row?.id) || textOf(row?.key)
          const sha = escalationShas.get(id)
          if (sha === undefined || !matches(row, sha) || !ARCHIVABLE_ESCALATION_STATES.includes(textOf(row?.state))) return true
          removed.escalations.push(id)
          return false
        })
      }
      if (isObject(live.watchdog) && Array.isArray(live.watchdog.dismissed)) {
        const rows = new Map(livePlan.watchdogDismissed.map((row) => [`${row.key}|${row.at}`, row.sha256]))
        live.watchdog.dismissed = live.watchdog.dismissed.filter((row) => {
          const sha = rows.get(`${textOf(row?.key)}|${textOf(row?.at)}`)
          if (sha === undefined || !matches(row, sha)) return true
          removed.watchdogDismissed.push(`${textOf(row?.key)}|${textOf(row?.at)}`)
          return false
        })
      }
      if (Array.isArray(live.managers)) {
        const rows = new Map(livePlan.managers.map((row) => [row.sessionId, row.sha256]))
        live.managers = live.managers.filter((row) => {
          const sha = rows.get(textOf(row?.sessionId))
          if (sha === undefined || !matches(row, sha)) return true
          removed.managers.push(textOf(row?.sessionId))
          return false
        })
      }
      if (isObject(live.compressionDelegations)) {
        for (const row of livePlan.compressionDelegations) {
          const current = live.compressionDelegations[row.key]
          if (!matches(current, row.sha256)) continue
          delete live.compressionDelegations[row.key]
          removed.compressionDelegations.push(row.key)
        }
      }
      for (const row of livePlan.snapshots) {
        const current = live[row.key]
        if (!matches(current, row.sha256)) continue
        delete live[row.key]
        removed.snapshots.push(row.key)
      }
      // 派生面自洽：被删票/链 → 清 `state.archiveFiles[id]` 指针（指向已无账本行的 md 缓存指针）。
      if (isObject(live.archiveFiles)) {
        for (const id of [...removed.tickets, ...removed.chains]) {
          if (Object.prototype.hasOwnProperty.call(live.archiveFiles, id)) delete live.archiveFiles[id]
        }
      }
      const removedTotal = Object.values(removed).reduce((sum, list) => sum + list.length, 0)
      return { removed, removedTotal }
    })
    const removed = isObject(applied?.removed) ? applied.removed : {}
    const removedTotal = Number.isFinite(applied?.removedTotal) ? applied.removedTotal : 0
    result.changed = removedTotal > 0
    result.stateApplied = removedTotal > 0
    result.deleted = {
      tickets: (removed.tickets ?? []).slice(0, MAX_RESULT_FILES),
      chains: (removed.chains ?? []).slice(0, MAX_RESULT_FILES),
      followups: (removed.followups ?? []).slice(0, MAX_RESULT_FILES),
      escalations: (removed.escalations ?? []).slice(0, MAX_RESULT_FILES),
      watchdogDismissed: (removed.watchdogDismissed ?? []).slice(0, MAX_RESULT_FILES),
      managers: (removed.managers ?? []).slice(0, MAX_RESULT_FILES),
      compressionDelegations: (removed.compressionDelegations ?? []).slice(0, MAX_RESULT_FILES),
      snapshots: (removed.snapshots ?? []).slice(0, MAX_RESULT_FILES),
    }
    result.counts = { ...plan.counts, purged: removedTotal }
    // ③ 审计事件（fail-soft）。
    if (typeof appendEventFn === 'function') {
      try {
        await appendEventFn(workspace, {
          kind: RETENTION_PURGE_EVENT,
          domain: 'ledger',
          runId,
          trigger,
          milestoneKey: result.milestoneKey,
          retentionDays,
          cutoff: result.cutoff,
          counts: { ...result.counts },
          removed,
          skippedReferenced: result.skippedReferenced,
          manifestPath: result.manifestPath,
          at: now.toISOString(),
        })
        result.audit = true
      } catch {
        result.audit = false
      }
    }
    trace(`ledger purge: removed=${removedTotal} skipped=${plan.skipped.tickets.length + plan.skipped.chains.length} manifest=${result.manifestPath ?? '-'}`)
    return result
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code（真删不可逆面 ⛔ fail-soft 成 ledger-failed）。
    if (isSchemaGateErrorOf(error)) return { ...result, ok: false, code: error.code, ...schemaBlockedFieldsOf(error) }
    return { ...result, ok: false, code: 'retention-purge/ledger-failed', message: `账本行真删失败（fail-soft，未破坏 state）：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 纯计划：`events.jsonl` 超期行真删（复用 `planEventsRolling`；keepLines=0 ⇒ 只按龄真删，无 2000 行下限）。
 * @param {string} text
 * @param {{cutoffMs?:number, maxSample?:number}} [options]
 */
export function planEventsPurge(text, options = {}) {
  const cutoffMs = Number.isFinite(options.cutoffMs) ? options.cutoffMs : Date.now() - DEFAULT_KEEP_RECENT_DAYS * DAY_MS
  const rolling = planEventsRolling(text, { cutoffMs, keepLines: 0 })
  const maxSample = Number.isInteger(options.maxSample) ? options.maxSample : 200
  const sample = []
  for (const group of rolling.groups) {
    for (const line of group.lines) {
      if (sample.length >= maxSample) break
      try {
        const parsed = JSON.parse(line)
        sample.push({ at: textOf(parsed.at) || null, kind: textOf(parsed.kind) || null, seq: Number.isFinite(parsed.seq) ? parsed.seq : null })
      } catch {
        sample.push({ at: null, kind: null, seq: null })
      }
    }
    if (sample.length >= maxSample) break
  }
  return {
    totalLines: rolling.total,
    expiredLines: rolling.archivedCount,
    keptLines: rolling.keptCount,
    keptText: rolling.keptLines.length > 0 ? `${rolling.keptLines.join('\n')}\n` : '',
    groups: rolling.groups.map((group) => ({ date: group.date, lines: group.lines.length })),
    sample,
    cutoffIso: rolling.cutoffIso,
  }
}

/**
 * 执行 `events.jsonl` 超期行真删（dryRun 默认 true；manifest 先落盘；原子重写 + 并发变化保护；⛔ 永不抛）。
 * @param {{workspace:string, dryRun?:boolean, retentionDays?:number, trigger?:string, milestoneKey?:string,
 *   now?:Date|string, deps?:object}} input
 */
export async function runEventsPurge(input = {}) {
  const workspace = textOf(input.workspace)
  const dryRun = input.dryRun !== false
  const trigger = textOf(input.trigger) || 'manual'
  const milestoneKey = textOf(input.milestoneKey)
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const now = nowDateOf(input.now)
  const retentionDays = Number.isInteger(input.retentionDays) && input.retentionDays > 0 ? input.retentionDays : DEFAULT_KEEP_RECENT_DAYS
  const cutoffMs = now.getTime() - retentionDays * DAY_MS
  const runId = `retention-events-${now.toISOString().replace(/[:.]/g, '').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`
  const result = {
    ok: true,
    dryRun,
    domain: 'events',
    runId,
    workspace,
    trigger,
    milestoneKey: milestoneKey === '' ? null : milestoneKey,
    retentionDays,
    cutoff: new Date(cutoffMs).toISOString(),
    counts: { totalLines: 0, expiredLines: 0, keptLines: 0 },
    sample: [],
    changed: false,
    manifestPath: null,
    audit: false,
    notes: [],
  }
  try {
    if (workspace === '') return { ...result, ok: false, code: 'retention-purge/no-workspace' }
    if (!RETENTION_PURGE_TRIGGERS.includes(trigger)) {
      return { ...result, ok: false, code: 'retention-purge/non-milestone-trigger', message: `trigger 必须是 ${RETENTION_PURGE_TRIGGERS.join('|')} 之一（⛔ 定时器/会话激活不得触发真删）` }
    }
    if (trigger !== 'manual' && milestoneKey === '') {
      return { ...result, ok: false, code: 'retention-purge/milestone-key-required', message: '里程碑触发必须带 milestoneKey（同一里程碑幂等一次）' }
    }
    const eventsPath = join(workspace, SUPERAGENT_DIR, 'events.jsonl')
    const beforeStat = await statSafe(eventsPath, deps)
    if (beforeStat === null) {
      result.notes.push('events.jsonl 不存在 ⇒ 零变更')
      return result
    }
    const beforeText = await readFileTextSafe(eventsPath, deps)
    if (beforeText === undefined) {
      return { ...result, ok: false, code: 'retention-purge/events-read-failed', message: '读 events.jsonl 失败 ⇒ ⛔ 不删（fail-soft）' }
    }
    const beforeDigest = digestOf(beforeText)
    const plan = planEventsPurge(beforeText, { cutoffMs })
    result.counts = { totalLines: plan.totalLines, expiredLines: plan.expiredLines, keptLines: plan.keptLines }
    result.sample = plan.sample
    if (plan.expiredLines === 0) {
      result.notes.push('幂等：无满期 events 行（未到保留期）')
      return result
    }
    if (dryRun === true) {
      result.notes.push(`dryRun：${plan.expiredLines} 行满 ${retentionDays} 天（未删；apply 时先写 manifest 再原子重写真删）`)
      return result
    }
    // ① 删除前 manifest（`.superagent/归档/<date>/purge-manifest-events-<runId>.json`）
    const date = localDateOf(now)
    const manifestPath = join(ledgerArchiveDateDirOf(workspace, date), `purge-manifest-events-${runId}.json`)
    result.manifestPath = relPathOf(workspace, manifestPath)
    const appendEventFn = typeof deps.appendEvent === 'function' ? deps.appendEvent : undefined
    try {
      await mkdirp(ledgerArchiveDateDirOf(workspace, date), deps)
      await atomicWriteText(manifestPath, `${JSON.stringify({
        kind: 'retention-purge-manifest',
        domain: 'events',
        runId,
        at: now.toISOString(),
        trigger,
        milestoneKey: result.milestoneKey,
        retentionDays,
        cutoff: result.cutoff,
        counts: { ...result.counts },
        beforeSha256: beforeDigest.sha256,
        beforeBytes: beforeDigest.bytes,
        groups: plan.groups,
        sample: plan.sample,
        note: 'events.jsonl 超期行满保留期**真删**前快照（不再移动归档；按行 at 判龄；不可恢复）。',
      }, null, 2)}\n`, deps)
    } catch (error) {
      return { ...result, ok: false, code: 'retention-purge/manifest-failed', message: `写 purge manifest 失败 ⇒ ⛔ 不执行真删：${String(error)}` }
    }
    // ② 并发保护：计划后 events.jsonl 被追加/改写 ⇒ 本次不重写（fail-soft；下次里程碑重试）。
    const nowStat = await statSafe(eventsPath, deps)
    const nowText = await readFileTextSafe(eventsPath, deps)
    if (nowStat === null || nowText === undefined || digestOf(nowText).sha256 !== beforeDigest.sha256) {
      return { ...result, ok: false, code: 'retention-purge/events-changed', message: 'events.jsonl 在计划后发生变化 ⇒ 本次不重写（下次里程碑重试；manifest 已留审计）' }
    }
    // ③ 原子重写真删。
    try {
      await atomicWriteText(eventsPath, plan.keptText, deps)
    } catch (error) {
      return { ...result, ok: false, code: 'retention-purge/events-rewrite-failed', message: `events.jsonl 重写失败（未真删）：${String(error)}` }
    }
    result.changed = true
    // ④ 审计事件（fail-soft）。
    if (typeof appendEventFn === 'function') {
      try {
        await appendEventFn(workspace, {
          kind: RETENTION_PURGE_EVENT,
          domain: 'events',
          runId,
          trigger,
          milestoneKey: result.milestoneKey,
          retentionDays,
          cutoff: result.cutoff,
          counts: { ...result.counts },
          beforeSha256: beforeDigest.sha256,
          beforeBytes: beforeDigest.bytes,
          manifestPath: result.manifestPath,
          at: now.toISOString(),
        })
        result.audit = true
      } catch {
        result.audit = false
      }
    }
    trace(`events purge: deleted=${plan.expiredLines} kept=${plan.keptLines} manifest=${result.manifestPath ?? '-'}`)
    return result
  } catch (error) {
    return { ...result, ok: false, code: 'retention-purge/events-failed', message: `events 行真删失败（fail-soft）：${error instanceof Error ? error.message : String(error)}` }
  }
}
