// apply-wire-3.js — O2-R3：apply 上半段「flow/audit/pause」整段外移（纯移动+app 容器；R3 环）
//
// 来源：R2 末态 plugin/index.js apply 体 L2762–L3565（R3 共 3 段；本段 804 行）；
// 机械变换（仅以下规则，函数体逻辑不改）：
//   ① 顶层 const/let 声明 → app.<同名> 属性赋值（解构声明 → 解构赋值到 app 属性）；
//   ② 被移出变量/参数引用 → app.<同名>（ctx/config 为 app 解构出的同名单例引用）；
//   ③ 函数声明原样保留（保持 apply 内 hoisting 语义），wire 顶部 Object.assign 发布到 app；
//   ④ 19 个 tail 符号（apply 后段）→ app.<同名>（index 侧早绑定/声明后 publish）；
//   ⑤ 必要 import 自原模块（与 index 同源；不改导出面）。
//   ⑥ wire 包装头尾（本头 + 解构 + 发布 + 函数尾）。⛔ wire 内不 new 单例、无模块级可变状态。

import { serviceOf as adapterServiceOf } from '../adapter.js'
import { getHeapStatistics } from 'node:v8'
import { selfCheckTaskCountsOf } from './active-tasks.js'
import { createSoftArchiver } from './archive-soft.js'
import { archiveSettingsOf } from './archive-store.js'
import { collectScopeAuditFollowupsOf, createScopeAuditLeadNotifier, createScopeConfirmGate, createScopeSkipConfirmedLogger, readAuditLeadContextDigest, scopeClosureAuditSettlementOf } from './audit-pure.js'
import { createPauseAuditSessionRunner, createScopeAuditSessionRunner } from './audit-runners.js'
import { loadSettings as loadWorkspaceSettings } from './board.js'
import { effectiveChainOwnerOf } from './chain-authority.js'
import * as chains from './chain.js'
import { createColdManagerWake } from './cold-manager-wake.js'
import { createContextAttributionDriver } from './context-attribution.js'
import { createWakeResumeReconciler } from './dispatch-reliability.js'
import { createFlowCore } from './flow-core.js'
import { evaluateCompletion, hashFile } from './gates.js'
import { isObject } from './index-helpers.js'
import { decorateInjectText } from './injection-source.js'
import * as managers from './managers.js'
import { createMilestoneTrigger } from './milestone-compression.js'
import { createLiveFirstLineSender } from './notice-senders.js'
// R0/X2（2026-12-02）：链清理期压缩失败**告知**投递口（无票 `result`）。
// 复审阻断修复：`flow-core.js#notifyChainCleanupCompressionFailureOnce` 的 send 需要
// ① `deps.notifyUnticketed`（或 ② `deps.ctx`）才成立；本处此前两者都没传 ⇒ 生产运行期**永远走不到**
// 站内通知，只落到看板 info 行（`needsAttentionOf(...).notices`）。此处按 flow-core 既定契约补传两者。
import { notifyUnticketed } from './notifier.js'
import * as pauseAudit from './pause-audit.js'
import { createPauseResumeHooks } from './pause-resume-hooks.js'
import * as scopeAudit from './scope-audit.js'
import * as statusNorm from './status-normalize.js'
import { appendEvent, isSchemaVersionGateError, readState, withState } from './storage.js'
import * as teams from './teams.js'
import * as tickets from './tickets.js'
import { REVIEW_ENABLED, trace } from './trace.js'
import { resolveSecretaryWakeGate } from './wake-lead.js'
import * as workers from './workers.js'
import { headerOfAgent } from './workspace-resolvers.js'

/**
 * C-20261205-192 R1（审阅 B2 修复）：**总管唤回投递单次入口**（live/cold 共用一次装饰）。
 *
 * 旧实现两个分支各拿原 text：live 走 `teams.injectToAgent`（`INJECT_KIND_BY_TEXT_PREFIX` 无
 * `【暂停恢复】` ⇒ 无信封），cold 走 `coldManagerWake → teams.sendToColdMember`（连来源标记都没有）。
 * 现在在分支判断**之前**统一 `decorateInjectText(text,{injectKind:'resume',chainId})` 一次，
 * live/cold 收到同一条 `[代码自动注入] [fw-superagent|resume] …｜ptr=…` 文本（幂等不叠）。
 *
 * 导出仅为单测注入 fake（`m215-F9` live+cold 断言）；生产装配见 `applyWire3` 的 `wakeManager`。
 *
 * @param {{ctx?:object, app?:object, teamsApi?:object, decorate?:Function}} [deps]
 * @returns {(input:{sessionId?:string, text?:string, workspace?:string, chainId?:string, managerName?:string}) => Promise<object>}
 */
export function createManagerWakeDelivery({ ctx, app, teamsApi, decorate } = {}) {
  const appNs = isObject(app) ? app : {}
  const teamsNs = isObject(teamsApi) ? teamsApi : {}
  const decorateFn = typeof decorate === 'function' ? decorate : decorateInjectText
  return async function deliverManagerWake({ sessionId, text, workspace, chainId, managerName } = {}) {
    const target = statusNorm.textOf(sessionId)
    if (target === '') return { ok: false, code: 'bad-session', message: '缺少 sessionId' }
    const chain = statusNorm.textOf(chainId)
    // 统一 inject 信封（kind=resume）：live 与 cold 分支共用同一装饰后文本。
    const deliveredText = decorateFn(String(text ?? ''), {
      injectKind: 'resume',
      ...(chain === '' ? {} : { chainId: chain }),
    })
    // ① live 总管：复用既有注入通道（agent.inject/steer），投装饰后文本。
    const liveAgent = typeof appNs.liveAgentOf === 'function' ? appNs.liveAgentOf(target) : undefined
    if (isObject(liveAgent)) {
      const injected = typeof teamsNs.injectToAgent === 'function'
        ? teamsNs.injectToAgent(ctx, target, deliveredText)
        : { ok: false, code: 'inject-unavailable', message: 'teams.injectToAgent 不可用' }
      if (injected?.ok === true) return { ok: true, mode: injected.mode ?? 'inject' }
      return {
        ok: false,
        code: statusNorm.textOf(injected?.code) || 'inject-failed',
        message: typeof injected?.message === 'string' ? injected.message : 'inject failed',
      }
    }
    // ② cold 总管：按名解析 → 冷投递 → 唤醒后重试一次（逐次结论由 coldManagerWake 返回）。
    if (typeof appNs.coldManagerWake !== 'function') {
      return { ok: false, code: 'cold-unavailable', message: 'coldManagerWake 不可用' }
    }
    return appNs.coldManagerWake({
      workspace: statusNorm.textOf(workspace),
      sessionId: target,
      chainId: chain,
      managerName: statusNorm.textOf(managerName),
      text: deliveredText,
    })
  }
}

export function applyWire3(app) {
  const { ctx, config } = app
  Object.assign(app, { scopeAuditGateOf })
  // ==== WIRE BODY BEGIN（源 L2762–L3565；仅机械变换）====
  app.contextAttributionDriver = createContextAttributionDriver({
    readState,
    withState,
    notifyLead: (input) => app.leadNotificationFunnel.notifyLead(isObject(input) ? input : {}),
    trace,
    now: () => new Date().toISOString(),
    // L8：长会话内存提醒接线——
    //  · memoryUsage：进程堆采样（判级/文案；与 watchdog `memoryUsageFn` 同源语义）；
    //  · liveAgentOf：仅 live root/lead 才置 `injectOptions.wake`（⛔ cold resume 大会话）；
    //  · wakeGate：复用 L2 同款门（暂停/静默期不唤醒；读不到也 fail-closed）。
    //  · heapLimitBytes（R2-b，2026-12-02）：本进程 V8 堆上限＝判级分母，与 watchdog 同一实现口径
    //    （`getHeapStatistics().heap_size_limit`；⛔ 改宿主 spawn args/⛔ 新配置键/⛔ 读 settings）。
    //    显式注入 ⇒ 生产口径可见可测；求值失败 ⇒ undefined ⇒ 判级按 1.5/1.8GiB 绝对回退（⛔ 假分母）。
    memoryUsage: () => process.memoryUsage(),
    heapLimitBytes: () => {
      try {
        const limit = getHeapStatistics().heap_size_limit
        return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : undefined
      } catch {
        return undefined
      }
    },
    liveAgentOf: app.liveAgentOf,
    wakeGate: (input) => resolveSecretaryWakeGate({ ...(isObject(input) ? input : {}), readState }),
  })
  // 热移除：撤销内存跟踪（本驱动器无 timer；仅清会话表/队列）。
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { app.contextAttributionDriver.dispose() } catch { /* fail-soft */ } })
  } catch (error) {
    trace(`context-attribution dispose effect register failed: ${String(error).slice(0, 120)}`)
  }
  // 会话事件入口：只对**已装饰的 lead/秘书主会话**生效（attachLeadSession 登记；其它会话忽略）。
  app.registerCtxListener('session/event', (session, event) => {
    try {
      const id = session?.header?.id ?? session?.id ?? event?.sessionId
      if (typeof id !== 'string' || id === '') return
      app.contextAttributionDriver.observeSessionEvent(id, event)
    } catch { /* fail-soft：监听器异常不得打断宿主派发 */ }
  })

  // -------------------------------------------------------------------------
  // 早期版本 F5 Ring2（工单；ring-plan §R2）：
  // **scope 创建自动生成初稿 / 新增项自动生成 / item.contextRefs 自动指针 / 幂等早退修复通道**
  // （生成器内核=环1 `host/context-autogen.js`；本段只做装配与 fail-soft 接线）。
  //  - `scopeCreated` hook：先跑既有 P5 `onScopeCreated`（语义不变），再 F5 生成初稿；
  //  - 新增 host hook `scopeItemsChanged`（tools-main 在 scope_sync/scope_add 成功后 fire）⇒ 只对新增 item 生成；
  //  - 修复通道：`scope_create` 幂等命中在 hook 前早退（tools-main）⇒ 在既有 watchdog 巡检锚点
  //    （下方 `workspaceHook` 的 `checkStale` 之后）有界补建缺失骨架（内存签名冷却；⛔ 新 timer/state 键）；
  //  - 全部 fail-soft：失败只 trace，不影响 scope 工具返回值、不阻断 P5、不建票不派单。
  // ⛔ 不改 Q12 审核门 / ⛔ 不做 ack 后刷新（归环3）。
  // -------------------------------------------------------------------------
  app.f5ContextDeps = {
    readState,
    withState,
    appendEvent,
    loadSettings: (workspace) => loadWorkspaceSettings(workspace),
    // Q2 `currentRound`：P5 driver 内存快照（关闭轮基准；读不到 ⇒ 账本兜底由 context-autogen 处理）。
    currentRoundOf: ({ workspace, sessionId }) => {
      try {
        const snapshot = app.contextAttributionDriver.snapshot()
        const rows = Array.isArray(snapshot?.sessions) ? snapshot.sessions : []
        const sid = typeof sessionId === 'string' ? sessionId : ''
        const ws = typeof workspace === 'string' ? workspace : ''
        const hit = (sid === '' ? undefined : rows.find((row) => row?.sessionId === sid))
          ?? (ws === '' ? undefined : rows.find((row) => row?.workspace === ws && row?.tracker !== null))
        return Number.isInteger(hit?.tracker?.roundNo) ? hit.tracker.roundNo : 0
      } catch {
        return 0
      }
    },
    trace: (line) => trace(line),
  }

  // 早期版本 M 环：
  // **唯一压缩触发点 = 链终态里程碑**（去开关后核心常开；顶层工单无链终态不触发）。
  // 触发体（host/milestone-compression.js）：链终态**默认执行 cut**（早期版本 U 删占比门槛）/ **busy 判据=目标 lead 会话宿主 agent
  // 是否空闲**（workspace 任务数只做审计展示，不作 busy 判据；忙 ⇒ 当场 busy 不排队不延迟，等下一次
  // 链终态里程碑再触发）/ 目标=lead(root) 根会话 / 按触发链 provenance 全切 / 审计 compression/performed；
  // 旧四触发点（chain-boundary / manager-memory / chain-cleanup / 每票边界）接线已全部拆除。
  app.runCompressionDelegation = createMilestoneTrigger({
    withState,
    readState,
    appendEvent,
    readSettings: (workspace) => loadWorkspaceSettings(workspace),
    // workspace running+queued：**仅审计展示**（compression/performed.activeTickets），⛔ 不作 busy 判据。
    activeCountsOf: (state) => {
      const counts = selfCheckTaskCountsOf(state)
      return { running: counts.running, queued: counts.queued }
    },
    // busy 判据（attempt2 lead 追加口径）：**目标 lead 会话的宿主 agent 是否空闲**——
    // 与宿主 compaction「manual compaction requires an idle agent」口径一致（agent.status=idle）。
    // 解析不到会话 ⇒ readable:false ⇒ 触发体 fail-closed（code=idle-unreadable，不注入、不猜空闲）。
    idleOf: (sessionId) => {
      try {
        const target = typeof sessionId === 'string' ? sessionId : ''
        if (target === '') return { readable: false, idle: null, status: 'no-session' }
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        const agent = agents !== null && agents !== undefined && typeof agents.get === 'function'
          ? agents.get(target)
          : undefined
        if (agent === null || agent === undefined) return { readable: false, idle: null, status: 'missing' }
        const status = typeof agent.status === 'string' ? agent.status : ''
        return { readable: true, idle: status !== 'running', status: status === '' ? 'unknown' : status }
      } catch {
        return { readable: false, idle: null, status: 'error' }
      }
    },
    contextUsageOf: async (workspace, info) => {
      try {
        const state = await readState(workspace)
        const address = await app.resolveInjectionAddress({
          workspace,
          ...(isObject(info) ? info : {}),
          ...(isObject(state) ? { state } : {}),
          // R3-4：占比读数目标与注入目标同源（里程碑 ⇒ 同样优先链所属 scope 负责会话）。
          preferScopeLead: isObject(info) && info.cause === 'milestone',
        })
        if (address?.ok !== true || typeof address.sessionId !== 'string' || address.sessionId === '') return null
        const usage = app.readManagerContextUsageOfSession(address.sessionId)
        if (usage === null || usage.available !== true) return null
        const ratio = typeof usage.ratio === 'number' && Number.isFinite(usage.ratio) ? usage.ratio : null
        if (ratio === null) return null
        return { ...usage, readable: true, ratio }
      } catch {
        return null
      }
    },
    resolveTarget: async ({ workspace, state, cause, chainId }) => {
      try {
        const address = await app.resolveInjectionAddress({
          workspace,
          ...(isObject(state) ? { state } : {}),
          ...(typeof cause === 'string' && cause !== '' ? { cause } : {}),
          ...(typeof chainId === 'string' && chainId !== '' ? { chainId } : {}),
          // R3-4：唯一启用点——里程碑压缩目标优先=该链所属 scope 的负责会话；
          // 无绑定/非法/歧义 ⇒ `injection-address.js` 回落现状唯一 root（Q7-A，⛔ activeLeadTargetOf）。
          preferScopeLead: cause === 'milestone',
        })
        if (address?.ok !== true || typeof address.sessionId !== 'string' || address.sessionId === '') {
          return { ok: false, sessionId: '', code: typeof address?.code === 'string' ? address.code : 'lead-session-missing' }
        }
        let reportPath = ''
        try {
          const settings = await loadWorkspaceSettings(workspace)
          const archiveDir = archiveSettingsOf(settings).archiveDir
          if (typeof chainId === 'string' && chainId !== '') reportPath = `${archiveDir}/${chainId}.md`
        } catch { /* report path 可选；失败不阻断 */ }
        return {
          ok: true,
          sessionId: address.sessionId,
          source: typeof address.source === 'string' ? address.source : '',
          ...(typeof address.scopeId === 'string' && address.scopeId !== '' ? { scopeId: address.scopeId } : {}),
          reportPath,
        }
      } catch {
        return { ok: false, sessionId: '', code: 'lead-resolve-failed' }
      }
    },
    injectLine: async (sessionId, text) => {
      const liveFirstLine = createLiveFirstLineSender({
        liveInject: (id, line) => teams.injectToAgent(ctx, id, line),
        coldNotice: app.coldNotice,
        trace,
      })
      try {
        const sent = await liveFirstLine({ sessionId, text, hintSessionId: sessionId })
        if (sent?.ok === true) return { ok: true, sessionId, mode: sent.mode ?? null }
        return {
          ok: false,
          sessionId,
          mode: null,
          code: typeof sent?.live?.code === 'string' && sent.live.code !== ''
            ? sent.live.code
            : (typeof sent?.cold?.code === 'string' && sent.cold.code !== '' ? sent.cold.code : 'inject-failed'),
        }
      } catch (error) {
        return { ok: false, sessionId, mode: null, code: `inject-threw:${String(error).slice(0, 120)}` }
      }
    },
    // N-4 R3-4：scope 负责会话目标 cold/不可达 ⇒ **只落看板**（复用既有 watchdog 告警账本/通道；
    // ⛔ 不调 coldNotice/teams.sendToColdMember/不唤醒、⛔ resume）。watchdogRunner 在本闭包之后创建
    // ⇒ 惰性引用 + try/catch（初始化前触发 ⇒ 如实返回失败，不影响压缩主流程）。
    boardAlertOf: async (workspace, alert) => {
      try {
        return await app.watchdogRunner.pushAlert(workspace, alert)
      } catch (error) {
        trace(`milestone compression board alert unavailable: ${String(error).slice(0, 160)}`)
        return { ok: false, code: 'board-alert-unavailable' }
      }
    },
    trace,
    now: () => new Date().toISOString(),
  })

  // L2（归档口径修正 · 归档软归档单例）：
  // 插件自动收尾/轮换归档一律走「非活动优先」——首次 `{ stopActivity: false }`；
  // 会话仍有活动（宿主 WorkspaceActiveSessionError）⇒ 不隐藏、不 kill、fail-soft 延后重试
  // （有界 4 档，见 host/archive-soft.js）；无活动 ⇒ 正常归档隐藏。
  // 单例供 flow（manager 轮换/链终态）与 apply（worker 收尾 / per-ticket 环末）共用；
  // 卸载时 cancelAll 清 timer（照既有 ctx.effect 用法）。
  app.softArchiver = createSoftArchiver({
    archive: async (sessionId, options) => {
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      if (!registry || typeof registry.archiveSession !== 'function') {
        const error = new Error('workspaceRegistry.archiveSession unavailable')
        error.code = 'archive-unavailable'
        throw error
      }
      return registry.archiveSession(sessionId, options)
    },
    trace,
  })
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => { try { app.softArchiver.cancelAll() } catch { /* fail-soft：卸载永不阻断 */ } })
    }
  } catch (error) {
    trace(`archive soft effect register failed: ${String(error)}`)
  }

  app.flow = createFlowCore({
    trace,
    withState,
    readState,
    appendEvent,
    tickets,
    chains,
    workers,
    memory: app.memory,
    notice: app.notice,
    compression: app.compression,
    // R0/X2（2026-12-02）：链清理期压缩失败告知的投递依赖（见文件头注释）。
    //  - `ctx`：flow-core 用它调 `notifyUnticketed(ctx, kind, extra)`（模块级默认通知器；
    //    与 needs_you 合并层共用同一实例 ⇒ 去重窗口同源）；
    //  - `notifyUnticketed`：显式注入同一模块级入口（flow-core 的 `deps.notifyUnticketed(ctx, …)` 调用形态）。
    // 缺这两项时 flow-core 只写看板 info 行（旧行为），⛔ 无票告知不会经站内通知送达 —— 复审已判为阻断。
    ctx,
    notifyUnticketed,
    // 早期环6 A2：统一失败上报的生产投递/告警依赖——
    // ① failureNotify：直接投递到指定会话（teams.injectToAgent → coldNotice 冷唤醒回退；
    // 冷回退失败如实 delivered:false，由 reporter 继续下一层/降级）；
    // ② failureAlert：三层全失败 ⇒ watchdog 告警（看板 attention 可见；缺失 ⇒ 仅事件+trace，不伪造成功）。
    failureNotify: async ({ sessionId, text }) => {
      const target = statusNorm.textOf(sessionId)
      if (target === '') return { delivered: false, reason: 'no-session' }
      // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器；
      // 契约不变：live 成功 mode=agent-inject；冷回退成功 mode=cold.mode??cold；冷失败 reason=cold 码）。
      const liveFirstLine = createLiveFirstLineSender({ liveInject: (id, line) => teams.injectToAgent(ctx, id, line), coldNotice: app.coldNotice, trace })
      const sent = await liveFirstLine({ sessionId: target, text, hintSessionId: target })
      if (isObject(sent.live) && sent.live.ok === true) return { delivered: true, mode: 'agent-inject' }
      if (sent.coldThrew === true) return { delivered: false, reason: 'notify-threw', code: String(sent.coldError).slice(0, 160) }
      const coldResult = isObject(sent.cold) ? sent.cold : {}
      if (coldResult.ok === true) return { delivered: true, mode: typeof coldResult.mode === 'string' ? coldResult.mode : 'cold' }
      return { delivered: false, reason: statusNorm.textOf(coldResult.code) || 'cold-failed' }
    },
    failureAlert: (ws, alert) => (isObject(app.watchdogRunner) && typeof app.watchdogRunner.pushAlert === 'function'
      ? app.watchdogRunner.pushAlert(ws, alert)
      : { ok: false, code: 'watchdog-unavailable' }),
    evaluateCompletion,
    hashFile,
    driver: app.chainDriver,
    reviewEnabled: REVIEW_ENABLED,
    // 早期版本 R4-B1：flow 域漏斗 live-first 回退原语（INSTALLGATE 等；缺省 ⇒ 旧「仅 driver」行为）。
    liveFirstNotice: (input) => app.liveFirstNotice(isObject(input) ? input : {}),
    // 早期版本 R4-B1：I5/I6 调用方补参 —— 链终态/失败上抛前用 notification-address 解析
    // 秘书目标并带审计字段传给 driver（旧 I5/I6 的 assignment origin/链 origin 裸取无账本过滤 ⇒ 可能投总管）。
    resolveSecretaryTarget: (workspace, state, context) => app.resolveLeadNotificationTargetOf(
      typeof workspace === 'string' ? workspace : '',
      isObject(state) ? state : undefined,
      isObject(context) ? context : {},
    ),
    // 早期版本 R4：安装门注入目标 = lead/root（校验型解析；⛔ 不取 chain.originSessionId）。
    startWorker: (workspace, ticket, originSessionId, parentAgent, options) => app.startWorker(workspace, ticket, originSessionId, parentAgent, options),
    resolveMainAgent: (sessionId) => app.resolveMainAgent(sessionId),
    // 早期版本小修：链终态有界补派（注入既有唯一 scheduleDispatchDrain；
    // 与 pause hooks 注入同款，⛔ 不新增第二套 timer）。
    scheduleDispatchDrain: (workspace) => app.scheduleDispatchDrain(workspace),
    injectToManager: (sessionId, text) => teams.injectToAgent(ctx, sessionId, text),
    // 早期版本：里程碑自动退役子代理（默认开；config.agentCleanupOnMilestone=false 关闭）。
    // 早期版本：里程碑存档写入（始终执行；不受 agentCleanupOnMilestone 影响）。
    agentCleanupMilestone: { enabled: app.agentCleanupOnMilestone, run: (params) => app.runAgentCleanup(params), archive: (params) => app.runMilestoneArchive(params) },
    // 早期版本 D2-R2（P3 ⑤）：里程碑上下文清理（链终态/顶层工单终态/scope 归档 ⇒ 按映射归档该任务全部相关上下文
    // + manifest 审计；默认 dryRun，apply 只移不删、由 W 环保留期统一真删）。缺省 ⇒ flow 内 no-op（旧测试零行为变化）。
    contextCleanup: (input) => app.runContextMilestoneCleanup(input),
    // 早期版本 R3：里程碑触发的「面板统一整理固定管道 + 产物两阶段清理」
    // （链终态=cleanupManagerChain；批次收口=顶层工单终态 reportCompletion；同里程碑幂等一次）。
    milestoneOrganize: (params) => app.runMilestoneOrganize(params),
    // 早期版本 / 0.6.30：代码级里程碑「参考文档整理」（顶层工单终态 + 链终态触发）。
    docsTidyMilestone: (workspace, cause) => app.runDocsTidyMilestone(workspace, cause),
    // 早期版本 / 0.6.35 Ring3 C1：里程碑「全量整理 env+habits」一行提示（幂等去重；注入 lead；不改内容）。
    promptLayersMilestone: (workspace, cause, ref) => app.runPromptLayersMilestone(workspace, cause, ref),
    // 早期版本 / 0.6.35 Ring4：压缩执行者上移 lead(root)（链边界/里程碑/总管记忆/cleanup；
    // 幂等键去重；子会话只记 delegatedTo:lead）。
    compressionDelegation: (workspace, input) => app.runCompressionDelegation(workspace, input),
    // 早期版本 / 0.6.38 Ring2：工单/链终态稳定窗口 ⇒ 补注入延后的压缩委派提示（幂等）。
    // 早期版本：完成报告投递依赖（driver.injectOnce 幂等+冷唤醒 → coldNotice 回退）。
    secretaryReport: {
      config: app.secretaryReportConfig,
      injectOnce: app.chainDriver.injectOnce,
      coldNotice: app.coldNotice,
      withState,
      readState,
      trace,
      // 早期版本 R4-B1：SECREPORT 目标收敛到 notification-address（带 trace 留痕；
      // 旧 `secretary-report.js#resolveSecretarySessionId` 直取 origin 无账本/归档过滤 ⇒ 可能投总管）。
      resolveTarget: ({ workspace, state, context } = {}) => app.resolveLeadNotificationTargetOf(
        typeof workspace === 'string' ? workspace : '',
        isObject(state) ? state : undefined,
        isObject(context) ? context : {},
      ),
    },
    // 早期版本：安装审批门开关（per-workspace settings.installApprovalGate）。
    installApprovalGateOf: async (workspace) => {
      try {
        return (await app.effectiveRuntimeConfig(workspace)).installApprovalGate === true
      } catch {
        return false
      }
    },
    // 早期版本 / 0.6.31 Ring1 [D]：链终态总管轮换（per-chain 归档该链总管 + manager/rotated；reuse 不归档）。
    readManagerRotation: (workspace) => app.readManagerRotationMode(workspace),
    // 早期版本 R2 / M2：一链一总管上下文阈值兜底视图（I3 注入附提示；
    // 只读 projcache + 纯策略；不适用 ⇒ undefined）。
    managerContextAdvisoryOf: (input) => app.managerContextAdvisoryOf(input),
    // G2b-2（概念收敛批 R4）：per-chain 动态轮换判定的原始读数与 settings 两键阈值（由既有实现注入）。
    managerContextUsageOf: (input) => app.readManagerContextUsageOfSession(isObject(input) ? input.sessionId : ''),
    readWorkspaceSettings: async (workspace) => (typeof app.readManagerContextThresholds === 'function'
      ? app.readManagerContextThresholds(workspace)
      : {}),
    // 早期版本 C12：审阅授权过滤已归档总管（宿主权威校验用；工具层已去重）。
    archivedSessionIds: () => app.archivedSessionIdsOf(),
    // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 当前环总管解析（I1 审阅请求 / review 门 / 状态卡目标）。
    resolveReviewManager: (input) => app.resolveReviewManagerFor(input),
    // 早期版本 / 0.6.31 Ring2 ⑱升级/⑲：环推进钩子（代码级【进度】行 + per-ticket 换人/归档/状态卡）。
    onRingAdvance: (input) => app.handleRingAdvance(input),
    archiveManagerSession: async (sessionId, options) => {
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      if (!registry || typeof registry.archiveSession !== 'function') {
        const error = new Error('workspaceRegistry.archiveSession unavailable')
        error.code = 'archive-unavailable'
        throw error
      }
      return registry.archiveSession(sessionId, options)
    },
    // L2：自动收尾/轮换归档的软归档入口（stopActivity:false 优先；活动 ⇒ fail-soft 延后重试）。
    softArchiveSession: (sessionId, options) => app.softArchiver.archive(sessionId, options),
    // H2（交接镜像，T-20261202-412）：旧子会话报告/回复抄送新会话的采集器（`createHandoverMirror`）。
    // 装配在 apply-wire-5（handover hook 同区，宿主 agents/归档 provider 同源）；此处只做**惰性转发**——
    // wire-3 先于 wire-5 执行，故每次调用时再取 `app.handoverMirror`（缺省 ⇒ undefined ⇒ flow-core 全 no-op）。
    handoverMirror: {
      capture: (input) => (isObject(app.handoverMirror) && typeof app.handoverMirror.capture === 'function'
        ? app.handoverMirror.capture(input)
        : Promise.resolve(undefined)),
      closeByChainInState: (state, input) => (isObject(app.handoverMirror) && typeof app.handoverMirror.closeByChainInState === 'function'
        ? app.handoverMirror.closeByChainInState(state, input)
        : { ok: true, closed: [] }),
    },
  })

  // 早期环4 attempt2：独立审核会话执行体 = 模块级工厂的真实装配
  // （生产 ctx → get；fake ctx 同一实现，避免单测另造第二套 runner 掩盖装配错误）。
  app.runPauseAuditSession = createPauseAuditSessionRunner({
    get: (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined),
    trace,
  })

  // 早期环 T：**收口审核门**执行体
  // （独立审核 AI；fork 优先继承 lead 已完成轮次上下文）——接线到 tools-main `scope_archive` 的
  // `scopeAudit` hook：结论一致 ⇒ 放行（归档）；不一致 ⇒ 把逐条理由返回 lead；超时/不可用 ⇒ 上报用户 + 不执行。
  app.runScopeAuditSession = createScopeAuditSessionRunner({
    get: (key) => (typeof ctx.get === 'function' ? ctx.get(key) : undefined),
    trace,
  })
  // 早期环 T [Q12]：无活动 scope 创建确认门 + 跳过确认审计（host 单一来源；工具层只接线）。
  app.scopeConfirmHook = createScopeConfirmGate({ readState, appendEvent })
  app.scopeSkipConfirmedHook = createScopeSkipConfirmedLogger({ appendEvent })
  // 早期环 T attempt3 [N6-b 修复｜审阅 r16-T-review.md §A3-N6-b]：收口审核 reject 的 lead **追加**通知
  // 复用既有单一通知漏斗（与暂停审核 reject 同一通道；⛔ 不新造第二套）。
  app.notifyScopeAuditLeadNotice = createScopeAuditLeadNotifier({
    notifyLead: (input) => app.leadNotificationFunnel.notifyLead(isObject(input) ? input : {}),
  })
  app.scopeAuditSeq = 0

  /**
   * **scope 审核门（host 执行体）**：组装输入（lead 上下文 + scope 快照 [+ drop 待消项 / add 拟加项] + 理由）
   * → 独立审核 AI（继承 lead 上下文；fork 优先）→ 落审计事件（requested/approved/rejected/timeout/unavailable）
   * → 结构化返回工具层。
   *
   * 早期环 V：同一执行体支持三种 kind：
   *  - `closure`（T 环既有：收口归档）；
   *  - `drop`（消项软删）/`add`（显式加项）——**复用同一审核门 API**（⛔ 工具层不重复实现审核逻辑）。
   * ⛔ 不替 lead 决定（reject 只返回意见）；⛔ 超时/不可用不默认通过。
   */
  async function scopeAuditGateOf(payload = {}) {
    const p = isObject(payload) ? payload : {}
    const workspace = typeof p.workspace === 'string' ? p.workspace : ''
    const scopeId = statusNorm.textOf(p.scopeId)
    const auditKind = statusNorm.textOf(p.kind) || scopeAudit.SCOPE_AUDIT_KINDS.CLOSURE
    const auditLabel = auditKind === scopeAudit.SCOPE_AUDIT_KINDS.DROP
      ? '消项审核'
      : (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ADD
        ? '加项审核'
        : (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ABANDON ? '废弃审核' : '收口审核'))
    if (workspace === '' || scopeId === '') {
      return { ok: false, code: 'scope/audit-unavailable', needsUser: true, auditId: null, message: `${auditLabel}缺少 workspace/scopeId ⇒ 未审核、未执行（零写入）` }
    }
    if ((auditKind === scopeAudit.SCOPE_AUDIT_KINDS.DROP || auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ABANDON) && !isObject(p.item)) {
      return { ok: false, code: 'scope/audit-unavailable', needsUser: true, auditId: null, message: `${auditLabel}缺少待处理对象快照 ⇒ 未审核、未执行（零写入）` }
    }
    if (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ADD && !Array.isArray(p.proposedItems)) {
      return { ok: false, code: 'scope/audit-unavailable', needsUser: true, auditId: null, message: '加项审核缺少拟加项清单 ⇒ 未审核、未执行（零写入）' }
    }
    const at = new Date().toISOString()
    app.scopeAuditSeq += 1
    const auditId = scopeAudit.nextScopeAuditId(at, app.scopeAuditSeq)
    const scope = isObject(p.scope) ? p.scope : {}
    const view = isObject(p.view) ? p.view : {}
    const items = Array.isArray(scope.items) ? scope.items : []
    // 逐票上下文读取证据（Q12 审核门第 6 项：有 contextRefs 的票是否在 report 里声明读全）。
    const tickets = []
    let state
    try {
      state = await readState(workspace)
    } catch (error) {
      // 早期版本 / v1 兼容退役 R2：Q12 审核上下文读失败不得「缺证据继续审核」
      // ⇒ schema 闸错误直接上抛（审核 fail-closed，零执行）。
      if (isSchemaVersionGateError(error)) throw error
      state = undefined
    }
    try {
      for (const item of items.slice(0, 50)) {
        const ticketId = statusNorm.textOf(item?.ticketId)
        const ticket = ticketId !== '' && isObject(state?.tickets) ? state.tickets[ticketId] : undefined
        if (!isObject(ticket)) continue
        const ticketRefs = Array.isArray(ticket.contextRefs) ? ticket.contextRefs : []
        tickets.push({
          ticketId,
          itemKey: statusNorm.textOf(item?.key),
          status: statusNorm.textOf(ticket.status),
          evidenceCount: Array.isArray(ticket.evidence) ? ticket.evidence.length : 0,
          contextRefs: ticketRefs.slice(0, 40),
          contextRead: isObject(ticket.contextRead) ? ticket.contextRead : null,
          // C4 / 2026-12-01（scope 三件套）：票结果摘要进审核快照（交付声明 claims 的证据来源之一；
          // 仅非空时出现 ⇒ 旧审核快照/事件字节不回归；有界 300）。
          ...(statusNorm.textOf(ticket?.result?.summary) === '' ? {} : { resultSummary: statusNorm.textOf(ticket.result.summary).slice(0, 300) }),
        })
      }
    } catch { /* 快照 best-effort（缺字段不伪造） */ }
    const contextRefs = Array.from(new Set(tickets.flatMap((row) => row.contextRefs))).slice(0, 40)
    // 早期环 F2 [快照字段补全]：相关**未处理** followups（审核标准 5：有无未决项被收口掩盖）。
    // 相关性=scopeId / item.chainId / item.ticketId；done/dismissed 不算未处理。
    const followups = collectScopeAuditFollowupsOf(state, { scopeId, items })
    const leadContext = await readAuditLeadContextDigest({
      workspace,
      // R2：触发时刻最新真实用户原文段（置摘要头部）
      // —— fork 种子只到父级最后 turn/end，触发审核那一轮（含撤销/改口）由本段补齐。
      // 只走宿主官方只读 `sessionQuery.readSession`（⛔ 不读 agent.session 的 deprecated 同步接口）。
      originSessionId: statusNorm.textOf(p.originSessionId),
      sessionQuery: adapterServiceOf(ctx, 'sessionQuery'),
    })
    const dropItem = (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.DROP || auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ABANDON) && isObject(p.item)
      ? {
        key: statusNorm.textOf(p.item.key),
        title: statusNorm.textOf(p.item.title),
        state: statusNorm.textOf(p.item.state),
        reason: statusNorm.textOf(p.item.reason),
        ticketId: statusNorm.textOf(p.item.ticketId) || null,
        chainId: statusNorm.textOf(p.item.chainId) || null,
        // 早期版本 / F9-C R1：废弃证据必须进审核快照/prompt（旧实现只透传 6 字段 ⇒
        // F9-B R4 的 abandon 分支在生产不可达）。只在显式给出时出现 ⇒ 普通 drop 事件/快照字节不回归。
        ...(p.item.abandon === true
          ? {
            abandon: true,
            materialized: p.item.materialized === true,
            targetKind: statusNorm.textOf(p.item.targetKind) || 'scope-item',
            ...(p.item.cascade === true ? { cascade: true } : {}),
            ...(Array.isArray(p.item.terminal)
              ? {
                terminal: p.item.terminal.filter(isObject).slice(0, 10).map((row) => ({
                  kind: statusNorm.textOf(row.kind),
                  id: statusNorm.textOf(row.id),
                  status: statusNorm.textOf(row.status),
                })),
              }
              : {}),
            ...(Array.isArray(p.item.targetTickets)
              ? {
                targetTickets: p.item.targetTickets.filter(isObject).slice(0, 20).map((row) => ({
                  id: statusNorm.textOf(row.id),
                  status: statusNorm.textOf(row.status),
                  ...(row.current === true ? { current: true } : {}),
                })),
              }
              : {}),
          }
          : {}),
      }
      : undefined
    const proposedItems = auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ADD && Array.isArray(p.proposedItems) ? p.proposedItems.filter(isObject).slice(0, 100) : undefined
    await appendEvent(workspace, {
      kind: scopeAudit.SCOPE_AUDIT_EVENTS.REQUESTED,
      at,
      auditId,
      kindOfAudit: auditKind,
      scopeId,
      title: statusNorm.textOf(scope.title).slice(0, 200),
      reason: statusNorm.textOf(p.reason).slice(0, 500),
      note: statusNorm.textOf(p.note).slice(0, 500),
      contextRefCount: contextRefs.length,
      ticketCount: tickets.length,
      // 早期环 V [Q18 ⑬]：drop/add 审计带动作对象（closure 不出现这些字段 ⇒ 旧事件字节兼容）。
      ...(dropItem === undefined ? {} : { itemKey: dropItem.key, itemState: dropItem.state }),
      ...(proposedItems === undefined ? {} : { proposedKeys: proposedItems.map((row) => statusNorm.textOf(row.key)).filter((key) => key !== '').slice(0, 100) }),
      timeoutMs: scopeAudit.SCOPE_AUDIT_TIMEOUT_MS,
      needsLeadReview: true,
      originSessionId: statusNorm.textOf(p.originSessionId) || null,
    })
    let outcome
    try {
      outcome = await app.runScopeAuditSession({
        workspace,
        auditId,
        kind: auditKind,
        scopeId,
        scope,
        view,
        sourceDocs: Array.isArray(p.sourceDocs) ? p.sourceDocs : [],
        reason: statusNorm.textOf(p.reason),
        note: statusNorm.textOf(p.note),
        originSessionId: statusNorm.textOf(p.originSessionId),
        leadContext,
        contextRefs,
        tickets,
        followups,
        ...(dropItem === undefined ? {} : { item: dropItem }),
        ...(proposedItems === undefined ? {} : { proposedItems, idempotentKeys: Array.isArray(p.idempotentKeys) ? p.idempotentKeys : [] }),
        parentAgent: isObject(p.agent) ? p.agent : undefined,
        timeoutMs: scopeAudit.SCOPE_AUDIT_TIMEOUT_MS,
      })
    } catch (error) {
      outcome = { ok: false, code: 'audit-session-failed', reason: `${auditLabel}执行失败：${error instanceof Error ? error.message : String(error)}` }
    }
    // 早期环 T attempt2 [N1]：结算映射收口到可单测纯函数 `scopeClosureAuditSettlementOf`
    // （事件字段/告警/返回体与 D1–D3 的 fake hook 语义一致，改由本执行体统一产出）。
    // 早期环 T attempt3 [N6-b]：reject ⇒ **追加** lead 注入（复用既有单一通知漏斗；同步返回仍保留
    // reasons/reasonsText/needsLead/leadNextSteps，二者并存不替代）。注入结果并入事件/返回体（可核）。
    // 早期环 V [Q18 ⑬]：drop/add 复用同一结算/通知路径（auditKind 透传；closure 文案不变）。
    const settlement = scopeClosureAuditSettlementOf({ auditId, scopeId, outcome, auditKind })
    const leadNotice = await app.notifyScopeAuditLeadNotice({
      workspace,
      auditId,
      scopeId,
      auditKind,
      originSessionId: statusNorm.textOf(p.originSessionId),
      scopeLeadSessionId: statusNorm.textOf(scope.leadSessionId),
      scopeChainIds: items.map((item) => statusNorm.textOf(item?.chainId)).filter((id) => id !== ''),
      settlement,
    })
    if (isObject(leadNotice) && Array.isArray(settlement.events) && settlement.events.length > 0) {
      settlement.events[0].leadNotice = leadNotice
    }
    for (const event of settlement.events) await appendEvent(workspace, event)
    if (isObject(settlement.alert)) {
      try {
        if (isObject(app.watchdogRunner) && typeof app.watchdogRunner.pushAlert === 'function') {
          await app.watchdogRunner.pushAlert(workspace, { ...settlement.alert, at: new Date().toISOString() })
        }
      } catch (error) {
        trace(`scope audit alert failed: ${String(error)}`, workspace)
      }
    }
    return isObject(leadNotice) ? { ...settlement.toolResult, leadNotice } : settlement.toolResult
  }

  // 早期环1 G1：resume wake 路径的账本一致性执行器（wake 成功后
  // 真启动校验 → queued→running 回写 / 明确放弃；attempts 不追加；事件复用既有 kind）。依赖全部注入，
  // 单测可换 fake（纯执行器在 host/dispatch-reliability.js，可独立单测）。
  app.wakeResumeReconciler = createWakeResumeReconciler({
    withState,
    readState,
    appendEvent,
    getTicket: (state, ticketId) => tickets.getTicket(state, ticketId),
    transition: (state, live, status, extra) => tickets.transition(state, live, status, extra),
    statusOf: (ticket) => statusNorm.fromTicketStatus(ticket?.status),
    verifyWorkerStart: (input) => app.verifyWorkerStartForWake(input),
    recordWorkerAlias: (input) => app.recordWorkerAliasAudit(input.sessionId, input.ticketId, input.reason, input.workspace),
    trace,
    now: () => new Date().toISOString(),
  })

  // 冷总管唤醒单例（resume 反向恢复用；live 注入仍由 wakeManager 内既有分支处理，行为不变）。
  // 按名解析/冷投递/唤醒后重试的依赖全部注入：ctx 宿主服务 + 既有 teams 冷通道；
  // 归档集合复用 workspace-registry 单一来源（已归档会话不唤醒，由 plan 直接 respawn）。
  app.coldManagerWake = createColdManagerWake({
    ctx,
    teamsApi: teams,
    trace,
    archivedSessionIdsOf: () => app.archivedSessionIdsOf(),
    getAgentController: () => adapterServiceOf(ctx, 'sessionController'),
    // 审阅非阻断 ①：按名解析候选限**同工作区**（candidateWorkspaceOf 只读）与**同链 owner**树
    //（chain.ownerSessionId＝链的用户侧会话锚点；读不到/不 live ⇒ fail-open，保持旧行为）。
    candidateWorkspaceOf: (sessionId) => app.candidateWorkspaceOf(sessionId),
    chainOwnerOf: async ({ workspace, chainId }) => {
      if (workspace === '' || chainId === '') return ''
      try {
        const state = await readState(workspace)
        return effectiveChainOwnerOf(state?.chains?.[chainId], state)
      } catch {
        return ''
      }
    },
    now: () => Date.now(),
  })

  // C-20261205-192 R1（审阅 B2）：总管唤回 live+cold 单次入口（装饰在工厂内一次完成；
  // 此处只创建一次闭包，调用时再取 app.liveAgentOf / app.coldManagerWake）。
  const wakeManagerDelivery = createManagerWakeDelivery({ ctx, app, teamsApi: teams })

  // 早期环3：统一暂停/恢复执行体（单例）——
  // 工具面 setToolHooks.pauseScope/resumeScope 与看板 chain.pause/chain.start 共用同一实例。
  // 内部依赖（hasActiveWorkerOf/isWorkerLiveOf/continueChainAfterResume/replayPausedReport 等）均为
  // apply 作用域内函数声明（调用时已就绪）；状态置位 + 审计在同一 withState 事务，补推在事务之后。
  app.pauseResumeHooks = createPauseResumeHooks({
    withState,
    appendEvent,
    trace,
    hasActiveWorker: (ticket) => app.hasActiveWorkerOf(ticket),
    isWorkerLive: (ticket) => app.isWorkerLiveOf(ticket),
    continueChainAfterResume: (workspace, chainId) => app.continueChainAfterResume(workspace, chainId),
    scheduleDispatchDrain: (workspace) => app.scheduleDispatchDrain(workspace),
    replayReport: (workspace, ticketId) => app.replayPausedReport(workspace, ticketId),
    restoreReviewHandoff: (input) => app.flow.restoreReviewHandoff(input),
    // 宿主服务只读探测（注入式：工厂内不引用宿主 ctx；缺省 ⇒ undefined）。
    serviceOf: (name) => adapterServiceOf(ctx, name),
    // 早期环1 G1：wake 成功后的账本一致性回写（queued→running / 明确放弃）。
    reconcileWorkerWake: (input) => app.wakeResumeReconciler(input),
    now: () => new Date().toISOString(),
    // 早期环4：暂停审核 AI 门依赖 ——
    // ① 独立审核会话执行体（按需创建 `pause-audit-<auditId>` 子会话，审完归档；与 lead/总管不同 sessionId）；
    // ② 超时/不可用告警落既有 watchdog 账本（看板 attention 可读；`watchdogRunner` 初始化在本函数后，调用时已就绪）；
    // ③ 超时阈值（默认 pause-audit.PAUSE_AUDIT_TIMEOUT_MS；超时=不暂停+告警，由既有 watchdog 巡检扫描驱动）。
    runPauseAudit: (input) => app.runPauseAuditSession(input),
    pushPauseAuditAlert: (ws, alert) => (isObject(app.watchdogRunner) && typeof app.watchdogRunner.pushAlert === 'function'
      ? app.watchdogRunner.pushAlert(ws, alert)
      : Promise.resolve({ ok: false, code: 'watchdog-unavailable' })),
    pauseAuditTimeoutMs: pauseAudit.PAUSE_AUDIT_TIMEOUT_MS,
    // 早期环 T attempt3 [N6-a 修复]：暂停审核 **reject** 的 lead 主动通知 —— 复用既有**单一通知漏斗**
    // （因果目标解析 → 注入 → 审计留痕；与 watchdog/escalation/scope 收口同一通道，⛔ 不新造第二套）。
    notifyLead: (input) => app.leadNotificationFunnel.notifyLead(isObject(input) ? input : {}),
    // 早期版本b R4
    // pause 全层级（subagents=interrupt）执行体依赖 ——
    // 取消原语复用 workers.cancelTurn（= stop 的取消段，⛔ 不走注销终态）；恢复走原会话续跑（workers.resumeTurn）
    // / 总管唤回（teams.injectToAgent）；任一能力缺失 ⇒ 执行体返 degraded:true + 明细（⛔ 不假报已停）。
    readState,
    // 早期版本 B2：cold 总管归档判断依赖（归档命中 ⇒ 不唤醒，直接 respawn-manager）+
    // 命名 helper 只读事实（归档 seeds / 归档 session 集合；组装期就绪，调用时 apply 已完成）。
    archivedSessionIds: () => app.archivedSessionIdsOf(),
    readArchiveManagerSeeds: (workspace) => managers.readArchiveManagerSeeds(workspace),
    listWorkspaceWorkers: (workspace) => {
      try {
        const active = typeof workspace === 'string' && workspace !== ''
          ? workspace
          : (typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined)
        const rows = workers.listWorkers()
        const scoped = typeof active === 'string' && active !== ''
          ? rows.filter((record) => isObject(record) && workers.workerBelongsToWorkspace(record, active))
          : rows
        return scoped.map((record) => ({ sessionId: record.sessionId, ticketId: record.ticketId, status: record.status }))
      } catch {
        return []
      }
    },
    listLiveSessions: (workspace) => {
      try {
        const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
        if (agents === null || agents === undefined || typeof agents.list !== 'function') return []
        const workspaceKey = workers.workspaceCompareKeyOf(workspace)
        const out = []
        for (const agent of agents.list()) {
          if (!isObject(agent)) continue
          const sessionId = typeof agent.id === 'string' ? agent.id : ''
          if (sessionId === '') continue
          // worker 会话=可交叉核对/补入对象（须属本工作区）；其它会话（总管）只作为存活事实供查表，
          // 候选集合仍严格来自账本（state.managers/chain.managers），避免误伤用户会话。
          const worker = workers.isWorkerSession(sessionId) === true
          let cwd = ''
          if (worker) {
            try { cwd = String(headerOfAgent(agent).cwd ?? '') } catch { cwd = '' }
            if (workspaceKey !== '' && workers.workspaceCompareKeyOf(cwd) !== workspaceKey) continue
          }
          out.push({
            sessionId,
            status: typeof agent.status === 'string' ? agent.status : '',
            worker,
            ticketId: worker ? (workers.ticketIdOfSession(sessionId) ?? null) : null,
          })
        }
        return out
      } catch {
        return []
      }
    },
    cancelWorkerTurn: async ({ sessionId, ticketId }) => {
      const reference = typeof ticketId === 'string' && ticketId !== ''
        ? ticketId
        : (typeof sessionId === 'string' ? sessionId : '')
      if (reference === '') return { ok: false, code: 'bad-target', message: '缺少 ticketId/sessionId' }
      const result = await workers.cancelTurn(ctx, reference, { reason: 'pause' })
      if (result?.ok === true) return result
      // 注册表无记录但 live agent 仍在（live 交叉核对命中/重启后）：直接 agent.cancel（同样不注销会话）。
      const agent = app.liveAgentOf(typeof sessionId === 'string' ? sessionId : '')
      if (isObject(agent) && typeof agent.cancel === 'function') {
        try {
          agent.cancel({ kind: 'user' }, { keepInbox: true })
          return { ok: true, ticketId: ticketId ?? null, sessionId: sessionId ?? null, mode: 'agent-cancel' }
        } catch (error) {
          return { ok: false, code: 'cancel-failed', message: `agent.cancel: ${String(error)}` }
        }
      }
      return {
        ok: false,
        code: statusNorm.textOf(result?.code) || 'cancel-failed',
        message: typeof result?.message === 'string' ? result.message : 'cancelTurn failed',
      }
    },
    cancelManagerTurn: async ({ sessionId }) => {
      const agent = app.liveAgentOf(typeof sessionId === 'string' ? sessionId : '')
      if (!isObject(agent) || typeof agent.cancel !== 'function') {
        return { ok: false, code: 'cancel-unavailable', message: `manager agent ${String(sessionId ?? '')} not live or cancel unavailable` }
      }
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: true })
        return { ok: true, mode: 'agent-cancel' }
      } catch (error) {
        return { ok: false, code: 'cancel-failed', message: `agent.cancel: ${String(error)}` }
      }
    },
    resumeWorkerTurn: async ({ sessionId, ticketId, text }) => {
      const reference = typeof ticketId === 'string' && ticketId !== ''
        ? ticketId
        : (typeof sessionId === 'string' ? sessionId : '')
      if (reference === '') return { ok: false, code: 'bad-target', message: '缺少 ticketId/sessionId' }
      // C-20261205-192 R1（审阅 B1 修复）：续跑唤醒文本＝统一 inject 信封（kind=resume）。
      // live 续跑投**装饰后文本**（同时 workers.resumeTurn 单次入口也做同一装饰，幂等不叠）；
      // cold / 直投 live 分支复用下方同一 `deliveredText`。
      const deliveredText = decorateInjectText(String(text ?? ''), {
        injectKind: 'resume',
        ...(typeof ticketId === 'string' && ticketId !== '' ? { ticketId } : {}),
      })
      const result = await workers.resumeTurn(ctx, reference, deliveredText, {})
      if (result?.ok === true) return result
      const agent = app.liveAgentOf(typeof sessionId === 'string' ? sessionId : '')
      if (!isObject(agent)) {
        // 早期版本 D2-R1：**worker 非 live（interrupt dispose / DSH 重启后冷会话）
        // ⇒ 先补冷唤醒（同会话续跑：上下文/已写文件/工具面都在）**——照抄 wakeManager cold 分支，复用既有冷通道
        // `teams.resolveLiveSender`（sender 不得=target，DSH 拒自投）+ `teams.sendToColdMember`；⛔ 不新造通道/不伪成功，
        // 失败码如实归一（cold-unresolvable / cold-no-sender / cold-send-failed / cold-unavailable）。
        // 失败由调用方（resumeScope）回退按票重派（paused→queued + drain）。
        const target = statusNorm.textOf(sessionId)
        if (target === '') return { ok: false, code: 'bad-session', message: '缺少 sessionId' }
        const sender = typeof teams.resolveLiveSender === 'function'
          ? teams.resolveLiveSender(ctx, target, { excludeSessionId: target })
          : undefined
        if (!isObject(sender)) {
          return { ok: false, code: 'cold-no-sender', message: '无可用 live sender（排除目标自身后）' }
        }
        if (typeof teams.sendToColdMember !== 'function') {
          return { ok: false, code: 'cold-unavailable', message: 'teams.sendToColdMember 不可用' }
        }
        let cold
        try {
          cold = await teams.sendToColdMember(ctx, sender, target, deliveredText)
        } catch (error) {
          return { ok: false, code: 'cold-send-failed', message: error instanceof Error ? error.message : String(error) }
        }
        if (cold?.ok === true) {
          return { ok: true, mode: typeof cold.channel === 'string' && cold.channel !== '' ? cold.channel : 'subagents-cold' }
        }
        const rawCode = statusNorm.textOf(cold?.code) || 'cold-send-failed'
        const code = rawCode === 'target-unresumable'
          ? 'cold-unresolvable'
          : (rawCode === 'send-failed' ? 'cold-send-failed' : (rawCode === 'teams-unavailable' ? 'cold-unavailable' : rawCode))
        return { ok: false, code, message: statusNorm.textOf(cold?.message) || undefined }
      }
      const message = {
        id: `superagent:pause-resume:${Date.now()}`,
        role: 'user',
        // 注入来源标记 + 统一 inject 信封（kind=resume；装饰已在函数入口完成，幂等不叠加）。
        content: [{ type: 'text', text: deliveredText }],
        source: { kind: 'agent-message', form: 'relay' },
      }
      try {
        if (typeof agent.followup === 'function') { agent.followup(message); return { ok: true, mode: 'followup' } }
        if (typeof agent.steer === 'function') { agent.steer(message); return { ok: true, mode: 'steer' } }
        if (typeof agent.inject === 'function') { agent.inject(message); return { ok: true, mode: 'inject' } }
        return { ok: false, code: 'resume-unavailable' }
      } catch (error) {
        return { ok: false, code: 'resume-failed', message: String(error) }
      }
    },
    // C-20261205-192 R1（审阅 B2 修复）：wakeManager **入口统一装饰一次**（kind=resume），
    // live/cold 两分支共用同一装饰后文本（生产实现见模块级 createManagerWakeDelivery）。
    wakeManager: async (input) => wakeManagerDelivery(input),
  })

  /**
   * 早期版本 R3：安装门结算里程碑 —— 恢复（resume）成功清安装门（gateCleared）⇒ 面板统一整理 +
   * 产物两阶段清理一次（cause=`install-gate-settled`；同里程碑幂等；fail-soft 不阻断恢复结果）。
   * 之所以包 wrapper：board chain.start 与工具面 `superagent_resume` 共用同一 `pauseResumeHooks.resumeScope`。
   */
  app.resumeScopeWithMilestone = async (input) => {
    const result = await app.pauseResumeHooks.resumeScope(input)
    try {
      const changedChains = isObject(result) && isObject(result.changed) && Array.isArray(result.changed.chains) ? result.changed.chains : []
      const gateCleared = (isObject(result) && result.gateCleared === true)
        || changedChains.some((row) => isObject(row) && row.gateCleared === true)
      const workspace = isObject(input) && typeof input.workspace === 'string' ? input.workspace : ''
      const chainId = isObject(input) && typeof input.id === 'string' ? input.id : ''
      if (gateCleared === true && workspace !== '') {
        await app.runMilestoneOrganize({ workspace, trigger: 'install-gate-settled', cause: 'install-gate-settled', ref: chainId })
      }
    } catch (error) {
      trace(`install-gate-settled milestone organize failed (fail-soft): ${String(error)}`)
    }
    return result
  }

  // ==== WIRE BODY END ====
}