/**
 * orphan-managers.js — 无链总管提醒机制（2026-12-04 授权文档 A+B）**M1 判定层**。
 *
 * 背景（授权文档 §背景，【已核实】来自 lead 任务卡与 `docs/授权范围-2026-12-04-无链总管提醒机制.md`）：
 * 秘书（lead）直接 `subagent()` 建总管而不建任务链 ⇒ 账本看不见、无审阅、ctx 归属断、会话堆积。
 * 现有检测面只覆盖「总管→执行者」「执行者→子代理」，**⚠ 不覆盖「秘书→总管」** ⇒ 本模块补这一面。
 *
 * 用户原话（逐字）：2026-12-04 12:56「A，B。但不是告警，是提醒你（秘书）」
 *                   2026-12-04 13:02「你排期，反正肯定需要开工，写进scope」
 *
 * ## 本文件只做「判定」，不做注入/不写账本
 * M1（本文件）＝纯函数判定；M2（pre-step 注入 + 30min 冷却 + 只提醒 lead）与
 * M3（`superagent_status.orphanManagers` 字段）**在后续环接入**，本文件暂不提供它们。
 * 本文件**⛔ 不碰**：`state.watchdog`、看板、用户通知、`subagent-detection.js` 语义、
 * schemaVersion / settings 键 / 事件 kind。
 *
 * ## 判定口径（授权文档 §三）
 * 一条总管会话「无链」当且仅当：
 * ```
 *   该会话 id ∉ chains[].managerSessionId
 *   AND id ∉ chains[].managers[].sessionId
 *   AND id ∉ chains[].ringManagerSessionId
 *   AND id ∉ chains[].plannerManagerSessionId
 * ```
 * **「总管」判据（lead 2026-12-04 裁定版）**：`state.managers[]` 登记行的 `name` 以 `manager-` 开头。
 * **⛔ 不判定**：执行者（`worker-*`）、普通子会话、以中文 label 命名的会话（如「总管：C-134 第2环」）。
 *
 * ⚠ 口径注记【已核实＝实读现盘，2026-12-04】：`ringManagerSessionId`/`plannerManagerSessionId` 在
 * 真实账本 `state.chains[]` 行上**并不存这两个键**（实测 36 条链：两键恒 null）；它们是
 * `tools/views.js#chainManagerSplitOf` 的**派生投影**。本模块照授权文档**同时识别链行上的这两个字段**
 * （兼容未来落账形态），因此「四个 id 来源」判据逐字落地、不因投影派生而弱化。
 * 真实账本另有「已经绑链但淘汰于 managerSessionId 之外」的情形：`chain.managers[].archivedAt`
 * （已归档环总管）。本模块按文档口径**不**把 archivedAt 排除（文档只列四个 id 字段）。
 *
 * ⚠ 已知限制（本批）：只判持久四字段；派生投影（chainManagerSplitOf）未接，
 *    本批可能把"派生投影绑定的总管"误报为无链。下批补兜底。
 *    （裁定来源：lead 2026-12-04「保留四字段判定（防御），但加一条兜底……①四字段任一命中⇒已绑链；
 *     ②四字段全不命中⇒走 chainManagerSplitOf 兜底；但本批 ⛔ 不 import tools/views.js ⇒ 本批只做①，②记到下批」。）
 *
 * ⚠ 数据源（lead 2026-12-04 **二次裁定**，覆盖 M1 的 catalog 路线）：**`state.managers[]`**。
 *    catalog 路线实测不通（35 个已绑链总管 `subagentCatalog` 全为 `{inheritedEventCount:0}`；
 *    全仓 3600 个 projcache **0 个**含 `manager-*` 子会话；70 个已绑定总管 `subagent.label` **0 个**以
 *    `manager-` 开头——`manager-*` 只是 `state.managers[].name` 登记名）。
 *    判据：`name` 以 `manager-` 开头 + `sessionId` 不在 chains 四字段；排除 `source==='archive'`；
 *    `source==='per-ticket'`/`'attribution'` **照样用 chains 筛**（⛔ 按 source 放行）。
 *
 * ⚠ 归档补判（2026-12-05 R1 任务卡）：调用点须传 `archivedSessionIds`（DSH 宿主归档表；Set/数组/函数三形态），
 *    命中即排除（与 `source==='archive'` 并列，旧判据保留）；缺省/不可得/函数抛错 ⇒ 空集 ⇒ 旧行为逐字不变。
 *
 * ⚠ 年龄口径（lead 2026-12-04 二次裁定）：`ageMs = nowMs - managers[].updatedAt`，
 *    语义＝「**最后活跃**距今」而非「创建至今」（catalog 里拿不到这些会话的 createdAt）。
 *    `updatedAt` 不可用 ⇒ **不报**（fail-open，⛔ 伪造）。
 *    ⚠ 文案层沿用授权文档原句子面「已存活 N 分钟」（见 `formatOrphanManagerLine`），其数值口径即本 ageMs。
 *
 * 约束（与 `subagent-detection.js` 同口径）：零 `@deepseek-ai/*` import；不 import 任何本地模块
 * （避免环，本文件可被 host 任意模块与被删依赖的测试直接引用）；**零 IO**；永不抛。
 */

/** 无链原因码（M3/看板/日志共用；本批只有这一种）。 */
export const ORPHAN_MANAGER_REASON = Object.freeze({
  NO_CHAIN_REF: 'no-chain-ref',
})

/** 「总管」会话名前缀（授权文档 §三：name 以 `manager-` 开头）。 */
export const MANAGER_NAME_PREFIX = 'manager-'

/**
 * 免报期（授权文档 §二：总管存活 < 5 分钟不报）。
 * 正规节奏是「先建总管 → 再建票」，5 分钟内建票属正常。
 */
export const ORPHAN_MANAGER_GRACE_MS = 5 * 60 * 1000

/**
 * 冷却期（授权文档 §二：同一总管 30 分钟内不重复提醒）。
 * ⚠ M1 只导出常量与判定，**冷却状态（进程内 Map）由 M2 持有**（⛔ 本文件不得存状态、不得写 state）。
 */
export const ORPHAN_MANAGER_COOLDOWN_MS = 30 * 60 * 1000

/** 单轮最多产出的提醒行数（lead 2026-12-04 裁定：单轮最多报 10 条，其余计数）。 */
export const ORPHAN_MANAGER_LIMIT = 10

/**
 * 「历史债」门槛（lead 2026-12-04 裁定 C）：`ageMs >= 24h` 的归入历史债，
 * **只计数不逐条报**（避免 345 条历史淹没今晚的真孤例）。
 */
export const ORPHAN_MANAGER_HISTORICAL_MS = 24 * 60 * 60 * 1000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * 会话名是否「总管」名（`manager-` 前缀；大小写敏感按项目命名口径 `manager-<…>`）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isManagerName(value) {
  const name = textOf(value)
  return name.startsWith(MANAGER_NAME_PREFIX) && name.length > MANAGER_NAME_PREFIX.length
}

/**
 * 链行上所有「总管会话 id」指针（授权文档 §三的四个来源；纯读、永不抛）。
 *  - `managerSessionId`：链总管（per-chain / 旧字段）
 *  - `managers[].sessionId`：per-ticket 环总管登记表
 *  - `ringManagerSessionId`：当前环总管（派生投影；链行上存在则一并认）
 *  - `plannerManagerSessionId`：规划总管（派生投影；链行上存在则一并认）
 * @param {unknown} chain
 * @returns {string[]}
 */
export function chainManagerIdsOf(chain) {
  const ids = []
  if (!isObject(chain)) return ids
  const push = (value) => {
    const id = textOf(value)
    if (id !== '' && !ids.includes(id)) ids.push(id)
  }
  push(chain.managerSessionId)
  push(chain.ringManagerSessionId)
  push(chain.plannerManagerSessionId)
  const rows = Array.isArray(chain.managers) ? chain.managers : []
  for (const row of rows) if (isObject(row)) push(row.sessionId)
  return ids
}

/**
 * 全账本「已绑链总管会话 id」集合（四条来源合并；永不抛）。
 * @param {object} state
 * @returns {Set<string>}
 */
export function chainBoundManagerIdsOf(state) {
  const bound = new Set()
  try {
    const chains = isObject(state?.chains) ? state.chains : {}
    for (const chain of Object.values(chains)) {
      for (const id of chainManagerIdsOf(chain)) bound.add(id)
    }
  } catch { /* fail-soft */ }
  return bound
}

/**
 * 归一化一条登记行（`state.managers[]`：`{sessionId, name, updatedAt, source}`）。
 * @param {unknown} row
 * @returns {{sessionId:string, name:string, updatedAt:string, source:string}|undefined}
 */
export function normalizeManagerRow(row) {
  if (!isObject(row)) return undefined
  const sessionId = textOf(row.sessionId) || textOf(row.id) || textOf(row.childId)
  if (sessionId === '') return undefined
  return {
    sessionId,
    name: textOf(row.name) || textOf(row.managerName) || textOf(row.label),
    updatedAt: textOf(row.updatedAt),
    source: textOf(row.source),
  }
}

/**
 * 归一化会话 id：去掉 DSH 的 `session-` 前缀（大小写不敏感；空值 ⇒ `''`）。
 * 用途：宿主归档表里是 `session-<id>`、`state.managers[].sessionId` 可能是裸 `<id>`（或反之）⇒ 同一会话。
 * @param {unknown} value
 * @returns {string}
 */
function normalizeSessionIdOf(value) {
  const id = textOf(value)
  if (id === '') return ''
  return /^session-/i.test(id) ? id.slice('session-'.length) : id
}

/**
 * 「宿主归档会话集合」入参归一（**纯读、零修改入参、永不抛**）。
 *
 * 支持三形态（lead 2026-12-05 R1 任务卡）：`Set` / 数组（或任意 Iterable）/ 返回集合的**函数**；
 *  - 函数**只调用一次**；函数抛错 ⇒ **空集**（fail-soft）；
 *  - 非法值（undefined/null/number/不可迭代）⇒ **空集** = 旧行为逐字不变；
 *  - 集合内每条 id 同时收录**原值**与 `session-` 前缀**归一值** ⇒ `session-<id>` 与 `<id>` 两种写法都能命中。
 *
 * @param {unknown} value
 * @returns {Set<string>}
 */
function archivedSessionIdSetOf(value) {
  const out = new Set()
  try {
    let source = value
    if (typeof source === 'function') {
      try { source = source() } catch { source = undefined }
    }
    if (source === undefined || source === null) return out
    if (typeof source === 'string') source = [source]
    if (typeof source[Symbol.iterator] !== 'function') return out
    for (const entry of source) {
      const id = textOf(entry)
      if (id === '') continue
      out.add(id)
      const normalized = normalizeSessionIdOf(id)
      if (normalized !== '') out.add(normalized)
    }
  } catch { /* fail-soft：判定永不抛 */ }
  return out
}

/**
 * 找出「无链总管」（lead 2026-12-04 裁定版：数据源 = `state.managers[]`；纯函数、零 IO、永不抛）。
 *
 * ⚠ 数据源订正【已核实，实读现盘 2026-12-04】：catalog 路线**不通**——35 个已绑链总管会话的
 * `subagentCatalog` 全为 `{inheritedEventCount:0}`，全仓 3600 个 projcache 中 **0 个**含 `manager-*` 子会话；
 * 70 个已绑定总管的 `subagent.label` **0 个**以 `manager-` 开头（`manager-*` 是 `state.managers[].name` 登记名）。
 * ⇒ 唯一可靠数据源 = `state.managers[]`（433 条，`{sessionId, name, updatedAt, source}`）。
 *
 * 判据（lead 裁定）：
 *  ① `name` 以 `manager-` 开头（⛔ 排除「总管：C-134 第2环」这类 label）；
 *  ② `sessionId` 不在 `chains` 四字段（见 {@link chainBoundManagerIdsOf}）⇒ 无链；
 *  ③ `nowMs - updatedAt < 5 分钟` ⇒ 不报（刚活跃过，可能正在建票）。
 *
 * 排除（lead 裁定「⚠ 但要排除三种」）：
 *  - `source === 'archive'` ⇒ 已归档，不报；
 *  - `source === 'per-ticket'` ⇒ 环总管，**走 ② 的 chains 判定**（⛔ 直接排除——它的绑定在 `chains[].managers[]`）；
 *  - `source === 'attribution'` ⇒ **⛔ 不能因为 source 是 attribution 就不报**，同样走 ② 筛。
 *  ⇒ **判据只有两条：name 以 `manager-` 开头 + sessionId 不在 chains 四字段**（+ 免报期 + archive 排除）。
 *
 * 排除（2026-12-05 R1 追加，与 `source==='archive'` **并列**、旧判据全保留）：
 *  - `input.archivedSessionIds` 命中 ⇒ 已归档，不报（`session-` 前缀归一比较，见 {@link archivedSessionIdSetOf}）；
 *  - 入参缺省/不可得/非函数抛错 ⇒ 空集 ⇒ 旧行为逐字不变（⛔ 不把「不可得」当「已判定未归档」的依据）。
 *
 * 年龄语义（lead 裁定）：`ageMs = nowMs - updatedAt`，是「**最后活跃**距今」而非「创建至今」——
 * catalog 里根本没有这些会话，拿不到 `createdAt`。
 *
 * @param {object} input
 * @param {Array<{sessionId:string, name?:string, updatedAt?:string, source?:string}>} [input.managers]
 *   `state.managers[]` 登记表（**主数据源**）
 * @param {object|Array} [input.chains] `state.chains`（对象映射或数组；四字段判定用）
 * @param {object} [input.state] 兼容位：给了就用它的 `chains`/`managers`（旧 M1 调用形态不致命，但新调用点请用上面两参）
 * @param {Set<string>|string[]|Iterable<string>|string|Function} [input.archivedSessionIds]
 *   DSH 宿主归档表（`workspaceRegistry.archivedSessionIds`；Set/数组/返回集合的函数三形态；缺省 ⇒ 空集=旧行为）
 * @param {number} [input.nowMs] 当前毫秒时间戳（缺省 `Date.now()`；测试注入）
 * @param {number} [input.graceMs] 免报期（缺省 {@link ORPHAN_MANAGER_GRACE_MS}）
 * @param {number} [input.limit] 单轮上限（缺省 {@link ORPHAN_MANAGER_LIMIT}=10；其余计数走 {@link orphanManagerOverflowOf}）
 * @returns {Array<{sessionId:string, name:string, ageMs:number, reason:'no-chain-ref', ageSource:string, source:string}>}
 *   按 ageMs **降序**（最久没活跃在前）；**免报期内 / updatedAt 不可用 ⇒ 不返回**（⛔ 伪造「已存活 N 分钟」）。
 */
export function orphanManagersOf(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(i.nowMs) ? Number(i.nowMs) : Date.now()
  const graceMs = Number.isFinite(i.graceMs) && i.graceMs >= 0 ? Number(i.graceMs) : ORPHAN_MANAGER_GRACE_MS
  const historicalMs = Number.isFinite(i.historicalMs) && i.historicalMs >= 0 ? Number(i.historicalMs) : ORPHAN_MANAGER_HISTORICAL_MS
  const limit = Number.isInteger(i.limit) && i.limit > 0 ? i.limit : ORPHAN_MANAGER_LIMIT
  const out = []
  try {
    // 宿主归档集合归一（函数抛错/非法 ⇒ 空集；放在 try 内 ⇒ 连取属性异常也不外泄）。
    const archived = archivedSessionIdSetOf(i.archivedSessionIds)
    const state = isObject(i.state) ? i.state : {}
    // 主数据源：显式 managers 优先，其次 state.managers（登记表）。
    const managersInput = Array.isArray(i.managers) ? i.managers : (Array.isArray(state.managers) ? state.managers : [])
    // chains：显式 chains 优先，其次 state.chains（对象映射或数组两种账本形态）。
    const chainsInput = i.chains !== undefined ? i.chains : state.chains
    const bound = chainBoundManagerIdsOf(Array.isArray(chainsInput) ? { chains: chainsInput } : { chains: chainsInput })
    // 同一会话可能被登记多行（assignment/attribution 重复登记）⇒ 只报一次（取最新 updatedAt）。
    const seen = new Map()
    for (const row of managersInput) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '') continue
      const name = textOf(row.name) || textOf(row.managerName)
      // ① 「总管」判据：name 以 `manager-` 开头（⛔ 中文 label / 其它名字一律不判）。
      if (!isManagerName(name)) continue
      // 排除：已归档登记（存档 ≠ 从没绑过链；lead 裁定「已归档，不报」）。
      if (textOf(row.source) === 'archive') continue
      // 排除（R1 追加，与上一条并列）：DSH 宿主归档表命中 ⇒ 已归档，不报（`session-` 前缀归一比较）。
      if (archived.size > 0) {
        const normalizedId = normalizeSessionIdOf(sessionId)
        if (archived.has(sessionId) || (normalizedId !== '' && archived.has(normalizedId))) continue
      }
      // ② 已绑链 ⇒ 不是无链总管（四字段全不命中才算无链；per-ticket 的 managers[] 也在此列）。
      if (bound.has(sessionId)) continue
      // ③ 年龄 = 最后活跃距今（updatedAt）。
      const updatedMs = Date.parse(textOf(row.updatedAt))
      if (!Number.isFinite(updatedMs)) continue
      const prev = seen.get(sessionId)
      if (prev !== undefined && prev.updatedMs >= updatedMs) continue
      seen.set(sessionId, { sessionId, name, updatedMs, source: textOf(row.source) })
    }
    for (const row of seen.values()) {
      const ageMs = Math.max(0, nowMs - row.updatedMs)
      // 免报期：刚活跃过（可能正在建票）⇒ 不报。
      if (ageMs < graceMs) continue
      out.push({
        sessionId: row.sessionId,
        name: row.name,
        ageMs,
        reason: ORPHAN_MANAGER_REASON.NO_CHAIN_REF,
        ageSource: 'managers.updatedAt',
        source: row.source,
        historical: ageMs >= historicalMs,
      })
    }
  } catch { /* fail-soft：判定永不抛 */ }
  // 三种情况（lead 裁定 C）：< 5min 不报（上面已滤）；≥24h 归历史债（historical=true，只计数）；
  // 其余进注入行，**ageMs 升序（最后活跃越近越前）**。
  out.sort((a, b) => (a.ageMs - b.ageMs) || (a.sessionId < b.sessionId ? -1 : (a.sessionId > b.sessionId ? 1 : 0)))
  return out.slice(0, limit)
}

/**
 * 溢出计数（lead 裁定「单轮最多报 10 条，其余计数」）：返回超出上限的**条数**（不返回明细）。
 * @param {Array<object>} all 未截断的判定结果
 * @param {number} [limit]
 * @returns {number}
 */
export function orphanManagerOverflowOf(all, limit = ORPHAN_MANAGER_LIMIT) {
  try {
    const rows = Array.isArray(all) ? all.length : 0
    const cap = Number.isInteger(limit) && limit > 0 ? limit : ORPHAN_MANAGER_LIMIT
    return Math.max(0, rows - cap)
  } catch {
    return 0
  }
}

/**
 * 历史债计数（lead 裁定 C：「≥24h 的归入历史债，单独计数，不进注入行」）。
 * 输入必须是**未截断**的全量判定结果（`orphanManagersOf({limit: 极大值})`），否则计数会被上限截掉。
 * @param {Array<{historical?:boolean}>} all
 * @returns {number}
 */
export function orphanManagerHistoricalCountOf(all) {
  try {
    if (!Array.isArray(all)) return 0
    return all.filter((row) => isObject(row) && row.historical === true).length
  } catch {
    return 0
  }
}

/**
 * 把判定结果分成「注入行用的近期组」与「历史债计数」（lead 裁定 C 的完整切分）。
 * - `recent`：`historical !== true`，**升序**（最近活跃在前），截断 `limit`；
 * - `historicalCount`：`historical === true` 的条数（只给数，⛔ 列名字）；
 * - `overflow`：`recent` 超出 `limit` 的条数（注入行显示「等 N 个」）。
 *
 * @param {Array<object>} all 未截断的全量判定结果
 * @param {number} [limit]
 * @returns {{recent:Array<object>, historicalCount:number, overflow:number, total:number}}
 */
export function orphanManagerSplitOf(all, limit = ORPHAN_MANAGER_LIMIT) {
  const empty = { recent: [], historicalCount: 0, overflow: 0, total: 0 }
  try {
    if (!Array.isArray(all) || all.length === 0) return empty
    const cap = Number.isInteger(limit) && limit > 0 ? limit : ORPHAN_MANAGER_LIMIT
    const recentAll = all.filter((row) => isObject(row) && row.historical !== true)
    return {
      recent: recentAll.slice(0, cap),
      historicalCount: orphanManagerHistoricalCountOf(all),
      overflow: Math.max(0, recentAll.length - cap),
      total: all.length,
    }
  } catch {
    return empty
  }
}

/**
 * 组装一行提醒文案（一行；纯函数、永不抛）。
 *
 * 格式（lead 2026-12-04 裁定：文案从「已存活 N 分钟」改为「**已 N 分钟未绑链**」——
 * 理由「存活是生命周期，未绑链是问题本身，报的是问题」）：
 * `【无链总管】manager-xxx（已 N 分钟未绑链）｜未绑定任何任务链 ⇒ 请补建票`
 *
 * @param {{name?:string, ageMs?:number}} orphan `orphanManagersOf` 的一行（也接受裸对象）
 * @returns {string} 一行文案；非法入参 ⇒ `''`（⛔ 不伪造）
 */
export function formatOrphanManagerLine(orphan) {
  try {
    if (!isObject(orphan)) return ''
    const name = textOf(orphan.name)
    if (name === '') return ''
    const ageMs = Number.isFinite(orphan.ageMs) ? Math.max(0, Number(orphan.ageMs)) : undefined
    if (!Number.isFinite(ageMs)) return ''
    const minutes = Math.floor(ageMs / 60000)
    return `【无链总管】${name}（已 ${minutes} 分钟未绑链）｜未绑定任何任务链 ⇒ 请补建票`
  } catch {
    return ''
  }
}

/**
 * 历史债附注行（lead 裁定格式：「另有 M 条 ≥24h 历史债（不逐条报；superagent_status.orphanManagers 可查）」）。
 * `M === 0` ⇒ `''`（不注入噪声）。
 * @param {number} historicalCount
 * @returns {string}
 */
export function formatOrphanManagerHistoricalLine(historicalCount) {
  try {
    const count = Number.isFinite(historicalCount) ? Math.max(0, Math.floor(Number(historicalCount))) : 0
    if (count === 0) return ''
    return `另有 ${count} 条 ≥24h 历史债（不逐条报；superagent_status.orphanManagers 可查）`
  } catch {
    return ''
  }
}

/**
 * 把多行无链总管汇成**一条**注入行（M2 用；一行 + 计数 + 指针，符合插件「一行 + 计数 + 指针」口径）。
 * 单条 ⇒ 与 {@link formatOrphanManagerLine} 逐字一致；多条 ⇒ 列前 `maxNames` 名 + `等 N 个` + 其中最近一条的龄。
 * 历史债附注由 {@link formatOrphanManagerHistoricalLine} 另出一行。
 *
 * @param {Array<object>} orphans
 * @param {{maxNames?:number, overflow?:number}} [options]
 *   `overflow` = 因上限 10 未能列出的**近期**条数（由 `orphanManagerSplitOf` 给）；与 `rows.length` 相加得「等 N 个」。
 * @returns {string} 一行；空数组 ⇒ `''`
 */
export function formatOrphanManagerLines(orphans, options = {}) {
  try {
    const rows = Array.isArray(orphans) ? orphans.filter((row) => isObject(row)) : []
    if (rows.length === 0) return ''
    const opts = isObject(options) ? options : {}
    const maxNames = Number.isInteger(opts.maxNames) && opts.maxNames > 0 ? opts.maxNames : 3
    const overflow = Number.isInteger(opts.overflow) && opts.overflow > 0 ? opts.overflow : 0
    if (rows.length === 1 && overflow === 0) return formatOrphanManagerLine(rows[0])
    const names = rows.slice(0, maxNames).map((row) => textOf(row.name)).filter((name) => name !== '')
    // 升序排序后首条即「最近活跃」的那位（⚠ 不再是「最久」）。
    const newest = rows.reduce((best, row) => (Number(row.ageMs) < Number(best.ageMs) ? row : best), rows[0])
    const minutes = Number.isFinite(newest.ageMs) ? Math.floor(Number(newest.ageMs) / 60000) : 0
    const total = rows.length + overflow
    const more = total > maxNames ? ` 等 ${total} 个` : ''
    return `【无链总管】${names.join('、')}${more}（最近一条已 ${minutes} 分钟未绑链）｜未绑定任何任务链 ⇒ 请补建票`
  } catch {
    return ''
  }
}
