/**
 * time.js — 早期版本 R7-B2 / M-03
 *
 * **时间/日期 helper 单一来源**（原 9+ 份本地副本收口；status-normalize re-export 同源）：
 *  - `toMs(value)`：毫秒时间解析（number / Date / 非空 string ⇒ ms；非法 ⇒ undefined，⛔ 不猜）。
 * 语义 = 旧 status-normalize.toMs **补 Date 支持**（吸收 scopes/escalation/idle-activation/watchdog
 * 等副本的 Date 分支；number/string 口径逐字不变）。
 *  - `dayStamp(date)`：本地日期 `YYYY-MM-DD`（旧 status-normalize.dayStamp 逐字保留：调用方保证 Date）。
 *  - `localDateOf(now)`：本地日期 `YYYY-MM-DD`，now 可注入（Date/string/number/undefined；非法 ⇒ 当前时间）。
 * 吸收 ledger-archive/artifact-retention/compression-observability/archive-store/docs-tidy/panel-organize/
 *    memory 各副本**逐字语义**（非法 ⇒ 当前时间，本地时区）。
 *  - `nowDateOf(input)`：now 入参归一（Date/string/number/函数/undefined ⇒ Date；非法 ⇒ 当前时间）。
 * 吸收 ledger-archive.nowDateOf / artifact-retention.nowOf / panel-organize.nowOf 三份同构副本。
 *
 * 约束：**零 import**（leaf 模块；status-normalize 可安全 re-export，不引入环）。
 */

/**
 * 毫秒时间解析（number / Date / 非空 string ⇒ ms；非法 ⇒ undefined）。
 * @param {unknown} value
 * @returns {number|undefined}
 */
export function toMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isNaN(ms) ? undefined : ms
  }
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  return undefined
}

/** 本地日期 `YYYY-MM-DD`（入参须为 Date；与 早期版本 status-normalize.dayStamp 逐字同口径）。 */
export function dayStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/**
 * now 入参归一（Date/字符串/数字/函数/undefined ⇒ Date；非法 ⇒ 当前时间）。
 * 早期版本 R7-B2：吸收 ledger-archive.nowDateOf / artifact-retention.nowOf / panel-organize.nowOf 三份副本。
 * @param {unknown} input
 * @returns {Date}
 */
export function nowDateOf(input) {
  if (typeof input === 'function') {
    try {
      const value = input()
      if (value instanceof Date && Number.isFinite(value.getTime())) return value
    } catch {
      /* fall through */
    }
    return new Date()
  }
  if (input instanceof Date && Number.isFinite(input.getTime())) return input
  if (typeof input === 'string' || typeof input === 'number') {
    const date = new Date(input)
    if (Number.isFinite(date.getTime())) return date
  }
  return new Date()
}

/**
 * 本地日期 `YYYY-MM-DD`（now 可注入；非法 ⇒ 当前时间）。
 * 早期版本 R7-B2：吸收 archive/docs-tidy/compression-observability/artifact-retention/panel-organize/memory
 * 各 `localDateOf` 副本的逐字语义（旧副本均带「非法 ⇒ 当前时间」兜底）。
 * @param {unknown} [now]
 * @returns {string}
 */
export function localDateOf(now) {
  const safe = nowDateOf(now)
  const pad = (value) => String(value).padStart(2, '0')
  return `${safe.getFullYear()}-${pad(safe.getMonth() + 1)}-${pad(safe.getDate())}`
}
