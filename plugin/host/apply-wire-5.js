// apply-wire-5.js — O2-R4：apply 下半段「decoration/face/board/watchdog-start/scope-closure/tool-hooks/tail」整段外移（纯移动+app 容器；R4 环）
//
// 来源：R3 末态 plugin/index.js apply 体 REST 区 L3436–L4787（R4 共 2 段；本段 1352 行）；
// 机械变换（仅以下规则，函数体逻辑不改；与 R3 同口径，lead 已确认延续）：
//   ① 顶层 const/let 声明 → app.<同名> 属性赋值；无 init let → 删声明、首个赋值即 app.<同名> =；
//   ② 被移出变量/函数引用 → app.<同名>（简写属性 → key: app.x）；ctx 为 app 解构出的同名单例引用；
//   ③ 函数声明原样保留（保持 apply 内 hoisting 语义），wire 顶部 Object.assign 发布到 app；
//   ④ 模块级名字（PLUGIN_VERSION / planChainContinuation / convertParentAssignmentToDone）→ app.<同名>；
//   ⑤ 必要 import 自原模块（与 index 同源；不改导出面）；R3 插入的 tail publish 行删除（声明已直接 app.x 赋值）。
//   ⑥ wire 包装头尾（本头 + 解构 + 发布 + 函数尾）。⛔ wire 内不 new 单例、无模块级可变状态。

import { readArchivedWorkerSeeds } from './agents-cleanup.js'
import { announcementMetaOf } from './announcement.js'
import { ARTIFACT_RETENTION_SETTING_KEY } from './artifact-retention.js'
import { createScopeBindingLeadNotifier } from './audit-pure.js'
import { installBoard, loadSettings as loadWorkspaceSettings } from './board.js'
import { ascendCallerRootOf, ascendToTopLevelAgent } from './chain-advance.js'
import { scopeOfChain } from './chain-authority.js'
import * as chains from './chain.js'
import { ensureScopeContextTasks, refreshContextAfterAck } from './context-autogen.js'
import { buildBreakdownFromLive, buildBreakdownFromState } from './context-breakdown.js'
import * as contextExportModule from './context-export.js'
import * as contextInjectModule from './context-inject.js'
import { mergeCostSnapshot, summarizeCost } from './cost.js'
import { installDecoration } from './decorate.js'
import { planChainOwnerSessionId } from './dispatch-retry.js'
import { createHandoverSilentDeliverer } from './handover-silent.js'
import { createHandoverMirror } from './handover-mirror.js'
import { createHandover, readHandoverEventTail } from './handover.js'
import { isObject, projectRootOf } from './index-helpers.js'
import { reconcileJournal } from './journal.js'
import * as managerRotation from './manager-rotation.js'
import { RING_MANAGER_AUTOREG_CODES, resolveRingManagerAutoRegister } from './ring-manager-autoreg.js'
import { createLiveFirstLineSender } from './notice-senders.js'
import { notificationTraceAuditOf, notificationTraceEventFieldsOf } from './notification-address.js'
import { notify } from './notifier.js'
import { layerStatusForBoard } from './prompt-layers.js'
import { collectReferenceDocs } from './reference-docs.js'
import { createRevertCaptureBindingOf } from './revert-capture-binding.js'
// C5（环边界与收口）：工单 stop ⇒ 该票回退单元收口（`postKind:'stopped'`；事务外、永不抛）。
// R2：ticket_stop 合并为 paused ⇒ 本接线不再关闭回退环（closeRevertRing 由真终局路径使用）。
import { applyRestartRecovery } from './restart-recovery.js'
import * as scopeAudit from './scope-audit.js'
import * as scopeClosure from './scope-closure.js'
import * as scopes from './scopes.js'
import { runningLongRunsOf } from './session-badges.js'
import { buildSessionCleanupDeps, listPurgedSessionIds, runSessionCleanup } from './session-cleanup.js'
import { installManagerFace, installSessionFace, isSuperagentAgent } from './session-face.js'
import { probeHostSessionUsage, SESSION_USAGE_REASON } from './session-usage.js'
import { buildSettingsReadonly, resolveSettingsList } from './settings-catalog.js'
import * as statusNorm from './status-normalize.js'
import { appendEvent, readState, resolveWorkspace, withState } from './storage.js'
import { CATALOG_STATS_MAX_NODES, flattenCatalogTree } from './subagent-catalog.js'
import * as teams from './teams.js'
import * as tickets from './tickets.js'
import { setHookTrace, setToolHooks } from './tools-main.js'
import { createWorkerTools } from './tools-worker.js'
import { trace, traceAt } from './trace.js'
import * as workers from './workers.js'
import { createSessionWorkspaceResolver } from './workspace-resolvers.js'
import { agentWorkspaceRootOf } from './workspace-root.js'
import { existsSync } from 'node:fs'

export function applyWire5(app) {
  const { ctx } = app
  Object.assign(app, { dispatchCreatedTicket, kickBootMaintenance })
  // ==== WIRE BODY BEGIN（源 L3436–L4787；仅机械变换）====

  /**
   * A3-2 一致性校验用：若本会话**已在某链注册过某环**，返回该 (chainId, ring) 这对**无歧义**事实。
   * 唯一线索 = `chain.managers[]` 里未归档、且 sessionId 相等的行。⛔ 不猜环号、⛔ 不看会话名、⛔ 不用 pending 线索
   * （`managersPending` 实际形状是 `{ringCount, at}`，不含 sessionIds；且「链空登记」无法区分第几环总管）。
   * 多于一条命中 ⇒ `session-ambiguous`（⛔ 不挑）；零命中 ⇒ `session-unregistered`（缺失补写交手动路径）。
   * @returns {{ok:true, chainId:string, ring:number}|{ok:false, code:string}}
   */
  function locateRegisteredRingOf(input = {}) {
    try {
      const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
      if (sessionId === '') return { ok: false, code: 'session-missing' }
      const chains = Array.isArray(input.chains) ? input.chains.filter(isObject) : []
      const hits = []
      for (const chain of chains) {
        const chainId = typeof chain.id === 'string' ? chain.id.trim() : ''
        if (chainId === '') continue
        // 本地只读归一（⛔ 不写回、⛔ 不产出名字）：normalizeChainManagers 语义的最小子集
        const rows = (Array.isArray(chain.managers) ? chain.managers : []).filter(isObject)
        const row = rows.find((item) => typeof item.sessionId === 'string'
          && item.sessionId.trim() === sessionId
          && (item.archivedAt === undefined || item.archivedAt === null || item.archivedAt === '')
          && Number.isInteger(Number(item.ring)) && Number(item.ring) > 0)
        if (row !== undefined) hits.push({ chainId, ring: Number(row.ring) })
      }
      if (hits.length === 1) return { ok: true, ...hits[0] }
      if (hits.length > 1) return { ok: false, code: 'session-ambiguous' }
      return { ok: false, code: 'session-unregistered' }
    } catch {
      return { ok: false, code: 'locator-error' }
    }
  }

  /**
   * Decoration (早期 scoped 版)：
   * - 主会话：只装饰 fwsuperagent 会话（mainGate）；onMainDecorated → 装会话面（提示词/工具/
   *   guard，scoped 到 agent.ctx）+ 档案注入。其它 preset 的主会话直接跳过（DSH 原生）。
   * - 执行者会话（worker- 前缀）：保持原逻辑（worker 提示词/工具白名单/guard）。
   */
  
  try {
    // A3-2 可测性：把传给 `installDecoration` 的**同一份** options 暴露到 `app.decorationOptions`
    // （只读引用，⛔ 不改安装器行为；m121 据此驱动真实 `onManagerDecorated` 回调，而不是测替身）。
    const decorationOptions = {
      rescanOnInstall: true,
      // A11（T-20261202-443）：安装后补装 live 会话的结果必须**可见**（旧实现失败静默，
      // 重载后 f028a735 再没被 attach 却无任何 trace ⇒ 无法诊断）。只加诊断行，不改行为。
      onAdopt: (info) => {
        try {
          trace(`decoration adopt try=${info?.attempts ?? '?'} reason=${info?.reason ?? '-'} source=${info?.source ?? 'none'} scanned=${info?.scanned ?? 0} decorated=${info?.decorated ?? 0} skipped=${info?.skipped ?? 0} failed=${info?.failed ?? 0} bindings=${info?.bindings ?? 0}`)
        } catch { /* fail-soft：诊断失败不影响装配 */ }
      },
      mainGate: (agent) => isSuperagentAgent(ctx, agent),
      // C4（T-20261204-588，打回第 2 次 · 阻断 1）**捕获绑定的生产装配点**（总管面 + main 面）：
      // 旧装配不传 ⇒ `decorate.js` 的两面捕获只 trace、不落盘（打回实测：`grep captureBinding` 装配侧 0 处）。
      // 票号口径：该会话在账本里所管**未归档链**的 `chain.ticketIds[chain.cursor]`（当前环票）；取不到 ⇒
      // `null` ⇒ 本次不捕获（skip('no-ticket')，⛔ 拿会话名当票号）。归属判据/读账本见 host/revert-capture-binding.js。
      // ⚠ 同一注入器同时服务 main 面（`buildGuard(kind='main')`，即秘书/lead 的装饰路径）——它是主会话，
      //   不是总管，故归属判据必须**同时**认「本会话所建/所拥有的链」（role 内约定，见该模块 JSDoc）。
      captureBinding: createRevertCaptureBindingOf({ role: 'manager', trace }),
      // 早期版本：worker 面项目公告（默认不注入；settings.workspaceAnnouncementWorkers=true 才注入）。
      workerAnnouncement: (agent) => app.announcementForWorker(agent),
      // 早期版本 R2 B1：执行者面**条件注册** `superagent_longrun_host`——
      // 能力=同一 `handleLongrunHost`（sessionFaceCore.longrunHost，与总管面/秘书面/lead 面同源；⛔ 不写第二套）。
      // 缺失/非函数 ⇒ decorate 侧 fail-soft 不装（不抛）；⛔ 不自动启动进程（工具只登记+注入一行）。
      workerLongrunHost: app.sessionFaceCore.longrunHost,
      workerTools: createWorkerTools({
        onReport: app.onReport,
        onAsk: app.onAsk,
        // 早期版本 A①：身份解析 = 注册表/别名/派生基名 + 账本反查（fail-closed）；
        // 旧 `ticketIdOf`（严格 registry 查找）保留为 handler 内部第一步由 resolver 实现。
        resolveIdentity: (execution) => app.resolveWorkerIdentityForTool(execution),
      }),
      // 早期版本 A①③：执行者会话被装饰（派发/续会话/唤醒补装）⇒ 幂等补登记别名 + 审计事件。
      onWorkerAlias: (info) => {
        try {
          const workspace = projectRootOf(info?.cwd) ?? (typeof info?.cwd === 'string' ? info.cwd : '')
          void app.recordWorkerAliasAudit(info?.sessionId, info?.ticketId, info?.reason ?? 'decorated', workspace).catch(() => {})
        } catch { /* fail-soft */ }
      },
      onMainDecorated: (agent, view, addDisposer) => {
        try {
          const face = installSessionFace({ ctx, agent, core: app.sessionFaceCore })
          // M6 反向卸载：把会话面的 dispose 交给 decoration binding；preset 切走 / release 时撤销。
          if (typeof addDisposer === 'function' && typeof face?.dispose === 'function') addDisposer(face.dispose)
          trace(`session-face ${agent?.id} ok=${face.errors.length === 0} prompt=${face.prompt} tools=${face.ticketTools} guard=${face.guard} announce=${face.announce?.present === true ? face.announce.hash16 : 'none'}`)
        } catch (error) {
          trace(`session-face failed ${agent?.id}: ${String(error)}`)
        }
        // 早期版本 D2-R3（P5）：lead/秘书主会话挂接**上下文划分驱动器**（异步读会话日志取 P3 同口径基准；
        // 失败 fail-soft 不阻断会话面；仅主会话面挂接 ⇒ 执行者/总管会话不产 round 唤醒）。
        try {
          const workspaceOfMain = app.resolveWorkspaceSyncOf(agent)
          const sessionIdOfMain = typeof agent?.id === 'string' ? agent.id : ''
          if (typeof workspaceOfMain === 'string' && workspaceOfMain !== '' && sessionIdOfMain !== '') {
            void app.contextAttributionDriver.attachLeadSession({ sessionId: sessionIdOfMain, workspace: workspaceOfMain, agent }).catch(() => {})
          }
        } catch (error) {
          trace(`context-attribution attach failed ${agent?.id}: ${String(error)}`)
        }
        // A3（T-20261205-643）/ R1（T-20261205-676）：**全局 lead 已彻底删除**。
        // 原 `recordFromAgent(...)`（单值主源 + 多 root attach 记录的唯一生产写点）、
        // `leadSessionCandidatesOf/resolve/resolveCandidates` 与 attach 守卫均已删除；
        // 本路径只 trace（历史诊断行），不再落盘、⛔ 无兼容引用。
        try {
          trace(`lead-session attach disabled ${agent?.id}: code=global-lead-canceled source=root-attach (A3 stop-write)`)
        } catch { /* fail-soft：诊断失败不阻断会话面 */ }
        app.injectMemoryIndex(agent).catch(() => {})
      },
      // 早期版本：Team teammate（总管）会话面。
      // 早期版本b：装 MANAGER_PROMPT 段 + 19 个工具（含 superagent_review）+ guard，
      // **不注入档案**（总管只读档案，落档是插件+秘书门禁职责，§4.2）。
      onManagerDecorated: (agent, view, addDisposer) => {
        try {
          const face = installManagerFace({ ctx, agent, core: app.sessionFaceCore })
          if (typeof addDisposer === 'function' && typeof face?.dispose === 'function') addDisposer(face.dispose)
          // 早期版本 R5-L：agent header 工作区候选收口 workspace-root。
          const workspaceOfAgent = agentWorkspaceRootOf(agent)
          const line = `manager-face ${agent?.id} ok=${face.errors.length === 0} section=${face.section} tools=${face.tools} memoryTools=${face.memoryTools} guard=${face.guard} announce=${face.announce?.present === true ? face.announce.hash16 : 'none'}`
          if (workspaceOfAgent !== '') traceAt(workspaceOfAgent, line)
          else trace(line)
        } catch (error) {
          trace(`manager-face failed ${agent?.id}: ${String(error)}`)
        }
        // 早期版本 [D]：per-chain new manager 装好面 ⇒ 补派 queued manager 票（agent/created 命中路径）。
        try {
          if (typeof agent?.id === 'string' && agent.id !== '') {
            void app.dispatchQueuedManagerTicketsFor(agent.id, { reason: 'manager-decorated' }).catch(() => {})
          }
        } catch { /* fail-soft */ }
        // A3-2（2026-12-02）：per-ticket **一致性校验**（兜底补偿，非主路径；主路径 = 建环事务内注册）。
        // ⛔ 不改上面 per-chain 补派逻辑、⛔ 不新增通知通道。
        // 口径：装饰层只拿到 (agent, view, addDisposer)，**没有环号外锚** ⇒ 只认「会话已在某链 chain.managers[]」这一
        // 无歧义事实（此处环号由已有注册行确定，⛔ 不猜）；判 already-registered ⇒ 零写零事件。
        // ⛔ 禁止「未注册 ⇒ 按最小未注册环/名字反查补写」：装饰层无法区分「第 1 环总管」与「第 2 环总管」，
        //   那等于授权 §二-2 明令禁止的猜环号（反证见 `.superagent/tmp/chainux/ring-2-report.md` §三 与
        //   `_tmp/probe-a3-2-guess.mjs`）。缺失补写一律交手动 `supervisor_chain_managers_set` 路径（现通知不变）。
        // 判定/环号校验全部经环1 单源 `resolveRingManagerAutoRegister`（⛔ 不自拼名字、⛔ 不直接调 perTicketManagerNameOf）。
        void (async () => {
          const sessionId = typeof agent?.id === 'string' ? agent.id.trim() : ''
          if (sessionId === '') return
          const workspace = agentWorkspaceRootOf(agent)
          if (workspace === '') return
          try {
            const mode = await app.readManagerRotationMode(workspace)
            // ④ 非 per-ticket 先早退（per-chain / reuse / 未知 ⇒ 零注册、零事件）。
            if (managerRotation.isPerTicketRotation(mode) !== true) {
              trace(`ring-manager-autoreg ${sessionId} code=${RING_MANAGER_AUTOREG_CODES.modePerChain} none`)
              return
            }
            const state = await readState(workspace)
            const chainMap = isObject(state?.chains) ? state.chains : {}
            const chainsOf = Object.values(chainMap).filter((row) => isObject(row))
            const locator = locateRegisteredRingOf({ sessionId, chains: chainsOf })
            if (locator.ok !== true) {
              // 未判定（无线索/歧义）⇒ 零写零事件，保留现 `manager-face-skip` 通知与手动路径。
              trace(`ring-manager-autoreg ${sessionId} code=${locator.code} none`)
              return
            }
            const chain = chainMap[locator.chainId] ?? chainsOf.find((row) => row.id === locator.chainId)
            // ③ 单源判定（显式传 sessionId；环号来自**已有注册行**，不是猜的）。
            const verdict = resolveRingManagerAutoRegister({ chain, ring: locator.ring, mode, sessionId })
            if (verdict.action !== 'register') {
              // already-registered ⇒ 零写零事件（这是本补偿段的唯一正常结局）
              trace(`ring-manager-autoreg ${sessionId} code=${verdict.code ?? 'none'} none chain=${locator.chainId} ring=${locator.ring}`)
              return
            }
            // 走到这里 = 该环注册行属于本会话但**归档过**或状态不一致 ⇒ 不自动改写，只留可见 trace（⛔ 猜）。
            trace(`ring-manager-autoreg ${sessionId} code=consistency-mismatch none chain=${locator.chainId} ring=${locator.ring}`)
          } catch (error) {
            // ⑦ 整体 fail-soft：校验失败绝不影响装饰/派单/手动路径。
            trace(`ring-manager-autoreg ${sessionId} failed: ${String(error)}`)
          }
        })()
      },
      // 早期版本：teammate 归属不满足（其它工作区/读不到）
      // 时只落一行 trace，**不装总管面**；判定本身在 host/teams.js managerFaceAttribution。
      // 早期版本 [A]：归属 skip ⇒ 记录 pending 并延迟补装（500ms/1500ms/5000ms ≤3 次；竞态真机样本
      // = agent/created 时 tree 名尚不可解析、1s 后派单时已可解析）。
      onManagerSkip: (info) => {
        try { traceAt(String(info?.cwd ?? ''), `manager-face-skip ${info.sessionId} code=${info.code}`) } catch { trace(`manager-face-skip ${info?.sessionId} code=${info?.code}`) }
        try {
          if (typeof info?.sessionId === 'string' && info.sessionId !== '' && info.code !== 'bad-agent') {
            // 早期环14（N）：重试路径经单源入口；cwd（=agent 工作区）随 context 透传 ⇒ 失败可见且可归因。
            app.scheduleManagerFaceRetry(info.sessionId, {
              reason: `agent-created-skip:${info.code ?? 'unknown'}`,
              context: { workspace: String(info?.cwd ?? '') },
            })
          }
        } catch { /* fail-soft */ }
      },
      // 早期版本：归属命中来源 trace（state=本工作区注册表 / tree=live 树名 /
      // env=SUPERAGENT_FORCE_MANAGER 救援）， 真机验收按这一行判定走哪条路。
      // 早期版本 [任务单 A②]：命中即 upsert 持久注册表（async best-effort；此后 tickets/chains 被归档清空
      // 也不会丢失总管身份）。
      // 早期版本 [B]：cwd 随 info 带出（写 agent 自己工作区的注册表）+ [A] 命中后补装重试。
      onManagerSource: (info) => {
        const line = `manager-face-source ${info.sessionId} via=${info.via}${info.name ? ` name=${info.name}` : ''}${info.cwd ? ` cwd=${info.cwd}` : ''}`
        try { traceAt(String(info?.cwd ?? ''), line) } catch { trace(line) }
        void app.recordManagerFromAttribution(info).catch(() => {})
        // A 触发点②（attribution 成功后）：延迟一次幂等补装（避免与当前装饰路径抢绑定）。
        // 早期环14（N）：经单源入口；cwd（=agent 工作区）随 context 透传。
        try {
          app.scheduleManagerFaceRetry(info.sessionId, {
            reason: 'attribution-recorded',
            delaysMs: [500, 2000],
            context: { workspace: String(info?.cwd ?? '') },
          })
        } catch { /* fail-soft */ }
      },
    }
    app.decoration = installDecoration(ctx, decorationOptions)
    try { app.decorationOptions = decorationOptions } catch { /* 只读暴露失败不影响装配 */ }
    trace(`decoration installed: ${app.decoration?.snapshot?.()?.bindings ?? '?'} bindings`)
  } catch (error) {
    // ⚠ 别把错误吞成不可诊断：真实 TypeError 文本写进日志（此前只写 'decoration failed: …'，
    // 装配失败原因不可见；m121 实测过 `app.sessionFaceCore` 缺省导致的静默漏装）。
    trace(`decoration failed: ${String(error)}${error instanceof Error && typeof error.stack === 'string' ? ` | ${error.stack.split('\n').slice(0, 3).join(' | ')}` : ''}`)
  }


  // G-P0-1：decoration 的绑定（会话面工具/提示段/guard/pre-step 监听）挂在
  // **agent.ctx** 的 fiber 上，不受本插件 fiber 卸载影响 ⇒ 必须显式 dispose。全库此前 0 调用点
  // （R1 E02）。dispose 自身幂等/永不抛（decorate.js）；热启动后新 decoration 从空绑定开始。
  if (app.decoration && typeof app.decoration.dispose === 'function') {
    try {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => () => {
          try { app.decoration?.dispose?.() } catch { /* fail-soft：卸载永不阻断 */ }
        })
      }
    } catch (error) {
      trace(`decoration dispose effect register failed: ${String(error)}`)
    }
  }

  try {
    if (app.decoration) workers.configureWorkers(ctx, { decoration: app.decoration })
    trace('workers configured')
  } catch (error) {
    trace(`workers configure failed: ${String(error)}`)
  }

  // G-P1-1：worker 模块级注册表/别名/消息序号在卸载时归零
  // （热启动不读上一代残留：旧 worker 记录不再被当成"进行中"，别名不再映射旧票）。
  try {
    if (typeof ctx.effect === 'function' && typeof workers.disposeWorkerModuleState === 'function') {
      ctx.effect(() => () => { try { workers.disposeWorkerModuleState() } catch { /* fail-soft */ } })
    }
  } catch (error) {
    trace(`workers dispose effect register failed: ${String(error)}`)
  }

  // M3 board: host HTTP routes consumed by the sidebar page. On a cold boot the plugin
  // may apply before the webServer service is active, so install is deferred/retried.
  // NOTE: 看板是 profile 级 UI（host HTTP + client 面板），不改会话行为；按 早期 口径保留全局，
  // 不做 preset 级隐藏（client 侧要做逐会话判断，留待后续需求）。
  app.boardInstalled = false
  /**
   * 早期版本：看板 workspace 解析改为 **每次请求都尝试一次**（`await` 解析结果）——
   * 未命中含 `.superagent/state.json` 的目录时**不缓存 fallback**，下一请求继续重扫；
   * 命中后由 resolver 缓存权威结果，后续请求直接返回。配合 apply 末尾的多次预热重试
   * （300ms / 1.5s / 5s），重启后不做写操作也能在第 1–2 次请求拿到正确工作区。
   */
  app.boardWorkspace = async () => {
    const resolved = await app.workspaceResolver.boardWorkspace()
    // 早期版本 / 0.6.31 Ring2 ⑬：看板命中的工作区加入已知集合（多工作区巡检来源③）。
    if (typeof resolved === 'string' && resolved !== '') {
      try { app.noteKnownWorkspace(resolved) } catch { /* fail-soft */ }
    }
    return resolved
  }

  /**
   * 早期版本：按**调用会话**解析工作区（看板权威来源）。
   * 只读（live agent → sessionQuery → session store），解析不到返回 undefined ⇒ board 回 409，
   * **绝不回退全局/其它工作区**；无 sessionId 的旧请求仍走 boardWorkspace()（trace board/global-workspace）。
   */
  app.rawResolveWorkspaceForSession = createSessionWorkspaceResolver({ ctx, trace })
  app.resolveWorkspaceForSession = async (sessionId) => {
    const resolved = await app.rawResolveWorkspaceForSession(sessionId)
    const workspace = typeof resolved === 'string' ? resolved : (isObject(resolved) && typeof resolved.workspace === 'string' ? resolved.workspace : '')
    if (workspace !== '') { try { app.noteKnownWorkspace(workspace) } catch { /* fail-soft */ } }
    return resolved
  }
  // 早期版本：看板活动心跳 —— watchdog 最近 tick 时间（进程内记录；未启动 ⇒ null）。
  app.watchdogRef = null
  app.boardOptions = {
    // 早期版本：看板手动盘点/补跑 + 已归档/archive 统计只读回调。
    onAgentsCleanup: (input) => app.runAgentCleanup({ ...input, cause: 'manual' }),
    // O5-R2（D4）：看板 `cleanup.list`/`cleanup.trash` 已随回收站下线 ⇒ 不再向看板注入会话清理执行体
    // （工具面 `superagent_session_cleanup` 的 hook 见下文 `sessionCleanup`）。
    // 早期版本 R3：面板统一整理管道**人工入口**（board action `panel.organize`；用户显式说「整理面板」时
    // 执行一次，属用户指令非自动触发；自动触发只走里程碑）。默认 dryRun（看板 action 参数控制）。
    panelOrganize: (input) => app.runMilestoneOrganize({
      workspace: typeof input?.workspace === 'string' ? input.workspace : '',
      trigger: typeof input?.trigger === 'string' && input.trigger !== '' ? input.trigger : 'manual',
      cause: typeof input?.cause === 'string' && input.cause !== '' ? input.cause : 'manual',
      ref: typeof input?.ref === 'string' ? input.ref : '',
      dryRun: input?.dryRun !== false,
      force: true,
    }),
    // 早期版本 C5：settings 保存（并发上限等变化）⇒ 触发 drain（幂等；看板 POST /settings 后回调）。
    onSettingsSaved: async ({ workspace, changed, settings } = {}) => {
      try { app.scheduleDispatchDrain(workspace) } catch { /* fail-soft */ }
      // 早期版本 R3：artifactRetentionDays 改后**即时生效**（运行期逐次读 settings；⛔ 不重启/不立即清理，
      // 只影响下一次里程碑的产物清理）——只记 trace，不触发管道（触发面只里程碑）。
      try {
        if (Array.isArray(changed) && changed.includes(ARTIFACT_RETENTION_SETTING_KEY)) {
          trace(`settings artifactRetentionDays updated: ${settings !== null && typeof settings === 'object' ? settings[ARTIFACT_RETENTION_SETTING_KEY] : '?'}（下一次里程碑生效；⛔ 不立即清理）`)
        }
      } catch { /* fail-soft */ }
      // 早期版本 C9c：设置写入审计——新增 `watchdogPanelAlerts`（默认 hidden=lead-first；
      // shown 恢复面板告警行）等设置变更落 `settings/updated` 事件（只记 changed 键名 + 面板告警可见性，不记全部值）。
      try {
        if (Array.isArray(changed) && changed.length > 0 && typeof workspace === 'string' && workspace !== '') {
          await appendEvent(workspace, {
            kind: 'settings/updated',
            workspace,
            changed: changed.filter((key) => typeof key === 'string').slice(0, 50),
            watchdogPanelAlerts: settings !== null && typeof settings === 'object' && typeof settings.watchdogPanelAlerts === 'string'
              ? settings.watchdogPanelAlerts
              : null,
            at: new Date().toISOString(),
          })
        }
      } catch { /* 审计 best-effort：失败不阻断设置保存 */ }
    },
    // 早期版本 C10 ⑳：看板 dismiss 单条 watchdog 告警（写 state.watchdog.dismissed + 审计事件
    // `watchdog/dismissed`；TTL 24h 内该 key 不再重复告警/注入）。
    onWatchdogDismiss: (input) => app.watchdogRunner.dismissAlert(
      typeof input?.workspace === 'string' ? input.workspace : '',
      typeof input?.key === 'string' ? input.key : '',
      { by: 'board', reason: typeof input?.reason === 'string' ? input.reason : '' },
    ),
    archivedSessionIds: app.archivedSessionIdsOf,
    archiveSeeds: (ws) => readArchivedWorkerSeeds(ws),
    // O5-R2（D3）：面板子代理区**四数**数据面——分母=DSH `subagentCatalog` 全量；已删除=purge manifests（只读）。
    // 回收站列已随 Q1 下线，不再提供 trashed 输入。
    agentsCatalogProvider: async (workspace, state) => {
      const result = {
        catalog: { available: false, reason: 'catalog-unreadable' },
        purged: { available: false, ids: [], reason: 'purged-unreadable' },
      }
      // ① DSH catalog 全量：root/lead 会话（校验型 resolver；解析不到 ⇒ 标不可用，不猜）。
      try {
        // R1（T-20261205-676）：目录根只认**未归档 scope 的 lead**（⛔ 不再回退工作区 lead 单例）。
        const scopeLeads = Array.isArray(state?.scopes)
          ? [...new Set(state.scopes
            .filter((row) => isObject(row) && row.archivedAt === undefined && row.archived !== true)
            .map((row) => (typeof row.leadSessionId === 'string' ? row.leadSessionId.trim() : ''))
            .filter((id) => id !== ''))]
          : []
        const rootSessionId = scopeLeads.length === 1 ? scopeLeads[0] : ''
        if (rootSessionId !== '') {
          const tree = await flattenCatalogTree(rootSessionId, (sessionId) => app.subagentCatalogReader.read(sessionId), { maxNodes: CATALOG_STATS_MAX_NODES })
          result.catalog = {
            available: true,
            members: (Array.isArray(tree.members) ? tree.members : []).map((row) => ({ sessionId: row.sessionId })),
            truncated: tree.truncated === true,
            scanned: Number.isInteger(tree.scanned) ? tree.scanned : null,
            source: 'host-api:sessionQuery+projcache',
          }
        } else {
          result.catalog = { available: false, reason: scopeLeads.length === 0 ? 'scope-lead-missing' : 'scope-lead-ambiguous' }
        }
      } catch (error) {
        result.catalog = { available: false, reason: String(error?.message ?? error).slice(0, 160) }
      }
      // ② purge manifests（已删除；manifest 可查、不可恢复；供面板「已删除」列）。
      try {
        const listed = await listPurgedSessionIds({ workspace })
        result.purged = listed.ok === true
          ? { available: true, ids: listed.ids }
          : { available: false, ids: [], reason: typeof listed.code === 'string' ? listed.code : 'purged-unavailable' }
      } catch (error) {
        result.purged = { available: false, ids: [], reason: String(error?.message ?? error).slice(0, 160) }
      }
      return result
    },
    resolveWorkspace: app.boardWorkspace,
    resolveWorkspaceForSession: app.resolveWorkspaceForSession,
    trace,
    // 早期版本 / 0.6.31 Ring1 [C]：看板已知工作区路径的 trace 直达各工作区 `.superagent/tmp/plugin-apply.log`。
    traceAt,
    memory: app.memory,
    guard: { installed: true, maxBlockingWaitMs: 0 },
    workersProvider: () => workers.listWorkers(),
    allowActions: true,
    heartbeatAt: () => {
      try {
        const status = app.watchdogRef?.status?.()
        return status !== null && typeof status === 'object' && status.lastScanAt !== undefined ? status.lastScanAt : null
      } catch {
        return null
      }
    },
    // 早期版本 / 0.6.31 Ring2 ⑬：看板心跳也暴露 selfCheck/多区扫描诊断（只读，客户端可选展示）。
    watchdogStatusProvider: () => {
      try { return app.watchdogRunner.status() } catch { return null }
    },
    // 早期版本 / 0.6.31 Ring2 ⑰：会话行递归运行数徽标
    // （GET /superagent/api/session-badges；严格工作区隔离由 board route 的 resolveWorkspaceForRequest 保证）。
    sessionBadgesProvider: (workspace, sessionId) => app.sessionBadgesReader.read(workspace, sessionId),
    // 长跑可见性 R1：看板活动快照「长跑」只读区（复用 runningLongRunsOf 单一判定来源：
    // execution.state==='running' + jobs 权威（有 jobId）/落盘 mtime 证据（无 jobId）；⛔ 不新轮询/不写 state）。
    activityLongRunsProvider: async (workspace, state) => {
      try {
        const rows = isObject(state) && Array.isArray(state.longRuns) ? state.longRuns.filter(isObject) : []
        // 候选：running 且未完成（⛔ done/cancelled/failed、无 execution 的待执行行一律不算在跑）。
        const candidates = rows.filter((row) => {
          const execution = isObject(row.execution) ? row.execution : null
          if (execution === null) return false
          if (statusNorm.textOf(execution.state) !== 'running') return false
          return statusNorm.textOf(execution.finishedAt) === ''
        })
        // 无在跑候选 ⇒ 不查宿主 jobs（看板 8s 轮询零额外 IO；返回体无 rows ⇒ 快照不出现 longRuns 区）。
        if (candidates.length === 0) return { available: true, active: 0, rows: [] }
        // 有 jobId 的行：按 owner（injectedTo → claimedBy）取宿主 jobs 权威快照。
        const owners = []
        const pointerFreshById = {}
        for (const row of candidates) {
          const execution = isObject(row.execution) ? row.execution : {}
          if (statusNorm.textOf(execution.jobId) !== '') {
            const owner = statusNorm.textOf(row.injectedTo) || statusNorm.textOf(execution.claimedBy)
            if (owner !== '' && !owners.includes(owner)) owners.push(owner)
          }
        }
        const jobs = app.jobsBundleOfOwners(owners)
        // 无 jobId 的行：只读 stat 落盘指针 mtime 作为在跑证据（陈旧/越界 ⇒ 不计）。
        for (const row of candidates) {
          const execution = isObject(row.execution) ? row.execution : {}
          if (statusNorm.textOf(execution.jobId) !== '') continue
          const id = statusNorm.textOf(row.id)
          if (id === '') continue
          try { pointerFreshById[id] = await app.pointerFreshOf(workspace, row.outputPointer) } catch { pointerFreshById[id] = false }
        }
        const running = runningLongRunsOf(candidates, { sessionId: '', jobs, pointerFreshById, nowMs: Date.now() })
        return {
          available: true,
          active: running.active,
          rows: running.rows,
          jobsAvailable: jobs.available === true,
          ...(running.unverified > 0 ? { unverified: running.unverified } : {}),
          ...(jobs.available !== true ? { degraded: true } : {}),
        }
      } catch {
        return { available: false, active: 0, rows: [], reason: 'longruns-provider-failed' }
      }
    },
    // 早期版本 [任务单 C]：board「继续」按钮 = resume + 补推（与 chainStarted hook 同口径，幂等）。
    onChainStarted: ({ workspace, chainId }) => app.continueChainAfterResume(workspace, chainId),
    // 早期环3：看板 chain.pause/chain.start 走统一暂停/恢复核心
    // （与工具面同一实例；在飞执行者只打 pauseRequested，resume 按 pausedFrom 恢复 + 补推）。
    onPauseScope: (input) => app.pauseResumeHooks.pauseScope({ workspace: input?.workspace, scope: 'chain', id: input?.id, originSessionId: 'board', ...(typeof input?.note === 'string' ? { note: input.note } : {}) }),
    onResumeScope: (input) => app.resumeScopeWithMilestone({
      workspace: input?.workspace,
      scope: 'chain',
      id: input?.id,
      originSessionId: 'board',
      ...(typeof input?.note === 'string' ? { note: input.note } : {}),
      ...(isObject(input?.installApproval) ? { installApproval: input.installApproval } : {}),
      // board「继续」= 显式放行（hold-next-ring 等设计内暂停也由 lead/秘书点继续放行；安装门仍需 installApproval）。
      ...(input?.allowDesignPauseReasons === true ? { allowDesignPauseReasons: true } : {}),
    }),
    // 早期版本：看板暴露项目公告注入元数据（与 superagent_status.announcement 同源）。
    announcementProvider: (workspace) => announcementMetaOf(workspace),
    // 早期版本 Ring3 C2：panel.tidy 审计（events.jsonl `panel/tidy`；不动账本）。
    appendEvent: (workspace, event) => appendEvent(workspace, event),
    // 早期版本 Ring3 C1：env+habits 分层只读视图（看板/盘点路径：board#promptLayers）。
    promptLayersProvider: (workspace, state) => layerStatusForBoard(workspace, { state }),
    // F11/R4：
    // 看板 CONTEXT BREAKDOWN **只读** provider —— 复用面板既有刷新节奏（GET /board），⛔ 不新增轮询/推送/通道。
    //  - 有绑定会话 live agent + 宿主 tokenMeter ⇒ 用 `measure(session).nodes` 的每节点 heuristicTokens
    // 分类求和（surface 口径；**不读会话日志**）→ `buildBreakdownFromLive`；
    //  - 否则 ⇒ state 只读回退（`buildBreakdownFromState`；tokens.available:false，⛔ 不伪造）。
    //  - 全程 fail-soft；不写 state/事件/settings，不改压缩行为。
    compressionBreakdownProvider: (workspace, state, breakdownOptions = {}) => {
      const sessionId = isObject(breakdownOptions) && typeof breakdownOptions.sessionId === 'string' ? breakdownOptions.sessionId : ''
      const milestoneSkip = isObject(breakdownOptions) && isObject(breakdownOptions.milestoneSkip) ? breakdownOptions.milestoneSkip : null
      //  / X1-5：请求级 `generatedAt`（board installBoard 传入）⇒ live/state 两路同一时钟，
      // 与看板快照顶层时钟同源（缺失 ⇒ 两路沿用 context-breakdown 的既有墙钟缺省，行为不变）。
      const generatedAt = isObject(breakdownOptions) && typeof breakdownOptions.generatedAt === 'string' && breakdownOptions.generatedAt !== ''
        ? breakdownOptions.generatedAt
        : undefined
      let measurement = null
      let eventAt = null
      try {
        const agent = sessionId === '' ? undefined : app.liveAgentOf(sessionId)
        const meter = typeof ctx.get === 'function' ? ctx.get('tokenMeter') : undefined
        if (isObject(agent) && isObject(meter) && typeof meter.measure === 'function') measurement = meter.measure(agent.session)
        const session = isObject(agent) ? agent.session : undefined
        if (isObject(session) && typeof session.eventAt === 'function') eventAt = (seq) => session.eventAt(seq)
      } catch {
        measurement = null
        eventAt = null
      }
      if (isObject(measurement) && typeof eventAt === 'function') {
        return buildBreakdownFromLive({ state, sessionId, measurement, eventAt, milestoneSkip, ...(generatedAt === undefined ? {} : { generatedAt }) })
      }
      return buildBreakdownFromState(state, { sessionId, milestoneSkip, ...(generatedAt === undefined ? {} : { generatedAt }) })
    },
    // 早期版本：项目参考文档模块（只给链接元数据）+ cost（只总 token/不可得如实标）。
    // 早期版本 R9/H2 [R4-07]：传**已加载 settings**（settings.archiveDir 覆盖时「存档」组扫正确目录；
    // provider 内单源归一 = archive-store.archiveSettingsOf，缺省 DEFAULT_ARCHIVE_DIR）。
    referenceDocsProvider: (workspace, settings) => collectReferenceDocs(workspace, { settings }),
    // 早期版本 R2 [H4]：面板底部只读「设置」区投影 —— 纯派生自 R1 schema + GET /board 已加载的 settings 结果；
    // ⛔ 不二次读文件、不写文件/账本/事件、不新增可写设置面（面板只有只读行 + 「改法：对话」）。
    // 早期版本 R9/C（D1）：平台容量经 platformCapacityOf 注入（maxConcurrent 显示真实容量；读不到 ⇒ 该键省略）。
    settingsReadonlyProvider: (workspace, loaded) => buildSettingsReadonly(loaded, app.platformCapacityOf()),
    // 早期版本 / 0.6.30：cost = 绑定会话真实用量（官方 host 入口优先 → projcache 后备）
    // + 本工作区合计（60s 缓存 + 文件数上限 + 时间预算，partial 如实标注）；旧 summarizeCost(state) 作兜底（B4 不删）。
    costProvider: async (workspace, state, costOptions = {}) => {
      const sessionId = isObject(costOptions) && typeof costOptions.sessionId === 'string' ? costOptions.sessionId : ''
      let sessionUsage
      if (sessionId !== '') {
        try { sessionUsage = await probeHostSessionUsage(ctx, sessionId) } catch { sessionUsage = null }
        if (!isObject(sessionUsage) || sessionUsage.available !== true) {
          try { sessionUsage = await app.sessionUsageReader.readSessionUsage(sessionId) } catch { sessionUsage = undefined }
        }
      }
      if (!isObject(sessionUsage)) {
        sessionUsage = {
          available: false,
          reason: SESSION_USAGE_REASON,
          source: null,
          sessionId: sessionId === '' ? null : sessionId,
          seq: null,
          totals: null,
          cacheHitPercent: null,
          checkedPath: null,
          note: sessionId === '' ? '无绑定会话（board 未传 sessionId；不回落全局）' : undefined,
        }
      }
      let workspaceTotals
      try {
        workspaceTotals = await app.sessionUsageReader.listWorkspaceSessions(workspace)
      } catch {
        workspaceTotals = { ok: false, available: false, reason: SESSION_USAGE_REASON, sessionCount: 0, totalTokens: null, sessions: [], partial: false, note: '工作区合计读取异常（fail-soft）' }
      }
      return mergeCostSnapshot({ sessionUsage, workspaceTotals, legacy: summarizeCost(state) })
    },
  }
  app.tryInstallBoard = (scope) => {
    if (app.boardInstalled) return true
    try {
      const board = installBoard(scope && typeof scope.get === 'function' ? scope : ctx, app.boardOptions)
      if (board && board.ok === true) {
        app.boardInstalled = true
        trace(`board routes: ${board.routes?.length ?? 0} @ ${board.basePath}`)
        return true
      }
      trace(`board pending: ${board?.code ?? 'unknown'}`)
    } catch (error) {
      trace(`board install failed: ${String(error)}`)
    }
    return false
  }
  app.tryInstallBoard()
  if (!app.boardInstalled && typeof ctx.inject === 'function') {
    try {
      ctx.inject(['webServer'], (webCtx) => { tryInstallBoard(webCtx) })
    } catch (error) {
      trace(`board inject failed: ${String(error)}`)
    }
  }
  if (!app.boardInstalled) {
    let boardTries = 0
    const boardTimer = setInterval(() => {
      boardTries += 1
      app.tryInstallBoard()
      if (app.boardInstalled || boardTries >= 40) clearInterval(boardTimer)
    }, 500)
    boardTimer?.unref?.()
    // G-P2-2：安装轮询的卸载清理（最多 20s 的轮询不得在卸载后继续）。
    try {
      if (typeof ctx.effect === 'function') ctx.effect(() => () => { try { clearInterval(boardTimer) } catch { /* best-effort */ } })
    } catch (error) {
      trace(`board timer dispose effect register failed: ${String(error).slice(0, 120)}`)
    }
  }

  // =========================================================================
  // 早期版本 / 0.6.31 Ring2 ⑬
  // 多工作区 watchdog 巡检（替代旧单工作区 `createWatchdog` 接线；`watchdog.js` 纯函数保持不动）。
  //  - 每轮：枚举全部已知工作区 → readState + scanAlerts（+ ⑯ spawn 检测）→ 三落点
  //    （`watchdog/alert` 事件 / 本区 `state.watchdog` / 注入本区 lead）；⑭ 升级 tick 同轮；
  //  - 20min 周期自检：汇总全部已知工作区异常 ⇒ 各 lead 一行摘要+指针（无异常静默）；
  //  - 定时器 `.unref()` 不阻退出；ctx.effect 释放。
  // =========================================================================
  try {
    app.watchdogRef = app.watchdogRunner
    void app.watchdogRunner.start().then((started) => {
      trace(`watchdog runner started: scan=${started?.scanIntervalMs ?? '?'}ms selfCheck=${started?.selfCheckIntervalMs ?? 'off'}`)
    }).catch((error) => trace(`watchdog runner start failed: ${String(error)}`))
    ctx.effect(() => () => app.watchdogRunner.stop())
    trace('watchdog started (multi-workspace runner)')
  } catch (error) {
    trace(`watchdog failed: ${String(error)}`)
  }

  // =========================================================================
  // 早期版本 S 环：**scope 自动放行驱动已彻底删除**（scope 只入账；
  // 建票唯一入口=lead 显式 `superagent_scope_release`，走下方 `ticketCreated` hook 同一派发链）。
  // 本区块仅保留「统一建票派发分发体」——不被任何周期驱动调用。
  // =========================================================================
  /**
   * 早期环1：**统一建票派发分发体**——`superagent_ticket_create` 的 `ticketCreated` hook 与
   * `superagent_scope_release` 手动放行共用同一实现（route=manager ⇒ assignManagerTicket；executor ⇒ startWorker；
   * ⛔ 不另造派发路径、不得只写 state 不派发）。
   *
   * 早期版本 F6 环3：建票即注入任务 ctx——
   *  - route=manager ⇒ assign 前用 `context-inject.js#buildTicketManagerCardInjection` 构造注入块（收件方=总管
   *    400K），交 `teams.buildManagerAssignmentCard(ticket, {contextInjection})` 渲染；
   *  - 幂等：进程内 `ctxTicketCardInjectedKeys`（键=`CTXINJECT:<chainId|ticket:票号>:manager:<taskKey>:<ring>`）
   * 首投成功才 mark；同票重试/重复派发 ⇒ 审计 mode=deduped、⛔ 重复注入；
   *  - route=executor ⇒ 执行者任务卡不在 F6 范围（workers.js 6000 字符上限 + 执行者已有 contextRefs 必读段）
   *    ⇒ **只回调用方返回体**，这里只 trace 边界；4-① 超阈值时正文经 hook/injectOnce 兜底投给调用方会话；
   *  - fail-soft：构造/投递任何失败只 trace，⛔ 阻断派发。
   * @returns {Promise<object>} 派发结果（fail-soft；异常由调用方 catch）
   */
  app.ctxTicketCardInjectedKeys = new Set()
  async function dispatchCreatedTicket({ workspace, ticket, originSessionId, agent, contextInject }) {
    if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
    const descriptor = isObject(contextInject) && contextInject.attempted === true ? contextInject : undefined
    if (ticket?.route === 'manager') {
      let cardOptions
      let pendingKey = ''
      let preparedTaskKeyOf = ''
      if (descriptor !== undefined) {
        try {
          const prepared = await contextInjectModule.buildTicketManagerCardInjection({
            workspace,
            ticketId: ticket.id,
            chainId: typeof ticket.chainId === 'string' ? ticket.chainId : '',
            contextInject: descriptor,
          })
          if (prepared.attempted === true) {
            const gate = contextInjectModule.ctxInjectOnceGateOf({ key: prepared.key, seen: app.ctxTicketCardInjectedKeys })
            if (gate.skip === true) {
              trace(`ctx-inject ticket ${ticket.id}: manager-card deduped (${gate.key})`)
              try {
                await appendEvent(workspace, contextInjectModule.contextInjectionAuditOf({
                  chainId: typeof ticket.chainId === 'string' ? ticket.chainId : '',
                  ticketId: ticket.id,
                  role: 'manager',
                  taskKey: prepared.taskKey,
                  mode: 'deduped',
                  ok: true,
                  reason: 'deduped',
                  delivery: 'manager-card',
                }))
              } catch { /* 审计 best-effort（不阻断派发） */ }
            } else {
              cardOptions = { contextInjection: prepared.text }
              pendingKey = prepared.key
              preparedTaskKeyOf = typeof prepared.taskKey === 'string' ? prepared.taskKey : ''
              try { await appendEvent(workspace, prepared.auditEvent) } catch { /* 审计 best-effort（不阻断派发） */ }
            }
          }
        } catch (error) {
          trace(`ctx-inject ticket manager-card ${ticket.id} failed: ${String(error).slice(0, 200)}`)
        }
      }
      const assigned = await app.assignManagerTicket(workspace, ticket, originSessionId, agent, cardOptions)
      if (cardOptions !== undefined && pendingKey !== '' && assigned?.ok === true) {
        contextInjectModule.ctxInjectMarkSeenOf({ key: pendingKey, seen: app.ctxTicketCardInjectedKeys })
        // C-20261205-192 R1 §4.3：记录「该票卡内已嵌入同 taskKey 的 ctx 全文」——
        // 链创建后的 manager 漏斗 ctx 同 taskKey 时跳过（进程内 map；重启丢失 ⇒ 保守双投）。
        contextInjectModule.markAssignmentCardCtxTaskKeyOf(ticket.id, preparedTaskKeyOf)
      }
      return { ok: true, route: 'manager', dispatched: true, ...(cardOptions === undefined ? {} : { contextInjected: true }) }
    }
    if (ticket?.route === 'executor') {
      if (descriptor !== undefined) {
        // 执行者面不在 F6 范围：⛔ 不注入执行者任务卡（6000 字符上限/执行者已有 contextRefs 必读段）。
        trace(`ctx-inject ticket ${ticket.id}: executor-route ⇒ caller-return-body-only（⛔ 不注入执行者任务卡；F6 范围外）`)
        // 4-①：调用方返回体已省略正文（超安全阈值）⇒ 正文经 hook/injectOnce 兜底投给调用方会话（内容可达）。
        if (descriptor.delivery === 'hook-injectOnce' && typeof originSessionId === 'string' && originSessionId !== '') {
          try {
            await contextInjectModule.deliverChainCtxInjection(
              { workspace, ticketId: ticket.id, originSessionId, contextInject: descriptor },
              { notifyLead: (input) => app.leadNotificationFunnel.notifyLead(input), appendEvent, trace },
            )
          } catch (error) {
            trace(`ctx-inject ticket caller-fallback failed: ${String(error).slice(0, 200)}`)
          }
        }
      }
      const started = await app.startWorker(workspace, ticket, originSessionId, agent, {})
      return {
        ok: started === undefined || started.ok !== false,
        route: 'executor',
        dispatched: started === undefined || started.ok !== false,
        ...(started === undefined ? {} : { code: started.code ?? null, deferred: started.deferred === true, sessionId: started.sessionId ?? null }),
      }
    }
    return { ok: true, route: ticket?.route ?? 'self', dispatched: false, skipped: 'route-self' }
  }

  // =========================================================================
  // H2（交接镜像，T-20261202-412）：**旧子会话报告/回复抄送新会话**的采集器实例。
  // 授权：`docs/授权范围-2026-12-02-handover子会话路由.md` H2-②⑤（复用既有 pre-step inbox 通道，
  // fail-soft + 幂等 + 不打扰；⛔ 不新增事件 kind/settings/timer，⛔ 不冷唤醒）。
  // 与 handover hook 同区装配（宿主 `ctx.get('agents')` / 归档 provider 同源）：
  //  - 登记行只增 `state.handoverMirrors`（schemaVersion 仍=3；旧账本缺键 ⇒ 读侧 []）；
  //  - 投递只用 `agent.inject`（A 通道：只入 next-step inbox，不起轮；⛔ 不 steer 打断新会话当前轮）；
  //  - 采集点 = flow-core（worker report / ask / 审阅裁决）+ 链终态收口（cleanupManagerChain 内）。
  // 缺省/装配失败 ⇒ 采集点全 no-op（⛔ 不阻断任何主流程）。
  // =========================================================================
  try {
    app.handoverMirror = createHandoverMirror({
      readState,
      withState,
      agentOf: (sessionId) => app.liveAgentOf(sessionId),
      liveOf: (sessionId) => {
        try {
          const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
          if (!agents || typeof agents.get !== 'function') return null
          return agents.get(sessionId) !== undefined
        } catch { return null }
      },
      archivedSessionIds: () => app.archivedSessionIdsOf(),
      trace,
    })
  } catch (error) {
    trace(`handover mirror assembly failed (fail-soft): ${String(error)}`)
  }

  // =========================================================================
  // 早期版本 / 0.6.40 环2
  // **代码级收口门周期驱动**：scope 静默（无活跃物化票 且 无在跑/待批链绑定；早期版本 S 环已删「无待放行候选」条件）
  //   ⇒ `state.scopes[].closure={checkedBy,checkedAt,itemsLeft[]}` + 事件 `scope/closure-check`
  //   + 一行注入 lead（指针到 scope 明细）；**同签名幂等**不重复注入；itemsLeft=[] ⇒ 记 closure+「可收口」、
  // 不注入噪音；注入失败 fail-soft 如实记（最多重试 3 次/签名）。
  // 定时器 `setInterval(...).unref()` + `ctx.effect` 释放；lead 解析/注入复用既有口径
  // （`leadSessionResolver.resolve` + `teams.injectToAgent` → `coldNotice` 回退，同 watchdogRunner）。
  // =========================================================================
  
  try {
    app.scopeClosureDriver = scopeClosure.createScopeClosureDriver({
      readState,
      withState,
      appendEvent,
      trace,
      readSource: scopes.readScopeSourceParsed,
      listWorkspaces: async () => {
        try {
          const listed = await app.listKnownWorkspaces()
          return Array.isArray(listed?.workspaces) ? listed.workspaces : []
        } catch {
          return []
        }
      },
      // 早期版本 R8：收口通知目标 = **scope 归属**
      // （scope.leadSessionId；失效 ⇒ 绑定链 ownerSessionId；仍无归属 ⇒ 结构化 fail-closed），
      // ⛔ 不再只按 workspace 取「最近接入 lead」（真机 scope/closure-check 串台事故），⛔ 无单例回退。
      resolveTarget: async (workspace, { state, scope, view }) => {
        const boundChainIds = Array.isArray(view?.items)
          ? view.items.map((item) => (isObject(item) ? item.chainId : '')).filter((id) => typeof id === 'string' && id !== '')
          : []
        return app.resolveLeadNotificationTargetOf(workspace, state, {
          ...(isObject(scope) ? { scopeId: scope.id } : {}),
          // A4a：scope 当前控制者 = leadSessionId（createdBy 只写不判）
          ...(isObject(scope) && typeof scope.leadSessionId === 'string' && scope.leadSessionId !== '' ? { scopeLeadSessionId: scope.leadSessionId } : {}),
          ...(boundChainIds.length === 0 ? {} : { scopeChainIds: boundChainIds }),
        })
      },
      // R1（T-20261205-676）：⛔ 不再提供工作区级 lead；scope 收口目标只认 scope.leadSessionId / 显式归属。
      // 早期版本 R8b（收敛版）：scope 收口通知统一经**单一通知漏斗**
      // （回溯解析 scope.createdBy/绑定链 owner → 注入 → 事件带 targetSessionId+tracePath+objectRefs+resolvedVia+ok/code）。
      notifyLead: async (input) => app.leadNotificationFunnel.notifyLead({
        ...(isObject(input) ? input : {}),
        point: 'SCOPECLOSURE',
        kind: scopeClosure.SCOPE_CLOSURE_EVENT,
        emitEvent: false,
      }),
      // 复用既有 lead 注入口径（teams.injectToAgent → coldNotice 回退；与 watchdogRunner#injectLead 同源）。
      injectLead: async ({ sessionId, text }) => {
        // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器；
        // 旧契约不变：live 成功原样返回 live 结果；冷回退 code/mode 取 cold 优先、回退 live）。
        const liveFirstLine = createLiveFirstLineSender({ liveInject: (id, line) => teams.injectToAgent(ctx, id, line), coldNotice: app.coldNotice, trace })
        const sent = await liveFirstLine({ sessionId, text, hintSessionId: sessionId })
        if (isObject(sent.live) && sent.live.ok === true) return { ...sent.live }
        if (sent.live?.code === 'inject-threw' || sent.coldThrew === true) {
          return { ok: false, code: 'inject-failed', message: String(sent.coldError ?? sent.live?.message ?? '') }
        }
        const coldResult = isObject(sent.cold) ? sent.cold : {}
        return {
          ok: coldResult.ok === true,
          code: typeof sent.live?.code === 'string' && sent.live.code !== '' ? sent.live.code : (typeof coldResult.code === 'string' ? coldResult.code : undefined),
          mode: typeof coldResult.mode === 'string' ? coldResult.mode : (typeof sent.live?.mode === 'string' ? sent.live.mode : undefined),
        }
      },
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
          return 0
        }
      },
      runtimeConfig: async (workspace) => {
        try {
          const resolved = await app.effectiveRuntimeConfig(workspace)
          // 早期版本 B10 [E2/E6｜A2 打回修 §1.5]：本值在 scopes.js 用于只读槽位读数（slotFree→no-slot 派生；
          // scope-closure.js 同源 ctx）⇒ 必须是**平台物理容量**，不得把设置值 maxConcurrent 当读数
          // （现盘陈旧 maxConcurrent=1 会让任一 worker 在跑时 scope 派生停摆）。早期版本 S 环后无自动放行。
          return { maxConcurrentWorkers: app.platformCapacityOf() ?? resolved.maxConcurrentWorkers }
        } catch {
          return { maxConcurrentWorkers: app.platformCapacityOf() ?? 1 }   // 极少见双失败：保留旧 fail-soft 值 1
        }
      },
    })
    const closureStarted = app.scopeClosureDriver.start()
    ctx.effect(() => () => app.scopeClosureDriver.stop())
    trace(`scope closure driver wired: interval=${closureStarted?.intervalMs ?? '?'}ms`)
  } catch (error) {
    trace(`scope closure driver wiring failed: ${String(error)}`)
  }

  // 建链 scope 归属：多活跃 scope 且无授权文档路径匹配 ⇒ 建链不静默跳过，通知 lead 一行
  // （复用既有单一通知漏斗；emitEvent:false ⇒ ⛔ 不新增事件 kind，审计事实在 chain/create 附加字段）。
  app.notifyScopeBindingSkipped = createScopeBindingLeadNotifier({
    notifyLead: (input) => app.leadNotificationFunnel.notifyLead(isObject(input) ? input : {}),
  })

  // Tool hooks: create/stop/retry/chain create/start + 审阅决策 drive the executor Sessions.
  // 装配行携带工作区维度：首个权威 workspace 未解析 ⇒ `'-'`，解析后由 onAuthoritative 补一行。
  app.assemblyWorkspace = (() => {
    try {
      const active = typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined
      return typeof active === 'string' && active !== '' ? active : '-'
    } catch {
      return '-'
    }
  })()
  try {
    // 工具 hook 异常诊断：hook 抛出 ⇒ trace 一行（hook 名 + error.name/message，进程内限流）；
    // payload 带工作区 ⇒ 行带 workspace=<label> 并双写该区日志（主落点 + payload 区）。
    setHookTrace((line, workspace) => trace(line, workspace))
    setToolHooks({
      // 早期版本 R1：superagent_settings_list 执行体（**只读**：schema 派生口径
      // + 当前 settings 值；⛔ 不写 settings / 不写账本 / 不 append 事件）。口径单一来源=board.js#SETTINGS_RULES，
      // 派生/查询/文档渲染在 host/settings-catalog.js；工具层只转发 hook（保持「工具层零看板依赖」不变量）。
      // 早期版本 R9/C（D1）：平台容量经 platformCapacityOf 注入（maxConcurrent 显示真实容量；读不到 ⇒ 该键不列出）。
      settingsList: (input) => {
        // 用局部变量承接（⛔ 不把平台容量直传形态扩散到派发闸静态门禁计数）。
        const listPlatformCapacity = app.platformCapacityOf()
        return resolveSettingsList({ ...input, platformCapacity: listPlatformCapacity })
      },
      // N-4 R2：`scope.leadSessionId` 写入校验执行体（工具层经 fireHook 调用；⛔ 不新增工具/注入点）。
      // 判据与 lead 解析**完全同源**（`lead-session.js#validateCandidate`）：live header 优先 → 冷快照 →
      // rootSessionVerdictOf 五判 + 归档会话排除 + 账本总管/执行者排除；工具层未接线 ⇒ fail-closed 拒绝。
      sessionRootVerdict: async (input) => {
        try {
          const workspace = isObject(input) && typeof input.workspace === 'string' ? input.workspace : ''
          const sessionId = isObject(input) && typeof input.sessionId === 'string' ? input.sessionId : ''
          return await app.leadSessionResolver.validateSession(workspace, sessionId)
        } catch (error) {
          return { ok: false, code: 'internal', reason: String(error).slice(0, 200) }
        }
      },
      // A2（T-20261205-628）：`scope_create` 缺省 `leadSessionId` 的「调用者上溯 root」执行体。
      // 用户裁定「建任何scope，创建者都应该自动成为lead」；判据复用 `chain-advance#ascendCallerRootOf`
      // （内部同 `chainCreated` 的 `ascendToTopLevelAgent`，⛔ 不新造上溯、⛔ 不裸抄 `sessionIdOf(exec)`）。
      // 上溯中断（父级解析不到/仍是子会话）⇒ 结构化 `ok:false`，工具层 fail-closed 不写 lead。
      sessionAscendRoot: async (input) => {
        try {
          return await ascendCallerRootOf({
            agent: isObject(input) ? input.agent : undefined,
            resolveAgent: app.resolveMainAgent,
          })
        } catch (error) {
          return { ok: false, code: 'internal', sessionId: '', reason: String(error).slice(0, 200) }
        }
      },
      // 早期环3：统一暂停/恢复
      // （秘书面工具 `superagent_pause`/`superagent_resume` 与旧 `chain_pause`/`chain_start` 共用同一核心；
      //  pause 对在飞执行者只打 `pauseRequested`，由 flow core 在报告/审阅注入/派发结算边界冻结）。
      // 早期版本 R3：resume 走 wrapper —— 安装门结算（gateCleared）时触发一次整理管道；
      // 其余行为与原 `resumeScope` 逐字一致（⛔ 不改恢复语义）。
      pauseScope: app.pauseResumeHooks.pauseScope,
      resumeScope: app.resumeScopeWithMilestone,
      // 早期环 T：收口审核门执行体（`superagent_scope_archive`
      // 在归档前调用；结论一致 ⇒ 放行；不一致 ⇒ 逐条理由返回 lead；超时/不可用 ⇒ 上报用户 + 不执行）。
      scopeAudit: (payload) => app.scopeAuditGateOf(payload),
      // 早期环 T：项目设置 `taskContextRoot` 只读注入（工具层零看板依赖；
      // 解析/校验在 host/context-refs.js；hook 未接线/未配置 ⇒ ''=不启用）。
      contextSettings: async ({ workspace }) => {
        try {
          const loaded = await loadWorkspaceSettings(workspace)
          const value = loaded?.ok === true && isObject(loaded.settings) ? loaded.settings.taskContextRoot : ''
          // 早期版本 D2-R2（P3 ④ 用时注入）：映射表 config 的全文注入阈值（唯一来源=`.superagent/context-tasks.json`；
          // ⛔ 不新增 settings 键）。映射表不存在 ⇒ 0=不启用 ⇒ 旧行为逐字不变（向后兼容）。
          const inline = contextExportModule.inlineInjectionOptionsOf(workspace)
          return {
            taskContextRoot: typeof value === 'string' ? value.trim() : '',
            inlineMaxBytes: inline.configured === true ? inline.inlineMaxBytes : 0,
            inlineTotalMaxBytes: inline.configured === true ? inline.inlineTotalMaxBytes : 0,
          }
        } catch {
          return { taskContextRoot: '' }
        }
      },
      // 早期环 T：无活动 scope 绑定的创建确认门（chain_create/ticket_create）。
      scopeConfirm: (input) => app.scopeConfirmHook(input),
      // 早期环 T [Q12]：显式确认跳过 scope 的审计（拿到链/票号后落 `scope/skip-confirmed`）。
      scopeSkipConfirmed: (input) => app.scopeSkipConfirmedHook(input),
      // 建链 scope 归属：多活跃 scope 且无 `docs/授权范围-*.md` 路径匹配 ⇒ 通知 lead 一行（⛔ 不静默跳过）。
      scopeBindingSkipped: (input) => app.notifyScopeBindingSkipped(input),
      // 早期版本 D2-R2（P3 ⑤）：scope 归档成功 ⇒ 按映射清理该任务全部相关上下文（默认 dryRun；fail-soft）。
      scopeArchived: async ({ workspace, scopeId }) => {
        try { return await app.runContextMilestoneCleanup({ workspace, scopeId, trigger: 'scope-archive' }) } catch { return undefined }
      },
      // 早期版本 D2-R3（P5）④：scope 创建成功 ⇒ **上下文重整提醒/检查**——记账 scopeReorgs
      // 并经既有通知漏斗唤醒 lead「重新整理相关轮次归属并追加 ctx → ack」；⛔ 代码不判归属/不建票/不派单。
      scopeCreated: async ({ workspace, scope, originSessionId, itemKeys }) => {
        // ① P5 既有语义不变（记账 scopeReorgs + 唤醒 lead 重整归属；失败 fail-soft）。
        let attributionResult
        try {
          attributionResult = await app.contextAttributionDriver.onScopeCreated({ workspace, scope, originSessionId, itemKeys })
        } catch {
          attributionResult = undefined
        }
        // ② F5 Ring2：生成初稿骨架 + 自动 item.contextRefs（fail-soft：失败只 trace，⛔ 不改 scope_create 返回值/不阻断 P5）。
        try {
          await ensureScopeContextTasks({
            workspace,
            scopeId: scope !== null && typeof scope === 'object' && typeof scope.id === 'string' ? scope.id : '',
            itemKeys: Array.isArray(itemKeys) ? itemKeys : undefined,
            originSessionId: typeof originSessionId === 'string' ? originSessionId : '',
            deps: app.f5ContextDeps,
          })
        } catch (error) {
          trace(`f5 scopeCreated generate failed scope=${String(scope?.id ?? '')}: ${String(error).slice(0, 200)}`)
        }
        return attributionResult
      },
      // 早期版本 F5 Ring2 [ring-plan §R2.2-2]：scope_sync / scope_add 新增项成功 ⇒ 增量生成初稿 + refs 自动指针
      // （只对新增 item；既有 item 不重复生成；hook never throws；⛔ 不动 Q12 审核门）。
      scopeItemsChanged: async ({ workspace, scopeId, addedKeys, originSessionId }) => {
        try {
          return await ensureScopeContextTasks({
            workspace,
            scopeId: typeof scopeId === 'string' ? scopeId : '',
            addedKeys: Array.isArray(addedKeys) ? addedKeys : [],
            originSessionId: typeof originSessionId === 'string' ? originSessionId : '',
            deps: app.f5ContextDeps,
          })
        } catch (error) {
          trace(`f5 scopeItemsChanged failed scope=${String(scopeId ?? '')}: ${String(error).slice(0, 200)}`)
          return undefined
        }
      },
      // 早期版本 F5 Ring3 [ring-plan §R3.2-1]：ack 后增量刷新 A 档文件（`superagent_context_attribution` ack 写 mapping
      // 成功后由 host/context-attribution.js 在**同一异步链内 await** 调用；仅 rounds 实际变化才刷新；失败 fail-soft）。
      contextAttributionRefresh: (input) => refreshContextAfterAck({ ...(isObject(input) ? input : {}), deps: app.f5ContextDeps }),
      // A 环（ci-unified-address / T-20261205-649）：bindChain 成功后强制寻址注入。
      // 触发点＝tools/scope.js after-commit 的 `scopeChainBound`（⛔ 新事件 kind/settings/schema）。
      // 目标＝该链/环总管（per-chain ⇒ chain.managerSessionId；per-ticket ⇒ chain.managers[ring]；缺失 ⇒ 可见 defer skip）。
      // 幂等键含 ring（ctxInjectKeyOf）⇒ injectOnce 原子去重；fail-soft（⛔ 阻断绑定/推进）。
      scopeChainBound: async ({ workspace, scopeId, itemKey, chainId, ringIndex, originSessionId }) => {
        void originSessionId
        try {
          const ws = typeof workspace === 'string' ? workspace : ''
          const sid = statusNorm.textOf(scopeId)
          const item = statusNorm.textOf(itemKey)
          const cid = statusNorm.textOf(chainId)
          if (ws === '' || sid === '' || item === '' || cid === '') return { attempted: false }
          const state = await readState(ws)
          const chain = isObject(state.chains) ? state.chains[cid] : undefined
          if (!isObject(chain)) {
            trace(`scopeChainBound: chain ${cid} not found (scope=${sid} item=${item})`)
            return { attempted: false }
          }
          const ringNo = Number.isInteger(ringIndex) ? ringIndex + 1 : 1
          const ringRow = managerRotation.registeredRingManagerOf(chain, ringNo) || managerRotation.ringManagerOf(chain, ringNo)
          const targetSessionId = statusNorm.textOf(ringRow?.sessionId) || statusNorm.textOf(chain.managerSessionId)
          const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
          const ticketId = Number.isInteger(ringIndex) && typeof ticketIds[ringIndex] === 'string'
            ? ticketIds[ringIndex]
            : (typeof ticketIds[0] === 'string' ? ticketIds[0] : '')
          const chainTasks = Array.isArray(chain.tasks) ? chain.tasks : []
          // ③ 反查：tasks[i].contextRefs 为主（N2/E1）；bindChain 目标 item 仅缺失回退（prepare 内按优先级处理）。
          const ringRefs = Number.isInteger(ringIndex) && Array.isArray(chainTasks[ringIndex]?.contextRefs) ? chainTasks[ringIndex].contextRefs : []
          const chainRefs = Array.isArray(chain.contextRefs) ? chain.contextRefs : []
          const prepared = await contextInjectModule.prepareChainContextInjection({
            workspace: ws,
            chainId: cid,
            ticketId,
            role: 'manager',
            face: 'manager',
            contextTaskKey: '',
            refs: [],
            chainRefs,
            ringRefs,
            scopeId: sid,
            scopeItemKey: item,
            ...(Number.isInteger(ringIndex) ? { ringIndex } : {}),
            ringCount: chainTasks.length > 0 ? chainTasks.length : 1,
            auditDelivery: 'bind-chain',
          })
          if (prepared.attempted !== true) return { attempted: false }
          const target = targetSessionId === ''
            ? undefined
            : {
              ok: true,
              sessionId: targetSessionId,
              source: 'bind-chain',
              resolvedVia: 'chain-ring-manager',
              tracePath: `chain:${cid}→ring${ringNo}`,
              objectRefs: { chainId: cid, ticketId: ticketId === '' ? null : ticketId, scopeId: sid },
            }
          const delivered = await contextInjectModule.deliverManagerCtxInjection({
            workspace: ws,
            chainId: cid,
            ticketId,
            ring: ringNo,
            target,
            targetMissingReason: 'ring-manager-missing',
            delivery: 'bind-chain',
            contextInject: prepared.contextInjection,
          }, {
            notifyLead: (input) => app.leadNotificationFunnel.notifyLead(input),
            appendEvent,
            trace,
          })
          // D 环（ci-skip-visible）：投递层可见 skip 必须在工具返回体同样可见——
          // 目标缺失（defer）沿用 ring-manager-missing；其余（descriptor skip / content-unavailable / contentOmitted）
          // 一律回填 delivered.reason/note + skipped:true（⛔ 静默省略、⛔ 谎报 ok:true bytes>0）。
          const deliveredSkip = delivered.skipped === true
          const skipReason = deliveredSkip
            ? (targetSessionId === ''
              ? 'ring-manager-missing'
              : (statusNorm.textOf(delivered.reason) || statusNorm.textOf(prepared.contextInjection.reason) || 'content-unavailable'))
            : ''
          const injection = deliveredSkip
            ? {
              ...prepared.contextInjection,
              ok: false,
              mode: 'skipped',
              skipped: true,
              reason: skipReason,
              note: statusNorm.textOf(delivered.note) || (targetSessionId === ''
                ? contextInjectModule.skippedNoteOf('ring-manager-missing', `链 ${cid} 第 ${ringNo} 环总管未注册 ⇒ 延迟注入（注册后补投）；本次绑定照常生效`)
                : contextInjectModule.skippedNoteOf(skipReason)),
              delivered: false,
              bytes: 0,
              estTokens: 0,
              sha256: '',
            }
            : {
              ...prepared.contextInjection,
              delivered: delivered.delivered === true,
              ...(delivered.deduped === true ? { deduped: true } : {}),
            }
          return { attempted: true, contextInjection: injection, key: delivered.key, deduped: delivered.deduped === true, delivered: delivered.delivered === true }
        } catch (error) {
          trace(`scopeChainBound failed scope=${String(scopeId ?? '')} chain=${String(chainId ?? '')}: ${String(error).slice(0, 200)}`)
          return undefined
        }
      },
      ticketCreated: async ({ workspace, ticket, originSessionId, agent, contextInject }) => {
        // 早期版本：route='manager' 是秘书→总管的排链工单
        // （§3.0 第 1 级派单）⇒ **不建执行者**，投递给总管排链；executor ⇒ startWorker。
        // 早期环1：分发体抽取为 `dispatchCreatedTicket`（`superagent_ticket_create` 与
        // `superagent_scope_release` 手动放行**共用同一派发链**；早期版本 S 环后不再有 scope auto 路径）。
        // 早期版本 F6 环3：透传 ctx 注入描述符（route=manager ⇒ 卡注入；executor ⇒ 边界 trace 不注入）。
        await app.dispatchCreatedTicket({ workspace, ticket, originSessionId, agent, contextInject })
      },
      ticketStopped: async ({ workspace, ticket }) => {
        if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
        const record = workers.getWorker(ticket.id)
        await workers.stop(ctx, ticket.id).catch(() => {})
        await app.hideWorkerSession(record?.sessionId).catch(() => {})
        // R2（T-20261205-654）：`ticket_stop` 已合并为可恢复 paused ⇒
        //  - ⛔ 不再对「链 paused」补做总管 T1 清理（T1 属于链结束，不属于暂停；review §11-② 口径 a）；
        //  - ⛔ 不再关闭回退环（paused 可 resume，环保持打开；closeRevertRing 只由真终局 approve/abandon 路径收口）。
        // 早期版本：顶层工单终态 ⇒ 秘书完成报告（paused 非终态 ⇒ shouldReportTicket 内部过滤，不误报）。
        try { await app.flow.reportCompletion(workspace, ticket.id, 'ticket-stopped') } catch { /* report never throws */ }
        // 早期版本：工单停 worker 里程碑 ⇒ 自动退役非活跃 worker（fail-soft）。
        try { await app.flow.milestoneAgentCleanup(workspace, 'ticket-stopped', { ticketId: ticket.id }) } catch { /* never throws */ }
        // 早期版本 C5：工单停止 ⇒ 槽位/队列状态变化，触发 drain（幂等；不再依赖 worker settle 才补派）。
        app.scheduleDispatchDrain(workspace)
      },
      ticketRetried: async ({ workspace, ticket, originSessionId, agent }) => {
        if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
        // 早期版本：排链工单重试同样回到总管（§3.0；不新建执行者）。
        if (ticket?.route === 'manager') {
          await app.assignManagerTicket(workspace, ticket, originSessionId, agent)
          return
        }
        if (ticket?.route === 'executor') {
          // 早期版本 B7 [E5]：人工 `superagent_ticket_retry` = 显式事件 ⇒ 重置自动派发重试预算
          // （`flow.dispatchRetry`；否则 exhausted 封顶后人工 retry 也不生效）。单飞窗口内也先清一次。
          await app.resetDispatchRetryForTicket(workspace, ticket.id)
          await app.startWorker(workspace, ticket, originSessionId, agent, { resetDispatchRetry: true })
        }
      },
      // 早期版本 / 0.6.33 Ring2 ⑧：`superagent_ticket_note` 写入后向运行中 worker
      // 注入一行【工单备注】（票 running 且有 workerSessionId 才注入；其余只入账本）。fail-soft：
      // 注入失败/无注入器只 trace，不影响 ticket_note 工具成功（notes 已入账本）。
      ticketNoteAdded: async ({ workspace, ticket, note, noteIndex, originSessionId }) => {
        if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
        // 早期版本 A①③：note 注入目标=运行中 worker 会话 ⇒ 注入前补登记别名
        // （幂等；触发点=续会话/唤醒路径，命中审计 `worker/alias-registered`）。fail-soft。
        try {
          const targetSessionId = typeof ticket?.workerSessionId === 'string' ? ticket.workerSessionId : ''
          const ticketId = typeof ticket?.id === 'string' ? ticket.id : ''
          if (targetSessionId !== '' && ticketId !== '') await app.recordWorkerAliasAudit(targetSessionId, ticketId, 'note-inject-target', workspace)
        } catch { /* fail-soft */ }
        const result = await app.ticketNoteInjector.notifyNoteAdded({ workspace, ticket, note, noteIndex, originSessionId })
        if (result?.ok !== true) {
          trace(`ticket note inject skipped/failed ${ticket?.id ?? '?'}: ${result?.code ?? result?.skipped ?? 'unknown'}`)
        }
        return result
      },
      // 审阅门 R1：superagent_review 的实际执行体
      // （工具层只做参数/权限预检，状态机/门禁/落档/链推进/注入都在 flow core）。
      reviewDecided: async ({ workspace, ticketId, decision, note, tests, compliance, installRequest, holdNextRing, originSessionId, agent }) => {
        if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
        try { app.noteKnownWorkspace(workspace) } catch { /* fail-soft */ }
        const result = await app.flow.decideReview({
          workspace,
          ticketId,
          decision,
          note,
          tests,
          // 早期版本c 符合度表透传（工具层已做结构校验）。
          compliance,
          // 早期版本：安装请求透传（工具层已校验五要素；是否生效看 settings.installApprovalGate）。
          installRequest,
          // 早期版本 A②：approve 环末 hold 透传（不派下一环；默认 false=行为不变）。
          holdNextRing: holdNextRing === true,
          callerSessionId: originSessionId,
          agent,
        })
        // 早期版本：审阅进度注入只在 `flow.decideReview` 返回 ok===true 时发
        // （REVIEW_APPROVED/REJECTED + install-gate）；失败（如 review/not-allowed）⇒ **静默**，
        // 绝不注入假成功进度（修 0.6.32 真机 15:29:26 事故：拒绝后紧跟 PROG review-approved）。
        try {
          await app.emitReviewProgress({ workspace, ticketId, decision, result })
        } catch (error) {
          trace(`review progress failed ${ticketId}: ${String(error)}`)
        }
        return result
      },
      chainCreated: async ({ workspace, chain, ticketId, originSessionId, agent, contextInject }) => {
        if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
        // 早期版本：链由总管创建时，把"链 ←→ 总管 ←→ 排链工单"
        // 三向指针记进账本（chain.managerSessionId / managerName / parentAssignmentTicketId），
        // 供 §3.6 链结束清理与看板按链区分使用（§3.0 链归属字段）。
        let stamped
        /** 早期环4 [D]：本轮 chainCreated 事务内的父单转化结果（{changed,ticketId,event,skipped}）。 */
        let conversion
        // 早期版本 B11/E9：**链 owner（用户侧会话锚点）**——独立于 managerName 判定写入
        // （C-042 就是「总管自建链无 assignment ⇒ managerName 判不出」形态；旧 stamping 会在 managerName===''
        // 时提前 return，导致本场景永远没有用户侧锚点）。优先级：assignment 票 origin（最权威）>
        // 建链会话 agent 上溯 root（`ascendToTopLevelAgent` 现实现，⛔ 不新造上溯）；agent 不可用 ⇒ 不写。
        let walkedRootSessionId = ''
        if (isObject(agent)) {
          try {
            const walked = await ascendToTopLevelAgent({ agent, resolveAgent: app.resolveMainAgent })
            if (isObject(walked.agent)) walkedRootSessionId = statusNorm.textOf(walked.sessionId)
          } catch {
            walkedRootSessionId = ''
          }
        }
        /** 早期版本 B11/E9：本轮 owner 写入结果（只用于 trace；状态以账本为准）。 */
        let ownerWrite
        try {
          const membership = teams.membershipOf(ctx, agent)
          const legacyManagerName = membership?.role === 'teammate' && typeof membership.name === 'string' && membership.name !== ''
            ? membership.name
            : ''
          const chainId = typeof chain?.id === 'string' ? chain.id : ''
          if (chainId !== '' && typeof originSessionId === 'string' && originSessionId !== '') {
            stamped = await withState(workspace, (state) => {
              const live = state.chains?.[chainId]
              if (!live || typeof live !== 'object') return undefined
              const assignment = Object.values(state.tickets ?? {}).find(row => row
                && row.route === 'manager'
                && row.managerSessionId === originSessionId
                && (row.status === 'running' || row.status === 'queued'))
              // 早期版本 B11/E9 [§2-B]：ownerSessionId 写入（assignment origin 优先；否则建链会话上溯 root）。
              // ⛔ 必须写在 managerName 提前 return **之前**（总管自建链无 assignment 形态也要有用户侧锚点）。
              // A4c（T-20261205-642）：链绑定 scope ⇒ owner **必须** = `scope.leadSessionId`（最高优先；
              // 用户裁定「chain 只能绑定建 scope 的那个 lead」；⛔ 不拒绝跨 scope 建链——总管代建是正常流程）。
              // `planChainOwnerSessionId` 纯函数保证：有 scope lead ⇒ 跟随/自愈；无证据不写（不造锚点）。
              const scopeLeadSessionId = (() => {
                const scopeRow = scopeOfChain(state, live)
                return isObject(scopeRow) ? statusNorm.textOf(scopeRow.leadSessionId) : ''
              })()
              const ownerPlan = planChainOwnerSessionId({
                existingOwnerSessionId: live.ownerSessionId,
                scopeLeadSessionId,
                assignmentOriginSessionId: assignment?.originSessionId,
                walkedSessionId: walkedRootSessionId,
              })
              if (ownerPlan.changed === true) {
                live.ownerSessionId = ownerPlan.ownerSessionId
                live.updatedAt = new Date().toISOString()
              }
              ownerWrite = { ownerSessionId: ownerPlan.ownerSessionId, source: ownerPlan.source, changed: ownerPlan.changed === true }
              // 早期版本 [施工单未列但目标必需｜理由：DSH 0.2.2 已无 team membership，旧 `membershipOf`
              // 恒 undefined ⇒ 链永远不会被标记总管 ⇒ 固定五步②审阅/T1 清理/记忆窗口全断]：
              // 新环境改用「排链工单的 managerSessionId 注册表」判定调用方是总管（assignment 已核实）。
              const managerName = legacyManagerName !== '' ? legacyManagerName : (assignment ? (assignment.managerName ?? 'manager') : '')
              if (managerName === '') return undefined
              live.managerSessionId = originSessionId
              live.managerName = managerName
              if (assignment) live.parentAssignmentTicketId = assignment.id
              live.updatedAt = new Date().toISOString()
              // 早期版本 / 0.6.37 环4：**父单转化即 done**。
              // 与三向指针同一 `withState` 事务（链已落账）；⛔ 不写 ticket.chainId；⛔ 不触发完成报告/压缩。
              conversion = app.convertParentAssignmentToDone(state, {
                chainId,
                originSessionId,
                ...(assignment ? { assignmentId: assignment.id } : {}),
                at: live.updatedAt,
              })
              return JSON.parse(JSON.stringify(live))
            })
            if (stamped) trace(`chain ${chainId} owned by manager ${stamped.managerName} (${originSessionId}) parent=${stamped.parentAssignmentTicketId ?? '-'} via=${legacyManagerName !== '' ? 'membership' : 'assignment-ticket'}${conversion?.changed === true ? ` converted=${conversion.ticketId}` : ''}`)
            // 审计事件（§D.2-3）：事务成功后一次；幂等由 convert 的 changed/已转化判定保证。
            if (conversion?.changed === true && isObject(conversion.event)) {
              try {
                await appendEvent(workspace, conversion.event)
              } catch (error) {
                trace(`chain ${chainId}: converted-to-chain event append failed (账本为准): ${String(error)}`)
              }
            } else if (conversion !== undefined && conversion.changed !== true && conversion.skipped !== 'no-assignment') {
              trace(`chain ${chainId}: parent assignment conversion skipped (${conversion.skipped ?? conversion.code ?? 'unknown'})`)
            }
          }
        } catch (error) {
          trace(`chain manager stamp failed: ${String(error)}`)
        }
        // 早期版本 B11/E9 [§2-B｜R9 审计可读]：owner 写入 trace（「选了谁、为什么」；状态以账本为准，
        // 未写成功不谎报）。⛔ 不新增事件 kind（既有 chain/create 事件由工具层发，不改 A 文件）。
        if (isObject(ownerWrite)) {
          trace(`chain ${typeof chain?.id === 'string' ? chain.id : '?'} ownerSessionId=${ownerWrite.ownerSessionId === '' ? '-' : ownerWrite.ownerSessionId} source=${ownerWrite.source} changed=${ownerWrite.changed === true}`)
        }
        // 早期版本 F6 环2：建链即注入任务 ctx（lead 面）——
        // 位置＝owner 戳记完成后（漏斗 attribution 才能解析 lead）、既有 I4/per-ticket/startWorker 分支之前；
        // fail-soft：任何失败只 trace + 审计 `context/injection` ok:false，⛔ 阻断建链/派单；
        // 幂等键 CTXINJECT:<chainId>:<role>:<taskKey>:chain（显式 driver 原语 ⇒ injectOnce 原子去重）；
        // 去重：调用方==lead（秘书自建链）⇒ 只走创建工具返回体（hook 零投递；返回体超阈值时 hook 兜底投正文）。
        try {
          const ctxInjectionOutcome = await contextInjectModule.deliverChainCtxInjection(
            {
              workspace,
              chain,
              ticketId,
              originSessionId,
              contextInject: isObject(contextInject) ? contextInject : undefined,
            },
            {
              resolveLeadTarget: async ({ workspace: targetWorkspace, chainId }) => {
                try {
                  return await app.resolveLeadNotificationTargetOf(targetWorkspace, undefined, typeof chainId === 'string' && chainId !== '' ? { chainId } : {})
                } catch (error) {
                  return { ok: false, code: 'resolve-failed', message: String(error).slice(0, 200) }
                }
              },
              notifyLead: (input) => app.leadNotificationFunnel.notifyLead(input),
              appendEvent,
              trace,
            },
          )
          if (ctxInjectionOutcome.ok !== true) {
            trace(`ctx-inject chain ${typeof chain?.id === 'string' ? chain.id : '?'}: fail-soft ok=false (${JSON.stringify(ctxInjectionOutcome.results.map((row) => row.reason ?? row.mode ?? 'unknown'))})`)
          }
        } catch (error) {
          trace(`ctx-inject chain hook failed: ${String(error)}`)
        }
        // I4：链新建/重规划 ⇒ 重置总管记忆窗口（"链更新则重置记忆"）
        // + 注入重置提示；只有归总管名下的链才注入（秘书自建链无总管会话）。
        try {
          const chainId = typeof chain?.id === 'string' ? chain.id : ''
          if (chainId !== '' && (stamped?.managerSessionId || chain?.managerSessionId)) {
            const reset = await app.chainDriver.onChainReplanned({
              workspace,
              chainId,
              reason: 'created',
              newChainContext: typeof chain?.delivery === 'string' && chain.delivery !== '' ? chain.delivery : chain?.title,
            })
            if (reset.ok !== true) trace(`I4 injection failed ${chainId}: ${reset.code ?? '?'}`)
          }
        } catch (error) {
          trace(`chain memory reset failed: ${String(error)}`)
        }
        // A 环缺口（T-20261205-663 / C-183 R1）：**秘书建链（caller=lead）⇒ 链总管面 ctx 定向投递**。
        // 缺口成因：`chain_create`/`chain_create_from_plan` 按**调用方 face** 以 role='lead' 构造描述符，
        // `deliverChainCtxInjection` 在 caller=lead 时刻意只走「工具返回体」⇒ 链总管实收 0
        // （0.6.87 真机 manager 卡无 ctx 注入块 = C-180 验收 #1 未达成）。
        // 修法（复用既有单一实现，⛔ 另造投递/审计/去重）：
        //  ① 按**收件方=总管**重建描述符（`prepareChainContextInjection(role='manager')`；⛔ 直接投 lead 描述符——
        //     role/预算 400K/块头「收件方」/幂等键 role 都会错）；
        //  ② 走既有 `deliverManagerCtxInjection`（target=链总管、ring 0、delivery='chain-created'）；
        //  ③ 目标缺失/已归档 ⇒ 既有可见 skip（notifyLead 一行 + 审计 skipped/ok:false/bytes:0，⛔ 伪报成功）；
        // 位置＝I4 记忆重置之后（先重置后投正文）、per-ticket 分支之前；per-ticket 建链 managerSessionId 空 ⇒ 不触发；
        // fail-soft：任何失败只 trace + 审计 ok:false，⛔ 阻断建链/派单。
        try {
          const callerSessionId = statusNorm.textOf(originSessionId)
          const managerSessionId = statusNorm.textOf(stamped?.managerSessionId) || statusNorm.textOf(chain?.managerSessionId)
          if (isObject(contextInject) && contextInject.attempted === true && managerSessionId !== '' && managerSessionId !== callerSessionId) {
            const chainId = typeof chain?.id === 'string' ? chain.id : ''
            const chainTasks = Array.isArray(chain?.tasks) ? chain.tasks : []
            const preparedManagerCtx = await contextInjectModule.prepareChainContextInjection({
              workspace,
              chainId,
              ticketId,
              role: 'manager',
              face: 'manager',
              contextTaskKey: statusNorm.textOf(contextInject.taskKey),
              refs: Array.isArray(contextInject.refs) ? contextInject.refs : [],
              ringRefs: Array.isArray(contextInject.ringRefs) ? contextInject.ringRefs : [],
              chainRefs: Array.isArray(contextInject.chainRefs) ? contextInject.chainRefs : [],
              scopeId: statusNorm.textOf(contextInject.scopeId),
              scopeItemKey: statusNorm.textOf(contextInject.scopeItemKey),
              ringIndex: 0,
              ringCount: chainTasks.length > 0 ? chainTasks.length : 1,
              auditDelivery: 'chain-created',
            })
            if (preparedManagerCtx.attempted === true) {
              // 归档目标 ⇒ 「目标缺失」可见 skip（`archivedSessionIdsOf` 单一来源；不可得 ⇒ 不猜、照常尝试）。
              let archivedTarget = false
              try {
                const archivedIds = app.archivedSessionIdsOf()
                archivedTarget = Array.isArray(archivedIds) && archivedIds.includes(managerSessionId)
              } catch { archivedTarget = false }
              const managerTarget = archivedTarget ? undefined : {
                ok: true,
                sessionId: managerSessionId,
                source: 'chain-created',
                resolvedVia: 'chain-manager',
                tracePath: `chain:${chainId}→manager`,
                objectRefs: {
                  chainId,
                  ticketId: typeof ticketId === 'string' ? ticketId : null,
                  scopeId: statusNorm.textOf(contextInject.scopeId) || null,
                },
              }
              // C-20261205-192 R1 §4.3：**双投抑制** —— 该票 manager assignment 卡若已嵌入同一
              // taskKey 的 ctx 全文（建票时），链创建后的漏斗 ctx 跳过（卡内已是同任务正文）。
              // 进程内 map：重启后丢失 ⇒ 保守正常投（可能双投，只 trace）；⛔ 新增持久 schema。
              const funnelTaskKeyOf = statusNorm.textOf(preparedManagerCtx.contextInjection?.taskKey)
              const cardCtxSkip = contextInjectModule.shouldSkipManagerCtxFunnelOf({
                ticketId: typeof ticketId === 'string' ? ticketId : '',
                taskKey: funnelTaskKeyOf,
              })
              if (cardCtxSkip.skip === true) {
                trace(`ctx-inject chain-created manager ${chainId || '-'}: skipped (assignment-card same taskKey=${funnelTaskKeyOf}；卡内已含同任务 ctx 正文)`)
              } else {
                const managerCtxDelivered = await contextInjectModule.deliverManagerCtxInjection({
                  workspace,
                  chainId,
                  ticketId,
                  ring: 0,
                  ...(managerTarget === undefined ? {} : { target: managerTarget }),
                  ...(archivedTarget ? { targetMissingReason: 'manager-archived' } : {}),
                  delivery: 'chain-created',
                  contextInject: preparedManagerCtx.contextInjection,
                }, {
                  notifyLead: (input) => app.leadNotificationFunnel.notifyLead(input),
                  appendEvent,
                  trace,
                })
                if (managerCtxDelivered.ok !== true) {
                  trace(`ctx-inject chain-created manager ${chainId || '-'}: ${managerCtxDelivered.skipped === true ? 'skipped' : 'failed'} (${managerCtxDelivered.reason ?? 'unknown'})`)
                }
              }
            }
          }
        } catch (error) {
          trace(`ctx-inject chain-created manager hook failed: ${String(error)}`)
        }
        if (typeof ticketId !== 'string') return
        // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 模式链创建后
        // ① 不立即起第一环（等秘书先建第 1 环总管并注册；后续环到票前再建/注册下一环）；② 注入秘书惰性登记文案；③ 记录待注册。
        // 早期版本 R4：同步惰性派工口径（旧注释「一次建满 N 个环总管并注册」是旧口径）。
        try {
          const rotation = await app.readManagerRotationMode(workspace)
          if (managerRotation.isPerTicketRotation(rotation) === true) {
            const chainId = typeof chain?.id === 'string' ? chain.id : ''
            if (chainId === '') return
            // ① 置 chain.managers 待注册 + 计算建议名（工厂纯逻辑）。
            const created = await app.perTicket.onChainCreated({ workspace, chain })
            if (created?.ok !== true) {
              trace(`per-ticket chain create branch failed ${chainId}: ${created?.code ?? 'unknown'}`)
              return
            }
            // ② 秘书会话 = 排链工单 origin（chain.parentAssignmentTicketId → ticket.originSessionId）兜底链级
            // 通知目标解析（早期版本 R1-A0：旧半退役符号改走 resolveSecretaryOfFromState；已读 state 快照复用）。
            let secretarySessionId = ''
            // 早期版本 R4-B1：同一 state 快照再解析一份完整目标（仅用于既有事件四字段留痕；
            // ⛔ 不改变上面 assignment→链级解析的目标选择语义）。
            let secretaryResolution
            try {
              const state = await readState(workspace)
              const parentAssignmentId = typeof stamped?.parentAssignmentTicketId === 'string' ? stamped.parentAssignmentTicketId : ''
              const assignment = parentAssignmentId !== '' && isObject(state.tickets) ? state.tickets[parentAssignmentId] : undefined
              secretarySessionId = typeof assignment?.originSessionId === 'string' && assignment.originSessionId !== ''
                ? assignment.originSessionId
                : await app.resolveSecretaryOfFromState(workspace, state, chainId)
              try { secretaryResolution = await app.resolveLeadNotificationTargetOf(workspace, state, { chainId }) } catch { secretaryResolution = undefined }
            } catch { secretarySessionId = '' }
            // ③ 注入秘书惰性登记文案（先建第 1 环；后续环到票前再建/注册下一环；冷通道兜底）。
            // 早期版本 R4：秘书=lead/root 会话 ⇒ live-first（原 cold-only 对 live root 必败）。
            if (secretarySessionId !== '') {
              try { await app.liveFirstNotice({ sessionId: secretarySessionId, text: created.notice, hintSessionId: secretarySessionId }) } catch { /* best-effort */ }
            }
            // 早期版本 R4-B1：既有 `chain/managers-required` 事件追加通知四字段（旧字段不变、零新 kind）。
            const managersRequiredAudit = secretarySessionId === ''
              ? undefined
              : (secretaryResolution?.ok === true && secretaryResolution.sessionId === secretarySessionId
                ? notificationTraceAuditOf(secretaryResolution)
                : notificationTraceAuditOf({
                    targetSessionId: secretarySessionId,
                    tracePath: `chain:${chainId}→assignment-origin`,
                    objectRefs: { chainId, ticketId: null, scopeId: null },
                    resolvedVia: 'chainAssignmentTicket',
                    legacy: true,
                  }))
            try {
              await appendEvent(workspace, {
                kind: 'chain/managers-required',
                chainId,
                ringCount: created.ringCount,
                injected: secretarySessionId !== '',
                ...(managersRequiredAudit === undefined ? {} : notificationTraceEventFieldsOf(managersRequiredAudit)),
                at: new Date().toISOString(),
              })
            } catch { /* best-effort */ }
            trace(`per-ticket chain ${chainId}: managers required (rings=${created.ringCount}) ⇒ ring tickets held queued; notified secretary=${secretarySessionId || '-'}`)
            return
          }
        } catch (error) {
          trace(`per-ticket chain create branch failed: ${String(error)}`)
        }
        const ticket = await withState(workspace, (state) => tickets.getTicket(state, ticketId))
        if (ticket) await app.startWorker(workspace, JSON.parse(JSON.stringify(ticket)), originSessionId, agent)
      },
      chainStarted: async ({ workspace, chain, originSessionId, agent, installApproval }) => {
        if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
        const chainId = typeof chain?.id === 'string' ? chain.id : ''
        if (chainId === '') return
        // 早期版本：安装门批准恢复记录（gate 已在工具层清除；这里只留 trace 证据）。
        if (installApproval !== undefined) trace(`chain start ${chainId}: installApproval accepted by=${installApproval.by ?? originSessionId ?? '?'}`)
        // 早期版本：与 board `chain.start` 共用同一续跑逻辑（planChainContinuation + 补推/起执行者）。
        await app.continueChainAfterResume(workspace, chainId, { agent, originSessionId })
      },
      // 早期版本：手动子代理退役工具（默认 dryRun=true；自动里程碑清理在流程内）。
      agentCleanup: async ({ workspace, dryRun, includeOrphans, reason }) => app.runAgentCleanup({ workspace, dryRun, includeOrphans, reason, cause: 'manual' }),
      // O5-R2：会话清理（`list` 只读 + 手动 `purge` 直删；回收站 trash/restore 已下线、无自动调用面）。
      // 工具层只做参数校验；这里注入真实 DSH seam deps（dshHomePath/sessions/workspaceRegistry/
      // storageDomain/schedule/subagents/ctx.emit）；所有 seam 运行时探测，不可用 fail-soft 记 code。
      // 默认 dryRun 由工具层给出；live 删除默认关（deps.allowLiveDelete=false）。
      sessionCleanup: async ({ workspace, action, ids, dryRun, confirm, force, reason }) => {
        return runSessionCleanup({
          workspace,
          action,
          ...(ids === undefined ? {} : { ids }),
          dryRun,
          ...(confirm === undefined ? {} : { confirm }),
          force,
          ...(reason === undefined ? {} : { reason }),
          deps: buildSessionCleanupDeps(ctx, { trace }),
        })
      },
      // 早期版本 C3：误归档恢复（工具层 recoverSessionId 入口；走 runAgentCleanup 的恢复分支）。
      managerRecover: async ({ workspace, sessionId }) => app.runAgentCleanup({ workspace: typeof workspace === 'string' ? workspace : '', recoverSessionId: sessionId, cause: 'manual' }),
      // 早期版本：chain_stop ⇒ 链结束 ⇒ 总管 T1 清理（§3.6）。
      chainStopped: async ({ workspace, chain }) => {
        if (typeof workspace === 'string') app.workspaceResolver.setWorkspace(workspace)
        if (!chain || typeof chain !== 'object') return
        // 早期版本 M 环 [attempt2 审阅 B1 修复]：**不得**再按 `chain.managerSessionId` 早退——
        // 生产 per-ticket 链没有该字段（state 实证 undefined），早退会让「链被 stop」终态也 0 触发里程碑。
        // T1 清理是否需要由 `cleanupManagerChain` 内部 `chainCleanupNeeded()` 判定；里程碑压缩单独触发。
        await app.flow.cleanupManagerChain({ workspace, chainSnapshot: chain })
      },
      // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 每环总管注册（工具 `superagent_chain_managers_set`）。
      chainManagersSet: async (payload) => app.handleChainManagersSet(payload ?? {}),
      // F10 R2：**会话接管 handover**（工具 `superagent_handover`；
      // 仅秘书/lead 面）。执行体=host/handover.js（规划/迁移/幂等/审计）；本接线只注入宿主依赖：
      //  - 目标 root 校验复用 `leadSessionResolver.validateSession`（root 校验单一来源，⛔ 不另造）；
      //  - 归档集合复用 `archivedSessionIdsOf`（workspace-registry 单一来源）；
      //  - 当前环总管注册复用 `perTicket.registerManagers`（⛔ 不复制注册逻辑）；
      //  - 迁移/审计走 storage `withState`/`appendEvent`（事件 kind=`session/handover`）。
      // ⛔ 不建票/不派新票/不改票链业务状态/不重跑 in-flight（设计卡 §4）。
      handover: async (payload) => {
        try {
          const executor = createHandover({
            readState,
            withState,
            appendEvent,
            archivedSessionIds: () => app.archivedSessionIdsOf(),
            // R1（T-20261205-676）：交接目标只做**root 五判校验**（validateSession），⛔ 不再从工作区候选里挑。
            targetVerdictOf: async (workspace, state, sessionId) => app.leadSessionResolver.validateSession(
              workspace,
              statusNorm.textOf(sessionId),
              isObject(state) ? { state } : {},
            ),
            registerManagers: (input) => app.perTicket.registerManagers(input),
            // A2（交接修复 R2）：三值读数只读探针。
            //  - liveOf：宿主 agents 服务（不可用/抛错 ⇒ null，⛔ 不猜 false）；
            //  - reachableOf：以**调用方 lead 会话**为 root 的 subagents.listDescendants 成员判定（不可得 ⇒ null）；
            //  - readHandoverEvents：events.jsonl 尾读 `session/handover`（只读，不写不建）。
            liveOf: (sessionId) => {
              try {
                const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
                if (!agents || typeof agents.get !== 'function') return null
                return agents.get(sessionId) !== undefined
              } catch { return null }
            },
            reachableOf: async (sessionId, callerSessionId) => {
              try {
                const subagents = typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
                const target = statusNorm.textOf(sessionId)
                const root = statusNorm.textOf(callerSessionId)
                if (!subagents || typeof subagents.listDescendants !== 'function' || target === '' || root === '') return null
                const rows = await subagents.listDescendants(root, new AbortController().signal)
                if (!Array.isArray(rows)) return null
                return rows.some((row) => statusNorm.textOf(typeof row === 'string' ? row : row?.id) === target)
              } catch { return null }
            },
            readHandoverEvents: (workspace) => readHandoverEventTail(workspace),
            // R2（handover-silent）：live 旧会话 inbox 投递（⛔ 不唤醒/不冷启/不起轮）。
            // 非 live ⇒ deliverer 返回 old-session-not-live（handover 结果 silentNotice.skipped 同值）。
            injectSilentNotice: createHandoverSilentDeliverer({
              agentOf: (sessionId) => {
                const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
                return agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
              },
              trace,
            }),
            trace,
          })
          return await executor(payload ?? {})
        } catch (error) {
          trace(`handover hook failed: ${String(error)}`)
          return { ok: false, code: 'handover/internal', message: `handover 执行失败：${String(error)}` }
        }
      },
      // dev65 / 0.6.37 环6：秘书面自检控制执行体
      // （工具 `superagent_watchdog_control`；工具层已做参数校验，这里再校验 + 真实 IO）。
      watchdogControl: (input) => app.watchdogControl.action(input ?? {}),
    })
    app.toolHooksInstalledWorkspace = app.assemblyWorkspace
    trace('tool hooks installed', app.assemblyWorkspace)
  } catch (error) {
    trace(`tool hooks failed: ${String(error)}`, app.assemblyWorkspace)
  }

  trace('apply end')

  /**
   * 早期版本：boot 恢复/journal 对账只在**权威 workspace** 上执行（不再落 fallback 目录）。
   *
   * 真机（apply.log L2746-2751）：重启后新进程早期 `boardWorkspace()` 未解析到权威 workspace 时，
   * 旧实现 `boardWorkspace()` 回落 host 默认目录（profile 目录）⇒ 恢复对空目录执行
   * （`managers existing=0`），真实 state 的 running 票**错过恢复**。
   *
   * 修法：① warm 命中权威结果才 kick；② warm 三次都未命中 ⇒ 追加延迟预热（10s/20s）+ 等
   * `workspaceResolver` 的权威解析事件（工具/看板解析到 state 时回调）补踢；③ 幂等（只跑一次）。
   */
  async function kickBootMaintenance(reason) {
    if (app.bootMaintenanceKicked || app.bootMaintenanceRunning) return { ok: false, code: 'already-run' }
    const workspace = typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined
    if (typeof workspace !== 'string' || workspace === '') {
      trace(`boot maintenance deferred (${reason}): no authoritative workspace yet`)
      return { ok: false, code: 'no-authoritative-workspace' }
    }
    app.bootMaintenanceKicked = true
    app.bootMaintenanceRunning = true
    try {
      const isLive = (sessionId) => {
        try {
          const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
          return agents && typeof agents.get === 'function' ? agents.get(sessionId) !== undefined : false
        } catch { return false }
      }
      const recovery = await applyRestartRecovery({
        workspace,
        bootId: app.bootSequenceId,
        deps: {
          readState, withState, ticketsNs: tickets, chainsNs: chains, appendEvent, notice: app.notice, isLive, trace,
          injectManager: (sessionId, text) => teams.injectToAgent(ctx, sessionId, text),
        },
      })
      traceAt(workspace, `restart recovery applied: interrupted=${recovery?.interrupted?.length ?? 0} paused=${recovery?.paused?.length ?? 0} skipped=${recovery?.skipped?.length ?? 0} queued=${recovery?.queued?.length ?? 0} boot=${app.bootSequenceId} reason=${reason} workspace=${workspace}`)
      const reconciled = await reconcileJournal({
        workspace,
        deps: {
          readState, withState, ticketsNs: tickets, appendEvent, trace,
          notify: async (chainId, extra) => { try { await app.notice('interrupted', { id: chainId }, extra) } catch { /* best-effort */ } },
          fileExists: async (filePath) => { try { const { existsSync } = await import('node:fs'); return existsSync(filePath) } catch { return false } },
        },
      })
      trace(`journal reconcile applied: pending=${reconciled?.pending ?? 0}`)
      // 早期版本 / 0.6.31 Ring1 [⑩]：重启后 manager 面丢失兜底——对 state.managers 逐个补装
      // （live ⇒ redecorate；cold ⇒ trace），不只依赖 agent/created；顺带补派 queued manager 票。
      let managerFaceRetry
      try {
        managerFaceRetry = await app.retryManagerFacesOnBoot(workspace)
      } catch (error) {
        trace(`manager-face boot retry failed (fail-soft): ${String(error)}`)
        managerFaceRetry = { ok: false, code: 'internal' }
      }
      return { ok: true, workspace, recovery, reconciled, managerFaceRetry }
    } catch (error) {
      app.bootMaintenanceKicked = false // 失败允许后续权威解析事件再补一次
      trace(`restart recovery/journal kick failed (${reason}): ${String(error)}`)
      return { ok: false, code: 'internal' }
    } finally {
      app.bootMaintenanceRunning = false
    }
  }

  // 早期版本：多次预热重试（300ms / 1.5s / 5s；命中含 `.superagent/state.json` 的目录即停）。
  // 重启后 live agents 是陆续注册的，单次 300ms 预热常常扫不到本工作区会话 ⇒ 之前会把别的项目
  // （或 profile 目录）当成看板 workspace。多次重试 + 未命中不缓存，保证第 1–2 次看板请求正确。
  try {
    const warmed = app.workspaceResolver.warm([300, 1500, 5000])
    if (warmed !== null && typeof warmed?.then === 'function') {
      // 早期版本：只有 warm 命中权威结果才 kick；否则延迟预热 + 等解析事件（不落 fallback）。
      warmed.then(async (warmResult) => {
        if (warmResult?.ok === true) {
          await app.kickBootMaintenance('warm')
          return
        }
        trace(`boot maintenance deferred: warm missed authoritative workspace (attempts=${warmResult?.attempts ?? 0}); scheduling late warm 10s/20s`)
        const late = await app.workspaceResolver.warm([10000, 20000])
        if (late?.ok === true) {
          await app.kickBootMaintenance('late-warm')
          return
        }
        // 最后一次机会：等权威解析事件（kickOnAuthoritative 在 resolver 的 onAuthoritative 回调里）。
        trace('boot maintenance deferred: no authoritative workspace after warm+late; will kick on authoritative resolution')
      }).catch((error) => {
        trace(`restart recovery kick failed: ${String(error)}`)
      })
    }
  } catch {
    /* optional */
  }
  // ==== WIRE BODY END ====
}