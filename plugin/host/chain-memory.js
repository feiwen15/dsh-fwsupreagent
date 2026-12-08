import { isNonEmptyString } from './status-normalize.js'
import { clone } from './storage.js'
/**
 * chain-memory.js — 总管记忆窗口（链内"只记最近 3 个任务"的账本机制；**纯函数**，可单测）。
 *
 * 按用户要求＋
 * 三条澄清（已定稿）：①「链更新」= 链被重规划/重建时重置窗口（不是每推进都重置）；
 * ②「只记最近 3 个任务」= 链账本维护窗口 + 压缩时重建注入；③压缩失败不阻断链。
 *
 * 设计依据：`早期证据目录` §4；设计稿 v3 §3.5/§4.1。
 *
 * 账本形状（写在 chain 文档里，schema 不变、字段可选、旧链缺失即空）：
 *   chain.managerMemory = {
 *     version: 1,
 *     window: [{ticketId, title, status, summary, files:[...], evidence:[...], at}],  // ≤3
 *     history: [ticketId, ...],                                                      // ≤50（更早任务只留指针）
 *     resetAt: string|null,      // 窗口重置时间（链新建/重规划）
 *     resetReason: string|null,  // 'created' | 'replanned' | …
 *     updatedAt: string|null,
 *     //  早期版本压缩确认真实化：mode/result/action/fallback/reason
 *     // 是**可选增量**（旧链无这些字段仍可读）；confirmed=true 仅当边界压缩 record.result='done'。
 *     compression: {requestedAt, confirmed, windowSize, mode?, result?, action?, fallback?, reason?, error?} | null,
 *   }
 *
 * 边界：零 `@deepseek-ai/*` import；不读写文件；**永不抛**（脏输入回落空窗口 + `ok:false` 或安全默认）。
 */

/** 账本版本（字段演进时 +1，读取方按版本兼容）。 */
const MEMORY_VERSION = 1

/** 窗口容量：总管只记最近 3 个任务（按用户要求定稿口径）。 */
export const WINDOW_SIZE = 3

/** 更早任务指针上限（只留执行单元号，防止账本无限长）。 */
const HISTORY_LIMIT = 50

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asText = (value) => (typeof value === 'string' ? value : '')
const nowIso = () => new Date().toISOString()
/** 字符串数组归一（去空、trim、限量）。 */
function stringList(value, limit) {
  const out = []
  for (const item of Array.isArray(value) ? value : []) {
    if (out.length >= limit) break
    if (typeof item === 'string' && item.trim() !== '') out.push(item.trim())
  }
  return out
}

/**
 * 空窗口账本（`resetAt` 为 null 表示"从未重置"，与"刚重置"区分）。
 * @param {string} [at]
 * @returns {object}
 */
function emptyManagerMemory(at) {
  const stamp = isNonEmptyString(at) ? at : nowIso()
  return {
    version: MEMORY_VERSION,
    window: [],
    history: [],
    resetAt: null,
    resetReason: null,
    updatedAt: stamp,
    compression: null,
  }
}

/**
 * 读取（并归一化）链上的记忆账本；缺失/脏字段回落空窗口（旧链兼容）。
 *
 * @param {object} chain 链对象（state.chains[chainId]）
 * @param {string} [at] 兜底 updatedAt
 * @returns {object} 归一化后的账本（**新建对象**，不改链）
 */
export function managerMemoryOf(chain, at) {
  const raw = isObject(chain) && isObject(chain.managerMemory) ? chain.managerMemory : undefined
  if (raw === undefined) return emptyManagerMemory(at)
  const window = Array.isArray(raw.window)
    ? raw.window
        .filter(isObject)
        .slice(0, WINDOW_SIZE)
        .map((row) => ({
          ticketId: asText(row.ticketId),
          title: asText(row.title),
          status: asText(row.status) || 'done',
          summary: asText(row.summary),
          files: stringList(row.files, 12),
          evidence: stringList(row.evidence, 12),
          at: asText(row.at),
        }))
    : []
  return {
    version: Number.isInteger(raw.version) ? raw.version : MEMORY_VERSION,
    window,
    history: stringList(raw.history, HISTORY_LIMIT),
    resetAt: isNonEmptyString(raw.resetAt) ? raw.resetAt : null,
    resetReason: isNonEmptyString(raw.resetReason) ? raw.resetReason : null,
    updatedAt: isNonEmptyString(raw.updatedAt) ? raw.updatedAt : (isNonEmptyString(at) ? at : null),
    compression: isObject(raw.compression) ? clone(raw.compression) : null,
  }
}

/**
 * 重置总管记忆窗口（链新建/重规划时；**不是**每推进一环都重置）。
 *
 * 幂等：同一 `reason` 下窗口与历史都已空 ⇒ `changed:false`，且**不覆盖**首次 `resetAt`
 * （审计要保留"这条链是什么时候被重置的"）。
 *
 * @param {object} chain 链对象（就地改写 `chain.managerMemory`）
 * @param {'created'|'replanned'|string} reason 重置原因
 * @param {string} [at] ISO 时间
 * @returns {{ok:boolean, changed:boolean, reason:string, memory?:object, code?:string}}
 */
export function resetManagerMemory(chain, reason = 'created', at) {
  try {
    if (!isObject(chain)) return { ok: false, code: 'bad-chain', changed: false, reason: String(reason) }
    const stamp = isNonEmptyString(at) ? at : nowIso()
    const normalizedReason = isNonEmptyString(reason) ? reason.trim() : 'created'
    const current = isObject(chain.managerMemory) ? chain.managerMemory : undefined
    const alreadyEmpty = current !== undefined
      && Array.isArray(current.window) && current.window.length === 0
      && Array.isArray(current.history) && current.history.length === 0
      && isNonEmptyString(current.resetAt)
      && current.resetReason === normalizedReason
    if (alreadyEmpty) {
      return { ok: true, changed: false, reason: normalizedReason, memory: managerMemoryOf(chain, stamp) }
    }
    const memory = emptyManagerMemory(stamp)
    memory.resetAt = stamp
    memory.resetReason = normalizedReason
    chain.managerMemory = memory
    chain.updatedAt = stamp
    return { ok: true, changed: true, reason: normalizedReason, memory: managerMemoryOf(chain, stamp) }
  } catch {
    return { ok: false, code: 'internal', changed: false, reason: String(reason) }
  }
}

/** 完成时间（倒序排序键）：endedAt → result.reportedAt → updatedAt → createdAt。 */
function completedAtOf(ticket) {
  const candidates = [
    ticket?.endedAt,
    ticket?.result?.reportedAt,
    ticket?.updatedAt,
    ticket?.createdAt,
  ]
  for (const value of candidates) if (isNonEmptyString(value)) return value
  return ''
}

/** 执行单元 → 窗口条目（只留摘要/文件/证据指针，不复制全文）。 */
function memoryEntryOf(ticket, at) {
  if (!isObject(ticket)) return undefined
  const result = isObject(ticket.result) ? ticket.result : {}
  const evidence = []
  for (const item of Array.isArray(ticket.evidence) ? ticket.evidence : []) {
    if (evidence.length >= 12) break
    if (typeof item === 'string' && item.trim() !== '') evidence.push(item.trim())
    else if (isObject(item) && isNonEmptyString(item.path)) evidence.push(item.path.trim())
  }
  return {
    ticketId: asText(ticket.id),
    title: asText(ticket.title),
    status: asText(ticket.status) || 'done',
    summary: asText(result.summary),
    files: stringList(result.files, 12),
    evidence,
    at: isNonEmptyString(at) ? at : completedAtOf(ticket),
  }
}

/** 解析执行单元表：支持 `{id: ticket}` map 或 ticket[] 数组。 */
function resolveRows(chain, tickets) {
  const ids = Array.isArray(chain?.ticketIds) ? chain.ticketIds.filter(isNonEmptyString) : []
  const byId = new Map()
  if (Array.isArray(tickets)) {
    for (const row of tickets) if (isObject(row) && isNonEmptyString(row.id)) byId.set(row.id, row)
  } else if (isObject(tickets)) {
    for (const [id, row] of Object.entries(tickets)) if (isObject(row)) byId.set(id, row)
  }
  const rows = []
  for (const id of ids) {
    const row = byId.get(id)
    if (isObject(row)) rows.push(row)
  }
  return rows
}

/**
 * 重建总管记忆窗口：从链内 `done` 执行单元按完成时间**倒序**取最近 `WINDOW_SIZE` 条进 window；
 * 更早的只留 ticketId 进 history（≤HISTORY_LIMIT）。就地写 `chain.managerMemory`。
 *
 * 语义：这是"每环 approve 后"的重建（不是重置）；`resetAt/resetReason` 保留，
 * `compression` 保留（压缩请求/确认状态由 driver 另外写）。
 *
 * @param {object} chain 链对象（就地写 `chain.managerMemory`）
 * @param {object|object[]} tickets 该 state 的执行单元表（map 或数组；只认 chain.ticketIds 里的）
 * @param {string} [at] ISO 时间
 * @returns {{ok:boolean, changed:boolean, memory:object, window:object[], history:string[], done:number, code?:string}}
 */
export function rebuildManagerMemory(chain, tickets, at) {
  try {
    if (!isObject(chain)) {
      return { ok: false, code: 'bad-chain', changed: false, memory: emptyManagerMemory(at), window: [], history: [], done: 0 }
    }
    const stamp = isNonEmptyString(at) ? at : nowIso()
    const rows = resolveRows(chain, tickets)
    const done = []
    rows.forEach((row, index) => {
      if (row.status !== 'done') return
      done.push({ row, index, completedAt: completedAtOf(row) })
    })
    // 完成时间倒序；同一时间戳按链内顺序倒序（后完成的在前），保证确定性。
    done.sort((left, right) => {
      if (left.completedAt !== right.completedAt) return left.completedAt < right.completedAt ? 1 : -1
      return right.index - left.index
    })
    const window = done.slice(0, WINDOW_SIZE).map((entry) => memoryEntryOf(entry.row, entry.completedAt || stamp))
    const history = done.slice(WINDOW_SIZE, WINDOW_SIZE + HISTORY_LIMIT).map((entry) => asText(entry.row.id)).filter(isNonEmptyString)
    const previous = managerMemoryOf(chain, stamp)
    const memory = {
      version: MEMORY_VERSION,
      window,
      history,
      resetAt: previous.resetAt,
      resetReason: previous.resetReason,
      updatedAt: stamp,
      compression: previous.compression,
    }
    chain.managerMemory = memory
    chain.updatedAt = stamp
    const changed = JSON.stringify(previous.window) !== JSON.stringify(memory.window)
      || JSON.stringify(previous.history) !== JSON.stringify(memory.history)
    return { ok: true, changed, memory: clone(memory), window: clone(window), history: [...history], done: done.length }
  } catch {
    return { ok: false, code: 'internal', changed: false, memory: emptyManagerMemory(at), window: [], history: [], done: 0 }
  }
}

/**
 * 记录压缩请求（"已请求，未确认"语义；host 侧不能直接调 preset realm 的压缩）。
 *
 * 早期版本：把边界压缩的事实写进账本，`confirmed` **真实化**——
 *   - `confirmed:true` 仅当调用方确认边界压缩 `record.result='done'`；
 *   - fallback/失败/未知 ⇒ `confirmed:false` + `fallback:true` + `reason`（如实标注，不猜"已压缩"）。
 * 新增字段全部**可选**：未传即不写进账本（旧调用点/旧链向后兼容）。
 *
 * @param {object} chain 链对象
 * @param {{requestedAt?:string, confirmed?:boolean, error?:string|null, windowSize?:number,
 *   mode?:string, result?:string, action?:string, fallback?:boolean, reason?:string,
 *   delegatedTo?:string, delegationKey?:string}} [input]
 * 早期版本 / 0.6.35 Ring4：`delegatedTo:'lead'` + `delegationKey` = 压缩执行上移根会话
 *   （子会话只记请求、不期待成功）；可选，未传不写（旧链/旧测试形状兼容）。
 * @returns {{ok:boolean, compression:object|null}}
 */
export function markCompressionRequested(chain, input = {}) {
  try {
    if (!isObject(chain)) return { ok: false, compression: null }
    const stamp = isNonEmptyString(input.requestedAt) ? input.requestedAt : nowIso()
    const current = isObject(chain.managerMemory) ? chain.managerMemory : emptyManagerMemory(stamp)
    const compression = {
      requestedAt: stamp,
      confirmed: input.confirmed === true,
      windowSize: Number.isInteger(input.windowSize) ? input.windowSize : (Array.isArray(current.window) ? current.window.length : 0),
    }
    // 边界压缩事实（可选；未传不写，保持旧形状兼容）。
    if (isNonEmptyString(input.mode)) compression.mode = input.mode.trim()
    if (isNonEmptyString(input.result)) compression.result = input.result.trim()
    if (isNonEmptyString(input.action)) compression.action = input.action.trim()
    if (typeof input.fallback === 'boolean') compression.fallback = input.fallback
    if (isNonEmptyString(input.reason)) compression.reason = input.reason.trim().slice(0, 300)
    if (isNonEmptyString(input.error)) compression.error = input.error.trim()
    // 早期版本 Ring4 D1：压缩执行者上移事实（可选；旧链无该字段仍可读）。
    if (isNonEmptyString(input.delegatedTo)) compression.delegatedTo = input.delegatedTo.trim()
    if (isNonEmptyString(input.delegationKey)) compression.delegationKey = input.delegationKey.trim().slice(0, 200)
    current.compression = compression
    current.updatedAt = stamp
    chain.managerMemory = current
    return { ok: true, compression: clone(compression) }
  } catch {
    return { ok: false, compression: null }
  }
}
