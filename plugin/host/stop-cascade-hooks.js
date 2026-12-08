/**
 * stop-cascade-hooks.js — R3（T-20261205-633）：级联停链后的 `ticketStopped` 收口**唯一入口**。
 *
 * 背景（R1 · T-20261205-629 + R2 · T-20261205-631）：
 * `chain.js#stopChain` 是**纯内存模块**（零 ctx 依赖 / 无文件 IO），只负责把 `chain.ticketIds` 内
 * 原状态 queued/paused/running/needs_you 的环票经 `tickets.transition` 级联到 stopped，并返回只读明细
 * `cascaded:[{id, from}]`（from=级联前逻辑状态）；它**不断 worker**（硬边界）。worker 收口统一复用
 * 既有 `ticketStopped` hook（`apply-wire-5.js:1029` ⇒ `workers.stop(ticket.id)` + `hideWorkerSession`，
 * 与 `superagent_ticket_stop` 同一路径）。
 *
 * 为什么要有本模块（R3 修「第二个窗口」）：
 * 停链有**两条**路径，必须同口径、⛔ 不各写一套：
 *  - 工具层 `superagent_chain_stop`（`host/tools/chain.js#chainStop`：事务提交后 fire hook）；
 *  - 面板自动收口 `host/panel-organize.js#applyRevalidationToState` 的 chain-stop 行
 *    （直调 `ctx.stopChain`，绕过工具层；事务提交后 fire hook —— 本模块就是给它接的同一个入口）。
 *
 * 判据（与 R1 完全同口径）：**只对 `cascaded[].from ∈ {running, needs_you}`** 触发——
 * queued/paused 从未起过 worker；done/stopped/abandoned 不会被级联（chain.js 侧已排除）。
 * 票快照必须从**事务内**拷贝出（事务外 ⛔ 不持有/外泄 live 账本行）。
 *
 * 本模块不写 state / 不新增事件 kind / 不改任何返回值；`fireHook` 自身永不抛（hook-state.js）。
 */
import { fireHook } from './tools/hook-state.js'

/** 需要 `ticketStopped` 收口的级联前逻辑状态（queued/paused 从未起过 worker ⇒ 不触发）。 */
export const STOP_CASCADE_HOOK_FROM = Object.freeze(['running', 'needs_you'])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 从 `stopChain` 的只读明细 `cascaded` 中取「原 running/needs_you」级联票快照。
 *
 * 判据只用 `cascaded[].from`（级联前逻辑状态）⇒ 只可能来自 `chain.ticketIds` 内本链票；
 * 快照 = 事务内 live 行的 JSON 深拷贝（调用方在 withState 事务内调用）。
 *
 * @param {object} state 事务内 live 账本
 * @param {Array<{id:string, from:string}>|undefined} cascaded `stopChain` 返回的只读明细
 * @returns {object[]} 待 fire `ticketStopped` 的票快照（顺序 = cascaded 顺序 = chain.ticketIds 顺序）
 */
export function stoppedCascadeTicketsOf(state, cascaded) {
  const stoppedTickets = []
  const ticketsMap = isObject(state) && isObject(state.tickets) ? state.tickets : {}
  for (const row of Array.isArray(cascaded) ? cascaded : []) {
    if (!isObject(row)) continue
    if (!STOP_CASCADE_HOOK_FROM.includes(row.from)) continue
    if (typeof row.id !== 'string' || !Object.hasOwn(ticketsMap, row.id)) continue
    const live = ticketsMap[row.id]
    if (!isObject(live)) continue
    stoppedTickets.push(JSON.parse(JSON.stringify(live)))
  }
  return stoppedTickets
}

/**
 * 逐票触发既有 `ticketStopped` 收口（**事务提交后**调用；按传入顺序 await）。
 *
 * @param {{workspace?:string, stoppedTickets?:object[], originSessionId?:string, agent?:unknown}} input
 * @returns {Promise<void>}
 */
export async function fireTicketStoppedHooks(input = {}) {
  const workspace = typeof input.workspace === 'string' ? input.workspace : ''
  const originSessionId = typeof input.originSessionId === 'string' ? input.originSessionId : ''
  for (const ticket of Array.isArray(input.stoppedTickets) ? input.stoppedTickets : []) {
    if (!isObject(ticket) || typeof ticket.id !== 'string' || ticket.id === '') continue
    await fireHook('ticketStopped', { workspace, ticket, originSessionId, agent: input.agent })
  }
}
