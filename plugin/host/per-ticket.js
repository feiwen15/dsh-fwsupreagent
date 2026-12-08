/**
 * per-ticket.js — 早期版本 / 0.6.31 Ring2 ⑲
 * 「总管重置记忆再频繁一点（链上每个任务换）…那就换总管。」
 *
 * `managerRotation='per-ticket'`：链上**每一环（任务）用独立总管**。
 *  - 链创建后：环票**全部保持 queued**（等秘书**先建第 1 环总管并注册；后续环到票前再建/注册下一环**，
 * 不 failed；早期版本 R4：旧「一次建满 N 个总管」口径已同步为惰性登记）；
 *  - 秘书用 `superagent_chain_managers_set` 注册 `chain.managers=[{ring,sessionId,name}]`（工具层校验结构，
 * 宿主层校验归属/工作区；registry `state.managers` 保留审计行）；
 *  - 当前环票在注册后补派；环结束（审阅通过+推进）后 **归档该环总管** + `manager/rotated`（含 ring/from→to），
 * 下一环用新总管并注入**状态卡**（链/账本指针/上一环结果/未决项）；链终态归档最后一个；
 *  - 缺环/未注册 ⇒ 该环票保持 queued + 通知秘书（`manager-ring-unregistered`，**不得 failed / 不得静默回落**）。
 *
 * 说明：插件**不自建 subagent**（秘书创建；见设计稿 §11.1）⇒ 本模块无真实"创建尝试"信号，
 * per-ticket 的 attemptFailed 恒 false（与 Ring1 强轮换口径一致；回落分支不可达，报告注明）。
 *
 * 约束：零 `@deepseek-ai/*` import；注入 IO；永不抛（fail-soft）。
 */
import { isPerTicketRotation, isValidAgentName, normalizeChainManagers, perTicketManagerNameOf, plannedRingTotalOf, ringIndexOfTicketOf, ringManagerOf } from './manager-rotation.js'
// 2026-12-07（authz 记录批 R4 / lead D4）：交接状态卡「授权等级 + 仍要问」解析（单源 scopes.js；fail-soft）。
import { authzLineForChainOf } from './scopes.js'
// 早期版本 / 0.6.37 环2：环推进/看板口径按统一六态归一化。
import { textOf, fromChainStatus, fromTicketStatus } from './status-normalize.js'
// 早期版本 R4-B1：既有事件追加通知四字段（单一构造点复用 notification-address 白名单实现）。
import { notificationTraceEventFieldsOf } from './notification-address.js'
// C2（授权 2026-12-02 §一 C2）：状态卡「必读」行追加实读校正要求 —— 引用 card-template 的**同源常量**（⛔ 复制文案）。
import { CARD_READ_VERIFY_REQUIREMENT } from './card-template.js'
import { deliverManagerCtxInjection, prepareRingContextInjection } from './context-inject.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 票 queued 原因（看板可读；写在 ticket.queuedReason）。 */
export const PER_TICKET_QUEUE_REASONS = Object.freeze({
  managerUnregistered: 'manager-ring-unregistered',
  managersPending: 'manager-managers-pending',
})

/**
 * L2（归档口径修正）：`d.archiveSession(sessionId)` 返回值归一。
 *
 * 兼容口径：
 * - `true` / `undefined` / `null`（旧桩：旧 JSDoc「返回是否成功」）⇒ 视为**归档成功**；
 * - `{ archived: true }`（软归档真实成功）⇒ 成功；
 * - `false` / `{ archived: false, code }`（软归档 deferred/失败）⇒ **未归档**（带可读 code）。
 * ⛔ 不把「未归档（active-deferred）」谎报为已归档；纯函数、永不抛。
 *
 * @param {unknown} value
 * @returns {{archived:boolean, code:string}}
 */
export function archiveOutcomeOf(value) {
  if (value === true || value === undefined || value === null) return { archived: true, code: '' }
  if (isObject(value)) {
    if (value.archived === true) return { archived: true, code: '' }
    return { archived: false, code: textOf(value.code) || 'not-archived' }
  }
  return { archived: false, code: 'not-archived' }
}

/**
 * 早期版本 R5：**per-ticket 环票派发门禁**判定（纯函数；dispatcher 单漏斗用）。
 *
 * 真机 N4 bug（C-031 R1 票 22:51:42 已派发 vs `managers-set` 22:52:08；C-032 R1 也靠 lead 先注册才未复现）：
 * dispatcher 只靠 `worker/alias-registered` 早派，没有「对应环总管已注册」闸。本函数给出唯一判定：
 *  - 非 per-ticket 链 ⇒ `applies:false`（per-chain/reuse 模式零行为变化）；
 *  - per-ticket 且该环 `chain.managers[ring]` **未注册/已归档** ⇒ `ok:false` + queuedReason
 *    （`managersPending` 建链待注册期 / `manager-ring-unregistered` 缺环）；
 *  - 已注册 ⇒ `ok:true`（附 managerSessionId 供状态卡/注入用）。
 * ⛔ 不写 state（queuedReason 由 dispatcher 事务侧落账）；永不抛。
 * @param {{chain?:object, rotation?:string, ticketId?:string}} [input]
 * @returns {{ok:boolean, applies:boolean, ring:number, code?:string, queuedReason?:string, managerSessionId?:string}}
 */
export function ringManagerDispatchGateOf(input = {}) {
  const i = isObject(input) ? input : {}
  const chain = isObject(i.chain) ? i.chain : undefined
  if (chain === undefined) return { ok: true, applies: false, ring: 0 }
  if (isPerTicketRotation(i.rotation) !== true) return { ok: true, applies: false, ring: 0 }
  const ring = ringIndexOfTicketOf(chain, i.ticketId)
  const manager = ringManagerOf(chain, ring)
  const registered = isObject(manager)
    && textOf(manager.sessionId).trim() !== ''
    && textOf(manager.archivedAt) === ''
  if (registered === true) return { ok: true, applies: true, ring, managerSessionId: textOf(manager.sessionId).trim() }
  const managersPending = isObject(chain.managersPending) || (Array.isArray(chain.managers) && chain.managers.length === 0)
  const queuedReason = managersPending ? PER_TICKET_QUEUE_REASONS.managersPending : PER_TICKET_QUEUE_REASONS.managerUnregistered
  return { ok: false, applies: true, ring, code: queuedReason, queuedReason }
}

/**
 * 早期版本 / 0.6.34 Ring1 A④：
 * 环「没有成功推进」时的统一 reason（`handleRingAdvance` / `onRingAdvance` 返回用）。
 * 语义：failed/interrupted/needs_you/paused（含旧 stopped 读归一）或链 paused ⇒ **不归档**当环总管、
 * 不发 `manager/rotated`、下一环不派（`startNext:false`）。
 */
export const RING_NOT_ADVANCED_REASON = 'ring-not-advanced'

/** 明确非成功的票状态（A④ guard 模式黑名单；链 paused/needs_you 另判；六态口径）。 */
const NON_SUCCESS_TICKET_STATUSES = new Set(['needs_you', 'paused'])

/**
 * 早期版本 A④：环推进资格判定（纯函数）。
 *
 * 背景（真机缺陷）：`index.advance()` 在票 failed / 链 paused 时也调 `onRingAdvance` ⇒ 旧实现**无条件**
 * 归档「当前环总管」并发 `manager/rotated`——票还要重试/审阅时总管已被退役，恢复无门（③/④）。
 *
 * 两种口径：
 *  - `strict`（生产入口 `index.handleRingAdvance` 用，「仅成功推进才归档」白名单）：
 * 链未 paused 且 `action∈{next,done}` 且 `ticket.status==='done'` 才允许归档；
 *  - `guard`（`planRingAdvance` 兜底用，兼容旧直接调用/证据不足的轮换引擎自测）：
 * 只拦**明确的**非成功证据（链 paused / 票状态在黑名单）；status 缺失（旧调用口径）不拦。
 *  - **链终态（`chainEnded=true`：chain done/stopped）豁免**：那是 C11 终态口径（各环总管归档 +
 *    `cleanup.managerRotation.rings`），属终止清理，不属的「环失败仍归档」缺陷；本项
 *    ⛔ 不改 C11 口径（任务卡硬约束）。
 *
 * @param {{chain?:object, ticket?:object, action?:string, chainEnded?:boolean, mode?:'strict'|'guard'}} [input]
 * @returns {{advance:boolean, reason:string}}
 */
export function evaluateRingAdvance(input = {}) {
  const i = isObject(input) ? input : {}
  const chain = isObject(i.chain) ? i.chain : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const mode = textOf(i.mode) === 'strict' ? 'strict' : 'guard'
  const chainStatus = isObject(i.chain) && textOf(chain.status) !== '' ? fromChainStatus(chain) : ''
  const action = textOf(i.action)
  const ticketStatus = isObject(i.ticket) && textOf(ticket.status) !== '' ? fromTicketStatus(ticket.status) : ''
  // 链终态 ⇒ C11 终止清理口径（唯一的豁免；见函数头说明）。
  if (i.chainEnded === true) return { advance: true, reason: 'chain-terminal' }
  if (chainStatus === 'paused' || chainStatus === 'needs_you') return { advance: false, reason: chainStatus === 'paused' ? 'chain-paused' : 'chain-needs-you' }
  if (mode === 'strict') {
    if (!['next', 'done'].includes(action)) return { advance: false, reason: `action-${action || 'none'}` }
    if (ticketStatus !== 'done') return { advance: false, reason: `ticket-${ticketStatus || 'unknown'}` }
    return { advance: true, reason: 'advanced' }
  }
  if (NON_SUCCESS_TICKET_STATUSES.has(ticketStatus)) return { advance: false, reason: `ticket-${ticketStatus}` }
  return { advance: true, reason: 'advanced' }
}

/**
 * 链创建后：初始化 `chain.managers` 并计算「待注册」通知（纯函数；供宿主落账后注入秘书）。
 * @param {object} chain
 * @returns {{patch:{managers:object[], managersPending:{ringCount:number, at:string}}, ringCount:number, notice:string, names:string[]}}
 */
function planChainCreatedManagers(chain, options = {}) {
  const nowIso = textOf(options?.at) || new Date().toISOString()
  const ticketIds = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
  const tasks = Array.isArray(chain?.tasks) ? chain.tasks : []
  const ringCount = Number.isInteger(options?.ringCount) && options.ringCount > 0 ? options.ringCount : Math.max(ticketIds.length, tasks.length)
  const names = []
  for (let ring = 1; ring <= Math.max(1, ringCount); ring += 1) names.push(perTicketManagerNameOf(chain, ring))
  return {
    ringCount,
    names,
    patch: { managers: Array.isArray(chain?.managers) ? chain.managers : [], managersPending: { ringCount, at: nowIso } },
  }
}

/**
 * 环推进计划（纯函数）：给定刚结束的环 + 下一环票，决定归档谁、`manager/rotated` 载荷、下一环是否可派。
 *
 * 早期版本 C11：**链终态归档各环总管并记录 ring 列表**——
 * chainEnded=true 时 `archiveSessionIds` = 所有**未归档**的环总管（不只当前环；覆盖 stop/提前终态时
 * 后续环总管未归档的泄漏），`rings` 记录 `[{ring,sessionId,name}]` 供 `chain.cleanup.managerRotation`
 * 与报告/看板使用（不再只写旧 `chain.managerSessionId`）。
 *
 * @param {object} input
 * @param {object} input.chain 链快照
 * @param {object} input.ticket 刚结束的票
 * @param {object} [input.nextTicket] 下一环票（undefined=链终态）
 * @param {boolean} [input.chainEnded]
 * @returns {{ring:number, nextRing?:number, currentManager?:object, nextManager?:object,
 *   archiveSessionId?:string, archiveSessionIds?:string[], rings?:object[], rotated?:object,
 *   startNext:boolean, reason?:string, noticeText?:string, handoff?:object}}
 */
export function planRingAdvance(input = {}) {
  const i = isObject(input) ? input : {}
  const chain = isObject(i.chain) ? i.chain : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const nextTicket = isObject(i.nextTicket) ? i.nextTicket : undefined
  const chainId = textOf(chain.id)
  const ring = ringIndexOfTicketOf(chain, ticket.id)
  const total = plannedRingTotalOf(chain)
  const currentManagerRaw = ringManagerOf(chain, ring)
  const currentManager = isObject(currentManagerRaw) && textOf(currentManagerRaw.sessionId) !== '' ? currentManagerRaw : undefined
  const nextRing = nextTicket !== undefined ? ringIndexOfTicketOf(chain, nextTicket.id) : undefined
  const nextManagerRaw = nextRing !== undefined ? ringManagerOf(chain, nextRing) : undefined
  const nextManager = isObject(nextManagerRaw) && textOf(nextManagerRaw.sessionId) !== '' && nextManagerRaw.archivedAt === undefined ? nextManagerRaw : undefined
  const plan = { ring, nextRing, currentManager, nextManager, startNext: true }
  // 早期版本 A④：兜底闸——链 paused / 票明确非成功（failed/interrupted/
  // stopped/needs_you/blocked_memory）⇒ 直接返回「未推进」，**不归档、不发 rotated、不派下一环**。
  // 生产入口（index.handleRingAdvance）另有 strict 白名单闸；本闸兼容旧直接调用口径（status 缺失不拦）。
  const verdict = evaluateRingAdvance({ chain, ticket, chainEnded: i.chainEnded === true, mode: 'guard' })
  if (verdict.advance !== true) {
    plan.startNext = false
    plan.ringNotAdvanced = true
    plan.reason = RING_NOT_ADVANCED_REASON
    plan.detail = verdict.reason
    return plan
  }
  // C11：链终态 ⇒ 归档**全部未归档**环总管（不只是当前环）；否则只归档当前环。
  const ringManagers = (() => {
    try {
      return normalizeChainManagers(chain).filter((row) => textOf(row.sessionId) !== '')
    } catch {
      return []
    }
  })()
  const ringRowOf = (row) => ({ ring: Number.isInteger(row.ring) ? row.ring : 0, sessionId: row.sessionId, name: textOf(row.name) || perTicketManagerNameOf(chain, Number.isInteger(row.ring) ? row.ring : 1) })
  if (i.chainEnded === true) {
    const pending = ringManagers.filter((row) => row.archivedAt === undefined)
    plan.archiveSessionIds = pending.map((row) => row.sessionId)
    plan.rings = pending.map(ringRowOf).sort((left, right) => left.ring - right.ring)
    plan.archiveSessionId = plan.archiveSessionIds.includes(textOf(currentManager?.sessionId))
      ? textOf(currentManager?.sessionId)
      : plan.archiveSessionIds[plan.archiveSessionIds.length - 1]
    plan.chainEnded = true
  } else if (currentManager !== undefined && currentManager.archivedAt === undefined) {
    plan.archiveSessionId = currentManager.sessionId
    plan.archiveSessionIds = [currentManager.sessionId]
    plan.rings = [ringRowOf({ ...currentManager, ring })]
  }
  // ① 环结束归档（链末环也归档；registry 行保留审计由宿主 state.managers 保证）。
  if (typeof plan.archiveSessionId === 'string' && plan.archiveSessionId !== '') {
    const targetRing = plan.chainEnded === true ? ring : (currentManager?.ring ?? ring)
    plan.rotated = {
      kind: 'manager/rotated',
      chainId,
      ring: targetRing,
      from: plan.archiveSessionId,
      to: nextManager?.sessionId ?? null,
      reason: i.chainEnded === true ? 'per-ticket-chain-end' : 'per-ticket-ring-end',
    }
  }
  if (nextTicket === undefined) return plan // 链终态：无下一环
  // ② 下一环缺注册 ⇒ 保持 queued + 通知秘书（不得 failed）。
  if (nextManager === undefined) {
    plan.startNext = false
    plan.reason = PER_TICKET_QUEUE_REASONS.managerUnregistered
    const name = perTicketManagerNameOf(chain, nextRing)
    plan.noticeText = `【per-ticket 缺环总管】链 ${chainId} 第 ${nextRing} 环（工单 ${textOf(nextTicket.id) || '?'}）未注册总管 ⇒ 该环保持 queued + 已通知秘书。请先 subagent(name="${name}") 再 superagent_chain_managers_set({chainId:"${chainId}", managers:[{ring:${nextRing}, sessionId, name:"${name}"}]}) 注册；注册后插件自动补装总管面并派单/注入状态卡。`
    plan.handoff = undefined
    return plan
  }
  // ③ 交接状态卡（环推进时注入下一环总管：链/账本指针/上一环结果/未决项）。
  const followups = Array.isArray(chain.followups) ? chain.followups.filter(isObject) : []
  const pendingFollowups = followups.filter((row) => textOf(row.status) !== 'done')
  plan.handoff = {
    chainId,
    ring: nextRing,
    total,
    nextTicketId: textOf(nextTicket.id),
    prevTicketId: textOf(ticket.id),
    prevSummary: textOf(ticket.result?.summary).slice(0, 300),
    followups: pendingFollowups.slice(0, 20),
    installGate: isObject(chain.installGate) ? chain.installGate : undefined,
  }
  return plan
}

/**
 * 生成的关联：per-ticket 轮换引擎（注入 IO；永不抛）。
 *
 * @param {object} deps
 * @param {(workspace:string)=>Promise<object>} deps.readState
 * @param {(workspace:string, mutate:(state:object)=>any)=>Promise<any>} deps.withState
 * @param {(workspace:string, event:object)=>Promise<void>} deps.appendEvent
 * @param {(sessionId:string)=>Promise<boolean|{archived:boolean, code?:string}>} deps.archiveSession 归档
 *        （L2 起=软归档结果：`true`/`undefined` 视为归档成功；`false`/`{archived:false,code}` 视为未归档——
 *        只有真实归档成功才写 `archivedAt`，deferred/失败只 trace 不写）
 * @param {(input:{sessionId:string,text:string,hintSessionId?:string})=>Promise<object>} deps.injectSession 注入/冷唤醒一个会话
 * 早期版本 A①：宿主传**可重试注入器**（host/notify-retry.js）；返回 `{ok:false,degraded:true,attempts,code}`
 *        = 重试耗尽 ⇒ 本模块调 `onNoticeDegraded`（不静默）。
 * @param {(input:{sessionId:string,text:string,hintSessionId?:string})=>Promise<object>} [deps.injectLeadSession]
 * 早期版本 R4：**lead/root 目标**（缺环通知秘书）专用注入器 = live-first
 *        （宿主 `teams.injectToAgent` → 冷回退）。缺省 ⇒ 回退 `injectSession`（旧行为/旧单测逐字不变）。
 * @param {(input:object)=>Promise<any>} [deps.onNoticeDegraded] 注入降级上报（宿主落 note/通知/事件/trace）
 * @param {(sessionId:string, options?:object)=>Promise<object>} [deps.retryManagerFace] 总管面补装
 * @param {(input:{workspace:string,point:string,key:string,text:string,targetSessionId:string,
 *   targetRole?:string,chainId?:string,ticketId?:string,store?:string})=>Promise<object>} [deps.injectOnce]
 *       环 2..N 交接 ctx 正文定向注入原语（apply-wire-4 传 `app.chainDriver.injectOnce`，键含 ring 原子去重）；
 *       缺省 ⇒ 不注入 ctx、旧卡逐字不变（旧单测/旧接线零行为变化）。
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 * @returns {{onRingAdvance:Function, registerManagers:Function, onChainCreated:Function, planRingAdvance:Function}}
 */
export function createPerTicketRotation(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const clock = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const nowIso = () => {
    try {
      const value = clock()
      return typeof value === 'string' && value !== '' ? value : new Date().toISOString()
    } catch {
      return new Date().toISOString()
    }
  }

  /**
   * 链创建后：初始化待注册 + 返回给秘书的通知（宿主导入后注入）。
   * @param {{workspace:string, chain:object, secretarySessionId?:string}} input
   * @returns {Promise<{ok:boolean, ringCount:number, notice:string, names:string[], code?:string}>}
   */
  async function onChainCreated(input = {}) {
    try {
      const workspace = textOf(input.workspace)
      const chain = isObject(input.chain) ? input.chain : {}
      const chainId = textOf(chain.id)
      if (workspace === '' || chainId === '') return { ok: false, code: 'bad-input' }
      const planned = planChainCreatedManagers(chain, { at: nowIso(), ringCount: input.ringCount })
      await d.withState(workspace, (state) => {
        const live = isObject(state?.chains) ? state.chains[chainId] : undefined
        if (isObject(live)) {
          live.managers = planned.patch.managers
          live.managersPending = planned.patch.managersPending
          live.updatedAt = nowIso()
        }
        return true
      })
      // 早期版本 R6：惰性登记文案——**先建第 1 环**；后续环到票前再建/注册下一环
      // （减少 N 个就绪空转回合；机制不变：缺环 ⇒ 票保持 queued + 通知，注册后自动补派）。
      const firstRingName = planned.names[0] ?? perTicketManagerNameOf(chain, 1)
      const notice = `【per-ticket 轮换】链 ${chainId} 已创建（${planned.ringCount} 环，每环独立总管）。**先建第 1 环总管并注册**：subagent(name="${firstRingName}") → superagent_chain_managers_set({chainId:"${chainId}", managers:[{ring:1,sessionId,name:"${firstRingName}"}]})；**后续环到票前再建/注册下一环**（不必一次建满；未注册/缺环 ⇒ 该环票保持 queued + 通知，不会 failed；注册后插件自动补派当环并注入状态卡）。建议名：${planned.names.join(' / ')}（DSH 名字限 1–32 位小写字母/数字/连字符）。
`
      return { ok: true, ringCount: planned.ringCount, notice, names: planned.names }
    } catch (error) {
      traceFn(`per-ticket onChainCreated failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * 早期版本 A①：注入降级上报（重试耗尽 ⇒ 落账/通知/事件由宿主处理）。
   * 约定：只有 `injectSession` 返回 `{ok:false, degraded:true, ...}`（= 可重试注入器重试耗尽）才上报；
   * 旧单次注入器返回的 `{ok:false}`（无 degraded 标记）保持原语义（仅 trace，不伪造降级）。
   * @returns {Promise<boolean>} 是否上报（true=已降级）
   */
  async function reportInjectDegraded(input = {}) {
    const injected = isObject(input?.injected) ? input.injected : undefined
    if (injected === undefined || injected.ok === true || injected.degraded !== true) return false
    // 早期版本 R4-B1：降级上报补通知四字段（既有事件消费方只增字段；来源=统一解析审计）。
    const traceFields = notificationTraceEventFieldsOf(
      isObject(input?.audit)
        ? input.audit
        : { targetSessionId: textOf(input?.sessionId) || null, resolvedVia: 'none', objectRefs: { chainId: textOf(input?.chainId) || null, ticketId: textOf(input?.ticketId) || null, scopeId: null } },
    )
    const payload = {
      workspace: textOf(input.workspace),
      chainId: textOf(input.chainId),
      ring: Number.isInteger(input.ring) ? input.ring : undefined,
      ticketId: textOf(input.ticketId),
      sessionId: textOf(input.sessionId),
      text: typeof input.text === 'string' ? input.text : '',
      reason: textOf(input.reason) || 'per-ticket-inject',
      code: textOf(injected.code) || 'cold-retry-exhausted',
      attempts: Number.isInteger(injected.attempts) ? injected.attempts : undefined,
      ...traceFields,
      // 早期版本 Ring1 A3：透传逐次失败码聚合（宿主 degrade 落 1 条 `cold/send-failed` 聚合事件）。
      ...(typeof injected.attemptsByCode === 'object' && injected.attemptsByCode !== null && !Array.isArray(injected.attemptsByCode)
        ? { attemptsByCode: injected.attemptsByCode }
        : {}),
    }
    if (typeof d.onNoticeDegraded === 'function') {
      try {
        await d.onNoticeDegraded(payload)
      } catch (error) {
        traceFn(`per-ticket notice degraded handler failed ${payload.chainId}: ${String(error)}`)
      }
    } else {
      traceFn(`notice cold retry degraded session=${payload.sessionId} attempts=${payload.attempts ?? '?'} code=${payload.code}`)
    }
    return true
  }

  /**
   * 环推进：归档当前环总管 + `manager/rotated` + 状态卡 / 缺环 queued。返回 `{startNext:boolean, reason?}`。
   * @param {{workspace:string, ticket:object, chain:object, nextTicket?:object, chainEnded?:boolean,
   *   secretarySessionId?:string}} input
   */
  async function onRingAdvance(input = {}) {
    try {
      const workspace = textOf(input.workspace)
      const chain = isObject(input.chain) ? input.chain : {}
      const chainId = textOf(chain.id)
      if (workspace === '' || chainId === '') return undefined
      const plan = planRingAdvance({ chain, ticket: input.ticket, nextTicket: input.nextTicket, chainEnded: input.chainEnded })
      // 早期版本 A④：未成功推进 ⇒ 不归档/不发 rotated（失败/暂停票的总管保留，供重试/审阅）。
      if (plan.ringNotAdvanced === true) {
        traceFn(`per-ticket ring advance skipped ${chainId} ring=${plan.ring}: ${plan.detail ?? plan.reason}`)
        return { startNext: false, reason: RING_NOT_ADVANCED_REASON, detail: plan.detail, ring: plan.ring }
      }
      // ① 归档当前环总管（C11：链终态归档**全部未归档**环总管；环末只归档当前环）。
      // G2b-2（概念收敛批 R4）：`rotationMode === 'per-chain'`（per-chain 动态轮换复用本引擎）⇒ **⛔ 环末归档旧总管**
      // （换人 ≠ 退役：旧总管可能仍持有在飞/并行链，由秘书/宿主管；授权 §二「⛔ 打断在飞环」）；
      // 链终态照旧走「全部未归档行」归档。per-ticket（rotationMode 缺省）逐字不变。
      const perChainMode = textOf(input.rotationMode) === 'per-chain'
      const archiveIds = perChainMode && input.chainEnded !== true
        ? []
        : (Array.isArray(plan.archiveSessionIds) && plan.archiveSessionIds.length > 0
          ? plan.archiveSessionIds
          : (typeof plan.archiveSessionId === 'string' && plan.archiveSessionId !== '' ? [plan.archiveSessionId] : []))
      const archivedNow = []
      for (const sessionId of archiveIds) {
        // L2：归档结果归一（兼容旧桩 true/undefined；软归档 {archived:false,code} ⇒ 未归档）。
        let archiveOutcome = { archived: false, code: 'not-archived' }
        try {
          archiveOutcome = archiveOutcomeOf(await d.archiveSession(sessionId))
        } catch (error) {
          archiveOutcome = { archived: false, code: 'archive-threw' }
          traceFn(`per-ticket archive failed ${sessionId}: ${String(error)}`)
        }
        if (archiveOutcome.archived === true) {
          try {
            await d.withState(workspace, (state) => {
              const live = isObject(state?.chains) ? state.chains[chainId] : undefined
              if (isObject(live) && Array.isArray(live.managers)) {
                const row = live.managers.find((item) => isObject(item) && item.sessionId === sessionId)
                if (isObject(row)) row.archivedAt = nowIso()
                live.updatedAt = nowIso()
              }
              return true
            })
          } catch (error) {
            traceFn(`per-ticket archive mark failed ${chainId}: ${String(error)}`)
          }
          archivedNow.push(sessionId)
        } else {
          // L2：「未归档（active-deferred / 归档失败）」⇒ **不写 archivedAt**（⛔ 不谎报已归档）。
          // 事件顺序/既有 rotated 语义不变（deferred 只是隐藏/延后，不构成新的失败路径）。
          traceFn(`per-ticket archive not archived ${sessionId}: code=${archiveOutcome.code}`)
        }
      }
      // 事件：非当前环（链终态剩余环）先发，当前环 rotated 最后发（保持既有「最后一条=当前环」语义）。
      const primaryArchiveId = textOf(plan.archiveSessionId)
      const secondary = archiveIds.filter((sessionId) => sessionId !== primaryArchiveId)
      const ringOfSession = new Map()
      try {
        for (const row of normalizeChainManagers(chain)) {
          const id = textOf(row?.sessionId)
          if (id !== '') ringOfSession.set(id, Number.isInteger(row.ring) ? row.ring : 0)
        }
      } catch { /* fail-soft */ }
      for (const sessionId of secondary) {
        try {
          await d.appendEvent(workspace, {
            kind: 'manager/rotated',
            chainId,
            ring: ringOfSession.get(sessionId) ?? 0,
            from: sessionId,
            to: null,
            reason: 'per-ticket-chain-end',
            at: nowIso(),
          })
        } catch { /* best-effort */ }
      }
      if (isObject(plan.rotated) && archiveIds.includes(primaryArchiveId)) {
        try { await d.appendEvent(workspace, { ...plan.rotated, at: nowIso() }) } catch { /* best-effort */ }
      }
      if (archiveIds.length > 0) {
        traceFn(`per-ticket chain ${chainId}: ring ${plan.ring} manager archived ${archiveIds.join(',')}${isObject(plan.rotated) ? ` -> ${plan.rotated.to ?? '(chain-end)'}` : ''}`)
      }
      // C11：链终态记录 ring 列表（报告/看板/归档读取，不再只写旧 managerSessionId）。
      if (input.chainEnded === true || plan.chainEnded === true) {
        try {
          await d.withState(workspace, (state) => {
            const live = isObject(state?.chains) ? state.chains[chainId] : undefined
            if (!isObject(live)) return false
            if (!isObject(live.cleanup)) live.cleanup = {}
            const rows = Array.isArray(live.managers) ? live.managers.filter(isObject) : []
            live.cleanup.managerRotation = {
              mode: 'per-ticket',
              chainEnded: true,
              rings: rows
                .map((row) => ({
                  ring: Number.isInteger(row.ring) ? row.ring : 0,
                  sessionId: textOf(row.sessionId),
                  name: textOf(row.name),
                  archived: textOf(row.archivedAt) !== '',
                  ...(textOf(row.archivedAt) === '' ? {} : { archivedAt: textOf(row.archivedAt) }),
                }))
                .filter((row) => row.sessionId !== '')
                .sort((left, right) => left.ring - right.ring),
              archivedNow,
              at: nowIso(),
            }
            live.updatedAt = nowIso()
            return true
          })
        } catch (error) {
          traceFn(`per-ticket chain-end ring list failed ${chainId}: ${String(error)}`)
        }
      }
      if (isObject(input.nextTicket) !== true) return { startNext: true, ring: plan.ring }
      // ② 缺环 ⇒ queued + 通知秘书。
      if (plan.startNext === false || plan.nextManager === undefined) {
        try {
          await d.withState(workspace, (state) => {
            const live = isObject(state?.tickets) ? state.tickets[input.nextTicket.id] : undefined
            if (isObject(live) && fromTicketStatus(live.status) === 'queued') {
              live.queuedReason = plan.reason ?? PER_TICKET_QUEUE_REASONS.managerUnregistered
              live.queuedAt = nowIso()
              live.updatedAt = nowIso()
            }
            return true
          })
        } catch { /* best-effort */ }
        if (typeof plan.noticeText === 'string' && plan.noticeText !== '') {
          const secretarySessionId = textOf(input.secretarySessionId)
          const secretaryAudit = isObject(input.secretaryAudit) ? input.secretaryAudit : undefined
          if (secretarySessionId !== '') {
            let injected
            try {
              // 早期版本 A①：走宿主的可重试注入器（缺环通知同样纳入重试/降级，不再单次静默丢）。
              // 早期版本 R4：缺环通知目标是链 secretary/lead（常为 **live root**，
              // 冷通道 `sendToColdMember` 要求 target 在 sender 的 subagent 树内 ⇒ root 必 `cold-unresolvable`）
              // ⇒ 优先走宿主 **live-first** 注入器（`injectLeadSession`，先 teams.injectToAgent、失败再冷回退）；
              // 缺该 dep（旧接线/单测）⇒ 回退 injectSession，旧行为逐字不变。
              const injectLead = typeof d.injectLeadSession === 'function' ? d.injectLeadSession : d.injectSession
              injected = await injectLead({ sessionId: secretarySessionId, text: plan.noticeText, hintSessionId: secretarySessionId })
            } catch (error) {
              traceFn(`per-ticket missing-ring notice inject failed ${chainId}: ${String(error)}`)
              injected = { ok: false, code: 'inject-threw' }
            }
            await reportInjectDegraded({
              workspace,
              chainId,
              ring: plan.nextRing,
              ticketId: textOf(input.nextTicket.id),
              sessionId: secretarySessionId,
              text: plan.noticeText,
              injected,
              reason: 'per-ticket-ring-manager-missing',
              ...(secretaryAudit === undefined ? {} : { audit: secretaryAudit }),
            })
          }
        }
        try {
          // 早期版本 R4-B1：既有 `chain/ring-manager-missing` 事件追加通知四字段
          // （targetSessionId/tracePath/objectRefs/resolvedVia；旧字段逐字不变、零新 kind）。
          const secretaryAudit = isObject(input.secretaryAudit)
            ? input.secretaryAudit
            : {
                targetSessionId: textOf(input.secretarySessionId) || null,
                tracePath: '',
                objectRefs: { chainId: chainId || null, ticketId: textOf(input.nextTicket.id) || null, scopeId: null },
                resolvedVia: 'none',
              }
          await d.appendEvent(workspace, {
            kind: 'chain/ring-manager-missing',
            chainId,
            ring: plan.nextRing,
            ticketId: textOf(input.nextTicket.id) || null,
            ...notificationTraceEventFieldsOf(secretaryAudit),
            at: nowIso(),
          })
        } catch { /* best-effort */ }
        return { startNext: false, reason: plan.reason ?? PER_TICKET_QUEUE_REASONS.managerUnregistered, ring: plan.nextRing }
      }
      // ③ 状态卡 + 总管面补装。
      let injectInfo
      let ctxInjectInfo
      if (isObject(plan.handoff)) {
        // C 环（ci-ring-handoff-inject）：本环任务 `chain.tasks[ring-1].contextRefs` 优先（N2=A/E1）⇒ 唯一命中即
        // 400K 正文经**单一投递** `deliverManagerCtxInjection`（既有通知漏斗 notifyLead + driver 原语）
        // **单独**投下一环总管；卡只附一行摘要（bytes/truncated/digest/sha/指针）。多义/非 mapping/无
        // A 档 ⇒ 卡上可见 skip（reason+指针，⛔ 静默）；无任何寻址源/未注入投递依赖 ⇒ 旧卡逐字不变（零审计）。
        let ctxPrepared
        if (typeof d.injectOnce === 'function' && typeof d.notifyLead === 'function') {
          try {
            ctxPrepared = await prepareRingContextInjection({
              workspace,
              chain,
              ticket: input.nextTicket,
              ring: plan.nextRing,
              role: 'manager',
            })
          } catch (error) {
            traceFn(`per-ticket ring ctx prepare failed ${chainId}: ${String(error)}`)
            ctxPrepared = { attempted: false }
          }
          if (ctxPrepared?.attempted === true) plan.handoff.ctxInjectNote = ctxPrepared.note
        }
        // 2026-12-07（authz 记录批 R4 / lead D4）：按 chain.scopeId 绑定 item 解析「授权等级 + 仍要问」；
        // 无 readState dep / 无 item / 缺或非法 authz ⇒ 不插行（旧卡逐字不变）；fail-soft，⛔ 不阻断交接。
        if (typeof d.readState === 'function') {
          try {
            const liveState = await d.readState(workspace)
            const line = authzLineForChainOf(liveState, chain)
            if (line !== '') plan.handoff.authzLine = line
          } catch { /* fail-soft */ }
        }
        const card = buildHandoffCard(plan.handoff)
        let injected
        try {
          // 早期版本 A①：状态卡注入走宿主的**可重试注入器**（300/1200/3000ms，
          // 命中即停）；重试耗尽 ⇒ 降级三落点（票 note / 通知秘书 / 结构化 trace），不再 best-effort 静默。
          injected = await d.injectSession({ sessionId: plan.nextManager.sessionId, text: card, hintSessionId: plan.nextManager.sessionId })
        } catch (error) {
          traceFn(`per-ticket handoff inject failed ${chainId}: ${String(error)}`)
          injected = { ok: false, code: 'inject-threw' }
        }
        const degraded = await reportInjectDegraded({
          workspace,
          chainId,
          ring: plan.nextRing,
          ticketId: textOf(input.nextTicket.id),
          sessionId: plan.nextManager.sessionId,
          text: card,
          injected,
          reason: 'per-ticket-ring-handoff',
        })
        injectInfo = {
          ok: isObject(injected) && injected.ok === true,
          ...(isObject(injected) && Number.isInteger(injected.attempts) ? { attempts: injected.attempts } : {}),
          ...(degraded ? { degraded: true } : {}),
        }
        // C 环：ctx 正文经**单一投递** `deliverManagerCtxInjection` 投下一环总管（键含 ring；重复注册/重试
        // 由通知漏斗的 driver 原语原子去重）；失败/跳过只审计/通知（可见 skip），⛔ 阻断状态卡/派单/推进。
        if (ctxPrepared?.attempted === true) {
          try {
            const ctxOutcome = await deliverManagerCtxInjection({
              workspace,
              chainId,
              ticketId: textOf(input.nextTicket.id),
              ring: plan.nextRing,
              target: { ok: true, sessionId: plan.nextManager.sessionId, source: 'ring-handoff', resolvedVia: 'chain-ring-manager' },
              delivery: 'ring-handoff',
              contextInject: ctxPrepared.contextInjection,
            }, { notifyLead: d.notifyLead, appendEvent: d.appendEvent, trace: traceFn })
            ctxInjectInfo = {
              ok: ctxOutcome.ok,
              skipped: ctxOutcome.skipped,
              delivered: ctxOutcome.delivered,
              deduped: ctxOutcome.deduped,
              key: ctxOutcome.key,
            }
          } catch (error) {
            traceFn(`per-ticket ring ctx deliver failed ${chainId}: ${String(error)}`)
          }
        }
      }
      if (typeof d.retryManagerFace === 'function') {
        // 早期环14（N）：环推进补装同经宿主注入的**单源入口**；带链/环/工作区上下文
        // （失败 ⇒ trace/事件/注入 lead 一行由该入口统一处理）。
        try {
          await d.retryManagerFace(plan.nextManager.sessionId, {
            reason: 'per-ticket-ring-handoff',
            workspace,
            chainId,
            ring: plan.nextRing,
          })
        } catch { /* fail-soft */ }
      }
      return { startNext: true, ring: plan.nextRing, ...(injectInfo === undefined ? {} : { inject: injectInfo }), ...(ctxInjectInfo === undefined ? {} : { ctxInject: ctxInjectInfo }) }
    } catch (error) {
      traceFn(`per-ticket onRingAdvance failed: ${String(error)}`)
      return undefined
    }
  }

  /**
   * 注册总管（工具 `superagent_chain_managers_set` 的宿主实现）。
   *
   * 双模式（按行 `scope` 区分；同一次调用不得混用）：
   *  - 逐环（默认）：写 `chain.managers[ring]` + registry 行（source:'per-ticket'）；
   *  - 全链（`scope:'chain'`）：一次写 `chain.managerSessionId/managerName/updatedAt`（接管全链所有环，含尚未创建的环），
   *    ⛔ 不写 `chain.managers[]`/`managersPending`；registry 行 source:'per-chain'；同值重复 ⇒ `changed:false` 零写零事件。
   * 校验：链存在 / ring 范围 / sessionId / 名字合法（工具层已做基础校验，此处再兜一层）。
   * 后置：registry 行（state.managers）+ 补装总管面 + 当前环票补派（queued ⇒ 返回 startedTicketId 由宿主派发）。
   * @returns {Promise<{ok:boolean, changed?:boolean, chain?:object, planned?:object[], code?:string, message?:string}>}
   */
  async function registerManagers(input = {}) {
    try {
      const workspace = textOf(input.workspace)
      const chainId = textOf(input.chainId)
      const rows = Array.isArray(input.managers) ? input.managers.filter(isObject) : []
      if (workspace === '' || chainId === '') return { ok: false, code: 'chain-managers/bad-input', message: 'workspace/chainId required' }
      if (rows.length === 0) return { ok: false, code: 'chain-managers/bad-input', message: 'managers required' }
      const loaded = await d.readState(workspace)
      const chain = isObject(loaded.chains) ? loaded.chains[chainId] : undefined
      if (!isObject(chain)) return { ok: false, code: 'chain-managers/chain-not-found', message: `链 ${chainId} 不存在` }
      const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
      // 注册校验的环上限也用**计划环数**（lazy 建票下 ticketIds 只到当前环，否则第 N 环总管注册会被误拒）。
      const plannedTotal = plannedRingTotalOf(chain) ?? ticketIds.length
      // R1（scope S-0dd99904a9 / cm-set-chain-scope）：`scope:"chain"` = per-chain 换总管入口——
      // 一次写 chain.managerSessionId/managerName 接管全链所有环（含尚未 lazy 创建的环；授权侧三源并集③的自然结果），
      // ⛔ 不写/不改 chain.managers[]、⛔ 不写 managersPending；与逐环行互斥（混合/多条 ⇒ 零写入拒绝）。
      const chainScopeRows = rows.filter((row) => row.scope === 'chain')
      if (chainScopeRows.length > 0 && (chainScopeRows.length > 1 || rows.length > 1)) {
        return { ok: false, code: 'chain-managers/mixed-scope', message: 'scope:"chain" 行最多 1 条且不得与逐环行混用（零写入）' }
      }
      let planned = []
      let written
      let eventPayload
      let currentRing
      let currentTicketId
      let currentManager
      if (chainScopeRows.length === 1) {
        const row = chainScopeRows[0]
        const sessionId = textOf(row.sessionId)
        if (sessionId === '') return { ok: false, code: 'chain-managers/bad-input', message: 'scope:"chain" 行缺 sessionId' }
        const rowName = textOf(row.name)
        if (rowName !== '' && !isValidAgentName(rowName)) {
          return { ok: false, code: 'chain-managers/invalid-name', message: `chain 行名字非法：${rowName}` }
        }
        const priorSessionId = textOf(chain.managerSessionId)
        const priorName = textOf(chain.managerName)
        const registryRow = Array.isArray(loaded.managers)
          ? loaded.managers.find((item) => isObject(item) && textOf(item.sessionId) === sessionId)
          : undefined
        // name 解析沿用既有事实来源（行 name ⇒ 同会话既有 managerName ⇒ state.managers 注册行 name）；⛔ 不造名。
        const nextName = rowName !== '' ? rowName : (priorSessionId === sessionId ? priorName : textOf(registryRow?.name))
        const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
        currentRing = cursor + 1
        const ticketIdAtCursor = ticketIds[cursor]
        currentTicketId = typeof ticketIdAtCursor === 'string' ? ticketIdAtCursor : undefined
        currentManager = { sessionId, ...(nextName === '' ? {} : { name: nextName }), ring: currentRing }
        // 幂等：同 sessionId + 同 name ⇒ ok:true, changed:false，零 state 写、零事件（也不重复补装面/状态卡）。
        if (priorSessionId === sessionId && priorName === nextName) {
          return { ok: true, changed: false, chain: JSON.parse(JSON.stringify(chain)), planned: [], currentRing, currentTicketId, currentManager }
        }
        const at = nowIso()
        written = await d.withState(workspace, (state) => {
          const live = isObject(state.chains) ? state.chains[chainId] : undefined
          if (!isObject(live)) return { ok: false, code: 'chain-managers/chain-not-found' }
          // 只写链级三字段（plan §3.1.3）；⛔ 不碰 live.managers / live.managersPending。
          live.managerSessionId = sessionId
          live.managerName = nextName
          live.updatedAt = at
          const registry = Array.isArray(state.managers) ? state.managers : []
          if (!registry.some((item) => isObject(item) && textOf(item.sessionId) === sessionId)) {
            registry.push({ sessionId, ...(nextName === '' ? {} : { name: nextName }), source: 'per-chain', addedAt: at })
          }
          state.managers = registry
          return { ok: true, chain: JSON.parse(JSON.stringify(live)) }
        })
        if (written?.ok !== true) return { ok: false, code: written?.code ?? 'chain-managers/write-failed', message: '写入 chain.managerSessionId 失败' }
        // 审计只用既有 kind（⛔ 不新增事件 kind）：chain 行 payload 带 scope/rings/managers（plan §3.1.8）。
        eventPayload = {
          chainId,
          scope: 'chain',
          rings: [],
          managers: [{ sessionId, name: nextName }],
          by: textOf(input.originSessionId) || null,
          at,
        }
      } else {
        const dedup = new Map()
        for (const row of rows) {
          const ring = Number.isInteger(row.ring) ? row.ring : Number(row.ring)
          if (!Number.isInteger(ring) || ring < 1 || ring > Math.max(1, plannedTotal)) {
            return { ok: false, code: 'chain-managers/ring-out-of-range', message: `ring=${row.ring} 超出链 ${chainId} 的环数（1–${Math.max(1, plannedTotal)}）` }
          }
          const sessionId = textOf(row.sessionId)
          if (sessionId === '') return { ok: false, code: 'chain-managers/bad-input', message: `ring=${ring} 缺 sessionId` }
          const name = textOf(row.name) !== '' ? textOf(row.name) : perTicketManagerNameOf(chain, ring)
          if (!isValidAgentName(name)) return { ok: false, code: 'chain-managers/invalid-name', message: `ring=${ring} 名字非法：${name}` }
          dedup.set(ring, { ring, sessionId, name })
        }
        planned = [...dedup.values()].sort((left, right) => left.ring - right.ring)
        const at = nowIso()
        written = await d.withState(workspace, (state) => {
          const live = isObject(state.chains) ? state.chains[chainId] : undefined
          if (!isObject(live)) return { ok: false, code: 'chain-managers/chain-not-found' }
          const byRing = new Map(normalizeChainManagers(live).map((row) => [row.ring, row]))
          for (const row of planned) byRing.set(row.ring, { ...row, registeredAt: at })
          live.managers = [...byRing.values()].sort((left, right) => left.ring - right.ring)
          live.managersPending = undefined
          live.updatedAt = at
          const registry = Array.isArray(state.managers) ? state.managers : []
          for (const row of planned) {
            if (registry.some((item) => isObject(item) && item.sessionId === row.sessionId)) continue
            registry.push({ sessionId: row.sessionId, name: row.name, source: 'per-ticket', addedAt: at })
          }
          state.managers = registry
          return { ok: true, chain: JSON.parse(JSON.stringify(live)) }
        })
        if (written?.ok !== true) return { ok: false, code: written?.code ?? 'chain-managers/write-failed', message: '写入 chain.managers 失败' }
        eventPayload = {
          chainId,
          rings: planned.map((row) => row.ring),
          managers: planned.map((row) => ({ ring: row.ring, sessionId: row.sessionId, name: row.name })),
          by: textOf(input.originSessionId) || null,
          at,
        }
        // 当前环：注入状态卡（宿主负责实际补派执行者：返回 currentTicketId 供宿主调用 startWorker）。
        const cursor = Number.isInteger(written.chain?.cursor) ? written.chain.cursor : 0
        currentRing = cursor + 1
        currentManager = ringManagerOf(written.chain, currentRing)
        const ticketIdAtCursor = ticketIds[cursor]
        currentTicketId = typeof ticketIdAtCursor === 'string' ? ticketIdAtCursor : undefined
      }
      // 唯一审计产生点（m130:241 静态锚）：逐环/全链共用一次 appendEvent，kind 不新增。
      await d.appendEvent(workspace, { kind: 'chain/managers-set', ...eventPayload })
      if (chainScopeRows.length === 1) {
        if (typeof d.retryManagerFace === 'function') {
          // 全链模式同理补装新总管面（fail-soft）；ring=当前环供上下文可读。
          try {
            await d.retryManagerFace(currentManager.sessionId, {
              reason: 'per-chain-registered',
              workspace,
              chainId,
              ring: currentRing,
            })
          } catch { /* fail-soft */ }
        }
      } else {
        for (const row of planned) {
          if (typeof d.retryManagerFace === 'function') {
            // 早期环14（N）：**chain_managers_set 注册（补装）路径**经宿主注入的单源入口；
            // 带链/环/工作区上下文（失败 ⇒ trace/事件/注入 lead 一行；冷会话 deferred，不误报失败）。
            try {
              await d.retryManagerFace(row.sessionId, {
                reason: 'per-ticket-registered',
                workspace,
                chainId,
                ring: row.ring,
              })
            } catch { /* fail-soft */ }
          }
        }
      }
      return {
        ok: true,
        ...(chainScopeRows.length === 1 ? { changed: true } : {}),
        chain: written.chain,
        planned,
        currentRing,
        currentTicketId,
        currentManager,
      }
    } catch (error) {
      traceFn(`per-ticket registerManagers failed: ${String(error)}`)
      return { ok: false, code: 'chain-managers/internal', message: error instanceof Error ? error.message : String(error) }
    }
  }

  return { onChainCreated, onRingAdvance, registerManagers, planRingAdvance }
}

/** 状态卡文本（环推进/首次接手注入下一环总管；换人不丢状态）。 */
export function buildHandoffCard(handoff = {}) {
  const h = isObject(handoff) ? handoff : {}
  const chainId = textOf(h.chainId) || '?'
  const ring = Number.isInteger(h.ring) && h.ring > 0 ? h.ring : 1
  const total = Number.isInteger(h.total) && h.total > 0 ? h.total : undefined
  const followups = Array.isArray(h.followups) ? h.followups.filter(isObject) : []
  const lines = [
    `【per-ticket 状态卡 · 链 ${chainId}】你接手第 ${ring}/${total ?? '?'} 环。`,
    `- 账本指针：${textOf(h.resultPointer) || `<workspace>/${SUPERAGENT_DIR}/state.json chains/${chainId}`}`,
    `- 上一环：${textOf(h.prevTicketId) || '（无/链首环）'}${textOf(h.prevSummary) === '' ? '' : `｜结果：${textOf(h.prevSummary)}`}`,
    `- 本环工单：${textOf(h.nextTicketId) || '（未定）'}（插件会自动派执行者；你负责审阅与放行）`,
    // 2026-12-07（authz 记录批 R4 / lead D4）：可选一行「授权等级 + 仍要问」（缺省 '' ⇒ 旧卡逐字不变）。
    ...(textOf(h.authzLine) === '' ? [] : [textOf(h.authzLine)]),
    `- 未决 followups：${followups.length} 条${followups.length > 0 ? `（${followups.slice(0, 5).map((row) => textOf(row.content).slice(0, 40)).join('；')}）` : ''}`,
    // C 环：可选一行「本环 ctx 注入摘要」（正文已 injectOnce 单独投递；缺省 '' ⇒ 旧卡逐字不变）。
    ...(textOf(h.ctxInjectNote) === '' ? [] : [textOf(h.ctxInjectNote)]),
    '- 必读：项目计划/口径/delivery/本环任务说明；审阅请用 superagent_review（链工单必须带 compliance）。你只负责本环，⛔ 不手改 state.json、不自行 spawn 子代理。',
    // C2：实读校正硬卡（同源常量 CARD_READ_VERIFY_REQUIREMENT；文件内无「必读」子串，既有子串断言不受影响）。
    `- 实读：${CARD_READ_VERIFY_REQUIREMENT}`,
  ]
  if (isObject(h.installGate) && textOf(h.installGate.state) === 'pending') {
    lines.push('- ⚠ 安装审批门处于 pending：链已暂停 awaiting-install-approval，等用户批准安装+重启后由秘书 chain_start 恢复。')
  }
  return lines.join('\n')
}
