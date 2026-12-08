/**
 * plan.js — 把"计划文件 / 施工卡"解析成任务链步骤（M4 任务链可追踪到文件）。
 *
 * 用户要求：任务链不是一堆工单，而是"按照某个计划或某个施工卡，干完一个再干下一个"，
 * 每个链步骤都能追踪到具体文件（路径 + 小节/行号），看板上能看到进度和来源。
 *
 * 纯函数，零 `@deepseek-ai/*` import，只用 `node:crypto`。
 * 支持三种来源：
 *  - checklist：`- [ ] xxx` / `- [x] xxx`（推荐，天然表示"干完一个勾一个"）
 *  - headings：`##`/`###` 小节（每节一个步骤，正文作为任务说明）
 *  - dir：施工卡目录（每个 .md 文件一个步骤，按文件名排序）
 *
 * 早期版本 / 0.6.40 环1：新增**授权范围源文档**解析
 * `parseScopeMarkdown`（只解析「一、全量任务清单」区、按分节标题+表头识别、输出 items+hash+diagnostics；
 * 含糊行标 `needsReview` ⛔ 不猜/不静默丢）。
 */

import { createHash } from 'node:crypto'
import { CARD_DEFAULT_SECTIONS, CARD_SIZE_LIMIT_BYTES, buildExecutorCardTemplate, cardByteSize } from './card-template.js'

const PLAN_MODES = Object.freeze(['auto', 'checklist', 'headings', 'dir'])

const MAX_STEP_CHARS = 2400
const BASE_DIR = 'BASE_DIR'

/** 16 位内容哈希（给"计划漂移"检测用）。 */
export function hashText(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16)
}

/** 完整 sha256（64 位十六进制；早期版本 scope 源文档指纹 `sourceSha256` 用）。 */
function sha256Text(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

/** 文件名（跨平台）。 */
export function baseName(file) {
  const text = String(file ?? '')
  const parts = text.split(/[\\/]+/)
  return parts[parts.length - 1] || text
}

/** 把长文本压到上限（保留开头，尾部提示省略）。 */
function clip(text, max = MAX_STEP_CHARS) {
  const value = String(text ?? '').trim()
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

/** 取第一个 markdown 标题（不含 # 前缀）。 */
function firstHeading(text) {
  const match = /^#{1,6}\s+(.+)$/m.exec(String(text ?? ''))
  return match ? match[1].trim() : undefined
}

/** 去掉任务正文里重复的标题层级噪音。 */
function bodyOf(lines, from, to) {
  return clip(lines.slice(from, to).join('\n').trim())
}

/**
 * checklist 模式：`- [ ]` / `* [x]` 列表项 → 步骤。
 * @param {string} text
 * @param {{file?:string}} context
 */
export function parseChecklist(text, context = {}) {
  const lines = String(text ?? '').split(/\r?\n/)
  const steps = []
  const regexp = /^\s*[-*+]\s+\[[ xX]\]\s+(.*)$/
  let current
  let startLine = 0
  for (let index = 0; index < lines.length; index += 1) {
    const match = regexp.exec(lines[index])
    if (match !== null) {
      if (current !== undefined) {
        current.task = bodyOf(lines, startLine + 1, index)
        steps.push(current)
      }
      const title = match[1].trim()
      current = {
        title,
        task: '',
        source: { file: context.file, heading: title, line: index + 1 },
      }
      startLine = index
    }
  }
  if (current !== undefined) {
    current.task = bodyOf(lines, startLine + 1, lines.length)
    steps.push(current)
  }
  return steps.map((step) => ({ ...step, task: step.task === '' ? step.title : step.task }))
}

/**
 * headings 模式：`##` / `###` 小节 → 步骤（跳过一级标题与"目录/说明"这类非步骤小节）。
 * @param {string} text
 * @param {{file?:string, minLevel?:number, maxLevel?:number}} [options]
 */
export function parseHeadings(text, options = {}) {
  const lines = String(text ?? '').split(/\r?\n/)
  const minLevel = Number.isInteger(options.minLevel) ? options.minLevel : 2
  const maxLevel = Number.isInteger(options.maxLevel) ? options.maxLevel : 3
  const skip = /^(目录|说明|背景|概览|引言|前言|overview|intro|contents?|toc)$/i
  const marks = []
  const regexp = /^(#{1,6})\s+(.+)$/
  for (let index = 0; index < lines.length; index += 1) {
    const match = regexp.exec(lines[index])
    if (match === null) continue
    marks.push({ level: match[1].length, title: match[2].trim(), line: index + 1 })
  }
  const steps = []
  for (let i = 0; i < marks.length; i += 1) {
    const mark = marks[i]
    if (mark.level < minLevel || mark.level > maxLevel) continue
    if (skip.test(mark.title)) continue
    // 跳过纯子标题区（紧跟同名高层级父标题、没有正文的情况交给下一步判断）
    const next = marks.slice(i + 1).find((candidate) => candidate.level <= mark.level)
    const endLine = next === undefined ? lines.length : next.line - 1
    const body = bodyOf(lines, mark.line, endLine)
    steps.push({
      title: mark.title,
      task: body === '' ? mark.title : body,
      source: { file: options.file, heading: mark.title, line: mark.line, level: mark.level },
    })
  }
  return steps
}

/**
 * dir 模式：施工卡目录的每个文件 → 一个步骤。
 * @param {Array<{name:string, content:string}>} files
 * @param {{dir?:string}} [context]
 */
export function parseCardFiles(files, context = {}) {
  const list = Array.isArray(files) ? files.slice() : []
  list.sort((left, right) => String(left.name).localeCompare(String(right.name), 'zh-Hans-CN', { numeric: true }))
  return list.map((file) => {
    const name = String(file.name ?? '')
    const title = firstHeading(file.content) ?? name.replace(/\.md$/i, '')
    return {
      title,
      task: clip(file.content),
      source: { file: name, heading: title, dir: context.dir },
    }
  })
}

/**
 * 解析计划/施工卡文本 → 步骤。
 * @param {string} text 文件内容
 * @param {{file?:string, mode?:'auto'|'checklist'|'headings'}} [options]
 * @returns {{ok:true, mode:'checklist'|'headings', steps:Array<object>, hash:string} | {ok:false, code:string, message:string}}
 */
export function parsePlanText(text, options = {}) {
  try {
    const value = String(text ?? '')
    if (value.trim() === '') return { ok: false, code: 'plan/empty', message: 'plan file is empty' }
    const requested = options.mode ?? 'auto'
    if (requested !== 'auto' && requested !== 'checklist' && requested !== 'headings') {
      return { ok: false, code: 'plan/bad-mode', message: `unsupported plan mode "${String(requested)}"` }
    }
    let mode = requested
    let steps
    if (mode === 'auto') {
      steps = parseChecklist(value, options)
      mode = steps.length > 0 ? 'checklist' : 'headings'
      if (steps.length === 0) steps = parseHeadings(value, options)
    } else if (mode === 'checklist') {
      steps = parseChecklist(value, options)
    } else {
      steps = parseHeadings(value, options)
    }
    if (steps.length === 0) return { ok: false, code: 'plan/no-steps', message: 'no checklist items or ## headings found in the plan file' }
    return { ok: true, mode, steps, hash: hashText(value) }
  } catch (error) {
    return { ok: false, code: 'plan/parse-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.40 环1：授权范围源文档解析
// `parseScopeMarkdown` —— 纯函数、零 IO；只解析「一、全量任务清单」区。
//
// 口径（写死，lead 早期 备注）：
//  - **权威行** = 任务表数据行（按**分节标题 + 表头**识别；解析键 = 第 1 列符号）；分节标题只分组；
//    ⛔ 不按"行里出现 A1"误收（「零/二/三/四/五」节、尤其 §五「用户裁定过」同名 B1/B2/A1/A2 行不计）；
//  - 表头列映射按列名识别（#/任务/状态/依赖/估时/证据指针/完成时间），顺序/多余列兼容；
//  - 依赖列**机器可读**：逗号分隔 `A6` / `resource:<name>` / `gate:<name>`；空/—=无依赖；
//  - 状态列含 ✅/[x]/`**done**` ⇒ source-done（E 节「完成时间」列非空亦 source-done）；A4「改动 done/臂在跑」≠ done；
//  - **不可解析/含糊**：依赖列自然语言、行结构无法识别 ⇒ item 标 `needsReview:true` + reviewReasons +
// 诊断（⛔ 不猜、不静默丢）；create 预览/dryRun 出清单，lead 用 scope_update 补 deps/gates 并写回文档；
//  - resource：§二「串行硬约束」行里的 key 集合 ⇒ `resource='godot-exclusive'`（Godot 单实例互斥）；
//  - 输出 items（含 statusText，⛔ 不含 `status` 状态字段）+ hash（完整 sha256）+ sections + resources +
//    gates（声明）+ diagnostics + needsReview 摘要。
// ---------------------------------------------------------------------------

/** scope 源文档任务行 key 形状（A1…E3；解析器严格口径）。 */
const SCOPE_SOURCE_KEY_RE = /^[A-Z]{1,2}\d{1,3}$/
/** 依赖列里的 gate:/resource: 伪依赖前缀。 */
export const SCOPE_GATE_DEP_PREFIX = 'gate:'
export const SCOPE_RESOURCE_DEP_PREFIX = 'resource:'
/** Godot 单实例互斥资源名（源文档 §二「串行硬约束」行 ⇒ 该 resource）。 */
const SCOPE_HARD_RESOURCE_NAME = 'godot-exclusive'
/** needsReview 诊断 code（create 预览/list 上报用）。 */
const SCOPE_NEEDS_REVIEW_CODE = 'scope/needs-review'

const SCOPE_SECTION_HEADING_RE = /^##\s+(?:[一二三四五六七八九十百]+[、.．]\s*)?全量任务清单/
const SCOPE_DEP_SECTION_RE = /^##\s+(?:[一二三四五六七八九十百]+[、.．]\s*)?依赖链/
const SCOPE_SUBSECTION_RE = /^###\s*([A-Za-z])(?:\s*[·•.\-—:：、]\s*(.*))?$/
const SCOPE_PLACEHOLDER_RE = /^(?:—+|-+|－+|–+|\u3000|无|空|none|n\/?a|n\.a\.?)$/i
const SCOPE_TABLE_SEPARATOR_RE = /^:?-{2,}:?$/
const SCOPE_DONE_MARK_RE = /^(?:✅|\[x\]|\[X\])/
const SCOPE_DONE_INLINE_RE = /(\*\*done\*\*|\*\*已完成\*\*|^done\b)/i
const SCOPE_NEEDS_USER_TEXT_RE = /needs[_\- ]?you/i
const SCOPE_PUNCT_ONLY_RE = /^[\s\u3000·•.\-—–_=+~`'"“”‘’、，,。；;：:／/\\|｜()（）\[\]【】<>《》*…]*$/

/** 任务表列别名（表头识别；大小写/空白不敏感，去掉 `*` 与反引号后比较）。 */
const SCOPE_TABLE_HEADER_ALIASES = Object.freeze({
  key: ['#', '序号', 'key', '编号', '任务编号', 'id'],
  title: ['任务', '任务名', '任务名称', '标题', 'title', 'task'],
  status: ['状态', 'status', '进度'],
  deps: ['依赖', '依赖项', 'deps', 'dependency', 'dependencies'],
  est: ['估时', '预估', '估算', 'est', 'estimate', '预计'],
  evidence: ['证据指针', '证据', '证据文件', 'evidence', 'evidenceptr'],
  completed: ['完成时间', 'completedat', 'completed', '完成'],
})

/** 去掉 markdown 粗体/行内代码标记，保留原文其余字符。 */
function stripMarkdownMarks(text) {
  return String(text ?? '').replace(/\*\*/g, '').trim()
}

/** 表头单元归一（去标记/反引号/空白/小写）。 */
function normalizeHeaderCell(cell) {
  return stripMarkdownMarks(cell).replace(/`/g, '').replace(/\s+/g, '').toLowerCase()
}

/** 行内是否有 `##` 级标题（用于划区）。 */
function isHeadingLevel(text, level) {
  const match = /^(#{1,6})\s+/.exec(String(text ?? ''))
  return match !== null && match[1].length === level
}

/** 是否 markdown 表格行。 */
function isTableLine(line) {
  return String(line ?? '').trim().startsWith('|')
}

/** 解析一个 markdown 表格行 → 单元格数组（行内含转义 `\|` 不计分隔）。 */
function splitTableRow(line) {
  const text = String(line ?? '').trim()
  if (!text.startsWith('|')) return undefined
  let inner = text.slice(1)
  if (inner.endsWith('|')) inner = inner.slice(0, -1)
  const cells = []
  let current = ''
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index]
    if (char === '\\' && inner[index + 1] === '|') {
      current += '|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

/** 是否分隔行（`|---|:--:|`）。 */
function isTableSeparatorRow(cells) {
  return Array.isArray(cells) && cells.length > 0
    && cells.every(cell => SCOPE_TABLE_SEPARATOR_RE.test(String(cell ?? '').trim()))
}

/**
 * 识别表头行 → `{[role]: index}` 列映射；不是任务表表头 ⇒ undefined。
 * 要求至少同时识别出 key 与 title 列（否则视为普通表格行）。
 */
function headerColumnMapOf(cells) {
  if (!Array.isArray(cells) || cells.length === 0) return undefined
  const normalized = cells.map(normalizeHeaderCell)
  const map = {}
  for (const [role, aliases] of Object.entries(SCOPE_TABLE_HEADER_ALIASES)) {
    const index = normalized.findIndex(cell => aliases.includes(cell))
    if (index >= 0) map[role] = index
  }
  if (map.key === undefined || map.title === undefined) return undefined
  return map
}

/** 解析依赖列（**机器可读**：key / `gate:<name>` / `resource:<name>`；自然语言 ⇒ needsReview）。 */
function parseScopeDepsCell(cell, itemKey, context = {}) {
  const raw = stripMarkdownMarks(cell).replace(/`/g, '').trim()
  const out = { deps: [], gates: [], resources: [], needsReview: false, reviewText: '', diagnostics: [] }
  if (raw === '' || SCOPE_PLACEHOLDER_RE.test(raw)) return out
  let work = raw
  // ① 显式 gate:/resource: 伪依赖（ASCII 名；允许 . _ : -）
  for (const match of work.matchAll(/(?:^|[\s,，、;；/（(])(gate|resource)[:：]([A-Za-z0-9][A-Za-z0-9._:-]{0,79})(?=$|[\s,，、;；/）)])/gi)) {
    const kind = match[1].toLowerCase()
    const name = match[2]
    if (kind === 'gate') out.gates.push(name)
    else out.resources.push(name)
    work = work.replace(match[0], ' ')
  }
  // ② 括号内容只做说明，不参与 item key 解析（防「（避免与 A4 冲突）」把 A4 误当依赖）
  work = work.replace(/[（(][^）)]*[）)]/g, ' ')
  // ③ item key 依赖（严格 A1…E3 形状）
  const keys = []
  for (const match of work.matchAll(/(?:^|[\s,，、;；/])([A-Z]{1,2}\d{1,3})(?=$|[\s,，、;；/])/g)) {
    const key = match[1]
    if (!keys.includes(key)) keys.push(key)
    work = work.replace(match[0], ' ')
  }
  out.deps = keys
  // ④ 自然语言剩余 ⇒ 不猜：标 needsReview（create 预览上报，lead 补 deps/gates 并写回文档）
  const prose = work.replace(SCOPE_PLACEHOLDER_RE, ' ').trim()
  if (!SCOPE_PUNCT_ONLY_RE.test(prose)) {
    out.needsReview = true
    out.reviewText = raw
    out.diagnostics.push({
      code: SCOPE_NEEDS_REVIEW_CODE,
      level: 'warn',
      key: itemKey,
      line: context.line,
      message: `任务 ${itemKey} 的「依赖」列不是机器可读依赖（${raw}）⇒ 标 needsReview（⛔ 不猜 ready；秘书用 scope_update 补 deps/gates 并写回源文档）`,
    })
  }
  return out
}

/** 解析 scope 源文档里「一、全量任务清单」区段（返回 [start, end) 行下标）。 */
function findScopeTaskRegion(lines) {
  let start = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (SCOPE_SECTION_HEADING_RE.test(lines[index])) {
      start = index
      break
    }
  }
  if (start < 0) return undefined
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (isHeadingLevel(lines[index], 2)) {
      end = index
      break
    }
  }
  return { start, end }
}

/** 解析 §二「串行硬约束」行 ⇒ `{keys, text}`（限定 §二区内；找不到再全量扫一次）。 */
function findHardResourceConstraint(lines) {
  let depStart = -1
  for (let index = 0; index < lines.length; index += 1) {
    if (SCOPE_DEP_SECTION_RE.test(lines[index])) {
      depStart = index
      break
    }
  }
  const scan = (from, to) => {
    for (let index = from; index < to; index += 1) {
      const line = String(lines[index] ?? '')
      if (!/(串行硬约束|互斥)/.test(line)) continue
      const keys = []
      for (const match of line.matchAll(/(?:^|[^A-Za-z0-9])([A-Z]{1,2}\d{1,3})(?=$|[^0-9])/g)) {
        if (!keys.includes(match[1])) keys.push(match[1])
      }
      if (keys.length > 0) return { keys, text: stripMarkdownMarks(line) }
    }
    return undefined
  }
  if (depStart >= 0) {
    let depEnd = lines.length
    for (let index = depStart + 1; index < lines.length; index += 1) {
      if (isHeadingLevel(lines[index], 2)) {
        depEnd = index
        break
      }
    }
    const found = scan(depStart, depEnd)
    if (found !== undefined) return found
  }
  return scan(0, lines.length)
}

/**
 * 解析授权范围源文档（scope source markdown）的「一、全量任务清单」区。
 *
 * @param {string} text 源文档全文
 * @param {{file?:string}} [context] 来源文件（只写进 item.source 指针/诊断；本函数零 IO）
 * @returns {{ok:true, file:string, items:Array<object>, hash:string, sha256:string, bytes:number,
 *   sections:Array<object>, resources:string[], gates:Array<object>, diagnostics:Array<object>,
 *   needsReview:string[]} | {ok:false, code:string, message:string, diagnostics?:Array<object>}}
 */
export function parseScopeMarkdown(text, context = {}) {
  const diagnostics = []
  try {
    const value = String(text ?? '')
    if (value.trim() === '') return { ok: false, code: 'scope/empty', message: 'scope source file is empty' }
    const file = typeof context.file === 'string' ? context.file : ''
    const lines = value.split(/\r?\n/)
    const region = findScopeTaskRegion(lines)
    if (region === undefined) {
      return {
        ok: false,
        code: 'scope/no-task-section',
        message: '未找到「一、全量任务清单」`##` 标题区（只解析任务清单区，⛔ 不误收其它节）',
      }
    }
    const sections = []
    const items = []
    const seenKeys = new Map()
    let currentSection
    /** 当前生效的表头列映射（遇到非表格行 / 新分节 重置；由表头行确定）。 */
    let activeColumns
    for (let index = region.start + 1; index < region.end; index += 1) {
      const line = lines[index]
      const sub = SCOPE_SUBSECTION_RE.exec(line)
      if (sub !== null) {
        currentSection = {
          letter: sub[1].toUpperCase(),
          title: stripMarkdownMarks(sub[2] ?? '') || sub[1].toUpperCase(),
          line: index + 1,
          rows: 0,
        }
        sections.push(currentSection)
        activeColumns = undefined
        continue
      }
      if (!isTableLine(line)) {
        // 非表格行（空行保留当前表头；正文/分隔线 ⇒ 表格结束）
        if (String(line ?? '').trim() !== '') activeColumns = undefined
        continue
      }
      const cells = splitTableRow(line)
      if (cells === undefined) continue
      if (isTableSeparatorRow(cells)) continue
      // 表头行 ⇒ 建立列映射（⛔ 只认任务表表头；其它表头不当作任务行）
      const headerMap = headerColumnMapOf(cells)
      if (headerMap !== undefined) {
        activeColumns = headerMap
        continue
      }
      const keyCell = stripMarkdownMarks(cells[(activeColumns?.key) ?? 0]).replace(/\s+/g, '')
      if (!SCOPE_SOURCE_KEY_RE.test(keyCell)) {
        // 表头/说明/裁定行（如 §五 同名键行）⇒ 跳过并记诊断（不当作任务行）
        diagnostics.push({
          code: 'scope/row-skipped',
          level: 'info',
          line: index + 1,
          message: `表格行首列不是任务 key（${keyCell || '(空)'}）⇒ 跳过（非任务清单数据行）`,
        })
        continue
      }
      if (seenKeys.has(keyCell)) {
        diagnostics.push({
          code: 'scope/duplicate-key',
          level: 'warn',
          key: keyCell,
          line: index + 1,
          message: `任务 key ${keyCell} 重复出现（首次在第 ${seenKeys.get(keyCell)} 行）⇒ 标 needsReview、不占原 key`,
        })
        items.push(buildNeedsReviewItem({ key: `${keyCell}@L${index + 1}`, cells, section: currentSection?.letter ?? '', line: index + 1, reviewReasons: [`duplicate-key:${keyCell}`] }))
        continue
      }
      seenKeys.set(keyCell, index + 1)
      const parsed = parseScopeTaskRow({
        key: keyCell,
        cells,
        columns: activeColumns,
        section: currentSection?.letter ?? '',
        line: index + 1,
      })
      if (parsed === undefined) continue
      items.push(parsed)
      if (currentSection) currentSection.rows += 1
      diagnostics.push(...(parsed.diagnostics ?? []))
      delete parsed.diagnostics
    }
    if (items.length === 0) {
      return { ok: false, code: 'scope/no-items', message: '任务清单区没有解析出任何任务行', diagnostics }
    }
    // §二 串行硬约束 ⇒ resource
    const hard = findHardResourceConstraint(lines)
    const resources = []
    if (hard !== undefined) {
      resources.push(SCOPE_HARD_RESOURCE_NAME)
      for (const item of items) {
        if (hard.keys.includes(item.key)) item.resource = SCOPE_HARD_RESOURCE_NAME
      }
      diagnostics.push({
        code: 'scope/resource-from-hard-constraint',
        level: 'info',
        message: `§二串行硬约束「${hard.text}」⇒ ${hard.keys.join('/')} resource=${SCOPE_HARD_RESOURCE_NAME}`,
      })
    } else {
      diagnostics.push({ code: 'scope/no-resource-constraint', level: 'info', message: '未在 §二找到「串行硬约束/互斥」行 ⇒ 不派生 resource' })
    }
    // 声明式 gates / resources（显式 `gate:`/`resource:` 依赖 ⇒ 必须在 scope 里声明；create 硬校验）
    const declaredGates = []
    const declaredResources = [...resources]
    for (const item of items) {
      for (const name of item._declaredGates ?? []) {
        if (!declaredGates.some(gate => gate.name === name)) {
          declaredGates.push({
            name,
            sourceText: item._gateSourceTexts?.[name] ?? '',
            declaredBy: 'source-parse',
            declaredAt: null,
            doneAt: null,
            evidence: [],
          })
        }
      }
      for (const name of item._declaredResources ?? []) {
        if (!declaredResources.includes(name)) declaredResources.push(name)
      }
    }
    for (const item of items) {
      delete item._declaredGates
      delete item._declaredResources
      delete item._gateSourceTexts
    }
    const needsReview = items.filter(item => item.needsReview === true).map(item => item.key)
    return {
      ok: true,
      file,
      items,
      hash: sha256Text(value),
      sha256: sha256Text(value),
      bytes: Buffer.byteLength(value, 'utf8'),
      sections,
      resources: declaredResources,
      gates: declaredGates,
      diagnostics,
      needsReview,
    }
  } catch (error) {
    return {
      ok: false,
      code: 'scope/parse-failed',
      message: error instanceof Error ? error.message : String(error),
      diagnostics,
    }
  }
}

/** 构造 needsReview 行（结构无法识别/重复 key；⛔ 不猜字段、不静默丢）。 */
function buildNeedsReviewItem({ key, cells, section, line, reviewReasons }) {
  const rawCells = Array.isArray(cells) ? cells.map(cell => stripMarkdownMarks(cell)) : []
  const title = rawCells.find((cell, index) => index > 0 && cell !== '') ?? key
  return {
    key,
    title,
    section,
    line,
    statusText: '',
    deps: [],
    done: false,
    needsReview: true,
    reviewReasons,
    rawCells,
    diagnostics: [{
      code: SCOPE_NEEDS_REVIEW_CODE,
      level: 'warn',
      key,
      line,
      message: `任务行 ${key} 结构不可识别（${reviewReasons.join('/')}）⇒ 标 needsReview（⛔ 不猜；预览期由秘书补口径）`,
    }],
  }
}

/**
 * 解析单条任务行 → item。
 * 有表头映射时按列名取值；无表头（异常结构）按列数兜底并标 needsReview。
 * @returns {object|undefined}
 */
function parseScopeTaskRow({ key, cells, columns, section, line }) {
  const diagnostics = []
  const valueOf = (role, fallbackIndex) => {
    if (columns !== undefined && columns[role] !== undefined) return cells[columns[role]] ?? ''
    return fallbackIndex === undefined ? '' : (cells[fallbackIndex] ?? '')
  }
  let titleCell
  let statusCell = ''
  let depsCell = ''
  let estCell = ''
  let evidenceCell = ''
  let completedCell = ''
  let needsReview = false
  const reviewReasons = []
  if (columns !== undefined) {
    titleCell = valueOf('title', 1)
    statusCell = valueOf('status')
    depsCell = valueOf('deps')
    estCell = valueOf('est')
    evidenceCell = valueOf('evidence')
    completedCell = valueOf('completed')
  } else if (section === 'E' && cells.length >= 3) {
    // 无表头兜底：E 节 3 列 = [#, 任务, 完成时间]
    titleCell = cells[1] ?? ''
    completedCell = cells[2] ?? ''
  } else if (cells.length >= 6) {
    titleCell = cells[1] ?? ''
    statusCell = cells[2] ?? ''
    depsCell = cells[3] ?? ''
    estCell = cells[4] ?? ''
    evidenceCell = cells.slice(5).join(' ')
  } else if (cells.length === 5) {
    titleCell = cells[1] ?? ''
    statusCell = cells[2] ?? ''
    depsCell = cells[3] ?? ''
    estCell = cells[4] ?? ''
  } else if (cells.length === 4) {
    titleCell = cells[1] ?? ''
    statusCell = cells[2] ?? ''
    depsCell = cells[3] ?? ''
    needsReview = true
    reviewReasons.push('row-shape:4-cols')
  } else {
    return buildNeedsReviewItem({ key, cells, section, line, reviewReasons: ['row-shape'] })
  }
  const title = stripMarkdownMarks(titleCell).replace(/`/g, '')
  if (title === '') return buildNeedsReviewItem({ key, cells, section, line, reviewReasons: ['empty-title'] })
  const statusText = stripMarkdownMarks(statusCell)
  const deps = parseScopeDepsCell(depsCell, key, { line })
  if (deps.needsReview) {
    needsReview = true
    reviewReasons.push(`dep-unclear:${deps.reviewText}`)
  }
  diagnostics.push(...deps.diagnostics)
  const est = stripMarkdownMarks(estCell).replace(/`/g, '')
  const evidencePtr = stripMarkdownMarks(evidenceCell).replace(/`/g, '')
  const completedAt = stripMarkdownMarks(completedCell).replace(/`/g, '')
  const done = completedAt !== ''
    ? true
    : (SCOPE_DONE_MARK_RE.test(statusText) || SCOPE_DONE_INLINE_RE.test(statusText))
  const sourceNeedsUser = SCOPE_NEEDS_USER_TEXT_RE.test(statusText)
  if (done && completedAt === '') {
    diagnostics.push({ code: 'scope/source-done', level: 'info', key, line, message: `任务 ${key} 源文档状态含完成标记 ⇒ source-done（仅无票时作完成事实）` })
  }
  if (completedAt !== '') {
    diagnostics.push({ code: 'scope/source-done', level: 'info', key, line, message: `任务 ${key} 源文档「完成时间」= ${completedAt} ⇒ source-done` })
  }
  if (sourceNeedsUser) {
    diagnostics.push({ code: 'scope/source-needs-you', level: 'warn', key, line, message: `任务 ${key} 源文档状态含 needs_you ⇒ 派生 needsUser(reason:source-needs-you)` })
  }
  if (needsReview) {
    diagnostics.push({ code: SCOPE_NEEDS_REVIEW_CODE, level: 'warn', key, line, message: `任务 ${key} 标 needsReview（${reviewReasons.join('/')}）：⛔ 不猜 ready，预览/面板上报，秘书补口径` })
  }
  return {
    key,
    title,
    section,
    line,
    // ⛔ 不产出 `status`：`statusText` 只是源文档原文（供核对/预览），状态全派生。
    statusText,
    // 依赖 token 全量保留（item key + `gate:<name>` + `resource:<name>`；派生/校验同源）
    deps: [
      ...deps.deps,
      ...deps.gates.map(name => `${SCOPE_GATE_DEP_PREFIX}${name}`),
      ...deps.resources.map(name => `${SCOPE_RESOURCE_DEP_PREFIX}${name}`),
    ],
    ...(deps.gates.length > 0 ? { _declaredGates: deps.gates } : {}),
    ...(deps.resources.length > 0 ? { _declaredResources: deps.resources } : {}),
    ...(deps.gates.length > 0
      ? { _gateSourceTexts: Object.fromEntries(deps.gates.map(name => [name, stripMarkdownMarks(depsCell)])) }
      : {}),
    ...(est !== '' && !SCOPE_PLACEHOLDER_RE.test(est) ? { est } : {}),
    ...(evidencePtr !== '' && !SCOPE_PLACEHOLDER_RE.test(evidencePtr) ? { evidencePtr } : {}),
    done,
    ...(completedAt !== '' ? { completedAt } : {}),
    ...(sourceNeedsUser ? { sourceNeedsUser: true } : {}),
    ...(needsReview ? { needsReview: true, reviewReasons } : {}),
    diagnostics,
  }
}

/**
 * 早期版本 R2 W3：
 * 步骤 → **指针式任务卡**（长口径不内嵌）。
 *
 * 旧实现把 `step.task`（计划段落正文，clip 2400 字符）整段塞进卡里 ⇒ 单卡可到 ~5–7KB（p90 超 4KB）。
 * 新实现只留：`【作业卡】<file> §<heading>（第 N 行）` 指针 + 本环任务 + "先打开并读该文件对应段落"
 * + 判据/证据/禁区固定要求行；正文由执行者按指针现场读（decorate.js 既有"作业卡"口径）。
 *
 * 保留（既有测试/执行语义依赖）：`【作业卡】`、`第 i/`、`先打开并读该文件` 短语；
 * `source:{file,heading,line,index,total}` 追踪字段**不变**（链仍可追踪到文件）。
 * 单卡恒 ≤ `CARD_SIZE_LIMIT_BYTES`（模板构建超限 ⇒ 结构化拒绝；渲染兜底仍保三段要求行）。
 */
function pointerOfStep(step, plan) {
  const rawFile = typeof step?.source?.file === 'string' && step.source.file !== ''
    ? step.source.file
    : (typeof plan?.file === 'string' ? plan.file : '')
  const base = String(rawFile).replace(/\\/g, '/')
  // dir 模式：source.file 只是文件名，补上目录前缀（指针仍为工作区相对路径）。
  const file = plan?.mode === 'dir' && typeof plan?.file === 'string' && plan.file !== '' && !base.includes('/')
    ? `${String(plan.file).replace(/\\/g, '/')}/${base}`
    : base
  const heading = String(step?.source?.heading ?? step?.title ?? '').trim()
  const line = Number.isInteger(step?.source?.line) ? step.source.line : undefined
  const clippedHeading = heading.length > 160 ? `${heading.slice(0, 159)}…` : heading
  return `${file}${clippedHeading === '' ? '' : ` §${clippedHeading}`}${line === undefined ? '' : `（第 ${line} 行）`}`
}

/** 指针不可校验（白名单外路径）时的渲染兜底：语义与模板卡一致，恒 ≤4096B。 */
function fallbackPointerCardOf(pointer, title, index, total) {
  const lines = [
    `【作业卡】${pointer}`,
    `本环任务：${String(title ?? '').trim().slice(0, 120) || '见来源段落'}`,
    `执行要求（任务链第 ${index}/${total} 步）：先打开并读该文件对应段落（行号会漂移，认内容不认数字），严格按计划/施工卡里写的做；只做本步。`,
    `判据：${CARD_DEFAULT_SECTIONS.criteria}`,
    `证据：${CARD_DEFAULT_SECTIONS.evidence}`,
    `禁区：${CARD_DEFAULT_SECTIONS.forbidden}`,
  ]
  const text = lines.join('\n')
  if (cardByteSize(text) <= CARD_SIZE_LIMIT_BYTES) return text
  // 极端兜底（路径/标题超长）：先压缩指针行，仍保判据/证据/禁区三段要求行。
  return [clip(text.split('\n')[0], 400), ...lines.slice(1)].join('\n').slice(0, CARD_SIZE_LIMIT_BYTES)
}

/**
 * 生成链步骤（给 createChain 用）：把 body 拼成可执行的任务说明，并把来源写进 description。
 * @param {Array<object>} steps parsePlanText/parseCardFiles 的步骤
 * @param {{file?:string, mode?:string, dir?:string}} plan
 */
export function stepsToChainTasks(steps, plan = {}) {
  const list = Array.isArray(steps) ? steps : []
  return list.map((step, index) => {
    const file = step.source?.file ?? plan.file ?? ''
    const pointer = pointerOfStep(step, plan)
    const title = String(step.title ?? `第 ${index + 1} 步`)
    const built = buildExecutorCardTemplate({
      pointer,
      title,
      note: `执行要求（任务链第 ${index + 1}/${list.length} 步）：先打开并读该文件对应段落（行号会漂移，认内容不认数字），严格按计划/施工卡里写的做；只做本步。`,
      criteria: CARD_DEFAULT_SECTIONS.criteria,
      evidence: CARD_DEFAULT_SECTIONS.evidence,
      forbidden: CARD_DEFAULT_SECTIONS.forbidden,
    })
    return {
      title: String(step.title ?? `第 ${index + 1} 步`).slice(0, 120),
      task: built.ok ? built.text : fallbackPointerCardOf(pointer, title, index + 1, list.length),
      delivery: `按 ${file} 的计划执行本步；证据写相对路径；不要动工作目录以外文件。`,
      source: {
        file,
        heading: step.source?.heading,
        line: step.source?.line,
        index: index + 1,
        total: list.length,
        ...(plan.mode ? { mode: plan.mode } : {}),
      },
    }
  })
}
