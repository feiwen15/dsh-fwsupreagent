/**
 * scope-item-driver.js — 早期版本 / F9-B R4
 *
 * **票/链状态 → `state.scopes[].items[].state` 的驱动映射（唯一实现）**。
 *
 * 口径（设计卡 §1.1/§2；⛔ 不伪造持久状态）：
 *  - **写侧只写 v2**：`state.schemaVersion >= 2` 才写；v1 账本（含遗留 item.state）一律不动（B3 读侧回退旧派生）。
 *  - **票是唯一状态权威**（`tickets.js#transition` 是唯一改 status 入口）：
 *      · `done` ⇒ item.state=`done`（完成事实；证据缺失只由读侧 `evidenceMissing` 告警，⛔ 不降级）；
 *      · `queued/running/paused/needs_you/stopped` ⇒ item.state=`running`
 *        —— **`stopped`＝可恢复停止 ≠ `abandoned`**（设计卡 §2；只有 lead 明话 `scope_update state=abandoned`
 * 才可能写 abandoned，⛔ 本模块永不写 abandoned）；失败/待处理语义继续由票 status/reason 派生展示
 *        （B3 `running × 票状态` 映射表，⛔ 5 值落 failed/needsUser）。
 *      · 票行缺失 ⇒ 不写（无法证明事实；fail-soft，保留原值）。
 *      · **retry/reopen（`done` → `queued`）必须回退**：`done` 若被重试（`tickets.js#transition(...'queued')` /
 * 看板/工具 retry），本模块按新的票状态把 item.state 从 `done` 写回 `running`（⛔ 永久卡 done）。
 *  - **链绑定项**（`ticketId` 空且 `chainId` 非空；票绑定优先）：链 `done` ⇒ `done`；其余链状态
 *    （queued/running/paused/needs_you/stopped）⇒ `running`；链缺失 ⇒ 不写。
 *  - **lead 显式废弃优先**：`item.state='abandoned'` 或 `item.excluded===true`（软删双表示）一律不覆盖
 *    （⛔ 票/链驱动覆盖 lead 明话）；归档 scope 为只读快照 ⇒ 不写（归档语义/冻结快照不回归）。
 *  - 幂等：目标值 === 当前合法 state ⇒ 零写入；调用方可放心在每次票/链状态迁移后调用。
 *
 * 为什么是独立叶子模块（⛔ 不放进 scopes.js）：`tickets.js`/`chain.js` 是票/链状态**唯一写入口**，二者
 * import 本模块；`scopes.js` 已 import `chain.js` ⇒ 把驱动放进 scopes.js 会形成
 * `tickets → scopes → chain → tickets` 循环。本模块只 import `status-normalize.js`（零依赖叶子）⇒ 无循环。
 * 5 值词表权威仍是 `scopes.js#SCOPE_ITEM_PERSISTED_STATE`（B1）；本模块只产出其中 `running`/`done` 两值，
 * 测试断言输出 ⊆ 词表（防两侧漂移）。
 *
 * R5（T-20261205-657）：**「链/票逻辑状态 → 持久值」的映射只查显式表**
 * `scope-status-map.js#SCOPE_ITEM_PERSISTED_STATE_MAP`（本模块消费 `scopeItemPersistedStateOf`；
 * ⛔ 不再在本模块内写 `logical === 'done' ? done : running` 第二份映射）。表里 `abandoned → abandoned`
 * 仅描述 lead 显式写路径：本模块 ⛔ 不写 abandoned（`SCOPE_ITEM_DRIVEN_STATES=['running','done']`
 * 之外的映射目标降级为 `running`，与合并前行为逐字一致）。
 *
 * 纯内存、零 IO、永不抛；所有公开函数返回结构化 `{changed:[...]}` 供调用方落审计事件
 * （审计 kind 复用既有 `scope/updated`，⛔ 不新增事件 kind —— m70-15/m95 b2-14 冻结口径）。
 */
import { textOf } from './status-normalize.js'
// R5（T-20261205-657）：链/票逻辑状态 → 持久 5 值的映射表（唯一实现；本模块消费，⛔ 不再内写第二份）。
import { scopeItemPersistedStateOf } from './scope-status-map.js'

/** 本模块可产出的 item 持久状态（⊆ `scopes.js#SCOPE_ITEM_PERSISTED_STATES`；测试断言）。 */
export const SCOPE_ITEM_DRIVEN_STATES = Object.freeze(['running', 'done'])

const ITEM_RUNNING = 'running'
const ITEM_ABANDONED = 'abandoned'
const PERSISTED_ITEM_STATES = Object.freeze(['pending', 'ready', 'running', 'done', 'abandoned'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isoOf = (value) => textOf(value) || new Date().toISOString()
const textList = (value) => (Array.isArray(value) ? value.filter((row) => typeof row === 'string' && row.trim() !== '').map((row) => row.trim()) : [])

/**
 * 表映射目标 → 本模块可写目标：`running`/`done` 原样；`abandoned`（表里仅描述 lead 显式废弃路径）
 * 与未知目标降级 `running`（⛔ 本模块永不写 abandoned；与合并前 `done ? done : running` 逐字一致）。
 */
function drivableItemStateOf(persisted) {
  return SCOPE_ITEM_DRIVEN_STATES.includes(persisted) ? persisted : ITEM_RUNNING
}

/** 票逻辑状态 → item 持久状态（R5：唯一映射 = `scope-status-map.js#SCOPE_ITEM_PERSISTED_STATE_MAP`；⛔ 未知/缺失票行由调用方跳过）。 */
export function ticketDrivenItemStateOf(ticket) {
  if (!isObject(ticket)) return null
  return drivableItemStateOf(scopeItemPersistedStateOf('ticket', ticket))
}

/** 链逻辑状态 → item 持久状态（R5：同上；仅用于 `ticketId` 空的链绑定项）。 */
export function chainDrivenItemStateOf(chain) {
  if (!isObject(chain)) return null
  return drivableItemStateOf(scopeItemPersistedStateOf('chain', chain))
}

/** 写侧权威开关：仅 v2 账本写持久 item.state（v1 = B3 dual-read 旧派生，⛔ 本模块不动）。 */
function isV2LedgerOf(state) {
  return isObject(state) && Number.isInteger(state.schemaVersion) && state.schemaVersion >= 2 && Array.isArray(state.scopes)
}

/** 该 item 是否允许被票/链驱动（excluded 软删 / 显式 abandoned 一律跳过；⛔ 覆盖 lead 明话）。 */
function isDrivableItemOf(item) {
  if (!isObject(item)) return false
  if (item.excluded === true) return false
  if (textOf(item.state) === ITEM_ABANDONED) return false
  return true
}

function changeRowOf(scope, item, extra = {}) {
  return {
    scopeId: textOf(scope?.id),
    scopeTitle: textOf(scope?.title),
    itemKey: textOf(item?.key),
    itemTitle: textOf(item?.title),
    from: textOf(item?.state) || null,
    ...extra,
  }
}

/**
 * 按票驱动绑定项的持久 state（纯内存；原地改 `state.scopes[].items[].state`）。
 *
 * @param {object} state live state（`withState` 事务内；v2 才有写）
 * @param {{ticketId?:string, ticketIds?:string[], at?:string, source?:string}} [options]
 * @returns {{changed:Array<object>, scanned:number, skipped:string|null}}
 */
export function applyTicketDrivenItemStatesOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  if (!isV2LedgerOf(state)) return { changed: [], scanned: 0, skipped: 'not-v2' }
  const ticketIds = new Set(textList([opts.ticketId, ...(Array.isArray(opts.ticketIds) ? opts.ticketIds : [])]))
  if (ticketIds.size === 0) return { changed: [], scanned: 0, skipped: 'no-ticket' }
  const at = isoOf(opts.at)
  const source = textOf(opts.source) || 'ticket-driven'
  const tickets = isObject(state.tickets) ? state.tickets : {}
  const changed = []
  let scanned = 0
  for (const scope of state.scopes) {
    if (!isObject(scope) || scope.archived === true) continue
    for (const item of Array.isArray(scope.items) ? scope.items : []) {
      if (!isObject(item)) continue
      const ticketId = textOf(item.ticketId)
      if (ticketId === '' || !ticketIds.has(ticketId)) continue
      scanned += 1
      if (!isDrivableItemOf(item)) continue
      const ticket = isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
      if (ticket === undefined) continue // 票行缺失 ⇒ fail-soft 不猜
      const next = ticketDrivenItemStateOf(ticket)
      if (next === null) continue
      const previous = textOf(item.state)
      if (previous === next) continue
      item.state = next
      item.updatedAt = at
      scope.updatedAt = at
      changed.push(changeRowOf(scope, item, {
        from: previous || null,
        to: next,
        ticketId,
        chainId: textOf(item.chainId) || null,
        ticketStatus: textOf(ticket.status),
        chainStatus: null,
        source,
      }))
    }
  }
  return { changed, scanned, skipped: null }
}

/**
 * 按链驱动**链绑定项**（`ticketId` 空 + `chainId` 命中；票绑定优先，⛔ 不双向写）。
 *
 * @param {object} state live state（v2 才有写）
 * @param {{chainId?:string, chainIds?:string[], at?:string, source?:string}} [options]
 * @returns {{changed:Array<object>, scanned:number, skipped:string|null}}
 */
export function applyChainDrivenItemStatesOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  if (!isV2LedgerOf(state)) return { changed: [], scanned: 0, skipped: 'not-v2' }
  const chainIds = new Set(textList([opts.chainId, ...(Array.isArray(opts.chainIds) ? opts.chainIds : [])]))
  if (chainIds.size === 0) return { changed: [], scanned: 0, skipped: 'no-chain' }
  const at = isoOf(opts.at)
  const source = textOf(opts.source) || 'chain-driven'
  const chains = isObject(state.chains) ? state.chains : {}
  const changed = []
  let scanned = 0
  for (const scope of state.scopes) {
    if (!isObject(scope) || scope.archived === true) continue
    for (const item of Array.isArray(scope.items) ? scope.items : []) {
      if (!isObject(item)) continue
      const ticketId = textOf(item.ticketId)
      if (ticketId !== '') continue // 票=唯一权威；链绑定项才走链投影
      const chainId = textOf(item.chainId)
      if (chainId === '' || !chainIds.has(chainId)) continue
      scanned += 1
      if (!isDrivableItemOf(item)) continue
      const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
      if (chain === undefined) continue // 链缺失 ⇒ fail-soft 不猜 done
      const next = chainDrivenItemStateOf(chain)
      if (next === null) continue
      const previous = textOf(item.state)
      if (previous === next) continue
      item.state = next
      item.updatedAt = at
      scope.updatedAt = at
      changed.push(changeRowOf(scope, item, {
        from: previous || null,
        to: next,
        ticketId: null,
        chainId,
        ticketStatus: null,
        chainStatus: textOf(chain.status),
        source,
      }))
    }
  }
  return { changed, scanned, skipped: null }
}

/**
 * 票 + 链一次驱动（调用方持有同一事务时用；返回合并 changes）。
 * @param {object} state
 * @param {{ticketIds?:string[], chainIds?:string[], at?:string, source?:string}} [options]
 */
export function applyDrivenItemStatesOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const ticket = applyTicketDrivenItemStatesOf(state, { ticketIds: opts.ticketIds, at: opts.at, source: opts.source })
  const chain = applyChainDrivenItemStatesOf(state, { chainIds: opts.chainIds, at: opts.at, source: opts.source })
  return { changed: [...ticket.changed, ...chain.changed], ticket: ticket.changed, chain: chain.changed }
}

/** 合法持久 state 判定（测试/调用方守卫；与 scopes.js 词表同值，防本模块输出漂移）。 */
export function isDrivenItemStateLegalOf(value) {
  return PERSISTED_ITEM_STATES.includes(textOf(value))
}
