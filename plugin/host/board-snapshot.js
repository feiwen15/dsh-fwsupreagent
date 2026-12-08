/**
 * board-snapshot.js — 看板快照层（S14 拆分自 board.js）。
 *
 * 承载「行投影 / 等待分类 / 漂移检测 / 活动快照」等**业务规则**：
 *  - 行投影：ticketRow / chainRow / workerRowForBoard / activityLabelOf*
 *  - 分类与漂移：waitKindOf* / pausedReasonLabelOf / chainTaskMetaDriftOf / lifecycleStateOfWorkerRow
 *  - 活动快照：buildActivitySnapshot
 *
 * 拆分口径（S14 R2）：**纯移动**——函数体逐字节原样；唯一改动是被兄弟块引用的内部名字加 `export`。
 * 公开契约不变：`board.js` 仍是聚合根，同名 re-export 这些名字（既有调用方零改动）。
 *
 * 设计约束（继承）：零 `@deepseek-ai/*` import；只 `node:*` + 本地 host 模块；
 * 只读投影（⛔ 不写 state/账本）；原语（isObject/nowOf）单一来源 = board-settings.js。
 *
 * @module dsh-fwsupreagent/host/board-snapshot
 */

import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { plannedRingTotalOf } from './manager-rotation.js'
import { deliveryClassOf, normalizeDeliveryClass } from './ticket-class.js'
import { workerLifecycleStateOf } from './worker-lifecycle.js'
import { activeTasksOf, collectTaskIdentity } from './active-tasks.js'
import { activeHoldsOf, holdsOf } from './selfcheck-quiet.js'
import { createMemoryService, MEMORY_SLOTS } from './memory.js'
import { AGENT_CLEANUP_LIMITS_NOTE, agentsStatsOf } from './agents-cleanup.js'
import { buildAgentsPanelStats } from './agents-panel.js'
import { DEFAULT_GUARD_OPTIONS, GUARD_RULE_IDS } from './guard.js'
import { DEFAULT_ANNOUNCEMENT_PATH, readAnnouncementSnapshot, readWorkspaceAnnouncement } from './announcement.js'
import * as notes from './notes.js'
import * as tickets from './tickets.js'
import * as chains from './chain.js'
import { clearNotices, noticesViewOf } from './notices.js'
import { summarizeEscalations } from './escalation.js'
import { needsAttentionOf } from './needs-attention.js'
import { deliveryStatsOf } from './delivery-stats.js'
import { shortAlertText } from './watchdog-runner.js'
import { buildContextAttributionSnapshot } from './context-attribution.js'
import { compressionViewOf } from './compression-delegation.js'
import { buildBreakdownFromState } from './context-breakdown.js'
import { readMilestoneSkipOf } from './compression-observability.js'
import { normalizeClosureRecord } from './scope-closure.js'
import { pauseAuditViewOf } from './pause-audit.js'
import { installGatePauseMarkersOf, pauseOverlayMarkerOf } from './pause-core.js'
import { deriveScopeView, normalizeScopes, readScopeSourceParsed, workspacePauseReading, workspaceSilentReading } from './scopes.js'
import { SESSION_BADGES_MAX_NODES } from './session-badges.js'
import { PANEL_TIDY_DEFAULT_STALE_DAYS, PANEL_TIDY_EVENT_KIND, PANEL_TIDY_STATE_KEY, chainAttentionKeysOf, panelTidyOf, planPanelTidy, ticketAttentionKeysOf } from './panel-tidy.js'
import { archiveLayerEntries } from './prompt-layers.js'
import { artifactRetentionViewOf } from './artifact-retention.js'
import { SUPERAGENT_DIR, workspaceKeyOf } from './workspace-root.js'
import { isObject, nowOf, perSessionConcurrencyReadingOf, DEFAULT_SETTINGS } from './board-settings.js'
import {
  dayStamp, countBy, chainPauseReasonOf, HOLD_NEXT_RING_PAUSED_REASON, deriveChainNeedsYouReason, deriveTicketNeedsYouReason,
  fromChainStatus, fromTicketStatus, isActiveChainLike, isHumanNeedsYou, isReviewPending,
  isTerminalEquivalentTicket, normalizeChain, normalizeTicket, queuedMarkerProjectionOf, triggerProjectionOf,
} from './status-normalize.js'
import {
  ABANDONED_STATUS, DEGRADED_MARKERS, PANEL_SECTIONS, PANEL_SECTION_LABELS, PAUSE_REASON_LABELS,
  UI_LABELS, chainDisplayOf, scopeItemDisplayOf, scopeItemPersistedDisplayOf, ticketDisplayOf,
} from './state-catalog.js'
import {
  buildChainParentBadgeText, buildChainParentNoteText, buildMetaHintText, buildTaskSummaryScopeText,
  buildTicketsScopeText, chainParentFoldOf,
} from './display-terms.js'

export const MANAGER_PREPARING_STALE_MS = 10 * 60 * 1000

/** 字段缺失时的兼容策略：只有"非空且不同"才丢弃（旧 state 无 workspace 字段 ⇒ 保留）。 */
export function rowBelongsToWorkspace(row, field, workspaceKey) {
  const value = isObject(row) ? row[field] : undefined
  if (typeof value !== 'string' || value.trim() === '') return { keep: true, missing: true }
  const key = workspaceKeyOf(value)
  if (key === '' || workspaceKey === '') return { keep: true, missing: false }
  return { keep: key === workspaceKey, missing: false }
}

/** 设置文件名（workspace 级）。 */
export const BOARD_SCHEMA_VERSION = 1

/** 快照里工单/链的行数上限。 */
export const MAX_SNAPSHOT_ROWS = 200

// ---------------------------------------------------------------------------
// 快照（纯函数）
// ---------------------------------------------------------------------------

/** 早期版本 [任务单 A]：毫秒时间差（无效 ⇒ null）。 */
export function ageMsOf(value, nowMs) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
  if (!Number.isFinite(ms) || !Number.isFinite(nowMs)) return null
  return Math.max(0, nowMs - ms)
}

/** 早期版本 [任务单 A]：取多个 ISO 时间里最新的一个（全空 ⇒ null）。 */
export function latestIso(values) {
  let best = null
  let bestMs = Number.NEGATIVE_INFINITY
  for (const value of values) {
    const ms = typeof value === 'number' ? value : Date.parse(String(value ?? ''))
    if (!Number.isFinite(ms)) continue
    if (ms > bestMs) {
      bestMs = ms
      best = typeof value === 'string' ? value : new Date(ms).toISOString()
    }
  }
  return best
}

/**
 * 早期版本 [任务单 A]：工单行的活动标签（客户端徽标数据源；口径与 activity 判定一致）。
 * `executor-running`/`manager-preparing`/`awaiting-review`/`queued`/`needs-you`/`idle`
 */
/**
 * 早期版本 / F9-D R1：**worker 行生命周期五态**（单一派生消费点）。
 *  - 优先 `publicRecord.lifecycleState`（`workers.listWorkers()` 已由 `workerLifecycleStateOf` 派生）；
 *  - 旧账本/外部注入的裸行（测试/旧装配）现算同一函数 ⇒ ⛔ 不写第二套映射；
 *  - `row.running === true` 是旧宿主投影别名（publicRecord 已无该字段），保留兼容不丢 active。
 * @param {object} row worker 行
 * @returns {{state:string, reason:string, rawStatus:string}}
 */
export function lifecycleStateOfWorkerRow(row) {
  if (!isObject(row)) return { state: 'lost', reason: 'no-record', rawStatus: '' }
  const state = typeof row.lifecycleState === 'string' ? row.lifecycleState : ''
  if (state !== '') {
    return { state, reason: typeof row.lifecycleReason === 'string' ? row.lifecycleReason : '', rawStatus: typeof row.status === 'string' ? row.status : '' }
  }
  return workerLifecycleStateOf(row)
}

/** worker 行是否「在跑」（生命周期 running；兼容旧 `running:true` 投影）。 */
export function isLiveWorkerRow(row) {
  return isObject(row) && (lifecycleStateOfWorkerRow(row).state === 'running' || row.running === true)
}

export function activityLabelOfTicket(ticket, worker) {
  const view = normalizeTicket(ticket)
  const status = fromTicketStatus(view.status)
  const route = typeof view?.route === 'string' ? view.route : ''
  if (status === 'queued') return 'queued'
  if (status === 'running') return route === 'manager' ? 'manager-preparing' : (isReviewPending(view) ? 'awaiting-review' : 'executor-running')
  if (status === 'needs_you') {
    const reason = deriveTicketNeedsYouReason(view)
    return reason === 'review-pending' ? 'awaiting-review' : 'needs-you'
  }
  if (status === 'paused') return 'paused'
  if (worker !== undefined) return 'executor-running'
  return 'idle'
}

/** 早期版本 [任务单 A]：链行的活动标签（queued/running/paused/needs_you 各有标签；终态=chain-ended）。 */
export function activityLabelOfChain(chain) {
  const view = normalizeChain(chain)
  const status = fromChainStatus(view)
  if (status === 'queued') return 'chain-queued'
  if (status === 'running') return 'chain-running'
  if (status === 'paused') return 'chain-paused'
  if (status === 'needs_you') return 'chain-needs-you'
  return 'chain-ended'
}

/**
 * 早期版本 / 0.6.35 Ring1 A②：链暂停原因的人类可读短标签。
 * `hold-next-ring`（总管 approve 带 holdNextRing）⇒ 「待 lead 放行」；其它原因返回 null
 * （客户端回退渲染 pausedReason 原文，行为不变）。
 */
export function pausedReasonLabelOf(chain) {
  // 早期版本 R7-B2 / R3-F03：派生 = status-normalize#chainPauseReasonOf；文案 = 同一 PAUSE_REASON_LABELS 表
  // （旧自制映射删除；未知原因仍返回 null ⇒ 客户端回退渲染 pausedReason 原文，行为不变）。
  const reason = chainPauseReasonOf(chain)
  // 早期版本 / F9-C R4：原型键不得命中原型表（未命中 ⇒ null，客户端回退原文，行为不变）。
  return (Object.hasOwn(PAUSE_REASON_LABELS, reason) ? PAUSE_REASON_LABELS[reason] : undefined) ?? null
}

/**
 * 早期版本：内部等待 **不进入"哪里需要人"栏**，而是写进行内状态文本。
 * 内部字段 `waitKind`（供 client 文案映射；不对外展示该字段名）：
 *  - `awaiting-review`：review.state=pending ⇒ 「等待总管审阅完成中」；
 *  - `executor-self-fix`：门禁失败后执行者自修/重报 ⇒ 「等待执行者修复完成中」；
 *  - `manager-handling`：链 paused 且 pausedReason=needs_you、链有总管 ⇒ 「等待总管处理完成中」；
 *  - `next-ring`：链 running、当前环票已 done、下一环尚未派发 ⇒ 「等待下一环启动中」；
 *  - `queued`：排队中 ⇒ 「排队中」；
 *  - `null`：非内部等待（needs-user 由 status 判定：needs_you 无审阅/无 owner、failed、blocked_memory）。
 */
export function waitKindOfTicket(ticket, context = {}) {
  const view = normalizeTicket(ticket)
  const status = fromTicketStatus(view.status)
  if (status === 'queued') return 'queued'
  // 早期环2：审阅等待 = 正常进行（running）；review.state=pending ⇒ 内部等待「等总管审阅」。
  // 早期版本 R2-A1：谓词单一来源 = status-normalize#isReviewPending。
  if (status === 'running' && isReviewPending(view)) return 'awaiting-review'
  if (status === 'paused') return 'paused'
  if (status === 'needs_you') {
    if (isReviewPending(view)) return 'awaiting-review'
    const question = typeof view?.pendingDecision?.question === 'string' ? view.pendingDecision.question : ''
    const recommendation = typeof view?.pendingDecision?.recommendation === 'string' ? view.pendingDecision.recommendation : ''
    const gateFix = /门禁|修复|重试|self-fix/i.test(`${question} ${recommendation}`)
    const worker = isObject(context?.workerByTicketId) && typeof view?.id === 'string' ? context.workerByTicketId[view.id] : undefined
    const workerLive = isLiveWorkerRow(worker)
    if (gateFix || workerLive) return 'executor-self-fix'
    const chain = isObject(context?.chainByTicketId) && typeof view?.chainId === 'string' ? context.chainByTicketId[view.chainId] : undefined
    if (isObject(chain) && typeof chain.managerSessionId === 'string' && chain.managerSessionId !== '') return 'manager-handling'
    return null
  }
  if (status === 'done') {
    const chain = isObject(context?.chainByTicketId) && typeof view?.chainId === 'string' ? context.chainByTicketId[view.chainId] : undefined
    if (isObject(chain) && (fromChainStatus(chain) === 'running' || fromChainStatus(chain) === 'queued')) {
      const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
      const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
      if (ticketIds[cursor] === view.id) return 'next-ring'
    }
  }
  return null
}

/**
 * 早期版本 [口径更正] + 早期环2：链行内部等待归因（不进入"哪里需要人"栏）：
 * 链 paused（hold-next-ring/gate 等设计内等待）⇒ 行内展示；needs_you ⇒ 真需人或总管处理。
 */
export function waitKindOfChain(chain) {
  const view = normalizeChain(chain)
  const status = fromChainStatus(view)
  if (status !== 'paused') return null
  const hasManager = typeof view?.managerSessionId === 'string' && view.managerSessionId !== ''
  const rawPausedReason = typeof view?.pausedReason === 'string' ? view.pausedReason : ''
  // 旧账本 paused(needs_you/review-pending) = 总管处理中（内部等待）；安装门/hold-next-ring/用户暂停
  // 是「真需用户或设计内等待」⇒ 不归 manager-handling（安装门必须上 attention 表）。
  if (hasManager && (rawPausedReason === 'needs_you' || rawPausedReason === 'review-pending')) return 'manager-handling'
  return null
}

/**
 * 环票元数据漂移投影（只读）：票面 title/task/delivery/deliveryClass 与所属链任务不一致的字段名。
 *
 * 背景：未动工的环票元数据可随环任务同步；已动工/终态票不再回写票面 ⇒ 看板标「以任务正文为准」。
 * ⛔ 纯函数：不改账本、不参与判定、不新增状态值。
 *
 * @param {object} ticket 原始票行
 * @param {object} [chain] 所属链行（state.chains[id]）
 * @returns {string[]} 漂移字段（空数组=一致/不可比）
 */
export function chainTaskMetaDriftOf(ticket, chain) {
  if (!isObject(ticket) || !isObject(chain)) return []
  const tasks = Array.isArray(chain.tasks) ? chain.tasks : []
  const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
  const index = ticketIds.indexOf(ticket.id)
  const task = index >= 0 ? tasks[index] : undefined
  if (!isObject(task)) return []
  const textValueOf = (value) => (typeof value === 'string' ? value.trim() : '')
  const drift = []
  const taskTitle = textValueOf(task.title) || textValueOf(task.task) || `任务 ${index + 1}`
  if (textValueOf(ticket.title) !== taskTitle) drift.push('title')
  if (textValueOf(ticket.task) !== textValueOf(task.task)) drift.push('task')
  const taskDelivery = textValueOf(task.delivery) || textValueOf(chain.delivery)
  if (textValueOf(ticket.delivery) !== taskDelivery) drift.push('delivery')
  const taskClass = normalizeDeliveryClass(task.deliveryClass) || normalizeDeliveryClass(chain.deliveryClass) || 'A'
  if (deliveryClassOf(ticket) !== taskClass) drift.push('deliveryClass')
  return drift
}

/**
 * 工单摘要（看板行；控制体积）。
 * 早期版本 [任务单 A]：行内自带状态 —— workerSessionId/workerStartedAt/workerAgeMs/workerLastEventAt/
 * lastActivityAt/activityLabel/managerSessionId（来自该会话工作区快照；供客户端行内徽标+点击跳转）。
 * @param {object} ticket
 * @param {{workerByTicketId?: object, chainByTicketId?: object, nowMs?: number}} [context]
 */
export function ticketRow(ticket, context = {}) {
  if (!isObject(ticket)) return null
  const view = normalizeTicket(ticket)
  // 早期版本 / F9-A R2：展示派生单一来源＝state-catalog#ticketDisplayOf（内部仍走
  // status-normalize#ticketDisplayLabel，文案逐字不变；新增 phase/分区供只读分组）。
  const display = ticketDisplayOf(view)
  const reviewState = typeof view.review?.state === 'string' ? view.review.state : null
  const worker = isObject(context?.workerByTicketId) && typeof ticket.id === 'string' ? context.workerByTicketId[ticket.id] : undefined
  const chain = isObject(context?.chainByTicketId) && typeof ticket.chainId === 'string' ? context.chainByTicketId[ticket.chainId] : undefined
  // 票面 vs 环任务元数据漂移（只读提示；无漂移 ⇒ 不出现新键）。
  const metaDrift = chainTaskMetaDriftOf(ticket, chain)
  const nowMs = Number.isFinite(context?.nowMs) ? context.nowMs : Date.now()
  // 早期版本 A5/7 D3：queued 标记读侧归一（**单一来源** =
  // status-normalize.js#queuedMarkerProjectionOf，与 tools-main#ticket_show 共用）；只对归一后
  // status=queued 展示，终态/历史残留不展示（账本原值保留；写侧清理见 dispatch-reliability#clearQueuedMarkerOf）。
  const queuedMarkers = queuedMarkerProjectionOf(ticket)
  // 早期版本 A6/7 C1：queued/running 的**上一 attempt 残留摘要**
  // 不得显示为当前结果（数据层单一来源 = tickets.js#isStaleResult；本处只读投影，⛔ 不改账本）。
  // 正常路径（D8 迁移后）本就没有旧 summary；仅 legacy/边界残留行会被隐藏并标 `summaryStale`。
  const resultSummaryStale = tickets.isStaleResult(view) === true
  // 早期环4 [design-card §E.3-②]：任务身份标记（client 工单模块据此把环票/链父单折叠出独立任务列表，
  // 只在链行展开可见）。context.taskIdentity 缺省（单行直调/旧集成）⇒ 用行内字段保守判定。
  const identity = context?.taskIdentity
  const converted = isObject(view.convertedToChain) && typeof view.convertedToChain.chainId === 'string' && view.convertedToChain.chainId !== ''
  const ringTicket = typeof identity?.isRingTicket === 'function'
    ? identity.isRingTicket(ticket)
    : (typeof ticket.chainId === 'string' && ticket.chainId !== '')
  const chainParent = typeof identity?.isChainParent === 'function' ? identity.isChainParent(ticket) : converted
  return {
    id: view.id,
    title: view.title,
    status: view.status,
    // 早期环4 [D.3/E]：已转化溯源标记 + 任务身份（只读展示/去重口径；⛔ 不与工单表混算任务）。
    ringTicket,
    chainParent,
    ...(converted ? { convertedToChain: { ...view.convertedToChain } } : {}),
    // 早期环2：六态派生字段（看板/客户端按 needs_you+reason 显示；old status 不丢证据 legacyStatus）。
    displayLabel: display.label,
    // 早期版本 / F9-A R2：只读分区/相位（state-catalog 派生；⛔ 不新增交互、
    // 不改六态/账本；旧消费方忽略未知字段 ⇒ 行为不变）。
    panelSection: PANEL_SECTIONS.TICKETS,
    displayPhase: display.phase,
    displayKnown: display.known,
    // 早期版本 chainA-r2 / A2：
    // 工单**触发态只读投影**（建票=triggered 已触发 / running=inProgress 进行中 / 排队=queued 已触发·排队中；
    // paused/needs_you 不误报进行中；终态 phase=null 不误报）。派生单一来源＝status-normalize#triggerProjectionOf，
    // 本行只接线；client 只渲染该投影（⛔ 不二次派生）。⛔ 不写账本、不改六态。
    trigger: triggerProjectionOf(view),
    ...(view.status === 'needs_you' ? { needsYouReason: view.needsYouReason } : {}),
    ...(view.status === 'paused' ? { pauseReason: view.pauseReason ?? null } : {}),
    // 早期环3：暂停前状态 + 在飞暂停请求（看板行内可见；
    // pauseRequestedAt 非空 ⇒ 「暂停中（等当前步跑完）」）。
    ...(typeof view.pausedFrom === 'string' && view.pausedFrom !== '' ? { pausedFrom: view.pausedFrom } : {}),
    pauseRequestedAt: isObject(view.pauseRequested) && typeof view.pauseRequested.at === 'string' ? view.pauseRequested.at : null,
    // 早期环4：该票处于 pending-audit（只冻结新派发）的只读标记（null=无）。
    pauseAuditPending: isObject(ticket.pauseAuditPending) && typeof ticket.pauseAuditPending.auditId === 'string'
      ? { auditId: ticket.pauseAuditPending.auditId, at: typeof ticket.pauseAuditPending.at === 'string' ? ticket.pauseAuditPending.at : null }
      : null,
    ...(typeof view.legacyStatus === 'string' ? { legacyStatus: view.legacyStatus } : {}),
    // 早期版本 / F9-C R2：废弃票只读标记（badge/默认折叠区数据源；
    // ⛔ 不改六态/账本；未废弃行不出现该键 ⇒ 旧行形状逐字不变）。
    ...(view.status === 'abandoned' ? { abandoned: true } : {}),
    route: ticket.route,
    // 环 10：票类型分级上板可见（类A 缺省不出现该键 ⇒ 旧行形状不变；
    // 类B/C 的 evidence/tests 豁免与类C 免审在审计事件里另有 gate/*-exempt、review/auto-approved）。
    ...(typeof view.deliveryClass === 'string' && view.deliveryClass !== '' ? { deliveryClass: view.deliveryClass } : {}),
    // 环票元数据漂移（只读展示；未动工票会随 edit 同步，已动工/终态票不同步 ⇒ 提示以任务正文为准）。
    ...(metaDrift.length > 0
      ? { taskMetaDrift: metaDrift, titleStale: metaDrift.includes('title'), metaHint: '环任务元数据已更新而票面未同步：以任务正文为准' }
      : {}),
    originSessionId: ticket.originSessionId ?? null,
    chainId: ticket.chainId ?? null,
    createdAt: ticket.createdAt ?? null,
    updatedAt: ticket.updatedAt ?? null,
    endedAt: ticket.endedAt ?? null,
    attempts: Array.isArray(ticket.attempts) ? ticket.attempts.length : 0,
    summary: resultSummaryStale ? null : (typeof ticket.result?.summary === 'string' ? ticket.result.summary.slice(0, 300) : null),
    ...(resultSummaryStale ? { summaryStale: true } : {}),
    error: typeof ticket.error === 'string' ? ticket.error.slice(0, 300) : null,
    // 早期版本 C4/C5：queued 原因/时间上板可见（manager-spawn-required / manager-face-unavailable /
    // manager-archived / manager-dispatch-pending / concurrency-deferred；不再只有 trace）。
    // 早期版本 A5/7 D3：**只对 status=queued 投影**——终态/历史残留行
    // （早期版本 A7 实测 45 条：41 done + 4 stopped；均带旧 queuedReason/queuedAt，属派发成功清理（早期版本 R4
    // `dispatch-reliability#clearQueuedMarkerOf`）落地前的历史账本）不再在看板显示过时「等建总管/等槽位」原因。
    // 账本原值不改写（写侧清理保留），仅展示层归一；非 queued 行保留字段形状（null），不破坏旧消费方。
    queuedReason: queuedMarkers.queuedReason,
    queuedAt: queuedMarkers.queuedAt,
    pendingQuestion: typeof ticket.pendingDecision?.question === 'string' ? ticket.pendingDecision.question.slice(0, 300) : null,
    noteCount: Array.isArray(ticket.notes) ? ticket.notes.length : 0,
    hasEvidence: Array.isArray(ticket.evidence) ? ticket.evidence.length : 0,
    // 早期版本：needs_you 期间区分"待总管审阅（review pending）"与"需要你"——
    // 审阅 pending 是等总管，不是需要人；看板 attention 不计入、状态显示「待总管审阅」。
    // 早期环2（lead 裁定 7）：审阅等待=running + review.state=pending（预期等待，不计需要人）。
    reviewState,
    needsReview: isReviewPending(view) && ['running', 'needs_you'].includes(view.status),
    // 早期环6 A1：审阅决策审计可回放字段（只读投影；来自 ticket.review，
    // 与 events.jsonl `review/approved|rejected` 同源）——打回次数/打回原因/裁决时间/审阅人。
    reviewRejectCount: Number.isInteger(ticket.review?.rejectCount) ? ticket.review.rejectCount : 0,
    reviewDecision: typeof ticket.review?.state === 'string' && ticket.review.state !== '' ? ticket.review.state : null,
    // 2026-12-02 事故补漏 B：stopped 票「只存档不推进」的档案标记（review.archived=true；
    // state=approved-archived|rejected-archived 只读投影 ⇒ 看板可与真通过/真打回区分，⛔ 不误计「已通过」）。
    reviewArchived: ticket.review?.archived === true,
    reviewArchivedTicketStatus: ticket.review?.archived === true && typeof ticket.review?.archivedTicketStatus === 'string' ? ticket.review.archivedTicketStatus : null,
    reviewNote: typeof ticket.review?.note === 'string' && ticket.review.note !== '' ? ticket.review.note.slice(0, 200) : null,
    reviewDecidedAt: typeof ticket.review?.decidedAt === 'string' && ticket.review.decidedAt !== '' ? ticket.review.decidedAt : null,
    reviewReviewerSessionId: typeof ticket.review?.reviewerSessionId === 'string' && ticket.review.reviewerSessionId !== '' ? ticket.review.reviewerSessionId : null,
    // 早期版本 [任务单 A]：行内活动状态 + 会话标识（点击跳转/复制用）。
    workerSessionId: worker !== undefined
      ? (typeof worker.sessionId === 'string' ? worker.sessionId : null)
      : (typeof ticket.workerSessionId === 'string' ? ticket.workerSessionId : null),
    workerStartedAt: worker !== undefined && typeof worker.startedAt === 'string' ? worker.startedAt : null,
    workerAgeMs: worker !== undefined && typeof worker.startedAt === 'string' ? ageMsOf(worker.startedAt, nowMs) : null,
    workerLastEventAt: worker !== undefined && typeof worker.lastEventAt === 'string' ? worker.lastEventAt : null,
    lastActivityAt: latestIso([ticket.updatedAt, worker?.lastEventAt, ticket.pendingDecision?.at, ticket.flow?.reportedAt]),
    activityLabel: activityLabelOfTicket(ticket, worker),
    // 早期版本 [口径更正]：内部等待字段 waitKind（不进入"哪里需要人"栏；client 映射为「等待xx完成中」）。
    waitKind: waitKindOfTicket(ticket, context),
    // 早期版本 [A]：冷唤醒失败标记（看板 attention：秘书/用户介入；真实需要人）。
    wakeBlocked: isObject(ticket.flow?.wakeBlocked)
      ? {
        key: ticket.flow.wakeBlocked.key ?? null,
        code: ticket.flow.wakeBlocked.code ?? null,
        target: ticket.flow.wakeBlocked.target ?? null,
        at: ticket.flow.wakeBlocked.at ?? null,
        attempts: Number.isFinite(ticket.flow.wakeBlocked.attempts) ? ticket.flow.wakeBlocked.attempts : null,
      }
      : null,
    managerSessionId: typeof ticket.managerSessionId === 'string' && ticket.managerSessionId !== ''
      ? ticket.managerSessionId
      : (isObject(chain) && typeof chain.managerSessionId === 'string' && chain.managerSessionId !== '' ? chain.managerSessionId : null),
  }
}

/**
 * 链摘要。
 * 早期版本 [任务单 A]：行内自带状态 —— managerSessionId/currentTicketId/currentWorkerSessionId/
 * currentWorkerStartedAt/currentWorkerAgeMs/activityLabel（供客户端行内显示+点击跳转）。
 * @param {object} chain
 * @param {{ticketMap?: object, workerByTicketId?: object, nowMs?: number}} [context]
 */
export function chainRow(chain, context = {}) {
  if (!isObject(chain)) return null
  const view = normalizeChain(chain)
  // 早期版本 / F9-A R2：展示派生单一来源＝state-catalog#chainDisplayOf（内部仍走
  // status-normalize#chainDisplayLabel，文案逐字不变；新增 phase/分区供只读分组）。
  const display = chainDisplayOf(view)
  const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
  const tasks = Array.isArray(chain.tasks) ? chain.tasks : []
  const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
  const currentTask = tasks[cursor]
  const plan = isObject(chain.plan)
    ? { file: chain.plan.file ?? null, mode: chain.plan.mode ?? null, totalSteps: chain.plan.totalSteps ?? tasks.length, hash: chain.plan.hash ?? null }
    : null
  const currentTicketId = ticketIds[chain.cursor ?? 0] ?? null
  const worker = isObject(context?.workerByTicketId) && typeof currentTicketId === 'string' ? context.workerByTicketId[currentTicketId] : undefined
  const nowMs = Number.isFinite(context?.nowMs) ? context.nowMs : Date.now()
  // 早期版本：逐环计划明细 + 进度用**计划环数**。
  // 只读复用 chain.tasks/ticketIds/currentStep/installGate（不新增后端机制）；ticket 明细来自 state.tickets。
  const ticketMap = isObject(context?.ticketMap) ? context.ticketMap : {}
  const gateLite = typeof chains.installGateLite === 'function' ? chains.installGateLite(chain) : (isObject(chain.installGate) ? chain.installGate : null)
  const tasksDetail = tasks.map((task, index) => {
    const taskTicketId = typeof ticketIds[index] === 'string' && ticketIds[index] !== '' ? ticketIds[index] : null
    const ticket = taskTicketId !== null && isObject(ticketMap[taskTicketId]) ? ticketMap[taskTicketId] : undefined
    const taskWorker = taskTicketId !== null && isObject(context?.workerByTicketId) ? context.workerByTicketId[taskTicketId] : undefined
    const gateForRound = gateLite !== null && taskTicketId !== null && gateLite.ticketId === taskTicketId ? gateLite : null
    let roundStatus = 'pending'
    if (gateForRound !== null && gateForRound.state === 'pending') roundStatus = 'awaiting-install-approval'
    else if (ticket !== undefined && typeof ticket.status === 'string' && ticket.status !== '') {
      const ticketView = normalizeTicket(ticket)
      roundStatus = ticketView.status
      if (ticketView.status === 'needs_you' && ticketView.needsYouReason !== undefined) roundStatus = `${ticketView.status}(${ticketView.needsYouReason})`
    }
    // 早期版本 A6/7 C1：逐环交付摘要同样过滤**上一 attempt 残留**
    // （数据层单一来源 = tickets.js#isStaleResult）。旧账本 queued/running 残留行 ⇒ 不显示旧摘要 + 标 stale。
    const deliverySummaryStale = ticket !== undefined && tickets.isStaleResult(ticket) === true
    const summary = ticket !== undefined && deliverySummaryStale !== true && typeof ticket.result?.summary === 'string'
      ? ticket.result.summary.slice(0, 300)
      : null
    return {
      index: index + 1,
      title: typeof task?.title === 'string' ? task.title : (ticket !== undefined && typeof ticket.title === 'string' ? ticket.title : null),
      status: roundStatus,
      ticketId: taskTicketId,
      workerSessionId: taskWorker !== undefined && typeof taskWorker.sessionId === 'string'
        ? taskWorker.sessionId
        : (ticket !== undefined && typeof ticket.workerSessionId === 'string' ? ticket.workerSessionId : null),
      startedAt: ticket !== undefined ? (ticket.createdAt ?? taskWorker?.startedAt ?? null) : null,
      endedAt: ticket !== undefined && typeof ticket.endedAt === 'string' ? ticket.endedAt : null,
      deliverySummary: summary,
      ...(deliverySummaryStale ? { deliverySummaryStale: true } : {}),
      gate: gateForRound,
    }
  })
  // 2026-12-03 补漏 P2：总数改复用单一来源 `plannedRingTotalOf`（与 chain_status 同源；
  // 原实现直接取 tasks.length 属第二套实现，旧链/异常链下可能与 chain_status 不一致）。
  const plannedTotal = plannedRingTotalOf(chain)
  const doneRounds = ticketIds.filter((id) => isObject(ticketMap[id]) && fromTicketStatus(ticketMap[id].status) === 'done').length
  // 链级元数据漂移（逐环票面 vs 环任务）：只读提示；无漂移 ⇒ 不出现新键。
  const ringMetaDrift = ticketIds
    .map((taskTicketId, index) => {
      const ticket = typeof taskTicketId === 'string' && isObject(ticketMap[taskTicketId]) ? ticketMap[taskTicketId] : undefined
      if (ticket === undefined) return null
      const drift = chainTaskMetaDriftOf(ticket, chain)
      return drift.length > 0 ? { ring: index + 1, ticketId: ticket.id, fields: drift } : null
    })
    .filter((row) => row !== null)
  const cursorNumber = Number.isInteger(chain.cursor) ? chain.cursor : 0
  const roundProgress = {
    // 进度一律用计划环数（0/2 而不是按需建票的 0/1；任务卡明确要求）。
    cursor: Math.min(cursorNumber + 1, Math.max(plannedTotal, 1)),
    total: plannedTotal,
    remaining: Math.max(0, plannedTotal - (cursorNumber + 1)),
    done: doneRounds,
  }
  /**
   * 早期版本 C11：per-ticket 环总管列表上板。
   * 看板不再只写旧 `chain.managerSessionId`：`managerRings[]` 全量环列表 + 当前环总管优先作为
   * `managerSessionId`（兼容字段保留，行内跳转/徽标用当前环）。
   */
  const managerRings = (() => {
    const rows = Array.isArray(chain.managers) ? chain.managers.filter(isObject) : []
    return rows
      .map((row) => ({
        ring: Number.isInteger(row.ring) ? row.ring : 0,
        sessionId: typeof row.sessionId === 'string' && row.sessionId !== '' ? row.sessionId : null,
        name: typeof row.name === 'string' && row.name !== '' ? row.name : null,
        registeredAt: typeof row.registeredAt === 'string' ? row.registeredAt : null,
        archivedAt: typeof row.archivedAt === 'string' ? row.archivedAt : null,
      }))
      .filter((row) => row.ring > 0 && row.sessionId !== null)
      .sort((left, right) => left.ring - right.ring)
  })()
  const currentRingManager = managerRings.find((row) => row.ring === cursorNumber + 1 && row.archivedAt === null)
  const currentManagerSessionId = currentRingManager !== undefined
    ? currentRingManager.sessionId
    : (typeof chain.managerSessionId === 'string' && chain.managerSessionId !== '' ? chain.managerSessionId : null)
  const currentManagerName = currentRingManager?.name
    ?? (typeof chain.managerName === 'string' ? chain.managerName : null)
  return {
    id: view.id,
    title: view.title,
    status: view.status,
    // 早期环2：六态派生字段（paused reason / needs_you reason / 显示文案）。
    displayLabel: display.label,
    // 早期版本 / F9-A R2：只读分区/相位（state-catalog 派生；⛔ 不改六态/账本）。
    panelSection: PANEL_SECTIONS.CHAINS,
    displayPhase: display.phase,
    displayKnown: display.known,
    ...(view.status === 'needs_you' ? { needsYouReason: view.needsYouReason } : {}),
    ...(typeof view.pauseReason === 'string' ? { pauseReason: view.pauseReason } : {}),
    // 早期环3 [design-card §C.8]：链行暴露暂停前状态（客户端可显示「已暂停（保留原运行状态）」）。
    ...(typeof view.pausedFrom === 'string' && view.pausedFrom !== '' ? { pausedFrom: view.pausedFrom } : {}),
    ...(isObject(view.pauseOverlay) ? { pauseOverlay: { ...view.pauseOverlay } } : {}),
    // 早期环4：该链处于 pending-audit（只冻结新派发/新环）的只读标记（null=无）。
    pauseAuditPending: isObject(chain.pauseAuditPending) && typeof chain.pauseAuditPending.auditId === 'string'
      ? { auditId: chain.pauseAuditPending.auditId, at: typeof chain.pauseAuditPending.at === 'string' ? chain.pauseAuditPending.at : null }
      : null,
    ...(typeof view.legacyStatus === 'string' ? { legacyStatus: view.legacyStatus } : {}),
    // 早期版本 / F9-C R2：废弃链只读标记（同票行；仅命中时出现 ⇒ 旧行形状不变）。
    ...(view.status === 'abandoned' ? { abandoned: true } : {}),
    cursor: chain.cursor,
    // 早期环4（R3 附注①）：环进度一律按**计划环数**（`chain.tasks`）——
    // lazy 建票时 `ticketIds.length` 只到当前环（旧实现显示「3/3」而账本 progress.total=8）。
    ticketCount: Math.max(ticketIds.length, tasks.length),
    ticketIds,
    currentTicketId,
    // 早期版本 [任务单 A]：链行活动状态 + 总管/当前执行者会话标识（点击跳转/复制用）。
    // 早期版本 C11：per-ticket 时优先当前环总管；managerRings 全量环列表（报告/看板不只写旧 managerSessionId）。
    managerSessionId: currentManagerSessionId,
    managerName: currentManagerName,
    managerRings,
    currentRingManager: currentRingManager ?? null,
    currentWorkerSessionId: worker !== undefined && typeof worker.sessionId === 'string' ? worker.sessionId : null,
    currentWorkerStartedAt: worker !== undefined && typeof worker.startedAt === 'string' ? worker.startedAt : null,
    currentWorkerAgeMs: worker !== undefined && typeof worker.startedAt === 'string' ? ageMsOf(worker.startedAt, nowMs) : null,
    activityLabel: activityLabelOfChain(chain),
    // 早期版本：安装审批门 lite（state/requestedAt/ticketId/version/sha16/批准人；
    // 不塞 request 大对象；无 gate ⇒ null）。
    installGate: typeof chains.installGateLite === 'function' ? chains.installGateLite(chain) : (isObject(chain.installGate) ? chain.installGate : null),
    // 早期版本 [口径更正]：链行内部等待字段 waitKind（paused+needs_you+有总管 ⇒ manager-handling）。
    waitKind: waitKindOfChain(chain),
    // 早期版本 [A]：冷唤醒失败标记（看板 attention：秘书/用户介入）。
    wakeBlocked: isObject(chain.wakeBlocked)
      ? {
        key: chain.wakeBlocked.key ?? null,
        code: chain.wakeBlocked.code ?? null,
        target: chain.wakeBlocked.target ?? null,
        at: chain.wakeBlocked.at ?? null,
        attempts: Number.isFinite(chain.wakeBlocked.attempts) ? chain.wakeBlocked.attempts : null,
      }
      : null,
    plan,
    currentStep: currentTask === undefined
      ? null
      : {
        index: cursor + 1,
        total: tasks.length,
        title: currentTask.title ?? null,
        source: isObject(currentTask.source) ? { ...currentTask.source } : null,
      },
    // 早期版本：链可展开数据（逐环明细 + 计划环数进度；默认收起由客户端控制）。
    tasks: tasksDetail,
    // R5 / G3a（概念收敛·展示层）：**任务链父单折叠**的唯一读侧投影（只读、不改计数、不加 state 字段）。
    // 父单指针存在 ⇒ `{ticketId, fold:'chain', listed:false}`：父单不面向用户单列，折进本链卡片；
    // 无父单指针 ⇒ 该键**不出现**（旧服务端/旧账本回退逐字不变）。display/badge 为对外文案（单一来源=display-terms）。
    // ⚠ 只是展示结构标记：`activeTasks`/`counts` 一律仍由 active-tasks.js 单点计算（父单不计入）。
    ...(chainParentFoldOf(chain) !== undefined
      ? {
        parent: {
          ...chainParentFoldOf(chain),
          badge: buildChainParentBadgeText(),
          display: buildChainParentNoteText(),
        },
      }
      : {}),
    // 环票元数据漂移（只读展示）：已动工/终态票不再回写票面 ⇒ 审阅提示以任务正文为准。
    // R5 / G3a：显示文案改用对外三词（「执行单元」；键名 `metaHint`/`ringMetaDrift` 保留，⛔ 不改 API）。
    ...(ringMetaDrift.length > 0
      ? {
        ringMetaDrift,
        metaHint: buildMetaHintText(),
      }
      : {}),
    progress: roundProgress,
    // 早期版本：收起状态下也可见的暂停原因（awaiting-install-approval / interrupted / needs_you / review-pending…）。
    pausedReason: typeof chain.pausedReason === 'string' && chain.pausedReason !== '' ? chain.pausedReason : null,
    // 早期版本 / 0.6.35 Ring1 A②：pausedReason 的人类可读短标签
    // （hold-next-ring ⇒ 「待 lead 放行」；客户端优先渲染该字段，其它原因仍回退 pausedReason 原文）。
    pausedReasonLabel: pausedReasonLabelOf(chain),
    // 早期版本：展开区底部关键字段（cleanup lite 单列）。
    cleanupLite: isObject(chain.cleanup)
      ? {
        at: typeof chain.cleanup.at === 'string' ? chain.cleanup.at : null,
        compression: chain.cleanup.compression?.result ?? null,
      }
      : null,
    boundaryCompressions: Array.isArray(chain.boundaryCompression?.records) ? chain.boundaryCompression.records.length : 0,
    // 早期版本：压缩确认真实化 ⇒ 看板链行可见（confirmed/mode/result/fallback/reason）。
    // 只读快照；旧链无 managerMemory ⇒ null（不改既有字段语义、不动 client.js）。
    compression: isObject(chain.managerMemory?.compression) ? { ...chain.managerMemory.compression } : null,
    // 早期版本 [C·真机缺陷]：清理时压缩失败可见（看板链行提示；不阻断链）。
    compressionResult: typeof chain.cleanup?.compression?.result === 'string' ? chain.cleanup.compression.result : null,
    compressionFailed: chain.cleanup?.compression?.result === 'failed',
    compressionError: isObject(chain.cleanup?.compression?.error)
      ? {
        code: typeof chain.cleanup.compression.error.code === 'string' ? chain.cleanup.compression.error.code : null,
        message: typeof chain.cleanup.compression.error.message === 'string' ? chain.cleanup.compression.error.message.slice(0, 300) : null,
      }
      : null,
    compressionObservability: isObject(chain.cleanup?.compressionObservability) ? { ...chain.cleanup.compressionObservability } : null,
    // 早期版本 / F9-E E2：链行不再下发 followups 计数/明细（面板「推荐待办」区已退役；旧账本仅工具只读）。
    updatedAt: chain.updatedAt ?? null,
  }
}

/**
 * 早期版本：**看板活动心跳**（纯函数；供 buildBoardSnapshot/单测）。
 *
 * 用户诉求："我没法判断你是否在跑" ⇒ 看板顶部状态条需要"运行中/空闲 + 链第几环 + 执行者已运行多久 + 最后活动"。
 *
 * 早期版本：补全"在跑"判定 —— 原判定只看 running/paused 链 + workers.active，
 * 漏了 **route=manager 的 running 票（总管准备/建链期）**与任何 running/queued 票（worker 记录尚未落）；
 * 现场表现为"总管正被冷唤醒建链，看板却显示空闲"。现在 active 票也算 running，并新增
 * `tickets/managers/phase` 供客户端显示「总管准备中」。
 *
 * @param {object} state storage.readState() 结果
 * @param {object[]} chainRows 链行快照
 * @param {object[]} workerRows workers.listWorkers() 行
 * @param {{now?:Date, lastEventAt?:string|null, heartbeatAt?:string|null, reviewPending?:number, needsUser?:number,
 *   longRuns?:{active?:number, rows?:object[], jobsAvailable?:boolean, degraded?:boolean}}} [options]
 *   `longRuns` = 长跑可见性 R1 的只读预读结果（index.js provider 注入；缺失/空 ⇒ 返回体不出现该字段）
 * @returns {{state:'running'|'idle', phase:'manager-preparing'|'chain-running'|'executor-running'|'idle',
 *   chains:object[], workers:{active:number, rows:object[]},
 *   tickets:{active:number, rows:object[]}, managers:{preparing:number, rows:object[]},
 *   lastEventAt:string|null, heartbeatAt:string|null, generatedAt:string, reviewPending:number, needsUser:number,
 *   longRuns?:{active:number, rows:object[], jobsAvailable:boolean, degraded?:boolean}}}
 */
export function buildActivitySnapshot(state, chainRows, workerRows, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date()
  const nowMs = now.getTime()
  const chains = (Array.isArray(chainRows) ? chainRows : [])
    .filter((chain) => isObject(chain) && ['queued', 'running', 'paused', 'needs_you'].includes(fromChainStatus(chain)))
    .map((chain) => {
      const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
      const tasks = Array.isArray(chain.tasks) ? chain.tasks : []
      const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
      // 早期环4（R3 附注①）：环进度用**计划环数**（lazy 建票时 ticketIds 只到当前环）。
      const ticketCount = Math.max(ticketIds.length, tasks.length)
      const currentTicketId = ticketIds[cursor] ?? null
      return {
        id: chain.id ?? null,
        title: typeof chain.title === 'string' ? chain.title : '',
        status: chain.status,
        cursor,
        ticketCount,
        currentTicketId,
        currentStep: ticketCount > 0 ? `${Math.min(cursor + 1, ticketCount)}/${ticketCount}` : null,
      }
    })
  const activeRows = (Array.isArray(workerRows) ? workerRows : []).filter((row) => isLiveWorkerRow(row))
  const workers = {
    active: activeRows.length,
    rows: activeRows.slice(0, 20).map((row) => ({
      ticketId: row.ticketId ?? null,
      sessionId: row.sessionId ?? null,
      status: row.status ?? null,
      startedAt: row.startedAt ?? null,
      lastEventAt: row.lastEventAt ?? null,
      lastEventType: row.lastEventType ?? null,
      chainId: row.chainId ?? null,
    })),
  }
  // 早期版本 [任务单 A]：running/queued 票（含 route=manager 的总管准备票）也算"在跑"。
  const allTickets = isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
  const ageMsOf = (ticket) => {
    const raw = typeof ticket?.updatedAt === 'string' ? ticket.updatedAt : (typeof ticket?.createdAt === 'string' ? ticket.createdAt : '')
    const ms = Date.parse(raw)
    return Number.isFinite(ms) ? Math.max(0, nowMs - ms) : null
  }
  const activeTickets = allTickets.filter((ticket) => ['running', 'queued', 'paused'].includes(fromTicketStatus(ticket.status)))
  const activeTicketRows = activeTickets
    .slice()
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    .slice(0, 30)
    .map((ticket) => ({
      id: ticket.id ?? null,
      route: ticket.route ?? null,
      status: ticket.status ?? null,
      chainId: ticket.chainId ?? null,
      title: typeof ticket.title === 'string' ? ticket.title : '',
      createdAt: ticket.createdAt ?? null,
      ageMs: ageMsOf(ticket),
    }))
  /**
   * 早期版本：陈旧「总管准备中」修复。
   *
   * ① 链父单排除：`state.chains` 上任何 parent 指针指向的排链工单（`parentAssignmentTicketId` 等）在链存续期
   * 一直是 running ⇒ 旧实现把它当"总管准备中"永久显示（真机  39m+）。这类票不是在建链准备。
   * ② 超时标 stale：其余 running/manager 票超过 `MANAGER_PREPARING_STALE_MS` 未更新 ⇒ `stale:true`
   *    （客户端隐藏或标"可能已过期"；phase/preparing 计数只算非 stale）。
   *
   * 早期环4 [design-card §D.5]：新账本父单在 chainCreated 即已 done（不会被 activeTickets 选中）；
   * 本段保留为**旧账本兜底**（父单 running + 链存活时仍排除），⛔ 不移除（防旧 state 误报）。
   */
  const parentTicketIds = collectTaskIdentity(isObject(state) ? state : {}).parentTicketIds
  const managerCandidates = activeTickets.filter((ticket) => ticket.route === 'manager'
    && fromTicketStatus(ticket.status) === 'running'
    && (typeof ticket.id !== 'string' || !parentTicketIds.has(ticket.id)))
  const managerRows = managerCandidates
    .slice()
    .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))
    .slice(0, 20)
    .map((ticket) => {
      const ageMs = ageMsOf(ticket)
      return {
        id: ticket.id ?? null,
        ticketId: ticket.id ?? null,
        route: 'manager',
        status: ticket.status ?? null,
        title: typeof ticket.title === 'string' ? ticket.title : '',
        createdAt: ticket.createdAt ?? null,
        updatedAt: ticket.updatedAt ?? null,
        ageMs,
        stale: ageMs !== null && ageMs > MANAGER_PREPARING_STALE_MS,
      }
    })
  const preparingRows = managerRows.filter((row) => row.stale !== true)
  // phase 优先级：chain-running（有 actual 链） > manager-preparing（真在准备的总管票） > executor-running > idle。
  const phase = chains.length > 0
    ? 'chain-running'
    : (preparingRows.length > 0
        ? 'manager-preparing'
        : (workers.active > 0 || activeTickets.length > 0 ? 'executor-running' : 'idle'))
  const lastEventAt = typeof options.lastEventAt === 'string' && options.lastEventAt !== '' ? options.lastEventAt : null
  // 顶层执行单元已取消（2026-12-02 用户明话「其余，尤其面板可以删了」）：原
  // `tickets.topLevelActive`（running/queued/paused 票中的顶层票数）整段删除——面板顶层执行单元区已删，
  // 该键无消费者；`tickets.active`/`tickets.rows` 的值逐字不变（⛔ 改既有键语义）。
  const snapshot = {
    // 早期版本：state=running ⇔ 链 running/paused 或 worker 活跃 或 **任 running/queued 票**（含总管准备票）。
    state: chains.length > 0 || workers.active > 0 || activeTickets.length > 0 ? 'running' : 'idle',
    phase,
    chains,
    workers,
    tickets: {
      active: activeTickets.length,
      rows: activeTicketRows,
      // 顶层执行单元已取消（2026-12-02）：原 `topLevelActive` 键已删除（见上方注释）。
    },
    // 早期版本：preparing 只算非 stale；stale 行保留（标 stale，客户端隐藏）；父单已排除。
    managers: {
      preparing: preparingRows.length,
      stale: managerRows.length - preparingRows.length,
      parentExcluded: parentTicketIds.size,
      rows: managerRows,
    },
    lastEventAt,
    heartbeatAt: typeof options.heartbeatAt === 'string' && options.heartbeatAt !== '' ? options.heartbeatAt : null,
    generatedAt: now.toISOString(),
    reviewPending: Number.isInteger(options.reviewPending) && options.reviewPending > 0 ? options.reviewPending : 0,
    needsUser: Number.isInteger(options.needsUser) && options.needsUser > 0 ? options.needsUser : 0,
  }
  // 长跑可见性 R1：活动快照**只增** `longRuns` 只读区（由 index.js provider 的判据结果注入；
  // 无在跑执行证据/旧账本/未接线 ⇒ 该字段不出现 ⇒ 旧 payload 字节零回归）。
  const longRunsOption = isObject(options.longRuns) ? options.longRuns : null
  if (longRunsOption !== null) {
    const rows = (Array.isArray(longRunsOption.rows) ? longRunsOption.rows : []).filter(isObject)
    if (rows.length > 0) {
      snapshot.longRuns = {
        active: Number.isInteger(longRunsOption.active) && longRunsOption.active >= 0 ? longRunsOption.active : rows.length,
        rows: rows.slice(0, 20).map((row) => ({
          id: row.id ?? null,
          state: row.state ?? null,
          command: typeof row.command === 'string' ? row.command : '',
          outputPointer: row.outputPointer ?? null,
          claimedBy: row.claimedBy ?? null,
          injectedTo: row.injectedTo ?? null,
          requestedBy: row.requestedBy ?? null,
          startedAt: row.startedAt ?? null,
          lastProofAt: row.lastProofAt ?? null,
          evidence: row.evidence ?? null,
        })),
        jobsAvailable: longRunsOption.jobsAvailable !== false,
      }
      if (longRunsOption.degraded === true) snapshot.longRuns.degraded = true
    }
  }
  return snapshot
}

/** 早期版本：读 `.superagent/events.jsonl` 最后一条事件时间（只读、尾部 64KB、容错；不创建文件）。 */
export async function readLastEventAt(workspace) {
  try {
    const path = join(workspace, SUPERAGENT_DIR, 'events.jsonl')
    const info = await stat(path)
    if (!info.isFile() || info.size === 0) return null
    const size = Math.min(info.size, 64 * 1024)
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(size)
      await handle.read(buffer, 0, size, info.size - size)
      const lines = buffer.toString('utf8').split('\n').filter((line) => line.trim() !== '')
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        try {
          const row = JSON.parse(lines[index])
          const at = typeof row?.at === 'string' ? row.at : (typeof row?.updatedAt === 'string' ? row.updatedAt : null)
          if (at !== null && at !== '') return at
        } catch {
          /* 尾行可能被截断：继续看上一行 */
        }
      }
      return null
    } finally {
      try { await handle.close() } catch { /* ignore */ }
    }
  } catch {
    return null
  }
}


/** 稳定排序：updatedAt 倒序，再按 id 倒序。 */
export function sortRows(rows, keyOfUpdatedAt) {  return rows
    .slice()
    .sort((a, b) => {
      const at = String(keyOfUpdatedAt(a) ?? '')
      const bt = String(keyOfUpdatedAt(b) ?? '')
      if (at !== bt) return at < bt ? 1 : -1
      return String(b?.id ?? '') < String(a?.id ?? '') ? -1 : 1
    })
}

/**
 * 早期版本：看板 worker 行 —— **已恢复的 lastError 不再显示**。
 * 语义：status=running/idle 表示会话已恢复运转 ⇒ 之前 transient lastError（decoration 未就绪/重试等）
 * 已无意义；只有 error/disposed/settle-error 等非运行态才保留。避免看板对正常 worker 亮过期错误。
 */
export function workerRowForBoard(row) {
  if (!isObject(row)) return row
  const status = typeof row.status === 'string' ? row.status : ''
  const recovered = status === 'running' || status === 'idle'
  // 早期版本 / F9-D R1：行内带五态派生值（单一来源 `workerLifecycleStateOf`；旧行现算）供面板/诊断只读消费。
  const lifecycle = lifecycleStateOfWorkerRow(row)
  return {
    ...row,
    lifecycleState: lifecycle.state,
    lifecycleReason: lifecycle.reason,
    lastError: recovered ? null : (row.lastError ?? null),
  }
}

/**
 * 纯函数：组装看板快照（无 IO；IO 结果都在 deps 里）。
 * @param {object} state storage.readState() 结果（tickets/chains/counters/updatedAt）
 * @param {object} deps `{workspace, workers, memory, guard, settings, now}`
 * @returns {object}
 */
// ---------------------------------------------------------------------------
// 早期版本 / 0.6.40 环2：**独立「授权范围」面板区（只读零写入）**
//
// 口径（唯一权威 = `早期证据目录` §5 + `早期证据目录` §3.12）：
//  - 只读投影：数据来自 `state.scopes`（host/scopes.js 归一化 + 全派生视图）；⛔ 不写 state、不建票；
//  - 每 scope 卡：done/total 进度、ready 项、blocked 项 + 结构化原因、needsUser/hold 项、
// 依赖树箭头文本 + 状态徽标、「可收口」提示（收口门 closure 只读展示）；
//  - 按 workspace 隔离：state 本身 per-workspace；行级防线沿用看板口径（scope 若带
//    `workspaceRoot`/`workspace`/`workspaceDir` 且非本区 ⇒ 丢弃 + trace，绝不跨区展示）；
//  - 只增顶层 `scopes` 区，不动现有工单/链/待裁/安装门区（`BOARD_SCHEMA_VERSION` 不 bump）。
// ---------------------------------------------------------------------------

/** 面板 scopes 卡上限（防失控；超出截断但 total 如实）。 */

export const SCOPE_PANEL_CARDS_CAP = 50
/** 面板单 scope 明细项上限（依赖树/徽标用；完整派生仍由 scope_list 提供）。 */
export const SCOPE_PANEL_ITEMS_CAP = 200

/** scope 行是否属于当前看板 workspace（缺字段 ⇒ 保留，旧 integration 兼容；非空且不符 ⇒ 丢弃）。 */
export function scopeRowWorkspaceVerdict(scope, workspaceKey) {
  if (!isObject(scope) || workspaceKey === '') return { keep: true, field: null, value: null }
  for (const field of ['workspaceRoot', 'workspace', 'workspaceDir']) {
    const value = scope[field]
    if (typeof value !== 'string' || value.trim() === '') continue
    const key = workspaceKeyOf(value)
    if (key === '') continue
    if (key !== workspaceKey) return { keep: false, field, value }
  }
  return { keep: true, field: null, value: null }
}

/**
 * C4 / 2026-12-01（scope 三件套）：**面板只读投影上限**。
 * 面板 = 摘要视图（README/流程口径口径）；完整 acceptance/review 走 `scope_list`（同一账本单源）。
 * 仅局部 display 裁剪（⛔ 不回写账本/不改账本形状）。
 */
const SCOPE_PANEL_SUMMARY_MAX = 600
const SCOPE_PANEL_ACCEPTANCE_ITEMS = 8
const SCOPE_PANEL_ACCEPTANCE_TEXT = 200
const SCOPE_PANEL_REVIEW_CLAIMS = 10
const SCOPE_PANEL_REVIEW_LIST = 5
const SCOPE_PANEL_REVIEW_TEXT = 240

/** 面板 acceptance 摘要投影（有界；非法/空 ⇒ null；未声明字段不出现）。 */
export function panelAcceptanceOf(raw) {
  if (!isObject(raw)) return null
  const out = {}
  for (const field of ['deliverableTypes', 'evidenceTypes', 'reviewChecklist', 'verification']) {
    const list = (Array.isArray(raw[field]) ? raw[field] : [])
      .map((row) => (typeof row === 'string' ? row.trim().slice(0, SCOPE_PANEL_ACCEPTANCE_TEXT) : ''))
      .filter((row) => row !== '')
      .slice(0, SCOPE_PANEL_ACCEPTANCE_ITEMS)
    if (list.length > 0) out[field] = list
  }
  if (typeof raw.deliveryFormat === 'string' && raw.deliveryFormat.trim() !== '') out.deliveryFormat = raw.deliveryFormat.trim().slice(0, SCOPE_PANEL_ACCEPTANCE_TEXT)
  if (typeof raw.frozenAt === 'string' && raw.frozenAt !== '') out.frozenAt = raw.frozenAt
  return Object.keys(out).length > 0 ? out : null
}

/** 面板 Q12 裁决摘要投影（C4；有界；非法/缺 verdict ⇒ null）。 */
export function panelReviewOf(raw) {
  if (!isObject(raw)) return null
  const verdict = typeof raw.verdict === 'string' ? raw.verdict : ''
  if (!['pass', 'conditional', 'fail'].includes(verdict)) return null
  const claims = (Array.isArray(raw.claims) ? raw.claims : []).filter(isObject).slice(0, SCOPE_PANEL_REVIEW_CLAIMS).map((row) => ({
    claim: typeof row.claim === 'string' ? row.claim.slice(0, SCOPE_PANEL_REVIEW_TEXT) : '',
    ok: row.ok === true,
    evidence: (Array.isArray(row.evidence) ? row.evidence : []).filter((ref) => typeof ref === 'string').slice(0, 3).map((ref) => ref.slice(0, SCOPE_PANEL_REVIEW_TEXT)),
  }))
  const pickList = (value) => (Array.isArray(value) ? value : [])
    .filter((row) => typeof row === 'string' && row.trim() !== '')
    .slice(0, SCOPE_PANEL_REVIEW_LIST)
    .map((row) => row.slice(0, SCOPE_PANEL_REVIEW_TEXT))
  const out = {
    verdict,
    ...(typeof raw.decision === 'string' && raw.decision !== '' ? { decision: raw.decision } : {}),
    ...(typeof raw.auditId === 'string' && raw.auditId !== '' ? { auditId: raw.auditId } : {}),
    ...(typeof raw.reviewedAt === 'string' && raw.reviewedAt !== '' ? { reviewedAt: raw.reviewedAt } : {}),
    ...(claims.length === 0 ? {} : { claims }),
  }
  for (const field of ['unimplemented', 'deviations', 'risks', 'leadActions']) {
    const list = pickList(raw[field])
    if (list.length > 0) out[field] = list
  }
  if (typeof raw.reason === 'string' && raw.reason.trim() !== '') out.reason = raw.reason.trim().slice(0, SCOPE_PANEL_REVIEW_TEXT)
  return out
}

/** 单个 scope 的只读卡（进度/分组项/依赖树/徽标/收口门）。 */
export function buildScopeCard(scope, view) {
  const items = Array.isArray(view?.items) ? view.items : []
  const badgeOf = (item) => {
    // 早期版本 / F9-A R2：badge 展示派生单一来源＝state-catalog#scopeItemDisplayOf
    // （8 派生态 + excluded/source-done 展示键；⛔ 不新增状态值/写路径；既有字段原样保留）。
    // 早期版本 / F9-C R2：显式废弃（非 excluded）badge 展示键=abandoned、文案=「已废弃」/相位 hidden
    // （catalog `SCOPE_ITEM_PERSISTED_DISPLAY` 单一来源）；`excluded` 软删优先口径不变（F9-B R3）。
    const abandonedOnly = item?.abandoned === true && item?.excluded !== true
    const display = abandonedOnly ? scopeItemPersistedDisplayOf('abandoned') : scopeItemDisplayOf(item)
    return {
    key: typeof item?.key === 'string' ? item.key : null,
    title: typeof item?.title === 'string' ? item.title : null,
    state: typeof item?.state === 'string' ? item.state : 'unknown',
    // 状态徽标（planned/blocked/ready/running/done/failed/deferred/needsUser；sourceDone 是派生标记非第 9 态）
    badge: item?.excluded === true ? 'excluded' : (abandonedOnly ? ABANDONED_STATUS : (item?.source?.done === true ? 'source-done' : (typeof item?.state === 'string' ? item.state : 'unknown'))),
    reason: typeof item?.reason === 'string' ? item.reason : null,
    reasons: Array.isArray(item?.reasons) ? item.reasons.filter((row) => typeof row === 'string') : [],
    ticketId: typeof item?.ticketId === 'string' ? item.ticketId : null,
    ...(item?.ticket?.status !== undefined ? { ticketStatus: typeof item.ticket.status === 'string' ? item.ticket.status : null } : {}),
    sourceDone: item?.source?.done === true,
    needsReview: item?.source?.needsReview === true,
    // 早期环 V [Q18 ⑩]：按环精确投影的只读徽标文本（`i/total · 环标题`）。
    ...(isObject(item?.ring) && typeof item.ring.text === 'string' && item.ring.text !== '' ? { ring: item.ring.text } : {}),
    // 早期版本 / F9-B R3：v2 持久 state 只读回显（B3 前无该字段 ⇒ 旧输出不变）；
    // 显式废弃项标 abandoned（供「已废弃」折叠区/徽标后续使用；⛔ 不改 8 态展示语义）。
    ...(typeof item?.persistedState === 'string' && item.persistedState !== '' ? { persistedState: item.persistedState } : {}),
    ...(item?.abandoned === true ? { abandoned: true } : {}),
    // 早期环 V [Q14 ③]：软删（excluded）项只读标记（面板灰显；账本保留；30 天后真删）。
    ...(item?.excluded === true ? { excluded: true, droppedAt: typeof item.droppedAt === 'string' ? item.droppedAt : null, droppedReason: typeof item.droppedReason === 'string' ? item.droppedReason : null } : {}),
    // 早期版本 / F9-A R2：只读展示相位/分区（catalog 派生；客户端分组用；⛔ 不改布局）。
    displayPhase: display.phase,
    displayLabel: display.label,
    panelSection: PANEL_SECTIONS.SCOPES,
    }
  }
  const pick = (states) => items.filter((item) => isObject(item) && states.includes(item.state)).map(badgeOf)
  const closure = normalizeClosureRecord(scope?.closure)
  const sourceDrift = isObject(view?.sourceDrift)
    ? {
      available: view.sourceDrift.available === true,
      checked: view.sourceDrift.checked === true,
      changed: view.sourceDrift.changed === true,
      added: Array.isArray(view.sourceDrift.added) ? view.sourceDrift.added.slice(0, 20) : [],
      removed: Array.isArray(view.sourceDrift.removed) ? view.sourceDrift.removed.slice(0, 20) : [],
      needsReview: Array.isArray(view.sourceDrift.needsReview) ? view.sourceDrift.needsReview.slice(0, 20) : [],
      ...(view.sourceDrift.available === false && typeof view.sourceDrift.code === 'string' ? { code: view.sourceDrift.code } : {}),
    }
    : null
  // 早期版本 R4：done 但缺证据的 item 键·只读透出（来源=scopes 视图
  // `evidenceMissingKeys`；命中时才出现 ⇒ 默认输出字节不回归；面板只读渲染，无写路径/不新增 state 字段）。
  const evidenceMissing = Array.isArray(view?.evidenceMissingKeys)
    ? view.evidenceMissingKeys.filter((key) => typeof key === 'string' && key !== '').slice(0, SCOPE_PANEL_ITEMS_CAP)
    : []
  return {
    id: typeof scope?.id === 'string' ? scope.id : null,
    // 早期版本 / F9-A R2：只读分区字段（state-catalog PANEL_SECTIONS；客户端按快照分区分组）。
    panelSection: PANEL_SECTIONS.SCOPES,
    title: typeof view?.title === 'string' ? view.title : null,
    sourcePath: typeof view?.sourcePath === 'string' ? view.sourcePath : '',
    sourceSha256: typeof view?.sourceSha256 === 'string' ? view.sourceSha256 : '',
    // C4 / 2026-12-01（scope 三件套）：scope 摘要 / 验收契约 / 交付物指针 / Q12 收口裁决只读投影
    // （仅声明时出现 ⇒ 旧账本卡片字节不回归；面板为**摘要视图**，完整值走 scope_list 同源账本）。
    ...(typeof view?.summary === 'string' && view.summary !== '' ? { summary: view.summary.slice(0, SCOPE_PANEL_SUMMARY_MAX) } : {}),
    ...(isObject(view?.acceptance) && panelAcceptanceOf(view.acceptance) !== null ? { acceptance: panelAcceptanceOf(view.acceptance) } : {}),
    ...(isObject(view?.deliverable) && typeof view.deliverable.path === 'string' && view.deliverable.path !== ''
      ? {
        deliverable: {
          path: view.deliverable.path.slice(0, SCOPE_PANEL_REVIEW_TEXT),
          ...(typeof view.deliverable.sha256 === 'string' && view.deliverable.sha256 !== '' ? { sha256: view.deliverable.sha256 } : {}),
          ...(Number.isInteger(view.deliverable.bytes) ? { bytes: view.deliverable.bytes } : {}),
        },
      }
      : {}),
    ...(isObject(view?.review) && panelReviewOf(view.review) !== null ? { review: panelReviewOf(view.review) } : {}),
    // N-4 R2：scope 单一负责会话（仅命中时出现 ⇒ 旧账本卡片字节不回归；客户端用 shortSessionId 切短号展示）。
    ...(typeof view?.leadSessionId === 'string' && view.leadSessionId !== '' ? { leadSessionId: view.leadSessionId } : {}),
    archived: view?.archived === true,
    createdAt: typeof view?.createdAt === 'string' ? view.createdAt : null,
    updatedAt: typeof view?.updatedAt === 'string' ? view.updatedAt : null,
    progress: isObject(view?.progress) ? { ...view.progress } : { total: 0, done: 0, ratio: 0, text: '0/0' },
    counts: isObject(view?.counts) ? { ...view.counts } : {},
    ready: pick(['ready']),
    blocked: pick(['blocked']),
    needsUser: pick(['needsUser']),
    deferred: pick(['deferred']),
    failed: pick(['failed']),
    running: pick(['running']),
    planned: pick(['planned']),
    // 早期环 V [Q14 ③]：软删（excluded）项单列（面板灰显/只读；不勾销/非阻断/可回捞；仅命中时出现）。
    ...(items.some((item) => isObject(item) && item.excluded === true)
      ? { excluded: items.filter((item) => isObject(item) && item.excluded === true).map(badgeOf), excludedCount: items.filter((item) => isObject(item) && item.excluded === true).length }
      : {}),
    // 早期版本 / F9-B R3：显式废弃（abandoned，非 excluded 软删）项单列只读（面板「已废弃」折叠区数据源；
    // 仅命中时出现 ⇒ 旧账本卡片字节不回归；非阻断收口/不可 release）。
    ...(items.some((item) => isObject(item) && item.abandoned === true && item.excluded !== true)
      ? {
        abandoned: items.filter((item) => isObject(item) && item.abandoned === true && item.excluded !== true).map(badgeOf),
        abandonedCount: items.filter((item) => isObject(item) && item.abandoned === true && item.excluded !== true).length,
      }
      : {}),
    // 依赖树：箭头文本（`A4 → A5 → A6 → {A7, B3 → B4, C3}`）+ 逐行状态徽标。
    dependencyText: typeof view?.dependencyText === 'string' ? view.dependencyText : '',
    dependencyTree: (Array.isArray(view?.dependencyTree) ? view.dependencyTree : []).slice(0, SCOPE_PANEL_ITEMS_CAP).map((row) => ({
      key: typeof row?.key === 'string' ? row.key : null,
      depth: Number.isFinite(row?.depth) ? row.depth : 0,
      title: typeof row?.title === 'string' ? row.title : null,
      state: typeof row?.state === 'string' ? row.state : 'unknown',
      reason: typeof row?.reason === 'string' ? row.reason : null,
    })),
    // 收口门只读展示（收口门由 host/scope-closure.js 周期写入；面板不写）。
    closure,
    closureReady: view?.closureReady === true,
    closureHint: view?.closureReady === true ? 'ready-to-close' : null,
    sourceDrift,
    needsReviewCount: sourceDrift !== null && Array.isArray(sourceDrift.needsReview) ? sourceDrift.needsReview.length : 0,
    // 早期版本 R4：只读徽标数据（item 键；面板不写、不改布局；无命中 ⇒ 不出字段）。
    ...(evidenceMissing.length > 0 ? { evidenceMissing } : {}),
  }
}

/**
 * 构造看板快照顶层 `scopes` 区（**纯函数**，零 IO；源文档读取由 installBoard 预读后经 deps.scopeSources 传入）。
 *
 * 早期版本 / 0.6.45 环1：**已收口归档的 scope 默认不常驻显示**（只读投影）——
 * `archived:true` 的 scope 从 `cards`/`counts`/`total` 排除，单列 `archivedCount`；`deps.includeArchived:true`
 * （GET `/superagent/api/scopes?includeArchived=1` 只读查询）才把归档卡一并返回（每卡仍带 `archived` 标记）。
 * ⛔ 零写入、不双写状态（只读 `state.scopes`，不改任何 scope/票）。
 *
 * @param {object} state 本工作区 state
 * @param {object} [deps] `{workspace, now, scopeSources:{scopeId:readScopeSourceParsed结果},
 *   scopeRunningWorkers:number, scopeMaxConcurrentWorkers:number, scopePerSession:object,
 *   includeArchived:boolean}`（scopePerSession = `host/concurrency.js#sessionConcurrencyReading` 结果；
 * 缺失 ⇒ readings.perSession=null，⛔ 不伪造）
 * @returns {object} `{total, counts, closureReadyCount, archivedCount, includeArchived, readings, workspace, workspaceFilter, cards}`
 */
export function buildScopesSnapshot(state, deps = {}) {
  const workspace = typeof deps?.workspace === 'string' ? deps.workspace.trim() : ''
  const workspaceKey = workspaceKeyOf(workspace)
  const nowMs = nowOf(deps).getTime()
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const allScopes = normalizeScopes(state)
  const kept = []
  const dropped = []
  for (const scope of allScopes) {
    const verdict = scopeRowWorkspaceVerdict(scope, workspaceKey)
    if (verdict.keep === false) {
      dropped.push({ id: scope.id, field: verdict.field, value: verdict.value })
      continue
    }
    kept.push(scope)
  }
  // 早期版本 / 0.6.45 环1：归档 scope 默认从常驻卡片/计数排除（只读投影；includeArchived 才带回）。
  const includeArchived = deps?.includeArchived === true
  const archivedScopes = kept.filter((scope) => scope.archived === true)
  const visibleScopes = includeArchived ? kept : kept.filter((scope) => scope.archived !== true)
  const sources = isObject(deps?.scopeSources) ? deps.scopeSources : {}
  // 早期版本 A6/7 D6：暂停读数含**独立载体**（active/expired pause hold；expired ⇒ 长暂停待 lead 处置）。
  const pauseReading = (() => { try { return workspacePauseReading(state, nowMs) } catch { return { paused: false } } })()
  const silentReading = (() => { try { return workspaceSilentReading(state, nowMs) } catch { return { silent: false } } })()
  const runningWorkers = Number.isFinite(deps?.scopeRunningWorkers) ? deps.scopeRunningWorkers : 0
  const maxConcurrentWorkers = Number.isFinite(deps?.scopeMaxConcurrentWorkers) ? deps.scopeMaxConcurrentWorkers : undefined
  // 早期版本 A2：每会话/全局并发只读读数（`host/concurrency.js#sessionConcurrencyReading` 派生；
  // 缺失 ⇒ null，面板显示「—」，⛔ 不伪造 0/上限）。
  const perSessionConcurrency = isObject(deps?.scopePerSession) ? deps.scopePerSession : null
  const ctx = {
    nowMs,
    tickets,
    // 早期版本b / 0.6.41 环1 R1：①b 链绑定只读投影需要 state.chains
    // （缺省 {} ⇒ 旧调用/无链状态逐项兼容；GET /superagent/api/scopes 与看板快照同一派生入口）。
    chains: isObject(state?.chains) ? state.chains : {},
    // 早期版本 / F9-B R3：读侧 dual-read 开关＝账本 schemaVersion
    // （≥2 ⇒ item.state 权威；v1/缺失 ⇒ 旧 8 态派生回退；面板同 scope_list 单一派生入口）。
    ...(Number.isInteger(state?.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
    scopes: kept,
    sources,
    paused: pauseReading.paused === true,
    silent: silentReading.silent === true,
    runningWorkers,
    ...(maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers } : {}),
  }
  const cards = visibleScopes.map((scope) => buildScopeCard(scope, deriveScopeView(scope, ctx)))
  const counts = {
    scopes: cards.length,
    items: 0,
    done: 0,
    ready: 0,
    blocked: 0,
    running: 0,
    needsUser: 0,
    deferred: 0,
    failed: 0,
    planned: 0,
    sourceDone: 0,
    materialized: 0,
    needsReview: 0,
    closureReady: 0,
  }
  for (const card of cards) {
    // view.counts 的 items 字段名是 `total`（派生态）；面板区统一暴露为 `items`（向后兼容只增）。
    counts.items += isObject(card.counts) && Number.isFinite(card.counts.total) ? card.counts.total : 0
    for (const key of ['done', 'ready', 'blocked', 'running', 'needsUser', 'deferred', 'failed', 'planned', 'sourceDone', 'materialized']) {
      const value = isObject(card.counts) && Number.isFinite(card.counts[key]) ? card.counts[key] : 0
      counts[key] += value
    }
    if (card.closureReady === true) counts.closureReady += 1
    counts.needsReview += card.needsReviewCount
  }
  return {
    total: cards.length,
    counts,
    closureReadyCount: counts.closureReady,
    // 早期版本 / 0.6.45 环1：归档 scope 计数（常驻口径排除；includeArchived:true 时 cards 含归档卡）。
    archivedCount: archivedScopes.length,
    includeArchived,
    // 只读读数（面板可显示；与 auto 放行同一派生口径，便于核对「为什么还没放行/为什么现在收口」）。
    readings: {
      paused: ctx.paused,
      silent: ctx.silent,
      // 早期版本 A6/7 D6：长暂停 TTL 独立载体读数（additive）——`pauseCarrier` 区分
      // paused-rows / pause-hold / pause-hold-expired；`longPause` 非 null ⇒ pause hold 已过期，
      // 长暂停仍可识别、待 lead 显式处置（resume / 重设；⛔ 不自动续期）。
      pauseCarrier: pauseReading.carrier ?? null,
      pauseHold: pauseReading.hold ?? null,
      longPause: pauseReading.longPause ?? null,
      pauseHoldExpiredAt: pauseReading.expiredAt ?? null,
      runningWorkers,
      maxConcurrentWorkers: maxConcurrentWorkers ?? null,
      // 早期版本 A2 [E6-4]：每会话「已用/上限」（parentSessionId 维度）+ 全局 running/平台物理容量；
      // 缺失如实 null（旧调用/无会话/平台容量不可得 ⇒ 客户端显示「—」，⛔ 不伪造）。
      perSession: perSessionConcurrency !== null && typeof perSessionConcurrency.sessionId === 'string'
        ? {
            sessionId: perSessionConcurrency.sessionId,
            running: Number.isFinite(perSessionConcurrency.running) ? perSessionConcurrency.running : null,
            limit: Number.isFinite(perSessionConcurrency.limit) ? perSessionConcurrency.limit : null,
          }
        : null,
      global: {
        running: perSessionConcurrency !== null && Number.isFinite(perSessionConcurrency.totalRunning)
          ? perSessionConcurrency.totalRunning
          : runningWorkers,
        capacity: perSessionConcurrency !== null && Number.isFinite(perSessionConcurrency.platformCapacity)
          ? perSessionConcurrency.platformCapacity
          : null,
      },
    },
    workspace: workspace === '' ? null : workspace,
    workspaceFilter: {
      enforced: workspaceKey !== '',
      dropped: dropped.length,
      rows: dropped.slice(0, 20),
    },
    generatedAt: nowOf(deps).toISOString(),
    cards: cards.slice(0, SCOPE_PANEL_CARDS_CAP),
  }
}

/**
 * 早期版本 / 0.6.45 环1：`GET /superagent/api/scopes?includeArchived=1`
 * 的只读查询开关（非法 URL ⇒ false=默认常驻口径；⛔ 不写任何状态）。
 */
export function includeArchivedOf(request) {
  try {
    const raw = typeof request?.url === 'string' ? request.url : ''
    if (raw === '') return false
    const value = new URL(raw, 'http://127.0.0.1').searchParams.get('includeArchived')
    return value === '1' || value === 'true'
  } catch {
    return false
  }
}

/**
 * 预读本工作区全部 sourcePath 源文档（**只读**，fail-soft；供 /board 与 /scopes 共用）。
 * items[] 来源的 scope 不读文件（无源可重读）。
 * @returns {Promise<object>} scopeId → `readScopeSourceParsed` 结果
 */
export async function readScopeSources(workspace, state) {
  const out = {}
  let scopesList = []
  try { scopesList = normalizeScopes(state) } catch { scopesList = [] }
  for (const scope of scopesList) {
    const sourcePath = typeof scope?.sourcePath === 'string' ? scope.sourcePath.trim() : ''
    if (sourcePath === '') continue
    try {
      out[scope.id] = await readScopeSourceParsed(workspace, sourcePath)
    } catch (error) {
      out[scope.id] = { ok: false, code: 'scope/source-unreadable', message: messageOf(error) }
    }
  }
  return out
}

/** 本工作区 running worker 数（看板行口径近似；driver 真值仍以 workers registry 为准）。 */
export function countRunningWorkersInRows(rows, workspace) {
  const list = Array.isArray(rows) ? rows : []
  const workspaceKey = workspaceKeyOf(workspace)
  let count = 0
  for (const row of list) {
    if (!isObject(row)) continue
    if (row.status !== 'running' && row.running !== true) continue
    if (workspaceKey === '') { count += 1; continue }
    const dir = row.workspaceDir
    if (typeof dir !== 'string' || dir.trim() === '') { count += 1; continue }
    if (workspaceKeyOf(dir) === workspaceKey) count += 1
  }
  return count
}

export function buildBoardSnapshot(state, deps = {}) {
  const ticketMap = isObject(state?.tickets) ? state.tickets : {}
  const chainMap = isObject(state?.chains) ? state.chains : {}
  const workspace = typeof deps.workspace === 'string' ? deps.workspace.trim() : ''
  const workspaceKey = workspaceKeyOf(workspace)
  const traceFn = typeof deps.trace === 'function' ? deps.trace : () => {}
  /**
   * 早期版本：行级防线。
   *
   * 每行必须属于当前看板 workspace：worker 看 `workspaceDir`，ticket/chain 看 `workspaceRoot`。
   * 字段缺失 ⇒ 保留（旧 state/旧集成兼容）；字段非空且不是同一目录 ⇒ **丢弃 + trace**。
   * 比较口径：`path.resolve` + Windows 大小写不敏感（`workspaceKeyOf`）。
   */
  const workspaceFilter = { enforced: workspace !== '', workersDropped: [], ticketsDropped: [], chainsDropped: [] }
  const filterRows = (rows, field, bucket) => {
    if (workspaceKey === '') return rows
    const kept = []
    for (const row of rows) {
      const verdict = rowBelongsToWorkspace(row, field, workspaceKey)
      if (verdict.keep === false) {
        workspaceFilter[bucket].push({
          id: (isObject(row) && (row.id ?? row.ticketId ?? row.sessionId)) ?? null,
          field,
          value: isObject(row) ? (row[field] ?? null) : null,
        })
        continue
      }
      kept.push(row)
    }
    if (workspaceFilter[bucket].length > 0) {
      traceFn(`board/workspace-filter ${bucket} dropped=${workspaceFilter[bucket].length} workspace=${workspace}`)
    }
    return kept
  }
  const ticketRows = filterRows(sortRows(Object.values(ticketMap).filter(isObject), (row) => row.updatedAt ?? row.createdAt), 'workspaceRoot', 'ticketsDropped')
  const chainRows = filterRows(sortRows(Object.values(chainMap).filter(isObject), (row) => row.updatedAt ?? row.createdAt), 'workspaceRoot', 'chainsDropped')
  const workerRows = filterRows(Array.isArray(deps.workers) ? deps.workers.filter(isObject) : [], 'workspaceDir', 'workersDropped')
  // 链内逐环明细用的 ticketMap 同样过滤（跨工作区链引用的票不泄漏行内字段）。
  const scopedTicketMap = (() => {
    if (workspaceKey === '' || ticketRows.length === Object.keys(ticketMap).length) return ticketMap
    const allowed = new Set(ticketRows.map((row) => row.id))
    const scoped = {}
    for (const [id, row] of Object.entries(ticketMap)) if (allowed.has(id)) scoped[id] = row
    return scoped
  })()
  // 早期环4 [E]：活跃任务去重口径（工作区过滤后的行；环票折叠进链、链父单不计）。
  // `activeTasks = 非终态链数 + 非终态顶层工单数` —— 与 client/status/watchdog 四处同口径（active-tasks.js 单点）。
  const scopedChainMap = (() => {
    if (workspaceKey === '' || chainRows.length === Object.keys(chainMap).length) return chainMap
    const allowed = new Set(chainRows.map((row) => row.id))
    const scoped = {}
    for (const [id, row] of Object.entries(chainMap)) if (allowed.has(id)) scoped[id] = row
    return scoped
  })()
  const taskIdentity = collectTaskIdentity({ tickets: scopedTicketMap, chains: scopedChainMap })
  const activeTaskStats = activeTasksOf({ tickets: scopedTicketMap, chains: scopedChainMap })
  /**
   * 顶层执行单元已取消（2026-12-02）· 看板快照的**任务身份折叠口径**（只读派生，零写入）。
   *
   * ```
   * folded.executionUnits = 链内执行单元（chainId 非空 ∪ 在任一链 ticketIds 中）⇒ 折叠进链行进度/明细
   * folded.chainEntries   = 链入口（链 parent 指针 ∪ convertedToChain）⇒ 不单列
   * 顶层执行单元         = 既非链内执行单元也非链入口 ⇒ **已取消，不再单列、不计入 ticketsTotal**
   * 对账恒等式：folded.executionUnits + folded.chainEntries === ticketsTotal
   *             （ticketsTotal **直接定义为二者之和**，即「非顶层票总数」；顶层票逐票只做分类计数、
   *              不进任一项 ⇒ 恒等式按构造成立，⛔ 不依赖「剩余票恰好为 0」的反向凑数）
   * ```
   * 判定/归一化**单一来源**：环票/入口/顶层逐票走 `taskIdentity.isRingTicket/isChainParent`
   * （⛔ 减法凑数、⛔ 第二套判定）。
   * 口径范围 = 与 `counts.tickets`/`counts.activeTasks` 同一批**工作区过滤后**的行。
   * fail-soft：任何异常 ⇒ 返回 null ⇒ 快照**不含** `taskSummary` 键（⛔ 伪造 0、⛔ 抛）。
   */
  const taskSummary = (() => {
    try {
      const byStatus = {}
      let executionUnits = 0
      let chainEntries = 0
      for (const row of Object.values(scopedTicketMap)) {
        if (!isObject(row)) continue
        // 交汇行（既是环票又命中父单指针）：环票优先，归链内执行单元且**不二次计数**（与 status.js 同序）。
        if (taskIdentity.isRingTicket(row)) {
          executionUnits += 1
          continue
        }
        if (taskIdentity.isChainParent(row)) {
          chainEntries += 1
          continue
        }
        // 顶层执行单元已取消：不计入任一折叠项、不计入 ticketsTotal；逐票只做**分类计数**
        // （分桶集合 `S` = scopedTicketMap 全部行 − 两个折叠项，与循环内归一化口径逐字一致）。
        let status
        try { status = normalizeTicket(row).status } catch { status = 'unknown' }
        const label = typeof status === 'string' && status.trim() !== '' ? status.trim() : 'unknown'
        byStatus[label] = (byStatus[label] ?? 0) + 1
      }
      // 链总数 = `counts.chains` 同一批行；开放链数直接复用 `activeTasksOf` 的单点口径（⛔ 另算）。
      const chainsTotal = Object.values(scopedChainMap).filter(isObject).length
      const chainsOpen = Number.isInteger(activeTaskStats.chains) ? activeTaskStats.chains : 0
      return {
        chains: { total: chainsTotal, open: chainsOpen },
        folded: { executionUnits, chainEntries },
        // `ticketsTotal` **定义 = 两个折叠项之和**（非顶层票总数；顶层票排除在外）。
        // 此前写法是「另数一遍全量再靠排除顶层凑出同一数字」，定义依赖「S 里恰好只剩环票+入口」；
        // 改成本式后 恒等式 `executionUnits + chainEntries === ticketsTotal` 按构造成立。
        ticketsTotal: executionUnits + chainEntries,
        // 顶层票分类明细（只读诊断；⛔ 不作为任务口径，面板不显示）。
        // 集合 `S` = 全量票 − 环票 − 入口；`S` 为空 ⇒ `total = 0`（如实 0，非伪造），键照常在位。
        topLevelExcluded: { total: Object.values(byStatus).reduce((sum, n) => sum + n, 0), byStatus },
        identity: 'chains+folded',
        scope: buildTaskSummaryScopeText(),
      }
    } catch {
      /* fail-soft：派生失败 ⇒ 该键不出现（不抛、不伪造 0） */
      return null
    }
  })()
  // 早期版本：子代理在册/活跃/可退役计数（纯 state + 已归档集合；不读 archive 文件本身由 deps 传）。
  // 早期环5：`agentsStatsOf` 新增
  // `onDuty/standby/archived`（在册=活跃+待命未归档；已归档单列），旧字段保留 ⇒ 结构直接展开下发；
  // 早期环4 [F2]：再增 `activeOnDuty`（去重活跃；保证 onDuty=activeOnDuty+standby）。
  // 失败 fallback 同步补齐新字段（全 0，不伪造）。
  const agentStats = (() => {
    try {
      return agentsStatsOf(state, {
        archiveSeeds: deps.archiveSeeds,
        archivedSessionIds: deps.archivedSessionIds,
      })
    } catch {
      return { total: 0, active: 0, candidates: 0, retired: 0, workers: 0, managers: 0, onDuty: 0, activeOnDuty: 0, standby: 0, archived: 0 }
    }
  })()
  // O5-R2（D3）：面板子代理区四数（分母=DSH catalog 全量；purged 去重；读不全标脏不伪造）。
  // deps.agentsCatalog = {catalog:{available,members,truncated,scanned,source}, purged:{available,ids}}
  // （生产=index.js `agentsCatalogProvider`；缺省/失败 ⇒ 面板标不可用，不编数字）。
  const agentsPanel = (() => {
    try {
      const payload = isObject(deps.agentsCatalog) ? deps.agentsCatalog : {}
      return buildAgentsPanelStats({ state, catalog: payload.catalog, purged: payload.purged })
    } catch {
      return buildAgentsPanelStats({ state })
    }
  })()
  // 早期版本 [任务单 A]：行内活动状态的关联上下文（worker/chain 与会话标识；只读）。
  const nowMs = nowOf(deps).getTime()
  const workerByTicketId = {}
  for (const worker of workerRows) {
    if (isObject(worker) && typeof worker.ticketId === 'string') workerByTicketId[worker.ticketId] = worker
  }
  const chainByTicketId = {}
  for (const chain of chainRows) {
    if (!isObject(chain)) continue
    if (typeof chain.id === 'string') chainByTicketId[chain.id] = chain
  }
  const rowContext = { workerByTicketId, chainByTicketId, ticketMap: scopedTicketMap, nowMs, workers: workerRows, taskIdentity }
  // 早期版本 [口径更正]：顶部计数只统计真正 needs-user；内部等待单列 waiting（行内显示，不进"哪里需要人"）。
  const ticketRowList = ticketRows.slice(0, MAX_SNAPSHOT_ROWS).map((row) => ticketRow(row, rowContext))
  const chainRowList = chainRows.slice(0, MAX_SNAPSHOT_ROWS).map((row) => chainRow(row, rowContext))
  // 早期版本 Ring3 C2：面板 tidy 只读视图（client「需要你做什么」过滤 hidden 键；账本数据原样保留）。
  const panelTidyView = panelTidyOf(state)
  const attentionCounts = (() => {
    let needsUser = 0
    let waiting = 0
    let tidyHidden = 0
    const hiddenOf = (keys) => Array.isArray(keys) && keys.some((key) => isObject(panelTidyView.hidden[key]))
    // 早期环2：六态口径——openTicket = needs_you 且 reason 非 review-pending（审阅等待=正常进行）。
    const openTicket = (row) => isHumanNeedsYou(row)
    // 早期版本：interrupted 但**无 workerSessionId** 的票是"重启误伤的内部排队/总管票"
    // （0.6.28 真机 T-017/T-019）⇒ 不算 needsUser；语义上等总管恢复，不是用户动作。
    const internalInterrupted = (row) => (row.status === 'needs_you' && row.needsYouReason === 'interrupted')
      && (row.workerSessionId === null || row.workerSessionId === undefined || row.workerSessionId === '')
    for (const row of ticketRowList) {
      if (typeof row.waitKind === 'string' && row.waitKind !== '') { waiting += 1; continue }
      if (internalInterrupted(row)) { waiting += 1; continue }
      if (!openTicket(row)) continue
      // 早期版本 Ring3 C2：tidy 移出的行不再计入「需要你」计数（数据层仍在 rows 里，tidyHidden 单列）。
      if (hiddenOf(ticketAttentionKeysOf(row))) { tidyHidden += 1; continue }
      needsUser += 1
    }
    for (const row of chainRowList) {
      if (!['paused', 'needs_you'].includes(row.status)) continue
      // 2026-12-07 用户口径（授权：hold 卡用户面隐藏）：hold-next-ring 链不再计入「需要你」
      // （「待操作」卡已从用户面隐藏；链状态行仍显示 paused(hold-next-ring)，watchdog 工作项不动）。
      // 判据单源 = status-normalize#chainPauseReasonOf + HOLD_NEXT_RING_PAUSED_REASON（⛔ 不写第二份字面量）。
      if (chainPauseReasonOf(row) === HOLD_NEXT_RING_PAUSED_REASON) continue
      if (typeof row.waitKind === 'string' && row.waitKind !== '') { waiting += 1; continue }
      if (hiddenOf(chainAttentionKeysOf(row))) { tidyHidden += 1; continue }
      needsUser += 1
    }
    return { needsUser, waiting, tidyHidden }
  })()
  const memoryStatus = isObject(deps.memory) ? deps.memory : { available: false, reason: 'memory-unavailable' }
  const guard = isObject(deps.guard) ? deps.guard : { installed: false, rules: [...GUARD_RULE_IDS], maxBlockingWaitMs: DEFAULT_GUARD_OPTIONS.maxBlockingWaitMs }
  const settings = isObject(deps.settings?.settings) ? deps.settings.settings : { ...DEFAULT_SETTINGS }
  // 早期版本 A2：每会话「已用/上限」读数（workers/tickets 已按本工作区过滤；
  // sessionId = 看板绑定会话；平台容量由 installBoard 注入，读不到 ⇒ null ⇒ 面板显示「—」）。
  const perSessionConcurrency = perSessionConcurrencyReadingOf({
    settings,
    workers: workerRows,
    tickets: scopedTicketMap,
    sessionId: typeof deps.sessionId === 'string' ? deps.sessionId : '',
    platformCapacity: deps.platformCapacity,
  })
  const generatedAt = nowOf(deps).toISOString()

  const pending = isObject(memoryStatus.pendingApprovals) ? memoryStatus.pendingApprovals : { count: 0, items: [] }
  const drift = isObject(memoryStatus.drift) ? memoryStatus.drift : { count: 0, slots: [] }
  // 早期版本 / F9-E E2：看板「推荐待办」区退役 ⇒ 快照不再汇总/下发 followups（旧账本仅工具只读兼容）。
  // 早期版本：待总管审阅（review.state=pending）≠ 需要人，单列计数（早期环2：审阅等待=running）。
  const reviewPendingCount = ticketRows.filter((row) => isReviewPending(row)).length
  // 早期环1 A 「待你裁定」统一聚合（与 superagent_status 同一 settings 口径；周期自检走函数默认口径）。
  // 面板计数口径修正：watchdog 段按面板可见性计入——`watchdogPanelAlerts='hidden'`（默认，lead-first）
  // 时面板不渲染告警行 ⇒ 不计（total/bySource/items 均不计），保证「N 项需要你」= 可操作行数；
  // `='shown'` 时传 true，与旧行为一致。
  // 2026-12-02 用户看板：通告/暂停原因/链结算（notices）作为 info 源并入同一聚合（徽标与行同源）；
  // deps.notices 由 GET /board 预读注入——纯快照单测不传 ⇒ 保持旧四源口径（不隐式读文件）。
  const needsAttentionView = isObject(deps.notices) ? { notices: Array.isArray(deps.notices.items) ? deps.notices.items : [] } : {}
  // G4-R2a（状态入口统一，2026-12-02）：hold 家族并入同一聚合（徽标与行同源）——
  //  · holdNextRing（链 paused+holdNextRing）——**用户面自 2026-12-07 起隐藏**（用户原话「这玩意不需要
  //    用户操作，不应该展示给用户」；`includeHoldNextRing:false` 只关用户面聚合行，内部派生/链状态/
  //    `superagent_status`/watchdog 工作项全部不动）；
  //  · rotate hold（per-chain 动态轮换：下一环票 queued+manager-spawn-required）——仅非 per-ticket 目录计入
  //    （settings 缺省回落 DEFAULT_SETTINGS.managerRotation='per-chain'，与派发面 `readManagerRotationMode` 同口径）；
  //  · 秘书 hold（`state.watchdog.holds` 活跃行；过期/scope 判据同 `activeHoldsOf`）。
  //  `hidden` = 本快照 `panelTidyOf(state)` 的 hidden 视图 ⇒ 已 tidy 移出的 hold 行不计
  //  （与 `counts.attention` 的 tidyHidden 扣除同口径；⛔ 不读 deps.panelTidy——它是 client 行形状）。
  //  `activation` = 本条说明只在 `deps.attentionSourcesHold === true`（GET /board handler 显式传）时生效，
  //  纯快照单测不传 ⇒ 聚合面旧口径逐字不变（与 deps.notices 同一"显式性"惯例）。
  const holdsAttentionView = deps.attentionSourcesHold === true
    ? {
      holds: {
        includeRotateHold: (isObject(settings) && typeof settings.managerRotation === 'string'
          ? settings.managerRotation
          : DEFAULT_SETTINGS.managerRotation) !== 'per-ticket',
        // 2026-12-07 授权（用户面隐藏 hold-next-ring）：board 用户面**不并入** holdNextRing 行；
        // 内部派生/`superagent_status`/链状态 paused(hold-next-ring)/watchdog 工作项全部不动。
        includeHoldNextRing: false,
        hidden: panelTidyOf(state).hidden,
        now: nowMs,
      },
    }
    : {}
  // G4-R2b（E5 口径统一，2026-12-02）：**两份 needsUser 必须同一口径**。
  //  · `counts.attention.needsUser`（本区自上而下算：票 needs_you + 链 paused/needs_you，**已应用 tidy 扣除**
  //    `ticketAttentionKeysOf/chainAttentionKeysOf` 命中 ⇒ tidyHidden，不计）；
  //  · `counts.needsUser`（=`needsAttentionOf(...).total`，源＝escalations/reviewPending/installGate/
  //    watchdog/notices/holds）。
  // 统一方向：**在聚合侧应用同一 tidy 扣除**（E5 采纳「聚合侧应用」方案）——聚合行有 deterministic key 的，
  // 命中 `panelTidy.hidden` 即不计 total/bySource（计入 `bySource.tidyHidden` 单列）。
  //   · escalation 行 key = `escalation-<row.key>`（与 panel-tidy.js:234「③ L3 升级行」同式）；
  //   · notice 行 key = `notice-<noticeId>`（与 client noticeClearKeyOf 行键同式）；
  //   · watchdog 行 key = `watchdog-<alertKey>`（与 panel-tidy.js:278 同式；该源默认不计，仅 shown 时生效）；
  //   · hold 行 tidyKey 由 attention-holds.js 提供；reviewPending/installGate 沿用 panel-tidy 的
  //     「needs_you+review.pending / 门待批不 tidy」既有口径（无对面扣除项）。
  // `bySource.tidyHidden` 语义（G4-R2a）：**hold 源专项扣除数**（向后兼容，m162-06/07 锁死）；
  // 其它源的聚合扣除数单列在 `counts.needsAttention.tidyHidden`（两者不互相覆盖）。
  const needsAttention = needsAttentionOf(state, {
    includeWatchdogAlerts: settings.watchdogPanelAlerts === 'shown',
    ...needsAttentionView,
    ...holdsAttentionView,
    // 快照层恒传 `panelTidyOf(state).hidden`（与 `counts.attention` 的 hiddenOf 同一视图）。
    // 函数侧只在调用方**显式传**时才做扣减 ⇒ 自检/告警注入/直接调用的旧口径逐字不变（显式性判据）。
    tidyHiddenKeys: panelTidyView.hidden,
  })
  // 早期版本 D2-R3（P5）：**每轮上下文划分只读投影**（未 ack 轮次/scope 重整/会话基准）——
  // 只读附加字段，⛔ 不改 counts/needsAttention 聚合口径（代码不判归属；仅展示由 lead 判断的待办）。
  const contextAttribution = (() => {
    try { return buildContextAttributionSnapshot(state, { recentLimit: 3 }) } catch { return null }
  })()
  // 早期环1 B：父单交付统计口径（已交付 = done − 已交接/已转化链父单）。
  const delivery = deliveryStatsOf(state)
  // 早期版本 [任务单 A]：活动心跳（运行中/空闲 + 链进度 + 执行者 + 最后活动）。
  const activity = isObject(deps.activity)
    ? deps.activity
    : buildActivitySnapshot(state, chainRows, workerRows, {
        now: nowOf(deps),
        lastEventAt: typeof deps.lastEventAt === 'string' ? deps.lastEventAt : null,
        heartbeatAt: typeof deps.heartbeatAt === 'string' ? deps.heartbeatAt : null,
        reviewPending: reviewPendingCount,
        needsUser: needsAttention.total,
        // 长跑可见性 R1：路由 async 预读结果（index.js provider）；缺失/失败 ⇒ 不传 ⇒ 该区不出现。
        ...(isObject(deps.longRunsActivity) ? { longRuns: deps.longRunsActivity } : {}),
      })
  // -------------------------------------------------------------------------
  // 早期版本 / F9-A R2：展示派生单一来源接线（只读、只增字段）
  // -------------------------------------------------------------------------
  // ① scope 区快照（原为 return 内联调用；提前到此处以便 panelSections 复用同一结果，调用次数不变）。
  const scopesSnapshot = buildScopesSnapshot(state, {
    workspace,
    now: deps.now,
    scopeSources: deps.scopeSources,
    scopeRunningWorkers: deps.scopeRunningWorkers,
    scopeMaxConcurrentWorkers: deps.scopeMaxConcurrentWorkers,
    scopePerSession: perSessionConcurrency,
  })
  /** 按 state-catalog 展示相位计数（未知值 ⇒ unknown；纯只读）。 */
  const phaseCountsOf = (rows, displayOf) => {
    const out = {}
    for (const row of rows) {
      const phase = displayOf(row).phase
      out[phase] = (out[phase] ?? 0) + 1
    }
    return out
  }
  const ticketByPhase = phaseCountsOf(ticketRows, (row) => ticketDisplayOf(row))
  const chainByPhase = phaseCountsOf(chainRows, (row) => chainDisplayOf(row))
  // 早期版本 / F9-C R2：废弃（abandoned）只读计数（票/链行 status 读时归一后；⛔ 不计活跃/失败；
  // 供客户端「已废弃」折叠区标题在快照层同源，避免 client 另算一份口径）。
  const ticketAbandonedCount = ticketRows.filter((row) => row.status === 'abandoned').length
  const chainAbandonedCount = chainRows.filter((row) => row.status === 'abandoned').length
  const managerRingCount = chainRows.reduce((total, row) => total + (Array.isArray(row.managers) ? row.managers.length : 0), 0)
  const watchdogAlertCount = isObject(state?.watchdog) && Array.isArray(state.watchdog.alerts) ? state.watchdog.alerts.length : 0
  /**
   * 「3 核 + 4 辅助」只读文字分区（catalog `PANEL_SECTIONS`/`PANEL_SECTION_LABELS` 单一来源）。
   * ⛔ 只增快照字段，不新增交互/不改变任何既有字段；client 用行内 `panelSection` 分组渲染。
   * scopes 区**不重复计数**（权威=顶层 `scopes.total/counts`，避免 panelSections 与 scopes 区互相耦合）。
   *
   * 早期版本 / F9-D R2：
   * ① `attention` 段与 `needsAttentionOf` **同源**（total/bySource/subjectCount 直接取同一返回值；⛔ 不另算）；
   * ② 4 辅助区标 `additive:false` + `countBasis`（manager=链环行、worker=worker 行、review=票子集
   *    review.pending、watchdog=告警账本行——⛔ 不与核心任务数相加/不双计；仅只读展示）。
   */
  const panelSections = {
    version: 'state-catalog',
    attention: {
      source: 'needs-attention.js#needsAttentionOf',
      total: needsAttention.total,
      bySource: { ...needsAttention.bySource },
      subjectCount: needsAttention.subjectCount,
      duplicateSubjectCount: needsAttention.duplicateSubjectCount,
    },
    sections: [
      { id: PANEL_SECTIONS.SCOPES, layer: PANEL_SECTION_LABELS.scopes.layer, label: PANEL_SECTION_LABELS.scopes.label },
      { id: PANEL_SECTIONS.TICKETS, layer: PANEL_SECTION_LABELS.tickets.layer, label: PANEL_SECTION_LABELS.tickets.label, count: ticketRows.length, phases: ticketByPhase },
      { id: PANEL_SECTIONS.CHAINS, layer: PANEL_SECTION_LABELS.chains.layer, label: PANEL_SECTION_LABELS.chains.label, count: chainRows.length, phases: chainByPhase },
      { id: PANEL_SECTIONS.MANAGERS, layer: PANEL_SECTION_LABELS.managers.layer, label: PANEL_SECTION_LABELS.managers.label, count: managerRingCount, phases: {}, countBasis: 'chain-manager-rings', additive: false },
      { id: PANEL_SECTIONS.WORKERS, layer: PANEL_SECTION_LABELS.workers.layer, label: PANEL_SECTION_LABELS.workers.label, count: workerRows.length, phases: {}, countBasis: 'worker-rows', additive: false },
      { id: PANEL_SECTIONS.REVIEWS, layer: PANEL_SECTION_LABELS.reviews.layer, label: PANEL_SECTION_LABELS.reviews.label, count: reviewPendingCount, phases: {}, countBasis: 'ticket-subset(review.pending)', additive: false },
      { id: PANEL_SECTIONS.WATCHDOG, layer: PANEL_SECTION_LABELS.watchdog.layer, label: PANEL_SECTION_LABELS.watchdog.label, count: watchdogAlertCount, phases: {}, countBasis: 'watchdog-alert-rows', additive: false },
    ],
  }
  /**
   * 早期版本 / F9-D R2：**降级项只读投影**（单一来源＝`state-catalog#DEGRADED_MARKERS`
   * 的 placement + pause-core 派生标记）：
   *  - installGate ⇒ 链 `paused(install-gate)` 标记（installGate 账本原样保留）；
   *  - pauseState/pauseAudit ⇒ paused+reason 标记 + 审计摘要（只读 overlay）；
   *  - compression/retention ⇒ `record`（只作记录/统计；⛔ 不进状态分区、⛔ 不是状态值）。
   */
  const degraded = {
    version: 'state-catalog',
    placements: Object.fromEntries(DEGRADED_MARKERS.map((marker) => [marker.id, marker.placement])),
    installGate: installGatePauseMarkersOf(state),
    pause: pauseOverlayMarkerOf(state),
  }
  return {
    ok: true,
    schemaVersion: BOARD_SCHEMA_VERSION,
    workspace: deps.workspace ?? null,
    // 早期版本 / F9-A R2：客户端可见文案单一来源（state-catalog UI_LABELS 原样下发；
    // client 按 locale 读取，快照缺该字段的旧服务端由 client 回退既有 i18n ⇒ 视觉零变化）。
    uiLabels: UI_LABELS,
    // 早期版本 / F9-A R2：3 核 + 4 辅助只读文字分区（catalog 派生；只增字段）。
    panelSections,
    // 早期版本 / F9-D R2：降级项只读投影（installGate/pause overlay + compression/retention=record；
    // ⛔ 不是状态值、不写 state/账本；见上方构建处注释）。
    degraded,
    // 早期版本：行级工作区过滤证据（丢弃计数/明细；enforced=false ⇒ 旧集成未传 workspace）。
    workspaceFilter: {
      enforced: workspaceFilter.enforced,
      workersDropped: workspaceFilter.workersDropped.length,
      ticketsDropped: workspaceFilter.ticketsDropped.length,
      chainsDropped: workspaceFilter.chainsDropped.length,
      dropped: {
        workers: workspaceFilter.workersDropped.slice(0, 20),
        tickets: workspaceFilter.ticketsDropped.slice(0, 20),
        chains: workspaceFilter.chainsDropped.slice(0, 20),
      },
    },
    generatedAt,
    updatedAt: typeof state?.updatedAt === 'string' ? state.updatedAt : null,
    // 早期版本 / 0.6.40 环2：**独立「授权范围」区**（只读零写入；只增字段，不动现有区）。
    // 源文档事实由 installBoard 预读（deps.scopeSources）传入；pure 单测可直接注入。
    // 早期版本 / F9-A R2：值来自上方同一 `scopesSnapshot`（调用次数/mtime 语义不变）。
    scopes: scopesSnapshot,
    // 早期版本：本工作区项目公告注入元数据（host 侧 provider 传入；缺失 ⇒ null）。
    // 早期版本：形状升级为 {configured,path,exists,bytes,sha16,updatedAt,...}+injection（registry 注入证据）。
    announcement: deps.announcement === undefined ? null : deps.announcement,
    // 早期版本：User 备注收件箱只读视图（待读计数 + 最近已读；面板「给秘书留言」用）。
    notes: isObject(deps.notes) ? deps.notes : { ok: true, pending: 0, total: 0, exists: false, error: null, recentConsumed: [], pendingItems: [] },
    // 秘书 → 用户「通告」便签数据源只读视图（2026-12-02 用户看板：字段保留；通告已并入
    // counts/needsAttention 的 info 行，面板不再独立渲染「通告」区 ⇒ 仅为旧客户端/工具只读兼容）。
    notices: isObject(deps.notices) ? deps.notices : { ok: true, total: 0, items: [], exists: false, error: null },
    // 早期版本 Ring3 C2：面板 tidy 只读视图（`hidden` 键 = 显示侧忽略集合；数据层原样可取）。
    panelTidy: panelTidyView,
    // 早期版本 R3：产物保留天数只读视图（一行「归档后 N 天清理」）。
    // 早期版本 R2：面板已**移除可改天数行/客户端写路径**（artifactRetentionDays 改
    // 只读，并入面板最下方「设置」只读区）⇒ 本视图覆写 `editable:false/readonly:true`（日历字段仍保留给
    // 只读展示/其它只读消费方；后端 `POST /settings` API 保留给脚本/其它客户端，⛔ 无「立即清理」）。
    artifactRetention: (() => {
      try {
        const view = artifactRetentionViewOf({
          settings,
          ignored: Array.isArray(deps.settings?.ignored) ? deps.settings.ignored : [],
          state,
        })
        return view !== null && typeof view === 'object' ? { ...view, editable: false, readonly: true } : view
      } catch {
        return null
      }
    })(),
    // 早期版本 R3：面板统一整理只读视图（一行「最近整理：重判 X · 自动收口 N ·
    // 保留 M（明细指针）」；数据来源=state.panelOrganize 指针，缺失 ⇒ lastRun:null/line:null 不伪造）。
    panelOrganize: (() => {
      try {
        return panelOrganizeViewOf(state)
      } catch {
        return { lastRun: null, line: null, needsReviewCount: 0, needsReviewRows: [], detailPath: null }
      }
    })(),
    // 早期版本 Ring3 C1：env+habits 分层只读视图（来源/更新时间/size/超限/校验/需复核/里程碑指针；
    // 由 index.js provider 注入；缺失 ⇒ null，不伪造）。
    promptLayers: deps.promptLayers === undefined ? null : deps.promptLayers,
    // 早期版本 Ring4 D2：压缩计数口径只读视图 ——「根会话：成功 N／子会话：待 lead 代压缩 M」。
    // 与 `superagent_compression_status.summary.line` 同源（compression-delegation.js 单点实现）；
    // 失败 fail-soft ⇒ null（面板不显示，不伪造 0/成功）。
    // 早期版本 R4：compression 视图同时带 `milestoneSkip`（里程碑占比门跳过
    // 只读投影）—— 数据由 installBoard GET 预读 events.jsonl 尾部经 `deps.compressionMilestoneSkip` 传入；
    // 纯快照单测可直接注入 fixture。无记录/不可读 ⇒ null（⛔ 不伪造）。
    compression: (() => {
      try {
        // F11/R4：breakdown 优先用 provider 注入的实时投影（含宿主 tokenMeter 节点）；缺失 ⇒ state 只读回退
        // （纯函数零 IO；blocks 给 state 锚点（bn:null），tokens.available:false —— ⛔ 不伪造）。
        // D95-2：state 回退复用本快照已有顶层时钟
        // `generatedAt`（:2151），**不**再调 `nowOf(deps)` 二次读时钟 ⇒ 同一请求/同 fixture 两次快照逐字确定
        // （改前 breakdown 走 `context-breakdown.js:528` 墙钟缺省 ⇒ m64-3 / m94-r2-06 1ms 竞争）。
        const breakdown = isObject(deps.compressionBreakdown)
          ? deps.compressionBreakdown
          : buildBreakdownFromState(state, { milestoneSkip: deps.compressionMilestoneSkip, generatedAt, sessionId: deps.sessionId })
        // dev98 T2（D3）：breakdown/视图都带**本面板会话**归属（只增字段；`deps.sessionId` 空 ⇒ 由
        // skeletonOf/compressionViewOf 归一为 null，⛔ 不伪造）。
        return compressionViewOf(state, { milestoneSkip: deps.compressionMilestoneSkip, breakdown, sessionId: deps.sessionId })
      } catch { return null }
    })(),
    // 早期环4：暂停审核只读视图
    // （pending / 最近已拒/超时/不可用 + 一行摘要；与 state.pauseAudit 单一来源，⛔ 不新造 HTTP 通道）。
    pauseAudit: pauseAuditViewOf(state),
    // 早期版本 / 0.6.31 Ring2 ⑬：本工作区 watchdog 账本（lastScanAt + alerts；cap 50）。
    // 工作区隔离天然满足：只读本工作区 state；不跨区展示（行级防线的沿用）。
    watchdog: (() => {
      const raw = isObject(state?.watchdog) ? state.watchdog : {}
      const alerts = Array.isArray(raw.alerts) ? raw.alerts.filter(isObject).slice(0, 50) : []
      const dismissedRaw = Array.isArray(raw.dismissed) ? raw.dismissed.filter(isObject).slice(0, 100) : []
      return {
        lastScanAt: typeof raw.lastScanAt === 'string' ? raw.lastScanAt : null,
        // 早期版本 C9b/C9c：面板告警可见性（默认 hidden=lead-first；仅 API 可切 shown）。
        panelAlerts: settings.watchdogPanelAlerts === 'shown' ? 'shown' : 'hidden',
        alerts: alerts.map((alert) => ({
          key: typeof alert.key === 'string' ? alert.key : null,
          kind: typeof alert.kind === 'string' ? alert.kind : 'alert',
          severity: ['critical', 'warning', 'info'].includes(alert.severity) ? alert.severity : 'warning',
          ticketId: typeof alert.ticketId === 'string' ? alert.ticketId : null,
          chainId: typeof alert.chainId === 'string' ? alert.chainId : null,
          sessionId: typeof alert.sessionId === 'string' ? alert.sessionId : null,
          ageMs: Number.isFinite(alert.ageMs) ? alert.ageMs : 0,
          // 早期版本 C9b：`title` 短字段（≤24，首句优先，超长加 …）供面板渲染；旧 state 行缺 title ⇒
          // 现场按 message 首句生成。原文 message/suggestAction/key 原样保留供工具/接口查询（长文不进渲染）。
          title: typeof alert.title === 'string' && alert.title !== ''
            ? alert.title
            : shortAlertText(typeof alert.message === 'string' && alert.message !== '' ? alert.message : (typeof alert.kind === 'string' ? alert.kind : '')),
          message: typeof alert.message === 'string' ? alert.message : '',
          suggestAction: typeof alert.suggestAction === 'string' ? alert.suggestAction : '',
          firstAt: typeof alert.firstAt === 'string' ? alert.firstAt : null,
          lastAt: typeof alert.lastAt === 'string' ? alert.lastAt : null,
          rounds: Number.isInteger(alert.rounds) ? alert.rounds : 0,
          notifiedAt: typeof alert.notifiedAt === 'string' ? alert.notifiedAt : null,
          // 早期环5：告警注入审计只读投影
          // （真实注入目标/模式/结果/code/时间；旧 state 行无字段 ⇒ null，⛔ 不伪造）。
          injectedTo: typeof alert.injectedTo === 'string' ? alert.injectedTo : null,
          injectedMode: typeof alert.injectedMode === 'string' ? alert.injectedMode : null,
          injectedOk: typeof alert.injectedOk === 'boolean' ? alert.injectedOk : null,
          injectedCode: typeof alert.injectedCode === 'string' ? alert.injectedCode : null,
          injectedAt: typeof alert.injectedAt === 'string' ? alert.injectedAt : null,
        })),
        // 早期版本 C10 ⑳：dismiss 记录（看板入口/审计可见；TTL 24h 自动失效）。
        dismissed: dismissedRaw.map((row) => ({
          key: typeof row.key === 'string' ? row.key : null,
          at: typeof row.at === 'string' ? row.at : null,
          by: typeof row.by === 'string' ? row.by : null,
          reason: typeof row.reason === 'string' ? row.reason : null,
        })),
        dismissedCount: dismissedRaw.length,
        // 早期环6 [design-card §G.3]：秘书 hold 账本只读投影（`superagent_watchdog_control hold` 写入；
        // 本工作区 state 即本区账本，⛔ 不跨区展示；expiresAt 到期行保留展示但 active=false）。
        holds: (() => {
          try {
            const activeIds = new Set(activeHoldsOf(state, nowMs).map((row) => row.holdId))
            return holdsOf(state).map((row) => ({ ...row, active: activeIds.has(row.holdId) }))
          } catch { return [] }
        })(),
        holdActive: (() => {
          try { return activeHoldsOf(state, nowMs).length > 0 } catch { return false }
        })(),
      }
    })(),
    // 早期版本 / 0.6.31 Ring2 ⑬ C：最近一次周期自检汇总（无异常也记录 lastCheckAt，供诊断）。
    // 早期环5：增注入审计字段 `injectedTo/injectedMode/injectedOk/injectedCode`
    // + `counts`（任务计数口径）；旧 state 无字段 ⇒ null，⛔ 不伪造（看板/status 可直接断言真 lead）。
    selfCheck: (() => {
      const raw = isObject(state?.selfCheck) ? state.selfCheck : {}
      return {
        lastCheckAt: typeof raw.lastCheckAt === 'string' ? raw.lastCheckAt : null,
        injectedAt: typeof raw.injectedAt === 'string' ? raw.injectedAt : null,
        injectedTo: typeof raw.injectedTo === 'string' ? raw.injectedTo : null,
        injectedMode: typeof raw.injectedMode === 'string' ? raw.injectedMode : null,
        injectedOk: typeof raw.injectedOk === 'boolean' ? raw.injectedOk : null,
        injectedCode: typeof raw.injectedCode === 'string' ? raw.injectedCode : null,
        signature: typeof raw.signature === 'string' ? raw.signature : null,
        counts: isObject(raw.counts) ? { ...raw.counts } : null,
        summary: isObject(raw.summary) ? { ...raw.summary } : null,
      }
    })(),
    // 早期版本 / 0.6.31 Ring2 ⑭：分层升级（workspace 级 state.escalations；不改 chain/ticket 状态机）。
    escalations: summarizeEscalations(state),
    // 早期版本 D2-R3（P5）：上下文划分待办只读投影（未 ack 轮次/scope 重整/会话基准；⛔ 不进 counts.needsUser）。
    contextAttribution,
    // 早期版本 [任务单 A]：活动心跳（客户端顶部状态条数据源）。
    activity,
    // 展示层收口 R1（panel/ring-plan §R1）：**任务身份三分口径只读派生**（顶层新键，⛔ 零改既有键值）。
    // 三分：链内执行单元（折叠进链）+ 链入口（不单列）+ 顶层执行单元（唯一单列）。
    // 判定单一来源 = active-tasks.js `collectTaskIdentity`（⛔ 不另写第二套）；
    // fail-soft：异常 ⇒ 该键不出现（⛔ 不伪造 0、⛔ 不抛）。
    ...(isObject(taskSummary) ? { taskSummary } : {}),
    // 早期版本：顶层 agents（client 读取；与 counts.agents 同源）。
    agents: {
      ...agentStats,
      lastCleanup: isObject(state) && isObject(state.lastAgentCleanup)
        ? {
          at: typeof state.lastAgentCleanup.at === 'string' ? state.lastAgentCleanup.at : null,
          archived: Number.isFinite(state.lastAgentCleanup.archived) ? state.lastAgentCleanup.archived : 0,
          skipped: Number.isFinite(state.lastAgentCleanup.skipped) ? state.lastAgentCleanup.skipped : 0,
          failed: Number.isFinite(state.lastAgentCleanup.failed) ? state.lastAgentCleanup.failed : 0,
          cause: typeof state.lastAgentCleanup.cause === 'string' ? state.lastAgentCleanup.cause : null,
          dryRun: state.lastAgentCleanup.dryRun === true,
        }
        : null,
      limits: AGENT_CLEANUP_LIMITS_NOTE,
    },
    // 早期版本 R6：面板五数（在册/活跃/待命/进回收站/已删除；分母=DSH catalog 全量）。
    agentsPanel,
    counts: {
      tickets: ticketRows.length,
      chains: chainRows.length,
      // 早期环4：**活跃任务去重口径**（四处同口径之一；单点实现 active-tasks.js）。
      activeTasks: { ...activeTaskStats },
      // 顶层执行单元已取消（2026-12-02）：原 `counts.ticketsTopLevel` 已删除（面板顶层区已删，无消费者）。
      // 早期版本 / F9-C R2：废弃（abandoned）只读计数（票+链；终态，⛔ 不计活跃/失败/超时）。
      abandoned: ticketAbandonedCount + chainAbandonedCount,
      // R5 / G3a（概念收敛·展示层）：口径说明改用对外三词（「执行单元」取代「环票」）。
      // ⚠ 语义逐字不变：`tickets`（total/byStatus/rows）仍**含链内执行单元明细**、⛔ 仍不可与 activeTasks 相加。
      // 文案单一来源 = host/display-terms.js#buildTicketsScopeText（键名 `ticketsScope` 保留，⛔ 不改 API）。
      ticketsScope: buildTicketsScopeText(),
      workers: workerRows.length,
      pendingApprovals: pending.count ?? 0,
      drift: drift.count ?? 0,
      // 早期版本：待总管审阅（needs_you + review.pending）≠ 需要人，单列计数。
      reviewPending: reviewPendingCount,
      // 早期版本 [追加要求 C]：顶部「N 项需要你」只统计 needs-user；内部等待单列 processing。
      attention: { ...attentionCounts },
      // 早期版本：子代理退役看板计数（在册/活跃/可退役 + 里程碑最近一次清理结果）。
      agents: {
        ...agentStats,
        lastCleanup: isObject(state) && isObject(state.lastAgentCleanup)
          ? {
            at: typeof state.lastAgentCleanup.at === 'string' ? state.lastAgentCleanup.at : null,
            archived: Number.isFinite(state.lastAgentCleanup.archived) ? state.lastAgentCleanup.archived : 0,
            skipped: Number.isFinite(state.lastAgentCleanup.skipped) ? state.lastAgentCleanup.skipped : 0,
            failed: Number.isFinite(state.lastAgentCleanup.failed) ? state.lastAgentCleanup.failed : 0,
            cause: typeof state.lastAgentCleanup.cause === 'string' ? state.lastAgentCleanup.cause : null,
            dryRun: state.lastAgentCleanup.dryRun === true,
          }
          : null,
        limits: AGENT_CLEANUP_LIMITS_NOTE,
      },
      // 早期版本 [追加要求 B]：待你裁定（escalated/needsUser）单列。
      // 早期环1 A：**该字段升级为「待你裁定」统一聚合总数**（四来源同源；
      // `needsAttentionOf` 唯一实现，与 superagent_status.needsAttention / 周期自检行一致）。
      // 早期版本 / F9-E E2：followups 来源退役（不再有 `counts.followupsNeedsUser` 旧口径）。
      needsUser: needsAttention.total,
      // 统一聚合明细（四来源计数；items 有界 50，见 needs-attention.js）。
      needsAttention: {
        total: needsAttention.total,
        bySource: { ...needsAttention.bySource },
        // G4-R2b（E5 口径统一）：本聚合的**全源 tidy 扣除数**（只增字段；与 `counts.attention.tidyHidden`
        // 同口径可核：`counts.attention.needsUser + tidyHidden` 与「未扣 tidy 的聚合总数」一致）。
        // ⚠ `bySource.tidyHidden`（G4-R2a）语义不变 = **hold 源专项扣除数**，不与之互相覆盖。
        tidyHidden: Number.isFinite(needsAttention.tidyHidden) ? needsAttention.tidyHidden : 0,
        items: needsAttention.items,
        truncated: needsAttention.truncated,
        scope: needsAttention.scope,
        // 早期版本 / F9-D R2：按对象归并的**单视图**（同一票/链只 1 个 subject，
        // `sources` 可列 watchdog+escalations；⛔ 不改 total/bySource 口径、⛔ 不删两本账）。
        subjects: needsAttention.subjects,
        subjectCount: needsAttention.subjectCount,
        duplicateSubjectCount: needsAttention.duplicateSubjectCount,
      },
      // 早期版本 D2-R3（P5）：每轮上下文划分待办计数（只读；⛔ 不进 needsUser/attention 聚合）。
      contextAttributionPending: isObject(contextAttribution) ? contextAttribution.pendingCount : 0,
      contextAttributionScopeReorgs: isObject(contextAttribution) ? contextAttribution.scopeReorgsPending.length : 0,
      // 早期环1 B：父单交付统计口径（四处同源之一）。
      delivery: { ...delivery, convertedBy: { ...delivery.convertedBy } },
    },
    tickets: {
      total: ticketRows.length,
      byStatus: countBy(ticketRows, (row) => String(row.status ?? 'unknown')),
      // 早期版本 / F9-A R2：只读展示相位计数（state-catalog 派生；未知值 ⇒ unknown；
      // ⛔ 不改既有 byStatus 语义/键，旧消费方零变化）。
      byPhase: ticketByPhase,
      // 早期版本 / F9-C R2：废弃票计数（折叠区标题=本值；只读）。
      abandoned: ticketAbandonedCount,
      rows: ticketRowList,
    },
    chains: {
      total: chainRows.length,
      byStatus: countBy(chainRows, (row) => String(row.status ?? 'unknown')),
      // 早期版本 / F9-A R2：只读展示相位计数（同 tickets.byPhase 口径；只增字段）。
      byPhase: chainByPhase,
      // 早期版本 / F9-C R2：废弃链计数（折叠区标题=本值；只读）。
      abandoned: chainAbandonedCount,
      rows: chainRowList,
    },
    // 早期版本 / F9-E E2：顶层 `followups` 面板数据已停发（推荐待办区退役；旧账本走工具只读兼容）。
    // 早期版本：项目参考文档模块（只给链接列表；不做全量渲染，点击打开文件）。
    // 早期版本 R2 [H3]：置顶必读 A/C/D/E 组 + 缺失行（exists:false）——行由 collectReferenceDocs 构建。
    referenceDocs: Array.isArray(deps.referenceDocs) ? deps.referenceDocs : [],
    // 早期版本 R2 [H4]：面板底部只读「设置」区投影（派生自 R1 schema；数据由 installBoard GET provider 注入）。
    // ⛔ 非写接口：只有 key/中文名/当前值/默认/范围/影响/改法/风险 只读行；缺失 ⇒ null（客户端显示不可用，不伪造）。
    settingsReadonly: isObject(deps.settingsReadonly) ? deps.settingsReadonly : null,
    // 早期版本：cost 只算总 token（DSH 会话用量字段；取不到如实标不可得）。
    cost: isObject(deps.cost)
      ? deps.cost
      : { available: false, reason: 'session-usage-unavailable', totalTokens: null, tickets: 0, note: 'DSH 会话用量字段不可读 ⇒ 如实标不可得（不估算）' },
    workers: {
      active: workerRows.filter((row) => isLiveWorkerRow(row)).length,
      rows: workerRows.slice(0, MAX_SNAPSHOT_ROWS).map(workerRowForBoard),
    },
    memory: {
      available: memoryStatus.available !== false,
      synced: memoryStatus.synced === true,
      revision: memoryStatus.revision ?? null,
      status: {
        synced: memoryStatus.synced === true,
        revision: memoryStatus.revision ?? null,
        slotCount: Array.isArray(memoryStatus.slots) ? memoryStatus.slots.length : 0,
        driftCount: drift.count ?? 0,
        pendingCount: pending.count ?? 0,
        updatedAt: memoryStatus.updatedAt ?? null,
        memoryDir: memoryStatus.memoryDir ?? null,
      },
      pendingApprovals: { count: pending.count ?? 0, items: Array.isArray(pending.items) ? pending.items.slice(0, 50) : [] },
      drift: { count: drift.count ?? 0, slots: Array.isArray(drift.slots) ? drift.slots.slice(0, 20) : [] },
      slots: Array.isArray(memoryStatus.slots)
        ? memoryStatus.slots.map((row) => ({ slot: row.slot, exists: row.exists === true, bytes: row.bytes ?? 0, mtime: row.mtime ?? null, sha16: row.sha16 ?? null, stale: row.stale === true, archiveDue: row.archiveDue === true }))
        : [],
    },
    guard: {
      installed: guard.installed === true,
      rules: Array.isArray(guard.rules) ? guard.rules : [...GUARD_RULE_IDS],
      maxBlockingWaitMs: guard.maxBlockingWaitMs ?? DEFAULT_GUARD_OPTIONS.maxBlockingWaitMs,
    },
    settings,
  }
}

