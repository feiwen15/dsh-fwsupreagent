// 来源：[AI生成]
// ctx-round-sessions：映射 leaf `rounds[]` → 真实轮次正文的**跨会话解析**（裁定 A + 白名单旁路）。
//
// 来源文档：docs/授权范围-2026-12-02-ctx正文落盘.md（K2）
// 用户原话：「session-f028a735… 补全其它scope的ctx，应该都在这个会话里」
//          「正文应该直接裁出来存着，不是现在注入时现场拼接」
//          「和轮次以及是不是你的没有关系」
//
// 口径（2026-12-02 lead 裁定 A + 白名单旁路）：
//   ① **显式 pin（白名单）**：`.superagent/tmp/ctxfix/session-pin.json` 里人工确认过的
//      `{"<scopeId>/<itemKey>": "<sessionId>"}` ⇒ 代码**只查表**，⛔ 不判归属；
//   ② **attribution 唯一可判**：该轮号在 `state.contextAttribution.rounds[]` 里**只对应 1 个会话**
//      且该会话日志可解 ⇒ 自动采用；
//   ③ **多会话歧义** ⇒ **不追加**、⛔ 不写「轮 N 不存在」、记 trace `ambiguous-round-sessions`
//      （⚠️ 实测：轮 5 在 9 个会话里都有，内容各不相同 ⇒ 乱取＝静默错，比明显坏更糟）；
//   ④ 都拿不到 ⇒ 只出正文（任务本体）。
//
// 效率：**进程内按 sessionId 缓存解码结果**（旧会话 15.8MB / 20611 事件只解一次），
// 并用 `sessionId → Map<roundNo, round>` 建索引；⛔ 全盘扫所有会话日志。
//
// ⛔ 不改 state / ⛔ 新事件 kind / ⛔ schemaVersion；白名单缺失或条目不在 ⇒ 该层自动跳过（fail-soft）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { buildRoundsFromEvents, decodeSessionLogBuffer, locateSessionLogFile } from './context-export.js'

/** 白名单相对路径（本批临时产物；⛔ 不进 state/schema）。 */
export const SESSION_PIN_REL = join('.superagent', 'tmp', 'ctxfix', 'session-pin.json')

/** trace 码（报告/审计可见；⛔ 不写 events）。 */
export const ROUND_RESOLVE_CODES = Object.freeze({
  pinned: 'pinned',
  unique: 'unique',
  ambiguous: 'ambiguous-round-sessions',
  unattributed: 'round-no-attribution',
  logMissing: 'round-session-log-missing',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/** 进程内会话日志缓存：`sessionId → {ok, byRound:Map, error}`（⛔ 每个 item 重解）。 */
const sessionIndexCache = new Map()

/** 清空缓存（测试用；生产不需要）。 */
export function clearSessionIndexCache() {
  sessionIndexCache.clear()
}

/**
 * 读白名单（只读；缺失/损坏 ⇒ 空表，fail-soft）。⛔ 不抛。
 *
 * 文件形状：`{"_meta": {...}, "pins": {"<scopeId>/<itemKey>": "<sessionId>"}}`
 * ⇒ **只读 `pins` 字段**（`_meta` 是秘书的验证记录，⛔ 不参与查找）；
 * 兼容无 `pins` 的平铺形状（整份当作 pins）。
 *
 * @param {string} workspace
 * @returns {Record<string,string>}
 */
export function loadSessionPinOf(workspace) {
  const ws = textOf(workspace)
  if (ws === '') return {}
  const file = join(ws, SESSION_PIN_REL)
  try {
    if (!existsSync(file)) return {}
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!isObject(parsed)) return {}
    const table = isObject(parsed.pins) ? parsed.pins : parsed
    const out = {}
    for (const [key, value] of Object.entries(table)) {
      if (key === '_meta') continue
      const sid = textOf(value)
      if (textOf(key) !== '' && sid !== '') out[key] = sid
    }
    return out
  } catch {
    return {}
  }
}

/**
 * 解码一个会话日志并建 `roundNo → round` 索引（进程内缓存；并发去重）。
 * @param {{sessionId:string, deps?:object}} input
 * @returns {Promise<{ok:boolean, byRound:Map<number,object>, code?:string, message?:string}>}
 */
export async function loadSessionRoundIndex(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = textOf(i.sessionId)
  if (sessionId === '') return { ok: false, byRound: new Map(), code: 'session-id-required', message: '缺少 sessionId' }
  const cached = sessionIndexCache.get(sessionId)
  if (cached !== undefined) return cached
  const deps = isObject(i.deps) ? i.deps : {}
  let result
  try {
    const located = await locateSessionLogFile({ sessionId, homeDir: deps.homeDir })
    if (located.ok !== true) {
      result = { ok: false, byRound: new Map(), code: 'session-log-missing', message: `会话日志定位失败：${sessionId}` }
    } else {
      const read = typeof deps.readFileBuffer === 'function'
        ? deps.readFileBuffer(located.path)
        : readFileSync(located.path)
      if (!Buffer.isBuffer(read) || read.length === 0) {
        result = { ok: false, byRound: new Map(), code: 'context/empty-log', message: `会话日志为空：${located.path}` }
      } else {
        const decoded = decodeSessionLogBuffer(read, deps)
        if (decoded.ok !== true) {
          result = { ok: false, byRound: new Map(), code: decoded.code ?? 'context/decode-failed', message: textOf(decoded.message) }
        } else {
          const built = buildRoundsFromEvents(decoded.events, {})
          if (built.ok !== true) {
            result = { ok: false, byRound: new Map(), code: built.code ?? 'context/build-failed', message: textOf(built.message) }
          } else {
            const byRound = new Map()
            for (const round of built.rounds) {
              if (Number.isInteger(round?.round)) byRound.set(round.round, round)
            }
            result = { ok: true, byRound, path: located.path, roundCount: built.rounds.length }
          }
        }
      }
    }
  } catch (error) {
    result = { ok: false, byRound: new Map(), code: 'context/session-index-failed', message: String(error?.message ?? error) }
  }
  sessionIndexCache.set(sessionId, result)
  return result
}

/** 轮号 → 该轮号在 attribution 里出现过的全部 sessionId（升序去重）。 */
function sessionIdsOfRoundOf(attributionRows, roundNo) {
  const out = new Set()
  for (const row of Array.isArray(attributionRows) ? attributionRows : []) {
    if (Number(row?.roundNo) !== roundNo) continue
    const sid = textOf(row?.sessionId)
    if (sid !== '') out.add(sid)
  }
  return [...out].sort()
}

/**
 * 解析一个 leaf 的轮次正文（跨会话；裁定 A + 白名单）。
 *
 * 查找顺序：① 显式 pin → ② attribution 唯一可判 → ③ 歧义 ⇒ 不采用（记 trace）→ ④ 无归属 ⇒ 不采用。
 *
 * @param {{workspace:string, address:string, rounds:number[], attributionRows:object[], deps?:object,
 *          pin?:Record<string,string>, currentSessionId?:string}} input
 * @returns {Promise<{ok:boolean, rounds:object[], usedSessionIds:string[], trace:object[]}>}
 *   `rounds` 为解析到的轮次对象（按 round 升序；可能为空）；`trace` 每轮一条决策记录。
 */
export async function resolveRoundsAcrossSessions(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const address = textOf(i.address)
  const wanted = [...new Set((Array.isArray(i.rounds) ? i.rounds : []).filter((n) => Number.isInteger(n)))].sort((a, b) => a - b)
  const attributionRows = Array.isArray(i.attributionRows) ? i.attributionRows : []
  const pin = isObject(i.pin) ? i.pin : loadSessionPinOf(workspace)
  const pinnedSessionId = address === '' ? '' : textOf(pin[address])
  const trace = []
  const used = new Set()
  const adopted = []
  if (wanted.length === 0) return { ok: true, rounds: [], usedSessionIds: [], trace }

  // 每个轮号的候选会话：① pin 优先（整 leaf 一个会话）② attribution 记录
  const candidatesOf = (roundNo) => {
    if (pinnedSessionId !== '') return { sessionIds: [pinnedSessionId], source: ROUND_RESOLVE_CODES.pinned }
    const sessionIds = sessionIdsOfRoundOf(attributionRows, roundNo)
    if (sessionIds.length === 0) return { sessionIds: [], source: ROUND_RESOLVE_CODES.unattributed }
    if (sessionIds.length === 1) return { sessionIds, source: ROUND_RESOLVE_CODES.unique }
    return { sessionIds, source: ROUND_RESOLVE_CODES.ambiguous }
  }

  for (const roundNo of wanted) {
    const candidate = candidatesOf(roundNo)
    if (candidate.sessionIds.length === 0) {
      trace.push({ round: roundNo, code: ROUND_RESOLVE_CODES.unattributed, adopted: false, candidates: [] })
      continue
    }
    // 多会话且非 pin ⇒ **不采用**（⛔ 静默错；只记 trace 交秘书钉白名单）。
    if (candidate.source === ROUND_RESOLVE_CODES.ambiguous) {
      trace.push({
        round: roundNo,
        code: ROUND_RESOLVE_CODES.ambiguous,
        adopted: false,
        candidates: candidate.sessionIds,
        hint: `该轮号在 ${candidate.sessionIds.length} 个会话里都存在且内容不同 ⇒ ⛔ 不自动采用（会写成错正文）；如需附录请在 ${SESSION_PIN_REL} 钉住 ${address} → sessionId`,
      })
      continue
    }
    // 唯一（或 pin）：按会话索引取该轮
    let adoptedRound = null
    for (const sessionId of candidate.sessionIds) {
      const index = await loadSessionRoundIndex({ sessionId, deps: i.deps })
      if (index.ok !== true) {
        trace.push({ round: roundNo, code: ROUND_RESOLVE_CODES.logMissing, adopted: false, sessionId, message: textOf(index.message) })
        continue
      }
      const round = index.byRound.get(roundNo)
      if (round !== undefined) {
        adoptedRound = round
        used.add(sessionId)
        break
      }
    }
    if (adoptedRound === null) {
      trace.push({ round: roundNo, code: ROUND_RESOLVE_CODES.logMissing, adopted: false, candidates: candidate.sessionIds, message: '会话日志里没有该轮号' })
      continue
    }
    adopted.push(adoptedRound)
    // pin 命中必须有可审计的 trace 行（写明 address → sessionId）。
    trace.push({
      round: roundNo,
      code: candidate.source,
      adopted: true,
      sessionId: [...used].pop(),
      ...(candidate.source === ROUND_RESOLVE_CODES.pinned ? { note: `pinned:${address} → ${pinnedSessionId}` } : {}),
    })
  }
  adopted.sort((a, b) => a.round - b.round)
  return { ok: true, rounds: adopted, usedSessionIds: [...used], trace }
}
