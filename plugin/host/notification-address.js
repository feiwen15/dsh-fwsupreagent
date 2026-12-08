/**
 * notification-address.js — 早期版本 R8
 * **lead 定向通知目标解析单一来源**（安装门 INSTALLGATE / 失败上报秘书层 / scope 收口门 / 升级秘书通知
 * / 无归属 workspace 级 lead 通知共用；⛔ 不另造第二套候选）。
 *
 * 缺陷背景（真机只读证据）：
 *  - 安装门事故链：`chain.originSessionId=6ca1ac8e…`（=链创建总管，不是 lead）、
 *    `chain.ownerSessionId=session-eef74f28…`（正确 lead 目标）、`state.leadSession=session-4e43d869…`
 *    （最近接入的另一个 lead = 实际错投目标）⇒ 旧实现取「最近接入 lead」串台。
 *  - scope 收口事故：`events.jsonl` 两条 `scope/closure-check`（scope `早期范围`）`injected.sessionId`
 *    = 另一个 lead `session-4e43d869…`，而 `state.scopes[].createdBy=session-eef74f28…`（正确目标）。
 *
 * 口径（本模块 = 唯一解析口径；复用 `injection-address.js` 的账本过滤/候选审计，⛔ 不新造机制）：
 *   ⓪ 记录/事件自带来源会话（`originSessionId`/`callerSessionId`/`createdBy`/`by` 等；因果来源优先）；
 *   ① scope 归属：`scope.leadSessionId`（A4a 权威合并；createdBy 只写不判）→ 该 scope 绑定链的 `chain.ownerSessionId`；
 *   ② 链归属：`chain.ownerSessionId` → `ticket.originSessionId`（该链环票）→ 排链工单 origin；
 *      ⛔ `chain.originSessionId` 只记录发起者历史，**不参与判定**；
 *   ③ 票（无链）：`ticket.originSessionId`（须为有效 lead）；
 *   ④ 无归属 workspace 级通知：**结构化 fail-closed**（见下段；单例兜底已删除）。
 *   **有效 lead 判定** = `injectionAddressEligibleOf`（非账本总管/执行者、非 `worker-*`）**且**不在已归档集合
 *   （registry.archivedSessionIds / `state.chains[].managers[].archivedAt` / `state.managers[].archivedAt|archived`）。
 * 归属候选全部不可解析/已归档 ⇒ **结构化 fail-closed**（R1/T-20261205-676 用户裁定「兜底是建立 scope
 * 那个会话，实在不行就报错都行」）：返回 `{ok:false, code, considered, nextActions}`，码区分
 * `scope-lead-missing/-archived/-invalid` 与 `no-attribution`；⛔ 不再回退全局工作区 lead（单例已删除）。
 *
 * 约束：零 `@deepseek-ai/*` import；纯逻辑（不写 state/不发事件）；永不抛。
 */

import { effectiveChainOwnerOf } from './chain-authority.js'
import { injectionAddressEligibleOf } from './injection-address.js'

/** 归属/回退来源标签（审计/事件/账本可读；顺序=口径优先级）。 */
export const NOTIFICATION_TARGET_SOURCES = Object.freeze({
  RECORDED_SOURCE: 'recorded-source',
  /** @deprecated 仅保留兼容；scope 权威已合并到 `leadSessionId`（见 SCOPE_LEAD），createdBy 不再参与判定。 */
  SCOPE_CREATED_BY: 'scope-created-by',
  SCOPE_LEAD: 'scope-lead',
  SCOPE_CHAIN_OWNER: 'scope-chain-owner',
  CHAIN_OWNER: 'chain-owner',
  TICKET_ORIGIN: 'ticket-origin',
  CHAIN_ASSIGNMENT_TICKET: 'chain-assignment-ticket',
  CHAIN_ORIGIN: 'chain-origin',
  LEAD_SESSION_FALLBACK: 'lead-session-fallback',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const trimOf = (value) => textOf(value).trim()

/** id 集合归一（string / iterable / Set；空值剔除；永不抛）。 */
function idSetOf(values) {
  const out = new Set()
  try {
    if (values === null || values === undefined) return out
    if (values instanceof Set) {
      for (const value of values) {
        const id = trimOf(value)
        if (id !== '') out.add(id)
      }
      return out
    }
    if (typeof values === 'string') {
      const id = trimOf(values)
      if (id !== '') out.add(id)
      return out
    }
    if (typeof values[Symbol.iterator] !== 'function') return out
    for (const value of values) {
      const id = trimOf(value)
      if (id !== '') out.add(id)
    }
  } catch {
    /* fail-soft：集合不可读 ⇒ 不排除 */
  }
  return out
}

// ---------------------------------------------------------------------------
// 通知可追踪字段白名单（早期版本 R8b 收敛口径 → 早期版本 R2-A1 单一实现）
// ---------------------------------------------------------------------------

/** text 口径白名单（字符串字段 `textOf` 非空才落；watchdog/压缩/收口 既有口径）。 */
export const NOTIFICATION_TRACE_TEXT_FIELDS = Object.freeze(['targetSessionId', 'sourceSessionId', 'tracePath', 'resolvedVia'])
/** raw 口径白名单（`!== undefined` 即原样落，含 null/false 与 ok/code；chain-driver 既有口径）。 */
export const NOTIFICATION_TRACE_RAW_FIELDS = Object.freeze(['targetSessionId', 'sourceSessionId', 'tracePath', 'resolvedVia', 'ok', 'code'])
/** `projectObjectRefs` 投影键（压缩委派事件既有口径：三键恒在，缺失 ⇒ null）。 */
export const NOTIFICATION_TRACE_OBJECT_REF_FIELDS = Object.freeze(['chainId', 'ticketId', 'scopeId'])

/**
 * 追踪字段白名单选择器（**单一实现**；chain-driver / watchdog-runner / compression-delegation /
 * scope-closure 共用；事件字段只增不改、旧事件逐字兼容）。
 *
 * 口径：
 *  - `mode:'text'`（缺省）⇒ 字符串字段 `textOf` 非空才复制；`trim:false` 可保留首尾空白
 *    （= compression-delegation 旧本地 `textOf` 口径；其余调用点旧口径均为 status-normalize 的 trim 版）；
 *  - `mode:'raw'` ⇒ `!== undefined` 即原样复制（chain-driver 的 ok/code/null 透传口径）；
 *  - `fields` ⇒ 显式字段子集（缺省按 mode 取 {@link NOTIFICATION_TRACE_TEXT_FIELDS} /
 *    {@link NOTIFICATION_TRACE_RAW_FIELDS}）；
 *  - `projectObjectRefs:true` ⇒ `objectRefs` 投影为 `{chainId,ticketId,scopeId}`（缺省原样深引用）；
 *  - `legacy === true` ⇒ 四调用点同口径追加 `legacy:true`。
 *
 * @param {object} [source] 审计来源（事件/记录/注入器返回值）
 * @param {{mode?:'text'|'raw', fields?:string[], projectObjectRefs?:boolean, trim?:boolean}} [options]
 * @returns {object} 白名单投影（入参非法 ⇒ `{}`；永不抛）
 */
export function pickNotificationTraceFields(source, options = {}) {
  const input = isObject(source) ? source : {}
  const opts = isObject(options) ? options : {}
  const raw = opts.mode === 'raw'
  const trim = opts.trim !== false
  const fields = Array.isArray(opts.fields) ? opts.fields : (raw ? NOTIFICATION_TRACE_RAW_FIELDS : NOTIFICATION_TRACE_TEXT_FIELDS)
  const out = {}
  for (const field of fields) {
    if (field === 'objectRefs' || field === 'legacy') continue
    if (raw) {
      if (input[field] !== undefined) out[field] = input[field]
      continue
    }
    const rawValue = textOf(input[field])
    const value = trim ? rawValue.trim() : rawValue
    if (value !== '') out[field] = value
  }
  if (isObject(input.objectRefs)) {
    if (opts.projectObjectRefs === true) {
      const refs = {}
      for (const field of NOTIFICATION_TRACE_OBJECT_REF_FIELDS) refs[field] = textOf(input.objectRefs[field]) || null
      out.objectRefs = refs
    } else {
      out.objectRefs = input.objectRefs
    }
  }
  if (input.legacy === true) out.legacy = true
  return out
}

/**
 * 已归档会话集合（复用既有来源；⛔ 不新造 state 字段）：
 *  - 调用方注入的 registry 集合（生产=`deps.archivedSessionIds` = workspaceRegistry.archivedSessionIds）；
 *  - `state.chains[].managers[].archivedAt`（环总管归档写入）；
 *  - `state.managers[].archivedAt` / `archived:true`（旧/兼容形状）。
 * @param {object} state
 * @param {Iterable<string>|string} [extraArchivedIds]
 * @returns {Set<string>}
 */
export function notificationArchivedSessionIdsOf(state, extraArchivedIds) {
  const out = idSetOf(extraArchivedIds)
  const doc = isObject(state) ? state : {}
  try {
    const chains = isObject(doc.chains) ? doc.chains : {}
    for (const chain of Object.values(chains)) {
      if (!isObject(chain) || !Array.isArray(chain.managers)) continue
      for (const row of chain.managers) {
        if (!isObject(row)) continue
        const archived = trimOf(row.archivedAt) !== '' || row.archived === true
        if (!archived) continue
        const id = trimOf(row.sessionId)
        if (id !== '') out.add(id)
      }
    }
  } catch {
    /* fail-soft */
  }
  try {
    const managers = Array.isArray(doc.managers) ? doc.managers : []
    for (const row of managers) {
      if (!isObject(row)) continue
      const archived = trimOf(row.archivedAt) !== '' || row.archived === true
      if (!archived) continue
      const id = trimOf(row.sessionId)
      if (id !== '') out.add(id)
    }
  } catch {
    /* fail-soft */
  }
  return out
}

/**
 * 有效 lead 目标判定（fail-closed；复用 injection-address 的账本过滤 + 已归档排除）。
 * @param {object} state
 * @param {unknown} sessionId
 * @param {Set<string>} [archivedIds] 已归档集合（缺省按 state 现有来源计算）
 * @returns {{ok:boolean, code:string, role?:string}}
 */
export function notificationTargetEligibleOf(state, sessionId, archivedIds) {
  const id = trimOf(sessionId)
  if (id === '') return { ok: false, code: 'no-session-id' }
  let eligible
  try {
    eligible = injectionAddressEligibleOf(isObject(state) ? state : {}, id)
  } catch {
    return { ok: false, code: 'eligibility-check-failed' }
  }
  if (eligible.ok !== true) return { ok: false, code: textOf(eligible.code) || 'ineligible-session' }
  const archived = archivedIds instanceof Set ? archivedIds : notificationArchivedSessionIdsOf(state)
  if (archived.has(id)) return { ok: false, code: 'archived-session' }
  return { ok: true, code: 'ok', role: 'lead/root' }
}

/**
 * 按归属对象解析通知目标（纯函数；命中即停；永不抛）。
 *
 * 早期版本 R4-B1：新增数组扩展字段（`chainIds/ticketIds/scopeIds`）——单值字段语义逐字保持，
 * 数组位置供统一漏斗把 trace 展开的中间量引用（followup/escalation/closure/…）接入**同一个**归属解析。
 * 早期版本 R4-B1 attempt2：补回 trace 既有两条解析路径（候选来源，非选择权威变更）：
 *  ① `ref`（票号/链号）按 state 反查展开（与 `traceOriginSession` 同口径）；
 *  ② 票内链跳：`ticket.chainId` **逐票交错**接入（`chain.ownerSessionId` 先于票 origin；与 trace 同序）。
 * ⇒ 只给 `{ticketId}`/`{ref}` 的上下文不再丢候选、漂移到 legacy leadSession 兜底。
 *
 * @param {object} state workspace state 文档（只读）
 * @param {object} ctx
 * @param {string[]} [ctx.originSessionIds] 记录/事件自带来源会话（`originSessionId`/`callerSessionId`/`createdBy`/`by`；因果来源优先）
 * @param {string} [ctx.scopeId] scope id（按 state.scopes 反查 createdBy/绑定链）
 * @param {string} [ctx.scopeLeadSessionId] 显式 scope.leadSessionId（优先于 scopeId 反查；createdBy 不参与）
 * @param {string[]} [ctx.scopeChainIds] 显式 scope 绑定链 id（∪ scope.items[].chainId）
 * @param {string} [ctx.chainId]
 * @param {string[]} [ctx.chainIds] 附加链候选（去重保序；单值 `chainId` 在前）
 * @param {string} [ctx.ticketId]
 * @param {string[]} [ctx.ticketIds] 附加票候选（去重保序；单值 `ticketId` 在前）
 * @param {string} [ctx.ref] 对象引用（票号/链号；按 state 反查展开为票/链候选，与 `traceOriginSession` 同口径）
 * @param {string[]} [ctx.scopeIds] 附加 scope 候选（去重保序；单值 `scopeId` 在前）
 * @param {Set<string>} [ctx.archivedIds] 已归档集合（缺省按 state 来源）
 * @param {Iterable<string>|string} [ctx.archivedSessionIds] registry 已归档集合（构造 archivedIds 用）
 * @returns {{ok:boolean, sessionId:string, source:string, role?:string, considered:Array<object>, code:string|null}}
 */
export function resolveAttributedNotificationTargetOf(state, ctx = {}) {
  const doc = isObject(state) ? state : {}
  const c = isObject(ctx) ? ctx : {}
  const considered = []
  try {
    const archivedIds = c.archivedIds instanceof Set
      ? c.archivedIds
      : notificationArchivedSessionIdsOf(doc, c.archivedSessionIds)
    const accept = (via, rawSessionId, ref) => {
      const id = trimOf(rawSessionId)
      if (id === '') {
        considered.push({ via, sessionId: '', accepted: false, reason: 'missing', ref: ref ?? null })
        return undefined
      }
      const verdict = notificationTargetEligibleOf(doc, id, archivedIds)
      if (verdict.ok !== true) {
        considered.push({ via, sessionId: id, accepted: false, reason: verdict.code, ref: ref ?? null })
        return undefined
      }
      considered.push({ via, sessionId: id, accepted: true, reason: 'ok', ref: ref ?? null })
      return { sessionId: id, source: via, role: verdict.role }
    }
    const tickets = isObject(doc.tickets) ? doc.tickets : {}
    const chains = isObject(doc.chains) ? doc.chains : {}
    const scopesList = Array.isArray(doc.scopes) ? doc.scopes : []
    /**
     * 早期版本 R4-B1：单值字段 + 数组扩展字段（`chainIds/ticketIds/scopeIds`）归一为
     * 有序去重候选表（单值在前 ⇒ 既有单字段调用语义逐字保持；数组仅漏斗把 trace 展开的中间量引用接入）。
     */
    const idListOf = (single, list) => {
      const out = []
      const push = (value) => {
        const id = trimOf(value)
        if (id !== '' && !out.includes(id)) out.push(id)
      }
      push(single)
      for (const value of Array.isArray(list) ? list : []) push(value)
      return out
    }
    const chainIdList = idListOf(c.chainId, c.chainIds)
    const ticketIdList = idListOf(c.ticketId, c.ticketIds)
    const scopeIdList = idListOf(c.scopeId, c.scopeIds)
    const pushUniqueId = (list, value) => {
      const id = trimOf(value)
      if (id !== '' && !list.includes(id)) list.push(id)
    }
    // 早期版本 R4-B1 attempt2：`ref`（票号/链号）展开 —— 与 `traceOriginSession` 的 ref
    // 解析同口径（按 state 反查票/链；⛔ 不丢 trace 既有候选路径）。
    const refId = trimOf(c.ref)
    if (refId !== '') {
      if (isObject(tickets[refId])) pushUniqueId(ticketIdList, refId)
      if (isObject(chains[refId])) pushUniqueId(chainIdList, refId)
    }
    // 早期版本 R4-B1 attempt2：票候选行（票内链跳在 ②b **逐票交错**处理，与
    // `traceOriginSession` ③ 同口径：`ticket.chainId → chain.ownerSessionId` 先于 `ticket.originSessionId`）。
    const ticketRows = ticketIdList.map((id) => ({ id, ticket: isObject(tickets[id]) ? tickets[id] : undefined }))
    const acceptedHit = (hit) => ({ ok: true, sessionId: hit.sessionId, source: hit.source, role: hit.role, considered, code: null })
    // ⓪ 记录/事件自带来源会话（因果来源优先；须有效 lead，过滤总管/执行者/已归档）。
    for (const recordedId of Array.isArray(c.originSessionIds) ? c.originSessionIds : []) {
      const recordedHit = accept(NOTIFICATION_TARGET_SOURCES.RECORDED_SOURCE, recordedId, 'recorded-source')
      if (recordedHit !== undefined) return acceptedHit(recordedHit)
    }
    // ① scope 归属：**只认 `scope.leadSessionId`**（A4a 权威合并：createdBy 只写不判）。
    const explicitScopeLead = trimOf(c.scopeLeadSessionId)
    if (explicitScopeLead !== '') {
      const hit = accept(NOTIFICATION_TARGET_SOURCES.SCOPE_LEAD, explicitScopeLead, trimOf(c.scopeId) || 'leadSessionId')
      if (hit !== undefined) return acceptedHit(hit)
    } else {
      for (const scopeId of scopeIdList) {
        const scopeRow = scopesList.find((row) => isObject(row) && trimOf(row.id) === scopeId)
        if (scopeRow === undefined) {
          considered.push({ via: NOTIFICATION_TARGET_SOURCES.SCOPE_LEAD, sessionId: '', accepted: false, reason: 'scope-missing', ref: scopeId })
          continue
        }
        const scopeLead = trimOf(scopeRow.leadSessionId)
        if (scopeLead === '') {
          considered.push({ via: NOTIFICATION_TARGET_SOURCES.SCOPE_LEAD, sessionId: '', accepted: false, reason: 'scope-lead-missing', ref: scopeId })
          continue
        }
        const hit = accept(NOTIFICATION_TARGET_SOURCES.SCOPE_LEAD, scopeLead, scopeId)
        if (hit !== undefined) return acceptedHit(hit)
      }
    }
    // ①b scope 绑定链 ownerSessionId（显式 scopeChainIds 在前，其次各 scope.items[].chainId）
    const boundChainIdList = []
    const pushBoundChain = (value) => {
      const id = trimOf(value)
      if (id !== '' && !boundChainIdList.includes(id)) boundChainIdList.push(id)
    }
    for (const value of Array.isArray(c.scopeChainIds) ? c.scopeChainIds : []) pushBoundChain(value)
    for (const scopeId of scopeIdList) {
      const scopeRow = scopesList.find((row) => isObject(row) && trimOf(row.id) === scopeId)
      try {
        for (const item of Array.isArray(scopeRow?.items) ? scopeRow.items : []) if (isObject(item)) pushBoundChain(item.chainId)
      } catch {
        /* fail-soft */
      }
    }
    for (const boundChainId of boundChainIdList) {
      const boundChain = isObject(chains[boundChainId]) ? chains[boundChainId] : undefined
      const hit = accept(NOTIFICATION_TARGET_SOURCES.SCOPE_CHAIN_OWNER, effectiveChainOwnerOf(boundChain, doc), boundChainId)
      if (hit !== undefined) return acceptedHit(hit)
    }
    // ② 链归属：ownerSessionId（按候选链顺序）→ 环票 origin → 排链工单 origin。
    // ⛔ A4b：`chain.originSessionId` 只记录发起者历史，不再参与任何投递判定（单点见 chain-authority.js）。
    const chainRows = chainIdList.map((id) => ({ id, chain: isObject(chains[id]) ? chains[id] : undefined }))
    for (const row of chainRows) {
      if (row.chain === undefined) {
        considered.push({ via: NOTIFICATION_TARGET_SOURCES.CHAIN_OWNER, sessionId: '', accepted: false, reason: 'chain-missing', ref: row.id })
        continue
      }
      const ownerHit = accept(NOTIFICATION_TARGET_SOURCES.CHAIN_OWNER, effectiveChainOwnerOf(row.chain, doc), row.chain.id ?? row.id)
      if (ownerHit !== undefined) return acceptedHit(ownerHit)
    }
    // ②b 票归属（**逐票交错**，与 traceOriginSession ③ 同口径）：票内链跳 `ticket.chainId → chain.ownerSessionId`
    // 优先于票 origin；显式链候选已在 ②a 尝试过（⛔ 不重复、不丢 trace 既有解析路径）。
    const attemptedTicketChainIds = new Set()
    for (const row of chainRows) {
      if (row.chain === undefined) continue
      attemptedTicketChainIds.add(trimOf(row.chain.id) || row.id)
    }
    for (const row of ticketRows) {
      if (row.ticket === undefined) {
        considered.push({ via: NOTIFICATION_TARGET_SOURCES.TICKET_ORIGIN, sessionId: '', accepted: false, reason: 'ticket-missing', ref: row.id })
        continue
      }
      const ticketChainId = trimOf(row.ticket.chainId)
      if (ticketChainId !== '' && attemptedTicketChainIds.has(ticketChainId) !== true && isObject(chains[ticketChainId])) {
        attemptedTicketChainIds.add(ticketChainId)
        const ticketChainHit = accept(NOTIFICATION_TARGET_SOURCES.CHAIN_OWNER, effectiveChainOwnerOf(chains[ticketChainId], doc), trimOf(chains[ticketChainId].id) || ticketChainId)
        if (ticketChainHit !== undefined) return acceptedHit(ticketChainHit)
      }
      const ticketHit = accept(NOTIFICATION_TARGET_SOURCES.TICKET_ORIGIN, row.ticket.originSessionId, row.ticket.id ?? row.id)
      if (ticketHit !== undefined) return acceptedHit(ticketHit)
    }
    for (const row of chainRows) {
      if (row.chain === undefined) continue
      const assignmentId = trimOf(row.chain.parentAssignmentTicketId)
      if (assignmentId === '') continue
      const assignment = isObject(tickets[assignmentId]) ? tickets[assignmentId] : undefined
      const assignmentHit = accept(NOTIFICATION_TARGET_SOURCES.CHAIN_ASSIGNMENT_TICKET, assignment?.originSessionId, assignmentId)
      if (assignmentHit !== undefined) return acceptedHit(assignmentHit)
    }
    return { ok: false, sessionId: '', source: '', code: 'notification-unattributed', considered }
  } catch {
    return { ok: false, sessionId: '', source: '', code: 'notification-address-failed', considered }
  }
}

/**
 * 统一 lead 定向通知目标解析（async；永不抛）。
 *
 * 归属解析命中 ⇒ `{ok:true, resolvedVia:'attributed', legacy:false}`；
 * 不可解析/已归档 ⇒ **结构化 fail-closed**：`{ok:false, code, considered, nextActions}`（调用方零投递 +
 * 既有事件留痕）；⛔ 不再回退全局工作区 lead（`resolveLead`/`state.leadSession` 单例已删除）。
 *
 * @param {object} state
 * @param {object} ctx 归属上下文（同 `resolveAttributedNotificationTargetOf`）+ `workspace`
 * @returns {Promise<{ok:boolean, sessionId:string, source:string, role?:string, validated:boolean,
 *   resolvedVia:'attributed'|'none', fallbackReason?:string, legacy:boolean,
 *   code:string|null, considered:Array<object>, nextActions?:string[]}>}
 */
export async function resolveNotificationTargetOf(state, ctx = {}, deps = {}) {
  const doc = isObject(state) ? state : {}
  const c = isObject(ctx) ? ctx : {}
  const attributed = resolveAttributedNotificationTargetOf(doc, c)
  if (attributed.ok === true && attributed.sessionId !== '') {
    return {
      ok: true,
      sessionId: attributed.sessionId,
      source: attributed.source,
      role: attributed.role ?? 'lead/root',
      validated: true,
      resolvedVia: 'attributed',
      legacy: false,
      code: null,
      considered: attributed.considered,
    }
  }
  const considered = Array.isArray(attributed.considered) ? [...attributed.considered] : []
  const archivedIds = c.archivedIds instanceof Set
    ? c.archivedIds
    : notificationArchivedSessionIdsOf(doc, c.archivedSessionIds)
  // R1（T-20261205-676，用户裁定「兜底是建立scope那个会话，实在不行就报错都行」）：
  // 归属候选全部不可解析 ⇒ **fail-closed**（⛔ 不再回退 state.leadSession / 工作区最近 root / panelTidy / 顶层票链）。
  // 码：scope 缺失/lead 空 ⇒ scope-lead-missing；已归档 ⇒ scope-lead-archived；非 root/账本会话 ⇒ scope-lead-invalid；
  // 无任何归属证据 ⇒ no-attribution。附 nextActions（可执行修法）；调用方零投递 + 既有事件留痕。
  const lastScopeFailure = considered.slice().reverse().find((row) => isObject(row)
    && trimOf(row.via) === NOTIFICATION_TARGET_SOURCES.SCOPE_LEAD
    && row.accepted === false)
  const failureReason = trimOf(lastScopeFailure?.reason)
  const code = failureReason === 'scope-missing' || failureReason === 'scope-lead-missing'
    ? 'scope-lead-missing'
    : (failureReason === 'archived-session' ? 'scope-lead-archived'
      : (failureReason !== '' ? 'scope-lead-invalid' : 'no-attribution'))
  return {
    ok: false,
    sessionId: '',
    source: '',
    validated: false,
    resolvedVia: 'none',
    legacy: false,
    code,
    attributedCode: trimOf(attributed.code) || 'notification-unattributed',
    considered,
    nextActions: [
      '为对象所属未归档 scope 设置 leadSessionId（新建 scope 用 scope_create 显式 lead；既有 scope 改 lead 用 superagent_handover）后重试',
      '或提供显式因果来源（originSessionId/callerSessionId/createdBy/chain.ownerSessionId/ticket.originSessionId）',
      '⛔ 全局工作区 lead（已删除）不再作为兜底目标',
    ],
  }
}

// ===========================================================================
// 早期版本 R8b（收敛版）
//
// 目标：任意 lead 定向通知/中间量（链、工单、授权 scope、followup/escalation/installGate/closure 引用）
// 都能沿对象引用回溯到**最初会话**；回溯不到 ⇒ 可见失败 `code=notify-target-unresolvable`
// （⛔ 不静默 null、⛔ 不猜「最近 lead」）。数据不用填：不要求写入口补来源字段、不回填历史数据。
//
// 单一来源 = 本模块（⛔ 不另造第二套）：
//  - `traceOriginSession(state, input)`：纯函数回溯解析（对象引用 → 最初会话）；
//  - `createNotificationFunnel(deps)`：单一漏斗 `notifyLead`（回溯解析 → 注入 → 既有事件 kind 留痕）。
// ===========================================================================

/** 回溯不到投递目标时的可见失败 code（⛔ 不静默 null、⛔ 不猜最近 lead）。 */
export const NOTIFICATION_UNRESOLVABLE_CODE = 'notify-target-unresolvable'

/** 回溯/漏斗 `resolvedVia` 枚举（审计/事件可读；复用既有事件 kind，字段可选追加）。 */
export const NOTIFICATION_TRACE_VIA = Object.freeze({
  EXPLICIT: 'explicit',
  CHAIN_OWNER: 'chainOwner',
  TICKET_ORIGIN: 'ticketOrigin',
  /** @deprecated 兼容旧审计值；scope 权威已合并到 `SCOPE_LEAD`。 */
  SCOPE_CREATED_BY: 'scopeCreatedBy',
  SCOPE_LEAD: 'scopeLead',
  SCOPE_CHAIN_OWNER: 'scopeChainOwner',
  LEGACY_FALLBACK: 'legacyFallback',
  /**
   * 早期版本 R6-K：**活动 lead 兜底**（因果目标已归档/
   * 不可达/缺失 ⇒ 改投该 workspace 最近活跃 lead；trace 必须可见本值 + `fallbackReason`
   * ∈ `archived|unreachable|missing`）。仅 K 变化通知（`watchdog-runner.js`）使用；旧值逐字不变。
   */
  FALLBACK_ACTIVE_LEAD: 'fallback-active-lead',
  /**
   * 早期版本 R6-K：**活动 lead 直选**（无因果对象的 workspace 级通知，如 15min 周期摘要：
   * 目标=最近活跃 lead，活动读数/校验型 resolver 选出）。与旧 `legacyFallback` 区分：不是历史
   * `state.leadSession` 继承，而是当前活动选择（trace 可见）；family=fallback（非因果归属）。
   */
  ACTIVE_LEAD: 'active-lead',
  NONE: 'none',
})

// ---------------------------------------------------------------------------
// 早期版本 R4-B1：**双管线/双枚举收敛** —— 归属解析（NOTIFICATION_TARGET_SOURCES）与
// 回溯解析（NOTIFICATION_TRACE_VIA）共用一张合并 via 词表：attribution 是**选择权威**，trace 只做
// **路径描述**；事件/审计里的 resolvedVia 统一按本表归一（值逐字兼容既有事件，⛔ 不改旧值）。
// ---------------------------------------------------------------------------

/** 归属来源 → 合并 via 值（旧两套枚举的同一语义折叠为同一词；值=既有 trace 侧词表，事件兼容）。 */
const NOTIFICATION_SOURCE_TO_VIA = Object.freeze({
  [NOTIFICATION_TARGET_SOURCES.RECORDED_SOURCE]: NOTIFICATION_TRACE_VIA.EXPLICIT,
  [NOTIFICATION_TARGET_SOURCES.SCOPE_CREATED_BY]: NOTIFICATION_TRACE_VIA.SCOPE_CREATED_BY,
  [NOTIFICATION_TARGET_SOURCES.SCOPE_LEAD]: NOTIFICATION_TRACE_VIA.SCOPE_LEAD,
  [NOTIFICATION_TARGET_SOURCES.SCOPE_CHAIN_OWNER]: NOTIFICATION_TRACE_VIA.SCOPE_CHAIN_OWNER,
  [NOTIFICATION_TARGET_SOURCES.CHAIN_OWNER]: NOTIFICATION_TRACE_VIA.CHAIN_OWNER,
  [NOTIFICATION_TARGET_SOURCES.TICKET_ORIGIN]: NOTIFICATION_TRACE_VIA.TICKET_ORIGIN,
  [NOTIFICATION_TARGET_SOURCES.CHAIN_ASSIGNMENT_TICKET]: 'chainAssignmentTicket',
  [NOTIFICATION_TARGET_SOURCES.CHAIN_ORIGIN]: 'chainOrigin',
  [NOTIFICATION_TARGET_SOURCES.LEAD_SESSION_FALLBACK]: NOTIFICATION_TRACE_VIA.LEGACY_FALLBACK,
})

/**
 * 合并后单一 via 词表（R1-03；两套旧枚举保留为兼容别名，调用方新代码用本表）。
 * 取值 = 既有事件里已出现的字符串（chainOwner/ticketOrigin/…/lead-session-fallback），**不改旧值**。
 */
export const NOTIFICATION_VIA = Object.freeze({
  EXPLICIT: NOTIFICATION_TRACE_VIA.EXPLICIT,
  RECORDED_SOURCE: NOTIFICATION_TARGET_SOURCES.RECORDED_SOURCE,
  SCOPE_CREATED_BY: NOTIFICATION_TRACE_VIA.SCOPE_CREATED_BY,
  SCOPE_LEAD: NOTIFICATION_TRACE_VIA.SCOPE_LEAD,
  SCOPE_CHAIN_OWNER: NOTIFICATION_TRACE_VIA.SCOPE_CHAIN_OWNER,
  CHAIN_OWNER: NOTIFICATION_TRACE_VIA.CHAIN_OWNER,
  CHAIN_ASSIGNMENT_TICKET: 'chainAssignmentTicket',
  CHAIN_ORIGIN: 'chainOrigin',
  TICKET_ORIGIN: NOTIFICATION_TRACE_VIA.TICKET_ORIGIN,
  LEAD_SESSION_FALLBACK: NOTIFICATION_TARGET_SOURCES.LEAD_SESSION_FALLBACK,
  LEGACY_FALLBACK: NOTIFICATION_TRACE_VIA.LEGACY_FALLBACK,
  FALLBACK_ACTIVE_LEAD: NOTIFICATION_TRACE_VIA.FALLBACK_ACTIVE_LEAD,
  ACTIVE_LEAD: NOTIFICATION_TRACE_VIA.ACTIVE_LEAD,
  NONE: NOTIFICATION_TRACE_VIA.NONE,
})

/** 归属来源 ⇒ 合并 via 值（未知/非法 ⇒ ''；永不抛）。 */
export function notificationViaFromSourceOf(source) {
  const key = trimOf(source)
  if (key === '') return ''
  // 早期版本 / F9-C R4：来源字符串可能来自事件/账本；
  // 原型键（constructor 等）不命中映射 ⇒ ''（⛔ 不返回 Function 当 via）。
  return Object.hasOwn(NOTIFICATION_SOURCE_TO_VIA, key) ? NOTIFICATION_SOURCE_TO_VIA[key] : ''
}

/**
 * 合并 via 家族（选择语义=attributed / fallback / none）：双层读者（事件/看板/门禁）只看家族，
 * 不按两套旧枚举分支。永不抛。
 * @param {unknown} via
 * @returns {'attributed'|'fallback'|'none'}
 */
export function notificationViaFamilyOf(via) {
  const value = trimOf(via)
  if (value === NOTIFICATION_TRACE_VIA.NONE || value === '') return 'none'
  if (value === NOTIFICATION_TRACE_VIA.LEGACY_FALLBACK
    || value === NOTIFICATION_TARGET_SOURCES.LEAD_SESSION_FALLBACK
    || value === NOTIFICATION_TRACE_VIA.FALLBACK_ACTIVE_LEAD
    || value === NOTIFICATION_TRACE_VIA.ACTIVE_LEAD
    || value === 'attributed') return 'fallback'
  return 'attributed'
}

/**
 * 通知审计四字段（早期版本 R4-B1；**单一构造点**，基于 `pickNotificationTraceFields` 白名单，
 * ⛔ 不另造第二套复制口径）：从统一解析结果/注入审计对象生成
 * `{targetSessionId, tracePath, objectRefs, resolvedVia}`（+ sourceSessionId/legacy 可选）。
 * 字段永远齐（解析不到目标 ⇒ targetSessionId:null / tracePath:'' / objectRefs 三键 null / resolvedVia:'none'；
 * **无 target 且无任何显式 via/source 的空审计 ⇒ 'none'**（⛔ 不默认 explicit；attempt2 审阅阻断 B2 修正）；
 * resolvedVia 按合并 via 表归一）。永不抛。
 * @param {object} [input] 解析结果（`resolveNotificationTargetOf`/`traceOriginSession`/漏斗结果）或审计对象
 * @returns {{targetSessionId:string|null, sourceSessionId?:string, tracePath:string, objectRefs:object, resolvedVia:string, legacy?:boolean}}
 */
export function notificationTraceAuditOf(input = {}) {
  const i = isObject(input) ? input : {}
  const picked = pickNotificationTraceFields(i)
  const sessionId = trimOf(i.targetSessionId) || trimOf(i.sessionId)
  const source = trimOf(i.source)
  const resolvedViaRaw = trimOf(i.resolvedVia) || trimOf(i.traceResolvedVia)
  const legacy = i.legacy === true
  // 早期版本 R4-B1 attempt2：调用方是否提供了任何显式解析路径信息（via/source/legacy）。
  const hasExplicitViaInput = resolvedViaRaw !== '' || source !== '' || legacy === true
  let resolvedVia
  if (legacy || resolvedViaRaw === NOTIFICATION_TARGET_SOURCES.LEAD_SESSION_FALLBACK) {
    resolvedVia = NOTIFICATION_TRACE_VIA.LEGACY_FALLBACK
  } else if (resolvedViaRaw === '' || resolvedViaRaw === 'attributed') {
    // attribution 命中：来源标签 → 合并 via 词（无 source ⇒ explicit；⛔ 不改旧值）。
    // 审阅建议锁定口径：`source:'recorded-source'` ⇒ 合并 via 'explicit'（记录来源=显式因果来源）；
    // 字面 `resolvedVia:'attributed'` 只是旧解析结果标签（本归一路径按 source 折叠，产物不为字面值）。
    resolvedVia = notificationViaFromSourceOf(source) || NOTIFICATION_TRACE_VIA.EXPLICIT
  } else {
    resolvedVia = resolvedViaRaw
  }
  // 早期版本 R4-B1 attempt2：无 target 且无任何显式 via/source 信息 ⇒ 'none'。
  // 旧口径把「空审计」（如 selfcheck/suppressed 的 `injectedTo:null` 注入审计、注入未发生的 result 无 audit）
  // 默认成 'explicit'，审计读者会误判「有显式因果来源」；⛔ 不伪装。显式 via/source/legacy 输入与既有
  // `ok:false ⇒ none` 语义逐字保留（有目标/无 via 的既有事件值仍为 explicit，不改旧值）。
  if (sessionId === '' && (i.ok === false || hasExplicitViaInput !== true)) resolvedVia = NOTIFICATION_TRACE_VIA.NONE
  const tracePath = trimOf(i.tracePath) || trimOf(picked.tracePath) || trimOf(i.trace?.tracePath)
  const rawRefs = isObject(i.objectRefs) ? i.objectRefs : (isObject(i.trace?.objectRefs) ? i.trace.objectRefs : undefined)
  const objectRefs = {
    chainId: trimOf(rawRefs?.chainId) || null,
    ticketId: trimOf(rawRefs?.ticketId) || null,
    scopeId: trimOf(rawRefs?.scopeId) || null,
  }
  return {
    targetSessionId: sessionId === '' ? null : sessionId,
    ...(notificationViaFamilyOf(resolvedVia) === 'attributed' && sessionId !== '' ? { sourceSessionId: sessionId } : {}),
    tracePath,
    objectRefs,
    resolvedVia,
    ...(legacy || resolvedViaRaw === NOTIFICATION_TARGET_SOURCES.LEAD_SESSION_FALLBACK ? { legacy: true } : {}),
  }
}

/**
 * 既有事件追加用四字段（O2）：在 `notificationTraceAuditOf` 基础上只保留事件要落的可选键
 * （`sourceSessionId` 有值才落）；仍走 `pickNotificationTraceFields`（⛔ 第二套实现）。
 * @param {object} [input]
 * @returns {object}
 */
export function notificationTraceEventFieldsOf(input = {}) {
  const audit = notificationTraceAuditOf(input)
  const picked = pickNotificationTraceFields(audit)
  return {
    targetSessionId: audit.targetSessionId,
    ...(picked.sourceSessionId === undefined ? {} : { sourceSessionId: picked.sourceSessionId }),
    tracePath: audit.tracePath,
    objectRefs: audit.objectRefs,
    resolvedVia: audit.resolvedVia,
    ...(audit.legacy === true ? { legacy: true } : {}),
  }
}

const pushId = (list, value) => {
  const id = trimOf(value)
  if (id !== '' && !list.includes(id)) list.push(id)
}

/**
 * 中间量对象引用展开（纯函数；永不抛）：显式 id 字段 + followup/escalation/installGate/closure/alert/ref。
 * @param {object} input
 * @returns {{chainIds:string[], ticketIds:string[], scopeIds:string[], hops:Array<string>, ref:string}}
 */
function intermediateRefsOf(input) {
  const i = isObject(input) ? input : {}
  const chainIds = []
  const ticketIds = []
  const scopeIds = []
  const hops = []
  let ref = ''
  const pushRef = (field, kind, value, recordHop = true) => {
    const id = trimOf(value)
    if (id === '') return
    if (kind === 'chain') pushId(chainIds, id)
    else if (kind === 'ticket') pushId(ticketIds, id)
    else pushId(scopeIds, id)
    if (recordHop === true) hops.push(`${field}=${id}`)
  }
  try {
    // ① 直接 id 字段（调用方已知上下文）。
    pushRef('chainId', 'chain', i.chainId, false)
    pushRef('ticketId', 'ticket', i.ticketId, false)
    pushRef('scopeId', 'scope', i.scopeId, false)
    if (Array.isArray(i.scopeIds)) for (const id of i.scopeIds) pushRef('scopeIds', 'scope', id, false)
    const refValue = trimOf(i.ref)
    if (refValue !== '') {
      ref = refValue
      hops.push(`ref=${ref}`)
    }
    // ② followup（source.ticketId 等对象引用）。
    const followup = isObject(i.followup) ? i.followup : undefined
    if (followup !== undefined) {
      const source = isObject(followup.source) ? followup.source : undefined
      if (source !== undefined) {
        pushRef('followup.source.ticketId', 'ticket', source.ticketId)
        pushRef('followup.source.chainId', 'chain', source.chainId)
        pushRef('followup.source.scopeId', 'scope', source.scopeId)
      }
      pushRef('followup.ticketId', 'ticket', followup.ticketId)
      pushRef('followup.chainId', 'chain', followup.chainId)
      pushRef('followup.scopeId', 'scope', followup.scopeId)
    }
    // ③ escalation / installGate / alert（链/票对象引用）。
    for (const field of ['escalation', 'installGate', 'alert']) {
      const row = isObject(i[field]) ? i[field] : undefined
      if (row === undefined) continue
      pushRef(`${field}.chainId`, 'chain', row.chainId)
      pushRef(`${field}.ticketId`, 'ticket', row.ticketId)
    }
    // ④ closure（scope 对象引用）。
    const closure = isObject(i.closure) ? i.closure : undefined
    if (closure !== undefined) {
      pushRef('closure.scopeId', 'scope', closure.scopeId)
      pushRef('closure.chainId', 'chain', closure.chainId)
      pushRef('closure.ticketId', 'ticket', closure.ticketId)
    }
  } catch {
    /* fail-soft：引用对象不可读 ⇒ 用已收集的 */
  }
  return { chainIds, ticketIds, scopeIds, hops, ref }
}

/**
 * 统一回溯解析：沿中间量对象引用把「通知/记录」回溯到**最初会话**（纯函数；永不抛）。
 *
 * 顺序（用户 08:43 收敛口径）：
 *   ① 显式来源字段（originSessionId/callerSessionId/createdBy/by/sourceSessionId，须有效 lead）；
 *   ② 链归属 `chain.ownerSessionId`；
 *   ③ 票（有链 ⇒ 链 owner；无链 ⇒ `ticket.originSessionId` 且须有效 lead）；
 *   ④ scope `leadSessionId`（失效 ⇒ 其绑定链 ownerSessionId；createdBy 不参与判定）；
 *   ⑤ 中间量对象引用（followup.source.ticketId / escalation.chainId|ticketId /
 *      installGate(chainId) / closure(scopeId) / alert(chainId|ticketId) / ref）；
 *   ⑥ 回溯不到 ⇒ `{ok:false, code:'notify-target-unresolvable'}`（可见失败；⛔ 不静默、⛔ 不猜最近 lead）。
 * 每个候选过 `notificationTargetEligibleOf`（账本总管/执行者过滤 + 已归档排除，fail-closed）。
 *
 * @param {object} state workspace state 文档（只读；缺失 ⇒ 视为空文档，仍可对显式来源做有效 lead 判定）
 * @param {object} input `{originSessionId?,callerSessionId?,createdBy?,by?,sourceSessionId?,originSessionIds?,
 *   chainId?,ticketId?,scopeId?,scopeIds?,ref?,followup?,escalation?,installGate?,closure?,alert?}`
 * @param {{archivedIds?:Set<string>, archivedSessionIds?:Iterable<string>|string}} [opts]
 * @returns {{ok:boolean, sessionId:string, source:string, resolvedVia:string, tracePath:string,
 *   objectRefs:{chainId:string|null,ticketId:string|null,scopeId:string|null}, considered:Array<object>,
 *   code:string|null, legacy:boolean}}
 */
export function traceOriginSession(state, input = {}, opts = {}) {
  const doc = isObject(state) ? state : {}
  const i = isObject(input) ? input : {}
  const o = isObject(opts) ? opts : {}
  const considered = []
  const steps = []
  const objectRefs = { chainId: null, ticketId: null, scopeId: null }
  const archivedIds = o.archivedIds instanceof Set
    ? o.archivedIds
    : notificationArchivedSessionIdsOf(doc, o.archivedSessionIds)
  const tickets = isObject(doc.tickets) ? doc.tickets : {}
  const chains = isObject(doc.chains) ? doc.chains : {}
  const scopes = Array.isArray(doc.scopes) ? doc.scopes : []
  const attemptedChainIds = []
  const attemptedTicketIds = []
  const attemptedScopeIds = []

  const tryAccept = (via, label, rawId, hop, ref) => {
    const id = trimOf(rawId)
    if (id === '') {
      considered.push({ via, sessionId: '', accepted: false, reason: 'missing', ref: ref ?? null })
      return undefined
    }
    const verdict = notificationTargetEligibleOf(doc, id, archivedIds)
    if (verdict.ok !== true) {
      considered.push({ via, sessionId: id, accepted: false, reason: verdict.code, ref: ref ?? null })
      return undefined
    }
    considered.push({ via, sessionId: id, accepted: true, reason: 'ok', ref: ref ?? null })
    if (hop !== '') steps.push(hop)
    steps.push(`${label}=${id}`)
    return { sessionId: id, via }
  }
  const hitOf = (hit) => ({
    ok: true,
    sessionId: hit.sessionId,
    source: hit.via,
    resolvedVia: hit.via,
    tracePath: steps.join('→'),
    objectRefs: { ...objectRefs },
    considered,
    code: null,
    legacy: false,
  })

  try {
    // ① 显式来源字段（记录/事件自带来源会话；因果来源优先）。
    const explicitFields = [
      ['originSessionId', i.originSessionId],
      ['callerSessionId', i.callerSessionId],
      ['createdBy', i.createdBy],
      ['by', i.by],
      ['sourceSessionId', i.sourceSessionId],
    ]
    for (const [field, value] of explicitFields) {
      const hit = tryAccept(NOTIFICATION_TRACE_VIA.EXPLICIT, field, value, `explicit:${field}`, field)
      if (hit !== undefined) return hitOf(hit)
    }
    for (const value of Array.isArray(i.originSessionIds) ? i.originSessionIds : []) {
      const hit = tryAccept(NOTIFICATION_TRACE_VIA.EXPLICIT, 'originSessionIds', value, 'explicit:recorded-sources', 'originSessionIds')
      if (hit !== undefined) return hitOf(hit)
    }

    // ⑤（收集）中间量对象引用（链/票/scope）。
    const refs = intermediateRefsOf(i)
    const chainIds = [...refs.chainIds]
    const ticketIds = [...refs.ticketIds]
    const scopeIds = [...refs.scopeIds]
    // ref 可为票号/链号（按 state 反查；与旧注入寻址 contextOf 同口径）。
    if (refs.ref !== '') {
      if (isObject(tickets[refs.ref])) pushId(ticketIds, refs.ref)
      if (isObject(chains[refs.ref])) pushId(chainIds, refs.ref)
    }

    // ② 链归属：chain.ownerSessionId（⛔ 不取 chain.originSessionId——真机=链创建总管）。
    for (const chainId of chainIds) {
      if (attemptedChainIds.includes(chainId)) continue
      attemptedChainIds.push(chainId)
      const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
      if (chain === undefined) {
        considered.push({ via: NOTIFICATION_TRACE_VIA.CHAIN_OWNER, sessionId: '', accepted: false, reason: 'chain-missing', ref: chainId })
        continue
      }
      if (objectRefs.chainId === null) objectRefs.chainId = chainId
      const hop = steps.length === 0 && refs.hops.length > 0 ? `${refs.hops[0]}→chain:${chainId}` : `chain:${chainId}`
      const hit = tryAccept(NOTIFICATION_TRACE_VIA.CHAIN_OWNER, 'chain.ownerSessionId', effectiveChainOwnerOf(chain, doc), hop, chainId)
      if (hit !== undefined) return hitOf(hit)
    }

    // ③ 票归属：有链 ⇒ 链 owner；无链 ⇒ ticket.originSessionId（须为有效 lead）。
    for (const ticketId of ticketIds) {
      if (attemptedTicketIds.includes(ticketId)) continue
      attemptedTicketIds.push(ticketId)
      const ticket = isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
      if (ticket === undefined) {
        considered.push({ via: NOTIFICATION_TRACE_VIA.TICKET_ORIGIN, sessionId: '', accepted: false, reason: 'ticket-missing', ref: ticketId })
        continue
      }
      if (objectRefs.ticketId === null) objectRefs.ticketId = ticketId
      const ticketChainId = trimOf(ticket.chainId)
      const ticketRefPrefix = refs.hops.includes(`followup.source.ticketId=${ticketId}`)
        ? `followup.source.ticketId=${ticketId}→ticket:${ticketId}→`
        : `ticket:${ticketId}→`
      if (ticketChainId !== '' && !attemptedChainIds.includes(ticketChainId) && isObject(chains[ticketChainId])) {
        attemptedChainIds.push(ticketChainId)
        if (objectRefs.chainId === null) objectRefs.chainId = ticketChainId
        const hop = `${ticketRefPrefix}chain:${ticketChainId}`
        const hit = tryAccept(NOTIFICATION_TRACE_VIA.CHAIN_OWNER, 'chain.ownerSessionId', effectiveChainOwnerOf(chains[ticketChainId], doc), hop, ticketId)
        if (hit !== undefined) return hitOf(hit)
      }
      const ticketHop = refs.hops.includes(`followup.source.ticketId=${ticketId}`)
        ? `followup.source.ticketId=${ticketId}→ticket:${ticketId}`
        : `ticket:${ticketId}`
      const hit = tryAccept(NOTIFICATION_TRACE_VIA.TICKET_ORIGIN, 'ticket.originSessionId', ticket.originSessionId, ticketHop, ticketId)
      if (hit !== undefined) return hitOf(hit)
    }

    // ④ scope 归属：scope.leadSessionId（A4a 权威合并；createdBy 只写不判）→ 绑定链 ownerSessionId。
    for (const scopeId of scopeIds) {
      if (attemptedScopeIds.includes(scopeId)) continue
      attemptedScopeIds.push(scopeId)
      const scope = scopes.find((row) => isObject(row) && trimOf(row.id) === scopeId)
      if (scope === undefined) {
        considered.push({ via: NOTIFICATION_TRACE_VIA.SCOPE_LEAD, sessionId: '', accepted: false, reason: 'scope-missing', ref: scopeId })
        continue
      }
      if (objectRefs.scopeId === null) objectRefs.scopeId = scopeId
      const scopeHop = steps.length === 0 && refs.hops.length > 0 && !refs.hops[0].startsWith('scopeIds')
        ? `${refs.hops[0]}→scope:${scopeId}`
        : `scope:${scopeId}`
      const leadHit = tryAccept(NOTIFICATION_TRACE_VIA.SCOPE_LEAD, 'scope.leadSessionId', scope.leadSessionId, scopeHop, scopeId)
      if (leadHit !== undefined) return hitOf(leadHit)
      // lead 失效/缺失（或被归档/账本过滤）⇒ 绑定链 ownerSessionId。
      const boundChainIds = []
      try {
        for (const item of Array.isArray(scope.items) ? scope.items : []) {
          if (isObject(item)) pushId(boundChainIds, item.chainId)
        }
      } catch { /* fail-soft */ }
      for (const id of Array.isArray(i.scopeChainIds) ? i.scopeChainIds : []) pushId(boundChainIds, id)
      for (const boundChainId of boundChainIds) {
        if (attemptedChainIds.includes(boundChainId)) continue
        attemptedChainIds.push(boundChainId)
        const boundChain = isObject(chains[boundChainId]) ? chains[boundChainId] : undefined
        if (boundChain === undefined) continue
        if (objectRefs.chainId === null) objectRefs.chainId = boundChainId
        const hop = `scope:${scopeId}→chain:${boundChainId}`
        const hit = tryAccept(NOTIFICATION_TRACE_VIA.SCOPE_CHAIN_OWNER, 'chain.ownerSessionId', effectiveChainOwnerOf(boundChain, doc), hop, scopeId)
        if (hit !== undefined) return hitOf(hit)
      }
    }
  } catch (error) {
    return {
      ok: false,
      sessionId: '',
      source: '',
      resolvedVia: NOTIFICATION_TRACE_VIA.NONE,
      tracePath: steps.join('→'),
      objectRefs,
      considered,
      code: 'notification-trace-failed',
      legacy: false,
      message: String(error).slice(0, 300),
    }
  }

  // ⑥ 回溯不到 ⇒ **可见失败**（⛔ 不静默 null、⛔ 不猜最近 lead）。
  return {
    ok: false,
    sessionId: '',
    source: '',
    resolvedVia: NOTIFICATION_TRACE_VIA.NONE,
    tracePath: steps.join('→'),
    objectRefs,
    considered,
    code: NOTIFICATION_UNRESOLVABLE_CODE,
    legacy: false,
  }
}

/**
 * 归属 considered → 可读路径（R1-03：trace 只做路径描述；attribution 选中行没有 trace 路径时用它兜底）。
 * @param {Array<object>} considered
 * @param {string} sessionId 选中目标
 * @returns {string}
 */
function tracePathFromConsideredOf(considered, sessionId) {
  const target = trimOf(sessionId)
  const rows = Array.isArray(considered) ? considered : []
  const row = rows.find((item) => isObject(item) && item.accepted === true && trimOf(item.sessionId) === target)
  if (row === undefined) return target === '' ? '' : `target:${target}`
  const via = trimOf(row.via)
  const ref = trimOf(row.ref)
  if (via === '') return `target:${target}`
  return ref === '' ? `${via}:${target}` : `${via}:${ref}→${target}`
}

/**
 * **单一通知漏斗**：所有 lead 定向通知统一经 `notifyLead`：
 * 统一目标解析（R1-03：attribution 为选择权威、trace 只做路径描述）→ 注入（调用方注入的原语 adapter）
 *   → 既有事件 kind 留痕（`targetSessionId` + `sourceSessionId` + `tracePath` + `objectRefs` + `resolvedVia` + `ok/code`）。
 *
 * 口径：
 *  - 归属命中 ⇒ 按因果来源会话投递（⛔ 不取「最近接入 lead」）；
 *  - 无归属 ⇒ **零投递** + 可见失败码（`ok:false, code=scope-lead-*|notify-target-unresolvable`；⛔ 不猜目标）；
 *
 * deps：
 *  - `readState(workspace)` / `appendEvent(workspace,event)`（生产=`host/storage.js` 同函数）；
 *  - `inject(input)`（生产 adapter：既有注入原语 `driver.injectOnce` / `teams.injectToAgent`→`coldNotice`）；
 *  - `trace(line)` / `now()`。
 * @returns {{notifyLead:Function, resolveTarget:Function, traceOriginSession:Function}}
 */
export function createNotificationFunnel(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const injectFn = typeof d.inject === 'function' ? d.inject : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()

  /**
   * 统一通知目标解析（async；**attribution 是选择权威、trace 只做路径描述**；R1-03）。
   *
   * 管线（早期版本 R4-B1）：
   *  ① `traceOriginSession` 只产出 **tracePath/objectRefs/considered**（把中间量对象引用展开，
   * 供 attribution 管线接入；⛔ 不再由 trace 决定投递对象）；
   *  ② 选择权威 = `resolveNotificationTargetOf`（归属候选：记录来源 → scope lead → 链 → 票 → 排链工单 →
   * 链 origin；均过账本/归档过滤；无归属 ⇒ 结构化 fail-closed，⛔ 无单例兜底）；
   *  ③ 同一目标时沿用 trace 路径与 via 词（事件值逐字兼容）；不同目标时按归属 considered 构造路径。
   * 未命中 ⇒ `code=notify-target-unresolvable` 可见失败（⛔ 不猜目标）。
   * @param {object} input
   * @returns {Promise<object>}
   */
  async function resolveTarget(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = trimOf(i.workspace)
    let doc = isObject(i.state) ? i.state : undefined
    if (doc === undefined && workspace !== '') {
      try { doc = await readStateFn(workspace) } catch { doc = undefined }
    }
    const context = isObject(i.context) ? i.context : {}
    const traceInput = {
      ...context,
      ...(trimOf(i.sourceSessionId) === '' ? {} : { sourceSessionId: trimOf(i.sourceSessionId) }),
      ...(isObject(i.objectRefs) ? i.objectRefs : {}),
    }
    const traceOpts = {
      ...(i.archivedIds instanceof Set ? { archivedIds: i.archivedIds } : {}),
      ...(i.archivedSessionIds === undefined ? {} : { archivedSessionIds: i.archivedSessionIds }),
    }
    // ① 路径描述（trace 只做路径/对象引用；**不参与目标选择**）。
    let traced
    try {
      traced = traceOriginSession(doc, traceInput, traceOpts)
    } catch {
      traced = {
        ok: false,
        sessionId: '',
        code: 'notification-trace-failed',
        resolvedVia: NOTIFICATION_TRACE_VIA.NONE,
        tracePath: '',
        objectRefs: { chainId: null, ticketId: null, scopeId: null },
        considered: [],
      }
    }
    const tracedRefs = intermediateRefsOf(traceInput)
    const explicitIds = []
    const pushExplicit = (value) => {
      const id = trimOf(value)
      if (id !== '' && !explicitIds.includes(id)) explicitIds.push(id)
    }
    for (const field of ['originSessionId', 'callerSessionId', 'createdBy', 'by', 'sourceSessionId']) pushExplicit(traceInput[field])
    for (const value of Array.isArray(traceInput.originSessionIds) ? traceInput.originSessionIds : []) pushExplicit(value)
    const scopeIdList = [
      ...(Array.isArray(context.scopeIds) ? context.scopeIds : []),
      ...tracedRefs.scopeIds,
    ]
    // ② 选择权威 = attribution 管线（对象引用展开后接入；adapter/审计语义不变）。
    const attributionContext = {
      workspace,
      ...(explicitIds.length === 0 ? {} : { originSessionIds: explicitIds }),
      ...(trimOf(context.scopeId) === '' ? {} : { scopeId: trimOf(context.scopeId) }),
      ...(trimOf(context.scopeLeadSessionId) === '' ? {} : { scopeLeadSessionId: trimOf(context.scopeLeadSessionId) }),
      ...(Array.isArray(context.scopeChainIds) ? { scopeChainIds: context.scopeChainIds } : {}),
      ...(trimOf(context.chainId) === '' ? {} : { chainId: trimOf(context.chainId) }),
      ...(trimOf(context.ticketId) === '' ? {} : { ticketId: trimOf(context.ticketId) }),
      ...(scopeIdList.length === 0 ? {} : { scopeIds: scopeIdList }),
      ...(tracedRefs.chainIds.length === 0 ? {} : { chainIds: tracedRefs.chainIds }),
      ...(tracedRefs.ticketIds.length === 0 ? {} : { ticketIds: tracedRefs.ticketIds }),
      // 早期版本 R4-B1 attempt2：`ref` 原样接入归属管线展开（票/链候选；与 trace 同口径）。
      ...(tracedRefs.ref === '' ? {} : { ref: tracedRefs.ref }),
      ...(i.archivedIds instanceof Set ? { archivedIds: i.archivedIds } : {}),
      ...(i.archivedSessionIds === undefined ? {} : { archivedSessionIds: i.archivedSessionIds }),
    }
    let resolved
    try {
      resolved = await resolveNotificationTargetOf(doc, attributionContext)
    } catch {
      resolved = { ok: false, sessionId: '', source: '', resolvedVia: 'none', legacy: false, code: 'notification-address-failed', considered: [] }
    }
    const tracedPath = trimOf(traced.tracePath)
    // objectRefs = trace 已走路径的对象引用；attribution 上下文补齐未走到的引用（R1-03：路径描述完整）。
    const objectRefs = isObject(traced.objectRefs)
      ? { chainId: null, ticketId: null, scopeId: null, ...traced.objectRefs }
      : { chainId: null, ticketId: null, scopeId: null }
    if (objectRefs.chainId === null && tracedRefs.chainIds.length > 0) objectRefs.chainId = tracedRefs.chainIds[0]
    if (objectRefs.ticketId === null && tracedRefs.ticketIds.length > 0) objectRefs.ticketId = tracedRefs.ticketIds[0]
    if (objectRefs.scopeId === null && scopeIdList.length > 0) objectRefs.scopeId = scopeIdList[0]
    const considered = [
      ...(Array.isArray(resolved.considered) ? resolved.considered : []),
      ...(Array.isArray(traced.considered) ? traced.considered : []),
    ]
    if (resolved.ok === true && trimOf(resolved.sessionId) !== '') {
      const sameTarget = traced.ok === true && trimOf(traced.sessionId) === trimOf(resolved.sessionId)
      const attributed = resolved.resolvedVia !== 'lead-session-fallback' && resolved.legacy !== true
      const resolvedVia = attributed
        ? (sameTarget && trimOf(traced.resolvedVia) !== ''
          ? traced.resolvedVia
          : (notificationViaFromSourceOf(resolved.source) || NOTIFICATION_TRACE_VIA.EXPLICIT))
        : NOTIFICATION_TRACE_VIA.LEGACY_FALLBACK
      const tracePath = sameTarget && tracedPath !== ''
        ? tracedPath
        : (attributed
          ? tracePathFromConsideredOf(resolved.considered, resolved.sessionId)
          : `legacy:${trimOf(resolved.fallbackReason) || 'global-lead-removed'}`)
      return {
        ok: true,
        sessionId: trimOf(resolved.sessionId),
        source: trimOf(resolved.source),
        role: resolved.role ?? 'lead/root',
        resolvedVia,
        legacy: attributed !== true,
        code: null,
        tracePath,
        objectRefs,
        considered,
        ...(resolved.fallbackReason === undefined ? {} : { fallbackReason: trimOf(resolved.fallbackReason) || null }),
        ...(resolved.ambiguous === true ? { ambiguous: true } : {}),
        ...(resolved.validCount === undefined ? {} : { validCount: resolved.validCount }),
        ...(Array.isArray(resolved.validSessionIds) ? { validSessionIds: resolved.validSessionIds } : {}),
        traced,
      }
    }
    // ③ 仍未命中 ⇒ **可见失败**（零投递；⛔ 不猜最近 lead）。
    const failureCode = trimOf(resolved?.code) || trimOf(traced?.code) || NOTIFICATION_UNRESOLVABLE_CODE
    return {
      ok: false,
      sessionId: '',
      source: '',
      resolvedVia: NOTIFICATION_TRACE_VIA.NONE,
      legacy: false,
      code: failureCode,
      tracePath: tracedPath,
      objectRefs,
      considered,
      traced,
      traceCode: failureCode,
      ...(Array.isArray(resolved?.nextActions) ? { nextActions: resolved.nextActions } : {}),
    }
  }

  /**
   * 单一漏斗：回溯解析 → 注入 → 既有事件留痕。永不抛。
   *
   * @param {object} input `{workspace, point, kind（既有事件 kind；缺省 ⇒ 不发事件）, key?, text?,
   *   context?, sourceSessionId?, objectRefs?, injectOptions?, eventFields?, emitEvent?, target?（已解析目标，跳过解析）}`
   * @returns {Promise<{ok:boolean, sessionId:string, targetSessionId:string|null, tracePath:string,
   *   objectRefs:object, sourceSessionId:string|null, resolvedVia:string, legacy:boolean, code:string|null,
   *   injected:object, event:object, audit:object, traced:object}>}
   */
  async function notifyLead(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = trimOf(i.workspace)
    const point = trimOf(i.point)
    const kind = trimOf(i.kind)
    // 已解析目标（调用方已做 role 校验/gate 语义时传 target，跳过重复解析；仍走漏斗注入+留痕）。
    const resolution = isObject(i.target)
      ? (i.target.ok === true && trimOf(i.target.sessionId) !== ''
        ? {
            ok: true,
            sessionId: trimOf(i.target.sessionId),
            source: trimOf(i.target.source),
            resolvedVia: trimOf(i.target.resolvedVia) || 'attributed',
            legacy: i.target.legacy === true,
            code: null,
            tracePath: trimOf(i.target.tracePath),
            objectRefs: isObject(i.target.objectRefs) ? i.target.objectRefs : { chainId: null, ticketId: null, scopeId: null },
            considered: Array.isArray(i.target.considered) ? i.target.considered : [],
          }
        : {
            ok: false,
            sessionId: '',
            source: '',
            resolvedVia: NOTIFICATION_TRACE_VIA.NONE,
            legacy: false,
            code: trimOf(i.target.code) || NOTIFICATION_UNRESOLVABLE_CODE,
            tracePath: trimOf(i.target.tracePath),
            objectRefs: isObject(i.target.objectRefs) ? i.target.objectRefs : { chainId: null, ticketId: null, scopeId: null },
            considered: Array.isArray(i.target.considered) ? i.target.considered : [],
          })
      : await resolveTarget(i)
    let injected = {
      ok: false,
      delivered: false,
      mode: null,
      targetSessionId: null,
      code: resolution.ok === true ? 'inject-unavailable' : resolution.code,
    }
    if (resolution.ok === true && resolution.sessionId !== '' && injectFn !== undefined) {
      try {
        const result = await injectFn({
          workspace,
          point,
          key: trimOf(i.key),
          text: trimOf(i.text),
          targetSessionId: resolution.sessionId,
          context: isObject(i.context) ? i.context : {},
          injectOptions: isObject(i.injectOptions) ? i.injectOptions : {},
          state: i.state,
        })
        injected = {
          ok: result?.ok === true,
          delivered: result?.ok === true && result?.delivered !== false,
          mode: trimOf(result?.mode) || null,
          code: trimOf(result?.code) || null,
          targetSessionId: trimOf(result?.targetSessionId) || resolution.sessionId,
        }
      } catch (error) {
        injected = {
          ok: false,
          delivered: false,
          mode: null,
          targetSessionId: resolution.sessionId,
          code: 'inject-threw',
          message: String(error).slice(0, 200),
        }
      }
    }
    const targetSessionId = resolution.ok === true ? (injected.targetSessionId || resolution.sessionId) : null
    const code = injected.ok === true ? null : (trimOf(injected.code) || trimOf(resolution.code) || 'inject-failed')
    const event = {
      at: trimOf(i.at) || nowFn(),
      point,
      ...(trimOf(i.key) === '' ? {} : { key: trimOf(i.key) }),
      targetSessionId,
      sourceSessionId: resolution.ok === true && resolution.legacy !== true ? resolution.sessionId : null,
      tracePath: trimOf(resolution.tracePath),
      objectRefs: isObject(resolution.objectRefs) ? resolution.objectRefs : { chainId: null, ticketId: null, scopeId: null },
      resolvedVia: resolution.resolvedVia,
      ok: injected.ok === true,
      code,
      ...(resolution.legacy === true ? { legacy: true } : {}),
      // 早期版本 R4-B1：兜底原因/多 root 证据可选追加（旧字段不变；trace 留痕）。
      ...(trimOf(resolution.fallbackReason) === '' ? {} : { fallbackReason: trimOf(resolution.fallbackReason) }),
      ...(resolution.ambiguous === true ? { ambiguous: true } : {}),
      ...(resolution.validCount === undefined ? {} : { validCount: resolution.validCount }),
      ...(isObject(i.eventFields) ? i.eventFields : {}),
    }
    if (kind !== '') event.kind = kind
    if (kind !== '' && i.emitEvent !== false && appendEventFn !== undefined && workspace !== '') {
      try {
        await appendEventFn(workspace, { ...event, kind })
      } catch {
        /* 留痕 best-effort：不阻断投递 */
      }
    }
    const audit = {
      targetSessionId,
      sourceSessionId: event.sourceSessionId,
      tracePath: event.tracePath,
      objectRefs: event.objectRefs,
      resolvedVia: event.resolvedVia,
      ok: event.ok,
      code: event.code,
      // 早期版本 R6-K：兜底原因随审计返回（只增可选字段；旧字段不变），
      // 供 watchdog 变化通知/告警事件落 `fallbackReason`（archived|unreachable|missing 等）。
      ...(trimOf(resolution.fallbackReason) === '' ? {} : { fallbackReason: trimOf(resolution.fallbackReason) }),
      ...(resolution.legacy === true ? { legacy: true } : {}),
    }
    traceFn(`notifyLead ${point || '-'} → ${targetSessionId ?? '-'} via=${resolution.resolvedVia} ok=${injected.ok === true} code=${code ?? '-'} trace=${trimOf(event.tracePath) || '-'}`)
    return {
      ok: injected.ok === true,
      sessionId: resolution.sessionId || '',
      targetSessionId,
      tracePath: event.tracePath,
      objectRefs: event.objectRefs,
      sourceSessionId: event.sourceSessionId,
      resolvedVia: resolution.resolvedVia,
      legacy: resolution.legacy === true,
      code: injected.ok === true ? null : code,
      // R1-02 兜底原因/多 root 证据（可选；旧调用方读取面逐字兼容）。
      ...(trimOf(resolution.fallbackReason) === '' ? {} : { fallbackReason: trimOf(resolution.fallbackReason) }),
      ...(resolution.ambiguous === true ? { ambiguous: true } : {}),
      ...(resolution.validCount === undefined ? {} : { validCount: resolution.validCount }),
      ...(Array.isArray(resolution.validSessionIds) ? { validSessionIds: resolution.validSessionIds } : {}),
      injected,
      event,
      audit,
      traced: resolution,
    }
  }

  return {
    notifyLead,
    resolveTarget,
    traceOriginSession: (state, input, opts) => traceOriginSession(state, input, opts),
  }
}
