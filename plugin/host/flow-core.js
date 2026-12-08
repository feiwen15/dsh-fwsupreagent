// O2-R2 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 435–3287，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { join } from 'node:path'
import { readArchiveSettings } from './archive-store.js'
import { advanceChainWithResume } from './chain-advance.js'
import { effectiveChainOwnerOf } from './chain-authority.js'
import { chainCleanupCompressionAnomalyOf, chainCleanupCompressionIsRecordedFailure } from './chain-cleanup-compression.js'
import { buildInstallRequestMessage, buildRejectInstruction } from './chain-prompts.js'
import * as chains from './chain.js'
import { compressionDelegationKeyOf } from './compression-delegation.js'
// 2026-12-05（A 档 ctx 链路修复 / 触发点②）：审阅 approve 后刷新 scope 级 `_scope.md`（同一刷新通道）。
import { refreshScopeContextsAfterScopeChange } from './context-autogen.js'
import { createFailureReporter } from './failure-report.js'
import { evaluateCompletion, hashFile, mergeEvidenceByPath } from './gates.js'
import { clone, isNonEmptyString, isObject, reportResult, reportTarget } from './index-helpers.js'
import { beginIntent, finishIntent } from './journal.js'
import { LEAD_SESSION_MISSING_CODE } from './lead-session.js'
import * as managerRotation from './manager-rotation.js'
import { createNotificationFunnelInject } from './notice-senders.js'
import { readNotices, writeNotice } from './notices.js'
import {
  buildChainCleanupCompressionNoticeText,
  chainCleanupCompressionNoticeIdOf,
  notifyUnticketed,
} from './notifier.js'
import { NOTIFICATION_TARGET_SOURCES, createNotificationFunnel, notificationTraceAuditOf, resolveNotificationTargetOf, traceOriginSession } from './notification-address.js'
import * as pauseAudit from './pause-audit.js'
import * as pauseCore from './pause-core.js'
import { buildChainCleanupRecord, chainCleanupNeeded, checkCompliance, installGateTargetRoleVerdictOf, resolveInstallGateTargetSessionId } from './review-compliance.js'
import * as scopes from './scopes.js'
import { normalizeReportSuggestions, reportTerminalTicket } from './secretary-report.js'
import * as statusNorm from './status-normalize.js'
import { appendEvent, readState } from './storage.js'
import { DELIVERY_CLASS, DELIVERY_CLASS_REASONS, deliveryClassOf, gateOptionsForTicket, verifyOnlyWriteCheck } from './ticket-class.js'
// C5（环边界与收口）：approve/reject 收口（**事务外**、永不抛、⛔ 改 decideReview 返回值）。
import { closeRevertRing, pendingRevertRingsOf } from './revert-ring.js'
import * as tickets from './tickets.js'
// C-20261203-481（E）：`report done` 路径复用 stop/retry 同一 helper（⛔ 不复制实现）。
import { appendWorkerWriteSourceNote } from './tools/ticket.js'
import { MAX_REVIEW_ATTEMPTS, trace } from './trace.js'
import { SUPERAGENT_DIR } from './workspace-root.js'
import * as workers from './workers.js'

export function createFlowCore(deps = {}) {
  const traceFn = typeof deps.trace === 'function' ? deps.trace : trace
  const now = typeof deps.now === 'function' ? deps.now : () => new Date().toISOString()
  const withStateFn = typeof deps.withState === 'function' ? deps.withState : undefined
  const readStateFn = typeof deps.readState === 'function' ? deps.readState : readState
  // 2026-12-02 用户看板：链结算 notice 读/写（可选注入；默认真实 notices.js——测试可 fake 避免真实 IO）。
  const noticesDeps = isObject(deps.notices) ? deps.notices : {}
  const readNoticesFn = typeof noticesDeps.readNotices === 'function' ? noticesDeps.readNotices : readNotices
  const writeNoticeFn = typeof noticesDeps.writeNotice === 'function' ? noticesDeps.writeNotice : writeNotice
  const appendEventFn = typeof deps.appendEvent === 'function' ? deps.appendEvent : appendEvent
  const ticketsNs = isObject(deps.tickets) ? deps.tickets : tickets
  const chainsNs = isObject(deps.chains) ? deps.chains : chains
  const workersNs = isObject(deps.workers) ? deps.workers : workers
  const memory = deps.memory
  const notice = typeof deps.notice === 'function' ? deps.notice : async () => undefined
  // R0/X2（2026-12-02）：链清理期压缩失败**告知**投递口（无票 `result`；见 {@link cleanupManagerChain}）
  //  - 生产 apply 注入 `(ctx, kind, extra) => notifyUnticketed(ctx, kind, extra)`（`host/notifier.js`；
  //    与 needs_you 合并层共用同一默认通知器 ⇒ 去重窗口同源）；
  //  - 缺省 ⇒ 模块级 `notifyUnticketed`（ctx 来自 `deps.ctx`）；两者都缺 ctx ⇒ 不推送（只走看板 info 行，
  //    ⛔ 不伪造会话），旧单测/旧装配零行为变化（无注入 + 无 ctx ⇒ 与改动前同样不推）。
  const notifyUnticketedFn = typeof deps.notifyUnticketed === 'function' ? deps.notifyUnticketed : undefined
  const noticeCtx = deps.ctx !== null && typeof deps.ctx === 'object' ? deps.ctx : undefined
  const compression = deps.compression
  const evaluate = typeof deps.evaluateCompletion === 'function' ? deps.evaluateCompletion : evaluateCompletion
  const hash = typeof deps.hashFile === 'function' ? deps.hashFile : hashFile
  const startWorkerFn = typeof deps.startWorker === 'function' ? deps.startWorker : async () => undefined
  // 早期版本小修：链终态有界补派（复用既有唯一 drain timer；
  // 缺省 no-op ⇒ 旧测试/未接线零行为变化）。
  const scheduleDispatchDrainFn = typeof deps.scheduleDispatchDrain === 'function' ? deps.scheduleDispatchDrain : () => {}
  const resolveMainAgentFn = typeof deps.resolveMainAgent === 'function' ? deps.resolveMainAgent : async () => undefined
  const driver = deps.driver
  const reviewEnabled = deps.reviewEnabled !== false
  /**
   * 早期版本 R4-B1：flow 域漏斗的 live-first 通知原语（生产 apply 注入 `liveFirstNotice`
   * = `createLiveFirstNoticeSender`；缺省 ⇒ 保持旧 flow 漏斗「仅 driver」能力，旧测试零行为变化）。
   */
  const funnelLiveFirstNotice = typeof deps.liveFirstNotice === 'function' ? deps.liveFirstNotice : undefined
  /**
   * 2026-12-05（A 档 ctx 链路修复 / 触发点②）：审阅 approve 落账后刷新 scope 级 `_scope.md`。
   * 链推进改 item.state 走 `recomputeScopeItemReadinessInStateOf`（不经 `scopeUpdateTool`）⇒ 只在
   * scope_update 挂会漏掉环完成；缺省=真实实现（可注入 fake 供单测）。⛔ 新 settings 键/事件 kind/timer。
   */
  const scopeCtxRefreshFn = typeof deps.refreshScopeContexts === 'function' ? deps.refreshScopeContexts : refreshScopeContextsAfterScopeChange
  /**
   * 早期版本 R4-B1：I5/I6 秘书目标解析（生产 apply 注入 `resolveLeadNotificationTargetOf`；
   * 缺省 ⇒ undefined ⇒ driver 保留旧 assignment origin 兜底，旧测试零行为变化）。
   */
  const resolveSecretaryTargetFn = typeof deps.resolveSecretaryTarget === 'function' ? deps.resolveSecretaryTarget : undefined
  /** 解析结果 → 既有事件可选审计四字段（单一构造点 `notificationTraceAuditOf`；失败 ⇒ undefined）。 */
  const secretaryAuditOfResolution = (resolution) => {
    if (!isObject(resolution) || resolution.ok !== true || typeof resolution.sessionId !== 'string' || resolution.sessionId === '') return undefined
    return notificationTraceAuditOf(resolution)
  }
  /**
   * 早期版本 R4-B1：I5/I6 调用方补参 —— 用 notification-address 单一解析拿秘书目标
   * （带 targetSessionId/tracePath/objectRefs/resolvedVia 留痕）；未接线/解析失败 ⇒ undefined
   * （driver 保留旧 assignment origin 兜底 ⇒ 旧测试/旧接线行为逐字不变）。
   */
  async function resolveSecretaryTargetOf(workspace, { chain, ticket, state } = {}) {
    if (resolveSecretaryTargetFn === undefined) return undefined
    try {
      return await resolveSecretaryTargetFn(workspace, state, {
        ...(isObject(chain) && typeof chain.id === 'string' && chain.id !== '' ? { chainId: chain.id } : {}),
        ...(isObject(ticket) && typeof ticket.id === 'string' && ticket.id !== '' ? { ticketId: ticket.id } : {}),
      })
    } catch {
      return undefined
    }
  }
  /** 解析结果 → driver 方法可选入参（sessionId + audit；未解析 ⇒ `{}`）。 */
  const secretaryTargetParamsOf = (resolution) => {
    if (!isObject(resolution) || resolution.ok !== true || typeof resolution.sessionId !== 'string' || resolution.sessionId === '') return {}
    const audit = secretaryAuditOfResolution(resolution)
    return { secretarySessionId: resolution.sessionId, ...(audit === undefined ? {} : { secretaryAudit: audit }) }
  }
  // 早期版本：工单/链完成后激活秘书出完成报告（顶层工单；链内环默认不单发）。
  const secretaryReport = isObject(deps.secretaryReport) ? deps.secretaryReport : undefined
  // H2（交接镜像，T-20261202-412）：**旧子会话报告/回复抄送新会话**的采集器
  // （apply 注入 `createHandoverMirror` 真实实现：state 读登记行 → 幂等判定 → 只 `agent.inject` 不 steer → 簿记）。
  // 缺失 ⇒ 全部采集点 no-op（旧组装/单测零行为变化；⛔ 不抛、⛔ 不改业务状态）。
  //   - `capture(input)`：采集一条（fail-soft，永不抛）；
  //   - `closeByChainInState(state, {chainId, reason})`：链终态收口（在既有 cleanup 事务内调用）。
  const handoverMirror = isObject(deps.handoverMirror) && typeof deps.handoverMirror.capture === 'function'
    ? deps.handoverMirror
    : undefined
  /**
   * 采集包装（⛔ 永不抛、⛔ 不改入参/返回）：只 trace 失败；采集结果是观测值，任何分支都不得据此改流程。
   *
   * @param {object} input `{workspace, chainId, kind, key, ticketId?, fromSessionId?, body?, deliveredTo?}`
   * @returns {Promise<object|undefined>} 采集结果（未接线/失败 ⇒ undefined）
   */
  async function handoverMirrorCapture(input = {}) {
    if (handoverMirror === undefined) return undefined
    try {
      return await handoverMirror.capture(input)
    } catch (error) {
      traceFn(`handover mirror capture failed (fail-soft): ${String(error)}`)
      return undefined
    }
  }
  // 早期版本：任务完成里程碑自动退役子代理（默认开；false 时只用手动工具）。
  const agentCleanupMilestone = isObject(deps.agentCleanupMilestone) ? deps.agentCleanupMilestone : { enabled: false }
  // 早期版本：安装审批门开关（per-workspace settings.installApprovalGate；
  // 由 index.js apply 注入 effectiveRuntimeConfig；测试直接注入布尔函数）。默认关闭。
  const installApprovalGateOf = typeof deps.installApprovalGateOf === 'function' ? deps.installApprovalGateOf : async () => false
  // R1（T-20261205-676）：⛔ 删除工作区级 lead 解析依赖；安装门目标只认归属 / scope lead（缺失 ⇒ fail-closed）。
  // 早期版本 / 0.6.30：代码级里程碑「参考文档整理」（docs tidy）——
  // apply 注入真实实现（`createDocsTidyMilestone`）；测试可注入 spy。缺失 ⇒ no-op（不阻断）。
  const docsTidyMilestone = typeof deps.docsTidyMilestone === 'function' ? deps.docsTidyMilestone : async () => undefined
  // 早期版本 / 0.6.35 Ring3 C1：里程碑「全量整理 env+habits」一行提示（index.js apply 注入真实实现：
  // 写 state 标记 + 解析 lead 会话注入一行；幂等去重；插件不自动改内容）。缺失 ⇒ no-op（不阻断）。
  const promptLayersMilestone = typeof deps.promptLayersMilestone === 'function' ? deps.promptLayersMilestone : async () => undefined
  // 早期版本 / 0.6.35 Ring4：压缩执行者上移 —— 链边界/里程碑/总管记忆/cleanup 触发点把压缩
  // 转派 lead(root)（apply 注入 `createCompressionDelegator` 真实实现；测试可注入 spy）。缺失 ⇒ no-op。
  const compressionDelegationFn = typeof deps.compressionDelegation === 'function' ? deps.compressionDelegation : async () => undefined
  // 早期版本 D2-R2（P3 ⑤）：里程碑上下文清理（链终态/顶层工单终态/scope 归档 ⇒
  // 按映射表归档该任务全部相关上下文 + manifest 审计；默认 dryRun）。apply 注入真实实现；
  // 缺失/未接线/旧测试 ⇒ no-op（旧行为逐字不变）。
  const contextCleanupFn = typeof deps.contextCleanup === 'function' ? deps.contextCleanup : undefined
  /** fail-soft 调用（上下文清理失败永不阻断链终态/完成报告）。 */
  const runContextCleanupMilestone = async (input = {}) => {
    if (contextCleanupFn === undefined) return undefined
    try { return await contextCleanupFn(input) } catch (error) { traceFn(`context cleanup hook failed (fail-soft): ${String(error)}`); return undefined }
  }
  /** fail-soft 调用（压缩转派失败永不阻断链/工单）。 */
  const delegateCompression = async (workspace, input = {}) => {
    try { return await compressionDelegationFn(workspace, input) } catch { return undefined }
  }
  // 早期版本 / 0.6.31 Ring2 ⑲：当前环总管解析（I1 审阅请求 / review 门 / 状态卡目标）。
  // 早期版本 / 0.6.31 Ring1 [D]：总管轮换——链终态在 per-chain 模式归档该链总管 + `manager/rotated` 事件。
  const readManagerRotationFn = typeof deps.readManagerRotation === 'function'
    ? deps.readManagerRotation
    : async () => managerRotation.DEFAULT_MANAGER_ROTATION
  /**
   * 早期版本 R2 / M2：一链一总管（per-chain / reuse 单总管）上下文
   * 压力阈值兜底判定（apply 注入真实实现：只读 projcache + 纯策略；缺省 ⇒ undefined=不追加提示）。
   * @param {{workspace?:string, rotation?:string, sessionId?:string, chain?:object, chainId?:string}} [input]
   * @returns {Promise<object|undefined>}
   */
  const managerContextAdvisoryOf = typeof deps.managerContextAdvisoryOf === 'function'
    ? deps.managerContextAdvisoryOf
    : async () => undefined
  /**
   * G2b-2（概念收敛批 R4）：per-chain 动态轮换判定用的**原始读数**（projcache 只读；不可得 ⇒ 带 reason 的视图）。
   * 缺省 ⇒ undefined ⇒ 判定退化「不可得 ⇒ 不换人」（旧测试/旧接线零行为变化）。
   */
  const managerContextUsageOf = typeof deps.managerContextUsageOf === 'function'
    ? deps.managerContextUsageOf
    : async () => undefined
  /** G2b-2：workspace settings 现读（取阈值两键）；缺省 ⇒ `{}` ⇒ 默认对 0.5/0.6。⛔ 本模块不写 settings。 */
  const readWorkspaceSettingsFn = typeof deps.readWorkspaceSettings === 'function'
    ? deps.readWorkspaceSettings
    : async () => ({})
  /** G2b-2：阈值两键抽取（缺键 ⇒ 缺席 ⇒ 消费端回退默认对）。 */
  const managerContextThresholdsOf = (settings) => {
    try {
      const source = isObject(settings) ? settings : {}
      const pick = (key) => (typeof source[key] === 'number' && Number.isFinite(source[key]) ? source[key] : undefined)
      const checkpointRatio = pick('managerContextCheckpointRatio')
      const rotateRatio = pick('managerContextRotateRatio')
      return {
        ...(checkpointRatio === undefined ? {} : { checkpointRatio }),
        ...(rotateRatio === undefined ? {} : { rotateRatio }),
      }
    } catch {
      return {}
    }
  }
  const archiveManagerSessionFn = typeof deps.archiveManagerSession === 'function' ? deps.archiveManagerSession : undefined
  /**
   * L2（归档口径修正）：自动收尾/轮换归档的**软归档入口**（生产注入 `softArchiver.archive`；
   * 非活动优先、有活动 fail-soft 延后重试、⛔ 不回退 `stopActivity:true`）。
   * 缺省（旧测试桩）⇒ 回退 `archiveManagerSessionFn` 兜底（软语义，不带 stopActivity:true）。
   */
  const softArchiveSessionFn = typeof deps.softArchiveSession === 'function' ? deps.softArchiveSession : undefined
  /**
   * 早期版本 R3：**里程碑**触发的「面板统一整理固定管道 +
   * 产物两阶段清理」执行体（apply 注入真实实现 `runMilestoneOrganize`；测试可注入 spy）。
   * ⛔ 只由既有里程碑点调用（链终态/批次收口/安装门结算）；⛔ 无 timer、无会话激活/子代理通知触发。
   * 缺失 ⇒ no-op（旧测试/未接线环境零行为变化，不阻断里程碑主流程）。
   */
  const milestoneOrganize = typeof deps.milestoneOrganize === 'function' ? deps.milestoneOrganize : async () => undefined
  /**
   * 早期版本 C12：
   * 审阅授权只在本层（宿主权威校验）；已归档会话**不得再审阅**（P0-C 误归档的旧总管不能继续放行）。
   * 缺省 ⇒ 空集（旧测试/未接线环境保持旧行为：只按 managerSessionId 判定）。
   */
  const archivedIdsOf = typeof deps.archivedSessionIds === 'function' ? deps.archivedSessionIds : () => []
  /** 已归档 id 集合归一化（string / iterable / undefined；永不抛）。 */
  const archivedIdSet = (value) => {
    const out = new Set()
    try {
      if (value === null || value === undefined) return out
      if (typeof value === 'string') { if (value !== '') out.add(value); return out }
      if (typeof value[Symbol.iterator] === 'function') {
        for (const item of value) if (typeof item === 'string' && item !== '') out.add(item)
      }
    } catch { /* fail-soft */ }
    return out
  }

  // 早期版本 R8b（收敛版）：
  // **flow 域单一通知漏斗**（安装门 INSTALLGATE 等 lead 定向通知；⛔ 不另造第二套解析——`host/notification-address.js` 单一来源）。
  // R1（T-20261205-676，用户裁定「兜底是建立 scope 那个会话，实在不行就报错都行」）：
  // 归属不可解析 ⇒ 结构化 fail-closed（`code`+`nextActions`；⛔ 不再回退 `state.leadSession`/工作区 lead）。
  const flowLeadNotificationFunnel = createNotificationFunnel({
    readState: readStateFn,
    appendEvent: appendEventFn,
    // 早期版本 R4-B1：flow 域漏斗与 apply 域漏斗共用**同一注入适配器**
    // （driver → live-first → 冷回退；缺 live-first 依赖 ⇒ 旧「仅 driver」行为逐字不变）。
    inject: createNotificationFunnelInject({ driver, liveFirstNotice: funnelLiveFirstNotice, trace: traceFn }),
    trace: traceFn,
    now,
  })

  // ---------------------------------------------------------------------------
  // 早期环6 A2：**统一失败上报出口**（发起方→当前环总管→秘书 3 层封顶；
  // 上报失败必兜底降级=watchdog 告警+审计事件，不静默）。
  //
  // 设计：默认内置 reporter（notify/告警由 apply 注入 `deps.failureNotify/failureAlert`）；
  // 单测可注入 `deps.reportFailure` 捕获分支调用（不留生产分支差异）。既有 notice() 通道保持原语义
  // （用户侧可见通知，R1–R5 断言语义不变）——本出口负责「失败结果明确回报发起方/环总管/秘书 + 审计 + 降级」。
  // ---------------------------------------------------------------------------
  const externalReportFailureFn = typeof deps.reportFailure === 'function' ? deps.reportFailure : undefined
  const failureNotifyFn = typeof deps.failureNotify === 'function' ? deps.failureNotify : undefined
  const failureAlertFn = typeof deps.failureAlert === 'function' ? deps.failureAlert : undefined
  const builtinFailureReporter = createFailureReporter({
    ...(failureNotifyFn === undefined ? {} : { notify: failureNotifyFn }),
    ...(failureAlertFn === undefined ? {} : { pushAlert: failureAlertFn }),
    appendEvent: appendEventFn,
    trace: traceFn,
    now,
  })

  /**
   * 失败上报的「当前环总管」解析（per-ticket 环总管优先且归档剔除；其次票/链 managerSessionId）。
   * @param {object} ticket
   * @param {object} [chain]
   * @returns {string}
   */
  function failureManagerSessionIdOf(ticket, chain) {
    try {
      if (isObject(chain)) {
        const ids = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
        const index = isObject(ticket) ? ids.indexOf(ticket.id) : -1
        if (index >= 0 && typeof managerRotation.ringManagerOf === 'function') {
          const ringManager = managerRotation.ringManagerOf(chain, index + 1)
          if (isObject(ringManager) && isNonEmptyString(ringManager.sessionId) && !isNonEmptyString(ringManager.archivedAt)) {
            return ringManager.sessionId
          }
        }
      }
    } catch { /* fail-soft */ }
    if (isNonEmptyString(ticket?.managerSessionId)) return ticket.managerSessionId.trim()
    if (isObject(chain) && isNonEmptyString(chain.managerSessionId)) return chain.managerSessionId.trim()
    return ''
  }

  /**
   * 统一失败上报（flow core 内部入口）：补齐 ticket/chain 与三层目标后交给 reporter。
   * 永不抛（reporter 自身也不抛）。
   * @param {{workspace:string, branch:string, code?:string, message?:string, ticket?:object, chain?:object,
   *   ticketId?:string, stateUpdated?:boolean, initiatorSessionId?:string, managerSessionId?:string,
   *   secretarySessionId?:string}} input
   * @returns {Promise<object>}
   */
  async function reportFailureOf(input = {}) {
    const i = isObject(input) ? input : {}
    let ticket = isObject(i.ticket) ? i.ticket : undefined
    let chain = isObject(i.chain) ? i.chain : undefined
    const ticketId = isNonEmptyString(i.ticketId) ? i.ticketId.trim() : (isNonEmptyString(ticket?.id) ? ticket.id : '')
    const workspace = isNonEmptyString(i.workspace) ? i.workspace : ''
    if (ticket === undefined && ticketId !== '' && workspace !== '') {
      try {
        const state = await readStateFn(workspace)
        ticket = isObject(state?.tickets?.[ticketId]) ? state.tickets[ticketId] : undefined
        const chainId = isNonEmptyString(ticket?.chainId) ? ticket.chainId : ''
        chain = chainId !== '' && isObject(state?.chains?.[chainId]) ? state.chains[chainId] : chain
      } catch { /* fail-soft：无票也照常上报 */ }
    }
    const managerSessionId = isNonEmptyString(i.managerSessionId)
      ? i.managerSessionId.trim()
      : failureManagerSessionIdOf(ticket, chain)
    let secretarySessionId = isNonEmptyString(i.secretarySessionId) ? i.secretarySessionId.trim() : ''
    if (secretarySessionId === '' && workspace !== '') {
      try {
        const resolved = await resolveSecretarySessionIdFor(workspace, ticket, chain)
        if (resolved?.ok === true && isNonEmptyString(resolved.sessionId)) secretarySessionId = resolved.sessionId
      } catch { /* fail-closed：解析失败不伪造秘书 */ }
    }
    const payload = {
      ...i,
      ...(ticket === undefined ? {} : { ticket }),
      ...(chain === undefined ? {} : { chain }),
      ...(ticketId === '' ? {} : { ticketId }),
      managerSessionId,
      ...(secretarySessionId === '' ? {} : { secretarySessionId }),
    }
    return externalReportFailureFn !== undefined ? externalReportFailureFn(payload) : builtinFailureReporter(payload)
  }

  /**
   * L2（归档口径修正）：自动收尾/轮换归档统一走「软归档」入口。
   *
   * 口径：非活动优先——无活动 ⇒ 正常归档隐藏；仍有活动（宿主 `WorkspaceActiveSessionError`）
   * ⇒ 不隐藏、不 kill、fail-soft（deferred，`code='active-deferred'`），由软归档器有界延后重试。
   * 结果归一为 `{ archived, code, activityKinds }`；**只有 `archived===true` 才算真实归档**
   * （调用方据此写 archivedAt / archivedNow / 事件 archived 字段，⛔ 不把 deferred 谎报为已归档）。
   *
   * @param {string} sessionId
   * @param {string} reason
   * @returns {Promise<{archived:boolean, code:string, activityKinds:string[]}>}
   */
  async function archiveSessionSoftly(sessionId, reason) {
    if (typeof softArchiveSessionFn === 'function') {
      try {
        const result = await softArchiveSessionFn(sessionId, { reason })
        if (result?.archived === true) return { archived: true, code: '', activityKinds: [] }
        const code = typeof result?.code === 'string' && result.code !== '' ? result.code : 'archive-failed'
        const activityKinds = Array.isArray(result?.activityKinds)
          ? result.activityKinds.filter((kind) => typeof kind === 'string' && kind !== '')
          : []
        return { archived: false, code, activityKinds }
      } catch (error) {
        const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'archive-failed'
        return { archived: false, code, activityKinds: [] }
      }
    }
    // 旧测试桩兜底（生产装配一定注入 softArchiveSession）：软语义 = 首次不带 stopActivity:true。
    if (typeof archiveManagerSessionFn === 'function') {
      try {
        await archiveManagerSessionFn(sessionId, { stopActivity: false })
        return { archived: true, code: '', activityKinds: [] }
      } catch (error) {
        const code = typeof error?.code === 'string' && error.code !== '' ? error.code : 'archive-failed'
        return { archived: false, code, activityKinds: [] }
      }
    }
    return { archived: false, code: 'archive-unavailable', activityKinds: [] }
  }

  /**
   * 早期版本 [D]：链终态总管轮换归档（**仅 per-chain**；reuse 不归档）。
   *
   * 顺序：先落链账本 `chain.cleanup.managerRotation` → appendEvent `manager/rotated` → 归档会话
   * （registry 行保留审计；归档失败只 trace，不阻断链终态）。幂等：会话已归档时 archiveSession no-op。
   *
   * @param {string} workspace
   * @param {string} chainId
   * @param {string} managerSessionId
   * @param {string} [managerName]
   * @returns {Promise<{mode:'per-chain', archived:boolean, code?:string}>}
   */
  async function archiveChainManagerForRotation(workspace, chainId, managerSessionId, managerName) {
    const at = now()
    let archived = false
    let code = ''
    // L2：自动收尾归档 = 软归档（非活动优先）；deferred ⇒ archived:false + code=active-deferred（不隐藏不 kill）。
    if (typeof softArchiveSessionFn === 'function' || typeof archiveManagerSessionFn === 'function') {
      const outcome = await archiveSessionSoftly(managerSessionId, 'manager-rotation')
      archived = outcome.archived === true
      if (archived !== true) {
        code = outcome.code
        if (code === 'active-deferred') {
          traceFn(`manager rotated ${chainId}: archive deferred ${managerSessionId} code=active-deferred kinds=${outcome.activityKinds.join(',') || '-'} (fail-soft, no kill)`)
        } else {
          traceFn(`manager rotated ${chainId}: archive failed ${managerSessionId} code=${code} (fail-soft)`)
        }
      }
    } else {
      code = 'archive-unavailable'
      traceFn(`manager rotated ${chainId}: archive unavailable (fail-soft) ${managerSessionId}`)
    }
    const record = { mode: 'per-chain', sessionId: managerSessionId, name: typeof managerName === 'string' ? managerName : '', archived, ...(code === '' ? {} : { code }), at }
    try {
      if (typeof withStateFn === 'function') {
        await withStateFn(workspace, (state) => {
          const live = isObject(state?.chains) && isObject(state.chains[chainId]) ? state.chains[chainId] : undefined
          if (!isObject(live)) return false
          if (!isObject(live.cleanup)) live.cleanup = {}
          live.cleanup.managerRotation = record
          live.updatedAt = at
          return true
        })
      }
    } catch (error) {
      traceFn(`manager rotated ${chainId}: bookkeeping failed ${String(error)}`)
    }
    try {
      if (typeof appendEventFn === 'function') {
        await appendEventFn(workspace, {
          kind: managerRotation.MANAGER_ROTATED_EVENT,
          chainId,
          sessionId: managerSessionId,
          name: record.name,
          archived,
          ...(code === '' ? {} : { code }),
          at,
        })
      }
    } catch { /* event best-effort */ }
    traceFn(`manager rotated ${chainId}: mode=per-chain sessionId=${managerSessionId} archived=${archived}${code === '' ? '' : ` code=${code}`}`)
    return { mode: 'per-chain', archived, ...(code === '' ? {} : { code }) }
  }

  /**
   * 早期版本 C11：**per-ticket 链终态归档各环总管 + 记录 ring 列表**。
   *
   * 根因：0.6.31 链终态 per-ticket 分支只归档「当前环」总管（per-ticket.js onRingAdvance 的末环）；
   * 链被 stop / 提前终态时后续环已注册的总管无人归档，且 `chain.cleanup.managerRotation` 只写旧
   * `managerSessionId`（报告/看板只看到旧总管）。修法：链终态（cleanup 里程碑）遍历 `chain.managers`
   * 未归档环逐个 `archiveSession` + `manager/rotated`（reason=per-ticket-chain-end），并把 **rings 列表**
   * 写入 `chain.cleanup.managerRotation`（供存档/完成报告/看板读取）。幂等：已 archivedAt 跳过。
   *
   * @param {string} workspace
   * @param {object} chainSnapshot
   * @returns {Promise<{ok:boolean, mode?:'per-ticket', rings?:object[], archivedNow?:string[], skipped?:string}>}
   */
  async function archiveRingManagersForTerminalChain(workspace, chainSnapshot) {
    const chainId = typeof chainSnapshot?.id === 'string' ? chainSnapshot.id : ''
    if (chainId === '') return { ok: false, skipped: 'bad-chain' }
    let rotation = managerRotation.DEFAULT_MANAGER_ROTATION
    try {
      rotation = managerRotation.normalizeManagerRotation(await readManagerRotationFn(workspace))
    } catch { rotation = managerRotation.DEFAULT_MANAGER_ROTATION }
    if (managerRotation.isPerTicketRotation(rotation) !== true) return { ok: false, skipped: 'not-per-ticket' }
    const at = now()
    const pending = managerRotation.normalizeChainManagers(chainSnapshot)
      .filter((row) => typeof row.sessionId === 'string' && row.sessionId !== '' && typeof row.archivedAt !== 'string')
    const archivedNow = []
    for (const row of pending) {
      let archived = false
      let code = ''
      // L2：自动收尾归档 = 软归档（非活动优先）；deferred ⇒ 不写 archivedAt、事件 archived:false。
      if (typeof softArchiveSessionFn === 'function' || typeof archiveManagerSessionFn === 'function') {
        const outcome = await archiveSessionSoftly(row.sessionId, 'per-ticket-chain-end')
        archived = outcome.archived === true
        if (archived !== true) {
          code = outcome.code
          traceFn(`manager rotated ${chainId}: ring ${row.ring} archive ${code === 'active-deferred' ? 'deferred(active)' : 'failed'} ${row.sessionId} code=${code} (fail-soft, no kill)`)
        }
      } else {
        code = 'archive-unavailable'
      }
      if (archived === true) {
        archivedNow.push(row.sessionId)
        try {
          await withStateFn(workspace, (state) => {
            const live = isObject(state?.chains) ? state.chains[chainId] : undefined
            if (isObject(live) && Array.isArray(live.managers)) {
              const item = live.managers.find((entry) => isObject(entry) && entry.sessionId === row.sessionId)
              if (isObject(item)) item.archivedAt = at
              live.updatedAt = at
            }
            return true
          })
        } catch (error) {
          traceFn(`manager rotated ${chainId}: ring ${row.ring} archive mark failed ${String(error)}`)
        }
      }
      try {
        if (typeof appendEventFn === 'function') {
          await appendEventFn(workspace, {
            kind: managerRotation.MANAGER_ROTATED_EVENT,
            chainId,
            ring: row.ring,
            from: row.sessionId,
            name: typeof row.name === 'string' ? row.name : '',
            to: null,
            archived,
            reason: 'per-ticket-chain-end',
            ...(code === '' ? {} : { code }),
            at,
          })
        }
      } catch { /* event best-effort */ }
    }
    // ring 列表（读取 live 最终态；报告/看板/存档不再只写旧 managerSessionId）。
    let rings = []
    try {
      await withStateFn(workspace, (state) => {
        const live = isObject(state?.chains) ? state.chains[chainId] : undefined
        if (!isObject(live)) return false
        rings = managerRotation.normalizeChainManagers(live).map((row) => ({
          ring: row.ring,
          sessionId: row.sessionId,
          name: typeof row.name === 'string' ? row.name : '',
          archived: typeof row.archivedAt === 'string' && row.archivedAt !== '',
          ...(typeof row.archivedAt === 'string' && row.archivedAt !== '' ? { archivedAt: row.archivedAt } : {}),
        }))
        if (!isObject(live.cleanup)) live.cleanup = {}
        live.cleanup.managerRotation = { mode: 'per-ticket', chainEnded: true, rings, archivedNow, at }
        live.updatedAt = at
        return true
      })
    } catch (error) {
      traceFn(`manager rotated ${chainId}: per-ticket ring list write failed ${String(error)}`)
    }
    traceFn(`manager rotated ${chainId}: mode=per-ticket chain-end rings=${rings.map((row) => `r${row.ring}:${row.sessionId}`).join(',') || '(none)'} archivedNow=${archivedNow.length}`)
    return { ok: true, mode: 'per-ticket', rings, archivedNow }
  }

  /**
   * 里程碑自动退役：只归档插件记录的已终态 worker（排除活跃/manager/lead/已归档）；fail-soft、幂等、不阻断。
   * @param {string} workspace
   * @param {string} cause chain-terminal|ticket-terminal|...
   */
  async function milestoneAgentCleanup(workspace, cause, context = {}) {
    let cleanupResult = { ok: true, skipped: 'disabled' }
    if (agentCleanupMilestone.enabled === true && typeof agentCleanupMilestone.run === 'function') {
      try {
        cleanupResult = await agentCleanupMilestone.run({ workspace, cause, context, dryRun: false, includeOrphans: false })
        traceFn(`milestone cleanup ${cause}: archived=${cleanupResult?.archived ?? 0} skipped=${cleanupResult?.skipped ?? 0} failed=${cleanupResult?.failed ?? 0}`)
      } catch (error) {
        traceFn(`milestone cleanup ${cause} failed (fail-soft): ${String(error)}`)
        cleanupResult = { ok: false, code: 'internal' }
      }
    }
    // 早期版本：存档写入（里程碑顺序：报告→退役→压缩(现有路径)→存档→triage；失败 fail-soft）。
    if (typeof agentCleanupMilestone.archive === 'function') {
      try {
        const archived = await agentCleanupMilestone.archive({
          workspace,
          cause,
          context,
          retiredSessions: Array.isArray(cleanupResult?.archivedIds)
            ? cleanupResult.archivedIds.map((sessionId) => ({ sessionId, archivedAt: new Date().toISOString() }))
            : [],
        })
        traceFn(`milestone archive ${cause}: written=${archived?.written?.length ?? 0} skipped=${archived?.skipped?.length ?? 0} failed=${archived?.failed?.length ?? 0}`)
      } catch (error) {
        traceFn(`milestone archive ${cause} failed (fail-soft): ${String(error)}`)
      }
    }
    return cleanupResult
  }

  /**
   * 工单终态 ⇒ 秘书完成报告（幂等 + 冷唤醒 + 结构化降级；顶层过滤在 reportTerminalTicket 内）。
   * 永不抛，不影响工单状态。
   */
  async function reportCompletion(workspace, ticketId, cause) {
    // 早期版本 / F9-E E3：里程碑 followups 维护已随账本归档删除清退
    // （E1 停写 → E3 删字段/删旧函数）；旧 state 行已快照到 `.superagent/归档/<date>/followups-*.json`。
    // 早期版本 M 环：**延迟补注入（flushDeferred）已拆除**——压缩请求不再排队/延后，
    // 唯一触发点（链终态里程碑）当场判定（>35% 执行 / busy 立即返回 / ≤35% 零噪声）。
    // 早期版本 / 0.6.35 Ring3 C1：里程碑全量整理 env+habits —— 插件只注入一行整理提示（幂等去重），
    // 整理由 Lead 执行；失败 fail-soft，不影响完成报告/账本。
    // 早期版本 Ring3 attempt4（M2 修复）：触发口径对齐 `口径/记忆与档案口径.md` §8.4 / lead 早期 裁决⑤——
    // **仅顶层工单终态（`ticket.chainId` 空）触发，环级工单不触发**；链终态在 cleanupManagerChain 单独触发一次。
    try {
      if (typeof readStateFn === 'function' && typeof ticketId === 'string' && ticketId !== '') {
        const milestoneState = await readStateFn(workspace)
        const milestoneTicket = isObject(milestoneState?.tickets) && isObject(milestoneState.tickets[ticketId])
          ? milestoneState.tickets[ticketId]
          : undefined
        const milestoneChainId = typeof milestoneTicket?.chainId === 'string' ? milestoneTicket.chainId : ''
        if (milestoneTicket !== undefined && milestoneChainId === '') {
          const milestoneCause = cause ?? 'ticket-terminal'
          await promptLayersMilestone(workspace, milestoneCause, ticketId)
        }
      }
    } catch { /* never throws */ }
    // 早期版本 / 0.6.30：代码级里程碑「参考文档整理」——
    // **仅顶层工单**（`ticket.chainId` 为空）触发；环级工单不触发（lead 早期 裁决 ⑤，与 followups 同点）。
    try {
      if (typeof readStateFn === 'function' && typeof ticketId === 'string' && ticketId !== '') {
        const milestoneState = await readStateFn(workspace)
        const ticket = isObject(milestoneState?.tickets) && isObject(milestoneState.tickets[ticketId])
          ? milestoneState.tickets[ticketId]
          : undefined
        const ticketChainId = typeof ticket?.chainId === 'string' ? ticket.chainId : ''
        if (ticket !== undefined && ticketChainId === '') await docsTidyMilestone(workspace, cause ?? 'ticket-terminal')
        // 早期版本 D2-R2（P3 ⑤）：顶层工单终态（无链；环级工单不触发）⇒ 按映射清理该任务相关上下文（默认 dryRun）。
        if (ticket !== undefined && ticketChainId === '') await runContextCleanupMilestone({ workspace, ticketId, trigger: 'ticket-terminal' })
      }
    } catch { /* fail-soft：参考文档整理失败不影响完成报告/账本 */ }
    // 早期版本 M 环：**顶层工单终态（每票边界）压缩触发点已拆除**——
    // 旧 `delegateCompression({cause:'milestone', ticketId})` 调用删除（无链无法按链归属 ⇒ 不发起）。
    // 唯一压缩触发点 = 链终态里程碑（cleanupManagerChain）。
    // 早期版本 R3：**批次收口里程碑** = 顶层工单终态（既有里程碑点；与 docs-tidy/prompt-layers
    // 「仅顶层工单」同口径）⇒ 面板统一整理固定管道 + 产物两阶段清理（同里程碑幂等一次；fail-soft）。
    // ⛔ 环级工单不在此触发（链终态在 cleanupManagerChain 单独触发一次）。
    const runBatchCloseOrganize = async () => {
      try {
        if (typeof readStateFn !== 'function' || typeof ticketId !== 'string' || ticketId === '') return undefined
        const liveState = await readStateFn(workspace)
        const liveTicket = isObject(liveState?.tickets) && isObject(liveState.tickets[ticketId]) ? liveState.tickets[ticketId] : undefined
        if (liveTicket === undefined) return undefined
        const batchChainId = typeof liveTicket.chainId === 'string' ? liveTicket.chainId : ''
        if (batchChainId !== '') return undefined
        // attempt2 [审阅§4-2 修复]：`convertedToChain` 父单（父单职责=建链；链终态清理会对它 reportCompletion）
        // **不**再触发 batch-close 整理 —— 否则链终态与批次收口同刻各跑一遍全量管道（键不同不去重；
        // 语义幂等但重复 IO/重复审计）。该父单的产物由 chain-terminal 里程碑统一整理。
        const converted = isObject(liveTicket.convertedToChain) && typeof liveTicket.convertedToChain.chainId === 'string'
          ? liveTicket.convertedToChain.chainId
          : ''
        if (converted !== '') {
          traceFn(`milestone organize batch-close ${ticketId}: skipped=converted-to-chain(${converted})，由 chain-terminal 统一整理`)
          return undefined
        }
        return await milestoneOrganize({ workspace, trigger: 'batch-close', cause: 'batch-close', ref: ticketId })
      } catch {
        return undefined
      }
    }
    if (secretaryReport === undefined || typeof secretaryReport.injectOnce !== 'function') {
      await runBatchCloseOrganize()
      return { ok: false, code: 'no-report-deps' }
    }
    try {
      const reported = await reportTerminalTicket({
        workspace,
        ticketId,
        cause,
        config: secretaryReport.config,
        deps: {
          readState: typeof secretaryReport.readState === 'function' ? secretaryReport.readState : readStateFn,
          withState: typeof secretaryReport.withState === 'function' ? secretaryReport.withState : withStateFn,
          injectOnce: secretaryReport.injectOnce,
          coldNotice: secretaryReport.coldNotice,
          trace: typeof secretaryReport.trace === 'function' ? secretaryReport.trace : traceFn,
          // 早期版本 R4-B1：SECREPORT 目标统一解析依赖透传（缺省 ⇒ 旧路径逐字不变）。
          ...(typeof secretaryReport.resolveTarget === 'function' ? { resolveTarget: secretaryReport.resolveTarget } : {}),
        },
      })
      await runBatchCloseOrganize()
      return reported
    } catch (error) {
      traceFn(`secretary report ${String(ticketId)} failed: ${String(error)}`)
      await runBatchCloseOrganize()
      return { ok: false, code: 'internal', message: String(error) }
    }
  }

  /** 完成门禁参数：按票类型分级（§2 + Q9 三档）。
   *  - 类A（缺省/旧票）＝ evidence 三件套 + tests + summary 全强制（现状不变）；
   *  - 类B/C ＝ evidence/tests 不强制（summary 不放松；audit 另写 gate/*-exempt）；
   *  - 无 ticket 的旧调用 ⇒ 类A 保守默认（⛔ 不静默放宽）。
   */
  const gateOptions = (ticket) => gateOptionsForTicket(ticket)

  /**
   * 环 10：门禁豁免事件清单（一类票一次评估最多各一条；已发过的不重复发）。
   * @param {object} ticket
   * @param {object} options gateOptions 结果
   * @returns {Array<{kind:string, reason:string}>}
   */
  const gateExemptionsOf = (ticket, options) => {
    const deliveryClass = deliveryClassOf(ticket)
    if (deliveryClass === DELIVERY_CLASS.A) return []
    const reason = deliveryClass === DELIVERY_CLASS.C ? DELIVERY_CLASS_REASONS.VERIFY_ONLY : DELIVERY_CLASS_REASONS.CLASS_B
    const out = []
    if (options?.requireEvidence !== true) out.push({ kind: 'gate/evidence-exempt', reason })
    if (options?.requireTests !== true) out.push({ kind: 'gate/tests-exempt', reason })
    return out
  }

  /**
   * 环 10：过滤出**本票首次**命中（写 `ticket.flow.gateExemptionsEmitted` 账本，
   * 同票重复报告不重复发事件）。必须在 withState 事务内调用（直接改 ticket）。
   * @returns {Array<{kind:string, reason:string}>}
   */
  const takeFreshGateExemptions = (ticket, options) => {
    const all = gateExemptionsOf(ticket, options)
    if (all.length === 0) return []
    const prior = isObject(ticket.flow) && isObject(ticket.flow.gateExemptionsEmitted) ? ticket.flow.gateExemptionsEmitted : {}
    const fresh = all.filter((item) => prior[item.kind] !== true)
    if (fresh.length > 0) {
      ticket.flow = {
        ...(isObject(ticket.flow) ? ticket.flow : {}),
        gateExemptionsEmitted: { ...prior, ...Object.fromEntries(fresh.map((item) => [item.kind, true])) },
      }
    }
    return fresh
  }

  /**
   * 早期版本 R8：
   * 解析 lead 定向通知目标（安装门请求 / 失败上报秘书层共用；⛔ 不再忽略 `ticket`/`chain`）。
   *
   * 口径（单一来源 = `host/notification-address.js#resolveNotificationTargetOf`，复用
   * `host/injection-address.js` 的账本过滤/候选审计）：
   *  - **归属优先**：链 `chain.ownerSessionId` → 环票 `ticket.originSessionId` → 排链工单 origin →
   * 链 origin(≠链总管)；scope 通知另由调用方传 `scope.createdBy`/绑定链（scope 收口门用）；
   * 每个候选过 role/账本过滤 + 已归档排除（fail-closed，⛔ 不把总管/执行者当目标）；
   *  - **无归属 ⇒ fail-closed**（R1/T-20261205-676 用户裁定「兜底是建立 scope 那个会话，实在不行就报错都行」）：
   * 归属不可解析/已归档 ⇒ 结构化 `code`+`nextActions`、`resolvedVia='none'`（⛔ 不再回退 `state.leadSession`/工作区 lead）；
   *  - 返回 `{ok, sessionId, source, role, validated, resolvedVia, fallbackReason, code, considered, nextActions}`；
   *    `source` 仅在归属命中时给出（chain-owner/ticket-origin/...）。
   */
  async function resolveSecretarySessionIdFor(workspace, ticket, chain) {
    const ticketId = isNonEmptyString(ticket?.id) ? ticket.id.trim() : ''
    const chainId = isNonEmptyString(chain?.id) ? chain.id.trim() : (isNonEmptyString(ticket?.chainId) ? ticket.chainId.trim() : '')
    // 早期版本 R2-A1：归档集合单点读取（同一解析内复用；不可得 ⇒ []，fail-soft）。
    const archivedIdListOf = () => {
      try { return archivedIdsOf() } catch { return [] }
    }
    let state
    try {
      state = await readStateFn(workspace)
    } catch {
      state = undefined
    }
    if (!isObject(state)) {
      // state 不可读 ⇒ fail-closed（R1：⛔ 已无单例兜底；不伪造目标，resolvedVia 恒 none）。
      const legacy = await resolveInstallGateTargetSessionId({ workspace, state, archivedSessionIds: archivedIdListOf() })
      return {
        ...legacy,
        ...(legacy?.ok === true ? { source: null } : {}),
        resolvedVia: 'none',
        considered: [],
        originReason: 'state-unreadable',
      }
    }
    const resolved = await resolveNotificationTargetOf(
      state,
      {
        workspace,
        ...(ticketId === '' ? {} : { ticketId }),
        ...(chainId === '' ? {} : { chainId }),
        archivedSessionIds: archivedIdListOf(),
      },
    )
    // 早期版本 R8b（收敛版）：同一上下文跑统一回溯解析，作为 tracePath/objectRefs **可追踪审计**留痕；
    // ⛔ 不改既有目标选择语义/来源标签（m27/m77/m85-r8 断言不弱化）。
    let traced = { ok: false, sessionId: '', code: 'not-traced', tracePath: '', objectRefs: { chainId: null, ticketId: null, scopeId: null }, resolvedVia: 'none' }
    try {
      traced = traceOriginSession(state, { ...(ticketId === '' ? {} : { ticketId }), ...(chainId === '' ? {} : { chainId }) }, {
        archivedSessionIds: archivedIdListOf(),
      })
    } catch {
      /* trace 是审计增强，不阻断既有解析 */
    }
    const traceMeta = {
      tracePath: typeof traced.tracePath === 'string' ? traced.tracePath : '',
      objectRefs: isObject(traced.objectRefs) ? traced.objectRefs : { chainId: null, ticketId: null, scopeId: null },
      trace: {
        ok: traced.ok === true,
        sessionId: traced.sessionId ?? '',
        code: traced.code ?? null,
        resolvedVia: traced.resolvedVia ?? 'none',
      },
      traceResolvedVia: traced.ok === true ? traced.resolvedVia : (resolved?.ok === true ? 'legacyFallback' : 'none'),
    }
    const role = resolved?.ok === true ? installGateTargetRoleVerdictOf(state, resolved.sessionId, archivedIdListOf()) : undefined
    if (resolved?.ok === true && role?.ok !== true) {
      // 最后一道 role 门（fail-closed；理论上前面的 eligibility 已拦，防御性保留）。
      return {
        ok: false,
        sessionId: '',
        code: role?.code ?? 'install-gate/target-role-invalid',
        reason: role?.reason ?? 'role-invalid',
        role: role?.role,
        resolvedVia: 'none',
        considered: Array.isArray(resolved.considered) ? resolved.considered : [],
        source: null,
        validated: false,
        ...traceMeta,
      }
    }
    return {
      ...resolved,
      ...(role?.ok === true ? { role: role.role } : {}),
      ...(resolved?.ok === true ? {} : { resolvedVia: 'none' }),
      ...traceMeta,
    }
  }

  /**
   * 早期版本：注入秘书「安装请求」（安装审批门证据链核心）。
   *
   * 顺序：先账本（`chain.installGate` 已由 approve 事务写好）→ 解析 **lead/root 目标**（校验型；fail-closed）
   * → 注入（driver.injectOnce 幂等+冷唤醒）→ 失败降级 `notice needs_you` 到工单 origin → 回写
   * `chain.installGate.inject*` 证据（best-effort）。永不抛。
   *
   * 早期版本 R4 [Q2-⑤]：注入目标 = lead/root 且 role 已校验；解析失败 ⇒ `injectTarget:null/injectOk:false`，
   * 不再把总管/执行者会话当秘书目标（真机事故回归）。
   */
  async function injectInstallRequest({ workspace, ticket, chain, gate }) {
    const chainId = isNonEmptyString(chain?.id) ? chain.id : (isNonEmptyString(ticket?.chainId) ? ticket.chainId : '')
    const ticketId = isNonEmptyString(gate?.ticketId) ? gate.ticketId : (isNonEmptyString(ticket?.id) ? ticket.id : '')
    const text = buildInstallRequestMessage({ chain, ticket, gate, request: isObject(gate?.request) ? gate.request : {} })
    const key = `IGATE:${chainId || '?'}:${ticketId || '?'}`
    const targetResolution = await resolveSecretarySessionIdFor(workspace, ticket, chain)
    const targetSessionId = targetResolution?.ok === true ? targetResolution.sessionId : ''
    const resolvedVia = isNonEmptyString(targetResolution?.resolvedVia) ? targetResolution.resolvedVia : 'none'
    const targetSource = isNonEmptyString(targetResolution?.source) ? targetResolution.source : null
    const considered = Array.isArray(targetResolution?.considered) ? targetResolution.considered : []
    // 早期版本 R8b（收敛版）：
    // **可追踪审计字段**（复用既有 `chain/injection` 事件 kind；字段可选追加、无 migration）。
    const traceResolvedVia = isNonEmptyString(targetResolution?.traceResolvedVia)
      ? targetResolution.traceResolvedVia
      : (resolvedVia === 'attributed' ? 'legacyFallback' : 'none')
    const traceAudit = {
      targetSessionId: targetSessionId || null,
      sourceSessionId: resolvedVia === 'attributed' && targetSessionId !== '' ? targetSessionId : null,
      tracePath: isNonEmptyString(targetResolution?.tracePath) ? targetResolution.tracePath : '',
      objectRefs: isObject(targetResolution?.objectRefs) ? targetResolution.objectRefs : { chainId: null, ticketId: null, scopeId: null },
      resolvedVia: traceResolvedVia,
    }
    // **单一漏斗**（flow 域）：解析/role 门已完成，漏斗负责注入 + 审计字段；回退事件仍由本函数按既有语义落。
    let injected = {
      ok: false,
      code: isNonEmptyString(targetResolution?.code) ? targetResolution.code : LEAD_SESSION_MISSING_CODE,
    }
    if (targetSessionId !== '' && driver && typeof driver.injectOnce === 'function') {
      const notified = await flowLeadNotificationFunnel.notifyLead({
        workspace,
        point: 'INSTALLGATE',
        kind: 'chain/injection',
        key,
        text,
        target: {
          ok: targetResolution?.ok === true && targetSessionId !== '',
          sessionId: targetSessionId,
          source: targetSource ?? '',
          resolvedVia,
          tracePath: traceAudit.tracePath,
          objectRefs: traceAudit.objectRefs,
          considered,
          ...(targetResolution?.legacy === true ? { legacy: true } : {}),
        },
        emitEvent: false,
        injectOptions: {
          primitive: 'driver',
          point: 'INSTALLGATE',
          chainId,
          ticketId,
          // driver 契约 role 枚举=manager|secretary|executor；「秘书面（lead/root）」=既有 secretary 面。
          // 解析结果（lead/root 校验 + role 判定）另记 injectTargetRole/injectTargetSource 证据字段。
          targetRole: 'secretary',
          store: 'chain',
          audit: traceAudit,
        },
      })
      if (isObject(notified?.injected)) injected = notified.injected
    }
    let fallback = false
    if (injected?.ok !== true) {
      fallback = true
      try {
        await notice('needs_you', ticket, { text })
      } catch (error) {
        /* notice best-effort：降级通知失败不改变安装门结果（fallback 已置 true）；只留痕。 */
        traceFn(`install gate notice fallback failed (fail-soft) ${key}: ${String(error)}`)
      }
    }
    // 早期版本 R8：**回退留痕**——
    // 归属解析不可用 ⇒ 回退 state.leadSession（或既有 lead resolver）时写一条既有 `chain/injection` 事件
    // （⛔ 不新增 kind）：point=INSTALLGATE、target=**实际投递目标**（无 driver 投递 ⇒ null）、
    // resolvedVia + targetSource + fallbackReason + considered 摘要（审计可查为什么不是 origin）。
    // 早期版本 R8b：另附 `targetSessionId/sourceSessionId/tracePath/objectRefs/traceResolvedVia`（可追踪到最初会话）。
    if (resolvedVia !== 'attributed') {
      try {
        await appendEventFn(workspace, {
          kind: 'chain/injection',
          point: 'INSTALLGATE',
          key,
          target: injected?.ok === true && targetSessionId !== '' ? targetSessionId : null,
          targetSessionId: injected?.ok === true && targetSessionId !== '' ? targetSessionId : null,
          sourceSessionId: traceAudit.sourceSessionId,
          tracePath: traceAudit.tracePath,
          objectRefs: traceAudit.objectRefs,
          traceResolvedVia,
          mode: typeof injected?.mode === 'string' ? injected.mode : (fallback ? 'notice' : null),
          ok: injected?.ok === true,
          delivery: injected?.ok === true ? (injected?.delivered === false ? 'deduped' : 'delivered') : 'failed',
          delivered: injected?.ok === true && injected?.delivered !== false,
          label: 'install-gate',
          resolvedVia,
          targetSource,
          ...(isNonEmptyString(targetResolution?.fallbackReason) ? { fallbackReason: targetResolution.fallbackReason } : {}),
          considered: considered.slice(-12),
          chainId: chainId === '' ? null : chainId,
          ticketId: ticketId === '' ? null : ticketId,
          ...(injected?.code === undefined ? {} : { error: injected.code }),
          at: now(),
        })
      } catch {
        /* 事件 best-effort（不阻断安装门流程） */
      }
    }
    traceFn(`install gate inject ${key} -> ${targetSessionId || '-'} via=${resolvedVia} source=${targetSource ?? '-'} role=${targetResolution?.role ?? '-'} ok=${injected?.ok === true}${fallback ? ' fallback=notice' : ''}${injected?.code ? ` code=${injected.code}` : ''}${targetResolution?.reason ? ` reason=${targetResolution.reason}` : ''}`)
    // 注入证据回写（只改 inject* 字段，不动 gate 状态）。
    // 早期版本 R4 [Q2-⑤]：injectTargetRole/injectTargetSource/injectResolveCode 如实记录解析结果（fail-closed 可审计）。
    // 早期版本 R8：origin 命中 ⇒ injectTargetSource=origin 类标签（chain-owner/ticket-origin/...）；
    // 回退 ⇒ lead-session-fallback（事件另带 resolvedVia/considered 留痕）。
    try {
      await withStateFn(workspace, (state) => {
        const live = isNonEmptyString(chainId) ? state?.chains?.[chainId] : undefined
        if (!isObject(live) || !isObject(live.installGate)) return false
        live.installGate.injectKey = key
        live.installGate.injectTarget = targetSessionId || null
        live.installGate.injectOk = injected?.ok === true
        live.installGate.injectMode = typeof injected?.mode === 'string' ? injected.mode : (fallback ? 'notice' : null)
        live.installGate.injectTargetRole = targetResolution?.role ?? null
        live.installGate.injectTargetSource = targetSource
        live.installGate.injectResolveCode = targetResolution?.ok === true ? null : (targetResolution?.code ?? LEAD_SESSION_MISSING_CODE)
        live.installGate.injectedAt = now()
        live.updatedAt = now()
        return true
      })
    } catch (error) {
      traceFn(`install gate inject record failed ${key}: ${String(error)}`)
    }
    return {
      ok: injected?.ok === true,
      key,
      target: targetSessionId || null,
      targetRole: targetResolution?.role ?? null,
      targetSource,
      resolvedVia,
      resolved: targetResolution?.ok === true,
      ...(targetResolution?.ok === true ? {} : { resolveCode: targetResolution?.code ?? LEAD_SESSION_MISSING_CODE }),
      mode: typeof injected?.mode === 'string' ? injected.mode : (fallback ? 'notice' : null),
      fallback,
      considered,
      tracePath: traceAudit.tracePath,
      objectRefs: traceAudit.objectRefs,
      traceResolvedVia,
      ...(injected?.code === undefined ? {} : { code: injected.code }),
      text,
    }
  }

  /** 门禁失败原因列表（永远非空）。 */
  function gateReasonsOf(gate) {
    return Array.isArray(gate?.reasons) && gate.reasons.length > 0 ? gate.reasons : [gate?.code ?? gate?.message ?? 'gate failed']
  }

  /** 证据字符串 → `{path, sha256, bytes}`（就地写回 `ticket.result.evidence`；不抛）。 */
  async function enrichEvidence(workspace, ticket) {
    try {
      if (!Array.isArray(ticket?.result?.evidence)) return
      const enriched = []
      for (const item of ticket.result.evidence) {
        if (typeof item === 'string' && item !== '') {
          const absolute = /^[A-Za-z]:[\\/]/.test(item) ? item : join(workspace, item)
          const hashed = await hash(absolute)
          enriched.push(hashed && hashed.ok ? { path: item, sha256: hashed.sha256, bytes: hashed.bytes } : item)
        } else {
          enriched.push(item)
        }
      }
      ticket.result.evidence = enriched
      //  M4 完成门禁/看板读的是契约字段 `ticket.evidence`（`{path,sha256,bytes}`），
      // 而执行者报告把证据放在 `result.evidence`。这里同步一份（**同一 path 的旧条目被新条目原位覆盖、
      // 其它 path 追加**），否则 requireEvidence:true 永远拿不到报告证据（早期版本a 之前靠 requireEvidence:false 绕过）。
      // 覆盖语义**只此一处**：与 `attachEvidence` 共用 `gates.js#mergeEvidenceByPath`（键 = `evidenceKey`，只比 path）。
      // 旧脏条目（如 `{path,note}`）在该 path 被重报时自然消失；缺 sha256/bytes 的条目**不补算**，仍由 evaluateCompletion 拒。
      const merged = mergeEvidenceByPath(ticket.evidence, enriched)
      ticket.evidence = merged.evidence
    } catch (error) {
      traceFn(`evidence enrich failed ${ticket?.id}: ${String(error)}`)
    }
  }

    /** 早期版本 / F9-E E3：`recordFollowupOverflows` 已删除（followups 机制退役；⛔ 不再有 `chain/followup-overflow` 事件写点）。 */

  /** 读一条链的快照（不抛）。 */
  async function chainSnapshotOf(workspace, chainId) {
    try {
      if (typeof chainId !== 'string' || chainId === '') return undefined
      const state = await readStateFn(workspace)
      const chain = state?.chains?.[chainId]
      return isObject(chain) ? clone(chain) : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 早期环2：审阅**交不到总管**（未注册/未就绪/繁忙未接手）⇒ 该等待表示为 queued。
   *
   * 环票/链从 running 转 `queued` + `queuedReason`（manager-ring-unregistered / manager-busy）；
   * 保留 `ticket.review={state:'pending'}` 内部标记（看板明细/审计）。总管接手审阅后由
   * `restoreReviewHandoff` 立即回 running（见 handleChainManagersSet）。⛔ 不是失败（不 needs_you、不告警）。
   *
   * @returns {Promise<{ok:boolean, code?:string, chainId?:string, ticketId?:string}>}
   */
  async function deferReviewHandoff({ workspace, ticketId, chainId, reason }) {
    try {
      if (!isNonEmptyString(workspace) || !isNonEmptyString(ticketId)) return { ok: false, code: 'bad-input' }
      const queuedReason = isNonEmptyString(reason) ? reason : 'manager-busy'
      const out = await withStateFn(workspace, (state) => {
        const live = ticketsNs.getTicket(state, ticketId)
        if (!isObject(live)) return { ok: false, code: 'not-found' }
        const at = now()
        let ticketChanged = false
        if (statusNorm.fromTicketStatus(live.status) === 'running') {
          const moved = ticketsNs.transition(state, live, 'queued', { queuedReason, queuedAt: at })
          ticketChanged = moved?.ok === true && moved.changed !== false
        } else {
          live.queuedReason = queuedReason
          live.queuedAt = at
          live.updatedAt = at
          ticketChanged = true
        }
        let chainChanged = false
        const liveChain = isNonEmptyString(chainId) ? state.chains?.[chainId] : undefined
        if (isObject(liveChain)) {
          const chainStatus = statusNorm.fromChainStatus(liveChain)
          if (chainStatus === 'running') {
            liveChain.status = 'queued'
            liveChain.queuedReason = queuedReason
            liveChain.queuedAt = at
            liveChain.updatedAt = at
            chainChanged = true
          }
        }
        return { ok: true, ticketChanged, chainChanged, chainId: isNonEmptyString(chainId) ? chainId : null }
      })
      try {
        await appendEventFn(workspace, {
          kind: 'chain/review-handoff-wait',
          ticketId,
          chainId: isNonEmptyString(chainId) ? chainId : null,
          queuedReason,
          at: now(),
        })
      } catch { /* best-effort */ }
      traceFn(`review handoff waiting ${ticketId}: queued(reason=${queuedReason})`)
      return { ok: true, ...(isObject(out) ? out : {}), ticketId, chainId: isNonEmptyString(chainId) ? chainId : '' }
    } catch (error) {
      traceFn(`review handoff defer failed ${ticketId}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * 早期环2：审阅等待中（queued+review=pending）的总管已接手 ⇒ 环票/链立即回 running
   * 并补投审阅请求。失败 ⇒ 继续以 queued 表示等待（不 failed、不升级）。
   *
   * @returns {Promise<{ok:boolean, code?:string}>}
   */
  async function restoreReviewHandoff({ workspace, ticketId, chainId, managerSessionId, report }) {
    try {
      if (!isNonEmptyString(workspace) || !isNonEmptyString(ticketId)) return { ok: false, code: 'bad-input' }
      const moved = await withStateFn(workspace, (state) => {
        const live = ticketsNs.getTicket(state, ticketId)
        if (!isObject(live)) return { ok: false, code: 'not-found' }
        const at = now()
        if (statusNorm.fromTicketStatus(live.status) === 'queued') {
          const resumed = ticketsNs.transition(state, live, 'running', {
            flow: { ...(isObject(live.flow) ? live.flow : {}), reviewResumedAt: at },
          })
          if (resumed.ok === false) return { ok: false, code: resumed.code }
        }
        delete live.queuedReason
        live.updatedAt = at
        const liveChain = isNonEmptyString(chainId) ? state.chains?.[chainId] : undefined
        if (isObject(liveChain) && statusNorm.fromChainStatus(liveChain) === 'queued') {
          liveChain.status = 'running'
          delete liveChain.queuedReason
          liveChain.updatedAt = at
        }
        return { ok: true }
      })
      if (moved?.ok !== true) return moved
      const injected = driver
        ? await driver.onExecutorReported({
          workspace,
          ticket: (await readStateFn(workspace))?.tickets?.[ticketId] ?? {},
          chain: isNonEmptyString(chainId) ? (await readStateFn(workspace))?.chains?.[chainId] : undefined,
          report: isObject(report) ? report : { state: 'done' },
          ...(isNonEmptyString(managerSessionId) ? { managerSessionId } : {}),
        })
        : { ok: false, code: 'no-driver' }
      if (!injected || injected.ok !== true) {
        await deferReviewHandoff({ workspace, ticketId, chainId, reason: 'manager-busy' })
        return { ok: false, code: injected?.code ?? 'inject-failed' }
      }
      traceFn(`review handoff resumed ${ticketId}: running (manager=${managerSessionId || '-'})`)
      return { ok: true }
    } catch (error) {
      traceFn(`review handoff restore failed ${ticketId}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * 执行者报告（`superagent_report`）的 host 侧处理：门禁 → 审阅门/旧路径 → 通知 → 链推进 → 注入。
   *
   * @param {{workspace:string, ticketId:string, report:object, workerSessionId?:string}} input
   * @returns {Promise<object>} outcome（`{ok,to,ticket,...}`；永不抛）
   */
  async function handleReport(input = {}) {
    if (typeof withStateFn !== 'function') return { ok: false, code: 'not-configured', message: 'flow core: withState 未注入' }
    const workspace = input.workspace
    const ticketId = input.ticketId
    const report = isObject(input.report) ? input.report : {}
    const workerSessionId = input.workerSessionId
    let outcome
    try {
      outcome = await withStateFn(workspace, async (state) => {
        const ticket = ticketsNs.getTicket(state, ticketId)
        if (!ticket) return { ok: false, code: 'not-found', message: `工单 ${ticketId} 不存在` }
        // 早期环3 [design-card §C.4-3]：已暂停票的迟到报告一律忽略（暂停期零推进；恢复后由 resume 回放/补推）。
        if (statusNorm.fromTicketStatus(ticket.status) === 'paused') {
          return { ok: true, changed: false, skipped: 'ticket-paused', paused: true, ticket: clone(ticket) }
        }
        const resultPatch = reportResult(report)
        // 早期版本 / F9-E E1：执行者报告 `suggestions[]`
        // **必带证据**（file:line / sha256 / 复现）。host 唯一校验入口 ⇒ 有效行进 `result.suggestions`
        // （供链/工单终态报告「补漏上报」段聚合）；无证据行拒收（不入账）并留痕 `result.suggestionsRejected`。
        const suggestionsInput = report.suggestions
        if (suggestionsInput !== undefined) {
          const parsedSuggestions = normalizeReportSuggestions(suggestionsInput)
          resultPatch.suggestions = parsedSuggestions.accepted
          if (parsedSuggestions.rejected.length > 0) {
            resultPatch.suggestionsRejected = parsedSuggestions.rejected.map((row) => ({ ...row, at: now() }))
            traceFn(`report suggestions rejected ${ticketId}: ${parsedSuggestions.rejected.length} 条（缺证据/不可核 ⇒ 不入账；留痕 result.suggestionsRejected）`)
          }
        }
        ticket.result = { ...(ticket.result ?? {}), ...resultPatch }
        if (suggestionsInput !== undefined && !Array.isArray(resultPatch.suggestionsRejected)) delete ticket.result.suggestionsRejected
        // 早期版本 / F9-E E1：执行者 `nextSteps` **不再自动落链 followups**（停写；读兼容保留）。
        // nextSteps 仍由 reportResult 写入 `ticket.result.nextSteps`（审阅/报告可读）；补漏走 `suggestions[]`。
        if (Array.isArray(report.nextSteps) && report.nextSteps.length > 0) {
          traceFn(`nextSteps not auto-landed ${ticketId}: followups 自动落链已停（F9-E E1；补漏走 suggestions[]）`)
        }
        const target = reportTarget(report)
        if (target === undefined) {
          ticket.updatedAt = now()
          return { ok: true, changed: false, ticket: clone(ticket) }
        }
        const to = target.to
        const needsYouReason = target.reason
        // C-20261203-481（E）/授权文档 §三 E：`superagent_report` 各路径（done / failed / needs_you）补写
        //   「本环已写入文件清单 + 写入会话」到票 notes —— 与 ticket_stop/ticket_retry 三处**同一 helper**。
        //  - 落点 = 本次报告的 withState 写事务内；pendingDecision/reportedAt 在**调用之后**写，
        //    ⇒ 门禁失败/审阅门/类C 误标等提前 return 的行不覆盖自动补写文本（避免 {sessionId} 等占位串被注入）。
        //  - {sessionId} 取 `attempts[].sessionId`（helper 内部；⛔ 不用当前调用会话 id 冒充）；
        //    files = `result.files` + evidence path（E-2）；两源皆空 ⇒ helper 不追加（⛔ 空行/⛔ 伪造），并如实返回 false。
        //  - 取舍（C-20261203-481 复审）：下面传的 `sessionId: workerSessionId` **只是 note 作者**（note.sessionId），
        //    写入会话行只从 `attempts[].sessionId` 派生；无 attempts 时 helper 不写会话行（生产上「有报告」必然
        //    已有 attempts：本文件调用方 `apply-wire-4.js#onReport` 恒给非空 workerSessionId，⛔ 两字段不得混用）。
        // 早期环3 ——
        // 暂停请求已到（ticket.pauseRequested）且本次报告有终态目标（done/failed/needs_you）⇒ 报告先落账
        // （result 已写入）后**冻结在该票**：置 paused(pausedFrom=原状态，保留 result/attempts/review 证据)，
        // ⛔ 不走 done/advance、不注入审阅；报告快照落 `flow.pausedFreeze.report` 供 resume 后回放（不丢完成/失败语义）。
        if (pauseCore.hasPauseRequest(ticket)) {
          const frozen = pauseCore.freezePauseRequestedTicket(state, ticket, {
            at: now(),
            by: 'pause-boundary',
            reportedTo: to,
            reportedReason: needsYouReason ?? '',
            report,
            source: 'report',
          })
          if (frozen.ok === true && frozen.frozen === true) {
            const liveChain = isNonEmptyString(ticket.chainId) ? state.chains?.[ticket.chainId] : undefined
            return {
              ok: true,
              changed: true,
              to: 'paused',
              paused: true,
              frozenFrom: frozen.from ?? 'running',
              ticket: clone(ticketsNs.getTicket(state, ticketId)),
              chain: isObject(liveChain) ? clone(liveChain) : undefined,
            }
          }
          if (frozen.ok === false) return { ok: false, code: frozen.code, message: frozen.message }
        }
        // ① M4/早期版本b 完成门禁：证据三件套 + 测试证据（cmd+exit），不过 ⇒ 停 needs_you，**不进审阅**。
        // 环 10：门禁参数按票类型（类A 全强制；类B/C evidence+tests 豁免、summary 不放松）。
        // 类C verifyOnly 误标（报告声明改了非 `_tmp/` 文件）⇒ 降回类A 门禁 + 转人工审阅 + 告警。
        if (to === 'done') {
          await enrichEvidence(workspace, ticket)
          const deliveryClass = deliveryClassOf(ticket)
          const writeCheck = deliveryClass === DELIVERY_CLASS.C
            ? verifyOnlyWriteCheck(ticket, { workspace })
            : { misMark: false, files: [], violations: [] }
          const gateOpts = writeCheck.misMark ? gateOptionsForTicket({ deliveryClass: DELIVERY_CLASS.A }) : gateOptions(ticket)
          const gate = evaluate(state, ticket, gateOpts)
          if (!gate || gate.ok === false) {
            const reasons = gateReasonsOf(gate)
            const parked = ticketsNs.transition(state, ticket, 'needs_you', {
              needsYouReason: 'user-question',
              pendingDecision: {
                question: `完成门禁未通过：${reasons.join('；')}`,
                options: ['修复后重试'],
                recommendation: '修复后重试',
                at: now(),
              },
            })
            if (parked.ok === false) return { ok: false, code: parked.code, message: parked.message }
            const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(ticketsNs.getTicket(state, ticketId), {
              sessionId: workerSessionId,
              at: now(),
              includeEvidence: true,
            })
            return { ok: true, changed: true, to: 'needs_you', needsYouReason: 'user-question', gateFailed: true, gate, ticket: clone(ticketsNs.getTicket(state, ticketId)), deliveryClass, workerWriteSourceNoteAdded }
          }
          // 门禁豁免命中（类B/C 且未误标）⇒ 事务后写一次审计事件（同票同类只发一次）。
          const freshExemptions = writeCheck.misMark ? [] : takeFreshGateExemptions(ticket, gateOpts)
          // ② 类C 免总管审阅：门禁通过即自动通过（review/auto-approved），链照常推进/终态（里程碑照常触发）。
          const autoApprove = deliveryClass === DELIVERY_CLASS.C && writeCheck.misMark !== true
          // ③  顺序硬性化：链工单 done ⇒ 先等总管审阅（类C 除外）。
          // 审阅等待 = **正常进行（running）**（按用户要求）；环票内部保留 `review.state=pending`
          // 标记（看板明细/审计），⛔ 不计 needs_you、不告警、⛔ 不设 paused(review-pending)（裁定 7 作废设计卡主案）。
          if (isNonEmptyString(ticket.chainId) && reviewEnabled && !autoApprove) {
            const at = now()
            const chain = state.chains?.[ticket.chainId]
            const review = { ...(isObject(ticket.review) ? ticket.review : {}), state: 'pending', requestedAt: at }
            const moved = ticketsNs.transition(state, ticket, 'running', {
              review,
              flow: { ...(isObject(ticket.flow) ? ticket.flow : {}), reportedAt: at },
              pendingDecision: {
                question: `待总管审阅（${ticket.id}）：审阅通过后自动更新链状态 → 压缩记忆 → 派下一环`,
                options: ['approve', 'reject'],
                recommendation: '',
                at,
              },
            })
            if (moved.ok === false) return { ok: false, code: moved.code, message: moved.message }
            const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(ticketsNs.getTicket(state, ticketId), {
              sessionId: workerSessionId,
              at: now(),
              includeEvidence: true,
            })
            return {
              ok: true,
              changed: true,
              to: 'running',
              reviewPending: true,
              workerWriteSourceNoteAdded,
              ticket: clone(ticketsNs.getTicket(state, ticketId)),
              chain: isObject(chain) ? clone(chain) : undefined,
              deliveryClass,
              gateExemptions: freshExemptions,
              // 类C 误标但无审阅门可承接（非链票/审阅门关）⇒ 下方 needs_you 分支处理；这里只带事实。
              ...(writeCheck.misMark ? { verifyOnlyMisMark: writeCheck } : {}),
            }
          }
          // ④ 类C 误标且无链审阅可承接 ⇒ 转人工审阅（needs_you，不自动 done；⛔ 标记不得绕过写面管控）。
          if (writeCheck.misMark && !(isNonEmptyString(ticket.chainId) && reviewEnabled)) {
            const at = now()
            const parked = ticketsNs.transition(state, ticket, 'needs_you', {
              needsYouReason: 'user-question',
              result: ticket.result,
              pendingDecision: {
                question: `verifyOnly 误标：工单标为类C（只读验证），但报告声明改了非 _tmp 文件（${writeCheck.violations.slice(0, 3).join('、') || '（未列出）'}）⇒ 需人工审阅（已按类A 门禁复核）。`,
                options: ['人工审阅后重报', '改为类A 重报'],
                recommendation: '人工审阅后重报',
                at,
              },
              flow: { ...(isObject(ticket.flow) ? ticket.flow : {}), reportedAt: at },
            })
            if (parked.ok === false) return { ok: false, code: parked.code, message: parked.message }
            const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(ticketsNs.getTicket(state, ticketId), {
              sessionId: workerSessionId,
              at: now(),
              includeEvidence: true,
            })
            return {
              ok: true,
              changed: true,
              to: 'needs_you',
              needsYouReason: 'user-question',
              ticket: clone(ticketsNs.getTicket(state, ticketId)),
              deliveryClass,
              verifyOnlyMisMark: writeCheck,
              workerWriteSourceNoteAdded,
            }
          }
          // 非链工单（或审阅门关闭 / 类C 免审）：旧路径 门禁 → 落档 → done
          ticket.flow = { ...(isObject(ticket.flow) ? ticket.flow : {}), reportedAt: now() }
          if (autoApprove) {
            const at = now()
            ticket.review = { ...(isObject(ticket.review) ? ticket.review : {}), state: 'auto-approved', reason: DELIVERY_CLASS_REASONS.VERIFY_ONLY, decidedAt: at }
            // `flow.reviewedAt` = 「审阅已通过」的事实时点；类C 自动通过同样写（advance 顺序守卫要求，
            // ⛔ 不得绕过守卫；自动通过的审计另见 review/auto-approved 事件）。
            ticket.flow = { ...ticket.flow, reviewedAt: at, reviewAutoApprovedAt: at }
          }
          if (memory) {
            const synced = await memory.onTicketEnd(workspace, { ...ticket, status: 'done' })
            if (!synced || synced.ok === false) {
              // 早期环2：写路径只写六态 ⇒ 档案落档失败 = needs_you(memory-blocked)。
              const blocked = ticketsNs.transition(state, ticket, 'needs_you', {
                needsYouReason: 'memory-blocked',
                error: `memory sync failed: ${synced?.code ?? 'unknown'} ${synced?.message ?? ''}`.trim(),
                pendingDecision: {
                  question: '档案落档失败：请修复 .superagent/memory 的权限/内容后重试本工单',
                  options: ['修复后重试'],
                  recommendation: '修复后重试',
                  at: now(),
                },
              })
              if (blocked.ok === false) return { ok: false, code: blocked.code, message: blocked.message }
              const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(ticketsNs.getTicket(state, ticketId), {
                sessionId: workerSessionId,
                at: now(),
                includeEvidence: true,
              })
              return { ok: true, changed: true, to: 'needs_you', needsYouReason: 'memory-blocked', memory: synced, ticket: clone(ticketsNs.getTicket(state, ticketId)), deliveryClass, workerWriteSourceNoteAdded }
            }
          }
          const moved = ticketsNs.transition(state, ticket, 'done', {
            result: ticket.result,
            flow: ticket.flow,
            ...(autoApprove && isObject(ticket.review) ? { review: ticket.review } : {}),
          })
          if (moved.ok === false) return { ok: false, code: moved.code, message: moved.message }
          // C-20261203-481（E）：落 done 后补写「本环写入文件清单 + 写入会话」（两源皆空 ⇒ 不写，helper 返回 false）。
          const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(ticketsNs.getTicket(state, ticketId), {
            sessionId: workerSessionId,
            at: now(),
            includeEvidence: true,
          })
          // 早期版本 / F9-B R4：票/链驱动 changes + R-1 依赖满足复算
          // （pending→ready；同一事务、幂等），供事务后既有 `scope/updated` 审计落账。
          const scopeReadiness = scopes.recomputeScopeItemReadinessInStateOf(state)
          return {
            ok: true,
            changed: true,
            to: 'done',
            workerWriteSourceNoteAdded,
            ticket: clone(ticketsNs.getTicket(state, ticketId)),
            deliveryClass,
            gateExemptions: freshExemptions,
            reviewAutoApproved: autoApprove,
            scopeItemStates: Array.isArray(moved.scopeItemStates) ? moved.scopeItemStates : [],
            scopeReadinessChanges: scopeReadiness.changed,
          }
        }
        // failed / needs_you（执行者主动提问）：**写路径只写六态** ⇒ needs_you(+reason)。
        const patch = { result: ticket.result }
        patch.needsYouReason = needsYouReason ?? 'unknown'
        if (needsYouReason === 'failed') patch.error = report.summary ?? 'failed'
        if (needsYouReason === 'user-question') {
          patch.flow = { ...(isObject(ticket.flow) ? ticket.flow : {}), reportedAt: now() }
          patch.pendingDecision = {
            question: report.question ?? report.summary ?? '',
            options: [],
            recommendation: '',
            at: now(),
          }
        }
        const moved = ticketsNs.transition(state, ticket, to, patch)
        if (moved.ok === false) return { ok: false, code: moved.code, message: moved.message }
        if (needsYouReason === 'failed' && memory) {
          const written = await memory.onTicketEnd(workspace, { ...ticketsNs.getTicket(state, ticketId), status: 'needs_you', needsYouReason: 'failed' })
          if (!written || written.ok === false) traceFn(`memory history(needs_you/failed) skipped ${ticketId}: ${written?.code ?? 'unknown'}`)
        }
        const chain = isNonEmptyString(ticket.chainId) ? state.chains?.[ticket.chainId] : undefined
        // C-20261203-481（E）：failed / needs_you 报告同样补写（同一 helper；两源皆空 ⇒ 不写）。
        const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(ticketsNs.getTicket(state, ticketId), {
          sessionId: workerSessionId,
          at: now(),
          includeEvidence: true,
        })
        // 早期版本 / F9-B R4：票状态驱动 item.state（running 保持；⛔ 不写 abandoned）+ R-1 复算（幂等）。
        const scopeReadiness = scopes.recomputeScopeItemReadinessInStateOf(state)
        return {
          ok: true,
          changed: true,
          to,
          needsYouReason,
          workerWriteSourceNoteAdded,
          ticket: clone(ticketsNs.getTicket(state, ticketId)),
          chain: isObject(chain) ? clone(chain) : undefined,
          scopeItemStates: Array.isArray(moved.scopeItemStates) ? moved.scopeItemStates : [],
          scopeReadinessChanges: scopeReadiness.changed,
        }
      })
    } catch (error) {
      return { ok: false, code: 'internal', message: String(error) }
    }
    traceFn(`report ${ticketId} state=${report?.state} -> ${outcome.to ?? 'progress'}${outcome.reviewPending ? ' (review pending)' : ''}${outcome.paused ? ' (frozen by pause request)' : ''}`)
    // 早期版本 / F9-B R4：票终态驱动 item.state + 依赖满足复算 ⇒ 既有 `scope/updated` 审计（before/after；
    // ⛔ 新事件 kind）。best-effort：审计失败不改报告结果。
    if (outcome.ok === true) {
      await emitScopeItemStateEvents(workspace, outcome.scopeItemStates, {
        reason: `ticket-${outcome.to ?? 'report'}`,
        by: ticketId,
      })
      await emitScopeItemStateEvents(workspace, outcome.scopeReadinessChanges, {
        reason: 'readiness-recompute',
        by: ticketId,
      })
    }
    if (outcome.ok && outcome.to) {
      // 环 10：轻量通道审计/告警（事务提交后 best-effort 落事件；⛔ 不静默）。
      //  - 门禁豁免命中 ⇒ gate/evidence-exempt、gate/tests-exempt（含票号/票类型/原因）；
      //  - 类C 免审自动通过 ⇒ review/auto-approved（reason=verify-only）；
      //  - 类C 误标 ⇒ review/auto-approve-blocked + 通知告警（转人工审阅）。
      if (Array.isArray(outcome.gateExemptions) && outcome.gateExemptions.length > 0) {
        await emitGateExemptionEvents({
          workspace,
          ticket: outcome.ticket,
          exemptions: outcome.gateExemptions,
          surface: outcome.reviewPending === true ? 'report-review-pending' : 'report-done',
        })
      }
      if (outcome.reviewAutoApproved === true) {
        await emitReviewAutoApprovedEvent({ workspace, ticket: outcome.ticket })
      }
      if (isObject(outcome.verifyOnlyMisMark) && outcome.verifyOnlyMisMark.misMark === true) {
        await emitVerifyOnlyMisMarkEvent({ workspace, ticket: outcome.ticket, violations: outcome.verifyOnlyMisMark.violations })
        await notice('needs_you', outcome.ticket, {
          text: `verifyOnly 误标告警：工单 ${ticketId} 标为类C（只读验证）但报告声明改了非 _tmp 文件（${outcome.verifyOnlyMisMark.violations.slice(0, 3).join('、') || '（未列出）'}）⇒ 已转人工审阅并按类A 门禁复核；⛔ 不得用 verifyOnly 绕过写面管控。`,
        })
        traceFn(`verify-only mis-mark ${ticketId}: ${outcome.verifyOnlyMisMark.violations.join(',')}`)
      }
      // A2 分支⑤：执行者 done 报告未过完成门禁（工单回 needs_you(user-question)，状态已落账）⇒ 统一失败上报。
      if (outcome.gateFailed === true) {
        await reportFailureOf({
          workspace,
          branch: 'report-gate-failed',
          code: 'gate-failed',
          message: `执行者报告完成门禁未通过：${gateReasonsOf(outcome.gate).join('；')}`,
          ticket: outcome.ticket,
          stateUpdated: true,
          initiatorSessionId: statusNorm.textOf(outcome.ticket?.originSessionId),
        })
      }
      if (outcome.to === 'paused') {
        // 早期环3 [design-card §C.4-2 边界①]：边界冻结成功 ⇒ 审计 `pause/applied`（事务已提交）；
        // ⛔ 不通知、不推进链、不注入审阅（暂停期零推进/零注入）。
        try {
          await appendEventFn(workspace, {
            kind: 'pause/applied',
            objectType: 'ticket',
            objectId: ticketId,
            from: typeof outcome.frozenFrom === 'string' ? outcome.frozenFrom : 'running',
            to: 'paused',
            reason: 'user',
            source: 'report-boundary',
            at: now(),
          })
        } catch { /* 审计 best-effort */ }
        return outcome
      }
      if (outcome.reviewPending) {
        // 早期环3 [design-card §C.4-2 边界②]：暂停请求与报告并发 ⇒ 审阅注入前重读票；
        // 已 paused ⇒ **不注入审阅请求**（票 paused(review-pending 保留) 由 resume 后补投，driver 幂等键去重）。
        let freshTicket
        try { freshTicket = (await readStateFn(workspace))?.tickets?.[ticketId] } catch { freshTicket = undefined }
        if (isObject(freshTicket) && statusNorm.fromTicketStatus(freshTicket.status) === 'paused') {
          traceFn(`I1 skipped ${ticketId}: ticket paused before review injection`)
          try {
            await appendEventFn(workspace, {
              kind: 'pause/applied',
              objectType: 'ticket',
              objectId: ticketId,
              from: 'running',
              to: 'paused',
              reason: 'user',
              source: 'review-injection-boundary',
              at: now(),
            })
          } catch { /* 审计 best-effort */ }
          return { ...outcome, reviewPending: false, pausedRace: true, ticket: clone(freshTicket) }
        }
        // I1：总管审阅请求（含窗口卡 + 审阅检查清单）。
        // 早期环2：审阅等待 = 正常进行（running）；**仅当审阅交不到总管**
        // （未注册/未就绪/繁忙未接手）才把该等待表示为 queued(+reason)，总管接手审阅后立即回 running。
        // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 模式按**当前环总管**解析注入目标；缺环 ⇒ 不 failed、不静默回落旧总管。
        const reviewTarget = typeof deps.resolveReviewManager === 'function'
          ? await deps.resolveReviewManager({ workspace, ticket: outcome.ticket, chain: outcome.chain })
          : undefined
        let handoffReason = ''
        // 早期版本 R5：注入结果 **delivered/deduped/failed 可区分**
        // （不再是「ok:true 就当已注入」）⇒ 回给 onReport 的进度行/看板用，并回写票面 `review.*`。
        let reviewInjection = { ok: false, delivery: 'failed', delivered: false, code: 'not-attempted', key: null }
        // H2（交接镜像）：I1 的正文与原投递目标（供镜像抄送判定「原目标已是新会话 ⇒ 不重复」）。
        let injectedText = ''
        let reviewTargetSessionId = ''
        if (reviewTarget?.perTicket === true && reviewTarget.ok !== true) {
          traceFn(`I1 skipped ${ticketId}: per-ticket ring manager missing (ring=${reviewTarget.ring})`)
          try {
            await appendEventFn(workspace, {
              kind: 'chain/ring-manager-missing',
              chainId: typeof outcome.ticket.chainId === 'string' ? outcome.ticket.chainId : null,
              ring: reviewTarget.ring ?? null,
              ticketId,
              at: now(),
            })
          } catch { /* best-effort */ }
          handoffReason = 'manager-ring-unregistered'
          reviewInjection = { ok: false, delivery: 'failed', delivered: false, code: 'manager-ring-unregistered', key: null }
          await notice('needs_you', outcome.ticket, {
            // G2b-2（S4）：原写死「per-ticket：…」⇒ 改轮换模式中性口径（per-ticket 每环 / per-chain 动态轮换都会走到这里，
            // 写死模式名会误导秘书）；工具名/处置步骤/queueReason 逐字不变。
            text: `环总管未注册：工单 ${ticketId} 第 ${reviewTarget.ring ?? '?'} 环的总管未注册，审阅请求未注入。请用 superagent_chain_managers_set 注册该环总管（链 ${outcome.ticket.chainId ?? '?'}）；注册后插件会补装总管面并补投审阅请求（该环票以 queued 表示等待，不是失败）。`,
            // 早期环6 [误报 needs_you]：审阅等待=queued 状态通知（环总管注册后自动补投，不是待裁项）。
            queueReason: 'manager-ring-unregistered',
          })
        } else {
          const injected = driver
            ? await driver.onExecutorReported({
              workspace,
              ticket: outcome.ticket,
              chain: outcome.chain,
              report,
              ...(typeof reviewTarget?.managerSessionId === 'string' && reviewTarget.managerSessionId !== ''
                ? { managerSessionId: reviewTarget.managerSessionId }
                : {}),
            })
            : { ok: false, code: 'no-driver' }
          const delivery = injected?.delivery === 'deduped'
            ? 'deduped'
            : (injected?.delivery === 'failed' ? 'failed' : (injected?.ok === true ? 'delivered' : 'failed'))
          injectedText = typeof injected?.text === 'string' ? injected.text : ''
          reviewTargetSessionId = isNonEmptyString(reviewTarget?.managerSessionId)
            ? reviewTarget.managerSessionId
            : (isNonEmptyString(outcome.chain?.managerSessionId) ? outcome.chain.managerSessionId : statusNorm.textOf(outcome.ticket?.managerSessionId))
          reviewInjection = {
            ok: injected?.ok === true,
            delivery,
            delivered: delivery === 'delivered',
            ...(isNonEmptyString(injected?.code) ? { code: injected.code } : {}),
            ...(isNonEmptyString(injected?.key) ? { key: injected.key } : {}),
            ...(isNonEmptyString(injected?.priorAt) ? { priorAt: injected.priorAt } : {}),
          }
          if (delivery === 'failed') {
            traceFn(`I1 injection failed ${ticketId}: ${injected?.code ?? 'unknown'}`)
            handoffReason = 'manager-busy'
            await notice('needs_you', outcome.ticket, {
              text: `总管审阅请求注入失败（${injected?.code ?? 'unknown'}）：审阅尚未交到总管，该环票以 queued 表示等待（不是失败）；请检查总管会话（manager）是否存在/在线，插件会在总管接手后恢复 running。`,
              // 早期环6 [误报 needs_you]：注入失败/等待接手=queued 状态通知（自动恢复，不是待裁项）。
              queueReason: 'manager-busy',
            })
          } else if (delivery === 'deduped') {
            // dedupe ≠ 本次送达：审计 + 票面标记由 chain-driver#markDedupedInjection 已写；
            // 这里补一条流程侧事件（可查「本次未投递、命中旧键」），不把等待改成 queued
            // （旧键此前确有一次成功投递，改成 queued 会重复通知；P0C 规则兜住总管真无声场景）。
            traceFn(`I1 deduped ${ticketId}: 本次未投递（命中旧幂等键${isNonEmptyString(injected?.priorAt) ? ` at=${injected.priorAt}` : ''}）`)
            try {
              await appendEventFn(workspace, {
                kind: 'chain/review-injection-deduped',
                ticketId,
                chainId: typeof outcome.ticket.chainId === 'string' ? outcome.ticket.chainId : null,
                key: isNonEmptyString(injected?.key) ? injected.key : null,
                priorAt: isNonEmptyString(injected?.priorAt) ? injected.priorAt : null,
                delivered: false,
                at: now(),
              })
            } catch { /* 审计 best-effort */ }
          }
        }
        // 早期版本 R5 P0B：票面 `review.delivery` 兜底回写（driver 已写；fake driver/no-driver 也能可见）。
        try {
          const atFace = now()
          await withStateFn(workspace, (state) => {
            const live = ticketsNs.getTicket(state, ticketId)
            if (!isObject(live)) return false
            live.review = {
              ...(isObject(live.review) ? live.review : {}),
              delivery: reviewInjection.delivery,
              delivered: reviewInjection.delivered === true,
              notDelivered: reviewInjection.delivered !== true,
              deliveryAt: atFace,
              ...(typeof reviewInjection.key === 'string' && reviewInjection.key !== '' ? { deliveryKey: reviewInjection.key } : {}),
              ...(isNonEmptyString(reviewInjection.code) ? { deliveryCode: reviewInjection.code } : {}),
              ...(isNonEmptyString(reviewInjection.priorAt) ? { deliveryPriorAt: reviewInjection.priorAt } : {}),
            }
            live.updatedAt = atFace
            return true
          })
        } catch { /* fail-soft：票面标记失败不影响主流程 */ }
        if (handoffReason !== '') {
          await deferReviewHandoff({
            workspace,
            ticketId,
            chainId: typeof outcome.ticket.chainId === 'string' ? outcome.ticket.chainId : '',
            reason: handoffReason,
          })
        }
        outcome.reviewInjection = reviewInjection
        // H2（交接镜像）：执行者报告正文抄送新会话（授权文档 §三-2「含 worker-reported/ask/审阅结果」）。
        // 采集点放在 I1 之后：此时 `injected.text`（= 审阅请求正文：报告摘要 + 窗口卡 + 检查清单）已可读，
        // 作为「至少一份」的正文来源；`deliveredTo` 传入原投递目标 ⇒ 原目标已是新会话时不重复抄送。
        // 幂等键复用 I1 既有稳定身份（`I1:<票>:a<attempt>s<会话哈希>`，含报告会话 ⇒ 同 attempt 重复报告去重）。
        await handoverMirrorCapture({
          workspace,
          chainId: typeof outcome.ticket.chainId === 'string' ? outcome.ticket.chainId : '',
          kind: 'worker-report',
          key: isNonEmptyString(outcome.ticket?.id) ? `worker-report:${outcome.ticket.id}` : '',
          ticketId: statusNorm.textOf(outcome.ticket?.id),
          fromSessionId: statusNorm.textOf(report?.sessionId) || statusNorm.textOf(workerSessionId),
          body: typeof injectedText === 'string' ? injectedText : '',
          deliveredTo: reviewInjection.delivered === true ? reviewTargetSessionId : statusNorm.textOf(outcome.ticket?.originSessionId),
        })
      } else {
        // 早期环2：通知 kind 沿用既有四类（result/needs_you/failed/stopped；
        // 通知 kind 不是状态）——needs_you(failed|memory-blocked) 仍走 failed 通道，其余 needs_you 走 needs_you。
        const failedFamily = outcome.needsYouReason === 'failed' || outcome.needsYouReason === 'memory-blocked'
        const kind = outcome.to === 'done' ? 'result' : failedFamily ? 'failed' : outcome.to === 'needs_you' ? 'needs_you' : 'result'
        if (outcome.needsYouReason === 'memory-blocked') {
          // A2 分支⑦：执行者报告 done 但档案落档失败（工单 needs_you(memory-blocked)，状态已落账）⇒ 统一失败上报。
          await reportFailureOf({
            workspace,
            branch: 'report-memory-blocked',
            code: 'memory-blocked',
            message: '执行者报告已落账，但档案落档失败：工单已转 needs_you(reason=memory-blocked)',
            ticket: outcome.ticket,
            stateUpdated: true,
            initiatorSessionId: statusNorm.textOf(outcome.ticket?.originSessionId),
          })
          await notice('needs_you', outcome.ticket, { text: '档案落档失败，工单已转 needs_you(reason=memory-blocked)；请修复 .superagent/memory（权限/内容）后重试。' })
        } else {
          await notice(kind, outcome.ticket)
        }
        if (outcome.to === 'done' && outcome.ticket?.chainId) {
          await advance({ workspace, ticket: outcome.ticket, workerSessionId })
        }
        // 早期版本（§5.2）：needs_you（失败/中断/档案阻塞/
        // 用户提问）也要推进链状态机（advanceChain：失败族 → 链 needs_you(reason 透传)）。
        if (outcome.to === 'needs_you' && outcome.ticket?.chainId) {
          await advance({ workspace, ticket: outcome.ticket, workerSessionId })
          // ⑥ I6：状态先落账（advance 里已落链 needs_you）再上抛（总管/秘书各一条）。
          if (failedFamily && driver) {
            const snapshot = outcome.chain ?? await chainSnapshotOf(workspace, outcome.ticket.chainId)
            // A2 分支⑥：执行者报告 failed（工单 needs_you(failed) + 链 needs_you，状态已落账）⇒ 统一失败上报。
            if (outcome.needsYouReason === 'failed') {
              await reportFailureOf({
                workspace,
                branch: 'report-executor-failed',
                code: 'executor-failed',
                message: `执行者报告失败：${statusNorm.textOf(outcome.ticket?.result?.summary) || statusNorm.textOf(outcome.ticket?.error) || '（无摘要）'}`,
                ticket: outcome.ticket,
                chain: snapshot,
                stateUpdated: true,
                initiatorSessionId: statusNorm.textOf(outcome.ticket?.originSessionId),
              })
            }
            // 早期版本 R4-B1：I6 秘书目标调用方补参（notification-address 解析 + 审计留痕）。
            const secretaryResolution = await resolveSecretaryTargetOf(workspace, { chain: snapshot, ticket: outcome.ticket })
            await driver.onFailureEscalated({
              workspace,
              ticket: outcome.ticket,
              chain: snapshot,
              reason: outcome.needsYouReason === 'memory-blocked' ? 'memory-blocked' : 'executor-failed',
              stateUpdated: true,
              ...secretaryTargetParamsOf(secretaryResolution),
            })
          }
        }
        // H2（交接镜像）：非审阅分支的执行者报告/提问（needs_you(user-question)/failed/其它 to）同样抄送。
        // 幂等键 = `ask:<票>:<needsYouReason>`（同一票同一提问原因只投一次；重新提问会重置 pendingDecision
        // 但键不变 ⇒ ⛔ 不重复刷屏；正文取报告摘要/提问原文）。
        if (isNonEmptyString(outcome.ticket?.chainId) && outcome.reviewPending !== true) {
          const askBody = statusNorm.textOf(outcome.ticket?.pendingDecision && outcome.ticket.pendingDecision.question)
            || statusNorm.textOf(report?.summary)
            || statusNorm.textOf(outcome.ticket?.result?.summary)
          await handoverMirrorCapture({
            workspace,
            chainId: outcome.ticket.chainId,
            kind: outcome.needsYouReason === 'user-question' ? 'worker-ask' : 'worker-report',
            key: `${outcome.needsYouReason === 'user-question' ? 'ask' : 'report'}:${statusNorm.textOf(outcome.ticket?.id)}:${statusNorm.textOf(outcome.needsYouReason) || 'unknown'}`,
            ticketId: statusNorm.textOf(outcome.ticket?.id),
            fromSessionId: statusNorm.textOf(report?.sessionId) || statusNorm.textOf(workerSessionId),
            body: askBody,
            deliveredTo: statusNorm.textOf(outcome.ticket?.originSessionId),
          })
        }
      }
    }
    // 早期版本：顶层工单（done/失败族 needs_you=终态等价）⇒ 激活秘书出完成报告。
    // 链内中间环工单由 reportTerminalTicket 过滤（默认 reportOnChildTickets=false，避免刷屏）。
    // R4 注释锚（T-20261205-656）：此处是**历史子集**（仅 failed/interrupted 触发完成报告，⛔ 非终态等价全集）；
    // 终态等价的权威集合 = status-normalize#TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS（唯一判定入口
    // isTerminalEquivalentTicket）。本环语义零变，⛔ 不做集合替换。
    const terminalEquivalent = outcome?.to === 'needs_you' && ['failed', 'interrupted'].includes(outcome?.needsYouReason)
    if (outcome?.ok === true && (outcome.to === 'done' || terminalEquivalent) && isObject(outcome.ticket) && outcome.reviewPending !== true) {
      await reportCompletion(workspace, outcome.ticket.id, 'ticket-terminal')
      // 早期版本：里程碑顺序 ①完成报告 ②退役子代理 ③压缩(现有路径) ④triage/落档（已有）。
      await milestoneAgentCleanup(workspace, 'ticket-terminal', { ticketId: outcome.ticket.id })
    }
    return outcome
  }

  /**
   * 审阅 approve 的 finalize（**在 handleReport/decideReview 的 withState 事务内调用**）。
   *
   * 顺序（§3 硬要求）：⓪符合度校验（早期版本c：链工单必须有非空 compliance；gap+blocked 拒绝；
   * gap+followup 先落链）→ ①写 review.approved + flow.reviewedAt（门禁过了才写）→ ②重跑完成门禁
   * （requireEvidence+requireTests；不过 ⇒ 回 needs_you + 返回失败，不 done）→ ③`memory.onTicketEnd`
   * （失败 ⇒ blocked_memory）→ ④`transition(done)`。withState 之外的收尾在 `decideReview` 里做。
   *
   * @returns {Promise<{ok:boolean, to?:string, code?:string, message?:string, gate?:object, reasons?:string[], ticket?:object}>}
   */
  async function finalizeApprovedTicket({ state, workspace, ticket, note, reviewerSessionId, tests, compliance }) {
    const at = now()
    // 早期版本c 审阅符合度（链工单 approve 强制）：
    // 结构校验（缺/非法/gap+blocked ⇒ 返回失败、不改状态）→ 记录 compliance（gap+followup 的
    // 「补漏上报」由报告侧 `secretary-report.js#gapReportOf` 聚合）→ 才允许走门禁/落档/done。
    // 早期版本 / F9-E E3：不再落链 followups（账本已归档删除；`landComplianceFollowups`/溢出事件已清退）。
    if (reviewEnabled && isNonEmptyString(ticket.chainId)) {
      const checked = checkCompliance(compliance, { required: true, allowBlocked: false })
      if (checked.ok !== true) return checked
      // 记录到工单（审计/看板/后续环可读）；后面的 review 对象 spread ticket.review 会保留它。
      ticket.review = { ...(isObject(ticket.review) ? ticket.review : {}), compliance: checked.items }
    }
    // 审阅可以覆盖/补充测试证据（总管亲手跑过命令的场景），然后**重跑**同一门禁。
    if (Array.isArray(tests)) ticket.result = { ...(isObject(ticket.result) ? ticket.result : {}), tests }
    await enrichEvidence(workspace, ticket)
    // 环 10：复核门禁同样按票类型（类B 的 evidence/tests 豁免在这里也生效；
    // 类C 误标 ⇒ 降回类A 门禁，⛔ 审阅通过也不放松写面证据要求）。
    const deliveryClass = deliveryClassOf(ticket)
    const writeCheck = deliveryClass === DELIVERY_CLASS.C
      ? verifyOnlyWriteCheck(ticket, { workspace })
      : { misMark: false, files: [], violations: [] }
    const gateOpts = writeCheck.misMark ? gateOptionsForTicket({ deliveryClass: DELIVERY_CLASS.A }) : gateOptions(ticket)
    const gate = evaluate(state, ticket, gateOpts)
    if (!gate || gate.ok === false) {
      const reasons = gateReasonsOf(gate)
      const parked = ticketsNs.transition(state, ticket, 'needs_you', {
        needsYouReason: 'user-question',
        pendingDecision: {
          question: `审阅 approve 复核门禁未通过：${reasons.join('；')}`,
          options: ['修复后重试'],
          recommendation: '修复后重试',
          at,
        },
      })
      if (parked.ok === false) return { ok: false, code: parked.code, message: parked.message }
      return { ok: false, code: 'review/gate-failed', gate, reasons }
    }
    // 环 10：复核门禁豁免命中（类B 保留审阅；类C 误标降类A 故不豁免）⇒ 事务后审计。
    const gateExemptions = writeCheck.misMark ? [] : takeFreshGateExemptions(ticket, gateOpts)
    if (memory) {
      const synced = await memory.onTicketEnd(workspace, { ...ticket, status: 'done' })
      if (!synced || synced.ok === false) {
        // 早期环2：写路径只写六态 ⇒ 档案落档失败 = needs_you(memory-blocked)。
        const blocked = ticketsNs.transition(state, ticket, 'needs_you', {
          needsYouReason: 'memory-blocked',
          error: `memory sync failed: ${synced?.code ?? 'unknown'} ${synced?.message ?? ''}`.trim(),
          pendingDecision: {
            question: '档案落档失败：请修复 .superagent/memory 的权限/内容后重试本工单',
            options: ['修复后重试'],
            recommendation: '修复后重试',
            at,
          },
        })
        if (blocked.ok === false) return { ok: false, code: blocked.code, message: blocked.message }
        return { ok: true, to: 'needs_you', needsYouReason: 'memory-blocked', ticket: clone(ticketsNs.getTicket(state, ticket.id)), deliveryClass }
      }
    }
    const review = {
      ...(isObject(ticket.review) ? ticket.review : {}),
      state: 'approved',
      decidedAt: at,
      note: isNonEmptyString(note) ? String(note).trim().slice(0, 2000) : '',
      reviewerSessionId,
    }
    const flow = { ...(isObject(ticket.flow) ? ticket.flow : {}), reviewedAt: at }
    // 早期版本：review approve ⇒ done 时**清掉 pendingDecision**（工单在 needs_you
    // 期间留下的 pendingQuestion 不能残留在 done 票上；看板/报告不再把它当"待你决定"）。
    const moved = ticketsNs.transition(state, ticket, 'done', { review, flow, result: ticket.result, pendingDecision: null })
    if (moved.ok === false) return { ok: false, code: moved.code, message: moved.message }
    // 早期版本 / F9-B R4：审阅通过 ⇒ 票 done 驱动 item.state=done（⛔ 不单独在审阅阶段改 state）；
    // 同事务做 R-1 依赖满足复算（后续 pending 项在上一项 done 后可升级 ready）。
    const scopeReadiness = scopes.recomputeScopeItemReadinessInStateOf(state)
    return {
      ok: true,
      to: 'done',
      ticket: clone(ticketsNs.getTicket(state, ticket.id)),
      deliveryClass,
      gateExemptions,
      scopeItemStates: Array.isArray(moved.scopeItemStates) ? moved.scopeItemStates : [],
      scopeReadinessChanges: scopeReadiness.changed,
    }
  }

  /**
   * 早期环6 A1：审阅决策审计事件化（单一发射点）。
   *
   * 事件（events.jsonl append-only，best-effort）：
   *  - `review/approved`：approve 且状态机走通（to=done|needs_you(memory-blocked)|pause(hold)）；
   *  - `review/rejected`：reject（含超限 overLimit=true，to=queued|needs_you）；打回原因逐字入 `reason`；
   *  - `review/approve-blocked`：approve 但复核门禁拦截（gate-failed，工单回 needs_you，不 done）。
   * 固定字段：ticketId/chainId/decision/to/attempt/rejectCount/reason/reviewerSessionId/at。
   * ⛔ 只写审计，不改状态机/通知/推进；写失败只 trace（审计不是阻断）。
   *
   * @param {{workspace:string, ticketId:string, decision:string, inputNote?:string, callerSessionId?:string, plan:object}} input
   * @returns {Promise<{ok:boolean, kind:string}>}
   */
  async function emitReviewDecisionEvent(input = {}) {
    const i = isObject(input) ? input : {}
    const plan = isObject(i.plan) ? i.plan : {}
    const ticket = isObject(plan.ticket) ? plan.ticket : {}
    const review = isObject(ticket.review) ? ticket.review : {}
    const decision = statusNorm.textOf(i.decision) === 'reject' ? 'reject' : 'approve'
    // 只对「真审阅裁决」落事件：approve 复核门禁拦截（gate-failed）算裁决受阻；其它 ok:false
    // （bad-state/bad-decision/not-allowed/compliance-required）是**未形成裁决**的前置拒绝 ⇒ 不写审阅事件。
    const gateBlocked = plan.ok !== true && statusNorm.textOf(plan.code) === 'review/gate-failed' && decision === 'approve'
    if (plan.ok !== true && gateBlocked !== true) return { ok: false, skipped: true, kind: '' }
    const blocked = gateBlocked
    const kind = blocked
      ? 'review/approve-blocked'
      : (decision === 'approve' ? 'review/approved' : 'review/rejected')
    const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.length : 0
    const rejectCount = Number.isInteger(review.rejectCount) ? review.rejectCount : 0
    // attempt 语义 = 本次裁决针对的尝试序号（首次=1；真实派发路径 attempts 已含当前尝试；
    // fake/旧账本 attempts 为空时按 rejectCount+1/1 兜底，不写 0 这种无意义值）。
    const planAttempt = Number.isInteger(plan.attemptCount) && plan.attemptCount > 0 ? plan.attemptCount : 0
    const attempt = Math.max(1, attempts, planAttempt)
    const note = statusNorm.textOf(i.inputNote) || statusNorm.textOf(review.note)
    const to = statusNorm.textOf(plan.to)
    try {
      await appendEventFn(i.workspace, {
        kind,
        ticketId: statusNorm.textOf(i.ticketId) || null,
        chainId: statusNorm.textOf(ticket.chainId) || null,
        decision,
        ...(blocked ? {} : { to: to === '' ? null : to }),
        attempt,
        rejectCount,
        reason: note === '' ? null : note.slice(0, 2000),
        reviewerSessionId: statusNorm.textOf(i.callerSessionId) || null,
        ...(plan.overLimit === true ? { overLimit: true, needsYouReason: statusNorm.textOf(plan.needsYouReason) || null } : {}),
        ...(blocked ? { blockedCode: statusNorm.textOf(plan.code) || null, blockedReasons: Array.isArray(plan.reasons) ? plan.reasons.slice(0, 10) : [] } : {}),
        ...(plan.installGateArmed === true ? { installGateArmed: true } : {}),
        ...(plan.holdNextRing === true ? { holdNextRing: true } : {}),
        // 2026-12-02 事故补漏 B：stopped 票「只存档不推进」的审计标记（既有 kind，⛔ 不新增 kind；
        // 看板/巡检可据此把 to:'stopped' 的裁决与真通过/真打回区分，不误计「已通过」）。
        ...(plan.archived === true
          ? { archived: true, archivedTicketStatus: statusNorm.textOf(review.archivedTicketStatus) || 'stopped', reviewState: statusNorm.textOf(review.state) || null }
          : {}),
        at: now(),
      })
      return { ok: true, kind }
    } catch (error) {
      traceFn(`review event emit failed ${statusNorm.textOf(i.ticketId)}: ${String(error)}`)
      return { ok: false, kind }
    }
  }

  /**
   * 环 10：门禁豁免审计事件（单一发射点；⛔ 不静默）。
   *
   * 事件：`gate/evidence-exempt` / `gate/tests-exempt`，字段 ticketId/chainId/deliveryClass/reason/surface/at。
   * best-effort（写失败只 trace，不阻断报告/审阅）；调用方保证同票同类只发一次（takeFreshGateExemptions）。
   *
   * @param {{workspace:string, ticket:object, exemptions:Array<{kind:string,reason:string}>, surface?:string}} input
   * @returns {Promise<{ok:boolean, emitted:number}>}
   */
  async function emitGateExemptionEvents(input = {}) {
    const i = isObject(input) ? input : {}
    const list = Array.isArray(i.exemptions) ? i.exemptions : []
    if (list.length === 0) return { ok: true, emitted: 0 }
    const ticket = isObject(i.ticket) ? i.ticket : {}
    const ticketId = statusNorm.textOf(ticket.id) || null
    const chainId = statusNorm.textOf(ticket.chainId) || null
    const deliveryClass = deliveryClassOf(ticket)
    let emitted = 0
    for (const item of list) {
      const kind = statusNorm.textOf(item?.kind)
      if (kind !== 'gate/evidence-exempt' && kind !== 'gate/tests-exempt') continue
      try {
        await appendEventFn(i.workspace, {
          kind,
          ticketId,
          chainId,
          deliveryClass,
          reason: statusNorm.textOf(item?.reason) || (deliveryClass === DELIVERY_CLASS.C ? DELIVERY_CLASS_REASONS.VERIFY_ONLY : DELIVERY_CLASS_REASONS.CLASS_B),
          surface: statusNorm.textOf(i.surface) || null,
          at: now(),
        })
        emitted++
      } catch (error) {
        traceFn(`gate exemption event emit failed ${String(ticketId)}: ${String(error)}`)
      }
    }
    return { ok: emitted === list.length, emitted }
  }

  /**
   * 环 10：类C verifyOnly 自动通过审阅审计事件（`review/auto-approved`，reason=verify-only）。
   * @param {{workspace:string, ticket:object}} input
   */
  async function emitReviewAutoApprovedEvent(input = {}) {
    const i = isObject(input) ? input : {}
    const ticket = isObject(i.ticket) ? i.ticket : {}
    try {
      await appendEventFn(i.workspace, {
        kind: 'review/auto-approved',
        ticketId: statusNorm.textOf(ticket.id) || null,
        chainId: statusNorm.textOf(ticket.chainId) || null,
        deliveryClass: DELIVERY_CLASS.C,
        reason: DELIVERY_CLASS_REASONS.VERIFY_ONLY,
        at: now(),
      })
      return { ok: true }
    } catch (error) {
      traceFn(`review auto-approved event emit failed ${statusNorm.textOf(ticket.id)}: ${String(error)}`)
      return { ok: false }
    }
  }

  /**
   * 环 10：类C 误标保护审计事件（`review/auto-approve-blocked`，reason=verify-only-write-detected）。
   * 标了 verifyOnly 但报告声明改了非 `_tmp/` 文件 ⇒ 转人工审阅 + 告警（⛔ 不静默、⛔ 不当作免审通过）。
   * @param {{workspace:string, ticket:object, violations:string[]}} input
   */
  async function emitVerifyOnlyMisMarkEvent(input = {}) {
    const i = isObject(input) ? input : {}
    const ticket = isObject(i.ticket) ? i.ticket : {}
    const violations = Array.isArray(i.violations) ? i.violations.filter((item) => typeof item === 'string').slice(0, 10) : []
    try {
      await appendEventFn(i.workspace, {
        kind: 'review/auto-approve-blocked',
        ticketId: statusNorm.textOf(ticket.id) || null,
        chainId: statusNorm.textOf(ticket.chainId) || null,
        deliveryClass: DELIVERY_CLASS.C,
        reason: DELIVERY_CLASS_REASONS.WRITE_DETECTED,
        violations,
        at: now(),
      })
      return { ok: true }
    } catch (error) {
      traceFn(`verify-only mis-mark event emit failed ${statusNorm.textOf(ticket.id)}: ${String(error)}`)
      return { ok: false }
    }
  }

  /**
   * 早期版本 / F9-B R4：
   * **票/链驱动 + R-1 复算的 item.state 变更审计（单一发射点）**。
   *
   * 复用既有 `scope/updated` kind（m70-15 冻结 8 kind，⛔ 不新增事件 kind）；字段：
   * `scopeId/itemKey/oldState/newState/reason/by` + 命中时的 `ticketId/chainId/ticketStatus/chainStatus`；
   * 追加 `source:'ticket-chain-driver'` 便于与显式 `scope_update` 审计区分（additive 字段）。
   * best-effort：写失败只 trace（审计不是阻断）；空 changes ⇒ 0 事件（幂等不刷噪音）。
   * @param {string} workspace
   * @param {Array<object>} changes driver 返回的 before/after 行
   * @param {{reason?:string, by?:string}} [options]
   * @returns {Promise<{emitted:number}>}
   */
  async function emitScopeItemStateEvents(workspace, changes, options = {}) {
    const rows = Array.isArray(changes) ? changes.filter(isObject) : []
    if (rows.length === 0) return { emitted: 0 }
    const opts = isObject(options) ? options : {}
    let emitted = 0
    for (const row of rows) {
      try {
        // 早期版本 / F9-C R3：R-1 复算行历史上只带 `key`（`scopes.js#
        // recomputeScopeItemReadinessInStateOf` 旧实现）⇒ 旧发射器读 `row.itemKey` 落 null。现已由
        // scopes.js 统一产出 `itemKey`（单一来源）；此处保留 `key` 兼容兜底，保证任何行形状都不再产空 itemKey。
        const itemKey = statusNorm.textOf(row.itemKey) || statusNorm.textOf(row.key)
        await appendEventFn(workspace, {
          kind: 'scope/updated',
          at: now(),
          scopeId: statusNorm.textOf(row.scopeId) || null,
          itemKey: itemKey === '' ? null : itemKey,
          oldState: statusNorm.textOf(row.from) || null,
          newState: statusNorm.textOf(row.to) || null,
          reason: statusNorm.textOf(opts.reason) || 'ticket-driven',
          by: statusNorm.textOf(opts.by) || 'system',
          ...(statusNorm.textOf(row.ticketId) !== '' ? { ticketId: statusNorm.textOf(row.ticketId) } : {}),
          ...(statusNorm.textOf(row.chainId) !== '' ? { chainId: statusNorm.textOf(row.chainId) } : {}),
          ...(statusNorm.textOf(row.ticketStatus) !== '' ? { ticketStatus: statusNorm.textOf(row.ticketStatus) } : {}),
          ...(statusNorm.textOf(row.chainStatus) !== '' ? { chainStatus: statusNorm.textOf(row.chainStatus) } : {}),
          source: 'ticket-chain-driver',
        })
        emitted += 1
      } catch (error) {
        traceFn(`scope item-state audit emit failed ${statusNorm.textOf(row.scopeId)}/${statusNorm.textOf(row.itemKey)}: ${String(error)}`)
      }
    }
    return { emitted }
  }

  /**
   * 总管审阅决策（`superagent_review` → `reviewDecided` hook 的实现体）。
   *
   * - **approve**：先校验符合度表（链工单 `compliance` 必须非空；`gap+blocked` 拒绝；`gap+followup`
   * 落链）→ `finalizeApprovedTicket` → notice('result') → `advance()`（③ 更新链 → ④ 压缩
   * 记忆注入 → ⑤ 下一环）；门禁不过 ⇒ 回到 needs_you，不推进。
   * - **reject**：`compliance` 可空；`gap+followup` 同样落链、`gap+blocked` 视为打回理由（允许）→
   *   `review.rejected` + 打回原因并入 `ticket.notes` + 工单回 `queued`（新 attempt）→
   *   I2 注入（打回任务卡随 `workers.start` 直投）→ 重建执行者；**链不推进**。
   *   attempts ≥ 3 ⇒ 工单 `failed` + 链 `paused`（先落账）→ I6 上抛。
   * - 越权/状态不符 ⇒ `{ok:false, code:'review/not-allowed'|'review/bad-state'}`，**不改状态**。
   *
   * 早期环6 A1：裁决后统一落 `review/approved|rejected|approve-blocked`
   * 审计事件（见 `emitReviewDecisionEvent`），看板 `ticketRow.review*` 字段同源可回放。
   *
   * @param {{workspace:string, ticketId:string, decision:'approve'|'reject', note?:string,
   *   tests?:object[], callerSessionId?:string, agent?:object}} input
   * @returns {Promise<object>} 工具结果（JSON 安全；永不抛）
   */
  async function decideReview(input = {}) {
    if (!reviewEnabled) return { ok: false, code: 'review/disabled', message: '审阅门已关闭（review.enabled=false）' }
    if (typeof withStateFn !== 'function') return { ok: false, code: 'not-configured', message: 'flow core: withState 未注入' }
    const workspace = input.workspace
    const ticketId = input.ticketId
    const decision = input.decision
    const callerSessionId = isNonEmptyString(input.callerSessionId) ? input.callerSessionId : ''
    if (decision !== 'approve' && decision !== 'reject') return { ok: false, code: 'review/bad-decision', message: 'decision 必须是 approve|reject' }
    // 早期版本 C12：审阅**授权只在本层**（工具层预检已去重）；
    //  - per-ticket：只有「当前环已注册且未归档」的总管可审阅（旧环/链上旧 managerSessionId 不再可审）；
    //  - 其它模式：票/链 managerSessionId，但**已归档 ⇒ 不可审**（P0-C：误归档总管不得继续放行；
    // 由 watchdog `manager-archived` critical 告警 + 强轮换接管处理）；
    //  - 无可用总管 ⇒ not-allowed（绝不 fail-open）。
    // 同时修复 P0-E 第三缺口：旧实现误用 apply 作用域的同名函数（模块级不可见）⇒ ReferenceError 被
    // catch 吞掉 ⇒ 永远回落 DEFAULT per-chain，per-ticket 的当前环总管分支在生产里实际是死代码。
    let rotationMode = managerRotation.DEFAULT_MANAGER_ROTATION
    try { rotationMode = managerRotation.normalizeManagerRotation(await readManagerRotationFn(workspace)) } catch { rotationMode = managerRotation.DEFAULT_MANAGER_ROTATION }
    let archivedIds = new Set()
    try { archivedIds = archivedIdSet(archivedIdsOf()) } catch { archivedIds = new Set() }
    let plan
    try {
      plan = await withStateFn(workspace, async (state) => {
        const ticket = ticketsNs.getTicket(state, ticketId)
        if (!ticket) return { ok: false, code: 'review/not-found', message: `工单 ${ticketId} 不存在` }
        const chain = isNonEmptyString(ticket.chainId) ? state.chains?.[ticket.chainId] : undefined
        // 早期版本：C12 审阅授权与 rotation 模式**解耦**（跨模式并集）：
        //  ①该链当前环已注册且未归档总管（chain.managers 中 ring=票在 chain.ticketIds 的位置+1；
        // 环总管在 per-ticket/reuse/per-chain 任何模式下都认——链可能在不同模式间漂移，
        // 授权只看「已注册/未归档」事实，不看当前 settings.managerRotation）；
        //  ②`ticket.managerSessionId`（未归档）；③`chain.managerSessionId`（未归档）。
        // 已归档一律剔除（P0-C：误归档旧总管不得继续放行）；三源都无可用 ⇒ review/not-allowed（绝不 fail-open）。
        // 关键场景 C-010/T-029：reuse 模式下 chain.managerSessionId 已归档 + chain.managers[ring3]
        // 已注册未归档 ⇒ 修复前按模式分支只取已归档 id ⇒ 误拒；修复后环总管命中 ⇒ 允许。
        const allowedManagerIds = new Set()
        const allowManager = (id) => {
          if (isNonEmptyString(id) && !archivedIds.has(id)) allowedManagerIds.add(id)
        }
        if (isObject(chain)) {
          const ring = managerRotation.ringIndexOfTicketOf(chain, ticket.id)
          const ringManager = managerRotation.ringManagerOf(chain, ring)
          if (isObject(ringManager) && isNonEmptyString(ringManager.sessionId) && !isNonEmptyString(ringManager.archivedAt)) {
            allowManager(ringManager.sessionId)
          }
        }
        allowManager(ticket.managerSessionId)
        allowManager(chain?.managerSessionId)
        if (allowedManagerIds.size === 0 || !allowedManagerIds.has(callerSessionId)) {
          const expected = [...allowedManagerIds].join('|') || '（未指派总管/总管未注册或已归档）'
          return { ok: false, code: 'review/not-allowed', message: `只有该工单/链的当前总管可以审阅（rotation=${rotationMode}，expected=${expected}，caller=${callerSessionId}；已归档总管不可审阅，请强轮换接管后由新总管审）` }
        }
        let logicalTicketStatus = statusNorm.fromTicketStatus(ticket.status)
        // R2（T-20261205-654）：**取消 stopped 票「只存档不推进」分支**——stop 已合并为可恢复 paused，
        // paused 票不是「已达标待存档」的终态（review §11-⑥ 推荐 a：paused 不可审阅，恢复走 resume/retry）。
        // 旧账本 review.archived=true 的历史存档行仍按原样读（见下方 review.archived 早返回），⛔ 不新增存档语义。
        // 谓词**单点**（m87-r2-R3F02-02 口径）：本函数只做**一次取值快照**（纯读、无副作用）。
        const notReviewPending = !statusNorm.isReviewPending(ticket)
        // 早期环2：审阅等待 = running（正常进行）；旧账本 needs_you(review pending) 兼容。
        // 若审阅注入曾失败、该等待以 queued 表示（manager-busy/manager-ring-unregistered），**总管此刻来裁决
        // = 接手审阅** ⇒ 先把环票/链立即回 running，再走正常审阅流程。
        if (!['running', 'needs_you', 'queued'].includes(logicalTicketStatus) || notReviewPending) {
          return { ok: false, code: 'review/bad-state', message: `工单 ${ticketId} 当前 status=${logicalTicketStatus}${ticket.status !== logicalTicketStatus ? `（原值 ${ticket.status}）` : ''} review=${ticket.review?.state ?? '（无）'}`, status: logicalTicketStatus, review: ticket.review?.state ?? null }
        }
        if (logicalTicketStatus === 'queued') {
          const resumed = ticketsNs.transition(state, ticket, 'running', {
            flow: { ...(isObject(ticket.flow) ? ticket.flow : {}), reviewResumedAt: now() },
          })
          if (resumed.ok === false) return { ok: false, code: resumed.code, message: resumed.message }
          delete ticket.queuedReason
          if (isObject(chain) && statusNorm.fromChainStatus(chain) === 'queued') {
            const chainStarted = chainsNs.markChainStarted(state, ticket.chainId, { at: now() })
            if (chainStarted?.ok === false) traceFn(`review ${ticketId}: chain restart failed ${chainStarted.code ?? 'unknown'}`)
          }
          logicalTicketStatus = 'running'
        }
        if (decision === 'approve') {
          const finalized = await finalizeApprovedTicket({
            state,
            workspace,
            ticket,
            note: input.note,
            reviewerSessionId: callerSessionId,
            tests: input.tests,
            // 早期版本c 符合度表（链工单必须非空；gap+followup 落链）。
            compliance: input.compliance,
          })
          // 早期版本安装审批门：approve 带 installRequest 且项目开启
          // settings.installApprovalGate ⇒ 工单 done + 链暂停 awaiting-install-approval + installGate 账本。
          const wantsInstall = isObject(input.installRequest)
          let armed
          let gateEnabled = false
          if (finalized.ok === true && finalized.to === 'done' && wantsInstall) {
            if (isNonEmptyString(ticket.chainId)) {
              gateEnabled = await installApprovalGateOf(workspace) === true
              if (gateEnabled) {
                armed = chainsNs.armInstallGate(state, ticket.chainId, {
                  ticketId: ticket.id,
                  request: input.installRequest,
                  at: now(),
                })
                if (armed.ok === true) {
                  // 审计：把安装请求记进工单审阅记录（与 chain.installGate 双向可见）。
                  ticket.review = { ...(isObject(ticket.review) ? ticket.review : {}), installRequest: { ...input.installRequest } }
                  ticket.updatedAt = now()
                  // 早期版本：安装门 approve 路径同样保证 done 票**不残留 pendingDecision**
                  // （真机 T-018：gate 路径 approve 后 done 票仍带 pendingQuestion；m29-9 只覆盖无 installRequest
                  // 的 flow-core decideReview，本处补显式清理 + 单测覆盖）。
                  if (ticket.status === 'done') ticket.pendingDecision = null
                } else {
                  traceFn(`install gate arm failed ${ticket.id}: ${armed.code ?? 'unknown'} ${armed.message ?? ''}`.trim())
                }
              } else {
                traceFn(`review ${ticket.id}: installRequest ignored (settings.installApprovalGate=false)`)
              }
            } else {
              traceFn(`review ${ticket.id}: installRequest ignored (non-chain ticket)`)
            }
          }
          // 早期版本 / 0.6.35 Ring1 A②
          // approve 带 holdNextRing:true ⇒ 本环已 done 但**不派下一环**；
          // 链 paused + pausedReason='hold-next-ring'（看板「待 lead 放行」），由 lead chain_start 放行。
          // 安装门 pending 优先（已暂停 awaiting-install-approval 时不再覆盖语义，只 trace）。
          const holdReason = chainsNs.HOLD_NEXT_RING_REASON ?? 'hold-next-ring'
          let held
          let holdSkipped = ''
          if (input.holdNextRing === true && finalized.ok === true && finalized.to === 'done') {
            if (!isNonEmptyString(ticket.chainId)) {
              holdSkipped = 'non-chain-ticket'
            } else if (armed?.ok === true) {
              holdSkipped = 'install-gate-pending'
            } else {
              held = chainsNs.armHoldNextRing(state, ticket.chainId, { at: now(), by: callerSessionId })
              if (held?.ok === true) {
                // 审计：审阅记录里留 hold 事实（复用既有 review 对象，不新增 chain 字段）。
                ticket.review = {
                  ...(isObject(ticket.review) ? ticket.review : {}),
                  holdNextRing: { at: now(), by: callerSessionId, pausedReason: holdReason },
                }
                ticket.updatedAt = now()
                if (ticket.status === 'done') ticket.pendingDecision = null
              } else {
                holdSkipped = held?.code ?? 'hold-failed'
                traceFn(`review ${ticket.id}: holdNextRing arm failed ${holdSkipped} ${held?.message ?? ''}`.trim())
              }
            }
            if (holdSkipped !== '') traceFn(`review ${ticket.id}: holdNextRing skipped (${holdSkipped})`)
          }
          const liveChain = isNonEmptyString(ticket.chainId) ? state.chains?.[ticket.chainId] : undefined
          return {
            ...finalized,
            decision: 'approve',
            chain: isObject(liveChain) ? clone(liveChain) : undefined,
            ...(armed?.ok === true
              ? {
                installGate: { ...armed.gate },
                installGateArmed: armed.changed === true,
                ticket: clone(ticketsNs.getTicket(state, ticketId)),
              }
              : {}),
            ...(held?.ok === true
              ? {
                holdNextRing: true,
                holdNextRingArmed: held.changed === true,
                pausedReason: holdReason,
                chainAdvance: { action: 'pause', code: holdReason },
                ticket: clone(ticketsNs.getTicket(state, ticketId)),
              }
              : {}),
            ...(holdSkipped === '' ? {} : { holdNextRingSkipped: holdSkipped }),
            ...(armed?.ok === false ? { installGateError: { code: armed.code, message: armed.message } } : {}),
          }
        }
        // reject：打回重试（新 attempt；链不推进）
        const at = now()
        // 早期版本c：reject 的 compliance 可为空/可省略；gap+blocked 在 reject
        // 场景是正常打回语义（允许）。早期版本 / F9-E E3：不再落链 followups（账本已归档删除）。
        let rejectCompliance = []
        if (reviewEnabled && isNonEmptyString(ticket.chainId)) {
          const checked = checkCompliance(input.compliance, { required: false, allowBlocked: true })
          if (checked.ok !== true) return checked
          rejectCompliance = checked.items
        }
        const note = isNonEmptyString(input.note) ? String(input.note).trim().slice(0, 2000) : ''
        const priorSummary = typeof ticket.result?.summary === 'string' ? ticket.result.summary : ''
        const attemptCount = Array.isArray(ticket.attempts) ? ticket.attempts.length : 0
        const rejectCount = (Number.isInteger(ticket.review?.rejectCount) ? ticket.review.rejectCount : 0) + 1
        const notes = Array.isArray(ticket.notes) ? ticket.notes : []
        const rejectNote = { at, text: `审阅打回（第 ${rejectCount} 次）：${note !== '' ? note : '（未写具体不符项）'}`, sessionId: callerSessionId }
        const review = {
          ...(isObject(ticket.review) ? ticket.review : {}),
          state: 'rejected',
          decidedAt: at,
          note,
          reviewerSessionId: callerSessionId,
          rejectCount,
          priorSummary,
          // 早期版本c：打回也记录符合度表（可为空数组；链工单总是记录）。
          ...(isNonEmptyString(ticket.chainId) || rejectCompliance.length > 0 ? { compliance: rejectCompliance } : {}),
        }
        const flow = { ...(isObject(ticket.flow) ? ticket.flow : {}), reviewedAt: at }
        if (attemptCount >= MAX_REVIEW_ATTEMPTS) {
          // 早期环2：写路径只写六态 ⇒ 审阅连续打回超限 = 工单 needs_you(failed) + 链 needs_you(failed)。
          const failed = ticketsNs.transition(state, ticket, 'needs_you', {
            needsYouReason: 'failed',
            review,
            flow,
            notes: [...notes, rejectNote],
            error: `审阅连续打回超限（${attemptCount} 次尝试）：${note !== '' ? note : '未写理由'}`,
          })
          if (failed.ok === false) return { ok: false, code: failed.code, message: failed.message }
          let chainPaused = false
          let chainNeedsYou = false
          if (isNonEmptyString(ticket.chainId) && typeof chainsNs.markChainNeedsYou === 'function') {
            const parked = chainsNs.markChainNeedsYou(state, ticket.chainId, 'failed', { at: now(), note: 'review-rejected-limit' })
            chainNeedsYou = parked?.ok !== false && parked?.changed === true
            chainPaused = chainNeedsYou
          }
          return {
            ok: true,
            decision: 'reject',
            to: 'needs_you',
            needsYouReason: 'failed',
            overLimit: true,
            chainPaused,
            chainNeedsYou,
            rejectCount,
            ticket: clone(ticketsNs.getTicket(state, ticketId)),
            chain: isObject(chain) ? clone(chain) : undefined,
          }
        }
        const requeued = ticketsNs.transition(state, ticket, 'queued', {
          review,
          flow,
          notes: [...notes, rejectNote],
          lastRetryAt: at,
          retriedBy: callerSessionId,
        })
        if (requeued.ok === false) return { ok: false, code: requeued.code, message: requeued.message }
        // 打回重试 ⇒ 链从「审阅等待」恢复 running（裁定 7：审阅等待=running，正常情况链本就在 running；
        // 仅旧账本 paused(review-pending)/交不到总管的 queued 等边界会走到这里；安装门等其它暂停原因不在此路径）。
        if (isNonEmptyString(ticket.chainId)) {
          const live = state.chains?.[ticket.chainId]
          if (isObject(live) && statusNorm.fromChainStatus(live) === 'paused') {
            const resumed = typeof chainsNs.resumeChain === 'function' ? chainsNs.resumeChain(state, ticket.chainId) : { ok: false }
            if (resumed?.ok !== true) traceFn(`review reject: chain ${ticket.chainId} resume skipped (${resumed?.code ?? 'unknown'})`)
          }
        }
        return {
          ok: true,
          decision: 'reject',
          to: 'queued',
          requeue: true,
          rejectCount,
          attemptCount,
          priorSummary,
          ticket: clone(ticketsNs.getTicket(state, ticketId)),
          chain: isObject(chain) ? clone(chain) : undefined,
          // 早期版本 / F9-B R4：打回重试 = 新 attempt ⇒ 票驱动 item.state 回退/保持 running（⛔ 永久卡 done）。
          scopeItemStates: Array.isArray(requeued.scopeItemStates) ? requeued.scopeItemStates : [],
        }
      })
    } catch (error) {
      return { ok: false, code: 'internal', message: String(error) }
    }
    traceFn(`review ${ticketId} ${decision}: ${plan.ok ? (plan.to ?? plan.code ?? 'ok') : plan.code ?? 'failed'}`)
    // C5 环边界：**reject 收口**（打回 ⇒ `postKind:'rejected'`，⛔ 不提供「退到本环做完」）。
    // ⚠ 位置刻意选在 withState 事务**之外**：收口写盘失败只 trace + 标 `ring-close-pending`，
    //   ⛔ 不外抛、⛔ 改 plan（B3 H-13「收口不得阻断链推进」）。
    if (plan?.ok === true && plan?.decision === 'reject' && plan?.archived !== true) {
      try {
        const chainRow = isNonEmptyString(plan.ticket?.chainId) ? plan.chain : null
        await closeRevertRing({
          workspace,
          ticket: plan.ticket,
          chain: chainRow,
          kind: 'rejected',
          reason: plan.overLimit === true ? 'rejected-over-limit' : 'rejected',
          writerDone: true,
          trace: (line) => traceFn(line),
        })
      } catch (error) {
        traceFn('revert ring close (reject) failed: ' + String(error))
      }
    }
    // 早期环6 A1：审阅决策审计事件化 —— approve/reject（含复核门禁拦截）
    // 写 events.jsonl（`review/approved`|`review/rejected`|`review/approve-blocked`，含 rejectCount/打回原因/
    // attempt/reviewerSessionId），看板（ticketRow.review*）与巡检可回放；best-effort 不阻断审阅结果。
    await emitReviewDecisionEvent({ workspace, ticketId, decision, inputNote: input.note, callerSessionId, plan })
    // 早期版本 / F9-B R4：审阅 approve/reject 触发的 item.state 驱动（票 done ⇒ done / retry ⇒ running）
    // 与 R-1 依赖满足复算，统一落既有 `scope/updated` 审计（before/after；⛔ 新事件 kind）。
    if (plan?.ok === true) {
      await emitScopeItemStateEvents(workspace, plan.scopeItemStates, {
        reason: plan.decision === 'approve' ? 'review-approved' : 'review-rejected',
        by: callerSessionId,
      })
      await emitScopeItemStateEvents(workspace, plan.scopeReadinessChanges, {
        reason: 'readiness-recompute',
        by: callerSessionId,
      })
    }
    // 2026-12-05（A 档 ctx 链路修复 / 触发点②）：**审阅 approve 落账后**刷新 scope 级 `_scope.md`。
    // - 只认 approve + 票 done（reject/进 needs_you 不改 item 正文 ⇒ 不刷新）；链终态收口（`cleanupManagerChain`
    //   等）**不含**任何刷新调用 ⇒ ⛔ 链终态触发重生成（用户已明确否）；
    // - 位置：`withState` 事务**之外**（after-commit；⛔ 事务内做文件 IO）；
    // - scopeId 来源：`ticket.chainId → state.chains[chainId].scopeId`（只读一次 state；取不到 ⇒ 跳过）；
    // - **防护**：`fireAndForget`（⛔ 不阻塞链推进）+ 刷新通道内部单账户合并 + 同 scope 1s 去重
    //   （⛔ 新 settings 键/事件 kind；收尾补跑是 **promise 链**——`context-autogen.js#followQueuedScopeCtxRefreshOf`，
    //    ⛔ 无 timer，全仓也不新增 timer）；
    // - fail-soft：失败只 trace，⛔ 不改审阅/链推进结果；残余进 skipped（手写件拒覆盖/无 item 文件）。
    if (plan?.ok === true && plan.decision === 'approve' && plan.to === 'done') {
      try {
        const ctxChainId = statusNorm.textOf(plan.ticket?.chainId)
        const ctxScopeId = ctxChainId === ''
          ? ''
          : statusNorm.textOf((await readStateFn(workspace).catch(() => undefined))?.chains?.[ctxChainId]?.scopeId)
        if (ctxScopeId !== '') {
          const ctxRefresh = await scopeCtxRefreshFn({
            workspace,
            scopeIds: [ctxScopeId],
            deps: { readState: readStateFn },
            fireAndForget: true,
          })
          if (isObject(ctxRefresh) && Array.isArray(ctxRefresh.errors) && ctxRefresh.errors.length > 0) {
            traceFn(`scope ctx refresh (review approve ${ticketId}) errors=${ctxRefresh.errors.length} code=${statusNorm.textOf(ctxRefresh.errors[0]?.code) || 'unknown'}`)
          }
        }
      } catch (error) {
        traceFn(`scope ctx refresh (review approve ${ticketId}) failed: ${String(error)}`)
      }
    }
    // 环 10：审阅 approve 复核门禁的票类型豁免同样落审计（类B 有证据核证据/无证据核结论；
    // 豁免命中写 gate/*-exempt，含票号/票类型/原因；⛔ 不静默）。
    if (plan.ok === true && Array.isArray(plan.gateExemptions) && plan.gateExemptions.length > 0) {
      await emitGateExemptionEvents({ workspace, ticket: plan.ticket, exemptions: plan.gateExemptions, surface: 'review-approve' })
    }
    // H2（交接镜像）：**审阅裁决**抄送新会话（授权文档 §三-2「含 worker-reported/ask/审阅结果」）。
    // 位置：裁决已落账（`review/approved|rejected` 事件 + 票状态）之后的唯一汇聚点，approve/reject 两侧都覆盖；
    // 原投递目标 = callerSessionId（本次审阅人/旧树环总管）⇒ 它若恰是新会话则不重复抄送；
    // 幂等键 = `decision:<票>:<reviewer>:<review.decidedAt>`（裁决时间由既有 review 记录给，⛔ 不用 now 造键）。
    await handoverMirrorCapture({
      workspace,
      chainId: statusNorm.textOf(plan.ticket?.chainId) || statusNorm.textOf(plan.chain?.id),
      kind: 'review-decision',
      key: `decision:${ticketId}:${statusNorm.textOf(callerSessionId) || 'unknown'}:${
        statusNorm.textOf(plan.ticket?.review?.decidedAt) || statusNorm.textOf(plan.ticket?.review?.approvedAt) || statusNorm.textOf(plan.ticket?.review?.rejectedAt) || statusNorm.textOf(plan.ticket?.updatedAt)
      }`,
      ticketId,
      fromSessionId: statusNorm.textOf(callerSessionId),
      body: `审阅${decision === 'approve' ? '通过' : '打回'}：${statusNorm.textOf(plan.ticket?.id) || ticketId}${
        statusNorm.textOf(plan.reason) || statusNorm.textOf(input.note) ? `（${statusNorm.textOf(plan.reason) || statusNorm.textOf(input.note)}）` : ''
      }；结果：${plan.ok === true ? (statusNorm.textOf(plan.to) || 'ok') : (statusNorm.textOf(plan.code) || 'failed')}`,
      deliveredTo: statusNorm.textOf(callerSessionId),
    })
    if (!plan.ok) {
      // A2 分支①：approve 被复核门禁拦截（工单已回 needs_you、状态已落账）⇒ 统一失败上报
      // （发起方=本次审阅总管 → 当前环总管 → 秘书；上报失败降级 watchdog）。
      if (statusNorm.textOf(plan.code) === 'review/gate-failed') {
        await reportFailureOf({
          workspace,
          branch: 'review-approve-blocked',
          code: 'review/gate-failed',
          message: `审阅 approve 复核门禁未通过：${(Array.isArray(plan.reasons) ? plan.reasons : []).join('；') || '（无原因明细）'}`,
          ticketId,
          stateUpdated: true,
          initiatorSessionId: callerSessionId,
        })
      }
      return plan
    }
    // 2026-12-02 事故补漏 B：**stopped 票存档 = 零副作用**（审计事件已在上面 emitReviewDecisionEvent 落账；
    // 此处直接返回，绕过 approve 副作用链（notice('result')/advance/reportCompletion/milestoneAgentCleanup/
    // 安装门/hold）与 reject 重派链（startWorker/链路恢复/needs_you 超限））。⛔ 不在此加任何 advance/通知。
    if (plan.archived === true) return plan
    if (plan.decision === 'approve') {
      // 早期版本：安装审批门 —— 链已暂停 + installGate(pending) 已落账。
      // 注入秘书「安装请求」，**跳过 advance/I3/下一环派发**（等用户批准安装+重启后 chain_start 恢复）。
      if (isObject(plan.installGate) && plan.installGate.state === 'pending') {
        const injected = await injectInstallRequest({
          workspace,
          ticket: plan.ticket,
          chain: plan.chain,
          gate: plan.installGate,
        })
        try {
          await appendEventFn(workspace, {
            kind: 'chain/install-gate',
            chainId: plan.chain?.id ?? plan.ticket?.chainId ?? null,
            ticketId: plan.ticket?.id ?? null,
            installGate: chainsNs.installGateLite?.(plan.chain) ?? plan.installGate,
            // 早期版本 R8：事件带实际投递目标 + 解析来源/resolvedVia（audit 可查；字段新增、不新增 kind）。
            injected: {
              ok: injected.ok,
              key: injected.key,
              target: injected.target,
              mode: injected.mode,
              fallback: injected.fallback,
              targetSource: injected.targetSource ?? null,
              resolvedVia: injected.resolvedVia ?? null,
            },
            at: now(),
          })
        } catch {
          /* 事件 best-effort */
        }
        return {
          ...plan,
          chainPaused: true,
          pausedReason: chainsNs.INSTALL_GATE_REASON ?? 'awaiting-install-approval',
          installGate: chainsNs.installGateLite?.(plan.chain) ?? plan.installGate,
          installRequestInjection: {
            ok: injected.ok,
            key: injected.key,
            target: injected.target,
            targetSource: injected.targetSource ?? null,
            resolvedVia: injected.resolvedVia ?? null,
            mode: injected.mode,
            fallback: injected.fallback,
          },
          chainAdvance: { action: 'pause', code: 'awaiting-install-approval' },
          guidance: `安装审批门：链 ${plan.chain?.id ?? '?'} 已暂停 awaiting-install-approval，安装请求已注入秘书（${injected.ok ? `mode=${injected.mode ?? 'agent'}` : `fallback=${injected.fallback ? 'notice' : 'failed'}`}）。⛔ 不要自行安装/重启；等用户批准安装+重启后由秘书调 superagent_chain_start({id:"${plan.chain?.id ?? ''}", installApproval:{...}}) 恢复链（会清 gate 并继续推进）。`,
        }
      }
      if (plan.needsYouReason === 'memory-blocked') {
        // A2 分支②：approve 通过但档案落档失败（工单 needs_you(memory-blocked)，状态已落账）⇒ 统一失败上报。
        await reportFailureOf({
          workspace,
          branch: 'review-approve-memory-blocked',
          code: 'memory-blocked',
          message: '审阅通过但档案落档失败：工单已转 needs_you(reason=memory-blocked)',
          ticket: plan.ticket,
          chain: plan.chain,
          stateUpdated: true,
          initiatorSessionId: callerSessionId,
        })
        await notice('needs_you', plan.ticket, { text: '审阅通过但档案落档失败：工单已转 needs_you(reason=memory-blocked)；请修复 .superagent/memory 后重试。' })
        return plan
      }
      // 早期版本 A②：approve 带 holdNextRing ⇒ 链已 pause(hold-next-ring) 落账后，
      // **跳过 advance / I3 / 下一环派发**（不自动 resume/推进）；审计事件 + 返回 lead 可执行的放行指引。
      if (plan.holdNextRing === true) {
        const holdReason = chainsNs.HOLD_NEXT_RING_REASON ?? 'hold-next-ring'
        const chainId = typeof plan.ticket?.chainId === 'string' ? plan.ticket.chainId : ''
        try {
          await appendEventFn(workspace, {
            kind: 'chain/hold-next-ring',
            chainId: chainId === '' ? null : chainId,
            ticketId: plan.ticket?.id ?? ticketId,
            pausedReason: holdReason,
            reviewerSessionId: callerSessionId === '' ? null : callerSessionId,
            armed: plan.holdNextRingArmed === true,
            at: now(),
          })
        } catch {
          /* 事件 best-effort */
        }
        // 工单已 done（审阅通过）⇒ 通知 + 完成收尾与普通 approve 同口径（链内环默认过滤报告）。
        await notice('result', plan.ticket)
        if (plan.to === 'done') {
          await reportCompletion(workspace, plan.ticket?.id ?? ticketId, 'review-approved-hold')
          await milestoneAgentCleanup(workspace, 'ticket-approved', { ticketId: plan.ticket?.id ?? ticketId })
        }
        traceFn(`review ${ticketId} approve: hold-next-ring (chain ${chainId || '?'} paused; next ring not dispatched)`)
        return {
          ...plan,
          chainPaused: true,
          pausedReason: holdReason,
          chainAdvance: {
            action: 'pause',
            code: holdReason,
            guidance: `审阅已通过（工单 ${plan.ticket?.id ?? ticketId} 已 done），按 holdNextRing 已暂停链 ${chainId || '?'}（pausedReason=${holdReason}），**未派下一环**。由秘书确认后可调 superagent_chain_start({id:"${chainId}"}) 放行；恢复后插件会自动补推下一环（resume 补推 advance）。`,
          },
          guidance: `已按 holdNextRing 暂停链 ${chainId || '?'}（pausedReason=${holdReason}），等秘书放行；⛔ 不自动 resume、不派下一环。`,
        }
      }
      if (plan.holdNextRingSkipped !== undefined && plan.holdNextRingSkipped !== '') {
        traceFn(`review ${ticketId} approve: holdNextRing ignored (${plan.holdNextRingSkipped})`)
      }
      // C5 环边界：**approve 收口**（唯一冻结 `post` 的路径）——在 `await advance(...)` **之前**、事务**之外**，
      // 所以收口写盘失败既不进 advance 事务、也改不了 `advanceChain` 返回值（B3 H-13）。
      try {
        await closeRevertRing({
          workspace,
          ticket: plan.ticket,
          chain: isObject(plan.chain) ? plan.chain : null,
          kind: 'approved',
          reason: 'approved',
          writerDone: true,
          trace: (line) => traceFn(line),
        })
      } catch (error) {
        traceFn('revert ring close (approve) failed: ' + String(error))
      }
      // ③④⑤ 都在 advance 内按固定顺序执行（先 notice 再推进）。
      await notice('result', plan.ticket)
      const record = typeof workersNs.getWorker === 'function' ? workersNs.getWorker(ticketId) : undefined
      const advanceInfo = {}
      await advance({ workspace, ticket: plan.ticket, workerSessionId: record?.sessionId, onInfo: (info) => Object.assign(advanceInfo, info) })
      // 早期版本：审阅通过 ⇒ 工单 done ⇒ 顶层工单发秘书完成报告（链内环默认过滤）。
      if (plan.to === 'done') {
        await reportCompletion(workspace, plan.ticket?.id ?? ticketId, 'review-approved')
        await milestoneAgentCleanup(workspace, 'ticket-approved', { ticketId: plan.ticket?.id ?? ticketId })
      }
      // 早期版本：paused 链 + 刚 approve ⇒ advance 已尝试自动 resume+补推；
      // 若仍被 paused 挡住，**明确返回给总管可执行的指引**（而不是静默 noop 让链卡住）。
      if (advanceInfo.code === 'chain-paused') {
        const chainId = typeof plan.ticket?.chainId === 'string' ? plan.ticket.chainId : ''
        return {
          ...plan,
          chainPaused: true,
          chainAdvance: {
            ...advanceInfo,
            guidance: `审阅已通过（工单 ${plan.ticket?.id ?? ticketId} 已 done），但链 ${chainId} 处于 paused（reason=${advanceInfo.pausedReason ?? 'unknown'}）。请交秘书调 superagent_chain_start({id:"${chainId}"}) 恢复链（总管面已缩面、无该工具）；恢复后插件会自动补推下一环（resume 补推 advance）。`,
          },
        }
      }
      if (advanceInfo.nextTicketId !== null && advanceInfo.nextTicketId !== undefined) return { ...plan, chainAdvance: advanceInfo }
      return plan
    }
    // reject 的 withState 外收尾
    if (plan.overLimit) {
      // A2 分支③：审阅连续打回超限（工单 needs_you(failed) + 链 needs_you，状态已落账）⇒ 统一失败上报。
      await reportFailureOf({
        workspace,
        branch: 'review-rejected-limit',
        code: 'review-rejected-limit',
        message: `审阅连续打回超限：工单已转 needs_you(reason=failed)、链已转 needs_you（状态已落账）；最后一次打回原因：${statusNorm.textOf(plan.ticket?.review?.note) || '（未写）'}`,
        ticket: plan.ticket,
        chain: plan.chain,
        stateUpdated: true,
        initiatorSessionId: callerSessionId,
      })
      await notice('failed', plan.ticket, { text: '审阅连续打回超限：工单已转 needs_you(reason=failed)、链已转 needs_you（状态已落账）。' })
      // 早期版本：顶层工单 failed ⇒ 秘书完成报告（链内环默认过滤）。
      await reportCompletion(workspace, plan.ticket?.id ?? ticketId, 'review-rejected-limit')
      await milestoneAgentCleanup(workspace, 'ticket-failed', { ticketId })
      if (driver) {
        // 早期版本 R4-B1：I6 秘书目标调用方补参（notification-address 解析 + 审计留痕）。
        const secretaryResolution = await resolveSecretaryTargetOf(workspace, { chain: plan.chain, ticket: plan.ticket })
        await driver.onFailureEscalated({
          workspace,
          ticket: plan.ticket,
          chain: plan.chain,
          reason: 'review-rejected-limit',
          stateUpdated: true,
          ...secretaryTargetParamsOf(secretaryResolution),
        })
      }
      return plan
    }
    // I2：打回指令作为新一轮执行者的任务卡（workers.start 的 taskCard 通道直投）
    const rejectText = buildRejectInstruction({
      ticket: plan.ticket,
      review: plan.ticket.review,
      priorSummary: plan.priorSummary,
      chain: plan.chain,
      attempt: plan.attemptCount + 1,
    })
    // 早期版本 B4：I2 打回重派卡（custom taskCard 直投，绕过 buildTaskCard）同样注入
    // 「前次 attempt 证据文件」清单 —— 复用 workers.js 单一来源 helper（B 文件；⛔ 不改 A 文件 chain-prompts.js）。
    // fake harness 注入的 workers 面可能没有该 helper（m8:112 只有 getWorker）⇒ typeof 守卫后不追加、不抛。
    const rejectEvidenceLine = typeof workersNs.buildPriorAttemptEvidenceSection === 'function'
      ? workersNs.buildPriorAttemptEvidenceSection(plan.ticket)
      : ''
    const rejectCard = rejectEvidenceLine === '' ? rejectText : `${rejectText}\n\n${rejectEvidenceLine}`
    const started = await startWorkerFn(workspace, plan.ticket, callerSessionId, input.agent, {
      taskCard: rejectCard,
      forceNewSession: true,
    })
    if (driver) {
      await driver.onReviewRejected({
        workspace,
        ticket: plan.ticket,
        chain: plan.chain,
        text: rejectCard,
        attempt: plan.attemptCount + 1,
        targetSessionId: started?.sessionId,
        delivered: started?.ok === true,
      })
    }
    if (!started || started.ok !== true) {
      // 执行者注入失败 ⇒ 工单 needs_you(failed) + 先落账再上抛（§9.3 降级；早期版本六态口径）。
      let failed
      try {
        failed = await withStateFn(workspace, (state) => {
          const live = ticketsNs.getTicket(state, ticketId)
          if (!live || statusNorm.fromTicketStatus(live.status) !== 'queued') return { ok: false, code: 'skip' }
          const moved = ticketsNs.transition(state, live, 'needs_you', {
            needsYouReason: 'failed',
            error: `review-retry-start-failed: ${started?.code ?? 'unknown'} ${started?.message ?? ''}`.trim(),
          })
          if (moved.ok === false) return { ok: false, code: moved.code }
          if (isNonEmptyString(live.chainId) && typeof chainsNs.markChainNeedsYou === 'function') {
            chainsNs.markChainNeedsYou(state, live.chainId, 'failed', { note: 'retry-start-failed' })
          }
          const chain = isNonEmptyString(live.chainId) ? state.chains?.[live.chainId] : undefined
          return { ok: true, ticket: clone(ticketsNs.getTicket(state, ticketId)), chain: isObject(chain) ? clone(chain) : undefined }
        })
      } catch (error) {
        traceFn(`review reject start-failed bookkeeping failed ${ticketId}: ${String(error)}`)
      }
      // A2 分支④：审阅打回后执行者重建失败（工单 needs_you(failed)，状态已/未落账如实）⇒ 统一失败上报。
      await reportFailureOf({
        workspace,
        branch: 'review-retry-start-failed',
        code: statusNorm.textOf(started?.code) || 'review/retry-start-failed',
        message: `审阅打回后执行者启动失败：${statusNorm.textOf(started?.message) || '执行者会话启动失败'}`,
        ticket: failed?.ticket ?? plan.ticket,
        chain: failed?.chain ?? plan.chain,
        stateUpdated: failed?.ok === true,
        initiatorSessionId: callerSessionId,
      })
      await notice('failed', failed?.ticket ?? plan.ticket, { text: '审阅打回后执行者启动失败：工单已转 needs_you(reason=failed)（状态已落账）。' })
      // 早期版本：顶层工单 failed ⇒ 秘书完成报告（链内环默认过滤）。
      await reportCompletion(workspace, (failed?.ticket ?? plan.ticket)?.id ?? ticketId, 'review-retry-start-failed')
      await milestoneAgentCleanup(workspace, 'ticket-failed', { ticketId })
      if (driver) {
        // 早期版本 R4-B1：I6 秘书目标调用方补参（notification-address 解析 + 审计留痕）。
        const secretaryResolution = await resolveSecretaryTargetOf(workspace, {
          chain: failed?.chain ?? plan.chain,
          ticket: failed?.ticket ?? plan.ticket,
        })
        await driver.onFailureEscalated({
          workspace,
          ticket: failed?.ticket ?? plan.ticket,
          chain: failed?.chain ?? plan.chain,
          reason: 'review-retry-start-failed',
          stateUpdated: failed?.ok === true,
          ...secretaryTargetParamsOf(secretaryResolution),
        })
      }
      return { ok: false, code: 'review/retry-start-failed', message: started?.message ?? '执行者会话启动失败', ticket: failed?.ticket ?? plan.ticket }
    }
    return plan
  }

  /**
   * 链推进（固定五步 ③④⑤ 的载体）。
   *
   * 顺序：①`advanceChain`（更新链状态 + 写 `ticket.flow.chainUpdatedAt`）→ ②`driver.onReviewApproved`
   * （重建"最近 3 任务"窗口 + 注入 T1 压缩指令 + 记录压缩请求，失败只记录）→ ③链结束则
   * `cleanupManagerChain`（先落账再 I5 注入）→ ④`startWorker(next)`（**最后**，任务卡带上一环交接）。
   *
   * 顺序守卫：**done** 工单没有 `ticket.flow.reviewedAt`（＝没经过总管审阅）⇒ 记
   * `flow/order-violation` 事件并**不推进**（返回 undefined）。失败/阻塞的 pause 推进不受此限
   * （否则违反"失败先落账"）。
   *
   * @param {{workspace:string, ticket:object, workerSessionId?:string, allowUnreviewed?:boolean}} input
   * @returns {Promise<object|undefined>} 下一环工单快照（未推进 ⇒ undefined）
   */
  async function advance(input = {}) {
    const { workspace, ticket, workerSessionId } = input
    if (!isObject(ticket) || !isNonEmptyString(ticket.chainId)) return undefined
    // 2026-12-02 事故补漏 B（review.state 消费方穷举发现的误报项，本环一并修）：
    // stopped 票经「只存档不推进」（review.archived=true）后**没有** `flow.reviewedAt`（存档⛔ 不写该戳，
    // 否则会被当成「审阅已通过」的事实）。若秘书随后 `superagent_ticket_retry`（票回 queued，review 档案保留）
    // 再 `chain_start`，`resumeChain` 会把链恢复成 running 并补推 advance → 走到这里时票 status 已非 done，
    // 顺序守卫不生效 ⇒ 会先 advanceChain（`ticket-not-terminal` 等安全失败）再发一次 `startWorker` 唤醒执行者
    // （违反「恢复路径只认 chain_stop/retry」的零推进口径）。⇒ 当前环票**未经正常审阅**（无 reviewedAt）
    // 且链尚 running/queued ⇒ 记 order-violation 并**不推进**（⛔ 不改状态机出边、⛔ 不新增工具）。
    if (
      reviewEnabled
      && input.allowUnreviewed !== true
      && ticket.status !== 'done'
      && typeof ticket.flow?.reviewedAt !== 'string'
      && isObject(ticket.review)
      && ticket.review.archived === true
    ) {
      const liveChainStatus = await (async () => {
        try {
          const live = await readStateFn(workspace)
          const chain = isObject(live?.chains) ? live.chains[ticket.chainId] : undefined
          return isObject(chain) ? statusNorm.fromChainStatus(chain) : ''
        } catch {
          return ''
        }
      })()
      if (liveChainStatus === 'running' || liveChainStatus === 'queued') {
        try {
          await appendEventFn(workspace, {
            kind: 'flow/order-violation',
            ticketId: ticket.id,
            chainId: ticket.chainId,
            reason: 'advance-before-review',
            archivedTicketStatus: isNonEmptyString(ticket.review.archivedTicketStatus) ? ticket.review.archivedTicketStatus : 'stopped',
            at: now(),
          })
        } catch {
          /* 事件 best-effort */
        }
        traceFn(`flow order violation: advance ${ticket.id} before review (chain ${ticket.chainId}; review archived, no reviewedAt)`)
        return undefined
      }
    }
    if (ticket.status === 'done' && reviewEnabled && !ticket.flow?.reviewedAt && input.allowUnreviewed !== true) {
      try {
        await appendEventFn(workspace, {
          kind: 'flow/order-violation',
          ticketId: ticket.id,
          chainId: ticket.chainId,
          reason: 'advance-before-review',
          at: now(),
        })
      } catch {
        /* 事件 best-effort */
      }
      traceFn(`flow order violation: advance ${ticket.id} before review (chain ${ticket.chainId})`)
      return undefined
    }
    let nextTicket
    let autoResumed = false
    // 早期版本 M 环：**链边界（chain-boundary）压缩触发点已拆除**——
    // 压缩只在链终态里程碑触发（cleanupManagerChain → milestone）；环边界不再发起任何压缩请求/本地切。
    try {
      const outcome = await withStateFn(workspace, async (state) => {
        // 早期环3：暂停的票/链**不推进**
        // （暂停期零推进；auto-resume 在 advanceChainWithResume 里也已按用户暂停守卫）。
        const liveTicketRow = isObject(state.tickets) && isNonEmptyString(ticket.id) ? state.tickets[ticket.id] : undefined
        const pausedTicket = isObject(liveTicketRow) && statusNorm.fromTicketStatus(liveTicketRow.status) === 'paused'
        const liveChainRow = isNonEmptyString(ticket.chainId) && isObject(state.chains) ? state.chains[ticket.chainId] : undefined
        const pausedChain = isObject(liveChainRow) && statusNorm.fromChainStatus(liveChainRow.status) === 'paused'
        if (pausedTicket || pausedChain) {
          return {
            advanced: { ok: false, code: pausedTicket ? 'ticket-paused' : 'chain-paused', paused: true },
            autoResumed: false,
            skippedByPause: true,
          }
        }
        // 早期环4：**pending-audit 冻结新环推进**（审核裁决前不把链推进到下一环；
        // 本环在飞报告/审阅落账不受影响，approve 后既有 applied 路径接管，reject/timeout 清标记可继续推进）。
        {
          const auditBlock = pauseAudit.dispatchAuditBlockOf(state, { chain: liveChainRow, ticket: liveTicketRow })
          if (auditBlock !== undefined) {
            traceFn(`chain advance ${ticket.chainId}: ${auditBlock.code} (audit=${auditBlock.auditId})`)
            return {
              advanced: { ok: false, code: auditBlock.code, auditPending: true, auditId: auditBlock.auditId, message: auditBlock.message },
              autoResumed: false,
              skippedByAudit: true,
            }
          }
        }
        // 早期版本 [任务单 2]：paused 链 + 本票已 done（审阅已通过）⇒ 自动 resume 后重试一次 advanceChain
        // （纯函数 advanceChainWithResume，与 chainStarted 补推同口径；幂等）。
        const resumePlan = advanceChainWithResume(state, ticket.chainId, ticket, { chains: chainsNs, reviewEnabled })
        const advanced = resumePlan.advanced
        const autoResumed = resumePlan.autoResumed === true
        if (autoResumed) traceFn(`chain advance ${ticket.chainId}: paused chain auto-resumed (paused-waiting-review) -> ${advanced?.ok === false ? (advanced.code ?? 'failed') : (advanced?.action ?? 'ok')}`)
        if (!advanced || advanced.ok === false) {
          if (advanced?.code === 'chain-paused') {
            traceFn(`chain advance ${ticket.chainId}: paused-waiting-review (ticket ${ticket.id} status=${ticket.status}, pausedReason=${advanced.pausedReason ?? 'unknown'}); 需秘书 superagent_chain_start 恢复（总管面无该工具），或 approve 后自动补推`)
          }
          return { advanced, autoResumed }
        }
        const at = now()
        const live = ticketsNs.getTicket(state, ticket.id)
        if (isObject(live)) {
          live.flow = { ...(isObject(live.flow) ? live.flow : {}), chainUpdatedAt: at }
          live.updatedAt = at
        }
        // 早期版本 M 环：环边界 `compression.onBoundary` 触发点**已拆除**——
        // 不再在每环 approve 时发起边界压缩（唯一触发点=链终态里程碑）。record 保持 undefined（I3 压缩事实为空）。
        let record
        const next = advanced.nextTicketId ? ticketsNs.getTicket(state, advanced.nextTicketId) : undefined
        // 早期版本 R6：链终态自动写日报已下线（不再写 `.superagent/reports/`）。
        // 链结束（action='done'）或链已废弃（status='abandoned'）⇒ 账本快照交给 cleanupManagerChain；
        // R2：stop 已合并为可恢复 paused ⇒ ⛔ 不再是「链结束」。
        // **在 withState 之外**调用，避免嵌套 withState（§3.6 触发点）。
        const chainEnded = advanced.action === 'done' || advanced.status === 'abandoned'
        const liveChain = state.chains?.[ticket.chainId]
        // 早期版本 / F9-E E3：链终态 followups 迁移/清空调用已随账本归档删账清退
        // （`migrateChainFollowupsToTopLevel` 物理删除；⛔ 不再读写 state.followups / chain.followups）。
        // 早期版本 / F9-B R4：链推进（含链终态）后做 R-1 依赖满足复算（pending→ready；只升级、幂等）。
        const scopeReadiness = scopes.recomputeScopeItemReadinessInStateOf(state)
        return {
          advanced,
          autoResumed,
          record,
          next: next ? clone(next) : undefined,
          chain: isObject(liveChain) ? clone(liveChain) : undefined,
          chainSnapshot: chainEnded && isObject(liveChain) ? clone(liveChain) : undefined,
          scopeReadinessChanges: scopeReadiness.changed,
        }
      })
      nextTicket = outcome.next
      if (outcome.skippedByPause === true) {
        // 暂停对象不推进（design-card §C.4-3：暂停期零推进/零注入）。
        traceFn(`chain advance ${ticket.chainId}: skipped (${outcome.advanced?.code ?? 'paused'})`)
        return undefined
      }
      traceFn(`chain advance ${ticket.chainId}: ${outcome.advanced?.action ?? 'noop'}${outcome.advanced?.status ? ` status=${outcome.advanced.status}` : ''}${outcome.autoResumed ? ' (auto-resumed)' : ''}`)
      // C5 环边界：**链下一次动作 = 崩溃后惰性收口**（已终局但仍 open 的回退单元）。
      // 只在此处（advance 的 withState **事务外**）执行写盘；失败只 trace ⇒ ⛔ 改 advance/advanceChain 返回值。
      try {
        const ringState = await readStateFn(workspace).catch(() => undefined)
        const pendingRows = pendingRevertRingsOf({
          workspace,
          ticketOf: (ticketId) => (isObject(ringState?.tickets) ? ringState.tickets[ticketId] : undefined),
        })
        for (const row of pendingRows) {
          await closeRevertRing({ workspace, ticketId: row.ticketId, chain: null, kind: row.kind, reason: row.reason, trace: (line) => traceFn(line) })
        }
      } catch (error) {
        traceFn('revert ring lazy settle failed: ' + String(error))
      }
      // 早期版本 / F9-B R4：链终态驱动链绑定项 item.state（done/stopped）+ R-1 复算 ⇒ 既有 `scope/updated`
      // 审计（before/after；⛔ 新事件 kind）。best-effort，不影响链推进。
      await emitScopeItemStateEvents(workspace, outcome.advanced?.scopeItemStates, {
        reason: outcome.advanced?.status === 'done' ? 'chain-done' : 'chain-advance',
        by: ticket.id,
      })
      await emitScopeItemStateEvents(workspace, outcome.scopeReadinessChanges, {
        reason: 'readiness-recompute',
        by: ticket.id,
      })
      // 早期版本 M 环：**链边界压缩触发点已拆除**（原 `cause='chain-boundary'`
      // 的 delegateCompression 调用删除）——环边界不再注入压缩请求；唯一触发点=链终态里程碑。
      // 早期版本 [任务单 2]：把推进结果透出给调用方（decideReview 用于返回"已 approve，需 chain_start"指引）。
      try {
        if (typeof input.onInfo === 'function') {
          input.onInfo({
            action: outcome.advanced?.action ?? null,
            status: outcome.advanced?.status ?? null,
            code: outcome.advanced?.ok === false ? (outcome.advanced.code ?? 'failed') : null,
            nextTicketId: outcome.advanced?.nextTicketId ?? null,
            autoResumed: outcome.autoResumed === true,
            pausedReason: outcome.advanced?.pausedReason ?? null,
          })
        }
      } catch {
        /* 观察通道失败不影响推进 */
      }
      // ② 总管记忆窗口重建 + T1 压缩指令（I3；压缩失败只记录，不阻断下一环）。
      let suffix = ''
      // G2b-2（概念收敛批 R4 / ring-plan §R4.2-1 P0-2）：**per-chain 动态轮换判定必须在 I3 之前**——
      // I3（`driver.onReviewApproved`）会把「下一环（nextTicketId）」写进 T1 指令投给**本次审阅人（旧总管）**；
      // 旧总管已到换人阈值时不能再拿到下一环（授权文档 §三-1①）。判据与派发闸共用
      // `managerRotation.perChainRotateHoldGateOf`（P0-1 单一口径：ratio ≥ rotate ⇒ 需换新总管）。
      // fail-soft：读 settings/projcache 失败 ⇒ `holdGate` 为 undefined ⇒ 旧行为逐字不变（不 panic、不 failed）。
      let holdGate
      try {
        if (ticket.status === 'done' && isObject(outcome.chain) && nextTicket) {
          const gateRotation = managerRotation.normalizeManagerRotation(await readManagerRotationFn(workspace))
          const gateReviewer = typeof ticket.review?.reviewerSessionId === 'string' ? ticket.review.reviewerSessionId.trim() : ''
          if (managerRotation.isPerChainRotation(gateRotation) && gateReviewer !== '') {
            const gateUsage = await managerContextUsageOf({ workspace, sessionId: gateReviewer })
            if (isObject(gateUsage)) {
              holdGate = managerRotation.perChainRotateHoldGateOf({
                chain: outcome.chain,
                rotation: gateRotation,
                ticketId: nextTicket.id,
                usage: gateUsage,
                thresholds: managerContextThresholdsOf(await readWorkspaceSettingsFn(workspace)),
              })
            }
          }
        }
      } catch (error) {
        traceFn(`manager rotate hold gate failed ${ticket.chainId} (fail-soft): ${String(error)}`)
        holdGate = undefined
      }
      const rotateHold = holdGate?.applies === true && holdGate.ok === false
      if (rotateHold) {
        traceFn(`manager rotate: chain ${ticket.chainId} ring ${holdGate.ring} held before I3 (ratio=${holdGate.ratio} >= rotate=${holdGate.rotateRatio}); skip I3 injection to old manager`)
      }
      if (driver && ticket.status === 'done' && isObject(outcome.chain) && !rotateHold) {
        // 早期版本 / 0.6.31 Ring2 ⑲：I3 压缩指令按**本次审阅人**（per-ticket=当前环总管）
        // 注入，而非链级 managerSessionId（set 在 review.decidedAt 时写入）。
        const reviewerSessionId = typeof ticket.review?.reviewerSessionId === 'string' ? ticket.review.reviewerSessionId : ''
        // 早期版本 R2 / M2：一链一总管上下文阈值兜底视图（只读判定；
        // 缺省/异常 ⇒ undefined，不追加小节、不阻断推进）。per-ticket 每环已换人 ⇒ 判定为 none。
        let managerContext
        try {
          if (reviewerSessionId !== '') {
            managerContext = await managerContextAdvisoryOf({
              workspace,
              rotation: await readManagerRotationFn(workspace),
              sessionId: reviewerSessionId,
              chain: outcome.chain,
              chainId: ticket.chainId,
            })
          }
        } catch (error) {
          traceFn(`manager context advisory failed ${String(error)}`)
          managerContext = undefined
        }
        const compressed = await driver.onReviewApproved({
          workspace,
          ticket,
          chainId: ticket.chainId,
          chain: outcome.chain,
          nextTicketId: outcome.advanced?.nextTicketId,
          action: outcome.advanced?.action,
          ...(reviewerSessionId !== '' ? { managerSessionId: reviewerSessionId } : {}),
          ...(isObject(managerContext) ? { managerContext } : {}),
          // 早期版本：把边界压缩（`compression.onBoundary`）的返回透传给
          // 驱动，供 `managerMemory.compression` 真实记录 confirmed/mode/result/fallback/reason。
          compressionRecord: outcome.record,
        })
        if (nextTicket && typeof driver.buildNextTaskCardSuffix === 'function') {
          suffix = driver.buildNextTaskCardSuffix({
            chain: isObject(compressed?.chain) ? compressed.chain : outcome.chain,
            prevTicket: ticket,
            review: ticket.review,
            windowCard: compressed?.windowCard,
            nextTicketId: outcome.advanced?.nextTicketId,
          })
        }
        // 早期版本 M 环：**总管记忆（manager-memory）压缩触发点已拆除**——
        // I3 只重建「最近 3 任务」窗口卡；不再发起任何压缩请求（唯一触发点=链终态里程碑）。
      } else if (driver && nextTicket && typeof driver.buildNextTaskCardSuffix === 'function') {
        suffix = driver.buildNextTaskCardSuffix({
          chain: outcome.chain,
          prevTicket: ticket,
          review: ticket.review,
          nextTicketId: outcome.advanced?.nextTicketId,
        })
      }
      // ③ 链结束 ⇒ 总管 T1 清理 + I5（cleanupManagerChain 内部：先落账再注入）。
      if (outcome.chainSnapshot) await cleanupManagerChain({ workspace, chainSnapshot: outcome.chainSnapshot })
      // 早期版本小修：链正常终态（review approve → chain done，或 stopped）
      // ⇒ **有界补派一次**：复用既有唯一 drain timer（1.5s、dispatchTimers 去重），释放写链槽位后排队的
      // 写链首环无需等下一次 settle/settings/stop 无关事件。defer 分支保持不自旋（attempt2/lead 裁定②口径）。
      // 仅链终态（chainSnapshot 存在）触发；非终态推进/环边界不触发。
      if (outcome.chainSnapshot) {
        try { scheduleDispatchDrainFn(workspace) } catch { /* fail-soft：补派排期失败不阻断链终态 */ }
      }
      // 早期版本 / 0.6.31 Ring2 ⑱升级/⑲：环推进钩子（代码级【进度】行 + per-ticket 环末归档/
      // manager/rotated/下一环状态卡/缺环 queued）。返回 `{startNext:false}` ⇒ 下一环先不派（保持 queued）。
      let ringAdvance
      if (typeof deps.onRingAdvance === 'function') {
        try {
          ringAdvance = await deps.onRingAdvance({
            workspace,
            ticket,
            chain: outcome.chain,
            nextTicket,
            action: outcome.advanced?.action ?? null,
            chainEnded: outcome.chainSnapshot !== undefined,
          })
        } catch (error) {
          traceFn(`ring advance hook failed: ${String(error)}`)
          ringAdvance = undefined
        }
      }
      // ④ 最后才派下一环（固定五步第 ⑤ 步）。
      if (nextTicket) {
        if (ringAdvance?.startNext === false) {
          traceFn(`chain advance: next ring ${nextTicket.id} held queued (${ringAdvance.reason ?? 'ring-manager-unregistered'})`)
          // G2b-2（P0-2）：环边界 hold 的**结构化视图**（只作观测/审计：走既有 onInfo 观察口 + trace，
          // ⛔ 不新增 state 字段/事件 kind）；调用方（decideReview）据此可见下环被 hold 的原因。
          try {
            if (typeof input.onInfo === 'function') {
              input.onInfo({
                rotateHold: {
                  reason: statusNorm.textOf(ringAdvance.reason) || 'manager-spawn-required',
                  ring: Number.isInteger(ringAdvance.ring) ? ringAdvance.ring : null,
                  ticketId: nextTicket.id,
                  ...(isObject(ringAdvance.managerContext) ? { managerContext: ringAdvance.managerContext } : {}),
                },
              })
            }
          } catch { /* 观察通道失败不影响推进 */ }
        } else {
          const parentAgent = await resolveMainAgentFn(ticket.originSessionId)
          if (parentAgent === undefined) traceFn(`chain advance: parent agent unresolved for ${String(ticket.originSessionId)}`)
          await startWorkerFn(workspace, nextTicket, ticket.originSessionId, parentAgent, { taskCardSuffix: suffix })
        }
      }
    } catch (error) {
      traceFn(`chain advance failed: ${String(error)}`)
    }
    return nextTicket
  }

  /**
   * 2026-12-02 用户看板：链终态自动写一条「链结算」info 通告（用户回来能看见结果）。
   *
   * 挂载点：`cleanupManagerChain` **开头、`chainCleanupNeeded` 早退门之前**——生产 per-ticket 链
   * 没有 `chain.managerSessionId`，现有门会提前 `not-needed` 返回；若挂在门后则 0 触发（R1 §7-R1 实证）。
   *
   * 幂等：notices.json 无唯一键 ⇒ 用含 chainId 的文本 marker `【链结算】<chainId>` 先 read 再写
   * （同一终态链可能被 advance / chainStopped / ticketStopped 调 2–3 次）；⛔ 不新增 state 字段。
   *
   * 报告指针（总管裁定，R2 不搬存档写点）：`chainSnapshot.managerSessionId` 非空 ⇒
   * `<settings.archiveDir>/<chainId>.md`（T1 路径会写存档；实测 63/63 有）；否则（per-ticket 默认，实测 22/22 无存档）
   * ⇒ `.superagent/state.json chains.<chainId>`。⛔ 不写死「per-ticket 无存档」。
   *
   * fail-soft：读/写通告失败只 trace，永不阻断链终态清理；不改变 `cleanupManagerChain` 返回形状。
   * @param {string} workspace
   * @param {object} chainSnapshot
   * @returns {Promise<{ok:boolean, skipped?:string, chainId?:string, code?:string}>}
   */
  async function writeChainTerminalNoticeOnce(workspace, chainSnapshot) {
    try {
      const chainId = typeof chainSnapshot?.id === 'string' ? chainSnapshot.id.trim() : ''
      if (workspace === '' || chainId === '') return { ok: false, code: 'bad-chain-snapshot' }
      const marker = `【链结算】${chainId}`
      const read = await readNoticesFn(workspace)
      const existingRows = read !== null && typeof read === 'object' && Array.isArray(read.items) ? read.items : []
      if (existingRows.some((row) => statusNorm.textOf(row?.text).includes(marker))) {
        return { ok: true, skipped: 'already-noticed', chainId }
      }
      const title = statusNorm.textOf(chainSnapshot?.title) || chainId
      const status = statusNorm.textOf(chainSnapshot?.status) || 'unknown'
      // 结算数字复用既有 cleanup 记录口径（done/failed/环票列表单源；只读 state，不写账本）。
      let done = 0
      let failed = 0
      let rings = 0
      try {
        const state = await readStateFn(workspace)
        const ticketRows = isObject(state?.tickets) ? Object.values(state.tickets) : []
        const record = buildChainCleanupRecord(chainSnapshot, ticketRows, now())
        const summary = isObject(record?.summary) ? record.summary : {}
        done = Number(summary.done) || 0
        failed = Number(summary.failed) || 0
        rings = Array.isArray(summary.tickets) ? summary.tickets.length : 0
      } catch {
        /* 读 state 失败 ⇒ 结算数字按 0 如实标注（不伪造成本） */
      }
      const managerSessionId = statusNorm.textOf(chainSnapshot?.managerSessionId)
      let pointer = `${SUPERAGENT_DIR}/state.json chains.${chainId}`
      if (managerSessionId !== '') {
        try {
          const archiveSettings = await readArchiveSettings(workspace)
          const archiveDir = statusNorm.textOf(archiveSettings?.archiveDir) || 'archive-docs'
          pointer = `${archiveDir}/${chainId}.md`
        } catch {
          pointer = `${managerSessionId}（存档路径不可解析）`
        }
      }
      const text = `【链结算】${chainId}｜${title}｜终态：${status}｜环数：${rings}（done=${done} / failed=${failed}）｜报告：${pointer}｜时间：${now()}`
      const written = await writeNoticeFn(workspace, text)
      if (written?.ok !== true) {
        traceFn(`chain terminal notice write failed (fail-soft) ${chainId}: ${String(written?.code ?? written?.message ?? 'unknown')}`)
        return { ok: false, code: 'notice-write-failed', chainId }
      }
      return { ok: true, chainId, noticeId: statusNorm.textOf(written?.id) || null }
    } catch (error) {
      traceFn(`chain terminal notice failed (fail-soft): ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * R0/X2（2026-12-02）：链清理期压缩失败 ⇒ **一条**给 lead 的可操作告知（用户原话「1：压缩失败注入提示你。」）。
   *
   * 落点（单漏斗，⛔ 不伪造 ticket / ⛔ 新造 needs-you kind）：
   *  - kind = `result`（`notifier.js#NOTICE_KINDS` 既有值）；
   *  - 经 `notifyUnticketed`（无票承载；`ticketId` = 稳定幂等键 `chain-cleanup-compression-failed:<chainId>:<at>`），
   *    ⛔ 不走 needs_you 合并窗（不是「待你决定」）；
   *  - 目标会话 = 链 `originSessionId`（创建链的 lead 会话）；链上没有可用 origin ⇒ **看板 info 行**
   *    （`.superagent/notices.json`，`needsAttentionOf(...).notices` 源可见）。
   *
   * 门禁：**只对真失败**（`chainCleanupCompressionIsRecordedFailure`；`$ref` 幻影行不算 —— X1/X2 证伪结论）
   * 且**只在本事务真正落账时**（`booked.ok===true && booked.cleanup` 存在）调用 ⇒ `already-cleaned` /
   * `chain-missing` 等早退分支零推送。幂等：同链同失败重复调用，通知器去重窗口吞掉；超窗后消息 id 也相同
   * （`messageId` 含稳定键 ⇒ 宿主侧同 id 不重复上屏）。
   *
   * fail-soft：任何异常只 trace，⛔ 不改变 `cleanupManagerChain` 返回形状、⛔ 阻断清理主流程。
   * @param {string} workspace
   * @param {object} chainSnapshot
   * @param {object} cleanup `booked.cleanup`（已落账的清理记录）
   * @returns {Promise<object>} `{ok, code?, skipped?, kind?, ticketId?, delivered?, via?}`（诊断用；调用方只 trace）
   */
  async function notifyChainCleanupCompressionFailureOnce(workspace, chainSnapshot, cleanup) {
    try {
      const chainId = statusNorm.textOf(chainSnapshot?.id)
      if (workspace === '' || chainId === '') return { ok: false, code: 'bad-input' }
      const compression = isObject(cleanup) ? cleanup.compression : undefined
      if (!chainCleanupCompressionIsRecordedFailure(compression)) return { ok: true, skipped: 'no-recorded-failure' }
      // 同类失败累计条数（读侧投影：`$ref` 幻影行单列不计；读失败 ⇒ 只报本链 1 条，⛔ 不猜）。
      let failedCount = 1
      let cleanupState
      try {
        cleanupState = await readStateFn(workspace)
        const anomaly = chainCleanupCompressionAnomalyOf(cleanupState)
        if (Number.isInteger(anomaly?.failedCount) && anomaly.failedCount > 0) failedCount = anomaly.failedCount
      } catch { /* fail-soft：只用本链 1 条 */ }
      const text = buildChainCleanupCompressionNoticeText({
        chainId,
        compression,
        counts: { failedCount },
        chainStatus: statusNorm.textOf(chainSnapshot?.status),
      })
      const ticketId = chainCleanupCompressionNoticeIdOf(chainId, compression)
      if (text === '' || ticketId === '') return { ok: false, code: 'no-text' }
      // A4b：链清理告知只投链**唯一可变控制者**（ownerSessionId）；origin 只记录发起者，不参与判定。
      // A4d：双源并集——链绑定 scope 时 scope lead 优先（chain-authority.js 单点）。
      const ownerSessionId = effectiveChainOwnerOf(chainSnapshot, cleanupState)
      const payload = {
        originSessionId: ownerSessionId,
        text,
        ticketId,
        chainId,
        messageId: `superagent:${ticketId}`,
      }
      const send = notifyUnticketedFn !== undefined
        ? (kind, extra) => notifyUnticketedFn(noticeCtx, kind, extra)
        : (noticeCtx === undefined ? undefined : (kind, extra) => notifyUnticketed(noticeCtx, kind, extra))
      if (send !== undefined && ownerSessionId !== '') {
        const sent = await send('result', payload)
        const delivered = isObject(sent) && sent.delivered === true
        traceFn(`chain cleanup compression notice ${chainId}: ${delivered ? 'delivered' : `not-delivered(${statusNorm.textOf(sent?.reason) || '?'})`}`)
        if (delivered) return { ok: true, kind: 'result', ticketId, delivered: true, via: 'notice' }
      }
      // 无可用 owner 会话 / 投递未成功 ⇒ 看板 info 行（工作区级；用户在看板「需要你做什么」可见）。
      const written = await writeNoticeFn(workspace, text)
      const ok = isObject(written) && written.ok === true
      traceFn(`chain cleanup compression notice ${chainId}: board-info ${ok ? statusNorm.textOf(written?.id) : `failed(${statusNorm.textOf(written?.code) || '?'})`}`)
      return { ok, kind: 'info', ticketId, delivered: false, via: 'board-notice' }
    } catch (error) {
      traceFn(`chain cleanup compression notice failed (fail-soft): ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * T-20261206-684：**门开一行**（跨 scope 依赖门打开的一次性通知；A-lite 只通知、⛔ 不自动建链/开工）。
   *
   * 触发：链终态（`fromChainStatus==='done'`）且该链绑定 scope（`chain.scopeId`）**收口完成**
   * （`closureReady`；链 done 只是触发事件，不是完成判据）⇒ 对**直接依赖**它的 scope 各发一条
   * 「S-B 已可开工（依赖 S-A 已完成）」到 S-B 的 `leadSessionId`。
   *
   * 落点：由 `cleanupManagerChain` 在 `chainCleanupNeeded` 早退门**之前**调用（per-ticket 链无
   * `managerSessionId`，门后会 0 触发）；投递复用既有 `driver.injectOnce`（幂等/冷唤醒/审计），
   * 审计 point=`SCOPE-READY`、幂等键 `SCOPE-READY:<S-B>:<S-A>`（⛔ 新投递通道/⛔ 事件 kind）。
   *
   * 边界（R1-review §4.5）：链未绑 scope / 非 done / S-A 未收口 / S-B 还有其它未完成依赖 / S-B 归档 /
   * 无 lead ⇒ 不投递（归档/无 lead 落既有 `chain/injection` 可见 skip；⛔ 不回落工作区 lead/秘书）。
   * 跨链重复：`scopeReadyNoticesOf` 预扫全账本成功记录 + `injectOnce` 账本双保险。
   * fail-soft：读/派生/投递失败只 trace，⛔ 阻断链终态清理、⛔ 改变 `cleanupManagerChain` 返回形状。
   *
   * @param {string} workspace
   * @param {object} chainSnapshot 触发链快照（`id`/`scopeId`；终态以 state 实时链为准）
   * @returns {Promise<{ok:boolean, chainId?:string, notices?:number, delivered?:number, deduped?:number,
   *   skipped?:Array<{scopeId:string, reason:string}>, code?:string}>}
   */
  async function scopeReadyNoticePass(workspace, chainSnapshot) {
    const result = { ok: true, notices: 0, delivered: 0, deduped: 0, skipped: [] }
    try {
      if (typeof workspace !== 'string' || workspace === '') return { ...result, ok: false, code: 'no-workspace' }
      const chainId = statusNorm.textOf(chainSnapshot?.id)
      if (chainId === '') return { ...result, ok: false, code: 'bad-chain-snapshot' }
      const state = await readStateFn(workspace)
      const chain = isObject(state?.chains) ? state.chains[chainId] : undefined
      if (!isObject(chain)) return { ...result, ok: false, code: 'chain-missing', chainId }
      const openingScopeId = statusNorm.textOf(chain.scopeId)
      if (openingScopeId === '') return { ...result, chainId, skipped: [{ scopeId: '', reason: 'chain-unbound' }] }
      if (statusNorm.fromChainStatus(chain) !== 'done') return { ...result, chainId, skipped: [{ scopeId: openingScopeId, reason: 'chain-not-done' }] }
      const scopesList = scopes.normalizeScopes(state)
      const opening = scopes.findScopeById(scopesList, openingScopeId)
      if (opening === undefined) return { ...result, chainId, skipped: [{ scopeId: openingScopeId, reason: 'scope-missing' }] }
      // 只对「直接依赖触发 scope」的 scope 做源文档预读（有界；⛔ 全账本 IO）。
      const needed = new Set([openingScopeId])
      let dependentCount = 0
      for (const row of scopesList) {
        if (!isObject(row)) continue
        const deps = Array.isArray(row.dependsOn) ? row.dependsOn.map((value) => statusNorm.textOf(value)) : []
        if (!deps.includes(openingScopeId)) continue
        dependentCount += 1
        needed.add(statusNorm.textOf(row.id))
        for (const depId of deps) if (depId !== '') needed.add(depId)
      }
      if (dependentCount === 0) return { ...result, chainId, skipped: [{ scopeId: openingScopeId, reason: 'no-dependents' }] }
      const sources = {}
      for (const id of needed) {
        const row = scopes.findScopeById(scopesList, id)
        if (!isObject(row) || statusNorm.textOf(row.sourcePath) === '') continue
        try {
          sources[id] = await scopes.readScopeSourceParsed(workspace, row.sourcePath)
        } catch {
          /* fail-soft：该目标按未完成（fail-closed），trace 在扫描 skip 中可见 */
        }
      }
      const scan = scopes.scopeReadyNoticesOf(state, { chainId, sources })
      result.notices = scan.notices.length
      result.skipped = scan.skipped
      for (const skip of scan.skipped) {
        if (skip.reason === 'chain-unbound' || skip.reason === 'no-dependents' || skip.reason === 'chain-not-done') continue
        traceFn(`scope-ready skip chain=${chainId} scope=${skip.scopeId || '-'} reason=${skip.reason}`)
        // 可见审计：复用既有 `chain/injection`（ok:false/delivery:skipped；⛔ 新事件 kind/⛔ 新通道）。
        try {
          await appendEventFn(workspace, {
            kind: 'chain/injection',
            at: now(),
            point: 'SCOPE-READY',
            key: skip.scopeId === '' ? '' : scopes.scopeReadyNoticeKeyOf(skip.scopeId, openingScopeId),
            target: null,
            mode: 'skipped',
            ok: false,
            delivery: 'skipped',
            delivered: false,
            chainId,
            ...(skip.scopeId === '' ? {} : { scopeId: skip.scopeId }),
            error: skip.reason,
          })
        } catch {
          /* 事件是证据，不是阻断 */
        }
      }
      if (typeof driver?.injectOnce !== 'function') {
        if (scan.notices.length > 0) traceFn(`scope-ready notice driver unavailable chain=${chainId} notices=${scan.notices.length}`)
        return { ...result, ok: scan.notices.length === 0, ...(scan.notices.length === 0 ? {} : { code: 'no-injector' }), chainId }
      }
      for (const notice of scan.notices) {
        try {
          const injected = await driver.injectOnce({
            workspace,
            // 审计标签（非 I1–I6 流程点；`injectOnce` 允许自定义 point）；key 已带 `SCOPE-READY:` ⇒ 原样保留。
            point: 'SCOPE-READY',
            key: notice.key,
            chainId,
            store: 'chain',
            targetSessionId: notice.leadSessionId,
            targetRole: 'manager',
            injectKind: 'scope-ready',
            scopeId: notice.dependentScopeId,
            text: `${notice.dependentScopeId} 已可开工（依赖 ${notice.openingScopeId} 已完成）`,
            ...(statusNorm.textOf(chain.managerSessionId) === '' ? {} : { senderSessionId: statusNorm.textOf(chain.managerSessionId) }),
          })
          if (isObject(injected) && injected.delivered === true) result.delivered += 1
          else if (isObject(injected) && injected.delivery === 'deduped') result.deduped += 1
          traceFn(`scope-ready notice chain=${chainId} ${notice.dependentScopeId} <- ${notice.openingScopeId}: ${isObject(injected) ? `${injected.delivery ?? '-'}${injected.code === undefined ? '' : `(${injected.code})`}` : 'no-result'}`)
        } catch (error) {
          traceFn(`scope-ready notice failed (fail-soft) chain=${chainId} ${notice.dependentScopeId}: ${String(error)}`)
        }
      }
      return { ...result, chainId }
    } catch (error) {
      traceFn(`scope-ready notice pass failed (fail-soft): ${String(error)}`)
      return { ...result, ok: false, code: 'internal' }
    }
  }

  /**
   * 早期版本链结束：总管 T1 里程碑压缩清理（§3.6，用户裁 1A）。
   *
   * 顺序严格遵守「**先落账再动作**」：
   *  ① `withState` 写 `chain.cleanup = {at, mode:'T1-compress', by:'manager-requested',
   *     summary:{chainId,status,tickets, done,failed}, compressed:false}`，并把该总管名下
   *     `route==='manager' && managerSessionId===chain.managerSessionId && status==='running'`
   * 的排链工单置 `done`（`result.summary='链 <id> <status> 结束'` + `result.chainId` 回填）；
   *  ② 账本写完后注入 **I5**（`driver.onChainEnded`：总管交接 + 秘书链摘要）；无 driver 时回退
   * 旧的单条 T1 指令注入（兼容）；
   *  ③ `chain.cleanup.promptSent/promptAt` + `compressed='requested'`
   *     （host 侧无法直接调 preset realm 的压缩 ⇒ 如实标注"已请求"而不是"已压缩"）。
   *
   * 幂等：`chainCleanupNeeded()` 为假（已有 cleanup / 没有 managerSessionId）⇒ 总管 T1 清理跳过；
   * **但里程碑压缩不跳过**（attempt2/B1：链终态先触发一次，触发体账本幂等）。
   * 永不抛（所有异常 catch 后 trace）。
   *
   * @param {{workspace:string, chainSnapshot:object}} input
   * @returns {Promise<{ok:boolean, skipped?:string, code?:string, chainId?:string, milestone?:object}>}
   */
  async function cleanupManagerChain(input = {}) {
    const { workspace, chainSnapshot } = input
    try {
      if (typeof workspace !== 'string' || workspace === '') return { ok: false, code: 'no-workspace' }
      const chainId = typeof chainSnapshot?.id === 'string' ? chainSnapshot.id : undefined
      // 2026-12-02 用户看板：链结算 info 通告（**必须挂在下方 chainCleanupNeeded 早退门之前**——
      // per-ticket 链无 managerSessionId 会提前 not-needed 返回；幂等 marker 去重；fail-soft 永不阻断清理）。
      await writeChainTerminalNoticeOnce(workspace, chainSnapshot)
      // T-20261206-684：**门开一行**（跨 scope 依赖门打开通知）—— 必须与上一行同点挂在
      // `chainCleanupNeeded` 早退门**之前**（per-ticket 链无 managerSessionId ⇒ 门后会 0 触发）；
      // fail-soft：任何异常只 trace，⛔ 阻断链终态清理、⛔ 改变返回形状。
      try {
        await scopeReadyNoticePass(workspace, chainSnapshot)
      } catch (error) {
        traceFn(`scope-ready notice pass failed (fail-soft): ${String(error)}`)
      }
      // H2（交接镜像，T-20261202-412）：**交接周期收口**（授权文档 §三-3「旧子会话全部结束后，镜像登记自动
      // 收口」）。位置与上一行同款：挂在 `chainCleanupNeeded` 早退门之前（per-ticket 链无 managerSessionId
      // 会提前 not-needed 返回；⛔ 放门后就永远收不了口）。复用既有链终态清理点，⛔ 不新增 timer/事件 kind；
      // 幂等（已关闭行 no-op）+ fail-soft（失败只 trace，⛔ 不阻断清理）。
      if (chainId !== undefined && handoverMirror !== undefined && typeof withStateFn === 'function') {
        try {
          await withStateFn(workspace, (state) => {
            if (!isObject(state)) return { ok: false }
            try {
              const closed = handoverMirror.closeByChainInState(state, { chainId, reason: 'chain-terminal', at: now() })
              if (isObject(closed) && closed.ok === true && Array.isArray(closed.closed) && closed.closed.length > 0) {
                traceFn(`handover mirror closed ${chainId}: ${closed.closed.join(',')}`)
              }
              return closed
            } catch (error) {
              // 事务内捕获：镜像登记形状异常 ⇒ 本事务只丢掉镜像改动（⛔ 不连累清理主流程）。
              traceFn(`handover mirror close failed (fail-soft): ${String(error)}`)
              return { ok: false }
            }
          })
        } catch (error) {
          traceFn(`handover mirror close transaction failed (fail-soft): ${String(error)}`)
        }
      }
      // 早期版本 M 环 [attempt2 审阅 B1 修复]：**里程碑压缩不依赖总管 T1 清理门**——
      // 旧实现把唯一里程碑触发点放在 `chainCleanupNeeded()` 之后，而该门要求 `chain.managerSessionId`
      // 为非空字符串；生产 `managerRotation='per-ticket'` 的链**没有**该字段（state 实证 undefined）
      // ⇒ 装后链终态 **0 触发**（核心功能等于关着）。现在链终态**先**触发里程碑压缩（触发体自带
      // 幂等账本 `state.compressionMilestones`，重复调用 deduped），再走总管 T1 清理（有
      // managerSessionId 才继续）；两件事互不阻断（压缩失败 fail-soft 不影响清理）。
      //
      //  **唯一触发点=链终态 chain-terminal**；
      // 顶层工单（无链）终态**不触发**（无链无法按链归属 ⇒ 不发起；也不报错/不写事件）。
      const chainMilestone = chainId === undefined
        ? undefined
        : await delegateCompression(workspace, {
          cause: 'milestone',
          key: compressionDelegationKeyOf({ cause: 'milestone', chainId }),
          chainId,
          milestone: true,
        })
      if (!chainCleanupNeeded(chainSnapshot)) {
        return { ok: true, skipped: 'not-needed', ...(chainMilestone === undefined ? {} : { milestone: chainMilestone }) }
      }
      const managerSessionId = chainSnapshot?.managerSessionId
      if (chainId === undefined || typeof managerSessionId !== 'string' || managerSessionId === '') {
        return { ok: false, code: 'bad-chain-snapshot', ...(chainMilestone === undefined ? {} : { milestone: chainMilestone }) }
      }
      const cleanupDelegationRecord = isObject(chainMilestone) && isObject(chainMilestone.record)
        ? chainMilestone.record
        : undefined
      // ① 先更新账本（这一段是唯一的事实来源；动作失败的链下次仍按记录判断）。
      // 早期版本：写前意图（journal），成功 commit / 失败 abort。
      const cleanupTxn = await beginIntent(workspace, 'chain.cleanup', { chainId }, {}, { trace: traceFn })
      const booked = await withStateFn(workspace, (state) => {
        const chain = state.chains?.[chainId]
        if (!chain || typeof chain !== 'object') return { ok: false, code: 'chain-missing' }
        if (!chainCleanupNeeded(chain)) return { ok: true, skipped: 'already-cleaned' }
        const at = now()
        const record = buildChainCleanupRecord(chain, Object.values(state.tickets ?? {}), at, {
          ...(isObject(state.lastCompression) ? { lastCompression: state.lastCompression } : {}),
          ...(cleanupDelegationRecord === undefined ? {} : { delegation: cleanupDelegationRecord }),
        })
        // 早期版本 / F9-E E3：followups 账本已归档删除 ⇒ 链结束 triage 门禁/
        // followupsMigration/followupsFinalize 记录全部清退（旧行已快照归档，⛔ 不再读/写 followups）。
        chain.cleanup = record
        // 链结束 ⇒ **旧账本遗留**的本链排链父单终态兜底。
        //
        // 早期版本 / 0.6.37 环4：新账本父单在 chainCreated hook
        // 即已转化 done（`convertedToChain` + 审计事件）⇒ 这里正常命中 0 行（`closed:[]`）；本段只保留
        // **旧账本兜底**：链 parent 指针精确匹配（无指针 ⇒ 保守不关）+ 仍为 running 的遗留行。
        // ⛔ 移除旧「排链票带 chainId 回填」兜底（新账本不再回填 chainId；父子归属只看 parent 指针）。
        const parentIds = new Set(
          [chain.parentAssignmentTicketId, chain.parentTicketId, chain.assignmentTicketId, chain.managerAssignmentTicketId]
            .filter((id) => typeof id === 'string' && id !== ''),
        )
        const belongsToThisChain = (row) => parentIds.size > 0 && parentIds.has(row.id)
        const closedTickets = []
        const preservedTickets = []
        for (const row of Object.values(state.tickets ?? {})) {
          if (!row || row.route !== 'manager') continue
          if (row.managerSessionId !== managerSessionId) continue
          if (row.status !== 'running') continue
          if (!belongsToThisChain(row)) {
            // 同总管、非本链的 running 排链票：**保留**（准确记录证据，便于真机复核未误关）。
            preservedTickets.push(row.id)
            continue
          }
          const moved = ticketsNs.transition(state, row, 'done', {
            result: { ...(row.result ?? {}), summary: `链 ${chainId} ${chain.status} 结束（旧账本父单兜底）`, chainId },
          })
          if (moved?.ok !== false) closedTickets.push(row.id)
        }
        record.assignmentClose = {
          policy: 'chain-parent-only',
          legacyBackfillOnly: true,
          parentIds: [...parentIds],
          closed: [...closedTickets],
          preserved: [...preservedTickets],
        }
        chain.updatedAt = at
        return { ok: true, cleanup: clone(record), closedTickets }
      })
      if (booked?.ok === false) {
        await finishIntent(workspace, cleanupTxn.txnId, 'abort', { code: booked.code ?? 'bookkeeping-failed' }, { trace: traceFn })
        traceFn(`manager cleanup bookkeeping failed ${chainId}: ${booked.code ?? '?'}`)
        return { ok: false, code: booked.code ?? 'bookkeeping-failed' }
      }
      await finishIntent(workspace, cleanupTxn.txnId, booked?.ok === false ? 'abort' : 'commit', booked?.ok === false ? { code: booked.code ?? 'bookkeeping-failed' } : {}, { trace: traceFn })
      if (booked?.skipped === 'already-cleaned') return { ok: true, skipped: 'already-cleaned' }
      // R0/X2（2026-12-02）：账本刚落定 ⇒ **只对真失败**推一条「链清理期压缩失败」告知（无票 result；
      // 无可用 origin 会话退化为看板 info 行）。挂在「已落账」之后、早退分支之后 ⇒ 重复清理零推送；
      // fail-soft：异常只 trace，⛔ 不改返回形状 / ⛔ 阻断清理主流程 / ⛔ 改压缩行为。
      if (isObject(booked?.cleanup)) {
        try {
          await notifyChainCleanupCompressionFailureOnce(workspace, chainSnapshot, booked.cleanup)
        } catch (error) {
          traceFn(`chain cleanup compression notice skipped (fail-soft): ${String(error)}`)
        }
      }
      // 早期版本 / F9-E E1：**followups done>30d 归档已停**（E1 停写）——旧行只读保留，
      // 不再写 `.superagent/archive/followups/`、不再回写 `cleanup.followupsArchive`；E3 统一归档/删除。
      // ② 账本写完后注入 I5（总管交接 + 秘书链摘要；先落账后上抛）。
      let promptSent = false
      let promptError = ''
      if (driver) {
        // 早期版本 R4-B1：调用方补参 —— 链终态秘书目标走 notification-address 解析
        // （旧 I5 只按 deps.secretaryOf/排链工单 origin 裸取、无账本/归档过滤）。
        const secretaryResolution = await resolveSecretaryTargetOf(workspace, { chain: { ...chainSnapshot, cleanup: booked.cleanup } })
        const ended = await driver.onChainEnded({
          workspace,
          chainId,
          chain: { ...chainSnapshot, cleanup: booked.cleanup },
          summary: booked.cleanup?.summary,
          managerSessionId,
          ...secretaryTargetParamsOf(secretaryResolution),
        })
        promptSent = ended?.ok === true
        if (!promptSent) promptError = ended?.manager?.code ?? ended?.code ?? 'injection-failed'
      } else if (typeof deps.injectToManager === 'function') {
        const statusText = typeof chainSnapshot?.status === 'string' ? chainSnapshot.status : 'unknown'
        const instruction = `链 ${chainId} 已结束（${statusText}）。请：①产出链交接摘要（链号/终态/每环工单+结果指针/未决项）用 send_message 发秘书；②T1 里程碑压缩已由插件转派秘书(root) 根会话（delegatedTo:lead；子会话无 SessionStore，⛔ 不要在本会话调用 superagent_compress）；③之后待命下一条链，⛔ 不引用已清理细节。`
        const injected = await deps.injectToManager(managerSessionId, instruction)
        promptSent = injected?.ok === true
        if (!promptSent) promptError = `${injected?.code ?? 'inject-failed'}`
      }
      // ③ 记录注入结果 + "压缩已请求"（host 侧调不到 preset realm 压缩，如实标注）。
      try {
        await withStateFn(workspace, (state) => {
          const chain = state.chains?.[chainId]
          if (!chain || !chain.cleanup) return false
          chain.cleanup.promptSent = promptSent
          chain.cleanup.promptAt = now()
          chain.cleanup.compressed = promptSent ? 'requested' : 'requested-unconfirmed'
          if (!promptSent) chain.cleanup.promptError = promptError
          chain.updatedAt = now()
          return true
        })
      } catch (error) {
        traceFn(`manager cleanup mark-prompt failed ${chainId}: ${String(error)}`)
      }
      // 早期版本：链结束清理时被自动关闭的排链父单（顶层工单）⇒ 秘书完成报告。
      for (const closedTicketId of Array.isArray(booked.closedTickets) ? booked.closedTickets : []) {
        await reportCompletion(workspace, closedTicketId, 'chain-cleanup')
      }
      // 早期版本：链终态=任务完成里程碑 ⇒ ①报告/交接(I5 已发) → ②自动退役子代理 → ③压缩(现有 T1/superagent_compress 路径已在 I5 指令中) → ④triage/落档(已做)。
      await milestoneAgentCleanup(workspace, 'chain-terminal', { chainId, closedTicketIds: Array.isArray(booked.closedTickets) ? booked.closedTickets : [] })
      // 早期版本 / 0.6.30：链终态 ⇒ 第⑤步「参考文档整理」（docs tidy；与 followups 里程碑同点；fail-soft）。
      try { await docsTidyMilestone(workspace, 'chain-terminal') } catch { /* fail-soft */ }
      // 早期版本 / 0.6.35 Ring3 C1：链终态里程碑 ⇒ env+habits 一行整理提示（幂等去重；Lead 执行整理）。
      try { await promptLayersMilestone(workspace, 'chain-terminal', chainId) } catch { /* fail-soft */ }
      // （reuse 不归档；fail-soft：归档失败只 trace，不阻断链终态；registry 行保留审计）。
      // 早期版本 C11：per-ticket ⇒ 链终态归档**各环总管** + `chain.cleanup.managerRotation.rings` 列表
      // （链被 stop/提前终态时后续环总管不再泄漏；报告/看板/存档读 rings）。
      let managerRotationResult
      try {
        const rotation = managerRotation.normalizeManagerRotation(await readManagerRotationFn(workspace))
        // G2b-2（ring-plan §R4.2-5 / G1 §8.3-1 P1-1）：链上有**环总管注册行**（`chain.managers[]` 非空）⇒ 必须走既有
        // 环归档路径（`archiveRingManagersForTerminalChain`），⛔ 不再只看终态时刻的 settings——否则 per-chain
        // 动态轮换注册过的环总管会随 settings 漂移而泄漏（只归档链级 managerSessionId / 空 id）。
        // 该函数内部仍按 rotation 判资格（非 per-ticket ⇒ skipped:'not-per-ticket'，零写）；`reuse` 从不注册环行
        // ⇒ hasRingManagers=false ⇒ 旧分支，零行为变化。
        const hasRingManagers = managerRotation.normalizeChainManagers(chainSnapshot).length > 0
        if (managerRotation.isPerTicketRotation(rotation) || hasRingManagers) {
          managerRotationResult = await archiveRingManagersForTerminalChain(workspace, chainSnapshot)
        } else if (rotation === 'per-chain') {
          managerRotationResult = await archiveChainManagerForRotation(
            workspace,
            chainId,
            managerSessionId,
            typeof chainSnapshot?.managerName === 'string' ? chainSnapshot.managerName : '',
          )
        }
      } catch (error) {
        traceFn(`manager rotation chain-terminal failed ${chainId} (fail-soft): ${String(error)}`)
      }
      // 早期版本 R3：**链终态里程碑** ⇒ 面板统一整理固定管道 + 产物两阶段清理
      // （同里程碑幂等一次；fail-soft：整理失败只 trace，不阻断链终态/交接/报告）。
      // ⛔ 只在此既有里程碑点调用（无 timer、无会话激活/子代理通知触发）。
      try {
        const organized = await milestoneOrganize({ workspace, trigger: 'chain-terminal', cause: 'chain-terminal', ref: chainId })
        if (isObject(organized) && organized.skipped === 'milestone-dedup') traceFn(`milestone organize ${chainId}: skipped=dedup`)
      } catch (error) {
        traceFn(`milestone organize ${chainId} failed (fail-soft): ${String(error)}`)
      }
      // 早期版本 D2-R2（P3 ⑤）：链终态 ⇒ 按映射表清理该任务全部相关上下文（默认 dryRun；manifest 审计；fail-soft）。
      await runContextCleanupMilestone({ workspace, chainId, trigger: 'chain-terminal' })
      traceFn(`manager cleanup ${chainId}: mode=T1-compress promptSent=${promptSent} closed=${booked.closedTickets?.length ?? 0}${managerRotationResult ? ` rotation=${managerRotationResult.mode ?? 'per-chain'} archived=${managerRotationResult.archived === true ? true : (managerRotationResult.archivedNow?.length ?? 0)}` : ''}`)
      return {
        ok: true,
        chainId,
        cleanup: booked.cleanup,
        promptSent,
        closedTickets: booked.closedTickets ?? [],
        ...(managerRotationResult === undefined ? {} : { managerRotation: managerRotationResult }),
      }
    } catch (error) {
      traceFn(`manager cleanup failed: ${String(error)}`)
      return { ok: false, code: 'internal', message: String(error) }
    }
  }

  return {
    handleReport,
    decideReview,
    advance,
    cleanupManagerChain,
    finalizeApprovedTicket,
    enrichEvidence,
    reviewEnabled,
    driver,
    // 早期环6 A2：统一失败上报出口（apply/派发等外层失败分支复用同一出口）。
    reportFailure: reportFailureOf,
    // 早期版本：供工具 hook / startWorker 失败路径调用（幂等；顶层工单才发）。
    reportCompletion,
    // 早期版本：里程碑自动退役（链/顶层工单终态；fail-soft）。
    milestoneAgentCleanup,
    // 早期版本：per-ticket 链终态「归档各环总管 + rings 列表」内部实现
    // （生产由 cleanupManagerChain 调用；这里导出供单测直接断言 skipped/archivedNow 分支）。
    archiveRingManagersForTerminalChain,
    // 早期环3：暂停/恢复补推用 —— 冻结报告回放后若需重投审阅请求，
    // 由 createPauseResumeHooks.resumeScope 调用（queued→running + 幂等注入；失败 ⇒ 保持 queued 等待）。
    restoreReviewHandoff,
    deferReviewHandoff,
    // 早期版本 / 0.6.35 Ring4：压缩执行上移 lead（测试可直接注入 spy；生产 apply 注入真实工厂）。
    compressionDelegation: delegateCompression,
    // H2（交接镜像，T-20261202-412）：采集器本身（测试可直接断言接线；未注入 ⇒ undefined）。
    handoverMirror,
    // T-20261206-684：门开一行（跨 scope 依赖）——导出供单测直接断言扫描/投递/skip 分支。
    scopeReadyNoticePass,
  }
}
