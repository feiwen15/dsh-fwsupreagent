// O2-R2 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 4837–6468，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { PAUSE_AUDIT_RAW_LIMIT, pauseAuditFailureOf, readAuditLeadContextDigest } from './audit-pure.js'
import { isNonEmptyString, isObject } from './index-helpers.js'
import { buildManagerMissingActions } from './manager-naming.js'
import { writeNotice } from './notices.js'
import * as pauseAudit from './pause-audit.js'
import * as pauseCore from './pause-core.js'
import { sha256Of as layerBlockHash } from './prompt-layers.js'
import * as statusNorm from './status-normalize.js'
import { WATCHDOG_CONTROL_EVENTS, bindWorkspacePauseHoldInPlace, clearWorkspacePauseHoldsInPlace } from './watchdog-control.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/**
 * 早期环3：`superagent_pause` / `superagent_resume`
 * 的 host 执行体（工具层 `setToolHooks.pauseScope/resumeScope` 接线；依赖全部可注入，单测可 fake）。
 *
 * 事务：pause/resume 的**状态置位 + 审计事件**在同一个 `withState` 事务内由 pause-core 完成（原子）；
 * 事务成功后才做「补推」（resume：chain continuation / 票 replay-report / review-handoff / drain）。
 * 补推全部幂等（advance 幂等、driver 注入幂等键、drain 去抖 + 状态再查）⇒ 重复 resume 不重复派单/注入。
 *
 * @param {object} deps
 *   - withState/readState/appendEvent（必需；与 storage.js 同口径）
 *   - pauseCore（默认本模块 import 的 pause-core）
 *   - hasActiveWorker(ticket)->boolean：票是否有活跃执行者（pause 用；真机=workers 注册表在飞判据）
 *   - isWorkerLive(ticket)->boolean：resume 后执行者是否存活（失联 ⇒ needs_you(worker-lost)）
 *   - continueChainAfterResume(workspace, chainId)->Promise<object>：链恢复补推（advance/start-worker/none）
 *   - scheduleDispatchDrain(workspace)：queued 票补派
 *   - replayReport(workspace, ticketId)->Promise<object>：冻结报告回放（flow.handleReport）
 *   - restoreReviewHandoff({workspace,ticketId})->Promise<object>：恢复后补投审阅（driver 幂等）
 *   - serviceOf(name)->unknown：宿主服务只读探测（缺省 ⇒ undefined；装配注入，工厂内部不直接引用宿主 ctx）
 *   - trace/now
 * @returns {{pauseScope:Function, resumeScope:Function}}
 */
export function createPauseResumeHooks(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const pauseCoreNs = isObject(d.pauseCore) ? d.pauseCore : pauseCore
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const hasActiveWorker = typeof d.hasActiveWorker === 'function' ? d.hasActiveWorker : () => false
  const isWorkerLive = typeof d.isWorkerLive === 'function' ? d.isWorkerLive : () => false
  const continuation = typeof d.continueChainAfterResume === 'function'
    ? d.continueChainAfterResume
    : async () => ({ ok: false, action: 'none', reason: 'no-continuation' })
  const drain = typeof d.scheduleDispatchDrain === 'function' ? d.scheduleDispatchDrain : () => {}
  const replayReport = typeof d.replayReport === 'function' ? d.replayReport : async () => ({ ok: false, code: 'no-replay' })
  const reviewHandoff = typeof d.restoreReviewHandoff === 'function'
    ? d.restoreReviewHandoff
    : async () => ({ ok: false, code: 'no-review-handoff' })
  /** 2026-12-02 用户看板：暂停 applied 后写「暂停原因」通告（唯一汇点、fail-soft）。测试可注入 fake 避免真实 IO。 */
  const writeNoticeFn = typeof d.writeNotice === 'function' ? d.writeNotice : writeNotice
  // -------------------------------------------------------------------------
  // 早期版本b R4
  //
  // `superagent_pause({subagents:"interrupt"})` 的 host 能力（取消在飞 turn / 恢复唤回）全部依赖注入，
  // 单测可 fake；任一能力缺失 ⇒ 结果体 `degraded:true` + 明细（⛔ 不假报已停）。
  // -------------------------------------------------------------------------
  const readStateFn = typeof d.readState === 'function' ? d.readState : undefined
  /** 本工作区 worker 注册表快照（[{sessionId,ticketId,status,workspaceDir}]；host 已按工作区过滤）。 */
  const listWorkspaceWorkers = typeof d.listWorkspaceWorkers === 'function' ? d.listWorkspaceWorkers : () => []
  /** live 会话快照（`[{sessionId,status,worker:boolean,ticketId}]`；agents.list() 交叉核对/存活探测）。 */
  const listLiveSessions = typeof d.listLiveSessions === 'function' ? d.listLiveSessions : () => []
  const cancelWorkerTurn = typeof d.cancelWorkerTurn === 'function'
    ? d.cancelWorkerTurn
    : async () => ({ ok: false, code: 'cancel-unavailable', message: 'cancelWorkerTurn 未注入' })
  const cancelManagerTurn = typeof d.cancelManagerTurn === 'function'
    ? d.cancelManagerTurn
    : async () => ({ ok: false, code: 'cancel-unavailable', message: 'cancelManagerTurn 未注入' })
  const resumeWorkerTurn = typeof d.resumeWorkerTurn === 'function'
    ? d.resumeWorkerTurn
    : async () => ({ ok: false, code: 'resume-unavailable', message: 'resumeWorkerTurn 未注入' })
  // 早期环1 G1：wake 成功后的账本一致性回写（apply 注入真 reconciler；
  // 未注入 ⇒ no-op，旧行为/既有单测不受影响）。⛔ 不是新出口：只做账本回写 + 复用既有审计事件。
  const reconcileWorkerWake = typeof d.reconcileWorkerWake === 'function'
    ? d.reconcileWorkerWake
    : async () => ({ ok: false, action: 'none', code: 'reconcile-unavailable' })
  const wakeManager = typeof d.wakeManager === 'function'
    ? d.wakeManager
    : async () => ({ ok: false, code: 'wake-unavailable', message: 'wakeManager 未注入' })
  // 早期版本 B2：cold 总管**先尝试冷唤醒（同会话续）**，
  // 失败才 respawn-manager。归档集合由装配注入（`() => archivedSessionIdsOf()`；缺省 undefined=不可得 ⇒ 允许尝试）。
  // ⛔ 不唤醒已归档会话；归档判断在 plan 阶段完成（⛔ 不「等 wake 失败再冒充归档」）。
  const archivedManagerIdsFn = typeof d.archivedSessionIds === 'function' ? d.archivedSessionIds : undefined
  /** 只读归档总管 seeds（命名 helper 占用检测用；缺省 ⇒ 不传=helper degraded 保守）。 */
  const archiveManagerSeedsFn = typeof d.readArchiveManagerSeeds === 'function' ? d.readArchiveManagerSeeds : undefined
  const textOf = (value) => statusNorm.textOf(value)

  /** R4：worker 原会话续跑指令（暂停取消 turn 后从断点继续；不改变任务内容/验收）。 */
  function workerResumeText(ticketId) {
    const id = textOf(ticketId) === '' ? '（本工单）' : ` ${textOf(ticketId)} `
    // 早期版本 D2-R1：续跑（含冷唤醒同会话续跑）必须先核对已落盘文件/进度，
    // 防重复劳动/覆盖已写文件；冷唤醒路径复用本函数 ⇒ 该要求随消息一起送达（测试断言逐字存在）。
    return `【暂停恢复】上一轮 turn 因暂停被取消（不是你的错误），现在已恢复运行（同一会话续跑，此前上下文与已写文件都在）。请从断点继续工单${id}的任务：先核对工作目录里已有改动/进度，不要重复已完成的工作；完成后按原交付要求汇报。`
  }

  /** R4：总管唤回指令（链/工作区恢复后让它继续职责）。 */
  function managerResumeText(chainId) {
    const target = textOf(chainId) === '' ? '当前任务链' : `任务链 ${textOf(chainId)}`
    return `【暂停恢复】${target} 已恢复运行（此前按用户暂停要求中断了在飞子代理）。请按当前链状态继续你的职责：若有待审阅/待推进项按插件注入口径处理。`
  }

  /** live 会话事实表（sessionId → {status, worker, ticketId}）；永不抛。 */
  function liveSessionFactsOf(workspace) {
    const facts = new Map()
    try {
      const rows = Array.isArray(listLiveSessions(workspace)) ? listLiveSessions(workspace) : []
      for (const row of rows) {
        if (!isObject(row)) continue
        const sessionId = textOf(row.sessionId)
        if (sessionId === '' || facts.has(sessionId)) continue
        facts.set(sessionId, row)
      }
    } catch {
      /* fail-soft：探测失败按无 live 处理（cold） */
    }
    return facts
  }

  /** 该目标所属账本对象当前是否仍处于 paused（判断"同一轮暂停"，防止 resume 后重新 pause 沿用旧登记）。 */
  function pauseEntrySameEpisode(state, target, prior) {
    if (prior === undefined) return false
    if (typeof pauseCoreNs.isSubagentEntryPending !== 'function') return false
    if (pauseCoreNs.isSubagentEntryPending(prior) !== true) return false
    if (textOf(target.kind) === 'manager') {
      const chainId = textOf(target.chainId)
      if (chainId === '') return true // 工作区级注册行：无链可判，沿用登记（resume 时仍按 lost/唤醒处理）
      const chain = isObject(state.chains) ? state.chains[chainId] : undefined
      return isObject(chain) && statusNorm.fromChainStatus(chain) === 'paused'
    }
    const ticketId = textOf(target.ticketId)
    const ticket = ticketId === '' ? undefined : (isObject(state.tickets) ? state.tickets[ticketId] : undefined)
    return isObject(ticket) && statusNorm.fromTicketStatus(ticket.status) === 'paused'
  }

  /**
   * R4 第一阶段：枚举范围内会话 + 取消在飞 turn（保留会话身份）。纯读 + 取消（不写 state）。
   * @returns {{ok:true, entries:object[], results:object[], carried:object[]}
   *   | {ok:false, code:string, message:string}}
   *   `entries`=stage1 待登记（status=pending，仅本轮新枚举到的）+ carried（上一轮已处理、本轮沿用）。
   */
  async function planInterruptSessions(workspace, { scope, id, at }) {
    if (readStateFn === undefined) return { ok: false, code: 'read-unavailable', message: 'readState 未注入（无法枚举在飞子代理）' }
    if (typeof pauseCoreNs.collectInterruptTargets !== 'function') {
      return { ok: false, code: 'collect-unavailable', message: 'pause-core.collectInterruptTargets 不可用' }
    }
    let state
    try {
      state = await readStateFn(workspace)
    } catch (error) {
      return { ok: false, code: 'read-failed', message: String(error) }
    }
    const collected = pauseCoreNs.collectInterruptTargets(state, { scope, id, at })
    if (collected === undefined || collected.ok !== true) {
      return collected ?? { ok: false, code: 'collect-failed', message: '枚举待暂停会话失败' }
    }
    const facts = liveSessionFactsOf(workspace)
    const targets = new Map()
    for (const row of Array.isArray(collected.targets) ? collected.targets : []) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '' || targets.has(sessionId)) continue
      targets.set(sessionId, { ...row, via: textOf(row.via) || 'ledger' })
    }
    const scopeTicketIds = new Set((Array.isArray(collected.tickets) ? collected.tickets : []).map((row) => textOf(row.id)))
    // ① 注册表补充：本工作区 worker 记录（补派生会话；票号不在账本也按范围收/workspace 全收）。
    try {
      const records = Array.isArray(listWorkspaceWorkers(workspace)) ? listWorkspaceWorkers(workspace) : []
      for (const record of records) {
        if (!isObject(record)) continue
        const sessionId = textOf(record.sessionId)
        if (sessionId === '') continue
        const ticketId = textOf(record.ticketId)
        if (scope !== 'workspace' && (ticketId === '' || !scopeTicketIds.has(ticketId))) continue
        if (targets.has(sessionId)) continue
        targets.set(sessionId, { sessionId, kind: 'worker', ticketId: ticketId || null, chainId: null, via: 'registry' })
      }
    } catch {
      /* fail-soft */
    }
    // ② agents.list() 交叉核对：live worker-* 且属本区的会话（重启后注册表丢失/派生 id）补入。
    try {
      for (const fact of facts.values()) {
        if (fact.worker !== true) continue
        const sessionId = textOf(fact.sessionId)
        if (sessionId === '' || targets.has(sessionId)) continue
        const ticketId = textOf(fact.ticketId)
        if (scope !== 'workspace' && (ticketId === '' || !scopeTicketIds.has(ticketId))) continue
        targets.set(sessionId, { sessionId, kind: 'worker', ticketId: ticketId || null, chainId: null, via: 'live' })
      }
    } catch {
      /* fail-soft */
    }
    const previous = new Map()
    try {
      const rows = typeof pauseCoreNs.listPauseSubagents === 'function' ? pauseCoreNs.listPauseSubagents(state) : []
      for (const row of rows) if (isObject(row) && textOf(row.sessionId) !== '') previous.set(textOf(row.sessionId), row)
    } catch {
      /* fail-soft */
    }
    const entries = []
    const results = []
    const carried = []
    const cancelTargets = []
    for (const target of targets.values()) {
      const sessionId = textOf(target.sessionId)
      const prior = previous.get(sessionId)
      const base = {
        sessionId,
        kind: target.kind === 'manager' ? 'manager' : 'worker',
        ticketId: textOf(target.ticketId) || null,
        chainId: textOf(target.chainId) || null,
        at,
      }
      if (prior !== undefined && pauseEntrySameEpisode(state, target, prior)) {
        // 幂等：上一轮已处理（对象仍 paused）⇒ 不重复取消，沿用原登记/状态。
        entries.push({ ...prior, via: target.via ?? prior.via ?? 'carry' })
        carried.push({ sessionId, status: textOf(prior.status) })
        continue
      }
      const fact = facts.get(sessionId)
      // 工作区级 state.managers 冷行（无链归属、已不耗 token）：不登记（避免 71 行历史总管撑大
      // pauseState，resume 也唤不回）；live 行照常取消/登记。链/票范围内的冷会话仍如实记 cold。
      if (fact === undefined && textOf(target.via) === 'managers') continue
      entries.push({ ...base, status: 'pending' })
      if (fact === undefined) {
        results.push({ sessionId, status: 'cold', canResume: false, cancelMode: 'none', at })
        continue
      }
      if (textOf(fact.status) !== 'running') {
        results.push({ sessionId, status: 'idle', canResume: true, cancelMode: 'none', at })
        continue
      }
      cancelTargets.push(base)
    }
    return { ok: true, entries, results, carried, cancelTargets }
  }

  /**
   * R4 第一阶段（续）：取消在飞 turn（每个目标一次；结果回填到 results）。
   * 幂等：调用方只对「本轮新枚举、live 且 running」的目标调用一次（重复 pause 走 carried 不重取消）。
   */
  async function cancelInterruptTargets(workspace, plan, at) {
    const results = Array.isArray(plan?.results) ? [...plan.results] : []
    for (const target of Array.isArray(plan?.cancelTargets) ? plan.cancelTargets : []) {
      const sessionId = textOf(target.sessionId)
      if (sessionId === '') continue
      let cancelled
      try {
        cancelled = textOf(target.kind) === 'manager'
          ? await cancelManagerTurn({ workspace, sessionId, chainId: target.chainId })
          : await cancelWorkerTurn({ workspace, sessionId, ticketId: target.ticketId })
      } catch (error) {
        cancelled = { ok: false, code: 'cancel-threw', message: error instanceof Error ? error.message : String(error) }
      }
      if (cancelled !== undefined && cancelled.ok === true) {
        results.push({ sessionId, status: 'interrupted', canResume: true, cancelMode: textOf(cancelled.mode) || 'agent-cancel', at })
      } else {
        const code = textOf(cancelled?.code) || 'cancel-failed'
        const message = typeof cancelled?.message === 'string' && cancelled.message !== '' ? cancelled.message : ''
        results.push({ sessionId, status: 'degraded', canResume: false, cancelMode: 'none', at, reason: message === '' ? code : `${code}: ${message}` })
      }
    }
    return results
  }

  /**
   * R4 resume 第一阶段：读 `pauseState.subagents[]` + 探测会话存活 ⇒ 反向恢复计划。
   * 计划只覆盖 resume 范围（workspace/chain/ticket）内的待恢复登记。
   */
  async function planSubagentResume(workspace, { scope, id, at }) {
    if (readStateFn === undefined) return { ok: false, code: 'read-unavailable' }
    if (typeof pauseCoreNs.listPauseSubagents !== 'function' || typeof pauseCoreNs.isSubagentEntryPending !== 'function') {
      return { ok: false, code: 'pause-core-unavailable' }
    }
    let state
    try {
      state = await readStateFn(workspace)
    } catch (error) {
      return { ok: false, code: 'read-failed', message: String(error) }
    }
    const facts = liveSessionFactsOf(workspace)
    // 范围过滤上移 `pause-core.filterSubagentResumeEntries`
    // （可单测、单点维护）。原内联 ticket 过滤只按 `entry.ticketId===id`，会漏掉「随票暂停被取消的链级
    // 总管」（ticketId=null、chainId=票所属链）⇒ 单票恢复时该总管不被唤回。链/workspace 口径不变。
    const scoped = typeof pauseCoreNs.filterSubagentResumeEntries === 'function'
      ? pauseCoreNs.filterSubagentResumeEntries(state, { scope, id })
      : pauseCoreNs.listPauseSubagents(state).filter((entry) => pauseCoreNs.isSubagentEntryPending(entry) === true)
    if (scoped.length === 0) return { ok: true, empty: true, wake: [], redispatched: [], lost: [], closed: [] }
    const coreEntries = []
    const redispatchTicketIds = []
    const coldWakeTicketIds = []
    const wake = []
    const redispatched = []
    const lost = []
    const closed = []
    // 早期版本 B2 [D7-3｜补差单 §1.5]：归档会话集合（provider 注入；不可得 ⇒ 空集=允许尝试冷唤醒，失败如实）。
    const archivedManagerIdsOfPlan = (() => {
      try {
        const value = typeof archivedManagerIdsFn === 'function' ? archivedManagerIdsFn() : undefined
        if (value === null || value === undefined) return new Set()
        if (typeof value === 'string') return new Set([value])
        if (typeof value[Symbol.iterator] === 'function') return new Set([...value])
        return new Set()
      } catch {
        return new Set()
      }
    })()
    /**
     * 早期版本 B2 [D7-2｜补差单 §1.5]：respawn-manager 的建议名 + nextActions —— 复用 A3 命名 helper 单一来源
     * （`buildManagerMissingActions`；⛔ 不重复实现建议名/占用检测/状态分流）。
     * 票从**已读到的 state** 取：登记带 ticketId ⇒ `state.tickets[ticketId]`；链级 manager（无 ticketId）⇒
     * 回退 `state.chains[chainId].ticketIds[cursor]`（当前环票）。无票 ⇒ 不传=helper 中立两步（保守）。
     * 票为 queued/running/paused ⇒ helper `retryable=false`、nextActions 无换名 retry（lead E1-4 裁决）。
     */
    const managerRespawnNamingOf = (ticketIdOfEntry, chainIdOfEntry) => {
      try {
        const ticketIdOfNaming = ticketIdOfEntry !== ''
          ? ticketIdOfEntry
          : (() => {
            if (chainIdOfEntry === '') return ''
            const chainRow = isObject(state?.chains) ? state.chains[chainIdOfEntry] : undefined
            const ids = Array.isArray(chainRow?.ticketIds) ? chainRow.ticketIds : []
            const cursorIndex = Number.isInteger(chainRow?.cursor) && chainRow.cursor >= 0 ? chainRow.cursor : 0
            return typeof ids[cursorIndex] === 'string' ? ids[cursorIndex] : ''
          })()
        const ticketRow = ticketIdOfNaming === '' || !isObject(state?.tickets) ? undefined : state.tickets[ticketIdOfNaming]
        let archiveSeeds
        try { archiveSeeds = typeof archiveManagerSeedsFn === 'function' ? archiveManagerSeedsFn(workspace) : undefined } catch { archiveSeeds = undefined }
        let archivedIds
        try { archivedIds = typeof archivedManagerIdsFn === 'function' ? archivedManagerIdsFn() : undefined } catch { archivedIds = undefined }
        const naming = buildManagerMissingActions({
          ...(ticketIdOfNaming === '' ? {} : { ticketId: ticketIdOfNaming }),
          ...(isObject(ticketRow) ? { ticket: ticketRow } : {}),
          ...(isObject(state) ? { state } : {}),
          ...(archiveSeeds === undefined ? {} : { archiveSeeds }),
          ...(archivedIds === undefined || archivedIds === null ? {} : { archivedSessionIds: archivedIds }),
        })
        return { suggestedManagerName: naming.suggestedName, nextActions: naming.nextActions }
      } catch {
        return { suggestedManagerName: '', nextActions: [] }
      }
    }
    /**
     * 冷总管登记对应的**总管名**（按名解析输入）：票面 → 链面 → 链 managers 行 → 工作区注册表。
     * 只读、缺字段返回 ''（永不抛）；名称是宿主内唯一标识，用于重启后按名找回真实会话 id。
     */
    const managerNameOfSubagentEntry = (entry) => {
      try {
        const managerId = textOf(entry?.sessionId)
        const ticketIdOfEntry = textOf(entry?.ticketId)
        const chainIdOfEntry = textOf(entry?.chainId)
        const ticketRow = ticketIdOfEntry === '' || !isObject(state?.tickets) ? undefined : state.tickets[ticketIdOfEntry]
        const chainRow = chainIdOfEntry === '' || !isObject(state?.chains) ? undefined : state.chains[chainIdOfEntry]
        const names = [
          isObject(ticketRow) ? textOf(ticketRow.managerName) : '',
          isObject(chainRow) ? textOf(chainRow.managerName) : '',
          isObject(chainRow) && Array.isArray(chainRow.managers)
            ? textOf(chainRow.managers.find((row) => isObject(row) && textOf(row.sessionId) === managerId)?.name)
            : '',
          Array.isArray(state?.managers)
            ? textOf(state.managers.find((row) => isObject(row) && textOf(row.sessionId) === managerId)?.name)
            : '',
        ]
        return names.find((name) => name !== '') ?? ''
      } catch {
        return ''
      }
    }
    // 早期版本 D2-R1：方案 A 冷唤醒候选预判 —— 同一票只要还存在**live** worker
    // 登记（早期版本真机事故形态：陈旧非 live 登记 + 当前 live 会话并存），就沿用既有 live 续跑口径，
    // ⛔ 不再对同票另一条非 live 会话做冷唤醒（防双投递 / 防复活陈旧 attempt）。
    const liveWorkerTicketIds = new Set()
    for (const entry of scoped) {
      if (textOf(entry.kind) === 'manager') continue
      const ticketIdOfEntry = textOf(entry.ticketId)
      if (ticketIdOfEntry === '') continue
      if (facts.has(textOf(entry.sessionId))) liveWorkerTicketIds.add(ticketIdOfEntry)
    }
    for (const entry of scoped) {
      const sessionId = textOf(entry.sessionId)
      const kind = textOf(entry.kind) === 'manager' ? 'manager' : 'worker'
      const ticketId = textOf(entry.ticketId)
      const chainId = textOf(entry.chainId)
      const live = facts.has(sessionId)
      if (kind === 'manager') {
        if (live) {
          // 早期环1 G1：wake 行带暂停登记时刻（entryAt）——wake 回写的真启动校验以「暂停后活动时间前进」为判据。
          wake.push({ sessionId, kind, ticketId: ticketId || null, chainId: chainId || null, entryAt: textOf(entry.at) })
          coreEntries.push({ sessionId, outcome: 'resume-session', action: 'manager-wake' })
          continue
        }
        // 早期版本 B2：cold 总管**先尝试冷唤醒（同会话续）**——
        // 走既有 wakeManager 通道（生产装配含冷通道 sendToColdMember；⛔ 不新增通道）；成功 ⇒ 原会话续跑，
        // 失败 ⇒ lost 行 `reason:'cold-manager'`（兼容旧断言）+ `action:'respawn-manager'` + 建议名 + nextActions。
        // 归档会话**不唤醒**（命中 archivedSessionIds ⇒ 直接 respawn-manager）。
        const respawnNaming = managerRespawnNamingOf(ticketId, chainId)
        if (archivedManagerIdsOfPlan.has(sessionId)) {
          traceFn(`resume: cold manager ${sessionId} archived ⇒ 不唤醒，respawn-manager（ticket=${ticketId || '-'} chain=${chainId || '-'}）`)
          lost.push({
            sessionId,
            kind,
            ...(ticketId === '' ? {} : { ticketId }),
            ...(chainId === '' ? {} : { chainId }),
            reason: 'cold-manager',
            action: 'respawn-manager',
            suggestedManagerName: respawnNaming.suggestedManagerName,
            nextActions: respawnNaming.nextActions,
          })
          coreEntries.push({ sessionId, outcome: 'lost', reason: 'cold-manager-respawn-manager' })
          continue
        }
        const managerName = managerNameOfSubagentEntry(entry)
        wake.push({
          sessionId,
          kind,
          ticketId: ticketId || null,
          chainId: chainId || null,
          entryAt: textOf(entry.at),
          cold: true,
          respawn: respawnNaming,
          ...(managerName === '' ? {} : { managerName }),
        })
        coreEntries.push({ sessionId, outcome: 'resume-session', action: 'manager-wake' })
        continue
      }
      const ticket = ticketId === '' ? undefined : (isObject(state.tickets) ? state.tickets[ticketId] : undefined)
      const ticketStatus = isObject(ticket) ? statusNorm.fromTicketStatus(ticket.status) : ''
      if (isObject(ticket) === false || statusNorm.isTerminalStatus(ticketStatus)) {
        const reason = 'ticket-terminal-or-missing'
        closed.push({ sessionId, kind, ...(ticketId === '' ? {} : { ticketId }), status: 'closed', reason })
        coreEntries.push({ sessionId, outcome: 'closed', reason })
        continue
      }
      if (textOf(entry.status) === 'degraded') {
        // 暂停时就没取消成功 ⇒ 从未中断：只关闭登记（票由既有 resume 语义恢复，不重复唤醒）。
        const reason = 'cancel-degraded'
        closed.push({ sessionId, kind, ...(ticketId === '' ? {} : { ticketId }), status: 'closed', reason })
        coreEntries.push({ sessionId, outcome: 'closed', reason })
        continue
      }
      if (textOf(entry.status) === 'pending' && ticketStatus === 'running') {
        // 两阶段暂停中途重启等中间态：不动运行中的票（避免重复注入/重复派单），如实列 lost。
        const reason = 'pending-from-unfinished-pause'
        lost.push({ sessionId, kind, ...(ticketId === '' ? {} : { ticketId }), reason })
        coreEntries.push({ sessionId, outcome: 'lost', reason })
        continue
      }
      const pausedFrom = textOf(ticket.pausedFrom)
      const pausedFreeze = isObject(ticket.flow) ? ticket.flow.pausedFreeze : undefined
      // 只有「真报告」冻结（reportedTo=done/needs_you）才走 replay-report；interrupt 冻结的
      // 占位标记 reportedTo='progress' 不算报告（与 pause-core resumeOneTicket 同判据）。
      const frozen = isObject(pausedFreeze)
        && textOf(pausedFreeze.reportedTo) !== ''
        && textOf(pausedFreeze.reportedTo) !== 'progress'
      const reviewPending = statusNorm.isReviewPending(ticket)
      if (frozen || reviewPending) {
        // 报告回放/审阅补投由既有 resume 语义继续；原会话不需要唤醒（避免双重推进）。
        const reason = frozen ? 'report-replay' : 'review-handoff'
        closed.push({ sessionId, kind, ...(ticketId === '' ? {} : { ticketId }), status: 'closed', reason })
        coreEntries.push({ sessionId, outcome: 'closed', reason })
        continue
      }
      if (pausedFrom === 'needs_you') {
        const reason = 'paused-from-needs-you'
        closed.push({ sessionId, kind, ...(ticketId === '' ? {} : { ticketId }), status: 'closed', reason })
        coreEntries.push({ sessionId, outcome: 'closed', reason })
        continue
      }
      if (pausedFrom === 'queued') {
        // 票恢复为 queued 后走既有 start-worker（drain）；登记记 redispatched（会话若仍 live 由 start 复用）。
        redispatched.push({ sessionId, kind, ticketId, ...(chainId === '' ? {} : { chainId }), action: 'redispatch' })
        coreEntries.push({ sessionId, outcome: 'redispatch' })
        continue
      }
      if (live) {
        wake.push({ sessionId, kind, ticketId, ...(chainId === '' ? {} : { chainId }), entryAt: textOf(entry.at) })
        coreEntries.push({ sessionId, outcome: 'resume-session', action: 'worker-resume' })
      } else if (entry.canResume === true
        && ticketId !== ''
        && textOf(ticket.workerSessionId) === sessionId
        && liveWorkerTicketIds.has(ticketId) !== true) {
        // 早期版本 D2-R1：**方案 A——worker 非 live（interrupt dispose / DSH 重启后
        // 冷会话）但登记可续 ⇒ 先补冷唤醒（`teams.sendToColdMember`，同会话续跑：上下文/已写文件/工具面都在）；
        // 失败才回退按票重派**（wake 循环失败后 drain 恰好一次）。
        // 票先按既有 redispatch 口径置 queued（进 redispatchTicketIds），但 drain 由 resumeScope 延后到唤醒结果之后
        // ⇒ 冷唤醒成功不新增 attempt（reconcile adopt-running 回写 running），失败回退才 drain 派新 attempt。
        // 安全边界：仅「非 live 且可续」+ 登记会话==票当前 workerSessionId + 同票无 live 登记；
        // 其它（canResume=false / 陈旧会话 / 同票已 live）一律回落到既有按票重派口径（⛔ 复活死会话）。
        redispatchTicketIds.push(ticketId)
        coldWakeTicketIds.push(ticketId)
        wake.push({ sessionId, kind, ticketId, ...(chainId === '' ? {} : { chainId }), entryAt: textOf(entry.at), cold: true })
        coreEntries.push({ sessionId, outcome: 'resume-session', action: 'worker-resume' })
        traceFn(`resume: worker ${sessionId} 非 live 但可续 ⇒ 先冷唤醒（失败回退重派）ticket=${ticketId}`)
      } else {
        redispatchTicketIds.push(ticketId)
        redispatched.push({ sessionId, kind, ticketId, ...(chainId === '' ? {} : { chainId }), action: 'redispatch' })
        coreEntries.push({ sessionId, outcome: 'redispatch' })
      }
    }
    return { ok: true, empty: false, forCore: { redispatchTicketIds, entries: coreEntries }, coldWakeTicketIds, wake, redispatched, lost, closed }
  }

  /** 审计事件 best-effort（永不阻断工具结果）。 */
  async function emit(workspace, event) {
    if (typeof appendEventFn !== 'function' || typeof workspace !== 'string' || workspace === '') return
    try { await appendEventFn(workspace, event) } catch { /* 审计 best-effort */ }
  }

  // -------------------------------------------------------------------------
  // 早期环4：**暂停审核 AI 门** host 依赖。
  //  - runPauseAudit({workspace, audit, snapshot, requester, parentAgent, timeoutMs})：创建/复用**独立审核会话**并返回
  // 结构化裁决 `{ok, decision:'approve'|'reject', reason, evidence[], sessionId, raw}`（由 index.js 装配期注入；
  // 单测可 fake）。缺省/缺失 ⇒ 按「审核 AI 不可用」默认口径（不暂停+告警，⛔ 绝不静默 applied）。
  //  - pushPauseAuditAlert(workspace, alert)：超时/不可用告警落既有 watchdog 账本（index.js 注入
  //    `watchdogRunner.pushAlert`；缺失 ⇒ 仅事件+看板，不伪造成功）。
  //  - pauseAuditTimeoutMs：超时阈值（早期版本 R4 E4A-3：默认 pause-audit.PAUSE_AUDIT_TIMEOUT_MS=**180s**，
  // 旧 90s 对真机 15 步审核会话必然超时；「可配」= 本依赖注入 + runner 入参 timeoutMs，⛔ 不新增 settings 键）。
  // 超时=不暂停+告警（⛔ 绝不静默 applied）。
  // -------------------------------------------------------------------------
  const runPauseAudit = typeof d.runPauseAudit === 'function' ? d.runPauseAudit : undefined
  const pushPauseAuditAlert = typeof d.pushPauseAuditAlert === 'function' ? d.pushPauseAuditAlert : undefined
  // 早期环 T attempt3 [N6-a 修复｜审阅 r16-T-review.md §A3-N6-a]：暂停审核 **reject** 的 lead 主动通知
  // 复用**既有单一通知漏斗**（生产=`index.js apply` 的 `leadNotificationFunnel.notifyLead`：因果目标解析 →
  // 注入 → 审计留痕；⛔ 不新造第二套通道/事件 kind）。缺省 undefined ⇒ 旧环境零行为变化（单测可 mock）。
  const notifyLeadFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
  const pauseAuditTimeoutMs = Number.isFinite(d.pauseAuditTimeoutMs) && d.pauseAuditTimeoutMs > 0
    ? d.pauseAuditTimeoutMs
    : pauseAudit.PAUSE_AUDIT_TIMEOUT_MS
  /** 在飞审核任务（drainPauseAudits 测试/关闭时等待；任务自身永不 reject）。 */
  const inflightPauseAudits = new Set()
  let pauseAuditSeq = 0

  /** 生成审核 id（可读+时间序；同毫秒内用序号防撞）。 */
  function nextPauseAuditId(at) {
    pauseAuditSeq += 1
    const stamp = textOf(at).replace(/[^0-9]/g, '').slice(0, 14)
    return `PA-${stamp || 'now'}-${String(pauseAuditSeq).padStart(2, '0')}`
  }

  /** 审核记录/裁决里写审核会话 id（仅当仍 pending 同 auditId）。 */
  async function attachAuditSession(workspace, auditId, sessionId, error) {
    try {
      await withStateFn(workspace, (state) => pauseAudit.attachPauseAuditSession(state, {
        auditId,
        sessionId,
        at: nowFn(),
        ...(typeof error === 'string' && error !== '' ? { error } : {}),
      }))
    } catch (error) {
      traceFn(`pause audit attach session failed: ${String(error)}`)
    }
  }

  /** 超时/不可用告警：落既有 watchdog 账本（看板 attention 可读）+ 事件由调用方补。 */
  async function auditAlert(workspace, { kind, title, message, audit, suggestAction }) {
    if (typeof pushPauseAuditAlert !== 'function') return { ok: false, code: 'alert-unavailable' }
    try {
      return await pushPauseAuditAlert(workspace, {
        key: `pause-audit:${textOf(audit?.auditId) || 'unknown'}:${kind}`,
        kind,
        severity: 'critical',
        title,
        message,
        suggestAction: suggestAction ?? '重试 superagent_pause（重新走审核）；或由用户明话暂停（source:"user" 直通）；⛔ 审核超时不会自动暂停',
        chainId: textOf(audit?.scope) === 'chain' ? textOf(audit?.id) || null : null,
        ticketId: textOf(audit?.scope) === 'ticket' ? textOf(audit?.id) || null : null,
        ageMs: 0,
        at: nowFn(),
      })
    } catch (error) {
      traceFn(`pause audit alert failed: ${String(error)}`)
      return { ok: false, code: 'alert-failed' }
    }
  }

  function auditEventBase(audit, extra = {}) {
    return {
      auditId: textOf(audit?.auditId) || null,
      source: textOf(audit?.source) || 'secretary',
      scope: textOf(audit?.scope) || null,
      targetId: textOf(audit?.id) || null,
      reason: textOf(audit?.reason) || null,
      by: textOf(audit?.by) || null,
      ...extra,
    }
  }

  /**
   * 结算审核结果（后台任务/超时扫描共用）：
   *  - approve ⇒ 先**结算 pending**（清冻结标记）再走既定 applied 路径（applyPauseNow，含 interrupt 语义）；
   *    ⛔ 迟到的 approve 遇到已超时/已取消（resolve 返回 already）⇒ 不再 applied（超时=不暂停的口径不可被迟到结果翻案）；
   *  - reject/timeout/unavailable ⇒ 清 pending/标记 + 事件 + 理由留痕（timeout/unavailable 另告警）。
   */
  async function settlePauseAudit(workspace, auditId, outcome, originalInput) {
    const o = isObject(outcome) ? outcome : {}
    const kind = textOf(o.decision) || 'unavailable'
    // 早期版本 R4 E4A-4：审核会话统计落 `pause/audit-*` 事件（插件自证；不可得 ⇒ null+原因）。
    // stats 由 runner 探测宿主只读服务（sessionQuery.observeSession）best-effort 得到；⛔ 不伪造/不读 projcache 回填。
    const statsFields = pauseAudit.pauseAuditStatsEventFields(isObject(o.stats)
      ? o.stats
      : pauseAudit.emptyPauseAuditSessionStats('no-runner-stats', 'runner 未回传统计（旧调用方/降级路径）'))
    const auditRef = { auditId, scope: textOf(originalInput?.scope), id: textOf(originalInput?.id), by: textOf(originalInput?.by), source: 'secretary' }
    if (kind === 'approve') {
      // 早期环 T attempt2：暂停 approve 与收口同口径——
      // **必须给逐条理由**（按用户要求；①b/①f 统一）。
      // 无 reasons（或仅有非结构化裁决文本）⇒ 按「审核不可用」结算：不暂停 + `pause/audit-unavailable`
      // 事件 + critical 告警（⛔ 不默认通过、⛔ 不静默 applied）。
      const approveReasons = pauseAudit.normalizePauseAuditReasons(o.reasons)
      if (approveReasons.length === 0) {
        const reasonText = textOf(o.reason)
        const fallback = {
          decision: 'unavailable',
          reason: `audit-reasons-missing：审核 AI 给出 approve 但未给逐条理由（reasons[] 为空）⇒ 按不可用处理（⛔ 不暂停、⛔ 不默认通过）${reasonText === '' ? '' : `；审核结论原文：${reasonText.slice(0, 300)}`}`,
          error: 'audit-reasons-missing',
          sessionId: textOf(o.sessionId),
          evidence: Array.isArray(o.evidence) ? o.evidence : [],
          ...(textOf(o.raw) === '' ? {} : { raw: textOf(o.raw) }),
          ...(textOf(o.contextInheritance) === '' ? {} : { contextInheritance: textOf(o.contextInheritance) }),
          ...(isObject(o.stats) ? { stats: o.stats } : {}),
        }
        traceFn(`pause audit ${auditId}: approve without reasons ⇒ fail-safe unavailable (not applied)`)
        return settlePauseAudit(workspace, auditId, fallback, originalInput)
      }
      let resolved
      try {
        resolved = await withStateFn(workspace, (state) => pauseAudit.resolvePauseAudit(state, {
          auditId,
          status: 'applied',
          decision: 'approve',
          decisionReason: textOf(o.reason),
          evidence: Array.isArray(o.evidence) ? o.evidence : [],
          sessionId: textOf(o.sessionId),
          raw: textOf(o.raw),
          at: nowFn(),
        }))
      } catch (error) {
        traceFn(`pause audit approve resolve failed: ${String(error)}`)
        return { ok: false, code: 'resolve-failed' }
      }
      if (!isObject(resolved) || resolved.already === true || resolved.audit === null) {
        // 已超时/取消：不 applied（默认口径不暂停优先）。
        await emit(workspace, { kind: pauseAudit.PAUSE_AUDIT_EVENTS.REJECTED, ...auditEventBase(auditRef), ...statsFields, late: true, reason: 'audit-settled-before-approve', at: nowFn() })
        return { ok: false, code: 'audit-already-settled', lateApproval: true }
      }
      await emit(workspace, {
        kind: pauseAudit.PAUSE_AUDIT_EVENTS.APPROVED,
        ...auditEventBase(auditRef),
        ...statsFields,
        decisionReason: textOf(o.reason),
        // 早期环 T [Q12]：逐条理由（为什么通过；带 pointer）+ 继承上下文模式（审计可核）。
        // attempt2 [B2]：approve 必须带逐条理由（无 reasons 已按不可用 fail-safe 处理，不会走到这里）。
        reasons: approveReasons,
        ...(statusNorm.textOf(o.contextInheritance) === '' ? {} : { contextInheritance: statusNorm.textOf(o.contextInheritance) }),
        evidence: (Array.isArray(o.evidence) ? o.evidence : []).slice(0, 20),
        auditSessionId: textOf(o.sessionId) || null,
        at: nowFn(),
      })
      // approve ⇒ 走既定 applied 路径（含 subagents=interrupt 两阶段；语义与无审核门时一致）。
      let applied
      try {
        applied = await applyPauseNow({ ...originalInput, source: 'audit-approved', by: `pause-audit:${auditId}` })
      } catch (error) {
        applied = { ok: false, code: 'internal', message: String(error) }
      }
      try {
        await withStateFn(workspace, (state) => pauseAudit.patchPauseAuditRecord(state, {
          auditId,
          patch: {
            status: applied?.ok === true ? 'applied' : 'apply-failed',
            appliedAt: nowFn(),
            applied: { ok: applied?.ok === true, changedItems: Array.isArray(applied?.changedItems) ? applied.changedItems.length : 0, code: textOf(applied?.code) || null },
            ...(applied?.ok === true ? {} : { error: textOf(applied?.message) || 'apply-failed' }),
          },
        }))
      } catch (error) {
        traceFn(`pause audit apply record failed: ${String(error)}`)
      }
      return { ok: true, applied, appliedOk: applied?.ok === true }
    }
    // reject / timeout / unavailable ⇒ 不暂停。
    const status = kind === 'reject' ? 'rejected' : (kind === 'timeout' ? 'timeout' : 'unavailable')
    let resolvedReject
    try {
      resolvedReject = await withStateFn(workspace, (state) => pauseAudit.resolvePauseAudit(state, {
        auditId,
        status,
        decision: status === 'rejected' ? 'reject' : status,
        decisionReason: textOf(o.reason),
        evidence: Array.isArray(o.evidence) ? o.evidence : [],
        sessionId: textOf(o.sessionId),
        raw: textOf(o.raw),
        error: textOf(o.error),
        at: nowFn(),
      }))
    } catch (error) {
      traceFn(`pause audit resolve failed: ${String(error)}`)
      return { ok: false, code: 'resolve-failed' }
    }
    // 早期环6：**timeout 双路结算去重** —— watchdog `sweepPauseAudits`
    // 已先结算（timeout）后，后台 runner 迟到的 settle 不得再发第二条 `pause/audit-timeout` 事件/告警。
    // 只认 `resolve.changed === true`（本次真的结算了 pending）；already/changed:false ⇒ 幂等 no-op。
    if (!isObject(resolvedReject) || resolvedReject.changed !== true) {
      traceFn(`pause audit settle ${auditId}: already settled (status=${status}) ⇒ skip duplicate event/alert`)
      return { ok: true, applied: false, status, already: true }
    }
    const eventKind = status === 'rejected'
      ? pauseAudit.PAUSE_AUDIT_EVENTS.REJECTED
      : (status === 'timeout' ? pauseAudit.PAUSE_AUDIT_EVENTS.TIMEOUT : pauseAudit.PAUSE_AUDIT_EVENTS.UNAVAILABLE)
    // 早期版本 B6/E4：失败分类可后验 —— 事件带机器码 + raw 摘要（不塞全文，防事件膨胀）；
    // 原文在 `state.pauseAudit.history[].raw`（既有字段，≤8000）可回捞。
    const rawText = textOf(o.raw)
    const failure = pauseAuditFailureOf(o.error)
    // 早期环 T attempt3 [N6-a 修复｜审阅 r16-T-review.md §A3-N6-a]：暂停审核 **reject** ⇒ 除既有
    // `pause/audit-rejected` 事件（保留）外，**复用既有单一通知漏斗**（deps.notifyLead → 生产 apply 的
    // `leadNotificationFunnel.notifyLead`：因果目标解析 → 注入 → 审计）向 lead 主动注入一行：
    //   「【暂停审核】未通过｜<原因/理由摘要>｜处置：未暂停，按审核意见继续」
    // ⛔ 不新造通知通道/事件 kind：注入结果并入本事件 `leadNotice` 字段（ok/targetSessionId/resolvedVia/code 可核），
    // 失败不静默（ok:false + code + trace）。
    let leadNotice = null
    if (status === 'rejected' && notifyLeadFn !== undefined) {
      const rejectReasons = pauseAudit.normalizePauseAuditReasons(o.reasons)
      const briefRows = rejectReasons.slice(0, 3).map((row) => {
        const why = textOf(row.why).slice(0, 120)
        const item = textOf(row.item)
        return why === '' ? item : (item === '' ? why : `${item}：${why}`)
      }).filter((row) => row !== '')
      const reasonFallback = textOf(o.reason).slice(0, 300)
      const reasonsBrief = briefRows.length > 0
        ? briefRows.join('；').slice(0, 300)
        : (reasonFallback === '' ? '审核未通过（未给理由摘要）' : reasonFallback)
      const noticeContext = {
        ...(textOf(originalInput?.scope) === 'chain' && textOf(originalInput?.id) !== '' ? { chainId: textOf(originalInput?.id) } : {}),
        ...(textOf(originalInput?.scope) === 'ticket' && textOf(originalInput?.id) !== '' ? { ticketId: textOf(originalInput?.id) } : {}),
        ...(textOf(originalInput?.originSessionId) === '' ? {} : { originSessionId: textOf(originalInput?.originSessionId) }),
      }
      try {
        leadNotice = await notifyLeadFn({
          workspace,
          point: 'PAUSE-AUDIT-REJECT',
          text: `【暂停审核】未通过｜${reasonsBrief}｜处置：未暂停，按审核意见继续`,
          context: noticeContext,
          emitEvent: false,
        })
      } catch (error) {
        leadNotice = { ok: false, code: 'notify-threw', message: String(error).slice(0, 200) }
        traceFn(`pause audit reject lead notice failed: ${String(error)}`)
      }
    }
    await emit(workspace, {
      kind: eventKind,
      ...auditEventBase(auditRef),
      ...statsFields,
      decision: status,
      decisionReason: textOf(o.reason),
      // 早期环 T [Q12]：逐条理由（为什么不行；带 pointer）+ 继承上下文模式。
      ...(Array.isArray(o.reasons) && o.reasons.length > 0 ? { reasons: o.reasons.slice(0, 40) } : {}),
      ...(statusNorm.textOf(o.contextInheritance) === '' ? {} : { contextInheritance: statusNorm.textOf(o.contextInheritance) }),
      evidence: (Array.isArray(o.evidence) ? o.evidence : []).slice(0, 20),
      auditSessionId: textOf(o.sessionId) || null,
      error: textOf(o.error) || null,
      ...(rawText === '' ? {} : { rawChars: rawText.length, rawSha16: layerBlockHash(rawText).slice(0, 16) }),
      // 早期环 T attempt3 [N6-a]：reject 的 lead 主动注入结果（走单一通知漏斗；⛔ 不新造通道）。
      ...(isObject(leadNotice)
        ? {
          leadNotice: {
            ok: leadNotice.ok === true,
            targetSessionId: isNonEmptyString(leadNotice.targetSessionId) ? leadNotice.targetSessionId : null,
            resolvedVia: isNonEmptyString(leadNotice.resolvedVia) ? leadNotice.resolvedVia : null,
            code: isNonEmptyString(leadNotice.code) ? leadNotice.code : null,
          },
        }
        : {}),
      notPaused: true,
      at: nowFn(),
    })
    if (status !== 'rejected') {
      // 早期版本 B6/E4：timeout / verdict-unparsed /
      // collection-empty / 其它不可用 **分类告警不混报**（kind 仍沿用既有 pause-audit-timeout|unavailable，
      // 靠 title+message 区分；⛔ 不新增事件 kind/state 字段）。
      const scopeText = `scope=${textOf(originalInput?.scope)} ${textOf(originalInput?.id) || 'workspace'}，audit=${auditId}`
      const reasonText = textOf(o.reason)
      const rawDigest = rawText === '' ? '' : `；raw 已落账 ${rawText.length} 字（sha256:${layerBlockHash(rawText).slice(0, 16)}）`
      const appendRaw = rawDigest !== '' && !reasonText.includes('sha256:') ? rawDigest : ''
      const tail = reasonText === '' ? '' : `：${reasonText.slice(0, 300)}`
      let message
      if (failure.kind === 'timeout') {
        message = `审核 AI 超时未裁决（code=${failure.code}）；按默认口径**未暂停**（${scopeText}）${tail}`
      } else if (failure.kind === 'verdict-unparsed') {
        message = `审核 AI 已回执但无法解析为结构化 approve/reject（code=${failure.code}）${appendRaw}；按默认口径**未暂停**（${scopeText}）${tail}`
      } else if (failure.kind === 'collection-empty') {
        message = `审核 AI 回执为空/无最终文本（code=${failure.code}）${appendRaw}；按默认口径**未暂停**（${scopeText}）${tail}`
      } else {
        message = `审核 AI 不可用（code=${failure.code}）${appendRaw}；按默认口径**未暂停**（${scopeText}）${tail}`
      }
      await auditAlert(workspace, {
        kind: `pause-audit-${status}`,
        title: failure.title,
        message,
        audit: auditRef,
      })
    }
    return { ok: true, applied: false, status }
  }

  /**
   * 启动一次后台审核（不阻塞工具调用）：创建/复用独立审核会话 → 等裁决 → 结算。
   * 任何异常 ⇒ 不可用（不暂停+告警）；任务永不 reject（结果全落账本/事件）。
   */
  function startPauseAudit(workspace, audit, snapshot, originalInput) {
    const task = (async () => {
      let outcome
      try {
        const result = await runPauseAudit({
          workspace,
          audit: { ...audit },
          snapshot,
          requester: textOf(originalInput?.by) || 'secretary',
          // 早期环4 attempt2：审核会话的 parent 必须透传
          // （工具面 tools-main.pauseUnified 已把 exec.agent 放进 hook payload；此前未继续下传 ⇒
          //  runPauseAuditSession 恒 parent-agent-missing ⇒ 生产 approve 不可达）。
          parentAgent: isObject(originalInput?.agent) ? originalInput.agent : undefined,
          timeoutMs: pauseAuditTimeoutMs,
        })
        const r = isObject(result) ? result : {}
        if (textOf(r.sessionId) !== '') await attachAuditSession(workspace, textOf(audit.auditId), textOf(r.sessionId))
        // 早期版本 R4 E4A-4：runner best-effort 探测的审核会话统计随结果回传
        // （不可得 ⇒ 5 字段 null + reason/note；⛔ 不伪造）。settlePauseAudit 落 pause/audit-* 事件。
        const statsField = isObject(r.stats)
          ? { stats: r.stats }
          : { stats: pauseAudit.emptyPauseAuditSessionStats('no-runner-stats', 'runner 回传无 stats 字段') }
        // 早期版本 B6/E4：三类结果都带 `raw`（approve/reject=裁决原文；
        // unparsed=runner 回传原文；timeout/其它失败无输出可不带）⇒ settlePauseAudit 透传
        // resolvePauseAudit 的既有 raw 字段（⛔ 不再出现 history.raw 恒 0 长、证据不可回捞）。
        const rawIn = textOf(r.raw)
        const rawField = rawIn === '' ? {} : { raw: rawIn.slice(0, PAUSE_AUDIT_RAW_LIMIT) }
        if (r.ok === true) {
          const verdict = isObject(r.verdict) ? r.verdict : undefined
          if (isObject(verdict) && (verdict.decision === 'approve' || verdict.decision === 'reject')) {
            outcome = {
              decision: verdict.decision,
              reason: textOf(verdict.reason),
              evidence: Array.isArray(verdict.evidence) ? verdict.evidence : [],
              sessionId: textOf(r.sessionId),
              ...(Array.isArray(verdict.reasons) && verdict.reasons.length > 0 ? { reasons: verdict.reasons } : {}),
              ...(statusNorm.textOf(r.contextInheritance) === '' ? {} : { contextInheritance: statusNorm.textOf(r.contextInheritance) }),
              ...(textOf(verdict.raw) === '' ? {} : { raw: textOf(verdict.raw).slice(0, PAUSE_AUDIT_RAW_LIMIT) }),
              ...statsField,
            }
          } else {
            outcome = {
              decision: 'unavailable',
              reason: textOf(r.reason) || '审核 AI 回执无法解析（无 approve/reject 结构化裁决）',
              error: textOf(r.code) || 'verdict-unparsed',
              sessionId: textOf(r.sessionId),
              ...(statusNorm.textOf(r.contextInheritance) === '' ? {} : { contextInheritance: statusNorm.textOf(r.contextInheritance) }),
              ...rawField,
              ...statsField,
            }
          }
        } else {
          outcome = {
            decision: textOf(r.code) === 'timeout' ? 'timeout' : 'unavailable',
            reason: textOf(r.reason) || textOf(r.message) || `审核 AI 不可用（${textOf(r.code) || 'unavailable'}）`,
            error: textOf(r.code) || 'unavailable',
            sessionId: textOf(r.sessionId),
            ...(statusNorm.textOf(r.contextInheritance) === '' ? {} : { contextInheritance: statusNorm.textOf(r.contextInheritance) }),
            ...rawField,
            ...statsField,
          }
        }
      } catch (error) {
        outcome = {
          decision: 'unavailable',
          reason: `审核 AI 调用失败：${error instanceof Error ? error.message : String(error)}`,
          error: 'audit-call-failed',
          stats: pauseAudit.emptyPauseAuditSessionStats('runner-threw', '审核 runner 抛错（统计不可得）'),
        }
      }
      try {
        await settlePauseAudit(workspace, textOf(audit.auditId), outcome, originalInput)
      } catch (error) {
        traceFn(`pause audit settle failed: ${String(error)}`)
      }
    })().catch((error) => { traceFn(`pause audit task failed: ${String(error)}`) })
    inflightPauseAudits.add(task)
    void task.finally(() => { inflightPauseAudits.delete(task) })
    return task
  }

  /**
   * 宿主服务只读取用（由装配注入；缺省 ⇒ `undefined`；⛔ 不让服务探测打断审核门）。
   * 单一实现=`adapter.serviceOf`（apply 注入本函数）；⛔ 本工厂不直接引用宿主 ctx。
   * @param {string} name 宿主服务名（如 `sessionQuery`）
   * @returns {object|undefined}
   */
  const hostServiceOf = typeof d.serviceOf === 'function' ? d.serviceOf : () => undefined

  /**
   * 早期环4：**审核门入口**（`superagent_pause` 工具默认 source=secretary 走这里）。
   *  - source=secretary（秘书自主）⇒ pending-audit（只冻结新派发，不打断在飞）→ 后台审核 → 两方一致才 applied；
   *  - source=user/rhythm/legacy（用户明话/作息/旧内部调用）⇒ 直通既定 applied 路径（不过审、不创建审核会话）；
   *  - 幂等：同目标已 pending ⇒ 复用（不重复创建审核会话）；目标已 paused / 重复 pause ⇒ 既有幂等语义。
   */
  async function pauseScope(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
    if (workspace === '') return { ok: false, code: 'no-workspace', message: 'pauseScope: 缺少工作区' }
    if (typeof withStateFn !== 'function') return { ok: false, code: 'no-state', message: 'pauseScope: withState 未注入' }
    const source = pauseAudit.normalizePauseAuditSource(i.source)
    const scope = textOf(i.scope)
    const id = textOf(i.id)
    const at = nowFn()
    const by = typeof i.originSessionId === 'string' && i.originSessionId.trim() !== '' ? i.originSessionId.trim() : 'secretary'
    // 参数/安全校验必须在**进审核门之前**（与 applyPauseNow 同口径；⛔ 不得靠审核 approve 绕过 confirm/id 校验）。
    if (!pauseCore.PAUSE_SCOPES.includes(scope)) {
      return { ok: false, code: 'invalid-scope', message: `pauseScope: scope must be one of ${pauseCore.PAUSE_SCOPES.join('|')}`, guidance: 'scope ∈ chain|ticket|workspace' }
    }
    if (scope === 'workspace' && textOf(i.confirm) !== 'workspace') {
      return { ok: false, code: 'confirm-required', message: "pauseScope: scope=workspace 需要显式 confirm:'workspace'（防误伤全部活跃任务）", guidance: "重试并传 confirm:'workspace'" }
    }
    if ((scope === 'chain' || scope === 'ticket') && id === '') {
      return { ok: false, code: 'id-required', message: `pauseScope: scope=${scope} 需要 id` }
    }
    if (scope === 'workspace' && id !== '') {
      return { ok: false, code: 'id-not-allowed', message: 'pauseScope: scope=workspace 不接受 id' }
    }
    if (textOf(i.subagents) !== '' && textOf(i.subagents) !== 'keep' && textOf(i.subagents) !== 'interrupt') {
      return { ok: false, code: 'invalid-subagents', message: 'pauseScope: subagents must be one of keep|interrupt' }
    }
    // 用户明话/作息/旧内部调用：直通 applied（约定=用户明话优先；若同目标有 pending 审核 ⇒ 取消审核再执行）。
    if (!pauseAudit.requiresPauseAudit(source)) {
      let cancelledAudit = null
      try {
        const cancelResult = await withStateFn(workspace, (state) => pauseAudit.cancelPauseAuditForTarget(state, {
          scope, id, at, by, reason: `direct-pause:${source}`,
        }))
        cancelledAudit = isObject(cancelResult?.cancelled) ? cancelResult.cancelled : null
      } catch (error) {
        traceFn(`pause audit cancel-on-direct failed: ${String(error)}`)
      }
      const result = await applyPauseNow(i)
      if (isObject(cancelledAudit)) {
        await emit(workspace, {
          kind: pauseAudit.PAUSE_AUDIT_EVENTS.CANCELLED,
          ...auditEventBase(cancelledAudit),
          // 早期版本 R4 E4A-4：直通暂停取消待审 ⇒ 审核会话未裁决，统计不可得（null+原因）。
          ...pauseAudit.pauseAuditStatsEventFields(pauseAudit.emptyPauseAuditSessionStats(
            'cancelled-before-settle',
            '审核被直通暂停取消（审核会话未裁决）',
          )),
          cancelReason: `direct-pause:${source}`,
          at,
        })
        if (isObject(result)) result.cancelledAudit = { auditId: cancelledAudit.auditId, cancelReason: `direct-pause:${source}` }
      }
      return result
    }
    // 已暂停/终态目标：不重复建审核（既有幂等语义；审核门不放大）。
    let preState
    try { preState = await readStateFn(workspace) } catch { preState = undefined }
    if (isObject(preState) && pauseAudit.isTargetPaused(preState, { scope, id })) {
      return {
        ok: true, workspace, scope, source, changed: false, changedItems: [], requested: [], skipped: [{ id: id || null, type: scope === 'chain' ? 'chain' : 'ticket', code: 'already-paused' }],
        pendingAudit: false, applied: false, note: '目标已处于用户暂停状态，无需再审（幂等）',
      }
    }
    const auditId = nextPauseAuditId(at)
    let begun
    try {
      begun = await withStateFn(workspace, (state) => pauseAudit.beginPauseAudit(state, {
        scope,
        id,
        reason: textOf(i.reason) || 'user',
        note: textOf(i.note),
        by,
        at,
        auditId,
        timeoutMs: pauseAuditTimeoutMs,
      }))
    } catch (error) {
      return { ok: false, code: 'internal', message: String(error) }
    }
    if (!isObject(begun) || begun.ok !== true) return begun ?? { ok: false, code: 'audit-begin-failed', message: 'begin pause audit failed' }
    if (begun.duplicate === true) {
      return {
        ok: true, workspace, scope, source, changed: false, pendingAudit: true, duplicate: true,
        audit: { auditId: textOf(begun.audit?.auditId), state: 'pending', scope, id: id || null, timeoutMs: pauseAuditTimeoutMs, requestedAt: textOf(begun.audit?.requestedAt) || at },
        note: '该目标已有待审暂停请求（幂等复用，不重复创建审核会话）',
      }
    }
    const audit = begun.audit
    // 早期环 T：审核输入显式附 lead 可见上下文摘录
    // （fork 成功时还会继承已完成轮次前缀；spawn 回退时本摘录即显式继承兜底；⛔ 不冒充继承）。
    // R2：同一摘录同批补「触发时刻最新真实用户原文」段（暂停审核与 scope 审核同一缺口）：
    // 传 `originSessionId`（发起方会话）+ 宿主只读 `sessionQuery` ⇒ 置摘要头部；不可得/抛错 ⇒ 段内注明（fail-soft）。
    try {
      audit.leadContext = await readAuditLeadContextDigest({
        workspace,
        originSessionId: textOf(i.originSessionId),
        sessionQuery: hostServiceOf('sessionQuery'),
      })
    } catch { audit.leadContext = '' }
    await emit(workspace, {
      kind: pauseAudit.PAUSE_AUDIT_EVENTS.REQUESTED,
      ...auditEventBase(audit),
      // 早期版本 R4 E4A-4：请求阶段审核会话未裁决 ⇒ 5 字段 null + 来源 pending（⛔ 不伪造 0）。
      ...pauseAudit.pauseAuditStatsEventFields(pauseAudit.emptyPauseAuditSessionStats(
        'pending',
        '审核请求已登记，审核会话尚未裁决（请求阶段无统计）',
        pauseAudit.PAUSE_AUDIT_STATS_SOURCES.PENDING,
      )),
      note: textOf(i.note) === '' ? null : textOf(i.note).slice(0, 2000),
      timeoutMs: pauseAuditTimeoutMs,
      dispatchFrozen: true,
      notPausedYet: true,
      at,
    })
    // 审核 AI 不可用（host seam 未注入）⇒ 默认口径：不暂停+告警（⛔ 绝不静默 applied）。
    if (runPauseAudit === undefined) {
      const settled = await settlePauseAudit(workspace, textOf(audit.auditId), {
        decision: 'unavailable',
        reason: '审核 AI 不可用（host runPauseAudit seam 未注入）',
        error: 'audit-runner-unavailable',
      }, { ...i, by, source })
      return {
        ok: true, workspace, scope, source, changed: false, pendingAudit: false, applied: false,
        auditState: 'unavailable',
        audit: { auditId: textOf(audit.auditId), state: 'unavailable', scope, id: id || null },
        note: '审核 AI 不可用 ⇒ 按默认口径未暂停（已告警）；如需暂停请用户明话（source:"user"）',
        ...(isObject(settled) ? { settled } : {}),
      }
    }
    const task = startPauseAudit(workspace, audit, isObject(audit.snapshot) ? audit.snapshot : undefined, { ...i, by, source })
    void task
    return {
      ok: true, workspace, scope, source, changed: false, pendingAudit: true,
      applied: false, notPausedYet: true, dispatchFrozen: true,
      audit: {
        auditId: textOf(audit.auditId),
        state: 'pending',
        scope,
        id: id || null,
        requestedAt: textOf(audit.requestedAt) || at,
        timeoutMs: pauseAuditTimeoutMs,
        snapshot: isObject(audit.snapshot) ? audit.snapshot : undefined,
      },
      note: '暂停请求已进入 pending-audit：只冻结新派发/新环、不打断在飞；独立审核 AI 裁决后 approve 才真暂停（reject/超时=不暂停+留痕/告警）',
      pointer: `${workspace}/${SUPERAGENT_DIR}/state.json`,
    }
  }

  /**
   * 早期环4：超时扫描（由既有 watchdog 巡检驱动，⛔ 不新起 timer）——
   * pending 超过阈值 ⇒ timeout（不暂停+告警+事件）；返回 `{timedOut, alerts}`（alerts 交巡检 merge）。
   */
  async function sweepPauseAudits(input = {}) {
    const workspace = typeof input?.workspace === 'string'
      ? input.workspace.trim()
      : (typeof input === 'string' ? input.trim() : '')
    if (workspace === '') return { ok: false, code: 'no-workspace', alerts: [] }
    if (typeof withStateFn !== 'function') return { ok: false, code: 'no-state', alerts: [] }
    const nowMs = Number.isFinite(input?.nowMs) ? input.nowMs : Date.parse(nowFn())
    let swept
    try {
      swept = await withStateFn(workspace, (state) => pauseAudit.sweepPauseAuditTimeouts(state, { nowMs, timeoutMs: pauseAuditTimeoutMs }))
    } catch (error) {
      traceFn(`pause audit sweep failed: ${String(error)}`)
      return { ok: false, code: 'sweep-failed', alerts: [] }
    }
    if (!isObject(swept) || swept.ok !== true || !Array.isArray(swept.timedOut) || swept.timedOut.length === 0) {
      return { ok: true, timedOut: [], alerts: [] }
    }
    const alerts = []
    for (const record of swept.timedOut) {
      if (!isObject(record)) continue
      await emit(workspace, {
        kind: pauseAudit.PAUSE_AUDIT_EVENTS.TIMEOUT,
        ...auditEventBase(record),
        // 早期版本 R4 E4A-4：watchdog 兜底扫描路径无 runner 统计（审核会话可能仍卡住）⇒ 5 字段 null + 原因。
        ...pauseAudit.pauseAuditStatsEventFields(pauseAudit.emptyPauseAuditSessionStats(
          'timeout-before-settle',
          'watchdog 超时扫描结算，runner 未回传统计（审核会话未裁决）',
        )),
        decision: 'timeout',
        decisionReason: textOf(record.decisionReason),
        notPaused: true,
        at: nowFn(),
      })
      const alert = {
        key: `pause-audit:${textOf(record.auditId)}:pause-audit-timeout`,
        kind: 'pause-audit-timeout',
        severity: 'critical',
        title: '暂停审核超时',
        message: `审核 AI 超时未裁决（audit=${textOf(record.auditId)}，scope=${textOf(record.scope)} ${textOf(record.id) || 'workspace'}）；按默认口径**未暂停**`,
        suggestAction: '重试 superagent_pause（重新走审核）；或由用户明话暂停（source:"user" 直通）',
        chainId: textOf(record.scope) === 'chain' ? textOf(record.id) || null : null,
        ticketId: textOf(record.scope) === 'ticket' ? textOf(record.id) || null : null,
        ageMs: 0,
        at: nowFn(),
      }
      alerts.push(alert)
      await auditAlert(workspace, { kind: 'pause-audit-timeout', title: alert.title, message: alert.message, audit: record })
    }
    return { ok: true, timedOut: swept.timedOut.map((row) => ({ auditId: textOf(row.auditId), scope: textOf(row.scope), id: textOf(row.id) || null })), alerts }
  }

  /** 等待所有在飞审核任务落定（测试/热移除用；normal 路径不阻塞工具返回）。 */
  async function drainPauseAudits() {
    let pending = [...inflightPauseAudits]
    while (pending.length > 0) {
      await Promise.allSettled(pending)
      pending = [...inflightPauseAudits]
    }
    return { ok: true, pending: inflightPauseAudits.size }
  }

  /**
   * 早期环4：**既定 applied 路径**（原 pauseScope 本体，语义不变）——
   * 审核门 approve / 用户明话直通 / 旧内部调用最终都落到这里；审核门只在入口分叉，不改任何 applied 不变式。
   */
  async function applyPauseNow(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
    if (workspace === '') return { ok: false, code: 'no-workspace', message: 'pauseScope: 缺少工作区' }
    if (typeof withStateFn !== 'function') return { ok: false, code: 'no-state', message: 'pauseScope: withState 未注入' }
    const at = nowFn()
    const by = typeof i.originSessionId === 'string' && i.originSessionId.trim() !== '' ? i.originSessionId.trim() : 'secretary'
    const subagents = textOf(i.subagents) === 'interrupt' ? 'interrupt' : 'keep'
    // 早期版本b R4：interrupt 两阶段暂停 ——
    // ① 纯读枚举（不改 state）；② 事务1 按现行 keep 语义写 pauseRequested（在飞票等边界冻结，
    // 报告快照语义不丢）+ 登记 pauseState.subagents[]=pending；③ 取消在飞 turn（保留会话身份）；
    // ④ 事务2 回填取消结果 + 把已取消完的在飞票立即冻结；取消失败 ⇒ degraded 如实（⛔ 不假报已停）。
    let plan
    let degradeBasis
    if (subagents === 'interrupt') {
      plan = await planInterruptSessions(workspace, { scope: textOf(i.scope), id: textOf(i.id), at })
      if (plan === undefined || plan.ok !== true) {
        degradeBasis = {
          code: textOf(plan?.code) || 'enumerate-unavailable',
          message: typeof plan?.message === 'string' && plan.message !== '' ? plan.message : '无法枚举/取消在飞子代理（host 能力缺失）',
        }
        plan = {
          ok: true,
          entries: [],
          results: [],
          carried: [],
          cancelTargets: [],
        }
      }
    }
    let result
    let pauseSignal = null
    try {
      result = await withStateFn(workspace, (state) => {
        const out = pauseCoreNs.pauseScope(state, {
          scope: i.scope,
          id: i.id,
          reason: i.reason,
          note: i.note,
          confirm: i.confirm,
          by,
          at,
          hasActiveWorker,
          subagents,
          ...(subagents === 'interrupt' ? { subagentEntries: [...plan.entries, ...plan.carried] } : {}),
        })
        // 早期版本 R3 G5：workspace 暂停 applied 后强制绑「暂停明确信号」
        // （workspace 级 watchdog hold）——批边界空闲时 pauseScope 本身 nothing-to-pause，若无此信号
        // D1 条件④读不到暂停仍可能 nudge。同一 withState 事务内落账（不另起事务）；keep/interrupt 均绑。
        // ⛔ 不新增 state 字段/事件 kind：行形状与 superagent_watchdog_control 的 hold 完全一致。
        if (isObject(out) && out.ok === true && textOf(out.scope) === 'workspace') {
          try {
            const bound = bindWorkspacePauseHoldInPlace(state, { at, by, reason: textOf(i.reason) || 'user' })
            if (isObject(bound) && bound.ok === true) pauseSignal = bound
          } catch (error) {
            traceFn(`workspace pause signal bind failed: ${String(error)}`)
          }
        }
        return out
      })
    } catch (error) {
      traceFn(`pause tool failed: ${String(error)}`)
      return { ok: false, code: 'internal', message: String(error) }
    }
    if (!isObject(result) || result.ok !== true) return result
    let finalized
    let subagentSessionEntries = []
    let subagentEntriesAll = []
    let coldSubagentCount = 0
    if (subagents === 'interrupt') {
      // ③ 取消在飞 turn（写 state 之后；此时 pauseRequested 已生效，迟到报告按边界冻结不丢）。
      let cancelResults = Array.isArray(plan.results) ? plan.results : []
      try {
        cancelResults = await cancelInterruptTargets(workspace, plan, at)
      } catch (error) {
        traceFn(`pause interrupt cancel failed: ${String(error)}`)
      }
      // ④ 回填 + 立即冻结（独立 withState 事务）。
      try {
        finalized = await withStateFn(workspace, (state) => pauseCoreNs.finalizePauseInterrupt(state, { at, results: cancelResults }))
      } catch (error) {
        traceFn(`pause interrupt finalize failed: ${String(error)}`)
        finalized = undefined
      }
      // 早期版本 R2 B6：返回体降噪 —— `subagents.entries` 过滤 status==='cold'，
      // 响应只多 `cold:N` 摘要；`state.pauseState.subagents[]` 保留全部（resume 反向逻辑不变），
      // 审计事件也保留全部（不缩事实，只缩返回体）。
      subagentEntriesAll = Array.isArray(finalized?.entries) ? finalized.entries : [...plan.entries, ...plan.carried]
      subagentSessionEntries = subagentEntriesAll.filter((entry) => textOf(entry?.status) !== 'cold')
      coldSubagentCount = subagentEntriesAll.length - subagentSessionEntries.length
    }
    const ids = Array.isArray(result.changedItems) ? result.changedItems.map((row) => row.id) : []
    const frozenRows = Array.isArray(finalized?.frozen) ? finalized.frozen : []
    const frozenIds = new Set(frozenRows.map((row) => textOf(row.id)))
    const changedTickets = [
      ...result.changed.tickets,
      ...frozenRows.map((row) => ({ id: row.id, type: 'ticket', from: row.from, pausedFrom: row.pausedFrom, mode: row.mode ?? 'interrupted' })),
    ]
    const requested = (Array.isArray(result.requested) ? result.requested : []).filter((row) => !frozenIds.has(textOf(row.id)))
    const degradedRows = Array.isArray(finalized?.degraded) ? finalized.degraded : []
    const degraded = degradedRows.length > 0 || degradeBasis !== undefined
    await emit(workspace, {
      kind: 'pause/set',
      scope: result.scope,
      ids,
      by,
      reason: result.reason,
      note: typeof i.note === 'string' && i.note.trim() !== '' ? i.note.trim().slice(0, 2000) : null,
      ...(subagents === 'interrupt'
        ? {
          subagents: {
            mode: 'interrupt',
            sessions: subagentEntriesAll.map((entry) => ({
              sessionId: entry.sessionId,
              kind: entry.kind,
              ticketId: entry.ticketId ?? null,
              status: entry.status,
              cancelMode: entry.cancelMode ?? 'none',
              canResume: entry.canResume === true,
            })),
            frozen: frozenRows.map((row) => row.id),
            degraded: degradedRows.length,
          },
        }
        : {}),
      at,
    })
    // 早期版本 R3 G5：暂停信号 hold 的审计沿用既有 `watchdog/hold-set`
    // 事件（字段与 superagent_watchdog_control.hold 同形；⛔ 不新增事件 kind）。
    if (isObject(pauseSignal) && isObject(pauseSignal.hold)) {
      const signalHold = pauseSignal.hold
      await emit(workspace, {
        kind: WATCHDOG_CONTROL_EVENTS.HOLD_SET,
        workspace,
        holdId: textOf(signalHold.holdId) || null,
        scope: 'workspace',
        id: null,
        reason: textOf(signalHold.reason),
        note: textOf(signalHold.note) || null,
        createdAt: textOf(signalHold.createdAt) || null,
        expiresAt: textOf(signalHold.expiresAt) || null,
        changed: pauseSignal.changed === true,
        by,
        at,
      })
    }
    for (const row of result.changed.chains) {
      await emit(workspace, { kind: 'pause/applied', objectType: 'chain', objectId: row.id, from: row.from, to: 'paused', reason: 'user', at })
    }
    for (const row of changedTickets) {
      await emit(workspace, { kind: 'pause/applied', objectType: 'ticket', objectId: row.id, from: row.from, to: 'paused', reason: 'user', ...(row.mode === 'interrupted' ? { source: 'interrupt' } : {}), at })
    }
    for (const row of requested) {
      await emit(workspace, { kind: 'pause/requested', objectType: 'ticket', objectId: row.id, from: row.from, mode: row.mode ?? 'pause-requested', at })
    }
    // 2026-12-02 用户看板：暂停**确有 applied** 后写一条「暂停原因」info 通告（用户回来能看见）。
    //  - 单一汇点：直通（user/rhythm/legacy）与审核 AI approve 最终都走 applyPauseNow ⇒ 只在此写；
    //  - 不阻塞、不改审核语义：状态提交与审计之后写，try/catch 吞异常（notice 写失败不影响 applied）；
    //  - 不重复：重复暂停 changed 为空且 workspace hold changed=false ⇒ 不写第二条（幂等）；
    //  - 不新增 state 字段/事件 kind（notices.json 独立文件；文件内 marker 不承担去重语义，靠 applied 条件）。
    const pausedChainCount = Array.isArray(result.changed?.chains) ? result.changed.chains.length : 0
    const pausedTicketCount = changedTickets.length
    const workspaceHoldChanged = isObject(pauseSignal) && isObject(pauseSignal.hold) && pauseSignal.changed === true
    if (pausedChainCount + pausedTicketCount > 0 || workspaceHoldChanged) {
      try {
        const scopeText = textOf(result.scope) || 'workspace'
        const targetText = textOf(i.id) || 'workspace'
        const reasonText = textOf(result.reason) || textOf(i.reason) || 'user'
        const sourceText = textOf(i.source) || 'user'
        const noteText = typeof i.note === 'string' && i.note.trim() !== '' ? `｜备注：${i.note.trim().slice(0, 500)}` : ''
        const effectText = `${pausedChainCount + pausedTicketCount} 项已暂停${workspaceHoldChanged ? ' + workspace hold' : ''}`
        await writeNoticeFn(workspace, `【暂停】${scopeText} ${targetText}｜原因：${reasonText}${noteText}｜来源：${sourceText}｜影响：${effectText}｜时间：${at}`)
      } catch (error) {
        traceFn(`pause notice write failed (fail-soft): ${String(error)}`)
      }
    }
    return {
      ...result,
      workspace,
      ...(subagents === 'interrupt'
        ? {
          changed: { ...result.changed, tickets: changedTickets },
          changedItems: [...result.changed.chains, ...changedTickets],
          requested,
          subagents: {
            mode: 'interrupt',
            entries: subagentSessionEntries,
            // 早期版本 R2 B6：cold 会话不混入 entries（只给计数；state.pauseState 保留全部）。
            cold: coldSubagentCount,
            frozen: frozenRows,
            degraded: degradedRows,
            carried: Array.isArray(plan.carried) ? plan.carried : [],
          },
          degraded,
          ...(degradeBasis === undefined ? {} : { degradedReasons: [degradeBasis] }),
        }
        : {}),
      pointer: `${workspace}/${SUPERAGENT_DIR}/state.json`,
    }
  }

  async function resumeScope(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
    if (workspace === '') return { ok: false, code: 'no-workspace', message: 'resumeScope: 缺少工作区' }
    if (typeof withStateFn !== 'function') return { ok: false, code: 'no-state', message: 'resumeScope: withState 未注入' }
    const at = nowFn()
    const by = typeof i.originSessionId === 'string' && i.originSessionId.trim() !== '' ? i.originSessionId.trim() : 'secretary'
    // 早期环4：resume 覆盖待审暂停 ⇒ 取消 pending-audit（清冻结标记，留痕事件）；
    // 语义=恢复优先于未裁决的暂停请求（用户/秘书明确恢复 ⇒ 不再等审核）。
    let cancelledAudit = null
    try {
      const cancelled = await withStateFn(workspace, (state) => pauseAudit.cancelPauseAuditForTarget(state, {
        scope: textOf(i.scope), id: textOf(i.id), at, by, reason: 'resume',
      }))
      cancelledAudit = isObject(cancelled?.cancelled) ? cancelled.cancelled : null
    } catch (error) {
      traceFn(`pause audit cancel-on-resume failed: ${String(error)}`)
    }
    if (isObject(cancelledAudit)) {
      await emit(workspace, {
        kind: pauseAudit.PAUSE_AUDIT_EVENTS.CANCELLED,
        ...auditEventBase(cancelledAudit),
        cancelReason: 'resume',
        at,
      })
    }
    // 早期版本b R4：resume 第一阶段 —— 读 pauseState.subagents[] + 探测存活，给统一核心反向恢复计划。
    const plan = await planSubagentResume(workspace, { scope: textOf(i.scope), id: textOf(i.id), at })
    const hasPlan = plan !== undefined && plan.ok === true && plan.empty !== true
    // 早期版本 D2-R1：方案 A 冷唤醒候选票（worker 非 live 且可续）——
    // 恢复事务先把票置 queued（复用 redispatch 口径），但 drain 延后到冷唤醒结果之后：
    // 冷唤醒成功 ⇒ 同会话续跑（不新增 attempt）；失败 ⇒ 回退 drain 重派（恰好一次）。
    const coldWakeTicketIds = new Set(
      (hasPlan ? plan.wake : [])
        .filter((row) => isObject(row) && row.cold === true && textOf(row.kind) === 'worker' && textOf(row.ticketId) !== '')
        .map((row) => textOf(row.ticketId)),
    )
    let result
    let clearedPauseSignals = []
    try {
      result = await withStateFn(workspace, (state) => {
        const out = pauseCoreNs.resumeScope(state, {
          scope: i.scope,
          id: i.id,
          note: i.note,
          by,
          at,
          ...(isObject(i.installApproval) ? { installApproval: i.installApproval } : {}),
          ...(i.allowDesignPauseReasons === true ? { allowDesignPauseReasons: true } : {}),
          isWorkerLive,
          ...(hasPlan ? { subagentResume: plan.forCore } : {}),
        })
        // 早期版本 R3 G5：resume(workspace) ⇒ 解除暂停明确信号
        // （只清 `pause:` 前缀的 workspace hold；用户/秘书手工 hold 不动）。与恢复同一 withState 事务。
        if (isObject(out) && out.ok === true && textOf(out.scope) === 'workspace') {
          try {
            const cleared = clearWorkspacePauseHoldsInPlace(state)
            if (isObject(cleared) && Array.isArray(cleared.cleared)) clearedPauseSignals = cleared.cleared
          } catch (error) {
            traceFn(`workspace pause signal clear failed: ${String(error)}`)
          }
        }
        return out
      })
    } catch (error) {
      traceFn(`resume tool failed: ${String(error)}`)
      return { ok: false, code: 'internal', message: String(error) }
    }
    if (!isObject(result) || result.ok !== true) return result
    const ids = Array.isArray(result.changedItems) ? result.changedItems.map((row) => row.id) : []
    await emit(workspace, { kind: 'resume/requested', scope: result.scope, ids, by, at })
    // 早期版本 R3 G5：暂停信号解除的审计沿用既有 `watchdog/hold-clear` 事件（同形字段；⛔ 不新增事件 kind）。
    for (const signalHold of clearedPauseSignals) {
      if (!isObject(signalHold)) continue
      await emit(workspace, {
        kind: WATCHDOG_CONTROL_EVENTS.HOLD_CLEAR,
        workspace,
        holdId: textOf(signalHold.holdId) || null,
        scope: 'workspace',
        id: null,
        by,
        at,
      })
    }
    for (const row of result.changed.chains) {
      await emit(workspace, { kind: 'pause/cleared', objectType: 'chain', objectId: row.id, pauseReason: 'user', at })
      await emit(workspace, { kind: 'resume/applied', objectType: 'chain', objectId: row.id, to: row.to, from: row.pausedFrom ?? 'paused', at })
    }
    for (const row of result.changed.tickets) {
      await emit(workspace, { kind: 'pause/cleared', objectType: 'ticket', objectId: row.id, pauseReason: 'user', at })
      await emit(workspace, { kind: 'resume/applied', objectType: 'ticket', objectId: row.id, to: row.to, from: row.pausedFrom ?? 'paused', at })
    }
    const redispatch = []
    // 早期环3 修复（REJECT A｜design-card §C.1「行为不回归」）：`resumeScope` 原本只对
    // `changed.chains` 调 continuation ⇒ 非 paused 链（queued/running）走统一核心时 changed=[]，
    // 而旧 `chain_start` / 看板「继续」语义是 `resumeChain` changed=false 后**仍** fireHook('chainStarted')
    // 补推（queued 票 ⇒ start-worker；done 票 ⇒ advance）。这里对「未暂停的活跃链」补同一 continuation
    // 一次；changed.chains 分支与本分支互斥 ⇒ 不双推进（paused 链恢复路径行为不变）。
    const continueChains = result.changed.chains.map((row) => row)
    if (result.scope === 'chain' && continueChains.length === 0) {
      const activeChain = (Array.isArray(result.skipped) ? result.skipped : []).find((row) => isObject(row)
        && row.type === 'chain'
        && row.code === 'not-paused'
        && (row.status === 'queued' || row.status === 'running'))
      if (isObject(activeChain)) continueChains.push({ id: activeChain.id, to: activeChain.status, pausedFrom: null, unchangedActive: true })
    }
    for (const row of continueChains) {
      const cont = await continuation(workspace, row.id)
      const entry = {
        chainId: row.id,
        action: typeof cont?.action === 'string' ? cont.action : 'none',
        ...(typeof cont?.reason === 'string' ? { reason: cont.reason } : {}),
        ...(cont?.ok === false && typeof cont?.reason === 'string' ? { code: cont.reason } : {}),
      }
      redispatch.push(entry)
      await emit(workspace, { kind: 'resume/redispatch', chainId: row.id, action: entry.action, code: entry.code ?? null, at })
    }
    for (const row of result.changed.tickets) {
      let entry
      let deferredColdWake = false
      if (row.action === 'start-worker' || row.action === 'redispatch-worker') {
        // 早期版本b R4：worker 不可续 ⇒ 按票重派（paused→queued + drain 派新执行者；幂等去抖）。
        // 早期版本 D2-R1：方案 A 冷唤醒候选 ⇒ **drain/事件都延后**到冷唤醒结果之后
        // （成功不重派、只落 resume-session；失败才落 redispatch-worker + drain）。
        entry = { ticketId: row.id, action: row.action }
        if (coldWakeTicketIds.has(textOf(row.id)) === true) {
          deferredColdWake = true
        } else {
          try { drain(workspace) } catch { /* fail-soft */ }
        }
      } else if (row.action === 'replay-report') {
        const replayed = await replayReport(workspace, row.id)
        entry = { ticketId: row.id, action: 'replay-report', ...(replayed?.ok === false ? { code: replayed.code ?? 'replay-failed' } : {}) }
      } else if (row.action === 'review-handoff') {
        const handed = await reviewHandoff({ workspace, ticketId: row.id })
        entry = { ticketId: row.id, action: 'review-handoff', ...(handed?.ok !== true ? { code: handed?.code ?? 'review-handoff-failed' } : {}) }
      } else {
        entry = { ticketId: row.id, action: 'none' }
      }
      redispatch.push(entry)
      if (deferredColdWake !== true) {
        await emit(workspace, { kind: 'resume/redispatch', ticketId: row.id, action: entry.action, code: entry.code ?? null, at })
      }
    }
    // 早期版本b R4 第二阶段：唤醒 —— worker 原会话续跑（优先，省 token）/ 总管唤回；不可续走按票重派。
    // 早期版本 B2 [D7]：cold 总管亦在 `plan.wake` 内（`cold:true`）⇒ 走既有 wakeManager 通道做**一次**冷唤醒尝试
    // （⛔ 一次投递：plan 阶段只算命名、不投递）；失败 ⇒ lost 行补 respawn-manager 建议名/nextActions。
    const coldRespawnBySession = new Map()
    for (const row of hasPlan ? plan.wake : []) {
      if (row.cold === true && isObject(row.respawn)) coldRespawnBySession.set(textOf(row.sessionId), row.respawn)
    }
    const wakeOutcomes = []
    // 早期版本 D2-R1：冷唤醒失败明细（唤醒失败 ⇒ 回退按票重派，drain 延后到这里统一触发）。
    const coldWakeFailures = []
    if (hasPlan) {
      for (const row of plan.wake) {
        let woke
        try {
          woke = row.kind === 'manager'
            ? await wakeManager({ workspace, sessionId: row.sessionId, chainId: row.chainId, managerName: row.managerName, text: managerResumeText(row.chainId) })
            : await resumeWorkerTurn({ workspace, sessionId: row.sessionId, ticketId: row.ticketId, text: workerResumeText(row.ticketId) })
        } catch (error) {
          woke = { ok: false, code: 'wake-threw', message: error instanceof Error ? error.message : String(error) }
        }
        if (woke !== undefined && woke.ok === true) {
          wakeOutcomes.push({ sessionId: row.sessionId, status: 'resumed', action: row.kind === 'manager' ? 'manager-wake' : 'worker-resume' })
          // 早期环1 G1：wake 成功 ≠ 账本事实 —— worker 会话
          // 被唤醒续跑但票可能仍是 queued（drain 被 per-ticket manager gate 拦的形态）⇒ 真启动校验后
          // 回写 running；校验失败 ⇒ 明确放弃（保持 queued + 可见原因），⛔ 只写账本该函数的落点。
          if (row.kind !== 'manager' && textOf(row.ticketId) !== '') {
            let reconciled
            try {
              reconciled = await reconcileWorkerWake({
                workspace,
                ticketId: textOf(row.ticketId),
                sessionId: textOf(row.sessionId),
                at,
                previousActivityAt: textOf(row.entryAt),
              })
            } catch (error) {
              traceFn(`resume wake reconcile threw ${textOf(row.ticketId) || '?'}: ${String(error).slice(0, 160)}`)
              reconciled = undefined
            }
            if (isObject(reconciled) && reconciled.action !== 'none') {
              wakeOutcomes[wakeOutcomes.length - 1].reconcile = { action: reconciled.action, code: textOf(reconciled.code) }
            }
          }
        } else {
          const code = textOf(woke?.code) || 'wake-failed'
          const message = typeof woke?.message === 'string' && woke.message !== '' ? `: ${woke.message}` : ''
          // 早期版本 D2-R1：**worker 冷唤醒失败 ⇒ 回退按票重派**（不记 lost：票已按既有
          // redispatch 口径置 queued，下方统一 drain 一次派新 attempt；登记回填 redispatched）。
          if (row.cold === true && textOf(row.kind) !== 'manager') {
            coldWakeFailures.push({ sessionId: textOf(row.sessionId), ticketId: textOf(row.ticketId), code })
            wakeOutcomes.push({
              sessionId: row.sessionId,
              status: 'redispatched',
              action: 'redispatch',
              reason: `cold-wake-failed: ${code}${message}`,
            })
            continue
          }
          // 早期版本 B2 [D7-2]：cold 总管唤醒失败 ⇒ reason 保留 `cold-manager`（兼容旧断言）+ action=respawn-manager
          // （lost 行在下方按 `coldRespawnBySession` 补建议名/nextActions；plan.lost 的归档条目已带）。
          const isColdRespawn = row.cold === true
          // 冷路径逐次投递/唤醒结论（加法字段；真失败时透传 lost 行与既有 resume/redispatch 事件）。
          const wakeDetail = {
            ...(Array.isArray(woke?.attempted) ? { attempted: woke.attempted } : {}),
            ...(isObject(woke?.attemptError) ? { attemptError: woke.attemptError } : {}),
          }
          wakeOutcomes.push({
            sessionId: row.sessionId,
            status: 'lost',
            action: isColdRespawn ? 'respawn-manager' : (row.kind === 'manager' ? 'manager-wake' : 'worker-resume'),
            reason: isColdRespawn ? `cold-manager: ${code}${message}` : `${code}${message}`,
            ...wakeDetail,
          })
        }
      }
    }
    // 冷路径 attempted/attemptError 透传：finalizeSubagentResume 只回填登记状态，附加字段在调用侧保留
    //（返回体 lost[] 与既有 resume/redispatch 事件都要能看到逐次投递/唤醒结论）。
    const wakeDetailBySession = new Map()
    for (const outcome of wakeOutcomes) {
      if (outcome.status !== 'lost') continue
      if (Array.isArray(outcome.attempted) !== true && isObject(outcome.attemptError) !== true) continue
      wakeDetailBySession.set(textOf(outcome.sessionId), {
        ...(Array.isArray(outcome.attempted) ? { attempted: outcome.attempted } : {}),
        ...(isObject(outcome.attemptError) ? { attemptError: outcome.attemptError } : {}),
      })
    }
    const wakeDetailOf = (sessionId) => wakeDetailBySession.get(textOf(sessionId))
    let subagentFinal
    if (wakeOutcomes.length > 0) {
      try {
        subagentFinal = await withStateFn(workspace, (state) => pauseCoreNs.finalizeSubagentResume(state, { at, outcomes: wakeOutcomes }))
      } catch (error) {
        traceFn(`resume wake finalize failed: ${String(error)}`)
        subagentFinal = undefined
      }
    }
    // 早期版本 D2-R1：冷唤醒失败**回退按票重派** —— 票在恢复事务里已按既有
    // redispatch 口径置 queued（本函数此前因此**延后**了 drain）⇒ 这里 drain 恰好一次，由派发侧照常建新 attempt
    // （attempt 记账不重复、不双派）。审计复用既有 resume/redispatch kind（action=redispatch-worker，
    // code=cold-wake-failed），⛔ 不新增事件 kind/通道。
    const coldFallbackTicketIds = [...new Set(coldWakeFailures.map((row) => textOf(row.ticketId)).filter((id) => id !== ''))]
    if (coldFallbackTicketIds.length > 0) {
      try { drain(workspace) } catch { /* fail-soft：drain 本身幂等去抖，失败不阻断恢复结果 */ }
      for (const ticketId of coldFallbackTicketIds) {
        await emit(workspace, { kind: 'resume/redispatch', ticketId, action: 'redispatch-worker', code: 'cold-wake-failed', at })
      }
    }
    // 唤醒失败（lost）如实记审计事件（复用既有 resume/redispatch kind，action=resume-lost）。
    for (const row of Array.isArray(subagentFinal?.lost) ? subagentFinal.lost : []) {
      await emit(workspace, {
        kind: 'resume/redispatch',
        ticketId: row.ticketId ?? null,
        action: 'resume-lost',
        code: textOf(row.reason) || 'wake-failed',
        ...(wakeDetailOf(row.sessionId) ?? {}),
        at,
      })
    }
    for (const row of Array.isArray(subagentFinal?.resumed) ? subagentFinal.resumed : []) {
      await emit(workspace, { kind: 'resume/redispatch', ticketId: row.ticketId ?? null, action: 'resume-session', code: null, at })
    }
    if (!hasPlan) return { ...result, workspace, redispatch, pointer: `${workspace}/${SUPERAGENT_DIR}/state.json` }
    // 返回体（本轮明确要求）：resumed[] / redispatched[] / lost[]（lost 如实列）+ subagents 明细。
    const resumedFromWake = Array.isArray(subagentFinal?.resumed) ? subagentFinal.resumed : []
    // 早期版本 D2-R1：冷唤醒失败回退重派的登记（finalize 已回填 redispatched）——报告记
    // redispatched（不是 lost），与票 queued/重派口径一致；finalize 失败⇒从 wakeOutcomes 重建（fail-soft 不静默）。
    const redispatchedFromWake = (() => {
      if (subagentFinal !== undefined) return Array.isArray(subagentFinal.redispatched) ? subagentFinal.redispatched : []
      const rows = []
      for (const outcome of wakeOutcomes) {
        if (outcome.status !== 'redispatched') continue
        const planRow = plan.wake.find((row) => textOf(row.sessionId) === textOf(outcome.sessionId))
        rows.push({
          sessionId: outcome.sessionId,
          kind: 'worker',
          ...(textOf(planRow?.ticketId) === '' ? {} : { ticketId: planRow.ticketId }),
          ...(textOf(planRow?.chainId) === '' ? {} : { chainId: planRow.chainId }),
          action: 'redispatch',
        })
      }
      return rows
    })()
    // 早期版本 B2 [D7-2] fail-soft：finalize 失败（subagentFinal undefined）时不得静默丢 respawn 信息 ⇒
    // 从 wakeOutcomes（lost）+ plan.wake 行重建 lost 行（含 action=respawn-manager/建议名/nextActions）。
    const lostFromWake = (() => {
      const attachWakeDetail = (row) => ({ ...row, ...(wakeDetailOf(row.sessionId) ?? {}) })
      if (subagentFinal !== undefined) {
        return (Array.isArray(subagentFinal.lost) ? subagentFinal.lost : []).map(attachWakeDetail)
      }
      const rows = []
      for (const outcome of wakeOutcomes) {
        if (outcome.status !== 'lost') continue
        const planRow = plan.wake.find((row) => textOf(row.sessionId) === textOf(outcome.sessionId))
        const respawn = coldRespawnBySession.get(textOf(outcome.sessionId))
        rows.push({
          sessionId: outcome.sessionId,
          kind: planRow?.kind === 'manager' ? 'manager' : 'worker',
          ...(textOf(planRow?.ticketId) === '' ? {} : { ticketId: planRow.ticketId }),
          ...(textOf(planRow?.chainId) === '' ? {} : { chainId: planRow.chainId }),
          reason: textOf(outcome.reason) || 'wake-failed',
          ...(respawn === undefined
            ? {}
            : { action: 'respawn-manager', suggestedManagerName: respawn.suggestedManagerName, nextActions: respawn.nextActions }),
        })
      }
      return rows.map(attachWakeDetail)
    })()
    // 早期版本 B2 [D7-2｜补差单 §1.5]：cold 总管唤醒失败的 lost 行补 `action:'respawn-manager'` + 建议名 + nextActions
    // （helper 单一来源；返回体附加字段，已在报告披露；⛔ 不改既有字段语义）。
    const lostFromWakeEnriched = lostFromWake.map((row) => {
      const respawn = coldRespawnBySession.get(textOf(row.sessionId))
      if (respawn === undefined) return row
      return {
        ...row,
        action: 'respawn-manager',
        suggestedManagerName: respawn.suggestedManagerName,
        nextActions: respawn.nextActions,
      }
    })
    const subagents = {
      mode: 'reverse',
      resumed: [...(Array.isArray(plan.resumed) ? plan.resumed : []), ...resumedFromWake],
      redispatched: [...(Array.isArray(plan.redispatched) ? plan.redispatched : []), ...redispatchedFromWake],
      lost: [...(Array.isArray(plan.lost) ? plan.lost : []), ...lostFromWakeEnriched],
      closed: Array.isArray(plan.closed) ? plan.closed : [],
    }
    return {
      ...result,
      workspace,
      redispatch,
      subagents,
      resumed: subagents.resumed,
      redispatched: subagents.redispatched,
      lost: subagents.lost,
      pointer: `${workspace}/${SUPERAGENT_DIR}/state.json`,
    }
  }

  return { pauseScope, resumeScope, sweepPauseAudits, drainPauseAudits, inflightPauseAudits }
}
