// plugin/host/tools/hook-state.js — hook 表单例 + hook 异常诊断 + fireHook/fireHookResult
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （9365–9486），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { fail } from './args.js'

/**
 * M2 integration hooks (set by the Lead-owned `index.js` via `setToolHooks`
 * before `registerTicketTools`). Each hook is fail-soft: a throwing hook never
 * changes the tool's result. Hook names: ticketCreated / ticketStopped /
 * ticketRetried / chainCreated / chainStarted / chainStopped.
 *
 * 早期版本：`ticketCreated`/`ticketRetried` 的 payload 里
 * `ticket.route` 可能是 `'manager'`（秘书→总管的排链工单，§3.0 两级派单）；新增
 * `chainStopped` 供链结束 T1 清理（§3.6）。
 */
let toolHooks = {}

/** Replace the hook table; returns the table now in effect. */
export function setToolHooks(next) {
  toolHooks = next !== null && typeof next === 'object' ? next : {}
  return toolHooks
}

// ---------------------------------------------------------------------------
// Hook 诊断（进程内；⛔ 不新增 state/settings/事件 kind）
//
// `fireHook` 的既有契约不变（未接线/抛错 ⇒ `undefined`，调用方按旧口径 fail-soft）。
// 为让「未接线」与「抛错」可区分，本层额外记录最近一次抛出（hook 名 + error.name/message），
// 并按 `hook+error.name` 限流 trace 一行（60s）；trace 落点由装配注入（setHookTrace）。
// ---------------------------------------------------------------------------

/** 同一 `hook+error.name` 的 trace 限流窗口。 */
const HOOK_TRACE_THROTTLE_MS = 60_000
/** hook 错误文本上界（trace/返回体共用；⛔ 不带整栈）。 */
const HOOK_ERROR_TEXT_MAX = 300

/** hook 名 → 最近一次抛出 `{hookName, errorName, errorMessage, atMs}`。 */
const lastHookErrors = new Map()
/** `hook\0error.name` → 最近一次 trace 的毫秒时间（限流）。 */
const hookTraceSeenAt = new Map()
/** trace 落点（装配注入；缺省 ⇒ 不写）。 */
let hookTraceFn = () => {}

/**
 * 设置 hook 异常 trace 落点（进程级；缺省无操作）。
 * @param {(line:string, workspace?:string)=>void} fn 第二参=该 hook payload 里的 workspace（读不到 ⇒ undefined）
 */
export function setHookTrace(fn) {
  hookTraceFn = typeof fn === 'function' ? fn : () => {}
}

/** 该 hook 是否已接线（只读判断，⛔ 不调用）。 */
export function hasHook(name) {
  return typeof toolHooks?.[name] === 'function'
}

/** 最近一次 hook 抛出记录（未抛出 ⇒ null；返回副本）。 */
export function getLastHookError(name) {
  const row = lastHookErrors.get(name)
  return row === undefined ? null : { ...row }
}

/** 归一 hook 抛出文本：去本机绝对路径、限长（⛔ 不含用户原话/整栈）。 */
function hookErrorTextOf(error) {
  let errorName = 'Error'
  let errorMessage = ''
  try {
    errorName = typeof error?.name === 'string' && error.name !== '' ? error.name.slice(0, 60) : errorName
    const raw = typeof error?.message === 'string' ? error.message : String(error ?? '')
    errorMessage = raw.replace(/[A-Za-z]:\\[^\s"')]+/g, '<path>').slice(0, HOOK_ERROR_TEXT_MAX)
  } catch {
    errorMessage = 'unreadable-error'
  }
  return { errorName, errorMessage }
}

/** payload 里的 workspace（读不到/非法 ⇒ undefined；⛔ 不猜、不改 payload）。 */
function hookWorkspaceOf(payload) {
  try {
    const workspace = payload?.workspace
    return typeof workspace === 'string' && workspace.trim() !== '' ? workspace.trim() : undefined
  } catch {
    return undefined
  }
}

/** 记录一次 hook 抛出 + 限流 trace（失败吞掉；诊断绝不打断工具调用）。 */
function noteHookErrorOf(name, error, payload) {
  const text = hookErrorTextOf(error)
  const atMs = Date.now()
  lastHookErrors.set(name, { hookName: name, ...text, atMs })
  const key = `${name}\u0000${text.errorName}`
  const seenAt = hookTraceSeenAt.get(key)
  if (typeof seenAt === 'number' && atMs - seenAt < HOOK_TRACE_THROTTLE_MS) return
  hookTraceSeenAt.set(key, atMs)
  if (hookTraceSeenAt.size > 50) {
    const oldest = hookTraceSeenAt.keys().next()
    if (oldest.done !== true) hookTraceSeenAt.delete(oldest.value)
  }
  try {
    hookTraceFn(`hook ${name} threw ${text.errorName}: ${text.errorMessage}`, hookWorkspaceOf(payload))
  } catch {
    /* diagnostics must never break tool calls */
  }
}

/**
 * Invoke one hook and report the transport outcome (never throws).
 * @returns {Promise<{wired:boolean, ok:boolean, value?:unknown, errorName?:string, errorMessage?:string}>}
 */
async function fireHookResult(name, payload) {
  const fn = toolHooks?.[name]
  if (typeof fn !== 'function') return { wired: false, ok: false }
  try {
    return { wired: true, ok: true, value: await fn(payload) }
  } catch (error) {
    noteHookErrorOf(name, error, payload)
    return { wired: true, ok: false, ...hookErrorTextOf(error) }
  }
}

/** Invoke one hook if registered; never throws. */
async function fireHook(name, payload) {
  const result = await fireHookResult(name, payload)
  return result.ok ? result.value : undefined
}


export { toolHooks, fireHookResult, fireHook }
