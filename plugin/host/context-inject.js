/**
 * context-inject.js — 早期版本 F6 环1「建链/建票时代码直接注入任务 ctx」的注入器内核
 *

 *
 * 定位：**纯逻辑 leaf**（仿 `context-refs.js` 风格）
 *  - 零 `@deepseek-ai/*` 依赖；除**只读** `readFile`/`stat` 外**零 IO（零写）**；永不抛（失败返回结构化 code）；
 *  - **只复用不改**：`context-export.js`（mapping 加载/归一/扁平遍历/树寻址）、`context-refs.js`
 *    （`normalizeRefText` 路径归一）、`prompt-budget.js`（token 尺子 `BYTES_PER_TOKEN=5.7` / `estimateTokens`，单源）；
 *  - ⛔ 不新增 settings/mapping 键；预算常量模块内（Q22/Q23/Q37）；⛔ 不调模型（摘要＝代码机械生成）。
 *
 * 口径依据（逐字见报告 §0）：
 *  - Q22 ⇒ lead 读 ctx 预算 150K tokens；
 *  - Q23 ⇒
 *    **从后往前（最新轮优先）读满预算 + 剩余代码机械摘要**（摘要必须标来源/范围/不可当逐字依据）；
 *  - Q37「F6（建链注入 ctx）」：lead 面全量内容注入（150K）、总管面 400K 同法，⛔ 不退回「只给指针/摘要卡」；
 * 排链长度按 ctx token 自适应（单环 ≤ 预算 1/2；整链累计超预算 ⇒ 警告+建议拆批，不拒绝建链）。
 *
 * 四项审阅修正（本文件逐条落实）：
 *  - 4-② **A 档内容识别**：v2 优先 `exports[]`（导出器产物）；`exports[]` 空/缺失时回退 `files[]` 中
 *    「正文含 `^# 轮 \d+` 头」项（记 warning 说明来源）；其余 `files[]`（decisions/report/docs/伪路径/带注记路径）
 *    **只作来源标注、不注入正文**；伪路径/读失败**必须可见**（fail-soft note，⛔ 静默跳过）。
 *  - 4-③ **跨文件排序**：按解析出的**轮号全局倒序**（最新轮先；文件声明顺序仅 tie-break；无轮头文件
 * 单列、不参与轮序且不进正文）；⛔ 不再假设 `files[]` 声明顺序＝时间序。
 *  - 4-④ **排链估算基准**：`perRingTokens_i = ceil(A 档档案字节 ÷ 5.7) + OVERHEAD(≈800)`（v2 `exports[]` /
 *    v1 轮头 `files[]` 实读字节）；task 未解析/无档案 ⇒ **显式 warning + 模块常量退化口径**（⛔ 静默 0）；
 *    `contextRefs` 每环重复**单列提示、⛔ 混入注入内容预算**。
 *
 * A 档实例格式（`早期证据目录`）：`# 轮 N（seq a–b，turns …，items k）` 头 + `## ` / `## [助手]`；
 * ⚠ 轮切分**必须跳过围栏代码块内的伪标题**（F6.md 轮 719 正文含 A 档渲染示例 `# 轮 674（seq 7xxxx–7xxxx）`）。
 */
import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'

import { BYTES_PER_TOKEN, estimateTokens } from './prompt-budget.js'
import { normalizeRefText } from './context-refs.js'
import { SUPERAGENT_DIR } from './workspace-root.js'
import {
  flattenContextTasks,
  loadContextMapping,
  parseItemIntervalRefsOf,
  readScopeFullContextIndexOf,
  resolveContextTaskAddress,
  scopeFullContextRelPathOf,
  sliceRoundsOf,
} from './context-export.js'

// ---------------------------------------------------------------------------
// 常量（单一来源；⛔ 不新增 settings/映射键）
// ---------------------------------------------------------------------------

/** ctx 注入预算（tokens）：Q22 lead 150K / Q23 总管 400K（固定值，非百分比）。 */
export const CTX_INJECT_BUDGET_TOKENS = Object.freeze({ lead: 150000, manager: 400000 })

/** 每环固定开销（块头/摘要注记/协议行 ≈800 tokens；Q37 排链口径）。 */
export const CTX_INJECT_ESTIMATE_OVERHEAD_TOKENS = 800

/** 块头/摘要注记预留字节（2–4KB；首次填充时给块头增长留余量，最终仍精确校验 ≤ 预算字节）。 */
export const HEADER_RESERVE_BYTES = 3072

/** 退化估算（task 未解析/无 A 档档案）：经验值「每轮≈2500 tokens」；未知任务总量≈30000 tokens。 */
export const CTX_ESTIMATE_TOKENS_PER_ROUND_FALLBACK = 2500
export const CTX_ESTIMATE_UNKNOWN_TASK_TOKENS = 30000

/** 注入块标记（沿用既有 `[代码自动注入]`，避免被当真实用户消息；`workers.js:870` 同款）。 */
export const CTX_INJECT_PREFIX = '[代码自动注入]'
/** 机械摘要规则标识（块头/摘要块必须显式标注）。 */
export const CTX_INJECT_RULE = 'context-inject/v1'
/** 审计事件 kind（环2/3 接线用；⛔ 正文入事件，只记有界字段）。 */
export const CTX_INJECT_EVENT = 'context/injection'
/**
 * 排链预算审计事件 kind（环3 任务卡 4)：有界字段，与 `context/injection` 内容审计分开——
 * 取舍：不改既有 `chain/create` 事件字段（避免它与内容审计/旧断言混一条），也不复用 `chain/injection`
 * 语义（I1–I6 进度注入），单独 `context/budget` 只记 tokens/环数/警告计数（⛔ 正文）。
 */
export const CTX_BUDGET_EVENT = 'context/budget'
/** 错误码命名空间（复用 context 子系统；⛔ 复用 chain/injection 语义）。 */
export const CTX_INJECT_ERROR_CODES = Object.freeze({
  SKIPPED: 'context/injection-skipped',
  FAILED: 'context/injection-failed',
})
/** fail-soft 跳过原因（一行提示 + 指针；⛔ 不阻断建链/建票）。 */
export const CTX_INJECT_SKIP_REASONS = Object.freeze([
  'mapping-missing',
  'mapping-invalid',
  'task-unresolved',
  'file-missing',
  'read-failed',
  'budget-invalid',
  'task-no-archive',
  'task-no-tier-a',
  'budget-too-small',
])
/** 摘要行截断（字）：用户首 120 / 助手首 160（Q23 代码机械摘要；确定性）。 */
export const CTX_DIGEST_USER_CHARS = 120
export const CTX_DIGEST_ASSISTANT_CHARS = 160
/** 兼容期别名（环2/3 可读；数值单一来源）。 */
export const CTX_INJECT_OVERHEAD_TOKENS = CTX_INJECT_ESTIMATE_OVERHEAD_TOKENS

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const asArray = (value) => (Array.isArray(value) ? value : [])

/** role 归一：`manager` ⇒ 总管预算；其余（含缺失/非法）⇒ lead 预算（保守缺省 150K）。 */
function normalizeRoleOf(role) {
  return textOf(role).toLowerCase() === 'manager' ? 'manager' : 'lead'
}

const sha256Of = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const byteLengthOf = (text) => Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8')

/** 路径解析（工作区相对 ⇒ `<workspace>/<ref>`；绝对路径只读原样）。纯函数（不 stat）。 */
function absolutePathOf(workspace, ref) {
  const text = normalizeRefText(ref)
  if (text === '') return ''
  if (isAbsolute(text)) return normalize(text)
  const ws = textOf(workspace)
  if (ws === '') return ''
  return normalize(join(ws, text))
}

/** 只读读文件（永不抛）：`{ok:true,text}` / `{ok:false,code:'file-missing'|'read-failed',message}`。 */
async function readTextFileAt(path) {
  try {
    const text = await readFile(path, 'utf8')
    return { ok: true, text }
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    const missing = code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG'
    const detail = error instanceof Error ? error.message : String(error)
    return { ok: false, code: missing ? 'file-missing' : 'read-failed', message: `${code ?? 'read-error'}: ${detail}`.slice(0, 240) }
  }
}

/** 只读 stat 文件字节（永不抛）。 */
async function statBytesOf(path) {
  try {
    const info = await stat(path)
    if (info.isFile() !== true) return { ok: false, code: 'file-missing', message: '不是普通文件' }
    return { ok: true, bytes: info.size }
  } catch (error) {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    const missing = code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENAMETOOLONG'
    return { ok: false, code: missing ? 'file-missing' : 'read-failed', message: `${code ?? 'stat-error'}` }
  }
}

/** 数字区间压缩（升序输入）：`[712,713,714,720]` ⇒ `712–714、720`。 */
function rangesOf(numbers) {
  const rows = [...new Set(asArray(numbers).filter((row) => Number.isFinite(row)))].sort((a, b) => a - b)
  if (rows.length === 0) return ''
  const parts = []
  let start = rows[0]
  let prev = rows[0]
  for (let index = 1; index < rows.length; index++) {
    const value = rows[index]
    if (value === prev + 1) { prev = value; continue }
    parts.push(start === prev ? String(start) : `${start}–${prev}`)
    start = value
    prev = value
  }
  parts.push(start === prev ? String(start) : `${start}–${prev}`)
  return parts.join('、')
}

/** 折叠换行/空白并截断（摘要行确定性）。 */
function clipLineText(text, maxChars) {
  const flat = String(typeof text === 'string' ? text : '').replace(/\s+/g, ' ').trim()
  if (flat === '') return '（无）'
  return flat.slice(0, maxChars)
}

/** 段内小节头判定（`## ` / `# `；用于抽首条用户/助手文本）。 */
function isSectionHeadingLine(line) {
  return /^##\s/.test(line) || /^#\s/.test(line)
}

/** 抽一轮内首条用户消息正文（`## ` 后到下一个 `##`/`#` 头）。 */
function firstUserTextOf(roundText) {
  const lines = roundText.split('\n')
  for (let index = 0; index < lines.length; index++) {
    if (!/^## \[用户/.test(lines[index])) continue
    const body = []
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      if (isSectionHeadingLine(lines[cursor])) break
      body.push(lines[cursor])
    }
    return body.join('\n').trim()
  }
  return ''
}

/** 抽一轮内首条助手正文（优先 `### [回复]`，回退 `### [思考]`，再回退整块）。 */
function firstAssistantTextOf(roundText) {
  const lines = roundText.split('\n')
  for (let index = 0; index < lines.length; index++) {
    if (!/^## \[助手/.test(lines[index])) continue
    const block = []
    for (let cursor = index + 1; cursor < lines.length; cursor++) {
      if (isSectionHeadingLine(lines[cursor])) break
      block.push(lines[cursor])
    }
    const joined = block.join('\n')
    const reply = sectionBodyOf(joined, '### [回复]')
    if (reply !== '') return reply
    const thinking = sectionBodyOf(joined, '### [思考]')
    if (thinking !== '') return thinking
    return joined.trim()
  }
  return ''
}

/** 取 `### [X]` 小节正文（到下一个 `### ` 或末尾）。 */
function sectionBodyOf(text, heading) {
  const lines = String(text).split('\n')
  const start = lines.findIndex((line) => line.trim() === heading)
  if (start < 0) return ''
  const body = []
  for (let cursor = start + 1; cursor < lines.length; cursor++) {
    if (/^###\s/.test(lines[cursor].trim())) break
    body.push(lines[cursor])
  }
  return body.join('\n').trim()
}

// ---------------------------------------------------------------------------
// ① A 档轮切分（围栏感知；⛔ 不把代码块内的 `# 轮 674` 当轮头）
// ---------------------------------------------------------------------------

/**
 * 把 A 档正文切分为整轮段（确定性；无轮头 ⇒ 返回 []）。
 * 段 = `# 轮 N（…）` 行起，到下一个真轮头（行首 `^# 轮 \d+` 且不在围栏代码块内）前一行；
 * 首个真轮头之前的前言（`# ctx · …` 元信息）**不注入**（返回 [] 的外部内容被忽略）。
 *
 * @param {string} text
 * @returns {Array<{round:number, seqMin:number|null, seqMax:number|null, items:number|null, bytes:number, text:string, headerLine:string}>}
 */
export function splitRoundSegmentsOf(text) {
  const source = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : ''
  if (source === '') return []
  const lines = source.split('\n')
  const segments = []
  let inFence = false
  let current = null
  const flush = () => {
    if (current === null) return
    const body = current.lines.join('\n').trimEnd()
    if (body !== '') {
      segments.push({
        round: current.round,
        seqMin: current.seqMin,
        seqMax: current.seqMax,
        items: current.items,
        bytes: byteLengthOf(body),
        text: body,
        headerLine: current.headerLine,
      })
    }
    current = null
  }
  for (const line of lines) {
    const trimmedStart = line.trimStart()
    if (trimmedStart.startsWith('```')) inFence = !inFence
    const headerMatch = inFence ? null : /^# 轮 (\d+)/.exec(line)
    if (headerMatch !== null) {
      flush()
      const meta = parseRoundHeaderOf(line)
      current = { round: meta.round, seqMin: meta.seqMin, seqMax: meta.seqMax, items: meta.items, headerLine: line, lines: [line] }
      continue
    }
    if (current !== null) current.lines.push(line)
  }
  flush()
  return segments
}

/** 轮头元信息：`# 轮 N（seq a–b，turns …，items k）`（缺失字段 ⇒ null；items 回退数 `## [` 行）。 */
function parseRoundHeaderOf(headerLine) {
  const line = typeof headerLine === 'string' ? headerLine : ''
  const roundMatch = /^# 轮 (\d+)/.exec(line)
  const seqMatch = /seq\s+(\d+)\s*[–—−-]\s*(\d+)/.exec(line)
  const itemsMatch = /items\s+(\d+)/.exec(line)
  return {
    round: roundMatch === null ? 0 : Number(roundMatch[1]),
    seqMin: seqMatch === null ? null : Number(seqMatch[1]),
    seqMax: seqMatch === null ? null : Number(seqMatch[2]),
    items: itemsMatch === null ? null : Number(itemsMatch[1]),
  }
}

/** 段内 `## [` 条目数（轮头缺 items 时回退口径）。 */
function countItemsOf(roundText) {
  return String(roundText).split('\n').filter((line) => /^## \[/.test(line)).length
}

/** 机械摘要行（每被省略轮一行；确定性，⛔ 不调模型）。 */
function digestLineOf(entry) {
  const seqText = Number.isFinite(entry.seqMin) && Number.isFinite(entry.seqMax) ? `${entry.seqMin}–${entry.seqMax}` : '?'
  // item 区间表「轮不可得」（log-missing/unattributed/ambiguous/budget-trim/full-index-missing）：
  // 只以**摘要标记**出现（可见原因；⛔ 编造正文，⛔ 冒充全文逐字）。
  if (textOf(entry?.status) !== '' && entry.status !== 'ok') {
    return `- 轮 ${entry.round}｜轮不可得（${entry.status}）：会话 ${textOf(entry.sessionId) || '?'}，seq ${seqText}（⛔ 不编造正文；原文回捞按 full-A 指针/会话日志）`
  }
  const items = Number.isFinite(entry.items) ? entry.items : countItemsOf(entry.text)
  // `轮 0`＝task-spec 正文段（⛔ 对话轮，无「用户/助手」）：摘要行按「任务本体」口径，⛔ 写成「用户：（无）」。
  if (entry.round === 0) {
    const head = clipLineText(firstSectionTextOf(entry.text, '## [任务]'), CTX_DIGEST_USER_CHARS)
    return `- 轮 0｜task-spec 正文段（非对话轮）｜任务：${head || '（正文段已被预算省略，请读 item md 原文）'}`
  }
  const userHead = clipLineText(firstUserTextOf(entry.text), CTX_DIGEST_USER_CHARS)
  const assistantHead = clipLineText(firstAssistantTextOf(entry.text), CTX_DIGEST_ASSISTANT_CHARS)
  return `- 轮 ${entry.round}｜seq ${seqText}｜items ${items}｜用户：${userHead}｜助手：${assistantHead}`
}

/** 取段内某标题行的正文（`prefix` 如 `## [任务]`；缺失 ⇒ 空串）。 */
function firstSectionTextOf(text, prefix) {
  const source = typeof text === 'string' ? text : ''
  for (const line of source.split('\n')) {
    if (line.startsWith(prefix)) {
      const rest = line.slice(prefix.length).trim()
      if (rest !== '') return rest
    }
  }
  return ''
}

// ---------------------------------------------------------------------------
// ② A 档内容识别（审阅 4-②）：exports[] 优先 / 轮头 files[] 回退 / 其余仅来源标注
// ---------------------------------------------------------------------------

const ARCHIVE_TIER = 'a'

/**
 * 归一任务的 files/exports 指针行（兼容字符串 / `{path,tier}`；保留声明顺序）。
 *
 * 定稿（环1 审阅 followup）：`files[]` 必须按 `tier` 过滤——
 *  - 字符串指针（历史形状，无档位信息）⇒ 按 A 档指针处理（兼容 v1；盘上对象形已带 tier）；
 *  - 对象 `tier==='a'` ⇒ A 档；`tier==='full'` / 其它 / **缺 tier（未知）** ⇒ 非 A 档，
 * 调用方（`resolveArchiveFilesOf`）必须**排除正文并留可见 warning/annotation**（⛔ 静默混入全量档）。
 */
function filePointersOf(task) {
  const rows = []
  const push = (raw, kind) => {
    if (typeof raw === 'string') {
      const path = normalizeRefText(raw)
      if (path !== '') rows.push({ path, tier: ARCHIVE_TIER, kind })
      return
    }
    if (!isObject(raw)) return
    const path = normalizeRefText(raw.path)
    if (path === '') return
    const tierText = textOf(raw.tier).toLowerCase()
    const tier = tierText === ARCHIVE_TIER ? ARCHIVE_TIER : (tierText === '' ? 'unknown' : tierText)
    rows.push({ path, tier, kind })
  }
  for (const raw of asArray(task?.files)) push(raw, 'files')
  for (const raw of asArray(task?.exports)) push(raw, 'exports')
  return rows
}

/** 去重指针（按归一路径 + tier；保留首次出现顺序）。 */
function uniquePointersOf(pointers) {
  const out = []
  const seen = new Set()
  for (const row of pointers) {
    const key = `${row.tier}\u0000${row.path}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(row)
  }
  return out
}

// ---------------------------------------------------------------------------
// ②b item A 档「[轮次区间] 正文单源」切片（2026-12-07 ctx 全文注入修复 / R1 方案）
//
// 背景：item 级 A 档指针文件（如 `S-63f44fe57e/A1.md`）**不含正文**，只写
// `## [轮次区间]` 表 + `> 正文：_scope.full-A.md` 指针；旧逻辑只认 `# 轮 N` 头 ⇒ 块头「全文 轮（无）」。
// 口径（授权文档 §三/§四；R1 报告 §4）：识别「非 legacy 区间表 + 指针=本 scope full-A」⇒ 按
// `sessionId#roundNo` 从 full-A 切片；⛔ 复制 context-export 解析/切片逻辑（只 import 复用）；
// 不可得轮（log-missing/unattributed/…）只进摘要标记（⛔ 编造正文）；旧形态/表缺失 ⇒ 维持现有行为。
// ---------------------------------------------------------------------------

/** item 指针路径 → scopeId（严格匹配 `<context>/<scopeId>/_scope.full-A.md`；否则 ''）。 */
const FULL_A_POINTER_RE = /^\.superagent\/context\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/_scope\.full-A\.md$/

/**
 * 识别 item A 档文件的「[轮次区间] 正文单源」表（新形态；⛔ 旧形态全文轮头/full-A 自身）。
 *
 * 仅当「`found===true` + `legacy===false` + 有 `> 正文：` 指针 + scopeId 可得 + 指针=本 scope
 * full-A 路径」才 `sliceable:true`；其余情形返回 `sliceable:false`（调用方维持现有行为），
 * 可带可见 warning（⛔ 猜路径/⛔ 编造）。
 *
 * @param {{row?:object, text:string}} [input]
 * @returns {{sliceable:boolean, scopeId:string, refs:object[], pointer:object|null, warning:string}}
 */
function itemFullASlicePlanOf(input) {
  const i = isObject(input) ? input : {}
  const parsed = parseItemIntervalRefsOf(i.text)
  // 旧形态（legacy:true，含 full-A 自身）已由 `# 轮 N` 轮头注入：⛔ 再切一次（避免重复/覆盖）。
  if (parsed.found !== true || parsed.legacy === true) {
    return { sliceable: false, scopeId: '', refs: [], pointer: null, warning: '' }
  }
  const pointerPath = normalizeRefText(parsed.pointer?.path)
  if (pointerPath === '') {
    return { sliceable: false, scopeId: '', refs: [], pointer: parsed.pointer ?? null, warning: 'full-a-pointer-missing: 区间表缺少 `> 正文：` 指针 ⇒ 维持现有行为（⛔ 猜路径）' }
  }
  let scopeId = textOf(i.row?.scopeId)
  if (scopeId === '') {
    const matched = FULL_A_POINTER_RE.exec(pointerPath)
    if (matched !== null) scopeId = matched[1]
  }
  if (scopeId === '') {
    return { sliceable: false, scopeId: '', refs: [], pointer: parsed.pointer ?? null, warning: `full-a-scope-unknown: ${pointerPath}（映射行无 scopeId 且指针无法推导）⇒ 维持现有行为` }
  }
  const expected = normalizeRefText(scopeFullContextRelPathOf(scopeId))
  if (expected === '' || pointerPath !== expected) {
    return { sliceable: false, scopeId, refs: [], pointer: parsed.pointer ?? null, warning: `full-a-pointer-mismatch: ${pointerPath}（期望 ${expected || `scope ${scopeId} 的 _scope.full-A.md`}）⇒ 维持现有行为（⛔ 猜路径）` }
  }
  return { sliceable: true, scopeId, refs: asArray(parsed.refs), pointer: parsed.pointer ?? null, warning: '' }
}

/** 「轮不可得」摘要条目（进摘要段；⛔ 全文候选）。可用性以 full-A 头索引 status 为准。 */
function stuckEntryOf(ref, status, header) {
  const seqMin = Number.isFinite(header?.seqMin) ? header.seqMin : (Number.isFinite(ref?.seqMin) ? ref.seqMin : null)
  const seqMax = Number.isFinite(header?.seqMax) ? header.seqMax : (Number.isFinite(ref?.seqMax) ? ref.seqMax : null)
  return {
    round: Number.isInteger(ref?.roundNo) ? ref.roundNo : 0,
    sessionId: textOf(ref?.sessionId),
    seqMin,
    seqMax,
    items: null,
    bytes: 0,
    text: '',
    headerLine: '',
    status: textOf(status) || 'unattributed',
  }
}

/**
 * 解析任务的 A 档正文文件（只读；永不抛）。
 *
 * 顺序（审阅 4-②）：① v2 优先 `exports[]` 中 `tier==='a'` 的可读产物；② 不可用 ⇒ 回退 `files[]` 中
 * 「正文含 `^# 轮 \d+` 头」项（记 warning 说明来源）；③ 其余指针只作来源标注（不注入正文）；
 * 伪路径/读失败 ⇒ 可见 warning + annotation（⛔ 静默跳过）。
 *
 * @param {{workspace:string, task:object}} input
 * @returns {Promise<{ok:boolean, reason?:string, message?:string, archives:object[], annotations:object[], warnings:string[], sourceKind:string|null}>}
 */
async function resolveArchiveFilesOf(input) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const pointers = uniquePointersOf(filePointersOf(i.task))
  // mapping 行的 scopeId（指针行本身不带；用于校验 item 指针 = 本 scope full-A 路径）。
  const taskScopeId = textOf(i.task?.scopeId)
  const exportsRows = pointers.filter((row) => row.kind === 'exports' && row.tier === ARCHIVE_TIER)
  const filesRows = pointers.filter((row) => row.kind === 'files' && row.tier === ARCHIVE_TIER)
  const excludedFilesRows = pointers.filter((row) => row.kind === 'files' && row.tier !== ARCHIVE_TIER)
  const annotations = []
  const warnings = []
  // （环1 审阅 followup）：非 A 档 files[] 一律排除正文，且**可见**（warning + annotation，⛔ 静默混入全量档）。
  for (const row of excludedFilesRows) {
    const tierLabel = (textOf(row.tier) || 'unknown').slice(0, 40)
    annotations.push({ path: row.path, status: 'tier-excluded', reason: `tier=${tierLabel}：仅 A 档可注入正文，已排除（F-1 口径）` })
    warnings.push(`files-tier-excluded: ${row.path}（tier=${tierLabel}；⛔ 非 A 档不注入正文，仅作来源标注）`)
  }

  /** 读一组候选并分类（A 档 = 可读且含真轮头；item 区间表指针 ⇒ 追加 full-A 切片轮段）。 */
  const classify = async (rows) => {
    const archives = []
    // 同一 `resolveArchiveFilesOf` 调用内按 scopeId 缓存 full-A 索引（避免同批多任务重复读 334KB+）。
    const indexCache = new Map()
    const fullAIndexOf = (scopeId) => {
      if (!indexCache.has(scopeId)) indexCache.set(scopeId, readScopeFullContextIndexOf({ workspace, scopeId }))
      return indexCache.get(scopeId)
    }
    for (const row of rows) {
      const absolutePath = absolutePathOf(workspace, row.path)
      if (absolutePath === '') {
        annotations.push({ path: row.path, status: 'file-missing', reason: '缺少 workspace，无法解析相对路径' })
        warnings.push(`file-missing: ${row.path}（缺少 workspace，无法解析相对路径）`)
        continue
      }
      const read = await readTextFileAt(absolutePath)
      if (read.ok !== true) {
        annotations.push({ path: row.path, status: read.code, reason: read.message })
        warnings.push(`${read.code}: ${row.path}（${read.message}）`)
        continue
      }
      const segments = splitRoundSegmentsOf(read.text)
      // 指针行不带 scopeId：以 mapping 行 scopeId 为提示（缺失才由指针路径严格推导）。
      const plan = itemFullASlicePlanOf({ row: { ...row, scopeId: taskScopeId }, text: read.text })
      if (textOf(plan.warning) !== '') warnings.push(plan.warning)
      const hasLocalSegments = segments.length > 0
      if (!hasLocalSegments && plan.sliceable !== true) {
        annotations.push({ path: row.path, status: 'not-a-tier', reason: '正文无 `# 轮 N` 头，仅作来源标注' })
        continue
      }
      const itemArchive = { path: row.path, absolutePath, bytes: byteLengthOf(read.text), segments }
      if (plan.sliceable !== true) {
        archives.push(itemArchive)
        continue
      }
      const index = fullAIndexOf(plan.scopeId)
      if (!isObject(index) || index.ok !== true) {
        warnings.push(`full-a-missing: scope ${plan.scopeId}（${textOf(index?.code) || 'scope/full-ctx-missing'}）⇒ 维持现有行为（⛔ 编造正文）`)
        archives.push(itemArchive)
        continue
      }
      const headerByKey = new Map()
      for (const ref of asArray(index.headerRefs)) headerByKey.set(`${textOf(ref.sessionId)}#${ref.roundNo}`, ref)
      const localRounds = new Set(segments.map((segment) => segment.round))
      const sliceSegments = []
      const stuckSegments = []
      for (const ref of plan.refs) {
        const key = `${textOf(ref.sessionId)}#${ref.roundNo}`
        if (textOf(ref.sessionId) === '') {
          stuckSegments.push(stuckEntryOf(ref, textOf(ref.status) || 'unattributed', null))
          continue
        }
        if (localRounds.has(ref.roundNo)) {
          warnings.push(`full-a-round-overlap: ${key}（item 内已有同号轮段，按 item 原文；⛔ 重复注入）`)
          continue
        }
        const header = headerByKey.get(key)
        const status = textOf(header?.status) || textOf(ref.status) || 'ok'
        if (status !== 'ok') {
          stuckSegments.push(stuckEntryOf(ref, status, header))
          continue
        }
        const sliced = sliceRoundsOf(index, [ref])
        if (asArray(sliced.missing).length > 0) {
          stuckSegments.push(stuckEntryOf(ref, 'full-index-missing', header))
          continue
        }
        const roundText = textOf(sliced.text)
        const headerLine = roundText.split('\n')[0] || ''
        const meta = parseRoundHeaderOf(headerLine)
        sliceSegments.push({
          round: ref.roundNo,
          sessionId: textOf(ref.sessionId),
          status: 'ok',
          seqMin: Number.isFinite(header?.seqMin) ? header.seqMin : ref.seqMin,
          seqMax: Number.isFinite(header?.seqMax) ? header.seqMax : ref.seqMax,
          items: meta.items,
          bytes: byteLengthOf(roundText),
          text: roundText,
          headerLine,
        })
        if (header !== undefined && (header.seqMin !== ref.seqMin || header.seqMax !== ref.seqMax)) {
          warnings.push(`full-a-seq-mismatch: ${key}（item 表 ${ref.seqMin}–${ref.seqMax} / full-A ${header.seqMin}–${header.seqMax}；按会话#轮匹配，seq 仅标注）`)
        }
      }
      if (stuckSegments.length > 0) itemArchive.stuckSegments = stuckSegments
      if (hasLocalSegments) archives.push(itemArchive)
      if (sliceSegments.length > 0) {
        const fullARel = scopeFullContextRelPathOf(plan.scopeId)
        archives.push({
          path: fullARel,
          absolutePath: absolutePathOf(workspace, fullARel),
          bytes: Number.isFinite(index.bytes) ? index.bytes : 0,
          segments: sliceSegments,
          sliceSourceOf: row.path,
        })
      }
      if (!hasLocalSegments && sliceSegments.length === 0) {
        annotations.push({ path: row.path, status: 'not-a-tier', reason: '区间表无可切片正文（轮不可得），仅作来源标注' })
      }
    }
    return archives
  }

  // ① exports[]（导出器产物）优先
  if (exportsRows.length > 0) {
    const exported = await classify(exportsRows)
    if (exported.length > 0) {
      for (const row of pointers) {
        if (row.kind === 'files') annotations.push({ path: row.path, status: 'source-only', reason: 'exports[] A 档产物优先，files[] 仅作来源标注' })
      }
      return { ok: true, archives: exported, annotations: sortAnnotations(annotations), warnings, sourceKind: 'exports' }
    }
    warnings.push(`exports-not-a-tier: exports[] 无可用 A 档产物（${exportsRows.length} 项），回退 files[] 轮头识别`)
  }

  // ② files[] 轮头识别（v2 exports 缺失/不可用回退；v1 无 exports 概念 ⇒ 唯一来源；：仅 tier==='a'）
  if (filesRows.length === 0) {
    if (excludedFilesRows.length > 0) {
      warnings.push(`task-no-tier-a: files[] 中无 A 档（tier==='a'）正文指针；${excludedFilesRows.length} 项非 A 档已排除（⛔ 不注入正文）`)
      return { ok: false, reason: 'task-no-tier-a', message: `files[] 中无 A 档正文指针（共 ${excludedFilesRows.length} 项非 A 档已排除；⛔ 全量档不混入 A 档）`, archives: [], annotations: sortAnnotations(annotations), warnings, sourceKind: null }
    }
    return { ok: false, reason: 'task-no-archive', message: '任务既无 exports[] A 档产物、也无 files[] 指针', archives: [], annotations: sortAnnotations(annotations), warnings, sourceKind: null }
  }
  const fromFiles = await classify(filesRows)
  if (fromFiles.length === 0) {
    const failReason = annotations.some((row) => row.status === 'file-missing')
      ? 'file-missing'
      : annotations.some((row) => row.status === 'read-failed') ? 'read-failed' : 'task-no-archive'
    warnings.push(`${failReason}: files[] 中无可读的 A 档正文（轮头识别失败；伪路径/读失败已在上方逐条列出）`)
    return { ok: false, reason: failReason, message: `files[] 中无可读的 A 档正文（共 ${filesRows.length} 项指针）`, archives: [], annotations: sortAnnotations(annotations), warnings, sourceKind: null }
  }
  if (exportsRows.length > 0) warnings.push('exports-unavailable-fallback-files: exports[] 不可用，已回退 files[] 轮头识别（来源=人工维护指针）')
  else warnings.push('files-round-header-fallback: 无 exports[] A 档产物，改用 files[] 中「# 轮 N」头的正文（v1/v2 双形状兼容；来源=人工维护指针 files[]；其余 files[] 仅作来源标注）')
  return { ok: true, archives: fromFiles, annotations: sortAnnotations(annotations), warnings, sourceKind: 'files-fallback' }
}

/** 来源标注稳定排序（路径 + 状态）。 */
function sortAnnotations(annotations) {
  return [...annotations].sort((a, b) => a.path.localeCompare(b.path) || a.status.localeCompare(b.status))
}

// ---------------------------------------------------------------------------
// ③ 预算填充 + 机械摘要（Q23：从后往前读满预算，剩余读摘要）
// ---------------------------------------------------------------------------

/** 预算解析（`budgetTokens` 显式优先；非法 ⇒ `{ok:false}`；否则 `budgetTokens ?? face/role 默认`）。 */
function budgetOf(input, role) {
  const i = isObject(input) ? input : {}
  const raw = i.budgetTokens
  if (raw !== undefined) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return { ok: true, tokens: Math.floor(raw) }
    if (typeof raw === 'string' && /^\d+$/.test(raw.trim()) && Number(raw.trim()) > 0) return { ok: true, tokens: Number(raw.trim()) }
    return { ok: false, reason: 'budget-invalid', message: `budgetTokens 非法（${String(raw)}）；允许正数 tokens（预算常量 ${JSON.stringify(CTX_INJECT_BUDGET_TOKENS)}）` }
  }
  const effectiveRole = i.face === undefined ? role : normalizeRoleOf(i.face)
  return { ok: true, tokens: CTX_INJECT_BUDGET_TOKENS[effectiveRole] }
}

/** 注入块文本（确定性：同输入同字节；无时间戳）。 */
function assembleInjectionBlock(ctx) {
  const lines = []
  const includedRounds = ctx.included.map((row) => row.round).filter((round) => round !== 0).sort((a, b) => a - b)
  const digestRounds = ctx.digest.map((row) => row.round).filter((round) => round !== 0).sort((a, b) => a - b)
  const specIncluded = ctx.included.some((row) => row.round === 0)
  const specDigest = ctx.digest.some((row) => row.round === 0)
  const specText = specIncluded ? '轮 0 task-spec 正文（固定优先）' : (specDigest ? '轮 0 task-spec 正文**已进摘要**（预算不足）' : '（无 task-spec 正文段）')
  // C-20261205-192 R1：首行＝统一 inject 信封（`[代码自动注入] [fw-superagent|ctx-inject] …｜ptr=…`）；
  // 摘要仍是原首行（保留全部字段：task/链/档/收件方/预算）；ptr=映射表真实路径。
  // 块后续行（覆盖/档案来源/正文/摘要段）**逐字不动**；预算复算（buildTaskCtxInjection 的字节二分）自然吸收新增字节。
  lines.push(`${CTX_INJECT_PREFIX} [fw-superagent|ctx-inject] 【任务 ctx 注入｜task=${ctx.taskKey}｜链 ${ctx.chainId === '' ? '（建链时注入）' : ctx.chainId}｜档 A｜收件方=${ctx.role === 'lead' ? '秘书' : ctx.role}｜预算 ${ctx.budgetTokens} tokens（${ctx.budgetBytes}B）】｜ptr=${SUPERAGENT_DIR}/context-tasks.json`)
  lines.push(`- 覆盖：全文 轮 ${rangesOf(includedRounds) === '' ? '（无）' : rangesOf(includedRounds)}（${ctx.included.length}/${ctx.totalRounds} 轮，最新优先）；摘要（非逐字） 轮 ${digestRounds.length === 0 ? '（无）' : rangesOf(digestRounds)}；task-spec：${specText}`)
  lines.push(`- 档案来源：${ctx.sourceKind === 'exports' ? 'mapping exports[]（导出器 A 档产物）' : 'mapping files[] 轮头识别（v1/v2 双形状兼容）'}；A 档正文：${ctx.archives.map((row) => row.path).join('、')}`)
  if (ctx.annotations.length > 0) {
    lines.push(`- 来源标注（不注入正文）：${ctx.annotations.map((row) => (row.status === 'source-only' ? row.path : `${row.path}（${row.status}）`)).join('、')}`)
  }
  lines.push(`- 读取口径：Q23 从后往前读满预算（秘书 150K / 总管 400K tokens）；已注入为 A 档原文逐字；未注入的更早轮＝代码机械摘要（⛔ 不可当逐字依据；规则 ${CTX_INJECT_RULE}）`)
  lines.push(`- 原文回捞：${ctx.archives.map((row) => `${row.path}#轮 N`).join('、')}（+ 会话日志 seq 区间）`)
  lines.push('—— 以下为注入内容（A 档原文，逐字；最新轮在前）——')
  if (ctx.included.length === 0) lines.push('（无：预算内未能注入整轮原文，全部轮次进入机械摘要）')
  for (const entry of ctx.included) {
    lines.push('')
    lines.push(entry.text)
  }
  if (ctx.digest.length > 0) {
    lines.push('')
    lines.push('—— 以下为摘要（非逐字）——')
    lines.push(`【摘要·非逐字｜来源 ${digestSourceTextOf(ctx.digest)}｜规则 ${CTX_INJECT_RULE}】`)
    for (const entry of ctx.digest) lines.push(entry.digestLine)
  }
  return `${lines.join('\n')}\n`
}

/** 摘要块来源标注：按文件分组 → `path#轮 区间`。 */
function digestSourceTextOf(digestEntries) {
  const order = []
  const byPath = new Map()
  for (const entry of digestEntries) {
    if (!byPath.has(entry.path)) {
      byPath.set(entry.path, [])
      order.push(entry.path)
    }
    byPath.get(entry.path).push(entry.round)
  }
  return order.map((path) => `${path}#轮 ${rangesOf(byPath.get(path))}`).join('、')
}

/** 按文件分组输出（rounds 升序；bytes=原始整轮字节之和）。 */
function groupEntriesOf(entries) {
  const order = []
  const byPath = new Map()
  for (const entry of entries) {
    if (!byPath.has(entry.path)) {
      byPath.set(entry.path, { path: entry.path, rounds: [], bytes: 0 })
      order.push(entry.path)
    }
    const group = byPath.get(entry.path)
    group.rounds.push(entry.round)
    group.bytes += entry.bytes
  }
  return order.map((path) => {
    const group = byPath.get(path)
    group.rounds.sort((a, b) => a - b)
    return group
  })
}

/** skip 结果（一整块 fail-soft 提示 + 明细；确定性；不抛）。 */
function skippedResultOf({ reason, role, budgetTokens, budgetBytes, warnings, annotations, message, taskKey, chainId }) {
  const lines = [skippedNoteOf(reason)]
  const details = []
  if (textOf(message) !== '') details.push(textOf(message))
  for (const warning of asArray(warnings)) if (textOf(warning) !== '' && !details.includes(warning)) details.push(warning)
  for (const row of asArray(annotations)) details.push(`来源标注：${row.path}（${row.status}${textOf(row.reason) === '' ? '' : `：${row.reason}`}）`)
  for (const detail of details) lines.push(`- ${detail}`)
  const content = `${lines.join('\n')}\n`
  const bytes = byteLengthOf(content)
  return {
    ok: true,
    mode: 'skipped',
    reason,
    role,
    taskKey: taskKey ?? '',
    ...(chainId === undefined ? {} : { chainId }),
    budgetTokens,
    budgetBytes,
    bytes,
    estTokens: estimateTokens(bytes),
    content,
    sha256: sha256Of(content),
    included: [],
    digest: [],
    annotations: asArray(annotations),
    warnings: [...new Set(asArray(warnings))],
  }
}

/**
 * 构造任务 ctx 注入块（纯逻辑 + 只读；确定性、永不抛）。
 *
 * 读取顺序（审阅 4-③）：跨文件按**解析出的轮号全局倒序**（最新轮先；文件声明顺序仅 tie-break；
 * 无轮头文件单列、不进正文）；从新到旧填满预算；放不下的轮进机械摘要（每轮一行，标来源/区间/非逐字）。
 *
 * @param {{workspace?:string, mapping?:object, task?:object|string, role?:'lead'|'manager', face?:string,
 *   budgetTokens?:number, chainId?:string}} [input]
 * @returns {Promise<{ok:true, mode:'full'|'digest'|'skipped', role:string, taskKey:string, chainId?:string,
 *   budgetTokens:number, budgetBytes:number, bytes:number, estTokens:number, content:string, sha256:string,
 *   included:Array<{path:string,rounds:number[],bytes:number}>, digest:Array<{path:string,rounds:number[],bytes:number}>,
 *   annotations:object[], warnings:string[], reason?:string, sourceKind?:string}>}
 */
export async function buildTaskCtxInjection(input = {}) {
  const i = isObject(input) ? input : {}
  const role = normalizeRoleOf(i.role ?? i.face)
  const budget = budgetOf(i, role)
  if (budget.ok !== true) {
    return skippedResultOf({
      reason: 'budget-invalid',
      role,
      budgetTokens: 0,
      budgetBytes: 0,
      warnings: [budget.message],
      annotations: [],
      message: budget.message,
    })
  }
  const budgetTokens = budget.tokens
  const budgetBytes = Math.floor(budgetTokens * BYTES_PER_TOKEN)
  const chainId = textOf(i.chainId)

  // 任务解析（显式行对象优先；否则走 resolveContextTaskOf）
  const resolved = await resolveBuildTaskOf(i)
  if (resolved.ok !== true) {
    return skippedResultOf({
      reason: resolved.code,
      role,
      budgetTokens,
      budgetBytes,
      warnings: [`${resolved.code}: ${resolved.message}`],
      annotations: [],
      message: resolved.message,
    })
  }
  const row = resolved.row
  const taskKey = textOf(row.key) === '' ? 'unknown' : textOf(row.key)

  // A 档正文 + 来源标注
  const archive = await resolveArchiveFilesOf({ workspace: textOf(i.workspace), task: row })
  if (archive.ok !== true) {
    return skippedResultOf({
      reason: archive.reason,
      role,
      budgetTokens,
      budgetBytes,
      warnings: archive.warnings,
      annotations: archive.annotations,
      message: archive.message,
      taskKey,
      chainId,
    })
  }

  // 跨文件全局轮序 + 重复轮去重（文件声明顺序仅 tie-break）
  const entries = []
  const seenRounds = new Map()
  const warnings = [...archive.warnings]
  // 跨会话同号轮（full-A 支持 `sessionId#roundNo` 维度）：去重键带会话；无会话（旧形态/轮 0）沿用裸轮号。
  const roundDedupKeyOf = (round, sessionId) => (textOf(sessionId) === '' ? `#${round}` : `${textOf(sessionId)}#${round}`)
  for (let fileIndex = 0; fileIndex < archive.archives.length; fileIndex++) {
    const file = archive.archives[fileIndex]
    for (const segment of file.segments) {
      const dedupKey = roundDedupKeyOf(segment.round, segment.sessionId)
      const existing = seenRounds.get(dedupKey)
      if (existing !== undefined) {
        warnings.push(`duplicate-round: 轮 ${segment.round} 同时出现在 ${existing.path} 与 ${file.path}（跨文件共享轮）；按文件声明顺序保留前者，⛔ 不重复注入`)
        continue
      }
      seenRounds.set(dedupKey, file)
      entries.push({
        path: file.path,
        fileIndex,
        round: segment.round,
        sessionId: textOf(segment.sessionId),
        status: textOf(segment.status) || 'ok',
        seqMin: segment.seqMin,
        seqMax: segment.seqMax,
        items: segment.items,
        text: segment.text,
        bytes: segment.bytes,
        digestLine: digestLineOf(segment),
      })
    }
  }
  // item 区间表「轮不可得」（full-A 头索引 status ≠ ok：log-missing/unattributed/ambiguous/budget-trim/…）：
  // **只进摘要标记**，⛔ 全文候选（⛔ 编造正文、⛔ 把 marker 冒充逐字）。
  const stuckEntries = []
  for (let fileIndex = 0; fileIndex < archive.archives.length; fileIndex++) {
    const file = archive.archives[fileIndex]
    for (const stuck of asArray(file.stuckSegments)) {
      const dedupKey = roundDedupKeyOf(stuck.round, stuck.sessionId)
      if (seenRounds.has(dedupKey)) {
        warnings.push(`full-a-stuck-overlap: 轮 ${stuck.round}（${textOf(stuck.status)}）与已注入轮同号；按已注入正文，⛔ 重复标记`)
        continue
      }
      seenRounds.set(dedupKey, file)
      stuckEntries.push({
        path: file.path,
        fileIndex,
        round: stuck.round,
        sessionId: textOf(stuck.sessionId),
        status: textOf(stuck.status) || 'unattributed',
        seqMin: stuck.seqMin,
        seqMax: stuck.seqMax,
        items: null,
        text: '',
        bytes: 0,
        digestLine: digestLineOf(stuck),
      })
    }
  }
  stuckEntries.sort((a, b) => b.round - a.round || a.fileIndex - b.fileIndex)
  // 2026-12-02（授权范围「ctx 正文落盘（与轮次解耦）」补漏④）：**task-spec 段（`轮 0`）固定最高优先**。
  // 口径：`轮 0`＝任务本体正文（⛔ 对话轮；由 `renderContextTaskMarkdown` 的 `# 轮 0（task-spec，无轮次正文）`
  // 生成），必须**先占预算**——否则紧预算时按「轮号从新到旧」第一个被丢，降级成「用户：（无）｜助手：（无）」
  // 摘要 ⇒ 「生成了但注入不到」。
  // **只改排序/优先级**：⛔ 不改预算二分算法、⛔ 不改摘要器结构（`round===0` 在下面两处二分里单独记账）。
  const isTaskSpecEntryOf = (row) => row.round === 0
  const taskSpecEntries = entries.filter(isTaskSpecEntryOf)
  // 对话轮：既有口径不变（轮号从新到旧；同轮按文件声明序）。
  const roundEntries = entries.filter((row) => !isTaskSpecEntryOf(row))
  roundEntries.sort((a, b) => b.round - a.round || a.fileIndex - b.fileIndex)
  // `entries` 供二分/摘要复用：task-spec 恒在最前 ⇒ 二分「包含前 k 项」天然优先保留它。
  entries.length = 0
  entries.push(...taskSpecEntries, ...roundEntries)

  // 定稿（环1 审阅 followup）：**先按轮号从新到旧填全文轮次，再对未入内容生成摘要**。
  //  - 预算判定＝对「全文块 + 摘要块」整块精确复算（bytes ≤ budgetBytes，⛔ 预算越界）；
  //  - 用单调性（加入一轮全文必然大于移除该轮摘要行）二分「最多可全量注入的轮数」⇒ O(n log n)，
  // 替换旧实现「逐候选整块重算并把摘要行计入放得下判定」的 O(n²)（大轮次边角 included=0/摘要吞掉全文）。
  const base = {
    taskKey,
    chainId,
    role,
    budgetTokens,
    budgetBytes,
    archives: archive.archives,
    annotations: archive.annotations,
    sourceKind: archive.sourceKind,
    totalRounds: entries.length + stuckEntries.length,
  }
  const composeTrialOf = (includedCount) => {
    const trialIncluded = entries.slice(0, includedCount)
    const trialIncludedSet = new Set(trialIncluded)
    const restDigest = entries.filter((row) => !trialIncludedSet.has(row))
    // 「轮不可得」标记恒进摘要（⛔ 全文候选）；有 stuck 时按轮号倒序稳定排序（无 stuck ⇒ 逐字沿用旧顺序）。
    const trialDigest = stuckEntries.length === 0
      ? restDigest
      : [...restDigest, ...stuckEntries].sort((a, b) => b.round - a.round || a.fileIndex - b.fileIndex)
    return { included: trialIncluded, digest: trialDigest, content: assembleInjectionBlock({ ...base, included: trialIncluded, digest: trialDigest }) }
  }
  let trial = composeTrialOf(entries.length)
  if (byteLengthOf(trial.content) > budgetBytes) {
    // 全量超预算 ⇒ 二分最大全文轮数 k（0..n-1；n 已判超预算）；再向前线性补验（极小轮保证单调）
    let bestCount = -1
    let bestTrial
    let lo = 0
    let hi = entries.length - 1
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2)
      const probe = composeTrialOf(mid)
      if (byteLengthOf(probe.content) <= budgetBytes) {
        bestCount = mid
        bestTrial = probe
        lo = mid + 1
      } else {
        hi = mid - 1
      }
    }
    if (bestCount >= 0) {
      let k = bestCount
      for (let next = k + 1; next < entries.length; next++) {
        const probe = composeTrialOf(next)
        if (byteLengthOf(probe.content) > budgetBytes) break
        k = next
        bestTrial = probe
      }
      trial = bestTrial
    } else {
      // 极端：连「块头 + 全量摘要」都超预算（摘要行本身已超预算）⇒ **优先保证最新轮全文**（定稿：
      // 先按轮号从新到旧填全文、再对未入内容生成摘要）：先按全文单独填满（给摘要段留一个有界 reserve），
      // 再对未入轮生成摘要、超预算从最旧摘要行起截断（可见 `digest-truncated` warning，⛔ 静默）。
      const digestReserve = Math.min(8192, Math.max(2048, Math.floor(budgetBytes / 10)))
      const availableForFull = Math.max(0, budgetBytes - digestReserve)
      const composeFullOnlyOf = (includedCount) => assembleInjectionBlock({
        ...base,
        included: entries.slice(0, includedCount),
        digest: [],
      })
      let fullBest = -1
      let fullLo = 0
      let fullHi = entries.length - 1
      while (fullLo <= fullHi) {
        const mid = Math.floor((fullLo + fullHi) / 2)
        if (byteLengthOf(composeFullOnlyOf(mid)) <= availableForFull) {
          fullBest = mid
          fullLo = mid + 1
        } else {
          fullHi = mid - 1
        }
      }
      let count = fullBest >= 0 ? fullBest : 0
      if (count === 0 && entries.length > 0 && byteLengthOf(composeFullOnlyOf(1)) <= budgetBytes) count = 1
      trial = composeTrialOf(count)
      // 注：count 保证「全文块 ≤ 预算」，未入轮摘要超预算由下方统一截断循环收敛（可见 warning）。
    }
  }
  let included = trial.included
  let digest = trial.digest
  let content = trial.content
  // 结构上界兜底（极端：连「块头+全量摘要」都超预算）⇒ 从最旧摘要行起截断（可见 warning，⛔ 静默）
  const droppedDigest = []
  while (byteLengthOf(content) > budgetBytes && digest.length > 0) {
    droppedDigest.push(digest[digest.length - 1])
    digest = digest.slice(0, -1)
    content = assembleInjectionBlock({ ...base, included, digest })
  }
  if (droppedDigest.length > 0) {
    warnings.push(`digest-truncated: 摘要行超出预算，已截断最旧 ${droppedDigest.length} 轮摘要（轮 ${rangesOf(droppedDigest.map((row) => row.round))}）；⛔ 预算不越界，原文可回捞`)
  }
  // 预算过小（连块头都放不下）⇒ fail-soft skipped
  if (byteLengthOf(content) > budgetBytes) {
    return skippedResultOf({
      reason: 'budget-too-small',
      role,
      budgetTokens,
      budgetBytes,
      warnings: [...warnings, `budget-too-small: 预算 ${budgetTokens} tokens（${budgetBytes}B）小于注入块头所需字节`],
      annotations: archive.annotations,
      message: `预算 ${budgetTokens} tokens（${budgetBytes}B）不足块头/摘要最小体积`,
      taskKey,
      chainId,
    })
  }

  const bytes = byteLengthOf(content)
  return {
    ok: true,
    mode: digest.length === 0 ? 'full' : 'digest',
    role,
    taskKey,
    ...(chainId === '' ? {} : { chainId }),
    budgetTokens,
    budgetBytes,
    bytes,
    estTokens: estimateTokens(bytes),
    content,
    sha256: sha256Of(content),
    included: groupEntriesOf(included),
    digest: groupEntriesOf(digest),
    annotations: archive.annotations,
    warnings: [...new Set(warnings)],
    sourceKind: archive.sourceKind,
  }
}

/** build 入口的任务解析（显式行对象 / 显式 key / refs；失败 ⇒ 结构化 code）。 */
async function resolveBuildTaskOf(input) {
  const i = isObject(input) ? input : {}
  const task = i.task
  if (typeof task === 'string' && textOf(task) !== '') {
    return resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, explicitKey: task })
  }
  if (isObject(task) && (Array.isArray(task.files) || Array.isArray(task.exports))) {
    return { ok: true, via: 'row', row: task }
  }
  if (isObject(task)) {
    const key = textOf(task.key) || textOf(task.taskKey) || textOf(task.address)
    if (key !== '') return resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, explicitKey: key })
    if (Array.isArray(task.refs) && task.refs.length > 0) return resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, refs: task.refs })
  }
  if (typeof i.taskKey === 'string' && textOf(i.taskKey) !== '') {
    return resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, explicitKey: textOf(i.taskKey) })
  }
  if (Array.isArray(i.refs) && i.refs.length > 0) {
    return resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, refs: i.refs })
  }
  // 统一寻址 fallback（重建注入块时把 scopeId/scopeItemKey/ringRefs 透传过来 ⇒ 与 prepare 同一寻址）
  if (textOf(i.scopeId) !== '') {
    return resolveContextTaskByPriorityOf({
      workspace: i.workspace,
      mapping: i.mapping,
      scopeId: i.scopeId,
      scopeItemKey: i.scopeItemKey,
      ringRefs: i.ringRefs,
      chainRefs: i.chainRefs,
      refs: i.refs,
    })
  }
  return { ok: false, code: 'task-unresolved', message: '缺少任务寻址：task（行对象/字符串 key）/taskKey/refs/scopeId+scopeItemKey 至少一项' }
}

// ---------------------------------------------------------------------------
// ④ 任务解析（T1 显式 key / T2 contextRefs 精确匹配 / T3 scopeId fallback）
// ---------------------------------------------------------------------------

/** 行内全部文件指针（files[] + exports[]；归一后）。 */
function rowFilePathsOf(row) {
  const paths = []
  for (const field of ['files', 'exports']) {
    for (const raw of asArray(row?.[field])) {
      const path = normalizeRefText(isObject(raw) ? raw.path : raw)
      if (path !== '') paths.push(path)
    }
  }
  return paths
}

/** 归一 refs 列表（保序去重；兼容字符串单值）。 */
function normalizeRefsOf(value) {
  const rows = typeof value === 'string' ? [value] : asArray(value)
  const out = []
  const seen = new Set()
  for (const raw of rows) {
    const text = normalizeRefText(raw)
    if (text === '' || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out
}

const resolveOkOf = (row, via, mapping, mappingPath, warnings) => ({
  ok: true,
  via,
  taskKey: textOf(row.key),
  address: textOf(row.address) || textOf(row.key),
  row,
  mapping,
  mappingPath,
  warnings,
})

/**
 * 解析任务（T1 显式 taskKey/v2 树地址 > T2 contextRefs 精确匹配 > T3 scopeId fallback）。
 *
 * - T1：`explicitKey`（旧 task key 兼容 + v2 树地址 `S-…[/C-…[/T-…]]`）⇒ `resolveContextTaskAddress`；
 * - T2：`refs` 与 mapping `files[]`/`exports[]` 的**归一精确匹配**；**仅唯一命中才自动采用**，
 * 多命中 ⇒ fail-soft 要求显式 key（⛔ 代码不猜）；无命中 ⇒ 回落 T3；
 * - T3：`scopeId`（+可选 `scopeItemKey`/chainId/ticketId）唯一任务 fallback（建链/绑链/环场景可用；
 *   传 `scopeItemKey` 时按 item 精确过滤，⛔ 退回按 chainId 猜 item）。
 *
 * @param {{workspace?:string, mapping?:object, refs?:string[]|string, explicitKey?:string, taskKey?:string,
 *   address?:string, scopeId?:string, scopeItemKey?:string, chainId?:string, ticketId?:string}} [input]
 * @returns {Promise<{ok:true, via:'explicit'|'refs'|'scope', taskKey:string, address:string, row:object,
 *   mapping:object, mappingPath:string, warnings:string[]} |
 *   {ok:false, code:'mapping-missing'|'mapping-invalid'|'task-unresolved', reason?:string,
 *   message:string, candidates?:string[], mapping?:object, mappingPath?:string, warnings?:string[]}>}
 */
export async function resolveContextTaskOf(input = {}) {
  const i = isObject(input) ? input : {}
  const warnings = []
  let mapping = isObject(i.mapping) ? i.mapping : null
  let mappingPath = ''
  if (mapping === null) {
    const workspace = textOf(i.workspace)
    if (workspace === '') {
      return { ok: false, code: 'mapping-missing', reason: 'no-workspace', message: `缺少 workspace（或直接传 mapping）：无法加载 ${SUPERAGENT_DIR}/context-tasks.json` }
    }
    const loaded = loadContextMapping(workspace)
    if (loaded.ok !== true) {
      return {
        ok: false,
        code: loaded.code === 'mapping-invalid' ? 'mapping-invalid' : 'mapping-missing',
        reason: loaded.code,
        message: `映射表不可用（${loaded.code}）：${loaded.path ?? `${SUPERAGENT_DIR}/context-tasks.json`}（fail-soft：⛔ 不阻断建链/建票）`,
      }
    }
    mapping = loaded.mapping
    mappingPath = loaded.path ?? ''
  }
  const rows = flattenContextTasks(mapping)

  // T1 显式 taskKey / 树地址（最高优先）
  const explicit = textOf(i.explicitKey) || textOf(i.taskKey) || textOf(i.address)
  if (explicit !== '') {
    const resolved = resolveContextTaskAddress(mapping, explicit)
    if (resolved.ok === true) return resolveOkOf(resolved.row, 'explicit', mapping, mappingPath, warnings)
    const ambiguous = resolved.code === 'context/task-address-ambiguous'
    return {
      ok: false,
      code: 'task-unresolved',
      reason: ambiguous ? 'explicit-ambiguous' : 'explicit-not-found',
      message: `${textOf(resolved.message) === '' ? `显式地址 ${explicit} 解析失败` : resolved.message}（指针 ${SUPERAGENT_DIR}/context-tasks.json；fail-soft：⛔ 不阻断建链/建票）`,
      candidates: asArray(resolved.candidates),
      mapping,
      mappingPath,
      warnings,
    }
  }

  // T2 contextRefs ↔ files[]/exports[] 归一精确匹配（仅唯一命中才自动采用）
  const refs = normalizeRefsOf(i.refs)
  if (refs.length > 0) {
    const refSet = new Set(refs)
    const matched = rows.filter((row) => rowFilePathsOf(row).some((path) => refSet.has(path)))
    const byKey = new Map()
    for (const row of matched) if (textOf(row.key) !== '') byKey.set(row.key, row)
    const candidates = [...byKey.values()]
    if (candidates.length === 1) return resolveOkOf(candidates[0], 'refs', mapping, mappingPath, warnings)
    if (candidates.length > 1) {
      return {
        ok: false,
        code: 'task-unresolved',
        reason: 'refs-ambiguous',
        message: `contextRefs 命中 ${candidates.length} 个任务（${candidates.map((row) => textOf(row.address) || textOf(row.key)).join('、')}）⇒ 需要显式 contextTaskKey（v2 树地址 S-…/C-…/T-… 或旧 task key；⛔ 代码不猜）`,
        candidates: candidates.map((row) => textOf(row.address) || textOf(row.key)),
        mapping,
        mappingPath,
        warnings,
      }
    }
  }

  // T3 scopeId fallback（建链/建票/绑链场景均可传入；scopeItemKey 精确过滤到 scope item 行）
  const scopeId = textOf(i.scopeId)
  if (scopeId !== '') {
    const chainId = textOf(i.chainId)
    const ticketId = textOf(i.ticketId)
    const scopeItemKey = textOf(i.scopeItemKey)
    let scoped = rows.filter((row) => textOf(row.scopeId) === scopeId)
    if (scopeItemKey !== '') {
      // mapping 行（flattenContextTasks）带 `scopeItemKey`；旧映射行可能只有 key=`<scopeId>/<itemKey>` ⇒ 两者都认。
      scoped = scoped.filter((row) => textOf(row.scopeItemKey) === scopeItemKey || textOf(row.key) === `${scopeId}/${scopeItemKey}`)
    } else {
      if (chainId !== '') scoped = scoped.filter((row) => textOf(row.chainId) === chainId)
      if (ticketId !== '') scoped = scoped.filter((row) => textOf(row.ticketId) === ticketId)
    }
    const byKey = new Map()
    for (const row of scoped) if (textOf(row.key) !== '') byKey.set(row.key, row)
    const candidates = [...byKey.values()]
    if (candidates.length === 1) return resolveOkOf(candidates[0], 'scope', mapping, mappingPath, warnings)
    if (candidates.length > 1) {
      return {
        ok: false,
        code: 'task-unresolved',
        reason: 'scope-ambiguous',
        message: `scopeId ${scopeId} 下命中 ${candidates.length} 个任务（${candidates.map((row) => textOf(row.address) || textOf(row.key)).join('、')}）⇒ 需要显式 contextTaskKey / 更精确的树地址（⛔ 代码不猜）`,
        candidates: candidates.map((row) => textOf(row.address) || textOf(row.key)),
        mapping,
        mappingPath,
        warnings,
      }
    }
    return {
      ok: false,
      code: 'task-unresolved',
      reason: 'scope-not-found',
      message: `scopeId ${scopeId} 下没有可解析任务（映射表 ${SUPERAGENT_DIR}/context-tasks.json；fail-soft：⛔ 不阻断建链/建票）`,
      candidates: [],
      mapping,
      mappingPath,
      warnings,
    }
  }

  return {
    ok: false,
    code: 'task-unresolved',
    reason: 'no-addressing',
    message: '缺少寻址：需显式 contextTaskKey / contextRefs 精确匹配 / scopeId+scopeItemKey fallback 三选一（建链/绑链已传 scopeId/scopeItemKey ⇒ T3 可用；⛔ 代码不猜）',
    candidates: [],
    mapping,
    mappingPath,
    warnings,
  }
}

// ---------------------------------------------------------------------------
// ④b 统一寻址（A 环：①显式 key ②环票 refs ③scopeId+item ④链级 refs）
//
// 只做「按优先级串行调用既有 `resolveContextTaskOf`」的薄组合：⛔ 不复制匹配/归一/树地址逻辑；
// 每级「唯一命中才采用」，多义 ⇒ 立即返回结构化 reason（调用方可见 skip，⛔ 猜）；
// N2=A：③ 的 item 反查以 `chain.tasks[i].contextRefs`（经调用方作为 ringRefs 传入）为主，
// `bindChain(ringIndex)`（调用方作为 scopeItemKey 传入）仅缺失回退；两者都有 ⇒ tasks 赢 + warning。
// N1=甲：只注入 mapping exports/files 的 A 档轮档案；非 mapping 文档只给指针（可见 warning，⛔ 静默）。
// ---------------------------------------------------------------------------

/** 供优先寻址加载 mapping（已给 mapping 直接用；否则 loadContextMapping；失败结构化）。 */
async function priorityRowsOf(input) {
  const i = isObject(input) ? input : {}
  if (isObject(i.mapping)) return { ok: true, mapping: i.mapping, mappingPath: '', rows: flattenContextTasks(i.mapping) }
  const workspace = textOf(i.workspace)
  if (workspace === '') {
    return { ok: false, code: 'mapping-missing', reason: 'no-workspace', message: `缺少 workspace（或直接传 mapping）：无法加载 ${SUPERAGENT_DIR}/context-tasks.json` }
  }
  const loaded = loadContextMapping(workspace)
  if (loaded.ok !== true) {
    return {
      ok: false,
      code: loaded.code === 'mapping-invalid' ? 'mapping-invalid' : 'mapping-missing',
      reason: loaded.code,
      message: `映射表不可用（${loaded.code}）：${loaded.path ?? `${SUPERAGENT_DIR}/context-tasks.json`}（fail-soft：⛔ 不阻断建链/绑链）`,
    }
  }
  return { ok: true, mapping: loaded.mapping, mappingPath: loaded.path ?? '', rows: flattenContextTasks(loaded.mapping) }
}

/** refs 命中的 mapping 行 → scope itemKey 集合（用于 ③ tasks[i] 反查；⛔ 不按 chainId 猜）。 */
function itemKeysMatchedByRefsOf(rows, refs, scopeId) {
  const refSet = new Set(asArray(refs))
  if (refSet.size === 0) return []
  const out = []
  for (const row of asArray(rows)) {
    if (!rowFilePathsOf(row).some((path) => refSet.has(path))) continue
    const keyText = textOf(row.key)
    const itemKey = textOf(row.scopeItemKey)
      || (scopeId !== '' && keyText.startsWith(`${scopeId}/`) && !keyText.slice(scopeId.length + 1).includes('/') ? keyText.slice(scopeId.length + 1) : '')
    if (itemKey !== '' && !out.includes(itemKey)) out.push(itemKey)
  }
  return out
}

/** 命中结果附加 via/priority/addressing/warnings（additive；不改 resolveContextTaskOf 返回字段语义）。 */
function priorityResolvedOf(resolved, via, priority, addressing, warnings) {
  return {
    ...resolved,
    via,
    priority,
    ...(addressing === undefined ? {} : { addressing }),
    warnings: [...new Set([...asArray(resolved.warnings), ...asArray(warnings)])],
  }
}

/**
 * 统一寻址（永不抛；只读）。返回 `{ok:true, via, priority, addressing?, row, warnings, ...}` 或
 * `{ok:false, code, reason, message, candidates?, warnings, ...}`。
 *
 * 优先级：① `contextTaskKey`（权威；解析失败不回退猜测）→ ② `ringRefs`（缺失时用旧 `refs` 兼容）→
 * ③ `scopeId` + item（item 来源：ringRefs 命中 mapping > 显式 `scopeItemKey`/bindChain 回退）→
 * ④ `chainRefs`。同一优先级多候选 ⇒ 返回 `refs-ambiguous`/`scope-ambiguous`/`ring-item-ambiguous`，⛔ 降级猜。
 *
 * @param {{workspace?:string, mapping?:object, explicitKey?:string, contextTaskKey?:string, taskKey?:string,
 *   refs?:string[]|string, ringRefs?:string[]|string, chainRefs?:string[]|string,
 *   scopeId?:string, scopeItemKey?:string, chainId?:string, ringIndex?:number}} [input]
 * @returns {Promise<object>}
 */
export async function resolveContextTaskByPriorityOf(input = {}) {
  const i = isObject(input) ? input : {}
  const warnings = []
  const explicitKey = textOf(i.explicitKey) || textOf(i.contextTaskKey) || textOf(i.taskKey)
  // ① 显式 key / 树地址：权威；失败 ⇒ 直接 skip（⛔ 回退猜测，避免「写错 key 却注入了别的任务」）。
  if (explicitKey !== '') {
    const resolved = await resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, explicitKey })
    if (resolved.ok === true) return priorityResolvedOf(resolved, 'explicit', 1, undefined, warnings)
    // 兼容旧 reason 口径：显式失败在 prepare/build 里一律归 `code`（task-unresolved/mapping-missing/...），
    // 具体 `explicit-not-found`/`explicit-ambiguous` 保留在 message/candidates（⛔ 改 skip 可见语义）。
    return {
      ...resolved,
      reason: textOf(resolved.code) || textOf(resolved.reason),
      priority: 1,
      warnings: [...new Set([...asArray(resolved.warnings), ...warnings])],
    }
  }
  const scopeId = textOf(i.scopeId)
  const ringRefs = normalizeRefsOf(i.ringRefs)
  const chainRefs = normalizeRefsOf(i.chainRefs)
  const legacyRefs = normalizeRefsOf(i.refs)
  // ② 环票 refs（缺省用旧 refs 保持既有 T2 行为）
  const stage2Refs = ringRefs.length > 0 ? ringRefs : legacyRefs
  if (stage2Refs.length > 0) {
    const resolved = await resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, refs: stage2Refs })
    if (resolved.ok === true) {
      // N2/E1：② 命中后若同时存在 bindChain 目标（scopeItemKey）且 item 不同 ⇒ tasks 赢 + 可见 warning
      // （此处不能落到 ③ 再比较：② 已唯一命中即按优先级返回）。
      const matchedItem = textOf(resolved.row?.scopeItemKey)
      const boundItem = textOf(i.scopeItemKey)
      const stageWarnings = [...warnings]
      if (matchedItem !== '' && boundItem !== '' && matchedItem !== boundItem) {
        stageWarnings.push(`ring-item-tasks-win: chain.tasks[i].contextRefs 命中 item=${matchedItem}；bindChain(ringIndex) 目标 item=${boundItem} ⇒ 按 tasks 赢（确定性，⛔ 猜）`)
      }
      return priorityResolvedOf(resolved, ringRefs.length > 0 ? 'ring-refs' : 'legacy-refs', 2, undefined, stageWarnings)
    }
    if (resolved.code !== 'task-unresolved') return { ...resolved, priority: 2, warnings: [...new Set([...asArray(resolved.warnings), ...warnings])] }
    if (textOf(resolved.reason) === 'refs-ambiguous') return { ...resolved, priority: 2, warnings: [...new Set([...asArray(resolved.warnings), ...warnings])] }
    warnings.push(`refs-not-mapping: ${stage2Refs.length} 项 refs 未命中 mapping A 档（N1=甲：仅 mapping A 档注入正文；非 mapping 文档只给指针）`)
  }
  // ③ scopeId + item（item 反查：tasks[i].contextRefs 为主；bindChain 目标仅缺失回退）
  let rowsInfo = { ok: true, mapping: isObject(i.mapping) ? i.mapping : undefined, mappingPath: '', rows: [] }
  if (scopeId !== '') {
    rowsInfo = await priorityRowsOf(i)
    if (rowsInfo.ok !== true) return { ...rowsInfo, priority: 3, warnings: [...new Set(warnings)] }
    const derivedItems = itemKeysMatchedByRefsOf(rowsInfo.rows, ringRefs, scopeId)
    if (derivedItems.length > 1) {
      return {
        ok: false,
        code: 'task-unresolved',
        reason: 'ring-item-ambiguous',
        message: `环 refs 命中 ${derivedItems.length} 个 scope item（${derivedItems.join('、')}）⇒ 需要显式 contextTaskKey / bindChain 目标（⛔ 代码不猜）`,
        candidates: derivedItems,
        mapping: rowsInfo.mapping,
        mappingPath: rowsInfo.mappingPath,
        warnings: [...new Set(warnings)],
        priority: 3,
      }
    }
    const boundItem = textOf(i.scopeItemKey)
    let chosenItem = derivedItems.length === 1 ? derivedItems[0] : ''
    let itemSource = chosenItem === '' ? '' : 'ring-refs'
    if (boundItem !== '') {
      if (chosenItem !== '' && chosenItem !== boundItem) {
        warnings.push(`ring-item-tasks-win: chain.tasks[i].contextRefs 命中 item=${chosenItem}；bindChain(ringIndex) 目标 item=${boundItem} ⇒ 按 tasks 赢（确定性，⛔ 猜）`)
      } else if (chosenItem === '') {
        chosenItem = boundItem
        itemSource = 'bind-chain'
      }
    }
    if (chosenItem !== '') {
      const scoped = await resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, scopeId, scopeItemKey: chosenItem })
      if (scoped.ok === true) return priorityResolvedOf(scoped, 'scope', 3, { scopeId, scopeItemKey: chosenItem, itemSource }, warnings)
      if (scoped.code !== 'task-unresolved') return { ...scoped, priority: 3, warnings: [...new Set([...asArray(scoped.warnings), ...warnings])] }
      if (textOf(scoped.reason) === 'scope-ambiguous') return { ...scoped, priority: 3, warnings: [...new Set([...asArray(scoped.warnings), ...warnings])] }
      warnings.push(`scope-item-not-mapping: ${scopeId}/${chosenItem} 未命中 mapping 行（N1=甲：无 mapping ⇒ 不可注入正文，只给指针）`)
    }
  }
  // ④ 链级 refs（唯一命中才采用）
  if (chainRefs.length > 0) {
    const resolved = await resolveContextTaskOf({ workspace: i.workspace, mapping: i.mapping, refs: chainRefs })
    if (resolved.ok === true) return priorityResolvedOf(resolved, 'chain-refs', 4, undefined, warnings)
    if (resolved.code !== 'task-unresolved') return { ...resolved, priority: 4, warnings: [...new Set([...asArray(resolved.warnings), ...warnings])] }
    if (textOf(resolved.reason) === 'refs-ambiguous') return { ...resolved, priority: 4, warnings: [...new Set([...asArray(resolved.warnings), ...warnings])] }
    warnings.push(`chain-refs-not-mapping: ${chainRefs.length} 项链级 refs 未命中 mapping A 档（只给指针）`)
  }
  return {
    ok: false,
    code: 'task-unresolved',
    reason: 'no-addressing',
    message: '四优先寻址均未唯一命中（①显式 contextTaskKey ②环票 contextRefs ③scopeId+item ④链级 contextRefs；⛔ 代码不猜）',
    candidates: [],
    mapping: rowsInfo.mapping,
    mappingPath: rowsInfo.mappingPath,
    warnings: [...new Set(warnings)],
    priority: 0,
  }
}

// ---------------------------------------------------------------------------
// ⑤ 排链长度估算（审阅 4-④：档案字节基准；contextRefs 单列不混入）
// ---------------------------------------------------------------------------

/** plan 入口的任务解析（已解析行 / key / 树地址 / refs）。 */
async function resolvePlanTaskOf({ mapping, workspace, desc }) {
  if (typeof desc === 'string' && textOf(desc) !== '') return resolveContextTaskOf({ mapping, workspace, explicitKey: textOf(desc) })
  if (isObject(desc)) {
    if (Array.isArray(desc.files) || Array.isArray(desc.exports)) return { ok: true, via: 'row', row: desc, taskKey: textOf(desc.key) }
    if (Array.isArray(desc.refs)) return resolveContextTaskOf({ mapping, workspace, refs: desc.refs })
    const key = textOf(desc.taskKey) || textOf(desc.key) || textOf(desc.address)
    if (key !== '') return resolveContextTaskOf({ mapping, workspace, explicitKey: key })
  }
  return { ok: false, code: 'task-unresolved', message: '计划任务项无法寻址（需 taskKey/树地址/refs 或已解析行对象）', rounds: [] }
}

/**
 * 排链 ctx 预算估算（纯只读；确定性；永不抛）。
 *
 * `perRingTokens_i = ceil(A 档档案字节 ÷ 5.7) + OVERHEAD(≈800)`（审阅 4-④：**档案字节**基准，
 * v2 `exports[]` / v1 轮头 `files[]`；⛔ 不用 contextRefs 字节）；task 未解析/无档案 ⇒ 显式 warning +
 * 模块常量退化口径（`rounds × 2500` / 未知 `30000`；⛔ 静默 0）；`contextRefs` 每环重复**单列提示**、⛔ 混入预算。
 *
 * 规则：单环 > 预算/2 ⇒ 告警；> 预算 ⇒ 该 role 摘要模式；整链累计超预算 ⇒ 建议拆批（警告不拒绝）。
 *
 * @param {{workspace?:string, mapping?:object, chainRefs?:string[], tasks?:Array<string|object>,
 *   role?:'lead'|'manager', budgetTokens?:number}} [input]
 * @returns {Promise<{ok:true, role:string, budgetTokens:number, budgetBytes:number, perRingTokens:number,
 *   maxRings:number, suggestedBatches:number, taskCount:number,
 *   perTask:Array<{taskKey:string,basis:'archive'|'degraded',archiveBytes:number,perRingTokens:number,rounds:number}>,
 *   chainRefs:string[], chainRefsBytes:number, chainRefsTokensPerRing:number,
 *   contextRefsNote:string, warnings:string[], notes:string[], rule:string, reason?:string}>}
 */
export async function planChainContextBudget(input = {}) {
  const i = isObject(input) ? input : {}
  const role = normalizeRoleOf(i.role)
  const warnings = []
  const budget = budgetOf(i, role)
  const budgetTokens = budget.ok === true ? budget.tokens : CTX_INJECT_BUDGET_TOKENS[role]
  const budgetBytes = Math.floor(budgetTokens * BYTES_PER_TOKEN)
  if (budget.ok !== true) warnings.push(budget.message)

  const workspace = textOf(i.workspace)
  let mapping = isObject(i.mapping) ? i.mapping : null
  if (mapping === null && workspace !== '') {
    const loaded = loadContextMapping(workspace)
    if (loaded.ok !== true) warnings.push(`${loaded.code === 'mapping-invalid' ? 'mapping-invalid' : 'mapping-missing'}: 映射表读取失败（${loaded.code}）⇒ 任务将走退化估算（指针 ${SUPERAGENT_DIR}/context-tasks.json）`)
    mapping = loaded.mapping
  }

  // contextRefs 每环重复：单列提示（⛔ 混入注入内容预算）
  const chainRefs = normalizeRefsOf(i.chainRefs)
  let chainRefsBytes = 0
  for (const ref of chainRefs) {
    const absolutePath = absolutePathOf(workspace, ref)
    if (absolutePath === '') {
      warnings.push(`chain-ref-missing: ${ref}（缺少 workspace，无法 stat）`)
      continue
    }
    const info = await statBytesOf(absolutePath)
    if (info.ok !== true) warnings.push(`${info.code}: chainRefs ${ref}（无法 stat：${info.message}）`)
    else chainRefsBytes += info.bytes
  }
  const chainRefsTokensPerRing = Math.ceil(chainRefsBytes / BYTES_PER_TOKEN)
  if (chainRefs.length > 0) {
    warnings.push(`chain-refs-repeat: 链级 contextRefs ${chainRefs.length} 项 ≈ ${chainRefsTokensPerRing} tokens/环（每环重复注入；已单列，⛔ 不计入注入内容预算）`)
  }

  // 逐任务：档案字节基准；未解析/无档案 ⇒ 退化估算（显式 warning，⛔ 0）
  const tasksIn = Array.isArray(i.tasks) ? i.tasks : (i.tasks === undefined || i.tasks === null ? [] : [i.tasks])
  const perTask = []
  const notes = []
  for (const desc of tasksIn) {
    const resolved = await resolvePlanTaskOf({ mapping, workspace, desc })
    let taskKey = textOf(resolved.taskKey) || (typeof desc === 'string' ? textOf(desc) : textOf(desc?.taskKey) || textOf(desc?.key))
    let roundsCount = Array.isArray(resolved.rounds) ? resolved.rounds.length : (Array.isArray(resolved.row?.rounds) ? resolved.row.rounds.length : 0)
    if (resolved.ok !== true) {
      const degradedTokens = roundsCount > 0
        ? roundsCount * CTX_ESTIMATE_TOKENS_PER_ROUND_FALLBACK
        : CTX_ESTIMATE_UNKNOWN_TASK_TOKENS
      const perRingTokens = degradedTokens + CTX_INJECT_ESTIMATE_OVERHEAD_TOKENS
      perTask.push({ taskKey: textOf(taskKey) || 'unknown', basis: 'degraded', archiveBytes: 0, perRingTokens, rounds: roundsCount })
      warnings.push(`${resolved.code === 'mapping-invalid' ? 'mapping-invalid' : resolved.code === 'mapping-missing' ? 'mapping-missing' : 'task-unresolved'}: 计划任务 ${textOf(taskKey) || '（未知）'} 无法解析（${textOf(resolved.message).slice(0, 160)}）⇒ 退化估算 ${perRingTokens} tokens（模块常量：rounds×${CTX_ESTIMATE_TOKENS_PER_ROUND_FALLBACK} / 未知 ${CTX_ESTIMATE_UNKNOWN_TASK_TOKENS} + OVERHEAD ${CTX_INJECT_ESTIMATE_OVERHEAD_TOKENS}；⛔ 非 0）`)
      continue
    }
    const archive = await resolveArchiveFilesOf({ workspace, task: resolved.row })
    for (const warning of archive.warnings) {
      const scoped = `${textOf(resolved.row?.key) || 'task'}: ${warning}`
      //  provenance 说明（exports 缺失回退 files[] 等）进 notes（非预算告警）；真实缺失/失败进 warnings。
      if (/^(files-round-header-fallback|exports-not-a-tier|exports-unavailable-fallback-files):/.test(warning)) notes.push(scoped)
      else warnings.push(scoped)
    }
    const archiveBytes = archive.ok === true ? archive.archives.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0) : 0
    if (archiveBytes > 0) {
      const tokens = Math.ceil(archiveBytes / BYTES_PER_TOKEN) + CTX_INJECT_ESTIMATE_OVERHEAD_TOKENS
      taskKey = textOf(resolved.row?.key) || textOf(taskKey)
      perTask.push({ taskKey: textOf(taskKey) || 'unknown', basis: 'archive', archiveBytes, perRingTokens: tokens, rounds: archive.archives.reduce((sum, row) => sum + row.segments.length, 0) })
    } else {
      roundsCount = Array.isArray(resolved.row?.rounds) ? resolved.row.rounds.length : 0
      const degradedTokens = roundsCount > 0
        ? roundsCount * CTX_ESTIMATE_TOKENS_PER_ROUND_FALLBACK
        : CTX_ESTIMATE_UNKNOWN_TASK_TOKENS
      const perRingTokens = degradedTokens + CTX_INJECT_ESTIMATE_OVERHEAD_TOKENS
      perTask.push({ taskKey: textOf(taskKey) || 'unknown', basis: 'degraded', archiveBytes: 0, perRingTokens, rounds: roundsCount })
      warnings.push(`${archive.reason ?? 'task-no-archive'}: 任务 ${textOf(taskKey) || '（未知）'} 无 A 档档案（${textOf(archive.message) || '无可用正文'}）⇒ 退化估算 ${perRingTokens} tokens（模块常量 rounds×${CTX_ESTIMATE_TOKENS_PER_ROUND_FALLBACK} / 未知 ${CTX_ESTIMATE_UNKNOWN_TASK_TOKENS} + OVERHEAD；⛔ 非 0）`)
    }
  }

  const taskCount = tasksIn.length
  const perRingTokens = perTask.reduce((max, row) => Math.max(max, row.perRingTokens), 0)
  let maxRings = 0
  let suggestedBatches = 0
  if (perRingTokens > 0) {
    maxRings = Math.max(1, Math.floor(budgetTokens / perRingTokens))
    suggestedBatches = taskCount > 0 ? Math.ceil(taskCount / maxRings) : 0
  }
  if (taskCount === 0) warnings.push('no-tasks: 无可估算任务（perRingTokens=0；未给 tasks）')
  if (perRingTokens > 0 && perRingTokens > budgetTokens / 2) {
    warnings.push(`per-ring-near-budget: 单环 ctx ≈ ${perRingTokens} tokens > 该 role（${role}）预算/2（${Math.floor(budgetTokens / 2)}）⇒ 单环接近预算，建议拆批/依赖摘要模式`)
  }
  if (perRingTokens > 0 && perRingTokens > budgetTokens) {
    warnings.push(`per-ring-over-budget: 单环 ctx ≈ ${perRingTokens} tokens > 该 role（${role}）预算 ${budgetTokens} ⇒ 该收件方将进入摘要模式（Q23 自动行为，⛔ 不拒绝建链）`)
  }
  if (perRingTokens > 0 && taskCount > 0 && perRingTokens * taskCount > budgetTokens) {
    warnings.push(`chain-over-budget: 整链累计 ≈ ${perRingTokens * taskCount} tokens > 该 role（${role}）预算 ${budgetTokens} ⇒ 建议拆批（警告不拒绝建链；suggestedBatches=${suggestedBatches}）`)
  }
  return {
    ok: true,
    role,
    budgetTokens,
    budgetBytes,
    perRingTokens,
    maxRings,
    suggestedBatches,
    taskCount,
    perTask,
    chainRefs,
    chainRefsBytes,
    chainRefsTokensPerRing,
    contextRefsNote: '链级 contextRefs 每环重复注入（单列估算；⛔ 混入注入内容预算）；去重合并链级+环级后另计。',
    warnings,
    notes,
    rule: CTX_INJECT_RULE,
  }
}

// ---------------------------------------------------------------------------
// ⑥ 幂等键 / fail-soft 提示（纯函数）
// ---------------------------------------------------------------------------

/**
 * 注入幂等键（Q37 写死）：`CTXINJECT:<chainId>:<role>:<taskKey>:<ring>`。
 * `ring` 缺省=链级（`chain`）；role 缺省/非法=lead；chainId/taskKey 缺失 ⇒ 返回 `''`（调用方 fail-soft，⛔ 编造键）。
 *
 * @param {{chainId?:string, role?:string, taskKey?:string, ring?:number|string}} [input]
 * @returns {string}
 */
export function ctxInjectKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = textOf(i.chainId)
  const taskKey = textOf(i.taskKey)
  if (chainId === '' || taskKey === '') return ''
  const role = normalizeRoleOf(i.role)
  let ring = 'chain'
  if (typeof i.ring === 'number' && Number.isFinite(i.ring)) ring = String(Math.floor(i.ring))
  else if (typeof i.ring === 'string' && i.ring.trim() !== '') ring = i.ring.trim()
  return `CTXINJECT:${chainId}:${role}:${taskKey}:${ring}`
}

const SKIP_POINTERS = Object.freeze({
  'mapping-missing': `${SUPERAGENT_DIR}/context-tasks.json`,
  'mapping-invalid': `${SUPERAGENT_DIR}/context-tasks.json`,
  'task-unresolved': `${SUPERAGENT_DIR}/context-tasks.json（task key / v2 树地址 S-…/C-…/T-…）`,
  'file-missing': 'mapping files[]/exports[] 指针（或 refs 路径）',
  'read-failed': 'mapping files[]/exports[] 指针（或 refs 路径）',
  'budget-invalid': 'plugin/host/context-inject.js（CTX_INJECT_BUDGET_TOKENS）',
  'task-no-archive': 'mapping files[]/exports[] 指针',
  'task-no-tier-a': 'mapping files[]（仅 tier===\'a\' 可注入 A 档正文；非 A 档已排除）',
  'budget-too-small': 'plugin/host/context-inject.js（HEADER_RESERVE_BYTES / 预算常量）',
})

/**
 * fail-soft 跳过提示（一行：code + 指针 + 「不影响建链」；确定性；未知 reason 如实展示）。
 * @param {string} reason
 * @param {string} [detail] 可选补充（≤200 字，同在一行）
 * @returns {string}
 */
export function skippedNoteOf(reason, detail) {
  const code = textOf(reason) === '' ? 'unknown-reason' : textOf(reason)
  // 早期版本 / F9-C R4：reason 来自注入描述/上游字符串，
  // 原型键不命中 ⇒ 走通用指针（⛔ 不把 Function 拼进提示文本）。
  const pointer = Object.hasOwn(SKIP_POINTERS, code) ? SKIP_POINTERS[code] : `${SUPERAGENT_DIR}/context-tasks.json（映射表）`
  const extra = textOf(detail) === '' ? '' : `｜${textOf(detail).slice(0, 200)}`
  return `【ctx 注入跳过｜code=${code}｜指针 ${pointer}${extra}｜不影响建链（fail-soft）】`
}

// ---------------------------------------------------------------------------
// ⑦ 环2 接线共用（建链返回体 / chainCreated 投递编排 / 审计有界字段）
//
//   - 单一实现：返回体描述符构造、审计事件、投递编排都只在本 leaf 实现一次（环2/3 只调用）；
//   - 本段**不做任何 IO/投递**：事件 append / notifyLead / target 解析均由调用方依赖注入，
// 模块自身仍保持「只读 leaf（零写）」不变量（环1 §2.1/§4.6）。
// ---------------------------------------------------------------------------

/**
 * 4-① A1 兜底阈值：**返回体**携带注入正文的安全字节上限。
 * 依据：本仓 A1 工具输出投影（`tools-main.js` `TRIM_TOOL_OUTPUT_MAX_TOKENS=3000`/`trimToolOutput`）
 * 现只用于 `ticket_show`/`compression_status`，`chain_create` 返回体当前**不经过**投影（4-① 结论）；
 * 但宿主对 tool-result 的尺寸上限【不知道】⇒ 取保守常量：超阈值时返回体只给
 * mode/bytes/sha/摘要+指针，正文改经 `chainCreated` hook 的 `injectOnce` 投递（内容仍可达，⛔ 退回纯指针）。
 * 装后三档探针（1KB/100KB/1MB）定稿后可按实测调整。
 */
export const CONTEXT_INJECT_RETURN_BODY_MAX_BYTES = 262144 // 256KB
/** 兜底模式下返回体携带的正文头部字符数（有界，便于调用方识别内容与指针）。 */
export const CONTEXT_INJECT_RETURN_BODY_HEAD_CHARS = 2048
/** 审计文本字段有界上限（字符；⛔ 正文/大字段入事件）。 */
export const CTX_INJECT_AUDIT_TEXT_LIMIT = 120

/** 轮次集合归一（接受轮号数组 / `[{rounds:[…]}]` / `[{round}]`；去重升序）。 */
function roundsNumbersOf(rows) {
  const out = new Set()
  for (const row of asArray(rows)) {
    if (isObject(row)) {
      if (Array.isArray(row.rounds)) {
        for (const value of row.rounds) {
          const round = Number(value)
          if (Number.isInteger(round) && round > 0) out.add(round)
        }
      } else {
        const round = Number(row.round)
        if (Number.isInteger(round) && round > 0) out.add(round)
      }
      continue
    }
    const round = Number(row)
    if (Number.isInteger(round) && round > 0) out.add(round)
  }
  return [...out].sort((left, right) => left - right)
}

/**
 * 轮次集合 → 有界区间文本（如 `712–738` / `736,738`；超限截断加 `…`）。
 * 审计 `includedRounds`/`digestRounds` 用（轮数多时不让事件膨胀）。
 * @param {Array<number|{rounds?:number[],round?:number}>} rows
 * @param {number} [limit]
 * @returns {string}
 */
export function roundsRangeTextOf(rows, limit = CTX_INJECT_AUDIT_TEXT_LIMIT) {
  const numbers = roundsNumbersOf(rows)
  if (numbers.length === 0) return ''
  const ranges = []
  let start = numbers[0]
  let prev = numbers[0]
  for (let index = 1; index < numbers.length; index++) {
    const current = numbers[index]
    if (current === prev + 1) {
      prev = current
      continue
    }
    ranges.push(start === prev ? `${start}` : `${start}–${prev}`)
    start = current
    prev = current
  }
  ranges.push(start === prev ? `${start}` : `${start}–${prev}`)
  const max = Number.isInteger(limit) && limit > 0 ? limit : CTX_INJECT_AUDIT_TEXT_LIMIT
  const text = ranges.join(',')
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`
}

/**
 * `context/injection` 审计事件（**有界字段、⛔ 不含正文/摘要正文**；环2/3 单一实现）。
 * 字段：taskKey/chainId/ticketId/role/face/mode/ok/reason/bytes/estTokens/budgetTokens/
 * contentSha256/includedRounds/digestRounds/truncated/delivery（`at` 由 storage.appendEvent 追加）。
 * @param {object} [input]
 * @returns {object}
 */
export function contextInjectionAuditOf(input = {}) {
  const i = isObject(input) ? input : {}
  const shortText = (value, max) => textOf(value).slice(0, max)
  // 环3（任务卡 3）：ticket 场景带 ticketId/ring（有界）；旧调用（无 ring）字段集逐字不变。
  const ringRaw = i.ring
  const ringText = typeof ringRaw === 'number' && Number.isFinite(ringRaw)
    ? String(Math.floor(ringRaw))
    : textOf(ringRaw).slice(0, 20)
  return {
    kind: CTX_INJECT_EVENT,
    chainId: shortText(i.chainId, 80),
    ...(textOf(i.ticketId) === '' ? {} : { ticketId: shortText(i.ticketId, 40) }),
    ...(ringText === '' ? {} : { ring: ringText }),
    role: normalizeRoleOf(i.role),
    ...(textOf(i.face) === '' ? {} : { face: shortText(i.face, 20) }),
    taskKey: (textOf(i.taskKey) || 'unknown').slice(0, CTX_INJECT_AUDIT_TEXT_LIMIT),
    mode: (textOf(i.mode) || 'unknown').slice(0, 20),
    ok: i.ok === true,
    ...(textOf(i.reason) === '' ? {} : { reason: shortText(i.reason, CTX_INJECT_AUDIT_TEXT_LIMIT) }),
    bytes: Number.isFinite(i.bytes) ? Math.max(0, Math.floor(i.bytes)) : 0,
    estTokens: Number.isFinite(i.estTokens) ? Math.max(0, Math.floor(i.estTokens)) : 0,
    budgetTokens: Number.isFinite(i.budgetTokens) ? Math.max(0, Math.floor(i.budgetTokens)) : 0,
    ...(textOf(i.contentSha256) === '' ? {} : { contentSha256: shortText(i.contentSha256, 64) }),
    includedRounds: roundsRangeTextOf(i.included),
    digestRounds: roundsRangeTextOf(i.digest),
    truncated: i.truncated === true,
    delivery: (textOf(i.delivery) || 'unknown').slice(0, 40),
  }
}

/** 档案指针（来源路径去重；无可用档案 ⇒ 映射表指针）。 */
function pointerPathsOf(injection) {
  const paths = []
  for (const row of [...asArray(injection?.included), ...asArray(injection?.digest)]) {
    const path = textOf(isObject(row) ? row.path : row)
    if (path !== '' && !paths.includes(path)) paths.push(path)
  }
  if (paths.length === 0 && (injection?.ok !== true || injection?.mode === 'skipped')) paths.push(`${SUPERAGENT_DIR}/context-tasks.json`)
  return paths.slice(0, 8)
}

/**
 * 建链入口（`chain_create` / `chain_create_from_plan`）的 ctx 注入准备（环2 单一实现；永不抛）。
 *
 * 语义：
 *  - **强制尝试**（N2/E1）：`chainId` 存在（建链/绑链）或显式寻址任一项 ⇒ `attempted:true`；统一寻址
 *    ①显式 key ②环票 refs ③scopeId+item ④链级 refs（唯一命中才采用）；全无源/多义 ⇒ `mode:'skipped'`
 *    + `skipped:true` + reason/note/pointer（可见，⛔ 静默）；
 *  - 仅当**既无 chainId 又无任何寻址** ⇒ `{attempted:false}`（旧纯手工调用逐字不变，零审计）；
 *  - fail-soft：mapping 缺失/损坏、task 未解析、文件缺失 ⇒ `mode:'skipped'` 一行提示（`note`），**⛔ 不阻断建链**；
 *  - 4-① 兜底：内容字节 > `CONTEXT_INJECT_RETURN_BODY_MAX_BYTES` ⇒ 返回体只给元数据/摘要/指针
 *    （`delivery:'hook-injectOnce'`，由 chainCreated hook 经 `injectOnce` 投正文）。
 *
 * @param {{workspace?:string, chainId?:string, chain?:object, ticketId?:string, role?:string, face?:string,
 *   contextTaskKey?:string, taskKey?:string, refs?:string[], chainRefs?:string[], ringRefs?:string[],
 *   scopeId?:string, scopeItemKey?:string, ringIndex?:number, ringCount?:number, auditDelivery?:string,
 *   budgetTokens?:number}} [input]
 *   `budgetTokens`：显式预算（缺省按 role/face 常量；B 环 N3「显式小 budget ⇒ digest/truncated」入口，
 *   与 `prepareRingContextInjection` 同口径——仅控制注入块预算，⛔ 写 state/events）。
 * @returns {Promise<{attempted:false}|{attempted:true, contextInjection:object, contextBudget?:object,
 *   auditEvent:object, hookPayload:object}>}
 */
export async function prepareChainContextInjection(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const chainId = textOf(i.chainId) || textOf(i.chain?.id)
  const ticketId = textOf(i.ticketId)
  const role = normalizeRoleOf(i.role ?? i.face)
  const face = textOf(i.face)
  const contextTaskKey = textOf(i.contextTaskKey) || textOf(i.taskKey)
  const refs = normalizeRefsOf(i.refs)
  const chainRefs = normalizeRefsOf(i.chainRefs)
  const ringRefs = normalizeRefsOf(i.ringRefs)
  const scopeId = textOf(i.scopeId)
  const scopeItemKey = textOf(i.scopeItemKey)
  const ringIndex = Number.isInteger(i.ringIndex) ? i.ringIndex : undefined
  const ringCount = Number.isInteger(i.ringCount) && i.ringCount > 0 ? i.ringCount : 1
  // N2/E1：建链/绑链总是尝试（链已存在或显式寻址任一项）；无源 ⇒ 可见 skip（⛔ 静默「未尝试」）。
  const attempted = chainId !== '' || contextTaskKey !== '' || refs.length > 0 || ringRefs.length > 0 || scopeId !== ''
  if (!attempted) return { attempted: false }

  // 统一寻址（①显式 key ②环票 refs ③scopeId+item ④链级 refs；唯一命中才采用，多义 ⇒ 可见 skip）
  let resolution
  try {
    resolution = await resolveContextTaskByPriorityOf({
      workspace,
      explicitKey: contextTaskKey,
      refs,
      ringRefs,
      chainRefs,
      scopeId,
      scopeItemKey,
      chainId,
      ringIndex,
    })
  } catch (error) {
    resolution = {
      ok: false, code: 'task-unresolved', reason: 'internal', message: String(error).slice(0, 200), warnings: [],
    }
  }

  const budgetInfo = budgetOf(i, role)
  const skipBudgetTokens = budgetInfo.ok === true ? budgetInfo.tokens : 0
  const skipBudgetBytes = Math.floor(skipBudgetTokens * BYTES_PER_TOKEN)

  let injection
  if (resolution.ok === true) {
    try {
      injection = await buildTaskCtxInjection({
        workspace,
        mapping: resolution.mapping,
        task: resolution.row,
        role,
        chainId,
        ...(Number.isFinite(i.budgetTokens) ? { budgetTokens: i.budgetTokens } : {}),
      })
    } catch (error) {
      injection = {
        ok: false, mode: 'skipped', reason: 'internal', bytes: 0, estTokens: 0, sha256: '', content: '',
        warnings: [], message: String(error).slice(0, 200),
      }
    }
  } else {
    injection = skippedResultOf({
      reason: textOf(resolution.reason) || textOf(resolution.code) || 'task-unresolved',
      role,
      budgetTokens: skipBudgetTokens,
      budgetBytes: skipBudgetBytes,
      warnings: [...asArray(resolution.warnings), textOf(resolution.message)].filter((row) => textOf(row) !== ''),
      annotations: [],
      message: textOf(resolution.message),
      taskKey: contextTaskKey,
      chainId,
    })
  }
  const skipped = injection?.ok !== true || injection?.mode === 'skipped'
  const taskKey = textOf(injection?.taskKey) || contextTaskKey
  const reason = skipped ? (textOf(injection?.reason) || 'task-unresolved') : ''
  const note = skipped ? skippedNoteOf(reason, textOf(injection?.message) || textOf(resolution?.message)) : ''

  const taskDescriptor = resolution.ok === true
    ? textOf(resolution.row?.key)
    : (contextTaskKey !== '' ? contextTaskKey : { refs: ringRefs.length > 0 ? ringRefs : refs })
  let budget
  try {
    budget = await planChainContextBudget({
      workspace,
      chainRefs,
      tasks: Array.from({ length: ringCount }, () => taskDescriptor),
      role,
      ...(Number.isFinite(i.budgetTokens) ? { budgetTokens: i.budgetTokens } : {}),
    })
  } catch {
    budget = undefined
  }

  const budgetTokens = Number.isFinite(injection?.budgetTokens) ? injection.budgetTokens : CTX_INJECT_BUDGET_TOKENS[role]
  const budgetBytes = Number.isFinite(injection?.budgetBytes) ? injection.budgetBytes : Math.floor(budgetTokens * BYTES_PER_TOKEN)
  const rawBytes = Number.isFinite(injection?.bytes) ? injection.bytes : 0
  const content = typeof injection?.content === 'string' ? injection.content : ''
  const truncated = skipped !== true && injection?.mode === 'digest'
  const computedDelivery = skipped !== true && rawBytes > CONTEXT_INJECT_RETURN_BODY_MAX_BYTES ? 'hook-injectOnce' : 'return-body'
  // `auditDelivery`：绑链/环首等调用方指定审计 delivery（如 `bind-chain`）；缺省＝旧 return-body/hook-injectOnce。
  const delivery = textOf(i.auditDelivery) === '' ? computedDelivery : textOf(i.auditDelivery)
  const pointer = pointerPathsOf(injection)
  const contentSha256 = skipped ? '' : (textOf(injection?.sha256) || sha256Of(content))
  const warnings = [...new Set([...asArray(injection?.warnings), ...asArray(resolution?.warnings)])]
    .map((row) => textOf(row)).filter((row) => row !== '').slice(0, 10)

  const contextInjection = {
    ok: skipped !== true,
    attempted: true,
    role,
    ...(face === '' ? {} : { face }),
    taskKey,
    mode: skipped ? 'skipped' : injection.mode,
    ...(skipped ? { skipped: true, reason, note } : {}),
    budgetTokens,
    budgetBytes,
    bytes: skipped ? 0 : rawBytes,
    estTokens: skipped ? 0 : (Number.isFinite(injection?.estTokens) ? injection.estTokens : estimateTokens(rawBytes)),
    sha256: contentSha256,
    includedRounds: skipped ? '' : roundsRangeTextOf(injection?.included),
    digestRounds: skipped ? '' : roundsRangeTextOf(injection?.digest),
    truncated,
    delivery,
    ...(skipped
      ? {}
      : (computedDelivery === 'return-body'
        ? { content }
        : { contentOmitted: true, contentHead: content.slice(0, CONTEXT_INJECT_RETURN_BODY_HEAD_CHARS) })),
    ...(pointer.length === 0 ? {} : { pointer }),
    ...(warnings.length === 0 ? {} : { warnings }),
  }

  const auditEvent = contextInjectionAuditOf({
    chainId,
    ticketId,
    role,
    face,
    taskKey,
    mode: contextInjection.mode,
    ok: contextInjection.ok,
    reason,
    bytes: contextInjection.bytes,
    estTokens: contextInjection.estTokens,
    budgetTokens,
    contentSha256,
    included: injection?.included,
    digest: injection?.digest,
    truncated,
    delivery,
  })

  const hookPayload = {
    attempted: true,
    role,
    taskKey,
    refs,
    ...(ringRefs.length === 0 ? {} : { ringRefs }),
    ...(chainRefs.length === 0 ? {} : { chainRefs }),
    ...(scopeId === '' ? {} : { scopeId }),
    ...(scopeItemKey === '' ? {} : { scopeItemKey }),
    ...(ringIndex === undefined ? {} : { ringIndex }),
    mode: contextInjection.mode,
    ...(skipped ? { reason, note, skipped: true } : {}),
    bytes: contextInjection.bytes,
    sha256: contentSha256,
    budgetTokens,
    delivery,
    ...(warnings.length === 0 ? {} : { warnings }),
    // 环3（任务卡 4）：排链 warning 一行摘要（仅当 contextBudget 有 warning；随内容块前置投递，不阻断）。
    ...(budget === undefined ? {} : (() => {
      const budgetSummary = chainBudgetSummaryOf({ chainId, budget })
      return budgetSummary === '' ? {} : { budgetSummary }
    })()),
  }

  return {
    attempted: true,
    contextInjection,
    ...(budget === undefined ? {} : { contextBudget: budget }),
    auditEvent,
    hookPayload,
  }
}

/**
 * `chainCreated` hook 内的 ctx 投递编排（环2 单一实现；**永不抛**，失败只 trace + 审计 ok:false）。
 *
 * 通道规则（任务卡 3)4)）：
 *  - caller 角色 = lead（秘书/lead 自建链）⇒ 只走**创建工具返回体**（hook 零投递；未超阈值时正文已在返回体）；
 * 仅当返回体超阈值（`delivery:'hook-injectOnce'`）⇒ 经 `notifyLead`+显式 driver 原语投给调用方会话；
 *  - caller 角色 = manager（总管建链）⇒ lead 通道经 `notifyLead` 投内容块（owner 戳记后目标可解析）；
 * 返回体超阈值时另投一份给调用方会话（兜底，保证内容可达）；
 *  - fail-soft：mapping 缺失等 ⇒ lead 收一行跳过提示（⛔ 投正文）；
 *  - 幂等：键 `CTXINJECT:<chainId>:<role>:<taskKey>:chain`（Q37），`injectOptions.primitive='driver'`
 *    ⇒ `injectOnce` 原子去重（重复事件 ⇒ 审计 mode=deduped，不重复投递）。
 *
 * @param {{workspace?:string, chainId?:string, chain?:object, ticketId?:string, originSessionId?:string,
 *   contextInject?:object, contextInjection?:object}} input
 * @param {{buildInjection?:Function, resolveLeadTarget?:Function, notifyLead?:Function,
 *   appendEvent?:Function, trace?:Function}} deps 生产依赖由 index.js apply 注入
 * @returns {Promise<{ok:boolean, attempted:boolean, delivered:boolean, deduped:boolean, fallback:boolean,
 *   skipped:boolean, results:object[], events:object[]}>}
 */
export async function deliverChainCtxInjection(input = {}, deps = {}) {
  const i = isObject(input) ? input : {}
  const d = isObject(deps) ? deps : {}
  const outcome = { ok: true, attempted: false, delivered: false, deduped: false, fallback: false, skipped: false, results: [], events: [] }
  try {
    const descriptor = isObject(i.contextInject) ? i.contextInject : (isObject(i.contextInjection) ? i.contextInjection : null)
    if (descriptor === null || descriptor.attempted !== true) return outcome
    outcome.attempted = true
    const workspace = textOf(i.workspace)
    const chainId = textOf(i.chainId) || textOf(i.chain?.id)
    const ticketId = textOf(i.ticketId) || textOf(i.ticket?.id)
    const originSessionId = textOf(i.originSessionId)
    const callerRole = normalizeRoleOf(descriptor.role)
    const taskKey = textOf(descriptor.taskKey)
    const refs = normalizeRefsOf(descriptor.refs)
    const scopeId = textOf(descriptor.scopeId)
    const scopeItemKey = textOf(descriptor.scopeItemKey)
    const ringRefs = normalizeRefsOf(descriptor.ringRefs)
    const chainRefs = normalizeRefsOf(descriptor.chainRefs)
    const hintMode = textOf(descriptor.mode) || 'skipped'
    const skipReason = hintMode === 'skipped' ? (textOf(descriptor.reason) || 'task-unresolved') : ''
    const fallbackNeeded = descriptor.delivery === 'hook-injectOnce'
    const buildFn = typeof d.buildInjection === 'function' ? d.buildInjection : buildTaskCtxInjection
    const notifyFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
    const resolveTargetFn = typeof d.resolveLeadTarget === 'function' ? d.resolveLeadTarget : undefined
    const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : async () => {}
    const traceFn = typeof d.trace === 'function' ? d.trace : () => {}

    const emitAudit = async (fields) => {
      const event = contextInjectionAuditOf({
        chainId, ticketId, role: fields.role, taskKey: fields.taskKey ?? taskKey,
        mode: fields.mode, ok: fields.ok, reason: fields.reason, bytes: fields.bytes,
        estTokens: fields.estTokens, budgetTokens: fields.budgetTokens, contentSha256: fields.contentSha256,
        included: fields.included, digest: fields.digest, truncated: fields.truncated, delivery: fields.delivery,
      })
      outcome.events.push(event)
      try { await appendEventFn(workspace, event) } catch { /* 审计 best-effort（不阻断） */ }
      return event
    }
    const traceCtx = (text) => { try { traceFn(text) } catch { /* trace best-effort */ } }
    const callerTarget = originSessionId === '' ? undefined : {
      ok: true,
      sessionId: originSessionId,
      source: 'caller-session',
      resolvedVia: 'callerSession',
      tracePath: `chain:${chainId || '-'}→caller`,
      objectRefs: { chainId: chainId === '' ? null : chainId, ticketId: ticketId === '' ? null : ticketId, scopeId: null },
    }

    /** 内容块投递（driver 原语 ⇒ injectOnce 幂等；deduped 不谎报 delivered）。 */
    const deliverContent = async ({ role, target, delivery }) => {
      let built
      try {
        built = await buildFn({
          workspace,
          task: taskKey !== '' ? taskKey : { refs },
          role,
          chainId,
          ...(scopeId === '' ? {} : { scopeId }),
          ...(scopeItemKey === '' ? {} : { scopeItemKey }),
          ...(ringRefs.length === 0 ? {} : { ringRefs }),
          ...(chainRefs.length === 0 ? {} : { chainRefs }),
        })
      } catch (error) {
        built = { ok: false, mode: 'skipped', reason: 'internal', message: String(error).slice(0, 200) }
      }
      if (built?.ok !== true || built?.mode === 'skipped') {
        const reason = textOf(built?.reason) || 'task-unresolved'
        const note = skippedNoteOf(reason, textOf(built?.message))
        if (notifyFn !== undefined && target !== undefined) {
          try {
            await notifyFn({
              workspace, point: 'CTXINJECT', text: note,
              ...(isObject(target) ? { target } : {}),
              injectOptions: { targetRole: role === 'manager' ? 'manager' : 'secretary' },
            })
          } catch (error) {
            traceCtx(`ctx-inject skip note ${role} failed: ${String(error)}`)
          }
        }
        const event = await emitAudit({ role, mode: 'skipped', ok: false, reason, bytes: 0, delivery })
        outcome.skipped = true
        outcome.ok = false
        outcome.results.push({ role, delivery, ok: false, mode: 'skipped', reason, event })
        return { ok: false, role, delivery, mode: 'skipped', reason }
      }
      const builtText = typeof built.content === 'string' ? built.content : ''
      // 环3（任务卡 4）：排链 warning 一行摘要随内容块前置（可选、不阻断；审计 sha/bytes 按**最终投递文本**复算）。
      const budgetNote = textOf(descriptor.budgetSummary)
      const text = budgetNote === '' || builtText === '' ? builtText : `${budgetNote}\n${builtText}`
      const deliveredBytes = byteLengthOf(text)
      const deliveredSha = text === builtText ? (textOf(built.sha256) || sha256Of(text)) : sha256Of(text)
      const builtTaskKey = textOf(built.taskKey) || taskKey
      // 环3（任务卡 3）：ticket 场景描述符自带幂等键（CTXINJECT:…ticket…）；链阶段沿用环2 单源键。
      const key = textOf(descriptor.key) !== ''
        ? textOf(descriptor.key)
        : ctxInjectKeyOf({ chainId, role, taskKey: builtTaskKey, ring: 'chain' })
      let notified
      if (notifyFn === undefined || key === '') {
        notified = { ok: false, code: notifyFn === undefined ? 'notify-unavailable' : 'key-unavailable' }
      } else {
        try {
          notified = await notifyFn({
            workspace,
            point: 'CTXINJECT',
            key,
            text,
            ...(isObject(target) ? { target } : {}),
            injectOptions: {
              primitive: 'driver',
              chainId,
              ...(ticketId === '' ? {} : { ticketId }),
              targetRole: role === 'manager' ? 'manager' : 'secretary',
              store: 'chain',
            },
          })
        } catch (error) {
          notified = { ok: false, code: 'inject-threw', message: String(error).slice(0, 200) }
        }
      }
      const ok = notified?.ok === true
      const deduped = ok === true && notified?.injected?.delivered === false
      const failureCode = ok ? '' : (textOf(notified?.code) || 'inject-failed')
      const mode = deduped ? 'deduped' : (ok ? (built.mode === 'digest' ? 'digest' : 'full') : 'failed')
      const event = await emitAudit({
        role, mode, ok, ...(deduped ? { reason: 'deduped' } : {}), ...(failureCode === '' ? {} : { reason: failureCode }),
        bytes: deliveredBytes, estTokens: estimateTokens(deliveredBytes), budgetTokens: built.budgetTokens,
        contentSha256: deliveredSha, included: built.included, digest: built.digest,
        truncated: built.mode === 'digest', delivery,
      })
      if (ok && !deduped) outcome.delivered = true
      if (deduped) outcome.deduped = true
      if (!ok) outcome.ok = false
      traceCtx(`ctx-inject ${delivery} role=${role} key=${key} ok=${ok} deduped=${deduped}`)
      outcome.results.push({ role, delivery, ok, deduped, mode, key, event })
      return { ok, deduped, role, delivery, mode, key }
    }

    /** 仅跳过提示（skipped 描述符；不构造正文）。 */
    const deliverSkipNote = async ({ role, target, delivery }) => {
      const note = textOf(descriptor.note) || skippedNoteOf(skipReason)
      if (notifyFn !== undefined && isObject(target)) {
        try {
          await notifyFn({
            workspace, point: 'CTXINJECT', text: note,
            target,
            injectOptions: { targetRole: role === 'manager' ? 'manager' : 'secretary' },
          })
        } catch (error) {
          traceCtx(`ctx-inject skip note ${role} failed: ${String(error)}`)
        }
      }
      const event = await emitAudit({ role, mode: 'skipped', ok: false, reason: skipReason, bytes: 0, delivery })
      outcome.skipped = true
      outcome.results.push({ role, delivery, ok: false, mode: 'skipped', reason: skipReason, event })
    }

    if (callerRole === 'lead') {
      // 去重规则（任务卡 4）：调用方==lead ⇒ 只走创建工具返回体；仅「返回体超阈值」时 hook 兜底投正文。
      // D2（skip 可见）：调用方==lead 且 descriptor 已 skip ⇒ 投一行跳过提示（原实现是静默缺口，⛔ 静默 skip）。
      if (skipReason !== '' && originSessionId !== '') {
        await deliverSkipNote({ role: 'lead', target: callerTarget, delivery: 'caller-skip' })
      } else if (fallbackNeeded && skipReason === '' && originSessionId !== '') {
        outcome.fallback = true
        await deliverContent({ role: 'lead', target: callerTarget, delivery: 'caller-fallback' })
      }
      return outcome
    }

    // caller = manager ⇒ lead 通道（目标解析在 owner 戳记完成后，故 attribution 可解析）
    let leadTarget
    try {
      leadTarget = resolveTargetFn === undefined ? undefined : await resolveTargetFn({ workspace, chainId })
    } catch (error) {
      leadTarget = { ok: false, code: 'resolve-threw', message: String(error).slice(0, 200) }
    }
    const leadSessionId = leadTarget?.ok === true ? textOf(leadTarget.sessionId) : ''
    if (leadSessionId !== '' && leadSessionId !== originSessionId) {
      if (skipReason !== '') await deliverSkipNote({ role: 'lead', target: leadTarget, delivery: 'lead-hook' })
      else await deliverContent({ role: 'lead', target: leadTarget, delivery: 'lead-hook' })
    } else {
      const reason = leadSessionId === originSessionId && leadSessionId !== '' ? 'caller-is-target' : 'lead-target-unresolved'
      traceCtx(`ctx-inject lead-hook skipped: ${reason} (chain=${chainId || '-'})`)
      const event = await emitAudit({ role: 'lead', mode: 'skipped', ok: false, reason, bytes: 0, delivery: 'lead-hook' })
      outcome.ok = false
      outcome.skipped = true
      outcome.results.push({ role: 'lead', delivery: 'lead-hook', ok: false, mode: 'skipped', reason, event })
    }

    // 4-① 兜底：返回体未带正文 ⇒ 正文经 injectOnce 投给调用方会话（内容可达）
    if (fallbackNeeded && skipReason === '' && originSessionId !== '') {
      outcome.fallback = true
      await deliverContent({ role: callerRole, target: callerTarget, delivery: 'caller-fallback' })
    }
    return outcome
  } catch (error) {
    const message = String(error).slice(0, 200)
    try {
      outcome.events.push(contextInjectionAuditOf({
        chainId: textOf(i.chainId) || textOf(i.chain?.id), role: isObject(i.contextInject) ? i.contextInject.role : 'lead',
        mode: 'failed', ok: false, reason: 'internal', delivery: 'lead-hook',
      }))
    } catch { /* 审计构造 best-effort */ }
    try { if (typeof d.trace === 'function') d.trace(`ctx-inject internal error: ${message}`) } catch { /* ignore */ }
    outcome.ok = false
    return outcome
  }
}

/**
 * 总管面定向投递（A 环：绑链 `scopeChainBound`，环 2..N 交接可复用；单一实现；永不抛）。
 *
 * - `descriptor`＝`prepareChainContextInjection` 返回的 `contextInjection`；
 * - 目标缺失 ⇒ 结构化 skip（默认 reason=`ring-manager-missing`）+ notifyLead 一行（⛔ 静默），绑定/推进照走；
 * - descriptor 已 skip ⇒ 一行跳过提示投目标（有 target）/lead（无 target），审计 ok:false；
 * - `content` 为空（含 `contentOmitted:true` 的 >256KB 返回体省略）⇒ 一等可见 skip（reason=`content-unavailable`，
 *   lead 一行 + audit mode=skipped/ok:false/bytes:0；⛔ 只 trace/failed）；
 * - 正文投递走 `notifyLead` + `injectOptions.primitive='driver'`（chainDriver.injectOnce 原子去重，键含 ring）；
 * - 失败/抛错 fail-soft：只 trace + 审计 ok:false，⛔ 阻断调用方。
 *
 * @param {{workspace?:string, chainId?:string, ticketId?:string, ring?:number|string, target?:object,
 *   targetMissingReason?:string, delivery?:string, contextInject?:object, contextInjection?:object}} [input]
 * @param {{notifyLead?:Function, appendEvent?:Function, trace?:Function}} [deps]
 * @returns {Promise<{ok:boolean, attempted:boolean, skipped:boolean, delivered:boolean, deduped:boolean,
 *   reason?:string, note?:string, event?:object, key?:string}>}
 */
export async function deliverManagerCtxInjection(input = {}, deps = {}) {
  const i = isObject(input) ? input : {}
  const d = isObject(deps) ? deps : {}
  const outcome = { ok: true, attempted: false, skipped: false, delivered: false, deduped: false }
  try {
    const descriptor = isObject(i.contextInject) ? i.contextInject : (isObject(i.contextInjection) ? i.contextInjection : null)
    if (descriptor === null || descriptor.attempted !== true) return outcome
    outcome.attempted = true
    const workspace = textOf(i.workspace)
    const chainId = textOf(i.chainId)
    const ticketId = textOf(i.ticketId)
    const role = normalizeRoleOf(descriptor.role ?? 'manager')
    const taskKey = textOf(descriptor.taskKey) || 'unknown'
    const delivery = textOf(i.delivery) || textOf(descriptor.delivery) || 'manager-card'
    const ring = i.ring ?? descriptor.ring
    const target = isObject(i.target) ? i.target : undefined
    const targetSessionId = textOf(target?.sessionId)
    const skipReason = textOf(descriptor.mode) === 'skipped' ? (textOf(descriptor.reason) || 'task-unresolved') : ''
    const notifyFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
    const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : async () => {}
    const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
    const emitAudit = async (fields) => {
      const event = contextInjectionAuditOf({ chainId, ticketId, ring, role, taskKey, ...fields })
      try { await appendEventFn(workspace, event) } catch { /* 审计 best-effort（不阻断） */ }
      return event
    }
    /**
     * 可见 skip 一行（D 环 skip 可见化）：lead **恒收**一行（⛔ 静默 skip）；
     * 目标总管在非环首卡路径（如 bind-chain 无状态卡）同时收一行，环首路径由交接卡自带 skip 行（⛔ 重复噪音）。
     */
    const notifySkipVisible = async ({ note, includeTarget }) => {
      if (notifyFn === undefined) return
      if (includeTarget === true && target !== undefined) {
        try {
          await notifyFn({ workspace, point: 'CTXINJECT', text: note, target, injectOptions: { targetRole: role } })
        } catch (error) {
          traceFn(`ctx-inject skip target note failed: ${String(error)}`)
        }
      }
      try {
        await notifyFn({ workspace, point: 'CTXINJECT', text: note, injectOptions: { targetRole: 'secretary' } })
      } catch (error) {
        traceFn(`ctx-inject skip lead note failed: ${String(error)}`)
      }
    }
    // 目标缺失 ⇒ 可见 skip + 延迟注入（注册后同键补投；绑定/推进不阻断）
    if (targetSessionId === '') {
      const reason = textOf(i.targetMissingReason) || 'ring-manager-missing'
      const note = skippedNoteOf(reason, `链 ${chainId || '-'}${ring === undefined ? '' : ` 第 ${String(ring)} 环`}总管未注册 ⇒ 延迟注入（注册后补投）；本次绑定/推进照常生效`)
      await notifySkipVisible({ note, includeTarget: false })
      const event = await emitAudit({ mode: 'skipped', ok: false, reason, bytes: 0, delivery })
      outcome.ok = false
      outcome.skipped = true
      outcome.reason = reason
      outcome.note = note
      outcome.event = event
      return outcome
    }
    if (skipReason !== '') {
      const note = textOf(descriptor.note) || skippedNoteOf(skipReason)
      await notifySkipVisible({ note, includeTarget: delivery !== 'ring-handoff' })
      const event = await emitAudit({ mode: 'skipped', ok: false, reason: skipReason, bytes: 0, delivery })
      outcome.ok = false
      outcome.skipped = true
      outcome.reason = skipReason
      outcome.note = note
      outcome.event = event
      return outcome
    }
    const text = typeof descriptor.content === 'string' ? descriptor.content : ''
    if (text === '') {
      // D 环秘书追加验收：content-unavailable / contentOmitted 一律**一等可见 skip**（⛔ 只 audit failed + trace）。
      const reason = 'content-unavailable'
      const detail = descriptor.contentOmitted === true
        ? '返回体已省略正文（>256KB）且本路径无 hook/injectOnce 正文承载 ⇒ 未投正文'
        : '注入描述符无正文（content 为空）'
      const note = skippedNoteOf(reason, detail)
      await notifySkipVisible({ note, includeTarget: delivery !== 'ring-handoff' })
      const event = await emitAudit({ mode: 'skipped', ok: false, reason, bytes: 0, delivery })
      outcome.ok = false
      outcome.skipped = true
      outcome.reason = reason
      outcome.note = note
      outcome.event = event
      traceFn(`ctx-inject manager delivery skipped: ${reason}${descriptor.contentOmitted === true ? ' (contentOmitted)' : ''} (chain=${chainId || '-'})`)
      return outcome
    }
    const key = textOf(descriptor.key) || ctxInjectKeyOf({ chainId, role, taskKey, ring })
    let notified
    if (notifyFn === undefined || key === '') {
      notified = { ok: false, code: notifyFn === undefined ? 'notify-unavailable' : 'key-unavailable' }
    } else {
      try {
        notified = await notifyFn({
          workspace,
          point: 'CTXINJECT',
          key,
          text,
          target,
          injectOptions: {
            primitive: 'driver',
            chainId,
            ...(ticketId === '' ? {} : { ticketId }),
            targetRole: role === 'manager' ? 'manager' : 'secretary',
            store: 'chain',
          },
        })
      } catch (error) {
        notified = { ok: false, code: 'inject-threw', message: String(error).slice(0, 200) }
      }
    }
    const ok = notified?.ok === true
    const deduped = ok === true && notified?.injected?.delivered === false
    const bytes = ok === true ? byteLengthOf(text) : 0
    const event = await emitAudit({
      mode: ok ? (deduped ? 'deduped' : (descriptor.mode === 'digest' ? 'digest' : 'full')) : 'failed',
      ok,
      ...(deduped ? { reason: 'deduped' } : {}),
      ...(ok ? {} : { reason: textOf(notified?.code) || 'inject-failed' }),
      bytes,
      estTokens: ok ? estimateTokens(bytes) : 0,
      budgetTokens: descriptor.budgetTokens,
      contentSha256: ok ? (textOf(descriptor.sha256) || sha256Of(text)) : '',
      truncated: descriptor.truncated === true,
      delivery,
    })
    outcome.ok = ok
    outcome.delivered = ok && !deduped
    outcome.deduped = deduped
    outcome.event = event
    outcome.key = key
    traceFn(`ctx-inject ${delivery} role=${role} key=${key} ok=${ok} deduped=${deduped}`)
    return outcome
  } catch (error) {
    outcome.ok = false
    try { if (typeof d.trace === 'function') d.trace(`ctx-inject manager delivery internal error: ${String(error).slice(0, 200)}`) } catch { /* ignore */ }
    return outcome
  }
}

// ---------------------------------------------------------------------------
// ⑦b 环 2..N 交接卡注入（C 环 ci-ring-handoff-inject；apply-wire-4.js / per-ticket.js 两条路径共用）
//
//   - 本环任务 `chain.tasks[ring-1].contextRefs` 优先（N2=A/E1）；⛔ 不用生产票的 `ticket.contextRefs`
//     （= `mergeContextRefs(chain, tasks[i])` 快照：链/环 refs 冲突会变多义 ⇒ 误 skip）；无本环任务 refs 才兜底；
//     ⛔ 无任何寻址源（无 refs/scopeId/显式 key）⇒ `{attempted:false}` ⇒ 旧卡逐字不变（零审计/零通知）；
//   - 唯一命中 ⇒ `buildTaskCtxInjection`（总管 400K）构造正文；多义/非 mapping/无 A 档 ⇒ **可见 skip**
//     （reason + 指针 + note，⛔ 静默）；正文**独立**投环总管（单一投递＝`deliverManagerCtxInjection`，
//     经既有通知漏斗 `notifyLead` + `injectOptions.primitive='driver'`），卡只附一行摘要
//     （bytes/truncated/digest/sha/指针），⛔ 把正文拼进状态卡、⛔ 另写投递/审计/去重；
//   - 幂等键 `CTXINJECT:<chainId>:manager:<taskKey>:<ring>`（Q37）；重复注册/重试 ⇒ injectOnce 原子去重；
//   - fail-soft：注入/审计失败只 trace + 审计 ok:false，⛔ 阻断派单/推进/换人。
// ---------------------------------------------------------------------------

/** 交接卡 ctx 摘要行最大字符数（单行，⛔ 正文）。 */
const RING_CTX_NOTE_MAX_CHARS = 400

/**
 * 环 2..N 交接卡注入准备（C 环单一实现；永不抛；只读）。
 *
 * @param {{workspace?:string, chain?:object, ticket?:object, ring?:number, role?:string,
 *   chainId?:string, ticketId?:string, contextTaskKey?:string, taskKey?:string,
 *   ringRefs?:string[], chainRefs?:string[], scopeId?:string, scopeItemKey?:string,
 *   budgetTokens?:number}} [input]
 *   `ringRefs` 缺省取自 **`chain.tasks[ring-1].contextRefs`**（N2=A/E1：本环任务 refs 优先）；
 *   ⛔ 默认不取 `ticket.contextRefs`（生产票值是 `mergeContextRefs(chain, tasks[i])` 快照，链/环 refs
 *   冲突时会多义）；仅当本环任务 refs 缺失/为空时才用 `ticket.contextRefs` 兜底（旧接线/无 tasks 夹具）。
 * @returns {Promise<{attempted:false} | {attempted:true, chainId:string, ticketId:string, ring?:number,
 *   contextInjection:object, auditEvent:object, note:string}>}
 */
export async function prepareRingContextInjection(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const chain = isObject(i.chain) ? i.chain : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const chainId = textOf(i.chainId) || textOf(chain.id)
  const ticketId = textOf(i.ticketId) || textOf(ticket.id)
  const ring = Number.isInteger(i.ring) && i.ring > 0 ? i.ring : undefined
  const role = normalizeRoleOf(i.role ?? 'manager')
  const explicitKey = textOf(i.contextTaskKey) || textOf(i.taskKey)
  // N2=A/E1：② 环票 refs 的主源＝**本环任务** `chain.tasks[ring-1].contextRefs`。
  // ⛔ 不用 `ticket.contextRefs` 作主源：生产票值是 `mergeContextRefs(chain, tasks[i])` 快照，
  // 链级/环票 refs 都有值时合并集合会命中两个 item ⇒ `refs-ambiguous` 误 skip（而非 tasks 赢）。
  // `ticket.contextRefs` 仅在本环任务 refs 缺失/为空时兜底（旧接线/无 tasks 夹具）。
  const ringTask = ring !== undefined && Array.isArray(chain.tasks) ? chain.tasks[ring - 1] : undefined
  const taskRefs = isObject(ringTask) && Array.isArray(ringTask.contextRefs) ? ringTask.contextRefs : []
  const fallbackTicketRefs = Array.isArray(ticket.contextRefs) ? ticket.contextRefs : []
  const ringRefs = normalizeRefsOf(i.ringRefs === undefined
    ? (taskRefs.length > 0 ? taskRefs : fallbackTicketRefs)
    : i.ringRefs)
  const chainRefs = normalizeRefsOf(i.chainRefs === undefined ? chain.contextRefs : i.chainRefs)
  const scopeId = textOf(i.scopeId) || textOf(chain.scopeId)
  const scopeItemKey = textOf(i.scopeItemKey)
  // 无任何寻址源 ⇒ 不尝试、不加卡行、零审计（旧卡逐字不变；强制 attempt 只在有源时=可见 skip）。
  if (explicitKey === '' && ringRefs.length === 0 && chainRefs.length === 0 && scopeId === '') return { attempted: false }

  let resolution
  try {
    resolution = await resolveContextTaskByPriorityOf({
      workspace,
      explicitKey,
      ringRefs,
      chainRefs,
      scopeId,
      scopeItemKey,
      chainId,
      ...(ring === undefined ? {} : { ringIndex: ring - 1 }),
    })
  } catch (error) {
    resolution = { ok: false, code: 'task-unresolved', reason: 'internal', message: String(error).slice(0, 200), warnings: [] }
  }

  const budgetInfo = budgetOf(i, role)
  const skipBudgetTokens = budgetInfo.ok === true ? budgetInfo.tokens : 0
  const skipBudgetBytes = Math.floor(skipBudgetTokens * BYTES_PER_TOKEN)
  let injection
  if (resolution.ok === true) {
    try {
      injection = await buildTaskCtxInjection({
        workspace,
        mapping: resolution.mapping,
        task: resolution.row,
        role,
        chainId,
        ...(Number.isFinite(i.budgetTokens) ? { budgetTokens: i.budgetTokens } : {}),
      })
    } catch (error) {
      injection = {
        ok: false, mode: 'skipped', reason: 'internal', bytes: 0, estTokens: 0, sha256: '', content: '',
        warnings: [], message: String(error).slice(0, 200),
      }
    }
  } else {
    injection = skippedResultOf({
      reason: textOf(resolution.reason) || textOf(resolution.code) || 'task-unresolved',
      role,
      budgetTokens: skipBudgetTokens,
      budgetBytes: skipBudgetBytes,
      warnings: [...asArray(resolution.warnings), textOf(resolution.message)].filter((row) => textOf(row) !== ''),
      annotations: [],
      message: textOf(resolution.message),
      taskKey: explicitKey,
      chainId,
    })
  }

  const skipped = injection?.ok !== true || injection?.mode === 'skipped'
  const taskKey = textOf(injection?.taskKey) || explicitKey
  const reason = skipped ? (textOf(injection?.reason) || 'task-unresolved') : ''
  const skipNote = skipped ? skippedNoteOf(reason, textOf(injection?.message) || textOf(resolution?.message)) : ''
  const budgetTokens = Number.isFinite(injection?.budgetTokens) ? injection.budgetTokens : CTX_INJECT_BUDGET_TOKENS[role]
  const budgetBytes = Number.isFinite(injection?.budgetBytes) ? injection.budgetBytes : Math.floor(budgetTokens * BYTES_PER_TOKEN)
  const rawBytes = Number.isFinite(injection?.bytes) ? injection.bytes : 0
  const content = typeof injection?.content === 'string' ? injection.content : ''
  const contentSha256 = skipped ? '' : (textOf(injection?.sha256) || sha256Of(content))
  const pointer = pointerPathsOf(injection)
  const warnings = [...new Set([...asArray(injection?.warnings), ...asArray(resolution?.warnings)])]
    .map((row) => textOf(row)).filter((row) => row !== '').slice(0, 10)

  const contextInjection = {
    ok: skipped !== true,
    attempted: true,
    role,
    ...(ring === undefined ? {} : { ring }),
    ...(ticketId === '' ? {} : { ticketId }),
    taskKey,
    mode: skipped ? 'skipped' : injection.mode,
    ...(skipped ? { skipped: true, reason, note: skipNote } : {}),
    budgetTokens,
    budgetBytes,
    bytes: skipped ? 0 : rawBytes,
    estTokens: skipped ? 0 : (Number.isFinite(injection?.estTokens) ? injection.estTokens : estimateTokens(rawBytes)),
    sha256: contentSha256,
    includedRounds: skipped ? '' : roundsRangeTextOf(injection?.included),
    digestRounds: skipped ? '' : roundsRangeTextOf(injection?.digest),
    truncated: skipped !== true && injection?.mode === 'digest',
    delivery: 'ring-handoff',
    // 正文恒随描述符（交付＝独立 injectOnce；⛔ 拼进状态卡；⛔ 落 state/events）。
    ...(skipped ? {} : { content }),
    ...(pointer.length === 0 ? {} : { pointer }),
    ...(warnings.length === 0 ? {} : { warnings }),
  }
  const auditEvent = contextInjectionAuditOf({
    chainId,
    ticketId,
    ring,
    role,
    taskKey,
    mode: contextInjection.mode,
    ok: contextInjection.ok,
    reason,
    bytes: contextInjection.bytes,
    estTokens: contextInjection.estTokens,
    budgetTokens,
    contentSha256,
    included: injection?.included,
    digest: injection?.digest,
    truncated: contextInjection.truncated,
    delivery: 'ring-handoff',
  })
  return { attempted: true, chainId, ticketId, ...(ring === undefined ? {} : { ring }), contextInjection, auditEvent, note: ringCtxNoteOf(contextInjection) }
}

/**
 * 交接卡上的一行 ctx 摘要（C 环；单行 ≤400 字符；⛔ 正文）。
 *  - 注入成功：`- 本环 ctx：已注入 <bytes>B｜truncated=<bool>｜digest 轮 <ranges>｜sha256 <前16>｜指针 <paths>`
 *  - 可见 skip：`- 本环 ctx：跳过（reason=…）｜指针 …`（多义/非 mapping/无 A 档也可见，⛔ 静默）
 * @param {object} contextInjection
 * @returns {string}
 */
export function ringCtxNoteOf(contextInjection) {
  const inj = isObject(contextInjection) ? contextInjection : {}
  const pointer = Array.isArray(inj.pointer) && inj.pointer.length > 0
    ? inj.pointer.slice(0, 3).map((row) => textOf(row)).filter((row) => row !== '').join('、')
    : `${SUPERAGENT_DIR}/context-tasks.json`
  const skipped = inj.skipped === true || inj.ok !== true || textOf(inj.mode) === 'skipped'
  if (skipped) {
    const reason = textOf(inj.reason) || 'task-unresolved'
    return `- 本环 ctx：跳过（reason=${reason}）｜指针 ${pointer}（正文未注入，卡只给指针；⛔ 不写 state）`.slice(0, RING_CTX_NOTE_MAX_CHARS)
  }
  const bytes = Number.isFinite(inj.bytes) ? Math.max(0, Math.floor(inj.bytes)) : 0
  const digestRounds = textOf(inj.digestRounds) === '' ? '（无）' : textOf(inj.digestRounds)
  const sha = textOf(inj.sha256).slice(0, 16) || '（无）'
  return `- 本环 ctx：已注入 ${bytes}B｜truncated=${inj.truncated === true}｜digest 轮 ${digestRounds}｜sha256 ${sha}｜指针 ${pointer}（正文已单独注入，本卡只给摘要；⛔ 不写 state）`.slice(0, RING_CTX_NOTE_MAX_CHARS)
}

// ---------------------------------------------------------------------------
// ⑧ 环3 接线共用（建票返回体 / 总管 assignment 卡注入块 / 排链预算审计+摘要 / 幂等 gate）
//
//   - 单一实现：ticket 注入准备、经理卡块构造、预算审计/摘要、幂等 gate 都只在本 leaf 实现一次；
//   - 本段仍为**纯逻辑**（零写 IO、永不抛）：事件 append / 卡投递由 index.js / tools-main 调用方注入；
//   - 幂等键：`CTXINJECT:<chainId|ticket:票号>:<role>:<taskKey>:<ring>`（ticket 场景带 ticketId/ring）；
//     executor 面不在 F6 范围（⛔ 不注入执行者任务卡：6000 字符上限 + 执行者已有 contextRefs 必读段）。
// ---------------------------------------------------------------------------

/**
 * 排链 warning 一行摘要（`context/budget` 之外给 lead 内容块的**可选**前置提示；无 warning ⇒ `''`）。
 * 有界：单行 ≤400 字符；⛔ 不含正文/文件内容。
 * @param {{chainId?:string, budget?:object}} [input]
 * @returns {string}
 */
export function chainBudgetSummaryOf(input = {}) {
  const i = isObject(input) ? input : {}
  const budget = isObject(i.budget) ? i.budget : undefined
  if (budget === undefined) return ''
  const warnings = asArray(budget.warnings).filter((row) => textOf(row) !== '')
  if (warnings.length === 0) return ''
  const chainId = textOf(i.chainId) || textOf(budget.chainId)
  const role = normalizeRoleOf(budget.role)
  const numberText = (value) => (Number.isFinite(value) ? String(Math.floor(value)) : '?')
  const codes = warnings.map((row) => textOf(row).split(':')[0].replace(/^\s+/, '')).filter((row) => row !== '').slice(0, 4)
  const head = `【ctx 排链提示｜链 ${chainId === '' ? '（建链时）' : chainId}｜单环≈${numberText(budget.perRingTokens)} tokens｜预算 ${numberText(budget.budgetTokens)}（${role}）｜maxRings ${numberText(budget.maxRings)}｜建议拆批 ${numberText(budget.suggestedBatches)}｜warnings ${warnings.length}】`
  const tail = codes.length === 0 ? '（警告不拒绝建链）' : `${codes.join('、')}（警告不拒绝建链）`
  const line = `${head} ${tail}`
  return line.split('\n').length === 1 && line.length <= 400 ? line : line.slice(0, 400)
}

/**
 * 排链预算审计（`context/budget`；有界字段，⛔ 正文/大字段）。环3 任务卡 4) 二选一取舍：
 * 用独立事件而不是给既有 `chain/create` 加字段（避免与内容审计/旧事件断言混一条、字段集可独立演进）。
 * @param {{chainId?:string, role?:string, budget?:object}} [input]
 * @returns {object}
 */
export function chainBudgetAuditOf(input = {}) {
  const i = isObject(input) ? input : {}
  const budget = isObject(i.budget) ? i.budget : {}
  const warnings = asArray(budget.warnings).filter((row) => textOf(row) !== '')
  const bounded = (value, max) => textOf(value).slice(0, max)
  const numberOrZero = (value) => (Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0)
  const codes = warnings.map((row) => textOf(row).split(':')[0].trim().slice(0, 40)).filter((row) => row !== '').slice(0, 5)
  return {
    kind: CTX_BUDGET_EVENT,
    chainId: bounded(i.chainId, 80),
    role: normalizeRoleOf(i.role ?? budget.role),
    budgetTokens: numberOrZero(budget.budgetTokens),
    perRingTokens: numberOrZero(budget.perRingTokens),
    maxRings: numberOrZero(budget.maxRings),
    suggestedBatches: numberOrZero(budget.suggestedBatches),
    taskCount: numberOrZero(budget.taskCount),
    warningCount: warnings.length,
    ...(codes.length === 0 ? {} : { warningCodes: codes.join(',').slice(0, CTX_INJECT_AUDIT_TEXT_LIMIT) }),
    rule: CTX_INJECT_RULE,
  }
}

/**
 * ticket 场景幂等键（任务卡 3）：`CTXINJECT:<chainId|ticket:票号>:<role>:<taskKey>:<ring>`。
 * 缺 taskKey / 既无 chainId 又无 ticketId ⇒ `''`（调用方 fail-soft，⛔ 编造键）。
 * @param {{ticketId?:string, chainId?:string, role?:string, taskKey?:string, ring?:number|string}} [input]
 * @returns {string}
 */
export function ticketCtxInjectKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticketId = textOf(i.ticketId)
  const chainId = textOf(i.chainId)
  const taskKey = textOf(i.taskKey)
  if (taskKey === '') return ''
  const scope = chainId !== '' ? chainId : (ticketId === '' ? '' : `ticket:${ticketId}`)
  if (scope === '') return ''
  const role = normalizeRoleOf(i.role)
  let ring = '1'
  if (typeof i.ring === 'number' && Number.isFinite(i.ring)) ring = String(Math.floor(i.ring))
  else if (typeof i.ring === 'string' && i.ring.trim() !== '') ring = i.ring.trim().slice(0, 20)
  return `CTXINJECT:${scope}:${role}:${taskKey}:${ring}`
}

/**
 * 幂等 gate（纯函数，配 `ctxInjectMarkSeenOf`）：同一键已在 seen ⇒ `{skip:true, reason:'deduped'}`。
 * 语义：调用方**投递成功后再 mark**（投递失败允许重试补投）；键缺失/无 seen 如实返回 reason（⛔ 静默当已注入）。
 * @param {{key?:string, seen?:Set<string>}} [input]
 * @returns {{key:string, skip:boolean, reason:string}}
 */
export function ctxInjectOnceGateOf(input = {}) {
  const i = isObject(input) ? input : {}
  const key = textOf(i.key)
  if (key === '') return { key: '', skip: false, reason: 'key-unavailable' }
  if (!(i.seen instanceof Set)) return { key, skip: false, reason: 'seen-unavailable' }
  if (i.seen.has(key)) return { key, skip: true, reason: 'deduped' }
  return { key, skip: false, reason: '' }
}

/** 幂等 gate 的 mark 步（投递成功后调用；键/seens 非法 ⇒ no-op、不抛）。 */
export function ctxInjectMarkSeenOf(input = {}) {
  const i = isObject(input) ? input : {}
  const key = textOf(i.key)
  if (key === '' || !(i.seen instanceof Set)) return { key, marked: false }
  i.seen.add(key)
  return { key, marked: true }
}

// ---------------------------------------------------------------------------
// ⑦c ctx 双投抑制（C-20261205-192 R1 §4.3；**不新增 schema/字段**）
//
//  场景：`route:'manager'` 的排链入口票在**建票时**把 ctx 全文嵌进总管任务卡
//  （`buildTicketManagerCardInjection` → `teams.buildManagerAssignmentCard` 的卡内段）；
//  该总管随后 `chain_create` 时 `apply-wire-5` 又按**链级**重建 ctx 并经漏斗投正文
//  （键 `CTXINJECT:<chainId>:manager:<taskKey>:chain`）。两次键不同、时机不同，
//  若解析出的 `taskKey` 相同 ⇒ 同一任务正文出现两次（卡内段 + 漏斗段）。
//
//  定稿选择：**任务卡不动**；进程内记 `ticketId → taskKey`（仅当卡内 ctx 全文成功嵌入时），
//  链创建投递前同 ticketId+taskKey ⇒ 跳过漏斗 ctx（只 trace，⛔ 静默丢）。
//  跨进程重启后该 map 丢失 ⇒ **保守正常投**（可能双投，只 trace；⛔ 新增持久 schema）。
// ---------------------------------------------------------------------------

/** 进程内：assignment 卡内已嵌入 ctx 全文的 `ticketId → taskKey`（有界，防无界增长）。 */
const ASSIGNMENT_CARD_CTX_TASK_KEYS_LIMIT = 256
const assignmentCardCtxTaskKeys = new Map()

/**
 * 记录「该票的 manager assignment 卡内已含同 taskKey 的 ctx 全文」。
 * @param {string} ticketId
 * @param {string} taskKey
 * @returns {{ok:boolean, ticketId:string, taskKey:string}}
 */
export function markAssignmentCardCtxTaskKeyOf(ticketId, taskKey) {
  const id = textOf(ticketId)
  const key = textOf(taskKey)
  if (id === '' || key === '') return { ok: false, ticketId: id, taskKey: key }
  assignmentCardCtxTaskKeys.set(id, key)
  if (assignmentCardCtxTaskKeys.size > ASSIGNMENT_CARD_CTX_TASK_KEYS_LIMIT) {
    const oldest = assignmentCardCtxTaskKeys.keys().next()
    if (oldest.done !== true) assignmentCardCtxTaskKeys.delete(oldest.value)
  }
  return { ok: true, ticketId: id, taskKey: key }
}

/** 读「该票卡内 ctx taskKey」（进程内；不存在 ⇒ ''）。 */
export function assignmentCardCtxTaskKeyOf(ticketId) {
  const id = textOf(ticketId)
  if (id === '') return ''
  return assignmentCardCtxTaskKeys.get(id) ?? ''
}

/**
 * 链创建后 manager 漏斗 ctx 是否需要跳过（同票卡内已含同 taskKey 全文）。
 * @param {{ticketId?:string, taskKey?:string}} [input]
 * @returns {{skip:boolean, reason:string, cardTaskKey:string}}
 */
export function shouldSkipManagerCtxFunnelOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticketId = textOf(i.ticketId)
  const taskKey = textOf(i.taskKey)
  const cardTaskKey = assignmentCardCtxTaskKeyOf(ticketId)
  if (ticketId === '' || taskKey === '' || cardTaskKey === '') return { skip: false, reason: '', cardTaskKey }
  if (cardTaskKey !== taskKey) return { skip: false, reason: 'task-key-differs', cardTaskKey }
  return { skip: true, reason: 'assignment-card-same-task-key', cardTaskKey }
}

/** 清空（测试隔离用；生产不需要）。 */
export function clearAssignmentCardCtxTaskKeysOf() {
  assignmentCardCtxTaskKeys.clear()
  return { ok: true }
}

/**
 * `ticket_create` 的 ctx 注入准备（环3 单一实现；永不抛）。
 *
 * 语义：寻址（显式 `contextTaskKey` > refs 自动 T2）⇒ 按**调用方 face** 预算构造返回体注入块 +
 * 有界审计 + hook 描述符（index 侧 manager 分支再按**收件方=总管** 400K 构造卡块）；
 * 未寻址 ⇒ `{attempted:false}`（不注入、零审计、返回体不加字段，旧行为逐字不变）；
 * 4-① 兜底：返回体注入字节 > 安全阈值 ⇒ 只给 contentOmitted/contentHead/pointer（delivery='hook-injectOnce'，
 * 正文由 index ticketCreated 侧经 hook/injectOnce 投给调用方会话）。
 *
 * @param {{workspace?:string, ticketId?:string, chainId?:string, route?:string, role?:string, face?:string,
 *   contextTaskKey?:string, taskKey?:string, refs?:string[], ring?:number|string}} [input]
 * @returns {Promise<{attempted:false}|{attempted:true, contextInjection:object, contextBudget?:object,
 *   auditEvent:object, hookPayload:object}>}
 */
export async function prepareTicketContextInjection(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const ticketId = textOf(i.ticketId)
  const chainId = textOf(i.chainId)
  const role = normalizeRoleOf(i.role ?? i.face)
  const face = textOf(i.face)
  const route = textOf(i.route)
  const contextTaskKey = textOf(i.contextTaskKey) || textOf(i.taskKey)
  const refs = normalizeRefsOf(i.refs)
  const attempted = contextTaskKey !== '' || refs.length > 0
  if (!attempted) return { attempted: false }

  const taskDescriptor = contextTaskKey !== '' ? contextTaskKey : { refs }
  let injection
  try {
    injection = await buildTaskCtxInjection({ workspace, task: taskDescriptor, role, chainId })
  } catch (error) {
    injection = {
      ok: false, mode: 'skipped', reason: 'internal', bytes: 0, estTokens: 0, sha256: '', content: '',
      warnings: [], message: String(error).slice(0, 200),
    }
  }
  const skipped = injection?.ok !== true || injection?.mode === 'skipped'
  const taskKey = textOf(injection?.taskKey) || contextTaskKey
  const reason = skipped ? (textOf(injection?.reason) || 'task-unresolved') : ''
  const note = skipped ? skippedNoteOf(reason, textOf(injection?.message)) : ''

  let contextBudget
  try {
    contextBudget = await planChainContextBudget({ workspace, chainRefs: [], tasks: [taskDescriptor], role })
  } catch {
    contextBudget = undefined
  }

  const budgetTokens = Number.isFinite(injection?.budgetTokens) ? injection.budgetTokens : CTX_INJECT_BUDGET_TOKENS[role]
  const budgetBytes = Number.isFinite(injection?.budgetBytes) ? injection.budgetBytes : Math.floor(budgetTokens * BYTES_PER_TOKEN)
  const rawBytes = Number.isFinite(injection?.bytes) ? injection.bytes : 0
  const content = typeof injection?.content === 'string' ? injection.content : ''
  const truncated = skipped !== true && injection?.mode === 'digest'
  const delivery = skipped !== true && rawBytes > CONTEXT_INJECT_RETURN_BODY_MAX_BYTES ? 'hook-injectOnce' : 'return-body'
  const pointer = pointerPathsOf(injection)
  const contentSha256 = skipped ? '' : (textOf(injection?.sha256) || sha256Of(content))
  const warnings = Array.isArray(injection?.warnings) ? injection.warnings.slice(0, 10) : []
  const key = ticketCtxInjectKeyOf({ ticketId, chainId, role, taskKey: taskKey || 'unknown', ring: i.ring })

  const contextInjection = {
    ok: skipped !== true,
    attempted: true,
    role,
    ...(face === '' ? {} : { face }),
    ...(ticketId === '' ? {} : { ticketId }),
    taskKey,
    mode: skipped ? 'skipped' : injection.mode,
    ...(skipped ? { skipped: true, reason, note } : {}),
    budgetTokens,
    budgetBytes,
    bytes: skipped ? 0 : rawBytes,
    estTokens: skipped ? 0 : (Number.isFinite(injection?.estTokens) ? injection.estTokens : estimateTokens(rawBytes)),
    sha256: contentSha256,
    includedRounds: skipped ? '' : roundsRangeTextOf(injection?.included),
    digestRounds: skipped ? '' : roundsRangeTextOf(injection?.digest),
    truncated,
    delivery,
    ...(skipped
      ? {}
      : (delivery === 'return-body'
        ? { content }
        : { contentOmitted: true, contentHead: content.slice(0, CONTEXT_INJECT_RETURN_BODY_HEAD_CHARS) })),
    ...(pointer.length === 0 ? {} : { pointer }),
    ...(warnings.length === 0 ? {} : { warnings }),
  }

  const auditEvent = contextInjectionAuditOf({
    chainId,
    ticketId,
    role,
    face,
    taskKey,
    mode: contextInjection.mode,
    ok: contextInjection.ok,
    reason,
    bytes: contextInjection.bytes,
    estTokens: contextInjection.estTokens,
    budgetTokens,
    contentSha256,
    included: injection?.included,
    digest: injection?.digest,
    truncated,
    delivery,
    ring: i.ring,
  })

  const hookPayload = {
    attempted: true,
    role,
    taskKey,
    refs,
    ...(ticketId === '' ? {} : { ticketId }),
    ...(chainId === '' ? {} : { chainId }),
    ...(route === '' ? {} : { route }),
    ...(i.ring === undefined ? {} : { ring: i.ring }),
    mode: contextInjection.mode,
    ...(skipped ? { skipped: true, reason, note } : {}),
    bytes: contextInjection.bytes,
    sha256: contentSha256,
    budgetTokens,
    delivery,
    key,
  }

  return {
    attempted: true,
    contextInjection,
    ...(contextBudget === undefined ? {} : { contextBudget }),
    auditEvent,
    hookPayload,
  }
}

/**
 * 总管 assignment 卡注入块构造（环3 单一实现；index.dispatchCreatedTicket 用）。
 *
 * 收件方=总管 ⇒ 恒按 `role='manager'` 预算（400K）构造（⛔ 用调用方 face 预算：秘书面建的
 * route=manager 票，调用方返回体是 150K，但总管卡内容按 400K 构造）；正文由
 * `teams.buildManagerAssignmentCard(ticket, {contextInjection})` 渲染（旧调用逐字不变）。
 * fail-soft：task 未解析/mapping 缺失 ⇒ 一行跳过提示（⛔ 投正文）；审计 `delivery='manager-card'`（有界）。
 *
 * @param {{workspace?:string, ticketId?:string, chainId?:string, contextInject?:object}} [input]
 * @returns {Promise<{attempted:false}|{attempted:true, ok:boolean, key:string, taskKey:string, mode:string,
 *   text:string, bytes:number, sha256:string, budgetTokens:number, injection:object, auditEvent:object}>}
 */
export async function buildTicketManagerCardInjection(input = {}) {
  const i = isObject(input) ? input : {}
  const descriptor = isObject(i.contextInject) ? i.contextInject : null
  if (descriptor === null || descriptor.attempted !== true) return { attempted: false }
  const workspace = textOf(i.workspace)
  const ticketId = textOf(i.ticketId) || textOf(descriptor.ticketId)
  const chainId = textOf(i.chainId) || textOf(descriptor.chainId)
  const descriptorTaskKey = textOf(descriptor.taskKey)
  const refs = normalizeRefsOf(descriptor.refs)
  const ring = descriptor.ring

  const taskDescriptor = descriptorTaskKey !== '' ? descriptorTaskKey : { refs }
  let built
  try {
    built = await buildTaskCtxInjection({ workspace, task: taskDescriptor, role: 'manager', chainId })
  } catch (error) {
    built = { ok: false, mode: 'skipped', reason: 'internal', message: String(error).slice(0, 200) }
  }
  const skipped = built?.ok !== true || built?.mode === 'skipped'
  const taskKey = textOf(built?.taskKey) || descriptorTaskKey || 'unknown'
  const reason = skipped ? (textOf(built?.reason) || 'task-unresolved') : ''
  const text = skipped
    ? skippedNoteOf(reason, textOf(built?.message))
    : (typeof built.content === 'string' && built.content !== '' ? built.content : skippedNoteOf('task-unresolved'))
  const ok = skipped !== true && text !== ''
  const bytes = byteLengthOf(text)
  const budgetTokens = Number.isFinite(built?.budgetTokens) ? built.budgetTokens : CTX_INJECT_BUDGET_TOKENS.manager
  const contentSha256 = ok ? sha256Of(text) : ''
  const key = ticketCtxInjectKeyOf({ ticketId, chainId, role: 'manager', taskKey, ring })
  const auditEvent = contextInjectionAuditOf({
    chainId,
    ticketId,
    role: 'manager',
    taskKey,
    mode: ok ? built.mode : 'skipped',
    ok,
    reason,
    bytes: ok ? bytes : 0,
    estTokens: ok ? estimateTokens(bytes) : 0,
    budgetTokens,
    contentSha256,
    included: built?.included,
    digest: built?.digest,
    truncated: ok && built?.mode === 'digest',
    delivery: 'manager-card',
    ring,
  })
  return {
    attempted: true,
    ok,
    key,
    taskKey,
    mode: ok ? built.mode : 'skipped',
    text,
    bytes,
    sha256: contentSha256,
    budgetTokens,
    injection: {
      ok,
      mode: ok ? built.mode : 'skipped',
      role: 'manager',
      taskKey,
      budgetTokens,
      bytes,
      sha256: contentSha256,
    },
    auditEvent,
  }
}
