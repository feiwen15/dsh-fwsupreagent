// plugin/host/tools/output.js — 工具输出整形/裁剪/投影（plain/errorPayload/safeJsonOf/summarize/trim/estimate）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （446–575），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { TMP_DIR } from '../workspace-root.js'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join, relative } from 'node:path'
import * as contextInject from '../context-inject.js'

// ---------------------------------------------------------------------------
// 早期版本 / M5.2 R3：
// A1 工具输出投影 —— 超限输出写全文到 `.superagent/tmp/toolout/<YYYY-MM-DD>/<sessionShort>-<sha16>.json`，
// 工具返回值只保留关键字段摘要 + 指针（可回捞保证：指针文件全文可读；原始数据本就在 state/events/
// 会话日志，只读回捞；⛔ 不改任何存储写入路径）。
// ---------------------------------------------------------------------------

/** 工具输出投影默认阈值（估算 token；设计卡 §3.7 固定 3000）。 */
export const TRIM_TOOL_OUTPUT_MAX_TOKENS = 3000
// 早期版本 F6 环2：4-① A1 兜底阈值（单源=context-inject.js；工具层契约导出，供探针/环3 复算）。
export const CONTEXT_INJECT_RETURN_BODY_MAX_BYTES = contextInject.CONTEXT_INJECT_RETURN_BODY_MAX_BYTES
/** 投影根目录名（workspace 相对；设计卡 §3.7 路径）。 */
export const TRIM_TOOL_OUTPUT_DIR = join(TMP_DIR, 'toolout')

/**
 * 序列化估算 token（纯函数）：ASCII 4 字符/token、非 ASCII 1 字符/token（保守偏高，宁多截不漏）。
 * @param {string} text
 * @returns {number}
 */
export function estimateToolOutputTokens(text) {
  const value = typeof text === 'string' ? text : ''
  let ascii = 0
  let nonAscii = 0
  for (const ch of value) {
    if (ch.codePointAt(0) < 0x80) ascii += 1
    else nonAscii += 1
  }
  return Math.ceil(ascii / 4) + nonAscii
}

/** 稳定 JSON 序列化（循环/坏值 ⇒ ''，调用方据此不投影、原样返回）。 */
function safeJsonOf(value) {
  try {
    const json = JSON.stringify(value)
    return typeof json === 'string' ? json : ''
  } catch {
    return ''
  }
}

/** 关键字段摘要（有界：≤2KB；只做类型/长度/预览，不复制正文）。 */
function summarizeToolOutput(value, depth = 0) {
  const bound = (item, level) => (level >= 2 ? { kind: Array.isArray(item) ? 'array' : typeof item } : summarizeToolOutput(item, level))
  if (value === null) return { kind: 'null' }
  if (Array.isArray(value)) {
    const items = value.slice(0, 5).map((item) => bound(item, depth + 1))
    return { kind: 'array', length: value.length, items, ...(value.length > items.length ? { omitted: value.length - items.length } : {}) }
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value)
    const fields = {}
    for (const key of keys.slice(0, 12)) fields[key] = bound(value[key], depth + 1)
    return { kind: 'object', keyCount: keys.length, keys: keys.slice(0, 40), fields }
  }
  if (typeof value === 'string') {
    return { kind: 'string', length: value.length, ...(value.length > 160 ? { preview: `${value.slice(0, 160)}…` } : { value }) }
  }
  return { kind: typeof value, value }
}

/** 会话短号（指针文件名用；非 [a-z0-9] 字符剔除，取尾部 8 位）。 */
function sessionShortOf(sessionId) {
  const cleaned = String(sessionId ?? '').toLowerCase().replace(/[^a-z0-9]/gu, '')
  return cleaned === '' ? 'nosession' : cleaned.slice(-8)
}

/** workspace 相对指针（跨盘/非法 ⇒ 绝对路径原样；正斜杠展示便于模型读取）。 */
function pointerOf(workspace, filePath) {
  try {
    const ws = typeof workspace === 'string' ? workspace : ''
    const rel = ws !== '' ? relative(ws, filePath) : filePath
    const text = rel === '' ? filePath : rel
    return text.split('\\').join('/')
  } catch {
    return String(filePath).split('\\').join('/')
  }
}

/**
 * 早期版本 / M5.2 R3：工具输出投影（**只读投影，不写任何业务状态**）。
 *
 * 估算超限（>`maxTokens`）⇒ 全文写
 * `<pointerDir>/<YYYY-MM-DD>/<sessionShort>-<sha16>.json`（UTF-8），返回
 * `{ok:true, truncated:true, pointer, bytes, sha16, estimatedTokens, maxTokens, summary}`；
 * 未超限 ⇒ **原样返回**（同一引用，零拷贝/零写入）。写盘失败 ⇒ 原样返回（数据安全优先，不假截断）。
 *
 * @param {unknown} value 工具原返回值
 * @param {{maxTokens?:number, pointerDir?:string, workspace?:string, sessionId?:string,
 *   now?:Date|string, tool?:string}} [options] `pointerDir` 缺省 = `<workspace>/.superagent/tmp/toolout`
 * @returns {unknown}
 */
export function trimToolOutput(value, options = {}) {
  const opts = value !== null && typeof options === 'object' ? options : {}
  const workspace = typeof opts.workspace === 'string' ? opts.workspace : ''
  const pointerDir = typeof opts.pointerDir === 'string' && opts.pointerDir !== ''
    ? opts.pointerDir
    : (workspace === '' ? '' : join(workspace, TRIM_TOOL_OUTPUT_DIR))
  const maxTokens = Number.isInteger(opts.maxTokens) && opts.maxTokens > 0 ? opts.maxTokens : TRIM_TOOL_OUTPUT_MAX_TOKENS
  const serialized = safeJsonOf(value)
  if (serialized === '' || pointerDir === '') return value
  const estimatedTokens = estimateToolOutputTokens(serialized)
  if (estimatedTokens <= maxTokens) return value
  try {
    const now = opts.now instanceof Date ? opts.now : (typeof opts.now === 'string' && opts.now !== '' ? new Date(opts.now) : new Date())
    const at = Number.isFinite(now.getTime()) ? now : new Date()
    const dateDir = `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`
    const sha16 = createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16)
    const short = sessionShortOf(opts.sessionId)
    const filePath = join(pointerDir, dateDir, `${short}-${sha16}.json`)
    mkdirSync(join(pointerDir, dateDir), { recursive: true })
    writeFileSync(filePath, serialized, 'utf8')
    const bytes = Buffer.byteLength(serialized, 'utf8')
    return {
      ok: true,
      truncated: true,
      pointer: pointerOf(workspace !== '' ? workspace : pointerDir, filePath),
      bytes,
      sha16,
      estimatedTokens,
      maxTokens,
      ...(typeof opts.tool === 'string' && opts.tool !== '' ? { tool: opts.tool } : {}),
      summary: summarizeToolOutput(value),
      note: '输出超限已投影：全文在 pointer 指向的 UTF-8 JSON 文件（sha16=内容 sha256 前 16 位）；指针文件只读回捞，不改账本/存储。',
    }
  } catch {
    // 写盘失败 ⇒ 不截断（数据安全优先；不假成功）。
    return value
  }
}

