// plugin/host/tools/args.js — 共享参数校验/失败整形（ToolFailure/fail/stringArg/enumArg/intArg/sessionIdOf/LIMITS/状态枚举）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （301–445），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import * as followups from '../chain-followups.js'

/** Fallback status set if `tickets.TICKET_STATUS` is absent/malformed（R2 六态口径：无 stopped）。 */
const DEFAULT_TICKET_STATUS = Object.freeze(['queued', 'running', 'paused', 'needs_you', 'done', 'abandoned'])

/** Retry is only meaningful from these states (实现稿 §3.2；R2 六态口径：paused 走 resume). */
const RETRYABLE_STATUS = Object.freeze(['done', 'needs_you'])

/** Input length caps, so a model cannot write a huge state document. */
const LIMITS = Object.freeze({
  title: 200,
  task: 8000,
  verbatim: 8000,
  delivery: 2000,
  note: 4000,
  reason: 500,
  // 早期版本 Ring2 B2：单链计划环数上限与 chain.js 单一来源（chain_create 与 chain_append 同口径）。
  chainTasks: chains.CHAIN_TASKS_LIMIT,
  // 总管名（`manager` / `manager-<链号>`，lower-kebab ≤64）。
  manager: 64,
  // 审阅结论（approve/reject 的 note）与覆盖测试项数量上限。
  reviewNote: 2000,
  reviewTests: 20,
  // 审阅符合度表（compliance）条目上限（每条 item ≤300、note ≤500）。
  reviewCompliance: 50,
  // 链 followups 字段上限（与 chain-followups.js 的 FOLLOWUP_LIMITS 一致）。
  followupContent: 1000,
  followupBatch: 200,
  followupNote: 500,
})

// ---------------------------------------------------------------------------
// errors / argument validation
// ---------------------------------------------------------------------------

/** Expected, model-readable tool failure. */
class ToolFailure extends Error {
  /**
   * @param {string} code stable `<domain>/<reason>` code
   * @param {string} message one sentence for the model
   * @param {object} [extra] optional additive payload fields (e.g. `{suggestedId}`；缺省 ⇒ 旧失败载荷逐字不变)
   */
  constructor(code, message, extra) {
    super(message)
    this.name = 'ToolFailure'
    this.code = code
    // 早期版本 R4：失败结果的**可选附加字段**（如 suggestedId）。
    // 只接受普通对象；缺省不设 ⇒ errorPayload 输出与旧版逐字一致。
    if (extra !== null && typeof extra === 'object' && !Array.isArray(extra)) this.extra = extra
  }
}

/** Throw a normalized tool failure. */
function fail(code, message, extra) {
  throw new ToolFailure(code, message, extra)
}

/** Convert any thrown value into the tool contract's JSON failure. */
function errorPayload(error) {
  if (error instanceof ToolFailure) {
    return {
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.extra !== undefined ? error.extra : {}),
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  // 早期版本 / v1 兼容退役 R2：
  // StorageError 等**带命名空间 code**（含 `/`）的错误必须保留原 code + 结构化字段
  // （否则 `state/schema-v1-requires-migration` 会降级成 `superagent/internal`，迁移指北丢失）。
  const coded = error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.includes('/')
  if (coded) {
    const payload = { ok: false, code: error.code, message: message || 'internal error' }
    let projected = {}
    if (typeof error.toJSON === 'function') {
      try {
        const value = error.toJSON()
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) projected = value
      } catch { projected = {} }
    }
    for (const [key, value] of Object.entries(projected)) {
      if (key === 'ok' || key === 'code' || key === 'message' || value === undefined) continue
      payload[key] = value
    }
    return payload
  }
  return { ok: false, code: 'superagent/internal', message: message || 'internal error' }
}

/** Bounded, JSON-safe copy of a successful result (tool results must be JSON). */
function plain(value) {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return { ok: false, code: 'superagent/not-serializable', message: 'result was not JSON-serializable' }
  }
}

/** Read one argument as a trimmed string. */
function stringArg(args, name, { required = false, fallback = '', max = 1000 } = {}) {
  const raw = args?.[name]
  if (raw === undefined || raw === null || raw === '') {
    if (required) fail('superagent/invalid-args', `\`${name}\` is required`)
    return fallback
  }
  if (typeof raw !== 'string') fail('superagent/invalid-args', `\`${name}\` must be a string`)
  const text = raw.trim()
  if (text === '') {
    if (required) fail('superagent/invalid-args', `\`${name}\` must not be empty`)
    return fallback
  }
  if (text.length > max) fail('superagent/invalid-args', `\`${name}\` is too long (max ${max} characters)`)
  return text
}

/** Read one argument restricted to a closed set of values. */
function enumArg(args, name, allowed, { required = false, fallback } = {}) {
  const raw = args?.[name]
  if (raw === undefined || raw === null || raw === '') {
    if (required) fail('superagent/invalid-args', `\`${name}\` is required`)
    return fallback
  }
  if (typeof raw !== 'string' || !allowed.includes(raw)) {
    fail('superagent/invalid-args', `\`${name}\` must be one of: ${allowed.join(', ')}`)
  }
  return raw
}

/** Read one optional positive integer argument. */
function intArg(args, name, { min = 1, max = 500, fallback } = {}) {
  const raw = args?.[name]
  if (raw === undefined || raw === null || raw === '') return fallback
  const value = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    fail('superagent/invalid-args', `\`${name}\` must be an integer between ${min} and ${max}`)
  }
  return value
}

/** Calling Session id (used as `originSessionId` and in event rows). */
function sessionIdOf(exec) {
  const id = exec?.agent?.session?.id ?? exec?.agent?.id
  return typeof id === 'string' && id !== '' ? id : null
}


export { DEFAULT_TICKET_STATUS, RETRYABLE_STATUS, LIMITS, ToolFailure, fail, errorPayload, plain, stringArg, enumArg, intArg, sessionIdOf }
