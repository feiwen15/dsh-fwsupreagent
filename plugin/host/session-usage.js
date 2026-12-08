/**
 * session-usage.js — 早期版本 / 0.6.30：面板「总 token」真实会话用量。
 *
 * 按用户要求。lead 口径（B 项）：
 *  - 数据源只读：`${DSH_HOME}/storages/session_projcache/sessions/<sessionId>.json`
 *    （`process.env.DSH_HOME` 优先，回退 `os.homedir()/.dsh`；**只读、不写、不激活会话**）；
 *  - 解析 `record.rows.tokenUsage.val.totals = {uncachedInputTokens,cacheReadTokens,cacheWriteTokens,outputTokens}`
 *    ⇒ 总 token = 四者和；缓存命中% = cacheRead/(cacheRead+uncached)*100 四舍五入；
 *  - 工作区字段 `record.rows.workingDirectory.val`（首选）/`record.identity.cwd`；
 *  - **版本守卫**：`tokenUsage.ver` 实测 = 2（record 版本 = 7）；形态不符 ⇒
 *    `{available:false, reason:'session-usage-unavailable'}`，**不猜**；
 *  - mtime 缓存 ≤1s（含负缓存）；工作区合计 60s 缓存 + 文件数上限 + 时间预算（超预算如实 partial/booked）；
 *  - **官方入口优先**：`ctx.get('sessionQuery').observeSession(id,{projectionMode:'all'})` 的
 *    `projections.values.tokenUsage`、`ctx.get('sessions').get(id)` 的 projections 等，命中 ⇒
 *    `source:'host-api:<svc>'`；否则 projcache 文件；都没有 ⇒ unavailable；
 *  - fail-soft 永不抛：读不到/损坏/版本不符一律如实 unavailable（绝不估算/编造）。
 *
 * ⚠ DSH 内部存储格式**非公开契约**（0.2.2-rc.3 只读调研）：projcache 形态可能随 DSH 版本变化；
 * 本模块用版本守卫 + 失败如实标注兜底，不把内部格式当稳定 API。
 *
 * 零 `@deepseek-ai/*` import（只用 node:*）。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { numberAt, textOf } from './status-normalize.js'
import { workspaceKeyOf } from './workspace-root.js'

/** 不可得原因码（面板/接口统一口径；沿用 早期版本既有字符串，兼容旧客户端）。 */
export const SESSION_USAGE_REASON = 'session-usage-unavailable'
/** 支持的 tokenUsage 投影版本（实测 DSH 0.2.2-rc.3 = 2；record 版本 = 7）。 */
const SUPPORTED_TOKEN_USAGE_VER = 2
/** 单会话用量缓存 TTL（≤1s，含负缓存）。 */
const SESSION_USAGE_CACHE_MS = 1000
/** 工作区合计缓存 TTL（60s）。 */
const WORKSPACE_TOTALS_CACHE_MS = 60000
/** 工作区合计最多扫描的会话文件数（建议值）。 */
const WORKSPACE_TOTALS_MAX_FILES = 2000
/** 工作区合计时间预算（ms；超预算返回 partial）。 */
const WORKSPACE_TOTALS_BUDGET_MS = 400
/** sessions 目录相对 DSH_HOME 的路径（DSH 内部格式）。 */
const PROJECT_CACHE_SESSIONS_PATH = Object.freeze(['storages', 'session_projcache', 'sessions'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const TOKEN_FIELDS = Object.freeze(['uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'])

/** 解析 DSH_HOME：显式 homeDir > `process.env.DSH_HOME` > `os.homedir()/.dsh`；永不抛。 */
export function resolveDshHome(homeDir) {
  const explicit = textOf(homeDir)
  if (explicit !== '') return explicit
  try {
    const env = typeof process !== 'undefined' && process.env !== undefined ? process.env.DSH_HOME : undefined
    if (typeof env === 'string' && env.trim() !== '') return env.trim()
  } catch { /* fall through */ }
  try {
    return join(homedir(), '.dsh')
  } catch {
    return ''
  }
}

/** sessions 目录（DSH_HOME/storages/session_projcache/sessions）；homeDir 为空 ⇒ ''。 */
export function sessionsDirOf(homeDir) {
  const home = resolveDshHome(homeDir)
  if (home === '') return ''
  return join(home, ...PROJECT_CACHE_SESSIONS_PATH)
}

/**
 * 会话缓存文件名候选：DSH 实测存在 `<id>.json` 与旧式 `session-<id>.json` 两种。
 * @param {string} sessionId
 * @returns {string[]}
 */
export function candidateFilesOf(sessionId) {
  const id = textOf(sessionId)
  if (id === '') return []
  const names = [`${id}.json`]
  if (/^session-/i.test(id)) names.push(`${id.replace(/^session-/i, '')}.json`)
  else names.push(`session-${id}.json`)
  return [...new Set(names)]
}

/**
 * 工作区归一（Windows 大小写不敏感；统一分隔符 + 去尾斜杠；便于跨来源比较）。
 * 早期版本 R5-L：实现收口到 `host/workspace-root.js#workspaceKeyOf`
 * （单一来源；旧名保留为别名 ⇒ 既有 import（session-badges/session-cleanup/本模块内部）契约不变）。
 */
export const normalizeWorkspaceKey = workspaceKeyOf

/** 从 projcache record 里读工作区：rows.workingDirectory.val 优先，其次 identity.cwd。 */
export function workspaceOfRecord(record) {
  if (!isObject(record)) return ''
  const fromRows = textOf(isObject(record.rows) && isObject(record.rows.workingDirectory) ? record.rows.workingDirectory.val : undefined)
  if (fromRows !== '') return fromRows
  return textOf(isObject(record.identity) ? record.identity.cwd : undefined)
}

/** 四字段求和（任一字段缺失/非数字 ⇒ undefined；不猜）。 */
function totalsOf(tokenUsageVal) {
  if (!isObject(tokenUsageVal)) return undefined
  const totals = isObject(tokenUsageVal.totals) ? tokenUsageVal.totals : (isObject(tokenUsageVal) && TOKEN_FIELDS.every((field) => numberAt(tokenUsageVal[field]) !== undefined) ? tokenUsageVal : undefined)
  if (!isObject(totals)) return undefined
  const out = {}
  for (const field of TOKEN_FIELDS) {
    const value = numberAt(totals[field])
    if (value === undefined) return undefined
    out[field] = value
  }
  out.totalTokens = TOKEN_FIELDS.reduce((sum, field) => sum + out[field], 0)
  return out
}

/** 缓存命中% = cacheRead/(cacheRead+uncachedInput)*100 四舍五入；分母 0 ⇒ null。 */
export function cacheHitPercentOf(totals) {
  if (!isObject(totals)) return null
  const cacheRead = numberAt(totals.cacheReadTokens) ?? 0
  const uncached = numberAt(totals.uncachedInputTokens) ?? 0
  const denominator = cacheRead + uncached
  if (!(denominator > 0)) return null
  return Math.round((cacheRead / denominator) * 100)
}

/** 不可得结果（统一形状；note 说明具体原因，不造假）。 */
function unavailableSessionUsage(input = {}) {
  const source = textOf(input.source)
  return {
    available: false,
    source: source === '' ? null : source,
    sessionId: textOf(input.sessionId) === '' ? null : textOf(input.sessionId),
    seq: null,
    totals: null,
    cacheHitPercent: null,
    workspace: textOf(input.workspace) === '' ? null : textOf(input.workspace),
    checkedPath: textOf(input.checkedPath) === '' ? null : textOf(input.checkedPath),
    recordVersion: null,
    reason: SESSION_USAGE_REASON,
    note: textOf(input.note) === '' ? `DSH 会话用量不可得（${SESSION_USAGE_REASON}）` : textOf(input.note),
  }
}

/**
 * 解析一份 projcache JSON。版本/形态不符 ⇒ 不可得（不猜）。
 * @param {object} parsed 整个 `<sessionId>.json` 内容（{version, record}）
 * @param {{sessionId?:string, checkedPath?:string, source?:string}} [meta]
 * @returns {object} `{available:true, source, sessionId, seq, totals:{uncachedInputTokens,cacheReadTokens,cacheWriteTokens,outputTokens,totalTokens}, cacheHitPercent, workspace, checkedPath, recordVersion}` 或 unavailable 形状
 */
export function parseSessionUsageRecord(parsed, meta = {}) {
  const sessionId = textOf(meta.sessionId)
  const checkedPath = textOf(meta.checkedPath)
  const record = isObject(parsed) && isObject(parsed.record) ? parsed.record : undefined
  if (!isObject(record) || !isObject(record.rows) || !isObject(record.rows.tokenUsage)) {
    return unavailableSessionUsage({ sessionId, checkedPath, note: 'projcache 形态不符：缺 record.rows.tokenUsage（版本守卫未通过）' })
  }
  const tokenUsage = record.rows.tokenUsage
  const ver = numberAt(tokenUsage.ver)
  if (ver !== SUPPORTED_TOKEN_USAGE_VER) {
    return unavailableSessionUsage({ sessionId, checkedPath, note: `tokenUsage.ver=${String(tokenUsage.ver)} 不在守卫范围（仅支持 ver=${SUPPORTED_TOKEN_USAGE_VER}）` })
  }
  const totals = totalsOf(tokenUsage.val)
  if (totals === undefined) {
    return unavailableSessionUsage({ sessionId, checkedPath, note: 'tokenUsage.val.totals 四字段缺项/非数字（版本守卫未通过）' })
  }
  return {
    available: true,
    source: textOf(meta.source) === '' ? 'dsh-projcache' : textOf(meta.source),
    sessionId: sessionId === '' ? null : sessionId,
    seq: numberAt(tokenUsage.seq) ?? null,
    totals,
    cacheHitPercent: cacheHitPercentOf(totals),
    workspace: workspaceOfRecord(record),
    checkedPath: checkedPath === '' ? null : checkedPath,
    recordVersion: numberAt(parsed?.version) ?? null,
    reason: null,
    note: null,
  }
}

/** 默认时钟。 */
const defaultNow = () => Date.now()

/**
 * 创建用量读取器（IO 可注入，便于测试用临时 homeDir 且不读真实 ~/.dsh）。
 *
 * @param {object} [options]
 * @param {string} [options.homeDir] DSH_HOME 覆盖（默认 env/回退 homedir；测试注入临时目录）
 * @param {Function} [options.now] 时钟注入（ms）
 * @param {Function} [options.readFile] / [options.readdir] / [options.stat] fs 注入
 * @param {number} [options.usageTtlMs] / [options.workspaceTtlMs] / [options.maxFiles] / [options.budgetMs]
 */
export function createSessionUsageReader(options = {}) {
  const opts = isObject(options) ? options : {}
  const homeDirOf = () => resolveDshHome(typeof opts.homeDir === 'function' ? opts.homeDir() : opts.homeDir)
  const readFileFn = typeof opts.readFile === 'function' ? opts.readFile : readFile
  const readdirFn = typeof opts.readdir === 'function' ? opts.readdir : readdir
  const statFn = typeof opts.stat === 'function' ? opts.stat : stat
  const nowOf = typeof opts.now === 'function' ? opts.now : defaultNow
  const usageTtlMs = Number.isFinite(opts.usageTtlMs) && opts.usageTtlMs >= 0 ? opts.usageTtlMs : SESSION_USAGE_CACHE_MS
  const workspaceTtlMs = Number.isFinite(opts.workspaceTtlMs) && opts.workspaceTtlMs >= 0 ? opts.workspaceTtlMs : WORKSPACE_TOTALS_CACHE_MS
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : WORKSPACE_TOTALS_MAX_FILES
  const budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : WORKSPACE_TOTALS_BUDGET_MS
  /** @type {Map<string, {at:number, value:object}>} 单会话用量缓存（含负缓存，TTL ≤1s）。 */
  const usageCache = new Map()
  /** @type {Map<string, {at:number, value:object}>} 工作区合计缓存（TTL 60s）。 */
  const workspaceCache = new Map()

  /**
   * 读单个会话用量（官方入口未命中时的 projcache 后备；TTL ≤1s 含负缓存；永不抛）。
   * @param {string} sessionId
   * @param {{homeDir?:string}} [readOptions]
   */
  async function readSessionUsage(sessionId, readOptions = {}) {
    const id = textOf(sessionId)
    const home = textOf(readOptions?.homeDir) || homeDirOf()
    const dir = sessionsDirOf(home)
    if (id === '') return unavailableSessionUsage({ note: 'no sessionId' })
    if (dir === '') return unavailableSessionUsage({ sessionId: id, note: 'DSH_HOME 不可解析' })
    const key = `${normalizeWorkspaceKey(dir)}|${id}`
    const nowMs = nowOf()
    const cached = usageCache.get(key)
    if (cached !== undefined && nowMs - cached.at <= usageTtlMs) return cached.value
    let checkedPath = join(dir, candidateFilesOf(id)[0] ?? `${id}.json`)
    try {
      for (const candidate of candidateFilesOf(id)) {
        const path = join(dir, candidate)
        let info
        try {
          info = await statFn(path)
        } catch {
          continue
        }
        if (isObject(info) && typeof info.isFile === 'function' && info.isFile() === false) continue
        checkedPath = path
        let parsed
        try {
          parsed = JSON.parse(await readFileFn(path, 'utf8'))
        } catch (error) {
          const failed = unavailableSessionUsage({ sessionId: id, checkedPath: path, note: `projcache 读取/解析失败：${String(error)}` })
          usageCache.set(key, { at: nowMs, value: failed })
          return failed
        }
        const value = parseSessionUsageRecord(parsed, { sessionId: id, checkedPath: path })
        usageCache.set(key, { at: nowMs, value })
        return value
      }
      const missing = unavailableSessionUsage({ sessionId: id, checkedPath, note: `未找到会话用量缓存文件（${dir}）` })
      usageCache.set(key, { at: nowMs, value: missing })
      return missing
    } catch (error) {
      const failed = unavailableSessionUsage({ sessionId: id, checkedPath, note: `读取会话用量异常（fail-soft）：${String(error)}` })
      usageCache.set(key, { at: nowMs, value: failed })
      return failed
    }
  }

  /**
   * 扫 sessions 目录，汇总「当前 workspace」的会话用量（60s 缓存 + 文件数上限 + 时间预算；超预算 partial）。
   * fail-soft：目录不可读/无匹配 ⇒ `{ok:true|false, available:false, ...}`，永不抛。
   * @param {string} workspace
   * @param {{homeDir?:string}} [listOptions]
   */
  async function listWorkspaceSessions(workspace, listOptions = {}) {
    const home = textOf(listOptions?.homeDir) || homeDirOf()
    const dir = sessionsDirOf(home)
    const wsKey = normalizeWorkspaceKey(workspace)
    const result = {
      ok: true,
      available: false,
      source: 'dsh-projcache',
      workspace: textOf(workspace),
      homeDir: home,
      sessionsDir: dir,
      sessionCount: 0,
      totalTokens: null,
      cacheHitPercent: null,
      totalCacheReadTokens: 0,
      totalUncachedInputTokens: 0,
      totalOutputTokens: 0,
      sessions: [],
      scanned: 0,
      skipped: 0,
      partial: false,
      note: '',
      reason: SESSION_USAGE_REASON,
    }
    if (dir === '') {
      return { ...result, ok: false, note: 'DSH_HOME 不可解析' }
    }
    const key = `${normalizeWorkspaceKey(dir)}|${wsKey}`
    const nowMs = nowOf()
    const cached = workspaceCache.get(key)
    if (cached !== undefined && nowMs - cached.at <= workspaceTtlMs) return cached.value
    const startedAt = nowMs
    try {
      const entries = await readdirFn(dir, { withFileTypes: true })
      const files = []
      let capped = false
      for (const entry of Array.isArray(entries) ? entries : []) {
        const name = typeof entry?.name === 'string' ? entry.name : ''
        if (name === '' || !name.toLowerCase().endsWith('.json')) continue
        if (typeof entry.isFile === 'function' && entry.isFile() === false) continue
        if (files.length >= maxFiles) {
          capped = true
          break
        }
        files.push(name)
      }
      if (capped) {
        result.partial = true
        result.note = `文件数达到上限 ${maxFiles}，只统计已扫描部分（partial）`
      }
      for (const name of files) {
        if (nowOf() - startedAt > budgetMs) {
          result.partial = true
          result.note = `${result.note === '' ? '' : `${result.note}；`}时间预算 ${budgetMs}ms 内只扫描 ${result.scanned}/${files.length} 个会话文件（partial）`
          break
        }
        result.scanned += 1
        const path = join(dir, name)
        let parsed
        try {
          parsed = JSON.parse(await readFileFn(path, 'utf8'))
        } catch {
          result.skipped += 1
          continue
        }
        const record = isObject(parsed) && isObject(parsed.record) ? parsed.record : undefined
        if (wsKey !== '' && normalizeWorkspaceKey(workspaceOfRecord(record)) !== wsKey) continue
        const fileId = name.replace(/\.json$/i, '')
        const value = parseSessionUsageRecord(parsed, { sessionId: fileId, checkedPath: path })
        if (value.available !== true) {
          result.skipped += 1
          continue
        }
        result.sessions.push({
          sessionId: value.sessionId,
          file: name,
          totalTokens: value.totals.totalTokens,
          cacheHitPercent: value.cacheHitPercent,
          checkedPath: value.checkedPath,
        })
        result.totalTokens = (Number.isFinite(result.totalTokens) ? result.totalTokens : 0) + value.totals.totalTokens
        result.totalCacheReadTokens += value.totals.cacheReadTokens
        result.totalUncachedInputTokens += value.totals.uncachedInputTokens
        result.totalOutputTokens += value.totals.outputTokens
      }
      result.sessionCount = result.sessions.length
      result.available = result.sessionCount > 0
      result.cacheHitPercent = (result.totalCacheReadTokens + result.totalUncachedInputTokens) > 0
        ? Math.round((result.totalCacheReadTokens / (result.totalCacheReadTokens + result.totalUncachedInputTokens)) * 100)
        : null
      if (result.available !== true && result.partial !== true) {
        result.note = '未找到本工作区可用用量的会话（projcache 只读；不可得如实标注）'
      } else if (result.available === true && result.partial !== true) {
        result.note = `工作区合计来自 ${result.sessionCount} 个会话（DSH projcache，内部存储格式+版本守卫 ver=${SUPPORTED_TOKEN_USAGE_VER}）`
      }
      if (result.available === true) result.reason = null
      workspaceCache.set(key, { at: nowMs, value: result })
      return result
    } catch (error) {
      const failed = {
        ...result,
        ok: false,
        available: false,
        note: `sessions 目录不可读（fail-soft）：${String(error)}`,
        reason: SESSION_USAGE_REASON,
      }
      workspaceCache.set(key, { at: nowMs, value: failed })
      return failed
    }
  }

  return {
    readSessionUsage,
    listWorkspaceSessions,
    clearCaches: () => { usageCache.clear(); workspaceCache.clear() },
    homeDirOf,
  }
}

/** 进程级默认读取器（生产路径复用缓存）。 */
const defaultReader = createSessionUsageReader()

/** 默认读取器的单会话用量（生产入口）。 */
export function readSessionUsage(sessionId, options = {}) {
  return defaultReader.readSessionUsage(sessionId, options)
}

/** 默认读取器的工作区会话合计（生产入口）。 */
export function listWorkspaceSessions(workspace, options = {}) {
  return defaultReader.listWorkspaceSessions(workspace, options)
}

/** 清空默认读取器缓存（测试/长跑进程用）。 */
function clearSessionUsageCaches() {
  defaultReader.clearCaches()
}

/** 从 tokenUsage 投影/原始对象构造成功结果（官方入口）。 */
function usageFromProjection(tokenUsage, meta = {}) {
  const totals = totalsOf({ totals: tokenUsage })
  if (totals === undefined) return null
  return {
    available: true,
    source: textOf(meta.source) === '' ? 'host-api' : textOf(meta.source),
    sessionId: textOf(meta.sessionId) === '' ? null : textOf(meta.sessionId),
    seq: null,
    totals,
    cacheHitPercent: cacheHitPercentOf(totals),
    workspace: textOf(meta.workspace),
    checkedPath: null,
    recordVersion: null,
    reason: null,
    note: null,
  }
}

/** 安全释放 observation（Symbol.dispose / dispose / release；永不抛）。 */
function disposeQuietly(observation) {
  try {
    if (observation === null || typeof observation !== 'object') return
    if (typeof observation.dispose === 'function') {
      observation.dispose()
      return
    }
    if (typeof observation.release === 'function') {
      observation.release()
      return
    }
    if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
  } catch { /* best-effort */ }
}

function tokenUsageFromValues(values) {
  if (!isObject(values)) return undefined
  return isObject(values.tokenUsage) ? values.tokenUsage : undefined
}

/**
 * 官方入口优先探测（只读；不激活/不写盘；永不抛）：
 *  1) `ctx.get('sessionQuery').observeSession(id,{projectionMode:'all'})` ⇒ `observation.projections.values.tokenUsage`；
 *  2) `ctx.get('sessions').get(id)`（live session）的 projections/tokenUsage；
 *  3) `ctx.get('sessionProjections').snapshot(session,['tokenUsage','workingDirectory'])`（需 live session）。
 * 命中 ⇒ `source:'host-api:<svc>'`；都没有 ⇒ null（调用方回退 projcache 文件）。
 *
 * @param {object} ctx Host plugin ctx
 * @param {string} sessionId
 * @returns {Promise<object|null>}
 */
export async function probeHostSessionUsage(ctx, sessionId) {
  const id = textOf(sessionId)
  if (id === '') return null
  const serviceOf = (name) => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }
  // ① sessionQuery 只读观察（官方 controller 同款路径；必须释放 observation）。
  try {
    const query = serviceOf('sessionQuery')
    if (isObject(query) && typeof query.observeSession === 'function') {
      const observation = await query.observeSession(id, { projectionMode: 'all' })
      try {
        const projections = isObject(observation?.projections) ? observation.projections : undefined
        const values = isObject(projections?.values) ? projections.values : undefined
        const tokenUsage = tokenUsageFromValues(values)
        const built = tokenUsage === undefined
          ? null
          : usageFromProjection(tokenUsage, {
            source: 'host-api:sessionQuery',
            sessionId: id,
            workspace: textOf(values?.workingDirectory),
          })
        if (built !== null) return built
      } finally {
        disposeQuietly(observation)
      }
    }
  } catch { /* fall through */ }
  // ② sessions store（live session：projections / tokenUsage / usage.tokenUsage 均可）。
  try {
    const sessions = serviceOf('sessions')
    const live = isObject(sessions) && typeof sessions.get === 'function' ? sessions.get(id) : undefined
    if (isObject(live)) {
      const values = isObject(live.projections) && isObject(live.projections.values) ? live.projections.values : undefined
      const built = usageFromProjection(tokenUsageFromValues(values), { source: 'host-api:sessions', sessionId: id, workspace: textOf(values?.workingDirectory) })
      if (built !== null) return built
      const rawUsage = isObject(live.tokenUsage) ? live.tokenUsage : (isObject(live.usage) ? live.usage.tokenUsage : undefined)
      const fromRaw = usageFromProjection(rawUsage, { source: 'host-api:sessions', sessionId: id, workspace: '' })
      if (fromRaw !== null) return fromRaw
      // ③ sessionProjections.snapshot（需要 live Session 对象；拿不到快照就跳过，不激活）。
      try {
        const projectionsService = serviceOf('sessionProjections')
        if (isObject(projectionsService) && typeof projectionsService.snapshot === 'function') {
          const snapshot = projectionsService.snapshot(live, ['tokenUsage', 'workingDirectory'])
          const snapshotValues = isObject(snapshot) && isObject(snapshot.values) ? snapshot.values : undefined
          const fromSnapshot = usageFromProjection(tokenUsageFromValues(snapshotValues), {
            source: 'host-api:sessionProjections',
            sessionId: id,
            workspace: textOf(snapshotValues?.workingDirectory),
          })
          if (fromSnapshot !== null) return fromSnapshot
        }
      } catch { /* optional path */ }
    }
  } catch { /* fall through */ }
  return null
}
