/**
 * noise.js — 信息降噪统一口径（早期版本/R2 C；按用户要求）。
 *
 * 口径（与 早期版本 P5 / 早期版本 C9b / 早期版本降噪同源）：
 * 汇报/链注入/看板/交接统一「**短标题（≤24 汉字）+ 计数 + 指针**」；长文只进账本/文件
 *  （state/details/事件 JSONL）；同一事项只出现一处（同键去重），事件/行数带上限。
 *
 * 纯函数、零 import、永不抛（脏输入 ⇒ 空串/空数组）。⛔ 不删任何账本字段，只压缩**渲染/注入**路径。
 */

/** 短标题上限（≤24 汉字，首句优先；与 escalation/watchdog 同口径）。 */
export const SHORT_TITLE_MAX = 24
/** 单行注入/汇报硬上限（字符；超出截断加 …；指针放行尾不进截断）。 */
export const ONE_LINE_MAX = 240
/** 事件类目在汇报里显示的上限（超出折叠为「…还有 N 类」）。 */
export const EVENT_KINDS_CAP = 20
/** 同键去重保留上限（防止长尾无限增长）。 */
export const NOISE_ROWS_CAP = 50

const textOf = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')

/**
 * 压成一行短标题：首句优先（。！？；\n 为界），超长截断加 `…`。
 * @param {unknown} value
 * @param {number} [max]
 * @returns {string}
 */
export function shortTitleOf(value, max = SHORT_TITLE_MAX) {
  const limit = Number.isInteger(max) && max > 3 ? max : SHORT_TITLE_MAX
  const text = textOf(value)
  if (text === '') return ''
  // 首句优先，但保留句末标点（`？`/`。` 等是语义的一部分，截掉会改变原意）。
  const first = (text.match(/^[^。！？;；\n]*[。！？;；]?/)?.[0] ?? text).trim() || text
  const cut = first.length > limit ? `${first.slice(0, limit - 1)}…` : first
  return cut
}

/**
 * 「短标题 + 计数 + 指针」一行（注入/汇报统一形状）。
 * @param {{title?:unknown, count?:number, pointer?:unknown, max?:number}} [input]
 * @returns {string}
 */
export function countedPointerLine(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const title = shortTitleOf(source.title)
  const count = Number.isFinite(source.count) && source.count >= 0 ? Math.floor(source.count) : null
  const pointer = textOf(source.pointer)
  const parts = []
  if (title !== '') parts.push(title)
  if (count !== null) parts.push(`${count} 项`)
  if (pointer !== '') parts.push(`→ ${pointer}`)
  if (parts.length === 0) return ''
  const line = parts.join(' · ')
  const max = Number.isInteger(source.max) && source.max > 20 ? source.max : ONE_LINE_MAX
  if (line.length <= max) return line
  // 指针优先保留：超限时只截断标题段。
  if (pointer !== '') {
    const tail = ` → ${pointer}`
    return `${line.slice(0, Math.max(1, max - tail.length - 1))}…${tail}`
  }
  return `${line.slice(0, max - 1)}…`
}

/**
 * 同键去重 + 条数上限（看板/事件/交接列表共用）。
 * @param {Array<object>} rows
 * @param {{ keyOf?:Function, cap?:number, now?:string }} [options]
 * @returns {{rows:Array<object>, deduped:number, dropped:number}}
 */
export function dedupeAndCapRows(rows, options = {}) {
  try {
    const source = Array.isArray(rows) ? rows : []
    const keyOf = typeof options.keyOf === 'function' ? options.keyOf : (row) => (row !== null && typeof row === 'object' ? JSON.stringify(row) : String(row))
    const cap = Number.isInteger(options.cap) && options.cap > 0 ? options.cap : NOISE_ROWS_CAP
    const seen = new Set()
    const kept = []
    let deduped = 0
    for (const row of source) {
      if (row === null || typeof row !== 'object') continue
      const key = String(keyOf(row))
      if (seen.has(key)) { deduped += 1; continue }
      seen.add(key)
      kept.push(row)
    }
    const dropped = Math.max(0, kept.length - cap)
    return { rows: kept.slice(0, cap), deduped, dropped }
  } catch {
    return { rows: [], deduped: 0, dropped: 0 }
  }
}

/**
 * 事件类目折叠（汇报「事件」表；只压缩渲染，不改 events.jsonl）。
 * @param {Array<{kind?:string,count?:number}>} rows
 * @param {number} [cap]
 * @returns {{rows:Array<object>, hidden:number}}
 */
export function capEventKinds(rows, cap = EVENT_KINDS_CAP) {
  const list = Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object') : []
  const limit = Number.isInteger(cap) && cap > 0 ? cap : EVENT_KINDS_CAP
  if (list.length <= limit) return { rows: list, hidden: 0 }
  return { rows: list.slice(0, limit), hidden: list.length - limit }
}

/** 注入行压缩：去空行 + 截断 + 总行数上限（`长文只进账本/文件`）。 */
export function shrinkInjectionLines(lines, { maxLines = 12, maxChars = ONE_LINE_MAX } = {}) {
  const list = Array.isArray(lines) ? lines.map(textOf).filter((line) => line !== '') : []
  const limit = Number.isInteger(maxLines) && maxLines > 0 ? maxLines : 12
  const perLine = Number.isInteger(maxChars) && maxChars > 20 ? maxChars : ONE_LINE_MAX
  const trimmed = list.slice(0, limit).map((line) => (line.length > perLine ? `${line.slice(0, perLine - 1)}…` : line))
  const hidden = Math.max(0, list.length - limit)
  if (hidden > 0) trimmed.push(`… 另有 ${hidden} 行（详见账本/文件）`)
  return trimmed
}
