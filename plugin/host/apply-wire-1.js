// apply-wire-1.js — O2-R3：apply 上半段「boot/workspace/manager」整段外移（纯移动+app 容器；R3 环）
//
// 来源：R2 末态 plugin/index.js apply 体 L639–L1265（R3 共 3 段；本段 627 行）；
// 机械变换（仅以下规则，函数体逻辑不改）：
//   ① 顶层 const/let 声明 → app.<同名> 属性赋值（解构声明 → 解构赋值到 app 属性）；
//   ② 被移出变量/参数引用 → app.<同名>（ctx/config 为 app 解构出的同名单例引用）；
//   ③ 函数声明原样保留（保持 apply 内 hoisting 语义），wire 顶部 Object.assign 发布到 app；
//   ④ 19 个 tail 符号（apply 后段）→ app.<同名>（index 侧早绑定/声明后 publish）；
//   ⑤ 必要 import 自原模块（与 index 同源；不改导出面）。
//   ⑥ wire 包装头尾（本头 + 解构 + 发布 + 函数尾）。⛔ wire 内不 new 单例、无模块级可变状态。

import { readAnnouncementSettingsSync, readWorkspaceAnnouncement, recordAnnouncement, shouldInjectIntoWorker } from './announcement.js'
import { loadSettings as loadWorkspaceSettings } from './board.js'
import { sessionIdOfAgent } from './chain-advance.js'
import { isObject } from './index-helpers.js'
import { resolveInjectionAddressOf } from './injection-address.js'
import { createLeadSessionResolver } from './lead-session.js'
import { managerContextAdvisoryViewOf, managerContextThresholdsOfSettings, managerContextUsageOf } from './manager-context-guard.js'
import { createBootManagerFaceRetrier, createManagerAttributionRecorder, createManagerDispatchRetryScheduler, createManagerFaceEnsurer, createManagerFaceRetrier, createManagerFaceRetryScheduler, createQueuedManagerDispatcher } from './manager-face.js'
import * as managerRotation from './manager-rotation.js'
import * as managers from './managers.js'
import { createSourceMarkerPreStepHandler } from './message-source-marker.js'
import { createOrphanManagersPreStepHandler } from './orphan-managers-pre-step.js'
import { orphanManagersOf } from './orphan-managers.js'
import { consumeNotes, createNotesPreStepHandler, formatNotesBlock, noteTargetVisibleTo, readNotes } from './notes.js'
import { traceOriginSession } from './notification-address.js'
import { liveRootCount } from './parent-attribution.js'
import { resolveRuntimeConfig } from './runtime-config.js'
import { resolveRuntimeVersionOfContext, setDetectedRuntimeVersion } from './runtime-version.js'
import * as scopes from './scopes.js'
import { agentPresetOf } from './session-face.js'
import { candidateFilesOf, resolveDshHome, sessionsDirOf } from './session-usage.js'
import { appendEvent, isSchemaVersionGateError, readState, resolveWorkspace, withState } from './storage.js'
import * as teams from './teams.js'
import { setTraceWorkspace, trace, traceAt } from './trace.js'
import { createKnownWorkspaceLister } from './watchdog-runner.js'
import { agentCwdOf, createWorkspaceResolver, hasSuperagentState, headerOfAgent, resolveCandidateWorkspaceReadonly } from './workspace-resolvers.js'
import { defaultWorkspaceDirectoryOf, serviceSessionWorkspaceOf } from './workspace-root.js'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function applyWire1(app) {
  const { ctx, config } = app
  Object.assign(app, { readManagerRotationMode, readManagerContextUsageOfSession, managerContextAdvisoryOf, managerContextThresholdsOf: managerContextThresholdsOf })
  // ==== WIRE BODY BEGIN（源 L639–L1265；仅机械变换）====
  trace('apply start')

  // 早期版本 / 0.6.47 Ring1 V1：DSH 版本探测 probe 同源优先——
  // 与 `superagent_probe` 共用 host/runtime-version.js 探测链（pluginPackages loader row → app.asar → env）；
  // 进程内版本恒定 ⇒ 解析一次缓存，供 env/habits 分层校验/注入与看板/status 共用；拿不到 ⇒ 不缓存
  // （读侧 prompt-layers.readDshVersion 继续走同一链 + runtime.json fallback，未知不编造）。
  try { setDetectedRuntimeVersion(resolveRuntimeVersionOfContext(ctx)) } catch { /* fail-soft：读侧自带 fallback 链 */ }

  /** Fallback workspace when no Superagent tool ran yet (host working-directory default).
   * 早期版本 R5-L：取 `workingDirectory.defaultDirectory` 收口 workspace-root
   *  （不再本地读 service 字段）。 */
  app.defaultWorkspace = () => {
    const directory = defaultWorkspaceDirectoryOf(ctx)
    return directory !== '' ? directory : undefined
  }

  /**
   * 早期版本 · D + 早期版本：工作区解析器（**只缓存权威结果**；fallback 只记 weak）。
   * 旧实现把扫描 fallback 缓存进 `activeWorkspace` ⇒ 重启后先扫到别的项目（`另一项目工作区`）
   * 就把看板钉死；现在未命中权威结果时每次 resolve/看板请求都会重扫，直到命中 state.json。
   *
   * 早期版本：boot 恢复/对账的幂等状态前置声明（onAuthoritative 可能在任意 resolve 后回调，
   * 函数声明 hoist 到 apply 顶部，闭包读取的这两个变量必须在 resolver 创建前完成初始化）。
   */
  app.bootMaintenanceKicked = false
  app.bootMaintenanceRunning = false
  /**
   * 工具 hook 装配时已知的工作区（`null`=未装配；`'-'`=装配时首个权威工作区尚未解析）。
   * 用途：装配行带 workspace 维度；解析晚于装配时由 onAuthoritative 补一行（只补一次）。
   */
  app.toolHooksInstalledWorkspace = null
  /**
   * 早期版本 C7：本进程**启动序列 id**（重启 = 新序列）。
   * 用途：同序列二次 boot ⇒ 已处理票不重复动作（restart-recovery `already-recovered-same-boot`）；
   * 跨序列（真重启）⇒ `state.restartRecovery.boots[]` 合并去重（不重复事件/通知）。
   */
  app.bootSequenceId = `${process.pid}-${Date.now().toString(36)}`
  app.workspaceResolver = createWorkspaceResolver({
    ctx,
    trace,
    defaultWorkspace: app.defaultWorkspace,
    hasStateFile: hasSuperagentState,
    // 早期版本：权威 workspace 解析成功（含工具带出）⇒ 补踢 boot 恢复；已跑过则幂等跳过。
    // 早期版本 [C]：首个权威 workspace ⇒ trace 切换到 `<workspace>/.superagent/tmp/plugin-apply.log`（buffer 先 flush）。
    onAuthoritative: (workspace) => {
      try { setTraceWorkspace(workspace) } catch { /* trace 永不打断 */ }
      try { app.noteKnownWorkspace(workspace) } catch { /* fail-soft */ }
      // 装配早于首个权威工作区解析 ⇒ 解析后补一行（只补一次；主落点此时已是本工作区）。
      try {
        if (app.toolHooksInstalledWorkspace === '-') {
          app.toolHooksInstalledWorkspace = workspace
          trace('tool hooks installed (workspace resolved)', workspace)
        }
      } catch { /* trace 永不打断 */ }
      void app.kickBootMaintenance('authoritative-resolution')
    },
  })

  /**
   * 取工作区（供会话面/看板/看门狗）：只认权威结果（state 扫描命中 / 工具带出），
   * 都没有就回落 host 默认目录（不把别的项目当成本工作区）。
   * 早期版本：`tool` 来源同样是权威（早期版本只认 state，工具活动后会丢工作区）。
   */
  app.resolveActiveWorkspace = async () => {
    const resolved = await app.workspaceResolver.resolve()
    if ((resolved?.source === 'state' || resolved?.source === 'tool') && typeof resolved.workspace === 'string' && resolved.workspace !== '') return resolved.workspace
    return app.defaultWorkspace()
  }

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.31 Ring2 ⑬
  // 多工作区枚举：① workspaceRegistry 可列 API 只读探测 → ② resolver.active() → ③ 进程内已知集合
  // → ④ fallback 只读扫 projcache（60s 缓存；单区失败 fail-soft，详见 host/watchdog-runner.js）。
  // -------------------------------------------------------------------------
  /** 进程内已知工作区集合（工具/看板/权威解析带出的工作区累积；归一后存储）。 */
  app.knownWorkspaceSet = new Set()
  app.noteKnownWorkspace = (workspace) => {
    try {
      if (typeof workspace !== 'string' || workspace.trim() === '') return
      app.knownWorkspaceSet.add(workspace.trim())
      if (app.knownWorkspaceSet.size > 100) {
        // 防膨胀：只保留最近 100 个（Set 迭代序=插入序）。
        const first = app.knownWorkspaceSet.values().next().value
        if (typeof first === 'string') app.knownWorkspaceSet.delete(first)
      }
    } catch { /* fail-soft */ }
  }
  /**
   * 只读探测 `ctx.get('workspaceRegistry')` 的**可列 API**（方法名逐个探测；调用失败/非数组 ⇒ 放弃）。
   * 《DSH 0.2.2-rc.3 只读调研：registry 暴露 archiveSession/archivedSessionIds 等；可列方法名以实际探测为准。》
   */
  app.probeWorkspaceRegistryList = () => {
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
      if (registry === null || registry === undefined || typeof registry !== 'object') return undefined
      const normalizeRows = (value) => {
        if (Array.isArray(value)) return value
        if (value !== null && typeof value === 'object' && typeof value[Symbol.iterator] === 'function' && typeof value !== 'string') {
          try { return [...value] } catch { return undefined }
        }
        return undefined
      }
      for (const method of ['listWorkspaces', 'list', 'listAll', 'all']) {
        const fn = registry[method]
        if (typeof fn !== 'function') continue
        try {
          const value = fn.call(registry)
          if (value !== null && typeof value?.then === 'function') continue // 异步方法不在同步探测里等（避免副作用）
          const rows = normalizeRows(value)
          if (rows !== undefined && rows.length > 0) return rows
          if (rows !== undefined) return rows
        } catch { /* try next */ }
      }
      for (const key of ['workspaces', 'list']) {
        const value = registry[key]
        if (value === undefined) continue
        const rows = normalizeRows(value)
        if (rows !== undefined) return rows
      }
      return undefined
    } catch {
      return undefined
    }
  }
  app.workspaceLister = createKnownWorkspaceLister({
    trace,
    activeWorkspace: () => (typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined),
    knownWorkspaces: () => app.knownWorkspaceSet,
    hasStateFile: hasSuperagentState,
    probeRegistry: () => app.probeWorkspaceRegistryList(),
    scanBudgetMs: 400,
    scanMaxFiles: 2000,
  })
  /** 已知工作区（异步；看板/诊断/巡检共用；永不抛）。 */
  app.listKnownWorkspaces = async () => {
    try { return await app.workspaceLister.list() } catch { return { workspaces: [], sources: {} } }
  }

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.31 Ring1 [A/B/D/⑩]：总管面补装重试 + 跨工作区候选校验 + 轮换设置读取
  //
  //
  //  - A：`retryManagerFace`（reset activationWindow → redecorateOnActivation → 校验 face binding）；
  // 触发点=agent/created skip 后延迟重试 / attribution 命中后 / **派单前**；
  // 派单前补装仍失败 ⇒ **无面不派单**（票保持 queued + 通知，不 failed）；
  //  - B：派单候选跨工作区校验（registry 历史污染行不被误路由；无法判定 ⇒ 允许 + trace unknown）；
  //  - D：per-chain 轮换的 queued 票在 `agent/created` 命中 managerName 后自动补装+派单；
  //  - ⑩：apply/workspace 解析后对 `state.managers` 逐个补装（live ⇒ redecorate；cold ⇒ trace），
  // 不只依赖 agent/created。
  // -------------------------------------------------------------------------

  /** live agent 取用（`ctx.get('agents').get`；永不抛）。 */
  app.liveAgentOf = (sessionId) => {
    try {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return undefined
      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      if (agents === null || agents === undefined || typeof agents.get !== 'function') return undefined
      return agents.get(id)
    } catch {
      return undefined
    }
  }

  /** 读 workspace 的 `managerRotation`（settings 缺失/非法 ⇒ 默认 per-chain；永不抛）。 */
  async function readManagerRotationMode(workspace) {
    try {
      if (typeof workspace !== 'string' || workspace === '') return managerRotation.DEFAULT_MANAGER_ROTATION
      const loaded = await loadWorkspaceSettings(workspace)
      if (loaded?.ok === true && loaded.settings !== null && typeof loaded.settings === 'object') {
        return managerRotation.normalizeManagerRotation(loaded.settings.managerRotation)
      }
    } catch { /* fail-soft：用默认 */ }
    return managerRotation.DEFAULT_MANAGER_ROTATION
  }

  /** 读 workspace settings（失败 ⇒ null；永不抛）。G2b-1：阈值/轮换共用同一次读。 */
  async function readWorkspaceSettingsSafe(workspace) {
    try {
      if (typeof workspace !== 'string' || workspace === '') return null
      const loaded = await loadWorkspaceSettings(workspace)
      if (loaded?.ok === true && loaded.settings !== null && typeof loaded.settings === 'object') return loaded.settings
    } catch { /* fail-soft：用默认 */ }
    return null
  }

  /**
   * G2b-1：读 workspace 的总管上下文阈值两键 ⇒ guard `thresholds` 入参（永不抛）。
   * settings 缺失/未设/越界 ⇒ 该键缺席 ⇒ guard 回退默认对 0.5/0.6；`checkpoint >= rotate` ⇒ 整组回退（guard 内实现）。
   * @param {object|null} settings workspace settings（可为 null）
   * @returns {{checkpointRatio?:number, rotateRatio?:number}}
   */
  function managerContextThresholdsOf(settings) {
    return managerContextThresholdsOfSettings(settings)
  }

  /**
   * 早期版本 R2 / M2：总管会话上下文压力（只读 projcache）。
   *
   * 数据源 = `${DSH_HOME}/storages/session_projcache/sessions/<sessionId>.json` 的 `contextPressure`
   * 投影（DSH 内部存储，**非公开契约**：形态守卫失败/读不到 ⇒ `available:false` + reason，不猜）。
   * 用于 I3 一链一总管阈值兜底提示；⛔ 不写盘、不改 settings、不触发压缩/换人。
   *
   * G2b-1：**判不可得时必须保留原因**（不再统一 null）——
   *  `projcache-missing`（投影文件未就绪）/ `projcache-bad-json`（文件存在但 JSON 解析失败）/
   *  `projcache-unreadable`（目录/文件名解析不可用）；形态不符由 `managerContextUsageOf` 自带 reason。
   * @param {string} sessionId
   * @returns {{available:boolean, reason?:string}} `managerContextUsageOf` 结果或不可得视图（永不 null）
   */
  function readManagerContextUsageOfSession(sessionId) {
    try {
      const id = typeof sessionId === 'string' ? sessionId : ''
      if (id === '') return { available: false, reason: 'session-id-missing' }
      const home = resolveDshHome()
      const dir = sessionsDirOf(home)
      if (dir === '') return { available: false, reason: 'projcache-unreadable' }
      let badJson = false
      for (const candidate of candidateFilesOf(id)) {
        const path = join(dir, candidate)
        if (existsSync(path) !== true) continue
        try {
          return managerContextUsageOf(JSON.parse(readFileSync(path, 'utf8')))
        } catch {
          badJson = true
        }
      }
      return { available: false, reason: badJson ? 'projcache-bad-json' : 'projcache-missing' }
    } catch {
      return { available: false, reason: 'projcache-unreadable' }
    }
  }

  /**
   * 早期版本 R2 / M2：一链一总管上下文兜底视图（apply 注入 createFlowCore）。
   * per-ticket 每环换人 ⇒ 策略返回 none（不追加建议）；单总管（per-chain/reuse）⇒ 按压力给检查点/换人建议。
   *
   * G2b-1：
   *  - 阈值改从 settings 两键现读（`managerContextCheckpointRatio`/`managerContextRotateRatio`，缺省 0.5/0.6）；
   *  - 「检测不可得」**不再早退 undefined** —— 交给 `managerContextAdvisoryViewOf` 产出「不可得」视图
   *    （看板/注入提示是硬要求，⛔ 静默）；**低于检查点阈值仍返回 undefined**（低噪不注入）。
   * @param {{workspace?:string, rotation?:string, sessionId?:string, chain?:object, chainId?:string}} [input]
   * @returns {Promise<object|undefined>} `evaluateManagerRotationFallback` 视图；不适用/低于阈值 ⇒ undefined
   */
  async function managerContextAdvisoryOf(input = {}) {
    try {
      const i = isObject(input) ? input : {}
      const settings = await readWorkspaceSettingsSafe(i.workspace)
      const rotation = managerRotation.normalizeManagerRotation(
        typeof i.rotation === 'string' && i.rotation !== ''
          ? i.rotation
          : (settings !== null ? settings.managerRotation : undefined),
      )
      if (managerRotation.isPerTicketRotation(rotation)) return undefined
      const sessionId = typeof i.sessionId === 'string' ? i.sessionId : ''
      if (sessionId === '') return undefined
      const usage = app.readManagerContextUsageOfSession(sessionId)
      // G2b-1：action=none 且 usage 可得（低于阈值）⇒ undefined —— 不注入「总管上下文」提示（低噪口径）；
      // usage 检测不可得 ⇒ 产出「不可得」视图（看板/注入可见，不猜数值、不换人）。
      return managerContextAdvisoryViewOf({
        rotation,
        usage,
        thresholds: managerContextThresholdsOf(settings),
        ringsDone: Number.isInteger(i.chain?.cursor) ? i.chain.cursor : undefined,
        total: managerRotation.plannedRingTotalOf(i.chain),
        chainId: typeof i.chainId === 'string' ? i.chainId : (typeof i.chain?.id === 'string' ? i.chain.id : undefined),
      })
    } catch {
      return undefined
    }
  }

  /** 派单候选 cwd 只读解析（live `header.cwd` → projcache；读不到 ⇒ undefined=unknown）。 */
  app.candidateWorkspaceOf = (sessionId) => resolveCandidateWorkspaceReadonly(sessionId, { agentOf: app.liveAgentOf })

  // -------------------------------------------------------------------------
  // Root 会话校验器（R1/T-20261205-676：工作区级 lead 解析器已整体删除）。
  //
  // 现只保留 `validateSession`（live header → 冷快照 `rootSessionVerdictOf` 五判 + 归档/账本排除），
  // 供写侧 `scope.leadSessionId` 校验、冷唤醒前验根、handover 目标校验复用；
  // ⛔ 不再有候选链 / `state.leadSession` 单例 / attach 记录（用户裁定「把工作区 lead 那个设定彻底删干净」）。
  // -------------------------------------------------------------------------
  app.leadSessionResolver = createLeadSessionResolver({
    readState,
    withState,
    liveAgentOf: app.liveAgentOf,
    headerOfAgent: (agent) => headerOfAgent(agent),
    presetOfAgent: (agent) => {
      try { return agentPresetOf(ctx, agent) ?? '' } catch { return '' }
    },
    hasStateFile: hasSuperagentState,
    // F10 R2：归档会话不算有效 root（provider 单一来源；运行期读 registry ⇒ 归档后立即生效）。
    archivedSessionIds: () => app.archivedSessionIdsOf(),
    trace,
    now: () => new Date().toISOString(),
  })

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.54 Ring1：**注入寻址生产接线（唯一入口）**。
  //
  // 三类注入（PROG `emitProgress` / 压缩代办 `createCompressionDelegator` / 里程碑整理
  // `createPromptLayersMilestoneRunner`）都经本闭包 → `host/injection-address.js#resolveInjectionAddressOf`：
  // 票 originSessionId（过账本总管/执行者过滤）→ chain.ownerSessionId → 排链工单 origin（⛔ 链 origin 不参赛）
  //   → **scope.leadSessionId 唯一兜底**（未归档 scope；经 validateSession 复校验）；
  // 无 scope lead ⇒ `scope-lead-*` 结构化 fail-closed（调用方零投递 + 可见失败落账/事件/trace；⛔ 无单例回退）。
  // ⛔ 不在各注入点各接一套解析（避免第二套寻址口径）。
  // -------------------------------------------------------------------------
  /**
   * @param {{state?:object, workspace?:string, ticketId?:string, chainId?:string, ref?:string,
   *   cause?:string, sources?:Array<object>}} [input]
   * @returns {Promise<{ok:boolean, sessionId:string, source:string, code:string|null,
   *   ambiguous:boolean, considered:Array<object>}>}
   */
  app.resolveInjectionAddress = async (input = {}) => {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace : ''
    let state = isObject(i.state) ? i.state : undefined
    if (!isObject(state) && workspace !== '') {
      try { state = await readState(workspace) } catch (error) {
        // 早期版本 / v1 兼容退役 R2：注入寻址 ⛔ 不得把 v1 账本当空账本静默跳过（结构化错误上抛，保留迁移指北）。
        if (isSchemaVersionGateError(error)) throw error
        state = undefined
      }
    }
    // R1（T-20261205-676）：**scope.leadSessionId = 唯一兜底**（用户裁定「兜底是建立scope那个会话」）。
    // 目标 = 链所属未归档 scope 的 leadSessionId（chainId；无 chainId 时由 ticket.chainId 推导）；
    // ⛔ 不再回退「工作区唯一 root / state.leadSession」。
    const chainIdForScope = typeof i.chainId === 'string' && i.chainId !== ''
      ? i.chainId
      : (isObject(state) && isObject(state.tickets) && typeof i.ticketId === 'string'
        ? (typeof state.tickets[i.ticketId]?.chainId === 'string' ? state.tickets[i.ticketId].chainId : '')
        : '')
    let scopeLeadCandidate
    try {
      const found = scopes.scopeLeadOfChainOf(isObject(state) ? state.scopes : [], chainIdForScope)
      scopeLeadCandidate = found.ok === true
        ? { scopeId: found.scopeId, sessionId: found.sessionId }
        : { scopeId: typeof found.scopeId === 'string' ? found.scopeId : '', sessionId: '', code: typeof found.code === 'string' ? found.code : '' }
    } catch {
      scopeLeadCandidate = { sessionId: '', code: 'scope-lead-lookup-failed' }
    }
    const addressResult = await resolveInjectionAddressOf(state, {
      ...i,
      workspace,
      scopeLeadCandidate,
      // 读侧复校验：同源 root 校验（live→冷快照 五判 + 归档/账本排除）。
      validateSession: (ws, sessionId, snapshot) => app.leadSessionResolver.validateSession(
        ws,
        sessionId,
        isObject(snapshot) ? { state: snapshot } : {},
      ),
      // F10 R2：显式归属候选若命中已归档会话 ⇒ 记 excluded-session 并继续（回退到唯一 root）。
      excludeSessionIds: app.archivedSessionIdsOf(),
      trace,
      // R1（T-20261205-676）：⛔ 不再提供工作区级 lead 兜底；注入寻址只认显式归属 + `scope.leadSessionId`。
      liveRootCount: (ws) => app.liveRootCountOfWorkspace(ws),
    })
    // 早期版本 R8b（收敛版）：**可追踪审计**——同一上下文跑统一回溯解析（`traceOriginSession`），
    // 作为 tracePath/objectRefs/traceResolvedVia 留痕；⛔ 不改既有注入寻址目标选择/多 root 闸语义
    // （m83 E9b 断言不弱化；压缩代办/里程碑/PROG/longrun 消费方可按需带审计字段）。
    let traced = { ok: false, code: 'not-traced', tracePath: '', objectRefs: { chainId: null, ticketId: null, scopeId: null }, resolvedVia: 'none' }
    try {
      traced = traceOriginSession(state, {
        ...(typeof i.chainId === 'string' && i.chainId !== '' ? { chainId: i.chainId } : {}),
        ...(typeof i.ticketId === 'string' && i.ticketId !== '' ? { ticketId: i.ticketId } : {}),
        ...(typeof i.ref === 'string' && i.ref !== '' ? { ref: i.ref } : {}),
        ...(Array.isArray(i.sources) ? { originSessionIds: i.sources } : {}),
      }, { archivedSessionIds: app.archivedSessionIdsOf() })
    } catch {
      /* trace 是审计增强，不阻断既有注入寻址 */
    }
    // N-4 R3-4：scope 负责会话命中 ⇒ 审计 objectRefs 带 scopeId（事件/账本可追溯；旧路径逐字不变）。
    const traceObjectRefs = isObject(traced.objectRefs)
      ? { ...traced.objectRefs }
      : { chainId: null, ticketId: null, scopeId: null }
    if (addressResult?.source === 'scope-lead' && typeof addressResult.scopeId === 'string' && addressResult.scopeId !== '') {
      traceObjectRefs.scopeId = addressResult.scopeId
    }
    return {
      ...addressResult,
      tracePath: typeof traced.tracePath === 'string' ? traced.tracePath : '',
      objectRefs: traceObjectRefs,
      traceResolvedVia: traced.ok === true ? traced.resolvedVia : (addressResult?.ok === true ? 'legacyFallback' : 'none'),
      trace: {
        ok: traced.ok === true,
        sessionId: traced.sessionId ?? '',
        code: traced.code ?? null,
        resolvedVia: traced.resolvedVia ?? 'none',
      },
    }
  }

  // 早期版本 [A]：总管面补装重试（工厂；幂等/fail-soft）。`decoration` 在 apply 后段创建，
  // getDecoration 延迟读取 ⇒ 本实例可在装饰安装前定义（触发点都在装饰装好之后）。
  /** 既有唯一补装实现（安装动作单源；⛔ 不新增第二套安装实现）。 */
  app.retryManagerFaceRetrier = createManagerFaceRetrier({
    getDecoration: () => app.decoration,
    trace,
    traceAt,
    liveAgentOf: app.liveAgentOf,
  })

  // 早期环14（N）：**总管面安装/补装单源触发入口**——
  // assignment（派单前）/ chain_managers_set（注册补装）/ 重试·恢复（agent/created skip 调度、
  // attribution、boot、dispatcher、manual-recover）全部经本实例；失败可见（trace + 事件 + 注入 lead 一行）。
  // ⛔ 只包装既有唯一安装实现（retryManagerFaceRetrier），不另造安装器。
  app.ensureManagerFace = createManagerFaceEnsurer({
    retryManagerFace: app.retryManagerFaceRetrier,
    appendEvent,
    // 注入 lead 一行＝apply 域**单一通知漏斗**（因果优先解析目标；本函数只在 apply 完成后被调用）。
    // 惰性引用 + try/catch：漏斗在作用域稍后创建；未就绪/异常 ⇒ 如实返回 code（ensure 事件 leadNotice 可见）。
    notifyLead: async (input) => {
      try {
        if (typeof app.leadNotificationFunnel?.notifyLead === 'function') return await app.leadNotificationFunnel.notifyLead(input)
      } catch { /* fail-soft：通知失败由 ensure 的 leadNotice 如实记录 */ }
      return { ok: false, code: 'notify-funnel-unavailable' }
    },
    trace,
    traceAt,
    workspaceOf: (sessionId) => {
      try { return app.candidateWorkspaceOf(sessionId) ?? '' } catch { return '' }
    },
    now: () => new Date().toISOString(),
  })

  /** 早期版本 [A]：延迟补装调度（500ms/1500ms/5000ms ≤3 次；命中即停；同一会话去重；unref 不阻退出）。 */
  app.scheduleManagerFaceRetry = createManagerFaceRetryScheduler({ retry: app.ensureManagerFace, trace })

  // 早期版本 C4：dispatcher `matched>0 assigned=0` ⇒ 退避重试调度（0.5/1.5/5s ≤3 次；命中即停）。
  // 延迟初始化：scheduler 的 retry 回调需要引用同一个 dispatcher 实例（闭包在调用时才解析）。
  
  app.scheduleManagerDispatchRetry = createManagerDispatchRetryScheduler({
    retry: (sessionId, options) => app.dispatchQueuedManagerTicketsFor(sessionId, {
      reason: typeof options?.reason === 'string' && options.reason !== '' ? options.reason : 'dispatch-retry',
    }),
    trace,
  })

  // G-P2-3：两个退避重试调度器的卸载取消（清全部待执行 timer + 关闭调度）。
  try {
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        try { app.scheduleManagerFaceRetry?.cancelAll?.() } catch { /* best-effort */ }
        try { app.scheduleManagerDispatchRetry?.cancelAll?.() } catch { /* best-effort */ }
      })
    }
  } catch (error) {
    trace(`retry scheduler dispose effect register failed: ${String(error).slice(0, 120)}`)
  }

  /** 早期版本 [D]：per-chain 新总管装好面后补派 queued manager 票（agent/created / boot 共用）。 */
  app.dispatchQueuedManagerTicketsFor = createQueuedManagerDispatcher({
    readState,
    trace,
    traceAt,
    liveAgentOf: app.liveAgentOf,
    candidateWorkspaceOf: app.candidateWorkspaceOf,
    // 早期环14（N）：面安装/补装统一经单源入口（失败可见：trace/事件/注入 lead 一行）。
    retryManagerFace: app.ensureManagerFace,
    resolveMainAgent: (sessionId) => app.resolveMainAgent(sessionId),
    assignManagerTicket: (workspace, ticket, originSessionId, leadAgent, options) => app.assignManagerTicket(workspace, ticket, originSessionId, leadAgent, options),
    resolveActiveWorkspace: () => (typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined),
    managerNameOf: (agent) => {
      try { return teams.treeNameOf(ctx, agent)?.self ?? '' } catch { return '' }
    },
    // 早期版本 C4：空转可见化（state/事件/通知）+ 退避重试调度。
    // 注意：`notice` 在本作用域稍后才定义 ⇒ 用惰性转发（调用时已初始化），避免 TDZ。
    withState,
    notice: (...args) => app.notice(...args),
    appendEvent,
    scheduleRetry: app.scheduleManagerDispatchRetry,
  })

  /** 早期版本 [⑩]：重启后 manager 面补装（live ⇒redecorate；cold ⇒trace；之后补派 queued manager 票）。 */
  app.retryManagerFacesOnBoot = createBootManagerFaceRetrier({
    readState,
    listManagers: managers.listManagers,
    liveAgentOf: app.liveAgentOf,
    // 早期环14（N）：重试/恢复路径同样经单源入口（cold 行由 boot 自己 skip，不误报失败）。
    retryManagerFace: app.ensureManagerFace,
    trace,
    traceAt,
    onLiveManager: (sessionId) => app.dispatchQueuedManagerTicketsFor(sessionId, { reason: 'boot-restart' }),
  })

  /**
   * 早期版本：per-workspace 项目公告注入（"类似每个工作区自有的 agent.md"）。
   *
   * 解析优先级：本会话 cwd（`workingDirectory.get(agent.session)`）→ 权威工作区缓存 → host 默认目录。
   * 读取：`host/announcement.js`（默认 `.superagent/公告.md`；settings `workspaceAnnouncementPath` 覆盖；
   * 逃逸/不可读/缺失 ⇒ fail-soft 跳过）。注入面：秘书面、总管面（worker 面走 `announcementForWorker`）。
   * 证据：registry（`announcementMetaOf` → superagent_status/看板）+ trace `announce injected rev/hash ...`。
   * 同步读取（会话面注册是同步路径）；永不抛。
   */
  app.resolveWorkspaceSyncOf = (agent) => {
    // 早期版本 R5-L：注入路径（公告/备注/env-habits 分层）根解析收口到
    // `host/workspace-root.js` 分段 helper——顺序保持旧契约：
    // ① 本会话 `workingDirectory.get(session)` → ② 权威工作区缓存 → ③ host `defaultDirectory`。
    try {
      const fromSession = serviceSessionWorkspaceOf(ctx, agent?.session)
      if (fromSession !== '') return fromSession
    } catch {
      /* fall through */
    }
    try {
      // 早期版本：本函数是**同步**路径，不能调用 async 的
      // `boardWorkspace()`（返回 Promise ⇒ `typeof === 'string'` 恒假 ⇒ 缓存命中也不生效）。
      // 用 resolver 的同步权威缓存 `active()`（由 resolve/warm 写入；未解析时为 undefined）。
      const cached = typeof app.workspaceResolver.active === 'function' ? app.workspaceResolver.active() : undefined
      if (typeof cached === 'string' && cached !== '') return cached
    } catch {
      /* fall through */
    }
    const fallback = defaultWorkspaceDirectoryOf(ctx)
    return fallback !== '' ? fallback : undefined
  }
  /** 读一次公告 + 记录 registry + trace（surface 区分注入面）。永不抛。 */
  app.loadAnnouncementFor = (agent, surface) => {
    try {
      const workspace = app.resolveWorkspaceSyncOf(agent)
      if (typeof workspace !== 'string' || workspace === '') return undefined
      const settings = readAnnouncementSettingsSync(workspace)
      const resolved = resolveRuntimeConfig({ config, settings })
      const meta = readWorkspaceAnnouncement(workspace, {
        settings: {
          workspaceAnnouncementPath: resolved.workspaceAnnouncementPath,
          workspaceAnnouncementWorkers: resolved.workspaceAnnouncementWorkers,
        },
      })
      recordAnnouncement(workspace, surface, meta)
      traceAt(workspace, `announce ${meta.present ? 'injected' : 'missing'} surface=${surface} workspace=${workspace} path=${meta.path ?? '-'} rev=${meta.rev ?? '?'} hash=${meta.hash16 ?? '-'} bytes=${meta.bytes ?? 0}/${meta.originalBytes ?? 0}${meta.reason ? ` reason=${meta.reason}` : ''}`)
      return meta
    } catch (error) {
      trace(`announce read failed surface=${surface}: ${String(error)}`)
      return undefined
    }
  }
  app.announcementForSecretary = (agent) => app.loadAnnouncementFor(agent, 'secretary')
  app.announcementForManagerFace = (agent) => app.loadAnnouncementFor(agent, 'manager')
  /** worker 面：默认不注入；settings.workspaceAnnouncementWorkers=true 才返回 block。 */
  app.announcementForWorker = (agent) => {
    try {
      const workspace = app.resolveWorkspaceSyncOf(agent)
      if (typeof workspace !== 'string' || workspace === '') return null
      const settings = readAnnouncementSettingsSync(workspace)
      const resolved = resolveRuntimeConfig({ config, settings })
      if (resolved.workspaceAnnouncementWorkers !== true) return null
      const meta = app.loadAnnouncementFor(agent, 'worker')
      return shouldInjectIntoWorker(meta) ? meta : null
    } catch (error) {
      trace(`announce worker read failed: ${String(error)}`)
      return null
    }
  }

  /**
   * 早期版本：
   * 读 pending 备注 →（先落盘 consume）→ 返回注入块；失败保留 pending 下次重试。
   *
   * 语义：consume 成功才算注入成功（先标 consumed 再返回块），保证同一条只注入一次；
   * 会话面激活与 `agent/pre-step` 两个注入点都走这里/同一 notes 模块口径。
   */
  app.notesForActivation = (agent) => {
    try {
      const workspace = app.resolveWorkspaceSyncOf(agent)
      if (typeof workspace !== 'string' || workspace === '') return { injected: 0, block: '' }
      const read = readNotes(workspace)
      if (!Array.isArray(read.pending) || read.pending.length === 0) return { injected: 0, block: '', workspace }
      // dev98 T2（D4）：多秘书会话归属 —— 只读/消费「通用 + 目标=本会话」的 pending（**他人目标保留**，
      // 不抢读其它会话的留言）；当前会话未知 ⇒ 只消费通用。无匹配 ⇒ 不注入、不消费。
      const activationSessionId = sessionIdOfAgent(agent)
      const pending = read.pending.filter((row) => noteTargetVisibleTo(row, activationSessionId))
      if (pending.length === 0) return { injected: 0, block: '', workspace }
      const block = formatNotesBlock(pending)
      if (block === '') return { injected: 0, block: '', workspace }
      const consumed = consumeNotes(workspace, {
        ids: pending.map((row) => row.id),
        by: 'secretary:activation',
        ...(activationSessionId === '' ? {} : { sessionId: activationSessionId }),
      })
      if (consumed.ok !== true) {
        trace(`notes activation: consume failed ${consumed.code ?? 'unknown'} ⇒ 保留 pending 下次重试`)
        return { injected: 0, block: '', workspace }
      }
      traceAt(workspace, `notes activation: injected=${consumed.consumed?.length ?? pending.length} pending=${consumed.pending ?? 0} workspace=${workspace} session=${activationSessionId === '' ? 'unknown' : activationSessionId}`)
      return { injected: consumed.consumed?.length ?? pending.length, block, workspace }
    } catch (error) {
      trace(`notes activation failed: ${String(error)}`)
      return { injected: 0, block: '' }
    }
  }
  /** 早期版本：`agent/pre-step` 注入器工厂（每回合检查 pending；先落盘 consume 再注入）。 */
  app.notesPreStepHandlerFactory = () => createNotesPreStepHandler({
    resolveWorkspace: (agent) => app.resolveWorkspaceSyncOf(agent),
    // dev98 T2（D4）：注入会话 id（多会话归属：只消费通用+本会话，保留他人目标）。
    sessionIdOf: (agent) => sessionIdOfAgent(agent),
    trace,
  })
  /**
   * 早期版本 R1 F15：`agent/pre-step` **消息来源中转标注**工厂
   * （独立 handler：宿主通知/子agent反馈开头插标记；真实用户输入不动、识别不可靠只记 unknown；fail-soft）。
   * 不碰 notes/promptLayers 两个既有 pre-step handler 语义；秘书面/总管面在 session-face.js 各自注册。
   */
  app.sourceMarkerPreStepFactory = () => createSourceMarkerPreStepHandler({ trace })

  /**
   * 2026-12-04 无链总管提醒（授权文档 M2 / lead 裁定「可注入依赖」）：秘书面 `agent/pre-step` handler 工厂。
   * 依赖全部从 app 注入 —— `resolveWorkspaceSyncOf`（当前会话工作区）、`sessionIdOfAgent`（当前会话 id）、
   * `readState`（读 `state.managers` / `state.chains`）、`trace`。
   *
   * 数据源（lead 2026-12-04 二次裁定）：**`state.managers[]`**（catalog 路线实测不通——那些会话根本不在
   * catalog 里）。`orphanReader` 直接把登记表与 chains 喂给 `orphanManagersOf`，⛔ 不改事件面 / schemaVersion。
   *
   * 归档补判（2026-12-05 R1 任务卡）：同时把 DSH 宿主归档表传给判定器——已归档总管不再误报「无链」。
   * 来源单一 = `app.archivedSessionIdsOf`（`workspace-registry.js#archivedSessionIdsOfCtx` 的装配别名）；
   * 非函数/抛错/不可得 ⇒ `undefined` ⇒ 判定器按空集处理（旧行为，fail-soft）。
   */
  app.orphanManagersPreStepFactory = (agent, extraDeps = {}) => createOrphanManagersPreStepHandler({
    resolveWorkspace: () => app.resolveWorkspaceSyncOf(agent),
    sessionIdOf: (payloadAgent) => sessionIdOfAgent(payloadAgent),
    // 判定器入参 = {managers, chains, archivedSessionIds}：managers 为 `state.managers[]`，chains 为 `state.chains`。
    orphanReader: async ({ workspace }) => {
      const state = await readState(workspace)
      let archivedSessionIds
      try {
        archivedSessionIds = typeof app.archivedSessionIdsOf === 'function' ? app.archivedSessionIdsOf() : undefined
      } catch {
        archivedSessionIds = undefined
      }
      return orphanManagersOf({
        managers: Array.isArray(state?.managers) ? state.managers : [],
        chains: isObject(state?.chains) ? state.chains : {},
        archivedSessionIds,
        nowMs: Date.now(),
      })
    },
    trace,
    now: () => Date.now(),
    ...(isObject(extraDeps) ? extraDeps : {}),
  })

  /**
   * 早期版本：`managerFaceAttribution` 命中（via=state/tree/env）⇒ upsert 持久注册表。
   *
   * 早期版本 / 0.6.31 Ring1 [B]（阻断项修复）：实现改为工厂 `createManagerAttributionRecorder`——
   * 写 **agent 自己 cwd 所属工作区** 的 state.managers（不再用全局 resolver；真机污染：本工作区总管
   * `0c30d723` 被写进 godot state）。cwd 读不到/该目录无 `.superagent/state.json` ⇒ 丢弃 + trace
   * `manager registry skip cross-workspace`；写成功后触发一次幂等总管面补装（A 触发点②）。
   * best-effort 永不抛、不阻塞装饰。
   */
  app.recordManagerFromAttribution = createManagerAttributionRecorder({
    readState,
    withState,
    hasStateFile: hasSuperagentState,
    agentCwdOf: (sessionId) => {
      try { return String(headerOfAgent(app.liveAgentOf(sessionId)).cwd ?? '') } catch { return '' }
    },
    trace,
    traceAt,
    // 早期环14（N）：attribution 命中后的补装同经单源入口（失败可见；已装面 only trace-free 速返）。
    retryManagerFace: app.ensureManagerFace,
  })

  // O5-R2（2026-12-02 用户裁定 v2 Q5=A）：启动迁移 `migrateWorkspaceManagers`/`planMigration` 已退役
  // （现盘迁移无缺口；不再自动补注册表）。`readArchiveManagerSeeds` 只读 seeds 保留（命名占用/派单种子）。
  try {
    ctx.logger.info('superagent: M2 loaded')
  } catch {
    /* logger optional */
  }

  /** 早期版本：运行配置（apply config 优先 > workspace settings > 默认）。 */
  // ==== WIRE BODY END ====
}