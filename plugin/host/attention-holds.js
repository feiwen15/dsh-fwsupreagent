/**
 * attention-holds.js — G4-R2a（概念收敛·状态入口统一 · 环 R2a）
 *
 * **hold 家族进 needs you 统一看板的派生单一来源（纯函数叶子）**。
 *
 * 背景（G4-R1 盘点 `g4-r1-review.md` §2）：三类 hold 全部缺席 host 聚合
 * （`needs-attention.js#needsAttentionOf` 原五源＝escalations/reviewPending/installGate/watchdog/notices）：
 *  1. **holdNextRing**（`chain.status='paused'` + `chain.pausedReason='hold-next-ring'`；总管 approve 带
 *     `holdNextRing:true` 落账，`chain.js#armHoldNextRing`）—— 只在链行文字里露头，徽标不计；
 *  2. **秘书 hold**（`state.watchdog.holds` 活跃行；`superagent_watchdog_control hold`）—— 只进
 *     `board.watchdog.holds/holdActive` 只读投影，不在聚合；
 *  3. **rotate hold**（per-chain 动态轮换；下一环票 `queued` + `queuedReason='manager-spawn-required'`；
 *     `apply-wire-4.js:455-516`/`:2125-2167`）—— 只有票面 `queuedReason`，不在聚合。
 *
 * 口径（写死，⛔ 不改）：
 *  - **只读派生**：输入 state 字典，输出 hold 行；⛔ 不写 state/账本、⛔ 不新增 state 字段/事件 kind/
 *    settings 键（材料已全在 state：`chains[].pausedReason` / `watchdog.holds` / `tickets[].queuedReason`）；
 *  - **纯函数约束**：零 IO、零副作用、不修改入参、永不抛；只 import 叶子模块
 *    （`selfcheck-quiet.js` 的 hold 判据是纯函数，`status-normalize.js#fromChainStatus/fromTicketStatus/textOf`）。
 *    ⛔ 不在此读 settings/projcache/文件（settings 判据由调用方决定并显式传 options）；
 *  - **去重口径（G4 施工清单 §4）**：同一对象（票 > 链）只算 1 个 hold——"本链 holdNextRing 等待"优先于
 *    "该链某环票 waiting"，链级 hold 归并掉其票级 hold，秘书 hold 归并掉同 id 的链路 hold；
 *    **无对象引用的行（workspace 级秘书 hold）不强行归并**（如实单列，subject 键为空串）。
 *  - **tidy 口径（G4 施工清单 §3 + 总管 E4 硬约束）**：hold-next-ring 自 2026-12-02 起**算用户待办**
 *    （等秘书 `chain_start` 放行）；`panel-tidy.js` 侧已同步改为不再把 hold-next-ring 归 `scheduled`。
 *  - **键名（E4 硬约束 · ⛔ 改前必读）**：hold 行**必须使用独立新键名**，⛔ **不得复用 `chain-paused-<chainId>`**
 *    ——后者是 client `deriveAttention` 的链暂停行键、也是 `panel-tidy.js#chainAttentionKeysOf` 的 tidy 键
 *    （`m46-dev62-ring3.test.mjs:599` 锁死）；复用它会让 hold 行被 tidy 隐藏/`tidyHidden` 扣减而**静默消失**。
 *    本批定稿键名（写进报告 §1）：
 *      · holdNextRing  ⇒ `chain-hold-next-ring-<chainId>`（按链归并）
 *      · rotate hold   ⇒ `ticket-rotate-hold-<ticketId>`（按票归并）
 *      · 秘书 hold     ⇒ `chain-hold-secretary-<chainId>` / `ticket-hold-secretary-<ticketId>`
 *                        / `workspace-hold-secretary-<holdId|workspace>`（workspace 级**也给键**，
 *                        使 `panel.tidy` 的显式 `keys` 能单独释放它；但它无对象引用 ⇒ 不参与 subject 归并）
 *    这些键**不在** `panel-tidy.js` 自动生成的候选集合里 ⇒ 只有人工 `panel.tidy keys=[…]` 才会命中扣除
 *    （正向锁：`hidden['chain-paused-<同链>']` 存在时 hold 行**仍被计入**）。
 */

import { textOf, fromChainStatus } from './status-normalize.js'
import { activeHoldsOf } from './selfcheck-quiet.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** hold 行种类（渲染/诊断可读；⛔ 不是 state 枚举值，只是本派生的标签）。 */
export const ATTENTION_HOLD_KINDS = Object.freeze({
  HOLD_NEXT_RING: 'holdNextRing',
  SECRETARY_HOLD: 'secretaryHold',
  ROTATE_HOLD: 'rotateHold',
})

/** hold-next-ring 的暂停原因（单一来源 = `status-normalize.js#HOLD_NEXT_RING_PAUSED_REASON`）。 */
const HOLD_NEXT_RING_REASON = 'hold-next-ring'
/** per-chain 动态轮换 hold：下一环票保持 queued 的既有原因（`apply-wire-4.js:469`；⛔ 不新增枚举）。 */
const MANAGER_UNREGISTERED_QUEUED_REASON = 'manager-spawn-required'

/**
 * hold 行的看板键（`tidyKey`）——**独立命名空间，⛔ 不复用 client 行键**（见文件头 E4 硬约束）。
 *
 * 命名口径：`<对象域>-<hold 种类>-<id>`，与 `panel-tidy.js#chainAttentionKeysOf` 既有键族
 * （`chain-paused-*`/`ticket-needs-*`…）**不重叠** ⇒ 自动 tidy 不会把 hold 行吞掉；
 * 只有 `panel.tidy` 显式传 `keys` 时才可能命中扣除（幂等、可审计）。
 *
 * @param {string} kind `ATTENTION_HOLD_KINDS` 之一
 * @param {string} id chainId / ticketId / holdId
 * @param {{scope?:string}} [owner] 秘书 hold 用来区分 chain/ticket/workspace 域
 * @returns {string|null} 无 id ⇒ null（不参与 tidy）
 */
export function attentionHoldTidyKeyOf(kind, id, owner = {}) {
  const value = textOf(id)
  if (value === '') return null
  if (kind === ATTENTION_HOLD_KINDS.HOLD_NEXT_RING) return `chain-hold-next-ring-${value}`
  if (kind === ATTENTION_HOLD_KINDS.ROTATE_HOLD) return `ticket-rotate-hold-${value}`
  if (kind === ATTENTION_HOLD_KINDS.SECRETARY_HOLD) {
    const scope = textOf(isObject(owner) ? owner.scope : '')
    if (scope === 'chain') return `chain-hold-secretary-${value}`
    if (scope === 'ticket') return `ticket-hold-secretary-${value}`
    return `workspace-hold-secretary-${value}`
  }
  return null
}

/**
 * 派生 hold 家族行（纯函数、永不抛；顺序＝holdNextRing → rotateHold → secretaryHold）。
 *
 * @param {object} state `.superagent/state.json` 内容（只读）
 * @param {{now?:number, includeRotateHold?:boolean}} [options]
 *   `now`：hold 过期判定基准（毫秒；缺省 Date.now()，与 `activeHoldsOf` 默认同源）；
 *   `includeRotateHold`：是否派生 rotate hold（**调用方须已按 settings 判定 per-chain**；
 *   缺省 false ⇒ 不派生，per-ticket/旧调用方口径逐字不变）。
 * @returns {Array<{kind:string, id:string|null, chainId:string|null, ticketId:string|null,
 *   holdId?:string, scope?:string, reason?:string, at?:string|null, expiresAt?:string|null,
 *   title:string, tidyKey:string|null}>}
 */
export function attentionHoldRowsOf(state, options = {}) {
  const o = isObject(options) ? options : {}
  const out = []
  const claimedChainIds = new Set()
  const claimedTicketIds = new Set()
  try {
    const chains = isObject(state?.chains) ? state.chains : {}
    // ① holdNextRing（链 paused + pausedReason='hold-next-ring'；链级优先，归并掉同链票级 hold）
    for (const [chainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      if (fromChainStatus(chain) !== 'paused') continue
      if (textOf(chain.pausedReason) !== HOLD_NEXT_RING_REASON) continue
      // 安装门 pending 语义优先（chain.loadHold 不覆盖安装门；同口径：不派生 hold 行）。
      if (isObject(chain.installGate) && textOf(chain.installGate.state) === 'pending') continue
      claimedChainIds.add(chainId)
      out.push({
        kind: ATTENTION_HOLD_KINDS.HOLD_NEXT_RING,
        id: chainId,
        chainId,
        ticketId: null,
        reason: HOLD_NEXT_RING_REASON,
        at: textOf(chain.updatedAt) || null,
        title: textOf(chain.title) || chainId,
        tidyKey: attentionHoldTidyKeyOf(ATTENTION_HOLD_KINDS.HOLD_NEXT_RING, chainId),
      })
    }
    // ② rotate hold（per-chain 动态轮换：下一环票 queued + manager-spawn-required；仅调用方已判 per-chain 时）
    if (o.includeRotateHold === true) {
      const tickets = isObject(state?.tickets) ? state.tickets : {}
      for (const [ticketId, ticket] of Object.entries(tickets)) {
        if (!isObject(ticket)) continue
        // 票面状态一律读**原始状态**（`fromTicketStatus` 会把 `queued+manager-spawn-required` 读时归一为
        // `needs_you`——那是"等派单"的展示口径，不是本 deriver 的 hold 判据；⛔ 不用它判 queued）。
        if (textOf(ticket.status) !== 'queued') continue
        if (textOf(ticket.queuedReason) !== MANAGER_UNREGISTERED_QUEUED_REASON) continue
        const chainId = textOf(ticket.chainId) || null
        // 去重：同链已有链级 hold / 同票已计 ⇒ 跳过（同一对象只 1 行）。
        if (chainId !== null && claimedChainIds.has(chainId)) continue
        if (claimedTicketIds.has(ticketId)) continue
        claimedTicketIds.add(ticketId)
        out.push({
          kind: ATTENTION_HOLD_KINDS.ROTATE_HOLD,
          id: ticketId,
          chainId,
          ticketId,
          reason: MANAGER_UNREGISTERED_QUEUED_REASON,
          at: textOf(ticket.queuedAt) || null,
          title: textOf(ticket.title) || ticketId,
          tidyKey: attentionHoldTidyKeyOf(ATTENTION_HOLD_KINDS.ROTATE_HOLD, ticketId),
        })
      }
    }
    // ③ 秘书 hold（`state.watchdog.holds` 活跃行；只读并入，⛔ 不写账本）
    //    过期/scope 判据复用 `selfcheck-quiet.js#activeHoldsOf`（纯函数；与 watchdog 注入抑制同源）。
    const chainsById = isObject(state?.chains) ? state.chains : {}
    const ticketsById = isObject(state?.tickets) ? state.tickets : {}
    for (const hold of activeHoldsOf(state, Number.isFinite(o.now) ? o.now : Date.now())) {
      const scope = textOf(hold.scope)
      const holdId = textOf(hold.id)
      const chainId = scope === 'chain' && holdId !== '' ? holdId : null
      const ticketId = scope === 'ticket' && holdId !== '' ? holdId : null
      // 去重：同 id 的链路 hold 已被上面更具体的 hold 行覆盖 ⇒ 不重复计。
      if (chainId !== null && claimedChainIds.has(chainId)) continue
      if (ticketId !== null && claimedTicketIds.has(ticketId)) continue
      if (chainId !== null) claimedChainIds.add(chainId)
      if (ticketId !== null) claimedTicketIds.add(ticketId)
      const titleHint = chainId !== null
        ? (textOf(chainsById[chainId]?.title) || chainId)
        : (ticketId !== null ? (textOf(ticketsById[ticketId]?.title) || ticketId) : '')
      out.push({
        kind: ATTENTION_HOLD_KINDS.SECRETARY_HOLD,
        id: holdId || (scope || 'workspace'),
        chainId,
        ticketId,
        holdId: textOf(hold.holdId) || null,
        scope: scope || 'workspace',
        reason: textOf(hold.reason) || null,
        at: textOf(hold.createdAt) || null,
        expiresAt: textOf(hold.expiresAt) || null,
        title: titleHint || textOf(hold.note) || '秘书 hold',
        // tidy 键口径（E4：独立命名空间，⛔ 不复用 `chain-paused-*` / `ticket-paused-*`）：
        // chain 域 ⇒ `chain-hold-secretary-*`；ticket 域 ⇒ `ticket-hold-secretary-*`；
        // workspace 域 ⇒ `workspace-hold-secretary-*`（无对象引用 ⇒ 不参与 subject 归并，但可被显式 keys 扣除）。
        tidyKey: attentionHoldTidyKeyOf(ATTENTION_HOLD_KINDS.SECRETARY_HOLD, holdId || (scope || 'workspace'), { scope: scope || 'workspace' }),
      })
    }
  } catch {
    /* fail-soft：派生失败 ⇒ 返回已产出部分（不抛、不伪造） */
  }
  return out
}
