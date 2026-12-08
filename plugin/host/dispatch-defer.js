// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 9581–9894，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { isObject, projectRootOf } from './index-helpers.js'
import * as statusNorm from './status-normalize.js'
import { appendEvent, withState } from './storage.js'
import { describeEncodingIssue } from './text-encoding.js'
import * as tickets from './tickets.js'
import { trace } from './trace.js'
import { mergeWorkerTextReport, parseWorkerTextReport } from './worker-text-report.js'
import * as workers from './workers.js'

/**
 * 早期版本 C5：并发 deferred **可见化**（不再静默）。
 *
 * 落三处：① `ticket.queuedReason='concurrency-deferred'` + `queuedAt`（看板 ticketRow 可见）；
 * ② `dispatch/deferred` 事件（含 queuedReason/running/limit）；③ 通知秘书（槽位释放后自动补派）。
 * drain 触发点见 apply：worker settle / ticket stop·fail / settings 保存 / 启动失败。
 *
 * @param {{withState?:Function, getTicket?:Function, appendEvent?:Function, notice?:Function, trace?:Function}} [deps]
 * @returns {(input:{workspace:string, ticket:object, running:number, limit:number, reason?:string}) => Promise<object>}
 */
// [入口语义·勿删] 0 外部引用属预期：DSH 插件入口/测试桩按名取用（早期版本盘点 g1-index §2.1），非死代码。
// 语义：入口公开常量——早期版本 C5 并发 deferred 的 `queuedReason` 值（看板/工具/测试按名取用）；删除会破坏入口契约。
export const CONCURRENCY_DEFERRED_REASON = 'concurrency-deferred'

export function createDispatchDeferHandler(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const noticeFn = typeof d.notice === 'function' ? d.notice : async () => undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  return async function recordDispatchDeferred(input = {}) {
    const workspace = typeof input?.workspace === 'string' ? input.workspace : ''
    const ticket = isObject(input?.ticket) ? input.ticket : {}
    const ticketId = typeof ticket.id === 'string' ? ticket.id : ''
    const running = Number.isFinite(input?.running) ? input.running : 0
    const limit = Number.isFinite(input?.limit) ? input.limit : 0
    const reason = typeof input?.reason === 'string' && input.reason !== '' ? input.reason : 'concurrency'
    const at = new Date().toISOString()
    let ledger = 'unchanged'
    if (workspace !== '' && typeof withStateFn === 'function') {
      try {
        ledger = await withStateFn(workspace, (state) => {
          const live = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
          if (!isObject(live)) return 'missing'
          if (live.status !== 'queued') return 'not-queued'
          live.queuedReason = CONCURRENCY_DEFERRED_REASON
          live.queuedAt = at
          live.updatedAt = at
          live.flow = { ...(isObject(live.flow) ? live.flow : {}), lastDispatchDefer: { at, reason, running, limit } }
          return 'queued'
        })
      } catch (error) {
        traceFn(`dispatch deferred state record failed ${ticketId}: ${String(error)}`)
        ledger = 'error'
      }
    }
    traceFn(`dispatch deferred: concurrency (running=${running} limit=${limit}) ticket=${ticketId} queuedReason=${CONCURRENCY_DEFERRED_REASON} ledger=${ledger}`)
    if (typeof appendEventFn === 'function' && workspace !== '') {
      try {
        await appendEventFn(workspace, { kind: 'dispatch/deferred', reason, ticketId, running, limit, queuedReason: CONCURRENCY_DEFERRED_REASON, at })
      } catch { /* best-effort */ }
    }
    if (ledger === 'queued' || ledger === 'unchanged' || ledger === 'missing') {
      try {
        await noticeFn('needs_you', ticket, {
          text: `执行者票 ${ticketId || '?'} 因并发槽位不足保持 queued（queuedReason=${CONCURRENCY_DEFERRED_REASON}；running=${running} limit=${limit}）。worker 结束 / 工单停止或失败 / settings 变化时插件会自动补派（drain），无需重复建票；看板可见。`,
          // 早期环6 [误报 needs_you]：并发延后=deferred 状态通知（自动补派，不是待裁项）。
          deferReason: CONCURRENCY_DEFERRED_REASON,
        })
      } catch { /* notice 永不阻断 */ }
    }
    return { ok: true, deferred: true, reason, queuedReason: CONCURRENCY_DEFERRED_REASON, ledger, running, limit }
  }
}

/**
 * 子会话 settle 文本提取（activation result → 可读文本；永不抛）。
 * @param {object} result
 * @returns {string}
 */
export function settledTextOf(result) {
  try {
    const out = result?.output
    const blocks = Array.isArray(out) ? out : Array.isArray(out?.content) ? out.content : undefined
    if (blocks) {
      const text = blocks.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n').trim()
      if (text !== '') return text
    }
    if (typeof out === 'string') return out.trim()
  } catch {
    /* fall through */
  }
  return ''
}

/**
 * 早期版本 / 0.6.34 Ring1 A③：子会话 settle 处理器
 * （从 `apply` 内提为可注入工厂，便于单测「superseded 抑制 / 不误判 failed」）。
 *
 * 语义（旧行为保留 + 新增抑制）：
 *  1. 票不在 `running/queued` ⇒ 直接忽略（已终态/已被其它路径处理，**不**再 onReport、不判 failed）；
 *  2. 票当前 `workerSessionId` 与本条 settle 记录的 `sessionId` 不一致 ⇒ **superseded**：trace
 *     `subagent settled superseded` 后 return（不 onReport、不判 failed——旧/重复 worker 迟到交回）；
 *  3. 否则照旧合成 report（failed 判据不变）→ onReport → 触发 drain。
 *
 * @param {object} deps
 * @param {(workspace:string, mutate:Function)=>Promise<any>} deps.withState
 * @param {object} [deps.tickets] tickets 命名空间（默认本模块 import）
 * @param {(ticketId:string, report:object)=>Promise<any>} deps.onReport
 * @param {(workspace:string)=>Promise<any>} [deps.drain] settle 后补派 queued 队
 * @param {Function} [deps.extractText] 文本提取（默认 `settledTextOf`）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {{handleSettled:(record:object, result:object, error?:any)=>Promise<object|undefined>}}
 */
export function createSettledProcessor(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : withState
  const ticketsNs = isObject(d.tickets) ? d.tickets : tickets
  const onReportFn = typeof d.onReport === 'function' ? d.onReport : async () => undefined
  const drainFn = typeof d.drain === 'function' ? d.drain : async () => undefined
  const extractText = typeof d.extractText === 'function' ? d.extractText : settledTextOf
  const traceFn = typeof d.trace === 'function' ? d.trace : trace
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : appendEvent

  async function handleSettled(record, result, error) {
    const ticketId = record?.ticketId
    if (typeof ticketId !== 'string') return undefined
    const workspace = projectRootOf(record?.workspaceDir) ?? record?.workspaceDir
    if (typeof workspace !== 'string' || workspace === '') return undefined
    let live
    try {
      live = await withStateFn(workspace, (state) => {
        const ticket = ticketsNs.getTicket(state, ticketId)
        if (!ticket) return undefined
        return {
          status: typeof ticket.status === 'string' ? ticket.status : undefined,
          workerSessionId: typeof ticket.workerSessionId === 'string' ? ticket.workerSessionId : '',
        }
      })
    } catch {
      return undefined
    }
    if (!isObject(live) || live.status === undefined) return undefined
    // ① 票已不在途（done/failed/等）⇒ 重复/迟到的 settle 一律忽略（含「重复 worker 不触发 failed 迁移」）。
    if (!['running', 'queued'].includes(live.status)) return { ignored: true, reason: `ticket-${live.status}` }
    // ② A③ superseded：票已指向另一个 worker 会话 ⇒ 抑制旧/重复 worker 的迟到 settle。
    if (workers.isSupersededSettlement(live, record)) {
      traceFn(`subagent settled superseded ${ticketId}: record=${String(record?.sessionId ?? '?')} live=${String(live.workerSessionId || '?')}`)
      return { suppressed: true, reason: 'superseded', ticketId, sessionId: record?.sessionId ?? null, liveSessionId: live.workerSessionId }
    }
    const text = extractText(result)
    // 早期版本 R3 P1：DSH 侧 `aborted`（被取消）**不单独作为失败判据**——
    // 旧 D2 缺陷会 abort 已完成 worker 的在飞轮次 ⇒ settle 的 aborted 计数不代表任务失败；
    // 真失败判据保留 error / error|interrupted|max-tokens 等 stopReason。aborted ⇒ 按未失败处理（done）。
    const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : ''
    const abortedByStop = stopReason === 'aborted'
    const failed = error !== undefined || (stopReason !== '' && stopReason !== 'completed' && abortedByStop !== true)
    let report = {
      state: failed ? 'failed' : 'done',
      summary: text.length > 0 ? (text.length > 600 ? `${text.slice(0, 599)}…` : text) : (failed ? '执行者结束但无输出（详见子会话）' : '执行者完成（无摘要，详见子会话）'),
    }
    // 早期版本 / 0.6.35 Ring1 A④：report 工具不可用时，执行者按提示词在最终
    // 消息里输出【执行者文本报告】结构化块 ⇒ 此处解析并入合成 report（tests/evidence/files 入账，
    // 门禁/审阅不再因「report 不可用」拿不到测试证据）。解析失败/无标记 ⇒ 行为不变。
    let textReport
    try {
      textReport = parseWorkerTextReport(text)
      if (textReport.found === true) report = mergeWorkerTextReport(report, textReport)
    } catch { /* 解析永不阻断 settle */ }
    if (textReport?.found === true) {
      traceFn(`subagent settled ${ticketId}: text-fallback report parsed tests=${Array.isArray(report.tests) ? report.tests.length : 0} evidence=${Array.isArray(report.evidence) ? report.evidence.length : 0} files=${Array.isArray(report.files) ? report.files.length : 0}`)
    }
    // 早期版本 Ring3 P1(4)：摘要乱码（U+FFFD U+FFFD 2）排查——U+FFFD（非法 UTF-8 替换字符）**检测/告警**。
    // 只统计 + trace + 审计事件；**不改写** summary/report 原文（不误伤），也不阻断 settle。
    try {
      const encodingSubject = text.length > 0 ? text : (typeof report?.summary === 'string' ? report.summary : '')
      const encodingIssue = describeEncodingIssue(encodingSubject)
      if (encodingIssue !== null) {
        traceFn(`encoding replacement-chars detected ticket=${ticketId}: count=${encodingIssue.count}（原文保留；审计事件 encoding/replacement-detected）`)
        if (typeof appendEventFn === 'function' && typeof workspace === 'string' && workspace !== '') {
          try {
            await appendEventFn(workspace, {
              kind: 'encoding/replacement-detected',
              workspace,
              ticketId,
              source: 'worker-settle-text',
              count: encodingIssue.count,
              samples: encodingIssue.samples,
              at: new Date().toISOString(),
            })
          } catch { /* 审计 best-effort */ }
        }
      }
    } catch { /* 检测永不阻断 settle */ }
    traceFn(`subagent settled ${ticketId}: ${report.state} (${result?.stopReason ?? (error ? 'error' : 'completed')})`)
    // 早期版本 R3 D2：把「报告来自 settle 合成（turn 已自然结束）」事实传给 onReport ⇒
    // workerStopPlanOf 对 done/审阅门走 immediate（此刻停不触发 DSH stopped 假通知），不发散到正常完成延迟路径。
    await onReportFn(ticketId, report, { fromSettle: true })
    // 早期版本：worker 结束后补派 queued 队（幂等；只在容量允许时派）。
    try { await drainFn(workspace) } catch { /* best-effort */ }
    return { reported: true, state: report.state }
  }

  return { handleSettled }
}
