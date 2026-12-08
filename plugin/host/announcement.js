/**
 * announcement.js — 早期版本 / 0.6.27：
 * **per-workspace 项目公告 / 提示词注入**（"类似每个工作区自有的 agent.md"）。
 *
 * 按用户要求

 *
 * 设计（总管 早期 补充口径，Ring1 范围）：
 *  - 默认文件 `<workspace>/.superagent/公告.md`；settings `workspaceAnnouncementPath` 可覆盖
 *    （相对工作区解析；绝对路径/`..` 逃逸/不可读 ⇒ fail-soft 跳过 + reason，**永不抛**）。
 *  - 注入面：秘书面 + 总管面系统提示 section（带 `<!-- fw-supreagent:announce:begin/end -->`
 * 边界、内容 sha16、字节数、rev；**早期 起不再截断**——公告全文注入，超层总量预算由
 *    `prompt-layers.js` 的注入守卫 warn（唯一硬门＝层总量，与 env/habits 共用）；worker 面**默认不注入**，
 *    `workspaceAnnouncementWorkers=true` 才注入。
 *  - 可观测：进程内 registry（`recordAnnouncement` / `announcementMetaOf`）供 `superagent_status`、
 * 看板快照暴露元数据；trace 由调用方（index.js）写 `announce injected rev/hash ...`。
 *
 * 零 `@deepseek-ai/*` import；纯函数 + `node:*`；同步读（会话面注册是同步路径）。
 */

import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
// 注入来源标记（三类，单一来源）。
import { INJECTION_SOURCE_MARKS } from './injection-source.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/** 默认公告文件（工作区相对路径）。 */
export const DEFAULT_ANNOUNCEMENT_PATH = `${SUPERAGENT_DIR}/公告.md`

/** section 边界标记（代码级可检索，测试/排查用）。 */
export const ANNOUNCEMENT_BEGIN = '<!-- fw-supreagent:announce:begin -->'
export const ANNOUNCEMENT_END = '<!-- fw-supreagent:announce:end -->'

/** settings 三个键（公告 + 安装门；manager 早期 指定的"三键"）。 */
const ANNOUNCEMENT_SETTING_KEYS = Object.freeze([
  'workspaceAnnouncementPath',
  'workspaceAnnouncementWorkers',
  'installApprovalGate',
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/** sha256 前 16 位小写（与全项目 sha16 口径一致）。 */
export function sha16(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 16)
}

/** 当前时间戳（可注入，便于测试）。 */
function nowIso() {
  return new Date().toISOString()
}

/**
 * 归一再造 settings 的公告相关键（扁平键；缺省默认；非法值回落默认）。
 * @param {object} [settings] `.superagent/settings.json` 解析结果
 * @returns {{path:string, workers:boolean, installApprovalGate:boolean}}
 */
export function normalizeAnnouncementSettings(settings) {
  const source = isObject(settings) ? settings : {}
  const rawPath = typeof source.workspaceAnnouncementPath === 'string' ? source.workspaceAnnouncementPath.trim() : ''
  return {
    path: rawPath !== '' ? rawPath : DEFAULT_ANNOUNCEMENT_PATH,
    workers: source.workspaceAnnouncementWorkers === true,
    installApprovalGate: source.installApprovalGate === true,
  }
}

/** 读 workspace settings（同步；缺失/损坏/不可读 ⇒ {}，永不抛）。 */
export function readAnnouncementSettingsSync(workspace, deps = {}) {
  const readFileFn = typeof deps.readFileSync === 'function' ? deps.readFileSync : readFileSync
  if (typeof workspace !== 'string' || workspace === '') return {}
  try {
    const raw = readFileFn(join(workspace, SUPERAGENT_DIR, 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 把 settings 里的公告路径解析为工作区内绝对路径；逃逸/非法 ⇒ `{ok:false,reason}`。
 * @param {string} workspace
 * @param {string} relPath settings 配置的路径（缺省 `.superagent/公告.md`）
 * @returns {{ok:true, absPath:string, relPath:string} | {ok:false, reason:string, relPath:string}}
 */
export function resolveAnnouncementPath(workspace, relPath = DEFAULT_ANNOUNCEMENT_PATH) {
  const configured = typeof relPath === 'string' && relPath.trim() !== '' ? relPath.trim() : DEFAULT_ANNOUNCEMENT_PATH
  if (typeof workspace !== 'string' || workspace === '') return { ok: false, reason: 'no-workspace', relPath: configured }
  if (isAbsolute(configured)) return { ok: false, reason: 'path-escape-absolute', relPath: configured }
  const workspaceAbs = resolve(workspace)
  const absPath = resolve(workspaceAbs, configured)
  const rel = relative(workspaceAbs, absPath)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) {
    return { ok: false, reason: 'path-escape', relPath: configured }
  }
  return { ok: true, absPath, relPath: rel.split(sep).join('/') }
}

/** 清空公告内容里的边界标记（防伪造 begin/end 破坏 section 边界）。 */
function sanitizeAnnouncementText(text) {
  return String(text ?? '')
    .replaceAll('<!-- fw-supreagent:announce:begin -->', '<!-- fw-supreagent:announce:begin(removed) -->')
    .replaceAll('<!-- fw-supreagent:announce:end -->', '<!-- fw-supreagent:announce:end(removed) -->')
}

/**
 * 读取一个工作区的公告（同步、无副作用、永不抛）。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {{settings?:object, readFileSync?:Function, statSync?:Function, now?:string}} [options]
 * @returns {{
 *   present:boolean, reason?:string, path?:string, absPath?:string, rev?:number|null,
 *   bytes?:number, originalBytes?:number, hash?:string, hash16?:string,
 *   text?:string, block?:string, injectedAt?:string
 * }}
 */
export function readWorkspaceAnnouncement(workspace, options = {}) {
  const opts = isObject(options) ? options : {}
  const injectedAt = typeof opts.now === 'string' && opts.now !== '' ? opts.now : nowIso()
  const settings = isObject(opts.settings) ? opts.settings : readAnnouncementSettingsSync(workspace, opts)
  const normalized = normalizeAnnouncementSettings(settings)
  const readFileFn = typeof opts.readFileSync === 'function' ? opts.readFileSync : readFileSync
  const statFn = typeof opts.statSync === 'function' ? opts.statSync : statSync
  const base = { present: false, configuredPath: normalized.path, workersEnabled: normalized.workers, injectable: false, injectedAt }
  const resolved = resolveAnnouncementPath(workspace, normalized.path)
  if (resolved.ok !== true) return { ...base, reason: resolved.reason, path: resolved.relPath }
  let raw
  try {
    raw = readFileFn(resolved.absPath)
  } catch (error) {
    const code = isObject(error) && typeof error.code === 'string' ? error.code : ''
    return { ...base, reason: code === 'ENOENT' ? 'missing' : 'unreadable', path: resolved.relPath }
  }
  const buffer = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw ?? ''), 'utf8')
  const fullText = buffer.toString('utf8')
  if (fullText.trim() === '') {
    return { ...base, present: true, reason: 'empty', path: resolved.relPath, originalBytes: buffer.length, bytes: 0, hash: sha16(''), hash16: sha16(''), text: '', block: '' }
  }
  let rev = null
  try {
    const stat = statFn(resolved.absPath)
    if (stat !== undefined && stat !== null && Number.isFinite(stat.mtimeMs)) rev = stat.mtimeMs
  } catch {
    /* stat 失败只是少了 rev，不影响注入 */
  }
  // hash/字节口径 = **实际注入内容**：sanitize 边界标记 + 去首尾空白后全文（早期 起不截断）。
  const text = sanitizeAnnouncementText(fullText).trim()
  const hash16 = sha16(text)
  const meta = {
    present: true,
    configuredPath: normalized.path,
    workersEnabled: normalized.workers,
    injectable: true,
    path: resolved.relPath,
    absPath: resolved.absPath,
    rev,
    bytes: Buffer.byteLength(text, 'utf8'),
    originalBytes: buffer.length,
    hash: hash16,
    hash16,
    text,
    injectedAt,
  }
  meta.block = buildAnnouncementBlock(meta)
  return meta
}

/**
 * 生成注入用 announcement section 文本（带 begin/end 边界 + 来源/hash/字节/rev 元数据）。
 * @param {object} meta `readWorkspaceAnnouncement` 返回值（present=true）
 * @returns {string} 空串表示无公告
 */
export function buildAnnouncementBlock(meta) {
  if (!isObject(meta) || meta.present !== true || typeof meta.text !== 'string' || meta.text.trim() === '') return ''
  const lines = [
    // 注入来源标记：本区项目公告由插件代码注入 ⇒ `[代码自动注入]`
    // （公告正文由 lead 维护，但注入机制/元数据是代码生成；逐字用户交付内容走 `用户原文标记` 另标）。
    `${INJECTION_SOURCE_MARKS.code} 本区项目公告（代码注入）`,
    ANNOUNCEMENT_BEGIN,
    '## 项目公告（本工作区专属；与本通用提示词冲突时以本公告为准）',
    `> 来源：${textOf(meta.path)}｜sha16=${textOf(meta.hash16)}｜bytes=${Number(meta.bytes) || 0}/${Number(meta.originalBytes) || 0}｜rev=${meta.rev === null || meta.rev === undefined ? '?' : meta.rev}`,
    '> 本段由插件从工作区公告文件注入（per-workspace 机制，2026-11-14 用户要求）；公告由该工作区维护者（本工作区＝秘书）更新。',
    '',
    meta.text,
    ANNOUNCEMENT_END,
  ]
  return lines.join('\n')
}

/**
 * 把公告块追加到任意提示词正文尾部（无公告 ⇒ 原样返回）。
 * @param {string} promptText
 * @param {object|null|undefined} meta
 * @returns {string}
 */
export function appendAnnouncement(promptText, meta) {
  const base = typeof promptText === 'string' ? promptText : ''
  const block = buildAnnouncementBlock(meta)
  return block === '' ? base : `${base}\n\n${block}`
}

/**
 * worker 面注入判定（默认不注入；settings.workspaceAnnouncementWorkers=true 才注入）。
 * @param {{workersEnabled?:boolean}} meta
 * @returns {boolean}
 */
export function shouldInjectIntoWorker(meta) {
  return isObject(meta) && meta.present === true && meta.workersEnabled === true
}

/**
 * 早期版本（面板「项目公告」）：看板快照用的公告只读元数据。
 *
 * 形状（任务要求 + 兼容旧字段）：`{configured,path,exists,bytes,sha16,hash16,originalBytes,updatedAt,
 * present,reason,workersEnabled}`；缺失/不可读 ⇒ `exists:false` + reason（fail-soft，不抛）。
 * `sha16` = 实际注入内容 sha256 前 16 位（与旧 `hash16` 同值，双名兼容）；`updatedAt` = 文件 mtime ISO。
 *
 * @param {string} workspace
 * @param {{settings?:object, now?:string}} [options]
 * @returns {object}
 */
export function readAnnouncementSnapshot(workspace, options = {}) {
  const opts = isObject(options) ? options : {}
  const settings = isObject(opts.settings) ? opts.settings : readAnnouncementSettingsSync(workspace, opts)
  const normalized = normalizeAnnouncementSettings(settings)
  const base = {
    configured: true,
    configuredPath: normalized.path,
    path: normalized.path,
    exists: false,
    bytes: 0,
    originalBytes: 0,
    sha16: null,
    hash16: null,
    updatedAt: null,
    present: false,
    reason: null,
    workersEnabled: normalized.workers,
    installApprovalGate: normalized.installApprovalGate,
  }
  try {
    const meta = readWorkspaceAnnouncement(workspace, { settings, now: opts.now })
    const resolved = resolveAnnouncementPath(workspace, normalized.path)
    let updatedAt = null
    if (resolved.ok === true) {
      try {
        const stat = statSync(resolved.absPath)
        if (stat !== undefined && stat !== null && Number.isFinite(stat.mtimeMs)) updatedAt = new Date(stat.mtimeMs).toISOString()
      } catch {
        updatedAt = null
      }
    }
    const exists = meta.present === true
    return {
      ...base,
      path: typeof meta.path === 'string' && meta.path !== '' ? meta.path : normalized.path,
      exists,
      bytes: Number.isFinite(meta.bytes) ? meta.bytes : 0,
      originalBytes: Number.isFinite(meta.originalBytes) ? meta.originalBytes : 0,
      sha16: typeof meta.hash16 === 'string' ? meta.hash16 : null,
      hash16: typeof meta.hash16 === 'string' ? meta.hash16 : null,
      updatedAt,
      present: exists,
      reason: typeof meta.reason === 'string' ? meta.reason : null,
      workersEnabled: meta.workersEnabled === true,
    }
  } catch (error) {
    return { ...base, exists: false, reason: `read-failed: ${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 进程内公告 registry（per workspace；供 status/看板只读暴露）。 */
const announcementRegistry = new Map()

/** 把 text/absPath 等大字段裁掉，只留可 JSON 化的 lite 元数据。 */
function announcementLite(meta) {
  if (!isObject(meta)) return null
  return {
    present: meta.present === true,
    path: typeof meta.path === 'string' ? meta.path : null,
    hash16: typeof meta.hash16 === 'string' ? meta.hash16 : null,
    bytes: Number.isFinite(meta.bytes) ? meta.bytes : 0,
    originalBytes: Number.isFinite(meta.originalBytes) ? meta.originalBytes : 0,
    rev: Number.isFinite(meta.rev) ? meta.rev : null,
    reason: typeof meta.reason === 'string' ? meta.reason : null,
    workersEnabled: meta.workersEnabled === true,
    injectedAt: typeof meta.injectedAt === 'string' ? meta.injectedAt : null,
  }
}

/**
 * 记录一次公告注入（surface=secretary|manager|worker）；供 `superagent_status`/看板只读暴露。
 * @param {string} workspace
 * @param {'secretary'|'manager'|'worker'|string} surface
 * @param {object} meta `readWorkspaceAnnouncement` 返回值（present=false 也记录 = "缺失 fail-soft"证据）
 * @param {{at?:string}} [options]
 * @returns {object|null} 更新后的 lite 记录
 */
export function recordAnnouncement(workspace, surface, meta, options = {}) {
  if (typeof workspace !== 'string' || workspace === '') return null
  const at = isObject(options) && typeof options.at === 'string' && options.at !== '' ? options.at : nowIso()
  const previous = announcementRegistry.get(workspace)
  const lite = announcementLite(meta) ?? { present: false }
  const surfaces = isObject(previous?.surfaces) ? { ...previous.surfaces } : {}
  const row = {
    present: lite.present,
    path: lite.path,
    hash16: lite.hash16,
    bytes: lite.bytes,
    originalBytes: lite.originalBytes,
    rev: lite.rev,
    reason: lite.reason,
    at,
  }
  if (typeof surface === 'string' && surface !== '') surfaces[surface] = row
  const next = {
    workspace,
    present: lite.present,
    path: lite.path,
    hash16: lite.hash16,
    bytes: lite.bytes,
    originalBytes: lite.originalBytes,
    rev: lite.rev,
    reason: lite.reason,
    workersEnabled: lite.workersEnabled,
    injectedAt: lite.injectedAt ?? at,
    surfaces,
    updatedAt: at,
  }
  announcementRegistry.set(workspace, next)
  return JSON.parse(JSON.stringify(next))
}

/** 读一个工作区最近一次公告注入记录（只读；无记录 ⇒ null）。 */
export function announcementMetaOf(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return null
  const found = announcementRegistry.get(workspace)
  return found === undefined ? null : JSON.parse(JSON.stringify(found))
}

/** 测试用：清空 registry（生产不调用）。 */
export function resetAnnouncementsForTests() {
  announcementRegistry.clear()
}
