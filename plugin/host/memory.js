/**
 * memory.js — Superagent M2.5 外置档案核心（MemoryService）。
 *
 * 目标（项目计划 R11 / 实现稿 §6 / analysis/10 / docs/M2.5-接口约定.md §1）：
 * 把"项目档案维护"做成**代码强制的不变量**，不靠 agent 自觉：
 * - 工单终态 ⇒ 历史必须新增一条 + 状态必须更新（`onTicketEnd` 失败 ⇒ 调用方置 blocked_memory，
 * 工单不得进入 done）；
 * - history 只追加；intro/charter/process/todo 需 `requestApproval → approve` 才落盘；
 * - protectedPaths 拒写；每次写前备份 + 写 audit；档案状态.json 记 mtime/sha16 做漂移检测；
 * - 归档只移动 + README，不删除（早期版本 R3 H1/H5：新历史记录按天分节；过期内容自动按天切片归档、次日执行、只移不删）；
 * - 单写者：进程内队列 + 跨进程 `.lock` 文件 + 原子写（tmp→rename，Windows copy+unlink 兜底）。
 *
 * 目录（默认 sidecar，`options.slots` 可把槽位映射到现有文件）：
 *   <workspace>/.superagent/memory/
 *   ├─ 索引.md 介绍.md 总纲.md 状态.md 流程.md 历史.md 待办.md
 *   ├─ 档案状态.json   # mtime/sha16 baseline、revision、归档记录
 *   ├─ pending-approvals.json
 *   ├─ audit.jsonl
 *   ├─ .backup/        # 写前备份（每槽位保留最近 N 份）
 *   └─ 归档/<date>/    # 归档（移动 + README，不删除）
 *
 * 约束：零 `@deepseek-ai/*` import（只用 node:*；ctx 仅作为可选日志）。
 * 全部公开方法 async、**永不抛**：成功返回 `{ok:true,...}`，失败返回 `{ok:false,code,message,...}`。
 *
 * @module dsh-fwsupreagent/host/memory
 */

import { appendFile, copyFile, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { gzipSync, gunzipSync } from 'node:zlib'
// 早期版本 R2：索引置顶「项目参考文档（必读）」区的**单一来源**——
// A/C/D/E 组定义在 host/reference-docs.js（与面板「项目参考文档」置顶同一份），⛔ 不在本文件另写第二份清单。
import { requiredReferenceEntries } from './reference-docs.js'
import { SUPERAGENT_ARCHIVE_DIR, SUPERAGENT_DIR, resolveWorkspacePath } from './workspace-root.js'
// 早期版本 R7-B2 / M-03：时间/日期 helper 单源（旧 localDateDir/localDateOf 副本删除）。
import { localDateOf } from './time.js'
import { isUnderLowerPrefix } from './path-containment.js'
// R2（T-20261205-654）：终态 / 终态等价 reason 单一来源收口（删除本模块字面量副本）。
import { TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS, TERMINAL_STATUSES } from './status-normalize.js'

/** 七个档案槽位（固定顺序；接口约定 §1）。 */
export const MEMORY_SLOTS = Object.freeze(['index', 'intro', 'charter', 'status', 'process', 'history', 'todo'])

/** 槽位 → 默认文件名。 */
const SLOT_FILES = Object.freeze({
  index: '索引.md',
  intro: '介绍.md',
  charter: '总纲.md',
  status: '状态.md',
  process: '流程.md',
  history: '历史.md',
  todo: '待办.md',
})

/**
 * 必须"用户批准"才能写的槽位。
 * 早期版本 R3：**todo 并入**（与 intro/charter/process 同级；
 * 写待办走 `requestApproval → approve`，未批准写入返回 `memory/approval-required`）。
 */
export const APPROVAL_REQUIRED_SLOTS = Object.freeze(['intro', 'charter', 'process', 'todo'])

/** 只允许追加、不允许替换的槽位。 */
const APPEND_ONLY_SLOTS = Object.freeze(['history'])

/** `append()` 允许的槽位（早期版本 R3 H2：todo 改走批准门，不再自由追加；仅 history 可自由追加）。 */
export const APPENDABLE_SLOTS = Object.freeze(['history'])

/**
 * 视为「工单已结束/可落档」的状态（`onTicketEnd` 接受这些逻辑状态）。
 * 早期环2：六态口径 ⇒ done/abandoned + needs_you（needs_you 是**工作状态**、非终态；
 * 仅当 reason ∈ TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS 才允许落档；review-pending/user-question 等未结束 ⇒ 拒绝）。
 * R2：终态单一来源 = status-normalize#TERMINAL_STATUSES；旧 stopped 读归一到 paused（不落档）。
 * R4（T-20261205-656）：reason 集合单一来源 = 顶部 import 的
 * status-normalize#TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS（⛔ 本模块不写第二份字面量副本）。
 */
const TERMINAL_TICKET_STATUSES = Object.freeze([...TERMINAL_STATUSES, 'needs_you'])

/** 自有键查表（⛔ 不吃原型链；早期版本 / F9-C R4：`status='constructor'` 不得命中原型）。 */
const ownValueOf = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined)

/** 逻辑状态（旧 failed/interrupted/blocked_memory 读时归一到 needs_you；本模块零依赖，不 import status-normalize 的常量副本）。 */
const LEGACY_STATUS_MAP = Object.freeze({
  failed: { status: 'needs_you', reason: 'failed' },
  interrupted: { status: 'needs_you', reason: 'interrupted' },
  blocked_memory: { status: 'needs_you', reason: 'memory-blocked' },
})

/**
 * 归一化 `onTicketEnd` 入参的 status/reason（只读；不写回调用方对象）。
 * @returns {{status:string, needsYouReason:string, legacyStatus?:string}}
 */
function logicalTicketEndStatusOf(ticket) {
  const raw = typeof ticket?.status === 'string' ? ticket.status.trim() : ''
  const mapped = ownValueOf(LEGACY_STATUS_MAP, raw)
  if (mapped !== undefined) return { status: mapped.status, needsYouReason: mapped.reason, legacyStatus: raw }
  if (raw === 'needs_you') {
    const reason = typeof ticket?.needsYouReason === 'string' && ticket.needsYouReason !== '' ? ticket.needsYouReason : ''
    return { status: 'needs_you', needsYouReason: reason }
  }
  return { status: raw, needsYouReason: '' }
}

/** 档案状态 schema 版本。 */
const MEMORY_SCHEMA_VERSION = 1
/**
 * 早期版本 U 环：
 *  - `MAX_READ_BYTES` = 单次读取上限 **1MB**（64KB → 1MB；读取全文，超硬上限才 fail-closed）。
 *  - `HARD_READ_CAP` = 读取硬上限 **1MB**（保持不变：最多读 1MB，超过 ⇒ `memory/too-large` fail-closed）。
 *  - `MEMORY_TOTAL_MAX_BYTES` = **全文档合计上限 1MB**（`.superagent/memory/**` 的上下文记忆文档＝7 个槽位文件；
 * 写入前校验「写入后总量」，超限 ⇒ `memory/too-large` + 提示先 `superagent_memory_archive` 归档腾空间）。
 * 口径说明：audit.jsonl / pending-approvals.json / 档案状态.json / `.backup/` / `归档/` 属机器元数据与
 * 备份/归档产物，不属「上下文记忆文档」，不计入总量（否则归档（仍在 memory/归档/ 内）无法腾出空间，
 *    「先归档再写」将恒失败）。
 * 换算（报告口径）：1 汉字 UTF-8=3B；10,000 字≈30,000B≈29.3KB；1MB=1,048,576B≈34.9 万纯中文字。
 */
const MAX_READ_BYTES = 1024 * 1024
export const MAX_INJECT_CHARS = 800
const HARD_READ_CAP = 1024 * 1024
/** 全文档合计上限（字节；用户最终口径 1MB）。 */
export const MEMORY_TOTAL_MAX_BYTES = 1024 * 1024
const INJECT_INDEX_CHARS = 300
const INJECT_STATUS_CHARS = 400
/**
 * 早期版本 R2 B7：档案注入截断标记。
 * 截断点回退到行界（不切半截 markdown 链接），并提示全文位置。
 */
export const INJECT_TRUNCATION_MARK = '…（截断，全文见 .superagent/memory/）'

/**
 * 早期版本 R2 B7：按**行界**截断（避免把 markdown 链接 `](<…>` 切成半截注入会话）。
 *
 * 规则（计划 §5 批2 B7）：
 *  1. `text.length <= max` ⇒ 原样返回；
 *  2. 切点先回退到最近换行（末行整行丢弃，不切半行）；
 *  3. 若末行落在 markdown 链接内（有未闭合 `](<`）⇒ 再退一行；
 *  4. 追加 `INJECT_TRUNCATION_MARK`；结果总长 ≤ max（标记计入预算）。
 *
 * @param {string} text
 * @param {number} [max]
 * @returns {string}
 */
export function clipAtLineBoundary(text, max = MAX_INJECT_CHARS) {
  const value = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
  const cap = Number.isInteger(max) && max > 0 ? max : MAX_INJECT_CHARS
  if (value.length <= cap) return value
  if (cap <= INJECT_TRUNCATION_MARK.length) return INJECT_TRUNCATION_MARK.slice(0, cap)
  const budget = cap - INJECT_TRUNCATION_MARK.length - 1
  const candidate = value.slice(0, budget)
  const stripUnclosedLink = (sliceText) => {
    const lastLineStart = sliceText.lastIndexOf('\n') + 1
    const lastLine = sliceText.slice(lastLineStart)
    const open = lastLine.lastIndexOf('](<')
    if (open < 0) return sliceText
    if (lastLine.lastIndexOf('>)') > open) return sliceText
    // 末行在链接内 ⇒ 再退一行（整行丢弃）；没有上一行时退到链接起点之前。
    const previousNewline = sliceText.lastIndexOf('\n', lastLineStart - 2)
    if (previousNewline >= 0) return sliceText.slice(0, previousNewline)
    return sliceText.slice(0, lastLineStart + open)
  }
  const lastNewline = candidate.lastIndexOf('\n')
  const kept = (lastNewline >= 0 ? stripUnclosedLink(candidate.slice(0, lastNewline)) : stripUnclosedLink(candidate)).replace(/\s+$/, '')
  if (kept === '') return INJECT_TRUNCATION_MARK
  return `${kept}\n${INJECT_TRUNCATION_MARK}`
}
const DEFAULT_AUDIT_LIMIT = 20
const DEFAULT_BACKUP_KEEP = 30
const LOCK_TIMEOUT_MS = 3000
const LOCK_STALE_MS = 30000
const LOCK_RETRY_MS = 20

/** 默认选项。 */
const DEFAULT_MEMORY_OPTIONS = Object.freeze({
  archiveDays: 30,
  protectedPaths: [],
  slots: {},
  readMaxBytes: MAX_READ_BYTES,
  auditLimit: DEFAULT_AUDIT_LIMIT,
  backupKeep: DEFAULT_BACKUP_KEEP,
})

/** 预期失败（稳定的 code 给调用方/门禁用）。 */
class MemoryError extends Error {
  /**
   * @param {string} code `<domain>/<reason>`
   * @param {string} message
   * @param {object} [details]
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
    if (details !== undefined && details !== null && typeof details === 'object') this.details = details
  }
}

/** 抛一个预期失败。 */
function fail(code, message, details) {
  throw new MemoryError(code, message, details)
}

/** 统一成功形状。 */
function ok(data = {}) {
  return { ok: true, ...data }
}

/** 包装成"永不抛"的结果。 */
async function safe(fn) {
  try {
    const value = await fn()
    return value === undefined ? { ok: true } : value
  } catch (error) {
    if (error instanceof MemoryError) {
      return { ok: false, code: error.code, message: error.message, ...(error.details ?? {}) }
    }
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    const nodeCode = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined
    const code =
      nodeCode === 'EACCES' || nodeCode === 'EPERM' || nodeCode === 'EROFS'
        ? 'memory/write-failed'
        : nodeCode === 'ENOENT'
          ? 'memory/not-found'
          : 'memory/internal'
    return { ok: false, code, message, ...(nodeCode === undefined ? {} : { syscallCode: nodeCode }) }
  }
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

/** 当前时间 ISO 字符串。 */
function nowIso() {
  return new Date().toISOString()
}

/** 本地可读时间（YYYY-MM-DD HH:mm）。 */
function displayTime(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 日期戳（YYYYMMDD-HHmmss，用于归档目录）。 */
function stampOf(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

/**
 * 可选时钟注入（`meta.at` / options.now）：Date / 毫秒 / ISO 字符串。
 * 仅用于测试 fake clock 与确定性渲染；生产不传 ⇒ 返回 undefined（调用方用 `new Date()`）。
 */
function metaAtOf(source) {
  const raw = source !== null && typeof source === 'object' ? source.at : undefined
  if (raw instanceof Date && Number.isFinite(raw.getTime())) return raw
  if (typeof raw === 'number' && Number.isFinite(raw)) return new Date(raw)
  if (typeof raw === 'string' && raw.trim() !== '') {
    const parsed = new Date(raw)
    if (!Number.isNaN(parsed.getTime())) return parsed
  }
  return undefined
}

/** 计算文本/buffer 的 sha256 前 16 位十六进制。 */
function sha16(value) {
  try {
    return createHash('sha256').update(value).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

/** 校验 workspace 参数（null/空串给可读错误，不抛系统异常）。早期版本 R5-L：绝对化收口 workspace-root。 */
function workspaceOf(workspace) {
  const resolved = resolveWorkspacePath(workspace)
  if (resolved === undefined) {
    fail('memory/invalid-workspace', 'workspace must be a non-empty absolute directory path')
  }
  return resolved
}

/** 校验槽位名。 */
function slotOf(slot) {
  if (typeof slot !== 'string' || !MEMORY_SLOTS.includes(slot)) {
    fail('memory/unknown-slot', `unknown memory slot: ${String(slot)}; expected one of ${MEMORY_SLOTS.join(', ')}`)
  }
  return slot
}

/* 早期版本 R7-B2 / R2-19：路径包含判定单源（path-containment.js#isUnderLowerPrefix；
 * 原 isUnder 副本删除，本地名保留为薄别名 = 大小写不敏感前缀口径，语义逐字不变）。 */
const isUnder = isUnderLowerPrefix

/** 原子写：同目录 tmp → rename；rename 覆盖失败时 copy+unlink 兜底。 */
async function writeFileAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  let handle
  try {
    handle = await open(tmp, 'w')
    await handle.writeFile(text, 'utf8')
    try {
      await handle.sync()
    } catch {
      /* fsync is best-effort */
    }
    await handle.close()
    handle = undefined
    try {
      await rename(tmp, path)
    } catch {
      await copyFile(tmp, path)
      await unlink(tmp).catch(() => {})
    }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    await unlink(tmp).catch(() => {})
  }
}

/** 读取文件文本；不存在返回 undefined。 */
async function readTextIfExists(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return undefined
    throw error
  }
}

/** 归档目录内找不冲突的目标名（`-2`/`-3` 后缀；⛔ 绝不覆盖既有归档切片）。 */
async function freeTargetPath(dir, baseName) {
  const dot = baseName.lastIndexOf('.')
  const stem = dot > 0 ? baseName.slice(0, dot) : baseName
  const ext = dot > 0 ? baseName.slice(dot) : ''
  let candidate = join(dir, baseName)
  for (let index = 2; index < 1000; index += 1) {
    try {
      await stat(candidate)
    } catch {
      return candidate
    }
    candidate = join(dir, `${stem}-${index}${ext}`)
  }
  return join(dir, `${stem}-${randomUUID().slice(0, 8)}${ext}`)
}

// ===========================================================================
// 早期版本 / 0.6.41 环6 R6-C：**memory 写前备份 → delta 链**。
// 环1 现场：`.backup/` 76 份全量快照 7.22MB（相邻版本只差少量行 ⇒ 27× 冗余；history 30 份≈7.39MB）。
//  - 每槽位一条链：`versions[0]` 恒为全量基准（`.full.gz`）+ 其后 `.delta.json` 行级增量；`chain.json` 索引；
//  - 任意保留版本可还原（解压基准 + 顺序 apply delta）；保留份数=`settings.backupKeep`（默认 30，语义保留）；
//  - 超保留份数：提升下一份 delta 为新基准，旧基准/旧 delta **只移不删**入 `.superagent/归档/<date>/memory-backup/`；
//    ⚠ 早期版本 R8/H1：该目录属 `.superagent/归档` 产物保留面 ⇒ 满 `artifactRetentionDays` 后由 artifact-retention
//    **按条目**超期清理（⛔ 不删日期目录；本步只移动、不删除）；`.superagent/memory/归档/` 才是 memory 自有切片归档。
//  - 回退开关 `MEMORY_BACKUP_DELTA_ENABLED=false` ⇒ 旧全量+旧淘汰路径；失败 ⇒ 回退写一份旧格式全量（不丢备份）。
// ===========================================================================
export const MEMORY_BACKUP_DELTA_ENABLED = true
const BACKUP_DIRNAME = '.backup'
const BACKUP_CHAIN_FILE = 'chain.json'
const BACKUP_FULL_SUFFIX = '.full.gz'
const BACKUP_DELTA_SUFFIX = '.delta.json'
const BACKUP_SCHEMA_VERSION = 1
// 早期版本 R8 [R2-11]：归档根字面量单源（workspace-root.SUPERAGENT_ARCHIVE_DIR = `.superagent/归档`）；
// ⚠ 本模块写 `memory-backup/` 子目录（受 artifact-retention 条目级超期清理），
// 与 `.superagent/memory/归档/`（memory 自有切片归档、只移不删）是**不同根**，⛔ 不可合并。
const MEMORY_ARCHIVE_ROOT = SUPERAGENT_ARCHIVE_DIR
const BACKUP_ARCHIVE_SUBDIR = 'memory-backup'

function backupDirOf(workspace) {
  return join(workspace, SUPERAGENT_DIR, 'memory', BACKUP_DIRNAME)
}
/** 文本按行切分（保留行尾 `\n`；解码原样拼回 ⇒ 逐字节可还原）。 */
function splitBackupLines(text) {
  return String(text ?? '').match(/[^\n]*\n|[^\n]+$/g) ?? []
}
/** 行级 delta 编码（greedy；ops: `[baseStart,count]`=复制、`{i:text}`=插入）。 */
export function encodeMemoryBackupDelta(baseText, targetText) {
  const base = splitBackupLines(baseText)
  const target = splitBackupLines(targetText)
  const positions = new Map()
  for (let i = 0; i < base.length; i++) {
    const list = positions.get(base[i])
    if (list === undefined) positions.set(base[i], [i])
    else list.push(i)
  }
  const ops = []
  let insert = ''
  let searchStart = 0
  let i = 0
  const flushInsert = () => {
    if (insert !== '') {
      ops.push({ i: insert })
      insert = ''
    }
  }
  while (i < target.length) {
    const list = positions.get(target[i])
    let matched = -1
    if (list !== undefined) {
      for (const p of list) {
        if (p >= searchStart) {
          matched = p
          break
        }
      }
    }
    if (matched === -1) {
      insert += target[i]
      i += 1
      continue
    }
    flushInsert()
    let run = 1
    while (i + run < target.length && matched + run < base.length && target[i + run] === base[matched + run]) run += 1
    ops.push([matched, run])
    i += run
    searchStart = matched + run
  }
  flushInsert()
  return ops
}
/** 行级 delta 解码（逐字节还原；与 encodeMemoryBackupDelta 配套）。 */
export function decodeMemoryBackupDelta(baseText, ops) {
  const base = splitBackupLines(baseText)
  let out = ''
  for (const op of Array.isArray(ops) ? ops : []) {
    if (Array.isArray(op)) {
      const start = op[0]
      const count = op[1]
      for (let k = 0; k < count; k++) out += base[start + k] ?? ''
      continue
    }
    if (op !== null && typeof op === 'object' && typeof op.i === 'string') out += op.i
  }
  return out
}
/** 原子写 Buffer/文本（tmp→rename；Windows copy+unlink 兜底）。 */
async function writeFileAtomicBytes(path, data) {
  await mkdir(dirname(path), { recursive: true })
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  let handle
  try {
    handle = await open(tmp, 'w')
    await handle.writeFile(data)
    try {
      await handle.sync()
    } catch { /* fsync best-effort */ }
    await handle.close()
    handle = undefined
    try {
      await rename(tmp, path)
    } catch {
      await copyFile(tmp, path)
      await unlink(tmp).catch(() => {})
    }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    await unlink(tmp).catch(() => {})
  }
}
/** readdir（不存在 ⇒ []）。 */
async function readdirSafe(dir) {
  try {
    return await readdir(dir)
  } catch {
    return []
  }
}
/** 把一个备份文件**只移不删**入归档目录；返回目标路径（不存在 ⇒ null）。 */
async function archiveBackupFile(workspace, name) {
  const src = join(backupDirOf(workspace), name)
  try {
    await stat(src)
  } catch {
    return null
  }
  const dir = join(workspace, MEMORY_ARCHIVE_ROOT, localDateOf(), BACKUP_ARCHIVE_SUBDIR)
  await mkdir(dir, { recursive: true })
  let dst = join(dir, name)
  try {
    await stat(dst)
    dst = join(dir, `${name}.${randomUUID().slice(0, 8)}`)
  } catch {
    /* 目标不存在 ⇒ 直接用原名 */
  }
  try {
    await rename(src, dst)
  } catch {
    await copyFile(src, dst)
    await unlink(src).catch(() => {})
  }
  return dst
}
/** 读 delta 链索引（缺/损坏 ⇒ 空链）。 */
async function readBackupChain(workspace) {
  const doc = await readJsonIfExists(join(backupDirOf(workspace), BACKUP_CHAIN_FILE), undefined)
  if (doc === null || typeof doc !== 'object' || doc.schemaVersion !== BACKUP_SCHEMA_VERSION || doc.slots === null || typeof doc.slots !== 'object') {
    return { schemaVersion: BACKUP_SCHEMA_VERSION, updatedAt: nowIso(), slots: {} }
  }
  return doc
}
async function writeBackupChain(workspace, chain) {
  chain.updatedAt = nowIso()
  await writeFileAtomic(join(backupDirOf(workspace), BACKUP_CHAIN_FILE), `${JSON.stringify(chain, null, 2)}\n`)
}
/** 重建链上第 `index` 个版本文本（最近前置基准解压 + 顺序 apply delta）。 */
async function readBackupVersionText(workspace, versions, index) {
  const dir = backupDirOf(workspace)
  const target = versions[index]
  if (target === undefined) throw new Error(`backup version ${index} not found`)
  let baseIndex = index
  while (baseIndex > 0 && versions[baseIndex].type !== 'full') baseIndex -= 1
  const baseEntry = versions[baseIndex]
  if (baseEntry === undefined || baseEntry.type !== 'full') throw new Error('backup chain has no full base')
  let text = gunzipSync(await readFile(join(dir, baseEntry.name))).toString('utf8')
  for (let k = baseIndex + 1; k <= index; k++) {
    const doc = JSON.parse(await readFile(join(dir, versions[k].name), 'utf8'))
    text = decodeMemoryBackupDelta(text, doc.delta)
  }
  return text
}
/** 追加一份写前备份到 delta 链（新槽位⇒基准全量；已有链⇒delta；超份数⇒提升+归档）；失败抛出由 backupSlot 回退。 */
async function appendChainBackup(workspace, config, existingText, keep) {
  const dir = backupDirOf(workspace)
  await mkdir(dir, { recursive: true })
  const chain = await readBackupChain(workspace)
  const key = config.slot
  const fileName = config.path.split(/[\\/]/).pop()
  const stamp = `${stampOf()}-${randomUUID().slice(0, 8)}`
  const at = nowIso()
  const sha = sha16(existingText)
  let entry
  let slot = chain.slots[key]
  if (slot === null || typeof slot !== 'object' || !Array.isArray(slot.versions) || slot.versions.length === 0) {
    const name = `${stamp}-${key}-${fileName}${BACKUP_FULL_SUFFIX}`
    const gz = gzipSync(Buffer.from(existingText, 'utf8'))
    await writeFileAtomicBytes(join(dir, name), gz)
    entry = { type: 'full', name, sha16: sha, rawBytes: Buffer.byteLength(existingText), bytes: gz.length, at }
    slot = { slot: key, file: fileName, createdAt: at, versions: [entry] }
    chain.slots[key] = slot
  } else {
    const versions = slot.versions
    const headText = await readBackupVersionText(workspace, versions, versions.length - 1)
    const delta = encodeMemoryBackupDelta(headText, existingText)
    const verified = decodeMemoryBackupDelta(headText, delta) === existingText
    if (verified) {
      const name = `${stamp}-${key}-${fileName}${BACKUP_DELTA_SUFFIX}`
      const doc = { schemaVersion: BACKUP_SCHEMA_VERSION, kind: 'memory-backup-delta', slot: key, file: fileName, at, prevSha16: versions[versions.length - 1].sha16, sha16: sha, delta }
      await writeFileAtomic(join(dir, name), `${JSON.stringify(doc)}\n`)
      entry = { type: 'delta', name, sha16: sha, at }
    } else {
      const name = `${stamp}-${key}-${fileName}${BACKUP_FULL_SUFFIX}`
      const gz = gzipSync(Buffer.from(existingText, 'utf8'))
      await writeFileAtomicBytes(join(dir, name), gz)
      entry = { type: 'full', name, sha16: sha, rawBytes: Buffer.byteLength(existingText), bytes: gz.length, at }
    }
    versions.push(entry)
  }
  const limit = Math.max(1, Number.isFinite(keep) ? Math.floor(keep) : 1)
  while (slot.versions.length > limit && slot.versions.length >= 2) {
    const versions = slot.versions
    if (versions[1].type !== 'full') {
      const promotedText = await readBackupVersionText(workspace, versions, 1)
      const promotedName = `${stampOf()}-${randomUUID().slice(0, 8)}-${key}-${fileName}${BACKUP_FULL_SUFFIX}`
      const gz = gzipSync(Buffer.from(promotedText, 'utf8'))
      await writeFileAtomicBytes(join(dir, promotedName), gz)
      await archiveBackupFile(workspace, versions[0].name)
      await archiveBackupFile(workspace, versions[1].name)
      versions[1] = { type: 'full', name: promotedName, sha16: versions[1].sha16, rawBytes: Buffer.byteLength(promotedText), bytes: gz.length, at: versions[1].at }
    } else {
      await archiveBackupFile(workspace, versions[0].name)
    }
    versions.shift()
  }
  await writeBackupChain(workspace, chain)
  return join(dir, entry.name)
}

/** 一次性迁移：旧全量快照 → delta 链（幂等；只移不删；每槽位最新全量压缩为链基准，其余移归档+manifest/README）。 */
export async function migrateMemoryBackups(workspace, options = {}) {
  const dryRun = options !== null && typeof options === 'object' && options.dryRun === true
  const failures = []
  try {
    const resolved = workspaceOf(workspace)
    const dir = backupDirOf(resolved)
    const chain = await readBackupChain(resolved)
    const names = (await readdirSafe(dir)).filter((name) => /^\d{8}-\d{6}-[0-9a-f]{8}-.+$/.test(name) && !name.endsWith(BACKUP_FULL_SUFFIX) && !name.endsWith(BACKUP_DELTA_SUFFIX))
    const groups = new Map()
    for (const name of names.sort()) {
      const m = name.match(/^(\d{8}-\d{6})-([0-9a-f]{8})-(.+)$/)
      const rest = m === null ? name : m[3]
      let slot = ''
      let file = ''
      for (const candidate of MEMORY_SLOTS) {
        const prefix = `${candidate}-`
        if (rest.startsWith(prefix) && rest.length > prefix.length) {
          slot = candidate
          file = rest.slice(prefix.length)
          break
        }
      }
      if (slot === '') continue
      const list = groups.get(slot) ?? []
      list.push({ name, file })
      groups.set(slot, list)
    }
    const archiveDir = join(resolved, MEMORY_ARCHIVE_ROOT, localDateOf(), BACKUP_ARCHIVE_SUBDIR)
    const slots = []
    const manifest = []
    let moved = 0
    for (const [slot, list] of groups) {
      const existing = chain.slots[slot]
      if (existing !== null && typeof existing === 'object' && Array.isArray(existing.versions) && existing.versions.length > 0) continue // 幂等：已迁移
      const sorted = list.slice().sort((a, b) => a.name.localeCompare(b.name))
      const newest = sorted[sorted.length - 1]
      if (newest === undefined) continue
      const buffer = await readFile(join(dir, newest.name))
      const sha = sha16(buffer)
      const rawBytes = buffer.length
      const gz = gzipSync(buffer)
      const baseName = `${stampOf()}-${randomUUID().slice(0, 8)}-${slot}-${newest.file}${BACKUP_FULL_SUFFIX}`
      if (!dryRun) {
        await writeFileAtomicBytes(join(dir, baseName), gz)
        chain.slots[slot] = { slot, file: newest.file, createdAt: nowIso(), versions: [{ type: 'full', name: baseName, sha16: sha, rawBytes, bytes: gz.length, at: nowIso() }] }
        for (const item of sorted) {
          const itemBuffer = await readFile(join(dir, item.name))
          const itemSha256 = createHash('sha256').update(itemBuffer).digest('hex')
          const movedTo = await archiveBackupFile(resolved, item.name)
          manifest.push({
            slot,
            from: `${SUPERAGENT_DIR}/memory/${BACKUP_DIRNAME}/${item.name}`,
            to: movedTo === null ? null : movedTo.replace(`${resolved}\\`, '').replaceAll('\\', '/'),
            bytes: itemBuffer.length,
            sha256: itemSha256,
            note: item.name === newest.name ? '最新全量（已压缩为链基准）原文' : '旧全量（只移不删）',
          })
          if (movedTo !== null) moved += 1
        }
      }
      slots.push({ slot, file: newest.file, baseName, rawBytes, gzBytes: gz.length, versions: sorted.length, sha16: sha })
    }
    if (!dryRun) {
      await writeBackupChain(resolved, chain)
      await mkdir(archiveDir, { recursive: true })
      await writeFile(join(archiveDir, 'manifest.json'), `${JSON.stringify({ schemaVersion: 1, generatedAt: nowIso(), writer: 'dsh-superagent/memory-backup-migration', moved, entries: manifest }, null, 2)}\n`, 'utf8')
      await writeFile(join(archiveDir, 'README.md'), renderBackupArchiveReadme({ moved, slots, chainFile: `${SUPERAGENT_DIR}/memory/${BACKUP_DIRNAME}/${BACKUP_CHAIN_FILE}` }), 'utf8')
    }
    return { ok: true, dryRun, slots, moved, archiveDir, failures }
  } catch (error) {
    failures.push({ code: 'memory/backup-migration-failed', message: String(error).slice(0, 300) })
    return { ok: false, dryRun, slots: [], moved: 0, archiveDir: '', failures }
  }
}

/** 归档 README（新格式/还原/回退说明；写入归档目录）。 */
function renderBackupArchiveReadme({ moved, slots, chainFile }) {
  return [
    '# memory .backup 迁移归档（dev70 环6 R6-C）',
    '',
    `- 生成：${nowIso()}｜迁移文件数：${moved}｜来源：\`.superagent/memory/.backup/\`（旧格式=每次写前**全量**快照）`,
    '- 去向：本目录（manifest.json 逐文件 sha256/bytes；本步**只移不删**、内容仍在）',
    '- ⚠ 保留期：本目录位于归档根 `<date>/memory-backup/`（产物保留面）⇒ 满 `artifactRetentionDays` 后由',
    '  artifact-retention **按条目**超期清理（⛔ 不删日期目录；删除清单见 `artifact-retention/audit/`）。',
    `- 新格式：delta 链（索引 \`${chainFile}\`；每槽位 1 份 \`.full.gz\` 基准 + 其后 \`.delta.json\` 增量）`,
    '',
    '## 保留版本（delta 链内，可程序还原）',
    ...slots.map((s) => `- ${s.slot}（${s.file}）：${s.versions} 个旧版本已归档；链基准 \`${s.baseName}\`（raw ${s.rawBytes}B / gz ${s.gzBytes}B / sha16 ${s.sha16}）`),
    '',
    '## 还原步骤',
    '1. `listMemoryBackupVersions(workspace, slot)` 列链内版本（plugin/host/memory.js 导出）；',
    '2. `readMemoryBackupVersionText(workspace, slot, index)` 取版本文本（基准解压+顺序 apply delta；sha16 校验）；',
    '3. 旧版本（本归档）：manifest.json 记录原名/sha256 ⇒ 直接复制回 `.superagent/memory/<槽位文件>`。',
    '',
    '## 回退开关',
    '`plugin/host/memory.js#MEMORY_BACKUP_DELTA_ENABLED=false` ⇒ 恢复旧「全量快照+超份数淘汰」写路径（本归档不受影响）。',
    '',
  ].join('\n')
}

/** 列出某槽位 delta 链内保留版本（元信息；不含正文）。 */
export async function listMemoryBackupVersions(workspace, slot) {
  try {
    const resolved = workspaceOf(workspace)
    slotOf(slot)
    const chain = await readBackupChain(resolved)
    const slotChain = chain.slots[slot]
    const versions = Array.isArray(slotChain?.versions) ? slotChain.versions : []
    return {
      ok: true,
      slot,
      file: typeof slotChain?.file === 'string' ? slotChain.file : null,
      versions: versions.map((v, index) => ({ index, type: v.type, at: v.at ?? null, sha16: v.sha16 ?? null, bytes: v.bytes ?? null, rawBytes: v.rawBytes ?? null })),
    }
  } catch (error) {
    return { ok: false, code: 'memory/backup-list-failed', message: String(error).slice(0, 200) }
  }
}

/** 还原链内第 `index` 个版本文本（写前备份可回滚语义的程序化入口；sha16 校验；永不抛）。 */
export async function readMemoryBackupVersionText(workspace, slot, index) {
  try {
    const resolved = workspaceOf(workspace)
    slotOf(slot)
    const chain = await readBackupChain(resolved)
    const versions = Array.isArray(chain.slots[slot]?.versions) ? chain.slots[slot].versions : []
    const i = Number.isInteger(index) ? index : -1
    if (i < 0 || i >= versions.length) return { ok: false, code: 'memory/backup-not-found', message: `version ${String(index)} not found (${versions.length} retained)` }
    const text = await readBackupVersionText(resolved, versions, i)
    const sha = sha16(text)
    if (typeof versions[i].sha16 === 'string' && versions[i].sha16 !== '' && sha !== versions[i].sha16) {
      return { ok: false, code: 'memory/backup-corrupt', message: 'sha16 mismatch', expected: versions[i].sha16, actual: sha }
    }
    return { ok: true, slot, index: i, at: versions[i].at ?? null, type: versions[i].type, sha16: sha, bytes: Buffer.byteLength(text), text }
  } catch (error) {
    return { ok: false, code: 'memory/backup-read-failed', message: String(error).slice(0, 200) }
  }
}

/** 读取 JSON；不存在/损坏返回 fallback。 */
async function readJsonIfExists(path, fallback) {
  const text = await readTextIfExists(path)
  if (text === undefined || text.trim() === '') return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

/** 读取（有界）文本 + 元信息。 */
async function readBound(path, maxBytes) {
  try {
    const info = await stat(path)
    if (!info.isFile()) return { exists: true, isFile: false, bytes: info.size, mtime: info.mtimeMs, content: '', sha16: '', truncated: false }
    if (info.size > HARD_READ_CAP) {
      fail('memory/too-large', `file is too large to read (${info.size} bytes): ${path}`)
    }
    const buffer = await readFile(path)
    const content = buffer.toString('utf8')
    return {
      exists: true,
      isFile: true,
      bytes: info.size,
      mtime: info.mtimeMs,
      content: content.length > maxBytes ? content.slice(0, maxBytes) : content,
      sha16: sha16(buffer),
      truncated: content.length > maxBytes,
    }
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') {
      return { exists: false, isFile: false, bytes: 0, mtime: null, content: '', sha16: '', truncated: false }
    }
    throw error
  }
}

/** 构建默认槽位内容（B 模式 sidecar 初始化）。 */
function defaultSlotContent(slot, now = new Date()) {
  const stamp = displayTime(now)
  switch (slot) {
    case 'index':
      return [
        '# 项目档案 · 索引（一页纸）',
        '',
        '> fw supreagent 外置档案的入口页：开工先读这一页，再按指针读需要的节。',
        '',
        '## 槽位与文件',
        '',
        '| 槽位 | 文件 | 写模式 |',
        '|---|---|---|',
        '| 索引 | 索引.md | 受管更新 |',
        '| 介绍 | 介绍.md | 需批准 |',
        '| 总纲 | 总纲.md | 需批准 |',
        '| 状态 | 状态.md | 自动更新（带日期快照） |',
        '| 流程 | 流程.md | 需批准 |',
        '| 历史 | 历史.md | **只追加** |',
        '| 待办 | 待办.md | 追加 |',
        '',
        '## 硬性不变量（代码强制）',
        '- 工单终态（done/abandoned 或 needs_you 终态等价；paused 不是终态）必须落历史 + 更新状态，否则不允许完成（needs_you(reason=memory-blocked)）。',
        '- 历史只追加；介绍/总纲/流程需用户批准；受保护路径只读。',
        '- 档案漂移（外部改动/超期）未处理时不允许完成；归档只移动不删除。',
        '- 单写者 + 每次写审计（audit.jsonl）。',
        '',
        `<!-- 初始化：${stamp} -->`,
        '',
      ].join('\n')
    case 'intro':
      return [
        '# 介绍',
        '',
        '## 目标',
        '（待补：项目要解决什么问题、给谁用）',
        '',
        '## 需求原文',
        '（待补：用户原话/关键要求，逐字摘录）',
        '',
        '## 范围',
        '- 做：',
        '- 不做：',
        '',
      ].join('\n')
    case 'charter':
      return [
        '# 总纲',
        '',
        '## 架构',
        '（待补：模块/数据流/关键文件指针）',
        '',
        '## 核心不变量',
        '（待补：不可破坏的规则；用代码断言能表达的那种）',
        '',
        '## 设计口径',
        '（待补：单一权威与边界）',
        '',
      ].join('\n')
    case 'status':
      return [
        '# 状态',
        '',
        `## 当前状态（快照 ${stamp}）`,
        `- 更新时间：${new Date().toISOString()}`,
        '- 最近完成：—',
        '- 下一步：—',
        '- 阻断：—',
        '',
        '## 指针',
        '- 历史：历史.md（只追加）',
        '- 索引：索引.md',
        '',
      ].join('\n')
    case 'process':
      return [
        '# 流程',
        '',
        '## 里程碑',
        '（待补：批次与推进顺序）',
        '',
        '## 验收门',
        '（待补：每步的完成判据）',
        '',
        '## 收尾清单',
        '（待补：归档/日报/卸载等）',
        '',
      ].join('\n')
    case 'history':
      return '# 历史（只追加，不修改不删除）\n'
    case 'todo':
      return '# 待办\n'
    default:
      return `# ${slot}\n`
  }
}

// ---------------------------------------------------------------------------
// 早期版本 R3：历史按天分节（新记录归入 `## YYYY-MM-DD` 日期组）
// ---------------------------------------------------------------------------


/** 日期组标题（唯一 `## YYYY-MM-DD`，允许行尾空白/CRLF）。 */
const HISTORY_DATE_GROUP_RE = /^## (\d{4}-\d{2}-\d{2})[ \t]*\r?$/
/** 任意日期标题的前导日期（兼容旧格式 `## YYYY-MM-DD HH:mm · 状态 · 工单 …`）。 */
const HISTORY_HEADING_DATE_RE = /^## (\d{4}-\d{2}-\d{2})(?:[ T].*)?\r?$/

/** 一行历史标题里的日期（新日期组或旧条目；非日期标题 ⇒ ''）。 */
function historyHeadingDateOf(headingLine) {
  const line = typeof headingLine === 'string' ? headingLine : ''
  const exact = HISTORY_DATE_GROUP_RE.exec(line)
  if (exact !== null) return exact[1]
  const loose = HISTORY_HEADING_DATE_RE.exec(line)
  return loose !== null ? loose[1] : ''
}

/**
 * 判断当前历史尾部是否可把新条目**并入**当天日期组（只追加，不改旧字节）。
 * 规则：取最后一个 `## YYYY-MM-DD` 日期组；若其后又出现任何其它 `## ` 标题（旧格式条目/手写段）⇒ 不可并入；
 * 日期组日期 == 今天 且其后无其它 `## ` ⇒ 可并入。
 * @returns {{date:string, canAppend:boolean}}
 */
function historyGroupStateOf(currentText) {
  const text = typeof currentText === 'string' ? currentText : ''
  const lines = text.split('\n')
  let lastIndex = -1
  let lastDate = ''
  for (let index = 0; index < lines.length; index += 1) {
    const matched = HISTORY_DATE_GROUP_RE.exec(lines[index])
    if (matched !== null) {
      lastIndex = index
      lastDate = matched[1]
    }
  }
  if (lastIndex < 0) return { date: '', canAppend: false }
  for (let index = lastIndex + 1; index < lines.length; index += 1) {
    if (/^## /.test(lines[index])) return { date: lastDate, canAppend: false }
  }
  return { date: lastDate, canAppend: true }
}

/**
 * 渲染「本次追加块」：同日并入已有日期组（只追加 `###` 当日条目），跨天/首条/旧格式尾部 ⇒ 新开日期组。
 * @param {string} currentText 追加前历史全文（旧内容字节保持不动）
 * @param {Date} at 记录时间
 * @param {string[]} entryLines 当日条目行（首行 `### …`；不含日期组标题）
 * @returns {string} 以换行开头的追加块（交给 append 模式拼接）
 */
function renderHistoryAppendChunk(currentText, at, entryLines) {
  const date = localDateOf(at)
  const group = historyGroupStateOf(currentText)
  const body = entryLines.join('\n')
  if (group.canAppend && group.date === date) return `\n${body}\n`
  return `\n## ${date}\n\n${body}\n`
}

/** 历史条目文本（当日条目：`### 时间 · 状态 · 工单` + 元信息行；早期版本 R3 H1 按天分节的新格式）。 */
function renderHistoryEntry(ticket, at = new Date()) {
  const id = typeof ticket?.id === 'string' && ticket.id !== '' ? ticket.id : '未知工单'
  const title = typeof ticket?.title === 'string' ? ticket.title : ''
  // 早期环2：六态口径（旧 failed/interrupted/blocked_memory 归一为 needs_you(+reason)；历史可读性保留 reason）。
  const logical = logicalTicketEndStatusOf(ticket)
  const status = logical.status === 'needs_you' && logical.needsYouReason !== ''
    ? `${logical.status}(${logical.needsYouReason})`
    : (logical.status !== '' ? logical.status : 'unknown')
  const summary = typeof ticket?.result?.summary === 'string' && ticket.result.summary.trim() !== ''
    ? ticket.result.summary.trim()
    : typeof ticket?.error === 'string' && ticket.error.trim() !== ''
      ? ticket.error.trim()
      : typeof ticket?.reason === 'string' && ticket.reason.trim() !== ''
        ? ticket.reason.trim()
        : '（无摘要）'
  const evidence = Array.isArray(ticket?.evidence)
    ? ticket.evidence
        .map((item) => (typeof item === 'string' ? item : typeof item?.path === 'string' ? item.path : typeof item?.ref === 'string' ? item.ref : ''))
        .filter((item) => item !== '')
    : []
  const tests = Array.isArray(ticket?.result?.tests)
    ? ticket.result.tests.map((item) => (typeof item === 'string' ? item : typeof item?.cmd === 'string' ? `${item.cmd} (${item.exit ?? '?'})` : '')).filter((item) => item !== '')
    : []
  const nextSteps = Array.isArray(ticket?.result?.nextSteps) ? ticket.result.nextSteps.filter((item) => typeof item === 'string') : []
  return [
    `### ${displayTime(at)} · ${status} · 工单 ${id}${title === '' ? '' : `「${title}」`}`,
    `- 状态：${status}`,
    `- 摘要：${summary.replace(/\s+/g, ' ').slice(0, 600)}`,
    `- 证据：${evidence.length === 0 ? '—' : evidence.slice(0, 20).join('；')}`,
    ...(tests.length === 0 ? [] : [`- 测试：${tests.slice(0, 10).join('；')}`]),
    ...(nextSteps.length === 0 ? [] : [`- 下一步：${nextSteps.slice(0, 10).join('；')}`]),
  ]
}

/**
 * 切分历史全文为「前缀 + 日期块」（**按字符偏移切片，块文本 = 原文连续片段**，保证归档/保留双方字节不变）。
 * 块 = 一个 `## ` 标题到下一个 `## ` 标题（或全文尾）之间的原文；标题里带 `YYYY-MM-DD` ⇒ 该块按日归档候选。
 * @param {string} text
 * @returns {{prefix:string, blocks:Array<{start:number,end:number,text:string,date:string,heading:string}>}}
 */
function parseHistoryBlocks(text) {
  const source = typeof text === 'string' ? text : ''
  const headingRe = /^## /gm
  const starts = []
  let matched
  while ((matched = headingRe.exec(source)) !== null) starts.push(matched.index)
  if (starts.length === 0) return { prefix: source, blocks: [] }
  const prefix = source.slice(0, starts[0])
  const blocks = []
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : source.length
    const chunk = source.slice(start, end)
    const lineEnd = chunk.indexOf('\n')
    const headingLine = lineEnd < 0 ? chunk : chunk.slice(0, lineEnd)
    blocks.push({ start, end, text: chunk, date: historyHeadingDateOf(headingLine), heading: headingLine })
  }
  return { prefix, blocks }
}

/** 单个日期区间切片（连续过期块合并；块文本逐字拼接=原文区间）。 */
function historySliceOf(blocks) {
  const first = blocks[0]
  const last = blocks[blocks.length - 1]
  const text = blocks.map((block) => block.text).join('')
  return {
    from: first.date,
    to: last.date,
    blocks: blocks.length,
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    sha256: sha16(text),
  }
}

/**
 * 早期版本 R3：计算历史按天切片归档计划（纯函数，⛔ 不写盘）。
 *
 * 口径：内容日期（本地日）**严格早于**截止日期（now − retentionDays 所在日）才归档
 * ⇒「过期当天不动、**次日执行**」；只在有日期标题的块上判定（无日期头手写段永不移动）；
 * 连续过期块合并为一个「日期区间切片」，其余块原样保留（keptText 为原文片段拼接）。
 *
 * @param {string} text 历史全文
 * @param {{now:Date, retentionDays:number}} input
 */
function planHistoryArchive(text, input = {}) {
  const now = input.now instanceof Date && Number.isFinite(input.now.getTime()) ? input.now : new Date()
  const retained = Number.isInteger(input.retentionDays) && input.retentionDays > 0 ? input.retentionDays : DEFAULT_MEMORY_OPTIONS.archiveDays
  const cutoffMs = now.getTime() - retained * 24 * 60 * 60 * 1000
  const cutoffDate = localDateOf(new Date(cutoffMs))
  const parsed = parseHistoryBlocks(text)
  const isExpired = (block) => block.date !== '' && block.date < cutoffDate
  const expired = parsed.blocks.filter(isExpired)
  const expiredStarts = new Set(expired.map((block) => block.start))
  const slices = []
  let run = []
  for (const block of parsed.blocks) {
    if (expiredStarts.has(block.start)) {
      run.push(block)
      continue
    }
    if (run.length > 0) {
      slices.push(historySliceOf(run))
      run = []
    }
  }
  if (run.length > 0) slices.push(historySliceOf(run))
  const keptText = parsed.prefix + parsed.blocks.filter((block) => !expiredStarts.has(block.start)).map((block) => block.text).join('')
  return {
    now,
    retentionDays: retained,
    cutoffDate,
    totalBlocks: parsed.blocks.length,
    movedBlocks: expired.length,
    slices,
    keptText,
    keptBytes: Buffer.byteLength(keptText, 'utf8'),
    movedBytes: slices.reduce((sum, slice) => sum + slice.bytes, 0),
  }
}

/** 状态快照文本（整文件替换；旧内容在 .backup/）。 */
function renderStatusSnapshot(snapshot = {}, at = new Date()) {
  const value = snapshot !== null && typeof snapshot === 'object' ? snapshot : {}
  const completed = typeof value.completed === 'string' ? value.completed : typeof value['最近完成'] === 'string' ? value['最近完成'] : '—'
  const next = typeof value.next === 'string' ? value.next : typeof value.nextSteps === 'string' ? value.nextSteps : typeof value['下一步'] === 'string' ? value['下一步'] : '—'
  const block = typeof value.blocked === 'string' ? value.blocked : typeof value['阻断'] === 'string' ? value['阻断'] : '—'
  const note = typeof value.note === 'string' ? value.note : typeof value['备注'] === 'string' ? value['备注'] : ''
  return [
    '# 状态',
    '',
    `## 当前状态（快照 ${displayTime(at)}）`,
    `- 更新时间：${at.toISOString()}`,
    `- 最近完成：${completed}`,
    `- 下一步：${next}`,
    `- 阻断：${block}`,
    ...(note === '' ? [] : ['', `## 备注`, note]),
    '',
    '## 指针',
    '- 历史：历史.md（只追加）',
    '- 索引：索引.md',
    '',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// 早期版本 R2：索引置顶「项目参考文档（必读）」区
// ---------------------------------------------------------------------------

/** 受管「置顶必读区」标记（refreshIndex 每次重建；行数据 = reference-docs.js 单一来源）。 */
const INDEX_REFERENCE_MARKERS = Object.freeze({
  start: '<!-- superagent:reference-docs:start -->',
  end: '<!-- superagent:reference-docs:end -->',
})
/** 自定义区标记（refreshIndex **保留**标记之间的内容，不覆盖用户手写内容）。 */
const INDEX_CUSTOM_MARKERS = Object.freeze({
  start: '<!-- superagent:custom:start -->',
  end: '<!-- superagent:custom:end -->',
})
/** refreshIndex 受管段标题（旧模板 `## 槽位与文件` 也视为受管；刷新时不保留，避免与新模板重复）。 */
const INDEX_MANAGED_HEADINGS = Object.freeze([
  '## 项目参考文档（必读）',
  '## 槽位与状态',
  '## 槽位与文件',
  '## 硬性不变量（代码强制）',
])

/**
 * 渲染索引置顶「项目参考文档（必读）」区（A→C→D→E；组序/清单来自 reference-docs.js）。
 * 存在 ⇒ Markdown 链接；缺失 ⇒ `（缺失）` 文案；E 组 ⇒ 只列路径 pointer（不读跨区内容，未核存在性）。
 */
function renderIndexReferenceLines(workspace) {
  const rows = requiredReferenceEntries(workspace)
  const lines = [
    '## 项目参考文档（必读）',
    '',
    '> dev77 R2 置顶必读区：A 公告/env/habits → C 档案七槽位 → D 暂停/交接/授权范围 → E 用户级 pointer（仅路径，不读内容）。缺失项标「缺失」，不伪造；本区为受管区，刷新后保留。',
    '',
  ]
  let group
  for (const row of rows) {
    if (row.group !== group) {
      group = row.group
      lines.push(`### ${row.groupLabel ?? row.group}`)
      lines.push('')
    }
    const label = typeof row.label === 'string' && row.label !== '' ? row.label : row.path
    if (row.pointer === true) {
      lines.push(`- ${label}：\`${row.path}\``)
      continue
    }
    if (row.exists === true) {
      lines.push(`- [${label}](<${row.path}>)`)
    } else {
      lines.push(`- ${label}：\`${row.path}\`（缺失）`)
    }
  }
  lines.push('')
  return lines
}

/**
 * 早期版本 R6：抽取索引受管「项目参考文档（必读）」区
 * （`INDEX_REFERENCE_MARKERS` start/end 标记之间）的现有文本。
 * 标记缺失/不完整（只有 start 没有 end）⇒ `undefined`（调用方走原 seed 路径或按陈旧重建）。
 * @param {string} text 索引全文
 * @returns {string|undefined}
 */
function extractIndexReferenceRegion(text) {
  const source = typeof text === 'string' ? text : ''
  const startAt = source.indexOf(INDEX_REFERENCE_MARKERS.start)
  if (startAt < 0) return undefined
  const from = startAt + INDEX_REFERENCE_MARKERS.start.length
  const endAt = source.indexOf(INDEX_REFERENCE_MARKERS.end, from)
  if (endAt < 0) return undefined
  return source.slice(from, endAt)
}

/**
 * 早期版本 R6：受管区**确定性**比对口径（无随机/时变字段，可单测）：
 * 统一 CRLF/CR → LF、去每行行尾空白、去首尾空行；其余字符逐字比较。
 * @param {string} text
 * @returns {string}
 */
function normalizeIndexReferenceRegion(text) {
  const source = typeof text === 'string' ? text.replace(/\r\n?/gu, '\n') : ''
  return source
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/u, ''))
    .join('\n')
    .replace(/^\n+/u, '')
    .replace(/\n+$/u, '')
}

/**
 * 抽取索引「自定义区」文本（刷新保留）：
 *  1) 有 custom 标记 ⇒ 标记之间原样保留；
 *  2) 无标记（旧索引/用户直接手写）⇒ 保留 refreshIndex 不认识的 `##` 段 + 受管页脚（`<!-- 重建/初始化：… -->`）之后的追加文本。
 * 返回 '' 表示无自定义内容（不输出自定义区标记）。
 * @param {string} text 现有索引全文
 * @returns {string}
 */
function extractCustomIndexRegion(text) {
  const source = typeof text === 'string' ? text : ''
  if (source.trim() === '') return ''
  const start = source.indexOf(INDEX_CUSTOM_MARKERS.start)
  const end = start < 0 ? -1 : source.indexOf(INDEX_CUSTOM_MARKERS.end, start + INDEX_CUSTOM_MARKERS.start.length)
  if (start >= 0 && end > start) {
    return source.slice(start + INDEX_CUSTOM_MARKERS.start.length, end).trim()
  }
  const kept = []
  let currentIsCustom = false
  let afterManagedFooter = false
  for (const line of source.split(/\r?\n/)) {
    if (/^\s*<!--\s*(?:重建|初始化)：/.test(line)) {
      afterManagedFooter = true
      continue
    }
    if (afterManagedFooter === true) {
      kept.push(line)
      continue
    }
    const heading = /^##\s+(.+?)\s*$/.exec(line)
    if (heading !== null) {
      currentIsCustom = INDEX_MANAGED_HEADINGS.includes(`## ${heading[1].trim()}`) !== true
      if (currentIsCustom === true) kept.push(line)
      continue
    }
    if (currentIsCustom === true) kept.push(line)
  }
  while (kept.length > 0 && kept[0].trim() === '') kept.shift()
  while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop()
  return kept.join('\n')
}

// ---------------------------------------------------------------------------
// service
// ---------------------------------------------------------------------------

/**
 * 创建 MemoryService。
 * @param {any} [ctx] 可选 Host ctx（只用于 `ctx.logger` 可选日志，不做依赖注入）
 * @param {object} [options] 见 DEFAULT_MEMORY_OPTIONS；`slots` 支持 mapped 模式
 * @returns {object} service（全部方法 async、永不抛）
 */
export function createMemoryService(ctx, options = {}) {
  const raw = options !== null && typeof options === 'object' ? options : {}
  const settings = {
    archiveDays: typeof raw.archiveDays === 'number' && Number.isFinite(raw.archiveDays) && raw.archiveDays > 0 ? raw.archiveDays : DEFAULT_MEMORY_OPTIONS.archiveDays,
    protectedPaths: Array.isArray(raw.protectedPaths) ? raw.protectedPaths.filter((item) => typeof item === 'string' && item.trim() !== '') : [],
    slots: raw.slots !== null && typeof raw.slots === 'object' ? raw.slots : {},
    readMaxBytes: typeof raw.readMaxBytes === 'number' && Number.isFinite(raw.readMaxBytes) && raw.readMaxBytes > 0 ? raw.readMaxBytes : DEFAULT_MEMORY_OPTIONS.readMaxBytes,
    auditLimit: typeof raw.auditLimit === 'number' && Number.isFinite(raw.auditLimit) && raw.auditLimit > 0 ? Math.floor(raw.auditLimit) : DEFAULT_MEMORY_OPTIONS.auditLimit,
    backupKeep: typeof raw.backupKeep === 'number' && Number.isFinite(raw.backupKeep) && raw.backupKeep > 0 ? Math.floor(raw.backupKeep) : DEFAULT_MEMORY_OPTIONS.backupKeep,
  }

  /** 可选日志（ctx 只是可选参数，不参与逻辑）。 */
  function log(level, message) {
    try {
      const logger = ctx?.logger
      if (logger !== undefined && typeof logger[level] === 'function') logger[level](message)
    } catch {
      /* logger is optional */
    }
  }

  /** 档案根目录。 */
  function memoryDirOf(workspace) {
    return join(workspaceOf(workspace), SUPERAGENT_DIR, 'memory')
  }

  /** 槽位解析：mapped 优先，否则 sidecar。 */
  function slotConfig(workspace, slot) {
    const mapped = settings.slots[slot]
    const memoryDir = memoryDirOf(workspace)
    if (mapped !== null && typeof mapped === 'object' && typeof mapped.path === 'string' && mapped.path.trim() !== '') {
      const writeMode = ['append', 'managed', 'readonly'].includes(mapped.writeMode) ? mapped.writeMode : 'managed'
      const path = isAbsolute(mapped.path) ? resolve(mapped.path) : resolve(memoryDir, mapped.path)
      return { slot, path, writeMode, mapped: true, insideMemoryDir: isUnder(path, memoryDir) }
    }
    return { slot, path: join(memoryDir, SLOT_FILES[slot]), writeMode: null, mapped: false, insideMemoryDir: true }
  }

  /** 是否命中受保护路径（仅用户配置的 protectedPaths；不包含插件自己的 memory 目录）。 */
  function protectedReason(workspace, path) {
    const targets = settings.protectedPaths.map((item) => (isAbsolute(item) ? resolve(item) : resolve(workspace, item)))
    for (const target of targets) if (isUnder(path, target)) return target
    return undefined
  }

  /** 槽位文件路径归一（总量统计去重键：分隔符 + Windows 大小写）。 */
  function documentPathKeyOf(path) {
    return String(path).replace(/\\/gu, '/').toLowerCase()
  }

  /**
   * 全文档合计字节（`.superagent/memory/**` 的上下文记忆文档＝7 个槽位文件；mapped 槽位按唯一路径去重）。
   * ⛔ 不计 audit.jsonl / pending-approvals.json / 档案状态.json / `.backup/` / `归档/`（机器元数据/备份/归档产物，
   * 非上下文记忆文档；归档仍在 memory/归档/ 内，若计入则「先归档腾空间」恒失败）。
   * @param {string} workspace
   * @returns {Promise<number>}
   */
  async function memoryDocumentBytesLocked(workspace) {
    let total = 0
    const seen = new Set()
    for (const slot of MEMORY_SLOTS) {
      const config = slotConfig(workspace, slot)
      const key = documentPathKeyOf(config.path)
      if (seen.has(key)) continue
      seen.add(key)
      try {
        const info = await stat(config.path)
        if (info.isFile()) total += info.size
      } catch (error) {
        if (error !== null && typeof error === 'object' && error.code === 'ENOENT') continue
        throw error
      }
    }
    return total
  }

  /** 总量超限统一结构化拒绝（`memory/too-large` + 归档提示；fail-closed，⛔ 静默截断）。 */
  function failMemoryTotalTooLarge(projectedBytes, detail = {}) {
    fail('memory/too-large', `档案全文档合计将超上限：写入后约 ${projectedBytes} 字节 > ${MEMORY_TOTAL_MAX_BYTES} 字节（1MB≈34.9 万字）。请先 superagent_memory_archive 归档腾出空间（只移不删），再重试本次写入。`, {
      limitBytes: MEMORY_TOTAL_MAX_BYTES,
      projectedBytes,
      hint: '先 superagent_memory_archive 归档（只移不删）腾出空间后重试',
      ...detail,
    })
  }

  /**
   * 写入前「写入后总量」校验（调用方已持锁；deltaBytes = 写入后该槽位字节 − 写入前该槽位字节）。
   * @param {string} workspace
   * @param {number} deltaBytes
   * @param {object} [detail]
   * @returns {Promise<{totalBytes:number, projectedBytes:number, limitBytes:number}>}
   */
  async function enforceMemoryTotalLocked(workspace, deltaBytes, detail = {}) {
    const totalBytes = await memoryDocumentBytesLocked(workspace)
    const delta = Number.isFinite(deltaBytes) ? deltaBytes : 0
    const projectedBytes = totalBytes + delta
    if (projectedBytes > MEMORY_TOTAL_MAX_BYTES) {
      failMemoryTotalTooLarge(projectedBytes, { ...detail, totalBytes, deltaBytes: delta })
    }
    return { totalBytes, projectedBytes, limitBytes: MEMORY_TOTAL_MAX_BYTES }
  }

  /** 每个 workspace 一个进程内队列（单写者）。 */
  const queues = new Map()

  /** 获取跨进程锁（返回 release；拿不到抛 memory/locked）。 */
  async function acquireLock(memoryDir) {
    await mkdir(memoryDir, { recursive: true })
    const lockPath = join(memoryDir, '.lock')
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    for (;;) {
      try {
        const handle = await open(lockPath, 'wx')
        try {
          await handle.writeFile(`${process.pid}\n${Date.now()}\n`, 'utf8')
        } finally {
          await handle.close().catch(() => {})
        }
        return async () => {
          await unlink(lockPath).catch(() => {})
        }
      } catch (error) {
        const code = error !== null && typeof error === 'object' ? error.code : undefined
        if (code !== 'EEXIST') throw error
        // 陈旧锁：持锁进程崩溃时会留下 .lock；超过 stale 窗口就清理。
        try {
          const info = await stat(lockPath)
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
            await unlink(lockPath).catch(() => {})
            continue
          }
        } catch {
          continue
        }
        if (Date.now() >= deadline) fail('memory/locked', `memory is locked by another writer (lock: ${lockPath})`)
        await new Promise((done) => setTimeout(done, LOCK_RETRY_MS))
      }
    }
  }

  /** 串行读-改-写：进程内队列 + 跨进程锁。 */
  function withLock(workspace, fn) {
    const key = memoryDirOf(workspace)
    const previous = queues.get(key) ?? Promise.resolve()
    const run = previous.then(async () => {
      const release = await acquireLock(key)
      try {
        return await fn()
      } finally {
        await release()
      }
    })
    queues.set(key, run.catch(() => {}))
    return run
  }

  async function readMeta(workspace) {
    return readJsonIfExists(join(memoryDirOf(workspace), '档案状态.json'), undefined)
  }

  async function writeMeta(workspace, meta) {
    await writeFileAtomic(join(memoryDirOf(workspace), '档案状态.json'), `${JSON.stringify(meta, null, 2)}\n`)
  }

  async function readPending(workspace) {
    const pending = await readJsonIfExists(join(memoryDirOf(workspace), 'pending-approvals.json'), { schemaVersion: 1, items: [] })
    return pending !== null && typeof pending === 'object' && Array.isArray(pending.items) ? pending : { schemaVersion: 1, items: [] }
  }

  async function writePending(workspace, pending) {
    await writeFileAtomic(join(memoryDirOf(workspace), 'pending-approvals.json'), `${JSON.stringify({ schemaVersion: 1, ...pending, items: [...pending.items] }, null, 2)}\n`)
  }

  /** 追加审计（best-effort：审计失败不影响状态写入）。 */
  async function auditWrite(workspace, entry) {
    try {
      const dir = memoryDirOf(workspace)
      await mkdir(dir, { recursive: true })
      await appendFile(join(dir, 'audit.jsonl'), `${JSON.stringify({ at: nowIso(), ...entry })}\n`, 'utf8')
    } catch {
      /* audit is best-effort */
    }
  }

  /** 写前备份（best-effort；失败会抛由 safe 转成结果）。 */
  async function backupSlot(workspace, config) {
    const existing = await readTextIfExists(config.path)
    if (existing === undefined) return undefined
    // 早期版本 / 0.6.41 环6 R6-C：delta 链（基准 `.full.gz` + delta）；
    // 任何失败回退旧全量格式（写前备份不丢）。回退开关见 MEMORY_BACKUP_DELTA_ENABLED。
    if (MEMORY_BACKUP_DELTA_ENABLED === true) {
      try {
        const backupPath = await appendChainBackup(workspace, config, existing, settings.backupKeep)
        // 迁移后/回退切换期可能残留旧格式全量快照：同一槽位的旧全量**只移不删**入归档（fail-soft）。
        try {
          const base = config.path.split(/[\\/]/).pop()
          for (const name of await readdirSafe(backupDirOf(workspace))) {
            if (!name.endsWith(`-${config.slot}-${base}`)) continue
            await archiveBackupFile(workspace, name)
          }
        } catch {
          /* best-effort */
        }
        return backupPath
      } catch {
        /* fall through to legacy full snapshot */
      }
    }
    return await backupSlotLegacy(workspace, config, existing)
  }

  /** 旧格式写前备份：全量副本 + 超 backupKeep 份 unlink（回退开关/链写入失败兜底路径）。 */
  async function backupSlotLegacy(workspace, config, existing) {
    const backupDir = join(memoryDirOf(workspace), '.backup')
    await mkdir(backupDir, { recursive: true })
    const name = `${stampOf()}-${randomUUID().slice(0, 8)}-${config.slot}-${config.path.split(/[\\/]/).pop()}`
    const target = join(backupDir, name)
    await writeFileAtomic(target, existing)
    // 只保留最近 backupKeep 份同槽位备份（旧全量格式的原有淘汰语义；开 delta 链后不走本路径）。
    try {
      const names = (await readdir(backupDir)).filter((item) => item.endsWith(`-${config.slot}-${config.path.split(/[\\/]/).pop()}`)).sort()
      while (names.length > settings.backupKeep) {
        const oldest = names.shift()
        if (oldest !== undefined) await unlink(join(backupDir, oldest)).catch(() => {})
      }
    } catch {
      /* prune best-effort */
    }
    return target
  }

  /**
   * 写一个槽位（调用方必须已持锁）。
   * @param {string} workspace
   * @param {string} slot
   * @param {string} content
   * @param {{ action: string, mode?: 'replace'|'append', reason?: string, ticketId?: string, approved?: boolean, managed?: boolean }} meta
   */
  async function writeSlotLocked(workspace, slot, content, meta = {}) {
    const config = slotConfig(workspace, slot)
    if (config.writeMode === 'readonly') fail('memory/readonly', `slot "${slot}" is mapped readonly: ${config.path}`)
    if (APPROVAL_REQUIRED_SLOTS.includes(slot) && meta.approved !== true) {
      fail('memory/approval-required', `slot "${slot}" requires user approval; use requestApproval/approve first`)
    }
    if (APPEND_ONLY_SLOTS.includes(slot) && meta.mode === 'replace' && meta.archive !== true) {
      fail('memory/append-only', `slot "${slot}" is append-only; replace/update is rejected`)
    }
    const protectedDir = protectedReason(workspace, config.path)
    if (protectedDir !== undefined) fail('memory/protected-path', `refusing to write a protected path (${protectedDir})`, { path: config.path })

    const current = await readTextIfExists(config.path)
    const beforeSha16 = current === undefined ? '' : sha16(current)
    const backupPath = await backupSlot(workspace, config)
    const at = new Date()
    let nextText
    if (meta.mode === 'append') {
      const base = current === undefined ? '' : current
      const separator = base === '' ? '' : base.endsWith('\n') ? '' : '\n'
      nextText = `${base}${separator}${content}`
    } else if (config.writeMode === 'managed') {
      const begin = `<!-- superagent:begin:${slot} -->`
      const end = `<!-- superagent:end:${slot} -->`
      const base = current === undefined ? '' : current
      const pattern = new RegExp(`\\n?${begin}[\\s\\S]*?${end}\\n?`)
      const block = `\n${begin}\n${content.replace(/\s+$/, '')}\n${end}\n`
      nextText = pattern.test(base) ? base.replace(pattern, block) : `${base}${base.endsWith('\n') || base === '' ? '' : '\n'}${block}`
    } else {
      nextText = content
    }
    // 早期版本 U 环：**写入前**校验「写入后全文档总量」；
    // 超 1MB ⇒ 结构化拒绝 memory/too-large + 提示先 superagent_memory_archive 归档（fail-closed，⛔ 静默截断）。
    const nextBytes = Buffer.byteLength(nextText, 'utf8')
    const currentBytes = current === undefined ? 0 : Buffer.byteLength(current, 'utf8')
    const totalCheck = await enforceMemoryTotalLocked(workspace, nextBytes - currentBytes, { slot, action: meta.action ?? 'write' })
    await writeFileAtomic(config.path, nextText)
    const info = await stat(config.path)
    const afterSha16 = sha16(nextText)
    const memoryMeta = (await readMeta(workspace)) ?? { schemaVersion: MEMORY_SCHEMA_VERSION, revision: 0, slots: {}, updatedAt: nowIso(), archiveDays: settings.archiveDays }
    memoryMeta.revision = (Number.isInteger(memoryMeta.revision) ? memoryMeta.revision : 0) + 1
    memoryMeta.updatedAt = at.toISOString()
    memoryMeta.archiveDays = settings.archiveDays
    if (memoryMeta.slots === undefined || typeof memoryMeta.slots !== 'object') memoryMeta.slots = {}
    memoryMeta.slots[slot] = {
      path: config.path,
      mapped: config.mapped,
      writeMode: config.writeMode,
      exists: true,
      bytes: info.size,
      mtime: info.mtimeMs,
      sha16: afterSha16,
      baselineMtime: info.mtimeMs,
      baselineSha16: afterSha16,
      updatedAt: at.toISOString(),
    }
    await writeMeta(workspace, memoryMeta)
    await auditWrite(workspace, {
      action: meta.action ?? 'write',
      slot,
      path: config.path,
      ticketId: meta.ticketId ?? null,
      reason: meta.reason ?? null,
      beforeSha16,
      afterSha16,
      backup: backupPath ?? null,
      revision: memoryMeta.revision,
    })
    return {
      slot,
      path: config.path,
      beforeSha16,
      afterSha16,
      bytes: info.size,
      mtime: info.mtimeMs,
      revision: memoryMeta.revision,
      backupPath: backupPath ?? null,
      // 早期版本 U 环：写入后全文档合计字节（验收「total bytes before/after 实测」用）。
      memoryTotalBytes: totalCheck.projectedBytes,
      memoryTotalLimitBytes: totalCheck.limitBytes,
    }
  }

  /** 初始化（幂等）：目录/槽位模板/meta/pending/audit/backup/归档 目录。 */
  async function initLocked(workspace) {
    const memoryDir = memoryDirOf(workspace)
    await mkdir(memoryDir, { recursive: true })
    await mkdir(join(memoryDir, '.backup'), { recursive: true })
    await mkdir(join(memoryDir, '归档'), { recursive: true })
    const created = []
    for (const slot of MEMORY_SLOTS) {
      const config = slotConfig(workspace, slot)
      if (config.mapped) continue // 映射到现有文件：不创建、不迁移
      const exists = await readTextIfExists(config.path)
      if (exists === undefined) {
        await writeFileAtomic(config.path, defaultSlotContent(slot))
        created.push(slot)
      }
    }
    const pendingPath = join(memoryDir, 'pending-approvals.json')
    if ((await readTextIfExists(pendingPath)) === undefined) await writeFileAtomic(pendingPath, `${JSON.stringify({ schemaVersion: 1, items: [] }, null, 2)}\n`)
    const auditPath = join(memoryDir, 'audit.jsonl')
    if ((await readTextIfExists(auditPath)) === undefined) await writeFileAtomic(auditPath, '')
    let meta = await readMeta(workspace)
    if (meta === undefined) {
      meta = { schemaVersion: MEMORY_SCHEMA_VERSION, revision: 0, updatedAt: nowIso(), archiveDays: settings.archiveDays, slots: {}, archived: [] }
    }
    if (meta.slots === undefined || typeof meta.slots !== 'object') meta.slots = {}
    if (!Array.isArray(meta.archived)) meta.archived = []
    for (const slot of MEMORY_SLOTS) {
      const config = slotConfig(workspace, slot)
      const info = await readBound(config.path, 0)
      const previous = meta.slots[slot] ?? {}
      meta.slots[slot] = {
        path: config.path,
        mapped: config.mapped,
        writeMode: config.writeMode,
        exists: info.exists,
        bytes: info.bytes,
        mtime: info.mtime,
        sha16: info.sha16,
        baselineMtime: typeof previous.baselineMtime === 'number' ? previous.baselineMtime : info.mtime,
        baselineSha16: typeof previous.baselineSha16 === 'string' && previous.baselineSha16 !== '' ? previous.baselineSha16 : info.sha16,
        updatedAt: typeof previous.updatedAt === 'string' ? previous.updatedAt : nowIso(),
      }
    }
    meta.archiveDays = settings.archiveDays
    await writeMeta(workspace, meta)
    return { memoryDir, created, meta }
  }

  /** 公共 init：先队列/锁再初始化。 */
  async function init(workspace) {
    return safe(async () => {
      const dir = memoryDirOf(workspace)
      const result = await withLock(workspace, () => initLocked(workspace))
      log('info', `superagent memory: initialized ${dir} (created ${result.created.length} slot(s))`)
      return ok({ workspace: workspaceOf(workspace), memoryDir: dir, created: result.created, revision: result.meta.revision, slots: MEMORY_SLOTS })
    })
  }

  /** 内部：读槽位（要求已初始化）。 */
  async function readSlotInternal(workspace, slot) {
    const config = slotConfig(workspace, slot)
    const info = await readBound(config.path, settings.readMaxBytes)
    return { ...info, slot, path: config.path, mapped: config.mapped, writeMode: config.writeMode }
  }

  /** 读索引（不存在则先 init）。 */
  async function readIndex(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const existing = await readSlotInternal(resolved, 'index')
      if (!existing.exists) await withLock(resolved, () => initLocked(resolved))
      const info = await readSlotInternal(resolved, 'index')
      return ok({ workspace: resolved, slot: 'index', path: info.path, exists: info.exists, bytes: info.bytes, mtime: info.mtime, sha16: info.sha16, content: info.content, truncated: info.truncated })
    })
  }

  /** 读某槽位全文（有界；不存在先 init）。 */
  async function readSlot(workspace, slot) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const name = slotOf(slot)
      let info = await readSlotInternal(resolved, name)
      if (!info.exists && !slotConfig(resolved, name).mapped) {
        await withLock(resolved, () => initLocked(resolved))
        info = await readSlotInternal(resolved, name)
      }
      return ok({ workspace: resolved, slot: name, path: info.path, exists: info.exists, bytes: info.bytes, mtime: info.mtime, sha16: info.sha16, content: info.content, truncated: info.truncated })
    })
  }

  /**
   * 档案状态（内部实现）。
   *
   * 早期版本：`readOnly !== true` 时保持原行为（先 init：建目录/槽位/取锁）；
   * `readOnly === true` 时**只读**——不 mkdir、不取锁、不 init，目录不存在就返回空槽位/`initialized:false`。
   * 看板 GET 用只读路径，避免"读快照顺带初始化 .superagent/memory/"（早期版本前 profile/godot 工作区被污染的根因）。
   */
  async function statusInternal(resolved, options = {}) {
    const readOnly = options?.readOnly === true
    if (readOnly !== true) await withLock(resolved, () => initLocked(resolved))
    const meta = (await readMeta(resolved)) ?? { slots: {}, revision: 0, updatedAt: nowIso(), archived: [] }
    const slots = []
    const driftItems = []
    const now = Date.now()
    for (const slot of MEMORY_SLOTS) {
      const config = slotConfig(resolved, slot)
      const info = await readBound(config.path, 0)
      const baseline = meta.slots?.[slot] ?? {}
      const stale = info.exists
        ? typeof baseline.baselineSha16 === 'string' && baseline.baselineSha16 !== '' && info.sha16 !== baseline.baselineSha16
        : baseline.exists === true
      const old = info.exists && typeof info.mtime === 'number' ? now - info.mtime > settings.archiveDays * 24 * 60 * 60 * 1000 : false
      const row = {
        slot,
        path: config.path,
        mapped: config.mapped,
        writeMode: config.writeMode,
        exists: info.exists,
        bytes: info.bytes,
        mtime: info.mtime,
        sha16: info.sha16,
        stale,
        archiveDue: old,
        approvalRequired: APPROVAL_REQUIRED_SLOTS.includes(slot),
        appendOnly: APPEND_ONLY_SLOTS.includes(slot),
      }
      slots.push(row)
      if (stale) driftItems.push({ slot, expectedSha16: baseline.baselineSha16 ?? '', actualSha16: info.sha16, expectedMtime: baseline.baselineMtime ?? null, actualMtime: info.mtime })
    }
    const pending = await readPending(resolved)
    const audit = await readAuditInternal(resolved, { limit: settings.auditLimit })
    const synced = driftItems.length === 0 && pending.items.length === 0
    return ok({
      workspace: resolved,
      memoryDir: memoryDirOf(resolved),
      schemaVersion: MEMORY_SCHEMA_VERSION,
      revision: Number.isInteger(meta.revision) ? meta.revision : 0,
      updatedAt: meta.updatedAt ?? null,
      slots,
      pendingApprovals: { count: pending.items.length, items: pending.items.map((item) => ({ id: item.id, slot: item.slot, createdAt: item.createdAt, reason: item.reason ?? null, bytes: typeof item.content === 'string' ? item.content.length : 0 })) },
      drift: { count: driftItems.length, slots: driftItems },
      auditTail: audit.items,
      archiveDue: slots.filter((row) => row.archiveDue).map((row) => row.slot),
      synced,
      ...(readOnly === true ? { readOnly: true, initialized: options?.initialized === true } : {}),
    })
  }

  /** 档案状态（写路径/原行为：不存在先 init）。 */
  async function status(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      return statusInternal(resolved)
    })
  }

  /**
   * 早期版本：**只读**档案状态（看板 GET 专用）。
   * 绝不 mkdir / 取锁 / init；memory 目录不存在 ⇒ `initialized:false` + 空槽位（不产生 `.superagent/`）。
   */
  async function statusReadOnly(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      let initialized = false
      try {
        const info = await stat(memoryDirOf(resolved))
        initialized = typeof info.isDirectory === 'function' ? info.isDirectory() : true
      } catch {
        initialized = false
      }
      return statusInternal(resolved, { readOnly: true, initialized })
    })
  }

  /**
   * 追加：只允许 history；带时间/工单号前缀。
   * 早期版本 R3：history 新记录按天分节（并入当天日期组/新开组，只追加不改旧字节）；
   * todo 已并入需批准槽位 ⇒ 直接 append 返回 `memory/approval-required`（走 requestApproval → approve）。
   */
  async function append(workspace, slot, text, meta = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const name = slotOf(slot)
      if (name === 'todo') {
        fail('memory/approval-required', 'slot "todo" requires user approval; use requestApproval then approve')
      }
      if (!APPENDABLE_SLOTS.includes(name)) {
        fail('memory/append-not-allowed', `slot "${name}" is not appendable; append is limited to ${APPENDABLE_SLOTS.join('/')}`)
      }
      if (typeof text !== 'string' || text.trim() === '') fail('memory/invalid-content', 'append text must be a non-empty string')
      // 早期版本 U 环：单次写入上限 200,000 → 1,000,000 字符
      // （只防失控；实际仍受全文档合计 1MB 约束——写入前总量校验在 writeSlotLocked 内统一做）。
      if (text.length > 1000000) fail('memory/too-large', 'append text is too large (max 1000000 chars；全文档合计上限 1MB)')
      const ticketId = typeof meta?.ticketId === 'string' ? meta.ticketId : undefined
      const at = metaAtOf(meta) ?? new Date()
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const config = slotConfig(resolved, name)
        const current = await readTextIfExists(config.path)
        let entry
        if (name === 'history') {
          const header = ticketId === undefined ? `### ${displayTime(at)}` : `### ${displayTime(at)} · 工单 ${ticketId}`
          const entryLines = [header, ...text.trim().split('\n')]
          entry = renderHistoryAppendChunk(current === undefined ? '' : current, at, entryLines)
        } else {
          const header = ticketId === undefined ? `## ${displayTime(at)}` : `## ${displayTime(at)} · 工单 ${ticketId}`
          entry = `\n${header}\n${text.trim()}\n`
        }
        const written = await writeSlotLocked(resolved, name, entry, { action: 'append', mode: 'append', ticketId, reason: meta?.reason })
        return ok({ workspace: resolved, slot: name, ...written, appendedBytes: Buffer.byteLength(entry, 'utf8') })
      })
    })
  }

  /** 更新状态（自动写；带日期快照 + 指针；整文件替换 + 备份）。 */
  async function updateStatus(workspace, snapshot) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      let text
      if (typeof snapshot === 'string') {
        if (snapshot.trim() === '') fail('memory/invalid-content', 'status snapshot must not be empty')
        text = snapshot
      } else if (snapshot !== null && typeof snapshot === 'object') {
        text = renderStatusSnapshot(snapshot)
      } else {
        fail('memory/invalid-content', 'status snapshot must be an object or non-empty string')
      }
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const written = await writeSlotLocked(resolved, 'status', text, { action: 'update-status', mode: 'replace' })
        return ok({ workspace: resolved, ...written, snapshotAt: nowIso() })
      })
    })
  }

  /** 更新槽位：只允许 status（自动）；需要批准的槽位走 requestApproval。 */
  async function updateSlot(workspace, slot, content, meta = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const name = slotOf(slot)
      if (APPROVAL_REQUIRED_SLOTS.includes(name)) {
        fail('memory/approval-required', `slot "${name}" requires user approval; use requestApproval then approve`)
      }
      if (APPEND_ONLY_SLOTS.includes(name)) fail('memory/append-only', `slot "${name}" is append-only; update is rejected`)
      if (!['status'].includes(name)) fail('memory/update-not-allowed', `slot "${name}" is not auto-updatable; only status and index (refreshIndex) are`)
      if (typeof content !== 'string' || content.trim() === '') fail('memory/invalid-content', 'content must be a non-empty string')
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const written = await writeSlotLocked(resolved, name, content, { action: 'update', mode: 'replace', reason: meta?.reason })
        return ok({ workspace: resolved, ...written })
      })
    })
  }

  /** 申请批准：生成待批准项（不落盘目标槽位）。 */
  async function requestApproval(workspace, slot, content, meta = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const name = slotOf(slot)
      if (!APPROVAL_REQUIRED_SLOTS.includes(name)) {
        fail('memory/approval-not-needed', `slot "${name}" does not require approval (approval slots: ${APPROVAL_REQUIRED_SLOTS.join('/')})`)
      }
      if (typeof content !== 'string' || content.trim() === '') fail('memory/invalid-content', 'content must be a non-empty string')
      const config = slotConfig(resolved, name)
      if (config.writeMode === 'readonly') fail('memory/readonly', `slot "${name}" is mapped readonly: ${config.path}`)
      const protectedDir = protectedReason(resolved, config.path)
      if (protectedDir !== undefined) fail('memory/protected-path', `refusing to write a protected path (${protectedDir})`, { path: config.path })
      return withLock(resolved, async () => {
        await initLocked(resolved)
        // 早期版本 U 环：申请批准同样**写入前**校验
        // 「批准落盘后的全文档总量」（intro/charter/process 批准后整文件替换；todo 批准后追加）。
        const targetText = await readTextIfExists(config.path)
        const targetBytes = targetText === undefined ? 0 : Buffer.byteLength(targetText, 'utf8')
        const contentBytes = Buffer.byteLength(content, 'utf8')
        const totalCheck = await enforceMemoryTotalLocked(resolved, name === 'todo' ? contentBytes : contentBytes - targetBytes, { slot: name, action: 'request-approval' })
        const pending = await readPending(resolved)
        const item = {
          id: `PA-${stampOf()}-${randomUUID().slice(0, 8)}`,
          slot: name,
          content,
          reason: typeof meta?.reason === 'string' ? meta.reason : null,
          requestedBy: typeof meta?.requestedBy === 'string' ? meta.requestedBy : null,
          createdAt: nowIso(),
        }
        pending.items.push(item)
        await writePending(resolved, pending)
        await auditWrite(resolved, { action: 'request-approval', slot: name, ticketId: meta?.ticketId ?? null, pendingId: item.id, reason: item.reason, bytes: content.length })
        return ok({ workspace: resolved, pendingId: item.id, slot: name, pendingCount: pending.items.length, memoryTotalBytes: totalCheck.projectedBytes, memoryTotalLimitBytes: totalCheck.limitBytes })
      })
    })
  }

  /** 批准：真正写入目标槽位并移除待批准项。 */
  async function approve(workspace, pendingId, meta = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      if (typeof pendingId !== 'string' || pendingId.trim() === '') fail('memory/invalid-pending-id', 'pendingId must be a non-empty string')
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const pending = await readPending(resolved)
        const index = pending.items.findIndex((item) => item?.id === pendingId)
        if (index < 0) fail('memory/pending-not-found', `pending approval not found: ${pendingId}`)
        const item = pending.items[index]
        // 早期版本 R3 [H2]：待办批准后**只追加**用户批准的内容（不整文件替换，避免冲掉既有待办）；
        // intro/charter/process 保持原语义（整文件替换为批准内容）。
        const written = await writeSlotLocked(resolved, item.slot, item.content, {
          action: 'approve',
          mode: item.slot === 'todo' ? 'append' : 'replace',
          approved: true,
          ticketId: meta?.ticketId,
          reason: item.reason,
        })
        pending.items.splice(index, 1)
        await writePending(resolved, pending)
        await auditWrite(resolved, { action: 'approve-decided', slot: item.slot, pendingId, approved: true, ticketId: meta?.ticketId ?? null })
        return ok({ workspace: resolved, pendingId, slot: item.slot, ...written, pendingCount: pending.items.length })
      })
    })
  }

  /** 拒绝：只移除待批准项，不写目标槽位。 */
  async function reject(workspace, pendingId, meta = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      if (typeof pendingId !== 'string' || pendingId.trim() === '') fail('memory/invalid-pending-id', 'pendingId must be a non-empty string')
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const pending = await readPending(resolved)
        const index = pending.items.findIndex((item) => item?.id === pendingId)
        if (index < 0) fail('memory/pending-not-found', `pending approval not found: ${pendingId}`)
        const [item] = pending.items.splice(index, 1)
        await writePending(resolved, pending)
        await auditWrite(resolved, { action: 'reject', slot: item.slot, pendingId, reason: meta?.reason ?? item.reason ?? null, ticketId: meta?.ticketId ?? null })
        return ok({ workspace: resolved, pendingId, slot: item.slot, pendingCount: pending.items.length })
      })
    })
  }

  /**
   * 工单终态硬落档：历史追加一条 + 状态更新（最近完成/下一步/阻断）。
   * 任一步失败 ⇒ 恢复两份文件并返回 `{ok:false,code}`（调用方必须置 blocked_memory）。
   */
  async function onTicketEnd(workspace, ticket, meta = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      if (ticket === null || typeof ticket !== 'object') fail('memory/invalid-ticket', 'ticket must be an object')
      if (typeof ticket.id !== 'string' || ticket.id.trim() === '') fail('memory/invalid-ticket', 'ticket.id must be a non-empty string')
      // 六态口径 ⇒ done/abandoned 或 needs_you(终态等价 reason) 才可落档（paused 不是终态）。
      const logical = logicalTicketEndStatusOf(ticket)
      if (!TERMINAL_TICKET_STATUSES.includes(logical.status)) {
        fail('memory/invalid-ticket', `ticket.status must be terminal (${TERMINAL_TICKET_STATUSES.join('/')}), got "${String(ticket.status)}"`)
      }
      if (logical.status === 'needs_you' && !TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.includes(logical.needsYouReason)) {
        fail('memory/invalid-ticket', `ticket.status=needs_you 仅终态等价 reason（${TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.join('/')}）可落档，got "${String(logical.needsYouReason)}"`)
      }
      const at = metaAtOf(meta) ?? new Date()
      const historyEntryLines = renderHistoryEntry(ticket, at)
      const summary = (() => {
        const raw = ticket.result?.summary ?? ticket.error ?? ticket.reason ?? ''
        return typeof raw === 'string' && raw.trim() !== '' ? raw.trim().replace(/\s+/g, ' ').slice(0, 200) : '（无摘要）'
      })()
      const next = (() => {
        if (Array.isArray(ticket.result?.nextSteps) && ticket.result.nextSteps.length > 0) return ticket.result.nextSteps.filter((item) => typeof item === 'string').join('；').slice(0, 300)
        if (typeof ticket.pendingDecision?.question === 'string' && ticket.pendingDecision.question.trim() !== '') return `等你决定：${ticket.pendingDecision.question}`
        return '—'
      })()
      const blocked = (() => {
        const logical = logicalTicketEndStatusOf(ticket)
        if (logical.status === 'needs_you') {
          if (logical.needsYouReason === 'memory-blocked') return '档案阻塞（需用户豁免）'
          if (logical.needsYouReason === 'interrupted') return '中断（可重试）'
          if (logical.needsYouReason === 'failed') return typeof ticket.error === 'string' && ticket.error !== '' ? ticket.error : '失败'
          return '待处理（needs_you）'
        }
        return '—'
      })()
      const statusText = renderStatusSnapshot({ completed: `${displayTime(at)} 工单 ${ticket.id} — ${summary}`, next, blocked }, at)
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const historyConfig = slotConfig(resolved, 'history')
        const statusConfig = slotConfig(resolved, 'status')
        const beforeHistory = (await readTextIfExists(historyConfig.path)) ?? ''
        const beforeStatus = (await readTextIfExists(statusConfig.path)) ?? ''
        // 早期版本 R3 [H1]：按天分节只针对**新记录**——在现有全文尾部追加（旧内容字节原样保留，不重写）。
        const historyChunk = renderHistoryAppendChunk(beforeHistory, at, historyEntryLines)
        let stage = 'history'
        try {
          const historyResult = await writeSlotLocked(resolved, 'history', historyChunk, { action: 'ticket-end-history', mode: 'append', ticketId: ticket.id })
          stage = 'status'
          const statusResult = await writeSlotLocked(resolved, 'status', statusText, { action: 'ticket-end-status', mode: 'replace', ticketId: ticket.id })
          return ok({
            workspace: resolved,
            ticketId: ticket.id,
            status: ticket.status,
            history: { path: historyResult.path, bytes: historyResult.bytes, sha16: historyResult.afterSha16 },
            statusSlot: { path: statusResult.path, bytes: statusResult.bytes, sha16: statusResult.afterSha16 },
            revision: statusResult.revision,
          })
        } catch (error) {
          // 回滚两份文件，保证"失败=工单不得完成"而不是半落档。
          await writeFileAtomic(historyConfig.path, beforeHistory).catch(() => {})
          await writeFileAtomic(statusConfig.path, beforeStatus).catch(() => {})
          await auditWrite(resolved, { action: 'ticket-end-failed', slot: 'ticket-end', ticketId: ticket.id, stage, message: error instanceof Error ? error.message : String(error) })
          if (error instanceof MemoryError) throw error
          fail('memory/ticket-end-failed', `failed to write ticket-end memory at stage "${stage}": ${error instanceof Error ? error.message : String(error)}`, { stage })
        }
      })
    })
  }

  /** 会话开始注入文本：索引 + 状态摘要（≤800 字）+ 漂移警告。 */
  async function onSessionStart(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      await withLock(resolved, () => initLocked(resolved))
      const index = await readSlotInternal(resolved, 'index')
      const status = await readSlotInternal(resolved, 'status')
      const meta = (await readMeta(resolved)) ?? { revision: 0, slots: {} }
      const drift = []
      for (const slot of MEMORY_SLOTS) {
        const config = slotConfig(resolved, slot)
        const info = await readBound(config.path, 0)
        const baseline = meta.slots?.[slot] ?? {}
        if (info.exists && typeof baseline.baselineSha16 === 'string' && baseline.baselineSha16 !== '' && info.sha16 !== baseline.baselineSha16) drift.push(slot)
      }
      // 早期版本 R2 B7：按行界截断（不切半截 markdown 链接）；截断处带
      // `…（截断，全文见 .superagent/memory/）`。总长仍受 MAX_INJECT_CHARS 约束（标记计入预算）。
      const clip = (text, max) => clipAtLineBoundary(text, max)
      const parts = [
        '【fw supreagent 档案注入】开工前先看下面两段；完整档案在 .superagent/memory/。',
        '',
        '## 索引（节选）',
        clip(index.content.replace(/\s+$/, ''), INJECT_INDEX_CHARS),
        '',
        '## 状态（节选）',
        clip(status.content.replace(/\s+$/, ''), INJECT_STATUS_CHARS),
      ]
      if (drift.length > 0) parts.push('', `⚠ 检测到档案漂移（${drift.join('、')}），完成工单前需要用户确认（acceptDrift 或重读）。`)
      parts.push('', '（工单完成后插件会自动追加历史并更新状态；不要手改档案文件。）')
      let text = parts.join('\n')
      if (text.length > MAX_INJECT_CHARS) text = clipAtLineBoundary(text, MAX_INJECT_CHARS)
      return ok({ workspace: resolved, text, revision: Number.isInteger(meta.revision) ? meta.revision : 0, drift: { count: drift.length, slots: drift }, injectedAt: nowIso() })
    })
  }

  /** 读审计尾。 */
  async function readAuditInternal(workspace, options = {}) {
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : settings.auditLimit
    const path = join(memoryDirOf(workspace), 'audit.jsonl')
    const text = await readTextIfExists(path)
    if (text === undefined || text.trim() === '') return { path, items: [] }
    const lines = text.split('\n').filter((line) => line.trim() !== '')
    const items = []
    for (const line of lines.slice(-limit)) {
      try {
        items.push(JSON.parse(line))
      } catch {
        /* malformed audit line is skipped */
      }
    }
    return { path, items }
  }

  /** 读审计尾部。 */
  async function audit(workspace, options = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      await withLock(resolved, () => initLocked(resolved))
      const result = await readAuditInternal(resolved, options)
      return ok({ workspace: resolved, path: result.path, count: result.items.length, items: result.items })
    })
  }

  /**
   * 归档（30 天 / 指定 before）：只移动 + README，不删除；需 approved:true。
   * 移动后的槽位会重建空模板（旧内容在 归档/ 里）。
   */
  async function archive(workspace, before, meta = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      if (meta?.approved !== true) {
        fail('memory/approval-required', 'archive requires user approval (pass {approved:true}) and only moves files, never deletes')
      }
      let cutoff
      if (before === undefined || before === null || before === '') {
        cutoff = new Date(Date.now() - settings.archiveDays * 24 * 60 * 60 * 1000)
      } else if (before instanceof Date) {
        cutoff = before
      } else if (typeof before === 'number' || (typeof before === 'string' && before.trim() !== '')) {
        cutoff = new Date(before)
      } else {
        fail('memory/invalid-before', 'before must be a Date, epoch milliseconds, ISO string, or omitted')
      }
      if (Number.isNaN(cutoff.getTime())) fail('memory/invalid-before', `before is not a valid date: ${String(before)}`)
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const memoryDir = memoryDirOf(resolved)
        const archiveDir = join(memoryDir, '归档', stampOf())
        const moved = []
        for (const slot of MEMORY_SLOTS) {
          const config = slotConfig(resolved, slot)
          if (config.mapped) continue // 外部映射文件不移动（不属于本插件目录）
          const info = await readBound(config.path, 0)
          if (!info.exists || typeof info.mtime !== 'number' || info.mtime >= cutoff.getTime()) continue
          await mkdir(archiveDir, { recursive: true })
          const target = join(archiveDir, SLOT_FILES[slot])
          await rename(config.path, target)
          moved.push({ slot, from: config.path, to: target, bytes: info.bytes })
          await writeFileAtomic(config.path, defaultSlotContent(slot))
        }
        if (moved.length === 0) return ok({ workspace: resolved, archiveDir: null, moved: [], message: 'no files older than the cutoff' })
        const readme = [
          `# 归档 ${stampOf()}`,
          '',
          `- 归档时间：${nowIso()}`,
          `- 截止时间（before）：${cutoff.toISOString()}`,
          `- 原因：${typeof meta?.reason === 'string' ? meta.reason : '30 天归档'}`,
          `- 原则：只移动、不删除；需要时从本目录原样移回。`,
          '',
          '## 移动的文件',
          ...moved.map((item) => `- ${item.slot}：${item.from.split(/[\\/]/).pop()} → ${item.to.split(/[\\/]/).pop()}（${item.bytes} bytes）`),
          '',
        ].join('\n')
        await writeFileAtomic(join(archiveDir, 'README.md'), readme)
        const memoryMeta = (await readMeta(resolved)) ?? { schemaVersion: MEMORY_SCHEMA_VERSION, revision: 0, slots: {} }
        memoryMeta.revision = (Number.isInteger(memoryMeta.revision) ? memoryMeta.revision : 0) + 1
        memoryMeta.updatedAt = nowIso()
        if (!Array.isArray(memoryMeta.archived)) memoryMeta.archived = []
        memoryMeta.archived.push({ at: nowIso(), dir: archiveDir, before: cutoff.toISOString(), moved: moved.map((item) => item.slot), reason: meta?.reason ?? null })
        await writeMeta(resolved, memoryMeta)
        await auditWrite(resolved, { action: 'archive', archiveDir, before: cutoff.toISOString(), moved: moved.map((item) => item.slot), reason: meta?.reason ?? null, ticketId: meta?.ticketId ?? null })
        return ok({ workspace: resolved, archiveDir, moved, readmePath: join(archiveDir, 'README.md'), revision: memoryMeta.revision })
      })
    })
  }

  /**
   * 早期版本 R3：**过期内容自动按天切片归档**（里程碑触发；无需逐次用户批准）。
   *
   * 口径（按用户要求）：
   *  - 过期（默认 30 天）自动归档、**次日执行**：内容日期严格早于截止日期（now − N 天所在日）才动；
   *  - 按天切片：移动到 `.superagent/memory/归档/<YYYY-MM-DD>/`（<date>=执行日；文件按日期区间命名）+
   *    README + manifest（path/bytes/sha256/区间）；
   *  - **只移不删**：归档文本 = 历史原文连续片段（字节不变），live 历史只移除被归档片段，无任何删除调用；
   *  - 与手工 `archive()` 的批准语义分开：手工路径需 `approved:true`（用户逐次批准、整槽位移动）；
   * 本方法只由**里程碑管道注入的执行体**调用，⛔ 不注册为工具、不暴露给模型，不需逐次批准；
   *  - 幂等：无可归档内容 ⇒ 零写入（不建目录/不改 README/manifest）；重复调用不重复搬同一内容。
   *
   * @param {string} workspace
   * @param {{now?:Date|string|number, retentionDays?:number, trigger?:string, milestoneKey?:string, dryRun?:boolean}} [options]
   */
  async function autoArchive(workspace, options = {}) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const raw = options !== null && typeof options === 'object' ? options : {}
      const dryRun = raw.dryRun === true
      const now = metaAtOf({ at: raw.now }) ?? new Date()
      const retentionDays = Number.isInteger(raw.retentionDays) && raw.retentionDays > 0 ? raw.retentionDays : settings.archiveDays
      const trigger = typeof raw.trigger === 'string' && raw.trigger !== '' ? raw.trigger : 'manual'
      const milestoneKey = typeof raw.milestoneKey === 'string' && raw.milestoneKey !== '' ? raw.milestoneKey : null
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const config = slotConfig(resolved, 'history')
        if (config.mapped) return ok({ workspace: resolved, skipped: 'mapped-slot', movedBlocks: 0, slices: [] })
        const current = await readTextIfExists(config.path)
        if (current === undefined || current.trim() === '') {
          return ok({ workspace: resolved, movedBlocks: 0, slices: [], message: 'history slot is empty' })
        }
        const plan = planHistoryArchive(current, { now, retentionDays })
        if (plan.movedBlocks === 0) {
          return ok({ workspace: resolved, movedBlocks: 0, slices: [], cutoffDate: plan.cutoffDate, retentionDays })
        }
        const publicPlan = {
          dryRun,
          trigger,
          milestoneKey,
          retentionDays: plan.retentionDays,
          cutoffDate: plan.cutoffDate,
          movedBlocks: plan.movedBlocks,
          movedBytes: plan.movedBytes,
          keptBytes: plan.keptBytes,
          slices: plan.slices.map((slice) => ({ from: slice.from, to: slice.to, blocks: slice.blocks, bytes: slice.bytes, sha256: slice.sha256 })),
        }
        if (dryRun === true) return ok({ workspace: resolved, ...publicPlan, archived: false })
        const execDate = localDateOf(now)
        const memoryDir = memoryDirOf(resolved)
        const archiveDir = join(memoryDir, '归档', execDate)
        await mkdir(archiveDir, { recursive: true })
        const slices = []
        for (const slice of plan.slices) {
          const baseName = slice.from === slice.to ? `历史-${slice.from}.md` : `历史-${slice.from}_${slice.to}.md`
          const target = await freeTargetPath(archiveDir, baseName)
          await writeFileAtomic(target, slice.text)
          slices.push({
            path: target,
            file: target.split(/[\\/]/).pop(),
            from: slice.from,
            to: slice.to,
            blocks: slice.blocks,
            bytes: slice.bytes,
            sha256: slice.sha256,
          })
        }
        // 归档 README + manifest（保留；同日多次运行合并；⛔ 只移不删）。
        const readmePath = join(archiveDir, 'README.md')
        const manifestPath = join(archiveDir, 'manifest.json')
        const runIso = now.toISOString()
        const principle = '只移不删：归档内容为历史原文按日期区间的连续片段（字节不变），需要时从本目录原样移回 历史.md；本机制不含任何永久删除路径（永久删除须单独二次确认，本期未提供）。'
        let existingReadme = ''
        try {
          existingReadme = await readFile(readmePath, 'utf8')
        } catch {
          existingReadme = ''
        }
        if (existingReadme.trim() === '') {
          existingReadme = [
            `# 档案归档 ${execDate}`,
            '',
            `- 归档执行：${runIso}`,
            `- 触发：${trigger}${milestoneKey === null ? '' : `（里程碑 ${milestoneKey}）`}`,
            `- 保留天数：${plan.retentionDays}（截止日期 ${plan.cutoffDate}；按天切片、次日执行）`,
            `- 原则：${principle}`,
            '',
          ].join('\n')
        }
        const readmeSection = [
          `## 追加 ${runIso}`,
          '',
          `- 触发：${trigger}${milestoneKey === null ? '' : `（里程碑 ${milestoneKey}）`}`,
          `- 截止日期：${plan.cutoffDate}｜保留天数：${plan.retentionDays}`,
          ...slices.map((slice) => `- ${slice.file}：${slice.from}${slice.from === slice.to ? '' : ` ~ ${slice.to}`}（${slice.blocks} 块 / ${slice.bytes} bytes / sha256 ${slice.sha256}）`),
          '',
        ].join('\n')
        await writeFileAtomic(readmePath, `${existingReadme.replace(/\s+$/, '')}\n\n${readmeSection}`)
        const existingManifest = (await readJsonIfExists(manifestPath, undefined)) ?? {}
        const manifestItems = Array.isArray(existingManifest.items) ? existingManifest.items.filter((item) => item !== null && typeof item === 'object') : []
        const manifest = {
          schemaVersion: 1,
          writer: 'dsh-superagent/memory',
          slot: 'history',
          date: execDate,
          updatedAt: runIso,
          retentionDays: plan.retentionDays,
          cutoffDate: plan.cutoffDate,
          source: config.path,
          principle,
          items: [
            ...manifestItems,
            ...slices.map((slice) => ({
              file: slice.file,
              path: slice.path,
              from: slice.from,
              to: slice.to,
              blocks: slice.blocks,
              bytes: slice.bytes,
              sha256: slice.sha256,
              archivedAt: runIso,
              trigger,
              milestoneKey,
            })),
          ].slice(-500),
        }
        await writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
        // 写回 live 历史（只移除已归档片段；保留片段为原文连续字节）+ 备份/审计/meta。
        const written = await writeSlotLocked(resolved, 'history', plan.keptText, {
          action: 'auto-archive-history',
          mode: 'replace',
          archive: true,
          reason: `auto archive > ${plan.retentionDays} days (next-day, date slice)`,
        })
        const memoryMeta = (await readMeta(resolved)) ?? { schemaVersion: MEMORY_SCHEMA_VERSION, revision: 0, slots: {} }
        if (!Array.isArray(memoryMeta.archived)) memoryMeta.archived = []
        memoryMeta.archived.push({
          at: runIso,
          dir: archiveDir,
          before: plan.cutoffDate,
          moved: ['history'],
          mode: 'auto-date-slice',
          trigger,
          milestoneKey,
          slices: slices.map((slice) => ({ file: slice.file, from: slice.from, to: slice.to, bytes: slice.bytes, sha256: slice.sha256 })),
        })
        memoryMeta.updatedAt = runIso
        await writeMeta(resolved, memoryMeta)
        await auditWrite(resolved, {
          action: 'auto-archive',
          slot: 'history',
          archiveDir,
          cutoffDate: plan.cutoffDate,
          retentionDays: plan.retentionDays,
          trigger,
          milestoneKey,
          movedBlocks: plan.movedBlocks,
          slices: slices.map((slice) => ({ file: slice.file, from: slice.from, to: slice.to, bytes: slice.bytes, sha256: slice.sha256 })),
          readmePath,
          manifestPath,
          beforeSha16: written.beforeSha16,
          afterSha16: written.afterSha16,
        })
        return ok({
          workspace: resolved,
          ...publicPlan,
          archived: true,
          archiveDir,
          relArchiveDir: `归档/${execDate}`,
          slices,
          readmePath,
          manifestPath,
          history: { path: config.path, beforeSha16: written.beforeSha16, afterSha16: written.afterSha16, bytes: written.bytes, revision: written.revision },
        })
      })
    })
  }

  /** 漂移确认（M7 的"确认/重读"）：把当前文件状态记为新的 baseline。 */
  async function acceptDrift(workspace, slot) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const name = slotOf(slot)
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const config = slotConfig(resolved, name)
        const info = await readBound(config.path, 0)
        const memoryMeta = (await readMeta(resolved)) ?? { schemaVersion: MEMORY_SCHEMA_VERSION, revision: 0, slots: {} }
        if (memoryMeta.slots === undefined || typeof memoryMeta.slots !== 'object') memoryMeta.slots = {}
        memoryMeta.slots[name] = {
          ...(memoryMeta.slots[name] ?? {}),
          path: config.path,
          mapped: config.mapped,
          writeMode: config.writeMode,
          exists: info.exists,
          bytes: info.bytes,
          mtime: info.mtime,
          sha16: info.sha16,
          baselineMtime: info.mtime,
          baselineSha16: info.sha16,
          updatedAt: nowIso(),
        }
        memoryMeta.revision = (Number.isInteger(memoryMeta.revision) ? memoryMeta.revision : 0) + 1
        memoryMeta.updatedAt = nowIso()
        await writeMeta(resolved, memoryMeta)
        await auditWrite(resolved, { action: 'accept-drift', slot: name, sha16: info.sha16 })
        return ok({ workspace: resolved, slot: name, sha16: info.sha16, revision: memoryMeta.revision })
      })
    })
  }

  /**
   * 重建索引（受管更新：槽位指针 + 漂移提示 + 顶部「项目参考文档（必读）」置顶区）。
   *
   * 早期版本 R2：
   *  - 置顶区（A→C→D→E；行数据 = `host/reference-docs.js` 单一来源）每次刷新**重建但保留**在顶部；
   * 多次刷新**幂等**（置顶区/自定义区各一份、槽位表不重复；仅页脚 revision 注释随 revision 递增）；
   *  - **不覆盖自定义区**：优先保留 `custom` 标记之间内容；旧索引（无标记）保留非受管 `##` 段与页脚后追加文本。
   */
  async function refreshIndex(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      return withLock(resolved, async () => {
        await initLocked(resolved)
        const meta = (await readMeta(resolved)) ?? { slots: {} }
        const rows = []
        for (const slot of MEMORY_SLOTS) {
          const config = slotConfig(resolved, slot)
          const info = await readBound(config.path, 0)
          const baseline = meta.slots?.[slot] ?? {}
          const stale = info.exists && typeof baseline.baselineSha16 === 'string' && baseline.baselineSha16 !== '' && info.sha16 !== baseline.baselineSha16
          rows.push(`| ${slot} | ${config.path.split(/[\\/]/).pop()} | ${info.exists ? (stale ? '⚠ 漂移' : '正常') : '缺失'} |`)
        }
        // 读现有索引全文（刷新保留自定义区；读失败/不存在 ⇒ 无自定义内容，不伪造）。
        const indexConfig = slotConfig(resolved, 'index')
        const current = await readBound(indexConfig.path, MAX_READ_BYTES)
        const custom = current.exists === true ? extractCustomIndexRegion(current.content) : ''
        const customLines = custom === ''
          ? []
          : [
            INDEX_CUSTOM_MARKERS.start,
            custom,
            INDEX_CUSTOM_MARKERS.end,
            '',
          ]
        const text = [
          '# 项目档案 · 索引（一页纸）',
          '',
          '> fw supreagent 外置档案的入口页：开工先读这一页，再按指针读需要的节。',
          '',
          INDEX_REFERENCE_MARKERS.start,
          ...renderIndexReferenceLines(resolved),
          INDEX_REFERENCE_MARKERS.end,
          '',
          '## 槽位与状态',
          '',
          '| 槽位 | 文件 | 状态 |',
          '|---|---|---|',
          ...rows,
          '',
          '## 硬性不变量（代码强制）',
          '- 工单终态（done/abandoned 或 needs_you 终态等价；paused 不是终态）必须落历史 + 更新状态，否则不允许完成（needs_you(reason=memory-blocked)）。',
          '- 历史只追加；介绍/总纲/流程/待办需用户批准；受保护路径只读。',
          '- 档案漂移未处理时不允许完成；归档只移动不删除（过期内容自动按天切片、次日执行）。',
          '- 单写者 + 每次写审计（audit.jsonl）。',
          '',
          ...customLines,
          `<!-- 重建：${displayTime()} revision=${Number.isInteger(meta.revision) ? meta.revision : 0} -->`,
          '',
        ].join('\n')
        const written = await writeSlotLocked(resolved, 'index', text, { action: 'refresh-index', mode: 'replace' })
        return ok({ workspace: resolved, ...written })
      })
    })
  }

  /**
   * 早期版本 R3：确保索引含「项目参考文档（必读）」受管区。
   *
   * 早期版本 R6：从「只保证受管区存在」改为「保证受管区存在**且新鲜**」——
   *  - 受管区存在（start/end 标记完整）⇒ 用与 `refreshIndex` **完全相同的单一来源**渲染期望内容
   *    （`renderIndexReferenceLines`，行数据来自 `host/reference-docs.js`），与标记之间内容做**确定性**比对
   *    （统一 CRLF→LF / 行尾空白口径）：
   *      · 一致 ⇒ **零写入**、`{refreshed:false, reason:'managed-section-fresh'}`（陈旧 D 组「授权范围」指针不残留）；
   *      · 不一致 ⇒ 复用 `refreshIndex(resolved)` 重建（保留自定义区/幂等/单写者）、
   *        `{refreshed:true, reason:'managed-section-stale'}`；
   *  - 标记缺失（旧索引/无标记）⇒ 维持原 seed 路径行为
   *    （`legacy-index-seeded` / `missing-index-seeded`）；
   *  - 半截标记（有 start 无 end，无法比对新鲜度）⇒ 按陈旧重建（`managed-section-stale`）。
   * 供插件会话面初始化 fail-soft 调用；⛔ 不注册为工具、不改工具面计数、不改 index.js 调用点语义。
   */
  async function ensureIndexReferenceSection(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const config = slotConfig(resolved, 'index')
      const info = await readBound(config.path, MAX_READ_BYTES)
      const hasManagedStart = info.exists === true && typeof info.content === 'string' && info.content.includes(INDEX_REFERENCE_MARKERS.start)
      if (hasManagedStart === true) {
        // N7：受管区已存在 ⇒ 先比对新鲜度（单一来源渲染 vs 现有标记区；确定性口径）。
        const storedRegion = extractIndexReferenceRegion(info.content)
        if (storedRegion !== undefined) {
          const expectedRegion = normalizeIndexReferenceRegion(renderIndexReferenceLines(resolved).join('\n'))
          if (normalizeIndexReferenceRegion(storedRegion) === expectedRegion) {
            return ok({ workspace: resolved, refreshed: false, fresh: true, reason: 'managed-section-fresh', path: config.path, bytes: info.bytes, sha16: info.sha16 })
          }
        }
        // 陈旧（或半截标记无法验证）⇒ 复用 refreshIndex 重建（保留自定义区、幂等、单写者）。
        const refreshed = await refreshIndex(resolved)
        if (refreshed.ok !== true) return refreshed
        return ok({
          workspace: resolved,
          refreshed: true,
          fresh: true,
          reason: 'managed-section-stale',
          path: refreshed.path,
          bytes: refreshed.bytes,
          sha16: refreshed.afterSha16,
          revision: refreshed.revision,
        })
      }
      // 标记缺失（旧索引/无标记）⇒ 维持原 seed 路径行为不变。
      const refreshed = await refreshIndex(resolved)
      if (refreshed.ok !== true) return refreshed
      return ok({
        workspace: resolved,
        refreshed: true,
        reason: info.exists === true ? 'legacy-index-seeded' : 'missing-index-seeded',
        path: refreshed.path,
        bytes: refreshed.bytes,
        sha16: refreshed.afterSha16,
        revision: refreshed.revision,
      })
    })
  }

  /** 完整检查（插件启动/看门狗调用）：init + status。 */
  async function integrityCheck(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      const initialized = await withLock(resolved, () => initLocked(resolved))
      const state = await status(resolved)
      if (state.ok !== true) return state
      return ok({ ...state, initialized: initialized.created, checkedAt: nowIso() })
    })
  }

  /** 当前 revision（乐观并发：ticket_create 校验用）。 */
  async function revision(workspace) {
    return safe(async () => {
      const resolved = workspaceOf(workspace)
      await withLock(resolved, () => initLocked(resolved))
      const meta = (await readMeta(resolved)) ?? { revision: 0 }
      return ok({ workspace: resolved, revision: Number.isInteger(meta.revision) ? meta.revision : 0 })
    })
  }

  return {
    // 生命周期 / 读
    init,
    integrityCheck,
    readIndex,
    readSlot,
    status,
    statusReadOnly,
    audit,
    revision,
    // 写（受权限约束）
    append,
    updateStatus,
    updateSlot,
    requestApproval,
    approve,
    reject,
    onTicketEnd,
    onSessionStart,
    archive,
    // 早期版本 R3：过期内容自动按天切片归档（里程碑注入执行体；⛔ 非工具面）+ 索引置顶区补齐（H3 增量）。
    autoArchive,
    ensureIndexReferenceSection,
    acceptDrift,
    refreshIndex,
    // 只读元信息
    options: { ...settings },
    memoryDirOf: (workspace) => memoryDirOf(workspace),
  }
}
