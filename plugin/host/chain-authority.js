/**
 * chain-authority.js — 链/scope 权威字段的**单一读取入口**（工单 T-20261205-632 · A4a+A4b；
 * T-20261205-642 · A4c+A4d 起为**双源并集**；T-20261206-690 · R1a 读面收口）。
 *
 * 用户裁定（逐字）：「合并scope权威，只留一个就行了」；
 * 用户裁定（逐字）：「chain是绑定scope的，也就只能绑定建scope的那个lead」。
 * 本环口径（R1a）：每个实体只有一个**可变的当前控制者**字段参与判定——
 *   - chain ⇒ `chain.ownerSessionId`（建链/派单补写；handover 只写 scope lead，不再写它；origin 只记录发起者历史）
 *   - scope ⇒ `scope.leadSessionId`（scope_create 自动写；createdBy 只记录创建者历史）
 * ⛔ `chain.originSessionId` 只说明「谁创建了链」，**不再参与任何投递/归属/权限判定**。
 * ⛔ `ticket.originSessionId` 只作**因果来源**（报告回创建者/D2 顶层票），**不承担 ownership**（D1/D2）。
 *
 * A4d（E-6）：scope ↔ chain 有**两套链接**（历史双写）——
 *   ① 新口径 `chain.scopeId`；② 老口径 `scope.items[].chainId`。
 *   实测有「有 lead 的老 scope 其 `chain.scopeId=null`」⇒ 只认 ① 会漏。故：
 *   - `scopeOfChain` / `chainIdsOfScope` / `effectiveChainOwnerOf` **一律双源取并集**；
 *   - 链有 scope 且 scope.leadSessionId 非空 ⇒ scope lead 为该链当前控制者（单向一致性约束）。
 *
 * R1a 收口（T-20261206-690；D5 归档不参与、多命中 ambiguous）：
 *   - ownership 只认**未归档** scope 的 lead（归档=只读终态，`scopeOfChain` 仍能定位归档行供
 *     handover fail-closed 使用，⛔ 不把归档 lead 当控制者）；
 *   - 同一链被多个未归档 scope 引用且 lead **不同** ⇒ `scopeBindingsOfChain().ambiguous=true`；
 *     `effectiveChainOwnerOf` 此时**不猜**：回落到 `chain.ownerSessionId`（链自身显式字段），
 *     仍为空 ⇒ `''`（调用方 fail-closed）；
 *   - `scopes.js#scopeLeadOfChainOf` 与本模块共用 `scopeBindingsOfChain`（同归档过滤/同歧义口径）。
 *   - D3（R1b-1）：无链顶层票的 `ticket.scopeId` 经 `ticketScopeBindingOf` 路由（item 反投影权威、
 *     快照回退；归档/缺失/lead 空/多 scope 冲突均可见 code，⛔ 静默猜）。
 *
 * 零依赖纯函数（不读 state 文件 / 不写盘 / 永不抛）；所有消费点统一经本入口，
 * 以后要改权威口径只改这里（⛔ 不要在各模块散读 `ownerSessionId`）。
 */

const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 解析/可见明细上限（leads、scopeIds 等；防脏账本把 trace/失败事件撑爆）。 */
export const CHAIN_AUTHORITY_MAX_DETAILS = 20

const scopesOfState = (state) => (state !== null && typeof state === 'object' && Array.isArray(state.scopes) ? state.scopes : [])

/**
 * 与该链匹配的**全部** scope 行（双源并集；**不筛归档**——由调用方决定，handover 需看到归档行）。
 * ⚠ 只供本模块 + `scopeBindingsOfChain` 使用；需要「未归档/歧义」请用 `scopeBindingsOfChain`。
 *
 * @param {object} state state 文档（或 `{scopes}` 投影）
 * @param {object} chain 链行
 * @returns {object[]}
 */
function matchingScopesOfChain(state, chain) {
  try {
    if (!isObject(chain)) return []
    const scopes = scopesOfState(state)
    if (scopes.length === 0) return []
    const scopeId = textOf(chain.scopeId)
    const chainId = textOf(chain.id)
    const out = []
    for (const row of scopes) {
      if (!isObject(row)) continue
      const direct = scopeId !== '' && textOf(row.id) === scopeId
      const viaItems = chainId !== '' && Array.isArray(row.items)
        && row.items.some((item) => isObject(item) && textOf(item.chainId) === chainId)
      if (direct || viaItems) out.push(row)
    }
    return out
  } catch {
    return []
  }
}

/**
 * 链 ↔ scope 绑定投影（**R1a 单一口径**：归档不参与 ownership；多命中不同 lead ⇒ ambiguous）。
 *
 * - `bound`：该链是否绑定到任一 scope 行（含归档）——调用方据此决定是否 strict fail-closed；
 * - `live`：未归档匹配行；
 * - `leads`：未归档行里**去重后**的非空 lead（顺序=scope 行序）；
 * - `ambiguous`：未归档行指向**不同**负责会话（同 lead 多行不算歧义）。
 *
 * @param {object} state state 文档（或 `{scopes}` 投影）
 * @param {object} chain 链行
 * @returns {{bound:boolean, matched:object[], live:object[], leads:string[], ambiguous:boolean}}
 */
export function scopeBindingsOfChain(state, chain) {
  const matched = matchingScopesOfChain(state, chain)
  const live = matched.filter((row) => row.archived !== true)
  const leads = []
  for (const row of live) {
    const lead = textOf(row.leadSessionId)
    if (lead !== '' && !leads.includes(lead)) leads.push(lead)
  }
  return { bound: matched.length > 0, matched, live, leads, ambiguous: leads.length > 1 }
}

/**
 * 链所属的**唯一未归档** scope（双源并集；多命中不同 lead ⇒ `ambiguous`，⛔ 猜）。
 *
 * @param {object} state state 文档
 * @param {object} chain 链行
 * @returns {{ok:boolean, scope:object|undefined, ambiguous:boolean, candidates:string[],
 *   leads:string[], matched:Array<{id:string, leadSessionId:string, archived:boolean}>}}
 *   `leads`/`matched` 为 R1b 只增可见字段（有界 ≤ `CHAIN_AUTHORITY_MAX_DETAILS`）。
 */
export function unarchivedScopeOfChain(state, chain) {
  const bindings = scopeBindingsOfChain(state, chain)
  const candidates = bindings.live.map((row) => textOf(row.id)).filter((id) => id !== '')
  const leads = bindings.leads.slice(0, CHAIN_AUTHORITY_MAX_DETAILS)
  const matched = bindings.matched.slice(0, CHAIN_AUTHORITY_MAX_DETAILS).map((row) => ({
    id: textOf(row.id),
    leadSessionId: textOf(row.leadSessionId),
    archived: row.archived === true,
  }))
  const base = { ok: false, scope: undefined, ambiguous: bindings.ambiguous === true, candidates, leads, matched }
  if (bindings.ambiguous === true) return base
  if (bindings.leads.length === 1) {
    const lead = bindings.leads[0]
    return { ...base, ok: true, scope: bindings.live.find((row) => textOf(row.leadSessionId) === lead) }
  }
  // 无非空 lead：仅当恰好 1 个未归档 scope 时返回该行（调用方可读空 lead 自行 fail-closed）。
  if (bindings.live.length === 1) return { ...base, ok: true, scope: bindings.live[0] }
  return base
}

/**
 * 链所属 scope 行（**双源并集**；⛔ 不猜）。
 * ① 先认 `chain.scopeId`；② 该链不在任何 scope.scopeId 下（或 scope 行缺失）⇒
 *    反向扫 `scope.items[].chainId`（老口径）。
 *
 * ⚠ R1a：本函数**保留「含归档行」的语义**（handover `scope-archived` fail-closed 需要看到归档行）；
 * ownership 判定请用 `effectiveChainOwnerOf` / `unarchivedScopeOfChain`（归档不参与）。
 *
 * @param {object} state state 文档（或 `{scopes}` 投影）
 * @param {object} chain 链行
 * @returns {object|undefined} scope 行；找不到 ⇒ `undefined`
 */
export function scopeOfChain(state, chain) {
  try {
    if (!isObject(chain)) return undefined
    const scopes = scopesOfState(state)
    if (scopes.length === 0) return undefined
    const scopeId = textOf(chain.scopeId)
    if (scopeId !== '') {
      const direct = scopes.find((row) => isObject(row) && textOf(row.id) === scopeId)
      if (direct !== undefined) return direct
    }
    const chainId = textOf(chain.id)
    if (chainId !== '') {
      return scopes.find((row) => isObject(row) && Array.isArray(row.items)
        && row.items.some((item) => isObject(item) && textOf(item.chainId) === chainId))
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 该 scope 下的**全部**链 id（**双源并集**：`chain.scopeId` ∪ `scope.items[].chainId`）。
 * 去重保序（按 `state.chains` 键序）；坏行忽略。
 *
 * @param {object} state state 文档
 * @param {string} scopeId scope id
 * @returns {string[]}
 */
export function chainIdsOfScope(state, scopeId) {
  try {
    const id = textOf(scopeId)
    if (id === '' || !isObject(state)) return []
    const chains = isObject(state.chains) ? state.chains : {}
    const scopes = scopesOfState(state)
    const scopeRow = scopes.find((row) => isObject(row) && textOf(row.id) === id)
    const itemChainIds = new Set(
      (Array.isArray(scopeRow?.items) ? scopeRow.items : [])
        .filter((item) => isObject(item))
        .map((item) => textOf(item.chainId))
        .filter((chainId) => chainId !== ''),
    )
    const out = []
    for (const [chainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      if (textOf(chain.scopeId) !== id && itemChainIds.has(chainId) !== true) continue
      out.push(chainId)
    }
    return out
  } catch {
    return []
  }
}

/**
 * 链的**当前控制者**（读侧单一来源；**未归档 scope lead 优先**，双源并集）。
 * - 链绑定**未归档** scope 且 lead 非空且不歧义 ⇒ 返回 `scope.leadSessionId`（单向一致性）；
 * - 多未归档 scope 指向不同 lead ⇒ **不猜**：回落 `chain.ownerSessionId`；
 * - 否则返回 `chain.ownerSessionId`（⛔ 不回落 origin）。
 * - 归档 scope 的 lead **不参与**（D5）；`state` 缺省时只能读到 `chain.ownerSessionId`
 *   （仅显示/形状判定可用，⛔ 用于投递选择；消费点必须传 state）。
 *
 * @param {object} chain 链行
 * @param {object} [state] state 文档（可选；需双源并集的消费点**必须**传 state）
 * @returns {string} 当前控制者会话 id；缺失/非法 ⇒ `''`（⛔ 不回落 origin）
 */
export function effectiveChainOwnerOf(chain, state) {
  try {
    return chainOwnerResolutionOf(chain, state).ownerSessionId
  } catch {
    return ''
  }
}

/**
 * 链控制者的**可见解析**（R1b-1 A；与 `effectiveChainOwnerOf` 同一计算，额外返回 why）。
 *
 * 语义与 `effectiveChainOwnerOf` **逐字等价**（只增可见字段，⛔ 不改 fallback 顺序）：
 *  - 未归档 scope lead 去重后唯一且不歧义 ⇒ `via:'scope-lead'`；
 *  - 多未归档 scope 指向不同 lead（`ambiguous`）⇒ **不猜**：回落 `chain.ownerSessionId`；
 *  - 无 scope lead ⇒ `chain.ownerSessionId`；仍空 ⇒ `ownerSessionId:''`、`via:'none'`。
 * 归档 scope 的 lead 不参与（D5），但 `archivedBound` 标出「只绑到归档 scope」。
 *
 * @param {object} chain 链行
 * @param {object} [state] state 文档（双源并集必需；缺省只能读 `chain.ownerSessionId`）
 * @returns {{ownerSessionId:string, via:'scope-lead'|'chain-owner'|'none', ambiguous:boolean,
 *   leads:string[], scopeIds:string[], bound:boolean, archivedBound:boolean}}
 */
export function chainOwnerResolutionOf(chain, state) {
  const base = { ownerSessionId: '', via: 'none', ambiguous: false, leads: [], scopeIds: [], bound: false, archivedBound: false }
  if (!isObject(chain)) return base
  try {
    const bindings = scopeBindingsOfChain(state, chain)
    const leads = bindings.leads.slice(0, CHAIN_AUTHORITY_MAX_DETAILS)
    const scopeIds = []
    for (const row of bindings.live) {
      const id = textOf(row.id)
      if (id === '' || scopeIds.includes(id)) continue
      scopeIds.push(id)
      if (scopeIds.length >= CHAIN_AUTHORITY_MAX_DETAILS) break
    }
    const ambiguous = bindings.ambiguous === true
    const bound = bindings.bound === true
    const archivedBound = bound && bindings.live.length === 0
    if (ambiguous !== true && bindings.leads.length === 1) {
      return { ownerSessionId: bindings.leads[0], via: 'scope-lead', ambiguous, leads, scopeIds, bound, archivedBound }
    }
    const ownerSessionId = textOf(chain.ownerSessionId)
    return {
      ownerSessionId,
      via: ownerSessionId === '' ? 'none' : 'chain-owner',
      ambiguous,
      leads,
      scopeIds,
      bound,
      archivedBound,
    }
  } catch {
    return base
  }
}

/**
 * 票的 **scope 绑定解析**（R1b-1 B / D3；只读、零 IO、永不抛）。
 *
 * 权威 = **反投影**：未归档 scope 的 `items[].ticketId === ticket.id`（`plugin/README` §5.1：
 * `ticket.scopeId` 只是写时快照，item 才是归属唯一判定源）；无 item 命中才回退快照行。
 *
 * 读序与可见 code：
 *  ① item 命中、lead 去重唯一 ⇒ `{ok:true, via:'item'}`（快照不同 ⇒ `snapshotStale:true`，⛔ 静默）；
 *  ② item 命中但多未归档 scope 指向不同 lead ⇒ `code:'scope-bind-ambiguous'`（**不猜**，调用方回落因果来源）；
 *  ③ item 命中但 lead 全空 ⇒ `code:'scope-lead-unset'`；
 *  ④ 只命中已归档 scope ⇒ `code:'scope-archived'`；
 *  ⑤ 无 item 命中 ⇒ 快照回退：归档 ⇒ `scope-archived`；缺行/无 scopeId ⇒ `scope-missing`；lead 空 ⇒ `scope-lead-unset`。
 *
 * @param {object} state state 文档（或 `{scopes}` 投影）
 * @param {object} ticket 票行（读 `id` / `scopeId`）
 * @returns {{ok:boolean, via:'item'|'snapshot'|'', scopeId:string, leadSessionId:string,
 *   code:string|null, scopeIds:string[], leads:string[], snapshotScopeId:string, snapshotStale:boolean}}
 */
export function ticketScopeBindingOf(state, ticket) {
  const base = {
    ok: false,
    via: '',
    scopeId: '',
    leadSessionId: '',
    code: null,
    scopeIds: [],
    leads: [],
    snapshotScopeId: '',
    snapshotStale: false,
  }
  if (!isObject(ticket)) return { ...base, code: 'ticket-missing' }
  try {
    const ticketId = textOf(ticket.id)
    if (ticketId === '') return { ...base, code: 'ticket-missing' }
    const scopes = scopesOfState(state)
    const snapshotScopeId = textOf(ticket.scopeId)
    const liveHits = []
    const archivedHits = []
    for (const scope of scopes) {
      if (!isObject(scope)) continue
      const items = Array.isArray(scope.items) ? scope.items : []
      if (!items.some((item) => isObject(item) && textOf(item.ticketId) === ticketId)) continue
      if (scope.archived === true) archivedHits.push(scope)
      else liveHits.push(scope)
    }
    const detailsOf = (rows) => {
      const scopeIds = []
      const leads = []
      for (const scope of rows) {
        const id = textOf(scope.id)
        if (id !== '' && !scopeIds.includes(id)) scopeIds.push(id)
        const lead = textOf(scope.leadSessionId)
        if (lead !== '' && !leads.includes(lead)) leads.push(lead)
      }
      return {
        scopeIds: scopeIds.slice(0, CHAIN_AUTHORITY_MAX_DETAILS),
        leads: leads.slice(0, CHAIN_AUTHORITY_MAX_DETAILS),
      }
    }
    if (liveHits.length > 0) {
      const { scopeIds, leads } = detailsOf(liveHits)
      const snapshotStale = snapshotScopeId !== '' && !scopeIds.includes(snapshotScopeId)
      if (leads.length > 1) {
        return { ...base, code: 'scope-bind-ambiguous', via: 'item', scopeIds, leads, snapshotScopeId, snapshotStale }
      }
      if (leads.length === 0) {
        return { ...base, code: 'scope-lead-unset', via: 'item', scopeIds, leads, snapshotScopeId, snapshotStale }
      }
      const lead = leads[0]
      const owner = liveHits.find((scope) => textOf(scope.leadSessionId) === lead)
      const scopeId = textOf(owner?.id)
      return {
        ok: true,
        via: 'item',
        scopeId,
        leadSessionId: lead,
        code: null,
        scopeIds,
        leads,
        snapshotScopeId,
        snapshotStale: snapshotScopeId !== '' && snapshotScopeId !== scopeId,
      }
    }
    if (archivedHits.length > 0) {
      const { scopeIds, leads } = detailsOf(archivedHits)
      return { ...base, code: 'scope-archived', via: 'item', scopeIds, leads, snapshotScopeId }
    }
    if (snapshotScopeId === '') return { ...base, code: 'scope-missing' }
    const snapshotRow = scopes.find((scope) => isObject(scope) && textOf(scope.id) === snapshotScopeId)
    if (!isObject(snapshotRow)) return { ...base, code: 'scope-missing', snapshotScopeId }
    if (snapshotRow.archived === true) return { ...base, code: 'scope-archived', scopeId: snapshotScopeId, snapshotScopeId }
    const lead = textOf(snapshotRow.leadSessionId)
    if (lead === '') return { ...base, code: 'scope-lead-unset', scopeId: snapshotScopeId, snapshotScopeId }
    return {
      ok: true,
      via: 'snapshot',
      scopeId: snapshotScopeId,
      leadSessionId: lead,
      code: null,
      scopeIds: [snapshotScopeId],
      leads: [lead],
      snapshotScopeId,
      snapshotStale: false,
    }
  } catch {
    return { ...base, code: 'internal' }
  }
}
