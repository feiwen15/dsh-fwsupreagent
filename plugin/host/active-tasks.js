/**
 * active-tasks.js — 早期版本 / 0.6.37 环4
 *
 * **活跃任务去重口径（单一口径、全展示面共用）**：
 *
 * ```
 * activeTasks = 非终态链数（顶层执行单元已取消 2026-12-02：原「+ 非终态顶层工单数」已删）
 * 顶层工单   = chainId 为空(或 null) && 不是链父单 && 非终态（**只作身份判定**，⛔ 不再计入 activeTasks）
 * 链父单     = 任意链 parent 指针集合包含该票 id，或 ticket.convertedToChain?.chainId 存在
 * 环票       = chainId 非空 或 该票 id 在链 ticketIds 中 ⇒ 不单独计任务（折叠进链行进度/明细）
 * 非终态     = status ∈ {queued, running, paused, needs_you}（status-normalize.ACTIVE_STATUSES）
 * ```
 *
 * 判例（验收硬判据）：一条 3 环链 + 2 张顶层票 ⇒ `activeTasks=1`（只数非终态链；顶层票已取消，⛔ 1+2=3）；
 * 父单不计；环票只出现在链明细。
 *
 * 消费方（四处同口径，design-card §E.3）：
 *  - board `counts.activeTasks`（`plugin/host/board.js`：`buildBoardSnapshot`）
 *  - client 工单模块标题 / 过滤（`plugin/client.js`：环票不列为独立任务）
 *  - `superagent_status.activeTasks`（`plugin/host/tools-main.js`：tickets 仍为含环票明细）
 *  - watchdog selfCheck summary（`plugin/host/watchdog-runner.js`：running/needsYou/failed 按任务去重）
 *
 * 约束：纯函数、零 IO、零副作用、永不抛；只 import 本仓纯模块（status-normalize 零依赖）。
 */
import {
  countBy,
  textOf,
  ACTIVE_STATUSES,
  CHAIN_PARENT_POINTER_KEYS,
  HUMAN_NEEDS_YOU_REASONS,
  TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS,
  // 早期版本 / R2a：总管纯交付票 report 放行判定 E7 用（真终态集合单一来源）。
  TERMINAL_STATUSES,
  deriveChainNeedsYouReason,
  fromChainStatus,
  fromTicketStatus,
  isConvertedToChainTicket,
  normalizeChain,
  normalizeTicket,
} from './status-normalize.js'
// 早期版本 R4：历史 interrupted 票「已被后续票/链取代」（supersededBy）
// ⇒ 不弹 needs_you、**不计活跃**（真机长期挂在「等你决定」并被计入活跃任务）。
// 标记读取口径单一口径复用 ticket-identity（watchdog 历史票豁免同源）；本模块零 IO 不受影响。
// 早期版本 / R2a：E6「无他人 worker 会话绑定」复用 workerSessionIdOfTicket（单一口径）。
import { supersededMarkerOf, workerSessionIdOfTicket } from './ticket-identity.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 行集合（state.tickets/state.chains 的 object 行；非法输入 ⇒ []）。 */
function ticketRowsOf(state) {
  return isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
}

function chainRowsOf(state) {
  return isObject(state?.chains) ? Object.values(state.chains).filter(isObject) : []
}

/**
 * 任务身份判定（design-card §E.2 唯一实现）：
 * 返回 `{chainIds, ringTicketIds, parentTicketIds, isRingTicket, isChainParent, isTopLevel}`。
 *
 * 判定全部按**读视图**口径（旧账本 failed/interrupted ⇒ needs_you 仍算活跃；链父单读视图已 done）：
 *  - 环票：`ticket.chainId` 非空 **或** id 在任一链 `ticketIds` 中；
 *  - 链父单：id 命中任意链 parent 指针（`CHAIN_PARENT_POINTER_KEYS`）**或** 带 `convertedToChain.chainId`；
 *  - 顶层：非环票 && 非链父单（⛔ 不用 `ticket.route` 单独判定 —— route=executor 的顶层票存在）。
 *
 * @param {object} state storage.readState() 视图或原始 state（两种都可：判定内部做归一化）
 * @returns {{chainIds:Set<string>, ringTicketIds:Set<string>, parentTicketIds:Set<string>,
 *   isRingTicket:(ticket:object)=>boolean, isChainParent:(ticket:object)=>boolean,
 *   isTopLevel:(ticket:object)=>boolean}}
 */
export function collectTaskIdentity(state) {
  const chainIds = new Set()
  const ringTicketIds = new Set()
  const parentTicketIds = new Set()
  try {
    for (const [chainId, chain] of Object.entries(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      const id = textOf(chainId)
      if (id !== '') chainIds.add(id)
      for (const rawTicketId of Array.isArray(chain.ticketIds) ? chain.ticketIds : []) {
        const ticketId = textOf(rawTicketId)
        if (ticketId !== '') ringTicketIds.add(ticketId)
      }
      for (const key of CHAIN_PARENT_POINTER_KEYS) {
        const ticketId = textOf(chain[key])
        if (ticketId !== '') parentTicketIds.add(ticketId)
      }
    }
    // 新账本父单：条目不写 chainId，只留 convertedToChain（链 parent 指针同源；这里双保险）。
    for (const [ticketId, ticket] of Object.entries(isObject(state?.tickets) ? state.tickets : {})) {
      if (isObject(ticket) && isConvertedToChainTicket(ticket) && textOf(ticketId) !== '') parentTicketIds.add(textOf(ticketId))
    }
  } catch {
    /* fail-soft：身份集合构造失败 ⇒ 退化为「无环票/无父单」（不抛） */
  }
  const isRingTicket = (ticket) => {
    if (!isObject(ticket)) return false
    if (textOf(ticket.chainId) !== '') return true
    const id = textOf(ticket.id)
    return id !== '' && ringTicketIds.has(id)
  }
  const isChainParent = (ticket) => {
    if (!isObject(ticket)) return false
    if (isConvertedToChainTicket(ticket)) return true
    const id = textOf(ticket.id)
    return id !== '' && parentTicketIds.has(id)
  }
  const isTopLevel = (ticket) => isObject(ticket) && !isRingTicket(ticket) && !isChainParent(ticket)
  return { chainIds, ringTicketIds, parentTicketIds, isRingTicket, isChainParent, isTopLevel }
}

/**
 * 早期版本 / R2a（0.6.79 批）：**总管纯交付票 `superagent_report` 收口放行判定**（纯函数、零 IO、永不抛）。
 *
 * 背景（0.6.78 真机缺口，用户批准方案 A）：`superagent_report` 原只在执行者面注册 ⇒ 纯交付型
 * `route=manager` 票（范围审阅/只读调查等，无链、无环）完成后总管无法自行置 done，只能由秘书
 * `ticket_stop` 收口（丢 summary/evidence/contextRead 结构，且违「审查归总管」职责边界）。
 * 方案 A＝总管面 own-registration 同一工具 + 本函数给出「本票总管可自行 report 收口」的唯一判据
 * （身份解析器与工具层共用；⛔ 不另写第二套判据）。
 *
 * 放行 ⇔ **全部成立（E1–E7）**：
 *  - E1 `ticket.route === 'manager'`（executor/self 票一律拒）；
 *  - E2 `sessionId` 非空且 `ticket.managerSessionId === sessionId`（本票总管；派单时写入）；
 *  - E3 `ticket.chainId` 空（⛔ 链环票）；
 *  - E4 `collectTaskIdentity(state).isTopLevel(ticket) === true`（⛔ 环票、⛔ 链父单，判定单点复用）；
 *  - E5 `ticket.convertedToChain` 不存在（显式双保险，防链指针丢失）；
 *  - E6 无「他人 worker 会话」绑定：`workerSessionIdOfTicket(ticket)` ∈ {'', sessionId}
 *    （派单会写 `attempts[].sessionId`=总管自身 ⇒ 相等合法）；
 *  - E7 票状态 ∉ 真终态 {done, stopped, abandoned}（真终态 ⇒ 走 ticket-terminal，⛔ 二次收口）。
 *
 * running/queued/needs_you/paused 的推进语义仍交 `flow.handleReport`（paused 由 flow 跳过，
 * 与执行者面同口径）——本函数只回答「该不该由本总管收口」。
 *
 * @param {{ticket?:object, state?:object, sessionId?:string}} [input] state＝`readState()` 视图或原始 state
 * @returns {{ok:true, ticketId:string}|{ok:false, code:string, message:string, ticketId?:string, candidates?:string[]}}
 *   code 族：`not-manager-route` / `not-ticket-manager` / `ring-ticket` / `chain-parent-ticket` /
 *   `ticket-terminal` / `internal`（fail-closed；拒绝方**零写入**）。
 */
export function managerReportEligibilityOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : undefined
  const ticketId = ticket !== undefined && typeof ticket.id === 'string' ? ticket.id.trim() : ''
  const withId = (value) => (ticketId === '' ? value : { ...value, ticketId })
  try {
    if (ticket === undefined) return { ok: false, code: 'not-manager-route', message: '工单不存在或不可读（fail-closed）' }
    const sessionId = typeof i.sessionId === 'string' ? i.sessionId.trim() : ''
    // E1：只有 route=manager 票可走本通道（执行者票由执行者 report；self 票不适用）。
    if (ticket.route !== 'manager') {
      return withId({ ok: false, code: 'not-manager-route', message: `票 ${ticketId || '?'} route=${typeof ticket.route === 'string' ? ticket.route : '（空）'}，不是 manager 票（fail-closed）` })
    }
    // E2：必须本票总管（managerSessionId 在派单事务写入；executor/self 票无此字段）。
    const ticketManager = typeof ticket.managerSessionId === 'string' ? ticket.managerSessionId : ''
    if (sessionId === '' || ticketManager !== sessionId) {
      return withId({ ok: false, code: 'not-ticket-manager', message: `票 ${ticketId || '?'} 的 managerSessionId=${ticketManager || '（空）'} ≠ 调用会话 ${sessionId || '（空）'}（本票总管才能收口，fail-closed）` })
    }
    // E5：已转化链父单（convertedToChain 只读溯源标记）⇒ 永远不许 report 覆盖，仍走 chainCreated 转化路径。
    if (isConvertedToChainTicket(ticket)) {
      return withId({ ok: false, code: 'chain-parent-ticket', message: `票 ${ticketId || '?'} 是排链父单（convertedToChain=${textOf(ticket.convertedToChain?.chainId) || '?'}）⇒ 由链转化收口，⛔ 不许 report 覆盖` })
    }
    // E3：链环票（chainId 非空）⇒ 由链推进/审阅门收口，不走纯交付 report。
    if (textOf(ticket.chainId) !== '') {
      return withId({ ok: false, code: 'ring-ticket', message: `票 ${ticketId || '?'} 是链环票（chainId=${textOf(ticket.chainId)}）⇒ 走链审阅/推进，⛔ 不走纯交付 report 收口` })
    }
    // E4：单一身份判据（复用 collectTaskIdentity；⛔ 不另写环票/父单判定）。
    const identity = collectTaskIdentity(i.state)
    if (identity.isChainParent(ticket)) {
      return withId({ ok: false, code: 'chain-parent-ticket', message: `票 ${ticketId || '?'} 命中链父单指针（改链已交接）⇒ 由链转化收口，⛔ 不许 report 覆盖` })
    }
    if (identity.isRingTicket(ticket)) {
      return withId({ ok: false, code: 'ring-ticket', message: `票 ${ticketId || '?'} 是链环票（在链 ticketIds 中）⇒ 走链审阅/推进，⛔ 不走纯交付 report 收口` })
    }
    if (identity.isTopLevel(ticket) !== true) {
      return withId({ ok: false, code: 'ring-ticket', message: `票 ${ticketId || '?'} 不是顶层纯交付票（fail-closed）` })
    }
    // E6：不得绑到「他人 worker 会话」（本票总管自身写进 attempts 的 sessionId 是合法的）。
    const boundWorkerSession = workerSessionIdOfTicket(ticket)
    if (boundWorkerSession !== '' && boundWorkerSession !== sessionId) {
      return withId({ ok: false, code: 'not-ticket-manager', message: `票 ${ticketId || '?'} 已绑定 worker 会话 ${boundWorkerSession}（非本会话 ${sessionId}）⇒ 不得由总管收口` })
    }
    // E7：真终态票已收口 ⇒ 拒绝二次收口（ticket-terminal 语义）。
    const status = fromTicketStatus(ticket.status)
    if (TERMINAL_STATUSES.includes(status)) {
      return withId({ ok: false, code: 'ticket-terminal', message: `票 ${ticketId || '?'} 已处于终态 ${status} ⇒ 拒绝二次收口` })
    }
    return { ok: true, ticketId }
  } catch (error) {
    return withId({ ok: false, code: 'internal', message: `managerReportEligibilityOf failed: ${error instanceof Error ? error.message : String(error)}` })
  }
}

/** 票的逻辑状态（旧值归一化后的六态；未知/空 ⇒ needs_you，保守计活跃）。 */
function ticketStatusOf(ticket) {
  return fromTicketStatus(normalizeTicket(ticket).status)
}

/** 链的逻辑状态（旧 pausedReason 失败族归一化后的六态）。 */
function chainStatusOf(chain) {
  return fromChainStatus(chain)
}

/** 非终态 = 活跃（queued/running/paused/needs_you）。 */
function isActiveStatusValue(status) {
  return ACTIVE_STATUSES.includes(status)
}

/**
 * 早期版本 R4：**legacy interrupted 且带 `supersededBy` 标记**的票 ⇒ 已被取代，
 * 不弹 needs_you、不计活跃（ticket_stop 对 interrupted 不生效；数据级收口由整理管道重判步归 stopped，
 * 见 `panel-organize.js#evaluateRevalidationRow` 的 superseded 分支）。
 *
 * 判据（纯函数、永不抛）：
 *  - interrupted：账本原值 `status==='interrupted'`，或六态归一化后 `needs_you(reason=interrupted)`；
 *  - 取代标记：`supersededBy` 非空（`ticket-identity.supersededMarkerOf` 单一口径，兼容 string/object/true）。
 *
 * @param {object} ticket state.tickets 行
 * @returns {boolean}
 */
export function isSupersededLegacyInterruptedTicketOf(ticket) {
  try {
    if (!isObject(ticket)) return false
    const raw = textOf(ticket.status)
    const view = normalizeTicket(ticket)
    const interrupted = raw === 'interrupted'
      || (fromTicketStatus(view.status) === 'needs_you' && textOf(view.needsYouReason) === 'interrupted')
    if (interrupted !== true) return false
    return supersededMarkerOf(ticket).superseded === true
  } catch {
    return false
  }
}

/**
 * 活跃任务统计（design-card §E.1/E.2 唯一口径）。
 *
 * **顶层执行单元已取消（2026-12-02 用户明话「其余，尤其面板可以删了」「历史也删了」）**：
 * `activeTasks.total === 非终态任务链数`（`chains`）——原「+ 非终态顶层工单数」一项已删除，
 * 顶层票通道关闭（`chain-required.js` 只软警告不建票、面板无入口、历史票已清理）。
 * `topTickets` 键**保留但恒为 0**（⛔ 删键会破 `superagent_status`/client 既有形状与旧快照兼容；
 * 语义为「顶层票已不参与任务口径」）。**恒等式**：`total === chains`。
 *
 * 链内执行单元折叠进链（每链计 1）、链入口不计——这两条口径逐字不变。
 *
 * @param {object} state storage.readState() 视图或原始 state
 * @returns {{total:number, chains:number, topTickets:number,
 *   byStatus:{chains:object, tickets:object}}}
 */
export function activeTasksOf(state) {
  const out = { total: 0, chains: 0, topTickets: 0, byStatus: { chains: {}, tickets: {} } }
  try {
    const activeChains = chainRowsOf(state).filter((chain) => isActiveStatusValue(chainStatusOf(chain)))
    out.chains = activeChains.length
    // 顶层执行单元已取消（2026-12-02）：**单一恒等式 `total === chains`**——不再累加顶层票
    // （`topTickets` 键保留恒 0，见函数注释；⛔ 删键）。
    out.topTickets = 0
    out.total = out.chains
    out.byStatus = {
      chains: countBy(activeChains, chainStatusOf),
      tickets: {},
    }
  } catch {
    /* fail-soft：统计失败 ⇒ 全 0（不抛、不伪造部分） */
  }
  return out
}

/**
 * watchdog selfCheck 的**按任务去重**计数：
 * 顶层执行单元已取消（2026-12-02）⇒ 只统计任务链（链内执行单元折叠进链=1）；
 * 原「+ 顶层票」一项已删除（顶层票通道关闭；顶层票 tally 与 `ticketRowsOf` 循环已移除，
 * 本函数不再是 `ticketRowsOf` 的调用方）。
 * `queued` 同理（早期环5：**活动闸**唯一判据
 *   `running + queued > 0` ⇒ 周期自检/巡检才执行；不再造第二套计数）；
 * `needsYou` 同理且**排除 review-pending**（审阅等待=正常进行，lead 裁定 7）；
 * `failed` = needs_you 失败族（failed/interrupted/memory-blocked）任务数（needsYou 子集，兼容旧字段）；
 * `pausedTasks` / `activeTasks` 供摘要与签名同口径使用。
 *
 * @param {object} state storage.readState() 视图或原始 state
 * @returns {{running:number, queued:number, needsYou:number, failed:number, pausedTasks:number, activeTasks:number}}
 */
export function selfCheckTaskCountsOf(state) {
  const out = { running: 0, queued: 0, needsYou: 0, failed: 0, pausedTasks: 0, activeTasks: 0 }
  try {
    const tallies = (status, needsYouReasonOf) => {
      if (status === 'running') out.running += 1
      else if (status === 'queued') out.queued += 1
      else if (status === 'paused') out.pausedTasks += 1
      else if (status === 'needs_you') {
        const reason = needsYouReasonOf()
        if (!HUMAN_NEEDS_YOU_REASONS.includes(reason)) return
        out.needsYou += 1
        if (TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.includes(reason)) out.failed += 1
      }
    }
    for (const chain of chainRowsOf(state)) {
      const status = chainStatusOf(chain)
      tallies(status, () => deriveChainNeedsYouReason(normalizeChain(chain)))
    }
    // 顶层执行单元已取消（2026-12-02）：原 `for (ticket of ticketRowsOf)` 的顶层票 tally 已移除
    // ⇒ 只统计链；`activeTasks` 复用同一单点口径（`activeTasksOf`，total === chains）。
    out.activeTasks = activeTasksOf(state).total
  } catch {
    /* fail-soft：计数失败 ⇒ 全 0（不抛） */
  }
  return out
}
