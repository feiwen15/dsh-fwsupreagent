/**
 * context-search.js — F11/R2：
 * `superagent_compress action:"search"` 的**只读检索内核**（压缩内容找回）。
 *
 * 口径来源：
 *  - `早期证据目录` §R2：「在『压缩块摘要 + 被遮蔽原文』上检索（关键词，中英混合；
 *    CJK bigram + 词干 + 子串）；命中返回块 id/compactionId/摘要片段/原文行号范围；支持 limit/scope
 *    （summaries|originals|both）；只读」；
 *  - 执行单元 【实现】①–④（新叶子 `plugin/host/context-search.js`、纯函数/可注入 deps；
 *    limit 默认 ~10/上限 ~50；scope 缺省 both；空 query/无命中 ⇒ 结构化空结果不报错；只读）；
 *  - 按用户要求（`早期证据目录`）。
 *
 * 语料（**全部只读**，不写账本/state/日志/事件；不触发压缩）：
 *  - **summaries**：会话日志 `compaction/summary` 事件（压缩块摘要/锚点卡权威记录；复用
 *    `context-decompress.js#buildCompactionLedgerFromEvents` 的块账本，⛔ 另写账本解析）＋
 *    `state.compressionMilestones`（链归属/块号；【已核实】该账本无摘要正文）＋
 *    `state.lastCompressionSuccess`/`state.lastCompression`（`result.summary` 状态侧摘要；
 * 日志不可读时仍可检索，fail-soft）；
 *  - **originals**：日志中压缩块 `shadowedSeqs` 覆盖的正文事件（同 seq 只读解码；复用
 *    `context-decompress.js#renderContentEventText`，⛔ 第二套事件渲染）；跳过压缩摘要事件与
 *    checkpoint 合成消息（它们不是「被遮蔽原文」）。
 *
 * 检索算法（纯函数，确定性）：
 *  - 大小写不敏感；CJK 连续片段 → **bigram**（单字片段保留单字）；拉丁/数字词 → **词干**（去
 *    ies/ing/ed/es/s 等常见后缀，保留原形一并匹配）＋ **子串**命中（`String#indexOf`，不做整词边界）；
 *  - 命中分 = 命中特征数 ×10 + 完整 query 短语 ×5；原文块命中再加 `min(命中事件数, 9)`（弱加成，
 * 避免大块仅凭体量压过精确摘要命中）；
 *  - 排序：score desc → 块起始 seq asc → 稳定键；总结果受 limit 约束（默认 10，上限 50）。
 *
 * 硬边界：
 *  - 复用 `context-export.js#locateSessionLogFile` + `#decodeSessionLogBuffer`（多帧 zstd/截断帧
 * 容错口径照现有实现，⛔ 另写解码）；
 *  - **只读**：本模块不 import storage、不持有任何写函数（不写日志/账本/state/events/settings）；
 *  - 永不抛：所有失败返回结构化 `{ok:false,...}` 或 `ok:true` + 不可得标记（fail-soft）。
 *
 * 数据面说明（【已核实】）：
 *  - `compaction/summary` 事件含 `compactionId/summary/shadowedRange{start,end}/shadowedSeqs[]/
 *    shadowedTokenCount`（R1 真机证据 `早期证据目录`）；
 *  - 块归属（compactionId → chainId）只读 join：`<workspace>/.superagent/events.jsonl` 的
 *    `compression/performed` 成功行（复用 `context-decompress.js#readChainAttributionOf`）＋
 *    `state.compressionMilestones[].chainId`（fail-soft；读不到 ⇒ 不归属，不阻断检索）。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { buildCompactionLedgerFromEvents, readChainAttributionOf, renderContentEventText } from './context-decompress.js'
import { decodeSessionLogBuffer, locateSessionLogFile } from './context-export.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 检索命中条数默认上限（≈10；plan「limit」口径）。 */
export const SEARCH_DEFAULT_LIMIT = 10
/** 检索命中条数硬上限（≈50；防一次检索把上下文灌爆）。 */
export const SEARCH_MAX_LIMIT = 50
/** scope 三值（缺省 both）。 */
export const SEARCH_SCOPES = Object.freeze(['summaries', 'originals', 'both'])
export const SEARCH_SCOPE_SUMMARIES = 'summaries'
export const SEARCH_SCOPE_ORIGINALS = 'originals'
export const SEARCH_SCOPE_BOTH = 'both'
/** query 字符上限（超长 ⇒ 结构化空结果，不报错）。 */
export const SEARCH_MAX_QUERY_CHARS = 400
/** 单次 query 最多保留的检索特征数（防超长 CJK 串造 10^3 级 bigram）。 */
export const SEARCH_MAX_FEATURES = 200
/** 会话日志只读解码上限（超过 ⇒ 结构化 `log-too-large`，不 OOM）。 */
export const SEARCH_MAX_LOG_BYTES = 256 * 1024 * 1024
/** state.json 只读上限（超过 ⇒ 不读 state，fail-soft）。 */
export const SEARCH_MAX_STATE_BYTES = 64 * 1024 * 1024
/** 单次检索最多扫描的 shadowed seq 数（超过 ⇒ `truncated` 标记，不无限扫）。 */
export const SEARCH_MAX_SCAN_EVENTS = 200000
/** 原文索引缓存上限（渲染后字符总量；超限 ⇒ 只缓存块摘要，不缓存原文）。 */
export const SEARCH_CACHE_MAX_CHARS = 8 * 1024 * 1024
/** snippet 窗口（前/后字符数 + 输出上限）。 */
export const SEARCH_SNIPPET_BEFORE = 80
export const SEARCH_SNIPPET_AFTER = 120
export const SEARCH_SNIPPET_MAX = 240
/** 原文命中时回传的 seq 样本上限。 */
export const SEARCH_MAX_SEQ_SAMPLE = 20

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const asArray = (value) => (Array.isArray(value) ? value : [])
const clip = (value, max) => {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
const isoOf = (value) => {
  if (typeof value === 'string' && value.trim() !== '') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) {
    try { return new Date(value).toISOString() } catch { return null }
  }
  return null
}

/** CJK 连续片段（Han / Hiragana / Katakana / Hangul；bigram 分词用）。 */
const CJK_SEGMENT_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u
/** 检索切段：CJK 连续片段 或 拉丁/数字词（保留 ._- 以便命中文件名/版本号）。 */
const SEGMENT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9][a-z0-9._-]*/gu

// ---------------------------------------------------------------------------
// query 归一 / 分词 / 词干 / 打分 / 片段（纯函数）
// ---------------------------------------------------------------------------

/**
 * 英文轻量词干（只去常见后缀，**允许过度切**——因为匹配是子串匹配，词干仍是原词前缀；
 * ies→y 这种非前缀变换由「原形一并入特征」兜底）。
 * @param {string} token 小写词
 * @returns {string}
 */
export function stemEnglishToken(token) {
  let text = typeof token === 'string' ? token : ''
  if (text.length <= 3) return text
  if (text.endsWith('ies') && text.length > 4) return `${text.slice(0, -3)}y`
  if (text.endsWith('sses') && text.length > 5) return text.slice(0, -2)
  if (text.endsWith('ing') && text.length > 5) text = text.slice(0, -3)
  else if (text.endsWith('ed') && text.length > 4) text = text.slice(0, -2)
  else if (text.endsWith('ly') && text.length > 5) text = text.slice(0, -2)
  else if (text.endsWith('es') && text.length > 4) text = text.slice(0, -2)
  else if (text.endsWith('s') && !text.endsWith('ss') && text.length > 3) text = text.slice(0, -1)
  // running → runn → run（去尾双写辅音；仍是原词前缀）。
  if (text.length > 3 && /([a-z])\1$/u.test(text)) text = text.slice(0, -1)
  return text
}

/**
 * query → 检索特征（CJK bigram / 英文词干 + 原形；去重保序）。
 * @param {string} query
 * @returns {{terms: Array<{term:string, kind:string}>, phrase:string, truncated:boolean}}
 */
export function tokenizeSearchQuery(query) {
  const raw = typeof query === 'string' ? query.toLowerCase() : ''
  const terms = []
  const seen = new Set()
  const push = (term, kind) => {
    const value = typeof term === 'string' ? term : ''
    if (value === '' || seen.has(value)) return
    seen.add(value)
    terms.push({ term: value, kind })
  }
  for (const segment of raw.match(SEGMENT_RE) ?? []) {
    if (CJK_SEGMENT_RE.test(segment)) {
      const chars = [...segment]
      if (chars.length === 1) push(chars[0], 'cjk-char')
      else for (let index = 0; index + 1 < chars.length; index += 1) push(`${chars[index]}${chars[index + 1]}`, 'cjk-bigram')
      continue
    }
    const token = segment.replace(/[._-]+$/u, '')
    if (token.length < 2) continue
    const stem = stemEnglishToken(token)
    push(stem, 'term')
    if (stem !== token) push(token, 'term')
  }
  const truncated = terms.length > SEARCH_MAX_FEATURES
  return {
    terms: truncated ? terms.slice(0, SEARCH_MAX_FEATURES) : terms,
    phrase: raw.replace(/\s+/gu, ' ').trim(),
    truncated,
  }
}

/**
 * 文本打分（纯函数）：命中特征数 ×10 + 完整短语 ×5；无命中 ⇒ null。
 * @param {string} text 候选文本
 * @param {Array<{term:string}>} terms 检索特征
 * @param {string} [phrase] 归一后的完整 query（仅作加分/定位）
 * @returns {{score:number, matched:number, matchedTerms:string[], phraseHit:boolean, firstIndex:number}|null}
 */
export function scoreSearchText(text, terms, phrase = '') {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return null
  const lower = raw.toLowerCase()
  let matched = 0
  let firstIndex = -1
  const matchedTerms = []
  for (const feature of asArray(terms)) {
    const term = typeof feature?.term === 'string' ? feature.term : ''
    if (term === '') continue
    const index = lower.indexOf(term)
    if (index < 0) continue
    matched += 1
    matchedTerms.push(term)
    if (firstIndex < 0 || index < firstIndex) firstIndex = index
  }
  const phraseText = typeof phrase === 'string' ? phrase : ''
  const phraseIndex = phraseText.length >= 2 ? lower.indexOf(phraseText) : -1
  const phraseHit = phraseIndex >= 0
  if (matched === 0 && phraseHit !== true) return null
  if (phraseHit && (firstIndex < 0 || phraseIndex < firstIndex)) firstIndex = phraseIndex
  return {
    score: matched * 10 + (phraseHit ? 5 : 0),
    matched,
    matchedTerms,
    phraseHit,
    firstIndex: firstIndex < 0 ? 0 : firstIndex,
  }
}

/**
 * 命中位置 → 可读片段（折叠空白；带省略号；有界）。
 * @param {string} text
 * @param {number} index 命中起点（字符）
 * @returns {string}
 */
export function snippetAround(text, index, options = {}) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return ''
  const before = Number.isFinite(options?.before) ? Math.max(0, Math.floor(options.before)) : SEARCH_SNIPPET_BEFORE
  const after = Number.isFinite(options?.after) ? Math.max(0, Math.floor(options.after)) : SEARCH_SNIPPET_AFTER
  const max = Number.isFinite(options?.max) ? Math.max(16, Math.floor(options.max)) : SEARCH_SNIPPET_MAX
  const hit = Number.isFinite(index) && index > 0 ? Math.floor(index) : 0
  const start = Math.max(0, hit - before)
  const end = Math.min(raw.length, hit + after)
  let snippet = raw.slice(start, end).replace(/\s+/gu, ' ').trim()
  if (snippet.length > max) snippet = `${snippet.slice(0, max - 1)}…`
  const prefix = start > 0 ? '…' : ''
  const suffix = end < raw.length ? '…' : ''
  return `${prefix}${snippet}${suffix}`
}

// ---------------------------------------------------------------------------
// 请求归一（scope/limit/空 query）
// ---------------------------------------------------------------------------

/**
 * 归一 search 请求（纯函数；非法值回落默认，**不抛**）。
 * @param {object} [args] 工具参数
 * @returns {{query:string, scope:string, limit:number, emptyReason:string, terms:Array, phrase:string, featuresTruncated:boolean}}
 */
export function normalizeSearchRequest(args = {}) {
  const a = isObject(args) ? args : {}
  const query = (typeof a.query === 'string' ? a.query : '')
    .replace(/[\u0000-\u001f\u007f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  const scope = SEARCH_SCOPES.includes(a.scope) ? a.scope : SEARCH_SCOPE_BOTH
  const rawLimit = typeof a.limit === 'number' ? a.limit : Number(a.limit)
  const fallbackLimit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.floor(rawLimit) : SEARCH_DEFAULT_LIMIT
  const limit = Math.min(Math.max(fallbackLimit, 1), SEARCH_MAX_LIMIT)
  let emptyReason = ''
  if (query === '') emptyReason = 'empty-query'
  else if (query.length > SEARCH_MAX_QUERY_CHARS) emptyReason = 'query-too-long'
  const tokenized = tokenizeSearchQuery(query)
  if (emptyReason === '' && tokenized.terms.length === 0) emptyReason = 'no-searchable-tokens'
  return {
    query,
    scope,
    limit,
    emptyReason,
    terms: tokenized.terms,
    phrase: tokenized.phrase,
    featuresTruncated: tokenized.truncated,
  }
}

const EMPTY_NOTES = Object.freeze({
  'empty-query': '空 query：无命中（不报错；未读日志/账本）。',
  'no-searchable-tokens': 'query 不含可检索词（仅标点/空白）：无命中（不报错）。',
  'query-too-long': `query 超过 ${SEARCH_MAX_QUERY_CHARS} 字符上限：无命中（不报错；请缩短关键词）。`,
})

// ---------------------------------------------------------------------------
// 语料 A：压缩块摘要（日志块 + state 记录）
// ---------------------------------------------------------------------------

function stateMilestoneRowsOf(state, records) {
  const ledger = isObject(state) && isObject(state.compressionMilestones) ? state.compressionMilestones : {}
  const chainById = {}
  for (const raw of Object.values(ledger)) {
    if (!isObject(raw)) continue
    records.milestones += 1
    const compactionId = textOf(raw.compactionId)
    const chainId = textOf(raw.chainId)
    if (compactionId !== '' && chainId !== '') chainById[compactionId] = chainId
  }
  return chainById
}

/**
 * state 侧摘要行（**只读投影**；`compressionMilestones` 无摘要正文 ⇒ 只提供链归属；
 * 摘要正文来自 `lastCompressionSuccess`/`lastCompression.result.summary`）。
 * @param {object} [state] 账本文档
 * @returns {{rows:object[], chainById:Object<string,string>, records:object}}
 */
export function stateSummaryRowsOf(state) {
  const records = { milestones: 0, lastCompressionSuccess: false, lastCompression: false, rows: 0 }
  const chainById = stateMilestoneRowsOf(state, records)
  const rows = []
  const seen = new Set()
  const push = (field, stateField) => {
    const record = isObject(state) && isObject(state[field]) ? state[field] : null
    if (record === null) return
    records[field] = true
    const result = isObject(record.result) ? record.result : {}
    const compactionId = textOf(result.compactionId)
    const summaryText = typeof result.summary === 'string' ? result.summary : ''
    const range = isObject(result.shadowedRange)
      ? result.shadowedRange
      : (isObject(record.shadowedRange) ? record.shadowedRange : {})
    const startSeq = Number.isInteger(result.startSeq)
      ? result.startSeq
      : (Number.isInteger(range.start) ? range.start : null)
    const endSeq = Number.isInteger(result.endSeq)
      ? result.endSeq
      : (Number.isInteger(range.end) ? range.end : null)
    const dedupeKey = compactionId !== '' ? `id:${compactionId}` : `text:${summaryText}`
    if (seen.has(dedupeKey)) return
    seen.add(dedupeKey)
    rows.push({
      compactionId: compactionId === '' ? null : compactionId,
      blockOrdinal: null,
      rowKey: `state#${rows.length}`,
      chainId: compactionId === '' ? null : (chainById[compactionId] ?? null),
      startSeq,
      endSeq,
      summaryText,
      source: 'state',
      stateField,
      summaryFrom: 'state',
      createdAt: isoOf(record.at),
      shadowedTokenCount: Number.isFinite(result.shadowedTokenCount) ? result.shadowedTokenCount : null,
    })
  }
  // 成功记录先入（lastCompression 成功时与成功记录同内容 ⇒ 由 seen 去重）。
  push('lastCompressionSuccess', 'state:lastCompressionSuccess')
  push('lastCompression', 'state:lastCompression')
  records.rows = rows.length
  return { rows, chainById, records }
}

/**
 * 日志块 → 摘要行（只读投影；chainId 由调用方 join 后补）。
 * @param {object[]} blocks `buildCompactionLedgerFromEvents` 的 blocks
 * @returns {object[]}
 */
export function logSummaryRowsOf(blocks) {
  return asArray(blocks).map((block) => ({
    compactionId: textOf(block.blockId) === '' ? null : block.blockId,
    blockOrdinal: Number.isInteger(block.ordinal) ? `b${block.ordinal}` : null,
    rowKey: Number.isInteger(block.ordinal) ? `log#${block.ordinal}` : '',
    chainId: null,
    startSeq: Number.isInteger(block.startSeq) ? block.startSeq : null,
    endSeq: Number.isInteger(block.endSeq) ? block.endSeq : null,
    summaryText: typeof block.summaryText === 'string' ? block.summaryText : '',
    source: 'log',
    summaryFrom: 'log',
    createdAt: isoOf(block.createdAt),
    shadowedTokenCount: Number.isFinite(block.shadowedTokenCount) ? block.shadowedTokenCount : null,
  }))
}

/**
 * 合并日志摘要 + state 摘要（同一 compactionId ⇒ **一行**，日志正文优先、state 补链归属/缺正文；
 * state-only 记录（如日志已被清理）照常保留）。
 * @param {object[]} logRows
 * @param {object[]} stateRows
 * @param {Object<string,string>} [chainById] compactionId → chainId（审计/里程碑）
 * @returns {{rows:object[], stats:object}}
 */
export function mergeSearchSummaries(logRows, stateRows, chainById = {}) {
  const chainMap = isObject(chainById) ? chainById : {}
  const stateById = new Map()
  for (const row of asArray(stateRows)) {
    if (typeof row?.compactionId === 'string' && row.compactionId !== '' && !stateById.has(row.compactionId)) stateById.set(row.compactionId, row)
  }
  const rows = []
  const stats = { logBlocks: 0, stateRecords: asArray(stateRows).length, mergedIntoLog: 0, stateOnly: 0 }
  const usedState = new Set()
  for (const raw of asArray(logRows)) {
    const row = { ...raw }
    stats.logBlocks += 1
    const compactionId = typeof row.compactionId === 'string' ? row.compactionId : ''
    const stateRow = compactionId === '' ? undefined : stateById.get(compactionId)
    if (stateRow !== undefined) {
      usedState.add(stateRow)
      stats.mergedIntoLog += 1
      if (row.chainId === null && typeof stateRow.chainId === 'string' && stateRow.chainId !== '') row.chainId = stateRow.chainId
      if (textOf(row.summaryText) === '' && textOf(stateRow.summaryText) !== '') {
        row.summaryText = stateRow.summaryText
        row.summaryFrom = 'state'
      }
    }
    if (row.chainId === null && compactionId !== '' && textOf(chainMap[compactionId]) !== '') row.chainId = textOf(chainMap[compactionId])
    rows.push(row)
  }
  for (const stateRow of asArray(stateRows)) {
    if (usedState.has(stateRow)) continue
    const row = { ...stateRow }
    const compactionId = typeof row.compactionId === 'string' ? row.compactionId : ''
    if (row.chainId === null && compactionId !== '' && textOf(chainMap[compactionId]) !== '') row.chainId = textOf(chainMap[compactionId])
    rows.push(row)
    stats.stateOnly += 1
  }
  return { rows, stats }
}

// ---------------------------------------------------------------------------
// 语料 B：被遮蔽原文（日志 shadowedSeqs → 正文）
// ---------------------------------------------------------------------------

/**
 * 压缩块 `shadowedSeqs` → 原文检索行（只读；跳过压缩摘要/checkpoint 合成消息与缺失 seq）。
 * @param {object[]} blocks 压缩块账本
 * @param {Map<number,object>} bySeq seq → 会话事件
 * @param {{maxScanEvents?:number}} [options]
 * @returns {{rows:object[], stats:object}}
 */
export function buildOriginalSearchRows(blocks, bySeq, options = {}) {
  const map = bySeq instanceof Map ? bySeq : new Map()
  const maxScanEvents = Number.isFinite(options?.maxScanEvents) ? Math.max(1, Math.floor(options.maxScanEvents)) : SEARCH_MAX_SCAN_EVENTS
  const rows = []
  const stats = { blocks: 0, events: 0, scannedSeqs: 0, missingSeqs: 0, skippedEvents: 0, chars: 0, truncated: false }
  for (const block of asArray(blocks)) {
    const entries = []
    for (const seq of asArray(block.shadowedSeqs)) {
      if (stats.scannedSeqs >= maxScanEvents) { stats.truncated = true; break }
      stats.scannedSeqs += 1
      const event = map.get(seq)
      if (event === undefined) { stats.missingSeqs += 1; continue }
      // 压缩摘要事件（前序块被再压缩）与 checkpoint 合成消息不是「被遮蔽原文」；
      // 它们的摘要正文已由 summaries 语料覆盖。
      if (event.type === 'compaction/summary') { stats.skippedEvents += 1; continue }
      if (event.type === 'user/message') {
        const source = isObject(event.data) && isObject(event.data.source) ? event.data.source : {}
        if (textOf(source.kind) === 'compact-checkpoint') { stats.skippedEvents += 1; continue }
      }
      const text = renderContentEventText(event)
      if (text === null || text.trim() === '') { stats.skippedEvents += 1; continue }
      entries.push({ seq, text })
      stats.events += 1
      stats.chars += text.length
    }
    if (entries.length > 0) {
      rows.push({
        compactionId: textOf(block.blockId),
        blockOrdinal: Number.isInteger(block.ordinal) ? `b${block.ordinal}` : null,
        rowKey: `originals#${rows.length}`,
        chainId: null,
        startSeq: Number.isInteger(block.startSeq) ? block.startSeq : null,
        endSeq: Number.isInteger(block.endSeq) ? block.endSeq : null,
        summaryText: '',
        source: 'log',
        createdAt: isoOf(block.createdAt),
        shadowedTokenCount: Number.isFinite(block.shadowedTokenCount) ? block.shadowedTokenCount : null,
        entries,
      })
      stats.blocks += 1
    }
  }
  return { rows, stats }
}

// ---------------------------------------------------------------------------
// 语料检索（纯函数；summaries + originals 合并为按块命中）
// ---------------------------------------------------------------------------

/** 命中行键：同 compactionId 的摘要行/原文行合并为一条命中。 */
function rowKeyOf(row) {
  const compactionId = typeof row?.compactionId === 'string' ? row.compactionId : ''
  if (compactionId !== '') return `id:${compactionId}`
  return `row:${typeof row?.rowKey === 'string' ? row.rowKey : ''}`
}

/** 命中基础字段（同块摘要+原文命中合并；缺失字段由后到行补齐）。 */
function ensureHit(hitsByKey, hits, row) {
  const key = rowKeyOf(row)
  let hit = hitsByKey.get(key)
  if (hit !== undefined) {
    if (hit.blockId === null && typeof row.blockOrdinal === 'string') hit.blockId = row.blockOrdinal
    if (hit.compactionId === null && typeof row.compactionId === 'string') hit.compactionId = row.compactionId
    if (hit.chainId === null && typeof row.chainId === 'string' && row.chainId !== '') hit.chainId = row.chainId
    if (hit.shadowedTokenCount === null && Number.isFinite(row.shadowedTokenCount)) hit.shadowedTokenCount = row.shadowedTokenCount
    if (hit.createdAt === null && typeof row.createdAt === 'string') hit.createdAt = row.createdAt
    if (hit.range.startSeq === null && Number.isInteger(row.startSeq)) hit.range.startSeq = row.startSeq
    if (hit.range.endSeq === null && Number.isInteger(row.endSeq)) hit.range.endSeq = row.endSeq
    const sources = new Set(String(hit.source).split('+'))
    if (typeof row.source === 'string' && row.source !== '') sources.add(row.source)
    hit.source = [...sources].sort().join('+')
    return hit
  }
  hit = {
    blockId: typeof row.blockOrdinal === 'string' ? row.blockOrdinal : null,
    compactionId: typeof row.compactionId === 'string' && row.compactionId !== '' ? row.compactionId : null,
    chainId: typeof row.chainId === 'string' && row.chainId !== '' ? row.chainId : null,
    matchedIn: [],
    score: 0,
    range: {
      startSeq: Number.isInteger(row.startSeq) ? row.startSeq : null,
      endSeq: Number.isInteger(row.endSeq) ? row.endSeq : null,
    },
    shadowedTokenCount: Number.isFinite(row.shadowedTokenCount) ? row.shadowedTokenCount : null,
    createdAt: typeof row.createdAt === 'string' ? row.createdAt : null,
    source: typeof row.source === 'string' && row.source !== '' ? row.source : 'log',
  }
  hitsByKey.set(key, hit)
  hits.push(hit)
  return hit
}

/**
 * 在「摘要行 + 原文行」语料上检索（纯函数；limit 约束总命中数）。
 *
 * @param {{query?:string, scope?:string, limit?:number, summaryRows?:object[], originalRows?:object[],
 *   features?:object}} [input]
 * @returns {{query:string, scope:string, limit:number, total:number, returned:number, truncated:boolean,
 *   hits:object[], queryFeatures:object}}
 */
export function searchContextCorpus(input = {}) {
  const i = isObject(input) ? input : {}
  const request = isObject(i.features)
    ? i.features
    : normalizeSearchRequest({ ...(typeof i.query === 'string' ? { query: i.query } : {}), ...(i.scope === undefined ? {} : { scope: i.scope }), ...(i.limit === undefined ? {} : { limit: i.limit }) })
  const scope = SEARCH_SCOPES.includes(request.scope) ? request.scope : SEARCH_SCOPE_BOTH
  const limit = Number.isFinite(request.limit) ? Math.min(Math.max(Math.floor(request.limit), 1), SEARCH_MAX_LIMIT) : SEARCH_DEFAULT_LIMIT
  const wantSummaries = scope === SEARCH_SCOPE_SUMMARIES || scope === SEARCH_SCOPE_BOTH
  const wantOriginals = scope === SEARCH_SCOPE_ORIGINALS || scope === SEARCH_SCOPE_BOTH
  const terms = asArray(request.terms)
  const phrase = typeof request.phrase === 'string' ? request.phrase : ''
  const hits = []
  const hitsByKey = new Map()
  if (wantSummaries) {
    for (const row of asArray(i.summaryRows)) {
      const summaryText = typeof row?.summaryText === 'string' ? row.summaryText : ''
      if (summaryText === '') continue
      const scored = scoreSearchText(summaryText, terms, phrase)
      if (scored === null) continue
      const hit = ensureHit(hitsByKey, hits, row)
      hit.matchedIn.push('summaries')
      hit.summarySnippet = snippetAround(summaryText, scored.firstIndex)
      hit.summaryMatch = { terms: scored.matched, phrase: scored.phraseHit === true }
      hit.score += scored.score * 10
    }
  }
  if (wantOriginals) {
    for (const row of asArray(i.originalRows)) {
      const entries = asArray(row?.entries)
      if (entries.length === 0) continue
      let best = null
      let matchedEvents = 0
      let firstSeq = null
      let lastSeq = null
      const sample = []
      for (const entry of entries) {
        const scored = scoreSearchText(entry?.text, terms, phrase)
        if (scored === null) continue
        const seq = Number.isInteger(entry.seq) ? entry.seq : null
        matchedEvents += 1
        if (seq !== null) {
          if (firstSeq === null || seq < firstSeq) firstSeq = seq
          if (lastSeq === null || seq > lastSeq) lastSeq = seq
          if (sample.length < SEARCH_MAX_SEQ_SAMPLE) sample.push(seq)
        }
        if (best === null || scored.score > best.scored.score) best = { entry, scored }
      }
      if (best === null) continue
      const hit = ensureHit(hitsByKey, hits, row)
      hit.matchedIn.push('originals')
      hit.snippet = snippetAround(best.entry.text, best.scored.firstIndex)
      hit.snippetSeq = Number.isInteger(best.entry.seq) ? best.entry.seq : null
      hit.originalMatch = { terms: best.scored.matched, phrase: best.scored.phraseHit === true, events: matchedEvents }
      hit.matchedSeqs = { count: matchedEvents, first: firstSeq, last: lastSeq, sample }
      hit.score += best.scored.score * 10 + Math.min(matchedEvents, 9)
    }
  }
  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    const aSeq = a.range.startSeq ?? Number.POSITIVE_INFINITY
    const bSeq = b.range.startSeq ?? Number.POSITIVE_INFINITY
    if (aSeq !== bSeq) return aSeq - bSeq
    return String(a.blockId ?? a.compactionId ?? '').localeCompare(String(b.blockId ?? b.compactionId ?? ''))
  })
  const total = hits.length
  const returned = Math.min(total, limit)
  return {
    query: typeof request.query === 'string' ? request.query : '',
    scope,
    limit,
    total,
    returned,
    truncated: total > returned,
    hits: hits.slice(0, returned),
    queryFeatures: {
      terms: terms.length,
      phrase: phrase !== '',
      termsTruncated: request.featuresTruncated === true,
    },
  }
}

// ---------------------------------------------------------------------------
// 只读加载：state / 归属 / 会话日志（带进程内有界缓存）
// ---------------------------------------------------------------------------

const searchCache = new Map()

/** 清空检索语料缓存（测试隔离用；生产一般无需调用）。 */
export function clearSearchCache() {
  searchCache.clear()
}

function cacheGet(key) {
  const value = searchCache.get(key)
  if (value === undefined) return null
  searchCache.delete(key)
  searchCache.set(key, value)
  return value
}

function cacheSet(key, value) {
  searchCache.set(key, value)
  while (searchCache.size > 1) {
    const oldest = searchCache.keys().next()
    if (oldest.done === true) break
    searchCache.delete(oldest.value)
  }
}

/**
 * 只读 state（显式 `input.state` 优先；否则读 `<workspace>/.superagent/state.json`）。
 * @returns {{ok:boolean, state:object|null, path:string, code?:string, message?:string}}
 */
function readStateReadOnly(workspace, explicitState, deps) {
  if (isObject(explicitState)) return { ok: true, state: explicitState, path: '', code: null }
  const ws = textOf(workspace)
  if (ws === '') return { ok: false, state: null, path: '', code: 'no-workspace' }
  const file = join(ws, SUPERAGENT_DIR, 'state.json')
  try {
    const stat = statSync(file)
    if (stat.isFile() !== true) return { ok: false, state: null, path: file, code: 'state-not-file' }
    if (stat.size > SEARCH_MAX_STATE_BYTES) return { ok: false, state: null, path: file, code: 'state-too-large' }
    const read = typeof deps.readStateText === 'function' ? deps.readStateText : (path) => readFileSync(path, 'utf8')
    const parsed = JSON.parse(String(read(file) ?? ''))
    if (!isObject(parsed)) return { ok: false, state: null, path: file, code: 'state-invalid' }
    return { ok: true, state: parsed, path: file, code: null }
  } catch (error) {
    return { ok: false, state: null, path: file, code: 'state-unreadable', message: clip(String(error?.message ?? error), 200) }
  }
}

/**
 * 只读加载会话日志语料（定位/解码复用 context-export；块账本/原文渲染复用 context-decompress）。
 * @returns {Promise<object>} 永不抛
 */
async function loadLogCorpus(input) {
  const i = isObject(input) ? input : {}
  const deps = isObject(i.deps) ? i.deps : {}
  const sessionId = textOf(i.sessionId)
  const logFile = textOf(i.logFile)
  const needOriginals = i.needOriginals === true
  const unavailable = (code, message) => ({ available: false, code, message: textOf(message), blocks: [], originals: null, originalsStats: null, logMeta: null, cacheHit: false })
  if (sessionId === '' && logFile === '') return unavailable('no-session', 'search 需要当前会话 id（⛔ 不猜会话）')
  const locate = typeof deps.locateSessionLogFile === 'function' ? deps.locateSessionLogFile : locateSessionLogFile
  let located
  try {
    located = await locate({ sessionId, ...(logFile === '' ? {} : { file: logFile }) })
  } catch (error) {
    return unavailable('session-log-locate-failed', `会话日志定位失败：${String(error).slice(0, 200)}`)
  }
  if (!isObject(located) || located.ok !== true || textOf(located.path) === '') {
    return unavailable(textOf(located?.code) || 'session-log-missing', '本会话日志不可用（可能已被宿主清理/未落盘）；search 只读本会话 append-only 日志（⛔ 不猜其它会话）')
  }
  const logPath = located.path
  const statOf = typeof deps.statSync === 'function' ? deps.statSync : statSync
  let stat
  try { stat = statOf(logPath) } catch { return unavailable('session-log-missing', `会话日志文件不可读：${logPath}`) }
  if (stat.isFile() !== true || stat.size === 0) return unavailable('context/empty-log', `会话日志为空：${logPath}`)
  if (stat.size > SEARCH_MAX_LOG_BYTES) {
    return unavailable('log-too-large', `会话日志 ${stat.size}B 超过只读解码上限 ${SEARCH_MAX_LOG_BYTES}B（⛔ 不 OOM）`)
  }
  const cacheKey = `${logPath}|${stat.size}|${Math.floor(stat.mtimeMs)}`
  const cached = cacheGet(cacheKey)
  if (cached !== null && (needOriginals !== true || cached.originals !== null)) {
    return { ...cached, available: true, code: null, message: '', cacheHit: true }
  }
  let buffer
  try {
    const read = typeof deps.readFile === 'function' ? deps.readFile : (path) => readFileSync(path)
    buffer = read(logPath)
  } catch (error) {
    return unavailable('session-log-read-failed', `会话日志读取失败：${String(error).slice(0, 200)}`)
  }
  let decoded
  try {
    const decode = typeof deps.decodeSessionLogBuffer === 'function' ? deps.decodeSessionLogBuffer : decodeSessionLogBuffer
    decoded = decode(buffer)
  } catch (error) {
    return unavailable('session-log-decode-failed', `会话日志解码失败（截断帧/格式异常）：${String(error).slice(0, 200)}`)
  }
  if (!isObject(decoded) || decoded.ok !== true) {
    return unavailable(textOf(decoded?.code) || 'session-log-decode-failed', textOf(decoded?.message) || '会话日志解码失败（zstd 不可用/0 事件）')
  }
  const ledger = buildCompactionLedgerFromEvents(decoded.events)
  const blocks = ledger.blocks
  let originals = null
  let originalsStats = null
  if (needOriginals === true) {
    const built = buildOriginalSearchRows(blocks, ledger.bySeq)
    originals = built.rows
    originalsStats = built.stats
  }
  const logMeta = {
    path: logPath,
    bytes: stat.size,
    mtimeMs: Math.floor(stat.mtimeMs),
    frames: Number.isFinite(decoded.stats?.frames) ? decoded.stats.frames : null,
    events: Number.isFinite(decoded.stats?.events) ? decoded.stats.events : decoded.events.length,
    tornTail: decoded.stats?.tornTail === true,
    skippedFrames: Number.isFinite(decoded.stats?.skippedFrames) ? decoded.stats.skippedFrames : null,
    sha256: textOf(decoded.stats?.sha256) || null,
  }
  const entry = { blocks, originals, originalsStats, logMeta, ledgerErrors: asArray(ledger.errors) }
  // 原文超过缓存上限 ⇒ 只缓存块摘要（下次 originals 检索重新解码；⛔ 让缓存无界增长）。
  if (needOriginals !== true || (originalsStats !== null && originalsStats.chars <= SEARCH_CACHE_MAX_CHARS)) cacheSet(cacheKey, entry)
  else cacheSet(cacheKey, { ...entry, originals: null, originalsStats: null })
  return { ...entry, available: true, code: null, message: '', cacheHit: false }
}

/**
 * chainId 归属合并（审计行优先，`compressionMilestones` 次之；只读 fail-soft）。
 * @param {object} attribution
 * @param {Object<string,string>} stateChainById
 * @returns {Object<string,string>}
 */
function chainAttributionOf(attribution, stateChainById) {
  const out = {}
  const rows = isObject(attribution) && isObject(attribution.byCompactionId) ? attribution.byCompactionId : {}
  for (const [compactionId, chainId] of Object.entries(rows)) {
    const id = textOf(compactionId)
    const chain = textOf(chainId)
    if (id !== '' && chain !== '') out[id] = chain
  }
  for (const [compactionId, chainId] of Object.entries(isObject(stateChainById) ? stateChainById : {})) {
    const id = textOf(compactionId)
    const chain = textOf(chainId)
    if (id !== '' && chain !== '' && out[id] === undefined) out[id] = chain
  }
  return out
}

// ---------------------------------------------------------------------------
// 编排体（工具 action:"search" 唯一入口；只读、永不抛）
// ---------------------------------------------------------------------------

/**
 * @param {object} input
 * @param {string} [input.sessionId] 当前会话 id（只读本会话日志；'' ⇒ 仅 state 摘要可用）
 * @param {object} [input.args] 工具参数（query/scope/limit）
 * @param {string} [input.workspace] 工作区根（state/归属只读 join；'' ⇒ 不读）
 * @param {object} [input.state] 显式 state（测试/调用方注入；缺省读 workspace 下 state.json）
 * @param {object} [input.attribution] 显式归属映射（测试/调用方注入；缺省读 events.jsonl）
 * @param {string} [input.logFile] 显式会话日志文件（测试/fixture 用；工具不暴露）
 * @param {object} [input.deps] 注入面：locateSessionLogFile/readFile/decodeSessionLogBuffer/readStateText
 * @returns {Promise<object>} 结构化结果（永不抛）
 */
export async function searchContextFromSession(input = {}) {
  const i = isObject(input) ? input : {}
  const request = normalizeSearchRequest(i.args)
  const sessionId = textOf(i.sessionId)
  const base = {
    ok: true,
    action: 'search',
    readOnly: true,
    ...(sessionId === '' ? {} : { sessionId }),
    query: request.query,
    scope: request.scope,
    limit: request.limit,
  }
  const queryFeatures = {
    terms: request.terms.length,
    phrase: request.phrase !== '',
    termsTruncated: request.featuresTruncated === true,
  }
  if (request.emptyReason !== '') {
    // F9-C R4 原型键防线：常量表动态键查表先核自有键（原型键不得把 Function/Object 当文案返回）。
    const emptyNote = Object.hasOwn(EMPTY_NOTES, request.emptyReason)
      ? EMPTY_NOTES[request.emptyReason]
      : '空检索：无命中（不报错）。'
    return {
      ...base,
      total: 0,
      returned: 0,
      truncated: false,
      hits: [],
      queryFeatures,
      emptyReason: request.emptyReason,
      sources: { skipped: request.emptyReason },
      note: emptyNote,
    }
  }
  const deps = isObject(i.deps) ? i.deps : {}
  const workspace = textOf(i.workspace)

  // ① state 侧摘要（只读；缺省 workspace/.superagent/state.json）
  const stateRead = readStateReadOnly(workspace, i.state, deps)
  const stateProjection = stateRead.ok === true
    ? stateSummaryRowsOf(stateRead.state)
    : { rows: [], chainById: {}, records: { milestones: 0, lastCompressionSuccess: false, lastCompression: false, rows: 0 } }

  // ② 块归属（只读 join：审计事件优先；显式注入优先于读盘）
  let attribution
  if (isObject(i.attribution)) {
    attribution = { ok: true, source: 'injected', rows: 0, truncated: false, ...i.attribution }
  } else if (workspace !== '') {
    attribution = readChainAttributionOf(workspace, deps)
  } else {
    attribution = { ok: false, source: 'none', byCompactionId: {}, rows: 0, truncated: false, code: 'no-workspace' }
  }

  // ③ 会话日志语料（summaries 也要读日志：块摘要/锚点卡权威在日志；日志失败 ⇒ state-only fail-soft）
  const needOriginals = request.scope === SEARCH_SCOPE_ORIGINALS || request.scope === SEARCH_SCOPE_BOTH
  const log = await loadLogCorpus({ sessionId, logFile: i.logFile, needOriginals, deps })
  const chainById = chainAttributionOf(attribution, stateProjection.chainById)
  const logRows = log.available === true ? logSummaryRowsOf(log.blocks) : []
  const merged = mergeSearchSummaries(logRows, stateProjection.rows, chainById)
  let originalRows = log.available === true ? log.originals : null

  // ④ 归属补全：原文行与 state-only 摘要行同样 join chainId（摘要行已在 merge 内补）。
  if (Array.isArray(originalRows)) {
    originalRows = originalRows.map((row) => {
      const compactionId = typeof row.compactionId === 'string' ? row.compactionId : ''
      const chainId = compactionId === '' ? '' : textOf(chainById[compactionId])
      return chainId === '' ? row : { ...row, chainId }
    })
  }

  const searched = searchContextCorpus({
    features: request,
    summaryRows: merged.rows,
    originalRows: originalRows === null ? [] : originalRows,
  })

  const originalsMeta = (() => {
    if (needOriginals !== true) {
      return {
        available: log.available === true,
        requested: false,
        note: 'scope 未含 originals：未构建原文索引（避免无谓解码）',
      }
    }
    if (log.available !== true) {
      return {
        available: false,
        requested: true,
        code: log.code === '' ? null : log.code,
        message: log.message === '' ? null : log.message,
        note: '原文范围不可得（会话日志缺失/不可解码）；如实返回空集，⛔ 不猜内容',
      }
    }
    const stats = isObject(log.originalsStats) ? log.originalsStats : {}
    return {
      available: true,
      requested: true,
      blocks: Number.isFinite(stats.blocks) ? stats.blocks : 0,
      events: Number.isFinite(stats.events) ? stats.events : 0,
      chars: Number.isFinite(stats.chars) ? stats.chars : 0,
      missingSeqs: Number.isFinite(stats.missingSeqs) ? stats.missingSeqs : 0,
      skippedEvents: Number.isFinite(stats.skippedEvents) ? stats.skippedEvents : 0,
      truncated: stats.truncated === true,
      scanLimit: SEARCH_MAX_SCAN_EVENTS,
    }
  })()

  return {
    ...base,
    total: searched.total,
    returned: searched.returned,
    truncated: searched.truncated,
    hits: searched.hits,
    queryFeatures,
    sources: {
      log: log.available === true
        ? {
            ok: true,
            path: log.logMeta.path,
            bytes: log.logMeta.bytes,
            frames: log.logMeta.frames,
            events: log.logMeta.events,
            tornTail: log.logMeta.tornTail,
            skippedFrames: log.logMeta.skippedFrames,
            sha256: log.logMeta.sha256,
            cached: log.cacheHit === true,
            ledgerErrors: asArray(log.ledgerErrors).length,
          }
        : { ok: false, code: log.code === '' ? null : log.code, message: log.message === '' ? null : log.message },
      state: {
        ok: stateRead.ok === true,
        ...(stateRead.path === '' ? {} : { path: stateRead.path }),
        summaries: stateProjection.rows.length,
        milestones: stateProjection.records.milestones,
        lastCompressionSuccess: stateProjection.records.lastCompressionSuccess === true,
        lastCompression: stateProjection.records.lastCompression === true,
        ...(stateRead.ok === true ? {} : { code: stateRead.code ?? null }),
      },
      attribution: {
        ok: attribution.ok === true,
        source: textOf(attribution.source) || 'none',
        rows: Number.isFinite(attribution.rows) ? attribution.rows : 0,
        truncated: attribution.truncated === true,
        ...(textOf(attribution.code) === '' ? {} : { code: textOf(attribution.code) }),
      },
      summaries: {
        logBlocks: merged.stats.logBlocks,
        stateRecords: merged.stats.stateRecords,
        mergedIntoLog: merged.stats.mergedIntoLog,
        stateOnly: merged.stats.stateOnly,
        total: merged.rows.length,
        searchable: merged.rows.filter((row) => textOf(row.summaryText) !== '').length,
      },
      originals: originalsMeta,
    },
    note: '只读检索：summaries=压缩块摘要（会话日志 compaction/summary + state 记录）；originals=被遮蔽原文（日志同 seq 只读解码）。不写账本/state，不触发压缩；命中块可用 action:"decompress" 按 compactionId/bN 回捞全文。',
  }
}

export default {
  SEARCH_DEFAULT_LIMIT,
  SEARCH_MAX_LIMIT,
  SEARCH_SCOPES,
  SEARCH_MAX_QUERY_CHARS,
  SEARCH_MAX_FEATURES,
  SEARCH_MAX_LOG_BYTES,
  SEARCH_MAX_STATE_BYTES,
  SEARCH_MAX_SCAN_EVENTS,
  SEARCH_CACHE_MAX_CHARS,
  stemEnglishToken,
  tokenizeSearchQuery,
  scoreSearchText,
  snippetAround,
  normalizeSearchRequest,
  stateSummaryRowsOf,
  logSummaryRowsOf,
  mergeSearchSummaries,
  buildOriginalSearchRows,
  searchContextCorpus,
  searchContextFromSession,
  clearSearchCache,
}
