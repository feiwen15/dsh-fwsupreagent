/**
 * context-decompress.js — F11/R1：
 * `superagent_compress action:"decompress"` 的**只读恢复内核**（压缩找回）。
 *
 * 口径来源：
 *  - `早期证据目录` §R1（decompress：输入 compactionId/块号 bN/seq 范围，从**本会话
 *    append-only 会话日志**只读恢复被折叠原文；默认 ~7K 字符/页 + offset/limit/续页；找不到/非本会话/
 * 已被宿主清理 ⇒ 结构化错误不抛；**只读、不改账本**）；
 *  - 按用户要求（经链记录转述）：**重叠范围只在同一任务（同链/同压缩段）内部合并去重，
 * 跨任务不去重**——本模块按「chainId（同链）> 无链归属时同 compactionId（同压缩段）」分组：
 * 组内按 seq 排序合并去重；跨组相同 seq 各自保留并带归属标注，⛔ 不合并。
 *
 * 数据面（只读）：
 *  - 原文/块账本 = 会话日志（`compaction/summary` 事件自带 `compactionId`/`shadowedRange`/
 *    `shadowedSeqs`/`shadowedTokenCount`；真实日志已核，见 `早期证据目录`）；
 *  - 归属 join（只读、fail-soft）= `<workspace>/.superagent/events.jsonl` 的 `compression/performed`
 * 成功行（chainId + compactionId；写点既有 m5 审计，本模块**只读**，文件不存在/不可读 ⇒ 不归属）。
 *
 * 硬边界：
 *  - 复用 `context-export.js#locateSessionLogFile` + `#decodeSessionLogBuffer`（多帧 zstd/截断帧容错
 * 口径照现有实现，⛔ 另写解码）；
 *  - **只读**：本模块不 import storage / 不持有写函数（不写日志/账本/state/events/settings）；
 *  - 永不抛：所有失败返回 `{ok:false, code, message}`（fail-soft）。
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { decodeSessionLogBuffer, locateSessionLogFile } from './context-export.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const asArray = (value) => (Array.isArray(value) ? value : [])
const clip = (value, max) => {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** decompress 默认页字符数（~7K；低于宿主 tool-result pruner 的 8192 阈值，page 不被中段裁剪）。 */
export const DECOMPRESS_DEFAULT_LIMIT_CHARS = 7000
/** decompress 单页字符上限（调用方可显式放大；防一次回捞把整块灌进上下文）。 */
export const DECOMPRESS_MAX_LIMIT_CHARS = 70000
/** 单次只读解码的会话日志上限（超过 ⇒ 结构化 `log-too-large`，不 OOM）。 */
export const DECOMPRESS_MAX_LOG_BYTES = 256 * 1024 * 1024
/** 归属审计只读窗口上限（events.jsonl 超限 ⇒ 只读尾部；更早块不归属，fail-soft）。 */
export const DECOMPRESS_ATTRIBUTION_MAX_BYTES = 64 * 1024 * 1024
/** 块缺 shadowedSeqs 时按 shadowedRange 回填的上限（防坏数据造超大数组）。 */
export const DECOMPRESS_MAX_RANGE_FILL = 200000
/** 「块找不到」错误里回传的块索引上限（便于改用 bN；⛔ 不把全量索引塞进每次分页结果）。 */
const DECOMPRESS_BLOCK_INDEX_MAX = 100

/** 可恢复正文的会话事件类型（原文 = 这些事件；控制/元数据事件不渲染，计入 skippedEvents）。 */
const CONTENT_EVENT_TYPES = new Set([
  'user/message',
  'assistant/message',
  'tool/call',
  'tool/result',
  'system/message',
  'developer/message',
  'compaction/summary',
])

/** 页缓存最多条数（同一份文档分页续读不重复解码；按 日志 path+size+mtime+选择器 失效）。 */
export const DECOMPRESS_CACHE_MAX_ENTRIES = 2
/**
 * 页缓存**字节**上限（F11/R5 顺带修）：
 * 宽 seq range 生成的整份文档（原文拼接）会驻留进程缓存；默认 64MB，超限按 LRU 淘汰最旧，
 * ⛔ 无上限增长（此前只有条数上限 2，单条可达数百 MB，推断）。
 */
export const DECOMPRESS_CACHE_MAX_BYTES = 64 * 1024 * 1024
/**
 * 宽 range 守卫：decompress 的 offset/limit 只是**切页**，文档仍是整份拼接 ⇒ 请求范围必须有界。
 * 超过 seq 跨度或预估字符上限 ⇒ 结构化 `range-too-wide`（⛔ 不整份拼接/OOM）。
 */
export const DECOMPRESS_MAX_RANGE_SEQS = 50000
export const DECOMPRESS_MAX_RANGE_CHARS = 20 * 1024 * 1024

/** 页缓存（同一份文档分页续读不重复解码；键 = 日志 path+size+mtime+选择器）。 */
/** @type {Map<string, {document: object, meta: object, bytes: number}>} */
const decompressCache = new Map()
/** 当前缓存字节数（document.text UTF-8 字节 + 固定开销；segments/meta 相对可忽略，见 cacheEntryBytesOf）。 */
let decompressCacheBytes = 0
/** 缓存上限（默认常量；`configureDecompressCacheLimits` 供测试/运维调小，生产默认不变）。 */
let decompressCacheLimits = {
  maxEntries: DECOMPRESS_CACHE_MAX_ENTRIES,
  maxBytes: DECOMPRESS_CACHE_MAX_BYTES,
}

/**
 * 缓存条目字节估算（只算 document.text 的 UTF-8 字节 + 每条固定开销 256B；
 * segments/meta 是 seq 指针级小对象，相对正文可忽略——⛔ 不把近似值冒充实测）。
 * @param {{document?:{text?:string}}} value
 * @returns {number}
 */
function cacheEntryBytesOf(value) {
  const text = typeof value?.document?.text === 'string' ? value.document.text : ''
  const body = Buffer.byteLength(text, 'utf8')
  return body + 256
}

/** 清空页缓存（测试隔离用；生产一般无需调用）。 */
export function clearDecompressCache() {
  decompressCache.clear()
  decompressCacheBytes = 0
}

/**
 * 调整页缓存上限（测试/运维用；返回旧上限；非法值忽略）。
 * @param {{maxEntries?:number, maxBytes?:number}} [limits]
 * @returns {{maxEntries:number, maxBytes:number}} 旧上限
 */
export function configureDecompressCacheLimits(limits = {}) {
  const previous = { ...decompressCacheLimits }
  const input = isObject(limits) ? limits : {}
  if (Number.isInteger(input.maxEntries) && input.maxEntries > 0) decompressCacheLimits.maxEntries = input.maxEntries
  if (Number.isInteger(input.maxBytes) && input.maxBytes > 0) decompressCacheLimits.maxBytes = input.maxBytes
  return previous
}

/** 只读缓存统计（测试/诊断；entries/bytes/max*，不触发淘汰）。 */
export function decompressCacheStats() {
  return {
    entries: decompressCache.size,
    bytes: decompressCacheBytes,
    maxEntries: decompressCacheLimits.maxEntries,
    maxBytes: decompressCacheLimits.maxBytes,
    keys: [...decompressCache.keys()],
  }
}

/**
 * 缓存淘汰计划（纯函数；LRU = 输入按「最旧→最新」排列，保留最新的、满足条数+字节双上限）。
 * 最新一条自身超字节上限 ⇒ 该条也不保留（缓存失效，下次重解码；⛔ 超限驻留）。
 * @param {Array<{key:string, bytes:number}>} entries 最旧→最新
 * @param {{maxEntries?:number, maxBytes?:number}} [limits]
 * @returns {{kept:string[], evicted:string[], bytes:number, maxEntries:number, maxBytes:number}}
 */
export function planDecompressCacheEviction(entries = [], limits = {}) {
  const list = asArray(entries).filter(isObject)
  const input = isObject(limits) ? limits : {}
  const maxEntries = Number.isInteger(input.maxEntries) && input.maxEntries > 0 ? input.maxEntries : DECOMPRESS_CACHE_MAX_ENTRIES
  const maxBytes = Number.isInteger(input.maxBytes) && input.maxBytes > 0 ? input.maxBytes : DECOMPRESS_CACHE_MAX_BYTES
  const kept = []
  const evicted = []
  let bytes = 0
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const row = list[index]
    const key = textOf(row.key)
    const size = Number.isFinite(row.bytes) && row.bytes > 0 ? Math.floor(row.bytes) : 0
    if (key === '') continue
    if (kept.length >= maxEntries || bytes + size > maxBytes) {
      evicted.push(key)
      continue
    }
    kept.push(key)
    bytes += size
  }
  kept.reverse()
  evicted.reverse()
  return { kept, evicted, bytes, maxEntries, maxBytes }
}

function cacheGet(key) {
  const value = decompressCache.get(key)
  if (value === undefined) return null
  decompressCache.delete(key)
  decompressCache.set(key, value)
  return value
}

function cacheSet(key, value) {
  const bytes = cacheEntryBytesOf(value)
  decompressCache.set(key, { ...value, bytes })
  const plan = planDecompressCacheEviction(
    [...decompressCache.entries()].map(([entryKey, entryValue]) => ({ key: entryKey, bytes: Number.isFinite(entryValue?.bytes) ? entryValue.bytes : 0 })),
    decompressCacheLimits,
  )
  const kept = new Set(plan.kept)
  for (const entryKey of [...decompressCache.keys()]) {
    if (!kept.has(entryKey)) decompressCache.delete(entryKey)
  }
  decompressCacheBytes = plan.bytes
}

/** 非负整数集合（排序去重；非法项丢弃）。 */
function uniqueSortedInts(values) {
  const out = [...new Set(asArray(values).filter((n) => Number.isInteger(n) && n >= 0))]
  return out.sort((a, b) => a - b)
}

/** 整数或 null（schema 已校验；这里只做防御归一，不把字符串猜成数字）。 */
function intOrNull(value) {
  return Number.isInteger(value) ? value : null
}

/** 压缩摘要文本（`summary` 可能是 content 数组或字符串）。 */
function summaryTextOf(summary) {
  if (typeof summary === 'string') return summary
  const parts = []
  for (const block of asArray(summary)) {
    if (!isObject(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/** content 数组 → 纯文本（text/reasoning 保留，image/file 标记；tool-call 由独立事件渲染）。 */
function textFromContentBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!isObject(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(`[思考]\n${block.text}`)
    else if (block.type === 'image') parts.push('[图片：非文本，原文在会话日志同 seq]')
    else if (block.type === 'file') parts.push('[文件：非文本，原文在会话日志同 seq]')
  }
  return parts.join('\n')
}

/**
 * 单条会话事件 → 可恢复正文（非内容事件 ⇒ null）。
 * @param {object} event 会话事件 `{type, data, seq, time}`
 * @returns {string|null}
 */
export function renderContentEventText(event) {
  try {
    if (!isObject(event)) return null
    const data = isObject(event.data) ? event.data : {}
    switch (event.type) {
      case 'user/message':
        return textFromContentBlocks(data.content)
      case 'assistant/message': {
        const message = isObject(data.message) ? data.message : {}
        return textFromContentBlocks(message.content)
      }
      case 'system/message':
      case 'developer/message': {
        const message = isObject(data.message) ? data.message : data
        return textFromContentBlocks(message.content)
      }
      case 'tool/call': {
        const name = textOf(data.name) || textOf(data.tool) || '?'
        const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? data.args ?? null)
        return `[工具调用] ${name}\n${args}`
      }
      case 'tool/result': {
        const message = isObject(data.message) ? data.message : {}
        const body = textFromContentBlocks(message.content)
        const prefix = data.error === undefined ? '[工具结果]' : '[工具结果｜错误]'
        if (textOf(body) !== '') return `${prefix}\n${body}`
        return `${prefix}\n${JSON.stringify(message.content ?? message)}`
      }
      case 'compaction/summary': {
        const compactionId = textOf(data.compactionId)
        const text = summaryTextOf(data.summary)
        return `[压缩摘要${compactionId === '' ? '' : ` ${compactionId}`}]\n${text}`
      }
      default:
        return null
    }
  } catch {
    return null
  }
}

/**
 * 事件流 → 压缩块账本（只读；日志内 `compaction/summary` 为块权威记录）。
 *
 * `bN` = 块在**日志顺序**中的序号（从 1 起；append-only ⇒ 稳定，同 billion-context 的 kernel bN 语义）；
 * 记录 id = `compactionId`（块持久身份）。
 *
 * @param {object[]} events 会话事件
 * @returns {{blocks:object[], errors:object[], bySeq:Map<number, object>}}
 */
export function buildCompactionLedgerFromEvents(events) {
  const errors = []
  /** @type {Map<number, object>} */
  const bySeq = new Map()
  for (const event of asArray(events)) {
    if (!isObject(event)) continue
    const seq = Number.isInteger(event.seq) ? event.seq : null
    if (seq === null) continue
    if (!bySeq.has(seq)) bySeq.set(seq, event)
  }
  // checkpoint 节点（`user/message` source.compactionId）→ 摘要节点 seq（诊断元数据）。
  const checkpointSeqs = new Map()
  for (const event of bySeq.values()) {
    if (event.type !== 'user/message') continue
    const source = isObject(event.data) && isObject(event.data.source) ? event.data.source : null
    const compactionId = source === null ? '' : textOf(source.compactionId)
    if (compactionId !== '' && !checkpointSeqs.has(compactionId)) checkpointSeqs.set(compactionId, event.seq)
  }
  const summaryEvents = [...bySeq.values()]
    .filter((event) => event.type === 'compaction/summary')
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  const blocks = []
  for (const event of summaryEvents) {
    const data = isObject(event.data) ? event.data : {}
    const compactionId = textOf(data.compactionId)
    if (compactionId === '') {
      errors.push({ code: 'compaction-id-missing', seq: Number.isInteger(event.seq) ? event.seq : null })
      continue
    }
    const range = isObject(data.shadowedRange) ? data.shadowedRange : {}
    const rangeStart = Number.isInteger(range.start) ? range.start : null
    const rangeEnd = Number.isInteger(range.end) ? range.end : null
    let shadowedSeqs = uniqueSortedInts(data.shadowedSeqs)
    if (shadowedSeqs.length === 0 && rangeStart !== null && rangeEnd !== null && rangeEnd >= rangeStart) {
      const span = rangeEnd - rangeStart + 1
      if (span > 0 && span <= DECOMPRESS_MAX_RANGE_FILL) {
        for (let seq = rangeStart; seq <= rangeEnd; seq += 1) shadowedSeqs.push(seq)
      } else {
        errors.push({ code: 'shadowed-range-too-large', compactionId, span })
      }
    }
    const summaryText = summaryTextOf(data.summary)
    blocks.push({
      blockId: compactionId,
      ordinal: blocks.length + 1,
      startSeq: rangeStart ?? (shadowedSeqs[0] ?? null),
      endSeq: rangeEnd ?? (shadowedSeqs[shadowedSeqs.length - 1] ?? null),
      shadowedSeqs,
      shadowedTokenCount: Number.isFinite(data.shadowedTokenCount) ? data.shadowedTokenCount : null,
      summaryText,
      summaryPreview: clip(summaryText.replace(/\s+/gu, ' ').trim(), 300),
      checkpointSeq: checkpointSeqs.get(compactionId) ?? null,
      createdAt: Number.isFinite(event.time) ? event.time : null,
    })
  }
  return { blocks, errors, bySeq }
}

/** 块选择器命中（`bN` 精确块号；否则按 compactionId 精确匹配）。 */
function matchBlock(blocks, rawId) {
  const id = textOf(rawId)
  if (id === '') return null
  const kernel = /^b(\d+)$/iu.exec(id)
  if (kernel !== null) {
    const ordinal = Number(kernel[1])
    return blocks.find((block) => block.ordinal === ordinal) ?? null
  }
  const exact = blocks.filter((block) => block.blockId === id)
  return exact.length === 1 ? exact[0] : null
}

/**
 * 解析 decompress 选择器（纯函数；fail-closed，不猜）。
 * @param {object[]} blocks 块账本
 * @param {{compactionId?:string, blockId?:string, startSeq?:number, endSeq?:number}} [args]
 * @returns {{ok:true, kind:'block', block:object} | {ok:true, kind:'range', startSeq:number, endSeq:number}
 *   | {ok:false, code:string, message:string}}
 */
export function resolveDecompressSelector(blocks, args = {}) {
  const a = isObject(args) ? args : {}
  const compactionId = textOf(a.compactionId)
  const blockId = textOf(a.blockId)
  const startRaw = intOrNull(a.startSeq)
  const endRaw = intOrNull(a.endSeq)
  if (compactionId !== '' && blockId !== '') {
    return { ok: false, code: 'ambiguous-selector', message: 'compactionId 与 blockId 只能二选一（⛔ 不猜）' }
  }
  const hasBlock = compactionId !== '' || blockId !== ''
  const hasRange = startRaw !== null || endRaw !== null
  if (hasBlock && hasRange) {
    return { ok: false, code: 'ambiguous-selector', message: '块选择器（compactionId/blockId）与 startSeq/endSeq 范围只能二选一（⛔ 不猜）' }
  }
  if (hasBlock) {
    const block = matchBlock(blocks, compactionId !== '' ? compactionId : blockId)
    if (block === null) {
      return {
        ok: false,
        code: 'block-not-found',
        message: `本会话日志中没有该压缩块：${compactionId !== '' ? compactionId : blockId}（只在本会话日志查找；非本会话的块不可见）`,
      }
    }
    return { ok: true, kind: 'block', block }
  }
  if (hasRange) {
    const startSeq = startRaw ?? endRaw
    const endSeq = endRaw ?? startRaw
    if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq) || startSeq < 0 || endSeq < 0) {
      return { ok: false, code: 'bad-range', message: `seq 范围非法：startSeq=${String(startRaw)}/endSeq=${String(endRaw)}（需 ≥0 整数）` }
    }
    if (startSeq > endSeq) {
      return { ok: false, code: 'bad-range', message: `startSeq(${startSeq}) 不能大于 endSeq(${endSeq})` }
    }
    return { ok: true, kind: 'range', startSeq, endSeq }
  }
  return {
    ok: false,
    code: 'missing-selector',
    message: 'decompress 需要 compactionId / blockId（bN 或记录 id）/ startSeq+endSeq 之一',
  }
}

/**
 * 宽 range 守卫（F11/R5 顺带修；纯函数，⛔ 不拼接文档）。
 *
 * 背景：`buildDecompressDocument` 在整份文档生成**之后**才按 offset/limit 切页 ⇒ 宽 range 会先整份拼接
 * （宽 range≈121MB、拼接峰值 240–360MB，R4 报告 § 推断）。本守卫在**规划前**拒绝超阈值请求：
 *  - seq 跨度（range：end-start+1；block：shadowedSeqs 条数）> `maxSeqs`（默认 50000）；或
 *  - 预估字符（范围内可恢复正文逐事件累加，**提前短路**，不拼接）> `maxChars`（默认 20M）；
 *  ⇒ `{ok:false, code:'range-too-wide', seqSpan, estimatedChars, maxSeqSpan, maxChars, suggestion}`。
 * ⛔ 只加守卫/上限：不改变任何正常范围的恢复语义（R1–R4 行为不变）。
 *
 * @param {{selector?:object, bySeq?:Map<number, object>, maxSeqs?:number, maxChars?:number}} [input]
 * @returns {{ok:true, seqSpan:number, estimatedChars:number, maxSeqSpan:number, maxChars:number}
 *   | {ok:false, code:string, seqSpan?:number, estimatedChars?:number|null, maxSeqSpan?:number, maxChars?:number, suggestion?:string, message?:string}}
 */
export function decompressRangeGuardOf(input = {}) {
  const i = isObject(input) ? input : {}
  const selector = isObject(i.selector) ? i.selector : {}
  const maxSeqSpan = Number.isInteger(i.maxSeqs) && i.maxSeqs > 0 ? i.maxSeqs : DECOMPRESS_MAX_RANGE_SEQS
  const maxChars = Number.isInteger(i.maxChars) && i.maxChars > 0 ? i.maxChars : DECOMPRESS_MAX_RANGE_CHARS
  if (selector.kind !== 'block' && selector.kind !== 'range') {
    return { ok: false, code: 'bad-selector', message: '内部选择器非法（selector.kind 必须是 block/range）', maxSeqSpan, maxChars }
  }
  const seqSpan = selector.kind === 'range'
    ? selector.endSeq - selector.startSeq + 1
    : asArray(selector.block?.shadowedSeqs).length
  const suggestion = selector.kind === 'block'
    ? '该压缩块原文范围过宽：请改用更小的 startSeq/endSeq 子范围分段恢复（offset/limit 只切页，仍会先整份拼接）。'
    : '请改用 bN/compactionId 定位压缩块，或用更小的 startSeq/endSeq 分段恢复（offset/limit 只切页，仍会先整份拼接）。'
  if (selector.kind === 'range' && (!Number.isInteger(seqSpan) || seqSpan <= 0)) {
    return { ok: false, code: 'bad-range', message: `选择器范围非法：seqSpan=${String(seqSpan)}`, maxSeqSpan, maxChars }
  }
  // 空块（无 shadowedSeqs）沿用既有 `block-empty` 语义（R1 不改）：守卫放行、由 planDecompressGroups 报错。
  if (selector.kind === 'block' && (!Number.isInteger(seqSpan) || seqSpan <= 0)) {
    return { ok: true, seqSpan: 0, estimatedChars: 0, maxSeqSpan, maxChars }
  }
  if (seqSpan > maxSeqSpan) {
    return { ok: false, code: 'range-too-wide', seqSpan, estimatedChars: null, maxSeqSpan, maxChars, suggestion }
  }
  const bySeq = i.bySeq instanceof Map ? i.bySeq : new Map()
  const inRange = selector.kind === 'range'
    ? (seq) => seq >= selector.startSeq && seq <= selector.endSeq
    : (() => {
      const shadowed = new Set(asArray(selector.block?.shadowedSeqs))
      return (seq) => shadowed.has(seq)
    })()
  let estimatedChars = 0
  for (const [seq, event] of bySeq) {
    if (!Number.isInteger(seq) || inRange(seq) !== true) continue
    const text = renderContentEventText(event)
    if (text === null) continue
    estimatedChars += text.length
    if (estimatedChars > maxChars) break
  }
  if (estimatedChars > maxChars) {
    return { ok: false, code: 'range-too-wide', seqSpan, estimatedChars, maxSeqSpan, maxChars, suggestion }
  }
  return { ok: true, seqSpan, estimatedChars, maxSeqSpan, maxChars }
}

/**
 * 块 → 对外紧凑元数据（shadowedSeqs 只给样本，避开超大数组）。
 */
function blockMetaOf(block) {
  if (!isObject(block)) return null
  return {
    blockId: block.blockId,
    blockOrdinal: `b${block.ordinal}`,
    ordinal: block.ordinal,
    startSeq: block.startSeq,
    endSeq: block.endSeq,
    shadowedSeqs: block.shadowedSeqs.length,
    shadowedSeqSample: block.shadowedSeqs.slice(0, 20),
    shadowedTokenCount: block.shadowedTokenCount,
    checkpointSeq: block.checkpointSeq,
    createdAt: block.createdAt,
    summaryPreview: block.summaryPreview,
  }
}

/**
 * 选择器 → **分组**恢复计划（用户 20:45 去重口径的唯一实现）。
 *
 * 分组键：有链归属 ⇒ `chain:<chainId>`（同链=同任务，组内合并）；无链归属 ⇒ `block:<compactionId>`
 * （同压缩段）。组内 seq 排序去重；**跨组不去重**（同一 seq 可分别出现在多个组，各自标注归属）。
 * range 选择器下：未被任何块覆盖的范围内正文事件单列 `range:<start>-<end>`（无归属组，最后展示）。
 *
 * @param {{blocks:object[], selector:object, attribution?:object, bySeq:Map<number, object>}} input
 * @returns {{ok:true, groups:object[], stats:object} | {ok:false, code:string, message:string}}
 */
export function planDecompressGroups(input = {}) {
  const i = isObject(input) ? input : {}
  const blocks = asArray(i.blocks)
  const selector = isObject(i.selector) ? i.selector : {}
  const bySeq = i.bySeq instanceof Map ? i.bySeq : new Map()
  const byCompactionId = isObject(i.attribution) && isObject(i.attribution.byCompactionId) ? i.attribution.byCompactionId : {}
  const chainOf = (compactionId) => textOf(byCompactionId[compactionId])
  const groups = []
  const groupByKey = new Map()
  const ensureGroup = (chainId, blockId) => {
    const key = chainId !== '' ? `chain:${chainId}` : `block:${blockId}`
    let group = groupByKey.get(key)
    if (group === undefined) {
      group = { key, chainId: chainId === '' ? null : chainId, blockIds: [], seqSet: new Set(), blockSeen: new Set() }
      groupByKey.set(key, group)
      groups.push(group)
    }
    if (!group.blockSeen.has(blockId)) {
      group.blockSeen.add(blockId)
      group.blockIds.push(blockId)
    }
    return group
  }
  let duplicateSeqsDeduped = 0
  const coveredSeqs = new Set()
  if (selector.kind === 'block') {
    const block = asArray(blocks).find((row) => row.blockId === selector.block.blockId) ?? selector.block
    const group = ensureGroup(chainOf(block.blockId), block.blockId)
    for (const seq of asArray(block.shadowedSeqs)) {
      if (group.seqSet.has(seq)) duplicateSeqsDeduped += 1
      else group.seqSet.add(seq)
      coveredSeqs.add(seq)
    }
  } else if (selector.kind === 'range') {
    const { startSeq, endSeq } = selector
    for (const block of blocks) {
      const inRange = asArray(block.shadowedSeqs).filter((seq) => seq >= startSeq && seq <= endSeq)
      if (inRange.length === 0) continue
      const group = ensureGroup(chainOf(block.blockId), block.blockId)
      for (const seq of inRange) {
        if (group.seqSet.has(seq)) duplicateSeqsDeduped += 1
        else group.seqSet.add(seq)
        coveredSeqs.add(seq)
      }
    }
    // 无块覆盖的范围内正文事件（直接日志恢复；单列无归属组）。
    const uncoveredSeqs = []
    for (const seq of [...bySeq.keys()].sort((a, b) => a - b)) {
      if (seq < startSeq || seq > endSeq || coveredSeqs.has(seq)) continue
      const event = bySeq.get(seq)
      if (event === undefined || CONTENT_EVENT_TYPES.has(event.type) !== true) continue
      uncoveredSeqs.push(seq)
    }
    if (uncoveredSeqs.length > 0) {
      const group = ensureGroup('', `range:${startSeq}-${endSeq}`)
      for (const seq of uncoveredSeqs) group.seqSet.add(seq)
    }
  } else {
    return { ok: false, code: 'bad-selector', message: '内部选择器非法（selector.kind 必须是 block/range）' }
  }
  const finalized = groups.map((group) => {
    const seqs = [...group.seqSet].sort((a, b) => a - b)
    const chainId = group.chainId
    const label = chainId !== null
      ? `链 ${chainId}`
      : (group.blockIds.length === 1 && group.blockIds[0].startsWith('range:')
        ? `未归属范围 ${group.blockIds[0].slice('range:'.length)}`
        : `压缩段 ${group.blockIds.join('+')}`)
    let missing = 0
    let segments = 0
    for (const seq of seqs) {
      const event = bySeq.get(seq)
      const body = event === undefined ? null : renderContentEventText(event)
      if (event === undefined) missing += 1
      else if (body !== null) segments += 1
    }
    return {
      key: group.key,
      chainId,
      label,
      blockIds: [...group.blockIds],
      blockOrdinals: group.blockIds.map((id) => {
        const block = blocks.find((row) => row.blockId === id)
        return block === undefined ? null : `b${block.ordinal}`
      }).filter((row) => row !== null),
      seqs,
      minSeq: seqs.length > 0 ? seqs[0] : null,
      maxSeq: seqs.length > 0 ? seqs[seqs.length - 1] : null,
      rows: seqs.length,
      segments,
      missing,
    }
  })
  // 稳定排序：minSeq 升序（无 seq ⇒ 末尾），同序按 key。
  finalized.sort((a, b) => {
    const av = a.minSeq ?? Number.POSITIVE_INFINITY
    const bv = b.minSeq ?? Number.POSITIVE_INFINITY
    if (av !== bv) return av - bv
    return a.key.localeCompare(b.key)
  })
  const missingSeqs = finalized.reduce((sum, group) => sum + group.missing, 0)
  const totalSeqs = finalized.reduce((sum, group) => sum + group.rows, 0)
  if (totalSeqs === 0) {
    return {
      ok: false,
      code: selector.kind === 'range' ? 'no-events-in-range' : 'block-empty',
      message: selector.kind === 'range'
        ? `seq ${selector.startSeq}..${selector.endSeq} 内没有可恢复正文（该范围未被压缩块覆盖，日志中也无内容事件）`
        : `压缩块 ${selector.block.blockId} 没有 shadowedSeqs（记录不含原文地址，⛔ 不猜）`,
    }
  }
  return {
    ok: true,
    groups: finalized,
    stats: {
      blocks: blocks.length,
      groups: finalized.length,
      totalSeqs,
      missingSeqs,
      duplicateSeqsDeduped,
      crossGroupSharedSeqs: crossGroupSharedSeqCount(finalized),
    },
  }
}

/** 跨组共享 seq 计数（同 seq 出现在多个组 ⇒ 跨任务重复保留，用户口径「不去重」的可观测计数）。 */
function crossGroupSharedSeqCount(groups) {
  const seen = new Set()
  const shared = new Set()
  for (const group of asArray(groups)) {
    for (const seq of asArray(group.seqs)) {
      if (seen.has(seq)) shared.add(seq)
      else seen.add(seq)
    }
  }
  return shared.size
}

/**
 * 分组 → 全文文档（确定性拼接；每段带头 `### [seq=N] type`，组头带归属标注）。
 * @param {{groups:object[], bySeq:Map<number, object>, selector:object, sessionId?:string, blocks?:object[]}} input
 * @returns {{text:string, segments:object[], groups:object[], stats:object}}
 */
export function buildDecompressDocument(input = {}) {
  const i = isObject(input) ? input : {}
  const groups = asArray(i.groups)
  const bySeq = i.bySeq instanceof Map ? i.bySeq : new Map()
  const selector = isObject(i.selector) ? i.selector : {}
  const sessionId = textOf(i.sessionId)
  const selectorLabel = selector.kind === 'block'
    ? `block b${selector.block.ordinal}/${selector.block.blockId}`
    : `seq ${selector.startSeq}..${selector.endSeq}`
  const parts = []
  let cursor = 0
  const push = (text) => {
    parts.push(text)
    cursor += text.length
  }
  push(`# 压缩原文恢复（只读）｜session=${sessionId === '' ? 'unknown' : sessionId}｜selector=${selectorLabel}\n`)
  const segments = []
  const groupMetas = []
  let missingSeqs = 0
  for (const group of groups) {
    const headerStart = cursor
    push(`\n## ${group.label}｜blockIds=${asArray(group.blockIds).join(',')}｜rows=${group.rows}\n`)
    const headerEnd = cursor
    let missing = 0
    for (const seq of asArray(group.seqs)) {
      const event = bySeq.get(seq)
      const body = event === undefined ? null : renderContentEventText(event)
      const segmentStart = cursor
      if (event === undefined) {
        missing += 1
        push(`\n### [seq=${seq}] 原文缺失\n`)
        push('[seq 原文不在本会话日志（可能已被宿主清理/未落盘）]\n')
      } else if (body === null) {
        push(`\n### [seq=${seq}] ${event.type}\n`)
        push(`[${event.type}] 非正文事件（不恢复文本；原文仍在该 seq 的会话日志事件里）\n`)
      } else {
        push(`\n### [seq=${seq}] ${event.type}\n`)
        push(`${body === '' ? '（空内容）' : body}\n`)
      }
      const segmentEnd = cursor
      segments.push({
        seq,
        type: event === undefined ? 'missing' : event.type,
        groupKey: group.key,
        chainId: group.chainId,
        blockIds: [...group.blockIds],
        missing: event === undefined,
        start: segmentStart,
        end: segmentEnd,
      })
    }
    missingSeqs += missing
    groupMetas.push({
      key: group.key,
      chainId: group.chainId,
      label: group.label,
      blockIds: [...group.blockIds],
      blockOrdinals: [...group.blockOrdinals],
      rows: group.rows,
      segments: group.segments,
      missing,
      minSeq: group.minSeq,
      maxSeq: group.maxSeq,
      chars: [headerStart, cursor],
    })
  }
  const text = parts.join('')
  return {
    text,
    segments,
    groups: groupMetas,
    stats: {
      groups: groupMetas.length,
      segments: segments.length,
      missingSeqs,
      chars: text.length,
    },
  }
}

/**
 * 文档 → 一页（字符 offset/limit；默认 ~7K，上限 70K）。
 * 规则（对齐 billion-context #112 经验）：首段超预算也返回（保证前进）；offset 超尾 ⇒ 空页 + exhausted。
 * @param {{text:string, segments:object[]}} document
 * @param {{offset?:number, limit?:number}} [page]
 * @returns {{total:number, offset:number, limit:number, exhausted:boolean, nextOffset:number|null,
 *   text:string, segments:object[], pageStart:number, pageEnd:number}}
 */
export function buildDecompressPage(document, page = {}) {
  const doc = isObject(document) ? document : { text: '', segments: [] }
  const text = typeof doc.text === 'string' ? doc.text : ''
  const total = text.length
  const rawOffset = typeof page?.offset === 'number' ? page.offset : Number(page?.offset)
  const safeOffset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0
  const rawLimit = typeof page?.limit === 'number' ? page.limit : Number(page?.limit)
  const safeLimit = Number.isFinite(rawLimit) && rawLimit >= 1
    ? Math.min(Math.floor(rawLimit), DECOMPRESS_MAX_LIMIT_CHARS)
    : DECOMPRESS_DEFAULT_LIMIT_CHARS
  const start = Math.min(safeOffset, total)
  const pageText = text.slice(start, Math.min(start + safeLimit, total))
  const pageEnd = start + pageText.length
  const exhausted = pageEnd >= total
  const segments = asArray(doc.segments)
    .filter((segment) => segment.end > start && segment.start < pageEnd)
    .map((segment) => ({
      ...segment,
      partial: segment.start < start || segment.end > pageEnd,
    }))
  return {
    total,
    offset: safeOffset,
    limit: safeLimit,
    exhausted,
    nextOffset: exhausted ? null : pageEnd,
    text: pageText,
    segments,
    pageStart: start,
    pageEnd,
  }
}

/**
 * 只读读取压缩块 → 链归属（`events.jsonl` 的 `compression/performed` 成功行；fail-soft）。
 *
 * 只读：open + read（`r`）+ close；不写/不建文件。文件不存在/不可解析 ⇒ `{ok:false, code:'attribution-unavailable'}`，
 * 调用方按「无归属」分组（压缩段级），不阻断恢复。
 *
 * @param {string} workspace 工作区根（'' ⇒ 不可读）
 * @param {{readEventsFile?:Function}} [deps]
 * @returns {{ok:boolean, source:string, byCompactionId:Object<string,string>, rows:number, truncated:boolean, code?:string}}
 */
export function readChainAttributionOf(workspace, deps = {}) {
  const ws = textOf(workspace)
  const base = { ok: false, source: 'none', byCompactionId: {}, rows: 0, truncated: false }
  if (ws === '') return { ...base, code: 'no-workspace' }
  const d = isObject(deps) ? deps : {}
  const file = join(ws, SUPERAGENT_DIR, 'events.jsonl')
  let stat
  try {
    stat = statSync(file)
  } catch {
    return { ...base, code: 'attribution-unavailable' }
  }
  if (stat.isFile() !== true || stat.size === 0) return { ...base, code: 'attribution-unavailable' }
  const truncated = stat.size > DECOMPRESS_ATTRIBUTION_MAX_BYTES
  let text = ''
  try {
    if (typeof d.readEventsFile === 'function') {
      text = String(d.readEventsFile(file) ?? '')
    } else if (truncated) {
      const fd = openSync(file, 'r')
      try {
        const buffer = Buffer.alloc(DECOMPRESS_ATTRIBUTION_MAX_BYTES)
        readSync(fd, buffer, 0, buffer.length, stat.size - buffer.length)
        text = buffer.toString('utf8')
        const firstNewline = text.indexOf('\n')
        if (firstNewline >= 0) text = text.slice(firstNewline + 1)
      } finally {
        closeSync(fd)
      }
    } else {
      text = readFileSync(file, 'utf8')
    }
  } catch {
    return { ...base, code: 'attribution-unreadable', truncated }
  }
  const byCompactionId = {}
  let rows = 0
  for (const line of text.split('\n')) {
    if (!line.includes('compression/performed')) continue
    let row
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isObject(row) || row.kind !== 'compression/performed' || row.ok !== true) continue
    const compactionId = textOf(row.compactionId)
    const chainId = textOf(row.chainId)
    if (compactionId === '' || chainId === '') continue
    byCompactionId[compactionId] = chainId
    rows += 1
  }
  return { ok: true, source: 'events.jsonl', byCompactionId, rows, truncated }
}

/** 选择器的稳定缓存键（分页参数 offset/limit 不进键 ⇒ 续页复用同一文档）。 */
function selectorCacheKeyOf(args) {
  const a = isObject(args) ? args : {}
  return [
    textOf(a.compactionId),
    textOf(a.blockId),
    intOrNull(a.startSeq) ?? '',
    intOrNull(a.endSeq) ?? '',
  ].join('|')
}

/** 文档级结果 + 一页 → 最终工具返回体（结构化、可序列化）。 */
function pageResultOf(cached, args) {
  const page = buildDecompressPage(cached.document, { offset: args?.offset, limit: args?.limit })
  return {
    ...cached.meta,
    total: page.total,
    offset: page.offset,
    limit: page.limit,
    exhausted: page.exhausted,
    nextOffset: page.nextOffset,
    text: page.text,
    segments: page.segments,
    page: { start: page.pageStart, end: page.pageEnd },
  }
}

/**
 * `action:"decompress"` 编排体（只读；永不抛）。
 *
 * @param {object} input
 * @param {string} input.sessionId 当前会话 id（⛔ 只读本会话日志，不接受任意日志路径）
 * @param {object} [input.args] 工具参数（compactionId/blockId/startSeq/endSeq/offset/limit）
 * @param {string} [input.workspace] 工作区根（归属 join 只读用；'' ⇒ 不归属）
 * @param {object} [input.attribution] 显式归属映射（测试/调用方注入；缺省读 events.jsonl）
 * @param {object} [input.deps] 注入面：locateSessionLogFile/readFile/decodeSessionLogBuffer/trace/readEventsFile
 * @returns {Promise<object>}
 */
export async function decompressCompactionLog(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = textOf(i.sessionId)
  if (sessionId === '') {
    return { ok: false, action: 'decompress', readOnly: true, code: 'no-session', message: 'decompress 需要当前会话 id（⛔ 不猜会话）' }
  }
  const deps = isObject(i.deps) ? i.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => undefined
  const locate = typeof deps.locateSessionLogFile === 'function' ? deps.locateSessionLogFile : locateSessionLogFile
  const readFile = typeof deps.readFile === 'function' ? deps.readFile : (path) => readFileSync(path)
  const decode = typeof deps.decodeSessionLogBuffer === 'function' ? deps.decodeSessionLogBuffer : decodeSessionLogBuffer
  let located
  try {
    located = await locate({ sessionId })
  } catch (error) {
    return { ok: false, action: 'decompress', readOnly: true, code: 'session-log-locate-failed', message: `会话日志定位失败：${String(error).slice(0, 200)}` }
  }
  if (!isObject(located) || located.ok !== true || textOf(located.path) === '') {
    return {
      ok: false,
      action: 'decompress',
      readOnly: true,
      sessionId,
      code: textOf(located?.code) || 'session-log-missing',
      message: '本会话日志不可用（可能已被宿主清理/会话未落盘）；decompress 只读本会话 append-only 日志（⛔ 不猜其它会话）',
      located: { code: textOf(located?.code) || null, path: textOf(located?.path) || null },
    }
  }
  const logPath = located.path
  let stat
  try {
    stat = statSync(logPath)
  } catch {
    return { ok: false, action: 'decompress', readOnly: true, sessionId, code: 'session-log-missing', message: `会话日志文件不可读：${logPath}` }
  }
  if (stat.isFile() !== true || stat.size === 0) {
    return { ok: false, action: 'decompress', readOnly: true, sessionId, code: 'context/empty-log', message: `会话日志为空：${logPath}` }
  }
  if (stat.size > DECOMPRESS_MAX_LOG_BYTES) {
    return {
      ok: false,
      action: 'decompress',
      readOnly: true,
      sessionId,
      code: 'log-too-large',
      message: `会话日志 ${stat.size}B 超过只读解码上限 ${DECOMPRESS_MAX_LOG_BYTES}B（⛔ 不 OOM；请改用 seq 范围在外部工具查看，或后续环再扩）`,
    }
  }
  // 缓存键含「归属来源签名」：注入映射用内容摘要（测试/调用方）；生产固定 `events`——
  // 归属行只会在本会话新增压缩后变化，而同一次压缩也会 append 本日志（mtime 变 ⇒ 键变），
  // 唯一窗口＝日志已 append、审计行尚未写的极短窗口：此期间建立的缓存会沿用「无链归属」分组
  // （fail-soft，同压缩段分组仍可恢复）；⛔ 不把 events.jsonl 的频繁写变成缓存失效源（否则大日志
  // 每翻一页都重解码 90MB 级日志）。
  const attributionKey = (() => {
    if (isObject(i.attribution)) {
      const map = isObject(i.attribution.byCompactionId) ? i.attribution.byCompactionId : {}
      return `injected:${Object.keys(map).sort().map((key) => `${key}=${textOf(map[key])}`).join(';')}`
    }
    return 'events'
  })()
  const cacheKey = `${logPath}|${stat.size}|${Math.floor(stat.mtimeMs)}|${attributionKey}|${selectorCacheKeyOf(i.args)}`
  const cached = cacheGet(cacheKey)
  if (cached !== null) {
    trace(`decompress ${sessionId}: page from cache (offset=${Number(i.args?.offset) || 0})`)
    return pageResultOf(cached, i.args)
  }
  let buffer
  try {
    buffer = readFile(logPath)
  } catch (error) {
    return { ok: false, action: 'decompress', readOnly: true, sessionId, code: 'session-log-read-failed', message: `会话日志读取失败：${String(error).slice(0, 200)}` }
  }
  let decoded
  try {
    decoded = decode(buffer)
  } catch (error) {
    return { ok: false, action: 'decompress', readOnly: true, sessionId, code: 'session-log-decode-failed', message: `会话日志解码失败（截断帧/格式异常）：${String(error).slice(0, 200)}` }
  }
  if (!isObject(decoded) || decoded.ok !== true) {
    return {
      ok: false,
      action: 'decompress',
      readOnly: true,
      sessionId,
      code: textOf(decoded?.code) || 'session-log-decode-failed',
      message: textOf(decoded?.message) || '会话日志解码失败（zstd 不可用/0 事件）',
      ...(isObject(decoded?.stats) ? { decodeStats: decoded.stats } : {}),
    }
  }
  const ledger = buildCompactionLedgerFromEvents(decoded.events)
  const selector = resolveDecompressSelector(ledger.blocks, i.args)
  if (selector.ok !== true) {
    return {
      ok: false,
      action: 'decompress',
      readOnly: true,
      sessionId,
      code: selector.code,
      message: selector.message,
      blocks: ledger.blocks.length,
      blockIndex: ledger.blocks.slice(0, DECOMPRESS_BLOCK_INDEX_MAX).map((block) => blockMetaOf(block)),
      ...(ledger.blocks.length > DECOMPRESS_BLOCK_INDEX_MAX ? { blockIndexTruncated: true } : {}),
    }
  }
  // F11/R5 顺带修：宽 range 守卫（⛔ 整份拼接/OOM）。
  // 放在归属/规划**之前**：超阈值请求不做任何文档拼接/归属读盘，直接结构化 range-too-wide。
  const rangeGuard = decompressRangeGuardOf({ selector, bySeq: ledger.bySeq })
  if (rangeGuard.ok !== true) {
    const reasons = []
    if (rangeGuard.code === 'range-too-wide') {
      if (Number.isInteger(rangeGuard.seqSpan) && rangeGuard.seqSpan > (rangeGuard.maxSeqSpan ?? 0)) {
        reasons.push(`seq 跨度 ${rangeGuard.seqSpan} > 上限 ${rangeGuard.maxSeqSpan}`)
      }
      if (Number.isFinite(rangeGuard.estimatedChars) && rangeGuard.estimatedChars > (rangeGuard.maxChars ?? 0)) {
        reasons.push(`预估字符 ${rangeGuard.estimatedChars} > 上限 ${rangeGuard.maxChars}`)
      }
    }
    return {
      ok: false,
      action: 'decompress',
      readOnly: true,
      sessionId,
      code: rangeGuard.code,
      message: rangeGuard.code === 'range-too-wide'
        ? `请求范围过宽（${reasons.join(' / ') || '超阈值'}）：⛔ 不整份拼接；${rangeGuard.suggestion}`
        : (rangeGuard.message ?? '范围非法'),
      ...(rangeGuard.code === 'range-too-wide'
        ? {
          rangeGuard: {
            seqSpan: rangeGuard.seqSpan,
            estimatedChars: rangeGuard.estimatedChars,
            maxSeqSpan: rangeGuard.maxSeqSpan,
            maxChars: rangeGuard.maxChars,
            suggestion: rangeGuard.suggestion,
          },
        }
        : {}),
    }
  }
  // 归属：显式注入优先（测试/调用方），否则只读 events.jsonl（fail-soft）。
  const attribution = isObject(i.attribution)
    ? i.attribution
    : readChainAttributionOf(i.workspace, deps)
  const planned = planDecompressGroups({ blocks: ledger.blocks, selector, attribution, bySeq: ledger.bySeq })
  if (planned.ok !== true) {
    return { ok: false, action: 'decompress', readOnly: true, sessionId, code: planned.code, message: planned.message }
  }
  // 全块原文都缺失 ⇒ 结构化「已被清理」错误（部分缺失照常返回 + 标注）。
  const contentSegments = planned.groups.reduce((sum, group) => sum + group.segments, 0)
  if (contentSegments === 0) {
    return {
      ok: false,
      action: 'decompress',
      readOnly: true,
      sessionId,
      code: 'originals-missing',
      message: '该压缩块的原文本会话日志中已不可读（可能已被宿主清理；⛔ 不猜内容）',
      stats: planned.stats,
    }
  }
  const document = buildDecompressDocument({
    groups: planned.groups,
    bySeq: ledger.bySeq,
    selector,
    sessionId,
  })
  const block = selector.kind === 'block' ? blockMetaOf(selector.block) : null
  const logMeta = {
    path: logPath,
    bytes: stat.size,
    frames: Number.isFinite(decoded.stats?.frames) ? decoded.stats.frames : null,
    events: Number.isFinite(decoded.stats?.events) ? decoded.stats.events : decoded.events.length,
    tornTail: decoded.stats?.tornTail === true,
    skippedFrames: Number.isFinite(decoded.stats?.skippedFrames) ? decoded.stats.skippedFrames : null,
    sha256: textOf(decoded.stats?.sha256) || null,
  }
  const meta = {
    ok: true,
    action: 'decompress',
    readOnly: true,
    sessionId,
    log: logMeta,
    selector: selector.kind === 'block'
      ? { kind: 'block', compactionId: selector.block.blockId, blockOrdinal: `b${selector.block.ordinal}` }
      : { kind: 'range', startSeq: selector.startSeq, endSeq: selector.endSeq },
    ...(block === null ? {} : { block }),
    ...(selector.kind === 'block'
      ? { range: { startSeq: selector.block.startSeq, endSeq: selector.block.endSeq } }
      : { range: { startSeq: selector.startSeq, endSeq: selector.endSeq } }),
    groups: document.groups,
    blocks: ledger.blocks.length,
    attribution: {
      ok: attribution.ok === true,
      source: textOf(attribution.source) || 'none',
      rows: Number.isFinite(attribution.rows) ? attribution.rows : 0,
      truncated: attribution.truncated === true,
      ...(textOf(attribution.code) === '' ? {} : { code: textOf(attribution.code) }),
      note: '归属=压缩审计（events.jsonl compression/performed）的 chainId；无归属块按「同压缩段」分组。只读 join，不写账本。',
    },
    stats: { ...document.stats, ...planned.stats, logDecode: decoded.stats ?? null, ledgerErrors: ledger.errors },
    note: selector.kind === 'block'
      ? `只读恢复压缩块 b${selector.block.ordinal}（${selector.block.blockId}）的 shadowed 原文；同任务（同链）内合并去重，跨任务不去重。offset/limit 续页；日志保留原文、decompress 不写任何账本/state。`
      : `只读恢复 seq ${selector.startSeq}..${selector.endSeq} 的原文；同任务（同链）内按 seq 合并去重、跨任务各自保留并带归属；未覆盖正文单列。offset/limit 续页；不写任何账本/state。`,
  }
  if (planned.stats.missingSeqs > 0) {
    trace(`decompress ${sessionId}: ${planned.stats.missingSeqs} shadowed seq(s) missing from log (partial recovery)`)
  }
  cacheSet(cacheKey, { document, meta })
  trace(`decompress ${sessionId}: ok groups=${planned.stats.groups} rows=${planned.stats.totalSeqs} chars=${document.text.length} deduped=${planned.stats.duplicateSeqsDeduped} crossShared=${planned.stats.crossGroupSharedSeqs}`)
  return pageResultOf({ document, meta }, i.args)
}

export default {
  DECOMPRESS_DEFAULT_LIMIT_CHARS,
  DECOMPRESS_MAX_LIMIT_CHARS,
  DECOMPRESS_MAX_LOG_BYTES,
  DECOMPRESS_ATTRIBUTION_MAX_BYTES,
  DECOMPRESS_CACHE_MAX_ENTRIES,
  DECOMPRESS_CACHE_MAX_BYTES,
  DECOMPRESS_MAX_RANGE_SEQS,
  DECOMPRESS_MAX_RANGE_CHARS,
  buildCompactionLedgerFromEvents,
  resolveDecompressSelector,
  decompressRangeGuardOf,
  planDecompressGroups,
  buildDecompressDocument,
  buildDecompressPage,
  readChainAttributionOf,
  renderContentEventText,
  decompressCompactionLog,
  clearDecompressCache,
  configureDecompressCacheLimits,
  decompressCacheStats,
  planDecompressCacheEviction,
}
