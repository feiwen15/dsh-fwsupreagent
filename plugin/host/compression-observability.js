/**
 * compression-observability.js — 早期版本 [C] 压缩可观测口径（纯逻辑，可单测）。
 *
 * 只读调研结论（DSH 0.2.2-rc.3，app.asar）：
 *  - `@deepseek-ai/dsh-compaction-basic` 在会话日志中**同步追加** `compaction/start`、`compaction/summary`、
 *    `compaction/end` 事件（src/region.ts:211/238/246/492/528）⇒ **压缩事实在 Session 事件流里可观测**；
 *  - 但 host 插件在 0.2.2-rc.3 **没有订阅/查询"另一个会话事件"的公开入口**（compaction 是 preset realm
 * 服务，M0 已实测 `ctx.get('compaction')` 在 host ctx/agent.ctx 都拿不到；本次复核无新的通用入口）。
 *  ⇒ cleanup 的压缩结果口径：
 *    - 调用方若通过可注入探针 `observed` 拿到事实 ⇒ `observability:'observable'`，`confirmed` 如实透传；
 *    - 拿不到 ⇒ `observability:'unobservable'` + 固定 reason（**绝不把"已请求"冒充"已压缩"**）。
 *
 * 早期版本 / 0.6.35 Ring4 增补（既有导出/语义不变，纯新增）：
 *  - **D2 计数分类**：宿主 SessionStore 限制（`session "…" cannot append outside a SessionStore`）是子会话的
 *    **结构限制、不是压缩失败** ⇒ `isSessionStoreUnavailable()` / `classifyCompressionAttempt()` 统一分类为
 *    `subagent-unsupported`（compress-tool 落账计 `unsupportedSubagent`，**不计入 failure/consecutiveFailures**）。
 *  - **D3 fallback 保留**：`.superagent/tmp/compress-fallback/` 保留最近 N（默认 20）个快照，更早的**移动**到
 *    `.superagent/tmp/compress-fallback/归档/<date>/`（只移不删 + README）；`readCompressionFallbackStatus()` 暴露
 *    count/最新 pointer（最新 pointer **含归档后最新**：跨主目录与归档目录取 mtime 最新）。
 */
import { mkdir, open, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { basename, join, relative, resolve } from 'node:path'
import { freeArchiveName as freeArchivedName } from './status-normalize.js'
// 早期版本 R7-B2：路径相对化单源（R2-19）。
import { relativePosixPathOrRaw } from './path-containment.js'
// 早期版本 R4：events.jsonl 路径单一来源（只读投影用；⛔ 不写该文件）。
import { eventsPathOf } from './storage.js'
// A4 单根整合：tmp 写点单源 = workspace-root#TMP_DIR（`.superagent/tmp`）。
import { TMP_DIR } from './workspace-root.js'

/** compaction 事件类型（会话日志可观测面的 canonical 名字）。 */
export const COMPACTION_EVENT_TYPES = Object.freeze(['compaction/start', 'compaction/summary', 'compaction/end'])

/** 不可观测时的固定 reason（文档化口径，报告/看板直接引用）。 */
export const UNOBSERVABLE_REASON = 'host-cannot-subscribe-compaction-session-events'

// ===========================================================================
// 早期版本 R4：看板「milestone 跳过」只读显示
//
// 事实来源（既有写点，本模块⛔ 不改）：`m5-compaction-behavior.js#forceLocalCut` 在里程碑占比门
// 跳过时写审计事件 `milestone/skipped-below-ratio`（cause/ratio/minRatio/totalTokens/contextWindow）；
// 引擎接线 `m5-compaction-engine.js#audit → appendEvent` 落 `.superagent/events.jsonl`（append-only）。
// 本模块只做**只读投影**：读 events.jsonl 尾部 → 最新一条跳过记录；⛔ 不写 state/不写事件/不建文件。
// 展示窗口=日志尾 `MILESTONE_SKIP_READ_TAIL_BYTES`（1MB；看板 GET 本就每次读 MB 级 state，1MB 尾读开销可忽略；
// 现场 events 2.69MB/2096 行实测 ⇒ 1MB ≈ 最近约 15 小时事件，大致覆盖一个工作日的「最近一次跳过」）。
// 更新的事件把旧跳过挤出窗口 ⇒ 面板自然不再显示（不做历史账本；历史行仍在 events.jsonl 原文件里，可另行查询）。
// ===========================================================================

/** 里程碑跳过审计事件 kind（唯一展示 kind；写点=m5-compaction-behavior.js，本模块只读）。 */
export const MILESTONE_SKIP_EVENT_KIND = 'milestone/skipped-below-ratio'
/** 只读读尾上限（字节；1MB ≈ 最近约 15 小时事件〔现场 2.69MB/2096 行实测〕；不创建/不改写该文件）。 */
export const MILESTONE_SKIP_READ_TAIL_BYTES = 1024 * 1024

const skipTextOf = (value) => (typeof value === 'string' && value !== '' ? value : null)
const skipNumberOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null)

/**
 * 单条事件 → 里程碑跳过只读投影（白名单字段；kind 不匹配/非法输入 ⇒ null；缺失字段 ⇒ null，⛔ 不伪造）。
 * @param {unknown} event events.jsonl 一行解析后的对象
 * @returns {{kind:string, at:string|null, cause:string|null, ratio:number|null, minRatio:number|null,
 *   totalTokens:number|null, contextWindow:number|null}|null}
 */
export function milestoneSkipRowOf(event) {
  try {
    if (event === null || typeof event !== 'object' || Array.isArray(event)) return null
    if (event.kind !== MILESTONE_SKIP_EVENT_KIND) return null
    return {
      kind: MILESTONE_SKIP_EVENT_KIND,
      at: skipTextOf(event.at),
      cause: skipTextOf(event.cause),
      ratio: skipNumberOf(event.ratio),
      minRatio: skipNumberOf(event.minRatio),
      totalTokens: skipNumberOf(event.totalTokens),
      contextWindow: skipNumberOf(event.contextWindow),
    }
  } catch {
    return null
  }
}

/**
 * JSONL 文本 → 最近一条里程碑跳过投影 + 条数（纯函数；坏行/半行跳过；append-only ⇒ `at` 最新者为准，
 * `at` 相同取后出现者）。
 * @param {string} jsonlText
 * @returns {{latest:object|null, count:number}}
 */
export function milestoneSkipViewOf(jsonlText) {
  const text = typeof jsonlText === 'string' ? jsonlText : ''
  let latest = null
  let count = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let row
    try { row = milestoneSkipRowOf(JSON.parse(trimmed)) } catch { continue }
    if (row === null) continue
    count += 1
    if (latest === null) { latest = row; continue }
    const previousAt = typeof latest.at === 'string' ? latest.at : ''
    const nextAt = typeof row.at === 'string' ? row.at : ''
    if (nextAt >= previousAt) latest = row
  }
  return { latest, count }
}

/** 百分比短文本（0.1 ⇒ "10%"；0.305 ⇒ "30.5%"；非法 ⇒ "?"）。 */
function skipPercentTextOf(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1).replace(/\.0$/, '')}%` : '?'
}

/**
 * 里程碑跳过一行可读文案（面板/状态同源单点实现）；非跳过行/非法 ⇒ null（⛔ 不伪造）。
 * @param {object|null|undefined} row `milestoneSkipRowOf` 结果
 * @returns {string|null}
 */
export function milestoneSkipSummaryOf(row) {
  const value = row !== null && typeof row === 'object' ? row : null
  if (value === null || value.kind !== MILESTONE_SKIP_EVENT_KIND) return null
  const cause = skipTextOf(value.cause) ?? '?'
  return `占比门跳过（ratio ${skipPercentTextOf(value.ratio)} < minRatio ${skipPercentTextOf(value.minRatio)}，cause=${cause}）`
}

/**
 * 最近一次里程碑跳过记录（**只读** events.jsonl 尾 `MILESTONE_SKIP_READ_TAIL_BYTES`（1MB）；文件缺失/不可读 ⇒ null，⛔ 不创建文件、不写任何东西）。
 * @param {string} workspace 绝对项目目录
 * @returns {Promise<{latest:object|null, count:number, tailBytes:number, size:number}|null>}
 */
export async function readMilestoneSkipOf(workspace) {
  const root = typeof workspace === 'string' ? workspace.trim() : ''
  if (root === '') return null
  try {
    const path = eventsPathOf(root)
    const info = await stat(path)
    if (info.isFile() !== true || info.size === 0) return null
    const size = Math.min(info.size, MILESTONE_SKIP_READ_TAIL_BYTES)
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(size)
      await handle.read(buffer, 0, size, info.size - size)
      const view = milestoneSkipViewOf(buffer.toString('utf8'))
      return { latest: view.latest, count: view.count, tailBytes: size, size: info.size }
    } finally {
      try { await handle.close() } catch { /* ignore */ }
    }
  } catch {
    return null
  }
}

/**
 * 计算压缩可观测口径。
 * @param {{confirmed?:boolean, fallback?:boolean, reason?:string} | null | undefined} facts
 * @param {{observed?:boolean}} [options] 宿主探针是否实际拿到压缩事实
 * @returns {{observability:'observable'|'unobservable', confirmed:boolean, source:'host-probe'|'host-cannot-observe', reason:string}}
 */
export function compressionObservability(facts, options = {}) {
  const observed = options.observed === true
  const confirmed = facts !== null && typeof facts === 'object' && facts.confirmed === true
  if (observed) {
    return {
      observability: 'observable',
      confirmed,
      source: 'host-probe',
      reason: confirmed
        ? 'compaction events observed (compaction/start|summary|end in session log) and result=done'
        : (typeof facts?.reason === 'string' && facts.reason !== '' ? facts.reason : 'observed-but-not-confirmed'),
    }
  }
  return {
    observability: 'unobservable',
    confirmed: false,
    source: 'host-cannot-observe',
    reason: UNOBSERVABLE_REASON,
  }
}

/** 给 cleanup 记录用的摘要（observability/confirmed/reason 三字段稳定）。 */
export function compressionObservabilityRecord(facts, options = {}) {
  const result = compressionObservability(facts, options)
  return {
    observability: result.observability,
    confirmed: result.confirmed,
    reason: result.reason,
  }
}

// ===========================================================================
// 早期版本 / 0.6.35 Ring4 计数分类：子会话 SessionStore 限制 ≠ 压缩失败
//
// 真机证据（按用户要求反馈 + state.lastCompressionFailure + `_tmp/compress-tool.log`）：
//   code=compaction-failed / message=`session "<id>" cannot append outside a SessionStore` /
//   retryable=false。根因（已核实）：宿主 `dsh-session` 的 `publicationEntry()` 在
//   `attachments.get(session)===null` 时抛错；压缩要向会话日志 append ⇒ **子会话结构上不可压缩**。
// 早期版本 Ring2 ⑦ 已如实落失败记录 + 外置指针，但计数仍把它算进 failure/consecutiveFailures
//   ⇒ 用户看到 success=0 / failure=12 误以为"插件压缩一次都没成功"（其实是子会话不可达）。
// 早期版本口径：该类结果计 `unsupportedSubagent`（code=session-store-unavailable），**不计失败计数**；
// 由 D1「压缩执行者上移」交给 lead(root) 代压缩。⛔ 不伪造成功（lastCompressionSuccess 不被写）。
// ===========================================================================

/** 子会话不可压缩的固定 code（面板/账本/工具统一口径）。 */
export const COMPRESSION_SUBAGENT_UNSUPPORTED_CODE = 'session-store-unavailable'

/** 计数分类（compress-tool 的 mergeCompressionRecord / status 共用）。 */
export const COMPRESSION_COUNTER_CLASSES = Object.freeze({
  ROOT_SUCCESS: 'root-success',
  SUBAGENT_UNSUPPORTED: 'subagent-unsupported',
  FAILURE: 'failure',
})

/** 宿主 SessionStore 限制的报错形态（大小写不敏感；只认这一句，避免泛化误判）。 */
const SESSION_STORE_PATTERN = /cannot append outside a SessionStore/i

/**
 * 是否「子会话没有 SessionStore」这一结构限制（错误对象/错误文本/结果对象均可传）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isSessionStoreUnavailable(value) {
  try {
    if (typeof value === 'string') return SESSION_STORE_PATTERN.test(value)
    if (value === null || typeof value !== 'object') return false
    if (typeof value.code === 'string' && value.code === COMPRESSION_SUBAGENT_UNSUPPORTED_CODE) return true
    if (SESSION_STORE_PATTERN.test(String(value.message ?? ''))) return true
    if (SESSION_STORE_PATTERN.test(String(value.detail ?? ''))) return true
    if (Array.isArray(value.attempts)) {
      return value.attempts.some((row) => row !== null && typeof row === 'object'
        && (SESSION_STORE_PATTERN.test(String(row.message ?? '')) || row.code === COMPRESSION_SUBAGENT_UNSUPPORTED_CODE))
    }
    return false
  } catch {
    return false
  }
}

/**
 * 一次压缩尝试的计数分类：成功=root-success；SessionStore 限制=subagent-unsupported；其余=failure。
 * @param {object|undefined|null} outcome compactNowWithEngine 的返回值
 * @returns {'root-success'|'subagent-unsupported'|'failure'}
 */
export function classifyCompressionAttempt(outcome) {
  const value = outcome !== null && typeof outcome === 'object' ? outcome : {}
  if (value.ok === true) return COMPRESSION_COUNTER_CLASSES.ROOT_SUCCESS
  if (value.unsupportedSubagent === true || isSessionStoreUnavailable(value)) return COMPRESSION_COUNTER_CLASSES.SUBAGENT_UNSUPPORTED
  return COMPRESSION_COUNTER_CLASSES.FAILURE
}

// ===========================================================================
// 早期版本 / 0.6.35 Ring4  fallback 保留最近 N + 归档（只移不删 + README）
//
// 按用户要求；任务口径：保留最近 N（默认 20，≤20）+ 超期移入
// `.superagent/tmp/compress-fallback/归档/<date>/`（只移不删）+ README；状态接口暴露 count/最近 pointer（含归档后最新）。
// 所有写操作都 try/catch fail-soft（压缩降级路径永不阻断链）；不删除任何文件。
// ===========================================================================

/** 外置降级快照目录（相对 workspace；与 compress-tool.js 的既有导出同源）。 */
export const COMPRESSION_FALLBACK_DIR = join(TMP_DIR, 'compress-fallback')
/** 归档子目录名（位于 fallback 目录下）。 */
export const COMPRESSION_FALLBACK_ARCHIVE_DIRNAME = '归档'
/** 默认保留最近快照数（任务卡：默认 20，且 ≤20）。 */
export const DEFAULT_COMPRESSION_FALLBACK_KEEP = 20
/** 归档 README 文件名。 */
export const COMPRESSION_FALLBACK_README_NAME = 'README.md'
/** 归档 README 内容（说明规则；只移不删）。 */
const COMPRESSION_FALLBACK_README = [
  '# 压缩失败外置快照 · 归档',
  '',
  '- 规则：`.superagent/tmp/compress-fallback/` 只保留**最近 N** 个快照（N 默认 20，且上限 20）；更早的快照由插件',
  '  在压缩落账路径自动**移动**到本目录（按归档日期分 `<date>/` 子目录）。',
  '- **只移不删**：插件不删除任何快照；本目录可自行清理，但插件不会自动删。',
  '- 快照来源：压缩失败时写入的 `<sessionId>.md` 外置摘要（含时点/code/message/链票指针/宿主限制说明）。',
  '- 状态接口：`superagent_compression_status.fallback`（count / archivedCount / latest 指针，含归档后最新）。',
  '',
].join('\n')

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const isoOfMs = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null)

import { localDateOf } from './time.js'
/** 本地日期 `YYYY-MM-DD`（单源 = time.js#localDateOf；早期版本 R7-B2 / M-03 re-export 保持 API）。 */
export { localDateOf }

/** fallback 目录绝对路径（不创建）。 */
function compressionFallbackDirOf(workspace) {
  const base = textOf(workspace)
  return base === '' ? '' : join(resolve(base), COMPRESSION_FALLBACK_DIR)
}

/** fallback 归档目录绝对路径（不创建）。 */
function compressionFallbackArchiveDirOf(workspace) {
  const dir = compressionFallbackDirOf(workspace)
  return dir === '' ? '' : join(dir, COMPRESSION_FALLBACK_ARCHIVE_DIRNAME)
}

/** 列主目录快照（排除 README；fail-soft ⇒ []）。 */
async function listFallbackFiles(workspace, deps = {}) {
  const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
  const statFn = typeof deps.stat === 'function' ? deps.stat : stat
  const dir = compressionFallbackDirOf(workspace)
  const files = []
  if (dir === '') return { dir, files }
  let names = []
  try {
    names = await readdirFn(dir)
  } catch {
    return { dir, files }
  }
  for (const name of Array.isArray(names) ? names : []) {
    const fileName = textOf(name)
    if (fileName === '' || fileName === COMPRESSION_FALLBACK_README_NAME || !/\.md$/i.test(fileName)) continue
    const path = join(dir, fileName)
    try {
      const info = await statFn(path)
      if (info?.isFile?.() !== true) continue
      files.push({ name: fileName, path, bytes: Number.isFinite(info.size) ? info.size : null, mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0 })
    } catch { /* skip unreadable */ }
  }
  return { dir, files }
}

/**
 * 纯规划：按 mtime 倒序（tie-break=文件名倒序，确定可复现）保留最近 N，其余归档。
 * @param {{files?:object[], keep?:number}} input
 * @returns {{keep:object[], archive:object[]}}
 */
export function planFallbackRetention(input = {}) {
  const files = Array.isArray(input.files) ? input.files.filter(isObject) : []
  const keep = Number.isInteger(input.keep) && input.keep >= 0 ? input.keep : DEFAULT_COMPRESSION_FALLBACK_KEEP
  const sorted = [...files].sort((a, b) => {
    const am = Number.isFinite(a.mtimeMs) ? a.mtimeMs : 0
    const bm = Number.isFinite(b.mtimeMs) ? b.mtimeMs : 0
    if (am !== bm) return bm - am
    return String(b.name ?? '') < String(a.name ?? '') ? -1 : 1
  })
  return { keep: sorted.slice(0, keep), archive: sorted.slice(keep) }
}

/** 递归列归档快照（`归档/<date>/*.md`；fail-soft）。 */
async function listArchivedFiles(workspace, deps = {}) {
  const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
  const statFn = typeof deps.stat === 'function' ? deps.stat : stat
  const archiveDir = compressionFallbackArchiveDirOf(workspace)
  const files = []
  if (archiveDir === '') return { archiveDir, files }
  let dateDirs = []
  try {
    dateDirs = await readdirFn(archiveDir)
  } catch {
    return { archiveDir, files }
  }
  for (const entry of Array.isArray(dateDirs) ? dateDirs : []) {
    const dirName = textOf(entry)
    if (dirName === '' || dirName === COMPRESSION_FALLBACK_README_NAME) continue
    const dateDir = join(archiveDir, dirName)
    let names = []
    try {
      const info = await statFn(dateDir)
      if (info?.isDirectory?.() !== true) continue
      names = await readdirFn(dateDir)
    } catch { continue }
    for (const name of Array.isArray(names) ? names : []) {
      const fileName = textOf(name)
      if (fileName === '' || !/\.md$/i.test(fileName)) continue
      const path = join(dateDir, fileName)
      try {
        const info = await statFn(path)
        if (info?.isFile?.() !== true) continue
        files.push({
          name: fileName,
          path,
          dirName,
          bytes: Number.isFinite(info.size) ? info.size : null,
          mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0,
        })
      } catch { /* skip */ }
    }
  }
  return { archiveDir, files }
}

/**
 * 只读状态：主目录 count + 归档 count + **最新 pointer（含归档后最新）**。
 * 最新 = 主目录与归档目录中 mtime 最大的快照（时间相同时主目录优先，确定性）。
 * @param {{workspace?:string, deps?:object}} [input]
 * @returns {Promise<{ok:boolean, dir:string, archiveDir:string, count:number, archivedCount:number,
 *   total:number, latest:object|null, latestArchived:boolean}>}
 */
export async function readCompressionFallbackStatus(input = {}) {
  const workspace = textOf(input.workspace)
  const deps = isObject(input.deps) ? input.deps : {}
  const empty = {
    ok: false,
    dir: compressionFallbackDirOf(workspace),
    archiveDir: compressionFallbackArchiveDirOf(workspace),
    count: 0,
    archivedCount: 0,
    total: 0,
    latest: null,
    latestArchived: false,
  }
  if (workspace === '') return empty
  try {
    const main = await listFallbackFiles(workspace, deps)
    const archived = await listArchivedFiles(workspace, deps)
    const all = [
      ...main.files.map((row) => ({ ...row, archived: false })),
      ...archived.files.map((row) => ({ ...row, archived: true })),
    ]
    const newest = all.reduce((best, row) => {
      if (best === null) return row
      const bm = Number.isFinite(best.mtimeMs) ? best.mtimeMs : 0
      const rm = Number.isFinite(row.mtimeMs) ? row.mtimeMs : 0
      if (rm > bm) return row
      if (rm === bm && best.archived === true && row.archived === false) return row
      return best
    }, null)
    return {
      ok: true,
      dir: main.dir,
      archiveDir: archived.archiveDir,
      count: main.files.length,
      archivedCount: archived.files.length,
      total: all.length,
      latest: newest === null ? null : {
        name: newest.name,
        path: newest.path,
        relPath: relativePosixPathOrRaw(workspace, newest.path),
        bytes: newest.bytes,
        mtimeAt: isoOfMs(newest.mtimeMs),
        archived: newest.archived === true,
        ...(newest.archived === true ? { archiveDate: newest.dirName } : {}),
      },
      latestArchived: newest !== null && newest.archived === true,
    }
  } catch {
    return empty
  }
}

/**
 * 执行保留策略：保留最近 keep（默认 20），更早的移动到 `归档/<本地日期>/`；写归档 README。
 * **只移不删**；单文件失败 fail-soft（记 failed，不中断其它移动）。
 * @param {{workspace?:string, keep?:number, now?:Date|string|number, deps?:object}} [input]
 * @returns {Promise<{ok:boolean, kept:number, archived:Array<{name:string,to:string,relPath:string}>, failed:object[],
 *   archiveDir:string, dateDir:string|null, count:number, archivedCount:number, latest:object|null}>}
 */
export async function applyCompressionFallbackRetention(input = {}) {
  const workspace = textOf(input.workspace)
  const deps = isObject(input.deps) ? input.deps : {}
  const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
  const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
  const writeFileFn = typeof deps.writeFile === 'function' ? deps.writeFile : writeFile
  const mkdirFn = typeof deps.mkdir === 'function' ? deps.mkdir : mkdir
  const renameFn = typeof deps.rename === 'function' ? deps.rename : rename
  const keep = Number.isInteger(input.keep) && input.keep >= 0 ? input.keep : DEFAULT_COMPRESSION_FALLBACK_KEEP
  const result = {
    ok: false,
    kept: 0,
    archived: [],
    failed: [],
    archiveDir: compressionFallbackArchiveDirOf(workspace),
    dateDir: null,
    count: 0,
    archivedCount: 0,
    latest: null,
  }
  if (workspace === '') return { ...result, code: 'no-workspace' }
  try {
    const main = await listFallbackFiles(workspace, deps)
    const plan = planFallbackRetention({ files: main.files, keep })
    result.kept = plan.keep.length
    if (plan.archive.length === 0) {
      const status = await readCompressionFallbackStatus({ workspace, deps })
      return { ...result, ok: true, count: status.count, archivedCount: status.archivedCount, latest: status.latest }
    }
    const dateDirName = localDateOf(input.now)
    const dateDir = join(result.archiveDir, dateDirName)
    result.dateDir = dateDirName
    await mkdirFn(dateDir, { recursive: true })
    const taken = new Set()
    try {
      const existing = await readdirFn(dateDir)
      for (const name of Array.isArray(existing) ? existing : []) if (typeof name === 'string') taken.add(name)
    } catch { /* 空目录 */ }
    taken.delete(COMPRESSION_FALLBACK_README_NAME)
    for (const file of plan.archive) {
      try {
        const target = freeArchivedName(file.name, taken)
        const destination = join(dateDir, target)
        await renameFn(file.path, destination)
        result.archived.push({
          name: file.name,
          to: destination,
          relPath: relativePosixPathOrRaw(workspace, destination),
        })
      } catch (error) {
        result.failed.push({ name: file.name, code: 'archive-move-failed', message: String(error).slice(0, 200) })
      }
    }
    // README：内容一致则不重写（幂等）。
    try {
      const readmePath = join(result.archiveDir, COMPRESSION_FALLBACK_README_NAME)
      let current = null
      try { current = await readFileFn(readmePath, 'utf8') } catch { current = null }
      if (current !== COMPRESSION_FALLBACK_README) await writeFileFn(readmePath, COMPRESSION_FALLBACK_README, 'utf8')
    } catch { /* README 失败不影响移动结果 */ }
    const status = await readCompressionFallbackStatus({ workspace, deps })
    return {
      ...result,
      ok: result.failed.length === 0,
      count: status.count,
      archivedCount: status.archivedCount,
      latest: status.latest,
    }
  } catch (error) {
    return { ...result, ok: false, code: 'retention-failed', message: String(error).slice(0, 200) }
  }
}

/** 归档 README 路径（诊断/测试用；不创建）。 */
function compressionFallbackReadmeOf(workspace) {
  const dir = compressionFallbackArchiveDirOf(workspace)
  return dir === '' ? '' : join(dir, COMPRESSION_FALLBACK_README_NAME)
}

/** basename 便于调用方展示（避免宿主派生的绝对路径直接进提示词）。 */
function fallbackSnapshotNameOf(path) {
  try { return basename(textOf(path)) } catch { return '' }
}
