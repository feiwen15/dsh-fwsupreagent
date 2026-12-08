/**
 * context-gen-ctx.js — F11/R7：`superagent_compress({action:"gen-ctx"})` 的**手动 ctx 导出内核**。
 *
 * （链的 M2；授权文档
 * `内部文档`；M1 口径 `早期证据目录`）。
 *
 * 口径（逐字 → 实现）：
 *  - **手动导出，不挂 scope**：不解析 scope、不读映射表/账本；只写
 *    `<workspace>/.superagent/context/_manual/<label>.md`。旧 `scopeId`/`taskKey` ⇒ 结构化
 *    `unsupported-legacy-scope`（⛔ 静默降级）。
 *  - `label?` 可选（缺省 `manual-<session 短号>`）；仅 `[A-Za-z0-9._-]`、≤128、禁 `.`/`..`/
 * 路径分隔符/尾点/Windows 保留名；非法 ⇒ `bad-label`（⛔ 不猜路径、⛔ 写盘）。
 *  - `rounds?` 缺省 = 本会话日志里的**全部真实用户轮次**（显式传仅收窄；上限
 *    `CONTEXT_EXPORT_DEFAULTS.maxRoundsPerTask`）。
 *  - **A 档**：只收真实用户消息逐字 + 助手思考/回复全文；注入/工具调用/工具结果/子代理消息/调度事件
 *    **不进本档**（渲染过滤单源 = `context-export.js#contextRoundItemsForTier`，本模块 ⛔ 第二套过滤）。
 *  - **复用 `context-export.js` 的解码/构建/渲染**：`locateSessionLogFile` → `decodeSessionLogBuffer` →
 *    `buildRoundsFromEvents` → `renderContextTaskMarkdown`（⛔ 另写切轮/渲染器）。
 *  - **幂等**：目标文件内容 sha 相同 ⇒ **0 写**（返回 `written:false, skipped:'unchanged'`）。
 *  - **写前不覆盖旧文件**：内容不同且未传 `force:true` ⇒ 结构化 `target-exists` 错误（不写；返回现有
 *    bytes/sha）；`force:true` 才原子覆盖（临时文件 + rename，失败清理临时文件）。
 *  - **只写 ctx 目录**：本模块不 import 任何 state/mapping 读写函数；不改 `state.json`、不改
 *    `.superagent/context-tasks.json`、不写 `_manifest.json`/events/settings。
 *  - 失败 **fail-soft**：永不抛，结构化 `{ok:false, code, message, ...}`。
 *
 * 边界：`gen-ctx` **只生成文件**；不改归属判断（manual 无 scope/task 归属），不自动 ack、
 * 不触发压缩。自动 ctx（`context-export.js` / F6）不受本模块影响。
 *
 * @module host/context-gen-ctx
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, normalize, relative, sep } from 'node:path'

import {
  CONTEXT_DIR_REL,
  CONTEXT_EXPORT_DEFAULTS,
  buildRoundsFromEvents,
  decodeSessionLogBuffer,
  locateSessionLogFile,
  renderContextTaskMarkdown,
} from './context-export.js'
import { sha256Of } from './context-log-codec.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const asArray = (value) => (Array.isArray(value) ? value : [])
const sortedUniqueInts = (rows) => [...new Set(asArray(rows).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
const clip = (text, max) => {
  const raw = typeof text === 'string' ? text : ''
  return raw.length > max ? `${raw.slice(0, Math.max(0, max - 1))}…` : raw
}
const errorText = (error) => (error instanceof Error ? error.message : String(error))

/** 有界展示（错误候选/缺失轮次列表/label 长度上限）。 */
export const GEN_CTX_LIMITS = Object.freeze({
  /** 错误结果里最多列出的候选数。 */
  candidates: 10,
  /** 错误结果里最多列出的缺失轮次号。 */
  missingRounds: 20,
  /** label（文件名分量）最大长度。 */
  componentMaxChars: 128,
})

/** 手动导出目录（`<workspace>/.superagent/context/_manual/`；与 scope 目录并存、不互写）。 */
export const GEN_CTX_MANUAL_DIR = '_manual'

/** Windows 设备保留名（首个 `.` 段，大小写不敏感；含扩展名形式）。 */
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/u

/** 文件 IO 注入面（默认 node:fs；单测可注入计数/模拟失败）。 */
function fsOf(deps) {
  const d = isObject(deps) ? deps : {}
  return {
    exists: typeof d.exists === 'function' ? d.exists : (path) => existsSync(path),
    readText: typeof d.readText === 'function' ? d.readText : (path) => readFileSync(path, 'utf8'),
    readFileBuffer: typeof d.readFileBuffer === 'function' ? d.readFileBuffer : (path) => readFileSync(path),
    mkdir: typeof d.mkdir === 'function' ? d.mkdir : (path) => mkdirSync(path, { recursive: true }),
    writeFile: typeof d.writeFile === 'function' ? d.writeFile : (path, text) => writeFileSync(path, text, 'utf8'),
    rename: typeof d.rename === 'function' ? d.rename : (from, to) => renameSync(from, to),
    rm: typeof d.rm === 'function' ? d.rm : (path) => rmSync(path, { force: true }),
  }
}

/** 路径安全分量（⛔ 路径穿越/绝对路径/Windows 保留字符/尾随点或空白；首点允许，如 `.foo`）。空 ⇒ ''。 */
export function safeContextComponentOf(value) {
  const text = textOf(value)
  if (text === '' || text === '.' || text === '..') return ''
  if (text.length > GEN_CTX_LIMITS.componentMaxChars) return ''
  if (/[\\/:*?"<>|\u0000-\u001f]/u.test(text)) return ''
  if (/[.\s]$/u.test(text)) return ''
  return text
}

/**
 * label → 安全文件名分量：`safeContextComponentOf` 基础安全 ＋ `[A-Za-z0-9._-]` 白名单 ＋
 * Windows 设备保留名。非法 ⇒ ''（调用方转结构化 `bad-label`，⛔ 不猜路径）。
 * @param {unknown} value
 * @returns {string}
 */
export function genCtxLabelOf(value) {
  const base = safeContextComponentOf(value)
  if (base === '') return ''
  if (/^[A-Za-z0-9._-]+$/u.test(base) === false) return ''
  if (WINDOWS_RESERVED_RE.test(base.split('.')[0].toLowerCase())) return ''
  return base
}

/**
 * 手动导出产物路径：`<workspace>/.superagent/context/_manual/<label>.md`。
 * workspace/label 非法 ⇒ ''（调用方转结构化错误，⛔ 不猜路径）。
 * @param {{workspace?:string, label?:string}} [input]
 * @returns {string}
 */
export function genCtxManualFilePathOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const label = genCtxLabelOf(i.label)
  if (workspace === '' || label === '') return ''
  return join(workspace, CONTEXT_DIR_REL, GEN_CTX_MANUAL_DIR, `${label}.md`)
}

/**
 * 缺省 label：`manual-<session 短号>`（口径同 `tools-main.js` 的会话短号：非 `[a-z0-9]` 剔除、取尾 8；
 * 无 session ⇒ `manual-nosession`）。
 * @param {unknown} sessionId
 * @returns {string}
 */
export function genCtxDefaultLabelOf(sessionId) {
  const cleaned = textOf(sessionId).toLowerCase().replace(/[^a-z0-9]/gu, '')
  return `manual-${cleaned === '' ? 'nosession' : cleaned.slice(-8)}`
}

/** workspace 内相对显示路径（forward-slash；⛔ 绝对路径泄露优先用相对）。 */
function displayPathOf(workspace, file) {
  try {
    const rel = relative(workspace, file)
    if (rel === '' || rel.startsWith('..')) return normalize(file).replace(/\\/gu, '/')
    return rel.split(sep).join('/')
  } catch {
    return normalize(file).replace(/\\/gu, '/')
  }
}

/** 读/解码/构建本会话轮次（复用 context-export 单源；支持 `deps.logFile`/`deps.homeDir` 注入）。 */
async function loadSessionRoundsOf(input) {
  const i = isObject(input) ? input : {}
  const deps = isObject(i.deps) ? i.deps : {}
  const fs = fsOf(deps)
  if (Array.isArray(deps.rounds)) {
    const rounds = deps.rounds.filter((round) => isObject(round) && Number.isInteger(round.round) && round.round > 0)
    if (rounds.length === 0) return { ok: false, code: 'no-rounds', message: '注入的 rounds 为空（⛔ 不猜）' }
    return { ok: true, rounds, source: { kind: 'injected' } }
  }
  const locate = typeof deps.locateSessionLogFile === 'function' ? deps.locateSessionLogFile : locateSessionLogFile
  const sessionId = textOf(i.sessionId)
  const located = await locate({
    sessionId,
    ...(textOf(deps.logFile) === '' ? {} : { file: textOf(deps.logFile) }),
    ...(textOf(deps.homeDir) === '' ? {} : { homeDir: textOf(deps.homeDir) }),
  })
  if (located?.ok !== true) {
    return {
      ok: false,
      code: textOf(located?.code) || 'session-log-missing',
      message: `会话日志定位失败（gen-ctx 需要本会话日志；可用 deps.logFile/homeDir 注入）：${textOf(located?.code) || 'session-log-missing'}`,
    }
  }
  let buffer
  try { buffer = fs.readFileBuffer(located.path) } catch (error) {
    return { ok: false, code: 'log-unreadable', message: `会话日志读取失败：${errorText(error).slice(0, 200)}` }
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'context/empty-log', message: `会话日志为空：${displayPathOf(textOf(i.workspace), located.path)}` }
  }
  const decoded = decodeSessionLogBuffer(buffer, deps)
  if (decoded.ok !== true) return { ok: false, code: textOf(decoded.code) || 'context/decode-failed', message: textOf(decoded.message) || '会话日志解码失败' }
  const built = buildRoundsFromEvents(decoded.events, { fullTier: false })
  if (built.ok !== true) return { ok: false, code: textOf(built.code) || 'context/no-events', message: '会话日志解码后无 rounds（⛔ 不产空 ctx）' }
  return {
    ok: true,
    rounds: built.rounds,
    source: {
      kind: 'session-log',
      path: displayPathOf(textOf(i.workspace), located.path),
      bytes: decoded.stats?.bytes ?? buffer.length,
      frames: decoded.stats?.frames ?? 0,
      events: decoded.stats?.events ?? decoded.events.length,
      rounds: built.rounds.length,
      tornTail: decoded.stats?.tornTail === true,
    },
  }
}

/** 统一失败体（fail-soft、结构化；⛔ 不伪造成功）。 */
function failOf(base, code, message, extra = {}) {
  return { ok: false, action: 'gen-ctx', ...base, code, message, failSoft: true, ...extra }
}

/**
 * `action:"gen-ctx"` 编排体（**手动导出，不挂 scope**）：
 * legacy 守卫 → label 校验/`_manual` 路径 → 读会话日志/构建 rounds → A 档渲染 → 幂等/force 写盘。
 *
 * @param {object} [input]
 * @param {string} input.workspace 工作区根（必填）
 * @param {string} [input.sessionId] 本会话 id（缺省 label/rounds 用；日志定位也用它）
 * @param {string} [input.label] 手动导出文件名（缺省 `manual-<session 短号>`；仅 `[A-Za-z0-9._-]`、≤128）
 * @param {number[]} [input.rounds] 目标轮次（缺省=本会话全部真实用户轮次；显式传仅收窄）
 * @param {boolean} [input.force] 覆盖已存在且内容不同的目标文件（缺省 false ⇒ 结构化 `target-exists`）
 * @param {object} [input.deps] 注入面（locateSessionLogFile/logFile/homeDir/rounds/文件 IO）
 * @returns {Promise<object>} 永不抛：成功 `{ok:true, ...}` / 失败 `{ok:false, code, message, failSoft:true}`
 */
export async function generateContextFile(input = {}) {
  const i = isObject(input) ? input : {}
  const deps = isObject(i.deps) ? i.deps : {}
  const fs = fsOf(deps)
  const workspace = textOf(i.workspace)
  const sessionId = textOf(i.sessionId)
  const base = { workspace, sessionId: sessionId === '' ? null : sessionId }
  if (workspace === '') return failOf(base, 'no-workspace', '缺少 workspace（⛔ 不把 ctx 写到进程 cwd）')
  try {
    // ⓪ 旧 scope 参数守卫（优先级最高；任何出现即拒，含空串/与 label 同传；⛔ 静默降级）
    if (i.scopeId !== undefined || i.taskKey !== undefined) {
      return failOf(base, 'unsupported-legacy-scope', 'scopeId/taskKey 已移除（gen-ctx 已改为手动导出，不挂 scope）⇒ ⛔ 不按 scope 生成、不静默降级；请改用 label（可选，缺省 manual-<session 短号>）')
    }
    // ① label（缺省 manual-<session 短号>）+ `_manual` 路径（不读 state/mapping）
    const labelSource = i.label === undefined ? 'default' : 'param'
    const label = labelSource === 'default' ? genCtxDefaultLabelOf(sessionId) : genCtxLabelOf(i.label)
    if (label === '') {
      const rawLabel = clip(typeof i.label === 'string' ? i.label : String(i.label), 80)
      return failOf(base, 'bad-label', `label 非法（仅 [A-Za-z0-9._-]、≤128；禁 . / .. / 路径分隔符 / 尾点 / Windows 保留名）：${rawLabel}`, { manual: { label: rawLabel } })
    }
    const absolutePath = genCtxManualFilePathOf({ workspace, label })
    if (absolutePath === '') return failOf(base, 'bad-target-path', `手动导出路径非法（label=${clip(label, 80)}；⛔ 路径穿越）`)
    const displayPath = displayPathOf(workspace, absolutePath)
    const targetBase = { manual: { label, labelSource } }
    // ② 本会话日志 → rounds（复用 context-export 解码/构建）
    const loadedRounds = await loadSessionRoundsOf({ workspace, sessionId, deps })
    if (loadedRounds.ok !== true) return failOf(base, loadedRounds.code, loadedRounds.message, { ...targetBase, log: null })
    const roundByNo = new Map(loadedRounds.rounds.map((round) => [round.round, round]))
    const sessionRounds = sortedUniqueInts(loadedRounds.rounds.map((round) => round.round))
    let requested = null
    if (i.rounds !== undefined && i.rounds !== null) {
      if (!Array.isArray(i.rounds)) return failOf(base, 'bad-rounds', 'rounds 必须是整数数组（如 [12,13]）', { ...targetBase })
      const invalid = i.rounds.filter((round) => !Number.isInteger(round) || round <= 0)
      if (invalid.length > 0) return failOf(base, 'bad-rounds', `rounds 含非法值（必须是 ≥1 的整数）：${clip(invalid.slice(0, GEN_CTX_LIMITS.candidates).join(', '), 120)}`, { ...targetBase })
      requested = sortedUniqueInts(i.rounds)
      if (requested.length === 0) return failOf(base, 'bad-rounds', 'rounds 为空（缺省不传=本会话全部轮次；⛔ 空数组不生成空文件）', { ...targetBase })
    }
    const selected = requested ?? sessionRounds
    const roundsSource = requested === null ? 'session' : 'param'
    if (selected.length === 0) {
      return failOf(base, 'no-rounds', '本会话日志没有可生成的真实用户轮次（A 档只收 source.kind=user）；请用 rounds 显式指定', { ...targetBase, log: loadedRounds.source })
    }
    // ③ rounds 上限单源 = context-export 默认值（manual 不读 mapping.config）
    const maxRounds = CONTEXT_EXPORT_DEFAULTS.maxRoundsPerTask
    if (selected.length > maxRounds) {
      return failOf(base, 'too-many-rounds', `rounds 数超上限 ${maxRounds}（CONTEXT_EXPORT_DEFAULTS.maxRoundsPerTask）⇒ 请缩小范围`, { ...targetBase, roundsCount: selected.length })
    }
    const missing = selected.filter((round) => !roundByNo.has(round))
    if (missing.length > 0) {
      return failOf(base, 'round-not-found', `目标轮次不在本会话日志中（跨会话/越界；⛔ 不生成残缺文件）：${missing.slice(0, GEN_CTX_LIMITS.missingRounds).join(', ')}${missing.length > GEN_CTX_LIMITS.missingRounds ? ` …(+${missing.length - GEN_CTX_LIMITS.missingRounds})` : ''}`, {
        ...targetBase,
        rounds: selected,
        missingRounds: missing.slice(0, GEN_CTX_LIMITS.missingRounds),
        log: loadedRounds.source,
      })
    }
    // ④ A 档渲染（渲染过滤单源 = contextRoundItemsForTier；⛔ 伪造 scope/链归属）
    const rendered = renderContextTaskMarkdown({
      task: {
        key: label,
        desc: `手动导出（label=${label}；不挂 scope；A 档全量上下文）`,
        files: [],
        attribution: { rounds: selected },
      },
      rounds: selected.map((round) => roundByNo.get(round)),
      tier: 'a',
      workspace,
      draft: false,
      sessionId,
    })
    const text = rendered.text
    const bytes = Buffer.byteLength(text, 'utf8')
    const sha256 = sha256Of(text)
    const target = { path: displayPath, absolutePath, bytes, sha256 }
    // ⑤ 幂等 / 不覆盖旧文件（除 force）/ 原子写
    let existing = null
    if (fs.exists(absolutePath) === true) {
      let existingText = ''
      try { existingText = fs.readText(absolutePath) } catch (error) {
        return failOf(base, 'read-existing-failed', `读取既有 ctx 失败（⛔ 未写）：${errorText(error).slice(0, 200)}`, { ...targetBase, file: target })
      }
      const existingSha = sha256Of(existingText)
      existing = { bytes: Buffer.byteLength(existingText, 'utf8'), sha256: existingSha }
      if (existingSha === sha256) {
        return {
          ok: true,
          action: 'gen-ctx',
          ...base,
          ...targetBase,
          rounds: selected,
          roundsSource,
          log: loadedRounds.source,
          file: { ...target, written: false, skipped: 'unchanged', existing },
          readOnly: { state: false, mapping: false },
          note: '同内容 ⇒ 0 写（幂等）；readOnly.state/mapping=false＝本次未读取该账本（manual 不依赖），不是写成功。',
        }
      }
      if (i.force !== true) {
        return failOf(base, 'target-exists', `目标 ctx 已存在且内容不同 ⇒ ⛔ 未覆盖（传 force:true 才覆盖）：${displayPath}`, {
          ...targetBase,
          rounds: selected,
          roundsSource,
          log: loadedRounds.source,
          file: { ...target, written: false, skipped: 'existing-content-differs', existing },
        })
      }
    }
    let written = false
    let tmpPath = ''
    try {
      fs.mkdir(dirname(absolutePath))
      tmpPath = `${absolutePath}.tmp-${randomUUID()}`
      fs.writeFile(tmpPath, text)
      fs.rename(tmpPath, absolutePath)
      written = true
    } catch (error) {
      if (tmpPath !== '') { try { fs.rm(tmpPath) } catch { /* 清理失败不覆盖主错误 */ } }
      return failOf(base, 'write-failed', `ctx 写入失败（⛔ 未伪造成功）：${errorText(error).slice(0, 200)}`, { ...targetBase, file: { ...target, written: false } })
    }
    return {
      ok: true,
      action: 'gen-ctx',
      ...base,
      ...targetBase,
      rounds: selected,
      roundsSource,
      log: loadedRounds.source,
      file: { ...target, written, skipped: null, ...(existing === null ? {} : { existing }) },
      readOnly: { state: false, mapping: false },
      note: `已生成手动导出 A 档 ctx（label=${label}；不挂 scope；rounds=${roundsSource === 'session' ? '本会话全部真实用户轮次' : '显式收窄'}）；只写 ${CONTEXT_DIR_REL}/${GEN_CTX_MANUAL_DIR}/，未读写 state/映射/events/settings（readOnly.state/mapping=false＝未读取，不是写成功）。`,
    }
  } catch (error) {
    return failOf(base, 'context/gen-ctx-failed', `gen-ctx 异常（fail-soft，未伪造成功）：${errorText(error).slice(0, 300)}`)
  }
}

export default { generateContextFile, genCtxDefaultLabelOf, genCtxLabelOf, genCtxManualFilePathOf, safeContextComponentOf }
