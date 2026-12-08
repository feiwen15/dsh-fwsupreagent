// plugin/host/tools/status.js — status 族（chain_status/status/compression_status）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （8314–9094），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { FOLLOWUPS_DEPRECATED_MARK } from './ops.js'
import { TRIM_TOOL_OUTPUT_DIR, trimToolOutput } from './output.js'
import { apiOf, chainManagerSplitOf, chainSummary } from './views.js'
import { fail, intArg, plain, sessionIdOf, stringArg } from './args.js'
import { appendEvent, readState, resolveWorkspace, statePathOf } from '../storage.js'
import { SUPERAGENT_DIR } from '../workspace-root.js'
import { join } from 'node:path'
import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import { deriveTicketNeedsYouReason, fromChainStatus, fromTicketStatus, legacyViewCountsOf, normalizeState, normalizeTicket } from '../status-normalize.js'
import { activeTasksOf, collectTaskIdentity } from '../active-tasks.js'
import { needsAttentionOf } from '../needs-attention.js'
import { buildFollowupListView } from '../followup-view.js'
import { buildStatusTicketsScopeText } from '../display-terms.js'
// 展示层收口 R2（panel/ring-plan §R2-3）：`tickets.deprecated` / `tasks.note` 文案单一来源（同属 display-terms.js）。
// ⛔ 与上一行分开 import：保持既有单源锚 `import { buildStatusTicketsScopeText } from '../display-terms.js'` 逐字不变（m159-03）。
import { buildStatusTasksNoteText, buildTicketsDeprecatedText } from '../display-terms.js'
import { deliveryStatsOf } from '../delivery-stats.js'
import * as followups from '../chain-followups.js'
import { probeCompactionService } from '../compression.js'
import { COMPRESSION_DELEGATION_MAX_KEYS, COMPRESSION_DELEGATION_TTL_MS, compressionCountersSummaryOf, recentCompressionDelegationsOf } from '../compression-delegation.js'
import { milestoneSkipRowOf, milestoneSkipSummaryOf, readCompressionFallbackStatus, readMilestoneSkipOf } from '../compression-observability.js'
import { verifiedReadingsEchoOf } from '../verified-readings.js'
import { buildBreakdownFromSessionLog, buildBreakdownFromState } from '../context-breakdown.js'
import { forceQueueObservabilityOf, readM5EngineStatus } from '../m5-compaction-bridge.js'
// R0/X2：链清理期压缩失败真值判据 + 只读投影（与每轮唤醒行同一单源；⛔ 不改压缩行为）。
import { chainCleanupCompressionAnomalyOf } from '../chain-cleanup-compression.js'
import { announcementMetaOf } from '../announcement.js'
// B3（建链体验修复 / ring-plan §R3）：只读「当前身份」段（纯函数模块；⛔ 改既有字段/⛔ 写 state）。
import { identitySectionOf } from '../session-identity-card.js'
// 2026-12-04 无链总管提醒（M3）：只读 `orphanManagers` 字段（纯投影；⛔ 写 state / ⛔ 改 schemaVersion/settings/事件 kind）。
import { orphanManagersStatusView } from '../orphan-managers-pre-step.js'
import { orphanManagersOf } from '../orphan-managers.js'
// 2026-12-05 R1：DSH 宿主归档表单一来源（status 无 app 引用 ⇒ 直接用同一实现体的 ctx 入口）。
import { archivedSessionIdsOfCtx } from '../workspace-registry.js'
import { noticesViewOf } from '../notices.js'
import { layerStatusForBoard } from '../prompt-layers.js'
import { readWorkspaceSettings } from '../runtime-config.js'

async function chainStatusTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  // 早期版本 / 0.6.35 Ring1 B3：
  // `compact`（精简模式：只留 id/title/status/cursor/环进度/待办计数/指针，默认仍全量，不破坏调用方）
  // + `limit`（followups 明细上限；默认 50，全量模式生效）。
  const compact = args?.compact === true
  if (args?.compact !== undefined && typeof args.compact !== 'boolean') {
    fail('superagent/invalid-args', '`compact` must be a boolean')
  }
  const limit = intArg(args, 'limit', { min: 1, max: 200, fallback: compact ? 10 : 50 })
  const state = await readState(workspace)
  const status = apiOf(chains, ['chainStatus', 'status'])
  const raw = status(state, id)
  if (raw !== null && typeof raw === 'object' && raw.ok === false) {
    return { ok: false, code: raw.code ?? 'superagent/chain-not-found', message: raw.message ?? `chain ${id} not found` }
  }
  const chain = raw?.chain ?? raw
  // 链 followups 显示入口：明细（≤50）+ 计数摘要。
  // 直接读链对象（不依赖 chain.js 返回值形状），旧链缺字段 ⇒ 空数组/零计数。
  const chainObject = chain !== null && typeof chain === 'object' ? chain : undefined
  // A4：planner/ring 分列（compact/全量两分支共用同一只读投影；旧字段 managerSessionId 保留兼容）。
  const managerSplit = chainManagerSplitOf(chainObject, state)
  const followupRows = chainObject === undefined ? [] : followups.listFollowups(chainObject, { limit: 50 })
  const followupSummary = chainObject === undefined
    ? { total: 0, pending: 0, scheduled: 0, done: 0, byKind: {} }
    : followups.summarizeFollowups(chainObject)
  // 早期版本 B3：精简模式——只返回路由必要字段（体积显著下降；全量字段/行为不变）。
  if (compact) {
    const chainSummaryOfId = chainSummary(chainObject)
    const roundTotal = Array.isArray(chainObject?.tasks) ? chainObject.tasks.length : 0
    const roundCursor = Number.isInteger(chainObject?.cursor) ? chainObject.cursor : 0
    // 已声明环总数（建链时 `chain.tasks` 条数；lazy 建票下 `ticketIds` 只到当前环；=progress.total 同源，供 UI/调用方直接读）。
    // R2 口径：⛔ 非未来预估、⛔ 非「已开环数」。
    const plannedTotal = Number.isInteger(raw?.plannedTotal) ? raw.plannedTotal : roundTotal
    // 早期版本 / 0.6.38 环1 D：compact 增**每环明细** `{id,title,status}`（受 limit 约束；
    // 未建票的环 id/status 如实 null，⛔ 不伪造状态）。
    const ringLimit = Math.min(limit, roundTotal)
    const taskRows = Array.isArray(chainObject?.tasks) ? chainObject.tasks : []
    const ticketIds = Array.isArray(chainObject?.ticketIds) ? chainObject.ticketIds : []
    const rings = taskRows.slice(0, ringLimit).map((task, index) => {
      const rawTask = task !== null && typeof task === 'object' ? task : {}
      const ticketId = typeof ticketIds[index] === 'string' && ticketIds[index] !== ''
        ? ticketIds[index]
        : (typeof rawTask.ticketId === 'string' && rawTask.ticketId !== '' ? rawTask.ticketId : null)
      const ticketRow = ticketId !== null && state.tickets !== undefined && state.tickets[ticketId] !== undefined
        ? normalizeTicket(state.tickets[ticketId])
        : undefined
      return {
        index: index + 1,
        id: ticketId,
        title: typeof rawTask.title === 'string' ? rawTask.title : null,
        status: ticketRow === undefined ? null : fromTicketStatus(ticketRow.status),
      }
    })
    return {
      ok: true,
      workspace,
      compact: true,
      chain: {
        id: chainSummaryOfId?.id ?? id,
        title: chainSummaryOfId?.title ?? null,
        status: chainSummaryOfId?.status ?? null,
        cursor: roundCursor,
        roundProgress: {
          cursor: Math.min(roundCursor + 1, Math.max(roundTotal, 1)),
          total: roundTotal,
          remaining: Math.max(0, roundTotal - (roundCursor + 1)),
        },
        pausedReason: typeof chainObject?.pausedReason === 'string' && chainObject.pausedReason !== '' ? chainObject.pausedReason : null,
        // 归属树补全 U5：与全量分支同源（compact 自拼字段，⛔ 不依赖 chainSummary）。旧链 ⇒ 不出现该键。
        ...(typeof chainObject?.scopeId === 'string' && chainObject.scopeId !== '' ? { scopeId: chainObject.scopeId } : {}),
        // A4：plannerManagerSessionId / originSessionId / plannerManagerName / ringManagerSessionId / managerSessionId。
        ...managerSplit,
        currentTicketId: raw?.currentTicketId ?? null,
        installGate: chainSummaryOfId?.installGate ?? null,
        updatedAt: chainSummaryOfId?.updatedAt ?? null,
      },
      currentTicketId: raw?.currentTicketId ?? null,
      // 每环明细（受 limit 约束；超出部分见 ringsCount/ringsLimit/ringsTotal）。
      rings,
      // 早期版本 / 0.6.46 环1 B6：ringsCount=本次返回（显示）条数；
      // ringsTotal=已声明环总数（chain.tasks.length，⛔ 未截断）；ringsLimit=limit 参数。
      ringsCount: rings.length,
      ringsTotal: roundTotal,
      // 已声明环总数（未截断；与 progress.total 同源——`chain.ticketIds` 在 lazy 建票下只到当前环）。
      // R2 口径：⛔ 非未来预估、⛔ 非「已开环数」。
      plannedTotal,
      ringsLimit: limit,
      // 待办计数（明细不返回；需要明细时用 compact:false + limit）。
      followupsSummary: followupSummary,
      followupsCount: followupRows.length,
      followupsLimit: limit,
      // 早期版本 / F9-E E2：followups 已退役 ⇒ 只读兼容 1 批（返回体带 deprecated 标记）。
      followupsDeprecated: FOLLOWUPS_DEPRECATED_MARK,
      progress: raw?.progress ? plain(raw.progress) : null,
      pointer: `${workspace}/${SUPERAGENT_DIR}/state.json chains/${id}`,
      // 早期版本 B6：文案带计划环总数（截断时明确「共 N 环」；需要更多明细传 limit）。
      limits: { limit, rings: `明细最多 ${ringLimit} 条（共 ${roundTotal} 环；需要更多传 limit）`, followupsDetail: 'omitted（compact 模式只给计数）' },
    }
  }
  // 早期版本：链状态可见性——`chain.managerMemory.compression` 必须能从
  // `superagent_chain_status` 读到（confirmed/mode/result/fallback/reason）。只透出压缩确认状态 + 窗口
  // 条数（窗口明细仍在 I1/I3 注入与看板），旧链缺字段 ⇒ managerMemory=null，不改 state schema。
  const memoryRaw = chainObject !== undefined && chainObject.managerMemory !== null && typeof chainObject.managerMemory === 'object' ? chainObject.managerMemory : undefined
  const compressionRaw = memoryRaw !== undefined && memoryRaw.compression !== null && typeof memoryRaw.compression === 'object' ? memoryRaw.compression : undefined
  const managerMemory = memoryRaw === undefined
    ? null
    : {
      windowSize: Array.isArray(memoryRaw.window) ? memoryRaw.window.length : 0,
      compression: compressionRaw === undefined ? null : plain(compressionRaw),
    }
  // 已声明环总数（建链时 `chain.tasks` 条数；lazy 建票下 `ticketIds` 只到当前环；=progress.total 同源，⛔ 不影响既有 progress 字段）。
  // R2 口径：⛔ 非未来预估、⛔ 非「已开环数」。
  const plannedTotal = Number.isInteger(raw?.plannedTotal)
    ? raw.plannedTotal
    : (Number.isInteger(raw?.progress?.total) ? raw.progress.total : null)
  return {
    ok: true,
    workspace,
    chain: { ...chainSummary(chain), ...managerSplit, managerMemory },
    currentTicketId: raw?.currentTicketId ?? null,
    currentTicket: raw?.currentTicket ? plain(raw.currentTicket) : null,
    progress: plain(raw?.progress ?? null),
    plannedTotal,
    followups: plain(followupRows.slice(0, limit)),
    followupsSummary: followupSummary,
    // 早期版本 / F9-E E2：followups 已退役 ⇒ 只读兼容 1 批（返回体带 deprecated 标记）。
    followupsDeprecated: FOLLOWUPS_DEPRECATED_MARK,
    ...(limit === 50 ? {} : { followupsLimit: limit }),
    pointer: `${workspace}/${SUPERAGENT_DIR}/state.json chains/${id}`,
  }
}

// ---------------------------------------------------------------------------
// aggregate status
// ---------------------------------------------------------------------------

/** 早期版本 / 0.6.46 环1 B3：`superagent_status.chains.rows` 默认返回上限
 *  （防返回体随链数线性膨胀）；超限截断，配合 `rowsTotal`（未截断总数）/`rowsLimit`（上限）/`rowsCount`（实际条数）。
 * 历史 changelog 已移 `plugin/README.md`（note 只留一行当前口径 + 指针，可回捞）。 */
const STATUS_CHAINS_ROWS_LIMIT = 20

/** `superagent_status.note` 当前口径（早期版本 B3 瘦身：一行 + 历史指针；原 ~4KB 原文逐字移 README）。 */
const STATUS_NOTE = 'M6/0.6.78：执行者/总管/链驱动注入、看板、存档、待你裁定聚合等能力已接入（当前口径一行）；历史变更明细（dev34→dev73 逐字）见 plugin/README.md「superagent_status.note 历史变更」，可回捞。'

/**
 * 早期版本 R3 P2-4：`counters` 语义口径（PLUGIN_BUG_OPT P2-4：实测
 * counters.ticket=262 vs tickets.total=198 易误读）。`state.counters.ticket/chain` 是
 * **累计创建计数**（`plugin/host/storage.js:524`/`:531`：nextTicketId/nextChainId 每建一票/一链 +1，
 * 永不回退），**不等于**当前账本行数（归档/清理/迁移后行数会少于计数）。
 * 返回：`counters`（兼容保留原形状）+ `countersScope`（口径文案）+ `created:{tickets,chains}`
 * （语义化读出，避免把 created.tickets 当 tickets.total）。
 */
export const STATUS_COUNTERS_SCOPE = '累计创建计数（每建票/建链 +1，归档/清理后不回退），≠ tickets.total 当前行数'

/** @param {object} state `@returns {{counters:object, countersScope:string, created:{tickets:number, chains:number}}}` */
export function statusCountersOf(state) {
  const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
  const counters = plain(isPlainObject(state) && isPlainObject(state.counters) ? state.counters : {})
  const countOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
  return {
    counters,
    countersScope: STATUS_COUNTERS_SCOPE,
    created: { tickets: countOf(counters.ticket), chains: countOf(counters.chain) },
  }
}

/**
 * B3（建链体验修复 / ring-plan §R3）：`superagent_status.identity` = 只读「当前身份」段。
 *
 * - 判定单一来源＝`session-identity-card.js#identitySectionOf`（⛔ 第二套角色判定）；
 * - 三字段语义单一来源＝`views.js#chainManagerSplitOf`（经 `splitOf` 注入，⛔ 本文件重推）；
 * - root 会话证据（R1/T-20261205-676，**只读侧**）：**未归档 scope 的 `leadSessionId`**（去重集）⇒
 *   `rootSessionIds/rootSessionId`；`roleBasis` 取 `root-session`/`root-unrecorded`/`not-root`。
 *   ⛔ 不再读 `state.leadSession` / `state.leadSessions`（工作区级 lead 单例/attach 记录已删除）。
 *   ⚠ scope lead 在写侧已过 `validateSession` 根校验；身份卡只是只读提示，不用于任何写路径/门禁。
 * - **零写入**：不写 state、不发事件；输入/判定异常 ⇒ 兜底 `identity:null`（fail-soft，⛔ 不让 status 抛）。
 */
function identityOfStatus(state, exec) {
  try {
    const sessionId = sessionIdOf(exec)
    const doc = state !== null && typeof state === 'object' ? state : {}
    // R1（T-20261205-676）：root 身份证据 = **未归档 scope 的 leadSessionId**（⛔ 不再读 state.leadSession/leadSessions）。
    const scopes = Array.isArray(doc.scopes) ? doc.scopes : []
    const rootSessionIds = [...new Set(scopes
      .filter((row) => row !== null && typeof row === 'object' && row.archivedAt === undefined && row.archived !== true)
      .map((row) => (typeof row.leadSessionId === 'string' ? row.leadSessionId.trim() : ''))
      .filter((id) => id !== ''))]
    const rootSessionId = rootSessionIds[0] ?? ''
    return identitySectionOf({
      sessionId: sessionId ?? '',
      chains: Object.values(doc.chains ?? {}),
      tickets: doc.tickets ?? {},
      managers: Array.isArray(doc.managers) ? doc.managers : [],
      rootSessionId,
      rootSessionIds,
      splitOf: chainManagerSplitOf,
    })
  } catch {
    return null
  }
}

async function statusTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  // 早期版本 / 0.6.46 环1 B3：`compact:true` 只回 counts/activeTasks/
  // needsAttention 摘要/指针（`omitted` 列省略字段）；缺省 false=全量，字段语义不变。
  const compact = args?.compact === true
  if (args?.compact !== undefined && typeof args.compact !== 'boolean') {
    fail('superagent/invalid-args', '`compact` must be a boolean')
  }
  const state = await readState(workspace)
  // 面板计数口径修正：status 聚合同看板 counts 同源——watchdog 段仅面板 `watchdogPanelAlerts='shown'` 时计入
  //（默认 hidden=lead-first，面板不渲染告警行 ⇒ 不计入「待你裁定」，避免徽标数与可操作行不一致）。
  const attentionSettings = await readWorkspaceSettings(workspace)
  const includeWatchdogAlerts = attentionSettings.watchdogPanelAlerts === 'shown'
  const ticketRows = Object.values(state.tickets ?? {})
  // 早期环2：byStatus 用统一六态；needs_you reason 单列；legacyView 只读诊断计数。
  const counts = {}
  const needsYouByReason = {}
  for (const ticket of ticketRows) {
    const view = normalizeTicket(ticket)
    const key = typeof view?.status === 'string' ? view.status : 'unknown'
    counts[key] = (counts[key] ?? 0) + 1
    if (view?.status === 'needs_you') {
      const reason = deriveTicketNeedsYouReason(view)
      needsYouByReason[reason] = (needsYouByReason[reason] ?? 0) + 1
    }
  }
  const chains = Object.values(state.chains ?? {})
  const chainCounts = {}
  for (const chain of chains) {
    const key = fromChainStatus(chain)
    chainCounts[key] = (chainCounts[key] ?? 0) + 1
  }
  // 早期版本 B3：`chains.rows` 默认上限 20（超限截断）；byStatus/activeTasks/delivery 等口径不变。
  const chainRows = chains.map(chainSummary)
  const chainRowsCount = Math.min(chainRows.length, STATUS_CHAINS_ROWS_LIMIT)
  const chainRowsLimit = STATUS_CHAINS_ROWS_LIMIT
  const ticketsTotal = ticketRows.length
  const ticketsQueued = ticketRows.filter((ticket) => fromTicketStatus(normalizeTicket(ticket).status) === 'queued').length
  const delivery = deliveryStatsOf(state)
  const activeTasks = activeTasksOf(state)
  // R6 / G3b（S-R5-2/S-R5-4）：文案单一来源 = host/display-terms.js（与看板 `counts.ticketsScope` 同源同义）；
  // ⚠ 语义逐字不变：`tickets.*` 仍含链内执行单元明细、⛔ 仍不可与 activeTasks 相加。
  const ticketsScope = buildStatusTicketsScopeText()
  // 展示层收口 R2（panel/ring-plan §R2-1/§R2-2）：任务身份折叠口径（**只读派生、零写入、旧值逐字不变**）。
  // 判定单一来源：`active-tasks.js#collectTaskIdentity`（⛔ 第二套判定、⛔ 减法凑数）；
  // 归一化复用 `normalizeTicket`/`fromTicketStatus`（与本函数既有 `counts` 同一套）；活跃判定复用 `activeTasksOf`。
  // 顶层执行单元已取消（2026-12-02）：`tickets.topLevel` / `tasks.topLevel` 已删（无消费者）；
  // 链内执行单元 / 链入口折叠明细保留（对账用）。
  const taskIdentity = collectTaskIdentity(state)
  // 链内执行单元 / 链入口：逐票分类（环票优先于入口，与看板 taskSummary 同一分类顺序，保证对账恒等式）。
  const foldedExecutionUnits = ticketRows.filter((ticket) => taskIdentity.isRingTicket(ticket)).length
  const foldedChainEntries = ticketRows.filter((ticket) => !taskIdentity.isRingTicket(ticket) && taskIdentity.isChainParent(ticket)).length
  // 顶层票对账基准（顶层执行单元已取消 ⇒ 只用于验证「不算任务」）：
  // `folded.executionUnits + folded.chainEntries === tickets.total − 顶层票数`（`tickets.total` 含全票明细、逐字不变）。
  const topLevelExcludedRows = ticketRows.filter((ticket) => !taskIdentity.isRingTicket(ticket) && !taskIdentity.isChainParent(ticket)).length
  const ticketsDeprecated = buildTicketsDeprecatedText()
  /**
   * 新增顶层 `tasks`（**主读入口**；compact 与全量同源同值，见下方两处展开）：
   * ```
   * primary='chains'；chains{total,open,byStatus}＝任务链（open=activeTasks.chains，⛔ 另算）
   * folded{executionUnits,chainEntries}＝折叠明细（对账用）
   * activeTasks{total,chains,topTickets}＝与既有 activeTasks 同值（⛔ 另一个数）
   * ```
   * 恒等式：`activeTasks.total === chains.open`（顶层执行单元已取消 2026-12-02，`activeTasks.topTickets` 恒 0）。
   * 对账：`folded.executionUnits + folded.chainEntries === tickets.total − tasks.ticketsExcluded.total`
   * （`ticketsExcluded` = 顶层票分类明细，只读诊断、不计任务；`tickets.total` 含全票明细 ⛔ 不改）。
   * ⚠ `open` 口径 = `ACTIVE_STATUSES`（queued/running/paused/needs_you），由 `activeTasksOf` 判定（⛔ 自造集合）。
   */
  /**
   * 归属树补全 U5：链 → scopeId 反查索引（只读派生；⛔ 不改既有 `chains{total,open,byStatus}` 键值）。
   * 旧链无 `chain.scopeId` ⇒ 不进索引（⛔ 不伪造 null/空串）；`scopeIds` = 去重后的 scope id 列表。
   */
  const chainScopeRows = chains
    .filter((chain) => typeof chain?.scopeId === 'string' && chain.scopeId !== '')
    .map((chain) => ({ chainId: typeof chain.id === 'string' ? chain.id : '', scopeId: chain.scopeId }))
  const scopeIdIndex = {
    chains: chainScopeRows,
    scopeIds: [...new Set(chainScopeRows.map((row) => row.scopeId))],
    chainsWithScope: chainScopeRows.length,
    chainsWithoutScope: chains.length - chainScopeRows.length,
  }
  const tasks = {
    primary: 'chains',
    chains: { total: chains.length, open: activeTasks.chains, byStatus: chainCounts },
    folded: { executionUnits: foldedExecutionUnits, chainEntries: foldedChainEntries },
    activeTasks: { total: activeTasks.total, chains: activeTasks.chains, topTickets: activeTasks.topTickets },
    // U5：逐链 scopeId（反查用；只增键，旧形状逐字不变）。
    scopeIdIndex,
    // 顶层票分类明细（只读诊断；S 为空 ⇒ total=0）。与 board `taskSummary.topLevelExcluded` 同源同义。
    ticketsExcluded: { total: topLevelExcludedRows, basis: 'tickets.total' },
    note: buildStatusTasksNoteText(),
  }
  // 通告便签只读视图（数量 + 全量条目；读失败 fail-soft 为空，永不抛）。
  const noticesView = (() => {
    try {
      return noticesViewOf(workspace)
    } catch {
      return { total: 0, items: [] }
    }
  })()
  /**
   * 2026-12-04 无链总管提醒（M3）：`orphanManagers` 只读字段。
   *
   * 数据源与 M2 pre-step **同一判定器**（`orphanManagersOf` → `orphanManagersStatusView`），
   * 且同源 `state.managers` + `state.chains`（lead 2026-12-04 二次裁定：catalog 路线不通，登记表是权威）。
   * **fail-open**：判定异常 ⇒ 空视图（⛔ 伪造、⛔ 阻断 status）。⛔ 写 state / ⛔ 新事件 kind。
   */
  const emptyOrphanManagersView = orphanManagersStatusView([])
  const orphanManagers = (() => {
    try {
      // 2026-12-05 R1 任务卡：同一判定器补传 DSH 宿主归档表（status 无 app 引用 ⇒ 同一单源
      // `archivedSessionIdsOfCtx(ctx)`，即 `app.archivedSessionIdsOf` 的实现体）。
      // 不可得/抛错 ⇒ undefined ⇒ 判定器按空集处理（旧行为，fail-open）。
      let archivedSessionIds
      try {
        archivedSessionIds = archivedSessionIdsOfCtx(ctx)
      } catch {
        archivedSessionIds = undefined
      }
      return orphanManagersStatusView(orphanManagersOf({
        managers: Array.isArray(state?.managers) ? state.managers : [],
        chains: state?.chains !== null && typeof state?.chains === 'object' ? state.chains : {},
        archivedSessionIds,
        nowMs: Date.now(),
      }))
    } catch {
      return emptyOrphanManagersView
    }
  })()
  if (compact) {
    // 早期版本同源：compact 的 needsAttention 摘要也走同一聚合函数（needs-attention.js 单点实现）。
    // 2026-12-02 用户看板：显式传出 notices 视图（通告/暂停原因/链结算 info 行），total 含 info。
    const needsAttention = needsAttentionOf(state, { includeWatchdogAlerts, notices: Array.isArray(noticesView.items) ? noticesView.items : [] })
    // 早期版本 B2：compact 只给 followups 计数（不带 rows；明细传 compact:false）。
    const followupList = buildFollowupListView(state)
    return {
      ok: true,
      compact: true,
      milestone: 'M6',
      workspace,
      statePath: statePathOf(workspace),
      schemaVersion: state.schemaVersion,
      updatedAt: state.updatedAt,
      // B3（建链体验修复 / 授权 §二-3；ring-plan §R3）：**只读「当前身份」段**——只**增**本键，
      // 下方既有键名/值/语义逐字不变（compact 与全量同源同值，判定单一来源 session-identity-card.js）。
      identity: identityOfStatus(state, exec),
      ...statusCountersOf(state),
      // 展示层收口 R2：**主读入口**（任务链为主）；顶层执行单元已取消（2026-12-02）。与全量分支同源同值。
      tasks,
      tickets: {
        total: ticketsTotal,
        byStatus: counts,
        needsYouByReason,
        queued: ticketsQueued,
        scope: ticketsScope,
        // 顶层执行单元已取消（2026-12-02）：原 `tickets.topLevel` 键已删（无消费者）。
        deprecated: ticketsDeprecated,
        delivery,
      },
      chains: {
        total: chains.length,
        byStatus: chainCounts,
        rowsTotal: chainRows.length,
        rowsLimit: chainRowsLimit,
        pointer: `${workspace}/${SUPERAGENT_DIR}/state.json chains`,
      },
      activeTasks,
      // 通告便签只读计数（compact 不带条目；明细传 compact:false）。
      notices: { total: noticesView.total },
      // 2026-12-04 无链总管提醒（M3）：分两块（recent <24h 给名单 / historical ≥24h 只给数）。
      orphanManagers: {
        recent: orphanManagers.recent,
        historical: orphanManagers.historical,
        total: orphanManagers.total,
        pointer: orphanManagers.pointer,
      },
      needsAttention: {
        total: needsAttention.total,
        bySource: needsAttention.bySource,
        truncated: needsAttention.truncated,
        maxItems: needsAttention.maxItems,
        scope: needsAttention.scope,
        itemsOmitted: needsAttention.items.length,
        pointer: 'plugin/host/needs-attention.js#needsAttentionOf（明细传 compact:false）',
      },
      // 早期版本 B2：推荐待办/待你裁定计数（compact 不带 rows）。
      // 早期版本 / F9-E E2：followups 已退役 ⇒ 字段保留只读兼容 1 批，返回体带 deprecated 标记。
      followups: {
        total: followupList.summary.total,
        pending: followupList.summary.pending,
        scheduled: followupList.summary.scheduled,
        pointer: 'superagent_status({compact:false}).followups.rows（明细 ≤50 行；deprecated 只读兼容）',
        deprecated: FOLLOWUPS_DEPRECATED_MARK,
      },
      pointer: `${workspace}/${SUPERAGENT_DIR}/state.json`,
      pointers: {
        state: statePathOf(workspace),
        chains: `${workspace}/${SUPERAGENT_DIR}/state.json chains`,
        history: 'plugin/README.md「superagent_status.note 历史变更」',
        full: 'superagent_status({compact:false}) 取全量（announcement/promptLayers/chains.rows 等）',
      },
      omitted: ['chains.rows', 'tickets.legacyView', 'announcement', 'promptLayers', 'needsAttention.items', 'followups.rows'],
      note: STATUS_NOTE,
    }
  }
  return {
    ok: true,
    // 早期版本c 文案修正：里程碑已到 M6（早期版本b 已接链驱动注入），
    // 旧值 'M1' + "executor sessions are not wired yet" 已过时（会把已完成能力说成未做）。
    milestone: 'M6',
    workspace,
    statePath: statePathOf(workspace),
    schemaVersion: state.schemaVersion,
    updatedAt: state.updatedAt,
    // B3（建链体验修复 / 授权 §二-3；ring-plan §R3）：**只读「当前身份」段**——只**增**本键
    // （与 compact 分支同一函数、同源同值）；下方既有键名/值/语义逐字不变。
    identity: identityOfStatus(state, exec),
    // 早期版本 R3 P2-4：counters 保留（兼容）+ countersScope/created 语义（同一 helper，compact/全量同口径）。
    ...statusCountersOf(state),
    // 展示层收口 R2（panel/ring-plan §R2-1）：**新增顶层 `tasks` = 主读入口**（任务链为主；顶层执行单元已取消）。
    // 只增不改：`tickets`/`chains`/`activeTasks` 旧键名/值/语义逐字不变（compact 与全量同源同值）。
    tasks,
    tickets: {
      total: ticketsTotal,
      byStatus: counts,
      needsYouByReason,
      queued: ticketsQueued,
      // 早期环2：旧账本读时归一化诊断计数（不落 state；验收对比用）。
      legacyView: legacyViewCountsOf(normalizeState(state)),
      // 早期环4 [E.3-③]：口径注明 —— `tickets.*` = **含执行单元明细**（执行单元折叠进链，不单独计任务）；
      // 任务口径看 `activeTasks`，⛔ 两者不可相加。R6/G3b：文案单一来源 display-terms#buildStatusTicketsScopeText。
      scope: ticketsScope,
      // 顶层执行单元已取消（2026-12-02）：原 `tickets.topLevel` 键已删；
      // `deprecated`（含明细的兼容标记）保留；⛔ total/byStatus/needsYouByReason/queued/scope/legacyView/delivery 的值逐字不变。
      deprecated: ticketsDeprecated,
      // 早期版本 / 0.6.38 环1 B：父单交付统计口径（四处同源之一；链父单=已交接/已转化，
      // 单列 convertedParents，不计 delivered；byStatus 原样保留，不改父单 done 语义本身）。
      delivery,
    },
    chains: {
      total: chains.length,
      byStatus: chainCounts,
      rows: chainRows.slice(0, chainRowsCount),
      rowsTotal: chainRows.length,
      rowsLimit: chainRowsLimit,
      rowsCount: chainRowsCount,
      pointer: `${workspace}/${SUPERAGENT_DIR}/state.json chains`,
    },
    // 早期版本 / 0.6.37 环4：**活跃任务去重口径**（四处同口径之一）。
    // 顶层执行单元已取消（2026-12-02）：`activeTasks.total === chains.open`（`topTickets` 恒 0）。
    activeTasks,
    // 早期版本 / 0.6.38 环1 A：**「待你裁定」统一聚合**（五来源同源；needs-attention.js 单点实现）。
    // 与看板 `counts.needsUser` **同一 settings 口径**（watchdog 段仅 `watchdogPanelAlerts='shown'` 计入）；items 有界 50。
    // 2026-12-02 用户看板：notices（通告/暂停原因/链结算）为显式传入的 info 源（total/bySource.notices 同源含 info）。
    needsAttention: needsAttentionOf(state, { includeWatchdogAlerts, notices: Array.isArray(noticesView.items) ? noticesView.items : [] }),
    // 通告便签只读行（数量 + 全量条目；不截断，不进「待你裁定」聚合）。
    notices: { total: noticesView.total, rows: noticesView.items },
    // 2026-12-04 无链总管提醒（M3）：全量面带 rows 明细（count/names 与 compact 同源同值）。
    orphanManagers,
    // 早期版本 B2：**推荐待办 / 待你裁定明细读入口**（与看板同源；≤50 行 + 字节预算；
    // summary.total 为全量去重计数，rows 截断看 truncated/truncatedReason）。秘书面提示词同步指引读这里。
    // 早期版本 / F9-E E2：followups 已退役 ⇒ 只读兼容 1 批，返回体带 deprecated 标记。
    followups: { ...buildFollowupListView(state), deprecated: FOLLOWUPS_DEPRECATED_MARK },
    // 早期版本：per-workspace 项目公告注入元数据（缺失/截断/注入面证据可查）。
    announcement: announcementMetaOf(workspace),
    // 早期版本 Ring3 C1：env/habits 分层盘点（来源/更新时间/size/超限/校验/需复核/里程碑指针）。
    // 早期版本 R11-I：附只读 `budget`（10K/7K/3K token 预算；超限 warn-only，只告警不阻断会话）。
    promptLayers: layerStatusForBoard(workspace, { state }),
    // 早期版本 B3：note 瘦身——一行当前口径 + 历史指针；原 ~4KB 历史 changelog
    // 逐字移至 `plugin/README.md`「superagent_status.note 历史变更」（⛔ 不丢历史，可回捞）。
    note: STATUS_NOTE,
  }
}

// ---------------------------------------------------------------------------
// 压缩可观测（早期版本 P1：superagent_compression_status）
// ---------------------------------------------------------------------------

/** 最近记录条数上限（工具返回保持小；明细见账本）。 */
const COMPRESSION_STATUS_LIMIT = 10
/** dev98 T2：per-session 压缩账本只读投影条数上限（与 state 侧 cap 20 一致）。 */
const COMPRESSION_STATUS_SESSIONS_LIMIT = 20

function timeOf(value) {
  return typeof value === 'string' && value !== '' ? value : null
}

function sortByTimeDesc(rows) {
  return rows.sort((a, b) => {
    const at = String(a?.at ?? '')
    const bt = String(b?.at ?? '')
    if (at === bt) return 0
    return at < bt ? 1 : -1
  })
}

/**
 * `superagent_compression_status`（早期版本 P1）：**只读**压缩可观测查询。
 *
 * 数据源：
 *  1) 宿主探测 `probeCompactionService(ctx, {workspaceRoot})`：live-compact 包安装/引擎加载/preset 可用性、
 *     compaction 服务方法（compactNow 等）；探测失败/不可用 ⇒ `available:false` + reason（永不抛）。
 *  2) 账本 state（只读）：链边界压缩记录 `chain.boundaryCompression.records`、总管记忆压缩
 *     `chain.managerMemory.compression`、`chain.cleanup.compression*`、工单 `ticket.flow.compressedAt`。
 * 回退/失败：`mode=fallback`/`confirmed=false`/`result=failed` 等如实单列。
 */
async function compressionStatusTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  // 早期版本 R5：`compact:true` 精简返回
  // （只回 records.counters/lastSuccess/lastFailure + summary.line + pointer，目标 <2KB）；缺省 false=全量，
  // 默认路径逐字节不变。非布尔值 ⇒ 结构化拒绝（不静默忽略）。
  const compact = args?.compact === true
  if (args?.compact !== undefined && typeof args.compact !== 'boolean') {
    fail('superagent/invalid-args', '`compact` must be a boolean')
  }
  const state = await readState(workspace)
  const chains = Object.values(state.chains ?? {}).filter((row) => row !== null && typeof row === 'object')
  const tickets = Object.values(state.tickets ?? {}).filter((row) => row !== null && typeof row === 'object')

  // 1) 宿主探测（fail-soft）：live-compact 安装/引擎/preset 可用性 + compaction 服务。
  let probe
  try {
    probe = probeCompactionService(ctx, { workspaceRoot: workspace })
  } catch (error) {
    probe = { servicePresent: false, canForce: false, methods: {}, engineKind: 'probe-failed', liveCompact: { installed: false, loaded: false, detectedBy: [] }, probeError: error instanceof Error ? error.message : String(error) }
  }
  const liveCompact = {
    installed: probe?.liveCompact?.installed === true,
    loaded: probe?.liveCompact?.loaded === true,
    engineKind: typeof probe?.liveCompact?.engineKind === 'string' ? probe.liveCompact.engineKind : (typeof probe?.engineKind === 'string' ? probe.engineKind : 'unknown'),
    detectedBy: Array.isArray(probe?.liveCompact?.detectedBy) ? [...probe.liveCompact.detectedBy] : [],
    // preset 可用性（压缩引擎/preset 能被宿主解析）：服务存在或 live-compact 已加载 ⇒ 可用【推断】。
    presetAvailable: probe?.servicePresent === true || probe?.liveCompact?.loaded === true,
  }
  const compactionService = {
    present: probe?.servicePresent === true,
    canForce: probe?.canForce === true,
    forceEntry: typeof probe?.forceEntry === 'string' ? probe.forceEntry : '',
    methods: probe?.methods !== null && typeof probe?.methods === 'object' ? probe.methods : {},
  }

  // 2) 账本（只读）。
  const boundaries = []
  const managerCompressions = []
  const cleanupCompressions = []
  const ticketCompressedAt = []
  const fallbacks = []
  for (const chain of chains) {
    const chainId = typeof chain.id === 'string' ? chain.id : '?'
    const records = Array.isArray(chain.boundaryCompression?.records) ? chain.boundaryCompression.records : []
    for (const record of records) {
      if (record === null || typeof record !== 'object') continue
      boundaries.push({
        chainId,
        afterTicket: timeOf(record.afterTicket),
        at: timeOf(record.at),
        result: timeOf(record.result),
      })
    }
    const memoryCompression = chain.managerMemory?.compression
    if (memoryCompression !== null && typeof memoryCompression === 'object') {
      const row = {
        chainId,
        requestedAt: timeOf(memoryCompression.requestedAt),
        at: timeOf(memoryCompression.requestedAt),
        confirmed: memoryCompression.confirmed === true,
        mode: timeOf(memoryCompression.mode),
        result: timeOf(memoryCompression.result),
        fallback: memoryCompression.fallback === true,
        reason: timeOf(memoryCompression.reason),
      }
      managerCompressions.push(row)
      if (row.mode === 'fallback' || row.fallback === true || row.confirmed !== true) fallbacks.push({ source: 'managerMemory.compression', ...row })
    }
    const cleanupCompression = chain.cleanup?.compression
    if (cleanupCompression !== null && typeof cleanupCompression === 'object') {
      const row = {
        chainId,
        at: timeOf(chain.cleanup?.at),
        mode: timeOf(cleanupCompression.mode),
        confirmed: cleanupCompression.confirmed === true,
        result: timeOf(cleanupCompression.result),
        requested: chain.cleanup?.compressed === true || chain.cleanup?.compressed === 'requested',
        reason: timeOf(cleanupCompression.reason),
      }
      cleanupCompressions.push(row)
      if (row.result === 'failed' || row.confirmed !== true) fallbacks.push({ source: 'chain.cleanup.compression', ...row })
    }
    // 局部压缩失败（早期版本起 cleanup 记录压缩失败 code/message）。
    if (chain.cleanup?.compressionFailed === true) {
      fallbacks.push({ source: 'chain.cleanup.compressionFailed', chainId, at: timeOf(chain.cleanup?.at), reason: timeOf(chain.cleanup?.compressionError?.message ?? chain.cleanup?.compressionError?.code) })
    }
  }
  for (const ticket of tickets) {
    const at = timeOf(ticket.flow?.compressedAt)
    if (at !== null) ticketCompressedAt.push({ ticketId: timeOf(ticket.id), at })
  }
  sortByTimeDesc(boundaries)
  sortByTimeDesc(managerCompressions)
  sortByTimeDesc(cleanupCompressions)
  sortByTimeDesc(ticketCompressedAt)
  sortByTimeDesc(fallbacks)
  const latestAt = (() => {
    const candidates = [boundaries[0]?.at, managerCompressions[0]?.at, cleanupCompressions[0]?.at, ticketCompressedAt[0]?.at].filter((value) => typeof value === 'string' && value !== '')
    if (candidates.length === 0) return null
    return candidates.sort().at(-1) ?? null
  })()
  const totalTriggerRecords = boundaries.length + managerCompressions.length + cleanupCompressions.length + ticketCompressedAt.length
  // 早期版本：读 `state.lastCompression`（compress-tool 真机成功/失败记录；早期版本起写入但无人读）
  // ⇒ 压缩成功后能看到 compactionId/seqs/摘要；available 语义拆分（available≠宿主可观测）。
  // 早期版本：成功/失败**分离记录** —— lastCompression=最近尝试（兼容旧读者），
  // lastCompressionSuccess 不被后续失败覆盖，lastCompressionFailure 单列（按用户要求）。
  const compressionRecordOf = (value) => (value !== null && typeof value === 'object'
    ? {
      at: timeOf(value.at),
      ok: value.ok === true,
      code: timeOf(value.code),
      message: timeOf(value.message),
      reason: timeOf(value.reason),
      sessionId: timeOf(value.sessionId),
      result: value.result !== null && typeof value.result === 'object' ? value.result : null,
      attemptsMade: Number.isFinite(value.attemptsMade) ? value.attemptsMade : null,
      retryable: typeof value.retryable === 'boolean' ? value.retryable : null,
      attempts: Array.isArray(value.attempts) ? value.attempts.slice(0, 6) : [],
      // 早期版本 Ring2 ⑦：失败降级外置指针（`_tmp/compress-fallback/<sessionId>.md`；
      // 成功记录无该字段 ⇒ null；只读透传，不改压缩语义）。
      pointer: timeOf(value.pointer),
    }
    : null)
  const hostRecord = compressionRecordOf(state.lastCompression)
  const hostSuccess = compressionRecordOf(state.lastCompressionSuccess)
  const hostFailure = compressionRecordOf(state.lastCompressionFailure)
  // 早期版本 R5/N5：compact 模式的**有界记录投影**（只读；result.summary/attempts 等大字段不返回，
  // 保留 at/ok/code/message/reason/sessionId + result 的 compactionId/seqs/shadowedTokenCount + retryable/attemptsMade/pointer）。
  const compactCompressionRecordOf = (record) => (record === null || record === undefined
    ? null
    : {
      at: record.at,
      ok: record.ok,
      ...(record.code === null ? {} : { code: record.code }),
      ...(record.message === null ? {} : { message: String(record.message).slice(0, 200) }),
      ...(record.reason === null ? {} : { reason: String(record.reason).slice(0, 200) }),
      sessionId: record.sessionId,
      compactionId: record.result !== null && typeof record.result === 'object' && typeof record.result.compactionId === 'string' ? record.result.compactionId : null,
      startSeq: Number.isFinite(record.result?.startSeq) ? record.result.startSeq : null,
      summarySeq: Number.isFinite(record.result?.summarySeq) ? record.result.summarySeq : null,
      endSeq: Number.isFinite(record.result?.endSeq) ? record.result.endSeq : null,
      shadowedTokenCount: Number.isFinite(record.result?.shadowedTokenCount) ? record.result.shadowedTokenCount : null,
      retryable: record.retryable,
      attemptsMade: record.attemptsMade,
      pointer: record.pointer,
    })
  // 早期版本 R2：M5 引擎状态（cuts/savedTokens/rewrites/fallbacks/最近强制结果）。
  // 读不到 ⇒ null（⛔ 不把"没见过"当 m5，也不伪造成绩）。
  const m5EngineStatus = readM5EngineStatus(state)
  // 早期版本 R5：`compressionForce` **残余观测口径**（只读；早期版本 R3-D1
  // stale 清理不在此重复——本工具只展示 byStatus 计数/最旧 pending 年龄/最近结算时间）。
  const forceQueue = forceQueueObservabilityOf(state, { max: COMPRESSION_STATUS_LIMIT })
  const counters = state.compressionCounters !== null && typeof state.compressionCounters === 'object'
    ? {
      success: Number.isFinite(state.compressionCounters.success) ? state.compressionCounters.success : 0,
      failure: Number.isFinite(state.compressionCounters.failure) ? state.compressionCounters.failure : 0,
      consecutiveFailures: Number.isFinite(state.compressionCounters.consecutiveFailures) ? state.compressionCounters.consecutiveFailures : 0,
      // 早期版本 Ring4 D2：子会话 SessionStore 结构限制单独计数（不计入 failure/consecutiveFailures）。
      unsupportedSubagent: Number.isFinite(state.compressionCounters.unsupportedSubagent) ? state.compressionCounters.unsupportedSubagent : 0,
      lastSuccessAt: timeOf(state.compressionCounters.lastSuccessAt),
      lastFailureAt: timeOf(state.compressionCounters.lastFailureAt),
      lastUnsupportedAt: timeOf(state.compressionCounters.lastUnsupportedAt),
    }
    : null
  // 早期版本 Ring4 [D1/D2]：「根会话：成功 N／子会话：待 lead 代压缩 M」统一口径（面板同源）。
  const compressionSummary = compressionCountersSummaryOf(state)
  // R0/X2（2026-12-02）[字段只增]：链清理期压缩失败真值摘要（`$ref` 幻影行不计入失败）。
  //  数据源=`state.chains[*].cleanup.compression`（唯一记录「链清理期压缩」结果的地方；counters 结构上不含它）。
  //  纯只读纯函数，失败/坏形状 ⇒ 全 0 的固定形状（⛔ 不伪造失败数）。
  const compressionAnomaly = chainCleanupCompressionAnomalyOf(state)
  // 早期版本 R5/N5：compact 精简返回（缺省 false ⇒ 下方全量返回体逐字节不变）。
  // 只回 records.counters/lastSuccess/lastFailure + summary.line + pointer（不跑 fallbacks/milestone 文件扫描，
  // 也不走 A1 trimToolOutput ⇒ compact 不落 `_tmp/toolout` 指针文件）；目标 <2KB。
  if (compact) {
    return {
      ok: true,
      compact: true,
      workspace,
      records: {
        counters,
        lastSuccess: compactCompressionRecordOf(hostSuccess),
        lastFailure: compactCompressionRecordOf(hostFailure),
        // F11/R3：已核实清单只读回显（compact 面有界：≤5 条 / 每条≤120 字，维持 <2KB 目标）。
        verifiedReadings: verifiedReadingsEchoOf(hostSuccess, { limit: 5, itemMaxChars: 120 }),
      },
      summary: { line: compressionSummary.summary },
      // R0/X2 [字段只增]：链清理期压缩失败摘要（compact 面 <2KB 目标须量化；有界常数键）。
      compressionAnomaly,
      pointer: {
        full: 'superagent_compression_status({compact:false})',
        state: statePathOf(workspace),
      },
      note: 'compact:true 只读投影（dev85 R5/N5）：records.counters/lastSuccess/lastFailure（lastSuccess/lastFailure 为轻量投影，result.summary 等大字段省略；`records.verifiedReadings` 亦只读回显，compact 面有界 ≤5 条/每条≤120 字符）+ summary.line + pointer；全量用 compact:false（默认，行为不变）。',
    }
  }
  // 早期版本 Ring4 [D3]：fallback 快照 count/最新 pointer（含归档后最新；只读扫描，失败 fail-soft）。
  let fallbackSnapshots = null
  try {
    fallbackSnapshots = await readCompressionFallbackStatus({ workspace })
  } catch {
    fallbackSnapshots = null
  }
  const delegationRows = recentCompressionDelegationsOf(state, COMPRESSION_STATUS_LIMIT)
  // 早期版本 R4：里程碑跳过只读显示 —— 只读 events.jsonl 尾部取最新
  // `milestone/skipped-below-ratio` 审计事件（写点=m5-compaction-behavior.js forceLocalCut；本工具不写）。
  // 文件缺失/不可读 ⇒ null；无记录 ⇒ latest=null（⛔ 不伪造 0 条/不伪造成功）。
  let milestoneSkipRead = null
  try {
    milestoneSkipRead = await readMilestoneSkipOf(workspace)
  } catch {
    milestoneSkipRead = null
  }
  const milestoneSkipRow = milestoneSkipRead === null ? null : milestoneSkipRowOf(milestoneSkipRead.latest)
  const milestoneSkipSummary = milestoneSkipRow === null ? null : milestoneSkipSummaryOf(milestoneSkipRow)
  // F11/R4：CONTEXT BREAKDOWN **只读**投影（全量模式才含；compact 分支已提前返回）。
  //  - session-log：只读本会话 append-only 日志（token=chars/4 估算并标 estimated；块 bN→seq 来自日志块账本）；
  //  - 宿主 tokenMeter 可用 ⇒ 每节点 heuristicTokens 覆盖 token 估算（estimated:false，宿主口径）；
  //  - 日志不可用/超限/解码失败 ⇒ state 侧 breakdown（tokens.available:false，⛔ 不伪造）。
  //  - ⛔ 不写任何文件/账本/state；不改压缩行为/锚点/清理。
  let breakdown = null
  //  / X1-5：**单次读时钟**——breakdown 与工具返回体 `generatedAt` 复用同一值
  // （改前 breakdown 走 context-breakdown 墙钟缺省、返回体再取一次 ⇒ 同一次调用内两读可差 1ms）。
  const generatedAt = new Date().toISOString()
  try {
    const callingSessionId = sessionIdOf(exec)
    let measure = null
    try {
      const meter = typeof ctx?.get === 'function' ? ctx.get('tokenMeter') : undefined
      const session = exec?.agent?.session
      if (meter !== undefined && meter !== null && typeof meter.measure === 'function' && session !== undefined && session !== null) {
        measure = meter.measure(session)
      }
    } catch { measure = null }
    breakdown = callingSessionId === null
      ? buildBreakdownFromState(state, { milestoneSkip: milestoneSkipRead, generatedAt })
      : await buildBreakdownFromSessionLog({
        sessionId: callingSessionId,
        state,
        milestoneSkip: milestoneSkipRead,
        generatedAt,
        ...(measure === null ? {} : { measure }),
      })
  } catch {
    breakdown = buildBreakdownFromState(state, { milestoneSkip: milestoneSkipRead, generatedAt })
  }
  // dev98 T2（D2）：**多会话归属只读投影**（仅全量模式；compact 分支已提前返回 ⇒ <2KB 目标不变）。
  //  数据源=state.compressionBySession（per-session 小账本，由 compress-tool.persistCompressionOutcome 同事务写）。
  //  旧 state 无该键/坏形状 ⇒ sessions:[]（⛔ 不伪造）；行字段白名单（只读、有界 cap 20）。
  //  currentSessionId = 调用方会话（取不到 ⇒ null，⛔ 不伪造）。
  const currentSessionId = sessionIdOf(exec)
  const compressionSessions = (() => {
    const map = state.compressionBySession !== null && typeof state.compressionBySession === 'object' && !Array.isArray(state.compressionBySession)
      ? state.compressionBySession
      : {}
    const rows = []
    for (const [key, value] of Object.entries(map)) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
      const rowSessionId = timeOf(value.sessionId) ?? (typeof key === 'string' && key !== '' ? key : null)
      if (rowSessionId === null) continue
      rows.push({
        sessionId: rowSessionId,
        at: timeOf(value.at),
        ok: value.ok === true,
        code: timeOf(value.code),
        reason: timeOf(value.reason),
        kind: timeOf(value.kind),
        compactionId: timeOf(value.compactionId),
        shadowedTokenCount: Number.isFinite(value.shadowedTokenCount) ? value.shadowedTokenCount : null,
        lastSuccessAt: timeOf(value.lastSuccessAt),
        lastFailureAt: timeOf(value.lastFailureAt),
        current: currentSessionId !== null && rowSessionId === currentSessionId,
      })
    }
    rows.sort((a, b) => {
      const atA = typeof a.at === 'string' ? a.at : ''
      const atB = typeof b.at === 'string' ? b.at : ''
      if (atA === atB) return a.sessionId < b.sessionId ? -1 : (a.sessionId > b.sessionId ? 1 : 0)
      return atA < atB ? 1 : -1
    })
    return rows.slice(0, COMPRESSION_STATUS_SESSIONS_LIMIT)
  })()
  const hasCompressionRecords = hostRecord !== null || hostSuccess !== null || hostFailure !== null
  const available = compactionService.present || liveCompact.installed || hasCompressionRecords || totalTriggerRecords > 0
  const reason = available
    ? null
    : (probe?.probeError ?? 'host-cannot-observe-compaction: compaction 服务不可用且账本无压缩记录（host 无法订阅会话 compaction 事件，见 compression-observability.js）')
  // 早期版本/M5.2 R3：重灾工具输出投影 —— 估算 >3000 token 时落指针文件、
  // 只返回关键字段摘要（只读投影，不改账本/存储；小输出原样返回）。
  return trimToolOutput({
    ok: true,
    workspace,
    generatedAt,
    // 早期版本：`available` 只表示"本工具拿到任一数据源（宿主服务/安装探测/记录）"，**不代表宿主可观测**。
    // 需要判断宿主可观测性看 `observable.hostService`；需要看"最后一次真机压缩"看 `records.lastCompression`。
    available,
    observable: {
      hostService: compactionService.present === true,
      hostCanForce: compactionService.canForce === true,
      liveCompactLoaded: liveCompact.loaded === true,
      lastCompressionRecord: hasCompressionRecords,
      ledgerRecords: totalTriggerRecords > 0,
      any: compactionService.present === true || hasCompressionRecords || totalTriggerRecords > 0,
      note: 'available:true ≠ 宿主可观测（可能只来自 live-compact 安装探测/账本/上次压缩记录）；hostService=true 才是宿主 compaction 服务在场。',
    },
    ...(reason === null ? {} : { reason }),
    liveCompact,
    compactionService,
    // 早期版本 R2：engineKind 以 state 证据优先（m5=preset realm M5 薄壳已挂载），否则沿用宿主 probe。
    engine: {
      engineKind: m5EngineStatus?.engineKind === 'm5' ? 'm5' : (typeof compactionService?.engineKind === 'string' ? compactionService.engineKind : 'unknown'),
      m5: m5EngineStatus,
      note: 'engineKind=m5 = fwsuperagent preset realm 的 M5 薄壳已挂载（state.compressionEngine 证据）；stock/unknown 时 m5.cuts 等缺省不出现。cuts=本地机械切次数、savedTokens=宿主测量累计节省、rewrites=官方 LLM 摘要兜底次数、fallbacks=失败/回退次数、lastForce=最近强制触发（mode=m5-force / result=done|fallback，如实）。dev87 M：effectiveMode=m5|stock（单态；去开关后核心常开）、lastCutUserKey=最近本地切触发键、cards=会话锚点卡数（均由 record 路径写入）。dev87 R2-A2：m5 读视图统一走 engine readEngineStatus（bridge 只透传）：present 按 engineKind===\'m5\' 归一；另含 reason/attachedAt/officialFallbacks/updatedAt（只读透传，缺省空值）。',
    },
    records: {
      // 最近一次尝试（兼容旧读者）。
      lastCompression: hostRecord,
      // 早期版本：最近成功（失败不覆盖）+ 最近失败 + 计数（如实显示 ok/code/message/at）。
      lastSuccess: hostSuccess,
      lastFailure: hostFailure,
      counters,
      totalTriggerRecords,
      // F11/R3：最近成功压缩锚点上的「已核实清单」（只读回显；
      // 字段 = 记录新增的 `verifiedReadings`；旧记录无该字段 ⇒ count=0/items=[]，不报错。
      // fallback：`lastCompressionSuccess` 为空但 `lastCompression` 成功（旧状态形状）时回退读它，source 如实标注。
      verifiedReadings: hostSuccess !== null
        ? verifiedReadingsEchoOf(hostSuccess, { source: 'state.lastCompressionSuccess' })
        : (hostRecord !== null && hostRecord.ok === true
          ? verifiedReadingsEchoOf(hostRecord, { source: 'state.lastCompression' })
          : verifiedReadingsEchoOf(null)),
    },
    triggers: {
      boundaryCount: boundaries.length,
      managerMemoryCount: managerCompressions.length,
      cleanupCount: cleanupCompressions.length,
      ticketCompressedAtCount: ticketCompressedAt.length,
      lastCompressionAt: hostRecord?.at ?? null,
      lastSuccessAt: hostSuccess?.at ?? null,
      lastFailureAt: hostFailure?.at ?? null,
      lastAt: latestAt,
      recentBoundaries: boundaries.slice(0, COMPRESSION_STATUS_LIMIT),
      recentManagerCompressions: managerCompressions.slice(0, COMPRESSION_STATUS_LIMIT),
      recentCleanupCompressions: cleanupCompressions.slice(0, COMPRESSION_STATUS_LIMIT),
      recentTicketCompressedAt: ticketCompressedAt.slice(0, COMPRESSION_STATUS_LIMIT),
      // 兼容旧口径：整体计数一处可见（触发总数 > 0 即"压缩曾发生/被请求"）。
      totalTriggerRecords,
    },
    fallbacks: {
      count: fallbacks.length,
      recent: fallbacks.slice(0, COMPRESSION_STATUS_LIMIT),
    },
    // 早期版本 / 0.6.35 Ring4：面板/工具同源口径 —— 根会话成功 N / 子会话待 lead 代压缩 M。
    // ⛔ 不伪造成功：rootSuccess 只来自真实 success 计数；unsupportedSubagent/转派请求单列。
    summary: {
      line: compressionSummary.summary,
      rootSuccess: compressionSummary.rootSuccess,
      subagentDelegated: compressionSummary.subagentDelegated,
      unsupportedSubagent: compressionSummary.unsupportedSubagent,
      delegationCount: compressionSummary.delegationCount,
      failure: compressionSummary.failure,
      consecutiveFailures: compressionSummary.consecutiveFailures,
      lastSuccessAt: compressionSummary.lastSuccessAt,
      lastFailureAt: compressionSummary.lastFailureAt,
      lastUnsupportedAt: compressionSummary.lastUnsupportedAt,
    },
    // 早期版本 R4：里程碑占比门跳过只读显示（早期版本 D11）。
    // 来源=`.superagent/events.jsonl` 中 `milestone/skipped-below-ratio` 审计事件（写点
    // m5-compaction-behavior.js，引擎 audit→appendEvent），本工具**只读**尾 1MB（不写 state/事件）。
    // 无记录/不可读 ⇒ latest=null、summary=null（⛔ 不伪造）；最新一条为准（append-only，取 at 最大）。
    milestoneSkip: {
      source: `${SUPERAGENT_DIR}/events.jsonl`,
      readOnly: true,
      latest: milestoneSkipRow,
      count: milestoneSkipRead !== null && Number.isInteger(milestoneSkipRead.count) ? milestoneSkipRead.count : 0,
      summary: milestoneSkipSummary,
      note: 'read-only：最近一次里程碑占比门跳过（kind=milestone/skipped-below-ratio；含 cause/ratio/minRatio/totalTokens/contextWindow）。读 events.jsonl 尾 1MB；无记录/不可读 ⇒ latest=null、summary=null，不伪造；旧于尾窗口的记录不再展示（历史行仍在 events.jsonl）。',
    },
    // F11/R4：CONTEXT BREAKDOWN **只读**（tool/text/summaries
    // token+占比、压缩块账本 bN→seq、最近决策行）。全量模式含、compact 模式不含（<2KB 目标）。
    // 结构稳定/有界（blocks ≤10 条）；不可得 ⇒ available:false + reason（⛔ 不伪造成 0）；不写任何东西。
    breakdown,
    // dev98 T2（D2）：多会话归属只读投影（**只增字段**；仅全量模式含、compact 分支不含 ⇒ <2KB 目标不变）。
    //  currentSessionId=调用方会话（取不到 ⇒ null）；sessions=per-session 账本投影（旧 state ⇒ []，⛔ 不伪造）。
    currentSessionId,
    sessions: compressionSessions,
    // R0/X2（2026-12-02）[字段只增]：链清理期压缩失败真值摘要（与 compact 面同一单源）。
    compressionAnomaly,
    // 早期版本 / 0.6.35 Ring4：已转派 lead 的代压缩请求（幂等键/注入结果；cap 10）。
    delegations: {
      count: compressionSummary.delegationCount,
      recent: delegationRows,
      // 早期版本 R5：markers 保留策略（TTL/cap prune；幂等；审计 kind=compression/delegations-pruned）。
      retention: {
        ttlMs: COMPRESSION_DELEGATION_TTL_MS,
        ttlDays: Math.round(COMPRESSION_DELEGATION_TTL_MS / (24 * 60 * 60 * 1000)),
        maxKeys: COMPRESSION_DELEGATION_MAX_KEYS,
        pruneTrigger: 'compression-delegation-trigger/flushDeferred（四触发点与稳定窗口，幂等）',
        pendingKept: '待补投 deferred 行不按 TTL 剪（cap 兜底），⛔ 不丢未注入事实',
        note: 'markers TTL 默认 7 天 + cap 200；prune 幂等（双跑 changed=false）；被剪批次写 events.jsonl kind=compression/delegations-pruned（before/after counts+bytes+key 样本）。',
      },
    },
    // 早期版本 R5：M5 force 队列残余观测（只读；stale 清理由 早期版本 R3-D1 负责）。
    forceQueue,
    // 早期版本 / 0.6.35 Ring4：fallback 快照保留策略状态（count/最新 pointer，含归档后最新）。
    fallback: fallbackSnapshots === null
      ? { ok: false, count: 0, archivedCount: 0, total: 0, latest: null, latestArchived: false }
      : {
        ok: fallbackSnapshots.ok === true,
        dir: fallbackSnapshots.dir,
        archiveDir: fallbackSnapshots.archiveDir,
        count: fallbackSnapshots.count,
        archivedCount: fallbackSnapshots.archivedCount,
        total: fallbackSnapshots.total,
        latest: fallbackSnapshots.latest,
        latestArchived: fallbackSnapshots.latestArchived,
        keep: 20,
        note: '保留最近 N（默认 20，≤20）；更早的只**移动**到 归档/<date>/（只移不删 + README）；latest 取主目录+归档中 mtime 最新（含归档后最新）。',
      },
    // 读口径说明（不猜"已压缩"）：confirmed 仅当边界压缩 result=done；fallback/请求未确认如实列出。
    note: 'read-only；records.lastCompression=最近一次尝试、records.lastSuccess=最近成功（不被失败覆盖）、records.lastFailure=最近失败（含 code/message/retryable/attempts）；compressionObservability 口径：host 无法订阅会话 compaction 事件（source=host-cannot-observe），confirmed 只认 result=done；available:true≠宿主可观测（见 observable）。dev62 D2：summary.line=「根会话：成功 N／子会话：待秘书代压缩 M」；failure/consecutiveFailures 只计真实失败（SessionStore 结构限制计 unsupportedSubagent，不计失败、不伪造成功）。dev62 D3：fallback.count/latest 为 _tmp/compress-fallback 快照状态（含归档后最新）。F11/R3：records.verifiedReadings=最近成功压缩锚点记录的已核实清单（只读；去重/≤20 条/每条≤240 字；旧记录无该字段 ⇒ count=0/items=[]，不报错；compact 面有界 ≤5 条/每条≤120 字；source 标注 state.lastCompressionSuccess 或回退 state.lastCompression）。F11/R4：breakdown=只读 CONTEXT BREAKDOWN（全量模式含）：tokens=会话日志分类字符统计 + token 估算（chars/4，`estimated:true`）或宿主 tokenMeter 节点值（`estimated:false`），按 tool/text/summaries 给 tokens/chars/share；blocks=压缩块账本（日志块权威记录给 bN→seq；日志不可用 ⇒ state 锚点且 bn:null）；lastDecision=里程碑跳过行或最近压缩锚点行；不可得 ⇒ available:false + reason（⛔ 不伪造）；只读、不写账本/state、不改压缩行为。dev98 T2：currentSessionId=调用方会话（取不到 ⇒ null）；sessions=state.compressionBySession 的 per-session 只读投影（sessionId/at/ok/code/reason/kind/compactionId/shadowedTokenCount/lastSuccessAt/lastFailureAt/current；按 at 降序、cap 20；旧 state 无该键 ⇒ sessions:[]，⛔ 不伪造归属；compact:true 不含这两个字段）。',
  }, {
    pointerDir: workspace === '' ? '' : join(workspace, TRIM_TOOL_OUTPUT_DIR),
    workspace,
    sessionId: sessionIdOf(exec),
    tool: 'superagent_compression_status',
  })
}


export { chainStatusTool, statusTool, compressionStatusTool }
