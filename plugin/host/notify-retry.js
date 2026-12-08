import { textOf } from './status-normalize.js'
/**
 * notify-retry.js — 早期版本 / 0.6.34 Ring1 A①
 *
 * 背景（真机事故）：per-ticket 强轮换重建总管后，向**新注册的 cold 总管会话**注入状态卡/通知时返回
 * `cold-unresolvable`（`send_message requires another agent in the subagent tree`；`_tmp/plugin-apply.log`
 * 早期/10:55:49 两行）——旧实现 `coldNotice` 只投一次、失败只 trace 永不抛 ⇒
 * 首次通知丢、总管未收到上下文即被派单审阅，**静默**依赖后续事件重试。
 *
 * 本模块 = 可注入的「重试注入」helper（不新增设置/state 字段）：
 *  - 退避 `300ms / 1200ms / 3000ms`，最多重试 3 次（首次立即试 + 3 次重试 = 最多 4 次尝试）；
 *  - **命中即停**（某次 ok=true 立即返回，不再等待后续退避）；
 *  - `scheduleRetry` 可注入 ⇒ 单测同步推进（不真等 4.5s）；
 *  - 重试耗尽 ⇒ 返回 `{ok:false, degraded:true, attempts, code, ...}`，**永不抛**，由调用方落
 * 降级三落点（票 note / 通知秘书 / 结构化 trace `notice cold retry degraded session attempts code`）。
 *
 * 零 `@deepseek-ai/*` import；注入 IO；永不抛。
 */

/** 重试退避（ms；下标 = 第 N 次重试）。 */
export const NOTICE_RETRY_DELAYS_MS = Object.freeze([300, 1200, 3000])
/** 默认最多重试次数（不含首次尝试）。 */
export const NOTICE_RETRY_MAX_RETRIES = 3

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * 早期版本 / 0.6.39 Ring1 A3：失败尝试码聚合（`[{attempt, code}]` → `{code: count}`；有界）。
 * @param {Array<{code?:string}>} attemptCodes
 * @returns {Object<string, number>}
 */
export function attemptsByCodeOf(attemptCodes) {
  /** @type {Object<string, number>} */
  const counts = {}
  for (const row of Array.isArray(attemptCodes) ? attemptCodes : []) {
    const code = textOf(row?.code) || 'unknown'
    counts[code] = (counts[code] ?? 0) + 1
  }
  return counts
}

/**
 * 默认退避等待：`setTimeout` + `unref`（不阻进程退出；不阻塞前台工具调用）。
 * @param {number} delayMs
 * @returns {Promise<void>}
 */
export function defaultScheduleRetry(delayMs) {
  return new Promise((resolve) => {
    const wait = Number.isFinite(delayMs) && delayMs > 0 ? delayMs : 0
    try {
      const timer = setTimeout(resolve, wait)
      if (typeof timer?.unref === 'function') timer.unref()
    } catch {
      resolve()
    }
  })
}

/**
 * 创建「可重试注入器」。
 *
 * @param {object} deps
 * @param {(input:object)=>Promise<{ok?:boolean, mode?:string, code?:string, message?:string}>} deps.attempt
 * 真实注入（如 `createColdNoticeSender` 返回的 coldNotice）；永不抛更安全（抛错按失败处理）。
 * @param {(delayMs:number, meta?:object)=>Promise<any>} [deps.scheduleRetry] 退避等待（测试注入同步实现）
 * @param {number[]} [deps.delaysMs] 覆盖退避序列（默认 `NOTICE_RETRY_DELAYS_MS`）
 * @param {number} [deps.maxRetries] 覆盖最大重试次数（默认 `NOTICE_RETRY_MAX_RETRIES`）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {{injectWithRetry:(input:object)=>Promise<object>}}
 */
export function createRetryInjector(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const attemptFn = typeof d.attempt === 'function' ? d.attempt : undefined
  const scheduleRetry = typeof d.scheduleRetry === 'function' ? d.scheduleRetry : defaultScheduleRetry
  const delays = Array.isArray(d.delaysMs) && d.delaysMs.length > 0 ? d.delaysMs.slice() : NOTICE_RETRY_DELAYS_MS.slice()
  const maxRetries = Number.isInteger(d.maxRetries) && d.maxRetries >= 0 ? d.maxRetries : NOTICE_RETRY_MAX_RETRIES
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  /**
   * G-P1-sleep：卸载取消标记。
   * 退避等待是 `await setTimeout`（非 fire-and-forget），但**等待结束后仍会重试注入** ⇒
   * 插件热关后必须能取消，避免"卸载后仍发通知"。cancel() 后：等待结束/下次尝试前直接返回
   * `{ok:false, cancelled:true}`，不再调用 attempt，也不发降级通知。
   */
  let cancelled = false

  /**
   * 带退避重试地注入一次文本（命中即停）。
   *
   * @param {object} input `{sessionId, text, hintSessionId?}`（透传给 `attempt`）
   * @returns {Promise<{ok:boolean, mode?:string, attempts:number, retries:number, delaysMs:number[],
   *   degraded?:boolean, code?:string, message?:string}>}
   */
  async function injectWithRetry(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = textOf(i.sessionId)
    const cancelledResult = (attempts, delaysUsed) => ({
      ok: false,
      degraded: true,
      cancelled: true,
      attempts,
      retries: Math.max(0, attempts - 1),
      delaysMs: delaysUsed.slice(),
      code: 'cancelled',
    })
    if (cancelled === true) return cancelledResult(0, [])
    if (attemptFn === undefined) {
      traceFn(`notice cold retry unavailable session=${sessionId}: no-attempt`)
      return { ok: false, degraded: true, attempts: 0, retries: 0, delaysMs: [], code: 'no-attempt' }
    }
    const delaysUsed = []
    let attempts = 0
    let last
    // 早期版本 Ring1 A3：逐次失败码（最终降级 ⇒ attemptsByCode 聚合事件；成功 ⇒ 只 trace 不计失败）。
    const attemptCodes = []
    for (let retry = 0; retry <= maxRetries; retry += 1) {
      if (retry > 0) {
        const rawDelay = delays[retry - 1]
        const delay = Number.isFinite(rawDelay) && rawDelay > 0 ? rawDelay : delays[delays.length - 1]
        delaysUsed.push(delay)
        try {
          await scheduleRetry(delay, { attempt: attempts + 1, sessionId })
        } catch (error) {
          traceFn(`notice cold retry wait failed session=${sessionId} allow=${retry}: ${String(error)}`)
        }
      }
      // 卸载取消：退避等待结束后、真正注入前检查（热关后不再发通知）。
      if (cancelled === true) {
        traceFn(`notice cold retry cancelled session=${sessionId} attempts=${attempts} (plugin disposed)`)
        return cancelledResult(attempts, delaysUsed)
      }
      attempts += 1
      try {
        last = await attemptFn(i)
      } catch (error) {
        last = { ok: false, code: 'cold-send-failed', message: error instanceof Error ? error.message : String(error) }
      }
      if (isObject(last) && last.ok === true) {
        if (attempts > 1) traceFn(`notice cold retry hit session=${sessionId} attempts=${attempts}`)
        return {
          ok: true,
          mode: textOf(last.mode) || 'cold',
          attempts,
          retries: attempts - 1,
          delaysMs: delaysUsed,
          attemptCodes: attemptCodes.slice(),
        }
      }
      const code = textOf(last?.code) || 'unknown'
      attemptCodes.push({ attempt: attempts, code })
      if (retry < maxRetries) traceFn(`notice cold retry failed session=${sessionId} attempt=${attempts} code=${code}`)
    }
    // 重试耗尽 ⇒ 结构化降级结果（不静默、不抛；调用方落 note/通知/事件）。
    const code = textOf(last?.code) || 'cold-retry-exhausted'
    // 固定口径 trace 行保持不变（m42 等既有消费方按原文断言）；逐次失败码另起一行（A3 聚合可见性）。
    traceFn(`notice cold retry degraded session=${sessionId} attempts=${attempts} code=${code}`)
    if (attemptCodes.length > 0) {
      traceFn(`notice cold retry codes session=${sessionId} attempts=${attempts} codes=${JSON.stringify(attemptsByCodeOf(attemptCodes))}`)
    }
    return {
      ok: false,
      degraded: true,
      attempts,
      retries: attempts - 1,
      delaysMs: delaysUsed,
      code,
      attemptCodes,
      attemptsByCode: attemptsByCodeOf(attemptCodes),
      ...(textOf(last?.message) === '' ? {} : { message: textOf(last.message) }),
    }
  }

  /** 卸载取消（幂等；调用后不再发起新尝试/不返回降级通知，只返回 cancelled 结果）。 */
  injectWithRetry.cancel = () => {
    cancelled = true
    return true
  }
  /** 只读取消状态（诊断/测试用）。 */
  injectWithRetry.isCancelled = () => cancelled === true

  return { injectWithRetry }
}
