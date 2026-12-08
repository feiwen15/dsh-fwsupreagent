/**
 * handover-card.js — A1 交接卡入口（启动注入一行；**只 stat + 有界行数**，⛔ 读全文）。
 *
 * 依据（授权文档 `内部文档` §A1，lead 裁定 Q1）：
 *  - 会话启动时复用既有 `onSessionStart` 注入面（`plugin/index.js#injectMemoryIndex`）**追加一行**：
 *    `交接卡：<relpath>（更新于 <mtime>，<n> 行）`；文件缺失 ⇒ `（缺失，建议重建）`；
 * 行数 >80 或 mtime 早于最近一次链活动（`state.chains[*].updatedAt` 最大者）⇒ `（可能过期，建议重建）`；
 *  - 边界：只 stat + 数行（分块 8KB、数到 81 个 `\n` 即停 ⇒ 大卡不被整读）；fail-soft（任何异常 ⇒ 不加行/不阻断）；
 *    ⛔ 不改 state/settings（readState 只读）。
 *
 * 行数口径（写死；测试锚）：
 *  - `\n` 数 + 末尾无换行时补 1（空文件 ⇒ 0 行）——正常卡（末尾换行）的计数与 `split('\n').length-1` 同值；
 *  - 数到 81 个 `\n` 即停：EOF 恰在 81st `\n` ⇒ 精确 81 行；其后仍有字节 ⇒ 显示 `81+`（>80 ⇒ 过期后缀）。
 *  - 行数 >80 ⇒ 过期后缀（授权文档「≤80 行」口径见 `口径/交接提示词.md` §1-4）。
 *
 * mtime 展示：ISO UTC 秒精度（`早期`；确定性，便于测试/审计）。
 * 「最近链活动」取数：`state.chains[*].updatedAt` 的**最大**值（无链/不可解析 ⇒ null ⇒ ⛔ 不误报过期）。
 *
 * 约束：零 `@deepseek-ai/*` import；读盘失败/异常永不抛（返回 null/skip）。
 */
import { open, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { readState } from './storage.js'
import { toMs } from './time.js'
// A4 单根整合：tmp 写点单源 = workspace-root#TMP_DIR（`.superagent/tmp`；本地 leaf、零业务依赖）。
import { TMP_DIR } from './workspace-root.js'

/** 交接卡相对路径（`口径/交接提示词.md` §3「生成与保存」：`.superagent/tmp/交接/当前.md` 覆盖式）。 */
export const HANDOVER_CARD_REL = `${TMP_DIR}/交接/当前.md`
/** 交接卡行数上限（授权文档 A1「行数 >80 ⇒ 可能过期」；`口径/交接提示词.md` §1-4「≤80 行」）。 */
export const HANDOVER_CARD_MAX_LINES = 80
/** 缺失后缀（逐个字稳定；测试/审计共用）。 */
export const HANDOVER_CARD_MISSING_SUFFIX = '（缺失，建议重建）'
/** 过期后缀（逐个字稳定；测试/审计共用）。 */
export const HANDOVER_CARD_STALE_SUFFIX = '（可能过期，建议重建）'

/** 分块读大小（8KB；`⛔ 读全文` ⇒ 只数换行且到上限即停）。 */
const LINE_COUNT_CHUNK = 8 * 1024
/** 行数计数停止阈值（上限 +1；到 81 即停并标记 capped/精确）。 */
const LINE_COUNT_STOP = HANDOVER_CARD_MAX_LINES + 1
/** 超上限时的行数展示文本（⛔ 不整读大卡 ⇒ 只能给下限；「81+ 行」明确不是精确值）。 */
const LINE_COUNT_CAPPED_TEXT = `${LINE_COUNT_STOP}+`

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/** mtime（ms）→ ISO UTC 秒精度（`早期`）。 */
function isoUtcSecondsOf(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/u, 'Z')
}

/**
 * state 最近一次链活动（`state.chains[*].updatedAt` 最大值，ms）。
 *
 * 纯函数、零 IO、永不抛：无链/无 updatedAt/不可解析 ⇒ `null`（调用方不得据此误报过期）。
 * @param {object} state `readState()` 结果（只读 `state.chains`）
 * @returns {number|null}
 */
export function latestChainActivityMsOf(state) {
  try {
    if (!isObject(state) || !isObject(state.chains)) return null
    let latest = null
    for (const chain of Object.values(state.chains)) {
      if (!isObject(chain)) continue
      const ms = toMs(chain.updatedAt)
      if (ms === undefined) continue
      if (latest === null || ms > latest) latest = ms
    }
    return latest
  } catch {
    return null
  }
}

/**
 * 交接卡入口行（**纯函数**：不读盘/不读 state；测试/审计直接喂数）。
 *
 * @param {{exists?:boolean, rel?:string, mtimeMs?:number|null, lineCount?:number|null,
 *   lineCountCapped?:boolean, latestChainActivityMs?:number|null}} [input]
 * @returns {string} 一行（无前导/尾随换行）
 */
export function buildHandoverCardLineOf(input = {}) {
  const i = isObject(input) ? input : {}
  const rel = textOf(i.rel) || HANDOVER_CARD_REL
  if (i.exists !== true) return `交接卡：${rel}${HANDOVER_CARD_MISSING_SUFFIX}`
  const mtimeMs = Number.isFinite(i.mtimeMs) ? Number(i.mtimeMs) : null
  const lineCount = Number.isInteger(i.lineCount) && i.lineCount >= 0 ? i.lineCount : null
  const capped = i.lineCountCapped === true
  const latestChainActivityMs = Number.isFinite(i.latestChainActivityMs) ? Number(i.latestChainActivityMs) : null
  const mtimeText = mtimeMs === null ? '未知' : isoUtcSecondsOf(mtimeMs)
  const countText = lineCount === null ? '未知' : (capped ? LINE_COUNT_CAPPED_TEXT : String(lineCount))
  const base = `交接卡：${rel}（更新于 ${mtimeText}，${countText} 行）`
  const staleByLines = capped === true || (lineCount !== null && lineCount > HANDOVER_CARD_MAX_LINES)
  const staleByMtime = latestChainActivityMs !== null && mtimeMs !== null && mtimeMs < latestChainActivityMs
  return staleByLines || staleByMtime ? `${base}${HANDOVER_CARD_STALE_SUFFIX}` : base
}

/**
 * 有界行数统计（分块数 `0x0A`；到 81 个即停，⛔ 整读大文件）。
 *
 * @param {string} absPath 绝对路径
 * @param {number} size stat 得到的字节数（判 EOF/是否「恰 81 行」）
 * @returns {Promise<{lineCount:number, capped:boolean}|null>} 读失败/异常 ⇒ null（调用方跳过该行）
 */
async function countLinesBounded(absPath, size) {
  let handle
  try {
    handle = await open(absPath, 'r')
    const buffer = Buffer.allocUnsafe(LINE_COUNT_CHUNK)
    let offset = 0
    let newlines = 0
    let lastByte = null
    let totalRead = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, LINE_COUNT_CHUNK, offset)
      if (bytesRead <= 0) break
      const chunkStart = offset
      offset += bytesRead
      totalRead += bytesRead
      for (let index = 0; index < bytesRead; index += 1) {
        const byte = buffer[index]
        lastByte = byte
        if (byte !== 0x0A) continue
        newlines += 1
        if (newlines < LINE_COUNT_STOP) continue
        // 到达 81 个换行：EOF 恰在此处 ⇒ 精确 81 行；其后仍有字节 ⇒ >81 行（capped，仅给下限）。
        const absolute = chunkStart + index + 1
        const hasMore = Number.isFinite(size) ? absolute < Number(size) : bytesRead > index + 1
        return { lineCount: LINE_COUNT_STOP, capped: hasMore }
      }
    }
    if (totalRead === 0) return { lineCount: 0, capped: false }
    const lineCount = newlines + (lastByte === 0x0A ? 0 : 1)
    return { lineCount, capped: false }
  } catch {
    return null
  } finally {
    try { await handle?.close() } catch { /* fail-soft：关闭失败不改变结果 */ }
  }
}

/**
 * 交接卡入口行（IO 入口：stat + 有界行数 + 最近链活动；**永不抛**）。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {{rel?:string, readState?:Function, latestChainActivityMs?:number|null}} [options]
 *  - `latestChainActivityMs`：显式给定则不再读 state；缺省 undefined ⇒ 读 state（失败 ⇒ null ⇒ 不判过期）。
 * @returns {Promise<string|null>} 一行文本；workspace 为空/读盘异常 ⇒ null（调用方 ⛔ 加行，fail-soft）
 */
export async function handoverCardLineOf(workspace, options = {}) {
  const opts = isObject(options) ? options : {}
  const ws = textOf(workspace)
  if (ws === '') return null
  const rel = textOf(opts.rel) || HANDOVER_CARD_REL
  let absPath
  try {
    absPath = join(ws, ...rel.split('/'))
  } catch {
    return null
  }
  let info
  try {
    info = await stat(absPath)
  } catch {
    // 文件缺失（或不可 stat）⇒ 缺失提示行（⛔ 抛；不阻断会话启动）。
    return buildHandoverCardLineOf({ exists: false, rel })
  }
  if (info.isFile() !== true) return buildHandoverCardLineOf({ exists: false, rel })
  const counted = await countLinesBounded(absPath, info.size)
  if (counted === null) return null
  let latestChainActivityMs = null
  if (opts.latestChainActivityMs === undefined) {
    const readStateFn = typeof opts.readState === 'function' ? opts.readState : readState
    try {
      latestChainActivityMs = latestChainActivityMsOf(await readStateFn(ws))
    } catch {
      // state 缺失/坏 JSON/读失败 ⇒ 只给 mtime+行数，⛔ 误报过期（授权文档 A1 判据）。
      latestChainActivityMs = null
    }
  } else if (Number.isFinite(opts.latestChainActivityMs)) {
    latestChainActivityMs = Number(opts.latestChainActivityMs)
  }
  return buildHandoverCardLineOf({
    exists: true,
    rel,
    mtimeMs: info.mtimeMs,
    lineCount: counted.lineCount,
    lineCountCapped: counted.capped,
    latestChainActivityMs,
  })
}
