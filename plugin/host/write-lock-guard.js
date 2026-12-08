// 来源：[AI生成]
/**
 * write-lock-guard.js — **执行者面写工具（`write` / `edit`）的自动 acquire + 冲突拒绝**（S07 / A2-05）。
 *
 * 契约来源：
 * - 授权：`docs/授权范围-2026-12-04-插件评估问题修复全批.md`（S07 P1-WLOCK；用户 2026-12-04「全部修」）；
 * - 设计稿：`_tmp/fix-s98/S04S07-design.md` §3.1–§3.10（C-窄：guard 是**唯一** acquire 落点）；
 * - 用户原话（逐字，`write-lock.js:9`）：「文件锁不需要面板可见。算是watchdog监控的一种，
 *   谁要改同一文件拒绝然后给警告就够了。」
 *
 * 为什么需要本模块（A2-05）：`gate/write-lock` 闸 2 只**读**锁表，而唯一写锁入口是
 * `tools/write-lock.mjs` CLI（需人手跑）⇒ 插件生命周期内**零 acquire** ⇒ 锁表长期空、门禁长期「绿」。
 * 本模块把 acquire 挂到执行者面 `ctx.tools.guard`：写产品文件前**同步**取锁，**真冲突才拒**。
 *
 * 设计约束（硬）：
 * - **不卡死正常开发**（授权边界）：TTL 自愈 + 不等待/不重试 + **fail-open**（只有「别人新鲜持锁」才拒）；
 * - **无锁数据 ⇒ 行为与今天逐字一致**：无票号/无工作区/非产品文件/锁文件损坏/写锁失败一律放行；
 * - ⛔ bump 锁文档 `schemaVersion`（沿用 `write-lock.js:36` 的 1）、⛔ 新增 settings 键
 *   （`AUTO_LOCK_TTL_MS` 是**模块常量**）、⛔ 改锁文档形状（只写 `write-lock.js:253-260` 既有字段）；
 * - owner **只**从票号派生 `worker-<ticketId>`：闸 2 的「自己人」键集是 `{ticketId, worker-<ticketId>}`
 *   （`audit-pure.js:721-724`）⇒ 若用会话名（如 `agent-12`）落 owner，闸 2 会把**自己的锁**判成别人的锁
 *   ⇒ 报告 done 被硬拒。无票号 ⇒ **整条 acquire 跳过**（只 trace，⛔ 回退会话名）。
 * - ⛔ 在报告期/gate 内 acquire（`audit-pure.js:850`「读锁只读」）；本模块只管工具执行前。
 *
 * C3（链 C-20261204-161 环 3/9）**写时捕获**：同一 check 里、取锁**之后**、放行**之前**把目标文件的
 * **pre 内容**捕获到 `<workdir>/.superagent/revert/`（blob 按 sha256 去重 + 记进本环 `index.json` 的
 * `entries[rel].pre`，first-write-wins）。契约（`docs/开批方案-2026-12-04-一环一回退点.md` §3.0 ④末句 +
 * B3 V1 裁定）：
 * - **失败放行 + 降级标记**（⛔ fail-closed）：捕获抛错/超 1MB/环号未知/无链 ⇒ **本次写照常放行**，
 *   该文件记 `capture-failed` / `skipped:too-large`（`list` 可见）；
 * - **同步**：宿主 `checkGuards` 是同步调用（asar `ToolsService.checkGuards`：`const denial = guard(exec)`，
 *   ⛔ await）⇒ 捕获用同步 fs（`readFileSync`/`statSync`/临时名+rename），装配期预载环索引缓存；
 * - **账本零改动**：⛔ 读/写 `state.json` 的**触发路径**（环号由调用方装配期读一次 state 给出；捕获本身只碰
 *   `.superagent/revert/**`，而该目录在排除面内 ⇒ 永不自我捕获）；⛔ 新增事件 kind；
 * - **同 tid**（同文件多次写）：本进程已捕获过 ⇒ 直接跳过（pre = 环开工前，first-write-wins）。
 */

import { openSync as fsOpenSync, closeSync as fsCloseSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname } from 'node:path'

import {
  REVERT_CAPTURE_LOCK_TTL_MS,
  applyRevertEntry,
  claimCaptureLockOf,
  emptyRevertIndex,
  isCaptureLockFresh,
  isRevertTarget,
  isRevertUnitClosed,
  readRevertIndex,
  revertBlobPathOf,
  revertLayoutOf,
  revertPathKeyOf,
  revertUnitOf,
  revertUnitPathsOf,
  sha256OfBuffer,
  workspaceRelativePathOf,
} from './revert-target.js'
import { WRITE_LOCK_CODES, acquire, isLockTarget, pathKeyOf } from './write-lock.js'

/**
 * 自动 acquire 的 TTL：**10min**（模块常量，⛔ settings 键）。
 * 同一 owner 每次再 acquire 会合并文件并刷新 `expiresAt`（`write-lock.js:263-280`）⇒ 活跃写者自动续期；
 * 会话崩溃 ⇒ 最坏占用 = 10min，之后 `pruneExpired` 自动清理（`write-lock.js:144-153`）。
 */
export const AUTO_LOCK_TTL_MS = 10 * 60 * 1000

/** 被自动管理的写工具名（执行者白名单 `decorate.js:139-147` 里的唯二写文件工具）。 */
export const WRITE_LOCK_GUARD_TOOLS = Object.freeze(['write', 'edit'])

/** 拒绝文案前缀（承担「错误码」职责：`tools.guard` 只有 string 通道，⛔ 新造事件/错误码，见 `guard.js:379`）。 */
export const WRITE_LOCK_GUARD_REASON_PREFIX = 'write-lock-conflict（gate/write-lock）'

/** 自动 acquire 落进 holder.note 的固定标记（便于人/CI 区分「自动」与「CLI 手动」锁）。 */
export const AUTO_LOCK_NOTE = 'auto-guard'

/**
 * C5 环锁采用/续期结果码（字符串码；⛔ 事件 kind / ⛔ 门禁码）。
 * - `held`：本次成为 holder（或已是 holder 并续期）；
 * - `lock-foreign`：别人**新鲜**持锁 ⇒ 本次不捕获（fail-open：⛔ 抢 / ⛔ 排队 / ⛔ 拒绝写）；
 * - `ring-closed`：该环已收口 ⇒ ⛔ 给收口环补 pre/post。
 * ⚠ 与 `revert-target.js#claimCaptureLockOf` 的返回码字符串**同一取值**（单一来源 = 那一句里的字面量）。
 */
export const REVERT_LOCK_CODES = Object.freeze({
  HELD: 'held',
  FOREIGN: 'lock-foreign',
  CLOSED: 'ring-closed',
})

// ---------------------------------------------------------------------------
// C3：写时捕获（pre）—— 结果码 / 阶段
// ---------------------------------------------------------------------------

/**
 * 捕获结果码（字符串码；⛔ 事件 kind / ⛔ 门禁码）。
 * - `captured`：本次把 pre 落进单元索引（含新增文件 `existed:false`）；
 * - `already`：同环同文件已捕获过（first-write-wins；⛔ 覆盖）。
 */
export const REVERT_CAPTURE_CODES = Object.freeze({
  CAPTURED: 'captured',
  ALREADY: 'already',
})

/** index.json 里的降级标记（`list` 如实展示；⛔ 阻断写）。 */
export const REVERT_MARK = Object.freeze({
  CAPTURE_FAILED: 'capture-failed',
  SKIPPED_TOO_LARGE: 'skipped:too-large',
  RING_UNKNOWN: 'ring-unknown',
})

/** 一次捕获的耗时环大小（测试读 `captureStats()` 用；⛔ settings 键）。 */
const CAPTURE_DURATION_RING = 256
/** 同时保留的「本进程已捕获」文件键上限（超限 ⇒ 丢最早；⛔ 无界增长）。 */
const CAPTURED_KEYS_LIMIT = 20_000

const asText = (value) => (typeof value === 'string' ? value : '')
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 是否绝对路径（POSIX `/` 或 Win 盘符/UNC）。 */
function isAbsoluteRevertPath(text) {
  if (text.charAt(0) === '/') return true
  return /^[A-Za-z]:/.test(text)
}

/** 工作区 + 相对路径（`/` 分隔）⇒ 平台绝对路径（仅字符串拼接，⛔ 读盘）。 */
function joinResolved(workspace, relPath) {
  const base = asText(workspace).trim().replace(/[\\/]+$/, '')
  const rel = asText(relPath).replace(/[\\/]+/g, process.platform === 'win32' ? '\\' : '/')
  return `${base}${process.platform === 'win32' ? '\\' : '/'}${rel}`
}

// ---------------------------------------------------------------------------
// C3：装配期绑定（工作区 → 票/链 → 回退单元）与内存缓存
// ---------------------------------------------------------------------------

/**
 * 捕获绑定（**装配期**由 `decorate.js#createWorkerWriteLockCheck` 读一次 state 给出，⛔ 在同步 guard 里读账本）。
 * 同时接受函数形式（一次捕获现取；便于测试/上层刷新）。
 * @typedef {{workspace:string, ticketId?:string, chainId?:string|null, chain?:object|null, sessionId?:string|null}} RevertCaptureBinding
 */

/** 每工作区：单元 → 环索引缓存（避免每写一次都 parse index.json）。 */
const revertIndexCache = new Map()
/** 每工作区：环→索引写盘串行化队列（⛔ 并发覆盖一个落后版本）。 */
const revertWriteQueue = new Map()
/** 本进程已捕获的文件键（`<workspaceKey>|<ringKey>|<relKey>`）⇒ 同环同文件再写直接跳过。 */
const capturedFileKeys = new Set()
/** 最近若干次捕获的耗时（ms；性能实测读它；容量 256）。 */
const captureDurations = []
/** 累计计数。 */
const captureCounters = { captured: 0, already: 0, failed: 0, tooLarge: 0, ringUnknown: 0, skipped: 0, bindingMissing: 0 }

/** 工作区比较键（小写 + 统一分隔符；仅用于内存缓存的 key，⛔ 判据）。 */
function cacheWorkspaceKeyOf(workspace) {
  const text = asText(workspace).trim()
  return process.platform === 'win32' ? text.replace(/\\/g, '/').toLowerCase() : text.replace(/\\/g, '/')
}

/** 清空本模块内存态（**仅测试用**；产品路径不调用）。 */
export function resetRevertCaptureStateForTest() {
  revertIndexCache.clear()
  revertWriteQueue.clear()
  capturedFileKeys.clear()
  captureDurations.length = 0
  for (const key of Object.keys(captureCounters)) captureCounters[key] = 0
}

/** 捕获计数快照（只读；`list`/报告可用）。 */
export function captureStats() {
  return { ...captureCounters, durations: captureDurations.slice() }
}

/** 取某工作区的单元缓存 `Map<ringKey, {index, dirty}>`（惰性建）。 */
function workspaceCacheOf(workspace) {
  const wsKey = cacheWorkspaceKeyOf(workspace)
  let cache = revertIndexCache.get(wsKey)
  if (cache === undefined) {
    cache = new Map()
    revertIndexCache.set(wsKey, cache)
  }
  return cache
}

/** 写一个字节到 blob 位置（唯一临时名 → rename；内容已由调用方核过 sha ⇒ 存在即幂等跳过）。 */
function writeBlobSync(workspace, sha256, buffer) {
  const target = revertBlobPathOf(workspace, sha256)
  if (target === '') throw new Error(`blob 路径非法（sha=${sha256}）`)
  if (existsSync(target)) return target // 内容寻址 ⇒ 同 sha 只存一份（H-10）
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    writeFileSync(tmp, buffer)
    renameSync(tmp, target)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 临时件清理尽力而为 */ }
    throw error
  }
  return target
}

/** 同步原子写：同目录唯一临时名 → 先字节落盘（可选 fsync）→ rename（⛔ 半写文件被读到）。 */
function writeJsonSyncAtomic(target, value, options = {}) {
  const text = `${JSON.stringify(value, null, 2)}\n`
  mkdirSync(dirname(target), { recursive: true })
  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    if (options.fsync === true) {
      const fd = fsOpenSync(tmp, 'w')
      try {
        writeSync(fd, text, null, 'utf8')
        if (typeof options.fsyncSync === 'function') options.fsyncSync(fd)
      } finally {
        fsCloseSync(fd)
      }
    } else {
      writeFileSync(tmp, text, 'utf8')
    }
    renameSync(tmp, target)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 临时件清理尽力而为 */ }
    throw error
  }
  return target
}

/**
 * 解析绑定（工作区/票/链）；返回 `null` = 本次不捕获（无工作区/无票号）。
 * 绑定可以是对象，也可以是返回对象的函数（`() => binding`；抛错/非法 ⇒ `null`）。
 */
function bindingOf(raw) {
  let value = raw
  if (typeof raw === 'function') {
    try {
      value = raw()
    } catch {
      return null
    }
  }
  if (!isPlainObject(value)) return null
  const workspace = asText(value.workspace).trim()
  if (workspace === '') return null
  const ticketId = asText(value.ticketId).trim()
  const chain = isPlainObject(value.chain) ? value.chain : null
  const chainIdRaw = asText(value.chainId).trim()
  const chainId = chain === null ? (chainIdRaw === '' ? null : chainIdRaw) : (asText(chain.id).trim() === '' ? null : asText(chain.id).trim())
  return { workspace, ticketId, chain, chainId, sessionId: asText(value.sessionId).trim() }
}

/** 回退单元派生（无链 ⇒ 票单元；有链 ⇒ 权威环号；未知票 ⇒ `ring-unknown`）。 */
function unitOfBinding(binding) {
  const byTicket = revertUnitOf({ chain: binding.chain, ticketId: binding.ticketId })
  if (byTicket.ok === true) return byTicket
  // 兜底：绑定时拿不到链对象但给了 chainId ⇒ 既无 ring 也无 ticketIds ⇒ 视作无链票单元（不猜环号）。
  if (binding.chain === null && binding.chainId !== null) {
    return revertUnitOf({ chain: null, ticketId: binding.ticketId })
  }
  return byTicket
}

/** 读单元索引（优先内存缓存；缺失 ⇒ 新建空索引）；解析失败 ⇒ `null`。 */
function unitIndexOf(workspace, unit, cache) {
  const cached = cache.get(unit.ringKey)
  if (cached !== undefined) return cached
  const read = readRevertIndex(workspace, unit.ringKey)
  let index
  if (read.ok !== true) return null
  if (read.exists === true) {
    index = read.index
  } else {
    index = emptyRevertIndex({
      ringKey: unit.ringKey,
      kind: unit.kind,
      ticketId: unit.ticketId,
      chainId: unit.chainId,
      ring: unit.ring,
      workspaceRoot: workspace,
      startedAt: new Date().toISOString(),
    })
  }
  const entry = { index, dirty: false }
  cache.set(unit.ringKey, entry)
  return entry
}

/** 同步落盘一个单元索引（同工作区串行由同步调用天然保证；失败抛给调用方 → 记 capture-failed）。 */
function persistUnitIndexSync(workspace, ringKey, index) {
  const paths = revertUnitPathsOf(workspace, ringKey)
  if (paths.ok !== true) throw new Error(paths.message)
  const layout = revertLayoutOf(workspace)
  if (layout === null) throw new Error('revert 布局不可用')
  return writeJsonSyncAtomic(paths.indexPath, index, { fsync: false, fsyncSync: null })
}

// ---------------------------------------------------------------------------
// C5（环边界与收口）· **环写者互斥锁**（同环并发保护）
// ---------------------------------------------------------------------------
//
// 为什么是「索引里的 captureLock」而不是写锁 write-lock.js 的 holder 行：
//   - 写锁的 holder 键语义是 worker-<票号>；任意自造 owner（如 revert-ring-…）会让闸 2 的「自己人」键集
//     （{ ticketId, worker-<ticketId> }）把执行者自己的锁判成「别人持锁」⇒ 报告 done 被硬拒；
//     而「收口方」不是执行者、没有 worker-<票号> 这个身份。
//   - index.json 本身就是**同环唯一**的原子写目标（临时名 → rename）⇒ 它的 captureLock 天然是
//     「同环单元级互斥」：读-改-写之间只要校验 holder 不是别人，就等价于一把 unit 级锁（⛔ 跨环阻塞）。
//   - **非抢占**：别人新鲜持锁（未过期）⇒ 本次捕获只 skip（fail-open：不抢、不排队、不拒绝写）。
//   - **释放**：环收口（revert-ring.js#closeRevertUnit）把 captureLock 置 null；写者崩溃 ⇒ 最坏 TTL
//     REVERT_CAPTURE_LOCK_TTL_MS（15min）后由惰性收口接管。

/**
 * 写时捕获的**环锁续期**（同步、永不抛；落 pre 后调用；失败只 trace —— 锁是保护性机制，⛔ 挡写）。
 *
 * 租约语义（与 revert-target.js#claimCaptureLockOf 同一判据）：空锁 ⇒ 采用；自己已持锁 ⇒ 续期；
 * 别人**新鲜**持锁 ⇒ lock-foreign（本次不捕获）。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {string} input.ringKey
 * @param {string} input.holder 本次写者（通常 worker-<票号>）
 * @param {string} [input.ticketId]
 * @param {string|null} [input.chainId]
 * @param {number} [input.now]
 * @param {number} [input.ttlMs]
 * @param {(line:string)=>void} [input.trace]
 * @returns {{ok:boolean, code:string}}
 */
export function renewRevertRingLock(input = {}) {
  const i = isPlainObject(input) ? input : {}
  const workspace = asText(i.workspace).trim()
  const ringKey = asText(i.ringKey).trim()
  const traceFn = typeof i.trace === 'function' ? i.trace : null
  if (workspace === '' || ringKey === '') return { ok: false, code: REVERT_LOCK_CODES.FOREIGN }
  try {
    const read = readRevertIndex(workspace, ringKey)
    if (read.ok !== true) return { ok: false, code: 'revert-index-unreadable' }
    const base = read.exists === true ? read.index : emptyRevertIndex({ ringKey })
    const claim = claimCaptureLockOf(base, { holder: i.holder, ticketId: i.ticketId, chainId: i.chainId ?? null, now: i.now, ttlMs: i.ttlMs })
    if (claim.code !== REVERT_LOCK_CODES.HELD || claim.acquire !== true) return { ok: false, code: claim.code }
    persistUnitIndexSync(workspace, ringKey, claim.next)
    return { ok: true, code: REVERT_LOCK_CODES.HELD }
  } catch (error) {
    if (traceFn !== null) {
      try { traceFn('revert ring-lock renew failed（fail-open 放行写入）ring=' + ringKey + ': ' + (error instanceof Error ? error.message : String(error))) } catch { /* 诊断不得影响放行 */ }
    }
    return { ok: false, code: 'revert-lock-write-failed' }
  }
}


/**
 * 记一条捕获失败（**降级标记**：`captureFailed[]` 去重追加 + 尽力落盘；⛔ 抛、⛔ 影响放行）。
 * @param {{workspace:string, ringKey:string, cache?:Map, unreadable?:boolean}} ctx
 *   `unreadable:true` ⇒ 索引**存在但不可解析**：⛔ 覆盖它（会吞掉别处的登记），只留内存标记 + 计数 + trace。
 * @param {{relPath?:string|null, rawPath?:string, reason:string, message:string, at?:string}} row
 * @returns {string} 写入的标记（`capture-failed`）
 */
function markCaptureFailed(ctx, row) {
  const mark = REVERT_MARK.CAPTURE_FAILED
  const at = asText(row.at) === '' ? new Date().toISOString() : asText(row.at)
  const entry = { mark, relPath: row.relPath ?? null, path: asText(row.rawPath), reason: asText(row.reason), message: asText(row.message).slice(0, 300), at }
  try {
    const cache = ctx.cache ?? workspaceCacheOf(ctx.workspace)
    const current = cache.get(ctx.ringKey)
    if (current === undefined && ctx.unreadable === true) {
      // 索引不可解析且无内存态 ⇒ ⛔ 写盘（只留 trace + 计数；`list` 侧会如实报索引坏）
      if (typeof ctx.trace === 'function') ctx.trace(`revert capture failed（fail-open 放行）${asText(row.rawPath)} reason=${asText(row.reason)} ${asText(row.message).slice(0, 160)}（索引不可解析 ⇒ ⛔ 覆盖）`)
      return mark
    }
    const base = current !== undefined
      ? current
      : {
        index: {
          ...emptyRevertIndex({ ringKey: ctx.ringKey, ticketId: '', kind: 'ticket' }),
          captureFailed: [],
          skipped: [],
        },
        dirty: false,
      }
    const prior = Array.isArray(base.index?.captureFailed) ? base.index.captureFailed : []
    const keyOf = (item) => `${asText(item?.path)}|${asText(item?.reason)}`
    const already = prior.some((item) => keyOf(item) === keyOf(entry))
    const index = already
      ? base.index
      : { ...base.index, captureFailed: [...prior.slice(-199), entry] }
    const next = { index, dirty: base.dirty === true || !already }
    cache.set(ctx.ringKey, next)
    if (next.dirty === true) {
      persistUnitIndexSync(ctx.workspace, ctx.ringKey, index)
      next.dirty = false
    }
  } catch {
    /* 降级标记自身写不成 ⇒ 只留内存（⛔ 影响写工具放行） */
  }
  try {
    if (typeof ctx.trace === 'function') ctx.trace(`revert capture failed（fail-open 放行）${asText(row.rawPath)} reason=${asText(row.reason)} ${asText(row.message).slice(0, 160)}`)
  } catch { /* 诊断不得影响放行 */ }
  return mark
}

/**
 * **写前捕获**：把目标文件的当前内容（pre）落进本环回退单元（同步；永不抛）。
 *
 * 顺序（每一步失败都只降级、⛔ 阻断写）：
 * 1. 判据 `isRevertTarget`（三面唯一来源；`.superagent/revert/**` 自身在排除面内 ⇒ 自捕获负例）；
 * 2. 单元派生（无链 ⇒ 票单元；未知票 ⇒ `ring-unknown` 不落盘）；
 * 3. 同环同文件已捕获 ⇒ `already`（first-write-wins）；
 * 4. `statSync`：不存在 ⇒ `pre.existed=false`（新增文件也登记，回退时可删）；> 1MB ⇒ `skipped:too-large`；
 * 5. `readFileSync` + sha256 ⇒ `blobs/<sha256>`（内容寻址去重）+ `entries[rel].pre` ⇒ index.json（唯一临时名 rename）。
 *
 * @param {object} [options]
 * @param {{workspace?:string, ticketId?:string, chainId?:string|null, chain?:object|null, sessionId?:string|null}
 *         |(() => any) | any} [options.binding] 捕获绑定（对象或函数）
 * @param {string} options.rawPath 写工具目标路径（绝对/相对）
 * @param {()=>number} [options.now] 时钟（测试用）
 * @param {(line:string)=>void} [options.trace] trace 写入
 * @param {object} [options.revertFs] 注入的文件面（测试注入 blob 写失败等；缺项回落真实 fs）
 * @returns {{ok:boolean, code:string, mark?:string, relPath?:string|null, ringKey?:string|null, sha256?:string|null, bytes?:number, ms:number, message?:string}}
 */
export function captureRevertPreSync(options = {}) {
  const o = isPlainObject(options) ? options : {}
  const startedAtNs = process.hrtime.bigint()
  const nowFn = typeof o.now === 'function' ? o.now : () => Date.now()
  const traceFn = typeof o.trace === 'function' ? o.trace : null
  const finish = (out) => {
    const ms = Number(process.hrtime.bigint() - startedAtNs) / 1e6
    captureDurations.push(ms)
    if (captureDurations.length > CAPTURE_DURATION_RING) captureDurations.shift()
    return { ...out, ms: Math.round(ms * 1000) / 1000 }
  }
  const skip = (reason) => {
    captureCounters.skipped += 1
    return finish({ ok: false, code: 'skipped', reason })
  }
  try {
    const binding = bindingOf(o.binding)
    if (binding === null) {
      captureCounters.bindingMissing += 1
      return skip('binding-missing')
    }
    const rawPath = asText(o.rawPath)
    const relPath = workspaceRelativePathOf(binding.workspace, rawPath)
    // 判据（含 `.superagent/**` 自捕获负例 / 工作区外 / 目录）
    if (rawPath === '' || relPath === null) return skip('not-revert-target')
    // 捕获用**显式**目标路径（`write`/`edit` 给绝对路径 ⇒ 一律用绝对；否则相对路径按工作区解析）：
    // Win 上相对路径 `src/a.js` 经 `resolve()` 会落到**进程 cwd** 而不是工作区。
    const abs = isAbsoluteRevertPath(rawPath) ? rawPath : joinResolved(binding.workspace, relPath)
    // ① 环/票单元
    const unit = unitOfBinding(binding)
    if (unit.ok !== true) {
      // 未知票/非法票号 ⇒ **不落盘**（H-10：⛔ 猜成环 1）；只计数 ⇒ 本次写照常放行
      // （⛔ 不打 trace：守卫既有 trace 条数/文案是 m180-15 的冻结面，捕获侧只经 `captureStats()` 可观测）
      captureCounters.ringUnknown += 1
      return finish({ ok: false, code: REVERT_MARK.RING_UNKNOWN, mark: REVERT_MARK.RING_UNKNOWN, reason: asText(unit.code), message: asText(unit.message), relPath })
    }
    // ② 判据（统一入口；与 write-lock 判据分离 —— 后缀无关）
    if (isRevertTarget(abs, { workspace: binding.workspace }) !== true) return skip('not-revert-target')
    const cache = workspaceCacheOf(binding.workspace)
    const captureKey = `${cacheWorkspaceKeyOf(binding.workspace)}|${unit.ringKey}|${revertPathKeyOf(relPath)}`
    if (capturedFileKeys.has(captureKey)) {
      captureCounters.already += 1
      return finish({ ok: true, code: REVERT_CAPTURE_CODES.ALREADY, relPath, ringKey: unit.ringKey, rollback: () => {} })
    }
    const current = unitIndexOf(binding.workspace, unit, cache)
    if (current === null) {
      const mark = markCaptureFailed({ workspace: binding.workspace, ringKey: unit.ringKey, cache, trace: traceFn, unreadable: true }, { relPath, rawPath, reason: 'index-unreadable', message: '环索引不可解析 ⇒ 本次不覆盖（保留原文件）' })
      captureCounters.failed += 1
      return finish({ ok: false, code: mark, mark, relPath, ringKey: unit.ringKey })
    }
    /** 撤销本次写入的 pre 条目（写锁冲突 ⇒ 这次写不会发生；⛔ 给没发生过的写留 pre）。 */
    const undoCaptured = (index) => {
      capturedFileKeys.delete(captureKey)
      try {
        const entries = { ...(isPlainObject(index?.entries) ? index.entries : {}) }
        delete entries[revertPathKeyOf(relPath)]
        const restored = { ...(isPlainObject(index) ? index : current.index), entries }
        persistUnitIndexSync(binding.workspace, unit.ringKey, restored)
        current.index = restored
      } catch {
        /* 撤销失败 ⇒ 残余 pre 无害（其值 = 现盘值），只 trace */
        if (traceFn !== null) traceFn(`revert capture rollback failed ${relPath}`)
      }
    }
    // ②b **C5 环边界：环开始定锚 + 同环并发保护**（在落任何 pre **之前**）：
    //  - 环已收口（reject/stop/approve 之后）⇒ ⛔ 再给它补 pre（post 已冻结，补 pre 会造出不存在的回退点）；
    //  - 别人**新鲜**持环锁 ⇒ 本次不捕获（fail-open：⛔ 抢、⛔ 排队、⛔ 拒绝写）。
    // 两者都只 skip + 计数（⛔ 改守卫返回值 ⇒ `write-lock-guard` 的 fail-open 逐字不变）。
    {
      const holder = asText(o.ringLockHolder).trim() === '' ? `worker-${binding.ticketId}` : asText(o.ringLockHolder).trim()
      const ringTtlMs = Number(o.ringLockTtlMs) > 0 ? Number(o.ringLockTtlMs) : REVERT_CAPTURE_LOCK_TTL_MS
      const ringNowMs = nowFn()
      const priorLock = isPlainObject(current.index?.captureLock) ? current.index.captureLock : null
      const priorHolder = priorLock === null ? '' : asText(priorLock.holder).trim()
      const priorFresh = priorLock !== null && Number(priorLock.expiresAt) > ringNowMs
      const claim = priorFresh && priorHolder === holder
        ? { code: REVERT_LOCK_CODES.HELD, acquire: false, next: { ...current.index, captureLock: { ...priorLock, expiresAt: ringNowMs + ringTtlMs } } }
        : claimCaptureLockOf(current.index, { holder, ticketId: unit.ticketId, chainId: unit.chainId, now: ringNowMs, ttlMs: ringTtlMs })
      if (claim.code !== REVERT_LOCK_CODES.HELD) {
        captureCounters.skipped += 1
        if (traceFn !== null) traceFn(`revert capture skip ring=${unit.ringKey} code=${claim.code}（fail-open 放行写入）`)
        return finish({ ok: false, code: claim.code, relPath, ringKey: unit.ringKey, rollback: () => {} })
      }
      // 自己已持锁 ⇒ 只续期（不重写盘）；从无到有 / 接管过期才落盘
      if (claim.acquire === true) {
        current.index = claim.next
        persistUnitIndexSync(binding.workspace, unit.ringKey, claim.next)
      }
    }
    const existing = isPlainObject(current.index?.entries) ? current.index.entries[revertPathKeyOf(relPath)] : undefined
    if (isPlainObject(existing?.pre)) {
      // 索引里已有 pre ⇒ 本环不再覆盖（first-write-wins；跨进程也对）
      capturedFileKeys.add(captureKey)
      captureCounters.already += 1
      return finish({ ok: true, code: REVERT_CAPTURE_CODES.ALREADY, relPath, ringKey: unit.ringKey, sha256: existing.pre.sha256 ?? null, rollback: () => {} })
    }
    // ③ 读盘（所有真实 fs 调用都走注入面，便于测试注入失败）
    const fs = isPlainObject(o.revertFs) ? o.revertFs : {}
    const statFile = typeof fs.statSync === 'function' ? fs.statSync : statSync
    const readFile = typeof fs.readFileSync === 'function' ? fs.readFileSync : readFileSync
    const writeBlob = typeof fs.writeBlobSync === 'function' ? fs.writeBlobSync : writeBlobSync
    const at = new Date(nowFn()).toISOString()
    let stat
    try {
      stat = statFile(abs)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
      stat = null
    }
    if (stat !== null && stat.isDirectory?.() === true) {
      return skip('not-revert-target')
    }
    if (stat !== null && Number(stat.size) > (Number(o.maxBytes) > 0 ? Number(o.maxBytes) : 1024 * 1024)) {
      // R6/H-15：> 1MB 只登记 `skipped:too-large`（⛔ 写 pre 条目 ⇒ 回退面拿不到内容 ⇒ 不可还原）
      captureCounters.tooLarge += 1
      const priorSkipped = Array.isArray(current.index?.skipped) ? current.index.skipped : []
      const skippedEntry = { mark: REVERT_MARK.SKIPPED_TOO_LARGE, relPath, bytes: Number(stat.size), at, reason: 'too-large' }
      const skippedIndex = { ...current.index, skipped: [...priorSkipped.slice(-199), skippedEntry] }
      persistUnitIndexSync(binding.workspace, unit.ringKey, skippedIndex)
      current.index = skippedIndex
      capturedFileKeys.add(captureKey)
      if (traceFn !== null) traceFn(`revert capture skipped:too-large ${relPath} bytes=${stat.size}`)
      return finish({
        ok: false,
        code: REVERT_MARK.SKIPPED_TOO_LARGE,
        mark: REVERT_MARK.SKIPPED_TOO_LARGE,
        relPath,
        ringKey: unit.ringKey,
        bytes: Number(stat.size),
        rollback: () => {
          capturedFileKeys.delete(captureKey)
          try {
            const kept = (Array.isArray(current.index?.skipped) ? current.index.skipped : []).filter((item) => item !== skippedEntry)
            const restored = { ...current.index, skipped: kept }
            persistUnitIndexSync(binding.workspace, unit.ringKey, restored)
            current.index = restored
          } catch { /* 撤销失败无害（skipped 只是标记） */ }
        },
      })
    }
    let row
    if (stat === null) {
      row = { existed: false, sha256: null, bytes: 0, blob: null, at }
    } else {
      const buffer = readFile(abs)
      const sha256 = sha256OfBuffer(buffer)
      writeBlob(binding.workspace, sha256, buffer)
      row = { existed: true, sha256, bytes: buffer.length, blob: sha256, at }
    }
    const applied = applyRevertEntry(current.index, { relPath, phase: 'pre', ...row })
    if (applied.ok !== true) throw new Error(asText(applied.message) || 'applyRevertEntry 失败')
    if (applied.applied !== true) {
      // 竞态：另一进程刚写了 pre ⇒ 保留它的（first-write-wins）
      capturedFileKeys.add(captureKey)
      captureCounters.already += 1
      return finish({ ok: true, code: REVERT_CAPTURE_CODES.ALREADY, relPath, ringKey: unit.ringKey, rollback: () => {} })
    }
    persistUnitIndexSync(binding.workspace, unit.ringKey, applied.index)
    current.index = applied.index
    capturedFileKeys.add(captureKey)
    if (capturedFileKeys.size > CAPTURED_KEYS_LIMIT) {
      const oldest = capturedFileKeys.values().next()
      if (oldest.done !== true) capturedFileKeys.delete(oldest.value)
    }
    captureCounters.captured += 1
    if (traceFn !== null) traceFn(`revert capture pre ${relPath} ring=${unit.ringKey} sha=${row.sha256 ?? 'absent'} bytes=${row.bytes}`)
    return finish({
      ok: true,
      code: REVERT_CAPTURE_CODES.CAPTURED,
      relPath,
      ringKey: unit.ringKey,
      sha256: row.sha256,
      bytes: row.bytes,
      /** 撤销本次 pre（写锁冲突 ⇒ 写不会发生）。仅在**写发生前**调用（内容仍为原值）。 */
      rollback: () => undoCaptured(applied.index),
    })
  } catch (error) {
    // **失败放行 + 降级标记**（V1 裁定）：绝不把异常抛给守卫 ⇒ 本次写照常放行。
    captureCounters.failed += 1
    const message = error instanceof Error ? error.message : String(error)
    let mark = REVERT_MARK.CAPTURE_FAILED
    try {
      const binding = bindingOf(o.binding)
      const rawPath = asText(o.rawPath)
      if (binding !== null && rawPath !== '') {
        const relPath = workspaceRelativePathOf(binding.workspace, rawPath)
        const unit = unitOfBinding(binding)
        if (unit.ok === true && relPath !== null) {
          mark = markCaptureFailed({ workspace: binding.workspace, ringKey: unit.ringKey, trace: traceFn }, { relPath, rawPath, reason: 'capture-error', message })
        }
      }
    } catch { /* 降级标记自身失败 ⇒ 只留计数 */ }
    return finish({ ok: false, code: mark, mark, message })
  }
}

/** 写入工具的目标路径（`write`/`edit` 的宿主参数是 `file_path`；容错回退 `path` / `file`）。 */
function targetPathOf(args) {
  for (const key of ['file_path', 'filePath', 'path', 'file']) {
    const value = args?.[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

/** 本地时间文本（拒绝文案给人看：谁持锁 / 何时到期）。ISO ⇒ 本地 YYYY-MM-DD HH:mm:ss；非法 ⇒ 原文。 */
function localTimeText(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value)) return '未知'
  try {
    const date = new Date(value)
    const pad = (n) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}（本地）`
  } catch {
    return '未知'
  }
}

/**
 * 冲突拒绝文案（**单行、固定字段顺序**，含自救三路 ⇒ 不把执行者逼进「硬抢/改锁文件」）。
 *
 * 自救① 的剩余时间（S07 / R3c **G3**）：**按 holder 自己的 `expiresAt - now` 算**，⛔ 恒写
 * `AUTO_LOCK_TTL_MS` —— CLI 式 `acquire`（`--ttl` 缺省 = `write-lock.js:42` 的 1h）的锁，
 * 文案写「≤10min」会让执行者等错时间（R3b §4.3 实测：到期 1h vs 文案 ≤10min）。
 * `expiresAt` 缺失/非法 ⇒ 回落到「上限」口径（只能承诺不超过 TTL）。
 * @param {{file?:string, heldAs?:string, owner?:string, chainId?:string|null, ticketId?:string|null, expiresAt?:number|null}} conflict
 * @param {{ttlMs?:number, nowMs?:number}} [options]
 * @returns {string}
 */
export function writeLockConflictReason(conflict, options = {}) {
  const row = conflict !== null && typeof conflict === 'object' ? conflict : {}
  const file = asText(row.heldAs).trim() || asText(row.file).trim() || '?'
  const owner = asText(row.owner).trim() || '（未登记 owner）'
  const chain = asText(row.chainId).trim()
  const ticket = asText(row.ticketId).trim()
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : AUTO_LOCK_TTL_MS
  const nowMs = Number.isFinite(Number(options.nowMs)) ? Number(options.nowMs) : Date.now()
  const expiresAt = Number(row.expiresAt)
  const hasExpiry = Number.isFinite(expiresAt) && expiresAt > 0
  // 剩余时间 = 到期时刻 - 现在（⛔ 用常量冒充；向上取整 ⇒「≤Nmin」永远不小于真实等待）。
  // 已过期/到期在即 ⇒ 下限 1min（⛔ 写 ≤0min）；**无**到期时刻才回落「上限」口径。
  const remainMin = hasExpiry ? Math.max(1, Math.ceil((expiresAt - nowMs) / 60000)) : null
  const ttlMin = Math.max(1, Math.round(ttlMs / 60000))
  const parts = [`holder=${owner}`]
  const holderMeta = []
  if (chain !== '') holderMeta.push(`chain=${chain}`)
  if (ticket !== '') holderMeta.push(`ticket=${ticket}`)
  parts.push(`（${holderMeta.length === 0 ? 'chain=- / ticket=-' : holderMeta.join(' / ')}）`)
  parts.push(`expiresAt=${localTimeText(row.expiresAt)}`)
  parts.push(`自救：①等该锁过期（${remainMin !== null ? `≤${remainMin}min` : `上限 ≤${ttlMin}min`}）②报总管协调或让 holder release ③⛔不硬抢、⛔不改锁文件`)
  return `${WRITE_LOCK_GUARD_REASON_PREFIX}｜${file}｜${parts.join('｜')}`
}

/**
 * 解析写入工具的入口描述（`write`/`edit`；其它工具/空目标 ⇒ `null`）。
 *
 * **单一实现**：执行者面（`createWriteLockGuardCheck`）与总管/秘书面共用工厂（`createRevertCaptureCheck`）
 * 都经这里取「工具名 + 目标路径」，⛔ 各写一份「哪些工具/哪些参数算写」的判据。
 * @param {object} exec 宿主 `tools.guard` 入参（`{name, arguments}`）
 * @returns {{toolName:string, rawPath:string}|null}
 */
export function revertWriteTargetOf(exec) {
  try {
    const toolName = asText(exec?.name)
    if (!WRITE_LOCK_GUARD_TOOLS.includes(toolName)) return null
    const args = exec?.arguments
    if (args === null || typeof args !== 'object') return null
    const rawPath = targetPathOf(args)
    if (rawPath === '') return null
    return { toolName, rawPath }
  } catch {
    return null
  }
}

/**
 * **写前捕获检查（C4 · 总管面 / 秘书·lead 面共用工厂）**。
 *
 * 为什么需要它（B3 S10/H-07「表测试 ≠ 挂载测试」）：捕获判据只有一份（`revert-target.js#isRevertTarget`，
 * 经 `captureRevertPreSync` 调用），但判据唯一 ≠ 三面都装上 —— 执行者面走 `createWriteLockGuardCheck`，
 * 总管面（`decorate.js#decorateManagerSession`）与秘书/lead 面（`session-face.js#installSessionFace`）
 * 需要同一工厂：⛔ 各面内联第二份判据 / 第二套取工作区逻辑。
 *
 * 语义（硬）：
 * - **只捕获、永不拒绝**：`undefined` 是唯一返回值（guards 链上不新增拒绝路径）⇒ fail-open 逐字不变；
 * - **无票号不落盘**：绑定票号空 ⇒ `revertUnitOf` 返回 `bad-input` ⇒ 只 trace + 计数（⛔ 拿会话名当票号）；
 * - **面标签**（`faceLabel`，如 `manager@<sessionId>`）：只进 trace 与 `captureStats()` 观测，
 *   ⛔ 进索引、⛔ 参与判据；
 * - `dispose` 幂等（撤销后 guard 变成空操作，已落盘索引不受影响）。
 *
 * @param {object} [options]
 * @param {object|(()=>any)|null} [options.binding] 捕获绑定（对象=固定；函数=每次现取）
 * @param {string} [options.faceLabel] 面标签（诊断用）
 * @param {()=>number} [options.now] 时钟（测试用）
 * @param {(line:string)=>void} [options.trace] trace 写入
 * @returns {{guard:(exec:any)=>(string|undefined), dispose:()=>void, faceLabel:string, calls:()=>number}}
 */
export function createRevertCaptureCheck(options = {}) {
  const o = isPlainObject(options) ? options : {}
  const binding = typeof o.binding === 'function' || isPlainObject(o.binding) ? o.binding : null
  const faceLabel = asText(o.faceLabel).trim()
  const nowFn = typeof o.now === 'function' ? o.now : () => Date.now()
  const traceFn = typeof o.trace === 'function' ? o.trace : null
  let calls = 0
  let disposed = false
  const guard = (exec) => {
    if (disposed) return undefined
    try {
      // 入口判据由 `captureRevertPreSync` 内部（`revertWriteTargetOf` 同一实现）负责：
      // 这里只把 exec 的目标路径交给它，⛔ 不复制第二份「哪些工具/哪些参数」判据。
      const target = revertWriteTargetOf(exec)
      if (target === null) return undefined
      calls += 1
      const result = captureRevertPreSync({ binding, rawPath: target.rawPath, now: nowFn, trace: traceFn })
      // 观测：面标签只进 trace（⛔ 进索引/⛔ 参与判据）
      if (traceFn !== null) {
        try {
          traceFn(`revert capture ${faceLabel || 'face'} tool=${target.toolName} code=${asText(result?.code)} ring=${asText(result?.ringKey) || '-'}`)
        } catch { /* 诊断不得影响放行 */ }
      }
      return undefined
    } catch (error) {
      if (traceFn !== null) {
        try { traceFn(`revert capture ${faceLabel || 'face'} fail-open（${error instanceof Error ? error.message : String(error)}）`) } catch { /* 诊断不得影响放行 */ }
      }
      return undefined
    }
  }
  return {
    guard,
    faceLabel,
    calls: () => calls,
    dispose: () => { disposed = true },
  }
}


/**
 * 创建执行者面写锁 guard check（**同步、永不抛**；返回拒绝文案字符串 = 拒，undefined = 放行）。
 *
 * 判据（设计稿 §3.3）：
 * ```
 * 非 write/edit ⇒ 放行；无目标路径/非产品文件 ⇒ 放行；无票号/无工作区 ⇒ 放行 + trace；
 * acquire(owner='worker-<票号>', files=[目标]) ⇒ ok 放行；
 * code !== CONFLICT ⇒ 放行 + trace（锁损坏/写不成都不许卡开发）；
 * 冲突里全部是「自己人」（自己锁的另一种写法）⇒ 放行；否则拒绝（只报第一个外部冲突）。
 * ```
 *
 * 票号**每次调用现取**：`ticketIdOf()`（函数）优先 ⇒ 取到非空即用；否则回落到构造时的 `ticketId`。
 * 这样 bind 时机（装饰先于票号落定 / 幂等再装饰）都不会把有票会话误判成「无票」。
 *
 * @param {object} [options]
 * @param {((agent:any)=>string|null)|undefined} [options.workspaceOf] 工作区解析（缺省 ⇒ 一律放行）
 * @param {(()=>string|null)|string|null} [options.ticketId] 票号（字面量）或现取函数
 * @param {string|null} [options.chainId] 链号（只进 holder 元数据 + 文案；C3 亦作捕获绑定的链号）
 * @param {object|null} [options.chain] 链对象（**可选**；给了 ⇒ 捕获用权威环号 `ringIndexOfTicketOf`，
 *   不给 ⇒ 捕获按「票单元」`ticket:<票号>` 落盘 —— 本文件 ⛔ 读账本，链对象由装配期注入）
 * @param {string|null} [options.sessionId] 会话 id（只进捕获绑定元数据/诊断）
 * @param {object|(()=>any)|null} [options.revertBinding] C3 捕获绑定覆盖（对象或函数；缺省 ⇒ 由上面的
 *   `workspaceOf`/`ticketId`/`chainId`/`chain` 现派生）—— 测试与非 `write` 落地面注入用
 * @param {object|null} [options.revertFs] C3 捕获文件面注入（`statSync`/`readFileSync`/`writeBlobSync`；测试用）
 * @param {string|object|null} [options.agent] 该会话的 agent（`workspaceOf` 的入参）
 * @param {number} [options.ttlMs] 覆盖 TTL（测试用；产品路径用 `AUTO_LOCK_TTL_MS`）
 * @param {()=>number} [options.now] 时钟（测试用；也用于 G3「剩余时间」文案的 now 基准）
 * @param {(line:string)=>void} [options.trace] trace 写入（缺省不记）
 * @param {object} [options.lock] 注入的锁原语（测试/判别力用；缺省 = 真实 `write-lock.js`）
 * @returns {(exec:any) => string|undefined}
 */
export function createWriteLockGuardCheck(options = {}) {
  const o = options !== null && typeof options === 'object' ? options : {}
  const lock = o.lock !== null && typeof o.lock === 'object' ? o.lock : null
  const isTarget = typeof lock?.isLockTarget === 'function' ? lock.isLockTarget : isLockTarget
  const doAcquire = typeof lock?.acquire === 'function' ? lock.acquire : acquire
  const keyOf = typeof lock?.pathKeyOf === 'function' ? lock.pathKeyOf : pathKeyOf
  const codes = lock?.WRITE_LOCK_CODES !== null && typeof lock?.WRITE_LOCK_CODES === 'object' ? lock.WRITE_LOCK_CODES : WRITE_LOCK_CODES
  const nowFn = typeof o.now === 'function' ? o.now : () => Date.now()
  const traceFn = typeof o.trace === 'function' ? o.trace : null
  const ttlMs = Number.isFinite(Number(o.ttlMs)) && Number(o.ttlMs) > 0 ? Math.floor(Number(o.ttlMs)) : AUTO_LOCK_TTL_MS
  /** 票号解析：现取函数优先；异常/空 ⇒ 回落构造时的字面量（⛔ 回退会话名）。 */
  const ticketIdOf = () => {
    if (typeof o.ticketId === 'function') {
      try {
        const live = asText(o.ticketId()).trim()
        if (live !== '') return live
      } catch {
        /* 读取失败 ⇒ 用构造时字面量 */
      }
    }
    return asText(typeof o.ticketId === 'string' ? o.ticketId : '').trim()
  }
  /** 工作区解析（同步、永不抛；读不到 ⇒ ''）。C3 捕获与写锁共用同一解析（⛔ 两套）。 */
  const safeWorkspaceOf = () => {
    try {
      return typeof o.workspaceOf === 'function' ? asText(o.workspaceOf(o.agent)).trim() : ''
    } catch {
      return ''
    }
  }

  const traceLine = (line) => {
    if (traceFn === null) return
    try {
      traceFn(line)
    } catch {
      /* 诊断永不打断门禁 */
    }
  }

  return (exec) => {
    try {
      const toolName = asText(exec?.name)
      if (!WRITE_LOCK_GUARD_TOOLS.includes(toolName)) return undefined
      const args = exec?.arguments
      if (args === null || typeof args !== 'object') return undefined
      const rawPath = targetPathOf(args)
      if (rawPath === '') return undefined
      // C3 写时捕获触发面 = **回退面** `isRevertTarget`（后缀无关，秘书裁定）；⛔ 再挂写锁后缀 `isTarget`：
      // 两判据**解耦**——写锁只对 `isTarget` 命中的文件 acquire，捕获对回退面内任何文件都做（`.gd`/`.tscn`/
      // `.html`/`.css`/`.txt`/`.csv` 一样可退）。捕获**最早**做（pre 必须严格早于本次写）且**永不阻断**
      // （失败放行 + 降级标记，V1 裁定）。回退面外的路径（`.superagent/**`、`_tmp/**`、工作区外）由
      // `captureRevertPreSync` 内判据直接 skipped ⇒ 守卫面**零副作用**（除多一次纯内存路径判定）。
      // C3 写时捕获（**独立于写锁判据** `isTarget`：回退面后缀无关，见 `revert-target.js#isRevertTarget`）。
      // 捕获最早做：pre 内容必须严格早于本次写；且它**永不阻断**（失败放行 + 降级标记，V1 裁定）。
      // ⚠ 顺序契约：**先判写锁目标** `isTarget`（上面已判）⇒ 只对「要走写锁的写」捕获，非目标路径
      //   （`.superagent/**`、`_tmp/**` 等）在守卫面**零副作用**（既有 `guard.js` 后台禁令/写锁语义逐字不变）。
      //   因此回退面**比写锁目标面窄**：只在 `isLockTarget` 命中的文件上捕获（后缀无关，仍在
      //   `captureRevertPreSync` 内用 `isRevertTarget` 复核；两判据**不共享**，⛔ 一处改动另一处跟着变）。
      let capture = null
      try {
        capture = captureRevertPreSync({
          binding: typeof o.revertBinding === 'function' || (o.revertBinding !== null && typeof o.revertBinding === 'object')
            ? o.revertBinding
            : () => ({ workspace: safeWorkspaceOf(), ticketId: ticketIdOf(), chainId: asText(o.chainId).trim(), chain: isPlainObject(o.chain) ? o.chain : null, sessionId: asText(o.sessionId) }),
          rawPath,
          now: nowFn,
          trace: traceFn,
          revertFs: isPlainObject(o.revertFs) ? o.revertFs : null,
        })
      } catch {
        capture = null // captureRevertPreSync 自身已兜底；这里双保险（⛔ 捕获问题挡写）
      }
      const ticketId = ticketIdOf()
      if (ticketId === '') {
        traceLine(`write-lock guard skip: no ticketId (tool=${toolName} file=${rawPath})`)
        return undefined
      }
      const workspace = safeWorkspaceOf()
      if (workspace === '') {
        traceLine(`write-lock guard skip: no workspace (tool=${toolName} ticket=${ticketId})`)
        return undefined
      }
      // 写锁目标面**独立**判定（在捕获之后、acquire 之前）：非写锁目标 ⇒ 不建锁/不拒（既有写锁语义逐字不变），
      // 但**不影响**上面的捕获（回退面后缀无关）。
      if (isTarget(rawPath) !== true) return undefined
      const owner = `worker-${ticketId}`
      let result
      try {
        result = doAcquire(workspace, {
          files: [rawPath],
          owner,
          ticketId,
          ...(asText(o.chainId).trim() === '' ? {} : { chainId: asText(o.chainId).trim() }),
          note: AUTO_LOCK_NOTE,
          ttlMs,
        }, { nowMs: nowFn() })
      } catch (error) {
        // fail-open：锁原语自身抛错绝不挡写（授权边界：不得卡死正常开发）。
        traceLine(`write-lock guard acquire failed (fail-open) ticket=${ticketId} file=${rawPath}: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
      if (result?.ok === true) {
        if (Array.isArray(result.pruned) && result.pruned.length > 0) {
          traceLine(`write-lock guard pruned expired holders=${result.pruned.length} ticket=${ticketId}`)
        }
        return undefined
      }
      if (result?.code !== codes.CONFLICT) {
        // 坏锁/读失败/写失败 ⇒ 放行 + trace（⛔ 一条坏锁卡死全开发）。
        traceLine(`write-lock guard fail-open code=${asText(result?.code)} ticket=${ticketId} file=${rawPath} msg=${asText(result?.message).slice(0, 200)}`)
        return undefined
      }
      // 与闸 2 完全同口径的「自己人」键集（`audit-pure.js:721-724`）。
      const selfKeys = new Set([keyOf(ticketId), keyOf(`worker-${ticketId}`)])
      const conflicts = Array.isArray(result.conflicts) ? result.conflicts.filter((row) => row !== null && typeof row === 'object') : []
      const foreign = conflicts.filter((row) => !selfKeys.has(keyOf(asText(row.owner).trim())))
      if (foreign.length === 0) {
        traceLine(`write-lock guard conflict only with self-owner ticket=${ticketId} file=${rawPath}（等其 TTL 或由自己 release）`)
        return undefined
      }
      const first = foreign[0]
      // 被拒 ⇒ 这次写**不会发生** ⇒ 本次捕获 rollback（⛔ 给没发生过的写留 pre；顺序 + 撤销均在写之前完成，
      // 内容必然仍是其原值，撤销安全）。`mark`（capture-failed）保留为如实诊断，不撤销。
      if (capture !== null && typeof capture.rollback === 'function') {
        try {
          capture.rollback()
        } catch {
          traceLine(`revert capture rollback failed（被拒写，索引残留无害）file=${rawPath}`)
        }
      }
      traceLine(`write-lock guard rejected ticket=${ticketId} file=${rawPath} holder=${asText(first.owner)} expiresAt=${first.expiresAt ?? '-'}`)
      return writeLockConflictReason(first, { ttlMs, nowMs: nowFn() })
    } catch (error) {
      // 门禁内部错误按「放行」处理（与 `guard.js:403` 的 fail-open 口径一致；⛔ 因守卫自身问题挡调用）。
      traceLine(`write-lock guard internal error (fail-open): ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }
}
