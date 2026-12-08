// plugin/host/tools/views.js — 工单/链只读视图投影（ticketSummary/compactTicketListRow/chainSummary/...）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （576–895），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { DEFAULT_TICKET_STATUS, fail } from './args.js'
import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import { fromChainStatus, normalizeChain, normalizeTicket } from '../status-normalize.js'
import * as followups from '../chain-followups.js'
import { perChainManagerNameOf, ringManagerOf } from '../manager-rotation.js'
import { AVOID_ARCHIVED_MANAGER_NAME_NOTE, buildManagerMissingActions } from '../manager-naming.js'
import * as managers from '../managers.js'

/** Ticket status set from tickets.js (tolerant to array/object export shapes). */
function ticketStatusValues() {  const raw = tickets?.TICKET_STATUS
  if (Array.isArray(raw) && raw.every((value) => typeof value === 'string')) return [...raw]
  if (raw !== null && typeof raw === 'object') {
    const values = Object.values(raw).filter((value) => typeof value === 'string')
    if (values.length > 0) return values
  }
  return [...DEFAULT_TICKET_STATUS]
}

// ---------------------------------------------------------------------------
// tolerant access to the parallel teammates' pure modules
// ---------------------------------------------------------------------------

/** Find a function export under any of the accepted names. */
function apiOf(namespace, names) {
  for (const name of names) {
    const member = namespace?.[name]
    if (typeof member === 'function') return member
  }
  fail(
    'superagent/missing-api',
    `tickets/chain module is missing ${names.join('/')}; the M1 parallel modules must export the docs/M1-接口约定.md contract`,
  )
}

/** Unwrap a ticket operation result (`{ok,ticket}` | ticket | `{ok:false,code,message}`). */
function asTicket(result) {
  if (result !== null && typeof result === 'object') {
    if (result.ok === false) fail(result.code ?? 'superagent/ticket-failed', result.message ?? 'ticket operation failed')
    if (result.ticket !== null && typeof result.ticket === 'object') return result.ticket
    if (typeof result.id === 'string' && result.status !== undefined) return result
    if (result.ok === true && typeof result.id === 'string') return result
  }
  fail('superagent/bad-result', 'tickets.js returned an unrecognizable result')
}

/** Get a ticket or throw the model-readable not-found failure. */
function requireTicket(state, id) {
  const get = apiOf(tickets, ['getTicket', 'get'])
  const ticket = get(state, id)
  if (ticket === null || typeof ticket !== 'object') fail('superagent/not-found', `ticket ${id} not found`)
  return ticket
}

/** Unwrap a chain operation result (`{ok,chain}` | chain | `{ok:false,...}` | action result). */
function asChainResult(result, { action = false } = {}) {
  if (result !== null && typeof result === 'object') {
    if (result.ok === false) fail(result.code ?? 'superagent/chain-failed', result.message ?? 'chain operation failed')
    if (!action) {
      if (result.chain !== null && typeof result.chain === 'object') return result.chain
      if (typeof result.id === 'string') return result
    }
    return result
  }
  fail('superagent/bad-result', 'chain.js returned an unrecognizable result')
}

/** Ticket summary for list rows (keeps the tool result small；早期环2 六态视图). */
function ticketSummary(ticket) {
  if (ticket === null || typeof ticket !== 'object') return null
  const view = normalizeTicket(ticket)
  // 早期版本 A6/7 C1：queued/running 的上一 attempt 残留摘要
  // 不投影为当前结果（数据层单一来源 = tickets.js#isStaleResult）；残留行标 resultSummaryStale。
  const resultSummaryStale = tickets.isStaleResult(view) === true
  return {
    id: view.id,
    title: view.title,
    status: view.status,
    ...(view.status === 'needs_you' ? { needsYouReason: view.needsYouReason } : {}),
    ...(typeof view.legacyStatus === 'string' ? { legacyStatus: view.legacyStatus } : {}),
    route: view.route,
    // 环 10：票类型回显（缺省不出现该键 ⇒ 旧返回体形状不变）。
    ...(typeof view.deliveryClass === 'string' && view.deliveryClass !== '' ? { deliveryClass: view.deliveryClass } : {}),
    originSessionId: view.originSessionId ?? null,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
    endedAt: view.endedAt ?? null,
    resultSummary: resultSummaryStale ? null : (typeof view.result?.summary === 'string' ? view.result.summary : null),
    ...(resultSummaryStale ? { resultSummaryStale: true } : {}),
  }
}

/**
 * 早期版本 R2 B4：`ticket_list(compact:true)` 的有效载荷上限说明。
 * ⛔ 只读投影，不改账本/不写 state；完整字段用 `superagent_ticket_show`。
 */
export const TICKET_LIST_COMPACT_LIMITS = Object.freeze({
  resultSummaryChars: 120,
  evidenceCount: 'array-length',
  note: 'compact 行投影：{id,title,status,route,chainId,updatedAt,resultSummary≤120,evidenceCount}；完整字段/证据指针用 superagent_ticket_show（缺省 compact 缺省 ⇒ 返回体与旧版逐字节一致）',
})

/** compact 行投影（有界；缺证据不为 null；resultSummary ≤120 字符）。 */
function compactTicketListRow(ticket) {
  if (ticket === null || typeof ticket !== 'object') return null
  const view = normalizeTicket(ticket)
  const resultSummaryStale = tickets.isStaleResult(view) === true
  const rawSummary = resultSummaryStale ? '' : (typeof view.result?.summary === 'string' ? view.result.summary : '')
  const resultSummary = rawSummary === ''
    ? null
    : (rawSummary.length > TICKET_LIST_COMPACT_LIMITS.resultSummaryChars
      ? `${rawSummary.slice(0, TICKET_LIST_COMPACT_LIMITS.resultSummaryChars - 1)}…`
      : rawSummary)
  return {
    id: view.id,
    title: view.title,
    status: view.status,
    route: view.route,
    chainId: view.chainId ?? null,
    updatedAt: view.updatedAt,
    resultSummary,
    evidenceCount: Array.isArray(view.evidence) ? view.evidence.length : 0,
  }
}

// A4（交接修复 R2）：chain_status 分列
// planner（链创建总管 / originSessionId）与 ring（当前环总管），保留 managerSessionId 兼容。
// 纯只读投影（⛔ 不改链/registry/chainSummary——后者被 14 处返回体复用）。
//  - plannerManagerSessionId：仅当 originSessionId 命中 state.managers 已注册行才给值（lead 裁定 Q3），否则 null；
//    originSessionId 原值另给，保留追溯。
//  - ringManagerSessionId：per-ticket（含建链待注册窗口 `chain.managersPending`）⇒ 当前环（cursor+1）
//    **未注册/已归档 ⇒ null**（⛔ 不回退上一环/planner）；single（无 chain.managers[] 行且无 pending 标记）⇒ managerSessionId。
//  - managerSessionId：旧字段原样保留（compact 原有；全量补上）。
const chainFieldTextOf = (value) => (typeof value === 'string' ? value : '')
/** 纯对象判定（null/数组不算；A4 per-ticket pending 标记用）。 */
const isObjectRowOf = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

export function chainManagerSplitOf(chain, state) {
  const chainObject = chain !== null && typeof chain === 'object' ? chain : undefined
  // mode/ringNo 手算 = manager-rotation.js#managerRingsSummaryOf 同源口径（⛔ 不新增 import）。
  // per-ticket 判据必须含**建链待注册窗口**：per-ticket.js#onChainCreated 写 `managers:[] + managersPending`，
  // 此时链 `managerSessionId`=排链总管（index.js:19016 `live.managerSessionId = originSessionId`）——只看
  // managers.length 会误判 single ⇒ ringManagerSessionId 回退 planner（A4 反例⑤）。pending 标记清掉后由 managers[] 行判定。
  const managersPending = isObjectRowOf(chainObject?.managersPending)
  const mode = (managersPending || (Array.isArray(chainObject?.managers) && chainObject.managers.length > 0)) ? 'per-ticket' : 'single'
  const cursor = Number.isInteger(chainObject?.cursor) ? chainObject.cursor : 0
  const ringRow = mode === 'per-ticket' ? ringManagerOf(chainObject, cursor + 1) : undefined
  const plannerId = chainFieldTextOf(chainObject?.originSessionId)
  const plannerRow = plannerId !== '' && state !== null && typeof state === 'object' && Array.isArray(state.managers)
    ? state.managers.find((row) => row !== null && typeof row === 'object' && chainFieldTextOf(row.sessionId) === plannerId)
    : undefined
  const plannerName = plannerRow !== undefined && chainFieldTextOf(plannerRow.name) !== '' ? chainFieldTextOf(plannerRow.name) : null
  return {
    plannerManagerSessionId: plannerRow !== undefined ? plannerId : null,
    originSessionId: plannerId !== '' ? plannerId : null,
    plannerManagerName: plannerName,
    // 只认「当前环」：per-ticket 未注册（undefined）/当前环已归档（archivedAt 非空）⇒ null。
    ringManagerSessionId: mode === 'per-ticket'
      ? (ringRow !== undefined && chainFieldTextOf(ringRow.archivedAt) === '' ? (chainFieldTextOf(ringRow.sessionId) || null) : null)
      : (chainFieldTextOf(chainObject?.managerSessionId) || null),
    managerSessionId: chainFieldTextOf(chainObject?.managerSessionId) || null,
  }
}

/** Chain summary for list/status rows. */
function chainSummary(chain) {
  if (chain === null || typeof chain !== 'object') return null
  const tasks = Array.isArray(chain.tasks) ? chain.tasks : []
  const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
  const current = tasks[cursor] ?? null
  const plan = chain.plan !== null && typeof chain.plan === 'object'
    ? {
      file: chain.plan.file ?? null,
      mode: chain.plan.mode ?? null,
      totalSteps: chain.plan.totalSteps ?? tasks.length,
      hash: chain.plan.hash ?? null,
    }
    : null
  return {
    id: chain.id,
    title: chain.title,
    status: fromChainStatus(chain),
    // 环 10：链级票类型回显（缺省不出现该键 ⇒ 旧返回体形状不变）。
    ...(typeof chain.deliveryClass === 'string' && chain.deliveryClass !== '' ? { deliveryClass: chain.deliveryClass } : {}),
    // 归属树补全 U5：链所属 scope（反查用；旧链无该字段 ⇒ **不出现该键**，旧返回体形状逐字不变）。
    // 权威仍是 scope item 的 `chainId`（`chain.scopeId` 是建链时刻的快照）。
    ...(typeof chain.scopeId === 'string' && chain.scopeId !== '' ? { scopeId: chain.scopeId } : {}),
    ...(fromChainStatus(chain) === 'needs_you' ? { needsYouReason: chain.needsYouReason ?? 'unknown' } : {}),
    ...(fromChainStatus(chain) === 'paused' ? { pauseReason: normalizeChain(chain).pauseReason ?? null } : {}),
    cursor: chain.cursor,
    // 早期环4（R3 附注①）：ticketCount = **计划环数**（lazy 建票时 ticketIds 只到当前环；进度显示用计划环数）。
    ticketCount: Math.max(Array.isArray(chain.ticketIds) ? chain.ticketIds.length : 0, tasks.length),
    ticketIds: Array.isArray(chain.ticketIds) ? chain.ticketIds : [],
    plan,
    currentStep: current === null
      ? null
      : {
        index: cursor + 1,
        total: tasks.length,
        title: current.title ?? null,
        source: current.source !== null && typeof current.source === 'object' ? { ...current.source } : null,
      },
    // 链 followups 计数（chain_create/start/pause/stop/status 返回都带；
    // 明细走 superagent_chain_status 的 followups）。
    followups: followups.summarizeFollowups(chain),
    // 早期版本：安装门 lite（state/requestedAt/ticketId/version/sha16/批准人；
    // 不塞 request 大对象；无 gate ⇒ null）。
    installGate: typeof chains.installGateLite === 'function' ? chains.installGateLite(chain) : null,
    updatedAt: chain.updatedAt,
  }
}

// ---------------------------------------------------------------------------
// ticket tools
// ---------------------------------------------------------------------------

/**
 * 早期版本 C6：`ticket_create` 的 next 文案**动态化**。
 *
 * 旧实现硬编码：route=manager 恒返回 `delivered to the Team teammate "manager"`（与显式 manager 参数
 * 无关、queued 时也谎称已投递）；route=executor 恒返回"会立即起执行者会话"（并发 deferred/失败也这么说）。
 * 现在按**真实账本状态**（ticket.status/queuedReason/managerName/workerSessionId，必要时结合 hook 结果）生成。
 *
 * @param {{route?:string, ticket?:object, hookResult?:object, managerName?:string}} input
 * @returns {string}
 */
export function describeTicketCreateNext(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const route = typeof i.route === 'string' ? i.route : 'executor'
  const ticket = i.ticket !== null && typeof i.ticket === 'object' ? i.ticket : {}
  const hook = i.hookResult !== null && typeof i.hookResult === 'object' ? i.hookResult : undefined
  const ticketId = typeof ticket.id === 'string' ? ticket.id : '?'
  const status = typeof ticket.status === 'string' ? ticket.status : ''
  const queuedReason = typeof ticket.queuedReason === 'string' ? ticket.queuedReason : ''
  const explicitManager = typeof i.managerName === 'string' ? i.managerName.trim() : ''
  const liveManagerName = typeof ticket.managerName === 'string' && ticket.managerName.trim() !== '' ? ticket.managerName.trim() : ''
  const showHint = `（跟踪：superagent_ticket_show({id:"${ticketId}"})）`
  if (route === 'manager') {
    const name = liveManagerName || explicitManager || perChainManagerNameOf(ticket)
    const managerSessionId = typeof ticket.managerSessionId === 'string' && ticket.managerSessionId !== ''
      ? ticket.managerSessionId
      : (typeof hook?.managerSessionId === 'string' ? hook.managerSessionId : '')
    if (status === 'running' && managerSessionId !== '') {
      return `manager-assigned: 排链工单 ${ticketId} 已派单给总管 ${name}（session=${managerSessionId}）；总管会创建链/任务并推进${showHint}`
    }
    if (status === 'needs_you') {
      // 早期环2：派单失败 = needs_you(reason=failed)（旧 failed 统一并入）；文本保留可执行下一步。
      const detail = typeof ticket.error === 'string' && ticket.error !== '' ? ticket.error : (typeof hook?.message === 'string' && hook.message !== '' ? hook.message : 'unknown')
      const base = `manager-failed: 排链工单 ${ticketId} 派单未成功（needs_you reason=${ticket.needsYouReason ?? 'unknown'}，detail=${detail}）；请核对总管名/工作区后 superagent_ticket_retry({id:"${ticketId}"}) 重试，或先创建总管 subagent(name="${name}")`
      // 早期版本 A3/7：manager 失败票读侧增强 —— helper 建议名 + 占用检测结论 +
      // `superagent_ticket_retry({id, manager})` 换名示例 + 「⛔ 不要再用被永久占用的 manager 名」。
      // 调用方可传已收集的 `managerNaming`（tools 层含真实占用事实）；纯函数直调时用 helper 默认事实（degraded）。
      const naming = i.managerNaming !== null && typeof i.managerNaming === 'object' ? i.managerNaming : undefined
      const recovery = naming !== undefined ? naming : buildManagerMissingActions({ ticketId, ticket })
      const suggested = typeof recovery.suggestedName === 'string' && recovery.suggestedName !== '' ? recovery.suggestedName : ''
      const retryExample = typeof recovery.retryExample === 'string' && recovery.retryExample !== ''
        ? recovery.retryExample
        : `superagent_ticket_retry({id:"${ticketId}", manager:"<新名>"})`
      const occupancy = recovery.occupancy !== null && typeof recovery.occupancy === 'object' && Number.isInteger(recovery.occupancy.knownCount)
        ? `（本区已知总管名 ${recovery.occupancy.knownCount} 个、其中已归档 ${recovery.occupancy.archivedCount ?? '?'} 个${recovery.occupancy.degraded === true ? '；⚠ 归档集合不完全可得' : ''}）`
        : ''
      const avoidNote = typeof recovery.avoidArchivedNote === 'string' && recovery.avoidArchivedNote !== ''
        ? recovery.avoidArchivedNote
        : AVOID_ARCHIVED_MANAGER_NAME_NOTE
      return `${base}；恢复建议：建议新总管名 ${suggested === '' ? 'manager-<YYYYMMDD>-<n>' : suggested}${occupancy}；换 manager 重试：${retryExample}；${avoidNote}`
    }
    if (status === 'queued') {
      if (queuedReason === 'manager-spawn-required') {
        return `manager-queued: 排链工单 ${ticketId} 保持 queued（manager-spawn-required）；请先创建总管 subagent(name="${name}")（代码级禁止静默回落旧总管），建好后插件在 agent/created 自动补装总管面并派单`
      }
      // 早期版本 A3/7 attempt2：queued(manager-missing) 走 **queued 恢复口径** ——
      // 建新总管 → superagent_chain_managers_set 注册 → 插件自动补派 / 按建议名重发；
      // ⛔ queued 不可换名 retry（tools 层 superagent/not-retryable），next 文案不得指向 ticket_retry。
      if (queuedReason === 'manager-missing') {
        const naming = i.managerNaming !== null && typeof i.managerNaming === 'object' ? i.managerNaming : undefined
        const recovery = naming !== undefined ? naming : buildManagerMissingActions({ ticketId, ticket })
        const suggested = typeof recovery.suggestedName === 'string' && recovery.suggestedName !== ''
          ? recovery.suggestedName
          : 'manager-<YYYYMMDD>-<n>'
        return `manager-queued: 排链工单 ${ticketId} 保持 queued（manager-missing：总管 ${name} 不可用/名字已被永久占用）——恢复=建新总管 → superagent_chain_managers_set 注册 → 插件自动补派（链环票；链级派单票由名字命中 agent/created 补派或按建议名重发）；建议名 ${suggested}；⛔ queued 票不可直接换名重试（会被拒）；⛔ 不要唤醒已归档会话/不要手改 state${showHint}`
      }
      if (queuedReason === 'manager-face-unavailable') {
        return `manager-queued: 排链工单 ${ticketId} 保持 queued（manager-face-unavailable：无面不派单）；请重试/唤醒总管 ${name} 后 superagent_ticket_retry({id:"${ticketId}"})`
      }
      if (queuedReason === 'manager-archived') {
        return `manager-queued: 排链工单 ${ticketId} 保持 queued（manager-archived：原总管会话已归档）⇒ 强轮换接管：请新建总管 subagent(name="${name}") 后 superagent_ticket_retry({id:"${ticketId}"})；⛔ 不要唤醒已归档会话、不要手改 state`
      }
      if (queuedReason === 'manager-dispatch-pending') {
        return `manager-queued: 排链工单 ${ticketId} 保持 queued（manager-dispatch-pending：派单空转，已退避重试）；请确认总管 ${name} 的面/工作区归属，或 superagent_ticket_retry({id:"${ticketId}"})`
      }
      return `manager-queued: 排链工单 ${ticketId} 保持 queued${queuedReason === '' ? '' : `（queuedReason=${queuedReason}）`}；下一步=按 queuedReason 处理（看板可见）或创建总管 ${name} 后 retry${showHint}`
    }
    if (status === 'needs_you') return `manager-in-progress: 排链工单 ${ticketId} 进入 needs_you（等决定/等总管处理，manager=${name}）${showHint}`
    return `manager-created: 排链工单 ${ticketId} 已创建（status=${status || 'unknown'}，manager=${name}）${showHint}`
  }
  if (route === 'executor') {
    const workerSessionId = typeof ticket.workerSessionId === 'string' && ticket.workerSessionId !== ''
      ? ticket.workerSessionId
      : (typeof hook?.sessionId === 'string' ? hook.sessionId : '')
    if (status === 'running' || (workerSessionId !== '' && status !== 'queued')) {
      return `executor-started: 执行者会话已启动（${workerSessionId || 'worker-<票号>'}），任务卡已投递${showHint}`
    }
    if (status === 'queued') {
      if (queuedReason === 'concurrency-deferred' || hook?.deferred === true) {
        return `executor-deferred: 并发槽位已满（queuedReason=concurrency-deferred），票保持 queued——**执行者尚未启动**；worker 结束/工单停止后插件自动补派（drain），无需重复建票；看板可见`
      }
      if (queuedReason === 'parent-agent-missing') {
        return `executor-queued: 未立即启动执行者会话（parent-agent-missing：拿不到发起会话 Agent）；请在发起会话内重试，或 superagent_ticket_retry({id:"${ticketId}"})`
      }
      return `executor-queued: 票保持 queued${queuedReason === '' ? '' : `（queuedReason=${queuedReason}）`}——执行者会话**未**启动；处理对应原因后 superagent_ticket_retry({id:"${ticketId}"})${showHint}`
    }
    if (status === 'needs_you') {
      // 早期环2：执行者启动失败 = needs_you(reason=failed)；用户提问等也走 needs_you（看 pendingDecision 区分）。
      const detail = typeof ticket.error === 'string' && ticket.error !== '' ? ticket.error : (typeof hook?.message === 'string' && hook.message !== '' ? hook.message : '')
      if (detail !== '') return `executor-failed: 执行者会话未成功启动/已失败（needs_you reason=${ticket.needsYouReason ?? 'unknown'}，detail=${detail}）；用 superagent_ticket_retry({id:"${ticketId}"}) 重试`
      return `executor-needs-you: 票进入 needs_you（等决定/等审阅/需人工处理）；用 superagent_ticket_show 查看 pendingDecision 与 needsYouReason`
    }
    if (status !== '') return `executor-terminal: 票当前 status=${status}（执行者会话未启动/已结束）；如需继续请 superagent_ticket_retry({id:"${ticketId}"})`
  }
  return route === 'self'
    ? 'self: do the work in this session, then close it out'
    : `ticket created: route=${route} status=${status || 'unknown'}`
}


export { ticketStatusValues, apiOf, asTicket, requireTicket, asChainResult, ticketSummary, compactTicketListRow, chainSummary }
