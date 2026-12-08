/**
 * chain-provenance.js — 早期版本b R1 链来源标注 + block provenance 模型 + 可切资格谓词。
 *
 * 权威口径（唯一权威设计卡 `内部文档`）：
 *  - §2 三层来源识别（**fail-closed**）：
 *    ① 插件注入消息：注入时 source 带结构化 `{plugin:'superagent', chainId, ticketId, kind}`；
 * 结构化不可用 ⇒ 退化为文本前缀 `【C-…/T-…】`；都不可判定 ⇒ unknown（不可切）。
 *    ② 子代理回复/完成通知：按 `worker-T-…` / `manager-…` 名字 + 文本链号解析；解析不出 ⇒ unknown。
 *    ③ 链相关工具调用/结果：从 `superagent_*` 工具入参取 chainId/ticketId；callId→result 配对沿用
 * 既有 `block.toolCallIds` / `block.toolCallId`。
 *  - §3 可切判定（R1 只做资格谓词；**R2 已接线真实切段**：`compress-engine.js` provenanceCut 候选放开 +
 *    `m5-compaction-behavior.js` 只读链/归档事实注入；见 `compress-engine.js` DEFAULT_OPTS.chainFacts）。
 *  - **第 4 类识别层（早期版本b R2）**：助手正文/报告正文
 *    （宿主 `role=assistant` / `source.kind='model'`）在 `opts.assistantTextScan=true` 时按正文**唯一**链号解析
 *    （sourceKind=`assistant-report`；多链/无链 ⇒ resolved:false，fail-closed）；缺省关闭 = R1 口径零变化。
 *  - **块级内容证据层（早期版本 R2-2）**：工具调用参数原文 /
 * 工具结果正文在 `opts.contentEvidenceScan=true` 时按**唯一**链号解析（sourceKind=`content-derived`；
 * 多链/多票歧义 ⇒ unresolved）；票号经 `opts.ticketChains`（`state.tickets` 票→链唯一映射）映射到唯一链
 * 才归属。本层**默认关闭**，只在 cut 侧开启；`m74-早期版本b-ring1` A10 默认关负对照保持。
 *  - §7 R1.1–R1.3 判据；§8 边界（⛔ 不切未终结/未归档链、⛔ 不切真实用户消息/system/skill-catalog/公告最新 instruction）。
 *
 * 宿主契约（只读 app.asar 实读，证据副本 `早期证据目录`）：
 *  - user 消息 source = 生产者自报 JSON 对象；v4 只校验 `kind` 非空且 ≠ `'plugin'`，**额外字段原样保留**
 *    （`dsh-session-format-v3-to-v4/src/message-sources.ts:7-12`）。
 *  - `agent.inject/steer/followup` → inbox splice（`dsh-agent-loop/src/inbox.ts:166-231` 原样把消息写
 *    `agent/inbox/spliced`），pre-step 再 `session.append('user/message', message)`
 *    （`dsh-agent-loop/lib/index.js:878`）⇒ 消息对象不经 schema 校验、source 附加字段一路保留到 surface。
 *  - 子代理投递（`dsh-subagent/src/continuation-messages.ts`）：
 *    - 子→父消息 source = `{kind:'agent-message', form:'relay', senderSessionId}`，正文首行
 *      `Agent <name> sent a message: `（同文件 389-412）；
 *    - 完成通知 source = `{kind:'subagent-settled', form:'notice', summary, stopReason, senderSessionId}`，
 * 正文首行 `Background subagent <name> finished …`（同文件 424-492）。
 *  - tool-call block = `{type:'tool-call', id, name, arguments:<raw JSON string>}`；tool-result 的配对键 =
 *    `message.source.callId`（`dsh-llm/src/types.ts:112-119`、`dsh-llm/src/message.ts:28-33`）。
 *
 * 纪律：零 `@deepseek-ai/*` / 零 node: import、纯函数、无 IO、永不抛（fail-closed 一律返回
 * `{resolved:false,''}`）；不猜测来源（文本链号必须**唯一**才采用，多链 ⇒ ambiguous ⇒ unresolved）。
 *
 * R2（T-20261205-654）：链终态改为**引用** `status-normalize#TERMINAL_STATUSES`（叶→叶依赖，无环；
 * review §2.2 显式授权），删除本模块第二份终态字面量。
 */
import { TERMINAL_STATUSES } from './status-normalize.js'

/** 结构化 source 字段名（`source.superagent`；插件自报生产者标记）。 */
export const PROVENANCE_SOURCE_FIELD = 'superagent'
/** 结构化 source 里的生产者标识（设计卡 §2①：`plugin:'superagent'`）。 */
export const PROVENANCE_PLUGIN = 'superagent'

/**
 * block provenance 的 sourceKind 枚举（`unknown` = 不可判定 ⇒ resolved:false）。
 *
 * 早期版本b R2：
 * 新增 `assistantReport` = **助手正文/报告正文**识别层（第 4 类）——宿主 assistant 消息 source=`{kind:'model'}`
 * 本身无链信息，只能从**正文文本**取唯一链号（fail-closed：多链/无链 ⇒ resolved:false，⛔ 不猜）。
 * 本层**默认关闭**（`provenanceOfMessage` 的 `opts.assistantTextScan` 显式开启），R1 口径零变化。
 */
export const PROVENANCE_SOURCE_KINDS = Object.freeze({
  injection: 'injection',
  subagentNotice: 'subagent-notice',
  toolCall: 'tool-call',
  toolResult: 'tool-result',
  assistantReport: 'assistant-report',
  /**
   * 早期版本 M 环：**触发链 verbatim 用户原文**识别层——真实用户消息正文
   * 与 `state.chains[].verbatim`（链发起请求原话）**精确匹配**（归一空白后整段相等）⇒ 归该链
   * （里程碑时随链全切；最近 3 轮内仍保留）。匹配不到/多链命中 ⇒ 保持 unknown（fail-closed）。
   */
  chainVerbatim: 'chain-verbatim',
  /**
   * 早期版本 U 环：**路径/任务键归属**识别层——任意工具调用
   * 参数或工具结果正文命中该链 `contextRefs` 声明路径 / 任务固定 key（`T-x_*.md` / 票号 token）⇒ 归该链，
   * 里程碑 cut 时随链全切（不再等 3 轮/3h 时间地板）；只认**精确**路径/任务 key（⛔ 目录前缀模糊）。
   */
  pathOwned: 'path-owned',
  /**
   * 早期版本 R2-2：**块级内容证据**识别层
   * ——工具调用参数原文 / 工具结果正文里的**唯一**链号（多链歧义 ⇒ 不解析），或票号经
   * `opts.ticketChains`（state.tickets 派生票→链唯一映射）解析到唯一链。本层**默认关闭**
   * （`opts.contentEvidenceScan === true` 才扫工具参数/结果正文），只在 cut 侧经
   * `m5-compaction-behavior.planLocalCutOf` 显式开启；既有调用方零变化。
   */
  contentDerived: 'content-derived',
  unknown: 'unknown',
})

/**
 * 链终态集合（单一来源 = `status-normalize#TERMINAL_STATUSES`：done/abandoned）。
 * 早期版本 / F9-C R2：+`abandoned`（显式废弃＝需求取消/放弃；同属终态——
 * 废弃链的上下文可按「终态+已归档」切段；⛔ 非失败/完成）。
 * R2：`stopped` 已删出词表；`failed` 归位为 needs_you.reason（R3）⇒ 均不在此集合。
 */
export const TERMINAL_CHAIN_STATUSES = TERMINAL_STATUSES

/** 链号/工单号字面量（`早期编号` / `早期编号`）。 */
const CHAIN_ID_BODY = String.raw`C-\d{8}-\d{1,4}`
const TICKET_ID_BODY = String.raw`T-\d{8}-\d{1,4}`
const CHAIN_ID_RE = new RegExp(`^${CHAIN_ID_BODY}$`, 'u')
const TICKET_ID_RE = new RegExp(`^${TICKET_ID_BODY}$`, 'u')
const CHAIN_ID_SCAN_RE = new RegExp(CHAIN_ID_BODY, 'gu')
const TICKET_ID_SCAN_RE = new RegExp(TICKET_ID_BODY, 'gu')

/**
 * 文本前缀标记（设计卡 §2① 退化路径）：`【早期编号/早期编号】`（链/工单任一可缺）。
 * 只认**首个方括号标记**内全为链号/工单号/分隔符的形态 ⇒ `【进度】` 这类普通头部标记不误判。
 */
const LEADING_ID_MARKER_RE = new RegExp(
  String.raw`^【\s*(?:(${CHAIN_ID_BODY})\s*(?:[/／|｜]\s*)?)?(?:(${TICKET_ID_BODY})\s*)?】`,
  'u',
)

/** 子代理投递正文首行（宿主 continuation-messages 固定模板）。 */
const AGENT_MESSAGE_HEAD_RE = /^Agent\s+(\S+)\s+sent a message:/u
const SETTLEMENT_HEAD_RE = /^Background subagent\s+(\S+)\s+(?:finished|was stopped|ran out of room|declined|failed|ended abnormally)/u

/** 子代理名字形态（`worker-早期编号-a1-hv6w` / `manager-20261118-028-r1` / `manager-早期版本`）。 */
const WORKER_NAME_RE = /^worker-(T-\d{8}-\d{1,4})(?:[-–_.]|$)/iu
const MANAGER_NAME_RE = /^manager-(\d{8})-(\d{1,4})(?:-r(\d+))?(?:[-–_.]|$)/iu

/**
 * 文本链号扫描窗口（P2-C C2-2）：
 * 原实现只扫**前 4000 字符**（`TEXT_SCAN_MAX_CHARS` 兼作上限）⇒ 长输出中段的链号/票号会漏归属。
 * 现改为**滑动窗口全窗扫描**：
 *  - 窗口 `TEXT_SCAN_MAX_CHARS`（4000）字符，相邻窗口重叠 `TEXT_SCAN_OVERLAP_CHARS`（64 ≥ token 最大长度 15）；
 *  - 前缀标记 `【C-…/T-…】` **只扫首窗**（语义不变：⛔ 不把中段标记当最强证据）；
 *  - 非末窗「结束位置恰在窗口右边界」的匹配**丢弃**（可能是被窗口截断出的合法短号，如 `T-…-1000` 截成
 *    `T-…-10`；重叠保证下一窗能完整看到它）；其余匹配**跨窗并集后再判唯一**（⛔ 首窗命中不短路）；
 *  - 总预算 `TEXT_SCAN_MAX_TOTAL_CHARS`（1 MiB）：超出 ⇒ **不据 token 归属**（fail-closed，没扫全就不宣称唯一，
 *    evidence 标 `text.scan-truncated`）；短文本（≤ 窗口）行为逐字不变。
 * 窗口/重叠/预算均为**代码常量**（⛔ 不是 settings/state/事件/工具参数）。
 */
const TEXT_SCAN_MAX_CHARS = 4000
const TEXT_SCAN_OVERLAP_CHARS = 64
const TEXT_SCAN_MAX_TOTAL_CHARS = 1024 * 1024

/** 单窗匹配收集：非末窗右边界截断的匹配丢弃（重叠保证它会在下一窗完整出现）。 */
function collectWindowTokenMatches(windowText, re, nonFinalWindow, out) {
  re.lastIndex = 0
  for (;;) {
    const match = re.exec(windowText)
    if (match === null) return
    if (nonFinalWindow === true && match.index + match[0].length === windowText.length) continue
    out.push(match[0])
  }
}

/** 全窗并集收集文本内 token 字面量（窗口 4000 / 重叠 64；窗口数 ≤ 预算/(窗口-重叠)+1）。 */
function scanTokensAcrossWindows(text) {
  const chains = []
  const tickets = []
  const total = text.length
  for (let start = 0; start < total; start += TEXT_SCAN_MAX_CHARS - TEXT_SCAN_OVERLAP_CHARS) {
    const end = Math.min(total, start + TEXT_SCAN_MAX_CHARS)
    const windowText = text.slice(start, end)
    const nonFinalWindow = end < total
    collectWindowTokenMatches(windowText, CHAIN_ID_SCAN_RE, nonFinalWindow, chains)
    collectWindowTokenMatches(windowText, TICKET_ID_SCAN_RE, nonFinalWindow, tickets)
    if (nonFinalWindow !== true) break
  }
  return { chains, tickets }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const uniq = (rows) => {
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row !== 'string' || row === '') continue
    if (out.includes(row) === false) out.push(row)
  }
  return out
}

/** 合法链号（trim 后匹配；否则 ''）。 */
function validChainId(value) {
  const text = textOf(value).trim()
  return CHAIN_ID_RE.test(text) ? text : ''
}

/** 合法工单号（trim 后匹配；否则 ''）。 */
function validTicketId(value) {
  const text = textOf(value).trim()
  return TICKET_ID_RE.test(text) ? text : ''
}

/** 早期版本 M 环：verbatim 归一（去首尾 + 空白压缩；非字符串 ⇒ ''）。 */
export function normalizeVerbatimText(value) {
  return textOf(value).trim().replace(/\s+/gu, ' ')
}

/**
 * 早期版本 M 环：链 verbatim 索引（`[{chainId,text}]`）→ 归一文本 Map。
 * 同一归一文本命中多条链 ⇒ 视为歧义删除映射（fail-closed，⛔ 不猜）。
 * @param {unknown} rows
 * @returns {Map<string,string>} normalizedText → chainId
 */
function chainVerbatimIndexOf(rows) {
  const index = new Map()
  const ambiguous = new Set()
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue
    const chainId = validChainId(row.chainId)
    const text = normalizeVerbatimText(row.text)
    if (chainId === '' || text === '') continue
    const existing = index.get(text)
    if (existing !== undefined && existing !== chainId) ambiguous.add(text)
    else index.set(text, chainId)
  }
  for (const text of ambiguous) index.delete(text)
  return index
}

/** 归属扫描正文上限（防巨型工具结果反复扫描；只取前 64KB）。 */
const OWNERSHIP_SCAN_MAX_CHARS = 64 * 1024

/** 归属文本归一（反斜杠→`/`、小写；只用于精确匹配）。 */
function normalizeOwnershipText(value) {
  return textOf(value).replace(/\\/gu, '/').toLowerCase()
}

/** 归属路径归一（去首尾空白 + 去尾斜杠）。 */
function normalizeOwnershipPath(value) {
  return normalizeOwnershipText(value).trim().replace(/\/+$/u, '')
}

/** 路径整段边界判定（⛔ 目录前缀 / 相邻相似路径不误切）。 */
function ownershipPathBoundaryOk(text, index, length) {
  const before = index > 0 ? text[index - 1] : ''
  const after = index + length < text.length ? text[index + length] : ''
  if (before !== '' && /[A-Za-z0-9_\-./~%\\]/u.test(before)) return false
  if (after !== '' && /[A-Za-z0-9_\-./~%\\]/u.test(after)) return false
  return true
}

/** 任务 key 整 token 边界判定。 */
function ownershipKeyBoundaryOk(text, index, length) {
  const before = index > 0 ? text[index - 1] : ''
  const after = index + length < text.length ? text[index + length] : ''
  if (before !== '' && /[A-Za-z0-9_\-]/u.test(before)) return false
  if (after !== '' && /[A-Za-z0-9_\-]/u.test(after)) return false
  return true
}

/** 文本内是否整段命中某 needle（多次出现逐个边界校验）。 */
function ownershipTextHits(haystack, needle, boundaryOk) {
  if (needle === '') return false
  let from = 0
  for (;;) {
    const index = haystack.indexOf(needle, from)
    if (index < 0) return false
    if (boundaryOk(haystack, index, needle.length)) return true
    from = index + 1
  }
}

/**
 * 早期版本 U 环：**路径/任务键归属**（纯函数，fail-closed）。
 *
 * 输入 = 归属事实行 `[{chainId, paths:[...], keys:[...]}]`（由 m5-compaction-engine 从 state 的
 * `contextRefs*` / 票号派生）；对任意文本（工具参数原文 / 工具结果正文）做**精确**匹配：
 *  - 路径：归一（分隔符/大小写）后**整段全等**（⛔ 目录前缀不加分、⛔ 相邻相似路径不误切）；
 *  - key：任务固定 key（票号 `T-…` / `<票号>.md`）整 token 匹配。
 * 命中恰 1 条链 ⇒ 归该链；命中 0 条 ⇒ null（无归属）；命中多链 ⇒ `ambiguous:true`（fail-closed，无归属）。
 * @param {unknown} text
 * @param {unknown} ownership
 * @returns {{ambiguous:boolean, chainId:string, hits:string[], evidence:string[]}|null}
 */
export function attributionOfPathOwnership(text, ownership) {
  try {
    const raw = textOf(text)
    if (raw.trim() === '') return null
    const haystack = normalizeOwnershipText(raw.slice(0, OWNERSHIP_SCAN_MAX_CHARS))
    const hits = new Set()
    for (const row of Array.isArray(ownership) ? ownership : []) {
      if (!isObject(row)) continue
      const chainId = validChainId(row.chainId)
      if (chainId === '') continue
      let hit = false
      for (const value of Array.isArray(row.paths) ? row.paths : []) {
        const needle = normalizeOwnershipPath(value)
        if (needle.length < 4) continue
        if (ownershipTextHits(haystack, needle, ownershipPathBoundaryOk)) { hit = true; break }
      }
      if (!hit) {
        for (const value of Array.isArray(row.keys) ? row.keys : []) {
          const needle = normalizeOwnershipText(value).trim()
          if (needle === '') continue
          if (ownershipTextHits(haystack, needle, ownershipKeyBoundaryOk)) { hit = true; break }
        }
      }
      if (hit) hits.add(chainId)
    }
    if (hits.size === 0) return null
    if (hits.size > 1) return { ambiguous: true, chainId: '', hits: [...hits], evidence: ['ownership.ambiguous'] }
    return { ambiguous: false, chainId: [...hits][0], hits: [...hits], evidence: ['ownership.exact-match'] }
  } catch {
    return null
  }
}

/** 空/未判定 provenance（fail-closed 基准值）。 */
export function emptyProvenance(evidence = []) {
  return {
    chainId: '',
    ticketId: '',
    sourceKind: PROVENANCE_SOURCE_KINDS.unknown,
    resolved: false,
    evidence: uniq(evidence),
  }
}

/**
 * 从文本取链号/工单号（**唯一性**才采用：多链/多票 ⇒ ambiguous，不猜）。
 * 顺序：① 首部 `【C-…/T-…】` 标记（最强，只认首窗）；② **全窗并集**后的唯一 token（弱）。
 * P2-C C2-2：窗口化后跨窗并集再判唯一（⛔ 首窗 token 命中不短路）；超 1MiB 不据 token 归属。
 * @param {unknown} text
 * @returns {{chainId:string, ticketId:string, evidence:string[], ambiguousChain:boolean, ambiguousTicket:boolean}}
 */
export function scanChainTicketFromText(text) {
  const raw = textOf(text)
  const out = { chainId: '', ticketId: '', evidence: [], ambiguousChain: false, ambiguousTicket: false }
  const trimmed = raw.trim()
  if (trimmed === '') return out
  const head = trimmed.slice(0, TEXT_SCAN_MAX_CHARS)
  try {
    const marker = LEADING_ID_MARKER_RE.exec(head)
    if (marker !== null && (marker[1] !== undefined || marker[2] !== undefined)) {
      out.chainId = validChainId(marker[1])
      out.ticketId = validTicketId(marker[2])
      out.evidence.push('text.prefix')
    }
  } catch { /* fail-closed */ }
  // Q2 裁定：单块 > 1MiB ⇒ 不据 token 归属（fail-closed；⛔ 不置 ambiguous、不猜）；prefix 标记仍可覆盖。
  if (trimmed.length > TEXT_SCAN_MAX_TOTAL_CHARS) {
    out.evidence.push('text.scan-truncated')
    return out
  }
  const scanned = scanTokensAcrossWindows(trimmed)
  const chains = uniq(scanned.chains).map((id) => validChainId(id)).filter((id) => id !== '')
  const tickets = uniq(scanned.tickets).map((id) => validTicketId(id)).filter((id) => id !== '')
  if (out.chainId === '') {
    if (chains.length === 1) { out.chainId = chains[0]; out.evidence.push('text.scan') }
    else if (chains.length > 1) out.ambiguousChain = true
  }
  if (out.ticketId === '') {
    if (tickets.length === 1) { out.ticketId = tickets[0]; out.evidence.push('text.scan') }
    else if (tickets.length > 1) out.ambiguousTicket = true
  }
  if (out.ambiguousChain) out.evidence.push('text.ambiguous-chain')
  if (out.ambiguousTicket) out.evidence.push('text.ambiguous-ticket')
  return out
}

/**
 * 早期版本 R2-2：票号 → 链（**唯一映射**才采用；fail-closed 返回 ''）。
 *
 * 两类数据源（cut 侧由 provider 从 `state.tickets` 派生）：
 *  - `opts.ticketChains` 对象（`{ [ticketId]: chainId }`）：票号存在且映射到合法链号才返回；
 *  - 既有 `opts.chainOfTicket(ticketId)` 函数（早期版本b 测试/旧接线）：异常 ⇒ ''。
 * @param {unknown} ticketId
 * @param {object} [opts]
 * @returns {string}
 */
function chainOfTicketValue(ticketId, opts) {
  const id = validTicketId(ticketId)
  if (id === '') return ''
  const o = isObject(opts) ? opts : {}
  try {
    if (typeof o.chainOfTicket === 'function') return validChainId(o.chainOfTicket(id))
    const map = isObject(o.ticketChains) ? o.ticketChains : null
    return map === null ? '' : validChainId(map[id])
  } catch {
    return '' // resolver fail-closed
  }
}

/**
 * 早期版本 R2-2：**块级内容证据**扫描（纯函数，fail-closed）。
 *
 * 对任意文本（工具调用参数原文 / 工具结果正文 / 其它已开启文本扫描的正文）取**唯一**归属证据：
 *  - 文本内唯一链号 ⇒ 该链；
 *  - 文本内唯一票号 ⇒ 经 `opts.ticketChains`（票→链唯一映射）或 `opts.chainOfTicket` 映射到唯一链才归属；
 *  - 多链 / 多票 / 链号与票号映射冲突 ⇒ `ambiguous:true`（⛔ 不猜、不归属）。
 * 仅在调用方显式开启（`contentEvidenceScan` 或票号映射已注入）时使用；纯函数、无 IO、永不抛。
 * @param {unknown} text
 * @param {{contentEvidenceScan?:boolean, ticketChains?:object, chainOfTicket?:Function}} [opts]
 * @returns {{ambiguous:boolean, chainId:string, ticketId:string, chains:string[], evidence:string[]}}
 */
function contentEvidenceOfText(text, opts) {
  const out = { ambiguous: false, chainId: '', ticketId: '', chains: [], evidence: [] }
  if (textOf(text).trim() === '') return out
  const scan = scanChainTicketFromText(text)
  const chains = new Set()
  if (scan.chainId !== '') {
    chains.add(scan.chainId)
    out.evidence.push('text.chain')
  }
  if (scan.ticketId !== '') {
    out.ticketId = scan.ticketId
    const mapped = chainOfTicketValue(scan.ticketId, opts)
    if (mapped !== '') {
      chains.add(mapped)
      out.evidence.push('ticket.resolver')
    }
  }
  out.chains = [...chains]
  // 「唯一」门槛：正文出现多个链号 / 多个票号 / 链号与票号映射出多条链 ⇒ 整段歧义 fail-closed。
  if (scan.ambiguousChain === true || scan.ambiguousTicket === true || chains.size > 1) out.ambiguous = true
  if (out.ambiguous !== true && out.chains.length === 1) out.chainId = out.chains[0]
  return out
}

/**
 * 早期版本 R2-2：工具块级内容证据聚合（**一块多工具调用**）。
 *
 * 逐条扫描 `toolCalls[].arguments` 原文；任一条多链/歧义 ⇒ 整块不解析（fail-closed）；
 * 多条唯一链号落在不同链 ⇒ 整块歧义（⛔ 不能「第一个命中就归」）；恰一条链 ⇒ content-derived。
 * @param {Array<{id?:string,name?:string,arguments?:string}>} toolCalls
 * @param {object} [opts]
 * @returns {{ambiguous:boolean, chainId:string, ticketId:string, chains:string[], evidence:string[]}}
 */
function contentEvidenceOfToolCalls(toolCalls, opts) {
  const rows = Array.isArray(toolCalls) ? toolCalls : []
  const chains = new Set()
  const tickets = new Set()
  const evidence = []
  for (const row of rows) {
    if (!isObject(row) || textOf(row.arguments).trim() === '') continue
    const content = contentEvidenceOfText(row.arguments, opts)
    if (content.ambiguous === true) {
      return { ambiguous: true, chainId: '', ticketId: '', chains: [...chains, ...content.chains], evidence: uniq([...evidence, ...content.evidence]) }
    }
    if (content.chainId !== '') chains.add(content.chainId)
    if (content.ticketId !== '') tickets.add(content.ticketId)
    evidence.push(...content.evidence)
  }
  const chainList = [...chains]
  if (chainList.length > 1) {
    return { ambiguous: true, chainId: '', ticketId: tickets.size === 1 ? [...tickets][0] : '', chains: chainList, evidence: uniq(evidence) }
  }
  return {
    ambiguous: false,
    chainId: chainList.length === 1 ? chainList[0] : '',
    ticketId: tickets.size === 1 ? [...tickets][0] : '',
    chains: chainList,
    evidence: uniq(evidence),
  }
}

/**
 * 从子代理投递正文解析子代理名（宿主模板首行；解析不出 ⇒ ''）。
 * @param {unknown} text
 * @returns {string}
 */
export function parseSubagentNameFromText(text) {
  const head = textOf(text).trim().slice(0, 240)
  if (head === '') return ''
  try {
    const relay = AGENT_MESSAGE_HEAD_RE.exec(head)
    if (relay !== null) return relay[1].replace(/[.,:：。，]+$/u, '')
    const settled = SETTLEMENT_HEAD_RE.exec(head)
    if (settled !== null) return settled[1].replace(/[.,:：。，]+$/u, '')
  } catch { /* fail-closed */ }
  return ''
}

/**
 * 名字 → 可从名字**确定**的标识（不推断链号）：
 *  - `worker-T-<id>` ⇒ ticketId=`T-<id>`（流水线硬约定：执行者会话名 = worker-<工单号>[-attempt]）；
 *  - `manager-…` ⇒ 仅标记角色（per-chain 名派生自排链工单号、per-ticket 名派生自链号，
 * 两种命名来源不同 ⇒ ⛔ 不由名字反推 chainId，交给文本链号）。
 * @param {unknown} name
 * @returns {{role:string, ticketId:string, evidence:string[]}}
 */
export function identifierFromAgentName(name) {
  const raw = textOf(name).trim()
  const out = { role: '', ticketId: '', evidence: [] }
  if (raw === '') return out
  try {
    const worker = WORKER_NAME_RE.exec(raw)
    if (worker !== null) {
      out.role = 'worker'
      out.ticketId = validTicketId(worker[1].toUpperCase())
      out.evidence.push('name.worker')
      return out
    }
    const manager = MANAGER_NAME_RE.exec(raw)
    if (manager !== null) {
      out.role = 'manager'
      out.evidence.push('name.manager')
      if (manager[3] !== undefined) out.evidence.push(`name.ring:${manager[3]}`)
      return out
    }
  } catch { /* fail-closed */ }
  out.evidence.push('name.unknown')
  return out
}

/**
 * 合并"基础判定 + 文本/解析器补全"，产出最终 provenance（resolved 定义：
 * sourceKind 已判定 **且** chainId 可确定；只拿到 ticketId 而无 chainId ⇒ resolved:false）。
 * @param {{chainId:string, ticketId:string, sourceKind:string, evidence:string[]}} base
 * @param {{source?:object|null, text?:string, opts?:object}} ctx
 */
function finalizeProvenance(base, ctx = {}) {
  const c = isObject(ctx) ? ctx : {}
  const opts = isObject(c.opts) ? c.opts : {}
  let chainId = validChainId(base.chainId)
  let ticketId = validTicketId(base.ticketId)
  const evidence = uniq(base.evidence)
  const scanned = scanChainTicketFromText(c.text)
  if (chainId === '') {
    if (scanned.chainId !== '') { chainId = scanned.chainId; evidence.push(...scanned.evidence) } else evidence.push(...scanned.evidence.filter((row) => row.startsWith('text.ambiguous')))
  }
  if (ticketId === '') {
    if (scanned.ticketId !== '') { ticketId = scanned.ticketId; evidence.push(...scanned.evidence) }
  }
  if (chainId === '' && ticketId !== '') {
    // 早期版本 R2-2：票号 → 链唯一映射（`opts.ticketChains` / 既有 `opts.chainOfTicket`）；映射不到 ⇒ 保持 unresolved。
    const mapped = chainOfTicketValue(ticketId, opts)
    if (mapped !== '') { chainId = mapped; evidence.push('chain.resolver') }
  }
  const sourceKind = textOf(base.sourceKind) === '' ? PROVENANCE_SOURCE_KINDS.unknown : textOf(base.sourceKind)
  const resolved = chainId !== '' && sourceKind !== PROVENANCE_SOURCE_KINDS.unknown
  if (resolved !== true) evidence.push(chainId === '' ? 'chain.unresolved' : 'source.unresolved')
  return { chainId, ticketId, sourceKind, resolved, evidence: uniq(evidence) }
}

/** 解析工具入参 JSON（坏 JSON/非对象 ⇒ 空对象；永不抛）。 */
function parseToolArguments(value) {
  const raw = textOf(value).trim()
  if (raw === '' || raw.startsWith('{') !== true) return {}
  try {
    const parsed = JSON.parse(raw)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/** 从 followup id（`早期编号`）取链号。 */
function chainFromFollowupId(value) {
  const text = textOf(value).trim()
  if (text === '') return ''
  const match = new RegExp(String.raw`^F-(${CHAIN_ID_BODY})(?:-|$)`, 'u').exec(text)
  return match === null ? '' : validChainId(match[1])
}

/**
 * 工具调用 provenance（设计卡 §2③）：只认 `superagent_*` 工具；从入参**结构化字段**取号
 * （`chainId` / `ticketId` / `id` / `key` / `followupId`），⛔ 不扫描自由文本（避免把正文里提及的
 * 别条链当来源）。
 *
 * 早期版本 R2-2：结构化取号 / pathOwnership 都未命中后，**仅当**
 * `opts.contentEvidenceScan === true`（cut 侧开启）才扫工具参数原文：唯一链号 ⇒ content-derived；
 * 票号经 `opts.ticketChains` 唯一映射 ⇒ content-derived；多链/多票歧义 ⇒ 不解析（fail-closed）。
 * @param {Array<{id?:string,name?:string,arguments?:string}>} toolCalls
 * @param {{chainOfTicket?:Function, ticketChains?:object, pathOwnership?:Array<object>, contentEvidenceScan?:boolean}} [opts]
 * @returns {{chainId:string,ticketId:string,sourceKind:string,resolved:boolean,evidence:string[]}}
 */
export function provenanceOfToolCalls(toolCalls, opts = {}) {
  const rows = Array.isArray(toolCalls) ? toolCalls : []
  let best = null
  for (const row of rows) {
    if (!isObject(row)) continue
    const name = textOf(row.name)
    const isSuperagent = /^superagent_[a-z0-9_]+$/u.test(name)
    const args = parseToolArguments(row.arguments)
    let chainId = ''
    let ticketId = ''
    const evidence = []
    if (isSuperagent === true) {
      chainId = validChainId(args.chainId)
      ticketId = validTicketId(args.ticketId)
      const idText = textOf(args.id)
      if (chainId === '') chainId = validChainId(idText)
      if (ticketId === '') ticketId = validTicketId(idText)
      if (chainId === '') chainId = chainFromFollowupId(textOf(args.followupId))
      if (chainId === '' && ticketId === '') {
        // key 字段（escalation_ack: `chainId|ticketId`）是结构化字段，取其中唯一链号/工单号。
        const keyText = textOf(args.key)
        if (keyText !== '') {
          const scanned = scanChainTicketFromText(keyText)
          if (scanned.chainId !== '') chainId = scanned.chainId
          if (ticketId === '' && scanned.ticketId !== '') ticketId = scanned.ticketId
        }
      }
    }
    if (chainId !== '') {
      return finalizeProvenance({
        chainId,
        ticketId,
        sourceKind: PROVENANCE_SOURCE_KINDS.toolCall,
        evidence: [`tool.args:${name}`],
      }, { opts })
    }
    // 早期版本 U ⑨f：**任意工具**（read/grep 等）的参数原文命中该链 contextRefs 精确路径 / 任务 key ⇒ 归该链。
    const owned = attributionOfPathOwnership(row.arguments, opts.pathOwnership)
    if (owned !== null && owned.ambiguous !== true) {
      return finalizeProvenance({
        chainId: owned.chainId,
        ticketId: '',
        sourceKind: PROVENANCE_SOURCE_KINDS.pathOwned,
        evidence: [`tool.args:${name || '?'}`, ...owned.evidence],
      }, {})
    }
    if (isSuperagent === true && best === null && ticketId !== '') {
      best = { chainId, ticketId, sourceKind: PROVENANCE_SOURCE_KINDS.toolCall, evidence: [`tool.args:${name}`] }
    }
  }
  const bestFinal = best === null ? null : finalizeProvenance(best, { opts })
  if (bestFinal !== null && bestFinal.resolved === true) return bestFinal
  // 早期版本 R2-2：块级内容证据（默认关；cut 侧显式开）。一块多工具调用时聚合后要求**唯一链**。
  if (opts.contentEvidenceScan === true) {
    const content = contentEvidenceOfToolCalls(rows, opts)
    if (content.chainId !== '') {
      return finalizeProvenance({
        chainId: content.chainId,
        ticketId: content.ticketId,
        sourceKind: PROVENANCE_SOURCE_KINDS.contentDerived,
        evidence: ['tool.args:text-scan', ...content.evidence],
      }, { opts })
    }
    if (content.ambiguous === true) {
      return emptyProvenance(uniq(['tool.args:text-scan-ambiguous', ...(bestFinal === null ? [] : bestFinal.evidence)]))
    }
  }
  if (bestFinal !== null) return bestFinal
  return emptyProvenance(['tool.call-unresolved'])
}

/**
 * 单条表面消息 → provenance（设计卡 §2 三层 + 早期版本b R2 第 4 类；fail-closed）。
 * @param {{role?:string, kind?:string, source?:object|null, text?:string,
 *   toolCalls?:Array<object>, opts?:{chainOfTicket?:Function, ticketChains?:object,
 *   assistantTextScan?:boolean, contentEvidenceScan?:boolean}}} [input]
 *   `opts.assistantTextScan=true` 时才启用第 4 类（助手正文/报告正文）识别层：
 *   assistant/model 消息按正文**唯一**链号解析（多链/无链 ⇒ unresolved）；缺省 false = R1 口径。
 *   `opts.contentEvidenceScan=true` 时才扫工具结果正文（早期版本 R2-2；缺省 false = 旧口径）。
 */
export function provenanceOfMessage(input = {}) {
  const i = isObject(input) ? input : {}
  const role = textOf(i.role)
  const kind = textOf(i.kind)
  const source = isObject(i.source) ? i.source : null
  const sourceKind = textOf(source?.kind)
  const text = textOf(i.text)
  const opts = isObject(i.opts) ? i.opts : {}
  // ③ 工具块：tool-call 从入参取号；tool-result 自身无入参 ⇒ 由 annotateBlockProvenance 按 callId 配对。
  if (kind === 'tool-call') return provenanceOfToolCalls(i.toolCalls, opts)
  if (kind === 'tool-result') {
    // 早期版本 U ⑨f：工具结果正文命中该链 contextRefs 精确路径 ⇒ 归该链（read/grep 结果被切）。
    const owned = attributionOfPathOwnership(text, opts.pathOwnership)
    if (owned !== null && owned.ambiguous !== true) {
      return {
        chainId: owned.chainId,
        ticketId: '',
        sourceKind: PROVENANCE_SOURCE_KINDS.pathOwned,
        resolved: true,
        evidence: uniq(['tool.result', ...owned.evidence]),
      }
    }
    // 早期版本 R2-2：同一开关下扫工具结果正文——唯一链号 / 票号
    // 唯一映射 ⇒ content-derived；多链/多票歧义 ⇒ 不解析（继续走 call→result 配对，fail-closed）。
    if (opts.contentEvidenceScan === true) {
      const content = contentEvidenceOfText(text, opts)
      if (content.chainId !== '') {
        return {
          chainId: content.chainId,
          ticketId: content.ticketId,
          sourceKind: PROVENANCE_SOURCE_KINDS.contentDerived,
          resolved: true,
          evidence: uniq(['tool.result:text-scan', ...content.evidence]),
        }
      }
      return emptyProvenance(uniq([
        'tool.result-pending-pair',
        ...(content.ambiguous === true ? ['tool.result:text-scan-ambiguous'] : []),
        ...(owned === null ? [] : owned.evidence),
      ]))
    }
    return emptyProvenance(uniq(['tool.result-pending-pair', ...(owned === null ? [] : owned.evidence)]))
  }
  // 系统/助手正文：三层均不含 ⇒ unknown（⛔ 不猜测）；早期版本b R2 第 4 类仅对助手正文开启。
  if (kind === 'system' || role === 'system' || sourceKind === 'system-prompt') return emptyProvenance(['source.system'])
  if (role === 'assistant' || sourceKind === 'model') {
    if (opts.assistantTextScan === true && kind !== 'skill-catalog') {
      // 第 4 类（早期版本b R2）：助手正文/报告正文按**唯一**文本链号解析；
      // 多链歧义/无链号 ⇒ finalizeProvenance 保持 resolved:false（fail-closed，⛔ 看到链号就切）。
      return finalizeProvenance({
        chainId: '',
        ticketId: '',
        sourceKind: PROVENANCE_SOURCE_KINDS.assistantReport,
        evidence: ['assistant.text-scan'],
      }, { text, opts })
    }
    return emptyProvenance(['assistant.text'])
  }
  if (sourceKind === 'compact-checkpoint' || (sourceKind === 'plugin' && textOf(source?.plugin) === 'compact')) {
    return emptyProvenance(['source.checkpoint'])
  }
  // ①-a 结构化插件注入（设计卡 §2① 主路径）：`source.superagent={plugin:'superagent',chainId,ticketId,kind}`。
  const structured = source !== null && isObject(source[PROVENANCE_SOURCE_FIELD]) ? source[PROVENANCE_SOURCE_FIELD] : null
  if (structured !== null) {
    const plugin = textOf(structured.plugin)
    if (plugin === '' || plugin === PROVENANCE_PLUGIN) {
      const injectionKind = textOf(structured.kind)
      return finalizeProvenance({
        chainId: validChainId(structured.chainId),
        ticketId: validTicketId(structured.ticketId),
        sourceKind: PROVENANCE_SOURCE_KINDS.injection,
        evidence: ['source.superagent', ...(injectionKind === '' ? [] : [`injection.kind:${injectionKind}`])],
      }, { text, opts })
    }
  }
  // ①-b 插件通知的既有扁平字段（`plugin:*` + source.ticketId/chainId，notifier 旧形态，向后兼容）。
  if (sourceKind.startsWith('plugin:') === true) {
    const flatChain = validChainId(source?.chainId)
    const flatTicket = validTicketId(source?.ticketId)
    if (flatChain !== '' || flatTicket !== '') {
      return finalizeProvenance({ chainId: flatChain, ticketId: flatTicket, sourceKind: PROVENANCE_SOURCE_KINDS.injection, evidence: ['source.plugin-flat'] }, { text, opts })
    }
  }
  // ② 子代理回复/完成通知（宿主 producer kind；名字取自固定正文首行模板）。
  if (sourceKind === 'subagent-settled' || sourceKind === 'subagent-report' || sourceKind === 'agent-message') {
    const agentName = parseSubagentNameFromText(text)
    if (sourceKind !== 'agent-message' || agentName !== '') {
      const nameFacts = identifierFromAgentName(agentName)
      return finalizeProvenance({
        chainId: '',
        ticketId: nameFacts.ticketId,
        sourceKind: PROVENANCE_SOURCE_KINDS.subagentNotice,
        evidence: [`source.${sourceKind}`, ...nameFacts.evidence],
      }, { text, opts })
    }
    // `agent-message` 但无 `Agent <name> sent a message:` 首行 ⇒ 宿主 createAgentMessage 恒带该前缀，
    // 故此形态为本插件自有 relay 注入（`teams.injectToAgent` / chain-driver 旧形态）⇒ 按 ① 注入处理。
    // 【推断｜已在报告 §6 单列】结构化 meta 缺失时退化为文本链号（§2① 兜底）。
    return finalizeProvenance({ chainId: '', ticketId: '', sourceKind: PROVENANCE_SOURCE_KINDS.injection, evidence: ['source.agent-message'] }, { text, opts })
  }
  // 其它宿主生产者
  if (sourceKind === 'skill-catalog') return emptyProvenance(['source.skill-catalog'])
  if (sourceKind === 'user' || sourceKind === '') {
    // 早期版本 M 环 ⑭①：触发链 verbatim 用户原文 ⇒ 归该链（精确匹配、多链歧义 ⇒ fail-closed 无归属）。
    if (role === 'user' && kind === 'text' && Array.isArray(opts.chainVerbatims) && opts.chainVerbatims.length > 0) {
      const index = chainVerbatimIndexOf(opts.chainVerbatims)
      const chainId = index.get(normalizeVerbatimText(text))
      if (chainId !== undefined) {
        return {
          chainId,
          ticketId: '',
          sourceKind: PROVENANCE_SOURCE_KINDS.chainVerbatim,
          resolved: true,
          evidence: ['chain.verbatim', 'chain.verbatim-exact'],
        }
      }
      return finalizeProvenance({
        chainId: '',
        ticketId: '',
        sourceKind: PROVENANCE_SOURCE_KINDS.chainVerbatim,
        evidence: ['chain.verbatim-miss'],
      }, { text, opts })
    }
    return emptyProvenance(['source.real-user'])
  }
  if (sourceKind.startsWith('plugin:') === true || sourceKind === 'runtime-context' || sourceKind === 'agent-instructions') {
    return finalizeProvenance({ chainId: '', ticketId: '', sourceKind: PROVENANCE_SOURCE_KINDS.injection, evidence: [`source.${sourceKind}`] }, { text, opts })
  }
  return emptyProvenance(['source.unknown'])
}

/**
 * tool-result → tool-call 配对标注（设计卡 §2③：callId→result 沿用 block.toolCallIds/toolCallId）。
 * 纯函数：返回**新数组**（不修改入参）；非 tool-result 原样保留其 provenance。
 * @param {Array<object>} blocks
 * @returns {Array<object>}
 */
export function annotateBlockProvenance(blocks, opts = {}) {
  const options = isObject(opts) ? opts : {}
  const list = Array.isArray(blocks) ? blocks : []
  const callById = new Map()
  for (const block of list) {
    if (!isObject(block) || block.kind !== 'tool-call') continue
    const ids = Array.isArray(block.toolCallIds) && block.toolCallIds.length > 0
      ? block.toolCallIds
      : (typeof block.toolCallId === 'string' && block.toolCallId !== '' ? [block.toolCallId] : [])
    for (const id of ids) {
      if (typeof id === 'string' && id !== '' && callById.has(id) !== true) callById.set(id, block)
    }
  }
  return list.map((block) => {
    if (!isObject(block) || block.kind !== 'tool-result') return block
    const callId = textOf(block.toolCallId)
    const call = callId === '' ? undefined : callById.get(callId)
    const callProvenance = isObject(call?.provenance) ? call.provenance : null
    if (callProvenance !== null && callProvenance.resolved === true) {
      return {
        ...block,
        provenance: {
          chainId: textOf(callProvenance.chainId),
          ticketId: textOf(callProvenance.ticketId),
          sourceKind: PROVENANCE_SOURCE_KINDS.toolResult,
          resolved: true,
          evidence: uniq([...(Array.isArray(callProvenance.evidence) ? callProvenance.evidence : []), `tool.pair:${callId}`]),
        },
      }
    }
    // 早期版本 U ⑨f：直接归属优先（blockOfSurfaceNode 已按结果正文解析出 path-owned）⇒ 保留，不降级为无归属。
    if (isObject(block.provenance) && block.provenance.resolved === true) return block
    // 兼容手工构造 blocks：再按结果正文扫一次精确路径 / 任务 key。
    const owned = attributionOfPathOwnership(block.text, options.pathOwnership)
    if (owned !== null && owned.ambiguous !== true) {
      return {
        ...block,
        provenance: {
          chainId: owned.chainId,
          ticketId: '',
          sourceKind: PROVENANCE_SOURCE_KINDS.pathOwned,
          resolved: true,
          evidence: uniq(['tool.result', ...owned.evidence]),
        },
      }
    }
    return {
      ...block,
      provenance: emptyProvenance([...(isObject(block.provenance) && Array.isArray(block.provenance.evidence) ? block.provenance.evidence : []), 'tool.pair-missing']),
    }
  })
}

/** 链状态是否终态（设计卡 §3.1；非字符串/未知 ⇒ false fail-closed）。 */
export function isTerminalChainStatus(status) {
  const text = textOf(status).trim().toLowerCase()
  return text !== '' && TERMINAL_CHAIN_STATUSES.includes(text)
}

/** block 的 provenance 是否已判定（resolved 且 sourceKind 非 unknown）。 */
export function isResolvedProvenance(block) {
  const provenance = isObject(block) && isObject(block.provenance) ? block.provenance : null
  if (provenance === null) return false
  return provenance.resolved === true && textOf(provenance.sourceKind) !== PROVENANCE_SOURCE_KINDS.unknown && textOf(provenance.chainId) !== ''
}

/** 事实里的"最新注入/公告 instruction"集合（Set/数组均可）。 */
function latestInjectionIdsOf(facts) {
  const value = isObject(facts) ? facts.latestInjectionIds : undefined
  if (value === undefined || value === null) return []
  if (value instanceof Set) return [...value]
  if (Array.isArray(value)) return value
  return []
}

/**
 * 可切资格判定（设计卡 §3 + 任务卡 R1 第 3 条；**纯函数，不接线真实切段**）。
 *
 * 资格 = `provenance.resolved` 且 chainId 存在 且 链终态 且 `<archiveDir>/C-<chainId>.md` 归档存在
 * 且 非真实用户消息/system/skill-catalog/公告最新 instruction；任一不满足 ⇒ false。
 *
 * **D2 放宽（早期版本 R2）**：终态链（done/stopped/
 * abandoned；failed 为旧值归一）**且**已归档时，该链的**最新同族注入**也可切（不再被"每族只留最新一条"挡住）；放宽只对
 * **该链 provenance 块**生效——`allowLatestSameFamilyInjection=true` 必须由调用方仅对「provenance 已解析到
 * 终态+已归档链、且族非公告」的块置位（公告最新 instruction 仍是硬红线，见 `compress-engine.guardSet`）。
 *
 * 归档存在性/链状态由调用方取事实（R2 复用 `chain.js`/`archive-store.js` **只读**判定）：
 * @param {object} block 带 provenance 的 block
 * @param {{chainStatus?:string, archived?:boolean, chainId?:string,
 *   latestInjectionIds?:Iterable<string>|Array<string>, withinKeepRounds?:boolean,
 *   allowLatestSameFamilyInjection?:boolean}} [facts]
 *   `allowLatestSameFamilyInjection=true` = 放行「最新同族注入」保护（仅 D2 终态+已归档链；缺省 false ⇒
 *   R1/早期版本b 零变化）。谓词仍复核终态+归档，防止调用方误置位。
 * @returns {boolean}
 */
export function isProvenanceCutEligible(block, facts = {}) {
  try {
    if (!isObject(block)) return false
    const provenance = isObject(block.provenance) ? block.provenance : null
    if (provenance === null || provenance.resolved !== true) return false
    const chainId = textOf(provenance.chainId)
    if (chainId === '') return false
    const f = isObject(facts) ? facts : {}
    const factsChainId = textOf(f.chainId)
    if (factsChainId !== '' && factsChainId !== chainId) return false
    // 硬红线（fail-closed；即便 provenance 被伪造也不放开）
    if (block.role === 'system' || block.kind === 'system') return false
    if (block.kind === 'skill-catalog' || textOf(block.sourceKind) === 'skill-catalog') return false
    // 早期版本 M 环 ⑭①：触发链 verbatim 用户原文在 `allowUserVerbatim=true` 且 provenance 由
    // chain-verbatim 层精确解析时放开（里程碑按链全切「用户原文也切」）；其它真实用户消息仍零切。
    if (block.role === 'user' && block.kind === 'text') {
      const allowVerbatim = f.allowUserVerbatim === true
        && textOf(provenance.sourceKind) === PROVENANCE_SOURCE_KINDS.chainVerbatim
      if (allowVerbatim !== true) return false
    }
    if (block.pinned === true) return false
    // 公告最新 instruction（§3.4 / 卡 §3.3「每族只留最新一条」= 最新注入行零切）
    // 早期版本 R2 D2 放宽：仅当调用方显式置位 allowLatestSameFamilyInjection（且本块链确为终态+已归档）时，
    // 「该链最新同族注入」才可切；公告族不置位（调用方口径）⇒ 公告最新 instruction 仍零切。
    const blockId = textOf(block.id)
    const latestHit = f.isLatestInjection === true
      || (blockId !== '' && latestInjectionIdsOf(f).includes(blockId))
    if (latestHit === true) {
      const relaxable = f.allowLatestSameFamilyInjection === true
        && f.archived === true
        && isTerminalChainStatus(f.chainStatus) === true
      if (relaxable !== true) return false
    }
    // 链终态 + 已归档（§3.1/§3.2）
    if (isTerminalChainStatus(f.chainStatus) !== true) return false
    // 早期版本 M 环：里程碑触发链在终态即切（归档可能尚未落地 ⇒ 锚点卡直接写报告路径）；
    // 缺省 requireArchived !== false 保持旧口径（已归档才可切）。
    if (f.requireArchived !== false && f.archived !== true) return false
    // 可选：keepRounds=3 保护窗口（设计卡 §3.3；R2 引擎既有守卫仍是权威，二者不冲突）
    if (f.withinKeepRounds === true) return false
    return true
  } catch {
    return false // fail-closed
  }
}

/**
 * 构造注入消息 source 的结构化 provenance 载体（`source.superagent`）。
 * 注入点用法：`source: { ...原生产者字段, ...(hasIds ? { superagent: buildInjectionProvenanceSource({...}) } : {}) }`。
 * @param {{chainId?:string, ticketId?:string, kind?:string}} [input]
 * @returns {{plugin:string, chainId?:string, ticketId?:string, kind?:string}}
 */
export function buildInjectionProvenanceSource(input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = validChainId(i.chainId)
  const ticketId = validTicketId(i.ticketId)
  const kind = textOf(i.kind).trim()
  return {
    plugin: PROVENANCE_PLUGIN,
    ...(chainId === '' ? {} : { chainId }),
    ...(ticketId === '' ? {} : { ticketId }),
    ...(kind === '' ? {} : { kind }),
  }
}

export default {
  PROVENANCE_SOURCE_FIELD,
  PROVENANCE_PLUGIN,
  PROVENANCE_SOURCE_KINDS,
  TERMINAL_CHAIN_STATUSES,
  emptyProvenance,
  scanChainTicketFromText,
  parseSubagentNameFromText,
  identifierFromAgentName,
  provenanceOfToolCalls,
  provenanceOfMessage,
  annotateBlockProvenance,
  isTerminalChainStatus,
  isResolvedProvenance,
  isProvenanceCutEligible,
  attributionOfPathOwnership,
  buildInjectionProvenanceSource,
}
