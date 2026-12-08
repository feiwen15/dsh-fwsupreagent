import { textOf } from './status-normalize.js'
/**
 * worker-text-report.js — 早期版本 / 0.6.35 Ring1 A④
 *
 * **「report 不可用 ⇒ 最终消息结构化文本兜底」的解析半件**（纯函数，零依赖，永不抛）。
 *
 * 背景（按用户要求）。
 * 修复主轴是 A①（身份解析：派生 id/别名/可选 ticketId，见 ticket-identity.js / tools-worker.js /
 * index.js 的 worker 身份解析器）；本模块是**兜底通道**：
 *  - 执行者提示词（`decorate.js` DEFAULT_WORKER_PROMPT / `workers.js` buildTaskCard）要求：report 工具
 * 失败时不要静默/不要编造，在最终消息末尾输出固定标记的**结构化文本报告**；
 *  - 宿主 settle 处理器（`index.js` createSettledProcessor）用本模块把该文本解析成
 *    `{summary, files, tests, evidence}` 并入合成 report ⇒ 门禁/审阅/完成报告仍能拿到 tests/evidence 入账。
 *
 * 文本格式（键大小写不敏感、允许 `- key:` 形式；列表键可用 JSON 数组或逗号/、/;分隔的单行；
 * `suggestions` 可单行 JSON 或跨行 JSON 数组）：
 * ```
 * 【执行者文本报告】
 * summary: 一句话结果（≤600 字）
 * files: a.js, b.md
 * tests: [{"cmd":"node --test ...","exit":0,"output":"831/831 pass"}]
 * evidence: _tmp/x/report.txt
 * suggestions: [{"problem":"…","evidence":["plugin/a.js:12"],"impact":"…","fix":"…","priority":"P1","domain":"plugin"}]
 * ```
 *
 * 约束：只解析「已记录」内容，不造数；解析失败/无标记 ⇒ `{found:false}`，宿主保持原合成逻辑。
 * b（F9-E E3）：文本兜底也解析 `suggestions[]`（原解析器只认
 * summary/files/tests/evidence/nextSteps ⇒ 建议被静默丢弃）。**证据校验仍由 host 唯一入口
 * `normalizeReportSuggestions` 做**（无证据 ⇒ 拒收 + `ticket.result.suggestionsRejected` 留痕），
 * 本模块只做结构解析（不伪造、不替身校验）。
 */

/** 主标记（提示词与解析共用；改这里必须同步 decorate.js / workers.js 提示词）。 */
export const TEXT_REPORT_MARKER = '【执行者文本报告】'
/** 兼容旧/变体标记（宽松识别，避免模型微调格式就失效）。 */
const TEXT_REPORT_MARKER_ALIASES = Object.freeze(['【执行者文本报告】', '【结构化工单报告】', '【执行者报告｜结构化】'])

/** 解析上限（防超长注入/刷屏）。 */
export const TEXT_REPORT_LIMITS = Object.freeze({ tests: 20, files: 40, evidence: 40, summary: 600, suggestions: 20 })

const MAX_SCAN_LINES = 120
/** suggestions 跨行 JSON 的最多续行（有界；超限放弃）。 */
const MAX_SUGGESTION_CONTINUATION_LINES = 60

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 去引号（列表项允许 "a,b" 或 'a' 形式）。 */
function stripQuotes(value) {
  const text = String(value ?? '').trim()
  if (text.length >= 2 && ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))) {
    return text.slice(1, -1).trim()
  }
  return text
}

/** 单行列表拆分：优先 JSON 数组，其次逗号/、/;分隔；去重保序、去空。 */
function parseListValue(raw) {
  const text = textOf(raw)
  if (text === '') return []
  const items = []
  const json = text.startsWith('[')
    ? (() => {
      try {
        const parsed = JSON.parse(text)
        return Array.isArray(parsed) ? parsed : undefined
      } catch {
        return undefined
      }
    })()
    : undefined
  if (json !== undefined) {
    for (const item of json) {
      const value = stripQuotes(typeof item === 'string' ? item : (isObject(item) ? (item.path ?? item.text ?? '') : ''))
      if (value !== '') items.push(value)
    }
  } else {
    for (const part of text.split(/[,，;；、]/)) {
      const value = stripQuotes(part)
      if (value !== '') items.push(value)
    }
  }
  const seen = new Set()
  const out = []
  for (const item of items) {
    if (seen.has(item)) continue
    seen.add(item)
    out.push(item)
  }
  return out
}

/** tests 行解析：只收 JSON 数组里结构合法的 `{cmd, exit[, output]}`（不造数：缺 cmd/exit 丢弃）。 */
function parseTestsValue(raw) {
  const text = textOf(raw)
  if (text === '' || !text.startsWith('[')) return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const out = []
  for (const row of parsed) {
    if (!isObject(row)) continue
    const cmd = textOf(row.cmd)
    if (cmd === '') continue
    const exit = Number.isFinite(row.exit) ? row.exit : (typeof row.exit === 'string' && /^-?\d+$/.test(row.exit.trim()) ? Number(row.exit.trim()) : undefined)
    if (exit === undefined) continue
    out.push({ cmd, exit, ...(textOf(row.output) === '' ? {} : { output: textOf(row.output).slice(0, 4000) }) })
    if (out.length >= TEXT_REPORT_LIMITS.tests) break
  }
  return out
}

/**
 * suggestions 解析（b）：只收 JSON 数组里的对象行（结构不合法 ⇒ 丢弃该行；⛔ 不补造字段）。
 * 证据必带校验不在这里（host `normalizeReportSuggestions` 唯一入口；无证据 ⇒ 拒收留痕）。
 * @param {unknown} raw 单行/跨行 JSON 文本，或已解析数组
 * @returns {object[]}
 */
function parseSuggestionsValue(raw) {
  if (Array.isArray(raw)) return raw.filter(isObject).slice(0, TEXT_REPORT_LIMITS.suggestions).map((row) => ({ ...row }))
  const text = textOf(raw)
  if (text === '' || !text.startsWith('[')) return []
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  return parsed.filter(isObject).slice(0, TEXT_REPORT_LIMITS.suggestions).map((row) => ({ ...row }))
}

/** 尝试把文本解析成 suggestions 数组（跨行拼接用；失败 ⇒ undefined）。 */
function tryParseSuggestionsArray(text) {
  const value = textOf(text)
  if (value === '' || !value.startsWith('[') || !value.endsWith(']')) return undefined
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * 解析执行者最终消息里的结构化文本报告（A④ 兜底；b 起含 suggestions[]）。永不抛。
 *
 * @param {unknown} text 执行者最终消息全文
 * @returns {{found:boolean, marker?:string, summary?:string, files?:string[], tests?:object[], evidence?:string[],
 *   nextSteps?:string[], suggestions?:object[]}}
 */
export function parseWorkerTextReport(text) {
  try {
    const body = typeof text === 'string' ? text : ''
    if (body === '' || !TEXT_REPORT_MARKER_ALIASES.some((marker) => body.includes(marker))) return { found: false }
    const lines = body.split(/\r?\n/)
    let start = -1
    let marker = ''
    for (let index = 0; index < lines.length; index += 1) {
      const matched = TEXT_REPORT_MARKER_ALIASES.find((candidate) => lines[index].includes(candidate))
      if (matched !== undefined) { start = index; marker = matched; break }
    }
    if (start < 0) return { found: false }
    const fields = {}
    const scanEnd = Math.min(lines.length, start + 1 + MAX_SCAN_LINES)
    for (let index = start + 1; index < scanEnd; index += 1) {
      const line = lines[index].trim()
      if (line === '' || line === '```' || TEXT_REPORT_MARKER_ALIASES.some((candidate) => line.includes(candidate)) && index !== start) continue
      const matched = /^(?:[-*]\s*)?([A-Za-z][A-Za-z0-9_]*)\s*[:：]\s*(.*)$/.exec(line)
      if (matched === null) continue
      const key = matched[1].toLowerCase()
      const value = matched[2].trim()
      // b：suggestions 允许单行 JSON 或跨行 JSON 数组（有界续行；解析失败保留原文本由下面丢弃）。
      if (key === 'suggestions') {
        let buffer = value
        let parsed = tryParseSuggestionsArray(buffer)
        let cursor = index + 1
        const limit = Math.min(scanEnd, index + 1 + MAX_SUGGESTION_CONTINUATION_LINES)
        while (parsed === undefined && cursor < limit) {
          const nextLine = lines[cursor].trim()
          if (nextLine !== '') buffer = buffer === '' ? nextLine : `${buffer}\n${nextLine}`
          parsed = tryParseSuggestionsArray(buffer)
          cursor += 1
        }
        fields.suggestions = parsed ?? value
        if (parsed !== undefined) index = cursor - 1
        continue
      }
      if (value === '') continue
      fields[key] = value
    }
    const summary = textOf(fields.summary)
    const files = parseListValue(fields.files).slice(0, TEXT_REPORT_LIMITS.files)
    const evidence = parseListValue(fields.evidence).slice(0, TEXT_REPORT_LIMITS.evidence)
    const tests = parseTestsValue(fields.tests)
    const nextSteps = parseListValue(fields.nextsteps).slice(0, 20)
    const suggestions = parseSuggestionsValue(fields.suggestions)
    const found = summary !== '' || files.length > 0 || tests.length > 0 || evidence.length > 0 || suggestions.length > 0
    if (!found) return { found: false }
    return {
      found: true,
      marker,
      ...(summary === '' ? {} : { summary: summary.slice(0, TEXT_REPORT_LIMITS.summary) }),
      ...(files.length === 0 ? {} : { files }),
      ...(tests.length === 0 ? {} : { tests }),
      ...(evidence.length === 0 ? {} : { evidence }),
      ...(nextSteps.length === 0 ? {} : { nextSteps }),
      ...(suggestions.length === 0 ? {} : { suggestions }),
    }
  } catch {
    return { found: false }
  }
}

/** 合成 report 的「通用摘要」判断（这些是 settle 处占位文案，可被文本报告覆盖）。 */
const GENERIC_SUMMARY_RE = /^(执行者完成（无摘要，详见子会话）|执行者结束但无输出（详见子会话）)$/

/**
 * 把解析出的文本报告并入 settle 合成 report（A④ 兜底；只并**已记录**字段，不造数）。
 * 已有 tests/evidence/files 优先保留（不覆盖真实 report 通道数据），只补空。
 * @param {object} report 合成 report（`{state, summary, ...}`）
 * @param {object} parsed parseWorkerTextReport 的返回
 * @returns {object} 新 report（不修改入参）
 */
export function mergeWorkerTextReport(report, parsed) {
  const base = isObject(report) ? { ...report } : {}
  const extra = isObject(parsed) && parsed.found === true ? parsed : undefined
  if (extra === undefined) return base
  const currentSummary = textOf(base.summary)
  if ((currentSummary === '' || GENERIC_SUMMARY_RE.test(currentSummary)) && textOf(extra.summary) !== '') {
    base.summary = textOf(extra.summary).slice(0, TEXT_REPORT_LIMITS.summary)
  }
  const mergeUnique = (current, incoming) => {
    const rows = [...(Array.isArray(current) ? current : [])]
    const seen = new Set(rows.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))))
    for (const item of Array.isArray(incoming) ? incoming : []) {
      const key = typeof item === 'string' ? item : JSON.stringify(item)
      if (seen.has(key)) continue
      seen.add(key)
      rows.push(item)
    }
    return rows
  }
  if (Array.isArray(extra.files) && extra.files.length > 0) base.files = mergeUnique(base.files, extra.files)
  if (Array.isArray(extra.evidence) && extra.evidence.length > 0) base.evidence = mergeUnique(base.evidence, extra.evidence)
  if (Array.isArray(extra.tests) && extra.tests.length > 0 && !(Array.isArray(base.tests) && base.tests.length > 0)) {
    base.tests = extra.tests.map((row) => ({ ...row }))
  }
  if (Array.isArray(extra.nextSteps) && extra.nextSteps.length > 0) base.nextSteps = mergeUnique(base.nextSteps, extra.nextSteps)
  // b：文本兜底 suggestions 并入合成 report（host 统一 normalize/reject；这里只做去重与上限）。
  if (Array.isArray(extra.suggestions) && extra.suggestions.length > 0) {
    const rows = Array.isArray(base.suggestions) ? [...base.suggestions] : []
    const seen = new Set(rows.map((row) => JSON.stringify(row)))
    for (const row of extra.suggestions) {
      const key = JSON.stringify(row)
      if (seen.has(key)) continue
      seen.add(key)
      rows.push({ ...row })
      if (rows.length >= TEXT_REPORT_LIMITS.suggestions) break
    }
    base.suggestions = rows
  }
  return base
}
