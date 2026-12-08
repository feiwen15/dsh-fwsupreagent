/**
 * context-breakdown.js — F11/R4：
 * `superagent_compression_status.breakdown` / 看板 `compression.breakdown` 的**只读**上下文分布投影。
 *
 * 口径来源：
 *  - `早期证据目录` §R4（「`superagent_compression_status` 增只读 `breakdown`：tool/text/
 *    summaries 的 token/占比、压缩块账本 bN→seq、最近 nudge 决策行；**只读**、不改压缩行为」）；
 *  - 工单 【目标/实现②③】（`compact:true` 精简模式**不含**大 breakdown（<2KB）；全量模式含；
 * 结构稳定、有界、字段只增不改；不可得 ⇒ 如实空/`available:false`，⛔ 猜）；
 *  - 按按用户要求（**不新增轮询/推送**）；
 *  - billion-context 核对 `早期证据目录`（`acp_status` 式 CONTEXT BREAKDOWN
 * 进 `superagent_compression_status`/面板）。
 *
 * 数据面（**全部只读**；本模块不 import storage/不写任何文件）：
 *  1. **tokens（tool/text/summaries）**：
 *     - `session-log`：会话 append-only 日志解码后按事件类型分类 → 字符数精确统计；token 用仓库既有 MVP
 * 估算口径 `chars / 4`（见 `host/compress-engine.js:194`）并**显式标 `estimated:true`**
 *       （宿主 `contextBreakdown` 投影只有 `messageTokens` 一个字段，**没有**分类 token ⇒ 不伪造「实测」）；
 *     - `token-meter`：调用方注入宿主 `tokenMeter.measure(session).nodes`（每节点 `heuristicTokens`）
 *       ⇒ 用宿主每节点估算值分类求和（billion-context 同款 surface 口径），`estimated:false`（宿主口径）；
 *     - 都不可得 ⇒ `tokens.available:false` + reason（⛔ 不造 0）。
 *  2. **blocks（压缩块账本 bN→seq）**：
 *     - `session-log`：复用 `context-decompress.js#buildCompactionLedgerFromEvents` 的块权威记录
 *       （`compaction/summary` 事件；⛔ 第二套账本解析）；
 *     - `state`：压缩锚点（`state.lastCompressionSuccess/lastCompression.result` +
 *       `state.compressionMilestones`；无 bN ⇒ `bn:null`，⛔ 不编造块号）。
 *  3. **lastDecision**：最近里程碑占比门跳过行（复用 `compression-observability.js#milestoneSkipRowOf`
 *     / `#milestoneSkipSummaryOf` 单点文案）；无跳过记录 ⇒ 最近压缩锚点行；都无 ⇒ null。
 *
 * 硬边界：
 *  - **只读**：不写日志/账本/state/events/settings；不压缩、不清理、不改任何压缩行为；
 *  - 有界：blocks 最多 `BREAKDOWN_BLOCK_ITEM_MAX` 条；文案 ≤240 字符；日志解码合计上限 `BREAKDOWN_MAX_LOG_BYTES`；
 *  - 永不抛：所有失败返回结构化 `available:false` / `reason`（fail-soft）；分类/估算口径确定性可单测。
 */

import { milestoneSkipRowOf, milestoneSkipSummaryOf } from './compression-observability.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const asArray = (value) => (Array.isArray(value) ? value : [])
const clip = (value, max) => {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** breakdown 分类（`tool` / `text` / `summaries`；顺序=输出顺序，稳定）。 */
export const BREAKDOWN_TOKEN_CATEGORIES = Object.freeze(['tool', 'text', 'summaries'])
/** blocks 明细条数上限（有界；total 仍给全量计数）。 */
export const BREAKDOWN_BLOCK_ITEM_MAX = 10
/** 会话日志只读解码上限（超过 ⇒ `available:false`，不 OOM；与 R1/R2 同量级口径）。 */
export const BREAKDOWN_MAX_LOG_BYTES = 256 * 1024 * 1024
/** token 估算除数（仓库既有 MVP 口径：字符数 / 4，向上取整）。 */
export const BREAKDOWN_CHARS_PER_TOKEN = 4
/** lastDecision 行最大字符数（有界；面板一行）。 */
export const BREAKDOWN_DECISION_MAX_CHARS = 240
/** token 口径来源（稳定枚举；客户端/报告可依赖）。 */
export const BREAKDOWN_TOKEN_SOURCES = Object.freeze({
  SESSION_LOG: 'session-log',
  TOKEN_METER: 'token-meter',
})
/** 块账本来源。 */
export const BREAKDOWN_BLOCK_SOURCES = Object.freeze({
  SESSION_LOG: 'session-log',
  STATE: 'state',
})

// ---------------------------------------------------------------------------
// 分类（纯函数）
// ---------------------------------------------------------------------------

/**
 * 单条会话事件 → breakdown 分类（非内容/非分布事件 ⇒ null，不参与占比）。
 *
 * 口径（与 billion-context kernel/surface 分类对齐，**只做只读展示**）：
 *  - `tool/call` / `tool/result` ⇒ `tool`；
 *  - `user|assistant|system|developer/message` ⇒ `text`；
 *  - checkpoint 合成消息（`user/message` + `data.source.kind==='compact-checkpoint'`，或带
 *    `data.source.compactionId`）⇒ `summaries`（压缩锚点卡=摘要面）；
 *  - `compaction/summary` ⇒ `summaries`（该块无 checkpoint 合成消息时才会被计入；有 checkpoint 时
 * 跳过以避免摘要正文双计，见 `buildTokenBreakdownFromEvents`）；
 *  - 其它（compaction/start|end、session/meta、surfaceOp 等控制事件）⇒ null。
 * @param {object} event 会话日志事件 `{type, seq, data}`
 * @returns {'tool'|'text'|'summaries'|null}
 */
export function classifyBreakdownEvent(event) {
  try {
    if (!isObject(event)) return null
    const type = textOf(event.type)
    const data = isObject(event.data) ? event.data : {}
    if (type === 'tool/call' || type === 'tool/result') return 'tool'
    if (type === 'compaction/summary') return 'summaries'
    if (type === 'user/message') {
      const source = isObject(data.source) ? data.source : null
      if (source !== null && (textOf(source.kind) === 'compact-checkpoint' || textOf(source.compactionId) !== '')) return 'summaries'
      return 'text'
    }
    if (type === 'assistant/message' || type === 'system/message' || type === 'developer/message') return 'text'
    return null
  } catch {
    return null
  }
}

/** 压缩摘要正文（`summary` 可能是 content 数组或字符串）。 */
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

/** content 数组 → 纯文本（与 decompress 渲染口径一致的最小实现；仅用于字符统计）。 */
function textFromContentBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!isObject(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image' || block.type === 'file') parts.push('[非文本]')
  }
  return parts.join('\n')
}

/**
 * 单条事件 → 计入 breakdown 的字符数（与 token 估算同源；非内容事件 ⇒ 0）。
 * 口径与 `context-decompress.js#renderContentEventText` 等价（分类只需长度，不重复归属/前缀逻辑）。
 * @param {object} event
 * @returns {number}
 */
export function charsOfBreakdownEvent(event) {
  try {
    if (!isObject(event)) return 0
    const data = isObject(event.data) ? event.data : {}
    switch (event.type) {
      case 'user/message':
      case 'system/message':
      case 'developer/message': {
        const message = isObject(data.message) ? data.message : data
        return textFromContentBlocks(message.content).length
      }
      case 'assistant/message': {
        const message = isObject(data.message) ? data.message : {}
        return textFromContentBlocks(message.content).length
      }
      case 'tool/call': {
        const name = textOf(data.name) || textOf(data.tool) || '?'
        const args = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? data.args ?? null)
        return `[工具调用] ${name}\n${args}`.length
      }
      case 'tool/result': {
        const message = isObject(data.message) ? data.message : {}
        const body = textFromContentBlocks(message.content)
        return (body === '' ? `[工具结果]\n${JSON.stringify(message.content ?? message)}` : `[工具结果]\n${body}`).length
      }
      case 'compaction/summary':
        return summaryTextOf(data.summary).length
      default:
        return 0
    }
  } catch {
    return 0
  }
}

/** 估算 token（chars/4 向上取整；非负）。 */
export function estimateTokensOfChars(chars) {
  const n = Number.isFinite(chars) && chars > 0 ? Math.floor(chars) : 0
  return n === 0 ? 0 : Math.ceil(n / BREAKDOWN_CHARS_PER_TOKEN)
}

/** 占比（0..1，4 位小数；分母 0 ⇒ 0）。 */
export function shareOf(total, part) {
  const denom = Number.isFinite(total) && total > 0 ? total : 0
  const num = Number.isFinite(part) && part > 0 ? part : 0
  if (denom === 0) return 0
  return Number(Math.min(1, num / denom).toFixed(4))
}

/** 空分类行（稳定形状）。 */
function emptyCategory() {
  return { chars: 0, tokens: 0, share: 0 }
}

/** 稳定排序的小时/at 文本（缺省 null）。 */
function atOf(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

// ---------------------------------------------------------------------------
// tokens：事件流 / 宿主节点
// ---------------------------------------------------------------------------

/**
 * 事件流 → tool/text/summaries 分布（纯函数；字符精确 + token 估算或宿主节点值）。
 *
 * 规则：
 *  - `shadowedSeqs`（所有压缩块遮蔽的 seq）**不计入**当前 surface（已被折叠）；
 *  - checkpoint 合成消息计入 `summaries`，对应 `compaction/summary` 事件跳过（避免摘要正文双计）；
 *  - `nodeTokensOf(seq)`（宿主 tokenMeter 节点）对每个计入事件都给有限值 ⇒ 用宿主值（`method:'tokenMeter'`）；
 * 任一缺失 ⇒ 全部回退 chars/4（`method:'chars/4'`，`estimated:true`），不混用两套口径。
 * @param {object[]} events 会话日志事件
 * @param {{shadowedSeqs?:Iterable<number>, nodeTokensOf?:Function}} [options]
 * @returns {object} tokens 段
 */
export function buildTokenBreakdownFromEvents(events, options = {}) {
  const opts = isObject(options) ? options : {}
  const shadowed = opts.shadowedSeqs instanceof Set ? opts.shadowedSeqs : new Set()
  const nodeTokensOf = typeof opts.nodeTokensOf === 'function' ? opts.nodeTokensOf : null
  const category = { tool: emptyCategory(), text: emptyCategory(), summaries: emptyCategory() }
  const checkpointCompactionIds = new Set()
  const rows = []
  for (const event of asArray(events)) {
    if (!isObject(event)) continue
    const seq = Number.isInteger(event.seq) ? event.seq : null
    if (seq !== null && shadowed.has(seq)) continue
    const kind = classifyBreakdownEvent(event)
    if (kind === null) continue
    const data = isObject(event.data) ? event.data : {}
    if (event.type === 'user/message' && isObject(data.source) && textOf(data.source.compactionId) !== '') {
      checkpointCompactionIds.add(textOf(data.source.compactionId))
    }
    rows.push({ seq, kind, event })
  }
  let shadowedEvents = 0
  for (const seq of shadowed) shadowedEvents += 1
  let nonContentEvents = 0
  for (const event of asArray(events)) {
    if (!isObject(event)) continue
    const seq = Number.isInteger(event.seq) ? event.seq : null
    if (seq !== null && shadowed.has(seq)) continue
    if (classifyBreakdownEvent(event) === null) nonContentEvents += 1
  }
  let counted = 0
  let charsTotal = 0
  /** 实际计入的事件行（summary 双计行已剔除；token 统计与字符统计同一批）。 */
  const countedRows = []
  for (const row of rows) {
    // checkpoint 摘要已覆盖同一 compactionId ⇒ 不再计 compaction/summary 事件（防双计）。
    if (row.event.type === 'compaction/summary') {
      const compactionId = textOf(isObject(row.event.data) ? row.event.data.compactionId : '')
      if (compactionId !== '' && checkpointCompactionIds.has(compactionId)) continue
    }
    const chars = charsOfBreakdownEvent(row.event)
    category[row.kind].chars += chars
    charsTotal += chars
    counted += 1
    countedRows.push(row)
  }
  // 宿主节点值（每节点 heuristicTokens）优先；任一缺失 ⇒ 全部回退估算。
  let method = 'chars/4'
  let estimated = true
  let tokensTotal = 0
  let missingNodeTokens = 0
  if (nodeTokensOf !== null) {
    let nodeSum = 0
    let resolved = 0
    for (const row of countedRows) {
      if (row.seq === null) { missingNodeTokens += 1; continue }
      const value = nodeTokensOf(row.seq)
      if (Number.isFinite(value) && value >= 0) { nodeSum += Math.floor(value); resolved += 1 } else missingNodeTokens += 1
    }
    if (missingNodeTokens === 0 && resolved > 0) {
      method = 'tokenMeter'
      estimated = false
      tokensTotal = nodeSum
    }
  }
  if (method === 'chars/4') {
    for (const key of BREAKDOWN_TOKEN_CATEGORIES) category[key].tokens = estimateTokensOfChars(category[key].chars)
    tokensTotal = BREAKDOWN_TOKEN_CATEGORIES.reduce((sum, key) => sum + category[key].tokens, 0)
  } else {
    // 宿主节点值：按事件逐个累加到分类（同一次遍历，保持与字符统计同一批事件）。
    for (const row of countedRows) {
      const value = row.seq === null ? undefined : nodeTokensOf(row.seq)
      if (Number.isFinite(value) && value >= 0) category[row.kind].tokens += Math.floor(value)
    }
    tokensTotal = BREAKDOWN_TOKEN_CATEGORIES.reduce((sum, key) => sum + category[key].tokens, 0)
  }
  for (const key of BREAKDOWN_TOKEN_CATEGORIES) category[key].share = shareOf(tokensTotal, category[key].tokens)
  return {
    available: counted > 0,
    ...(counted > 0 ? {} : { reason: 'no-content-events' }),
    estimated,
    method,
    charsPerToken: estimated ? BREAKDOWN_CHARS_PER_TOKEN : null,
    total: tokensTotal,
    chars: charsTotal,
    categories: category,
    events: counted,
    shadowedEvents,
    nonContentEvents,
    missingNodeTokens,
    note: estimated
      ? '字符数为会话日志精确统计；token 为 chars/4 估算（宿主无分类 token 投影，⛔ 不伪造实测）'
      : 'token 来自宿主 tokenMeter 每节点 heuristicTokens（surface 口径）；字符数同源精确统计',
  }
}

/**
 * 宿主 measurement.nodes（每节点 heuristicTokens）→ tool/text/summaries 分布（纯函数；面板热路径用）。
 * `eventAt(seq)` 取事件分类；节点无 token 值/取不到事件 ⇒ 记 missing（**不估算、不伪造**）。
 * @param {{nodes?:Array<{seq:number, heuristicTokens:number}>}} measurement
 * @param {Function} eventAt `(seq) => event|undefined`
 * @returns {object} tokens 段（不可得 ⇒ available:false）
 */
export function buildTokenBreakdownFromNodes(measurement, eventAt) {
  const nodes = asArray(isObject(measurement) ? measurement.nodes : [])
  const category = { tool: emptyCategory(), text: emptyCategory(), summaries: emptyCategory() }
  const lookup = typeof eventAt === 'function' ? eventAt : null
  let counted = 0
  let missing = 0
  for (const node of nodes) {
    if (!isObject(node)) continue
    const seq = Number.isInteger(node.seq) ? node.seq : null
    const tokens = Number.isFinite(node.heuristicTokens) && node.heuristicTokens >= 0 ? Math.floor(node.heuristicTokens) : null
    if (seq === null || lookup === null) { missing += 1; continue }
    let event
    try { event = lookup(seq) } catch { event = undefined }
    const kind = classifyBreakdownEvent(event)
    if (kind === null) { missing += 1; continue }
    if (tokens === null) { missing += 1; continue }
    category[kind].tokens += tokens
    counted += 1
  }
  const total = BREAKDOWN_TOKEN_CATEGORIES.reduce((sum, key) => sum + category[key].tokens, 0)
  if (counted === 0 || total === 0) {
    return {
      available: false,
      reason: missing > 0 ? 'no-token-nodes' : 'no-surface-nodes',
      estimated: false,
      method: null,
      charsPerToken: null,
      total: 0,
      chars: null,
      categories: category,
      events: 0,
      shadowedEvents: 0,
      nonContentEvents: missing,
      missingNodeTokens: missing,
      note: '宿主 measurement.nodes 不可用/无分类 token 值（面板路径不估算，⛔ 不伪造）',
    }
  }
  for (const key of BREAKDOWN_TOKEN_CATEGORIES) category[key].share = shareOf(total, category[key].tokens)
  return {
    available: true,
    estimated: false,
    method: 'tokenMeter',
    charsPerToken: null,
    total,
    chars: null,
    categories: category,
    events: counted,
    shadowedEvents: 0,
    nonContentEvents: missing,
    missingNodeTokens: missing,
    note: 'token 来自宿主 tokenMeter 每节点 heuristicTokens（surface 口径）；不估算字符数',
  }
}

// ---------------------------------------------------------------------------
// blocks：压缩块账本（bN→seq）
// ---------------------------------------------------------------------------

/**
 * 日志块账本 → breakdown.blocks（有界、稳定；⛔ 不改 R1 块解析）。
 * @param {object[]} ledgerBlocks `buildCompactionLedgerFromEvents().blocks`
 * @returns {object}
 */
export function buildBlocksFromLedger(ledgerBlocks) {
  const rows = asArray(ledgerBlocks).filter(isObject)
  const items = rows.slice(Math.max(0, rows.length - BREAKDOWN_BLOCK_ITEM_MAX)).map((block) => ({
    bn: `b${block.ordinal}`,
    compactionId: textOf(block.blockId) || null,
    startSeq: Number.isInteger(block.startSeq) ? block.startSeq : null,
    endSeq: Number.isInteger(block.endSeq) ? block.endSeq : null,
    shadowedSeqs: asArray(block.shadowedSeqs).length,
    shadowedTokenCount: Number.isFinite(block.shadowedTokenCount) ? block.shadowedTokenCount : null,
    checkpointSeq: Number.isInteger(block.checkpointSeq) ? block.checkpointSeq : null,
    summaryChars: typeof block.summaryText === 'string' ? block.summaryText.length : 0,
    createdAt: Number.isFinite(block.createdAt) ? block.createdAt : null,
  }))
  return {
    available: rows.length > 0,
    ...(rows.length > 0 ? {} : { reason: 'no-compaction-blocks' }),
    source: BREAKDOWN_BLOCK_SOURCES.SESSION_LOG,
    total: rows.length,
    items,
    truncated: rows.length > items.length,
  }
}

/** state 侧压缩锚点 result（compactionId/seqs/shadowed）→ 一条 block 行。 */
function blockRowOfResult(result, meta = {}) {
  if (!isObject(result)) return null
  const compactionId = textOf(result.compactionId)
  const shadowedSeqs = asArray(result.shadowedSeqs)
  const range = isObject(result.shadowedRange) ? result.shadowedRange : {}
  const startSeq = Number.isInteger(result.startSeq) ? result.startSeq : (Number.isInteger(range.start) ? range.start : null)
  const endSeq = Number.isInteger(result.endSeq) ? result.endSeq : (Number.isInteger(range.end) ? range.end : null)
  if (compactionId === '' && startSeq === null && endSeq === null) return null
  return {
    bn: null,
    compactionId: compactionId === '' ? null : compactionId,
    startSeq,
    endSeq,
    shadowedSeqs: shadowedSeqs.length,
    shadowedTokenCount: Number.isFinite(result.shadowedTokenCount) ? result.shadowedTokenCount : null,
    checkpointSeq: null,
    summaryChars: typeof result.summary === 'string' ? result.summary.length : 0,
    createdAt: null,
    ...(textOf(meta.chainId) === '' ? {} : { chainId: textOf(meta.chainId) }),
  }
}

/**
 * state 侧压缩锚点 → breakdown.blocks（**无 bN**：状态账本不含日志块序号 ⇒ `bn:null`，⛔ 不编造）。
 * 来源：`lastCompressionSuccess`（最近成功锚点）→ `lastCompression`（旧状态回退）→
 * `compressionMilestones`（里程碑幂等账本，按 at/键稳定排序，有界）。
 * @param {object} state 账本文档（只读）
 * @returns {object}
 */
export function buildBlocksFromState(state) {
  const doc = isObject(state) ? state : {}
  const seen = new Set()
  const items = []
  const push = (row) => {
    if (row === null) return
    const key = row.compactionId !== null ? `id:${row.compactionId}` : `seq:${row.startSeq}-${row.endSeq}`
    if (seen.has(key)) return
    seen.add(key)
    items.push(row)
  }
  const success = isObject(doc.lastCompressionSuccess) ? doc.lastCompressionSuccess : null
  if (success !== null) push(blockRowOfResult(success.result, { chainId: success.chainId }))
  const last = isObject(doc.lastCompression) ? doc.lastCompression : null
  if (last !== null && last.ok !== false) push(blockRowOfResult(last.result, { chainId: last.chainId }))
  const ledger = isObject(doc.compressionMilestones) ? doc.compressionMilestones : {}
  const ledgerRows = []
  for (const [key, entry] of Object.entries(ledger)) {
    if (!isObject(entry)) continue
    const compactionId = textOf(entry.compactionId)
    if (compactionId === '') continue
    ledgerRows.push({
      key,
      at: atOf(entry.at),
      compactionId,
      chainId: textOf(entry.chainId),
      shadowedTokenCount: Number.isFinite(entry.shadowedTokenCount) ? entry.shadowedTokenCount : null,
    })
  }
  ledgerRows.sort((a, b) => (String(a.at ?? '') === String(b.at ?? '') ? a.key.localeCompare(b.key) : String(a.at ?? '').localeCompare(String(b.at ?? ''))))
  for (const row of ledgerRows) {
    push({
      bn: null,
      compactionId: row.compactionId,
      startSeq: null,
      endSeq: null,
      shadowedSeqs: 0,
      shadowedTokenCount: row.shadowedTokenCount,
      checkpointSeq: null,
      summaryChars: 0,
      createdAt: null,
      ...(row.chainId === '' ? {} : { chainId: row.chainId }),
    })
  }
  const bounded = items.slice(0, BREAKDOWN_BLOCK_ITEM_MAX)
  return {
    available: items.length > 0,
    ...(items.length > 0 ? {} : { reason: 'no-compaction-anchors' }),
    source: BREAKDOWN_BLOCK_SOURCES.STATE,
    total: items.length,
    items: bounded,
    truncated: items.length > bounded.length,
    note: 'state 锚点无日志块序号 ⇒ bn:null（⛔ 不编造 bN）；bN→seq 见全量模式（日志块账本）',
  }
}

// ---------------------------------------------------------------------------
// lastDecision：最近里程碑跳过 / 最近压缩锚点
// ---------------------------------------------------------------------------

/**
 * 最近决策行（只读；复用 milestoneSkip 单点文案；无跳过 ⇒ 最近压缩锚点；都无 ⇒ null）。
 *
 * dev98 T2（D3）：**只增**会话归属字段（`line` 逐字不变，旧断言/旧客户端零变化）：
 *  - `last-compression` 来源：记录 `sessionId` 为真实 id ⇒ `{sessionId:<id>, sessionUnknown:false}`；
 *    空/`'unknown'`（旧记录缺省占位）⇒ `{sessionId:null, sessionUnknown:true}`（显示层转「历史/未知会话」）；
 *  - `milestone-skip` 来源：事件无会话归属 ⇒ `{sessionId:null, sessionUnknown:false}`（⛔ 不伪造）。
 * @param {object} state
 * @param {{latest?:object|null}|null} [milestoneSkip] `readMilestoneSkipOf` 结果
 * @returns {{source:string, at:string|null, line:string, sessionId:string|null, sessionUnknown:boolean}|null}
 */
export function lastDecisionOf(state, milestoneSkip) {
  try {
    const skipRow = isObject(milestoneSkip) ? milestoneSkipRowOf(milestoneSkip.latest) : null
    if (skipRow !== null) {
      const line = milestoneSkipSummaryOf(skipRow)
      if (line !== null) return { source: 'milestone-skip', at: skipRow.at, line: clip(line, BREAKDOWN_DECISION_MAX_CHARS), sessionId: null, sessionUnknown: false }
    }
    const doc = isObject(state) ? state : {}
    const record = isObject(doc.lastCompression) ? doc.lastCompression : null
    if (record === null) return null
    const compactionId = isObject(record.result) && typeof record.result.compactionId === 'string' && record.result.compactionId.trim() !== ''
      ? record.result.compactionId.trim()
      : null
    const shadowed = isObject(record.result) && Number.isFinite(record.result.shadowedTokenCount) ? record.result.shadowedTokenCount : null
    const ok = record.ok === true
    const code = textOf(record.code)
    const line = `最近压缩${ok ? '成功' : '失败'}：compactionId=${compactionId ?? '—'}｜shadowed=${shadowed === null ? '—' : shadowed}${ok ? '' : `｜code=${code === '' ? '—' : code}`}`
    // dev98 T2：记录会话归属（`'unknown'`=旧记录缺省占位 ⇒ 历史/未知，⛔ 不伪造成真实会话）。
    const recordSessionId = textOf(record.sessionId)
    const sessionUnknown = recordSessionId === '' || recordSessionId === 'unknown'
    return {
      source: 'last-compression',
      at: atOf(record.at),
      line: clip(line, BREAKDOWN_DECISION_MAX_CHARS),
      sessionId: sessionUnknown ? null : recordSessionId,
      sessionUnknown,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 组装（state / live / session-log 三路）
// ---------------------------------------------------------------------------

/** 共同骨架（稳定字段顺序；字段只增不改）。 */
function skeletonOf(input) {
  const i = isObject(input) ? input : {}
  return {
    ok: true,
    readOnly: true,
    sessionId: textOf(i.sessionId) === '' ? null : textOf(i.sessionId),
    generatedAt: typeof i.generatedAt === 'string' && i.generatedAt !== '' ? i.generatedAt : new Date().toISOString(),
  }
}

/**
 * 纯 state 组装（看板回退 / 无会话日志时可用的有界投影）。
 * @param {object} state
 * @param {{sessionId?:string, milestoneSkip?:object|null, generatedAt?:string}} [options]
 * @returns {object} breakdown（永不抛）
 */
export function buildBreakdownFromState(state, options = {}) {
  const opts = isObject(options) ? options : {}
  try {
    const tokens = {
      available: false,
      reason: 'state-only-no-session-log',
      estimated: false,
      method: null,
      charsPerToken: null,
      total: null,
      chars: null,
      categories: { tool: emptyCategory(), text: emptyCategory(), summaries: emptyCategory() },
      events: 0,
      shadowedEvents: 0,
      nonContentEvents: 0,
      missingNodeTokens: 0,
      note: '面板/账本只读投影不含分类 token（会话日志未读/宿主节点不可得）⇒ 不显示、不伪造',
    }
    const blocks = buildBlocksFromState(state)
    const lastDecision = lastDecisionOf(state, opts.milestoneSkip)
    const available = tokens.available || blocks.available || lastDecision !== null
    return {
      ...skeletonOf(opts),
      available,
      ...(available ? {} : { reason: 'no-breakdown-data' }),
      sources: { tokens: null, blocks: blocks.available ? blocks.source : null },
      tokens,
      blocks,
      lastDecision,
    }
  } catch {
    return {
      ...skeletonOf(opts),
      available: false,
      reason: 'breakdown-build-failed',
      sources: { tokens: null, blocks: null },
      tokens: { available: false, reason: 'breakdown-build-failed' },
      blocks: { available: false, reason: 'breakdown-build-failed', source: null, total: 0, items: [], truncated: false },
      lastDecision: null,
    }
  }
}

/**
 * 宿主 measurement.nodes 组装（看板热路径：**不读会话日志**，token 取宿主节点值）。
 * @param {object} input `{state, sessionId, measurement, eventAt, milestoneSkip, generatedAt}`
 * @returns {object} breakdown（永不抛）
 */
export function buildBreakdownFromLive(input = {}) {
  const i = isObject(input) ? input : {}
  try {
    const tokens = buildTokenBreakdownFromNodes(i.measurement, i.eventAt)
    const blocks = buildBlocksFromState(i.state)
    const lastDecision = lastDecisionOf(i.state, i.milestoneSkip)
    const available = tokens.available || blocks.available || lastDecision !== null
    return {
      ...skeletonOf(i),
      available,
      ...(available ? {} : { reason: 'no-breakdown-data' }),
      sources: { tokens: tokens.available ? BREAKDOWN_TOKEN_SOURCES.TOKEN_METER : null, blocks: blocks.available ? blocks.source : null },
      tokens,
      blocks,
      lastDecision,
    }
  } catch {
    return buildBreakdownFromState(i.state, i)
  }
}

/** 会话日志只读解码结果缓存（只存派生结果，不存事件流；有界 2 条；按 path+size+mtime 失效）。 */
const BREAKDOWN_CACHE_MAX = 2
/** @type {Map<string, {tokens:object, blocks:object, log:object}>} */
const breakdownCache = new Map()

/** 清空缓存（测试隔离用）。 */
export function clearBreakdownCache() {
  breakdownCache.clear()
}

function cacheGet(key) {
  const value = breakdownCache.get(key)
  if (value === undefined) return null
  breakdownCache.delete(key)
  breakdownCache.set(key, value)
  return value
}

function cacheSet(key, value) {
  breakdownCache.set(key, value)
  while (breakdownCache.size > BREAKDOWN_CACHE_MAX) {
    const oldest = breakdownCache.keys().next()
    if (oldest.done === true) break
    breakdownCache.delete(oldest.value)
  }
}

/**
 * 会话日志 → breakdown（全量模式；**只读**会话 append-only 日志）。
 *
 * 复用 R1/R2 既有实现：`context-export.js#locateSessionLogFile` + `#decodeSessionLogBuffer`、
 * `context-decompress.js#buildCompactionLedgerFromEvents`（⛔ 另写解码/块解析）。日志不可用/超限/解码失败
 * ⇒ 返回 state 侧 breakdown（`tokens.reason=log-*`, `blocks.source='state'`），不抛、不猜。
 *
 * @param {object} input `{sessionId, state, milestoneSkip, measure?, deps?, generatedAt?}`
 * @returns {Promise<object>}
 */
export async function buildBreakdownFromSessionLog(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = textOf(i.sessionId)
  const state = i.state
  const fallback = () => buildBreakdownFromState(state, { sessionId, milestoneSkip: i.milestoneSkip, generatedAt: i.generatedAt })
  if (sessionId === '') return fallback()
  const deps = isObject(i.deps) ? i.deps : {}
  let located
  let ledgerModule
  let exportModule
  let fsModule
  try {
    exportModule = await import('./context-export.js')
    ledgerModule = await import('./context-decompress.js')
    fsModule = await import('node:fs')
  } catch {
    return fallback()
  }
  try {
    const locateFn = typeof deps.locateSessionLogFile === 'function' ? deps.locateSessionLogFile : exportModule.locateSessionLogFile
    located = await locateFn({ sessionId })
  } catch {
    return fallback()
  }
  if (!isObject(located) || located.ok !== true || textOf(located.path) === '') return fallback()
  const logPath = textOf(located.path)
  let stat
  try {
    stat = fsModule.statSync(logPath)
  } catch {
    return fallback()
  }
  if (stat.isFile() !== true || stat.size === 0) return fallback()
  const log = { path: logPath, bytes: stat.size, events: null, frames: null, tornTail: false }
  if (stat.size > BREAKDOWN_MAX_LOG_BYTES) {
    return { ...fallback(), reason: 'log-too-large', log: { ...log, ok: false, code: 'log-too-large' } }
  }
  const cacheKey = `${logPath}|${stat.size}|${Math.floor(stat.mtimeMs)}`
  const cached = cacheGet(cacheKey)
  if (cached !== null) {
    const lastDecision = lastDecisionOf(state, i.milestoneSkip)
    const available = cached.tokens.available || cached.blocks.available || lastDecision !== null
    return {
      ...skeletonOf({ sessionId, generatedAt: i.generatedAt }),
      available,
      ...(available ? {} : { reason: 'no-breakdown-data' }),
      sources: {
        tokens: cached.tokens.available ? BREAKDOWN_TOKEN_SOURCES.SESSION_LOG : null,
        blocks: cached.blocks.available ? cached.blocks.source : null,
      },
      tokens: cached.tokens,
      blocks: cached.blocks,
      lastDecision,
      log: cached.log,
    }
  }
  let buffer
  try {
    buffer = typeof deps.readFile === 'function' ? deps.readFile(logPath) : fsModule.readFileSync(logPath)
  } catch {
    return { ...fallback(), reason: 'session-log-read-failed', log: { ...log, ok: false, code: 'session-log-read-failed' } }
  }
  let decoded
  try {
    decoded = (typeof deps.decodeSessionLogBuffer === 'function' ? deps.decodeSessionLogBuffer : exportModule.decodeSessionLogBuffer)(buffer)
  } catch {
    return { ...fallback(), reason: 'session-log-decode-failed', log: { ...log, ok: false, code: 'session-log-decode-failed' } }
  }
  if (!isObject(decoded) || decoded.ok !== true) {
    return {
      ...fallback(),
      reason: textOf(decoded?.code) || 'session-log-decode-failed',
      log: { ...log, ok: false, code: textOf(decoded?.code) || 'session-log-decode-failed' },
    }
  }
  const events = asArray(decoded.events)
  const ledger = ledgerModule.buildCompactionLedgerFromEvents(events)
  const shadowedSeqs = new Set()
  for (const block of ledger.blocks) for (const seq of asArray(block.shadowedSeqs)) shadowedSeqs.add(seq)
  // 宿主每节点 token（可选注入：`measure(events)` 或 `measure` measurement 由调用方传入）。
  const measure = isObject(i.measure) ? i.measure : null
  const nodeTokensOf = (() => {
    if (measure === null) return null
    const nodes = asArray(measure.nodes)
    if (nodes.length === 0) return null
    const map = new Map()
    for (const node of nodes) {
      if (!isObject(node)) continue
      if (Number.isInteger(node.seq) && Number.isFinite(node.heuristicTokens) && node.heuristicTokens >= 0) map.set(node.seq, node.heuristicTokens)
    }
    return map.size === 0 ? null : (seq) => map.get(seq)
  })()
  const tokens = buildTokenBreakdownFromEvents(events, { shadowedSeqs, nodeTokensOf })
  const blocks = buildBlocksFromLedger(ledger.blocks)
  const logMeta = {
    ok: true,
    path: logPath,
    bytes: stat.size,
    events: Number.isFinite(decoded.stats?.events) ? decoded.stats.events : events.length,
    frames: Number.isFinite(decoded.stats?.frames) ? decoded.stats.frames : null,
    tornTail: decoded.stats?.tornTail === true,
    skippedFrames: Number.isFinite(decoded.stats?.skippedFrames) ? decoded.stats.skippedFrames : null,
    ledgerErrors: ledger.errors,
  }
  cacheSet(cacheKey, { tokens, blocks, log: logMeta })
  const lastDecision = lastDecisionOf(state, i.milestoneSkip)
  const available = tokens.available || blocks.available || lastDecision !== null
  return {
    ...skeletonOf({ sessionId, generatedAt: i.generatedAt }),
    available,
    ...(available ? {} : { reason: 'no-breakdown-data' }),
    sources: {
      tokens: tokens.available ? BREAKDOWN_TOKEN_SOURCES.SESSION_LOG : null,
      blocks: blocks.available ? blocks.source : null,
    },
    tokens,
    blocks,
    lastDecision,
    log: logMeta,
  }
}

export default {
  BREAKDOWN_TOKEN_CATEGORIES,
  BREAKDOWN_BLOCK_ITEM_MAX,
  BREAKDOWN_MAX_LOG_BYTES,
  BREAKDOWN_CHARS_PER_TOKEN,
  BREAKDOWN_TOKEN_SOURCES,
  BREAKDOWN_BLOCK_SOURCES,
  classifyBreakdownEvent,
  charsOfBreakdownEvent,
  estimateTokensOfChars,
  shareOf,
  buildTokenBreakdownFromEvents,
  buildTokenBreakdownFromNodes,
  buildBlocksFromLedger,
  buildBlocksFromState,
  lastDecisionOf,
  buildBreakdownFromState,
  buildBreakdownFromLive,
  buildBreakdownFromSessionLog,
  clearBreakdownCache,
}
