/**
 * scope-status-map.js — 状态机收敛 R5（T-20261205-657）/「scope item 与链/票状态显式映射表」
 *
 * **scope item 的显式映射表（唯一实现）**：链/票六态 ↔ scope item 持久 5 值 ↔ scope 派生视图 8 态。
 *
 * 为什么是独立叶子（⛔ 不放进 scopes.js）：
 *  - `scopes.js` import `chain.js`（链状态枚举），`chain.js`/`tickets.js` import `scope-item-driver.js`
 *    （写侧驱动）⇒ 驱动若 import `scopes.js` 会形成 `chain → scope-item-driver → scopes → chain` 循环。
 *    本模块只 import `status-normalize.js`（零本地 import 的叶子）⇒ 无环，scopes.js 与
 *    scope-item-driver.js 均可安全消费。
 *
 * 四套词表的边界（review §6；⛔ 不合并词表、⛔ 新增状态值）：
 *  - 链/票状态机 = `status-normalize.js#UNIFIED_STATUS`（六态；旧 `stopped`/`failed` 经
 *    `fromTicketStatus`/`fromChainStatus` 读归一后进入本表，⛔ 本表不认旧值）；
 *  - scope item 持久 5 值 = `scopes.js#SCOPE_ITEM_PERSISTED_STATE`（pending/ready/running/done/abandoned；
 *    **词表权威仍在 scopes.js**；本模块只描述「链/票状态 → 其中哪个值」，⛔ 不改 5 值枚举）；
 *  - scope item 派生视图 8 态 = planned/blocked/ready/running/done/failed/deferred/needsUser
 *    （只读派生、不落库；`ready` 由依赖/资源/门事实派生，⛔ 不由本表产生）；
 *  - `needs_you` 的 reason 只影响展示（`failed` ⇒ failed，其它 ⇒ needsUser，reason 带后缀）。
 *
 * 映射口径（逐项显式；R2 stop/pause 合并后的语义，⛔ 不再有 stopped→failed）：
 *  - `done` ⇒ done；`abandoned` ⇒ deferred(abandoned)（非阻断收口 + 只读 `abandoned` 标记）；
 *  - `paused` ⇒ blocked(paused)（链 paused 且安装门待批 ⇒ needsUser(install-approval-required)）；
 *    旧 `stopped` 经读归一为 `paused` ⇒ 落这里（⛔ 不再映射 failed；`ticket-stopped`/`chain-stopped`
 *    仅作历史 reason 字面量保留在 `scopes.js#SCOPE_REASONS`，本表不生产）；
 *  - `needs_you`：票 reason=failed ⇒ failed(ticket-failed)，其它 ⇒ needsUser(ticket-needs-you:<reason>)；
 *    链 needs_you 一律 needsUser(chain-needs-you)（链 reason 细化不在 scope 视图，与合并前逐字一致）；
 *  - `queued` ⇒ planned（仅**环投影**；已物化项按「已开始」显示 running）；`running` ⇒ running。
 *
 * 写侧持久值（scope-item-driver 消费）：`done → done`、`abandoned → abandoned`（仅 lead 显式写，
 * 驱动模块不写）、其余（queued/running/paused/needs_you）→ `running`。
 *
 * **新增/删除状态 ⇒ 只改本文件**（三张表 + 覆盖断言测试 `m211-statemachine-scope-map.test.mjs`）。
 * 纯只读、零 IO、永不抛；返回新对象（表值 Object.freeze，⛔ 调用方不得改）。
 */
import { fromChainStatus, fromTicketStatus, isInstallGatePendingOf, textOf } from './status-normalize.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 表键只认自有属性（⛔ `__proto__`/原型链键）。 */
const rowOf = (table, key) => (isObject(table) && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined)

// ---------------------------------------------------------------------------
// 派生视图表（只读；state 值 ⊆ scope 派生 8 态）
// ---------------------------------------------------------------------------

/** scope item 派生视图 8 态（只读、⛔ 不落库；`ready` 由依赖/资源/门事实派生，本表不产生）。 */
export const SCOPE_ITEM_VIEW_STATES = Object.freeze([
  'planned',
  'blocked',
  'ready',
  'running',
  'done',
  'failed',
  'deferred',
  'needsUser',
])

/** 各派生口径（三处派生点）；`kind` 只认本表键。 */
export const SCOPE_ITEM_VIEW_POINTS = Object.freeze(['ticket', 'ring', 'chain'])

/** 链 paused + 安装门待批 ⇒ needsUser(install-approval-required)（review §3-H 既有口径）。 */
export const SCOPE_ITEM_INSTALL_GATE_VIEW = Object.freeze({ state: 'needsUser', reason: 'install-approval-required' })

/**
 * `needs_you` 的派生视图（票侧）：reason=failed 显示 failed，其它显示 needsUser + reason 后缀。
 * `reasonSuffix` = 输出 reason 追加 `:<needsYouReason>`（与合并前逐字一致：缺失 ⇒ `:unknown`）。
 */
export const SCOPE_ITEM_NEEDS_YOU_VIEW_MAP = Object.freeze({
  failed: Object.freeze({ state: 'failed', reason: 'ticket-failed' }),
  default: Object.freeze({ state: 'needsUser', reason: 'ticket-needs-you', reasonSuffix: true }),
})

// 行常量（⛔ 不就地写字面量，尤其 stopped→failed 已删除）。
const ROW_DONE = Object.freeze({ state: 'done', reason: null })
const ROW_RUNNING = Object.freeze({ state: 'running', reason: null })
const ROW_PLANNED = Object.freeze({ state: 'planned', reason: null })
const ROW_BLOCKED_PAUSED = Object.freeze({ state: 'blocked', reason: 'paused' })
const ROW_DEFERRED_ABANDONED = Object.freeze({ state: 'deferred', reason: 'abandoned', abandoned: true })
const ROW_TICKET_NEEDS_YOU = Object.freeze({ state: 'needsUser', reason: 'ticket-needs-you', needsYouReason: true })
const ROW_CHAIN_NEEDS_YOU = Object.freeze({ state: 'needsUser', reason: 'chain-needs-you' })
const ROW_CHAIN_PAUSED = Object.freeze({ state: 'blocked', reason: 'paused', installGate: SCOPE_ITEM_INSTALL_GATE_VIEW })

/**
 * **链/票逻辑状态 → scope item 派生视图**（逐项显式；键 = `status-normalize#UNIFIED_STATUS` 六态）。
 *
 * - `ticket`：已物化项（`deriveItemView` ①，票=唯一权威）—— queued 属「已开始」⇒ running；
 * - `ring`：链绑定项按环投影（`ringProjectionOf`，有对应环票）—— queued ⇒ planned（未开始）；
 * - `chain`：链级投影（`deriveChainBoundStateOf` / `ringProjectionOf` 无票）—— paused 区分安装门。
 */
export const SCOPE_ITEM_VIEW_MAP = Object.freeze({
  ticket: Object.freeze({
    queued: ROW_RUNNING,
    running: ROW_RUNNING,
    paused: ROW_BLOCKED_PAUSED,
    needs_you: ROW_TICKET_NEEDS_YOU,
    done: ROW_DONE,
    abandoned: ROW_DEFERRED_ABANDONED,
  }),
  ring: Object.freeze({
    queued: ROW_PLANNED,
    running: ROW_RUNNING,
    paused: ROW_BLOCKED_PAUSED,
    needs_you: ROW_TICKET_NEEDS_YOU,
    done: ROW_DONE,
    abandoned: ROW_DEFERRED_ABANDONED,
  }),
  chain: Object.freeze({
    queued: ROW_RUNNING,
    running: ROW_RUNNING,
    paused: ROW_CHAIN_PAUSED,
    needs_you: ROW_CHAIN_NEEDS_YOU,
    done: ROW_DONE,
    abandoned: ROW_DEFERRED_ABANDONED,
  }),
})

/**
 * **链/票逻辑状态 → scope item 持久 5 值**（写侧驱动表；⛔ 不改 5 值枚举）。
 * - `done → done`；`abandoned → abandoned`（仅 lead 显式写；驱动作业 ⛔ 不写）；
 * - 其余活跃态（queued/running/paused/needs_you）→ `running`（未物化项的 pending/ready 不由链/票驱动）。
 */
export const SCOPE_ITEM_PERSISTED_STATE_MAP = Object.freeze({
  done: 'done',
  abandoned: 'abandoned',
  queued: 'running',
  running: 'running',
  paused: 'running',
  needs_you: 'running',
})

/** 逻辑状态归一（`kind='chain'` ⇒ fromChainStatus；其余 ⇒ fromTicketStatus；可选 override 避免重复归一）。 */
function logicalStatusOf(kind, row, statusOverride) {
  const override = textOf(statusOverride)
  if (override !== '') return fromTicketStatus(override)
  if (kind === 'chain') return fromChainStatus(row)
  return fromTicketStatus(isObject(row) ? row.status : '')
}

/**
 * 纯函数：链/票行 → scope item 派生视图（表驱动唯一入口）。
 *
 * @param {'ticket'|'ring'|'chain'} kind 派生口径（见 {@link SCOPE_ITEM_VIEW_MAP}）
 * @param {object} row 票行（ticket/ring）或链行（chain）；非法 ⇒ null（调用方 fail-soft）
 * @param {string} [statusOverride] 已归一逻辑状态（调用方已算过时传入，避免重复归一）
 * @returns {{state:string, reason:string|null, abandoned?:true}|null} 新对象（⛔ 表值本身）
 */
export function scopeItemDerivedOf(kind, row, statusOverride) {
  if (!isObject(row)) return null
  const table = rowOf(SCOPE_ITEM_VIEW_MAP, kind)
  if (!isObject(table)) return null
  const mapped = rowOf(table, logicalStatusOf(kind, row, statusOverride))
  if (!isObject(mapped)) return null
  // ① needs_you：reason=failed ⇒ failed；其它 ⇒ needsUser + `:<reason>` 后缀（票侧唯一细化）。
  if (mapped.needsYouReason === true) {
    const needsYouReason = textOf(row.needsYouReason) || textOf(row.lastNeedsYouReason)
    const detail = rowOf(SCOPE_ITEM_NEEDS_YOU_VIEW_MAP, needsYouReason) ?? SCOPE_ITEM_NEEDS_YOU_VIEW_MAP.default
    if (detail.reasonSuffix !== true) return { state: detail.state, reason: detail.reason }
    return { state: detail.state, reason: `${detail.reason}:${needsYouReason || 'unknown'}` }
  }
  // ② 链 paused + 安装门待批 ⇒ needsUser(install-approval-required)（⛔ 不改安装门判定单源）。
  if (isObject(mapped.installGate) && isInstallGatePendingOf(row)) {
    return { state: mapped.installGate.state, reason: mapped.installGate.reason }
  }
  // ③ abandoned 只读标记随 deferred(abandoned) 输出（与旧派生逐字一致）。
  return mapped.abandoned === true
    ? { state: mapped.state, reason: mapped.reason, abandoned: true }
    : { state: mapped.state, reason: mapped.reason }
}

/**
 * 纯函数：链/票行 → scope item 持久状态（写侧驱动唯一入口；⛔ 不写盘、⛔ 不做 lead 显式废弃判定）。
 *
 * @param {'ticket'|'chain'} kind `ticket` ⇒ 票行（`row.status`）；`chain` ⇒ 链行（`fromChainStatus`）
 * @param {object} row
 * @returns {'running'|'done'|'abandoned'|null} 非法行 ⇒ null
 */
export function scopeItemPersistedStateOf(kind, row) {
  if (!isObject(row)) return null
  const mapped = rowOf(SCOPE_ITEM_PERSISTED_STATE_MAP, logicalStatusOf(kind, row))
  return typeof mapped === 'string' ? mapped : null
}
