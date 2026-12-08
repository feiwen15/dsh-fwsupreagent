import { textOf } from './status-normalize.js'
/**
 * turn-errors.js — 早期版本 / 0.6.31 Ring2 ⑱
 *
 * 总管回合异常（MALFORMED_RESPONSE 等）检测 + 兜底：**纯规则 + 注入 IO**。
 *
 * 真机证据（lead 解码总管会话日志）：66 turn 中 64 正常（每回合一条收尾汇报），2 个以
 * `MALFORMED_RESPONSE`（tool input invalid JSON）异常结束且无收尾：turn 31（05:20:31Z）、
 * turn 65（11:59:39Z = 建 C-010 失败那次）⇒ 不是不汇报，是模型偶发工具调用 JSON 损坏导致回合异常终止，
 * 插件此前不感知/不重试/不通知。
 *
 * 设计（设计稿 §9.1）：
 *  a) host 监听 `turn/end`（session 事件，reason.kind==='error'）与 `agent/error`；仅 manager 会话；
 *     event `manager/turn-error` + trace；fail-soft 永不抛。
 *  b) 首次异常自动注入该总管一行「上轮异常中断（code），请先补一行状态…」；**每错误最多 1 次自动重试**
 *     （幂等键=sessionId+turn+code；冷却）。
 *  c) 连续 2 次 ⇒ 不重试：注入秘书一行「总管回合异常未汇报：code；已重试/需人工」+ 看板 attention
 *     （复用 ⑬ 三落点：state.watchdog.alerts + `watchdog/alert` 事件）。
 *  d) prompts/口径：「每回合结束必须有且仅有一条面向秘书的收尾汇报」。
 *
 * 约束：零 `@deepseek-ai/*` import；纯函数 + 注入 IO；不抛。
 */

/** 回合异常事件 kind（审计事件）。 */
export const MANAGER_TURN_ERROR_EVENT = 'manager/turn-error'

/** 单错误最多自动重试次数（设计要求：最多 1 次）。 */
const TURN_ERROR_MAX_RETRIES = 1

/** 连续异常升级阈值（连续 2 次 ⇒ 不重试、通知秘书 + attention）。 */
export const TURN_ERROR_CONSECUTIVE_LIMIT = 2

/** 同一错误去重/冷却窗口（同一 turn 重复事件只处理一次；跨 turn 冷却 10min）。 */
const TURN_ERROR_COOLDOWN_MS = 10 * 60 * 1000

/** 已知 LlmFailure code 提示（未知 code 原样展示，不猜）。 */
const KNOWN_CODES = Object.freeze({
  MALFORMED_RESPONSE: '模型工具调用返回的 JSON 损坏',
  CONTEXT_OVERFLOW: '上下文超限',
  RATE_LIMIT: '限流',
  TIMEOUT: '请求超时',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const numberAt = (value) => (Number.isInteger(value) && value >= 0 ? value : undefined)

/**
 * 归一化一个 `turn/end` 异常（会话事件）：
 *   `{type:'turn/end', data:{turn, reason:{kind:'error', error:{code?,message?}}}}`
 * 非异常（completed/interrupted/未知）⇒ null。
 * @param {object} event 会话事件
 * @returns {{code:string, message:string, turn:number|undefined}|null}
 */
export function turnErrorOfSessionEvent(event) {
  try {
    if (!isObject(event) || event.type !== 'turn/end' || !isObject(event.data)) return null
    const reason = event.data.reason
    if (!isObject(reason) || reason.kind !== 'error') return null
    const failure = isObject(reason.error) ? reason.error : undefined
    const code = textOf(failure?.code) || 'UNKNOWN'
    const message = textOf(failure?.message) || textOf(failure?.reason) || ''
    return { code, message, turn: numberAt(event.data.turn) }
  } catch {
    return null
  }
}

/**
 * 归一化 `agent/error` 事件：`{agent, turn, step, error}`。
 * @param {object} payload
 * @returns {{sessionId:string, code:string, message:string, turn:number|undefined, step:number|undefined}|null}
 */
export function turnErrorOfAgentError(payload) {
  try {
    if (!isObject(payload)) return null
    const agent = payload.agent
    const sessionId = textOf(agent?.session?.header?.id) || textOf(agent?.session?.id) || textOf(agent?.id)
    const error = payload.error
    let code = 'UNKNOWN'
    let message = ''
    if (isObject(error)) {
      code = textOf(error.code) || textOf(error.failure?.code) || code
      message = textOf(error.message) || textOf(error.failure?.message) || ''
    } else if (error instanceof Error) {
      message = textOf(error.message)
      code = textOf(error.code) || code
    } else if (typeof error === 'string') {
      message = textOf(error)
    }
    if (sessionId === '' && code === 'UNKNOWN' && message === '') return null
    return { sessionId, code, message, turn: numberAt(payload.turn), step: numberAt(payload.step) }
  } catch {
    return null
  }
}

/** code 的中文说明（未知 ⇒ 原样，不猜）。早期版本 / F9-C R4：只认自有键（原型键不误命中）。 */
export function describeTurnErrorCode(code) {
  const key = textOf(code)
  if (key === '') return '未知错误'
  return (Object.hasOwn(KNOWN_CODES, key) ? KNOWN_CODES[key] : undefined) ?? key
}

/**
 * 纯内存去重/计数跟踪器（进程内；`maxEntries` 上限防膨胀）。
 * - 同一 (sessionId, turn, code) 只处理一次（重复事件/双通道 turn/end+agent/error 去重）；
 * - 记录每会话**连续**异常次数（成功后需调用 `noteSuccess(sessionId)` 清零）；
 * - 冷却：同一会话同一 code 在 `cooldownMs` 内不重复自动重试（仅计数）。
 */
export function createTurnErrorTracker(options = {}) {
  const opts = isObject(options) ? options : {}
  const cooldownMs = Number.isFinite(opts.cooldownMs) && opts.cooldownMs > 0 ? opts.cooldownMs : TURN_ERROR_COOLDOWN_MS
  const maxEntries = Number.isInteger(opts.maxEntries) && opts.maxEntries > 0 ? opts.maxEntries : 200
  const seen = new Map() // key -> {at, retried, escalated}
  const consecutive = new Map() // sessionId -> count
  const lastCode = new Map() // sessionId -> {code, at}
  let seq = 0

  const keyOf = (sessionId, turn, code) => `${sessionId}|${typeof turn === 'number' ? turn : '-'}|${code || 'UNKNOWN'}`

  /**
   * 决定一个异常要做什么。
   * @param {{sessionId:string, code?:string, turn?:number, step?:number, now?:number}} input
   * @returns {{action:'retry'|'escalate'|'dedupe'|'ignore', consecutive:number, retried:boolean, key:string}}
   */
  function decide(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = textOf(i.sessionId)
    const code = textOf(i.code) || 'UNKNOWN'
    const nowMs = Number.isFinite(i.now) ? i.now : Date.now()
    if (sessionId === '') return { action: 'ignore', consecutive: 0, retried: false, key: '-' }
    const key = keyOf(sessionId, i.turn, code)
    const previous = seen.get(key)
    const currentCount = consecutive.get(sessionId) ?? 0
    // 同一 (sessionId,turn,code) 的重复事件（turn/end 与 agent/error 双通道）⇒ 去重，不再累加连续计数。
    if (isObject(previous)) return { action: 'dedupe', consecutive: Math.max(1, currentCount), retried: previous.retried === true, key }
    const count = currentCount + 1
    consecutive.set(sessionId, count)
    const last = lastCode.get(sessionId)
    const cooled = isObject(last) && last.code === code && nowMs - last.at < cooldownMs
    const maxRetries = Number.isInteger(opts.maxRetries) && opts.maxRetries >= 0 ? opts.maxRetries : TURN_ERROR_MAX_RETRIES
    const limit = Number.isInteger(opts.consecutiveLimit) && opts.consecutiveLimit > 0 ? opts.consecutiveLimit : TURN_ERROR_CONSECUTIVE_LIMIT
    const retried = cooled ? (isObject(previous) ? previous.retried === true : false) : false
    // 连续 ≥2 次 ⇒ 不重试、升级秘书 + attention；否则每错误最多重试 maxRetries 次。
    const action = count >= limit ? 'escalate' : (retried ? 'escalate' : 'retry')
    seen.set(key, { at: nowMs, retried: action === 'retry' || retried, escalated: action === 'escalate' })
    lastCode.set(sessionId, { code, at: nowMs })
    prune()
    return { action, consecutive: count, retried: action === 'retry' || retried, key }
  }

  /** 会话成功（正常回合结束）⇒ 清连续计数（不升级已见 key）。 */
  function noteSuccess(sessionId) {
    const id = textOf(sessionId)
    if (id !== '') {
      consecutive.delete(id)
      lastCode.delete(id)
    }
  }

  /** 只读视图（诊断/测试）。 */
  function snapshot() {
    return {
      sessions: Object.fromEntries([...consecutive.entries()]),
      seen: seen.size,
    }
  }

  /** 重置（测试隔离用；生产不调用）。 */
  function reset() {
    seen.clear()
    consecutive.clear()
    lastCode.clear()
  }

  function prune() {
    if (seen.size <= maxEntries) return
    const keys = [...seen.keys()]
    for (const key of keys.slice(0, keys.length - maxEntries)) seen.delete(key)
  }

  return { decide, noteSuccess, snapshot, reset, keyOf }
}

/** 注入总管的重试提示（一行）。 */
export function buildManagerRetryText(code, message) {
  const desc = describeTurnErrorCode(code)
  const extra = textOf(message) === '' ? '' : `：${textOf(message).slice(0, 120)}`
  return `【回合异常】上轮异常中断（${textOf(code) || 'UNKNOWN'}，${desc}${extra}）。请先补一行状态（把未完成步骤/下一步写清）再继续；不要重复已完成步骤。`
}

/** 通知秘书的升级文案（一行）。 */
export function buildSecretaryEscalationText(input = {}) {
  const i = isObject(input) ? input : {}
  const code = textOf(i.code) || 'UNKNOWN'
  const consecutive = Number.isInteger(i.consecutive) ? i.consecutive : 2
  const name = textOf(i.managerName) || textOf(i.sessionId) || '总管'
  const trail = textOf(i.message) === '' ? '' : `；末次：${textOf(i.message).slice(0, 120)}`
  return `【总管回合异常未汇报】${name} 连续 ${consecutive} 轮异常（${code}，${describeTurnErrorCode(code)}）${trail}；已自动重试/需人工：请检查该总管会话并决定重派或接手。`
}

/** 看板 attention 用的告警行（⑬ 三落点：state.watchdog.alerts 同形状）。 */
export function buildTurnErrorWatchdogAlert(input = {}) {
  const i = isObject(input) ? input : {}
  const code = textOf(i.code) || 'UNKNOWN'
  const sessionId = textOf(i.sessionId)
  return {
    key: `manager-turn-error:${sessionId || '-'}:${code}`,
    kind: 'manager-turn-error',
    severity: 'warning',
    workspace: textOf(i.workspace) || undefined,
    sessionId: sessionId || undefined,
    ticketId: textOf(i.ticketId) || null,
    chainId: textOf(i.chainId) || null,
    ageMs: 0,
    message: buildSecretaryEscalationText(i),
    suggestAction: '检查该总管会话（读其最后回合），必要时重派/重建总管；看板可停止相关工单',
    at: textOf(i.at) || new Date().toISOString(),
  }
}
