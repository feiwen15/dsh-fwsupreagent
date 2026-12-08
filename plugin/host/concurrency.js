/**
 * concurrency.js — 早期版本 A2 [E2/E6] 并发限流纯函数单一来源（每会话上限 + 平台物理天花板）。
 *
 * 口径（scope  E6 最终裁定，覆盖 E2 初版）：
 *  - **每会话上限**：lead 会话与总管会话都算——同一 `parentSessionId` 下同时下辖执行者
 *    ≤ `maxConcurrentPerLead`（默认 **8**，可经设置 API 调 **1–8**，写后下一次派发即生效）；
 *  - **插件不额外加全局并发上限**：全局物理天花板 = 平台「子智能体」`maxActiveSubagents`
 *    （值由宿主读并作为 `platformCapacity` 传入，**不是插件设置值**；读不到 ⇒ 不造上限，只保留每会话闸）；
 *  - **计数按 parentSessionId 分组**：分组键优先票 `flow.dispatchResolve.parentSessionId`（派发时持久化），
 * 回退 `originSessionId`；只算 `status==='running'` 的 worker 记录；工作区过滤沿用
 *    `workers.js#workerBelongsToWorkspace`（他区 worker 不占本区额度）；
 *  - 超限 ⇒ 调用方 defer（queuedReason 映射**既有** `concurrency-deferred`，本模块不写状态/事件/字段）。
 *
 * 消费方（单一来源，⛔ 不另造第二套计数/判定）：
 *  - `host/board.js`：看板快照 `scopes.readings.perSession/global`（「每会话已用/上限」读数）；
 *  - `index.js` 派发闸门 + drain（接线建议见 `早期证据目录`）。
 *
 * 零 `@deepseek-ai/*` import；纯函数；永不抛。**零 host 模块 import**（避免与 workers→decorate→…→runtime-config
 * 的模块环；工作区过滤口径内联为同语义纯函数，调用方也可注入 `belongsToWorkspace` 用现成实现）。
 */
// 早期版本 R5-L：工作区比较键收口到 leaf 模块 host/workspace-root.js
// （零 host 业务 import ⇒ 不引入模块环；与 workers.js#workspaceCompareKeyOf 同一实现）。
import { workspaceKeyOf } from './workspace-root.js'

/** 每会话并发上限默认值（用户口径：一个会话最多并发 8 个执行者）。 */
export const DEFAULT_MAX_CONCURRENT_PER_LEAD = 8
/** 每会话并发上限下限（设置 API 可调范围）。 */
export const MAX_CONCURRENT_PER_LEAD_MIN = 1
/** 每会话并发上限上限（设置 API 可调范围）。 */
export const MAX_CONCURRENT_PER_LEAD_MAX = 8
/** 每会话闸门触发的结构化原因（调用方映射既有 `queuedReason='concurrency-deferred'`）。 */
const GATE_REASON_PER_SESSION = 'per-session'
/** 平台容量闸门触发的结构化原因（值来自平台，非插件设置）。 */
const GATE_REASON_PLATFORM_CAPACITY = 'platform-capacity'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * 归一每会话并发上限：整数且在 1–8 ⇒ 原值；否则回落默认 8（fail-soft，永不抛）。
 * 设置 API 已按 schema 校验 1–8；这里兜住手改 settings.json 的非法值。
 * @param {unknown} value
 * @returns {number}
 */
export function normalizePerLeadLimit(value) {
  return Number.isInteger(value) && value >= MAX_CONCURRENT_PER_LEAD_MIN && value <= MAX_CONCURRENT_PER_LEAD_MAX
    ? value
    : DEFAULT_MAX_CONCURRENT_PER_LEAD
}

/**
 * 票的父会话（per-session 计数分组键）：`flow.dispatchResolve.parentSessionId` 优先，
 * 回退 `originSessionId`；都没有 ⇒ 空串（调用方计入 unknownParent，⛔ 不猜）。
 * @param {object} ticket
 * @returns {{sessionId:string, source:'dispatchResolve'|'origin'|''}}
 */
export function parentSessionIdOfTicket(ticket) {
  const flow = isObject(ticket) && isObject(ticket.flow) ? ticket.flow : undefined
  const persisted = isObject(flow) && isObject(flow.dispatchResolve) ? textOf(flow.dispatchResolve.parentSessionId).trim() : ''
  if (persisted !== '') return { sessionId: persisted, source: 'dispatchResolve' }
  const origin = isObject(ticket) ? textOf(ticket.originSessionId).trim() : ''
  if (origin !== '') return { sessionId: origin, source: 'origin' }
  return { sessionId: '', source: '' }
}

/**
 * 工作区路径比较键：`path.resolve` + Windows 大小写不敏感 + 去尾部分隔符；非法 ⇒ ''（永不抛）。
 * 早期版本 R5-L：实现收口到 `host/workspace-root.js#workspaceKeyOf`
 * （workspace-root 是 leaf 模块 ⇒ 不引入模块环；旧名保留为本地别名）。
 * @param {unknown} value
 * @returns {string}
 */
const workspaceCompareKeyOf = workspaceKeyOf

/**
 * 一条 worker 记录是否属于指定工作区（口径同 `workers.js#workerBelongsToWorkspace`）：
 * 记录 `workspaceDir` 可判定 ⇒ 归一比较；否则按 `fallbackWorkspaceDir`（票 workspaceRoot 兜底）；
 * 仍无法判定 ⇒ false（不计入，宁可少算一格也不让他区 worker 卡本区）。
 * @param {object} record
 * @param {string} workspace
 * @param {{fallbackWorkspaceDir?:string}} [options]
 * @returns {boolean}
 */
function recordBelongsToWorkspace(record, workspace, options = {}) {
  const workspaceKey = workspaceCompareKeyOf(workspace)
  if (workspaceKey === '') return false
  const recordKey = workspaceCompareKeyOf(record?.workspaceDir)
  if (recordKey !== '') return recordKey === workspaceKey
  const fallbackKey = workspaceCompareKeyOf(options?.fallbackWorkspaceDir)
  return fallbackKey !== '' && fallbackKey === workspaceKey
}

/**
 * 按 parentSessionId 分组统计 running worker（E6-2「单一来源」纯函数）。
 *
 * @param {object[]} records `workers.listWorkers()` 公开记录（可跨工作区）
 * @param {object} [options]
 * @param {object} [options.tickets] 票账本 map（`state.tickets`；分组键来源）
 * @param {(record:object)=>{sessionId:string,source:string}} [options.parentOf] 自定义分组键解析（缺省=票解析）
 * @param {number|string} [options.maxConcurrentPerLead] 每会话上限（缺省/非法 ⇒ 8）
 * @param {string} [options.workspace] 工作区（传了才过滤；缺省用同语义内联实现）
 * @param {(ticketId:string)=>string|undefined} [options.workspaceOfTicket] 记录缺 workspaceDir 时按票兜底
 * @param {(record:object, workspace:string, extra:{fallbackWorkspaceDir?:string})=>boolean} [options.belongsToWorkspace]
 * 可注入现成的 `workers.js#workerBelongsToWorkspace`（口径同一份；缺省用内联同语义实现）
 * @returns {{sessions:Array<{sessionId:string,running:number,limit:number,source:string}>,
 *   runningBySession:Record<string,number>, totalRunning:number, unknownParent:number, limit:number}}
 */
export function countRunningWorkersByParent(records, options = {}) {
  const opts = isObject(options) ? options : {}
  const tickets = isObject(opts.tickets) ? opts.tickets : {}
  const limit = normalizePerLeadLimit(opts.maxConcurrentPerLead)
  const workspace = textOf(opts.workspace).trim()
  const workspaceOfTicket = typeof opts.workspaceOfTicket === 'function' ? opts.workspaceOfTicket : undefined
  const parentOf = typeof opts.parentOf === 'function' ? opts.parentOf : undefined
  const belongsToWorkspace = typeof opts.belongsToWorkspace === 'function' ? opts.belongsToWorkspace : recordBelongsToWorkspace
  const rows = Array.isArray(records) ? records : []
  const runningBySession = {}
  const sourceBySession = {}
  let totalRunning = 0
  let unknownParent = 0
  for (const record of rows) {
    if (!isObject(record) || record.status !== 'running') continue
    if (workspace !== '') {
      const fallbackWorkspaceDir = workspaceOfTicket !== undefined && typeof record.ticketId === 'string'
        ? workspaceOfTicket(record.ticketId)
        : undefined
      if (!belongsToWorkspace(record, workspace, { fallbackWorkspaceDir })) continue
    }
    totalRunning += 1
    let parent
    try {
      parent = parentOf !== undefined
        ? parentOf(record, tickets)
        : parentSessionIdOfTicket(isObject(tickets[record.ticketId]) ? tickets[record.ticketId] : undefined)
    } catch {
      parent = undefined
    }
    const sessionId = isObject(parent) ? textOf(parent.sessionId).trim() : ''
    if (sessionId === '') {
      unknownParent += 1
      continue
    }
    runningBySession[sessionId] = (runningBySession[sessionId] ?? 0) + 1
    if (sourceBySession[sessionId] === undefined) sourceBySession[sessionId] = textOf(parent.source)
  }
  const sessions = Object.keys(runningBySession)
    .sort((left, right) => left.localeCompare(right))
    .map((sessionId) => ({ sessionId, running: runningBySession[sessionId], limit, source: sourceBySession[sessionId] ?? '' }))
  return { sessions, runningBySession, totalRunning, unknownParent, limit }
}

/**
 * 派发闸门判定（E6-3）：每会话闸门（插件唯一额外闸） + 平台容量闸门（物理天花板，值来自平台）。
 *
 * 口径：插件**不额外加全局并发上限**——`platformCapacity` 由宿主从
 * `board.js#readPlatformSubagentCapacity(ctx)` 读取后传入；读不到（undefined/非正整数）⇒ 不做全局闸。
 *
 * @param {object} [input]
 * @param {Record<string,number>} [input.runningBySession] 分组计数结果（`countRunningWorkersByParent().runningBySession`）
 * @param {string} [input.sessionId] 本次派发归属会话（parentSessionId）
 * @param {number|string} [input.maxConcurrentPerLead] 每会话上限
 * @param {number} [input.totalRunning] 工作区总 running（平台闸门用）
 * @param {number} [input.platformCapacity] 平台 `maxActiveSubagents`（读不到 ⇒ 不做全局闸）
 * @returns {{defer:boolean, reason:'per-session'|'platform-capacity'|null, used:number, limit:number,
 *   totalRunning:number, platformCapacity:number|null, sessionId:string}}
 */
export function evaluateDispatchGate(input = {}) {
  const source = isObject(input) ? input : {}
  const sessionId = textOf(source.sessionId).trim()
  const limit = normalizePerLeadLimit(source.maxConcurrentPerLead)
  const runningBySession = isObject(source.runningBySession) ? source.runningBySession : {}
  const usedRaw = sessionId !== '' && Number.isInteger(runningBySession[sessionId]) ? runningBySession[sessionId] : 0
  const used = usedRaw >= 0 ? usedRaw : 0
  const totalRunning = Number.isInteger(source.totalRunning) && source.totalRunning >= 0 ? source.totalRunning : 0
  const platformCapacity = Number.isInteger(source.platformCapacity) && source.platformCapacity > 0 ? source.platformCapacity : null
  const sessionFull = sessionId !== '' && used >= limit
  const platformFull = platformCapacity !== null && totalRunning >= platformCapacity
  const defer = sessionFull || platformFull
  const reason = sessionFull ? GATE_REASON_PER_SESSION : (platformFull ? GATE_REASON_PLATFORM_CAPACITY : null)
  return { defer, reason, used, limit, totalRunning, platformCapacity, sessionId }
}

/**
 * 看板/工具只读读数（E6-4「每会话已用/上限」+ 全局 total/平台容量）。
 *
 * 缺失一律如实置 null（⛔ 不伪造 0 让面板显示「0/8」）：无 sessionId ⇒ `sessionId/running=null`；
 * 平台容量读不到 ⇒ `platformCapacity=null`。
 *
 * @param {object} [input]
 * @param {object[]} [input.workers] worker 公开记录
 * @param {object} [input.tickets] 票账本 map
 * @param {string} [input.sessionId] 绑定会话（看板/工具请求的会话）
 * @param {number|string} [input.maxConcurrentPerLead] 每会话上限
 * @param {number} [input.platformCapacity] 平台容量（读不到 ⇒ null）
 * @param {string} [input.workspace] 工作区（传了才过滤）
 * @param {(ticketId:string)=>string|undefined} [input.workspaceOfTicket]
 * @returns {{sessionId:string|null, running:number|null, limit:number, totalRunning:number,
 *   platformCapacity:number|null, unknownParent:number}}
 */
export function sessionConcurrencyReading(input = {}) {
  const source = isObject(input) ? input : {}
  const counted = countRunningWorkersByParent(source.workers, {
    tickets: source.tickets,
    parentOf: source.parentOf,
    maxConcurrentPerLead: source.maxConcurrentPerLead,
    workspace: source.workspace,
    workspaceOfTicket: source.workspaceOfTicket,
  })
  const sessionId = textOf(source.sessionId).trim()
  const hasSession = sessionId !== ''
  const platformCapacity = Number.isInteger(source.platformCapacity) && source.platformCapacity > 0 ? source.platformCapacity : null
  return {
    sessionId: hasSession ? sessionId : null,
    running: hasSession ? (counted.runningBySession[sessionId] ?? 0) : null,
    limit: counted.limit,
    totalRunning: counted.totalRunning,
    platformCapacity,
    unknownParent: counted.unknownParent,
  }
}
