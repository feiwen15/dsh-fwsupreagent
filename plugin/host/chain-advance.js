// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 5429–5632，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import * as chains from './chain.js'
import { effectiveChainOwnerOf } from './chain-authority.js'
import { isObject } from './index-helpers.js'
import { DEFAULT_MANAGER_ROTATION, isPerTicketRotation, normalizeChainManagers, registeredRingManagerOf, ringIndexOfTicketOf } from './manager-rotation.js'
import { isTopLevelAgent } from './workspace-resolvers.js'

/**
 * 早期版本：链推进 —— paused 链 + 本票已 done（审阅已通过）⇒ **自动 resume 后重试一次**
 * advanceChain（幂等）。抽成纯函数供 apply 与单测共用（index.advance / chainStarted 补推共用同一口径）。
 *
 * @param {object} state 状态（就地改链/工单）
 * @param {string} chainId
 * @param {object} terminalTicket 当前 cursor 的终态工单（done/failed/needs_you/...）
 * @param {{chains?: object, reviewEnabled?: boolean}} [options]
 * @returns {{advanced: object, autoResumed: boolean}}
 */
export function advanceChainWithResume(state, chainId, terminalTicket, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const chainApi = isObject(opts.chains) ? opts.chains : chains
  const reviewEnabled = opts.reviewEnabled !== false
  let advanced = chainApi.advanceChain(state, chainId, terminalTicket)
  let autoResumed = false
  const ticketStatus = terminalTicket !== null && typeof terminalTicket === 'object' ? terminalTicket.status : undefined
  // 早期版本：安装审批门 pending ⇒ **禁止自动 resume**（不得绕过用户批准推进）。
  const liveChain = state?.chains?.[chainId]
  const installGatePending = isObject(liveChain?.installGate) && liveChain.installGate.state === 'pending'
  // 早期环3：用户统一暂停（pauseReason/pausedReason=user）
  // ⇒ **禁止自动 resume**（暂停期不推进；必须走 superagent_resume/chain_start 显式恢复）。
  const userPausedChain = isObject(liveChain)
    && (liveChain.pauseReason === 'user' || liveChain.pausedReason === 'user')
  if (advanced?.ok === false && advanced.code === 'chain-paused' && ticketStatus === 'done' && installGatePending !== true && userPausedChain !== true) {
    const reviewed = isObject(terminalTicket.flow) && typeof terminalTicket.flow.reviewedAt === 'string' && terminalTicket.flow.reviewedAt !== ''
    if (reviewed || reviewEnabled !== true) {
      const resumed = typeof chainApi.resumeChain === 'function' ? chainApi.resumeChain(state, chainId) : { ok: false, code: 'resume-unavailable' }
      if (resumed?.ok === true) {
        autoResumed = true
        advanced = chainApi.advanceChain(state, chainId, terminalTicket)
      }
    }
  }
  return { advanced, autoResumed }
}

/**
 * 早期版本：
 * **纯函数**：从链/工单账本推导"用户发起会话"的 session id（派执行者时的 parent 候选）。
 *
 * 背景：链内工单的 `originSessionId` 是**总管**会话（总管调 ticket_create 建票）⇒ 执行者成为总管的
 * 子会话，DSH 会话列表在**用户会话**上看不到"N 个子智能体运行中/在运转"。用户会话=链的排链工单
 * （`chain.parentAssignmentTicketId`）的 originSessionId（秘书接用户任务后发出的那张工单）。
 *
 * 解析顺序（只读账本，不改账本语义；R1a/T-20261206-690：ownership 先于因果来源）：
 *  1) `effectiveChainOwnerOf`（**当前控制者单一来源**：未归档 scope lead > `chain.ownerSessionId`；
 *     ⛔ 不回落 `chain.originSessionId`）；
 *  2) `chain.parentAssignmentTicketId` → 该排链工单 `originSessionId`（=用户会话/秘书；legacy 因果）；
 *  3) 工单 originSessionId（顶层工单通常就是用户会话，因果）。
 * 解析不到 ⇒ `{sessionId:'', via:'none'}`（调用方回退现行为）。
 *
 * @param {{ticket?:object, chain?:object, tickets?:object, scopes?:object[]}} [input]
 * @returns {{sessionId:string, via:'chain-owner'|'chain-assignment-ticket'|'ticket-origin'|'none'}}
 */
export function userOriginSessionIdOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const chain = isObject(i.chain) ? i.chain : undefined
  const tickets = isObject(i.tickets) ? i.tickets : {}
  const scopes = isObject(i.scopes) ? i.scopes : undefined
  const textOfValue = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : '')
  // R1a：ownership 最前（effective owner：scope lead > chain.ownerSessionId；A4b 起 origin 只记录发起者）。
  const ownerId = effectiveChainOwnerOf(chain, scopes === undefined ? undefined : { scopes })
  if (ownerId !== '') return { sessionId: ownerId, via: 'chain-owner' }
  const assignmentId = textOfValue(chain?.parentAssignmentTicketId)
  if (assignmentId !== '') {
    const assignment = isObject(tickets[assignmentId]) ? tickets[assignmentId] : undefined
    const origin = textOfValue(assignment?.originSessionId)
    if (origin !== '') return { sessionId: origin, via: 'chain-assignment-ticket' }
  }
  const ticketOrigin = textOfValue(ticket.originSessionId)
  if (ticketOrigin !== '') return { sessionId: ticketOrigin, via: 'ticket-origin' }
  return { sessionId: '', via: 'none' }
}

/** 取 live agent 的 session id（`session.id` 优先，其次 `id`）。 */
export function sessionIdOfAgent(agent) {
  try {
    const fromSession = agent?.session?.id
    if (typeof fromSession === 'string' && fromSession !== '') return fromSession
    const id = agent?.id
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

/** 从 agent 沿 `session.header.parentSession` 上溯到顶层会话（最多 maxDepth 层；解析不到父级即停）。 */
export async function ascendToTopLevelAgent({ agent, resolveAgent, maxDepth = 5 }) {
  let current = agent
  let sessionId = sessionIdOfAgent(agent)
  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (isTopLevelAgent(current)) break
    let parentId = ''
    try {
      const header = current?.session?.header
      if (isObject(header) && typeof header.parentSession === 'string') parentId = header.parentSession
    } catch {
      parentId = ''
    }
    if (parentId === '') break
    let parent
    try {
      parent = await resolveAgent(parentId)
    } catch {
      parent = undefined
    }
    if (!isObject(parent)) break
    current = parent
    sessionId = parentId
  }
  return { agent: current, sessionId }
}

/**
 * A2（T-20261205-628）：**调用者上溯 root**（含「必须真的回到顶层」fail-closed 判定）。
 * 复用上面的 `ascendToTopLevelAgent`（与 `chainCreated` owner 写入同一实现，⛔ 不新造上溯）；
 * 父级解析不到 / 上溯中断（仍是子会话）/ 取不到 agent ⇒ `ok:false`，调用方**不写**任何归属。
 * 为什么必须查「是否仍有父会话」：`ascendToTopLevelAgent` 解析父级失败时**返回最后一个可解析会话**
 * （可能是子会话本身），不查会把子会话当 root 写进 `scope.leadSessionId`（A1 实测反例：7 个 scope 的
 * `createdBy` 是 per-ticket 总管 `session-150b3ea4…`，非 root）。
 *
 * @param {{agent?:object, resolveAgent?:Function}} [input]
 * @returns {Promise<{ok:true, sessionId:string} | {ok:false, code:'agent-unavailable'|'root-unresolved', sessionId:string, reason?:string}>}
 */
export async function ascendCallerRootOf(input = {}) {
  const i = isObject(input) ? input : {}
  const agent = isObject(i.agent) ? i.agent : undefined
  if (agent === undefined) return { ok: false, code: 'agent-unavailable', sessionId: '' }
  const resolveAgentFn = typeof i.resolveAgent === 'function' ? i.resolveAgent : async () => undefined
  try {
    const walked = await ascendToTopLevelAgent({ agent, resolveAgent: resolveAgentFn })
    const sessionId = isObject(walked) && typeof walked.sessionId === 'string' ? walked.sessionId : ''
    const walkedAgent = isObject(walked) ? walked.agent : undefined
    const header = isObject(walkedAgent?.session?.header) ? walkedAgent.session.header : {}
    // 只判「上溯是否真的走到顶层」：仍有父会话 / origin=subagent ⇒ 中断（⛔ 把子会话当 root）。
    // ⚠ root 的 `header.parentSession` 可能是**空串**（DSH root 形态，rootSessionVerdictOf 用 textOf 判空）
    // ⇒ 这里也必须按 textOf 口径判空，⛔ 用 `typeof !== 'string'`（会把空串 root 误判成子会话）。
    const parentSession = typeof header.parentSession === 'string' ? header.parentSession.trim() : ''
    const origin = typeof header.origin === 'string' ? header.origin.trim() : ''
    if (sessionId === '' || walkedAgent === undefined || parentSession !== '' || origin === 'subagent') {
      return { ok: false, code: 'root-unresolved', sessionId }
    }
    // 最终 root 资格（cwd/preset/归档/账本排除）由工具层 `validateLeadSessionTargetOf` 裁决（单一来源）。
    return { ok: true, sessionId }
  } catch (error) {
    return { ok: false, code: 'root-unresolved', sessionId: '', reason: String(error?.message ?? error).slice(0, 200) }
  }
}

/**
 * 早期版本：解析派执行者用的 **parent agent=用户发起会话**（可注入依赖；apply 内用真实
 * readState/resolveMainAgent 接线，单测用 fake）。总管归属仍由账本 `managerSessionId/managerName` 决定，
 * 插件识别不依赖树父级（本函数只改 subagent 的 parent，不改账本）。
 *
 * 规则：
 *  1) 账本候选（`userOriginSessionIdOf`）可 live 解析 ⇒ 若候选是子会话（总管）则继续沿 parentSession
 * 上溯到顶层用户会话；
 *  2) 候选冷解析失败 ⇒ 用调用方 agent（总管）的 parentSession 上溯（失败即回退现行为）；
 *  3) 全失败 ⇒ `{fallback:true, agent:fallbackAgent, sessionId:originSessionId}` + trace（现行为）。
 *
 * @param {{workspace?:string, ticket?:object, originSessionId?:string, fallbackAgent?:object,
 *   readState?:Function, resolveAgent?:Function, trace?:Function}} [input]
 * @returns {Promise<{ok:boolean, agent?:object, sessionId:string,
 *   via:'chain-assignment-ticket'|'chain-origin'|'ticket-origin'|string, fallback:boolean, candidateSessionId:string}>}
 */
export async function resolveUserParentAgent(input = {}) {
  const d = isObject(input) ? input : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const resolveAgent = typeof d.resolveAgent === 'function' ? d.resolveAgent : async () => undefined
  const readStateFn = typeof d.readState === 'function' ? d.readState : undefined
  const workspace = typeof d.workspace === 'string' ? d.workspace : ''
  const ticket = isObject(d.ticket) ? d.ticket : {}
  const fallbackAgent = isObject(d.fallbackAgent) ? d.fallbackAgent : undefined
  const originSessionId = typeof d.originSessionId === 'string' ? d.originSessionId : ''
  const result = { ok: false, agent: fallbackAgent, sessionId: originSessionId, via: 'fallback-origin', fallback: true, candidateSessionId: '' }
  try {
    let state
    try {
      if (typeof readStateFn === 'function' && workspace !== '') state = await readStateFn(workspace)
    } catch {
      state = undefined
    }
    const chainId = typeof ticket.chainId === 'string' ? ticket.chainId : ''
    const chain = chainId !== '' && isObject(state?.chains) ? state.chains[chainId] : undefined
    const candidate = userOriginSessionIdOf({ ticket, chain, tickets: state?.tickets, scopes: state?.scopes })
    result.candidateSessionId = candidate.sessionId
    if (candidate.sessionId !== '') {
      let agent
      try {
        agent = await resolveAgent(candidate.sessionId)
      } catch {
        agent = undefined
      }
      if (isObject(agent)) {
        const walked = await ascendToTopLevelAgent({ agent, resolveAgent })
        if (isObject(walked.agent) && walked.sessionId !== '') {
          const walkedUp = walked.sessionId !== candidate.sessionId
          if (walkedUp || isTopLevelAgent(agent)) {
            traceFn(`worker parent: ${String(ticket.id ?? '?')} parent=${walked.sessionId} via=${candidate.via}${walkedUp ? '+parentSession-walk' : ''} manager=${String(chain?.managerSessionId ?? ticket.managerSessionId ?? '-')}`)
            return { ok: true, agent: walked.agent, sessionId: walked.sessionId, via: walkedUp ? `${candidate.via}+parentSession-walk` : candidate.via, fallback: false, candidateSessionId: candidate.sessionId }
          }
        }
      }
    }
    if (isObject(fallbackAgent)) {
      const walked = await ascendToTopLevelAgent({ agent: fallbackAgent, resolveAgent })
      if (isObject(walked.agent) && walked.sessionId !== '' && walked.sessionId !== originSessionId) {
        traceFn(`worker parent: ${String(ticket.id ?? '?')} parent=${walked.sessionId} via=caller-parentSession-walk manager=${String(chain?.managerSessionId ?? ticket.managerSessionId ?? '-')}`)
        return { ok: true, agent: walked.agent, sessionId: walked.sessionId, via: 'caller-parentSession-walk', fallback: false, candidateSessionId: candidate.sessionId }
      }
    }
  } catch (error) {
    traceFn(`worker parent resolve failed ${String(ticket.id ?? '?')}: ${String(error)}`)
  }
  traceFn(`worker parent: ${String(ticket.id ?? '?')} user origin unresolved candidate=${result.candidateSessionId || '-'} origin=${originSessionId || '-'} ⇒ fallback 现行为（parent=调用方会话）`)
  return result
}

// ---------------------------------------------------------------------------
// 早期版本 B11/11：**派发父会话归属单一来源**
// （P1 `startWorkerInner` parent 恢复 / P2 per-ticket 注册补派 两路径共用；scope auto 物化路径已随 S 环删除）。
//
// 背景（用户提供的只读诊断报告 `早期证据目录` §3【已核实】）：
// per-ticket 注册补派丢调用方会话 + 工作区单值 `state.leadSession` 兜底 ⇒ 执行者被挂到无关 root 会话
// （报告/审阅投递错人 + 跨会话代批准风险 + 审计分裂）。本块口径（报告 §5.1–§5.4 + lead steer #2）：
//  - 归属集合 = callerSessionId（本次注册环总管的会话，per-ticket 强锚）∪ 票 origin ∪ 链 origin ∪
//    chain.ownerSessionId ∪ chain.managerSessionId ∪ assignment 票 origin ∪ chain.managers[].sessionId；
//  - R1/T-20261205-676：工作区级 lead / 活跃 root 兜底已删除 ⇒ 显式候选全失败即 `cross-session-parent`
//    可见失败（⛔ 不静默跨会话；⛔ 不拿 sessionId 当 agent；⛔ 不猜目标）；
//  - 归属校验复用 `parentAttributionSessionIdsOf`/`evaluateParentAttribution` 单一来源（⛔ 不复制第二套）；
//  - B7 归属门行为逐字保留：P1 无证据时 fail-closed；P2 无证据时维持既有（单 root 假设），保护 m61 契约。
// ⛔ 不新增事件 kind / 工具 / state 字段（除本次要求的 `chain.ownerSessionId`）/ 注入点 / 配置。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// B1（T-20261207-706）：执行者 parent 改「当前环总管」——纯函数选路 + 注入式解析壳
//
// 授权：`docs/授权范围-2026-12-07-B执行者parent改总管.md` §0（默认 B；`maxDepth<2`/读不到 ⇒ A）；
// 口径：R1 D5（`.superagent/tmp/b-parent/ring-R1-d5.md` §3.4/§4/§5）+ lead 2026-12-07 确认单：
//  - per-ticket：只用**票自身环行** `registeredRingManagerOf(chain, ringIndexOfTicketOf(chain, ticket.id))`；
//  - per-chain：`chain.managerSessionId` 为常规来源，但**动态轮换环行优先**——当前环行存在则用之；
//    无当前环行 ⇒ 取「≤ 当前环的最新未归档环行」（P2）；⛔ 不用 executor 票的空 managerSessionId；⛔ cursor+1 盲推；
//  - 深度安全：`managerDepth = max(agent.session.header.delegationDepth ?? 0, agent.options.subagentDepth ?? 0)`，
//    必须 `managerDepth + 1 <= maxDepth`（DSH `resolveChildDepth` 超限会抛 `SubagentDepthError`）；
//  - 任何一步取不到/非法 ⇒ 不返回 B（调用方 fail-safe 走 A；⛔ 不猜、⛔ 冷解析当 parent）。
// 本块**零 IO 纯判定**：maxDepth reader / live agent / 归档集合 / 轮换模式全部由注入依赖提供
// （apply 侧接线真实 `ctx`；单测直接注入 fake）。⛔ 新事件 kind / state 字段 / settings 键。
// ---------------------------------------------------------------------------

/** 环行「已注册且未归档」判据（与 per-ticket 派发闸 `ringManagerDispatchGateOf` 同口径）。 */
const usableRingRowOf = (row) => isObject(row)
  && typeof row.sessionId === 'string' && row.sessionId.trim() !== ''
  && (typeof row.archivedAt !== 'string' || row.archivedAt.trim() === '')

const ringNoOfRow = (row) => (isObject(row) && Number.isInteger(row.ring) && row.ring > 0 ? row.ring : 0)

/**
 * 取「当前环总管」候选（纯函数；零 IO）。
 *
 * 优先级：
 *  - per-ticket：仅票自身环行（`registeredRingManagerOf`）；缺失/归档 ⇒ undefined（⛔ 回落链级）。
 *  - per-chain（含 `reuse`/非法值，按默认 per-chain 处理）：
 *    ① 当前环（票自身环号，⛔ cursor+1）的已注册未归档环行（动态轮换后的新总管）；
 *    ② 无当前环行 ⇒ **≤ 当前环的最新未归档环行**（P2：per-chain 动态轮换只写 `chain.managers[ring]`、
 *       不更新 `chain.managerSessionId`，故环行比链级字段新）；
 *    ③ 无任何可用环行 ⇒ `chain.managerSessionId`（非 per-ticket 链的常规来源）。
 *
 * @param {object} chain 链行
 * @param {string} ticketId 票号（环号 = 票在 `chain.ticketIds` 的顺序，1-based）
 * @param {string} [rotation] 轮换模式（缺省 per-chain）
 * @returns {{sessionId:string, name:string, ring:number, via:'ring-row'|'ring-row-prev'|'chain-manager'}|undefined}
 */
export function ringManagerCandidateOf(chain, ticketId, rotation = DEFAULT_MANAGER_ROTATION) {
  try {
    if (!isObject(chain)) return undefined
    const ring = ringIndexOfTicketOf(chain, ticketId)
    if (isPerTicketRotation(rotation) === true) {
      const row = registeredRingManagerOf(chain, ring)
      if (!isObject(row) || usableRingRowOf(row) !== true) return undefined
      return { sessionId: row.sessionId.trim(), name: typeof row.name === 'string' ? row.name : '', ring, via: 'ring-row' }
    }
    const rows = normalizeChainManagers(chain)
    const exact = rows.find((row) => ringNoOfRow(row) === ring && usableRingRowOf(row))
    if (isObject(exact)) {
      return { sessionId: exact.sessionId.trim(), name: typeof exact.name === 'string' ? exact.name : '', ring, via: 'ring-row' }
    }
    const earlier = rows
      .filter((row) => ringNoOfRow(row) > 0 && ringNoOfRow(row) < ring && usableRingRowOf(row))
      .sort((left, right) => ringNoOfRow(right) - ringNoOfRow(left))[0]
    if (isObject(earlier)) {
      return { sessionId: earlier.sessionId.trim(), name: typeof earlier.name === 'string' ? earlier.name : '', ring: ringNoOfRow(earlier), via: 'ring-row-prev' }
    }
    const chainManagerSessionId = typeof chain.managerSessionId === 'string' ? chain.managerSessionId.trim() : ''
    if (chainManagerSessionId !== '') {
      return { sessionId: chainManagerSessionId, name: typeof chain.managerName === 'string' ? chain.managerName : '', ring, via: 'chain-manager' }
    }
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 总管 agent 的 DSH 委派深度（`max(header.delegationDepth ?? 0, options.subagentDepth ?? 0)`）。
 * 字段缺失 ⇒ 0（root 形态）；存在但非「非负 safe integer」（字符串/小数/负数）⇒ undefined（非法 ⇒ 调用方回退 A）。
 * @param {object} agent live agent
 * @returns {number|undefined}
 */
export function managerDelegationDepthOf(agent) {
  try {
    if (!isObject(agent)) return undefined
    const depthOf = (value) => {
      if (value === undefined || value === null) return 0
      return Number.isSafeInteger(value) && value >= 0 ? value : undefined
    }
    const fromHeader = depthOf(agent.session?.header?.delegationDepth)
    const fromOptions = depthOf(agent.options?.subagentDepth)
    if (fromHeader === undefined || fromOptions === undefined) return undefined
    return Math.max(fromHeader, fromOptions)
  } catch {
    return undefined
  }
}

/**
 * B 命中判定（纯函数）：maxDepth / 总管候选 / live agent / 归档 事实 ⇒ `{ok:true,...}` 或带 reason 的拒绝。
 * reason 取值：`max-depth` | `manager-unregistered` | `manager-archived` | `manager-not-live` | `manager-depth`
 * （调用方只 trace，⛔ 新事件 kind）。
 *
 * @param {{maxDepth?:number, manager?:object, agent?:object, archived?:boolean}} [input]
 * @returns {{ok:true, sessionId:string, name:string, via:'manager-ring', maxDepth:number, managerDepth:number,
 *   ring?:number}|{ok:false, reason:'max-depth'|'manager-unregistered'|'manager-archived'|'manager-not-live'|'manager-depth'}}
 */
export function managerDispatchParentVerdict(input = {}) {
  const i = isObject(input) ? input : {}
  const maxDepth = Number.isSafeInteger(i.maxDepth) && i.maxDepth >= 0 ? i.maxDepth : undefined
  if (maxDepth === undefined || maxDepth < 2) return { ok: false, reason: 'max-depth' }
  const manager = isObject(i.manager) ? i.manager : undefined
  const sessionId = manager !== undefined && typeof manager.sessionId === 'string' ? manager.sessionId.trim() : ''
  if (sessionId === '') return { ok: false, reason: 'manager-unregistered' }
  if (i.archived === true) return { ok: false, reason: 'manager-archived' }
  const agent = isObject(i.agent) ? i.agent : undefined
  if (agent === undefined) return { ok: false, reason: 'manager-not-live' }
  const managerDepth = managerDelegationDepthOf(agent)
  if (!Number.isSafeInteger(managerDepth) || managerDepth < 0 || managerDepth + 1 > maxDepth) {
    return { ok: false, reason: 'manager-depth' }
  }
  return {
    ok: true,
    sessionId,
    name: typeof manager.name === 'string' ? manager.name : '',
    via: 'manager-ring',
    maxDepth,
    managerDepth,
    ...(Number.isInteger(manager.ring) && manager.ring > 0 ? { ring: manager.ring } : {}),
  }
}

/**
 * 注入式解析壳（apply 侧接线真实 ctx；单测注入 fake）。
 *
 * 事实采集顺序（与授权 §0 一致）：maxDepth → 当前环总管候选 → 归档 → live exact（`agents.get`，⛔ 冷解析）→ 深度。
 * 任一失败返回 `{ok:false, attempted:true, reason}`（调用方 trace 后走 A）；非链内执行者票返回 `attempted:false`。
 *
 * @param {{ctx?:object, readMaxDepth?:Function, archivedSessionIdsOf?:Function,
 *   readRotationMode?:Function, trace?:Function}} [deps]
 * @returns {(input:{workspace?:string, ticket?:object, chain?:object}) => Promise<object>}
 */
export function createRingDispatchParentResolver(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const ctx = d.ctx
  const readMaxDepthFn = typeof d.readMaxDepth === 'function' ? d.readMaxDepth : () => undefined
  const archivedSessionIdsOfFn = typeof d.archivedSessionIdsOf === 'function' ? d.archivedSessionIdsOf : () => []
  const readRotationModeFn = typeof d.readRotationMode === 'function' ? d.readRotationMode : async () => DEFAULT_MANAGER_ROTATION
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  return async function resolveRingDispatchParentOf(input = {}) {
    const i = isObject(input) ? input : {}
    const ticket = isObject(i.ticket) ? i.ticket : undefined
    if (ticket === undefined || ticket.route === 'manager' || ticket.route === 'self') {
      return { ok: false, attempted: false, reason: 'non-executor' }
    }
    const chain = isObject(i.chain) ? i.chain : undefined
    if (chain === undefined) return { ok: false, attempted: false, reason: 'not-in-chain' }
    let maxDepth
    try {
      const raw = readMaxDepthFn(ctx)
      maxDepth = Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined
    } catch {
      maxDepth = undefined
    }
    if (maxDepth === undefined || maxDepth < 2) {
      return { ok: false, attempted: true, reason: 'max-depth', maxDepth }
    }
    let rotation = DEFAULT_MANAGER_ROTATION
    try {
      const mode = await readRotationModeFn(i.workspace)
      if (typeof mode === 'string' && mode.trim() !== '') rotation = mode
    } catch {
      rotation = DEFAULT_MANAGER_ROTATION
    }
    const manager = ringManagerCandidateOf(chain, ticket.id, rotation)
    if (!isObject(manager)) {
      return { ok: false, attempted: true, reason: 'manager-unregistered', maxDepth, rotation }
    }
    let archived = false
    try {
      const ids = archivedSessionIdsOfFn()
      archived = Array.isArray(ids) && ids.includes(manager.sessionId)
    } catch {
      archived = false
    }
    if (archived === true) {
      return { ok: false, attempted: true, reason: 'manager-archived', maxDepth, manager, rotation }
    }
    let agent
    try {
      const agents = typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
      agent = agents !== null && agents !== undefined && typeof agents.get === 'function' ? agents.get(manager.sessionId) : undefined
    } catch {
      agent = undefined
    }
    const verdict = managerDispatchParentVerdict({ maxDepth, manager, agent, archived })
    if (verdict.ok !== true) {
      return { ok: false, attempted: true, maxDepth, manager, rotation, ...verdict }
    }
    traceFn(`worker parent: ${String(ticket.id ?? '?')} parent=${verdict.sessionId} via=manager-ring maxDepth=${maxDepth} managerDepth=${verdict.managerDepth} ring=${manager.ring} ring-source=${manager.via}`)
    return { ok: true, attempted: true, maxDepth, manager, rotation, agent, ...verdict }
  }
}

