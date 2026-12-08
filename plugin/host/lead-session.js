/**
 * lead-session.js — **root 会话校验器**（唯一职责；R1/T-20261205-676 起不再解析「工作区 lead」）。
 *
 * 用户裁定（T-20261205-643）：「我需要全局取消全局lead」；T-20261205-676：「把工作区lead那个设定彻底删干净。
 * 兜底是建立scope那个会话，实在不行就报错都行」。
 *
 * 本模块现在只回答一个问题：**指定会话是不是合法 root（主会话）**——供写侧 scope.leadSessionId 校验、
 * 冷唤醒前验根、handover 目标校验复用。⛔ 不再有工作区级候选链 / attach 记录 / 解析选择：
 *  - 已删除：leadSessionCandidatesOf / leadSessionIdOf / resolve / resolveCandidates / recordFromAgent /
 *    attach 守卫 / planLeadSessionRecord / planLeadSessionsAttachOf（全局 lead 单例彻底移除）；
 *  - 保留：validateSession（live header 优先 → 冷快照 → root 五判 + 归档/账本排除）、
 *    rootSessionVerdictOf（纯函数五判）、readSessionSnapshot/readSessionLogHeader（冷快照只读证据）。
 *  - 无归属目标时由各消费面 fail-closed 到 `scope.leadSessionId`（缺失/非 root/归档 ⇒ 结构化错误 + nextActions）。
 *
 * 账本排除：state.managers / chain(s).managerSessionId / managers[].sessionId /
 * ticket.managerSessionId|workerSessionId|attempts[].sessionId / `worker-*` 前缀 ⇒ 一律不是 root。
 *
 * 约束：零 `@deepseek-ai/*` import；纯逻辑 + 只读 IO；永不抛。
 */
import { open, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

import { readProjcacheRecord } from './subagent-catalog.js'
import { resolveDshHome, sessionsDirOf, candidateFilesOf } from './session-usage.js'
import { numOf, textOf } from './status-normalize.js'
import { workspaceKeyOf } from './workspace-root.js'

/**
 * 解析失败（fail-closed）统一 code（**保留**：各消费面在「无 scope lead / 非 root / 归档」时
 * 仍按本码分流并附 `nextActions`；⛔ 不再有工作区级 lead 兜底可回退）。
 */
export const LEAD_SESSION_MISSING_CODE = 'lead-session-missing'
/** 缺归属目标时的统一结构化错误码（scope-only 口径；与 LEAD_SESSION_MISSING_CODE 同义保留旧名）。 */
export const SCOPE_LEAD_MISSING_CODE = 'scope-lead-missing'
/** 冷快照缓存 TTL（60s；header 不变，preset 变化窗口可接受）。 */
const LEAD_SESSION_CACHE_MS = 60000
/** session 日志首帧前缀读取上限（首帧远小于此；超限才回退整文件）。 */
const SESSION_LOG_PREFIX_BYTES = 512 * 1024
/** 整文件回退读取上限（防御超大文件）。 */
const SESSION_LOG_MAX_BYTES = 64 * 1024 * 1024
/**
 * 冷会话「还新鲜」阈值（注入寻址修复 R1；**秘书裁定 2026-12-03**：30 分钟）。
 * 最近活动距今 ≤ 本值 ⇒ `liveness='cold'`；超过 ⇒ `liveness='stale'`（**只排到最后、不删除**；
 * ⛔ 不新增「丢弃候选」/「静默失败」逻辑——fail-closed 仍只用原有 code）。
 * 读数不可得（`lastActivityMs=null`）⇒ 按 stale 处理（⛔ 不猜成新鲜）。
 */
const COLD_ALIVE_MS = 30 * 60 * 1000
// A3/R1：全局 lead attach 守卫已删除（不再有写侧 attach；本文件只做 root 校验）。

/**
 * C-164 A2：**空壳判定**（纯函数）。
 * `blank ∨ turns === 0 ∨ projcache 不存在`（`exists===false` 覆盖「attach 早于 projcache 写入」的竞态）。
 * `blank`/`turns` 读不到（undefined/null/非数）⇒ **不据该条判空壳**（读不到 ≠ 空壳；空白判定靠 `exists`）。
 * @param {{exists?:boolean, blank?:unknown, turns?:unknown}} [facts]
 * @returns {boolean}
 */
export function isBlankSessionOf(facts) {
  const f = isObject(facts) ? facts : {}
  if (f.exists === false) return true
  if (f.blank === true) return true
  const turns = numOf(f.turns)
  if (turns !== undefined && turns <= 0) return true
  return false
}

/**
 * C-164 A2：从 projcache 解析结果读**活性/空壳读数**（纯函数；只读；永不抛）。
 *
 * 数据源（实读确认：`~/.dsh/storages/session_projcache/sessions/<sid>.json` 顶层 `{version, record}`）：
 *  - `record.rows.sessionListMetadata.val.lastPromptAt`（毫秒）⇒ `lastPromptAtMs`
 *  - `record.rows.sessionListMetadata.val.blank`        ⇒ `blank`
 *  - `record.rows.sessionStats.val.turns`               ⇒ `turns`
 *  - `record.rows.sessionStats.val.openStep.startTime`  ⇒ `openStepStartMs`（在跑步骤的起始时刻）
 * `exists=false`（`readProjcacheRecord` 返回 null）⇒ 全部 undefined、`isBlank=true`。
 *
 * **活性读数（定稿①）= `max(lastPromptAt, projcacheMtime, openStep.startTime)`**：
 *  - 三个源各自独立取值，**读不到的源不参与 max**（`undefined`/非数/`<=0` 一律忽略）；
 *  - `projcacheMtime` 由调用方经入参 `mtimeMs` 注入（本函数不读盘）；
 *  - **三源全缺 ⇒ `activityMs = null`**（⛔ 不猜）。
 * ⚠ 该 max 与改造前的 mtime 读数**单调不减** ⇒ 读侧 `liveness`/排序契约零变化（不会把原本 cold 的会话判成 stale）。
 *
 * `isBlank` 的判据（⛔ 不掺 mtime/活性）：`exists===false ∨ blank===true ∨ turns<=0`，见 `isBlankSessionOf`。
 * @param {object|null} parsed
 * @param {{mtimeMs?:number|null}} [options]
 * @returns {{exists:boolean, lastPromptAtMs:number|undefined, blank:boolean|undefined, turns:number|undefined,
 *   openStepStartMs:number|undefined, projcacheMtimeMs:number|undefined, activityMs:number|null, isBlank:boolean}}
 */
export function projcacheActivityOf(parsed, options = {}) {
  const opts = isObject(options) ? options : {}
  // 异步 mtime（Promise）：等它落定后再按 `mtimeMs` 算一次（失败 ⇒ 该源不参与 max）。
  if (opts.mtime !== undefined && opts.mtime !== null && typeof opts.mtime.then === 'function') {
    return Promise.resolve(opts.mtime)
      .then((ms) => projcacheActivityOf(parsed, { mtimeMs: ms }), () => projcacheActivityOf(parsed, { mtimeMs: undefined }))
  }
  const empty = () => ({
    exists: false,
    lastPromptAtMs: undefined,
    blank: undefined,
    turns: undefined,
    openStepStartMs: undefined,
    projcacheMtimeMs: undefined,
    activityMs: null,
    isBlank: true,
  })
  try {
    if (!isObject(parsed)) return empty()
    const record = isObject(parsed.record) ? parsed.record : parsed
    const rows = isObject(record) && isObject(record.rows) ? record.rows : undefined
    if (!isObject(rows)) return empty()
    const meta = isObject(rows.sessionListMetadata) && isObject(rows.sessionListMetadata.val)
      ? rows.sessionListMetadata.val
      : undefined
    const stats = isObject(rows.sessionStats) && isObject(rows.sessionStats.val) ? rows.sessionStats.val : undefined
    const out = {
      exists: true,
      lastPromptAtMs: undefined,
      blank: undefined,
      turns: undefined,
      openStepStartMs: undefined,
      projcacheMtimeMs: undefined,
      activityMs: null,
      isBlank: true,
    }
    const lastPromptAt = meta === undefined ? undefined : meta.lastPromptAt
    out.lastPromptAtMs = Number.isFinite(lastPromptAt) && Number(lastPromptAt) > 0 ? Number(lastPromptAt) : undefined
    out.blank = meta === undefined ? undefined : (typeof meta.blank === 'boolean' ? meta.blank : undefined)
    out.turns = stats === undefined ? undefined : numOf(stats.turns)
    const openStep = stats === undefined ? undefined : stats.openStep
    const openStepStart = isObject(openStep) ? openStep.startTime : undefined
    out.openStepStartMs = Number.isFinite(openStepStart) && Number(openStepStart) > 0 ? Number(openStepStart) : undefined
    const mtimeMs = opts.mtimeMs
    out.projcacheMtimeMs = Number.isFinite(mtimeMs) && Number(mtimeMs) > 0 ? Number(mtimeMs) : undefined
    out.isBlank = isBlankSessionOf(out)
    // 定稿①：max 三源；读不到的源不参与；全缺 ⇒ null。
    const candidates = [out.lastPromptAtMs, out.projcacheMtimeMs, out.openStepStartMs].filter((t) => t !== undefined)
    out.activityMs = candidates.length === 0 ? null : Math.max(...candidates)
    return out
  } catch {
    return empty()
  }
}
/** 候选活性档位（诊断字段；只增不改）。 */
export const LEAD_LIVENESS = Object.freeze({
  LIVE: 'live',
  COLD: 'cold',
  STALE: 'stale',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
// 早期版本 R5-L：工作区比较键实现收口到 host/workspace-root.js（单一来源；
// 本文件旧私有副本已删除，`workspaceKeyOf` 由文件头 import）。

/**
 * root 主会话校验（纯函数；fail-closed）。
 * @param {{cwd?:string,parentSession?:string,origin?:string,delegationDepth?:number,agentPreset?:string}} evidence
 * @param {{workspace?:string,expectedPreset?:string}} [options]
 * @returns {{ok:boolean, code:string, reason?:string, evidence?:object}}
 */
export function rootSessionVerdictOf(evidence, options = {}) {
  const e = isObject(evidence) ? evidence : {}
  const opts = isObject(options) ? options : {}
  const expectedPreset = textOf(opts.expectedPreset) || 'fwsuperagent'
  const parentSession = textOf(e.parentSession)
  const origin = textOf(e.origin)
  const delegationDepth = numOf(e.delegationDepth)
  const cwd = textOf(e.cwd)
  const preset = textOf(e.agentPreset)
  const workspace = textOf(opts.workspace)
  if (parentSession !== '') return { ok: false, code: 'not-root', reason: 'parentSession' }
  if (origin === 'subagent') return { ok: false, code: 'not-root', reason: 'origin-subagent' }
  if (delegationDepth !== undefined && delegationDepth > 0) return { ok: false, code: 'not-root', reason: 'delegation-depth' }
  if (cwd === '') return { ok: false, code: 'no-cwd' }
  if (workspace !== '' && workspaceKeyOf(cwd) !== workspaceKeyOf(workspace)) return { ok: false, code: 'cwd-mismatch' }
  // agentPreset 只在**可用**时校验（读不到 ⇒ 跳过，不冒充其它证据）。
  if (preset !== '' && preset !== expectedPreset) return { ok: false, code: 'preset-mismatch' }
  return {
    ok: true,
    code: 'ok',
    evidence: {
      cwd,
      ...(preset === '' ? {} : { agentPreset: preset }),
      ...(delegationDepth === undefined ? {} : { delegationDepth }),
    },
  }
}

/**
 * 账本里的总管/执行者会话集合（**不得**被解析为 lead）。
 * @param {object} state
 * @returns {Set<string>}
 */
export function managerOrWorkerSessionIdsOf(state) {
  const out = new Set()
  try {
    const doc = isObject(state) ? state : {}
    const add = (value) => {
      const id = textOf(value)
      if (id !== '') out.add(id)
    }
    for (const row of Array.isArray(doc.managers) ? doc.managers : []) {
      if (!isObject(row)) continue
      add(row.sessionId)
      add(row.archivedSessionId)
    }
    for (const chain of Object.values(isObject(doc.chains) ? doc.chains : {})) {
      if (!isObject(chain)) continue
      add(chain.managerSessionId)
      for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
        if (isObject(row)) add(row.sessionId)
      }
    }
    for (const ticket of Object.values(isObject(doc.tickets) ? doc.tickets : {})) {
      if (!isObject(ticket)) continue
      add(ticket.managerSessionId)
      add(ticket.workerSessionId)
      for (const attempt of Array.isArray(ticket.attempts) ? ticket.attempts : []) {
        if (isObject(attempt)) add(attempt.sessionId)
      }
    }
  } catch { /* fail-safe：空集合 */ }
  return out
}

/**
 * R1/T-20261205-676 attempt3：**scope-only 兜底**——把「唯一未归档 scope 的 leadSessionId」
 * 作为无显式归属时的解析结果（长跑托管等面复用；⛔ 不再读工作区 lead 单例）。
 *
 * 纯函数、只读、永不抛：
 *  - 汇总所有**未归档** scope 的 `leadSessionId`（去重：同一 lead 绑定多个 scope ⇒ 仍算唯一）；
 *  - 恰好 1 个 ⇒ `ok:true, sessionId, source:'scope-lead'`；
 *  - 0 个 ⇒ `ok:false, code:'scope-lead-missing'`（无 scope/无 lead）；
 *  - ≥2 个不同 lead ⇒ `ok:false, code:'scope-lead-ambiguous'`（**⛔ 猜**；调用方 fail-closed）。
 * `archived`/`archivedAt` 任一标记即排除（与 apply-wire-5 agentsCatalogProvider 同口径）。
 *
 * @param {object} [state] 账本快照（只读）
 * @returns {{ok:boolean, sessionId:string, source:string, code:string|null, scopeLeads:string[]}}
 */
export function resolveUniqueScopeLeadOf(state) {
  const base = { ok: false, sessionId: '', source: 'scope', code: SCOPE_LEAD_MISSING_CODE, scopeLeads: [] }
  try {
    const rows = Array.isArray(state?.scopes) ? state.scopes : []
    const leads = [...new Set(rows
      .filter((row) => isObject(row) && row.archived !== true && row.archivedAt === undefined)
      .map((row) => textOf(row.leadSessionId))
      .filter((id) => id !== ''))]
    if (leads.length === 1) {
      return { ok: true, sessionId: leads[0], source: 'scope-lead', code: null, scopeLeads: leads }
    }
    return {
      ...base,
      code: leads.length === 0 ? SCOPE_LEAD_MISSING_CODE : 'scope-lead-ambiguous',
      scopeLeads: leads,
    }
  } catch {
    return base
  }
}

/**
 * 解第一帧 zstd（多帧日志：只需 header 所在的第一个帧）。
 * @param {Buffer} buf
 * @param {number} start 首帧偏移（magic 起点）
 * @param {number} limit 可用长度
 * @returns {Buffer|null}
 */
function decodeFirstZstdFrame(buf, start, limit) {
  try {
    if (limit <= start + 5) return null
    // 二分找「能解出非空输出」的最短前缀（帧结束点）。
    let lo = start + 5
    let hi = limit
    let best = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      let out = null
      try { out = zstdDecompressSync(buf.subarray(start, mid)) } catch { out = null }
      if (out !== null && out.length > 0) { best = mid; hi = mid - 1 } else lo = mid + 1
    }
    if (best === -1) return null
    return zstdDecompressSync(buf.subarray(start, best))
  } catch {
    return null
  }
}

/**
 * 只读取一个 session 日志文件的**首帧**（跨 zstd 多帧；只读）。
 * @param {string} file
 * @returns {Promise<{ok:boolean, code?:string, text?:string, prefixLimited?:boolean}>}
 */
export async function readSessionLogFirstFrame(file) {
  let handle
  try {
    handle = await open(file, 'r')
    const info = await handle.stat()
    const size = Number(info.size)
    const prefixBytes = Math.min(size, SESSION_LOG_PREFIX_BYTES)
    const prefix = Buffer.alloc(prefixBytes)
    await handle.read(prefix, 0, prefixBytes, 0)
    // 定位 zstd magic（0x28 B5 2F FD 小端）。
    let start = prefix.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))
    if (start === -1) {
      // 前缀内无 magic（损坏/非日志）⇒ 不猜。
      return { ok: false, code: 'no-zstd-frame' }
    }
    let frame = decodeFirstZstdFrame(prefix, start, prefix.length)
    if (frame === null && prefixBytes < size) {
      // 首帧超过前缀（异常形态）⇒ 整文件回退（上限防御）。
      await handle.close()
      handle = undefined
      const full = Math.min(size, SESSION_LOG_MAX_BYTES)
      const whole = await readFileBounded(file, full)
      if (whole === null) return { ok: false, code: 'read-failed' }
      start = whole.indexOf(Buffer.from([0x28, 0xb5, 0x2f, 0xfd]))
      if (start === -1) return { ok: false, code: 'no-zstd-frame' }
      frame = decodeFirstZstdFrame(whole, start, whole.length)
      if (frame === null) return { ok: false, code: 'frame-decode-failed' }
      return { ok: true, text: frame.toString('utf8') }
    }
    if (frame === null) return { ok: false, code: 'frame-decode-failed' }
    return { ok: true, text: frame.toString('utf8'), prefixLimited: prefixBytes < size }
  } catch {
    return { ok: false, code: 'read-failed' }
  } finally {
    try { if (handle !== undefined) await handle.close() } catch { /* ignore */ }
  }
}

/**
 * projcache 文件 mtime（注入寻址修复 R1 的缺省活性读数；只读；失败 ⇒ undefined）。
 *
 * 与 `session-badges.js#projcacheMtimeOf` **同口径、同原语**（`sessionsDirOf` / `candidateFilesOf` / `stat`），
 * 但**不在本模块 import `session-badges.js`**：那条 import 会把 `longrun.js`→`watchdog.js`→
 * `context-attribution.js` 拉进本模块的加载图，触发既有的 `watchdog ↔ context-attribution` 加载环
 * （真机实测 TDZ：`watchdog.js:114 Cannot access 'CONTEXT_BACKLOG_ALERT_KIND'`）。
 * ⚠ 该函数是「同口径副本」，不是第二套读写口径（无写、无业务判断）；如需单一来源，应由装配层用
 * `deps.activityOf` 注入 `projcacheMtimeOf`（本批 ⛔ 不改 apply-wire-*）。
 * @param {string} sessionId
 * @param {{homeDir?:string}} [options]
 * @returns {Promise<number|undefined>}
 */
async function projcacheMtimeMsOf(sessionId, options = {}) {
  try {
    const dir = sessionsDirOf(options?.homeDir)
    if (dir === '') return undefined
    for (const name of candidateFilesOf(sessionId)) {
      try {
        const info = await stat(join(dir, name))
        return info.mtimeMs
      } catch { /* try next */ }
    }
    return undefined
  } catch {
    return undefined
  }
}

/** 读文件（最多 maxBytes；只读；失败 ⇒ null）。 */
async function readFileBounded(file, maxBytes) {
  try {
    const handle = await open(file, 'r')
    try {
      const info = await handle.stat()
      const size = Math.min(Number(info.size), maxBytes)
      const buf = Buffer.alloc(size)
      await handle.read(buf, 0, size, 0)
      return buf
    } finally {
      try { await handle.close() } catch { /* ignore */ }
    }
  } catch {
    return null
  }
}

/** 解析 session 日志首帧 ⇒ `{type,version,id,createdAt,cwd,parentSession,origin,delegationDepth,agentPreset,isSeeded}`。 */
function parseSessionHeaderOf(frameText) {
  const lines = String(frameText ?? '').split('\n')
  for (const line of lines) {
    if (line.trim() === '') continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (!isObject(event)) continue
    if (event.type === 'session' && (textOf(event.cwd) !== '' || textOf(event.id) !== '')) return event
  }
  return undefined
}

/**
 * 读一个会话的**只读快照**（sessions 日志首帧 header + projcache 投影；冷会话校验用）。
 *
 * 导出供 **cold 唤醒前只读验 root/归属**（`index.js#createWakeLeadSession`）：
 * 唤醒路径 resume 是宿主写路径，必须先证明「无 parent / 非 subagent / depth 0 / cwd 属本区 / preset 可用时匹配」；
 * 本函数只读（projcache + session 日志首帧），不改写 resolver 既有调用语义。
 * @param {string} sessionId
 * @param {{homeDir?:string, sessionsRoot?:string}} [options]
 * @returns {Promise<{ok:boolean, code?:string, source?:string, header?:object, cwd?:string, agentPreset?:string, subagent?:boolean, path?:string}>}
 */
export async function readSessionSnapshot(sessionId, options = {}) {
  const id = textOf(sessionId)
  if (id === '') return { ok: false, code: 'no-session-id' }
  const opts = isObject(options) ? options : {}
  const home = resolveDshHome(opts.homeDir)
  if (home === '') return { ok: false, code: 'no-dsh-home' }
  // ① projcache 投影（cwd / agentPreset 当前值 / 子会话标识）
  let projcache = null
  try { projcache = await readProjcacheRecord(id, { homeDir: home }) } catch { projcache = null }
  const record = isObject(projcache) && isObject(projcache.record) ? projcache.record : isObject(projcache) ? projcache : undefined
  const rows = isObject(record) && isObject(record.rows) ? record.rows : undefined
  const agentPreset = textOf(isObject(rows?.agentPreset) ? rows.agentPreset.val : undefined)
  const subagentVal = isObject(rows?.subagent) ? rows.subagent.val : undefined
  const subagent = isObject(subagentVal) && Object.keys(subagentVal).length > 0
  const projcacheCwd = textOf(isObject(rows?.workingDirectory) ? rows.workingDirectory.val : undefined)
    || textOf(isObject(record?.identity) ? record.identity.cwd : undefined)
  // ② session 日志首帧 header（root 证据：parentSession/origin/delegationDepth/cwd）
  const header = await readSessionLogHeader(id, { home })
  if (header.ok !== true) {
    // 无日志 ⇒ **不能证明**是 root（fail-closed），只回传 projcache 可用事实供调用方判断。
    return {
      ok: false,
      code: header.code ?? 'no-session-log',
      ...(projcacheCwd === '' ? {} : { cwd: projcacheCwd }),
      ...(agentPreset === '' ? {} : { agentPreset }),
      ...(subagent ? { subagent: true } : {}),
    }
  }
  return {
    ok: true,
    source: 'session-log',
    path: header.path,
    header: header.header,
    ...(projcacheCwd === '' ? {} : { cwd: projcacheCwd }),
    ...(agentPreset === '' ? {} : { agentPreset }),
    ...(subagent ? { subagent: true } : {}),
  }
}

/**
 * 定位并读 session 日志首帧 header（`~/.dsh/sessions/<workspace>/<session>/session.v*.jsonl.zstd`）。
 * @param {string} sessionId
 * @param {{homeDir?:string}} [options]
 * @returns {Promise<{ok:boolean, code?:string, path?:string, header?:object}>}
 */
export async function readSessionLogHeader(sessionId, options = {}) {
  const id = textOf(sessionId)
  if (id === '') return { ok: false, code: 'no-session-id' }
  const home = resolveDshHome((isObject(options) ? options : {}).homeDir)
  if (home === '') return { ok: false, code: 'no-dsh-home' }
  const root = join(home, 'sessions')
  let workspaceDirs
  try {
    workspaceDirs = (await readdir(root, { withFileTypes: true })).filter((row) => row.isDirectory()).map((row) => row.name)
  } catch {
    return { ok: false, code: 'no-sessions-root' }
  }
  const dirNames = [...new Set([
    id,
    id.replace(/^session-/i, ''),
    `session-${id.replace(/^session-/i, '')}`,
  ])].filter((name) => name !== '')
  for (const workspaceDir of workspaceDirs) {
    for (const dirName of dirNames) {
      const dir = join(root, workspaceDir, dirName)
      let fileNames
      try {
        const entries = await readdir(dir, { withFileTypes: true })
        fileNames = entries.filter((row) => row.isFile() && /^session\.v\d+\.jsonl\.zstd$/.test(row.name)).map((row) => row.name)
      } catch {
        continue
      }
      if (fileNames.length === 0) continue
      // 取最高版本（v4 优先）。
      fileNames.sort((a, b) => {
        const va = Number((a.match(/^session\.v(\d+)\./) ?? [])[1] ?? 0)
        const vb = Number((b.match(/^session\.v(\d+)\./) ?? [])[1] ?? 0)
        return vb - va
      })
      const file = join(dir, fileNames[0])
      const frame = await readSessionLogFirstFrame(file)
      if (frame.ok !== true) return { ok: false, code: frame.code ?? 'frame-failed', path: file }
      const header = parseSessionHeaderOf(frame.text)
      if (header === undefined) return { ok: false, code: 'no-session-header', path: file }
      return { ok: true, path: file, header }
    }
  }
  return { ok: false, code: 'session-log-missing' }
}

/**
 * 创建 **root 会话校验器**（IO 全部注入 ⇒ 单测可 mock；工厂名沿用 `createLeadSessionResolver` 以保持
 * 装配层 import 稳定，但**只暴露 validateSession**——⛔ 不提供 resolve/resolveCandidates/recordFromAgent）。
 *
 * @param {object} [deps]
 * @param {(workspace:string)=>Promise<object>} [deps.readState] 只读账本（供账本总管/执行者排除）
 * @param {(sessionId:string)=>object|undefined} [deps.liveAgentOf]
 * @param {(agent:object)=>object} [deps.headerOfAgent] 取 `agent.session.header`（缺省内置）
 * @param {(agent:object)=>string|undefined} [deps.presetOfAgent] live agent 的 preset id（可用时校验）
 * @param {(sessionId:string)=>Promise<object>} [deps.readSnapshot] 冷会话快照（缺省 `readSessionSnapshot`）
 * @param {string} [deps.homeDir] DSH_HOME 覆盖（测试）
 * @param {string} [deps.expectedPreset] 期望 preset（默认 fwsuperagent）
 * @param {number} [deps.cacheMs] 冷快照缓存 TTL
 * @param {()=>Iterable<string>|undefined} [deps.archivedSessionIds] 已归档会话 provider
 * @param {(sessionId:string)=>Promise<number|undefined|object>} [deps.activityOf] 最近活动读数（liveness 诊断）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {{validateSession: (workspace:string, sessionId:string, options?:{state?:object}) => Promise<object>}}
 */
export function createLeadSessionResolver(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => undefined
  const liveAgentOfFn = typeof d.liveAgentOf === 'function' ? d.liveAgentOf : () => undefined
  const headerOfAgentFn = typeof d.headerOfAgent === 'function' ? d.headerOfAgent : defaultHeaderOfAgent
  const presetOfAgentFn = typeof d.presetOfAgent === 'function' ? d.presetOfAgent : () => ''
  const readSnapshotFn = typeof d.readSnapshot === 'function'
    ? d.readSnapshot
    : (sessionId) => readSessionSnapshot(sessionId, { homeDir: d.homeDir })
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const expectedPreset = textOf(d.expectedPreset) || 'fwsuperagent'
  const cacheMs = Number.isFinite(d.cacheMs) && d.cacheMs >= 0 ? d.cacheMs : LEAD_SESSION_CACHE_MS
  // F10 R2：归档会话排除 provider（单一来源
  // `host/workspace-registry.js#archivedSessionIdsOfCtx` 由 index.js 注入）。缺省 ⇒ 旧行为逐字不变
  // （undefined=不可得，⛔ 不当空集）；本文件不新增第二套归档来源。
  const archivedSessionIdsFn = typeof d.archivedSessionIds === 'function' ? d.archivedSessionIds : undefined
  // C-164 A2（2026-12-04，定稿①）：**缺省活性读数 = `max(lastPromptAt, projcacheMtime, openStep.startTime)`**。
  // 三源各自独立取，读不到的源不参与 max；三源全缺 ⇒ `undefined`（= 读不到，`lastActivityMsOf` 转 `null`）。
  // 为什么必须含 mtime（真机反证）：陈旧会话 `2c19b3c0` 的 `lastPromptAt` 停在 2026-11-29，但它的 projcache
  // 是当天（12-04）22:05 才写的 ⇒ 只取 lastPromptAt 会把「仍被宿主使用中」的会话判成过度陈旧，导致它作为
  // 现有 lead 被抢（本 bug 真身）。且 max ⊇ 改造前的纯 mtime 读数 ⇒ **单调不减**，读侧 `liveness`/排序契约零变化。
  const activityOfFn = typeof d.activityOf === 'function'
    ? d.activityOf
    : async (sessionId) => {
      // ⚠ projcache 读取与 mtime 采集**并行**发（读取会刷新文件 mtime ⇒ 串行会拿到假"刚刚活跃"）。
      const [parsed, mtimeMs] = await Promise.all([
        readProjcacheRecord(sessionId, d.homeDir === undefined ? {} : { homeDir: d.homeDir }).catch(() => null),
        projcacheMtimeOfFn(sessionId),
      ])
      if (parsed === null || parsed === undefined) return undefined
      const activity = projcacheActivityOf(parsed, { mtimeMs })
      return Number.isFinite(activity.activityMs) ? Number(activity.activityMs) : undefined
    }
  /** 归档集合（读取失败/不可得 ⇒ undefined）。 */
  function archivedSetOf() {
    if (archivedSessionIdsFn === undefined) return undefined
    try {
      const value = archivedSessionIdsFn()
      if (value === undefined) return undefined
      return value instanceof Set ? value : new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
    } catch {
      return undefined
    }
  }
  /** 会话 id → {atMs, verdict}（仅缓存**冷会话**结论；live 结论每次现读）。 */
  const coldCache = new Map()

  /** 取 live agent header（读不到 ⇒ 空对象）。 */
  function headerOf(liveAgent) {
    try {
      const header = headerOfAgentFn(liveAgent)
      return isObject(header) ? header : {}
    } catch {
      return {}
    }
  }

  /**
   * 候选「最近活动」读数（注入寻址修复 R1；只读；永不抛）。
   * 数据源 = `deps.activityOf`；**C-164 A2 起缺省 = `max(lastPromptAt, projcacheMtime, openStep.startTime)`**
   * （原为纯 projcache mtime；max ⊇ mtime ⇒ 读数单调不减，`liveness` 档位与排序契约不变）。
   * 读不到/非有限数 ⇒ **null**（⛔ 不猜新鲜）。
   * @returns {Promise<number|null>}
   */
  async function lastActivityMsOf(sessionId) {
    try {
      const value = await activityOfFn(sessionId)
      if (Number.isFinite(value)) return Number(value)
      const nested = isObject(value) ? value.lastActivityMs : undefined
      return Number.isFinite(nested) ? Number(nested) : null
    } catch {
      return null
    }
  }

  /**
   * 注入寻址修复 R1：给已通过 root 校验的结论补 `via/liveness/lastActivityMs`（**只增字段**）。
   * - `via='live-agent'` ⇒ `liveness='live'`（live agent 优先；⛔ 不据此断言「会话一定在跑」）；
   * - 冷会话 ⇒ 按最近活动：≤ `COLD_ALIVE_MS` ⇒ `cold`，否则/读数不可得 ⇒ `stale`。
   */
  async function withLivenessOf(verdict, sessionId, via) {
    if (via === 'live-agent') {
      return { ...verdict, via: 'live-agent', liveness: LEAD_LIVENESS.LIVE, lastActivityMs: await lastActivityMsOf(sessionId) }
    }
    const lastActivityMs = await lastActivityMsOf(sessionId)
    const fresh = Number.isFinite(lastActivityMs) && Date.now() - lastActivityMs <= COLD_ALIVE_MS
    return { ...verdict, via: 'cold-snapshot', liveness: fresh ? LEAD_LIVENESS.COLD : LEAD_LIVENESS.STALE, lastActivityMs }
  }

  /** 校验一个候选（live 优先 → 冷快照；账本总管/执行者直接拒绝）。 */
  async function validateCandidate(workspace, candidate, state) {
    const sessionId = textOf(candidate?.sessionId)
    if (sessionId === '') return { ok: false, code: 'no-session-id' }
    let excluded
    try { excluded = managerOrWorkerSessionIdsOf(state) } catch { excluded = new Set() }
    if (excluded.has(sessionId) || sessionId.startsWith('worker-')) {
      return { ok: false, code: 'ledger-manager-or-worker' }
    }
    // F10 R2：**归档会话不算有效 root**（归档≠失联，session 日志仍在 ⇒ 冷快照校验会通过，
    // 旧行为会把已归档会话继续当作 lead）。注入了 provider 才生效；不可得 ⇒ 旧行为（⛔ 不把 undefined 当空集）。
    const archived = archivedSetOf()
    if (archived !== undefined && archived.has(sessionId)) {
      return { ok: false, code: 'archived', reason: 'session-archived' }
    }
    const live = liveAgentOfFn(sessionId)
    if (live !== undefined && live !== null) {
      const header = headerOf(live)
      let preset = ''
      try { preset = textOf(presetOfAgentFn(live)) } catch { preset = '' }
      const verdict = rootSessionVerdictOf({
        cwd: header.cwd,
        parentSession: header.parentSession,
        origin: header.origin,
        delegationDepth: header.delegationDepth,
        agentPreset: preset,
      }, { workspace, expectedPreset })
      return verdict.ok === true ? await withLivenessOf(verdict, sessionId, 'live-agent') : verdict
    }
    // 冷会话：缓存内直接复用。
    const cached = coldCache.get(sessionId)
    const nowMs = Date.now()
    if (cached !== undefined && Number.isFinite(cached.atMs) && nowMs - cached.atMs < cacheMs) return cached.verdict
    let snapshot
    try { snapshot = await readSnapshotFn(sessionId) } catch { snapshot = { ok: false, code: 'snapshot-failed' } }
    let verdict
    if (!isObject(snapshot) || snapshot.ok !== true) {
      verdict = { ok: false, code: textOf(snapshot?.code) || 'no-session-snapshot' }
    } else if (snapshot.subagent === true) {
      verdict = { ok: false, code: 'not-root', reason: 'subagent-projection' }
    } else {
      const header = isObject(snapshot.header) ? snapshot.header : {}
      verdict = rootSessionVerdictOf({
        cwd: textOf(header.cwd) || textOf(snapshot.cwd),
        parentSession: header.parentSession,
        origin: header.origin,
        delegationDepth: header.delegationDepth,
        agentPreset: textOf(snapshot.agentPreset),
      }, { workspace, expectedPreset })
      if (verdict.ok === true) verdict = await withLivenessOf(verdict, sessionId, 'cold-snapshot')
    }
    coldCache.set(sessionId, { atMs: nowMs, verdict })
    return verdict
  }

  /**
   * N-4 R2：校验**指定**会话是否是合法 root/lead（写侧 `scope.leadSessionId` 复用；与 `resolve()` 同源判据）。
   *
   * 与 `validateCandidate` 完全同源（⛔ 不复制第二套判据）：live header 优先 → 冷快照 `readSessionSnapshot`
   * → `rootSessionVerdictOf` 五判（parentSession/origin=subagent/delegationDepth/cwd 属本工作区/preset）
   * + 归档会话排除 + 账本总管/执行者排除（`worker-*` 前缀）。永不抛（异常 ⇒ 结构化 fail-closed）。
   *
   * @param {string} workspace 当前工作区（root 会话 cwd 必须属本区）
   * @param {string} sessionId 待校验会话 id
   * @param {{state?:object}} [options] 可选账本快照（缺省/非对象 ⇒ 读 `readState`；读不到 ⇒ 仍做 root/快照校验）
   * @returns {Promise<{ok:boolean, code:string, reason?:string, evidence?:object, via?:string}>}
   */
  async function validateSession(workspace, sessionId, options = {}) {
    try {
      const ws = textOf(workspace)
      if (ws === '') return { ok: false, code: 'no-workspace' }
      const id = textOf(sessionId)
      if (id === '') return { ok: false, code: 'no-session-id' }
      let state = isObject(options) ? options.state : undefined
      if (!isObject(state)) {
        try { state = await readStateFn(ws) } catch { state = undefined }
      }
      return await validateCandidate(ws, { sessionId: id }, state)
    } catch (error) {
      return { ok: false, code: 'internal', reason: String(error).slice(0, 200) }
    }
  }

  /**
   * projcache 文件 mtime 读数（写侧 max 三源之一；诊断也用）。
   * 缺省 = 同口径副本 `projcacheMtimeMsOf`；可用 `deps.projcacheMtimeMs` 覆盖（单测注入固定 mtime 用）。
   * @param {string} sessionId
   * @returns {Promise<number|undefined>}
   */
  async function projcacheMtimeOfFn(sessionId) {
    try {
      if (typeof d.projcacheMtimeMs === 'function') {
        const value = await d.projcacheMtimeMs(sessionId)
        return Number.isFinite(value) && Number(value) > 0 ? Number(value) : undefined
      }
      return await projcacheMtimeMsOf(sessionId, d.homeDir === undefined ? {} : { homeDir: d.homeDir })
    } catch {
      return undefined
    }
  }

  return { validateSession }
}

/** 默认取 `agent.session.header`（读不到 ⇒ 空对象）。 */
function defaultHeaderOfAgent(agent) {
  try {
    const header = agent?.session?.header
    return isObject(header) ? header : {}
  } catch {
    return {}
  }
}
