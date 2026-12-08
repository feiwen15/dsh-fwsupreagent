// apply-wire-4.js — O2-R4：apply 下半段「progress/per-ticket/escalation/watchdog/dispatch/settled」整段外移（纯移动+app 容器；R4 环）
//
// 来源：R3 末态 plugin/index.js apply 体 REST 区 L675–L3435（R4 共 2 段；本段 2761 行）；
// 机械变换（仅以下规则，函数体逻辑不改；与 R3 同口径，lead 已确认延续）：
//   ① 顶层 const/let 声明 → app.<同名> 属性赋值；无 init let → 删声明、首个赋值即 app.<同名> =；
//   ② 被移出变量/函数引用 → app.<同名>（简写属性 → key: app.x）；ctx 为 app 解构出的同名单例引用；
//   ③ 函数声明原样保留（保持 apply 内 hoisting 语义），wire 顶部 Object.assign 发布到 app；
//   ④ 模块级名字（PLUGIN_VERSION / planChainContinuation / convertParentAssignmentToDone）→ app.<同名>；
//   ⑤ 必要 import 自原模块（与 index 同源；不改导出面）；R3 插入的 tail publish 行删除（声明已直接 app.x 赋值）。
//   ⑥ wire 包装头尾（本头 + 解构 + 发布 + 函数尾）。⛔ wire 内不 new 单例、无模块级可变状态。

import { detectArchivedManagerRefs } from './agents-cleanup.js'
import { reportContextReadGateOf } from './audit-pure.js'
import { loadSettings as loadWorkspaceSettings, readPlatformSubagentMaxDepth, saveSettings as saveWorkspaceSettings } from './board.js'
import { createRingDispatchParentResolver, resolveUserParentAgent } from './chain-advance.js'
import * as chains from './chain.js'
import { countRunningWorkersByParent, evaluateDispatchGate, parentSessionIdOfTicket } from './concurrency.js'
import { repairMissingScopeContexts, retryPendingAckRefreshes } from './context-autogen.js'
import * as contextInjectModule from './context-inject.js'
import { createDispatchDeferHandler, createSettledProcessor, settledTextOf } from './dispatch-defer.js'
import { buildDispatchResolveRecord, clearQueuedMarkerOf, DISPATCH_PARENT_RECOVERED_EVENT } from './dispatch-reliability.js'
import { clearDispatchRetryOf, createDispatchFailureHandler, resolveDispatchParentFallback } from './dispatch-retry.js'
import { createEscalationEngine, summarizeEscalations } from './escalation.js'
import { isPluginInjectedSessionEvent, leadActivityMsOf } from './idle-activation.js'
import { isNonEmptyString, isObject, projectRootOf } from './index-helpers.js'
import { injectKindOfPoint } from './injection-source.js'
import * as managerRotation from './manager-rotation.js'
// 2026-12-07（authz 记录批 R4 / lead D4）：卡面「授权等级 + 仍要问」解析（单源 scopes.js；只读/可见，⛔ 硬拦）。
import * as scopes from './scopes.js'
import { JOB_TEARDOWN_EVENT, MANAGER_SILENT_MS, managerStallFactOf, managerStallVerdict, TERMINAL_JOB_STATUSES } from './manager-stall.js'
import * as managers from './managers.js'
import { createPauseReportReplayer } from './notice-audits.js'
import { createLiveFirstLineSender } from './notice-senders.js'
import { notificationTraceAuditOf } from './notification-address.js'
import { defaultScheduleRetry } from './notify-retry.js'
import { readScopeSourcesOf } from './panel-organize.js'
import { liveRootCount, liveRootSessionsOf } from './parent-attribution.js'
import * as pauseAudit from './pause-audit.js'
import * as pauseCore from './pause-core.js'
import { createPerTicketStarter, persistWorkerStartSkipped } from './per-ticket-starter.js'
import { createPerTicketRotation, evaluateRingAdvance, PER_TICKET_QUEUE_REASONS, RING_NOT_ADVANCED_REASON, ringManagerDispatchGateOf } from './per-ticket.js'
import { createProgressEmitter, createProgressReporter, createProgressTargetResolver, createReviewProgressEmitter, PROGRESS_EVENTS } from './progress-report.js'
import { projcacheMtimeOf } from './session-badges.js'
import * as statusNorm from './status-normalize.js'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { appendEvent, isSchemaVersionGateError, readState, withState } from './storage.js'
import { detectSpawnedSubagents, pluginManagedSessionIdsOf, spawnDetectionSessionsPlan } from './subagent-detection.js'
import * as teams from './teams.js'
import { ledgerHasWorkerSession, sessionMatchesTicketId, ticketIdCandidatesOfSession } from './ticket-identity.js'
import { createTicketNoteInjector } from './ticket-note-inject.js'
import * as tickets from './tickets.js'
import { trace, traceAt } from './trace.js'
import { buildManagerRetryText, buildSecretaryEscalationText, buildTurnErrorWatchdogAlert, createTurnErrorTracker, MANAGER_TURN_ERROR_EVENT, turnErrorOfAgentError, turnErrorOfSessionEvent } from './turn-errors.js'
import { resolveSecretaryWakeGate } from './wake-lead.js'
import { createWatchdogControl } from './watchdog-control.js'
import { createWatchdogRunner } from './watchdog-runner.js'
import { createWorkerSettleNoReportGuard, createWorkerStopGate, WORKER_NO_REPORT_ALERT_KIND, WORKER_NO_REPORT_REASON } from './worker-lifecycle.js'
import { parseWorkerTextReport } from './worker-text-report.js'
import * as workers from './workers.js'
import { resolveCandidateWorkspaceReadonly } from './workspace-resolvers.js'
import { SUPERAGENT_DIR, TMP_DIR, workspaceKeyOf } from './workspace-root.js'
import { releaseTicketLocks } from './write-lock.js'

/**
 * 「本票不再由该执行者继续写文件」的报告态（S07 / R3c G2 终态 release 的触发集）。
 * `progress` 不在内：进度报告后执行者还要继续改文件，放锁会把同一票的文件让给别人。
 * ⚠ `waiting` 也不在内：用户答复后本会话续跑，仍可能改同一批文件。
 */
const TERMINAL_REPORT_STATES = new Set(['done', 'failed', 'blocked'])

export function applyWire4(app) {
  const { ctx } = app
  Object.assign(app, { ringIndexOfTicket, resolveSecretaryOfFromState, resolveSecretaryOf, statusCardContextOf, resolveRingManagerFor, resolveReviewManagerFor, archiveSessionQuietly, liveRootCountOfWorkspace, handleRingAdvance, handleChainManagersSet, bestActivityMsOf, leadIdleActivityMsOf, currentChainManagerOf, gatherManagerStallFacts, gatherEscalationFacts, isManagerSessionId, handleManagerTurnError, continueChainAfterResume, isLiveSession, hasActiveWorkerOf, isWorkerLiveOf, scheduleDispatchDrain, freezePauseRequests, drainDispatchQueue, resetDispatchRetryForTicket, startWorker, probeWorkerSessionActivity, verifyWorkerStartForDispatch, verifyWorkerStartForWake, startWorkerInner, candidateWorkspacesForWorker, recordWorkerAliasAudit, resolveWorkerIdentityForTool, onReport, hideWorkerSession, onAsk })
  // ==== WIRE BODY BEGIN（源 L675–L3435；仅机械变换）====
  // =========================================================================
  // 早期版本 / 0.6.31 Ring2 ⑱升级 / ⑲ / ⑭ / ⑬ — 进度注入 / per-ticket 轮换 / 分层上报 / 多区 watchdog
  // =========================================================================
  /** 毫秒时间解析（单源 = host/time.js#toMs，经 status-normalize re-export；早期版本 R7-B2 / M-03）。 */
  app.toMsOf = statusNorm.toMs

  /** ⑱升级：进度汇报器（复用 chainDriver.injectOnce 的持久幂等；失败走 coldNotice 兜底）。 */
  app.progressReporter = createProgressReporter({
    injectOnce: app.chainDriver.injectOnce,
    coldNotice: app.coldNotice,
    trace,
    now: () => Date.now(),
  })
  /**
   * 早期版本 / 0.6.33 Ring2 ⑧：工单备注注入器。
   * `superagent_ticket_note` 写入后（hook `ticketNoteAdded`）若票 running 且有 workerSessionId ⇒
   * 向该 worker 注入一行【工单备注】（injectOnce 幂等+冷唤醒；失败 fail-soft，不改工具成功）。
   */
  app.ticketNoteInjector = createTicketNoteInjector({ injectOnce: app.chainDriver.injectOnce, trace })
  /**
   * 票在链内的环号（1-based）。**权威定义 = `manager-rotation.js#ringIndexOfTicketOf`**（S13 收敛）；
   * 本处只做 app 容器发布面的薄委托，⛔ 不得内联第二份实现、⛔ 不得复制函数体。
   * ⚠ 必须保持 `function` 声明：本文件顶部 `Object.assign(app, { ringIndexOfTicket, … })` 在其之前执行，
   * 能工作只因 `function` 声明提升（hoisted）；改成 `const`/赋值会 TDZ。
   */
  function ringIndexOfTicket(chain, ticketId) {
    return managerRotation.ringIndexOfTicketOf(chain, ticketId)
  }
  /**
   * 从 state 快照解析链级「秘书（lead）」会话（单一实现；resolver 内部=统一通知目标解析）。
   *
   * 早期版本 R8：升级/状态卡等**链归属**通知不再按
   * 「排链工单 origin → 链 origin」裸取（链 origin 常是链创建总管会话 ⇒ 旧实现会投总管/退到最近 lead）；
   * 改走统一通知目标解析：`chain.ownerSessionId` → 该链环票 `ticket.originSessionId`（过账本过滤）→
   * 排链工单 origin → 链 origin(≠manager) → **scope.leadSessionId 兜底**；无归属 ⇒ 结构化 fail-closed。
   * （R1/T-20261205-676：⛔ 已删除工作区级 lead 单例/resolver 回退。）
   *
   * 早期版本 R1-A0：stall/escalation 巡检与 per-ticket `chainCreated` 兜底**已有
   * state 快照**的路径复用本函数 ⇒ 不再重复 readState；同时收口半退役符号（旧函数定义已删，裸调用会被
   * 外层 catch 吞成静默失败）——三处调用点统一改到本函数（见 `早期证据目录`）。
   */
  async function resolveSecretaryOfFromState(workspace, state, chainId) {
    try {
      if (!isObject(state)) return ''
      const resolved = await app.resolveLeadNotificationTargetOf(workspace, state, {
        ...(typeof chainId === 'string' && chainId !== '' ? { chainId } : {}),
      })
      if (resolved?.ok === true && typeof resolved.sessionId === 'string') return resolved.sessionId
      return ''
    } catch {
      return ''
    }
  }
  async function resolveSecretaryOf(workspace, chainId) {
    try {
      const state = await readState(workspace)
      return await app.resolveSecretaryOfFromState(workspace, state, chainId)
    } catch {
      return ''
    }
  }
  /**
   * 早期版本 R1 [E9B]：PROG 目标解析 + 执行体（工厂在 `host/progress-report.js`；生产接线只在这里）：
   *  - `resolveProgressTarget`：显式 `secretarySessionId` 最高；否则注入寻址单一来源
   *    （票 origin（过账本过滤）→ chain.ownerSessionId → 排链工单 origin → 仅唯一 root；⛔ 链 origin 不参赛）；
   *  - `emitProgress`：成功 ⇒ `progressReporter.report`（既有幂等/冷唤醒语义不变）；失败 ⇒ **零投递** +
   * 既有 `chain/injection` 事件 + 票/链注入记录（ok:false/delivered:false/code）可见失败。
   *  ⛔ 不串到无关 root、⛔ 不记 delivered 假成功、⛔ 不产生 pending 重试。
   */
  app.resolveProgressTarget = createProgressTargetResolver({ resolveInjectionAddress: app.resolveInjectionAddress })
  app.emitProgress = createProgressEmitter({
    report: app.progressReporter.report,
    keyOf: app.progressReporter.keyOf,
    resolveTarget: app.resolveProgressTarget,
    withState,
    appendEvent,
    trace,
    now: () => new Date().toISOString(),
  })


  /**
   * 早期版本：审阅结果的代码级进度注入（**失败审阅静默**）。
   * 只认 `flow.decideReview` 返回 `ok===true` 才发 REVIEW_APPROVED/REJECTED（+ install-gate）；
   * 失败（review/not-allowed 等）⇒ 一条进度都不发，由工具结果把失败回给总管。
   * 决策逻辑在 host/progress-report.js（工厂，便于单测 mock emitProgress）。
   */
  app.emitReviewProgress = createReviewProgressEmitter({ emitProgress: app.emitProgress, trace })

  /**
   *per-ticket 注册状态卡上下文 —— 计划环数 + 上一环票号/摘要。
   * lazy 建票下 `chain.ticketIds.length` 只到当前环 ⇒ total 用 `managerRotation.plannedRingTotalOf`（tasks 优先）；
   * prev 用 `ticketIds[cursor-1]` + `state.tickets[prev].result.summary`（与 live 账本同口径，不造数）。
   */
  function statusCardContextOf(chain, tickets) {
    try {
      const ticketIds = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
      const cursor = Number.isInteger(chain?.cursor) ? chain.cursor : 0
      const prevTicketId = cursor > 0 && typeof ticketIds[cursor - 1] === 'string' ? ticketIds[cursor - 1] : ''
      const prevTicket = prevTicketId !== '' && isObject(tickets) ? tickets[prevTicketId] : undefined
      return {
        total: managerRotation.plannedRingTotalOf(chain),
        prevTicketId,
        prevSummary: typeof prevTicket?.result?.summary === 'string' ? prevTicket.result.summary : '',
      }
    } catch {
      return {}
    }
  }

  /** ⑲：取当前环总管（per-ticket / per-chain 动态轮换；未注册/已归档 ⇒ 结构化 missing）。 */
  async function resolveRingManagerFor(workspace, ticket, chain) {
    try {
      const rotation = await app.readManagerRotationMode(workspace)
      if (managerRotation.isPerTicketRotation(rotation) !== true) {
        const ring = app.ringIndexOfTicket(chain, ticket?.id)
        // G2b-2（ring-plan §R4.2-4 / G1 §13.1 P0-3）：**先认 `chain.managers[ring]`**（未归档）——
        // per-chain 动态轮换注册的新环总管必须成为下一环的审阅/注入目标，否则换人无效（仍投旧链总管）。
        // 非 per-chain 历史路径不写环行 ⇒ 该分支不可达，零行为变化；环行已归档 ⇒ 不认（回落链/票 managerSessionId）。
        const ringRow = managerRotation.registeredRingManagerOf(chain, ring)
        if (ringRow !== undefined && statusNorm.textOf(ringRow.sessionId).trim() !== '') {
          return { ok: true, managerSessionId: statusNorm.textOf(ringRow.sessionId).trim(), ring, name: ringRow.name, ringManager: true }
        }
        return {
          ok: false,
          reason: 'not-per-ticket',
          managerSessionId: (typeof chain?.managerSessionId === 'string' ? chain.managerSessionId : '') || (typeof ticket?.managerSessionId === 'string' ? ticket.managerSessionId : ''),
        }
      }
      const ring = app.ringIndexOfTicket(chain, ticket?.id)
      const row = managerRotation.ringManagerOf(chain, ring)
      if (row !== undefined && typeof row.sessionId === 'string' && row.sessionId !== '' && row.archivedAt === undefined) {
        return { ok: true, managerSessionId: row.sessionId, ring, name: row.name, perTicket: true }
      }
      return { ok: false, reason: 'ring-manager-missing', ring, perTicket: true }
    } catch {
      return { ok: false, reason: 'internal' }
    }
  }
  /** I1/I3/review 门用：解析「该票当前环总管」（非 per-ticket ⇒ 链/票 managerSessionId）。 */
  async function resolveReviewManagerFor({ workspace, ticket, chain }) {
    try {
      const ring = app.ringIndexOfTicket(chain, ticket?.id)
      const resolved = await app.resolveRingManagerFor(workspace, ticket, chain)
      return {
        ...resolved,
        ring,
        total: managerRotation.plannedRingTotalOf(chain),
      }
    } catch {
      return { ok: false, reason: 'internal' }
    }
  }

  /**
   * 归档一个会话（⑲ per-ticket 环末；fail-soft，返回布尔）。
   * L2：自动收尾归档 = 软归档（非活动优先）——仅**真实归档成功**返回 true；
   * 有活动（deferred）/其它失败 ⇒ trace 结构化 code 并 false（不隐藏、不 kill）。
   */
  async function archiveSessionQuietly(sessionId, reason) {
    const label = typeof reason === 'string' && reason !== '' ? reason : 'per-ticket-ring-end'
    try {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      const result = await app.softArchiver.archive(sessionId, { reason: label })
      if (result?.archived === true) {
        trace(`archived ${label}: ${sessionId}`)
        return true
      }
      const kinds = Array.isArray(result?.activityKinds) ? result.activityKinds.join(',') : ''
      trace(`archive ${label} not archived ${sessionId}: code=${result?.code ?? 'archive-failed'}${kinds === '' ? '' : ` kinds=${kinds}`}`)
      return false
    } catch (error) {
      trace(`archive ${label} failed ${sessionId}: ${String(error)}`)
      return false
    }
  }

  /** ⑲ per-ticket 轮换引擎（host/per-ticket.js；归档/注入/持久化全部注入 IO，便于单测）。 */
  app.perTicket = createPerTicketRotation({
    readState,
    withState,
    appendEvent,
    archiveSession: (sessionId) => app.archiveSessionQuietly(sessionId, 'per-ticket-ring-end'),
    // 早期版本 A①：per-ticket 的状态卡/缺环通知都走**可重试注入器**（重试耗尽由下方 onNoticeDegraded 降级）。
    injectSession: app.injectWithRetry,
    // 早期版本 R4：缺环/lead 定向通知走 **live-first**（先 teams.injectToAgent，
    // 失败再冷回退；同 injector 契约，无新增事件 kind）。状态卡注入仍用 cold-only `injectSession`（不变）。
    injectLeadSession: app.injectLeadWithRetry,
    // C 环（ci-ring-handoff-inject）：环 2..N 交接 ctx 正文定向注入原语（键含 ring 原子去重；
    // 与链级注入同源 `chainDriver.injectOnce`；缺省/旧接线 ⇒ per-ticket 不注入 ctx，旧卡逐字不变）。
    injectOnce: app.chainDriver.injectOnce,
    // C 环（放弃第二套投递，收敛单一投递）：投递统一走 `context-inject.js#deliverManagerCtxInjection`
    // （既有通知漏斗 + `injectOptions.primitive='driver'`⇒`chainDriver.injectOnce` 原子去重；⛔ 另写投递）。
    notifyLead: (input) => app.leadNotificationFunnel.notifyLead(input),
    onNoticeDegraded: (payload) => app.degradeColdNotice(payload),
    // 早期环14（N）：**chain_managers_set 注册（补装）路径**经单源入口——此前该路径忽略补装结果
    // （真机 failed code=no-live-agent 无事件/告警）；现在失败写 trace/事件/注入 lead 一行（同会话去重）。
    retryManagerFace: app.ensureManagerFace,
    trace,
    now: () => new Date().toISOString(),
  })

  /**
   * 早期版本 B11/E9：本工作区 **live 顶层 root 会话数**（归属门单 root 判据的 live 口径；
   * 冷 root 不计——派发父会话必须 live；读不到 agents 服务/形态不符 ⇒ `undefined`，不造判定）。
   * 口径复用导出的纯函数 `liveRootSessionsOf`（`isTopLevelAgent`+cwd==工作区+排除 archived/账本前缀）。
   */
  function liveRootCountOfWorkspace(workspace) {
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      if (agents === null || agents === undefined || typeof agents.list !== 'function') return undefined
      const listed = agents.list()
      if (Array.isArray(listed) !== true) return undefined
      return liveRootSessionsOf({
        agents: listed,
        workspace: typeof workspace === 'string' ? workspace : '',
        excludedSessionIds: app.archivedSessionIdsOf(),
      }).length
    } catch {
      return undefined
    }
  }

  /**
   * 早期版本 / 0.6.39 Ring1 A1：per-ticket 首环派单
   * fallback 执行器（早期版本 B11/E9 顺序：caller-session → ticket-origin → chain owner → 排链工单 origin →
   * 校验型 lead resolver（+归属门）；有界重试；全失败落 `chain/worker-start-skipped` 事件 +
   * 票/链 wakeBlocked）。模块级工厂，IO 全部注入。
   */
  app.startPerTicketWorker = createPerTicketStarter({
    readState,
    resolveAgent: (sessionId) => app.resolveMainAgent(sessionId),
    // R1（T-20261205-676）：⛔ 删除工作区级 lead 兜底；per-ticket 只走显式锚点（caller/ticket/chain owner/assignment）。
    liveRootCount: (ws) => app.liveRootCountOfWorkspace(ws),
    startWorker: (ws, ticket, originSessionId, parentAgent) => app.startWorker(ws, ticket, originSessionId, parentAgent),
    appendEvent,
    withState,
    // [整改①｜审阅阻断] 生产注入**真实退避等待**（复用 host/notify-retry.js#defaultScheduleRetry：
    // setTimeout+unref，不阻进程退出）。此前未传 schedule ⇒ 工厂默认 no-op ⇒ 3 次尝试背靠背 0 等待（假绿灯）。
    schedule: defaultScheduleRetry,
    trace,
    now: () => new Date().toISOString(),
  })

  /**
   * G2b-2：per-chain 动态轮换**通知**（U1 裁定：通知失败只留痕，⛔ 不 failed / 不抛 / 不撤销 hold）。
   * 通道都是既有通道（⛔ 不新增事件 kind）：① `app.notice`（秘书/看板一行；票面 queuedReason 另兜底）；
   * ② `app.injectLeadWithRetry`（可重试注入器；重试耗尽 ⇒ `app.degradeColdNotice` 三落点降级）。
   * 幂等：同 `chainId+ring+reason` 在**本次进程**只注入一次（⛔ 不落 state 新字段；跨进程靠票面 queuedReason + 文案幂等键）。
   * @param {{workspace:string, chainId:string, chain?:object, ticketId?:string, ring?:number, text:string,
   *   ratio?:number, trigger?:string}} input
   * @returns {Promise<{ok:boolean, key:string, notified:boolean}>}
   */
  async function notifyRotateHold(input = {}) {
    const i = isObject(input) ? input : {}
    const key = managerRotation.managerRotateNoticeKeyOf(i.chain ?? i.chainId, i.ring)
    const text = statusNorm.textOf(i.text)
    trace(`manager rotate hold ${key}: ratio=${i.ratio ?? 'n/a'} trigger=${i.trigger ?? 'ring-advance'} (notify)`)
    if (app.rotateHoldNotifiedKeys.has(key)) {
      trace(`manager rotate hold ${key}: notice deduped (already notified this process)`)
      return { ok: true, key, notified: true, skipped: 'deduped' }
    }
    app.rotateHoldNotifiedKeys.add(key)
    let notified = false
    let injected
    try {
      await app.notice(i.workspace, {
        text,
        ...(statusNorm.textOf(i.chainId) !== '' ? { chainId: statusNorm.textOf(i.chainId) } : {}),
        ...(statusNorm.textOf(i.ticketId) !== '' ? { ticketId: statusNorm.textOf(i.ticketId) } : {}),
      })
    } catch (error) {
      trace(`manager rotate hold ${key}: notice channel failed (fail-soft): ${String(error)}`)
    }
    try {
      let secretaryResolution
      try { secretaryResolution = await app.resolveLeadNotificationTargetOf(i.workspace, undefined, { chainId: statusNorm.textOf(i.chainId) }) } catch { secretaryResolution = undefined }
      const secretarySessionId = secretaryResolution?.ok === true ? statusNorm.textOf(secretaryResolution.sessionId) : ''
      if (secretarySessionId !== '') {
        injected = await app.injectLeadWithRetry({ sessionId: secretarySessionId, text, hintSessionId: secretarySessionId })
        notified = injected?.ok === true
        if (notified !== true && injected?.degraded === true) {
          await app.degradeColdNotice({
            workspace: i.workspace,
            chainId: statusNorm.textOf(i.chainId),
            ring: Number.isInteger(i.ring) ? i.ring : undefined,
            ticketId: statusNorm.textOf(i.ticketId),
            sessionId: secretarySessionId,
            text,
            code: injected.code,
            attempts: injected.attempts,
            reason: 'manager-context-rotate',
          })
        }
      } else {
        trace(`manager rotate hold ${key}: secretary target unresolvable（看板 queuedReason 兜底可见）`)
      }
    } catch (error) {
      trace(`manager rotate hold ${key}: notify failed (fail-soft, ⛔ 不阻断 hold): ${String(error)}`)
    }
    if (notified !== true) trace(`manager rotate hold ${key}: notify undelivered（keep queued; ⛔ 不 failed 不抛错）`)
    return { ok: true, key, notified }
  }
  app.notifyRotateHold = notifyRotateHold

  /** G2b-2：阈值两键现读（settings 缺省/读失败 ⇒ `{}` ⇒ 消费端默认对 0.5/0.6）。 */
  app.readManagerContextThresholds = async (workspace) => {
    try {
      const loaded = await loadWorkspaceSettings(workspace)
      if (loaded?.ok === true && isObject(loaded.settings)) {
        const pick = (key) => (typeof loaded.settings[key] === 'number' && Number.isFinite(loaded.settings[key]) ? loaded.settings[key] : undefined)
        const checkpointRatio = pick('managerContextCheckpointRatio')
        const rotateRatio = pick('managerContextRotateRatio')
        return {
          ...(checkpointRatio === undefined ? {} : { checkpointRatio }),
          ...(rotateRatio === undefined ? {} : { rotateRatio }),
        }
      }
    } catch { /* fail-soft：默认对 */ }
    return {}
  }

  /** G2b-2：**per-chain 待注册闸**（环边界判定与派发闸共用；P0-1 单一口径）。 */
  async function perChainRotateHoldOf(workspace, chain, ticket, nextTicketId) {
    try {
      if (!isObject(chain)) return { ok: true, applies: false, ring: 0 }
      const rotation = await app.readManagerRotationMode(workspace)
      if (managerRotation.isPerChainRotation(rotation) !== true) return { ok: true, applies: false, ring: 0 }
      const reviewerSessionId = statusNorm.textOf(ticket?.review?.reviewerSessionId)
      let usage
      if (reviewerSessionId !== '') {
        try { usage = app.readManagerContextUsageOfSession(reviewerSessionId) } catch { usage = undefined }
      }
      return managerRotation.perChainRotateHoldGateOf({
        chain,
        rotation,
        ticketId: statusNorm.textOf(nextTicketId),
        usage,
        thresholds: await app.readManagerContextThresholds(workspace),
      })
    } catch (error) {
      trace(`per-chain rotate hold gate failed ${String(nextTicketId)} (fail-soft ⇒ 放行): ${String(error)}`)
      return { ok: true, applies: false, ring: 0 }
    }
  }
  app.perChainRotateHoldOf = perChainRotateHoldOf

  /** G2b-2：本次进程已发出的动态轮换通知幂等键（`chainId|r<ring>|reason`；⛔ 不落 state）。 */
  app.rotateHoldNotifiedKeys = new Set()

  /**
   * ⑲ per-ticket：环推进钩子（flow.advance 调用）。
   * - 归档**刚结束那一环**的总管 + `manager/rotated`（ring/from→to）；
   * - 下一环总管已注册 ⇒ 注入**状态卡**（交接不丢状态）+ 补装总管面 + 允许 flow 起下一环执行者；
   * - 下一环缺注册 ⇒ 下一环票保持 **queued** + 通知秘书（返回 `{startNext:false}`，不得 failed）。
   * 非 per-ticket 模式 ⇒ undefined（flow 按原逻辑起下一环）。
   */
  /**
   * ⑲ per-ticket：环推进钩子（flow.advance 调用）——委托 host/per-ticket.js 工厂（可单测的 IO 注入实现）：
   * 归档刚结束那一环的总管 + `manager/rotated`（ring/from→to）；下一环已注册 ⇒ 注入状态卡 + 补装总管面 +
   * 允许 flow 起下一环；下一环缺注册 ⇒ 下一环票保持 queued + 通知秘书（返回 `{startNext:false}`，不得 failed）。
   * 非 per-ticket 模式 ⇒ undefined（flow 按原逻辑起下一环）。
   */
  async function handleRingAdvance(input = {}) {
    try {
      const { workspace, ticket, chain, nextTicket, chainEnded } = isObject(input) ? input : {}
      const action = isObject(input) && typeof input.action === 'string' ? input.action : ''
      if (typeof workspace !== 'string' || workspace === '' || !isObject(chain)) return undefined
      const chainId = typeof chain.id === 'string' ? chain.id : ''
      if (chainId === '') return undefined
      const rotation = await app.readManagerRotationMode(workspace)
      const ring = app.ringIndexOfTicket(chain, ticket?.id)
      // 进度/状态卡的环总数用**计划环数**（lazy 建票下 ticketIds 只到当前环）。
      const total = managerRotation.plannedRingTotalOf(chain)
      // 早期版本 / 0.6.34 Ring1 A④：**只有成功推进才归档环总管**。
      // 旧实现无条件进 onRingAdvance ⇒ 票 failed / 链 paused（advance 仍被调用）时把当环总管归档，
      // 票要重试/审阅却已无人接（恢复无门）。这里先判资格：链 paused / action∉{next,done} /
      // ticket.status≠done ⇒ 提前返回 `{startNext:false, reason:'ring-not-advanced'}`（不 archive、
      // 不发 manager/rotated、不派下一环）。链终态（chainEnded：done/stopped）是 C11 终止清理口径，豁免。
      const eligibility = evaluateRingAdvance({ chain, ticket, action, chainEnded: chainEnded === true, mode: 'strict' })
      // ⑱升级：环推进 / 链终态 ⇒ 代码级【进度】行（幂等；所有轮换模式都注入）。
      // A④：只有真推进（或链终态）才发 RING_ADVANCE，避免失败/暂停路径刷假进度（C9 口径不弱化）。
      if (chainEnded === true || eligibility.advance === true) {
        await app.emitProgress({
          workspace,
          chainId,
          ticketId: typeof ticket?.id === 'string' ? ticket.id : undefined,
          event: chainEnded === true ? PROGRESS_EVENTS.CHAIN_ENDED : PROGRESS_EVENTS.RING_ADVANCE,
          ring,
          total,
          cursor: ring - 1,
          nextStep: chainEnded === true ? '链终态：交接/清理/归档' : `下一环 ${typeof nextTicket?.id === 'string' ? nextTicket.id : '（待定）'}`,
          pointer: `${workspace}/${SUPERAGENT_DIR}/state.json chains/${chainId}`,
        })
      }
      if (eligibility.advance !== true) {
        trace(`ring advance skipped ${chainId} ring=${ring}: ${eligibility.reason}（不归档当环总管、不发 manager/rotated）`)
        return { startNext: false, reason: RING_NOT_ADVANCED_REASON, detail: eligibility.reason, ring, total }
      }
      if (managerRotation.isPerTicketRotation(rotation) !== true) {
        // G2b-2（概念收敛批 R4 / ring-plan §R4.2-2）：**per-chain 动态轮换分支**——
        // rotate 判定成立（上一环审阅人 ratio ≥ `managerContextRotateRatio`，默认 0.6）且下一环无「未归档注册行」
        // ⇒ 下一环票保持 queued（`queuedReason=manager-spawn-required`，⛔ 不 failed）+ 通知秘书一行 +
        // `startNext:false`（flow 不派下一环）；⛔ 不打断在飞环、⛔ 不自建总管、⛔ 不归档旧总管（换人≠退役）。
        // 判定口径与派发闸 `perChainRotateHoldGateOf` 同源（P0-1）；reuse / 不可得 / 低于阈值 ⇒ 旧行为逐字。
        if (managerRotation.isPerChainRotation(rotation) !== true || !isObject(nextTicket)) return undefined
        const gate = await perChainRotateHoldOf(workspace, chain, ticket, statusNorm.textOf(nextTicket.id))
        if (gate.applies !== true || gate.ok !== false) return undefined
        const queuedReason = gate.queuedReason ?? PER_TICKET_QUEUE_REASONS.managerUnregistered
        const at = new Date().toISOString()
        try {
          await withState(workspace, (state) => {
            const live = isObject(state?.tickets) ? state.tickets[statusNorm.textOf(nextTicket.id)] : undefined
            if (isObject(live) && statusNorm.fromTicketStatus(live.status) === 'queued') {
              live.queuedReason = queuedReason
              live.queuedAt = at
              live.updatedAt = at
            }
            return true
          })
        } catch { /* fail-soft：queued 标记失败不阻断 hold 判定 */ }
        try {
          await appendEvent(workspace, {
            kind: 'dispatch/deferred',
            reason: 'manager-rotate-hold',
            queuedReason,
            ticketId: statusNorm.textOf(nextTicket.id),
            chainId,
            ring: gate.ring,
            ratio: gate.ratio,
            at,
          })
        } catch { /* 审计 best-effort（既有 kind，⛔ 不新增事件 kind） */ }
        await notifyRotateHold({
          workspace,
          chainId,
          chain,
          ticketId: statusNorm.textOf(nextTicket.id),
          ring: gate.ring,
          text: managerRotation.buildManagerRotateNotice(chain, {
            ring: gate.ring,
            ticketId: statusNorm.textOf(nextTicket.id),
            ratio: gate.ratio,
            trigger: 'ring-advance',
          }),
          ratio: gate.ratio,
          trigger: 'ring-advance',
        })
        trace(`ring advance ${chainId}: per-chain rotate hold ring=${gate.ring} ratio=${gate.ratio} >= ${gate.rotateRatio}; next ${statusNorm.textOf(nextTicket.id)} queued (${queuedReason})`)
        return {
          startNext: false,
          reason: queuedReason,
          ring: gate.ring,
          managerContext: { ratio: gate.ratio, rotateRatio: gate.rotateRatio, trigger: 'ring-advance' },
        }
      }
      // 早期版本 R4-B1：per-ticket 缺环通知目标同一解析（notification-address；带 trace 四字段
      // 供既有 `chain/ring-manager-missing` 事件追加），替代旧裸 `resolveSecretaryOf` 字符串（无留痕）。
      let secretaryResolution
      try { secretaryResolution = await app.resolveLeadNotificationTargetOf(workspace, undefined, { chainId }) } catch { secretaryResolution = undefined }
      const secretarySessionId = secretaryResolution?.ok === true ? secretaryResolution.sessionId : ''
      return await app.perTicket.onRingAdvance({
        workspace,
        ticket,
        chain,
        nextTicket,
        action,
        chainEnded: chainEnded === true,
        secretarySessionId,
        ...(secretaryResolution?.ok === true ? { secretaryAudit: notificationTraceAuditOf(secretaryResolution) } : {}),
      })
    } catch (error) {
      trace(`ring advance hook failed: ${String(error)}`)
      return undefined
    }
  }

  /**
   * ⑲ `superagent_chain_managers_set` 的宿主实现（工具 hook `chainManagersSet`）。
   *
   * 双模式（行级 `scope`）：
   *  - 逐环（默认，per-ticket）：`{ring,...}` ⇒ 写 `chain.managers[ring]`（既有路径逐字不变）；
   *  - 全链（`scope:"chain"`，R1 / scope cm-set-chain-scope）：一次写 `chain.managerSessionId/managerName` 接管全链
   *    （含尚未 lazy 创建的环），⛔ 不写 `chain.managers[]`；已归档会话 → `chain-managers/session-archived`（零写入）。
   * 校验：链存在 / per-ticket 或 per-chain 模式（reuse 照旧拒绝）/ ring 范围 / 会话工作区归属（无法判定 ⇒ 允许 + trace）
   *      / 全链行已归档拒绝（单一来源 `app.archivedSessionIdsOf`，同 flow-core 判据）。
   * 写入：chain.managers 或 chain.managerSessionId + state.managers（registry 审计）+ `chain/managers-set` 事件；
   * 后置：逐个补装总管面；当前环票 queued ⇒ 起执行者 + 注入状态卡（链级行返回 currentManager 回落当前环）。
   */
  async function handleChainManagersSet(payload = {}) {
    const workspace = typeof payload.workspace === 'string' ? payload.workspace : ''
    const chainId = typeof payload.chainId === 'string' ? payload.chainId : ''
    const rows = Array.isArray(payload.managers) ? payload.managers.filter(isObject) : []
    if (workspace === '' || chainId === '') return { ok: false, code: 'chain-managers/bad-input', message: 'workspace/chainId required' }
    if (rows.length === 0) return { ok: false, code: 'chain-managers/bad-input', message: 'managers required' }
    try {
      const rotation = await app.readManagerRotationMode(workspace)
      // G2b-2（ring-plan §R4.2-3 / G1 §13.1「要改的 4 处」①）：模式闸由「仅 per-ticket」放宽为
      // 「per-ticket **或 per-chain**」——per-chain 动态轮换（总管上下文 ≥ 换人阈值）由秘书建新总管后经本工具
      // 注册到 `chain.managers[ring]`，注册后既有补派/补投/状态卡路径放行下一环（reuse 仍拒绝：reuse 无环语义）。
      if (managerRotation.isPerTicketRotation(rotation) !== true && managerRotation.isPerChainRotation(rotation) !== true) {
        return { ok: false, code: 'chain-managers/rotation-not-per-ticket', message: `settings.managerRotation=${rotation}（本工具用于 per-ticket / per-chain 动态轮换；reuse 请按原流程先建总管再建票）` }
      }
      // R1（scope cm-set-chain-scope）：全链行**已归档会话拒绝注册**——判据单一来源 `app.archivedSessionIdsOf()`
      // （同 flow-core 审阅授权段），命中 ⇒ 结构化拒绝且**零写入**（本预检在 registerManagers 之前）。
      // registry 不可得（undefined）⇒ 按既有空集语义继续（不误导拦截），并 trace 留痕。
      const chainScopeRows = rows.filter((row) => row.scope === 'chain')
      if (chainScopeRows.length > 0) {
        let archivedIds
        try {
          archivedIds = typeof app.archivedSessionIdsOf === 'function' ? app.archivedSessionIdsOf() : undefined
        } catch {
          archivedIds = undefined
        }
        if (!Array.isArray(archivedIds)) trace('chain-managers: 归档集合不可得 ⇒ 全链行归档预检按空集继续（不拦截）')
        const archivedSet = new Set(Array.isArray(archivedIds) ? archivedIds : [])
        for (const row of chainScopeRows) {
          const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : ''
          if (sessionId !== '' && archivedSet.has(sessionId)) {
            return { ok: false, code: 'chain-managers/session-archived', message: `会话 ${sessionId} 已归档，⛔ 不能注册为链总管（先新建/恢复会话再注册；零写入）` }
          }
        }
      }
      // 宿主侧校验：会话工作区归属（无法判定 ⇒ 允许 + trace，不误拦）。
      for (const row of rows) {
        const sessionId = typeof row.sessionId === 'string' ? row.sessionId.trim() : ''
        if (sessionId === '') continue
        const candidateWorkspace = app.candidateWorkspaceOf(sessionId)
        if (typeof candidateWorkspace === 'string' && candidateWorkspace !== '' && workspaceKeyOf(candidateWorkspace) !== workspaceKeyOf(workspace)) {
          return { ok: false, code: 'chain-managers/workspace-mismatch', message: `会话 ${sessionId} 属于 ${candidateWorkspace}，不是本工作区 ${workspace}` }
        }
      }
      const registered = await app.perTicket.registerManagers({
        workspace,
        chainId,
        managers: rows,
        originSessionId: payload.originSessionId,
      })
      if (registered?.ok !== true) return registered
      // 当前环：票 queued ⇒ 补派执行者；注入首次接手状态卡。
      let startedTicketId
      let noticeInfo
      // 状态卡「计划环数 + 上一环」上下文（lazy 建票下 ticketIds 只到当前环）。
      let statusCardContext = {}
      const currentTicketId = typeof registered.currentTicketId === 'string' ? registered.currentTicketId : ''
      const currentManager = isObject(registered.currentManager) ? registered.currentManager : undefined
      // 幂等全链注册（changed:false）⇒ 零写零事件：不再重复状态卡注入/补派（逐环路径无 changed 字段，行为逐字不变）。
      if (registered.changed !== false && currentTicketId !== '' && isObject(currentManager)) {
        // C 环：本环票快照（try 内读出，供后置 ctx 注入分支使用；未读到 ⇒ undefined）。
        let ticket
        // 2026-12-07（authz 记录批 R4 / lead D4）：交接状态卡「授权等级 + 仍要问」（快照内解析；失败 ''）。
        let cardAuthzLine = ''
        try {
          const snapshot = await readState(workspace)
          ticket = isObject(snapshot.tickets) ? snapshot.tickets[currentTicketId] : undefined
          const activeChain = isObject(snapshot.chains) ? snapshot.chains[chainId] : undefined
          statusCardContext = app.statusCardContextOf(activeChain ?? registered.chain, snapshot.tickets)
          cardAuthzLine = scopes.authzLineForChainOf(snapshot, activeChain ?? registered.chain)
          // 早期环2：审阅等待中（queued + review=pending）⇒ 总管已注册/接手，
          // 立即回 running 并补投审阅请求（⛔ 不重派执行者）。
          const reviewWaiting = statusNorm.isReviewPending(ticket) && statusNorm.fromTicketStatus(ticket.status) === 'queued'
          if (reviewWaiting) {
            const restored = await restoreReviewHandoff({
              workspace,
              ticketId: currentTicketId,
              chainId,
              managerSessionId: typeof currentManager.sessionId === 'string' ? currentManager.sessionId : '',
              report: { state: 'done', summary: typeof ticket.result?.summary === 'string' ? ticket.result.summary : '' },
            })
            if (restored?.ok === true) {
              // 审阅请求已补投；状态卡仍按下面常规路径注入（幂等，含链/账本指针）。
            } else {
              trace(`per-ticket review handoff restore skipped ${currentTicketId}: ${restored?.code ?? 'unknown'}`)
            }
          }
          const activeStatus = isObject(ticket) ? statusNorm.fromTicketStatus(ticket.status) : ''
          const chainStatus = isObject(activeChain) ? statusNorm.fromChainStatus(activeChain) : ''
          if (isObject(ticket) && isObject(activeChain) && chainStatus !== 'paused' && activeStatus === 'queued' && !reviewWaiting) {
            // 早期版本 Ring1 A1：派单 fallback 候选链（① ticket origin → ② 排链工单
            // origin → ③ 校验型 lead resolver）+ 有界重试；全失败 ⇒ 可见事件 + 票/链 wakeBlocked
            // （不再只有 `per-ticket start skipped … no live parent agent` trace）。
            const started = await app.startPerTicketWorker({
              workspace,
              chainId,
              ticketId: currentTicketId,
              ticket,
              chain: activeChain,
              state: snapshot,
              ring: registered.currentRing,
              // 早期版本 B11/E9：**显式透传调用方会话**（=本次 `chain_managers_set`
              // 的注册者/用户侧会话）。此前 payload.originSessionId 只传给 perTicket.registerManagers（审计），
              // 补派候选链因此丢失该强锚 ⇒ 落到工作区单值 `state.leadSession`（多 root 时串到无关 root）。
              originSessionId: typeof payload.originSessionId === 'string' ? payload.originSessionId : '',
            })
            if (started?.ok === true) startedTicketId = started.startedTicketId ?? ticket.id
          }
        } catch (error) {
          trace(`per-ticket start failed ${currentTicketId}: ${String(error)}`)
        }
        // 早期版本 / 0.6.34 Ring1 A①：注册后状态卡注入走**可重试注入器**；
        // 重试耗尽 ⇒ degradeColdNotice 降级（票 note 落状态卡原文 + 通知秘书一行 + trace/事件），不再
        // `catch {}` 静默丢（真机 r1 注册后 cold-unresolvable 两行即此路径）。
        // C 环（ci-ring-handoff-inject）：环 2..N 交接卡注入分支——**本环票 `tasks[i].contextRefs` 优先**（N2=A）；
        // 唯一命中 ⇒ 400K 正文经 `injectOnce` **单独**投环总管，卡只附一行摘要（bytes/truncated/digest/sha/指针）；
        // 多义/非 mapping/无 A 档 ⇒ 卡上可见 skip（reason+指针，⛔ 静默）；无任何寻址源 ⇒ 旧卡逐字不变。
        let ctxPrepared
        try {
          ctxPrepared = await contextInjectModule.prepareRingContextInjection({
            workspace,
            chain: registered.chain,
            ticket,
            ring: registered.currentRing,
            role: 'manager',
          })
        } catch (error) {
          trace(`ring ctx prepare failed ${chainId}: ${String(error)}`)
          ctxPrepared = { attempted: false }
        }
        const ctxInjectNote = ctxPrepared?.attempted === true && typeof ctxPrepared.note === 'string' ? ctxPrepared.note : ''
        const cardText = managerRotation.buildRingHandoffCard(registered.chain, {
          ring: registered.currentRing,
          total: statusCardContext.total,
          nextTicketId: currentTicketId,
          prevTicketId: statusCardContext.prevTicketId,
          prevSummary: statusCardContext.prevSummary,
          resultPointer: `${workspace}/${SUPERAGENT_DIR}/state.json`,
          followups: Array.isArray(registered.chain?.followups) ? registered.chain.followups : [],
          ...(ctxInjectNote === '' ? {} : { ctxInjectNote }),
          ...(cardAuthzLine === '' ? {} : { authzLine: cardAuthzLine }),
        })
        let injected
        try {
          injected = await app.injectWithRetry({ sessionId: currentManager.sessionId, text: cardText, hintSessionId: currentManager.sessionId })
        } catch (error) {
          trace(`per-ticket handoff inject failed ${chainId}: ${String(error)}`)
          injected = { ok: false, code: 'inject-threw' }
        }
        if (isObject(injected) && injected.ok !== true && injected.degraded === true) {
          const degraded = await app.degradeColdNotice({
            workspace,
            chainId,
            ring: registered.currentRing,
            ticketId: currentTicketId,
            sessionId: currentManager.sessionId,
            text: cardText,
            code: injected.code,
            attempts: injected.attempts,
            reason: 'per-ticket-registered',
          })
          noticeInfo = { ok: false, degraded: true, attempts: injected.attempts ?? null, code: injected.code ?? null, noteLanded: degraded.noteLanded === true }
        } else {
          noticeInfo = { ok: isObject(injected) && injected.ok === true, attempts: isObject(injected) && Number.isInteger(injected.attempts) ? injected.attempts : undefined }
        }
        // 早期版本 Ring2 C2：状态卡注入审计事件（卡原文**有界头** + **全文 sha256**；
        // 成功/降级都记 1 条，不刷屏）。修复「卡原文只在冷投降级 note 才可读」的审计缺口：
        // 事件里 textHead 可直读，textSha256 可用 buildRingHandoffCard 复算校验。
        try {
          await app.statusCardAudit.recordStatusCardInjected({
            workspace,
            chainId,
            ring: registered.currentRing,
            ticketId: currentTicketId,
            managerSessionId: currentManager.sessionId,
            text: cardText,
            ok: isObject(injected) && injected.ok === true,
            degraded: isObject(injected) && injected.degraded === true,
            attempts: isObject(injected) && Number.isInteger(injected.attempts) ? injected.attempts : undefined,
            code: isObject(injected) && typeof injected.code === 'string' ? injected.code : undefined,
            reason: 'per-ticket-registered',
          })
        } catch (error) {
          trace(`status-card audit failed ${chainId}: ${String(error)}`)
        }
        // C 环：ctx 正文经**单一投递** `deliverManagerCtxInjection`（既有通知漏斗 notifyLead +
        // `injectOptions.primitive='driver'`⇒injectOnce 原子去重，键含 ring）投环总管；
        // 失败/跳过只审计/通知（visible skip），⛔ 阻断派单/推进/换人；⛔ 第二套投递/审计/去重。
        if (ctxPrepared?.attempted === true) {
          try {
            await contextInjectModule.deliverManagerCtxInjection({
              workspace,
              chainId,
              ticketId: currentTicketId,
              ring: registered.currentRing,
              target: { ok: true, sessionId: currentManager.sessionId, source: 'ring-handoff', resolvedVia: 'chain-ring-manager' },
              delivery: 'ring-handoff',
              contextInject: ctxPrepared.contextInjection,
            }, {
              notifyLead: (input) => app.leadNotificationFunnel.notifyLead(input),
              appendEvent,
              trace,
            })
          } catch (error) {
            trace(`ring ctx deliver failed ${chainId}: ${String(error)}`)
          }
        }
      }
      const chainScope = rows.some((row) => row.scope === 'chain')
      return {
        ok: true,
        workspace,
        chainId,
        // 全链模式返回 scope/changed 供调用方审计；逐环路径不新增键（m130 既有返回键集锚不变）。
        ...(chainScope ? { scope: 'chain', changed: registered.changed !== false } : {}),
        registered: (registered.planned ?? []).map((row) => ({ ring: row.ring, sessionId: row.sessionId, name: row.name })),
        startedTicketId: startedTicketId ?? null,
        // A①：注入结果可见（degraded=true 表示状态卡没投到、已落降级三落点）。
        ...(noticeInfo === undefined ? {} : { notice: noticeInfo }),
      }
    } catch (error) {
      trace(`chain managers set failed ${chainId}: ${String(error)}`)
      return { ok: false, code: 'chain-managers/internal', message: error instanceof Error ? error.message : String(error) }
    }
  }

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.31 Ring2 ⑭
  // 事实采集 = 派发/启动证据（state）+ 会话活动（live 事件表 → projcache mtime 兜底）；规划纯函数见 escalation.js。
  // -------------------------------------------------------------------------
  /** 单会话最后活动时间（live 表优先；projcache mtime 兜底；都无 ⇒ undefined）。 */
  async function bestActivityMsOf(sessionId) {
    try {
      const liveMs = app.sessionActivityMs.get(sessionId)
      let mtimeMs
      try { mtimeMs = await projcacheMtimeOf(sessionId) } catch { mtimeMs = undefined }
      const candidates = [liveMs, mtimeMs].filter((value) => typeof value === 'number' && Number.isFinite(value))
      return candidates.length === 0 ? undefined : Math.max(...candidates)
    } catch {
      return undefined
    }
  }
  /**
   * R4 失败策略（T8）：**lead 活动读数**（idle 空闲激活 / 唤醒目标选择专用；⛔ 不走 escalation/stall 的
   * `bestActivityMsOf` 口径）。= `idle-activation.js#leadActivityMsOf`（单一来源）：
   *  - 进程内**真实**活动表（已排除插件自身注入事件，见 `session/event` 监听器）；
   *  - projcache mtime 兜底，但插件注入后 `PLUGIN_INJECT_ACTIVITY_SLACK_MS` 内刷新的 mtime 归因注入、不计
   *    （write-behind 实测 +5,004ms，见 `_tmp/0.6.75/r4-attempt1/probe-projcache-mtime.log`）。
   * 效果：nudge 注入不再让下一 tick 判成 `lead-resumed`（窗口重置）⇒ 同窗口 20min 内不重复 nudge。
   * 都无读数 ⇒ undefined（判定层 fail-closed `lead-activity-unknown`，不猜）。
   */
  async function leadIdleActivityMsOf(sessionId) {
    try {
      const realActivityMs = app.realSessionActivityMs.get(sessionId)
      let projcacheMtimeMs
      try { projcacheMtimeMs = await projcacheMtimeOf(sessionId) } catch { projcacheMtimeMs = undefined }
      return leadActivityMsOf({
        realActivityMs,
        projcacheMtimeMs,
        pluginInjectAtMs: app.pluginInjectAtMs.get(sessionId),
      })
    } catch {
      return undefined
    }
  }
  /**
   * 早期版本 Ring2 B6：链「当前环总管」解析（只读；不可判定/当前环已正常轮换归档 ⇒ undefined，不猜）。
   * per-ticket：`chain.managers[]` 中 ring=cursor+1 且 `archivedAt` 空的行；per-chain：`chain.managerSessionId`。
   */
  function currentChainManagerOf(chain) {
    try {
      if (!isObject(chain)) return undefined
      const ring = Number.isInteger(chain.cursor) ? chain.cursor + 1 : 1
      const row = managerRotation.ringManagerOf(chain, ring)
      if (isObject(row) && !isNonEmptyString(row.archivedAt) && isNonEmptyString(row.sessionId)) {
        return { sessionId: row.sessionId, name: isNonEmptyString(row.name) ? row.name : '' }
      }
      const managers = Array.isArray(chain.managers) ? chain.managers : []
      if (managers.length === 0 && isNonEmptyString(chain.managerSessionId)) {
        return { sessionId: chain.managerSessionId, name: isNonEmptyString(chain.managerName) ? chain.managerName : '' }
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /**
   * B1（T-20261207-706）：执行者 parent = 当前环总管 —— 读平台 `maxDepth`，默认 B / 读不到或 `depth<2` 回退 A。
   *
   * 纯判定在 `chain-advance.js`（`ringManagerCandidateOf` / `managerDispatchParentVerdict`）；本处只接事实源：
   *  - maxDepth：`board.js#readPlatformSubagentMaxDepth`（与 `readPlatformSubagentCapacity` 同源 reader）；
   *  - live exact parent：`ctx.get('agents').get(sessionId)`（⛔ 不走 `resolveMainAgent` 冷解析 —— DSH
   *    `startActivation` 要求 exact live agent，冷解析会 `UNAUTHORIZED`）；
   *  - 归档集合 / 轮换模式：既有 `app.archivedSessionIdsOf()` / `app.readManagerRotationMode()`。
   * 永不抛：任一事实取不到/非法 ⇒ `{ok:false, reason}`，调用方 fail-safe 走现有 A 路径（⛔ 新事件 kind/state 字段）。
   * 消费方：`startWorkerInner`（A parent 恢复之前 + 并发闸分组键 + 合成 parentInfo）与
   * `drainDispatchQueue`（同一 B 解析，避免第二套）。
   */
  app.resolveRingDispatchParentOf = createRingDispatchParentResolver({
    ctx,
    readMaxDepth: readPlatformSubagentMaxDepth,
    archivedSessionIdsOf: () => (typeof app.archivedSessionIdsOf === 'function' ? app.archivedSessionIdsOf() : undefined),
    readRotationMode: (workspace) => (typeof app.readManagerRotationMode === 'function' ? app.readManagerRotationMode(workspace) : undefined),
    trace,
  })

  /**
   * 早期版本 Ring2 B6：采集「总管静默停工」事实并落
   * `job/teardown` 可观测事件。
   *
   * 判据链：链 status=running → 当前环总管会话 → ① `jobs` 事件/list 证据（owner=该总管的 job 被 teardown/
   * 消失；跟踪见 manager-stall.js）+ ② 总管会话活动（live 表 → projcache mtime；`bestActivityMsOf`）⇒
   * `managerStallVerdict`（不 fail-open）。成立 ⇒ facts.managerStalls 一条（escalation 侧直接开 L2 注入 lead）。
   * 无论是否 stall：检测到 teardown/消失 ⇒ append `job/teardown` 审计事件（**每 job 幂等一次**，不再静默）。
   * jobs API 不可得 ⇒ 用「总管会话已丢失」强信号（【推断】）并 trace，不编造死因。
   */
  async function gatherManagerStallFacts(workspace, state, facts) {
    try {
      // 服务加载时序晚于插件 ⇒ 每轮巡检重试 attach（幂等；成功一次后短路）。
      app.attachJobsEvents()
      const chains = isObject(state?.chains) ? state.chains : {}
      const jobsApi = app.jobsApiOf()
      const jobsApiAvailable = jobsApi !== undefined && jobsApi !== null
        && (typeof jobsApi.list === 'function' || typeof jobsApi.events?.subscribe === 'function')
      const archivedIds = new Set(app.archivedSessionIdsOf() ?? [])
      for (const chain of Object.values(chains)) {
        if (!isObject(chain)) continue
        if (!isNonEmptyString(chain.status) || chain.status.trim() !== 'running') continue
        const manager = app.currentChainManagerOf(chain)
        if (manager === undefined) continue
        const managerSessionId = manager.sessionId
        // 已归档总管引用由 watchdog `manager-archived` critical 告警单独覆盖（不重复升级）。
        if (archivedIds.has(managerSessionId)) continue
        // ① jobs.list 消失兜底（上轮 live、本轮消失、无终态记录 ⇒ vanished【推断】）。
        if (jobsApiAvailable && typeof jobsApi.list === 'function') {
          try {
            const vanished = app.managerJobTracker.noteJobsList(managerSessionId, jobsApi.list(managerSessionId))
            if (isObject(vanished)) traceAt(workspace, `manager-stall vanished owner=${managerSessionId} job=${vanished.jobId}`)
          } catch { /* fail-soft */ }
        }
        const teardown = app.managerJobTracker.teardownOf(managerSessionId)
        // ② 会话活动（live 事件表优先；projcache mtime 兜底）+ 存活探测。
        let managerLastActivityMs
        if (facts.activities[managerSessionId] !== undefined) {
          managerLastActivityMs = facts.activities[managerSessionId]
        } else {
          managerLastActivityMs = await app.bestActivityMsOf(managerSessionId)
          facts.activities[managerSessionId] = managerLastActivityMs
        }
        const secretarySessionId = await app.resolveSecretaryOfFromState(workspace, state, typeof chain.id === 'string' ? chain.id : '')
        if (isNonEmptyString(secretarySessionId) && facts.activities[secretarySessionId] === undefined) {
          facts.activities[secretarySessionId] = await app.bestActivityMsOf(secretarySessionId)
        }
        const managerAgent = app.liveAgentOf(managerSessionId)
        const managerState = managerAgent !== undefined && managerAgent !== null ? 'alive' : 'lost'
        const verdict = managerStallVerdict({
          chainActive: true,
          teardown,
          managerState,
          managerLastActivityMs,
          jobsApiAvailable,
          nowMs: Date.now(),
          silentMs: MANAGER_SILENT_MS,
        })
        // job/teardown 可观测事件（不再是「静默消失」；幂等：owner+jobId 只发一次）。
        if (isObject(teardown) && app.managerJobTracker.markAnnounced(managerSessionId, teardown.jobId) === true) {
          try {
            await appendEvent(workspace, {
              kind: JOB_TEARDOWN_EVENT,
              workspace,
              chainId: isNonEmptyString(chain.id) ? chain.id : null,
              managerSessionId,
              managerName: manager.name,
              jobId: teardown.jobId ?? null,
              cause: teardown.cause ?? null,
              jobKind: teardown.kind ?? null,
              jobLabel: teardown.label ?? null,
              detail: teardown.detail ?? null,
              inferred: teardown.inferred === true,
              at: new Date().toISOString(),
            })
          } catch { /* audit best-effort */ }
          traceAt(workspace, `stall/${JOB_TEARDOWN_EVENT} chain=${chain.id} owner=${managerSessionId} job=${teardown.jobId} cause=${teardown.cause} inference=${teardown.inferred === true}`)
        }
        if (verdict.stall !== true) {
          if (teardown !== undefined) traceAt(workspace, `manager-stall not stalled chain=${chain.id} reason=${verdict.reason} cause=${teardown.cause}`)
          continue
        }
        const fact = managerStallFactOf({
          chain,
          managerSessionId,
          managerName: manager.name,
          secretarySessionId,
          teardown,
          verdict,
          managerLastActivityMs,
          silentMs: MANAGER_SILENT_MS,
          workspace,
        })
        if (isObject(fact)) {
          facts.managerStalls.push(fact)
          traceAt(workspace, `manager-stall DETECTED chain=${chain.id} owner=${managerSessionId} cause=${teardown?.cause} silentAgeMs=${verdict.silentAgeMs} inferred=${fact.inferred}`)
        }
      }
    } catch (error) {
      traceAt(workspace, `manager-stall facts failed ${workspace}: ${String(error)}`)
    }
  }
  /** 采集一次升级规划所需事实（读一次 state + 活动时间）。 */
  async function gatherEscalationFacts(workspace) {
    const facts = { tickets: {}, activities: {}, managerStalls: [] }
    try {
      const state = await readState(workspace)
      const tickets = isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
      // 升级事实 terminal = 真终态（done/abandoned）或终态等价
      // needs_you(reason∈failed/interrupted/memory-blocked)；review-pending / 其它 needs_you 仍在流水线中。
      // R2：paused（含旧 stopped 读归一）= 预期等待，不算「未响应」⇒ 同样按 handled 处理（review §3-F）。
      const terminalEquivalent = (ticket) => statusNorm.isTerminalEquivalentTicket(ticket)
        || statusNorm.fromTicketStatus(ticket.status) === 'paused'
      // 早期版本 R1-A0：链级秘书会话按 chainId 记忆（同一 state 快照下同链票复用一次
      // 解析；解析器内部会做账本过滤/归属回溯，不重复 readState、也不改变 facts 字段语义）。
      const secretaryByChainId = new Map()
      for (const ticket of tickets) {
        const chain = typeof ticket.chainId === 'string' && isObject(state.chains) ? state.chains[ticket.chainId] : undefined
        const attempts = Array.isArray(ticket.attempts) ? ticket.attempts : []
        const dispatchedAtMs = app.toMsOf(ticket.flow?.dispatchedAt) ?? app.toMsOf(attempts[attempts.length - 1]?.startedAt)
        const attemptStarts = attempts.map((attempt) => app.toMsOf(attempt?.startedAt)).filter((value) => value !== undefined)
        const started = attemptStarts.length > 0 && (dispatchedAtMs === undefined || attemptStarts.some((value) => value >= dispatchedAtMs))
        const ring = app.ringIndexOfTicket(chain, ticket.id)
        const ringManager = chain !== undefined ? managerRotation.ringManagerOf(chain, ring) : undefined
        const managerSessionId = (isObject(ringManager) && typeof ringManager.sessionId === 'string' && ringManager.archivedAt === undefined)
          ? ringManager.sessionId
          : (typeof ticket.managerSessionId === 'string' ? ticket.managerSessionId : '')
        const chainKeyOfTicket = typeof ticket.chainId === 'string' ? ticket.chainId : ''
        if (!secretaryByChainId.has(chainKeyOfTicket)) {
          secretaryByChainId.set(chainKeyOfTicket, await app.resolveSecretaryOfFromState(workspace, state, chainKeyOfTicket))
        }
        const secretarySessionId = secretaryByChainId.get(chainKeyOfTicket)
        // 早期版本 R5：review.pending + 总管 inactive > 3min ⇒ L2 的
        // 事实输入（requestedAt 真源=review.requestedAt，旧账本回退 flow.reportedAt；都无 ⇒ 不可判定
        // ⇒ escalation 侧不动作，⛔ 不猜）。
        const reviewPending = statusNorm.isReviewPending(ticket)
        const reviewRequestedAtMs = reviewPending
          ? (app.toMsOf(ticket.review?.requestedAt) ?? app.toMsOf(ticket.flow?.reportedAt))
          : undefined
        facts.tickets[ticket.id] = {
          dispatchedAtMs,
          started,
          terminal: terminalEquivalent(ticket),
          managerSessionId,
          secretarySessionId,
          ring,
          chainId: typeof ticket.chainId === 'string' ? ticket.chainId : '',
          reviewPending,
          reviewRequestedAtMs,
          // 投递 ACK（P0B）：票面记录本次审阅请求是否真投递（delivered/deduped/failed），
          // 供看板/升级文案区分「已送达等审阅」与「未投递/被吞」。
          reviewDelivery: reviewPending && isObject(ticket.review)
            ? {
              delivery: typeof ticket.review.delivery === 'string' ? ticket.review.delivery : null,
              delivered: ticket.review.delivered === true,
              notDelivered: ticket.review.notDelivered === true,
            }
            : undefined,
        }
        for (const sessionId of [managerSessionId, secretarySessionId]) {
          if (typeof sessionId !== 'string' || sessionId === '' || facts.activities[sessionId] !== undefined) continue
          facts.activities[sessionId] = await app.bestActivityMsOf(sessionId)
        }
      }
      // 早期版本 Ring2 B6：总管静默停工事实（链 running + job teardown/消失 + 会话无活动）。
      await app.gatherManagerStallFacts(workspace, state, facts)
    } catch (error) {
      traceAt(workspace, `escalation facts failed ${workspace}: ${String(error)}`)
    }
    return facts
  }
  app.escalationEngine = createEscalationEngine({
    readState,
    withState,
    appendEvent,
    gatherFacts: (workspace) => app.gatherEscalationFacts(workspace),
    injectManager: async ({ row, text, sessionId }) => {
      try {
        const target = typeof sessionId === 'string' && sessionId !== ''
          ? sessionId
          : (isObject(row) && typeof row.managerSessionId === 'string' ? row.managerSessionId : '')
        if (target === '') return { ok: false, code: 'manager-session-missing' }
        // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器；
        // 逐次构造以携带本行 provenance；旧契约不变：成功 mode=sent.live.mode??'inject'，失败 code=live 码）。
        // 早期版本b R1：升级行带 chainId/ticketId ⇒ 注入 source 带结构化 provenance。
        const liveFirstLine = createLiveFirstLineSender({
          liveInject: (id, line) => teams.injectToAgent(ctx, id, line, {
            chainId: isObject(row) ? row.chainId : '',
            ticketId: isObject(row) ? row.ticketId : '',
            kind: 'escalation',
          }),
          coldNotice: app.coldNotice,
          trace,
        })
        const sent = await liveFirstLine({ sessionId: target, text, hintSessionId: target })
        if (isObject(sent.live) && sent.live.ok === true) return { ok: true, mode: typeof sent.live.mode === 'string' ? sent.live.mode : 'inject' }
        if (sent.live?.code === 'inject-threw' || sent.coldThrew === true) {
          return { ok: false, code: 'inject-failed', message: String(sent.coldError ?? sent.live?.message ?? '') }
        }
        return { ok: sent.ok, code: typeof sent.live?.code === 'string' ? sent.live.code : undefined, mode: isObject(sent.cold) ? sent.cold.mode : undefined }
      } catch (error) {
        return { ok: false, code: 'inject-failed', message: String(error) }
      }
    },
    injectSecretary: async ({ workspace, row, text }) => {
      try {
        const chainId = isObject(row) && typeof row.chainId === 'string' ? row.chainId : ''
        const ticketId = isObject(row) && typeof row.ticketId === 'string' ? row.ticketId : ''
        //  **L2 秘书层改为真唤醒**（followup/steer，起 lead turn）——
        // 直接修 13:11 事故（L2 注入走 `agent.inject` 排队到用户发话才到达）。边界：
        //   · workspace 暂停 / 静默（watchdog hold）⇒ **不唤醒**（退回旧非唤醒 inject；fail-closed：读不到也按不唤醒）；
        //   · ⛔ 不改 L1（manager）/L3（user）路径、⛔ 不改升级层/阈值/事件 schema。
        // 门逻辑收敛到具名 seam（等价重构，行为不变；单测直跑生产同款）。
        const wakeGate = await resolveSecretaryWakeGate({ readState, workspace })
        const wake = wakeGate.wake === true
        // 早期版本 R8b（收敛版）：escalation 秘书层通知统一经**单一通知漏斗**（因果来源 → 回溯目标 → 注入 → 审计）。
        const notified = await app.leadNotificationFunnel.notifyLead({
          workspace,
          point: 'ESCALATION',
          kind: 'escalation/manager->secretary',
          text,
          context: {
            ...(chainId === '' ? {} : { chainId }),
            ...(ticketId === '' ? {} : { ticketId }),
          },
          emitEvent: false,
          injectOptions: {
            sourceMeta: {
              chainId,
              ticketId,
              kind: 'escalation',
            },
            // wake=true ⇒ 适配器只走 followup/steer（⛔ 不回退 coldNotice/inject）；失败码如实回传。
            wake,
            // R4 allowCold：**escalation 显式允许冷恢复**（既有 live→cold 回退语义；watchdog 面缺省 live-only）。
            ...(wake === true ? { allowCold: true } : {}),
          },
        })
        const mode = typeof notified?.injected?.mode === 'string' ? notified.injected.mode : null
        if (notified?.ok === true) {
          return { ok: true, mode: mode ?? 'inject', audit: notified.audit }
        }
        return { ok: false, code: notified?.code ?? 'secretary-missing', mode, audit: notified?.audit }
      } catch (error) {
        return { ok: false, code: 'inject-failed', message: String(error) }
      }
    },
    trace,
    traceAt,
    now: () => Date.now(),
  })

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.31 Ring2 ⑬：多工作区 watchdog 巡检器（枚举/三落点/自检/冷却升级/⑯ 检测/⑭ tick）。
  // -------------------------------------------------------------------------
  app.watchdogRunner = createWatchdogRunner({
    readState,
    withState,
    appendEvent,
    loadSettings: (workspace) => loadWorkspaceSettings(workspace),
    knownWorkspaces: app.workspaceLister,
    // 早期版本 Ring1：告警/自检注入目标 = 统一通知漏斗解析的目标（scope lead / 显式因果锚）；
    // R1/T-20261205-676：工作区级 lead 解析器已删除 ⇒ 解析不到 ⇒ 仅落账不注入（⛔ 单例兜底）。
    // 早期版本 R6-K：**待裁变化通知/告警因果目标优先**——
    // ① `resolveNotifyTarget`：复用单一通知漏斗解析（归属命中=因果来源优先；活动 lead 仅兜底且 trace 留痕）；
    // ② `injectToSession`：复用漏斗注入适配器直投已解析目标（live-first → 冷回退；⛔ 不另造投递阶梯）；
    // ③ `archivedSessionIds`：registry 归档会话集合（可达性过滤；⛔ 不唤醒/不恢复已归档会话）。
    resolveNotifyTarget: (input) => app.leadNotificationFunnel.resolveTarget(isObject(input) ? input : {}),
    injectToSession: (input) => {
      const i = isObject(input) ? input : {}
      return app.leadNotificationFunnelInject({
        workspace: typeof i.workspace === 'string' ? i.workspace : '',
        point: typeof i.point === 'string' ? i.point : '',
        key: typeof i.key === 'string' ? i.key : '',
        text: typeof i.text === 'string' ? i.text : '',
        targetSessionId: typeof i.sessionId === 'string' ? i.sessionId : '',
        context: isObject(i.context) ? i.context : {},
        //  watchdog `injectNoticeToSession` 透传的唤醒开关（仅
        // `lead-inactive` 告警在 predicate 命中时置 true；缺省/false ⇒ 旧 live-first→cold 注入逐字不变）。
        //  R4 allowCold：watchdog 默认 **live-only**（显式 false）⇒ wake 失败 ⛔ cold resume（不拉起大会话）；
        //  冷唤醒只由 escalation/轮次唤醒显式 allow-cold 触发。
        // C-20261205-192 R1：watchdog 面直投也带 kind（IDLE/WATCHDOG*/… → watchdog；未知 ⇒ 不装饰）。
        injectOptions: {
          wake: i.wake === true,
          allowCold: false,
          ...(injectKindOfPoint(i.point) === '' ? {} : { sourceMeta: { injectKind: injectKindOfPoint(i.point) } }),
        },
      })
    },
    archivedSessionIds: () => app.archivedSessionIdsOf(),
    // T-20261204-580（打回修 G2）：**slotFree 真实派发视图** —— 与下方 scope 收口门
    // （`scope-closure.js` 的 `countRunningWorkers`/`runtimeConfig`）**同源**：
    // 在跑 worker 数 = worker registry 内本工作区 running 记录；槽位上限 = 平台 `maxActiveSubagents`
    // （`app.platformCapacityOf`），缺平台读数回落 settings `maxConcurrent`。
    // 异常/非有限值 ⇒ undefined ⇒ watchdog 侧不提供读数 ⇒ 剩余项派生不据此判 no-slot（fail-open）。
    countRunningWorkers: (workspace, state) => {
      try {
        return workers.countRunningWorkersForWorkspace(workers.listWorkers(), workspace, {
          workspaceOfTicket: (ticketId) => {
            const row = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
            if (typeof row?.workspaceRoot === 'string' && row.workspaceRoot !== '') return row.workspaceRoot
            return undefined
          },
        })
      } catch {
        return undefined
      }
    },
    runtimeConfig: async (workspace) => {
      try {
        const resolved = await app.effectiveRuntimeConfig(workspace)
        const platform = typeof app.platformCapacityOf === 'function' ? app.platformCapacityOf() : undefined
        if (Number.isFinite(platform)) return { maxConcurrentWorkers: platform }
        return { maxConcurrentWorkers: resolved?.maxConcurrentWorkers }
      } catch {
        return {}
      }
    },
    //  **watchdog 7 条 lead 面通知
    // 改唤醒的接线依赖**（⛔ 不改唤醒通道本身，只补依赖）：
    //  · `isLiveSession`：逐次投递目标 live 判定（liveAgentOf 进程内 agents 表；cold ⛔ resume）——
    // 缺省/抛错 ⇒ 不唤醒（fail-closed，旧行为逐字不变）；
    //  · `wakeGate`：复用 L2 同款门（`resolveSecretaryWakeGate`：paused/silent/fail-closed 不唤醒）。
    isLiveSession: (sessionId) => app.liveAgentOf(typeof sessionId === 'string' ? sessionId : '') !== undefined,
    // 活性看护：lead live 运行状态（'running' = 回合进行中 ⇒ 不判「离开」；缺省/抛错 ⇒ undefined 保持旧判定）。
    liveStatusOf: (sessionId) => app.liveRunningOf(typeof sessionId === 'string' ? sessionId : ''),
    wakeGate: (input) => resolveSecretaryWakeGate({ ...(isObject(input) ? input : {}), readState }),
    // 早期版本 Ring2 B1：顶层 manager 票若总管会话存活/近期活跃 ⇒ 不报 running-timeout（不 fail-open：
    // 丢失/静默仍报）。缺省情况（无信号）⇒ verdict 保持 O3 旧行为。
    probeManager: (ticket) => app.managerActivityProbe(ticket),
    // 早期环4：暂停审核超时扫描（复用本巡检周期，⛔ 不新起 timer；
    // 在活动闸之前跑 ⇒ pending-audit 无活跃任务时也能超时结算/告警）。
    pauseAuditSweep: (input) => app.pauseResumeHooks.sweepPauseAudits(input),
    extraAlertsOf: async ({ workspace: wsForDetect, state: stateForDetect, nowMs }) => {
      const at = new Date(typeof nowMs === 'number' ? nowMs : Date.now()).toISOString()
      const alerts = []
      // ⑯：扫 manager（注册表）+ running worker 的 subagentCatalog；
      // 有本地子会话 ⇒ 告警（只提示不自动删除/归档；冷却由 ⑬ merge 统一 20min）。
      // 早期版本 C8：①白名单——插件自派 `worker-*`/账本登记会话/已归档会话不算越权；
      //          ②跨区——只扫可判定属于本区的会话（跨区不写本区 state/不注入，D3 泄漏收口）。
      try {
        const archivedIds = new Set(app.archivedSessionIdsOf() ?? [])
        const plan = spawnDetectionSessionsPlan(stateForDetect, {
          workspace: wsForDetect,
          sessionWorkspaceOf: (sessionId) => app.candidateWorkspaceOf(sessionId),
          archivedSessionIds: archivedIds,
          workspaceKeyOf: (value) => workspaceKeyOf(value),
        })
        if (plan.sessions.length > 0) {
          const detected = await detectSpawnedSubagents({
            sessions: plan.sessions,
            catalogOf: (sessionId) => app.subagentCatalogReader.read(sessionId),
            pluginSessionIds: pluginManagedSessionIdsOf(stateForDetect),
            archivedSessionIds: archivedIds,
            at,
          })
          if (detected.whitelisted > 0 || detected.archivedSkipped > 0) {
            traceAt(wsForDetect, `watchdog spawn-detect white-list ${wsForDetect}: whitelisted=${detected.whitelisted} archived=${detected.archivedSkipped}`)
          }
          if (detected.alerts.length > 0) {
            traceAt(wsForDetect, `watchdog spawn-detect ${wsForDetect}: alerts=${detected.alerts.length} scanned=${detected.scanned} failed=${detected.failed}`)
            alerts.push(...detected.alerts)
          }
        }
        if (plan.crossRegionSkipped.length > 0) {
          traceAt(wsForDetect, `watchdog spawn-detect cross-region skipped ${wsForDetect}: ${plan.crossRegionSkipped.map((row) => `${row.sessionId}@${row.workspace}`).join(',')}`)
        }
        if (plan.archivedSkipped.length > 0) {
          traceAt(wsForDetect, `watchdog spawn-detect archived skipped ${wsForDetect}: ${plan.archivedSkipped.length}`)
        }
      } catch (error) {
        traceAt(wsForDetect, `watchdog spawn-detect failed ${wsForDetect}: ${String(error)}`)
      }
      // 早期版本 C3：**总管会话已被归档**独立 critical 告警
      // （引用方=活跃票/运行链；不再只表现旧总管回合 blocked）。强轮换接管走 assigner queued(manager-archived)。
      try {
        const archivedIds = app.archivedSessionIdsOf()
        const detectedArchived = detectArchivedManagerRefs(stateForDetect, { archivedSessionIds: archivedIds, at })
        if (detectedArchived.alerts.length > 0) {
          traceAt(wsForDetect, `watchdog archived-manager ${wsForDetect}: alerts=${detectedArchived.alerts.length} configured=${archivedIds.length}`)
          alerts.push(...detectedArchived.alerts)
        }
      } catch (error) {
        traceAt(wsForDetect, `watchdog archived-manager detection failed ${wsForDetect}: ${String(error)}`)
      }
      return alerts
    },
    workspaceHook: async ({ workspace: wsForHook, injectedSubjectKeys }) => {
      // ⑭ 分层升级：同一轮多工作区巡检里顺带 tick（读 state + 活动事实）。
      // 早期版本 / F9-D R2：watchdog 告警与 escalation **同 subject
      // 一轮只注入一条** —— 扫描本轮已注入成功的对象 subject 键转交升级引擎，同对象升级行只落账/事件
      // （标 notifySuppressed）、不再重复注入；两本账各自如实保留（⛔ 不删/不改状态）。
      await app.escalationEngine.tick(wsForHook, {
        suppressedSubjectKeys: injectedSubjectKeys instanceof Set ? injectedSubjectKeys : new Set(),
      })
      // 早期版本 D2-R3（P5）③：**陈旧提醒**——复用本巡检通道（⛔ 不新 timer/触发面）；
      // 只对**已绑定链/已建票/已动工** scope item 且「ctx/contextRefs 文件 mtime 早于最新相关归属事件」提醒
      // （同 scope 多候选合并一条；⛔ 建票/派单；新建未物化 item 不提醒——其 ctx 初稿/补建走本通道下方的生成器补建）；
      // 无新相关事件（signature 未变）不提醒（防误报；两向见 host/context-attribution.js#computeStaleReminderCandidates）。
      try {
        await app.contextAttributionDriver.checkStale({ workspace: wsForHook })
      } catch (error) {
        traceAt(wsForHook, `context-attribution stale check failed: ${String(error)}`)
      }
      // 早期版本 F5 Ring2 [ring-plan §R2.2-4]：**幂等早退修复通道**——`scope_create` 幂等命中在 hook 前早退
      // （tools-main）⇒ 首次生成失败后无法靠「再 create」修复。沿本巡检锚点识别「未成链 item + mapping 叶/
      // F5 导出文件缺失」⇒ 有界补建骨架 + refs（每轮 ≤budget、内存签名冷却；⛔ 新 timer/settings/state 键；
      // ⛔ 不建票不派单；失败只 trace，问题由既有陈旧提醒/看板可见）。
      try {
        const repair = await repairMissingScopeContexts({ workspace: wsForHook, deps: app.f5ContextDeps })
        if (repair !== null && typeof repair === 'object' && (repair.repaired.length > 0 || repair.errors.length > 0)) {
          traceAt(wsForHook, `f5 ctx repair candidates=${repair.candidates} repaired=${repair.repaired.length} skipped=${repair.skipped} errors=${repair.errors.length}`)
        }
      } catch (error) {
        traceAt(wsForHook, `f5 ctx repair failed: ${String(error)}`)
      }
      // 早期版本 F5 Ring3 [ring-plan §R3.2-4]：ack 刷新失败重试（**进程内存队列**；复用本巡检锚点，⛔ 新 timer/
      // settings/state 键；只重放「上次 ack 刷新失败」的 task，失败继续留队等下次巡检/ack）。
      try {
        const retried = await retryPendingAckRefreshes({ workspace: wsForHook, deps: app.f5ContextDeps })
        if (retried !== null && typeof retried === 'object' && retried.retried > 0) {
          traceAt(wsForHook, `f5 ctx ack-refresh retry retried=${retried.retried} failed=${retried.failed}`)
        }
      } catch (error) {
        traceAt(wsForHook, `f5 ctx ack-refresh retry failed: ${String(error)}`)
      }
    },
    selfCheckExtraOf: async (workspace) => {
      try {
        const state = await readState(workspace)
        const summary = summarizeEscalations(state)
        return { escalations: summary.open }
      } catch {
        return { escalations: 0 }
      }
    },
    // 早期版本 R8b（收敛版）：watchdog 汇总/闲时激活 lead 通知统一经**单一通知漏斗**
    // （回溯解析因果来源 → 注入 → 审计留痕）；回溯不到才用调用方既有的校验型 lead（legacy，可见留痕）。
    injectLead: async ({ workspace, sessionId, text, context }) => {
      try {
        const surface = isObject(context) && typeof context.surface === 'string' && context.surface !== ''
          ? context.surface
          : 'WATCHDOG'
        const resolved = await app.leadNotificationFunnel.resolveTarget({
          workspace: typeof workspace === 'string' ? workspace : '',
          context: isObject(context) ? context : {},
        })
        const targetSessionId = resolved?.ok === true && typeof resolved.sessionId === 'string' && resolved.sessionId !== ''
          ? resolved.sessionId
          : (typeof sessionId === 'string' ? sessionId : '')
        if (targetSessionId === '') return { ok: false, code: resolved?.code ?? 'lead-session-missing' }
        const notified = await app.leadNotificationFunnel.notifyLead({
          workspace: typeof workspace === 'string' ? workspace : '',
          point: surface,
          kind: isObject(context) && typeof context.eventKind === 'string' && context.eventKind !== '' ? context.eventKind : 'watchdog/alert',
          text,
          target: resolved?.ok === true
            ? {
              ok: true,
              sessionId: targetSessionId,
              source: typeof resolved.source === 'string' ? resolved.source : '',
              resolvedVia: resolved.resolvedVia,
              tracePath: resolved.tracePath,
              objectRefs: resolved.objectRefs,
              legacy: resolved.legacy === true,
            }
            : { ok: true, sessionId: targetSessionId, source: 'lead-session-fallback', resolvedVia: 'legacyFallback', legacy: true },
          emitEvent: false,
        })
        return {
          ok: notified?.ok === true,
          mode: notified?.injected?.mode ?? null,
          code: notified?.ok === true ? null : (notified?.code ?? 'inject-failed'),
          audit: notified?.audit,
        }
      } catch (error) {
        return { ok: false, code: 'inject-failed', message: String(error) }
      }
    },
    // 早期版本 / 0.6.50 R3：lead 最后活动读数
    // （进程内 live 活动表优先 → projcache mtime 兜底；无读数 ⇒ 空闲激活 fail-closed 不 nudge）。
    // R4 失败策略（T8）：改走 `leadIdleActivityMsOf`（**排除插件自身注入**：真实活动表 + 注入归因后的
    // mtime）⇒ nudge 自身注入不再重置空闲窗口（修「6min 重复 nudge」自反馈；escalation/stall 口径不动）。
    activityOf: async ({ sessionId }) => {
      try { return await app.leadIdleActivityMsOf(sessionId) } catch { return undefined }
    },
    // 早期版本 R3：scope 源文档只读预读（空闲激活条件①的派生输入；与链终态候选/看板同一 IO 口径）。
    readScopeSources: async (wsForScope, stateForScope) => {
      try { return await readScopeSourcesOf(wsForScope, stateForScope) } catch { return {} }
    },
    trace,
    traceAt,
    now: () => Date.now(),
  })


  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.37 环6：秘书面自检控制执行体
  // （`superagent_watchdog_control` 的 hook `watchdogControl`）。
  //  - `set`：`board.saveSettings(workspace,{selfCheckMinutes})` + **立即** `watchdogRunner.reschedule()`
  //    （即时生效，不重启 DSH）；审计 `watchdog/settings-updated`；
  //  - `hold`/`resume`/`holds`：写/读 per-workspace 账本 `state.watchdog.holds`（下次 selfCheck/scan 即生效），
  // 审计 `watchdog/hold-set|hold-clear|hold-expired`；
  //  - ⛔ 不改告警扫描/escalation 阈值与层级（hold 只影响周期自检/巡检注入；真异常照旧注入）。
  // -------------------------------------------------------------------------
  app.watchdogControl = createWatchdogControl({
    readState,
    withState,
    appendEvent,
    loadSettings: (workspace) => loadWorkspaceSettings(workspace),
    saveSettings: (workspace, patch) => saveWorkspaceSettings(workspace, patch),
    watchdogStatus: () => {
      try { return app.watchdogRunner.status() } catch { return null }
    },
    reschedule: () => app.watchdogRunner.reschedule(),
    now: () => Date.now(),
    trace,
  })

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.31 Ring2 ⑱：总管回合异常（MALFORMED_RESPONSE）检测 + 兜底。
  //   `turn/end`（session 事件，reason.kind==='error'）/ `agent/error`；仅 manager 会话；
  // 首次异常自动注入总管补状态（每错误最多 1 次重试）；连续 2 次 ⇒ 通知秘书 + 看板 attention。
  // -------------------------------------------------------------------------
  app.turnErrorTracker = createTurnErrorTracker()
  app.managerSessionCache = { at: 0, ids: new Set() }
  /** 该会话是否 manager（注册表 state.managers / chain.managers / live 树名；30s 缓存）。 */
  async function isManagerSessionId(sessionId) {
    try {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return false
      if (Date.now() - app.managerSessionCache.at > 30000) {
        const ids = new Set()
        const listed = await app.listKnownWorkspaces().catch(() => ({ workspaces: [] }))
        for (const workspace of (listed.workspaces ?? []).slice(0, 10)) {
          try {
            const state = await readState(workspace)
            for (const manager of Array.isArray(state?.managers) ? state.managers : []) {
              if (isObject(manager) && typeof manager.sessionId === 'string' && manager.sessionId !== '') ids.add(manager.sessionId)
            }
            for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
              if (!isObject(chain)) continue
              if (typeof chain.managerSessionId === 'string' && chain.managerSessionId !== '') ids.add(chain.managerSessionId)
              for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
                if (isObject(row) && typeof row.sessionId === 'string' && row.sessionId !== '') ids.add(row.sessionId)
              }
            }
          } catch { /* fail-soft */ }
        }
        for (const row of (() => { try { return workers.listWorkers() } catch { return [] } })()) {
          if (isObject(row) && typeof row.sessionId === 'string' && row.sessionId !== '') ids.add(row.sessionId)
        }
        app.managerSessionCache.at = Date.now()
        app.managerSessionCache.ids = ids
      }
      if (app.managerSessionCache.ids.has(id)) return true
      // live 树名兜底（manager/manager-*）。
      try {
        const tree = teams.treeNameOf(ctx, app.liveAgentOf(id))
        if (typeof tree?.self === 'string' && /^manager\b/.test(tree.self)) return true
      } catch { /* fail-soft */ }
      return false
    } catch {
      return false
    }
  }
  /**
   * 处理一次总管回合异常（⑱）：
   *  - event `manager/turn-error`（sessionId/code/message/at/chainId?/ticketId?）+ trace；
   *  - 首次 ⇒ 注入总管补状态（带重试提示）；连续 2 次 ⇒ 不重试，注入秘书 + 看板 attention（⑬ 三落点）；
   *  - 并入 ⑱升级【进度】行（事件点=总管回合异常）。
   */
  async function handleManagerTurnError(input = {}) {
    try {
      const i = isObject(input) ? input : {}
      const sessionId = typeof i.sessionId === 'string' ? i.sessionId : ''
      if (sessionId === '') return { ok: false, code: 'bad-session' }
      if ((await app.isManagerSessionId(sessionId)) !== true) return { ok: true, ignored: 'not-manager' }
      const decision = app.turnErrorTracker.decide({ sessionId, code: i.code, turn: i.turn, now: Date.now() })
      if (decision.action === 'dedupe') return { ok: true, dedupe: true }
      const workspace = (() => {
        try { return resolveCandidateWorkspaceReadonly(sessionId, { agentOf: app.liveAgentOf }) } catch { return undefined }
      })() ?? (typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined)
      // 关联链/票（诊断/看板行用；读不到 ⇒ null）。
      let chainId = ''
      let ticketId = ''
      let workspaceState
      if (typeof workspace === 'string' && workspace !== '') {
        try {
          workspaceState = await readState(workspace)
          for (const chain of Object.values(isObject(workspaceState?.chains) ? workspaceState.chains : {})) {
            if (!isObject(chain)) continue
            const ownsChain = chain.managerSessionId === sessionId
              || (Array.isArray(chain.managers) && chain.managers.some((row) => isObject(row) && row.sessionId === sessionId && row.archivedAt === undefined))
            if (!ownsChain) continue
            chainId = typeof chain.id === 'string' ? chain.id : ''
            const cursorTicket = Array.isArray(chain.ticketIds) ? chain.ticketIds[Number.isInteger(chain.cursor) ? chain.cursor : 0] : undefined
            ticketId = typeof cursorTicket === 'string' ? cursorTicket : ''
            break
          }
        } catch { /* fail-soft */ }
      }
      if (typeof workspace === 'string' && workspace !== '') {
        try {
          await appendEvent(workspace, {
            kind: MANAGER_TURN_ERROR_EVENT,
            sessionId,
            code: i.code ?? 'UNKNOWN',
            message: i.message ?? '',
            turn: i.turn ?? null,
            step: i.step ?? null,
            source: i.source ?? 'unknown',
            ...(chainId !== '' ? { chainId } : {}),
            ...(ticketId !== '' ? { ticketId } : {}),
            at: new Date().toISOString(),
          })
        } catch { /* event best-effort */ }
      }
      trace(`manager turn-error ${sessionId} code=${i.code ?? 'UNKNOWN'} action=${decision.action} consecutive=${decision.consecutive}${chainId !== '' ? ` chain=${chainId}` : ''}`)
      // ⑱升级：进度行（幂等用 turnSeq=decision.consecutive）。
      // 早期版本 R1 [E9B]：PROG 目标改由 `emitProgress` 的注入寻址单一来源解析（票 origin → chain.owner →
      // 排链工单/链 origin → 仅唯一 root；多 root 无归属 ⇒ 零投递 + 可见失败）——
      // ⛔ 不再在此处用 leadSessionResolver 取「最新 attach root」后显式传入（旧实现多 root 时会串到无关会话）。
      // secretarySessionId 仍用于下方 escalate 的文字通知（非 PROG 类，不在本环改寻址）。
      // R1（T-20261205-676）：⛔ 不再取工作区级 lead；升级文本目标走归属/scope 解析（解析不到 ⇒ ''，不猜）。
      const secretaryTarget = workspaceState !== undefined && typeof workspace === 'string' && workspace !== ''
        ? await app.resolveLeadNotificationTargetOf(workspace, workspaceState, {
          ...(chainId === '' ? {} : { chainId }),
          ...(ticketId === '' ? {} : { ticketId }),
        })
        : undefined
      const secretarySessionId = isObject(secretaryTarget) && secretaryTarget.ok === true
        ? (typeof secretaryTarget.sessionId === 'string' ? secretaryTarget.sessionId : '')
        : ''
      if (typeof workspace === 'string' && workspace !== '') {
        await app.emitProgress({
          workspace,
          ...(chainId !== '' ? { chainId } : {}),
          ...(ticketId !== '' ? { ticketId } : {}),
          event: PROGRESS_EVENTS.MANAGER_TURN_ERROR,
          turnSeq: `${i.turn ?? '-'}:${decision.consecutive}`,
          nextStep: decision.action === 'retry' ? '已注入总管补状态（最多 1 次自动重试）' : '连续异常：已通知秘书+看板 attention，需人工检查',
          pointer: `${workspace}/${TMP_DIR}/plugin-apply.log`,
          detail: i.code ?? 'UNKNOWN',
        })
      }
      if (decision.action === 'retry') {
        try {
          // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器；
          // 原为 fire-and-forget，投递结果不消费 ⇒ 失败仍 fail-soft）。
          const liveFirstLine = createLiveFirstLineSender({ liveInject: (id, line) => teams.injectToAgent(ctx, id, line), coldNotice: app.coldNotice, trace })
          await liveFirstLine({ sessionId, text: buildManagerRetryText(i.code, i.message), hintSessionId: sessionId })
        } catch { /* fail-soft */ }
      } else if (decision.action === 'escalate') {
        // 连续 2 次：通知秘书 + 看板 attention（⑬ state.watchdog.alerts 三落点）。
        const text = buildSecretaryEscalationText({
          sessionId,
          code: i.code,
          consecutive: decision.consecutive,
          message: i.message,
        })
        try {
          if (secretarySessionId !== '') {
            // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器）。
            const liveFirstLine = createLiveFirstLineSender({ liveInject: (id, line) => teams.injectToAgent(ctx, id, line), coldNotice: app.coldNotice, trace })
            await liveFirstLine({ sessionId: secretarySessionId, text, hintSessionId: secretarySessionId })
          }
        } catch { /* fail-soft */ }
        if (typeof workspace === 'string' && workspace !== '') {
          try {
            await app.watchdogRunner.pushAlert(workspace, buildTurnErrorWatchdogAlert({
              workspace,
              sessionId,
              code: i.code,
              message: i.message,
              consecutive: decision.consecutive,
              chainId,
              ticketId,
              at: new Date().toISOString(),
            }))
          } catch { /* fail-soft */ }
        }
      }
      return { ok: true, action: decision.action, consecutive: decision.consecutive }
    } catch (error) {
      trace(`manager turn-error handler failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }
  // 会话事件/异常事件监听（只读；仅 manager 会话生效；fail-soft）。
  app.registerCtxListener('session/event', (session, event) => {
    try {
      const id = session?.header?.id ?? session?.id
      if (typeof id === 'string' && id !== '') {
        app.rememberActivity(id)
        // R4 失败策略（T8）：**插件自身注入不计 lead 活动**——
        // 宿主把 `agent.inject`/唤醒 followup 记成 `agent/inbox/spliced` 会话事件（来源带
        // `source.superagent.plugin='superagent'`）；若照旧 rememberActivity ⇒ 下一 tick
        // `lead-resumed` 重置空闲窗口 ⇒ 「nudge → 1min 后重置 → 再 nudge」自反馈（audit §4.4 / 6min 现象）。
        // 只把注入时间记入 `pluginInjectAtMs`（供 projcache mtime 归因），不刷新真实活动表。
        if (isPluginInjectedSessionEvent(event)) app.rememberPluginInject(id)
        else app.rememberRealActivity(id)
      }
      if (!isObject(event)) return
      if (event.type === 'turn/end') {
        const err = turnErrorOfSessionEvent(event)
        if (err !== null) {
          void app.handleManagerTurnError({ sessionId: id, ...err, source: 'turn/end' })
        } else if (isObject(event.data) && isObject(event.data.reason) && event.data.reason.kind !== 'error') {
          app.turnErrorTracker.noteSuccess(id)
        }
      }
    } catch { /* fail-soft */ }
  })
  app.registerCtxListener('agent/error', (payload) => {
    try {
      const err = turnErrorOfAgentError(payload)
      if (err === null) return
      void app.handleManagerTurnError({ ...err, source: 'agent/error' })
    } catch { /* fail-soft */ }
  })

  /**
   * 早期版本：链 resume 后**续跑**（board `chain.start` 与 `chainStarted` hook 共用）。
   *
   * 读链 + 当前 cursor 票快照 → `planChainContinuation` 决策：
   *  - 当前票 done ⇒ `flow.advance`（补推下一环；幂等，advanceChain 会校验 current/terminal）；
   *  - 当前票 queued ⇒ 起执行者（与 chainStarted 旧行为一致）；
   *  - 其它（running/needs_you/failed）或链终态 ⇒ 只 trace，等人工，不盲目推进。
   * 永不抛；返回 `{ok, action?, reason?, nextTicketId?}`。
   */
  async function continueChainAfterResume(workspace, chainId, options = {}) {
    try {
      const snapshot = await withState(workspace, (state) => {
        const chain = isNonEmptyString(chainId) && isObject(state.chains) ? state.chains[chainId] : undefined
        if (!isObject(chain)) return { chain: undefined, ticket: undefined }
        const ticketId = Array.isArray(chain.ticketIds) ? chain.ticketIds[Number.isInteger(chain.cursor) ? chain.cursor : 0] : undefined
        const ticket = isObject(state.tickets) && isNonEmptyString(ticketId) ? state.tickets[ticketId] : undefined
        return { chain: JSON.parse(JSON.stringify(chain)), ticket: isObject(ticket) ? JSON.parse(JSON.stringify(ticket)) : undefined }
      })
      const plan = app.planChainContinuation(snapshot.chain, snapshot.ticket)
      if (plan.action === 'none') {
        trace(`chain resume ${chainId}: ${plan.reason} ⇒ 不自动补推`)
        return { ok: true, action: 'none', reason: plan.reason }
      }
      // done 票 ⇒ 补推 advance（内部会做 paused 自动 resume+重试）
      if (plan.action === 'advance') {
        trace(`chain resume advance ${chainId}: current ticket ${snapshot.ticket.id} already done ⇒ 补推 advance（幂等）`)
        const next = await app.flow.advance({ workspace, ticket: snapshot.ticket })
        if (next === undefined) trace(`chain resume advance ${chainId}: 补推未产生下一环（ticket=${snapshot.ticket.id}）；请检查链状态/审阅记录`)
        return { ok: true, action: 'advance', reason: plan.reason, nextTicketId: next?.id }
      }
      // queued 票 ⇒ 起执行者（board 点击"继续"时没有 live 调用方 Agent，从 origin 主会话解析）
      const originSessionId = isNonEmptyString(snapshot.ticket.originSessionId) ? snapshot.ticket.originSessionId : ''
      const parentAgent = isObject(options.agent) ? options.agent : (originSessionId !== '' ? await app.resolveMainAgent(originSessionId) : undefined)
      if (parentAgent === undefined) {
        trace(`chain resume ${chainId}: start-worker skipped（no live parent agent for ${originSessionId || '??'}）`)
        return { ok: false, action: 'start-worker', reason: 'parent-agent-missing' }
      }
      await app.startWorker(workspace, snapshot.ticket, originSessionId, parentAgent)
      return { ok: true, action: 'start-worker', reason: plan.reason, ticketId: snapshot.ticket.id }
    } catch (error) {
      trace(`chain resume continuation failed ${chainId}: ${String(error)}`)
      return { ok: false, action: 'internal', reason: String(error) }
    }
  }

  /**
   * 早期环3：冻结报告回放执行体
   * （工厂 `createPauseReportReplayer`；resume 恢复 pausedFrom=running 且带冻结报告时调用）。
   */
  app.replayPausedReport = createPauseReportReplayer({
    withState,
    readState,
    handleReport: (input) => app.flow.handleReport(input),
    trace,
    now: () => new Date().toISOString(),
  })


  /**
   * Start the executor for one queued ticket (B: a subagent child of this Session).
   *
   * 早期版本b：`options.taskCard`（审阅打回指令整卡）/ `taskCardSuffix`
   * （下一环交接尾部）都走 `workers.start` 的任务卡通道；`forceNewSession` 用于"打回重试=新会话"。
   */
  // =========================================================================
  // 早期环3：统一暂停/恢复运行时探测
  //  - hasActiveWorkerOf：票是否「在飞」（running/needs_you + workerSessionId + worker 记录 running/idle；
  // 与派发判据同源 `workers.decideInFlightDispatch`）⇒ pause 只打 pauseRequested、不打断执行者；
  //  - isWorkerLiveOf：resume 后判断执行者是否仍存活（失联 ⇒ needs_you(reason=worker-lost)）。
  // =========================================================================
  function isLiveSession(sessionId) {
    try {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      return agents && typeof agents.get === 'function' ? agents.get(sessionId) !== undefined : false
    } catch {
      return false
    }
  }
  function hasActiveWorkerOf(ticket) {
    try {
      if (!isObject(ticket)) return false
      const record = workers.getWorker(ticket.id)
      const activeWorkspace = typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined
      const fallbackWorkspaceDir = typeof ticket.workspaceRoot === 'string' ? ticket.workspaceRoot : undefined
      const inWorkspace = isObject(record) && typeof activeWorkspace === 'string' && activeWorkspace !== ''
        ? workers.workerBelongsToWorkspace(record, activeWorkspace, { fallbackWorkspaceDir })
        : true
      return workers.decideInFlightDispatch({ ticket, record: inWorkspace ? record : undefined }).reuse === true
    } catch {
      return false
    }
  }
  function isWorkerLiveOf(ticket) {
    try {
      const direct = typeof ticket?.workerSessionId === 'string' ? ticket.workerSessionId.trim() : ''
      if (direct !== '') return app.isLiveSession(direct)
      const record = workers.getWorker(ticket?.id)
      const fromRecord = typeof record?.sessionId === 'string' ? record.sessionId : ''
      return fromRecord !== '' && app.isLiveSession(fromRecord)
    } catch {
      return false
    }
  }

  /** 延迟补派（幂等；避免并发风暴）。 */
  app.dispatchTimers = new Map()
  /** G-P1-4：卸载标记 —— dispose 后已排定的 drain 不再执行（不派发/不起会话）。 */
  app.dispatchDrainDisposed = false
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        dispatchDrainDisposed: app.dispatchDrainDisposed = true
        for (const timer of app.dispatchTimers.values()) {
          try { clearTimeout(timer) } catch { /* best-effort */ }
        }
        app.dispatchTimers.clear()
      })
    }
  } catch (error) {
    trace(`dispatch drain dispose effect register failed: ${String(error).slice(0, 120)}`)
  }
  function scheduleDispatchDrain(workspace) {
    if (app.dispatchDrainDisposed === true) return
    if (typeof workspace !== 'string' || workspace === '') return
    if (app.dispatchTimers.has(workspace)) return
    const timer = setTimeout(() => {
      app.dispatchTimers.delete(workspace)
      // G-P1-4：插件已卸载 ⇒ 丢弃本次补派（不写 state / 不启动 worker 会话）。
      if (app.dispatchDrainDisposed === true) return
      void app.drainDispatchQueue(workspace).catch(() => {})
    }, 1500)
    if (typeof timer.unref === 'function') timer.unref()
    app.dispatchTimers.set(workspace, timer)
  }

  /**
   * 早期环3：**派发结算边界**
   * —— 带 `pauseRequested` 且已无活跃执行者的 running 票 ⇒ 冻结为 paused(pausedFrom=running)；
   * 同时清掉 boot/残留请求。审计 `pause/applied`（source=dispatch-boundary）。永不抛。
   * @returns {Promise<object[]>} 冻结明细
   */
  async function freezePauseRequests(workspace) {
    try {
      if (typeof workspace !== 'string' || workspace === '') return []
      const at = new Date().toISOString()
      const frozen = await withState(workspace, (state) => {
        const out = []
        for (const row of Object.values(isObject(state.tickets) ? state.tickets : {})) {
          if (!isObject(row) || !pauseCore.hasPauseRequest(row)) continue
          if (statusNorm.fromTicketStatus(row.status) !== 'running') continue
          if (app.hasActiveWorkerOf(row) === true) continue
          const result = pauseCore.freezePauseRequestedTicket(state, row, {
            at,
            by: 'dispatch-boundary',
            reportedTo: 'progress',
            source: 'dispatch',
          })
          if (result.ok === true && result.frozen === true) out.push({ ticketId: row.id, from: result.from ?? 'running' })
        }
        return out
      })
      for (const row of frozen) {
        try {
          await appendEvent(workspace, {
            kind: 'pause/applied',
            objectType: 'ticket',
            objectId: row.ticketId,
            from: row.from,
            to: 'paused',
            reason: 'user',
            source: 'dispatch-boundary',
            at,
          })
        } catch { /* 审计 best-effort */ }
      }
      if (frozen.length > 0) trace(`pause freeze at dispatch boundary: ${frozen.map((row) => row.ticketId).join(',')}`)
      return frozen
    } catch (error) {
      trace(`pause freeze (dispatch boundary) failed: ${String(error)}`)
      return []
    }
  }

  /**
   * 早期版本：槽位释放后补派 queued 票（幂等；链 paused/无 parent agent 则跳过）。
   * 早期版本 A⑤：计槽同 `startWorker` 口径 —— 只算**本工作区**
   * running worker（他区 godot worker 不再占用本区槽位 / 误触发 defer）。
   * 早期环3：先跑暂停边界冻结；**paused 票/链一律跳过**（design-card §C.4-3：暂停期不派新执行者）。
   */
  async function drainDispatchQueue(workspace) {
    try {
      await app.freezePauseRequests(workspace)
      const state = await readState(workspace)
      const runtime = await app.effectiveRuntimeConfig(workspace)
      const workspaceOfTicket = (ticketId) => {
        try {
          const row = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
          return typeof row?.workspaceRoot === 'string' && row.workspaceRoot !== '' ? row.workspaceRoot : undefined
        } catch {
          return undefined
        }
      }
      // 早期版本 B10 [E2/E6｜A2 接线补差单 §1.4]：**逐票**按自身会话判定（旧「工作区全局 running 一次性
      // break」会让「A 会话满」阻塞「B 会话可派」，与 E6 每会话互不阻塞冲突）；平台容量满 ⇒ 本轮 break；
      // 该会话满 ⇒ 跳过本票 continue；每票重算快照（计数/判定纯函数单一来源 = host/concurrency.js）。
      const platformCapacity = app.platformCapacityOf()
      const countedSnapshot = () => {
        try {
          return countRunningWorkersByParent(workers.listWorkers(), {
            tickets: isObject(state?.tickets) ? state.tickets : {},
            maxConcurrentPerLead: runtime.maxConcurrentPerLead,
            workspace,
            workspaceOfTicket,
            belongsToWorkspace: workers.workerBelongsToWorkspace,
          })
        } catch { return null }
      }
      const queued = Object.values(state?.tickets ?? {}).filter((row) => row && statusNorm.fromTicketStatus(row.status) === 'queued' && row.route === 'executor')
      for (const ticket of queued) {
        if (statusNorm.fromTicketStatus(ticket.status) === 'paused') continue
        const chain = typeof ticket.chainId === 'string' ? state?.chains?.[ticket.chainId] : undefined
        if (chain && statusNorm.fromChainStatus(chain.status) === 'paused') continue
        // 早期版本 R5：终态链（done/stopped）残留 queued 票**不再补派**（drain 闸；与
        // startWorkerInner 单漏斗门禁同源，双保险防「停链 ↔ 槽位释放」竞态）。
        if (isObject(chain) && chains.dispatchChainGateVerdictOf(chain).ok !== true) continue
        // G2b-2（P0-1）：per-chain rotate hold 同源闸（与 startWorkerInner 单漏斗共用 `perChainRotateHoldOf`；
        // drain 旧实现不过 rotation ⇒ 会绕过环边界 hold 重新派发下一环）。只跳过本票，⛔ 不改票/链状态、⛔ 不 failed。
        {
          let rotateGate
          try {
      const rotation = await app.readManagerRotationMode(workspace)
            if (managerRotation.isPerChainRotation(rotation)) {
              const cursor = Number.isInteger(chain?.cursor) ? chain.cursor : 0
              const ids = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
              const prevId = cursor > 0 && typeof ids[cursor - 1] === 'string' ? ids[cursor - 1] : ''
              const prevTicket = prevId !== '' && isObject(state?.tickets) ? state.tickets[prevId] : undefined
              rotateGate = await perChainRotateHoldOf(workspace, chain, prevTicket, ticket.id)
            }
          } catch { rotateGate = undefined }
          if (rotateGate?.applies === true && rotateGate.ok === false) {
            trace(`dispatch drain skipped ${ticket.id}: per-chain rotate hold (ring=${rotateGate.ring}, ratio=${rotateGate.ratio})`)
            continue
          }
        }
        // B1（T-20261207-706）：与 `startWorkerInner` 共用**同一 B 解析**（⛔ 第二套）；B 命中 ⇒ 按当前环总管
        // 分组计并发，未命中 ⇒ 沿用既有 A 分组键（逐字不变）。失败 = undefined（走 A 分组，不阻断补派）。
        let drainRingParent
        try {
          drainRingParent = await app.resolveRingDispatchParentOf({ workspace, ticket, chain })
        } catch { drainRingParent = undefined }
        const counted = countedSnapshot()
        if (counted !== null) {
          const gate = evaluateDispatchGate({
            runningBySession: counted.runningBySession,
            totalRunning: counted.totalRunning,
            sessionId: isObject(drainRingParent?.agent) ? drainRingParent.sessionId : parentSessionIdOfTicket(ticket).sessionId,
            maxConcurrentPerLead: runtime.maxConcurrentPerLead,
            platformCapacity,
          })
          if (gate.defer) {
            if (gate.reason === 'platform-capacity') break   // 平台容量满 ⇒ 本轮不再补派（全局等待）
            continue                                         // 该会话满 ⇒ 跳过本票，其它会话照常补派（互不阻塞）
          }
        }
        const originSessionId = typeof ticket.originSessionId === 'string' ? ticket.originSessionId : ''
        // 早期环6 A4：parent 缺失不再直接跳过（旧 `if (!parentAgent) continue` 会让 queued 票
        // 永远卡住）——真正解析交给 startWorkerInner 的持久化 parent/origin 回退候选（失败有界重试）。
        const parentAgent = originSessionId !== '' ? await app.resolveMainAgent(originSessionId) : undefined
        const started = await app.startWorker(workspace, ticket, originSessionId, parentAgent, {})
        // 竞态：本票被其他路径 defer ⇒ 继续尝试后续票（每票独立判定，queued 列表有界 ⇒ 无风暴）。
        if (started?.deferred === true) continue
      }
    } catch (error) {
      trace(`dispatch drain failed: ${String(error)}`)
    }
  }

  /**
   * dev59 C5：并发 deferred 可见化处理器
   * （写 `ticket.queuedReason='concurrency-deferred'` + 事件 + 通知秘书；drain 触发点见下方接线）。
   */
  app.recordDispatchDeferred = createDispatchDeferHandler({ withState, appendEvent, notice: app.notice, trace })

  /**
   * 早期版本 B7 [E5]：**显式人工 retry 的计数预算重置**（事务内清 `ticket.flow.dispatchRetry`）。
   * 触发面只有 `ticketRetried` hook（`superagent_ticket_retry` 显式事件；⛔ 自动 drain/capped 不清）。
   * 派发成功路径另有既有清理（startWorkerInner 成功事务 `delete live.flow.dispatchRetry`）⇒ 恢复语义成立。
   */
  async function resetDispatchRetryForTicket(workspace, ticketId) {
    const id = statusNorm.textOf(ticketId)
    if (typeof workspace !== 'string' || workspace === '' || id === '') return false
    try {
      const cleared = await withState(workspace, (state) => {
        const live = tickets.getTicket(state, id)
        if (!isObject(live)) return false
        const changed = clearDispatchRetryOf(live)
        if (changed === true) live.updatedAt = new Date().toISOString()
        return changed
      })
      if (cleared === true) trace(`dispatch retry budget reset ${id} (explicit manual retry)`)
      return cleared === true
    } catch (error) {
      trace(`dispatch retry budget reset failed ${id}: ${String(error)}`)
      return false
    }
  }

  /**
   * 早期版本 B7 [E5]：两个派发失败分支共用的统一失败累加/单次告警执行体
   * （模块级工厂 `createDispatchFailureHandler`；依赖全部注入，见其文档）。
   */
  app.handleDispatchFailure = createDispatchFailureHandler({
    withState,
    getTicket: (state, ticketId) => tickets.getTicket(state, ticketId),
    appendEvent,
    reportFailure: (input) => app.flow.reportFailure(input),
    scheduleDispatchDrain: (ws) => app.scheduleDispatchDrain(ws),
    trace,
    now: () => new Date().toISOString(),
  })


  /**
   * 早期版本 / 0.6.34 Ring1 A③：同票派发**单飞**。
   * 并发两次 `startWorker`（deferred+queued 竞态 / stop→retry 竞态 / 重复补派）只执行一次内部派发，
   * 后来者 await 同一个 promise ⇒ 只会建 1 个执行者会话（旧实现只有异步窗口末端的 registry 幂等，
   * 可双建）。key = `workspaceKey|ticketId`；promise 落定后自动清理（下次 retry 正常重新派发）。
   */
  app.startWorkerSingleFlight = workers.createSingleFlight()

  /**
   * 派发执行者（入口）：先单飞，再进内部实现。
   * @returns {Promise<object|undefined>} 同 `startWorkerInner`；同票并发 ⇒ 共享同一结果
   */
  function startWorker(workspace, ticket, originSessionId, parentAgent, options = {}) {
    if (!ticket || ticket.route === 'self') return Promise.resolve(undefined)
    const ticketId = typeof ticket.id === 'string' ? ticket.id : ''
    if (ticketId === '') return app.startWorkerInner(workspace, ticket, originSessionId, parentAgent, options)
    const key = `${workspaceKeyOf(workspace)}|${ticketId}`
    return app.startWorkerSingleFlight.run(key, () => app.startWorkerInner(workspace, ticket, originSessionId, parentAgent, options))
  }

  /**
   * 早期环6 A4  / 早期环1 G1：执行者**真启动探测**（live 会话 + 会话活动时间）。
   * - `agents` 服务不可用 ⇒ `live:undefined` ⇒ verifyWorkerStartOf 返回 `unknown`（如实标未知，不伪造成功）；
   * - 会话不可解析 ⇒ `live:false`（幻影：账本 running 但无活会话）；
   * - 活动时间（session.header.updatedAt/lastActivityAt）可判定时比较是否前进（projcache 停住 = 幻影同族）。
   * @param {string} sessionId
   * @returns {Promise<{live:boolean|null, activityAt:string|null}>}
   */
  async function probeWorkerSessionActivity(sessionId) {
    const id = statusNorm.textOf(sessionId)
    let live
    let activityAt
    try {
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      if (agents !== undefined && agents !== null && typeof agents.get === 'function') {
        const agent = agents.get(id)
        live = agent !== undefined && agent !== null
        const header = agent?.session?.header
        if (typeof header?.updatedAt === 'string' && header.updatedAt !== '') activityAt = header.updatedAt
        else if (typeof header?.lastActivityAt === 'string' && header.lastActivityAt !== '') activityAt = header.lastActivityAt
      }
    } catch {
      live = undefined
    }
    return { live, activityAt: activityAt ?? null }
  }

  /**
   * 派发路径真启动校验（宿主 started.ok 后；previousActivityAt 取派发时持久化记录）。
   * @param {{ticket?:object, started?:object, dispatchedAt?:string}} input
   * @returns {Promise<{verified:'true'|'false'|'unknown', live:boolean|null, activityMoved:boolean|null, code:string, at:string|null, previousAt:string|null}>}
   */
  async function verifyWorkerStartForDispatch(input = {}) {
    const i = isObject(input) ? input : {}
    const started = isObject(i.started) ? i.started : {}
    const probe = await app.probeWorkerSessionActivity(statusNorm.textOf(started.sessionId))
    const previousActivityAt = statusNorm.textOf(i.ticket?.flow?.dispatchResolve?.previousLastActivityAt)
    return workers.verifyWorkerStartOf({
      started,
      live: probe.live,
      activityAt: probe.activityAt ?? '',
      previousActivityAt,
      startedAt: statusNorm.textOf(i.dispatchedAt),
    })
  }

  /**
   * 早期环1 G1：**resume wake 路径**真启动校验 —— wake 注入成功只代表
   * 消息被 live 会话接收，必须再用「live + 会话活动时间前进」判定真启动后才允许回写 running。
   * 判据：`activityAt > previousActivityAt`（previousActivityAt=暂停登记时刻；无登记时刻 ⇒ 退化为
   * `activityAt ≥ resumeAt-1s` 边界，与派发校验门同口径）；探测不可用 ⇒ `unknown`（如实标未知）。
   * @param {{ticket?:object, sessionId?:string, at?:string, previousActivityAt?:string}} input
   * @returns {Promise<{verified:'true'|'false'|'unknown', live:boolean|null, activityMoved:boolean|null, code:string, at:string|null, previousAt:string|null}>}
   */
  async function verifyWorkerStartForWake(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = statusNorm.textOf(i.sessionId)
    const probe = await app.probeWorkerSessionActivity(sessionId)
    const previousActivityAt = statusNorm.textOf(i.previousActivityAt)
      || statusNorm.textOf(i.ticket?.flow?.lastStartVerify?.activityAt)
    return workers.verifyWorkerStartOf({
      started: { ok: true, sessionId },
      live: probe.live,
      activityAt: probe.activityAt ?? '',
      previousActivityAt,
      startedAt: statusNorm.textOf(i.at),
    })
  }

  async function startWorkerInner(workspace, ticket, originSessionId, parentAgent, options = {}) {
    if (!ticket || ticket.route === 'self') return undefined
    if (typeof workspace === 'string' && workspace !== '') app.workspaceResolver.setWorkspace(workspace)
    // 早期版本 B7 [E5]：**人工 retry = 显式事件** ⇒ 计数预算重置（清 `flow.dispatchRetry`；⛔ 自动 drain/capped 不清）。
    // `ticketRetried` hook 显式传 options.resetDispatchRetry=true（先清后派，保证本次失败从 attempts=1 重新计）。
    if (options.resetDispatchRetry === true) {
      try { await app.resetDispatchRetryForTicket(workspace, ticket.id) } catch { /* trace 在 helper 内 */ }
    }
    // 早期环6 A4：parent 缺失（drain/resume/settle 等**纯后台上下文**）不再
    // 直接 `parent-agent-missing` 卡住：按「持久化 parent → originSessionId → 票 origin」候选逐个解析；
    // 全失败才返回 parent-agent-missing，并落 `ticket.flow.dispatchRetry` + 有界自动 drain 重试（可见可核）。
    // 早期版本 B7 [E5]：候选循环追加「账本用户侧 origin」+「root/lead 校验型解析（idle/冷 root 亦可用 session
    // 日志 header 证据）」两档（见 resolveDispatchParentFallback）；失败改走统一 cap/单次告警执行体。
    let liveState
    try { liveState = await readState(workspace) } catch (error) {
      // 早期版本 / v1 兼容退役 R2：派发读账本失败不得静默按旧票继续（schema 闸 ⇒ 上抛结构化错误）。
      if (isSchemaVersionGateError(error)) throw error
      liveState = undefined
    }
    const liveTicketOf = (ticketId) => (isObject(liveState?.tickets) ? liveState.tickets[ticketId] : undefined)
    let effectiveParentAgent = parentAgent
    let parentRecovery = null
    let parentCandidatesTried = []
    // B1（T-20261207-706）：执行者 parent 改「当前环总管」（读平台 maxDepth；默认 B，<2/读不到/未就绪 ⇒ A）。
    // 必须在 A parent 恢复（下方 `if (!isObject(effectiveParentAgent))`）**之前**：B 命中时 effectiveParentAgent
    // 已是 live 总管 agent，A 恢复自然跳过（否则 A 恢复失败会在 parent-unresolved 早退，B 永远到不了）。
    // ⛔ 新事件 kind / state 字段：B 命中只写既有 `dispatchResolve.parentSessionId/parentSource` + trace；
    // A 路径（B 未命中）逐字不变。
    const ringParentTicket = liveTicketOf(ticket.id) ?? ticket
    const ringParentChainId = isObject(ringParentTicket) && isNonEmptyString(ringParentTicket.chainId) ? ringParentTicket.chainId.trim() : ''
    const ringParentChain = ringParentChainId !== '' && isObject(liveState?.chains) ? liveState.chains[ringParentChainId] : undefined
    // 2026-12-07（authz 记录批 R4 / lead D4）：执行者卡「授权等级 + 仍要问」——按 chain.scopeId 绑定 item
    // （item.chainId=chain.id）解析；无链/无 item/缺或非法 authz ⇒ ''（旧卡逐字不变）；fail-soft，⛔ 不阻断派单。
    let workerAuthzLine = ''
    try { workerAuthzLine = scopes.authzLineForChainOf(liveState, ringParentChain) } catch { workerAuthzLine = '' }
    let ringDispatchParent
    try {
      ringDispatchParent = await app.resolveRingDispatchParentOf({ workspace, ticket: ringParentTicket, chain: ringParentChain })
    } catch (error) {
      ringDispatchParent = undefined
      trace(`worker parent: ${ticket.id} manager-ring resolve failed: ${String(error).slice(0, 160)}`)
    }
    if (isObject(ringDispatchParent?.agent)) {
      effectiveParentAgent = ringDispatchParent.agent
    } else if (isObject(ringDispatchParent) && ringDispatchParent.attempted === true) {
      // fail-safe 可见性：只 trace（⛔ 新事件 kind）；A 路径随后的既有 trace 仍会输出最终 parent。
      trace(`worker parent: ${ticket.id} manager-ring fallback ⇒ A reason=${statusNorm.textOf(ringDispatchParent.reason) || 'unknown'}${ringDispatchParent.maxDepth === undefined ? '' : ` maxDepth=${ringDispatchParent.maxDepth}`}`)
    }
    if (!isObject(effectiveParentAgent)) {
      const liveForParent = liveTicketOf(ticket.id) ?? ticket
      const liveChain = isNonEmptyString(liveForParent?.chainId) && isObject(liveState?.chains)
        ? liveState.chains[liveForParent.chainId]
        : undefined
      const fallback = await resolveDispatchParentFallback({
        workspace,
        ticket: liveForParent,
        chain: liveChain,
        tickets: isObject(liveState?.tickets) ? liveState.tickets : undefined,
        state: liveState,
        originSessionId,
        resolveAgent: app.resolveMainAgent,
        // R1（T-20261205-676）：⛔ 删除工作区级 lead / 多 root 兜底；只走显式候选（chain owner/票 origin/排链工单）。
        // F10 R2：归档排除 + 活跃 root 兜底（口径单一来源：workspace-registry + liveRootSessionsOf；
        // ⛔ 不在此内联第二套归档/root 判定；缺省不可得 ⇒ 旧行为）。
        archivedSessionIds: () => app.archivedSessionIdsOf(),
        liveRoots: () => {
          try {
            const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
            if (agents === null || agents === undefined || typeof agents.list !== 'function') return undefined
            const listed = agents.list()
            if (Array.isArray(listed) !== true) return undefined
            return liveRootSessionsOf({
              agents: listed,
              workspace: typeof workspace === 'string' ? workspace : '',
              excludedSessionIds: app.archivedSessionIdsOf(),
            })
          } catch {
            return undefined
          }
        },
        trace,
      })
      parentCandidatesTried = Array.isArray(fallback?.candidatesTried) ? fallback.candidatesTried : []
      if (isObject(fallback?.agent) && fallback?.ok === true) {
        effectiveParentAgent = fallback.agent
        parentRecovery = {
          via: fallback.via,
          sessionId: fallback.sessionId,
          fallbackKind: fallback.fallbackKind,
          resolverSource: fallback.resolverSource,
          attribution: fallback.attribution,
        }
      } else {
        const retryAt = new Date().toISOString()
        const chainIdOfTicket = isNonEmptyString(liveForParent?.chainId) ? liveForParent.chainId : ''
        // lead steer #2：多 root 且无可归因 ⇒ 可见失败 `cross-session-parent`（⛔ 不跨会话兜底）。
        // F10 R2：归档父会话 ⇒ 可见码 `parent-archived`（候选行带 `archived`），恢复建议=
        // handover/recoverSessionId（`buildDispatchRetryNextAction` 同码分支）。
        const parentFailureCode = fallback?.code === 'cross-session-parent'
          ? 'cross-session-parent'
          : (fallback?.code === 'parent-archived' ? 'parent-archived' : 'parent-agent-missing')
        const parentFailureMessage = parentFailureCode === 'cross-session-parent'
          ? `派发 ${ticket.id} 拿不到 live parent；root/秘书回退被归属门拦截（多 root 且无可归因 ⇒ cross-session-parent，⛔ 不跨会话兜底）`
          : (parentFailureCode === 'parent-archived'
            ? `派发 ${ticket.id} 拿不到 live parent：发起/归属会话已归档（候选 ${parentCandidatesTried.length} 个；恢复=superagent_handover 接管或 recoverSessionId）`
            : `派发 ${ticket.id} 拿不到 live parent（候选 ${parentCandidatesTried.length} 个均不可解析）`)
        // 早期版本 B7 [E5]：统一失败执行体 —— capped 轮零写/零事件/零上报/不排 drain；首次耗尽单次告警 + nextAction。
        const failure = await app.handleDispatchFailure({
          workspace,
          ticket: liveForParent,
          ticketId: ticket.id,
          chainId: chainIdOfTicket,
          code: parentFailureCode,
          branch: 'dispatch-parent-unresolved',
          originSessionId: statusNorm.textOf(originSessionId) || statusNorm.textOf(liveForParent?.originSessionId),
          candidatesTried: parentCandidatesTried,
          queuedReason: 'parent-agent-missing',
          message: parentFailureMessage,
          stateUpdated: true,
          at: retryAt,
        })
        // 早期版本 B11/E9 [§0b-2 R7-④｜B7 遗留项]：`cross-session-parent` 可见失败**补同通道持久化**——
        // `chain/worker-start-skipped` 事件（既有 kind）+ 票/链 `wakeBlocked`（与 per-ticket starter
        // 同字段口径；`persistWorkerStartSkipped` 单一来源）。**仅首次耗尽（alertOnce）写一次** ⇒ 幂等、
        // 不刷屏；capped 轮零写（与 B7 retry/告警语义一致，⛔ 不改其计数/告警）。
        if (parentFailureCode === 'cross-session-parent' && failure.alertOnce === true) {
          const persisted = await persistWorkerStartSkipped({
            workspace,
            ticketId: ticket.id,
            chainId: chainIdOfTicket,
            code: parentFailureCode,
            at: retryAt,
            attempts: failure.attempt,
            attemptCodes: [{ attempt: Number.isInteger(failure.attempt) ? failure.attempt : 1, code: parentFailureCode }],
            candidatesTried: parentCandidatesTried,
            attributionBlocked: true,
            ...(isObject(fallback) && fallback.ambiguous === true ? { ambiguous: true } : {}),
            appendEvent,
            withState,
            trace,
          })
          trace(`worker start parent-blocked ${ticket.id}: wakeBlocked=${persisted.wakeBlocked} event=${persisted.eventEmitted}（多 root 无归属 ⇒ 可见失败，⛔ 不跨会话兜底）`)
        }
        trace(`worker start parent-unresolved ${ticket.id}: code=${parentFailureCode} candidates=${parentCandidatesTried.length} attempt=${failure.attempt ?? '?'}/${failure.maxAttempts ?? '?'}${failure.capped === true ? ' capped(绝对上限：不再自动重试/不再上报)' : (failure.exhausted === true ? ' exhausted(单次告警+nextAction)' : (failure.scheduled === true ? ' retry-scheduled' : ''))}`)
        return {
          ok: false,
          code: parentFailureCode,
          message: failure.exhausted === true
            ? `${parentFailureMessage}；自动重试${failure.capped === true ? '已达绝对上限（不再自动重试）' : '已耗尽'}（${failure.attempt ?? '?'}/${failure.maxAttempts ?? '?'}）——按 nextAction 人工恢复`
            : parentFailureMessage,
          ...(failure.exhausted === true ? { retryExhausted: true } : { retryScheduled: failure.scheduled === true }),
          ...(failure.capped === true ? { retryCapped: true } : {}),
          ...(isObject(failure.nextAction) ? { nextAction: failure.nextAction } : {}),
          retryAttempt: failure.attempt ?? null,
        }
      }
      try {
        await appendEvent(workspace, {
          kind: DISPATCH_PARENT_RECOVERED_EVENT,
          ticketId: ticket.id,
          ...(isNonEmptyString(liveForParent?.chainId) ? { chainId: liveForParent.chainId } : {}),
          via: parentRecovery.via,
          // 早期版本 B7 [E5]：复用既有事件 kind，只增字段（resolvedParentSessionId/resolverSource/fallbackKind/
          // attribution）。attribution 供 B11/E9 收紧归属时继续消费（⛔ 本环不做 owner 校验/ambiguous）。
          ...(statusNorm.textOf(parentRecovery.sessionId) === '' ? {} : { resolvedParentSessionId: statusNorm.textOf(parentRecovery.sessionId) }),
          ...(statusNorm.textOf(parentRecovery.resolverSource) === '' ? {} : { resolverSource: statusNorm.textOf(parentRecovery.resolverSource) }),
          ...(statusNorm.textOf(parentRecovery.fallbackKind) === '' ? {} : { fallbackKind: statusNorm.textOf(parentRecovery.fallbackKind) }),
          ...(statusNorm.textOf(parentRecovery.attribution) === '' ? {} : { attribution: statusNorm.textOf(parentRecovery.attribution) }),
          originSessionId: statusNorm.textOf(originSessionId) || null,
          at: new Date().toISOString(),
        })
      } catch { /* 审计 best-effort */ }
      trace(`worker start parent recovered ${ticket.id}: via=${parentRecovery.via} fallbackKind=${parentRecovery.fallbackKind ?? '-'} resolved=${statusNorm.textOf(parentRecovery.sessionId) || '-'}`)
    }
    // 早期版本 A③：同票在途判据（顺序闸，覆盖单飞窗口外的重复调用）。
    // state 票 status∈{running,needs_you} + workerSessionId 非空 + 对应 worker 记录 status∈{running,idle}
    // ⇒ 复用已有执行者：`{ok:true, reused:true, skipped:'in-flight'}`（**不建会话、不追加 attempts、不动账本**）。
    // 只认本工作区的 worker 记录（registry 是进程级全局 Map；防同票号跨区串用）。
    const workerRecordOf = (ticketId) => {
      const record = workers.getWorker(ticketId)
      if (!isObject(record)) return undefined
      const fallbackWorkspaceDir = typeof ticket.workspaceRoot === 'string' ? ticket.workspaceRoot : undefined
      return workers.workerBelongsToWorkspace(record, workspace, { fallbackWorkspaceDir }) ? record : undefined
    }
    const inFlight = workers.decideInFlightDispatch({ ticket: liveTicketOf(ticket.id), record: workerRecordOf(ticket.id) })
    const dispatchLive = liveTicketOf(ticket.id)
    const dispatchChainId = isObject(dispatchLive) && typeof dispatchLive.chainId === 'string' ? dispatchLive.chainId : ''
    const dispatchChain = dispatchChainId !== '' && isObject(liveState?.chains) ? liveState.chains[dispatchChainId] : undefined
    // 早期环3：**暂停票/暂停链不得被 dispatch 误唤醒**
    // （retry/补派/看板继续等任意入口都经本函数 ⇒ 在这里统一拦截；resume 恢复后状态不再是 paused 自然放行）。
    if (isObject(dispatchLive)) {
      if (statusNorm.fromTicketStatus(dispatchLive.status) === 'paused') {
        trace(`worker start skipped ${ticket.id}: ticket-paused`)
        return { ok: false, code: 'ticket-paused', message: `工单 ${ticket.id} 已暂停；恢复用 superagent_resume 后再派发` }
      }
      if (isObject(dispatchChain) && statusNorm.fromChainStatus(dispatchChain.status) === 'paused') {
        trace(`worker start skipped ${ticket.id}: chain-paused (${dispatchChainId})`)
        return { ok: false, code: 'chain-paused', paused: true, message: `链 ${dispatchChainId} 已暂停；恢复用 superagent_resume/chain_start 后再派发` }
      }
    }
    // 早期版本 R5：**终态链拒绝派发**（dispatcher 单漏斗；真机 C-030
    // 停链后 T-124 仍被 drain 派发 / C-029 T-126 queued 残留）。chain_stop 已级联收口未执行票
    // （host/chain.js#stopChain），此处再兜住「停链与槽位释放竞态」：终态链票一律不起执行者。
    {
      const chainGate = chains.dispatchChainGateVerdictOf(dispatchChain)
      if (chainGate.ok !== true) {
        trace(`worker start rejected ${ticket.id}: ${chainGate.code} (${chainGate.status})`)
        return { ok: false, code: chainGate.code, dispatched: false, chainStatus: chainGate.status, message: chainGate.message }
      }
    }
    if (inFlight.reuse === true) {
      // 早期版本 R5：复用派发**也要让 attempts 增长**（看板尝试数/
      // restart-recovery 最近 worker/cost 汇总/I1 键连带口径）。复用=一次真实派发动作但沿用既有
      // 执行者会话（不建新会话）；追加 `reused:true` 行，不覆盖 flow.dispatchedAt（在飞 worker 的
      // 启动自查起点不能被重复派发重置）。
      let reuseAttempts = null
      try {
        reuseAttempts = await withState(workspace, (state) => {
          const live = tickets.getTicket(state, ticket.id)
          if (!isObject(live)) return null
          const planned = workers.planReusedDispatchAttempt({ attempts: live.attempts, inFlight, at: new Date().toISOString() })
          live.attempts = planned.attempts
          live.updatedAt = new Date().toISOString()
          return planned
        })
      } catch { reuseAttempts = null }
      trace(`worker start skipped ${ticket.id}: in-flight (session=${inFlight.sessionId ?? '?'}) ⇒ reused（不建新会话；attempts 追加${isObject(reuseAttempts) ? '成功' : '失败'}）`)
      return {
        ok: true, reused: true, skipped: 'in-flight', ticketId: ticket.id, sessionId: inFlight.sessionId, reason: inFlight.reason,
        attemptsAppended: isObject(reuseAttempts),
        ...(isObject(reuseAttempts) ? { attempt: reuseAttempts.entry } : {}),
      }
    }
    // 早期环4：**pending-audit 冻结新派发/新环**（只冻结新派发，不打断在飞）——
    // 暂停审核裁决前：queued 票/补派/drain/retry 一律不新起执行者（在飞复用已在上面返回，报告/审阅不受影响）；
    // approve ⇒ 走既有 applied 路径（paused 判据接管）；reject/timeout ⇒ 清标记自然放行。
    if (isObject(dispatchLive)) {
      const auditBlock = pauseAudit.dispatchAuditBlockOf(liveState, { ticket: dispatchLive, chain: dispatchChain })
      if (auditBlock !== undefined) {
        trace(`worker start skipped ${ticket.id}: ${auditBlock.code} (audit=${auditBlock.auditId})`)
        return {
          ok: false,
          code: auditBlock.code,
          auditPending: true,
          auditId: auditBlock.auditId,
          auditScope: auditBlock.scope,
          message: auditBlock.message,
        }
      }
    }
    // 早期版本 R5：**per-ticket 环总管未注册 ⇒ 保持 queued 不派发**
    // （真机 C-031 R1 票 22:51:42 派发 vs managers-set 22:52:08；drain/created/chain_start 全入口
    // 都经本漏斗）。注册后 handleChainManagersSet 补派 ⇒ 恢复正常；不是 failed、不告警。
    {
      let rotation = managerRotation.DEFAULT_MANAGER_ROTATION
      try { rotation = await app.readManagerRotationMode(workspace) } catch { rotation = managerRotation.DEFAULT_MANAGER_ROTATION }
      const managerGate = ringManagerDispatchGateOf({ chain: dispatchChain, rotation, ticketId: ticket.id })
      if (managerGate.ok !== true) {
        const queuedReason = managerGate.queuedReason ?? PER_TICKET_QUEUE_REASONS.managerUnregistered
        const at = new Date().toISOString()
        try {
          await withState(workspace, (state) => {
            const live = tickets.getTicket(state, ticket.id)
            if (!isObject(live)) return false
            if (statusNorm.fromTicketStatus(live.status) !== 'queued') return false
            live.queuedReason = queuedReason
            live.queuedAt = at
            live.updatedAt = at
            return true
          })
        } catch { /* fail-soft：queued 标记失败不阻断主流程 */ }
        try {
          await appendEvent(workspace, {
            kind: 'dispatch/deferred',
            reason: 'manager-pending',
            queuedReason,
            ticketId: ticket.id,
            chainId: dispatchChainId || null,
            ring: Number.isInteger(managerGate.ring) ? managerGate.ring : null,
            at,
          })
        } catch { /* 审计 best-effort */ }
        trace(`worker start deferred ${ticket.id}: per-ticket ring manager pending (ring=${managerGate.ring}, queuedReason=${queuedReason})`)
        return { ok: true, deferred: true, reason: 'manager-pending', queuedReason, ring: managerGate.ring, ticketId: ticket.id }
      }
    }
    // G2b-2（ring-plan §R4.2-3 / G1 §13.1 P0-1）：**per-chain 待注册闸**（环边界 rotate ⇒ 该环无新总管注册 ⇒ 不派）。
    // 与 `drainDispatchQueue` 共用 `perChainRotateHoldOf`（同一判据）⇒ hold 不会被 drain / retry / chain_start 绕过。
    {
      let rotateGate
      try {
      const rotation = await app.readManagerRotationMode(workspace)
        if (managerRotation.isPerChainRotation(rotation)) {
          const cursor = Number.isInteger(dispatchChain?.cursor) ? dispatchChain.cursor : 0
          const ids = Array.isArray(dispatchChain?.ticketIds) ? dispatchChain.ticketIds : []
          const prevId = cursor > 0 && typeof ids[cursor - 1] === 'string' ? ids[cursor - 1] : ''
          const prevTicket = prevId !== '' && isObject(liveState?.tickets) ? liveState.tickets[prevId] : undefined
          rotateGate = await perChainRotateHoldOf(workspace, dispatchChain, prevTicket, ticket.id)
        }
      } catch { rotateGate = undefined }
      if (rotateGate?.applies === true && rotateGate.ok === false) {
        const queuedReason = rotateGate.queuedReason ?? PER_TICKET_QUEUE_REASONS.managerUnregistered
        const at = new Date().toISOString()
        try {
          await withState(workspace, (state) => {
            const live = tickets.getTicket(state, ticket.id)
            if (!isObject(live)) return false
            if (statusNorm.fromTicketStatus(live.status) !== 'queued') return false
            live.queuedReason = queuedReason
            live.queuedAt = at
            live.updatedAt = at
            return true
          })
        } catch { /* fail-soft：queued 标记失败不阻断主流程 */ }
        try {
          await appendEvent(workspace, {
            kind: 'dispatch/deferred',
            reason: 'manager-rotate-hold',
            queuedReason,
            ticketId: ticket.id,
            chainId: dispatchChainId || null,
            ring: rotateGate.ring,
            at,
          })
        } catch { /* 审计 best-effort（既有 kind） */ }
        trace(`worker start deferred ${ticket.id}: per-chain rotate hold (ring=${rotateGate.ring}, ratio=${rotateGate.ratio}, queuedReason=${queuedReason})`)
        return { ok: true, deferred: true, reason: 'manager-rotate-hold', queuedReason, ring: rotateGate.ring, ticketId: ticket.id }
      }
    }
    // dev82 B10 [E2/E6｜A2 接线补差单 §1.3]：并发主闸 = **每会话** `maxConcurrentPerLead`（默认 8，设置 API
    // 可调 1–8，写后下一次派发即生效）+ **全局闸 = 平台** `maxActiveSubagents` 物理天花板（值来自平台，插件
    // 不额外封顶，读不到 ⇒ 不造上限）。计数/判定纯函数单一来源 = `host/concurrency.js`（⛔ 不在此内联第二份）。
    // A⑤ 跨工作区口径沿用（F-C-20261115-012-4）：只算**本工作区** running worker（注入
    // `workers.workerBelongsToWorkspace`，他区 worker 不占本区额度；无法判定归属 ⇒ 不计入）。
    const runtime = await app.effectiveRuntimeConfig(workspace)
    const workspaceOfTicket = (ticketId) => {
      const row = liveTicketOf(ticketId)
      if (typeof row?.workspaceRoot === 'string' && row.workspaceRoot !== '') return row.workspaceRoot
      if (ticketId === ticket.id && typeof ticket.workspaceRoot === 'string' && ticket.workspaceRoot !== '') return ticket.workspaceRoot
      return undefined
    }
    let dispatchGate = null
    try {
      const counted = countRunningWorkersByParent(workers.listWorkers(), {
        tickets: isObject(liveState?.tickets) ? liveState.tickets : {},
        maxConcurrentPerLead: runtime.maxConcurrentPerLead,
        workspace,
        workspaceOfTicket,
        belongsToWorkspace: workers.workerBelongsToWorkspace,
      })
      // A2 §5 风险 2：`liveState` 可能是旧快照 ⇒ 本票分组键用 `liveTicketOf` 最新快照解析（回退入参票）。
      // B1：B 命中 ⇒ 按**当前环总管** session 分组（授权 §三「每会话限额从秘书会话移到总管会话」；
      // 平台 `maxActiveSubagents` 全局天花板不变）；B 未命中 ⇒ 沿用既有 A 分组键（逐字不变）。
      dispatchGate = evaluateDispatchGate({
        runningBySession: counted.runningBySession,
        totalRunning: counted.totalRunning,
        sessionId: isObject(ringDispatchParent?.agent) ? ringDispatchParent.sessionId : parentSessionIdOfTicket(liveTicketOf(ticket.id) ?? ticket).sessionId,
        maxConcurrentPerLead: runtime.maxConcurrentPerLead,
        platformCapacity: app.platformCapacityOf(),
      })
    } catch { dispatchGate = null }   // fail-soft：计数失败退回「不 defer」（与旧实现 catch 后 running=0 等价）
    if (dispatchGate !== null && dispatchGate.defer) {
      // 早期版本 C5：不再静默——queuedReason/事件/通知三落点 + drain 调度；接口/事件/字段均不变（reason 仍 'concurrency'）。
      const deferred = await app.recordDispatchDeferred({ workspace, ticket, running: dispatchGate.used, limit: dispatchGate.limit, reason: 'concurrency' })
      app.scheduleDispatchDrain(workspace)
      return { ok: true, deferred: true, reason: 'concurrency', running: dispatchGate.used, limit: dispatchGate.limit, gateReason: dispatchGate.reason, ...deferred }
    }
    // dev55 [F-TIDY-26]：执行者的 parent 改成**用户发起会话**（不是总管）——DSH 会话列表在用户会话上
    // 显示「N 个子智能体运行中/在运转」；总管归属仍只看账本 managerSessionId/managerName（本函数不改账本）。
    // 冷解析失败 ⇒ 回退现行为（parent=调用方/origin 会话）+ trace `worker parent: … fallback`。
    // B1（T-20261207-706）：B 命中 ⇒ 用**合成 parentInfo**（与 A 解析同形）保持下方
    // `parentInfo.via` / `senderSessionId` 两个源码锚逐字不变；B 未命中 ⇒ 原 A 解析逐字不变。
    const parentInfo = isObject(ringDispatchParent?.agent)
      ? { ok: true, agent: ringDispatchParent.agent, sessionId: ringDispatchParent.sessionId, via: 'manager-ring', fallback: false, candidateSessionId: '' }
      : await resolveUserParentAgent({
        workspace,
        ticket,
        originSessionId,
        fallbackAgent: effectiveParentAgent,
        readState,
        resolveAgent: app.resolveMainAgent,
        trace,
      })
    const workerParentAgent = isObject(parentInfo.agent) ? parentInfo.agent : effectiveParentAgent
    const senderSessionId = typeof parentInfo.sessionId === 'string' && parentInfo.sessionId !== '' ? parentInfo.sessionId : originSessionId
    // 早期版本 / 0.6.31 Ring2 ⑭：派发即写 `ticket.flow.dispatchedAt`（20min 启动汇报自查的起点）。
    const dispatchedAt = new Date().toISOString()
    // 早期环6 A4：
    //  ① 派发时**持久化 parent/origin 解析**（`ticket.flow.dispatchResolve`；后台补推/重派不再依赖
    // 调用方上下文，parent 缺失时可回退读它）；
    //  ② 使用**现盘最新票快照**（`startTicket`）算 attempts/任务卡（⛔ 不用调用方旧票快照——真机幻影
    // 根因之一：旧快照 attempts=[] ⇒ 重派 attemptN 重复 n=1）。
    const startTicket = liveTicketOf(ticket.id) ?? ticket
    const dispatchResolve = buildDispatchResolveRecord({
      at: dispatchedAt,
      originSessionId: statusNorm.textOf(originSessionId) || statusNorm.textOf(startTicket.originSessionId),
      parentSessionId: senderSessionId,
      parentSource: statusNorm.textOf(parentInfo.via) || 'resolveUserParentAgent',
      parentResolved: isObject(workerParentAgent),
    })
    try {
      await withState(workspace, (state) => {
        const live = tickets.getTicket(state, ticket.id)
        if (!isObject(live)) return false
        // 早期版本 B5：本次是**新派发**（在途复用已在上面早退返回）⇒ 清空陈旧
        // `workerSessionId`（interrupt 暂停后已 dispose 的旧会话指针），成功后由下面 dispatch 成功分支
        // 回写新 sessionId（重建）。真机 R3：resume(redispatch) 把已 dispose 的旧 id 留在票面 ⇒ 复用该
        // 会话做真启动校验必 live=false、5 次耗尽、票卡 queued；清空后票面不再谎称有 worker。
        if (isNonEmptyString(live.workerSessionId)) {
          trace(`worker start: clear stale workerSessionId ${ticket.id} (${live.workerSessionId})`)
          delete live.workerSessionId
        }
        live.flow = { ...(isObject(live.flow) ? live.flow : {}), dispatchResolve }
        live.updatedAt = dispatchedAt
        return true
      })
    } catch (error) {
      trace(`dispatch resolve record failed ${ticket.id}: ${String(error)}`)
    }
    const started = await workers.start(ctx, startTicket, {
      mode: 'subagent',
      parentAgent: workerParentAgent,
      decoration: app.decoration,
      senderSessionId,
      deliveryRequirements: runtime.deliveryRequirements,
      ...(isNonEmptyString(options.taskCard) ? { taskCard: options.taskCard } : {}),
      ...(isNonEmptyString(options.taskCardSuffix) ? { taskCardSuffix: options.taskCardSuffix } : {}),
      ...(workerAuthzLine !== '' ? { authzLine: workerAuthzLine } : {}),
      ...(options.forceNewSession === true ? { forceNewSession: true } : {}),
      onSettled: (record, result, error) => { handleSettled(record, result, error).catch(() => {}) },
    })
    if (!started.ok) {
      trace(`worker start failed ${ticket.id}: ${started.code} ${started.message}`)
      try {
        await withState(workspace, (state) => {
          const live = tickets.getTicket(state, ticket.id)
          if (live && statusNorm.fromTicketStatus(live.status) === 'queued') {
            // 早期环2：写路径只写六态 ⇒ 执行者会话启动失败 = needs_you(failed)。
            tickets.transition(state, live, 'needs_you', { needsYouReason: 'failed', error: `${started.code}: ${started.message}` })
          }
        })
      } catch (error) {
        trace(`mark start-failed failed ${ticket.id}: ${String(error)}`)
      }
      await app.notice('failed', ticket, { text: `执行者会话启动失败：${started.code} ${started.message}` })
      // A2 分支⑧（A4 接线）：派发执行者启动失败（工单已 needs_you(failed)，状态已落账）⇒ 统一失败上报。
      try {
        await app.flow.reportFailure({
          workspace,
          branch: 'dispatch-worker-start-failed',
          code: statusNorm.textOf(started.code) || 'dispatch-start-failed',
          message: `执行者会话启动失败：${statusNorm.textOf(started.message) || '（无明细）'}`,
          ticket: startTicket,
          chain: dispatchChain,
          stateUpdated: true,
          initiatorSessionId: statusNorm.textOf(originSessionId) || statusNorm.textOf(startTicket.originSessionId),
        })
      } catch { /* reportFailure never throws */ }
      // 早期版本：顶层工单转 failed ⇒ 秘书完成报告（链内环默认过滤）。
      try { await app.flow.reportCompletion(workspace, ticket.id, 'worker-start-failed') } catch { /* report never throws */ }
      try { await app.flow.milestoneAgentCleanup(workspace, 'ticket-failed') } catch { /* never throws */ }
      // 早期版本 C5：票失败=槽位/队列状态变化 ⇒ 触发 drain（幂等；防其它 queued 票被卡住）。
      app.scheduleDispatchDrain(workspace)
      return started
    }
    // ---------------------------------------------------------------------
    // 早期环6 A4：**真启动校验** —— 宿主 startActivation 返回 ok ≠ 执行者真的在跑
    // （真机幻影：只写账本 running、无 worker-started/alias-registered、projcache 停在暂停时刻）。
    // 未通过 ⇒ ⛔ 不写 running/attempts，票保持 queued + `flow.dispatchRetry` + 有界自动 drain 重试。
    // ---------------------------------------------------------------------
    const startVerify = await app.verifyWorkerStartForDispatch({ ticket: startTicket, started, dispatchedAt })
    if (startVerify.verified === 'false') {
      const retryAt = new Date().toISOString()
      const unverifiedText = `派发后校验未通过（${startVerify.code}）：宿主返回启动成功但会话 ${statusNorm.textOf(started.sessionId) || '?'} ${startVerify.live === false ? '不可解析' : '活动时间未前进'}`
      // 早期版本 B5：本次是**复用**旧记录却校验 live=false（记录其实已死：
      // resolveAgent 仍能从存储解析会话，但 live 探测解析不到 agent）⇒ 作废该 registry 行（status 移出
      // 复用集合；⛔ 不 delete：planSubagentChildId 的 isTaken 仍须避撞旧激活 id），使下一轮 drain 重试
      // **新建会话**而不是再复用同一陈旧 sessionId（真机 E3 形态：同一旧 id 校验 5 次耗尽）。
      // ⚠️ 顺序不变式（B5 R6 锚点）：作废在校验失败分支内、**先于**统一失败上报（handleDispatchFailure）。
      // fake workers harness（只有 getWorker 等）无该导出 ⇒ typeof 守卫跳过，不抛、不改主流程。
      if (started.reused === true && startVerify.live === false && typeof workers.invalidateWorkerRecord === 'function') {
        try {
          const invalidated = workers.invalidateWorkerRecord(started.sessionId, { reason: 'dispatch-reuse-unverified' })
          if (invalidated?.changed === true) {
            trace(`worker start unverified: invalidate dead reused record ${ticket.id} -> ${statusNorm.textOf(started.sessionId) || '?'}`)
          }
        } catch (error) {
          trace(`worker record invalidate failed ${ticket.id}: ${String(error)}`)
        }
      }
      // 早期版本 B7 [E5]：本分支与 parent-missing 分支共用统一 cap/单次告警执行体 —— capped 轮零写/零事件/
      // 零上报/不排 drain；首次耗尽单次告警 + nextAction（⛔ 不再每轮 reportFailure/递增 attempts）。
      const failure = await app.handleDispatchFailure({
        workspace,
        ticket: startTicket,
        ticketId: ticket.id,
        chainId: isNonEmptyString(dispatchChainId) ? dispatchChainId : '',
        code: startVerify.code,
        branch: 'dispatch-worker-start-unverified',
        originSessionId: statusNorm.textOf(originSessionId) || statusNorm.textOf(startTicket.originSessionId),
        flowPatch: {
          dispatchResolve: { ...dispatchResolve, verified: false, verifyCode: startVerify.code },
          lastStartVerify: { ok: false, verified: startVerify.verified, live: startVerify.live, code: startVerify.code, activityAt: startVerify.at, previousActivityAt: startVerify.previousAt, activityMoved: startVerify.activityMoved, sessionId: statusNorm.textOf(started.sessionId) || null, at: retryAt },
        },
        message: `${unverifiedText}；票保持 queued`,
        stateUpdated: false,
        at: retryAt,
      })
      trace(`worker start unverified ${ticket.id} -> ${started.sessionId}: code=${startVerify.code} live=${String(startVerify.live)} activityMoved=${String(startVerify.activityMoved)} attempt=${failure.attempt ?? '?'}/${failure.maxAttempts ?? '?'}${failure.capped === true ? ' capped(绝对上限)' : (failure.exhausted === true ? ' exhausted(单次告警+nextAction)' : '')}`)
      try {
        await appendEvent(workspace, {
          kind: 'worker/start-verify',
          ticketId: ticket.id,
          ...(isNonEmptyString(dispatchChainId) ? { chainId: dispatchChainId } : {}),
          sessionId: statusNorm.textOf(started.sessionId) || null,
          ok: false,
          verified: startVerify.verified,
          code: startVerify.code,
          live: startVerify.live,
          activityAt: startVerify.at,
          previousActivityAt: startVerify.previousAt,
          activityMoved: startVerify.activityMoved,
          at: retryAt,
        })
      } catch { /* 审计 best-effort */ }
      return {
        ok: false,
        code: startVerify.code,
        verified: false,
        sessionId: statusNorm.textOf(started.sessionId) || undefined,
        retryAttempt: failure.attempt ?? null,
        ...(failure.exhausted === true ? { retryExhausted: true } : { retryScheduled: failure.scheduled === true }),
        ...(failure.capped === true ? { retryCapped: true } : {}),
        ...(isObject(failure.nextAction) ? { nextAction: failure.nextAction } : {}),
      }
    }
    trace(`worker started ${ticket.id} -> ${started.sessionId}${started.reused ? ' (reused)' : ''}${startVerify.verified === 'unknown' ? ' (verify=unknown)' : ''}`)
    // attempts：**n 单调不重复 + 同 sessionId 去重**（A4 真机幻影：账本出现重复 n=1）。
    let attemptsPatched = null
    try {
      await withState(workspace, (state) => {
        const live = tickets.getTicket(state, ticket.id)
        if (!live) return false
        if (statusNorm.fromTicketStatus(live.status) === 'queued') tickets.transition(state, live, 'running')
        // 早期版本 R4 附加项：
        // 派发成功（票进入 running）⇒ 幂等清空过时 queued 原因（queuedReason/queuedAt；与既有
        // manager-assign 派单成功清理先例同口径）。真机观察：T-163 done 仍带 manager-managers-pending、
        // T-164/T-165 running 仍带 manager-ring-unregistered ⇒ 看板显示过时「等建总管」原因。
        clearQueuedMarkerOf(live)
        // 早期环2：首环票真正派发成功（worker-started）⇒ 链 queued → running
        // （安装门/hold-next-ring 等暂停原因优先，不闪跳；markChainStarted 对非 queued 链幂等 no-op）。
        if (isNonEmptyString(live.chainId) && typeof chains.markChainStarted === 'function') {
          chains.markChainStarted(state, live.chainId, { at: new Date().toISOString() })
        }
        const planned = workers.appendDispatchAttempt(live.attempts, {
          sessionId: started.sessionId,
          startedAt: new Date().toISOString(),
        })
        live.attempts = planned.attempts
        attemptsPatched = planned
        live.workspaceDir = started.workspaceDir
        live.workerSessionId = started.sessionId
        // 早期版本 Ring2 ⑭：派发时间（幂等覆盖为最近一次派发；L1 自查以此为 20min 起点）。
        live.flow = {
          ...(isObject(live.flow) ? live.flow : {}),
          dispatchedAt,
          dispatchResolve: { ...dispatchResolve, verified: startVerify.verified !== 'false', verifyCode: startVerify.code },
          lastStartVerify: { ok: true, verified: startVerify.verified, live: startVerify.live, code: startVerify.code, activityAt: startVerify.at, activityMoved: startVerify.activityMoved, sessionId: started.sessionId, at: new Date().toISOString() },
        }
        // 派发成功（已验证/未知但 live 检查通过）⇒ 清该票的历史重试记录（不阻断主流程）。
        if (isObject(live.flow.dispatchRetry)) delete live.flow.dispatchRetry
        return true
      })
    } catch (error) {
      trace(`attempt record failed ${ticket.id}: ${String(error)}`)
    }
    // A4 审计：`worker/started` 事件（真启动证据：sessionId/attempt/验证结果/活动时间/父子）。
    try {
      await appendEvent(workspace, {
        kind: 'worker/started',
        ticketId: ticket.id,
        ...(isNonEmptyString(dispatchChainId) ? { chainId: dispatchChainId } : {}),
        sessionId: statusNorm.textOf(started.sessionId) || null,
        attempt: isObject(attemptsPatched?.entry) ? attemptsPatched.entry.n : null,
        verified: startVerify.verified,
        live: startVerify.live,
        activityAt: startVerify.at,
        activityMoved: startVerify.activityMoved,
        parentSessionId: senderSessionId,
        originSessionId: statusNorm.textOf(originSessionId) || null,
        at: new Date().toISOString(),
      })
    } catch { /* 审计 best-effort */ }
    // 早期版本 A①③：派发（含 attempt 变体）即幂等补登记别名 + 审计事件。
    await app.recordWorkerAliasAudit(started.sessionId, ticket.id, 'dispatch', workspace)
    // 早期版本 / 0.6.31 Ring2 ⑱升级：执行者启动 ⇒ 代码级【进度】行（幂等）。
    try {
      await app.emitProgress({
        workspace,
        ...(typeof ticket.chainId === 'string' && ticket.chainId !== '' ? { chainId: ticket.chainId } : {}),
        ticketId: ticket.id,
        event: PROGRESS_EVENTS.WORKER_STARTED,
        nextStep: '执行者已启动（等待完成报告/审阅）',
        pointer: `${workspace}/${SUPERAGENT_DIR}/state.json tickets/${ticket.id}`,
        detail: typeof started.sessionId === 'string' ? started.sessionId : '',
        cursor: typeof ticket.ring === 'number' ? ticket.ring : undefined,
      })
    } catch { /* progress never throws */ }
    return started
  }

  /**
   * 早期版本 / 0.6.35 Ring1 A①③
 * **工具侧 worker 身份解析器**（fail-closed）。
   *
   * 解析顺序：
   *  1) 进程内注册表/别名/派生基名候选（`workers.resolveWorkerIdentity`；重试/唤醒产生的
   *     `worker-<票号>-a<n>[-<suffix>]` 变体都归到基名票号），再用 state 台账确认「票存在」；
   *  2) 账本反查：候选票号 × 候选工作区（调用会话 cwd / 其项目根 / 已知工作区）——
   * 账本 `workerSessionId`/`attempts[].sessionId` 精确记录过该会话（via=ledger），
   * 或派生基名与票号一致且票在途（running/needs_you/queued，via=ledger-derived）；
   *  3) 都不命中 ⇒ `not-a-worker-session`（**禁止 fail-open 到任意票**）。
   *
   * 命中派生/账本路径时幂等补登记别名（A③）并落 `worker/alias-registered` 审计事件。
   *
   * @param {object} execution 工具执行上下文（`execution.agent`）
   * @returns {Promise<{ok:true,ticketId:string,sessionId:string,workspace?:string,via:string,
   *   verified:boolean,ticketExists?:boolean}|{ok:false,code:string,message:string}>}
   */
  function candidateWorkspacesForWorker(cwd) {
    const out = []
    const push = (value) => {
      if (typeof value !== 'string') return
      const trimmed = value.trim()
      if (trimmed === '' || out.includes(trimmed)) return
      out.push(trimmed)
    }
    if (typeof cwd === 'string' && cwd.trim() !== '') {
      push(cwd)
      push(projectRootOf(cwd))
    }
    try { push(app.workspaceResolver.active()) } catch { /* fail-soft */ }
    for (const workspace of app.knownWorkspaceSet) push(workspace)
    return out
  }

  /** 幂等补登记 worker 别名 + `worker/alias-registered` 审计事件（best-effort，永不抛）。 */
  async function recordWorkerAliasAudit(sessionId, ticketId, reason, workspace) {
    try {
      const registered = workers.registerWorkerAlias(sessionId, ticketId, {
        reason: typeof reason === 'string' && reason !== '' ? reason : 'resolved',
      })
      if (registered.ok !== true || registered.changed !== true) return registered
      trace(`worker alias registered ${ticketId} <-> ${sessionId} via=${registered.reason}`)
      if (typeof workspace === 'string' && workspace !== '') {
        try {
          await appendEvent(workspace, {
            kind: 'worker/alias-registered',
            ticketId,
            sessionId,
            via: registered.reason,
            at: new Date().toISOString(),
          })
        } catch { /* 审计事件 best-effort */ }
      }
      return registered
    } catch (error) {
      trace(`worker alias register failed ${ticketId}: ${String(error)}`)
      return { ok: false, changed: false, code: 'internal' }
    }
  }

  async function resolveWorkerIdentityForTool(execution) {
    const agent = isObject(execution?.agent) ? execution.agent : undefined
    const rawSessionId = agent?.session?.id ?? agent?.id
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
    if (sessionId === '') {
      return { ok: false, code: 'not-a-worker-session', message: 'superagent_report 只能在执行者会话里调用（无会话 id）' }
    }
    let cwd = ''
    try { cwd = String(agent?.session?.header?.cwd ?? '') } catch { cwd = '' }
    const workspaces = app.candidateWorkspacesForWorker(cwd)
    // ① 进程内注册表 / 别名 / 派生基名候选（再用台账确认票存在）。
    const known = workers.resolveWorkerIdentity(sessionId)
    if (known.ok === true && typeof known.ticketId === 'string' && known.ticketId !== '') {
      const recordWorkspace = projectRootOf(known.record?.workspaceDir) ?? known.record?.workspaceDir
      const ws = typeof recordWorkspace === 'string' && recordWorkspace !== ''
        ? recordWorkspace
        : (workspaces[0] ?? '')
      let ticketExists
      let boundInLedger = false
      if (ws !== '') {
        try {
          const state = await readState(ws)
          const ticket = isObject(state?.tickets?.[known.ticketId]) ? state.tickets[known.ticketId] : undefined
          ticketExists = ticket !== undefined
          if (ticket !== undefined) boundInLedger = ledgerHasWorkerSession(ticket, sessionId).match === true
        } catch (error) {
          // 早期版本 / v1 兼容退役 R2 [D5]：账本 schema 闸错误 ⛔ 不得静默当作「票不存在」/身份放行 ⇒ rethrow。
          if (isSchemaVersionGateError(error)) throw error
          ticketExists = undefined
        }
      }
      if (ticketExists !== false) {
        // 注册表命中即宿主派发绑定；派生/别名路径补登记别名（幂等 + 审计）。
        if (known.via !== 'registry' || boundInLedger === true) {
          await app.recordWorkerAliasAudit(sessionId, known.ticketId, `resolved-${known.via}`, ws)
        }
        return {
          ok: true,
          ticketId: known.ticketId,
          sessionId,
          ...(ws === '' ? {} : { workspace: ws }),
          via: `registry-${known.via ?? 'exact'}`,
          verified: true,
          ...(ticketExists === true ? { ticketExists: true } : {}),
        }
      }
      // 注册表有记录但台账查不到票 ⇒ 不认（fail-closed），继续走账本反查。
      trace(`worker identity: registry ticket ${known.ticketId} not in ledger (${ws || '?'}); fall through`)
    }
    const candidates = ticketIdCandidatesOfSession(sessionId)
    // ② 账本反查（候选票号断言 → 会话绑定证据）。
    // 早期版本 / v1 兼容退役 R2 [D5]：多工作区里 v1 未迁移 ⇒ ⛔ 静默 continue；收集 schemaBlocked，
    // 无匹配时以结构化错误返回（v2 工作区命中不受影响）。
    const schemaBlocked = []
    for (const workspace of workspaces) {
      let state
      try {
        state = await readState(workspace)
      } catch (error) {
        if (isSchemaVersionGateError(error)) {
          schemaBlocked.push({ workspace, code: error.code, message: error.message, ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }), schemaVersion: error.schemaVersion ?? null })
          continue
        }
        continue
      }
      const rows = isObject(state?.tickets) ? state.tickets : {}
      for (const candidate of candidates) {
        const ticket = isObject(rows[candidate]) ? rows[candidate] : undefined
        if (ticket === undefined) continue
        const ledger = ledgerHasWorkerSession(ticket, sessionId)
        const derivedMatch = sessionMatchesTicketId(sessionId, ticket.id)
        const ticketStatus = typeof ticket.status === 'string' ? ticket.status : ''
        const inFlight = ticketStatus === 'running' || ticketStatus === 'needs_you' || ticketStatus === 'queued'
        const hasWorker = typeof ticket.workerSessionId === 'string' && ticket.workerSessionId.trim() !== ''
        // 认账判据：账本精确记录该会话（最硬），或派生基名一致 + 票在途 + 已有 worker 登记（唤醒变体）。
        const binds = ledger.match === true || (derivedMatch === true && inFlight === true && hasWorker)
        if (!binds) continue
        const via = ledger.match === true ? 'ledger' : 'ledger-derived'
        await app.recordWorkerAliasAudit(sessionId, ticket.id, via, workspace)
        return { ok: true, ticketId: ticket.id, sessionId, workspace, via, verified: true, ticketExists: true }
      }
    }
    // ③ fail-closed：解析不到已登记 worker/账本绑定 ⇒ 仍报 not-a-worker-session。
    // 早期版本 / v1 兼容退役 R2 [D5]：候选工作区里有 v1 未迁移 ⇒ 显式 `schemaBlocked` 列表（⛔ 静默跳过）。
    if (schemaBlocked.length > 0) {
      const first = schemaBlocked[0]
      return {
        ok: false,
        code: first.code,
        message: `${first.message}（worker 身份解析 fail-closed；schemaBlocked 工作区 ${schemaBlocked.length} 个）`,
        sessionId,
        candidates,
        schemaBlocked,
        ...(first.migrationCommand === undefined ? {} : { migrationCommand: first.migrationCommand }),
        schemaVersion: first.schemaVersion ?? null,
        reason: 'identity-schema-blocked',
      }
    }
    return {
      ok: false,
      code: 'not-a-worker-session',
      message: `superagent_report 只能在执行者会话里调用（身份解析不到已登记 worker/账本绑定；session=${sessionId}，fail-closed）`,
      sessionId,
      candidates,
    }
  }

  /**
   * 早期版本 A③：子会话 settle 处理器（工厂在模块级 createSettledProcessor；此处注入 apply 的 IO 与副作用）。
   * 旧逻辑（提取文本/合成 report/onReport/drain）不变；新增 superseded 抑制 = 票已指向别的 worker 会话时，
   * 旧/重复 worker 的迟到 settle 只 trace subagent settled superseded，不 onReport、不判 failed。
   */
  app.settledProcessor = createSettledProcessor({
    withState,
    tickets,
    onReport: (ticketId, report, context) => app.onReport(ticketId, report, context),
    drain: (workspace) => app.drainDispatchQueue(workspace),
    trace,
    // 早期版本 Ring3 P1(4)：U+FFFD 检测命中 ⇒ 审计 `encoding/replacement-detected`（不改文本）。
    appendEvent,
  })
  // 早期版本 R3 D2：worker 收尾停/归档时机门。
  // 正常完成/审阅门 ⇒ 报告落账后**不 abort 在飞轮次**（DSH 会发「was stopped before finished」假通知；
  // 文案不可改 ⇒ 只能避免触发）：登记 pending，等该轮自然结束的 settle 再停+归档（afterSettle）；
  // 失败/停止/暂停 ⇒ 仍即时停（负对照）；settle 合成的报告 ⇒ 轮次已结束，也即时停。
  app.workerStopGate = createWorkerStopGate({
    stopWorker: (ticketId) => {
      // 保持旧 onReport 的 fire-and-forget 语义（不阻塞报告/结算路径）。
      void workers.stop(ctx, ticketId).catch(() => {})
      return true
    },
    hideWorkerSession: (sessionId) => {
      void app.hideWorkerSession(sessionId).catch(() => {})
      return true
    },
    // settle 时校验票仍指向该 worker 会话（打回后新 attempt 已取代 ⇒ 不归档旧会话，交回既有 superseded 抑制）。
    liveWorkerSessionOf: async (ticketId, record) => {
      const ws = projectRootOf(record?.workspaceDir) ?? record?.workspaceDir
      if (typeof ws !== 'string' || ws === '') return undefined
      try {
        return await withState(ws, (state) => {
          const live = tickets.getTicket(state, ticketId)
          return typeof live?.workerSessionId === 'string' ? live.workerSessionId : ''
        })
      } catch {
        return undefined
      }
    },
    trace,
  })
  // 早期版本 / F9-D R1：
  // **settle 无报告即时判定**（按用户要求真机事故：执行者后台 job 被宿主 teardown ⇒
  // 「RUN START 后无进展/执行者失联」，旧策略只靠 running-timeout(~20min)+L1 检测不到）。
  //
  // 接线口径（判据/文案在 host/worker-lifecycle.js，本处只注入 IO）：
  //  - settle 时票仍 running 且无有效报告（无 report 落账、无文本兜底结构化报告）⇒ 立即
  //    needs_you(reason=worker-no-report) + 链 needs_you（复用 flow.advance 既有推进/守卫）+ 注入总管一行
  //    + 看板 attention（watchdog alert 行）+ 审计（既有 `watchdog/alert` 事件；⛔ 不新增事件 kind）；
  //  - ⛔ 不等 20min；paused/install-gate/superseded/有报告/文本兜底 一律不判（纯判定内逐条 suppress）；
  //  - job-teardown 签名只标「后台 job 可能被宿主 teardown」；jobs API 不可得 ⇒ 不判定（不误报）。
  app.workerSettleNoReportGuard = createWorkerSettleNoReportGuard({
    readLive: async ({ record }) => {
      const workspace = projectRootOf(record?.workspaceDir) ?? record?.workspaceDir
      if (typeof workspace !== 'string' || workspace === '') return undefined
      const ticketId = statusNorm.textOf(record?.ticketId)
      if (ticketId === '') return undefined
      const state = await readState(workspace)
      const ticket = tickets.getTicket(state, ticketId)
      if (!isObject(ticket)) return { workspace, ticket: undefined, chain: undefined }
      const chainId = statusNorm.textOf(ticket.chainId)
      const chain = chainId !== '' && isObject(state?.chains) && Object.hasOwn(state.chains, chainId) ? state.chains[chainId] : undefined
      return { workspace, ticket, chain }
    },
    jobsSnapshot: async ({ record, sessionId }) => {
      try {
        // jobs 服务加载时序晚于插件 ⇒ 每轮巡检/本判定重试 attach（幂等）。只读，⛔ 不 kill/不启动 job。
        app.attachJobsEvents()
        const jobs = app.jobsApiOf()
        if (jobs === undefined || jobs === null) return { apiAvailable: false }
        let unfinishedCount = 0
        if (typeof jobs.list === 'function') {
          try {
            const rows = jobs.list(sessionId)
            for (const row of Array.isArray(rows) ? rows : []) {
              if (!isObject(row)) continue
              if (statusNorm.textOf(row.owner) !== statusNorm.textOf(sessionId)) continue
              if (TERMINAL_JOB_STATUSES.includes(statusNorm.textOf(row.status))) continue
              unfinishedCount += 1
            }
          } catch { unfinishedCount = 0 }
        }
        const tracked = typeof app.managerJobTracker.unfinishedJobsOf === 'function' ? app.managerJobTracker.unfinishedJobsOf(sessionId) : []
        const trackedCount = Array.isArray(tracked) ? tracked.length : 0
        return {
          apiAvailable: true,
          unfinishedCount: Math.max(unfinishedCount, trackedCount),
          teardown: app.managerJobTracker.teardownOf(sessionId),
        }
      } catch {
        return { apiAvailable: false }
      }
    },
    textOfResult: (settled) => settledTextOf(settled),
    isTextReport: (text) => parseWorkerTextReport(text).found === true,
    markNeedsYou: async ({ workspace, ticket, verdict, text: alertText, managerSessionId }) => {
      try {
        return await withState(workspace, (state) => {
          const live = tickets.getTicket(state, statusNorm.textOf(ticket?.id))
          if (!isObject(live)) return { ok: false, code: 'ticket-missing' }
          const from = statusNorm.fromTicketStatus(live.status)
          if (from !== 'running') return { ok: false, code: `ticket-${from}` }
          const at = new Date().toISOString()
          const moved = tickets.transition(state, live, 'needs_you', {
            needsYouReason: WORKER_NO_REPORT_REASON,
            error: alertText.slice(0, 2000),
            flow: {
              ...(isObject(live.flow) ? live.flow : {}),
              noReport: {
                reason: WORKER_NO_REPORT_REASON,
                at,
                sessionId: statusNorm.textOf(verdict?.sessionId) || null,
                stopReason: statusNorm.textOf(verdict?.stopReason) || null,
                lastActivityAt: verdict?.lastActivityAt ?? null,
                ageMs: Number.isFinite(verdict?.ageMs) ? verdict.ageMs : null,
                jobRisk: isObject(verdict?.jobRisk) ? verdict.jobRisk : null,
                managerSessionId: managerSessionId || null,
              },
            },
          })
          if (moved.ok === false) return { ok: false, code: moved.code }
          return { ok: true, ticket: JSON.parse(JSON.stringify(tickets.getTicket(state, statusNorm.textOf(ticket?.id)))) }
        })
      } catch (error) {
        return { ok: false, code: 'internal', message: String(error) }
      }
    },
    // 链侧 needs_you(reason 透传)：复用 flow.advance 既有推进/守卫（chain.js#advanceChain 对 needs_you 票
    // 写链 needs_you(reason)；paused 链/暂停票跳过；非链票 no-op）。
    advanceChain: async ({ workspace, ticket, record }) => app.flow.advance({
      workspace,
      ticket,
      ...(statusNorm.textOf(record?.sessionId) === '' ? {} : { workerSessionId: statusNorm.textOf(record?.sessionId) }),
    }),
    // 注入目标：当前环总管（归档剔除）→ 票/链 managerSessionId → 票 originSessionId（顶层票=发起方）。
    resolveManager: async ({ ticket, chain }) => {
      const ring = app.currentChainManagerOf(chain)
      if (isObject(ring) && statusNorm.textOf(ring.sessionId) !== '') {
        return { sessionId: statusNorm.textOf(ring.sessionId), name: statusNorm.textOf(ring.name), via: 'ring-manager' }
      }
      const direct = statusNorm.textOf(ticket?.managerSessionId) || statusNorm.textOf(chain?.managerSessionId)
      if (direct !== '') return { sessionId: direct, name: '', via: 'ticket-manager' }
      const origin = statusNorm.textOf(ticket?.originSessionId)
      if (origin !== '') return { sessionId: origin, name: '', via: 'ticket-origin' }
      return undefined
    },
    injectManager: async ({ sessionId, text: line }) => {
      // 复用既有 live-first 投递器 `liveFirstNotice`（早期版本 R4：teams.injectToAgent → coldNotice；
      // ⛔ 不另造投递阶梯/不新增 liveFirstLine 调用点——行级 sourceMeta 由票面 `flow.noReport` 与
      // watchdog alert 行留痕，注入结果如实回写 ticket.flow.noReport.injection）。
      const sent = await app.liveFirstNotice({ sessionId, text: line, hintSessionId: sessionId })
      return {
        delivered: isObject(sent) && sent.ok === true,
        mode: isObject(sent) && typeof sent.mode === 'string' ? sent.mode : '',
        reason: isObject(sent) && typeof sent.code === 'string' ? sent.code : '',
      }
    },
    // 看板 attention：落既有 `state.watchdog.alerts`（needs-attention 聚合源）+ 既有 `watchdog/alert` 事件；
    // key 固定 = 同票去重（merge 幂等，⛔ 不刷屏）；⛔ 不新增事件 kind。
    pushAlert: async ({ workspace, ticketId, chainId, sessionId, text, verdict }) => {
      try {
        if (!isObject(app.watchdogRunner) || typeof app.watchdogRunner.pushAlert !== 'function') return { ok: false, code: 'watchdog-unavailable' }
        const key = `${WORKER_NO_REPORT_ALERT_KIND}:${ticketId}`
        const pushed = await app.watchdogRunner.pushAlert(workspace, {
          key,
          kind: WORKER_NO_REPORT_ALERT_KIND,
          severity: 'critical',
          title: `执行者无报告：${ticketId}`,
          message: text,
          suggestAction: `retry=superagent_ticket_retry({id:"${ticketId}"}) 重派新执行者｜或 stop=superagent_ticket_stop；先看子会话与 state.json tickets/${ticketId}`,
          ...(chainId === '' ? {} : { chainId }),
          ...(sessionId === '' ? {} : { sessionId }),
          ticketId,
          ageMs: Number.isFinite(verdict?.ageMs) ? verdict.ageMs : 0,
          at: new Date().toISOString(),
        })
        return { ok: pushed?.ok !== false, key: statusNorm.textOf(pushed?.key) || key }
      } catch {
        return { ok: false, code: 'alert-failed' }
      }
    },
    // 早期版本 F9-D D3：guard 命中后的**幂等**收尾（复用既有 `workers.stop` / `hideWorkerSession`）。
    // settle 已到达 ⇒ 停会话不会触发宿主「stopped before finished」假停止通知；失败 fail-soft，不阻断判定。
    stopWorker: async ({ ticketId }) => {
      try {
        await workers.stop(ctx, ticketId)
        return true
      } catch (error) {
        trace(`worker settle teardown stop failed ${ticketId}: ${String(error).slice(0, 160)}`)
        return false
      }
    },
    hideWorkerSession: async (sessionId) => {
      try {
        return (await app.hideWorkerSession(sessionId)) === true
      } catch (error) {
        trace(`worker settle teardown archive failed ${sessionId}: ${String(error).slice(0, 160)}`)
        return false
      }
    },
    // 票面证据（投递结果/告警 key/链推进结果；best-effort，不改主判定）。
    recordOutcome: async ({ workspace, ticketId, outcome }) => {
      try {
        await withState(workspace, (state) => {
          const live = tickets.getTicket(state, ticketId)
          if (!isObject(live)) return false
          live.flow = {
            ...(isObject(live.flow) ? live.flow : {}),
            noReport: {
              ...(isObject(live.flow?.noReport) ? live.flow.noReport : {}),
              injection: isObject(outcome?.injection) ? outcome.injection : null,
              alert: isObject(outcome?.alert) ? outcome.alert : null,
              settleTeardown: isObject(outcome?.settleTeardown) ? outcome.settleTeardown : null,
              advanced: isObject(outcome?.advanced) ? outcome.advanced : null,
              stateUpdated: outcome?.stateUpdated === true,
              at: statusNorm.textOf(outcome?.at) || new Date().toISOString(),
            },
          }
          live.updatedAt = new Date().toISOString()
          return true
        })
      } catch { /* best-effort */ }
    },
    pointerOf: ({ workspace, ticketId }) => `${workspace}/${SUPERAGENT_DIR}/state.json tickets/${ticketId}`,
    trace,
    now: () => Date.now(),
  })
  /**
   * settle 入口：**先**消费「报告已落账但延迟归档」登记 —— 命中即停+归档+drain 并返回，
   * ⛔ 不再进 settled 处理器（否则 reviewPending 票仍 running ⇒ 二次合成 report = 重复落账）。
   * 未命中 ⇒ **再**做 settle 无报告即时判定（D1：命中即 needs_you+注入+attention 并返回，
   * ⛔ 不再让 settled 处理器合成 done/failed 报告覆盖判定）。
   * 都未命中 ⇒ 原 settled 处理器逻辑（superseded 抑制/失败判据/文本报告解析）。
   */
  app.handleSettled = async (record, result, error) => {
    const settleWorkspace = projectRootOf(record?.workspaceDir) ?? record?.workspaceDir
    try {
      const archived = await app.workerStopGate.afterSettle(record)
      if (archived.handled === true) {
        if (typeof settleWorkspace === 'string' && settleWorkspace !== '') {
          try { await app.drainDispatchQueue(settleWorkspace) } catch { /* best-effort */ }
        }
        return { archivedAfterReport: true, reason: archived.reason, ticketId: archived.ticketId, sessionId: archived.sessionId ?? null }
      }
    } catch (error) {
      trace(`worker settle archive gate failed: ${String(error).slice(0, 160)}`)
    }
    try {
      const judged = await app.workerSettleNoReportGuard.handleSettled(record, result, error)
      if (judged.handled === true) {
        if (typeof settleWorkspace === 'string' && settleWorkspace !== '') {
          // 票离开 running ⇒ 槽位/队列变化，触发既有 drain（幂等；与其它 settle 路径同口径）。
          try { await app.drainDispatchQueue(settleWorkspace) } catch { /* best-effort */ }
        }
        return { workerNoReport: true, reported: false, state: 'needs_you', needsYouReason: WORKER_NO_REPORT_REASON, ticketId: statusNorm.textOf(record?.ticketId) || null, outcome: judged.outcome ?? null }
      }
    } catch (error) {
      trace(`worker settle no-report guard failed: ${String(error).slice(0, 160)}`)
    }
    return app.settledProcessor.handleSettled(record, result, error)
  }

  /**
   * Worker `superagent_report` handler：定位工作区后交给 flow core（固定流程）。
   * 进程侧收尾（停执行者会话/归档子会话）由这里做，流程与账本在 `createFlowCore`。
   */
  async function onReport(ticketId, report, context = {}) {
    // 早期版本 / R2a：总管面 report 收口标记（`sessionFaceCore.managerReportTools` 注入 onReport 包装）。
    // 执行者面/ settle 合成路径不传该字段 ⇒ fromManager=false，行为逐字不变。
    const fromManager = isObject(context) && context.fromManager === true
    const record = workers.getWorker(ticketId)
    // 早期版本 A①：工具层身份解析可能走「账本反查」（注册表已丢失/派生 id）⇒ 工作区与真实 worker 会话
    // 由 context 带回（`resolveWorkerIdentityForTool`），优先于注册表记录。
    const contextWorkspace = typeof context?.workspace === 'string' && context.workspace !== '' ? context.workspace : ''
    const workspace = contextWorkspace !== ''
      ? contextWorkspace
      : (projectRootOf(record?.workspaceDir) ?? record?.workspaceDir)
    if (workspace === undefined || workspace === '') return { ok: false, code: 'no-workspace', message: '无法定位工单所属工作区' }
    const workerSessionId = typeof context?.sessionId === 'string' && context.sessionId !== ''
      ? context.sessionId
      : record?.sessionId
    app.workspaceResolver.setWorkspace(workspace)
    try { app.noteKnownWorkspace(workspace) } catch { /* fail-soft */ }
    // 早期环 T：**报告声明门禁**（有 contextRefs 的票 state=done 必须带
    // contextRead 覆盖全部 refs + ≥1 关键引用）——拒绝时**不进 flow.handleReport**（不算完成、零落档）。
    try {
      const contextGate = await reportContextReadGateOf({ workspace, ticketId, report })
      if (contextGate !== undefined) return contextGate
    } catch (error) {
      trace(`report contextRead gate failed ${ticketId}: ${String(error)}`)
    }
    const outcome = await app.flow.handleReport({ workspace, ticketId, report, workerSessionId })
    // 早期版本 / 0.6.31 Ring2 ⑱升级：执行者报告 ⇒ 代码级【进度】行（幂等；链/顶层都注入）。
    if (outcome?.ok === true && (outcome.to !== undefined || outcome.reviewPending === true)) {
      try {
        const ticket = isObject(outcome.ticket) ? outcome.ticket : {}
        const chainId = typeof ticket.chainId === 'string' ? ticket.chainId : ''
        const chain = isObject(outcome.chain) ? outcome.chain : undefined
        const ids = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
        const index = ids.indexOf(ticketId)
        await app.emitProgress({
          workspace,
          ...(chainId !== '' ? { chainId } : {}),
          ticketId,
          event: PROGRESS_EVENTS.WORKER_REPORTED,
          ring: index >= 0 ? index + 1 : undefined,
          total: ids.length > 0 ? ids.length : undefined,
          cursor: index >= 0 ? index : undefined,
          // 早期版本 R1 T1：报告即 needs_you（失败/待用户回答/档案阻塞）属
          // 「需决策/失败」⇒ **即时**注入（免合并窗口）；正常进度报告=非关键（进窗口合并，不逐条叫醒 lead）。
          priority: outcome.to === 'needs_you' ? 'critical' : 'normal',
          nextStep: outcome.reviewPending === true
            // 早期版本 R5 P0B：不再无条件写「I1 已注入」；按真实注入结果 delivered/deduped/failed。
            ? (outcome.reviewInjection?.delivery === 'delivered'
              ? '待总管审阅（审阅请求已投递）'
              : outcome.reviewInjection?.delivery === 'deduped'
                ? '待总管审阅（本次未投递：I1 dedupe 命中旧幂等键）'
                : '待总管审阅（I1 未投递：注入失败/待补投）')
            : (outcome.to === 'done' ? (fromManager ? '完成：已落 done（总管面收口）' : '完成：落档/推进链') : `状态=${outcome.to}`),
          pointer: `${workspace}/${SUPERAGENT_DIR}/state.json tickets/${ticketId}`,
          detail: typeof report?.state === 'string' ? report.state : '',
        })
      } catch { /* progress never throws */ }
    }
    // 早期版本 R3 D2/P1：收尾时机统一由 workerStopPlanOf 判定——
    //  - 正常完成 / 审阅门（to=done|reviewPending）⇒ **deferred**：不 abort 在飞轮次（避免 DSH
    //    「Background subagent … was stopped before it finished」假通知），登记后由该轮 settle 停+归档；
    //  - 失败族 needs_you(failed|memory-blocked) / paused ⇒ 保留旧**即时停**（负对照，不回归）；
    //  - needs_you(failed/memory-blocked) 旧语义保留；needs_you(user-question) 不停（会话等回答）。
    //  ⛔ DSH 文案不可改，只能避免触发；report 的完成不能被写成「停止/中止」（P1）。
    if (outcome?.ok && outcome.to) {
      try {
        await app.workerStopGate.afterReport({
          ticketId,
          sessionId: record?.sessionId ?? workerSessionId,
          outcome,
          fromSettle: context?.fromSettle === true,
          // 早期版本 / R2a：总管面 report 收口 ⇒ 收尾门恒 none（⛔ 不停/归档总管会话；执行者面不传）。
          ...(fromManager ? { fromManager: true } : {}),
        })
      } catch (error) {
        trace(`worker report stop gate failed ${ticketId}: ${String(error).slice(0, 160)}`)
      }
    }
    // 早期版本 C5：worker 交回/失败/审阅 → 槽位或队列状态变化 ⇒ 触发 drain（幂等；handleSettled 另有一条兜底）。
    app.scheduleDispatchDrain(workspace)
    // S07 / R3c G2 **终态必释放**：本票交回终态且报告已被账本接受 ⇒ 释放该票**全部**活跃写锁，
    // ⛔ 让守卫自动 acquire 的锁只能等 10min TTL 到期（R3b 实测：release() 全仓零消费 ⇒ 锁表被过期锁塞满）。
    // 本段 ⛔ acquire（设计稿 §3.9 第 1 条，闸 2「读锁只读」）；只做**只读预检 + 幂等 release**：
    //  - 无自有活跃 holder / 只有 `_tmp/` 机制锁目标 ⇒ 不写盘（`releaseTicketLocks` 内部预检）；
    //  - 坏锁（parse-error）/ 不可读 ⇒ 不修坏文件、不覆盖；`owner-mismatch` 吞掉（并发下别人已放）；
    //  - 其余异常只 trace（fail-soft：释放失败绝不改报告结论）。
    if (outcome?.ok === true && TERMINAL_REPORT_STATES.has(String(report?.state ?? ''))) {
      try {
        const freed = releaseTicketLocks(workspace, { ticketId })
        if (freed.ok === true && freed.noop !== true && freed.released.length > 0) {
          trace(`write-lock terminal release ticket=${ticketId} released=${freed.released.length} pathDeleted=${freed.pathDeleted === true}`)
        } else if (freed.ok !== true) {
          trace(`write-lock terminal release skipped ticket=${ticketId} code=${freed.code ?? '-'} msg=${String(freed.message ?? '').slice(0, 160)}`)
        }
      } catch (error) {
        trace(`write-lock terminal release failed ticket=${ticketId}: ${String(error).slice(0, 160)}`)
      }
    }
    return outcome
  }

  /**
   * 侧边栏隔离：执行者子会话结束后归档（从可见列表隐藏，历史保留）。
   * 用户要求：执行者会话不要和用户会话混在左侧边栏。
   * L2：自动收尾归档 = 软归档（非活动优先）——仅**真实归档成功**返回 true；
   * 有活动（deferred）⇒ trace 后 false（fail-soft：调用方 worker-lifecycle 已是 fail-soft）。
   */
  async function hideWorkerSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    try {
      const result = await app.softArchiver.archive(sessionId, { reason: 'worker-hide' })
      if (result?.archived === true) {
        trace(`worker session archived: ${sessionId}`)
        return true
      }
      if (result?.active === true) {
        const kinds = Array.isArray(result?.activityKinds) ? result.activityKinds.join(',') : ''
        trace(`worker session archive deferred (active): ${sessionId} code=${result?.code ?? 'active-deferred'} kinds=${kinds === '' ? '-' : kinds}`)
      } else {
        trace(`worker session archive failed ${sessionId}: code=${result?.code ?? 'archive-failed'}`)
      }
    } catch (error) {
      trace(`worker session archive failed ${sessionId}: ${String(error)}`)
    }
    return false
  }

  /** Worker `superagent_ask` handler. */
  async function onAsk(ticketId, question, options, recommendation, context = {}) {
    const record = workers.getWorker(ticketId)
    const contextWorkspace = typeof context?.workspace === 'string' && context.workspace !== '' ? context.workspace : ''
    const workspace = contextWorkspace !== ''
      ? contextWorkspace
      : (projectRootOf(record?.workspaceDir) ?? record?.workspaceDir)
    if (workspace === undefined || workspace === '') return { ok: false, code: 'no-workspace', message: '无法定位工单所属工作区' }
    let outcome
    try {
      outcome = await withState(workspace, (state) => {
        const ticket = tickets.getTicket(state, ticketId)
        if (!ticket) return { ok: false, code: 'not-found', message: `工单 ${ticketId} 不存在` }
        const moved = tickets.transition(state, ticket, 'needs_you', {
          needsYouReason: 'user-question',
          pendingDecision: {
            question: String(question ?? ''),
            options: Array.isArray(options) ? options.map((item) => String(item)) : [],
            recommendation: recommendation === undefined ? '' : String(recommendation),
            at: new Date().toISOString(),
          },
        })
        if (moved.ok === false) return { ok: false, code: moved.code, message: moved.message }
        return { ok: true, ticket: JSON.parse(JSON.stringify(tickets.getTicket(state, ticketId))) }
      })
    } catch (error) {
      return { ok: false, code: 'internal', message: String(error) }
    }
    if (outcome.ok) await app.notice('needs_you', outcome.ticket)
    return outcome
  }

  // ==== WIRE BODY END ====
}