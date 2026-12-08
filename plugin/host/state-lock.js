// 来源：[AI生成]
/**
 * S12 · `state.json` 跨进程互斥锁原语（R2b 阶段一 **从零重写**；⛔ 非旧 `plugin/host/state-lock.js` 的改版）
 *
 * 设计权威：`_tmp/fix-s98/S12-design.md` §7.2（锁规格）/ §8.1（导出面）；判据权威：
 * `_tmp/fix-s98/S12-R2-rulings.md`（D1–D10 + T1–T12 + 两阶段）。
 *
 * ── 被 R2 第一版打回的两条阻断缺陷，本版如何从根上不重犯 ──
 *
 * 【D1：全新工作区首次写入必失败】旧版 `createLockFile` 直接 `open(lock,'wx')`，而 `.superagent/`
 * 目录要等 `writeState` 里的 mkdir 才出现 ⇒ 抛 `ENOENT`，被归类成 `CREATE_FAILED` ⇒ fail-closed。
 *   本版：**锁文件落盘前无条件 `mkdirSync(stateDir,{recursive:true})`**（`acquireStateLock` 第一句），
 *   `ENOENT` 只可能来自"父目录建不出来"，单独归类 `PARENT_MISSING`（仍 fail-closed，但不与"锁被占"混淆）。
 *   ⇒ 取锁不再有"目录还不存在"这个前置条件，**任何**工作区（含空目录）首次 acquire 必成功。
 *
 * 【D2：连续两次事务失败，第三次才成功】旧版把"锁文件存在但内容解析不出来"一律判 `corrupt` 抛出。
 *   Windows 上 `open('wx')` 建出文件与写入 metadata 是**两条系统调用**，两者之间必然存在"文件存在、字节为 0"
 *   的窗口（R1 实测 `observedLockSizes` 里 0 字节出现 117–134 次/轮）。旧版把别人**正在创建**的锁读成
 *   "损坏" ⇒ 第一次失败；释放/清理路径的时序问题 ⇒ 第二次失败。
 *   本版三层防护：
 *     ① **单次 `writeSync` 写全量 metadata**：`openSync('wx')` → 一次 `writeSync(全部字节)` → `closeSync`；
 *        不再"打开→分多次写→关闭"。
 *     ② **空 / 半截 metadata 判为"别人正在创建"（`being-created`），按新鲜锁等待**，绝不判 corrupt、
 *        绝不回收。只有在**同一个 inode** 上、且**超过 `STATE_LOCK_CREATE_GRACE_MS`** 仍然解析不出，
 *        才升级为 `corrupt`（fail-closed）。⇒ 并发创建永远不会互相误伤。
 *     ③ **释放不看进程内 token 缓存**：`releaseStateLock` 每次都读盘比对 token，且**只 unlink 自己那一个
 *        inode**；拿不到锁的一方永远不会进释放路径 ⇒ 不存在"释放别人的锁"导致第三次事务凭空成功。
 *   ⇒ 连续 N 次事务的每一次都走同一条"新锁→释放"路径，没有"第一次踩坑、第二次踩坑、第三次才对"的形状。
 *
 * ── 其它硬约束（rulings D2/D3/D6 + design §7.2） ──
 * - TTL **120s** / 等 **30s** / 轮询 **25ms**，全部可注入（`setStateLockOptionsForTest`，缺省不改产品行为）。
 * - pid 存活**只是强化信号**：判死**只认 `ESRCH`**；`EPERM`/其它 ⇒ `null`（不知道）⇒ 退回 TTL（D3）。
 * - 失败语义 **fail-closed**：`storage/state-lock-timeout` / `storage/state-lock-corrupt` ⇒ 不读、不 mutate、不写。
 * - 只用**既有 trace 文本**（`traceAt`）：⛔ 新事件 kind / settings 键 / schemaVersion / state 格式。
 * - 本模块是 leaf：只依赖 `node:fs` / `node:path` / `node:crypto`（trace 惰性 import，永不因 trace 失败而失败）；
 *   ⛔ 不 import `storage.js`（避免环）；⛔ 不碰 `readState`（S06 缓存层另由 r7 叠）。
 *
 * 导出面（design §8.1）：
 *   常量 `STATE_LOCK_REL` / `STATE_LOCK_FILE` / `STATE_LOCK_TTL_MS` / `STATE_LOCK_WAIT_TIMEOUT_MS` /
 *        `STATE_LOCK_POLL_MS` / `STATE_LOCK_CREATE_GRACE_MS` / `STATE_LOCK_CODES` / `STATE_LOCK_SCHEMA_VERSION`
 *   纯函数 `stateLockPathOf` / `normalizeStateLockMeta` / isStateLockFresh / stateLockConflictTextOf
 *   探测 `probeStateLockPidState`
 *   IO   异步 `acquireStateLock` / `releaseStateLock` / `readStateLock` / `withStateLock`
 *        同步 `acquireStateLockSync` / `releaseStateLockSync`（`tools/ctx-backfill.mjs` 用；D1 明话）
 *   测试  `setStateLockOptionsForTest` / `setStateLockClockForTest` / `resetStateLockForTest`
 */
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** `.superagent/` 相对目录名（与 `storage.stateDirOf` 同源口径；本模块不 import storage，故字面量）。 */
const STATE_DIR_NAME = '.superagent'
/** 锁文件相对 workspace 的路径（与 target 同目录）。 */
export const STATE_LOCK_REL = `${STATE_DIR_NAME}/state.json.lock`
/** 锁文件名（同目录判重/诊断用）。 */
export const STATE_LOCK_FILE = 'state.json.lock'
/** 锁 metadata 的独立 schema（**不是** state schemaVersion，⛔ 不 bump 任何既有版本号）。 */
export const STATE_LOCK_SCHEMA_VERSION = 1
/** TTL（rulings D2：120s）。远大于实测最坏事务（async mutate 秒级）。 */
export const STATE_LOCK_TTL_MS = 120_000
/** 等锁上限（rulings D2：30s）⇒ 超时 = `storage/state-lock-timeout`（fail-closed）。 */
export const STATE_LOCK_WAIT_TIMEOUT_MS = 30_000
/** 轮询间隔（rulings D2：25ms）。 */
export const STATE_LOCK_POLL_MS = 25
/** "锁文件存在但解析不出"的宽限：同一 inode 存活超过本值仍解析不出 ⇒ corrupt（见 D2 防护 ②）。 */
export const STATE_LOCK_CREATE_GRACE_MS = 2_000
/** 每次轮询的抖动上限（避免多进程同相位重试）。 */
const STATE_LOCK_POLL_JITTER_MS = 10
/** 释放时的 token 校验重试次数（防"读到别人半截 metadata"误判 mismatch）。 */
const STATE_LOCK_RELEASE_READ_ATTEMPTS = 3
/** metadata 读取上限（超过 ⇒ 视为异常锁文件，不当 metadata 解析）。 */
const STATE_LOCK_MAX_META_BYTES = 8 * 1024

/**
 * 失败/结果码（结构化；⛔ 不新增事件 kind）。
 * - `state-lock-ok`             取到锁
 * - `state-lock-held`           被新鲜锁挡住（内部等待态；超时后升级为 timeout）
 * - `state-lock-timeout`        `storage/state-lock-timeout`（等不到 ⇒ fail-closed）
 * - `state-lock-corrupt`        `storage/state-lock-corrupt`（新鲜坏锁 ⇒ fail-closed）
 * - `state-lock-being-created`  读到空/半截 metadata（别人正在创建；按新鲜锁等待，**不回收**）
 * - `state-lock-parent-missing` 父目录建不出来（ENOENT；fail-closed，⛔ 不与"被占"混淆）
 * - `state-lock-io-error`       其它 fs 错误（fail-closed）
 * - `state-lock-release-ok`     释放成功（token 匹配 ⇒ 已删自己的锁）
 * - `state-lock-release-token-mismatch` token 不匹配 ⇒ **不删**（可能已 TTL 被接管）
 * - `state-lock-release-absent` 锁文件已不存在（无害）
 * - `state-lock-release-failed` 读/删出错
 */
export const STATE_LOCK_CODES = Object.freeze({
  OK: 'state-lock-ok',
  HELD: 'state-lock-held',
  TIMEOUT: 'state-lock-timeout',
  CORRUPT: 'state-lock-corrupt',
  BEING_CREATED: 'state-lock-being-created',
  PARENT_MISSING: 'state-lock-parent-missing',
  IO_ERROR: 'state-lock-io-error',
  RELEASE_OK: 'state-lock-release-ok',
  RELEASE_TOKEN_MISMATCH: 'state-lock-release-token-mismatch',
  RELEASE_ABSENT: 'state-lock-release-absent',
  RELEASE_FAILED: 'state-lock-release-failed',
})

/** 错误码 → StorageError.code（`storage/*` 命名空间，与既有 `storage/state-unreadable` 同风格）。 */
const ACQUIRE_ERROR_CODES = Object.freeze({
  [STATE_LOCK_CODES.TIMEOUT]: 'storage/state-lock-timeout',
  [STATE_LOCK_CODES.CORRUPT]: 'storage/state-lock-corrupt',
  [STATE_LOCK_CODES.PARENT_MISSING]: 'storage/state-lock-parent-missing',
  [STATE_LOCK_CODES.IO_ERROR]: 'storage/state-lock-io-error',
})

// ---------------------------------------------------------------------------
// 测试注入口（照 `storage.js#setEventsRotateForTest` 模式；缺省不改变产品行为）
// ---------------------------------------------------------------------------

const testOptions = { timeoutMs: null, pollMs: null, ttlMs: null, createGraceMs: null }
let clockOverride = null

/**
 * 注入测试参数（任意字段可省略；传 `null` 复位全部）。
 * @param {{timeoutMs?:number|null, pollMs?:number|null, ttlMs?:number|null, createGraceMs?:number|null}|null} options
 */
export function setStateLockOptionsForTest(options) {
  if (options === null || options === undefined) {
    testOptions.timeoutMs = null
    testOptions.pollMs = null
    testOptions.ttlMs = null
    testOptions.createGraceMs = null
    return
  }
  if ('timeoutMs' in options) testOptions.timeoutMs = positiveOrNull(options.timeoutMs)
  if ('pollMs' in options) testOptions.pollMs = positiveOrNull(options.pollMs)
  if ('ttlMs' in options) testOptions.ttlMs = positiveOrNull(options.ttlMs)
  if ('createGraceMs' in options) testOptions.createGraceMs = nonNegativeOrNull(options.createGraceMs)
}

/** 注入时钟（`() => 毫秒`；`null` 复位）。**只影响时间语义**，不影响真实 sleep 时长。 */
export function setStateLockClockForTest(clock) {
  clockOverride = typeof clock === 'function' ? clock : null
}

/** 全量复位（测试 after 用）。 */
export function resetStateLockForTest() {
  setStateLockOptionsForTest(null)
  setStateLockClockForTest(null)
}

function positiveOrNull(value) {
  return Number.isFinite(value) && value > 0 ? value : null
}
function nonNegativeOrNull(value) {
  return Number.isFinite(value) && value >= 0 ? value : null
}
function nowMs() {
  return clockOverride === null ? Date.now() : Number(clockOverride())
}
function optionOf(name, fallback) {
  const injected = testOptions[name]
  return injected === null || injected === undefined ? fallback : injected
}
function ttlMsEffective(options) {
  const injected = options?.ttlMs
  return positiveOrNull(injected) ?? optionOf('ttlMs', STATE_LOCK_TTL_MS)
}
function timeoutMsEffective(options) {
  const injected = options?.timeoutMs
  return positiveOrNull(injected) ?? optionOf('timeoutMs', STATE_LOCK_WAIT_TIMEOUT_MS)
}
function pollMsEffective(options) {
  const injected = options?.pollMs
  return positiveOrNull(injected) ?? optionOf('pollMs', STATE_LOCK_POLL_MS)
}
function createGraceMsEffective(options) {
  const injected = options?.createGraceMs
  return nonNegativeOrNull(injected) ?? optionOf('createGraceMs', STATE_LOCK_CREATE_GRACE_MS)
}

// ---------------------------------------------------------------------------
// 纯函数（可单测，无 IO）
// ---------------------------------------------------------------------------

/** 锁文件绝对路径（`<workspace>/.superagent/state.json.lock`）。 */
export function stateLockPathOf(workspace) {
  return join(String(workspace), STATE_DIR_NAME, STATE_LOCK_FILE)
}

/** 锁目录绝对路径（`<workspace>/.superagent`；acquire 前必 mkdir）。 */
function stateLockDirOf(workspace) {
  return join(String(workspace), STATE_DIR_NAME)
}

/**
 * metadata 归一（宽松：只要求"能判 TTL/pid"的最小集合；未知字段原样丢弃）。
 * @param {unknown} raw `JSON.parse` 结果
 * @returns {{schemaVersion:number, owner:string, pid:number|null, token:string, acquiredAt:string|null, expiresAt:number|null, note:string|null}|null}
 */
export function normalizeStateLockMeta(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const expiresAt = Number(raw.expiresAt)
  const pid = Number(raw.pid)
  return {
    schemaVersion: Number(raw.schemaVersion) || STATE_LOCK_SCHEMA_VERSION,
    owner: typeof raw.owner === 'string' ? raw.owner : '',
    pid: Number.isInteger(pid) && pid > 0 ? pid : null,
    token: typeof raw.token === 'string' ? raw.token : '',
    acquiredAt: typeof raw.acquiredAt === 'string' ? raw.acquiredAt : null,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    note: typeof raw.note === 'string' ? raw.note : null,
  }
}

/**
 * 新鲜度：**只看 TTL**（rulings D3/D7：pid 只是强化信号，TTL 独立成立）。
 * `expiresAt` 缺失/非数 ⇒ 按**新鲜**处理（保守：不回收不知道到期时间的锁）。
 * @param {{expiresAt:number|null}|null} meta
 * @param {number} atMs
 * @returns {boolean}
 */
export function isStateLockFresh(meta, atMs = Date.now()) {
  if (meta === null || meta === undefined) return false
  const { expiresAt } = meta
  if (!Number.isFinite(expiresAt)) return true
  return expiresAt > atMs
}

/** 人读的占用描述（进 `storage/state-lock-timeout` 的 message / trace 文本）。 */
export function stateLockConflictTextOf(meta) {
  if (meta === null || meta === undefined) return 'holder(unknown)'
  const parts = [`owner=${meta.owner || 'unknown'}`, `pid=${meta.pid === null ? 'unknown' : meta.pid}`]
  if (Number.isFinite(meta.expiresAt)) parts.push(`expiresAt=${new Date(meta.expiresAt).toISOString()}`)
  return `holder(${parts.join(' ')})`
}

// ---------------------------------------------------------------------------
// pid 存活探测（rulings D3 / F-B）
// ---------------------------------------------------------------------------

/**
 * `process.kill(pid,0)` 语义化：
 * - `ALIVE`  → 存在且可发信号
 * - `DEAD`   → **只认 `ESRCH`**（进程不存在）
 * - `UNKNOWN`→ `EPERM`（存在但无权限）/ 其它错误 / pid 非法 ⇒ **不知道**（⇒ 退回 TTL，⛔ 不判死）
 * @param {number|null|undefined} pid
 * @returns {'ALIVE'|'DEAD'|'UNKNOWN'}
 */
export function probeStateLockPidState(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return 'UNKNOWN'
  try {
    process.kill(pid, 0)
    return 'ALIVE'
  } catch (error) {
    if (error?.code === 'ESRCH') return 'DEAD'
    return 'UNKNOWN'
  }
}

// ---------------------------------------------------------------------------
// trace（惰性 import `./trace.js`；**任何** trace 失败都不得影响锁语义）
// ---------------------------------------------------------------------------

let traceImpl = null // { mode: 'lazy'|'none'|'fn', fn? }
/** 注入 trace（测试/外部可替换；`null` ⇒ 恢复惰性 import）。 */
export function setStateLockTraceForTest(fn) {
  traceImpl = typeof fn === 'function' ? { mode: 'fn', fn } : null
}

async function traceSafeAsync(workspace, line) {
  try {
    if (traceImpl?.mode === 'fn') {
      traceImpl.fn(workspace, line)
      return
    }
    if (traceImpl?.mode === 'none') return
    if (traceImpl === null) {
      try {
        const mod = await import('./trace.js')
        traceImpl = typeof mod?.traceAt === 'function' ? { mode: 'fn', fn: mod.traceAt } : { mode: 'none' }
      } catch {
        traceImpl = { mode: 'none' }
      }
    }
    if (traceImpl.mode === 'fn') traceImpl.fn(workspace, line)
  } catch {
    /* trace 是 best-effort：⛔ 不得让 trace 失败影响锁 */
  }
}

function traceSafeSync(workspace, line) {
  // 同步路径（ctx-backfill）不 await import ⇒ 只记录到 traceImpl 已就绪时；未就绪时尝试一次 require 风格不可用 ⇒ 跳过。
  try {
    if (traceImpl?.mode === 'fn') traceImpl.fn(workspace, line)
  } catch {
    /* best-effort */
  }
}

// ---------------------------------------------------------------------------
// 底层 IO（全部同步；异步 API 只是在轮询之间让出 event loop）
// ---------------------------------------------------------------------------

function newToken() {
  return randomBytes(8).toString('hex')
}

/**
 * 读锁 metadata（**宽松**：空/半截 ⇒ `partial`，非法 JSON ⇒ `garbage`，都不当"损坏"直接抛）。
 * @returns {{present:boolean, kind:'absent'|'ok'|'partial'|'garbage'|'read-error', meta:object|null, bytes:number, ino:number|null, mtimeMs:number|null, raw:string, error?:string}}
 */
export function readStateLockSync(workspace) {
  const lockPath = stateLockPathOf(workspace)
  let fd = null
  try {
    fd = openSync(lockPath, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { present: false, kind: 'absent', meta: null, bytes: 0, ino: null, mtimeMs: null, raw: '' }
    }
    return { present: true, kind: 'read-error', meta: null, bytes: 0, ino: null, mtimeMs: null, raw: '', error: String(error?.code ?? error) }
  }
  try {
    const stat = fstatSync(fd)
    const size = Math.min(stat.size, STATE_LOCK_MAX_META_BYTES)
    const buffer = Buffer.allocUnsafe(size)
    let read = 0
    while (read < size) {
      const n = readSync(fd, buffer, read, size - read, read)
      if (n <= 0) break
      read += n
    }
    const raw = buffer.subarray(0, read).toString('utf8')
    const base = { present: true, bytes: read, ino: Number(stat.ino) || null, mtimeMs: stat.mtimeMs, raw }
    if (raw.trim() === '') return { ...base, kind: 'partial', meta: null }
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      // 区分"别人正写到一半"与"这就是个坏文件"——**看内容能不能长成 metadata**，不看长度：
      //   ① 空 ⇒ `partial`（open 与 write 之间的真实窗口，必须容忍）；
      //   ② 以 `{` 开头但没闭合 ⇒ `partial`（写到一半的 metadata 前导，必须容忍）；
      //   ③ 其它（不以 `{` 开头 / 已经闭合却不合法）⇒ 永远成长不成 metadata ⇒ `garbage`
      //      ⇒ 由 decideOnExisting 按"新鲜坏锁"处理（T4：≤1–2 poll 快速 fail-closed，⛔ 卡 30s）。
      const text = raw.trim()
      if (text === '') return { ...base, kind: 'partial', meta: null }
      if (text.startsWith('{') && !text.endsWith('}')) return { ...base, kind: 'partial', meta: null }
      return { ...base, kind: 'garbage', meta: null }
    }
    const meta = normalizeStateLockMeta(parsed)
    if (meta === null) return { ...base, kind: 'garbage', meta: null }
    return { ...base, kind: 'ok', meta }
  } catch (error) {
    return { present: true, kind: 'read-error', meta: null, bytes: 0, ino: null, mtimeMs: null, raw: '', error: String(error?.code ?? error) }
  } finally {
    try {
      closeSync(fd)
    } catch {
      /* ignore */
    }
  }
}

/** 异步包装（`readStateLock` 供测试/诊断用；语义与同步版一致）。 */
export async function readStateLock(workspace) {
  return readStateLockSync(workspace)
}

/**
 * **独占创建**锁文件（D1 根因修正点）：
 *   1) `mkdirSync(stateDir,{recursive:true})` —— **先建目录**；⛔ 不再有"目录不存在 ⇒ ENOENT ⇒ CREATE_FAILED"；
 *   2) `openSync(lock,'wx')` —— O_EXCL 独占（EEXIST = 别人拿着，正常冲突）；
 *   3) **一次 `writeSync` 写全量 metadata** → `closeSync`（不持 fd、不分多次写；缩小 D2 的 0 字节窗口）。
 * @returns {{ok:true, meta:object}|{ok:false, code:string, error?:string}}
 */
function createLockFile(workspace, meta) {
  const dir = stateLockDirOf(workspace)
  try {
    mkdirSync(dir, { recursive: true })
  } catch (error) {
    return { ok: false, code: STATE_LOCK_CODES.PARENT_MISSING, error: `${error?.code ?? 'mkdir-failed'}:${dir}` }
  }
  const lockPath = stateLockPathOf(workspace)
  const payload = Buffer.from(`${JSON.stringify(meta)}\n`, 'utf8')
  let fd
  try {
    fd = openSync(lockPath, 'wx')
  } catch (error) {
    if (error?.code === 'EEXIST') return { ok: false, code: STATE_LOCK_CODES.HELD }
    if (error?.code === 'ENOENT') {
      // mkdir 之后仍 ENOENT ⇒ 目录被外部删掉/路径不可用（⛔ 不再是 D1 的"取锁早于建目录"）
      return { ok: false, code: STATE_LOCK_CODES.PARENT_MISSING, error: `ENOENT:${lockPath}` }
    }
    return { ok: false, code: STATE_LOCK_CODES.IO_ERROR, error: `${error?.code ?? 'open-failed'}:${lockPath}` }
  }
  try {
    let written = 0
    while (written < payload.length) written += writeSync(fd, payload, written, payload.length - written)
  } catch (error) {
    try {
      closeSync(fd)
    } catch {
      /* ignore */
    }
    // 写失败 ⇒ 尽力删掉半截文件（它是我自己刚建的，删掉不会误伤别人）
    try {
      unlinkSync(lockPath)
    } catch {
      /* ignore */
    }
    return { ok: false, code: STATE_LOCK_CODES.IO_ERROR, error: `${error?.code ?? 'write-failed'}:${lockPath}` }
  }
  try {
    closeSync(fd)
  } catch {
    /* ignore：close 失败不影响已落盘内容 */
  }
  return { ok: true, meta }
}

/**
 * 释放：**只删自己那一个 inode**（token 匹配）。不匹配 ⇒ 只 trace、⛔ 不删别人锁。
 * @returns {{ok:boolean, code:string, detail?:string}}
 */
function releaseLockFile(workspace, token, { trace = true } = {}) {
  if (typeof token !== 'string' || token === '') {
    return { ok: false, code: STATE_LOCK_CODES.RELEASE_TOKEN_MISMATCH, detail: 'empty-token' }
  }
  const lockPath = stateLockPathOf(workspace)
  for (let attempt = 0; attempt < STATE_LOCK_RELEASE_READ_ATTEMPTS; attempt += 1) {
    const snap = readStateLockSync(workspace)
    if (snap.kind === 'absent') return { ok: true, code: STATE_LOCK_CODES.RELEASE_ABSENT, detail: 'already-gone' }
    if (snap.kind === 'ok') {
      if (snap.meta.token !== token) {
        if (trace) traceSafeSync(workspace, `state-lock release token-mismatch（⛔ 不删他人锁）owner=${snap.meta.owner} pid=${snap.meta.pid}`)
        return { ok: false, code: STATE_LOCK_CODES.RELEASE_TOKEN_MISMATCH, detail: `held-by=${snap.meta.owner || 'unknown'}` }
      }
      try {
        unlinkSync(lockPath)
      } catch (error) {
        if (error?.code === 'ENOENT') return { ok: true, code: STATE_LOCK_CODES.RELEASE_ABSENT, detail: 'raced-gone' }
        if (trace) traceSafeSync(workspace, `state-lock release failed ${error?.code ?? 'unknown'}`)
        return { ok: false, code: STATE_LOCK_CODES.RELEASE_FAILED, detail: String(error?.code ?? error) }
      }
      if (trace) traceSafeSync(workspace, `state-lock released pid=${process.pid} token=${token}`)
      return { ok: true, code: STATE_LOCK_CODES.RELEASE_OK }
    }
    if (snap.kind === 'partial') {
      // 别人正在创建的 0 字节/半截文件：⛔ 不删（不是我的）。等一瞬再看，三次仍如此 ⇒ 报 mismatch（不删）。
      continue
    }
    if (snap.kind === 'read-error') {
      return { ok: false, code: STATE_LOCK_CODES.RELEASE_FAILED, detail: `read-error:${snap.error ?? ''}` }
    }
    // garbage：读不出 token ⇒ 不能证明是我的 ⇒ ⛔ 不删
    if (trace) traceSafeSync(workspace, 'state-lock release unparsable（⛔ 不删）')
    return { ok: false, code: STATE_LOCK_CODES.RELEASE_TOKEN_MISMATCH, detail: 'unparsable' }
  }
  return { ok: false, code: STATE_LOCK_CODES.RELEASE_TOKEN_MISMATCH, detail: 'being-created' }
}

/**
 * 判一个**已存在**的锁该怎么处理的决策（纯逻辑 + 只读 stat；无删除副作用）。
 * @returns {{act:'wait'|'takeover'|'corrupt', reason:string, meta:object|null}}
 */
function decideOnExisting(workspace, snap, atMs, graceMs) {
  if (snap.kind === 'ok') {
    const { meta } = snap
    if (!isStateLockFresh(meta, atMs)) return { act: 'takeover', reason: `ttl-expired expiresAt=${meta.expiresAt}`, meta }
    if (meta.pid !== null) {
      const pidState = probeStateLockPidState(meta.pid)
      // D3：**只认 ESRCH** 判死；EPERM/未知 ⇒ 退回 TTL（⛔ 抢活人的锁）
      if (pidState === 'DEAD') return { act: 'takeover', reason: `pid-dead pid=${meta.pid}`, meta }
    }
    return { act: 'wait', reason: 'fresh-holder', meta }
  }
  if (snap.kind === 'partial') {
    // 0 字节 / 半截 ⇒ 别人正在创建：宽度内当"新鲜锁"等；同一 inode 超宽限仍如此 ⇒ corrupt
    const age = Number.isFinite(snap.mtimeMs) ? atMs - snap.mtimeMs : 0
    if (age > graceMs) return { act: 'corrupt', reason: `partial-stuck age=${Math.round(age)}ms ino=${snap.ino}`, meta: null }
    return { act: 'wait', reason: `being-created bytes=${snap.bytes}`, meta: null }
  }
  if (snap.kind === 'garbage') {
    const age = Number.isFinite(snap.mtimeMs) ? atMs - snap.mtimeMs : 0
    // 判定顺序（T4 vs T4b/T4c 的界线）：
    //   ① 空/半截（`partial`）⇒ 上面已按"别人正在创建"处理；
    //   ② 这里 `garbage` = **长度足够但根本不是 metadata**。若它已经老过宽限，或本轮尝试里**反复**读到同一
    //      inode 的 garbage（调用方累计 >1 次），那就是"新鲜坏锁"，必须**快速 fail-closed**（T4：⛔ 卡 30s）；
    //   ③ 首次读到 garbage 且刚创建（mtime 在宽限内）⇒ 给一次宽限（防"别人写到一半的样子恰好不是 JSON 前缀"）。
    const repeat = Boolean(snap.garbageSeenBefore)
    if (age > graceMs || repeat) return { act: 'corrupt', reason: `unparsable age=${Math.round(age)}ms repeat=${repeat}`, meta: null }
    return { act: 'wait', reason: 'unparsable-soft', meta: null }
  }
  // read-error（权限/占用等）：不知道 ⇒ 等待（退回超时）
  return { act: 'wait', reason: `read-error:${snap.error ?? ''}`, meta: null }
}

/** 抢占式回收：把**已判定可回收**的锁删掉，然后再抢一次（删除本身也有竞态，靠 wx 决胜）。 */
function takeoverLockFile(workspace, snap, reason) {
  const lockPath = stateLockPathOf(workspace)
  // 只回收"我判断可回收的那一个 inode"（防删掉刚刚被别人重建的新锁）
  try {
    const stat = statSync(lockPath)
    if (snap.ino !== null && Number(stat.ino) !== snap.ino) {
      return { ok: false, code: STATE_LOCK_CODES.HELD, error: 'ino-changed' }
    }
    unlinkSync(lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, code: STATE_LOCK_CODES.HELD, error: 'raced-gone' }
    return { ok: false, code: STATE_LOCK_CODES.IO_ERROR, error: `${error?.code ?? 'unlink-failed'}` }
  }
  traceSafeSync(workspace, `state-lock pruned ${reason}`)
  return { ok: true, code: 'pruned' }
}

/**
 * 取锁的**一次尝试**（同步、无等待）。
 * @returns {{ok:true, meta:object}|{ok:false, code:string, reason:string, meta:object|null}}
 */
function tryAcquireOnce(workspace, settings) {
  const at = nowMs()
  const meta = {
    schemaVersion: STATE_LOCK_SCHEMA_VERSION,
    owner: settings.owner,
    pid: settings.pid,
    token: settings.token,
    acquiredAt: new Date(at).toISOString(),
    expiresAt: at + settings.ttlMs,
    ...(settings.note === null || settings.note === undefined ? {} : { note: settings.note }),
  }
  const created = createLockFile(workspace, meta)
  if (created.ok === true) return { ok: true, meta }
  if (created.code !== STATE_LOCK_CODES.HELD) {
    return { ok: false, code: created.code, reason: created.error ?? created.code, meta: null }
  }
  // 已存在 ⇒ 判定：等 / 回收 / corrupt
  const snap = readStateLockSync(workspace)
  if (snap.kind === 'absent') return { ok: false, code: STATE_LOCK_CODES.HELD, reason: 'raced-absent', meta: null }
  // 同一轮 acquire 里第二次读到同一个 garbage inode ⇒ 不是"正在创建"，是坏锁（T4：快速 fail-closed）
  if (snap.kind === 'garbage' && snap.ino !== null && settings.garbageIno === snap.ino) {
    snap.garbageSeenBefore = true
  } else if (snap.kind === 'garbage') {
    settings.garbageIno = snap.ino
  }
  const decision = decideOnExisting(workspace, snap, nowMs(), settings.createGraceMs)
  if (decision.act === 'corrupt') {
    return { ok: false, code: STATE_LOCK_CODES.CORRUPT, reason: decision.reason, meta: decision.meta }
  }
  if (decision.act === 'takeover') {
    const pruned = takeoverLockFile(workspace, snap, decision.reason)
    if (pruned.ok === true) {
      const retry = createLockFile(workspace, meta)
      if (retry.ok === true) return { ok: true, meta }
      return { ok: false, code: retry.code, reason: retry.error ?? retry.code, meta: null }
    }
    // 回收失败（别人刚重建）⇒ 当冲突继续等
    return { ok: false, code: STATE_LOCK_CODES.HELD, reason: `${decision.reason}->${pruned.error ?? 'retry-failed'}`, meta: decision.meta }
  }
  return { ok: false, code: STATE_LOCK_CODES.HELD, reason: decision.reason, meta: decision.meta }
}

function buildAcquireError(code, workspace, settings, detail) {
  // 自有键守卫：`code` 虽来自内部常量，但动态查表必须防原型键（`constructor`/`__proto__`
  // 等会返回 Function/Object，绕过 `??` 兜底）⇒ 无自有键一律回退 IO 错误码。
  const storageCode = Object.hasOwn(ACQUIRE_ERROR_CODES, code) ? ACQUIRE_ERROR_CODES[code] : 'storage/state-lock-io-error'
  const holderText = detail.meta === undefined || detail.meta === null ? '' : ` ${stateLockConflictTextOf(detail.meta)}`
  const error = new Error(
    code === STATE_LOCK_CODES.TIMEOUT
      ? `state 跨进程锁等待超时（未读取/未 mutate/未写入账本）：${workspace} :: wait-timeout waitedMs=${detail.waitedMs}${holderText}`
      : code === STATE_LOCK_CODES.CORRUPT
        ? `state 跨进程锁文件损坏且新鲜（拒绝接管；未读取/未 mutate/未写入账本）：${workspace} :: ${detail.reason}`
        : `state 跨进程锁创建失败（未读取/未 mutate/未写入账本）：${workspace} :: ${detail.reason}`,
  )
  error.name = 'StorageError'
  error.code = storageCode
  error.ok = false
  error.workspace = workspace
  error.stateLockPath = stateLockPathOf(workspace)
  error.reason = detail.reason
  if (detail.waitedMs !== undefined) error.waitedMs = detail.waitedMs
  if (detail.meta) {
    error.holderOwner = detail.meta.owner
    error.holderPid = detail.meta.pid
    error.holderExpiresAt = detail.meta.expiresAt
  }
  return error
}

function acquireSettingsOf(workspace, options) {
  const ttlMs = ttlMsEffective(options)
  return {
    owner: typeof options?.owner === 'string' && options.owner !== '' ? options.owner : `pid-${process.pid}`,
    pid: Number.isInteger(options?.pid) && options.pid > 0 ? options.pid : process.pid,
    token: typeof options?.token === 'string' && options.token !== '' ? options.token : newToken(),
    note: options?.note ?? null,
    ttlMs,
    timeoutMs: timeoutMsEffective(options),
    pollMs: pollMsEffective(options),
    createGraceMs: createGraceMsEffective(options),
  }
}

// ---------------------------------------------------------------------------
// 同步 API（`tools/ctx-backfill.mjs` 用；rulings D1 明话「用同步原语」）
// ---------------------------------------------------------------------------

/** 同步 sleep（Atomics.wait；**不** busy-loop）。 */
function sleepSync(ms) {
  if (!(ms > 0)) return
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

/**
 * 同步取锁（等 `timeoutMs` 后抛结构化错误）。
 * @param {string} workspace
 * @param {{owner?:string, pid?:number, token?:string, ttlMs?:number, timeoutMs?:number, pollMs?:number, note?:string}} [options]
 * @returns {{ok:true, token:string, owner:string, pid:number, expiresAt:number, lockPath:string, waitedMs:number}}
 * @throws {Error & {code:string}} `storage/state-lock-timeout` | `storage/state-lock-corrupt` | `storage/state-lock-parent-missing` | `storage/state-lock-io-error`
 */
export function acquireStateLockSync(workspace, options = {}) {
  const settings = acquireSettingsOf(workspace, options)
  const startedAt = Date.now()
  const deadline = startedAt + settings.timeoutMs
  for (;;) {
    const attempt = tryAcquireOnce(workspace, settings)
    if (attempt.ok === true) {
      const waitedMs = Date.now() - startedAt
      if (waitedMs > 0) traceSafeSync(workspace, `state-lock acquired after ${waitedMs}ms pid=${settings.pid}`)
      return {
        ok: true,
        token: settings.token,
        owner: settings.owner,
        pid: settings.pid,
        expiresAt: attempt.meta.expiresAt,
        lockPath: stateLockPathOf(workspace),
        waitedMs,
      }
    }
    if (attempt.code === STATE_LOCK_CODES.CORRUPT) {
      // 快速 fail-closed（T4：⛔ 卡 30s；坏锁/目录问题不是"等一等就好"）
      traceSafeSync(workspace, `state-lock acquire failed ${attempt.code} reason=${attempt.reason}`)
      throw buildAcquireError(attempt.code, workspace, settings, { reason: attempt.reason, meta: attempt.meta })
    }
    const now = Date.now()
    if (now >= deadline) {
      traceSafeSync(workspace, `state-lock wait timeout owner=${settings.owner} reason=${attempt.reason}`)
      throw buildAcquireError(STATE_LOCK_CODES.TIMEOUT, workspace, settings, {
        reason: attempt.reason,
        meta: attempt.meta,
        waitedMs: now - startedAt,
      })
    }
    const sleepMs = Math.max(1, Math.min(settings.pollMs + Math.floor(Math.random() * STATE_LOCK_POLL_JITTER_MS), deadline - now))
    sleepSync(sleepMs)
  }
}

/** 同步释放（token 匹配才删；⛔ 不删他人锁）。永不抛。 */
export function releaseStateLockSync(workspace, { token } = {}) {
  try {
    return releaseLockFile(workspace, token, { trace: true })
  } catch (error) {
    return { ok: false, code: STATE_LOCK_CODES.RELEASE_FAILED, detail: String(error?.code ?? error) }
  }
}

// ---------------------------------------------------------------------------
// 异步 API（`storage.withState` 用）
// ---------------------------------------------------------------------------

const sleepAsync = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

/**
 * 异步取锁（等 `timeoutMs` 后 reject 结构化错误）。语义与同步版逐条一致。
 * @throws {Error & {code:string}} 同 `acquireStateLockSync`
 */
export async function acquireStateLock(workspace, options = {}) {
  const settings = acquireSettingsOf(workspace, options)
  const startedAt = Date.now()
  const deadline = startedAt + settings.timeoutMs
  for (;;) {
    const attempt = tryAcquireOnce(workspace, settings)
    if (attempt.ok === true) {
      const waitedMs = Date.now() - startedAt
      if (waitedMs > 0) traceSafeSync(workspace, `state-lock acquired after ${waitedMs}ms pid=${settings.pid}`)
      return {
        ok: true,
        token: settings.token,
        owner: settings.owner,
        pid: settings.pid,
        expiresAt: attempt.meta.expiresAt,
        lockPath: stateLockPathOf(workspace),
        waitedMs,
      }
    }
    if (attempt.code === STATE_LOCK_CODES.CORRUPT) {
      await traceSafeAsync(workspace, `state-lock acquire failed ${attempt.code} reason=${attempt.reason}`)
      throw buildAcquireError(attempt.code, workspace, settings, { reason: attempt.reason, meta: attempt.meta })
    }
    const now = Date.now()
    if (now >= deadline) {
      await traceSafeAsync(workspace, `state-lock wait timeout owner=${settings.owner} reason=${attempt.reason}`)
      throw buildAcquireError(STATE_LOCK_CODES.TIMEOUT, workspace, settings, {
        reason: attempt.reason,
        meta: attempt.meta,
        waitedMs: now - startedAt,
      })
    }
    const sleepMs = Math.max(1, Math.min(settings.pollMs + Math.floor(Math.random() * STATE_LOCK_POLL_JITTER_MS), deadline - now))
    await sleepAsync(sleepMs)
  }
}
/** 异步释放（token 匹配才删；⛔ 不删他人锁）。永不抛。 */
export async function releaseStateLock(workspace, { token } = {}) {
  try {
    return await releaseLockFile(workspace, token, { trace: true })
  } catch (error) {
    return { ok: false, code: STATE_LOCK_CODES.RELEASE_FAILED, detail: String(error?.code ?? error) }
  }
}

/**
 * 在锁内执行 `fn`（acquire → fn → finally release）。**fn 抛错也必放锁**（D8）。
 * 取锁失败时 `fn` 不会被调用（fail-closed）。
 * @template T
 * @param {string} workspace
 * @param {(lock:{token:string,owner:string,pid:number,expiresAt:number}) => T|Promise<T>} fn
 * @param {object} [options] 同 `acquireStateLock`
 * @returns {Promise<T>}
 */
export async function withStateLock(workspace, fn, options = {}) {
  const lock = await acquireStateLock(workspace, options)
  try {
    return await fn(lock)
  } finally {
    await releaseStateLock(workspace, { token: lock.token })
  }
}
