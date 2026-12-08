/**
 * notices.js — 秘书 → 用户 通告便签（面板只读展示；写入口仅秘书面工具）。
 *
 * 存储（workspace 作用域，只写工作区）：
 *   `<workspace>/.superagent/notices.json` →
 *   `{ schemaVersion:1, notices:[{id,text,createdAt}] }`
 * 文件级 schema：与 state.json 无关（⛔ 不改 state 顶层键/版本，不做迁移）。
 *
 * 语义：
 *  - 写入只追加（append）；清理按 id 单删、无 id 全清；条数不设上限（清理由写入方负责）；
 *  - 读 fail-soft：缺失/损坏/不可读 ⇒ 空列表 + `error` 字段；永不抛、不因读而创建文件；
 *  - 读失败时不追加写入（不把损坏文件当空文档覆盖掉）；全清是显式恢复路径；
 *  - 写走 atomic-write.js#writeJsonAtomic（同目录唯一临时名 + rename；失败结构化返回、
 *    旧文件不动、不留半写/临时件）。
 *
 * 约束：零 `@deepseek-ai/*` import；leaf = 只 import `node:*` + `./atomic-write.js` + `./workspace-root.js`。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { writeJsonAtomic } from './atomic-write.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/** 通告文件（workspace 相对路径）。 */
const NOTICES_FILE = join(SUPERAGENT_DIR, 'notices.json')
/** 文件级 schema 版本（非 state schema）。 */
const NOTICES_SCHEMA_VERSION = 1
/** 原子写默认选项：fd 同步 + rename 失败 copy 兜底（Windows rename 抖动）。 */
const NOTICE_WRITE_OPTIONS = Object.freeze({ fsync: true, fallbackCopy: true })

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/** 通告文件绝对路径（只由 workspace + 固定相对路径组成）。 */
function noticesPathOf(workspace) {
  return join(String(workspace ?? ''), NOTICES_FILE)
}

/** 空文档。 */
function emptyNoticesDoc() {
  return { schemaVersion: NOTICES_SCHEMA_VERSION, notices: [] }
}

/** 归一化读到的原始 JSON（容错；坏行/坏形状 ⇒ 跳过）。 */
function normalizeDoc(raw) {
  const doc = emptyNoticesDoc()
  if (!isObject(raw)) return doc
  for (const row of Array.isArray(raw.notices) ? raw.notices : []) {
    if (!isObject(row)) continue
    const id = textOf(row.id)
    const text = textOf(row.text)
    if (id === '' || text.trim() === '') continue
    doc.notices.push({ id, text, createdAt: textOf(row.createdAt) })
  }
  return doc
}

/** 原子写选项（测试可逐项注入 fs 模拟失败）。 */
function writeOptionsOf(options) {
  const opts = isObject(options) ? options : {}
  return isObject(opts.fs) ? { ...NOTICE_WRITE_OPTIONS, fs: opts.fs } : { ...NOTICE_WRITE_OPTIONS }
}

/** 取 ISO 时间戳（`now` 可注入；非法值回退真实时间）。 */
function nowIsoOf(nowFn) {
  try {
    const value = typeof nowFn === 'function' ? nowFn() : new Date()
    const date = value instanceof Date ? value : new Date(value)
    return Number.isFinite(date.getTime()) ? date.toISOString() : new Date().toISOString()
  } catch {
    return new Date().toISOString()
  }
}

/**
 * 读通告（同步；缺失/损坏/不可读 ⇒ 空列表 + error；永不抛、不创建文件）。
 * @param {string} workspace
 * @param {{readFileSync?:Function, existsSync?:Function}} [deps]
 * @returns {{ok:true, path:string, exists:boolean, error:null|string, items:object[]}}
 */
export function readNotices(workspace, deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readFileFn = typeof d.readFileSync === 'function' ? d.readFileSync : readFileSync
  const existsFn = typeof d.existsSync === 'function' ? d.existsSync : existsSync
  const path = noticesPathOf(workspace)
  const base = { ok: true, path, exists: false, error: null, items: [] }
  if (typeof workspace !== 'string' || workspace.trim() === '') return { ...base, error: 'no-workspace' }
  let raw
  try {
    if (existsFn(path) !== true) return base
    raw = readFileFn(path, 'utf8')
  } catch (error) {
    return { ...base, exists: true, error: `unreadable: ${error instanceof Error ? error.message : String(error)}` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...base, exists: true, error: 'malformed-json' }
  }
  const doc = normalizeDoc(parsed)
  return { ok: true, path, exists: true, error: null, items: doc.notices }
}

/**
 * 面板/看板/状态查询用只读视图（全部条数，不截断；只读投影）。
 * @param {{readFileSync?:Function, existsSync?:Function}} [deps]
 * @returns {{ok:true, total:number, items:object[], exists:boolean, error:null|string}}
 */
export function noticesViewOf(workspace, deps = {}) {
  const read = readNotices(workspace, deps)
  return {
    ok: true,
    total: read.items.length,
    items: read.items.map((row) => ({ ...row })),
    exists: read.exists,
    error: read.error,
  }
}

/**
 * 追加一条通告（异步原子写）。
 * @param {string} workspace
 * @param {string} text 通告正文（必填；trim 后为空拒绝；不设人为长度上限）
 * @param {{now?:Function, fs?:object}} [options]
 * @returns {Promise<{ok:true, id:string, textBytes:number, total:number, path:string}
 *   | {ok:false, code:string, message:string, path?:string}>}
 */
export async function writeNotice(workspace, text, options = {}) {
  const opts = isObject(options) ? options : {}
  if (typeof workspace !== 'string' || workspace.trim() === '') {
    return { ok: false, code: 'notice/no-workspace', message: 'workspace is required' }
  }
  const body = textOf(text).trim()
  if (body === '') return { ok: false, code: 'notice/empty', message: 'notice text is required' }
  const read = readNotices(workspace)
  if (read.error !== null) {
    return { ok: false, code: 'notice/read-failed', message: `notice storage is not readable: ${read.error}`, path: read.path }
  }
  const createdAt = nowIsoOf(opts.now)
  const epoch = Date.parse(createdAt)
  const notice = {
    id: `ntc-${Number.isFinite(epoch) ? epoch : Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text: body,
    createdAt,
  }
  const doc = { schemaVersion: NOTICES_SCHEMA_VERSION, notices: [...read.items.map((row) => ({ ...row })), notice] }
  try {
    await writeJsonAtomic(read.path, doc, writeOptionsOf(opts))
  } catch (error) {
    return {
      ok: false,
      code: 'notice/write-failed',
      message: error instanceof Error ? error.message : String(error),
      path: read.path,
    }
  }
  return {
    ok: true,
    id: notice.id,
    textBytes: Buffer.byteLength(body, 'utf8'),
    total: doc.notices.length,
    path: read.path,
  }
}

/**
 * 清理通告（异步原子写）：传 `id` 单删；无 `id` 全清；幂等。
 * - 无匹配 / 本就为空且文件可读 ⇒ `changed:false`（不写盘、不创建文件）；
 * - 通告文件损坏时：`id` 单删无法定位 ⇒ `notice/read-failed`；无 `id` 全清 ⇒ 写空文档重建（显式恢复）。
 * @param {string} workspace
 * @param {{id?:string, fs?:object}} [options]
 * @returns {Promise<{ok:true, removed:number, total:number, changed:boolean, path:string}
 *   | {ok:false, code:string, message:string, path?:string}>}
 */
export async function clearNotices(workspace, options = {}) {
  const opts = isObject(options) ? options : {}
  if (typeof workspace !== 'string' || workspace.trim() === '') {
    return { ok: false, code: 'notice/no-workspace', message: 'workspace is required' }
  }
  const id = textOf(opts.id).trim()
  const read = readNotices(workspace)
  if (id !== '' && read.error !== null) {
    return { ok: false, code: 'notice/read-failed', message: `notice storage is not readable: ${read.error}`, path: read.path }
  }
  const kept = id === '' ? [] : read.items.filter((row) => row.id !== id)
  const removed = read.items.length - kept.length
  if (removed === 0 && read.error === null) {
    return { ok: true, removed: 0, total: read.items.length, changed: false, path: read.path }
  }
  const doc = { schemaVersion: NOTICES_SCHEMA_VERSION, notices: kept.map((row) => ({ ...row })) }
  try {
    await writeJsonAtomic(read.path, doc, writeOptionsOf(opts))
  } catch (error) {
    return {
      ok: false,
      code: 'notice/write-failed',
      message: error instanceof Error ? error.message : String(error),
      path: read.path,
    }
  }
  return { ok: true, removed, total: doc.notices.length, changed: true, path: read.path }
}
