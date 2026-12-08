/**
 * text-encoding.js — 早期版本 / 0.6.35 Ring3 P1(4)
 *
 * 背景（早期版本 scope P1(4)）：按用户要求，要求排查编码链、
 * 统一 UTF-8、并对非法替换字符 U+FFFD 做检测/告警。
 *
 * 本模块**只做检测/告警**（纯函数、零 IO、零 `@deepseek-ai/*` import），**不改写任何既有文本**
 * （不误伤：只统计与采样，是否处置由调用方决定）：
 *  - `countReplacementChars` / `detectReplacementChars`：U+FFFD（U+FFFD 是 UTF-8 解码遇到非法字节时
 *    Node/Buffer 的有损替换字符）统计 + 上下文采样；
 *  - `detectBom` / `looksLikeUtf16le`：识别 UTF-8/UTF-16LE/UTF-16BE BOM 与"UTF-16LE 被当字节"的特征；
 *  - `describeEncodingIssue`：`{code,count,samples,hint}` 供 trace/审计事件使用（null ⇒ 未检出）。
 *
 * 【已核实】证据（ring3 排查，见 `早期证据目录` §P1(4)）：
 *  1) `fw-supreagent/assets/早期编号/03b-state-detail.log` 首字节 `FF FE`（UTF-16LE BOM），
 * 长度 22056B：这是 PowerShell `>`/`Out-File` 在 Windows PowerShell 5.1 下的默认 UTF-16LE 输出，
 * 被任何"按 UTF-8 读文本"的工具读取 ⇒ 满屏 U+FFFD（该文件 791 处）。assets 复制本身是 `copyFile`
 * 字节保真（不是插件改坏），坏在**读取方假设 UTF-8**；
 *  2) 插件自身所有文本读写点已显式 utf8（`readFileSync(...,'utf8')` / `buffer.toString('utf8')` /
 *     `writeFileSync(...,'utf8')`）；`gates.js#hashFile` 用 Buffer 做二进制 sha256（正确，不是文本解码）；
 *  3) 因此 `U+FFFD U+FFFD 2` 的**可复现机制**是：非 UTF-8 字节（如 `0x80 0x80 0x32 0x00`）按 UTF-8 解码 ⇒ `U+FFFD U+FFFD 2` + NUL；
 * 但插件**没有**一条可复现的写路径会自己产生它 ⇒ 报告标【推断】：更可能来自上游内容
 *     （终端/PowerShell UTF-16 输出被粘贴进 summary/报告）。
 */

/** U+FFFD（REPLACEMENT CHARACTER）。 */
const REPLACEMENT_CHAR = '\uFFFD'

/** 常见 BOM（字节序列）。 */
const BOMS = Object.freeze({
  'utf-8': Object.freeze([0xef, 0xbb, 0xbf]),
  'utf-16le': Object.freeze([0xff, 0xfe]),
  'utf-16be': Object.freeze([0xfe, 0xff]),
})

const isText = (value) => typeof value === 'string'

/** 统计 U+FFFD 个数（非字符串 ⇒ 0）。 */
export function countReplacementChars(text) {
  if (!isText(text) || text === '') return 0
  let count = 0
  let index = text.indexOf(REPLACEMENT_CHAR)
  while (index >= 0) {
    count += 1
    index = text.indexOf(REPLACEMENT_CHAR, index + 1)
  }
  return count
}

/**
 * 检测 U+FFFD 并采样上下文（默认 3 段、每段前后 20 字符；换行折成 `\\n` 便于单行审计）。
 * @param {unknown} text
 * @param {{sampleLimit?: number, contextChars?: number}} [options]
 * @returns {{count: number, samples: string[]}}
 */
export function detectReplacementChars(text, options = {}) {
  const o = options !== null && typeof options === 'object' ? options : {}
  const sampleLimit = Number.isInteger(o.sampleLimit) && o.sampleLimit >= 0 ? o.sampleLimit : 3
  const contextChars = Number.isInteger(o.contextChars) && o.contextChars >= 0 ? o.contextChars : 20
  const result = { count: 0, samples: [] }
  if (!isText(text) || text === '') return result
  let index = text.indexOf(REPLACEMENT_CHAR)
  while (index >= 0) {
    result.count += 1
    if (result.samples.length < sampleLimit) {
      const start = Math.max(0, index - contextChars)
      const end = Math.min(text.length, index + contextChars + 1)
      result.samples.push(text.slice(start, end).replace(/\r?\n/g, '\\n'))
    }
    index = text.indexOf(REPLACEMENT_CHAR, index + 1)
  }
  return result
}

/**
 * 识别 Buffer 开头 BOM。
 * @param {Buffer|Uint8Array|undefined|null} buffer
 * @returns {'utf-8'|'utf-16le'|'utf-16be'|null}
 */
export function detectBom(buffer) {
  if (buffer === undefined || buffer === null || typeof buffer.length !== 'number' || buffer.length < 2) return null
  const bytes = buffer
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8'
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  return null
}

/**
 * UTF-16LE 特征嗅探：ASCII 文本的 UTF-16LE 每 2 字节出现一个 0x00（奇数位/偶数位大量 NUL）。
 * 只做启发式（前 512 字节里 NUL 占比 > 25% 且样本 ≥ 8B）——仅用于告警提示，不用于解码。
 * @param {Buffer|Uint8Array|undefined|null} buffer
 * @returns {boolean}
 */
function looksLikeUtf16le(buffer) {
  if (buffer === undefined || buffer === null || typeof buffer.length !== 'number' || buffer.length < 8) return false
  const limit = Math.min(buffer.length, 512)
  let nul = 0
  for (let index = 0; index < limit; index += 1) {
    if (buffer[index] === 0x00) nul += 1
  }
  return nul / limit > 0.25
}

/**
 * 编码问题判定（供 trace/审计事件用；**不改文本**）。
 *
 * @param {unknown} value 文本
 * @param {{sampleLimit?: number}} [options]
 * @returns {null | {code:'encoding/replacement-chars', count:number, samples:string[], hint:string}}
 */
export function describeEncodingIssue(value, options = {}) {
  const detected = detectReplacementChars(value, options)
  if (detected.count === 0) return null
  return {
    code: 'encoding/replacement-chars',
    count: detected.count,
    samples: detected.samples,
    hint: 'U+FFFD 出现 ⇒ 有非 UTF-8 字节被按 UTF-8 解码（如 UTF-16LE 日志/GBK 控制台输出）；原始字节未丢，可从来源文件复取',
  }
}

/**
 * 对一段落做编码体检（不修改输入）。
 * @param {{text?: unknown, buffer?: unknown}} input
 * @returns {{ok:true, replacementChars:number, bom:string|null, utf16leLike:boolean, samples:string[]}}
 */
function inspectEncoding(input = {}) {
  const source = input !== null && typeof input === 'object' ? input : {}
  const text = isText(source.text) ? source.text : ''
  const buffer = source.buffer
  const detected = detectReplacementChars(text)
  return {
    ok: true,
    replacementChars: detected.count,
    bom: detectBom(buffer),
    utf16leLike: looksLikeUtf16le(buffer),
    samples: detected.samples,
  }
}
