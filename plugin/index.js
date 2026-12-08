/**
 * Superagent — host entry（M6：插件功能只作用于 fwsuperagent 会话；其它会话保持 DSH 原生）。
 *
 * 早期 用户要求（本版本变更）：
 * - 插件功能限制在 agentPreset = `fwsuperagent` 的会话：调度员提示词、superagent_* 工具、
 * 前台等待 guard、档案注入都改为在 decoration 里按 **agent.ctx** 注册（scoped），不再在
 *   host root ctx 上全局注册。
 * - 其它会话（standard/ptc/minimal/cordis）恢复原生：无插件提示词/工具/guard/档案注入。
 * - 压缩兜底：压缩三件（compaction-basic / command-compact / tool-result-pruner）由每个 preset 自带
 *   （standard 与 fwsuperagent 均有；见 plugin/cordis.patch.yml 注释）。
 *
 * 早期版本b（早期）：**部署默认预设 = fwsuperagent**。
 * 按用户要求。
 * → 插件 bundle patch 显式加 `agent-preset-registry` 的 id-targeted override（`config.default:
 *   fwsuperagent`；回滚＝删该行 + 重启；见 plugin/cordis.patch.yml 文末 §3）。上面 早期 第 3 条
 * 旧默认值条款与本新令**直接冲突**，
 * 已按新令覆盖（旧条款作废，留痕见 早期版本b R5 环报告）；`selectedDefault`（用户在设置 UI 选过的默认）仍优先。
 *
 * 早期版本b（早期）：**链运行固定流程硬化 + 链驱动注入器**。
 * 按用户要求

 * 补充：按用户要求
 *
 * 固定五步（代码级不可跳步，`createFlowCore` 实现）：
 *   ① 执行者完成并自行测试（`result.tests` cmd+exit 门禁，gate/tests）
 *   ② 总管审阅（`superagent_review` approve|reject → `reviewDecided` hook）
 *   ③ 更新链状态（`advanceChain`；只有 approve 后才允许）
 *   ④ 压缩记忆（重建"最近 3 任务"窗口 → 注入 T1 压缩指令；`host/chain-memory.js` + `chain-driver.js`）
 *   ⑤ 继续下一任务（`startWorker(next)` 最后执行；任务卡带上一环交接）
 * 每个节点都有代码级注入证据（`chain/injection` 事件 + trace），"不注入也能跑"= 验收失败。
 *
 * Constraints carried from M0/M1: zero `@deepseek-ai/*` imports (host modules load from the
 * workspace realpath, where upstream packages do not resolve); everything goes through `ctx.*`
 * services and `node:*`.
 *
 * Dev diagnostics: `apply()` appends a line-based trace to `.superagent/tmp/plugin-apply.log` so a stale
 * module graph / throw is easy to spot.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { stat as statOf } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath } from 'node:path'

// 宿主服务只读探测（`ctx.get` 缺失/抛错 ⇒ `undefined`；⛔ 不让服务探测打断审核门）。
// 单一实现=adapter.serviceOf：需要按名取宿主服务的装配点一律经它，⛔ 不各自内联一套。
import { serviceOf as adapterServiceOf } from './adapter.js'
import { installDecoration } from './host/decorate.js'
import { notify, notifyTicket } from './host/notifier.js'
import { createBoundaryCompressor } from './host/compression.js'
import { createMemoryService } from './host/memory.js'
import { createWorkerTools } from './host/tools-worker.js'
// F11/R3：执行者报告的「已核实清单」归一（落
// `ticket.result.verifiedReadings`；**只增字段**——未提供 ⇒ 不写，旧报告/旧 result 逐字不变）；
// 链终态里程碑压缩时由 compress-tool 按链汇集进压缩锚点记录（⛔ 本文件不读写压缩记录）。
import { normalizeReportVerifiedReadings } from './host/verified-readings.js'
// R2（T-20261205-654）：终态判定单一来源（链/票状态读归一，旧 stopped ⇒ paused）。
import { fromChainStatus, fromTicketStatus, isTerminalStatus } from './host/status-normalize.js'
import * as workers from './host/workers.js'
// 早期版本 / 0.6.35 Ring1 A①：执行者会话 id ⇄ 票号身份（派生 id/基名候选单一口径）。
import { ledgerHasWorkerSession, sessionMatchesTicketId, ticketIdCandidatesOfSession } from './host/ticket-identity.js'
// 早期版本 A④：report 不可用时的「最终消息结构化文本报告」解析（提示词见 decorate.js / workers.js）。
import { mergeWorkerTextReport, parseWorkerTextReport } from './host/worker-text-report.js'
import * as tickets from './host/tickets.js'
import * as chains from './host/chain.js'
// 早期环2：统一六态状态口径（needs_you reason / 判定 / 显示）。
import * as statusNorm from './host/status-normalize.js'
// 早期版本 R7-B2 / M-03：日期 helper 单源（原本地 localDateOfDate 副本删除，会话清理 cutoffDate 走 time.js）。
import { localDateOf } from './host/time.js'
// 早期环3：统一暂停/恢复核心（scope=chain|ticket|workspace；
// pause-core 纯逻辑，工具面经 createPauseResumeHooks 在 withState 事务内落地；在本文件的边界冻结）。
import * as pauseCore from './host/pause-core.js'
// 早期环4：暂停审核 AI 门纯逻辑（pending-audit 状态机/
// 审核记录/派发冻结判据/裁决解析）。host 层只做事务、独立审核会话创建与超时扫描，不把 IO 塞进纯函数。
import * as pauseAudit from './host/pause-audit.js'
// 早期环 T：**收口审核门**纯逻辑
// （收口=归档前必须过「继承 lead 上下文的独立审核 AI」；结论一致才放行；超时/不可用上报用户）。
import * as scopeAudit from './host/scope-audit.js'
// 早期环 T [Q18]：报告/审阅的 `contextRead` 覆盖校验（纯逻辑单源；工具层/报告门/host 共用）。
import * as contextRefsModule from './host/context-refs.js'
// 早期版本 D2-R2（P3）：上下文档案导出器 + 映射表 + 入 scope 归属 + 里程碑清理（host 模块；⛔ 不新增工具/事件 kind/settings 键）。
import * as contextExportModule from './host/context-export.js'
// 早期版本 F6 环2：建链 ctx 注入投递编排（单一实现=host/context-inject.js）。
import * as contextInjectModule from './host/context-inject.js'
// 早期版本 D2-R3（P5）：上下文持续追加 + 每轮（会话轮次）强制划分
// （检测/唤醒/记账/未 ack 重复提醒 + 陈旧提醒 + scope 创建重整；⛔ 不改链派发门禁/⛔ 新 timer）。
import { CONTEXT_ATTRIBUTION_TOOL_NAME, createContextAttributionDriver } from './host/context-attribution.js'
// 早期版本 F5 Ring2：scope 生命周期自动生成初稿/增量 A 档 ctx + item.contextRefs
// 自动指针 + 幂等早退修复通道（生成器内核=环1 `host/context-autogen.js`；⛔ 本环不做 ack 后刷新（环3））。
import { ensureScopeContextTasks, refreshContextAfterAck, repairMissingScopeContexts, retryPendingAckRefreshes } from './host/context-autogen.js'
import { appendEvent, isSchemaVersionGateError, readState, readStateRaw, resolveWorkspace, withState } from './host/storage.js'
import { agentPresetOf, installManagerFace, installSessionFace, isSuperagentAgent } from './host/session-face.js'
import { installBoard, readPlatformSubagentCapacity } from './host/board.js'
import { evaluateCompletion, hashFile } from './host/gates.js'
// 环 10：票类型分级（类A/类B/类C）与轻量通道判定（纯逻辑单一来源；
// 判定/门禁参数/审阅豁免/误标保护都在 host/ticket-class.js，本文件只做接线与审计事件）。
import {
  DELIVERY_CLASS,
  DELIVERY_CLASS_REASONS,
  deliveryClassOf,
  gateOptionsForTicket,
  verifyOnlyWriteCheck,
} from './host/ticket-class.js'
// 早期版本 R6：日报功能整体下线（按用户要求）
// ⇒ 删除 `host/report.js` 的日报写入接线（历史 `.superagent/reports/*.md` 只移不删、默认原位保留）。
import { setHookTrace, setToolHooks } from './host/tools-main.js'
// 注入来源标记（三类，单一来源）：档案注入/续跑唤醒等直投消息按块标记。
import { ensureInjectionMark } from './host/injection-source.js'
// 早期版本 R1 F15：`agent/pre-step` **消息来源中转标注**（宿主通知/
// 子agent反馈在消息开头插标记；真实用户输入不动、识别不可靠不改）——独立 handler 工厂，不碰 notes/
// promptLayers 既有语义；两面注册点在 session-face.js。
import { createSourceMarkerPreStepHandler } from './host/message-source-marker.js'
// 早期版本 / 0.6.40 环1：授权范围账本（scope）核心（状态全派生/依赖/资源/门）。
// 早期版本 S 环：**删除 scope 自动放行驱动**——scope 只入账，建票唯一入口=lead 手动
// `superagent_scope_release`（同一派发链）；本文件不再接线任何 scope 周期驱动（收口门周期驱动保留）。
import * as scopes from './host/scopes.js'
// 早期环 T：无活动 scope 创建确认门的活动判定单源（S 环 scope 活动门）。
// R4 失败策略（T8）：lead 活动读数/插件自身注入识别（单一来源＝`idle-activation.js`）。
import {
  PLUGIN_INJECT_ACTIVITY_SLACK_MS,
  isPluginInjectedSessionEvent,
  leadActivityMsOf,
  scopeActivityOf,
} from './host/idle-activation.js'
// 早期版本 / 0.6.40 环2：**代码级收口门**（scope 静默 ⇒ 未勾销清单
// ⇒ state.scopes[].closure + 事件 scope/closure-check + lead 一行注入；同签名幂等）。核心在 host/scope-closure.js。
import * as scopeClosure from './host/scope-closure.js'
// 早期版本 [C]：压缩可观测口径（cleanup 记录 observability/confirmed/reason）。
import { compressionObservabilityRecord } from './host/compression-observability.js'
// 早期版本：总管职位＝Agent Team teammate（ctx.agentTeams 封装）；
// 秘书→总管排链工单投递（§3.0 两级派单）与链结束 T1 清理（§3.6）都走这个零依赖 fail-soft 模块。
import * as teams from './host/teams.js'
// 早期版本b：链驱动注入器（六个注入点）+ 审阅打回任务卡模板。
import { createChainDriver } from './host/chain-driver.js'
import { buildRejectInstruction, buildInstallRequestMessage } from './host/chain-prompts.js'
// 早期版本 / F9-E E3：followups 账本已归档删除 ⇒ index 不再 import
// `chain-followups.js`/`followups-maintenance.js`（旧写入/迁移/归档入口已全部清退）。
// 早期版本：项目参考文档链接模块 + cost（只总 token；取不到如实标不可得）。
import { collectReferenceDocs } from './host/reference-docs.js'
import { mergeCostSnapshot, summarizeCost } from './host/cost.js'
// 早期版本 / 0.6.30：代码级里程碑「参考文档整理」（docs tidy，纯逻辑+IO 分离）。
import { applyDocsTidy, normalizeDocsTidySettings, planDocsTidy, readDocsEntries } from './host/docs-tidy.js'
// 早期版本 / 0.6.30：面板「总 token」真实会话用量（官方 host 入口优先 → projcache 后备）。
import { candidateFilesOf, createSessionUsageReader, probeHostSessionUsage, resolveDshHome, SESSION_USAGE_REASON, sessionsDirOf, workspaceOfRecord } from './host/session-usage.js'
// 早期版本：per-workspace 项目公告/提示词注入（公告读取/registry/trace）。
import {
  readAnnouncementSettingsSync,
  readWorkspaceAnnouncement,
  recordAnnouncement,
  announcementMetaOf,
  shouldInjectIntoWorker,
} from './host/announcement.js'
// 早期版本：User 备注收件箱（面板写 → 秘书下次激活读取并清空）。
import { readNotes, consumeNotes, formatNotesBlock, createNotesPreStepHandler, noteTargetVisibleTo } from './host/notes.js'
// 早期版本 / 0.6.35 Ring3 C1：提示词三层 env+habits ——
// 落盘 `.superagent/prompts/{env,habits}.md`（默认种子/6KB 硬上限/归档只移不删）、秘书面+总管面注入
// （标注来源/更新时间/size）、DSH 版本变化 ⇒「需复核 env」、里程碑一行整理提示（幂等去重）。
import {
  PROMPT_LAYERS_MILESTONE_DEDUPE_KEY,
  PROMPT_LAYERS_MILESTONE_KIND,
  PROMPT_LAYERS_MILESTONE_WINDOW_MS,
  PROMPT_LAYERS_STATE_KEY,
  buildMilestoneWindowText,
  createPromptLayersPreStepHandler,
  formatLayerInjection,
  layerStatusForBoard,
  milestoneSourceOf,
  planLayerMilestone,
  planMilestoneContentWindow,
  readLayersSnapshot,
  sha256Of as layerBlockHash,
} from './host/prompt-layers.js'
// 早期版本 / 0.6.47 Ring1 V1：DSH 版本探测 **probe 同源优先**——
// 与 superagent_probe 共用 host/runtime-version.js 探测链（pluginPackages → app.asar → env）；
// `~/.dsh/**/runtime.json` 的 desktopVersion 可能滞后（rc.5 宿主实测仍写 rc.3）⇒ 仅在读侧作 fallback。
import { resolveRuntimeVersionOfContext, setDetectedRuntimeVersion } from './host/runtime-version.js'
// 早期版本 / 0.6.35 Ring3 C2：秘书激活一行 tidy 提示 **早期版本 R3 起已下线**（T1 终版口径：整理只里程碑触发）；
// `panel.tidy` 旧显示侧机制保留（board action/视图，人工/兼容用），本文件不再引用其激活提示纯函数。
// 早期版本 / 0.6.35 Ring3 P1(4)：摘要乱码（U+FFFD U+FFFD 2）排查配套 U+FFFD 检测/告警（只统计+审计，不改文本）。
import { describeEncodingIssue } from './host/text-encoding.js'
// 早期版本：工单/链完成后激活秘书出完成报告。
import { GAP_REPORT_PRIORITIES, evidencePathsOfTicket, normalizeReportSuggestions, normalizeSecretaryReportConfig, reportTerminalTicket } from './host/secretary-report.js'
// 早期版本 / F9-E E1：证据路径归一迁入 `secretary-report.js`（补漏上报同一来源）；
// index 保留同名再导出，旧 import（测试/工具）逐字兼容（E3 未删除该导出）。
export { evidencePathsOfTicket }
// 早期版本：不用的子智能体归档/退役（里程碑自动 + 手动工具）。
import { AGENT_CLEANUP_LIMITS_NOTE, cleanupAgents, compactRegistryAuditForEvent, detectArchivedManagerRefs, readArchivedWorkerSeeds } from './host/agents-cleanup.js'
// 早期版本：journal 写前意图+对账 / 重启恢复 / 配置生效。
import { applyRestartRecovery } from './host/restart-recovery.js'
import { beginIntent, finishIntent, reconcileJournal } from './host/journal.js'
import { resolveRuntimeConfig, readWorkspaceSettings } from './host/runtime-config.js'
// 早期版本 B10 [E2/E6｜A2 接线补差单 §1.1]：并发闸门纯函数**单一来源** = host/concurrency.js
// （每会话 maxConcurrentPerLead 计数/判定 + 平台物理容量闸；⛔ 不在 index.js 内联第二份计数/判定）。
import { countRunningWorkersByParent, evaluateDispatchGate, parentSessionIdOfTicket } from './host/concurrency.js'
// 早期版本：工作区存档体系（`<archiveDir>/` 每条链/顶层工单一个文件；A1 默认 `.superagent/artifacts/archive-docs/`）。
import { archiveSettingsOf, buildChainArchive, buildTicketArchive, copyArchiveAssets, productsOf, readArchiveSettings, shouldArchiveTicketFile, writeArchive } from './host/archive-store.js'
// 早期版本：总管持久注册表（state.managers）——派单/归属命中时写入，apply 时迁移。
import * as managers from './host/managers.js'
// 早期版本 / 0.6.31 Ring1：总管轮换纯逻辑。
import * as managerRotation from './host/manager-rotation.js'
// L2（归档口径修正）：自动收尾/轮换归档软归档叶子模块
// （stopActivity:false 优先；会话仍有活动 ⇒ fail-soft 不隐藏不 kill + 有界延后重试）。
import { createSoftArchiver } from './host/archive-soft.js'
// 早期版本 A3/7 E1：总管命名/占用检测/恢复 nextActions **单一来源**
// （`plugin/host/manager-naming.js`，A 文件；B2 只 import 复用，⛔ 不重复实现建议名/占用/状态分流逻辑）。
import { buildManagerMissingActions } from './host/manager-naming.js'
// 早期版本 R2 / M2：一链一总管上下文阈值兜底（纯逻辑 + 只读 projcache 解析）。
// 早期版本 R4：注入面改用 managerContextAdvisoryViewOf（action=none ⇒ undefined 不注入；旧锚点见测试同步）。
import { managerContextUsageOf, managerContextAdvisoryViewOf } from './host/manager-context-guard.js'
// 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 每环独立总管（工厂；可注入 IO 单测）。
import { createPerTicketRotation, evaluateRingAdvance, RING_NOT_ADVANCED_REASON, PER_TICKET_QUEUE_REASONS, ringManagerDispatchGateOf } from './host/per-ticket.js'
// F10 R2：会话接管 handover（host 工厂：规划/迁移/审计/幂等；
// 宿主接线=setToolHooks.handover，工具面=秘书/lead）。
import { createHandover, readHandoverEventTail } from './host/handover.js'
// 交接修复 A1：会话启动注入一行「交接卡：…」
// （host 纯函数/IO 模块：只 stat + 有界行数，fail-soft；⛔ 新注入点/⛔ 读全文）。
import { handoverCardLineOf } from './host/handover-card.js'
// R2（handover-silent）：handover 迁移成功后向**旧 lead 会话**投递一行
// 静默指令（复用既有 inbox→pre-step 通道：running→steer / idle→inject；⛔ followup/冷唤醒/新注入点）。
import { createHandoverSilentDeliverer } from './host/handover-silent.js'
// 早期版本 / 0.6.34 Ring1 A①：cold notice 可重试注入
// （300/1200/3000ms ≤3 次、命中即停；重试耗尽 ⇒ 降级落账/通知/trace，不再单次静默丢）。
import { createRetryInjector, defaultScheduleRetry } from './host/notify-retry.js'
// 早期版本 Ring1：settings 读取（managerRotation 等 workspace 级设置；board.js 已有 schema 校验，不重复实现）。
import { loadSettings as loadWorkspaceSettings, saveSettings as saveWorkspaceSettings } from './host/board.js'
// 早期版本 R1：设置口径只读查询执行体（schema 单一来源=board.js#SETTINGS_RULES；
// 工具 `superagent_settings_list` 经 setToolHooks.settingsList 转发；⛔ 只读，不写 settings/账本/事件）。
// 早期版本 R2 [H4]：面板只读「设置」区投影 `buildSettingsReadonly`（同一 schema 派生；仅 board 快照使用）。
import { buildSettingsReadonly, resolveSettingsList } from './host/settings-catalog.js'
// 早期版本 / 0.6.31 Ring2 ⑬：watchdog 多工作区巡检（枚举/三落点/自检/设置）。
import {
  createKnownWorkspaceLister,
  createWatchdogRunner,
} from './host/watchdog-runner.js'
// 早期版本 / 0.6.37 环6：秘书面自检控制执行体
// （`superagent_watchdog_control`：status/set/hold/resume/holds；set=saveSettings+reschedule 即时生效；
//  hold 写 per-workspace `state.watchdog.holds` 供周期自检/巡检叠加静默；⛔ 不能关真异常告警/L1–L3）。
import {
  WATCHDOG_CONTROL_EVENTS,
  bindWorkspacePauseHoldInPlace,
  clearWorkspacePauseHoldsInPlace,
  createWatchdogControl,
} from './host/watchdog-control.js'
// 早期版本 / 0.6.36 Ring1：真实 root/lead 解析器（P0）——
// state.leadSession 主源 + 回退链 + root 校验 + 账本总管/执行者排除；⛔ 不再取 chain.originSessionId。
import { createLeadSessionResolver, LEAD_SESSION_MISSING_CODE, SCOPE_LEAD_MISSING_CODE, managerOrWorkerSessionIdsOf, readSessionSnapshot, rootSessionVerdictOf } from './host/lead-session.js'
// 早期版本 / 0.6.54 Ring1：**注入寻址单一来源**（同工作区多 root 串会话修复）——
// PROG / compression-delegated / milestone-hint 三类注入共用；票 origin（过账本过滤）→ chain.ownerSessionId →
// 排链工单 origin / 链 origin(≠manager) → **仅唯一 root** 回退 state.leadSession；多 root 无归属 = 可见失败
// `unattributed-multi-root`（零投递，⛔ 不静默串、⛔ 不记 delivered 假成功）。
import { injectionAddressCandidatesOf, injectionAddressEligibleOf, resolveInjectionAddressOf } from './host/injection-address.js'
// 早期版本 R8：**lead 定向通知目标解析单一来源**
// （安装门 / 失败上报秘书层 / scope 收口门 / 升级秘书通知 / 无归属 workspace 级通知共用）——
// 归属对象（链 owner → 环票 origin → 排链工单 origin → 链 origin；scope.createdBy）精确匹配；
// 不可解析/已归档 ⇒ 回退**记录的** state.leadSession（其次校验型 lead resolver）+ 事件留痕。
import { resolveNotificationTargetOf, NOTIFICATION_TARGET_SOURCES, createNotificationFunnel, traceOriginSession, notificationTraceAuditOf, notificationTraceEventFieldsOf, pickNotificationTraceFields } from './host/notification-address.js'
// 早期版本 R3：产物生命周期清理（两阶段：归档 → 满 N 天永久删除；
// dryRun 清单 + manifest + 审计；保护=当前批/活动行/_tmp/dist/_tmp/m0/_tmp/dsh-*/测试引用证据；
// 触发只里程碑（链终态/批次收口/安装门结算），⛔ 无定时器/无会话激活触发）。
import {
  ARTIFACT_RETENTION_DEFAULT_DAYS,
  ARTIFACT_RETENTION_SETTING_KEY,
  resolveArtifactRetentionDays,
  runArtifactRetention,
} from './host/artifact-retention.js'
// 早期环 V：excluded scope 项 30 天保留期后真删执行体
// （复用里程碑 30 天清理管道 → panel-organize step `scope-item-purge`；⛔ 不新建 timer/settings 键）。
import { runScopeItemPurge } from './host/scope-purge.js'
// 早期版本 R3：面板统一整理（唯一自动触发=里程碑；每次全量固定管道 7 步；
// 逐项重判三分类 + P70 型自动收口 + Q1 最小保护；面板一行「最近整理」）。
// attempt2 [审阅阻断项修复]：scope 重判/归档门禁改用生产派生 closureReady（deriveScopeView；状态全派生不双写）。
import {
  applyScopeArchiveToState,
  createFileProbe,
  readScopeSourcesOf,
  runPanelOrganize,
} from './host/panel-organize.js'
// 早期版本 R3：账本/events 归档沿用既有 `superagent_archive` 执行体（⛔ 不重写语义）。
// 早期环 W：里程碑 ① ledger 归档/⑥ events 归档**被真删取代**（只移不删=60 天口径 ⇒ 偏差）——
// 里程碑管道改接 `runLedgerPurge`/`runEventsPurge`（满 `artifactRetentionDays` 直接真删 + manifest + `retention/purge` 事件）；
// ⛔ 不再有按批次切点 batchCutoff（随 ledger 归档步骤退役）；手动 `superagent_archive` 工具仍保留归档/恢复能力。
import { runEventsPurge, runLedgerPurge } from './host/ledger-archive.js'
// 早期版本 / 0.6.31 Ring2 ⑯/⑰：DSH subagentCatalog 只读读取器（递归）/running 判定。
import { CATALOG_STATS_MAX_NODES, createSubagentCatalogReader, flattenCatalogTree, readProjcacheRecord } from './host/subagent-catalog.js'
import { createSessionBadgesReader, projcacheMtimeOf, runningLongRunsOf } from './host/session-badges.js'// 早期版本 C8：spawn 检测白名单/跨区过滤（spawnDetectionSessionsPlan + pluginManagedSessionIdsOf）。
import { detectSpawnedSubagents, pluginManagedSessionIdsOf, spawnDetectionSessionsPlan } from './host/subagent-detection.js'
// 早期版本 / 0.6.31 Ring2 ⑭：20 分钟分层上报（纯规则 + 注入 IO；workspace 级 state.escalations）。
import { createEscalationEngine, summarizeEscalations } from './host/escalation.js'
// 早期版本 / 0.6.31 Ring2 ⑱升级：代码级【进度】行（幂等；复用 chainDriver.injectOnce）。
// 早期版本 R1 [E9B]：进度行执行体/目标解析拆为可测工厂（`createProgressEmitter` + `createProgressTargetResolver`：
// 显式秘书目标最高；否则注入寻址单一来源；多 root 无归属 ⇒ 零投递 + 既有 `chain/injection` 可见失败）。
import { createProgressEmitter, createProgressReporter, createProgressTargetResolver, createReviewProgressEmitter, PROGRESS_EVENTS } from './host/progress-report.js'
// 早期版本 / 0.6.33 Ring2 ⑧：工单备注 ⇒ 运行中 worker 注入（复用 injectOnce 幂等/冷唤醒）。
import { createTicketNoteInjector } from './host/ticket-note-inject.js'
// 早期版本 / 0.6.31 Ring2 ⑱：总管回合异常（MALFORMED_RESPONSE）检测 + 兜底。
import {
  buildManagerRetryText,
  buildSecretaryEscalationText,
  buildTurnErrorWatchdogAlert,
  createTurnErrorTracker,
  MANAGER_TURN_ERROR_EVENT,
  turnErrorOfAgentError,
  turnErrorOfSessionEvent,
} from './host/turn-errors.js'
// 早期版本 / 0.6.35 Ring2 B6：
// 总管静默停工检测（DSH `ctx.get('jobs')` 事件/列表 → teardown/消失证据 + 会话活动 ⇒ escalation L2/L3）。
import {
  createManagerJobTracker,
  JOB_TEARDOWN_EVENT,
  MANAGER_SILENT_MS,
  managerStallFactOf,
  managerStallVerdict,
  TERMINAL_JOB_STATUSES,
} from './host/manager-stall.js'
// 早期版本 / 0.6.35 Ring2 B7：长命令托管（总管面登记 ⇒ 注入 lead/root 一行；⛔ 不建执行器）。
import {
  buildLongrunInstruction,
  LONGRUN_EVENTS,
  LONGRUN_PENDING_ALERT_TIMEOUT_MS,
  planLongrunRegistration,
  planLongrunTransition,
} from './host/longrun.js'
// 早期版本 / 0.6.35 Ring4：压缩执行者上移 —— 链边界/里程碑/总管记忆/cleanup 压缩由插件注入
// lead(root)「请 lead 调 superagent_compress」（幂等键去重）；子会话请求只记 delegatedTo:lead（不期待成功）。
import {
  COMPRESSION_DELEGATION_KIND,
  COMPRESSION_DELEGATION_PRUNED_KIND,
  COMPRESSION_DELEGATION_PRUNED_LIST_MAX,
  COMPRESSION_DELEGATIONS_STATE_KEY,
  COMPRESSION_INJECTION_MODES,
  buildCompressionDelegationText,
  compactCompressionDelegationEvent,
  compressionDelegationKeyOf,
  compressionDelegationRecordOf,
  planCompressionDelegation,
  pruneCompressionDelegations,
  settingsObjectOf,
} from './host/compression-delegation.js'
// F11/R4：看板 CONTEXT BREAKDOWN 只读 provider（宿主 tokenMeter 节点 +
// state 锚点；⛔ 不读会话日志、不新增轮询/推送/HTTP 通道；不可得 ⇒ state 回退且 tokens.available:false）。
import { buildBreakdownFromLive, buildBreakdownFromState } from './host/context-breakdown.js'
import { createMilestoneTrigger } from './host/milestone-compression.js'
// 早期版本 M 环：**唯一压缩触发点=链终态里程碑**（去开关后核心常开）；
// 旧四触发点（chain-boundary/manager-memory/chain-cleanup/每票）生产接线已拆除；触发体见该模块。
// 早期版本 / 0.6.38 Ring2：压缩委派提示延后到「无 running/queued 票」稳定窗口
// （复用 早期版本单一口径 active-tasks，不自造第二套计数）。
import { selfCheckTaskCountsOf } from './host/active-tasks.js'
// 早期版本 / R2a：总管纯交付票 report 收口放行判据（单源纯函数；身份解析器与工具层共用）。
import { managerReportEligibilityOf } from './host/active-tasks.js'
// 早期版本 R2：里程碑强制压缩——host 四个触发点优先写 M5 force 请求
// （preset realm 的 compaction 服务 host 不可达，见 M5-engine.md §8.1）；未挂载/失败 ⇒ 回退 checkpoint 注入。
// 早期版本 R3 D1：注入/补投按**当前**状态判定文案与排队（compressionInjectionPlanOf），
// 过期 force 请求标 stale 不消费（sweepStaleForceRequests）；⛔ 不再用 marker/请求时旧 mode 当唯一真源。
import { compressionInjectionPlanOf, requestM5Force, sweepStaleForceRequests } from './host/m5-compaction-bridge.js'
// 早期版本 R3 D2/P1：worker 收尾判定/延迟归档门（正常完成不 abort 在飞轮次，
// 失败/停止/暂停仍即时停；settle 后归档由门统一做，⛔ 不重复落账）。
// 早期版本 / F9-D R1：worker 收尾「停/归档」门 +
// **settle 无报告即时判定**（票/链 needs_you(worker-no-report) + 注入总管 + 看板 attention + 审计；
// job-teardown 只标风险；判据/文案单一来源=host/worker-lifecycle.js）。
import { createWorkerSettleNoReportGuard, createWorkerStopGate, WORKER_NO_REPORT_ALERT_KIND, WORKER_NO_REPORT_REASON, workerStopPlanOf } from './host/worker-lifecycle.js'
// 早期版本 R3 D3：needs_you 同工作区时间窗合并「待裁项」层（单条行为不变）。
import { createNeedsYouNoticeMerger, NEEDS_YOU_MERGE_WINDOW_MS } from './host/needs-you-merge.js'
import { SUPERAGENT_DIR, TMP_DIR, agentWorkspaceRootOf, defaultWorkspaceDirectoryOf, serviceSessionWorkspaceOf, sessionWorkspaceRootOf, workspaceKeyOf } from './host/workspace-root.js'
// 早期版本 R7-B2 / R2-14：archivedSessionIds provider 单源（不可得 ⇒ undefined）。
import { archivedSessionIdsOfCtx } from './host/workspace-registry.js'
// 早期环6 A2：**统一失败上报出口 reportFailure**（发起方→当前环总管→秘书
// 三层封顶；上报失败必兜底降级不静默；审计事件 failure/reported）。详见 host/failure-report.js。
import {
  FAILURE_REPORTED_EVENT,
  FAILURE_REPORT_MAX_LAYERS,
  buildFailureReportText,
  createFailureReporter,
  resolveFailureRouteCandidates,
} from './host/failure-report.js'
// 早期环6 A4：派发补推可靠性（parent/origin 持久化回退、有界 drain 重试）。
// 早期环1 G1：+ resume wake 后账本一致性回写（真启动校验 + queued→running/明确放弃）。
import {
  DISPATCH_PARENT_RECOVERED_EVENT,
  DISPATCH_RETRY_EVENT,
  DISPATCH_RETRY_EXHAUSTED_EVENT,
  DISPATCH_RETRY_MAX_ATTEMPTS,
  buildDispatchResolveRecord,
  buildDispatchRetryEvent,
  clearQueuedMarkerOf,
  createWakeResumeReconciler,
  planDispatchParentCandidates,
  planDispatchRetry,
} from './host/dispatch-reliability.js'

// ---------------------------------------------------------------------------
// O2-R1：以下实现已外移到 host/*.js（纯移动+再导出）；此处仅保留 index 内部使用所需的 import。
// 入口导出（105/106 名）在各自原位置以 export-from 原样保留。
import { DEV_LOG, MAX_REVIEW_ATTEMPTS, REVIEW_ENABLED, setTraceDevLog, setTraceWorkspace, trace, traceAt } from './host/trace.js'
import { clone, isNonEmptyString, isObject, projectRootOf, reportResult, reportTarget } from './host/index-helpers.js'
import { buildChainCleanupRecord, chainCleanupNeeded, checkCompliance, installGateTargetRoleVerdictOf, resolveInstallGateTargetSessionId } from './host/review-compliance.js'
import { createDocsTidyMilestone, createMilestoneArchiver, createPromptLayersMilestoneRunner } from './host/milestones.js'
import { agentCwdOf, createSessionWorkspaceResolver, createWorkspaceResolver, hasSuperagentState, headerOfAgent, resolveCandidateWorkspaceReadonly } from './host/workspace-resolvers.js'
import { advanceChainWithResume, ascendToTopLevelAgent, resolveUserParentAgent, sessionIdOfAgent } from './host/chain-advance.js'
import { liveRootCount, liveRootSessionsOf } from './host/parent-attribution.js'
import { clearDispatchRetryOf, createDispatchFailureHandler, planChainOwnerSessionId, resolveDispatchParentFallback } from './host/dispatch-retry.js'
import { createPerTicketStarter, persistWorkerStartSkipped } from './host/per-ticket-starter.js'
import { createColdNoticeSender, createLiveFirstLineSender, createLiveFirstNoticeSender, createNotificationFunnelInject } from './host/notice-senders.js'
import { createWakeLeadSession, leadCandidateVerdictOf, resolveSecretaryWakeGate } from './host/wake-lead.js'
import { createDispatchDeferHandler, createSettledProcessor, settledTextOf } from './host/dispatch-defer.js'
import { createColdManagerWake } from './host/cold-manager-wake.js'
import { createColdNoticeAudit, createColdNoticeDegrader, createPauseReportReplayer, createStatusCardAudit, shouldAutoArchiveStaleManagers } from './host/notice-audits.js'
import { createLongrunHostHandler } from './host/longrun-host.js'

// ---------------------------------------------------------------------------
// O2-R2：以下实现已外移到 host/*.js（纯移动+再导出）；此处仅保留 index 内部使用所需的 import。
// 入口导出在各自原位置以 export-from 原样保留（含 R1 已外移模块的 re-export）。
import { createFlowCore } from './host/flow-core.js'
import { createManagerAssigner } from './host/manager-assign.js'
import { createBootManagerFaceRetrier, createManagerAttributionRecorder, createManagerDispatchRetryScheduler, createManagerFaceEnsurer, createManagerFaceRetrier, createManagerFaceRetryScheduler, createManagerReportIdentityResolver, createQueuedManagerDispatcher } from './host/manager-face.js'
import { createPauseResumeHooks } from './host/pause-resume-hooks.js'
import { collectScopeAuditFollowupsOf, createScopeAuditLeadNotifier, createScopeBindingLeadNotifier, createScopeConfirmGate, createScopeSkipConfirmedLogger, readAuditLeadContextDigest, reportContextReadGateOf, scopeClosureAuditSettlementOf } from './host/audit-pure.js'
import { createPauseAuditSessionRunner, createScopeAuditSessionRunner } from './host/audit-runners.js'
// O2-R3：apply 上半段外移为 3 个 wire 模块（app 容器；纯移动+机械变换）
import { applyWire1 } from './host/apply-wire-1.js'
import { applyWire2 } from './host/apply-wire-2.js'
import { applyWire3 } from './host/apply-wire-3.js'
// O2-R4：apply 下半段（REST 区）外移为 2 个 wire 模块（app 容器；纯移动+机械变换）
import { applyWire4 } from './host/apply-wire-4.js'
import { applyWire5 } from './host/apply-wire-5.js'



// 插件版本（单一真源＝package.json#version；本行只读生成件，见 host/version.js）。
// 只用于 superagent_ping / 报告与安装校验（tools/install-layout.mjs 从本文件抓 `PLUGIN_VERSION = '<ver>'`），不参与加载。
import { PLUGIN_VERSION } from './host/version.js'

// O2-R1：实现已整段外移到 host/trace.js（纯移动+再导出；源 plugin/index.js 407–645）
export { MAX_REVIEW_ATTEMPTS, REVIEW_ENABLED, resetTraceState, setTraceWorkspace, trace, traceAt, traceStateOf, traceWorkspaceLabelOf } from './host/trace.js'

// O2-R1：实现已整段外移到 host/index-helpers.js（纯移动+再导出；源 plugin/index.js 647–698）
// （本模块无入口导出）

// O2-R1：实现已整段外移到 host/review-compliance.js（纯移动+再导出；源 plugin/index.js 700–1079）
export { COMPLIANCE_LIMITS, buildChainCleanupRecord, chainCleanupNeeded, checkCompliance, installGateTargetRoleVerdictOf, resolveInstallGateTargetSessionId } from './host/review-compliance.js'

// R0/X2（2026-12-02）：链清理期压缩失败真值判据 + 只读投影（`superagent_compression_status.compressionAnomaly` /
// 每轮唤醒一行共用单一来源；⛔ 不改压缩行为、⛔ 不改存量账本）。
export {
  CHAIN_CLEANUP_COMPRESSION_UNRESOLVED_CODE,
  buildChainCleanupCompressionLine,
  chainCleanupCompressionAnomalyOf,
  chainCleanupCompressionIsPhantomShape,
  chainCleanupCompressionIsRecordedFailure,
  isUnresolvedCompressionRecord,
  shouldProcessChainCleanupCompression,
} from './host/chain-cleanup-compression.js'

// O2-R2：实现已整段外移到 host/flow-core.js（纯移动+再导出；源 plugin/index.js 435–3287）
export { createFlowCore } from './host/flow-core.js'

// [入口语义·勿删] `name`/`inject` 0 外部引用属预期：DSH 插件宿主按入口约定取用（早期版本盘点 g1-index §2.1），非死代码。
// 语义：`name`=插件入口名；`inject`=入口依赖声明（tools/systemPrompt）；删除会破坏 DSH 入口契约。
export const name = 'superagent'
export const inject = ['tools', 'systemPrompt']

// O2-R1：实现已整段外移到 host/milestones.js（纯移动+再导出；源 plugin/index.js 3940–5050）
export { createCompressionDelegator, createDocsTidyMilestone, createMilestoneArchiver, createPromptLayersMilestoneRunner } from './host/milestones.js'


// [入口语义·勿删] 0 外部引用属预期：DSH 插件入口按入口约定读取 `Config`（早期版本盘点 g1-index §2.1），非死代码。
// 语义：入口 config surface 声明占位——patch-row `config` 口径、不用 schemastery；恒 `undefined` 属既定入口约定，删除会破坏入口契约。
/** M2 config surface: patch-row `config` only (no schemastery import). */
export const Config = undefined

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.9 + 早期版本 / 0.6.10：
// 派单与看板冷启动的可测纯逻辑（export 供 m13 单测；生产接线在 apply() 里）。
// ---------------------------------------------------------------------------

// O2-R1：实现已整段外移到 host/workspace-resolvers.js（纯移动+再导出；源 plugin/index.js 5063–5070 / 5082–5427）
export { createSessionWorkspaceResolver, createWorkspaceResolver, resolveCandidateWorkspaceReadonly, resolveWorkspaceFromAgents } from './host/workspace-resolvers.js'

// [入口语义·勿删] 0 外部引用属预期：DSH 插件入口/测试桩按名取用（早期版本盘点 g1-index §2.1），非死代码。
// 语义：入口 API——工作区路径比较键（`path.resolve` 规范化 + 分隔符统一 + Windows 小写）；删除会破坏入口契约/测试可断言性。
// 早期版本 R5-L：实现收口到 `host/workspace-root.js#workspaceKeyOf`（单一来源）；
// 本入口保留**同名 re-export**（文件名无关的 API 契约不变）。
/**
 * 早期版本 / 0.6.31 Ring1 [B]：工作区路径比较键（`path.resolve` 规范化 + 分隔符统一 + Windows 大小写不敏感）。
 * 任一非法/空 ⇒ ''（调用方按"无法判定"处理，不误判为不一致）。
 */
export { workspaceKeyOf }

// O2-R1：另有实现段已外移到 host/workspace-resolvers.js

// O2-R1：实现已整段外移到 host/chain-advance.js（纯移动+再导出；源 plugin/index.js 5429–5632）
export { advanceChainWithResume, resolveUserParentAgent, userOriginSessionIdOf } from './host/chain-advance.js'

// O2-R1：实现已整段外移到 host/parent-attribution.js（纯移动+再导出；源 plugin/index.js 5634–5836）
export { evaluateParentAttribution, liveRootCount, liveRootSessionsOf, parentAttributionSessionIdsOf } from './host/parent-attribution.js'

// O2-R1：实现已整段外移到 host/dispatch-retry.js（纯移动+再导出；源 plugin/index.js 5838–6658）
export { buildDispatchRetryNextAction, clearDispatchRetryOf, createDispatchFailureHandler, planCappedDispatchRetry, planChainOwnerSessionId, resolveDispatchParentFallback } from './host/dispatch-retry.js'

// O2-R1：实现已整段外移到 host/per-ticket-starter.js（纯移动+再导出；源 plugin/index.js 6660–7171）
export { PER_TICKET_START_MAX_ATTEMPTS, PER_TICKET_START_RETRY_DELAY_MS, PER_TICKET_START_SKIPPED_KIND, createPerTicketStarter, resolvePerTicketStartParent } from './host/per-ticket-starter.js'

// O2-R1：实现已整段外移到 host/notice-senders.js（纯移动+再导出；源 plugin/index.js 7173–7616）
export { createColdNoticeSender, createLiveFirstLineSender, createLiveFirstNoticeSender, createNotificationFunnelInject } from './host/notice-senders.js'

// O2-R1：实现已整段外移到 host/wake-lead.js（纯移动+再导出；源 plugin/index.js 7618–8086）
export { WAKE_LEAD_BACKOFF_CODES, WAKE_LEAD_BACKOFF_MS, WAKE_LEAD_COOLDOWN_MS, createWakeLeadSession, leadCandidateVerdictOf, resolveSecretaryWakeGate } from './host/wake-lead.js'

/**
 * 早期版本：链 resume 后的续跑计划（纯函数，供 board `chain.start` 补推与
 * `chainStarted` hook 共用；与 早期版本 `advanceChainWithResume` 同一口径）。
 *
 * @param {object} chain 链快照
 * @param {object} ticket 当前 cursor 票快照
 * @returns {{action:'advance'|'start-worker'|'none', reason:string}}
 */
export function planChainContinuation(chain, ticket) {
  const chainStatus = isObject(chain) ? fromChainStatus(chain) : ''
  const ticketStatus = isObject(ticket) ? fromTicketStatus(ticket.status) : ''
  if (!isObject(chain) || !isObject(ticket)) return { action: 'none', reason: 'chain-ticket-missing' }
  // R2：终态 = done/abandoned（旧 stopped 读归一为 paused ⇒ 不再是终态链）。
  if (isTerminalStatus(chainStatus)) return { action: 'none', reason: 'chain-terminal' }
  if (ticketStatus === 'done') return { action: 'advance', reason: 'current-ticket-done' }
  if (ticketStatus === 'queued') return { action: 'start-worker', reason: 'current-ticket-queued' }
  return { action: 'none', reason: `ticket-${ticketStatus || 'unknown'}` }
}

/**
 * 早期版本 / 0.6.37 环4：
 * 排链父单「转化即完成」写入（纯函数；在 `chainCreated` hook 的 `withState` 事务内调用）。
 *
 * 语义（design-card §D.1）：建链成功（链已落账）⇒ 该链的排链工单（route=manager）**立即 done**
 * （⛔ 非 stopped；父单不表达"停止"，表达"任务已交接给链"）。父单职责=建链，唯一活跃载体=链（+环票）。
 *
 * 写入（同一事务；design-card §D.2-2）：
 *  - `status='done'`（走 `tickets.transition`，保留 error/result/attempts/evidence 证据字段）；
 *  - `result={..., summary:'转化为链 <chainId>', chainId, convertedAt, nextSteps:[]}`；
 *  - `convertedToChain={chainId, at}`（只读溯源标记）与 `endedAt=at`；
 *  - ⛔ 不写 `ticket.chainId`（保持顶层身份，避免影响 §E 去重与 archive 语义）。
 *
 * 幂等：父单已是终态/已带 convertedToChain/找不到 running|queued 排链票 ⇒ `changed:false`、无事件。
 * ⛔ 不触发完成报告/里程碑压缩（转化不是终端流程；调用方只 appendEvent 审计）。
 *
 * @param {object} state `withState` 事务内的 raw state（磁盘原行）
 * @param {{chainId?:string, originSessionId?:string, assignmentId?:string, at?:string}} [options]
 * @returns {{ok:boolean, changed:boolean, ticketId?:string, event?:object, skipped?:string, code?:string}}
 */
export function convertParentAssignmentToDone(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const chainId = typeof opts.chainId === 'string' ? opts.chainId.trim() : ''
  if (chainId === '') return { ok: false, changed: false, skipped: 'no-chain-id' }
  const chain = isObject(state?.chains) ? state.chains[chainId] : undefined
  // 只在「链已落账」时转化（design-card §D.1 时点；hook 内正常必然成立）。
  if (!isObject(chain)) return { ok: false, changed: false, skipped: 'chain-missing' }
  const stateTickets = isObject(state?.tickets) ? state.tickets : {}
  const at = typeof opts.at === 'string' && opts.at !== '' ? opts.at : new Date().toISOString()
  const originSessionId = typeof opts.originSessionId === 'string' ? opts.originSessionId : ''
  const explicitId = typeof opts.assignmentId === 'string' && opts.assignmentId.trim() !== '' ? opts.assignmentId.trim() : ''
  const candidate = explicitId !== '' && isObject(stateTickets[explicitId]) ? stateTickets[explicitId] : undefined
  const assignment = candidate !== undefined && candidate.route === 'manager'
    ? candidate
    : Object.values(stateTickets).find(row => row
      && row.route === 'manager'
      && originSessionId !== ''
      && row.managerSessionId === originSessionId
      && (row.status === 'running' || row.status === 'queued'))
  if (!isObject(assignment)) return { ok: true, changed: false, skipped: 'no-assignment' }
  const assignmentId = typeof assignment.id === 'string' ? assignment.id : explicitId
  // 幂等 ①：已转化（新账本 convertedToChain / 重复 chainCreated）⇒ 不重复写/不重复发事件。
  if (statusNorm.isConvertedToChainTicket(assignment)) {
    return { ok: true, changed: false, ticketId: assignmentId, skipped: 'already-converted' }
  }
  // 幂等 ② 安全阀：环票（chainId 非空）不是排链父单，⛔ 不误 done。
  if (typeof assignment.chainId === 'string' && assignment.chainId.trim() !== '') {
    return { ok: true, changed: false, ticketId: assignmentId, skipped: 'ring-ticket' }
  }
  const current = statusNorm.fromTicketStatus(assignment.status)
  if (current !== 'running' && current !== 'queued') {
    return { ok: true, changed: false, ticketId: assignmentId, skipped: `status-${current}` }
  }
  const existingResult = isObject(assignment.result) ? assignment.result : {}
  const patched = tickets.transition(state, assignment, 'done', {
    result: { ...existingResult, summary: `转化为链 ${chainId}`, chainId, convertedAt: at, nextSteps: [] },
    convertedToChain: { chainId, at },
    endedAt: at,
  })
  if (patched?.ok === false) {
    return { ok: false, changed: false, code: patched.code ?? 'transition-failed', ticketId: assignmentId }
  }
  if (patched?.unchanged === true) return { ok: true, changed: false, ticketId: assignmentId, skipped: 'unchanged' }
  return {
    ok: true,
    changed: true,
    ticketId: assignmentId,
    // 审计事件（§D.2-3；父单转化只此一条，幂等由 changed 保证）。
    event: {
      kind: 'ticket/converted-to-chain',
      ticketId: assignmentId,
      chainId,
      at,
      managerSessionId: typeof assignment.managerSessionId === 'string' ? assignment.managerSessionId : originSessionId,
      parentAssignmentTicketId: assignmentId,
    },
  }
}

// O2-R2：实现已整段外移到 host/manager-assign.js（纯移动+再导出；源 plugin/index.js 3438–3989）
export { createManagerAssigner, managerMissingText } from './host/manager-assign.js'

// O2-R2：实现已整段外移到 host/manager-face.js（纯移动+再导出；源 plugin/index.js 3991–4832）
export { createBootManagerFaceRetrier, createManagerAttributionRecorder, createManagerDispatchRetryScheduler, createManagerFaceEnsurer, createManagerFaceRetrier, createManagerFaceRetryScheduler, createManagerReportIdentityResolver, createQueuedManagerDispatcher } from './host/manager-face.js'

// O2-R1：实现已整段外移到 host/dispatch-defer.js（纯移动+再导出；源 plugin/index.js 9581–9894）
export { CONCURRENCY_DEFERRED_REASON, createDispatchDeferHandler, createSettledProcessor } from './host/dispatch-defer.js'

// O2-R2：实现已整段外移到 host/pause-resume-hooks.js（纯移动+再导出；源 plugin/index.js 4837–6468）
export { createPauseResumeHooks } from './host/pause-resume-hooks.js'

// O2-R1：实现已整段外移到 host/cold-manager-wake.js（纯移动+再导出；源 plugin/index.js 11529–12010）
export { createColdManagerWake } from './host/cold-manager-wake.js'

// O2-R2：实现已整段外移到 host/audit-pure.js（纯移动+再导出；源 plugin/index.js 6473–7329）
export { AUDIT_CONTEXT_INHERITANCE, AUDIT_FORK_PROVIDER, PAUSE_AUDIT_RAW_LIMIT, PAUSE_AUDIT_STATS_PROBE_TIMEOUT_MS, auditProviderCandidatesOf, collectScopeAuditFollowupsOf, createScopeAuditLeadNotifier, createScopeBindingLeadNotifier, createScopeConfirmGate, createScopeSkipConfirmedLogger, normalizePauseAuditOutput, parsePauseAuditVerdictCompat, pauseAuditFailureOf, readAuditLeadContextDigest, readLatestUserTurnsSectionOf, reportContextReadGateOf, scopeClosureAuditSettlementOf, startAuditActivation } from './host/audit-pure.js'

// O2-R2：实现已整段外移到 host/audit-runners.js（纯移动+再导出；源 plugin/index.js 7331–7801）
export { createPauseAuditSessionRunner, createScopeAuditSessionRunner } from './host/audit-runners.js'

// O2-R1：实现已整段外移到 host/notice-audits.js（纯移动+再导出；源 plugin/index.js 13342–13783）
export { COLD_FAILURE_AUDIT_EVENT, COLD_FAILURE_AUDIT_MAX_ATTEMPTS, COLD_FAILURE_AUDIT_MAX_KEYS, STATUS_CARD_AUDIT_EVENT, STATUS_CARD_AUDIT_TEXT_LIMIT, createColdNoticeAudit, createColdNoticeDegrader, createPauseReportReplayer, createStatusCardAudit, shouldAutoArchiveStaleManagers } from './host/notice-audits.js'

// O2-R1：实现已整段外移到 host/longrun-host.js（纯移动+再导出；源 plugin/index.js 13785–14006）
export { createLongrunHostHandler } from './host/longrun-host.js'

/**
 * Register the M1/M2 surface.
 * @param {import('@deepseek-ai/cordis').Context} ctx host plugin context
 */
export function apply(ctx, config) {
  const runtimeConfigInput = config !== null && typeof config === 'object' ? config : {}
  // 早期版本  + 早期版本 [C]：`applyLogPath` 注入优先（测试/多实例隔离）；未注入 ⇒ 按工作区
  // `<workspace>/.superagent/tmp/plugin-apply.log`（首个权威 workspace 解析后 flush ring buffer）。
  if (typeof runtimeConfigInput.applyLogPath === 'string' && runtimeConfigInput.applyLogPath !== '') {
    // O2-R1 [需求外新增｜理由：ESM import 绑定只读，O2-plan R1 边界例外]：原 `DEV_LOG = …` → setter（行为/顺序不变）。
    setTraceDevLog(runtimeConfigInput.applyLogPath)
    try { mkdirSync(dirname(DEV_LOG), { recursive: true }) } catch { /* diagnostics only */ }
  } else {
    setTraceDevLog(undefined)
  }

  // -------------------------------------------------------------------------
  // O2-R4：apply 下半段（R3 末态 REST 区 L675–L4787，共 4,113 行）已整段外移为：
  //   host/apply-wire-4.js（progress/per-ticket/escalation/watchdog/dispatch/settled）
  //   / host/apply-wire-5.js（decoration/face/board/watchdog start/scope closure/tool hooks/tail）。
  //   装配顺序 = 原文本顺序（wire1 → wire2 → wire3 → wire4 → wire5）。
  //   ⛔ 语义/顺序/单例数量/start-stop 成对/参数对象字段零变更（见 O2-final-report.md）。
  // -------------------------------------------------------------------------
  // app 容器（属性 = 原 apply 局部变量名）：wire 函数与 index 通过 app 读写跨段状态。
  // R4 后 apply 内已无局部声明：14 个 tail 函数声明移入 wire4/5，由各 wire 顶部 Object.assign 发布。
  const app = {
    ctx,
    config,
    PLUGIN_VERSION,
    planChainContinuation,
    convertParentAssignmentToDone,
  }
  applyWire1(app)
  applyWire2(app)
  applyWire3(app)
  applyWire4(app)
  applyWire5(app)
}