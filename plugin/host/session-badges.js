/**
 * session-badges.js — 早期版本 / 0.6.31 Ring2 ⑰
 *
 * 会话行「递归运行数」徽标 host 数据面：对**本工作区**每个主会话递归遍历 DSH `subagentCatalog`，
 * 逐层判定 running，返回 `{sessionId,runningDirect,runningDescendants,maxDepth,members}`。
 *
 * 背景（lead 只读核实）：DSH 原生 `runningChildCount` 只统计**父会话直接子会话**
 * （`早期证据目录` 提取件）；出问题会话（某工作区会话）
 * 真正干活的是总管自行 spawn 的**孙会话**，总管空闲时状态点灭 ⇒ 用户看到"没在跑"。
 * 本模块做**递归**统计，配合 client 在 sidebar.session.row.trailing 席位显示旋转圈（空/0 不渲染不占位）。
 *
 * 数据源（只读，与 subagent-catalog.js 共用）：
 *  - 递归：`sessionQuery.observeSession(id,{projectionMode:'all'}).projections.values.subagentCatalog`（直接子会话）；
 *  - running live：`agent/status` 进程内表（注入 `liveRunningOf`）；
 *  - 兜底：projcache `record.rows.sessionStats.val.openStep` / `turnBoundary`（叠加只读文件 mtime 预算）。
 *
 * F12：rc.5 catalog 全量按创建顺序旧在前 + 200 cap ⇒ 最新（=当前运行中）子会话被
 * 截断、running 恒 0。修法（R1 §5 方案 A+B）：catalog reader 附带 `liveDescendants`（`ctx.get('agents').list()`
 * 父链上溯，不依赖 catalog 顺序/cap）由 `flattenCatalogTree` 合并；cap 截断时优先保留最新（fallback）；
 * 数据源不可用/异常全零 ⇒ payload `diagnostics`/`degraded`（不静默归零，client 忽略未知字段）。
 *
 * 约束：零 `@deepseek-ai/*` import；3s 缓存 + 预算 + 永不抛 + 工作区隔离（只读本区会话，不跨区）。
 */
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { candidateFilesOf, normalizeWorkspaceKey, sessionsDirOf } from './session-usage.js'
import { flattenCatalogTree, projcacheRunningState, projcacheWorkspace, readProjcacheRecord } from './subagent-catalog.js'
import { textOf } from './status-normalize.js'
// 长跑可见性 R1：执行态合法集合单一来源（`state.longRuns[].execution.state`；⛔ 不复制第二份枚举）。
import { LONGRUN_EXECUTION_STATES } from './longrun.js'

/** 3s 缓存（设计稿 §⑰）。 */
export const SESSION_BADGES_CACHE_MS = 3000
/** 单次读取预算（ms）。 */
const SESSION_BADGES_BUDGET_MS = 400
/** 递归深度/节点上限。 */
export const SESSION_BADGES_MAX_DEPTH = 4
export const SESSION_BADGES_MAX_NODES = 200
/** projcache mtime 判定 running 的窗口（ms）：仅在事件边界说 running 时作为辅助，不作为独立证据。 */
const SESSION_BADGES_MTIME_WINDOW_MS = 5 * 60 * 1000
/**
 * 早期版本 O1：projcache `openStep` 判 running 的**新鲜度闸**。
 *
 * 根因（早期版本 16-badges-real §4）：projcache 里残留的 `sessionStats.openStep`/`turnOpen`（44h / 15.5h
 * 前写入）没有 mtime 校验 ⇒ 徽标把早已结束的会话长期显示为 running。修法：projcache 判 running 且
 * projcache 文件 mtime 超过窗口 ⇒ 视为 **stale（不计 running）**；live 表（agent/status）优先于本闸。
 */
export const SESSION_BADGES_RUNNING_FRESH_MS = 15 * 60 * 1000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * 空结果（永不抛的默认值）。
 * @param {string} sessionId
 * @param {object} [extra]
 */
export function emptyBadgeResult(sessionId, extra = {}) {
  return {
    ok: false,
    sessionId: textOf(sessionId) || null,
    runningDirect: 0,
    runningDescendants: 0,
    maxDepth: 0,
    members: [],
    source: null,
    complete: false,
    ...extra,
  }
}

/** 宿主 job「在跑」状态集合（`running`/`stopping`；settle/removed 即消失 ⇒ settle 即归零）。 */
const RUNNING_JOB_STATUSES = Object.freeze(['running', 'stopping'])

/** 把注入的 `jobsOf(sessionId)` 结果归一（fail-soft：坏形状 ⇒ available:false，⛔ 不编造行）。 */
function normalizeJobsOfResult(raw) {
  if (!isObject(raw)) return { available: false, rows: [], reason: 'jobs-bad-shape' }
  const rows = []
  for (const row of Array.isArray(raw.rows) ? raw.rows : []) {
    if (!isObject(row)) continue
    const id = textOf(row.id)
    const status = textOf(row.status)
    if (id === '' && status === '') continue
    rows.push({ id, status, owner: textOf(row.owner) })
  }
  const available = raw.available === true
  return {
    available,
    rows,
    reason: typeof raw.reason === 'string' && raw.reason !== '' ? raw.reason : (available ? null : 'jobs-service-unavailable'),
  }
}

/** 调注入的 jobsOf（同步/异步都兼容；抛错 ⇒ 结构化 unavailable，永不抛）。 */
async function safeJobsOfOf(jobsOf, sessionId) {
  try {
    const value = jobsOf(sessionId)
    const resolved = value !== null && typeof value === 'object' && typeof value.then === 'function' ? await value : value
    return normalizeJobsOfResult(resolved)
  } catch {
    return { available: false, rows: [], reason: 'jobs-service-error' }
  }
}

/** `runningJobs`：本会话名下 status∈{running,stopping} 的宿主 job 数（owner 必须等于本会话）。 */
export function runningJobsOf(bundle, sessionId) {
  const id = textOf(sessionId)
  if (id === '' || !isObject(bundle) || bundle.available !== true) return 0
  let count = 0
  for (const row of Array.isArray(bundle.rows) ? bundle.rows : []) {
    if (!isObject(row)) continue
    if (textOf(row.owner) !== id) continue
    if (!RUNNING_JOB_STATUSES.includes(textOf(row.status))) continue
    count += 1
  }
  return count
}

/**
 * 长跑登记行 → compact 行（只读投影；无 execution ⇒ `state='pending'`（已登记/未执行，⛔ 不伪造 running））。
 * @param {object} row `state.longRuns` 行
 * @returns {object}
 */
export function compactLongRunRowOf(row) {
  const r = isObject(row) ? row : {}
  const execution = isObject(r.execution) ? r.execution : null
  const executionState = execution === null ? '' : textOf(execution.state)
  const command = textOf(r.command).replace(/\s+/g, ' ')
  return {
    id: textOf(r.id) || null,
    state: LONGRUN_EXECUTION_STATES.includes(executionState) ? executionState : 'pending',
    command: command === '' ? '' : (command.length > 80 ? `${command.slice(0, 79)}…` : command),
    outputPointer: textOf(r.outputPointer) || null,
    requestedBy: textOf(r.requestedBy) || null,
    injectedTo: textOf(r.injectedTo) || null,
    claimedBy: execution === null ? null : (textOf(execution.claimedBy) || null),
    startedAt: execution === null ? null : (textOf(execution.startedAt) || null),
    finishedAt: execution === null ? null : (textOf(execution.finishedAt) || null),
    lastProofAt: execution === null ? null : (textOf(execution.lastProofAt) || null),
  }
}

/**
 * 长跑「在跑」判定纯函数（**单一来源**：session-badges payload 与 board 活动快照共用）。
 *
 * 误报防护（逐条）：
 * - 只算 `execution.state==='running'` 且 `finishedAt` 空；`done/cancelled/failed`、旧行无 execution、
 *   未 claim 的 `pending/injected` 一律不计（⛔ 绝不能只凭登记状态判「在跑」）；
 * - `sessionId` 非空 ⇒ 只算本会话关联行（`row.injectedTo===sessionId || execution.claimedBy===sessionId`）；
 * - 有 `execution.jobId` ⇒ 必须能在 `jobs.rows` 找到同 id 且 status∈{running,stopping}（宿主 jobs 权威，
 *   settle 即归零）；`jobs.available!==true` ⇒ 不计 + `unverified++`（⛔ 不编造数字）；
 * - 无 `jobId` ⇒ 需 `pointerFreshById[row.id]===true`（落盘 mtime 新鲜证据）才计；证据缺失 ⇒ `unverified++`。
 *
 * ⛔ 不做 IO/不做缓存/永不抛。
 * @param {object[]} rows `state.longRuns` 行（只读）
 * @param {{sessionId?:string, jobs?:{available?:boolean,rows?:object[]}, pointerFreshById?:object, nowMs?:number}} [options]
 * @returns {{active:number, rows:object[], unverified:number, candidates:number}}
 */
export function runningLongRunsOf(rows, options = {}) {
  const out = { active: 0, rows: [], unverified: 0, candidates: 0 }
  try {
    const opts = isObject(options) ? options : {}
    const sessionId = textOf(opts.sessionId)
    const jobs = isObject(opts.jobs) ? opts.jobs : {}
    const jobsAvailable = jobs.available === true
    const jobRows = Array.isArray(jobs.rows) ? jobs.rows.filter(isObject) : []
    const pointerFreshById = isObject(opts.pointerFreshById) ? opts.pointerFreshById : {}
    for (const row of Array.isArray(rows) ? rows : []) {
      try {
        if (!isObject(row)) continue
        const execution = isObject(row.execution) ? row.execution : null
        if (execution === null) continue
        if (textOf(execution.state) !== 'running') continue
        if (textOf(execution.finishedAt) !== '') continue
        const id = textOf(row.id)
        if (id === '') continue
        if (sessionId !== '' && textOf(row.injectedTo) !== sessionId && textOf(execution.claimedBy) !== sessionId) continue
        out.candidates += 1
        const jobId = textOf(execution.jobId)
        let evidence = ''
        if (jobId !== '') {
          if (jobsAvailable !== true) { out.unverified += 1; continue }
          const job = jobRows.find((candidate) => textOf(candidate.id) === jobId)
          const status = job === undefined ? '' : textOf(job.status)
          if (!RUNNING_JOB_STATUSES.includes(status)) continue
          evidence = 'host-job'
        } else {
          const fresh = pointerFreshById[id]
          if (fresh === true) evidence = 'pointer-mtime'
          else { if (fresh === undefined) out.unverified += 1; continue }
        }
        out.active += 1
        out.rows.push({ ...compactLongRunRowOf(row), evidence })
      } catch { /* 单行 fail-soft：跳过该行，不阻断其它登记行 */ }
    }
  } catch { /* 整体 fail-soft：返回已累计结果（永不抛） */ }
  if (out.rows.length > 20) out.rows = out.rows.slice(0, 20)
  return out
}

/**
 * projcache mtime（只读；失败 ⇒ undefined）。
 * @param {string} sessionId
 * @param {{homeDir?:string}} [options]
 * @returns {Promise<number|undefined>}
 */
export async function projcacheMtimeOf(sessionId, options = {}) {
  try {
    const dir = sessionsDirOf(options?.homeDir)
    if (dir === '') return undefined
    for (const name of candidateFilesOf(sessionId)) {
      try {
        const info = await stat(join(dir, name))
        return info.mtimeMs
      } catch { /* try next */ }
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 创建会话徽标读取器。
 *
 * @param {object} deps
 * @param {(sessionId:string)=>Promise<object>} deps.catalogRead 直接子会话读取器（subagent-catalog 的 read）
 * @param {(sessionId:string)=>('running'|'idle'|undefined)} [deps.liveRunningOf] live 表（agent/status）
 * @param {(sessionId:string)=>Promise<object|null>} [deps.projcacheReader] projcache 兜底（running/workspace）
 * @param {(sessionId:string)=>Promise<number|undefined>} [deps.mtimeOf] projcache mtime 兜底
 * @param {(sessionId:string)=>string} [deps.workspaceOfSession] 会话所属工作区（live/projcache；未知 ⇒ ''）
 * @param {(sessionId:string)=>{available:boolean,rows?:object[],reason?:string}} [deps.jobsOf]
 *   长跑可见性 R1：宿主 `ctx.jobs.list(sessionId)` 只读快照（rows=`{id,status,owner}`；不可用 ⇒ available:false）。
 *   缺省 ⇒ payload 不出现 `runningJobs/jobsAvailable/diagnostics.jobs`（旧接线逐字兼容）。
 * @param {(workspace:string)=>Promise<{available:boolean,rows?:object[],reason?:string}>} [deps.longRunsOf]
 *   长跑可见性 R1：本工作区 `state.longRuns` 只读快照（只读、不写）。缺省 ⇒ 不出现长跑字段。
 * @param {(workspace:string,outputPointer:string)=>Promise<boolean>} [deps.pointerFreshOf]
 *   长跑可见性 R1：落盘指针 `fs.stat` 新鲜度证据（只读；越界/缺失 ⇒ false）。缺省 ⇒ 无 jobId 行不判在跑。
 * @param {number} [deps.cacheMs]
 * @param {number} [deps.budgetMs]
 * @param {()=>number} [deps.now]
 * @returns {{read:(workspace:string,sessionId:string)=>Promise<object>, reset:()=>void, stats:()=>object}}
 */
export function createSessionBadgesReader(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const cacheMs = Number.isFinite(d.cacheMs) && d.cacheMs >= 0 ? d.cacheMs : SESSION_BADGES_CACHE_MS
  const budgetMs = Number.isFinite(d.budgetMs) && d.budgetMs > 0 ? d.budgetMs : SESSION_BADGES_BUDGET_MS
  const clock = typeof d.now === 'function' ? d.now : () => Date.now()
  const projcacheReader = typeof d.projcacheReader === 'function' ? d.projcacheReader : (id) => readProjcacheRecord(id)
  const mtimeOf = typeof d.mtimeOf === 'function' ? d.mtimeOf : (id) => projcacheMtimeOf(id)
  const cache = new Map() // `${workspaceKey}|${sessionId}` -> {at, value}
  let hits = 0
  let misses = 0

  /** 单会话 running 判定：live 优先；否则 projcache 状态 + mtime 辅助/新鲜度闸（O1）。永不抛。 */
  async function runningOf(sessionId) {
    try {
      if (typeof d.liveRunningOf === 'function') {
        const live = d.liveRunningOf(sessionId)
        if (live === 'running' || live === 'idle') return { state: live === 'running' ? 'running' : 'idle', source: 'live', stale: false }
        if (live === true) return { state: 'running', source: 'live', stale: false }
        if (live === false) return { state: 'idle', source: 'live', stale: false }
      }
    } catch { /* fall through */ }
    try {
      const parsed = await projcacheReader(sessionId)
      if (!isObject(parsed)) return { state: undefined, source: 'projcache', stale: false }
      const state = projcacheRunningState(parsed)
      const mtime = await mtimeOf(sessionId)
      if (state !== undefined) {
        // 早期版本 O1：projcache 判 running 但文件陈旧 ⇒ stale（不再长期显示 running）。
        if (state === 'running' && Number.isFinite(mtime) && clock() - mtime > SESSION_BADGES_RUNNING_FRESH_MS) {
          return { state: 'idle', source: 'projcache', stale: true, staleAgeMs: clock() - mtime, mtime }
        }
        return { state, source: 'projcache', stale: false, ...(Number.isFinite(mtime) ? { mtime } : {}) }
      }
      // 状态字段缺失 ⇒ 只在"最近仍活跃"时保守判 running（不单独作为证据；标注 unknown 由调用方决定）。
      if (Number.isFinite(mtime) && clock() - mtime <= SESSION_BADGES_MTIME_WINDOW_MS) {
        return { state: 'running', source: 'projcache-mtime', stale: false, mtime }
      }
      return { state: undefined, source: 'projcache', stale: false }
    } catch {
      return { state: undefined, source: 'projcache', stale: false }
    }
  }

  /** 验证目标会话工作区（严格隔离；读不到工作区 ⇒ 允许 + 标注 unknown）。 */
  async function verifyWorkspace(workspace, sessionId) {
    const workspaceKey = normalizeWorkspaceKey(workspace)
    if (workspaceKey === '') return { ok: false, code: 'bad-workspace' }
    let sessionWorkspace = ''
    try {
      if (typeof d.workspaceOfSession === 'function') sessionWorkspace = textOf(d.workspaceOfSession(sessionId))
    } catch { sessionWorkspace = '' }
    if (sessionWorkspace === '') {
      try {
        const parsed = await projcacheReader(sessionId)
        sessionWorkspace = projcacheWorkspace(parsed)
      } catch { sessionWorkspace = '' }
    }
    if (sessionWorkspace === '') return { ok: true, unknown: true, sessionWorkspace: '' }
    if (normalizeWorkspaceKey(sessionWorkspace) !== workspaceKey) {
      return { ok: false, code: 'session-workspace-mismatch', sessionWorkspace }
    }
    return { ok: true, unknown: false, sessionWorkspace }
  }

  /**
   * 长跑可见性 R1：给 ok payload **只增**「运行中后台 job / 长跑」字段。
   *
   * 开关（依赖）在 index.js 接线；本函数只在对应依赖提供时追加字段：
   * - `jobsOf` ⇒ `runningJobs`/`jobsAvailable`/`diagnostics.jobs`；
   * - `longRunsOf` ⇒ `runningLongRuns`/`longRuns`/`diagnostics.longRuns`；
   * - 依赖缺失 ⇒ 一个字段都不加、不请求、不抛 ⇒ 旧接线 payload 字节零回归。
   * 任何依赖异常 ⇒ 该项 0/缺省 + degraded（⛔ 不编造 running）；旧账本「无 longRuns」不算异常。
   *
   * @param {object} value read() 组装的 ok payload（不修改入参，返回新对象）
   * @param {string} workspaceText
   * @param {string} sessionIdText
   * @returns {Promise<object>}
   */
  async function withRunningExecution(value, workspaceText, sessionIdText) {
    const hasJobs = typeof d.jobsOf === 'function'
    const hasLongRuns = typeof d.longRunsOf === 'function'
    if (!hasJobs && !hasLongRuns) return value
    const next = { ...value }
    const diagnostics = isObject(next.diagnostics) ? { ...next.diagnostics } : null
    /** 依赖降级原因（只在与既有 degraded 不冲突时合并；旧账本 absent 不算异常）。 */
    const depReasons = []
    let jobsBundle = { available: false, rows: [], reason: 'jobs-service-unavailable' }
    if (hasJobs) {
      jobsBundle = await safeJobsOfOf(d.jobsOf, sessionIdText)
      next.runningJobs = runningJobsOf(jobsBundle, sessionIdText)
      next.jobsAvailable = jobsBundle.available === true
      if (jobsBundle.available !== true) depReasons.push(jobsBundle.reason ?? 'jobs-service-unavailable')
      if (diagnostics !== null) diagnostics.jobs = { available: jobsBundle.available === true, reason: jobsBundle.reason ?? null }
    }
    if (hasLongRuns) {
      let longRunsResult
      try {
        longRunsResult = await d.longRunsOf(workspaceText)
      } catch {
        longRunsResult = { available: false, rows: [], reason: 'longruns-read-failed' }
      }
      if (!isObject(longRunsResult)) longRunsResult = { available: false, rows: [], reason: 'longruns-bad-shape' }
      const allRows = Array.isArray(longRunsResult.rows) ? longRunsResult.rows.filter(isObject) : []
      // 关联= row.injectedTo===本会话（真正执行的 root）或 execution.claimedBy===本会话。
      const associated = allRows.filter((row) => isObject(row)
        && (textOf(row.injectedTo) === sessionIdText || textOf(isObject(row.execution) ? row.execution.claimedBy : undefined) === sessionIdText))
      // 无 jobId 的 running 行需要落盘 mtime 证据（只读 stat；⛔ 不创建文件、不读正文）。
      const pointerFreshById = {}
      if (typeof d.pointerFreshOf === 'function') {
        for (const row of associated) {
          const execution = isObject(row.execution) ? row.execution : null
          if (execution === null || textOf(execution.state) !== 'running' || textOf(execution.finishedAt) !== '') continue
          if (textOf(execution.jobId) !== '') continue
          const id = textOf(row.id)
          if (id === '') continue
          let fresh
          try { fresh = await d.pointerFreshOf(workspaceText, row.outputPointer) } catch { fresh = undefined }
          pointerFreshById[id] = fresh === true
        }
      }
      // 有 jobId 的行可能归属其它会话（如 injectedTo=rootA 但 claimedBy=rootB）⇒ 按 owner 补 jobs 证据。
      let jobsForLongRuns = jobsBundle
      if (hasJobs) {
        const owners = []
        for (const row of associated) {
          const execution = isObject(row.execution) ? row.execution : null
          if (execution === null || textOf(execution.state) !== 'running' || textOf(execution.finishedAt) !== '') continue
          if (textOf(execution.jobId) === '') continue
          const owner = textOf(row.injectedTo) || textOf(execution.claimedBy)
          if (owner !== '' && !owners.includes(owner)) owners.push(owner)
        }
        if (owners.length > 0) {
          const byKey = new Map()
          for (const row of Array.isArray(jobsBundle.rows) ? jobsBundle.rows : []) byKey.set(`${textOf(row.id)}|${textOf(row.owner)}`, row)
          let available = jobsBundle.available === true
          for (const owner of owners) {
            const one = await safeJobsOfOf(d.jobsOf, owner)
            if (one.available !== true) available = false
            for (const row of one.rows) byKey.set(`${textOf(row.id)}|${textOf(row.owner)}`, row)
          }
          jobsForLongRuns = { available, rows: [...byKey.values()] }
        }
      }
      const running = runningLongRunsOf(associated, {
        sessionId: sessionIdText,
        jobs: jobsForLongRuns,
        pointerFreshById,
        nowMs: clock(),
      })
      const evidenceById = new Map(running.rows.map((row) => [row.id, row.evidence]))
      next.runningLongRuns = running.active
      next.longRuns = associated.slice(0, 20).map((row) => {
        const compact = compactLongRunRowOf(row)
        const evidence = evidenceById.get(compact.id)
        return evidence === undefined ? compact : { ...compact, evidence }
      })
      if (longRunsResult.available !== true && longRunsResult.reason !== 'longruns-absent') {
        depReasons.push(longRunsResult.reason ?? 'longruns-unavailable')
      }
      if (diagnostics !== null) {
        diagnostics.longRuns = {
          available: longRunsResult.available === true,
          reason: longRunsResult.reason ?? null,
          unverified: running.unverified,
        }
      }
    }
    if (diagnostics !== null) next.diagnostics = diagnostics
    if (next.degraded !== true && depReasons.length > 0) {
      next.degraded = true
      if (diagnostics !== null && (typeof diagnostics.reason !== 'string' || diagnostics.reason === '')) diagnostics.reason = depReasons[0]
    }
    return next
  }

  /**
   * 读一个主会话的递归运行统计（3s 缓存；工作区隔离）。
   * @param {string} workspace 看板/请求所属工作区
   * @param {string} sessionId 根会话 id
   * @returns {Promise<object>} 形状见设计稿 §⑰（永不抛）
   */
  async function read(workspace, sessionId) {
    const sessionIdText = textOf(sessionId)
    const workspaceText = textOf(workspace)
    if (sessionIdText === '') return emptyBadgeResult(sessionIdText, { reason: 'bad-session-id' })
    const key = `${normalizeWorkspaceKey(workspaceText)}|${sessionIdText}`
    const nowMs = clock()
    const cached = cache.get(key)
    if (isObject(cached) && nowMs - cached.at <= cacheMs) {
      hits += 1
      return cached.value
    }
    misses += 1
    let value
    try {
      const check = await verifyWorkspace(workspaceText, sessionIdText)
      if (check.ok !== true) {
        value = emptyBadgeResult(sessionIdText, { reason: check.code, workspace: workspaceText || null })
      } else {
        if (typeof d.catalogRead !== 'function') {
          value = emptyBadgeResult(sessionIdText, { reason: 'no-catalog-reader', workspace: workspaceText || null })
        } else {
          const tree = await flattenCatalogTree(sessionIdText, d.catalogRead, {
            maxDepth: SESSION_BADGES_MAX_DEPTH,
            maxNodes: SESSION_BADGES_MAX_NODES,
            budgetMs,
            now: clock,
            // F12：rc.5 subagentCatalog 全量按创建顺序旧在前，
            // 200 cap 只取最老 200 条 ⇒ 当前运行中的新子会话被截断（running 恒 0）。修法：
            // A) live 枚举优先（catalog reader 已附带 liveDescendants，flatten 合并 running 条目）；
            // B) preferNewestOnTruncate 作为 live 枚举不可用时的 fallback 加固（cap 保留最新）。
            includeLiveDescendants: true,
            preferNewestOnTruncate: true,
          })
          const rootChildren = tree.members.filter((member) => member.depth === 1)
          const runningMembers = []
          const staleRunningMembers = []
          let runningDirect = 0
          for (const member of tree.members) {
            const verdict = await runningOf(member.sessionId)
            const running = verdict?.state === 'running'
            const enriched = { ...member, running, ...(verdict?.stale === true ? { staleRunning: true } : {}) }
            member.running = running
            member.staleRunning = verdict?.stale === true
            if (verdict?.stale === true) staleRunningMembers.push({ sessionId: member.sessionId, depth: member.depth, staleAgeMs: verdict.staleAgeMs ?? null })
            if (running) runningMembers.push(enriched)
            if (running && member.depth === 1) runningDirect += 1
          }
          // F12：可观测诊断 —— 数据源不可用/异常全零不得静默归零。
          // 口径（R1 写死）：catalog 截断且 running=0 ⇒ degraded；live 枚举不可用 ⇒ degraded（reason 区分）。
          // 空树（catalog 合法为空、非截断）⇒ 正常 0，不标 degraded；ok/source 语义不变（client 只看 enabled/running）。
          const live = isObject(tree.live) ? tree.live : null
          const liveUnavailable = live === null || live.ok !== true
          const degradedReason = (tree.truncated === true && runningMembers.length === 0)
            ? (liveUnavailable ? 'agents-service-unavailable' : 'catalog-truncated-no-running')
            : (liveUnavailable ? 'agents-service-unavailable' : null)
          value = {
            ok: true,
            sessionId: sessionIdText,
            workspace: workspaceText || null,
            runningDirect,
            runningDescendants: runningMembers.length,
            runningTotal: runningMembers.length,
            // 早期版本 O1：projcache 陈旧 openStep/回合未收尾被新鲜度闸判 stale 的成员（不计 running；证据字段）。
            runningStale: staleRunningMembers.length,
            staleRunningMembers: staleRunningMembers.slice(0, 20),
            maxDepth: tree.members.reduce((max, member) => Math.max(max, member.depth), 0),
            directCount: rootChildren.length,
            totalDescendants: tree.members.length,
            members: tree.members.map((member) => ({
              sessionId: member.sessionId,
              depth: member.depth,
              parentSessionId: member.parentSessionId,
              running: member.running === true,
              ...(member.staleRunning === true ? { staleRunning: true } : {}),
              ...(textOf(member.name) === '' ? {} : { name: textOf(member.name) }),
              ...(textOf(member.label) === '' ? {} : { label: textOf(member.label) }),
            })),
            membersTruncated: tree.truncated === true,
            scanned: tree.scanned,
            source: 'host-api:sessionQuery+projcache',
            generatedAt: new Date(clock()).toISOString(),
            cacheMs,
            budgetMs,
            // F12：诊断字段只加在 provider 返回/API payload
            // （client 只读 enabled/runningDescendants/runningDirect/intervalSeconds，未知字段被忽略 ⇒ 零 UI 改动）。
            diagnostics: {
              source: 'host-api:sessionQuery+projcache',
              catalog: {
                total: Number.isInteger(tree.catalogTotal) ? tree.catalogTotal : null,
                collected: tree.members.length,
                truncated: tree.truncated === true,
                scanned: tree.scanned,
              },
              live: {
                available: live?.ok === true,
                reason: live?.reason ?? null,
                scanned: live?.scanned ?? null,
                descendants: live?.descendants ?? null,
                running: live?.running ?? null,
              },
              depthLimit: SESSION_BADGES_MAX_DEPTH,
              degraded: degradedReason !== null,
              reason: degradedReason,
            },
            degraded: degradedReason !== null,
            note: check.unknown === true ? '会话工作区不可判定（projcache/live 均未读到）⇒ 按请求工作区处理' : undefined,
          }
          // 长跑可见性 R1：仅 ok payload 增补（依赖缺失 ⇒ 原样返回；旧接线/旧测试字节零回归）。
          value = await withRunningExecution(value, workspaceText, sessionIdText)
        }
      }
    } catch (error) {
      value = emptyBadgeResult(sessionIdText, { reason: 'internal', message: error instanceof Error ? error.message : String(error) })
    }
    cache.set(key, { at: clock(), value })
    if (cache.size > 200) {
      const oldest = [...cache.keys()].slice(0, cache.size - 200)
      for (const oldKey of oldest) cache.delete(oldKey)
    }
    return value
  }

  return {
    read,
    reset: () => cache.clear(),
    stats: () => ({ entries: cache.size, hits, misses, cacheMs, budgetMs }),
  }
}
