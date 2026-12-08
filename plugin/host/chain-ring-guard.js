// 来源：[AI生成]
/**
 * plugin/host/chain-ring-guard.js — 链内当前票 stop 守卫（**单一来源**，纯读 state、零 IO、永不抛）
 *
 * 秘书调度事故补漏 A（2026-12-02 链 R1）：把「停掉任务链当前环票会冻结 cursor」变成一次明确一问。
 * R2 判据 11（秘书 2026-12-02 裁定）：守卫从 `tools/ticket.js` 私有函数**抽到 host 层可导入模块**，
 * `superagent_ticket_stop`（含 `supersededBy` 通道）与看板 `ticket.stop` action 共用本模块，
 * ⛔ 不复制实现；`tools/ticket.js` 的对外行为逐字不变（拒绝载荷形状 / 文案 / 零写盘口径全同）。
 *
 * 判据（全部命中才算「链内当前环票」，任一不命中 ⇒ 不设守卫）：
 *  ① `ticket.chainId` 非空、② `state.chains` 里该链存在、③ 链**非终态**（done/stopped/abandoned 不受守卫）、
 *  ④ `chain.ticketIds[cursor] === ticket.id`（cursor 读法统一 `Number.isInteger(chain.cursor) ? chain.cursor : 0`）、
 *  ⑤ 票本身**非终态等价**（`isTerminalEquivalentTicket`：done/abandoned，或 `needs_you` 且 reason ∈
 *     `TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS` = failed/interrupted/memory-blocked）且非 paused。
 *
 * 判定顺序是契约的一部分（R2 判据 9 锁定）：
 *  - `needs_you(needs-review)`（**非**终态等价）⇒ 命中 ①–⑤ ⇒ **拒绝**（走 `confirm:"chain-ring"` 与否）；
 *  - `needs_you(failed|interrupted|memory-blocked)` ⇒ ⑤ 不命中 ⇒ **不设守卫**，调用方照旧「只打标不改状态」。
 *
 * @returns {null | {code:string, message:string, ticketId:string, chainId:string, ring:number, guidance:string}}
 */

import { fromChainStatus, fromTicketStatus, isTerminalEquivalentTicket } from './status-normalize.js'

/** 环守卫确认口令（显式传 confirm:"chain-ring" 才允许停链内当前环票）。 */
export const CHAIN_RING_STOP_CONFIRM = 'chain-ring'

/**
 * 守卫判定（纯函数）：命中 ⇒ 返回拒绝载荷（`code:'ticket/chain-ring-guard'`）；不命中 ⇒ `null`。
 *
 * @param {object} state 账本 state（只读）
 * @param {object} ticket 目标票
 * @returns {null | {code:string, message:string, ticketId:string, chainId:string, ring:number, guidance:string}}
 */
export function chainRingStopGuardOf(state, ticket) {
  const chainId = ticket?.chainId
  if (typeof chainId !== 'string' || chainId.trim() === '') return null
  const chain = state?.chains?.[chainId]
  if (chain === null || typeof chain !== 'object' || Array.isArray(chain)) return null
  const chainStatus = fromChainStatus(chain)
  // R2：stopped 已删；终态 done/abandoned 不设守卫（旧 stopped 链读归一为 paused ⇒ 仍守卫）。
  if (chainStatus === 'done' || chainStatus === 'abandoned') return null
  const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
  const currentTicketId = Array.isArray(chain.ticketIds) ? chain.ticketIds[cursor] ?? null : null
  if (currentTicketId !== ticket.id) return null
  // R2：paused（含旧 stopped 票读归一）已无在飞 worker ⇒ 再 stop 是幂等收口，不拦（review §3-D）。
  if (fromTicketStatus(ticket.status) === 'paused') return null
  if (isTerminalEquivalentTicket(ticket)) return null
  const ring = cursor + 1
  const guidance = `本票是任务链 ${chainId} 的当前第 ${ring} 环（cursor 指向它）：停掉它会让 cursor 冻结、后续环建不出票。`
    + '恢复手段只有两条：① `superagent_ticket_retry`（重派本环，**会重跑执行者**，已达标工作量作废）；'
    + '② `superagent_chain_stop`（停整链收口）。本守卫的价值＝把一次不可逆误操作变成一次明确一问：'
    + `确实要停当前环请显式传 confirm:"${CHAIN_RING_STOP_CONFIRM}"。`
  return {
    code: 'ticket/chain-ring-guard',
    message: `ticket ${ticket.id} 是任务链 ${chainId} 的当前第 ${ring} 环（chain cursor 指向它）；`
      + `停它会卡住 cursor（后续环建不出票）。改用 superagent_ticket_retry（会重跑执行者）或 superagent_chain_stop（停整链）；`
      + `确实要停请传 confirm:"${CHAIN_RING_STOP_CONFIRM}"。`,
    ticketId: String(ticket.id),
    chainId,
    ring,
    guidance,
  }
}
