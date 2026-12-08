/**
 * needs-you-merge.js — 早期版本 R3 D3：needs_you 通知「同一工作区时间窗合并待裁项」层。
 *
 * 背景（【已核实】任务卡 D3）：生产 needs_you 逐票推送（`plugin/host/notifier.js#buildNotice` 单票模板），
 * 多条待决时用户会收到 N 条碎消息、没有合并视图。本层在生产 `notice(kind, ticket, extra)` 唯一出口前
 * 做**时间窗合并**：
 *  - 同一 `(workspaceRoot, originSessionId)` 时间窗（默认 {@link NEEDS_YOU_MERGE_WINDOW_MS}）内多条
 *    needs_you ⇒ 合并为**一条**「待裁项」消息（≤5 条短标题 + 计数 + 看板指针；其余条数如实计数）；
 *  - **单条时行为不变**：flush 时仍走原 `notifyTicket`（同一模板/目标/去重语义）+ 同一 cold 回退路径；
 *  - 同一票在窗口内重复 needs_you ⇒ 只计一次（按 ticketId 去重、保留最新 ticket 快照）；
 *  - 幂等：每窗只 flush 一次（timer 消费后清空）；dispose 清理 timer/队列；窗口过后可再推；
 *  - 目标会话口径：同 workspaceRoot 且同 originSessionId 才合并（不同 origin 各自一条 ⇒ 不丢消息/不乱发）；
 *  - 审计：仅**合并**路径 append `notice/needs-you-batch` 事件（ticketIds/count/sessionId/delivered）；
 * 单条路径不新增事件/字段（零行为变化）；不吞异常（flush 失败 trace + 返回结构化 reason）。
 * 零 `@deepseek-ai/*` import；timer/clock/notify 全部可注入（单测确定性）。
 */
import { BOARD_HINT, MAX_NOTICE_CHARS, buildNotice } from './notifier.js'

/** 合并时间窗（毫秒）：首条到达起算；同窗内后续 needs_you 并入同一条待裁项消息。 */
export const NEEDS_YOU_MERGE_WINDOW_MS = 1500
/** 合并消息最多列出的短标题条数（其余只给计数）。 */
export const NEEDS_YOU_MERGE_MAX_TITLES = 5
/** 短标题上限（字符；与 prompts「看板只渲染短标题 ≤24 汉字」口径一致）。 */
export const NEEDS_YOU_SHORT_TITLE_MAX = 24
/** 合并消息审计事件 kind。 */
export const NEEDS_YOU_BATCH_EVENT_KIND = 'notice/needs-you-batch'

// ---------------------------------------------------------------------------
// 早期环6：**状态类通知分类**（queued/deferred 不是待裁项）。
//
// 真机事故：`queued(manager-spawn-required)`/`concurrency-deferred`/cold 回退通知以 kind=needs_you
// 进入合并层 ⇒ 单条/合并都套 needs_you 语义（用户侧弹「需要你决定」/「待裁项：N 条需要你决定」）。
// 分类依据（任一命中即状态类，**只读 ticket/extra**，不写 state）：
//  - `extra.queueReason` / `extra.deferReason`（生产调用点显式标记）；
//  - `ticket.queuedReason`（看板/账本同源字段，值命中 queued 原因集）；
//  - `ticket.flow.lastDispatchDefer.reason === 'concurrency'`（历史票兜底）。
// 状态类 ⇒ 跳过 needs_you 合并窗口，改走 `queued`/`deferred` 状态通知（模板不含「需要你决定」）。
// ---------------------------------------------------------------------------

/** 排队原因集合（manager 派单链路 + 并发延后）。 */
export const STATUS_QUEUED_REASONS = Object.freeze([
  'manager-spawn-required',
  'manager-face-unavailable',
  'manager-archived',
  'manager-dispatch-pending',
  'manager-ring-unregistered',
  'manager-busy',
])
/** 延后补派原因集合。 */
export const STATUS_DEFERRED_REASONS = Object.freeze(['concurrency-deferred'])

/**
 * 状态类通知分类（纯函数，永不抛）。
 * @param {object} [ticket]
 * @param {object} [extra]
 * @returns {''|'queued'|'deferred'}
 */
export function classifyStatusNoticeReason(ticket, extra) {
  try {
    const t = isObject(ticket) ? ticket : {}
    const e = isObject(extra) ? extra : {}
    const explicitDefer = textOf(e.deferReason)
    if (explicitDefer !== '') return 'deferred'
    const explicitQueue = textOf(e.queueReason)
    if (explicitQueue !== '') return 'queued'
    const queuedReason = textOf(t.queuedReason)
    if (STATUS_DEFERRED_REASONS.includes(queuedReason)) return 'deferred'
    if (STATUS_QUEUED_REASONS.includes(queuedReason)) return 'queued'
    const deferReason = textOf(t.flow?.lastDispatchDefer?.reason)
    if (deferReason === 'concurrency') return 'deferred'
    return ''
  } catch {
    return ''
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value, fallback = '') => {
  const text = typeof value === 'string' ? value.trim() : ''
  return text === '' ? fallback : text
}
const errorText = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 截断到上限（字符，保留结尾省略号）。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function boundText(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(1, max - 1))}…`
}

/**
 * 待裁项短标题（票 title 截断；无 title 回落 pendingDecision.question 首句；仍无 ⇒ 工单号）。
 * @param {object} ticket
 * @returns {string}
 */
export function shortTitleOf(ticket) {
  const source = isObject(ticket) ? ticket : {}
  const title = textOf(source.title)
  if (title !== '') return boundText(title, NEEDS_YOU_SHORT_TITLE_MAX)
  const question = textOf(source.pendingDecision?.question) || textOf(source.result?.question)
  if (question !== '') return boundText(question, NEEDS_YOU_SHORT_TITLE_MAX)
  return `工单 ${textOf(source.id, '?')}`
}

/**
 * 构造「待裁项」合并消息（≤300 字；≤5 条短标题 + 计数 + 看板指针）。
 * @param {Array<{ticketId:string, ticket:object}>} entries
 * @param {{maxTitles?:number, boardHint?:string}} [options]
 * @returns {string}
 */
export function buildNeedsYouMergedText(entries, options = {}) {
  const rows = Array.isArray(entries) ? entries.filter(isObject) : []
  const opts = isObject(options) ? options : {}
  const maxTitles = Number.isInteger(opts.maxTitles) && opts.maxTitles > 0 ? opts.maxTitles : NEEDS_YOU_MERGE_MAX_TITLES
  const boardHint = textOf(opts.boardHint, BOARD_HINT)
  const count = rows.length
  const shown = rows.slice(0, maxTitles)
  const items = shown.map((row, index) => {
    const ticketId = textOf(row.ticketId, textOf(row.ticket?.id, '?'))
    return `${index + 1}. ${shortTitleOf(row.ticket)}（${ticketId}）`
  })
  const more = count > shown.length ? `｜其余 ${count - shown.length} 条见看板` : ''
  return boundText(`待裁项：${count} 条需要你决定｜${items.join('｜')}${more}｜${boardHint}`, MAX_NOTICE_CHARS)
}

/**
 * 创建合并通知层（生产 apply 与测试共用同一份代码）。
 *
 * @param {object} deps
 * @param {number} [deps.windowMs] 时间窗（缺省 {@link NEEDS_YOU_MERGE_WINDOW_MS}）
 * @param {() => number} [deps.now] 时钟（ms）
 * @param {(fn:Function, ms:number)=>any} [deps.setTimeout] 定时器（单测注入假实现）
 * @param {(timer:any)=>void} [deps.clearTimeout]
 * @param {(ctx:any, payload:object)=>Promise<object>} deps.notify 底层单条发送（notifier#notify；合并消息用）
 * @param {(ctx:any, kind:string, ticket:object, extra?:object)=>Promise<object>} deps.notifyTicket 单条模板发送（单条行为不变）
 * @param {(input:{sessionId:string, text:string, hintSessionId?:string})=>Promise<object>} [deps.coldNotice] 冷唤醒回退
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent] 审计（合并路径）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {{notice:Function, flushAll:Function, dispose:Function, pendingCount:Function, pendingKeys:Function}}
 */
export function createNeedsYouNoticeMerger(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const windowMs = Number.isFinite(d.windowMs) && d.windowMs >= 0 ? d.windowMs : NEEDS_YOU_MERGE_WINDOW_MS
  const now = typeof d.now === 'function' ? d.now : () => Date.now()
  const trace = typeof d.trace === 'function' ? d.trace : () => {}
  const notify = typeof d.notify === 'function' ? d.notify : async () => ({ ok: false, delivered: false, reason: 'no-notify' })
  const notifyTicketFn = typeof d.notifyTicket === 'function' ? d.notifyTicket : async () => ({ ok: false, delivered: false, reason: 'no-notify-ticket' })
  const coldNotice = typeof d.coldNotice === 'function' ? d.coldNotice : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const schedule = typeof d.setTimeout === 'function'
    ? d.setTimeout
    : (fn, ms) => {
      const timer = setTimeout(fn, ms)
      try { timer?.unref?.() } catch { /* best-effort */ }
      return timer
    }
  const cancel = typeof d.clearTimeout === 'function'
    ? d.clearTimeout
    : (timer) => { try { clearTimeout(timer) } catch { /* best-effort */ } }
  /** key -> { ctx, entries: Map<ticketId, entry>, timer } */
  const baskets = new Map()

  /** 合并键：同工作区 + 同发起会话（不同 origin 各自成条 ⇒ 不丢消息/不乱发）。 */
  function basketKeyOf(ticket, extra) {
    const workspaceRoot = textOf(ticket?.workspaceRoot) || textOf(extra?.workspaceRoot)
    const originSessionId = textOf(ticket?.originSessionId) || textOf(extra?.originSessionId)
    return `${workspaceRoot || '-'}|${originSessionId || '-'}`
  }

  /** cold 回退 + trace（与既有 index notice 同口径；永不抛）。 */
  async function sendWithColdFallback(ctx, kind, ticket, extra, result) {
    const reason = textOf(result?.reason)
    if (result?.delivered !== true && (reason === 'session-missing' || reason === 'no-agents-service')) {
      const originSessionId = textOf(ticket?.originSessionId) || textOf(extra?.originSessionId)
      if (originSessionId !== '' && coldNotice !== undefined) {
        try {
          // 早期环6 [误报 needs_you]：cold 回退**优先用本次自定义正文**（extra.text）——
          // 旧实现一律 `buildNotice(kind, ticket)` ⇒ queued/defer 等状态类/自定义正文在冷回退时被套成
          // needs_you 模板（真机「需要你决定」假弹窗来源之一）；状态类 kind 的模板本身也不含待决语义。
          const coldText = textOf(extra?.text) || buildNotice(kind, ticket ?? {})
          const cold = await coldNotice({ sessionId: originSessionId, text: coldText, hintSessionId: originSessionId })
          trace(`notice ${kind} ${textOf(ticket?.id, '?')}: ${cold?.ok === true ? `mode=${cold.mode ?? 'cold'}` : `cold-failed ${cold?.code ?? '?'}`}`)
          return { ...result, cold }
        } catch (error) {
          trace(`notice cold failed: ${errorText(error).slice(0, 160)}`)
        }
      }
    }
    trace(`notice ${kind} ${textOf(ticket?.id, '?')}: ${result?.delivered === true ? 'delivered' : reason || 'not-delivered'}`)
    return result
  }

  /**
   * 单条/非合并发送（**与既有生产路径完全一致**：notifyTicket 模板 + cold 回退；永不抛）。
   * @param {any} ctx
   * @param {string} kind
   * @param {object} ticket
   * @param {object} [extra]
   */
  async function sendSingle(ctx, kind, ticket, extra) {
    try {
      const result = await notifyTicketFn(ctx, kind, ticket ?? {}, extra ?? {})
      return await sendWithColdFallback(ctx, kind, ticket ?? {}, extra ?? {}, result)
    } catch (error) {
      trace(`notice failed: ${errorText(error).slice(0, 160)}`)
      return { ok: false, delivered: false, reason: 'notice-threw' }
    }
  }

  /** 合并发送：一条「待裁项」（≤5 短标题 + 计数 + 看板指针）+ 审计事件；永不抛。 */
  async function sendMerged(ctx, entries) {
    const first = entries[0]
    const workspaceRoot = first.workspaceRoot
    const originSessionId = first.originSessionId
    const ticketIds = entries.map((row) => row.ticketId)
    const text = buildNeedsYouMergedText(entries)
    const at = new Date(now()).toISOString()
    const batchTicketId = `needs-you-batch:${originSessionId || '-'}:${ticketIds.length}:${now()}`
    let result
    try {
      result = await notify(ctx, {
        originSessionId,
        kind: 'needs_you',
        ticketId: batchTicketId,
        text,
        chainId: textOf(first.ticket?.chainId),
        messageId: `superagent:${batchTicketId}`,
        ticket: { id: batchTicketId, title: '待裁项', originSessionId },
      })
    } catch (error) {
      result = { ok: false, delivered: false, reason: 'inject-failed', message: errorText(error).slice(0, 200) }
    }
    // 合并消息的 cold 回退文本=同一合并文本（不用单票模板，避免退回单票语义）。
    const reason = textOf(result?.reason)
    if (result?.delivered !== true && (reason === 'session-missing' || reason === 'no-agents-service') && originSessionId !== '' && coldNotice !== undefined) {
      try {
        const cold = await coldNotice({ sessionId: originSessionId, text, hintSessionId: originSessionId })
        result = { ...result, cold }
      } catch (error) {
        trace(`notice needs_you batch cold failed: ${errorText(error).slice(0, 160)}`)
      }
    }
    if (appendEventFn !== undefined && workspaceRoot !== '') {
      try {
        await appendEventFn(workspaceRoot, {
          kind: NEEDS_YOU_BATCH_EVENT_KIND,
          workspace: workspaceRoot,
          sessionId: originSessionId || null,
          ticketIds,
          count: entries.length,
          shown: Math.min(entries.length, NEEDS_YOU_MERGE_MAX_TITLES),
          delivered: result?.delivered === true,
          reason: result?.delivered === true ? null : textOf(result?.reason) || null,
          at,
        })
      } catch { /* 审计 best-effort */ }
    }
    trace(`notice needs_you batch: count=${entries.length} session=${originSessionId || '-'} delivered=${result?.delivered === true}`)
    return { ok: result?.ok === true, delivered: result?.delivered === true, merged: true, count: entries.length, ticketIds, text, reason: textOf(result?.reason) || null }
  }

  /** flush 一个篮子：1 条 ⇒ 原单票路径；>1 条 ⇒ 合并待裁项。 */
  async function flushBasket(key) {
    const basket = baskets.get(key)
    if (basket === undefined) return { flushed: 0 }
    baskets.delete(key)
    const entries = [...basket.entries.values()]
    if (entries.length === 0) return { flushed: 0 }
    if (entries.length === 1) {
      const only = entries[0]
      const result = await sendSingle(basket.ctx, 'needs_you', only.ticket, only.extra)
      return { flushed: 1, merged: false, result }
    }
    const result = await sendMerged(basket.ctx, entries)
    return { flushed: entries.length, merged: true, result }
  }

  /**
   * 生产唯一入口：needs_you 入窗；**状态类（queued/deferred）跳过合并**走状态模板；其它 kind 走旧单条路径。
   * @param {any} ctx
   * @param {string} kind
   * @param {object} ticket
   * @param {object} [extra]
   */
  async function notice(ctx, kind, ticket, extra) {
    // 早期环6 [误报 needs_you]：queued/deferred 类（等建总管/派单重试/面未就绪/并发延后/cold 回退）
    // 不是「待你决定」⇒ 不进 needs_you 合并窗（不生成「待裁项」），换状态 kind（模板不得出现「需要你决定」）。
    const statusKind = kind === 'needs_you' ? classifyStatusNoticeReason(ticket, extra) : ''
    if (kind !== 'needs_you' || statusKind !== '') {
      return sendSingle(ctx, statusKind !== '' ? statusKind : kind, ticket, extra)
    }
    try {
      const t = isObject(ticket) ? ticket : {}
      const e = isObject(extra) ? extra : {}
      const ticketId = textOf(t.id, 'unknown')
      const key = basketKeyOf(t, e)
      const originSessionId = textOf(t.originSessionId) || textOf(e.originSessionId)
      const workspaceRoot = textOf(t.workspaceRoot) || textOf(e.workspaceRoot)
      let basket = baskets.get(key)
      if (basket === undefined) {
        basket = { ctx, entries: new Map(), timer: undefined }
        baskets.set(key, basket)
        try {
          basket.timer = schedule(() => { void flushBasket(key) }, windowMs)
        } catch {
          basket.timer = undefined
          void flushBasket(key)
          return { ok: true, queued: false, merged: false, reason: 'timer-unavailable' }
        }
      }
      const duplicate = basket.entries.has(ticketId)
      basket.entries.set(ticketId, { ticketId, ticket: t, extra: e, workspaceRoot, originSessionId, at: now() })
      trace(`notice needs_you ${ticketId}: queued for merge (window=${windowMs}ms count=${basket.entries.size}${duplicate ? ' deduped' : ''})`)
      return { ok: true, queued: true, merged: basket.entries.size > 1, count: basket.entries.size, duplicate, basketKey: key }
    } catch (error) {
      trace(`notice needs_you queue failed: ${errorText(error).slice(0, 160)}`)
      return sendSingle(ctx, kind, ticket, extra)
    }
  }

  /** 立即 flush 全部窗口（测试/卸载前强制发送；幂等）。 */
  async function flushAll() {
    const results = []
    for (const key of [...baskets.keys()]) {
      const basket = baskets.get(key)
      if (isObject(basket)) cancel(basket.timer)
      results.push(await flushBasket(key))
    }
    return results
  }

  /** 卸载清理：清 timer + 丢弃未 flush 队列（不写 state/不 throw）。 */
  function dispose() {
    for (const basket of baskets.values()) {
      try { cancel(basket.timer) } catch { /* best-effort */ }
    }
    baskets.clear()
    trace('needs-you merger disposed: timers cleared, baskets dropped')
  }

  return {
    notice,
    flushAll,
    dispose,
    pendingCount: () => baskets.size,
    pendingKeys: () => [...baskets.keys()],
  }
}
