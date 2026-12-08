/**
 * chain.js — Superagent M1 task chains (pure in-memory logic).
 *
 * Contract: docs/M1-接口约定.md §3. Zero `@deepseek-ai/*` imports, no file I/O,
 * no `ctx` dependency: the tool layer wraps every call in storage.withState().
 * Ticket creation/read goes through the agreed tickets.js seam
 * (`createTicket(state, input)` / `getTicket(state, id)`).
 *
 * Chain lifecycle:
 *   running --(current ticket done)--> advance -> next ticket (cursor+1) or done
 *   running --(current ticket needs_you/paused)--> needs_you/paused
 *   running <-> paused (pause/resume); running|paused --> done|abandoned
 *   R2（T-20261205-654）：`stopped` 已从词表删除；旧 stopped 读归一为 paused；
 *   `chain_stop` 保留为 `chain_pause` 的等价别名（可恢复，⛔ 不再产生终态）。
 *
 * Boundary compression: M1 only appends a record
 * `{ afterTicket, at, result: "pending" }` to `boundaryCompression.records`.
 * The real CompressionStrategy call lands in M2 (plugin/host/compression.js).
 */
import { fail, nextChainId } from './storage.js'
import { createTicket, getTicket, transition } from './tickets.js'
// 早期版本 / F9-B R4：链终态驱动**链绑定项**
// item.state（done ⇒done；stopped 保持 running，⛔ 永不 abandoned）。叶子模块零循环依赖；v2 才写、幂等。
import { applyChainDrivenItemStatesOf } from './scope-item-driver.js'
// 早期环 12 /：链级票类型缺省（建链时显式标记；环票按
// `task.deliveryClass` > `chain.deliveryClass` > 缺省类A 继承；单一来源在 ticket-class.js）。
import { normalizeDeliveryClass } from './ticket-class.js'
// 早期环 T：contextRefs 合并（链级 + 环级；纯函数）。
import { mergeContextRefEntries, mergeContextRefs } from './context-refs.js'
// 早期版本 O2：链终态归一 installGate（只计 running/paused；终态归 cancelled）。
import { isActiveChainStatus } from './ticket-identity.js'
// 早期版本 / 0.6.37 环2：统一六态状态机（票/链同一词表）。
import {
  textOf,
  NEEDS_YOU_REASON,
  REVIEW_PENDING_PAUSED_REASON,
  TERMINAL_STATUSES,
  fromChainStatus,
  fromTicketStatus,
  isReviewPending,
  isTicketSettledForChain,
  normalizeTicket,
  // 早期版本 R7-B2 / R3-F03：暂停原因常量/派生单源。
  chainPauseReasonOf,
  INSTALL_GATE_PAUSED_REASON,
  HOLD_NEXT_RING_PAUSED_REASON,
} from './status-normalize.js'
// 链 followups（符合度「待后续」项落链）的读写全部走纯函数模块；
// chain.js 只负责把它挂进链文档/快照/状态读取（无环：chain-followups.js 不 import 任何本地模块）。
import { listFollowups, summarizeFollowups } from './chain-followups.js'
// 计划环总数（lazy 建票下 `ticketIds` 只到当前环，⛔ 不能当总环数；单一来源=manager-rotation.js）。
import { plannedRingTotalOf } from './manager-rotation.js'
// C5（环边界与收口）：链下一次动作 = 开环定锚 + 崩溃后惰性收口的触发点（同步、永不抛；⛔ 改返回）。
import { anchorRevertRingSync, pendingRevertRingsOf } from './revert-ring.js'

/**
 * Chain status vocabulary（早期环2：统一词表；早期版本 / F9-C R1：+abandoned）。
 * 词表唯一权威见 `status-normalize.js#UNIFIED_STATUS`（R2 起六态；`STOPPED` 已删除）。
 */
export const CHAIN_STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  PAUSED: 'paused',
  NEEDS_YOU: 'needs_you',
  DONE: 'done',
  // 早期版本 / F9-C R1：废弃＝需求取消/放弃（⛔ 失败/完成）；
  // done 不可废弃；误废走 `restoreChain`（⛔ 不是 resume）。
  ABANDONED: 'abandoned',
})

/** 链逻辑终态（done/abandoned；单一判定 = status-normalize#TERMINAL_STATUSES）。 */
function isTerminalChainLogicalOf(chain) {
  return TERMINAL_STATUSES.includes(fromChainStatus(chain))
}

/** Boundary compression trigger vocabulary (实现稿 §11 `chain.boundaryCompression.trigger`). */
const BOUNDARY_TRIGGERS = Object.freeze(['ticket-done', 'acceptance-pass', 'always'])

/**
 * 早期版本：安装审批门（per-workspace 开启 `settings.installApprovalGate=true` 时生效）。
 * 环 done 且总管审阅带 `installRequest` ⇒ 链 pause(reason='awaiting-install-approval') + `chain.installGate`
 * （state='pending'）；秘书拿到用户批准并完成安装+重启后，`chain_start({installApproval})` 清 gate 才能继续。
 * `state='approved'` 为已清除的终态（保留 request/批准人/时间供审计）。
 */
export const INSTALL_GATE_REASON = INSTALL_GATE_PAUSED_REASON
/**
 * 早期版本 / 0.6.35 Ring1 A②
 * 审阅 approve 的「**环末 hold**」停止原因。
 *
 * 语义：总管 approve 带 `holdNextRing:true` ⇒ 本环正常 done，但**不自动派下一环**；链 paused 且
 * `pausedReason='hold-next-ring'`（看板显示「待 lead 放行」），由 lead/秘书 `superagent_chain_start`
 * 放行（resumeChain 清 pausedReason ⇒ resume 续跑补推 advance）。watchdog `chain-paused-timeout`
 * 对该原因豁免（设计内等待，不是卡死）。默认行为不变（不传 ⇒ 照旧自动推进）。
 */
export const HOLD_NEXT_RING_REASON = HOLD_NEXT_RING_PAUSED_REASON

/**
 * 早期版本 A②：把链置「待 lead 放行」（幂等）。纯函数、原地改 state；永不抛。
 *
 * @param {object} state
 * @param {string} chainId
 * @param {{at?:string, reason?:string}} [options]
 * @returns {{ok:true,changed:boolean,chain:object} | {ok:false,code:string,message:string}}
 */
export function armHoldNextRing(state, chainId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'armHoldNextRing(state, chainId): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `armHoldNextRing: unknown chain ${String(chainId)}`)
    if (isTerminalChainLogicalOf(chain)) {
      return fail('chain-terminal', `armHoldNextRing: chain is ${fromChainStatus(chain)}`)
    }
    const at = isObject(options) && typeof options.at === 'string' && options.at !== '' ? options.at : isoNow()
    const reason = isObject(options) && typeof options.reason === 'string' && options.reason !== ''
      ? options.reason
      : HOLD_NEXT_RING_REASON
    // 安装门 pending 优先（不得用 hold 覆盖安装审批语义 ⇒ 由 install gate 分支处理，本函数不抢）。
    if (isObject(chain.installGate) && chain.installGate.state === 'pending') {
      return fail('install-gate-pending', 'armHoldNextRing: chain is awaiting install approval（hold-next-ring 不覆盖安装门语义）')
    }
    const already = chain.status === CHAIN_STATUS.PAUSED && chain.pausedReason === reason
    if (already) return { ok: true, changed: false, chain: snapshotChain(chain) }
    chain.status = CHAIN_STATUS.PAUSED
    chain.pausedReason = reason
    chain.updatedAt = at
    return { ok: true, changed: true, chain: snapshotChain(chain) }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期环2：链 `queued → running`（首环票真正派发成功/worker-started 时），
 * 以及 `needs_you → running`（人工继续/retry 成功派发；design-card §A.3 needs_you 行「人工继续/retry」）。
 *
 * 幂等：其它状态（paused 的安装门/hold/用户暂停、running、终态）⇒ changed=false，不闪跳。
 * 纯函数、原地改 state；永不抛。
 *
 * @param {object} state
 * @param {string} chainId
 * @param {{at?:string}} [options]
 * @returns {{ok:true,changed:boolean,chain:object} | {ok:false,code:string,message:string}}
 */
export function markChainStarted(state, chainId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'markChainStarted(state, chainId): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `markChainStarted: unknown chain ${String(chainId)}`)
    const current = fromChainStatus(chain)
    if (current !== CHAIN_STATUS.QUEUED && current !== CHAIN_STATUS.NEEDS_YOU) {
      return { ok: true, changed: false, chain: snapshotChain(chain) }
    }
    const at = isObject(options) && typeof options.at === 'string' && options.at !== '' ? options.at : isoNow()
    chain.status = CHAIN_STATUS.RUNNING
    if (typeof chain.startedAt !== 'string' || chain.startedAt === '') chain.startedAt = at
    delete chain.needsYouReason
    delete chain.needsYouAt
    delete chain.queuedReason
    delete chain.queuedAt
    chain.updatedAt = at
    return { ok: true, changed: true, chain: snapshotChain(chain) }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期环2：把链置 needs_you(+reason)（失败/中断/未知族）。
 *
 * 用于写路径（restart-recovery 等）直接落「链 needs_you」：⛔ 不写旧 pausedReason=failed/interrupted。
 * 幂等：已 needs_you 且 reason 相同 ⇒ changed=false。
 * 纯函数、原地改 state；永不抛。
 *
 * @param {object} state
 * @param {string} chainId
 * @param {string} reason NEEDS_YOU_REASON 之一
 * @param {{at?:string, note?:string}} [options]
 * @returns {{ok:true,changed:boolean,chain:object} | {ok:false,code:string,message:string}}
 */
export function markChainNeedsYou(state, chainId, reason, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'markChainNeedsYou(state, chainId, reason): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `markChainNeedsYou: unknown chain ${String(chainId)}`)
    const status = fromChainStatus(chain)
    if (TERMINAL_STATUSES.includes(status)) {
      return fail('chain-terminal', `markChainNeedsYou: chain is ${status}`)
    }
    const wanted = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : NEEDS_YOU_REASON.UNKNOWN
    const at = isObject(options) && typeof options.at === 'string' && options.at !== '' ? options.at : isoNow()
    const already = status === CHAIN_STATUS.NEEDS_YOU && chain.needsYouReason === wanted
    if (already) return { ok: true, changed: false, chain: snapshotChain(chain) }
    chain.status = CHAIN_STATUS.NEEDS_YOU
    chain.needsYouReason = wanted
    chain.needsYouAt = at
    if (isObject(options) && typeof options.note === 'string' && options.note !== '') chain.needsYouNote = options.note
    // 失败族原因不再以 pausedReason=paused 语义保留（保留原值不改写历史；新状态以 status/needsYouReason 为准）。
    if (chain.pausedReason === 'needs_you') delete chain.pausedReason
    chain.updatedAt = at
    return { ok: true, changed: true, chain: snapshotChain(chain) }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}
/**
 * 早期版本 O2：链终态 **installGate 归一到 cancelled**（不再残留 pending）。
 *
 * 根因：0.6.31 stopped 链仍保留 `installGate.state='pending'` ⇒ selfCheck/看板把「安装门待批」当常驻
 * 异常（C-009 残留）。修法：链进 done/stopped 时把 pending gate 标 `cancelled`（保留 request 审计），
 * 清 pausedReason=awaiting-install-approval；只计 running/paused 的 gate 由调用方（watchdog selfCheck）负责。
 *
 * @param {object} chain state.chains[chainId]（原地修改）
 * @param {{at?:string, reason?:string}} [options]
 * @returns {boolean} 是否发生了归一
 */
function clearTerminalInstallGate(chain, options = {}) {
  try {
    if (!isObject(chain) || !isObject(chain.installGate)) return false
    if (chain.installGate.state !== 'pending') return false
    const at = typeof options?.at === 'string' && options.at !== '' ? options.at : isoNow()
    chain.installGate = {
      ...chain.installGate,
      state: 'cancelled',
      cancelledAt: at,
      cancelReason: typeof options?.reason === 'string' && options.reason !== '' ? options.reason : 'chain-terminal',
    }
    if (chain.pausedReason === INSTALL_GATE_REASON) delete chain.pausedReason
    return true
  } catch {
    return false
  }
}

/** 安装门 lite 视图（看板/chain_status 暴露；不塞 request 大对象，只留五要素关键字段）。 */
export function installGateLite(chainOrGate) {
  const gate = isObject(chainOrGate?.installGate) ? chainOrGate.installGate : (isObject(chainOrGate) ? chainOrGate : undefined)
  if (!isObject(gate) || typeof gate.state !== 'string' || gate.state === '') return null
  const request = isObject(gate.request) ? gate.request : {}
  return {
    state: gate.state,
    requestedAt: typeof gate.requestedAt === 'string' ? gate.requestedAt : null,
    ticketId: typeof gate.ticketId === 'string' ? gate.ticketId : null,
    version: typeof request.version === 'string' ? request.version : null,
    packagePath: typeof request.packagePath === 'string' ? request.packagePath : null,
    sha16: typeof request.sha16 === 'string' ? request.sha16 : null,
    // 早期版本：安装请求五要素完整可见（回退件/影响面），面板清单表显示 + 推荐回装。
    rollback: typeof request.rollback === 'string' ? request.rollback.slice(0, 400) : null,
    impact: typeof request.impact === 'string' ? request.impact.slice(0, 800) : null,
    restartNeeded: request.restartNeeded === true,
    clearedAt: typeof gate.clearedAt === 'string' ? gate.clearedAt : null,
    approvedBy: typeof gate.approvedBy === 'string' ? gate.approvedBy : null,
  }
}

/** Default trigger when the caller does not choose one. */
const DEFAULT_BOUNDARY_TRIGGER = 'acceptance-pass'

/**
 * 早期版本 / 0.6.46 环2 B2：
 * 单链计划环数上限（与 `tools-main.js` `LIMITS.chainTasks` 同源，⛔ 不出现第二份口径）。
 * `createChain` 由工具层用同一上限校验；`appendChainTasks` 追加后总环数也不得超过它。
 */
export const CHAIN_TASKS_LIMIT = 20

/**
 * 早期环2：当前环票的「已结算/可映射」判定**单一来源** = `status-normalize#isTicketSettledForChain`
 * （done/needs_you/paused/abandoned；旧 failed 族归一为 needs_you；R2 起旧 stopped 归一为 paused）。
 * 早期版本 / F9-C R1：+abandoned（settled；advanceChain 对其返回 action:'none'，⛔ 不自动续跑）。
 * 口径区分（R4 / T-20261205-656）：`needs_you` 是**工作状态**（非终态）；本函数把**全部** needs_you
 * 当「已结算」（链推进/落 needs_you 的口径），⛔ 不是终态判定；终态等价唯一入口 =
 * `status-normalize#isTerminalEquivalentTicket`（仅 reason ∈ TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS）。
 */

const isoNow = () => new Date().toISOString()
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** A state document that can hold chains/tickets; never throws. */
function ensureState(state) {
  if (!isObject(state)) return undefined
  if (!isObject(state.chains)) state.chains = {}
  if (!isObject(state.tickets)) state.tickets = {}
  if (!isObject(state.counters)) state.counters = { ticket: 0, chain: 0 }
  return state
}

/**
 * Normalize chain task inputs. Strings become `{ title }`; objects are copied.
 * @param {unknown} tasks
 * @returns {Array<object>}
 */
function normalizeTasks(tasks) {
  if (!Array.isArray(tasks)) return []
  const normalized = []
  for (const [index, task] of tasks.entries()) {
    if (typeof task === 'string' && task.trim() !== '') {
      normalized.push({ title: task.trim() })
      continue
    }
    if (isObject(task) && (typeof task.title === 'string' || typeof task.task === 'string')) {
      normalized.push({ ...task, title: String(task.title ?? task.task).trim() || `任务 ${index + 1}` })
    }
  }
  return normalized
}

/** Deep-ish copy of a chain so callers cannot mutate the live state by accident. */
function snapshotChain(chain) {
  return {
    ...chain,
    ...(isObject(chain.plan) ? { plan: { ...chain.plan } } : {}),
    tasks: Array.isArray(chain.tasks) ? chain.tasks.map((task) => ({ ...task })) : [],
    ticketIds: Array.isArray(chain.ticketIds) ? [...chain.ticketIds] : [],
    boundaryCompression: {
      trigger: chain.boundaryCompression?.trigger ?? DEFAULT_BOUNDARY_TRIGGER,
      records: Array.isArray(chain.boundaryCompression?.records)
        ? chain.boundaryCompression.records.map((record) => ({ ...record }))
        : [],
    },
    // 链 followups（符合度「待后续」/执行者 nextSteps 落链）：
    // 旧链缺省 []；快照深拷贝一层，调用方改快照不会污染 state。
    followups: Array.isArray(chain.followups)
      ? chain.followups.map((row) => ({
        ...row,
        ...(isObject(row?.source) ? { source: { ...row.source } } : {}),
      }))
      : [],
    // 早期版本：安装门快照（request 深拷贝一层；旧链无此字段 ⇒ 不带）。
    ...(isObject(chain.installGate)
      ? {
        installGate: {
          ...chain.installGate,
          ...(isObject(chain.installGate.request) ? { request: { ...chain.installGate.request } } : {}),
        },
      }
      : {}),
  }
}

/** Look up a chain without throwing. */
function findChain(state, chainId) {
  if (!isObject(state) || typeof chainId !== 'string' || chainId === '') return undefined
  // 早期版本 / F9-C R1（最小防线）：只认自有键（⛔ `__proto__`/`constructor` 原型键误命中）。
  if (!isObject(state.chains) || !Object.hasOwn(state.chains, chainId)) return undefined
  const chain = state.chains[chainId]
  return isObject(chain) ? chain : undefined
}

/** Resolve a ticket from an object or id without throwing. */
function resolveTicket(state, terminalTicket) {
  if (isObject(terminalTicket) && typeof terminalTicket.id === 'string') {
    const stored = getTicketSafe(state, terminalTicket.id)
    return stored ?? terminalTicket
  }
  if (typeof terminalTicket === 'string') return getTicketSafe(state, terminalTicket)
  return undefined
}

function getTicketSafe(state, id) {
  try {
    const stored = getTicket(state, id)
    if (stored !== undefined && stored !== null) return stored
  } catch {
    /* fall through to the raw state map */
  }
  // 早期版本 / F9-C R1：裸 state map 回退同样只认自有键（原型键不命中）。
  return isObject(state?.tickets) && Object.hasOwn(state.tickets, id) ? state.tickets[id] : undefined
}

/**
 * 早期版本 R5：环票自动附 **SPEC notes**（事故区 R8 票 `notes=[]`；
 * 本区 R3/R4 也靠环总管 `ticket_note` 手工补）——环票创建即把本环 SPEC（标题/任务/交付要求/
 * 用户原文）以 note 行随票落账（**账本审计用**）；D95-3 起执行者派单卡只注入**手写备注**、
 * 跳过 `kind:'spec'`/`auto:true` 的自动注（避免与卡的 `## 任务说明` 重复），运行中注入见
 * `ticket-note-inject.js` 的 N1 hook。
 *
 * 口径：① note 行结构与 `superagent_ticket_note` 一致（`at/text/sessionId`），另加
 * `kind:'spec'`/`auto:true` 供审计区分（不新增 state 顶层键）；② 文本单行化 + ≤`CHAIN_RING_SPEC_MAX`
 * 字符（长文只进 chain.tasks 原文）；③ 空 SPEC（只有标题）也落一行（保证 notes 非空、可断言）。
 */
export const CHAIN_RING_SPEC_NOTE_PREFIX = '【SPEC｜环任务】'
/** SPEC note 文本上限（字符；长任务原文仍在 chain.tasks[i]）。 */
export const CHAIN_RING_SPEC_MAX = 1200

/**
 * 构造环票 SPEC note 行（纯函数；供 createChain/advanceChain 的建票输入与单测共用）。
 * @param {object} chain 链行
 * @param {object} task 归一化任务（normalizeTasks 产出）
 * @param {number} index 0-based 环下标
 * @param {string} [at] 时间戳（缺省 now；单测可注入固定值）
 * @returns {{at:string,text:string,sessionId:'plugin',kind:'spec',auto:true}}
 */
export function buildChainRingSpecNoteOf(chain, task, index, at) {
  const source = isObject(task) ? task : {}
  const chainId = typeof chain?.id === 'string' ? chain.id : '-'
  const total = Array.isArray(chain?.tasks) && chain.tasks.length > 0 ? chain.tasks.length : undefined
  const ring = Number.isInteger(index) && index >= 0 ? index + 1 : 1
  const title = typeof source.title === 'string' && source.title.trim() !== ''
    ? source.title.trim()
    : (typeof source.task === 'string' && source.task.trim() !== '' ? source.task.trim().slice(0, 80) : `任务 ${ring}`)
  const parts = [`${CHAIN_RING_SPEC_NOTE_PREFIX}链 ${chainId} 第 ${ring}/${total ?? '?'} 环｜${title}`]
  const taskText = typeof source.task === 'string' ? source.task.trim() : ''
  if (taskText !== '' && taskText !== title) parts.push(`任务：${taskText}`)
  const deliveryText = typeof source.delivery === 'string' && source.delivery.trim() !== ''
    ? source.delivery.trim()
    : (typeof chain?.delivery === 'string' ? chain.delivery.trim() : '')
  if (deliveryText !== '') parts.push(`交付要求：${deliveryText}`)
  const verbatimText = typeof source.verbatim === 'string' && source.verbatim.trim() !== ''
    ? source.verbatim.trim()
    : (typeof chain?.verbatim === 'string' ? chain.verbatim.trim() : '')
  if (verbatimText !== '') parts.push(`原话/口径：${verbatimText}`)
  const compact = parts.join('｜').replace(/\s+/g, ' ').trim()
  const text = compact.length > CHAIN_RING_SPEC_MAX ? `${compact.slice(0, CHAIN_RING_SPEC_MAX - 1)}…` : compact
  return {
    at: typeof at === 'string' && at !== '' ? at : isoNow(),
    text,
    sessionId: 'plugin',
    kind: 'spec',
    auto: true,
  }
}

/** Build the ticket input for one chain task (route defaults to `executor`). */
function ticketInputFor(chain, task, index) {
  // 早期环 12：票类型继承（task 级显式 > chain 级缺省 > 缺省类A 不写字段）。
  const deliveryClass = normalizeDeliveryClass(task?.deliveryClass) || normalizeDeliveryClass(chain?.deliveryClass)
  // 早期环 T：动工前必读上下文指针（链级 + 环级合并；解析结果随票落账）。
  const chainRefs = Array.isArray(chain?.contextRefs) ? chain.contextRefs : []
  const taskRefs = Array.isArray(task?.contextRefs) ? task.contextRefs : []
  const contextRefs = mergeContextRefs(chainRefs, taskRefs)
  const chainEntries = Array.isArray(chain?.contextRefsResolved) ? chain.contextRefsResolved : []
  const taskEntries = Array.isArray(task?.contextRefsResolved) ? task.contextRefsResolved : []
  // 链  R2：链级优先去重（重钉后新内容胜出、旧快照不进下一环卡；无重叠时逐项不变）。
  const contextRefsResolved = mergeContextRefEntries(chainEntries, taskEntries)
  // 归属树补全 U3-③：环票继承链的 scope 归属（`chain.scopeId` 由建链事务在绑定后回写；
  // 建链前的首环票此时还没有 ⇒ 由调用方补写同一字段）。缺省**不写**（旧形状不变）。
  const chainScopeId = typeof chain?.scopeId === 'string' ? chain.scopeId.trim() : ''
  return {
    title: String(task.title ?? task.task ?? `任务 ${index + 1}`).trim() || `任务 ${index + 1}`,
    verbatim: task.verbatim ?? chain.verbatim ?? '',
    task: task.task ?? '',
    delivery: task.delivery ?? chain.delivery ?? '',
    originSessionId: chain.originSessionId ?? '',
    workspaceRoot: chain.workspaceRoot ?? '',
    route: task.route ?? chain.route ?? 'executor',
    chainId: chain.id,
    ...(chainScopeId !== '' ? { scopeId: chainScopeId } : {}),
    ...(deliveryClass !== '' ? { deliveryClass } : {}),
    ...(contextRefs.length > 0 ? { contextRefs } : {}),
    ...(contextRefsResolved.length > 0 ? { contextRefsResolved } : {}),
    // 早期版本 R5：环票创建即自动附 SPEC notes（不再靠环总管手工 ticket_note 补）。
    notes: [buildChainRingSpecNoteOf(chain, task, index)],
  }
}

/**
 * 归属树补全 U3-④：把建链事务产出的 scope 归属写回链行与首环票。
 * - `chain.scopeId`：链**确实**绑到某 scope（created 或 bound）时写；`skipped`（scope-ambiguous /
 *   no-free-item / target-bound-elsewhere …）⇒ **不写**（⛔ 不伪造归属；链归属保持未知）。
 * - 首环票：`createChain` 内建首票时链还没有 scopeId ⇒ 在此补写同一字段（只补缺失，⛔ 不覆盖）。
 * 纯内存写入（调用方在 `withState` 事务内调用）；幂等（同值重复调用不再写）。
 * @param {object} state 账本（事务内 live）
 * @param {object|null} chain 建链产出的链行
 * @param {object|null} scopeLink `applyChainScopeLinkOf` / `applyExplicitChainScopeLinkOf` 的结果
 * @returns {{written:boolean, scopeId:string, ticketId:string}}
 */
export function applyChainScopeIdOf(state, chain, scopeLink) {
  const none = { written: false, scopeId: '', ticketId: '' }
  if (!isObject(chain) || !isObject(scopeLink) || scopeLink.ok !== true) return none
  const scopeId = typeof scopeLink.scopeId === 'string' ? scopeLink.scopeId.trim() : ''
  if (scopeId === '') return none
  const claimed = scopeLink.created === true || scopeLink.bound === true
  if (!claimed) return none
  let written = false
  if (chain.scopeId !== scopeId) {
    chain.scopeId = scopeId
    written = true
  }
  const ticketId = Array.isArray(chain.ticketIds) && typeof chain.ticketIds[0] === 'string' ? chain.ticketIds[0] : ''
  const ticketRow = ticketId !== '' && isObject(state?.tickets) && Object.hasOwn(state.tickets, ticketId) ? state.tickets[ticketId] : undefined
  if (isObject(ticketRow) && !(typeof ticketRow.scopeId === 'string' && ticketRow.scopeId.trim() !== '')) {
    ticketRow.scopeId = scopeId
    written = true
  }
  return { written, scopeId, ticketId: isObject(ticketRow) ? ticketId : '' }
}

/**
 * 归属树补全 U4：**撤销一次建链的账本写入**（建链事务的强制归属校验失败时调用）。
 * `withState` 的 `{failed}` 分支**不是回滚**（mutate 返回后照样写盘，见 `storage.js#withState`），
 * 而既有零写入拒绝都发生在建链**之前**（不落行）。强制归属把拒绝点挪到了建链**之后**，
 * 所以必须由这里把本次事务已写的链/票/计数器摘掉，才守得住 `ledgerUnchanged:true`。
 * - 只摘 `chain.id` 与其**自己的**环票（⛔ 不动别的链/票）；
 * - `counters.chain/ticket` 回退本次事务递增的量（纯数字，不新建 id 空间）。
 * 纯内存（事务内调用）。
 * @param {object} state 账本（事务内 live）
 * @param {object|null} chain 本次事务建出的链行
 * @returns {{removedTickets:number}}
 */
export function rollbackChainCreationOf(state, chain) {
  const chainId = isObject(chain) && typeof chain.id === 'string' ? chain.id : ''
  if (chainId === '') return { removedTickets: 0 }
  const chains = isObject(state?.chains) && typeof state.chains === 'object' ? state.chains : {}
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const own = Array.isArray(chain.ticketIds) ? chain.ticketIds.filter((id) => typeof id === 'string' && id !== '') : []
  let removedTickets = 0
  for (const ticketId of own) {
    const row = Object.hasOwn(tickets, ticketId) ? tickets[ticketId] : undefined
    // 只摘确实属于本次链的票（`chainId` 对不上 ⇒ 不是它建的，⛔ 不动）。
    if (isObject(row) && row.chainId === chainId) {
      delete tickets[ticketId]
      removedTickets += 1
    }
  }
  delete chains[chainId]
  if (isObject(state.counters)) {
    if (Number.isInteger(state.counters.chain) && state.counters.chain > 0) state.counters.chain -= 1
    state.counters.ticket = Math.max(0, (Number.isInteger(state.counters.ticket) ? state.counters.ticket : 0) - removedTickets)
  }
  return { removedTickets }
}

/**
 * Create one ticket through the tickets seam and return it.
 * Supports both `createTicket(state, input) -> ticket` and `-> {ticket}` shapes.
 * @returns {object | {error: object}}
 */
function createTicketFor(state, chain, task, index) {
  try {
    const created = createTicket(state, ticketInputFor(chain, task, index))
    if (isObject(created) && created.ok === false) return { error: created }
    const ticket = isObject(created?.ticket) ? created.ticket : created
    if (!isObject(ticket) || typeof ticket.id !== 'string' || ticket.id === '') {
      return { error: fail('ticket-create-failed', 'tickets.createTicket returned no ticket id') }
    }
    return ticket
  } catch (error) {
    return { error: fail('ticket-create-failed', error instanceof Error ? error.message : String(error)) }
  }
}

/**
 * Create a chain and its first ticket.
 *
 * @param {object} state mutable state document (call inside storage.withState)
 * @param {object} input
 * @param {string} input.title chain title
 * @param {Array<object|string>} input.tasks non-empty ordered task list
 * @param {string} [input.originSessionId] session that created the chain
 * @param {string} [input.workspaceRoot] project workspace
 * @param {string} [input.route='executor'] default ticket route
 * @param {string} [input.trigger='acceptance-pass'] boundary compression trigger
 * @param {string} [input.managerSessionId] （ENV-16）per-chain 建链绑定的总管会话 id（已由调用方解析成真实 id；
 *   缺省 ⇒ 不写该字段，行为与旧版逐字一致）
 * @param {string} [input.managerName] （ENV-16）与 `managerSessionId` 同传的总管名（仅审计/展示，可空）
 * @returns {{ok:true,chain:object,ticketId:string,ticketIds:string[]} | {ok:false,code:string,message:string}}
 */
export function createChain(state, input = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'createChain(state, input): state must be an object')
    if (!isObject(input)) return fail('invalid-input', 'createChain(state, input): input must be an object')
    const tasks = normalizeTasks(input.tasks)
    if (tasks.length === 0) return fail('no-tasks', 'createChain: input.tasks must contain at least one task')
    const trigger = BOUNDARY_TRIGGERS.includes(input.trigger) ? input.trigger : DEFAULT_BOUNDARY_TRIGGER
    // 早期环 12：链级票类型缺省（显式才写；缺省＝不写 ⇒ 环票按类A）。
    // `verifyOnly:true` 等价类C（★追加 ① 的显式标记口径；Q9 后统一用 deliveryClass 表达）。
    const chainDeliveryClass = normalizeDeliveryClass(input.deliveryClass)
      || (input.verifyOnly === true ? 'C' : '')
    const now = isoNow()
    // ENV-16：per-chain 建链绑定总管 —— 仅在调用方给了**已解析的真实 sessionId** 时才写，
    // 缺省 ⇒ 不写（旧行为逐字不变：per-ticket 等路径不传该参数）。
    const boundManagerSessionId = typeof input.managerSessionId === 'string' ? input.managerSessionId.trim() : ''
    const boundManagerName = typeof input.managerName === 'string' ? input.managerName.trim() : ''
    const chain = {
      id: nextChainId(state),
      title: String(input.title ?? '').trim() || `任务链 ${Object.keys(doc.chains).length + 1}`,
      originSessionId: input.originSessionId ?? '',
      workspaceRoot: input.workspaceRoot ?? '',
      route: input.route ?? 'executor',
      ...(boundManagerSessionId !== '' ? { managerSessionId: boundManagerSessionId } : {}),
      ...(boundManagerSessionId !== '' && boundManagerName !== '' ? { managerName: boundManagerName } : {}),
      ...(chainDeliveryClass !== '' ? { deliveryClass: chainDeliveryClass } : {}),
      // 早期环 T：链级 contextRefs（原始 + 创建时解析结果；
      // 环票按「链级 ∪ 环级」合并继承，任务卡注入解析后绝对路径）。
      ...(Array.isArray(input.contextRefs) && input.contextRefs.length > 0
        ? { contextRefs: input.contextRefs.filter((row) => typeof row === 'string' && row.trim() !== '') }
        : {}),
      ...(Array.isArray(input.contextRefsResolved) && input.contextRefsResolved.length > 0
        ? { contextRefsResolved: input.contextRefsResolved.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row)) }
        : {}),
      verbatim: input.verbatim ?? '',
      delivery: input.delivery ?? '',
      ...(isObject(input.plan) ? { plan: { ...input.plan } } : {}),
      tasks,
      ticketIds: [],
      cursor: 0,
      // 早期环2：链创建即 `queued`；首环票**首次真正派发成功**
      // （`markChainStarted`，index.startWorker worker-started 时调用）才转 `running`。
      // 安装门/hold-next-ring 等原因优先保持/转 paused（⛔ 不先 running 再 pause 造成状态闪跳）。
      status: CHAIN_STATUS.QUEUED,
      boundaryCompression: { trigger, records: [] },
      // 新链 followups 默认空（"链更新重置"口径的一部分）。
      followups: [],
      createdAt: now,
      updatedAt: now,
    }
    const first = createTicketFor(doc, chain, tasks[0], 0)
    if (first.error) return { ...first.error, chainId: chain.id }
    chain.ticketIds.push(first.id)
    doc.chains[chain.id] = chain
    return { ok: true, chain, ticketId: first.id, ticketIds: [...chain.ticketIds] }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期版本 / 0.6.46 环2 B2
 * **末尾追加环**（纯函数，原地改 state）。
 *
 * 语义（与 lazy 建票口径一致，⛔ 不改 cursor/触发语义）：
 *  - 只允许**非终态链**（queued/running/paused/needs_you/awaiting-install-approval 等；终态 done/abandoned 拒绝）；
 *  - `tasks` 追加到 `chain.tasks` 末尾 ⇒ **total 自动派生（tasks.length）**；`cursor`/`ticketIds` **不变**
 *    （追加不预建票）；后续环仍由 `advanceChain` 在上游票 done 时 lazy 建票；
 *  - 空 tasks 拒绝；追加后总环数 > `options.maxTasks`（缺省 `CHAIN_TASKS_LIMIT`）拒绝且**零写入**；
 *  - **非幂等**：同一批 tasks 重复调用就是重复追加（调用方自行防重；审计事件可追）。
 *
 * @param {object} state mutable state document（在 storage.withState 内调用）
 * @param {string} chainId
 * @param {Array<object|string>} tasks `[{title,task,delivery?}]`
 * @param {{maxTasks?:number, at?:string}} [options]
 * @returns {{ok:true,changed:true,chain:object,added:number,total:number,cursor:number,ticketIds:string[]}
 *   | {ok:false,code:string,message:string}}
 */
export function appendChainTasks(state, chainId, tasks, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'appendChainTasks(state, chainId, tasks): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `appendChainTasks: unknown chain ${String(chainId)}`)
    const status = fromChainStatus(chain)
    if (TERMINAL_STATUSES.includes(status)) {
      return fail('chain-terminal', `appendChainTasks: chain is ${status}（终态链不可追加环）`, { status })
    }
    const normalized = normalizeTasks(tasks)
    if (normalized.length === 0) return fail('no-tasks', 'appendChainTasks: tasks must contain at least one task')
    const current = Array.isArray(chain.tasks) ? chain.tasks : []
    const opts = isObject(options) ? options : {}
    const maxTasks = Number.isInteger(opts.maxTasks) && opts.maxTasks > 0 ? opts.maxTasks : CHAIN_TASKS_LIMIT
    const total = current.length + normalized.length
    if (total > maxTasks) {
      return fail('too-many-tasks', `appendChainTasks: chain would have ${total} rings (max ${maxTasks})`, { total, maxTasks })
    }
    const at = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
    chain.tasks = [...current, ...normalized]
    chain.updatedAt = at
    return {
      ok: true,
      changed: true,
      chain: snapshotChain(chain),
      added: normalized.length,
      total: chain.tasks.length,
      cursor: Number.isInteger(chain.cursor) ? chain.cursor : 0,
      ticketIds: Array.isArray(chain.ticketIds) ? [...chain.ticketIds] : [],
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 环票「未动工」判据（票面元数据可同步的唯一条件）：
 * 归一后状态=`queued`、无 `attempts` 记录、无 `workerSessionId`。纯函数、永不抛。
 *
 * @param {object} ticket 原始账本行
 * @returns {{blocked:string}} `''`=未动工可同步；否则为阻塞原因（结构化拒绝文案用）
 */
function ticketMetaSyncStateOf(ticket) {
  if (!isObject(ticket)) return { blocked: 'ticket-missing' }
  const status = fromTicketStatus(ticket.status)
  if (status !== 'queued') return { blocked: `status=${status}` }
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  if (attempts.length > 0) return { blocked: `attempts=${attempts.length}` }
  if (textOf(ticket.workerSessionId) !== '') return { blocked: 'worker-started' }
  return { blocked: '' }
}

/**
 * 早期版本 / 0.6.46 环2 B2：
 * **编辑未开始环**（纯函数，原地改 state）。
 *
 * 边界（⛔ 不改已跑/已动工的历史环；⛔ 不改 cursor/触发语义）：
 *  - 只允许非终态链；
 *  - `index > cursor` 且该环**未建票** ⇒ 只改计划字段；
 *  - 该环**已建票但未动工**（归一后 queued、无 attempts、无 workerSessionId）⇒ 允许改计划并
 *    **同步票面** `title`/`task`/`delivery`/`deliveryClass` + 重建自动 SPEC note（返回 `ticketSync`）；
 *    判据看票是否动工，不看 cursor（当前环票 queued 未派发同样可改）；
 *  - 已动工/终态/needs_you 票、`index < cursor`（历史环）、越界 ⇒ 结构化拒绝且零写入；
 *  - 已建票环**不同步 `contextRefs`**（票面 refs 只在建票时快照）⇒ 拒绝，⛔ 不留下票/环漂移。
 *
 * @param {object} state mutable state document（在 storage.withState 内调用）
 * @param {string} chainId
 * @param {number} index 0-based 环下标（`chain.tasks[index]`）
 * @param {{title?:string,task?:string,delivery?:string,deliveryClass?:string,contextRefs?:string[]}} patch
 * @param {{at?:string}} [options]
 * @returns {{ok:true,changed:true,chain:object,index:number,changedFields:string[],total:number,cursor:number,ticketSync?:{ticketId:string,changedFields:string[]}}
 *   | {ok:false,code:string,message:string}}
 */
export function editChainTask(state, chainId, index, patch, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'editChainTask(state, chainId, index, patch): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `editChainTask: unknown chain ${String(chainId)}`)
    const status = fromChainStatus(chain)
    if (TERMINAL_STATUSES.includes(status)) {
      return fail('chain-terminal', `editChainTask: chain is ${status}（终态链不可改环）`, { status })
    }
    const tasks = Array.isArray(chain.tasks) ? chain.tasks : []
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    if (!Number.isInteger(index) || index < 0 || index >= tasks.length) {
      return fail('chain-task-not-found', `editChainTask: task index ${String(index)} out of range (0..${tasks.length - 1})`)
    }
    if (index < cursor) {
      return fail('chain-task-started', `editChainTask: ring ${index + 1} is current or already started (cursor=${cursor})`)
    }
    const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
    const ticketId = typeof ticketIds[index] === 'string' ? ticketIds[index] : ''
    // 未建票环：沿用旧口径（只有 index>cursor 的计划环可改）。
    // 已建票环：仅未动工票可改并同步票面；已动工/终态 ⇒ 拒绝（当前环统一按 started 报错，其余按 ticketed）。
    let ticket = null
    if (ticketId !== '') {
      ticket = getTicket(doc, ticketId)
      const sync = ticketMetaSyncStateOf(ticket)
      if (sync.blocked !== '') {
        const code = index <= cursor ? 'chain-task-started' : 'chain-task-ticketed'
        return fail(code, `editChainTask: ring ${index + 1} 的票 ${ticketId} 不可同步元数据（${sync.blocked}）；票面保持原样，以任务正文为准`)
      }
    } else if (index <= cursor) {
      return fail('chain-task-started', `editChainTask: ring ${index + 1} is current or already started (cursor=${cursor})`)
    }
    const p = isObject(patch) ? patch : {}
    // 已建票环的 contextRefs 只在建票时快照 ⇒ 不同步（⛔ 不制造票面与环任务漂移）。
    if (ticket !== null && p.contextRefs !== undefined) {
      return fail('chain-task-ticketed', `editChainTask: ring ${index + 1} 已建票（${ticket.id}），contextRefs 不可在票创建后修改；请在下一次建票前调整`)
    }
    const changedFields = []
    const next = { ...(isObject(tasks[index]) ? tasks[index] : {}) }
    for (const key of ['title', 'task', 'delivery']) {
      const value = textOf(p[key])
      if (value === '') continue
      next[key] = value
      changedFields.push(key)
    }
    // 票类型可随未动工票订正（非法值结构化拒绝；建票口径：缺省类A 不写字段）。
    if (p.deliveryClass !== undefined && p.deliveryClass !== null) {
      const deliveryClass = normalizeDeliveryClass(p.deliveryClass)
      if (deliveryClass === '') {
        return fail('invalid-delivery-class', 'editChainTask: deliveryClass 必须是 A|B|C（类A=代码/改文件票，类B=非代码只读票，类C=verifyOnly 只读验证票）')
      }
      next.deliveryClass = deliveryClass
      changedFields.push('deliveryClass')
    }
    // 早期环 T：edit 可替换未开始环的 contextRefs（存在性校验在工具层；
    // 数组 ⇒ 覆盖（[] 清空并删字段）；`contextRefsResolved` 由工具层同步解析结果）。
    if (Array.isArray(p.contextRefs)) {
      const refs = p.contextRefs.filter((row) => typeof row === 'string' && row.trim() !== '')
      if (refs.length > 0) next.contextRefs = refs
      else delete next.contextRefs
      changedFields.push('contextRefs')
    }
    if (Array.isArray(p.contextRefsResolved)) {
      const entries = p.contextRefsResolved.filter((row) => row !== null && typeof row === 'object' && !Array.isArray(row))
      if (entries.length > 0) next.contextRefsResolved = entries
      else delete next.contextRefsResolved
    }
    if (changedFields.length === 0) return fail('no-change', 'editChainTask: patch must contain at least one of title/task/delivery/deliveryClass/contextRefs')
    const opts = isObject(options) ? options : {}
    const at = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
    const nextTasks = tasks.slice()
    nextTasks[index] = next
    chain.tasks = nextTasks
    chain.updatedAt = at
    let ticketSync = null
    if (ticket !== null) {
      // 票面镜像环任务：与建票同口径（title/task/delivery 回退；票类型按显式值写入）。
      const ticketChangedFields = []
      const ticketTitle = String(next.title ?? next.task ?? `任务 ${index + 1}`).trim() || `任务 ${index + 1}`
      if (textOf(ticket.title) !== ticketTitle) {
        ticket.title = ticketTitle
        ticketChangedFields.push('title')
      }
      const ticketTask = typeof next.task === 'string' ? next.task : ''
      if (textOf(ticket.task) !== ticketTask) {
        ticket.task = ticketTask
        ticketChangedFields.push('task')
      }
      const ticketDelivery = textOf(next.delivery) !== '' ? textOf(next.delivery) : textOf(chain.delivery)
      if (textOf(ticket.delivery) !== ticketDelivery) {
        ticket.delivery = ticketDelivery
        ticketChangedFields.push('delivery')
      }
      if (changedFields.includes('deliveryClass')) {
        const deliveryClass = normalizeDeliveryClass(next.deliveryClass)
        if (deliveryClass !== '' && normalizeDeliveryClass(ticket.deliveryClass) !== deliveryClass) {
          ticket.deliveryClass = deliveryClass
          ticketChangedFields.push('deliveryClass')
        }
      }
      // 自动 SPEC note 按新环任务重建（手写备注原样保留、顺序不变）。
      const specNote = buildChainRingSpecNoteOf(chain, next, index, at)
      const existingNotes = Array.isArray(ticket.notes) ? ticket.notes : []
      const previousSpec = existingNotes.find((row) => isObject(row) && row.kind === 'spec' && row.auto === true)
      const keptNotes = existingNotes.filter((row) => !(isObject(row) && row.kind === 'spec' && row.auto === true))
      const notesChanged = !isObject(previousSpec) || previousSpec.text !== specNote.text
      if (ticketChangedFields.length > 0 || notesChanged) {
        ticket.notes = [specNote, ...keptNotes]
        ticket.updatedAt = at
      }
      ticketSync = { ticketId: ticket.id, changedFields: ticketChangedFields }
    }
    return {
      ok: true,
      changed: true,
      chain: snapshotChain(chain),
      index,
      changedFields,
      total: chain.tasks.length,
      cursor,
      ...(ticketSync !== null ? { ticketSync } : {}),
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期环 V：**改链标题**（纯函数，原地改 state；`chain_append(action:"meta")` 用）。
 *
 * 口径：
 *  - 只改元数据字段 `chain.title`（⛔ 不改 tasks/cursor/ticketIds/状态机）；
 *  - 任意状态可改（含终态链：修历史标题残留属元数据订正；是否允许由工具层权限面控制）；
 *  - 幂等：同标题 ⇒ `changed:false`（零写入）；空标题/超长 ⇒ 结构化拒绝。
 *  - 「N 环」一致性校验在工具层（按 tasks.length 比对 ⇒ warn + `chain/title-mismatch` 审计，不阻断改名）。
 *
 * @param {object} state mutable state document（在 storage.withState 内调用）
 * @param {string} chainId
 * @param {string} title 新标题
 * @param {{at?:string, maxTitle?:number}} [options]
 * @returns {{ok:true, changed:boolean, chain:object, title:string, previousTitle:string, total:number, cursor:number}
 *   | {ok:false, code:string, message:string}}
 */
export function updateChainTitle(state, chainId, title, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'updateChainTitle(state, chainId, title): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `updateChainTitle: unknown chain ${String(chainId)}`)
    const opts = isObject(options) ? options : {}
    const maxTitle = Number.isInteger(opts.maxTitle) && opts.maxTitle > 0 ? opts.maxTitle : 200
    const next = typeof title === 'string' ? title.trim() : ''
    if (next === '') return fail('title-required', 'updateChainTitle: title 不能为空')
    if (next.length > maxTitle) return fail('title-too-long', `updateChainTitle: title 过长（${next.length} > ${maxTitle}）`)
    const previousTitle = typeof chain.title === 'string' ? chain.title : ''
    const total = Array.isArray(chain.tasks) ? chain.tasks.length : 0
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    if (previousTitle === next) {
      return { ok: true, changed: false, chain: snapshotChain(chain), title: next, previousTitle, total, cursor }
    }
    chain.title = next
    chain.updatedAt = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
    return { ok: true, changed: true, chain: snapshotChain(chain), title: next, previousTitle, total, cursor }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/** entries 的稳定签名（幂等判定用；只取影响卡片注入/归属的字段）。 */
function contextRefEntrySignature(entry) {
  if (!isObject(entry)) return ''
  const inline = isObject(entry.inline) ? entry.inline : {}
  return JSON.stringify([
    textOf(entry.ref),
    textOf(entry.absolutePath),
    textOf(entry.root),
    Number.isFinite(entry.bytes) ? entry.bytes : null,
    Number.isFinite(entry.lines) ? entry.lines : null,
    textOf(inline.mode),
    typeof entry.content === 'string' ? entry.content : null,
  ])
}

/**
 * 链级 `contextRefs` / `contextRefsResolved` 是否与给定值**完全一致**（纯函数；`chain_append(meta)` 幂等判定用）。
 *
 * 判定口径：refs 列表按顺序逐字比较；entries 逐项按 `contextRefEntrySignature` 比较
 * （`ref/absolutePath/root/bytes/lines/inline.mode/content`）——**refs 不变但文件内容变也算不等**（重钉核心场景）。
 *
 * @param {object} chain 链行（state.chains[id]）
 * @param {string[]} refs 候选 refs
 * @param {object[]} entries 候选解析结果
 * @returns {boolean}
 */
export function chainContextRefsEqual(chain, refs, entries) {
  const currentRefs = Array.isArray(chain?.contextRefs) ? chain.contextRefs.map((row) => textOf(row)) : []
  const nextRefs = Array.isArray(refs) ? refs.map((row) => textOf(row)) : []
  if (JSON.stringify(currentRefs) !== JSON.stringify(nextRefs)) return false
  const currentEntries = Array.isArray(chain?.contextRefsResolved) ? chain.contextRefsResolved : []
  const nextEntries = Array.isArray(entries) ? entries : []
  if (currentEntries.length !== nextEntries.length) return false
  for (let index = 0; index < currentEntries.length; index++) {
    if (contextRefEntrySignature(currentEntries[index]) !== contextRefEntrySignature(nextEntries[index])) return false
  }
  return true
}

/**
 * 链级 contextRefs **重钉**（纯函数，原地改 state；`chain_append(action:"meta", contextRefs)` 用）。
 *
 * 口径（链  R2）：
 *  - 只改链级元数据字段 `chain.contextRefs` / `chain.contextRefsResolved`（⛔ 不碰 tasks/cursor/ticketIds/状态机）；
 *  - 空 refs/entries ⇒ **删字段**（清空语义；下一环卡不再注入链级 refs，环级 refs 不动）；
 *  - 幂等：与现值逐字段相同 ⇒ `changed:false`（零写入，不刷 `updatedAt`）；
 *  - refs 非空但 entries 为空 ⇒ 结构化拒绝（调用方须先解析，⛔ 不落未解析 refs）。
 *
 * @param {object} state mutable state document（在 storage.withState 内调用）
 * @param {string} chainId
 * @param {{refs?:string[], entries?:object[]}} input
 * @param {{at?:string}} [options]
 * @returns {{ok:true, changed:boolean, chain:object, refCount:number, previousRefCount:number,
 *   changedFields:string[], total:number, cursor:number} | {ok:false, code:string, message:string}}
 */
export function updateChainContextRefs(state, chainId, input = {}, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'updateChainContextRefs(state, chainId, input): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `updateChainContextRefs: unknown chain ${String(chainId)}`)
    const i = isObject(input) ? input : {}
    const refs = Array.isArray(i.refs)
      ? i.refs.filter((row) => typeof row === 'string' && row.trim() !== '').map((row) => row.trim())
      : []
    const entries = Array.isArray(i.entries) ? i.entries.filter((row) => isObject(row)) : []
    if (refs.length > 0 && entries.length === 0) {
      return fail('context-refs-unresolved', 'updateChainContextRefs: refs 非空但 entries 为空（须先做存在性解析）')
    }
    const opts = isObject(options) ? options : {}
    const at = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
    const previousRefCount = Array.isArray(chain.contextRefs) ? chain.contextRefs.length : 0
    const total = Array.isArray(chain.tasks) ? chain.tasks.length : 0
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    if (chainContextRefsEqual(chain, refs, entries)) {
      return { ok: true, changed: false, chain: snapshotChain(chain), refCount: refs.length, previousRefCount, changedFields: [], total, cursor }
    }
    if (refs.length > 0) chain.contextRefs = refs
    else delete chain.contextRefs
    if (entries.length > 0) chain.contextRefsResolved = entries
    else delete chain.contextRefsResolved
    chain.updatedAt = at
    return {
      ok: true,
      changed: true,
      chain: snapshotChain(chain),
      refCount: refs.length,
      previousRefCount,
      changedFields: ['contextRefs'],
      total,
      cursor,
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}


/**
 * C5 **链下一次动作钩子**（同步、永不抛、⛔ 改任何返回值）：
 * 1. **开环定锚**：当前环票 ⇒ 回退单元键（权威环号），只写 trace；⛔ 预建空单元目录；
 * 2. **崩溃后惰性收口（计划）**：列出「已终局但仍 open」的单元 ⇒ 交给调用方在**事务外** `await` 收口
 *    （B3 H-13：收口写盘**不参与** `advanceChain` 同步事务 ⇒ 本函数只判定、不写盘）。
 *
 * @param {object} state 账本（只读）
 * @param {object|null} chain 链行
 * @param {string} where 诊断标签（advance / stop）
 * @returns {{anchor:object|null, pending:object[]}}
 */
function revertRingBoundaryOf(state, chain, where) {
  const empty = { anchor: null, pending: [] }
  try {
    const workspace = typeof state?.workspaceRoot === 'string' && state.workspaceRoot !== '' ? state.workspaceRoot : ''
    if (workspace === '' || chain === null || typeof chain !== 'object') return empty
    const anchor = anchorRevertRingSync({ workspace, chain, trace: (line) => trace(line + ' via=chain.' + where) })
    const pending = pendingRevertRingsOf({ workspace, ticketOf: (ticketId) => getTicket(state, ticketId) })
    return { anchor: anchor?.ok === true ? anchor : null, pending: Array.isArray(pending) ? pending : [] }
  } catch (error) {
    try { trace('revert ring boundary failed (' + where + ', fail-soft): ' + String(error)) } catch { /* 诊断失败不影响链 */ }
    return empty
  }
}

/**
 * Decide what to do after the current ticket reached a settled status（早期环2 六态口径，§A.3）。
 *
 * | 当前环票（逻辑态） | 链动作 |
 * |---|---|
 * | `done` | 记录边界压缩 + 下一环（`action:"next"`）或链 done（`action:"done"`）|
 * | `needs_you(reason=review-pending)`（仅旧账本可遇）| 链状态不变、不推进、不落 pause（lead 裁定 7：审阅等待=running；⛔ 不再写 paused(review-pending)）|
 * | `needs_you(reason=其它)` | 链 needs_you(reason 透传)（失败/中断/档案阻塞/worker-lost/unknown/user-question）|
 * | `paused` | 链 paused(pausedReason=票 pauseReason 或 'user')；旧 stopped 票同此分支 |
 *
 * 写路径只写六态（旧 failed/interrupted/blocked_memory 经 status-normalize 归一化为 needs_you）。
 *
 * @param {object} state
 * @param {string} chainId
 * @param {object|string} terminalTicket ticket object or ticket id
 * @returns {{ok:true,action:'next',nextTicketId:string,cursor:number,compression:'boundary',record:object}
 * | {ok:true,action:'done',cursor:number,compression:'boundary',record:object}
 * | {ok:true,action:'pause',reason:string,compression:null,status:string,needsYouReason?:string}
 * | {ok:false,code:string,message:string}}
 */
export function advanceChain(state, chainId, terminalTicket) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'advanceChain(state, chainId, ticket): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `advanceChain: unknown chain ${String(chainId)}`)
    // C5 环边界：开环定锚 + 惰性收口计划（同步、永不抛；写盘由调用方在**事务外**按 pending 完成）。
    revertRingBoundaryOf(state, chain, 'advance')
    const chainStatus = fromChainStatus(chain)
    // R2：旧 stopped 链读归一为 paused ⇒ 走下方 paused 分支（⛔ 不再有 chain-stopped 拒绝码）。
    // 早期版本 / F9-C R1：废弃链＝需求取消终态，⛔ 不因环票迟到 done 而推进/复活。
    if (chainStatus === CHAIN_STATUS.ABANDONED) return fail('chain-abandoned', 'advanceChain: chain is abandoned（废弃终态；误废走 chain_abandon({action:\'restore\'})）')
    // 早期版本：paused 不再"静默 noop"——带上 paused/resumeRequired 与当前票，
    // 让调用方（index.advance）能明确 trace `paused-waiting-review` 并按需自动 resume+重试。
    if (chainStatus === CHAIN_STATUS.PAUSED) {
      const cursorTicketId = Array.isArray(chain.ticketIds) ? chain.ticketIds[chain.cursor] ?? null : null
      return fail('chain-paused', 'advanceChain: chain is paused; resume it first', {
        paused: true,
        resumeRequired: true,
        pausedReason: typeof chain.pausedReason === 'string' && chain.pausedReason !== '' ? chain.pausedReason : null,
        pauseReason: typeof normalizePauseReasonOf(chain) === 'string' ? normalizePauseReasonOf(chain) : null,
        cursor: Number.isInteger(chain.cursor) ? chain.cursor : 0,
        currentTicketId: typeof cursorTicketId === 'string' ? cursorTicketId : null,
      })
    }
    if (chainStatus === CHAIN_STATUS.DONE) {
      // 早期版本 / F9-B R4：已 done 链的绑定项若仍落后（旧账本/归档前补写），同事务补驱动（幂等）。
      const driven = applyChainDrivenItemStatesOf(state, { chainId: chain.id, at: isoNow(), source: 'chain-done' })
      return {
        ok: true,
        action: 'done',
        cursor: chain.cursor,
        compression: null,
        alreadyDone: true,
        status: CHAIN_STATUS.DONE,
        ...(driven.changed.length > 0 ? { scopeItemStates: driven.changed } : {}),
      }
    }
    const currentTicketId = chain.ticketIds?.[chain.cursor]
    const ticket = resolveTicket(doc, terminalTicket)
    if (ticket === undefined) return fail('ticket-not-found', 'advanceChain: terminal ticket not found')
    if (currentTicketId === undefined) return fail('chain-empty', 'advanceChain: chain has no current ticket')
    if (ticket.id !== currentTicketId) {
      return fail('not-current-ticket', `advanceChain: ticket ${ticket.id} is not the current ticket ${currentTicketId}`, {
        expected: currentTicketId,
        got: ticket.id,
      })
    }
    const rawStatus = typeof ticket.status === 'string' ? ticket.status : ''
    const status = fromTicketStatus(rawStatus) // 逻辑态（旧失败族→needs_you；旧 stopped→paused）
    if (!isTicketSettledForChain(ticket)) {
      return fail('ticket-not-terminal', `advanceChain: ticket ${ticket.id} is ${rawStatus || 'unknown'}, not terminal`)
    }
    // 链 needs_you / queued 且当前环票已 done（人工继续/retry 成功、或首环派发后已完成）⇒ 链恢复 running 再推进。
    if ((chainStatus === CHAIN_STATUS.NEEDS_YOU || chainStatus === CHAIN_STATUS.QUEUED) && status === 'done') {
      chain.status = CHAIN_STATUS.RUNNING
      delete chain.needsYouReason
      delete chain.needsYouAt
      if (typeof chain.startedAt !== 'string' || chain.startedAt === '') chain.startedAt = isoNow()
    }
    const now = isoNow()
    if (status === 'done') {
      const record = { afterTicket: ticket.id, at: now, result: 'pending' }
      if (!isObject(chain.boundaryCompression)) chain.boundaryCompression = { trigger: DEFAULT_BOUNDARY_TRIGGER, records: [] }
      if (!Array.isArray(chain.boundaryCompression.records)) chain.boundaryCompression.records = []
      chain.boundaryCompression.records.push(record)
      delete chain.needsYouReason
      delete chain.needsYouAt
      const nextIndex = chain.cursor + 1
      if (nextIndex < chain.tasks.length) {
        const next = createTicketFor(doc, chain, chain.tasks[nextIndex], nextIndex)
        if (next.error) return { ...next.error, chainId: chain.id, afterTicket: ticket.id }
        chain.ticketIds.push(next.id)
        chain.cursor = nextIndex
        chain.updatedAt = now
        return { ok: true, action: 'next', nextTicketId: next.id, cursor: chain.cursor, compression: 'boundary', record, status: CHAIN_STATUS.RUNNING }
      }
      chain.status = CHAIN_STATUS.DONE
      chain.endedAt = now
      // 早期版本 O2：链终态归一 pending installGate ⇒ cancelled（不残留待批）。
      clearTerminalInstallGate(chain, { at: now, reason: 'chain-done' })
      chain.updatedAt = now
      // 早期版本 / F9-B R4：链 done ⇒ 链绑定项 item.state=done（票绑定项由票 transition 驱动，这里不越权）。
      const driven = applyChainDrivenItemStatesOf(state, { chainId: chain.id, at: now, source: 'chain-done' })
      return {
        ok: true,
        action: 'done',
        cursor: chain.cursor,
        compression: 'boundary',
        record,
        status: CHAIN_STATUS.DONE,
        ...(driven.changed.length > 0 ? { scopeItemStates: driven.changed } : {}),
      }
    }
    if (status === 'paused') {
      chain.status = CHAIN_STATUS.PAUSED
      chain.pausedReason = typeof ticket.pauseReason === 'string' && ticket.pauseReason !== '' ? ticket.pauseReason : 'user'
      chain.updatedAt = now
      return { ok: true, action: 'pause', reason: 'ticket-paused', compression: null, status: CHAIN_STATUS.PAUSED }
    }
    if (status === 'abandoned') {
      // 早期版本 / F9-C R1：废弃环票不驱动链推进（⛔ 不续跑下一环、⛔ 不把链改成 needs_you）；链状态保持。
      chain.updatedAt = now
      return { ok: true, action: 'none', reason: 'ticket-abandoned', compression: null, status: chainStatus, ticketStatus: 'abandoned' }
    }
    // needs_you（含旧失败族）：审阅等待（仅为旧账本 needs_you+review.pending 可遇）= 链状态不变、不推进、
    // 不落 pause（lead 裁定 7：新流程审阅等待=running，⛔ 不写 paused(review-pending)）；其它 → 链 needs_you(reason 透传)。
    const ticketView = normalizeTicket(ticket)
    const needsYouReason = typeof ticketView.needsYouReason === 'string' && ticketView.needsYouReason !== ''
      ? ticketView.needsYouReason
      : (isReviewPending(ticketView) ? REVIEW_PENDING_PAUSED_REASON : NEEDS_YOU_REASON.UNKNOWN)
    if (needsYouReason === REVIEW_PENDING_PAUSED_REASON) {
      // lead 裁定 7：审阅等待 = 正常进行（running）；⛔ 不写 paused(reason='review-pending')。
      // 该分支只在「旧账本 needs_you(review=pending) 票」被调用 advance 时走到（新流程审阅等待票=running，
      // 由 index.js 审阅落账分支直接保持链 running）⇒ 链状态保持不变、不推进、不落 pause。
      chain.updatedAt = now
      return { ok: true, action: 'none', reason: REVIEW_PENDING_PAUSED_REASON, compression: null, status: chainStatus, needsYouReason: REVIEW_PENDING_PAUSED_REASON }
    }
    chain.status = CHAIN_STATUS.NEEDS_YOU
    chain.needsYouReason = needsYouReason
    chain.needsYouAt = now
    delete chain.pausedReason
    delete chain.pauseReason
    chain.updatedAt = now
    return { ok: true, action: 'pause', reason: needsYouReason, compression: null, status: CHAIN_STATUS.NEEDS_YOU, needsYouReason }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/** 链视图 pauseReason（早期版本 R7-B2 / R3-F03：单源 = status-normalize#chainPauseReasonOf）。 */
function normalizePauseReasonOf(chain) {
  return chainPauseReasonOf(chain)
}

/**
 * Pause a chain（六态口径：queued/running/needs_you → paused；已 paused 幂等；终态拒绝）。
 *
 * 早期环2：落 `pausedFrom`（暂停前链状态）+ `pausedAt` + `pausedReason`
 * （既有字段，保留设计内原因值）+ `pauseReason`（统一暂停标签：user / 原值）。
 * 早期环3：可选 `options.by/note/at` ⇒ 补
 * `pausedBy/pauseNote`（统一暂停账本字段；旧调用不传 ⇒ 行为不变）。
 * @param {object} state
 * @param {string} chainId
 * @param {string} [reason='user']
 * @param {{by?:string, note?:string, at?:string}} [options]
 * @returns {{ok:true,changed:boolean,chain:object} | {ok:false,code:string,message:string}}
 */
export function pauseChain(state, chainId, reason = 'user', options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'pauseChain(state, chainId): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `pauseChain: unknown chain ${String(chainId)}`)
    const current = fromChainStatus(chain)
    if (current === CHAIN_STATUS.PAUSED) return { ok: true, changed: false, chain: snapshotChain(chain) }
    if (TERMINAL_STATUSES.includes(current)) {
      return fail('chain-terminal', `pauseChain: chain is ${current}, cannot pause`)
    }
    const opts = isObject(options) ? options : {}
    const label = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'user'
    const now = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
    if (typeof chain.pausedFrom !== 'string' || chain.pausedFrom === '') chain.pausedFrom = current
    chain.status = CHAIN_STATUS.PAUSED
    chain.pausedReason = label
    chain.pauseReason = label === 'user' ? 'user' : label
    chain.pausedAt = now
    if (typeof opts.by === 'string' && opts.by !== '') chain.pausedBy = opts.by
    if (typeof opts.note === 'string' && opts.note !== '') chain.pauseNote = opts.note.slice(0, 2000)
    delete chain.needsYouReason
    delete chain.needsYouAt
    chain.updatedAt = now
    return { ok: true, changed: true, chain: snapshotChain(chain) }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * Resume a paused chain（六态口径：按 `pausedFrom` 恢复 queued / running / needs_you）。
 *
 * - 安装门 pending ⇒ 拒绝（不得绕过批准继续；`resumeChainGuarded` 是唯一合法入口）；
 * - 已 running/queued ⇒ 幂等 changed=false；
 * - 已 needs_you ⇒ 不是 paused（需人工继续/retry，R3 统一 resume 处理）⇒ `chain-needs-you`；
 * - 终态 ⇒ `chain-terminal`。
 * @returns {{ok:true,changed:boolean,chain:object} | {ok:false,code:string,message:string}}
 */
export function resumeChain(state, chainId) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'resumeChain(state, chainId): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `resumeChain: unknown chain ${String(chainId)}`)
    // 早期版本：安装门 pending ⇒ 普通 resume 一律拒绝（不得绕过批准继续）。
    // 合法恢复入口＝`resumeChainGuarded(state, chainId, {installApproval})`（先清 gate 再 resume）。
    if (isObject(chain.installGate) && chain.installGate.state === 'pending') {
      return fail('install-approval-required', 'resumeChain: chain is awaiting install approval (awaiting-install-approval); call chain_start with installApproval after the user approves install', {
        installGate: installGateLite(chain),
        chainId: chain.id,
      })
    }
    const current = fromChainStatus(chain)
    if (current === CHAIN_STATUS.RUNNING || current === CHAIN_STATUS.QUEUED) return { ok: true, changed: false, chain: snapshotChain(chain) }
    const legacyPaused = textOf(chain.status) === CHAIN_STATUS.PAUSED
    if (current === CHAIN_STATUS.NEEDS_YOU && !legacyPaused) {
      return fail('chain-needs-you', `resumeChain: chain is needs_you(reason=${String(chain.needsYouReason ?? 'unknown')}); handle the current ticket (retry/continue) instead of plain resume`)
    }
    if (current !== CHAIN_STATUS.PAUSED && !legacyPaused) {
      return fail('chain-terminal', `resumeChain: chain is ${current}, cannot resume`)
    }
    // 兼容旧账本：raw status=paused 且 pausedReason=失败族（读视图归一为 needs_you）⇒ 仍允许普通 resume
    // （旧行被真实操作触达时按 pausedFrom 恢复；⛔ 不改写其它历史字段）。
    const from = typeof chain.pausedFrom === 'string' && chain.pausedFrom !== '' ? chain.pausedFrom : CHAIN_STATUS.RUNNING
    const now = isoNow()
    if (from === CHAIN_STATUS.QUEUED) {
      chain.status = CHAIN_STATUS.QUEUED
    } else if (from === CHAIN_STATUS.NEEDS_YOU) {
      chain.status = CHAIN_STATUS.NEEDS_YOU
      const reason = typeof chain.resumeToReason === 'string' && chain.resumeToReason !== '' ? chain.resumeToReason : NEEDS_YOU_REASON.UNKNOWN
      chain.needsYouReason = reason
      chain.needsYouAt = now
    } else {
      chain.status = CHAIN_STATUS.RUNNING
    }
    delete chain.pausedReason
    delete chain.pauseReason
    delete chain.pausedFrom
    delete chain.pausedAt
    delete chain.pausedBy
    delete chain.pauseNote
    delete chain.pauseOverlay
    delete chain.resumeToReason
    chain.updatedAt = now
    return { ok: true, changed: true, chain: snapshotChain(chain) }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期版本：给链装上「安装审批门」并暂停。
 * 幂等：同一工单同一 pending gate 重复调用 ⇒ changed=false（不重复写时间/请求）。
 *
 * @param {object} state
 * @param {string} chainId
 * @param {{ticketId:string, request:object, at?:string}} input
 * @returns {{ok:true,changed:boolean,chain:object,gate:object} | {ok:false,code:string,message:string}}
 */
export function armInstallGate(state, chainId, input = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'armInstallGate(state, chainId, input): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `armInstallGate: unknown chain ${String(chainId)}`)
    if (isTerminalChainLogicalOf(chain)) {
      return fail('chain-terminal', `armInstallGate: chain is ${fromChainStatus(chain)}`)
    }
    const ticketId = typeof input.ticketId === 'string' ? input.ticketId : ''
    const request = isObject(input.request) ? input.request : undefined
    if (ticketId === '' || request === undefined) return fail('invalid-input', 'armInstallGate: ticketId + request are required')
    const now = typeof input.at === 'string' && input.at !== '' ? input.at : isoNow()
    const existing = isObject(chain.installGate) ? chain.installGate : undefined
    if (existing !== undefined && existing.state === 'pending') {
      // 幂等：同一工单重复 approve 不重复装门（时间/请求保持不变）。
      if (existing.ticketId === ticketId) return { ok: true, changed: false, chain: snapshotChain(chain), gate: { ...existing } }
      return fail('install-gate-busy', `armInstallGate: chain already has a pending install gate for ticket ${String(existing.ticketId)}`)
    }
    chain.installGate = {
      state: 'pending',
      request: { ...request },
      requestedAt: now,
      ticketId,
    }
    const priorStatus = fromChainStatus(chain)
    if (priorStatus === CHAIN_STATUS.RUNNING || priorStatus === CHAIN_STATUS.QUEUED || priorStatus === CHAIN_STATUS.NEEDS_YOU) {
      chain.status = CHAIN_STATUS.PAUSED
      chain.pausedReason = INSTALL_GATE_REASON
      chain.pauseReason = 'install-gate'
      chain.pausedFrom = priorStatus === CHAIN_STATUS.NEEDS_YOU
        ? CHAIN_STATUS.NEEDS_YOU
        : (typeof chain.pausedFrom === 'string' && chain.pausedFrom !== '' ? chain.pausedFrom : CHAIN_STATUS.RUNNING)
      chain.pausedAt = now
      delete chain.needsYouReason
      delete chain.needsYouAt
    } else if (priorStatus === CHAIN_STATUS.PAUSED) {
      chain.pausedReason = INSTALL_GATE_REASON
      chain.pauseReason = 'install-gate'
    }
    chain.updatedAt = now
    return { ok: true, changed: true, chain: snapshotChain(chain), gate: { ...chain.installGate } }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期版本：**带安装审批的链恢复**（工具 `superagent_chain_start` 与看板
 * `chain.start` 共用同一路径）。
 *
 * - gate.state==='pending' 且未给 `installApproval` ⇒ 拒绝（`install-approval-required`），不改状态；
 * - gate.state==='pending' 且给了 `installApproval` ⇒ 清 gate（state='approved' + clearedAt/approvedBy/
 *   approvalNote）+ `resumeChain`（恢复推进）⇒ `gateCleared=true`；
 * - 无 pending gate ⇒ 普通 `resumeChain`；给了 installApproval 但无 gate ⇒ `installApprovalIgnored=true`
 *   （项目未开安装门/已批准过：正常推进不受影响，调用方 trace）。
 *
 * @param {object} state
 * @param {string} chainId
 * @param {{installApproval?:object, by?:string}} [options]
 * @returns {{ok:true,changed:boolean,chain:object,gateCleared:boolean,installGateApplied:boolean,
 *   installApprovalIgnored?:boolean,previousGate?:object,installApproval?:object} | {ok:false,code:string,message:string,...}}
 */
export function resumeChainGuarded(state, chainId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'resumeChainGuarded(state, chainId, options): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `resumeChainGuarded: unknown chain ${String(chainId)}`)
    const opts = isObject(options) ? options : {}
    const approval = isObject(opts.installApproval) ? opts.installApproval : undefined
    const gate = isObject(chain.installGate) ? chain.installGate : undefined
    if (gate !== undefined && gate.state === 'pending') {
      if (approval === undefined) {
        return fail('install-approval-required', 'chain_start: 该链停在 awaiting-install-approval（安装审批门）；用户批准安装+重启后，请带 installApproval 再调用', {
          chainId: chain.id,
          installGate: installGateLite(chain),
        })
      }
      if (fromChainStatus(chain) !== CHAIN_STATUS.PAUSED) {
        return fail('install-gate-bad-state', `resumeChainGuarded: pending install gate on chain ${fromChainStatus(chain)}（期望 paused）`)
      }
      const now = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
      const by = typeof approval.by === 'string' && approval.by !== ''
        ? approval.by
        : (typeof opts.by === 'string' ? opts.by : '')
      const note = typeof approval.note === 'string' ? approval.note.slice(0, 500) : ''
      const previousGate = { ...gate, ...(isObject(gate.request) ? { request: { ...gate.request } } : {}) }
      chain.installGate = {
        ...gate,
        state: 'approved',
        clearedAt: now,
        approvedBy: by,
        ...(note === '' ? {} : { approvalNote: note }),
      }
      const resumed = resumeChain(state, chainId)
      if (resumed.ok === false) {
        // 理论上不会（gate 已清）——保守返回，不静默。
        return resumed
      }
      return {
        ok: true,
        changed: resumed.changed === true,
        chain: snapshotChain(chain),
        gateCleared: true,
        installGateApplied: false,
        previousGate,
        installApproval: { by, note },
      }
    }
    const resumed = resumeChain(state, chainId)
    if (resumed.ok === false) return resumed
    return {
      ...resumed,
      gateCleared: false,
      installGateApplied: false,
      ...(approval === undefined ? {} : { installApprovalIgnored: true }),
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期版本 R5：**链终态派发门禁**判定（纯函数；dispatcher 单漏斗用）。
 *
 * 真机 N3 bug（C-030 停链后 T-124 仍被派发；C-029 停链后 T-126 queued 残留）：`chain_stop` 只置链
 * stopped，dispatcher 的 pause 闸不拦终态链 ⇒ 槽位释放 drain/补派仍会起执行者。本函数给出
 * **唯一判定**（dispatcher `startWorkerInner`/`drainDispatchQueue` 共用）：终态链 ⇒ 拒绝派发；
 * 非终态（queued/running/paused/needs_you）⇒ 放行（paused 另有既有闸，⛔ 不在此重复）。
 * @param {object|undefined} chain 链行（state.chains[id]）
 * @returns {{ok:true,code:null,status:string}|{ok:false,code:'chain-terminal',status:string,message:string}}
 */
export function dispatchChainGateVerdictOf(chain) {
  if (!isObject(chain)) return { ok: true, code: null, status: '' }
  const status = fromChainStatus(chain)
  if (TERMINAL_STATUSES.includes(status)) {
    return {
      ok: false,
      code: 'chain-terminal',
      status,
      message: `链 ${typeof chain.id === 'string' ? chain.id : '?'} 已是终态（${status}）；拒绝派发其环票（N3 停链残留票门禁）`,
    }
  }
  return { ok: true, code: null, status }
}

/**
 * `stopChain` 级联收口集合：{queued, paused, running, needs_you}。
 * R1（T-20261205-629）从 {queued, paused} 扩大 ⇒「链停 ⇒ 环停」名副其实。
 * `done/abandoned` 恒不动（终态不伪造收口）。
 */
const STOP_CHAIN_CASCADE_TICKET_STATUSES = new Set(['queued', 'paused', 'running', 'needs_you'])

/**
 * Stop a chain (from running/needs_you; already paused ⇒ 幂等 no-op).
 *
 * R2（T-20261205-654）：`chain_stop` 保留为 `chain_pause` 的**等价别名**（可恢复，⛔ 不再是终态）；
 * 链落 `paused`（pausedFrom/pausedReason/pauseReason/pausedAt）+ 级联未结算环票 → paused。
 *
 * R8（T-20261205-660，lead 2026-12-05 裁定①）：`reason` 是**审计来源标签**（如 `panel-organize`），
 * ⛔ 不再写进 `pausedReason/pauseReason`（统一 `'user'`，使 `superagent_resume` 与 `chain_pause` 等价）；
 * 标签落既有 `pauseNote`（缺省 `'user'` 不写噪声），⛔ 不再新写 `chain.stoppedReason`（历史行原字段只读保留）。
 *
 * 早期版本 R5：停止链时**级联收口未结算的环票**；真机 C-029 T-126 queued 残留、C-030 停链后
 * T-124 仍被 drain 派发是本级联的起因。R1 起级联集合扩大为
 * `chain.ticketIds` 中逻辑状态 ∈ {queued, paused, running, needs_you} 的票：
 *  - `queued/paused`：从未真正开跑（无 worker）⇒ 直接 paused；
 *  - `running`：停链必须停环（否则 worker 继续改代码、跑完报 review.pending 而链已暂停 ⇒ 僵尸环）。
 *    本函数是**纯内存模块、不断 worker**：worker 会话由工具层 `chain_stop` 在事务提交后对
 *    「原 running/needs_you」级联票复用既有 `ticketStopped` hook 收口
 *    （`apply-wire-5.js` ⇒ `workers.stop(ticket.id)` + `hideWorkerSession`，与 `ticket_stop` 同一路径）；
 *  - `needs_you`：链已暂停、无人再处理这些待人工环，留着只会成为「暂停链下的待人工僵尸环」；
 *    一并 paused，`notes/attempts/result/evidence` 等证据原样保留（⛔ 不删票）；
 *  - `done/abandoned` 不动（终态不伪造收口）；
 *  - **停 ≠ 删**：被级联停的票是 paused（可恢复；恢复走 `superagent_resume`，⛔ 不是 retry）；
 *    ⛔ 不删票、不新增 state 字段/schemaVersion/事件 kind；
 *  - 走 `tickets.transition(..., 'paused', {reason:'chain-stopped'})` 正常写路径（⛔ 不手改 status）；
 *  - 返回既有形状 `cascadedTicketIds` + **只读明细** `cascaded:[{id,from}]`（from=级联前逻辑状态，
 *    供工具层判定是否需要 `ticketStopped` hook；⛔ 不写 state）。
 * @returns {{ok:true,changed:boolean,chain:object,cascadedTicketIds:string[],cascaded:Array<{id:string,from:string}>}
 *   | {ok:false,code:string,message:string}}
 */
export function stopChain(state, chainId, reason = 'user') {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'stopChain(state, chainId): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `stopChain: unknown chain ${String(chainId)}`)
    const current = fromChainStatus(chain)
    if (current === CHAIN_STATUS.ABANDONED) {
      // 已 abandoned ⇒ 废弃终态不可再 stop（⛔ 改写废弃），no-op 返回。
      return { ok: true, changed: false, chain: snapshotChain(chain), cascadedTicketIds: [], cascaded: [] }
    }
    if (current === CHAIN_STATUS.DONE) return fail('chain-done', 'stopChain: chain is already done')
    // R2（T-20261205-654）：`chain_stop` = `chain_pause` 等价别名（可恢复；⛔ 不再产生 stopped 终态）。
    // 已 paused（含旧账本 stopped 读归一）⇒ 幂等 no-op。
    if (current === CHAIN_STATUS.PAUSED) {
      return { ok: true, changed: false, chain: snapshotChain(chain), cascadedTicketIds: [], cascaded: [] }
    }
    const now = isoNow()
    const label = typeof reason === 'string' && reason.trim() !== '' ? reason.trim() : 'user'
    if (typeof chain.pausedFrom !== 'string' || chain.pausedFrom === '') chain.pausedFrom = current
    chain.status = CHAIN_STATUS.PAUSED
    // R8：暂停原因统一 'user'（stop 与 pause 等价 ⇒ superagent_resume 可恢复；⛔ 审计标签不占暂停原因）。
    chain.pausedReason = 'user'
    chain.pauseReason = 'user'
    chain.pausedAt = now
    // 审计来源标签落既有 pauseNote（缺省 'user' 不写噪声）；⛔ 不写 pausedReason/pauseReason、
    // ⛔ 不再新写 chain.stoppedReason（旧账本历史字段原样保留、只读可回捞）。
    if (label !== 'user') chain.pauseNote = label.slice(0, 2000)
    // 早期版本 R5 N3（R1 扩大）：级联收口未结算环票（queued/paused/running/needs_you ⇒ **paused**；
    // done/abandoned 不动）。running/needs_you 的 worker 由工具层 `ticketStopped` hook 收口
    // （chain.js 纯内存、不断 worker；queued/paused 从未起过 worker）。
    const cascadedTicketIds = []
    const cascaded = []
    for (const ticketId of Array.isArray(chain.ticketIds) ? chain.ticketIds : []) {
      const ticket = getTicketSafe(doc, ticketId)
      if (!isObject(ticket)) continue
      const ticketStatus = fromTicketStatus(ticket.status)
      if (!STOP_CHAIN_CASCADE_TICKET_STATUSES.has(ticketStatus)) continue
      const moved = transition(doc, ticket, 'paused', { reason: 'chain-stopped' })
      if (moved.ok !== true) continue
      cascadedTicketIds.push(ticket.id)
      cascaded.push({ id: ticket.id, from: ticketStatus })
    }
    chain.updatedAt = now
    // C5 环边界：链被停 ⇒ 开环定锚 + 惰性收口计划（同步、永不抛；⛔ 改 stopChain 返回）。
    revertRingBoundaryOf(state, chain, 'stop')
    // 早期版本 / F9-B R4：链 paused ⇒ 链绑定项保持 running（可恢复 ≠ abandoned）；v2 才写、幂等。
    const driven = applyChainDrivenItemStatesOf(state, { chainId: chain.id, at: now, source: 'chain-paused' })
    return {
      ok: true,
      changed: true,
      chain: snapshotChain(chain),
      cascadedTicketIds,
      cascaded,
      ...(driven.changed.length > 0 ? { scopeItemStates: driven.changed } : {}),
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期版本 / F9-C R1：
 * **显式废弃链**（abandoned＝需求取消/放弃，⛔ 失败/完成；仅 lead 明话后由 `superagent_chain_abandon` 调用）。
 *
 * 口径（纯内存；审核门/事件在工具层；⛔ 物理删除票/链/证据）：
 *  - `done` 不可废弃（只能归档隐藏）；已 abandoned ⇒ 幂等 changed=false；
 *  - 在飞 `running` 环票 ⇒ **拒绝**（`chain-has-running-tickets`；⛔ 本函数不在飞断 worker ⇒ 先 ticket_stop）；
 *  - 未终态环票（queued/paused/needs_you）且 `cascade!==true` ⇒ 拒绝（`chain-has-active-tickets`；级联默认**不**自动）；
 *  - `cascade:true` ⇒ 这些环票经 `tickets.transition(...,'abandoned')` 级联（⛔ 手改 status），
 * 并标 `abandonedFromChainId` 供 restore 识别「因本链被级联」；
 *  - 链落 `abandonedFrom/At/By/Reason` + `endedAt`；清暂停/needs_you/安装门 pending；链绑定项按既有驱动写（running）。
 *  - 幂等：目标同态 ⇒ changed=false。
 * @param {object} state
 * @param {string} chainId
 * @param {{cascade?:boolean, reason?:string, by?:string, at?:string}} [options]
 * @returns {{ok:true,changed:boolean,chain:object,from:string,to:string,cascadedTicketIds:string[]}
 *   | {ok:false,code:string,message:string,[k:string]:any}}
 */
export function abandonChain(state, chainId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'abandonChain(state, chainId): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `abandonChain: unknown chain ${String(chainId)}`)
    const opts = isObject(options) ? options : {}
    const current = fromChainStatus(chain)
    if (current === CHAIN_STATUS.ABANDONED) {
      return { ok: true, changed: false, chain: snapshotChain(chain), from: current, to: CHAIN_STATUS.ABANDONED, cascadedTicketIds: [], alreadyAbandoned: true }
    }
    if (current === CHAIN_STATUS.DONE) {
      return fail('chain-done', 'abandonChain: chain is already done（done 不可废弃，只能归档隐藏）', { chainId: chain.id, status: current })
    }
    const now = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
    const by = typeof opts.by === 'string' ? opts.by : ''
    const reason = typeof opts.reason === 'string' ? opts.reason : ''
    const tickets = (Array.isArray(chain.ticketIds) ? chain.ticketIds : [])
      .map((id) => getTicketSafe(doc, id))
      .filter((ticket) => isObject(ticket))
    const running = tickets.filter((ticket) => fromTicketStatus(ticket.status) === CHAIN_STATUS.RUNNING)
    if (running.length > 0) {
      return fail('chain-has-running-tickets', `abandonChain: 链 ${chain.id} 有在飞环票 ${running.map((ticket) => ticket.id).join(',')}（running）⇒ ⛔ 先 superagent_ticket_stop（停止执行者）再废弃；本工具不在飞断 worker`, {
        chainId: chain.id,
        ticketIds: running.map((ticket) => ticket.id),
        guidance: '先 ticket_stop 在飞环票（等落定），再重试 chain_abandon；或等本环报告落定后再废弃',
      })
    }
    const cascade = opts.cascade === true
    const nonTerminal = tickets.filter((ticket) => ['queued', 'paused', 'needs_you'].includes(fromTicketStatus(ticket.status)))
    if (nonTerminal.length > 0 && cascade !== true) {
      return fail('chain-has-active-tickets', `abandonChain: 链 ${chain.id} 有未终态环票 ${nonTerminal.map((ticket) => ticket.id).join(',')}（queued/paused/needs_you）⇒ 级联默认不自动：传 cascade:true 一并废弃（显式参数，⛔ 默认不收口）`, {
        chainId: chain.id,
        ticketIds: nonTerminal.map((ticket) => ticket.id),
        cascadeRequired: true,
        guidance: '传 cascade:true 一并废弃这些未终态环票（在飞 running 仍须先 stop）',
      })
    }
    const cascadedTicketIds = []
    if (cascade) {
      for (const ticket of nonTerminal) {
        const moved = transition(doc, ticket, CHAIN_STATUS.ABANDONED, {
          reason: reason === '' ? 'chain-abandoned' : reason,
          abandonedBy: by,
          abandonedFromChainId: chain.id,
          endedAt: now,
        })
        if (moved.ok !== true) {
          return fail('chain-cascade-failed', `abandonChain: 级联废弃环票 ${ticket.id} 失败（${moved.code}）⇒ 未写链状态`, { chainId: chain.id, ticketId: ticket.id, cause: moved.code })
        }
        ticket.abandonedFromChainId = chain.id
        cascadedTicketIds.push(ticket.id)
      }
    }
    chain.abandonedFrom = current
    chain.abandonedAt = now
    if (by !== '') chain.abandonedBy = by
    if (reason !== '') chain.abandonReason = reason.slice(0, 2000)
    chain.status = CHAIN_STATUS.ABANDONED
    chain.endedAt = now
    chain.updatedAt = now
    delete chain.pausedReason
    delete chain.pauseReason
    delete chain.pausedFrom
    delete chain.pausedAt
    delete chain.pausedBy
    delete chain.pauseNote
    delete chain.pauseOverlay
    delete chain.resumeToReason
    delete chain.needsYouReason
    delete chain.needsYouAt
    clearTerminalInstallGate(chain, { at: now, reason: 'chain-abandoned' })
    // 早期版本 / F9-B R4 驱动：链 abandoned ⇒ 链绑定项 running（可恢复/需求取消都不写 item.abandoned；
    // 显式 item 废弃属 scope_abandon，⛔ 本函数不越权写）。
    const driven = applyChainDrivenItemStatesOf(state, { chainId: chain.id, at: now, source: 'chain-abandoned' })
    return {
      ok: true,
      changed: true,
      chain: snapshotChain(chain),
      from: current,
      to: CHAIN_STATUS.ABANDONED,
      cascadedTicketIds,
      ...(driven.changed.length > 0 ? { scopeItemStates: driven.changed } : {}),
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期版本 / F9-C R1：**误废恢复链**（abandoned → 原逻辑状态）。⛔ 不是 resume；⛔ 物理删除。
 *
 * 目标＝`chain.abandonedFrom`（queued/running/paused/needs_you/stopped）：
 *  - `running` 不凭空造回（无在飞快照）⇒ 恢复为 `queued`（由 chain_start/dispatch 续跑）；
 *  - `paused` ⇒ paused(reason=user)；`needs_you` ⇒ needs_you(unknown)；
 *  - 其余/缺失 ⇒ `queued`。
 * 被本链级联废弃的环票**不自动恢复**（⛔ 级联默认不自动）：返回 `abandonedTicketIds` 供 lead 逐票 restore。
 * @param {object} state
 * @param {string} chainId
 * @param {{by?:string, at?:string, reason?:string}} [options]
 * @returns {{ok:true,changed:true,chain:object,from:string,to:string,preferred:string|null,abandonedTicketIds:string[]}
 *   | {ok:false,code:string,message:string}}
 */
export function restoreChain(state, chainId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'restoreChain(state, chainId): state must be an object')
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `restoreChain: unknown chain ${String(chainId)}`)
    const current = fromChainStatus(chain)
    if (current !== CHAIN_STATUS.ABANDONED) {
      return fail('chain-not-abandoned', `restoreChain: chain ${chain.id} is ${current}（仅 abandoned 可恢复）`)
    }
    const opts = isObject(options) ? options : {}
    const now = typeof opts.at === 'string' && opts.at !== '' ? opts.at : isoNow()
    const preferred = textOf(chain.abandonedFrom)
    // R2：旧 abandonedFrom='stopped' 归一为 paused（可恢复停止），⛔ 不再恢复成已删状态。
    const preferredLogical = preferred === 'stopped' ? CHAIN_STATUS.PAUSED : preferred
    const target = preferredLogical === CHAIN_STATUS.PAUSED
      ? CHAIN_STATUS.PAUSED
      : (preferredLogical === CHAIN_STATUS.NEEDS_YOU ? CHAIN_STATUS.NEEDS_YOU : CHAIN_STATUS.QUEUED)
    chain.status = target
    delete chain.abandonedFrom
    delete chain.abandonedAt
    delete chain.abandonedBy
    delete chain.abandonReason
    delete chain.stoppedReason
    if (target === CHAIN_STATUS.QUEUED) {
      delete chain.needsYouReason
      delete chain.needsYouAt
      delete chain.pausedReason
      delete chain.pauseReason
      delete chain.pausedFrom
      delete chain.pausedAt
      delete chain.pausedBy
      delete chain.resumeToReason
      delete chain.endedAt
    } else if (target === CHAIN_STATUS.PAUSED) {
      chain.pausedReason = 'user'
      chain.pauseReason = 'user'
      chain.pausedFrom = 'running'
      chain.pausedAt = now
      delete chain.needsYouReason
      delete chain.needsYouAt
      delete chain.endedAt
    } else if (target === CHAIN_STATUS.NEEDS_YOU) {
      chain.needsYouReason = NEEDS_YOU_REASON.UNKNOWN
      chain.needsYouAt = now
      delete chain.pausedReason
      delete chain.pauseReason
      delete chain.endedAt
    } else {
      chain.stoppedReason = 'restored-from-abandoned'
      if (typeof chain.endedAt !== 'string' || chain.endedAt === '') chain.endedAt = now
    }
    chain.restoredAt = now
    if (typeof opts.by === 'string' && opts.by !== '') chain.restoredBy = opts.by
    if (typeof opts.reason === 'string' && opts.reason !== '') chain.restoreReason = opts.reason.slice(0, 500)
    chain.updatedAt = now
    const driven = applyChainDrivenItemStatesOf(state, { chainId: chain.id, at: now, source: 'chain-restored' })
    const abandonedTicketIds = (Array.isArray(chain.ticketIds) ? chain.ticketIds : [])
      .map((id) => getTicketSafe(doc, id))
      .filter((ticket) => isObject(ticket) && fromTicketStatus(ticket.status) === CHAIN_STATUS.ABANDONED)
      .map((ticket) => ticket.id)
    return {
      ok: true,
      changed: true,
      chain: snapshotChain(chain),
      from: CHAIN_STATUS.ABANDONED,
      to: target,
      preferred: preferred === '' ? null : preferred,
      abandonedTicketIds,
      ...(driven.changed.length > 0 ? { scopeItemStates: driven.changed } : {}),
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * Read chain state. Without `chainId`, returns all chains plus status counts.
 * With `chainId`, returns the chain snapshot plus its current ticket/progress.
 *
 * @param {object} state
 * @param {string} [chainId]
 * @returns {{ok:true,...} | {ok:false,code:string,message:string}}
 */
export function chainStatus(state, chainId) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'chainStatus(state, chainId?): state must be an object')
    if (chainId === undefined || chainId === null || chainId === '') {
      // 早期环2：状态计数（旧值经 status-normalize 归一化后计）；早期版本 / F9-C R1：+abandoned。
      const chains = Object.values(doc.chains).filter(isObject).map(snapshotChain)
      // R2：六态计数（stopped 已删除；旧账本 stopped 经 fromChainStatus 计入 paused）。
      const counts = { queued: 0, running: 0, paused: 0, needs_you: 0, done: 0, abandoned: 0 }
      for (const chain of chains) {
        const status = fromChainStatus(chain)
        if (status in counts) counts[status] += 1
      }
      return { ok: true, chains, counts, total: chains.length }
    }
    const chain = findChain(doc, chainId)
    if (chain === undefined) return fail('chain-not-found', `chainStatus: unknown chain ${String(chainId)}`)
    const currentTicketId = chain.ticketIds?.[chain.cursor] ?? null
    const currentTicket = currentTicketId === null ? null : getTicketSafe(doc, currentTicketId) ?? null
    const total = Array.isArray(chain.tasks) ? chain.tasks.length : 0
    return {
      ok: true,
      chain: snapshotChain(chain),
      currentTicketId,
      currentTicket,
      // 已声明环总数（= 建链时 `chain.tasks` 的条数；lazy 建票下 `ticketIds` 只到当前环，故不能取它）。
      // R2 口径：⛔ 不是未来预估、也⛔ 不是「已开环数」——它是链上已登记的执行单元总数；`plannedRingTotalOf` 兜底旧链。
      plannedTotal: plannedRingTotalOf(chain) ?? total,
      progress: {
        cursor: chain.cursor,
        total,
        remaining: Math.max(0, total - chain.cursor),
        boundaryCompressions: Array.isArray(chain.boundaryCompression?.records) ? chain.boundaryCompression.records.length : 0,
      },
      // 链 followups 的只读视图（≤50 条）+ 计数摘要；
      // 工具层 `superagent_chain_status` 直接透出（不新增 list 工具，防止工具面继续膨胀）。
      followups: listFollowups(chain, { limit: 50 }),
      followupsSummary: summarizeFollowups(chain),
    }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}
