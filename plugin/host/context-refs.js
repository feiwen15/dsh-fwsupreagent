/**
 * context-refs.js — 早期环 T
 *
 * **动工前必读上下文（contextRefs）** 的纯逻辑 + 只读文件校验核心：
 *  - 字段：`chain_create` / `ticket_create` / `chain_append(edit)` 的 `contextRefs:string[]`；
 *  - 路径解析：项目设置键 `taskContextRoot`（默认 `""`=不启用；可配工作区外绝对根）——
 * 相对路径**优先按 taskContextRoot 解析、解析不到回退工作区根**；绝对路径只读放行（⛔ 不写）；
 *  - 三道门禁（fail-loud、零写入）：
 *    ① 创建/追加**存在性校验**（逐条 stat；缺失 ⇒ 结构化 `context/missing`）；
 *    ② **建链前读取门禁**：声明了 contextRefs 的 `chain_create` 必须带
 *       `contextRead:{refs:[...全部已读...], quotes:}`——
 * 未带/漏项/无引用 ⇒ `context/not-read-before-chain`（⛔ 不建链、⛔ 不派单、零写入）；
 *    ③ **报告声明**：有 contextRefs 的票 `superagent_report` 必须带 `contextRead`（覆盖全 refs）；
 * 缺失 ⇒ 完成门禁 `gate/context-not-declared`；总管审阅/Q12 审核门未读 ⇒ reject `context-not-read`；
 *  - 任务卡注入：解析后**绝对路径 + 字节/行数**摘要 + 「动工前必读」四步（注入不截断，全数列出）；
 *  - 审计：`context/validated`（成功，含 refs 计数 + 解析 root）、`context/missing`、
 *    `context/not-read-before-chain`、`gate/context-not-declared`。
 *
 * 边界（与 早期版本 P3 分工）：本模块只做**字段/解析/门禁/卡注入/审计**；档案导出器与
 * 「里程碑删除相关上下文」归 早期版本 P3（`plugin/host/context-export.js`；早期版本 D2-R2 已实现——
 * 本模块 `buildPreWorkContextSection` 按 P3 口径补「小文件全文注入 / 大文件指针+强制读」，阈值来自
 * `.superagent/context-tasks.json` config，⛔ 不新增 settings 键）。
 *
 * 纯逻辑约束：本模块**永不抛**（失败返回 `{ok:false, code, message}`）；除 `validateContextRefs`
 * 的只读 stat/read 外零 IO；不依赖宿主 `@deepseek-ai/*`。
 */
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, normalize, relative, sep } from 'node:path'

/** 单次最多声明的 refs（防失控；超限结构化拒绝）。 */
export const CONTEXT_REF_MAX = 40
/** 单条 ref 最大字符数。 */
export const CONTEXT_REF_MAX_LENGTH = 400
/** 读取门禁要求的关键引用最少条数（至少一条关键用户原文/结论）。 */
export const CONTEXT_READ_MIN_QUOTES = 1
/** 行数统计读取上限（≥ 该值只报「≥N 行」；避免读超大文件）。 */
export const CONTEXT_REF_LINE_COUNT_CAP_BYTES = 1024 * 1024
/** 早期版本 D2-R2（P3 ④ 用时注入）：小文件全文注入默认阈值（单文件字节；可由 `.superagent/context-tasks.json` config 覆盖）。 */
export const CONTEXT_INLINE_MAX_BYTES_DEFAULT = 32 * 1024
/** 早期版本 D2-R2（P3 ④ 用时注入）：小文件全文注入合计默认阈值（单卡字节；超出部分回落「指针+强制读」）。 */
export const CONTEXT_INLINE_TOTAL_MAX_BYTES_DEFAULT = 128 * 1024

/** 结构化错误码（单一来源；工具层/测试/报告共用）。 */
export const CONTEXT_REF_CODES = Object.freeze({
  /** 创建/追加存在性校验失败（列缺失项与解析结果；零写入）。 */
  MISSING: 'context/missing',
  /** 建链前未带 contextRead / 漏读 / 无关键引用（零写入，不建链不派单）。 */
  NOT_READ_BEFORE_CHAIN: 'context/not-read-before-chain',
  /** 报告的完成门禁：有 refs 的票未声明 contextRead。 */
  GATE_NOT_DECLARED: 'gate/context-not-declared',
  /** 审阅门 reason：总管/Q12 审核 AI 未按 refs 读全。 */
  REVIEW_NOT_READ: 'context-not-read',
  /** 参数非法（非数组/空串/超长/超量）。 */
  INVALID: 'superagent/invalid-args',
})

/** 审计事件 kind（⛔ 全部落 events.jsonl，看板可见）。 */
export const CONTEXT_REF_EVENTS = Object.freeze({
  VALIDATED: 'context/validated',
  MISSING: 'context/missing',
  NOT_READ_BEFORE_CHAIN: 'context/not-read-before-chain',
  GATE_NOT_DECLARED: 'gate/context-not-declared',
  /** 审阅门打回（reason=context-not-read）；复用 review 命名空间。 */
  REVIEW_REJECTED: 'review/rejected',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/** 统一路径分隔符为 `/`（跨机/报告/比较用；⛔ 不硬编码本机路径）；去 `./` 前缀（相对写法归一）。 */
export function normalizeRefText(value) {
  const text = textOf(value).replace(/\\/g, '/')
  return text.replace(/^\.\//, '')
}

/** Windows 路径比较（大小写不敏感；其它平台保持原样）。 */
function pathKeyOf(path) {
  const text = normalizeRefText(path)
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * 归一 `contextRefs` 参数（纯函数；永不抛）。
 * @param {unknown} value
 * @param {{field?:string, max?:number}} [options]
 * @returns {{ok:true, refs:string[]} | {ok:false, code:string, message:string}}
 */
export function normalizeContextRefs(value, options = {}) {
  const opts = isObject(options) ? options : {}
  const field = textOf(opts.field) || 'contextRefs'
  const max = Number.isFinite(opts.max) && opts.max > 0 ? opts.max : CONTEXT_REF_MAX
  if (value === undefined || value === null) return { ok: true, refs: [] }
  if (!Array.isArray(value)) {
    return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: `\`${field}\` 必须是字符串数组（工作区相对或工作区外绝对路径；只读）` }
  }
  if (value.length > max) {
    return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: `\`${field}\` 条目过多（${value.length} > ${max}）：一次声明不要超过 ${max} 条` }
  }
  const refs = []
  const seen = new Set()
  for (let index = 0; index < value.length; index++) {
    const raw = value[index]
    if (typeof raw !== 'string') {
      return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: `\`${field}[${index}]\` 必须是字符串（收到 ${raw === null ? 'null' : typeof raw}）` }
    }
    const text = normalizeRefText(raw)
    if (text === '') {
      return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: `\`${field}[${index}]\` 不能为空字符串` }
    }
    if (text.length > CONTEXT_REF_MAX_LENGTH) {
      return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: `\`${field}[${index}]\` 过长（${text.length} > ${CONTEXT_REF_MAX_LENGTH} 字符）` }
    }
    const key = pathKeyOf(text)
    if (seen.has(key)) continue
    seen.add(key)
    refs.push(text)
  }
  return { ok: true, refs }
}

/**
 * 归一 `contextRead` 声明（`{refs:[...], quotes:[...]}`；兼容 `quotes` 为字符串）。
 * @param {unknown} value
 * @returns {{ok:true, present:boolean, refs:string[], quotes:string[]} | {ok:false, code:string, message:string}}
 */
export function normalizeContextRead(value) {
  if (value === undefined || value === null) return { ok: true, present: false, refs: [], quotes: [] }
  if (!isObject(value)) {
    return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: '`contextRead` 必须是对象 {refs:[...已读...], quotes:[至少一条关键用户原话/结论]}' }
  }
  const rawRefs = value.refs
  if (rawRefs !== undefined && !Array.isArray(rawRefs)) {
    return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: '`contextRead.refs` 必须是字符串数组（你实际读过的文件路径）' }
  }
  const rawQuotes = value.quotes
  const quoteList = Array.isArray(rawQuotes)
    ? rawQuotes
    : (typeof rawQuotes === 'string' ? [rawQuotes] : [])
  if (rawQuotes !== undefined && !Array.isArray(rawQuotes) && typeof rawQuotes !== 'string') {
    return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: '`contextRead.quotes` 必须是字符串数组（至少一条关键用户原话/结论）' }
  }
  const refs = []
  for (const row of (Array.isArray(rawRefs) ? rawRefs : [])) {
    if (typeof row !== 'string') {
      return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: '`contextRead.refs` 的每一项都必须是字符串路径' }
    }
    const text = normalizeRefText(row)
    if (text !== '') refs.push(text)
  }
  const quotes = quoteList
    .filter((row) => typeof row === 'string')
    .map((row) => row.trim())
    .filter((row) => row !== '')
  return { ok: true, present: true, refs, quotes }
}

/**
 * 解析单条 ref 的候选绝对路径（顺序＝解析优先级）。
 *  - 绝对路径 ⇒ 原样（工作区外只读放行；⛔ 不写）；
 *  - 相对路径 ⇒ ① 配了 taskContextRoot ⇒ `<root>/<ref>`；② 回退 `<workspace>/<ref>`。
 * 纯函数（不 stat）：`validateContextRefs` 按顺序取第一个存在的候选。
 * @param {string} ref
 * @param {{workspace?:string, taskContextRoot?:string}} [options]
 * @returns {{ok:true, ref:string, absolute:boolean, candidates:string[]} | {ok:false, code:string, message:string}}
 */
export function resolveContextRefCandidates(ref, options = {}) {
  const opts = isObject(options) ? options : {}
  const text = normalizeRefText(ref)
  if (text === '') return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: 'ref 不能为空' }
  if (isAbsolute(text)) {
    return { ok: true, ref: text, absolute: true, candidates: [normalize(text)] }
  }
  const workspace = textOf(opts.workspace)
  if (workspace === '') return { ok: false, code: CONTEXT_REF_CODES.INVALID, message: '缺少 workspace，无法解析相对 ref' }
  const root = textOf(opts.taskContextRoot)
  const strip = text.replace(/^\.\//, '')
  const candidates = []
  if (root !== '') candidates.push(normalize(join(root, strip)))
  candidates.push(normalize(join(workspace, strip)))
  // 去重（root 与 workspace 相同/解析结果相同）
  const unique = []
  const seen = new Set()
  for (const row of candidates) {
    const key = pathKeyOf(row)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(row)
  }
  return { ok: true, ref: text, absolute: false, candidates: unique }
}

/** 统计行数（只读；> CAP 字节 ⇒ null 表示未统计，避免读爆内存）。 */
async function lineCountOf(path, bytes) {
  if (!Number.isFinite(bytes) || bytes > CONTEXT_REF_LINE_COUNT_CAP_BYTES) return null
  try {
    const text = await readFile(path, 'utf8')
    if (text === '') return 0
    return text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length
  } catch {
    return null
  }
}

/**
 * 逐条校验 contextRefs 的存在性（只读 stat/read；永不抛）。
 *
 * 返回 `entries`（成功项，含解析后绝对路径/root/字节/行数）——顺序＝声明顺序、**全数列出**；
 * 任一缺失 ⇒ `{ok:false, code:'context/missing', missing:[{ref, tried}], entries, message}`。
 * 注意：失败时 entries 只含已解析到的项（调用方 fail-loud 零写入，不会消费该字段）。
 *
 * @param {{refs:string[], workspace:string, taskContextRoot?:string}} input
 * @returns {Promise<{ok:true, entries:object[], root:string} | {ok:false, code:string, message:string, missing:object[], entries:object[]}>}
 */
export async function validateContextRefs(input = {}) {
  const i = isObject(input) ? input : {}
  const refs = Array.isArray(i.refs) ? i.refs : []
  const workspace = textOf(i.workspace)
  const root = textOf(i.taskContextRoot)
  const entries = []
  const missing = []
  if (refs.length === 0) return { ok: true, entries, root }
  if (workspace === '') {
    return { ok: false, code: CONTEXT_REF_CODES.MISSING, message: '缺少 workspace，无法做 contextRefs 存在性校验', missing: refs.map((ref) => ({ ref, tried: [] })), entries }
  }
  for (const ref of refs) {
    const resolved = resolveContextRefCandidates(ref, { workspace, taskContextRoot: root })
    if (resolved.ok !== true) {
      missing.push({ ref, tried: [], reason: resolved.message })
      continue
    }
    let found
    let info
    for (const candidate of resolved.candidates) {
      try {
        const st = await stat(candidate)
        if (st.isFile()) { found = candidate; info = st; break }
      } catch { /* 试下一个候选 */ }
    }
    if (found === undefined) {
      missing.push({ ref, tried: resolved.candidates })
      continue
    }
    const bytes = info.size
    entries.push({
      ref,
      absolutePath: found,
      root: resolved.absolute ? 'absolute' : (root !== '' && pathKeyOf(found) === pathKeyOf(normalize(join(root, ref.replace(/^\.\//, '')))) ? 'task-context-root' : 'workspace'),
      bytes,
      lines: await lineCountOf(found, bytes),
    })
  }
  // 早期版本 D2-R2（P3 ④ 用时注入）：按映射表 config 阈值预读小文件全文（写 `entry.content`，不截断）——
  // 阈值来自 `.superagent/context-tasks.json` config（⛔ 不新增 settings 键）；未配置/0 ⇒ 不预读（旧行为零变化）。
  const inlineMaxBytes = Number.isFinite(i.inlineMaxBytes) && i.inlineMaxBytes > 0 ? Math.floor(i.inlineMaxBytes) : 0
  const inlineTotalMaxBytes = Number.isFinite(i.inlineTotalMaxBytes) && i.inlineTotalMaxBytes > 0 ? Math.floor(i.inlineTotalMaxBytes) : 0
  if (inlineMaxBytes > 0) {
    let usedInlineBytes = 0
    for (const entry of entries) {
      const bytes = Number.isFinite(entry.bytes) ? entry.bytes : 0
      if (bytes > inlineMaxBytes) { entry.inline = { mode: 'pointer', reason: 'size', inlineMaxBytes, inlineTotalMaxBytes }; continue }
      if (usedInlineBytes + bytes > inlineTotalMaxBytes) { entry.inline = { mode: 'pointer', reason: 'total', inlineMaxBytes, inlineTotalMaxBytes }; continue }
      try {
        const text = await readFile(entry.absolutePath, 'utf8')
        entry.content = text
        entry.inline = { mode: 'full', bytes: Buffer.byteLength(text, 'utf8') }
        usedInlineBytes += bytes
      } catch {
        entry.inline = { mode: 'pointer', reason: 'read-failed', inlineMaxBytes, inlineTotalMaxBytes }
      }
    }
  }
  if (missing.length > 0) {
    return {
      ok: false,
      code: CONTEXT_REF_CODES.MISSING,
      message: `contextRefs 存在性校验失败：${missing.length} 项找不到（已按 taskContextRoot/工作区根/绝对路径尝试；零写入）`,
      missing,
      entries,
      root,
    }
  }
  // `root` 语义：实际生效的解析根（未配置 taskContextRoot ⇒ workspace）。
  return { ok: true, entries, root: root === '' ? 'workspace' : root }
}

/** 候选路径是否与声明 ref 指向同一文件（相对/绝对/不同分隔符/大小写）。 */
function sameRefOf(declared, required, options) {
  const a = resolveContextRefCandidates(declared, options)
  const b = resolveContextRefCandidates(required, options)
  if (a.ok !== true || b.ok !== true) return normalizeRefText(declared) === normalizeRefText(required)
  for (const left of a.candidates) {
    for (const right of b.candidates) {
      if (pathKeyOf(left) === pathKeyOf(right)) return true
    }
  }
  return normalizeRefText(declared) === normalizeRefText(required)
}

/**
 * 校验 `contextRead` 是否**覆盖全部** required refs 且至少一条关键引用（quotes）。
 *
 * 覆盖口径（「全部内容给全」）：required 每一项都必须在 contextRead.refs 出现（少一项 ⇒ 视为未读）；
 * 引用口径：quotes 至少 `CONTEXT_READ_MIN_QUOTES` 条非空（关键用户原文/结论）。
 *
 * @param {{requiredRefs:string[], contextRead?:unknown, workspace?:string, taskContextRoot?:string}} input
 * @returns {{ok:boolean, code?:string, present:boolean, missing:string[], quotesOk:boolean, message?:string}}
 */
export function validateContextReadCoverage(input = {}) {
  const i = isObject(input) ? input : {}
  const requiredRefs = Array.isArray(i.requiredRefs) ? i.requiredRefs : []
  const options = { workspace: textOf(i.workspace), taskContextRoot: textOf(i.taskContextRoot) }
  const read = normalizeContextRead(i.contextRead)
  if (read.ok !== true) return { ok: false, code: read.code, present: false, missing: requiredRefs, quotesOk: false, message: read.message }
  if (requiredRefs.length === 0) return { ok: true, present: read.present, missing: [], quotesOk: read.quotes.length >= CONTEXT_READ_MIN_QUOTES }
  if (!read.present) {
    return {
      ok: false,
      code: CONTEXT_REF_CODES.NOT_READ_BEFORE_CHAIN,
      present: false,
      missing: [...requiredRefs],
      quotesOk: false,
      message: '缺少 contextRead（须带 {refs:[...已读...], quotes:[至少一条关键用户原话/结论]}）：动工前必须先读全 contextRefs',
    }
  }
  const declared = read.refs
  const missing = []
  for (const required of requiredRefs) {
    const covered = declared.some((row) => sameRefOf(row, required, options))
    if (!covered) missing.push(required)
  }
  const quotesOk = read.quotes.length >= CONTEXT_READ_MIN_QUOTES
  if (missing.length > 0 || !quotesOk) {
    const parts = []
    if (missing.length > 0) parts.push(`漏读 ${missing.length}/${requiredRefs.length} 项：${missing.slice(0, 8).join('、')}${missing.length > 8 ? '…' : ''}`)
    if (!quotesOk) parts.push(`quotes 至少 ${CONTEXT_READ_MIN_QUOTES} 条关键用户原话/结论（收到 0 条）`)
    return {
      ok: false,
      code: CONTEXT_REF_CODES.NOT_READ_BEFORE_CHAIN,
      present: true,
      missing,
      quotesOk,
      message: `contextRead 未覆盖全部 refs（${parts.join('；')}）⇒ 视为未读，拒绝`,
    }
  }
  return { ok: true, present: true, missing: [], quotesOk }
}

/** 合并多组 refs（保序去重；用于链级 + 环级合并）。 */
export function mergeContextRefs(...groups) {
  const out = []
  const seen = new Set()
  for (const group of groups) {
    if (!Array.isArray(group)) continue
    for (const row of group) {
      const text = normalizeRefText(row)
      if (text === '') continue
      const key = pathKeyOf(text)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(text)
    }
  }
  return out
}

/**
 * 合并链级 + 环级**解析结果**（`contextRefsResolved` entries）：链级优先去重。
 *
 * 早期版本 / 链  R2：
 * `ticketInputFor` 原先直接 `[...chainEntries, ...taskEntries]` 拼接 ⇒ 链级/环级 refs 重叠时同一文件
 * 出现两遍，且链级重钉后「新内容（链级）+ 旧内容（环级）」并存 ⇒ 下一环卡仍带旧快照。
 * 本函数按 `absolutePath`（Windows 大小写不敏感）优先、回退 `ref` 归一去重；**链级 entries 先入**
 * （重钉后的新内容胜出），环级重复项丢弃，环级独有项原样保留。
 *
 * 纯函数：不改入参、无 IO；无重叠时输出与旧实现逐项相同。
 *
 * @param {object[]} chainEntries 链级解析结果（`chain.contextRefsResolved`）
 * @param {object[]} taskEntries 环级解析结果（`task.contextRefsResolved`）
 * @returns {object[]}
 */
export function mergeContextRefEntries(chainEntries, taskEntries) {
  const out = []
  const seen = new Set()
  for (const group of [chainEntries, taskEntries]) {
    if (!Array.isArray(group)) continue
    for (const row of group) {
      if (!isObject(row)) continue
      const absKey = textOf(row.absolutePath) !== '' ? `abs:${pathKeyOf(row.absolutePath)}` : ''
      const refKey = textOf(row.ref) !== '' ? `ref:${pathKeyOf(row.ref)}` : ''
      const key = absKey !== '' ? absKey : refKey
      if (key !== '' && seen.has(key)) continue
      if (key !== '') seen.add(key)
      out.push(row)
    }
  }
  return out
}

const humanBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes < 0) return '?B'
  if (bytes < 1024) return `${bytes}B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)}MB`
}

/**
 * 任务卡「动工前必读」段（注入不截断：**全数列出**全部 refs + 每项字节/行数摘要）。
 * 无 entries ⇒ 返回 ''（向后兼容：卡不注入该段）。
 *
 * 早期版本 D2-R2（P3 ④ 用时注入）：`validateContextRefs` 在声明时按映射表 config 阈值预读小文件全文并写入
 * `entry.inline={mode:'full'|'pointer', ...}` + `entry.content`；本函数据此——
 *  - `inline.mode==='full'` ⇒ **全文注入**（不截断，标「全文注入」）；
 *  - `inline.mode==='pointer'` ⇒ **指针 + 强制全文读**（「从后往前读满预算，剩余读摘要」，Q23）；
 *  - 无 `inline` 字段（旧 entries/未启用）⇒ 旧行为逐字不变（⛔ 零额外行）。
 *
 * @param {object[]} entries `validateContextRefs` 的 entries
 * @param {{title?:string}} [options]
 * @returns {string}
 */
export function buildPreWorkContextSection(entries, options = {}) {
  const rows = Array.isArray(entries) ? entries.filter(isObject) : []
  if (rows.length === 0) return ''
  const opts = isObject(options) ? options : {}
  const inlineRows = rows.filter((row) => isObject(row.inline))
  const hasInline = inlineRows.length > 0
  const lines = []
  lines.push(`## ${textOf(opts.title) || '动工前必读'}（共 ${rows.length} 项；全部读完再动工）`)
  lines.push('**四步**：① 读 README 定位本工单任务 ⇒ ② 读对应任务 `T-x.md` 重点「用户原话」段 ⇒ ③ 读文件头「相关文件指针」（施工卡/报告/代码 `file:line`）⇒ ④ 才动工。⛔ 靠猜、⛔ 只读工单状态就动手。')
  lines.push('**全部内容给全**：每项都要**全量读**（⛔ 摘要代读、⛔ 只读部分文件、⛔ 跳过「用户原话」段）；完成后 `superagent_report` 带 `contextRead{refs:[全部],quotes:[≥1 条关键用户原话/结论]}`（漏一项 ⇒ 视为未读 ⇒ 门禁打回）。')
  if (hasInline) {
    lines.push('**超预算读法**：大文件从后往前读满预算（最新优先），剩余更早部分读摘要（标注来源/范围，⛔ 当逐字依据）。')
  }
  let inlineCount = 0
  let inlineBytes = 0
  let pointerCount = 0
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    const size = humanBytes(row.bytes)
    const lineText = Number.isFinite(row.lines) ? `${row.lines} 行` : '行数未统计（超大文件）'
    const inline = isObject(row.inline) ? row.inline : undefined
    if (inline?.mode === 'full' && typeof row.content === 'string') {
      inlineCount += 1
      inlineBytes += Buffer.byteLength(row.content, 'utf8')
      lines.push(`### ${index + 1}. \`${row.absolutePath}\`（${size} / ${lineText}；root=${row.root}）—— 全文注入（未截断）`)
      lines.push('')
      lines.push(row.content.endsWith('\n') ? row.content.slice(0, -1) : row.content)
      lines.push('')
      lines.push(`--- 文件全文结束（${row.absolutePath}）---`)
      continue
    }
    pointerCount += 1
    let note = ''
    if (inline?.mode === 'pointer') {
      note = inline.reason === 'total'
        ? `（合计超 inlineTotalMaxBytes=${inline.inlineTotalMaxBytes}B ⇒ 指针+强制全文读）`
        : inline.reason === 'read-failed'
          ? '（预读失败 ⇒ 指针+强制读；请先确认文件可读）'
          : `（> inlineMaxBytes=${inline.inlineMaxBytes}B ⇒ 指针+强制全文读）`
    }
    lines.push(`${index + 1}. \`${row.absolutePath}\`（${size} / ${lineText}；root=${row.root}）${note}`)
  }
  if (hasInline) {
    lines.push('')
    lines.push(`**注入方式**：小文件全文直给 ${inlineCount} 项/${humanBytes(inlineBytes)}；大文件指针+强制读 ${pointerCount} 项（均须全读）。`)
  }
  return lines.join('\n')
}

/** 提取票/链上的 contextRefs（容错：旧形状无字段 ⇒ []）。 */
export function contextRefsOf(entity) {
  if (!isObject(entity)) return []
  return Array.isArray(entity.contextRefs) ? entity.contextRefs.filter((row) => typeof row === 'string' && row.trim() !== '') : []
}

/** 提取票/链上的解析后 entries（卡注入用；旧形状无字段 ⇒ []）。 */
export function contextRefEntriesOf(entity) {
  if (!isObject(entity)) return []
  return Array.isArray(entity.contextRefsResolved) ? entity.contextRefsResolved.filter(isObject) : []
}

/** 构建创建/追加校验的审计事件体（工具层 appendEvent 用；⛔ 不含本机绝对路径以外的隐私）。 */
export function contextEventPayload({ kind, refs, entries, missing, workspace, taskContextRoot, chainId, ticketId, refIds, reason, source } = {}) {
  const payload = { kind, at: new Date().toISOString() }
  if (Array.isArray(refs)) payload.refCount = refs.length
  if (Array.isArray(entries)) payload.resolvedCount = entries.length
  if (Array.isArray(missing)) payload.missing = missing.slice(0, 20)
  if (typeof chainId === 'string' && chainId !== '') payload.chainId = chainId
  if (typeof ticketId === 'string' && ticketId !== '') payload.ticketId = ticketId
  if (Array.isArray(refIds)) payload.refIds = refIds.slice(0, 40)
  if (typeof reason === 'string' && reason !== '') payload.reason = reason.slice(0, 300)
  if (typeof source === 'string' && source !== '') payload.source = source
  if (textOf(taskContextRoot) !== '') payload.taskContextRoot = textOf(taskContextRoot)
  if (typeof workspace === 'string' && workspace !== '') payload.workspace = workspace
  return payload
}

/** 拼接相对工作区路径（报告/事件用；工作区外绝对路径原样保留并标 outside）。 */
export function displayRefPathOf(ref, workspace) {
  const text = normalizeRefText(ref)
  if (text === '') return ''
  if (!isAbsolute(text)) return text
  const ws = textOf(workspace)
  if (ws === '') return text
  const rel = normalizeRefText(relative(ws, text))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return text
  return rel.split(sep).join('/')
}
