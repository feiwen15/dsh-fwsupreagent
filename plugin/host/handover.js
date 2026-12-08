/**
 * handover.js — F10 R2
 *
 * **会话接管（handover）**：宿主无「改父子关系」API（不能 re-parent）⇒ 换会话时**只交接 scope**：
 * 把活跃链所属 scope——或**显式 `scopeId`（无活动链也可；未给 scopeId 且无活动链 ⇒
 * `handover/no-active-chain`，⛔ 不猜 scope）**——的 `leadSessionId`（+`updatedAt`）改为新 lead 会话，
 * 并可选注册当前环新总管；
 * in-flight 环默认「等完成」不打断。**改负责会话的唯一入口=本工具**（`scope_update.leadSessionId`
 * 写路径已拒绝并 redirect 到这里：`scope/lead-write-via-handover`；读侧字段保留）。
 *
 * 口径（T-20261205-671 · C-188 R1 审阅；用户明话「是 handover 只交接 scope，其它迁移」）：
 *  ① 校验：目标 lead 会话经 `validateSession` **根校验**（注入判定，⛔ 本模块不写 `state.leadSession`）、
 * 链活动、调用面由工具层保证（仅秘书/lead 面）；可选 `expectCursor` 防并发换会话；
 *  ② 迁移（同事务、审计 before/after）：**唯一写面 = `scope.leadSessionId` + `scope.updatedAt`**。
 *    ⛔ 不再写 `chain.ownerSessionId`（含级联）/`chain.originSessionId`/`chain.updatedAt`/
 *    票 `originSessionId`/`flow.dispatchResolve`/`scope.createdBy`——读侧 `effectiveChainOwnerOf`
 *    已在 scope lead 非空时认 scope lead（`chain-authority.js` 单点），链/票只是跟随读侧。
 *    fail-closed（零写零事件，`handover/scope-not-ready` + reason）：无 scope / scope 行缺失 /
 *    scope 已归档 / scope 无 lead；⛔ 不回落写 chain.ownerSessionId（否则重开「第二个可变控制者」歧义）。
 *    E-5 旧 lead 锚点（T-20261205-673）：`callerSessionId === 当前 scope.leadSessionId`（当前 lead 自己交接）
 *    或显式 `fromLeadSessionId === 当前 scope lead` 才放行；两者都不成立且兼容旧锚（chain.owner / 已登记
 *    lead）也不匹配 ⇒ **可见失败** `handover/scope-lead-mismatch` + nextActions（⛔ 静默 skipped：
 *    scope-only 后 `chain.ownerSessionId` 已陈旧，第二次 handover 会假成功而实际没写）。
 *  ③ 注册：可选 `manager:{ring?,name?,sessionId}`（复用 `perTicket.registerManagers`，本模块只规划、宿主执行）；
 *  ④ in-flight：默认 `wait-for-completion`（⛔ 不打断/不重跑/不改票业务状态）；
 *  ⑤ 幂等：同目标重复调用 `changed=false`；审计事件 `session/handover`（宿主 appendEvent）。
 *     ⚠️ 已知读路径缺口（本轮不并入）：`injection-address.js` / `per-ticket-starter.js` 仍把票 origin
 *     排在 chain owner（=scope lead）之前；旧 lead 仍 live 时这两处可能投旧 lead（R1 §2，另票处理）。
 *
 * scope-only（T-20261206-683 · C-20261206-199 环B）：**无活动链也能交接**——目标 = **显式 `scopeId`**
 * （必须显式）；只写 `scope.leadSessionId`+`scope.updatedAt`+审计，`chainId/cursor=null`。
 * 0 条活动链且未给 scopeId ⇒ `handover/no-active-chain` + nextActions「显式传 scopeId」（⛔ 自动选
 * 唯一未归档 scope）。没有在飞链 ⇒ 不登记镜像；R1b-2（T-20261206-696）起 scope 下**每条在飞链各登记一行**
 * 镜像（`mirrorChainIds[]`；旧 `mirrorChainId` 仍表示「恰 1 条时该链」）；条数超
 * `HANDOVER_MIRROR_MAX_ROWS` ⇒ 截断并置 `mirrorOverflow`（⛔ 不提上限）。显式 scopeId 不存在/已归档/无 lead
 * ⇒ `handover/scope-not-ready` + reason（`scope-missing` / `scope-archived` / `scope-lead-unset`），⛔ 不猜。
 * legacy 空 lead ⇒ `scope-lead-unset` fail-closed（空/非 root/归档都拒绝；⛔ 不用 `scope.createdBy` 兜底）。
 *
 * A2（交接修复 R2，早期）：`manager` 读数分列 `chainEntry/registry/live/reachable`（不再只给
 *  `registered` 布尔；`registered` 语义仍是「本次调用是否注册成功」）；`changed:false` ⇒ 只读 events.jsonl
 * 尾部反查 `alreadyMigrated:{fromSessionId,at,by}`。只读观测，⛔ 不改 state/事件 schema。
 *
 * H2（交接镜像，T-20261202-412）：迁移事务内**只增** state 顶层键 `handoverMirrors`（登记行 =
 * `{key,chainId,toSessionId,fromSessionId,oldSessionIds[],until,status,openedAt,deliveredKeys[]…}`）；
 * 旧子集合快照取既有账本字段（`collectOldSubSessions`），投递/收口全在 `handover-mirror.js`。
 * 结果只增 `mirror` 视图字段；⛔ 不新增失败码/事件字段；登记失败 fail-soft（只 trace）。
 *
 * ⛔ 边界：不建票/不派新票/不改票链业务状态/不删任何会话/不写 `state.leadSession`（单例已删除）/不重跑 in-flight。
 * 零 `@deepseek-ai/*` import；纯逻辑 + 依赖全注入的工厂（可单测）。
 */

import { open, stat } from 'node:fs/promises'

import { chainIdsOfScope, scopeOfChain } from './chain-authority.js'
import { ACTIVE_STATUSES, fromChainStatus, fromTicketStatus, isTerminalStatus, textOf } from './status-normalize.js'
import { managerOrWorkerSessionIdsOf } from './lead-session.js'
import { perTicketManagerNameOf, plannedRingTotalOf, ringManagerOf } from './manager-rotation.js'
// H2（交接镜像，T-20261202-412）：镜像登记**只增** state 顶层键 `handoverMirrors`（⛔ 不改 schemaVersion/
// 不新增事件 kind）。登记体在 `handover-mirror.js`（纯逻辑、永不抛）；本模块只在同一事务里**顺带**写一行，
// 失败只 trace、⛔ 不影响 `ok/changed/audit/事件`（与 `handover-silent` 的 fail-soft 边界同款）。
import { HANDOVER_MIRROR_MAX_ROWS, collectOldSubSessions, mirrorKeyOf, mirrorMessageKeyOf, openMirrorInState, recordMirrorDeliveryInState } from './handover-mirror.js'
// A2（交接修复 R2）：events.jsonl 路径单一来源
// （只读尾读 `session/handover` 事件，⛔ 不写不建该文件）。
import { eventsPathOf } from './storage.js'

/** 审计事件 kind（设计卡 §3；复用既有事件通道，⛔ 不新增出口）。 */
export const HANDOVER_EVENT_KIND = 'session/handover'

/** handover 结构化失败码（工具层原样返回，⛔ 不吞）。 */
export const HANDOVER_CODES = Object.freeze({
  BAD_INPUT: 'handover/bad-input',
  NO_STATE: 'handover/no-state',
  NO_ACTIVE_CHAIN: 'handover/no-active-chain',
  CHAIN_AMBIGUOUS: 'handover/chain-ambiguous',
  CHAIN_NOT_FOUND: 'handover/chain-not-found',
  CHAIN_TERMINAL: 'handover/chain-terminal',
  CURSOR_MISMATCH: 'handover/cursor-mismatch',
  TARGET_NOT_ATTACHED: 'handover/target-not-attached',
  TARGET_ARCHIVED: 'handover/target-archived',
  TARGET_IS_MANAGER: 'handover/target-is-manager-or-worker',
  SCOPE_NOT_READY: 'handover/scope-not-ready',
  SCOPE_LEAD_MISMATCH: 'handover/scope-lead-mismatch',
  STATE_CHANGED: 'handover/state-changed',
  WRITE_FAILED: 'handover/write-failed',
  MANAGER_REGISTER_FAILED: 'handover/manager-register-failed',
})

/** in-flight 建议（设计卡 §6-1 推荐口径：默认等完成，不打断）。 */
export const HANDOVER_INFLIGHT_ADVICE = Object.freeze({
  WAIT: 'wait-for-completion',
  QUEUED: 'queued-will-dispatch-after-handover',
  NONE: 'no-inflight-ring',
})

/**
 * scope-only 解析失败 reason（都走 `HANDOVER_CODES.SCOPE_NOT_READY`，**不新增顶层失败码** ⇒
 * `HANDOVER_CODES` 计数/工具面零变化；reason 是结构化细分）。
 */
export const HANDOVER_SCOPE_ONLY_REASONS = Object.freeze({
  NO_UNARCHIVED_SCOPE: 'no-unarchived-scope',
  SCOPE_AMBIGUOUS: 'scope-ambiguous',
  SCOPE_ARCHIVED: 'scope-archived',
  SCOPE_MISSING: 'scope-missing',
  SCOPE_LEAD_UNSET: 'scope-lead-unset',
  SCOPE_CHAIN_MISMATCH: 'scope-chain-mismatch',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 活动链列表（链状态 ∈ ACTIVE_STATUSES；口径复用 status-normalize 单一来源）。 */
export function activeChainsOf(state) {
  const doc = isObject(state) ? state : {}
  const chains = isObject(doc.chains) ? doc.chains : {}
  return Object.values(chains).filter((chain) => isObject(chain) && ACTIVE_STATUSES.includes(fromChainStatus(chain)))
}

// ===========================================================================
// A2（交接修复 R2）
//
// `changed:false` 的语义 = 「已迁移过」：只读 events.jsonl 尾部的 `session/handover` 事件反查
// `alreadyMigrated:{fromSessionId, at, by}`。边界：只读尾读（⛔ 不写不建 events.jsonl）；窗口外
// 查不到 ⇒ `alreadyMigrated:null` + hint（⛔ 不伪造旧 lead）。实测坑（早期 那条
// changed:false 事件 `fromSessionIds=[]`）⇒ 必须回退到最近一条 `changed:true` 且 `fromSessionIds`
// 非空的事件，不能只取「最近一条」。
// ===========================================================================

/** 事件尾读上限（字节）：events.jsonl 现盘 10MB 级 ⇒ 4MB ≈ 近一天事件，足够覆盖本次换会话。 */
export const HANDOVER_EVENTS_TAIL_BYTES = 4 * 1024 * 1024

/**
 * 只读 `session/handover` 事件尾（events.jsonl 尾部窗口；**永不抛**）。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {{maxBytes?:number}} [options] 尾读上限（测试用；缺省 `HANDOVER_EVENTS_TAIL_BYTES`）
 * @returns {Promise<object[]|null>} handover 事件数组（按文件顺序=时间顺序）；文件缺失/不可读 ⇒ null
 */
export async function readHandoverEventTail(workspace, options = {}) {
  const root = textOf(workspace)
  if (root === '') return null
  try {
    const path = eventsPathOf(root)
    const info = await stat(path)
    if (info.isFile() !== true || info.size === 0) return null
    const rawMax = isObject(options) ? options.maxBytes : undefined
    const maxBytes = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : HANDOVER_EVENTS_TAIL_BYTES
    const size = Math.min(info.size, maxBytes)
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(size)
      const bytesRead = (await handle.read(buffer, 0, size, info.size - size)).bytesRead
      const text = buffer.toString('utf8', 0, bytesRead)
      const lines = text.split('\n')
      // 尾部窗口从行中间起读 ⇒ 首行可能被截断，丢弃（整文件读过则不丢）。
      if (size < info.size && lines.length > 0) lines.shift()
      const events = []
      for (const line of lines) {
        const trimmed = line.trim()
        if (trimmed === '') continue
        try {
          const parsed = JSON.parse(trimmed)
          if (isObject(parsed) && parsed.kind === HANDOVER_EVENT_KIND) events.push(parsed)
        } catch { /* 坏行跳过（fail-soft：不影响其余事件） */ }
      }
      return events
    } finally {
      try { await handle.close() } catch { /* ignore */ }
    }
  } catch {
    return null
  }
}

/** 事件内的非空 fromSessionIds（旧事件缺字段/非数组 ⇒ 空集）。 */
function fromSessionIdsOf(event) {
  const rows = isObject(event) && Array.isArray(event.fromSessionIds) ? event.fromSessionIds : []
  return rows.filter((id) => typeof id === 'string' && id !== '')
}

/**
 * `changed:false` 反查「已由谁在何时迁移」（纯函数）。
 *
 * 口径：同 `chainId + toSessionId`（scope-only 用 `scopeId + toSessionId`）的 `session/handover` 事件中，
 * **优先最近一条 `changed:true` 且 `fromSessionIds` 非空**，退而取最近一条；都找不到 ⇒ null（⛔ 不猜旧 lead）。
 *
 * @param {object[]|null|undefined} events `readHandoverEventTail` 结果（时间顺序）
 * @param {{chainId?:string, scopeId?:string, toSessionId?:string}} input
 * @returns {{fromSessionId:string|null, at:string|null, by:string|null}|null}
 */
export function alreadyMigratedOf(events, input = {}) {
  const chainId = textOf(input.chainId)
  const scopeId = textOf(input.scopeId)
  const toSessionId = textOf(input.toSessionId)
  if ((chainId === '' && scopeId === '') || toSessionId === '' || !Array.isArray(events)) return null
  const rows = events.filter((event) => isObject(event)
    && event.kind === HANDOVER_EVENT_KIND
    && (chainId !== '' ? textOf(event.chainId) === chainId : textOf(event.scopeId) === scopeId)
    && textOf(event.toSessionId) === toSessionId)
  if (rows.length === 0) return null
  const preferred = rows.slice().reverse().find((event) => event.changed === true && fromSessionIdsOf(event).length > 0)
  const chosen = preferred ?? rows[rows.length - 1]
  const from = fromSessionIdsOf(chosen)
  return {
    fromSessionId: from.length > 0 ? from[0] : null,
    at: textOf(chosen.at) || null,
    by: textOf(chosen.by) || null,
  }
}

/** 当前环登记行（`chain.managers[]`；未注册 ⇒ null）→ 只读投影（⛔ 不改链）。 */
function chainEntryOf(chain, ring) {
  const row = ringManagerOf(chain, ring)
  if (!isObject(row)) return null
  return {
    ring: Number.isInteger(row.ring) ? row.ring : ring,
    sessionId: textOf(row.sessionId) || null,
    name: textOf(row.name) || null,
    registeredAt: textOf(row.registeredAt) || null,
    archivedAt: textOf(row.archivedAt) || null,
  }
}

/** 注册表行（`state.managers`）按 sessionId 命中 → 只读投影（未注册 ⇒ null）。 */
function registryEntryOf(state, sessionId, archivedSet) {
  const id = textOf(sessionId)
  if (id === '') return null
  const rows = isObject(state) && Array.isArray(state.managers) ? state.managers : []
  const row = rows.find((item) => isObject(item) && textOf(item.sessionId) === id)
  if (!isObject(row)) return null
  const archivedAt = textOf(row.archivedAt)
  return {
    name: textOf(row.name) || null,
    sessionId: id,
    archived: (archivedSet !== undefined && archivedSet.has(id)) || archivedAt !== '',
    source: textOf(row.source) || null,
    updatedAt: textOf(row.updatedAt) || null,
  }
}

/**
 * scope-only 目标解析（纯函数、只读、永不抛）：**只认未归档 scope**；空/多/归档 ⇒ fail-closed。
 *
 * 语义（T-20261206-683）：
 *  - 显式 `requestedScopeId` ⇒ 只认该行：不存在 `scope-missing`、已归档 `scope-archived`；
 *  - 未给 ⇒ **入口禁止自动选**（`planHandover` 先报 `handover/no-active-chain`，要求显式传 scopeId）；
 *    本函数该分支只做只读候选归类（0 个 `no-unarchived-scope`、≥2 个 `scope-ambiguous`、
 *    恰 1 个返回目标），⛔ 入口不得据此猜 scope。
 *  - 返回 `leadSessionId` 可能为空（调用方 fail-closed：`scope-lead-unset`；⛔ createdBy 兜底）。
 *
 * @param {object} state state 文档（只读）
 * @param {string} [requestedScopeId]
 * @returns {{ok:boolean, scopeId:string, leadSessionId:string, reason:string,
 *   candidates:string[], archivedCandidates:string[], scopes:object[]}}
 */
export function resolveHandoverScopeOf(state, requestedScopeId = '') {
  const base = {
    ok: false,
    scopeId: '',
    leadSessionId: '',
    reason: '',
    candidates: [],
    archivedCandidates: [],
    scopes: [],
  }
  const rows = Array.isArray(state?.scopes) ? state.scopes.filter((row) => isObject(row) && textOf(row.id) !== '') : []
  const requested = textOf(requestedScopeId)
  if (requested !== '') {
    const row = rows.find((item) => textOf(item.id) === requested)
    if (!isObject(row)) return { ...base, scopeId: requested, reason: HANDOVER_SCOPE_ONLY_REASONS.SCOPE_MISSING }
    if (row.archived === true) {
      return { ...base, scopeId: requested, reason: HANDOVER_SCOPE_ONLY_REASONS.SCOPE_ARCHIVED, candidates: [requested], archivedCandidates: [requested] }
    }
    return { ...base, ok: true, scopeId: requested, leadSessionId: textOf(row.leadSessionId), candidates: [requested], scopes: [row] }
  }
  const allIds = rows.map((row) => textOf(row.id))
  if (allIds.length === 0) return { ...base, reason: HANDOVER_SCOPE_ONLY_REASONS.NO_UNARCHIVED_SCOPE }
  const live = rows.filter((row) => row.archived !== true)
  if (live.length === 0) {
    return {
      ...base,
      reason: HANDOVER_SCOPE_ONLY_REASONS.SCOPE_ARCHIVED,
      archivedCandidates: allIds,
    }
  }
  if (live.length > 1) {
    return {
      ...base,
      reason: HANDOVER_SCOPE_ONLY_REASONS.SCOPE_AMBIGUOUS,
      candidates: live.map((row) => textOf(row.id)),
      scopes: live,
    }
  }
  const only = live[0]
  return {
    ...base,
    ok: true,
    scopeId: textOf(only.id),
    leadSessionId: textOf(only.leadSessionId),
    candidates: [textOf(only.id)],
    scopes: [only],
  }
}

/**
 * 该 scope 下的在飞链（只读）：活动链 + 当前环票未终态 = 在飞。
 * `mirror` 只对**恰 1 条**在飞链沿用既有登记（key=chainId）；0 条/多条 ⇒ 不建镜像（可见 reason）。
 *
 * @param {object} state state 文档（只读）
 * @param {string} scopeId
 * @returns {{chainIds:string[], activeChainIds:string[],
 *   inflight:Array<{chainId:string, cursor:number, ticketId:string, status:string}>}}
 */
export function scopeOnlyInFlightOf(state, scopeId) {
  const ids = chainIdsOfScope(state, scopeId)
  const chains = isObject(state?.chains) ? state.chains : {}
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const activeChainIds = []
  const inflight = []
  for (const id of ids) {
    const chain = chains[id]
    if (!isObject(chain)) continue
    if (!ACTIVE_STATUSES.includes(fromChainStatus(chain))) continue
    activeChainIds.push(id)
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    const ticketId = Array.isArray(chain.ticketIds) ? textOf(chain.ticketIds[cursor]) : ''
    const ticket = ticketId !== '' && isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
    if (!isObject(ticket) || isTerminalStatus(fromTicketStatus(ticket.status))) continue
    inflight.push({ chainId: id, cursor, ticketId, status: fromTicketStatus(ticket.status) })
  }
  return { chainIds: ids, activeChainIds, inflight }
}

/** scope-only 解析失败的可见 message（不猜；给候选/归档 id）。 */
function scopeOnlyResolutionMessageOf(resolved, requestedScopeId) {
  const reason = resolved.reason
  if (reason === HANDOVER_SCOPE_ONLY_REASONS.SCOPE_AMBIGUOUS) {
    return `工作区有 ${resolved.candidates.length} 个未归档 scope（${resolved.candidates.join(', ')}）：scope-only 须唯一目标 ⇒ 显式传 scopeId（⛔ 猜；零迁移、零事件）`
  }
  if (reason === HANDOVER_SCOPE_ONLY_REASONS.SCOPE_ARCHIVED) {
    const ids = resolved.archivedCandidates.length > 0 ? resolved.archivedCandidates.join(', ') : (requestedScopeId || '(未知)')
    return `没有可交接的未归档 scope（归档=只读终态：${ids}）；零迁移、零事件`
  }
  if (reason === HANDOVER_SCOPE_ONLY_REASONS.SCOPE_MISSING) {
    return `scope ${requestedScopeId} 在 state.scopes 中不存在（⛔ 不猜）；零迁移、零事件`
  }
  return '工作区没有未归档 scope 可作为 scope-only 交接目标（无活动链、无 scope ⇒ ⛔ 猜）；零迁移、零事件'
}

/** scope-only 解析失败的可见 nextActions（redirect 到 scope_create / 显式 scopeId）。 */
function scopeOnlyResolutionActionsOf(reason, requestedScopeId) {
  const actions = []
  if (reason === HANDOVER_SCOPE_ONLY_REASONS.SCOPE_AMBIGUOUS) {
    actions.push('显式传 scopeId 选择要交接的 scope（superagent_scope_list 只读查看候选 id）')
  }
  if (reason === HANDOVER_SCOPE_ONLY_REASONS.SCOPE_ARCHIVED) {
    actions.push('归档 scope 是只读终态：⛔ 不可交接；如需继续请新建 scope（scope_create 会自动写 lead）')
  }
  if (reason === HANDOVER_SCOPE_ONLY_REASONS.NO_UNARCHIVED_SCOPE || reason === HANDOVER_SCOPE_ONLY_REASONS.SCOPE_MISSING) {
    actions.push('先建 scope（superagent_scope_create 自动把调用者 root 写为 lead）再交接')
  }
  if (reason === HANDOVER_SCOPE_ONLY_REASONS.SCOPE_CHAIN_MISMATCH) {
    actions.push(`scopeId=${requestedScopeId || '(未给)'} 与 chainId 不属于同一 scope：核对后只传一个，或传匹配的一对`)
  }
  actions.push('只读查看账本：superagent_scope_list({id}) / superagent_chain_status({chainId})')
  return actions
}

/**
 * 规划 handover（**纯函数**；不改入参；返回迁移计划 + 审计行）。
 *
 * @param {object} input
 * @param {object} input.state 现盘 state 文档（只读）
 * @param {string} [input.chainId] 链号；缺省时按「唯一活动链」解析（0 条 ⇒ 无活动链 ⇒ scope-only；>1 ⇒chain-ambiguous）
 * @param {string} [input.scopeId] scope-only 显式目标（无活动链也可；与 chainId 同传时必须属于同一 scope）
 * @param {string} input.toSessionId 目标 lead 会话（必须已 attach：`targetVerdict.ok===true`）
 * @param {{ok:boolean, code?:string, reason?:string}} [input.targetVerdict] 目标会话 root 校验结论（宿主注入）
 * @param {string[]} [input.rootValidSessionIds] 校验后有效 root 集合（chain.originSessionId 的 root 证据）
 * @param {Iterable<string>|undefined} [input.archivedSessionIds] 已归档集合（undefined=不可得；⛔ 不当空集）
 * @param {number} [input.expectCursor] 期望链 cursor（不符 ⇒ cursor-mismatch，防并发换会话）
 * @param {{ring?:number,name?:string,sessionId?:string}} [input.manager] 可选：当前环新总管（须宿主先建 subagent）
 * @param {string} [input.callerSessionId] 调用方会话（E-5 新锚点：== 当前 scope lead ⇒ 放行；生产由工具层
 *   `originSessionId` 传入；缺省≠toSessionId，⛔ 不用 toSessionId 自接管凑锚点）
 * @param {string} [input.fromLeadSessionId] 显式旧 lead（E-5：必须 == 当前 scope.leadSessionId；程序化调用用）
 * @param {string} [input.reason] 发起原因（审计）
 * @param {string} [input.at] 时间戳（审计）
 * @returns {object} `{ok, code?, message?, chainId, changed, migrated, audit, manager, inflight, cursor, reason, at}`
 */
export function planHandover(input = {}) {
  const i = isObject(input) ? input : {}
  const state = isObject(i.state) ? i.state : undefined
  const at = textOf(i.at) || new Date().toISOString()
  const base = { ok: false, chainId: '', changed: false, migrated: { chain: null, scope: null, tickets: [] }, audit: [], manager: null, inflight: null, cursor: null, reason: textOf(i.reason), at }
  if (state === undefined) return { ...base, code: HANDOVER_CODES.NO_STATE, message: 'state 不可读（workspace/state.json 缺失或坏）' }
  const toSessionId = textOf(i.toSessionId)
  if (toSessionId === '') return { ...base, code: HANDOVER_CODES.BAD_INPUT, message: 'toSessionId 必填（缺省=调用方会话）' }
  const targetVerdict = isObject(i.targetVerdict) ? i.targetVerdict : { ok: false, code: 'target-not-validated' }
  const archivedSet = i.archivedSessionIds === undefined
    ? undefined
    : (i.archivedSessionIds instanceof Set
      ? i.archivedSessionIds
      : new Set(Array.isArray(i.archivedSessionIds) ? i.archivedSessionIds.filter((id) => typeof id === 'string') : []))
  const ledgerSet = managerOrWorkerSessionIdsOf(state)
  const rootValidSet = new Set((Array.isArray(i.rootValidSessionIds) ? i.rootValidSessionIds : []).map((id) => textOf(id)).filter((id) => id !== ''))

  // ① 链定位 / scope-only 判定：
  //    - 显式 chainId ⇒ 链分支（现行语义逐字不变）；
  //    - 显式 scopeId（无 chainId）⇒ **scope-only**（无活动链也可；scope-only 只在显式 scopeId 下成立）；
  //    - 都没给 ⇒ 唯一活动链走链分支；多条 ⇒ chain-ambiguous；**0 条 ⇒ no-active-chain**
  //      + nextActions「显式传 scopeId」（⛔ 自动选唯一未归档 scope）。
  const requestedScopeId = textOf(i.scopeId)
  let chainId = textOf(i.chainId)
  let scopeOnly = false
  let chain
  let cursor = null
  if (chainId === '') {
    if (requestedScopeId !== '') {
      scopeOnly = true
    } else {
      const active = activeChainsOf(state)
      if (active.length > 1) {
        return {
          ...base,
          code: HANDOVER_CODES.CHAIN_AMBIGUOUS,
          message: `工作区有 ${active.length} 条活动链；请显式传 chainId 或 scopeId（⛔ 不猜）`,
          chains: active.map((row) => textOf(row.id)).filter((id) => id !== ''),
        }
      }
      if (active.length === 1) {
        chainId = textOf(active[0].id)
      } else {
        // R1 §4.1：0 条活动链 ⇒ 结构化 no-active-chain；scope-only 必须显式 scopeId（⛔ 不猜 scope）。
        return {
          ...base,
          code: HANDOVER_CODES.NO_ACTIVE_CHAIN,
          message: '工作区无活动链（queued/running/paused/needs_you）可接管：scope-only 交接必须**显式传 scopeId**（⛔ 不自动选唯一未归档 scope）',
          nextActions: [
            '显式传 scopeId 做 scope-only 交接：superagent_handover({scopeId:"<scope id>", toSessionId:"<新 root 会话>"})（只写 scope.leadSessionId/updatedAt）',
            '只读查看候选 scope：superagent_scope_list()',
            '无 scope 时先 superagent_scope_create（自动把调用者 root 写为 lead）再交接',
          ],
        }
      }
    }
  }
  if (scopeOnly && i.expectCursor !== undefined && i.expectCursor !== null) {
    return { ...base, scopeOnly: true, code: HANDOVER_CODES.BAD_INPUT, message: '`expectCursor` 只适用链分支（scope-only 无链 cursor，⛔ 不猜）' }
  }
  if (!scopeOnly) {
    chain = isObject(state.chains) ? state.chains[chainId] : undefined
    if (!isObject(chain)) return { ...base, chainId, code: HANDOVER_CODES.CHAIN_NOT_FOUND, message: `链 ${chainId} 不存在` }
    const chainStatus = fromChainStatus(chain)
    if (isTerminalStatus(chainStatus)) {
      return { ...base, chainId, code: HANDOVER_CODES.CHAIN_TERMINAL, message: `链 ${chainId} 已终态（${chainStatus}），无需接管` }
    }
    if (!ACTIVE_STATUSES.includes(chainStatus)) {
      return { ...base, chainId, code: HANDOVER_CODES.CHAIN_NOT_FOUND, message: `链 ${chainId} 状态 ${chainStatus || '(空)'} 非活动态` }
    }
    cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    if (i.expectCursor !== undefined && i.expectCursor !== null && (Number.isInteger(i.expectCursor) ? i.expectCursor !== cursor : true)) {
      return { ...base, chainId, cursor, code: HANDOVER_CODES.CURSOR_MISMATCH, message: `expectCursor=${i.expectCursor} 与现盘 cursor=${cursor} 不符（并发换会话/链已推进），⛔ 未迁移` }
    }
  }
  // 出参：scope-only ⇒ chainId/cursor 为 null（无链语义；⛔ 用 '' 冒充链号）。
  const chainIdOut = scopeOnly ? null : chainId
  const cursorOut = scopeOnly ? null : cursor

  // ② 目标 lead 校验（root 校验归 resolver；本模块只消费结论，⛔ 不写 state.leadSession）
  if (targetVerdict.ok !== true) {
    return {
      ...base,
      chainId: chainIdOut,
      cursor: cursorOut,
      scopeOnly,
      code: HANDOVER_CODES.TARGET_NOT_ATTACHED,
      message: `目标会话 ${toSessionId} 不是有效 root/秘书候选（${textOf(targetVerdict.code) || 'not-attached'}）。请先在该新会话内发一条消息使其 attach（attach 只证明它是有效 root，**≠ 授权交接**；授权锚见 handover 的 caller/fromLeadSessionId），再调用 handover`,
      targetCode: textOf(targetVerdict.code) || null,
    }
  }
  if (archivedSet !== undefined && archivedSet.has(toSessionId)) {
    return { ...base, chainId: chainIdOut, cursor: cursorOut, scopeOnly, code: HANDOVER_CODES.TARGET_ARCHIVED, message: `目标会话 ${toSessionId} 已归档，不能作为接管目标` }
  }
  if (ledgerSet.has(toSessionId) || toSessionId.startsWith('worker-') || toSessionId.startsWith('manager-')) {
    return { ...base, chainId: chainIdOut, cursor: cursorOut, scopeOnly, code: HANDOVER_CODES.TARGET_IS_MANAGER, message: `目标会话 ${toSessionId} 是账本总管/执行者会话（⛔ 不能接管）` }
  }

  const audit = []
  const pushAudit = (row) => audit.push(row)

  /** 目标有效性（root 校验结论；早期返回已保证 targetVerdict.ok===true，这里保留显式判据防未来改动）。 */
  const targetValid = targetVerdict.ok === true || rootValidSet.has(toSessionId)

  // ③ scope 定位 + fail-closed（**只交接 scope**：唯一写入 `scope.leadSessionId` + `scope.updatedAt`）。
  //    链/票归属字段一律不改：读侧 `effectiveChainOwnerOf` 在 scope lead 非空时已认 scope lead
  //    （`chain-authority.js` 单点），链/票只是跟随读取。
  //    fail-closed（零写零事件）：无 scope / scope 行缺失 / scope 已归档 / scope 无 lead。
  //    理由（R1 §4）：若 handover 在 scope 无 lead 时回落写 chain.ownerSessionId，就是重新引入
  //    「第二个可变控制者」——正是用户要消掉的歧义。
  let scopeRow
  let scopeIdOfChain = ''
  let inFlightInfo = null
  if (scopeOnly) {
    const resolved = resolveHandoverScopeOf(state, requestedScopeId)
    if (resolved.ok !== true) {
      return {
        ...base,
        chainId: chainIdOut,
        cursor: cursorOut,
        scopeOnly: true,
        code: HANDOVER_CODES.SCOPE_NOT_READY,
        scopeId: resolved.scopeId || requestedScopeId || null,
        reason: resolved.reason,
        ...(resolved.candidates.length > 0 ? { candidates: [...resolved.candidates] } : {}),
        ...(resolved.archivedCandidates.length > 0 ? { archivedScopeIds: [...resolved.archivedCandidates] } : {}),
        message: scopeOnlyResolutionMessageOf(resolved, requestedScopeId),
        nextActions: scopeOnlyResolutionActionsOf(resolved.reason, requestedScopeId),
      }
    }
    scopeRow = resolved.scopes[0]
    scopeIdOfChain = resolved.scopeId
    if (chainId !== '' && !chainIdsOfScope(state, scopeIdOfChain).includes(chainId)) {
      return {
        ...base,
        chainId: chainIdOut,
        cursor: cursorOut,
        scopeOnly: true,
        code: HANDOVER_CODES.SCOPE_NOT_READY,
        scopeId: scopeIdOfChain,
        reason: HANDOVER_SCOPE_ONLY_REASONS.SCOPE_CHAIN_MISMATCH,
        message: `chainId=${chainId} 不属于 scope ${scopeIdOfChain}（scope-only 与链分支须指向同一 scope）；零迁移、零事件`,
        nextActions: scopeOnlyResolutionActionsOf(HANDOVER_SCOPE_ONLY_REASONS.SCOPE_CHAIN_MISMATCH, scopeIdOfChain),
      }
    }
    inFlightInfo = scopeOnlyInFlightOf(state, scopeIdOfChain)
  } else {
    scopeRow = scopeOfChain(state, chain)
    scopeIdOfChain = textOf(scopeRow?.id) || textOf(chain.scopeId)
  }
  const scopeNotReady = (reason, message) => ({
    ...base,
    chainId: chainIdOut,
    cursor: cursorOut,
    scopeOnly,
    code: HANDOVER_CODES.SCOPE_NOT_READY,
    scopeId: scopeIdOfChain || null,
    reason,
    message,
  })
  if (!scopeOnly) {
    if (scopeIdOfChain === '') {
      return scopeNotReady('chain-has-no-scope', `链 ${chainId} 未绑定 scope：handover 只交接 scope（⛔ 不迁 chain/ticket 字段）；请先用 superagent_scope_create 绑定 lead`)
    }
    if (!isObject(scopeRow)) {
      return scopeNotReady('scope-missing', `链 ${chainId} 绑定的 scope ${scopeIdOfChain} 在 state.scopes 中不存在（⛔ 不猜）；请先补建/修复 scope 再交接`)
    }
  }
  // 显式 scopeId 与链分支解析出的 scope 必须一致（`scopeId`+`chainId` 同传时）。
  if (requestedScopeId !== '' && requestedScopeId !== scopeIdOfChain) {
    return {
      ...scopeNotReady(HANDOVER_SCOPE_ONLY_REASONS.SCOPE_CHAIN_MISMATCH, `scopeId=${requestedScopeId} 与 chainId=${chainId} 所属 scope ${scopeIdOfChain || '(无)'} 不一致；零迁移、零事件`),
      nextActions: scopeOnlyResolutionActionsOf(HANDOVER_SCOPE_ONLY_REASONS.SCOPE_CHAIN_MISMATCH, requestedScopeId),
    }
  }
  if (scopeRow.archived === true) {
    return scopeNotReady('scope-archived', `scope ${scopeIdOfChain} 已归档，不能作为交接目标（归档=只读终态）`)
  }
  const currentScopeLead = textOf(scopeRow.leadSessionId)
  const scopeCreatedBy = textOf(scopeRow.createdBy)
  if (currentScopeLead === '') {
    // D2（用户明话）：legacy 空 lead **不允许 createdBy 兜底**；空/非 root/归档 ⇒ fail-closed（零写零事件）。
    return {
      ...scopeNotReady('scope-lead-unset', `scope ${scopeIdOfChain} 的 leadSessionId 为空（legacy 无 lead）：handover 只写 scope lead（⛔ 不回落写 chain.ownerSessionId；⛔ 不用 createdBy 兜底）。请先由有效 root 会话新建 scope（scope_create 自动写 lead），或由现任 lead 会话发起交接`),
      nextActions: [
        `在有效 root 会话内新建 scope（superagent_scope_create 自动把调用者 root 写为 lead），再对 ${scopeIdOfChain} 做交接`,
        '新会话先发消息 attach 只证明 root 有效，≠ 授权；scope 无 lead 时 ⛔ 不允许 createdBy 兜底',
        `只读查看负责会话：superagent_scope_list({id:"${scopeIdOfChain}"})`,
      ],
    }
  }
  // E-5（新锚点，T-20261205-673）：放行必须能确认「当前 scope lead 授权本次交接」。
  //  ① 显式 `fromLeadSessionId` == 当前 scope.leadSessionId（程序化调用显式声明旧 lead）；
  //  ② 调用方 `callerSessionId` == 当前 scope.leadSessionId（当前 lead 自己交接）；
  //  ③ 兼容旧锚：当前 scope lead 仍是链记录 owner（尚未 scope-only 化的旧数据）。
  // 都成立不了（或显式 from 与当前 lead 不一致）⇒ **可见失败** `handover/scope-lead-mismatch` +
  // nextActions。⛔ 不再 ok:true/skipped：scope-only 后链 owner 已陈旧（第二次 handover 会被静默吃掉）。
  // ⛔ 不用 `toSessionId` 当 caller 锚点（否则任意有效 root 都能自接管抢 scope）。
  const oldOwnerField = scopeOnly ? '' : textOf(chain.ownerSessionId)
  const callerSessionId = textOf(i.callerSessionId)
  const explicitFromLead = textOf(i.fromLeadSessionId)
  const scopeLeadMismatch = (mismatchReason, detail) => ({
    ...base,
    chainId: chainIdOut,
    cursor: cursorOut,
    scopeOnly,
    code: HANDOVER_CODES.SCOPE_LEAD_MISMATCH,
    scopeId: scopeIdOfChain || null,
    reason: mismatchReason,
    currentScopeLead: currentScopeLead || null,
    callerSessionId: callerSessionId || null,
    fromLeadSessionId: explicitFromLead || null,
    message: `${detail}；零迁移、零事件（⛔ 未写 scope/链/票）。`,
    nextActions: [
      `在「当前 scope lead」会话（${currentScopeLead || '(无)'}）内重试 superagent_handover（caller==scope lead 才放行）`,
      '新会话先发消息 attach 只证明 root 有效，**≠ 授权**；授权来自旧 lead 发起或显式 fromLeadSessionId=<当前 scope lead>',
      `只读查看负责会话：superagent_scope_list({id:"${scopeIdOfChain}"})`,
      '程序化调用（非工具面）：planHandover/createHandover 传 fromLeadSessionId=<当前 scope lead> 显式声明旧 lead',
    ],
  })
  let scopeLeadAction = 'unchanged'
  let scopeLeadChanged = false
  if (currentScopeLead !== '' && currentScopeLead === toSessionId) {
    // 幂等路径：scope lead 已是目标 ⇒ 无需旧 lead 证据。
    scopeLeadAction = 'unchanged'
  } else {
    if (explicitFromLead !== '' && explicitFromLead !== currentScopeLead) {
      return scopeLeadMismatch('from-lead-session-mismatch', `显式 fromLeadSessionId=${explicitFromLead} 与当前 scope lead=${currentScopeLead || '(空)'} 不一致`)
    }
    const anchorVia = explicitFromLead !== ''
      ? 'from-lead-session'
      : (callerSessionId !== '' && callerSessionId === currentScopeLead)
        ? 'caller-session'
        : (currentScopeLead !== '' && currentScopeLead === oldOwnerField)
          ? 'chain-owner'
          : ''
    if (targetValid !== true || anchorVia === '') {
      return scopeLeadMismatch('scope-lead-mismatch', `无法确认当前 scope lead=${currentScopeLead || '(空)'} 授权本次交接（调用方=${callerSessionId || '(未知)'}；显式 from=${explicitFromLead || '(未传)'}）`)
    }

    scopeLeadAction = 'migrated'
    scopeLeadChanged = true
  }
  if (scopeLeadAction !== 'unchanged') {
    pushAudit({
      kind: 'scope-lead',
      ref: scopeIdOfChain,
      before: currentScopeLead || null,
      after: scopeLeadChanged ? toSessionId : (currentScopeLead || null),
      action: scopeLeadAction,
    })
  }
  // 只读可观测：该 scope 下链数（旧口径会级联迁这些链的 owner；本批改为只读跟随 scope lead）。
  const affectedChains = chainIdsOfScope(state, scopeIdOfChain).length

  // ④ chain.originSessionId：**不再迁移**（A4b 起只记录发起者历史，不参与投递/归属/权限判定）。
  const oldChainOrigin = scopeOnly ? '' : textOf(chain.originSessionId)

  // ⑤ 未终态票 originSessionId：**不再迁移**；只保留只读「未改」视图。
  //    ⚠️ 已知读路径缺口（本轮不并入，见 R1 §2）：`injection-address.js` / `per-ticket-starter.js`
  //    仍把票 origin 排在 chain owner（=scope lead）之前；旧 lead 仍 live 时这两处可能投旧 lead。
  const tickets = isObject(state.tickets) ? state.tickets : {}
  const ticketPlans = []
  if (!scopeOnly) {
    for (const ticket of Object.values(tickets)) {
      if (!isObject(ticket)) continue
      if (textOf(ticket.chainId) !== chainId) continue
      const status = fromTicketStatus(ticket.status)
      if (isTerminalStatus(status)) continue
      const ticketId = textOf(ticket.id)
      if (ticketId === '') continue
      const origin = textOf(ticket.originSessionId)
      ticketPlans.push({
        ticketId,
        before: origin || null,
        after: origin || null,
        action: 'unchanged',
        reason: 'scope-only',
        dispatchResolve: [],
      })
    }
  }
  ticketPlans.sort((left, right) => (left.ticketId < right.ticketId ? -1 : (left.ticketId > right.ticketId ? 1 : 0)))

  // ⑥ 当前环新总管（可选；缺省不注册，返回可执行 hint）。scope-only 无链 ⇒ 不适用（仅回 hint）。
  const ring = Number.isInteger(i.manager?.ring) && i.manager.ring > 0 ? i.manager.ring : (Number.isInteger(cursor) ? cursor + 1 : 1)
  const plannedTotal = scopeOnly ? 0 : (plannedRingTotalOf(chain) ?? (Array.isArray(chain.ticketIds) ? chain.ticketIds.length : 0))
  // A2：三值读数——chainEntry（链内该环登记行）/ registry（state.managers 注册行）/ live+reachable（宿主注入）。
  // 缺省 manager 时也读：实际已注册却只回 registered:false 是本次要修的「读数与事实矛盾」。
  const hasRingRows = scopeOnly ? false : (Array.isArray(chain.managers) && chain.managers.length > 0)
  const chainEntry = hasRingRows ? chainEntryOf(chain, ring) : null
  const effectiveManagerId = scopeOnly ? textOf(i.manager?.sessionId) : (textOf(i.manager?.sessionId) || textOf(chainEntry?.sessionId) || (hasRingRows ? '' : textOf(chain.managerSessionId)))
  const registry = registryEntryOf(state, effectiveManagerId, archivedSet)
  const manager = (() => {
    if (scopeOnly) {
      const m = isObject(i.manager) ? i.manager : undefined
      if (m === undefined) {
        return {
          ring,
          name: null,
          sessionId: null,
          registered: false,
          chainEntry: null,
          registry: null,
          hint: 'scope-only 无链：环总管注册不适用（有链后走 superagent_chain_managers_set / handover 链分支）',
        }
      }
      return {
        ring,
        name: textOf(m.name) || null,
        sessionId: textOf(m.sessionId) || null,
        registered: false,
        planned: true,
        code: 'chain-managers/scope-only-no-chain',
        hint: 'scope-only 无链：⛔ 不注册环总管（仅链分支支持）',
        chainEntry: null,
        registry: registryEntryOf(state, textOf(m.sessionId), archivedSet),
      }
    }
    const m = isObject(i.manager) ? i.manager : undefined
    if (m === undefined) {
      return {
        ring,
        name: textOf(chainEntry?.name) || null,
        sessionId: textOf(chainEntry?.sessionId) || textOf(registry?.sessionId) || null,
        registered: false,
        chainEntry,
        registry,
        hint: (chainEntry !== null || registry !== null)
          ? '当前环总管已登记（见 chainEntry/registry）；换人/重注册用 superagent_chain_managers_set（或 handover 传 manager:{ring,name,sessionId}）'
          : '当前环总管未注册：秘书建 subagent 后调用 superagent_chain_managers_set（或 handover 传 manager:{ring,name,sessionId}）',
      }
    }
    const name = textOf(m.name) || textOf(chainEntry?.name) || perTicketManagerNameOf(chain, ring)
    const sessionId = textOf(m.sessionId)
    return {
      ring,
      name,
      sessionId,
      registered: false,
      planned: true,
      chainEntry,
      registry: registryEntryOf(state, sessionId || textOf(chainEntry?.sessionId), archivedSet),
      ...(plannedTotal > 0 && ring > plannedTotal ? { outOfRange: true } : {}),
    }
  })()

  // ⑦ in-flight 环（默认等完成；⛔ 不打断/不重跑）＋ mirror 链选择。
  //    R1b-2（C）：scope-only 改为**逐链一行镜像**——0 条在飞 ⇒ 无 mirror；每条在飞链各一行；
  //    多条不再跳过（旧 `scope-only-multi-inflight` 只保留为历史字符串，不再产出）；超上限截断 + overflow 可见。
  let inflight
  let mirrorChainId = scopeOnly ? '' : chainId
  let mirrorSkipReason = ''
  let mirrorChainIds = scopeOnly ? [] : (chainId !== '' ? [chainId] : [])
  let mirrorOverflow = false
  if (scopeOnly) {
    const info = inFlightInfo ?? scopeOnlyInFlightOf(state, scopeIdOfChain)
    if (info.inflight.length === 1) {
      const row = info.inflight[0]
      mirrorChainId = row.chainId
      inflight = {
        ticketId: row.ticketId,
        status: row.status,
        advice: row.status === 'queued' ? HANDOVER_INFLIGHT_ADVICE.QUEUED : HANDOVER_INFLIGHT_ADVICE.WAIT,
        chainId: row.chainId,
        scopeOnly: true,
      }
    } else {
      mirrorSkipReason = info.chainIds.length === 0
        ? 'scope-only-no-chain'
        : (info.inflight.length === 0 ? 'scope-only-no-inflight' : '')
      inflight = {
        ticketId: '',
        status: 'none',
        advice: HANDOVER_INFLIGHT_ADVICE.NONE,
        scopeOnly: true,
        ...(info.chainIds.length > 0 ? { chainCount: info.chainIds.length } : {}),
        ...(info.inflight.length > 1
          ? {
            inflightChainCount: info.inflight.length,
            // 只增多链明细（旧形状 ticketId:''/status:'none'/advice:NONE 保持）。
            chains: info.inflight.map((row) => ({ chainId: row.chainId, ticketId: row.ticketId, status: row.status })),
          }
          : {}),
      }
    }
    const inflightChainIds = []
    for (const row of info.inflight) {
      if (row.chainId !== '' && !inflightChainIds.includes(row.chainId)) inflightChainIds.push(row.chainId)
    }
    mirrorChainIds = inflightChainIds.slice(0, HANDOVER_MIRROR_MAX_ROWS)
    if (inflightChainIds.length > HANDOVER_MIRROR_MAX_ROWS) {
      // ⛔ 不提上限：超出的链不建镜像，但必须可见（overflow + skipReason）。
      mirrorOverflow = true
      mirrorSkipReason = 'scope-only-overflow'
    }
  } else {
    const currentTicketId = Array.isArray(chain.ticketIds) ? textOf(chain.ticketIds[cursor]) : ''
    const currentTicket = currentTicketId !== '' && isObject(tickets[currentTicketId]) ? tickets[currentTicketId] : undefined
    if (!isObject(currentTicket)) {
      inflight = { ticketId: '', status: 'none', advice: HANDOVER_INFLIGHT_ADVICE.NONE }
    } else {
      const status = fromTicketStatus(currentTicket.status)
      inflight = {
        ticketId: currentTicketId,
        status,
        advice: status === 'queued' ? HANDOVER_INFLIGHT_ADVICE.QUEUED : HANDOVER_INFLIGHT_ADVICE.WAIT,
        managerSessionId: textOf(ringManagerOf(chain, cursor + 1)?.sessionId) || null,
      }
    }
  }

  // 只交接 scope ⇒ `changed` 只看 scope lead 是否真的变化。
  // （旧口径的链 owner/origin/票/createdBy/级联项全部删除：这些字段不再写，不能由它们触发 changed，
  //  否则会出现「报告 changed:true、账本没写」的 E-4 类误导。）
  const changed = scopeLeadChanged
  const scopeLeadAfter = scopeLeadChanged ? toSessionId : currentScopeLead
  return {
    ok: true,
    chainId: chainIdOut,
    scopeId: scopeIdOfChain,
    scopeOnly,
    toSessionId,
    cursor: cursorOut,
    chain: scopeOnly ? null : chain,
    changed,
    // 只读可观测视图（只增字段）：受影响 scope 与链数（用于报告「未改链、读侧跟随」）。
    scope: {
      scopeId: scopeIdOfChain,
      leadBefore: currentScopeLead || null,
      leadAfter: scopeLeadAfter || null,
      affectedChains,
      ...(scopeOnly ? { scopeOnly: true } : {}),
    },
    migrated: {
      // 只读「未改」视图：链/票归属字段一律保持原值（⛔ 不再写）。scope-only 无链 ⇒ null。
      chain: scopeOnly
        ? null
        : {
          ownerSessionId: { before: oldOwnerField || null, after: oldOwnerField || null, action: 'unchanged', reason: 'scope-only' },
          originSessionId: { before: oldChainOrigin || null, after: oldChainOrigin || null, action: 'unchanged', reason: 'scope-only' },
        },
      // scope lead 是**唯一**迁移字段；createdBy 只记录创建者历史（A4a 起不参与判定），handover 不写。
      scope: {
        scopeId: scopeIdOfChain,
        leadSessionId: {
          before: currentScopeLead || null,
          after: scopeLeadAfter || null,
          action: scopeLeadAction,
        },
        createdBy: { before: scopeCreatedBy || null, after: scopeCreatedBy || null, action: 'unchanged', reason: 'scope-only' },
      },
      // 级联写已删除：同 scope 其它链的 owner 保持原值，读侧跟随 scope lead（保留空数组作形状兼容）。
      cascadedChains: [],
      tickets: ticketPlans,
    },
    audit,
    manager,
    inflight,
    mirrorChainId,
    // R1b-2（C）：逐链镜像候选（去重保序；scope-only 多条不再 skip）。旧 `mirrorChainId` 保持兼容
    // （恰 1 条 ⇒ 该链，否则 ''）。
    mirrorChainIds,
    mirrorMultiChain: mirrorChainIds.length > 1,
    ...(mirrorOverflow ? { mirrorOverflow: true } : {}),
    mirrorSkipReason,
    reason: textOf(i.reason),
    at,
  }
}

/**
 * 应用 handover 计划（**在宿主 `withState` 事务内调用**；只写 `scope.leadSessionId` + `scope.updatedAt`，
 * ⛔ 不改 chain.ownerSessionId/origin/chain.updatedAt/票 origin/dispatchResolve/业务状态）。
 * 事务内重新校验链存在/活动/`expectCursor` + scope 存在/未归档/**live lead 仍等于计划 before**
 * （防并发 `scope_update` 被静默覆盖）；不符 ⇒ `code='handover/state-changed'`（零部分写）。
 *
 * @param {object} state live state 文档（就地修改）
 * @param {object} plan `planHandover` 返回值
 * @returns {{ok:boolean, code?:string, changed?:boolean, chainId?:string, scopeId?:string,
 *   scopeLeadChangedNow?:boolean, scopeLeadBefore?:string, scopeLeadAfter?:string}}
 */
export function applyHandoverPlan(state, plan) {
  const doc = isObject(state) ? state : undefined
  const p = isObject(plan) ? plan : undefined
  if (doc === undefined || p === undefined || p.ok !== true) return { ok: false, code: HANDOVER_CODES.BAD_INPUT }
  const scopeOnly = p.scopeOnly === true
  let chainId = ''
  if (!scopeOnly) {
    chainId = textOf(p.chainId)
    const chain = isObject(doc.chains) ? doc.chains[chainId] : undefined
    if (!isObject(chain)) return { ok: false, code: HANDOVER_CODES.CHAIN_NOT_FOUND }
    const status = fromChainStatus(chain)
    if (!ACTIVE_STATUSES.includes(status)) return { ok: false, code: HANDOVER_CODES.CHAIN_TERMINAL }
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    if (p.cursor !== null && p.cursor !== undefined && cursor !== p.cursor) {
      return { ok: false, code: HANDOVER_CODES.STATE_CHANGED }
    }
  }
  const scopePlan = isObject(p.migrated?.scope) ? p.migrated.scope : undefined
  const toSessionId = textOf(p.toSessionId) || textOf(scopePlan?.leadSessionId?.after)
  if (toSessionId === '') return { ok: false, code: HANDOVER_CODES.BAD_INPUT }
  const scopeId = textOf(scopePlan?.scopeId)
  if (scopeId === '') return { ok: false, code: HANDOVER_CODES.STATE_CHANGED }
  // 预校验（任一不符 ⇒ 整笔拒绝，⛔ 零部分写）：scope 行存在且未归档。
  const liveScope = Array.isArray(doc.scopes)
    ? doc.scopes.find((row) => isObject(row) && textOf(row.id) === scopeId)
    : undefined
  if (!isObject(liveScope) || liveScope.archived === true) return { ok: false, code: HANDOVER_CODES.STATE_CHANGED }
  const leadBefore = textOf(liveScope.leadSessionId)
  const plannedLeadBefore = textOf(scopePlan?.leadSessionId?.before)
  // 事务内按 live scope 复校验：
  //  - live lead 仍等于计划 before ⇒ 正常写；
  //  - 已被并发改成目标 ⇒ 幂等 no-op（changed:false，⛔ 不重复写）；
  //  - 其它值 ⇒ state-changed（并发 scope_update 不得被静默覆盖；零部分写）。
  if (plannedLeadBefore !== '' && leadBefore !== plannedLeadBefore) {
    if (leadBefore === toSessionId) {
      return { ok: true, changed: false, chainId, scopeId, scopeLeadChangedNow: false, scopeLeadBefore: plannedLeadBefore, scopeLeadAfter: toSessionId }
    }
    return { ok: false, code: HANDOVER_CODES.STATE_CHANGED }
  }
  // 事务内并发保护：计划 before=''（直接调用方传入的空 lead 计划，入口已 fail-closed）若已被并发写入
  // lead ⇒ 零部分写（⛔ 静默覆盖）。
  if (plannedLeadBefore === '' && leadBefore !== '' && leadBefore !== toSessionId) {
    return { ok: false, code: HANDOVER_CODES.STATE_CHANGED }
  }
  const at = textOf(p.at) || new Date().toISOString()
  // 只应用 `action:'migrated'` 的计划；skipped/unchanged 计划不得写（createHandover 走幂等分支，
  // 直接调用方也可能传 stale/跳过计划 ⇒ 必须 no-op，⛔ 静默覆盖）。
  if (textOf(scopePlan?.leadSessionId?.action) !== 'migrated') {
    return { ok: true, changed: false, chainId, scopeId, scopeLeadChangedNow: false, scopeLeadBefore: leadBefore, scopeLeadAfter: leadBefore }
  }
  // 唯一写面：scope.leadSessionId + scope.updatedAt（⛔ 不写 chain 的任何字段）。
  let changed = false
  if (leadBefore !== toSessionId) {
    liveScope.leadSessionId = toSessionId
    liveScope.updatedAt = at
    changed = true
  }
  return {
    ok: true,
    changed,
    chainId,
    scopeId,
    scopeLeadChangedNow: changed,
    scopeLeadBefore: plannedLeadBefore || leadBefore,
    scopeLeadAfter: toSessionId,
  }
}

/**
 * handover 执行器工厂（依赖全注入、永不抛）。
 *
 * @param {object} deps
 * @param {(workspace:string)=>Promise<object>} deps.readState
 * @param {(workspace:string, mutate:(state:object)=>any)=>Promise<any>} deps.withState
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent]
 * @param {(workspace:string, state:object, sessionId:string)=>{ok:boolean, code?:string}} [deps.targetVerdictOf]
 * @param {(workspace:string, state:object)=>{candidates?:Array<{sessionId:string, verdict?:object}>}} [deps.rootCandidatesOf]
 * @param {()=>Iterable<string>|undefined} [deps.archivedSessionIds]
 * @param {(input:{workspace:string, chainId:string, managers:Array<object>, originSessionId:string})=>Promise<object>} [deps.registerManagers]
 * @param {(sessionId:string)=>boolean|null} [deps.liveOf] A2：会话是否 live（不可得 ⇒ null）
 * @param {(sessionId:string, callerSessionId:string)=>boolean|null} [deps.reachableOf] A2：总管是否在调用方 lead 子会话树
 * @param {(workspace:string)=>Promise<object[]|null>} [deps.readHandoverEvents] A2：events.jsonl 尾部 handover 事件（只读）
 * @param {(input:object)=>Promise<{ok:boolean,injected?:boolean,mode?:string,targetSessionId?:string,messageId?:string,code?:string,skipped?:string}>} [deps.injectSilentNotice]
 *   R2（handover-silent）：迁移成功后向**旧 lead 会话**投递一行静默指令（live inbox；未注入 ⇒ `silentNotice.skipped='no-injector'`）
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 */
export function createHandover(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const targetVerdictOfFn = typeof d.targetVerdictOf === 'function' ? d.targetVerdictOf : undefined
  const archivedIdsFn = typeof d.archivedSessionIds === 'function' ? d.archivedSessionIds : undefined
  const registerManagersFn = typeof d.registerManagers === 'function' ? d.registerManagers : undefined
  const liveOfFn = typeof d.liveOf === 'function' ? d.liveOf : undefined
  const reachableOfFn = typeof d.reachableOf === 'function' ? d.reachableOf : undefined
  const readHandoverEventsFn = typeof d.readHandoverEvents === 'function' ? d.readHandoverEvents : undefined
  // R2（handover-silent）：可选依赖；旧组装（未注入）⇒ 零行为变化。
  const injectSilentNoticeFn = typeof d.injectSilentNotice === 'function' ? d.injectSilentNotice : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()

  const archivedOf = () => {
    if (archivedIdsFn === undefined) return undefined
    try {
      const value = archivedIdsFn()
      if (value === undefined) return undefined
      return value instanceof Set ? value : new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
    } catch {
      return undefined
    }
  }

  /** A2：宿主注入的只读布尔探针（未注入/抛错/非布尔 ⇒ null，⛔ 不猜 false）。 */
  const boolProbe = async (fn, args) => {
    if (fn === undefined) return null
    try {
      const value = await fn(...args)
      return typeof value === 'boolean' ? value : null
    } catch {
      return null
    }
  }

  return async function handover(payload = {}) {
    const p = isObject(payload) ? payload : {}
    const workspace = textOf(p.workspace)
    const toSessionId = textOf(p.toSessionId)
    const reason = textOf(p.reason)
    if (workspace === '') return { ok: false, code: HANDOVER_CODES.BAD_INPUT, message: 'workspace 不能为空' }
    if (toSessionId === '') return { ok: false, code: HANDOVER_CODES.BAD_INPUT, message: 'toSessionId 必填（缺省=调用方会话，由工具层填充）' }
    const at = textOf(p.at) || nowFn()
    let state
    try {
      state = await readStateFn(workspace)
    } catch (error) {
      traceFn(`handover readState failed: ${String(error)}`)
      return { ok: false, code: HANDOVER_CODES.NO_STATE, message: 'state 读取失败' }
    }
    // 目标 root 校验：优先逐候选 verdict（与 resolver 同一 root 校验单一来源），结论注入 planHandover。
    let targetVerdict = { ok: false, code: 'target-not-validated' }
    let rootValidSessionIds = []
    if (targetVerdictOfFn !== undefined) {
      try {
        const verdict = await targetVerdictOfFn(workspace, state, toSessionId)
        if (isObject(verdict)) targetVerdict = verdict
      } catch {
        targetVerdict = { ok: false, code: 'target-validate-failed' }
      }
    }
    if (targetVerdict.ok === true && typeof d.rootCandidatesOf === 'function') {
      try {
        const candidates = await d.rootCandidatesOf(workspace, state)
        const rows = Array.isArray(candidates?.candidates) ? candidates.candidates.filter(isObject) : []
        rootValidSessionIds = rows
          .filter((row) => isObject(row.verdict) && row.verdict.ok === true)
          .map((row) => textOf(row.sessionId))
          .filter((id) => id !== '')
      } catch {
        rootValidSessionIds = []
      }
    }
    const plan = planHandover({
      state,
      chainId: p.chainId,
      scopeId: p.scopeId,
      toSessionId,
      targetVerdict,
      rootValidSessionIds,
      archivedSessionIds: archivedOf(),
      expectCursor: p.expectCursor,
      manager: p.manager,
      // E-5（T-20261205-673）：调用方会话（工具层 `originSessionId`）是「当前 scope lead 自己交接」的锚点。
      // ⛔ 不回落 `toSessionId`：自接管不得伪装成授权锚点（否则任意有效 root 都能抢 scope）。
      callerSessionId: textOf(p.originSessionId),
      fromLeadSessionId: p.fromLeadSessionId,
      reason,
      at,
    })
    if (plan.ok !== true) return plan
    let migratedChanged = false
    // R2（handover-silent）：静默投递只认**事务内实际 scope lead 变更证据**（旧 scope lead 才是旧控制者）。
    let scopeLeadChangedNow = false
    let scopeLeadBefore = ''
    // H2（交接镜像）：事务内登记结果（⛔ 不影响 ok/changed/audit/事件；失败只 trace）。
    // R1b-2（C）：逐链结果（单链时同样走数组，旧视图字段由数组聚合）。
    let mirrorOpens = []
    let mirrorSkippedCode = ''
    // H2/R1b-2：逐链旧子会话快照（只读既有账本字段；⛔ 不读宿主树、⛔ 不猜）。
    // 位置：事务前 —— 此时旧 scope lead 仍是**旧值**；`toSessionId` 显式排除 ⇒ 集合内不会混入新会话。
    // 单链异常只影响该链（该链记 unresolved），⛔ 不影响其它链。
    const mirrorOldSessionIds = []
    const plannedChainIds = Array.isArray(plan.mirrorChainIds)
      ? plan.mirrorChainIds
      : (textOf(plan.mirrorChainId) === '' ? [] : [textOf(plan.mirrorChainId)])
    const mirrorChainIds = plannedChainIds.map((id) => textOf(id)).filter((id) => id !== '')
    const mirrorTargets = []
    for (const chainId of mirrorChainIds) {
      let snapshot
      try {
        snapshot = collectOldSubSessions(state, {
          chainId,
          toSessionId,
          fromSessionId: textOf(plan.migrated?.scope?.leadSessionId?.before),
          excludeSessionIds: [],
        })
      } catch (error) {
        traceFn(`handover mirror snapshot failed ${chainId}: ${String(error)}`)
        snapshot = { ids: [], status: 'unresolved', ticketCount: 0, via: {}, reason: 'snapshot-failed', shape: { ok: false, known: [], missing: [] } }
      }
      mirrorTargets.push({ chainId, snapshot })
      for (const id of Array.isArray(snapshot?.ids) ? snapshot.ids : []) {
        const sessionId = textOf(id)
        if (sessionId !== '' && !mirrorOldSessionIds.includes(sessionId)) mirrorOldSessionIds.push(sessionId)
      }
    }
    const mirrorUntilOf = (target) => ({
      kind: 'chain-terminal-or-old-sessions-ended',
      chainId: target.chainId,
      oldSessionCount: target.snapshot.ids.length,
      resolution: target.snapshot.status,
      // R1b-2（D 展示面）：解析原因 + 缺失形状（只增；⛔ 改收口判定）。
      resolutionReason: textOf(target.snapshot.reason) || null,
      shapeMissing: [...(target.snapshot.shape?.missing ?? [])],
      ticketCount: target.snapshot.ticketCount,
    })
    const openMirrorIn = (live, scopeLeadBeforeNow, target) => openMirrorInState(live, {
      chainId: target.chainId,
      toSessionId,
      fromSessionId: textOf(scopeLeadBeforeNow),
      oldSessionIds: target.snapshot.ids,
      resolution: target.snapshot.status,
      resolutionReason: textOf(target.snapshot.reason),
      shapeMissing: target.snapshot.shape?.missing ?? [],
      ticketCount: target.snapshot.ticketCount,
      managerSessionId: textOf(p.manager?.sessionId),
      until: mirrorUntilOf(target),
      cursor: Number.isInteger(plan.cursor) ? plan.cursor : null,
      at,
    })
    if (withStateFn === undefined) {
      if (plan.changed === true) return { ...plan, ok: false, code: HANDOVER_CODES.WRITE_FAILED, message: 'withState 未接线' }
      mirrorSkippedCode = 'mirror/no-writer'
    } else if (plan.changed === true) {
      try {
        // 镜像登记与 scope 迁移**同一事务**（⛔ 不会出现「scope 已迁、镜像未登记」的半态）；
        // R1b-2：逐链 `openMirrorIn`，单链失败只记该链（per-chain catch），⛔ 不回滚整笔 handover。
        const applied = await withStateFn(workspace, (live) => {
          const outcome = applyHandoverPlan(live, plan)
          if (!isObject(outcome) || outcome.ok !== true) return { applied: outcome, mirrors: [] }
          if (mirrorTargets.length === 0) {
            return { applied: outcome, mirrors: [], skippedCode: `mirror/skipped-${plan.mirrorSkipReason || 'scope-only-no-inflight'}` }
          }
          const mirrors = []
          for (const target of mirrorTargets) {
            try {
              mirrors.push({ chainId: target.chainId, outcome: openMirrorIn(live, outcome.scopeLeadBefore, target) })
            } catch (error) {
              mirrors.push({ chainId: target.chainId, outcome: { ok: false, code: 'mirror/open-failed', error: String(error) } })
            }
          }
          return { applied: outcome, mirrors }
        })
        const outcome = isObject(applied) && isObject(applied.applied) ? applied.applied : applied
        mirrorOpens = isObject(applied) && Array.isArray(applied.mirrors) ? applied.mirrors : []
        mirrorSkippedCode = textOf(isObject(applied) ? applied.skippedCode : '')
        if (outcome?.ok !== true) {
          return { ...plan, ok: false, code: textOf(outcome?.code) || HANDOVER_CODES.WRITE_FAILED, message: '迁移事务被拒（并发换会话/链状态变化）' }
        }
        migratedChanged = outcome.changed === true
        scopeLeadChangedNow = outcome.scopeLeadChangedNow === true
        scopeLeadBefore = textOf(outcome.scopeLeadBefore)
      } catch (error) {
        traceFn(`handover write failed: ${String(error)}`)
        return { ...plan, ok: false, code: HANDOVER_CODES.WRITE_FAILED, message: '迁移事务失败（零部分写）' }
      }
    } else {
      // 幂等（同目标重复 handover / changed:false）：**仍逐链补登**（幂等 upsert，不重置投递簿记）——
      // 否则旧账本无键 / 登记曾失败时永远补不上（授权文档「至少一份」）。
      if (mirrorTargets.length === 0) {
        mirrorSkippedCode = `mirror/skipped-${plan.mirrorSkipReason || 'scope-only-no-inflight'}`
      } else {
        try {
          mirrorOpens = await withStateFn(workspace, (live) => {
            const outs = []
            for (const target of mirrorTargets) {
              try {
                outs.push({ chainId: target.chainId, outcome: openMirrorIn(live, textOf(plan.migrated?.scope?.leadSessionId?.before), target) })
              } catch (error) {
                outs.push({ chainId: target.chainId, outcome: { ok: false, code: 'mirror/open-failed', error: String(error) } })
              }
            }
            return outs
          })
        } catch (error) {
          traceFn(`handover mirror open (no-change) failed: ${String(error)}`)
          mirrorSkippedCode = 'mirror/write-failed'
        }
      }
    }
    // ③ 注册当前环新总管（可选；复用既有 per-ticket 注册实现）。scope-only 无链 ⇒ ⛔ 不注册。
    let manager = plan.manager
    if (isObject(p.manager) && manager?.planned === true && plan.scopeOnly !== true) {
      if (registerManagersFn === undefined) {
        manager = { ...manager, registered: false, code: 'chain-managers/unavailable', hint: '宿主未注入 registerManagers（旧组装）' }
      } else {
        try {
          const registered = await registerManagersFn({
            workspace,
            chainId: plan.chainId,
            managers: [{ ring: manager.ring, sessionId: textOf(p.manager.sessionId), ...(textOf(p.manager.name) === '' ? {} : { name: textOf(p.manager.name) }) }],
            originSessionId: toSessionId,
          })
          manager = {
            ...manager,
            registered: registered?.ok === true,
            ...(registered?.ok === true
              ? { currentRing: registered.currentRing, currentTicketId: registered.currentTicketId ?? null }
              : { code: textOf(registered?.code) || 'chain-managers/failed', message: textOf(registered?.message) || null }),
          }
        } catch (error) {
          manager = { ...manager, registered: false, code: 'chain-managers/internal', message: String(error) }
        }
      }
    }
    const changed = migratedChanged
    // A2：三值读数补齐（chainEntry / registry 已在 planHandover；这里补 live / reachable / 注册后的 chainEntry）。
    const callerSessionId = textOf(p.originSessionId) || toSessionId
    const probeSessionId = textOf(manager?.sessionId) || textOf(manager?.chainEntry?.sessionId) || textOf(manager?.registry?.sessionId)
    const live = probeSessionId === '' ? null : await boolProbe(liveOfFn, [probeSessionId])
    const reachable = probeSessionId === '' ? null : await boolProbe(reachableOfFn, [probeSessionId, callerSessionId])
    // 注册成功后 chainEntry 原为 null ⇒ 用注册结果补齐（⛔ 不伪造 registeredAt/archivedAt）。
    const chainEntryAfter = manager?.chainEntry ?? (isObject(p.manager) && manager?.registered === true
      ? {
        ring: manager.ring,
        sessionId: textOf(p.manager.sessionId) || null,
        name: textOf(manager.name) || null,
        registeredAt: null,
        archivedAt: null,
      }
      : null)
    manager = {
      ...manager,
      chainEntry: chainEntryAfter,
      live,
      reachable,
      registrationHint: reachable === false
        ? '旧环总管不在新秘书子会话树：⛔ 不能 send_message；口径写票面 note 或经新环总管 prompt 转达'
        : null,
    }
    // A2：changed:false 的语义 = 已迁移过（只读事件尾反查；窗口外查不到 ⇒ null + hint，⛔ 不伪造）。
    let alreadyMigrated = null
    let alreadyMigratedHint = null
    if (changed === false) {
      if (readHandoverEventsFn === undefined) {
        alreadyMigratedHint = '宿主未注入 readHandoverEvents（旧组装）：无法回查已迁移记录'
      } else {
        try {
          const events = await readHandoverEventsFn(workspace)
          alreadyMigrated = alreadyMigratedOf(events, { chainId: plan.chainId || '', scopeId: plan.scopeId, toSessionId })
        } catch {
          alreadyMigrated = null
        }
        if (alreadyMigrated === null) {
          alreadyMigratedHint = '未在 session/handover 事件尾部窗口内找到本次迁移记录（events 只读尾读；窗口外可能查不到）'
        }
      }
    }
    const result = {
      ok: true,
      changed,
      chainId: plan.chainId ?? null,
      scopeId: plan.scopeId,
      scopeOnly: plan.scopeOnly === true,
      cursor: plan.cursor,
      // 只读可观测视图（只增字段）：受影响 scope / 旧 lead / 新 lead / 该 scope 链数。
      scope: plan.scope,
      reason: plan.reason,
      at: plan.at,
      migrated: plan.migrated,
      audit: plan.audit,
      manager,
      inflight: plan.inflight,
      // [需求外新增｜理由: 截断/溢出必须对调用方可见（⛔ 静默丢链镜像）；只增字段，旧字段语义不变]
      mirrorChainIds: [...mirrorChainIds],
      mirrorMultiChain: plan.mirrorMultiChain === true,
      ...(plan.mirrorOverflow === true ? { mirrorOverflow: true } : {}),
      ...(textOf(plan.mirrorSkipReason) === '' ? {} : { mirrorSkipReason: textOf(plan.mirrorSkipReason) }),
      alreadyMigrated,
      ...(alreadyMigratedHint === null ? {} : { alreadyMigratedHint }),
    }
    if (appendEventFn !== undefined) {
      try {
        const fromSessionIds = [...new Set(plan.audit
          .filter((row) => row.action === 'migrated' && typeof row.before === 'string' && row.before !== '')
          .map((row) => row.before))]
        await appendEventFn(workspace, {
          kind: HANDOVER_EVENT_KIND,
          chainId: plan.chainId ?? null,
          toSessionId,
          fromSessionIds,
          changed,
          expectCursor: Number.isInteger(p.expectCursor) ? p.expectCursor : null,
          cursor: plan.cursor,
          // scope-only（只增字段；链分支不出现）：审计可回溯到 scope，而不是用空 chainId 冒充。
          ...(plan.scopeOnly === true ? { scopeId: plan.scopeId, scopeOnly: true } : {}),
          migrated: plan.migrated,
          manager: { ring: manager?.ring ?? null, name: manager?.name ?? null, registered: manager?.registered === true },
          inflight: plan.inflight,
          reason: plan.reason || null,
          by: toSessionId,
          at,
        })
      } catch (error) {
        traceFn(`handover event failed: ${String(error)}`)
      }
    }
    // R2（handover-silent）：**旧 lead 会话静默一行**（机制 A）。
    // 位置：appendEvent 之后、manager-failure 早退之前 ⇒ partial（总管注册失败）仍投递。
    // 门控＝事务内实际 **scope lead** 变更（scopeLeadChangedNow；⛔ 不用 migratedChanged/chain owner）。
    // 目标＝旧 scope lead（`scopeLeadBefore`）。失败 fail-soft：
    // 只 trace + silentNotice，`ok/changed/audit/事件` 一律不变；⛔ 不进 HANDOVER_CODES/事件字段集/audit/migrated。
    let silentNotice
    try {
      if (scopeLeadChangedNow !== true) {
        const plannedOld = textOf(plan.migrated?.scope?.leadSessionId?.before)
        silentNotice = { injected: false, skipped: plannedOld !== '' && plannedOld === toSessionId ? 'already-target' : 'no-owner-change' }
      } else if (scopeLeadBefore === '') {
        silentNotice = { injected: false, skipped: 'old-owner-missing' }
      } else if (scopeLeadBefore === toSessionId) {
        silentNotice = { injected: false, skipped: 'already-target' }
      } else if (managerOrWorkerSessionIdsOf(state).has(scopeLeadBefore) || scopeLeadBefore.startsWith('worker-') || scopeLeadBefore.startsWith('manager-')) {
        silentNotice = { injected: false, skipped: 'old-owner-is-manager' }
      } else if (archivedOf()?.has(scopeLeadBefore) === true) {
        silentNotice = { injected: false, skipped: 'old-owner-archived' }
      } else if (mirrorOldSessionIds.includes(scopeLeadBefore)) {
        // H2（授权「旧子会话不打断；in-flight 仍等完成；镜像不延长/不缩短旧会话生命」）：
        // 旧 scope lead 本身也是旧子会话（如旧 lead 还在跑环/执行者已注册）⇒ **⛔ 不投静默指令**：
        // ①running 分支会 steer 打断当前轮；②静默文本要求「⛔ 不再派单/审阅/改链票」会诱导旧子会话
        //   放弃自己正在干的活 —— 与用户原话「子会话把自己任务干完」冲突。只保留镜像抄送，不打扰。
        silentNotice = { injected: false, skipped: 'old-owner-mirrored' }
      } else if (injectSilentNoticeFn === undefined) {
        silentNotice = { injected: false, skipped: 'no-injector' }
      } else {
        const delivered = await injectSilentNoticeFn({
          workspace,
          chainId: plan.chainId,
          cursor: plan.cursor,
          fromSessionId: scopeLeadBefore,
          toSessionId,
          at,
          reason: plan.reason,
        })
        if (isObject(delivered) && delivered.ok === true && delivered.injected === true) {
          silentNotice = {
            injected: true,
            mode: textOf(delivered.mode) || 'inject',
            targetSessionId: textOf(delivered.targetSessionId) || scopeLeadBefore,
            ...(textOf(delivered.messageId) === '' ? {} : { messageId: textOf(delivered.messageId) }),
          }
        } else {
          const skipped = textOf(delivered?.skipped) || textOf(delivered?.code) || 'inject-failed'
          silentNotice = {
            injected: false,
            skipped,
            ...(textOf(delivered?.code) === '' ? {} : { code: textOf(delivered?.code) }),
            ...(textOf(delivered?.targetSessionId) === '' ? {} : { targetSessionId: textOf(delivered?.targetSessionId) }),
          }
        }
      }
    } catch (error) {
      traceFn(`handover silent notice failed: ${String(error)}`)
      silentNotice = { injected: false, skipped: 'inject-threw', code: 'internal' }
    }
    result.silentNotice = silentNotice
    // H2（交接镜像）：旧 scope lead 已随事务归入旧子集合 ⇒ 投递器不再醒它（它仍可由**自己**的报告触发归档，
    // 与 silentNotice 的「不投」是两个语义：前者=镜像收件人，后者=静默指令）。
    if (scopeLeadChangedNow === true && scopeLeadBefore !== '' && withStateFn !== undefined) {
      const opens = Array.isArray(mirrorOpens) ? mirrorOpens : []
      for (const target of mirrorTargets) {
        if (!target.snapshot.ids.includes(scopeLeadBefore)) continue
        const opened = opens.find((row) => isObject(row) && row.chainId === target.chainId)
        if (!isObject(opened?.outcome) || opened.outcome.ok !== true) continue
        try {
          await withStateFn(workspace, (live) => recordMirrorDeliveryInState(live, {
            chainId: target.chainId,
            toSessionId,
            messageKey: mirrorMessageKeyOf({ chainId: target.chainId, kind: 'worker-report', key: `silent-notice-self:${scopeLeadBefore}` }),
            messageId: null,
            at,
          }))
        } catch (error) {
          traceFn(`handover mirror self-suppress record failed ${target.chainId}: ${String(error)}`)
        }
      }
    }
    // H2（交接镜像）：只增视图字段（⛔ 不进 HANDOVER_CODES/事件字段集/audit/migrated；fail-soft 只 trace）。
    try {
      const opens = Array.isArray(mirrorOpens) ? mirrorOpens : []
      const openedOutcomes = opens.filter((row) => isObject(row?.outcome) && row.outcome.ok === true)
      const failedCodes = opens
        .filter((row) => !isObject(row?.outcome) || row.outcome.ok !== true)
        .map((row) => textOf(row?.outcome?.code) || 'mirror/unavailable')
      const chainsView = opens.map((row) => {
        const target = mirrorTargets.find((item) => item.chainId === row.chainId)
        const outcome = isObject(row.outcome) ? row.outcome : {}
        return {
          chainId: row.chainId,
          key: outcome.ok === true ? textOf(outcome.key) : null,
          created: outcome.ok === true ? outcome.created === true : false,
          updated: outcome.ok === true ? outcome.updated === true : false,
          oldSessionCount: target?.snapshot.ids.length ?? 0,
          resolution: target?.snapshot.status ?? 'unresolved',
          // R1b-2（D 展示面）：每链解析原因 + 缺失形状（只增；⛔ 改收口判定）。
          resolutionReason: textOf(target?.snapshot.reason) || null,
          shapeMissing: [...(target?.snapshot.shape?.missing ?? [])],
          ticketCount: target?.snapshot.ticketCount ?? 0,
          ...(outcome.ok === true ? {} : { code: textOf(outcome.code) || 'mirror/unavailable' }),
        }
      })
      const resolutions = mirrorTargets.map((target) => target.snapshot.status)
      const resolution = mirrorTargets.length === 0
        ? 'resolved'
        : (resolutions.includes('unresolved') ? 'unresolved' : (resolutions.every((row) => row === 'empty') ? 'empty' : 'resolved'))
      const unresolvedTarget = mirrorTargets.find((target) => target.snapshot.status === 'unresolved')
      const resolutionReason = unresolvedTarget !== undefined
        ? (textOf(unresolvedTarget.snapshot.reason) || 'unresolved')
        : (resolution === 'empty' ? 'empty' : 'resolved')
      const shapeMissing = []
      for (const target of mirrorTargets) {
        for (const field of target.snapshot.shape?.missing ?? []) {
          if (!shapeMissing.includes(field)) shapeMissing.push(field)
        }
      }
      const ticketSources = {}
      for (const target of mirrorTargets) {
        for (const [key, value] of Object.entries(target.snapshot.via ?? {})) {
          ticketSources[key] = (Number.isInteger(ticketSources[key]) ? ticketSources[key] : 0) + (Number.isInteger(value) ? value : 0)
        }
      }
      const ticketCount = mirrorTargets.reduce((sum, target) => sum + (Number.isInteger(target.snapshot.ticketCount) ? target.snapshot.ticketCount : 0), 0)
      const registered = openedOutcomes.length > 0
      const singleKey = mirrorTargets.length === 1 && isObject(openedOutcomes[0]?.outcome)
        ? textOf(openedOutcomes[0].outcome.key)
        : ''
      result.mirror = {
        registered,
        // 恰 1 行时给该 key；多链/未登记 ⇒ null（旧字段兼容）。
        key: singleKey === '' ? null : singleKey,
        created: openedOutcomes.some((row) => row.outcome.created === true),
        ...(registered ? {} : { code: failedCodes[0] || mirrorSkippedCode || 'mirror/unavailable' }),
        chains: chainsView,
        oldSessionCount: mirrorOldSessionIds.length,
        oldSessionIds: [...mirrorOldSessionIds],
        // B1：旧集合解析状态（resolved/empty/unresolved）+ 取票来源计数 —— 「取票失败」必须可见（⛔ 静默当无旧会话）。
        resolution,
        resolutionReason,
        shapeMissing,
        ticketCount,
        ticketSources,
        until: {
          kind: 'chain-terminal-or-old-sessions-ended',
          chainIds: mirrorTargets.map((target) => target.chainId),
          oldSessionCount: mirrorOldSessionIds.length,
          resolution,
          resolutionReason,
          shapeMissing,
          ticketCount,
        },
        note: mirrorTargets.length === 0
          ? `scope-only 无在飞链（${plan.mirrorSkipReason || 'scope-only-no-inflight'}）：⛔ 不建交接镜像（无旧子会话可抄送）。`
          : (mirrorTargets.length > 1
            ? `scope-only 多链（${mirrorTargets.length} 条）逐链抄送；各链终态/旧会话结束分别收口（⛔ 跨链聚合收口）。`
            : (resolution === 'unresolved'
              ? '旧子会话集合未能完整解析（取票失败/链行不可读）⇒ 登记保留 active 并标记 unresolved（⛔ 未按「无旧会话」收口）；报告/回复仍会抄送本会话。'
              : '旧子会话的报告/回复会抄送本会话（pre-step inbox，不起轮）；旧会话全部结束或链终态后自动收口。')),
      }
      if (!registered) traceFn(`handover mirror open failed ${mirrorTargets.map((target) => target.chainId).join(',') || '(scope-only)'}: ${String(failedCodes[0] || mirrorSkippedCode || 'unknown')}`)
    } catch (error) {
      traceFn(`handover mirror view failed: ${String(error)}`)
    }
    // 注册失败 ⇒ 迁移已生效但结果可见失败（partial 明确上报，⛔ 不静默）。scope-only 无链 ⇒ 不适用。
    if (plan.scopeOnly !== true && isObject(p.manager) && manager?.planned === true && manager?.registered !== true) {
      return { ...result, ok: false, code: HANDOVER_CODES.MANAGER_REGISTER_FAILED, message: manager?.message || '当前环总管注册失败（迁移已完成）' }
    }
    traceFn(`session handover ${plan.chainId} → ${toSessionId} changed=${changed} audit=${plan.audit.length}`)
    return result
  }
}

/** 模块内一致性自检用（⛔ 不外泄为运行时行为）：活动状态集合来自 status-normalize 单一来源。 */
export const HANDOVER_ACTIVE_STATUSES = ACTIVE_STATUSES
