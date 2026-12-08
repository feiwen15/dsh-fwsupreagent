// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 6660–7171，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { chainOwnerResolutionOf, effectiveChainOwnerOf, scopeOfChain, ticketScopeBindingOf } from './chain-authority.js'
import { isObject } from './index-helpers.js'
import { evaluateParentAttribution, leadSessionAmbiguityOf, liveRootCount, parentAttributionSessionIdsOf } from './parent-attribution.js'
import * as statusNorm from './status-normalize.js'
import { appendEvent, withState } from './storage.js'
import { trace } from './trace.js'
import { isTopLevelAgent } from './workspace-resolvers.js'

/** 早期版本 Ring1 A1：派单 fallback 有界重试——总尝试次数（首次 + 2 次重试；⛔ 不无限重试）。 */
export const PER_TICKET_START_MAX_ATTEMPTS = 3
/** 早期版本 Ring1 A1：派单 fallback 重试间隔（ms；有界，测试可注入 schedule 不真等）。 */
export const PER_TICKET_START_RETRY_DELAY_MS = 500
/** 早期版本 Ring1 A1：派单全失败可见事件 kind（字段 ticketId/chainId/ring/candidatesTried/code/at）。 */
export const PER_TICKET_START_SKIPPED_KIND = 'chain/worker-start-skipped'

/**
 * 早期版本 B11/E9：**派发父会话不可用 ⇒ 可见失败**三落点（单一来源）：
 * ① `chain/worker-start-skipped` 事件（既有 kind，⛔ 不新增事件 kind）；② 票 `flow.wakeBlocked` +
 * 链 `wakeBlocked`（字段口径对齐 `host/chain-driver.js#markWakeBlocked`：key/at/code/target/attempts，
 * 增量 attemptCodes/candidatesTried/lastStartFailure/ring/attributionBlocked/ambiguous）；
 * ③ trace 由调用方给。per-ticket starter 与 `startWorkerInner` 的 `cross-session-parent` 共用。
 * IO 全注入、永不抛（事件/落账各自 best-effort，互不阻断）。
 * @param {{workspace:string, ticketId:string, chainId?:string, ring?:number, code:string, at?:string,
 *   attempts?:number, attemptCodes?:Array<object>, candidatesTried?:Array<object>, lastStartFailure?:object,
 *   attributionBlocked?:boolean, ambiguous?:boolean, appendEvent?:Function, withState?:Function,
 *   trace?:Function}} [input]
 * @returns {Promise<{eventEmitted:boolean, wakeBlocked:boolean, marker:object}>}
 */
export async function persistWorkerStartSkipped(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = typeof i.workspace === 'string' ? i.workspace : ''
  const ticketId = statusNorm.textOf(i.ticketId)
  if (workspace === '' || ticketId === '') {
    return { eventEmitted: false, wakeBlocked: false, marker: {} }
  }
  const chainId = statusNorm.textOf(i.chainId)
  const at = statusNorm.textOf(i.at) || new Date().toISOString()
  const code = statusNorm.textOf(i.code) || 'no-live-parent'
  const attempts = Number.isInteger(i.attempts) ? i.attempts : 0
  const attemptCodes = Array.isArray(i.attemptCodes) ? i.attemptCodes : []
  const candidatesTried = Array.isArray(i.candidatesTried) ? i.candidatesTried : []
  const ring = Number.isInteger(i.ring) ? i.ring : undefined
  const lastStartFailure = isObject(i.lastStartFailure) ? i.lastStartFailure : undefined
  const marker = {
    key: `worker-start:${ticketId}`,
    at,
    code,
    target: '',
    attempts,
    attemptCodes,
    ...(lastStartFailure === undefined ? {} : { lastStartFailure }),
    ...(i.attributionBlocked === true ? { attributionBlocked: true } : {}),
    ...(i.ambiguous === true ? { ambiguous: true } : {}),
    candidatesTried,
    ...(ring === undefined ? {} : { ring }),
  }
  let eventEmitted = false
  if (typeof i.appendEvent === 'function') {
    try {
      await i.appendEvent(workspace, {
        kind: PER_TICKET_START_SKIPPED_KIND,
        ticketId,
        chainId: chainId === '' ? null : chainId,
        ring: ring ?? null,
        candidatesTried,
        attempts,
        attemptCodes,
        ...(lastStartFailure === undefined ? {} : { lastStartFailure: { attempt: lastStartFailure.attempt, code: lastStartFailure.code } }),
        ...(i.attributionBlocked === true ? { attributionBlocked: true } : {}),
        ...(i.ambiguous === true ? { ambiguous: true } : {}),
        code,
        at,
      })
      eventEmitted = true
    } catch (error) {
      if (typeof i.trace === 'function') i.trace(`per-ticket start skipped event failed ${ticketId}: ${String(error)}`)
    }
  }
  let wakeBlocked = false
  if (typeof i.withState === 'function') {
    try {
      await i.withState(workspace, (state) => {
        const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
        if (isObject(ticket)) {
          const flow = isObject(ticket.flow) ? ticket.flow : {}
          ticket.flow = { ...flow, wakeBlocked: marker }
          ticket.updatedAt = at
        }
        const chain = chainId !== '' && isObject(state?.chains) ? state.chains[chainId] : undefined
        if (isObject(chain)) {
          chain.wakeBlocked = marker
          chain.updatedAt = at
        }
        return true
      })
      wakeBlocked = true
    } catch (error) {
      if (typeof i.trace === 'function') i.trace(`per-ticket start wake-blocked mark failed ${ticketId}: ${String(error)}`)
    }
  }
  return { eventEmitted, wakeBlocked, marker }
}

/** live Agent 的会话 id（`session.header.id` → `session.id` → `id`；读不到 ⇒ ''）。 */
export function liveSessionIdOf(agent) {
  try {
    const header = agent?.session?.header
    if (isObject(header) && typeof header.id === 'string' && header.id !== '') return header.id
    const sessionId = agent?.session?.id
    if (typeof sessionId === 'string' && sessionId !== '') return sessionId
    const id = agent?.id
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

/**
 * 早期版本 Ring1 A1  + 早期版本 B11/11：
 * per-ticket 首环派单 **parent 候选解析**（按序命中即停；纯 IO 注入，永不抛）。
 *
 * 候选链（命中即停；R1a/T-20261206-690 读序 = ownership 与因果来源分开）：
 *  ① `callerSessionId`（调用方=`superagent_chain_managers_set` 的注册者会话；**排在最前**；
 * 为空 ⇒ 跳过且**不记候选行**——保证既有 m61 断言/行为逐字不变）；
 *  ② `effectiveChainOwnerOf(chain, state)`（**ownership 唯一来源**：未归档 scope lead > `chain.ownerSessionId`；
 * 老链无字段 ⇒ 不记候选行）；
 *  ③ **链绑定但 effective owner 为空 ⇒ strict fail-closed**（D1：`owner-unresolved` + nextActions；
 *     票 origin / 排链工单 origin ⛔ 不得当 ownership 兜底，只在 `candidatesTried` 留 `accepted:false` 审计行）；
 *  ④ **无链顶层票**：`ticket.originSessionId`（因果来源 D2；可见 legacy 末档）；
 *  ⑤ 已删除（R1/T-20261205-676）：⛔ 不再回退工作区级 lead resolver（⛔ `state.leadSession` 单例）；
 *  ⑥ 全失败 ⇒ `{ok:false, code, candidatesTried, nextActions?}`（调用方落可见失败 + wakeBlocked）。
 *
 * 注：`parentAssignmentTicketId` 是 **chain** 字段；无链顶层票没有该字段 ⇒ assignment 档在
 * 「无链顶层票」分支实际不可达（R1a 起链绑定路径**不再**用 assignment origin 当 ownership 兜底）。
 * owner 补写（`ownerBackfillOf` / 成功派单后幂等补写一次）本环**行为不变**（⛔ 不改写面）：
 * 命中 caller-session（或无链顶层票的 ticket-origin）且链无 owner 时返回 `ownerBackfill`
 * （starter 成功派单后**幂等补写一次** `chain.ownerSessionId`；⛔ 不在失败/未成功时写）。
 *
 * @param {object} input
 * @param {string} [input.workspace]
 * @param {object} [input.ticket] 当前环票
 * @param {object} [input.chain] 链快照
 * @param {object} [input.tickets] 全票表（解析 assignment ticket origin）
 * @param {object} [input.state] 状态快照（显式锚点/scope lead 推导用）
 * @param {string} [input.callerSessionId] 调用方/注册者会话（§5.1；`originSessionId` 为兼容别名）
 * @param {(sessionId:string)=>Promise<object|undefined>} [input.resolveAgent] live agent 解析
 * @param {(line:string)=>void} [input.trace]
 * @returns {Promise<{ok:boolean, agent?:object, sessionId:string, via:string, attribution?:string,
 *   matchedVia?:string|null, ambiguous?:boolean, ownerBackfill?:{sessionId:string, source:string},
 *   code?:string, attributionBlocked?:boolean, candidatesTried:Array<object>}>}
 */
export async function resolvePerTicketStartParent(input = {}) {
  const d = isObject(input) ? input : {}
  const ticket = isObject(d.ticket) ? d.ticket : {}
  const chain = isObject(d.chain) ? d.chain : undefined
  const tickets = isObject(d.tickets) ? d.tickets : {}
  const workspace = typeof d.workspace === 'string' ? d.workspace : ''
  const state = isObject(d.state) ? d.state : undefined
  const resolveAgent = typeof d.resolveAgent === 'function' ? d.resolveAgent : async () => undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const textOfValue = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')
  // §5.1：调用方/注册者会话（`originSessionId` 为兼容别名；语义=本次 chain_managers_set 的调用方会话）。
  const callerSessionId = textOfValue(d.callerSessionId) || textOfValue(d.originSessionId)
  /** @type {Array<{via:string, sessionId:string, ok:boolean, code:string}>} */
  const candidatesTried = []
  const tryCandidate = async (via, sessionId) => {
    const id = textOfValue(sessionId)
    if (id === '') {
      candidatesTried.push({ via, sessionId: '', ok: false, code: 'no-session-id' })
      return undefined
    }
    let agent
    try { agent = await resolveAgent(id) } catch { agent = undefined }
    if (!isObject(agent)) {
      candidatesTried.push({ via, sessionId: id, ok: false, code: 'not-live' })
      return undefined
    }
    const actualId = liveSessionIdOf(agent) || id
    candidatesTried.push({ via, sessionId: actualId, ok: true, code: 'live' })
    return { ok: true, agent, sessionId: actualId, via, candidatesTried }
  }
  // owner 补写规划（§5.2：仅链无 owner、命中可信用户侧锚点、且命中的是**顶层**会话时才补写；
  // ⛔ 不把总管/子会话写成 owner）。幂等由 starter 的 withState 事务二次确认。
  const ownerBackfillOf = (hit, source) => {
    if (effectiveChainOwnerOf(chain, state) !== '') return undefined
    if (!isObject(hit?.agent) || isTopLevelAgent(hit.agent) !== true) return undefined
    const sessionId = textOfValue(hit?.sessionId)
    if (sessionId === '') return undefined
    return { sessionId, source }
  }
  const attributionScope = parentAttributionSessionIdsOf({ ticket, chain, tickets, scopes: isObject(state) ? state.scopes : undefined, callerSessionId })
  // ① caller-session（§5.1 **最前**；为空 ⇒ 跳过且不记候选行，既有 m61 行为逐字不变）
  if (callerSessionId !== '') {
    const callerHit = await tryCandidate('caller-session', callerSessionId)
    if (callerHit !== undefined) {
      const ownerBackfill = ownerBackfillOf(callerHit, 'caller-session')
      return { ...callerHit, ...(ownerBackfill === undefined ? {} : { ownerBackfill }) }
    }
  }
  // ② 链上下文：effective owner（未归档 scope lead > chain.ownerSessionId）= ownership 唯一来源（R1a/D1）。
  const chainBound = isObject(chain) || textOfValue(ticket.chainId) !== ''
  if (chainBound) {
    let ownerFailureCode = 'owner-unresolved'
    const resolution = chainOwnerResolutionOf(chain, state)
    const ambiguous = resolution.ambiguous === true
    if (ambiguous) {
      // R1b-1 A：多未归档 scope 指向不同 lead ⇒ 不猜；先留审计行，再按既有 effective owner 回落。
      candidatesTried.push({
        via: 'chain-scope-bind',
        sessionId: '',
        ok: false,
        code: 'scope-bind-ambiguous',
        scopeIds: resolution.scopeIds,
        leads: resolution.leads,
      })
    }
    const ownerSessionId = resolution.ownerSessionId
    if (ownerSessionId !== '') {
      const ownerHit = await tryCandidate('chain-owner', ownerSessionId)
      if (ownerHit !== undefined) {
        return {
          ...ownerHit,
          ...(ambiguous ? { ownerAmbiguous: true, ambiguousScopeLeads: resolution.leads } : {}),
        }
      }
      ownerFailureCode = textOfValue(candidatesTried[candidatesTried.length - 1]?.code) || 'not-live'
    } else {
      candidatesTried.push({ via: 'chain-owner', sessionId: '', ok: false, code: 'owner-unresolved' })
    }
    // D1：链绑定上下文 ⛔ 回落票 origin / 排链工单 origin（只留 accepted:false 审计行，可见不静默）。
    const blockedOrigin = textOfValue(ticket.originSessionId)
    if (blockedOrigin !== '') {
      candidatesTried.push({ via: 'ticket-origin', sessionId: blockedOrigin, ok: false, code: 'chain-bound-no-origin-fallback' })
    }
    const blockedAssignmentId = textOfValue(chain?.parentAssignmentTicketId)
    if (blockedAssignmentId !== '') {
      const blockedAssignment = isObject(tickets[blockedAssignmentId]) ? tickets[blockedAssignmentId] : undefined
      candidatesTried.push({
        via: 'chain-assignment-ticket-origin',
        sessionId: textOfValue(blockedAssignment?.originSessionId),
        ok: false,
        code: 'chain-bound-no-origin-fallback',
      })
    }
    traceFn(`per-ticket start parent blocked ${String(ticket.id ?? '?')}: code=${ownerFailureCode} candidates=${candidatesTried.map((row) => `${row.via}:${row.code}`).join(',')}`)
    return {
      ok: false,
      code: ownerFailureCode,
      sessionId: '',
      via: 'none',
      candidatesTried,
      nextActions: [
        ...(ambiguous
          ? ['同一链被多个未归档 scope 指向不同 lead：先解绑/归档冲突 scope，或补 chain.ownerSessionId（歧义时不猜某个 scope lead）']
          : []),
        '用 superagent_handover 设置该链所属未归档 scope 的 leadSessionId（或 superagent_scope_create 新建 scope 时自动写 lead）后重试',
        '无 scope 老链可补 chain.ownerSessionId；⛔ 链绑定上下文不再用票 origin / 排链工单 origin 当 ownership 兜底（D1）',
        '调用方也可显式传 callerSessionId（注册环总管的会话）作为派单 parent',
      ],
    }
  }
  // ③ 无链顶层票：先 scope 归属（item 反投影 > ticket.scopeId 快照），再票 origin（D2 因果末档）。
  const scopeBinding = ticketScopeBindingOf(state, ticket)
  if (scopeBinding.ok === true) {
    if (scopeBinding.snapshotStale === true) {
      candidatesTried.push({ via: 'ticket-scope', sessionId: '', ok: false, code: 'snapshot-stale', scopeId: scopeBinding.scopeId })
    }
    const scopeHit = await tryCandidate('ticket-scope', scopeBinding.leadSessionId)
    if (scopeHit !== undefined) return scopeHit
  } else {
    candidatesTried.push({
      via: 'ticket-scope',
      sessionId: '',
      ok: false,
      code: scopeBinding.code ?? 'scope-missing',
      ...(scopeBinding.scopeIds.length === 0 ? {} : { scopeIds: scopeBinding.scopeIds }),
      ...(scopeBinding.leads.length === 0 ? {} : { leads: scopeBinding.leads }),
    })
  }
  const originHit = await tryCandidate('ticket-origin', ticket.originSessionId)
  if (originHit !== undefined) {
    const ownerBackfill = ownerBackfillOf(originHit, 'ticket-origin')
    return { ...originHit, ...(ownerBackfill === undefined ? {} : { ownerBackfill }) }
  }
  // ⑤ 已删除（R1/T-20261205-676）：⛔ 不再回退工作区级 lead resolver。
  const ambiguous = false
  // ⑥ 全部失败（code 取最后一个候选的失败原因，缺省 no-live-parent；供可见失败事件）
  const lastTried = candidatesTried[candidatesTried.length - 1]
  const code = textOfValue(lastTried?.code) || 'no-live-parent'
  traceFn(`per-ticket start parent unresolved ${String(ticket.id ?? '?')}: code=${code} candidates=${candidatesTried.map((row) => `${row.via}:${row.code}`).join(',')}`)
  return {
    ok: false,
    code,
    sessionId: '',
    via: 'none',
    ...(ambiguous === true ? { ambiguous: true } : {}),
    candidatesTried,
  }
}

/**
 * 早期版本 Ring1 A1：per-ticket 首环派单执行器（fallback 候选 → startWorker；全失败**可见失败**）。
 *
 * 行为：
 *  1) 直接派单时沿用现行为（`startWorker(workspace, ticket, originSessionId, parentAgent)`），候选链见
 *     `resolvePerTicketStartParent`；
 *  2) 失败 ⇒ **有界重试** `PER_TICKET_START_MAX_ATTEMPTS` 次（间隔 `PER_TICKET_START_RETRY_DELAY_MS`；
 * 生产接线注入 `host/notify-retry.js#defaultScheduleRetry` **真实等待**（setTimeout+unref，不阻进程退出），
 *     ⛔ 不再背靠背 0 等待；每次重读 state 重新解析；逐轮失败码留痕，startWorker 失败码优先；⛔ 不无限重试）；
 *  3) 重试耗尽 ⇒ ① appendEvent `chain/worker-start-skipped`（ticketId/chainId/ring/candidatesTried/code/at）
 *     ② 用与 `host/chain-driver.js#markWakeBlocked` 同字段口径写票 `flow.wakeBlocked` + `chain.wakeBlocked`
 *     `{key,at,code,target,attempts}`（+ candidatesTried 诊断增量）③ trace 固定口径。永不抛。
 *
 * @param {object} deps
 * @param {(workspace:string)=>Promise<object|undefined>} [deps.readState]
 * @param {(sessionId:string)=>Promise<object|undefined>} [deps.resolveAgent]
 * @param {(workspace:string, ticket:object, originSessionId:string, parentAgent:object)=>Promise<any>} [deps.startWorker]
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent]
 * @param {(workspace:string, mutate:Function)=>Promise<any>} [deps.withState]
 * @param {(delayMs:number)=>Promise<any>} [deps.schedule] 重试等待（生产注入 defaultScheduleRetry；测试注入同步实现）
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 * @returns {(input:{workspace:string, chainId:string, ticketId:string, ticket?:object, chain?:object,
 *   state?:object, ring?:number, maxAttempts?:number, callerSessionId?:string, originSessionId?:string}) => Promise<object>}
 */
export function createPerTicketStarter(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => undefined
  const resolveAgentFn = typeof d.resolveAgent === 'function' ? d.resolveAgent : async () => undefined
  const startWorkerFn = typeof d.startWorker === 'function' ? d.startWorker : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  // 默认 no-op 仅供单测注入同步实现；**生产接线必须显式注入真实等待**（apply 传 defaultScheduleRetry）。
  const scheduleFn = typeof d.schedule === 'function' ? d.schedule : async () => {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const defaultMaxAttempts = Number.isInteger(d.maxAttempts) && d.maxAttempts > 0 ? d.maxAttempts : PER_TICKET_START_MAX_ATTEMPTS

  return async function startPerTicketWorker(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace : ''
    const chainId = typeof i.chainId === 'string' ? i.chainId : ''
    const ticketId = typeof i.ticketId === 'string' ? i.ticketId : ''
    const ring = Number.isInteger(i.ring) ? i.ring : undefined
    const maxAttempts = Number.isInteger(i.maxAttempts) && i.maxAttempts > 0 ? i.maxAttempts : defaultMaxAttempts
    // 早期版本 B11/E9 [§5.1]：调用方/注册者会话（`handleChainManagersSet` 显式透传
    // `originSessionId: payload.originSessionId`；缺省 ⇒ 候选跳过且行为与现盘逐字等价）。
    const callerSessionId = statusNorm.textOf(i.callerSessionId) || statusNorm.textOf(i.originSessionId)
    if (workspace === '' || ticketId === '') return { ok: false, code: 'bad-input', attempts: 0, candidatesTried: [] }
    let snapshot = isObject(i.state) ? i.state : undefined
    let last = { ok: false, code: 'no-live-parent', candidatesTried: [] }
    // [整改③｜审阅建议] 实际尝试数 + 逐轮失败码留痕；startWorker 失败码优先（不被后续轮解析失败覆盖）。
    let attemptsDone = 0
    const attemptCodes = []
    let lastStartFailure
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attemptsDone += 1
      if (attempt > 1) {
        try { await scheduleFn(PER_TICKET_START_RETRY_DELAY_MS) } catch { /* bounded wait best-effort */ }
        try { snapshot = await readStateFn(workspace) } catch { /* keep previous snapshot */ }
      }
      const ticket = isObject(snapshot?.tickets) && isObject(snapshot.tickets[ticketId])
        ? snapshot.tickets[ticketId]
        : (isObject(i.ticket) ? i.ticket : undefined)
      const chain = isObject(snapshot?.chains) && typeof chainId === 'string' && chainId !== '' && isObject(snapshot.chains[chainId])
        ? snapshot.chains[chainId]
        : (isObject(i.chain) ? i.chain : undefined)
      if (!isObject(ticket) || !isObject(chain)) {
        last = { ok: false, code: 'ticket-or-chain-missing', candidatesTried: [] }
        attemptCodes.push({ attempt, code: last.code })
        continue
      }
      const resolved = await resolvePerTicketStartParent({
        workspace,
        ticket,
        chain,
        tickets: isObject(snapshot?.tickets) ? snapshot.tickets : undefined,
        state: snapshot,
        resolveAgent: resolveAgentFn,
        ...(callerSessionId === '' ? {} : { callerSessionId }),
        trace: traceFn,
      })
      last = resolved
      if (resolved.ok === true && startWorkerFn !== undefined) {
        try {
          const started = await startWorkerFn(workspace, ticket, resolved.sessionId, resolved.agent)
          // 现行为兼容：startWorker 返回 undefined / {ok:true}（含 deferred/reused）都算派单成功
          // （startedTicketId 照旧回填）；仅显式 ok:false 视为该次失败（有界重试后可见失败）。
          if (isObject(started) && started.ok === false) {
            last = { ok: false, code: typeof started.code === 'string' ? started.code : 'start-worker-failed', candidatesTried: resolved.candidatesTried }
            lastStartFailure = { attempt, code: last.code, ...(typeof started.message === 'string' ? { message: started.message } : {}) }
            traceFn(`per-ticket start attempt ${attempt}/${maxAttempts} rejected ${ticketId}: ${last.code}`)
          } else {
            traceFn(`per-ticket start ok ${ticketId} via=${resolved.via} session=${resolved.sessionId} attempt=${attempt}`)
            // 成功派单 ⇒ 清掉本票/链上**残留的 worker-start wakeBlocked**（仅 key 精确匹配；不碰
            // chain-driver 注入类标记）——避免"已恢复仍显示阻塞"的误导（可见失败->成功可自愈）。
            const staleKey = `worker-start:${ticketId}`
            const staleTicket = isObject(ticket.flow?.wakeBlocked) && ticket.flow.wakeBlocked.key === staleKey
            const staleChain = isObject(chain.wakeBlocked) && chain.wakeBlocked.key === staleKey
            if ((staleTicket || staleChain) && typeof withStateFn === 'function') {
              try {
                await withStateFn(workspace, (state) => {
                  const atMs = nowFn()
                  const ticketRow = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
                  if (isObject(ticketRow) && isObject(ticketRow.flow?.wakeBlocked) && ticketRow.flow.wakeBlocked.key === staleKey) {
                    const flow = { ...ticketRow.flow }
                    delete flow.wakeBlocked
                    ticketRow.flow = flow
                    ticketRow.updatedAt = atMs
                  }
                  const chainRow = chainId !== '' && isObject(state?.chains) ? state.chains[chainId] : undefined
                  if (isObject(chainRow) && isObject(chainRow.wakeBlocked) && chainRow.wakeBlocked.key === staleKey) {
                    delete chainRow.wakeBlocked
                    chainRow.updatedAt = atMs
                  }
                  return true
                })
              } catch (error) {
                traceFn(`per-ticket start wake-blocked clear failed ${ticketId}: ${String(error)}`)
              }
            }
            // 早期版本 B11/E9：老链候选命中且链无 owner ⇒ **成功派单后幂等补写一次**
            // `chain.ownerSessionId`（用户侧会话锚点；⛔ 失败不写 / 已有值不覆盖 / 除本字段外不新增 state）。
            // 只接受 resolver 明确给出且命中者为顶层会话的 `ownerBackfill`（⛔ 不把总管/子会话写成 owner）。
            // A4c（T-20261205-642）：链绑定 scope ⇒ **优先按 scope lead 补写**（单向一致性）；
            // 无有效 scope lead 才用 resolver 的 ownerBackfill（⛔ 不猜、不跨 scope 抢写）。
            let ownerBackfilled = false
            let ownerBackfill = isObject(resolved.ownerBackfill) ? resolved.ownerBackfill : undefined
            if (ownerBackfill === undefined) {
              const preScope = isObject(snapshot) ? scopeOfChain(snapshot, chain) : undefined
              const preScopeLead = isObject(preScope) ? statusNorm.textOf(preScope.leadSessionId) : ''
              if (preScopeLead !== '') ownerBackfill = { sessionId: preScopeLead, source: 'scope-lead' }
            }
            if (ownerBackfill !== undefined && typeof withStateFn === 'function') {
              try {
                const wrote = await withStateFn(workspace, (state) => {
                  const chainRow = chainId !== '' && isObject(state?.chains) ? state.chains[chainId] : undefined
                  if (!isObject(chainRow)) return false
                  if (statusNorm.textOf(chainRow.ownerSessionId) !== '') return false
                  const scopeRow = scopeOfChain(state, chainRow)
                  const scopeLead = isObject(scopeRow) ? statusNorm.textOf(scopeRow.leadSessionId) : ''
                  if (scopeLead !== '') {
                    chainRow.ownerSessionId = scopeLead
                  } else {
                    chainRow.ownerSessionId = ownerBackfill.sessionId
                  }
                  chainRow.updatedAt = nowFn()
                  return true
                })
                ownerBackfilled = wrote === true
                if (ownerBackfilled === true) {
                  traceFn(`per-ticket start: chain owner backfilled ${chainId} <- ${ownerBackfill.sessionId} source=${ownerBackfill.source} (ticket=${ticketId}, via=${resolved.via})`)
                }
              } catch (error) {
                traceFn(`per-ticket start: chain owner backfill failed ${chainId}: ${String(error)}`)
              }
            }
            return {
              ok: true,
              startedTicketId: ticketId,
              via: resolved.via,
              sessionId: resolved.sessionId,
              attempts: attempt,
              candidatesTried: resolved.candidatesTried,
              wakeBlockedCleared: staleTicket || staleChain,
              ...(ownerBackfilled === true ? { ownerBackfilled: true, ownerBackfill } : {}),
              ...(isObject(resolved.ownerBackfill) && ownerBackfilled !== true ? { ownerBackfillSkipped: true } : {}),
              started,
            }
          }
        } catch (error) {
          last = { ok: false, code: 'start-worker-threw', candidatesTried: resolved.candidatesTried, message: String(error) }
          lastStartFailure = { attempt, code: 'start-worker-threw', message: String(error) }
          traceFn(`per-ticket start attempt ${attempt}/${maxAttempts} threw ${ticketId}: ${String(error)}`)
        }
      }
      attemptCodes.push({ attempt, code: typeof last?.code === 'string' && last.code !== '' ? last.code : 'unknown' })
    }
    // 全失败 ⇒ 可见失败（事件 + 票/链 wakeBlocked；口径对齐 chain-driver#markWakeBlocked）——永不抛。
    const at = nowFn()
    const resolveCode = typeof last?.code === 'string' && last.code !== '' ? last.code : 'no-live-parent'
    // [整改③] 可见 code 优先指向**真实派单失败**（startWorker 拒绝/抛错），不被后续轮解析失败码覆盖。
    const code = lastStartFailure !== undefined ? lastStartFailure.code : resolveCode
    const candidatesTried = Array.isArray(last?.candidatesTried) ? last.candidatesTried : []
    // 早期版本 B11/E9：失败三落点走**单一来源 helper**（事件 kind/字段口径与 startWorkerInner 的 P1
    // `cross-session-parent` 完全一致；⛔ 不新增事件 kind/状态字段）。
    const persisted = await persistWorkerStartSkipped({
      workspace,
      ticketId,
      chainId,
      ring,
      code,
      at,
      attempts: attemptsDone,
      attemptCodes,
      candidatesTried,
      ...(lastStartFailure === undefined ? {} : { lastStartFailure }),
      ...(last?.attributionBlocked === true ? { attributionBlocked: true } : {}),
      ...(last?.ambiguous === true ? { ambiguous: true } : {}),
      appendEvent: appendEventFn,
      withState: withStateFn,
      trace: traceFn,
    })
    const eventEmitted = persisted.eventEmitted
    const wakeBlocked = persisted.wakeBlocked
    traceFn(`per-ticket start skipped ${ticketId}: no live parent after ${attemptsDone} attempt(s) code=${code} event=${eventEmitted} wakeBlocked=${wakeBlocked}`)
    return {
      ok: false,
      code,
      attempts: attemptsDone,
      attemptCodes,
      ...(lastStartFailure === undefined ? {} : { lastStartFailure }),
      ...(last?.attributionBlocked === true ? { attributionBlocked: true } : {}),
      ...(last?.ambiguous === true ? { ambiguous: true } : {}),
      ...(Array.isArray(last?.nextActions) && last.nextActions.length > 0 ? { nextActions: [...last.nextActions] } : {}),
      candidatesTried,
      eventEmitted,
      wakeBlocked,
      startedTicketId: null,
    }
  }
}
