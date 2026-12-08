/**
 * injection-address.js — 早期版本 / 0.6.54 Ring1 [E9B] **注入寻址单一来源**（同工作区多 root 串会话修复）。
 *
 * 缺陷背景（真机 FAIL 证据 `早期证据目录` §1/§3/§8）：
 * 同工作区多个 root 会话并存时（A = 票 origin `session-eef74f28`，B = 最新 attach `session-d06ff16f`），
 * 以下三类注入按 `state.leadSession`（最新 attach）寻址 ⇒ 票属 A、注入投到无关 B，账本还记 `delivered:true`：
 *     - PROG（`index.js#emitProgress` 进度行）；
 *     - `compression/delegated`（压缩代办 `index.js#createCompressionDelegator`，含 deferred 补投）；
 *     - `prompt-layers/milestone-hint`（里程碑整理 `index.js#createPromptLayersMilestoneRunner`）。
 *
 * 本模块 = 这三类注入的**唯一寻址来源**（环总管计划 `早期证据目录` §2.1）。
 * R1a（T-20261206-690）读序收口——**ownership 单一来源 = effective chain owner（scope lead > chain.owner）**：
 *     ① **链上下文**：`effectiveChainOwnerOf(chain, state)`（未归档 scope lead 优先，其次 `chain.ownerSessionId`；
 *        经 `managerOrWorkerSessionIdsOf` 账本过滤）。**链绑定但 effective owner 为空 ⇒ strict fail-closed**
 *        （D1：票 origin / 排链工单 origin 一律**不得**当 ownership 兜底；结构化 `owner-unresolved` + nextActions）。
 *     ② **无链顶层票**：R1b-1 起先按 scope 归属（item 反投影 > `ticket.scopeId` 快照）路由；未命中/
 *        不可用才回退 `ticket.originSessionId` —— 后者仅作**因果来源**（D2：报告回创建者），非 ownership。
 *        反例（真机已核实）：链内环票 origin = 总管子会话（origin=1bc3aa89 在 state.managers；
 *        origin=4ad8c838 = C-042 manager）⇒ 裸用会把注入打回总管——故只在**无链**上下文使用。
 *     ③ `chain.originSessionId` ⛔ 从不参赛（只记录发起者历史，单点见 `chain-authority.js`）。
 *     ④ **scope 显式候选**（R1/T-20261205-676）：调用方传入 `ctx.scopeLeadCandidate`（按
 *        `state.scopes[].items[].chainId` 只读投影 = `scope.leadSessionId`；经 `validateSession` 复校验）。
 *        ⛔ 已删除「仅唯一 root 回退 `state.leadSession`/`resolveRootCandidates`/`resolveLead`」——
 *        工作区级 lead 解析器整体移除，无 scope lead ⇒ **结构化 fail-closed**。
 *     ⑤ 多数情况写清楚：多来源指向不同会话 ⇒ `ok:false, code='unattributed-multi-root'`
 *        （**不注入**；调用方按可见失败落账/事件/trace）；链绑定无 owner ⇒ `code='owner-unresolved'`；
 *        无 scope lead ⇒ `code='scope-lead-*'`；均带 `nextActions`。
 *
 * 合并窗口（里程碑）：`ctx.sources[]` 内多来源**逐源**求地址并去重；唯一目标 ⇒ 注入；多目标 ⇒ 歧义失败
 * （⛔ 不静默只投其中一个 root）。
 *
 * 复用资产（⛔ 不另造第二套 root 校验）：`host/lead-session.js#managerOrWorkerSessionIdsOf`（账本过滤）+
 * `createLeadSessionResolver().validateSession()`（scope lead 根校验单一来源）。
 *
 * 约束：零 `@deepseek-ai/*` import；纯逻辑 + 注入 IO；永不抛。
 */
import { chainOwnerResolutionOf, ticketScopeBindingOf } from './chain-authority.js'
import { LEAD_SESSION_MISSING_CODE, managerOrWorkerSessionIdsOf } from './lead-session.js'

/** 多 root 且无归属 / 多来源指向不同会话 ⇒ 可见失败码（⛔ 不静默串会话）。 */
export const INJECTION_ADDRESS_UNATTRIBUTED_CODE = 'unattributed-multi-root'
/** 解析不到任何 root ⇒ 失败码（沿用 lead 解析器既有码）。 */
export const INJECTION_ADDRESS_MISSING_CODE = 'lead-session-missing'
/** 候选来源标签（审计/账本/测试可读；顺序=口径优先级）。 */
export const INJECTION_ADDRESS_SOURCES = Object.freeze({
  TICKET_ORIGIN: 'ticket-origin',
  CHAIN_OWNER: 'chain-owner',
  CHAIN_ASSIGNMENT_TICKET: 'chain-assignment-ticket',
  CHAIN_ORIGIN: 'chain-origin',
  LEAD_UNIQUE_ROOT: 'lead-unique-root',
  // N-4 R3（授权 §三 R3-4）：链所属 scope 的负责会话（`scope.leadSessionId`；仅 milestone 显式门控）。
  SCOPE_LEAD: 'scope-lead',
  // R1b-1 A：scope 绑定歧义审计行（considered 明细；⛔ 不是候选命中来源）。
  CHAIN_SCOPE_BIND: 'chain-scope-bind',
  // R1b-1 B/D3：无链票按 scope 归属路由（item 反投影 > ticket.scopeId 快照 > ticket-origin 因果）。
  TICKET_SCOPE: 'ticket-scope',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const trimOf = (value) => textOf(value).trim()

/** 去重保序 id 列表（空值剔除）。 */
function uniqueIdsOf(values) {
  const out = []
  for (const value of Array.isArray(values) ? values : []) {
    const id = trimOf(value)
    if (id === '' || out.includes(id)) continue
    out.push(id)
  }
  return out
}

/**
 * 归一化「额外排除会话」集合（string / iterable / undefined；永不抛）。
 * 早期版本 R8：调用方（INSTALLGATE）可再排除已归档会话；默认无该选项 ⇒ 行为逐字不变。
 * @param {unknown} values
 * @returns {Set<string>}
 */
function idSetOf(values) {
  const out = new Set()
  try {
    if (values === null || values === undefined) return out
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
    /* fail-soft：排除集合不可读 ⇒ 不排除（不改变默认候选语义） */
  }
  return out
}

/**
 * 会话是否可作为**用户侧注入目标**（纯函数；fail-closed）。
 *
 * 口径：`worker-*` 前缀 + 账本登记过的总管/执行者会话（`managerOrWorkerSessionIdsOf`：state.managers /
 * chain.managers / chain.managerSessionId / ticket.manager|workerSessionId / attempts[].sessionId）一律排除。
 * 不涉及 root 校验——root 校验在候选 ④ 由既有 resolver 完成（⛔ 不另写一套）。
 *
 * @param {object} state workspace state 文档（只读）
 * @param {unknown} sessionId
 * @returns {{ok:boolean, code:string}}
 */
export function injectionAddressEligibleOf(state, sessionId) {
  const id = trimOf(sessionId)
  if (id === '') return { ok: false, code: 'no-session-id' }
  if (id.startsWith('worker-')) return { ok: false, code: 'worker-session' }
  // ⚠ 不做宽 catch：`managerOrWorkerSessionIdsOf` 自身 fail-safe（内部 try/catch 返回集合），
  // 这里若吞掉异常会把总管/执行者会话误当用户侧目标（=本环要修的反例），故 fail-closed 上抛给调用方。
  if (managerOrWorkerSessionIdsOf(state).has(id)) return { ok: false, code: 'manager-or-worker-session' }
  return { ok: true, code: 'ok' }
}

/**
 * 上下文归一：ctx `{ticketId?, chainId?, ref?, cause?}` ⇒ `{ticketId, chainId}`（ref 可为票号/链号，按 state 反查）。
 * @param {object} state
 * @param {object} ctx
 * @returns {{ticketId:string, chainId:string, ref:string, cause:string}}
 */
function contextOf(state, ctx) {
  const c = isObject(ctx) ? ctx : {}
  const ref = trimOf(c.ref)
  const tickets = isObject(state.tickets) ? state.tickets : {}
  const chains = isObject(state.chains) ? state.chains : {}
  let ticketId = trimOf(c.ticketId)
  let chainId = trimOf(c.chainId)
  if (ticketId === '' && ref !== '' && isObject(tickets[ref])) ticketId = ref
  if (chainId === '' && ref !== '' && isObject(chains[ref])) chainId = ref
  if (chainId === '' && ticketId !== '' && isObject(tickets[ticketId])) chainId = trimOf(tickets[ticketId].chainId)
  return { ticketId, chainId, ref, cause: trimOf(c.cause) }
}

/**
 * **单上下文候选（1–3）**（纯函数；命中即停）。返回命中地址或 null，并把每次尝试写入 `considered`。
 * @param {object} state
 * @param {{ticketId:string, chainId:string}} context
 * @param {Array<object>} considered 候选轨迹（原地追加）
 * @param {{excludeSessionIds?:Set<string>}} [options] 额外排除集合（如已归档；命中 ⇒ 记 considered 后继续下一候选）
 * @returns {{sessionId:string, source:string, ref:string}|null}
 */
function attributedAddressOf(state, context, considered, options = {}) {
  const excludedSessionIds = options.excludeSessionIds instanceof Set ? options.excludeSessionIds : undefined
  const tickets = isObject(state.tickets) ? state.tickets : {}
  const chains = isObject(state.chains) ? state.chains : {}
  const { ticketId, chainId } = context
  const ticket = ticketId !== '' && isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
  const chain = chainId !== '' && isObject(chains[chainId]) ? chains[chainId] : undefined
  const accept = (via, sessionId, ref) => {
    const id = trimOf(sessionId)
    if (id === '') {
      considered.push({ via, sessionId: '', accepted: false, reason: 'missing', ref: ref ?? null })
      return undefined
    }
    const eligible = injectionAddressEligibleOf(state, id)
    if (eligible.ok !== true) {
      considered.push({ via, sessionId: id, accepted: false, reason: eligible.code, ref: ref ?? null })
      return undefined
    }
    // 早期版本 R8：调用方额外排除（已归档等）⇒ 记「为什么没选它」并继续下一候选（⛔ 不静默降级）。
    if (excludedSessionIds !== undefined && excludedSessionIds.has(id)) {
      considered.push({ via, sessionId: id, accepted: false, reason: 'excluded-session', ref: ref ?? null })
      return undefined
    }
    considered.push({ via, sessionId: id, accepted: true, reason: 'ok', ref: ref ?? null })
    return { sessionId: id, source: via, ref: ref ?? null }
  }
  // ① 链上下文：**effective owner 是 ownership 唯一来源**（scope lead > chain.owner；R1a/D1）
  if (isObject(chain)) {
    const resolution = chainOwnerResolutionOf(chain, state)
    const ownerId = trimOf(resolution.ownerSessionId)
    if (resolution.ambiguous === true) {
      considered.push({
        via: INJECTION_ADDRESS_SOURCES.CHAIN_SCOPE_BIND,
        sessionId: '',
        accepted: false,
        reason: 'scope-bind-ambiguous',
        ref: chain.id ?? chainId,
        scopeIds: resolution.scopeIds,
        leads: resolution.leads,
      })
    }
    if (ownerId !== '') {
      const hit = accept(INJECTION_ADDRESS_SOURCES.CHAIN_OWNER, ownerId, chain.id ?? chainId)
      if (hit !== undefined) {
        // 审计：被更高优先级压过的票 origin / 排链工单 origin 记 accepted:false（可核「为什么没投旧 lead」）。
        const recordLowerPriority = (via, sessionId, ref) => {
          const id = trimOf(sessionId)
          if (id === '') return
          const eligible = injectionAddressEligibleOf(state, id)
          considered.push({
            via,
            sessionId: id,
            accepted: false,
            reason: eligible.ok === true ? 'lower-priority' : eligible.code,
            ref: ref ?? null,
          })
        }
        if (isObject(ticket)) recordLowerPriority(INJECTION_ADDRESS_SOURCES.TICKET_ORIGIN, ticket.originSessionId, ticket.id ?? ticketId)
        const assignmentId = trimOf(chain.parentAssignmentTicketId)
        if (assignmentId !== '') {
          const assignment = isObject(tickets[assignmentId]) ? tickets[assignmentId] : undefined
          recordLowerPriority(INJECTION_ADDRESS_SOURCES.CHAIN_ASSIGNMENT_TICKET, assignment?.originSessionId, assignmentId)
        }
        return {
          ...hit,
          ...(resolution.ambiguous === true
            ? { ownerAmbiguous: true, ambiguousScopeLeads: resolution.leads }
            : {}),
        }
      }
    } else {
      // 链绑定但无有效 owner ⇒ strict fail-closed：票 origin / 排链工单 origin 不得充当 ownership 兜底。
      considered.push({ via: INJECTION_ADDRESS_SOURCES.CHAIN_OWNER, sessionId: '', accepted: false, reason: 'owner-unresolved', ref: chain.id ?? chainId })
    }
    if (isObject(ticket)) {
      considered.push({
        via: INJECTION_ADDRESS_SOURCES.TICKET_ORIGIN,
        sessionId: trimOf(ticket.originSessionId),
        accepted: false,
        reason: 'chain-bound-no-origin-fallback',
        ref: ticket.id ?? ticketId,
      })
    }
    const assignmentId = trimOf(chain.parentAssignmentTicketId)
    if (assignmentId !== '') {
      const assignment = isObject(tickets[assignmentId]) ? tickets[assignmentId] : undefined
      considered.push({
        via: INJECTION_ADDRESS_SOURCES.CHAIN_ASSIGNMENT_TICKET,
        sessionId: trimOf(assignment?.originSessionId),
        accepted: false,
        reason: 'chain-bound-no-origin-fallback',
        ref: assignmentId,
      })
    }
    // ⛔ A4b：`chain.originSessionId` 只记录发起者历史，从不作为注入兜底（单点见 chain-authority.js）。
    return null
  }
  // ② 上下文声明了链但读不到链行 ⇒ 不回落 origin（fail-closed，⛔ 静默跨会话）
  if (chainId !== '') {
    considered.push({ via: INJECTION_ADDRESS_SOURCES.CHAIN_OWNER, sessionId: '', accepted: false, reason: 'chain-missing', ref: chainId })
    if (isObject(ticket)) {
      considered.push({
        via: INJECTION_ADDRESS_SOURCES.TICKET_ORIGIN,
        sessionId: trimOf(ticket.originSessionId),
        accepted: false,
        reason: 'chain-missing',
        ref: ticket.id ?? ticketId,
      })
    }
    return null
  }
  // ③ 无链顶层票：先按 scope 归属（item 反投影 > ticket.scopeId 快照），再回退票 origin 因果来源（D2）。
  if (isObject(ticket)) {
    const scopeBinding = ticketScopeBindingOf(state, ticket)
    if (scopeBinding.ok === true) {
      // item 权威与快照冲突 ⇒ 记 stale 审计（⛔ 静默用旧快照）。
      if (scopeBinding.snapshotStale === true) {
        considered.push({
          via: INJECTION_ADDRESS_SOURCES.TICKET_SCOPE,
          sessionId: '',
          accepted: false,
          reason: 'snapshot-stale',
          ref: trimOf(ticket.scopeId) || null,
          scopeId: scopeBinding.scopeId,
        })
      }
      const scopeHit = accept(INJECTION_ADDRESS_SOURCES.TICKET_SCOPE, scopeBinding.leadSessionId, scopeBinding.scopeId)
      if (scopeHit !== undefined) {
        const originId = trimOf(ticket.originSessionId)
        if (originId !== '') {
          const eligible = injectionAddressEligibleOf(state, originId)
          considered.push({
            via: INJECTION_ADDRESS_SOURCES.TICKET_ORIGIN,
            sessionId: originId,
            accepted: false,
            reason: eligible.ok === true ? 'lower-priority' : eligible.code,
            ref: ticket.id ?? ticketId,
          })
        }
        return scopeBinding.scopeId === '' ? scopeHit : { ...scopeHit, scopeId: scopeBinding.scopeId }
      }
    } else {
      considered.push({
        via: INJECTION_ADDRESS_SOURCES.TICKET_SCOPE,
        sessionId: '',
        accepted: false,
        reason: scopeBinding.code ?? 'scope-missing',
        ref: trimOf(ticket.scopeId) || ticket.id || ticketId || null,
        ...(scopeBinding.scopeIds.length === 0 ? {} : { scopeIds: scopeBinding.scopeIds }),
        ...(scopeBinding.leads.length === 0 ? {} : { leads: scopeBinding.leads }),
      })
    }
    const hit = accept(INJECTION_ADDRESS_SOURCES.TICKET_ORIGIN, ticket.originSessionId, ticket.id ?? ticketId)
    if (hit !== undefined) return hit
  } else if (ticketId !== '') {
    considered.push({ via: INJECTION_ADDRESS_SOURCES.TICKET_ORIGIN, sessionId: '', accepted: false, reason: 'ticket-missing', ref: ticketId })
  }
  return null
}

/**
 * **候选 1–3 汇总**（纯函数；多上下文逐源求地址，去重保序）。
 * @param {object} state
 * @param {object} ctx `{ticketId?, chainId?, ref?, cause?, sources?:Array<{ticketId?,chainId?,ref?,cause?}>, excludeSessionIds?}`
 * @param {Iterable<string>|string} [ctx.excludeSessionIds] 额外排除的会话 id（如已归档；默认不排除；
 * 早期版本 R8：INSTALLGATE 复用本候选顺序 + 过滤 + considered 审计，⛔ 不另造第二套）
 * @returns {{hits:Array<{sessionId:string, source:string, ref:string|null}>, considered:Array<object>, contexts:Array<object>}}
 */
export function injectionAddressCandidatesOf(state, ctx = {}) {
  const doc = isObject(state) ? state : {}
  const c = isObject(ctx) ? ctx : {}
  const considered = []
  const contexts = []
  const excludeSessionIds = idSetOf(c.excludeSessionIds)
  const hasExplicit = trimOf(c.ticketId) !== '' || trimOf(c.chainId) !== '' || trimOf(c.ref) !== ''
  if (hasExplicit) contexts.push(contextOf(doc, c))
  const sources = Array.isArray(c.sources) ? c.sources.filter(isObject) : []
  for (const row of sources) contexts.push(contextOf(doc, { ...row, cause: row.cause ?? c.cause }))
  const hits = []
  for (const context of contexts) {
    const hit = attributedAddressOf(doc, context, considered, { excludeSessionIds })
    if (hit === null) continue
    if (!hits.some((row) => row.sessionId === hit.sessionId)) hits.push(hit)
  }
  return { hits, considered, contexts }
}

/**
 * **注入寻址单一来源**（异步；永不抛）。
 *
 * @param {object} state workspace state 文档
 * @param {object} [ctx]
 * @param {string} [ctx.ticketId] 本次注入所属票
 * @param {string} [ctx.chainId] 本次注入所属链
 * @param {string} [ctx.ref] 票号/链号（按 state 反查，⛔ 不猜）
 * @param {string} [ctx.cause] 触发原因（只用于 trace/审计）
 * @param {Array<{ticketId?:string,chainId?:string,ref?:string}>} [ctx.sources] 合并窗口多来源（逐源求地址）
 * @param {boolean} [ctx.preferScopeLead] 保留兼容（R1 起 scope lead 是唯一兜底，不再受本标志门控）
 * @param {{scopeId?:string, sessionId?:string, code?:string}} [ctx.scopeLeadCandidate]
 *   已按 `state.scopes[].items[].chainId` 只读投影解析出的 scope lead 候选（`scopes.js#scopeLeadOfChainOf`）
 * @param {(workspace:string, sessionId:string, state:object)=>Promise<{ok:boolean,code?:string}>} [ctx.validateSession]
 *   读侧复校验（生产=`leadSessionResolver.validateSession`：live→冷快照 root 五判 + 归档/账本排除）；
 *   未接线/不通过 ⇒ 不注入该候选（fail-closed）
 * @param {string} [ctx.workspace]
 * @param {(line:string)=>void} [ctx.trace]
 * @returns {Promise<{ok:boolean, sessionId:string, source:string, code:string|null, ambiguous:boolean,
 *   validCount:number|null, considered:Array<object>, nextActions?:string[]}>}
 */
export async function resolveInjectionAddressOf(state, ctx = {}) {
  const doc = isObject(state) ? state : {}
  const c = isObject(ctx) ? ctx : {}
  const traceFn = typeof c.trace === 'function' ? c.trace : () => {}
  const workspace = trimOf(c.workspace) || trimOf(c.workspaceHint)
  const base = { ok: false, sessionId: '', source: '', code: null, ambiguous: false, validCount: null, considered: [] }
  try {
    if (!isObject(state)) return { ...base, code: 'no-state' }
    const { hits, considered } = injectionAddressCandidatesOf(doc, c)
    // ①–③：显式归属命中（多来源去重后唯一 ⇒ 可投；多目标 ⇒ 歧义失败，⛔ 不静默挑一个）
    if (hits.length === 1) {
      const hit = hits[0]
      traceFn(`injection address: session=${hit.sessionId} source=${hit.source} ref=${hit.ref ?? '-'}（${c.cause ?? 'inject'}）`)
      return {
        ...base,
        ok: true,
        sessionId: hit.sessionId,
        source: hit.source,
        code: null,
        considered,
        // R1b-1 只增可见字段（成功时仍不改读序）。
        ...(hit.scopeId === undefined ? {} : { scopeId: hit.scopeId }),
        ...(hit.ownerAmbiguous === true
          ? { ownerAmbiguous: true, ambiguousScopeLeads: Array.isArray(hit.ambiguousScopeLeads) ? hit.ambiguousScopeLeads : [] }
          : {}),
      }
    }
    if (hits.length > 1) {
      traceFn(`injection address blocked: sources 指向 ${hits.length} 个不同会话（${hits.map((row) => `${row.source}:${row.sessionId}`).join(',')}）⇒ ${INJECTION_ADDRESS_UNATTRIBUTED_CODE}`)
      return { ...base, ok: false, code: INJECTION_ADDRESS_UNATTRIBUTED_CODE, ambiguous: true, considered }
    }
    // ④（N-4 R3-4）scope 负责会话候选：**仅 `preferScopeLead===true`（生产唯一启用点=cause=milestone）**，
    // 位置在显式归属（①–③）之后、唯一 root 回落之前。链终态里程碑注入目标 = 该链所属 scope 的
    // `leadSessionId`（R1 裁定 Q7-A：无绑定/非法/歧义 ⇒ 回落现状唯一 root，⛔ 接 activeLeadTargetOf）。
    // 读侧**必须复校验**（旧账本/手改脏值/跨区/归档；R1 8.2 #3/#4）：调注入的 `validateSession`
    // （同源 `leadSessionResolver.validateSession` 五判）；不可用/不通过 ⇒ considered 记原因并继续回落（fail-soft，⛔ 猜）。
    if (c.scopeLeadCandidate !== undefined) {
      const candidate = isObject(c.scopeLeadCandidate) ? c.scopeLeadCandidate : {}
      const scopeId = trimOf(candidate.scopeId)
      const candidateSessionId = trimOf(candidate.sessionId)
      const candidateCode = trimOf(candidate.code)
      const scopeTried = (sessionId, accepted, reason) => considered.push({
        via: INJECTION_ADDRESS_SOURCES.SCOPE_LEAD,
        sessionId,
        accepted,
        reason,
        ref: scopeId === '' ? null : scopeId,
      })
      if (candidateSessionId === '') {
        scopeTried('', false, candidateCode !== '' ? candidateCode : (scopeId === '' ? 'scope-lead-not-found' : 'scope-lead-empty'))
      } else {
        const excludedSessionIds = idSetOf(c.excludeSessionIds)
        const eligible = injectionAddressEligibleOf(doc, candidateSessionId)
        const validateSession = typeof c.validateSession === 'function' ? c.validateSession : undefined
        if (eligible.ok !== true) {
          scopeTried(candidateSessionId, false, eligible.code)
        } else if (excludedSessionIds.has(candidateSessionId)) {
          scopeTried(candidateSessionId, false, 'excluded-session')
        } else if (validateSession === undefined) {
          // 校验器未接线 ⇒ 不向未校验的 scope lead 注入（fail-closed）⇒ 回落既有唯一 root。
          scopeTried(candidateSessionId, false, 'validator-unavailable')
        } else {
          let verdict
          try { verdict = await validateSession(workspace, candidateSessionId, doc) } catch { verdict = { ok: false, code: 'validate-threw' } }
          if (isObject(verdict) && verdict.ok === true) {
            scopeTried(candidateSessionId, true, 'ok')
            traceFn(`injection address: session=${candidateSessionId} source=scope-lead scope=${scopeId || '-'}（${c.cause ?? 'inject'}）`)
            return {
              ...base,
              ok: true,
              sessionId: candidateSessionId,
              source: INJECTION_ADDRESS_SOURCES.SCOPE_LEAD,
              code: null,
              scopeId: scopeId === '' ? null : scopeId,
              considered,
            }
          }
          scopeTried(candidateSessionId, false, textOf(isObject(verdict) ? verdict.code : '') || 'invalid-session')
        }
      }
    }
    // R1a/D1：链绑定但 effective owner 为空 ⇒ strict fail-closed（票 origin / 排链工单 origin ⛔ 兜底）。
    const ownerBlocked = considered.slice().reverse().find((row) => isObject(row)
      && trimOf(row.via) === INJECTION_ADDRESS_SOURCES.CHAIN_OWNER
      && row.accepted === false
      && trimOf(row.reason) === 'owner-unresolved')
    if (ownerBlocked !== undefined) {
      traceFn(`injection address blocked: chain bound but effective owner unresolved（${c.cause ?? 'inject'}）⇒ owner-unresolved`)
      const scopeBindBlocked = considered.some((row) => isObject(row)
        && trimOf(row.via) === INJECTION_ADDRESS_SOURCES.CHAIN_SCOPE_BIND
        && trimOf(row.reason) === 'scope-bind-ambiguous')
      return {
        ...base,
        ok: false,
        code: 'owner-unresolved',
        considered,
        nextActions: [
          ...(scopeBindBlocked
            ? ['同一链被多个未归档 scope 指向不同 lead：先解绑/归档冲突 scope，或补 chain.ownerSessionId（歧义时不猜某个 scope lead）']
            : []),
          '用 superagent_handover 设置该链所属未归档 scope 的 leadSessionId（或 superagent_scope_create 新建 scope 时自动写 lead）后重试',
          '无 scope 的老链可补 chain.ownerSessionId（读侧 effectiveChainOwnerOf 在 scope lead 非空时仍以 scope lead 为准）',
          '⛔ 链绑定上下文不再回落票 origin / 排链工单 origin（D1：ownership 与因果来源分开）',
        ],
      }
    }
    // R1（T-20261205-676）：⛔ 删除「仅唯一 root」回退；scope lead 是唯一兜底。
    // 不可用 ⇒ 结构化 fail-closed（code + nextActions），调用方零注入（⛔ 不静默串到无关 root）。
    const scopeReason = considered.slice().reverse().find((row) => isObject(row) && trimOf(row.via) === INJECTION_ADDRESS_SOURCES.SCOPE_LEAD && row.accepted === false)
    const reason = trimOf(scopeReason?.reason)
    const code = reason === 'excluded-session' || reason === 'archived' || reason === 'archived-session'
      ? 'scope-lead-archived'
      : (reason === 'scope-lead-empty' || reason === 'scope-lead-not-found' || reason === 'scope-missing' || reason === 'chain-missing' || reason === 'chain-id-missing'
        ? 'scope-lead-missing'
        : (reason !== '' ? 'scope-lead-invalid' : 'scope-lead-missing'))
    traceFn(`injection address blocked: no scope lead（${c.cause ?? 'inject'}）reason=${reason || '-'} ⇒ ${code}`)
    return {
      ...base,
      ok: false,
      code,
      considered,
      nextActions: [
        '为链/票所属未归档 scope 设置 leadSessionId（新建 scope 用 scope_create 显式 lead；既有 scope 改 lead 用 superagent_handover）后重试',
        '无链顶层票保留票 origin 因果投递（D2）；链绑定上下文需先解析 effective owner',
        '⛔ 全局工作区 lead（已删除）不再作为兜底目标',
      ],
    }
  } catch (error) {
    traceFn(`injection address failed: ${String(error)}`)
    return { ...base, ok: false, code: 'internal', considered: [] }
  }
}
