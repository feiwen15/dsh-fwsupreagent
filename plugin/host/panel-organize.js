/**
 * 早期版本 R3 / 0.6.47：面板统一整理（固定全量管道 + 逐项重判）。
 *
 * 口径（环计划 §R3 B 段逐字）：
 *  - **T1 触发（最终口径）**：唯一自动触发=**里程碑**（链终态 / 批次收口 / 安装门结算等既有里程碑点；
 * 复用插件里程碑事件，⛔ 不新造触发器）；⛔ 不因会话激活/子代理通知触发；⛔ 不设每日定时器；
 * 同一里程碑幂等一次；用户显式说「整理面板」时也执行一次（人工入口，属用户指令非自动触发）。
 * 每次触发=**全量固定管道**（不逐项人工判断）。
 *  - **早期版本 A5/7 D4**：
 *    `triage=escalated/needsUser` 的 followup（= 待你裁定行）**永不被自动收口**（supersededBy / file-evidence /
 *    source-terminal 全部确定性证据路径一律不关；仅保留 + 证据指针）；显式关闭只能由用户/lead 走
 *    `superagent_followup_update` / `superagent_chain_followup_update`。背景：早期批收口 6 条 escalated 在
 *    chain-terminal 里程碑被 autoClose（file-evidence×5 只判「路径存在」、source-terminal×1）⇒ 待裁内容从
 * 看板/待办消失（内容仅留归档 JSON，见 `早期证据目录` §6）。ticket/chain/scope 的确定性收口不变。
 * 受保护行 verdict=**keep**（reason=`escalated-needs-user-hold`，evidence 只读附「本可 auto-close 的原因」）；
 *    **无确定性证据**路径不变（仍 needs-review + panelNeedsReview）——保护只阻断 autoClose，不改 needsReview 语义。
 *  - **T2 固定管道（顺序固定、规则写死；每步幂等、可回退 manifest）**：
 *    ① 账本行真删（早期环 W [Q15]：满 `artifactRetentionDays` 直接真删；取代旧「ledger 归档=只移不删」60 天口径）→
 *    ② 逐项重判（needsUser/非终态票/非终态链/未归档 scope：确定性证据已解决 ⇒ 自动收口
 *    + 审计 + 证据指针；未解决 ⇒ 保留；不可判定 ⇒ 保留标 needsReview；**P70 型「已修未关」必须自动收口**）
 *    → ③ agent 退役（运行中链 `chain.managers[]` 永不退役；Q1 在 R4 完整修，本环最小保护）→
 *    ④ 会话 trash→purge（按 artifactRetentionDays；复用 superagent_session_cleanup；**只删回收站内满期的
 *    「会话条目」（`items/<id>`+`meta/<id>.json`），⛔ 不删日期目录**）→ ⑤ scope 归档 →
 *    ⑥ events 行真删（早期环 W [Q15]：满期 `at` 行原子重写真删 + manifest 计数；取代旧「events 归档」）→
 *    ⑦ 产物保留期真删（条目级；H1 面 + W 统一面：`_tmp` 全量/归档条目含 README·manifest/回收站非会话/
 *    audit·logs·cache/journal 行；⛔ 不删整目录）。
 *    R2-27 保留天数单源（早期环 W 更新）：`artifactRetentionDays` 驱动 ①④⑥⑦⑧ 全部保留期删除（统一口径）；
 *    ⛔ 不再有账本/events 自有保留窗口（旧 30 天+2000 行滚动归档已随「只移不删」退役）。
 *  - **T3 安全与展示**：红线=**有确定性证据才关**（⛔ 无证据批量关闭、⛔ 不把待裁项当默认同意）；
 * 删除类只走 C1–C4 保留天数机制+manifest；面板一行「最近整理：重判 X · 自动收口 N · 保留 M（明细指针）」，
 * 审计事件列自动收口清单（id/理由/证据）便于复查。
 *
 * 本模块**不注册任何触发器**：只接受调用方传入的 `trigger` 白名单值（里程碑/人工），无 timer / 无激活 hook。
 * 执行体（账本归档/退役/会话清理/events/产物清理）全部**注入**，单测可 fake 并断言顺序；对外入口永不抛。
 */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fromChainStatus, fromTicketStatus, isReviewPending, isTerminalStatus } from './status-normalize.js'
import { ARTIFACT_RETENTION_DEFAULT_DAYS, resolveArtifactRetentionDays } from './artifact-retention.js'
import { SUPERAGENT_ARCHIVE_DIR, SUPERAGENT_DIR } from './workspace-root.js'
import { localDateOf, nowDateOf } from './time.js'
// 早期版本 R3 attempt2 [审阅阻断项修复]：scope 状态由 `deriveScopeView`（scopes.js 唯一状态算法）派生；
// 历史 早期版本 / F9-B R3 dual-read（`>=2` 读 `items[].state`）——早期版本 / v1 兼容退役 R2 起读侧 v1 已
// fail-closed（生产 ctx 恒 v2；旧派生仅供迁移内部）⇒ 门禁仍只走派生视图，⛔ 不另读/不双写。
import {
  SCOPE_REASONS,
  deriveScopeView,
  normalizeScopes,
  readScopeSourceParsed,
  workspacePauseReading,
  workspaceSilentReading,
} from './scopes.js'
// R3（T-20261205-633）：链自动收口（chain-stop 行直调 ctx.stopChain）的级联停票 ⇒
// 既有 `ticketStopped` 收口**唯一入口**（与工具层 `superagent_chain_stop` 同口径；⛔ 本文件不另写一套）。
import { fireTicketStoppedHooks, stoppedCascadeTicketsOf } from './stop-cascade-hooks.js'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** state 指针键（最近整理摘要 + 里程碑幂等 marker + needsReview 清单）。 */
export const PANEL_ORGANIZE_STATE_KEY = 'panelOrganize'
/** 审计事件 kind。 */
export const PANEL_ORGANIZE_EVENT = 'panel/organize'
/** T2 固定管道（顺序写死；测试断言此数组）。
 * 早期环 W：**① ledger 归档 / ⑥ events 归档被真删取代**（只移不删=60 天口径 ⇒ 偏差）——
 * 里程碑管道改为「**满 artifactRetentionDays 直接真删**」（账本行/events 行；删前 manifest+事件；⛔ 不新 timer/键）。
 * O5-R2（2026-12-02 用户裁定 Q3=A）：原④「会话 trash→purge」整步下线（插件不再自动搬/删会话）⇒ 8 步→7 步。 */
export const PANEL_ORGANIZE_STEPS = Object.freeze([
  'ledger-purge',
  'revalidate',
  'agent-retire',
  'scope-archive',
  'events-purge',
  'artifact-purge',
  // 早期环 V [Q14 ④]：excluded scope 项 30 天保留期后真删（复用同一里程碑管道 + retentionDays）。
  'scope-item-purge',
])
/** 步骤中文标签（审计/面板明细分列用）。 */
export const PANEL_ORGANIZE_STEP_LABELS = Object.freeze({
  'ledger-purge': '账本行真删（满保留期）',
  revalidate: '逐项重判',
  'agent-retire': 'agent 退役',
  'scope-archive': 'scope 归档',
  'events-purge': 'events 行真删（满保留期）',
  'artifact-purge': '产物保留期真删',
  'scope-item-purge': 'scope 项真删（满保留期）',
})
/** 触发白名单（T1 最终口径：只里程碑 + 用户显式人工入口）。 */
export const PANEL_ORGANIZE_TRIGGERS = Object.freeze(['chain-terminal', 'batch-close', 'install-gate-settled', 'manual'])
/** 里程碑幂等 marker 上限。 */
export const PANEL_ORGANIZE_DEDUPE_CAP = 100
/** needsReview 清单上限（面板只显示计数；明细留最近 N 条）。 */
export const PANEL_ORGANIZE_NEEDS_REVIEW_CAP = 50
/** 重判裁决（三分类）。 */
export const REVALIDATION_VERDICTS = Object.freeze(['auto-close', 'keep', 'needs-review'])
/** 自动收口的确定性证据类别（T3 红线：只这些理由可关）。 */
export const AUTO_CLOSE_REASONS = Object.freeze(['superseded', 'file-evidence', 'source-terminal', 'scope-closure-ready'])
/**
 * 早期版本 A5/7 D4：受保护 followup（triage=escalated/needsUser）重判 verdict=**keep** 的 reason
 * （**不**进 AUTO_CLOSE_REASONS；语义 = 行被面板保护性保留，原 status/needsUser/disposition/content 原样）。
 */
export const ESCALATED_NEEDS_USER_HOLD_REASON = 'escalated-needs-user-hold'
/** Q1 最小保护 skipReason（运行中链环总管）。 */
export const PROTECTED_CHAIN_MANAGER_SKIP_REASON = 'protected-chain-manager'
/** 运行中链状态（Q1 保护口径；与 R4 完整修复对齐后可再收窄）。 */
const PROTECTED_CHAIN_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])
/** 整理明细落盘目录（审计指针；只增不改）。早期版本 R8 [R2-11]：归档根单源（workspace-root）。 */
export const ORGANIZE_DETAIL_DIRNAME = join(SUPERAGENT_ARCHIVE_DIR, 'panel-organize')
/** 明细文件上限（每个 run 一份 JSON）。 */
const MAX_DETAIL_AUTO_CLOSE = 200
/** 证据文件 sha 上限（超过不计算 sha256，只记 bytes；避免大文件阻塞里程碑）。 */
const MAX_EVIDENCE_BYTES = 16 * 1024 * 1024
/** 里程碑 key 字符串上限。 */
const MAX_KEY_LENGTH = 200
/** scope 源文档预读上限（里程碑管道 fail-soft；超出 ⇒ 未读到的 source-backed scope 保守 keep）。 */
const MAX_SCOPE_SOURCE_READS = 50
/** 会话 trash 候选上限（C3-⑤；每次里程碑最多处理 50 个已归档会话）。 */
const MAX_SESSION_TRASH_CANDIDATES = 50
/**
 * scope 派生「不可判定」原因前缀：绑定权威缺失/源不可读 ⇒ 保留并标 needsReview；
 * 其余未完成（deps-not-done/ready/running 等）是**明确未解决** ⇒ keep（⛔ 不制造 needsReview 噪音）。
 */
const SCOPE_INDETERMINATE_REASON_PREFIXES = Object.freeze([
  SCOPE_REASONS.TICKET_MISSING,
  SCOPE_REASONS.CHAIN_MISSING,
  SCOPE_REASONS.SOURCE_UNAVAILABLE,
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
/**
 * 早期版本 / v1 兼容退役 R2：账本 schema 闸错误（`storage.js#readStateRaw` 抛
 * `state/schema-*`）必须**原样 rethrow**——⛔ 吞成 `organize/internal` 或「跳过 dedupe 继续跑 8 步管道」
 *（尤其①真删/⑤归档不得在 v1 账本上执行）。识别=code 前缀（本模块只经 deps 注入 readState）。
 */
const isSchemaGateErrorOf = (error) => error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-')
const nonEmptyStringOf = (value) => {
  const text = textOf(value)
  return text
}
const isoOf = (date) => (date instanceof Date ? date.toISOString() : new Date().toISOString())

// 早期版本 R7-B2 / M-03：时间/日期 helper 单源（旧 nowOf/localDateOf 副本删除）。
const nowOf = nowDateOf

/**
 * 里程碑幂等 key（`cause:ref`；用于同里程碑只跑一次）。
 * @param {{cause?:string, ref?:string}} input
 */
export function milestoneKeyOf(input = {}) {
  const cause = textOf(input.cause)
  const ref = textOf(input.ref)
  if (cause === '' && ref === '') return ''
  return `${cause}:${ref}`.slice(0, MAX_KEY_LENGTH)
}

/**
 * 触发白名单校验（⛔ 会话激活/子代理通知/定时器值一律拒绝）。
 * @param {string} trigger
 */
export function assertOrganizeTrigger(trigger) {
  const value = textOf(trigger)
  if (value === '') return { ok: false, code: 'organize/trigger-required', message: '整理管道必须声明 trigger' }
  if (!PANEL_ORGANIZE_TRIGGERS.includes(value)) {
    return {
      ok: false,
      code: 'organize/non-milestone-trigger',
      message: `trigger 必须是 ${PANEL_ORGANIZE_TRIGGERS.join('|')} 之一（⛔ 会话激活/子代理通知/每日定时器不得触发整理管道）`,
    }
  }
  return { ok: true, trigger: value }
}

// ---------------------------------------------------------------------------
// T2-③：Q1 最小保护（运行中链 chain.managers[] 永不退役）
// ---------------------------------------------------------------------------

/**
 * 运行中（非终态）链的全部总管会话 id：`chain.managerSessionId` + `chain.managers[].sessionId`。
 * 用于把 Q1 保护注入 agent 退役步骤（⛔ 运行中链环总管不得被 stale 退役）。
 *
 * @param {object} state
 * @returns {Set<string>}
 */
export function protectedChainManagerSessionIdsOf(state) {
  const out = new Set()
  const chains = isObject(state?.chains) ? state.chains : {}
  for (const chain of Object.values(chains)) {
    if (!isObject(chain)) continue
    const status = fromChainStatus(chain)
    if (!PROTECTED_CHAIN_STATUSES.includes(status)) continue
    const managerSessionId = nonEmptyStringOf(chain.managerSessionId)
    if (managerSessionId !== '') out.add(managerSessionId)
    for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
      if (!isObject(row)) continue
      const sessionId = nonEmptyStringOf(row.sessionId)
      if (sessionId !== '') out.add(sessionId)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// T2-②：scope 生产派生视图（attempt2 阻断项修复：状态全派生、不双写 ENV-9）
// ---------------------------------------------------------------------------

/**
 * 构造 scope 派生视图上下文（**同步、无 IO**；字段口径与生产 `tools-main.js#scopeViewContextOf` /
 * `#scopeSyncViewContextOf` 一致：tickets/chains/scopes/sources/paused/silent/槽位读数）。
 *
 * @param {object} state
 * @param {object[]} scopesList 归一化 scope 列表（`normalizeScopes(state)`）
 * @param {{sources?:object, now?:Date|string|Function}} [options] `sources`: scopeId → `readScopeSourceParsed` 结果
 * @returns {object}
 */
function buildScopeViewContextOf(state, scopesList, options = {}) {
  const now = nowOf(options.now)
  const nowMs = now.getTime()
  let pauseReading = { paused: false }
  let silentReading = { silent: false }
  try { pauseReading = workspacePauseReading(state) } catch { pauseReading = { paused: false } }
  try { silentReading = workspaceSilentReading(state, nowMs) } catch { silentReading = { silent: false } }
  return {
    nowMs,
    tickets: isObject(state?.tickets) ? state.tickets : {},
    chains: isObject(state?.chains) ? state.chains : {},
    // 早期版本 / F9-B R3：重判/归档门禁与读路径同口径
    // （早期版本起生产恒 v2；v1 读侧已 fail-closed，⛔ 不靠字段存在猜语义）。
    ...(Number.isInteger(state?.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
    scopes: Array.isArray(scopesList) ? scopesList : [],
    sources: isObject(options.sources) ? options.sources : {},
    paused: pauseReading?.paused === true,
    silent: silentReading?.silent === true,
    runningWorkers: 0,
    maxConcurrentWorkers: 1,
  }
}

/**
 * 派生全部**未归档** scope 视图（id → `deriveScopeView` 视图；派生失败 ⇒ `errors[id]`）。
 * 派生不可用（源不可读/绑定缺失）由 `evaluateRevalidationRow` 判 `needsReview`，⛔ 不猜 done；
 * 状态事实走 `deriveScopeView` 单一算法（历史 早期版本 dual-read：`schemaVersion>=2` 读 `items[].state`；
 * 早期版本起 v1 读侧已 fail-closed ⇒ 生产恒 v2），本函数 ⛔ 不另读/不双写。
 *
 * @param {object} state
 * @param {{sources?:object, now?:Date|string|Function}} [options]
 * @returns {{views:object, errors:object, scopes:object[]}}
 */
export function deriveScopeViewsOf(state, options = {}) {
  const scopesList = normalizeScopes(state)
  const ctx = buildScopeViewContextOf(state, scopesList, options)
  const views = {}
  const errors = {}
  for (const scope of scopesList) {
    if (scope.archived === true) continue
    try {
      views[scope.id] = deriveScopeView(scope, ctx)
    } catch (error) {
      errors[scope.id] = error instanceof Error ? error.message : String(error)
    }
  }
  return { views, errors, scopes: scopesList }
}

/**
 * 预读未归档 scope 的源文档（**只读**、fail-soft、上限 `MAX_SCOPE_SOURCE_READS`）。
 * 生产口径=源文档为授权来源：源可读才可能派生 done；v2 账本另按持久 `items[].state` dual-read（B3），
 * 本函数只预读源文档（⛔ 不读/不写 item 状态）。
 *
 * @param {string} workspace
 * @param {object} state
 * @param {{onlyIds?:string[]}} [options]
 * @returns {Promise<object>} scopeId → `readScopeSourceParsed` 结果
 */
export async function readScopeSourcesOf(workspace, state, options = {}) {
  const sources = {}
  if (textOf(workspace) === '') return sources
  const scopesList = normalizeScopes(state)
  const onlyIds = Array.isArray(options.onlyIds) ? options.onlyIds.filter((id) => typeof id === 'string' && id !== '') : null
  let reads = 0
  for (const scope of scopesList) {
    if (scope.archived === true) continue
    if (textOf(scope.sourcePath) === '') continue
    if (onlyIds !== null && !onlyIds.includes(scope.id)) continue
    if (reads >= MAX_SCOPE_SOURCE_READS) break
    reads += 1
    try {
      sources[scope.id] = await readScopeSourceParsed(workspace, scope.sourcePath)
    } catch (error) {
      sources[scope.id] = { ok: false, code: 'scope/source-unreadable', message: error instanceof Error ? error.message : String(error) }
    }
  }
  return sources
}

/** 单行 scope 派生视图（优先 planRevalidation 预计算 `ctx.scopeViews`；否则按 state 现场派生；失败 ⇒ null）。 */
function scopeViewOfRow(row, ctx) {
  const id = nonEmptyStringOf(row?.id)
  if (id === '') return null
  if (isObject(ctx?.scopeViews) && isObject(ctx.scopeViews[id])) return ctx.scopeViews[id]
  try {
    const state = isObject(ctx?.state) ? ctx.state : {}
    const derived = deriveScopeViewsOf(state, { sources: ctx?.scopeSources, now: ctx?.now })
    return isObject(derived.views[id]) ? derived.views[id] : null
  } catch {
    return null
  }
}

/** item 是否「派生不可判定」（权威缺失/源不可读）⇒ needsReview；其余未完成=明确未解决 ⇒ keep。 */
function scopeItemIndeterminateOf(item) {
  if (!isObject(item) || item.state !== 'blocked') return false
  const reasons = Array.isArray(item.reasons)
    ? item.reasons
    : (typeof item.reason === 'string' && item.reason !== '' ? [item.reason] : [])
  return reasons.some((reason) => {
    const text = textOf(reason)
    return SCOPE_INDETERMINATE_REASON_PREFIXES.some((prefix) => text.startsWith(prefix))
  })
}

// ---------------------------------------------------------------------------
// C3-⑤：会话「已归档时间」真实来源（attempt2 审阅§4-1 修复）
// ---------------------------------------------------------------------------

/**
 * 收集插件归档会话的**真实归档时间**（C3-⑤ trash 年龄判据）。
 *
 * 生产形状（真实 state 实测）：`state.managers` 107 行**无 `archived`/`archivedAt` 字段** ⇒ 旧实现 trash 分支
 * 生产恒 0（审阅 §4-1）。真实时间戳来源（按优先级去重）：
 *  ① `state.chains[].managers[].archivedAt`（环总管归档写入；真实 17 链/67 行）；
 *  ② `state.lastAgentCleanup.at` + `archivedStale[]`（上次 stale 退役批次的执行时间）；
 *  ③ `state.managers[].archivedAt`（旧/兼容形状，若存在）；
 *  ④ 早期版本 R4：`options.extraRows`（生产=事件历史派生，
 *     `collectArchivedSessionAgesFromEvents`：`agent/cleanup` 事件 `at` 是**真实归档执行时间**，
 * 覆盖「registry-only 无 archivedAt」的已归档会话 ⇒ 扩展年龄判据；无任何真实时间戳 ⇒ 仍不猜、不 trash）。
 * 无时间戳的归档会话（registry-only）**不猜年龄、不 trash**（如实声明）。
 *
 * @param {object} state
 * @param {{extraRows?:Array<{sessionId:string, archivedAt:string, source:string}>}} [options]
 * @returns {Array<{sessionId:string, archivedAt:string, source:string}>}
 */
export function collectArchivedSessionAges(state, options = {}) {
  const out = []
  const seen = new Set()
  const push = (sessionId, archivedAt, source) => {
    const id = nonEmptyStringOf(sessionId)
    const at = textOf(archivedAt)
    if (id === '' || at === '' || !Number.isFinite(Date.parse(at))) return
    if (seen.has(id)) return
    seen.add(id)
    out.push({ sessionId: id, archivedAt: at, source })
  }
  const chains = isObject(state?.chains) ? state.chains : {}
  for (const chain of Object.values(chains)) {
    if (!isObject(chain) || !Array.isArray(chain.managers)) continue
    for (const row of chain.managers) {
      if (!isObject(row)) continue
      push(row.sessionId, row.archivedAt, 'chain-managers-archivedAt')
    }
  }
  if (isObject(state?.lastAgentCleanup)) {
    const at = textOf(state.lastAgentCleanup.at)
    const archivedStale = Array.isArray(state.lastAgentCleanup.archivedStale) ? state.lastAgentCleanup.archivedStale : []
    for (const id of archivedStale) push(id, at, 'last-agent-cleanup')
  }
  for (const row of Array.isArray(state?.managers) ? state.managers : []) {
    if (!isObject(row)) continue
    if (row.archived !== true && textOf(row.archivedAt) === '') continue
    push(row.sessionId, row.archivedAt, 'managers-archived-row')
  }
  // 早期版本 R4：调用方注入的**真实时间戳**补充源（生产=事件历史派生；
  // 只在既有来源未覆盖该会话时补，source 如实记录来源，⛔ 不覆盖权威 archivedAt）。
  for (const row of Array.isArray(options?.extraRows) ? options.extraRows : []) {
    if (!isObject(row)) continue
    push(row.sessionId, row.archivedAt, textOf(row.source) || 'extra-source')
  }
  return out
}

// ---------------------------------------------------------------------------
// C3-⑤ 扩展（早期版本 R4）：事件历史派生的**真实归档时间**
// ---------------------------------------------------------------------------

/** 事件文件路径（当前 + 归档事件）。 */
const EVENTS_FILE_REL = join(SUPERAGENT_DIR, 'events.jsonl')
const LEDGER_ARCHIVE_ROOT_REL = SUPERAGENT_ARCHIVE_DIR
/** 事件扫描上限（防里程碑 IO 失控；真实工作区 4 个归档事件文件 ≈ 552KB + 当前 2.7MB）。 */
const EVENTS_AGE_SCAN_LIMITS = Object.freeze({ maxFiles: 80, maxBytes: 32 * 1024 * 1024, maxEvents: 20000, maxRows: 1000 })

/** 从一个事件行提取归档/恢复语义（纯函数；非法 ⇒ null）。 */
function archivedSessionEventOf(event) {
  if (!isObject(event)) return null
  const kind = textOf(event.kind)
  const at = textOf(event.at)
  if (at === '' || !Number.isFinite(Date.parse(at))) return null
  if (kind === 'manager/unarchived') {
    const sessionId = nonEmptyStringOf(event.sessionId)
    return sessionId === '' ? null : { at, kind: 'unarchived', sessionIds: [sessionId] }
  }
  if (kind !== 'agent/cleanup') return null
  if (event.dryRun === true) return null
  const ids = []
  for (const source of [event.archivedStale, event.archivedIds]) {
    for (const raw of Array.isArray(source) ? source : []) {
      const id = nonEmptyStringOf(raw)
      if (id !== '' && !ids.includes(id)) ids.push(id)
    }
  }
  return ids.length === 0 ? null : { at, kind: 'cleanup-archived', sessionIds: ids }
}

/** 只读列出一个事件文件路径（不存在 ⇒ ''）。 */
async function readEventLines(path, budget) {
  try {
    const text = await readFile(path, 'utf8')
    budget.bytes += text.length
    const events = []
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const parsed = archivedSessionEventOf(JSON.parse(trimmed))
        if (parsed !== null) events.push(parsed)
      } catch { /* 单行坏 JSON ⇒ 跳过（fail-soft） */ }
    }
    return events
  } catch {
    return []
  }
}

/**
 * 早期版本 R4：从**插件事件历史**派生已归档会话的真实归档时间。
 *
 * 依据：`agent/cleanup` 事件的 `at` 是归档**执行时刻**（`appendCleanupEvent` 写入 archivedStale/archivedIds），
 * 属真实时间戳（⛔ 不是猜测）；`manager/unarchived` 事件用于撤销旧归档记录。覆盖的事件来源：
 *  - `.superagent/events.jsonl`（当前滚动文件）；
 *  - `.superagent/归档/<date>/events/events-<date>-<sha16>.jsonl`（events 滚动归档文件，只读）。
 *
 * 有界（`EVENTS_AGE_SCAN_LIMITS`）；解析失败/超限 ⇒ fail-soft 返回已读部分 + truncated 标记（⛔ 不抛）。
 * 无事件记录的 registry-only 会话**仍不猜年龄**（由调用方如实跳过）。
 *
 * @param {{workspace:string, limits?:object}} input
 * @returns {Promise<{ok:boolean, rows:Array<{sessionId:string, archivedAt:string, source:string}>,
 *   scannedFiles:number, scannedEvents:number, truncated:boolean}>}
 */
export async function collectArchivedSessionAgesFromEvents(input = {}) {
  const workspace = textOf(input.workspace)
  const limits = { ...EVENTS_AGE_SCAN_LIMITS, ...(isObject(input.limits) ? input.limits : {}) }
  const out = { ok: true, rows: [], scannedFiles: 0, scannedEvents: 0, truncated: false }
  if (workspace === '') return { ...out, ok: false }
  const budget = { bytes: 0, files: 0 }
  const eventBatches = []
  try {
    // ① 归档事件文件（按文件名/日期升序，先老后新）。
    const root = join(workspace, LEDGER_ARCHIVE_ROOT_REL)
    const dateDirs = []
    try {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isDirectory()) dateDirs.push(entry.name)
      }
    } catch { /* 无归档目录 ⇒ 只读当前 events.jsonl */ }
    dateDirs.sort()
    for (const date of dateDirs) {
      if (budget.files >= limits.maxFiles || budget.bytes >= limits.maxBytes) { out.truncated = true; break }
      const eventsDir = join(root, date, 'events')
      let files = []
      try {
        files = (await readdir(eventsDir, { withFileTypes: true }))
          .filter((entry) => entry.isFile() && /^events-.*\.jsonl$/.test(entry.name))
          .map((entry) => entry.name)
          .sort()
      } catch { files = [] }
      for (const name of files) {
        if (budget.files >= limits.maxFiles || budget.bytes >= limits.maxBytes) { out.truncated = true; break }
        budget.files += 1
        eventBatches.push(await readEventLines(join(eventsDir, name), budget))
      }
    }
    // ② 当前 events.jsonl（最新；最后应用 ⇒ 覆盖旧记录）。
    if (budget.files < limits.maxFiles && budget.bytes < limits.maxBytes) {
      budget.files += 1
      eventBatches.push(await readEventLines(join(workspace, EVENTS_FILE_REL), budget))
    } else out.truncated = true
  } catch {
    out.truncated = true
  }
  // ③ 时间戳升序应用（归档 ⇒ 记录；恢复 ⇒ 删除；后事件覆盖前事件）。
  const events = eventBatches.flat()
  out.scannedFiles = budget.files
  out.scannedEvents = events.length
  if (events.length > limits.maxEvents) out.truncated = true
  const map = new Map()
  events
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at))
    .slice(0, limits.maxEvents)
    .forEach((event) => {
      for (const sessionId of event.sessionIds) {
        if (event.kind === 'unarchived') map.delete(sessionId)
        else map.set(sessionId, { sessionId, archivedAt: event.at, source: 'events-agent-cleanup' })
      }
    })
  out.rows = [...map.values()].sort((left, right) => left.sessionId.localeCompare(right.sessionId)).slice(0, limits.maxRows)
  if (map.size > limits.maxRows) out.truncated = true
  return out
}

/**
 * 会话 trash 计划（纯函数）：已归档会话按 `archivedAt` 满期筛选（去重、上限、只读）。
 *
 * 早期版本 R4：
 *  - `extraAgeRows`：真实归档时间补充源（生产=事件历史派生 `collectArchivedSessionAgesFromEvents`）；
 *  - `trashedSessionIds`：已进回收站的会话 ⇒ **不再 trash**（已 trash 项由 purge 侧按回收站日期处理），
 * 单列 `alreadyTrashed` 计数（不误导 dryRun 清单）。
 *
 * @param {{state?:object, now?:Date|string|Function, retentionDays?:number,
 *   extraAgeRows?:Array<{sessionId:string, archivedAt:string, source:string}>,
 *   trashedSessionIds?:Iterable<string>}} [input]
 */
export function planSessionTrash({ state, now, retentionDays, extraAgeRows, trashedSessionIds } = {}) {
  const days = Number.isInteger(retentionDays) && retentionDays > 0 ? retentionDays : ARTIFACT_RETENTION_DEFAULT_DAYS
  const nowDate = nowOf(now)
  const cutoffMs = nowDate.getTime() - days * 24 * 60 * 60 * 1000
  const rows = collectArchivedSessionAges(state, { extraRows: extraAgeRows })
  const trashed = new Set()
  try {
    if (trashedSessionIds !== undefined && trashedSessionIds !== null && typeof trashedSessionIds[Symbol.iterator] === 'function') {
      for (const id of trashedSessionIds) if (typeof id === 'string' && id !== '') trashed.add(id)
    }
  } catch { /* fail-soft：注入非法 ⇒ 不做已 trash 过滤（由 purge 侧兜底） */ }
  const due = []
  const alreadyTrashed = []
  let notDue = 0
  let overCap = 0
  for (const row of rows) {
    if (trashed.has(row.sessionId)) { alreadyTrashed.push(row); continue }
    const archivedAtMs = Date.parse(row.archivedAt)
    if (!Number.isFinite(archivedAtMs) || archivedAtMs > cutoffMs) { notDue += 1; continue }
    if (due.length >= MAX_SESSION_TRASH_CANDIDATES) { overCap += 1; continue }
    due.push(row)
  }
  return {
    ok: true,
    retentionDays: days,
    cutoffMs,
    scanned: rows.length,
    due,
    sessionIds: due.map((row) => row.sessionId),
    alreadyTrashed: alreadyTrashed.map((row) => ({ sessionId: row.sessionId, archivedAt: row.archivedAt, source: row.source })),
    alreadyTrashedCount: alreadyTrashed.length,
    notDue,
    overCap,
    sources: rows.reduce((acc, row) => { acc[row.source] = (acc[row.source] ?? 0) + 1; return acc }, {}),
  }
}

// ---------------------------------------------------------------------------
// T2-②：确定性证据解析（P70 型「已修未关」= evidence 指针里的 path+sha256/bytes 已符合）
// ---------------------------------------------------------------------------

const SHA256_RE = /sha256\s*[:=]\s*([0-9a-fA-F]{64})/
const BYTES_RE = /bytes\s*[:=]\s*(\d+)/

/**
 * 从自由文本证据里解析「文件证据指针」（path + 可选 sha256/bytes）。
 * 例：`"修正已落盘：plugin/README.md sha256=<hex> bytes=11268"`。
 *
 * @param {unknown} value
 * @returns {{raw:string, path:string, sha256:string|null, bytes:number|null, line:number|null}|null}
 */
export function parseEvidencePointer(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return null
  const shaMatched = SHA256_RE.exec(raw)
  const bytesMatched = BYTES_RE.exec(raw)
  const sha256 = shaMatched === null ? null : shaMatched[1].toLowerCase()
  const bytes = bytesMatched === null ? null : Number(bytesMatched[1])
  // 路径 token：直接正则提取「至少包含一个 `/` 且最后一段带扩展名」的 posix/Windows 路径
  // （兼容中文前缀/`file:line` 后缀；`sha256=…`、纯数字等不含 `/` 的 token 不会误命中）。
  const pathMatched = /([A-Za-z0-9_.\-@]+(?:\/[A-Za-z0-9_.\-@]+)+\.[A-Za-z0-9]{1,8})(?::(\d+)(?:-\d+)?)?/.exec(raw)
  if (pathMatched === null) return null
  const path = posixNormalize(pathMatched[1])
  if (path === '') return null
  const line = pathMatched[2] === undefined ? null : Number(pathMatched[2])
  return { raw, path, sha256, bytes: Number.isFinite(bytes) ? bytes : null, line: Number.isFinite(line) ? line : null }
}

/** 路径分隔符归一（解析证据用；保持相对路径形态）。 */
function posixNormalize(value) {
  return textOf(value).replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * 默认文件探针（工作区相对路径 ⇒ {exists,isFile,bytes,sha256}；同步只读、缺失 fail-soft）。
 * @param {string} workspace
 */
export function createFileProbe(workspace) {
  const root = textOf(workspace)
  return (relPath) => {
    const path = textOf(relPath)
    if (root === '' || path === '' || path.includes('..')) return { exists: false }
    try {
      const stat = statSync(join(root, path))
      if (!stat.isFile()) return { exists: true, isFile: false, bytes: null, sha256: null }
      const bytes = stat.size
      let sha256 = null
      if (bytes <= MAX_EVIDENCE_BYTES) {
        try {
          sha256 = createHash('sha256').update(readFileSync(join(root, path))).digest('hex')
        } catch {
          sha256 = null
        }
      }
      return { exists: true, isFile: true, bytes, sha256 }
    } catch {
      return { exists: false }
    }
  }
}

/** 探针结果是否证明「目标文件已符合」（sha256 优先；无 sha 时要求 bytes 或至少文件存在）。 */
function evidenceMatchesOf(probeResult, pointer) {
  if (!isObject(probeResult) || probeResult.exists !== true) return { matched: false, reason: 'evidence-missing', probe: probeResult ?? null }
  if (pointer.sha256 !== null && pointer.sha256 !== '') {
    const matched = probeResult.sha256 === pointer.sha256
    return { matched, reason: matched ? 'sha256-matched' : 'sha256-mismatch', probe: probeResult }
  }
  if (Number.isInteger(pointer.bytes) && pointer.bytes !== null) {
    const matched = probeResult.bytes === pointer.bytes
    return { matched, reason: matched ? 'bytes-matched' : 'bytes-mismatch', probe: probeResult }
  }
  return { matched: probeResult.isFile !== false, reason: 'path-exists', probe: probeResult }
}

/** ticket 的 evidence 数组逐项校验（[{path,sha256,bytes}]）。 */
function ticketEvidenceVerdictOf(ticket, fileProbe) {
  const rows = Array.isArray(ticket?.evidence) ? ticket.evidence.filter(isObject) : []
  if (rows.length === 0) return { verified: false, reason: 'no-evidence', entries: [] }
  const entries = []
  for (const row of rows) {
    const path = textOf(row.path)
    if (path === '') return { verified: false, reason: 'evidence-invalid', entries }
    const pointer = {
      raw: path,
      path,
      sha256: nonEmptyStringOf(row.sha256) === '' ? null : textOf(row.sha256).toLowerCase(),
      bytes: Number.isInteger(row.bytes) ? row.bytes : null,
      line: null,
    }
    const probe = typeof fileProbe === 'function' ? fileProbe(path) : { exists: false }
    const matched = evidenceMatchesOf(probe, pointer)
    entries.push({ path, expectedSha256: pointer.sha256, probe, matched: matched.matched, reason: matched.reason })
    if (matched.matched !== true) return { verified: false, reason: matched.reason, entries }
  }
  return { verified: true, reason: 'all-evidence-verified', entries }
}

// ---------------------------------------------------------------------------
// T2-②：候选收集 + 逐项重判（纯函数）
// ---------------------------------------------------------------------------

/**
 * 收集重判候选（四类：needsUser/待你裁定项、非终态工单、非终态链、未归档 scope）。
 * @param {object} state
 * @returns {object[]} 行 `{kind, id, where, chainId, title, ref}`
 */
export function collectRevalidationCandidates(state) {
  const rows = []
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const chains = isObject(state?.chains) ? state.chains : {}
  const followups = Array.isArray(state?.followups) ? state.followups : []
  // ① needsUser/待你裁定项：顶层 followups（pending/scheduled 且 needsUser/escalated）+ 链内 followups。
  for (const row of followups) {
    if (!isObject(row) || textOf(row.status) === 'done') continue
    if (row.needsUser !== true && textOf(row.disposition) !== 'escalated') continue
    rows.push({
      kind: 'needs-user',
      id: nonEmptyStringOf(row.id),
      where: 'followups',
      chainId: nonEmptyStringOf(row.chainId),
      title: textOf(row.content).slice(0, 160),
      ref: row,
    })
  }
  for (const chain of Object.values(chains)) {
    if (!isObject(chain)) continue
    for (const row of Array.isArray(chain.followups) ? chain.followups : []) {
      if (!isObject(row) || textOf(row.status) === 'done') continue
      if (row.needsUser !== true && textOf(row.disposition) !== 'escalated') continue
      rows.push({
        kind: 'needs-user',
        id: nonEmptyStringOf(row.id),
        where: 'chain-followups',
        chainId: nonEmptyStringOf(chain.id),
        title: textOf(row.content).slice(0, 160),
        ref: row,
      })
    }
  }
  // ② 非终态工单（排除 review-pending —— 待总管审阅属正常进行，不是待裁项）。
  for (const ticket of Object.values(tickets)) {
    if (!isObject(ticket)) continue
    const status = fromTicketStatus(ticket.status)
    if (isTerminalStatus(status)) continue
    rows.push({ kind: 'ticket', id: nonEmptyStringOf(ticket.id), where: 'tickets', chainId: nonEmptyStringOf(ticket.chainId), title: textOf(ticket.title).slice(0, 160), ref: ticket })
  }
  // ③ 非终态链。
  for (const chain of Object.values(chains)) {
    if (!isObject(chain)) continue
    const status = fromChainStatus(chain)
    if (isTerminalStatus(status)) continue
    rows.push({ kind: 'chain', id: nonEmptyStringOf(chain.id), where: 'chains', chainId: nonEmptyStringOf(chain.id), title: textOf(chain.title).slice(0, 160), ref: chain })
  }
  // ④ 未归档 scope。
  for (const scope of Array.isArray(state?.scopes) ? state.scopes : []) {
    if (!isObject(scope) || scope.archived === true) continue
    rows.push({ kind: 'scope', id: nonEmptyStringOf(scope.id), where: 'scopes', title: textOf(scope.title).slice(0, 160), ref: scope })
  }
  return rows.filter((row) => row.id !== '')
}

/** 终态判定（票/链共用）。 */
function isTerminalRef(kind, ref) {
  if (kind === 'ticket') return isTerminalStatus(fromTicketStatus(ref?.status))
  if (kind === 'chain') return isTerminalStatus(fromChainStatus(ref))
  return false
}

/** 源票/链是否终态。 */
function sourceTerminalEvidenceOf(ref, state) {
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const chains = isObject(state?.chains) ? state.chains : {}
  const source = isObject(ref?.source) ? ref.source : {}
  const ticketId = nonEmptyStringOf(source.ticketId) || nonEmptyStringOf(ref?.sourceTicketId)
  if (ticketId !== '') {
    const ticket = tickets[ticketId]
    if (isObject(ticket) && isTerminalStatus(fromTicketStatus(ticket.status))) {
      return { resolved: true, reason: 'source-terminal', pointer: `ticket:${ticketId}:${fromTicketStatus(ticket.status)}` }
    }
    if (isObject(ticket)) return { resolved: false, reason: 'source-active', pointer: `ticket:${ticketId}` }
  }
  const chainId = nonEmptyStringOf(source.chainId) || nonEmptyStringOf(ref?.chainId) || nonEmptyStringOf(ref?.sourceChainId)
  if (chainId !== '') {
    const chain = chains[chainId]
    if (isObject(chain) && isTerminalStatus(fromChainStatus(chain))) {
      return { resolved: true, reason: 'source-terminal', pointer: `chain:${chainId}:${fromChainStatus(chain)}` }
    }
    if (isObject(chain)) return { resolved: false, reason: 'source-active', pointer: `chain:${chainId}` }
  }
  return { resolved: false, reason: 'no-source', pointer: null }
}

/**
 * 早期版本 R4：**legacy interrupted 票**判定（纯函数、永不抛）。
 * 账本原值 `status==='interrupted'`，或六态归一化后 `needs_you(reason=interrupted)`。
 * 用于 supersededBy 自动收口的证据标注（审计可区分「历史 interrupted 被取代」与普通票收口）。
 * @param {object} ticket
 * @returns {boolean}
 */
export function isLegacyInterruptedTicketOf(ticket) {
  if (!isObject(ticket)) return false
  const raw = textOf(ticket.status)
  if (raw === 'interrupted') return true
  if (textOf(ticket.legacyStatus) === 'interrupted') return true
  const reason = textOf(ticket.needsYouReason)
  if (fromTicketStatus(raw) !== 'needs_you') return false
  return reason === 'interrupted'
}

/**
 * 早期版本 A5/7 D4：followup 是否属于「待你裁定」保护行。
 *
 * 口径（与 `needs-attention.js` / 看板单列「待你裁定」同源）：`disposition==='escalated'` 或 `needsUser===true`
 * ⇒ 保护行（escalated 在 `chain-followups.js#updateFollowup` 语义里本来就会置 `needsUser:true`，双字段兜底兼容
 * 旧账本只写一个字段的形态）。保护行**不得**被面板自动收口（内容/待裁状态不丢）。
 *
 * @param {object} ref followup 行
 * @returns {{protected:true, reason:string, escalated:boolean, needsUser:boolean}|null}
 */
export function protectedFollowupOf(ref) {
  if (!isObject(ref)) return null
  if (textOf(ref.disposition) === 'escalated') {
    return { protected: true, reason: ESCALATED_NEEDS_USER_HOLD_REASON, escalated: true, needsUser: ref.needsUser === true }
  }
  if (ref.needsUser === true) {
    return { protected: true, reason: ESCALATED_NEEDS_USER_HOLD_REASON, escalated: false, needsUser: true }
  }
  return null
}

/**
 * 逐项重判（纯函数；T3 红线：**有确定性证据才关**）。
 *
 * @param {object} row collectRevalidationCandidates 的行
 * @param {{state:object, now?:Date|string|Function, fileProbe?:Function}} ctx
 * @returns {{key:string, kind:string, id:string, verdict:string, reason:string, evidence:object|null, close:object|null}}
 */
export function evaluateRevalidationRow(row, ctx = {}) {
  const state = isObject(ctx.state) ? ctx.state : {}
  const ref = isObject(row?.ref) ? row.ref : {}
  const fileProbe = typeof ctx.fileProbe === 'function' ? ctx.fileProbe : undefined
  const base = { key: `${row?.kind ?? '?'}:${row?.id ?? '?'}`, kind: row?.kind ?? 'unknown', id: row?.id ?? '', title: row?.title ?? '', where: row?.where ?? '', chainId: row?.chainId ?? '' }
  const verdict = (value, reason, evidence = null, close = null) => ({ ...base, verdict: value, reason, evidence, close })

  // 早期版本 A5/7 D4：待你裁定 followup（triage=escalated/needsUser）保护判定。
  // 保护行在**任何确定性证据路径**（supersededBy / file-evidence / source-terminal）下都**不得 auto-close**；
  // 但「无确定性证据」路径原样保留（⇒ needs-review + panelNeedsReview，T3 红线不变）。
  const protection = row.kind === 'needs-user' ? protectedFollowupOf(ref) : null
  /** 受保护行：不关、只保留（keep + hold reason）；evidence 只读附带「本可 auto-close 的原因」供审计。 */
  const protectedHold = (wouldAutoCloseReason, evidence) => verdict('keep', ESCALATED_NEEDS_USER_HOLD_REASON, {
    kind: 'followup-protected',
    escalated: protection?.escalated === true,
    needsUser: protection?.needsUser === true,
    wouldAutoCloseReason,
    evidence,
  })

  // ---- 0) supersededBy（确定性：来源已声明被取代 ⇒ 自动收口）----
  const supersededBy = nonEmptyStringOf(ref.supersededBy) || nonEmptyStringOf(ref.supersededByTicket) || nonEmptyStringOf(ref.supersededByChain)
  if (supersededBy !== '') {
    if (row.kind === 'needs-user') {
      if (protection !== null) return protectedHold('superseded', { kind: 'supersededBy', value: supersededBy })
      return verdict('auto-close', 'superseded', { kind: 'supersededBy', value: supersededBy }, { action: 'followup-done' })
    }
    if (row.kind === 'ticket') {
      // 早期版本 R4 [Q2-④]：legacy interrupted（旧账本中断态）带 supersededBy ⇒ 数据级归 paused
      // （R2：stop=paused 可恢复；走 tickets.transition 正常写路径；不弹 needs_you——active-tasks 同口径排除）。
      const legacyInterrupted = isLegacyInterruptedTicketOf(ref)
      return verdict('auto-close', 'superseded', { kind: 'supersededBy', value: supersededBy, legacyInterrupted }, { action: 'ticket-stop' })
    }
    if (row.kind === 'chain') {
      return verdict('auto-close', 'superseded', { kind: 'supersededBy', value: supersededBy }, { action: 'chain-stop' })
    }
  }

  // ---- 1) 未归档 scope：**生产派生视图**判收口（attempt2 阻断项修复）----
  // 口径：state.scopes 状态由 `deriveScopeView` 派生（历史 早期版本 dual-read：`schemaVersion>=2` 读
  // `items[].state`；早期版本起 v1 读侧已 fail-closed ⇒ 生产恒 v2）；本处 ⛔ 不另读/不双写，判据=派生 `closureReady`
  // （scopes.js 唯一状态算法：票 done+evidence / 链 done / 源文档 done 三源）。
  if (row.kind === 'scope') {
    if (ref.archived === true) return verdict('keep', 'already-archived')
    const view = scopeViewOfRow(row, ctx)
    if (view === null) return verdict('needs-review', 'scope-view-unavailable')
    const items = Array.isArray(view.items) ? view.items : []
    const total = Number.isFinite(view.counts?.total) ? view.counts.total : items.length
    const done = Number.isFinite(view.counts?.done) ? view.counts.done : items.filter((item) => item.state === 'done').length
    const evidence = { kind: 'scope-derived', progress: view.progress ?? { total, done, text: `${done}/${total}` }, counts: view.counts ?? null }
    if (view.closureReady === true) {
      return verdict('auto-close', 'scope-closure-ready', evidence, { action: 'scope-archive' })
    }
    if (total === 0) return verdict('needs-review', 'scope-items-unavailable', evidence)
    // 派生不可判定：绑定权威缺失（ticket/chain missing）或源文档不可读 ⇒ needsReview；⛔ 不猜 done。
    const indeterminate = items.filter((item) => scopeItemIndeterminateOf(item))
    if (indeterminate.length > 0) {
      return verdict('needs-review', 'scope-items-indeterminate', {
        ...evidence,
        indeterminate: indeterminate.slice(0, 10).map((item) => ({ key: item.key, state: item.state, reason: item.reason })),
      })
    }
    // 明确未解决（全 pending/ready/blocked(deps/暂停等) 或有部分 done 未全 done）⇒ 保留。
    return verdict('keep', done > 0 ? 'scope-items-open' : 'scope-items-pending', evidence)
  }

  // ---- 2) needsUser/待你裁定项（followup）----
  // 早期版本 A5/7 D4：受保护行（escalated/needsUser）三条 auto-close 路径全部改为
  // keep（内容/待裁状态保留，⛔ 不调 applyFollowupClose）；其余分类口径（证据不符⇒keep、来源活跃⇒keep、
  // 无确定性证据⇒needs-review + panelNeedsReview）**原样不变**（保护只阻断 autoClose，不改 needsReview 语义）。
  if (row.kind === 'needs-user') {
    const pointer = parseEvidencePointer(ref.evidence) ?? parseEvidencePointer(ref.note) ?? parseEvidencePointer(ref.pointer)
    if (pointer !== null && fileProbe !== undefined) {
      const probe = fileProbe(pointer.path)
      const matched = evidenceMatchesOf(probe, pointer)
      if (matched.matched === true) {
        // 证据 sha/bytes **真校验通过**也保留（待裁项不是「已修未关」，关闭只能由用户/lead 显式裁定）。
        if (protection !== null) {
          return protectedHold('file-evidence', { kind: 'file-evidence', path: pointer.path, expected: { sha256: pointer.sha256, bytes: pointer.bytes }, probe: matched.probe, match: matched.reason })
        }
        return verdict('auto-close', 'file-evidence', { kind: 'file-evidence', path: pointer.path, expected: { sha256: pointer.sha256, bytes: pointer.bytes }, probe: matched.probe, match: matched.reason }, { action: 'followup-done' })
      }
      // 证据不符 ⇒ 明确「未解决」⇒ 保留（不是不可判定）。
      return verdict('keep', matched.reason === 'evidence-missing' ? 'evidence-missing' : matched.reason, { kind: 'file-evidence', path: pointer.path, expected: { sha256: pointer.sha256, bytes: pointer.bytes }, probe: matched.probe })
    }
    const source = sourceTerminalEvidenceOf(ref, state)
    if (source.resolved === true) {
      if (protection !== null) return protectedHold('source-terminal', { kind: 'source', pointer: source.pointer })
      return verdict('auto-close', 'source-terminal', { kind: 'source', pointer: source.pointer }, { action: 'followup-done' })
    }
    if (source.reason === 'source-active') return verdict('keep', 'source-active', { kind: 'source', pointer: source.pointer })
    // T3 红线：needsUser 无证据 ⇒ **保留**（不可判定 ⇒ 标 needsReview；⛔ 不当作默认同意）。
    return verdict('needs-review', 'no-deterministic-evidence')
  }

  // ---- 3) 非终态工单 ----
  if (row.kind === 'ticket') {
    const status = fromTicketStatus(ref.status)
    if (isTerminalRef('ticket', ref)) return verdict('keep', 'already-terminal')
    // review-pending 属正常进行（待总管审阅），不重判/不关闭。
    if (isReviewPending(ref)) return verdict('keep', 'review-pending')
    const evidence = ticketEvidenceVerdictOf(ref, fileProbe)
    if (evidence.verified === true && ['needs_you', 'paused'].includes(status)) {
      return verdict('auto-close', 'file-evidence', { kind: 'ticket-evidence', entries: evidence.entries.slice(0, 10) }, { action: 'ticket-done' })
    }
    if (evidence.verified !== true && Array.isArray(ref.evidence) && ref.evidence.length > 0 && status === 'needs_you') {
      // 有证据但校验不符 ⇒ 未解决 ⇒ 保留。
      return verdict('keep', evidence.reason, { kind: 'ticket-evidence', entries: evidence.entries.slice(0, 10) })
    }
    if (status === 'running' || status === 'queued') return verdict('keep', 'still-active')
    if (status === 'needs_you') {
      const source = sourceTerminalEvidenceOf(ref, state)
      if (source.resolved === true) return verdict('auto-close', 'source-terminal', { kind: 'source', pointer: source.pointer }, { action: 'ticket-done' })
      return verdict('needs-review', 'no-deterministic-evidence')
    }
    return verdict('keep', 'waiting')
  }

  // ---- 4) 非终态链 ----
  if (row.kind === 'chain') {
    if (isTerminalRef('chain', ref)) return verdict('keep', 'already-terminal')
    if (isObject(ref.cleanup) && textOf(ref.cleanup.at) !== '') {
      // 已有 cleanup 记录但仍非终态 ⇒ 判定为「实际已结束」的确定性证据（cleanup 只在链终态编排写）。
      return verdict('auto-close', 'source-terminal', { kind: 'chain-cleanup', at: textOf(ref.cleanup.at) }, { action: 'chain-stop' })
    }
    const source = sourceTerminalEvidenceOf(ref, state)
    if (source.resolved === true) return verdict('auto-close', 'source-terminal', { kind: 'source', pointer: source.pointer }, { action: 'chain-stop' })
    if (source.reason === 'source-active') return verdict('keep', 'source-active', { kind: 'source', pointer: source.pointer })
    return verdict('keep', 'still-active')
  }

  return verdict('needs-review', 'unknown-kind')
}

/**
 * 执行逐项重判计划（纯函数；不写盘）。
 * @param {{state:object, now?:Date|string|Function, fileProbe?:Function, scopeSources?:object}} input
 *   `scopeSources`: scopeId → `readScopeSourceParsed` 结果（生产由 `readScopeSourcesOf` 预读注入；
 * 缺省 ⇒ source-backed scope 派生为 source-unavailable/不可判定，⛔ 不猜 done）。
 */
export function planRevalidation(input = {}) {
  const state = isObject(input.state) ? input.state : {}
  const candidates = collectRevalidationCandidates(state)
  const scopeSources = isObject(input.scopeSources) ? input.scopeSources : {}
  const derivedScopes = deriveScopeViewsOf(state, { sources: scopeSources, now: input.now })
  const ctx = {
    state,
    now: nowOf(input.now),
    fileProbe: input.fileProbe,
    scopeViews: derivedScopes.views,
    scopeErrors: derivedScopes.errors,
    scopeSources,
  }
  const rows = candidates.map((row) => evaluateRevalidationRow(row, ctx))
  const autoClose = rows.filter((row) => row.verdict === 'auto-close')
  const keep = rows.filter((row) => row.verdict === 'keep')
  const needsReview = rows.filter((row) => row.verdict === 'needs-review')
  return {
    ok: true,
    rows,
    autoClose,
    keep,
    needsReview,
    counts: { revalidated: rows.length, autoClosed: autoClose.length, kept: keep.length, needsReview: needsReview.length },
    scopeErrors: derivedScopes.errors,
    scopeViewCount: Object.keys(derivedScopes.views).length,
  }
}

// ---------------------------------------------------------------------------
// T2-②：应用重判结果（在 withState 事务内；只关确定性证据行）
// ---------------------------------------------------------------------------

/** 在 state 里原位找候选对象（用于事务内复核/写入）。 */
function locateLiveRef(state, row) {
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const chains = isObject(state?.chains) ? state.chains : {}
  if (row.kind === 'needs-user') {
    if (row.where === 'chain-followups') {
      const chain = chains[row.chainId]
      const list = Array.isArray(chain?.followups) ? chain.followups : []
      return list.find((item) => isObject(item) && nonEmptyStringOf(item.id) === row.id)
    }
    const list = Array.isArray(state?.followups) ? state.followups : []
    return list.find((item) => isObject(item) && nonEmptyStringOf(item.id) === row.id)
  }
  if (row.kind === 'ticket') return tickets[row.id] ?? (Object.values(tickets).find((item) => isObject(item) && nonEmptyStringOf(item.id) === row.id))
  if (row.kind === 'chain') return chains[row.id] ?? (Object.values(chains).find((item) => isObject(item) && nonEmptyStringOf(item.id) === row.id))
  if (row.kind === 'scope') {
    const list = Array.isArray(state?.scopes) ? state.scopes : []
    return list.find((item) => isObject(item) && nonEmptyStringOf(item.id) === row.id)
  }
  return undefined
}

/** 应用 followup 自动收口（P70 型：已修未关 ⇒ done + 证据指针）。
 * 早期版本 A5/7 D4：待你裁定行（escalated/needsUser）已在 evaluateRevalidationRow 受保护分支 keep（不 auto-close），
 * 不会进入本函数；本函数保留给「未带待裁标记的直调 ref」防御性路径（终态语义：disposition 归一 done + 清 needsUser）。 */
function applyFollowupClose(row, at) {
  const ref = row.ref
  ref.status = 'done'
  ref.disposition = 'done'
  if (Object.prototype.hasOwnProperty.call(ref, 'needsUser')) delete ref.needsUser
  ref.resolvedAt = at
  ref.resolvedBy = 'panel-organize'
  ref.resolution = {
    reason: row.reason,
    evidence: row.evidence ?? null,
    source: 'panel-organize',
  }
  ref.updatedAt = at
  return { ok: true }
}

/** 应用 ticket 自动收口（status 由 close.action 决定；R2：ticket-stop ⇒ paused 可恢复）。 */
function applyTicketClose(row, at, ctx) {
  const ticket = row.ref
  const target = row.close?.action === 'ticket-stop' ? 'paused' : 'done'
  const patch = {
    endedAt: at,
    panelOrganize: { reason: row.reason, evidence: row.evidence ?? null, at, by: 'panel-organize' },
  }
  if (typeof ctx.transitionTicket === 'function') {
    const moved = ctx.transitionTicket(ctx.state, ticket, target, patch)
    if (isObject(moved) && moved.ok === false) return { ok: false, code: moved.code ?? 'ticket-transition-failed' }
    if (isObject(moved?.ticket)) Object.assign(ticket, moved.ticket)
  } else {
    ticket.status = target
    ticket.endedAt = at
    ticket.panelOrganize = patch.panelOrganize
  }
  ticket.updatedAt = at
  return { ok: true }
}

/** 应用 chain 自动收口（R2：chain-stop ⇒ paused 可恢复）。 */
function applyChainClose(row, at, ctx) {
  const chain = row.ref
  if (typeof ctx.stopChain === 'function') {
    const stopped = ctx.stopChain(ctx.state, chain.id, 'panel-organize')
    if (isObject(stopped) && stopped.ok === false) return { ok: false, code: stopped.code ?? 'chain-stop-failed' }
    // R3（T-20261205-633）：`stopChain` 会把本链原 running/needs_you 环票级联到 paused，但**不断 worker**
    // （纯内存模块边界）。这里在**事务内**按 `cascaded[].from` 拷出快照，事务提交后由调用方逐票 fire
    // 既有 `ticketStopped`（停 worker + hide 会话），与工具层 `superagent_chain_stop` 同口径；
    // ⛔ 不在事务内 fire、⛔ 不持有 live 账本行、⛔ 面板层不另写过滤/loop（唯一实现 = stop-cascade-hooks.js）。
    if (Array.isArray(ctx.stoppedTickets)) {
      ctx.stoppedTickets.push(...stoppedCascadeTicketsOf(ctx.state, isObject(stopped) ? stopped.cascaded : undefined))
    }
  } else {
    chain.status = 'paused'
    chain.pausedReason = 'panel-organize'
    chain.pauseReason = 'panel-organize'
    chain.pausedAt = at
  }
  chain.panelOrganize = { reason: row.reason, evidence: row.evidence ?? null, at, by: 'panel-organize' }
  chain.updatedAt = at
  return { ok: true }
}

/**
 * 在事务内应用重判结果：**只应用仍满足确定性证据的 auto-close 行**（事务内复核，防两读之间变化）；
 * needsReview 行写 `panelNeedsReview` 标记（保留原状态，⛔ 不改）。
 *
 * @param {object} state
 * @param {{autoClose:object[], needsReview:object[]}} plan
 * @param {{now?:Date|string|Function, fileProbe?:Function, transitionTicket?:Function, stopChain?:Function, trace?:Function}} ctx
 * @returns {{applied:object[], skipped:object[], reviewMarked:number, stoppedTickets:object[]}}
 *   `stoppedTickets` = 本事务内因 chain-stop 自动收口而**级联停**的「原 running/needs_you」票快照
 *   （事务外供调用方 fire 既有 `ticketStopped` 收口；queued/paused 从未起过 worker ⇒ 不含）。
 */
export function applyRevalidationToState(state, plan, ctx = {}) {
  const now = nowOf(ctx.now)
  const at = isoOf(now)
  const applied = []
  const skipped = []
  // R3（T-20261205-633）：事务内只**收集快照**；fire hook 必须由调用方在事务提交后做。
  const txCtx = { state, now, fileProbe: ctx.fileProbe, transitionTicket: ctx.transitionTicket, stopChain: ctx.stopChain, stoppedTickets: [] }
  for (const row of Array.isArray(plan?.autoClose) ? plan.autoClose : []) {
    if (row.kind === 'scope') continue // scope 归档走 step 5（scope-archive）
    const live = locateLiveRef(state, row)
    if (live === undefined) {
      skipped.push({ key: row.key, reason: 'candidate-missing' })
      continue
    }
    // 事务内复核（同一确定性规则；状态已变 ⇒ 不关）。
    const recheck = evaluateRevalidationRow({ ...row, ref: live }, txCtx)
    if (recheck.verdict !== 'auto-close') {
      skipped.push({ key: row.key, reason: `recheck-${recheck.verdict}:${recheck.reason}` })
      continue
    }
    const liveRow = { ...recheck, ref: live }
    const result = row.kind === 'needs-user'
      ? applyFollowupClose(liveRow, at)
      : row.kind === 'ticket'
        ? applyTicketClose(liveRow, at, txCtx)
        : row.kind === 'chain'
          ? applyChainClose(liveRow, at, txCtx)
          : { ok: false, code: 'unsupported-kind' }
    if (result.ok === true) applied.push({ kind: row.kind, id: row.id, where: row.where, reason: recheck.reason, evidence: recheck.evidence ?? null })
    else skipped.push({ key: row.key, reason: result.code ?? 'apply-failed' })
  }
  // 不可判定 ⇒ 保留 + 标 needsReview（⛔ 不改状态/不带默认同意）。
  let reviewMarked = 0
  for (const row of Array.isArray(plan?.needsReview) ? plan.needsReview : []) {
    const live = locateLiveRef(state, row)
    if (live === undefined) continue
    live.panelNeedsReview = {
      at,
      reason: row.reason,
      evidence: row.evidence ?? null,
      source: 'panel-organize',
    }
    reviewMarked += 1
  }
  void ctx.trace
  return { applied, skipped, reviewMarked, stoppedTickets: txCtx.stoppedTickets }
}

/**
 * 在事务内应用 scope 归档（step 5；attempt2 阻断项修复）。
 * 门禁=**事务内复算生产派生 `closureReady`**（`deriveScopeView`；源文档由调用方预读注入 `sources`），
 * 派生历史口径为 早期版本 dual-read（早期版本起 v1 读侧已 fail-closed ⇒ 生产恒 v2），⛔ 不另读/不双写。幂等；只写 archived 元数据（⛔ 不删项/不改票）。
 *
 * @param {object} state
 * @param {string} scopeId
 * @param {{at:string, withIds?:string[], sources?:object}} [options]
 */
export function applyScopeArchiveToState(state, scopeId, { at, withIds = [], sources = {} } = {}) {
  const scopesList = normalizeScopes(state)
  const scope = scopesList.find((item) => nonEmptyStringOf(item.id) === scopeId)
  if (scope === undefined) return { ok: false, code: 'scope/not-found' }
  if (scope.archived === true) return { ok: true, changed: false, idempotent: true }
  let view
  try {
    view = deriveScopeView(scope, buildScopeViewContextOf(state, scopesList, { sources }))
  } catch (error) {
    return { ok: false, code: 'scope/view-failed', message: error instanceof Error ? error.message : String(error) }
  }
  if (view.closureReady !== true) {
    return { ok: false, code: 'scope/not-closed', closureReady: false, progress: view.progress ?? null }
  }
  const live = Array.isArray(state?.scopes)
    ? state.scopes.find((item) => isObject(item) && nonEmptyStringOf(item.id) === scopeId)
    : undefined
  if (live === undefined) return { ok: false, code: 'scope/not-found' }
  live.archived = true
  live.archivedAt = at
  live.archivedBy = 'panel-organize'
  live.archivedNote = `面板统一整理：派生 closureReady=true（progress ${view.progress?.text ?? '?'}）`
  live.updatedAt = at
  return { ok: true, changed: true, progress: view.progress ?? null, withIds: Array.isArray(withIds) ? withIds.length : 0 }
}

// ---------------------------------------------------------------------------
// T2：固定管道执行体（步骤执行全部注入；对外永不抛）
// ---------------------------------------------------------------------------

/**
 * 读取整理所需设置（缺省 ⇒ artifactRetentionDays 默认 30；非法存储值 ⇒ invalid=true，删除类步骤 fail-closed）。
 * @param {object|undefined} settings
 * @param {string[]} [ignored]
 */
function organizeRetentionOf(settings, ignored = []) {
  const resolved = resolveArtifactRetentionDays(settings, ignored)
  return {
    ok: resolved.ok === true,
    invalid: resolved.invalid === true,
    days: resolved.ok === true ? resolved.days : ARTIFACT_RETENTION_DEFAULT_DAYS,
    ...(resolved.ok === true ? {} : { reason: resolved.reason }),
  }
}

/**
 * 早期版本 R4：重判候选按 kind 的**三分类计数**（审计/面板「最近整理」证据采集器输出；
 * 接 T3 展示，不改变既有 counts/line 口径）。
 * @param {object[]} rows planRevalidation().rows
 */
function revalidationByKindOf(rows) {
  const out = {}
  for (const row of Array.isArray(rows) ? rows : []) {
    const kind = textOf(row?.kind) || 'unknown'
    const bucket = isObject(out[kind]) ? out[kind] : (out[kind] = { autoClose: 0, keep: 0, needsReview: 0 })
    if (row.verdict === 'auto-close') bucket.autoClose += 1
    else if (row.verdict === 'keep') bucket.keep += 1
    else bucket.needsReview += 1
  }
  return out
}

/** 管道各步结果计数摘要（数字字段；审计/面板可读）。 */
function stepCountsOf(steps) {
  const out = {}
  for (const row of Array.isArray(steps) ? steps : []) {
    const step = textOf(row?.step)
    if (step === '') continue
    const counts = {}
    for (const [key, value] of Object.entries(isObject(row) ? row : {})) {
      if (Number.isFinite(value)) counts[key] = value
    }
    out[step] = { ok: row?.ok === true, ...(row?.skipped === undefined || row?.skipped === null ? {} : { skipped: row.skipped }), ...counts }
  }
  return out
}

/** 步骤结果归一。 */
function stepResultOf(step, ok, summary, extra = {}) {
  return { step, label: PANEL_ORGANIZE_STEP_LABELS[step] ?? step, ok: ok === true, summary: summary ?? null, ...extra }
}

/**
 * 跑一次固定全量整理管道。
 *
 * @param {{workspace:string, cause?:string, ref?:string, trigger?:string, dryRun?:boolean, force?:boolean,
 *   now?:Date|string|Function, settings?:object, ignored?:string[], originSessionId?:string, deps?:object}} input
 *   deps（全部可缺省 ⇒ 该步 skipped）：
 *   `readState(workspace)`, `withState(workspace, fn)`, `appendEvent(workspace, event)`, `trace`,
 *   `runLedgerPurge({workspace,dryRun,retentionDays,trigger,milestoneKey})`（早期环 W：账本行满期**真删**；
 * 引用保护跳过上报；删前 manifest + `retention/purge` 事件）,
 *   `retireAgents({workspace,dryRun,protectedSessionIds,cause})`,
 *   `archiveScopes({workspace,scopeIds,cause,scopeSources})`,
 *   `runEventsPurge({workspace,dryRun,retentionDays,trigger,milestoneKey})`（早期环 W：events 超期行**真删**，
 *    ⛔ 不再移动归档；原子重写 + manifest 计数）,
 *   `runArtifactPurge({workspace,dryRun,retentionDays,trigger,milestoneKey})`（产物保留期真删 + W 统一面）,
 *   `purgeExcludedScopes({workspace,dryRun,retentionDays,trigger,milestoneKey})`（早期版本 V：excluded scope 项 30 天真删；
 * 删除前 manifest + 事件 `scope/item-purged`，复用同一 retentionDays），
 *   `transitionTicket(state,ticket,status,patch)`, `stopChain(state,chainId,reason)`, `fileProbe(relPath)`.
 *   `stopChain` 级联停的「原 running/needs_you」环票 ⇒ **事务提交后**逐票 fire 既有 `ticketStopped`
 *   （停 worker + hide 会话；与工具层 `superagent_chain_stop` 同口径，唯一入口 = stop-cascade-hooks.js）。
 * @returns {Promise<object>}
 */
export async function runPanelOrganize(input = {}) {
  const workspace = textOf(input.workspace)
  const dryRun = input.dryRun !== false
  const force = input.force === true
  const trigger = textOf(input.trigger) || 'manual'
  const cause = textOf(input.cause) || (trigger === 'manual' ? 'manual' : trigger)
  const ref = textOf(input.ref)
  const now = nowOf(input.now)
  const at = isoOf(now)
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const runId = `organize-${now.toISOString().replace(/[:.]/g, '').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`
  const key = milestoneKeyOf({ cause, ref })
  const retention = organizeRetentionOf(input.settings, input.ignored)
  const result = {
    ok: true,
    dryRun,
    runId,
    workspace,
    trigger,
    cause,
    ref: ref === '' ? null : ref,
    milestoneKey: key === '' ? null : key,
    retention: { days: retention.days, invalid: retention.invalid, ...(retention.reason === undefined ? {} : { reason: retention.reason }) },
    counts: { revalidated: 0, autoClosed: 0, kept: 0, needsReview: 0 },
    revalidation: { autoClose: [], keep: [], needsReview: [] },
    // 早期版本 R4 [B 扩展]：按 kind 三分类计数 + 管道步骤计数摘要（audit/面板「最近整理」证据采集器）。
    revalidationByKind: {},
    stepCounts: {},
    steps: [],
    applied: [],
    skipped: null,
    audit: false,
    detailPath: null,
    stateApplied: false,
    line: null,
    notes: [],
  }
  try {
    if (workspace === '') return { ...result, ok: false, code: 'organize/no-workspace' }
    const triggerVerdict = assertOrganizeTrigger(trigger)
    if (triggerVerdict.ok !== true) return { ...result, ok: false, code: triggerVerdict.code, message: triggerVerdict.message }
    const readStateFn = typeof deps.readState === 'function' ? deps.readState : undefined
    const withStateFn = typeof deps.withState === 'function' ? deps.withState : undefined
    if (readStateFn === undefined) return { ...result, ok: false, code: 'organize/no-read-state', message: '整理管道需要 readState 依赖' }
    // T1：同一里程碑幂等一次（dryRun 不落 marker；force 供测试/人工重跑）。
    if (trigger !== 'manual' && force !== true) {
      try {
        const state = await readStateFn(workspace)
        const marker = isObject(state?.[PANEL_ORGANIZE_STATE_KEY]) ? state[PANEL_ORGANIZE_STATE_KEY] : {}
        const dedupeKeys = isObject(marker.dedupeKeys) ? marker.dedupeKeys : {}
        if (key !== '' && textOf(dedupeKeys[key]) !== '') {
          const lastLine = isObject(marker.lastRun) && textOf(marker.lastRun.line) !== '' ? marker.lastRun.line : buildOrganizeLine(result.counts, null)
          return { ...result, skipped: 'milestone-dedup', line: lastLine, notes: ['幂等：同一里程碑已整理过（跳过；不重复跑管道）'] }
        }
      } catch (error) {
        // 早期版本 / v1 兼容退役 R2：schema 闸错误 ⛔ 不得吞掉继续跑管道（v1 账本 fail-closed）。
        if (isSchemaGateErrorOf(error)) throw error
        /* 读不到 state ⇒ 继续（fail-soft；幂等由后续 marker 兜底） */
      }
    }
    const state = await readStateFn(workspace)
    const fileProbe = typeof deps.fileProbe === 'function' ? deps.fileProbe : undefined
    // attempt2 阻断项修复：source-backed scope 的 done 事实来自**源文档**（只读预读；fail-soft）⇒
    // 派生 closureReady 才能在生产口径下正确（历史 dual-read 见 早期版本 B3；早期版本起 v1 读侧 fail-closed；
    // 本处 ⛔ 不另读 item 状态）。
    const scopeSources = await readScopeSourcesOf(workspace, state)
    const revalidation = planRevalidation({ state, now, fileProbe, scopeSources })
    result.counts = { ...revalidation.counts }
    result.revalidation = {
      autoClose: revalidation.autoClose.map((row) => ({ key: row.key, kind: row.kind, id: row.id, where: row.where, reason: row.reason, evidence: row.evidence ?? null })),
      keep: revalidation.keep.map((row) => ({ key: row.key, kind: row.kind, id: row.id, reason: row.reason })),
      needsReview: revalidation.needsReview.map((row) => ({ key: row.key, kind: row.kind, id: row.id, reason: row.reason })),
    }
    result.revalidationByKind = revalidationByKindOf(revalidation.rows)
    const pushStep = (step, outcome, extra = {}) => {
      const row = stepResultOf(step, outcome?.ok !== false, outcome?.summary ?? null, extra)
      result.steps.push(row)
      return row
    }
    // ---- ① 账本行真删（早期环 W [Q15]：原 ① ledger 归档=只移不删 60 天口径被取代 ⇒ 满 retentionDays 直接真删；
    // 删前 manifest（`.superagent/归档/<date>/purge-manifest-ledger-*.json`）+ 事件 `retention/purge`；
    // 引用保护（未归档 scope/活跃票链/保留 followups/escalations/暂停态）⇒ 跳过上报；⛔ 不新建 timer/settings 键。----
    try {
      if (retention.ok !== true) {
        pushStep('ledger-purge', { ok: true, skipped: 'invalid-retention-days' }, { skipped: 'invalid-retention-days', reason: retention.reason ?? null })
      } else if (typeof deps.runLedgerPurge === 'function') {
        const outcome = await deps.runLedgerPurge({
          workspace,
          dryRun,
          retentionDays: retention.days,
          trigger: trigger === 'manual' ? 'manual' : trigger,
          milestoneKey: key,
        })
        pushStep('ledger-purge', outcome, {
          counts: isObject(outcome?.counts) ? outcome.counts : null,
          skippedReferenced: isObject(outcome?.skippedReferenced) ? outcome.skippedReferenced : null,
          manifestPath: outcome?.manifestPath ?? null,
          retentionDays: retention.days,
        })
      } else pushStep('ledger-purge', { ok: true, skipped: 'unwired' }, { skipped: 'unwired' })
    } catch (error) {
      pushStep('ledger-purge', { ok: false, summary: String(error) }, { error: String(error) })
    }
    // ---- ② 逐项重判（apply 时在事务内复核后自动收口；dryRun 只出清单）----
    try {
      if (dryRun === true) {
        pushStep('revalidate', { ok: true, summary: `重判 ${revalidation.counts.revalidated} · 自动收口 ${revalidation.counts.autoClosed} · 保留 ${revalidation.counts.kept} · 标 needsReview ${revalidation.counts.needsReview}` }, { counts: revalidation.counts })
      } else if (withStateFn === undefined) {
        pushStep('revalidate', { ok: false, summary: '缺少 withState，未应用' }, { code: 'organize/no-with-state' })
      } else {
        const applied = await withStateFn(workspace, (liveState) => applyRevalidationToState(liveState, revalidation, {
          now,
          fileProbe,
          transitionTicket: typeof deps.transitionTicket === 'function' ? deps.transitionTicket : undefined,
          stopChain: typeof deps.stopChain === 'function' ? deps.stopChain : undefined,
          trace,
        }))
        result.applied = Array.isArray(applied?.applied) ? applied.applied : []
        // R3（T-20261205-633）：事务**已提交**（withState 已返回）⇒ 对 chain-stop 级联停的
        // 「原 running/needs_you」环票逐票 fire 既有 `ticketStopped`（停 worker + hide 会话 + 环收口），
        // 与工具层 `superagent_chain_stop` 同口径（唯一入口 = stop-cascade-hooks.js）。
        // ⛔ 不在事务内 fire；hook 自身永不抛（fireHook 契约），失败不影响整理结果。
        if (Array.isArray(applied?.stoppedTickets) && applied.stoppedTickets.length > 0) {
          await fireTicketStoppedHooks({
            workspace,
            stoppedTickets: applied.stoppedTickets,
            originSessionId: typeof input.originSessionId === 'string' ? input.originSessionId : '',
          })
        }
        pushStep('revalidate', { ok: true, summary: `自动收口 ${result.applied.length}（复核跳过 ${applied?.skipped?.length ?? 0}；标 needsReview ${applied?.reviewMarked ?? 0}）` }, {
          applied: result.applied,
          skipped: Array.isArray(applied?.skipped) ? applied.skipped.slice(0, 50) : [],
          reviewMarked: applied?.reviewMarked ?? 0,
        })
      }
    } catch (error) {
      pushStep('revalidate', { ok: false, summary: String(error) }, { error: String(error) })
    }
    // ---- ③ agent 退役（Q1 最小保护：运行中链 chain.managers[] 全部排除）----
    try {
      const liveState = await readStateFn(workspace)
      const protectedIds = [...protectedChainManagerSessionIdsOf(liveState)]
      if (typeof deps.retireAgents === 'function') {
        const outcome = await deps.retireAgents({ workspace, dryRun, protectedSessionIds: protectedIds, cause })
        pushStep('agent-retire', outcome, {
          protectedSessionIds: protectedIds.slice(0, 100),
          protectedCount: protectedIds.length,
          archived: Number.isFinite(outcome?.archived) ? outcome.archived : 0,
        })
      } else pushStep('agent-retire', { ok: true, skipped: 'unwired' }, { skipped: 'unwired', protectedCount: protectedIds.length })
    } catch (error) {
      pushStep('agent-retire', { ok: false, summary: String(error) }, { error: String(error) })
    }
    // ---- ⑤ scope 归档（派生 closureReady 且未归档；attempt2：事务内复算派生门禁；派生 dual-read，⛔ 不另读 item 状态）----
    try {
      const scopeIds = revalidation.autoClose.filter((row) => row.kind === 'scope').map((row) => row.id)
      if (scopeIds.length === 0) {
        pushStep('scope-archive', { ok: true, summary: '无待归档 scope' }, { scopeIds: [] })
      } else if (dryRun === true) {
        pushStep('scope-archive', { ok: true, summary: `待归档 ${scopeIds.length}` }, { scopeIds })
      } else if (typeof deps.archiveScopes === 'function') {
        // scopeSources 由调用方（index.js runOrganizeScopeArchive）复用，避免二次读源文档。
        const outcome = await deps.archiveScopes({ workspace, scopeIds, cause, scopeSources })
        pushStep('scope-archive', outcome, { scopeIds, archived: Number.isFinite(outcome?.archived) ? outcome.archived : null })
      } else if (withStateFn !== undefined) {
        const archivedIds = await withStateFn(workspace, (liveState) => {
          const done = []
          for (const id of scopeIds) {
            const row = applyScopeArchiveToState(liveState, id, { at, withIds: scopeIds, sources: scopeSources })
            if (row.ok === true && row.changed === true) done.push(id)
          }
          return done
        })
        pushStep('scope-archive', { ok: true, summary: `已归档 ${Array.isArray(archivedIds) ? archivedIds.length : 0}` }, { scopeIds, archived: Array.isArray(archivedIds) ? archivedIds.length : 0 })
      } else {
        pushStep('scope-archive', { ok: false, summary: '缺少 withState/archiveScopes' }, { scopeIds })
      }
    } catch (error) {
      pushStep('scope-archive', { ok: false, summary: String(error) }, { error: String(error) })
    }
    // ---- ⑥ events 行真删（早期环 W [Q15]：原 ⑥ events 归档=移动归档被取代 ⇒ 满 retentionDays 的 `at` 行
    // 直接原子重写真删 + manifest 计数；⛔ 不再写归档文件；并发变化保护；⛔ 新 timer/settings 键。----
    try {
      if (retention.ok !== true) {
        pushStep('events-purge', { ok: true, skipped: 'invalid-retention-days' }, { skipped: 'invalid-retention-days', reason: retention.reason ?? null })
      } else if (typeof deps.runEventsPurge === 'function') {
        const outcome = await deps.runEventsPurge({
          workspace,
          dryRun,
          retentionDays: retention.days,
          trigger: trigger === 'manual' ? 'manual' : trigger,
          milestoneKey: key,
        })
        pushStep('events-purge', outcome, {
          counts: isObject(outcome?.counts) ? outcome.counts : null,
          manifestPath: outcome?.manifestPath ?? null,
          retentionDays: retention.days,
        })
      } else pushStep('events-purge', { ok: true, skipped: 'unwired' }, { skipped: 'unwired' })
    } catch (error) {
      pushStep('events-purge', { ok: false, summary: String(error) }, { error: String(error) })
    }
    // ---- ⑦ 产物保留期真删（C1–C4 + 早期环 W 统一保留期面；非法天数 ⇒ fail-closed 跳过删除）----
    try {
      if (retention.ok !== true) {
        pushStep('artifact-purge', { ok: true, skipped: 'invalid-retention-days' }, { skipped: 'invalid-retention-days', reason: retention.reason ?? null })
      } else if (typeof deps.runArtifactPurge === 'function') {
        const outcome = await deps.runArtifactPurge({
          workspace,
          dryRun,
          retentionDays: retention.days,
          trigger: trigger === 'manual' ? 'manual' : trigger,
          milestoneKey: key,
        })
        pushStep('artifact-purge', outcome, {
          archived: Number.isFinite(outcome?.counts?.archive) ? outcome.counts.archive : 0,
          purged: Number.isFinite(outcome?.counts?.purge) ? outcome.counts.purge : 0,
          protected: Number.isFinite(outcome?.counts?.protected) ? outcome.counts.protected : 0,
          manifestPath: outcome?.manifestPath ?? null,
          purgeManifestPath: outcome?.purgeManifestPath ?? null,
        })
      } else pushStep('artifact-purge', { ok: true, skipped: 'unwired' }, { skipped: 'unwired' })
    } catch (error) {
      pushStep('artifact-purge', { ok: false, summary: String(error) }, { error: String(error) })
    }
    // ---- ⑧ 早期环 V：excluded scope 项满 30 天**真删** ----
    // 复用同一里程碑管道 + 同一 retentionDays（settings.artifactRetentionDays 解析值；⛔ 不新建 timer/settings 键）；
    // 删除前 manifest 快照（`.superagent/归档/<date>/`）+ 事件 `scope/item-purged`；非法天数 ⇒ fail-closed 跳过删除。
    try {
      if (retention.ok !== true) {
        pushStep('scope-item-purge', { ok: true, skipped: 'invalid-retention-days' }, { skipped: 'invalid-retention-days', reason: retention.reason ?? null })
      } else if (typeof deps.purgeExcludedScopes === 'function') {
        const outcome = await deps.purgeExcludedScopes({
          workspace,
          dryRun,
          retentionDays: retention.days,
          trigger: trigger === 'manual' ? 'manual' : trigger,
          milestoneKey: key,
        })
        pushStep('scope-item-purge', outcome, {
          purged: Number.isFinite(outcome?.purged) ? outcome.purged : 0,
          candidates: Number.isFinite(outcome?.counts?.purge) ? outcome.counts.purge : 0,
          manifestPath: outcome?.manifestPath ?? null,
          retentionDays: retention.days,
        })
      } else pushStep('scope-item-purge', { ok: true, skipped: 'unwired' }, { skipped: 'unwired' })
    } catch (error) {
      pushStep('scope-item-purge', { ok: false, summary: String(error) }, { error: String(error) })
    }
    result.stepCounts = stepCountsOf(result.steps)
    result.line = buildOrganizeLine(result.counts, null)
    if (dryRun === true) {
      result.notes.push('dryRun：只出重判清单/步骤预览，零写入（里程碑管道自动 apply；人工入口=用户显式「整理面板」）')
      return result
    }
    // ---- 收尾：明细落盘 + 审计事件 + state 指针（幂等 marker/lastRun）----
    const detailPath = await writeOrganizeDetail({ workspace, runId, at, key, trigger, cause, ref, counts: result.counts, steps: result.steps, revalidation, applied: result.applied, revalidationByKind: result.revalidationByKind, stepCounts: result.stepCounts })
    result.detailPath = detailPath
    result.line = buildOrganizeLine(result.counts, detailPath)
    if (typeof deps.appendEvent === 'function') {
      try {
        await deps.appendEvent(workspace, {
          kind: PANEL_ORGANIZE_EVENT,
          runId,
          trigger,
          cause,
          ref: result.ref,
          milestoneKey: result.milestoneKey,
          counts: { ...result.counts },
          // 早期版本 R4 [B 扩展]：逐项重判证据采集器按 kind 三分类 + 七步计数（审计可复查；面板「最近整理」接数）。
          byKind: result.revalidationByKind,
          stepCounts: result.stepCounts,
          steps: result.steps.map((row) => ({ step: row.step, ok: row.ok, skipped: row.skipped ?? null })),
          // T3：审计事件列自动收口清单（id/理由/证据）便于复查。
          autoClosed: (result.applied.length > 0 ? result.applied : revalidation.autoClose.map((row) => ({ kind: row.kind, id: row.id, reason: row.reason, evidence: row.evidence ?? null })))
            .slice(0, MAX_DETAIL_AUTO_CLOSE),
          needsReview: revalidation.needsReview.slice(0, 50).map((row) => ({ kind: row.kind, id: row.id, reason: row.reason })),
          kept: revalidation.keep.length,
          detailPath,
          at,
        })
        result.audit = true
      } catch {
        result.audit = false
      }
    }
    if (withStateFn !== undefined) {
      try {
        await withStateFn(workspace, (liveState) => {
          const current = isObject(liveState[PANEL_ORGANIZE_STATE_KEY]) ? liveState[PANEL_ORGANIZE_STATE_KEY] : {}
          const dedupeKeys = { ...(isObject(current.dedupeKeys) ? current.dedupeKeys : {}) }
          if (trigger !== 'manual' && key !== '') dedupeKeys[key] = at
          const keys = Object.keys(dedupeKeys).slice(-PANEL_ORGANIZE_DEDUPE_CAP)
          const dedupe = {}
          for (const item of keys) dedupe[item] = dedupeKeys[item]
          const lastRun = {
            runId,
            at,
            trigger,
            cause,
            ref: result.ref,
            milestoneKey: result.milestoneKey,
            revalidated: result.counts.revalidated,
            autoClosed: result.counts.autoClosed,
            kept: result.counts.kept,
            needsReview: result.counts.needsReview,
            // 早期版本 R4 [B 扩展]：面板「最近整理」可下钻的按 kind 计数 + 七步计数（只增不改）。
            revalidationByKind: result.revalidationByKind,
            stepCounts: result.stepCounts,
            detailPath,
            line: result.line,
            steps: result.steps.map((row) => row.step),
          }
          const reviewRows = Array.isArray(current.needsReviewRows) ? current.needsReviewRows : []
          const mergedReview = [
            ...reviewRows,
            ...revalidation.needsReview.map((row) => ({ kind: row.kind, id: row.id, reason: row.reason, at })),
          ].slice(-PANEL_ORGANIZE_NEEDS_REVIEW_CAP)
          liveState[PANEL_ORGANIZE_STATE_KEY] = {
            schemaVersion: 1,
            dedupeKeys: dedupe,
            lastRun,
            needsReviewRows: mergedReview,
            updatedAt: at,
          }
          return true
        })
        result.stateApplied = true
      } catch (error) {
        trace(`panel organize state marker failed (fail-soft): ${String(error)}`)
      }
    }
    trace(`panel organize apply ${trigger}: revalidated=${result.counts.revalidated} autoClosed=${result.counts.autoClosed} kept=${result.counts.kept} needsReview=${result.counts.needsReview} audit=${result.audit}`)
    return result
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 降级成 organize/internal）。
    if (isSchemaGateErrorOf(error)) {
      return {
        ...result,
        ok: false,
        code: error.code,
        message: error instanceof Error ? error.message : String(error),
        ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
        ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
        schemaVersion: error.schemaVersion ?? null,
        reason: error.reason ?? null,
      }
    }
    return { ...result, ok: false, code: 'organize/internal', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 写整理明细（审计指针）：`.superagent/归档/panel-organize/<date>/run-<runId>.json`。
 * 失败 fail-soft（返回 null，不阻断管道）。
 */
async function writeOrganizeDetail(input) {
  try {
    const dir = join(input.workspace, ORGANIZE_DETAIL_DIRNAME, localDateOf(new Date(input.at)))
    const path = join(dir, `run-${input.runId}.json`)
    await mkdir(dirname(path), { recursive: true })
    const doc = {
      schemaVersion: 1,
      writer: 'dsh-superagent/panel-organize',
      runId: input.runId,
      at: input.at,
      trigger: input.trigger,
      cause: input.cause,
      ref: input.ref === '' ? null : input.ref,
      milestoneKey: input.key === '' ? null : input.key,
      counts: input.counts,
      steps: input.steps,
      revalidationByKind: isObject(input.revalidationByKind) ? input.revalidationByKind : {},
      stepCounts: isObject(input.stepCounts) ? input.stepCounts : {},
      autoClosed: (input.applied.length > 0 ? input.applied : input.revalidation.autoClose).slice(0, MAX_DETAIL_AUTO_CLOSE),
      needsReview: input.revalidation.needsReview.slice(0, MAX_DETAIL_AUTO_CLOSE),
      kept: input.revalidation.keep.slice(0, MAX_DETAIL_AUTO_CLOSE),
    }
    await writeFile(path, `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
    const rel = path.replace(/\\/g, '/')
    const index = rel.indexOf(`${SUPERAGENT_DIR}/`)
    return index >= 0 ? rel.slice(index) : rel
  } catch {
    return null
  }
}

/**
 * 面板一行（T3）：「最近整理：重判 X · 自动收口 N · 保留 M（明细指针）」
 * @param {{revalidated:number, autoClosed:number, kept:number, needsReview?:number}} counts
 * @param {string|null} detailPath
 */
export function buildOrganizeLine(counts, detailPath) {
  const safe = isObject(counts) ? counts : {}
  const revalidated = Number.isFinite(safe.revalidated) ? safe.revalidated : 0
  const autoClosed = Number.isFinite(safe.autoClosed) ? safe.autoClosed : 0
  const kept = (Number.isFinite(safe.kept) ? safe.kept : 0) + (Number.isFinite(safe.needsReview) ? safe.needsReview : 0)
  const pointer = textOf(detailPath) === '' ? 'events.jsonl#panel/organize' : textOf(detailPath)
  return `最近整理：重判 ${revalidated} · 自动收口 ${autoClosed} · 保留 ${kept}（明细指针 ${pointer}）`
}

/**
 * 面板整理只读视图（T3；缺失 ⇒ lastRun:null/line:null，不伪造 0）。
 * @param {object} state
 */
export function panelOrganizeViewOf(state) {
  const marker = isObject(state?.[PANEL_ORGANIZE_STATE_KEY]) ? state[PANEL_ORGANIZE_STATE_KEY] : {}
  const lastRun = isObject(marker.lastRun) ? marker.lastRun : null
  const reviewRows = Array.isArray(marker.needsReviewRows) ? marker.needsReviewRows : []
  if (lastRun === null) return { lastRun: null, line: null, needsReviewCount: reviewRows.length, needsReviewRows: reviewRows.slice(-10), detailPath: null }
  const counts = {
    revalidated: Number.isFinite(lastRun.revalidated) ? lastRun.revalidated : 0,
    autoClosed: Number.isFinite(lastRun.autoClosed) ? lastRun.autoClosed : 0,
    kept: Number.isFinite(lastRun.kept) ? lastRun.kept : 0,
    needsReview: Number.isFinite(lastRun.needsReview) ? lastRun.needsReview : 0,
  }
  const detailPath = textOf(lastRun.detailPath) === '' ? null : textOf(lastRun.detailPath)
  return {
    lastRun: {
      runId: textOf(lastRun.runId) || null,
      at: textOf(lastRun.at) || null,
      trigger: textOf(lastRun.trigger) || null,
      cause: textOf(lastRun.cause) || null,
      ref: textOf(lastRun.ref) || null,
      ...counts,
      detailPath,
      steps: Array.isArray(lastRun.steps) ? lastRun.steps.filter((step) => typeof step === 'string') : [],
      // 早期版本 R4 [B 扩展]：按 kind 重判计数 + 七步计数摘要（面板「最近整理」下钻；缺失 ⇒ 空对象不伪造）。
      revalidationByKind: isObject(lastRun.revalidationByKind) ? lastRun.revalidationByKind : {},
      stepCounts: isObject(lastRun.stepCounts) ? lastRun.stepCounts : {},
    },
    line: textOf(lastRun.line) !== '' ? textOf(lastRun.line) : buildOrganizeLine(counts, detailPath),
    needsReviewCount: reviewRows.length,
    needsReviewRows: reviewRows.slice(-10),
    detailPath,
  }
}
