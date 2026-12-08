/**
 * verified-readings.js — F11/R3：
 * 「已核实清单」（verifiedReadings）**单一来源**（纯函数叶子：零 IO、不写盘、不读盘）。
 *
 * 作业卡：`早期证据目录` §R3；能力来源 `早期证据目录` §3-3。
 *
 * 语义（**字段只增不改**；⛔ schemaVersion bump）：
 *  - **登记**：① `superagent_compress` 参数 `verifiedReadings?: string[]`（压缩卡/手动压缩）；
 *              ② 执行者报告 `superagent_report.verifiedReadings?: string[]`（落 `ticket.result.verifiedReadings`）；
 *              ③ 里程碑压缩（`trigger:"milestone"` + `chainId`）时自动汇集该链**已报告**的清单
 *                （`state.chains[chainId].ticketIds[]` → `ticket.result.verifiedReadings`）；
 *  - **持久化**：写入既有 compaction 记录（`state.lastCompression` / `state.lastCompressionSuccess`）的
 *              **新增顶层字段** `verifiedReadings: string[]`；未带新清单的成功压缩 ⇒ 沿用上次成功清单
 *              （锚点不丢已核实事实）；失败记录**不带**该字段（失败不是锚点，⛔ 不伪造）。
 * 旧记录无该字段 ⇒ 空清单（读侧不报错、不改写历史记录）。
 *  - **回显**：`superagent_compress` 成功结果 `verifiedReadings` + `superagent_compression_status.records.verifiedReadings`。
 *  - **有界/去重**：精确文本去重；≤ `VERIFIED_READINGS_LIMIT`（20）条；每条 ≤ `VERIFIED_READING_CHAR_MAX`
 *              （240）字符（超长尾部截断 + `…`）；非字符串/空白条目丢弃（不报错）。
 *
 * 硬边界（如实标注）：
 *  - 清单是**执行者/总管声明「已核实 file:line / 章节」**，**不是内容指纹**：本模块不计算 sha256、不检测文件
 * 后续变化（要内容级证据请用既有 `tests`/`evidence`（path+sha256+bytes））；
 *  - ⛔ 不新增工具/settings 键/事件 kind/state 顶层键；只在既有记录上加字段；⛔ 不改压缩触发/裁剪语义；
 *  - 本模块不 import storage/fs（只读面可被 compression_status 直接复用，永不写）。
 */

/** 已核实清单条数上限（回显与持久化共用；≈20 条，防上下文膨胀）。 */
export const VERIFIED_READINGS_LIMIT = 20
/** 单条已核实项字符上限（file:line / 章节说明足够；超长尾部截断）。 */
export const VERIFIED_READING_CHAR_MAX = 240
/** 回显来源标记（只读投影用；⛔ 不写进持久记录）。 */
export const VERIFIED_READINGS_SOURCE = Object.freeze({
  /** 既有 compaction 记录（state.lastCompressionSuccess）。 */
  STATE_SUCCESS: 'state.lastCompressionSuccess',
  /** 既有 compaction 记录（state.lastCompression，最近一次尝试；成功时与成功记录同内容）。 */
  STATE_LAST: 'state.lastCompression',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/** 单条文本归一：空白折叠 + 超长截断（`…` 计入上限）。 */
function clipReading(text) {
  const folded = text.replace(/\s+/gu, ' ').trim()
  if (folded.length <= VERIFIED_READING_CHAR_MAX) return folded
  return `${folded.slice(0, VERIFIED_READING_CHAR_MAX - 1)}…`
}

/**
 * 归一已核实清单输入（纯函数，永不抛）。
 *
 * 接受：`string[]`（标准）或单个 `string`（便捷）；`undefined/null` ⇒ `provided:false`（旧调用无字段）。
 * 其它类型 ⇒ `provided:true` + 空清单 + `invalid:true`（结构化，不报错）。
 *
 * @param {unknown} raw
 * @returns {{provided:boolean, items:string[], dropped:number, truncated:boolean, invalid?:boolean}}
 */
export function normalizeVerifiedReadings(raw) {
  if (raw === undefined || raw === null) return { provided: false, items: [], dropped: 0, truncated: false }
  const entries = Array.isArray(raw) ? raw : (typeof raw === 'string' ? [raw] : [])
  if (!Array.isArray(raw) && typeof raw !== 'string') {
    return { provided: true, items: [], dropped: 1, truncated: false, invalid: true }
  }
  const items = []
  let dropped = 0
  for (const entry of entries) {
    if (typeof entry !== 'string') { dropped += 1; continue }
    const text = clipReading(entry)
    if (text === '') { dropped += 1; continue }
    if (items.includes(text)) continue // 精确去重（保留首次出现顺序）
    if (items.length >= VERIFIED_READINGS_LIMIT) { dropped += 1; continue }
    items.push(text)
  }
  return { provided: true, items, dropped, truncated: dropped > 0 }
}

/**
 * 合并多份清单（去重/有界；顺序=参数顺序，先到先留）。
 * @param {...unknown} lists
 * @returns {{items:string[], dropped:number, truncated:boolean}}
 */
export function mergeVerifiedReadings(...lists) {
  const items = []
  let dropped = 0
  for (const list of lists) {
    const normalized = normalizeVerifiedReadings(list)
    dropped += normalized.dropped
    for (const item of normalized.items) {
      if (items.includes(item)) continue
      if (items.length >= VERIFIED_READINGS_LIMIT) { dropped += 1; continue }
      items.push(item)
    }
  }
  return { items, dropped, truncated: dropped > 0 }
}

/**
 * 读取 compaction 记录上的已核实清单（旧记录无字段 ⇒ `[]`，不报错）。
 * @param {unknown} record `state.lastCompression*` 记录
 * @returns {string[]}
 */
export function verifiedReadingsOfRecord(record) {
  if (!isObject(record)) return []
  return normalizeVerifiedReadings(record.verifiedReadings).items
}

/**
 * 只读回显投影（`superagent_compression_status.records.verifiedReadings` / 工具结果共用）。
 *
 * @param {unknown} record compaction 记录（`state.lastCompressionSuccess` 或 `state.lastCompression`）
 * @param {{limit?:number, itemMaxChars?:number, source?:string}} [options]
 *        `limit` 默认 20；`itemMaxChars` 默认 240（compact 模式传更小值以维持 <2KB）
 * @returns {{source:string, count:number, items:string[], truncated?:boolean, at?:string, compactionId?:string}}
 */
export function verifiedReadingsEchoOf(record, options = {}) {
  const opts = isObject(options) ? options : {}
  const limit = Number.isInteger(opts.limit) && opts.limit > 0
    ? Math.min(opts.limit, VERIFIED_READINGS_LIMIT)
    : VERIFIED_READINGS_LIMIT
  const itemMaxChars = Number.isInteger(opts.itemMaxChars) && opts.itemMaxChars >= 8
    ? Math.min(opts.itemMaxChars, VERIFIED_READING_CHAR_MAX)
    : VERIFIED_READING_CHAR_MAX
  const all = verifiedReadingsOfRecord(record)
  const items = all.slice(0, limit).map((item) => (item.length > itemMaxChars ? `${item.slice(0, itemMaxChars - 1)}…` : item))
  const result = isObject(record) && isObject(record.result) ? record.result : {}
  const source = textOf(opts.source)
  return {
    source: source === '' ? VERIFIED_READINGS_SOURCE.STATE_SUCCESS : source,
    count: all.length,
    items,
    ...(all.length > items.length ? { truncated: true } : {}),
    ...(isObject(record) && typeof record.at === 'string' && record.at !== '' ? { at: record.at } : {}),
    ...(typeof result.compactionId === 'string' && result.compactionId !== '' ? { compactionId: result.compactionId } : {}),
  }
}

/**
 * 报告面归一（`superagent_report.verifiedReadings` → `ticket.result.verifiedReadings`）。
 * 未提供 ⇒ `undefined`（**不写字段**，旧报告逐字不变）；提供但全无效 ⇒ `[]`（如实空清单）。
 * @param {unknown} raw
 * @returns {string[]|undefined}
 */
export function normalizeReportVerifiedReadings(raw) {
  const normalized = normalizeVerifiedReadings(raw)
  return normalized.provided ? normalized.items : undefined
}

/**
 * 里程碑压缩自动汇集：链内各票**已报告**的已核实清单（只读；缺失/坏数据 fail-soft）。
 *
 * 口径：`state.chains[chainId].ticketIds[]` → `state.tickets[id].result.verifiedReadings`；
 * 按票序合并去重/有界；链不存在/无票/无清单 ⇒ `[]`（⛔ 不猜、不伪造）。
 *
 * @param {unknown} state 账本文档（只读快照）
 * @param {string} chainId 链号（`C-YYYYMMDD-N`）
 * @returns {string[]}
 */
export function collectVerifiedReadingsFromTickets(state, chainId) {
  try {
    const id = textOf(chainId)
    if (id === '' || !isObject(state)) return []
    const chains = isObject(state.chains) ? state.chains : {}
    if (Object.hasOwn(chains, id) !== true) return []
    const chain = chains[id]
    if (!isObject(chain)) return []
    const tickets = isObject(state.tickets) ? state.tickets : {}
    const lists = []
    for (const ticketId of Array.isArray(chain.ticketIds) ? chain.ticketIds : []) {
      if (typeof ticketId !== 'string' || ticketId === '') continue
      if (Object.hasOwn(tickets, ticketId) !== true) continue
      const ticket = tickets[ticketId]
      if (!isObject(ticket)) continue
      const result = isObject(ticket.result) ? ticket.result : null
      if (result === null) continue
      lists.push(result.verifiedReadings)
    }
    return mergeVerifiedReadings(...lists).items
  } catch {
    return [] // fail-soft：只读汇集失败 ⇒ 空清单（不阻断压缩）
  }
}

/**
 * 压缩完成通知里的「已验证清单」段（一行；空清单 ⇒ `''`，旧文案逐字不变）。
 * @param {unknown} readings
 * @param {{maxItems?:number, maxChars?:number}} [options] 默认 8 条 / 400 字符（防注入行过长）
 * @returns {string}
 */
export function renderVerifiedReadingsSegment(readings, options = {}) {
  const opts = isObject(options) ? options : {}
  const normalized = normalizeVerifiedReadings(readings)
  if (normalized.items.length === 0) return ''
  const maxItems = Number.isInteger(opts.maxItems) && opts.maxItems > 0 ? opts.maxItems : 8
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars >= 16 ? opts.maxChars : 400
  const shown = normalized.items.slice(0, maxItems).map((item) => (item.length > 80 ? `${item.slice(0, 79)}…` : item))
  let text = `${shown.join('、')}${normalized.items.length > shown.length ? `…（共 ${normalized.items.length} 条）` : ''}`
  if (text.length > maxChars) text = `${text.slice(0, maxChars - 1)}…`
  return `｜已验证清单（${normalized.items.length}）：${text}`
}

export default {
  VERIFIED_READINGS_LIMIT,
  VERIFIED_READING_CHAR_MAX,
  VERIFIED_READINGS_SOURCE,
  normalizeVerifiedReadings,
  mergeVerifiedReadings,
  verifiedReadingsOfRecord,
  verifiedReadingsEchoOf,
  normalizeReportVerifiedReadings,
  collectVerifiedReadingsFromTickets,
  renderVerifiedReadingsSegment,
}
