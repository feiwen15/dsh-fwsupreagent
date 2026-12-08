// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 5838–6658，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { effectiveChainOwnerOf } from './chain-authority.js'
import { ascendToTopLevelAgent, userOriginSessionIdOf } from './chain-advance.js'
import { DISPATCH_RETRY_EVENT, DISPATCH_RETRY_EXHAUSTED_EVENT, DISPATCH_RETRY_MAX_ATTEMPTS, buildDispatchRetryEvent, planDispatchParentCandidates, planDispatchRetry } from './dispatch-reliability.js'
import { isNonEmptyString, isObject } from './index-helpers.js'
import { evaluateParentAttribution, liveRootCount, parentAttributionSessionIdsOf } from './parent-attribution.js'
import { liveSessionIdOf } from './per-ticket-starter.js'
import * as statusNorm from './status-normalize.js'
import * as tickets from './tickets.js'

/**
 * **链 owner（用户侧会话锚点）规划**（纯函数；`chainCreated` hook 在**同一事务**写
 * `chain.ownerSessionId`）。优先级：**目标 scope 的 leadSessionId（最高优先，A4c 单向一致性）**
 * > assignment 票 origin > 建链会话上溯的 root；已有 owner：
 *   - 无 scope lead ⇒ 不覆盖（幂等）；
 *   - 有 scope lead 且与现 owner 不同 ⇒ **自愈为 scope lead**（用户裁定「chain 只能绑定建 scope 的那个 lead」）。
 * @param {{existingOwnerSessionId?:string, scopeLeadSessionId?:string, assignmentOriginSessionId?:string, walkedSessionId?:string}} [input]
 * @returns {{ok:boolean, changed:boolean, ownerSessionId:string, source:string}}
 */
export function planChainOwnerSessionId(input = {}) {
  const i = isObject(input) ? input : {}
  const existing = statusNorm.textOf(i.existingOwnerSessionId)
  const scopeLead = statusNorm.textOf(i.scopeLeadSessionId)
  if (scopeLead !== '') {
    if (existing === scopeLead) return { ok: false, changed: false, ownerSessionId: existing, source: 'scope-lead' }
    return { ok: true, changed: true, ownerSessionId: scopeLead, source: 'scope-lead' }
  }
  if (existing !== '') return { ok: false, changed: false, ownerSessionId: existing, source: 'existing' }
  const assignmentOrigin = statusNorm.textOf(i.assignmentOriginSessionId)
  if (assignmentOrigin !== '') {
    return { ok: true, changed: true, ownerSessionId: assignmentOrigin, source: 'chain-assignment-ticket' }
  }
  const walked = statusNorm.textOf(i.walkedSessionId)
  if (walked !== '') {
    return { ok: true, changed: true, ownerSessionId: walked, source: 'chain-creator-root-walk' }
  }
  return { ok: false, changed: false, ownerSessionId: '', source: 'none' }
}

// ---------------------------------------------------------------------------
// 早期版本 B7/10：
// **idle-parent 派发回退 + 重试绝对上限 + nextAction + 单次告警**（只在 index.js 调用侧加封装；
// `host/dispatch-reliability.js` 属 A 文件，本环不改其语义，planDispatchRetry 仍是唯一算术来源）。
//
// 真机风暴（`.superagent/events.jsonl`【已核实】）： `dispatch/retry-scheduled` attempt 1–4
// （02:51:42–02:51:47Z）→ `retry-exhausted` attempt 5（02:51:49Z）→ **之后仍继续 exhausted attempt 6–19**
// （03:09:16–03:11:27Z）； exhausted attempt 5（03:09:24Z）→ attempt 6–14。
// 根因两面：①`planDispatchRetry` 无条件 priorAttempts+1（exhausted 只决定本次 scheduled，不阻止下次再 +1）；
// ②`startWorkerInner` 两个失败分支每次进入都写 dispatchRetry + 发 `dispatch/retry-*` 事件 + `reportFailure`，
// 而外部 drain 入口多（槽位释放/settle/settings/stop/显式…）⇒ 反复重入即无上限、每轮上报。
//
// 本段口径：
//  - `planCappedDispatchRetry`：`planDispatchRetry` 的**唯一入口封装**（capped 判定 + 硬 clamp + nextAction
//    + alertOnce）；`prior.exhausted===true` 或 `prior.attempts>=maxAttempts`（含脏数据 999/malformed 防御）
//    ⇒ capped：不递增、不 scheduled、不告警。
//  - `buildDispatchRetryNextAction`：耗尽可见 nextAction（回发起会话发消息 / 人工 ticket_retry）。
//  - `clearDispatchRetryOf`：显式人工 retry 的计数预算重置（仅 ticketRetried hook 使用；自动 drain 不清）。
//  - `createDispatchFailureHandler`：两个失败分支共用的**跨 drain 统一累加执行体**（事务内基于现盘票判 cap；
//    capped 轮零写/零事件/零上报；首次耗尽写 nextAction + 一次性 reportFailure）。
//  - `resolveDispatchParentFallback`：parent 回退候选（既有 4 档原样在前 + 追加班本环 2 档：账本用户侧 origin、
//    chain.ownerSessionId 前置；命中即停）。显式候选全失败 ⇒ **结构化 fail-closed**（code + nextActions；
//    R1/T-20261205-676 已删除工作区 lead / 活跃 root 兜底）。
// 恢复语义（⛔ 不是「永不恢复」）：capped 只截断**计数/排 drain/告警**，parent 解析尝试照旧保留 ⇒
// parent 恢复 live 后下一次 drain 解析成功即真派发（成功路径既有清理 dispatchRetry）；计数预算重置只允许
// ①人工 `superagent_ticket_retry`（`ticketRetried` hook → resetDispatchRetry）②派发成功。
// ⛔ 不做 B11/E9 的 ownerSessionId/候选归属校验/ambiguous（留冲突点交 lead）。
// ---------------------------------------------------------------------------

/** 耗尽 nextAction kind（回发起会话唤醒；使其 live 后下一次 drain 可解析回退 parent）。 */
const DISPATCH_NEXT_ACTION_KIND = 'wake-origin-session'

/**
 * 早期版本 B7 [E5]：**耗尽可见 nextAction**（回 origin 会话发消息 / 人工 retry；纯函数、永不抛）。
 * @param {{ticket?:object, code?:string, attempt?:number, maxAttempts?:number, originSessionId?:string,
 *   candidatesTried?:Array<{via?:string, sessionId?:string, code?:string}>, at?:string}} [input]
 * @returns {{kind:string, sessionId:string, action:string, message:string, hints:string[],
 *   originSessionId?:string, attempt?:number, maxAttempts?:number, at:string}}
 */
export function buildDispatchRetryNextAction(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const flow = isObject(ticket.flow) ? ticket.flow : {}
  const dispatchResolve = isObject(flow.dispatchResolve) ? flow.dispatchResolve : {}
  const originSessionId = statusNorm.textOf(i.originSessionId)
    || statusNorm.textOf(ticket.originSessionId)
    || statusNorm.textOf(dispatchResolve.originSessionId)
  const candidates = Array.isArray(i.candidatesTried) ? i.candidatesTried.filter(isObject) : []
  const firstCandidateSession = candidates
    .map((row) => statusNorm.textOf(row.sessionId))
    .find((value) => value !== '') ?? ''
  const sessionId = originSessionId !== '' ? originSessionId : firstCandidateSession
  const attempt = Number.isInteger(i.attempt) ? i.attempt : undefined
  const maxAttempts = Number.isInteger(i.maxAttempts) ? i.maxAttempts : undefined
  const ticketLabel = isNonEmptyString(ticket.id) ? `({id:"${ticket.id}"})` : '({id})'
  const attemptText = attempt === undefined ? '' : `（${attempt}/${maxAttempts ?? '?'}）`
  // F10 R2：归档码不再给「回原会话发消息」（归档会话发消息不会变 live），
  // 改为 handover / recoverSessionId（两者都是既有/本环新增的可执行入口）。
  if (statusNorm.textOf(i.code) === 'parent-archived') {
    return {
      kind: 'handover-or-recover-archived-parent',
      sessionId,
      action: 'superagent_handover-or-agent_cleanup-recoverSessionId',
      message: `自动重试已耗尽${attemptText}：派发父会话${sessionId === '' ? '' : `（${sessionId}）`}已归档（⛔ 发消息不会恢复）。恢复路径：① 在新会话/当前秘书会话调用 superagent_handover 把链/票接管到活跃会话；② 仍需旧会话恢复时 superagent_agent_cleanup({recoverSessionId:"${sessionId}"}) 解除归档后重试；③ 或人工 superagent_ticket_retry${ticketLabel}`,
      hints: ['superagent_handover', 'superagent_agent_cleanup(recoverSessionId)', 'superagent_ticket_retry'],
      ...(sessionId === '' ? {} : { originSessionId: sessionId }),
      ...(attempt === undefined ? {} : { attempt }),
      ...(maxAttempts === undefined ? {} : { maxAttempts }),
      at: statusNorm.textOf(i.at) || new Date().toISOString(),
    }
  }
  return {
    kind: DISPATCH_NEXT_ACTION_KIND,
    sessionId,
    action: 'send-message-to-origin-or-manual-retry',
    message: `自动重试已耗尽${attemptText}：回发起会话${sessionId === '' ? '' : `（${sessionId}）`}发一条消息使其恢复 live 后，下一次补派（drain）即可解析回退 parent 并恢复派发；或人工重试 superagent_ticket_retry${ticketLabel}`,
    hints: ['send-message-to-origin-session', 'superagent_ticket_retry'],
    ...(sessionId === '' ? {} : { originSessionId: sessionId }),
    ...(attempt === undefined ? {} : { attempt }),
    ...(maxAttempts === undefined ? {} : { maxAttempts }),
    at: statusNorm.textOf(i.at) || new Date().toISOString(),
  }
}

/**
 * 早期版本 B7 [E5]：**重试绝对上限封装**（`planDispatchRetry` 的唯一入口；纯函数、永不抛）。
 *
 * - 未耗尽：走既有 `planDispatchRetry`（保持单一算术来源）；`attempt` 再硬 clamp 到 `maxAttempts`；
 * - 首次耗尽：`exhausted=true` ⇒ `scheduled=false`、`alertOnce=true`、附 `nextAction`；
 * - 已耗尽（`prior.exhausted===true` 或脏数据 attempts≥max）⇒ `capped:true`：**不递增**、不 scheduled、
 *   `alertOnce:false`（capped 轮调用方必须零写/零事件/零上报）。
 *
 * @param {{ticket?:object, code?:string, at?:string, maxAttempts?:number, originSessionId?:string,
 *   candidatesTried?:Array<object>, nextAction?:object}} [input]
 * @returns {{capped:boolean, attempt:number, maxAttempts:number, exhausted:boolean, scheduled:boolean,
 *   alertOnce:boolean, eventKind:string|null, nextAction?:object, code:string, record:object}}
 */
export function planCappedDispatchRetry(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const flow = isObject(ticket.flow) ? ticket.flow : {}
  const prior = isObject(flow.dispatchRetry) ? flow.dispatchRetry : {}
  const at = statusNorm.textOf(i.at) || new Date().toISOString()
  const code = statusNorm.textOf(i.code) || 'dispatch-failed'
  const maxAttempts = Number.isInteger(prior.maxAttempts) && prior.maxAttempts > 0
    ? prior.maxAttempts
    : (Number.isInteger(i.maxAttempts) && i.maxAttempts > 0 ? i.maxAttempts : DISPATCH_RETRY_MAX_ATTEMPTS)
  // 脏数据防御：负数/非数 ⇒ 0；超上限（如历史 attempts=999）⇒ 按上限解释（⛔ 不让脏数据放大预算）；
  // `attempts` 字段存在但不可信（非有限数/负数）= malformed ⇒ fail-closed 按 capped（不自动重试，人工恢复）。
  const hasPriorAttempts = Object.prototype.hasOwnProperty.call(prior, 'attempts')
  const malformedPriorAttempts = hasPriorAttempts && (!Number.isFinite(prior.attempts) || prior.attempts < 0)
  const priorAttemptsRaw = Number.isFinite(prior.attempts) ? Math.max(0, Math.floor(prior.attempts)) : 0
  const clampedPriorAttempts = Math.min(priorAttemptsRaw, maxAttempts)
  const cappedPriorAttempt = malformedPriorAttempts ? maxAttempts : clampedPriorAttempts
  const nextActionOf = (attempt) => {
    if (isObject(prior.nextAction)) return prior.nextAction
    if (isObject(i.nextAction)) return i.nextAction
    return buildDispatchRetryNextAction({
      ticket,
      code,
      attempt,
      maxAttempts,
      originSessionId: i.originSessionId,
      candidatesTried: i.candidatesTried,
      at,
    })
  }
  // ① 绝对上限：exhausted 标记（含 attempts 已被旧实现抬到 >max 的账本）、malformed attempts、或 attempts
  // 已到上限 ⇒ capped（不递增、不 scheduled、不告警）。
  if (prior.exhausted === true || malformedPriorAttempts || priorAttemptsRaw >= maxAttempts) {
    return {
      capped: true,
      attempt: cappedPriorAttempt,
      maxAttempts,
      exhausted: true,
      scheduled: false,
      alertOnce: false,
      eventKind: null,
      nextAction: nextActionOf(cappedPriorAttempt),
      code,
      record: {
        ...prior,
        attempts: cappedPriorAttempt,
        maxAttempts,
        exhausted: true,
        code,
        at,
        cappedAt: statusNorm.textOf(prior.cappedAt) || at,
        lastBlockedAt: at,
      },
    }
  }
  // ② 未耗尽：既有算术（单一来源）+ 硬 clamp（防未来回归/脏数据把 attempts 顶过上限）。
  const retry = planDispatchRetry({ ticket, code, at })
  const attempt = Math.min(retry.attempt, maxAttempts)
  const exhausted = retry.exhausted === true || attempt >= maxAttempts
  const nextAction = exhausted === true ? nextActionOf(attempt) : undefined
  return {
    capped: false,
    attempt,
    maxAttempts,
    exhausted,
    scheduled: exhausted === true ? false : retry.scheduled === true,
    alertOnce: exhausted === true,
    eventKind: exhausted === true ? DISPATCH_RETRY_EXHAUSTED_EVENT : DISPATCH_RETRY_EVENT,
    ...(nextAction === undefined ? {} : { nextAction }),
    code,
    record: {
      ...retry.record,
      attempts: attempt,
      maxAttempts,
      exhausted,
      ...(nextAction === undefined ? {} : { nextAction }),
      ...(exhausted === true ? { cappedAt: at } : {}),
    },
  }
}

/**
 * 早期版本 B7 [E5]：清空 `ticket.flow.dispatchRetry`（**显式人工 retry 的计数预算重置**；纯函数、幂等）。
 * ⛔ 自动 drain 不清（否则「exhausted 后不再自动重试」失效）；派发成功路径另有既有清理
 * （startWorkerInner 成功事务 `delete live.flow.dispatchRetry`）。
 * @param {object} ticket
 * @returns {boolean} 是否真的清了字段
 */
export function clearDispatchRetryOf(ticket) {
  if (!isObject(ticket) || !isObject(ticket.flow)) return false
  if (!Object.prototype.hasOwnProperty.call(ticket.flow, 'dispatchRetry')) return false
  delete ticket.flow.dispatchRetry
  return true
}

/**
 * 早期版本 B7 [E5]（B11/E9 扩展）：派发 parent 解析**回退候选**（命中即停；依赖全注入、永不抛）。
 *
 * 候选顺序（B7 既有 4 档原样在前；B11 只在**最前**前置 owner、在**之后追加** 2 档；⛔ 不重排既有档语义）：
 *  ⓪ **chain.ownerSessionId 前置（B11/E9 §2-B 追加）**：链的用户侧会话锚点（新链 `chainCreated` 写入 /
 * 老链 lead 命中后补写一次）→ live 解析 → 上溯顶层；via=`chain-owner`（+`parentSession-walk`）。
 *  ① `dispatch-resolve-parent`：`ticket.flow.dispatchResolve.parentSessionId`（上次派发持久化 parent）
 *  ② `origin-session`：调用方 originSessionId（resume/drain 传入）
 *  ③ `ticket-origin`：票 `originSessionId`
 *  ④ `dispatch-resolve-origin`：`flow.dispatchResolve.originSessionId`
 *  ⑤ **账本用户侧 origin（B7 追加）**：`userOriginSessionIdOf`（排链工单 origin / 链 owner / 顶层链 origin /
 * 顶层票 origin；**不限于票 origin**）→ live 解析 → `ascendToTopLevelAgent` 上溯顶层；via=`user-origin:<source>`；
 *  ⑥/⑦ **已删除（R1/T-20261205-676）**：不再有工作区级 lead / 活跃 root 兜底；显式候选全失败 ⇒
 *     结构化 fail-closed（code + nextActions）。
 * @param {{workspace?:string, ticket?:object, chain?:object, tickets?:object, state?:object,
 *   originSessionId?:string, callerSessionId?:string, resolveAgent?:Function,
 *   archivedSessionIds?:()=>Iterable<string>|undefined, trace?:Function}} [input]
 * @returns {Promise<{ok:boolean, agent?:object, sessionId:string, via:string, fallbackKind:string|null,
 *   resolverSource:string|null, attribution?:string, code?:string, attributionBlocked?:boolean,
 *   candidatesTried:Array<object>}>}
 */
export async function resolveDispatchParentFallback(input = {}) {
  const d = isObject(input) ? input : {}
  const ticket = isObject(d.ticket) ? d.ticket : {}
  const workspace = typeof d.workspace === 'string' ? d.workspace : ''
  const originSessionId = statusNorm.textOf(d.originSessionId)
  const resolveAgent = typeof d.resolveAgent === 'function' ? d.resolveAgent : async () => undefined
  // 早期版本 B11/E9 [§2-B/§2-C]：live 顶层 root 计数（多 root 判定 live 口径；缺省 ⇒ 不注入 ⇒ B7 原判据不变）
  const liveRootCountFn = typeof d.liveRootCount === 'function' ? d.liveRootCount : undefined
  // F10 R2：**归档排除 + 活跃 root 兜底**（口径单一来源=宿主导出
  // `liveRootSessionsOf`（已排除 archived/账本前缀/cwd 不符）+ `workspace-registry#archivedSessionIdsOfCtx`）。
  // 缺省（未注入）⇒ 本函数行为逐字不变（⛔ 不把「不可得」当空集）。
  const archivedIdsFn = typeof d.archivedSessionIds === 'function' ? d.archivedSessionIds : undefined
  const liveRootsFn = typeof d.liveRoots === 'function' ? d.liveRoots : undefined
  let archivedSet
  try {
    const value = archivedIdsFn === undefined ? undefined : archivedIdsFn()
    archivedSet = value === undefined
      ? undefined
      : (value instanceof Set ? value : new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string') : []))
  } catch {
    archivedSet = undefined
  }
  const isArchived = (sessionId) => archivedSet !== undefined && archivedSet.has(sessionId)
  /** 本次解析是否见到「归档」证据（用于失败码 `parent-archived` + active-root 兜底触发条件）。 */
  let sawArchived = false
  // 早期版本 B11/E9 [§5.3]：调用方/注册者会话（per-ticket 强锚；P1 路径通常缺省，仅用于归属集合扩展）
  const callerSessionId = statusNorm.textOf(d.callerSessionId)
  // 现盘链快照（owner 候选 + 归属集合共用；缺 d.chain 时回退 state.chains）
  const chainOfDispatch = isObject(d.chain)
    ? d.chain
    : (isObject(d.state?.chains) && statusNorm.textOf(ticket.chainId) !== '' ? d.state.chains[statusNorm.textOf(ticket.chainId)] : undefined)
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  /** @type {Array<{via:string, sessionId:string, ok:boolean, code:string}>} */
  const candidatesTried = []
  const triedSessionIds = new Set()
  const pushAttempt = (via, sessionId, ok, code, extra) => {
    candidatesTried.push({
      via: statusNorm.textOf(via) || 'candidate',
      sessionId: statusNorm.textOf(sessionId),
      ok: ok === true,
      code: statusNorm.textOf(code) || (ok === true ? 'live' : 'unresolved'),
      ...(isObject(extra) ? extra : {}),
    })
  }
  const flow = isObject(ticket.flow) ? ticket.flow : {}
  const dispatchResolve = isObject(flow.dispatchResolve) ? flow.dispatchResolve : {}
  const persistedParentId = statusNorm.textOf(dispatchResolve.parentSessionId)
  const ticketOriginId = statusNorm.textOf(ticket.originSessionId)
  const persistedOriginId = statusNorm.textOf(dispatchResolve.originSessionId)
  const labelOfExistingCandidate = (sessionId) => {
    const id = statusNorm.textOf(sessionId)
    if (id === '') return 'parent-candidate'
    if (persistedParentId !== '' && id === persistedParentId) return 'dispatch-resolve-parent'
    if (originSessionId !== '' && id === originSessionId) return 'origin-session'
    if (ticketOriginId !== '' && id === ticketOriginId) return 'ticket-origin'
    if (persistedOriginId !== '' && id === persistedOriginId) return 'dispatch-resolve-origin'
    return 'parent-candidate'
  }
  const resolveLiveAgent = async (sessionId) => {
    try { return await resolveAgent(sessionId) } catch { return undefined }
  }
  const hitOf = (agent, via, fallbackKind, resolverSource, sessionId, attribution) => {
    const actualId = liveSessionIdOf(agent) || sessionId
    pushAttempt(via, actualId, true, 'live', attribution === undefined ? undefined : { attribution })
    return {
      ok: true,
      agent,
      sessionId: actualId,
      via,
      fallbackKind,
      resolverSource,
      ...(attribution === undefined ? {} : { attribution }),
      candidatesTried,
    }
  }
  // ⓪ 早期版本 B11/E9：**chain.ownerSessionId 前置候选**（链的用户侧会话锚点：
  // 新链由 `chainCreated` 写入 / 老链 lead 命中后补写一次）。⛔ 不改 A 文件
  //    `host/dispatch-reliability.js#planDispatchParentCandidates`，本档在 B 侧调用侧前置（live 才用）。
  const ownerCandidateId = effectiveChainOwnerOf(chainOfDispatch, d.state)
  if (ownerCandidateId !== '' && !triedSessionIds.has(ownerCandidateId)) {
    triedSessionIds.add(ownerCandidateId)
    if (isArchived(ownerCandidateId)) {
      // F8 主场景：用户归档旧 lead ⇒ owner 仍写着归档 id（DSH 侧无「改父子关系」API，只能解析兜底）。
      sawArchived = true
      pushAttempt('chain-owner', ownerCandidateId, false, 'archived')
    } else {
      const ownerAgent = await resolveLiveAgent(ownerCandidateId)
      if (isObject(ownerAgent)) {
        const walkedOwner = await ascendToTopLevelAgent({ agent: ownerAgent, resolveAgent })
        const walkedOwnerId = statusNorm.textOf(walkedOwner.sessionId)
        if (isObject(walkedOwner.agent) && walkedOwnerId !== '') {
          const walkedUp = walkedOwnerId !== ownerCandidateId
          return hitOf(
            walkedOwner.agent,
            walkedUp ? 'chain-owner+parentSession-walk' : 'chain-owner',
            'chain-owner',
            'chain-owner',
            walkedOwnerId,
          )
        }
        pushAttempt('chain-owner', ownerCandidateId, false, 'agent-unresolved')
      } else {
        pushAttempt('chain-owner', ownerCandidateId, false, 'not-live')
      }
    }
  }
  // ①–④ 既有候选（原样在前；命中即停；行为与旧实现逐字一致：不额外上溯）。
  for (const candidateSessionId of planDispatchParentCandidates({ ticket, originSessionId })) {
    const id = statusNorm.textOf(candidateSessionId)
    const via = labelOfExistingCandidate(id)
    if (id === '' || triedSessionIds.has(id)) continue
    triedSessionIds.add(id)
    if (isArchived(id)) {
      sawArchived = true
      pushAttempt(via, id, false, 'archived')
      continue
    }
    const agent = await resolveLiveAgent(id)
    if (isObject(agent)) return hitOf(agent, via, 'existing-candidate', via, id)
    pushAttempt(via, id, false, 'not-live')
  }
  // ⑤ 账本用户侧 origin（排链工单 origin / 顶层链 origin / 顶层票 origin；不限于票 origin）。
  let userOrigin = { sessionId: '', via: 'none' }
  try {
    userOrigin = userOriginSessionIdOf({
      ticket,
      chain: isObject(d.chain) ? d.chain : undefined,
      tickets: isObject(d.tickets) ? d.tickets : {},
      scopes: isObject(d.state) && Array.isArray(d.state.scopes) ? d.state.scopes : undefined,
    })
  } catch {
    userOrigin = { sessionId: '', via: 'none' }
  }
  const userOriginSessionId = statusNorm.textOf(userOrigin.sessionId)
  if (userOriginSessionId !== '') {
    const via = `user-origin:${statusNorm.textOf(userOrigin.via) || 'origin'}`
    if (isArchived(userOriginSessionId)) {
      sawArchived = true
      triedSessionIds.add(userOriginSessionId)
      pushAttempt(via, userOriginSessionId, false, 'archived')
    } else if (triedSessionIds.has(userOriginSessionId)) {
      pushAttempt(via, userOriginSessionId, false, 'duplicate-of-earlier-candidate')
    } else {
      triedSessionIds.add(userOriginSessionId)
      const agent = await resolveLiveAgent(userOriginSessionId)
      if (!isObject(agent)) {
        pushAttempt(via, userOriginSessionId, false, 'not-live')
      } else {
        const walked = await ascendToTopLevelAgent({ agent, resolveAgent })
        const walkedId = statusNorm.textOf(walked.sessionId)
        if (isObject(walked.agent) && walkedId !== '') {
          const walkedUp = walkedId !== userOriginSessionId
          return hitOf(
            walked.agent,
            walkedUp ? `${via}+parentSession-walk` : via,
            'user-origin',
            statusNorm.textOf(userOrigin.via) || 'origin',
            walkedId,
          )
        }
        pushAttempt(via, userOriginSessionId, false, 'agent-unresolved')
      }
    }
  }
  const last = candidatesTried[candidatesTried.length - 1]
  // R1（T-20261205-676）：⛔ 不再回退工作区 lead / 最近活跃 root；显式候选（⓪–⑤）全失败即 fail-closed。
  const code = sawArchived === true ? 'parent-archived' : (statusNorm.textOf(last?.code) || 'no-live-parent')
  traceFn(`dispatch parent fallback unresolved ${statusNorm.textOf(ticket.id) || '?'}: code=${code} candidates=${candidatesTried.map((row) => `${row.via}:${row.code}`).join(',')}`)
  return {
    ok: false,
    agent: undefined,
    sessionId: '',
    via: 'none',
    fallbackKind: null,
    resolverSource: null,
    code,
    attributionBlocked: false,
    candidatesTried,
    nextActions: [
      '确认链/票的显式锚点（chain.ownerSessionId / ticket.originSessionId / 排链工单 origin）对应会话在线',
      '或把链迁到目标 scope 并设置 scope.leadSessionId（superagent_handover）后重试',
      '⛔ 全局工作区 lead 已删除，不再跨会话兜底',
    ],
  }
}

/**
 * 早期版本 B7 [E5]：两个派发失败分支共用的**跨 drain 统一累加 + 单次告警执行体**（依赖全注入、永不抛）。
 *
 * 顺序（一次失败）：现盘票 cap 预判（capped ⇒ 零写/零事件/零上报）→ `withState` 事务内**再按现盘票**判 cap
 * （防并发双写把 attempts 迭代）并写 `flow.dispatchRetry`（首次耗尽另写 `nextAction`/`cappedAt` + 票
 * `queuedReason/queuedAt`）→ 审计事件（未耗尽 `dispatch/retry-scheduled` / 首次耗尽
 * `dispatch/retry-exhausted` 带 nextAction+候选链）→ **仅首次耗尽**一次 `reportFailure` →
 * 未耗尽才 `scheduleDispatchDrain`（与旧行为一致）。
 *
 * @param {object} deps `withState`(必需) / `getTicket` / `appendEvent` / `reportFailure` /
 *   `scheduleDispatchDrain` / `trace` / `now`
 * @returns {(input:{workspace:string, ticket?:object, ticketId?:string, chainId?:string, code?:string,
 *   branch?:string, originSessionId?:string, candidatesTried?:Array<object>, queuedReason?:string,
 *   flowPatch?:object, message?:string, stateUpdated?:boolean, at?:string}) => Promise<object>}
 */
export function createDispatchFailureHandler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const getTicketFn = typeof d.getTicket === 'function'
    ? d.getTicket
    : (state, ticketId) => (isObject(state) && isObject(state.tickets) ? state.tickets[ticketId] : undefined)
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const reportFailureFn = typeof d.reportFailure === 'function' ? d.reportFailure : undefined
  const scheduleDispatchDrainFn = typeof d.scheduleDispatchDrain === 'function' ? d.scheduleDispatchDrain : () => {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()

  return async function handleDispatchFailure(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = statusNorm.textOf(i.workspace)
    const ticket = isObject(i.ticket) ? i.ticket : {}
    const ticketId = statusNorm.textOf(i.ticketId) || statusNorm.textOf(ticket.id)
    if (ticketId === '' || workspace === '') return { ok: false, code: 'bad-input', capped: false, exhausted: false }
    const chainId = statusNorm.textOf(i.chainId) || statusNorm.textOf(ticket.chainId)
    const code = statusNorm.textOf(i.code) || 'dispatch-failed'
    const at = statusNorm.textOf(i.at) || nowFn()
    const candidatesTried = Array.isArray(i.candidatesTried) ? i.candidatesTried.filter(isObject) : []
    const baseNextAction = isObject(i.nextAction)
      ? i.nextAction
      : buildDispatchRetryNextAction({ ticket, code, originSessionId: i.originSessionId, candidatesTried, at })
    // ① capped 预判（现盘票快照）⇒ **零写/零事件/零上报**（只 trace；⛔ 不排 drain）。
    const pre = planCappedDispatchRetry({ ticket, code, at, nextAction: baseNextAction })
    if (pre.capped === true) {
      traceFn(`dispatch failure capped ${ticketId} code=${code} attempts=${pre.attempt}/${pre.maxAttempts}（绝对上限：不写账本/不发事件/不上报/不排 drain）`)
      return {
        ok: false,
        capped: true,
        exhausted: true,
        attempt: pre.attempt,
        maxAttempts: pre.maxAttempts,
        scheduled: false,
        alertOnce: false,
        nextAction: pre.nextAction,
        record: pre.record,
        code,
      }
    }
    // ② 事务内基于现盘票再判 cap + 写账本（防并发双写把 attempts 迭代；capped 竞态 ⇒ 不写 dispatchRetry）。
    let applied
    if (withStateFn === undefined) {
      return { ok: false, code: 'state-unavailable', capped: false, exhausted: false }
    }
    try {
      applied = await withStateFn(workspace, (state) => {
        const live = getTicketFn(state, ticketId)
        if (!isObject(live)) return { code: 'ticket-missing' }
        const cap = planCappedDispatchRetry({ ticket: live, code, at, nextAction: baseNextAction })
        if (cap.capped === true) return { code: 'capped', cap }
        const flow = isObject(live.flow) ? live.flow : {}
        live.flow = {
          ...flow,
          ...(isObject(i.flowPatch) ? i.flowPatch : {}),
          dispatchRetry: cap.record,
        }
        // 首次耗尽 + 票仍 queued ⇒ 写既有读侧可消费的 queuedReason（board 投影/tools-main 文案）。
        const queuedReason = statusNorm.textOf(i.queuedReason)
        if (cap.alertOnce === true && queuedReason !== '' && statusNorm.fromTicketStatus(live.status) === 'queued') {
          live.queuedReason = queuedReason
          live.queuedAt = at
        }
        live.updatedAt = at
        return { code: 'recorded', cap }
      })
    } catch (error) {
      traceFn(`dispatch failure record failed ${ticketId}: ${String(error)}`)
      return { ok: false, code: 'write-failed', capped: false, exhausted: false }
    }
    if (isObject(applied) && applied.code === 'ticket-missing') {
      traceFn(`dispatch failure skipped ${ticketId}: ticket-missing`)
      return { ok: false, code: 'ticket-missing', capped: false, exhausted: false }
    }
    if (isObject(applied) && applied.code === 'capped') {
      traceFn(`dispatch failure capped (in-transaction) ${ticketId} code=${code} attempts=${applied.cap?.attempt}/${applied.cap?.maxAttempts}（不写 dispatchRetry）`)
      return {
        ok: false,
        capped: true,
        exhausted: true,
        attempt: applied.cap?.attempt ?? null,
        maxAttempts: applied.cap?.maxAttempts ?? null,
        scheduled: false,
        alertOnce: false,
        nextAction: applied.cap?.nextAction ?? baseNextAction,
        record: applied.cap?.record ?? null,
        code,
      }
    }
    const cap = isObject(applied) ? applied.cap : undefined
    if (!isObject(cap)) return { ok: false, code: 'record-failed', capped: false, exhausted: false }
    // ③ 审计事件（未 capped 的失败每次一条；首次耗尽附 nextAction/候选链；⛔ 不新增事件 kind）。
    if (appendEventFn !== undefined) {
      try {
        const event = buildDispatchRetryEvent({
          ticketId,
          chainId,
          code,
          attempt: cap.attempt,
          maxAttempts: cap.maxAttempts,
          exhausted: cap.exhausted === true,
          scheduled: cap.scheduled === true,
          at,
        })
        await appendEventFn(workspace, {
          ...event,
          ...(cap.alertOnce === true && isObject(cap.nextAction) ? { nextAction: cap.nextAction } : {}),
          ...(candidatesTried.length === 0
            ? {}
            : { candidatesTried: candidatesTried.slice(0, 8).map((row) => ({ via: statusNorm.textOf(row.via), sessionId: statusNorm.textOf(row.sessionId), code: statusNorm.textOf(row.code) })) }),
        })
      } catch (error) {
        traceFn(`dispatch failure event failed ${ticketId}: ${String(error).slice(0, 160)}`)
      }
    }
    // ④ **单次告警**：仅首次耗尽一次 reportFailure（capped 轮 0 上报；未耗尽沿用旧行为由调用方传 message 决定是否上报）。
    let alerted = false
    if (cap.alertOnce === true && reportFailureFn !== undefined) {
      const candidatesText = candidatesTried.length === 0
        ? ''
        : `；候选尝试链：${candidatesTried.slice(0, 6).map((row) => `${statusNorm.textOf(row.via)}:${statusNorm.textOf(row.code)}`).join(',')}`
      const baseMessage = statusNorm.textOf(i.message) || `派发 ${ticketId} 失败（${code}）`
      try {
        await reportFailureFn({
          workspace,
          branch: statusNorm.textOf(i.branch) || 'dispatch-parent-unresolved',
          code,
          message: `${baseMessage}；自动重试已耗尽（${cap.attempt}/${cap.maxAttempts}）${candidatesText}；下一步：${isObject(cap.nextAction) ? cap.nextAction.message : '人工处理'}`,
          ticket,
          chainId: chainId === '' ? undefined : chainId,
          stateUpdated: i.stateUpdated === true,
          initiatorSessionId: statusNorm.textOf(i.originSessionId) || statusNorm.textOf(ticket.originSessionId),
        })
        alerted = true
      } catch (error) {
        traceFn(`dispatch failure report failed ${ticketId}: ${String(error).slice(0, 160)}`)
      }
    }
    // ⑤ 未耗尽 ⇒ 既有行为：排一次 drain（有界重试；⛔ exhausted 不排）。
    if (cap.scheduled === true) scheduleDispatchDrainFn(workspace)
    traceFn(`dispatch failure ${ticketId} code=${code} attempt=${cap.attempt}/${cap.maxAttempts}${cap.exhausted === true ? ' exhausted(alert-once)' : (cap.scheduled === true ? ' retry-scheduled' : '')}`)
    return {
      ok: true,
      capped: false,
      exhausted: cap.exhausted === true,
      attempt: cap.attempt,
      maxAttempts: cap.maxAttempts,
      scheduled: cap.scheduled === true,
      alertOnce: cap.alertOnce === true,
      alerted,
      nextAction: cap.nextAction,
      record: cap.record,
      // 硬验证（跨 drain 累加不漏闸）：attempt 永不超上限；exhausted 与 attempt>=上限 一致。
      hardVerified: cap.attempt <= cap.maxAttempts && (cap.exhausted === true) === (cap.attempt >= cap.maxAttempts),
      code,
    }
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.39 Ring1 A1：
// per-ticket 首环派单 **fallback 候选 + 可见失败**（早期版本真机 00:25:36.831Z/00:27:02.913Z 两次
// `per-ticket start skipped … no live parent agent`；早期版本真机 11:15:12Z 首次注册返回
// startedTicketId:null —— 派单闸门只看 `ticket.originSessionId` 是否 live，失败只有 trace/空值）。
//
// 口径：① ticket.originSessionId live（早期版本现行为；早期版本 B11/E9 在其**之前**追加 caller-session 强锚）
// ② 链 `parentAssignmentTicketId` → 排链工单 `originSessionId`（=秘书/lead）③ 复用 早期版本
// `createLeadSessionResolver`（root/lead 校验型解析，⛔ 不另造机制）④ 全失败 ⇒ 有界重试后落**可见失败**：
// 事件 `chain/worker-start-skipped` + 票/链 `wakeBlocked`（字段口径对齐 host/chain-driver.js#markWakeBlocked）。
// 早期版本 B11/11 候选链改为：
// caller-session → ticket-origin → chain.ownerSessionId → assignment-origin → lead resolver（+归属门），
// 详见 `resolvePerTicketStartParent` 文档（§5.1/§5.2/§5.3）。
// ---------------------------------------------------------------------------
