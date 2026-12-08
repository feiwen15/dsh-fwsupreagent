/**
 * session-cleanup.js — 早期版本 / 0.6.36 环4/8；O5-R2（2026-12-02）按用户裁定 v2 收窄
 *
 * 会话/子代理清理核心（**保留 list + 手动 purge；回收站机制已下线**）。
 *
 * 能力（`superagent_session_cleanup` 工具 → 本模块 `runSessionCleanup`）：
 *   - `list`：只读候选清单 = 已归档会话（registry.archivedSessionIds）∪ state.managers 已归档行
 *               ∪ `.superagent/archive/` 历史 worker seeds ∪ projcache 只读扫描出的历史子代理会话
 *               ∪ 账本里已终态 worker；附 bytes/名称/归属/活跃标记；**零写入**。
 *   - `purge`：**手动永久删除 DSH 会话目录**（不可逆；默认 dryRun=true；显式 ids + 二次确认）。
 *               链 = 只读规划（活跃/归属/候选校验 + 子代理整树收集）→ 先写 purge manifest（path/sha256/bytes）
 *               → 删除会话目录（**父会话连带清理子代理整树**，子会话逐项过安全门）
 *               → 记账 detach / archived·pinned 摘除（只用公开 API）→ 投影缓存清理（域表 delete + 记录文件移除）
 *               → 定时任务经 schedule 移除 → 广播 `api-session/removed`（回退 `session/disposed`）
 *               → DSH 侧残留披露（`residual`：可清面已清；roster 历史条目 needsDshChange）→ 审计 `session-cleanup/purge`。
 *               **无自动调用面**（O5 Q3=A：自动 trash→purge 路径已整条删除）。
 *
 * 安全：id 裸值白名单（`/^[A-Za-z0-9._-]{1,200}$/`，无路径分隔符/`..`）+ 路径规范校验（必须在
 * `<dshHome>/sessions/` 内）+ 活跃会话默认拒绝（lead/origin 会话硬拒绝；live 会话需 force 且 deps.allowLiveDelete，
 * 默认关）+ confirm 二次确认 + 幂等 + 失败 fail-soft 不破坏账本 + manifest 删前落盘可对账。
 *
 * 约束（沿用 host-plane 既有约定）：**零 `@deepseek-ai/*` import**；所有 IO 经 `deps` 注入或 `node:*`；
 * 所有 DSH seam 运行时 `ctx.get(name)` 探测（不可用 fail-soft 记 code，⛔ 不猜、⛔ 不手改宿主文件）；
 * 插件账本写路径只走 `storage.js`（本模块只 append 审计事件，不写 state）；永不抛（结构化返回）。
 * DSH roster 历史成员条目来源=父会话日志 `subagent/catalog` 投影；DSH 0.2.2 无删除/移除成员 API
 * （`docs/插件已知问题.md:37` HOST-01）⇒ 本模块**不写父会话日志**，purge 回执 `residual.memberEntries` 如实披露。
 */
import { createHash } from 'node:crypto'
import { mkdir, open, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'

import { ACTIVE_CHAIN_STATUSES, ACTIVE_TICKET_STATUSES, activeWorkerSessionIdsFromState, archivedSetOf, managerSessionIdsFromState, originSessionIdsFromState, readArchivedWorkerSeeds, workerSessionIdsFromState } from './agents-cleanup.js'
// 早期环2：活跃判定按六态归一化（旧 failed/interrupted/blocked_memory ⇒ needs_you）。
import { codeOfError, errorText, textOf, fromChainStatus, fromTicketStatus } from './status-normalize.js'
import { readSessionLogFirstFrame } from './lead-session.js'
import { candidateFilesOf, resolveDshHome, workspaceOfRecord } from './session-usage.js'
import { seamOf, appendEvent as appendEventReal, readState as readStateReal, isSchemaVersionGateError } from './storage.js'
import { SUPERAGENT_TRASH_DIR, workspaceKeyOf } from './workspace-root.js'

// ---------------------------------------------------------------------------
// 常量 / 安全白名单
// ---------------------------------------------------------------------------

/** 回收站根（相对 workspace）——回收站机制已下线；本目录仅保留 purge manifest 审计面（D1：路径不改）。 */
const TRASH_DIRNAME = SUPERAGENT_TRASH_DIR
const TRASH_MANIFEST_DIRNAME = 'manifest'
/** meta/manifest schema 版本（manifest kind/path 口径沿用旧版）。 */
const SESSION_CLEANUP_SCHEMA_VERSION = 1
/** 工具 action 枚举（同源常量，tools-main 直接用）。O5-R2 v2：仅 list + 手动 purge（trash/restore 已删除）。 */
export const SESSION_CLEANUP_ACTIONS = Object.freeze(['list', 'purge'])
/** 审计事件 kind（事件 kind 零变更：session-cleanup/purge 保留；trash/restore 不再产生）。 */
const SESSION_CLEANUP_EVENT_KINDS = Object.freeze({
  purge: 'session-cleanup/purge',
})
/** sessionId 裸值白名单（rc.3 会话目录名就是 id；⛔ 不允许任何路径分隔符）。 */
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,200}$/
/** 需要探测的 DSH seam（运行时 `ctx.get`；可用/不可用逐项记录）。 */
const SEAM_NAMES = Object.freeze(['dshHomePath', 'sessions', 'agents', 'workspaceRegistry', 'sessionPersistence', 'storageDomain', 'sessionProjectionCache', 'schedule', 'subagents'])
/** purge 二次确认：`confirm:true` 依赖的 dryRun 预览记忆 TTL（同进程；超时须用 confirm:'<id>'）。 */
const DEFAULT_PURGE_PREVIEW_TTL_MS = 10 * 60_000
/** 单次批量操作上限（防御误传全量）。 */
export const MAX_BATCH_IDS = 50
/** 工具回执里的能力边界说明（避免误解「删除≠归档」）。 */
export const SESSION_CLEANUP_LIMITS_NOTE = 'purge=手动永久删除 DSH 会话目录（不可逆；父会话连带清理子代理整树），默认 dryRun=true；二次确认：单 id confirm:"<id>"、批量 confirm:true（须先同进程 dryRun 出清单，TTL 10min）；活跃/live/origin(lead) 会话默认拒绝（live 需 force+插件面 allowLiveDelete，默认关）；无自动删除（回收站/自动 trash→purge 已下线）。DSH roster 历史成员条目来自父会话日志投影、DSH 0.2.2 无删除成员 API ⇒ 回执 residual.memberEntries 如实标 needsDshChange（⛔ 不伪造已抹除）。'
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 默认 fs 操作面（测试注入 `deps.fs` 覆盖以模拟 rm/缓存失败）。 */
const DEFAULT_FS = Object.freeze({ mkdir, readdir, rm, stat, readFile, writeFile, open })

/**
 * 校验一个 sessionId 裸值（白名单 + 无路径分隔符 / `..`）。
 * @returns {{ok:boolean, id:string, code?:string, message?:string}}
 */
export function validateSessionId(value) {
  const id = textOf(value)
  if (id === '') return { ok: false, id: '', code: 'invalid-id', message: 'session id 为空' }
  if (id === '.' || id === '..') return { ok: false, id, code: 'invalid-id', message: 'session id 不得为 "." / ".."' }
  if (!SAFE_SESSION_ID.test(id)) return { ok: false, id, code: 'invalid-id', message: `session id 非法（白名单 ^[A-Za-z0-9._-]{1,200}$）：${id.slice(0, 120)}` }
  // 白名单已排除分隔符；这里再防御性显式判一次（口径可读）。
  if (id.includes('/') || id.includes('\\')) return { ok: false, id, code: 'invalid-id', message: 'session id 不得含路径分隔符' }
  return { ok: true, id }
}

/* 早期版本 R7-B2 / R2-19：路径包含判定单源（path-containment.js#isPathWithinNormalized；
 * 旧实现删除，导出名/口径逐字保持（⛔ 不换成更严格的 isPathWithin））。 */
import { isPathWithinNormalized as isPathInside } from './path-containment.js'
import { writeJsonAtomic as writeAtomicJsonFile } from './atomic-write.js'
// 早期版本 R7-B2 / R2-14：registry 归档集合读取单源（旧 `registry?.archivedSessionIds` 直读删除）。
import { archivedSessionIdsOfRegistry } from './workspace-registry.js'
export { isPathInside }

/** 回收站根（绝对）。 */
export function trashRootOf(workspace) {
  return join(textOf(workspace), TRASH_DIRNAME)
}
/** `<date>` 目录（YYYY-MM-DD；manifest 审计面）。 */
function trashDateDirOf(workspace, date) {
  return join(trashRootOf(workspace), textOf(date))
}
/** purge manifest 路径（声明在 item 目录之外 ⇒ 会话目录删除后仍可审计；D1 路径不改）。 */
export function purgeManifestPathOf(workspace, date, sessionId) {
  return join(trashDateDirOf(workspace, date), TRASH_MANIFEST_DIRNAME, `${textOf(sessionId)}.purge.json`)
}

// 早期版本 R5-L：workspace 归一 key 实现收口到 host/workspace-root.js#workspaceKeyOf
// （旧私有副本 = `normalizeWorkspaceKey` 转发；本环删除并直接 import，比较口径不变）。

// ---------------------------------------------------------------------------
// F1：会话工作区归属判定
//  - 口径 =（`board.js` rowBelongsToWorkspace）：`path.resolve` 归一 +
//    Windows 大小写不敏感 + **精确相等**；缺失/不可解析字段不猜；
//  - 判定顺序（design-card §H.1-1 写死）：
//      ① 会话目录首帧 header.cwd（`readSessionLogFirstFrame`）⇒ 与 workspace 同 key ⇒ match/cross；
//      ② 定位不到/无 cwd ⇒ projcache record 的 workspace（`workspaceOfRecord`）⇒ 同比较；
//      ③ 两者皆无 ⇒ `unknown`（**默认排除**；仅显式 `includeUnknown:true` 才列出）。
//  - 跨区会话 ⛔ 不列进本区候选、⛔ 不计划删除（purge/planPurgeRoot 同口径拒绝）。
// ---------------------------------------------------------------------------

/** 两个路径是否同一工作区（口径：归一 + 精确相等；任一空 ⇒ false）。 */
function sameWorkspaceOf(left, right) {
  const a = workspaceKeyOf(left)
  const b = workspaceKeyOf(right)
  return a !== '' && b !== '' && a === b
}

/** 读会话 projcache 记录的 workspace（归属兜底②；只读；失败 ⇒ ''）。 */
async function projcacheWorkspaceOf({ fs, home, sessionId }) {
  const session = textOf(sessionId)
  const root = textOf(home)
  if (session === '' || root === '') return ''
  const dir = join(root, 'storages', 'session_projcache', 'sessions')
  for (const name of candidateFilesOf(session)) {
    const parsed = await readJsonSafe(fs, join(dir, `${name}.json`))
    if (parsed.ok !== true) continue
    const record = isObject(parsed.value?.record) ? parsed.value.record : parsed.value
    const workspace = workspaceOfRecord(record)
    if (workspace !== '') return workspace
  }
  return ''
}

/**
 * 会话归属判定（F1；纯读）。
 * @param {{workspace:string, sessionId:string, header?:object, index?:object, fs?:object, home?:string, projcacheWorkspace?:string}} input
 *   `header`=已读到的首帧 header（子树成员复用，省一次读）；
 *   `index`=`indexSessionDirs()` 结果（缺省 ⇒ 只能靠 header/projcache）；
 *   `projcacheWorkspace`=调用方已从 projcache 扫描得到的 workspace（省 IO）。
 * @returns {Promise<{verdict:'match'|'cross'|'unknown', workspace:string|null, source:'header-cwd'|'projcache'|null}>}
 */
export async function sessionWorkspaceVerdictOf(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = textOf(i.sessionId)
  const workspace = textOf(i.workspace)
  const fs = isObject(i.fs) ? { ...DEFAULT_FS, ...i.fs } : DEFAULT_FS
  if (sessionId === '' || workspaceKeyOf(workspace) === '') return { verdict: 'unknown', workspace: null, source: null }
  // ① 会话目录首帧 header.cwd
  let header = isObject(i.header) ? i.header : undefined
  if (header === undefined && isObject(i.index)) {
    const located = locateSessionInIndex(i.index, sessionId)
    if (located !== undefined) {
      const headerResult = await readSessionHeaderOfDir(fs, located.dir)
      if (headerResult.ok === true) header = headerResult.header
    }
  }
  const cwd = textOf(header?.cwd)
  if (cwd !== '') {
    return sameWorkspaceOf(cwd, workspace)
      ? { verdict: 'match', workspace: cwd, source: 'header-cwd' }
      : { verdict: 'cross', workspace: cwd, source: 'header-cwd' }
  }
  // ② projcache record workspace
  let recordWorkspace = textOf(i.projcacheWorkspace)
  if (recordWorkspace === '') recordWorkspace = await projcacheWorkspaceOf({ fs, home: textOf(i.home), sessionId })
  if (recordWorkspace !== '') {
    return sameWorkspaceOf(recordWorkspace, workspace)
      ? { verdict: 'match', workspace: recordWorkspace, source: 'projcache' }
      : { verdict: 'cross', workspace: recordWorkspace, source: 'projcache' }
  }
  // ③ 不可判定（默认排除；⛔ 不按「大概率是本区」猜）
  return { verdict: 'unknown', workspace: null, source: null }
}

/** 相对 workspace 的展示路径（Windows 分隔符转 `/`）。 */
function displayRel(workspace, absPath) {
  try {
    const rel = relative(resolve(workspace), resolve(absPath))
    if (rel === '') return '.'
    return rel.split('\\').join('/')
  } catch {
    return String(absPath)
  }
}

// ---------------------------------------------------------------------------
// deps：seam 探测 / home 解析 / IO 注入
// ---------------------------------------------------------------------------

/**
 * 探测全部 seam 可用性（每次调用记录，回执 `seams` 字段）。
 * @returns {Record<string,'available'|'unavailable'>}
 */
export function probeSeams(deps = {}) {
  const out = {}
  for (const name of SEAM_NAMES) {
    const value = seamOf(deps, name)
    if (name === 'dshHomePath') out[name] = typeof value === 'function' ? 'available' : 'unavailable'
    else out[name] = value !== undefined && value !== null ? 'available' : 'unavailable'
  }
  return out
}

/**
 * 生产接线：由 index.js 传入插件 ctx 构造 deps（seam 走 `ctx.get`；emit 走 `ctx.emit`）。
 * @param {object} ctx host plugin ctx
 * @param {{trace?:Function, homeDir?:string, allowLiveDelete?:boolean}} [options]
 * @returns {object} deps
 */
export function buildSessionCleanupDeps(ctx, options = {}) {
  const opts = isObject(options) ? options : {}
  const getSeam = (name) => {
    try { return typeof ctx?.get === 'function' ? ctx.get(name) : undefined } catch { return undefined }
  }
  return {
    getSeam,
    emit: (event, payload) => {
      if (typeof ctx?.emit !== 'function') throw new Error('ctx.emit unavailable')
      ctx.emit(event, payload)
    },
    ...(typeof opts.trace === 'function' ? { trace: opts.trace } : {}),
    ...(textOf(opts.homeDir) !== '' ? { homeDir: textOf(opts.homeDir) } : {}),
    allowLiveDelete: opts.allowLiveDelete === true,
  }
}

/** fs 操作面（`deps.fs` 注入优先，缺项回退真实 fs）。 */
function fsOf(deps) {
  const d = isObject(deps) ? deps : {}
  const custom = isObject(d.fs) ? d.fs : undefined
  return custom === undefined ? DEFAULT_FS : { ...DEFAULT_FS, ...custom }
}

/** 解析 DSH home：显式 homeDir > dshHomePath seam > DSH_HOME/~/.dsh 回退。 */
export function resolveCleanupHome(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const explicit = textOf(d.homeDir)
  if (explicit !== '') return { home: explicit, source: 'explicit' }
  const seamFn = seamOf(d, 'dshHomePath')
  if (typeof seamFn === 'function') {
    try {
      const value = seamFn()
      const home = textOf(value)
      if (home !== '') return { home, source: 'dshHomePath' }
    } catch { /* fall through */ }
  }
  const fallback = textOf(resolveDshHome())
  return fallback === '' ? { home: '', source: 'none' } : { home: fallback, source: 'DSH_HOME' }
}

/** 读 deps 提供的 readState/appendEvent；缺省用真实 storage.js（fail-soft）。 */
async function readStateOf(workspace, deps) {
  const fn = typeof deps?.readState === 'function' ? deps.readState : readStateReal
  try { return await fn(workspace) } catch (error) {
    // 早期版本 / v1 兼容退役 R2：
    // 账本 schema 闸错误 ⛔ 不得吞成 `{}`（否则 activeWorker/activeManager/lead 保护集为空 ⇒ 可能误 purge 活跃会话）。
    if (isSchemaVersionGateError(error)) throw error
    return {}
  }
}

/**
 * 早期版本 / v1 兼容退役 R2：schema 闸错误的**结构化拒绝体**（list/trash 前置拒绝，零写入/零删除）。
 * @param {any} error storage.js#readStateRaw 抛出的 StorageError
 * @param {'list'|'purge'} action
 * @param {object} seams
 */
function schemaBlockedResultOf(error, action, seams) {
  return {
    ok: false,
    action,
    code: error.code,
    message: error.message,
    ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
    ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
    schemaVersion: error.schemaVersion ?? null,
    reason: error.reason ?? null,
    seams,
  }
}
async function appendEventOf(workspace, event, deps) {
  const fn = typeof deps?.appendEvent === 'function' ? deps.appendEvent : appendEventReal
  try { await fn(workspace, event); return true } catch { return false }
}

/** 时间注入（deps.now：Date/ISO/''）。 */
function nowOf(deps) {
  const fn = typeof deps?.now === 'function' ? deps.now : () => new Date()
  let value
  try { value = fn() } catch { value = new Date() }
  const date = value instanceof Date && Number.isFinite(value.getTime()) ? value : new Date(textOf(value) === '' ? 0 : Date.parse(String(value)))
  const safeDate = Number.isFinite(date.getTime()) ? date : new Date()
  const iso = safeDate.toISOString()
  const localDate = `${safeDate.getFullYear()}-${String(safeDate.getMonth() + 1).padStart(2, '0')}-${String(safeDate.getDate()).padStart(2, '0')}`
  return { ms: safeDate.getTime(), iso, date: localDate }
}

// ---------------------------------------------------------------------------
// 通用 IO / 哈希 / 树统计
// ---------------------------------------------------------------------------

async function readdirSafe(fs, dir) {
  try { return await fs.readdir(dir, { withFileTypes: true }) } catch { return [] }
}

/** 目录树统计（bytes/files；上限防失控）。 */
async function treeStatsOf(fs, dir, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 5000
  const out = { dir, bytes: 0, files: 0, dirs: 0, truncated: false }
  const walk = async (current) => {
    const entries = await readdirSafe(fs, current)
    for (const entry of entries) {
      if (out.files + out.dirs >= maxFiles) { out.truncated = true; return }
      const target = join(current, entry.name)
      if (entry.isDirectory()) {
        out.dirs += 1
        await walk(target)
      } else if (entry.isFile()) {
        out.files += 1
        try {
          const info = await fs.stat(target)
          const size = Number(info?.size)
          if (Number.isFinite(size) && size >= 0) out.bytes += size
        } catch { /* 单文件读不到不计 bytes */ }
      }
    }
  }
  await walk(dir)
  return out
}

/** 文件 sha256（流式；失败 ⇒ undefined）。 */
async function sha256OfFile(fs, file) {
  let handle
  try {
    handle = await fs.open(file, 'r')
    const hash = createHash('sha256')
    const buffer = Buffer.alloc(1024 * 1024)
    let position = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, position)
      if (!bytesRead) break
      hash.update(buffer.subarray(0, bytesRead))
      position += bytesRead
    }
    return hash.digest('hex')
  } catch {
    return undefined
  } finally {
    try { if (handle !== undefined) await handle.close() } catch { /* ignore */ }
  }
}

/** 原子写 JSON（单源 = atomic-write.js#writeJsonAtomic：唯一临时名+rename+失败清理；
 *  fs 注入口径不变（deps.fs 逐项覆盖）；失败抛给调用方 fail-soft 处理）。 */
async function writeJsonAtomic(fs, file, value) {
  await writeAtomicJsonFile(file, value, { fs })
}

/** 读 JSON（不存在/损坏 ⇒ {ok:false, code}）。 */
async function readJsonSafe(fs, file) {
  try {
    const text = await fs.readFile(file, 'utf8')
    return { ok: true, value: JSON.parse(text) }
  } catch (error) {
    return { ok: false, code: appCodeOfMissing(error) }
  }
}
function appCodeOfMissing(error) {
  const code = codeOfError(error, '')
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'not-found'
  return code === '' ? 'read-failed' : code
}

/** 删除目录/文件（Windows 句柄占用 ⇒ 有限退避重试）。 */
async function rmWithRetry(fs, target, options = {}) {
  const attempts = Number.isInteger(options.attempts) && options.attempts > 0 ? options.attempts : 4
  const sleep = typeof options.sleep === 'function' ? options.sleep : (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
  let lastCode = ''
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true })
      return { ok: true, attempts: attempt }
    } catch (error) {
      lastCode = codeOfError(error, 'rm-failed')
      if (attempt < attempts) {
        try { await sleep(Math.min(500, 40 * attempt)) } catch { /* ignore */ }
      }
    }
  }
  return { ok: false, code: lastCode || 'rm-failed' }
}

function sessionDirNameCandidatesOf(sessionId) {
  const id = textOf(sessionId)
  const raw = id.replace(/^session-/i, '')
  return [...new Set([id, raw, `session-${raw}`])].filter((name) => name !== '')
}

/**
 * 只读索引 `<dshHome>/sessions/<项目键>/**`（目录名 → 路径；不做正文读取）。
 * 真机实测：会话目录名 = 裸 sessionId 或 `session-<uuid>` 两种（见 seam-probe.json）。
 */
async function indexSessionDirs({ home, fs = DEFAULT_FS, maxProjects = 64 } = {}) {
  const root = join(textOf(home), 'sessions')
  const projectRows = (await readdirSafe(fs, root)).filter((row) => row.isDirectory())
  const byName = new Map()
  const projectDirs = []
  const truncated = projectRows.length > maxProjects
  for (const project of projectRows.slice(0, maxProjects)) {
    const projectDir = join(root, project.name)
    projectDirs.push({ name: project.name, dir: projectDir })
    const entries = (await readdirSafe(fs, projectDir)).filter((row) => row.isDirectory())
    for (const entry of entries) {
      const list = byName.get(entry.name) ?? []
      list.push({ dir: join(projectDir, entry.name), project: project.name })
      byName.set(entry.name, list)
    }
  }
  return { root, projectDirs, byName, truncated }
}

/** 在索引里定位某会话目录（裸 id / 去前缀 / 加前缀候选）。 */
function locateSessionInIndex(index, sessionId) {
  if (!isObject(index)) return undefined
  for (const name of sessionDirNameCandidatesOf(sessionId)) {
    const rows = index.byName.get(name)
    if (Array.isArray(rows) && rows.length > 0) return rows[0]
  }
  return undefined
}

/** 读会话目录的日志首帧 header（type:'session'）。 */
async function readSessionHeaderOfDir(fs, dir) {
  const entries = await readdirSafe(fs, dir)
  const logs = entries
    .filter((row) => row.isFile() && /^session\.v\d+\.jsonl\.zstd$/.test(row.name))
    .map((row) => row.name)
    .sort((left, right) => {
      const leftV = Number((left.match(/^session\.v(\d+)\./) ?? [])[1] ?? 0)
      const rightV = Number((right.match(/^session\.v(\d+)\./) ?? [])[1] ?? 0)
      return rightV - leftV
    })
  if (logs.length === 0) return { ok: false, code: 'no-session-log', dir }
  const logFile = join(dir, logs[0])
  const frame = await readSessionLogFirstFrame(logFile)
  if (frame.ok !== true) return { ok: false, code: frame.code ?? 'frame-failed', dir, logFile }
  for (const line of String(frame.text ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let event
    try { event = JSON.parse(trimmed) } catch { continue }
    if (isObject(event) && event.type === 'session') return { ok: true, header: event, dir, logFile }
  }
  return { ok: false, code: 'no-session-header', dir, logFile }
}

// ---------------------------------------------------------------------------
// 账本侧只读推导（活跃/归属/候选）
// ---------------------------------------------------------------------------

/** 活跃总管 sessionId（running/paused 链 + 活跃票）；已归档行不算活跃。 */
function activeManagerSessionIdsOf(state) {
  const out = new Set()
  try {
    for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      if (!ACTIVE_CHAIN_STATUSES.includes(fromChainStatus(chain))) continue
      const id = textOf(chain.managerSessionId)
      if (id !== '') out.add(id)
    }
    for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
      if (!isObject(ticket)) continue
      if (!ACTIVE_TICKET_STATUSES.includes(fromTicketStatus(ticket.status))) continue
      const id = textOf(ticket.managerSessionId)
      if (id !== '') out.add(id)
    }
  } catch { /* ignore */ }
  return out
}

/** state.managers 中已归档行（archived:true 或 archivedAt 非空）。 */
function archivedManagerRowsOf(state) {
  const out = []
  try {
    const rows = Array.isArray(state?.managers) ? state.managers : (isObject(state?.managers) ? Object.values(state.managers) : [])
    for (const row of rows) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '') continue
      const archived = row.archived === true || textOf(row.archivedAt) !== ''
      if (archived) out.push({ sessionId, name: textOf(row.name) || 'manager', archivedAt: textOf(row.archivedAt) || null })
    }
  } catch { /* ignore */ }
  return out
}

/** state.managers 行 → sessionId→name Map（归属展示用）。 */
function managerNameMapOf(state) {
  const out = new Map()
  try {
    const rows = Array.isArray(state?.managers) ? state.managers : (isObject(state?.managers) ? Object.values(state.managers) : [])
    for (const row of rows) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '' || out.has(sessionId)) continue
      out.set(sessionId, textOf(row.name) || 'manager')
    }
  } catch { /* ignore */ }
  return out
}

/** sessionId → 工单号（workerSessionId / attempts / currentWorkerSessionId）。 */
function ticketBySessionIdOf(state) {
  const out = new Map()
  try {
    for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
      if (!isObject(ticket)) continue
      const ids = [textOf(ticket.workerSessionId), textOf(ticket.currentWorkerSessionId)]
      if (Array.isArray(ticket.attempts)) for (const attempt of ticket.attempts) if (isObject(attempt)) ids.push(textOf(attempt.sessionId))
      for (const id of ids) if (id !== '' && !out.has(id)) out.set(id, { ticketId: textOf(ticket.id), status: textOf(ticket.status), chainId: textOf(ticket.chainId) })
    }
  } catch { /* ignore */ }
  return out
}

/** 归属分类（看板/报告可读）。 */
function sessionOwnerOf({ state, sessionId, header, archived, managersById, ticketsBySession }) {
  const id = textOf(sessionId)
  if (managersById instanceof Map && managersById.has(id)) {
    return { kind: 'manager', name: managersById.get(id) }
  }
  if (ticketsBySession instanceof Map && ticketsBySession.has(id)) {
    const row = ticketsBySession.get(id)
    return { kind: 'worker', ticketId: row.ticketId, status: row.status, ...(row.chainId === '' ? {} : { chainId: row.chainId }) }
  }
  try {
    for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      if (textOf(chain.managerSessionId) === id) return { kind: 'chain-manager', chainId: textOf(chain.id) }
    }
  } catch { /* ignore */ }
  if (textOf(header?.origin) === 'subagent') {
    return { kind: 'subagent', parentSession: textOf(header?.parentSession) || null, delegationDepth: typeof header?.delegationDepth === 'number' ? header.delegationDepth : null }
  }
  if (archived === true) return { kind: 'archived-session' }
  return { kind: 'unknown' }
}

// ---------------------------------------------------------------------------
// list —— 只读候选清单（零写入）
// ---------------------------------------------------------------------------

/**
 * 扫 projcache 目录（只读；按 mtime 倒序，上限截断如实记录）。
 * 用于「历史子代理会话」候选 + 名称/工作区归属。
 * @returns {Promise<{rows:Array<{sessionId:string, title:string, workspace:string, subagent:boolean, running?:string, recordFile:string, bytes:number}>, scanned:number, truncated:boolean, errors:object[]}>}
 */
async function scanProjectionCache({ home, workspace, fs = DEFAULT_FS, maxScan = 400, workspacePrefixMatch = true } = {}) {
  const dir = join(textOf(home), 'storages', 'session_projcache', 'sessions')
  const entries = (await readdirSafe(fs, dir)).filter((row) => row.isFile() && /\.json$/.test(row.name))
  const stats = []
  for (const entry of entries) {
    try {
      const info = await fs.stat(join(dir, entry.name))
      stats.push({ name: entry.name, mtimeMs: Number(info?.mtimeMs) || 0, bytes: Number(info?.size) || 0 })
    } catch { /* skip */ }
  }
  stats.sort((left, right) => right.mtimeMs - left.mtimeMs)
  const truncated = stats.length > maxScan
  const rows = []
  const errors = []
  const workspaceKey = workspaceKeyOf(workspace)
  for (const item of stats.slice(0, maxScan)) {
    const file = join(dir, item.name)
    const parsed = await readJsonSafe(fs, file)
    if (parsed.ok !== true) { if (errors.length < 10) errors.push({ file: item.name, code: parsed.code }); continue }
    const record = isObject(parsed.value?.record) ? parsed.value.record : parsed.value
    const rowsVal = isObject(record?.rows) ? record.rows : {}
    const sessionId = textOf(record?.identity?.id) || textOf(record?.id) || textOf(item.name.replace(/\.json$/i, ''))
    const recordWorkspace = workspaceOfRecord(record)
    const recordKey = workspaceKeyOf(recordWorkspace)
    const workspaceMatch = workspaceKey !== '' && recordKey !== '' && (recordKey === workspaceKey || (workspacePrefixMatch && recordKey.startsWith(`${workspaceKey}/`)))
    const subagentVal = isObject(rowsVal?.subagent) ? rowsVal.subagent.val : undefined
    const subagent = isObject(subagentVal) && Object.keys(subagentVal).length > 0
    if (!workspaceMatch && !subagent) continue
    rows.push({
      sessionId,
      title: textOf(rowsVal?.title?.val),
      workspace: recordWorkspace,
      workspaceMatch,
      subagent,
      recordFile: item.name,
      bytes: item.bytes,
    })
  }
  return { rows, scanned: Math.min(stats.length, maxScan), truncated, errors }
}

/**
 * list 候选（只读；默认 dryRun/readOnly 语义，零写入）。
 * 候选来源：registry.archivedSessionIds ∪ state.managers 已归档行 ∪ `.superagent/archive/` seeds
 *          ∪ projcache 扫描出的历史子代理会话 ∪ 账本里已终态 worker。
 * @returns {Promise<object>} 结构化回执
 */
export async function listSessionCandidates(input = {}) {
  const workspace = textOf(input.workspace)
  const deps = isObject(input.deps) ? input.deps : {}
  const options = isObject(input.options) ? input.options : {}
  const fs = fsOf(deps)
  const seams = probeSeams(deps)
  if (workspace === '') return { ok: false, action: 'list', code: 'session-cleanup/no-workspace', message: 'workspace 为空', seams }
  const homeInfo = resolveCleanupHome(deps)
  const limits = isObject(deps.limits) ? deps.limits : {}
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? Math.min(options.limit, 500) : 100
  const includeArchived = options.includeArchived !== false
  const includeSubagents = options.includeSubagents !== false

  const withBytes = options.withBytes !== false

  let state
  try {
    state = await readStateOf(workspace, deps)
  } catch (error) {
    if (!isSchemaVersionGateError(error)) throw error
    return schemaBlockedResultOf(error, 'list', seams)
  }
  const registry = seamOf(deps, 'workspaceRegistry')
  const agents = seamOf(deps, 'agents')
  const archived = archivedSetOf(archivedSessionIdsOfRegistry(registry))
  const pinned = archivedSetOf(registry?.pinnedSessionIds)
  const activeWorkers = activeWorkerSessionIdsFromState(state)
  const activeManagers = activeManagerSessionIdsOf(state)
  const leadIds = originSessionIdsFromState(state)
  const archiveSeeds = readArchivedWorkerSeeds(workspace)
  const managerRows = archivedManagerRowsOf(state)
  const managersById = managerNameMapOf(state)
  const ticketsBySession = ticketBySessionIdOf(state)
  const workerIds = workerSessionIdsFromState(state)
  const notes = []
  const candidates = new Map()

  const ensure = (sessionId, source) => {
    const id = textOf(sessionId)
    if (id === '') return undefined
    const row = candidates.get(id) ?? { sessionId: id, sources: [], title: '', archived: archived.has(id), pinned: pinned.has(id) }
    if (!row.sources.includes(source)) row.sources.push(source)
    candidates.set(id, row)
    return row
  }
  if (includeArchived) {
    for (const id of archived) ensure(id, 'archived-set')
    for (const row of managerRows) {
      const created = ensure(row.sessionId, 'managers-archived-row')
      if (created !== undefined && row.name !== '') created.title = created.title === '' ? row.name : created.title
    }
    for (const id of archiveSeeds) ensure(id, 'archive-seed')
    for (const id of workerIds) {
      const ticket = ticketsBySession.get(id)
      if (ticket === undefined) continue
      if (ACTIVE_TICKET_STATUSES.includes(fromTicketStatus(ticket.status))) continue
      if (activeWorkers.has(id)) continue
      ensure(id, 'ledger-worker-terminal')
    }
  }

  const index = homeInfo.home === '' ? undefined : await indexSessionDirs({ home: homeInfo.home, fs, maxProjects: Number.isInteger(limits.maxProjects) ? limits.maxProjects : 64 })
  // F1 [design-card §H.1-1②]：projcache 归属兜底表（sessionId → record.workspace）。
  // ⚠ 即使 includeSubagents=false 也做一次只读扫描：F1 归属判定需要 projcache workspace 兜底
  // （跨区子代理记录也计入，但其 workspace 只用于判定/诊断，不会因本表进入候选）。
  const projcacheWorkspaceById = new Map()
  if (homeInfo.home === '') {
    if (includeSubagents) notes.push('dshHome 不可解析 ⇒ 跳过 projcache 子代理扫描（只列账本/registry 候选）')
  } else {
    const scan = await scanProjectionCache({
      home: homeInfo.home,
      workspace,
      fs,
      maxScan: Number.isInteger(limits.maxProjcacheScan) ? limits.maxProjcacheScan : 400,
    })
    for (const row of scan.rows) {
      if (row.workspace !== '') projcacheWorkspaceById.set(row.sessionId, row.workspace)
      if (row.subagent) {
        if (includeSubagents !== true) continue
        const created = ensure(row.sessionId, 'projcache-subagent')
        if (created !== undefined && row.title !== '') created.title = created.title === '' ? row.title : created.title
      } else {
        // 非子代理记录只用于给已有候选补名称（不因此把普通会话列入候选）。
        const existing = candidates.get(row.sessionId)
        if (existing !== undefined && row.title !== '' && existing.title === '') existing.title = row.title
      }
    }
    if (includeSubagents && scan.scanned > 0) notes.push(`projcache 只读扫描 ${scan.scanned} 个记录${scan.truncated ? '（已截断）' : ''}；错误 ${scan.errors.length} 个`)
  }

  // F1：**候选按当前工作区过滤**。
  // 背景：`registry.archivedSessionIds` 是**全局**集合（跨工作区），旧实现把别区已归档会话也列为
  // 本区候选（真机 F1 证据）。这里对每个候选做归属判定：cross ⇒ 排除（计数+明细如实返回）；
  // unknown ⇒ 默认排除（**保守**，仅显式 `includeUnknown:true` 才列出并标注 unverifiable）。
  const includeUnknown = options.includeUnknown === true
  const maxOwnershipHeaderReads = Number.isInteger(limits.maxOwnershipHeaderReads) ? limits.maxOwnershipHeaderReads : 300
  const crossWorkspaceExcluded = []
  const unverifiableExcluded = []
  const unverifiableIds = new Set()
  let crossWorkspaceCount = 0
  let unverifiableCount = 0
  let headerReadBudget = maxOwnershipHeaderReads
  for (const id of [...candidates.keys()]) {
    let headerBudgetLeft = false
    if (index !== undefined && headerReadBudget > 0) { headerReadBudget -= 1; headerBudgetLeft = true }
    const verdict = await sessionWorkspaceVerdictOf({
      workspace,
      sessionId: id,
      ...(headerBudgetLeft ? { index } : {}),
      fs,
      home: homeInfo.home,
      projcacheWorkspace: projcacheWorkspaceById.get(id) ?? '',
    })
    if (verdict.verdict === 'match') continue
    if (verdict.verdict === 'cross') {
      crossWorkspaceCount += 1
      candidates.delete(id)
      if (crossWorkspaceExcluded.length < 20) crossWorkspaceExcluded.push({ sessionId: id, workspace: verdict.workspace, source: verdict.source })
      continue
    }
    unverifiableCount += 1
    if (includeUnknown) { unverifiableIds.add(id); continue }
    candidates.delete(id)
    if (unverifiableExcluded.length < 20) unverifiableExcluded.push({ sessionId: id })
  }
  if (crossWorkspaceCount > 0) {
    notes.push(`F1 工作区隔离：跨区排除 ${crossWorkspaceCount} 个会话（⛔ 不属于本工作区；不列为候选、不删除）`)
  }
  if (unverifiableCount > 0) {
    notes.push(includeUnknown
      ? `F1 归属不可判定 ${unverifiableCount} 个会话已按 includeUnknown:true 列出（project=null，⛔ 默认不列）`
      : `F1 归属不可判定 ${unverifiableCount} 个会话已排除（无 header.cwd 且无 projcache workspace；includeUnknown:true 可列出）`)
  }

  // 过滤/排序：archived 优先、其次子代理/账本；限制条数（避免大机器一次吐上千行）。
  const priorityOf = (row) => (row.sources.includes('archived-set') ? 0 : row.sources.includes('managers-archived-row') ? 1 : row.sources.includes('archive-seed') ? 2 : row.sources.includes('ledger-worker-terminal') ? 3 : 4)
  const allIds = [...candidates.keys()].sort((left, right) => {
    const delta = priorityOf(candidates.get(left)) - priorityOf(candidates.get(right))
    return delta !== 0 ? delta : left.localeCompare(right)
  })
  const listedIds = allIds.slice(0, limit)
  const rows = []
  let liveCount = 0
  let activeCount = 0
  for (const id of listedIds) {
    const base = candidates.get(id)
    const located = index === undefined ? undefined : locateSessionInIndex(index, id)
    let header
    let dirMissing = located === undefined
    let stats
    if (located !== undefined) {
      const headerResult = await readSessionHeaderOfDir(fs, located.dir)
      if (headerResult.ok === true) header = headerResult.header
      if (withBytes) stats = await treeStatsOf(fs, located.dir, { maxFiles: Number.isInteger(limits.maxTreeFiles) ? limits.maxTreeFiles : 5000 })
    }
    let live = false
    try { live = agents !== undefined && typeof agents.get === 'function' && agents.get(id) !== undefined } catch { live = false }
    const active = live || activeWorkers.has(id) || activeManagers.has(id) || leadIds.has(id)
    if (live) liveCount += 1
    if (active) activeCount += 1
    rows.push({
      sessionId: id,
      name: base.title !== '' ? base.title : id,
      sources: base.sources.slice(),
      owner: sessionOwnerOf({ state, sessionId: id, header, archived: base.archived, managersById, ticketsBySession }),
      archived: base.archived,
      pinned: base.pinned,
      live,
      active,
      leadProtected: leadIds.has(id),
      bytes: stats?.bytes ?? null,
      files: stats?.files ?? null,
      dirMissing,
      sessionDir: located === undefined ? null : located.dir,
      // F1 [design-card §H.1-1③]：归属校验结果（`includeUnknown:true` 列出的不可判定行标 false +
      // project 为 null；默认路径全部 true，⛔ 不伪造「已验证」）。
      workspaceVerified: unverifiableIds.has(id) !== true,
      ...(unverifiableIds.has(id) ? { unverifiable: true } : {}),
      // design-card §H.1-1③「仅显式 includeUnknown:true 才列出（回执标注 project=null）」：
      // 归属不可判定行项目名不可信 ⇒ 置 null（⛔ 不用 DSH 项目目录名冒充工作区归属）。
      project: unverifiableIds.has(id) ? null : (located === undefined ? null : located.project),
      header: header === undefined ? null : {
        id: textOf(header.id),
        parentSession: textOf(header.parentSession) || null,
        origin: textOf(header.origin) || null,
        delegationDepth: typeof header.delegationDepth === 'number' ? header.delegationDepth : null,
        cwd: textOf(header.cwd) || null,
        createdAt: textOf(header.createdAt) || null,
      },

    })
  }

  return {
    ok: true,
    action: 'list',
    readOnly: true,
    dryRun: true,
    workspace,
    dshHome: homeInfo.home === '' ? null : homeInfo.home,
    dshHomeSource: homeInfo.source,
    sessionsRoot: index === undefined ? null : index.root,
    seams,
    counts: {
      archivedIds: archived.size,
      managersArchivedRows: managerRows.length,
      archiveSeeds: archiveSeeds.size,
      ledgerWorkers: workerIds.size,
      candidates: allIds.length,
      listed: rows.length,
      live: liveCount,
      active: activeCount,
      // F1 [design-card §H.1-2]：跨区/不可判定排除计数（如实返回；明细见 `excluded`，cap 20）。
      crossWorkspaceExcluded: crossWorkspaceCount,
      unverifiableExcluded: unverifiableCount,
      crossWorkspaceSkipped: crossWorkspaceCount,
      workspaceFilter: 'F1:workspace-scoped',
    },
    // F1：排除明细（cap 20；完整计数见 counts）——面板/工具/报告可直接核对，不静默丢弃。
    excluded: {
      crossWorkspace: crossWorkspaceExcluded,
      unverifiable: unverifiableExcluded,
    },
    includeUnknown: includeUnknown === true,
    truncated: {
      candidates: allIds.length > listedIds.length,
      projects: index?.truncated === true,
    },
    limitsNote: SESSION_CLEANUP_LIMITS_NOTE,
    notes,
    candidates: rows,
  }
}
// ---------------------------------------------------------------------------
// 子代理整树收集（官方 listDescendants 优先 → sessionPersistence header → 磁盘 header 兜底）
// ---------------------------------------------------------------------------

/**
 * 收集 root 的整棵子代理树（含 root 自身）。
 * 优先 `subagents.listDescendants(root)`（rc.3 存在；冷会话可用性留环8 真机）；
 * 兜底 `sessionPersistence.list()` 的 header.parentSession BFS；再兜底磁盘 header 扫描（有上限）。
 * @returns {Promise<{ids:string[], nodes:object[], sources:object, truncated:boolean}>}
 */
async function collectSessionSubtree({ deps, fs, home, index, rootId, limits = {} } = {}) {
  const maxNodes = Number.isInteger(limits.maxSubtreeNodes) && limits.maxSubtreeNodes > 0 ? limits.maxSubtreeNodes : 200
  const maxHeaderScan = Number.isInteger(limits.maxHeaderScan) && limits.maxHeaderScan > 0 ? limits.maxHeaderScan : 300
  const sources = { official: { attempted: false, ok: false, ids: [], code: null }, persistence: { attempted: false, ok: false, code: null }, disk: { attempted: false, ok: false, code: null, scanned: 0, truncated: false } }

  const officialIds = []
  const subagents = seamOf(deps, 'subagents')
  if (subagents !== undefined && typeof subagents.listDescendants === 'function') {
    sources.official.attempted = true
    try {
      const rows = await subagents.listDescendants(rootId)
      for (const row of Array.isArray(rows) ? rows : []) {
        const id = textOf(typeof row === 'string' ? row : row?.id)
        if (id !== '' && id !== rootId) officialIds.push(id)
      }
      sources.official.ok = true
      sources.official.ids = [...new Set(officialIds)]
    } catch (error) {
      sources.official.code = codeOfError(error, 'subagents-failed')
    }
  }

  let parentMap
  const persistence = seamOf(deps, 'sessionPersistence')
  if (persistence !== undefined && typeof persistence.list === 'function') {
    sources.persistence.attempted = true
    try {
      const rows = await persistence.list()
      parentMap = new Map()
      for (const row of Array.isArray(rows) ? rows : []) {
        const header = isObject(row?.header) ? row.header : undefined
        const id = textOf(header?.id)
        if (id === '') continue
        parentMap.set(id, textOf(header?.parentSession))
      }
      sources.persistence.ok = true
    } catch (error) {
      sources.persistence.code = codeOfError(error, 'persistence-failed')
    }
  }

  if (parentMap === undefined) {
    sources.disk.attempted = true
    parentMap = new Map()
    if (index !== undefined && typeof index.root === 'string') {
      const projectRows = (await readdirSafe(fs, index.root)).filter((row) => row.isDirectory())
      outer: for (const project of projectRows) {
        const sessionRows = (await readdirSafe(fs, join(index.root, project.name))).filter((row) => row.isDirectory())
        for (const sessionRow of sessionRows) {
          if (sources.disk.scanned >= maxHeaderScan) { sources.disk.truncated = true; break outer }
          sources.disk.scanned += 1
          const headerResult = await readSessionHeaderOfDir(fs, join(index.root, project.name, sessionRow.name))
          if (headerResult.ok !== true) continue
          const id = textOf(headerResult.header.id)
          if (id === '') continue
          parentMap.set(id, textOf(headerResult.header.parentSession))
        }
      }
      sources.disk.ok = parentMap.size > 0
      sources.disk.code = parentMap.size > 0 ? null : 'no-headers'
    } else {
      sources.disk.code = 'no-session-index'
    }
  }

  const ids = new Set([rootId])
  const queue = [rootId]
  let truncated = false
  while (queue.length > 0) {
    const parent = queue.shift()
    for (const [id, parentSession] of parentMap.entries()) {
      if (parentSession !== parent || ids.has(id)) continue
      if (ids.size >= maxNodes) { truncated = true; break }
      ids.add(id)
      queue.push(id)
    }
    if (truncated) break
  }
  for (const id of officialIds) {
    if (ids.size >= maxNodes) { truncated = true; break }
    ids.add(id)
  }
  if (sources.disk.truncated || sources.official.ids.length > maxNodes) truncated = true

  const nodes = []
  for (const id of ids) {
    const located = locateSessionInIndex(index, id)
    if (located === undefined) {
      nodes.push({ sessionId: id, dir: null, project: null, logFile: null, header: null, dirMissing: true })
      continue
    }
    const headerResult = await readSessionHeaderOfDir(fs, located.dir)
    nodes.push({
      sessionId: id,
      dir: located.dir,
      project: located.project,
      logFile: headerResult.ok === true ? headerResult.logFile : null,
      header: headerResult.ok === true ? headerResult.header : null,
      headerCode: headerResult.ok === true ? null : headerResult.code,
      dirMissing: false,
    })
  }
  // 子代理先于父（迁移/恢复顺序无关，但报告可读）；root 永远第一个。
  nodes.sort((left, right) => (left.sessionId === rootId ? -1 : right.sessionId === rootId ? 1 : left.sessionId.localeCompare(right.sessionId)))
  return { ids: [...ids], nodes, sources, truncated }
}

// ---------------------------------------------------------------------------
// 投影缓存 / 定时任务捕获（purge 四件清理用；只读）
// ---------------------------------------------------------------------------

/** 读 session 的 projcache 文件清单（只读；含 `.bak.*` 变体）。 */
async function captureProjectionCacheFiles(fs, home, sessionId) {
  const dir = join(textOf(home), 'storages', 'session_projcache', 'sessions')
  const names = candidateFilesOf(sessionId)
  const rows = []
  const entries = await readdirSafe(fs, dir)
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const matches = names.some((name) => entry.name === name || entry.name.startsWith(`${name}.bak`))
    if (!matches) continue
    let bytes = null
    try { const info = await fs.stat(join(dir, entry.name)); bytes = Number(info?.size) ?? null } catch { bytes = null }
    rows.push({ dir, name: entry.name, bytes })
  }
  return { dir, files: rows }
}

/** 捕获绑定该会话的定时任务（只读快照）。 */
async function captureSchedulesOf(schedule, sessionId) {
  const out = { available: false, rows: [], code: null }
  if (schedule === undefined || schedule === null || typeof schedule.catalog !== 'function') return out
  out.available = true
  try {
    const tasks = await schedule.catalog()
    for (const task of Array.isArray(tasks) ? tasks : []) {
      const id = textOf(task?.id)
      if (id === '') continue
      const targetSessionId = textOf(task?.target?.sessionId)
      const involved = Array.isArray(task?.involvedSessionIds) ? task.involvedSessionIds.map((item) => textOf(item)) : []
      if (targetSessionId !== sessionId && !involved.includes(sessionId)) continue
      out.rows.push({ id, title: textOf(task?.title), kind: textOf(task?.kind), status: textOf(task?.status), target: { kind: textOf(task?.target?.kind), sessionId: targetSessionId } })
    }
  } catch (error) {
    out.code = codeOfError(error, 'schedule-catalog-failed')
  }
  return out
}

// ---------------------------------------------------------------------------
// purge 规划辅助（id 归一 / 预览行）
// ---------------------------------------------------------------------------

/**
 * 拆分 ids 入参：非法裸值（含空串/路径穿越）进 refused（⛔ 不静默丢弃，供回执如实报告）。
 * @returns {{raw:any[], ids:string[], refused:object[]}}
 */
function splitCleanupIds(input) {
  const raw = input === undefined ? [] : (Array.isArray(input) ? input : [input])
  const ids = []
  const refused = []
  for (const value of raw) {
    const valid = validateSessionId(value)
    if (valid.ok !== true) {
      refused.push({ sessionId: textOf(value), code: valid.code ?? 'invalid-id', message: valid.message })
      continue
    }
    if (!ids.includes(valid.id)) ids.push(valid.id)
  }
  return { raw, ids, refused }
}

async function existsOf(fs, target) {
  try { await fs.stat(target); return true } catch { return false }
}

/** 构造一条 list 行（dryRun 预览用；与 list 回执同形）。 */
function previewRowOf(node, extra = {}) {
  return {
    sessionId: node.sessionId,
    dir: node.dir,
    project: node.project,
    dirMissing: node.dirMissing === true,
    header: node.header === null ? null : {
      parentSession: textOf(node.header?.parentSession) || null,
      origin: textOf(node.header?.origin) || null,
      cwd: textOf(node.header?.cwd) || null,
      createdAt: textOf(node.header?.createdAt) || null,
    },
    active: extra.active === true,
    live: extra.live === true,
    archived: extra.archived === true,
    bytes: Number.isFinite(extra.bytes) ? extra.bytes : null,
  }
}

/**
 * 计划一个 root 的 purge（只读探测 + 活跃/候选/归属校验；不写任何文件）。
 * 口径（O5-verdict v2 §2.3）：purge=**直接永久删 DSH 会话目录**（不再要求先 trash）；
 * 父会话连带其子代理整树（collectSessionSubtree），子会话逐项过同一安全门。
 * @returns {Promise<{ok:boolean, code?:string, message?:string, refusals?:object[], plan?:object}>}
 */
async function planPurgeRoot({ workspace, deps, fs, home, index, rootId, state, registry, agents, force }) {
  const located = locateSessionInIndex(index, rootId)
  if (located === undefined) return { ok: false, code: 'session-dir-missing' }
  if (!isPathInside(index.root, located.dir)) return { ok: false, code: 'path-outside-sessions' }
  const limits = isObject(deps.limits) ? deps.limits : {}
  const subtree = await collectSessionSubtree({ deps, fs, home, index, rootId, limits })
  const archived = archivedSetOf(archivedSessionIdsOfRegistry(registry))
  const pinned = archivedSetOf(registry?.pinnedSessionIds)
  const activeWorkers = activeWorkerSessionIdsFromState(state)
  const activeManagers = activeManagerSessionIdsOf(state)
  const leadIds = originSessionIdsFromState(state)
  const archiveSeeds = readArchivedWorkerSeeds(workspace)
  const managers = managerSessionIdsFromState(state)
  const tickets = ticketBySessionIdOf(state)
  const members = []
  const refusals = []
  for (const node of subtree.nodes) {
    if (node.dirMissing === true || node.dir === null) {
      refusals.push({ sessionId: node.sessionId, code: 'session-dir-missing' })
      continue
    }
    let live = false
    try { live = agents !== undefined && typeof agents.get === 'function' && agents.get(node.sessionId) !== undefined } catch { live = false }
    const ledgerActive = activeWorkers.has(node.sessionId) || activeManagers.has(node.sessionId)
    const leadProtected = leadIds.has(node.sessionId)
    const stats = await treeStatsOf(fs, node.dir, { maxFiles: Number.isInteger(limits.maxTreeFiles) ? limits.maxTreeFiles : 5000 })
    const cache = await captureProjectionCacheFiles(fs, home, node.sessionId)
    const schedules = await captureSchedulesOf(seamOf(deps, 'schedule'), node.sessionId)
    members.push({
      sessionId: node.sessionId,
      dir: node.dir,
      project: node.project,
      logFile: node.logFile,
      header: node.header,
      bytes: stats.bytes,
      files: stats.files,
      live,
      ledgerActive,
      leadProtected,
      projcacheFiles: cache.files,
      schedules: schedules.rows,
      scheduleServiceAvailable: schedules.available,
      wasArchived: archived.has(node.sessionId),
      wasPinned: pinned.has(node.sessionId),
    })
  }
  // F1：**子代理整树成员归属校验**（root 是本区时仍逐成员验证；跨区成员 ⇒ refuse 整 root；
  // 无法判定 ⇒ 保守 refuse 整 root ⛔ 不把别区子代理随 root 删除）。
  for (const node of subtree.nodes) {
    if (node.dirMissing === true || node.dir === null) continue
    const verdict = await sessionWorkspaceVerdictOf({
      workspace,
      sessionId: node.sessionId,
      header: node.header === null ? undefined : node.header,
      index,
      fs,
      home,
    })
    if (verdict.verdict === 'match') continue
    if (verdict.verdict === 'cross') {
      return {
        ok: false,
        code: 'cross-workspace-refused',
        message: `子代理树成员 ${node.sessionId} 属于工作区 ${verdict.workspace}（⛔ 跨区；拒绝整树 purge，零删除）`,
        refusals,
      }
    }
    return {
      ok: false,
      code: 'workspace-unverifiable-refused',
      message: `子代理树成员 ${node.sessionId} 工作区归属不可判定（无 header.cwd/projcache）⇒ 保守拒绝整树`,
      refusals,
    }
  }
  // 策略校验（root 级；成员=整树一并处理）。
  const rootMember = members.find((member) => member.sessionId === rootId)
  if (rootMember === undefined) return { ok: false, code: 'session-dir-missing', refusals }
  const leadHit = members.find((member) => member.leadProtected === true)
  if (leadHit !== undefined) return { ok: false, code: 'lead-session-refused', message: `会话 ${leadHit.sessionId} 是账本 origin/秘书会话，⛔ 永不删除`, refusals }
  const liveHit = members.find((member) => member.live === true)
  if (liveHit !== undefined && !(force === true && deps.allowLiveDelete === true)) {
    return { ok: false, code: 'live-session-refused', message: `会话 ${liveHit.sessionId} 正在运行（live agent）⇒ 默认拒绝；需 force:true 且插件面 allowLiveDelete 开启（默认关）`, refusals }
  }
  const activeHit = members.find((member) => member.ledgerActive === true)
  if (activeHit !== undefined && force !== true) {
    return { ok: false, code: 'active-session-refused', message: `会话 ${activeHit.sessionId} 被活跃工单/链引用 ⇒ 默认拒绝（force:true 可显式放行并进报告）`, refusals }
  }
  const rootHeaderOrigin = textOf(rootMember.header?.origin)
  const isCandidate = archived.has(rootId) || pinned.has(rootId) || archiveSeeds.has(rootId) || rootHeaderOrigin === 'subagent' || managers.has(rootId) || tickets.has(rootId)
  if (isCandidate !== true && force !== true) {
    return { ok: false, code: 'not-candidate', message: `会话 ${rootId} 不在候选集（已归档/已置顶/归档种子/子代理/账本登记）⇒ 需 force:true 显式放行`, refusals }
  }
  return {
    ok: true,
    plan: {
      rootId,
      sessionsRoot: index.root,
      members,
      forced: force === true,
      forcedActive: activeHit !== undefined,
      forcedLive: liveHit !== undefined,
      treeSources: subtree.sources,
      treeTruncated: subtree.truncated,
      wasArchivedRoot: archived.has(rootId),
    },
  }
}

/** 记账 detach（公开 API：registry.list() → entity.detachSession）。 */
async function detachWorkspaceAccounting(registry, sessionId) {
  if (registry === undefined || registry === null || typeof registry.list !== 'function') return { ok: false, code: 'registry-unavailable' }
  let detached = false
  try {
    const list = registry.list()
    for (const entity of Array.isArray(list) ? list : []) {
      let ids
      try { ids = Array.isArray(entity?.sessionIds) ? [...entity.sessionIds] : [] } catch { ids = [] }
      if (!ids.includes(sessionId)) continue
      await entity.detachSession(sessionId)
      detached = true
    }
    return { ok: true, detached }
  } catch (error) {
    return { ok: false, code: errorText(error).includes('not accounted') ? 'detach-not-accounted' : 'detach-failed', message: errorText(error), detached }
  }
}

/** archived/pinned 摘除（只用公开 API；不可用 fail-soft 记 code）。 */
async function settleArchiveAndPin(registry, sessionId) {
  const out = { unarchive: null, unpin: null }
  if (registry === undefined || registry === null) {
    out.unarchive = { ok: false, code: 'registry-unavailable' }
    out.unpin = { ok: false, code: 'registry-unavailable' }
    return out
  }
  if (typeof registry.unarchiveSession === 'function') {
    try { await registry.unarchiveSession(sessionId); out.unarchive = { ok: true } } catch (error) { out.unarchive = { ok: false, code: codeOfError(error, 'unarchive-failed'), message: errorText(error) } }
  } else {
    out.unarchive = { ok: false, code: 'unarchive-unavailable' }
  }
  if (typeof registry.unpinSession === 'function') {
    try { await registry.unpinSession(sessionId); out.unpin = { ok: true } } catch (error) { out.unpin = { ok: false, code: codeOfError(error, 'unpin-failed'), message: errorText(error) } }
  } else {
    out.unpin = { ok: false, code: 'unpin-unavailable' }
  }
  return out
}

/**
 * 投影缓存清理（DSH 可清面，purge 直删版）：storageDomain 域表 delete（运行时权威）→ 记录文件移除。
 * 无回收站备份（purge 不可逆；manifest 已含投影缓存文件清单 path/bytes 供对账）。
 */
async function cleanProjectionCache({ fs, deps, member, failures }) {
  const out = { domainDelete: null, removed: [], failures: [] }
  if (!Array.isArray(member.projcacheFiles) || member.projcacheFiles.length === 0) return out
  // 域表 delete：runtime 权威清理（内存 dirty map + per-record 文件）；不可用 ⇒ 记 code 继续文件清理。
  const storageDomain = seamOf(deps, 'storageDomain')
  if (storageDomain === undefined || storageDomain === null || typeof storageDomain.get !== 'function') {
    out.domainDelete = { ok: false, code: 'storageDomain-unavailable' }
  } else {
    try {
      const domain = storageDomain.get('session_projcache')
      const table = domain !== undefined && domain !== null && typeof domain.table === 'function' ? domain.table('sessions') : undefined
      if (table === undefined || table === null || typeof table.delete !== 'function') out.domainDelete = { ok: false, code: 'table-delete-unavailable' }
      else { await table.delete(member.sessionId); out.domainDelete = { ok: true } }
    } catch (error) {
      out.domainDelete = { ok: false, code: codeOfError(error, 'cache-domain-delete-failed'), message: errorText(error) }
    }
  }
  for (const file of member.projcacheFiles) {
    try { await fs.rm(join(file.dir, file.name), { force: true }); out.removed.push(file.name) } catch (error) {
      const row = { step: 'projection-cache-remove', sessionId: member.sessionId, file: file.name, code: codeOfError(error, 'cache-remove-failed'), message: errorText(error) }
      out.failures.push(row)
      if (Array.isArray(failures)) failures.push(row)
    }
  }
  if (out.failures.length > 0) {
    const row = { step: 'projection-cache', sessionId: member.sessionId, code: out.failures[0].code, message: `failures=${out.failures.length}` }
    if (Array.isArray(failures)) failures.push(row)
  }
  return out
}

/** 定时任务移除（schedule 服务；fail-soft）。 */
async function removeSessionSchedules(schedule, sessionId, captured) {
  const out = { stopped: null, deleted: [], failures: [] }
  if (schedule === undefined || schedule === null) {
    out.failures.push({ step: 'schedule', sessionId, code: 'schedule-unavailable' })
    return out
  }
  if (typeof schedule.stopSessionTasks === 'function') {
    try { await schedule.stopSessionTasks(sessionId); out.stopped = { ok: true } } catch (error) {
      out.stopped = { ok: false, code: codeOfError(error, 'schedule-stop-failed') }
      out.failures.push({ step: 'schedule-stop', sessionId, code: out.stopped.code, message: errorText(error) })
    }
  } else {
    out.stopped = { ok: false, code: 'stopSessionTasks-unavailable' }
  }
  if (typeof schedule.edit === 'function' && Array.isArray(captured)) {
    for (const task of captured) {
      try {
        const result = await schedule.edit({ id: task.id, action: 'delete' }, '')
        if (result?.deleted === true) out.deleted.push(task.id)
        else if (textOf(result?.code) === 'schedule_not_found') out.alreadyRemoved = [...(Array.isArray(out.alreadyRemoved) ? out.alreadyRemoved : []), task.id]
        else out.failures.push({ step: 'schedule-delete', sessionId, scheduleId: task.id, code: textOf(result?.code) || 'schedule-delete-not-confirmed' })
      } catch (error) {
        out.failures.push({ step: 'schedule-delete', sessionId, scheduleId: task.id, code: codeOfError(error, 'schedule-delete-failed'), message: errorText(error) })
      }
    }
  }
  return out
}

/** 广播：优先 api-session/removed；失败回退 session/disposed；都失败 fail-soft 记 code。 */
function broadcastSessionRemoved(deps, sessionId) {
  const emit = typeof deps?.emit === 'function' ? deps.emit : undefined
  if (emit === undefined) return { ok: false, code: 'emit-unavailable', sessionId }
  try {
    emit('api-session/removed', sessionId)
    return { ok: true, event: 'api-session/removed', sessionId }
  } catch (error) {
    const firstCode = codeOfError(error, 'emit-failed')
    try {
      emit('session/disposed', { id: sessionId })
      return { ok: true, event: 'session/disposed', fallback: true, firstCode, sessionId }
    } catch (secondError) {
      return { ok: false, code: 'emit-failed', event: null, firstCode, message: errorText(secondError), sessionId }
    }
  }
}

/** live 会话 best-effort teardown（仅 force+allowLiveDelete 用；不碰 sessions.store 内部结构）。 */
async function teardownLiveSession({ deps, agents, sessions, sessionId }) {
  const steps = []
  try {
    const agent = agents !== undefined && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (agent !== undefined && agent !== null && typeof agent.cancel === 'function') {
      try { agent.cancel({ kind: 'user' }); steps.push({ step: 'live-cancel', ok: true }) } catch (error) { steps.push({ step: 'live-cancel', ok: false, code: codeOfError(error, 'cancel-failed') }) }
    }
  } catch (error) { steps.push({ step: 'live-cancel', ok: false, code: codeOfError(error, 'cancel-failed') }) }
  try {
    const session = sessions !== undefined && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
    if (session !== undefined && typeof sessions.flush === 'function') {
      try { await sessions.flush(session); steps.push({ step: 'live-flush', ok: true }) } catch (error) { steps.push({ step: 'live-flush', ok: false, code: codeOfError(error, 'flush-failed') }) }
    }
  } catch (error) { steps.push({ step: 'live-flush', ok: false, code: codeOfError(error, 'flush-failed') }) }
  return { ok: steps.every((row) => row.ok !== false), steps, note: 'detach 无公开 entry 入口 ⇒ 不碰 sessions.store 内部结构；目录可能被句柄占用 ⇒ move 失败会如实记录' }
}

function pushFailureRow(failures, row) {
  if (Array.isArray(failures)) failures.push(row)
}

/**
 * 早期版本 R6：**已 purge（已删除）会话 id 只读清单**——供面板子代理区四数
 * 「已删除」计数（purge manifest = `.superagent/回收站/<date>/manifest/*.purge.json`）。
 * ⛔ 零写入、不碰宿主会话存储；purge 不可恢复但 manifest 可查（与 purgeSessions 同源目录口径）。
 * 去重按 sessionId（manifest 内 sessionId 优先，缺省用文件名去掉 `.purge.json`）。
 *
 * @param {{workspace:string, deps?:object, maxDates?:number, maxItemsPerDate?:number}} input
 * @returns {Promise<{ok:boolean, action:'list-purged', readOnly:true, workspace:string,
 *   ids:string[], items:Array<{sessionId:string,date:string,manifestPath:string}>, count:number,
 *   scanned:number, code?:string, message?:string}>}
 */
export async function listPurgedSessionIds(input = {}) {
  const workspace = textOf(input?.workspace)
  const deps = isObject(input?.deps) ? input.deps : {}
  const empty = (extra = {}) => ({ ok: false, action: 'list-purged', readOnly: true, workspace, ids: [], items: [], count: 0, scanned: 0, ...extra })
  if (workspace === '') return empty({ code: 'session-cleanup/no-workspace', message: 'workspace 为空' })
  try {
    const fs = fsOf(deps)
    const maxDates = Number.isInteger(input?.maxDates) && input.maxDates > 0 ? input.maxDates : 40
    const maxItemsPerDate = Number.isInteger(input?.maxItemsPerDate) && input.maxItemsPerDate > 0 ? input.maxItemsPerDate : 500
    const root = trashRootOf(workspace)
    const dateDirs = (await readdirSafe(fs, root)).filter((row) => row.isDirectory()).map((row) => row.name).sort().reverse()
    const ids = []
    const items = []
    const seen = new Set()
    let scanned = 0
    for (const date of dateDirs.slice(0, maxDates)) {
      const manifestDir = join(trashDateDirOf(workspace, date), TRASH_MANIFEST_DIRNAME)
      const files = (await readdirSafe(fs, manifestDir))
        .filter((row) => row.isFile() && row.name.endsWith('.purge.json'))
        .map((row) => row.name)
        .slice(0, maxItemsPerDate)
      for (const file of files) {
        scanned += 1
        const manifestPath = join(manifestDir, file)
        const parsed = await readJsonSafe(fs, manifestPath)
        const manifest = parsed.ok === true && isObject(parsed.value) ? parsed.value : {}
        const fromManifest = textOf(manifest.sessionId)
        const fromFile = textOf(file).replace(/\.purge\.json$/i, '')
        const sessionId = fromManifest !== '' ? fromManifest : fromFile
        if (sessionId === '' || seen.has(sessionId)) continue
        seen.add(sessionId)
        ids.push(sessionId)
        items.push({ sessionId, date: textOf(date), manifestPath })
      }
    }
    return { ok: true, action: 'list-purged', readOnly: true, workspace, ids, items, count: ids.length, scanned }
  } catch (error) {
    return empty({ code: 'session-cleanup/internal', message: errorText(error) })
  }
}

// ---------------------------------------------------------------------------
// purge —— 手动永久删 DSH 会话目录（dryRun 默认 true；confirm 二次确认 + manifest）
// ---------------------------------------------------------------------------

/** 最近一次 purge dryRun 清单（同进程；confirm:true 依赖它 = “已出清单”）。 */
const purgePreviewMemo = new Map()

/** 测试/运维用：清空 purge 预览记忆。 */
export function clearSessionCleanupPreviewMemo() {
  purgePreviewMemo.clear()
}

/** 二次确认判定（单 id ⇒ confirm:'<id>'；批量 ⇒ confirm:true + 已出过 dryRun 清单）。 */
export function resolvePurgeConfirm({ workspace, ids, confirm, nowMs, ttlMs }) {
  const list = Array.isArray(ids) ? ids : []
  const text = typeof confirm === 'string' ? confirm.trim() : ''
  if (list.length === 1 && text !== '' && text === list[0]) return { ok: true, mode: 'id', reason: 'confirm 等于目标 id' }
  if (confirm === true) {
    const memo = purgePreviewMemo.get(workspaceKeyOf(workspace))
    const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_PURGE_PREVIEW_TTL_MS
    if (memo !== undefined && Number.isFinite(memo.atMs) && nowMs - memo.atMs <= ttl && list.every((id) => memo.ids.has(id))) {
      return { ok: true, mode: 'preview', reason: '已出 dryRun 清单（同进程 TTL 内）' }
    }
    return { ok: false, mode: 'preview-missing', reason: 'confirm:true 需先在同一进程跑 purge dryRun 出清单（TTL 10min）；或单 id 用 confirm:"<id>"' }
  }
  return { ok: false, mode: 'none', reason: "缺少二次确认：单 id 传 confirm:'<id>'；批量传 confirm:true 且已出 dryRun 清单" }
}

/** 递归列出目录内文件（manifest 用；上限截断）。 */
async function walkFilesOf(fs, dir, options = {}) {
  const maxFiles = Number.isInteger(options.maxFiles) && options.maxFiles > 0 ? options.maxFiles : 2000
  const files = []
  let truncated = false
  const walk = async (current) => {
    const entries = await readdirSafe(fs, current)
    for (const entry of entries) {
      if (files.length >= maxFiles) { truncated = true; return }
      const target = join(current, entry.name)
      if (entry.isDirectory()) { await walk(target); continue }
      if (!entry.isFile()) continue
      let bytes = null
      try { const info = await fs.stat(target); bytes = Number(info?.size) ?? null } catch { bytes = null }
      files.push({ path: target, rel: relative(dir, target).split('\\').join('/'), bytes })
    }
  }
  await walk(dir)
  return { files, truncated }
}

/**
 * DSH 侧可见残留披露（Q2 用户追加需求；⛔ 不伪造「已抹除」）。
 * 可清面（随 purge 执行）：会话目录/子代理整树、session_projcache 记录、workspace 索引引用（registry API）、定时任务、广播。
 * 不可清面：DSH「子智能体」roster 可见性来源 = 父会话日志 `subagent/catalog` 事件投影（subagent-catalog.js:4-13）；
 *   DSH 0.2.2 无删除/移除成员 API（docs/插件已知问题.md:37 HOST-01）⇒ 父会话日志不改写
 *   （parent-catalog-retire 退休路径按 Q6=A 已下线；工作区外写不做：D5/D6）。
 */
function purgeResidualOf({ plan, steps, manifestPath }) {
  const memberRows = Array.isArray(steps?.members) ? steps.members : []
  const cleanable = {
    sessionDirs: memberRows.length > 0 && memberRows.every((row) => row.ok === true) ? 'cleaned' : 'partial',
    projectionCache: Array.isArray(steps?.cache) && steps.cache.every((row) => row.ok !== false) ? 'cleaned' : 'partial',
    workspaceAccounting: Array.isArray(steps?.detach) && steps.detach.every((row) => row.ok !== false) ? 'cleaned' : 'partial',
    schedule: Array.isArray(steps?.schedule) && steps.schedule.every((row) => row.failures.length === 0) ? 'cleaned' : 'partial',
    broadcast: Array.isArray(steps?.broadcast) && steps.broadcast.every((row) => row.ok !== false) ? 'cleaned' : 'partial',
  }
  return {
    cleanable,
    memberEntries: {
      cleanable: false,
      needsDshChange: true,
      reason: 'parent-session-log-catalog-projection',
      evidence: [
        'plugin/host/subagent-catalog.js:4-13（DSH 子代理目录来源=父会话日志 subagent/catalog 事件投影）',
        'docs/插件已知问题.md:37（HOST-01：DSH 0.2.2 无删除/移除成员 API）',
        'O5-verdict v2 §一 Q6=A（parent-catalog-retire 改写父会话日志路径已下线；工作区外写不做）',
      ],
      ids: plan.members.map((member) => member.sessionId),
    },
    manifest: manifestPath,
    note: 'purge 已清可清面（会话目录/整树/投影缓存/registry/schedule/广播）；roster 历史成员条目来自父会话日志投影，本批不改写父日志 ⇒ needsDshChange 如实披露（⛔ 不伪造已抹除）',
  }
}

/** 构造 purge manifest（path/sha256/bytes；删前落盘；成员目录 + 投影缓存文件 + 树来源）。 */
async function buildPurgeManifest({ fs, workspace, plan, now, maxFiles, reason }) {
  const members = []
  const files = []
  const projectionCache = []
  for (const member of plan.members) {
    const listing = await walkFilesOf(fs, member.dir, { maxFiles })
    for (const file of listing.files) {
      files.push({ sessionId: member.sessionId, path: displayRel(workspace, file.path), bytes: file.bytes, sha256: await sha256OfFile(fs, file.path) })
    }
    members.push({
      sessionId: member.sessionId,
      originalDir: member.dir,
      project: member.project,
      bytes: Number.isFinite(member.bytes) ? member.bytes : null,
      files: listing.files.length,
      truncated: listing.truncated,
      wasArchived: member.wasArchived === true,
      wasPinned: member.wasPinned === true,
      scheduleServiceAvailable: member.scheduleServiceAvailable === true,
      schedules: member.schedules,
    })
    for (const row of Array.isArray(member.projcacheFiles) ? member.projcacheFiles : []) {
      projectionCache.push({ sessionId: member.sessionId, path: displayRel(workspace, join(row.dir, row.name)), bytes: row.bytes })
    }
  }
  return {
    schemaVersion: SESSION_CLEANUP_SCHEMA_VERSION,
    kind: 'session-purge-manifest',
    purgeId: `purge-${plan.rootId}-${now.ms}`,
    sessionId: plan.rootId,
    workspace,
    date: now.date,
    at: now.iso,
    reason: reason === '' ? null : reason,
    members,
    files,
    totalFiles: files.length,
    totalBytes: files.reduce((sum, file) => sum + (Number(file.bytes) || 0), 0),
    projectionCache,
    tree: { sources: plan.treeSources, truncated: plan.treeTruncated === true },
    limitsNote: SESSION_CLEANUP_LIMITS_NOTE,
  }
}

/** 执行单个 root 的 purge（不可逆；manifest 先落盘 → 删会话目录（父连带整树）→ 记账/缓存/定时/广播 → residual 披露）。 */
async function executePurgePlan(input) {
  const { workspace, deps, fs, home, now, reason, plan, registry, agents, sessions, failures } = input
  const rootId = plan.rootId
  const manifestPath = purgeManifestPathOf(workspace, now.date, rootId)
  const steps = { manifest: null, liveTeardown: null, members: [], detach: [], unarchive: [], cache: [], schedule: [], broadcast: [], residual: null }
  const row = {
    sessionId: rootId,
    ok: false,
    date: now.date,
    manifest: displayRel(workspace, manifestPath),
    bytes: plan.members.reduce((sum, member) => sum + (Number(member.bytes) || 0), 0),
    members: plan.members.map((member) => member.sessionId),
    forcedActive: plan.forcedActive,
    forcedLive: plan.forcedLive,
    steps,
  }
  // 1) manifest 先落盘（删前审计；失败 ⇒ 不删任何目录）。
  const maxManifestFiles = Number.isInteger(deps.limits?.maxManifestFiles) ? deps.limits.maxManifestFiles : 2000
  try {
    const manifest = await buildPurgeManifest({ fs, workspace, plan, now, maxFiles: maxManifestFiles, reason: textOf(reason) })
    await writeJsonAtomic(fs, manifestPath, manifest)
    steps.manifest = { ok: true, files: manifest.totalFiles, bytes: manifest.totalBytes }
  } catch (error) {
    steps.manifest = { ok: false, code: codeOfError(error, 'manifest-write-failed'), message: errorText(error) }
    pushFailureRow(failures, { sessionId: rootId, step: 'purge-manifest', code: steps.manifest.code, message: errorText(error) })
    return { ...row, ok: false, stage: 'failed' }
  }
  // 2) live teardown（仅 force+allowLiveDelete 的必经路径；默认不会进这里）。
  if (plan.forcedLive === true) {
    const liveIds = plan.members.filter((member) => member.live === true).map((member) => member.sessionId)
    steps.liveTeardown = []
    for (const id of liveIds) steps.liveTeardown.push({ sessionId: id, ...(await teardownLiveSession({ deps, agents, sessions, sessionId: id })) })
  }
  // 3) 删除会话目录（root 优先；每个目录过路径白名单 isPathInside(<dshHome>/sessions/)；失败该成员不清理记账，避免孤儿）。
  const deleted = []
  const ordered = [...plan.members].sort((left, right) => (left.sessionId === rootId ? -1 : right.sessionId === rootId ? 1 : left.sessionId.localeCompare(right.sessionId)))
  for (const member of ordered) {
    if (!isPathInside(plan.sessionsRoot, member.dir)) {
      steps.members.push({ sessionId: member.sessionId, ok: false, code: 'path-outside-sessions' })
      pushFailureRow(failures, { sessionId: member.sessionId, step: 'purge-remove', code: 'path-outside-sessions' })
      continue
    }
    const removed = await rmWithRetry(fs, member.dir, { attempts: Number.isInteger(deps.limits?.rmAttempts) ? deps.limits.rmAttempts : 4, sleep: deps.sleep })
    steps.members.push({ sessionId: member.sessionId, ok: removed.ok === true, attempts: removed.attempts ?? null, ...(removed.ok === true ? {} : { code: removed.code ?? 'rm-failed' }) })
    if (removed.ok === true) deleted.push(member)
    else pushFailureRow(failures, { sessionId: member.sessionId, step: 'purge-remove', code: removed.code ?? 'rm-failed', message: '会话目录删除失败（manifest 已保留，可重试）' })
  }
  // 4) 四件清理（仅对目录已删除成员；fail-soft）。
  for (const member of deleted) {
    const detach = await detachWorkspaceAccounting(registry, member.sessionId)
    steps.detach.push({ sessionId: member.sessionId, ...detach })
    if (detach.ok !== true) pushFailureRow(failures, { sessionId: member.sessionId, step: 'detach', code: detach.code ?? 'detach-failed', message: detach.message ?? '' })
    const archive = await settleArchiveAndPin(registry, member.sessionId)
    steps.unarchive.push({ sessionId: member.sessionId, ...archive })
    if (archive.unarchive?.ok === false && member.wasArchived === true) pushFailureRow(failures, { sessionId: member.sessionId, step: 'unarchive', code: archive.unarchive.code ?? 'unarchive-failed', message: archive.unarchive.message ?? '' })
    const cache = await cleanProjectionCache({ fs, deps, member, failures })
    steps.cache.push({ sessionId: member.sessionId, ok: cache.failures.length === 0, ...cache })
    const scheduleRemoval = await removeSessionSchedules(seamOf(deps, 'schedule'), member.sessionId, member.schedules)
    steps.schedule.push({ sessionId: member.sessionId, ...scheduleRemoval })
    if (scheduleRemoval.failures.length > 0) for (const failure of scheduleRemoval.failures) pushFailureRow(failures, failure)
    const broadcast = broadcastSessionRemoved(deps, member.sessionId)
    steps.broadcast.push(broadcast)
    if (broadcast.ok !== true) pushFailureRow(failures, { sessionId: member.sessionId, step: 'broadcast', code: broadcast.code ?? 'emit-failed', message: broadcast.message ?? '' })
  }
  // 5) DSH 侧可见残留披露（可清面已清 / roster 历史条目 needsDshChange）。
  steps.residual = purgeResidualOf({ plan, steps, manifestPath: displayRel(workspace, manifestPath) })
  const rowFailures = failures.filter((failure) => plan.members.some((member) => member.sessionId === failure.sessionId))
  return { ...row, ok: rowFailures.length === 0 && deleted.length === plan.members.length, stage: 'purged', deleted: deleted.map((member) => member.sessionId), residual: steps.residual }
}

/**
 * purge：**手动永久删 DSH 会话目录**（默认 dryRun=true；显式 ids + 二次确认 + manifest）。
 * - `ids` 缺省时 dryRun 输出候选预览（原 list 能力）；`dryRun:false` 必须显式 ids（⛔ 不支持全量删除）。
 * - 二次确认：单 id 传 `confirm:'<id>'`；批量传 `confirm:true`（须同进程先前 dryRun 出清单，TTL 10min）。
 * - 安全门沿用：活跃默认拒绝 / lead·origin 硬拒绝 / 跨区拒绝 / live 需 force+allowLiveDelete / 路径白名单 / MAX_BATCH_IDS。
 * - 无自动调用面（O5 Q3=A）。
 * @param {{workspace:string, ids?:string[]|string, dryRun?:boolean, confirm?:boolean|string, force?:boolean, reason?:string, deps?:object}} input
 */
export async function purgeSessions(input = {}) {
  const workspace = textOf(input.workspace)
  const deps = isObject(input.deps) ? input.deps : {}
  const fs = fsOf(deps)
  const seams = probeSeams(deps)
  const dryRun = input.dryRun !== false
  const force = input.force === true
  const reason = textOf(input.reason)
  if (workspace === '') return { ok: false, action: 'purge', code: 'session-cleanup/no-workspace', seams }
  if (input.ids !== undefined && !Array.isArray(input.ids) && typeof input.ids !== 'string') {
    return { ok: false, action: 'purge', code: 'session-cleanup/invalid-ids', message: '`ids` 须为数组或字符串', seams }
  }
  const split = splitCleanupIds(input.ids)
  let ids = split.ids
  const now = nowOf(deps)
  const failures = []
  const refused = [...split.refused]
  const skipped = []
  const homeInfo = resolveCleanupHome(deps)
  if (homeInfo.home === '') return { ok: false, action: 'purge', dryRun, code: 'session-cleanup/no-dsh-home', message: '无法解析 DSH home（dshHomePath/DSH_HOME 都不可用）', seams }
  let state
  try {
    state = await readStateOf(workspace, deps)
  } catch (error) {
    if (!isSchemaVersionGateError(error)) throw error
    return { ...schemaBlockedResultOf(error, 'purge', seams), dryRun }
  }
  const registry = seamOf(deps, 'workspaceRegistry')
  const agents = seamOf(deps, 'agents')
  const sessions = seamOf(deps, 'sessions')
  const limits = isObject(deps.limits) ? deps.limits : {}
  const index = await indexSessionDirs({ home: homeInfo.home, fs, maxProjects: Number.isInteger(limits.maxProjects) ? limits.maxProjects : 64 })
  if (ids.length === 0) {
    if (split.raw.length > 0) {
      return { ok: false, action: 'purge', dryRun, code: 'session-cleanup/no-valid-ids', message: 'ids 全部非法（⛔ 不静默丢弃）', refused, skipped, failures, seams }
    }
    if (!dryRun) return { ok: false, action: 'purge', dryRun: false, code: 'session-cleanup/ids-required', message: 'purge 执行（dryRun:false）必须显式传 ids；⛔ 不支持全量删除', seams }
    const listed = await listSessionCandidates({ workspace, deps, options: { limit: Math.min(MAX_BATCH_IDS, Number.isInteger(limits.previewLimit) ? limits.previewLimit : MAX_BATCH_IDS) } })
    if (listed?.ok !== true) return { ...listed, action: 'purge', dryRun: true }
    ids = Array.isArray(listed.candidates) ? listed.candidates.map((row) => row.sessionId) : []
    if (ids.length === 0) return { ok: true, action: 'purge', dryRun: true, workspace, candidates: [], refused, skipped, failures, seams, message: '无候选可 purge（先 list 查看；显式 ids 见工具参数）', limitsNote: SESSION_CLEANUP_LIMITS_NOTE }
  }
  if (ids.length > MAX_BATCH_IDS) return { ok: false, action: 'purge', code: 'session-cleanup/too-many-ids', message: `单次最多 ${MAX_BATCH_IDS} 个 root`, seams }
  // 1) 只读规划（逐 root；F1 跨区先拒 + 子代理整树逐成员校验）。
  const plans = []
  for (const rawId of ids) {
    const valid = validateSessionId(rawId)
    if (valid.ok !== true) { refused.push({ sessionId: textOf(rawId), code: valid.code ?? 'invalid-id', message: valid.message }); continue }
    const id = valid.id
    const rootVerdict = await sessionWorkspaceVerdictOf({ workspace, sessionId: id, index, fs, home: homeInfo.home })
    if (rootVerdict.verdict === 'cross') {
      refused.push({
        sessionId: id,
        code: 'cross-workspace-refused',
        workspace: rootVerdict.workspace,
        source: rootVerdict.source,
        message: `会话 ${id} 属于工作区 ${rootVerdict.workspace}（⛔ 非本工作区；不计划/不删除）`,
      })
      continue
    }
    const planned = await planPurgeRoot({ workspace, deps, fs, home: homeInfo.home, index, rootId: id, state, registry, agents, force })
    if (planned.ok !== true) { refused.push({ sessionId: id, code: planned.code, message: planned.message }); continue }
    plans.push(planned.plan)
  }
  // 嵌套 root 去重（父 root 的子树里包含的子 root 不再单独处理）。
  const effectivePlans = plans.filter((plan) => {
    for (const other of plans) {
      if (other === plan) continue
      if (other.members.some((member) => member.sessionId === plan.rootId)) { skipped.push({ sessionId: plan.rootId, code: 'nested-under-' + other.rootId }); return false }
    }
    return true
  })
  const maxManifestFiles = Number.isInteger(deps.limits?.maxManifestFiles) ? deps.limits.maxManifestFiles : 2000
  // 2) dryRun：出清单（零写入）+ 记录预览记忆（供 confirm:true）。
  if (dryRun) {
    const previews = []
    for (const plan of effectivePlans) {
      const manifest = await buildPurgeManifest({ fs, workspace, plan, now, maxFiles: maxManifestFiles, reason })
      previews.push({
        sessionId: plan.rootId,
        date: now.date,
        members: plan.members.map((member) => previewRowOf({ sessionId: member.sessionId, dir: member.dir, project: member.project, dirMissing: false, header: member.header }, { active: member.ledgerActive, live: member.live, archived: member.wasArchived, bytes: member.bytes })),
        bytes: plan.members.reduce((sum, member) => sum + (Number(member.bytes) || 0), 0),
        totalFiles: manifest.totalFiles,
        totalBytes: manifest.totalBytes,
        truncated: manifest.tree.truncated === true,
        forcedActive: plan.forcedActive,
        forcedLive: plan.forcedLive,
        treeSources: plan.treeSources,
        residual: { memberEntries: { cleanable: false, needsDshChange: true, reason: 'parent-session-log-catalog-projection', evidence: ['plugin/host/subagent-catalog.js:4-13', 'docs/插件已知问题.md:37'] } },
      })
    }
    purgePreviewMemo.set(workspaceKeyOf(workspace), { ids: new Set(effectivePlans.map((plan) => plan.rootId)), atMs: now.ms })
    return {
      ok: true,
      action: 'purge',
      dryRun: true,
      workspace,
      dshHome: homeInfo.home,
      seams,
      forced: force,
      plans: previews,
      refused,
      skipped,
      failures,
      confirmRequired: true,
      limitsNote: SESSION_CLEANUP_LIMITS_NOTE,
      next: "确认无误后：单 id 传 confirm:'<id>' 且 dryRun:false；批量传 confirm:true（须同一进程内已看过本清单）。purge 不可逆，父会话连带删除子代理整树。",
    }
  }
  // 3) 二次确认门。
  const confirmResult = resolvePurgeConfirm({ workspace, ids: effectivePlans.map((plan) => plan.rootId), confirm: input.confirm, nowMs: now.ms, ttlMs: deps.limits?.purgePreviewTtlMs })
  if (confirmResult.ok !== true) {
    return {
      ok: false,
      action: 'purge',
      dryRun: false,
      workspace,
      code: 'session-cleanup/confirm-required',
      confirmRequired: true,
      confirmMode: confirmResult.mode,
      message: confirmResult.reason,
      plans: effectivePlans.map((plan) => ({ sessionId: plan.rootId, members: plan.members.length, bytes: plan.members.reduce((sum, member) => sum + (Number(member.bytes) || 0), 0) })),
      refused,
      skipped,
      failures,
      seams,
      limitsNote: SESSION_CLEANUP_LIMITS_NOTE,
    }
  }
  // 4) 执行（逐 root；manifest 先落盘 → 删目录（整树）→ 四件清理 → residual）。
  const processed = []
  for (const plan of effectivePlans) {
    processed.push(await executePurgePlan({ workspace, deps, fs, home: homeInfo.home, now, reason, plan, registry, agents, sessions, failures }))
  }
  const ok = failures.length === 0 && refused.length === 0 && processed.every((row) => row.ok === true)
  if (processed.some((row) => row.ok === true)) {
    await appendEventOf(workspace, {
      kind: SESSION_CLEANUP_EVENT_KINDS.purge,
      dryRun: false,
      confirmMode: confirmResult.mode,
      forced: force,
      ids: processed.filter((row) => row.ok === true).map((row) => row.sessionId),
      members: processed.reduce((sum, row) => sum + (Array.isArray(row.members) ? row.members.length : 0), 0),
      bytes: processed.reduce((sum, row) => sum + (Number(row.bytes) || 0), 0),
      residualMemberEntries: { cleanable: false, needsDshChange: true, reason: 'parent-session-log-catalog-projection' },
      refused: refused.map((row) => ({ sessionId: row.sessionId, code: row.code })),
      crossWorkspaceRefused: refused.filter((row) => row.code === 'cross-workspace-refused').length,
      failed: failures.length,
      at: now.iso,
    }, deps)
  }
  return {
    ok,
    action: 'purge',
    dryRun: false,
    workspace,
    dshHome: homeInfo.home,
    seams,
    confirmMode: confirmResult.mode,
    forced: force,
    processed,
    refused,
    skipped,
    failures,
    residual: {
      memberEntries: {
        cleanable: false,
        needsDshChange: true,
        reason: 'parent-session-log-catalog-projection',
        evidence: ['plugin/host/subagent-catalog.js:4-13', 'docs/插件已知问题.md:37', 'O5-verdict v2 §一 Q6=A'],
      },
    },
    limitsNote: SESSION_CLEANUP_LIMITS_NOTE,
  }
}

// ---------------------------------------------------------------------------
// 统一入口（工具 handler 用；永不抛）
// ---------------------------------------------------------------------------

/**
 * `superagent_session_cleanup` 的执行体：按 action 分发到 list / purge（trash/restore 已删除）。
 * @param {{workspace:string, action:string, ids?:string[]|string, dryRun?:boolean, confirm?:boolean|string, force?:boolean, reason?:string, deps?:object, options?:object}} input
 * @returns {Promise<object>} 结构化回执（永不抛；`ok:false` + `code`）
 */
export async function runSessionCleanup(input = {}) {
  try {
    const action = textOf(input.action) || 'list'
    if (!SESSION_CLEANUP_ACTIONS.includes(action)) {
      return { ok: false, action, code: 'session-cleanup/invalid-action', message: `action 须为 ${SESSION_CLEANUP_ACTIONS.join('|')}` }
    }
    if (action === 'list') return await listSessionCandidates({ workspace: input.workspace, deps: input.deps, options: input.options })
    return await purgeSessions(input)
  } catch (error) {
    return { ok: false, action: textOf(input?.action) || 'list', code: 'session-cleanup/internal', message: errorText(error) }
  }
}
