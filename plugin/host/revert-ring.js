// 来源：[AI生成]
/**
 * revert-ring.js — **C5 环边界与收口**（链 C-20261204-161 环 5/9）：
 * 开环定锚 / 环收口闭合（写 `post`）/ reject-stop 写 `postKind` / 同环并发保护 / 崩溃后惰性收口。
 *
 * 契约来源：
 * - `docs/开批方案-2026-12-04-一环一回退点.md` §3.1「环收口」＋ §3.0 ①（state 零改动）；
 * - `_tmp/review-b3/B3-比对与修订清单.md` **H-13**（逐字）：「**收口不得阻断链推进**：环收口写盘（落 `post` /
 *   闭合索引）**不参与** `flow.advance → chain.advanceChain` 同步事务；写盘失败只 trace + `list` 标
 *   `ring-close-pending`，`advanceChain` 返回值不变（现有 `not-current-ticket` 硬失败语义不动）。
 *   **`post` 冻结规则**：只在 **approve** 时冻结；`reject` / `stop` 写 `postKind: 'rejected'|'stopped'` 且
 *   **不提供**「退到本环做完」；崩溃后**惰性收口**在链下一次动作或 `list` 读取时执行并写审计行。」
 * - 用户口径「只做本环」：⛔ 不碰 cursor、⛔ 读写 `state.json`、⛔ 写 `events.jsonl`（审计走
 *   `<工作区>/.superagent/revert/journal/journal.jsonl`，该路径在排除面内 ⇒ 永不进回退面）。
 *
 * **定锚口径（只判定不落盘）（用户口径「只做本环」）**：本轮「环开始定锚」= **只判定 + 返回 ringKey + 写 trace**（读盘判定链），
 *   ⛔ 预建单元目录 / ⛔ 写 `meta.json`（列目录是 IO，⛔ 放进 `advanceChain` 的同步事务旁路）。
 *
 * **四个钩子（唯一落点，避免「收口逻辑第二份实现」）**：
 * | 钩子 | 触发点 | 语义 |
 * |---|---|---|
 * | `closeRevertRing(input)` | `flow-core` ①approve（**advance 事务之外**，且提前于 advance）/ ②reject / ③stop | 冻结 `post`（仅 approve）/ 写 `postKind` / 落 journal |
 * | `anchorRevertRingSync(input)` | **链下一次动作**：`advanceChain` 头与 `stopChain` 尾（**同步、永不抛**） | 「环开始定锚」＋崩溃后**惰性收口**（上一环/本次被停的环） |
 * | `settlePendingRevertRings(input)` | `listRevertRings`（**读时惰性收口**；返回本次收掉的单元） | 同上，但会写出 `ring-close-pending` 标记 → 供 `list` 展示 |
 * | `listRevertRings(input)` | `tools/rollback.mjs list`（C6 接线） | 只读清单：`pre`/`post` 是否可退、`ring-close-pending` |
 *
 * **不阻断链推进（硬）**：所有钩子都是 `try/catch` + 结构化结果；任何 IO 失败只 trace + 标
 * `closePending`（`list` 可见），**绝不抛给** `advanceChain` / `decideReview` / 工单 stop 结果。
 *
 * **同环并发保护（两层）**：
 * 1. **写锁 + 既有守卫**：执行者 `write`/`edit` 走 `write-lock-guard`（按**文件**互斥）—— 本模块不改其语义；
 * 2. **unit 级互斥**：`units/<ringKey>/index.json` 的 `captureLock`（`revert-target.js#claimCaptureLockOf`）——
 *    写时捕获会采用/续期；收口方是「同一把锁的接管者」：环锁由**别人新鲜持有** ⇒ 本次收口退避（不抢），
 *    由下一次动作重试（惰性）；写者崩溃 ⇒ TTL 过期后接管。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  applyRevertEntry,
  claimCaptureLockOf,
  emptyRevertIndex,
  isCaptureLockFresh,
  isRevertUnitClosed,
  closedRevertIndex,
  isRevertTarget,
  listRevertUnitKeys,
  readRevertIndex,
  REVERT_CAPTURE_LOCK_TTL_MS,
  REVERT_CODES,
  REVERT_POST_KINDS,
  revertBlobPathOf,
  revertBlobWriteOf,
  revertJournalPathOf,
  revertPathKeyOf,
  revertUnitOf,
  sha256OfBuffer,
  writeRevertIndex,
} from './revert-target.js'

const asText = (value) => (typeof value === 'string' ? value : '')
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 收口结果码（字符串码；⛔ 事件 kind / ⛔ 门禁码）。 */
export const REVERT_RING_CODES = Object.freeze({
  CLOSED: 'ring-closed',
  /** 该环没有回退单元（本环没写过任何可捕获文件）⇒ 无需收口。 */
  NO_UNIT: 'no-unit',
  ALREADY: 'already-closed',
  /** 收口时环锁被别人新鲜持锁 ⇒ 本次退避（不抢；下一次动作重试）。 */
  LOCK_FOREIGN: 'lock-foreign',
  /** 写盘失败 ⇒ `closePending:true`（`list` 标 `ring-close-pending`）；⛔ 不外抛。 */
  PENDING: 'ring-close-pending',
  BAD_INPUT: 'bad-input',
  /** 惰性收口：上一环没有对应票（无法判定终态）⇒ 不动。 */
  SKIPPED: 'skipped',
})

/** 收口原因（`index.closeReason`；稳定字符串，供 `list`/审计行）。 */
export const REVERT_CLOSE_REASONS = Object.freeze({
  APPROVED: 'approved',
  REJECTED: 'rejected',
  REJECTED_OVER_LIMIT: 'rejected-over-limit',
  TICKET_STOPPED: 'ticket-stopped',
  CHAIN_STOPPED: 'chain-stopped',
  RETRIED: 'retried',
  CRASHED_LAZY: 'crashed-lazy',
})

/** 票状态宽松读取（账本对象可以是 `state.tickets[id].status`；缺失 ⇒ `''`）。 */
function ticketStatusOf(row) {
  if (!isObject(row)) return ''
  const raw = asText(row.status)
  return raw !== '' ? raw : (asText(row.ticketStatus) !== '' ? asText(row.ticketStatus) : '')
}

/** 工作区 + 相对路径（`/` 分隔）⇒ 平台绝对路径（⛔ 读盘）。 */
function joinResolved(workspace, relPath) {
  const base = asText(workspace).trim().replace(/[\\/]+$/, '')
  const rel = asText(relPath).replace(/[\\/]+/g, process.platform === 'win32' ? '\\' : '/')
  return `${base}${process.platform === 'win32' ? '\\' : '/'}${rel}`
}

/**
 * 写一条收口审计行（`<revert>/journal/journal.jsonl`；**best-effort、⛔ 抛**）。
 * ⚠ 该路径在排除面内（`.superagent/**` 段 + 末段命中排除表 `journal` 行）⇒ 审计写入永不进回退面。
 * @param {string} workspace
 * @param {object} row
 * @returns {boolean} 是否写入成功
 */
export function appendRevertJournalRow(workspace, row) {
  const path = revertJournalPathOf(workspace)
  if (path === '') return false
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${JSON.stringify(isObject(row) ? row : {})}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 读回退 journal 行（只读；缺失/坏行 ⇒ 跳过；永不抛）。 */
export function readRevertJournalRows(workspace, options = {}) {
  const path = revertJournalPathOf(workspace)
  if (path === '') return []
  let raw
  try {
    if (!existsSync(path)) return []
    raw = readFileSync(path, 'utf8')
  } catch {
    return []
  }
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 200
  const rows = []
  for (const line of String(raw).split(/\r?\n/)) {
    const text = line.trim()
    if (text === '') continue
    try {
      const parsed = JSON.parse(text)
      if (isObject(parsed)) rows.push(parsed)
    } catch {
      /* 坏行跳过（人工编辑/半写尾部） */
    }
  }
  return rows.slice(-limit)
}

/**
 * 写盘（**可注入**失败）：缺省走产品实现；测试注入 `writeIndex` 抛错来验证「收口失败不阻断」。
 * @param {{writeIndex?:Function, writeFile?:Function}} [fs]
 */
function writerOf(fs = {}) {
  const injected = isObject(fs) ? fs : {}
  return {
    writeIndex: typeof injected.writeIndex === 'function' ? injected.writeIndex : writeRevertIndex,
    writeFile: typeof injected.writeFile === 'function' ? injected.writeFile : revertBlobWriteOf,
  }
}

/**
 * **收口一个回退单元**（环收口闭合）。
 *
 * 语义（B3 H-13）：
 * - `kind:'approved'` ⇒ **冻结 `post`**：只对索引里**已登记 pre** 的 `entries` 读现盘算 sha（每文件 ≤1 次读 +
 *   1 次 blob 写；>1MB 只记 `skipped:too-large`，不落 blob）⇒ `status:'closed'`；
 * - `kind:'rejected'|'stopped'|'crashed'` ⇒ `status:'closed-no-post'` + `postKind`，**不写 `post`**
 *   （⇒ 不提供「退到本环做完」）；
 * - 单元不存在 / 已收口 ⇒ 幂等返回（⛔ 重复写盘、⛔ 重复审计行）；
 * - 别人**新鲜**持环锁 ⇒ `LOCK_FOREIGN` 退避（⛔ 抢；由下一次动作重试）；
 * - 任何异常 ⇒ `PENDING` + `closePending:true`（尽力标记），**永不抛**。
 *
 * ⚠ **不参与** `advanceChain` 同步事务：本函数是 `async`，调用方在 advance 事务**之外**调用（见 `revert-ring` 的
 *   `closeRevertRing` 调用点注释）；写盘失败时 `advanceChain` 的返回值**逐字不变**。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {string} input.ringKey 回退单元键（`chain.<id>.ring.<n>` / `ticket.<id>`）
 * @param {'approved'|'rejected'|'stopped'|'crashed'} input.kind
 * @param {string} [input.reason] `closeReason`（缺省 = kind）
 * @param {string} [input.at] ISO（测试注入固定时间）
 * @param {number} [input.now] 毫秒时钟（环锁判活/续期）
 * @param {boolean} [input.force] 跳过「环锁被别人新鲜持有」的退避（⛔ 产品路径不传）
 * @param {string} [input.ticketId] 审计行票号（缺省取索引）
 * @param {string} [input.chainId]
 * @param {(line:string)=>void} [input.trace]
 * @param {{writeIndex?:Function, writeFile?:Function}} [input.fs] 测试注入
 * @returns {Promise<{ok:boolean, code:string, ringKey:string, postKind?:string|null, frozen?:boolean,
 *   postCount?:number, skippedTooLarge?:number, pending?:boolean, message?:string, ms?:number}>}
 */
export async function closeRevertUnit(input = {}) {
  const startedAtNs = process.hrtime.bigint()
  const i = isObject(input) ? input : {}
  const traceFn = typeof i.trace === 'function' ? i.trace : null
  const traceLine = (line) => {
    if (traceFn === null) return
    try { traceFn(line) } catch { /* 诊断不得影响调用方 */ }
  }
  const done = (out) => ({
    ...out,
    ms: Math.round(Number(process.hrtime.bigint() - startedAtNs) / 1e3) / 1000,
  })
  const workspace = asText(i.workspace).trim()
  const ringKey = asText(i.ringKey).trim()
  if (workspace === '' || ringKey === '') {
    return done({ ok: false, code: REVERT_RING_CODES.BAD_INPUT, ringKey, message: 'closeRevertUnit: workspace/ringKey 必填' })
  }
  const kind = asText(i.kind).trim()
  if (!Object.values(REVERT_POST_KINDS).includes(kind)) {
    return done({ ok: false, code: REVERT_RING_CODES.BAD_INPUT, ringKey, message: `closeRevertUnit: kind 非法（${JSON.stringify(kind)}）` })
  }
  const nowMs = Number.isFinite(Number(i.now)) ? Number(i.now) : Date.now()
  const at = asText(i.at).trim() === '' ? new Date(nowMs).toISOString() : asText(i.at).trim()
  const writer = writerOf(i.fs)
  const read = readRevertIndex(workspace, ringKey)
  if (read.ok !== true) {
    // 索引不可解析 ⇒ 不改写它（会吞掉别处登记）；只标降级
    traceLine(`revert ring close: index unreadable ring=${ringKey}（${asText(read.message)}）`)
    return done({ ok: false, code: REVERT_RING_CODES.PENDING, ringKey, pending: true, message: asText(read.message) })
  }
  if (read.exists !== true) {
    // 本环没有任何可捕获文件 ⇒ 无回退点可收（⛔ 造空单元）
    return done({ ok: true, code: REVERT_RING_CODES.NO_UNIT, ringKey, frozen: false, postCount: 0 })
  }
  const base = read.index
  if (isRevertUnitClosed(base) === true) {
    return done({ ok: true, code: REVERT_RING_CODES.ALREADY, ringKey, postKind: base.postKind ?? null, frozen: false, postCount: countPostOf(base) })
  }
  // 环锁：收口方接管「空/过期」锁；别人**新鲜**持锁 ⇒ 退避（⛔ 抢）
  // 环锁：写者离场后由收口方接管（B3 H-13「崩溃后惰性收口」），但**不抢活写者**：
  //  - 锁空/过期 ⇒ 直接接管（`held`）；
  //  - 锁被别人**新鲜**持有 ∧ 写者已到终局（approve/reject 的票已终态）⇒ 接管（交卷后 ⛔ 再来新写）；
  //  - 锁被别人新鲜持有 ∧ 写者仍在飞（stop）⇒ **退避**，由下一次动作重试（⛔ 打断在飞写）。
  // 写者是否已交卷（票已到终局）：approve/reject 收口由调用方显式给（未给 ⇒ **按已交卷**：approve/reject 本身就是
  // 对已交卷报告的裁决，票此刻必然终态）；惰性收口恒为 true；只有**在飞 stop** 才会被调用方显式给 `false`。
  const writerDone = i.writerDone !== false
  const lockClaim = claimCaptureLockOf(base, {
    holder: `close:${kind}`,
    ticketId: asText(i.ticketId) || asText(base.ticketId),
    chainId: i.chainId ?? base.chainId ?? null,
    now: nowMs,
    ttlMs: REVERT_CAPTURE_LOCK_TTL_MS,
    // 写者已交卷 ⇒ 同一次调用接管新鲜环锁（⛔ 留到下一次动作再夺 → post 永冻不上的那条路）
    takeover: writerDone !== false,
  })
  const lockFree = lockClaim.code === 'held' || i.force === true
  // 写者已交卷（票到终局）⇒ 接管新鲜环锁；写者仍在飞 ⇒ 等锁过期或下一次动作重试（⛔ 打断在飞写）
  const lockTakeable = lockFree || writerDone === true
  if (lockTakeable !== true) {
    traceLine(`revert ring close: deferred ring=${ringKey} code=${lockClaim.code}（下一次动作重试）`)
    return done({ ok: false, code: lockClaim.code === 'ring-closed' ? REVERT_RING_CODES.ALREADY : REVERT_RING_CODES.LOCK_FOREIGN, ringKey, frozen: false, postCount: countPostOf(base) })
  }
  // 收口落盘用的索引：claimCaptureLockOf 在 held（空/过期/自己/takeover）时 next 已把 captureLock
  // 指向收口方（其它字段 = base 的浅拷贝）；force 跳过的退避路径拿到的 next 是 base 本身 ⇒ 这里补一把环锁。
  // entries 之外一律逐字沿用 base（与收口前逐字等价；旧实现用 next 直接落盘，装的是写者的锁）。
  const lockNext = isObject(lockClaim.next) && lockClaim.next !== base
    ? lockClaim.next
    : { ...base, captureLock: { holder: `close:${kind}`, ticketId: asText(i.ticketId) || asText(base.ticketId), chainId: i.chainId ?? base.chainId ?? null, at, expiresAt: nowMs + REVERT_CAPTURE_LOCK_TTL_MS } }
  let entries = { ...base, captureLock: { ...lockNext.captureLock } }
  let postCount = 0
  let skippedTooLarge = 0
  try {
    if (kind === REVERT_POST_KINDS.APPROVED) {
      const frozen = await frozenEntriesOf({ workspace, base, at, writer })
      entries = { ...base, entries: frozen.entries, skipped: frozen.skipped }
      postCount = frozen.postCount
      skippedTooLarge = frozen.skippedTooLarge
    }
    const closed = closedRevertIndex(entries, {
      kind,
      reason: asText(i.reason).trim() === '' ? kind : asText(i.reason).trim(),
      at,
      entries: entries.entries,
    })
    if (closed.ok !== true) {
      return done({ ok: false, code: REVERT_RING_CODES.PENDING, ringKey, pending: true, message: asText(closed.message) })
    }
    const written = await writer.writeIndex(workspace, ringKey, closed.index)
    if (written?.ok !== true) throw new Error(asText(written?.message) || 'writeRevertIndex failed')
    appendRevertJournalRow(workspace, {
      at,
      kind: 'ring/close',
      ringKey,
      chainId: closed.index.chainId ?? null,
      ring: closed.index.ring ?? null,
      ticketId: asText(i.ticketId) || closed.index.ticketId || '',
      postKind: kind,
      reason: closed.index.closeReason,
      status: closed.index.status,
      postCount,
      skippedTooLarge,
    })
    return done({ ok: true, code: REVERT_RING_CODES.CLOSED, ringKey, postKind: kind, frozen: kind === REVERT_POST_KINDS.APPROVED, postCount, skippedTooLarge })
  } catch (error) {
    // **写盘失败不阻断任何调用方**：只 trace + 尽力标 `ring-close-pending`（`list` 可见）
    const message = error instanceof Error ? error.message : String(error)
    traceLine(`revert ring close failed ring=${ringKey} kind=${kind}: ${message}（⛔ 不阻断链推进）`)
    let pendingMark = false
    try {
      const marked = {
        ...base,
        closePending: true,
        closePendingAt: at,
        closeReason: asText(i.reason).trim() === '' ? kind : asText(i.reason).trim(),
        postKind: postCount > 0 ? kind : (base.postKind ?? null),
      }
      // ⚠ 降级标记**必须绕过注入的失败面**（否则「注入写盘失败」这条路永远留不下 ring-close-pending）。
      const markedWrite = await (typeof i.fs?.writeMark === 'function' ? i.fs.writeMark(workspace, ringKey, marked) : writeRevertIndex(workspace, ringKey, marked))
      pendingMark = markedWrite?.ok === true
    } catch {
      /* 标记也写不成 ⇒ 只 trace（`list` 仍会按「未收口」显示） */
    }
    appendRevertJournalRow(workspace, {
      at,
      kind: 'ring/close-failed',
      ringKey,
      chainId: base.chainId ?? null,
      ring: base.ring ?? null,
      ticketId: asText(i.ticketId) || base.ticketId || '',
      postKind: kind,
      reason: asText(i.reason).trim() === '' ? kind : asText(i.reason).trim(),
      pending: true,
      message: message.slice(0, 300),
    })
    return done({ ok: false, code: REVERT_RING_CODES.PENDING, ringKey, pending: pendingMark, message })
  }
}

/** 索引里 `post` 已冻结的条目数（approve 收口后「能退到本环做完」的覆盖面）。 */
function countPostOf(index) {
  const entries = isObject(index?.entries) ? index.entries : {}
  let count = 0
  for (const row of Object.values(entries)) {
    if (isObject(row) && isObject(row.post)) count += 1
  }
  return count
}

/**
 * **approve 收口时冻结 post**：只处理索引里**已有 pre** 的条目。
 *
 * 为什么只处理有 pre 的：`post` 的用途是「本环做完时的内容」；没被本环写过的文件不会被登记，环外的外部改动
 * 也不属于本环 ⇒ 登记面 = 本环写过的文件（与「只扫要改的部分」同一口径）。
 *
 * >1MB ⇒ `skipped:too-large`（R6/H-15：只记 sha 不落 blob ⇒ 不可逐字节还原，如实标）。
 *
 * @returns {Promise<{entries:object, skipped:object[], postCount:number, skippedTooLarge:number}>}
 */
async function frozenEntriesOf({ workspace, base, at, writer }) {
  const entries = { ...(isObject(base.entries) ? base.entries : {}) }
  const skippedRows = Array.isArray(base.skipped) ? base.skipped.slice() : []
  let postCount = 0
  let skippedTooLarge = 0
  for (const [key, row] of Object.entries(entries)) {
    if (!isObject(row) || !isObject(row.pre)) continue
    const rel = asText(row.relPath) !== '' ? asText(row.relPath) : key
    const abs = joinResolved(workspace, rel)
    // 判据单一来源：非回退面（被排除/工作区外）⇒ 不写 post
    if (isRevertTarget(abs, { workspace }) !== true) continue
    let stat = null
    try {
      stat = statSync(abs)
    } catch {
      stat = null
    }
    const appliedRow = stat === null
      ? { existed: false, sha256: null, bytes: 0 }
      : (stat.isDirectory() === true
        ? null
        : { existed: true, sizeBytes: Number(stat.size) })
    if (appliedRow === null) continue
    if (appliedRow.existed === true && Number(appliedRow.sizeBytes) > 1024 * 1024) {
      // >1MB：只记 sha 不落 blob（R6）
      skippedTooLarge += 1
      skippedRows.push({ mark: 'skipped:too-large', relPath: rel, bytes: Number(appliedRow.sizeBytes), at, reason: 'too-large' })
      continue
    }
    let sha = null
    let bytes = 0
    if (appliedRow.existed === true) {
      const buffer = readFileSync(abs)
      sha = sha256OfBuffer(buffer)
      bytes = buffer.length
      // blob 1 份（内容寻址去重）；写失败 ⇒ 该条不写 post（如实：拿不到内容就不可还原）
      const blob = revertBlobPathOf(workspace, sha)
      if (blob === '') continue
      if (!existsSync(blob)) {
        const written = await writer.writeFile(blob, buffer)
        if (written?.ok !== true) continue
      }
    }
    const applied = applyRevertEntry({ ...base, entries }, { relPath: rel, phase: 'post', existed: appliedRow.existed === true, sha256: sha, bytes, at })
    if (applied.ok !== true) continue
    if (applied.applied === true) entries[key] = applied.index.entries[key]
  }
  for (const row of Object.values(entries)) {
    if (isObject(row) && isObject(row.post)) postCount += 1
  }
  return { entries, skipped: skippedRows.slice(-200), postCount, skippedTooLarge }
}

// ---------------------------------------------------------------------------
// 钩子：环边界判定（纯函数）+ 开环定锚 + 惰性收口 + approve/reject/stop 收口 + list
// ---------------------------------------------------------------------------

/**
 * **纯函数**：某环票在账本里的「环终局」判定（环边界语义的唯一来源）。
 *
 * | 票逻辑状态 | 环终局 | 收口 kind |
 * |---|---|---|
 * | `done`（审阅已冻结或默认口径） | approve 收口 | `approved`（**唯一**冻结 post 的路径） |
 * | `needs_you` + `review.state=rejected` + overLimit | 打回超限 | `rejected` |
 * | `stopped` / `abandoned` | 停票收口 | `stopped`（不提供 post） |
 * | 其它（running/queued/paused/needs_you…） | 未终局 | `''` |
 *
 * ⚠ 「重试/attempt」：`ticket_retry` 把已收口的环票重开为 queued ⇒ `ringKey` 不变；重跑期间的再写由
 *   `revert-capture-binding` 的「当前环票已收口 ⇒ 不接新 pre」兜住，环边界钩子只负责终局再收一次（幂等）。
 *
 * @param {object} liveTicket 账本票行
 * @param {{overLimit?:boolean}} [options]
 * @returns {{kind:'approved'|'rejected'|'stopped'|'', reason:string}}
 */
export function ringOutcomeOf(liveTicket, options = {}) {
  const row = isObject(liveTicket) ? liveTicket : {}
  const status = ticketStatusOf(row)
  const reviewState = asText(row?.review?.state)
  if (status === 'done') return { kind: REVERT_POST_KINDS.APPROVED, reason: REVERT_CLOSE_REASONS.APPROVED }
  // `abandoned` = 需求取消终局；`stopped` 为旧账本只读值（R2 起账本写 paused，paused 可 resume ⇒ 不在此收口）。
  if (status === 'abandoned' || status === 'stopped') return { kind: REVERT_POST_KINDS.STOPPED, reason: REVERT_CLOSE_REASONS.TICKET_STOPPED }
  if (status === 'needs_you' && reviewState === 'rejected' && isObject(options) && options.overLimit === true) {
    return { kind: REVERT_POST_KINDS.REJECTED, reason: REVERT_CLOSE_REASONS.REJECTED_OVER_LIMIT }
  }
  return { kind: '', reason: '' }
}

/** 单元键清单（同 `revert-target.js#listRevertUnitKeys`；薄包装便于测试）。 */
export function listRevertUnitKeysOf(workspace) {
  return listRevertUnitKeys(workspace)
}


/**
 * **开环定锚（同步、永不抛）**：链的当前环票 ⇒ 回退单元（权威环号）。
 *
 * 「定锚」= 把本环的回退单元键确定下来（`units/<ringKey>`）：**只判定 + 返回值 + trace**（定锚口径（只判定不落盘））。
 * 单元目录由**首次写**的写时捕获惰性创建（没写过文件就没有回退点，`list` 也不显示）。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {object} input.chain 链行（用 `id`/`ticketIds`/`cursor`）
 * @param {string} [input.ticketId] 缺省 = `chain.ticketIds[chain.cursor]`
 * @param {string} [input.at] 锚点时刻（缺省 now）
 * @param {(line:string)=>void} [input.trace]
 * @returns {{ok:true, anchored:boolean, ringKey:string, ticketId:string, chainId:string, anchor:string}|{ok:false, code:string, message:string}}
 */
export function anchorRevertRingSync(input = {}) {
  const i = isObject(input) ? input : {}
  const traceFn = typeof i.trace === 'function' ? i.trace : null
  try {
    const workspace = asText(i.workspace).trim()
    const chain = isObject(i.chain) ? i.chain : null
    if (workspace === '' || chain === null) {
      return { ok: false, code: REVERT_RING_CODES.BAD_INPUT, message: 'anchorRevertRingSync: workspace/chain 必填' }
    }
    const ids = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
    const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
    const ticketId = asText(i.ticketId).trim() !== '' ? asText(i.ticketId).trim() : asText(ids[cursor]).trim()
    const chainId = asText(chain.id)
    if (ticketId === '') return { ok: true, anchored: false, ringKey: '', ticketId: '', chainId, anchor: '' }
    const unit = revertUnitOf({ chain, ticketId })
    if (unit.ok !== true) {
      return { ok: false, code: asText(unit.code) || REVERT_RING_CODES.SKIPPED, message: asText(unit.message) }
    }
    const anchor = asText(i.at).trim() === '' ? new Date().toISOString() : asText(i.at).trim()
    return { ok: true, anchored: true, ringKey: unit.ringKey, ticketId, chainId, anchor }
  } catch (error) {
    if (traceFn !== null) {
      try { traceFn('revert ring anchor failed（fail-soft）: ' + (error instanceof Error ? error.message : String(error))) } catch { /* 诊断不得影响调用方 */ }
    }
    return { ok: false, code: 'anchor-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * **惰性收口（读时）**：把「已终局但仍 open」的回退单元收掉（崩溃后遗留）。
 *
 * 触发面（B3 H-13）：`listRevertRings`（读时）＋ 链下一次动作（`advanceChain` 头；async、事务外）。
 * 判据：单元 `status==='open'` ∧ 账本该单元票**已终局** ⇒ 按 `ringOutcomeOf` 收口。
 * ⛔ 不动「仍 open 且票未终局」的单元（执行者可能还在写）；⛔ 抢别人新鲜环锁（`closeRevertUnit` 自己退避）。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {object|((ticketId:string)=>object|undefined)} [input.ticketOf] 票行查询
 * @param {number} [input.now]
 * @param {string} [input.at]
 * @param {(line:string)=>void} [input.trace]
 * @param {{writeIndex?:Function, writeFile?:Function}} [input.fs]
 * @returns {Promise<object[]>} 收口结果数组
 */
export async function settlePendingRevertRings(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = asText(i.workspace).trim()
  if (workspace === '') return []
  const keys = listRevertUnitKeysOf(workspace)
  if (keys.length === 0) return []
  const ticketRowOf = (ticketId) => {
    try {
      if (typeof i.ticketOf === 'function') return i.ticketOf(ticketId)
      if (isObject(i.ticketOf)) return i.ticketOf[ticketId]
      return undefined
    } catch {
      return undefined
    }
  }
  const tasks = []
  for (const ringKey of keys) {
    const read = readRevertIndex(workspace, ringKey)
    if (read.ok !== true || read.exists !== true) continue
    const index = read.index
    if (isRevertUnitClosed(index) === true) continue
    const ticketId = asText(index.ticketId).trim()
    if (ticketId === '') continue
    const outcome = ringOutcomeOf(ticketRowOf(ticketId))
    if (outcome.kind === '') continue
    tasks.push(closeRevertUnit({
      workspace,
      ringKey,
      kind: outcome.kind,
      reason: asText(outcome.reason) === '' ? REVERT_CLOSE_REASONS.CRASHED_LAZY : outcome.reason,
      ticketId,
      chainId: index.chainId ?? null,
      // 票已到终局（ringOutcomeOf 已判）⇒ 写者交卷：允许接管新鲜环锁
      writerDone: true,
      now: i.now,
      at: i.at,
      trace: i.trace,
      fs: i.fs,
    }))
  }
  return Promise.all(tasks)
}

/**
 * **approve / reject / stop 的收口入口**（async、永不抛；⛔ 参与 `advanceChain` 同步事务）。
 *
 * 三个调用点（见 `revert-ring-hooks.js` 接线）：
 * - `flow-core` approve ⇒ `kind:'approved'`（在 `await advance(...)` **之前**、事务外）；
 * - `flow-core` reject（含超限）⇒ `kind:'rejected'`（事务外）；
 * - 工单 stop 的 `ticketStopped` 钩子 ⇒ `kind:'stopped'`（事务外）。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {string} [input.ticketId] 票号（缺省 `input.ticket.id`）
 * @param {object} [input.ticket] 票行（取 id/chainId）
 * @param {object} [input.chain] 链行（给了 ⇒ 环单元；不给 ∧ 票无链号 ⇒ 票单元）
 * @param {'approved'|'rejected'|'stopped'|'crashed'} input.kind
 * @param {string} [input.reason]
 * @param {string} [input.at]
 * @param {number} [input.now]
 * @param {(line:string)=>void} [input.trace]
 * @param {{writeIndex?:Function, writeFile?:Function}} [input.fs]
 * @returns {Promise<{ok:boolean, code:string, ringKey?:string, pending?:boolean, message?:string}>}
 */
export async function closeRevertRing(input = {}) {
  const i = isObject(input) ? input : {}
  try {
    const workspace = asText(i.workspace).trim()
    const ticketRow = isObject(i.ticket) ? i.ticket : null
    const ticketId = asText(i.ticketId).trim() !== '' ? asText(i.ticketId).trim() : asText(ticketRow?.id).trim()
    if (workspace === '' || ticketId === '') {
      return { ok: false, code: REVERT_RING_CODES.BAD_INPUT, message: 'closeRevertRing: workspace/ticketId 必填' }
    }
    const chain = isObject(i.chain) ? i.chain : null
    const ticketChainId = asText(ticketRow?.chainId).trim()
    if (chain === null && ticketChainId !== '') {
      return { ok: false, code: REVERT_RING_CODES.SKIPPED, message: 'closeRevertRing: 票属于链但未给 chain 行（⛔ 猜环号）' }
    }
    // 票已 paused/stopped/abandoned ⇒ 写者已交卷（停票时执行者被停）；approve/reject 由调用方显式传 writerDone。
    // R2：ticket_stop 落 paused（含旧 stopped 只读值），同口径视为写者已交卷。
    const ticketStopped = ['paused', 'stopped', 'abandoned'].includes(asText(ticketRow?.status))
    const unit = revertUnitOf({ chain, ticketId })
    if (unit.ok !== true) {
      return { ok: false, code: asText(unit.code) || REVERT_RING_CODES.SKIPPED, message: asText(unit.message) }
    }
    const result = await closeRevertUnit({
      workspace,
      ringKey: unit.ringKey,
      kind: i.kind,
      reason: i.reason,
      ticketId,
      chainId: unit.chainId,
      at: i.at,
      now: i.now,
      trace: i.trace,
      fs: i.fs,
      writerDone: i.writerDone === true || ticketStopped,
    })
    return { ...result, unitKind: unit.kind }
  } catch (error) {
    return { ok: false, code: REVERT_RING_CODES.PENDING, pending: true, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * **list**：只读回退清单（含惰性收口）。
 *
 * 每单元一行：`ringKey/kind/ring/chainId/ticketId/status/postKind/closeReason/closePending/revertiblePre/
 * revertiblePost/canRollToRingDone/files/skippedTooLarge/captureFailed`。
 * `closePending:true` ⇒ 收口写盘失败过（`list` 标 `ring-close-pending`；⛔ 阻断推进，只是如实标记）。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {object|((ticketId:string)=>object|undefined)} [input.ticketOf] 惰性收口用的票行查询
 * @param {boolean} [input.settle] 是否先做惰性收口（缺省 true；`false` ⇒ 纯只读）
 * @param {(line:string)=>void} [input.trace]
 * @returns {Promise<{ok:boolean, workspace:string, units:object[], settled:object[], warning?:string}>}
 */
export async function listRevertRings(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = asText(i.workspace).trim()
  if (workspace === '') return { ok: false, workspace: '', units: [], settled: [], warning: 'workspace-required' }
  let settled = []
  if (i.settle !== false) {
    try {
      settled = await settlePendingRevertRings({ workspace, ticketOf: i.ticketOf, trace: i.trace, now: i.now, at: i.at })
    } catch {
      settled = []
    }
  }
  const units = []
  for (const ringKey of listRevertUnitKeysOf(workspace)) {
    const read = readRevertIndex(workspace, ringKey)
    if (read.ok !== true || read.exists !== true) continue
    const index = read.index
    const entries = isObject(index.entries) ? index.entries : {}
    const rows = Object.values(entries).filter((row) => isObject(row))
    const preCount = rows.filter((row) => isObject(row.pre)).length
    const postCount = rows.filter((row) => isObject(row.post)).length
    const closed = isRevertUnitClosed(index)
    const postKind = asText(index.postKind) === '' ? null : asText(index.postKind)
    units.push({
      ringKey,
      kind: asText(index.kind) || 'ring',
      chainId: index.chainId ?? null,
      ring: Number.isInteger(index.ring) ? index.ring : null,
      ticketId: asText(index.ticketId),
      status: asText(index.status) || 'open',
      closed,
      postKind,
      closeReason: index.closeReason ?? null,
      closePending: index.closePending === true,
      revertiblePre: preCount,
      revertiblePost: postCount,
      canRollToRingDone: closed === true && postKind === REVERT_POST_KINDS.APPROVED && postCount > 0,
      files: rows.map((row) => asText(row.relPath)).filter((rel) => rel !== ''),
      skippedTooLarge: (Array.isArray(index.skipped) ? index.skipped : []).length,
      captureFailed: (Array.isArray(index.captureFailed) ? index.captureFailed : []).length,
      startedAt: asText(index.startedAt),
      closedAt: index.closedAt ?? null,
    })
  }
  units.sort((a, b) => String(a.ringKey).localeCompare(String(b.ringKey)))
  return { ok: true, workspace, units, settled }
}

/**
 * **同步计划**（链下一次动作用）：列出「已终局但仍 open」的回退单元（⛔ 写盘、⛔ 抛）。
 *
 * 为什么要「计划」而不是直接收：\`advanceChain\` / \`stopChain\` 是**同步事务**（B3 H-13 禁止把收口写盘
 * 塞进事务内）⇒ 这里只做**纯内存判定**，真正的写盘由调用方在事务外 \`await closeRevertUnit(...)\` 完成。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {object|((ticketId:string)=>object|undefined)} [input.ticketOf]
 * @returns {Array<{ringKey:string, ticketId:string, kind:string, reason:string, chainId:string|null}>}
 */
export function pendingRevertRingsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = asText(i.workspace).trim()
  if (workspace === '') return []
  const ticketRowOf = (ticketId) => {
    try {
      if (typeof i.ticketOf === 'function') return i.ticketOf(ticketId)
      if (isObject(i.ticketOf)) return i.ticketOf[ticketId]
      return undefined
    } catch {
      return undefined
    }
  }
  const out = []
  for (const ringKey of listRevertUnitKeysOf(workspace)) {
    const read = readRevertIndex(workspace, ringKey)
    if (read.ok !== true || read.exists !== true) continue
    const index = read.index
    if (isRevertUnitClosed(index) === true) continue
    const ticketId = asText(index.ticketId).trim()
    if (ticketId === '') continue
    const outcome = ringOutcomeOf(ticketRowOf(ticketId))
    if (outcome.kind === '') continue
    out.push({
      ringKey,
      ticketId,
      kind: outcome.kind,
      reason: asText(outcome.reason) === '' ? REVERT_CLOSE_REASONS.CRASHED_LAZY : outcome.reason,
      chainId: index.chainId ?? null,
    })
  }
  return out
}
