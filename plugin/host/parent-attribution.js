// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 5634–5836，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。
// T-20261205-673 例外：`parentAttributionSessionIdsOf` 的 `scopes` 入参归一（数组/对象统一；生产传 state.scopes 数组）。

import { effectiveChainOwnerOf } from './chain-authority.js'
import { isObject } from './index-helpers.js'
import * as statusNorm from './status-normalize.js'
import { agentCwdOf, isTopLevelAgent } from './workspace-resolvers.js'
import { workspaceKeyOf } from './workspace-root.js'

/**
 * `scopes` 输入归一（T-20261205-673 / E-5 同类 P1）：生产调用传的是 `state.scopes` **数组**
 * （`dispatch-retry.js` / 本票用例），旧实现只认对象 ⇒ 数组被 `isObject` 过滤、归属集合回落
 * `chain.ownerSessionId`，scope-only handover 后漏掉当前 scope lead。
 * 兼容两种形状：① 数组；② state 投影对象 `{scopes:[...]}`。其它（纯 map/无关对象）⇒ undefined（⛔ 猜）。
 * @param {unknown} value
 * @returns {object[]|undefined}
 */
function scopesArrayOf(value) {
  if (Array.isArray(value)) return value.filter(isObject)
  if (isObject(value) && Array.isArray(value.scopes)) return value.scopes.filter(isObject)
  return undefined
}

/**
 * 归属集合（**单一来源**；P1/P2 共用）。B7 原集合逐项保留 + `chain.ownerSessionId`（链唯一可变控制者）+ `callerSessionId`。
 * ⛔ `chain.originSessionId` 只是发起者历史，A4b 起**不参与**归属判定。
 * @param {{ticket?:object, chain?:object, tickets?:object, scopes?:object[]|{scopes?:object[]}, callerSessionId?:string}} [input]
 * @returns {{sessionIds:Set<string>, sources:Array<{sessionId:string, via:string}>}}
 */
export function parentAttributionSessionIdsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const chain = isObject(i.chain) ? i.chain : undefined
  const tickets = isObject(i.tickets) ? i.tickets : {}
  // P1：数组与对象统一归一（旧实现 `isObject` 直接过滤数组 ⇒ 生产传 state.scopes 数组时失效）。
  const scopes = scopesArrayOf(i.scopes)
  const sources = []
  const sessionIds = new Set()
  const push = (value, via) => {
    const id = statusNorm.textOf(value)
    if (id === '' || sessionIds.has(id)) return
    sessionIds.add(id)
    sources.push({ sessionId: id, via })
  }
  push(i.callerSessionId, 'caller-session')
  push(ticket.originSessionId, 'ticket-origin')
  // ⛔ A4b：链的唯一可变控制者是 ownerSessionId；`chain.originSessionId`（发起者历史）不进归属集合。
  // A4d（E-6）：传 scopes ⇒ 链绑定 scope 时以 scope lead 为当前控制者（双源并集在 chain-authority.js 内）。
  push(effectiveChainOwnerOf(chain, scopes === undefined ? undefined : { scopes }), 'chain-owner')
  push(chain?.managerSessionId, 'chain-manager')
  const assignmentId = statusNorm.textOf(chain?.parentAssignmentTicketId)
  if (assignmentId !== '') {
    const assignment = isObject(tickets[assignmentId]) ? tickets[assignmentId] : undefined
    push(assignment?.originSessionId, 'chain-assignment-ticket')
  }
  for (const row of (Array.isArray(chain?.managers) ? chain.managers : [])) {
    push(isObject(row) ? row.sessionId : '', 'chain-managers-registrant')
  }
  return { sessionIds, sources }
}

/**
 * lead 候选校验结论 → 多 root 判定（纯函数；调用方的候选由 `validateSession` 校验结果提供；
 * ⛔ 不新造第二套 root 校验、⛔ 不读工作区 lead 单例；`ambiguous` 只回给 B 侧包装对象，不落 state）。
 * @param {object} [candidatesResult] `{ok, candidates:[{sessionId, verdict:{ok}}]}`
 * @returns {{validSessionIds:string[], validCount:number, ambiguous:boolean, candidates:number}}
 */
export function leadSessionAmbiguityOf(candidatesResult) {
  const rows = Array.isArray(candidatesResult?.candidates) ? candidatesResult.candidates.filter(isObject) : []
  const validSessionIds = rows
    .filter((row) => isObject(row.verdict) && row.verdict.ok === true)
    .map((row) => statusNorm.textOf(row.sessionId))
    .filter((id) => id !== '')
  return {
    validSessionIds,
    validCount: validSessionIds.length,
    ambiguous: validSessionIds.length > 1,
    candidates: rows.length,
  }
}

/**
 * **派发父会话归属判定（单一来源）**：`resolveDispatchParentFallback`（P1）与
 * `resolvePerTicketStartParent`（P2）共用；⛔ 不造第二套归属集合 / 第二套 `cross-session-parent` 判定。
 *
 * 顺序（命中即停）：
 *  ① 可归因：lead hit ∈ 归属集合 ⇒ `attribution='attributed'`（matchedVia 记录来源，可审计）；
 *  ② 单 root：注入的 `resolveLeadCandidates` 校验后 valid 数=1 且等于 lead hit（B7 原口径）；
 * 或注入的 `liveRootCount`（live 顶层 root 数）≤1（P2 live 口径；冷 root 不计）；
 *  ③ 都没有 ⇒ 按 `defaultWhenNoEvidence`：P1=`block`（B7 fail-closed 原样），P2=`allow`
 *     （既有单 root 假设，保护 m61 契约；**生产接线均注入证据**）。
 * @param {{leadSessionId?:string, attributionSources?:Array<object>, candidatesResult?:object,
 *   liveRootCount?:number, defaultWhenNoEvidence?:'allow'|'block'}} [input]
 * @returns {{ok:boolean, attribution:'attributed'|'single-root'|'single-root-assumed'|'none',
 *   matchedVia?:string|null, ambiguous:boolean, validCount:number|null, liveRootCount:number|null,
 *   code?:string, attributionBlocked?:boolean, reason:string}}
 */
export function evaluateParentAttribution(input = {}) {
  const i = isObject(input) ? input : {}
  const leadSessionId = statusNorm.textOf(i.leadSessionId)
  const sources = Array.isArray(i.attributionSources) ? i.attributionSources.filter(isObject) : []
  const defaultDecision = statusNorm.textOf(i.defaultWhenNoEvidence) === 'allow' ? 'allow' : 'block'
  const liveRootCount = Number.isInteger(i.liveRootCount) ? i.liveRootCount : null
  const base = { ambiguous: false, validCount: null, liveRootCount }
  if (leadSessionId === '') {
    return { ok: false, attribution: 'none', matchedVia: null, ...base, code: 'no-session-id', reason: 'no-lead-session' }
  }
  const matched = sources.find((row) => statusNorm.textOf(row.sessionId) === leadSessionId)
  if (matched !== undefined) {
    return {
      ok: true,
      attribution: 'attributed',
      matchedVia: statusNorm.textOf(matched.via) || 'attributed',
      ...base,
      reason: 'attributed',
    }
  }
  const hasCandidates = isObject(i.candidatesResult) && Array.isArray(i.candidatesResult.candidates)
  if (hasCandidates === true) {
    const ambiguity = leadSessionAmbiguityOf(i.candidatesResult)
    const single = ambiguity.validCount === 1 && ambiguity.validSessionIds[0] === leadSessionId
    if (single === true) {
      return {
        ok: true,
        attribution: 'single-root',
        matchedVia: null,
        ambiguous: false,
        validCount: 1,
        liveRootCount,
        reason: 'single-root',
      }
    }
    return {
      ok: false,
      attribution: 'none',
      matchedVia: null,
      ambiguous: ambiguity.ambiguous,
      validCount: ambiguity.validCount,
      liveRootCount,
      code: 'cross-session-parent',
      attributionBlocked: true,
      reason: ambiguity.validCount === 0 ? 'no-candidates-evidence' : 'multi-root-unattributed',
    }
  }
  if (liveRootCount !== null) {
    if (liveRootCount <= 1) {
      return {
        ok: true,
        attribution: 'single-root',
        matchedVia: null,
        ambiguous: false,
        validCount: null,
        liveRootCount,
        reason: 'single-live-root',
      }
    }
    return {
      ok: false,
      attribution: 'none',
      matchedVia: null,
      ambiguous: true,
      validCount: null,
      liveRootCount,
      code: 'cross-session-parent',
      attributionBlocked: true,
      reason: 'multi-live-root-unattributed',
    }
  }
  if (defaultDecision === 'allow') {
    return {
      ok: true,
      attribution: 'single-root-assumed',
      matchedVia: null,
      ambiguous: false,
      validCount: null,
      liveRootCount: null,
      reason: 'no-multi-root-evidence',
    }
  }
  return {
    ok: false,
    attribution: 'none',
    matchedVia: null,
    ambiguous: false,
    validCount: null,
    liveRootCount: null,
    code: 'cross-session-parent',
    attributionBlocked: true,
    reason: 'no-multi-root-evidence-fail-closed',
  }
}

/**
 * live 顶层 root 会话（多 root 判定的 **live 口径**；冷 root 不计——派发父会话必须 live）。
 * 口径：live agent 列表中 无 parentSession 且 origin≠subagent、cwd==本工作区、非 worker-/manager- 前缀、
 * 不在排除集（archived/账本）。纯函数（IO 由调用方注入；单条坏数据 fail-safe 跳过）。
 * @param {{agents?:object[], workspace?:string, excludedSessionIds?:Set<string>|string[],
 *   workingDirectory?:object}} [input]
 * @returns {string[]}
 */
export function liveRootSessionsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const agents = Array.isArray(i.agents) ? i.agents : []
  const workspace = typeof i.workspace === 'string' ? i.workspace : ''
  const excluded = i.excludedSessionIds instanceof Set
    ? i.excludedSessionIds
    : new Set(Array.isArray(i.excludedSessionIds) ? i.excludedSessionIds.filter((value) => typeof value === 'string') : [])
  const out = []
  const seen = new Set()
  for (const agent of agents) {
    try {
      if (isObject(agent) !== true) continue
      const sessionId = statusNorm.textOf(agent?.session?.header?.id)
        || statusNorm.textOf(agent?.session?.id)
        || statusNorm.textOf(agent?.id)
      if (sessionId === '' || seen.has(sessionId) || excluded.has(sessionId)) continue
      if (sessionId.startsWith('worker-') || sessionId.startsWith('manager-')) continue
      if (isTopLevelAgent(agent) !== true) continue
      if (workspace !== '' && workspaceKeyOf(agentCwdOf(agent)) !== workspaceKeyOf(workspace)) continue
      seen.add(sessionId)
      out.push(sessionId)
    } catch { /* fail-safe：单条坏数据不影响计数 */ }
  }
  return out
}

/** live 顶层 root 数（`liveRootSessionsOf` 的计数视图；⛔ 不含冷 root）。 */
export function liveRootCount(input = {}) {
  return liveRootSessionsOf(input).length
}
