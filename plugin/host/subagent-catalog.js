/**
 * subagent-catalog.js — 早期版本 / 0.6.31 Ring2 ⑯/⑰ 共用：DSH 子会话目录（subagentCatalog）只读读取器。
 *
 * 数据源（DSH 0.2.2-rc.3 只读调研，本轮已核实）：
 *  1) **官方入口优先**：`ctx.get('sessionQuery').observeSession(id,{projectionMode:'all'})` 的
 *     `projections.values.subagentCatalog` —— 一个**扁平数组**（每项 `{id, createdAt, mode, label?, name?}`）：
 * 它只含该会话的**直接子会话**（不是递归；递归由调用方逐层 observe）。
 *     （源码证据：app.asar 内 zod schema `subagentCatalog: zod.array(zod.union([...]))`；
 * 详见 `早期证据目录` 与设计稿 §8/§11 引用。）
 *  2) **只读兜底**：`${DSH_HOME}/storages/session_projcache/sessions/<id>.json` 的
 *     `record.rows.subagentCatalog.val`，形态为 `{inheritedEventCount, head:{values:[{childId,...}]}}`
 *     （事件折叠 head；可能只有部分历史，**不当作完整列表**，标注 source='projcache-head'）。
 *
 * 约束：零 `@deepseek-ai/*` import（只用 node:*）；只读；永不抛；缓存/预算内建。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { candidateFilesOf, resolveDshHome, sessionsDirOf } from './session-usage.js'
import { textOf } from './status-normalize.js'

/** 默认缓存 TTL（3s：面板 5s 轮询 / watchdog 60s 均可接受）。 */
const CATALOG_CACHE_MS = 3000
/** 单次读取时间预算（ms；超预算返回已读部分 + partial 标记）。 */
const CATALOG_BUDGET_MS = 400
/** 递归遍历默认上限。 */
const CATALOG_MAX_DEPTH = 4
/**
 * 早期版本 R6：**统计面**读取上限（面板子代理五数分母=DSH catalog 全量）。
 * 旧 `CATALOG_MAX_NODES=200` 是巡检/检测面的保守上限（200 不够 207 全量 ⇒ 会漏计）；
 * 统计面用 `CATALOG_STATS_MAX_NODES`（放宽到 5000），超出仍 `truncated:true` ⇒ 调用方标 partial
 * （「读不全 ⇒ 标脏不伪造」），不静默假装完整。
 */
export const CATALOG_STATS_MAX_NODES = 5000
export const CATALOG_MAX_NODES = 200
/**
 * F12：live 枚举父链上溯深度上限。
 *
 * 与徽标 catalog 深度上限 `SESSION_BADGES_MAX_DEPTH=4` 解耦：manager/worker 可能深 2–3 层，
 * 且 live 父链上溯只读不耗 observeSession 预算。超层/父链断开 ⇒ 不算后代（不猜）。
 */
export const LIVE_DESCENDANTS_MAX_DEPTH = 8

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 子代理 mode 枚举（DSH: one-shot | external | continuable）。 */
const SUBAGENT_MODES = Object.freeze(['one-shot', 'external', 'continuable'])

/** 归一化一条 catalog 子项（投影/兜底两形态兼容）。 */
function normalizeChild(raw) {
  if (!isObject(raw)) return undefined
  const id = textOf(raw.id) || textOf(raw.childId) || textOf(raw.sessionId)
  if (id === '') return undefined
  const mode = SUBAGENT_MODES.includes(textOf(raw.mode)) ? textOf(raw.mode) : undefined
  return {
    id,
    ...(mode === undefined ? {} : { mode }),
    ...(textOf(raw.label) === '' ? {} : { label: textOf(raw.label) }),
    ...(textOf(raw.name) === '' ? {} : { name: textOf(raw.name) }),
    ...(Number.isFinite(raw.createdAt) || Number.isFinite(raw.childCreatedAt)
      ? { createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : raw.childCreatedAt }
      : {}),
  }
}

/**
 * 从投影值归一化直接子会话数组。
 * @param {unknown} value `subagentCatalog` 投影值（数组）
 * @returns {Array<{id:string,mode?:string,label?:string,name?:string,createdAt?:number}>}
 */
export function catalogChildren(value) {
  try {
    if (Array.isArray(value)) return value.map(normalizeChild).filter(isObject)
    // 兜底：{children:[...]}/{values:[...]}/{head:{values:[...]}}
    if (isObject(value)) {
      if (Array.isArray(value.children)) return value.children.map(normalizeChild).filter(isObject)
      if (Array.isArray(value.values)) return value.values.map(normalizeChild).filter(isObject)
      if (isObject(value.head) && Array.isArray(value.head.values)) return value.head.values.map(normalizeChild).filter(isObject)
    }
    return []
  } catch {
    return []
  }
}

/** 从 projcache 记录（`{version, record}` 或裸 `record`）取 subagentCatalog 子项。 */
export function projcacheCatalogChildren(parsed) {
  try {
    const record = isObject(parsed) && isObject(parsed.record) ? parsed.record : parsed
    const val = isObject(record?.rows) && isObject(record.rows.subagentCatalog) ? record.rows.subagentCatalog.val : undefined
    const children = catalogChildren(val)
    // projcache 是事件折叠 head：不保证完整 ⇒ 由调用方按 source 标注。
    return { ok: true, children, source: 'projcache-head', complete: false }
  } catch {
    return { ok: false, children: [], source: 'projcache', complete: false }
  }
}

/** projcache 记录里登记的工作区（rows.workingDirectory.val → identity.cwd）。 */
export function projcacheWorkspace(parsed) {
  try {
    const record = isObject(parsed) && isObject(parsed.record) ? parsed.record : parsed
    const fromRows = textOf(isObject(record?.rows) && isObject(record.rows.workingDirectory) ? record.rows.workingDirectory.val : undefined)
    if (fromRows !== '') return fromRows
    return textOf(isObject(record?.identity) ? record.identity.cwd : undefined)
  } catch {
    return ''
  }
}

/**
 * projcache 记录里的 running 兜底判定（只读；不确定 ⇒ undefined，不猜）。
 * running 证据：`rows.sessionStats.val.openStep` 非空 ⇒ 有未关闭步骤；`sessionStats.val.steps/turns` 存在
 * 且 `approvalState.turnOpen===true` ⇒ 回合未结束。其余（含缺字段）⇒ undefined。
 * @param {unknown} parsed projcache 解析结果
 * @returns {'running'|'idle'|undefined}
 */
export function projcacheRunningState(parsed) {
  try {
    const record = isObject(parsed) && isObject(parsed.record) ? parsed.record : parsed
    const rows = isObject(record?.rows) ? record.rows : undefined
    if (!isObject(rows)) return undefined
    const stats = isObject(rows.sessionStats) && isObject(rows.sessionStats.val) ? rows.sessionStats.val : undefined
    const boundary = isObject(rows.turnBoundary) && isObject(rows.turnBoundary.val) ? rows.turnBoundary.val : undefined
    const approval = isObject(rows.approvalState) && isObject(rows.approvalState.val) ? rows.approvalState.val : undefined
    if (isObject(stats)) {
      if (isObject(stats.openStep)) return 'running'
      if (stats.openStep === null) {
        // 明确关闭：再看向事件边界（turnOpen 仍 true 表示回合未收尾 ⇒ running）。
        if (approval?.turnOpen === true) return 'running'
        return 'idle'
      }
    }
    if (isObject(boundary) && isObject(boundary.lastStepBoundary)) {
      return boundary.lastStepBoundary.kind === 'start' ? 'running' : 'idle'
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 读一个会话的 projcache 文件（只读；不存在/不可读 ⇒ null）。 */
export async function readProjcacheRecord(sessionId, options = {}) {
  try {
    const home = resolveDshHome(options?.homeDir)
    if (home === '') return null
    const dir = sessionsDirOf(home)
    if (dir === '') return null
    const names = candidateFilesOf(sessionId)
    for (const name of names) {
      try {
        const text = await readFile(join(dir, name), 'utf8')
        return JSON.parse(text)
      } catch { /* try next candidate */ }
    }
    return null
  } catch {
    return null
  }
}

/** live agent 的 session id（`session.id` 优先，其次 `id`；读不到 ⇒ ''）。 */
function agentSessionIdOf(agent) {
  try {
    const fromSession = textOf(agent?.session?.id)
    if (fromSession !== '') return fromSession
    return textOf(agent?.id)
  } catch {
    return ''
  }
}

/** live agent 的父会话 id（`session.header.parentSession`；无 ⇒ ''）。 */
function agentParentSessionIdOf(agent) {
  try {
    const header = agent?.session?.header
    return isObject(header) ? textOf(header.parentSession) : ''
  } catch {
    return ''
  }
}

/** live agent 的工作区（`session.header.cwd`；仅诊断用，不用于隔离）。 */
function agentWorkspaceOf(agent) {
  try {
    const header = agent?.session?.header
    return isObject(header) ? textOf(header.cwd) : ''
  } catch {
    return ''
  }
}

/**
 * F12：live 枚举 root 会话**当前**的子孙 agent。
 *
 * 数据源：rc.5 `ctx.get('agents').list()`（AgentRegistry「All live agents, in registration order」；
 * 源码证据 `agent-index.ts:575-590`，插件内既有使用先例 `decorate.js:1476-1490`/`teams.js:737`）。
 * 语义：对每个 live agent 沿 `session.header.parentSession` 用 id→agent 映射上溯，父链命中 root ⇒ 得 depth
 * （直子=1）；父链断开/超 maxDepth/自环/root 自身 ⇒ 不算后代（不猜）。`agent.status==='running'` 即 running
 * （DSH Agent.status 是 live 镜像）。**纯只读**：不改 catalog/缓存/事件/state，不新增数据源。
 *
 * 背景：rc.5 `subagentCatalog` 全量按创建顺序（旧在前）+ 徽标 200 节点 cap ⇒ 最新（=当前运行中）子会话
 * 被截断，`runningDescendants` 恒 0（R1 §4 H1 主因）；live 枚举不依赖 catalog 顺序/cap。
 *
 * @param {object} ctx Host plugin ctx（`ctx.get('agents')`）
 * @param {string} rootSessionId 根会话 id
 * @param {{maxDepth?:number}} [options]
 * @returns {{ok:boolean, reason:string|null, scanned:number, entries:Array<{sessionId:string,depth:number,parentSessionId:string,running:boolean,workspace:string}>}}
 * 永不抛；服务不可用/枚举异常 ⇒ `ok:false + reason`（调用方标 degraded，不静默归零）。
 */
export function liveDescendantsOf(ctx, rootSessionId, options = {}) {
  const rootId = textOf(rootSessionId)
  const opts = isObject(options) ? options : {}
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth > 0 ? opts.maxDepth : LIVE_DESCENDANTS_MAX_DEPTH
  const failed = (reason) => ({ ok: false, reason, scanned: 0, entries: [] })
  if (rootId === '') return failed('bad-session-id')
  let agents
  try {
    agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
  } catch {
    agents = undefined
  }
  if (!isObject(agents) || typeof agents.list !== 'function') return failed('agents-service-unavailable')
  let list
  try {
    list = agents.list()
  } catch {
    return failed('agents-list-failed')
  }
  if (!Array.isArray(list)) return failed('agents-list-invalid')
  const byId = new Map()
  for (const agent of list) {
    if (!isObject(agent)) continue
    const id = agentSessionIdOf(agent)
    if (id === '') continue
    byId.set(id, agent)
  }
  const entries = []
  for (const [id, agent] of byId) {
    if (id === rootId) continue
    const directParentId = agentParentSessionIdOf(agent)
    if (directParentId === '') continue
    let cursor = agent
    let depth = 0
    let reachedRoot = false
    const visited = new Set([id])
    while (depth < maxDepth) {
      const parentId = agentParentSessionIdOf(cursor)
      if (parentId === '') break
      depth += 1
      if (parentId === rootId) { reachedRoot = true; break }
      if (visited.has(parentId)) break
      visited.add(parentId)
      const parent = byId.get(parentId)
      if (!isObject(parent)) break
      cursor = parent
    }
    if (reachedRoot !== true) continue
    entries.push({
      sessionId: id,
      depth,
      parentSessionId: directParentId,
      running: agent?.status === 'running',
      workspace: agentWorkspaceOf(agent),
    })
  }
  return { ok: true, reason: null, scanned: list.length, entries }
}

/**
 * 创建只读 catalog 读取器（官方 observeSession 优先 → projcache 兜底；3s 缓存；预算内建；永不抛）。
 *
 * @param {object} deps
 * @param {object} [deps.ctx] Host plugin ctx（取 `sessionQuery` 服务）
 * @param {(sessionId:string)=>Promise<{ok:boolean, children:object[], source:string, complete?:boolean}|null>} [deps.reader]
 * 显式 reader（测试注入；优先于 ctx）。
 * @param {(sessionId:string)=>Promise<object|null>} [deps.projcacheReader] 兜底 reader（默认 projcache 文件）
 * @param {number} [deps.cacheMs] 缓存 TTL
 * @param {number} [deps.budgetMs] 单次读取预算
 * @param {()=>number} [deps.now]
 * @returns {{read:(sessionId:string)=>Promise<{ok:boolean,children:object[],source:string|null,complete:boolean,reason?:string}>, reset:()=>void, stats:()=>object}}
 */
export function createSubagentCatalogReader(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const cacheMs = Number.isFinite(d.cacheMs) && d.cacheMs >= 0 ? d.cacheMs : CATALOG_CACHE_MS
  const budgetMs = Number.isFinite(d.budgetMs) && d.budgetMs > 0 ? d.budgetMs : CATALOG_BUDGET_MS
  const clock = typeof d.now === 'function' ? d.now : () => Date.now()
  const projcacheReader = typeof d.projcacheReader === 'function' ? d.projcacheReader : (id) => readProjcacheRecord(id)
  const cache = new Map() // sessionId -> {at, value}
  let hits = 0
  let misses = 0

  const empty = (reason) => ({ ok: false, children: [], source: null, complete: false, reason })

  /** 官方入口：sessionQuery.observeSession（必须释放 observation）。 */
  async function readHostApi(sessionId, deadline) {
    if (typeof d.reader === 'function') {
      try {
        const value = await d.reader(sessionId)
        if (isObject(value) && value.ok === true) {
          return { ok: true, children: catalogChildren(value.children ?? value.catalog), source: textOf(value.source) || 'injected-reader', complete: value.complete !== false }
        }
        if (isObject(value) && value.ok === false) return { ok: false, reason: textOf(value.reason) || 'reader-unavailable' }
      } catch { /* fall through */ }
      return undefined
    }
    try {
      const query = typeof d.ctx?.get === 'function' ? d.ctx.get('sessionQuery') : undefined
      if (!isObject(query) || typeof query.observeSession !== 'function') return undefined
      let observation
      try {
        observation = await query.observeSession(sessionId, { projectionMode: 'all' })
      } catch {
        return undefined
      }
      try {
        if (typeof clock === 'function' && clock() > deadline) {
          return { ok: false, reason: 'budget-exceeded' }
        }
        const projections = isObject(observation?.projections) ? observation.projections : undefined
        const values = isObject(projections?.values) ? projections.values : undefined
        const catalog = values?.subagentCatalog
        // projectionMode:'all' 应包含 subagentCatalog；缺投影 ≠ 没有子会话 ⇒ 交给 projcache 兜底。
        if (catalog === undefined) return undefined
        return { ok: true, children: catalogChildren(catalog), source: 'host-api:sessionQuery', complete: true }
      } finally {
        try { if (typeof observation?.[Symbol.dispose] === 'function') observation[Symbol.dispose]() } catch { /* best-effort */ }
      }
    } catch {
      return undefined
    }
  }

  async function readFallback(sessionId) {
    try {
      const parsed = await projcacheReader(sessionId)
      if (!isObject(parsed)) return empty('projcache-unavailable')
      const result = projcacheCatalogChildren(parsed)
      if (result.ok !== true) return empty('projcache-unparsable')
      return { ok: true, children: result.children, source: result.source, complete: result.complete, workspace: projcacheWorkspace(parsed) }
    } catch {
      return empty('projcache-failed')
    }
  }

  /**
   * 读一个会话的直接子会话目录。
   * @param {string} sessionId
   * @returns {Promise<{ok:boolean, children:object[], source:string|null, complete:boolean, reason?:string}>}
   */
  async function read(sessionId) {
    const id = textOf(sessionId)
    if (id === '') return empty('bad-session-id')
    const nowMs = clock()
    const cached = cache.get(id)
    if (isObject(cached) && nowMs - cached.at <= cacheMs) {
      hits += 1
      return cached.value
    }
    misses += 1
    let value
    try {
      const deadline = nowMs + budgetMs
      value = await readHostApi(id, deadline)
      if (!isObject(value)) value = await readFallback(id)
    } catch {
      value = empty('reader-failed')
    }
    if (!isObject(value)) value = empty('reader-failed')
    // F12：read 结果始终附带 live 枚举结果（ctx 可用时）。
    // index.js:13920 的接线是 arity-1 wrapper（`(sessionId)=>subagentCatalogReader.read(sessionId)`），
    // 不能靠 read 第二参开关 ⇒ 由 flattenCatalogTree 按 includeLiveDescendants 决定是否合并（面板调用不合并）。
    // 失败也写 `{ok:false,reason}`（不阻断 catalog 读取；供调用方标 degraded，不静默归零）。
    if (typeof d.ctx?.get === 'function') {
      try {
        value.liveDescendants = liveDescendantsOf(d.ctx, id)
      } catch {
        value.liveDescendants = { ok: false, reason: 'live-enumeration-failed', scanned: 0, entries: [] }
      }
    }
    cache.set(id, { at: clock(), value })
    if (cache.size > 500) {
      const oldest = [...cache.keys()].slice(0, cache.size - 500)
      for (const key of oldest) cache.delete(key)
    }
    return value
  }

  return {
    read,
    /** 清空缓存（测试隔离/工作区切换诊断用）。 */
    reset: () => cache.clear(),
    stats: () => ({ entries: cache.size, hits, misses, cacheMs, budgetMs }),
  }
}

/**
 * 递归展开子会话树（逐层 read；带深度/节点/预算上限；永不抛）。
 * 注意：`read` 返回的是**直接子会话**；本函数负责逐层递归。
 *
 * F12 新增两个 **opt-in** 选项（默认 false ⇒ 既有调用方行为逐字不变）：
 *  - `includeLiveDescendants:true`：根读取结果里的 `liveDescendants`（live 枚举的运行中子孙）在 catalog 之前合并
 *    （仅 running 条目；受 maxNodes 约束；live 成员不再单独 observeSession 递归——其子孙已由 live 枚举覆盖）。
 * 返回 `live` 诊断对象；live 不可用 ⇒ `{ok:false,reason}`（调用方标 degraded）。
 *  - `preferNewestOnTruncate:true`：cap 截断时优先保留**最新**子会话（rc.5 catalog 创建顺序旧在前 ⇒ 倒序处理），
 * 作为 live 枚举不可用时的 fallback 加固（方案 B）。
 * 返回结构扩展：`{ members, truncated, scanned, catalogTotal, live }`（既有字段语义不变；
 * `catalogTotal` = 根读取到的 catalog 子项原始条数；`live` = 未启用时 null）。
 *
 * @param {string} rootSessionId
 * @param {(sessionId:string)=>Promise<{ok:boolean,children:object[],source?:string|null,complete?:boolean,liveDescendants?:object}>} read
 * @param {{maxDepth?:number,maxNodes?:number,budgetMs?:number,now?:()=>number,includeLiveDescendants?:boolean,preferNewestOnTruncate?:boolean}} [options]
 * @returns {Promise<{members:Array<{sessionId:string,depth:number,parentSessionId:string,label?:string,name?:string,live?:boolean}>, truncated:boolean, scanned:number, catalogTotal:number|null, live:object|null}>}
 */
export async function flattenCatalogTree(rootSessionId, read, options = {}) {
  const opts = isObject(options) ? options : {}
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : CATALOG_MAX_DEPTH
  const maxNodes = Number.isInteger(opts.maxNodes) && opts.maxNodes > 0 ? opts.maxNodes : CATALOG_MAX_NODES
  const budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : CATALOG_BUDGET_MS
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const includeLiveDescendants = opts.includeLiveDescendants === true
  const preferNewestOnTruncate = opts.preferNewestOnTruncate === true
  const deadline = clock() + budgetMs
  const members = []
  let truncated = false
  let scanned = 0
  let catalogTotal = null
  let live = includeLiveDescendants ? { ok: false, reason: 'agents-service-unavailable', scanned: 0, descendants: 0, running: 0 } : null
  const seen = new Set([textOf(rootSessionId)])
  const queue = [{ sessionId: textOf(rootSessionId), depth: 0 }]
  while (queue.length > 0) {
    if (clock() > deadline) { truncated = true; break }
    const current = queue.shift()
    if (!isObject(current) || current.sessionId === '') continue
    if (current.depth >= maxDepth) { truncated = true; continue }
    let result
    try { result = await read(current.sessionId) } catch { result = { ok: false, children: [] } }
    scanned += 1
    const rawChildren = isObject(result) && Array.isArray(result.children) ? result.children : []
    if (current.depth === 0) {
      catalogTotal = rawChildren.length
      if (includeLiveDescendants) {
        const liveInfo = isObject(result) && isObject(result.liveDescendants) ? result.liveDescendants : null
        if (liveInfo !== null && liveInfo.ok === true && Array.isArray(liveInfo.entries)) {
          let injected = 0
          for (const entry of liveInfo.entries) {
            if (!isObject(entry) || entry.running !== true) continue
            const id = textOf(entry.sessionId)
            if (id === '' || seen.has(id)) continue
            if (members.length >= maxNodes) { truncated = true; break }
            seen.add(id)
            const entryDepth = Number.isInteger(entry.depth) && entry.depth > 0 ? entry.depth : 1
            members.push({
              sessionId: id,
              depth: Math.min(Math.max(entryDepth, 1), maxDepth),
              parentSessionId: textOf(entry.parentSessionId),
              live: true,
            })
            injected += 1
          }
          live = {
            ok: true,
            reason: null,
            scanned: Number.isInteger(liveInfo.scanned) ? liveInfo.scanned : 0,
            descendants: liveInfo.entries.length,
            running: injected,
          }
        } else {
          live = {
            ok: false,
            reason: textOf(liveInfo?.reason) || 'agents-service-unavailable',
            scanned: 0,
            descendants: 0,
            running: 0,
          }
        }
      }
    }
    const children = preferNewestOnTruncate ? [...rawChildren].reverse() : rawChildren
    for (const child of children) {
      const id = textOf(child?.id)
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      if (members.length >= maxNodes) { truncated = true; break }
      const depth = current.depth + 1
      members.push({
        sessionId: id,
        depth,
        parentSessionId: current.sessionId,
        ...(textOf(child?.label) === '' ? {} : { label: textOf(child.label) }),
        ...(textOf(child?.name) === '' ? {} : { name: textOf(child.name) }),
        ...(textOf(child?.mode) === '' ? {} : { mode: textOf(child.mode) }),
      })
      queue.push({ sessionId: id, depth })
    }
  }
  return { members, truncated, scanned, catalogTotal, live }
}
