import { textOf } from './status-normalize.js'
import { workspaceKeyOf } from './workspace-root.js'
/**
 * subagent-detection.js — 早期版本 / 0.6.31 Ring2 ⑯
 *
 * 「⛔ 不得自行 spawn 子代理」的**检测面**：watchdog/里程碑扫总管（并扩展扫 running 执行者）会话的
 * `subagentCatalog`；存在子会话 ⇒ event `watchdog/alert`（kind `manager-spawned-subagent` /
 * `worker-spawned-subagent`）+ 该区 `state.watchdog.alerts` + 看板 attention。**只提示不自动删除/归档**；
 * 冷却沿用 ⑬ 的 20min（由 watchdog-runner 统一处理).
 *
 * 口径（设计稿 §8 /  收口）：
 *  - DSH 原生状态点语义 = **直接子会话 running**（`runningChildCount`，父会话 idle 时灭）；
 * 插件设计保持「执行者=用户会话直接子会话（parent=用户发起会话）」⇒ 正常链路不触发本检测；
 *  - 总管/执行者自行 spawn 的子会话（孙/曾孙）属于越权路径，本检测只**提示**，不自动处置。
 *
 * 约束：零 `@deepseek-ai/*` import；纯逻辑 + 注入 catalogReader；永不抛。
 *
 * 早期版本 C8：**假阳性白名单 + 跨区泄漏收窄**——
 *  - 白名单：插件自己派过的执行者会话（`worker-<ticketId>` + state.tickets 的 workerSessionId/attempts、
 *    `state.managers`/`chain.managers` 登记的总管会话）出现在总管 `subagentCatalog` 里**不是**越权 spawn；
 * 已归档会话同样排除（只提示不误报）。
 *  - 跨区：只对本工作区会话检测；`sessionWorkspaceOf` 可判定且 ≠ 本区 ⇒ 跳过（跨区不写本区 state/不注入）；
 * 无法判定 ⇒ 保留（标注 unknownWorkspace，不强判跨区）。
 */

/** 默认告警 kind（⑬ `state.watchdog.alerts` 共用）。 */
export const SPAWN_ALERT_KINDS = Object.freeze({
  MANAGER: 'manager-spawned-subagent',
  WORKER: 'worker-spawned-subagent',
})

/** 单轮最多产出的检测告警数（防刷屏；其余计数如实汇总）。 */
const SPAWN_ALERT_LIMIT = 20

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * 插件自派执行者会话 id 集合（白名单；C8）。
 * 来源：state.tickets 的 workerSessionId/executor.sessionId/attempts[].sessionId +
 *       state.managers[].sessionId + chains[].managerSessionId + chains[].managers[].sessionId。
 * @param {object} state
 * @returns {Set<string>}
 */
export function pluginManagedSessionIdsOf(state) {
  const ids = new Set()
  try {
    const tickets = isObject(state?.tickets) ? Object.values(state.tickets) : []
    for (const ticket of tickets) {
      if (!isObject(ticket)) continue
      for (const value of [ticket.workerSessionId, ticket.executor?.sessionId, ticket.managerSessionId]) {
        const id = textOf(value)
        if (id !== '') ids.add(id)
      }
      const attempts = Array.isArray(ticket.attempts) ? ticket.attempts : []
      for (const attempt of attempts) {
        const id = textOf(attempt?.sessionId)
        if (id !== '') ids.add(id)
      }
    }
    const managers = Array.isArray(state?.managers) ? state.managers : []
    for (const manager of managers) {
      const id = textOf(manager?.sessionId)
      if (id !== '') ids.add(id)
    }
    const chains = isObject(state?.chains) ? Object.values(state.chains) : []
    for (const chain of chains) {
      if (!isObject(chain)) continue
      const managerId = textOf(chain.managerSessionId)
      if (managerId !== '') ids.add(managerId)
      const rows = Array.isArray(chain.managers) ? chain.managers : []
      for (const row of rows) {
        const id = textOf(row?.sessionId)
        if (id !== '') ids.add(id)
      }
    }
  } catch { /* fail-soft */ }
  return ids
}

/** 插件执行者会话名模式（`worker-<ticketId>`；含 attempt 后缀 -aN）。 */
export function isPluginWorkerLabel(value) {
  const text = textOf(value)
  return /^worker-T-\d{8}-\d{3,}(?:-a\d+)?$/.test(text)
}

/** 建议动作文本（看板 attention / 告警行共用）。 */
function spawnSuggestAction(role) {
  return role === 'worker'
    ? '执行者会话出现子会话（越权 spawn）：确认是否为插件派活；否则停止/重派并核查其任务卡'
    : '总管会话出现子会话（越权 spawn）：派活应走插件工单；请该总管说明并在看板处置（只提示不自动归档）'
}

/** 组装一条 spawn 告警（纯函数）。 */
export function buildSpawnAlert(input = {}) {
  const i = isObject(input) ? input : {}
  const role = i.role === 'worker' ? 'worker' : 'manager'
  const sessionId = textOf(i.sessionId)
  const children = Array.isArray(i.children) ? i.children.filter(isObject) : []
  const names = children.map((child) => textOf(child.name) || textOf(child.id)).filter((name) => name !== '')
  const roleText = role === 'worker' ? '执行者' : '总管'
  const kinds = children.map((child) => textOf(child.mode)).filter((mode) => mode !== '')
  return {
    key: `${role === 'worker' ? SPAWN_ALERT_KINDS.WORKER : SPAWN_ALERT_KINDS.MANAGER}:${sessionId}`,
    kind: role === 'worker' ? SPAWN_ALERT_KINDS.WORKER : SPAWN_ALERT_KINDS.MANAGER,
    role,
    severity: 'warning',
    sessionId: sessionId || undefined,
    ticketId: textOf(i.ticketId) || null,
    chainId: textOf(i.chainId) || null,
    ageMs: 0,
    childCount: children.length,
    childNames: names.slice(0, 5),
    message: `${roleText}会话 ${sessionId || '?'}${textOf(i.name) !== '' ? `（${textOf(i.name)}）` : ''}存在 ${children.length} 个自行创建的${role === 'worker' ? '子' : '子'}会话${names.length > 0 ? `（${names.slice(0, 3).join('、')}${names.length > 3 ? '…' : ''}）` : ''}：违反「⛔ 不得自行 spawn 子代理，派活一律走插件工单/链环」${kinds.length > 0 ? `（mode=${[...new Set(kinds)].join('/')}）` : ''}。`,
    suggestAction: spawnSuggestAction(role),
    at: textOf(i.at) || new Date().toISOString(),
  }
}

/**
 * 扫描给定会话集合是否自建子会话（每会话调一次 catalogReader.read；并发受限顺序执行）。
 *
 * @param {object} input
 * @param {Array<{sessionId:string, role:'manager'|'worker', name?:string, ticketId?:string, chainId?:string}>} input.sessions
 * @param {(sessionId:string)=>Promise<{ok:boolean, children:object[], source?:string|null, reason?:string}>} input.catalogOf
 * @param {number} [input.limit]
 * @param {string} [input.at]
 * @param {Iterable<string>} [input.pluginSessionIds] 插件自派/账本登记会话白名单（C8；其子会话不算自建）
 * @param {Iterable<string>} [input.archivedSessionIds] 已归档会话（C8；排除）
 * @param {(label:string)=>boolean} [input.isPluginChildLabel] 执行者标签判定（缺省 isPluginWorkerLabel）
 * @returns {Promise<{alerts:object[], scanned:number, failed:number, skipped:number,
 *   whitelisted:number, archivedSkipped:number}>}
 */
export async function detectSpawnedSubagents(input = {}) {
  const i = isObject(input) ? input : {}
  const sessions = Array.isArray(i.sessions) ? i.sessions.filter(isObject).filter((row) => textOf(row.sessionId) !== '') : []
  const catalogOf = typeof i.catalogOf === 'function' ? i.catalogOf : undefined
  const limit = Number.isInteger(i.limit) && i.limit > 0 ? i.limit : SPAWN_ALERT_LIMIT
  const toSet = (value) => {
    const set = new Set()
    try {
      if (value === null || value === undefined) return set
      if (typeof value === 'string') { if (value !== '') set.add(value); return set }
      if (typeof value[Symbol.iterator] === 'function') for (const item of value) if (typeof item === 'string' && item !== '') set.add(item)
    } catch { /* fail-soft */ }
    return set
  }
  const pluginIds = toSet(i.pluginSessionIds)
  const archivedIds = toSet(i.archivedSessionIds)
  const isPluginLabel = typeof i.isPluginChildLabel === 'function' ? i.isPluginChildLabel : isPluginWorkerLabel
  const alerts = []
  let scanned = 0
  let failed = 0
  let skipped = 0
  let whitelisted = 0
  let archivedSkipped = 0
  if (catalogOf === undefined) return { alerts, scanned, failed, skipped: sessions.length, whitelisted, archivedSkipped }
  for (const session of sessions) {
    if (alerts.length >= limit) { skipped += 1; continue }
    let result
    try {
      result = await catalogOf(textOf(session.sessionId))
    } catch {
      failed += 1
      continue
    }
    scanned += 1
    if (!isObject(result) || result.ok !== true) { failed += 1; continue }
    const children = Array.isArray(result.children) ? result.children.filter(isObject) : []
    // external mode = 不产生本地子会话（无本地会话可越权管理），不计入。
    const localChildren = children.filter((child) => textOf(child.mode) !== 'external')
    if (localChildren.length === 0) continue
    // 早期版本 C8：白名单/已归档过滤（插件自派 worker-* 与已归档会话不是“自行 spawn”）。
    const suspicious = []
    for (const child of localChildren) {
      const id = textOf(child.id)
      const label = textOf(child.name) || textOf(child.label) || id
      if (id !== '' && archivedIds.has(id)) { archivedSkipped += 1; continue }
      if ((id !== '' && pluginIds.has(id)) || isPluginLabel(label) || isPluginLabel(id)) { whitelisted += 1; continue }
      suspicious.push(child)
    }
    if (suspicious.length === 0) continue
    alerts.push(buildSpawnAlert({
      role: session.role === 'worker' ? 'worker' : 'manager',
      sessionId: session.sessionId,
      name: session.name,
      ticketId: session.ticketId,
      chainId: session.chainId,
      children: suspicious,
      at: textOf(i.at) || undefined,
    }))
  }
  return { alerts, scanned, failed, skipped, whitelisted, archivedSkipped }
}

/** 把 string/iterable 归一成 Set（永不抛）。 */
function toIdSet(value) {
  const set = new Set()
  try {
    if (value === null || value === undefined) return set
    if (typeof value === 'string') { if (value !== '') set.add(value); return set }
    if (typeof value[Symbol.iterator] === 'function') for (const item of value) if (typeof item === 'string' && item !== '') set.add(item)
  } catch { /* fail-soft */ }
  return set
}

/**
 * 从 state 收集需要检测的会话集合（并做 C8 跨区/已归档过滤）：
 *  - 注册表 `state.managers[]`（角色=manager；name 取 name/managerName）；
 *  - 运行中执行者 `state.tickets`（status=running 且 workerSessionId 非空；角色=worker）。
 *
 * @param {object} state workspace state
 * @param {{workspace?:string, sessionWorkspaceOf?:(sessionId:string)=>string|undefined,
 *   archivedSessionIds?:Iterable<string>, workspaceKeyOf?:(value:string)=>string}} [options]
 *   C8：给 workspace + sessionWorkspaceOf ⇒ 可判定且 ≠ 本区的会话不扫（跨区不写本区 state/不注入）；
 *   archivedSessionIds ⇒ 已归档会话不扫。
 * @returns {Array<{sessionId:string, role:'manager'|'worker', name?:string, ticketId?:string, chainId?:string}>}
 */
export function spawnDetectionSessionsOf(state, options = {}) {
  return spawnDetectionSessionsPlan(state, options).sessions
}

/**
 * 同 `spawnDetectionSessionsOf`，但返回过滤统计（C8 证据：跨区/已归档跳过数）。
 * @returns {{sessions:Array<object>, crossRegionSkipped:Array<{sessionId:string,workspace:string}>,
 *   archivedSkipped:Array<string>, unknownWorkspace:Array<string>}}
 */
export function spawnDetectionSessionsPlan(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const workspace = textOf(opts.workspace)
  // 早期版本 R5-L：默认比较键收口到 host/workspace-root.js#workspaceKeyOf
  // （`opts.workspaceKeyOf` 注入覆盖仍优先；旧私有 `defaultWorkspaceKeyOf` 已删除）。
  const workspaceKeyOfFn = typeof opts.workspaceKeyOf === 'function' ? opts.workspaceKeyOf : workspaceKeyOf
  const workspaceKey = workspace === '' ? '' : workspaceKeyOfFn(workspace)
  const sessionWorkspaceOf = typeof opts.sessionWorkspaceOf === 'function' ? opts.sessionWorkspaceOf : undefined
  const archivedIds = toIdSet(opts.archivedSessionIds)
  const rows = []
  const crossRegionSkipped = []
  const archivedSkipped = []
  const unknownWorkspace = []
  const seen = new Set()
  const consider = (sessionId, row) => {
    if (sessionId === '' || seen.has(sessionId)) return false
    seen.add(sessionId)
    if (archivedIds.has(sessionId)) { archivedSkipped.push(sessionId); return false }
    if (workspaceKey !== '' && sessionWorkspaceOf !== undefined) {
      let actual = ''
      try { actual = textOf(sessionWorkspaceOf(sessionId)) } catch { actual = '' }
      if (actual === '') unknownWorkspace.push(sessionId)
      else if (workspaceKeyOfFn(actual) !== workspaceKey) { crossRegionSkipped.push({ sessionId, workspace: actual }); return false }
    }
    rows.push(row)
    return true
  }
  try {
    const managers = Array.isArray(state?.managers) ? state.managers : []
    for (const manager of managers) {
      const sessionId = textOf(manager?.sessionId)
      if (sessionId === '') continue
      consider(sessionId, { sessionId, role: 'manager', name: textOf(manager?.name ?? manager?.managerName) || undefined })
    }
  } catch { /* ignore */ }
  try {
    const tickets = isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
    for (const ticket of tickets) {
      if (textOf(ticket?.status) !== 'running') continue
      const workerSessionId = textOf(ticket?.workerSessionId ?? ticket?.executor?.sessionId)
      if (workerSessionId === '') continue
      consider(workerSessionId, {
        sessionId: workerSessionId,
        role: 'worker',
        ticketId: textOf(ticket?.id) || undefined,
        chainId: textOf(ticket?.chainId) || undefined,
      })
    }
  } catch { /* ignore */ }
  return { sessions: rows, crossRegionSkipped, archivedSkipped, unknownWorkspace }
}
