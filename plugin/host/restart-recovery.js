/**
 * restart-recovery.js — 早期版本 / 0.6.26：重启恢复（不误杀）。
 *
 * 启动时扫描 state（早期环2 统一六态口径）：
 *  - status=running 且对应 worker 会话不可解析 ⇒ 工单标 `needs_you(reason=interrupted)`（reason=restart-recovery）；
 * 若属于非终态链 ⇒ 链置 `needs_you(reason=interrupted)`（安装门 pending 例外保持 paused(gate)）并注入总管恢复提示；
 *  - status=running 但**没有 workerSessionId**（总管/内部排队票）⇒ **不动**（早期版本）；
 *  - status=running 且 `review.state=pending`（worker 已交付、等总管审阅；lead 裁定 7 正常进行）⇒ **不动**；
 *  - status=queued ⇒ **保留**（不标中断；由派发队列按容量补派）；
 *  - live worker 可解析（重启后 teammate 冷恢复）⇒ **不动**；
 *  - 非终态链但当前环工单缺失/已终态（孤儿链）⇒ 链 needs_you(interrupted) + 注入恢复提示；
 *  - 已有 `awaiting-install-approval` 安装门的 paused 链 ⇒ **不覆盖**（保留 gate 语义；早期版本）；
 *  - 幂等：ticket.flow.restartRecovery / chain.restartRecovery 标记后重复 apply 不重复动作。
 *
 * 早期版本 C7：**恢复判据收紧**（T-025 误标 interrupted 根因）——
 *  - `route==='manager'` 的排链/指派票**不是执行者失联** ⇒ 不标中断（`skipped.reason='manager-route'`）；
 *  - 链父单（chain.parentAssignmentTicketId/parentTicketId/assignmentTicketId/managerAssignmentTicketId
 * 指向的票）同属协调层 ⇒ 不标（`skipped.reason='chain-parent-ticket'`）；
 *  - 同序列（同一 bootId）二次 boot ⇒ 已处理票不重复动作（`already-recovered-same-boot`）；
 * 跨序列（重启）历史写入 `state.restartRecovery.boots[]` **合并去重**（不重复通知/事件）。
 *
 * 零 @deepseek-ai import；IO 经 deps 注入；永不抛。
 */
import { INSTALL_GATE_REASON } from './chain.js'
import { fromChainStatus, fromTicketStatus, isReviewPending } from './status-normalize.js'
// 早期环3：重启恢复把 paused 对象保留不动、
// pauseRequested 清理（在飞执行者已随重启丢失 ⇒ 冻结为 paused，pausedFrom=原状态）。
import { freezePauseRequestedTicket, hasPauseRequest } from './pause-core.js'
// 早期版本 O3/C7：链父单/manager 票身份判定单一口径（restart-recovery/watchdog/chain 复用）。
import { chainParentTicketIdsOf, coordinationRoleOfTicket } from './ticket-identity.js'
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/** 链父单 id 集合（C7；实现见 ticket-identity.js，保留导出兼容既有调用）。 */
export { chainParentTicketIdsOf }

/** 工单最近一次 worker 会话 id（workerSessionId → attempts 最后一项）。 */
function workerSessionOf(ticket) {
  if (!isObject(ticket)) return ''
  const direct = textOf(ticket.workerSessionId)
  if (direct !== '') return direct
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const id = textOf(attempts[index].sessionId)
    if (id !== '') return id
  }
  return ''
}

/**
 * 纯规划：返回要中断的工单/要暂停的链/注入清单（不写盘）。
 * @param {{state:object, isLive:(sessionId:string)=>boolean, bootId?:string}} input
 *   bootId：本次进程启动序列 id（同序列二次 boot 幂等；跨序列由 apply 合并到 state.restartRecovery.boots[]）。
 */
export function planRestartRecovery(input = {}) {
  const state = isObject(input.state) ? input.state : {}
  const isLive = typeof input.isLive === 'function' ? input.isLive : () => false
  const bootId = textOf(input.bootId)
  const tickets = isObject(state.tickets) ? state.tickets : {}
  const chains = isObject(state.chains) ? state.chains : {}
  const chainParentIds = chainParentTicketIdsOf(chains)
  const interrupts = []
  const paused = []
  const injects = []
  const skipped = []
  const queued = []
  const freezeRequests = []
  const touchedChains = new Set()
  /** 链是否处于安装审批门（pausedReason=awaiting-install-approval 或 installGate pending）⇒ 保留 gate 语义。 */
  const gatePendingOf = (chain) => textOf(chain?.pausedReason) === INSTALL_GATE_REASON
    || (isObject(chain?.installGate) && textOf(chain.installGate.state) === 'pending')
  const pauseChainOnce = (chain, reason) => {
    if (!isObject(chain) || touchedChains.has(chain.id)) return undefined
    // 早期版本：安装门暂停的链不得被重启恢复覆盖 pausedReason（否则 gate 语义丢失）。
    if (gatePendingOf(chain)) {
      skipped.push({ chainId: textOf(chain.id), reason: 'install-gate-preserved' })
      return undefined
    }
    touchedChains.add(chain.id)
    const entry = { chainId: textOf(chain.id), needsYouReason: 'interrupted', pausedReason: 'interrupted', reason, managerSessionId: textOf(chain.managerSessionId) }
    paused.push(entry)
    if (entry.managerSessionId !== '') injects.push({ sessionId: entry.managerSessionId, chainId: entry.chainId, ticketIds: [] })
    return entry
  }
  for (const ticket of Object.values(tickets)) {
    if (!isObject(ticket)) continue
    const logicalStatus = fromTicketStatus(ticket.status)
    // 早期环3 [design-card §C.8]：重启前已请求暂停的在飞票 ⇒ 执行者已随重启丢失，
    // 本次把 pauseRequested 清理并冻结为 paused（pausedFrom=原状态；不标 interrupted）。
    if (hasPauseRequest(ticket) && (logicalStatus === 'running' || logicalStatus === 'queued')) {
      freezeRequests.push({ ticketId: textOf(ticket.id), chainId: textOf(ticket.chainId), from: logicalStatus, reason: 'pause-request' })
      continue
    }
    if (logicalStatus === 'queued') { queued.push({ ticketId: textOf(ticket.id) }); continue }
    if (logicalStatus !== 'running') continue
    // 早期环2：worker 已交付、等总管审阅（review.state=pending）= 正常进行，不是执行者失联。
    if (isReviewPending(ticket)) {
      skipped.push({ ticketId: textOf(ticket.id), reason: 'review-pending' })
      continue
    }
    // 早期版本 C7：同序列（同一 bootId）二次 boot ⇒ 不重复动作（防重复事件/通知）。
    // 先于 applied 判定：同序列已记账但状态转换未落地的票也按 bootId 幂等跳过（reason 更精确可审计）。
    if (bootId !== '' && isObject(ticket.flow?.restartRecovery) && textOf(ticket.flow.restartRecovery.bootId) === bootId) {
      skipped.push({ ticketId: textOf(ticket.id), reason: 'already-recovered-same-boot' })
      continue
    }
    if (isObject(ticket.flow?.restartRecovery) && ticket.flow.restartRecovery.applied === true) {
      skipped.push({ ticketId: textOf(ticket.id), reason: 'already-recovered' })
      continue
    }
    // 早期版本 C7：manager-route（排链/指派票）不是执行者失联 ⇒ 不标 interrupted（T-025 误标根因）。
    // 早期版本 O3：与 watchdog 链父单判定共用 ticket-identity.js 单一口径（coordinationRoleOfTicket）。
    // 早期环4 [design-card §D.5]：新账本父单在 chainCreated 即已 done（不进本循环）；本跳过逻辑**保留**
    // 为旧账本兜底（父单仍 running 时不得误标 interrupted）。
    const coordination = coordinationRoleOfTicket(ticket, chainParentIds)
    if (coordination !== null) {
      skipped.push({ ticketId: textOf(ticket.id), reason: coordination === 'manager-route' ? 'manager-route' : 'chain-parent-ticket' })
      continue
    }
    const workerSessionId = workerSessionOf(ticket)
    // 早期版本：没有 workerSessionId 的 running 票（总管指派/内部排队）不是"执行者失联"，
    // 不得标 interrupted（0.6.28 真机 T-017/T-019 误伤）；按内部等待保留，由总管/派发恢复。
    if (workerSessionId === '') {
      skipped.push({ ticketId: textOf(ticket.id), reason: 'no-worker-session' })
      continue
    }
    if (isLive(workerSessionId) === true) {
      skipped.push({ ticketId: textOf(ticket.id), reason: 'worker-live' })
      continue
    }
    interrupts.push({
      ticketId: textOf(ticket.id),
      workerSessionId,
      chainId: textOf(ticket.chainId),
      originSessionId: textOf(ticket.originSessionId),
      reason: 'restart-recovery',
    })
    const chain = textOf(ticket.chainId) !== '' ? chains[textOf(ticket.chainId)] : undefined
    if (isObject(chain) && fromChainStatus(chain) === 'paused') {
      // 早期环3 [design-card §C.8]：已 paused 的链重启后**保留原样**（用户暂停/安装门/hold 等都不覆盖）。
      skipped.push({ chainId: textOf(chain.id), reason: gatePendingOf(chain) ? 'install-gate-preserved' : 'paused-preserved' })
    } else if (isObject(chain) && ['queued', 'running', 'paused', 'needs_you'].includes(fromChainStatus(chain))) {
      const pause = pauseChainOnce(chain, 'ticket-interrupted')
      if (pause !== undefined) pause.ticketIds = [textOf(ticket.id)]
    }
  }
  // 孤儿链：非终态但当前环工单不存在/已终态 ⇒ 链 needs_you(interrupted) 并提示（不误杀：live worker 仍不受影响）。
  for (const chain of Object.values(chains)) {
    if (!isObject(chain)) continue
    const status = fromChainStatus(chain)
    if (status !== 'running' && status !== 'paused') continue
    // 早期环3 [design-card §C.8]：paused 链重启后**保留原样**（不标中断、不覆盖原因；安装门保持 gate 语义）。
    if (status === 'paused') {
      skipped.push({ chainId: textOf(chain.id), reason: gatePendingOf(chain) ? 'install-gate-preserved' : 'paused-preserved' })
      continue
    }
    if (isObject(chain.restartRecovery) && chain.restartRecovery.applied === true) continue
    const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds.map(textOf).filter((id) => id !== '') : []
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    const currentId = ticketIds[cursor] ?? ''
    const current = currentId !== '' && isObject(tickets[currentId]) ? tickets[currentId] : undefined
    const currentActive = isObject(current) && ['running', 'queued', 'needs_you'].includes(fromTicketStatus(current.status))
    if (currentActive) continue
    const pause = pauseChainOnce(chain, 'orphan-chain')
    if (pause !== undefined) {
      pause.orphan = true
      pause.ticketIds = currentId !== '' ? [currentId] : []
    }
  }
  return { interrupts, paused, injects, skipped, queued, freezeRequests }
}

/**
 * 总管恢复提示文本（票/链状态 + 选项；早期环2 六态口径）。
 */
export function restartRecoveryNotice(summary) {
  const coordinationSkipped = (Array.isArray(summary.skipped) ? summary.skipped : [])
    .filter((row) => row.reason === 'manager-route' || row.reason === 'chain-parent-ticket')
  return [
    '【重启中断恢复】插件重启后发现未完成的执行中任务（worker 会话已不可解析）。',
    `- 中断工单：${(summary.interrupts ?? []).map((row) => `${row.ticketId}${row.workerSessionId ? `（${row.workerSessionId}）` : ''}`).join('、') || '（无）'}`,
    `- 已转 needs_you 的链：${(summary.paused ?? []).map((row) => `${row.chainId}（needsYouReason=interrupted${row.orphan ? '，孤儿链' : ''}）`).join('、') || '（无）'}`,
    coordinationSkipped.length > 0 ? `- 已按 C7 判据排除 ${coordinationSkipped.length} 张总管/链父单票（协调层，不标中断）` : null,
    '选项：retry=重派执行者重做该票；stop=终止该票/链；或先看工单证据再决定。queued 票已保留，等待链恢复后自动补派。',
  ].filter((line) => typeof line === 'string').join('\n')
}

/**
 * 执行重启恢复（幂等；fail-soft；永不抛）。
 * @param {{workspace:string, bootId?:string, deps:object}} input deps: readState,withState,ticketsNs,chainsNs,
 *   appendEvent,notice,injectManager,isLive,trace,now；bootId 缺省取 deps.bootId（同进程启动序列 id）。
 */
export async function applyRestartRecovery(input = {}) {
  const workspace = textOf(input.workspace)
  const deps = isObject(input.deps) ? input.deps : {}
  const bootId = textOf(input.bootId) || textOf(deps.bootId)
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const summary = { ok: true, bootId: bootId || null, interrupted: [], paused: [], pausedFrozen: [], skipped: [], queued: [], notices: [], injects: [] }
  try {
    if (workspace === '') return { ...summary, ok: false, code: 'no-workspace' }
    if (typeof deps.readState !== 'function' || typeof deps.withState !== 'function') return { ...summary, ok: false, code: 'no-state' }
    const state = await deps.readState(workspace)
    const plan = planRestartRecovery({ state, isLive: deps.isLive, bootId })
    summary.skipped = plan.skipped
    summary.queued = plan.queued
    if (plan.interrupts.length === 0 && plan.paused.length === 0 && (Array.isArray(plan.freezeRequests) ? plan.freezeRequests.length : 0) === 0) {
      trace('restart recovery: nothing to do')
      return summary
    }
    const at = typeof deps.now === 'function' ? deps.now() : new Date().toISOString()
    let applied
    try {
      applied = await deps.withState(workspace, (live) => {
        const result = { interrupted: [], paused: [] }
        for (const row of plan.interrupts) {
          const ticket = isObject(live?.tickets) ? live.tickets[row.ticketId] : undefined
          if (!isObject(ticket) || fromTicketStatus(ticket.status) !== 'running') continue
          if (isObject(ticket.flow?.restartRecovery) && ticket.flow.restartRecovery.applied === true) continue
          const patch = {
            reason: 'restart-recovery',
            endedAt: at,
            flow: {
              ...(isObject(ticket.flow) ? ticket.flow : {}),
              restartRecovery: {
                applied: true,
                at,
                reason: 'restart-recovery',
                workerSessionId: row.workerSessionId || null,
                bootId: bootId || null,
                criteria: 'dev59-C7',
              },
            },
          }
          const transition = deps.ticketsNs && typeof deps.ticketsNs.transition === 'function' ? deps.ticketsNs.transition : undefined
          // 早期环2：只写六态 ⇒ 重启恢复 = needs_you(reason=interrupted)。
          const moved = transition ? transition(live, ticket, 'needs_you', { ...patch, needsYouReason: 'interrupted' }) : { ok: false, code: 'no-transition' }
          if (moved?.ok !== false) result.interrupted.push({ ticketId: row.ticketId, originSessionId: row.originSessionId })
        }
        for (const row of plan.paused) {
          const chain = isObject(live?.chains) ? live.chains[row.chainId] : undefined
          if (!isObject(chain)) continue
          if (isObject(chain.restartRecovery) && chain.restartRecovery.applied === true) continue
          const chainStatus = fromChainStatus(chain)
          // R2：stopped 已删；旧 stopped 读归一为 paused（plan.paused 循环不会收已 paused 链）。
          if (chainStatus === 'done' || chainStatus === 'abandoned') continue
          // 早期版本（二次防护）：安装门 paused 链保留 gate 语义，不覆盖。
          const gateLocked = textOf(chain.pausedReason) === INSTALL_GATE_REASON
            || (isObject(chain.installGate) && textOf(chain.installGate.state) === 'pending')
          if (gateLocked) {
            result.pausedSkipped = Array.isArray(result.pausedSkipped) ? result.pausedSkipped : []
            result.pausedSkipped.push({ chainId: row.chainId, reason: 'install-gate-preserved' })
            continue
          }
          // 早期环2：链 → needs_you(reason=interrupted)（⛔ 不再写 pausedReason='interrupted'）。
          const parked = deps.chainsNs && typeof deps.chainsNs.markChainNeedsYou === 'function'
            ? deps.chainsNs.markChainNeedsYou(live, row.chainId, 'interrupted', { at })
            : undefined
          if (parked?.ok === false) continue
          chain.restartRecovery = { applied: true, at, reason: row.orphan === true ? 'orphan-chain' : 'ticket-interrupted', bootId: bootId || null }
          chain.updatedAt = at
          result.paused.push({ chainId: row.chainId, managerSessionId: row.managerSessionId, needsYouReason: 'interrupted' })
        }
        // 早期环3 [design-card §C.8]：pauseRequested 在飞票 ⇒ 清理请求并冻结（执行者已随重启丢失）。
        for (const row of Array.isArray(plan.freezeRequests) ? plan.freezeRequests : []) {
          const ticket = isObject(live?.tickets) ? live.tickets[row.ticketId] : undefined
          if (!isObject(ticket) || !hasPauseRequest(ticket)) continue
          if (fromTicketStatus(ticket.status) !== 'running' && fromTicketStatus(ticket.status) !== 'queued') continue
          const frozen = freezePauseRequestedTicket(live, ticket, {
            at,
            by: 'restart-recovery',
            reportedTo: 'progress',
            source: 'restart-recovery',
          })
          if (frozen?.ok === true && frozen.frozen === true) {
            result.pausedFrozen = Array.isArray(result.pausedFrozen) ? result.pausedFrozen : []
            result.pausedFrozen.push({ ticketId: row.ticketId, from: frozen.from ?? row.from })
          }
        }
        // 早期版本 C7：跨序列 boot 记录合并（同 bootId 幂等覆盖，不重复增长）。
        const previous = isObject(live.restartRecovery) ? live.restartRecovery : {}
        const previousBoots = Array.isArray(previous.boots) ? previous.boots.filter(isObject) : []
        const entry = {
          bootId: bootId || null,
          at,
          interrupted: result.interrupted.map((row) => row.ticketId),
          paused: result.paused.map((row) => row.chainId),
          skipped: plan.skipped.filter((row) => row.reason === 'manager-route' || row.reason === 'chain-parent-ticket').map((row) => row.ticketId),
        }
        const mergedBoots = bootId === ''
          ? [...previousBoots, entry]
          : [...previousBoots.filter((row) => textOf(row.bootId) !== bootId), entry]
        live.restartRecovery = {
          bootId: bootId || null,
          bootAt: at,
          boots: mergedBoots.slice(-10),
        }
        return result
      })
    } catch (error) {
      trace(`restart recovery bookkeeping failed: ${String(error)}`)
      return { ...summary, ok: false, code: 'bookkeeping-failed' }
    }
    summary.interrupted = applied?.interrupted ?? []
    summary.paused = applied?.paused ?? []
    summary.pausedFrozen = applied?.pausedFrozen ?? []
    // events
    if (typeof deps.appendEvent === 'function') {
      for (const row of summary.interrupted) {
        try { await deps.appendEvent(workspace, { kind: 'ticket/interrupted', ticketId: row.ticketId, reason: 'restart-recovery', at }) } catch { /* best-effort */ }
      }
      for (const row of summary.paused) {
        // 早期环2：链不再 paused ⇒ 事件记 chain/needs-you（保留新 kind；旧 chain/paused 消费者改读六态）。
        try { await deps.appendEvent(workspace, { kind: 'chain/needs-you', chainId: row.chainId, needsYouReason: 'interrupted', at }) } catch { /* best-effort */ }
      }
      for (const row of summary.pausedFrozen) {
        try { await deps.appendEvent(workspace, { kind: 'pause/applied', objectType: 'ticket', objectId: row.ticketId, from: row.from, to: 'paused', reason: 'user', source: 'restart-recovery', at }) } catch { /* best-effort */ }
      }
    }
    // 通知 origin 会话（如实）
    if (typeof deps.notice === 'function') {
      for (const row of summary.interrupted) {
        try {
          await deps.notice('interrupted', { id: row.ticketId, originSessionId: row.originSessionId }, { text: '重启恢复：执行者会话不可解析，工单已标 needs_you(reason=interrupted)（选项：retry/stop）。' })
          summary.notices.push({ ticketId: row.ticketId })
        } catch (error) {
          trace(`restart recovery notice failed ${row.ticketId}: ${String(error)}`)
        }
      }
    }
    // 注入总管恢复提示
    const injectText = restartRecoveryNotice(summary)
    for (const inject of plan.injects) {
      if (typeof deps.injectManager !== 'function') break
      try {
        await deps.injectManager(inject.sessionId, injectText)
        summary.injects.push({ sessionId: inject.sessionId })
      } catch (error) {
        trace(`restart recovery inject failed ${inject.sessionId}: ${String(error)}`)
      }
    }
    trace(`restart recovery: interrupted=${summary.interrupted.length} paused=${summary.paused.length} pausedFrozen=${summary.pausedFrozen.length} skipped=${summary.skipped.length} queued=${summary.queued.length}`)
    return summary
  } catch (error) {
    trace(`restart recovery internal: ${String(error)}`)
    return { ...summary, ok: false, code: 'internal', message: String(error) }
  }
}
