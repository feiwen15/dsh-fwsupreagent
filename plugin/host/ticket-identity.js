/**
 * ticket-identity.js — 早期版本 / 0.6.32
 *
 * **链父单 / manager 票身份判定（单一口径）**：一处实现、三处引用，避免三处重复口径：
 *  1) C7 重启恢复误标（`restart-recovery.js`）：协调层票（route=manager / 链父单）不得标 interrupted；
 *  2) O3 watchdog 链父单 running-timeout 误报（`watchdog.js`）：正常长跑的链父单不按 20m 阈值告警；
 *  3) O2 stopped 链 installGate 终态残留（`chain.js`）：链终态归一 installGate，只计 running/paused。
 *
 * 判定来源（实读 state 字段）：
 *  - manager 票：`ticket.route === 'manager'`（插件自己派总管/排链用的票，无执行者 worker）；
 *  - 链父单：链账本 `parentAssignmentTicketId` / `parentTicketId` / `assignmentTicketId` /
 *    `managerAssignmentTicketId` 指向的票（排链工单；属协调层，不是执行者票）。
 *
 * 约束：零 `@deepseek-ai/*` import；纯函数（只读）；永不抛。
 */

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
// 早期环2：历史票判定按六态归一化后的 status+reason（旧 interrupted 读时归一为
// needs_you(reason=interrupted)）。本模块保持纯函数（status-normalize 零 IO），不引入环。
// 早期环4 [design-card §D.3]：链 parent 指针常量上移到 status-normalize（唯一权威；此处 import
// 供本地读取）——避免「指针集合」在 index/board/ticket-identity 各写一份。
import { textOf, CHAIN_PARENT_POINTER_KEYS, fromChainStatus, fromTicketStatus, TERMINAL_STATUSES, toMs } from './status-normalize.js'

/**
 * 早期版本 / 0.6.37 环2：
 * 链「活跃」状态 = 六态中的非终态（queued/running/paused/needs_you）——统一六态口径，
 * 旧值（failed/interrupted/blocked_memory 用作链 status 的历史脏值）经 status-normalize 归一化后判定。
 */
export const CHAIN_ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])
/**
 * 链终态（done/stopped/abandoned；单一来源 = status-normalize#TERMINAL_STATUSES）——installGate 需归一为
 * cancelled。早期版本 / F9-C R2：+abandoned（显式废弃同属终态；additive，
 * 本模块判定语义不变）。
 */
export const CHAIN_TERMINAL_STATUSES = TERMINAL_STATUSES

/** 链状态是否活跃（queued/running/paused/needs_you；旧值经 status-normalize.fromChainStatus 归一）。 */
export function isActiveChainStatus(status) {
  const raw = textOf(status)
  return CHAIN_ACTIVE_STATUSES.includes(raw)
}

/** 链对象是否活跃（旧 pausedReason 失败族/needs_you ⇒ 归一化为 needs_you 后仍是非终态 ⇒ 活跃）。 */
function isActiveChainLike(chain) {
  if (!isObject(chain)) return false
  return CHAIN_ACTIVE_STATUSES.includes(fromChainStatus(chain))
}

/** 票是否历史 `interrupted` 语义（旧 status=interrupted 或六态 needs_you(reason=interrupted)）。 */
function isInterruptedTicket(ticket) {
  const raw = textOf(ticket?.status)
  if (raw === 'interrupted') return true
  if (fromTicketStatus(raw) !== 'needs_you') return false
  const reason = textOf(ticket?.needsYouReason)
  if (reason === 'interrupted') return true
  return textOf(ticket?.legacyStatus) === 'interrupted'
}

/** 链状态是否终态（done/stopped/abandoned；旧值归一后再判）。 */
export function isTerminalChainStatus(status) {
  return CHAIN_TERMINAL_STATUSES.includes(textOf(status))
}

/**
 * 链父单（排链/指派票）id 集合：链 parent* 指针引用的票。
 * @param {object} chains state.chains
 * @returns {Set<string>}
 */
export function chainParentTicketIdsOf(chains) {
  const ids = new Set()
  try {
    for (const chain of Object.values(isObject(chains) ? chains : {})) {
      if (!isObject(chain)) continue
      for (const key of CHAIN_PARENT_POINTER_KEYS) {
        const id = textOf(chain[key])
        if (id !== '') ids.add(id)
      }
    }
  } catch { /* fail-soft */ }
  return ids
}

/** 是否 manager 票（route=manager；总管/排链用，无执行者 worker）。 */
function isManagerRouteTicket(ticket) {
  return textOf(ticket?.route) === 'manager'
}

/**
 * 早期版本 / 0.6.35 Ring2 B1：
 * 链父单**反向指针**字段（链 → 排链票）。
 * 早期环4 [design-card §D.3]：常量唯一权威已上移到 `status-normalize.CHAIN_PARENT_POINTER_KEYS`
 * （本模块 import 后 re-export，既有消费者不变；改一处即可）。
 *
 * 早期版本 Ring2 B1：票 → 所属链的**反向解析**（ticket.chainId 为空时按链父单指针反查）。
 *
 * 背景（真机样本 /）：`superagent_ticket_create(route:"manager")`
 * 建的排链工单 `chainId=null`，链由 `chain.parentAssignmentTicketId` 反向指向该票——
 * 旧 `chainParentTimeoutVerdict` 只看 `ticket.chainId` ⇒ 这类**链父单**被当成「顶层 manager 票」
 * ⇒ 20min running-timeout 误报（早期环2 B1 要修的场景）。
 *
 * 解析优先级：① ticket.chainId 命中（返回该链，不论状态）；② 反向指针命中（多条 ⇒ 取 updatedAt 最新）。
 * 纯函数、永不抛；未命中 ⇒ undefined。
 *
 * @param {object} ticket
 * @param {object} chains state.chains
 * @returns {{chainId:string, chain:object, via:'ticket-chainId'|'reverse-pointer'}|undefined}
 */
export function parentChainOfTicket(ticket, chains) {
  try {
    const direct = textOf(ticket?.chainId)
    if (direct !== '' && isObject(chains) && isObject(chains[direct])) {
      return { chainId: direct, chain: chains[direct], via: 'ticket-chainId' }
    }
    const ticketId = textOf(ticket?.id)
    if (ticketId === '' || !isObject(chains)) return undefined
    let best
    let bestAt = ''
    for (const [chainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      let referenced = false
      for (const key of CHAIN_PARENT_POINTER_KEYS) {
        if (textOf(chain[key]) === ticketId) { referenced = true; break }
      }
      if (referenced !== true) continue
      const stamp = textOf(chain.updatedAt) || textOf(chain.createdAt)
      if (best === undefined || stamp > bestAt) { best = { chainId, chain, via: 'reverse-pointer' }; bestAt = stamp }
    }
    return best
  } catch {
    return undefined
  }
}

/**
 * 早期版本 Ring2 B1 标记（数据字段，最小口径）。
 *
 * 带该标记的 manager 票即使超过 running-timeout 也视为「设计内等待」不告警（watchdog 端豁免）。
 * 支持位置：`ticket.expectedWait`（truthy：true/非空字符串/对象）或 `ticket.flow.expectedWait`；
 * 字符串/对象的 `reason`（或字符串本身）用于告警/审计文案。
 * ⛔ 本环只**识别**该字段（写路径未新增；链 pausedReason=needs_you/hold-next-ring 等既有状态
 * 由链活跃判据覆盖）——字段口径在此单点定义，未来写入方按此约定打标。
 *
 * @param {object} ticket
 * @returns {{marked:boolean, reason:string}}
 */
function expectedWaitOf(ticket) {
  try {
    const candidates = [ticket?.expectedWait, isObject(ticket?.flow) ? ticket.flow.expectedWait : undefined]
    for (const value of candidates) {
      if (value === undefined || value === null || value === false) continue
      if (value === true) return { marked: true, reason: 'expected-wait' }
      if (typeof value === 'string') {
        const reason = textOf(value)
        return { marked: reason !== '', reason: reason === '' ? 'expected-wait' : reason }
      }
      if (isObject(value)) {
        const reason = textOf(value.reason) || textOf(value.kind) || 'expected-wait'
        return { marked: true, reason }
      }
    }
    return { marked: false, reason: '' }
  } catch {
    return { marked: false, reason: '' }
  }
}

/**
 * 早期版本 Ring2 B1：顶层 manager 票的**总管会话活动阈值**（默认 10 分钟无活动 ⇒ 视为静默/不豁免）。
 * 与 escalation L2 等待（10min）同口径；可被 options.managerSilentMs 覆盖。
 */
export const MANAGER_ACTIVITY_SILENT_MS = 10 * 60_000

/**
 * 协调层身份判定（C7 重启恢复用；单一口径）。
 * @param {object} ticket
 * @param {object|Set<string>} chainsOrIds state.chains 或已算好的链父单 id 集合
 * @returns {'manager-route'|'chain-parent'|null}
 */
export function coordinationRoleOfTicket(ticket, chainsOrIds) {
  if (isManagerRouteTicket(ticket)) return 'manager-route'
  const ticketId = textOf(ticket?.id)
  if (ticketId === '') return null
  const ids = chainsOrIds instanceof Set ? chainsOrIds : chainParentTicketIdsOf(chainsOrIds)
  return ids.has(ticketId) ? 'chain-parent' : null
}

/** 票在 state 里的最近 worker 会话 id（workerSessionId → executor.sessionId → attempts 最后一项）。 */
export function workerSessionIdOfTicket(ticket) {
  if (!isObject(ticket)) return ''
  const direct = textOf(ticket.workerSessionId)
  if (direct !== '') return direct
  const executor = textOf(ticket.executor?.sessionId)
  if (executor !== '') return executor
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const id = textOf(attempts[index].sessionId)
    if (id !== '') return id
  }
  return ''
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.35 Ring1 A①
// 执行者会话 id ⇄ 票号身份解析（单一口径、纯函数、fail-closed）。
//
// 背景（真机证据）：worker 会话被续/唤醒/重试后 session id 出现**派生变体**，如
//   `worker-早期编号-a1-kn2f` / `worker-T-…-a2` / `worker-T-…-a2-1015`
// （attempt 号 + 随机/时间后缀；projcache 实测）。旧实现 `sessionId.slice('worker-'.length)`
// 直接得到 `T-…-a1-kn2f` 这种**不存在的票号** ⇒ onReport 账本校验失败 ⇒ not-a-worker-session。
//
// 本区只给「候选票号」与「是否派生」判据；**是否认账必须由调用方查注册表/账本**（fail-closed：
// 候选只是候选，解析不到合法票/会话绑定一律拒绝，禁止 fail-open 到任意票）。
// ---------------------------------------------------------------------------

/** 执行者会话 id 前缀（单一口径；decorate.js / workers.js / tools-worker.js 共用）。 */
const WORKER_SESSION_PREFIX = 'worker-'

/** 由票号生成规范（基名）执行者会话 id：`worker-<ticketId>`。永不抛。 */
export function workerSessionIdForTicket(ticketId) {
  const id = textOf(ticketId)
  return id === '' ? '' : `${WORKER_SESSION_PREFIX}${id}`
}

/**
 * 是否执行者会话 id（`worker-` 前缀）。永不抛。
 * @param {unknown} sessionId
 * @returns {boolean}
 */
export function isWorkerSessionId(sessionId) {
  return textOf(sessionId).startsWith(WORKER_SESSION_PREFIX)
}

/**
 * 由执行者会话 id 拆「票号候选」（**候选，不认账**；fail-closed 由调用方查账本/注册表）。
 *
 * 例：
 *  - `worker-早期编号`          ⇒ ['']
 *  - `worker-早期编号-a2`       ⇒ ['-a2', '']
 *  - `worker-早期编号-a1-kn2f`  ⇒ ['-a1-kn2f', '']
 *  - `worker-早期编号-a2-1015`  ⇒ 同上（基名候选去重）
 *  - 非 worker 前缀/空 ⇒ []
 *
 * 顺序：精确 rest 在前，基名（去掉 `-a<n>[-<suffix>]`）在后；去重保序。
 *
 * @param {unknown} sessionId
 * @returns {string[]}
 */
export function ticketIdCandidatesOfSession(sessionId) {
  const id = textOf(sessionId)
  if (!id.startsWith(WORKER_SESSION_PREFIX)) return []
  const rest = id.slice(WORKER_SESSION_PREFIX.length)
  if (rest === '') return []
  const candidates = [rest]
  // attempt 派生态：`<base>-a<n>` 或 `<base>-a<n>-<小写字母数字≥2>`（随机/时间后缀；不匹配票号自身段）。
  const derived = /^(.+?)-a\d+(?:-[A-Za-z0-9]{2,})?$/.exec(rest)
  if (derived !== null && derived[1] !== '' && derived[1] !== rest) candidates.push(derived[1])
  return [...new Set(candidates)]
}

/**
 * 会话 id 是否**派生变体**（attempt/重试后缀；基名之外还有候选）。永不抛。
 * @param {unknown} sessionId
 * @returns {boolean}
 */
export function isDerivedWorkerSessionId(sessionId) {
  return ticketIdCandidatesOfSession(sessionId).length > 1
}

/**
 * 由会话 id 取「基名票号」候选（第一优先基名；不可解析 ⇒ ''）。**不认账**。
 * @param {unknown} sessionId
 * @returns {string}
 */
export function baseTicketIdOfSession(sessionId) {
  const candidates = ticketIdCandidatesOfSession(sessionId)
  if (candidates.length === 0) return ''
  return candidates.length > 1 ? candidates[candidates.length - 1] : candidates[0]
}

/**
 * 会话 id 是否**可能是**某票的 worker/attempt（纯字符串判据，不查账本）。
 * 用途：A① 身份解析的 fail-closed 前置过滤（真正认账仍须查注册表/账本）。
 * @param {unknown} sessionId
 * @param {unknown} ticketId
 * @returns {boolean}
 */
export function sessionMatchesTicketId(sessionId, ticketId) {
  const id = textOf(ticketId)
  if (id === '') return false
  return ticketIdCandidatesOfSession(sessionId).includes(id)
}

/**
 * 票账本里是否记录了该会话（`workerSessionId` / `attempts[].sessionId` 精确匹配）。纯函数；永不抛。
 * 用于 A① fail-closed：派生 id 只有**账本确实记录过**（或注册表有活记录）才认账。
 *
 * @param {object} ticket state 里的票快照
 * @param {unknown} sessionId
 * @returns {{match:boolean, via:'workerSessionId'|'attempt'|''}}
 */
export function ledgerHasWorkerSession(ticket, sessionId) {
  const id = textOf(sessionId)
  if (!isObject(ticket) || id === '') return { match: false, via: '' }
  if (textOf(ticket.workerSessionId) === id) return { match: true, via: 'workerSessionId' }
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    if (textOf(attempts[index].sessionId) === id) return { match: true, via: 'attempt' }
  }
  return { match: false, via: '' }
}

/**
 * O3 判据：链父单/manager 票是否豁免「running 20m 超时」告警（lead 早期 口径；
 * 早期版本 / 0.6.35 Ring2 B1 扩展）。
 *
 * 早期版本 / 0.6.37 环4 [design-card §D.5]：新账本父单在 chainCreated hook 即已 done（`convertedToChain`），
 * 不再以 running 形态存在 ⇒ 本豁免对新账本自然不触发；**保留**为旧账本兜底（父单 running + 链存活
 * 时仍不误报 20min timeout，防误报回归）。
 *
 * 豁免判据（任一命中 `exempt:true`，正常长跑不告警）：
 *  1. **显式 expected-wait 标记**（`ticket.expectedWait` / `ticket.flow.expectedWait`，见 {@link expectedWaitOf}）；
 *  2. **所属链活跃**：`route==='manager'` 且无 worker 会话，且（`ticket.chainId` 直连链 或 链父单反向指针
 *     `chain.parentAssignmentTicketId` 等）状态 `running`/`paused`——`paused` 覆盖 hold-next-ring /
 *     awaiting-install-approval / **needs_you-hold**（chain.pausedReason=needs_you）/ failed 等待用户等
 *     「设计内等待」；
 *  3. **顶层 manager 票**（无链引用）：总管会话存活或近期活跃（`options.managerState==='alive'`，或
 *     `options.managerLastActivityMs` 在 `options.managerSilentMs`（默认 10min）内）⇒ 正常长批，不告警。
 *
 * 不豁免（仍按原阈值告警，**不 fail-open**）：非 manager 票 / 有 worker 会话 / 所属链异常态
 * （stopped/failed/interrupted/done）/ 父单孤立（chainId+反向指针都指不到链）/ 顶层 manager 票但
 * 总管会话已丢失（`lost`）或无近期活动（`silent`）/ 无任何活动探测信号（unknown ⇒ 保持旧
 * `top-level-manager-ticket` 结果照报）。
 *
 * @param {object} ticket
 * @param {object} chains state.chains
 * @param {{nowMs?:number, managerState?:'alive'|'lost'|'unknown', managerLastActivityMs?:number,
 *   managerSilentMs?:number}} [options] 总管会话活动信号（watchdog 注入；缺省不改变旧行为）
 * @returns {{exempt:boolean, reason:string, chainId?:string, chainStatus?:string, via?:string,
 *   expectedWaitReason?:string, managerState?:string, managerLastActivityMs?:number|null, ageMs?:number}}
 */
export function chainParentTimeoutVerdict(ticket, chains, options = {}) {
  const opts = isObject(options) ? options : {}
  if (!isManagerRouteTicket(ticket)) return { exempt: false, reason: 'not-manager-route' }
  // 「有 worker 会话」负例：manager 票的 attempts/workerSessionId 可能记录的是**总管会话本身**
  // （早期版本真机：attempts[0].sessionId=managerSessionId，不是执行者）⇒ 同一会话不算 worker，
  // 否则链父单豁免永远被这条负例挡掉。真正另有执行者会话（不同于 managerSessionId）才拒绝豁免。
  const workerId = workerSessionIdOfTicket(ticket)
  const managerSessionId = textOf(ticket?.managerSessionId)
  if (workerId !== '' && (managerSessionId === '' || workerId !== managerSessionId)) {
    return { exempt: false, reason: 'has-worker-session' }
  }
  // 1) 显式 expected-wait 标记（设计内等待，直接豁免；不读链状态也成立——打标方负责口径）。
  const expected = expectedWaitOf(ticket)
  if (expected.marked === true) return { exempt: true, reason: 'expected-wait', expectedWaitReason: expected.reason }
  // 2) 所属链（直接 chainId 优先，其次链父单反向指针）活跃 ⇒ 豁免。
  const parent = parentChainOfTicket(ticket, chains)
  if (parent !== undefined) {
    const chainStatus = fromChainStatus(parent.chain)
    if (isActiveChainStatus(chainStatus)) {
      return { exempt: true, reason: 'chain-active', chainId: parent.chainId, chainStatus, via: parent.via }
    }
    // 链存在但异常态 ⇒ 不豁免（照报；父单孤立/链停摆是真异常）。
    if (parent.via === 'ticket-chainId' || textOf(ticket?.chainId) !== '') {
      return { exempt: false, reason: 'chain-abnormal', chainId: parent.chainId, chainStatus, via: parent.via }
    }
  }
  if (textOf(ticket?.chainId) !== '') return { exempt: false, reason: 'orphan-chain', chainId: textOf(ticket.chainId) }
  if (parent !== undefined && parent.via === 'reverse-pointer') {
    return { exempt: false, reason: 'chain-abnormal', chainId: parent.chainId, chainStatus: textOf(parent.chain.status), via: parent.via }
  }
  // 3) 顶层 manager 票（无 chainId、无链父单指针）：总管会话存活/近期活跃 ⇒ 豁免；否则照报（不 fail-open）。
  const managerState = textOf(opts.managerState)
  const managerLastActivityMs = typeof opts.managerLastActivityMs === 'number' && Number.isFinite(opts.managerLastActivityMs)
    ? opts.managerLastActivityMs
    : undefined
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const silentMs = typeof opts.managerSilentMs === 'number' && Number.isFinite(opts.managerSilentMs) && opts.managerSilentMs > 0
    ? opts.managerSilentMs
    : MANAGER_ACTIVITY_SILENT_MS
  if (managerState === 'alive') {
    return { exempt: true, reason: 'top-level-manager-active', managerState, managerLastActivityMs: managerLastActivityMs ?? null }
  }
  if (managerLastActivityMs !== undefined) {
    const ageMs = Math.max(0, nowMs - managerLastActivityMs)
    if (ageMs <= silentMs) {
      return { exempt: true, reason: 'top-level-manager-active', managerState: managerState || 'unknown', managerLastActivityMs, ageMs }
    }
    return { exempt: false, reason: 'top-level-manager-silent', managerState: managerState || 'unknown', managerLastActivityMs, ageMs }
  }
  if (managerState === 'lost') return { exempt: false, reason: 'top-level-manager-dead', managerState }
  // 无任何活动探测信号 ⇒ 保持 O3 旧行为（顶层 manager 票照报），不因“探测不到”而放行。
  return { exempt: false, reason: 'top-level-manager-ticket' }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.35 Ring2 E：
// watchdog `interrupted-unhandled` / `manager-archived` 对**历史票**豁免（不 fail-open）。
//
// 背景：（早期版本 interrupted 历史票，已被 C-010 取代）常驻 critical；
// 按用户要求看板两次 dismiss（manager-archived / interrupted-unhandled 各一条）⇒ 噪音。
// 判据（任一命中即历史票，跳过/降级）：
//  ① **显式取代标记** `ticket.supersededBy`（非空字符串=后续票/链号；或对象 `{by,at,reason}`）——
// 写路径：`superagent_ticket_stop({id, supersededBy})` 对终态票只打标不改状态 + `ticket/superseded`
// 审计事件（见 host/tools-main.js ticketStop）；
//  ② 状态=interrupted 且**无活跃链** 且 `updatedAt` 超龄 ≥ N（默认 24h；常量+可配，参照 早期版本 O3 /
// 早期版本的「正常/预期态不误报、真异常仍报」边界）。
// 负例（必须仍报）：活跃链内的 interrupted 票 / 近期 interrupted 票 / 无标记的 running 等活跃票。
// ---------------------------------------------------------------------------

/** 历史票豁免默认超龄阈值（N 天→24h；可被 options.historicalTicketAgeMs 覆盖）。 */
export const HISTORICAL_TICKET_AGE_MS = 24 * 60 * 60 * 1000
/** 允许按「超龄 + 无活跃链」豁免的票状态（只 interrupted；failed/running 等不按年龄放行）。 */
const HISTORICAL_TICKET_STATUSES = Object.freeze(['interrupted'])

/**
 * 读票上的取代标记（E 判据①）。纯函数；永不抛。
 * @param {object} ticket
 * @returns {{superseded:boolean, by:string, at:string, reason:string}}
 */
export function supersededMarkerOf(ticket) {
  try {
    const raw = ticket?.supersededBy
    if (raw === undefined || raw === null || raw === false) return { superseded: false, by: '', at: '', reason: '' }
    if (typeof raw === 'string') {
      const by = textOf(raw)
      return by === '' ? { superseded: false, by: '', at: '', reason: '' } : { superseded: true, by, at: textOf(ticket?.supersededAt), reason: '' }
    }
    if (isObject(raw)) {
      const by = textOf(raw.by) || textOf(raw.ticketId) || textOf(raw.chainId)
      const at = textOf(raw.at) || textOf(ticket?.supersededAt)
      const reason = textOf(raw.reason)
      // 对象标记存在但无任何可识别内容 ⇒ 视为未标记（不因脏字段放行真异常）。
      if (by === '' && at === '') return { superseded: false, by: '', at: '', reason: '' }
      return { superseded: true, by, at, reason }
    }
    if (raw === true) return { superseded: true, by: '', at: textOf(ticket?.supersededAt), reason: '' }
    return { superseded: false, by: '', at: '', reason: '' }
  } catch {
    return { superseded: false, by: '', at: '', reason: '' }
  }
}

/** 票的年龄（ms）：updatedAt 优先、createdAt 兜底；无时间戳 ⇒ undefined。 */
function ticketAgeMsOf(ticket, nowMs) {
  try {
    const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()
    const stamp = toMs(ticket?.updatedAt) ?? toMs(ticket?.createdAt)
    if (stamp === undefined) return undefined
    return Math.max(0, now - stamp)
  } catch {
    return undefined
  }
}

/** 票引用的活跃链（ticket.chainId 直连 或 链父单反向指针；只认非终态链）⇒ 链号；否则 ''。 */
function activeChainIdOfTicket(ticket, chains) {
  try {
    const parent = parentChainOfTicket(ticket, chains)
    if (parent === undefined) return ''
    return isActiveChainLike(parent.chain) ? parent.chainId : ''
  } catch {
    return ''
  }
}

/**
 * 历史票判定（E 判据①②；纯函数）。
 *
 * @param {object} ticket state 里的票快照
 * @param {object} chains state.chains
 * @param {{nowMs?:number, historicalTicketAgeMs?:number}} [options]
 * @returns {{historical:boolean, reason:string, supersededBy?:string, ageMs?:number, thresholdMs?:number,
 *   status?:string, activeChainId?:string}}
 *   reason: 'superseded' | 'aged-no-active-chain' | 'status-active' | 'active-chain' | 'recent' | 'no-timestamp'
 */
export function historicalTicketVerdict(ticket, chains, options = {}) {
  const opts = isObject(options) ? options : {}
  const status = textOf(ticket?.status)
  // 判据①：显式取代标记（任何状态都认——显式人工标记优先）。
  const superseded = supersededMarkerOf(ticket)
  if (superseded.superseded) {
    return { historical: true, reason: 'superseded', supersededBy: superseded.by, status }
  }
  // 判据②：只对 interrupted（旧值直接 / 新六态 needs_you(reason=interrupted)）历史票按「无活跃链 + 超龄」豁免。
  if (!isInterruptedTicket(ticket)) return { historical: false, reason: 'status-active', status }
  const activeChainId = activeChainIdOfTicket(ticket, chains)
  if (activeChainId !== '') return { historical: false, reason: 'active-chain', status, activeChainId }
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const thresholdMs = typeof opts.historicalTicketAgeMs === 'number' && Number.isFinite(opts.historicalTicketAgeMs) && opts.historicalTicketAgeMs > 0
    ? opts.historicalTicketAgeMs
    : HISTORICAL_TICKET_AGE_MS
  const ageMs = ticketAgeMsOf(ticket, nowMs)
  if (ageMs === undefined) return { historical: false, reason: 'no-timestamp', status, thresholdMs }
  if (ageMs >= thresholdMs) return { historical: true, reason: 'aged-no-active-chain', status, ageMs, thresholdMs }
  return { historical: false, reason: 'recent', status, ageMs, thresholdMs }
}

