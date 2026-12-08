// apply-wire-2.js — O2-R3：apply 上半段「notice/milestone/infra」整段外移（纯移动+app 容器；R3 环）
//
// 来源：R2 末态 plugin/index.js apply 体 L1266–L2761（R3 共 3 段；本段 1496 行）；
// 机械变换（仅以下规则，函数体逻辑不改）：
//   ① 顶层 const/let 声明 → app.<同名> 属性赋值（解构声明 → 解构赋值到 app 属性）；
//   ② 被移出变量/参数引用 → app.<同名>（ctx/config 为 app 解构出的同名单例引用）；
//   ③ 函数声明原样保留（保持 apply 内 hoisting 语义），wire 顶部 Object.assign 发布到 app；
//   ④ 19 个 tail 符号（apply 后段）→ app.<同名>（index 侧早绑定/声明后 publish）；
//   ⑤ 必要 import 自原模块（与 index 同源；不改导出面）。
//   ⑥ wire 包装头尾（本头 + 解构 + 发布 + 函数尾）。⛔ wire 内不 new 单例、无模块级可变状态。

import { AGENT_CLEANUP_LIMITS_NOTE, cleanupAgents, compactRegistryAuditForEvent, readArchivedWorkerSeeds } from './agents-cleanup.js'
import { archiveSettingsOf } from './archive-store.js'
import { ARTIFACT_RETENTION_DEFAULT_DAYS, resolveArtifactRetentionDays, runArtifactRetention } from './artifact-retention.js'
import { loadSettings as loadWorkspaceSettings, readPlatformSubagentCapacity } from './board.js'
import { sessionIdOfAgent } from './chain-advance.js'
import { createChainDriver } from './chain-driver.js'
import * as chains from './chain.js'
import { createBoundaryCompressor } from './compression.js'
import * as contextExportModule from './context-export.js'
import { handoverCardLineOf } from './handover-card.js'
import { isObject } from './index-helpers.js'
import { decorateInjectText } from './injection-source.js'
import { managerOrWorkerSessionIdsOf, readSessionSnapshot, resolveUniqueScopeLeadOf } from './lead-session.js'
import { runEventsPurge, runLedgerPurge } from './ledger-archive.js'
import { createLongrunHostHandler } from './longrun-host.js'
import { LONGRUN_PENDING_ALERT_TIMEOUT_MS } from './longrun.js'
import { createManagerAssigner } from './manager-assign.js'
import { createManagerReportIdentityResolver } from './manager-face.js'
import { createRevertCaptureBindingOf } from './revert-capture-binding.js'
// C8b（T-20261205-605）：回退点保留面的「当前环 KEEP」输入 —— 把**运行中链集合**从生产层传进 `revertState`
// （C8-a2 如实上报：本文件此前零 `revertState`/`openRingKeys`/`currentChainIds` ⇒ KEEP 在生产从未生效）。
import { ringKeyOfRing, ringKeyOfTicketUnit } from './revert-target.js'
import { createManagerJobTracker } from './manager-stall.js'
import * as managers from './managers.js'
import { createMemoryService } from './memory.js'
import { createDocsTidyMilestone, createMilestoneArchiver, createPromptLayersMilestoneRunner } from './milestones.js'
import { createNeedsYouNoticeMerger, NEEDS_YOU_MERGE_WINDOW_MS } from './needs-you-merge.js'
import { createColdNoticeAudit, createColdNoticeDegrader, createStatusCardAudit, shouldAutoArchiveStaleManagers } from './notice-audits.js'
import { createColdNoticeSender, createLiveFirstLineSender, createLiveFirstNoticeSender, createNotificationFunnelInject } from './notice-senders.js'
import { createNotificationFunnel, resolveNotificationTargetOf, traceOriginSession } from './notification-address.js'
import { notify, notifyTicket } from './notifier.js'
import { createRetryInjector } from './notify-retry.js'
import { applyScopeArchiveToState, createFileProbe, readScopeSourcesOf, runPanelOrganize } from './panel-organize.js'
import { createPromptLayersPreStepHandler, formatLayerInjection, sha256Of as layerBlockHash, readLayersSnapshot } from './prompt-layers.js'
import { readWorkspaceSettings, resolveRuntimeConfig } from './runtime-config.js'
import { resolveRuntimeVersionOfContext, setDetectedRuntimeVersion } from './runtime-version.js'
import { runScopeItemPurge } from './scope-purge.js'
import * as scopes from './scopes.js'
import { normalizeSecretaryReportConfig } from './secretary-report.js'
import { createSessionBadgesReader, projcacheMtimeOf } from './session-badges.js'
import { createSessionUsageReader } from './session-usage.js'
import * as statusNorm from './status-normalize.js'
import { appendEvent, isSchemaVersionGateError, readState, resolveWorkspace, withState } from './storage.js'
// C8b：当前环判定依赖的「活跃/终态」单源（⛔ 本文件自写状态词表）。
import { fromChainStatus, fromTicketStatus, isActiveStatus } from './status-normalize.js'
import { createSubagentCatalogReader, readProjcacheRecord } from './subagent-catalog.js'
import * as teams from './teams.js'
import * as tickets from './tickets.js'
import { localDateOf } from './time.js'
import { createWorkerTools } from './tools-worker.js'
import { trace, traceAt } from './trace.js'
import { createWakeLeadSession, leadCandidateVerdictOf } from './wake-lead.js'
import { archivedSessionIdsOfCtx } from './workspace-registry.js'
import { headerOfAgent } from './workspace-resolvers.js'
import { SUPERAGENT_DIR } from './workspace-root.js'
import { stat as statOf } from 'node:fs/promises'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'

export function applyWire2(app) {
  const { ctx, config } = app
  Object.assign(app, { effectiveRuntimeConfig, injectPromptBudgetWarningToLead, injectMemoryIndex, resolveMainAgent, resolveLeadNotificationTargetOf, recoverArchivedSession, runMilestoneOrganize, runOrganizeScopeArchive, runContextMilestoneCleanup, runAgentCleanup, attachJobsEvents, resolveRevertCurrentRingState: revertCurrentRingStateOf })
  // ==== WIRE BODY BEGIN（源 L1266–L2761；仅机械变换）====
  app.runtimeConfigCache = undefined
  /**
   * T-20261205-612：同里程碑对象只跑一次索引表清理（按**入参对象身份**去重；⛔ 不改 write-lock/无盘面）。
   * 三个既有触发点各自构造一次入参对象 ⇒ 天然按里程碑隔离；进程重启后重建（prune 幂等，重复无害）。
   */
  const contextTaskPruneOnce = new WeakSet()
  async function effectiveRuntimeConfig(workspace) {
    try {
      const settings = typeof workspace === 'string' && workspace !== '' ? await readWorkspaceSettings(workspace) : {}
      const resolved = resolveRuntimeConfig({ config, settings })
      app.runtimeConfigCache = resolved
      return resolved
    } catch {
      return app.runtimeConfigCache ?? resolveRuntimeConfig({ config })
    }
  }

  /**
   * 早期版本 B10 [E2/E6｜A2 接线补差单 §1.2]：平台「子智能体」物理容量（全局天花板）——
   * 值来自**平台设置**（宿主 `subagents.config.maxActiveSubagents`），不是插件设置值；
   * 读不到 ⇒ undefined ⇒ 不造上限（⛔ 不引入插件封顶常量兜底）。
   * 单一来源 = `host/board.js#readPlatformSubagentCapacity`；派发主闸与 scope 放行闸共用本 helper。
   */
  app.platformCapacityOf = () => readPlatformSubagentCapacity(ctx)

  /** Best-effort notice to the origin Session (never throws). */
  app.coldNoticeBase = createColdNoticeSender({ ctx, trace, teamsApi: teams })
  /**
   * 早期版本 / 0.6.39 Ring1 A3：冷投失败**聚合审计**。
   * 包装冷通知发送器：失败尝试计数（per-attempt 仍只 trace），最终降级点（`degradeColdNotice`）
   * finalize ⇒ **只发 1 条** `cold/send-failed` 聚合事件（attempts/attemptsByCode/finalCode；有界）。
   * 成功 ⇒ discard（不产生失败事件）；与 `notice/cold-retry-degraded` 1:1 互补、不重复。
   */
  app.coldNoticeAudit = createColdNoticeAudit({
    send: app.coldNoticeBase,
    appendEvent,
    trace,
    now: () => new Date().toISOString(),
  })
  app.coldNotice = app.coldNoticeAudit.send

  /**
   * 早期版本 / 0.6.39 Ring2 C2：**状态卡注入审计**
   * （可观测性：卡原文有界头 `textHead` + 全文 sha256；成功/降级都记 1 条；永不抛）。
   */
  app.statusCardAudit = createStatusCardAudit({ appendEvent, trace, now: () => new Date().toISOString() })

  /**
   * 早期版本 / 0.6.34 Ring1 A①：可重试 cold 注入器
   * （300/1200/3000ms ≤3 次重试、命中即停；`scheduleRetry` 可注入便于单测）。per-ticket 状态卡 /
   * `chain_managers_set` 注册后状态卡 / 缺环通知都走它；重试耗尽 ⇒ `degradeColdNotice` 三落点降级。
   */
  ;({ injectWithRetry: app.injectWithRetry } = createRetryInjector({ attempt: app.coldNotice, trace }))
  /**
   * 早期版本 R4：**lead/root 目标**通知的 live-first 注入器 ——
   * 先 `teams.injectToAgent`（live 会话，含 root/lead 可投；命中即停），失败再走冷回退 `coldNotice`；
   * 重试/降级三落点沿用同一 injector 契约（per-ticket 缺环通知用它 ⇒ 不再 4 次必败）。
   * ⛔ 不新增事件 kind/工具/注入点/state 字段（注入结果仍由既有 degrade 事件如实记录）。
   */
  app.liveFirstNotice = createLiveFirstNoticeSender({
    liveInject: (sessionId, text) => teams.injectToAgent(ctx, sessionId, text),
    coldNotice: app.coldNotice,
    trace,
  })
  ;({ injectWithRetry: app.injectLeadWithRetry } = createRetryInjector({ attempt: app.liveFirstNotice, trace }))
  // G-P1-sleep：退避重试注入器的卸载取消 —— 等待结束后不再注入/发通知。
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        try { app.injectWithRetry?.cancel?.() } catch { /* fail-soft */ }
        try { app.injectLeadWithRetry?.cancel?.() } catch { /* fail-soft */ }
      })
    }
  } catch (error) {
    trace(`retry injector dispose effect register failed: ${String(error).slice(0, 120)}`)
  }

  /**
   * 早期版本 A①：cold notice 重试耗尽降级（落点实现=模块级工厂，便于单测）。
   * 三落点：状态卡原文落票 notes（既有结构，sessionId=plugin 标记降级来源）+ 通知秘书一行
   * （chainId/ring/sessionId/code/pointer）+ 结构化 trace `notice cold retry degraded …` / 事件
   * `notice/cold-retry-degraded`。⛔ 不新增 state 字段/设置；永不抛。
   * 早期版本 Ring1 A3：`coldAudit` 实例 ⇒ 降级时补 1 条聚合事件（见上）。
   */
  app.degradeColdNotice = createColdNoticeDegrader({
    withState,
    appendEvent,
    tickets,
    coldNotice: app.coldNotice,
    coldAudit: app.coldNoticeAudit,
    resolveSecretaryOf: app.resolveSecretaryOf,
    trace,
  })

  // 早期版本：任务完成里程碑自动退役子代理（默认开；false 时只用手动工具）。
  app.agentCleanupOnMilestone = config?.agentCleanupOnMilestone !== false
  // 早期版本：完成报告配置（默认开；reportOnChildTickets 默认关——链内中间环不单发）。
  app.secretaryReportConfig = normalizeSecretaryReportConfig(
    isObject(config?.secretaryReport)
      ? config.secretaryReport
      : (isObject(config?.completionReport) ? config.completionReport : undefined),
  )
  // 早期版本 R3 D3：needs_you 同工作区时间窗合并「待裁项」层。
  // 全部 needs_you 用户推送都经下方 `notice` 唯一出口（含 factory 注入的 noticeFn）⇒ 在此接线即覆盖生产全路径；
  // 单条 flush 仍走原 notifyTicket（模板/目标/去重语义不变），仅多条合并路径新增 `notice/needs-you-batch` 审计。
  app.needsYouMerger = createNeedsYouNoticeMerger({
    windowMs: NEEDS_YOU_MERGE_WINDOW_MS,
    notify,
    notifyTicket,
    coldNotice: app.coldNotice,
    appendEvent,
    trace,
  })
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { app.needsYouMerger.dispose() } catch { /* best-effort */ } })
  } catch (error) {
    trace(`needs-you merger dispose effect register failed: ${String(error).slice(0, 120)}`)
  }
  app.notice = async (kind, ticket, extra) => app.needsYouMerger.notice(ctx, kind, ticket, extra)

  // 早期版本：任务链入口派发器（双模通道 managerCandidates→sendToMember→inject 兜底；
  // 账本/通知一致性由 createManagerAssigner 保证，见模块级单测 m13）。
  app.assignManagerTicket = createManagerAssigner({
    ctx,
    trace,
    withState,
    getTicket: (state, id) => tickets.getTicket(state, id),
    transition: (state, live, status, extra) => tickets.transition(state, live, status, extra),
    notice: app.notice,
    // 早期环1 G2：manager-assign 失败族（非枚举分支）统一走既有
    // 失败上报出口 `flow.reportFailure`（发起方→当前环总管→秘书；失败兜底降级）⇒ ⛔ 不新增出口/机制。
    // 惰性转发：`flow` 在本作用域稍后创建，调用时已就绪（本函数只在 apply 完成后被调用）。
    reportFailure: (input) => app.flow.reportFailure(input),
    teamsApi: teams,
    setActiveWorkspace: (value) => { app.workspaceResolver.setWorkspace(value) },
    // 早期版本 / 0.6.31 Ring1 [A/B/C/D]：工作区级 trace + 总管面补装 + 候选跨区校验 + 轮换模式。
    // 早期环14（N）：**assignment 路径**（派单前补装）经单源入口；失败 ⇒ 既有「无面不派单」另加
    // trace/事件/注入 lead 一行（⛔ 不静默）。
    traceAt,
    retryManagerFace: app.ensureManagerFace,
    liveAgentOf: (sessionId) => app.liveAgentOf(sessionId),
    candidateWorkspaceOf: (sessionId) => app.candidateWorkspaceOf(sessionId),
    readManagerRotation: (workspace) => app.readManagerRotationMode(workspace),
    archivedSessionIds: () => app.archivedSessionIdsOf(),
    // 早期版本 B2 [E1｜补差单 §1.3]：manager-missing ⇒ queued 的 nextActions 需要只读 state 快照（命名 helper 占用检测）。
    readState,
  })

  /** Boundary compressor (M2: fallback by default; force is opt-in). */
  
  try {
    app.compression = createBoundaryCompressor(ctx, { mode: 'fallback' })
  } catch (error) {
    trace(`compression unavailable: ${String(error)}`)
  }

  /** External project memory (M2.5): sidecar archive under `<workspace>/.superagent/memory/`. */
  
  try {
    app.memory = createMemoryService(ctx, { archiveDays: 30, protectedPaths: [] })
    trace('memory service created')
  } catch (error) {
    app.memory = undefined
    trace(`memory service unavailable: ${String(error)}`)
  }

  /**
   * 早期版本 / 0.6.35 Ring2 B7 + 早期版本 / 0.6.36 Ring1：长命令托管接线（总管面 + 秘书/lead 面同源）。
   * 实现=模块级 `createLongrunHostHandler`（可单测）；本处只注入生产依赖。
   * R1/T-20261205-676：工作区级 lead 解析器已删除 ⇒ 只注入 **scope-only 兜底**
   * `resolveUniqueScopeLeadOf`（唯一未归档 scope lead；0 ⇒ `scope-lead-missing`、
   * 多 ⇒ `scope-lead-ambiguous`，结构化 fail-closed；⛔ 无单例兜底、⛔ 静默回退）。
   */
  app.handleLongrunHost = createLongrunHostHandler({
    resolveWorkspace: (exec) => {
      try { return resolveWorkspace(ctx, { agent: exec?.agent }) } catch { return undefined }
    },
    readState,
    withState,
    appendEvent,
    injectToAgent: (sessionId, text) => teams.injectToAgent(ctx, sessionId, text),
    coldNotice: app.coldNotice,
    // 秘书裁定 B（attempt3）：唯一未归档 scope lead 作为长跑注入目标；
    // 0 个 / 多个 ⇒ 结构化 fail-closed（longrun-host 仅登记、不注入，code 如实回传）。
    resolveLead: (_workspace, snapshot) => resolveUniqueScopeLeadOf(isObject(snapshot) ? snapshot : undefined),
    membershipNameOf: (agent) => {
      try {
        const membership = teams.membershipOf(ctx, agent)
        return membership !== undefined && membership !== null && typeof membership.name === 'string' ? membership.name : ''
      } catch { return '' }
    },
    trace,
    traceAt,
    now: () => new Date().toISOString(),
  })

  /**
   * Session-face core（早期）：供 fwsuperagent 会话的 scoped 注册使用。
   * session-face.js 里不发散 state —— memory/workspace 解析/版本都从这里传。
   */
  // =========================================================================
  // 早期版本 / 0.6.35 Ring3 C1/C2：提示词分层 env+habits + panel.tidy 激活提示
  //  - env/habits：`<workspace>/.superagent/prompts/{env,habits}.md`（默认种子/6KB 硬上限/归档只移不删）；
  // 秘书面+总管面激活注入一次（来源/更新时间/size 标注），之后 `agent/pre-step` 只在内容变化时补注
  //    ⇒「Lead 编辑后下回合生效」；DSH 版本变化 ⇒ 注入「需复核 env」提示。
  //  - 早期版本 R11-F：**总管面只注入 env**（habits 仅秘书面）；秘书面不变。
  // 两条路径都按面分流：本文件 `layerActivationBlock`（激活注入）+ `promptLayersPreStepFactory`（pre-step 补注），
  // 层选择单一来源 `prompt-layers.js#LAYER_ORDER_BY_SURFACE`。
  //  - 早期版本 R11-I：注入预算**估算器单源**
  //    `host/prompt-budget.js`；会话面激活期只读计量（超限 warn-only：trace + status/看板只读字段；
  // 不阻断、不截断内容）；测试期字节硬门见 `plugin/test/m87-早期版本-r11-fi.test.mjs`。
  //  - panel.tidy：秘书激活注入**一行**「请先盘点并在必要时 tidy」（内存 + state.panelTidy.promptedSessions 双去重）。
  //  - 里程碑：`runPromptLayersMilestone` 写标记 + 注入 lead 一行（幂等 key：cause+ref；插件不自动改内容）。
  // 全部 fail-soft：任何异常只 trace，不阻断会话面/派单/完成报告。
  // =========================================================================
  /** 分层快照（workspace 可解析才读；fail-soft ⇒ undefined）。 */
  app.promptLayerSnapshotOf = (agent) => {
    try {
      const workspace = app.resolveWorkspaceSyncOf(agent)
      if (typeof workspace !== 'string' || workspace === '') return undefined
      // 早期版本 Ring3 attempt4（B1 阻断修复｜口径 执行口径:139「读路径零写入」）：
      // 这里是**会话面激活注入点**（唯一的真实写点）⇒ 显式 seed:true 幂等写默认种子；
      // 看板 provider / superagent_status / agent/pre-step 全部只读（不创建 .superagent/）。
      // 早期版本 R1 V1：激活时再解析一次 probe 同源版本（apply 早期服务未就绪时补缓存，
      // 使 env 分层校验/注入块显示与 superagent_probe 相同的 host.dshVersion 与来源）。
      try { setDetectedRuntimeVersion(resolveRuntimeVersionOfContext(ctx)) } catch { /* fail-soft：读侧自带 fallback */ }
      return readLayersSnapshot(workspace, { seed: true })
    } catch (error) {
      trace(`prompt-layers snapshot failed: ${String(error)}`)
      return undefined
    }
  }
  /** 激活注入块（含来源/更新时间/size 标注；hash 供 pre-step 首回合去重）。 */
  app.layerActivationBlock = (agent, surface) => {
    try {
      const snapshot = app.promptLayerSnapshotOf(agent)
      if (snapshot === undefined) return undefined
      const block = formatLayerInjection(snapshot, { surface: surface === 'manager' ? 'manager' : 'secretary' })
      if (typeof block !== 'string' || block.trim() === '') return undefined
      return {
        block,
        hash: layerBlockHash(block),
        // 早期：有效层总量预算（settings `promptLayersBudgetBytes` 归一值）——供会话面预算计量/回显
        // 与 pre-step 共用同一读数（role 固定、face=role+layers 联动）。
        budgetBytes: Number.isInteger(snapshot.limits?.layersBudgetBytes) ? snapshot.limits.layersBudgetBytes : undefined,
        snapshot: { needsReview: snapshot.needsReview === true, validation: snapshot.validation, version: snapshot.version },
      }
    } catch (error) {
      trace(`prompt-layers activation block failed: ${String(error)}`)
      return undefined
    }
  }
  /** `agent/pre-step` 注入器（内容变化才注入；永不阻断回合）。 */
  app.promptLayersPreStepFactory = (agent, options = {}) => createPromptLayersPreStepHandler({
    resolveWorkspace: () => {
      try { return app.resolveWorkspaceSyncOf(agent) } catch { return undefined }
    },
    surface: options?.surface === 'manager' ? 'manager' : 'secretary',
    initialHash: typeof options?.initialHash === 'string' ? options.initialHash : undefined,
    trace,
    // 早期版本 R1：超预算守卫审计写 events.jsonl（`prompt-layers/budget-rejected`）。
    appendEvent,
    // 早期版本 R1 attempt2：超限一行告警经既有单一漏斗投 lead（失败 fail-soft）。
    injectLeadWarning: app.injectPromptBudgetWarningToLead,
  })
  /**
   * 早期版本 / 0.6.35 Ring3 C2 的「秘书激活一行 tidy 提示」——早期版本 R3  **下线**：
   * T1 规定面板整理「唯一自动触发=里程碑；⛔ 不再因会话激活/子代理通知触发」⇒ 激活注入整条停用
   * （覆盖：早期版本 C2 的激活提示不再注入；旧 `panel.tidy` board action / 视图保留供人工/兼容，非新管道）。
   * 保留本函数形状（session-face 注入面按返回空串处理 = 零注入），避免改动会话面契约。
   */
  app.tidyHintForActivation = (agent) => {
    void agent
    return ''
  }

  // 早期版本 / 0.6.38 Ring2：里程碑整理提示 runner（生产注入接线）。
  // 两层去重：同链 cause:ref marker（原语义不回归）+ 内容 hash/60s 短窗口合并（窗口末一条，带合并计数/来源链数）。
  // 早期版本 R1 [E9B]：注入目标走**注入寻址单一来源**（`resolveInjectionAddress`；receives cause/ref/sources[]）；
  // 窗口状态持久化 `state.promptLayersMilestoneDedupe`。
  app.runPromptLayersMilestone = createPromptLayersMilestoneRunner({
    withState,
    readState,
    appendEvent,
    injectToAgent: (sessionId, text) => teams.injectToAgent(ctx, sessionId, text),
    coldNotice: app.coldNotice,
    leadOf: (state, info) => app.resolveInjectionAddress({
      ...(isObject(info) ? info : {}),
      ...(isObject(state) ? { state } : {}),
    }),
    trace,
    now: () => new Date(),
  })

  /**
   * 早期版本 R1 attempt2：提示词层预算守卫一行告警投 lead。
   *
   * 复用里程碑 runner 的 `injectLeadLine`——**既有单一漏斗**（`resolveInjectionAddress` 解析本区 lead →
   * live→cold 回退），⛔ 不新造寻址/投递实现；失败 fail-soft（返回结构化结果，调用方只 trace）。
   */
  async function injectPromptBudgetWarningToLead(workspace, text, targetContext = {}) {
    try {
      let state
      try { state = await readState(workspace) } catch { state = undefined }
      return await app.runPromptLayersMilestone.injectLeadLine(workspace, state, text, isObject(targetContext) ? targetContext : {})
    } catch (error) {
      trace(`prompt-layers budget warning lead inject failed: ${String(error)}`)
      return { ok: false, code: 'inject-threw', sessionId: null }
    }
  }

  // G-P1-3：里程碑窗口 runner 的卸载销毁（清窗口 timer + closed）；
  // 卸载后窗口回调不再写 state / 注入 lead。
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => { try { app.runPromptLayersMilestone?.dispose?.() } catch { /* fail-soft */ } })
    }
  } catch (error) {
    trace(`prompt-layers runner dispose effect register failed: ${String(error).slice(0, 120)}`)
  }

  // 早期版本 / R2a：总管面 `superagent_report` 身份解析器（与执行者面并列、⛔ 不复用 worker 链；
  // `candidateWorkspacesForWorker` 为 apply 内函数声明（提升），此处引用安全）。
  app.resolveManagerIdentityForTool = createManagerReportIdentityResolver({
    candidateWorkspaces: app.candidateWorkspacesForWorker,
    readState,
    trace,
  })

  app.sessionFaceCore = {
    memory: app.memory,
    version: app.PLUGIN_VERSION,
    trace,
    resolveActiveWorkspace: app.resolveActiveWorkspace,
    // 早期版本 / R2a（用户批准方案 A）：总管面 own-registration `superagent_report` ——
    // 与执行者面同一 name/handler/定义（定义来源 `createWorkerTools`），handler 走同一 `onReport`
    // 但带 `fromManager:true` 标记 ⇒ 收尾门不停/不归档总管会话；⛔ 任务链入口/执行单元/执行者票由
    // `createManagerReportIdentityResolver` + `managerReportEligibilityOf` fail-closed。
    // 缺省不注入 ⇒ installManagerFace 不注册（旧装配/测试 zero-change）。
    managerReportTools: createWorkerTools({
      onReport: (ticketId, report, context) => app.onReport(ticketId, report, { ...(isObject(context) ? context : {}), fromManager: true }),
      resolveIdentity: (execution, hint) => app.resolveManagerIdentityForTool(execution, hint),
    }).filter((definition) => definition.name === 'superagent_report'),
    // 早期版本：per-workspace 项目公告（秘书面/总管面注入；公告缺失/逃逸 fail-soft）。
    announcementFor: app.announcementForSecretary,
    announcementForManager: app.announcementForManagerFace,
    // 早期版本：User 备注收件箱——秘书面激活时读取并清空（prompt 注入）+ 每回合 pre-step 注入。
    notesForActivation: app.notesForActivation,
    notesPreStepFactory: app.notesPreStepHandlerFactory,
    // 早期版本 R1 F15：`agent/pre-step` 消息来源中转标注（两面注册）。
    sourceMarkerPreStepFactory: app.sourceMarkerPreStepFactory,
    // 2026-12-04 无链总管提醒（授权文档 M2）：只装秘书面（lead）；⛔ 不进 watchdog/看板/用户通知。
    orphanManagersPreStepFactory: app.orphanManagersPreStepFactory,
    // 早期版本 Ring2 B7：长命令托管（登记幂等 + 注入 lead/root 一行；⛔ 不建执行器）。
    // 早期版本 B5：同一 longrunHost 能力注入秘书面（installSessionFace 条件注册同一工具）。
    longrunHost: (args, exec) => app.handleLongrunHost(args, exec),
    // 早期版本 Ring3 C1：env+habits 分层（激活注入块带来源/更新时间/size；pre-step 变更补注）。
    layerActivationBlock: app.layerActivationBlock,
    promptLayersPreStepFactory: app.promptLayersPreStepFactory,
    // 早期版本 Ring3 C2：秘书激活注入一行 tidy 提示（幂等去重；⛔ 不做 leadBrief 卡）。
    tidyHintForActivation: app.tidyHintForActivation,
    // C4（T-20261204-588，打回第 2 次 · 阻断 1）**秘书/lead 面捕获绑定的生产装配点**：
    // `session-face.js#installSessionFace` 读 `core.revertCaptureBindingOf(agent)`（可选注入；旧装配缺省 ⇒
    // 只 trace、不落盘）。票号口径：`state.leadSession.sessionId === 本会话` 或本会话所建链（owner/origin）的
    // **未归档活跃链**的 `ticketIds[cursor]`（当前环票）；取不到 ⇒ `null` ⇒ 本次不捕获（⛔ 拿会话名当票号）。
    revertCaptureBindingOf: createRevertCaptureBindingOf({ role: 'lead', trace }),
  }

  /** Inject the memory index + status into a main Session (best effort; M2.5 §3). */
  async function injectMemoryIndex(agent) {
    if (!app.memory) return false
    try {
      const workspace = resolveWorkspace(ctx, { agent })
      const got = await app.memory.onSessionStart(workspace)
      if (!got || got.ok === false || typeof got.text !== 'string') {
        trace(`memory inject skipped: ${got?.code ?? 'no-text'}`)
        return false
      }
      // 交接修复 A1：复用本注入面追加**交接卡入口一行**
      // （只 stat + 有界行数；异常/读失败 ⇒ 不加行，⛔ 阻断会话启动；⛔ 新注入点/⛔ 读全文/⛔ 改 state）。
      let injectText = got.text
      try {
        const cardLine = await handoverCardLineOf(workspace)
        if (typeof cardLine === 'string' && cardLine !== '') {
          injectText = injectText.trim() === '' ? cardLine : `${injectText}\n${cardLine}`
        }
      } catch (error) {
        trace(`handover card line skipped: ${String(error).slice(0, 120)}`)
      }
      const message = {
        id: `superagent:memory:${Date.now()}`,
        role: 'user',
        // 注入来源标记 + 统一 inject 信封（C-20261205-192 R1）：
        // 档案注入=代码自动注入（kind=activation；摘要独立一行，正文原样保留，⛔ 改档案首行结构）。
        content: [{
          type: 'text',
          text: decorateInjectText(injectText, {
            injectKind: 'activation',
            injectPtr: `${SUPERAGENT_DIR}/state.json`,
            summary: '会话启动档案注入',
          }),
        }],
        source: { kind: 'agent-message', form: 'relay' },
      }
      if (typeof agent.inject === 'function') agent.inject(message)
      else if (typeof agent.followup === 'function') agent.followup(message)
      trace(`memory injected revision=${got?.revision ?? '?'} drift=${got?.drift?.count ?? 0}`)
      // 早期版本 R3：旧索引（无受管「项目参考文档（必读）」标记）
      // 或新初始化种子缺该区 ⇒ 会话面初始化时 **fail-soft 刷新一次**（幂等；已带标记零写入；保留自定义区；
      // 失败不阻断会话面；⛔ 不改工具面/工具契约）。覆盖真实工作区既有旧索引 ⇒ 真机可见 H3 置顶区。
      void app.memory.ensureIndexReferenceSection(workspace).then((ensured) => {
        if (ensured?.ok === true && ensured.refreshed === true) trace(`memory index reference section seeded: ${ensured.reason ?? ''} ${ensured.path ?? ''}`)
        else if (ensured?.ok === false) trace(`memory index reference section skipped: ${ensured.code ?? 'unknown'}`)
      }).catch(() => {})
      return true
    } catch (error) {
      trace(`memory inject failed ${String(error)}`)
      return false
    }
  }

  /** Resolve the live main Agent for a Session id (needed by chain auto-advance). */
  async function resolveMainAgent(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const direct = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      if (direct) return direct
    } catch {
      /* fall through */
    }
    try {
      const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
      if (controller && typeof controller.resolveAgent === 'function') {
        const resolved = await controller.resolveAgent(sessionId)
        if (resolved && resolved.agent) return resolved.agent
      }
    } catch {
      /* unresolved */
    }
    return undefined
  }

  // 链驱动注入器：六个注入点（I1–I6）的投递/降级/幂等/证据。
  // 放在 startWorker/flow 之前创建（装饰安装/工具回调会间接引用它）。
  // 秘书会话解析由 driver 内置（链的 parentAssignmentTicketId → 任务链入口的 originSessionId），
  // 不在这里另接解析器（避免 workspace 解析不一致）。
  /**
   * 早期版本 R7-B2 / R2-14：workspaceRegistry 已归档 session 集合 provider
   * **单一来源**（host/workspace-registry.js#archivedSessionIdsOfCtx）。
   * 语义统一：**不可得 ⇒ undefined**（⛔ 不再回落空集，避免把「不可得」当「无归档」）；
   * 需要数组本位的旧路径在调用点显式 `?? []`（行为与旧「缺失 ⇒ 空集」逐字一致）。
   */
  app.archivedSessionIdsOf = () => archivedSessionIdsOfCtx(ctx)
  /**
   * 早期版本 R8：
   * **lead 定向通知目标统一解析（生产接线）**——因果来源会话优先：
   *   ① 记录/事件自带来源（`scope.createdBy` / `originSessionId` / `callerSessionId` 等，须为有效 lead）；
   *   ② 链/票归属：`chain.ownerSessionId` → `ticket.originSessionId`（执行单元 origin 为总管会话时被账本过滤）；
   *   ③ scope 归属：`scope.leadSessionId`（失效 ⇒ 其绑定链 ownerSessionId）；
   *   ④ 无来源/机制类：创建/开启时记录来源会话（watchdog 等沿用既有 `by` 记录）；仍无归属 ⇒
   *      **结构化 fail-closed**（`code`+`nextActions`；R1/T-20261205-676 已删除工作区 lead 单例回退）。
   * 单一实现=`host/notification-address.js`（复用 injection-address 的账本过滤/已归档排除）。
   * @param {string} workspace
   * @param {object} [state] 已读 state 快照（缺省现读；坏 ⇒ fail-closed）
   * @param {object} [context] `{ticketId, chainId, scopeId, scopeLeadSessionId, scopeChainIds, originSessionIds?}`
   * @returns {Promise<object>} `{ok, sessionId, source, resolvedVia, fallbackReason, code, considered}`
   */
  async function resolveLeadNotificationTargetOf(workspace, state, context = {}) {
    let doc = isObject(state) ? state : undefined
    if (!isObject(doc)) {
      try { doc = await readState(workspace) } catch (error) {
        // 早期版本 / v1 兼容退役 R2：通知寻址保留 schema code（⛔ 不静默降级成 no-state/空目标）。
        if (isSchemaVersionGateError(error)) {
          return {
            ok: false,
            sessionId: '',
            source: '',
            resolvedVia: 'none',
            code: error.code,
            message: error.message,
            ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
            ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
            schemaVersion: error.schemaVersion ?? null,
            reason: error.reason ?? null,
            considered: [],
          }
        }
        doc = undefined
      }
    }
    if (!isObject(doc)) return { ok: false, sessionId: '', source: '', resolvedVia: 'none', code: 'no-state', considered: [] }
    const resolved = await resolveNotificationTargetOf(
      doc,
      {
        workspace,
        ...(isObject(context) ? context : {}),
        archivedSessionIds: app.archivedSessionIdsOf(),
      },
    )
    // 早期版本 R8b（收敛版）：**可追踪审计**——同一 state/上下文跑一次统一回溯解析
    // （`traceOriginSession`；⛔ 不改既有目标选择语义/来源标签），结果作为 tracePath/objectRefs 留痕：
    //  - origin 命中 ⇒ traceResolvedVia=完整回溯路径终跳（chainOwner/ticketOrigin/...）；
    //  - 未命中 ⇒ 可见 `legacyFallback`/`none`（事件由调用方带 resolvedVia 落痕）。
    let traced = { ok: false, sessionId: '', code: 'not-traced', tracePath: '', objectRefs: { chainId: null, ticketId: null, scopeId: null }, resolvedVia: 'none', considered: [] }
    try {
      traced = traceOriginSession(doc, isObject(context) ? context : {}, {
        archivedSessionIds: app.archivedSessionIdsOf(),
      })
    } catch {
      /* trace 是审计增强，不阻断既有解析 */
    }
    return {
      ...resolved,
      tracePath: typeof traced.tracePath === 'string' ? traced.tracePath : '',
      objectRefs: isObject(traced.objectRefs) ? traced.objectRefs : { chainId: null, ticketId: null, scopeId: null },
      trace: {
        ok: traced.ok === true,
        sessionId: traced.sessionId ?? '',
        code: traced.code ?? null,
        resolvedVia: traced.resolvedVia ?? 'none',
      },
      traceResolvedVia: traced.ok === true
        ? traced.resolvedVia
        : (resolved?.ok === true ? 'legacyFallback' : 'none'),
    }
  }
  /** 当前 DSH 子代理树成员（手动 includeOrphans 盘点用；只读；默认只报告不归档）。 */
  app.orphanAgentsOf = () => {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const rows = agents && typeof agents.list === 'function' ? agents.list() : []
      return rows
        .map((agent) => {
          const header = agent?.session?.header
          const sessionId = typeof header?.id === 'string' ? header.id : ''
          if (sessionId === '') return undefined
          if (sessionId.startsWith('worker-') || sessionId.startsWith('manager-')) return undefined
          const name = typeof agent?.name === 'string' ? agent.name : sessionId
          return { sessionId, name, status: typeof agent?.status === 'string' ? agent.status : 'unknown' }
        })
        .filter(isObject)
    } catch {
      return []
    }
  }
  /**
   * 早期版本 C3：误归档**工具化恢复**
   * （DSH `workspaceRegistry.unarchiveSession` 可用时）。不可用 ⇒ 结构化 `unarchive-unavailable`，
   * 由 watchdog `manager-archived` critical 告警 + 强轮换接管兜底（不再只表现旧回合 blocked）。
   */
  async function recoverArchivedSession(workspace, sessionId) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '') return { ok: false, code: 'bad-session', message: 'recoverSessionId 不能为空' }
    let registry
    try { registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined } catch { registry = undefined }
    const unarchive = registry !== null && registry !== undefined && typeof registry.unarchiveSession === 'function'
      ? (sessionIdArg) => registry.unarchiveSession(sessionIdArg)
      : undefined
    if (typeof unarchive !== 'function') {
      return {
        ok: false,
        code: 'unarchive-unavailable',
        sessionId: id,
        message: 'workspaceRegistry.unarchiveSession 不可用（DSH 未暴露/版本不支持）⇒ 走 P0-C 兜底：已由 watchdog 发 manager-archived critical 告警 + 强轮换接管（新建总管后重派该票）',
        limits: AGENT_CLEANUP_LIMITS_NOTE,
      }
    }
    try {
      await unarchive(id)
    } catch (error) {
      const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'unarchive-failed'
      trace(`manager recover failed ${id}: ${code} ${String(error)}`)
      return { ok: false, code, sessionId: id, message: String(error).slice(0, 300) }
    }
    trace(`manager recover ok ${id} （unarchived；补装总管面 + 补派 queued 票）`)
    try { await appendEvent(workspace, { kind: 'manager/unarchived', sessionId: id, at: new Date().toISOString() }) } catch { /* best-effort */ }
    let face
    // 早期环14（N）：误归档恢复（manual-recover）也属「恢复路径」⇒ 经单源入口补装；失败可见。
    try { face = await app.ensureManagerFace({ sessionId: id, reason: 'manual-recover', workspace }) } catch { face = undefined }
    let dispatched
    try { dispatched = await app.dispatchQueuedManagerTicketsFor(id, { reason: 'manager-recovered' }) } catch { dispatched = undefined }
    return {
      ok: true,
      recovered: true,
      code: 'recovered',
      sessionId: id,
      face: isObject(face) ? { ok: face.ok === true, code: face.code ?? null } : null,
      dispatch: isObject(dispatched) ? { matched: dispatched.matched ?? 0, assigned: dispatched.assigned ?? 0 } : null,
      note: '已从归档恢复；已尝试补装总管面并补派 queued 排链票（看板/事件 manager/unarchived 可查）',
    }
  }

  /**
   * C8b（T-20261205-605）：**当前环 KEEP 的 `revertState` 输入**——把账本里「正在运行的链 + 未收口的在飞环」
   * 显式交给回退点保留面。
   *
   * 为什么必须在生产层做：`revert-retention.js#isCurrentRevertRing` 三条判据里有两条只能靠调用方传入
   * （① `ringKey ∈ openRingKeys` 显式点名；③ `chainId ∈ currentChainIds` **且**未收口），第三条
   * （② 环写者锁 `captureLock` 新鲜）是纯看磁盘的结构判据。C7 只做到模块层，`revertState` 缺省 `{}`
   * ⇒ 生产上「正在运行那一环的 pre/post 永不清理」实际不成立（C8-a2 实测：本文件零 `revertState`）。
   *
   * 口径（⛔ 扩大范围、⛔ 新增账本键/账本文件、⛔ 空数组占位）：
   * - 本函数**只读**账本（`readStateFn`）⇒ 只产出三个数组；⛔ 不写 state / events / `.superagent/revert/`；
   * - 「运行中链」= `fromChainStatus(chain)` 落活跃态（单源 `status-normalize.js#isActiveStatus`：
   *   queued/running/paused/needs_you；末态 done/stopped/abandoned 一律不列）；
   * - 「开环」= 运行中链的当前环票 `ticketIds[cursor]`（与 `revert-ring.js#anchorRevertRingSync` 同派生），
   *   键 = `ringKeyOfRing(chainId, cursor+1)`（与 `revertUnitOf` 同键）；该票**仍在飞**才列（票行缺失或已终局 ⇒
   *   不列：`isCurrentRevertRing` 对已收口单元本就不保护，列进去只会让报告误称「KEEP 生效」）；
   * - 无链在飞票（不经链直接派给执行者的票）⇒ 票单元键 `ringKeyOfTicketUnit(ticketId)`（同 `revertUnitOf`）；
   * - 永不抛：读不到账本/结构异常 ⇒ `{ok:false, code, openRingKeys:[], currentChainIds:[]}`（fail-soft：保留面照跑，
   *   只是没有显式 KEEP；② 环写者锁新鲜那条结构性判据仍生效）。
   *
   * @param {(workspace:string)=>Promise<object>} readStateFn 账本读取（生产=`storage.js#readState`；测试可注入）
   * @param {string} workspace
   * @returns {Promise<{ok:boolean, code?:string, message?:string, runChainIds:string[],
   *          currentChainIds:string[], openRingKeys:string[]}>}
   */
  async function revertCurrentRingStateOf(readStateFn, workspace) {
    const empty = { ok: false, runChainIds: [], currentChainIds: [], openRingKeys: [] }
    try {
      if (typeof readStateFn !== 'function') return { ...empty, code: 'no-read-state' }
      const target = typeof workspace === 'string' ? workspace.trim() : ''
      if (target === '') return { ...empty, code: 'no-workspace' }
      const state = await readStateFn(target)
      if (!isObject(state)) return { ...empty, code: 'invalid-state' }
      const ticketTable = isObject(state.tickets) ? state.tickets : {}
      const chainTable = isObject(state.chains) ? state.chains : {}
      const runChainIds = []
      const openRingKeys = []
      for (const [chainId, chain] of Object.entries(chainTable)) {
        if (chainId === '' || !isObject(chain)) continue
        if (isActiveStatus(fromChainStatus(chain)) !== true) continue
        runChainIds.push(chainId)
        const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
        const cursor = Number.isInteger(chain.cursor) && chain.cursor >= 0 ? chain.cursor : 0
        const currentTicketId = typeof ticketIds[cursor] === 'string' ? ticketIds[cursor].trim() : ''
        if (currentTicketId === '') continue
        const liveTicket = isObject(ticketTable[currentTicketId]) ? ticketTable[currentTicketId] : null
        if (liveTicket === null || isActiveStatus(fromTicketStatus(liveTicket.status)) !== true) continue
        const ringKey = ringKeyOfRing(chainId, cursor + 1)
        if (ringKey !== '') openRingKeys.push(ringKey)
      }
      for (const [ticketId, ticket] of Object.entries(ticketTable)) {
        if (ticketId === '' || !isObject(ticket)) continue
        const chainId = typeof ticket.chainId === 'string' ? ticket.chainId.trim() : ''
        if (chainId !== '') continue
        if (isActiveStatus(fromTicketStatus(ticket.status)) !== true) continue
        const ringKey = ringKeyOfTicketUnit(ticketId)
        if (ringKey !== '') openRingKeys.push(ringKey)
      }
      const dedupe = (rows) => [...new Set(rows.filter((row) => typeof row === 'string' && row !== ''))]
      const ids = dedupe(runChainIds)
      return {
        ok: true,
        runChainIds: ids,
        // 同一集合：`currentChainIds` 的作用是「在跑链里**未收口**的单元也算当前环」，与 openRingKeys 互补（⛔ 两份口径）。
        currentChainIds: ids,
        openRingKeys: dedupe(openRingKeys),
      }
    } catch (error) {
      return { ...empty, code: 'read-failed', message: error instanceof Error ? error.message : String(error) }
    }
  }

  /**
   * 早期版本 R3：
   * **里程碑触发**的「面板统一整理固定管道 + 产物两阶段清理」执行体（人工入口=`board action panel.organize`）。
   *
   * 单一触发面（⛔ 不新造触发器、⛔ 无每日定时器、⛔ 不因会话激活/子代理通知触发）：
   *  - 链终态：`cleanupManagerChain`（createFlowCore；既有里程碑点）→ cause=`chain-terminal` ref=chainId；
   *  - 批次收口：顶层执行单元终态 `reportCompletion`（既有里程碑点）→ cause=`batch-close` ref=ticketId；
   *    ⛔ `convertedToChain` 任务链入口不触发（attempt2 §4-2：其产物由 chain-terminal 统一整理，避免同刻双跑）；
   *  - 安装门结算：`resumeScope` 成功清 gate（本文件 wrapper）→ cause=`install-gate-settled` ref=chainId；
   *  - 人工：用户显式说「整理面板」→ board action `panel.organize`（trigger=manual，属用户指令非自动触发）。
   *
   * 管道/重判/保护（Q1 最小保护）在 `host/panel-organize.js`；两阶段产物清理在 `host/artifact-retention.js`；
   * 本函数只做**依赖接线**（账本归档=既有 superagent_archive 语义；会话 trash→purge 已于 O5-R2（用户裁定 Q3=A）下线）。
   * attempt2 [审阅阻断项]：scope 重判/归档=生产派生 closureReady（源文档预读+事务内复算）；派生走
   * `deriveScopeView` 单一算法（历史：早期版本 dual-read 按 `schemaVersion>=2` 读 `items[].state`；早期版本 / v1 兼容退役
   * R2 起生产 ctx 恒为 v2——读侧 v1 已 fail-closed，旧派生仅供迁移脚本内部；⛔ 不另读/不双写）。
   * 永不抛（fail-soft：任何异常只 trace/返回 ok:false，不影响里程碑主流程）。
   */
  async function runMilestoneOrganize(input = {}) {
    const workspace = typeof input.workspace === 'string' ? input.workspace : ''
    if (workspace === '') return { ok: false, code: 'no-workspace' }
    const trigger = typeof input.trigger === 'string' && input.trigger !== '' ? input.trigger : 'manual'
    const cause = typeof input.cause === 'string' && input.cause !== '' ? input.cause : trigger
    const ref = typeof input.ref === 'string' ? input.ref : ''
    const dryRun = input.dryRun === true
    const force = input.force === true
    // 有效产物保留天数（settings.artifactRetentionDays；缺省 30）。非法存储值 ⇒ invalid ⇒ 删除类步骤 fail-closed。
    let settings = {}
    let ignored = []
    try {
      const loaded = await loadWorkspaceSettings(workspace)
      if (loaded.ok === true) {
        settings = isObject(loaded.settings) ? loaded.settings : {}
        ignored = Array.isArray(loaded.ignored) ? loaded.ignored : []
      }
    } catch { /* fail-soft：读不到设置 ⇒ 默认 30 */ }
    const retention = resolveArtifactRetentionDays(settings, ignored)
    // 早期版本 R9/H2 [R4-07]：archiveDir 由**调用方**按 settings 归一后传给 artifact-retention
    // （单源归一 = archive-store.archiveSettingsOf；缺省 DEFAULT_ARCHIVE_DIR；⛔ 模块内不再硬编码目录名）。
    const archiveDir = archiveSettingsOf(settings).archiveDir
    // C8b（T-20261205-605）：**当前环 KEEP** 的 `revertState` 输入从账本现取（只读；见 `revertCurrentRingStateOf`）。
    // ⛔ 不传 `{}`/空数组冒充：读不到就如实 `ok:false` + trace，并把 `revertState` 一并置失败态（报告可见）。
    const revertCurrent = await revertCurrentRingStateOf(readState, workspace)
    if (revertCurrent.ok !== true) {
      try { trace?.(`revert-current-ring unavailable code=${revertCurrent.code ?? '-'}（保留面照跑；无显式 KEEP）`) } catch { /* 诊断不得影响里程碑 */ }
    }
    const revertState = {
      ok: revertCurrent.ok === true,
      ...(revertCurrent.ok === true ? {} : { code: revertCurrent.code ?? 'unavailable' }),
      openRingKeys: Array.isArray(revertCurrent.openRingKeys) ? revertCurrent.openRingKeys : [],
      currentChainIds: Array.isArray(revertCurrent.currentChainIds) ? revertCurrent.currentChainIds : [],
    }
    const organizerDeps = {
      readState,
      withState,
      appendEvent,
      trace,
      fileProbe: createFileProbe(workspace),
      // ① 账本行 / ⑥ events 行：早期环 W [Q15] **满 retentionDays 直接真删**（取代旧 ledger/events 归档=只移不删）。
      // 保留天数统一 = settings.artifactRetentionDays 解析值（retention.days；非法 ⇒ 步骤 fail-closed 跳过）。
      // 删前 manifest 落 `.superagent/归档/<date>/purge-manifest-*.json` + 事件 `retention/purge`；fail-soft。
      runLedgerPurge: async ({ workspace: target, dryRun: apply, retentionDays, trigger: purgeTrigger, milestoneKey }) => runLedgerPurge({
        workspace: target,
        dryRun: apply,
        retentionDays: Number.isInteger(retentionDays) ? retentionDays : retention.days,
        trigger: purgeTrigger,
        milestoneKey,
        deps: { readState, withState, appendEvent, trace },
      }),
      runEventsPurge: async ({ workspace: target, dryRun: apply, retentionDays, trigger: purgeTrigger, milestoneKey }) => runEventsPurge({
        workspace: target,
        dryRun: apply,
        retentionDays: Number.isInteger(retentionDays) ? retentionDays : retention.days,
        trigger: purgeTrigger,
        milestoneKey,
        deps: { readState, appendEvent, trace },
      }),
      // ③ agent 退役：复用既有 cleanupAgents；**Q1 最小保护**=运行中链 chain.managers[] 全部排除
      //   （真实 stale 退役是否发生仍按 settings.managerRotation 既有策略；⛔ 不越权改策略）。
      retireAgents: async ({ workspace: target, dryRun: apply, protectedSessionIds }) => app.runAgentCleanup({
        workspace: target,
        dryRun: apply,
        cause: 'milestone-organize',
        ...(Array.isArray(protectedSessionIds) && protectedSessionIds.length > 0 ? { protectedSessionIds } : {}),
      }),
      // ④（原会话 trash→purge）已于 O5-R2（Q3=A）下线：本 deps 不再提供 sessionTrashPurge（插件不再自动搬/删会话）。
      // ⑤ scope 归档：**生产派生 closureReady**（`deriveScopeView`；早期版本 / F9-B R3 dual-read：v2 账本读
      //   `items[].state`、v1/缺失回退旧派生 ⇒ ⛔ 不另读/不双写；R-2 旧「不读」表述已统一）
      // 且未归档；复用 scope_archive 语义（事务内复算门禁；源文档预读=panel-organize readScopeSourcesOf）。
      archiveScopes: async ({ workspace: target, scopeIds, cause: scopeCause, scopeSources }) => app.runOrganizeScopeArchive({
        workspace: target,
        scopeIds,
        cause: scopeCause,
        ...(isObject(scopeSources) ? { scopeSources } : {}),
      }),
      // ⑦ 产物两阶段清理（C1–C4）：会话面已按 O5-R2 排除（插件不再自动清理会话）⇒ 此处不接 sessionArtifacts。
      // 早期版本 R3 [H5]：同一里程碑机制接 memory 过期内容自动按天切片归档（注入 MemoryService.autoArchive；
      //    ⛔ 不另造第二套清理机制；只移不删、无删除路径；dryRun 传参由管道统一）。
      runArtifactPurge: async (params) => runArtifactRetention({
        workspace: params.workspace,
        // 早期版本 R9/H2 [R4-07]：archiveDir 由本调用方按 settings 归一后传入（单源=archive-store.archiveSettingsOf）。
        archiveDir,
        dryRun: params.dryRun,
        retentionDays: params.retentionDays,
        trigger: params.trigger,
        milestoneKey: params.milestoneKey,
        deps: {
          readState,
          withState,
          appendEvent,
          trace,
          // C7（T-20261204-595）：回退点保留面的总容量上限（唯一新键 `revertCapacityMb`；缺省 500MB）
          // 由本调用方按 settings 传入（与 archiveDir 同口径：本模块⛔ 自读 settings、⛔ 自读账本）。
          settings,
          // C8b（T-20261205-605）：当前环 KEEP —— 运行中链集合（`currentChainIds`）+ 在飞环键（`openRingKeys`）。
          // 生产层唯一落点：本 deps 逐字传给 `runArtifactRetention`（→ `scanArtifactFaces` → `planRevertRetentionOf`）。
          revertState,
          memoryArchive: async ({ workspace: target, dryRun: apply, retentionDays, trigger, milestoneKey, now }) => {
            if (app.memory === undefined || app.memory === null || typeof app.memory.autoArchive !== 'function') {
              return { ok: false, code: 'memory-unavailable' }
            }
            try {
              return await app.memory.autoArchive(target, { now, retentionDays, trigger, milestoneKey, dryRun: apply })
            } catch (error) {
              return { ok: false, code: 'memory-archive-failed', message: error instanceof Error ? error.message : String(error) }
            }
          },
        },
      }),
      // ⑧ 早期环 V：excluded scope 项满 30 天**真删**（复用同一里程碑管道 +
      // 同一 retentionDays；删除前 manifest 快照 + 事件 scope/item-purged；⛔ 不新建 timer/settings 键）。
      purgeExcludedScopes: async ({ workspace: target, dryRun: apply, retentionDays, trigger: purgeTrigger, milestoneKey }) => runScopeItemPurge({
        workspace: target,
        dryRun: apply,
        retentionDays,
        trigger: purgeTrigger,
        milestoneKey,
        deps: { readState, withState, appendEvent, trace },
      }),
      transitionTicket: (state, ticket, status, patch) => tickets.transition(state, ticket, status, patch),
      stopChain: (state, chainId, reason) => chains.stopChain(state, chainId, reason),
    }
    const result = await runPanelOrganize({
      workspace,
      trigger,
      cause,
      ref,
      dryRun,
      force,
      settings,
      ignored,
      now: new Date(),
      deps: organizerDeps,
    })
    if (isObject(result)) {
      result.retentionDays = retention.days
      result.retentionInvalid = retention.invalid === true
      result.retentionReason = retention.reason ?? null
      // C8b：本轮「当前环 KEEP」实际输入（如实回报；`ok:false` ⇒ 无显式 KEEP，仅靠环写者锁新鲜那条结构性判据）。
      result.revertState = revertState
    }
    return result
  }

  /**
   * 早期版本 R3：scope 归档（**生产派生 closureReady** 且未归档；事务内复算；审计 scope/updated）。
   * attempt2 [审阅阻断项修复]：门禁改用 `deriveScopeView` 派生 closureReady（源文档预读注入）；该派生是
   * 唯一状态算法（早期版本 / v1 兼容退役 R2 起：生产 ctx 恒为 v2——读侧 v1 已 fail-closed；旧派生仅供迁移
   * 脚本内部；⛔ 不另读/不双写）。
   * 复用 `superagent_scope_archive` 语义（归档=标记隐藏，⛔ 不删项/不删票；幂等）。
   */
  async function runOrganizeScopeArchive(input = {}) {
    const workspace = typeof input.workspace === 'string' ? input.workspace : ''
    const scopeIds = Array.isArray(input.scopeIds) ? input.scopeIds.filter((id) => typeof id === 'string' && id !== '') : []
    const result = { ok: true, archived: 0, skipped: 0, ids: [], notClosed: [] }
    if (workspace === '' || scopeIds.length === 0) return result
    try {
      const at = new Date().toISOString()
      const stateBefore = await readState(workspace)
      // 源文档预读在事务外（与生产 superagent_scope_archive 同口径）；事务内只做同步派生复算。
      const sources = isObject(input.scopeSources)
        ? input.scopeSources
        : await readScopeSourcesOf(workspace, stateBefore, { onlyIds: scopeIds })
      const outcomes = await withState(workspace, (state) => {
        const rows = []
        for (const id of scopeIds) {
          const row = applyScopeArchiveToState(state, id, { at, sources })
          rows.push({ id, ...row })
        }
        return rows
      })
      const archived = (Array.isArray(outcomes) ? outcomes : []).filter((row) => isObject(row) && row.ok === true && row.changed === true)
      const notClosed = (Array.isArray(outcomes) ? outcomes : []).filter((row) => isObject(row) && row.ok !== true)
      result.archived = archived.length
      result.ids = archived.map((row) => row.id)
      result.notClosed = notClosed.slice(0, 50).map((row) => ({ id: row.id, code: row.code ?? null, closureReady: row.closureReady === true }))
      result.skipped = scopeIds.length - result.archived
      for (const id of result.ids) {
        try {
          await appendEvent(workspace, {
            kind: scopes.SCOPE_EVENTS.UPDATED,
            at,
            scopeId: id,
            archived: true,
            archivedBy: 'panel-organize',
            changed: ['archived'],
            closureReady: true,
            derivation: 'deriveScopeView',
            source: 'panel.organize',
          })
        } catch { /* 审计 best-effort */ }
      }
      // 早期版本 D2-R2（P3 ⑤）：scope 完成 ⇒ 按映射清理该任务全部相关上下文（dryRun 默认；fail-soft）。
      for (const id of result.ids) {
        try { await app.runContextMilestoneCleanup({ workspace, scopeId: id, trigger: 'scope-archive' }) } catch { /* fail-soft */ }
      }
      return result
    } catch (error) {
      trace(`organize scope archive failed (fail-soft): ${String(error)}`)
      return { ...result, ok: false, code: 'scope-archive-failed', message: String(error) }
    }
  }

  /**
   * 早期版本 D2-R2（P3 ⑤ 里程碑清理）：
   * 任务/链/scope 完成 ⇒ 按映射表（`.superagent/context-tasks.json`）把该任务**全部**相关上下文
   * （A 档/全量档/相关 rounds/会话内可归属块标注）归档 + manifest 审计；⛔ 留半截（文件不齐 ⇒ fail-loud 不执行）。
   *
   * 接线（既有里程碑点，⛔ 不新建 timer/注入点）：
   *  - 链终态 `cleanupManagerChain`（chain-terminal）
   *  - scope 归档（工具 `superagent_scope_archive` 成功 / 里程碑面板整理 runOrganizeScopeArchive）
   *  - 顶层执行单元终态 `reportCompletion`（ticket-terminal；环级执行单元不触发）
   *
   * 安全边界：**默认 dryRun**（映射表 config.cleanup.mode；默认 'dry-run'）；apply 只移动到
   * `.superagent/归档/**`（由 W 环统一保留期 30 天真删口径回收），⛔ 本函数不真删。
   * 无归属 rounds 永不进清理清单（M 压缩 3 轮/3h 时间地板保护）。fail-soft：任何异常只 trace，不影响链终态/报告。
   *
   * T-20261205-612：入口处**先**跑索引表孤儿条目清理（`pruneContextTaskOrphans`）——同一条既有里程碑路径，
   * ⛔ 新 timer、⛔ 挂 `config.cleanup.enabled` 门内（现盘该值为 false ⇒ 挂进去会被连带挡住）。
   * fail-soft：抛错只 trace，⛔ 阻断下面的 ctx 文件清理；同一里程碑（同 trigger/同 scope/同链/同票）只跑一次
   * （prune 本身幂等，二次调用就是 changed=false 零写盘，这里只是省掉重复读 13MB state）。
   * @param {{workspace:string, trigger?:string, chainId?:string, scopeId?:string, ticketId?:string, dryRun?:boolean}} input
   * @returns {Promise<object>}
   */
  async function runContextMilestoneCleanup(input = {}) {
    const trigger = typeof input?.trigger === 'string' && input.trigger !== '' ? input.trigger : 'milestone'
    // 索引表条目清理（T-20261205-612）：既有里程碑路径上顺手跑，同里程碑去重；fail-soft。
    if (contextTaskPruneOnce.has(input)) {
      trace(`context-tasks prune ${trigger}: skipped (same milestone already pruned this process)`)
    } else {
      try {
        const pruned = await contextExportModule.pruneContextTaskOrphans(
          typeof input?.workspace === 'string' ? input.workspace : '',
          {
            readState: typeof readState === 'function' ? readState : undefined,
            trace: (line) => trace(String(line)),
          },
        )
        contextTaskPruneOnce.add(input)
        if (pruned?.ok !== true) trace(`context-tasks prune ${trigger}: skipped (fail-soft) code=${pruned?.code ?? 'undecidable'}`)
      } catch (error) {
        contextTaskPruneOnce.add(input)
        trace(`context-tasks prune ${trigger} failed (fail-soft): ${String(error)}`)
      }
    }
    try {
      const workspace = typeof input?.workspace === 'string' ? input.workspace : ''
      if (workspace === '') return { ok: false, code: 'no-workspace' }
      if (typeof readState !== 'function') return { ok: false, code: 'no-read-state' }
      const state = await readState(workspace)
      const loadedSettings = typeof loadWorkspaceSettings === 'function' ? await loadWorkspaceSettings(workspace) : undefined
      const settings = loadedSettings?.ok === true && isObject(loadedSettings.settings) ? loadedSettings.settings : {}
      const archiveDir = archiveSettingsOf(settings).archiveDir
      const plan = contextExportModule.planContextCleanup({
        workspace,
        state,
        trigger,
        ...(typeof input?.chainId === 'string' && input.chainId !== '' ? { chainId: input.chainId } : {}),
        ...(typeof input?.scopeId === 'string' && input.scopeId !== '' ? { scopeId: input.scopeId } : {}),
        ...(typeof input?.ticketId === 'string' && input.ticketId !== '' ? { ticketId: input.ticketId } : {}),
      })
      if (plan.ok !== true) {
        trace(`context cleanup ${trigger}: plan failed (fail-soft) code=${plan.code ?? '?'}`)
        return plan
      }
      if (plan.totals.candidates === 0) {
        trace(`context cleanup ${trigger}: no matched tasks（无已完成任务映射/无导出档案）`)
        return { ok: true, skipped: 'no-candidates', trigger, dryRun: plan.dryRun, totals: plan.totals }
      }
      const dryRun = typeof input?.dryRun === 'boolean' ? input.dryRun : plan.dryRun
      const run = contextExportModule.runContextCleanup({
        workspace,
        state,
        plan,
        archiveDir,
        dryRun,
        trigger,
        deps: {
          appendEvent: typeof appendEvent === 'function' ? appendEvent : undefined,
          trace: (line) => trace(String(line)),
        },
      })
      trace(`context cleanup ${trigger}: dryRun=${run.dryRun === true} tasks=${run.totals?.tasks ?? 0} files=${run.totals?.files ?? 0} errors=${Array.isArray(run.errors) ? run.errors.length : 0}`)
      return run
    } catch (error) {
      trace(`context cleanup ${trigger} failed (fail-soft): ${String(error)}`)
      return { ok: false, code: 'internal', message: String(error) }
    }
  }

  /**
   * 早期版本：子代理归档/退役（里程碑自动 & 手动工具 & 看板 action 共用）。
   * ⛔ 只归档不删除；幂等；fail-soft；结果写 events + state.lastAgentCleanup（看板可见）。
   */
  async function runAgentCleanup(input = {}) {
    const workspace = typeof input.workspace === 'string' ? input.workspace : ''
    if (workspace === '') return { ok: false, code: 'no-workspace' }
    // 早期版本 C3：工具化恢复分支（superagent_agent_cleanup({recoverSessionId})）。
    const recoverSessionId = typeof input.recoverSessionId === 'string' ? input.recoverSessionId.trim() : ''
    if (recoverSessionId !== '') return await app.recoverArchivedSession(workspace, recoverSessionId)
    const dryRun = input.dryRun !== false
    const cause = typeof input.cause === 'string' ? input.cause : 'manual'
    // 早期版本 / 0.6.31 Ring1 [E]：旧总管（stale manager）候选——
    //  - 手工工具：默认盘点（includeStaleManagers 默认 true；dryRun 默认 true ⇒ 不写）；
    //  - 里程碑自动：**仅 per-chain 轮换模式**归档（reuse 绝不自动）；settings 读不到 ⇒ 保守不归档。
    const includeStaleManagers = input.includeStaleManagers !== undefined
      ? input.includeStaleManagers === true
      : await shouldAutoArchiveStaleManagers({ cause, workspace, readManagerRotation: app.readManagerRotationMode })
    if (cause !== 'manual') trace(`agent cleanup ${cause}: staleManagers=${includeStaleManagers ? 'included' : 'excluded'}`)
    const result = await cleanupAgents({
      workspace,
      dryRun,
      includeOrphans: input.includeOrphans === true,
      includeStaleManagers,
      // 早期版本 R3：整理管道注入「运行中链 chain.managers[] 永不退役」保护清单
      // （stale 退役 skipReason=`protected-chain-manager`；R4 Q1 完整修复前的保护调用）。
      ...(Array.isArray(input.protectedSessionIds) && input.protectedSessionIds.length > 0
        ? { protectedSessionIds: input.protectedSessionIds.filter((id) => typeof id === 'string' && id !== '') }
        : {}),
      reason: typeof input.reason === 'string' ? input.reason : undefined,
      deps: {
        readState,
        appendEvent,
        trace,
        // 早期版本 / 0.6.41 环5 R5-A：L1 事件只写
        // registryHash+计数+内容存储指针（全表按 hash 存 `.superagent/registry-cache/` 一份；
        // `registryKept` 等由 rows 按 reason 派生）；写路径回退开关=agents-cleanup 的
        // `REGISTRY_EVENT_COMPACT_ENABLED`（false ⇒ 旧三写格式）。
        registryEventCompaction: true,
        archiveSession: async (sessionId, options) => {
          const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
          if (!registry || typeof registry.archiveSession !== 'function') {
            const error = new Error('workspaceRegistry.archiveSession unavailable')
            error.code = 'archive-unavailable'
            throw error
          }
          return registry.archiveSession(sessionId, options)
        },
        archivedSessionIds: app.archivedSessionIdsOf,
        readArchiveSeeds: (ws) => readArchivedWorkerSeeds(ws),
        orphansProvider: app.orphanAgentsOf,
        // 早期版本 C1：会话真实归属工作区（live header.cwd → projcache 只读；读不到 ⇒ unknown 保守跳过归档）。
        sessionWorkspaceOf: (sessionId) => app.candidateWorkspaceOf(sessionId),
        // 早期版本 C1：跨区污染行清洗走正常写入路径（withState + managers.removeManager；⛔ 不手改 state）。
        withState,
        removeManagerRow: (state, sessionId) => managers.removeManager(state, sessionId),
        // 早期版本 C2：进程内会话活动时间（刚活动过的总管不归档）。
        activityMsOf: (sessionId) => {
          try { return app.sessionActivityMs.get(sessionId) } catch { return undefined }
        },
      },
    })
    if (result?.ok === true && dryRun !== true) {
      try {
        await withState(workspace, (state) => {
          state.lastAgentCleanup = {
            at: new Date().toISOString(),
            archived: result.archived ?? 0,
            skipped: result.skipped ?? 0,
            failed: result.failed ?? 0,
            // 早期版本 [E]：旧总管归档分列（审计可见）。
            archivedStale: result.archivedStale ?? [],
            // 早期版本 C1/C2：保护跳过判定依据 + 跨区污染行清洗（审计可见）。
            staleManagersSkipped: Array.isArray(result.staleManagersSkipped) ? result.staleManagersSkipped : [],
            pollutionRows: Array.isArray(result.pollutionRows) ? result.pollutionRows : [],
            cleanedPollution: Array.isArray(result.cleanedPollution) ? result.cleanedPollution : [],
            unknownWorkspaceSkipped: Array.isArray(result.unknownWorkspaceSkipped) ? result.unknownWorkspaceSkipped : [],
            // 早期版本 Ring2 ⑤：注册表全行盘点/清洗（本区保留 / 跨区清洗 / 未知跳过；含已归档行）。
            registryRows: Array.isArray(result.registryRows) ? result.registryRows : [],
            registryCrossRows: Array.isArray(result.registryCrossRows) ? result.registryCrossRows : [],
            registryCleaned: Array.isArray(result.registryCleaned) ? result.registryCleaned : [],
            registryKept: Array.isArray(result.registryKept) ? result.registryKept : [],
            registryUnknownSkipped: Array.isArray(result.registryUnknownSkipped) ? result.registryUnknownSkipped : [],
            cause,
            dryRun: false,
          }
          return true
        })
        try {
          // 早期版本 / 0.6.41 环5 R5-A：里程碑事件同一口径压缩
          // （registryHash+计数+内容存储指针；registryKept/Cross/Unknown 由 rows 派生；stale 只留计数+样本）。
          const milestonePayload = {
            kind: 'agent/cleanup-milestone',
            cause,
            archived: result.archived ?? 0,
            skipped: result.skipped ?? 0,
            failed: result.failed ?? 0,
            staleManagers: result.plannedStale ?? [],
            staleManagersSkipped: Array.isArray(result.staleManagersSkipped) ? result.staleManagersSkipped : [],
            archivedStale: result.archivedStale ?? [],
            pollutionRows: Array.isArray(result.pollutionRows) ? result.pollutionRows : [],
            cleanedPollution: Array.isArray(result.cleanedPollution) ? result.cleanedPollution : [],
            unknownWorkspaceSkipped: Array.isArray(result.unknownWorkspaceSkipped) ? result.unknownWorkspaceSkipped : [],
            // 早期版本 Ring2 ⑤：注册表全行盘点/清洗（审计事件同源指针）。
            registryRows: Array.isArray(result.registryRows) ? result.registryRows : [],
            registryCleaned: Array.isArray(result.registryCleaned) ? result.registryCleaned : [],
            registryKept: Array.isArray(result.registryKept) ? result.registryKept : [],
            registryUnknownSkipped: Array.isArray(result.registryUnknownSkipped) ? result.registryUnknownSkipped : [],
            at: new Date().toISOString(),
          }
          const compacted = await compactRegistryAuditForEvent(workspace, milestonePayload)
          await appendEvent(workspace, compacted.payload)
        } catch { /* best-effort */ }
      } catch (error) {
        trace(`agent cleanup state record failed: ${String(error)}`)
      }
      trace(`agent cleanup ${cause}: archived=${result.archived ?? 0} skipped=${result.skipped ?? 0} failed=${result.failed ?? 0} staleManagers=${result.plannedStale?.length ?? 0} archivedStale=${result.archivedStale?.length ?? 0} staleProtected=${result.staleManagersSkipped?.length ?? 0} pollution=${result.pollutionRows?.length ?? 0} cleanedPollution=${result.cleanedPollution?.length ?? 0} (steps: report→archive→compress-existing→triage)`)
    }
    return result
  }
  // 早期版本 / 0.6.30：里程碑存档改为工厂注入（真实依赖形态见 createMilestoneArchiver）——
  // 修复 早期版本/0.6.29 在 apply 作用域引用未定义 traceFn 的回归（fail-soft 静默失败；现场证据 _tmp/plugin-apply.log L3314-3315）。
  app.runMilestoneArchive = createMilestoneArchiver({ readState, withState, appendEvent, trace })
  // 早期版本：参考文档整理里程碑（docs tidy；仅 settings.docsTidyEnabled=true 执行；幂等 fail-soft）。
  app.runDocsTidyMilestone = createDocsTidyMilestone({ readSettings: readWorkspaceSettings, trace, appendEvent, now: () => new Date() })
  // 早期版本：面板总 token 真实会话用量读取器（官方 host 入口优先 → projcache 后备；缓存/预算内建）。
  app.sessionUsageReader = createSessionUsageReader()

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.31 Ring2 ⑯⑰⑱：进程内会话活动/运行状态表 + 子会话目录读取器。
  //  - live 状态：`ctx.on('agent/status')`（payload `{agent,status:'idle'|'running'}`）；
  //  - 活动时间：`ctx.on('session/event')`（任意已提交会话事件 ⇒ lastActivityMs）+ agent/status 转变；
  //  - 只读：不写会话、不激活会话；表上限 500 防膨胀。
  // -------------------------------------------------------------------------
  app.liveStatusBySession = new Map()
  app.sessionActivityMs = new Map()
  // R4 失败策略（T8）：「idle 自身注入不计 lead 活动」的两张进程内表（⛔ 不落 state、重启即清）：
  //  · `realSessionActivityMs`：**排除插件自身注入**后的真实活动读数（idle 空闲激活/唤醒目标选择用）；
  //  · `pluginInjectAtMs`：最近一次插件自身注入的 session 事件时间（projcache mtime 归因）。
  // 既有 `sessionActivityMs` 语义逐字不变（其它消费面=manager 探针/归档清理照旧用任意事件）。
  app.realSessionActivityMs = new Map()
  app.pluginInjectAtMs = new Map()
  /** 有界写入（上限 500，超限淘汰最早键；与既有活动表同口径）。 */
  app.setBounded = (map, sessionId) => {
    try {
      map.set(sessionId, Date.now())
      if (map.size > 500) map.delete(map.keys().next().value)
    } catch { /* fail-soft */ }
  }
  app.rememberActivity = (sessionId) => {
    try {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return
      app.setBounded(app.sessionActivityMs, id)
    } catch { /* fail-soft */ }
  }
  /** R4：真实活动（插件自身注入以外的事件 / agent 状态转变）。 */
  app.rememberRealActivity = (sessionId) => {
    try {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return
      app.setBounded(app.realSessionActivityMs, id)
    } catch { /* fail-soft */ }
  }
  /** R4：记插件注入时间（供 `leadActivityMsOf` 剔除 projcache mtime 自反馈）。 */
  app.rememberPluginInject = (sessionId) => {
    try {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return
      app.setBounded(app.pluginInjectAtMs, id)
    } catch { /* fail-soft */ }
  }
  /** 注册 ctx 事件（返回 disposer 交给 ctx.effect；ctx.on 不可用 ⇒ 跳过）。 */
  app.registerCtxListener = (event, handler) => {
    try {
      if (typeof ctx.on !== 'function') return
      const off = ctx.on(event, handler)
      if (typeof off === 'function' && typeof ctx.effect === 'function') ctx.effect(() => off)
    } catch (error) {
      trace(`ctx listener ${event} failed: ${String(error)}`)
    }
  }
  app.registerCtxListener('agent/status', (payload) => {
    try {
      const id = sessionIdOfAgent(payload?.agent)
      if (typeof id !== 'string' || id === '') return
      const status = payload?.status === 'running' ? 'running' : 'idle'
      app.liveStatusBySession.set(id, status)
      if (app.liveStatusBySession.size > 500) app.liveStatusBySession.delete(app.liveStatusBySession.keys().next().value)
      app.rememberActivity(id)
      // R4（T8）：agent 状态转变（含真唤醒起的 turn）是真实活动，照常计入。
      app.rememberRealActivity(id)
    } catch { /* fail-soft */ }
  })
  /** live 运行状态（'running'|'idle'|undefined；未见过 ⇒ undefined，不猜）。 */
  app.liveRunningOf = (sessionId) => {
    try {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return undefined
      const known = app.liveStatusBySession.get(id)
      if (known === 'running' || known === 'idle') return known
      // 未收到过状态事件但 live agent 存在 ⇒ 用 agent.status 兜底（DSH Agent.status 是 live 镜像）。
      const agent = app.liveAgentOf(id)
      if (agent !== undefined) return agent?.status === 'running' ? 'running' : 'idle'
      return undefined
    } catch {
      return undefined
    }
  }
  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.35 Ring2 B6/B7：总管静默停工检测的运行时状态 + 长命令托管接线。
  //  - B6：订阅 DSH 宿主 `ctx.get('jobs')`（JobRegistry，dsh-jobs-local）生命周期事件，记录 owner=总管会话的
  //    job teardown/消失证据；watchdog 每轮 escalation gatherFacts 结合会话活动判定静默停工 ⇒ L2 注入 lead。
  // 信号不可得（旧宿主/服务未加载）⇒ 不编造：只用「总管会话已丢失」强信号（evidence 标 inferred）。
  //  - B7：`state.longRuns` 登记 + 注入 lead/root 一行（见 handleLongrunHost；⛔ 不新建执行器）。
  // -------------------------------------------------------------------------
  app.managerJobTracker = createManagerJobTracker({ now: () => Date.now() })
  /** 只读取宿主 jobs 服务（不可得 ⇒ undefined；永不抛）。 */
  app.jobsApiOf = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('jobs') : undefined
    } catch {
      return undefined
    }
  }
  /**
   * 订阅 DSH 宿主 jobs 生命周期事件（幂等；服务加载时序晚于插件 ⇒ 每轮 watchdog 巡检重试 attach）。
   * 只读 `{owners:'all'}`（不启动/不 kill job，只收 registered/settled/stopping/removed 事件）。
   * @returns {boolean} 是否已 attach
   */
  app.jobsEventsAttached = false
  function attachJobsEvents() {
    if (app.jobsEventsAttached === true) return true
    try {
      const jobs = app.jobsApiOf()
      if (jobs === undefined || jobs === null || typeof jobs.events?.subscribe !== 'function') return false
      const dispose = jobs.events.subscribe({ owners: 'all' }, (event) => {
        try {
          const observed = app.managerJobTracker.noteJobEvent(event)
          if (observed === true && isObject(event?.job)) {
            trace(`jobs teardown observed owner=${event.job.owner ?? '?'} job=${event.job.id ?? '?'} cause=${event.cause ?? '?'}`)
          }
        } catch { /* fail-soft：观测器绝不打断宿主 */ }
      })
      if (typeof dispose === 'function' && typeof ctx.effect === 'function') ctx.effect(() => dispose)
      app.jobsEventsAttached = true
      trace('jobs events subscribed (manager-stall detection enabled)')
      return true
    } catch (error) {
      trace(`jobs subscribe failed: ${String(error)}`)
      return false
    }
  }
  if (app.attachJobsEvents() !== true) {
    trace('jobs service unavailable at load ⇒ 每轮 watchdog 巡检重试（此前 manager-stall 降级为「总管丢失」信号，【推断】）')
  }
  /**
   * 早期版本 Ring2 B1：顶层 manager 票的总管会话探测（存活 + 进程内活动）⇒ watchdog running-timeout 豁免。
   * 活动表来自 `ctx.on('session/event')`（rememberActivity）；projcache mtime 由 escalation 侧异步兜底。
   */
  app.managerActivityProbe = (ticket) => {
    try {
      const sessionId = typeof ticket?.managerSessionId === 'string' ? ticket.managerSessionId : ''
      if (sessionId === '') return { state: 'unknown' }
      const agent = app.liveAgentOf(sessionId)
      const state = agent !== undefined && agent !== null ? 'alive' : 'lost'
      const lastActivityMs = app.sessionActivityMs.get(sessionId)
      return Number.isFinite(lastActivityMs) ? { state, lastActivityMs } : { state }
    } catch {
      return { state: 'unknown' }
    }
  }
  // subagentCatalog 只读读取器（⑯ 检测 / ⑰ 徽标共用；官方 observeSession → projcache 兜底；3s 缓存）。
  app.subagentCatalogReader = createSubagentCatalogReader({ ctx, now: () => Date.now() })
  // -------------------------------------------------------------------------
  // 长跑可见性 R1：会话徽标 / 看板活动快照「在跑」判定的**只读依赖**（fail-soft、永不抛、零写入）。
  //  - jobsOf(sessionId)：宿主 `ctx.jobs.list(sessionId)` 只读快照（owner/status 权威；settle/removed 即归零）；
  //  - longRunsOf(workspace)：`state.longRuns` 只读快照（⛔ 不写账本/不手改 state）；
  //  - pointerFreshOf(workspace,pointer)：落盘指针 mtime 只读证据（⛔ 不创建文件/不读正文；越界 ⇒ false）；
  //  - 「在跑」判定唯一来源 = host/session-badges.js#runningLongRunsOf（徽标 payload 与 board 活动快照共用）。
  // -------------------------------------------------------------------------
  app.jobsOfSession = (sessionId) => {
    try {
      const jobs = app.jobsApiOf()
      if (jobs === undefined || jobs === null || typeof jobs.list !== 'function') {
        return { available: false, rows: [], reason: 'jobs-service-unavailable' }
      }
      const raw = jobs.list(sessionId)
      if (!Array.isArray(raw)) return { available: true, rows: [], reason: 'jobs-list-bad-shape' }
      const rows = []
      for (const row of raw) {
        if (!isObject(row)) continue
        rows.push({
          id: statusNorm.textOf(row.id),
          status: statusNorm.textOf(row.status),
          owner: statusNorm.textOf(row.owner),
        })
      }
      return { available: true, rows }
    } catch {
      return { available: false, rows: [], reason: 'jobs-service-error' }
    }
  }
  /** 长跑行归属的 jobs 快照（跨 owner 合并；任一 owner 查询不可用 ⇒ available:false，⛔ 不编造）。 */
  app.jobsBundleOfOwners = (owners) => {
    const list = (Array.isArray(owners) ? owners : []).filter((id) => typeof id === 'string' && id !== '')
    const byKey = new Map()
    if (list.length === 0) {
      const probe = app.jobsOfSession('')
      return { available: probe.available === true, rows: probe.rows }
    }
    let available = true
    for (const owner of list) {
      const one = app.jobsOfSession(owner)
      if (one.available !== true) available = false
      for (const row of one.rows) byKey.set(`${row.id}|${row.owner}`, row)
    }
    return { available, rows: [...byKey.values()] }
  }
  /** 落盘指针的工作区内绝对路径（工作区相对、无 `..`、非绝对；越界/非法 ⇒ null）。 */
  app.pointerTargetOf = (workspace, outputPointer) => {
    try {
      const ws = statusNorm.textOf(workspace)
      const pointer = statusNorm.textOf(outputPointer)
      if (ws === '' || pointer === '') return null
      // ⛔ 绝对路径/家目录/`..` 段一律拒绝（与 file-preview 的越界口径同向）。
      if (isAbsolute(pointer)) return null
      if (pointer === '~' || pointer.startsWith('~/') || pointer.startsWith('~\\')) return null
      if (pointer.split(/[\\/]+/).some((segment) => segment === '..')) return null
      const root = resolvePath(ws)
      const target = resolvePath(root, pointer)
      const rel = relative(root, target)
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
      return target
    } catch {
      return null
    }
  }
  /** 落盘指针新鲜度（只读 `fs.stat`；窗口=既有 `LONGRUN_PENDING_ALERT_TIMEOUT_MS` 同源；⛔ 不创建文件）。 */
  app.pointerFreshOf = async (workspace, outputPointer) => {
    try {
      const target = app.pointerTargetOf(workspace, outputPointer)
      if (target === null) return false
      const info = await statOf(target)
      if (info === null || info === undefined || !Number.isFinite(info.mtimeMs)) return false
      if (typeof info.isFile === 'function' && info.isFile() !== true) return false
      return Date.now() - info.mtimeMs <= LONGRUN_PENDING_ALERT_TIMEOUT_MS
    } catch {
      return false
    }
  }
  /** 本工作区 `state.longRuns` 只读快照（缺 key ⇒ available:false reason=longruns-absent；⛔ 不写）。 */
  app.longRunsOfWorkspace = async (workspace) => {
    try {
      const state = await readState(workspace)
      if (!isObject(state) || !Object.hasOwn(state, 'longRuns')) return { available: false, rows: [], reason: 'longruns-absent' }
      if (!Array.isArray(state.longRuns)) return { available: false, rows: [], reason: 'longruns-bad-shape' }
      return { available: true, rows: state.longRuns.filter(isObject) }
    } catch {
      return { available: false, rows: [], reason: 'longruns-read-failed' }
    }
  }
  // ⑰ 会话行递归运行数读取器（3s 缓存 + 预算 + 工作区隔离；永不抛）。
  app.sessionBadgesReader = createSessionBadgesReader({
    catalogRead: (sessionId) => app.subagentCatalogReader.read(sessionId),
    liveRunningOf: (sessionId) => app.liveRunningOf(sessionId),
    projcacheReader: (sessionId) => readProjcacheRecord(sessionId),
    mtimeOf: (sessionId) => projcacheMtimeOf(sessionId),
    workspaceOfSession: (sessionId) => {
      try { return String(headerOfAgent(app.liveAgentOf(sessionId)).cwd ?? '') } catch { return '' }
    },
    // 长跑可见性 R1：在跑/长跑只读依赖（fail-soft；缺失 jobs 服务 ⇒ available:false 不编造）。
    jobsOf: (sessionId) => app.jobsOfSession(sessionId),
    longRunsOf: (workspace) => app.longRunsOfWorkspace(workspace),
    pointerFreshOf: (workspace, outputPointer) => app.pointerFreshOf(workspace, outputPointer),
    now: () => Date.now(),
  })
  // 运行期逐调用读 workspace settings（免重装）；读失败 ⇒ true（保持现状，安全默认）。
  app.chainDriver = createChainDriver(ctx, {
    trace,
    withState,
    readState,
    appendEvent,
    // 早期版本 / 0.6.50 R3：链终态「下一步候选」派生需要
    // scope 源文档只读预读（与 scope 收口门/看板同一 IO 口径；fail-soft）。
    readScopeSources: async (wsForScope, stateForScope) => {
      try { return await readScopeSourcesOf(wsForScope, stateForScope) } catch { return {} }
    },
    // 早期版本：链终态完成报告开关（I5 秘书注入与完成报告合并）。
    secretaryReportConfig: app.secretaryReportConfig,
    // 早期版本 R4-B1：I5/I6 秘书目标统一解析（notification-address 单一来源；带 trace 留痕）。
    // 调用方显式补参（secretarySessionId/secretaryAudit）优先；缺省才走本 resolver。
    resolveSecretaryTarget: ({ workspace, chain, ticket, state } = {}) => app.resolveLeadNotificationTargetOf(
      typeof workspace === 'string' ? workspace : '',
      isObject(state) ? state : undefined,
      {
        ...(isObject(chain) && typeof chain.id === 'string' && chain.id !== '' ? { chainId: chain.id } : {}),
        ...(isObject(ticket) && typeof ticket.id === 'string' && ticket.id !== '' ? { ticketId: ticket.id } : {}),
      },
    ),
    // 早期版本 R1 [E9B]：冷唤醒失败 ⇒ 记录阻塞后 best-effort 通知 lead（notice 冷通道不可用则由 state.wakeBlocked 看板展示）。
    // 早期版本 R8：无归属 workspace 级通知不得取「最近接入 lead」
    // /首个票 origin 猜测 ⇒ 走统一通知目标解析（因果来源 → 链/票归属 → scope lead）；
    // 无归属 ⇒ 结构化 fail-closed（trace 记 code），⛔ 无单例兜底。
    onWakeBlocked: async ({ workspace, key, point, targetSessionId, code }) => {
      try {
        const resolved = await app.resolveLeadNotificationTargetOf(workspace, undefined, { cause: 'wake-blocked' })
        if (resolved?.ok !== true || typeof resolved.sessionId !== 'string' || resolved.sessionId === '') {
          trace(`wake-blocked notice ${key}: target-unresolved ${resolved?.code ?? 'lead-session-missing'}`)
          return
        }
        const text = `【注入阻塞】${key}（${point ?? 'I?'} → ${targetSessionId ?? '?'}）冷唤醒失败：${code ?? 'cold-send-failed'}；已持久化待补投并标记 wake-blocked，请在看板处理或等待自动补投。`
        // 早期版本 R4：目标=解析出的 lead（常为 live root）⇒ live-first（原 cold-only 对 root 必败）。
        const sent = await app.liveFirstNotice({ sessionId: resolved.sessionId, text, hintSessionId: resolved.sessionId })
        trace(`wake-blocked notice ${key}: via=${resolved.resolvedVia} source=${resolved.source} target=${resolved.sessionId} ${sent?.ok ? `mode=${sent.mode}` : `send-failed ${sent?.code}`}`)
      } catch (error) {
        trace(`wake-blocked notice failed ${String(error)}`)
      }
    },
  })

  // 早期版本 R8b（收敛版）：
  // **apply 域单一通知漏斗**（watchdog 汇总/闲时激活/escalation/scope 收口 等 lead 定向通知共用；
  // 解析单一来源=`host/notification-address.js#traceOriginSession`，⛔ 不另造第二套）。
  // 口径：origin 命中 ⇒ 按因果来源会话投递；回溯不到 ⇒ 仅历史遗留允许回退**记录的** state.leadSession
  // （可见 legacy:true+resolvedVia）；仍不可解析 ⇒ `code=notify-target-unresolvable` 可见失败（⛔ 不猜最近 lead）。
  // 注入原语按类别保留既有语义：链注入点=chainDriver.injectOnce（幂等/冷唤醒）；其余=teams.injectToAgent→coldNotice。
  // 早期版本 R6-K：抽出注入适配器实例 —— 漏斗与 watchdog 变化通知/告警的
  // **直投已解析目标会话**（`deps.injectToSession`）共用同一原语（⛔ 不另造第二套投递阶梯）。
  //  **lead 真唤醒**（live：root 校验 + followup/steer +
  // per-lead 幂等；cold：先只读验 root/归属 ⇒ sessionController.resolveAgent 恢复 ⇒ 再 followup 才起 turn）。
  // 只在 `injectOptions.wake===true`（L2 / watchdog lead-inactive）时被适配器调用，其它通知路径逐字不变；
  // ⛔ 无 inject/coldNotice 回退（inject 不唤醒，回退会重演「排队到用户发话」事故）。
  app.wakeLeadSession = createWakeLeadSession({
    getLiveAgent: (sessionId) => {
      try {
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        return agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      } catch {
        return undefined
      }
    },
    //  cold 恢复通道 + 部署面能力探测（缺失/不可用 ⇒ wake-agent-unavailable 如实降级）。
    getAgentController: () => {
      try {
        return typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
      } catch {
        return undefined
      }
    },
    // 恢复前**只读**验 root/归属（session 日志首帧 header + projcache preset/subagent 投影）。
    readColdHeader: (sessionId) => readSessionSnapshot(sessionId),
    // 归档排除：provider 不可得 ⇒ undefined（wake 路径 fail-closed，⛔ 不当空集）。
    isArchived: (sessionId) => {
      const archived = app.archivedSessionIdsOf()
      if (archived === undefined) return undefined
      const set = archived instanceof Set ? archived : new Set(Array.isArray(archived) ? archived.filter((id) => typeof id === 'string') : [])
      return set.has(sessionId)
    },
    // 账本 manager/worker 排除（只读；state 不可读 ⇒ undefined ⇒ 不 resume）。
    isManagerOrWorker: async ({ workspace, sessionId }) => {
      if (typeof workspace !== 'string' || workspace === '') return undefined
      try {
        const doc = await readState(workspace)
        if (!isObject(doc)) return undefined
        return managerOrWorkerSessionIdsOf(doc).has(sessionId)
      } catch {
        return undefined
      }
    },
    //  cold 成员硬门：目标须是未归档 scope 的 `leadSessionId`（`leadCandidateVerdictOf` 只读判定）；
    //  不可证 ⇒ fail-closed（⛔ 不 resume）。工作区 lead 单例 / createdBy 不再授权。不改 state/事件。
    isLeadCandidate: (input) => leadCandidateVerdictOf({ ...input, readState }),
    wakeAgent: (agent, text, meta) => teams.wakeAgent(agent, text, meta),
    now: () => Date.now(),
    trace,
    // R1 可观测：wake 相关 trace 写**目标工作区**（空 workspace/未接线回落全局 trace）。
    traceAt,
  })
  app.leadNotificationFunnelInject = createNotificationFunnelInject({
    driver: app.chainDriver,
    createLineSender: (options) => createLiveFirstLineSender({
      liveInject: (sessionId, line) => teams.injectToAgent(ctx, sessionId, line, isObject(options.sourceMeta) ? options.sourceMeta : undefined),
      coldNotice: app.coldNotice,
      trace,
    }),
    // wake 模式专用通道（真实 followup/steer；失败码透传，⛔ 不落回 coldNotice/inject）。
    // R4 allowCold（**唯一策略点**）：缺省/非 true ⇒ live-only（watchdog 注入面口径：live 失败 ⛔ cold resume）；
    // escalation（L2）/轮次唤醒显式 `injectOptions.allowCold:true` ⇒ 允许冷恢复后唤醒。
    wakeInject: ({ workspace, point, key, sessionId, text, options }) => app.wakeLeadSession({
      workspace,
      point,
      key,
      sessionId,
      text,
      meta: isObject(options) && isObject(options.sourceMeta) ? options.sourceMeta : undefined,
      allowCold: isObject(options) && options.allowCold === true,
    }),
    trace,
    // R1 可观测：wake 失败 trace 写目标工作区（同 wakeLeadSession 口径）。
    traceAt,
  })
  app.leadNotificationFunnel = createNotificationFunnel({
    readState,
    appendEvent,
    // 早期版本 R4-B1：与 flow 域漏斗共用**同一注入适配器**（driver → live-first → 冷回退；
    // 行级适配器保留旧契约：live 成功 mode=底层 mode??'agent-inject'，冷回退失败 code=null；逐次构造
    // 以携带本次 sourceMeta，⛔ 无工厂级共享可变捕获）。旧行为增量为：driver 注入失败时补 live-first 回退。
    inject: app.leadNotificationFunnelInject,
    trace,
    now: () => new Date().toISOString(),
  })

  // -------------------------------------------------------------------------
  // 早期版本 D2-R3（P5）：
  // **上下文持续追加 + 每轮（会话轮次）强制划分**（检测/唤醒/记账/未 ack 重复提醒）。
  //
  // 口径（逐字见 `早期证据目录` Q24 系列）：
  //  - 触发=**会话轮次**（真实用户消息→该轮 turn 结束；与链环解耦）；判断=**lead（模型判断）**；
  // 代码只做检测/唤醒/`state.contextAttribution` 记账/未 ack 下轮重复提醒（硬性、无开关可关）；
  //  - ⛔ 不改链派发门禁（Q24 追加 2：这不是链门，不阻断链/票派发）；
  //  - lead 唤醒=**既有单一通知漏斗**（`leadNotificationFunnel.notifyLead`；`emitEvent:false` ⇒ ⛔ 新事件 kind）；
  //  - 轮次检测/编号复用 P3 `context-export.js#buildRoundsFromEvents` 同口径（⛔ 第二套；装后从 1 重数=禁止）；
  //  - 陈旧提醒复用既有 watchdog 巡检通道（下方 `workspaceHook`；⛔ 新 timer/触发面）。
  // -------------------------------------------------------------------------
  // ==== WIRE BODY END ====
}