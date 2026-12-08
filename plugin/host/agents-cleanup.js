/**
 * agents-cleanup.js — 早期版本 / 0.6.23：不用的子智能体归档/退役。
 *
 * 背景：DSH 0.2.2 **无删除/移除 agent 成员 API**（roster 不可变）；官方"退役"= 归档会话
 * （`ctx.get('workspaceRegistry').archiveSession(sessionId,{stopActivity:true})`）。
 * 本模块只做**候选枚举 + 归档**（⛔ 不删除任何会话/日志/文件），默认 dryRun=true 不写。
 *
 * 候选（以插件记录为准，避免误伤）：
 *  ① state.tickets 的 `workerSessionId` / `attempts[].sessionId`
 *  ② `.superagent/archive/<date>/tickets-archive.json|chains-archive.json` 里的同类字段（已归档 ⇒ 幂等跳过）
 * 排除：活跃工单（running/queued/needs_you/blocked_memory）的 worker、running/paused 链的当前 worker、
 *       `state.managers` 的 session、所有 `originSessionId`（含 lead/用户会话；A4b 起链侧保护 ownerSessionId）、已归档。
 *
 * **归档分源（G，2026-12-02；本模块新增判据）**：
 *  - **插件归档**（主判定 `archived`）= `state.archivedSessionIds`（插件自己的归档记账）∪ `.superagent/archive/**`
 *    seeds（`readArchivedWorkerSeeds`）⇒ `source:'state'`；
 *  - **DSH 宿主归档**（`workspaceRegistry.archivedSessionIds`，经 deps 注入）⇒ 只标 `registryArchived:true`
 *    （`source:'registry'`），**不再等价于 archived**——修「宿主归档被当成插件退役 ⇒ 任务没完成就报已归档」误报
 *    （实测 manager-20261202-127 / C-126 第 1 环）。两源同时命中 ⇒ 只写 `'state'`（state 优先）。
 *  - ⛔ 零新增事件 kind（沿用 `agent/cleanup`）/ ⛔ 零新增 state 顶层键（回执字段与事件内字段承载）；⛔ 不改
 *    workspace-registry.js 读表行为（只改本模块消费侧判定）。
 *  `includeOrphans=true` 时额外**列出** DSH 子代理树里非 worker-/非 manager 的成员，但**默认只报告不归档**
 *  （无法可靠判断归属，列名称供用户确认）。
 *
 * 零 `@deepseek-ai/*` import；所有 IO 经 deps 注入；永不抛。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
// 早期版本 / 0.6.41 环5 R5-A：L1 事件表内容寻址存储（IO/JSON 落 storage.js，D1=A）。
import {
  registryTableHashOf,
  registryTableStoreRefOf,
  storeRegistryTable,
} from './storage.js'
// 早期版本 / 0.6.35 Ring2 E：历史 interrupted 票豁免
// （supersededBy 标记 / 无活跃链+updatedAt 超龄）——判据单一口径在 ticket-identity.js。
import { effectiveChainOwnerOf } from './chain-authority.js'
import { historicalTicketVerdict } from './ticket-identity.js'
// 早期版本 / 0.6.37 环2：统一六态口径（活跃/终态判定走 status-normalize）。
import { textOf, fromChainStatus, fromTicketStatus, isTerminalEquivalentTicket, isTerminalStatus } from './status-normalize.js'
import { SUPERAGENT_DIR, workspaceKeyOf } from './workspace-root.js'
// 早期版本 R7-B2 / M-03：时间解析单源（原本地 toMsOf 副本删除）。
import { toMs } from './time.js'

/** 事件类型（`.superagent/events.jsonl` append）。 */
export const AGENT_CLEANUP_EVENT = 'agent/cleanup'
/**
 * 早期版本 R4：非终态链 `chain.managers[]` 环总管的 stale 保护 skipReason。
 * 真机事故（早期，误归档 4 个环总管）：stale 判据只看
 * `chain.managerSessionId`/活跃票，**没看 per-ticket 的 `chain.managers[].sessionId`** ⇒ 运行中链的环总管被
 * 当 stale 归档。R4 完整修复=非终态链（非 done/stopped）的 `chain.managers[]` 全部排除（本常量=审计可见的
 * 稳定 skipReason）；R3 已交付的调用方注入保护层（`protectedSessionIds` ⇒ `protected-chain-manager`）保留。
 */
export const CHAIN_RING_MANAGER_PROTECTED_SKIP_REASON = 'active-chain-ring-manager'
/**
 * G 分源：旧总管只被 **DSH 宿主归档表**命中（插件 `state.archivedSessionIds`/archiveSeeds 未命中）时的
 * skipReason。与 `already-archived`（插件归档）严格区分：registry 归档 ≠ 插件已退役（⛔ 不再等价）。
 */
export const REGISTRY_ARCHIVED_SKIP_REASON = 'registry-archived'
/** 归档目录（相对 workspace）与文件名。 */
const ARCHIVE_DIR = join(SUPERAGENT_DIR, 'archive')
const ARCHIVE_FILES = Object.freeze(['tickets-archive.json', 'chains-archive.json'])
/** 视为"活跃"的工单状态（这些工单的 worker 不参与退役）。 */
export const ACTIVE_TICKET_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])
/** 视为"活跃"的链状态（当前环 worker 不参与退役）。 */
export const ACTIVE_CHAIN_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])
/** 归档限制说明（写进工具回执，避免误解）。 */
export const AGENT_CLEANUP_LIMITS_NOTE = '归档=退役（不唤醒/工作区隐藏/历史保留）；DSH 0.2.2 无删除成员 API，agent 树列表可能仍显示 inactive 历史成员（这是预期）。'
/**
 * 早期版本 / 0.6.31 Ring1：
 * 旧总管（stale manager）候选原因标记——**只在 per-chain 轮换模式下自动归档**（reuse 绝不自动）。
 */
const STALE_MANAGER_REASON = 'stale-manager'

/**
 * 早期版本 / 0.6.32 C2：
 * stale-manager 归档的**宽限窗口**（默认 10 分钟）——刚注册/刚使用（assignment upsert）/
 * 刚有会话活动的总管不参与归档，避免「刚建 16s 被归档」这类误伤。
 */
export const STALE_MANAGER_GRACE_MS = 10 * 60_000

/**
 * 早期版本 C3：引用总管已归档的 watchdog/看板告警 kind（独立 critical，不再只表现 blocked）。
 */
export const ARCHIVED_MANAGER_ALERT_KIND = 'manager-archived'
/** 单轮最多产出的「总管已归档」告警数（防刷屏）。 */
export const ARCHIVED_MANAGER_ALERT_LIMIT = 20
/**
 * 早期版本 / 0.6.39 Ring2 B2：
 * **终态票引用已归档总管**在「告警生成期」降级为**单条 info 聚合摘要**（不再逐条 critical）。
 *
 * 背景（早期版本真机 10:03:21Z）：装后首扫对 12 张 **已终态** 历史票引用已归档总管产出 12 条
 * `manager-archived` critical（3 条注入 lead + 9 条 `inject-queue-limit`；账本/attention 常驻）；
 * 旧口径只在**事后** lead 手工打 `supersededBy` 才豁免（`historicalTicketVerdict`）⇒ 生成期噪音。
 *
 * 本批收窄（不依赖注册表 `archivedAt` 非空，也不改 detection 命中面）：
 *  - **终态/终态近似且非活跃**的票（逻辑状态 done/stopped；含近期 interrupted 走既有历史判据）⇒
 * 收集为同轮样本，**只产 1 条 `severity:'info'` + `advisory:true` 摘要**（计数 + 样本 key）；
 *  - **活跃票/活跃链**引用归档总管 ⇒ 仍逐条 `critical`（真误归档负例，不动）；
 *  - 聚合口径与 `ARCHIVED_MANAGER_ALERT_LIMIT=20` 的关系：20 仅约束**逐条 critical**（活跃真误归档）；
 * 聚合摘要是 **1 条**额外行（不占 limit）；注入侧同轮上限 3 条 + 20min 冷却（watchdog-runner）
 * 不变，摘要因 `advisory` 只首次注入一次（见 mergeWatchdogAlerts）⇒ 12 条噪音 → 1 条 info（且只投 1 次）。
 */
export const ARCHIVED_MANAGER_TERMINAL_SUMMARY_KEY = `${ARCHIVED_MANAGER_ALERT_KIND}:summary:terminal`
/** 聚合摘要里最多列出的样本 key 数（消息有界；总数见 `count`）。 */
export const ARCHIVED_MANAGER_TERMINAL_SUMMARY_SAMPLES = 5
/** per-workspace 注册表清洗（跨区污染行）事件 kind（审计可查；只增不删）。 */
export const MANAGER_REGISTRY_CLEANED_EVENT = 'manager/registry-cleaned'

/**
 * 早期版本 / 0.6.33 Ring2 ⑤：**注册表全行盘点/清洗**判定值（纯函数产出；
 * 事件/工具结果同源，稳定字符串供看板/测试断言）。
 *
 * 背景：早期版本 C1 的 pollutionRows 只覆盖 `plan.staleManagers`（未归档候选），**已归档会话行被
 * `already-archived` 跳过** ⇒ 真机 state.managers 残留跨区已归档行（e9853c09/d22ce003）。
 * 本路径枚举 `state.managers` 全行（含已归档）再分类：
 *  - `cross-workspace`：真实归属≠本区 ⇒ removeManagerRow 清洗（含已归档）；
 *  - `kept:local-registry-row`：本区行**保留**（registry 行=审计，per 早期版本轮换口径；含本区已归档旧总管）；
 *  - `unknown`：归属无法判定 ⇒ 保守跳过（不猜）。
 */
export const REGISTRY_ROW_REASONS = Object.freeze({
  crossWorkspace: 'cross-workspace',
  localKept: 'kept:local-registry-row',
  unknown: 'unknown',
})

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.41 环5 R5-A
// 事件层 L1 去重：`agent/cleanup` / `agent/cleanup-milestone` 不再把同一张 registry 表
// 在一条事件里三写（`registryRows` + `registryKept` + `staleManagersSkipped`，现场 1.63MB/76%）。
//  ① 事件只写 `registryHash` + 计数（rows/kept/cross/unknown）+ 内容存储指针；
//  ② 全表按 hash **内容寻址磁盘存一份**（`.superagent/registry-cache/<hash>.json`；内容不可变、
// 只增不改/不删）⇒ 全部历史表 hash 永久可回溯；**LRU 20 仅作进程内读缓存**（不淘汰磁盘）；
//  ③ `registryKept` / `registryCrossRows` / `registryUnknownSkipped` 由 `registryRows` 按 `reason`
// 派生（现场 104/104 条逐字节可派生，证据见 `早期证据目录`）⇒ 表内容只存 rows 一份；
//  ④ `staleManagersSkipped` 事件内只留计数 + 前 N 样本（全表同样入内容存储，回溯不受样本上限影响）；
//  ⑤ 读时归一 `normalizeRegistryAuditEvent`（旧格式原样返回；新格式 hash→全表还原；缺表如实 resolved:false）；
//  ⑥ 写路径回退开关 `REGISTRY_EVENT_COMPACT_ENABLED`（false ⇒ 旧三写格式；版本级回退，⛔ 不新增 settings 键）。
// ---------------------------------------------------------------------------

/** L1 事件压缩回退开关（false=旧「三写全表」格式；按版本回退，⛔ 不动 settings/公告）。 */
export const REGISTRY_EVENT_COMPACT_ENABLED = true
/** `staleManagersSkipped` 事件内保留样本上限（其余只计数；全表进内容存储，回溯不受限）。 */
export const STALE_MANAGERS_SKIPPED_SAMPLE_LIMIT = 5

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 纯函数：把 cleanup 事件 payload 压成「hash + 计数 + 表指针 + stale 样本」（不落盘）。
 * 入参无 `registryRows` ⇒ 原样返回（旧格式/无表事件零行为变化）。
 * @param {object} payload
 * @returns {object} 新 payload（不改入参）
 */
export function compactRegistryAuditPayload(payload) {
  const source = isObject(payload) ? { ...payload } : {}
  const rows = Array.isArray(source.registryRows) ? source.registryRows : null
  if (rows === null) return source
  const keepByReason = (reason) => rows.filter((row) => isObject(row) && textOf(row.reason) === reason)
  const kept = keepByReason(REGISTRY_ROW_REASONS.localKept)
  const cross = keepByReason(REGISTRY_ROW_REASONS.crossWorkspace)
  const unknown = keepByReason(REGISTRY_ROW_REASONS.unknown)
  const staleRows = Array.isArray(source.staleManagersSkipped) ? source.staleManagersSkipped : []
  // 三写 → 一份（rows）+ 计数；派生字段（kept/cross/unknown）由 rows 按 reason 还原，不再入事件。
  delete source.registryRows
  delete source.registryKept
  delete source.registryCrossRows
  delete source.registryUnknownSkipped
  delete source.staleManagersSkipped
  const hash = registryTableHashOf(rows)
  source.registryHash = hash
  source.registryCounts = { rows: rows.length, kept: kept.length, cross: cross.length, unknown: unknown.length }
  source.registryTableRef = registryTableStoreRefOf(hash)
  if (staleRows.length > 0) {
    const staleHash = registryTableHashOf(staleRows)
    source.staleManagersSkippedCount = staleRows.length
    source.staleManagersSkippedHash = staleHash
    source.staleManagersSkippedRef = registryTableStoreRefOf(staleHash)
    source.staleManagersSkipped = staleRows.slice(0, STALE_MANAGERS_SKIPPED_SAMPLE_LIMIT)
  }
  return source
}

/**
 * 生产写路径：先把表内容持久化到内容存储（rows + stale 表各一份），成功后才压缩事件 payload。
 * 存储失败 ⇒ 返回原全表 payload（**不丢证据**，旧格式兜底）。
 * @param {string} workspace
 * @param {object} payload
 * @param {{enabled?:boolean}} [options] enabled=false ⇒ 旧格式（回退开关的显式覆盖，供单测/回退验证）
 * @returns {Promise<{payload:object, compacted:boolean, stored?:string[], code?:string}>}
 */
export async function compactRegistryAuditForEvent(workspace, payload, options = {}) {
  const source = isObject(payload) ? payload : {}
  const enabled = isObject(options) && options.enabled !== undefined ? options.enabled === true : REGISTRY_EVENT_COMPACT_ENABLED
  if (enabled !== true || !Array.isArray(source.registryRows)) {
    return { payload: source, compacted: false }
  }
  const persisted = []
  const rowsStored = await storeRegistryTable(workspace, source.registryRows)
  if (rowsStored.ok !== true) return { payload: source, compacted: false, code: rowsStored.code ?? 'store-failed' }
  persisted.push(rowsStored.hash)
  const staleRows = Array.isArray(source.staleManagersSkipped) ? source.staleManagersSkipped : []
  if (staleRows.length > 0) {
    const staleStored = await storeRegistryTable(workspace, staleRows)
    if (staleStored.ok !== true) return { payload: source, compacted: false, code: staleStored.code ?? 'store-failed' }
    persisted.push(staleStored.hash)
  }
  return { payload: compactRegistryAuditPayload(source), compacted: true, stored: persisted }
}

/**
 * 读时归一（旧 events 兼容，不破坏历史）：
 *  - 旧格式（事件里带 `registryRows` 数组）⇒ 原样返回全表 + `legacy:true`；
 *  - 新格式（`registryHash` + 计数）⇒ 用 `resolveTable(hash)` 还原全表；派生字段按 reason 重建；
 *  - 缺表/未提供 resolver ⇒ 返回计数 + `resolved:false`（⛔ 不伪造全表）。
 * @param {object} event 事件行
 * @param {{resolveTable?: (hash:string)=>object[]|null|undefined}} [options]
 * @returns {{legacy:boolean, resolved:boolean, registryHash:string|null, registryRows:object[],
 *   registryKept:object[], registryCrossRows:object[], registryUnknownSkipped:object[],
 *   staleManagersSkipped:object[], staleManagersSkippedCount:number, staleManagersComplete:boolean,
 *   counts:object|null}}
 */
export function normalizeRegistryAuditEvent(event, options = {}) {
  const source = isObject(event) ? event : {}
  const opts = isObject(options) ? options : {}
  const resolve = (hash) => {
    const key = textOf(hash)
    if (key === '' || typeof opts.resolveTable !== 'function') return null
    try {
      const rows = opts.resolveTable(key)
      return Array.isArray(rows) ? rows : null
    } catch {
      return null
    }
  }
  const filterReason = (rows, reason) => rows.filter((row) => isObject(row) && textOf(row.reason) === reason)
  const view = {
    legacy: false,
    resolved: false,
    registryHash: null,
    registryRows: [],
    registryKept: [],
    registryCrossRows: [],
    registryUnknownSkipped: [],
    staleManagersSkipped: [],
    staleManagersSkippedCount: 0,
    staleManagersComplete: true,
    counts: null,
  }
  const inlineRows = Array.isArray(source.registryRows) ? source.registryRows : null
  if (inlineRows !== null) {
    view.legacy = true
    view.resolved = true
    view.registryHash = registryTableHashOf(inlineRows)
    view.registryRows = inlineRows
    view.registryKept = Array.isArray(source.registryKept) ? source.registryKept : filterReason(inlineRows, REGISTRY_ROW_REASONS.localKept)
    view.registryCrossRows = Array.isArray(source.registryCrossRows) ? source.registryCrossRows : filterReason(inlineRows, REGISTRY_ROW_REASONS.crossWorkspace)
    view.registryUnknownSkipped = Array.isArray(source.registryUnknownSkipped) ? source.registryUnknownSkipped : filterReason(inlineRows, REGISTRY_ROW_REASONS.unknown)
    view.staleManagersSkipped = Array.isArray(source.staleManagersSkipped) ? source.staleManagersSkipped : []
    view.staleManagersSkippedCount = view.staleManagersSkipped.length
    view.counts = { rows: inlineRows.length, kept: view.registryKept.length, cross: view.registryCrossRows.length, unknown: view.registryUnknownSkipped.length }
    return view
  }
  const hash = textOf(source.registryHash)
  if (hash === '') {
    // 更老格式（registry 字段上线前）：无 hash、只有 staleManagersSkipped 数组 ⇒ 原样透传（不破坏历史）。
    const legacySamples = Array.isArray(source.staleManagersSkipped) ? source.staleManagersSkipped : []
    if (legacySamples.length > 0) {
      view.legacy = true
      view.resolved = true
      view.staleManagersSkipped = legacySamples
      view.staleManagersSkippedCount = legacySamples.length
    }
    return view
  }
  view.registryHash = hash
  view.counts = isObject(source.registryCounts) ? { ...source.registryCounts } : null
  const fullRows = resolve(hash)
  if (fullRows !== null) {
    view.resolved = true
    view.registryRows = fullRows
    view.registryKept = filterReason(fullRows, REGISTRY_ROW_REASONS.localKept)
    view.registryCrossRows = filterReason(fullRows, REGISTRY_ROW_REASONS.crossWorkspace)
    view.registryUnknownSkipped = filterReason(fullRows, REGISTRY_ROW_REASONS.unknown)
  }
  const samples = Array.isArray(source.staleManagersSkipped) ? source.staleManagersSkipped : []
  const staleFull = resolve(textOf(source.staleManagersSkippedHash))
  view.staleManagersSkipped = staleFull !== null ? staleFull : samples
  view.staleManagersSkippedCount = Number.isInteger(source.staleManagersSkippedCount) && source.staleManagersSkippedCount >= 0
    ? source.staleManagersSkippedCount
    : samples.length
  view.staleManagersComplete = staleFull !== null || view.staleManagersSkippedCount === samples.length
  return view
}
// 早期版本 R5-L：路径归一实现收口到 host/workspace-root.js#workspaceKeyOf
// （旧私有副本 `workspaceKeyOfPath` 已删除；比较口径 = resolve + 分隔符统一 + Windows 小写）。



/** 会话最近活动时间（options 支持函数 / Map / 普通对象；读不到 ⇒ undefined）。 */
function activityMsResolver(options) {
  const source = options?.activityMsOf
  if (typeof source === 'function') {
    return (sessionId) => {
      try {
        const value = source(sessionId)
        return toMs(value)
      } catch {
        return undefined
      }
    }
  }
  if (source !== null && typeof source === 'object') {
    return (sessionId) => toMs(source instanceof Map ? source.get(sessionId) : source[sessionId])
  }
  return () => undefined
}

/** 从工单对象收集 worker session id（workerSessionId + attempts[].sessionId + 兼容字段）。 */
function workerIdsOfTicket(ticket) {
  const ids = []
  if (!isObject(ticket)) return ids
  for (const key of ['workerSessionId', 'currentWorkerSessionId', 'sessionId', 'childId']) {
    const value = textOf(ticket[key])
    if (value !== '') ids.push(value)
  }
  if (Array.isArray(ticket.attempts)) {
    for (const attempt of ticket.attempts) {
      if (!isObject(attempt)) continue
      const value = textOf(attempt.sessionId)
      if (value !== '') ids.push(value)
    }
  }
  return ids
}

/** state 中插件记录到的全部 worker session id（去重）。 */
export function workerSessionIdsFromState(state) {
  const out = new Set()
  for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
    for (const id of workerIdsOfTicket(ticket)) out.add(id)
  }
  return out
}

/** state.managers 里登记的总管 session id（不参与退役）。 */
export function managerSessionIdsFromState(state) {
  const out = new Set()
  // 真实账本 `state.managers` 为**数组**（107 行）；旧/fixture 兼容对象字典。
  // 早期版本 R4 [Q2-②]：数组形状此前被 isObject 排除 ⇒ 看板在册/待命漏计总管（52 个已 trash 会话
  // 「堆在待命」口径修复的前置）；两种形状统一归一。
  const managers = Array.isArray(state?.managers)
    ? state.managers
    : (isObject(state?.managers) ? Object.values(state.managers) : [])
  for (const row of managers) {
    if (!isObject(row)) continue
    for (const key of ['sessionId', 'managerSessionId']) {
      const value = textOf(row[key])
      if (value !== '') out.add(value)
    }
  }
  // 兼容旧式：chains/tickets 上的 managerSessionId
  for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
    const value = textOf(chain?.managerSessionId)
    if (value !== '') out.add(value)
  }
  for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
    const value = textOf(ticket?.managerSessionId)
    if (value !== '') out.add(value)
  }
  return out
}

/** 所有 originSessionId（lead/用户会话；绝不归档）。 */
export function originSessionIdsFromState(state) {
  const out = new Set()
  const add = (value) => {
    const id = textOf(value)
    if (id !== '') out.add(id)
  }
  for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
    add(ticket?.originSessionId)
  }
  for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
    // A4b：链的“当前控制者”是 ownerSessionId（origin 只记录发起者，不应被永久保护/视为活跃引用）。
    add(effectiveChainOwnerOf(chain, state))
    add(chain?.managerParentSessionId)
  }
  return out
}

/**
 * 交接修复 A7：**仍被引用中的 origin** 集合。
 *
 * 背景：旧口径把所有 `originSessionId`（票/链 origin + `managerParentSessionId`）一律当「lead/用户会话，绝不归档」，
 * 导致**终态链**（done/stopped）的排链总管（`chain.originSessionId`，且票 origin 也指向它）被永久挡住、不可退役
 * （实测  done，排链总管=`dcb365f9…` 仍 `origin-session`）。A7 收窄为：
 *  - 仅当 origin 指向的会话**非注册总管**（lead/用户会话；`!registryIds.has`）或**仍被引用中**才保护；
 *  - 「引用中」＝**非终态链**的 `originSessionId`/`managerParentSessionId`；票的 `originSessionId`/
 *    `managerSessionId` 仅当**票自身非终态**或**票仍挂在本账本可解析的非终态链下**（票终态且链终态/
 * 链缺失/链查不到 ⇒ 不构成活跃引用：票与链均不可复活）。实测排链总管的最后引用常是「已 done、
 *    `chainId=null` 的排链票」（的 `早期编号`：done、manager 侧＝排链总管、chainId=null），
 * 若按「链未知 ⇒ 保守计入」会把 A7 目标（授权文档：链终态后排链总管可清）永久挡住。
 * 票状态未知 ⇒ `fromTicketStatus` 归一 needs_you ⇒ 保守保护。
 *  - skipReason 沿用既有 `origin-session`（⛔ 新增 code，Q4）。
 *
 * 纯函数、零 IO、永不抛（坏行忽略）。
 * @param {object} state state 文档
 * @returns {Set<string>}
 */
function activeOriginIdsFromState(state) {
  const out = new Set()
  const add = (value) => {
    const id = textOf(value)
    if (id !== '') out.add(id)
  }
  try {
    const chains = isObject(state?.chains) ? state.chains : {}
    for (const chain of Object.values(chains)) {
      if (!isObject(chain)) continue
      if (isTerminalStatus(fromChainStatus(chain))) continue
      // A4b：非终态链的“活跃引用”只认 ownerSessionId（origin 只是发起者历史）。
      add(effectiveChainOwnerOf(chain, state))
      add(chain.managerParentSessionId)
    }
    for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
      if (!isObject(ticket)) continue
      const chainId = textOf(ticket.chainId)
      const ownerChain = chainId !== '' && isObject(chains[chainId]) ? chains[chainId] : null
      const ticketActive = !isTerminalStatus(fromTicketStatus(ticket.status))
      const chainActive = ownerChain === null ? false : !isTerminalStatus(fromChainStatus(ownerChain))
      // 「仍被非终态票/非终态链引用」才保护：票自身非终态，或票仍挂在本账本可解析的**非终态链**下。
      // 票 chainId 缺失/链查不到 ⇒ 不以链状态补保护（票自身终态 ⇒ 不构成活跃引用； 的
      // `早期编号` 即此形态——若按「链未知 ⇒ 保守保护」会永久挡住 A7 目标）。
      // 票状态未知 ⇒ fromTicketStatus 归一 needs_you ⇒ 保守保护。
      if (!ticketActive && !chainActive) continue
      add(ticket.originSessionId)
      add(ticket.managerSessionId)
    }
  } catch {
    return new Set()
  }
  return out
}

/**
 * 早期版本 / 0.6.31 Ring1 [E] + 早期版本 C2：
 * 旧总管（stale manager）候选**判定计划**（纯函数；不写盘；永不抛）。
 *
 * 定义：`state.managers` 注册表行
 *   − running/paused 链的 `managerSessionId`（`activeOnly` 默认 true；=false 时只排除 running 链）
 *   − **活跃工单**（running/queued/needs_you/blocked_memory）的 `managerSessionId`
 *   − **queued / needs_you 票的 `managerName` 引用**（按名引用，C2：等总管建好派单的票不得被误归档）
 *   − **刚停止/失败的票**（endedAt/updatedAt 在宽限窗口内）的 `managerSessionId`（C2：刚处理完的总管不得立刻归档）
 *   − 所有 `originSessionId`（lead/用户会话，绝不归档；**交接修复 A7：链终态后排链总管 origin 例外**——
 * 仅当该 origin 非注册总管或仍被非终态链/票引用时才保护，见 `activeOriginIdsFromState`）
 *   − 已归档（**分源**，G：`stateArchived`（state.archivedSessionIds ∪ archiveSeeds，插件归档）⇒ 跳过
 *     `already-archived`；DSH registry 命中 ⇒ 单列 `registry-archived`，⛔ 不再当插件已归档）
 *   − **宽限/最近活动保护**（C2：注册表行 `updatedAt/registeredAt/createdAt/lastUsedAt` 或注入的
 *     `activityMsOf(sessionId)` 在 `graceMs`（默认 10 分钟）内 ⇒ 不归档）
 *
 * 返回 `{candidates, skipped, graceMs, nowMs}`：
 *  - `candidates`：可归档行 `{sessionId, name, source, reason:STALE_MANAGER_REASON}`（按 sessionId 排序）；
 *  - `skipped`：被 C2/Q1 保护跳过的行 `{sessionId, name, reason:STALE_MANAGER_REASON, skipReason}`
 *    `skipReason ∈ recent-manager|recent-activity|referenced-by-ticket-name|recent-ticket-terminal|
 *      active-chain-reference|active-chain-ring-manager|protected-chain-manager`
 *    （早期版本 R4 [Q1]：非终态链 `chain.managers[]` ⇒ `active-chain-ring-manager`；调用方注入保护
 *      `protectedSessionIds` ⇒ `protected-chain-manager`（R3 最小保护层保留）；审计/看板可读判定依据）。
 *
 * @param {object} state state 文档
 * @param {{activeOnly?:boolean, archivedSessionIds?:Iterable<string>, stateArchivedSessionIds?:Iterable<string>,
 *   archiveSeeds?:Iterable<string>, nowMs?:number, graceMs?:number,
 *   activityMsOf?:Function|Map|Object}} [options]
 *   `archivedSessionIds` = DSH registry 表（只标 registryArchived / skip `registry-archived`）；
 *   `stateArchivedSessionIds` + `archiveSeeds` = 插件归档（主判定 already-archived）。未注入插件源但注入
 *   registry ⇒ 插件源按空集（= 本区 state 无 `archivedSessionIds` 键的现实），⛔ 不把 registry 当插件归档。
 * @returns {{candidates:Array<object>, skipped:Array<object>, graceMs:number, nowMs:number}}
 */
export function staleManagerPlanFromState(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const sources = archivedSourcesOf({
    stateArchived: opts.stateArchivedSessionIds,
    archiveSeeds: opts.archiveSeeds,
    registryArchived: opts.archivedSessionIds,
  })
  const archived = sources.stateArchived
  const registryArchived = sources.registryArchived
  // 早期版本 R3：调用方注入的「永不退役」会话（运行中链 `chain.managers[]` 环总管等）；
  // skipReason=`protected-chain-manager`（R4 Q1 完整修复前的最小保护，⛔ 不把运行中链总管交给 stale 退役）。
  const protectedIds = archivedSetOf(opts.protectedSessionIds)
  const activeOnly = opts.activeOnly !== false
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const graceMs = Number.isFinite(opts.graceMs) && opts.graceMs >= 0 ? opts.graceMs : STALE_MANAGER_GRACE_MS
  const activityMsOf = activityMsResolver(opts)
  const managers = new Map()
  const rows = isObject(state) && Array.isArray(state.managers) ? state.managers : []
  for (const row of rows) {
    if (!isObject(row)) continue
    const sessionId = textOf(row.sessionId)
    if (sessionId === '') continue
    if (!managers.has(sessionId)) {
      managers.set(sessionId, {
        sessionId,
        name: textOf(row.name) || 'manager',
        source: textOf(row.source) || 'registry',
        // C2：注册表行自身时间戳（注册/更新/最近使用）。
        activityMs: Math.max(
          ...[toMs(row.updatedAt), toMs(row.registeredAt), toMs(row.createdAt), toMs(row.lastUsedAt)]
            .filter((value) => value !== undefined),
        ),
      })
    }
  }
  /** 基线引用排除（活跃链/票/origin/已归档）。 */
  const excluded = new Set()
  const excludedReason = new Map()
  const exclude = (id, reason) => {
    if (id === '') return
    excluded.add(id)
    if (!excludedReason.has(id)) excludedReason.set(id, reason)
  }
  for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
    if (!isObject(chain)) continue
    const status = fromChainStatus(chain)
    if (status === 'running' || status === 'needs_you' || (activeOnly && (status === 'paused' || status === 'queued'))) exclude(textOf(chain.managerSessionId), 'active-chain-reference')
    // 早期版本 R4：**非终态链**（非 done/stopped）的 `chain.managers[]` 环总管
    // 全部排除在 stale 退役外（真机  4 个环总管误归档事故；per-ticket 下 chain.managerSessionId
    // 只是其中一个/旧环，运行中链的在岗环总管都在 `managers[]`）。终态链不在此列 ⇒ 合法 stale 退役不回归。
    if (!isTerminalStatus(status)) {
      for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
        if (!isObject(row)) continue
        exclude(textOf(row.sessionId), CHAIN_RING_MANAGER_PROTECTED_SKIP_REASON)
      }
    }
  }
  for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
    if (!isObject(ticket)) continue
    if (!ACTIVE_TICKET_STATUSES.includes(fromTicketStatus(ticket.status))) continue
    exclude(textOf(ticket.managerSessionId), 'active-ticket-reference')
  }
  // 交接修复 A7：origin 保护**收窄**——
  // 仅保护「非注册会话（lead/按用户要求的 origin；链终态（done/stopped）后
  // 排链总管（chain.originSessionId / 票 origin 同指）不再被 `origin-session` 永久钉死 ⇒ 可合法 stale 退役。
  // 其余保护（非终态链 manager/环总管/活跃票/票名引用/宽限）一律不动；skipReason 沿用既有码。
  const activeOriginIds = activeOriginIdsFromState(state)
  const registryIds = new Set(managers.keys())
  for (const id of originSessionIdsFromState(state)) {
    if (!registryIds.has(id) || activeOriginIds.has(id)) exclude(id, 'origin-session')
  }
  // C2：queued / needs_you 票按 managerName 引用（票还没派单成功时只有名字）⇒ 不归档同名总管。
  const nameReferences = new Set()
  // C2：刚停止/失败/中断的票（宽限窗口内）⇒ 处理它的总管不立刻归档。
  const recentTerminalTicketRefs = new Set()
  for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
    if (!isObject(ticket)) continue
    const status = fromTicketStatus(ticket.status)
    if (status === 'queued' || status === 'needs_you') {
      const name = textOf(ticket.managerName).toLowerCase()
      if (name !== '') nameReferences.add(name)
    }
    if (isTerminalEquivalentTicket(ticket)) {
      const endedMs = toMs(ticket.endedAt) ?? toMs(ticket.updatedAt)
      if (endedMs !== undefined && nowMs - endedMs <= graceMs) {
        const id = textOf(ticket.managerSessionId)
        if (id !== '') recentTerminalTicketRefs.add(id)
      }
    }
  }
  const candidates = []
  const skipped = []
  for (const row of managers.values()) {
    const skip = (skipReason) => skipped.push({ sessionId: row.sessionId, name: row.name, reason: STALE_MANAGER_REASON, skipReason })
    if (archived.has(row.sessionId)) { skip('already-archived'); continue }
    // G 分源：仅 DSH 宿主归档（插件零归档）⇒ 单列 skipReason，⛔ 不冒充「插件已归档」。
    if (registryArchived.has(row.sessionId)) { skip(REGISTRY_ARCHIVED_SKIP_REASON); continue }
    if (protectedIds.has(row.sessionId)) { skip('protected-chain-manager'); continue }
    if (excluded.has(row.sessionId)) { skip(excludedReason.get(row.sessionId) ?? 'active-reference'); continue }
    if (nameReferences.has(row.name.toLowerCase())) { skip('referenced-by-ticket-name'); continue }
    if (recentTerminalTicketRefs.has(row.sessionId)) { skip('recent-ticket-terminal'); continue }
    if (Number.isFinite(row.activityMs) && nowMs - row.activityMs <= graceMs) { skip('recent-manager'); continue }
    const sessionActivityMs = activityMsOf(row.sessionId)
    if (Number.isFinite(sessionActivityMs) && nowMs - sessionActivityMs <= graceMs) { skip('recent-activity'); continue }
    candidates.push({ sessionId: row.sessionId, name: row.name, source: row.source, reason: STALE_MANAGER_REASON })
  }
  return {
    candidates: candidates.sort((left, right) => left.sessionId.localeCompare(right.sessionId)),
    skipped: skipped.sort((left, right) => left.sessionId.localeCompare(right.sessionId)),
    graceMs,
    nowMs,
  }
}

/**
 * 旧总管（stale manager）候选 sessionId 列表（兼容旧 API；内部委托 `staleManagerPlanFromState`）。
 *
 * @param {object} state state 文档
 * @param {{activeOnly?:boolean, archivedSessionIds?:Iterable<string>, nowMs?:number, graceMs?:number,
 *   activityMsOf?:Function|Map|Object}} [options]
 * @returns {Array<{sessionId:string, name:string, reason:string, source:string}>}
 */
export function staleManagerSessionIdsFromState(state, options = {}) {
  try {
    return staleManagerPlanFromState(state, options).candidates
  } catch {
    return []
  }
}

/**
 * 早期版本 / 0.6.33 Ring2 ⑤：**注册表行盘点/清洗计划**（纯函数；不写盘；永不抛）。
 *
 * 与 `staleManagerPlanFromState` 的区别（根因）：stale 计划先把**已归档**行跳过
 * （`archived.has ⇒ skip('already-archived')`），且只覆盖 stale 候选 ⇒ 已归档跨区行永不进
 * pollutionRows。本函数**枚举 `state.managers` 全行**（含已归档、含非 stale），按会话真实归属分类。
 *
 * 归属判定顺序（fail-soft；绝不猜）：
 *  1) `options.sessionWorkspaceOf(sessionId)`（注入；生产= `candidateWorkspaceOf`：
 *     live `session.header.cwd` → projcache **只读**快照。已归档会话无 live agent 时走 projcache，
 * 所以「已归档跨区行」仍可判定）；
 *  2) 解析器读不到 ⇒ 组合 **state/chains 引用证据**（`chain.managerSessionId` /
 *     `chain.managers[].sessionId` 命中的链的 `workspaceRoot` 字段；账本自记的工作区根，只读）；
 *  3) 仍读不到 ⇒ `unknown`（跳过，不归档/不清洗）。
 *
 * 分类：
 *  - 真实归属 key ≠ 本区 key ⇒ `cross-workspace`（含已归档；执行模式清洗本区注册表行）；
 *  - = 本区 ⇒ `kept:local-registry-row`（保留 registry 行作审计，per 早期版本轮换口径）；
 *  - 无法判定 ⇒ `unknown`。
 *
 * @param {object} state state 文档
 * @param {{workspace?:string, archivedSessionIds?:Iterable<string>, stateArchivedSessionIds?:Iterable<string>,
 *   archiveSeeds?:Iterable<string>, sessionWorkspaceOf?:Function}} [options]
 *   `archivedSessionIds` = DSH registry 表（G：只 `registryArchived`）；`stateArchivedSessionIds` + `archiveSeeds`
 *   = 插件归档（G：主判定 `archived`）。
 * @returns {{rows:object[], cross:object[], local:object[], unknown:object[],
 *   resolverAvailable:boolean, workspace:string}}
 *   rows 行形状：`{sessionId, name, source, workspace, archived, registryArchived, archivedSource, reason, workspaceSource}`
 *   （G 分源：`archived` 只由插件源（state.archivedSessionIds ∪ archiveSeeds）决定；registry 命中只
 *   `registryArchived:true`；`archivedSource ∈ state|registry|null`（state 优先）；
 *    `workspaceSource ∈ resolver|chain-reference|unknown`）。
 */
export function registryManagerPlanFromState(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const workspace = textOf(opts.workspace)
  const workspaceKey = workspaceKeyOf(workspace)
  const sources = archivedSourcesOf({
    stateArchived: opts.stateArchivedSessionIds,
    archiveSeeds: opts.archiveSeeds,
    registryArchived: opts.archivedSessionIds,
  })
  const archived = sources.stateArchived
  const resolver = typeof opts.sessionWorkspaceOf === 'function' ? opts.sessionWorkspaceOf : undefined
  const rows = []
  try {
    const raw = isObject(state) && Array.isArray(state.managers)
      ? state.managers
      // 兼容旧/fixture 形态（state.managers 为对象字典；真实账本为数组）。
      : (isObject(state?.managers) ? Object.values(state.managers) : [])
    const seen = new Set()
    for (const row of raw) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '' || seen.has(sessionId)) continue
      seen.add(sessionId)
      let rowWorkspace = ''
      let workspaceSource = 'unknown'
      if (resolver !== undefined) {
        try {
          const resolved = resolver(sessionId)
          rowWorkspace = typeof resolved === 'string' ? textOf(resolved) : ''
        } catch {
          rowWorkspace = ''
        }
        if (rowWorkspace !== '') workspaceSource = 'resolver'
      }
      if (rowWorkspace === '') {
        // 已归档会话 live 解析不到时的**引用证据**兜底（链账本自记 workspaceRoot；只读）。
        const evidence = chainWorkspaceEvidenceOf(state, sessionId)
        if (evidence !== '') {
          rowWorkspace = evidence
          workspaceSource = 'chain-reference'
        }
      }
      const rowKey = workspaceKeyOf(rowWorkspace)
      let reason = REGISTRY_ROW_REASONS.unknown
      if (rowKey !== '' && workspaceKey !== '') {
        reason = rowKey === workspaceKey ? REGISTRY_ROW_REASONS.localKept : REGISTRY_ROW_REASONS.crossWorkspace
      }
      rows.push({
        sessionId,
        name: textOf(row.name) || 'manager',
        source: textOf(row.source) || 'registry',
        workspace: rowWorkspace,
        // G 分源：archived 仅插件源；registry 命中单列 registryArchived（不再等价）。
        archived: archived.has(sessionId),
        registryArchived: sources.registryArchived.has(sessionId),
        archivedSource: sources.archivedSourceOf(sessionId),
        reason,
        workspaceSource,
      })
    }
  } catch {
    /* 永不抛：脏 state ⇒ 空清单 */
  }
  const cross = rows.filter((row) => row.reason === REGISTRY_ROW_REASONS.crossWorkspace)
  const local = rows.filter((row) => row.reason === REGISTRY_ROW_REASONS.localKept)
  const unknown = rows.filter((row) => row.reason === REGISTRY_ROW_REASONS.unknown)
  return { rows, cross, local, unknown, resolverAvailable: resolver !== undefined, workspace }
}

/**
 * 内部：组合 state/chains 引用证据解析会话工作区（已归档会话兜底；只读、永不抛）。
 *
 * 证据面（账本自记字段，不是推断）：`chain.managerSessionId` / `chain.managers[].sessionId` 命中
 * 该会话的链的 `workspaceRoot`。多个链给出不同工作区 ⇒ 返回第一个非空（调用方仍按 key 比对；
 * unknown 保守跳过优先于误清洗）。
 *
 * @param {object} state
 * @param {string} sessionId
 * @returns {string} 工作区路径；无证据 ⇒ ''
 */
function chainWorkspaceEvidenceOf(state, sessionId) {
  const id = textOf(sessionId)
  if (id === '') return ''
  try {
    for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      let referenced = textOf(chain.managerSessionId) === id
      if (referenced !== true && Array.isArray(chain.managers)) {
        for (const row of chain.managers) {
          if (isObject(row) && textOf(row.sessionId) === id) { referenced = true; break }
        }
      }
      if (referenced !== true) continue
      const root = textOf(chain.workspaceRoot) || textOf(chain.workspace) || textOf(chain.cwd)
      if (root !== '') return root
    }
  } catch {
    /* ignore */
  }
  return ''
}

/**
 * 早期版本 C3：**总管会话已被归档**检测（纯函数；watchdog 独立 critical 告警用）。
 *
 * 覆盖引用面：①活跃票（queued/running/needs_you/interrupted/blocked_memory）的 `managerSessionId`；
 * ②running/paused 链的 `managerSessionId` + `chain.managers[]` 各环 `sessionId`。
 * 命中（引用方引用的会话在归档集合内）⇒ 一条 critical 告警；同会话+引用方去重。
 *
 * G 分源（`source`）：告警行 / 终态票样本行带 `source ∈ state|registry`（state 优先）——
 * 插件归档（`stateArchivedSessionIds` ∪ `archiveSeeds`）⇒ `'state'`；只被 DSH registry 表命中 ⇒ `'registry'`。
 * 未注入 `stateArchivedSessionIds`（纯 state 文档路径）且 `state.archivedSessionIds` 可得 ⇒ 优先取它；
 * 否则退回 `archivedSessionIds`（= 注入源；语义上它是 DSH registry 表，取 `'registry'`）。
 *
 * 早期版本 / 0.6.34 Ring3 F-C-20261115-012-5：`chain.managers[]` 行若 `archivedAt` 非空
 * （per-ticket 环末**正常轮换归档**）⇒ **跳过不报**（此前每环末误报一次 critical）。
 * 保留负例：已归档但**无 `archivedAt`** 的环总管引用仍报 critical（真误归档）；链
 * `managerSessionId` 引用判据不变（per-ticket 下它指向已注册的链总管，不随环归档）。
 *
 * 早期版本 / 0.6.35 Ring2 E：**历史 interrupted 票**豁免——
 * 票引用已归档总管、但票本身是历史票（`supersededBy` 标记，或状态 interrupted + 无活跃链 +
 * updatedAt 超龄，默认 24h，见 `ticket-identity.js#historicalTicketVerdict`）⇒ 跳过（不再常驻 critical）；
 * 真未处理（活跃票/近期 interrupted/无标记）仍报。链引用（running/paused 链的 managerSessionId/
 * chain.managers）不受影响（活跃链本身不是历史票）。
 *
 * 早期版本 / 0.6.39 Ring2 B2：**生成期终态票降级/聚合**——
 * 逻辑状态非活跃（done/stopped）且终态等价（`isTerminalEquivalentTicket`）的票引用已归档总管 ⇒
 * **不逐条产 critical**，收集为同轮样本，最后**只产 1 条 `severity:'info'` + `advisory:true` 聚合摘要**
 * （`count` + 样本 key `sampleKeys`；固定 key=`ARCHIVED_MANAGER_TERMINAL_SUMMARY_KEY`）。
 * 真误归档负例不变：活跃票/活跃链引用归档总管仍逐条 critical（`ARCHIVED_MANAGER_ALERT_LIMIT`
 * 只约束这一部分；聚合摘要为 1 条额外行，不占该 limit）。
 * 判定**不依赖**注册表 `archivedAt` 非空（B2 要求）：终态票豁免只按票自身状态/历史判据。
 *
 * @param {object} state state 文档
 * @param {{archivedSessionIds?:Iterable<string>, stateArchivedSessionIds?:Iterable<string>,
 *   archiveSeeds?:Iterable<string>, stateArchiveOf?:Iterable<string>, limit?:number, at?:string,
 *   nowMs?:number, historicalTicketAgeMs?:number}} [options]
 *   `stateArchiveOf`：调用方注入的「state.archivedSessionIds 表值」（含 undefined=不可得）——
 *   不传 ⇒ 纯 state 文档路径优先读 `state.archivedSessionIds`，读不到才退回 `archivedSessionIds`。
 * @returns {{alerts:object[], scanned:number, terminalExempted:number}} 终态票样本数（聚合摘要的 count；
 * 为 0 ⇒ 无摘要行）
 */
export function detectArchivedManagerRefs(state, options = {}) {
  const opts = isObject(options) ? options : {}
  try {
    // G 分源：插件源优先（显式注入 > state 文档自带）；DSH registry 表=archivedSessionIds（只标 registry）。
    const stateArchiveInput = opts.stateArchiveOf !== undefined
      ? opts.stateArchiveOf
      : (isObject(state) && state.archivedSessionIds !== undefined ? state.archivedSessionIds : undefined)
    const sources = archivedSourcesOf({
      stateArchived: opts.stateArchivedSessionIds !== undefined ? opts.stateArchivedSessionIds : stateArchiveInput,
      archiveSeeds: opts.archiveSeeds,
      registryArchived: opts.archivedSessionIds,
    })
    const archived = new Set([...sources.stateArchived, ...sources.registryArchived])
    if (archived.size === 0) return { alerts: [], scanned: 0, terminalExempted: 0 }
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : ARCHIVED_MANAGER_ALERT_LIMIT
    const at = textOf(opts.at) || new Date().toISOString()
    const atMs = Number.isFinite(opts.nowMs) ? opts.nowMs : (Number.isNaN(Date.parse(at)) ? Date.now() : Date.parse(at))
    const alerts = []
    const seen = new Set()
    // 早期版本 Ring2 B2：终态票样本（同轮多签名 ⇒ 聚合为 1 条 info 摘要，不逐条 critical）。
    const terminalSamples = []
    const terminalSeen = new Set()
    let scanned = 0
    const push = (input) => {
      if (alerts.length >= limit) return
      scanned += 1
      const sessionId = textOf(input.sessionId)
      if (sessionId === '' || !archived.has(sessionId)) return
      const source = sources.archivedSourceOf(sessionId)
      const key = `${ARCHIVED_MANAGER_ALERT_KIND}:${sessionId}:${textOf(input.ticketId) || textOf(input.chainId) || 'state'}`
      if (seen.has(key)) return
      seen.add(key)
      const ref = textOf(input.ticketId) !== '' ? `工单 ${textOf(input.ticketId)}` : `链 ${textOf(input.chainId) || '?'}${Number.isInteger(input.ring) ? ` 第 ${input.ring} 环` : ''}`
      /**
       * G 分源文案：`state` = 插件归档（真退役，按强轮换处置）；`registry` = 仅 DSH 宿主归档表命中
       * （插件零归档）⇒ 不再说「P0-C 误归档」，只提示「宿主归档≠插件退役」并要求先核账本，⛔ 不误导成已退役。
       */
      const sourceNote = source === 'registry'
        ? `被 **DSH 宿主归档表**命中（source=registry；插件 \`state.archivedSessionIds\`/\`.superagent/archive\` 未记它归档）`
        : '已被**插件归档**（source=state：`state.archivedSessionIds`/`.superagent/archive`)'
      alerts.push({
        key,
        kind: ARCHIVED_MANAGER_ALERT_KIND,
        severity: 'critical',
        sessionId,
        ticketId: textOf(input.ticketId) || null,
        chainId: textOf(input.chainId) || null,
        ageMs: 0,
        // G：回执/告警带来源（state 优先；registry=仅 DSH 宿主归档）。
        source,
        registryArchived: source === 'registry',
        message: `总管会话 ${sessionId}${textOf(input.name) !== '' ? `（${textOf(input.name)}）` : ''} ${sourceNote}，但${ref}仍引用它 ⇒ 旧会话回合会 blocked / 派单候选被过滤${source === 'registry' ? '（宿主归档≠插件退役：先核账本该会话是否真退役，⛔ 不要据此判「任务没完成就已归档」）' : '（P0-C 误归档）'}。强轮换接管：请新建总管并重派该票/继续该链；⛔ 不要唤醒已归档会话、不要手改 state.json。`,
        suggestAction: '强轮换接管：subagent(name="manager-…") 建新总管后 retry 该票/继续链；如需恢复原会话，用 superagent_agent_cleanup({recoverSessionId})（workspaceRegistry.unarchiveSession 可用时）',
        at,
      })
    }
    /** 终态票样本收集（同会话+同票去重；不占 critical limit，也不产生逐条 critical）。 */
    const collectTerminalSample = (input) => {
      const sessionId = textOf(input.sessionId)
      if (sessionId === '' || !archived.has(sessionId)) return
      const ticketId = textOf(input.ticketId)
      const dedupe = `${sessionId}:${ticketId || 'state'}`
      if (terminalSeen.has(dedupe)) return
      terminalSeen.add(dedupe)
      scanned += 1
      terminalSamples.push({ sessionId, ticketId, key: `${ARCHIVED_MANAGER_ALERT_KIND}:${sessionId}:${ticketId || 'state'}`, source: sources.archivedSourceOf(sessionId) })
    }
    for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
      if (!isObject(ticket)) continue
      const status = fromTicketStatus(ticket.status)
      if (!ACTIVE_TICKET_STATUSES.includes(status) && !isTerminalEquivalentTicket(ticket)) continue
      // 早期版本 Ring2 E：历史票豁免（supersededBy / 无活跃链+超龄 interrupted）；真未处理仍报。
      const historical = historicalTicketVerdict(ticket, state?.chains, { nowMs: atMs, historicalTicketAgeMs: opts.historicalTicketAgeMs })
      if (historical.historical === true) continue
      // 早期版本 Ring2 B2：非活跃（done/stopped）终态票 ⇒ 生成期降级为聚合 info（不再逐条 critical）。
      if (!ACTIVE_TICKET_STATUSES.includes(status)) {
        collectTerminalSample({ sessionId: ticket.managerSessionId, ticketId: ticket.id })
        continue
      }
      push({ sessionId: ticket.managerSessionId, name: ticket.managerName, ticketId: ticket.id, chainId: ticket.chainId })
    }
    for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      const status = fromChainStatus(chain)
      if (!ACTIVE_CHAIN_STATUSES.includes(status)) continue
      push({ sessionId: chain.managerSessionId, name: chain.managerName, chainId: chain.id })
      const ringManagers = Array.isArray(chain.managers) ? chain.managers : []
      for (const row of ringManagers) {
        if (!isObject(row)) continue
        // 早期版本 / 0.6.34 Ring3：per-ticket 环末正常轮换归档的行
        // （`archivedAt` 非空）不是误归档 ⇒ 跳过（否则每环末误报一次 critical）。
        if (textOf(row.archivedAt) !== '') continue
        push({ sessionId: row.sessionId, name: row.name, chainId: chain.id, ring: Number.isInteger(row.ring) ? row.ring : undefined })
      }
    }
    // 早期版本 Ring2 B2：同轮多签名 ⇒ 1 条 info 聚合摘要（计数 + 样本 key；`advisory` ⇒ 不升 critical/只通知一次）。
    if (terminalSamples.length > 0) {
      const sampleKeys = terminalSamples.slice(0, ARCHIVED_MANAGER_TERMINAL_SUMMARY_SAMPLES).map((row) => row.key)
      const total = terminalSamples.length
      alerts.push({
        key: ARCHIVED_MANAGER_TERMINAL_SUMMARY_KEY,
        kind: ARCHIVED_MANAGER_ALERT_KIND,
        severity: 'info',
        advisory: true,
        sessionId: null,
        ticketId: null,
        chainId: null,
        ageMs: 0,
        count: total,
        sampleKeys,
        // G 分源：聚合摘要按来源分列（state=插件归档 / registry=仅 DSH 宿主归档），⛔ 不混算。
        sampleSources: terminalSamples.slice(0, ARCHIVED_MANAGER_TERMINAL_SUMMARY_SAMPLES).map((row) => ({ sessionId: row.sessionId, ticketId: row.ticketId || null, source: row.source })),
        sourceCounts: {
          state: terminalSamples.filter((row) => row.source === 'state').length,
          registry: terminalSamples.filter((row) => row.source === 'registry').length,
        },
        message: `已归档总管被 ${total} 张**终态票**引用（生成期降级为 info，不逐条 critical）：样本 ${sampleKeys.join('、')}${total > sampleKeys.length ? ` 等 ${total} 条` : ''}。终态票引用已归档总管=历史残留（旧会话回合已结束），通常**无需处理**；如需恢复旧会话：superagent_agent_cleanup({recoverSessionId})。`,
        suggestAction: '通常无需处理（历史终态票引用已归档总管）；如需恢复旧会话：superagent_agent_cleanup({recoverSessionId})',
        at,
      })
    }
    return { alerts, scanned, terminalExempted: terminalSamples.length }
  } catch {
    return { alerts: [], scanned: 0, terminalExempted: 0 }
  }
}

/**
 * 活跃 worker session id：活跃工单的 worker + running/paused 链的当前环 worker。
 * @returns {Set<string>}
 */
export function activeWorkerSessionIdsFromState(state) {
  const out = new Set()
  if (!isObject(state)) return out
  const tickets = isObject(state.tickets) ? state.tickets : {}
  for (const ticket of Object.values(tickets)) {
    if (!isObject(ticket)) continue
    const status = fromTicketStatus(ticket.status)
    if (!ACTIVE_TICKET_STATUSES.includes(status)) continue
    for (const id of workerIdsOfTicket(ticket)) out.add(id)
  }
  for (const chain of Object.values(isObject(state.chains) ? state.chains : {})) {
    if (!isObject(chain)) continue
    const status = fromChainStatus(chain)
    if (!ACTIVE_CHAIN_STATUSES.includes(status)) continue
    const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    const current = ticketIds[cursor]
    const ticket = typeof current === 'string' ? tickets[current] : undefined
    if (isObject(ticket)) for (const id of workerIdsOfTicket(ticket)) out.add(id)
    const currentWorker = textOf(chain.currentWorkerSessionId)
    if (currentWorker !== '') out.add(currentWorker)
  }
  return out
}

/**
 * 只读扫描 `<workspace>/.superagent/archive/<日期目录>/(tickets-archive.json|chains-archive.json)`，
 * 提取历史 worker session id（幂等：这些通常已归档，执行时 skip）。
 * @returns {Set<string>}
 */
export function readArchivedWorkerSeeds(workspace) {
  const out = new Set()
  try {
    const base = textOf(workspace)
    if (base === '') return out
    const archiveRoot = join(base, ARCHIVE_DIR)
    if (existsSync(archiveRoot) !== true) return out
    const visit = (node) => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item)
        return
      }
      if (!isObject(node)) return
      for (const id of workerIdsOfTicket(node)) out.add(id)
      for (const value of Object.values(node)) visit(value)
    }
    for (const entry of readdirSync(archiveRoot)) {
      let isDir = false
      try { isDir = statSync(join(archiveRoot, entry)).isDirectory() } catch { isDir = false }
      if (isDir !== true) continue
      for (const fileName of ARCHIVE_FILES) {
        const path = join(archiveRoot, entry, fileName)
        if (existsSync(path) !== true) continue
        try { visit(JSON.parse(readFileSync(path, 'utf8'))) } catch { /* 单个损坏不影响其它 */ }
      }
    }
  } catch {
    /* 永不抛 */
  }
  return out
}

/**
 * 归档判定**分源**（G：`state.archivedSessionIds`（插件）为主判定 archived；DSH registry 命中只标
 * `registryArchived`，不再等价）。
 *
 * 背景（2026-12-02 实测）：生产把 `workspaceRegistry.archivedSessionIds`（**DSH 宿主归档表**，
 * workspace-registry.js#archivedSessionIdsOfCtx）当唯一归档来源；而 `state.archivedSessionIds`
 * （插件自己的归档记账，本区 state 顶层无此键 = 插件零归档）根本没参与判定 ⇒ running 链的环总管
 * （如 manager-20261202-127，C-126 第 1 环）被 dryRun/看板报「已归档」，即「任务没完成就说已归档」误报。
 *
 * 判定：
 *  - 主集合 `stateArchived` = `input.stateArchived`（state.archivedSessionIds）∪ `input.archiveSeeds`
 *    （`.superagent/archive/**` 历史 seeds，插件自己的归档记账）⇒ 命中 = **真归档**（`archived:true`,
 *    `archivedSource:'state'`）；
 *  - `input.registryArchived`（DSH 宿主表）命中、主集合未命中 ⇒ 只 `registryArchived:true`
 *    （`archivedSource:'registry'`），**不赋 archived**；
 *  - 两源皆空 ⇒ 两者皆 false、`archivedSource:null`（⛔ 不伪造）。
 *
 * @param {{stateArchived?:Iterable<string>, archiveSeeds?:Iterable<string>,
 *   registryArchived?:Iterable<string>}} [input]
 * @returns {{stateArchived:Set<string>, registryArchived:Set<string>, archivedSourceOf:(sessionId:string)=>(string|null)}}
 */
export function archivedSourcesOf(input = {}) {
  const i = isObject(input) ? input : {}
  const stateArchived = archivedSetOf(i.stateArchived)
  for (const id of archivedSetOf(i.archiveSeeds)) stateArchived.add(id)
  const registryArchived = archivedSetOf(i.registryArchived)
  return {
    stateArchived,
    registryArchived,
    /** `'state'`（插件归档，主判定）| `'registry'`（仅 DSH 宿主归档）| `null`（两源皆未命中）。 */
    archivedSourceOf(sessionId) {
      const id = textOf(sessionId)
      if (id === '') return null
      if (stateArchived.has(id)) return 'state'
      if (registryArchived.has(id)) return 'registry'
      return null
    },
  }
}

/** 已归档集合归一化（Set/Array/iterable/undefined）。 */
export function archivedSetOf(value) {
  const out = new Set()
  try {
    if (value === null || value === undefined) return out
    if (typeof value === 'string') { if (value !== '') out.add(value); return out }
    if (typeof value === 'function') return archivedSetOf(value())
    if (typeof value[Symbol.iterator] === 'function') {
      for (const item of value) {
        const id = textOf(item)
        if (id !== '') out.add(id)
      }
    }
  } catch {
    /* ignore */
  }
  return out
}

/**
 * 纯函数：计算候选/排除（不写盘、不归档）。
 * @param {{state:object, archiveSeeds?:Iterable<string>, archivedSessionIds?:Iterable<string>,
 *   stateArchivedSessionIds?:Iterable<string>, includeOrphans?:boolean, orphans?:object[],
 *   includeStaleManagers?:boolean}} input
 * 早期版本：`includeStaleManagers=true` 时额外给出 `staleManagers`（旧总管，dryRun 盘点 / per-chain 自动归档用）。
 * G 分源：`archivedSessionIds` = DSH registry 表（命中只进 `excluded.registryArchived`，⛔ 不再当插件归档）；
 * `stateArchivedSessionIds` + `archiveSeeds` = 插件归档（命中进 `excluded.archived`）。未注入 `stateArchivedSessionIds`
 * ⇒ 插件源按空集（⛔ 不把 registry 当插件归档）。
 * @returns {{total:number, active:number, candidates:object[], activeIds:string[], excluded:object,
 *   orphans:object[], archivedKnown:string[], registryArchivedKnown:string[], staleManagers:object[]}}
 *   `excluded = {active, manager, origin, archived, registryArchived, duplicate}`；
 *   `archivedKnown` = 插件归档集合（state ∪ seeds，主判定）；`registryArchivedKnown` = 仅 DSH registry 命中集合。
 */
export function planAgentCleanup(input = {}) {
  const state = isObject(input.state) ? input.state : {}
  const workerIds = workerSessionIdsFromState(state)
  const sources = archivedSourcesOf({
    stateArchived: input.stateArchivedSessionIds,
    archiveSeeds: input.archiveSeeds,
    registryArchived: input.archivedSessionIds,
  })
  const archivedKnown = sources.stateArchived
  const registryArchivedKnown = sources.registryArchived
  const activeIds = activeWorkerSessionIdsFromState(state)
  const managers = managerSessionIdsFromState(state)
  const origins = originSessionIdsFromState(state)
  const candidates = []
  const excluded = { active: [], manager: [], origin: [], archived: [], registryArchived: [], duplicate: [] }
  for (const sessionId of workerIds) {
    if (archivedKnown.has(sessionId)) { excluded.archived.push(sessionId); continue }
    // G 分源：仅 DSH 宿主归档（插件零归档）⇒ 单列；判定次序（manager/origin/active 优先）不变。
    // 注意：worker id 集合来自票 attempts/workerSessionId，通常不会与 manager 行同 id ⇒ 该分支实际是
    // 「worker 会话被宿主单独归档」的形状（不伪造；真机 manager 行 shape 由 stale/registry 路径承载）。
    if (registryArchivedKnown.has(sessionId)) {
      if (managers.has(sessionId)) { excluded.manager.push(sessionId); continue }
      if (origins.has(sessionId)) { excluded.origin.push(sessionId); continue }
      if (activeIds.has(sessionId)) { excluded.active.push(sessionId); continue }
      excluded.registryArchived.push(sessionId)
      continue
    }
    if (managers.has(sessionId)) { excluded.manager.push(sessionId); continue }
    if (origins.has(sessionId)) { excluded.origin.push(sessionId); continue }
    if (activeIds.has(sessionId)) { excluded.active.push(sessionId); continue }
    candidates.push({ sessionId, reason: 'worker-session-terminal' })
  }
  // 早期版本 [E]：旧总管候选（默认不参与；`includeStaleManagers=true` 才计算；**绝不与 worker 候选混写**）。
  // 早期版本 C2：判定附带宽限/最近活动/票名引用保护，返回 {candidates, skipped}（skipped 写审计依据）。
  const stalePlan = input.includeStaleManagers === true
    ? staleManagerPlanFromState(state, {
      // G 分源：插件归档（state ∪ seeds）主判定；DSH registry 单列（registry-archived）。
      stateArchivedSessionIds: archivedKnown,
      ...(registryArchivedKnown.size > 0 ? { archivedSessionIds: registryArchivedKnown } : {}),
      ...(Array.isArray(input.protectedSessionIds) && input.protectedSessionIds.length > 0 ? { protectedSessionIds: input.protectedSessionIds } : {}),
      ...(Number.isFinite(input.nowMs) ? { nowMs: input.nowMs } : {}),
      ...(Number.isFinite(input.graceMs) ? { graceMs: input.graceMs } : {}),
      ...(input.activityMsOf !== undefined ? { activityMsOf: input.activityMsOf } : {}),
    })
    : { candidates: [], skipped: [], graceMs: STALE_MANAGER_GRACE_MS, nowMs: Date.now() }
  const staleManagers = stalePlan.candidates
  const orphans = []
  if (input.includeOrphans === true) {
    for (const row of Array.isArray(input.orphans) ? input.orphans : []) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId ?? row.id)
      if (sessionId === '') continue
      if (activeIds.has(sessionId) || managers.has(sessionId) || origins.has(sessionId) || archivedKnown.has(sessionId)) continue
      orphans.push({
        sessionId,
        name: textOf(row.name) || sessionId,
        status: textOf(row.status) || 'unknown',
        note: 'orphan: 默认只报告不归档（归属不明，需用户确认）',
      })
    }
  }
  return {
    total: workerIds.size,
    active: activeIds.size,
    candidates: candidates.sort((left, right) => left.sessionId.localeCompare(right.sessionId)),
    activeIds: [...activeIds].sort(),
    excluded,
    orphans,
    archivedKnown: [...archivedKnown].sort(),
    // G 分源：插件归档（主判定）之外的 DSH registry 命中单列（⛔ 不并进 archivedKnown）。
    registryArchivedKnown: [...registryArchivedKnown].sort(),
    staleManagers,
    // 早期版本 C2：被保护跳过旧总管（含 skipReason，审计/看板可读判定依据）。
    staleManagersSkipped: stalePlan.skipped,
    staleGraceMs: stalePlan.graceMs,
  }
}

/**
 * 看板统计（纯同步；total=在册 worker+manager 去重，active=活跃，candidates=可退役数）。
 *
 * 早期版本 / 0.6.36 环5：
 * **「在册」口径修正（只改显示统计，不动 DSH 成员树/归档集合）**：
 *  - `onDuty`（在册）= 未归档成员数 = 活跃 + 待命（剔除 `workspaceRegistry.archivedSessionIds`
 * 与 `.superagent/archive/` 历史 seeds）；归档后「在册」应当下降，与 DSH 成员树仍列 inactive
 * 历史成员（无删除 API，预期）解耦；
 *  - `standby`（待命）= 在册 − **去重活跃**（`activeOnDuty`；同口径剔除已归档；不为负）；
 *  - 早期环4 [F2]：`activeOnDuty`（去重活跃）= 活跃会话集合（worker ∪ manager 去重）中未归档数；
 *    **保证** `onDuty === activeOnDuty + standby`（旧 `active` = active.size + managerActive.size 保留兼容，
 * 同一会话双命中时可能 > activeOnDuty；client 面板在册行改用 activeOnDuty 渲染）；
 *  - `archived`（已归档）= 本工作区**已知成员**（worker 候选 + manager 行）中已归档的会话数
 *    （DSH 历史保留，不可删除；文案单列）；
 *  - `candidates`（可退役）只计**未归档**终态 worker：`planAgentCleanup` 已把已归档排除进
 *    `excluded.archived` ⇒ 这里保持该口径并显式断言；
 *  - 旧字段 `total/active/candidates/retired/workers/managers` **语义保持不变**（向后兼容；
 *    `total` 仍含已归档成员，供旧客户端/脚本使用）。
 *
 * 归档 ≠ 在册减少：真删走会话清理（回收站式、可 restore）或等 DSH 提供删除 API
 * （见 `session-cleanup.js`；面板不提供 purge）。
 *
 * G 分源（T-20261202-471 打回修法①）· 插件源取值顺序：`options.stateArchivedSessionIds`（显式注入，优先）
 * ⇒ 否则回退 `state.archivedSessionIds`（插件自己的归档记账）∪ `options.archiveSeeds`；DSH registry 表
 * （`options.archivedSessionIds`）**只**计 `registryArchived`、⛔ 不计 `archived`/在册剔除。
 * 回退是必需的：生产看板只透传 `archiveSeeds` + registry 表（board.js:2447-2450）。
 */
export function agentsStatsOf(state, options = {}) {
  // G 分源：`archivedKnown`/`retired`/`archived`/在册剔除**只认插件归档**（state.archivedSessionIds ∪ seeds）；
  // `options.archivedSessionIds`（生产=DSH registry 表）不再并入插件归档集合，仅单列 `registryArchived` 计数
  // （对齐为什么：registry 归档≠插件退役，⛔ 不让看板说「已归档」而其实是宿主归档）。
  // G 分源 · 插件源可达（T-20261202-471 打回：不能只拆开，还要让生产看板拿得到插件源）：
  // 显式注入 `options.stateArchivedSessionIds` 优先；未注入 ⇒ **回退读 `state.archivedSessionIds`**
  // （插件自己的归档记账；本区无此键 ⇒ 不传 ⇒ 插件源按空集，⛔ 不把 registry 当插件归档）。
  // 口径与同文件 `detectArchivedManagerRefs`（插件源优先、未注入回退 state 表）一致；原因：生产看板
  // `buildBoardSnapshot`（board.js:2447-2450）只透传 `archiveSeeds` 与 registry 表 `archivedSessionIds`，
  // 不透传插件源 ⇒ 不回退则 `state.archivedSessionIds` 对看板**不可达**，真实归档会话被算作在册。
  const stateArchivedInput = options.stateArchivedSessionIds !== undefined
    ? options.stateArchivedSessionIds
    : (isObject(state) && state.archivedSessionIds !== undefined ? state.archivedSessionIds : undefined)
  const plan = planAgentCleanup({
    state,
    archiveSeeds: options.archiveSeeds,
    ...(stateArchivedInput !== undefined ? { stateArchivedSessionIds: stateArchivedInput } : {}),
    archivedSessionIds: options.archivedSessionIds,
    includeOrphans: false,
  })
  const managers = managerSessionIdsFromState(isObject(state) ? state : {})
  const active = activeWorkerSessionIdsFromState(isObject(state) ? state : {})
  const managerActive = new Set()
  try {
    for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
      if (isObject(ticket) && ACTIVE_TICKET_STATUSES.includes(fromTicketStatus(ticket.status))) {
        const id = textOf(ticket.managerSessionId)
        if (id !== '') managerActive.add(id)
      }
    }
    for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      const status = fromChainStatus(chain)
      if (ACTIVE_CHAIN_STATUSES.includes(status)) {
        const id = textOf(chain.managerSessionId)
        if (id !== '') managerActive.add(id)
      }
    }
  } catch {
    /* ignore */
  }
  // 早期环5：在册/已归档口径（archiveSeeds 与 archivedKnown 合并为同一归档集合）。
  // G：`plan.archivedKnown` 已是插件源全量（state.archivedSessionIds ∪ archiveSeeds）——⛔ 不含 DSH registry 命中。
  const archivedSet = new Set(plan.archivedKnown)
  const archiveSeedsSet = archivedSetOf(options.archiveSeeds)
  // G 分源：仅 DSH registry 命中、插件未归档的已知成员（单列计数，⛔ 不计入 `archived`）。
  const registryOnlyIds = new Set(plan.registryArchivedKnown ?? [])
  for (const id of archivedSet) registryOnlyIds.delete(id)
  // 已知成员 = 账本 worker 候选 ∪ 注册表 manager 行；已归档者单列，不进在册。
  const archivedWorkers = plan.excluded.archived.length
  let archivedManagers = 0
  for (const id of managers) {
    if (archivedSet.has(id)) archivedManagers += 1
  }
  /**
   * 早期版本 R4 「已进回收站」会话**不计待命**（也不再计入在册）。
   * 真机后果：52 个已 trash 会话因 archive 失败既不在 archived 集合、也不算退役 ⇒ 永久堆在「待命」。
   * 口径：`options.trashedSessionIds`（Set/数组；生产=回收站只读清单）里的已知成员从 onDuty/standby 剔除，
   * 单列 `trashed` 计数；等式 `onDuty === activeOnDuty + standby` 保持。⛔ 不伪造：未注入 ⇒ trashed=0。
   */
  const trashedSet = trashedSetOf(options.trashedSessionIds)
  let trashedWorkers = 0
  let trashedManagers = 0
  if (trashedSet.size > 0) {
    try {
      for (const id of workerSessionIdsFromState(isObject(state) ? state : {})) {
        if (trashedSet.has(id) && archivedSet.has(id) !== true) trashedWorkers += 1
      }
    } catch { trashedWorkers = 0 }
    for (const id of managers) {
      if (trashedSet.has(id) && archivedSet.has(id) !== true) trashedManagers += 1
    }
  }
  const onDuty = Math.max(0, plan.total - archivedWorkers - trashedWorkers) + Math.max(0, managers.size - archivedManagers - trashedManagers)
  const activeIds = new Set([...active, ...managerActive])
  let activeOnDuty = 0
  for (const id of activeIds) {
    if (archivedSet.has(id)) continue
    activeOnDuty += 1
  }
  /**
   * 早期版本 / 0.6.37 环4：
   * `standby`（待命）= 在册 − **去重活跃**；并**保证** `onDuty === activeOnDuty + standby`
   * （同一会话在 worker/manager 两集合各计一次的旧 `active` 字段保留兼容，不参与本等式）。
   * 若未来口径变动导致等式不成立 ⇒ 以 `activeOnDuty + standby` 回填 `onDuty` 并 trace 一行（⛔ 不伪造数字）。
   */
  const standby = Math.max(0, onDuty - activeOnDuty)
  let onDutyView = onDuty
  if (activeOnDuty + standby !== onDutyView) {
    onDutyView = activeOnDuty + standby
    if (typeof options.trace === 'function') {
      try { options.trace(`agentsStatsOf: onDuty mismatch ${onDuty} -> ${onDutyView} (activeOnDuty=${activeOnDuty}, standby=${standby})`) } catch { /* trace 不影响统计 */ }
    }
  }
  return {
    // —— 旧字段（语义与口径保持不变；向后兼容）——
    total: plan.total + managers.size,
    active: active.size + managerActive.size,
    // 可退役只计未归档终态 worker（plan.candidates 已在 planAgentCleanup 内排除 archived/seeds）。
    candidates: plan.candidates.length,
    retired: plan.archivedKnown.length + archiveSeedsSet.size,
    workers: plan.total,
    managers: managers.size,
    // —— 早期环5 新增字段（只增不改；client 用新口径渲染「在册 = 活跃 + 待命」+「已归档单列」）——
    onDuty: onDutyView,
    // —— 早期环4 [F2] 新增字段（只增不改）——
    // 去重活跃（同一会话只计 1 次；旧 `active` 可能双计 worker/manager 两集合）⇒ onDuty === activeOnDuty + standby。
    activeOnDuty,
    standby,
    archived: archivedWorkers + archivedManagers,
    // —— G 分源新增字段（只增不改）——
    // 仅被 DSH 宿主归档表命中、插件未归档的已知成员数（registryArchived，⛔ 不计入 archived/retired/在册剔除）。
    registryArchived: registryOnlyIds.size,
    // —— 早期版本 R4 [Q2-②] 新增字段（只增不改）——
    // 已进回收站（trashedSessionIds 注入）的已知成员数：**不计在册/待命**，面板单列「进回收站」。
    trashed: trashedWorkers + trashedManagers,
  }
}

/**
 * G 分源：**仅 DSH 宿主归档命中**（插件未归档）的会话在 cleanup 执行阶段被跳过的原因码（纯函数；永不抛）。
 *
 * 真机形状：DSH 宿主已把会话归档（如 C-126 第 1 环总管 manager-20261202-127 / 8b336c68…），插件
 * `state.archivedSessionIds` 为空；若仍按「宿主已归档」直接算归档完成，会得出「任务没完成就说已归档」。
 * 这里只做判定，不写盘：被**活跃票/活跃链**引用的宿主归档会话 ⇒ `host-archive-refused-alive-reference`
 * （强烈建议核账本，⛔ 不当退役）；否则 `host-archive-not-plugin`。
 *
 * @param {string} sessionId
 * @param {object} state
 * @returns {string}
 */
export function hostArchiveAliveRefusedOf(sessionId, state) {
  const id = textOf(sessionId)
  if (id === '') return 'host-archive-not-plugin'
  try {
    for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
      if (!isObject(ticket)) continue
      if (!ACTIVE_TICKET_STATUSES.includes(fromTicketStatus(ticket.status))) continue
      if (textOf(ticket.managerSessionId) === id) return 'host-archive-refused-alive-reference'
      if (workerIdsOfTicket(ticket).includes(id)) return 'host-archive-refused-alive-reference'
    }
    for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      if (!ACTIVE_CHAIN_STATUSES.includes(fromChainStatus(chain))) continue
      if (textOf(chain.managerSessionId) === id) return 'host-archive-refused-alive-reference'
      for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
        if (isObject(row) && textOf(row.sessionId) === id) return 'host-archive-refused-alive-reference'
      }
    }
  } catch {
    /* 永不抛：脏 state ⇒ 保守码 */
  }
  return 'host-archive-not-plugin'
}

/**
 * 早期版本 R4：归一化「回收站内会话 id」注入（Set/数组/字符串/undefined；永不抛）。
 * @param {unknown} value
 * @returns {Set<string>}
 */
function trashedSetOf(value) {
  return archivedSetOf(value)
}

/**
 * 早期版本 R4：逐会话查询「是否已在回收站」（支持同步/异步 deps；fail-soft ⇒未 trash）。
 * deps 注入形状（二选一，优先函数）：
 *  - `isSessionTrashed(sessionId) => boolean|Promise<boolean>`（生产=`session-cleanup` 回收站只读清单）；
 *  - `trashedSessionIds: Iterable<string>`（测试/轻量调用方）。
 *
 * @param {object} deps cleanupAgents 的 deps
 * @param {string[]} sessionIds
 * @returns {Promise<Set<string>>}
 */
async function trashedIdsOfDeps(deps, sessionIds) {
  const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === 'string' && id !== '') : []
  const staticSet = deps?.trashedSessionIds === undefined ? undefined : trashedSetOf(deps.trashedSessionIds)
  const out = new Set()
  if (ids.length === 0) return out
  for (const sessionId of ids) {
    let trashed = staticSet !== undefined && staticSet.has(sessionId)
    if (trashed !== true && typeof deps?.isSessionTrashed === 'function') {
      try {
        trashed = (await deps.isSessionTrashed(sessionId)) === true
      } catch {
        trashed = false
      }
    }
    if (trashed === true) out.add(sessionId)
  }
  return out
}

/**
 * 早期版本 R4：`archiveSession` 失败是否属于「会话不存在」（回收站/purge/宿主无此会话）——
 * 这类失败按 **skip** 处理（不刷 failed 噪音）；真失败（权限/IO/内部错误）仍进 failures。
 * 生产真机失败原话：`archive-failed: live sessions and session persistence hold no such session`。
 *
 * @param {unknown} error
 * @returns {boolean}
 */
export function isMissingSessionErrorOf(error) {
  if (error === null || error === undefined) return false
  const code = textOf(error?.code)
  if (code === 'session-not-found' || code === 'no-such-session' || code === 'not-found') return true
  const message = typeof error?.message === 'string' ? error.message : String(error)
  return /no such session|session not found|not found in (?:live sessions|session persistence)|hold no such session|会话不存在/i.test(message)
}

/**
 * 执行归档/退役（默认 dryRun=true 不写；幂等；fail-soft；永不抛）。
 * @param {{workspace:string, dryRun?:boolean, includeOrphans?:boolean, includeStaleManagers?:boolean,
 *   reason?:string, deps?:object}} input
 * 早期版本：`includeStaleManagers`（旧总管）——dryRun 时只盘点；dryRun=false 时一并归档。
 * @returns {Promise<object>} 汇总
 */
export async function cleanupAgents(input = {}) {
  const workspace = textOf(input.workspace)
  const dryRun = input.dryRun !== false
  const includeOrphans = input.includeOrphans === true
  const includeStaleManagers = input.includeStaleManagers === true
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const summaryBase = {
    ok: true,
    dryRun,
    includeOrphans,
    includeStaleManagers,
    reason: textOf(input.reason) || null,
    total: 0,
    active: 0,
    archived: 0,
    skipped: 0,
    failed: 0,
    candidates: [],
    planned: [],
    plannedStale: [],
    staleManagers: [],
    // 早期版本 C2：被宽限/最近活动/票名引用保护跳过的旧总管（含判定依据）。
    staleManagersSkipped: [],
    // 早期版本 C1：跨工作区污染行（永不归档）+ 已清洗行 + 无法判定归属（保守跳过）行。
    pollutionRows: [],
    cleanedPollution: [],
    unknownWorkspaceSkipped: [],
    crossWorkspaceSkipped: [],
    // 早期版本 Ring2 ⑤：注册表**全行**盘点/清洗（含已归档行）——本区保留 / 跨区清洗 / 未知跳过。
    registryRows: [],
    registryCrossRows: [],
    registryCleaned: [],
    registryKept: [],
    registryUnknownSkipped: [],
    registryResolverAvailable: false,
    registryCleanCode: null,
    archivedStale: [],
    failures: [],
    orphans: [],
    archivedIds: [],
    // G 分源回执（见下方 summary 赋值处）：
    //  - `registryArchivedIds`：仅被 DSH 宿主归档表命中的会话（⛔ 不计入 archived）；
    //  - `archiveSources`：本环实际归档条目 `{sessionId, source:'state', kind}`（state 优先）；
    //  - `registryArchivedSkipped` / `skippedRegistryArchived`：执行阶段因「宿主已归档」跳过（含原因码）。
    registryArchivedIds: [],
    archiveSources: [],
    registryArchivedSkipped: [],
    skippedRegistryArchived: 0,
    // 早期版本 R4：已进回收站（trash）的会话**不再尝试 archive**——
    // 归档必然失败（`live sessions and session persistence hold no such session`）且会永久堆在看板「待命」、
    // 每次清理刷 failed 噪音（真机 archived=6/failed=52）。判定经 deps.isSessionTrashed / deps.trashedSessionIds
    // 注入（生产=session-cleanup 回收站只读清单）。已 trash ⇒ skip 分类（⛔ 不计 failed）。
    // 不存在会话同样按 skip 处理（`missingSessions`），真失败仍进 `failures`。
    alreadyTrashed: [],
    skippedTrashed: 0,
    missingSessions: [],
    skippedMissing: 0,
    trashedLookup: false,
    limits: AGENT_CLEANUP_LIMITS_NOTE,
  }
  try {
    if (workspace === '') return { ...summaryBase, ok: false, code: 'no-workspace' }
    if (typeof deps.readState !== 'function') return { ...summaryBase, ok: false, code: 'no-read-state' }
    const state = await deps.readState(workspace)
    const archiveSeeds = typeof deps.readArchiveSeeds === 'function' ? deps.readArchiveSeeds(workspace) : new Set()
    /**
     * G 分源（生产判据）：
     *  - `registryArchived` = `deps.archivedSessionIds`（生产= `app.archivedSessionIdsOf` =
     *    workspace-registry.js#archivedSessionIdsOfCtx ⇒ **DSH 宿主归档表**）——只标 `registryArchived`；
     *  - `stateArchivedTable` = `state.archivedSessionIds`（**插件自己的归档记账**；本区无此键 ⇒ 空集）；
     *  - 插件主判定集合 `archived` = `stateArchivedTable` ∪ `archiveSeeds`（`.superagent/archive/**`）。
     *  ⇒ 宿主归档不再冒充「插件已退役」（修「任务没完成就说已归档」误报）。
     */
    const stateArchivedTable = isObject(state) && state.archivedSessionIds !== undefined ? state.archivedSessionIds : []
    const stateArchive = archivedSetOf(stateArchivedTable)
    const registryArchived = archivedSetOf(typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds() : deps.archivedSessionIds)
    const archived = new Set([...stateArchive, ...archivedSetOf(archiveSeeds)])
    let orphans = []
    if (includeOrphans) {
      try {
        orphans = typeof deps.orphansProvider === 'function' ? deps.orphansProvider() : []
      } catch {
        orphans = []
      }
    }
    const plan = planAgentCleanup({
      state,
      archiveSeeds,
      stateArchivedSessionIds: stateArchive,
      archivedSessionIds: registryArchived,
      includeOrphans,
      orphans,
      includeStaleManagers,
      ...(Array.isArray(input.protectedSessionIds) && input.protectedSessionIds.length > 0 ? { protectedSessionIds: input.protectedSessionIds } : {}),
      ...(Number.isFinite(input.nowMs) ? { nowMs: input.nowMs } : {}),
      ...(Number.isFinite(input.graceMs) ? { graceMs: input.graceMs } : {}),
      ...(input.activityMsOf !== undefined ? { activityMsOf: input.activityMsOf } : {}),
    })
    const summary = {
      ...summaryBase,
      total: plan.total,
      active: plan.active,
      // 幂等口径：计划阶段就因"已归档"排除的候选计入 skipped（重复执行可见；插件归档 + 仅宿主归档两类都算跳过）。
      skipped: plan.excluded.archived.length + (Array.isArray(plan.excluded.registryArchived) ? plan.excluded.registryArchived.length : 0),
      excluded: plan.excluded,
      // G 分源回执：`archived`/`archivedIds` 只表示**插件归档**（state.archivedSessionIds ∪ archiveSeeds）；
      // 仅被 DSH 宿主归档表命中的会话单列 `registryArchivedIds`（⛔ 不再计入 archived）；
      // `archiveSources` 每条带 `source: 'state'|'registry'`（两源同时命中 ⇒ 只写 'state'，state 优先）。
      registryArchivedIds: Array.isArray(plan.excluded.registryArchived) ? [...plan.excluded.registryArchived].sort() : [],
      candidates: plan.candidates,
      planned: plan.candidates.map((row) => row.sessionId),
      staleManagers: plan.staleManagers,
      plannedStale: plan.staleManagers.map((row) => row.sessionId),
      staleManagersSkipped: Array.isArray(plan.staleManagersSkipped) ? plan.staleManagersSkipped : [],
      // 早期版本 R3：因「运行中链 chain.managers[] 保护」被跳过的旧总管（审计可见）。
      protectedStale: Array.isArray(plan.staleManagersSkipped)
        ? plan.staleManagersSkipped.filter((row) => row.skipReason === 'protected-chain-manager').map((row) => row.sessionId)
        : [],
      staleGraceMs: plan.staleGraceMs,
      orphans: plan.orphans,
    }
    // ---------------------------------------------------------------------
    // 早期版本 C1：
    // stale 候选**按会话真实工作区归属校验**：永不跨工作区归档。
    //  - 可解析且 ≠ 本区 ⇒ 跨区污染行：不归档（计入 pollutionRows；执行模式走正常写入路径从本区
    //    `state.managers` 移除该行 —— 只处理本区 state，不碰对方工作区）；
    //  - 无法判定（无 live cwd / projcache）⇒ 保守跳过（unknownWorkspaceSkipped），不冒险归档；
    //    ⚠ 例外：本区 state 的链/票 managerSessionId 明确登记了它（链 origin 权威字段）⇒ 视为本区。
    //  - 未注入 sessionWorkspaceOf（旧测试/降级）⇒ 保持旧行为（允许），只在有解析器时启用保护。
    // ---------------------------------------------------------------------
    const localRefIds = (() => {
      const ids = new Set()
      try {
        for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
          if (!isObject(chain)) continue
          const id = textOf(chain.managerSessionId)
          if (id !== '') ids.add(id)
          for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
            if (isObject(row) && textOf(row.sessionId) !== '') ids.add(textOf(row.sessionId))
          }
        }
        for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
          if (!isObject(ticket)) continue
          const id = textOf(ticket.managerSessionId)
          if (id !== '') ids.add(id)
        }
      } catch { /* ignore */ }
      return ids
    })()
    const workspaceKey = workspaceKeyOf(workspace)
    const hasResolver = typeof deps.sessionWorkspaceOf === 'function'
    const staleToArchive = []
    for (const row of plan.staleManagers) {
      const sessionId = row.sessionId
      if (hasResolver !== true) {
        staleToArchive.push(row)
        continue
      }
      let resolved
      try { resolved = deps.sessionWorkspaceOf(sessionId) } catch { resolved = undefined }
      const resolvedText = typeof resolved === 'string' ? textOf(resolved) : ''
      const resolvedKey = workspaceKeyOf(resolvedText)
      if (resolvedKey !== '' && workspaceKey !== '' && resolvedKey !== workspaceKey) {
        summary.pollutionRows.push({ sessionId, name: row.name, source: row.source, workspace: resolvedText, reason: 'cross-workspace' })
        continue
      }
      if (resolvedKey === '' && localRefIds.has(sessionId) !== true) {
        summary.unknownWorkspaceSkipped.push({ sessionId, name: row.name, source: row.source, reason: 'workspace-unknown' })
        continue
      }
      staleToArchive.push(row)
    }
    summary.staleToArchive = staleToArchive.map((row) => row.sessionId)
    summary.crossWorkspaceSkipped = summary.pollutionRows.map((row) => row.sessionId)
    // ---------------------------------------------------------------------
    // 早期版本 R4：已 trash 会话判定（回收站=**唯一真相**；先查回收站再 archive）。
    // 生产注入 deps.isSessionTrashed（=session-cleanup 回收站 meta/items 只读扫描）；测试可注入
    // deps.trashedSessionIds。dryRun 与 apply 同一过滤（dryRun 清单不列已 trash 会话，⛔ 不误导）。
    // ---------------------------------------------------------------------
    const trashedSet = await trashedIdsOfDeps(deps, [
      ...plan.candidates.map((row) => row.sessionId),
      ...staleToArchive.map((row) => row.sessionId),
    ])
    summary.trashedLookup = typeof deps.isSessionTrashed === 'function' || deps.trashedSessionIds !== undefined
    const archiveCandidates = []
    for (const row of plan.candidates) {
      if (trashedSet.has(row.sessionId)) {
        summary.alreadyTrashed.push({ sessionId: row.sessionId, reason: 'already-trashed', kind: 'worker' })
        trace(`agent cleanup candidate ${row.sessionId} skip=already-trashed (回收站)`)
        continue
      }
      archiveCandidates.push(row)
    }
    const staleToArchiveLive = []
    for (const row of staleToArchive) {
      if (trashedSet.has(row.sessionId)) {
        summary.alreadyTrashed.push({ sessionId: row.sessionId, name: row.name, source: row.source, reason: 'already-trashed', kind: 'stale-manager' })
        trace(`agent cleanup stale-manager ${row.sessionId} skip=already-trashed (回收站)`)
        continue
      }
      staleToArchiveLive.push(row)
    }
    summary.skippedTrashed = summary.alreadyTrashed.length
    summary.planned = archiveCandidates.map((row) => row.sessionId)
    summary.plannedStale = staleToArchiveLive.map((row) => row.sessionId)
    summary.staleToArchive = staleToArchiveLive.map((row) => row.sessionId)
    /**
     * G：dryRun 回执即带 `source`（本环「将归档」条目，state 优先）；执行模式在真正 archiveSession 成功后
     * 以**同一判据**追加（见下方 `archivedNow` 循环）——dryRun 走本赋值、执行模式走 push，二者互斥不重复。
     */
    if (dryRun) {
      summary.archiveSources = [...archiveCandidates, ...staleToArchiveLive].map((row) => {
        const id = textOf(row.sessionId)
        return {
          sessionId: id,
          source: stateArchive.has(id) || archivedSetOf(archiveSeeds).has(id) ? 'state' : 'registry',
          kind: archiveCandidates.includes(row) ? 'worker' : 'stale-manager',
        }
      })
    }
    // ---------------------------------------------------------------------
    // 早期版本 / 0.6.33 Ring2 ⑤：注册表**全行**盘点（含已归档行）。
    // 根因：上面 早期版本 C1 的 pollutionRows 来自 `plan.staleManagers`，已归档行在 stale 阶段被跳过
    // ⇒ 跨区已归档行（e9853c09/d22ce003）永不进入清洗。本路径独立枚举 state.managers 全行分类：
    // 本区 ⇒ 保留（kept:local-registry-row）；跨区 ⇒ 执行模式 removeManagerRow；未知 ⇒ 跳过。
    // dryRun 只出清单（不写 state）；写模式在污染清洗之后追加注册表清洗（幂等：清后不再命中）。
    // ---------------------------------------------------------------------
    const registryPlan = registryManagerPlanFromState(state, {
      workspace,
      // G 分源：archived 只插件源；DSH registry 命中只标 registryArchived（行形状两列并存）。
      stateArchivedSessionIds: stateArchive,
      archiveSeeds,
      archivedSessionIds: registryArchived,
      ...(hasResolver ? { sessionWorkspaceOf: deps.sessionWorkspaceOf } : {}),
    })
    // G：仅 DSH 宿主归档的旧总管（stale 计划 skipReason=registry-archived）计入回执单列（⛔ 不进 excluded.archived）。
    const staleRegistryArchivedIds = (Array.isArray(plan.staleManagersSkipped) ? plan.staleManagersSkipped : [])
      .filter((row) => row.skipReason === REGISTRY_ARCHIVED_SKIP_REASON)
      .map((row) => row.sessionId)
    if (staleRegistryArchivedIds.length > 0) {
      summary.registryArchivedIds = [...new Set([...summary.registryArchivedIds, ...staleRegistryArchivedIds])].sort()
      summary.skipped += staleRegistryArchivedIds.length
      summary.skippedRegistryArchived = staleRegistryArchivedIds.length
    }
    summary.registryRows = registryPlan.rows
    summary.registryCrossRows = registryPlan.cross
    summary.registryKept = registryPlan.local
    summary.registryUnknownSkipped = registryPlan.unknown
    summary.registryResolverAvailable = registryPlan.resolverAvailable
    summary.plannedRegistry = registryPlan.cross.map((row) => row.sessionId)
    if (dryRun) {
      summary.archivedIds = archiveCandidates.map((row) => row.sessionId)
      trace(`agent cleanup dry-run: total=${summary.total} active=${summary.active} candidates=${archiveCandidates.length} staleManagers=${plan.staleManagers.length} staleProtected=${summary.staleManagersSkipped.length} alreadyTrashed=${summary.skippedTrashed} pollution=${summary.pollutionRows.length} unknown=${summary.unknownWorkspaceSkipped.length} registryRows=${summary.registryRows.length} registryCross=${summary.registryCrossRows.length} registryKept=${summary.registryKept.length} registryUnknown=${summary.registryUnknownSkipped.length}`)
      await appendCleanupEvent(deps, workspace, summary)
      // dry-run 也写注册表盘点审计（清单可见；不写 state.managers ⇒ dryRun 语义不变）。
      await appendRegistryCleanupEvent(deps, workspace, summary)
      return summary
    }
    const archivedNow = []
    for (const candidate of archiveCandidates) {
      const sessionId = candidate.sessionId
      if (archived.has(sessionId)) {
        summary.skipped += 1
        trace(`agent cleanup archived ${sessionId} skip=already-archived`)
        continue
      }
      // G 分源：仅 DSH 宿主归档（插件未归档）⇒ 不再重复 archiveSession（宿主侧已归档，跳过），单列可见。
      if (registryArchived.has(sessionId)) {
        summary.skipped += 1
        summary.skippedRegistryArchived = (Number.isFinite(summary.skippedRegistryArchived) ? summary.skippedRegistryArchived : 0) + 1
        const code = hostArchiveAliveRefusedOf(sessionId, state)
        summary.registryArchivedSkipped.push({ sessionId, kind: 'worker', source: 'registry', code, reason: code === 'host-archive-refused-alive-reference' ? '宿主已归档但仍被活跃票/链引用' : '宿主已归档（插件未记退役）' })
        trace(`agent cleanup archived ${sessionId} skip=registry-archived (${code})`)
        continue
      }
      if (typeof deps.archiveSession !== 'function') {
        summary.failed += 1
        summary.failures.push({ sessionId, code: 'archive-unavailable' })
        trace(`agent cleanup archived ${sessionId} failed=archive-unavailable`)
        continue
      }
      try {
        await deps.archiveSession(sessionId, { stopActivity: true })
        archived.add(sessionId)
        archivedNow.push(sessionId)
        summary.archived += 1
        summary.archiveSources.push({ sessionId, source: 'state', kind: 'worker' })
        trace(`agent cleanup archived ${sessionId} ok (source=state)`)
      } catch (error) {
        // 早期版本 R4 [Q2-②]：会话不存在（已被 trash/purge 或宿主无此会话）⇒ skip，不计 failed 噪音。
        if (isMissingSessionErrorOf(error)) {
          summary.skipped += 1
          summary.skippedMissing += 1
          summary.missingSessions.push({ sessionId, kind: 'worker', code: 'session-missing', message: String(error).slice(0, 300) })
          trace(`agent cleanup archived ${sessionId} skip=session-missing`)
          continue
        }
        summary.failed += 1
        const code = typeof error?.code === 'string' ? error.code : 'archive-failed'
        summary.failures.push({ sessionId, code, message: String(error).slice(0, 300) })
        trace(`agent cleanup archived ${sessionId} failed=${code}`)
      }
    }
    // 早期版本 [E]：旧总管归档（仅 includeStaleManagers=true；调用方按 per-chain 模式决定；reuse 绝不自动）。
    // 早期版本 C1：只归档「本区归属已证实」的 stale 行；跨区污染行永不归档、改走污染清洗。
    // 早期版本 R4 [Q2-②]：staleToArchiveLive 已剔除回收站内会话（已 trash 不重复 archive、不计 failed）。
    if (includeStaleManagers === true && staleToArchiveLive.length > 0) {
      if (typeof deps.archiveSession !== 'function') {
        summary.failed += staleToArchiveLive.length
        for (const row of staleToArchiveLive) summary.failures.push({ sessionId: row.sessionId, code: 'archive-unavailable' })
      } else {
        for (const row of staleToArchiveLive) {
          const sessionId = row.sessionId
          if (archived.has(sessionId)) { summary.skipped += 1; continue }
          // G 分源：仅 DSH 宿主归档 ⇒ 不重复 archiveSession（单列 skippedRegistryArchived）。
          if (registryArchived.has(sessionId)) {
            summary.skipped += 1
            summary.skippedRegistryArchived = (Number.isFinite(summary.skippedRegistryArchived) ? summary.skippedRegistryArchived : 0) + 1
            summary.registryArchivedSkipped.push({ sessionId, name: row.name, kind: 'stale-manager', source: 'registry', reason: '宿主已归档（插件未记退役）' })
            trace(`agent cleanup archived stale-manager ${sessionId} skip=registry-archived`)
            continue
          }
          try {
            await deps.archiveSession(sessionId, { stopActivity: true })
            archived.add(sessionId)
            summary.archivedStale.push(sessionId)
            summary.archived += 1
            summary.archiveSources.push({ sessionId, source: 'state', kind: 'stale-manager' })
            trace(`agent cleanup archived stale-manager ${sessionId} ok (workspace=${workspace}; source=state)`)
          } catch (error) {
            if (isMissingSessionErrorOf(error)) {
              summary.skipped += 1
              summary.skippedMissing += 1
              summary.missingSessions.push({ sessionId, kind: 'stale-manager', code: 'session-missing', message: String(error).slice(0, 300) })
              trace(`agent cleanup archived stale-manager ${sessionId} skip=session-missing`)
              continue
            }
            summary.failed += 1
            const code = typeof error?.code === 'string' ? error.code : 'archive-failed'
            summary.failures.push({ sessionId, code, message: String(error).slice(0, 300) })
            trace(`agent cleanup archived stale-manager ${sessionId} failed=${code}`)
          }
        }
      }
    }
    // 早期版本 C1：跨区污染行一次性清洗（只处理**本区** `state.managers` 的污染行；走插件正常写入路径
    // `withState + managers.removeManager`，⛔ 不手改 state 文件、不碰对方工作区）。幂等：清洗后下轮不再命中。
    if (summary.pollutionRows.length > 0) {
      if (typeof deps.withState !== 'function' || typeof deps.removeManagerRow !== 'function') {
        summary.pollutionCleanCode = 'unavailable'
        trace(`agent cleanup: pollution rows found=${summary.pollutionRows.length} but withState/removeManagerRow unavailable ⇒ 只报告不清洗`)
      } else {
        for (const row of summary.pollutionRows) {
          try {
            const removed = await deps.withState(workspace, (live) => deps.removeManagerRow(live, row.sessionId)?.removed === true)
            if (removed === true) {
              summary.cleanedPollution.push(row.sessionId)
              trace(`agent cleanup cleaned cross-workspace registry row ${row.sessionId} (realWorkspace=${row.workspace})`)
            } else {
              summary.pollutionCleanSkipped = [...(Array.isArray(summary.pollutionCleanSkipped) ? summary.pollutionCleanSkipped : []), row.sessionId]
            }
          } catch (error) {
            summary.pollutionCleanCode = 'failed'
            trace(`agent cleanup clean pollution row ${row.sessionId} failed: ${String(error)}`)
          }
        }
      }
    }
    // 早期版本 Ring2 ⑤：注册表**全行**清洗（跨区行含已归档；同一 withState+removeManagerRow 写入路径）。
    // 污染清洗先跑（早期版本 C1 语义不变）；本路径补充覆盖「已归档/非 stale」跨区行。
    // 幂等：清洗后下轮 registryPlan.cross 为空 ⇒ 不再命中、不写注册表事件。
    if (registryPlan.cross.length > 0) {
      if (typeof deps.withState !== 'function' || typeof deps.removeManagerRow !== 'function') {
        summary.registryCleanCode = 'unavailable'
        trace(`agent cleanup: registry cross rows found=${registryPlan.cross.length} but withState/removeManagerRow unavailable ⇒ 只报告不清洗`)
      } else {
        for (const row of registryPlan.cross) {
          const sessionId = row.sessionId
          // 已由污染清洗移除（同一行两路径都命中）⇒ 本路径只记账，不重复 withState。
          if (summary.cleanedPollution.includes(sessionId)) {
            summary.registryCleaned.push(sessionId)
            trace(`agent cleanup cleaned registry cross-workspace row ${sessionId} (via pollution pass; archived=${row.archived === true})`)
            continue
          }
          try {
            const removed = await deps.withState(workspace, (live) => deps.removeManagerRow(live, sessionId)?.removed === true)
            if (removed === true) {
              summary.registryCleaned.push(sessionId)
              trace(`agent cleanup cleaned registry cross-workspace row ${sessionId} (realWorkspace=${row.workspace}; archived=${row.archived === true})`)
            } else {
              summary.registryCleanSkipped = [...(Array.isArray(summary.registryCleanSkipped) ? summary.registryCleanSkipped : []), sessionId]
            }
          } catch (error) {
            summary.registryCleanCode = 'failed'
            trace(`agent cleanup clean registry row ${sessionId} failed: ${String(error)}`)
          }
        }
      }
    }
    summary.archivedIds = archivedNow
    await appendCleanupEvent(deps, workspace, summary)
    await appendRegistryCleanupEvent(deps, workspace, summary)
    return summary
  } catch (error) {
    trace(`agent cleanup internal: ${String(error)}`)
    return { ...summaryBase, ok: false, code: 'internal', message: String(error) }
  }
}

/** append 一条 cleanup 事件（best-effort；无 appendEvent 则跳过）。 */
async function appendCleanupEvent(deps, workspace, summary) {
  if (typeof deps.appendEvent !== 'function') return
  try {
    let payload = {
      kind: AGENT_CLEANUP_EVENT,
      dryRun: summary.dryRun,
      includeOrphans: summary.includeOrphans,
      total: summary.total,
      active: summary.active,
      archived: summary.archived,
      skipped: summary.skipped,
      failed: summary.failed,
      planned: summary.planned,
      // 早期版本 [E]：旧总管盘点/归档分列（看板/报告可区分 worker 与 manager）。
      staleManagers: Array.isArray(summary.staleManagers) ? summary.staleManagers.map((row) => row.sessionId) : [],
      // 早期版本 C2：被保护跳过的旧总管 + 判定依据（审计可读）。
      staleManagersSkipped: Array.isArray(summary.staleManagersSkipped) ? summary.staleManagersSkipped : [],
      staleGraceMs: Number.isFinite(summary.staleGraceMs) ? summary.staleGraceMs : undefined,
      // 早期版本 C1：跨区污染行（永不归档）+ 无法判定归属（保守跳过）。
      pollutionRows: Array.isArray(summary.pollutionRows) ? summary.pollutionRows : [],
      cleanedPollution: Array.isArray(summary.cleanedPollution) ? summary.cleanedPollution : [],
      unknownWorkspaceSkipped: Array.isArray(summary.unknownWorkspaceSkipped) ? summary.unknownWorkspaceSkipped : [],
      archivedStale: Array.isArray(summary.archivedStale) ? summary.archivedStale : [],
      // 早期版本 Ring2 ⑤：注册表全行盘点/清洗（本区保留 / 跨区清洗 / 未知跳过；含已归档行）。
      registryRows: Array.isArray(summary.registryRows) ? summary.registryRows : [],
      registryCrossRows: Array.isArray(summary.registryCrossRows) ? summary.registryCrossRows : [],
      registryCleaned: Array.isArray(summary.registryCleaned) ? summary.registryCleaned : [],
      registryKept: Array.isArray(summary.registryKept) ? summary.registryKept : [],
      registryUnknownSkipped: Array.isArray(summary.registryUnknownSkipped) ? summary.registryUnknownSkipped : [],
      archivedIds: summary.archivedIds,
      /**
       * G 分源（沿用既有 `agent/cleanup` kind；⛔ 不新增事件 kind）：
       *  - `registryArchivedIds`：仅被 DSH 宿主归档表命中（插件零归档）的会话 ⇒ ⛔ 不在 archivedIds/archived 里；
       *  - `archiveSources`：每条归档判定 `{sessionId, source:'state'|'registry', kind}`（state 优先）；
       *  - `registryArchivedSkipped` / `skippedRegistryArchived`：执行阶段因宿主已归档跳过（附原因码）。
       */
      registryArchivedIds: Array.isArray(summary.registryArchivedIds) ? summary.registryArchivedIds : [],
      archiveSources: Array.isArray(summary.archiveSources) ? summary.archiveSources : [],
      registryArchivedSkipped: Array.isArray(summary.registryArchivedSkipped) ? summary.registryArchivedSkipped : [],
      skippedRegistryArchived: Number.isFinite(summary.skippedRegistryArchived) ? summary.skippedRegistryArchived : 0,
      // 早期版本 R4 [Q2-②]：回收站内会话 skip 分类 + 不存在会话 skip 分类（审计可读；⛔ 不计 failed）。
      alreadyTrashed: Array.isArray(summary.alreadyTrashed) ? summary.alreadyTrashed : [],
      skippedTrashed: Number.isFinite(summary.skippedTrashed) ? summary.skippedTrashed : 0,
      missingSessions: Array.isArray(summary.missingSessions) ? summary.missingSessions : [],
      skippedMissing: Number.isFinite(summary.skippedMissing) ? summary.skippedMissing : 0,
      trashedLookup: summary.trashedLookup === true,
      orphans: summary.orphans.map((row) => row.sessionId),
      reason: summary.reason,
      at: new Date().toISOString(),
    }
    // 早期环5 R5-A：L1 事件去重（生产接线时 deps.registryEventCompaction=true；
    // 存储失败 ⇒ 保留旧三写格式兜底，不丢证据）。
    if (deps.registryEventCompaction === true) {
      const compacted = await compactRegistryAuditForEvent(workspace, payload)
      payload = compacted.payload
    }
    await deps.appendEvent(workspace, payload)
  } catch {
    /* best-effort */
  }
}

/**
 * 早期版本 C1 + 早期版本 Ring2 ⑤：注册表清洗审计事件（`manager/registry-cleaned`；dry-run 也写：清单可见）。
 *
 * `rows` = 本次命中的**跨区注册表行清单**（含已归档；污染行与全行盘点行按 sessionId 合并去重），
 * 行形状 `{sessionId,name,workspace,archived,reason}`；`cleaned` = 本次实际移除的 sessionId 并集
 * （污染清洗 + 注册表清洗）；`skipped` = 本区保留（`kept:local-registry-row`）+ 未知归属
 * （`unknown`）+ 移除未命中/失败行（附 reason）；`at` = 审计时间。
 *
 * 幂等：无跨区行 ⇒ 不写事件（清洗后再次执行不再命中）。
 */
async function appendRegistryCleanupEvent(deps, workspace, summary) {
  if (typeof deps.appendEvent !== 'function') return
  const pollutionRows = Array.isArray(summary.pollutionRows) ? summary.pollutionRows : []
  const registryCrossRows = Array.isArray(summary.registryCrossRows) ? summary.registryCrossRows : []
  const rows = []
  const seen = new Set()
  const pushRow = (row) => {
    const sessionId = textOf(row?.sessionId)
    if (sessionId === '' || seen.has(sessionId)) return
    seen.add(sessionId)
    rows.push({
      sessionId,
      name: textOf(row?.name) || 'manager',
      workspace: textOf(row?.workspace),
      archived: row?.archived === true,
      // G 分源：registry 审计行也带 registryArchived / archivedSource（行形状来自 registryManagerPlanFromState）。
      registryArchived: row?.registryArchived === true,
      archivedSource: textOf(row?.archivedSource) === '' ? null : textOf(row?.archivedSource),
      reason: textOf(row?.reason) || REGISTRY_ROW_REASONS.crossWorkspace,
    })
  }
  // 污染行（早期版本 C1）先入（兼容旧断言：单跨区行时 rows=[该行]）；注册表行补齐 archived/workspace 细节。
  for (const row of registryCrossRows) pushRow(row)
  for (const row of pollutionRows) pushRow({ ...row, reason: REGISTRY_ROW_REASONS.crossWorkspace })
  if (rows.length === 0) return
  const cleaned = [...new Set([
    ...(Array.isArray(summary.cleanedPollution) ? summary.cleanedPollution : []),
    ...(Array.isArray(summary.registryCleaned) ? summary.registryCleaned : []),
  ])]
  const skipped = []
  for (const row of [...(Array.isArray(summary.registryKept) ? summary.registryKept : []), ...(Array.isArray(summary.registryUnknownSkipped) ? summary.registryUnknownSkipped : [])]) {
    const sessionId = textOf(row?.sessionId)
    if (sessionId === '') continue
    skipped.push({
      sessionId,
      name: textOf(row?.name) || 'manager',
      workspace: textOf(row?.workspace),
      archived: row?.archived === true,
      reason: textOf(row?.reason) || REGISTRY_ROW_REASONS.unknown,
    })
  }
  for (const sessionId of Array.isArray(summary.registryCleanSkipped) ? summary.registryCleanSkipped : []) {
    skipped.push({ sessionId, reason: 'remove-not-applied' })
  }
  try {
    await deps.appendEvent(workspace, {
      kind: MANAGER_REGISTRY_CLEANED_EVENT,
      dryRun: summary.dryRun,
      workspace,
      reason: summary.reason,
      rows,
      cleaned,
      skipped,
      ...(summary.registryCleanCode === null || summary.registryCleanCode === undefined ? {} : { code: summary.registryCleanCode }),
      at: new Date().toISOString(),
    })
  } catch {
    /* best-effort */
  }
}
