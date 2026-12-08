/**
 * delivery-stats.js — 早期版本 / 0.6.38 环1 B
 *
 * **单一口径（四处同源；纯函数、零 IO、永不抛）**：
 * ```
 * done             = 读视图 status='done' 的工单行数（含环票明细；⛔ 不改父单 done 语义本身）
 * convertedParents = done 中「链父单」行数（已交接/已转化，单列，不计「已交付」）
 * delivered        = done - convertedParents（「已交付」= 真交付计数，不含链父单）
 * ```
 *
 * 链父单判定（读时归一，⛔ 不写回磁盘）：
 *  1. 任意链 parent 指针引用（`chain.parentAssignmentTicketId`/`parentTicketId`/`assignmentTicketId`…；
 * 单点复用 `ticket-identity.js#collectTaskIdentity().isChainParent`）；
 *  2. `ticket.convertedToChain.chainId` 非空（新账本转化写入 / 旧账本读视图派生）；
 *  3. **旧账本 R2 症状**：`done` 且 `result.summary` 匹配「链 <id> stopped 结束」（0.6.36 链终态
 * 兜底把 running 父单置 done 的旧路径产物；此类票也必须从交付计数排除，见 lead 环1 口径补充 3）。
 *
 * 消费方（四处同口径）：
 *  - 看板快照 `counts.delivery`（`plugin/host/board.js#buildBoardSnapshot`）；
 *  - `superagent_status.tickets.delivery`（`plugin/host/tools-main.js`）；
 *  - `plugin/client.js` 面板（读 board `counts.delivery`，单列展示已交付/已转化父单）；
 *  - 周期自检 summary（`plugin/host/watchdog-runner.js`：`delivered/convertedParents`；自检原先无
 *    done 计数，本批按四处同口径补两个计数，不改任何既有自检闸/签名语义）。
 */

import { collectTaskIdentity } from './active-tasks.js'
import { textOf, fromTicketStatus, normalizeTicket } from './status-normalize.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 旧账本链终态兜底父单 summary 形态：「链 C-… stopped 结束」。 */
const LEGACY_PARENT_SUMMARY_RE = /链\s*[A-Za-z0-9_-]+\s+stopped\s*结束/

/**
 * 是否旧账本链终态兜底父单（done + result.summary 含「链 … stopped 结束」）。
 * @param {object} ticket 原始/归一化票行
 * @returns {boolean}
 */
export function isLegacyChainTerminalParent(ticket) {
  if (!isObject(ticket)) return false
  const summary = typeof ticket.result?.summary === 'string' ? ticket.result.summary : ''
  return summary !== '' && LEGACY_PARENT_SUMMARY_RE.test(summary)
}

/**
 * 交付统计（单一口径；纯函数、永不抛）。
 *
 * @param {object} state storage.readState() 视图或原始 state
 * @returns {{done:number, delivered:number, convertedParents:number,
 *   doneRows:number, convertedBy:{parentPointer:number, convertedToChain:number, legacySummary:number},
 *   scope:string}}
 */
export function deliveryStatsOf(state) {
  const out = {
    done: 0,
    delivered: 0,
    convertedParents: 0,
    doneRows: 0,
    convertedBy: { parentPointer: 0, convertedToChain: 0, legacySummary: 0 },
    scope: 'delivered = done - convertedParents（含环票明细；链父单=已交接/已转化，单列不计交付）',
  }
  try {
    const rows = isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
    const identity = collectTaskIdentity(state)
    const doneRows = rows.filter((ticket) => fromTicketStatus(normalizeTicket(ticket).status) === 'done')
    out.doneRows = doneRows.length
    let delivered = 0
    for (const ticket of doneRows) {
      const viaParentPointer = identity.isChainParent(ticket)
      const converted = isObject(ticket.convertedToChain) && textOf(ticket.convertedToChain.chainId) !== ''
      const legacy = isLegacyChainTerminalParent(ticket)
      if (viaParentPointer || converted || legacy) {
        out.convertedParents += 1
        if (viaParentPointer) out.convertedBy.parentPointer += 1
        if (converted) out.convertedBy.convertedToChain += 1
        if (legacy) out.convertedBy.legacySummary += 1
        continue
      }
      delivered += 1
    }
    out.done = doneRows.length
    out.delivered = delivered
  } catch {
    /* fail-soft：统计失败 ⇒ 全 0（不抛、不伪造部分） */
  }
  return out
}
