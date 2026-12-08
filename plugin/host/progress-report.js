import { textOf } from './status-normalize.js'
// 注入来源标记：进度行由插件代码生成 ⇒ `[代码自动注入]`。
import { INJECTION_SOURCE_MARKS } from './injection-source.js'
// 早期版本 R1 [E9B]：进度行注入目标解析的失败码单一来源（缺省=lead-session-missing 口径）。
import { INJECTION_ADDRESS_MISSING_CODE } from './injection-address.js'
import { SUPERAGENT_DIR } from './workspace-root.js'
/**
 * progress-report.js — 早期版本 / 0.6.31 Ring2 ⑱升级

 *
 * 代码级「进度汇报」保证：在关键事件点由**插件代码**（不依赖总管自觉）向秘书会话注入一行统一格式进度。
 *
 * 统一格式（设计稿 §10.1 #2）：
 *   `【进度】<链/工单> <事件>｜<环 x/y>｜<下一步>｜<指针>`
 *
 * 幂等（设计稿 §10.1 #3）：key=`chainId|ticketId|event|ring|cursor|reviewDecision|turnSeq`
 * 同 key 只注入一次 —— 复用 `chainDriver.injectOnce` 的 worker/链注入记录（chain.injections /
 * ticket.flow.injections）作为持久化去重：`injectOnce` 只在**成功**注入后 dedupe，失败可重试（不永久死锁）。
 *
 * 早期版本 / 0.6.55 Ring1 T1
 * **冷唤醒降噪**——`createProgressEmitter` 单点做
 * 「关键事件即时 / 非关键进合并窗口」门控（见 {@link CRITICAL_PROGRESS_EVENTS} /
 * {@link PROGRESS_MERGE_WINDOW_MS}）：关键事件（失败 / needs_you / 安装门 pending / 链终态）**即时**
 * 注入叫醒 lead；普通进度（执行者启动/报告、审阅通过、环推进…）在窗口内**合并/静默**（不叫醒），
 * 但抑制行仍落 `ticket.flow.injections` / `chain.injections` + 既有 `chain/injection` 审计事件（账本可见），
 * 窗口过后下一条非关键行注入文本带「窗口内合并 N 条非关键进度」。⛔ 不改 I1–I6 注入点、⛔ 不新增事件 kind。
 *
 * 约束：零 `@deepseek-ai/*` import；不抛；纯函数 + 注入 IO（便于单测）。
 */

/** 进度行前缀（稳定字符串，客户端/口径/测试共用）。 */
export const PROGRESS_PREFIX = '【进度】'

/** 进度事件枚举（稳定字符串；未知事件原样透传）。 */
export const PROGRESS_EVENTS = Object.freeze({
  WORKER_STARTED: 'worker-started',
  WORKER_REPORTED: 'worker-reported',
  REVIEW_APPROVED: 'review-approved',
  REVIEW_REJECTED: 'review-rejected',
  RING_ADVANCE: 'ring-advance',
  CHAIN_ENDED: 'chain-ended',
  INSTALL_GATE: 'install-gate-pending',
  MANAGER_TURN_ERROR: 'manager-turn-error',
  WAKE_BLOCKED: 'wake-blocked',
})

/**
 * 早期版本 R1 T1：
 * **非关键进度合并窗口**（毫秒；注入默认值）。
 *
 * 语义：同一「工作区 + 链/票」窗口内，**非关键** PROG 行不再逐条注入（不叫醒 lead）；窗口过后下一条
 * 非关键行注入时在正文带「窗口内合并 N 条非关键进度」，窗口内被抑制的行仍落账本/审计（可见）。
 *
 * 取值依据：批计划要求「其余合并为每 5–10 分钟一条」⇒ 取 **5 分钟**（区间下界＝更及时）；
 * ⛔ **不新增 settings 键**（用户未要求可调、避免设置面膨胀；`notifyCooldownMs` 语义是升级通知冷却
 * 30s、借用会把窗口压到 30s 且耦合无关机制 ⇒ 不采用）——参数经工厂 deps `mergeWindowMs` 注入，
 * 便于单测/后续调整。
 */
export const PROGRESS_MERGE_WINDOW_MS = 5 * 60 * 1000

/**
 * 关键进度事件（**即时**注入叫醒 lead，⛔ 不走合并窗口）：失败 / 注入阻塞 / 安装门 pending / 链终态。
 *
 * needs_you / 需决策类由调用点用显式 `priority:'critical'` 标注（见 {@link progressPriorityOf}）：
 * - 审阅打回超限（`REVIEW_REJECTED` 且 `result.to==='needs_you'`，`createReviewProgressEmitter` 内标注）；
 * - 执行者报告即 needs_you（`WORKER_REPORTED` 且 `outcome.to==='needs_you'`，`index.js` 调用点标注）。
 */
export const CRITICAL_PROGRESS_EVENTS = Object.freeze([
  PROGRESS_EVENTS.MANAGER_TURN_ERROR,
  PROGRESS_EVENTS.WAKE_BLOCKED,
  PROGRESS_EVENTS.INSTALL_GATE,
  PROGRESS_EVENTS.CHAIN_ENDED,
])

/** 显式进度优先级合法值（`critical`=即时；`normal`=进合并窗口）。 */
export const PROGRESS_PRIORITIES = Object.freeze(['critical', 'normal'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 安全文本（单行、截断）。 */
function oneLine(value, max = 120) {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (raw === '') return ''
  return raw.length > max ? `${raw.slice(0, max - 1)}…` : raw
}

/**
 * 早期版本 R1 T1：纯函数 —— 进度事件优先级（`critical`=即时叫醒 lead；`normal`=进合并窗口）。
 *
 * 判定顺序（确定性、供单测）：
 *  ① 显式 `priority` 合法值最高（调用点掌握上下文：审阅打回超限 / 执行者报告即 needs_you 等
 *     「需决策/needs_you」语义不是事件名可判的，必须由调用点按结构化结果标注）；
 *  ② 关键事件集合 {@link CRITICAL_PROGRESS_EVENTS}（失败/注入阻塞/安装门 pending/链终态）⇒ critical；
 *  ③ 其余（worker-started / worker-reported / review-approved / review-rejected 普通打回 /
 *     ring-advance / 未知事件）⇒ normal。
 *
 * @param {object} [input] 进度输入（`{event?, priority?}`）
 * @returns {'critical'|'normal'}
 */
export function progressPriorityOf(input = {}) {
  const i = isObject(input) ? input : {}
  const explicit = textOf(i.priority)
  if (PROGRESS_PRIORITIES.includes(explicit)) return explicit
  return CRITICAL_PROGRESS_EVENTS.includes(textOf(i.event)) ? 'critical' : 'normal'
}

/**
 * 环进度文本：`x/y`（cursor 0-based；y=任务数）。
 * @param {number|undefined} cursor
 * @param {number|undefined} total
 * @returns {string}
 */
export function ringProgressText(cursor, total) {
  const totalNo = Number.isInteger(total) && total > 0 ? total : undefined
  const index = Number.isInteger(cursor) && cursor >= 0 ? cursor + 1 : undefined
  if (index === undefined && totalNo === undefined) return ''
  if (index === undefined) return `?/${totalNo}`
  if (totalNo === undefined) return `${index}/?`
  return `${index}/${totalNo}`
}

/**
 * 纯函数：拼一行进度文本。缺字段用 `—`，保证格式稳定可解析。
 * @param {object} input
 * @param {string} [input.chainId]
 * @param {string} [input.ticketId]
 * @param {string} [input.event] PROGRESS_EVENTS 之一
 * @param {string} [input.subject] 覆盖「链/工单」主体文本（默认按 chainId/ticketId 推导）
 * @param {number} [input.ring] 环序号（1-based 展示用；与 cursor 二选一）
 * @param {number} [input.cursor] 0-based cursor
 * @param {number} [input.total] 环节总数
 * @param {string} [input.nextStep] 下一步（人话）
 * @param {string} [input.pointer] 指针（工单/链/证据路径）
 * @param {string} [input.detail] 额外一行说明（可选，拼在事件后）
 * @param {number} [input.mergedCount] 窗口内被合并（抑制）的非关键进度条数（>0 时正文带「窗口内合并 N 条」，早期版本 T1）
 * @returns {string}
 */
export function buildProgressLine(input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = textOf(i.chainId)
  const ticketId = textOf(i.ticketId)
  const subject = textOf(i.subject) || [chainId, ticketId].filter((part) => part !== '').join(' / ') || '（未知工单）'
  const event = textOf(i.event) || 'progress'
  const detail = oneLine(i.detail, 80)
  // 早期版本 R1 T1：窗口内合并条数（>0 才拼；不改变无合并时的既有格式）。
  const mergedCount = Number.isInteger(i.mergedCount) && i.mergedCount > 0 ? i.mergedCount : 0
  const mergedText = mergedCount > 0 ? `窗口内合并 ${mergedCount} 条非关键进度` : ''
  const ringText = Number.isInteger(i.ring) && i.ring > 0
    ? `${i.ring}/${Number.isInteger(i.total) && i.total > 0 ? i.total : '?'}`
    : ringProgressText(i.cursor, i.total)
  const nextStep = oneLine(i.nextStep, 120) || '（见指针）'
  const pointer = oneLine(i.pointer, 160) || '—'
  const detailText = [detail, mergedText].filter((part) => part !== '').join('；')
  const eventText = detailText === '' ? event : `${event}（${detailText}）`
  // 注入来源标记：PROG/进度行属代码自动注入（行首标记，格式其余部分不变）。
  return `${INJECTION_SOURCE_MARKS.code} ${PROGRESS_PREFIX}${subject} ${eventText}｜${ringText || '—'}｜${nextStep}｜${pointer}`
}

/**
 * 幂等键：`chainId|ticketId|event|ring|cursor|reviewDecision|turnSeq`（空值写 `-`）。
 * @param {object} input
 * @returns {string}
 */
export function progressKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  const part = (value) => {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
    return '-'
  }
  return [
    part(i.chainId),
    part(i.ticketId),
    part(i.event),
    part(i.ring),
    part(i.cursor),
    part(i.reviewDecision),
    part(i.turnSeq),
  ].join('|')
}

/**
 * 早期版本：审阅结果 ⇒ 代码级【进度】注入决策（**失败审阅静默**）。
 *
 * 根因：`index.js reviewDecided` 旧实现不看 `flow.decideReview` 的返回值，失败
 * （如 `review/not-allowed`）也照发 `PROGRESS_EVENTS.REVIEW_APPROVED` ⇒ 真机 15:29:26
 * `review 早期编号 approve: review/not-allowed` 后紧跟 `PROG review-approved` 假成功线索。
 *
 * 破坏性修复：`result.ok === true` 才允许发 `review-approved|rejected`（以及安装门行）；
 * 失败 ⇒ **一条进度都不发**（`{skipped:'review-failed', code}`，由工具结果把失败回给总管，
 * 不向秘书注入假线索）。抽成工厂便于单测 mock `emitProgress`。
 *
 * @param {object} deps
 * @param {(input:object)=>Promise<object>} deps.emitProgress 宿主进度注入器（`index.js emitProgress`）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {(input:object)=>Promise<{ok:boolean, emitted:string[], skipped?:string, code?:string}>}
 */
export function createReviewProgressEmitter(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const emitProgressFn = typeof d.emitProgress === 'function' ? d.emitProgress : async () => ({ ok: false, code: 'no-emitter' })
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}

  async function emitReviewProgress(input = {}) {
    const i = isObject(input) ? input : {}
    const result = isObject(i.result) ? i.result : {}
    const workspace = textOf(i.workspace)
    const ticketId = textOf(i.ticketId)
    const decision = i.decision === 'approve' || i.decision === 'reject' ? i.decision : ''
    // ① 失败审阅 ⇒ 静默：绝不注入 review-approved/review-rejected/install-gate 假进度。
    if (result.ok !== true) {
      return { ok: true, emitted: [], skipped: 'review-failed', code: textOf(result.code) || 'review-failed' }
    }
    if (decision === '') return { ok: true, emitted: [], skipped: 'bad-decision' }
    const ticket = isObject(result.ticket) ? result.ticket : {}
    const chainId = typeof ticket.chainId === 'string' ? ticket.chainId : ''
    const chain = isObject(result.chain) ? result.chain : undefined
    const ids = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
    const cursorIndex = Number.isInteger(chain?.cursor) ? chain.cursor : (ids.indexOf(ticketId) >= 0 ? ids.indexOf(ticketId) : undefined)
    const emitted = []
    // ② 成功审阅 ⇒ 原语义：approve/reject 一行（+ installGate pending 独立行）。
    // 早期版本 R1 T1：**需决策/needs_you 即时**——打回超限（`result.to==='needs_you'` / `overLimit`）会被
    // 合并窗口误抑制，故按结构化结果显式标 `critical`；普通通过/打回=非关键进度（进合并窗口，不逐条叫醒）。
    const reviewPriority = result.to === 'needs_you' || result.overLimit === true ? 'critical' : 'normal'
    try {
      await emitProgressFn({
        workspace,
        ...(chainId !== '' ? { chainId } : {}),
        ticketId,
        event: decision === 'approve' ? PROGRESS_EVENTS.REVIEW_APPROVED : PROGRESS_EVENTS.REVIEW_REJECTED,
        ring: Number.isInteger(cursorIndex) ? cursorIndex + 1 : undefined,
        total: ids.length > 0 ? ids.length : undefined,
        cursor: Number.isInteger(cursorIndex) ? cursorIndex : undefined,
        reviewDecision: decision,
        priority: reviewPriority,
        nextStep: decision === 'approve'
          ? (result.to === 'done' ? '已通过：更新链状态/压缩/派下一环' : '已通过：待落档/门禁')
          : (result.to === 'needs_you' ? '连续打回超限：工单/链已转 needs_you，需人工' : '已打回：换新执行者重试'),
        pointer: `${workspace}/${SUPERAGENT_DIR}/state.json tickets/${ticketId}`,
      })
      emitted.push(decision === 'approve' ? PROGRESS_EVENTS.REVIEW_APPROVED : PROGRESS_EVENTS.REVIEW_REJECTED)
      // 安装门 pending ⇒ 独立进度行（保留原有 install gate 注入，并入统一格式）。
      if (isObject(result.installGate) && result.installGate.state === 'pending') {
        await emitProgressFn({
          workspace,
          ...(chainId !== '' ? { chainId } : {}),
          ticketId,
          event: PROGRESS_EVENTS.INSTALL_GATE,
          ring: Number.isInteger(cursorIndex) ? cursorIndex + 1 : undefined,
          total: ids.length > 0 ? ids.length : undefined,
          reviewDecision: decision,
          nextStep: '链 paused awaiting-install-approval：报用户批准安装+重启后 chain_start 恢复',
          pointer: `${workspace}/${SUPERAGENT_DIR}/state.json chains/${chainId} installGate`,
          detail: typeof result.installGate.version === 'string' ? result.installGate.version : '',
        })
        emitted.push(PROGRESS_EVENTS.INSTALL_GATE)
      }
    } catch (error) {
      traceFn(`review progress failed ${ticketId}: ${String(error)}`)
    }
    return { ok: true, emitted }
  }

  return emitReviewProgress
}

/**
 * 早期版本 / 0.6.54 Ring1 [E9B]：**进度行注入目标解析工厂**（生产 `index.js#emitProgress` 接线；可单测）。
 *
 * 缺陷背景（真机 `lead-E9-residual-injection.md` §1/§3）：`emitProgress` 旧实现无 chainId ⇒ 直接
 * `leadSessionResolver.resolve()`（=最新 attach root）⇒ 同工作区多 root 时 PROG 注入串到无关 root。
 * 本工厂 = PROG 类目标的**唯一解析**（显式 `secretarySessionId` 最高；否则注入寻址单一来源）：
 *  - 显式目标：调用方明确指定 ⇒ 原样返回（`source:'explicit'`）；
 *  - 否则调 `resolveInjectionAddress`（生产=`index.js#resolveInjectionAddress` → `host/injection-address.js`：
 * 票 origin（过账本过滤）→ chain.ownerSessionId → 排链工单 origin / 链 origin(≠manager) → 仅唯一 root）；
 *  - 失败 ⇒ 结构化 `{ok:false, code, ambiguous, considered}`（调用方按「零投递 + 可见失败」处理，
 *    ⛔ 不静默投给任何会话）。
 *
 * @param {object} [deps]
 * @param {(input:{workspace?:string, ticketId?:string, chainId?:string, cause?:string}) => Promise<object>} [deps.resolveInjectionAddress]
 * @returns {(input:object) => Promise<{ok:boolean, sessionId:string, source:string, code:string|null,
 *   ambiguous:boolean, considered:Array<object>}>}
 */
export function createProgressTargetResolver(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const resolveAddressFn = typeof d.resolveInjectionAddress === 'function' ? d.resolveInjectionAddress : undefined
  return async function resolveProgressTarget(input = {}) {
    const i = isObject(input) ? input : {}
    const explicit = textOf(i.secretarySessionId)
    const base = { ok: false, sessionId: '', source: '', code: null, ambiguous: false, considered: [] }
    // ① 显式目标最高（既有语义逐字保留）
    if (explicit !== '') return { ...base, ok: true, sessionId: explicit, source: 'explicit' }
    if (resolveAddressFn === undefined) return { ...base, code: INJECTION_ADDRESS_MISSING_CODE }
    let resolved
    try {
      resolved = await resolveAddressFn({
        workspace: textOf(i.workspace),
        ...(textOf(i.ticketId) === '' ? {} : { ticketId: textOf(i.ticketId) }),
        ...(textOf(i.chainId) === '' ? {} : { chainId: textOf(i.chainId) }),
        cause: textOf(i.event) || 'progress',
      })
    } catch (error) {
      resolved = { ok: false, code: 'injection-address-failed', message: String(error) }
    }
    const considered = Array.isArray(resolved?.considered) ? resolved.considered : []
    if (resolved?.ok === true && textOf(resolved.sessionId) !== '') {
      return {
        ...base,
        ok: true,
        sessionId: textOf(resolved.sessionId),
        source: textOf(resolved.source),
        considered,
      }
    }
    return {
      ...base,
      code: textOf(resolved?.code) || INJECTION_ADDRESS_MISSING_CODE,
      ambiguous: resolved?.ambiguous === true,
      considered,
    }
  }
}

/**
 * 创建进度汇报器（注入 IO；永不抛）。
 *
 * @param {object} deps
 * @param {(input:object)=>Promise<{ok:boolean, injected?:boolean, code?:string, target?:string, mode?:string}>} deps.injectOnce
 *   `chainDriver.injectOnce`（幂等 + 冷唤醒 + 失败可重试）；缺失 ⇒ 返回 `{ok:false, code:'no-injector'}`。
 * @param {(input:{sessionId:string,text:string,hintSessionId?:string})=>Promise<object>} [deps.coldNotice]
 * 注入失败时的冷通道兜底（best-effort）。
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 * @param {(chainId:string)=>{originSessionId?:string}} [deps.secretaryOfChain] 解析链级秘书会话（注入目标）
 * @returns {{report:(input:object)=>Promise<object>, lastError:()=>string|null}}
 */
export function createProgressReporter(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const clock = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  let lastError = null
  let sent = 0

  /**
   * 汇报一条进度（幂等；同一 key 只注入一次）。
   * @param {object} input `{workspace, chainId, ticketId, event, ring?, cursor?, total?, reviewDecision?,
   *   turnSeq?, nextStep?, pointer?, detail?, secretarySessionId?, subject?, senderSessionId?}`
   * @returns {Promise<object>} `{ok, injected, deduped?, code?, key, target?, text}`
   */
  async function report(input = {}) {
    const i = isObject(input) ? input : {}
    const text = buildProgressLine(i) // 组成本行是为了记录/调试；实际注入文本同此。
    const key = progressKeyOf(i)
    const workspace = textOf(i.workspace)
    const chainId = textOf(i.chainId)
    const ticketId = textOf(i.ticketId)
    const base = { key, text, chainId: chainId || undefined, ticketId: ticketId || undefined }
    if (typeof d.injectOnce !== 'function') {
      lastError = 'no-injector'
      return { ok: false, code: 'no-injector', ...base }
    }
    // 注入目标=秘书会话（链 origin / 工单 origin / 显式传入），不猜总管。
    let target = textOf(i.secretarySessionId)
    if (target === '' && chainId !== '' && typeof d.secretaryOfChain === 'function') {
      try { target = textOf(d.secretaryOfChain(chainId)?.originSessionId) } catch { target = '' }
    }
    if (target === '') {
      lastError = 'no-secretary-session'
      traceFn(`progress skip ${key}: no secretary session`)
      return { ok: false, code: 'no-secretary-session', ...base }
    }
    try {
      const written = await d.injectOnce({
        workspace,
        point: 'PROG',
        key,
        subject: ticketId || chainId,
        ...(ticketId !== '' ? { ticketId } : {}),
        ...(chainId !== '' ? { chainId } : {}),
        targetSessionId: target,
        targetRole: 'secretary',
        text,
        // 链/工单都可存：优先工单（已有 flow.injections）；纯链级事件落 chain.injections。
        store: ticketId !== '' ? 'ticket' : 'chain',
        ...(textOf(i.senderSessionId) !== '' ? { senderSessionId: textOf(i.senderSessionId) } : {}),
      })
      if (written?.ok === true) {
        if (written.injected !== false) sent += 1
        return { ok: true, injected: written.injected !== false, deduped: written.reason === 'deduped', key: written.key ?? key, target: written.target ?? target, mode: written.mode, text }
      }
      // 注入失败 ⇒ 冷通道兜底（不改变幂等语义：injectOnce 失败记录可重试）。
      let cold = null
      if (typeof d.coldNotice === 'function') {
        try { cold = await d.coldNotice({ sessionId: target, text, hintSessionId: target }) } catch { cold = null }
      }
      lastError = written?.code ?? 'inject-failed'
      traceFn(`progress inject failed ${key}: ${lastError}${cold?.ok ? ` (cold mode=${cold.mode})` : ''}`)
      return { ok: false, code: lastError, cold: cold?.ok === true, ...base }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      traceFn(`progress failed ${key}: ${lastError}`)
      return { ok: false, code: 'internal', ...base }
    }
  }

  return {
    report,
    lastError: () => lastError,
    sentCount: () => sent,
    formatLine: buildProgressLine,
    keyOf: progressKeyOf,
    at: () => clock(),
  }
}

/** PROG 注入失败可见落账的注入记录上限（与 chain-driver INJECTION_LIMIT=24 同口径）。 */
export const PROGRESS_FAILURE_INJECTION_LIMIT = 24

/**
 * 早期版本 / 0.6.54 Ring1 [E9B]：**代码级进度注入执行体工厂**（生产 `index.js#emitProgress` 接线；可单测）。
 *
 * 职责（与 `createProgressTargetResolver` 组合）：
 *  ① 目标写死：先解析（显式最高 → 注入寻址单一来源）；
 *  ② 成功 ⇒ `report()`（复用 chainDriver.injectOnce 的幂等/冷唤醒；PROG 既有投递语义不变）；
 *  ③ 失败（多 root 无归属 `unattributed-multi-root` / 无 root `lead-session-missing` 等）⇒
 *     **零投递** + 既有可见通道落账（⛔ 不新增事件 kind）：
 *       - `ticket.flow.injections`（cap 24）/ `chain.injections` 写 `ok:false, delivered:false, error:code` 行；
 *       - `ticket.flow.lastInjection` / `chain.lastInjection` 三态可区分（`delivery:'failed'`）；
 *       - 审计事件 `chain/injection`（point=PROG, ok:false, delivered:false, error:code；与真投递同 kind）；
 *       - trace 一行（含 considered 候选轨迹摘要）；
 *     ⛔ 不调用任何注入通道（不投 A 也不投 B）、⛔ 不产生 pending 重试、⛔ 不写 delivered 假成功。
 *
 * @param {object} deps
 * @param {(input:object)=>Promise<object>} deps.report 进度投递（生产=`createProgressReporter().report`）
 * @param {(input:object)=>string} deps.keyOf 幂等键（生产=`createProgressReporter().keyOf`）
 * @param {(input:object)=>Promise<{ok:boolean, sessionId:string, source:string, code:string|null,
 *   ambiguous:boolean, considered:Array<object>}>} deps.resolveTarget 目标解析（生产=`createProgressTargetResolver`）
 * @param {(workspace:string, mutate:Function)=>Promise<any>} [deps.withState] 失败落账（票/链注入记录）
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent] 失败审计事件（既有 `chain/injection`）
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 * @returns {(input:object)=>Promise<object>}
 */
export function createProgressEmitter(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const reportFn = typeof d.report === 'function' ? d.report : undefined
  const keyOfFn = typeof d.keyOf === 'function' ? d.keyOf : progressKeyOf
  const resolveTargetFn = typeof d.resolveTarget === 'function' ? d.resolveTarget : undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowOf = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  // 早期版本 R1 T1：合并窗口参数**可注入**（单测用小窗口/假时钟；
  // 生产不传 ⇒ 默认 {@link PROGRESS_MERGE_WINDOW_MS}=5 分钟；⛔ 不新增 settings 键）。
  const mergeWindowMs = Number.isFinite(d.mergeWindowMs) && d.mergeWindowMs >= 0 ? d.mergeWindowMs : PROGRESS_MERGE_WINDOW_MS
  const clockMs = typeof d.nowMs === 'function' ? d.nowMs : () => Date.now()
  /** 窗口账本（进程内）：windowKey -> `{ lastInjectAtMs:number, suppressed:number }`；重启后退化为「首条即时」。 */
  const mergeWindows = new Map()

  /** 合并窗口键：同工作区 + 同链（无链=同票/同主体）内合并；不同链/票互不牵制。 */
  function mergeWindowKeyOf(i) {
    const scope = textOf(i.chainId) || textOf(i.ticketId) || textOf(i.subject) || '-'
    return `${textOf(i.workspace)}|${scope}`
  }

  /**
   * 同步窗口判定（**先占位再 await 注入**，避免并发重复叫醒）。
   *
   * @param {object} i 进度输入
   * @param {'critical'|'normal'} priority {@link progressPriorityOf}
   * @returns {{inject:boolean, mergedCount:number, windowKey:string, priority:string, previous?:object,
   *   suppressedInWindow?:number, windowRemainingMs?:number, windowElapsedMs?:number}}
   */
  function mergeVerdictOf(i, priority) {
    const nowMs = clockMs()
    const windowKey = mergeWindowKeyOf(i)
    const previous = mergeWindows.get(windowKey)
    // ① 关键事件：即时注入，并重置窗口基线（lead 刚被叫醒 ⇒ 紧随的非关键进度无需再叫）。
    if (priority === 'critical') {
      mergeWindows.set(windowKey, { lastInjectAtMs: nowMs, suppressed: previous?.suppressed ?? 0 })
      return { inject: true, mergedCount: 0, windowKey, priority, previous }
    }
    // ② 首次（无窗口账本）或 `mergeWindowMs<=0`（显式关闭合并，测试/运维口径）：即时注入。
    if (previous === undefined || mergeWindowMs <= 0) {
      mergeWindows.set(windowKey, { lastInjectAtMs: nowMs, suppressed: 0 })
      return { inject: true, mergedCount: 0, windowKey, priority, previous }
    }
    const elapsedMs = nowMs - previous.lastInjectAtMs
    // ③ 窗口已过：注入当前行，并带「窗口内合并 N 条」计数（合并视图）。
    if (elapsedMs >= mergeWindowMs) {
      mergeWindows.set(windowKey, { lastInjectAtMs: nowMs, suppressed: 0 })
      return { inject: true, mergedCount: previous.suppressed, windowKey, priority, previous, windowElapsedMs: elapsedMs }
    }
    // ④ 窗口内：静默（不注入=不叫醒 lead），只累计合并条数；随后落账本/审计（可见，⛔ 不丢）。
    const suppressed = previous.suppressed + 1
    mergeWindows.set(windowKey, { lastInjectAtMs: previous.lastInjectAtMs, suppressed })
    return { inject: false, mergedCount: 0, windowKey, priority, previous, suppressedInWindow: suppressed, windowRemainingMs: mergeWindowMs - elapsedMs }
  }

  /** 注入失败 ⇒ 回滚窗口占位（失败不吞窗口：下一条非关键仍可即时尝试，⛔ 不静默延迟 5 分钟）。 */
  function rollbackWindow(verdict, priority) {
    if (priority === 'critical') return
    if (verdict.previous === undefined) mergeWindows.delete(verdict.windowKey)
    else mergeWindows.set(verdict.windowKey, verdict.previous)
  }

  /**
   * 非关键被窗口抑制的行 ⇒ **账本/审计可见**（⛔ 不新增事件 kind；复用既有 `chain/injection`）。
   *
   * 落点（与既有失败路径同形、同 store 选择）：
   *  - `ticket.flow.injections`（cap 24，status:'merged'）/ `chain.injections[key]`（status:'merged'）；
   *  - 审计事件 `chain/injection`（point=PROG, mode:'merged', merged:true, delivered:false）；
   *  - trace 一行。
   * ⚠ `ok` 不写 true：`chainDriver.injectOnce` 幂等只认 `status==='sent' || ok===true`，
   * 合并行**不得**挡住同 key 后续真投递（否则丢消息）；`delivered:false` 如实标"未投递"。
   */
  async function recordMergedProgress(i, verdict, at) {
    const workspace = textOf(i.workspace)
    const ticketId = textOf(i.ticketId)
    const chainId = textOf(i.chainId)
    const key = keyOfFn(i)
    const row = {
      key,
      point: 'PROG',
      at,
      status: 'merged',
      ok: false,
      target: null,
      delivery: 'merged',
      delivered: false,
      mode: 'merged',
      reason: 'progress-merge-window',
    }
    if (typeof withStateFn === 'function' && (ticketId !== '' || chainId !== '')) {
      try {
        await withStateFn(workspace, (state) => {
          if (ticketId !== '' && isObject(state?.tickets) && isObject(state.tickets[ticketId])) {
            const ticket = state.tickets[ticketId]
            const flow = isObject(ticket.flow) ? ticket.flow : {}
            const rows = Array.isArray(flow.injections) ? [...flow.injections] : []
            const index = rows.findIndex((entry) => isObject(entry) && entry.key === key)
            if (index >= 0) rows[index] = row
            else rows.push(row)
            ticket.flow = { ...flow, injections: rows.slice(-PROGRESS_FAILURE_INJECTION_LIMIT) }
            ticket.updatedAt = at
            return true
          }
          if (chainId !== '' && isObject(state?.chains) && isObject(state.chains[chainId])) {
            const chain = state.chains[chainId]
            const injections = isObject(chain.injections) ? { ...chain.injections } : {}
            injections[key] = row
            chain.injections = injections
            chain.updatedAt = at
            return true
          }
          return false
        })
      } catch { /* 账本标记 best-effort */ }
    }
    if (typeof appendEventFn === 'function') {
      try {
        await appendEventFn(workspace, {
          kind: 'chain/injection',
          point: 'PROG',
          key,
          target: null,
          mode: 'merged',
          ok: true,
          delivered: false,
          merged: true,
          reason: 'progress-merge-window',
          ...(ticketId === '' ? {} : { ticketId }),
          ...(chainId === '' ? {} : { chainId }),
          at,
        })
      } catch { /* 事件 best-effort */ }
    }
    traceFn(`progress merged (not woken): key=${key} ticket=${ticketId || '-'} chain=${chainId || '-'} remaining=${verdict.windowRemainingMs ?? '-'}ms suppressed=${verdict.suppressedInWindow ?? '-'}`)
    return true
  }

  /**
   * 真注入（既有语义逐字保留）：目标解析成功 ⇒ `report()`；失败 ⇒ **零投递** + 既有事件/账本记录。
   * @param {object} i 进度输入
   * @returns {Promise<object>}
   */
  async function emitNow(i) {
    const workspace = textOf(i.workspace)
    if (typeof resolveTargetFn !== 'function') return { ok: false, code: 'no-target-resolver' }
    const resolved = await resolveTargetFn({ ...i, workspace })
    if (resolved?.ok === true && textOf(resolved.sessionId) !== '') {
      if (typeof reportFn !== 'function') return { ok: false, code: 'no-reporter' }
      return await reportFn({ ...i, secretarySessionId: resolved.sessionId, targetSource: textOf(resolved.source) })
    }
    // 可见失败：零投递 + 既有事件/账本记录（⛔ 不新增事件 kind）。
    const ticketId = textOf(i.ticketId)
    const chainId = textOf(i.chainId)
    const code = textOf(resolved?.code) || INJECTION_ADDRESS_MISSING_CODE
    const key = keyOfFn(i)
    const at = nowOf()
    const considered = Array.isArray(resolved?.considered) ? resolved.considered : []
    traceFn(`progress skipped: injection target unresolved key=${key} code=${code} ticket=${ticketId || '-'} chain=${chainId || '-'} considered=${JSON.stringify(considered.slice(-6))}`)
    const record = {
      key,
      point: 'PROG',
      at,
      status: 'failed',
      ok: false,
      target: null,
      delivery: 'failed',
      delivered: false,
      mode: 'skipped',
      error: code,
    }
    const face = { point: 'PROG', key, at, delivery: 'failed', delivered: false, code, target: null }
    if (typeof withStateFn === 'function' && (ticketId !== '' || chainId !== '')) {
      try {
        await withStateFn(workspace, (state) => {
          if (ticketId !== '' && isObject(state?.tickets) && isObject(state.tickets[ticketId])) {
            const ticket = state.tickets[ticketId]
            const flow = isObject(ticket.flow) ? ticket.flow : {}
            const rows = Array.isArray(flow.injections) ? [...flow.injections] : []
            const index = rows.findIndex((row) => isObject(row) && row.key === key)
            if (index >= 0) rows[index] = record
            else rows.push(record)
            ticket.flow = { ...flow, injections: rows.slice(-PROGRESS_FAILURE_INJECTION_LIMIT), lastInjection: face }
            ticket.updatedAt = at
            return true
          }
          if (chainId !== '' && isObject(state?.chains) && isObject(state.chains[chainId])) {
            const chain = state.chains[chainId]
            const injections = isObject(chain.injections) ? { ...chain.injections } : {}
            injections[key] = record
            chain.injections = injections
            chain.lastInjection = face
            chain.updatedAt = at
            return true
          }
          return false
        })
      } catch { /* 账本标记 best-effort */ }
    }
    if (typeof appendEventFn === 'function') {
      try {
        await appendEventFn(workspace, {
          kind: 'chain/injection',
          point: 'PROG',
          key,
          target: null,
          mode: 'skipped',
          ok: false,
          delivery: 'failed',
          delivered: false,
          error: code,
          ...(ticketId === '' ? {} : { ticketId }),
          ...(chainId === '' ? {} : { chainId }),
          ...(resolved?.ambiguous === true ? { ambiguous: true } : {}),
          at,
        })
      } catch { /* 事件 best-effort */ }
    }
    return { ok: false, code, ambiguous: resolved?.ambiguous === true, targetSource: '', considered }
  }

  return async function emitProgress(input = {}) {
    try {
      const i = isObject(input) ? input : {}
      const workspace = textOf(i.workspace)
      if (workspace === '') return { ok: false, code: 'no-workspace' }
      // 早期版本 R1 T1：① 关键事件（失败/needs_you/安装门/链终态）即时，免窗口；
      //              ② 非关键进度进合并窗口（窗口内静默+落账本；窗口外一条带合并计数）。
      const priority = progressPriorityOf(i)
      const verdict = mergeVerdictOf(i, priority)
      if (verdict.inject !== true) {
        await recordMergedProgress(i, verdict, nowOf())
        return {
          ok: true,
          merged: true,
          suppressed: true,
          priority,
          reason: 'progress-merge-window',
          windowKey: verdict.windowKey,
          suppressedCount: verdict.suppressedInWindow,
          windowRemainingMs: verdict.windowRemainingMs,
        }
      }
      const emitInput = verdict.mergedCount > 0 ? { ...i, mergedCount: verdict.mergedCount } : i
      const result = await emitNow(emitInput)
      if (result?.ok !== true) rollbackWindow(verdict, priority)
      return result
    } catch (error) {
      traceFn(`progress emit failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }
}
