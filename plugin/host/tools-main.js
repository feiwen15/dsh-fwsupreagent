/**
 * tools-main.js — M1 main-session tool surface (`superagent_*`).
 *
 * What this file owns (实现稿 §4.1 / docs/M1-接口约定.md §4):
 * - `registerTicketTools(ctx)` registers the main-session tools (当前口径：**47 个定义** =
 * 秘书面注册 44 + 总管专属 3；其中 `SECRETARY_ONLY` 28 / `MAIN_TOOL_NAMES` 16；详见文件末尾
 *   `MAIN_TOOL_NAMES` 上方计数口径注释)：
 * [O4-R2] 用户裁定 A（硬合并）：原 `superagent_archive_restore` 已并入 `superagent_archive`
 *  （单工具 `action:'list'|'apply'|'restore'`，缺省 `list` 只读）⇒ 工具面 48→47、SECRETARY_ONLY 29→28、秘书面注册 45→44。
 * 早期版本/0.6.36 的 23 个定义 = 秘书面 18（含 早期版本 `superagent_followup_update` + 早期版本 `superagent_archive` /
 *   `superagent_session_cleanup`）+ 总管专属 3 + 秘书专属 2：
 *   `superagent_ticket_create|list|show|stop|retry|note`,
 *   `superagent_chain_create|create_from_plan|start|pause|stop|status`, `superagent_status`,
 *   `superagent_compression_status`（早期版本：压缩可观测只读查询）,
 *   `superagent_review`（总管审阅，含 compliance 符合度表 + installRequest 安装请求）,
 *   `superagent_chain_followup_add|update`（总管链 followups）,
 *   `superagent_followup_update`（早期版本 ⑫：顶层 followup triage 收口，秘书/总管两面）。
 *   `superagent_archive`（早期环3：账本全量归档，dryRun 默认 true）。
 *   `superagent_archive_restore`（早期版本 R5：账本归档恢复/撤销=manifest 回注；仅秘书面；缺省只读/dryRun）。
 *   `superagent_session_cleanup`（早期环4：会话/子代理真删核心 list/trash/restore/purge，dryRun 默认 true）。
 *   `superagent_context_attribution`（早期版本 D2-R3/P5：每轮上下文划分 ack/check；仅秘书面=`SECRETARY_ONLY`）。
 *   `superagent_notice_write|clear`（秘书 → 用户 通告便签：落 `.superagent/notices.json`，面板只读；仅秘书面）。
 * - Every `execute(args, exec)` resolves the calling Session's workspace
 *   (`resolveWorkspace`), reads/mutates state through `storage.js` (never the
 *   file directly), calls the pure `tickets.js` / `chain.js` API, and returns a
 *   JSON-safe object. Failures are `{ ok:false, code, message }` — never thrown.
 *
 * Hard constraints (docs/M1-接口约定.md):
 * - ZERO `@deepseek-ai/*` imports (M0 finding: host-plane modules load from the
 *   workspace realpath, where upstream packages are not resolvable). `node:*`
 *   and `ctx.*` only.
 * - No config / no prompts here; `prompts.js` owns the dispatcher prompt.
 * - `index.js` / `package.json` are Lead-owned (Lead calls this from `apply`).
 *
 * Registration shape follows `plugin/host/probe.js` `registerProbes()`:
 * one `ctx.effect(() => ctx.tools.register({...}))` per tool, plain JSON Schema
 * parameters, `output.render` → one text block with the JSON result.
 *
 * Dependency note: `./tickets.js` and `./chain.js` are written by parallel
 * teammates against the same contract. Access is namespaced + tolerant so a
 * renamed helper produces a structured `missing-api` error instead of crashing
 * plugin activation.
 *
 * M6/0.6.90：状态/看板/存档/待你裁定聚合等能力已接入（`superagent_status.note` 正文随 status 族外移到
 * `plugin/host/tools/status.js#STATUS_NOTE`；本条仅保留身份面 M6 版本锚，供 `pack-plugin --check-identity`）。
 */

import { objectSchema, appendEvent, readState, resolveWorkspace, statePathOf, withState } from './storage.js'
// 早期版本 R5-L：工作区比较键实现收口到 host/workspace-root.js#workspaceKeyOf
// （leaf 模块，⛔ 不引入看板依赖；旧私有副本 `workspaceKeyOfPath` 已删除）。
import { SUPERAGENT_DIR, TMP_DIR, resolveWorkspaceRoot, workspaceKeyOf } from './workspace-root.js'
// 早期版本 R7-B2 / R2-14：归档会话集合 provider 单源。
import { archivedSessionIdsOfCtx } from './workspace-registry.js'
import { readFile, readdir, stat } from 'node:fs/promises'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'
import { baseName, hashText, parseCardFiles, parsePlanText, stepsToChainTasks } from './plan.js'
// C6（T-20261204-591）一环一回退点：`list`（只读）与 `restore`（事务性）——
// 判据/布局单一来源 `revert-target.js`、清单 `revert-ring.js#listRevertRings`、
// 事务（全量预检 → 持锁 → undo 点 → 临时名/rename/回读核 sha → 失败反做）`revert-restore.js`。
// ⛔ 本文件不内联第二份回退逻辑；两个工具不进 `TOOL_DEFS`（见下方「C6 回退工具」段的口径说明）。
import { listRevertRings } from './revert-ring.js'
import { recentRestoreJournalRows, restoreRevertUnit } from './revert-restore.js'
import * as tickets from './tickets.js'
import * as chains from './chain.js'
// 环 10：票类型（类A/B/C）显式标记归一 —— 建链/建票工具层做结构化校验（⛔ 执行者不得自标：
// 执行者面工具白名单不含 ticket_create/chain_create，结构性保证）。
import { normalizeDeliveryClass } from './ticket-class.js'
// 早期环 T：动工前必读上下文（contextRefs）
// 字段归一/存在性校验/读取门禁/任务卡段/审计 payload（纯逻辑 + 只读 stat；单一来源 host/context-refs.js）。
import * as contextRefs from './context-refs.js'
// 早期版本 F6 环2：建链 ctx 注入（返回体描述符/排链估算/审计；单一实现=context-inject.js）。
import * as contextInject from './context-inject.js'
// C2 / 2026-12-01（scope 三件套）：scope 级 A 档单文件 ctx 生成（复用 context-export.js 单源；fail-soft）。
import * as contextExport from './context-export.js'
// 早期版本 D2-R3（P5）：每轮上下文划分 ack/check（工具层只做参数
// 校验 + withState 事务 + 结果整形；纯逻辑/映射写回单源=host/context-attribution.js + P3 context-export.js）。
import {
  CONTEXT_ATTRIBUTION_ACTIONS,
  CONTEXT_ATTRIBUTION_TOOL_NAME,
  CONTEXT_MAPPING_REL,
  createContextAttributionToolHandler,
} from './context-attribution.js'
// 早期环 T：无活动 scope 绑定的创建确认门复用 S 环 scope 活动门
// （纯函数单源；⛔ 不重复实现 scope 活跃判定）。
import { scopeActivityOf } from './idle-activation.js'
// 早期版本 / 0.6.37 环2：工具面状态枚举/重试/终态判定走统一六态。
import { deriveTicketNeedsYouReason, fromChainStatus, fromTicketStatus, isReviewPending, isTerminalEquivalentTicket, legacyViewCountsOf, normalizeChain, normalizeState, normalizeTicket, queuedMarkerProjectionOf } from './status-normalize.js'
// 早期版本 / 0.6.37 环4：`superagent_status` 增 activeTasks
// （与 board/client/watchdog 四处同口径；`tickets` 仍为含执行单元明细，⛔ 不可相加）。
import { activeTasksOf } from './active-tasks.js'
// R6 / G3b（概念收敛 · 对外三词）：工具描述里的口径句/名词**不再手写**，一律取 host/display-terms.js
// （⛔ 不改工具名/参数/返回字段；只换描述文本）。
import { buildActiveTasksScopeText } from './display-terms.js'
// 早期版本 / 0.6.38 环1 A：`superagent_status.needsAttention` / `ticket_list(needs_you)` 文案
// 与看板 counts/周期自检行**同一聚合函数**（needs-attention.js 单点实现）。
import { needsAttentionOf } from './needs-attention.js'
// 早期版本 / 0.6.56 批1 B2：
// `superagent_status` 的 followups 读入口（推荐待办/待你裁定明细）。数据源与看板同源、有界 50 行 +
// 字节预算；⛔ 不新增独立 followup 工具（只扩 status 返回体）。
// 实现从 `followup-view.js`（纯模块）import —— 保持 早期版本 S3「工具层零看板依赖（不 import board.js）」不变量
// （board.js 仍 re-export 同名函数，m85 测试同时断言 board.buildFollowupListView 可用）。
import { buildFollowupListView } from './followup-view.js'
// 早期版本 / 0.6.38 环1 B：`superagent_status.tickets.delivery` 父单交付统计口径
// （与 board counts.delivery / client 面板 / 自检 summary 同源单点实现）。
import { deliveryStatsOf } from './delivery-stats.js'
// 早期版本 / 0.6.37 环3：统一暂停/恢复工具（秘书面；
// 执行体在 index.js `setToolHooks.pauseScope/resumeScope`，工具层只做参数校验/结果整形/审计透传）。
// 早期版本b R4：pause 增 `subagents`
// （keep 缺省=现行；interrupt=取消在飞子代理 turn 且保留会话身份可续），不新增工具。
import { PAUSE_SCOPES, PAUSE_SUBAGENTS } from './pause-core.js'
// 早期环4：暂停审核 AI 门的来源取值（工具面 enum）。
// 缺省 user（用户明话/用户配置的作息定时/未知来源）⇒ 直通 applied；仅显式 secretary=秘书/lead 自主判断 ⇒ 过独立审核 AI；
// rhythm=作息定时（可选显式）⇒ 同 user 直通。缺省必须向后兼容现有不传 source 的作息定时/脚本调用。
import { PAUSE_AUDIT_TOOL_SOURCES } from './pause-audit.js'
// 链 followups（推荐后续/未完成/风险）：模型层在 chain-followups.js，
// 工具层只做参数校验 + withState 事务 + 事件审计（不复制状态机逻辑）。
import * as followups from './chain-followups.js'
// 早期版本 / 0.6.31 Ring1 ⑫
//
// 顶层 `state.followups` 的 triage 写入纯逻辑（链内 id 由工具层委托 chain-followups.updateFollowup）。
import * as followupUpdate from './followup-update.js'

// 早期版本：子代理退役（归档）工具（手动盘点/补跑；默认 dryRun=true）。
import { AGENT_CLEANUP_LIMITS_NOTE } from './agents-cleanup.js'
// 早期版本：压缩可观测只读工具（P1）+ 项目公告元数据暴露。
import { probeCompactionService } from './compression.js'
// 早期版本 / 0.6.35 Ring4：压缩计数分类（根会话成功 / 子会话待 lead 代压缩）+ fallback 快照状态。
import { COMPRESSION_DELEGATION_MAX_KEYS, COMPRESSION_DELEGATION_TTL_MS, compressionCountersSummaryOf, recentCompressionDelegationsOf } from './compression-delegation.js'
// 早期版本 R4：里程碑跳过只读显示 —— events.jsonl 尾部审计事件只读投影。
import {
  milestoneSkipRowOf,
  milestoneSkipSummaryOf,
  readCompressionFallbackStatus,
  readMilestoneSkipOf,
} from './compression-observability.js'
// F11/R3：已核实清单（verifiedReadings）**只读回显**——
// 读既有 compaction 记录的新增字段（旧记录无字段 ⇒ 空清单，不报错）；与 compress-tool 共用同一 leaf（⛔ 第二套口径）。
import { verifiedReadingsEchoOf } from './verified-readings.js'
// F11/R4：
// CONTEXT BREAKDOWN（只读）：tool/text/summaries token/占比 + 压缩块账本 bN→seq + 最近决策行。
// 单一来源 leaf（纯函数 + 只读会话日志；⛔ 不写账本/state、不改压缩行为）。
import { buildBreakdownFromSessionLog, buildBreakdownFromState } from './context-breakdown.js'
// 早期版本 R2：M5 引擎状态只读（state.compressionEngine 证据；不伪造）。
import { forceQueueObservabilityOf, readM5EngineStatus } from './m5-compaction-bridge.js'
import { announcementMetaOf } from './announcement.js'
// 早期版本：User 备注收件箱（panel → notes.json；秘书面 superagent_note_list/consume）。
import { consumeNotes, formatNotesBlock, noteTargetVisibleTo, readNotes } from './notes.js'
// 秘书 → 用户 通告便签（写入口仅秘书面工具；落 `.superagent/notices.json`）。
import { clearNotices, noticesViewOf, writeNotice } from './notices.js'
// 早期版本 / 0.6.31 Ring2 ⑭：分层升级只读/回执工具（总管面 + 秘书面）。
// 纯逻辑复用 host/escalation.js（回执事件 escalation/acked 与 state.escalations 账本同源）。
import { ESCALATION_CAP, ackEscalationRow, summarizeEscalations } from './escalation.js'
// 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 总管注册名合法性校验（与 DSH 同口径）。
// 早期版本 Ring2 B2：`ringManagerOf` 用于 chain_append 的总管面权限校验（当前环总管）。
// 早期版本 A3/7：+`normalizeManagerRotation`（缺名门按 rotation 分流；复用既有单一来源）。
import { isValidAgentName, normalizeManagerRotation, perChainManagerNameOf, ringManagerOf } from './manager-rotation.js'
// 早期版本 A3/7 [E1]：总管命名/占用检测/nextActions **纯逻辑单一来源**（新建 A 文件；与 Chain B2 D7 共用，⛔ 不重复实现）。
import {
  AVOID_ARCHIVED_MANAGER_NAME_NOTE,
  buildManagerMissingActions,
  managerFailureOf,
  resolveManagerNameForCreate,
} from './manager-naming.js'
// 早期版本 A3/7 [E1]：占用检测事实源 —— `state.managers` 持久注册表 + 归档 seeds（只读纯函数，fail-soft）。
import * as managers from './managers.js'
// 早期版本 R4：总管 name→sessionId 解析的
// catalog 投影兜底（只读 DSH 子会话目录；宿主 sessionQuery 优先 → projcache 兜底；永不抛）。
import { createSubagentCatalogReader } from './subagent-catalog.js'
// 早期版本 A3/7 [E1]：live/注册总管候选只读枚举（teams.js fail-soft；用于 per-chain/reuse 缺名解析）。
import { managerCandidates } from './teams.js'
// 早期版本 Ring3 C1：env/habits 分层只读视图（`superagent_status.promptLayers` = 校验/盘点路径）。
// 早期版本 R11-I：视图含只读 `budget`（10K/7K/3K token 预算 warn-only 告警；超限只标红不阻断）。
import { layerStatusForBoard } from './prompt-layers.js'
// 早期版本 / 0.6.36 环3：账本全量归档
// （dryRun 默认 true；只移不删 + manifest/README + 幂等 + fail-soft；写路径只走 withState）。
import {
  DEFAULT_LEDGER_ARCHIVE_SCOPE,
  LEDGER_ARCHIVE_SCOPES,
  listLedgerArchives,
  runArchive as runLedgerArchive,
  runLedgerRestore,
} from './ledger-archive.js'
// 早期版本 / 0.6.36 环4：会话/子代理
// 真删核心（回收站式 list/trash/restore/purge；dryRun 默认 true；工具层只做参数校验，执行体由
// index.js setToolHooks.sessionCleanup 注入真实 DSH seam deps）。
import {
  MAX_BATCH_IDS as SESSION_CLEANUP_MAX_IDS,
  SESSION_CLEANUP_ACTIONS,
  SESSION_CLEANUP_LIMITS_NOTE,
} from './session-cleanup.js'
// 早期版本 / 0.6.37 环6：秘书面自检控制
// （`superagent_watchdog_control`：status/set/hold/resume/holds；仅秘书面注册；set 即时生效；
//  hold 写 per-workspace 账本 `state.watchdog.holds` 供周期自检/巡检叠加静默；审计事件）。
// 工具层只做参数校验 + fireHook('watchdogControl')，执行体在 index.js（saveSettings/reschedule/withState）。
import {
  WATCHDOG_CONTROL_ACTIONS,
  WATCHDOG_CONTROL_LIMITS,
  WATCHDOG_HOLD_SCOPES,
} from './watchdog-control.js'
// 早期版本 / 0.6.40 环1：授权范围账本（scope）核心
// （状态全派生/依赖投影/资源占用/门都在 scopes.js；本层只做参数校验 + 事务 + 审计；建票唯一入口=手动 release）。
import * as scopes from './scopes.js'
// 早期版本 / F9-B R4：票/链驱动 item.state 的**同一驱动实现**（叶子模块）——
// scope_release/scope_update bind 在事务内调用，保证「建票/绑定 ⇒ running（已 done 目标 ⇒ done）」与票状态机一致。
import { applyTicketDrivenItemStatesOf, applyChainDrivenItemStatesOf } from './scope-item-driver.js'
// 早期版本 / F9-C R1：废弃审核走**同一 Q12 审核门**（kind=abandon；⛔ 不新造通道）。
import { SCOPE_AUDIT_KINDS, buildScopeReviewRecordOf, scopeAuditVerdictCardOf } from './scope-audit.js'
// 早期版本：scope_list 的并发槽读数（只读 workspace settings；⛔ 不新增 settings 键）。
import { readWorkspaceSettings, resolveRuntimeConfig } from './runtime-config.js'

// [O3-R1] 从外移的 plugin/host/tools/*.js 引入（原 27 导出名保持不变：见 export ... from 行）。
import { LIMITS, enumArg, errorPayload, fail, intArg, plain, sessionIdOf, stringArg } from './tools/args.js'
import { apiOf, asTicket, ticketStatusValues, ticketSummary } from './tools/views.js'
import { contextRefsInputOf, contextRefsRejectPayload } from './tools/context-helpers.js'
import { ABANDON_ACTIONS, abandonAuditGateOf, abandonFaceForbiddenOf, applyScopeBindOf, isScopeObject, scopeAuditInvokeOf, scopeItemWriteAuditOf, textOfScope, validateBindTargetOf } from './tools/scope-helpers.js'
import { fireHook, setToolHooks, toolHooks } from './tools/hook-state.js'
import { TICKET_SHOW_FIELD_WHITELIST, ticketAbandonTool, ticketCreate, ticketList, ticketNote, ticketRetry, ticketShow, ticketStop, ticketWaitForReport } from './tools/ticket.js'
import { agentCleanup, archiveTool, sessionCleanupTool, watchdogControlTool } from './tools/archive-cleanup.js'
import { ticketReview } from './tools/review.js'
import { chainFollowupAdd, chainFollowupUpdate, chainManagersSetTool, escalationAckTool, escalationListTool, followupUpdateTool, handoverTool } from './tools/ops.js'
import { chainAbandonTool, chainAppend, chainCreate, chainCreateFromPlan, chainPause, chainStart, chainStop, pauseUnified, resumeUnified } from './tools/chain.js'
import { chainStatusTool, compressionStatusTool, statusTool } from './tools/status.js'
import { getCtxClosure, setCtxClosure } from './tools/shared.js'
// O7-R1（2026-12-03 领导裁定 E1）：家族工具（ticket/scope）的 action 分发 + 参数合并 + 面级权限；
// 以及 16 个旧名的兼容薄壳（⛔ 不进 TOOL_DEFS / ALL_TOOL_NAMES 计数）。
import {
  SCOPE_ACTION_DESCRIPTION,
  SCOPE_ACTIONS,
  SCOPE_FAMILY_DESCRIPTION,
  TICKET_ACTION_DESCRIPTION,
  TICKET_ACTIONS,
  TICKET_FAMILY_DESCRIPTION,
  buildFamilyDef,
  scopeFamilyFaceGate,
  ticketFamilyFaceGate,
  // O7-R1 档2（五对成对合并）：
  ESCALATION_ACTION_DESCRIPTION,
  ESCALATION_ACTIONS,
  ESCALATION_FAMILY_DESCRIPTION,
  NOTE_ACTION_DESCRIPTION,
  NOTE_ACTIONS,
  NOTE_FAMILY_DESCRIPTION,
  NOTICE_ACTION_DESCRIPTION,
  NOTICE_ACTIONS,
  NOTICE_FAMILY_DESCRIPTION,
  PAUSE_ACTION_DESCRIPTION,
  PAUSE_ACTIONS,
  PAUSE_FAMILY_DESCRIPTION,
} from './tools/family-params.js'
import { PAIR_SHIM_TOOL_NAMES, SHIM_TOOL_NAMES, buildShimTools } from './tools/family-shims.js'

// [O3-R2] 从外移的 plugin/host/tools/*.js 引入（scope 族 + session-ops；原 27 导出名保持不变）。
import { scopeAbandonTool, scopeAddTool, scopeArchiveTool, scopeCreateTool, scopeDropTool, scopeListTool, scopeReleaseTool, scopeSyncTool, scopeUpdateTool } from './tools/scope.js'
import { contextAttributionTool, noteConsumeTool, noteListTool, noticeClearTool, noticeWriteTool, settingsListTool } from './tools/session-ops.js'
export { CONTEXT_INJECT_RETURN_BODY_MAX_BYTES, TRIM_TOOL_OUTPUT_DIR, TRIM_TOOL_OUTPUT_MAX_TOKENS, estimateToolOutputTokens, trimToolOutput } from './tools/output.js'
export { FOLLOWUPS_DEPRECATED_MARK } from './tools/ops.js'
export { STATUS_COUNTERS_SCOPE, statusCountersOf } from './tools/status.js'
export { TICKET_LIST_COMPACT_LIMITS, chainManagerSplitOf, describeTicketCreateNext } from './tools/views.js'
export { TICKET_SHOW_COMPACT_LIMITS, TICKET_SHOW_FIELD_WHITELIST, WAIT_FOR_REPORT_LIMITS } from './tools/ticket.js'
export { getLastHookError, hasHook, setHookTrace, setToolHooks } from './tools/hook-state.js'
export { managerTicketCreateRouteErrorOf } from './tools/manager-name.js'

/** All tool names this module registers (docs/API-probe style, also used by tests). */
export const TOOL_NAMES = Object.freeze([
  'superagent_ticket_create',
  'superagent_ticket_list',
  'superagent_ticket_show',
  // 早期版本 R1 W1：正规等待动作
  // （总管/秘书面共享只读面：报告就绪返指针；未就绪立即返 pending + 结束回合/冷唤醒指引；⛔ 不阻塞/不轮询）。
  'superagent_wait_for_report',
  'superagent_ticket_stop',
  'superagent_ticket_retry',
  'superagent_ticket_note',
  'superagent_chain_create',
  'superagent_chain_create_from_plan',
  // 早期版本 / 0.6.46 环2 B2
  // 末尾追加/编辑环（总管面+秘书面共享面）。
  'superagent_chain_append',
  'superagent_chain_start',
  // [O7-R1 档2 · T-20261203-507] chain_pause 并入 chain_start（旧名走 SHIM 薄壳）。
  'superagent_chain_stop',
  'superagent_chain_status',
  // 早期版本 / 0.6.37 环3：统一暂停/恢复（仅秘书面；scope=chain|ticket|workspace）。
  // [O7-R1 档2] pause + resume → `superagent_pause({action:"pause"|"resume"})`。
  'superagent_pause',
  'superagent_status',
  // 早期版本：压缩可观测（P1；秘书/总管面，executor 面不装）。
  'superagent_compression_status',
  // 审阅门 R1：只给总管面的工单/链工具（approve/reject）。
  'superagent_review',
  // 早期版本c 链 followups（推荐后续/未完成/风险）：只给总管面。
  'superagent_chain_followup_add',
  'superagent_chain_followup_update',
  // 早期版本 / 0.6.31 Ring1 ⑫：顶层 followup triage 写入（秘书面 + 总管面都注册）。
  'superagent_followup_update',
  // 早期版本 / 0.6.31 Ring2 ⑭：20 分钟分层上报 —— 只读列表 + 回执（总管面 + 秘书面）。
  // [O7-R1 档2] escalation_list + escalation_ack → `superagent_escalation({action:"list"|"ack"})`。
  'superagent_escalation',
  // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 每环总管注册（仅秘书面）。
  'superagent_chain_managers_set',
  // F10 R2：会话接管 handover（仅秘书/lead 面）——
  // 迁移活跃链/未终态票 originSessionId 到新 lead（⛔ 不建票/不派新票/不改业务状态）。
  'superagent_handover',
  // 早期版本：不用的子智能体归档/退役（手动盘点/补跑；自动里程碑清理在流程内）。
  'superagent_agent_cleanup',
  // 早期版本：User 备注收件箱（面板写、秘书读；待读计数/主动读取清空）。
  // [O7-R1 档2] note_list + note_consume → `superagent_note({action:"list"|"consume"})`。
  'superagent_note',
  // 秘书 → 用户 通告便签（写入口仅秘书面；面板只读展示）。
  // [O7-R1 档2] notice_write + notice_clear → `superagent_notice({action:"write"|"clear"})`。
  'superagent_notice',
  // [O4-R2] 账本归档 / 恢复统一入口（原 `superagent_archive_restore` 已合并进来）：
  // action 缺省 list=只读列归档（零写入）；apply=账本全量归档（原 archive 语义）；restore=manifest 回注恢复。
  'superagent_archive',
  // 早期版本 / 0.6.36 环4：会话/子代理真删核心（回收站式 list/trash/restore/purge；dryRun 默认 true）。
  'superagent_session_cleanup',
  // 早期版本 / 0.6.37 环6：秘书面自检控制（仅秘书面注册；
  // status/set/hold/resume/holds；set 即时生效；hold TTL 静默；⛔ 不能关真异常告警/L1–L3）。
  'superagent_watchdog_control',
  // 早期版本 / 0.6.40 环1：授权范围账本 6 工具
  // （`scope_list` 归 MAIN；create/sync/update/release/archive 仅秘书面，见 SECRETARY_ONLY_TOOL_NAMES）。
  // 早期版本 S 环：彻底删除 `superagent_scope_hold`（hold/冻结机制）⇒ scope 工具 7 → **6**。
  // 早期环 V：+`scope_drop`（软删 excluded）+`scope_add`（显式加项）⇒ **8**。
  'superagent_scope_create',
  'superagent_scope_sync',
  'superagent_scope_list',
  'superagent_scope_update',
  'superagent_scope_release',
  // 早期版本 / 0.6.45 环1：已收口 scope 归档（仅秘书面；只读隐藏，不删项）。
  'superagent_scope_archive',
  // 早期环 V [Q14/Q18 ⑧]：scope 项增删通道（软删 excluded + 显式加项；仅秘书面；必须过 Q12 审阅门）。
  'superagent_scope_drop',
  'superagent_scope_add',
  // 早期版本 / F9-C R1：显式废弃
  // （abandoned＝需求取消/放弃；仅秘书/lead 面；Q12 审核门；级联默认不自动须显式 cascade；action=restore 反向恢复）。
  'superagent_ticket_abandon',
  'superagent_chain_abandon',
  'superagent_scope_abandon',
  // 早期版本 R1：设置口径按需查询（只读；仅主会话 lead/秘书面注册；
  // ⛔ 设置清单不常驻提示词——由本工具按需查，schema 单一来源=board.js#SETTINGS_RULES）。
  'superagent_settings_list',
  // 早期版本 D2-R3（P5）：每轮（会话轮次）上下文划分 ack/check
  // （仅秘书/lead 面=SECRETARY_ONLY；判断归 lead；⛔ 代码不判归属/⛔ 不改链派发门禁）。
  CONTEXT_ATTRIBUTION_TOOL_NAME,
])



// ---------------------------------------------------------------------------
// registrations
// ---------------------------------------------------------------------------

/** Shared output contract: one text block carrying the JSON result. */
const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * Wrap a handler into the tool contract: JSON args in, JSON result out, no throws.
 * 早期版本 Ring2 B2：`face` = 本次注册所属会话面（`secretary`=无 only 的秘书/lead 面；
 * `manager`=传 only 白名单的总管面）。作为第 4 个参数透传给 handler，供**权限校验**
 * （如 `superagent_chain_append`：总管面须是本链当前总管；秘书/lead 面放行）。
 * 第 5 个参数 `guard` 承载**显式面约束**（如
 * `managerRouteGate`：总管面建票仅 route=executor）——用显式选项而**不是**靠 `only` 推断，
 * 避免"测试/脚本用 only 注册单工具"被误当总管面。旧 handler 忽略第 4/5 参 ⇒ 零行为变化。
 */
function wrap(handler, face, guard) {
  // `revertListTool` / `restoreTool` 的签名是 `(args, exec[, face])`：**没有** ctx 形参
  // （旧 `wrap` 把 ctx 当第 1 参塞进去 ⇒ args = ctx、exec 丢失 ⇒ 工作区解析回 cwd = 插件自身工作区；C8 实测）。
  // 其余 handler 仍是 `(ctx, args, exec, …)` 老契约 ⇒ 只对 revert 两个工具走新路径。
  const revertStyle = handler === revertListTool
  return async (args, exec) => {
    try {
      const safeArgs = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
      if (revertStyle) return plain(await handler(safeArgs, exec, face))
      return plain(await handler(getCtxClosure(), safeArgs, exec, face, guard))
    } catch (error) {
      return errorPayload(error)
    }
  }
}

// R6 / G3b：对外名词换「执行单元」（`ticketId` 参数名/返回字段一律不变；值仍是 T-… 号）。
const ID_PARAM = { type: 'string', description: '执行单元号（内部字段 ticketId），如 T-20261112-001' }

/** Parameters for `superagent_ticket_list` (status enum comes from tickets.js at load time). */
function listToolParameters() {
  return objectSchema({
    status: { type: 'string', enum: ticketStatusValues(), description: '只列该状态（缺省=全部；状态值含 abandoned=已废弃——需求取消的终态，⛔ 失败/完成）' },
    route: { type: 'string', enum: ['self', 'executor', 'manager'], description: '只列该路由（缺省=全部）' },
    limit: { type: 'integer', minimum: 1, maximum: 200, description: '最多返回条数，缺省 50' },
    // 早期版本 R2 B4：列表裁剪参数（缺省 false=逐字节不变的旧行投影）。
    compact: { type: 'boolean', description: '（可选）true=精简行投影（id/title/status/route/chainId/updatedAt/resultSummary≤120/evidenceCount + limits；缺省 false=完整 ticketSummary，行为不变）' },
  })
}

/** name → { description, parameters, handler }. */
// ---------------------------------------------------------------------------
// O7-R1（2026-12-03 领导裁定 E1）：ticket_* 7→1 + scope_* 9→1 家族化。
// 下列常量是**逐字提取的旧 TOOL_DEFS 子定义**（name/description/parameters/handler 一字未改；
// 源码屏蔽注释 // 行原样保留 —— 承载既有测试口径词锚），只作家族 action 的分发源。
// ⚠️ 必须在 TOOL_DEFS 之前定义（const 不提升）。
// ---------------------------------------------------------------------------
const TD_TICKET_CREATE = {
  name: 'superagent_ticket_create',
  description:
    '接活（主会话核心工具）：把用户委托的一件事登记成一个执行单元。使用时机：需要跟踪/派执行者的可验证工作；问答、解释、单文件小改不建单，直接做。route：self=本会话做（简单小活/单命令）；executor=派执行者（独立长活，缺省）；manager=总管排链（重活）。拿不准先只问用户一个问题，不要猜。verbatim 必须逐字保留用户原话。总管面只能 route="executor"（manager/self 由秘书面发起，代码级拒绝）。**无链任务已取消**（2026-12-02 用户明话「不搞无链任务了，干脆一环链也可以啊」）：轻量小活直接做、不建票；其余任务一律走任务链（1 环亦可）；无链 self/executor 顶层票照常落票但返回软警告 `warning.code="ticket/chain-required"`（内部路径白名单不警告）。',
  parameters: objectSchema(
    {
      title: { type: 'string', description: '一句话执行单元标题（≤200 字符），动词开头' },
      verbatim: { type: 'string', description: '用户原话逐字摘录（不要改写）；缺省时用 task' },
      task: { type: 'string', description: '结构化任务说明：要做什么、边界、验收标准（链内执行单元另在开头写 3–5 行【意图切片】块：目标/为什么/边界/用户原话摘录；插件渲染为执行者卡独立段，无该块则卡与旧版一致）' },
      delivery: { type: 'string', description: '交付要求（报告格式/测试要求），缺省跟随全局默认' },
      route: { type: 'string', enum: ['self', 'executor', 'manager'], description: 'self=本会话自办（简单小活）；executor=派执行者（独立长活，缺省）；manager=发给总管排链（重活）。总管面只能 executor（manager/self 由秘书面发起，代码级拒绝）' },
      // 早期版本 A3/7 [E1-1]：缺名门 —— 缺省不再猜默认名 `manager`（per-ticket 必须显式传；per-chain/reuse 由插件解析已注册存活总管）。
      manager: { type: 'string', description: '仅 route=manager 用：总管名。**per-ticket 轮换必须显式传**（如 manager-<YYYYMMDD>-<n>；缺名 ⇒ manager-name-required，插件不猜默认名）；per-chain/reuse 缺名时插件解析本工作区已注册且存活总管，解析不到 ⇒ 结构化错误 + nextActions。⛔ 不要用已归档/被 DSH 永久占用的旧名（如 manager）' },
      // 环 10：显式票类型（缺省不写字段 ⇒ 类A，保守；非法值结构化拒绝）。
      deliveryClass: { type: 'string', enum: ['A', 'B', 'C'], description: '（可选）票类型（三档门禁 Q9）：A=代码/改文件票（缺省；evidence 三件套+tests+summary 全强制，审阅照常）｜B=非代码只读票（只读统计/查询/解释/验证/结论：evidence/tests 不强制，summary 仍强制，审阅保留）｜C=verifyOnly 纯只读验证票（类B + 免总管审阅：报告 done 即自动通过、链照常推进/终态；⛔ 标 C 却声明改源码/配置 ⇒ 自动转人工审阅+告警）。缺省=A（保守）。执行者不得自标（执行者面无建票工具）' },
      // 早期环 T：动工前必读上下文 + 无活动 scope 创建确认门。
      contextRefs: { type: 'array', items: { type: 'string' }, description: '（可选，Q18）动工前必读上下文文件指针（工作区相对/工作区外绝对；相对优先按 settings.taskContextRoot 解析、回退工作区根；只读）。创建时逐条存在性校验：缺失 ⇒ 结构化拒绝 context/missing（零写入）；有 refs 的票 report done 必须带 contextRead。' },
      // 早期版本 F6 环3：建票即代码直接注入任务 ctx（公开 schema 同步；与 chain_create 同口径）。
      contextTaskKey: { type: 'string', description: '（可选，F6）建票 ctx 注入任务寻址（mapping task key 或 v2 树地址 S-…/C-…/T-…）：建票后按该任务 A 档 ctx 注入（预算：总管面 400K / 秘书面 150K tokens；超限从后往前读满预算 + 剩余代码摘要，标来源/范围/⛔ 非逐字依据）。route=manager ⇒ 注入块随总管 assignment 卡交付（总管按 400K 构造）；route=executor ⇒ 只回调用方返回体、⛔ 不注入执行者任务卡（F6 范围外）。缺省 ⇒ 用 contextRefs 与 mapping files[]/exports[] 唯一匹配自动寻址；无寻址 ⇒ 不注入、不加返回字段。fail-soft：解析失败/文件缺失只记一行跳过提示+审计，⛔ 不阻断建票。' },
      confirmSkipScope: { type: 'boolean', description: '（Q12）工作区无「进行中/排队/暂停/收口中」scope 时确认跳过 scope：true=知情继续（落 scope/skip-confirmed 审计）；缺省 ⇒ 返回 scope-confirm-required 且不创建/不派发。' },
      skipScopeReason: { type: 'string', description: '（可选，Q12）确认跳过 scope 的理由（≤300 字，落审计）。' },
    },
    ['title', 'task'],
  ),
  handler: ticketCreate,
}

const TD_TICKET_LIST = {
  name: 'superagent_ticket_list',
  description:
    '列执行单元：查看排队/进行中/等你决定/已完成/**已废弃**等。使用时机：用户问“上次那个做完了吗/现在有哪些活”，或你需要确认重复/进度时。默认按最近更新、最多 50 条；可按 status/route 过滤。**abandoned=已废弃**（需求取消的终态，⛔ 失败/完成/不计超时与升级；默认折叠在面板「已废弃」区，误废恢复用 `superagent_ticket_abandon({action:"restore"})`）。',
  parameters: listToolParameters(),
  handler: ticketList,
}

const TD_TICKET_SHOW = {
  name: 'superagent_ticket_show',
  description:
    '看单个执行单元详情：状态、原话、任务说明、交付要求、时间、结果/备注。使用时机：汇报前、用户问某个执行单元、或 stop/retry 前确认状态。**compact:true**=精简返回体（核心字段 + evidence/tests/summary 有界截断，长票 <10KB）；`fields:[...]`=白名单字段投影（超长文本按项截断）；缺省=全量。全量估算 >3000 token 时自动落 `.superagent/tmp/toolout/<日期>/<会话短号>-<sha16>.json` 并返回 `{ok:true,truncated:true,pointer,...}`（按 pointer 回捞；只读投影，不改账本）。',
  parameters: objectSchema({
    id: ID_PARAM,
    compact: { type: 'boolean', description: '（可选）true=精简返回体（核心字段 + 有界截断；默认 false=全量）' },
    fields: {
      type: 'array',
      items: { type: 'string', enum: [...TICKET_SHOW_FIELD_WHITELIST] },
      description: `（可选）字段白名单投影（最多 30 个；id 恒返回）；允许：${TICKET_SHOW_FIELD_WHITELIST.join(', ')}`,
    },
  }, ['id']),
  handler: ticketShow,
}

const TD_TICKET_STOP = {
  name: 'superagent_ticket_stop',
  description:
    '停止执行单元（仅主会话/用户意图）：用户说“停/别做了”或任务不再需要时用。停止不是删除，可从检查点重试；reason 简述便于审计；执行者会话立即终止。**可选 `supersededBy`（历史取代标记）**：给已被后续执行单元/任务链取代的历史执行单元收口时传后续执行单元号/链号——活跃=正常 stop 后打标；终态=只打 `ticket.supersededBy` 字段（不改状态机），审计 `ticket/superseded`（幂等）。watchdog `interrupted-unhandled`/`manager-archived` 对带标记历史项豁免（真未处理仍报）。**链内当前执行单元守卫（2026-12-02）**：若目标执行单元 `chainId` 非空、且正是该任务链 cursor 指向的**当前环**（链非终态、执行单元非终态），未带 `confirm:"chain-ring"` 会被**结构化拒绝** `{ok:false, code:"ticket/chain-ring-guard", ticketId, chainId, ring, message, guidance}` 且**零写盘**（不写 state、不落 `ticket/stop`、不停 worker）——停它会冻结 cursor、后续环建不出票；恢复只有 `superagent_ticket_retry`（会重跑执行者）或 `superagent_chain_stop`（停整链）。链外执行单元 / 历史环 / 链已终态 / 执行单元已终态不受守卫。`supersededBy` 通道同样受守卫。',
  parameters: objectSchema({
    id: ID_PARAM,
    reason: { type: 'string', description: '停止原因（≤500 字符），缺省空' },
    supersededBy: { type: 'string', description: '（可选）取代它的后续执行单元号/任务链号（如 T-20261115-046 / C-20261115-010；≤80 字符）。传了即为「取代标记」通道：终态只打标不改状态' },
    confirm: {
      type: 'string',
      enum: ['chain-ring'],
      description: '（可选）`"chain-ring"`＝确认要停**任务链当前环执行单元**（会卡住 cursor，后续环建不出票；恢复只能 ticket_retry 重跑执行者 / chain_stop 停整链）。缺省空 ⇒ 停链内当前环被 `ticket/chain-ring-guard` 拒绝且零写盘',
    },
  }, ['id']),
  handler: ticketStop,
}

const TD_TICKET_RETRY = {
  name: 'superagent_ticket_retry',
  description:
    '重试执行单元：仅对 done/needs_you（含旧 failed/interrupted）有效；paused 请用 resume，状态置 queued 并保留历史。使用时机：用户说“再试一次”或失败原因已解决；不要自动无限重试，拿不准先问用户。**可选 `manager`（仅 route=manager 的任务链入口执行单元）=「重试换 manager」**：把 managerName 改成新总管名后由重派链以新名派单（旧名被 DSH 永久占用/归档导致 manager-missing 不可自愈时用）；新名必须显式给出（建议 manager-<YYYYMMDD>-<n>，避开已归档/占用名）；非法名/非任务链入口 ⇒ 结构化错误且不写盘。',
  parameters: objectSchema({
    id: ID_PARAM,
    manager: {
      type: 'string',
      description: '（可选）重试时换总管名：仅 route=manager 的任务链入口；名字限 1–32 位小写字母/数字/连字符、以字母开头、非 lead；建议 manager-<YYYYMMDD>-<n>（避开已归档/占用名）。缺省=原名重试（行为不变）',
    },
  }, ['id']),
  handler: ticketRetry,
}

const TD_TICKET_NOTE = {
  name: 'superagent_ticket_note',
  description:
    // 早期版本c 文案修正：删掉过时的 "M1 记录…M2 会作为任务输入投递"。
    // 早期版本 Ring2 ⑧：note 写入后若票 running 且有 workerSessionId ⇒ 插件注入一行【执行单元备注】给运行中执行者（幂等/fail-soft）；其它状态只入账本，换轮任务卡带上。
    // R6 / G3b：对外名词三词化（注入行标题仍是该句，⛔ 不改注入机制/字段）。
    '给执行单元补充上下文（只追加、不覆盖）：用户追加要求、修改验收口径、补充线索时用。note 落执行单元 notes（审计可见）；执行单元在运行且有 worker ⇒ 插件立即向该 worker 注入一行「【执行单元备注】<text>」（幂等、fail-soft）；未运行/无 worker 只入账本，换轮/重试时任务卡带上。⛔ 禁止修改用户原话/历史。',
  parameters: objectSchema({ id: ID_PARAM, text: { type: 'string', description: '补充内容（≤4000 字符）' } }, ['id', 'text']),
  handler: ticketNote,
}

const TD_TICKET_ABANDON = {
  name: 'superagent_ticket_abandon',
  description:
    '**显式废弃执行单元**（仅秘书面；用户明话后由秘书执行）：abandoned＝需求取消/放弃，**不是失败/完成**（≠paused「可恢复暂停」）。语义：置 abandoned（真终态；⛔ done 不可废弃；⛔ running 须先 `ticket_stop` 再废弃，避免 orphan worker；活动任务链的当前执行单元⛔直接废弃——先 `chain_abandon({cascade:true})`/`chain_stop`）。**必须过 Q12 独立审核门**（继承秘书上下文 + 触发时刻最新用户原话；unwired/reject/timeout ⇒ **零写入**）。保留记录/attempts/evidence/notes/历史（⛔ 物理删除）；写 `abandonedFrom/At/By/Reason`；事件 `ticket/abandoned`（by/at/reason + 审核结论）。幂等：已 abandoned ⇒ `changed:false`。**`action:"restore"`=误废恢复**（反向；⛔ 不是 retry）：回到原 `abandonedFrom`（running→queued；缺失⇒queued），保留原记录/证据；恢复到 queued 走既有 `ticketRetried` 派发链；事件 `ticket/restored`。',
  parameters: objectSchema({
    action: { type: 'string', enum: [...ABANDON_ACTIONS], description: 'abandon（缺省）=废弃；restore=误废恢复（反向）' },
    id: { type: 'string', description: '执行单元号，如 T-20261125-164' },
    reason: { type: 'string', description: '废弃理由（abandon 必填，≤500 字；落审计并交 Q12 审核 AI 复核）；restore 时可选' },
  }, ['id']),
  handler: ticketAbandonTool,
}

const SD_SCOPE_CREATE = {
  name: 'superagent_scope_create',
  description:
    '建授权范围账本（scope）：从**授权范围源文档**（sourcePath，`文档即授权`：写进文档的项即视为已授权）或 items[] 建账本。解析后**不建票**（永不预建票、**永不自动建票**；**建票唯一入口=秘书显式 `superagent_scope_release`**）。**预绑定/managedBy**：建账本时把 item 绑到既有链/票（`bindings:[{key, managedBy:"C-…"/"T-…"}]` 或 items[] 行内 `managedBy`；目标存在/本工作区/非归档硬校验，⛔ 不新建/不改目标）。幂等：同 title+sourcePath+sourceSha256（或 title+items 指纹）返回同一 scope。sourcePath 允许**工作区外绝对路径（只读，⛔ 不写源文件）**；相对路径必须在工作区内。`dryRun:true` 只出解析预览（零写入）。建账本硬校验：依赖环/自环、未知 dep key、未声明 gate:/resource: ⇒ 拒绝并给可执行错误。**无 hold/绑定窗口/confirm 派生**（dev87 S 环彻底删除；C2 起新增 scope 级 acceptance「执行前冻结」（见 scope_update/首次物化），不是旧的 hold 式创建期冻结机制）。**二选一**：`sourcePath` 与 `items[]` 同传 ⇒ 结构化拒绝 `scope/args-conflict`（⛔ 不静默取其一/不合并；单传行为不变）。**F9-B（schema ≥2；现行 v7）**：新建 item 写持久 `state`（依赖满足且无未完成 gate ⇒ `ready`；否则 `pending`；预绑定/已物化 ⇒ `running`；审计 `itemStates`）。C2（scope 三件套）：可选 `summary`/`acceptance`/`deliverable`/`ctx`（仅秘书面写；acceptance 首次物化冻结）；账本 schema 现行 v7（v1/v2 旧账本读侧 fail-closed ⇒ 按迁移链先迁移）。N-4：`leadSessionId`=scope 单一负责会话（缺省**自动**把调用者上溯 root 写入，A2 起；`""`=显式不设；传 id=显式指定。root 主会话/本工作区/未归档校验通过才写入；幂等命中忽略并返回 `leadSessionIdIgnored:true`）。',
  parameters: objectSchema({
    title: { type: 'string', description: '授权范围标题（≤200）' },
    sourcePath: { type: 'string', description: '（可选）授权范围源文档路径（绝对可工作区外，只读；相对须在工作区内）。与 items[] **二选一**：同传 ⇒ 结构化拒绝 `scope/args-conflict`（不静默忽略 items）' },
    items: {
      type: 'array',
      maxItems: 200,
      description: '（可选）授权项数组 [{key,title,deps?,resource?,est?,route?,note?,managedBy?,evidence?,authz?,authzReason?}]；deps 只接受 item key / gate:<name> / resource:<name>（⛔ 口头依赖）；与 sourcePath **二选一**（同传 ⇒ `scope/args-conflict`）',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string', description: '任务键（如 A1；字母开头、字母数字._-、≤80）' },
          title: { type: 'string', description: '任务标题' },
          deps: { type: 'array', items: { type: 'string' }, description: '依赖（item key / gate:<name> / resource:<name>）' },
          resource: { type: 'string', description: '（可选）独占资源（如 godot-exclusive）' },
          est: { type: 'string', description: '（可选）估时' },
          route: { type: 'string', enum: ['executor', 'manager'], description: '（可选）放行建票路由（默认 executor）' },
          note: { type: 'string', description: '（可选）备注' },
          managedBy: { type: 'string', description: '（可选，预绑定）既有链 id（C-…）或票 id（T-…）：建账本时即纳管（只读投影；⛔ 不新建/不改目标）。与顶层 bindings[] 等价' },
          evidence: { type: 'array', items: { type: 'string' }, description: '（可选）初始证据路径（仅账本记录，不当作完成）' },
          // 2026-12-07（authz 记录批 R3 打回修复）：工具定义层必须暴露入参，否则 additionalProperties:false 会拒/模型看不到。
          authz: {
            type: 'string',
            enum: [...scopes.SCOPE_AUTHZ_ORDER],
            description: '（可选，2026-12-07 authz 记录批）该 item 的授权等级（readonly/strict/suggest/extend/goal；缺省 suggest（L2 建议执行））。**持久只落 item.authz**；authzReason 只进审计事件 + item.note 一行（⛔ 不落 item 字段）。高于 L2（extend/goal）**必须带 authzReason**（用户原话/批准记录）；suggest（L2 默认）不强制；readonly/strict（降级/收窄）可空。',
          },
          authzReason: {
            type: 'string',
            description: '（可选，2026-12-07 authz 记录批）授权等级理由/批准记录（用户原话；≤200 字）。authz 升级（>L2，即 extend/goal）时**必填**；suggest（L2 默认）/降级可空；只进审计事件 + item.note 一行 `[authz] <old>→<new>｜reason=…｜by=…`，⛔ 不落 item 字段。',
          },
        },
        required: ['key', 'title'],
        additionalProperties: false,
      },
    },
    bindings: {
      type: 'array',
      maxItems: 200,
      description: '（可选，预绑定）[{key, managedBy:"C-…"/"T-…"}]：把本次 item 直接绑到既有链/票；目标存在/本工作区/非归档硬校验（⛔ 不新建/不改目标）；sourcePath 按解析 key 绑定',
      items: {
        type: 'object',
        properties: {
          key: { type: 'string', description: 'item key（必须存在于本次建账 items）' },
          managedBy: { type: 'string', description: '既有链 id（C-…）或票 id（T-…）' },
        },
        required: ['key', 'managedBy'],
        additionalProperties: false,
      },
    },
    gates: {
      type: 'array',
      description: '（可选）声明式 gate（`gate:<name>` 依赖必须在此声明；之后用 scope_update 标 done+evidence）',
      items: {
        type: 'object',
        properties: { name: { type: 'string' }, sourceText: { type: 'string' } },
        required: ['name'],
        additionalProperties: false,
      },
    },
    resources: { type: 'array', items: { type: 'string' }, description: '（可选）声明式资源名（`resource:<name>` 依赖需声明；item.resource 自动声明）' },
    // T-20261206-684：跨 scope 依赖门（scope 级可选；只增字段 + 硬校验；⛔ 不升 schema/⛔ 新 settings 键）。
    dependsOn: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string' },
      description: '（可选，T-20261206-684）**跨 scope 依赖门**：直接依赖的 scope id 列表（S-…，≤20，去重保序）。硬校验：目标存在/本工作区/未归档/非自环/无跨 scope 环（现盘图+候选边）⇒ 拒绝并给可执行错误（零写入）。未满足时本 scope 的**未物化项**派生 blocked（reason `scope-dep-not-done:<S-A>`）、新项初值 pending、`scope_release` 硬拒 `scope/dep-blocked`；已物化在飞项不拦。依赖 scope 收口时一次性通知本 scope 的 `leadSessionId`（门开一行，只通知不自动开工）。旧账本无该字段 ⇒ 行为/输出逐字不变。',
    },
    leadSessionId: { type: 'string', description: 'scope 的**单一负责会话**（root 主会话 id）：写入前校验 root（无 parentSession/origin≠subagent/depth=0）+ 本工作区 + 未归档 + 非账本总管/执行者（判据与 lead 解析同源，fail-closed）。**缺省 = 自动**把调用者上溯 root 写为 leadSessionId（`source="caller-root"`；A2 起，身份跟着任务走）；`""` = 显式不设（`source="explicit-empty"`）；传具体 id = 显式指定（`source="explicit"`）。幂等命中同 scope 时忽略并返回 `leadSessionIdIgnored:true`（scope_update 的 lead 写已拒绝；改负责会话用 superagent_handover）' },
    // C2 / 2026-12-01（scope 三件套）：可选只增字段（仅秘书面写；总管面只读）。
    summary: { type: 'string', description: '（可选，C2）scope 摘要 2–3 行（面板摘要来源；≤600 字符）。创建后可改（`""`=清空）' },
    acceptance: {
      type: 'object',
      description: '（可选，C2）验收契约（执行前冻结；首次物化时写 frozenAt/frozenBy，之后 ⛔ 不可改）：交付物类型/证据类型/审阅清单/验证方式/交付格式（至少一项）',
      properties: {
        deliverableTypes: { type: 'array', items: { type: 'string' }, description: '交付物类型（≤20 条，每条 ≤300 字符）' },
        evidenceTypes: { type: 'array', items: { type: 'string' }, description: '证据类型' },
        reviewChecklist: { type: 'array', items: { type: 'string' }, description: '审阅清单' },
        verification: { type: 'array', items: { type: 'string' }, description: '验证方式（可含机械命令口径）' },
        deliveryFormat: { type: 'string', description: '交付格式（≤1000 字符）' },
      },
      additionalProperties: false,
    },
    deliverable: {
      type: 'object',
      description: '（可选，C2）交付物指针（执行后由秘书回填；可覆盖，每次写审计）：path 必填；sha256/bytes 可选',
      properties: {
        path: { type: 'string', description: '交付物路径（≤800 字符）' },
        sha256: { type: 'string', description: '（可选）64 位小写十六进制 sha256' },
        bytes: { type: 'integer', minimum: 0, description: '（可选）字节数' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    ctx: {
      type: 'object',
      description: `（可选，C2）scope 级全量 A 档 ctx 指针：指向**已存在**文件（如 \`${SUPERAGENT_DIR}/context/<scopeId>/_scope.md\`）；工具读取实算 sha256/bytes 存盘，提供 sha256/bytes 时须一致。缺省=创建时自动生成 scope 级聚合 \`_scope.md\``,
      properties: {
        path: { type: 'string', description: 'ctx 文件路径（相对须在工作区内；绝对允许只读）' },
        sha256: { type: 'string', description: '（可选）64 位小写十六进制；提供则须与实算一致' },
        bytes: { type: 'integer', minimum: 0, description: '（可选）字节数；提供则须与实算一致' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    dryRun: { type: 'boolean', description: '（可选）true=只出解析预览，零写入（不建 scope、不建票）' },
  }, ['title']),
  handler: scopeCreateTool,
}

const SD_SCOPE_SYNC = {
  name: 'superagent_scope_sync',
  description:
    '授权范围账本对账（sync）：重解析 sourcePath 与账本对齐（幂等）。**文档即授权**：新增项自动授权入账（**不建票、永不自动建票**；建票唯一入口=秘书手动 scope_release）；文档删除/改 key ⇒ 原 item **保留不删** + note 追加 deferred(reason:source-removed|source-changed) + 事件 `scope/synced` + 结果上报（⛔ 不静默删、不缩范围）。同 key 再现 ⇒ 解除 deferred。源文档缺失/不可读 ⇒ 结构化错误、fail-soft。**F9-B（schema ≥2；现行 v7）**：新增项按 deps/gate 写持久 `state`；缺 state 项按迁移规则补写（只补缺失、幂等；**v1 账本读侧已 fail-closed ⇒ 先跑 `node tools/migrate-v1-v2.mjs`（v1→v2）再跑 `node tools/migrate-v2-v3.mjs`（v2→v3）；v2 账本 ⇒ 先跑 `migrate-v2-v3`**）；同 key 更新 ⛔ 不覆盖既有 state；源文档同 key 再现/undefer ⇒ 同步清 `state=abandoned` 并按 deps/gate 复判回 pending/ready（审计 `stateChanges`）。',
  parameters: objectSchema({
    id: { type: 'string', description: 'scope id（S-xxxxxxxxxx）' },
  }, ['id']),
  handler: scopeSyncTool,
}

const SD_SCOPE_LIST = {
  name: 'superagent_scope_list',
  description:
    '查授权范围账本（**只读**；秘书+总管面都可读）：**派生**状态（planned/blocked/ready/running/done/failed/deferred/needsUser）+ 结构化阻塞原因（deps-not-done/resource-busy/gate-not-done/paused/silent/no-slot/needs-review 等）+ 依赖树 + 进度 + source drift（sha/新增/删除/needsReview）+ 暂停/静默读数。Q18 ⑨：每项带 `contextRefs`（动工前必读上下文指针）与 `contextSummary`（前 2 条 + 共 N 条）；Q18 ⑩：`bindChain(ringIndex)` 项带 `ring{index,number,total,title,text}` 按环投影；Q14：软删项带 `excluded/droppedAt/droppedReason` 且 `excludedKeys/excludedCount` 汇总（不勾销/非阻断/可回捞）。**F9-B（schema ≥2；现行 v7）dual-read**：`schemaVersion≥2` 账本以持久 `item.state`（pending/ready/running/done/abandoned）为生命周期权威（逐项只读 `persistedState`；显式废弃项 `abandoned:true` + `abandonedKeys/abandonedCount`，非阻断收口/不可 release；failure/needs_you 仍按票状态派生展示）；**v1 账本读侧已 fail-closed（先两步迁移：`node tools/migrate-v1-v2.mjs` → `node tools/migrate-v2-v3.mjs`）；v2 账本读侧已 fail-closed（先跑 `node tools/migrate-v2-v3.mjs`）**；缺失 state 项回退旧派生（混合账本）。C2（现行 v7）：每 scope 可带只读投影 `summary/acceptance/deliverable/ctx`（acceptance 首次物化冻结）。⛔ 只读：不写账本、不建票、不改状态；省略 id=全量简报；给 id=逐项明细。N-4：scope 绑定了负责会话时返回 `leadSessionId`（未绑定/旧账本 ⇒ 不出现该字段）。',
  parameters: objectSchema({
    id: { type: 'string', description: '（可选）scope id；省略=列全部 scope 简报' },
    compact: { type: 'boolean', description: '（可选）true=精简返回体：items 只留 key/state/reason/gates 摘要（省略 note/evidence/dependencyTree/sourceDrift；note 按需回捞），无 id 时只回精简简报；默认 false=全量（行为不变）；全量回捞：superagent_scope_list({id:"<id>"})' },
  }),
  handler: scopeListTool,
}

const SD_SCOPE_UPDATE = {
  name: 'superagent_scope_update',
  description:
    '更新授权范围账本（**只追加/调整，⛔ 不能删项/加项**；加项走源文档 + scope_sync 或显式 `superagent_scope_add`；消项走 `superagent_scope_drop`）：itemKey ⇒ note/evidence 追加、deps 调整（自环·未知 key·未声明 gate·引用已 excluded 项 ⇒ 拒绝）、**bindChain·bindTicket 二选一（纳管既有链/票：只读投影状态，不新建/不改目标）**、**item 级 `contextRefs`（动工前必读上下文指针；覆盖式、顺序保持；[]=清空）**；`bindChain` 可带 **`ringIndex`（0-based，按环精确投影：环标题/环状态 + 对应票状态；越界 ⇒ 拒绝；未给 ⇒ 链级投影兼容）**；gate ⇒ 秘书断言 `gate:<name>` 已满足（**done+evidence 必填**；done:false 可重开）。**显式 item 持久 state（F9-B；F9-C R3/F-17 收口口径；F-18 放宽 done）：`state` 取 pending/ready/done/abandoned**（done=人工确认完成，未物化/已物化均可写，**不走 Q12 审核门**；绑定票/链已 done ⇒ `scope/item-already-done` 拒绝；abandoned=显式废弃，**必须过 Q12 审核门**；running 由票/链驱动 ⇒ 拒绝；**已物化历史项的 `abandoned` 软收口**——须秘书明话 + 绑定票/链全终态 `paused`/`abandoned` 且非 `done`（`done` 只能归档隐藏）+ 链绑定项逐票全终态，仍过 Q12；`pending/ready` 对已物化项 ⛔ 拒绝；同值幂等 no-op；审计含 oldState/newState/reason/by；**已知后果**：手工 `done` 不 sticky（后续票/链迁移会覆写回 running），且之后该 item 不可再废弃）。绑定硬校验：目标存在/本工作区/非归档；同值/同 ringIndex 幂等 no-op。**N-4 单一归属**：目标链/票已被其它 scope 绑定 ⇒ 拒绝 `scope/target-bound-elsewhere` 并给占用方（同 scope 幂等；含归档 scope 扫描）。**N-4 负责会话（只读）**：`leadSessionId` 读侧保留（scope_list/看板展示），但 scope_update 的 **写路径已拒绝**（结构化 `scope/lead-write-via-handover` + nextActions 指向 `superagent_handover`；零写零事件）；改负责会话唯一入口=handover。删范围必须走 `superagent_scope_drop`（软删 + 审阅通道），⛔ 不静默销项。',
  parameters: objectSchema({
    id: { type: 'string', description: 'scope id' },
    itemKey: { type: 'string', description: '（与 gate 二选一）item key；bindChain/bindTicket/contextRefs 必填' },
    gate: { type: 'string', description: '（与 itemKey 二选一）声明式 gate 名（不含 "gate:" 前缀）' },
    done: { type: 'boolean', description: 'gate 用：true（默认）=标 done；false=重开' },
    note: { type: 'string', description: '（可选）备注（**追加**，不覆盖）' },
    evidence: { type: 'array', items: { type: 'string' }, description: '（可选）证据文件路径数组（gate done 必填；item 追加）' },
    deps: { type: 'array', items: { type: 'string' }, description: '（可选）调整 item 依赖（替换；自环/未知 key/未声明 gate·resource/引用 excluded 项 ⇒ 拒绝）' },
    // T-20261206-684：scope 级跨 scope 依赖（与 itemKey/gate ⛔ 同传；[]=清空）。
    dependsOn: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string' },
      description: '（可选，scope 级字段；T-20261206-684）替换本 scope 的**跨 scope 依赖**（scope id 列表 S-…，≤20；`[]`=清空）。⛔ 不与 itemKey/gate 同传（分两次调用）。硬校验：目标存在/本工作区/未归档/非自环/无跨 scope 环 ⇒ 拒绝（零写入）。依赖未完成 ⇒ 未物化项 blocked / 新项 pending / `scope_release` 硬拒 `scope/dep-blocked`；依赖收口时门开一行通知本 scope lead（只通知不自动开工）。',
    },
    // 早期版本 / F9-B R2：显式 state 写入（pending/ready/done/abandoned；abandoned 过 Q12 审核门；done=人工确认完成，不过审核门）。
    // 早期版本 / F9-C R4（早期核对项）：描述与已交付路径对齐——已物化历史项**允许 abandoned 软收口**（非全拒）。
    // F-18（2026-12-03）：`done` 进白名单——未物化/已物化均可写（人工确认完成），绑定票/链已 done ⇒ `scope/item-already-done` 拒绝。
    state: { type: 'string', enum: [...scopes.SCOPE_ITEM_MANUAL_STATES], description: '（可选，F9-B/F9-C/F-18）显式写 item 持久 state：pending/ready/done/abandoned。done=人工确认完成（已物化项也允许；绑定票/链已 done ⇒ 拒绝 `scope/item-already-done`；不走 Q12 审核门，⛔ 与 abandoned 的审核门口径不同；不 sticky——后续票/链迁移会覆写回 running；写 done 后该 item 不可再废弃）；running 由票/链驱动，⛔ 不接受；abandoned=显式废弃（需求取消，非失败/完成）**必须过 Q12 审核门**（已物化历史项须秘书明话 + 绑定票/链全终态 paused/abandoned 且非 done；链绑定项还须 chain.ticketIds 逐票全终态）；已物化项 pending/ready ⛔ 拒绝。同值幂等 no-op；restore 由 scope_sync 复判。' },
    reason: { type: 'string', description: '（可选，state 用）显式 state 变更理由（≤200；落 scope/updated 审计并交审核 AI）' },
    // 2026-12-07（authz 记录批 R3 打回修复）：update 的 authz/authzReason 为 item 级顶层入参（须带 itemKey）。
    authz: {
      type: 'string',
      enum: [...scopes.SCOPE_AUTHZ_ORDER],
      description: '（可选，2026-12-07 authz 记录批；与 itemKey 同用）item 授权等级（readonly/strict/suggest/extend/goal；缺省 suggest（L2 建议执行））。**持久只落 item.authz**；suggest（L2 默认）不强制 reason（create/add 缺省时；update 按序号判定升级）；升级（序号变大）**必须带 authzReason**（用户原话/批准记录），降级/同值可空；同值幂等 no-op；非法值结构化拒绝并给 allowed。',
    },
    authzReason: {
      type: 'string',
      description: '（可选，2026-12-07 authz 记录批）授权等级变更理由（用户原话/批准记录；≤200 字）。**升级（序号变大）时必填**；降级可选；只进审计事件 + item.note 一行（⛔ 不落 item 字段）。',
    },
    contextRefs: { type: 'array', items: { type: 'string' }, description: '（可选，Q18 ⑨）替换该 item 的「动工前必读」上下文指针（顺序＝读取顺序；[]=清空）。未绑定链 item 的 release 门禁要求非空 + 文件存在（与 T 环 create 校验同源）。' },
    bindChain: { type: 'string', description: '（可选，与 bindTicket 二选一）纳管既有链 C-…：item 只读投影链状态，不建票、不写链/票状态、不加持久字段；**单一归属**：目标链已被其它 scope 绑定 ⇒ 拒绝 `scope/target-bound-elsewhere`（返回占用方 scopeId/itemKey；同 scope 幂等）' },
    ringIndex: { type: 'integer', minimum: 0, maximum: 20, description: '（可选，仅 bindChain 用）按环精确投影的环下标（**0-based**，与 chain.tasks 下标一致）；未给 ⇒ 链级投影（向后兼容）' },
    bindTicket: { type: 'string', description: '（可选，与 bindChain 二选一）纳管既有票 T-…：item 只读投影票状态与 evidence，不新建票、不写票状态；**单一归属**：目标票已被其它 scope 绑定 ⇒ 拒绝 `scope/target-bound-elsewhere`（返回占用方 scopeId/itemKey；同 scope 幂等）' },
    leadSessionId: { type: 'string', description: '（只读兼容；**写路径已拒绝**）scope 的单一负责会话：scope_update 收到该字段 ⇒ 结构化拒绝 `scope/lead-write-via-handover` + nextActions 指向 superagent_handover（零写零事件）；读侧仍由 scope_list/看板返回。改负责会话唯一入口=handover（含 scope-only）' },
    // C2 / 2026-12-01（scope 三件套）：scope 级字段（⛔ 不与 itemKey/gate 同传；可与 leadSessionId 同批）。
    summary: { type: 'string', description: '（可选，C2；scope 级字段）scope 摘要 2–3 行（≤600 字符）；`""`=清空；同值幂等 no-op' },
    acceptance: {
      type: 'object',
      description: '（可选，C2；scope 级字段）替换验收契约（至少一项）。冻结前可改；**首次物化（release/bind/预绑定）后冻结**，冻结后改 ⇒ 结构化拒绝 `scope/acceptance-frozen` + 审计（不改账本）',
      properties: {
        deliverableTypes: { type: 'array', items: { type: 'string' }, description: '交付物类型（≤20 条，每条 ≤300 字符）' },
        evidenceTypes: { type: 'array', items: { type: 'string' }, description: '证据类型' },
        reviewChecklist: { type: 'array', items: { type: 'string' }, description: '审阅清单' },
        verification: { type: 'array', items: { type: 'string' }, description: '验证方式（可含机械命令口径）' },
        deliveryFormat: { type: 'string', description: '交付格式（≤1000 字符）' },
      },
      additionalProperties: false,
    },
    deliverable: {
      type: 'object',
      description: '（可选，C2；scope 级字段）交付物指针回填（链终态后由秘书写；可覆盖，每次写审计；未回填 ⇒ 不要求）',
      properties: {
        path: { type: 'string', description: '交付物路径（≤800 字符）' },
        sha256: { type: 'string', description: '（可选）64 位小写十六进制 sha256' },
        bytes: { type: 'integer', minimum: 0, description: '（可选）字节数' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    ctx: {
      type: 'object',
      description: '（可选，C2；scope 级字段）替换 scope 级 A 档 ctx 指针：指向**已存在**文件（工具读取实算 sha256/bytes 存盘；提供 sha256/bytes 时须一致）',
      properties: {
        path: { type: 'string', description: 'ctx 文件路径（相对须在工作区内；绝对允许只读）' },
        sha256: { type: 'string', description: '（可选）64 位小写十六进制；提供则须与实算一致' },
        bytes: { type: 'integer', minimum: 0, description: '（可选）字节数；提供则须与实算一致' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  }, ['id']),
  handler: scopeUpdateTool,
}

const SD_SCOPE_RELEASE = {
  name: 'superagent_scope_release',
  description:
    '**唯一建票入口（秘书显式手动放行）**：对 scope 的 1 个未物化 item **建 1 票并走与 superagent_ticket_create 同一派发链**（ticketCreated hook：manager→assignManagerTicket／executor→startWorker）。dev87 S 环起无自动放行驱动：scope 只入账，推进必须由秘书显式调用本工具。Q18 ⑨ 上下文门禁：**未绑定链**的 item 必须已声明 `contextRefs`（动工前必读上下文指针）且 refs 文件存在（与 T 环 create 校验同源）⇒ 空 ⇒ `scope/context-required` 拒绝；缺失 ⇒ `context/missing` 拒绝；**已绑定链** item 用环卡 contextRefs 单一来源（免本层）。Q14：`excluded`（软删）项 ⛔ 不可 release。幂等：已物化项不放行两次；deferred(source-removed|source-changed) 项 ⛔ 不放行（改源文档或上报）。早期版本 R1（环＝监控锚点）：**顶层 executor（派执行者）必须有环**——未绑链的 executor 项 ⛔ 放行（`ticket/chain-required`、零写入；判据与 `ticket_create` 同源），先 `superagent_chain_create` 建链（1 环亦可）再 `scope_update({bindChain})` 或把 item 路由设为 manager。其余 gates（依赖/资源/暂停静默/槽位）按手动 override 处理，结果记录 override 前 fromState/reasons/gates。',
  parameters: objectSchema({
    id: { type: 'string', description: 'scope id' },
    key: { type: 'string', description: '要放行的 item key（必须未物化）' },
    reason: { type: 'string', description: '（可选）手动放行原因（审计/事件用）' },
  }, ['id', 'key']),
  handler: scopeReleaseTool,
}

const SD_SCOPE_ARCHIVE = {
  // 早期版本 / 0.6.45 环1：已收口 scope 归档（仅秘书面；写路径只走 withState）。
  name: 'superagent_scope_archive',
  description:
    '归档**已收口**的授权范围账本（**仅秘书面**）：把 scope 标记为 archived（`archived:true`；只读隐藏；⛔ 不删项/不删票、⛔ 不手改 state 结构）——面板「授权范围」不再常驻显示，`superagent_scope_list` 仍可只读查询（含 archived 标记 + 时间/人）。归档时**冻结 progress/closureReady/items 快照**（`archivedProgress` 等），列表/面板显示归档时读数，不因绑定链后续被 ledger 归档而退化。门禁：仅当派生 `closureReady`===true（**阻断项=0**：done + 长期 no-slot 的 deferred(no-slot) + **软删 excluded** + **显式废弃 abandoned** 不阻断；pending/failed/blocked/needsUser 等仍阻断）才可归档；未收口 ⇒ 结构化拒绝 `scope/not-closed`（带 openItems，⛔ 不隐式缩范围）。仅剩 deferred(no-slot)/excluded/abandoned 的 scope 可归档——该项**不勾销**、归档后仍可经 `scope_list({id})` 从冻结快照回捞；返回 `deferredNoSlotCount`/`excludedCount`/`archivedClosureReady`。收口审核（Q12 archive）与 closure 门**同口径**：审核快照 items 带 `abandoned` 标记、`derived.abandonedKeys` 汇总显式废弃项，⛔ 不再因读侧展示为 deferred 而误拒。**C4 / scope 三件套：Q12 收口审核对象扩展到「交付证据包（items[].evidence + tickets[].resultSummary + deliverable 指针）+ 验收契约（acceptance）+ scope 摘要（summary）」；approve 后产出并落账裁决卡 `scope.review`（`verdict: pass|conditional|fail` + `claims`/未实现/偏差/风险/lead 建议；门禁仍以 decision approve/reject 为权威，⛔ 不弱化门）；reject ⇒ 只回传 fail 卡、零写入。旧 scope 未声明这些字段 ⇒ 按既有标准审（该维度不适用，⛔ 不误拒）。** 幂等：已归档/重复调用 ⇒ `changed:false`（零写入/零事件）。',
  parameters: objectSchema({
    id: { type: 'string', description: 'scope id（S-xxxxxxxxxx）' },
    note: { type: 'string', description: '（可选）归档说明（写 archivedNote + 审计事件；≤4000 字）' },
  }, ['id']),
  handler: scopeArchiveTool,
}

const SD_SCOPE_DROP = {
  // 早期环 V：scope 项**软删**通道（仅秘书面；必须过 Q12 审阅门）。
  name: 'superagent_scope_drop',
  description:
    '**软删 scope 项（消项；仅秘书面）**：item 标 `excluded:true` + `droppedAt/droppedBy/droppedReason` **并同步写持久 `state:"abandoned"`**（旧 excluded 标记保留 ⇒ dual-read 兼容；替代语义＝需求取消/放弃，非失败/完成）（账本**保留**：`scope_list` 可回捞、面板可见/灰显）；派生 `deferred(reason:excluded)` ⇒ **不阻断收口**（对齐 deferred(no-slot)：不勾销/可归档/可回捞）、**不可 release/不参与调度**。限制（安全）：仅**未物化**项可 drop（无 ticketId、无绑定链、非 running/done；⛔ 不删票/⛔ 不改链）；被其它项 `deps` 引用 ⇒ 拒绝并列出 dependents（先处理依赖）。**必须过 Q12 审阅通道**（继承秘书上下文 + 触发时刻最新用户原话的独立审核 AI 复核；不一致 ⇒ 不执行、意见交秘书；超时/不可用 ⇒ 上报用户，⛔ 不静默放行）。幂等：重复 drop 同 key ⇒ `changed:false`。审计 `scope/item-dropped`（含 oldState/newState/reason/by/at）。**30 天保留期后**由既有里程碑清理管道真删（`scope/item-purged` + 归档 manifest 快照（`manifestPath` 返回指针）；⛔ 不新建 timer/settings 键）。源文档同 key 再现 ⇒ `scope_sync` 解除 excluded **并复判 state 回 pending/ready**（`scope/item-restored`）。',
  parameters: objectSchema({
    id: { type: 'string', description: 'scope id（S-xxxxxxxxxx）' },
    key: { type: 'string', description: '要软删的 item key（必须未物化/未绑定链/未被依赖）' },
    reason: { type: 'string', description: '**必填**：消项理由（为什么不需要该项；落审计 + 交审核 AI 复核；≤200）' },
    confirm: { type: 'boolean', description: '（可选）显式确认；传 false ⇒ 拒绝不执行（消项必须确认 + 过审阅通道）' },
  }, ['id', 'key', 'reason']),
  handler: scopeDropTool,
}

const SD_SCOPE_ADD = {
  // 早期环 V：scope 显式**加项**通道（仅秘书面；必须过 Q12 审阅门）。
  name: 'superagent_scope_add',
  description:
    '**显式加项（向既有 scope 追加 item；仅秘书面）**：参数 `{id, items:[{key,title,deps?,note?,contextRefs?,resource?,est?,route?,authz?,authzReason?}], reason?}`；**不建票/不自动派单**（建票唯一入口仍是秘书手动 `scope_release`）。幂等：key 已存在 ⇒ 该 key `changed:false`（⛔ 不覆盖既有 item）；已 `excluded` 的 key ⇒ 拒绝（先让源文档同 key 再现 + `scope_sync` 解除，或换 key）。有 `sourcePath` 的 scope ⇒ 返回提示「优先改源文档 + scope_sync」（文档即授权单一来源），但**不阻止**显式加项。⛔ 不能加 gate/resource 依赖而不声明（沿用 create 校验口径）。**必须过 Q12 审阅通道**（不一致 ⇒ 不执行、意见交秘书；超时/不可用 ⇒ 上报用户）。审计 `scope/item-added`。**F9-B（schema ≥2；现行 v7）**：新增项按 deps/gate 写持久 `state`（ready/pending），审计 `stateChanges`。',
  parameters: objectSchema({
    id: { type: 'string', description: 'scope id（S-xxxxxxxxxx）' },
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 200,
      description: '要追加的 item 数组（⛔ 不接受 ticketId/chainId；绑定走 scope_update bindChain）',
      items: objectSchema({
        key: { type: 'string', description: 'item key（字母开头、字母数字._-、≤80；同 scope 内唯一）' },
        title: { type: 'string', description: 'item 标题' },
        deps: { type: 'array', items: { type: 'string' }, description: '（可选）依赖：item key / `gate:<name>` / `resource:<name>`（须已声明）' },
        note: { type: 'string', description: '（可选）备注' },
        contextRefs: { type: 'array', items: { type: 'string' }, description: '（可选，Q18 ⑨）该 item「动工前必读」上下文指针（顺序＝读取顺序；工作区相对或工作区外绝对只读路径；未绑定链 item 的 release 门禁要求非空）。' },
        resource: { type: 'string', description: '（可选）资源名（同资源互斥）' },
        est: { type: 'string', description: '（可选）估时' },
        route: { type: 'string', enum: ['executor', 'manager'], description: '（可选）放行路由；缺省 executor' },
        // 2026-12-07（authz 记录批 R3 打回修复）：add 的 nested item 必须暴露 authz/authzReason（objectSchema ⇒ additionalProperties:false）。
        authz: {
          type: 'string',
          enum: [...scopes.SCOPE_AUTHZ_ORDER],
          description: '（可选，2026-12-07 authz 记录批）该 item 的授权等级（readonly/strict/suggest/extend/goal；缺省 suggest（L2 建议执行））。**持久只落 item.authz**；authzReason 只进审计事件 + item.note 一行（⛔ 不落 item 字段）。高于 L2（extend/goal）**必须带 authzReason**（用户原话/批准记录）；suggest（L2 默认）不强制；readonly/strict（降级/收窄）可空。',
        },
        authzReason: {
          type: 'string',
          description: '（可选，2026-12-07 authz 记录批）授权等级理由/批准记录（用户原话；≤200 字）。authz 升级（>L2，即 extend/goal）时**必填**；suggest（L2 默认）/降级可空；只进审计事件 + item.note 一行，⛔ 不落 item 字段。',
        },
      }, ['key', 'title']),
    },
    reason: { type: 'string', description: '（可选）加项理由（审计 + 交审核 AI 复核；有 sourcePath 时建议写明为何不走源文档）' },
  }, ['id', 'items']),
  handler: scopeAddTool,
}

const SD_SCOPE_ABANDON = {
  name: 'superagent_scope_abandon',
  description:
    '**显式废弃 scope 项**（仅秘书面；用户明话后由秘书执行）：item.state 置 `abandoned`（需求取消/放弃；⛔ 失败/完成；≠软删 excluded），非阻断收口/不可 release。未物化项直接可废弃（被其它项 deps 引用 ⇒ 拒绝）；**已物化历史项**仅当绑定票/链全终态（paused/abandoned）且非 done 才允许（保留票/链/账本/事件，⛔ 物理删除）。**必须过 Q12 独立审核门**（继承秘书上下文 + 触发时刻最新用户原话；unwired/reject/timeout ⇒ 零写入）；事件 `scope/item-abandoned`。幂等：同值 ⇒ `changed:false`。**`action:"restore"`=误废恢复**：未物化项按 deps/gate 复判回 pending/ready，已物化项回 running；事件 `scope/item-restored`；软删（excluded）项不走本工具（源文档同 key 再现 + scope_sync）。',
  parameters: objectSchema({
    action: { type: 'string', enum: [...ABANDON_ACTIONS], description: 'abandon（缺省）=废弃；restore=误废恢复（反向）' },
    id: { type: 'string', description: 'scope id（S-xxxxxxxxxx）' },
    key: { type: 'string', description: 'item key（必填）' },
    reason: { type: 'string', description: '废弃理由（abandon 必填，≤200 字；落审计并交 Q12 审核 AI 复核）；restore 时可选' },
  }, ['id', 'key']),
  handler: scopeAbandonTool,
}

/** 旧工具名 → 子定义（薄壳转发源）。 */
export const LEGACY_TOOL_DEFS = Object.freeze({
  'superagent_ticket_create': TD_TICKET_CREATE,
  'superagent_ticket_list': TD_TICKET_LIST,
  'superagent_ticket_show': TD_TICKET_SHOW,
  'superagent_ticket_stop': TD_TICKET_STOP,
  'superagent_ticket_retry': TD_TICKET_RETRY,
  'superagent_ticket_note': TD_TICKET_NOTE,
  'superagent_ticket_abandon': TD_TICKET_ABANDON,
  'superagent_scope_create': SD_SCOPE_CREATE,
  'superagent_scope_sync': SD_SCOPE_SYNC,
  'superagent_scope_list': SD_SCOPE_LIST,
  'superagent_scope_update': SD_SCOPE_UPDATE,
  'superagent_scope_release': SD_SCOPE_RELEASE,
  'superagent_scope_archive': SD_SCOPE_ARCHIVE,
  'superagent_scope_drop': SD_SCOPE_DROP,
  'superagent_scope_add': SD_SCOPE_ADD,
  'superagent_scope_abandon': SD_SCOPE_ABANDON,
  // [O7-R1 档2 · T-20261203-507] 五对成对合并：薄壳只需 handler（描述/参数由 family-params#shimParametersOf 统一）。
  'superagent_note_list': { handler: noteListTool },
  'superagent_note_consume': { handler: noteConsumeTool },
  'superagent_notice_write': { handler: noticeWriteTool },
  'superagent_notice_clear': { handler: noticeClearTool },
  'superagent_escalation_list': { handler: escalationListTool },
  'superagent_escalation_ack': { handler: escalationAckTool },
  'superagent_pause': { handler: pauseUnified },
  'superagent_resume': { handler: resumeUnified },
  'superagent_chain_pause': { handler: chainPause },
})

/** ticket 家族（7 action；面级权限在 handler 内按 action 判定，⛔ 不放宽）。 */
const ticketFamilyDef = buildFamilyDef({
  name: 'superagent_ticket',
  description: TICKET_FAMILY_DESCRIPTION,
  actions: TICKET_ACTIONS,
  actionDescription: TICKET_ACTION_DESCRIPTION,
  defaultAction: 'create',
  entries: [
    ['create', TD_TICKET_CREATE],
    ['list', TD_TICKET_LIST],
    ['show', TD_TICKET_SHOW],
    ['stop', TD_TICKET_STOP],
    ['retry', TD_TICKET_RETRY],
    ['note', TD_TICKET_NOTE],
    ['abandon', TD_TICKET_ABANDON],
  ],
  faceGate: ticketFamilyFaceGate,
})

/** scope 家族（9 action）。 */
const scopeFamilyDef = buildFamilyDef({
  name: 'superagent_scope',
  description: SCOPE_FAMILY_DESCRIPTION,
  actions: SCOPE_ACTIONS,
  actionDescription: SCOPE_ACTION_DESCRIPTION,
  defaultAction: 'list',
  entries: [
    ['create', SD_SCOPE_CREATE],
    ['sync', SD_SCOPE_SYNC],
    ['list', SD_SCOPE_LIST],
    ['update', SD_SCOPE_UPDATE],
    ['release', SD_SCOPE_RELEASE],
    ['archive', SD_SCOPE_ARCHIVE],
    ['drop', SD_SCOPE_DROP],
    ['add', SD_SCOPE_ADD],
    ['abandon', SD_SCOPE_ABANDON],
  ],
  faceGate: scopeFamilyFaceGate,
})

/** note 家族（list|consume；仅秘书面 ⇒ 名字进 SECRETARY_ONLY）。 */
const NOTE_FAMILY_DEF = buildFamilyDef({
  name: 'superagent_note',
  description: NOTE_FAMILY_DESCRIPTION,
  actions: NOTE_ACTIONS,
  actionDescription: NOTE_ACTION_DESCRIPTION,
  defaultAction: 'list',
  entries: [
    ['list', { parameters: objectSchema({}), handler: noteListTool }],
    ['consume', { parameters: objectSchema({}), handler: noteConsumeTool }],
  ],
})

/** notice 家族（write|clear；仅秘书面）。 */
const NOTICE_FAMILY_DEF = buildFamilyDef({
  name: 'superagent_notice',
  description: NOTICE_FAMILY_DESCRIPTION,
  actions: NOTICE_ACTIONS,
  actionDescription: NOTICE_ACTION_DESCRIPTION,
  defaultAction: 'write',
  // 旧调用形状兼容：旧 `notice_clear({})`（不传 id=全清）与旧 `notice_clear({id})` 都能省 action 调用；
  // 有 text  ⇒ write；无 text  ⇒ clear（= 旧 notice_clear 的参数形状）。两条都按旧 handler 原样校验。
  legacyAction: (args) => (args.text === undefined ? 'clear' : 'write'),
  entries: [
    ['write', {
      parameters: objectSchema({
        text: { type: 'string', description: '通告正文（必填；不设人为长度上限；空/全空白拒绝）' },
      }, ['text']),
      handler: noticeWriteTool,
    }],
    ['clear', {
      parameters: objectSchema({
        id: { type: 'string', description: '（可选）要删除的通告 id（`ntc-…`）；省略=全清' },
      }),
      handler: noticeClearTool,
    }],
  ],
})

/** escalation 家族（list|ack；秘书+总管共享面 ⇒ MAIN）。 */
const ESCALATION_FAMILY_DEF = buildFamilyDef({
  name: 'superagent_escalation',
  description: ESCALATION_FAMILY_DESCRIPTION,
  actions: ESCALATION_ACTIONS,
  actionDescription: ESCALATION_ACTION_DESCRIPTION,
  defaultAction: 'list',
  entries: [
    ['list', { parameters: objectSchema({}), handler: escalationListTool }],
    ['ack', {
      parameters: objectSchema({
        id: { type: 'string', description: '升级 id（默认=key，如 C-20261114-010|T-20261114-028；与 key 二选一）' },
        key: { type: 'string', description: '升级 key（chainId|ticketId；与 id 二选一）' },
        note: { type: 'string', description: '（可选）处置说明（审计事件用，≤500 字）' },
      }),
      handler: escalationAckTool,
    }],
  ],
})

/** pause 家族（pause|resume；仅秘书面）。两半参数并集由 `mergeFamilyParameters` 去重合并。 */
const PAUSE_FAMILY_DEF = buildFamilyDef({
  name: 'superagent_pause',
  description: PAUSE_FAMILY_DESCRIPTION,
  actions: PAUSE_ACTIONS,
  actionDescription: PAUSE_ACTION_DESCRIPTION,
  defaultAction: 'pause',
  entries: [
    ['pause', {
      parameters: objectSchema({
        scope: { type: 'string', enum: [...PAUSE_SCOPES], description: 'chain=整链（含链内活跃票）｜ticket=单票｜workspace=所有活跃任务（需 confirm:"workspace"）' },
        id: { type: 'string', description: 'scope=chain 时任务链号；scope=ticket 时执行单元号；scope=workspace 省略' },
        reason: { type: 'string', description: '（可选）暂停原因标签（默认 user；仅审计用）' },
        note: { type: 'string', description: '（可选）备注（≤2000 字，写账本/审计）；resume 时=恢复备注（审计用）' },
        confirm: { type: 'string', enum: ['workspace'], description: 'scope=workspace 必填 confirm:"workspace"（防误伤全部活跃任务）' },
        subagents: { type: 'string', enum: [...PAUSE_SUBAGENTS], description: '（可选）子代理处理：keep（缺省）=在飞只打暂停请求等边界冻结，不打断｜interrupt=取消范围内在飞执行者/总管的当前 turn（会话身份保留可续）并立即冻结，恢复时反向续跑/重派；作息暂停用 interrupt' },
        source: { type: 'string', enum: [...PAUSE_AUDIT_TOOL_SOURCES], description: '（可选）暂停来源，**缺省 user**（直通 applied、不过审，向后兼容不传 source 的作息定时/脚本）｜secretary=秘书自主判断要暂停 ⇒ 先进 pending-audit，由独立审核 AI 复核（reject/超时/AI 不可用=不暂停+留痕/告警）｜rhythm=同 user 直通；三值口径以秘书面提示词为**单一来源**' },
      }, ['scope']),
      handler: pauseUnified,
    }],
    ['resume', {
      parameters: objectSchema({
        scope: { type: 'string', enum: [...PAUSE_SCOPES], description: 'chain=整链｜ticket=单票｜workspace=全部暂停对象' },
        id: { type: 'string', description: 'scope=chain 时任务链号；scope=ticket 时执行单元号；scope=workspace 省略' },
        note: { type: 'string', description: '（可选）恢复备注（审计用）' },
      }, ['scope']),
      handler: resumeUnified,
    }],
  ],
})

export const TOOL_DEFS = [
  // O7-R1（2026-12-03 领导裁定 E1）：ticket/scope 家族化（旧子定义见文件顶部 TD_*/SD_* 常量）。
  // 旧名保留兼容薄壳（registerTicketTools 一并注册；⛔ 不进 TOOL_DEFS/ALL_TOOL_NAMES）。
  // 面级权限在 handler 内按 action 判定（⛔ 不放行总管面越权）。
  ticketFamilyDef,
  scopeFamilyDef,
  {
    // 早期版本 R1 W1：正规等待动作
    // （总管/秘书面共享只读面；⛔ 执行者面不装、⛔ 不进 MANAGER_ONLY/SECRETARY_ONLY）。
    name: 'superagent_wait_for_report',
    description:
      '**正规等待动作**（总管/秘书面；只读、**不阻塞**）：等执行者交报告/等审阅时用本工具，**不要** wait_agent / job_output{wait:true} / 前台 sleep·轮询。传执行单元号 ⇒ ① 报告**就绪** ⇒ 返回 `state:"ready"` + **报告指针**（ledger/ticketShow/reportPath）+ 有界 report{summary,tests,evidence,files}，总管随后用 superagent_review 审阅；② 未就绪（queued/running 无报告）⇒ **立即**返回 `state:"pending"`（不挂起）+ hint：**结束你的回合**，链驱动会在有进展时**冷唤醒**你。⛔ 本工具不用于轮询（调用一次即结束回合）；看到前台阻塞拒绝（foreground wait guard）⇒ 结束回合，不是改写法绕过。',
    parameters: objectSchema({
      id: { ...ID_PARAM, description: '执行单元号（如 T-20261112-001）；传排队/运行中/终态均可，只读判定报告是否就绪' },
    }, ['id']),
    handler: ticketWaitForReport,
  },
  // 审阅门 R1（只给总管面；见 MANAGER_ONLY_TOOL_NAMES）。
  // 固定五步的第 ② 步：执行者自测（门禁）通过后执行单元停 needs_you(review.pending)，总管用本工具裁决。
  {
    name: 'superagent_review',
    description:
      '审阅决策（总管专用）：对“待总管审阅”的执行单元 approve 或 reject。使用时机：收到插件“审阅请求”后，按三查两查 + 与计划/口径/设计的符合度审阅。approve ⇒ 重跑门禁 → 落档 → 执行单元 done → 更新任务链状态 → 重建记忆窗口并注入压缩指令 → 派下一执行单元；**R2：paused 票不可审阅（stop 已合并为可恢复暂停，非终态；恢复走 resume/ticket_retry；旧 stopped 票读归一为 paused）；票只有 running+review.state=pending（旧账本 needs_you+review.pending 兼容）可审阅**；**可选 `holdNextRing:true` ⇒ 本执行单元 done 但暂停任务链（pausedReason=hold-next-ring，看板「待秘书放行」）不派下一执行单元，等秘书 chain_start 放行**；reject ⇒ 同一执行单元换新执行者重试（打回理由并入账本），任务链不推进；连续 3 次超限 ⇒ failed + 任务链 paused 并上抛。compliance=符合度表：任务链内执行单元 approve 必须带非空 compliance；每项 {item, verdict:"met"|"gap", handling?: blocked|followup, note?, evidence?, impact?, fix?, priority?, domain?}；gap+blocked 不得 approve；**gap+followup = 进入任务链终态报告「补漏上报」段（F9-E E1 起不再写 followups；可选补漏字段 evidence/impact/fix/priority/domain 随审阅落账供报告聚合）**；缺 compliance ⇒ review/compliance-required。⛔ 不要在没看交付物时放行。',
    parameters: objectSchema(
      {
        ticketId: { type: 'string', description: '要审阅的执行单元号（允许集合：running+review.state=pending（正常审阅；旧账本 needs_you+review.pending 兼容）；paused/终态 ⇒ review/bad-state）' },
        decision: { type: 'string', enum: ['approve', 'reject'], description: 'approve=通过；reject=打回（同执行单元重试，任务链不推进）' },
        note: { type: 'string', description: '审阅结论/打回理由（≤2000 字；reject 写具体不符项+复现方式+期望）' },
        // 早期环 T：审阅前的 contextRefs 读取声明 ——
        // 有 contextRefs 的票 approve 必须带 `contextRead{refs:[全部],quotes:}`，
        // 未读/未声明 ⇒ reject（reason=context-not-read，⛔ 不自动通过）。
        contextRead: {
          type: 'object',
          description: '（有 contextRefs 的票 approve 必填）审阅前已读声明：{"refs":[全部 contextRefs],"quotes":[≥1 条关键用户原话/结论]}；漏一项 ⇒ 回报 context-not-read',
          properties: {
            refs: { type: 'array', items: { type: 'string' }, description: '已读的 contextRefs（必须覆盖全部）' },
            quotes: { type: 'array', items: { type: 'string' }, description: '至少一条关键用户原话/结论引用' },
          },
          additionalProperties: true,
        },
        compliance: {
          type: 'array',
          maxItems: LIMITS.reviewCompliance,
          description: '符合度表（任务链内执行单元 approve 必须非空；gap+blocked 不得 approve；gap+followup 进入任务链终态「补漏上报」段，不再写 followups）',
          items: {
            type: 'object',
            properties: {
              item: { type: 'string', description: '对照条目（计划/口径/设计稿的具体条目标识，≤300 字）' },
              verdict: { type: 'string', enum: ['met', 'gap'], description: 'met=符合；gap=不符' },
              handling: { type: 'string', enum: ['blocked', 'followup'], description: 'gap 必填：blocked=本次打回；followup=进入补漏上报（链终态报告，秘书审核加批）' },
              note: { type: 'string', description: '备注（≤500 字，可写不符细节/后续说明）' },
              // 早期版本 / F9-E E1：gap+followup 的补漏上报可选字段（随 review 落账，报告聚合用）。
              evidence: {
                type: 'array',
                items: { type: 'string' },
                maxItems: 8,
                description: '（可选）证据：file:line / sha256 / 复现命令或步骤；缺省时报告侧回退来源票证据路径',
              },
              impact: { type: 'string', description: '（可选）影响（≤300 字）' },
              fix: { type: 'string', description: '（可选）建议修法（≤500 字）' },
              priority: { type: 'string', enum: ['P0', 'P1', 'P2'], description: '（可选）优先级' },
              domain: { type: 'string', description: '（可选）域（如 plugin/面板/文档/测试，≤60 字）' },
            },
            required: ['item', 'verdict'],
            additionalProperties: true,
          },
        },
        tests: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              cmd: { type: 'string' },
              exit: { type: 'integer' },
              output: { type: 'string' },
            },
            required: ['cmd', 'exit'],
            additionalProperties: true,
          },
          description: '（可选）补充本执行单元测试证据 [{cmd, exit, output?}]',
        },
        // 早期版本：安装审批门 —— 环结束若产物需安装，approve 时带五要素+是否需重启。
        installRequest: {
          type: 'object',
          description: '（可选，approve 用）安装请求五要素+是否需重启：开启 settings.installApprovalGate 时暂停链 awaiting-install-approval 并注入秘书安装请求（不派下一环）；未开启则忽略并 trace。',
          properties: {
            version: { type: 'string', description: '版本（如 0.6.27）' },
            packagePath: { type: 'string', description: 'tgz 包路径（工作区相对/绝对）' },
            sha16: { type: 'string', description: 'tgz sha256 前 16 位' },
            rollback: { type: 'string', description: '回退件（版本/路径/sha16）' },
            impact: { type: 'string', description: '影响面（替换哪些 bundle/文件）' },
            restartNeeded: { type: 'boolean', description: '是否需要重启 DSH' },
          },
          required: ['version', 'packagePath', 'sha16', 'rollback', 'impact', 'restartNeeded'],
          additionalProperties: false,
        },
        // 早期版本 / 0.6.35 Ring1 A②
        // approve 带 holdNextRing:true ⇒ 本环 done 但**不派下一环**，链 paused
        // pausedReason='hold-next-ring'（看板「待 lead 放行」），由 lead 用 chain_start 放行。
        holdNextRing: {
          type: 'boolean',
          description: '（可选，approve 用）true=本环 approve 后**不自动派下一环**：链暂停并标 pausedReason=hold-next-ring（看板「待秘书放行」），等秘书 chain_start 放行；不传=默认照旧自动推进。',
        },
      },
      ['ticketId', 'decision'],
    ),
    handler: ticketReview,
  },
  // 早期版本c：链 followups 写入入口（推荐后续/未完成/风险）。
  {
    name: 'superagent_chain_followup_add',
    description:
      '**【已退役 retired｜调用返回 followups-retired】followups 机制已退役**（新建入口关闭；改用补漏上报：执行者 suggestions[]（带证据）→ 总管逐条裁定 → 链终态报告「补漏上报」段 → 秘书加批）。本工具不再写入（零写入/零事件，结构化错误 `followups-retired`）；参数 schema 仅保留兼容。存量旧行收口用已弃用的 `superagent_chain_followup_update`（仅既有行）。',
    parameters: objectSchema(
      {
        chainId: { type: 'string', description: '链号，如 C-20261112-001' },
        content: { type: 'string', description: '待后续/风险内容（≤1000 字，同链去重键）' },
        kind: { type: 'string', enum: [...followups.FOLLOWUP_KINDS], description: '分类（缺省 未完成）' },
        suggestedBatch: { type: 'string', description: '建议批次（可选，≤200 字，如 dev35）' },
        ticketId: { type: 'string', description: '来源执行单元号（可选）' },
        reviewId: { type: 'string', description: '来源审阅 id/时间戳（可选）' },
        note: { type: 'string', description: '备注（可选，≤500 字）' },
        disposition: { type: 'string', enum: [...followups.FOLLOWUP_DISPOSITIONS], description: '（可选）triage 处置：done=已办结（带 evidence）｜scheduled=已排期（带 pointer）｜escalated=需用户裁定（needsUser 单列）' },
        needsUser: { type: 'boolean', description: '（可选）true=需用户裁定（看板单列「待你裁定」）' },
        evidence: { type: 'string', description: '（可选）办结证据/交付指针（≤500 字，disposition=done 时建议填）' },
        pointer: { type: 'string', description: '（可选）排期/执行单元指针（≤300 字，disposition=scheduled 时建议填）' },
      },
      ['chainId', 'content'],
    ),
    handler: chainFollowupAdd,
  },
  {
    name: 'superagent_chain_followup_update',
    description:
      '**【已弃用 deprecated｜存量收口兼容（仅既有行）】followups 机制已退役**（改用补漏上报：执行者 suggestions → 总管逐条裁定 → 秘书加批；⛔ 不得新增 followup）。仅用于处理存量旧行：更新链 followup 的 pending→scheduled→done，或修正内容/分类/建议批次/备注/证据（evidence/pointer）；未知 id ⇒ `followup/not-found`（零写入、不新增行）。返回体带 `deprecated` 标记。使用时机：仅存量收口/迁移核验；⛔ 不要为了“看起来干净”把未完成项标 done（要有证据/交付指针）。disposition/status=done 而无 evidence ⇒ 返回 warning（ok:true 不阻断，审计带 evidenceWarning）。',
    parameters: objectSchema(
      {
        chainId: { type: 'string', description: '链号' },
        followupId: { type: 'string', description: 'followup id，如 F-C-20261112-001-1' },
        status: { type: 'string', enum: [...followups.FOLLOWUP_STATUSES], description: '状态（pending=待办 / scheduled=已排期 / done=已完成）' },
        content: { type: 'string', description: '（可选）修正内容（≤1000 字）' },
        kind: { type: 'string', enum: [...followups.FOLLOWUP_KINDS], description: '（可选）修正分类' },
        suggestedBatch: { type: 'string', description: '（可选）建议批次（≤200 字）' },
        note: { type: 'string', description: '（可选）备注（≤500 字）' },
        disposition: { type: 'string', enum: [...followups.FOLLOWUP_DISPOSITIONS], description: '（可选）triage 处置：done｜scheduled｜escalated（链结束前每个 pending 必给）' },
        needsUser: { type: 'boolean', description: '（可选）true=需用户裁定（看板单列「待你裁定」）' },
        evidence: { type: 'string', description: '（可选）办结证据/交付指针（≤500 字）' },
        pointer: { type: 'string', description: '（可选）排期/执行单元指针（≤300 字）' },
      },
      ['chainId', 'followupId'],
    ),
    handler: chainFollowupUpdate,
  },
  {
    name: 'superagent_agent_cleanup',
    description:
      '盘点/补跑“不用的子智能体退役”：把插件记录中已终态的 worker 会话归档（归档=不唤醒/工作区隐藏/历史保留；list_agents 可能仍显示 inactive 历史成员）。默认 dryRun=true 只盘点不写；里程碑已默认执行，本工具用于盘点或补跑。includeOrphans=true 仅额外列出无法判断归属的 DSH 成员（默认只报告不归档）。**注册表盘点/清洗**：枚举 state.managers 全行按真实工作区分类——跨区行从本区注册表移除并写 manager/registry-cleaned 审计（dryRun 只出清单）；本区行保留；归属不明跳过。**误归档恢复**：传 recoverSessionId 可尝试恢复会话（workspaceRegistry.unarchiveSession 可用时；不可用 ⇒ unarchive-unavailable，改走 manager-archived 告警 + 强轮换接管=新建总管后重派票）。',
    parameters: objectSchema({
      dryRun: { type: 'boolean', description: 'true=只盘点不归档（默认 true）' },
      includeOrphans: { type: 'boolean', description: '额外列出无法判断归属的树成员供确认（不归档；默认 false）' },
      reason: { type: 'string', description: '操作原因（写进事件/trace，可选）' },
      recoverSessionId: { type: 'string', description: '（可选）误归档恢复：要恢复的会话 id（workspaceRegistry.unarchiveSession 可用时生效）' },
    }),
    handler: agentCleanup,
  },
  {
    // [O4-R2] 账本归档 / 恢复统一入口（用户裁定 A：原 `superagent_archive` + `superagent_archive_restore`
    // 硬合并为单工具；action 缺省 list 只读；apply=归档执行；restore=manifest 回注恢复）。
    // 安全门不变：dryRun 缺省 true；apply/restore 需显式 dryRun:false；恢复只加缺失行/不删不改归档文件。
    name: 'superagent_archive',
    description:
      '账本归档 / 恢复统一入口（**仅秘书面**；`action` 缺省 **list** 只读，零写入）：`action=list`（缺省）列 `.superagent/归档/` 各日期目录的账本归档（manifest/运行数/文件数/可回注行数/bytes/文件清单，零写入）；`action=apply` 账本全量归档（dryRun 缺省 **true**，只出清单零写入；显式 dryRun:false 才真正搬运）：把超期/终态数据从账本与日志**移动**到 `.superagent/归档/<YYYY-MM-DD>/`（只移不删 + manifest.json（path/sha256/bytes/movedFrom/rule）+ README；重复执行幂等；失败 fail-soft）。apply 的 scope：`ledger`=终态票/链超期摘除 + followups done/dismissed + escalations acked/closed + watchdog.dismissed + managers 已归档行 + selfCheck/压缩记录/leadBrief 旧快照（默认最近 30 天，票至少留最近 20 条/链 5 条，活跃行永不动）；`events`=events.jsonl 按日期滚动（默认留 30 天且至少 2000 行）；`archives`=同名多版本保留最新、更旧下沉；`evidence`=_tmp 超期证据白名单目录（⛔ 不碰 _tmp/dist、_tmp/m0、_tmp/dsh-* 探测目录）；`all`=ledger→events→archives→evidence。before=YYYY-MM-DD（更早于此才归档）；keepRecent=保留天数（默认 30）。`action=restore` 账本归档**恢复/撤销**（manifest 回注；缺省只读——⛔ 不删/不改归档文件，只把归档里的账本行**加回** state）：需 `date`（YYYY-MM-DD，从 list 取）——先 `dryRun`（缺省 **true**，只出恢复清单：逐文件校验 manifest 完整性 path/sha256/bytes/movedFrom + 重算 sha256 + 逐行 可回注/已存在/冲突），确认后显式 `dryRun:false` 才经 withState 回注。安全：完整性失败 ⇒ 整批不写（fail-closed）；账本现行行不覆盖（冲突跳过并报告）；幂等（重复 apply restored=0）；只覆盖 ledger scope 行（events/证据/归档文件按 manifest 人工搬回）。使用时机：里程碑重置面板/清理历史——**先 list/dryRun 出清单给用户/秘书确认，再 dryRun:false**；⛔ 不要未经确认直接 apply。审计事件 `archive/run`（apply）/ `archive/restore`（restore）。',
    parameters: objectSchema({
      action: { type: 'string', enum: ['list', 'apply', 'restore'], description: 'list（缺省）=只读列归档；apply=账本全量归档执行；restore=按 date manifest 回注恢复' },
      scope: { type: 'string', enum: [...LEDGER_ARCHIVE_SCOPES], description: 'apply 用：归档范围（缺省 ledger）；all=全范围' },
      before: { type: 'string', description: 'apply 用：（可选）时间线：早于该日期（YYYY-MM-DD 或 ISO 时间）的行/文件才归档' },
      keepRecent: { type: 'integer', minimum: 1, maximum: 3650, description: 'apply 用：（可选）保留最近 N 天（默认 30；显式 before 时取更早截止）' },
      date: { type: 'string', description: 'restore 用：归档日期 YYYY-MM-DD（list 可用作过滤）' },
      dryRun: { type: 'boolean', description: 'true=只出清单/清单不写（默认 true）；apply/restore 需显式 false 才真正执行（须先看清单并确认）' },
    }),
    handler: archiveTool,
  },
  {
    // 早期版本 / 0.6.36 环4；O5-R2（2026-12-02 用户裁定 v2）：
    // 会话/子代理**手动 purge 核心**（回收站 trash/restore 已下线；仅 list + 手动 purge；dryRun 默认 true）。
    name: 'superagent_session_cleanup',
    description:
      '会话清理（**仅秘书面**；dryRun 缺省 **true**，只出清单零写入；⛔ 未经秘书/用户确认不要 dryRun:false）：`list`=只读候选清单（已归档会话 + 已归档 managers + 历史 worker seeds + projcache 扫出的历史子代理会话；含 bytes/归属/活跃标记；零写入）；`purge`=**手动永久删除 DSH 会话目录**（不可逆；父会话连带清理其子代理整树；删前先写 purge manifest(path/sha256/bytes)；含记账 detach/投影缓存/定时任务/广播清理；DSH roster 历史成员条目来自父会话日志投影、DSH 0.2.2 无删除成员 API ⇒ 回执 residual.memberEntries 如实标 needsDshChange）。二次确认：单 id 传 confirm:"<id>"；批量传 confirm:true 且须先跑过 purge dryRun 出清单（同进程 TTL 10min）。安全：ids 只接受裸 sessionId（无路径分隔符/`..`）；活跃/live 会话默认拒绝（force:true 才放行并进报告；秘书/origin 硬拒绝）；无自动删除（回收站/自动 trash→purge 已于 O5 下线）。',
    parameters: objectSchema({
      action: { type: 'string', enum: [...SESSION_CLEANUP_ACTIONS], description: 'list=只读候选（零写入）｜purge=手动永久删 DSH 会话目录（默认 dryRun + 二次确认）' },
      ids: { type: 'array', items: { type: 'string' }, description: '（可选）显式会话 id 列表（purge 执行必须显式；list/purge dryRun 可省略=预览候选）' },
      dryRun: { type: 'boolean', description: 'true=只出清单不写（默认 true）；false=真正执行（purge 不可逆，需 confirm）' },
      confirm: {
        anyOf: [{ type: 'boolean' }, { type: 'string' }],
        description: "purge 二次确认：单 id 传目标 id（confirm:'<id>'）；批量传 true（须先在同一进程跑过 purge dryRun 出清单，TTL 10min）",
      },
      force: { type: 'boolean', description: 'true=显式放行活跃/非候选会话（默认 false；会进回执 forced；秘书/origin 会话无论 force 都拒绝）' },
      reason: { type: 'string', description: '（可选）操作原因（进 purge manifest/审计事件）' },
    }),
    handler: sessionCleanupTool,
  },
  {
    // 早期版本 / 0.6.37 环6：秘书面自检控制（仅秘书面注册）。
    // 权限：加入 SECRETARY_ONLY_TOOL_NAMES ⇒ 总管面（MANAGER_TICKET_TOOL_NAMES）不含、执行者面不注册。
    // 边界：⛔ 不能关真异常告警与 L1–L3（无 watchdogEnabled/阈值/升级参数；set 只改 selfCheckMinutes）。
    name: 'superagent_watchdog_control',
    description:
      '自检控制（**仅秘书面**）：`status`=自检开关、intervalMinutes、下次预计、最近一次注入、当前 hold/静默原因、holds 列表；`set`=改周期自检（enabled 和/或 intervalMinutes；0=关 或 5–240 分钟）——写 settings 后**即时生效**（reschedule，不重启 DSH）；`hold`=临时静默周期自检/巡检**注入**（scope=workspace|chain|ticket；reason 必填 ≤200；ttlMinutes 5–1440 或 expiresAt ISO **必填其一**，⛔ 禁止无限静默）；`resume`=提前解除（holdId 或 scope+id；幂等）；`holds`=列 hold（过期自动清除并记 `watchdog/hold-expired`）。语义：hold/set **只影响周期自检注入**——真异常告警（state.watchdog.alerts）与巡检执行/L1–L3 升级**完全不受影响**，hold 生效期真异常仍注入。幂等；审计 `watchdog/settings-updated` / `hold-set` / `hold-clear` / `hold-expired`。',
    parameters: objectSchema({
      action: { type: 'string', enum: [...WATCHDOG_CONTROL_ACTIONS], description: 'status（缺省）｜set｜hold｜resume｜holds' },
      enabled: { type: 'boolean', description: 'set 用：true=开周期自检；false=关（等价 selfCheckMinutes=0；告警/L1–L3 不受影响）' },
      intervalMinutes: { type: 'integer', minimum: 0, maximum: 240, description: 'set 用：间隔（0=关；5–240 分钟）' },
      scope: { type: 'string', enum: [...WATCHDOG_HOLD_SCOPES], description: 'hold/resume 用：workspace｜chain｜ticket' },
      id: { type: 'string', description: 'hold/resume 用：scope=chain 时任务链号；scope=ticket 时执行单元号' },
      reason: { type: 'string', description: 'hold 用：静默原因（必填，≤200 字）' },
      ttlMinutes: { type: 'integer', minimum: 5, maximum: 1440, description: 'hold 用：TTL 分钟（5–1440；与 expiresAt 二选一）' },
      expiresAt: { type: 'string', description: 'hold 用：到期时间 ISO（与 ttlMinutes 二选一；须在未来）' },
      note: { type: 'string', description: 'hold 用：（可选）备注（≤2000 字）' },
      holdId: { type: 'string', description: 'resume 用：指定 holdId（或用 scope+id 匹配）' },
    }),
    handler: watchdogControlTool,
  },
{
    name: 'superagent_chain_create',
    description:
      // 早期版本c 文案修正：删掉过时的 "M1 只记录，M2 由执行者完成一单后自动推进"。
      // 早期版本：无活跃 scope 不再能「确认跳过」⇒ 自动建 scope / 无授权文档拒绝。
      '建任务链：把一组有顺序的任务串成任务链并自动创建第一个执行单元。使用时机：总管接到排链任务（链入口执行单元）后把活拆成有序步骤（或用户一次委托多个前后依赖任务）。tasks 按执行顺序给（每项 title/task/delivery）。首个执行单元由插件派执行者，审阅通过后按固定五步自动推进下一执行单元。**进 scope 是建链前提（本批起强制 fail-closed）**：① 工作区已有活跃 scope ⇒ 不重建，把本链绑定到首个可绑项（**无可绑项 ⇒ 建链被拒绝** `scope/no-free-item`，零写入）；**有多个活跃 scope 且无授权文档路径匹配 ⇒ 不猜、建链被拒绝**（`scope/ambiguous`，拒绝体带 `candidates`，零写入），此时用 `scopeId`/`itemKey` 显式绑定（见下）；**该链号已被其它 scope 持有 ⇒ 拒绝** `scope/chain-bound-elsewhere`（单一归属）；② 无活跃 scope 且 contextRefs（链级∪执行单元级）声明了 `docs/授权范围-*.md` ⇒ 自动建 `[auto] ` scope（只入账 1 个 AUTO 项，⛔ 不建票/不 release）并链级绑定；③ 都没有 ⇒ 结构化 `scope/required` 零写入（先写 3 行授权文档）。**绑定没真正发生一律拒绝且零写入**（含仅 `created:true` 但未绑定项）：⛔ 不会产出「`ok:true` 但 `chain.scopeId` 为空」的无归属链；拒绝体带 `scopeSkipReason` + `candidates`（仅歧义路径）+ `nextActions`。**显式绑定（可选）**：`scopeId`(+`itemKey`) 给定 ⇒ 精确绑定指定 scope/item（校验存在/本工作区/未归档/未物化，失败结构化拒绝且零写入），⛔ 不再走自动推导。`confirmSkipScope` **已废弃**（传 true 不再放行）。**已知限制**：本批只保证「链创建即有 scope 归属 + bindChain 投影」；A 档 ctx 注入/mapping 节点不保证（`context-autogen` 跳过已绑定 item、⛔ 不新增建节点能力），另立批。**无 scope 链归属（A6）**：链在上下文任务映射表中无 mapping 节点时，该链的轮次归属判 noOwner 属预期（仅当无唯一链号/多链歧义/映射无节点时；不新增“建节点”能力；如需正式节点另立小项）。',
    parameters: objectSchema(
      {
        title: { type: 'string', description: '链标题' },
        // 环 10：链级票类型缺省（链内执行单元按 task > chain > 类A 继承；缺省=类A）。R6/G3b 名词三词化。
        deliveryClass: { type: 'string', enum: ['A', 'B', 'C'], description: '（可选）任务链级类型缺省（三档门禁 Q9）：A=代码/改文件票（缺省）｜B=非代码只读票｜C=verifyOnly 纯只读验证票（免总管审阅）。链内执行单元按 `tasks[i].deliveryClass` > 本参数 > 类A 继承。只读/测试类整链才标 B/C；⛔ 标 C 却改源码/配置 ⇒ 自动转人工审阅+告警' },
        // 早期环 T：建链前必读上下文门禁 + 无活动 scope 创建确认门。
        contextRefs: { type: 'array', items: { type: 'string' }, description: '（Q18）链级「动工前必读」上下文指针（工作区相对/工作区外绝对；相对优先按 settings.taskContextRoot、回退工作区根；只读）。创建时逐条存在性校验；有 refs ⇒ 必须带 contextRead（覆盖链级+全部环级 refs + ≥1 关键用户原话/结论），否则拒绝 context/not-read-before-chain（⛔ 不建链不派单）。**授权文档也放这里**：含 `docs/授权范围-*.md`（链级或某环级均可）⇒ 无活跃 scope 时自动建 `[auto] ` scope 并绑定。' },
        contextRead: {
          type: 'object',
          description: '（Q18，有 contextRefs 时必填）建链前已读声明：{"refs":[全部 contextRefs，少一项=未读],"quotes":[≥1 条关键用户原话/结论]}；缺失/漏项 ⇒ 拒绝 context/not-read-before-chain。',
          properties: {
            refs: { type: 'array', items: { type: 'string' }, description: '已读的 contextRefs（必须覆盖链级+全部环级）' },
            quotes: { type: 'array', items: { type: 'string' }, description: '至少一条关键用户原话/结论引用' },
          },
          additionalProperties: true,
        },
        // 早期版本 F6 环2：链级 ctx 注入任务寻址（可选；⛔ 灰度开关）。
        contextTaskKey: { type: 'string', description: '（可选，F6）链级 ctx 注入任务寻址（mapping task key 或 v2 树地址 S-…/C-…/T-…）：建链后按该任务 A 档 ctx 注入（预算：总管面 400K / 秘书面 150K tokens；超限从后往前读满预算 + 剩余代码摘要，标来源/范围/⛔ 非逐字依据）。缺省 ⇒ 用 contextRefs 与 mapping files[]/exports[] 唯一匹配自动寻址；无寻址 ⇒ 不注入、不加返回字段。fail-soft：解析失败/文件缺失只记一行跳过提示+审计，⛔ 不阻断建链。' },
        // 0.6.75：显式 scope 绑定（可选；缺省走既有推导，逐字不变）。
        scopeId: { type: 'string', description: '（可选）显式绑定到指定 scope（如 `S-…`）：给定则精确绑定该 scope，⛔ 不再走「唯一活跃 scope / 授权文档路径匹配」推导；校验存在（本工作区账本）/未归档，失败结构化拒绝且零写入。缺省 ⇒ 既有推导逐字不变。' },
        // ENV-16：per-chain 建链绑定总管（缺省 ⇒ 结构化拒绝，⛔ 不静默 null）。
        manager: { type: 'string', description: '（ENV-16｜**per-chain 模式必填**）本链总管名或会话 id：建链时解析成真实 sessionId 写入 `chain.managerSessionId`（否则 per-chain 下链上总管恒 null ⇒ 执行者能派、无人可审阅 review/not-allowed）。用法：先 `subagent(name="manager-<链短号>")` 建总管，再建链传该名。**缺省**：per-chain ⇒ 结构化拒绝 `manager-name-required`（零写入）；per-ticket/reuse ⇒ 参数忽略（行为零变化，环总管仍由 `superagent_chain_managers_set` 注册）。名字解析＝单一解析器：**优先本工作区 live 子代理树中同名成员**（其次已注册行 `state.managers` / 链 `managers[]` / 链 `managerName`）；同名多行无法唯一判定 ⇒ `manager-name-ambiguous`（零写入，需显式传 sessionId）；宿主已归档行剔除；>24h 无更新的行只标 stale 不剔除。解析不到 ⇒ `manager-name-unresolved`（零写入）。' },
        itemKey: { type: 'string', description: '（可选，须与 `scopeId` 同传）绑定到该 scope 的指定 item：校验存在/未软删（excluded）/未物化（无 ticketId·chainId）/非 done·abandoned；缺省 ⇒ 取该 scope 首个可绑项；无可用项 ⇒ 结构化拒绝（⛔ 不静默跳过）。' },
        confirmSkipScope: { type: 'boolean', description: '（已废弃｜dev98 C′）保留字段仅做布尔类型校验：传 true **不再放行、不再落 scope/skip-confirmed**（忽略并在 chain/create 审计 `confirmSkipScopeIgnored`）。无活跃 scope ⇒ 自动建 scope（contextRefs 含 docs/授权范围-*.md）或结构化 `scope/required` 零写入。' },
        skipScopeReason: { type: 'string', description: '（已废弃，随 confirmSkipScope 一并忽略）保留字段仅用于审计回显（≤300 字）。' },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: LIMITS.chainTasks,
          description: '按执行顺序的任务列表',
          items: objectSchema(
            {
              title: { type: 'string', description: '该步标题' },
              task: { type: 'string', description: '该步任务说明（链内执行单元：开头写 3–5 行【意图切片】块——目标/为什么/边界/用户原话摘录；插件渲染为执行者卡独立段）' },
              delivery: { type: 'string', description: '该步交付要求（可选）' },
              deliveryClass: { type: 'string', enum: ['A', 'B', 'C'], description: '（可选）该步票类型（覆盖链级；缺省继承链级/类A）' },
              contextRefs: { type: 'array', items: { type: 'string' }, description: '（可选，Q18）该环「动工前必读」上下文指针（与链级合并；逐条存在性校验）' },
            },
            ['title', 'task'],
          ),
        },
      },
      ['title', 'tasks'],
    ),
    handler: chainCreate,
  },
  {
    name: 'superagent_chain_create_from_plan',
    description:
      '从计划文件/施工卡目录创建任务链（可追踪到文件）：解析 checklist（- [ ]）、## 小节、或目录里的 .md 施工卡，每步自动带来源文件/小节/行号；推进时任务卡要求执行者先读对应段落。使用时机：用户说“按这个计划/施工卡做”“分步骤执行这份文档”。planPath 用工作区内相对路径。与 superagent_chain_create 同口径门禁：声明 contextRefs ⇒ 必须带 contextRead（覆盖全部 refs + ≥1 关键原话/结论）；**进 scope 是建链前提**（无活跃 scope 时 contextRefs 含 `docs/授权范围-*.md` ⇒ 自动建 `[auto] ` scope 并绑定；否则 `scope/required` 零写入）。**多活跃 scope 且无授权文档路径匹配 ⇒ 不猜、建链被拒绝**（`scope/ambiguous`，拒绝体带 `candidates`，零写入）；活跃 scope 无可绑项 ⇒ `scope/no-free-item`；无活跃 scope 也无授权文档 ⇒ `scope/required`；该链号已被其它 scope 持有 ⇒ `scope/chain-bound-elsewhere`（均零写入）；可用 `scopeId`/`itemKey` 显式绑定（与 chain_create 同口径；校验失败零写入）。**绑定没真正发生一律拒绝且零写入**，⛔ 不产出无 scope 链。`confirmSkipScope` 已废弃（传 true 不再放行）。preview=true 只读预览不过门禁。**可选 `manager`（R2）**：per-chain 计划链可传总管名/会话 id（与 `superagent_chain_create` 同一解析器，建链时写入 `chain.managerSessionId`，回显 `managerBinding`）；缺省 ⇒ 照旧建链 + **非阻断**提示 `managerBindingMissing:true` + `nextActions`（建链后用 `superagent_chain_managers_set({scope:"chain"})` 注册链级总管，否则审阅 review/not-allowed）；per-ticket/reuse ⇒ 参数忽略。',
    parameters: objectSchema(
      {
        planPath: { type: 'string', description: '计划文件或施工卡目录（工作区内相对路径，如 docs/计划.md 或 施工卡/）' },
        mode: { type: 'string', enum: ['auto', 'checklist', 'headings', 'dir'], description: 'auto=优先 checkbox 再按 ## 小节；dir=目录里每个 .md 一张卡' },
        title: { type: 'string', description: '链标题（缺省：计划：文件名）' },
        delivery: { type: 'string', description: '整条链的交付要求（缺省按来源文件生成的默认要求）' },
        // 环 10：计划链同样可显式标记链级票类型（缺省=类A）。
        deliveryClass: { type: 'string', enum: ['A', 'B', 'C'], description: '（可选）链级票类型缺省（三档门禁 Q9）：A=代码/改文件票（缺省）｜B=非代码只读票｜C=verifyOnly 纯只读验证票（免总管审阅）。只读/测试类计划才标 B/C' },
        maxSteps: { type: 'integer', minimum: 1, maximum: 200, description: '最多取多少步（默认 40）' },
        preview: { type: 'boolean', description: '只解析并返回步骤预览，不创建链（默认 false）' },
        // 早期环 T attempt3 [N5]：与 chain_create 同口径的上下文/scope 门禁字段（本工具任务来自计划解析，
        // 因此 refs 只有链级；首票继承链级 refs 由既有建票口径合并）。
        contextRefs: { type: 'array', items: { type: 'string' }, description: '（Q18）链级「动工前必读」上下文指针（工作区相对/工作区外绝对；相对优先按 settings.taskContextRoot、回退工作区根；只读）。创建时逐条存在性校验；有 refs ⇒ 必须带 contextRead（覆盖全部 refs + ≥1 关键原话/结论），否则拒绝 context/not-read-before-chain（⛔ 不建链不派单）。' },
        contextRead: {
          type: 'object',
          description: '（Q18，有 contextRefs 时必填）建链前已读声明：{"refs":[全部 contextRefs，少一项=未读],"quotes":[≥1 条关键用户原话/结论]}；缺失/漏项 ⇒ 拒绝 context/not-read-before-chain。',
          properties: {
            refs: { type: 'array', items: { type: 'string' }, description: '已读的 contextRefs（必须覆盖全部）' },
            quotes: { type: 'array', items: { type: 'string' }, description: '至少一条关键用户原话/结论引用' },
          },
          additionalProperties: true,
        },
        // 早期版本 F6 环2：计划链同口径链级 ctx 注入任务寻址（可选；⛔ 灰度开关）。
        contextTaskKey: { type: 'string', description: '（可选，F6）链级 ctx 注入任务寻址（mapping task key 或 v2 树地址 S-…/C-…/T-…）：建链后按该任务 A 档 ctx 注入（预算：总管面 400K / 秘书面 150K tokens；超限从后往前读满 + 代码摘要）。缺省 ⇒ 用 contextRefs 唯一匹配自动寻址；无寻址 ⇒ 不注入。fail-soft：失败不阻断建链。' },
        // R2（T-20261205-668）：per-chain 计划链的可选总管绑定（与 chain_create 同一解析器；缺省非阻断提示）。
        manager: { type: 'string', description: '（可选，R2｜per-chain）计划链总管名或会话 id：与 `superagent_chain_create` **同一解析器**（live 子代理树优先；同名多行无法唯一判定 ⇒ `manager-name-ambiguous`，零写入；显式 sessionId 优先）。给出 ⇒ 建链时写入 `chain.managerSessionId` 并回显 `managerBinding`；**缺省 ⇒ 链照建 + 非阻断提示 `managerBindingMissing:true` + nextActions**（建链后用 `superagent_chain_managers_set({scope:"chain"})` 注册链级总管，否则审阅 review/not-allowed）；per-ticket/reuse ⇒ 参数忽略。' },
        // 0.6.75：显式 scope 绑定（可选；与 `chain_create` 同口径）。
        scopeId: { type: 'string', description: '（可选）显式绑定到指定 scope（如 `S-…`）：给定则精确绑定该 scope，⛔ 不再走「唯一活跃 scope / 授权文档路径匹配」推导；校验存在（本工作区账本）/未归档，失败结构化拒绝且零写入。缺省 ⇒ 既有推导逐字不变。' },
        itemKey: { type: 'string', description: '（可选，须与 `scopeId` 同传）绑定到该 scope 的指定 item：校验存在/未软删（excluded）/未物化（无 ticketId·chainId）/非 done·abandoned；缺省 ⇒ 取该 scope 首个可绑项；无可用项 ⇒ 结构化拒绝（⛔ 不静默跳过）。' },
        confirmSkipScope: { type: 'boolean', description: '（已废弃｜dev98 C′）保留字段仅做布尔类型校验：传 true **不再放行、不再落 scope/skip-confirmed**（忽略并在 chain/create 审计 `confirmSkipScopeIgnored`）。无活跃 scope ⇒ 自动建 scope（contextRefs 含 docs/授权范围-*.md）或结构化 `scope/required` 零写入。' },
        skipScopeReason: { type: 'string', description: '（已废弃，随 confirmSkipScope 一并忽略）保留字段仅用于审计回显（≤300 字）。' },
      },
      ['planPath'],
    ),
    handler: chainCreateFromPlan,
  },
  // 早期版本 / 0.6.46 环2 B2
  // 链追加/编辑环（**总管面+秘书面共享面**；
  // 权限=本链当前总管或 lead）。append 只改计划（链末尾 tasks），不预建票、不动 cursor/ticketIds；
  // 后续环仍按 lazy 口径在 advanceChain 建票。edit 改未开始环（未建票计划环，或已建票但票未动工
  // ⇒ 同步票面 title/task/delivery/deliveryClass）；已动工/终态票拒绝（票面保持旧样，以任务正文为准）。
  // 2026-12-03（T-20261203-525）用户口径「不是环可以增删改，是环监控worker。不是环控制worker」
  // 「需要先有环，但这属于强制总管填插件内容而已（保证插件可以监控到）」⇒ description 首句改「环＝监控锚点」：
  // 追加环 = 总管要派新 worker 时应新建监控锚点（⛔ 不是「扩展计划」）；⛔ 不新增 insert/remove/move 动作（用户已否定）。
  {
    name: 'superagent_chain_append',
    description:
      '**环＝监控锚点：追加环＝总管要派新 worker 时应新建的**监控锚点**，不是「扩展计划」**（2026-12-03 用户口径：「不是环可以增删改，是环监控worker。不是环控制worker」「需要先有环，但这属于强制总管填插件内容而已（保证插件可以监控到）」）。用法：**派 worker（执行者）前必须已有对应的环**——插件靠环监控，无环则派工不可见；要多派一个 worker ⇒ 先 append 一个环（＝新开一个监控锚点），再沿链派执行者。环是**收据**、⛔ 控制工具：它限制的是「不可见地派工」，不限制你怎么拆活/派几个；环数不预设（实际派几个 worker 就产生几个环）。**⛔ 没有 insert/remove/move 动作**（用户已否定「环可增删改」方向）：只有 `append`/`edit`/`meta` 三种，⛔ 不插队/不删环/不挪环——计划变化改走 `edit`（未开始环）或 `append`（往后加）。给**非终态任务链**追加/编辑执行单元（总管面＋秘书面；权限=本链当前总管或秘书）：`append`（缺省）把 `tasks:[{title,task,delivery?,contextRefs?}]` 追加到链末尾——**total 自动派生（tasks.length）、cursor/ticketIds 不变**（不预建执行单元，后续执行单元仍按 lazy 口径在上一执行单元 done 后创建）。`edit` 改**未开始的执行单元**（`index>=cursor+1`，或已创建但**未动工**的执行单元）的 title/task/delivery/deliveryClass/contextRefs（至少一个）：未动工（排队中、无执行者会话、无派发记录）会**同步到执行单元记录**并返回 `ticketSync:{ticketId,changedFields}` 且落 `chain/edit` 审计；已动工/终态/待处理拒绝且零写入（记录保持旧样 ⇒ 审阅请**以任务正文为准**）；已创建的不可再改 contextRefs。`meta` 改链标题，或**重钉链级 contextRefs**（`contextRefs` + `contextRead`；按现盘重解析并刷新 `contextRefsResolved`，后续执行单元卡注入新内容；**重钉只影响之后新建的执行单元，须在 `advance`/建下一环票之前完成**（已创建/已注入上下文不回溯）；`title`/`contextRefs` 至少一个；`contextRefs:[]`=清空，不要求 contextRead）。边界：⛔ 终态链拒绝且零写入（meta 与 updateChainTitle 现口径一致，可做元数据订正）；空 tasks/总数超上限（单链 ≤20）/字段非法 ⇒ 结构化错误；追加**非幂等**（同 tasks 重复追加）；meta 幂等（标题/解析结果均未变 ⇒ changed:false 零写零事件）。per-ticket 轮换链：追加推进前仍须注册该执行单元的总管（缺注册 ⇒ 该执行单元保持 queued + 通知秘书，不 failed）。**append 与 chain_create 同口径门禁**：执行单元级 contextRefs 逐条存在性校验；声明 refs ⇒ 必须带 contextRead（覆盖全部 + ≥1 关键原话/结论），否则 context/not-read-before-chain；**进 scope 是建链前提**：无活动 scope ⇒ 结构化 `scope/required` 零写入（append **不自动建 scope**——C′ 只作用于新建链；先 scope_create/scope_update bindChain 纳管本链）。`confirmSkipScope` 已废弃（传 true 不再放行，忽略并审计 `confirmSkipScopeIgnored`）。`edit` 不过 scope 门/读取门禁（仅存在性校验）。审计 `chain/append` / `chain/edit`。',
    parameters: objectSchema(
      {
        id: { type: 'string', description: '链号，如 C-20261112-001' },
        action: { type: 'string', enum: ['append', 'edit', 'meta'], description: 'append（缺省）=末尾追加执行单元；edit=改未开始的执行单元（需 index + 至少一个字段）；meta=改链标题/重钉链级 contextRefs（title 与 contextRefs 至少一个；「N 环」与实际不一致 ⇒ warn + 审计 chain/title-mismatch，不阻断）' },
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: LIMITS.chainTasks,
          description: 'append 用：按追加顺序给出的新环列表',
          items: objectSchema(
            {
              title: { type: 'string', description: '该环标题' },
              task: { type: 'string', description: '该步任务说明（链内执行单元：开头写 3–5 行【意图切片】块——目标/为什么/边界/用户原话摘录；插件渲染为执行者卡独立段）' },
              delivery: { type: 'string', description: '该环交付要求（可选）' },
              contextRefs: { type: 'array', items: { type: 'string' }, description: '（可选，Q18）该执行单元「动工前必读」上下文指针（逐条存在性校验；声明则须带 contextRead 覆盖；缺失 ⇒ context/missing 零写入）' },
            },
            ['title', 'task'],
          ),
        },
        // 早期环 T attempt3 [N5]：append 与 chain_create 同口径的读取门禁/无 scope 确认门字段。
        contextRead: {
          type: 'object',
          description: '（Q18，append 声明执行单元级 contextRefs 时必填；meta 重钉非空 chainRefs 时也必填）已读声明：{"refs":[全部 contextRefs，少一项=未读],"quotes":[≥1 条关键用户原话/结论]}；append 覆盖本批执行单元级 refs，meta 覆盖「新链级 refs ∪ 既有执行单元级 refs」（与 chain_create 同口径）；缺失/漏项 ⇒ 拒绝 context/not-read-before-chain（零写入）。',
          properties: {
            refs: { type: 'array', items: { type: 'string' }, description: '已读的 contextRefs（必须覆盖全部）' },
            quotes: { type: 'array', items: { type: 'string' }, description: '至少一条关键用户原话/结论引用' },
          },
          additionalProperties: true,
        },
        confirmSkipScope: { type: 'boolean', description: '（已废弃｜dev98 C′，append 用）保留字段仅做布尔类型校验：传 true **不再放行、不再落 scope/skip-confirmed**（忽略并在 chain/append 审计 `confirmSkipScopeIgnored`）。无活跃 scope ⇒ `scope/required` 零写入（append **不自动建 scope**，请先 scope_create/scope_update bindChain）。' },
        skipScopeReason: { type: 'string', description: '（已废弃，随 confirmSkipScope 一并忽略）保留字段仅用于审计回显（≤300 字）。' },
        index: { type: 'integer', minimum: 0, maximum: LIMITS.chainTasks, description: 'edit 用：环下标（0-based；须为未开始环，或已建票但票未动工（排队中、无执行者会话、无派发记录））' },
        title: { type: 'string', description: '（edit/meta 用）edit=该环新标题（未动工票会同步票面）；meta=链新标题（含「N 环」时与 tasks.length 比对，不一致 ⇒ warn+审计 chain/title-mismatch）；meta 时可省略（仅重钉 contextRefs）' },
        task: { type: 'string', description: '（可选，edit 用）新任务说明（未动工票会同步票面）' },
        delivery: { type: 'string', description: '（可选，edit 用）新交付要求（未动工票会同步票面）' },
        deliveryClass: { type: 'string', enum: ['A', 'B', 'C'], description: '（可选，edit 用）新票类型（A=代码/改文件票缺省；B=非代码只读票；C=verifyOnly 只读验证票）。仅对**未动工**票同步生效（票面类型同步为新值、按新类型门禁）；已动工票拒绝。' },
        contextRefs: { type: 'array', items: { type: 'string' }, description: '（可选，Q18）edit=替换该未开始执行单元的「动工前必读」上下文指针（存在性校验；[]=清空）；meta=**重钉链级** contextRefs（存在性校验 + contextRead 覆盖新链级∪既有执行单元级 refs + 只读现盘重解析，刷新 chain.contextRefsResolved；重钉只影响之后新建的执行单元，须在 advance/建下一环票之前完成（三词口径：环票＝链内执行单元）；[]=清空，不要求 contextRead）' },
      },
      ['id'],
    ),
    handler: chainAppend,
  },
  {
    // [O7-R1 档2 · T-20261203-507] `chain_pause` + `chain_start` → `superagent_chain_start({resume:true})`。
    // 旧名 `superagent_chain_pause` 在 SHIM 表转发到原 chainPause handler（⛔ 改业务逻辑）。
    // ⚠️ 工具名/描述保持原样（本对只合并"入口"，不新增文字）。
    name: 'superagent_chain_start',
    description:
      '启动/继续任务链：把暂停或待启动的链置为 running，从 cursor 处继续。使用时机：chain_create 后用户确认开跑，或链 paused 后用户说“继续”。**`resume:true`＝暂停链（原 superagent_chain_pause 语义）：当前单可跑完，但不自动推进到下一单**（用户要改需求/去忙别的/需要先决策时用）。安装审批门：链停在 awaiting-install-approval 时必须先在用户批准安装+重启后带 installApproval 才能恢复；未带会被拒绝（不绕过批准）。',
    parameters: objectSchema({
      id: { type: 'string', description: '链号，如 C-20261112-001' },
      resume: { type: 'boolean', description: '（可选）true（缺省）=启动/继续；**false=暂停链**（当前单跑完，不自动推进到下一单；等价旧 superagent_chain_pause，由插件内部分派到同一 handler）' },
      installApproval: {
        type: 'object',
        description: '（可选）安装审批门的批准记录：用户批准安装+完成安装重启后由秘书带填，插件清 gate（state=approved）并恢复链路推进。',
        properties: {
          by: { type: 'string', description: '批准人/秘书会话 id（可选，缺省=调用会话）' },
          note: { type: 'string', description: '备注（可选，如"已安装 0.6.27 并重启"）' },
        },
        additionalProperties: false,
      },
    }, ['id']),
    // `resume:false` ⇒ 分派到 chainPause（⭐ 工具层薄分发；⛔ 不改 chainStart/chainPause 业务逻辑）。
    handler: async (ctx, args, exec, face, guard) => (args?.resume === false
      ? chainPause(ctx, args, exec)
      : chainStart(ctx, args, exec)),
  },
  // 早期版本 / 0.6.37 环3：统一暂停/恢复。
  // [O7-R1 档2 · T-20261203-507] `pause` + `resume` → `superagent_pause({action:"pause"|"resume"})`。
  // 两半合并前都在 SECRETARY_ONLY ⇒ 家族名同样进 SECRETARY_ONLY（等价保持，总管面不可见）。
  PAUSE_FAMILY_DEF,
  {
    name: 'superagent_chain_stop',
    description: '暂停任务链（R2：chain_stop = chain_pause 等价别名，可恢复）：不再推进；当前单按 ticket_stop 规则落 paused。继续用 chain_start / superagent_resume；要结束请 chain_abandon。使用时机：用户说“这个链先停/别做了”。',
    parameters: objectSchema({ id: { type: 'string', description: '链号' }, reason: { type: 'string', description: '停止原因（可选）' } }, ['id']),
    handler: chainStop,
  },
  {
    name: 'superagent_chain_status',
    // 早期版本c 文案修正：删掉过时的 "M2 起含边界压缩记录"
    // + 补 followups 显示（用户要求"要更新到链上，显示出来"）。
    // 早期版本 B3：增 compact/limit（默认全量，不破坏调用方）。
    // 早期版本 / 0.6.38 环1 D：compact 模式增每环 `{id,title,status}` 明细（受 limit 约束）。
    // 早期版本 / 0.6.46 环1 B6：compact 增 `ringsTotal`=计划环总数（未截断），
    // `ringsCount`=本次显示条数（两者不同即表示截断）；`limits.rings` 文案带「共 N 环」。
    description: '查任务链状态：状态、cursor、执行单元顺序、记忆窗口/边界压缩记录、**链 followups（已弃用 deprecated，只读兼容 1 批：明细 ≤50 + 计数摘要）**。**compact:true**=精简模式（只返回 id/title/status/cursor/执行单元进度/**每环 rings {id,title,status}**（ringsCount=显示条数、ringsTotal=计划环总数、不同即截断）/待办计数/指针；`limits.rings` 明示「明细最多 N 条（共 M 环；需要更多传 limit）」）；limit=followups 明细与 rings 条数上限（默认 50）。使用时机：用户问“链到哪了/还有哪些待后续”，或推进前确认。',
    parameters: objectSchema({
      id: { type: 'string', description: '链号' },
      compact: { type: 'boolean', description: '（可选）true=精简返回体（默认 false=全量，行为不变）' },
      limit: { type: 'integer', minimum: 1, maximum: 200, description: '（可选）followups 明细条数上限（默认 50）' },
    }, ['id']),
    handler: chainStatusTool,
  },
  {
    name: 'superagent_status',
    // 早期版本 / 0.6.46 环1 B3：体积口径——note 一行+历史指针、
    // chains.rows 默认 ≤20 行（rowsTotal/rowsLimit/rowsCount）、`compact:true` 精简返回；⛔ activeTasks/delivery 口径不变。
    description: `总览（只读）：当前工作区执行单元/任务链统计、状态分布、state 文件位置、公告注入元数据。\`note\` 一行当前口径+历史指针（changelog 见 \`plugin/README.md\`）；\`chains.rows\` 默认 ≤20 行（\`rowsTotal\`/\`rowsLimit\`/\`rowsCount\`，超限截断）；**\`compact:true\`=精简返回**（只回 counts/activeTasks/needsAttention 摘要/指针，\`omitted\` 列省略字段）。**followups 读入口（已弃用 deprecated，只读兼容 1 批）**：返回 \`followups{summary,rows,deprecated}\`；长列表按字节截断（rowsLimit/maxBytes）并给 pointer；⛔ 不再新增 followup（新缺口走补漏上报 suggestions）。**活跃任务口径**：${buildActiveTasksScopeText()}——唯一可加的“还有多少活”数字；\`tickets.total/byStatus\` 含执行单元明细，⛔ 不要与 chains 相加。**主读入口＝\`tasks\`**（返回体以 \`tasks\` 为主读入口：任务链为主；\`tickets.total\` 含链内执行单元明细，已标 deprecated ⇒ 读任务口径用 \`tasks\`/\`activeTasks\`）。**abandoned=已废弃**（需求取消的终态，按归属计入 \`byStatus\`；⛔ 不计 activeTasks/失败/超时）。`,
    parameters: objectSchema({
      compact: { type: 'boolean', description: '（可选）true=精简返回体（只给 counts/activeTasks/needsAttention 摘要/指针；默认 false=全量）' },
    }),
    handler: statusTool,
  },
  {
    // 早期版本（P1）：压缩可观测只读工具（秘书/总管面；executor 面不装）。
    // 早期版本：补 records.lastCompression（state.lastCompression 成功记录）+ observable 语义拆分。
    // 早期版本：成功/失败分离记录（records.lastSuccess / records.lastFailure / records.counters）。
    name: 'superagent_compression_status',
    description: '压缩状态（只读）：live-compact 安装/引擎/preset 可用性、宿主 compaction 服务能力、最近一次真机压缩尝试（records.lastCompression）、**最近成功（records.lastSuccess，失败不覆盖）与最近失败（records.lastFailure，含 retryable/attempts）分列 + counters（success/failure/consecutiveFailures/时间）**、最近压缩触发（链边界/总管记忆/清理）、回退与失败记录（mode=fallback / confirmed=false / result=failed）。**`breakdown`（只读 CONTEXT BREAKDOWN，仅全量模式含）**：tool/text/summaries 的字符数（精确）与 token（宿主 tokenMeter 可用 ⇒ 宿主节点值；否则 chars/4 估算且 `estimated:true`，⛔ 不伪造实测）+ 占比、压缩块账本 bN→seq（会话日志块账本；日志不可用/超限 ⇒ state 锚点且 `bn:null`，⛔ 不编造块号）、最近决策行（里程碑跳过/最近压缩）；`available:false` 表示不可得（不造假 0）。使用时机：用户/总管问“压缩到底发生没有/为什么 fallback”、或要看上下文分布/压缩块。**compact:true=精简返回**（只回 records.counters/lastSuccess/lastFailure/verifiedReadings + summary.line + pointer，不含 breakdown，<2KB）。⛔ 不把“已请求”当“已压缩”、不把中间可重试失败冒充最终失败（confirmed 只认 result=done）；available:true 只表示有数据源（≠宿主可观测，看 observable.hostService）。**多会话归属（dev98 T2，仅全量模式）**：`currentSessionId`=调用方会话 id（取不到 ⇒ null）；`sessions[]`=per-session 压缩账本只读投影（sessionId/at/ok/code/reason/kind/compactionId/shadowedTokenCount/lastSuccessAt/lastFailureAt/current；按 at 降序 cap 20；旧 state 无记录 ⇒ `sessions:[]`，⛔ 不伪造；compact:true 不含）。',
    parameters: objectSchema({
      compact: { type: 'boolean', description: '（可选）true=精简返回体（只回 records.counters/lastSuccess/lastFailure + summary.line + pointer，<2KB）；默认 false=全量（行为逐字节不变）' },
    }),
    handler: compressionStatusTool,
  },
  // [O7-R1 档2 · T-20261203-507] `note_list` + `note_consume` → `superagent_note({action:"list"|"consume"})`。
  // 旧名在 SHIM 表（family-shims.js）转发到同一子 handler；面级权限=两半合并前都只在秘书面 ⇒ 家族工具
  // 进 SECRETARY_ONLY（见 SECRETARY_ONLY_TOOL_NAMES，等价保持）。
  NOTE_FAMILY_DEF,
  NOTICE_FAMILY_DEF,
  {
    // 早期版本 / 0.6.31 Ring1 ⑫
    //
    // 秘书面 + 总管面都注册（用户裁定由秘书/lead 转达、triage 由总管做）。
    name: 'superagent_followup_update',
    description: '**【已弃用 deprecated｜存量收口兼容（仅既有行）】followups 机制已退役**（改用补漏上报：执行者 suggestions → 总管逐条裁定 → 秘书加批；⛔ 不得新增 followup）。仅用于处理存量旧行：按 id 更新顶层 state.followups 的 status（pending|scheduled|done|dismissed）、needsUser、disposition（done|scheduled|escalated）、suggestedBatch、evidence（**文件路径数组**）、note（追加不覆盖）；未知 id ⇒ `followup/not-found`（零写入、不新增行）；返回体带 `deprecated` 标记。使用时机：仅用户裁定存量旧待办时收口；⛔ 不要为“看起来干净”把未完成项标 done（要带证据/指针）。disposition/status=done 而无 evidence ⇒ 返回 warning（ok:true fail-soft，审计带 evidenceWarning）。顶层 id 不存在时到链内 followups 找同 id 并委托既有链逻辑。幂等：同值 no-op 不发事件。',
    parameters: objectSchema({
      id: { type: 'string', description: 'followup id（如 FU-C-20261114-009-q34；顶层或链内均可）' },
      status: { type: 'string', enum: [...followupUpdate.TOP_LEVEL_FOLLOWUP_STATUSES], description: '新状态（pending|scheduled|done|dismissed；dismissed=确认忽略）' },
      needsUser: { type: 'boolean', description: '（可选）是否需用户裁定（done/dismissed 默认清空）' },
      disposition: { type: 'string', enum: [...followupUpdate.TOP_LEVEL_FOLLOWUP_DISPOSITIONS], description: '（可选）triage 处置：done=已办结｜scheduled=已排期｜escalated=需用户裁定' },
      suggestedBatch: { type: 'string', description: '（可选）建议批次（如 dev58）' },
      evidence: { type: 'array', items: { type: 'string' }, description: '（可选）证据**文件路径**数组（⛔ 不传目录裸字符串；办结必带）' },
      note: { type: 'string', maxLength: followupUpdate.FOLLOWUP_UPDATE_LIMITS.note, description: '（可选）备注（**追加**，不覆盖历史；≤500 字，超限结构化拒绝）' },
      reason: { type: 'string', description: '（可选）本次写入口径/依据（审计事件用）' },
    }, ['id']),
    handler: followupUpdateTool,
  },
  // 早期版本 / 0.6.31 Ring2 ⑭：20 分钟分层进度自查 + 逐级上报。
  // [O7-R1 档2 · T-20261203-507] `escalation_list` + `escalation_ack` → `superagent_escalation({action:"list"|"ack"})`。
  // 两半合并前都在 MAIN（秘书+总管共享只读/回执面）⇒ 家族名同样进 MAIN（等价保持，总管面常量 −1）。
  ESCALATION_FAMILY_DEF,
  // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 每环总管注册（仅秘书面）。
  {
    name: 'superagent_chain_managers_set',
    description: 'per-ticket 逐环 / per-chain 全链：注册任务链总管（秘书面专用）。**按行 `scope` 区分两种模式（同一次调用不得混用）**：①**逐环（默认）**`[{ring(1-based), name?, sessionId?}]`——settings.managerRotation=per-ticket 时，总管 chain_create 后插件注入秘书「先建第 1 环；后续环到票前再建/注册下一环」；②**全链**`[{scope:"chain", name?, sessionId?}]`——per-chain 换总管入口：一次写 `chain.managerSessionId/managerName` 接管**全链所有环（含尚未 lazy 创建的环）**，⛔ 不写 `chain.managers[]`/不改逐环注册表；一次调用最多 1 条 chain 行，chain 行**不得带 ring**（带了 ⇒ `chain-managers/mixed-scope` 零写入）。**per-chain 动态轮换**：总管上下文达换人阈值（settings.managerContextRotateRatio，默认 0.6）时，插件注入「第 N 环已 hold + 建议名」，秘书建新总管后用本工具注册该环即放行。秘书创建 subagent 后用本工具登记（逐环 `[{ring, name}]` 或全链 `[{scope:"chain", name}]`）。**`sessionId` 可省略**：DSH `subagent` 只返回名字、不回 session id，省略时插件按 name **自动解析**会话 id（宿主 live 子代理树 / state.managers / subagentCatalog 投影，只认精确名；⛔ 不用直读 state.json 手抄 id）；也可显式传 sessionId 兼容。解析不到 ⇒ `manager-session-id-required`；同名多候选 ⇒ `manager-session-id-ambiguous`（⛔ 不静默猜）。校验：逐环 ring 范围 / 名字合法（1–32 位小写字母数字连字符）/会话归属/工作区/manager-face/全链行非已归档；幂等（逐环同 ring 覆盖；全链同值 `changed:false` 零写零事件）；非法 ⇒ 结构化错误。注册后补装总管面并补派当环执行单元/注入状态卡；未注册/缺环 ⇒ 该执行单元保持 queued（不 failed）。',
    parameters: objectSchema({
      chainId: { type: 'string', description: '链号，如 C-20261114-010' },
      managers: {
        type: 'array',
        minItems: 1,
        maxItems: 50,
        description: '总管登记行（逐环 `{ring,...}` 或全链 `{scope:"chain",...}`；两种不得混用）；sessionId 可省略（按 name 解析）',
        items: {
          type: 'object',
          properties: {
            ring: { type: 'integer', minimum: 1, maximum: 50, description: '第几环（1-based；**逐环模式必填**；`scope:"chain"` 时必须缺省，否则 `chain-managers/mixed-scope` 零写入）' },
            scope: { type: 'string', enum: ['chain'], description: '（可选）"chain"=全链接管：一次写 `chain.managerSessionId/managerName`，接管全链所有环（含尚未创建的环）；此模式不得给 ring、一次最多 1 条、不得与逐环行混用' },
            sessionId: { type: 'string', description: '（可选）总管会话 id；**省略时按 name 自动解析**（宿主 live 子代理树 / state.managers / subagentCatalog，只认精确名；解析不到 ⇒ manager-session-id-required，歧义 ⇒ manager-session-id-ambiguous）。显式传值原样透传' },
            name: { type: 'string', description: '（可选）总管名（逐环建议 manager-<chain 短号>-r<ring>；全链行给链级总管名）；缺 sessionId 时必须给' },
          },
          additionalProperties: false,
        },
      },
    }, ['chainId', 'managers']),
    handler: chainManagersSetTool,
  },
  // F10 R2：会话接管 handover（仅秘书/lead 面）。
  {
    name: 'superagent_handover',
    description: '会话接管（handover，仅秘书面）：**只交接 scope**（**唯一改负责会话入口**）—— 把活跃链所属 scope、或**显式 `scopeId`（scope-only，无链也可；0 条活动链且未给 scopeId ⇒ `handover/no-active-chain` + nextActions，⛔ 不猜 scope）** 的 `leadSessionId`（同事务写 `updatedAt`）改为新秘书会话；链/票归属字段（chain.ownerSessionId、chain.originSessionId、票 origin、flow.dispatchResolve、scope.createdBy）**一律不写**，读侧已统一按 scope lead 生效（链/票只是跟随，无需逐字段迁移）。可选注册当前环新总管。使用时机：用户在新会话里说「接管/继续」且旧秘书会话已归档/不再使用（宿主无改父子关系 API，⛔ 不能 re-parent；本工具=可行替代）。校验：目标会话必须**已 attach 为有效 root**（新会话先发消息让插件记录；**attach 只证明 root 有效 ≠ 授权交接**）、链必须活动（scope-only 不要求链）、`expectCursor` 不符则拒绝；**fail-closed：链无 scope / scope 行缺失 / scope 已归档 / scope 无 lead / scope-only 显式 scopeId 缺失-不存在-已归档 ⇒ `handover/scope-not-ready` + reason（零写零事件；legacy 空 lead ⛔ 不用 `scope.createdBy` 兜底）**；`scope_update` 的 lead 写入已拒绝并 redirect 到本工具。幂等（同目标重复调用 changed=false）。in-flight 环默认**等完成不打断**（返回 status/advice；处置用 ticket_stop/retry）。⛔ 不建票/不派新票/不改票链业务状态/不重跑 in-flight/不自动归档旧秘书；审计事件 `session/handover`（scope lead before/after；scope-only 带 `scopeId/scopeOnly` 且 chainId=null）。**返回 manager 三值读数**：`chainEntry`（链内该环登记行）/`registry`（state.managers 注册行）/`live`/`reachable`（不可得 ⇒ null，⛔ 不猜）；`registered` 语义仍是「本次调用是否注册成功」（≠当前环有无总管）。**旧子会话镜像（交接周期）**：迁移成功后在同一事务内登记一行交接镜像（state 顶层 `handoverMirrors`，⛔ 不改 schemaVersion），此后本链旧子会话（各环总管/执行者，快照见 `mirror.oldSessionIds`）的报告/提问/审阅结果会**抄送本会话**（只入 next-step inbox、⛔ 不起轮/⛔ 不 steer 打断；`[子agent反馈]` 标记；幂等去重）；**scope-only 无在飞链 ⇒ 不建镜像**（`mirror.registered:false` + code）；旧子会话**不打断**（照常干完自己的活），全部结束（归档/非 live）或链终态后镜像登记自动收口（`mirror` 返回 registered/created/oldSessionCount/until）。**`changed:false` ⇒ `alreadyMigrated:{fromSessionId,at,by}`**（只读 events.jsonl 尾部窗口反查；窗口外可能查不到 ⇒ null+hint，⛔ 不伪造旧秘书）。⛔ 旧环总管是旧秘书的子会话：新秘书不在同一 subagent 树，**不能 send_message**；口径请写票面 note 或经新环总管 prompt 转达（返回 manager.reachable 可判）。**旧会话静默注入**：迁移成功且事务内确有旧 scope lead 被替换时，向该旧会话注入一行「已交接，静默只读」（`silentNotice` 返回；只一次；live running→steer / idle→inject，⛔ 不唤醒非 live/归档旧会话）。',
    parameters: objectSchema({
      chainId: { type: 'string', description: '（可选）链号 C-…；缺省=工作区**唯一活动链**（多条 ⇒ chain-ambiguous；**0 条 ⇒ handover/no-active-chain**，须显式传 scopeId 做 scope-only，⛔ 不猜 scope）' },
      scopeId: { type: 'string', description: '（可选）scope-only 目标 scope id（**必须显式**；无活动链也可）；与 chainId 同传时必须属于同一 scope（否则 scope-chain-mismatch）。缺省不自动选 scope：仅按唯一活动链解析，0 条 ⇒ no-active-chain' },
      toSessionId: { type: 'string', description: '（可选）目标秘书会话 id；缺省=**调用方会话**（新会话里直接调用即可）。必须已是有效 root 候选（新会话先发一条消息触发 attach）' },
      reason: { type: 'string', description: '（可选）发起原因（审计事件用，≤500 字）' },
      expectCursor: { type: 'integer', minimum: 0, description: '（可选）期望链 cursor（防并发换会话）；与现盘不符 ⇒ handover/cursor-mismatch 且零迁移' },
      manager: {
        type: 'object',
        description: '（可选）当前环新总管（须宿主先建 subagent）：与 superagent_chain_managers_set 同形；缺省不注册，返回 hint',
        properties: {
          ring: { type: 'integer', minimum: 1, maximum: 50, description: '（可选）第几环（1-based；缺省=当前环 cursor+1）' },
          name: { type: 'string', description: '（可选）总管名；sessionId 省略时按 name 解析（⛔ 不静默猜 id）' },
          sessionId: { type: 'string', description: '（可选）总管会话 id；省略时按 name 解析' },
        },
        additionalProperties: false,
      },
    }),
    handler: handoverTool,
  },
  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.40 环1：授权范围账本 6 工具（早期版本 +archive；
  // 早期版本 S 环删 scope_hold ⇒ 7→6）
  // 早期版本 S 环口径（按用户要求）：**scope 只入账；推进靠 lead 手动放行（scope_release=唯一建票入口）**；
  // 无自动放行驱动、无 hold/冻结/绑定窗口/confirm 派生；read 面（scope_list）进 MAIN（秘书+总管只读），
  // 其余写入口仅秘书面。
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // 早期版本 / F9-C R1：
  // 废弃（abandoned）× 3（ticket/chain/scope item）+ restore 反向（同一工具 action=restore）。
  // 权限：仅秘书/lead 面（SECRETARY_ONLY；总管/执行者面不装 + handler face 硬拒）。
  // 门禁：abandon 必须过 Q12 独立审核门（继承 lead 上下文；unwired/reject/timeout ⇒ 零写入）；
  //       restore 是反向恢复（不需要审核），保留原票/链/证据（⛔ 物理删除）。
  // 级联：默认**不**自动；chain_abandon 仅 `cascade:true` 时级联未终态执行单元。
  // -------------------------------------------------------------------------
  {
    name: 'superagent_chain_abandon',
    description:
      '**显式废弃任务链**（仅秘书面；用户明话后由秘书执行）：abandoned＝需求取消/放弃（⛔ 失败/完成；≠paused「可恢复暂停」）。语义：任务链置 abandoned（真终态；⛔ done 不可废弃；链上 running 执行单元须先 `ticket_stop`；queued/paused/needs_you 执行单元**必须显式 `cascade:true`** 才级联废弃——级联默认**不**自动）。**必须过 Q12 独立审核门**（继承秘书上下文 + 触发时刻最新用户原话；unwired/reject/timeout ⇒ **零写入**）。保留记录/任务链/证据/事件（⛔ 物理删除）；写 `abandonedFrom/At/By/Reason`；事件 `chain/abandoned`（by/at/reason/cascade/cascadedTicketIds + 审核结论）。幂等：已 abandoned ⇒ `changed:false`。**`action:"restore"`=误废恢复**：回到原 `abandonedFrom`（running→queued；缺失⇒queued）；恢复到 queued/running 走既有 `chainStarted` 续跑；被级联废弃的执行单元**不自动恢复**（返回 abandonedTicketIds，逐个 ticket_abandon restore）；事件 `chain/restored`。',
    parameters: objectSchema({
      action: { type: 'string', enum: [...ABANDON_ACTIONS], description: 'abandon（缺省）=废弃；restore=误废恢复（反向）' },
      id: { type: 'string', description: '链号，如 C-20261125-055' },
      reason: { type: 'string', description: '废弃理由（abandon 必填，≤500 字；交 Q12 审核 AI 复核）；restore 时可选' },
      cascade: { type: 'boolean', description: 'abandon 用：true=显式级联废弃未终态执行单元（queued/paused/needs_you；running 仍须先 stop）；缺省 false=有未终态执行单元则拒绝（级联默认不自动）' },
    }, ['id']),
    handler: chainAbandonTool,
  },
  {
    // 早期版本 R1：设置口径**按需查询**（只读；仅主会话 lead/秘书面注册，
    // 总管/执行者面不装）。设置清单不进常驻提示词 —— 用户提设置名词时先查本工具口径，再改。
    // 单一来源=board.js#SETTINGS_RULES（含中文名/别名/默认/范围/影响/改法/风险）；派生层=settings-catalog.js。
    name: 'superagent_settings_list',
    description: '只读查询设置口径（设置清单不进常驻提示词）：按自然语言名词/别名（如「归档天数」「轮换模式/一链一总管」「安装门」「看门狗/自检」）或精确 key 命中，返回中文名/key/当前值/默认值/范围枚举/影响/修改方式/风险等级；高风险键标 highRisk+userOnly（**仅用户明话可改**）。无参数 ⇒ 全部设置键精简列表。**只读**：**无写副作用**、**不落账本事件**；未命中 ⇒ matches:[] + hint（⛔ 不猜）。秘书：用户提设置名词 ⇒ 先查口径再改。',
    parameters: objectSchema({
      query: { type: 'string', description: '自然语言名词/别名（如「归档天数」「看门狗」「一链一总管」；与 key 二选一，key 优先）' },
      key: { type: 'string', description: '精确设置 key（如 artifactRetentionDays；优先于 query）' },
    }),
    handler: settingsListTool,
  },
  {
    // 早期版本 D2-R3（P5）：每轮（会话轮次）上下文划分的
    // **ack/check 工具**（仅秘书/lead 面=SECRETARY_ONLY；总管面/执行者面不装）。
    // 触发＝会话轮次（代码检测+唤醒）；判断=lead；本工具只做「lead 判断后的记账/映射写回/只读查看」。
    // ⛔ 代码不自动判定归属；⛔ 不改链派发门禁（不是链门，不阻断链/票派发）。
    name: CONTEXT_ATTRIBUTION_TOOL_NAME,
    description:
      `上下文归属 ack/check（每轮强制划分的记账入口；**秘书判断后调用**）：\`action:"check"\`=只读查看未 ack 轮次/最近 acked/scope 重整/会话基准/映射表 scope→chain→ticket 树（零写副作用）；\`action:"ack"\`=记账：\`targets\`（旧 task key 或 scope→chain→ticket 树地址，写回 \`${CONTEXT_MAPPING_REL}\`，rounds 去重升序；只更新既有叶子，⛔ 代码不自动建任务）或 \`noOwner:true\`（判无归属；⛔ 不写 mapping，留会话 3 轮/3h 地板）或 \`scopeId\`（清该 scope 创建时的重整提醒 + **该 scope 陈旧提醒收口**：整 scope 一条 ack，不隐式 ack 未判断轮次）。\`rounds\` 缺省=全部未 ack 轮次（带 targets/noOwner 时）。幂等：重复 ack ⇒ alreadyAcked 不重复写。无 scope 链/映射无节点 ⇒ auto-ack 不写、秘书判 noOwner 属预期（mapping 不写 noOwner 行；⛔ 不是 bug，不新增“建节点”能力）。⛔ 归属判断归秘书（模型判断，代码不判）；⛔ 不改链派发门禁。唤醒硬性不可关（每轮都提醒；未 ack ⇒ 下轮重复提醒，无开关）。**跨会话结转（A3）**：旧秘书会话的未 ack 轮次不再出现在新秘书的每轮唤醒文本（仍保留在账本、\`check\`/看板可见、可审计），需显式收口时传 \`sessionId:"<旧会话 id>"\`（ackBy 仍记调用者；同号跨会话 ⇒ \`context/round-session-ambiguous\` 零部分写）。**出参按调用会话收敛（R3/X3③）**：\`check\`/\`ack\` 返回的 \`pendingCount\`/\`pendingRounds\`/\`pendingRefs\`/\`pending\` 默认只含**本会话**（+ 旧行缺 sessionId 的兼容行），全量审计量见 \`pendingAllCount\`/\`pendingOtherSessionCount\`；要查/收口其它会话 ⇒ 显式传 \`sessionId:"<会话 id>"\`（逃生口；账本不删，仍可审计）。**默认 noOwner 读侧降噪（R4/X3④）**：\`check\` 的 \`pending\` 默认还剔除本会话里**超过 3 轮/3h 地板且确定无归属**的轮次（\`floorSuppressed.count\`/\`rounds\` 给被剔除量与轮号；每轮唤醒只留一行合计，不再逐轮重复提醒）；**只降显示噪声——⛔ 不 ack、⛔ 不写 mapping、⛔ 不改账本**（\`rounds\` 原样保留，显式 \`sessionId\` 仍可查全部、可正常 ack）；地板内 / 有 node 归属 / 归属不确定（旧行缺 sessionId、seq 兜底计数口径、本会话仍有未关闭轮）⇒ **一律不跳过**（fail-closed 宁吵勿漏）。`,
    parameters: objectSchema({
      action: { type: 'string', enum: [...CONTEXT_ATTRIBUTION_ACTIONS], description: 'check=只读查看；ack=秘书判断后记账（缺省 check）' },
      sessionId: { type: 'string', description: '（可选）目标会话 id：check=按该会话收敛出参（显式逃生口/查旧会话；缺省=本会话，⛔ 其它会话默认排除）；ack=显式收口**旧秘书会话**的未 ack 轮次（缺省=本会话；ackBy 仍记调用者；旧轮仍在账本/check 可见）' },
      rounds: { type: 'array', items: { type: 'number' }, description: '（可选，ack）轮号数组；缺省=全部未 ack 轮次（带 targets/noOwner 时）' },
      targets: { type: 'array', items: { type: 'string' }, description: `（可选，ack）归属目标数组＝旧 task key 或 scope→chain→ticket 树地址（如 S-…/C-…/T-…；必须已存在于 \`${CONTEXT_MAPPING_REL}\`；追加目标=已存在叶子）` },
      noOwner: { type: 'boolean', description: '（可选，ack）判无归属=true（无唯一链号/多链歧义/与现有任务不匹配；⛔ 硬塞；留会话 3 轮/3h 地板）' },
      reason: { type: 'string', description: '（可选，ack）无归属/归属理由（短文本，审计用）' },
      note: { type: 'string', description: '（可选，ack）备注（同时写 mapping.notes）' },
      scopeId: { type: 'string', description: '（可选，ack）整 scope 收口：清该 scope 创建时的重整提醒 + 该 scope 的陈旧提醒（同一最新相关事件不再提醒；更晚归属事件仍提醒；⛔ 不替代轮次归属判断）' },
    }),
    handler: contextAttributionTool,
  },
]

/**
 * 只注册给**总管会话面**的工具（`installManagerFace` 用 `only` 白名单显式选中）。
 * 审阅门 R1：`superagent_review`；
 * 早期版本c 链 followups 两个写入工具（`superagent_chain_followup_add|update`）——只给总管面，
 * 秘书面不装（读能力由 `superagent_chain_status` 承担，避免工具面重复膨胀）。
 * 注意：必须在 MAIN_TOOL_NAMES 之前声明（后者初始化时会引用它）。
 */
export const MANAGER_ONLY_TOOL_NAMES = Object.freeze([
  'superagent_review',
  'superagent_chain_followup_add',
  'superagent_chain_followup_update',
])

/**
 * 只注册给**秘书会话面**的工具（总管面不装；避免总管工具面膨胀/职责混杂）。
 * 早期版本：User 备注收件箱是"用户 → 秘书"的通道（总管不读用户留言；总管身份由账本决定）。
 */
export const SECRETARY_ONLY_TOOL_NAMES = Object.freeze([
  // [O7-R1 档2 · T-20261203-507] note_list/note_consume → `superagent_note({action})`（两半原都在此处）。
  'superagent_note',
  // [O7-R1 档2] notice_write/notice_clear → `superagent_notice({action})`（两半原都在此处）。
  'superagent_notice',
  // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 每环总管注册（秘书建总管 ⇒ 秘书注册；总管面不装）。
  'superagent_chain_managers_set',
  // F10 R2：会话接管 handover **仅 lead/秘书面**
  // （换会话是用户侧/lead 动作；总管面不装，避免总管自换归属）。
  'superagent_handover',
  // 早期版本 / 0.6.37 环3：统一暂停/恢复 —— 秘书=用户侧入口
  // （scope=workspace 权限只在秘书面；总管面保留既有 chain_pause/chain_start 兼容路径）。
  // [O7-R1 档2] pause + resume → `superagent_pause({action})`（两半名合并为一名，仍仅秘书面）。
  'superagent_pause',
  // 早期版本 / 0.6.37 环6：**自检控制仅秘书可调**
  // （总管/执行者面不可见、不可调；⛔ 不能关真异常告警与 L1–L3）。
  'superagent_watchdog_control',
  // 早期版本 / 0.6.40 环1：授权范围账本
  // **写入口仅秘书面**（lead/秘书干预入口：create/sync/update/release；总管面/执行者面不装）。
  // 早期版本 S 环删 `superagent_scope_hold`（hold/冻结机制彻底删除）。
  // `superagent_scope_list` 是只读派生视图 ⇒ 进 MAIN_TOOL_NAMES（秘书+总管都可读）。
  //
  // [O7-R1 2026-12-03] scope 9→1 家族化：上面这 8 个旧工具名 + `superagent_scope_abandon` 合并为
  // `superagent_scope({action})`。**权限下沉到 handler**（tools/family-params.js#scopeFamilyFaceGate：
  // 总管面只放行 action="list"，其余 action 结构化拒绝）⇒ family 工具本身进 MAIN（两面可挂），
  // ⛔ 不得把 family 名放进 SECRETARY_ONLY（否则总管连只读 list 都拿不到）。
  // 早期版本 / F9-C R1：废弃/恢复 × 3（ticket/chain/scope item）——
  // 只给秘书/lead 面（⛔ 总管面/执行者面；abandon 走 Q12 审核门；restore 反向恢复）。
  // [O7-R1 2026-12-03] ticket_abandon / scope_abandon 已并入家族（权限由 handler 面门保证）；
  // `superagent_chain_abandon` 未合并，仍在此名单。
  'superagent_chain_abandon',
  // 早期版本 R1：设置口径**只读**查询（仅主会话 lead/秘书面注册；总管面不装、
  // 无写副作用）。注册面按按用户要求= 主会话面（无 only 白名单路径）。
  'superagent_settings_list',
  // [O4-R2] 原 `superagent_archive_restore` 已并入 `superagent_archive`（见下方总管缩面 7 工具块），
  // 不再单独占 SECRETARY_ONLY 一个名额。
  //
  // **总管缩面 7 工具**——停止/暂停/启动/归档/清理归秘书面（或本就用户级），
  // 总管面不装。秘书面注册数随 O4-R2 合并变为 44 = ALL 47 − MANAGER_ONLY 3（原 45 = 48 − 3）。
  // [O7-R1 2026-12-03] ticket_stop / ticket_abandon 合并进 `superagent_ticket({action})`；
  // **权限下沉到 handler**（tools/family-params.js#ticketFamilyFaceGate：总管面只放行
  // create/list/show/retry/note，stop/abandon 结构化拒绝）⇒ 不在此名单里；`superagent_chain_abandon` 仍在此。
  'superagent_chain_start',
  'superagent_chain_stop',
  'superagent_archive',
  'superagent_session_cleanup',
  'superagent_agent_cleanup',
  // 早期版本 D2-R3（P5）：每轮上下文划分 ack/check ——
  // lead/秘书面可调（判断归 lead）；总管面/执行者面不装（避免总管自证/越权判归属）。
  CONTEXT_ATTRIBUTION_TOOL_NAME,
])

/**
 * 本模块注册的全部工具名（早期版本）。
 * 早期版本 / 0.6.40 环1 计数口径（环计划 §3.10 + lead Q3 裁定）；早期版本 / 0.6.45 环1 更新（+scope_archive）；
 * 早期版本 / 0.6.46 环2 B2 更新（+chain_append 共享面）；早期版本 R1 [S3] 更新（+settings_list 仅秘书面）；
 * 早期版本 R5 更新（+archive_restore 仅秘书面）；早期版本 R1 W1 更新（+wait_for_report 共享面）；
 * **总管缩面**更新——7 个停止/暂停/启动/归档/清理工具移入 SECRETARY_ONLY：
 * 早期版本 S 环删 scope_hold ⇒ 全量/SECRETARY_ONLY 各 −1（scope 工具 7→6）：
 * 早期环 V 增 scope_drop/scope_add（均仅秘书面）⇒ 全量 39→**41**、SECRETARY_ONLY 20→**22**：
 * 早期版本 D2-R3（P5）增 `superagent_context_attribution`（每轮上下文划分 ack/check；仅秘书面）
 *   ⇒ 全量 41→**42**、SECRETARY_ONLY 22→**23**（MAIN 16 / 总管 24 不变）：
 * F10 R2 增 `superagent_handover`（会话接管；仅秘书/lead 面）⇒ 全量 42→**43**、SECRETARY_ONLY 23→**24**：
 * 早期版本 / F9-C R1 增 `superagent_{ticket,chain,scope}_abandon`（废弃+restore 反向；仅秘书/lead 面）
 *   ⇒ 全量 43→**46**、SECRETARY_ONLY 24→**27**（MAIN 16 / 总管 19 / MANAGER_TOOL_COUNT 24 不变）：
 * 通告便签（秘书 → 用户）增 `superagent_notice_write` / `superagent_notice_clear`（均仅秘书面）
 *   ⇒ 全量 46→**48**、SECRETARY_ONLY 27→**29**（MAIN 16 / 总管 19 / MANAGER_TOOL_COUNT 24 不变）：
 * [O4-R2 · 2026-12-02 用户裁定 A] `superagent_archive_restore` 并入 `superagent_archive`（action=list|apply|restore）
 *   ⇒ 全量 48→**47**、SECRETARY_ONLY 29→**28**、秘书面注册 45→**44**（MAIN 16 / 总管 19 / MANAGER_TOOL_COUNT 24 不变）：
 *  - 全量定义 = **47**（ALL_TOOL_NAMES = TOOL_DEFS.length；含 3 个 MANAGER_ONLY + 28 个 SECRETARY_ONLY）；
 *  - 秘书面注册 = **44**（全量 47 − MANAGER_ONLY 3；registerTicketTools 无 only；SECRETARY_ONLY 只影响总管面）；
 *  - `MAIN_TOOL_NAMES` = **16**（秘书+总管共用只读/共享面：全量 − MANAGER_ONLY 3 − SECRETARY_ONLY 28）；
 *  - 总管工单/链面 `MANAGER_TICKET_TOOL_NAMES` = **19** = 16 + 3 总管专属（去 7 留 19；⛔ 不含废弃/恢复）；
 *  - 总管面常量 `MANAGER_TOOL_COUNT` = **24**（19 + 3 只读档案 + probe + ping；live 含条件注册 longrun + 自注册 superagent_report = 26，无 longrun 能力 25）。
 * 供 session-face/测试断言"总管面到底装了什么"。
 */
export const MAIN_TOOL_NAMES = TOOL_DEFS
  .map(def => def.name)
  // 审阅门只给总管面：秘书面默认注册时剔除 MANAGER_ONLY_TOOL_NAMES
  // （否则秘书自己就能 approve 自己的工单，四级流水线的审阅门形同虚设）。
  // 早期版本：总管面白名单同样剔除 SECRETARY_ONLY（备注收件箱只给秘书）。
  .filter(name => !MANAGER_ONLY_TOOL_NAMES.includes(name) && !SECRETARY_ONLY_TOOL_NAMES.includes(name))

/** 总管会话面的工单/链工具（当前口径：MAIN 16 共用 + 3 总管专属 = **19**；session-face 再拼档案/probe/ping。历史 Ring2 B2 的 22+3=25 已被总管缩面（去 7 留 19）替代）。 */
export const MANAGER_TICKET_TOOL_NAMES = Object.freeze([
  ...MAIN_TOOL_NAMES,
  ...MANAGER_ONLY_TOOL_NAMES,
])


// ---------------------------------------------------------------------------
// O7-R1 兼容薄壳（16 个旧名）：`registerTicketTools` 一并注册到宿主，旧调用零回归。
// ⚠️ 薄壳**不进** TOOL_DEFS / ALL_TOOL_NAMES / MAIN_TOOL_NAMES / MANAGER_TICKET_TOOL_NAMES
//     —— 前两个数只数家族新名（47−16+2=33），总管面常量只数白名单里的新名。
// ---------------------------------------------------------------------------
/** 16 个旧名薄壳定义（描述=领导规定模板；参数=最小可行形态，见 family-params.js#shimParametersOf）。 */
export const SHIM_TOOLS = Object.freeze(buildShimTools(LEGACY_TOOL_DEFS))
/** 薄壳数量（R1 后=16；R4 清薄壳时归零）。 */
export const SHIM_TOOL_COUNT = SHIM_TOOLS.length
export { SHIM_TOOL_NAMES }

/** 全部已定义工具名（含总管专属；测试/审计用）。 */
export const ALL_TOOL_NAMES = Object.freeze(TOOL_DEFS.map(def => def.name))

// ---------------------------------------------------------------------------
// C6（T-20261204-591）· **一环一回退点**的两个工具（`list` / `restore`；口径⑤ + B3 H-05）
// ---------------------------------------------------------------------------
//
// 为什么不进 `TOOL_DEFS`（⇒ `ALL_TOOL_NAMES / MAIN_TOOL_NAMES / SECRETARY_ONLY_TOOL_NAMES` 计数**全部不变**）：
//  - `ALL_TOOL_NAMES` 是 `TOOL_DEFS.length`，m134/m49/m70/m89/m8 等测试把「秘书面注册数 49 / 44」
//    当冻结面断言；把回退工具塞进 `TOOL_DEFS` 会让它们变红，而**改那些断言去迁就**等于把既有冻结面当儿戏；
//  - 面约束的**单一来源仍是 `SECRETARY_ONLY_TOOL_NAMES`**（`registerTicketTools` 缺省面剔除它 + 显式 `only`
//    白名单也不放行）⇒ 本批新增**独立的注册函数**（同 `registerLongrunTools` / `probe` / `ping` 先例：
//    条件注册、不进 TOOL_DEFS），只由 `session-face.js#installSessionFace`（秘书/lead 面）调用。
//
// 面表（B3 H-05 定档）：
// | 工具 | 秘书/lead 面 | 总管面 | 执行者面 |
// |---|---|---|---|
// | `superagent_revert_list` | ✅ `installSessionFace` | ✅ `installManagerFace`（只读） | ⛔ 结构性不存在 |
// | `superagent_restore` | ✅ `installSessionFace` | ✅ `installManagerFace`（`face='manager'`） | ⛔ 结构性不存在（B3 V2 未裁） |

/** 回退清单工具名（只读；秘书/lead 面 + 总管面）。 */
export const REVERT_LIST_TOOL_NAME = 'superagent_revert_list'
/** restore 工具名（写；**只**秘书/lead 面 ＋ 总管面自注册；⛔ 执行者面）。 */
export const REVERT_RESTORE_TOOL_NAME = 'superagent_restore'

/**
 * Register the M1 main-session tool set on `ctx.tools`.
 * Called by the Lead-owned `index.js` from `apply(ctx)`; this module owns nothing
 * else in the plugin. Missing `ctx.tools` is reported, never thrown.
 * @param {import('@deepseek-ai/cordis').Context} ctx Host plugin context
 * @param {{disposers?: Function[], only?: string[]}} [options] 可选：
 *   - `disposers`：传入数组时收集每个工具注册的撤销函数（session-face 用它把会话面纳入 binding，
 * 支持按 preset 反向卸载；旧调用不传即行为不变）；
 *   - `only`：工具名白名单（早期版本）。给定数组时只注册其中
 * 列出的工具（总管会话面用它装 19 个工单/链工具）；省略/null 时保持旧行为＝全量注册。
 * @returns {number} 实际注册成功的工具数（0 表示没有可用 tools 服务；旧调用方按真/假用也可）
 */
export function registerTicketTools(ctx, options = {}) {
  const disposers = Array.isArray(options?.disposers) ? options.disposers : undefined
  // 早期版本：`only` 白名单（null/undefined = 全量；空数组 = 一个都不装，便于测试/灰度）。
  const only = Array.isArray(options?.only) ? options.only.filter(name => typeof name === 'string') : undefined
  const tools = (() => {
    try {
      // 属性访问优先：agent.ctx 调用时注册进该 agent 的 scope（只作用于 fwsuperagent 会话）。
      return ctx?.tools ?? ctx?.get?.('tools')
    } catch {
      return undefined
    }
  })()
  if (tools === undefined || typeof tools.register !== 'function') {
    try {
      ctx?.logger?.warn?.('superagent: registerTicketTools() skipped — ctx.tools is unavailable')
    } catch {
      /* logger optional */
    }
    return 0
  }
  setCtxClosure(ctx)
  // 不传 `only`（秘书面）时剔除总管专属工具（superagent_review +
  // 2 个 chain followup 写入工具）；传 `only`（总管面）时按白名单原样选，白名单可显式包含它们。
  const selected = only === undefined
    ? TOOL_DEFS.filter(def => !MANAGER_ONLY_TOOL_NAMES.includes(def.name))
    : TOOL_DEFS.filter(def => only.includes(def.name))
  // 早期版本 Ring2 B2：注册面标记（供权限校验；无 only=秘书/lead 面，有 only=总管面）。
  const face = only === undefined ? 'secretary' : 'manager'
  // 显式面约束（总管面注册时传 managerRouteGate:true；缺省不启用）。
  const guard = {
    managerRouteGate: options !== null && typeof options === 'object' && options.managerRouteGate === true,
  }
  // O7-R1：兼容薄壳（16 个旧名）。**秘书面全量注册**（旧调用零回归）；
  // 总管面（only 白名单）只注册「白名单里仍然存在的旧名」——R1 后总管白名单已换成新家族名，故通常为 0。
  const shimSelected = only === undefined
    ? SHIM_TOOLS
    : SHIM_TOOLS.filter(def => only.includes(def.name))
  let registered = 0
  for (const def of selected.concat(shimSelected)) {
    try {
      const tool = {
        name: def.name,
        description: def.description,
        parameters: def.parameters,
        output: OUTPUT,
        execute: wrap(def.handler, face, guard),
      }
      const dispose = ctx.effect(() => tools.register(tool), `superagent.${def.name}`)
      if (typeof dispose === 'function' && disposers) disposers.push(dispose)
      registered += 1
    } catch (error) {
      try {
        ctx?.logger?.warn?.(`superagent: tool "${def.name}" registration failed: ${error instanceof Error ? error.message : String(error)}`)
      } catch {
        /* logger optional */
      }
    }
  }
  try {
    ctx?.logger?.info?.(`superagent: ${registered}/${selected.length + shimSelected.length} main-session tools registered (defs ${selected.length} + shim ${shimSelected.length})${only === undefined ? '' : ' (only)'}`)
  } catch {
    /* logger optional */
  }
  // 早期版本：返回注册**数量**（旧调用方按真/假判断 `> 0`；总管面需要精确计数写 trace/报告）。
  return registered
}

/** 取 `ctx.tools`（属性访问优先；不可用 ⇒ `undefined`；⛔ 抛）。 */
function toolsServiceOf(ctx) {
  try {
    return ctx?.tools ?? ctx?.get?.('tools')
  } catch {
    return undefined
  }
}

/**
 * `superagent_revert_list` 的 handler：**只读**回退清单（一环一回退点）。
 *
 * 数据源 = `revert-ring.js#listRevertRings`（环 index.json 只读 + 读时惰性收口）＋ 本批 restore 的审计行；
 * **⛔ 写 state、⛔ events、⛔ 任何文件**（惰性收口只写 `.superagent/revert/`，与 `list` 的既有语义一致）。
 *
 * 输出（每单元一行 + 限制告知）：
 * - `units[]`：`ringKey/kind/chainId/ring/ticketId/status/postKind/closeReason/canRollToRingStart/
 *   canRollToRingDone/files/revertiblePre/revertiblePost`；
 * - `restore`：最近 restore 审计行（`restore/apply` / `restore/rollback` / `restore/abort`）；
 * - `limits`：口径 §3.0 ⑥ 的限制告知（整环、N=10 环 / 30 天、>1MB 只报 sha、脚本写入只可见）。
 *
 * @param {{workspace?:string, chainId?:string, ring?:number, settle?:boolean}} args
 * @param {object} exec
 * @param {'secretary'} face
 * @param {object} guard
 * @returns {Promise<object>}
 */
async function revertListTool(args = {}, exec) {
  try {
    const workspace = workspaceOfToolExecution(exec)
    if (typeof workspace !== 'string' || workspace === '') return { ok: false, code: 'workspace-required', message: '无法解析工作区' }
    const chainFilter = typeof args?.chainId === 'string' ? args.chainId.trim() : ''
    const ringFilter = Number.isInteger(args?.ring) ? args.ring : null
    const listed = await listRevertRings({
      workspace,
      ticketOf: (ticketId) => undefined,
      settle: args?.settle !== false,
    })
    const units = (Array.isArray(listed.units) ? listed.units : [])
      .filter((unit) => chainFilter === '' || String(unit.chainId ?? '') === chainFilter)
      .filter((unit) => ringFilter === null || unit.ring === ringFilter)
      .map((unit) => ({
        ringKey: unit.ringKey,
        kind: unit.kind,
        chainId: unit.chainId,
        ring: unit.ring,
        ticketId: unit.ticketId,
        status: unit.status,
        postKind: unit.postKind,
        closeReason: unit.closeReason,
        closePending: unit.closePending === true,
        canRollToRingStart: unit.revertiblePre > 0,
        canRollToRingDone: unit.canRollToRingDone === true,
        revertiblePre: unit.revertiblePre,
        revertiblePost: unit.revertiblePost,
        fileCount: Array.isArray(unit.files) ? unit.files.length : 0,
        files: Array.isArray(unit.files) ? unit.files : [],
        skippedTooLarge: unit.skippedTooLarge,
        captureFailed: unit.captureFailed,
        startedAt: unit.startedAt,
        closedAt: unit.closedAt,
      }))
    return {
      ok: listed.ok === true,
      workspace,
      units,
      settled: Array.isArray(listed.settled) ? listed.settled.length : 0,
      recentRestore: recentRestoreJournalRows(workspace, 5),
      face: 'secretary',
      readOnly: true,
      limits: REVERT_LIMITS_NOTICE,
    }
  } catch (error) {
    return { ok: false, code: 'revert-list-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/** 口径 §3.0 ⑥ / H-06：限制**必须**告知用户（restore 成功/失败都随结果返回）。 */
export const REVERT_LIMITS_NOTICE = Object.freeze({
  granularity: '只支持整环回退（不做单文件回退）',
  window: '可退窗口 = 最近 10 环 / 30 天（按里程碑清理，非定时器；见 C7 保留面）',
  largeFiles: '单文件 >1MB 只记 sha、不还原（list 标 skippedTooLarge；restore 计入部分跳过）',
  scripts: 'bash/pwsh 脚本写入只可见、不承诺还原（入口只在 write/edit 守卫）',
  ledger: '账本不回：restore 只回文件，不碰 state / cursor / 票状态（重跑用 ticket_retry）',
})

/**
 * `superagent_restore` 的 handler：**事务性**回退一环（口径⑤：只经秘书/lead 面工具；总管面自注册）。
 *
 * 面门（**结构性双保险之二**）：`face !== 'secretary'` 且 `face !== 'manager'` ⇒ `superagent/face-forbidden`。
 * 执行者面**不注册**本工具（结构性不存在）；本门只兜「handler 被别处装配到执行者面」的路。
 *
 * @param {{ringKey?:string, phase?:'pre'|'post', force?:boolean}} args
 * @param {object} exec
 * @param {'secretary'|'manager'} face 注册面（由 `registerTicketTools` 的 `only` 判定）
 * @param {object} guard
 * @returns {Promise<object>}
 */
async function restoreTool(args = {}, exec, face) {
  if (face !== 'secretary' && face !== 'manager') {
    return {
      ok: false,
      code: 'superagent/face-forbidden',
      message: `\`${REVERT_RESTORE_TOOL_NAME}\` 仅秘书/lead（及总管）面可用：执行者面结构性不存在（实际面 ${JSON.stringify(String(face))}）`,
      face: String(face ?? ''),
      ledgerUnchanged: true,
    }
  }
  try {
    const workspace = workspaceOfToolExecution(exec)
    if (typeof workspace !== 'string' || workspace === '') {
      return { ok: false, code: 'workspace-required', message: '无法解析工作区', exitCode: 1 }
    }
    const ringKey = typeof args?.ringKey === 'string' ? args.ringKey.trim() : ''
    if (ringKey === '') {
      return { ok: false, code: 'bad-input', message: 'ringKey 必填（先在 superagent_revert_list 里选一行的 ringKey）', exitCode: 1 }
    }
    const traceFn = ctxTraceOf()
    const result = await restoreRevertUnit({
      workspace,
      ringKey,
      phase: typeof args?.phase === 'string' && args.phase.trim() !== '' ? args.phase.trim() : 'pre',
      force: args?.force === true,
      face,
      trace: (line) => {
        try { traceFn?.(`restore ${exec?.agent?.id ?? ''}: ${line}`) } catch { /* 诊断永不抛 */ }
      },
    })
    return { ...result, limits: REVERT_LIMITS_NOTICE }
  } catch (error) {
    return { ok: false, code: 'restore-failed', message: error instanceof Error ? error.message : String(error), exitCode: 1, limits: REVERT_LIMITS_NOTICE }
  }
}

/** 工具层工作区解析（**C8 实测修正**）：直接把 `{ctx, agent}` 交给唯一实现 `resolveWorkspaceRoot`
 *  （`storage.js#resolveWorkspace` 是**两参**老契约 `(ctx, execution)`，传对象会被当成 ctx ⇒ 掉进 cwd 候选 ⇒
 *  解析成插件自身工作区；本批只改这两个工具自己的解析点，不动 storage 公共契约）。 */
function workspaceOfToolExecution(exec) {
  const execution = exec !== null && typeof exec === 'object' ? exec : {}
  const execCtx = execution.ctx ?? undefined
  const agentCtx = execution.agent !== null && typeof execution.agent === 'object' ? (execution.agent.ctx ?? undefined) : undefined
  const ctx = execCtx !== undefined && execCtx !== null ? execCtx : (agentCtx !== undefined && agentCtx !== null ? agentCtx : toolsCtxOf(exec))
  return resolveWorkspaceRoot({ ctx, agent: execution.agent, fallbackCwd: true })
}

/** handler 用的 ctx（`registerTicketTools` / `registerRevertTools` 注册时 `setCtxClosure` 已写好；这里只读）。 */
function toolsCtxOf() {
  try {
    return getCtxClosure()
  } catch {
    return undefined
  }
}

/** trace 通道（`exec` 不带 trace；用 ctx 上的 logger 兜底，拿不到 ⇒ `undefined`）。 */
function ctxTraceOf() {
  try {
    const logger = getCtxClosure()?.logger
    if (logger !== null && typeof logger === 'object' && typeof logger.info === 'function') return (line) => logger.info(line)
  } catch { /* 忽略 */ }
  return undefined
}

/**
 * 注册一环一回退点的两个工具（`superagent_revert_list` / `superagent_restore`）。
 *
 * **只**由会话面调用（B3 H-05）：
 * - `installSessionFace`（秘书/lead 面）⇒ 两个都装；
 * - `installManagerFace`（总管面）⇒ 两个都装，但 `restore` 以 `face='manager'` 注入（handler 面门同样放行）；
 * - **执行者面 ⛔ 不调用**（`decorate.js` 的 worker 白名单不含这两个名字 ⇒ 结构性不存在）。
 *
 * ⚠ 本函数**不改** `registerTicketTools` 的注册数（`TOOL_DEFS` 不动）⇒ 既有「秘书面 49 / 44」冻结面不变。
 *
 * @param {object} ctx 会话/总管面 ctx
 * @param {{disposers?:Function[], trace?:(line:string)=>void, only?:('list'|'restore')[]}} [options]
 * @returns {{registered:string[], dispose:Function|undefined}}
 */
export function registerRevertTools(ctx, options = {}) {
  const disposers = Array.isArray(options?.disposers) ? options.disposers : undefined
  const traceFn = typeof options?.trace === 'function' ? options.trace : null
  const wanted = Array.isArray(options?.only) ? options.only : ['list', 'restore']
  const tools = toolsServiceOf(ctx)
  const registered = []
  if (tools === undefined || typeof tools.register !== 'function') {
    try { ctx?.logger?.warn?.('superagent: registerRevertTools() skipped — ctx.tools is unavailable') } catch { /* logger optional */ }
    return { registered, dispose: undefined }
  }
  setCtxClosure(ctx)
  const disposersLocal = []
  const register = (definition, effectName) => {
    try {
      const dispose = typeof ctx?.effect === 'function'
        ? ctx.effect(() => tools.register(definition), effectName)
        : tools.register(definition)
      if (typeof dispose === 'function') {
        disposersLocal.push(dispose)
        if (disposers !== undefined) disposers.push(dispose)
      }
      registered.push(definition.name)
    } catch (error) {
      try { ctx?.logger?.warn?.(`superagent: tool "${definition.name}" registration failed: ${error instanceof Error ? error.message : String(error)}`) } catch { /* logger optional */ }
    }
  }
  // 注册面：`only` 给了总管面工具名（`registerTicketTools` 的 only 白名单）⇒ 走总管面。
  const face = Array.isArray(options?.only) && options.only.length > 0 ? 'manager' : 'secretary'
  if (wanted.includes('list')) {
    register({
      name: REVERT_LIST_TOOL_NAME,
      description:
        '**一环一回退点 · 只读清单**（秘书/lead 面 + 总管面）：列出工作区 `.superagent/revert/` 里的回退单元（每环一行），'
        + '含 `ringKey`（restore 的入参）/ 改动文件 / 能否退到「本环开工前」(canRollToRingStart) 与「本环做完」(canRollToRingDone，只有 approve 环有)。'
        + '⛔ 不写任何东西（只读 + 读时惰性收口）。限制：只支持整环回退；>1MB 文件只报 sha 不还原；脚本（bash/pwsh）写入只可见。',
      parameters: objectSchema({
        chainId: { type: 'string', description: '（可选）只看某条链的回退单元' },
        ring: { type: 'integer', minimum: 1, description: '（可选）只看某环号（链内 1 起）' },
        settle: { type: 'boolean', description: '（可选）false=纯只读、不做崩溃后的惰性收口（缺省 true）' },
      }),
      output: OUTPUT,
      execute: (args, exec) => wrap(revertListTool, 'secretary', {}) (args, exec),
    }, `superagent.${REVERT_LIST_TOOL_NAME}`)
  }
  if (wanted.includes('restore')) {
    register({
      name: REVERT_RESTORE_TOOL_NAME,
      description:
        '**一环一回退点 · 事务性回退**（秘书/lead 面；总管面亦可）：把一个回退单元按 `pre`（本环开工前）或 `post`（本环做完，仅 approve 环）'
        + '逐字节还原，**全程持写锁**。先全量预检（blob 存在+sha 匹配+路径不出界+现盘须等于记录的 post，否则中止并列冲突，`force:true` 才覆盖）'
        + '⇒ 覆盖前留 `restore-undo` 点 ⇒ 逐文件「唯一临时名 → rename → 回读核 sha」⇒ 任何失败都用 undo 点**反做**（现盘不变）。'
        + '返回 `exitCode`：0 全成功 / 2 部分跳过（>1MB、捕获失败）/ 1 失败（已反做或需人工）。'
        + '⛔ 只回文件：不动 state / cursor / 票状态（要重跑用 superagent_ticket retry）。⛔ 执行者面没有这个工具。',
      parameters: objectSchema({
        ringKey: { type: 'string', description: '回退单元键（来自 superagent_revert_list），如 chain.C-…​.ring.2 / ticket.T-…' },
        phase: { type: 'string', enum: ['pre', 'post'], description: 'pre=退到本环开工前（缺省）｜post=退到本环做完（仅 approve 收口环）' },
        force: { type: 'boolean', description: '（可选）true=即使现盘与记录 post 不符也覆盖（默认 false：中止并列冲突清单）' },
      }, ['ringKey']),
      output: OUTPUT,
      execute: (args, exec) => restoreTool(args, exec, face),
    }, `superagent.${REVERT_RESTORE_TOOL_NAME}`)
  }
  if (traceFn !== null) {
    try { traceFn(`revert tools registered face=${face} names=${registered.join(',') || '-'}`) } catch { /* 诊断永不抛 */ }
  }
  return {
    registered,
    face,
    dispose: disposeAllOnce(disposersLocal),
  }
}

/** LIFO、幂等的撤销器（与 `session-face.js#makeFaceDisposer` 同语义的极小实现；⛔ 抛）。 */
function disposeAllOnce(list) {
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const fn of [...list].reverse()) {
      try { if (typeof fn === 'function') fn() } catch { /* 撤销永不抛 */ }
    }
  }
}
