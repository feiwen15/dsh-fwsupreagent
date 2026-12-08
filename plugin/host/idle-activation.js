/**
 * idle-activation.js — 早期版本 / 0.6.50 R3 / D2 口径 v2
 *
 * 用户原文（逐字，plan §3b M2）：
 * 「然后watchdog修改计划回退，搞一下scope没收口，无活跃任务或lead超过1小时没激活时，激活lead要求继续就行。」
 *
 * 本模块 = **纯函数决策层**（零 IO / 零副作用 / 永不抛），host 接线在 `watchdog-runner.js#scanOnce`
 * 的活动闸**之前**（空闲激活的定义域恰是「无活跃任务」；挂在闸后会永不触发）。
 *
 * 触发条件（早期版本 S 环口径，全部满足才 nudge）：
 *  ① scope 未收口：`normalizeScopes(state)` 中非 archived scope 经 `deriveScopeView` 派生后
 *     `buildClosureItemsLeft(view)` 非空；
 *  ② **无进行中任务**：`selfCheckTaskCountsOf(state)` 的 running=0 且链行无 status=running
 *     （**排队/暂停/待收口不算进行中** ⇒ 仍属空闲，可提醒；逐字口径「scope 没有进行中则隔 20 分钟激活」）；
 *  ③ lead 最后激活 > 阈值（settings `idleActivationMinutes`，默认 20；`0`=关闭空闲激活；无读数 ⇒ fail-closed 不 nudge）；
 *  ④ 工作区未暂停 / 未静默 / 无生效中的秘书 hold（既有暂停与 hold 语义优先）；
 *  ⑤ **每 ≥ 阈值分钟重复提醒**（早期版本 S 环：原「同一空闲窗口只提醒一次」改为周期提醒）：
 *     `state.idleActivation.lastNudgeAt` 之后 lead 无活动且距上次提醒 ≥ 阈值 ⇒ 再提醒一次；
 *     lead 活动前移（用户回复/lead 回合）或 scope 收口 ⇒ 自然停止（清标记）。
 *
 * ⛔ 不建票/不建链/不派单、不改 lead 状态；注入文案固定含「继续：scope 未收口，请推进」。
 *
 * 依赖：
 */

import { SUPERAGENT_DIR } from './workspace-root.js'
import { deriveScopeView, normalizeScopes, workspacePauseReading, workspaceSilentReading } from './scopes.js'
import { activeChainItemKeysOf, buildClosureItemsLeft, closureKindOf } from './scope-closure.js'
import { selfCheckTaskCountsOf } from './active-tasks.js'
// T-20261204-580（nudge3 A2）：**scope 级暂停判据**复用 pause-core 既有单点
// （`isUserPaused`/`hasPauseRequest`；⛔ 不自造第二套暂停判定，也不改 workspace 级 `workspacePauseReading` 优先级）。
import { hasPauseRequest, isUserPaused } from './pause-core.js'
// 早期版本-F11 环1：链停滞候选 B 的失败族/状态判定复用既有单点
// （`status-normalize.js`：链六态归一 + needs-you 原因 + 失败族枚举；⛔ 不自造第二套词表）。
import {
  deriveChainNeedsYouReason,
  fromChainStatus,
  normalizeChain,
  textOf,
  TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS,
} from './status-normalize.js'
// 早期版本 R7-B2 / M-03：时间解析单源（原本地 toMs 副本删除；Date 支持由 time.js 提供）。
import { toMs } from './time.js'

/** 默认阈值（分钟）。早期版本 S 环：默认 20（每 ≥20 分钟重复提醒）。 */
export const IDLE_ACTIVATION_DEFAULTS = Object.freeze({
  idleActivationMinutes: 20,
})

/** 阈值范围（与 settings schema 一致；越界 ⇒ 默认；`0`=关闭空闲激活）。 */
export const IDLE_ACTIVATION_LIMITS = Object.freeze({
  idleActivationMinutes: { min: 0, max: 1440 },
})

/** 事件 kind（host 接线写 events.jsonl）。 */
export const IDLE_ACTIVATION_EVENTS = Object.freeze({
  NUDGE: 'idle/nudge',
  NUDGE_UNAVAILABLE: 'idle/nudge-unavailable',
  LIFENESS_ALERT: 'lead-liveness/alert',
  LIFENESS_CLEARED: 'lead-liveness/cleared',
})

/** `state.idleActivation` schema 版本。 */
export const IDLE_ACTIVATION_SCHEMA_VERSION = 1

/** 稳定窗口 key 前缀（lead 会话维度；无 lead 用 `workspace`）。 */
const WINDOW_KEY_PREFIX = 'idle-window'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** FNV-1a 32bit（稳定短哈希；仅做窗口/签名区分，不承载安全语义）。 */
function shortHashOf(value) {
  const text = typeof value === 'string' ? value : String(value ?? '')
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 阈值毫秒（settings.idleActivationMinutes；`0`=关闭 ⇒ 返回 0；非法 ⇒ 默认 20，越界 ⇒ 默认；永不抛）。
 * @param {object} settings workspace settings
 * @returns {number}
 */
function idleActivationThresholdMsOf(settings) {
  const raw = isObject(settings) ? settings.idleActivationMinutes : undefined
  const limit = IDLE_ACTIVATION_LIMITS.idleActivationMinutes
  // 0.6.75 新加批 A：`0` 合法且表示**关闭**（不再回落默认 20）；非法/越界仍回落默认。
  const minutes = Number.isInteger(raw) && raw >= limit.min && raw <= limit.max ? raw : IDLE_ACTIVATION_DEFAULTS.idleActivationMinutes
  return minutes * 60000
}

/**
 * 派生「未收口 scope 摘要」——D1 条件① + D2/D5 候选桶的**同一来源**（单一来源，⛔ 不两套算法）。
 *
 * 口径：非 archived scope → `deriveScopeView`（生产源文档由调用方预读注入 sources）→
 * `buildClosureItemsLeft(view)` 非空 ⇒ 记一条 open scope（含 itemsLeft 全量；展示层自行截断）。
 *
 * @param {object} state storage.readState() 结果
 * @param {{nowMs?:number, sources?:object, scopesList?:object[]}} [options]
 *   `sources`: scopeId → readScopeSourceParsed 结果（缺省 {} ⇒ 源-backed 项按不可用/未完成保守计入）
 * @returns {{openScopes:Array<object>, openItemCount:number, scopeSignature:string, scopeIds:string[]}}
 */
export function openScopeSummaryOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  let scopesList = Array.isArray(opts.scopesList) ? opts.scopesList : []
  if (scopesList.length === 0) {
    try { scopesList = normalizeScopes(state) } catch { scopesList = [] }
  }
  const ctx = {
    nowMs,
    tickets: isObject(state?.tickets) ? state.tickets : {},
    chains: isObject(state?.chains) ? state.chains : {},
    // 早期版本 / F9-B R3：watchdog 侧 scope 派生同口径读 item.state
    // （≥2 ⇒ 持久值权威；v1/缺失 ⇒ 旧派生；无活跃/未收口判定不因读法切换而漂移）。
    ...(Number.isInteger(state?.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
    scopes: scopesList,
    sources: isObject(opts.sources) ? opts.sources : {},
    paused: false,
    silent: false,
    runningWorkers: 0,
    maxConcurrentWorkers: 1,
  }
  const openScopes = []
  let openItemCount = 0
  try {
    for (const scope of scopesList) {
      if (!isObject(scope) || scope.archived === true) continue
      let view
      try { view = deriveScopeView(scope, ctx) } catch { continue }
      let itemsLeft = []
      try { itemsLeft = buildClosureItemsLeft(view) } catch { itemsLeft = [] }
      if (itemsLeft.length === 0) continue
      openItemCount += itemsLeft.length
      openScopes.push({
        id: textOf(scope.id),
        title: textOf(scope.title) || textOf(scope.id),
        sourcePath: textOf(scope.sourcePath),
        progress: isObject(view.progress) ? { total: view.progress.total ?? itemsLeft.length, done: view.progress.done ?? 0, text: textOf(view.progress.text) } : null,
        itemsLeft,
        itemsLeftCount: itemsLeft.length,
      })
    }
  } catch { /* fail-soft：返回已收集部分（不抛、不伪造） */ }
  const scopeIds = openScopes.map((row) => row.id).filter((id) => id !== '')
  const signature = shortHashOf(JSON.stringify({
    scopes: openScopes.map((row) => [row.id, row.itemsLeft.map((item) => [textOf(item.key), textOf(item.state), textOf(item.kind)])]),
  }))
  return { openScopes, openItemCount, scopeSignature: signature, scopeIds }
}

/**
 * 条件②：无活跃任务（逐字口径 = 无 running/queued 票、无 running 链）。
 *
 * `selfCheckTaskCountsOf` 的任务口径已把链算 1、执行单元折叠、任务链入口不计；再显式核对链行 status=running
 * （防「链 running 但票尚未物化」被漏计）。
 *
 * @param {object} state
 * @returns {{noActiveTasks:boolean, running:number, queued:number, runningChains:string[]}}
 */
export function noActiveTasksOf(state) {
  let counts = { running: 0, queued: 0 }
  try { counts = selfCheckTaskCountsOf(state) } catch { counts = { running: 0, queued: 0 } }
  const runningChains = []
  try {
    for (const [chainId, chain] of Object.entries(isObject(state?.chains) ? state.chains : {})) {
      if (isObject(chain) && textOf(chain.status) === 'running') runningChains.push(chainId)
    }
  } catch { /* fail-soft */ }
  const running = Number.isFinite(counts.running) && counts.running > 0 ? counts.running : 0
  const queued = Number.isFinite(counts.queued) && counts.queued > 0 ? counts.queued : 0
  return {
    noActiveTasks: running === 0 && queued === 0 && runningChains.length === 0,
    running,
    queued,
    runningChains,
  }
}

/**
 * **scope 活动门**（早期版本 S 环）。
 *
 * 工作条件 = 存在「进行中/排队/暂停/收口中」的 scope：非 archived scope 且
 *  - 有未勾销项（`openScopeSummaryOf` 的 openItemCount>0：ready/running/blocked/needsUser/failed/deferred 均算
 *    「收口中」；含排队/暂停项）；或
 *  - 工作区暂停中且有非归档 scope（暂停中的 scope 仍算活跃——按用户要求也工作）。
 * 全部 scope 已归档 / 无 scope ⇒ active=false（watchdog 不扫描/不自检/不注入/不提示）。
 * 纯函数 / 零 IO / 永不抛（**不读源文档**：sourcePath scope 按不可用保守计入未勾销 ⇒ fail-safe 视为活跃）。
 *
 * @param {object} state storage.readState() 结果
 * @param {{nowMs?:number}} [options]
 * @returns {{active:boolean, reason:string, openScopeCount:number, openItemCount:number, unarchivedScopeCount:number, scopeIds:string[], paused:boolean}}
 */
export function scopeActivityOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  let unarchivedScopeCount = 0
  try {
    for (const scope of normalizeScopes(state)) {
      if (isObject(scope) && scope.archived !== true) unarchivedScopeCount += 1
    }
  } catch { unarchivedScopeCount = 0 }
  let summary = { openScopes: [], openItemCount: 0, scopeIds: [] }
  try { summary = openScopeSummaryOf(state, { nowMs }) } catch { /* fail-soft：按无未勾销项 */ }
  const openItemCount = Number.isFinite(summary.openItemCount) && summary.openItemCount > 0 ? summary.openItemCount : 0
  const openScopeCount = Array.isArray(summary.openScopes) ? summary.openScopes.length : 0
  const scopeIds = Array.isArray(summary.scopeIds) ? summary.scopeIds : []
  let paused = false
  try { paused = pauseSilentReadingOf(state, nowMs).paused === true } catch { paused = false }
  const hasOpen = unarchivedScopeCount > 0 && openItemCount > 0
  const pausedActive = unarchivedScopeCount > 0 && paused
  const active = hasOpen || pausedActive
  const reason = active
    ? (hasOpen ? 'open-scope-items' : 'paused-scope')
    : (unarchivedScopeCount === 0 ? 'no-scopes' : 'no-open-items')
  return { active, reason, openScopeCount, openItemCount, unarchivedScopeCount, scopeIds, paused }
}

/**
 * **无进行中任务**判定（早期版本 S 环；排队/暂停**不算**进行中 ⇒ 可提醒）。
 * 任务口径同 `selfCheckTaskCountsOf`（链算 1、执行单元折叠、任务链入口不计），只取 running 分量；
 * 另显式核对链行 status=running（防「链 running 但票尚未物化」被漏计）。
 * @param {object} state
 * @returns {{noRunningTasks:boolean, running:number, queued:number, runningChains:string[]}}
 */
export function noRunningTasksOf(state) {
  let counts = { running: 0, queued: 0 }
  try { counts = selfCheckTaskCountsOf(state) } catch { counts = { running: 0, queued: 0 } }
  const runningChains = []
  try {
    for (const [chainId, chain] of Object.entries(isObject(state?.chains) ? state.chains : {})) {
      if (isObject(chain) && textOf(chain.status) === 'running') runningChains.push(chainId)
    }
  } catch { /* fail-soft */ }
  const running = Number.isFinite(counts.running) && counts.running > 0 ? counts.running : 0
  const queued = Number.isFinite(counts.queued) && counts.queued > 0 ? counts.queued : 0
  return {
    noRunningTasks: running === 0 && runningChains.length === 0,
    running,
    queued,
    runningChains,
  }
}

/**
 * lead 最后激活时间（ms）：只取 live 活动读数（R1/T-20261205-676：⛔ 不再回退 `state.leadSession.at`）；
 * 不可得 ⇒ undefined（**fail-closed：不知道就不 nudge**）。
 * @param {object} state
 * @param {number|string|Date} [liveActivity] 注入的 live 活动读数（`activityOf`）
 * @returns {number|undefined}
 */
function leadLastActivityMsOf(state, liveActivity) {
  // R1（T-20261205-676）：⛔ 不再回退 state.leadSession.at；读数不可得 ⇒ undefined（fail-closed，不催）。
  return toMs(liveActivity)
}

/**
 * R4 失败策略（T8）——**插件自身注入的会话事件识别**（「idle 自身注入不计 lead 活动」单一来源）。
 *
 * 背景【已核实】（`_tmp/0.6.75/r4-attempt1/probe-projcache-mtime.log`）：播客 `agent.inject` 会被宿主记成
 * `agent/inbox/spliced` 会话事件（`data.inserted[]`，来源 `source.kind='agent-message'` +
 * `source.superagent.plugin='superagent'`），插件自己的 `session/event` 监听器把它当 lead 活动
 * ⇒ 下一 tick `lead-resumed` 重置空闲窗口 ⇒ 自反馈重复 nudge。
 *
 * 判定口径（只认来源标记，⛔ 不按正文/文案猜）：
 *  - `source.superagent.plugin === 'superagent'` —— `teams.buildAgentMessageOf` 给所有跨会话注入
 *    （含 idle nudge / 唤醒 followup）写的标准来源结构；
 *  - `source.kind === 'plugin'` 或以 `plugin:` 开头 —— 旧 notifier 扁平来源字段（向后兼容）；
 * 其余（真实用户 `source.kind==='user'`、助手/工具事件、子代理报告等）一律**不算**插件注入。
 * @param {object} message user 消息（`{role,content,source}`）
 * @returns {boolean}
 */
export function isPluginInjectedMessageOf(message) {
  if (!isObject(message)) return false
  const source = isObject(message.source) ? message.source : {}
  const superagent = isObject(source.superagent) ? source.superagent : {}
  if (textOf(superagent.plugin) === 'superagent') return true
  const kind = textOf(source.kind)
  return kind === 'plugin' || kind.startsWith('plugin:')
}

/**
 * R4（T8）：`session/event` 事件是否为**插件自身注入**。
 *
 * 支持三种消息承载形状（与宿主/插件实际事件逐字对齐）：
 *  - `agent/inbox/spliced`：`data.inserted[]`（实测形状，见 probe 证据）；
 *  - `user/message`：`data.message`（或 `data` 本身即消息）；
 *  - 其它：`data.source` 存在时按「data 本身即消息」判定。
 * 批次里**全部**消息都带插件来源 ⇒ true；混合批次（含真实消息）⇒ false（保守计入活动）。
 * @param {object} event 会话事件 `{type,data}`
 * @returns {boolean}
 */
export function isPluginInjectedSessionEvent(event) {
  if (!isObject(event)) return false
  const data = isObject(event.data) ? event.data : {}
  const messages = []
  if (isObject(data.message)) messages.push(data.message)
  const inserted = Array.isArray(data.inserted) ? data.inserted : []
  for (const row of inserted) if (isObject(row)) messages.push(row)
  if (messages.length === 0 && isObject(data.source)) messages.push(data)
  if (messages.length === 0) return false
  return messages.every((row) => isPluginInjectedMessageOf(row))
}

/**
 * R4（T8）：插件注入后 projcache mtime 的**归因窗口**。
 * 宿主投影缓存 write-behind `writeIntervalMs=5000`（实测注入事件后 +5,004ms 刷新 mtime，
 * 见 `_tmp/0.6.75/r4-attempt1/probe-projcache-mtime.log`）；窗口放宽到 60s 留调度抖动余量：
 * 该窗口内刷新的 mtime 视为**注入副作用**，不作为 lead 活动读数（窗口内真实活动被忽略 ≤60s，
 * 对 20min 阈值影响可忽略；超出窗口的 mtime 照常计入）。
 */
export const PLUGIN_INJECT_ACTIVITY_SLACK_MS = 60 * 1000

/**
 * R4（T8）：**lead 活动读数**（空闲激活/唤醒目标选择用；纯函数）。
 *
 * `max(进程内真实活动表, projcache mtime)`，但**剔除插件自身注入造成的 mtime 刷新**：
 * `projcacheMtimeMs <= pluginInjectAtMs + PLUGIN_INJECT_ACTIVITY_SLACK_MS` ⇒ 该 mtime 归因注入、不计。
 * 都无读数 ⇒ undefined（调用方 fail-closed）。与 `index.js#bestActivityMsOf`（escalation/stall 口径）
 * 分开：那边保持 max(live,mtime) 不动，⛔ 改其它消费面。
 * @param {{realActivityMs?:number, projcacheMtimeMs?:number, pluginInjectAtMs?:number}} input
 * @returns {number|undefined}
 */
export function leadActivityMsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const live = Number.isFinite(i.realActivityMs) ? i.realActivityMs : undefined
  let mtime = Number.isFinite(i.projcacheMtimeMs) ? i.projcacheMtimeMs : undefined
  const pluginAt = Number.isFinite(i.pluginInjectAtMs) ? i.pluginInjectAtMs : undefined
  if (mtime !== undefined && pluginAt !== undefined && mtime <= pluginAt + PLUGIN_INJECT_ACTIVITY_SLACK_MS) {
    mtime = undefined
  }
  const candidates = [live, mtime].filter((value) => value !== undefined)
  return candidates.length === 0 ? undefined : Math.max(...candidates)
}

/** 读 `state.idleActivation` 归一化行（非法 ⇒ null）。 */
function idleActivationRecordOf(state) {
  const raw = isObject(state?.idleActivation) ? state.idleActivation : undefined
  if (raw === undefined) return null
  const lastNudgeAt = textOf(raw.lastNudgeAt)
  if (lastNudgeAt === '') return null
  return {
    schemaVersion: IDLE_ACTIVATION_SCHEMA_VERSION,
    windowKey: textOf(raw.windowKey),
    scopeSignature: textOf(raw.scopeSignature),
    scopeIds: Array.isArray(raw.scopeIds) ? raw.scopeIds.filter((id) => typeof id === 'string' && id !== '') : [],
    openItemCount: Number.isFinite(raw.openItemCount) ? raw.openItemCount : 0,
    lastNudgeAt,
    leadActivityAtNudge: textOf(raw.leadActivityAtNudge) || null,
    status: textOf(raw.status) === 'unavailable' ? 'unavailable' : 'nudged',
    injectedTo: textOf(raw.injectedTo) || null,
    injectedMode: textOf(raw.injectedMode) || null,
    injectedOk: raw.injectedOk === true,
    injectedCode: textOf(raw.injectedCode) || null,
    attempts: Number.isFinite(raw.attempts) ? raw.attempts : 1,
  }
}

/** 工作区暂停/静默读数（复用既有单点实现；失败 ⇒ 不判暂停）。 */
function pauseSilentReadingOf(state, nowMs) {
  let paused = false
  let silent = false
  try { paused = workspacePauseReading(state)?.paused === true } catch { paused = false }
  try { silent = workspaceSilentReading(state, nowMs)?.silent === true } catch { silent = false }
  return { paused, silent }
}

/**
 * 空闲激活决策（纯函数；D1 唯一判定点）。
 *
 * @param {object} input
 * @param {object} input.state storage.readState() 结果
 * @param {number} [input.nowMs]
 * @param {number|string|Date} [input.liveLeadActivityMs] `activityOf` 读数（live 表→projcache mtime）
 * @param {object} [input.settings] workspace settings（`idleActivationMinutes`）
 * @param {object} [input.sources] scope 源文档预读结果
 * @param {boolean} [input.holdActive] 秘书 hold 生效中（既有语义：静默周期注入）
 * @param {string} [input.workspace]
 * @returns {{trigger:boolean, reason:string, thresholdMs:number, idleMs:number|null, leadLastActivityMs:number|null,
 *   openScopeSummary:object, noActiveTasks:boolean, record:object|null, resetPrevious:boolean,
 *   windowKey:string, paused:boolean, silent:boolean}}
 */
export function idleActivationDecisionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const thresholdMs = idleActivationThresholdMsOf(i.settings)
  const openScopeSummary = openScopeSummaryOf(i.state, { nowMs, sources: i.sources })
  // 早期版本 S 环：空闲提醒条件＝**无进行中任务**（排队/暂停/待收口仍算空闲；原 running+queued=0 口径覆盖）。
  const active = noRunningTasksOf(i.state)
  const { paused, silent } = pauseSilentReadingOf(i.state, nowMs)
  const leadLastActivityMs = leadLastActivityMsOf(i.state, i.liveLeadActivityMs)
  const record = idleActivationRecordOf(i.state)
  const windowKey = `${WINDOW_KEY_PREFIX}:${openScopeSummary.scopeSignature}`
  const base = {
    trigger: false,
    reason: '',
    thresholdMs,
    idleMs: leadLastActivityMs === undefined ? null : Math.max(0, nowMs - leadLastActivityMs),
    leadLastActivityMs: leadLastActivityMs === undefined ? null : leadLastActivityMs,
    openScopeSummary,
    noActiveTasks: active.noActiveTasks,
    record,
    resetPrevious: false,
    windowKey,
    paused,
    silent,
  }
  if (openScopeSummary.openItemCount === 0) {
    // scope 已收口 ⇒ 旧窗口记录自然失效（重置标记；host 侧可清）。
    return { ...base, reason: 'no-open-scope', resetPrevious: record !== null }
  }
  // 0.6.75 新加批 A：`idleActivationMinutes=0` = 关闭空闲激活（不触发、不落新登记）；
  // 放在暂停/静默之前（关闭优先于其它抑制原因；`resetPrevious` 语义不受影响）。
  if (thresholdMs <= 0) return { ...base, reason: 'disabled' }
  if (paused) return { ...base, reason: 'workspace-paused' }
  if (silent) return { ...base, reason: 'workspace-silent' }
  if (i.holdActive === true) return { ...base, reason: 'secretary-hold' }
  if (active.noRunningTasks !== true) return { ...base, reason: 'active-tasks' }
  if (leadLastActivityMs === undefined) return { ...base, reason: 'lead-activity-unknown' }
  // 早期版本-F11 环1：**同轮/邻轮不重复催** ——
  // watchdog 周期自检刚通过「scope 督促」注入过一行（`state.selfCheck.scopeNudge`，20min 窗口内）⇒
  // 本窗口空闲激活不再重复提醒（两个通道同一目的，一次窗口一条即可；既有空闲语义在无督促记录时零变化）。
  if (i.scopeNudgeRecent === true) return { ...base, reason: 'scope-nudge-deduped' }
  // ⑤ 早期版本 S 环：同一空闲窗口改**周期提醒**——lead 仍无活动（未越过上次提醒）且距上次提醒 ≥ 阈值 ⇒ 再提醒；
  //    < 阈值 ⇒ 不重复。lead 活动前移（用户回复/lead 回合）⇒ 重置旧标记（新窗口，等下个阈值）；scope 收口 ⇒ 上方 no-open-scope。
  if (record !== null) {
    const nudgedMs = toMs(record.lastNudgeAt)
    if (nudgedMs !== undefined && leadLastActivityMs > nudgedMs) {
      return { ...base, reason: 'lead-resumed', resetPrevious: true }
    }
    if (nudgedMs !== undefined && nowMs - nudgedMs >= thresholdMs) {
      return { ...base, reason: 'scope-open-idle-repeat', trigger: true }
    }
    return { ...base, reason: 'same-idle-window-deduped' }
  }
  if (nowMs - leadLastActivityMs < thresholdMs) return { ...base, reason: 'lead-recently-active' }
  return { ...base, reason: 'scope-open-idle', trigger: true }
}

/**
 * 空闲激活注入文本（一行 + 计数 + 指针；固定含用户口径句「继续：scope 未收口，请推进」；
 * 0.6.75 新加批 A 追加等待提示「若在等用户回复：请重提问句」——同在一行，⛔ 不含用户原话/本机路径正文）。
 * @param {{workspace?:string, scopeIds?:string[], openItemCount?:number}} [input]
 * @returns {string}
 */
export function buildIdleNudgeText(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace) || '<workspace>'
  const scopeIds = Array.isArray(i.scopeIds) ? i.scopeIds.filter((id) => typeof id === 'string' && id !== '') : []
  const count = Number.isFinite(i.openItemCount) && i.openItemCount > 0 ? i.openItemCount : 0
  const scopeText = scopeIds.length === 0 ? '（scope 明细见 state）' : scopeIds.slice(0, 3).join('、')
  return `继续：scope 未收口，请推进。未勾销 ${count} 项（${scopeText}）｜指针：${workspace}/${SUPERAGENT_DIR}/state.json（scopes[].closure / followups）｜superagent_scope_list｜若在等用户回复：请重提问句｜（插件空闲激活自动注入；⛔ 不建票不派单）`
}

/**
 * 生成待写 `state.idleActivation` 记录（host 用 withState 写；纯函数）。
 * @param {object} input `{decision, nowMs, injectedTo, injectedMode, injectedOk, injectedCode}`
 * @returns {object}
 */
export function buildIdleActivationRecord(input = {}) {
  const i = isObject(input) ? input : {}
  const decision = isObject(i.decision) ? i.decision : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const summary = isObject(decision.openScopeSummary) ? decision.openScopeSummary : {}
  const ok = i.injectedOk === true
  return {
    schemaVersion: IDLE_ACTIVATION_SCHEMA_VERSION,
    windowKey: textOf(decision.windowKey),
    scopeSignature: textOf(summary.scopeSignature),
    scopeIds: Array.isArray(summary.scopeIds) ? summary.scopeIds.slice(0, 20) : [],
    openItemCount: Number.isFinite(summary.openItemCount) ? summary.openItemCount : 0,
    lastNudgeAt: new Date(nowMs).toISOString(),
    leadActivityAtNudge: Number.isFinite(decision.leadLastActivityMs) ? new Date(decision.leadLastActivityMs).toISOString() : null,
    status: ok ? 'nudged' : 'unavailable',
    injectedTo: textOf(i.injectedTo) || null,
    injectedMode: textOf(i.injectedMode) || null,
    injectedOk: ok,
    injectedCode: textOf(i.injectedCode) || null,
    attempts: 1,
    at: new Date(nowMs).toISOString(),
  }
}

/**
 * D2b-1 liveness 只读判定（纯函数；**不改任何状态机**，只产出告警行候选）。
 *
 * 口径（plan §1 D4 + §2b D2b-1）：
 *  - lead 会话**不可解析/解析不到**（`resolveLead` 失败或 sessionId 空）且本区存在待推进事实
 *    （活跃任务 / 未收口 scope / 待处置项）⇒ `lead-unresolvable` critical；
 *  - lead 可解析但最后活动 > 阈值且**存在待处置项**（needsYou 任务 —— 与 `active-tasks.js#selfCheckTaskCountsOf`
 * 同口径，含归一化六态/执行单元折叠/supersededBy 历史 interrupted 排除；/ open escalation / needsUser followup）
 *    ⇒ `lead-inactive` critical；
 *  - 恢复后由 host 侧 merge 的冷却窗口收敛（不重复；20min 后自然清除）。
 *
 * @param {object} input `{state, nowMs, settings, leadResolution:{ok,sessionId,code}, liveLeadActivityMs, counts:{running,queued}, openScopeCount}`
 * @returns {{alert:object|null, reason:string, leadLastActivityMs:number|null}}
 */
export function leadLivenessDecisionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const thresholdMs = idleActivationThresholdMsOf(i.settings)
  const state = i.state
  const resolution = isObject(i.leadResolution) ? i.leadResolution : {}
  const leadSessionId = textOf(resolution.sessionId)
  const leadLastActivityMs = leadLastActivityMsOf(state, i.liveLeadActivityMs)
  const counts = isObject(i.counts) ? i.counts : {}
  const running = Number.isFinite(counts.running) && counts.running > 0 ? counts.running : 0
  const queued = Number.isFinite(counts.queued) && counts.queued > 0 ? counts.queued : 0
  const openScopeCount = Number.isFinite(i.openScopeCount) && i.openScopeCount > 0 ? i.openScopeCount : 0
  // 待处置项（只读统计，不用 needsAttentionOf 以免把 watchdog 自身告警算进来造成自激）。
  // 早期版本 R3 G6：needs_you 任务数**复用单一口径**
  // `active-tasks.js#selfCheckTaskCountsOf`（归一化六态 + 执行单元折叠 + human-reason 过滤 +
  // 排除 早期版本 R4 `supersededBy` 历史 interrupted 等终态等价行）；⛔ 不再直接数原始 status
  // （旧口径会把多工作区旧账本里的历史失败票当待处置 ⇒ lead 空闲>60min 误报 lead-inactive）。
  let needsYou = 0
  let openEscalations = 0
  let needsUserFollowups = 0
  try {
    needsYou = selfCheckTaskCountsOf(state).needsYou
  } catch { /* fail-soft */ }
  try {
    for (const row of Array.isArray(state?.escalations) ? state.escalations : []) {
      if (isObject(row) && textOf(row.state) !== 'cleared' && textOf(row.ackedAt) === '') openEscalations += 1
    }
    for (const row of Array.isArray(state?.followups) ? state.followups : []) {
      if (!isObject(row)) continue
      const status = textOf(row.status)
      if (row.needsUser === true && status !== 'done' && status !== 'dismissed') needsUserFollowups += 1
    }
  } catch { /* fail-soft */ }
  const pendingWork = needsYou + openEscalations + needsUserFollowups
  if (leadSessionId === '' || resolution.ok === false) {
    // 仅当本区**曾有 lead 归属**（state.leadSession 记录 / 未收口 scope / 票带 originSessionId）才告警；
    // 全新空区（无任何 lead 引用）不伪造告警（fail-closed；⛔ 不为「不知道」造告警）。
    let ticketLeadRef = false
    try {
      for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
        if (!isObject(ticket)) continue
        if (textOf(ticket.originSessionId) !== '' || textOf(ticket.managerSessionId) !== '') { ticketLeadRef = true; break }
      }
    } catch { /* fail-soft */ }
    const hadLead = openScopeCount > 0 || ticketLeadRef
    if (hadLead) {
      const code = textOf(resolution.code) || 'lead-session-missing'
      return {
        leadLastActivityMs: leadLastActivityMs === undefined ? null : leadLastActivityMs,
        reason: 'lead-unresolvable',
        alert: {
          key: 'lead-unresolvable:workspace',
          kind: 'lead-unresolvable',
          severity: 'critical',
          ageMs: leadLastActivityMs === undefined ? 0 : Math.max(0, nowMs - leadLastActivityMs),
          sessionId: leadSessionId || null,
          title: '秘书会话不可解析',
          message: `秘书会话不可解析（code=${code}）：空闲激活/审阅/裁定无法直达秘书；请重开秘书会话或在看板按恢复路径处理。`,
          suggestAction: '重开/激活秘书会话后复查；不代替秘书决策、不自动建链',
          at: new Date(nowMs).toISOString(),
        },
      }
    }
    return { leadLastActivityMs: null, reason: 'no-lead-recorded', alert: null }
  }
  if (leadLastActivityMs === undefined) return { leadLastActivityMs: null, reason: 'activity-unknown', alert: null }
  // 0.6.75 新加批 A：`idleActivationMinutes=0` = 关闭空闲激活（同一 settings 键）⇒
  // lead-inactive 告警同样不产（⛔ 0 分钟 ≠「任何空档都告警」；阈值 ≥1 时行为逐字不变）。
  if (thresholdMs <= 0) return { leadLastActivityMs, reason: 'disabled', alert: null }
  const idleMs = Math.max(0, nowMs - leadLastActivityMs)
  if (idleMs < thresholdMs) return { leadLastActivityMs, reason: 'lead-recently-active', alert: null }
  if (pendingWork === 0) return { leadLastActivityMs, reason: 'no-pending-work', alert: null }
  return {
    leadLastActivityMs,
    reason: 'lead-inactive',
    alert: {
      key: 'lead-inactive:workspace',
      kind: 'lead-inactive',
      severity: 'critical',
      ageMs: idleMs,
      sessionId: leadSessionId,
      title: '秘书超阈值无活动',
      message: `秘书已 ${Math.floor(idleMs / 60000)} 分钟无活动，且仍有待处置项（needs_you=${needsYou} / 升级=${openEscalations} / 待裁定 followup=${needsUserFollowups}）：推进可能停在秘书侧。`,
      suggestAction: '唤醒秘书或由用户在秘书会话继续；不代替秘书决策',
      at: new Date(nowMs).toISOString(),
    },
  }
}

// ---------------------------------------------------------------------------
// 早期版本-F11 环1
// **scope 督促（watchdog 周期自检）**：未收口 scope 存在 ready/planned 项但无活跃链，
// 或链 paused/失败族超阈值 ⇒ 向 lead 注入一行督促（scope 指针 + 建议开批）；
// **同签名 20min 去重**；⛔ 不自动建票/建链/不改 scope item/票/链状态（纯函数决策层，零 IO/永不抛）。
// 阈值=模块常量（⛔ 新 settings 键；用户/lead 明确）；签名复用本模块既有 `shortHashOf`（⛔ 第二套 hash）。
// host 接线在 `watchdog-runner.js#selfCheckOnce` → `scopeNudgePass`（注入复用既有单一通知漏斗）。
// ---------------------------------------------------------------------------

/** 链停滞超时阈值（60min；模块常量，⛔ 新 settings 键）。 */
export const CHAIN_STALL_TIMEOUT_MS = 60 * 60 * 1000

/** 同签名督促去重窗口（20min；模块常量，⛔ 新 settings 键）。 */
export const SCOPE_NUDGE_DEDUPE_MS = 20 * 60 * 1000

/** `state.selfCheck.scopeNudge` schema 版本。 */
export const SCOPE_NUDGE_SCHEMA_VERSION = 1

/** 候选类别（签名/审计/文案共用词表）。 */
export const SCOPE_NUDGE_CATEGORIES = Object.freeze({
  READY_NO_CHAIN: 'scope-ready-no-chain',
  CHAIN_STALLED: 'chain-stalled',
})

/**
 * 候选 A 的历史派生状态白名单常量（`ready`/`planned`；⛔ 已**不再**驱动候选判定，
 * 候选判定单点改为下方 `scopeRemainingRowsOf`（`ready/planned/blocked/needsUser/failed`）；
 * 仅保留导出面供旧断言读取 —— 不得据本常量判「是否剩余项」）。
 */
export const SCOPE_NUDGE_CANDIDATE_STATES = Object.freeze(['ready', 'planned'])

/**
 * 是否为候选 A 计入的派生状态（@deprecated 自 T-20261204-580 起候选改用 `isScopeRemainingStateOf`；
 * 本函数只为旧调用方保 import 面，语义仍是旧的 ready/planned 白名单）。
 */
export function isScopeNudgeCandidateStateOf(state) {
  return SCOPE_NUDGE_CANDIDATE_STATES.includes(textOf(state))
}

/** 抑制原因（`selfcheck/suppressed` 事件 payload.reason；复用既有 kind，⛔ 零新 kind）。 */
export const SCOPE_NUDGE_SUPPRESS_REASONS = Object.freeze({
  /** 同签名且距上次督促 < 20min（去重窗口内）。 */
  SIGNATURE: 'signature',
  /** 工作区暂停中（作息暂停/用户 pause）⇒ 不催（按用户要求 R763：作息暂停期绝不催）。 */
  WORKSPACE_PAUSED: 'workspace-paused',
  /** 工作区静默中 ⇒ 不催。 */
  WORKSPACE_SILENT: 'workspace-silent',
  /** 秘书 hold 生效中（既有语义：周期注入静默）。 */
  SECRETARY_HOLD: 'secretary-hold',
  /** 本窗口内既有空闲激活（idleActivation）刚提醒过 ⇒ 同轮/邻轮不重复催。 */
  IDLE_ACTIVATION: 'idle-activation',
  /** 本轮周期自检摘要已注入 ⇒ 一轮最多一条 lead 注入（不刷屏）。 */
  SELF_CHECK_SUMMARY: 'self-check-summary',
  /** 早期版本-F11 环2：近期已由「lead 停滞监督」注入过 ⇒ 不重复催（双向去重；一轮最多一条 lead 注入）。 */
  LEAD_STALL: 'lead-stall-recent',
})

/** 触发原因（`idle/nudge` 事件 payload.reason / 记录 reason）。 */
export const SCOPE_NUDGE_DUE_REASONS = Object.freeze({
  /** 候选集合首次出现或状态变化（`state.selfCheck.scopeNudge` 记录不存在/签名变化）。 */
  CANDIDATES_CHANGED: 'candidates-changed',
  /** 同签名距上次督促 ≥ 20min ⇒ 周期再提醒一次。 */
  REPEAT: 'repeat-20min',
  /** 上次注入失败（injectedOk=false）⇒ 本轮重试（不长期 suppressed）。 */
  INJECT_RETRY: 'inject-retry',
})

/** 记录状态（`state.selfCheck.scopeNudge.status`）。 */
export const SCOPE_NUDGE_STATUS = Object.freeze({
  NUDGED: 'nudged',
  UNAVAILABLE: 'unavailable',
  SUPPRESSED: 'suppressed',
})

const isoOf = (ms) => {
  try {
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : ''
  } catch {
    return ''
  }
}

/**
 * 归一化一条「督促登记」原始行（`state.selfCheck.scopeNudge` / `state.selfCheck.leadStall`
 * 共用同一形状；非法/缺签名/缺时间 ⇒ null；不抛）。R2 提取供 lead 停滞登记复用（⛔ 第二套记录形状）。
 * @param {object|undefined} raw
 * @returns {object|null}
 */
function normalizeNudgeRecordOf(raw) {
  if (!isObject(raw)) return null
  const signature = textOf(raw.signature)
  const at = textOf(raw.at)
  if (signature === '' || at === '') return null
  const statusText = textOf(raw.status)
  const counts = isObject(raw.counts) ? raw.counts : {}
  return {
    schemaVersion: SCOPE_NUDGE_SCHEMA_VERSION,
    signature,
    at,
    status: statusText === SCOPE_NUDGE_STATUS.UNAVAILABLE
      ? SCOPE_NUDGE_STATUS.UNAVAILABLE
      : (statusText === SCOPE_NUDGE_STATUS.SUPPRESSED ? SCOPE_NUDGE_STATUS.SUPPRESSED : SCOPE_NUDGE_STATUS.NUDGED),
    reason: textOf(raw.reason) || null,
    suppressionReason: textOf(raw.suppressionReason) || null,
    scopeIds: Array.isArray(raw.scopeIds) ? raw.scopeIds.filter((id) => typeof id === 'string' && id !== '') : [],
    itemKeys: Array.isArray(raw.itemKeys) ? raw.itemKeys.filter((key) => typeof key === 'string' && key !== '') : [],
    counts: {
      scopes: Number.isFinite(counts.scopes) ? counts.scopes : 0,
      ready: Number.isFinite(counts.ready) ? counts.ready : 0,
      planned: Number.isFinite(counts.planned) ? counts.planned : 0,
      chains: Number.isFinite(counts.chains) ? counts.chains : 0,
    },
    injectedTo: textOf(raw.injectedTo) || null,
    injectedMode: textOf(raw.injectedMode) || null,
    injectedOk: raw.injectedOk === true,
    injectedCode: textOf(raw.injectedCode) || null,
    attempts: Number.isFinite(raw.attempts) && raw.attempts > 0 ? raw.attempts : 1,
  }
}

/**
 * 读 `state.selfCheck.scopeNudge` 归一化记录（非法/缺签名/缺时间 ⇒ null；不抛）。
 * @param {object} state
 * @returns {object|null}
 */
export function scopeNudgeRecordOf(state) {
  return normalizeNudgeRecordOf(isObject(state?.selfCheck) ? state.selfCheck.scopeNudge : undefined)
}

/**
 * 读 `state.selfCheck.leadStall` 归一化记录（早期版本-F11 环2；同 scopeNudge 记录形状；非法 ⇒ null）。
 * @param {object} state
 * @returns {object|null}
 */
export function leadStallRecordOf(state) {
  return normalizeNudgeRecordOf(isObject(state?.selfCheck) ? state.selfCheck.leadStall : undefined)
}

/**
 * 近期是否已由 scope 督促成功注入（空闲激活侧「同轮/邻轮不重复催」判据）。
 * 只认 `status='nudged' && injectedOk===true` 且在 20min 去重窗口内（失败/抑制不算已催）。
 * @param {object} state
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isScopeNudgeRecentOf(state, nowMs = Date.now()) {
  try {
    const record = scopeNudgeRecordOf(state)
    if (record === null || record.status !== SCOPE_NUDGE_STATUS.NUDGED || record.injectedOk !== true) return false
    const atMs = toMs(record.at)
    if (atMs === undefined) return false
    const now = Number.isFinite(nowMs) ? nowMs : Date.now()
    return now - atMs < SCOPE_NUDGE_DEDUPE_MS
  } catch {
    return false
  }
}

/**
 * 近期是否已由 lead 停滞监督成功注入（R1 scope 督促侧「同轮/邻轮不重复催」判据；
 * 只认 `status='nudged' && injectedOk===true` 且在 20min 去重窗口内）。
 * @param {object} state
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isLeadStallRecentOf(state, nowMs = Date.now()) {
  try {
    const record = leadStallRecordOf(state)
    if (record === null || record.status !== SCOPE_NUDGE_STATUS.NUDGED || record.injectedOk !== true) return false
    const atMs = toMs(record.at)
    if (atMs === undefined) return false
    const now = Number.isFinite(nowMs) ? nowMs : Date.now()
    return now - atMs < SCOPE_NUDGE_DEDUPE_MS
  } catch {
    return false
  }
}

/**
 * 链停滞时间读数**单点实现**（fail-closed：不可解析 ⇒ undefined，不催）：
 *  - `paused`：`chain.pausedAt`（`chain.js#pauseChain` 落账的暂停时刻）；
 *  - `needs_you` 失败族：`chain.updatedAt`（链状态迁移统一更新；旧账本无 pausedAt 的 paused 行不回退
 * 到 updatedAt 以免把「最近被更新」误当停滞时刻 —— 宁可少催）。
 * @param {object} chain state.chains[id]
 * @param {string} status `fromChainStatus` 归一化六态
 * @returns {number|undefined}
 */
function chainStallTimeMsOf(chain, status) {
  if (!isObject(chain)) return undefined
  if (status === 'paused') return toMs(chain.pausedAt)
  return toMs(chain.updatedAt)
}

// ---------------------------------------------------------------------------
// T-20261204-580（nudge3 A2）：**剩余项口径单点**（scope 三态监督的唯一判据）
//
// 用户原话（2026-12-04，逐字）：「改，不是绑链，是只看有没有剩余且不为暂停的scope，有任何链在运转就不用提醒你了。
//   这样要么在运行，要么你暂停scope应该需要落一个need you出来，要么watchdog不断激活你」
// ⇒ scope 三态：**运行**（剩余项被非终态链承接）/ **排队**（有剩余项未被承接）/ **因 need you 暂停**（lead 显式暂停）。
// 本批修正（A1 审阅权威结论）：真正的丢项在 `idle-activation.js` 的 **scope 级整跳**
// （同 scope 任一非终态链 ⇒ 整个 scope 的剩余项都不进候选）；⛔ 不是「未绑链项被 activeChainItemKeysOf 丢掉」。
// 口径（⛔ 不新造第二套「未勾销」算法）：先取 `scope-closure.js#buildClosureItemsLeft`（唯一未勾销清单来源），
// 再按**派生 state** 过滤：
//   remaining = ready｜planned｜blocked｜needsUser｜failed   ← 计入
//   excluded  = done｜deferred（含 no-slot/excluded/abandoned）｜running（已被链/票承接＝运行态）｜其它未知值
// ---------------------------------------------------------------------------

/**
 * 剩余项计数键（`ready/planned/blocked/needsUser/failed`；**只读计数用**，
 * ⛔ 不改 `state.selfCheck.scopeNudge|leadStall` 记录形状 —— `normalizeNudgeRecordOf` 键集固定）。
 */
export const SCOPE_REMAINING_COUNT_KEYS = Object.freeze(['ready', 'planned', 'blocked', 'needsUser', 'failed'])

const REMAINING_STATE_SET = new Set(['ready', 'planned', 'blocked', 'needsUser', 'failed'])

/** 派生 state 是否算「剩余项」（单点；与 `SCOPE_REMAINING_COUNT_KEYS` 同源）。 */
export function isScopeRemainingStateOf(state) {
  return REMAINING_STATE_SET.has(textOf(state))
}

/**
 * 从 `buildClosureItemsLeft(view)` 的行派生**剩余项**（单点过滤；行原样返回，⛔ 不改行形状）。
 * @param {Array<object>} itemsLeft `scope-closure.js#buildClosureItemsLeft` 结果
 * @returns {Array<object>}
 */
export function scopeRemainingRowsOf(itemsLeft) {
  return (Array.isArray(itemsLeft) ? itemsLeft : []).filter((row) => isObject(row) && isScopeRemainingStateOf(row.state))
}

/** 剩余项计数（键集固定 = `SCOPE_REMAINING_COUNT_KEYS`；只读，不落 state）。 */
export function scopeRemainingCountsOf(rows) {
  const counts = { ready: 0, planned: 0, blocked: 0, needsUser: 0, failed: 0, total: 0 }
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue
    const state = textOf(row.state)
    if (Object.prototype.hasOwnProperty.call(counts, state) && state !== 'total') counts[state] += 1
    counts.total += 1
  }
  return counts
}

/**
 * **scope 级暂停**判定（T-20261204-580；纯函数，零 IO）。
 *
 * 用户口径「要么在运行，要么你暂停scope应该需要落一个need you出来」⇒ 暂停粒度改 **scope 级**：
 * 只有「该 scope **自身**被暂停」才让该 scope 不进候选/不产工作项（⛔ 不再因其它 scope/其它票暂停整体静音）。
 * 判据（复用既有单点，⛔ 第二套）：
 *  - scope 行自身 `paused === true` / `pauseOverlay`（与 `pause-core#isUserPaused` 同口径读）；
 *  - scope 内任一 `item.chainId` 绑定的链暂停（`pauseOverlay` / `isUserPaused` / `hasPauseRequest`）；
 *  - scope 内任一 `item.ticketId` 绑定的票暂停（同上）。
 * 链/票不存在 ⇒ 不算暂停（由派生 state 如实上报绑定缺失）。
 * ⚠️ workspace 级 `workspacePauseReading`（作息暂停）优先级**不动**：仍在候选之后的决策层先抑制。
 * @param {object} state storage.readState() 结果
 * @param {object} scope 归一化 scope 行
 * @returns {{paused:boolean, source:string, chainIds:string[], ticketIds:string[]}}
 */
export function scopePauseReadingOf(state, scope) {
  const reading = { paused: false, source: '', chainIds: [], ticketIds: [] }
  // T-20261204-580：scope 内「暂停请求/暂停行」的单一判定（链/票/scope 行共用；⛔ 第二套）。
  const rowPaused = (row) => {
    if (!isObject(row)) return false
    if (isObject(row.pauseOverlay)) return true
    return isUserPaused(row) || hasPauseRequest(row)
  }
  try {
    if (!isObject(scope)) return reading
    let paused = false
    if (scope.paused === true) { paused = true; reading.source = 'scope' }
    else if (rowPaused(scope)) { paused = true; reading.source = 'scope-overlay' }
    const chains = isObject(state?.chains) ? state.chains : {}
    const tickets = isObject(state?.tickets) ? state.tickets : {}
    for (const item of Array.isArray(scope.items) ? scope.items : []) {
      if (!isObject(item)) continue
      const chainId = textOf(item.chainId)
      if (chainId !== '' && !reading.chainIds.includes(chainId)) {
        const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
        if (rowPaused(chain)) {
          reading.chainIds.push(chainId)
          if (paused !== true) { paused = true; reading.source = 'bound-chain' }
        }
      }
      const ticketId = textOf(item.ticketId)
      if (ticketId !== '' && !reading.ticketIds.includes(ticketId)) {
        const ticket = isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
        if (rowPaused(ticket)) {
          reading.ticketIds.push(ticketId)
          if (paused !== true) { paused = true; reading.source = 'bound-ticket' }
        }
      }
    }
    reading.paused = paused
  } catch { /* fail-soft：读数异常 ⇒ 不判暂停（由 workspace 级暂停/静默兜底） */ }
  return reading
}

/**
 * 单 scope 的**派生视图 + 未勾销清单 + 剩余项**（纯函数；**唯一剩余项判据入口**）。
 *
 * T-20261204-580 打回修（G1，秘书 19:4x 裁定第 1 条）：`scopeLeadTargetsOf`（负责会话目标）与候选 A 必须
 * 都调**同一个**剩余项判据 —— 由本函数提供（⛔ 不复制第二套）；其余派生读数字段由
 * `scopeRemainingReadingOf` 在其结果上补齐（两函数共用本函数的剩余项，⛔ 两套口径）。
 *
 * 口径：`scope-closure.js#buildClosureItemsLeft`（唯一未勾销清单来源）∩ 派生 state ∈
 * `ready/planned/blocked/needsUser/failed`（`scopeRemainingRowsOf`；done/deferred(含 no-slot/excluded/abandoned) 不计）。
 *
 * @param {object} scope 归一化 scope 行
 * @param {{nowMs?:number, tickets?:object, chains?:object, schemaVersion?:number, scopesList?:object[],
 *   sources?:object, runningWorkers?:number, maxConcurrentWorkers?:number}} [ctx] 派生上下文
 * @returns {{view:object|null, itemsLeft:Array<object>, remaining:Array<object>}}
 */
export function scopeRemainingViewOf(scope, ctx = {}) {
  const result = { view: null, itemsLeft: [], remaining: [] }
  try {
    if (!isObject(scope)) return result
    try { result.view = deriveScopeView(scope, isObject(ctx) ? ctx : {}) } catch { return result }
    try { result.itemsLeft = buildClosureItemsLeft(result.view) } catch { result.itemsLeft = [] }
    result.remaining = scopeRemainingRowsOf(result.itemsLeft)
  } catch {
    /* fail-soft：读数异常 ⇒ 空剩余项（调用方按「无剩余项」处理，⛔ 伪造） */
  }
  return result
}

/**
 * 单 scope 的**剩余项 + 承接读数**（纯函数；候选 A / 候选 B 归属 / 活性看护工作项**同一来源**）。
 *
 * @param {object} state
 * @param {object} scope 归一化 scope 行
 * @param {{nowMs?:number, sources?:object, scopesList?:object[], runningWorkers?:number, maxConcurrentWorkers?:number}} [options]
 * @returns {{scopeId:string, title:string, paused:boolean, pauseSource:string, view:object|null,
 *   itemsLeft:Array<object>, remaining:Array<object>, unclaimed:Array<object>, boundActive:Array<object>,
 *   counts:object, pausedChains:string[], pausedTickets:string[]}|null}
 */
export function scopeRemainingReadingOf(state, scope, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  if (!isObject(scope)) return null
  const chains = isObject(state?.chains) ? state.chains : {}
  const ctx = {
    nowMs,
    tickets: isObject(state?.tickets) ? state.tickets : {},
    chains,
    // 早期版本 / F9-B R3：与读路径同口径（≥2 ⇒ 读 item.state；v1/缺失 ⇒ 旧派生）。
    ...(Number.isInteger(state?.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
    scopes: Array.isArray(opts.scopesList) ? opts.scopesList : [scope],
    sources: isObject(opts.sources) ? opts.sources : {},
    paused: false,
    silent: false,
    // T-20261204-580：**slotFree 真实视图** —— 调用方注入真实读数（缺省 ⇒ 不提供 ⇒ 派生层不据此判 no-slot，
    // fail-open；⛔ 不再用 `runningWorkers:0 / maxConcurrentWorkers:1` 常量冒充派发视图）。
    ...(Number.isFinite(opts.runningWorkers) ? { runningWorkers: opts.runningWorkers } : {}),
    ...(Number.isFinite(opts.maxConcurrentWorkers) ? { maxConcurrentWorkers: opts.maxConcurrentWorkers } : {}),
  }
  // G1：剩余项口径**单点**（`scopeRemainingViewOf`；与 `watchdog-runner.js#scopeLeadTargetsOf` 同一判据）。
  const derived = scopeRemainingViewOf(scope, ctx)
  const view = derived.view
  if (view === null) return null
  const itemsLeft = derived.itemsLeft
  const remaining = derived.remaining
  // 承接判定（单点 `activeChainItemKeysOf`）：**按原始 scope items 的 chainId + state.chains** 逐项判
  // （派生视图项不带 chainId 投影 ⇒ 拿视图判会恒空；⛔ 第二套链活跃判定）。
  let activeChainKeys = []
  try { activeChainKeys = activeChainItemKeysOf(scope, ctx) } catch { activeChainKeys = [] }
  const activeKeySet = new Set(activeChainKeys.map((key) => textOf(key)))
  const boundActive = []
  const unclaimed = []
  for (const row of remaining) {
    if (activeKeySet.has(textOf(row.key))) boundActive.push(row)
    else unclaimed.push(row)
  }
  const pauseReading = scopePauseReadingOf(state, scope)
  return {
    scopeId: textOf(scope.id),
    title: textOf(scope.title) || textOf(scope.id),
    paused: pauseReading.paused,
    pauseSource: pauseReading.source,
    view,
    // T-20261206-684：跨 scope 依赖只读投影（view 仅 dependsOn 非空时带该字段；旧账本 ⇒ []）。
    // 活性看护/工作项判定据此**排除等待依赖的 scope**（⛔ 不假催；门开一行负责通知）。
    blockedBy: Array.isArray(view?.blockedBy) ? [...view.blockedBy] : [],
    itemsLeft,
    remaining,
    unclaimed,
    boundActive,
    counts: scopeRemainingCountsOf(remaining),
    activeChains: activeChainKeys,
    items: Array.isArray(scope.items) ? scope.items : [],
    // `activeChainItemKeysOf` 的原始视图项（供调用方按 item key 反查链归属；⛔ 猜测键名）。
    viewItems: Array.isArray(view?.items) ? view.items : [],
    pausedChains: pauseReading.chainIds,
    pausedTickets: pauseReading.ticketIds,
  }
}

/**
 * 工作区的**scope 三态读数**（纯函数；活性看护定义域扩展 + 排除读数共用）。
 *
 * 逐 scope：非 archived ⇒ 派生 ⇒ 剩余项；剩余项里「被非终态链承接」的算**运行**，其余算**排队**；
 * scope 自身暂停 ⇒ 该 scope 不进工作项（⛔ 不再整体静音其它 scope）。
 *
 * @param {object} state
 * @param {{nowMs?:number, sources?:object, scopesList?:object[], runningWorkers?:number, maxConcurrentWorkers?:number}} [options]
 * @returns {{scopes:Array<object>, unclaimed:Array<object>, boundActive:Array<object>, remaining:Array<object>,
 *   pausedScopes:string[], unclaimedScopes:string[], workItemCount:number, runningScopeCount:number, queuedScopeCount:number}}
 */
export function scopeRemainingSummaryOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  let scopesList = Array.isArray(opts.scopesList) ? opts.scopesList : []
  if (scopesList.length === 0) {
    try { scopesList = normalizeScopes(state) } catch { scopesList = [] }
  }
  const summary = {
    scopes: [],
    unclaimed: [],
    boundActive: [],
    remaining: [],
    pausedScopes: [],
    unclaimedScopes: [],
    workItemCount: 0,
    runningScopeCount: 0,
    queuedScopeCount: 0,
  }
  for (const scope of scopesList) {
    if (!isObject(scope) || scope.archived === true) continue
    const reading = scopeRemainingReadingOf(state, scope, { ...opts, nowMs, scopesList })
    if (reading === null) continue
    summary.scopes.push(reading)
    summary.remaining.push(...reading.remaining)
    summary.boundActive.push(...reading.boundActive)
    if (reading.paused) {
      if (reading.scopeId !== '') summary.pausedScopes.push(reading.scopeId)
      continue
    }
    if (reading.remaining.length === 0) continue
    if (reading.unclaimed.length > 0) {
      summary.workItemCount += 1
      summary.queuedScopeCount += 1
      if (reading.scopeId !== '') summary.unclaimedScopes.push(reading.scopeId)
      summary.unclaimed.push(...reading.unclaimed)
    } else {
      summary.runningScopeCount += 1
    }
  }
  return summary
}

/** 候选行 keys（key/state/kind；与既有签名/计数兼容）。 */
function remainingKeysOf(rows) {
  return (Array.isArray(rows) ? rows : [])
    .map((row) => ({ key: textOf(row.key), state: textOf(row.state), kind: textOf(row.kind) || textOf(closureKindOf(row)) }))
    .filter((row) => row.key !== '')
}

/**
 * 派生 scope 督促候选（纯函数、永不抛、零 IO；源文档由调用方预读注入 `sources`）。
 *
 * **T-20261204-580（A2 核心修正）**：
 * 候选 A（`scope-ready-no-chain`）改为**逐项承接**判定（⛔ 不再 scope 级整跳）：
 *  - 非 archived scope 经 `deriveScopeView` 派生后，取 `scopeRemainingReadingOf` 的**剩余项**
 *    （`ready/planned/blocked/needsUser/failed`；⛔ 不算 done/deferred(no-slot/excluded/abandoned)/running）；
 *  - 只排除「**被该 scope 内非终态链承接**的项」；其余剩余项（哪怕同 scope 另有活跃链）照常进候选；
 *  - scope **自身**暂停（`scopePauseReadingOf`）⇒ 该 scope 不进候选（⛔ 不再因其它 scope/其它票暂停静音）；
 *  - `deferred(no-slot)` 等在真实派生视图里仍是 `deferred`（slot 读数缺省 ⇒ fail-open 不据此判 no-slot），
 *    ⛔ 不回显为 ready。
 *
 * 候选 B（`chain-stalled`）：链 `paused` 超 `CHAIN_STALL_TIMEOUT_MS`，或失败族
 * （needs_you 的 failed/interrupted/memory-blocked；口径=status-normalize 既有枚举）超阈值；
 * **T-20261204-580**：只保留「链被某个**未归档 scope** 的 item 绑定」的链，且该 scope 未暂停
 * （无 scope 归属的链 ⛔ 不进候选）。
 *
 * @param {object} state storage.readState() 结果
 * @param {{nowMs?:number, sources?:object, scopesList?:object[], runningWorkers?:number, maxConcurrentWorkers?:number}} [options]
 *   `sources`: scopeId → readScopeSourceParsed 结果（缺省 {} ⇒ 源-backed 项按不可用/未完成保守计入）
 *   `runningWorkers/maxConcurrentWorkers`: 派发视图真实读数（缺省 ⇒ 不判 no-slot，fail-open）
 * @returns {Array<object>} 候选行（`{category:'scope-ready-no-chain', scopeId, keys[], counts, progress}` /
 *   `{category:'chain-stalled', chainId, status, reason, idleMs}`）
 */
export function scopeNudgeCandidatesOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  let scopesList = Array.isArray(opts.scopesList) ? opts.scopesList : []
  if (scopesList.length === 0) {
    try { scopesList = normalizeScopes(state) } catch { scopesList = [] }
  }
  const chains = isObject(state?.chains) ? state.chains : {}
  const candidates = []
  try {
    // 候选 A：逐项承接 —— 只排除被非终态链承接的剩余项（⛔ 无 scope 级整跳）。
    // 归属登记（候选 B 用）：scope 内 item 绑定的任何链（含终态，用于判定「有无归属」）；暂停 scope 不计。
    const chainBoundByUnarchivedScope = new Set()
    for (const scope of scopesList) {
      if (!isObject(scope) || scope.archived === true) continue
      const scopeId = textOf(scope.id)
      const reading = scopeRemainingReadingOf(state, scope, { ...opts, nowMs, scopesList })
      if (reading === null) continue
      if (reading.paused) continue
      for (const item of Array.isArray(scope.items) ? scope.items : []) {
        const chainId = textOf(isObject(item) ? item.chainId : '')
        if (chainId !== '') chainBoundByUnarchivedScope.add(chainId)
      }
      const keys = remainingKeysOf(reading.unclaimed)
      if (keys.length === 0) continue
      candidates.push({
        category: SCOPE_NUDGE_CATEGORIES.READY_NO_CHAIN,
        scopeId,
        title: reading.title,
        keys,
        counts: {
          ready: keys.filter((row) => row.state === 'ready').length,
          planned: keys.filter((row) => row.state === 'planned').length,
        },
        progress: isObject(reading.view?.progress)
          ? { done: Number.isFinite(reading.view.progress.done) ? reading.view.progress.done : 0, total: Number.isFinite(reading.view.progress.total) ? reading.view.progress.total : keys.length }
          : null,
      })
    }
    // 候选 B：链 paused / 失败族超阈值（**须被未归档且未暂停的 scope 绑定**）。
    for (const [chainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      if (!chainBoundByUnarchivedScope.has(textOf(chainId))) continue
      const status = fromChainStatus(chain)
      let reason = ''
      if (status === 'paused') reason = 'paused'
      else if (status === 'needs_you') {
        let needsYouReason = ''
        try { needsYouReason = deriveChainNeedsYouReason(normalizeChain(chain)) } catch { needsYouReason = '' }
        if (TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.includes(needsYouReason)) reason = needsYouReason
      }
      if (reason === '') continue
      const stallAtMs = chainStallTimeMsOf(chain, status)
      if (stallAtMs === undefined) continue
      const idleMs = nowMs - stallAtMs
      if (!(idleMs > CHAIN_STALL_TIMEOUT_MS)) continue
      candidates.push({
        category: SCOPE_NUDGE_CATEGORIES.CHAIN_STALLED,
        chainId: textOf(chainId),
        status,
        reason,
        idleMs: Math.floor(idleMs),
      })
    }
  } catch {
    /* fail-soft：返回已收集候选（不抛、不伪造）；解析失败的 scope/链按不可判定跳过（fail-closed 不催） */
  }
  return candidates
}

/**
 * 督促签名（scopeId + 候选 item keys/states/kind + 候选类别；链用 chainId/status/reason；
 * **不含 idleMs/时间** ⇒ 停滞时长增长不改变签名（同状态 20min 去重可生效））。
 * @param {Array<object>} candidates
 * @returns {string}
 */
export function scopeNudgeSignatureOf(candidates) {
  const rows = (Array.isArray(candidates) ? candidates : [])
    .filter(isObject)
    .map((candidate) => (candidate.category === SCOPE_NUDGE_CATEGORIES.CHAIN_STALLED
      ? [candidate.category, textOf(candidate.chainId), textOf(candidate.status), textOf(candidate.reason)]
      : [
        candidate.category,
        textOf(candidate.scopeId),
        (Array.isArray(candidate.keys) ? candidate.keys : []).map((row) => [textOf(row.key), textOf(row.state), textOf(row.kind)]),
      ]))
  return shortHashOf(JSON.stringify({ scopeNudge: rows }))
}

/**
 * 督促决策（纯函数；去重/暂停/静默/hold/空闲激活/自检摘要同轮去重全部在此写死）。
 *
 * 优先级（写死）：
 * ```
 * paused || silent || holdActive || 空闲激活 20min 内已提醒 || 本轮自检摘要已注入 ⇒ 抑制（不注入）
 * 无候选 ⇒ no-candidates
 * 同签名 + 上次注入失败 ⇒ 重试；同签名 + <20min ⇒ signature 去重；同签名 + ≥20min ⇒ 周期再提醒
 * 签名变化/首次 ⇒ candidates-changed
 * ```
 * 抑制可分两类：**外部抑制**（pause/silent/hold/idle/summary；写 `state.selfCheck.scopeNudge`
 * `status='suppressed'` 登记，解除后条件仍在 ⇒ 立即督促）与**自去重**（signature；不覆盖已注入登记，
 * 仅去重窗口内不重复注入）。
 *
 * @param {object} input
 * @param {object} input.state storage.readState() 结果
 * @param {number} [input.nowMs]
 * @param {object} [input.sources] scope 源文档预读结果
 * @param {boolean} [input.holdActive] 秘书 hold 生效中
 * @param {boolean} [input.summaryAttempted] 本轮周期自检摘要已尝试注入（一轮最多一条 lead 注入）
 * @returns {object} `{trigger, suppressed, suppressDeduped, reason, signature, scopeIds, chainIds,
 *   itemKeys, counts, candidates, previous}`
 */
export function scopeNudgeDecisionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const state = i.state
  let candidates = []
  try { candidates = scopeNudgeCandidatesOf(state, { nowMs, sources: i.sources }) } catch { candidates = [] }
  const signature = candidates.length === 0 ? '' : scopeNudgeSignatureOf(candidates)
  const scopeIds = candidates
    .filter((row) => row.category === SCOPE_NUDGE_CATEGORIES.READY_NO_CHAIN)
    .map((row) => textOf(row.scopeId))
    .filter((id) => id !== '')
  const chainIds = candidates
    .filter((row) => row.category === SCOPE_NUDGE_CATEGORIES.CHAIN_STALLED)
    .map((row) => textOf(row.chainId))
    .filter((id) => id !== '')
  const itemKeys = []
  for (const row of candidates) {
    if (row.category !== SCOPE_NUDGE_CATEGORIES.READY_NO_CHAIN) continue
    for (const keyRow of Array.isArray(row.keys) ? row.keys : []) itemKeys.push(textOf(keyRow.key))
  }
  const counts = {
    scopes: scopeIds.length,
    ready: candidates.reduce((sum, row) => sum + (Number.isFinite(row.counts?.ready) ? row.counts.ready : 0), 0),
    planned: candidates.reduce((sum, row) => sum + (Number.isFinite(row.counts?.planned) ? row.counts.planned : 0), 0),
    chains: chainIds.length,
  }
  const base = {
    trigger: false,
    suppressed: false,
    suppressDeduped: false,
    persistSuppression: false,
    reason: 'no-candidates',
    signature,
    scopeIds,
    chainIds,
    itemKeys: itemKeys.filter((key) => key !== ''),
    counts,
    candidates,
    previous: null,
  }
  if (candidates.length === 0) return base
  const previous = scopeNudgeRecordOf(state)
  const suppress = (reason) => {
    // 自去重（signature）不覆盖已注入登记（否则下轮会把「去重抑制」误当「外部抑制解除」⇒ 每轮注入）。
    const persistSuppression = reason !== SCOPE_NUDGE_SUPPRESS_REASONS.SIGNATURE
    const prevAtMs = previous === null ? undefined : toMs(previous.at)
    const sameSuppression = persistSuppression
      && previous !== null
      && previous.status === SCOPE_NUDGE_STATUS.SUPPRESSED
      && previous.signature === signature
      && previous.suppressionReason === reason
      && prevAtMs !== undefined
      && nowMs - prevAtMs < SCOPE_NUDGE_DEDUPE_MS
    return { ...base, suppressed: true, reason, suppressDeduped: sameSuppression, persistSuppression, previous }
  }
  // ① 工作区暂停/静默/hold 一律不催（作息暂停期绝不催；既有语义优先）。
  let readings = { paused: false, silent: false }
  try { readings = pauseSilentReadingOf(state, nowMs) } catch { /* fail-soft：不判暂停 */ }
  if (readings.paused) return suppress(SCOPE_NUDGE_SUPPRESS_REASONS.WORKSPACE_PAUSED)
  if (readings.silent) return suppress(SCOPE_NUDGE_SUPPRESS_REASONS.WORKSPACE_SILENT)
  if (i.holdActive === true) return suppress(SCOPE_NUDGE_SUPPRESS_REASONS.SECRETARY_HOLD)
  // ①' 早期版本-F11 环2 双向去重：近期已由「lead 停滞监督」注入过 ⇒ 本体不重复催（一轮最多一条 lead 注入；
  // 无该入参时既有语义零变化）。
  if (i.leadStallRecent === true) return suppress(SCOPE_NUDGE_SUPPRESS_REASONS.LEAD_STALL)
  // ② 同窗口内既有空闲激活已提醒 ⇒ 不重复催（两通道同一目的，一次窗口一条）。
  const idleNudgeAtMs = toMs(isObject(state?.idleActivation) ? state.idleActivation.lastNudgeAt : undefined)
  if (idleNudgeAtMs !== undefined && nowMs - idleNudgeAtMs < SCOPE_NUDGE_DEDUPE_MS) {
    return suppress(SCOPE_NUDGE_SUPPRESS_REASONS.IDLE_ACTIVATION)
  }
  // ③ 本轮自检摘要已注入 ⇒ 本轮不再催（一轮最多一条 lead 注入）。
  if (i.summaryAttempted === true) return suppress(SCOPE_NUDGE_SUPPRESS_REASONS.SELF_CHECK_SUMMARY)
  // ④ 同签名去重 / 重试 / 周期再提醒。
  if (previous !== null && previous.signature === signature) {
    if (previous.status === SCOPE_NUDGE_STATUS.UNAVAILABLE && previous.injectedOk !== true) {
      return { ...base, trigger: true, reason: SCOPE_NUDGE_DUE_REASONS.INJECT_RETRY, previous }
    }
    if (previous.status === SCOPE_NUDGE_STATUS.SUPPRESSED) {
      // 上次被抑制（暂停/hold/摘要等）且当前抑制已解除 ⇒ 条件仍在则立即督促（不算重复催）。
      return { ...base, trigger: true, reason: SCOPE_NUDGE_DUE_REASONS.CANDIDATES_CHANGED, previous }
    }
    const prevAtMs = toMs(previous.at)
    if (prevAtMs !== undefined && nowMs - prevAtMs >= SCOPE_NUDGE_DEDUPE_MS) {
      return { ...base, trigger: true, reason: SCOPE_NUDGE_DUE_REASONS.REPEAT, previous }
    }
    return suppress(SCOPE_NUDGE_SUPPRESS_REASONS.SIGNATURE)
  }
  // ⑤ 首次/候选状态变化 ⇒ 立即督促。
  return { ...base, trigger: true, reason: SCOPE_NUDGE_DUE_REASONS.CANDIDATES_CHANGED, previous }
}

/**
 * 一行督促文本（一行 + 计数 + scope 指针 + 建议开批 + `⛔ 不建票不建链` 声明；⛔ 不含换行）。
 * @param {{workspace?:string, candidates?:object[], nowMs?:number}} [input]
 * @returns {string}
 */
export function buildScopeNudgeText(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace) || '<workspace>'
  const candidates = (Array.isArray(i.candidates) ? i.candidates : []).filter(isObject)
  const scopeRows = candidates.filter((row) => row.category === SCOPE_NUDGE_CATEGORIES.READY_NO_CHAIN)
  const chainRows = candidates.filter((row) => row.category === SCOPE_NUDGE_CATEGORIES.CHAIN_STALLED)
  const scopeIds = scopeRows.map((row) => textOf(row.scopeId)).filter((id) => id !== '')
  const ready = scopeRows.reduce((sum, row) => sum + (Number.isFinite(row.counts?.ready) ? row.counts.ready : 0), 0)
  const planned = scopeRows.reduce((sum, row) => sum + (Number.isFinite(row.counts?.planned) ? row.counts.planned : 0), 0)
  const parts = []
  if (scopeRows.length > 0) {
    const idText = scopeIds.length === 0 ? '（scope 明细见 state）' : scopeIds.slice(0, 3).join('、')
    parts.push(`未推进 scope ${scopeRows.length} 个（${idText}）：${ready} 项 ready / ${planned} 项 planned 无活跃链`)
  }
  if (chainRows.length > 0) {
    const chainText = chainRows.slice(0, 3).map((row) => {
      const label = row.status === 'paused' ? '暂停' : '失败族'
      const minutes = Math.floor((Number.isFinite(row.idleMs) ? row.idleMs : 0) / 60000)
      return `${textOf(row.chainId) || '?'}（${label} ${minutes}min）`
    }).join('、')
    parts.push(`链停滞超 ${Math.floor(CHAIN_STALL_TIMEOUT_MS / 60000)}min：${chainText}`)
  }
  const head = parts.length === 0 ? '【督促】watchdog：scope 未推进' : `【督促】watchdog：${parts.join('；')}`
  return `${head}｜建议开批/处置｜指针：${workspace}/${SUPERAGENT_DIR}/state.json（scopes/chains）｜superagent_scope_list｜（插件周期督促自动注入；⛔ 不建票不建链）`
}

/**
 * 生成待写 `state.selfCheck.scopeNudge` 记录（host 用 withState 写；纯函数）。
 * @param {object} input `{decision, nowMs, injectedTo, injectedMode, injectedOk, injectedCode, status?, suppressionReason?}`
 * @returns {object}
 */
export function buildScopeNudgeRecord(input = {}) {
  const i = isObject(input) ? input : {}
  const decision = isObject(i.decision) ? i.decision : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const statusText = textOf(i.status)
  const suppressed = statusText === SCOPE_NUDGE_STATUS.SUPPRESSED
  const ok = suppressed !== true && i.injectedOk === true
  const status = suppressed
    ? SCOPE_NUDGE_STATUS.SUPPRESSED
    : (ok ? SCOPE_NUDGE_STATUS.NUDGED : SCOPE_NUDGE_STATUS.UNAVAILABLE)
  return {
    schemaVersion: SCOPE_NUDGE_SCHEMA_VERSION,
    signature: textOf(decision.signature),
    at: isoOf(nowMs),
    status,
    reason: textOf(decision.reason) || null,
    ...(suppressed ? { suppressionReason: textOf(i.suppressionReason) || textOf(decision.reason) || null } : {}),
    scopeIds: (Array.isArray(decision.scopeIds) ? decision.scopeIds : []).filter((id) => typeof id === 'string' && id !== '').slice(0, 20),
    itemKeys: (Array.isArray(decision.itemKeys) ? decision.itemKeys : []).filter((key) => typeof key === 'string' && key !== '').slice(0, 50),
    counts: {
      scopes: Number.isFinite(decision.counts?.scopes) ? decision.counts.scopes : 0,
      ready: Number.isFinite(decision.counts?.ready) ? decision.counts.ready : 0,
      planned: Number.isFinite(decision.counts?.planned) ? decision.counts.planned : 0,
      chains: Number.isFinite(decision.counts?.chains) ? decision.counts.chains : 0,
    },
    injectedTo: suppressed ? null : (textOf(i.injectedTo) || null),
    injectedMode: suppressed ? null : (textOf(i.injectedMode) || null),
    injectedOk: ok,
    injectedCode: suppressed ? null : (textOf(i.injectedCode) || null),
    attempts: 1,
  }
}

// ---------------------------------------------------------------------------
// 早期版本-F11 环2
// **lead 停滞监督**：未收口 scope 存在 ready/planned 项且无活跃链、且「距上次推进」> 60min ⇒ 向 lead
// 注入一行督促；**优先级写死**：paused || silent || watchdog-hold → 不监督（作息暂停期绝不催）；
// 同签名 20min 去重；开批（出现活跃链）/收口（无 ready）⇒ 自动停；⛔ 不建票/不建链/不改业务状态。
//
// 与 R1「scope 督促」的关系（写死，双向去重）：
//  - R1 候选 A 命中即催（工作区无进行中任务前置）；本通道**无该前置**，补「其它任务在跑但 scope 长期无推进」；
//  - 本通道额外要求 `距上次推进 > LEAD_STALL_MS(60min)`（单点读数：lead 活动 ∪ scope 绑定链/票/项推进时间 取 max）；
//  - 同轮最多一条 lead 注入：R1 近期已催 ⇒ 本通道抑制（reason=scope-nudge-recent）；
// 本通道近期已催 ⇒ R1 抑制（reason=lead-stall-recent，见 `SCOPE_NUDGE_SUPPRESS_REASONS.LEAD_STALL`）。
// 阈值=模块常量（⛔ 新 settings 键）；签名复用本模块既有 `shortHashOf`（⛔ 第二套 hash）；
// host 接线在 `watchdog-runner.js#selfCheckOnce` → `leadStallPass`（复用既有单一通知漏斗与既有事件 kind）。
// ---------------------------------------------------------------------------

/** lead 停滞阈值（60min；模块常量，⛔ 新 settings 键）。 */
export const LEAD_STALL_MS = 60 * 60 * 1000

/** 停滞候选类别（签名/审计/文案共用词表）。 */
export const LEAD_STALL_CATEGORY = 'lead-stalled'

/** 抑制原因（`selfcheck/suppressed` 事件 payload.reason；复用既有 kind，⛔ 零新 kind）。 */
export const LEAD_STALL_SUPPRESS_REASONS = Object.freeze({
  /** 同签名距上次停滞督促 < 20min（自去重；不覆盖已注入登记）。 */
  SIGNATURE: 'signature',
  /** 工作区暂停中（作息暂停/用户 pause）⇒ 不催（R763：作息暂停期绝不催）。 */
  WORKSPACE_PAUSED: 'workspace-paused',
  /** 工作区静默中（watchdog hold）⇒ 不催。 */
  WORKSPACE_SILENT: 'workspace-silent',
  /** 秘书 hold 生效中（既有语义：周期注入静默）。 */
  SECRETARY_HOLD: 'secretary-hold',
  /** 近期已由 R1 scope 督促注入过 ⇒ 同轮/邻轮最多一条 lead 注入。 */
  SCOPE_NUDGE: 'scope-nudge-recent',
  /** 本窗口内既有空闲激活刚提醒过 ⇒ 不重复催。 */
  IDLE_ACTIVATION: 'idle-activation',
  /** 本轮周期自检摘要已注入 ⇒ 一轮最多一条 lead 注入。 */
  SELF_CHECK_SUMMARY: 'self-check-summary',
})

/** 触发原因（`idle/nudge` 事件 payload.reason / 记录 reason）。 */
export const LEAD_STALL_DUE_REASONS = Object.freeze({
  /** 候选首次出现或状态变化（旧登记不存在/签名变化）。 */
  CANDIDATES_CHANGED: 'lead-stall-candidates-changed',
  /** 同签名距上次督促 ≥ 20min ⇒ 周期再提醒一次。 */
  REPEAT: 'lead-stall-repeat-20min',
  /** 上次注入失败（injectedOk=false）⇒ 本轮重试。 */
  INJECT_RETRY: 'inject-retry',
})

/**
 * 「距上次推进」读数**单点实现**（fail-closed：全部不可解析 ⇒ undefined，不催）。
 *
 * 取以下时间最大值：① lead 最后活动读数（live 优先，回退 `state.leadSession.at`）；
 * ② scope.updatedAt；③ scope 内各 item.updatedAt；④ item 绑定的票 updatedAt（回退 lastEndedAt）；
 * ⑤ item 绑定的链 updatedAt（回退 pausedAt）。⛔ 不读状态机字段以外的时间（不猜）。
 *
 * @param {object} state storage.readState() 结果
 * @param {object} scope 归一化 scope 行
 * @param {{liveLeadActivityMs?:number|string|Date}} [options]
 * @returns {number|undefined}
 */
export function leadProgressMsOf(state, scope, options = {}) {
  const opts = isObject(options) ? options : {}
  const times = []
  try {
    const leadMs = leadLastActivityMsOf(state, opts.liveLeadActivityMs)
    if (leadMs !== undefined) times.push(leadMs)
  } catch { /* fail-soft：无 lead 读数 */ }
  if (isObject(scope)) {
    try {
      const scopeMs = toMs(scope.updatedAt)
      if (scopeMs !== undefined) times.push(scopeMs)
      const tickets = isObject(state?.tickets) ? state.tickets : {}
      const chains = isObject(state?.chains) ? state.chains : {}
      for (const item of Array.isArray(scope.items) ? scope.items : []) {
        if (!isObject(item)) continue
        const itemMs = toMs(item.updatedAt)
        if (itemMs !== undefined) times.push(itemMs)
        const ticketId = textOf(item.ticketId)
        if (ticketId !== '') {
          const ticket = isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
          const ticketMs = toMs(ticket?.updatedAt)
          if (ticketMs !== undefined) times.push(ticketMs)
          else {
            const endedMs = toMs(ticket?.lastEndedAt)
            if (endedMs !== undefined) times.push(endedMs)
          }
        }
        const chainId = textOf(item.chainId)
        if (chainId !== '') {
          const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
          const chainMs = toMs(chain?.updatedAt)
          if (chainMs !== undefined) times.push(chainMs)
          else {
            const pausedMs = toMs(chain?.pausedAt)
            if (pausedMs !== undefined) times.push(pausedMs)
          }
        }
      }
    } catch { /* fail-soft：坏 scope 行按不可判定跳过 */ }
  }
  if (times.length === 0) return undefined
  let latest = times[0]
  for (const value of times) if (value > latest) latest = value
  return latest
}

/**
 * 派生 lead 停滞候选（纯函数、永不抛、零 IO；源文档由调用方预读注入 `sources`）。
 *
 * 口径：复用 R1 候选 A（`scopeNudgeCandidatesOf` 的 `scope-ready-no-chain` 行 = 非 archived、未暂停
 * scope 里**未被非终态链承接的剩余项**），再按「距上次推进 > `LEAD_STALL_MS`」过滤；
 * 时间读数不可解析 ⇒ fail-closed 跳过（不催）。
 * ⚠️ T-20261204-580：候选 A 已改为**逐项承接**（剩余项 = ready/planned/blocked/needsUser/failed），
 * 本通道随之扩大定义域；60min 门槛**保留不动**（本通道仍是「长期停滞」语义，20min「有无工作项」
 * 由活性看护 `leadActivityWatchDecisionOf` 负责）。
 *
 * @param {object} state storage.readState() 结果
 * @param {{nowMs?:number, sources?:object, scopesList?:object[], liveLeadActivityMs?:number|string|Date,
 *   runningWorkers?:number, maxConcurrentWorkers?:number}} [options]
 * @returns {Array<object>} 候选行 `{category:'lead-stalled', scopeId, title, keys, counts, progress, idleMs, lastProgressAt}`
 */
export function leadStallCandidatesOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const candidates = []
  try {
    // ⓪ fail-closed 前置：**lead 最后活动读数必须可解析**（live 优先，回退 state.leadSession.at）。
    // 读数不可用 ⇒ 无法区分「lead 停滞」与「读数缺失」⇒ 不催（⛔ 不把不知道当停滞；R2.2-4 写死）。
    const leadActivityMs = leadLastActivityMsOf(state, opts.liveLeadActivityMs)
    if (leadActivityMs === undefined) return candidates
    // ① 复用 R1 候选 A（⛔ 第二套 ready/active-chain 判定）。
    let scopeCandidates = []
    try {
      scopeCandidates = scopeNudgeCandidatesOf(state, {
        nowMs,
        sources: opts.sources,
        scopesList: opts.scopesList,
        ...(Number.isFinite(opts.runningWorkers) ? { runningWorkers: opts.runningWorkers } : {}),
        ...(Number.isFinite(opts.maxConcurrentWorkers) ? { maxConcurrentWorkers: opts.maxConcurrentWorkers } : {}),
      })
    } catch { scopeCandidates = [] }
    const readyNoChain = (Array.isArray(scopeCandidates) ? scopeCandidates : [])
      .filter((row) => isObject(row) && row.category === SCOPE_NUDGE_CATEGORIES.READY_NO_CHAIN)
    if (readyNoChain.length === 0) return candidates
    let scopesList = Array.isArray(opts.scopesList) ? opts.scopesList : []
    if (scopesList.length === 0) {
      try { scopesList = normalizeScopes(state) } catch { scopesList = [] }
    }
    const scopeById = new Map()
    for (const scope of scopesList) {
      if (!isObject(scope)) continue
      scopeById.set(textOf(scope.id), scope)
    }
    for (const row of readyNoChain) {
      const scope = scopeById.get(textOf(row.scopeId))
      if (!isObject(scope)) continue
      const lastProgressMs = leadProgressMsOf(state, scope, { liveLeadActivityMs: opts.liveLeadActivityMs })
      if (lastProgressMs === undefined) continue
      const idleMs = nowMs - lastProgressMs
      if (!(idleMs > LEAD_STALL_MS)) continue
      const counts = isObject(row.counts) ? row.counts : {}
      candidates.push({
        category: LEAD_STALL_CATEGORY,
        scopeId: textOf(row.scopeId),
        title: textOf(row.title) || textOf(row.scopeId),
        keys: Array.isArray(row.keys) ? row.keys : [],
        counts: {
          ready: Number.isFinite(counts.ready) ? counts.ready : 0,
          planned: Number.isFinite(counts.planned) ? counts.planned : 0,
        },
        progress: isObject(row.progress) ? row.progress : null,
        idleMs: Math.floor(idleMs),
        lastProgressAt: isoOf(lastProgressMs),
      })
    }
  } catch { /* fail-soft：返回已收集候选（不抛、不伪造）；不可判定 ⇒ fail-closed 不催 */ }
  return candidates
}

/**
 * 停滞督促签名（scopeId + 候选 item keys/states/kind；**不含 idleMs/时间** ⇒ 停滞时长增长不改变签名，
 * 同状态 20min 去重可生效；复用本模块既有 `shortHashOf`，⛔ 第二套 hash）。
 * @param {Array<object>} candidates
 * @returns {string}
 */
export function leadStallSignatureOf(candidates) {
  const rows = (Array.isArray(candidates) ? candidates : [])
    .filter(isObject)
    .map((candidate) => [
      LEAD_STALL_CATEGORY,
      textOf(candidate.scopeId),
      (Array.isArray(candidate.keys) ? candidate.keys : []).map((row) => [textOf(row.key), textOf(row.state), textOf(row.kind)]),
    ])
  return shortHashOf(JSON.stringify({ leadStall: rows }))
}

/**
 * 停滞督促决策（纯函数；暂停/静默/hold/双向去重/同轮摘要去重/20min 去重全部在此写死）。
 *
 * 优先级（写死）：
 * ```
 * paused || silent || holdActive ⇒ 抑制（作息暂停期绝不催；外部抑制可持久化）
 * 近期 R1 scope 督促已注入 || 近期空闲激活已提醒 || 本轮自检摘要已注入 ⇒ 抑制
 * 无候选 ⇒ no-candidates
 * 同签名 + 上次注入失败 ⇒ 重试；同签名 + <20min ⇒ signature 去重；同签名 + ≥20min ⇒ 周期再提醒
 * 签名变化/首次 ⇒ candidates-changed
 * ```
 * @param {object} input
 * @param {object} input.state storage.readState() 结果
 * @param {number} [input.nowMs]
 * @param {object} [input.sources] scope 源文档预读结果
 * @param {number|string|Date} [input.liveLeadActivityMs] lead 最后活动读数（live 优先）
 * @param {boolean} [input.holdActive] 秘书 hold 生效中
 * @param {boolean} [input.scopeNudgeRecent] 近期已由 R1 scope 督促注入（host 同轮显式传递）
 * @param {boolean} [input.summaryAttempted] 本轮周期自检摘要已尝试注入（一轮最多一条 lead 注入）
 * @returns {object} `{trigger, suppressed, suppressDeduped, persistSuppression, reason, signature,
 *   scopeIds, itemKeys, counts, candidates, previous}`
 */
export function leadStallDecisionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const state = i.state
  let candidates = []
  try {
    candidates = leadStallCandidatesOf(state, {
      nowMs,
      sources: i.sources,
      liveLeadActivityMs: i.liveLeadActivityMs,
    })
  } catch { candidates = [] }
  const signature = candidates.length === 0 ? '' : leadStallSignatureOf(candidates)
  const scopeIds = candidates.map((row) => textOf(row.scopeId)).filter((id) => id !== '')
  const itemKeys = []
  for (const row of candidates) {
    for (const keyRow of Array.isArray(row.keys) ? row.keys : []) itemKeys.push(textOf(keyRow.key))
  }
  const counts = {
    scopes: scopeIds.length,
    ready: candidates.reduce((sum, row) => sum + (Number.isFinite(row.counts?.ready) ? row.counts.ready : 0), 0),
    planned: candidates.reduce((sum, row) => sum + (Number.isFinite(row.counts?.planned) ? row.counts.planned : 0), 0),
    chains: 0,
  }
  const base = {
    trigger: false,
    suppressed: false,
    suppressDeduped: false,
    persistSuppression: false,
    reason: 'no-candidates',
    signature,
    scopeIds,
    itemKeys: itemKeys.filter((key) => key !== ''),
    counts,
    candidates,
    previous: null,
  }
  if (candidates.length === 0) return base
  const previous = leadStallRecordOf(state)
  const suppress = (reason) => {
    // 自去重（signature）不覆盖已注入登记；外部抑制（pause/silent/hold/双通道/摘要）写登记并在解除后立即催。
    const persistSuppression = reason !== LEAD_STALL_SUPPRESS_REASONS.SIGNATURE
    const prevAtMs = previous === null ? undefined : toMs(previous.at)
    const sameSuppression = persistSuppression
      && previous !== null
      && previous.status === SCOPE_NUDGE_STATUS.SUPPRESSED
      && previous.signature === signature
      && previous.suppressionReason === reason
      && prevAtMs !== undefined
      && nowMs - prevAtMs < SCOPE_NUDGE_DEDUPE_MS
    return { ...base, suppressed: true, reason, suppressDeduped: sameSuppression, persistSuppression, previous }
  }
  // ① 工作区暂停/静默/hold 一律不催（作息暂停期绝不催；既有语义优先）。
  let readings = { paused: false, silent: false }
  try { readings = pauseSilentReadingOf(state, nowMs) } catch { /* fail-soft */ }
  if (readings.paused) return suppress(LEAD_STALL_SUPPRESS_REASONS.WORKSPACE_PAUSED)
  if (readings.silent) return suppress(LEAD_STALL_SUPPRESS_REASONS.WORKSPACE_SILENT)
  if (i.holdActive === true) return suppress(LEAD_STALL_SUPPRESS_REASONS.SECRETARY_HOLD)
  // ② 与 R1 scope 督促双向去重（同轮最多一条 lead 注入）。
  const scopeNudgeRecent = i.scopeNudgeRecent === true || isScopeNudgeRecentOf(state, nowMs)
  if (scopeNudgeRecent) return suppress(LEAD_STALL_SUPPRESS_REASONS.SCOPE_NUDGE)
  // ③ 同窗口内既有空闲激活已提醒 ⇒ 不重复催。
  const idleNudgeAtMs = toMs(isObject(state?.idleActivation) ? state.idleActivation.lastNudgeAt : undefined)
  if (idleNudgeAtMs !== undefined && nowMs - idleNudgeAtMs < SCOPE_NUDGE_DEDUPE_MS) {
    return suppress(LEAD_STALL_SUPPRESS_REASONS.IDLE_ACTIVATION)
  }
  // ④ 本轮自检摘要已注入 ⇒ 本轮不再催（一轮最多一条 lead 注入）。
  if (i.summaryAttempted === true) return suppress(LEAD_STALL_SUPPRESS_REASONS.SELF_CHECK_SUMMARY)
  // ⑤ 同签名去重 / 重试 / 周期再提醒。
  if (previous !== null && previous.signature === signature) {
    if (previous.status === SCOPE_NUDGE_STATUS.UNAVAILABLE && previous.injectedOk !== true) {
      return { ...base, trigger: true, reason: LEAD_STALL_DUE_REASONS.INJECT_RETRY, previous }
    }
    if (previous.status === SCOPE_NUDGE_STATUS.SUPPRESSED) {
      return { ...base, trigger: true, reason: LEAD_STALL_DUE_REASONS.CANDIDATES_CHANGED, previous }
    }
    const prevAtMs = toMs(previous.at)
    if (prevAtMs !== undefined && nowMs - prevAtMs >= SCOPE_NUDGE_DEDUPE_MS) {
      return { ...base, trigger: true, reason: LEAD_STALL_DUE_REASONS.REPEAT, previous }
    }
    return suppress(LEAD_STALL_SUPPRESS_REASONS.SIGNATURE)
  }
  // ⑥ 首次/候选状态变化 ⇒ 立即督促。
  return { ...base, trigger: true, reason: LEAD_STALL_DUE_REASONS.CANDIDATES_CHANGED, previous }
}

/**
 * 一行 lead 停滞督促文本（一行 + 计数 + scope 指针 + 建议开批 + `⛔ 不建票不建链` 声明；⛔ 不含换行）。
 * @param {{workspace?:string, candidates?:object[], nowMs?:number}} [input]
 * @returns {string}
 */
export function buildLeadStallText(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace) || '<workspace>'
  const candidates = (Array.isArray(i.candidates) ? i.candidates : []).filter(isObject)
  const scopeIds = candidates.map((row) => textOf(row.scopeId)).filter((id) => id !== '')
  const ready = candidates.reduce((sum, row) => sum + (Number.isFinite(row.counts?.ready) ? row.counts.ready : 0), 0)
  const planned = candidates.reduce((sum, row) => sum + (Number.isFinite(row.counts?.planned) ? row.counts.planned : 0), 0)
  const idleValues = candidates.map((row) => row.idleMs).filter((value) => Number.isFinite(value) && value > 0)
  const idleMs = idleValues.length > 0 ? Math.max(...idleValues) : LEAD_STALL_MS
  const minutes = Math.max(1, Math.floor(idleMs / 60000))
  const scopeText = scopeIds.length === 0 ? '（scope 明细见 state）' : scopeIds.slice(0, 3).join('、')
  return `【督促】watchdog：秘书停滞 — scope ${scopeText} 有 ${ready} 项 ready / ${planned} 项 planned 已 ≥${minutes}min 无推进（建议开批/处置）｜指针：${workspace}/${SUPERAGENT_DIR}/state.json（scopes/chains）｜superagent_scope_list｜（插件秘书停滞监督自动注入；⛔ 不建票不建链）`
}

/**
 * 生成待写 `state.selfCheck.leadStall` 记录（与 scopeNudge 记录同形状；host 用 withState 写；纯函数）。
 * @param {object} input `{decision, nowMs, injectedTo, injectedMode, injectedOk, injectedCode, status?, suppressionReason?}`
 * @returns {object}
 */
export function buildLeadStallRecord(input = {}) {
  return buildScopeNudgeRecord(input)
}
