// O2-R2 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 3438–3989，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { isNonEmptyString, isObject } from './index-helpers.js'
import { buildManagerMissingActions } from './manager-naming.js'
import * as managerRotation from './manager-rotation.js'
import * as managers from './managers.js'
import * as statusNorm from './status-normalize.js'
import * as teams from './teams.js'
import * as tickets from './tickets.js'
import { workspaceKeyOf } from './workspace-root.js'

/**
 * 早期版本 · C：`manager-missing` 失败文案。
 * DSH 0.2.2 起没有 `spawn_teammate` 工具（teammate 由 `subagent(name=…)` 创建）⇒ 指引秘书用 subagent。
 * @param {string} [managerName='manager']
 * @returns {string}
 */
export function managerMissingText(managerName = 'manager') {
  const name = typeof managerName === 'string' && managerName.trim() !== '' ? managerName.trim() : 'manager'
  return `manager-missing: 请用 subagent(name="${name}") 建总管（DSH 0.2.2 起无 spawn_teammate 工具）`
}

/**
 * 早期版本 · C / 早期版本：
 * `route:'manager'` 排链工单派发器（依赖可注入，export 供单测）。
 *
 * 流程：
 *  1) `managerCandidates`（三路：精确名 → 本工作区 state 注册表 ∩ live agents → live 树名；旧 roster 兼容）
 * 找总管；传 `workspace` 让注册表路径可读本工作区 state.json（跨工作区隔离）。
 *  2) 找不到 ⇒ 票**保持 queued**（早期版本 B2/E1 起不再 failed；queuedReason=`manager-spawn-required` +
 *     nextActions 建议名/占用/注册/自动补派）+ 通知秘书；**先落账、账本真变了才通知**（早期版本既有口径保留）。
 *     （早期版本：检查 `transition()` 返回值，不再"没落成也当落成"）。
 *  3) 找到 ⇒ 组装任务卡：候选 channel=`agent-inject`（注册表路径，树里不可寻址）⇒ 直接 inject；
 * 否则 `sendToMember`（channel `subagents`/`team-message`）→ 失败兜底 `injectToAgent`
 *     （channel `agent-inject`）；两路都失败 ⇒ `manager-unreachable` + failed）；
 *  4) 成功 ⇒ 工单 queued→running、patch `managerSessionId/managerName`、attempts 追加一行。
 *
 * @param {{ctx?: object, trace?: Function, withState?: Function, getTicket?: Function,
 *   transition?: Function, notice?: Function, teamsApi?: object, setActiveWorkspace?: Function}} [deps]
 * @returns {(workspace: string, ticket: object, originSessionId?: string, leadAgent?: object) => Promise<object>}
 */
export function createManagerAssigner(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const getTicket = typeof d.getTicket === 'function' ? d.getTicket : (state, id) => tickets.getTicket(state, id)
  const transition = typeof d.transition === 'function'
    ? d.transition
    : (state, live, status, extra) => tickets.transition(state, live, status, extra)
  const noticeFn = typeof d.notice === 'function' ? d.notice : async () => undefined
  // 早期环1 G2：manager-assign 失败族**统一失败上报出口**（注入既有
  // `flow.reportFailure`；缺省 undefined ⇒ 保持旧行为 no-op，既有单测零改动）。
  const reportFailureFn = typeof d.reportFailure === 'function' ? d.reportFailure : undefined
  const teamsApi = d.teamsApi !== null && typeof d.teamsApi === 'object' ? d.teamsApi : teams
  const managersApi = d.managersApi !== null && typeof d.managersApi === 'object' ? d.managersApi : managers
  const setActiveWorkspace = typeof d.setActiveWorkspace === 'function' ? d.setActiveWorkspace : () => {}
  // 早期版本 / 0.6.31 Ring1 [A/B/D]：新增可注入依赖（生产由 apply 接线；测试传 fake/fixture）。
  /** 已知工作区 trace（默认回落 trace）。 */
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : (workspace, line) => traceFn(line)
  /** 总管面补装（A；缺省不门禁——fail-soft 退化旧行为）。 */
  const retryFaceFn = typeof d.retryManagerFace === 'function' ? d.retryManagerFace : undefined
  /** live agent 取用（判断候选是否 live；A 门禁只对 live 候选生效）。 */
  const liveAgentOfFn = typeof d.liveAgentOf === 'function' ? d.liveAgentOf : () => undefined
  /** 候选 cwd/所属 workspace 只读解析（B；缺省 ⇒ unknown=允许）。 */
  const candidateWorkspaceOfFn = typeof d.candidateWorkspaceOf === 'function' ? d.candidateWorkspaceOf : () => undefined
  /** 本工作区 `managerRotation` 读取（D；缺省 per-chain）。 */
  const readRotationFn = typeof d.readManagerRotation === 'function' ? d.readManagerRotation : async () => managerRotation.DEFAULT_MANAGER_ROTATION
  /** 已归档 session 集合（D：健康候选过滤；缺省 []）。 */
  const archivedIdsFn = typeof d.archivedSessionIds === 'function' ? d.archivedSessionIds : () => []
  /**
   * 早期版本 B2：
   * 只读 state 快照（供命名 helper 的占用检测/nextActions；缺省 ⇒ helper degraded 保守，不阻断派单）。
   */
  const readStateFnForNaming = typeof d.readState === 'function' ? d.readState : undefined
  /** 只读归档 seeds（历史总管名 ⇒ 名字永久占用证据；缺省 ''/抛错 ⇒ 不传，helper degraded）。 */
  const archiveSeedsFn = (workspace) => {
    try {
      return typeof managersApi.readArchiveManagerSeeds === 'function' ? managersApi.readArchiveManagerSeeds(workspace) : undefined
    } catch {
      return undefined
    }
  }
  /**
   * 早期版本 [D] 强轮换：总管「创建/解析尝试」结果（`{attempted, failed, code}`）。
   * 插件不自建 subagent ⇒ 生产没有真实创建尝试，**缺省不注入 ⇒ attemptFailed 恒 false**
   * （⛔ 不得由「存在健康候选」推断）；仅测试/未来调用方注入。
   * lead 早期 裁定：未尝试 ⇒ queued，不得静默回落旧总管。
   */
  const readSpawnAttemptFn = typeof d.readManagerSpawnAttempt === 'function' ? d.readManagerSpawnAttempt : undefined
  /** 工作区级 trace 便捷函数。 */
  const traceWs = (workspace, line) => {
    try { traceAtFn(workspace, line) } catch { traceFn(line) }
  }

  /** 早期版本 [任务单 B]：删除失效注册表项（sendMessage 报目标不可恢复时）。fail-soft。 */
  const clearManagerRegistry = async (workspace, sessionId) => {
    if (withStateFn === undefined || typeof managersApi.removeManager !== 'function') return false
    try {
      const removed = await withStateFn(workspace, (state) => managersApi.removeManager(state, sessionId).removed === true)
      if (removed === true) traceFn(`manager registry: removed unresumable manager ${sessionId}`)
      return removed === true
    } catch (error) {
      traceFn(`manager registry remove failed ${sessionId}: ${String(error)}`)
      return false
    }
  }

  return async function assignManagerTicket(workspace, ticket, originSessionId, leadAgent, options) {
    /**
     * 早期环1 G2：**manager-assign 失败族统一失败上报**（非枚举分支收敛）。
     *
     * 口径：失败结果必须回报发起方→当前环总管→秘书（3 层封顶；全失败由既有 reporter 兜底降级，不静默）。
     * 复用既有 `flow.reportFailure` 出口（`failure-report.js#reportFailure`）：⛔ 不新增出口/不私加兜底机制；
     * 既有 `notice('failed')`/queued 状态通知保持原语义（与 R1–R5 已交付断言一致）。
     * `stateUpdated` 如实：只有账本真变成 needs_you(failed) 才是 true（失败上报不改变"已落账"事实判据）。
     */
    const reportAssignFailure = async ({ branch, code, message, stateUpdated = false, ticketSnapshot }) => {
      if (typeof reportFailureFn !== 'function') return
      const reportWorkspace = typeof workspace === 'string' && workspace !== ''
        ? workspace
        : (typeof ticket?.workspaceRoot === 'string' ? ticket.workspaceRoot : '')
      const snapshot = isObject(ticketSnapshot) ? ticketSnapshot : (ticket ?? {})
      try {
        await reportFailureFn({
          workspace: reportWorkspace,
          branch,
          code,
          message,
          ticket: snapshot,
          stateUpdated: stateUpdated === true,
          initiatorSessionId: statusNorm.textOf(originSessionId) || statusNorm.textOf(snapshot?.originSessionId),
        })
      } catch (error) {
        traceFn(`manager assign reportFailure threw ${ticket?.id ?? '?'}: ${String(error)}`)
      }
    }
    try {
      if (typeof workspace === 'string' && workspace !== '') setActiveWorkspace(workspace)
      if (typeof workspace !== 'string' || workspace === '') {
        // 既有实现只返回错误码（trace 之外无任何失败上报）⇒ 补统一出口（工作区未知时回退票面 workspaceRoot）。
        await reportAssignFailure({
          branch: 'manager-assign-no-workspace',
          code: 'no-workspace',
          message: '没有工作区，无法投递排链工单（manager-assign 未执行）',
          stateUpdated: false,
        })
        return { ok: false, code: 'no-workspace', message: '没有工作区，无法投递排链工单' }
      }
      // 早期版本 B2：**缺省名不再回退 'manager'**
      // （DSH 名字永久占用、归档不可复用 ⇒ E1 事故根因）。缺名事实保持空串，由下方「空名 ⇒ queued」分支处理；
      // ⛔ 不再把默认名 'manager' 交给 managerCandidates/派单。
      const managerName = typeof ticket?.managerName === 'string' ? ticket.managerName : ''

      /**
       * 失败照账：**先落账**，且只认 `transition()` 的真实结果——账本真变成 needs_you(failed) 才通知。
       * 早期版本修复保留；早期环2：six-state 写路径只写 needs_you(+reason=failed)。
       */
      const failAssignment = async (code, text) => {
        traceFn(`manager assign failed ${ticket?.id ?? '?'}: ${code} ${text}`)
        let ledger = 'unchanged'
        if (withStateFn !== undefined) {
          try {
            const transitioned = await withStateFn(workspace, (state) => {
              const live = getTicket(state, ticket?.id)
              if (!live) return false
              if (statusNorm.fromTicketStatus(live.status) === 'needs_you') return true // 已经 needs_you（幂等）：账本已是目标态
              const result = transition(state, live, 'needs_you', { needsYouReason: 'failed', error: `${code}: ${text}` })
              return result !== null && typeof result === 'object' && result.ok === true
            })
            if (transitioned === true) ledger = 'failed'
          } catch (error) {
            traceFn(`manager assign mark-needs-you failed ${ticket?.id ?? '?'}: ${String(error)}`)
            ledger = 'unchanged'
          }
        }
        if (ledger === 'failed') await noticeFn('failed', ticket ?? {}, { text })
        else traceFn(`manager assign: ledger=${ledger} ⇒ 跳过 failed 通知 ${ticket?.id ?? '?'}（保证通知与账本一致）`)
        // 早期环1 G2：失败结果统一上报（账本未变成 failed 也上报，stateUpdated 如实；⛔ 不静默）。
        await reportAssignFailure({
          branch: 'manager-assign-failed',
          code,
          message: text,
          stateUpdated: ledger === 'failed',
        })
        return { ok: false, code, message: text, ledger }
      }

      /**
       * 早期版本 [A3/D]：**保持 queued**（不得 failed）+ queued 原因落到账本（看板可读）+ 通知秘书。
       * @param {string} code `manager-spawn-required`|`manager-face-unavailable`（`ticket.queuedReason`）
       * @param {string} text 通知秘书的正文（含下一步与该建的名字）
       * @param {{managerName?:string, selectionReason?:string, attemptError?:string}} [extra] 需要回填/确认的期望总管名 + D 选择原因
       */
      const queueAssignment = async (code, text, extra = {}) => {
        traceWs(workspace, `manager assign queued ${ticket?.id ?? '?'}: code=${code}${extra.managerName ? ` manager=${extra.managerName}` : ''}${extra.selectionReason ? ` reason=${extra.selectionReason}` : ''}${extra.attemptError ? ` attemptError=${extra.attemptError}` : ''}`)
        let ledger = 'unchanged'
        if (withStateFn !== undefined) {
          try {
            ledger = await withStateFn(workspace, (state) => {
              const live = getTicket(state, ticket?.id)
              if (!live) return 'missing'
              if (live.status !== 'queued') return 'not-queued'
              live.queuedReason = code
              live.queuedAt = new Date().toISOString()
              if (typeof extra.managerName === 'string' && extra.managerName !== '' && live.managerName !== extra.managerName) live.managerName = extra.managerName
              live.updatedAt = new Date().toISOString()
              return 'queued'
            })
          } catch (error) {
            traceFn(`manager assign mark-queued failed ${ticket?.id ?? '?'}: ${String(error)}`)
            ledger = 'error'
          }
        }
        if (ledger === 'queued' || ledger === 'unchanged') {
          // 早期环6 [误报 needs_you]：queued(manager-spawn-required/face-unavailable/archived) **不是待裁项**
          // ⇒ 显式 queueReason 标记，合并层据此换 `queued` 状态通知（不套 needs_you 模板、不进 attention）。
          try { await noticeFn('needs_you', ticket ?? {}, { text, queueReason: code }) } catch { /* notice 永不阻断 */ }
        }
        return { ok: false, code, queued: true, message: text, ledger }
      }

      /**
       * 早期版本 B2：manager-missing 的恢复 nextActions ——
       * 复用 A3 命名 helper **单一来源**（`buildManagerMissingActions`：建议名 `manager-<YYYYMMDD>-<n>` / 占用检测 /
       * 避归档名 / 按票状态分流 nextActions）。纯函数、永不抛；事实缺失 ⇒ helper degraded 保守，不阻断恢复路径。
       * `state` 快照在进入 withState 前用 readState 只读获取（⛔ 不在 queueAssignment 事务内再读盘）。
       *
       * @param {object} [ticketSnapshot] 现盘票（queued/running ⇒ helper 给 queued 口径：⛔ 无换名 retry）
       * @returns {Promise<object>} `buildManagerMissingActions` 返回体
       */
      const managerNamingActionsOf = async (ticketSnapshot) => {
        let stateSnapshot
        if (typeof readStateFnForNaming === 'function') {
          try { stateSnapshot = await readStateFnForNaming(workspace) } catch { stateSnapshot = undefined }
        }
        let archivedIds
        try { archivedIds = archivedIdsFn() } catch { archivedIds = undefined }
        const archiveSeeds = archiveSeedsFn(workspace)
        return buildManagerMissingActions({
          ...(isObject(ticketSnapshot) && typeof ticketSnapshot.id === 'string' && ticketSnapshot.id !== ''
            ? { ticketId: ticketSnapshot.id }
            : {}),
          ...(isObject(ticketSnapshot) ? { ticket: ticketSnapshot } : {}),
          ...(isObject(stateSnapshot) ? { state: stateSnapshot } : {}),
          ...(archiveSeeds === undefined ? {} : { archiveSeeds }),
          ...(archivedIds === undefined || archivedIds === null ? {} : { archivedSessionIds: archivedIds }),
        })
      }

      /**
       * 早期版本 B2：manager-missing ⇒ 票**保持 queued**（不 failed）+
       * queuedReason=`manager-spawn-required` + nextActions。恢复路径=建新总管 → `superagent_chain_managers_set` 注册 →
       * 插件自动补派/按建议名重发；⛔ queued 通知/nextActions **不得**出现 `superagent_ticket_retry`（helper 已按状态分流）。
       *
       * @param {{selectionReason?:string, wantedNameText?:string, extraNote?:string}} [input]
       */
      const queueManagerMissing = async (input = {}) => {
        const i = isObject(input) ? input : {}
        const naming = await managerNamingActionsOf(ticket)
        const nameHint = statusNorm.textOf(i.wantedNameText)
        const extraNote = typeof i.extraNote === 'string' ? i.extraNote : ''
        const text = `排链工单 ${ticket?.id ?? '?'} 派单失败（manager-missing：总管 ${nameHint === '' ? '（缺名，未猜默认名 manager）' : `"${nameHint}"`} 不可用/名字已被永久占用）${extraNote}⇒ 票保持 queued（不 failed）；恢复=建新总管 → superagent_chain_managers_set 注册 → 插件自动补派/按建议名重发；建议新名：${naming.suggestedName === '' ? '(未生成，请显式传新名)' : naming.suggestedName}；下一步：${naming.nextActions.join('；')}`
        return await queueAssignment(
          managerRotation.MANAGER_QUEUE_REASONS.spawnRequired,
          text,
          { managerName: nameHint, selectionReason: statusNorm.textOf(i.selectionReason) || 'manager-missing' },
        )
      }

      /** 早期版本 [B]：候选校验（工作区一致 + 已归档过滤；unknown 允许 + trace）。 */
      // 早期版本 C3：已归档会话集合提前算好（候选过滤 + 「引用总管已归档 ⇒ 强轮换接管」共用）。
      const archivedIdSetOfAssign = (() => {
        try {
          const value = archivedIdsFn()
          if (value === null || value === undefined) return new Set()
          if (typeof value === 'string') return new Set([value])
          if (typeof value[Symbol.iterator] === 'function') return new Set([...value])
          return new Set()
        } catch {
          return new Set()
        }
      })()
      const validateCandidates = (rows) => {
        const archived = archivedIdSetOfAssign
        const workspaceKey = workspaceKeyOf(workspace)
        const valid = []
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!isObject(row) || typeof row.id !== 'string' || row.id === '') continue
          if (archived.has(row.id)) {
            traceWs(workspace, `manager assign skip archived candidate ${row.id} name=${row.name ?? '-'} via=${row.via ?? '?'}`)
            continue
          }
          // 跨工作区校验（registry 路径是历史污染来源；tree 候选属于调用方树，天然同区，不额外解析）。
          if (row.via === 'registry' && workspaceKey !== '') {
            const cwd = candidateWorkspaceOfFn(row.id)
            const cwdKey = workspaceKeyOf(cwd)
            if (cwdKey === '') {
              traceWs(workspace, `manager assign candidate workspace unknown ${row.id} name=${row.name ?? '-'} via=registry（无法判定 ⇒ 允许，不误判为不一致）`)
            } else if (cwdKey !== workspaceKey) {
              traceWs(workspace, `manager assign skip cross-workspace candidate ${row.id} name=${row.name ?? '-'} cwd=${String(cwd ?? '')} ticketWorkspace=${workspace}`)
              continue
            }
          }
          valid.push(row)
        }
        return valid
      }

      // 早期版本 [D]：轮换模式（per-chain=默认；reuse=现行为）。
      let rotation = managerRotation.DEFAULT_MANAGER_ROTATION
      try {
        rotation = managerRotation.normalizeManagerRotation(await readRotationFn(workspace))
      } catch { rotation = managerRotation.DEFAULT_MANAGER_ROTATION }
      // per-chain 期望名：票上 managerName 优先；秘书漏传 ⇒ 由票短号推导并回填（agent/created 才能命中）。
      const wantedName = rotation === 'per-chain'
        ? (typeof ticket?.managerName === 'string' && ticket.managerName !== '' ? ticket.managerName : managerRotation.perChainManagerNameOf(ticket))
        : managerName
      if (wantedName === '') {
        // 早期版本 B2 [E1-1｜补差单 §1.2]：空名（reuse / 无票面名）⇒ **不猜默认名 'manager'、不查候选、不派单**，
        // 直接走 queued + nextActions（helper queued 口径）。per-chain 的推导名非空、不走本分支。
        traceWs(workspace, `manager assign: empty manager name (rotation=${rotation}) ticket=${ticket?.id ?? '?'} ⇒ queued（不猜默认名 manager）`)
        return await queueManagerMissing({ selectionReason: 'manager-name-missing', wantedNameText: '' })
      }
      // 候选查询用**生效期望名**（per-chain 推导名 / reuse 票面名；⛔ 不再用默认 'manager'）。
      let candidates = []
      try {
        candidates = typeof teamsApi.managerCandidates === 'function'
          ? await teamsApi.managerCandidates(d.ctx, leadAgent, wantedName, { workspace })
          : []
      } catch {
        candidates = []
      }
      const validCandidates = validateCandidates(candidates)
      // 早期版本 [D] 强轮换（lead 早期 打回裁定）：「尝试失败」只能是**真实创建/解析尝试**的显式信号；
      // 插件不自建 subagent ⇒ 生产默认无尝试（attemptFailed=false），⛔ 不得由「存在健康候选」推断。
      // 未尝试失败 ⇒ 无精确 tree 名一律 queued（不静默回落旧总管）；仅尝试失败 + 有健康候选才允许回落 reuse。
      const spawnAttempt = (() => {
        if (typeof readSpawnAttemptFn !== 'function') return { attempted: false, failed: false, code: '' }
        try {
          const raw = readSpawnAttemptFn(workspace, ticket)
          if (!isObject(raw)) return { attempted: false, failed: false, code: '' }
          return {
            attempted: raw.attempted === true,
            failed: raw.failed === true,
            code: typeof raw.code === 'string' ? raw.code.trim() : '',
          }
        } catch {
          return { attempted: false, failed: false, code: '' }
        }
      })()
      const selection = managerRotation.selectManagerCandidate({
        rotation,
        managerName: wantedName,
        candidates: validCandidates,
        attemptFailed: spawnAttempt.attempted === true && spawnAttempt.failed === true,
        attemptError: spawnAttempt.code,
      })
      let member = selection.action === managerRotation.MANAGER_SELECT_ACTIONS.assign || selection.action === managerRotation.MANAGER_SELECT_ACTIONS.fallbackReuse
        ? selection.candidate
        : undefined

      if (selection.action === managerRotation.MANAGER_SELECT_ACTIONS.queue) {
        // 早期版本 C3：票上登记的总管会话**已归档** ⇒ 不再是"等建总管"，而是
        // "原总管已归档 ⇒ 必须新建总管接管"（queuedReason=manager-archived + 独立文案；watchdog 另发
        // `manager-archived` critical 告警）。绝不唤醒/复用已归档会话，也不手改 state。
        const archivedManagerId = typeof ticket?.managerSessionId === 'string' && archivedIdSetOfAssign.has(ticket.managerSessionId)
          ? ticket.managerSessionId
          : ''
        if (archivedManagerId !== '') {
          traceWs(workspace, `manager assign: referenced manager archived ${archivedManagerId} ticket=${ticket?.id ?? '?'} ⇒ 强轮换接管（queued；不唤醒旧会话）`)
          return await queueAssignment(
            managerRotation.MANAGER_QUEUE_REASONS.archivedManager,
            managerRotation.buildManagerArchivedNotice(ticket, { managerName: wantedName, archivedSessionId: archivedManagerId }),
            { managerName: wantedName, selectionReason: 'manager-archived', attemptError: selection.attemptError },
          )
        }
        // D 强轮换：无精确名且无「真实尝试失败」信号 ⇒ 票保持 queued + 通知（文案给出该建名字；
        // 即使有健康既有候选也不静默回落）；尝试失败但无健康候选同样 queued（不得 failed）。
        // R2（T-20261205-668）：同名多候选且无唯一 live ⇒ pickManagerCandidateOf 返回 manager-name-ambiguous
        // ⇒ 票保持 queued（⛔ failed、⛔ 选旧行）+ 通知含候选与 nextActions（显式 manager=<sessionId>）。
        const ambiguous = isObject(selection.ambiguous) ? selection.ambiguous : undefined
        return await queueAssignment(
          managerRotation.MANAGER_QUEUE_REASONS.spawnRequired,
          managerRotation.buildManagerSpawnRequiredNotice(ticket, {
            managerName: wantedName,
            reason: selection.reason,
            attemptError: selection.attemptError,
            ...(ambiguous === undefined
              ? {}
              : { ambiguousCandidates: ambiguous.candidates, nextActions: ambiguous.nextActions }),
          }),
          { managerName: wantedName, selectionReason: selection.reason, attemptError: selection.attemptError },
        )
      }
      if (!member || typeof member.id !== 'string' || member.id === '') {
        // 早期版本 C3：reuse 模式若票引用的总管已归档且无健康候选 ⇒ 强轮换接管（queued），不再只报 blocked/failed。
        const archivedManagerId = typeof ticket?.managerSessionId === 'string' && archivedIdSetOfAssign.has(ticket.managerSessionId)
          ? ticket.managerSessionId
          : ''
        if (archivedManagerId !== '') {
          traceWs(workspace, `manager assign: referenced manager archived ${archivedManagerId} ticket=${ticket?.id ?? '?'} (rotation=${rotation}) ⇒ 强轮换接管（queued）`)
          return await queueAssignment(
            managerRotation.MANAGER_QUEUE_REASONS.archivedManager,
            managerRotation.buildManagerArchivedNotice(ticket, { managerName: wantedName, archivedSessionId: archivedManagerId }),
            { managerName: wantedName, selectionReason: 'manager-archived' },
          )
        }
        // 早期版本 B2：reuse manager-missing 不再 failed（向后兼容旧语义终止）
        // ⇒ 票保持 queued（queuedReason=manager-spawn-required）+ nextActions（建议名/占用/建总管→注册→自动补派或重发；
        // ⛔ queued 不换名 retry）。恢复路径 = 建新总管 → chain_managers_set 注册 → 插件自动补派。
        return await queueManagerMissing({ selectionReason: 'manager-missing', wantedNameText: wantedName })
      }
      if (selection.action === managerRotation.MANAGER_SELECT_ACTIONS.fallbackReuse) {
        // D 强轮换：**仅真实创建尝试失败**才允许回落 reuse 健康既有总管（trace + 通知；⛔ 不阻断建链/派单）。
        const attemptNote = selection.attemptError !== '' ? ` attemptError=${selection.attemptError}` : ''
        traceWs(workspace, `manager rotation fallback reuse ${ticket?.id ?? '?'} wanted=${wantedName} actual=${member.name ?? '-'} (reason=${selection.reason}${attemptNote}; 强轮换：仅创建尝试失败允许回落)`)
        try {
          await noticeFn('needs_you', ticket ?? {}, {
            text: managerRotation.buildManagerRotationFallbackNotice(ticket, {
              managerName: wantedName,
              fallbackName: member.name ?? managerName,
              reason: selection.reason,
              attemptError: selection.attemptError,
            }),
          })
        } catch { /* notice 永不阻断 */ }
      }
      traceWs(workspace, `manager assign: candidate ${member.id} name=${member.name ?? wantedName} via=${member.via ?? '?'} channel=${member.channel} rotation=${rotation} selected=${selection.action}`)

      // 早期版本 [A]：**无面不派单**——候选 live ⇒ 投递前先补装并校验 face binding；补装仍失败 ⇒
      // 不投递、票保持 queued（不得 failed）、通知秘书。decoration 服务缺失 ⇒ 如实 trace 并退化旧行为。
      const candidateLive = (() => {
        try { return liveAgentOfFn(member.id) !== undefined } catch { return false }
      })()
      if (candidateLive === true && typeof retryFaceFn === 'function') {
        // 早期环14（N）：派单前补装经单源入口（生产接线=ensureManagerFace；测试可注入 fake）。
        // 带上票/链/工作区上下文 ⇒ 失败事件与 lead 行可归因（不泄漏到「未知工作区」）。
        const face = await retryFaceFn(member.id, {
          reason: 'pre-assign',
          workspace,
          ...(typeof ticket?.id === 'string' && ticket.id !== '' ? { ticketId: ticket.id } : {}),
          ...(typeof ticket?.chainId === 'string' && ticket.chainId !== '' ? { chainId: ticket.chainId } : {}),
        })
        if (face?.ok !== true) {
          if (face?.code === 'decoration-unavailable') {
            traceWs(workspace, `manager assign: face retry degraded (decoration-unavailable) ⇒ 退化旧行为继续投递 ${ticket?.id ?? '?'}`)
          } else {
            return await queueAssignment(
              managerRotation.MANAGER_QUEUE_REASONS.faceUnavailable,
              managerRotation.buildManagerFaceUnavailableNotice(ticket, { managerName: member.name ?? wantedName, code: face?.code ?? 'unknown' }),
              { managerName: member.name ?? wantedName },
            )
          }
        }
      } else if (typeof retryFaceFn === 'function') {
        // 早期环14（N）：冷候选（无 live agent）⇒ 面安装由「冷唤醒 → 会话激活装饰」接管（同一唯一安装实现）；
        // 这里留一行 trace，⛔ 不静默跳过。激活侧补装失败会经 onManagerSkip 重试路径回到单源入口并可见上报。
        traceWs(workspace, `manager-face ensure deferred (cold candidate) ticket=${ticket?.id ?? '?'} -> ${member.id} reason=pre-assign（等激活补装）`)
      }

      // 早期版本 F6 环3：可选 `options.contextInjection`（总管卡 ctx 注入块；
      // 由 index.dispatchCreatedTicket 在 assign 前用 context-inject.js 单一实现构造）。旧调用无 options ⇒ 逐字不变。
      const card = teamsApi.buildManagerAssignmentCard(ticket, options)
      let delivered
      let channel = ''
      if (member.channel === 'agent-inject') {
        // 早期版本：注册表命中的总管在 subagent 树里不可按名寻址（未命名/可能非树成员）
        // ⇒ 直接走 inject 兜底通道，避免一次注定失败的 sendMessage + 噪声 trace。
        delivered = teamsApi.injectToAgent(d.ctx, member.id, card)
        channel = 'agent-inject'
      } else if (member.channel === 'subagents-cold') {
        // 早期版本 [任务单 B]：冷总管（重启后 inactive）按 Session id 冷恢复投递；sendMessage 失败再 inject 兜底。
        // 目标不可恢复（NOT_RESUMABLE/UNAUTHORIZED/不在树里/根不在线）⇒ 清注册表项 + manager-missing 指引。
        delivered = typeof teamsApi.sendToColdMember === 'function'
          ? await teamsApi.sendToColdMember(d.ctx, leadAgent, member.id, card)
          : { ok: false, code: 'cold-send-unavailable', channel: 'subagents-cold', message: 'teams.sendToColdMember 不可用' }
        if (delivered?.ok === true) {
          channel = 'subagents-cold'
        } else if (delivered?.code === 'target-unresumable') {
          // 早期版本 B2：冷总管不可恢复 ⇒ 清失效注册项 + 票**保持 queued**
          // （不再 failed）+ nextActions（建新总管 → 注册 → 自动补派/重发；⛔ queued 不换名 retry）。
          traceFn(`manager assign: cold manager ${member.id} not resumable (${delivered?.message ?? ''}) ⇒ 清注册表项 + queued(manager-missing)`)
          const cleared = await clearManagerRegistry(workspace, member.id)
          return await queueManagerMissing({
            selectionReason: 'manager-unresumable-cold',
            wantedNameText: wantedName,
            extraNote: `（冷总管 ${member.id} 不可恢复${cleared ? `，已清除失效总管注册项 ${member.id}` : ''}）`,
          })
        } else {
          traceFn(`manager assign: subagents-cold failed (${delivered?.code}); falling back to inject ${member.id}`)
          delivered = teamsApi.injectToAgent(d.ctx, member.id, card)
          channel = 'agent-inject'
        }
      } else {
        delivered = await teamsApi.sendToMember(d.ctx, leadAgent, member, card)
        channel = delivered?.ok === true && delivered?.channel === 'subagents'
          ? 'subagents'
          : (delivered?.ok === true ? 'team-message' : '')
        if (delivered?.ok !== true) {
          traceFn(`manager assign: ${delivered?.channel ?? 'send'} failed (${delivered?.code}); falling back to inject ${member.id}`)
          delivered = teamsApi.injectToAgent(d.ctx, member.id, card)
          channel = 'agent-inject'
        }
      }
      if (delivered?.ok !== true) {
        const detail = `${delivered?.code ?? 'unknown'} ${delivered?.message ?? ''}`.trim()
        return await failAssignment('manager-unreachable', `manager-unreachable: ${detail}`)
      }

      const assigned = await withStateFn(workspace, (state) => {
        const live = getTicket(state, ticket.id)
        if (!live) return { ok: false, code: 'not-found' }
        if (live.status === 'queued') transition(state, live, 'running')
        if (!Array.isArray(live.attempts)) live.attempts = []
        live.attempts.push({ n: live.attempts.length + 1, sessionId: member.id, startedAt: new Date().toISOString() })
        live.managerSessionId = member.id
        live.managerName = member.name ?? wantedName
        // 早期版本 [D]：派单成功 ⇒ 清掉 queued 原因（看板不再显示"等建总管/无面"）。
        if (live.queuedReason !== undefined) delete live.queuedReason
        if (live.queuedAt !== undefined) delete live.queuedAt
        live.updatedAt = new Date().toISOString()
        // 早期版本 [任务单 A①]：派单成功 ⇒ 同步 upsert 持久总管注册表（同一事务，避免"工单有 managerSessionId
        // 但注册表没有"的漂移；后续 tickets/chains 被归档清理也不丢总管）。
        let registry = 'unchanged'
        try {
          const upserted = managersApi.upsertManager(state, {
            sessionId: member.id,
            name: member.name ?? wantedName,
            source: 'assignment',
            updatedAt: live.updatedAt,
          })
          if (upserted?.changed === true) registry = 'upserted'
        } catch {
          registry = 'failed'
        }
        return { ok: true, registry }
      })
      traceWs(workspace, `manager assigned ${ticket.id} -> ${member.name ?? wantedName} (${member.id}) via ${channel} rotation=${rotation}${selection.action === managerRotation.MANAGER_SELECT_ACTIONS.fallbackReuse ? ' fallback-reuse' : ''}${assigned?.registry === 'upserted' ? ' (registry upserted)' : ''}`)
      if (assigned?.ok === false) {
        // 早期环1 G2：派单已投递总管但**账本回写失败**（票可能仍 queued）⇒ 同出口上报（⛔ 不把"投出去了"当成功）。
        await reportAssignFailure({
          branch: 'manager-assign-ledger-failed',
          code: isNonEmptyString(assigned.code) ? assigned.code : 'assign-failed',
          message: 'manager-assign 已投递总管，但账本回写 running/attempts 失败（票状态可能仍为 queued）',
          stateUpdated: false,
        })
      }
      return {
        ok: assigned?.ok !== false,
        code: assigned?.ok === false ? (assigned.code ?? 'assign-failed') : 'assigned',
        managerSessionId: member.id,
        managerName: member.name ?? wantedName,
        channel,
        rotation,
        fallbackReuse: selection.action === managerRotation.MANAGER_SELECT_ACTIONS.fallbackReuse,
      }
    } catch (error) {
      traceFn(`manager assign exception ${ticket?.id ?? '?'}: ${String(error)}`)
      // 早期环1 G2：**未枚举异常分支**（既有实现只 trace，派单方完全看不到失败）⇒ 同出口上报（状态未变）。
      await reportAssignFailure({
        branch: 'manager-assign-internal',
        code: 'internal',
        message: String(error),
        stateUpdated: false,
      })
      return { ok: false, code: 'internal', message: String(error) }
    }
  }
}
