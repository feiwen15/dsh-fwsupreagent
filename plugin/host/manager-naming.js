/**
 * manager-naming.js — 早期版本 Chain A · A3/7：总管**命名 / 占用检测 / 注册解析 / 恢复 nextActions** 纯逻辑。
 *
 * 背景（E1 现场【已核实】，见 scope note）：`superagent_ticket_create` 不带 `manager` 参数时旧代码默认名
 * `manager`；该工作区历史 manager 成员已归档，而 **DSH 名字永久占用**（归档后名字不可再建）⇒ `manager-missing`
 * 失败且重试无法自愈。修复口径（lead 裁决）：
 *  1) route=manager 未传 manager：per-ticket ⇒ 明确报错「必须传 manager 名」；per-chain/reuse ⇒ 先解析本工作区
 * 已注册且存活（未归档）的总管，否则结构化错误；
 *  2) manager-missing 时票保留 queued（B 专有，见《index 补差单》）+ nextActions：建议新名
 *     `manager-<YYYYMMDD>-<n>`（预查占用、避开已归档名）+ 重发/重试调用示例；**按票状态分流**（attempt2 对齐
 *     lead E1-4 裁决）：仅终态票（done/needs_you/stopped）保留「换名 retry」示例，queued/running 等活跃票
 *     ⇒ 无 retry 示例，恢复=建新总管 → `superagent_chain_managers_set` 注册 → 插件自动补派 / 按建议名重发；
 *  3) 支持「重试换 manager」（`superagent_ticket_retry({id, manager})`，不新增工具；A 面 tools-main 落地）；
 *  4) 与 D7 共用「总管命名/唤醒」helper 的**命名/占用部分**（Chain B2 直接 import 本文件，⛔ 不重复实现）。
 *
 * 数据源（全部**由调用方注入**，本模块零 IO / 零网络 / 零 `@deepseek-ai/*` import）：
 *  - `state`：`.superagent/state.json` 只读视图（`state.managers` 持久注册表 / `state.chains[].managers`（含
 *    `archivedAt`）/ `state.chains[].managerName` / `state.tickets[].managerName`）；
 *  - `archiveSeeds`：`managers.js#readArchiveManagerSeeds()` 只读归档 seeds（`[{sessionId,name}]`，历史名⇒永久占用）；
 *  - `archivedSessionIds` / `liveSessionIds`：权威归档/存活会话 id（生产由 `ctx.get('workspaceRegistry').archivedSessionIds`
 * 与 live agents 提供；**provider 缺失 ⇒ degraded=true，解析走保守路径**）；
 *  - `candidates`：`teams.js#managerCandidates()` 行（`{id,name,channel,via,cold?}`；`channel==='subagents-cold'` 视为冷）；
 *  - `liveManagers`：`[{sessionId,name}]` 显式 live 总管行（可选补充）。
 *
 * 约束：纯函数 / 永不抛 / fail-soft（脏输入 ⇒ 保守结果 + `degraded:true`）；命名合法性**复用**
 * `manager-rotation.js#isValidAgentName`（⛔ 不重造第二套命名规则）。
 *
 * 供 Chain B B2（D7 resume）复用：`buildManagerMissingActions` / `suggestManagerName` / `isManagerNameOccupied` /
 * `resolveRegisteredManager`；接口说明见 `早期证据目录` §B2 复用接口 + 《index 补差单》。
 */

import { isValidAgentName, normalizeManagerRotation } from './manager-rotation.js'
// 「换名 retry 只在终态票可用」的可重试口径**复用** status-normalize.js 唯一权威（⛔ 不另造第二套状态判定）。
import { isRetryableStatus } from './status-normalize.js'

/** 建议名前缀（`manager-<YYYYMMDD>-<n>`）。 */
export const SUGGESTED_MANAGER_NAME_PREFIX = 'manager'

/** 建议名序号上限（防御无限扫描；正常占用远达不到）。 */
export const SUGGESTED_MANAGER_NAME_MAX_SEQ = 9999

/** 默认建议名个数（`suggestManagerNames` 缺省）。 */
const DEFAULT_SUGGESTION_COUNT = 3

/** 建议名形态：`manager-<YYYYMMDD>-<n>`（与 `isValidAgentName` 叠加校验长度/字符）。 */
export const SUGGESTED_MANAGER_NAME_PATTERN = /^manager-\d{8}-\d+$/

/** E1 事故默认名（永久占用反例；nextActions 里明示「⛔ 不要再用」）。 */
export const LEGACY_DEFAULT_MANAGER_NAME = 'manager'

/** 永久占用/归档提示（A 面 nextActions 与 B2 respawn 文案共用）。 */
export const AVOID_ARCHIVED_MANAGER_NAME_NOTE = '⛔ 不要再用已归档 / 被 DSH 永久占用的名字（如 manager）：DSH 名字永久占用、归档后不可复用；新总管必须换新名'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isArray = (value) => Array.isArray(value)

/** 任意值 → trim 后字符串（永不抛）。 */
function textOf(value) {
  try {
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

/** 本地日期戳 `YYYYMMDD`（与 storage.js#nextTicketId 同口径：本地时区；非法/缺省 now ⇒ ''）。 */
export function dateStampOf(now) {
  try {
    const date = now instanceof Date ? now : new Date(now === undefined ? Date.now() : now)
    if (Number.isNaN(date.getTime())) return ''
    const year = date.getFullYear()
    const month = date.getMonth() + 1
    const day = date.getDate()
    return `${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}`
  } catch {
    return ''
  }
}

/**
 * 生成建议名 `manager-<YYYYMMDD>-<n>`（不做占用检测；占用检测见 `suggestManagerName`）。
 * @param {{date?:string, now?:Date|number, seq?:number}} [input]
 * @returns {string} 合法名；非法输入/日期不可得/超长 ⇒ ''
 */
export function buildSuggestedManagerName(input = {}) {
  try {
    const i = isObject(input) ? input : {}
    let date = textOf(i.date)
    if (!/^\d{8}$/.test(date)) date = dateStampOf(i.now)
    const seq = Number.isInteger(i.seq) && i.seq > 0 ? i.seq : 1
    if (date === '' || seq > SUGGESTED_MANAGER_NAME_MAX_SEQ) return ''
    const name = `${SUGGESTED_MANAGER_NAME_PREFIX}-${date}-${seq}`
    return isValidAgentName(name) ? name : ''
  } catch {
    return ''
  }
}

/** 是否建议名形态（`manager-<YYYYMMDD>-<n>` 且合法 DSH 名）。 */
export function isSuggestedManagerName(value) {
  const name = textOf(value)
  return name !== '' && SUGGESTED_MANAGER_NAME_PATTERN.test(name) && isValidAgentName(name)
}

/** 声明式行数组归一（非数组 ⇒ []）。 */
function rowsOf(value) {
  return isArray(value) ? value.filter(isObject) : []
}

/**
 * 会话 id 集合读取（provider 注入；`undefined/null` = 不可得 ⇒ available:false，区别于「可得但为空」）。
 * @param {unknown} value
 * @returns {{available:boolean, ids:Set<string>}}
 */
function sessionIdSetOf(value) {
  const ids = new Set()
  if (value === undefined || value === null) return { available: false, ids }
  try {
    if (typeof value === 'string') {
      const id = value.trim()
      if (id !== '') ids.add(id)
      return { available: true, ids }
    }
    if (typeof value[Symbol.iterator] === 'function') {
      for (const item of value) {
        const id = textOf(item)
        if (id !== '') ids.add(id)
      }
      return { available: true, ids }
    }
  } catch {
    /* fall through */
  }
  return { available: false, ids }
}

/**
 * 收集「已知总管名 / 已归档名 / 存活名」事实（**纯计算**；脏输入 fail-soft）。
 *
 * 占用口径（E1-3 判据）：`state.managers` **全部名字（含归档历史行）**、`state.chains[].managers` 名字、
 * `state.chains[].managerName`、`state.tickets[].managerName`、archive seeds 名字、`extraNames`、
 * `liveManagers`/live 会话对应名 ⇒ 均视为**已知名**；凡带归档证据（`chain.managers[].archivedAt` /
 * `managers[].source==='archive'` / sessionId ∈ `archivedSessionIds`）⇒ 视为**已归档名**（永久占用）。
 *
 * @param {{state?:object, archiveSeeds?:object[], archivedSessionIds?:Iterable<string>|string,
 *   liveSessionIds?:Iterable<string>|string, liveManagers?:object[], extraNames?:string[],
 *   extraArchivedNames?:string[]}} [input]
 * @returns {{names:Set<string>, archivedNames:Set<string>, liveNames:Set<string>,
 *   archivedIds:Set<string>, liveIds:Set<string>, archivedIdsAvailable:boolean, liveIdsAvailable:boolean,
 *   sources:object, degraded:boolean}}
 */
export function collectManagerNameFacts(input = {}) {
  const i = isObject(input) ? input : {}
  const facts = {
    names: new Set(),
    archivedNames: new Set(),
    liveNames: new Set(),
    archivedIds: new Set(),
    liveIds: new Set(),
    archivedIdsAvailable: false,
    liveIdsAvailable: false,
    sources: { registry: 0, chainManagers: 0, chainLegacy: 0, tickets: 0, archiveSeeds: 0, liveManagers: 0, extra: 0 },
    degraded: false,
  }
  try {
    const archived = sessionIdSetOf(i.archivedSessionIds)
    const live = sessionIdSetOf(i.liveSessionIds)
    facts.archivedIds = archived.ids
    facts.liveIds = live.ids
    facts.archivedIdsAvailable = archived.available
    facts.liveIdsAvailable = live.available
    // provider 缺失 ⇒ 归档集合不可得 ⇒ degraded（建议名可能仍撞历史名，由 nextActions 提示试建/换名）。
    if (archived.available !== true) facts.degraded = true
    const state = isObject(i.state) ? i.state : undefined
    if (state === undefined) facts.degraded = true

    const addName = (name) => {
      const text = textOf(name)
      if (text === '') return false
      facts.names.add(text)
      return true
    }
    const addArchived = (name) => {
      const text = textOf(name)
      if (text === '') return
      facts.names.add(text)
      facts.archivedNames.add(text)
    }
    const addLive = (name) => {
      const text = textOf(name)
      if (text === '') return
      facts.names.add(text)
      facts.liveNames.add(text)
    }
    const archivedById = (sessionId) => {
      const id = textOf(sessionId)
      return id !== '' && archived.ids.has(id)
    }
    const liveById = (sessionId) => {
      const id = textOf(sessionId)
      return id !== '' && live.ids.has(id)
    }

    // 1) 持久注册表 state.managers（全部名字含归档历史行 ⇒ 已知名；source=archive 或 sessionId 归档 ⇒ 已归档名）
    for (const row of rowsOf(state?.managers)) {
      const name = textOf(row.name)
      if (addName(name)) facts.sources.registry += 1
      if (textOf(row.source) === 'archive') addArchived(name)
      if (archivedById(row.sessionId)) addArchived(name)
      if (liveById(row.sessionId)) addLive(name)
    }

    // 2) 链：chain.managerName / chain.managers[].name（含 archivedAt 归档行）
    const chains = isObject(state?.chains) ? state.chains : {}
    for (const chain of Object.values(chains)) {
      if (!isObject(chain)) continue
      const chainManagerName = textOf(chain.managerName)
      if (addName(chainManagerName)) facts.sources.chainLegacy += 1
      if (archivedById(chain.managerSessionId)) addArchived(chainManagerName)
      if (liveById(chain.managerSessionId)) addLive(chainManagerName)
      for (const row of rowsOf(chain.managers)) {
        const name = textOf(row.name)
        if (addName(name)) facts.sources.chainManagers += 1
        if (textOf(row.archivedAt) !== '') addArchived(name)
        if (archivedById(row.sessionId)) addArchived(name)
        if (liveById(row.sessionId)) addLive(name)
      }
    }

    // 3) 票面历史 managerName（历史名 ⇒ 名字永久占用证据）
    const tickets = isObject(state?.tickets) ? state.tickets : {}
    for (const ticket of Object.values(tickets)) {
      if (!isObject(ticket)) continue
      const name = textOf(ticket.managerName)
      if (addName(name)) facts.sources.tickets += 1
      if (archivedById(ticket.managerSessionId)) addArchived(name)
      if (liveById(ticket.managerSessionId)) addLive(name)
    }

    // 4) `.superagent/archive/**` seeds（只读迁移来源；历史名 ⇒ 已归档名）
    for (const seed of rowsOf(i.archiveSeeds)) {
      const name = textOf(seed.name)
      if (addName(name)) facts.sources.archiveSeeds += 1
      addArchived(name)
    }

    // 5) 显式 live 总管行（[{sessionId,name}]；更强于归档证据）
    for (const row of rowsOf(i.liveManagers)) {
      const name = textOf(row.name)
      if (addName(name)) facts.sources.liveManagers += 1
      addLive(name)
    }

    // 6) 调用方额外注入名（测试/补充证据；archived 版同时计入已归档名）
    for (const raw of isArray(i.extraNames) ? i.extraNames : []) {
      const name = textOf(raw)
      if (name === '') continue
      if (addName(name)) facts.sources.extra += 1
    }
    for (const raw of isArray(i.extraArchivedNames) ? i.extraArchivedNames : []) addArchived(raw)

    return facts
  } catch {
    return {
      ...facts,
      degraded: true,
    }
  }
}

/** `collectManagerNameFacts` 的只读摘要（E1-3/A5 接口；`names`/`archivedNames` 为 Set）。 */
export function collectKnownManagerNames(input = {}) {
  const facts = collectManagerNameFacts(input)
  return {
    names: facts.names,
    archivedNames: facts.archivedNames,
    liveNames: facts.liveNames,
    sources: { ...facts.sources },
    degraded: facts.degraded === true,
  }
}

/**
 * DSH 名字**永久占用**检测（E1-3 判据）：
 *   - 命中 `state.managers` 全部名字（**含归档历史行**，例如本工作区 `manager`）/`state.chains[].managers` 名字/
 *     `state.tickets[].managerName` 历史名/archive seeds/`extraNames`/live 名 ⇒ occupied；
 *   - 归档集合不可得 ⇒ 仍按「已知名」判 occupied（保守：不会建议已知名）。
 *
 * @param {string} name 待建的新总管名
 * @param {object} [input] `collectManagerNameFacts` 入参，或直接传 `{facts}` 复用已收集事实
 * @returns {boolean} true = 已被占用/永久占用（不可用于新建）
 */
export function isManagerNameOccupied(name, input = {}) {
  const value = textOf(name)
  if (value === '') return false
  try {
    const i = isObject(input) ? input : {}
    const facts = isObject(i.facts) && i.facts.names instanceof Set ? i.facts : collectManagerNameFacts(i)
    return facts.names.has(value) || facts.archivedNames.has(value)
  } catch {
    return false
  }
}

/**
 * 建议新总管名：`manager-<YYYYMMDD>-<n>`，从 `startSeq` 递增扫描，**跳过所有已知/已归档名**。
 * 同上下文重复调用（不同占用事实）⇒ 序号递增（n=1、2、…）。
 *
 * @param {{facts?:object, state?:object, archiveSeeds?:object[], archivedSessionIds?:Iterable<string>,
 *   liveSessionIds?:Iterable<string>, liveManagers?:object[], extraNames?:string[],
 *   date?:string, now?:Date|number, startSeq?:number, maxSeq?:number}} [input]
 * @returns {{ok:boolean, name?:string, date:string, seq?:number, skipped:string[],
 *   occupancyCount:number, degraded:boolean, code?:string}}
 */
export function suggestManagerName(input = {}) {
  const i = isObject(input) ? input : {}
  let facts
  try {
    facts = isObject(i.facts) && i.facts.names instanceof Set ? i.facts : collectManagerNameFacts(i)
  } catch {
    facts = { names: new Set(), archivedNames: new Set(), degraded: true }
  }
  const date = (() => {
    const raw = textOf(i.date)
    if (/^\d{8}$/.test(raw)) return raw
    return dateStampOf(i.now)
  })()
  const startSeq = Number.isInteger(i.startSeq) && i.startSeq > 0 ? i.startSeq : 1
  const maxSeq = Number.isInteger(i.maxSeq) && i.maxSeq >= startSeq ? i.maxSeq : SUGGESTED_MANAGER_NAME_MAX_SEQ
  const skipped = []
  try {
    if (date === '') {
      return { ok: false, code: 'manager-name-date-unavailable', date, skipped, occupancyCount: facts.names.size, degraded: true }
    }
    for (let seq = startSeq; seq <= maxSeq; seq += 1) {
      const name = buildSuggestedManagerName({ date, seq })
      if (name === '') continue
      if (facts.names.has(name) || facts.archivedNames.has(name)) {
        if (skipped.length < 20) skipped.push(name)
        continue
      }
      return {
        ok: true,
        name,
        date,
        seq,
        skipped,
        occupancyCount: facts.names.size,
        degraded: facts.degraded === true,
      }
    }
    return { ok: false, code: 'manager-name-exhausted', date, skipped, occupancyCount: facts.names.size, degraded: facts.degraded === true }
  } catch {
    return { ok: false, code: 'manager-name-suggest-failed', date, skipped, occupancyCount: 0, degraded: true }
  }
}

/**
 * 批量建议名（连续取 `count` 个互不相同的可用名；供 nextActions / B2 备用名列表）。
 * @param {{count?:number, startSeq?:number}} [input] 其余字段同 `suggestManagerName`
 * @returns {{ok:boolean, names:string[], date:string, skipped:string[], degraded:boolean}}
 */
export function suggestManagerNames(input = {}) {
  const i = isObject(input) ? input : {}
  const count = Number.isInteger(i.count) && i.count > 0 ? Math.min(i.count, 20) : DEFAULT_SUGGESTION_COUNT
  const names = []
  const skipped = []
  let degraded = false
  let date = textOf(i.date)
  let seq = Number.isInteger(i.startSeq) && i.startSeq > 0 ? i.startSeq : 1
  try {
    const facts = isObject(i.facts) && i.facts.names instanceof Set ? i.facts : collectManagerNameFacts(i)
    for (let index = 0; index < count; index += 1) {
      const picked = suggestManagerName({ ...i, facts, date: date || undefined, startSeq: seq })
      if (picked.ok !== true) break
      names.push(picked.name)
      date = picked.date
      degraded = degraded || picked.degraded === true
      for (const item of picked.skipped) if (!skipped.includes(item)) skipped.push(item)
      seq = picked.seq + 1
    }
    return { ok: names.length > 0, names, date: date || '', skipped, degraded }
  } catch {
    return { ok: false, names, date: date || '', skipped, degraded: true }
  }
}

/** 注册解析候选摘要（封闭有界；供结构化错误/报告）。 */
function summarizeCandidateRows(rows, limit = 20) {
  const out = []
  for (const row of isArray(rows) ? rows : []) {
    if (out.length >= limit) break
    out.push({
      name: textOf(row.name),
      sessionId: textOf(row.sessionId),
      status: row.archived === true ? 'archived' : row.live === true ? 'live' : 'registered',
      ...(textOf(row.source) === '' ? {} : { source: textOf(row.source) }),
      ...(Number.isInteger(row.ring) && row.ring > 0 ? { ring: row.ring } : {}),
    })
  }
  return out
}

/**
 * 票状态 → 「是否保留换名 retry 示例」判定（lead E1-4 裁决，attempt2 修订）。
 *
 * 裁决原文：**不扩 retry 到 queued**。queued 恢复 = 建新总管 → `superagent_chain_managers_set` 注册 →
 * 插件自动补派（链环票；链级派单票由名字命中 agent/created 补派或按建议名重发）；**仅终态票**
 * （done / failed(=needs_you reason=failed) / stopped / interrupted(=needs_you reason=interrupted)）保留换名 retry。
 *
 * 口径单一来源：`status-normalize.js#isRetryableStatus`（done/needs_you/stopped，旧 failed/interrupted 先归一）。
 * 未提供票状态（如创建前的 `manager-name-required` 错误路径）⇒ `retryable=false`（保守：**不出**换名 retry 示例）。
 *
 * @param {object} [input] `{status?, ticket?:{status?}}`
 * @returns {{status:string, retryable:boolean}}
 */
function retryabilityOf(input) {
  const i = isObject(input) ? input : {}
  const status = textOf(i.status) || textOf(i.ticket?.status)
  return { status, retryable: status !== '' && isRetryableStatus(status) }
}

/**
 * 结构化 nextActions（A 面 `ticket_create` 错误 / `describeTicketCreateNext` 读侧 / B2 D7 resume 共用）。
 *
 * 返回形状（lead A5 裁决 + E1-4 裁决）：`{suggestedName, suggestedNames, occupancy, createExample, retryExample,
 *  registerExample, resendExample, avoidArchivedNote, nextActions, status, retryable}`；`nextActions` 为中文可执行
 * 条目数组（含建议名/占用结论/调用示例）。
 *
 * **按票状态分流**（attempt2 修订，见 `retryabilityOf`）：
 *  - 终态票（done/needs_you/stopped；`retryable=true`）⇒ 现状保留：建议名 / ①建总管 / ②建票显式传 manager /
 *    ③既有票换名 retry（有票号时）/ 避归档名提示；
 *  - queued/running 等活跃票（`retryable=false`）⇒ `retryExample=''`、nextActions **不含** `superagent_ticket_retry`：
 * 建议名 / ①建总管 / ②`superagent_chain_managers_set` 注册 / ③插件自动补派或按建议名重发 / 避归档名提示；
 *  - 未提供票状态 ⇒ 同 `retryable=false`，但只给中立两步（建总管 / 建票显式传 manager），不臆测 queued 恢复语境。
 *
 * @param {{ticketId?:string, ticket?:object, status?:string, rotation?:string, state?:object, facts?:object,
 *   archiveSeeds?:object[], archivedSessionIds?:Iterable<string>, liveSessionIds?:Iterable<string>,
 *   liveManagers?:object[], extraNames?:string[], date?:string, now?:Date|number}} [input]
 * @returns {object}
 */
export function buildManagerMissingActions(input = {}) {
  const i = isObject(input) ? input : {}
  const ticketId = textOf(i.ticketId) || textOf(i.ticket?.id)
  const { status, retryable } = retryabilityOf(i)
  let facts
  try {
    facts = isObject(i.facts) && i.facts.names instanceof Set ? i.facts : collectManagerNameFacts(i)
  } catch {
    facts = { names: new Set(), archivedNames: new Set(), degraded: true }
  }
  const suggested = suggestManagerName({ ...i, facts })
  const suggestedMany = suggestManagerNames({ ...i, facts })
  const suggestedName = suggested.ok === true ? suggested.name : ''
  const suggestedNames = suggestedMany.names.length > 0 ? suggestedMany.names : (suggestedName === '' ? [] : [suggestedName])
  const archivedSample = [...facts.archivedNames].slice(0, 8)
  const knownSample = [...facts.names].slice(0, 8)
  const occupancy = {
    knownCount: facts.names.size,
    archivedCount: facts.archivedNames.size,
    archivedSample,
    knownSample,
    degraded: facts.degraded === true,
  }
  const nameForExample = suggestedName === '' ? 'manager-<YYYYMMDD>-<n>' : suggestedName
  const createExample = `subagent(name="${nameForExample}", description="总管：<任务/链简述>")`
  const resendExample = `superagent_ticket_create({route:"manager", manager:"${nameForExample}", title:"…", task:"…"})`
  // per-ticket 每环总管注册（既有工具；B2 接线后插件在注册钩子自动补派当环票）——queued 恢复路径的注册示例。
  const registerExample = `superagent_chain_managers_set({chainId:"<链号>", managers:[{ring:<环号>, sessionId:"<该总管会话 id>", name:"${nameForExample}"}]})`
  const retryExample = retryable && ticketId !== '' ? `superagent_ticket_retry({id:"${ticketId}", manager:"${nameForExample}"})` : ''
  const avoidArchivedNote = AVOID_ARCHIVED_MANAGER_NAME_NOTE
  const nextActions = [
    `建议名：${suggestedName === '' ? '(未生成，请显式传新名)' : suggestedName}（命名规则 manager-<YYYYMMDD>-<n>；已排除本区 ${facts.names.size} 个已知总管名、其中 ${facts.archivedNames.size} 个已归档/永久占用${facts.degraded === true ? '；⚠ 归档集合不完全可得（degraded），建名前先试建' : ''}）`,
    `① 建总管（必须先建，名字不能在归档后复用）：${createExample}`,
  ]
  if (retryable) {
    nextActions.push(`② 建票时显式传 manager：${resendExample}`)
    if (retryExample !== '') nextActions.push(`③ 既有票重试换 manager（仅 done/needs_you 可 retry；paused 走 resume）：${retryExample}`)
  } else if (status !== '') {
    // queued / running 等活跃票（lead E1-4 裁决：不扩 retry 到 queued）⇒ 注册 → 自动补派 / 重发。
    nextActions.push(`② 注册到链（per-ticket 每环总管注册；插件注册后自动补派当环票）：${registerExample}`)
    nextActions.push(`③ 链级派单票：新总管建好后由名字命中 agent/created 自动补派；若仍未补派，按建议名重发：${resendExample}`)
    nextActions.push(`⛔ 票当前 ${status}，不可直接换名重试（会被拒绝）；按 建总管 → 注册 → 自动补派/重发 路径恢复`)
  } else {
    nextActions.push(`② 建票时显式传 manager：${resendExample}`)
  }
  nextActions.push(avoidArchivedNote)
  return {
    ok: true,
    suggestedName,
    suggestedNames,
    date: suggestedMany.date || suggested.date || '',
    occupancy,
    createExample,
    registerExample,
    retryExample,
    resendExample,
    avoidArchivedNote,
    nextActions,
    status,
    retryable,
    degraded: facts.degraded === true,
    facts,
  }
}

/** 轮换模式归一（复用 manager-rotation.js 单一来源；永不抛）。 */
function rotationOf(value) {
  try {
    return normalizeManagerRotation(value)
  } catch {
    return 'per-chain'
  }
}

/**
 * 解析「本工作区已注册且存活（未归档）」的总管候选（per-chain/reuse 缺名场景，E1-2）。
 *
 * 候选来源（合并去重，保持顺序）：调用方 `candidates`（`teams.js#managerCandidates`，live 优先）→
 * `liveManagers` → `state.managers`（注册顺序）→ `state.chains[].managers`。
 * 「存活」判定：live 证据（candidate channel≠subagents-cold / liveManagers / liveSessionIds）优先；
 * 否则要求**归档集合可得**且该行未归档（`archivedSessionIds` ∪ `chain.managers[].archivedAt` ∪ 已归档名）。
 * 归档证据不可得且无 live 证据 ⇒ 不解析（保守，⛔ 不回落到可能已归档的旧名）。
 *
 * 选择口径：`reuse` ⇒ 取第一个可用候选（live 优先）；per-chain（及其它模式）⇒ **必须唯一**，多个 ⇒ ambiguous
 * （⛔ 不静默回落旧总管，交调用方显式传 manager）。
 *
 * @param {{rotation?:string, candidates?:object[], liveManagers?:object[], state?:object, facts?:object,
 *   archivedSessionIds?:Iterable<string>, liveSessionIds?:Iterable<string>, archiveSeeds?:object[],
 *   ticketId?:string}} [input]
 * @returns {{ok:boolean, candidate?:{name:string,sessionId:string,source:string,live:boolean},
 *   reason:string, code?:string, rotation:string, candidates:object[],
 *   suggestedManagerName?:string, nextActions?:string[], degraded?:boolean}}
 */
export function resolveRegisteredManager(input = {}) {
  const i = isObject(input) ? input : {}
  const rotation = rotationOf(i.rotation)
  let facts
  try {
    facts = isObject(i.facts) && i.facts.names instanceof Set ? i.facts : collectManagerNameFacts(i)
  } catch {
    facts = { names: new Set(), archivedNames: new Set(), archivedIds: new Set(), liveIds: new Set(), archivedIdsAvailable: false, liveIdsAvailable: false, degraded: true }
  }
  const rows = []
  const byKey = new Map()
  const pushRow = (row) => {
    const sessionId = textOf(row.sessionId)
    const name = textOf(row.name)
    if (sessionId === '' && name === '') return
    const key = sessionId !== '' ? sessionId : `name:${name.toLowerCase()}`
    const existing = byKey.get(key)
    if (existing !== undefined) {
      existing.live = existing.live === true || row.live === true
      existing.archivedAt = existing.archivedAt !== '' ? existing.archivedAt : textOf(row.archivedAt)
      if (existing.source === '' && textOf(row.source) !== '') existing.source = textOf(row.source)
      if (existing.name === '' && name !== '') existing.name = name
      return
    }
    const next = {
      sessionId,
      name,
      live: row.live === true,
      archivedAt: textOf(row.archivedAt),
      source: textOf(row.source),
      registrySource: textOf(row.registrySource),
      ring: Number.isInteger(row.ring) ? row.ring : undefined,
    }
    byKey.set(key, next)
    rows.push(next)
  }
  try {
    // 1) 调用方候选（teams.js#managerCandidates：tree/registry/roster；cold ⇒ 非 live）
    for (const row of rowsOf(i.candidates)) {
      const channel = textOf(row.channel)
      const live = channel !== '' && channel !== 'subagents-cold' && row.cold !== true
      pushRow({
        sessionId: row.id ?? row.sessionId,
        name: row.name ?? row.path,
        live,
        source: 'candidate',
        ...(Number.isInteger(row.ring) ? { ring: row.ring } : {}),
      })
    }
    // 2) 显式 live 总管行
    for (const row of rowsOf(i.liveManagers)) {
      pushRow({ sessionId: row.sessionId, name: row.name, live: true, source: 'live' })
    }
    // 3) 持久注册表（注册顺序；state.managers）
    const state = isObject(i.state) ? i.state : undefined
    for (const row of rowsOf(state?.managers)) {
      pushRow({ sessionId: row.sessionId, name: row.name, source: 'registry', registrySource: textOf(row.source) })
    }
    // 4) 链内总管行（per-ticket 注册；含 archivedAt 归档行）
    const chains = isObject(state?.chains) ? state.chains : {}
    for (const chain of Object.values(chains)) {
      if (!isObject(chain)) continue
      for (const row of rowsOf(chain.managers)) {
        pushRow({
          sessionId: row.sessionId,
          name: row.name,
          source: 'chain-manager',
          ring: row.ring,
          archivedAt: textOf(row.archivedAt),
        })
      }
    }
  } catch {
    /* fail-soft：候选收集异常 ⇒ 按无候选处理 */
  }

  // 归档/存活标注（live 最强；归档证据：行 archivedAt / sessionId 归档 / 已归档名）
  for (const row of rows) {
    if (row.archivedAt !== '') row.archived = true
    if (row.sessionId !== '' && facts.archivedIdsAvailable === true && facts.archivedIds.has(row.sessionId)) row.archived = true
    if (row.name !== '' && facts.archivedNames.has(row.name)) row.archived = true
    if (row.live === true) row.archived = false
    if (row.sessionId !== '' && facts.liveIdsAvailable === true && facts.liveIds.has(row.sessionId)) row.live = true
  }
  // 可达性：live 或「归档集合可得且未归档」；否则无法判定 = 不解析（保守）
  const usable = rows.filter((row) => row.name !== '' && row.archived !== true && (row.live === true || facts.archivedIdsAvailable === true))
  const liveUsable = usable.filter((row) => row.live === true)
  const registeredUsable = usable.filter((row) => row.live !== true)

  const candidateOf = (row) => ({
    ok: true,
    candidate: { name: row.name, sessionId: row.sessionId, source: row.source, live: row.live === true },
    reason: 'registered-alive',
    rotation,
    candidates: summarizeCandidateRows(rows),
    degraded: facts.degraded === true,
  })
  if (rotation === 'reuse') {
    const first = liveUsable[0] ?? registeredUsable[0]
    if (first !== undefined) return candidateOf(first)
  } else {
    if (liveUsable.length === 1) return candidateOf(liveUsable[0])
    if (liveUsable.length > 1) {
      const actions = buildManagerMissingActions({ ...i, facts })
      return {
        ok: false,
        code: 'manager-name-ambiguous',
        reason: 'multiple-live-managers',
        rotation,
        candidates: summarizeCandidateRows(usable),
        suggestedManagerName: actions.suggestedName,
        nextActions: actions.nextActions,
        degraded: facts.degraded === true,
      }
    }
    if (registeredUsable.length === 1) return candidateOf(registeredUsable[0])
    if (registeredUsable.length > 1) {
      const actions = buildManagerMissingActions({ ...i, facts })
      return {
        ok: false,
        code: 'manager-name-ambiguous',
        reason: 'multiple-registered-managers',
        rotation,
        candidates: summarizeCandidateRows(registeredUsable),
        suggestedManagerName: actions.suggestedName,
        nextActions: actions.nextActions,
        degraded: facts.degraded === true,
      }
    }
  }
  const actions = buildManagerMissingActions({ ...i, facts })
  return {
    ok: false,
    code: 'manager-not-resolvable',
    reason: facts.archivedIdsAvailable === true ? 'no-alive-registered-manager' : 'archive-info-unavailable',
    rotation,
    candidates: summarizeCandidateRows(rows),
    suggestedManagerName: actions.suggestedName,
    suggestedNames: actions.suggestedNames,
    occupancy: actions.occupancy,
    nextActions: actions.nextActions,
    degraded: facts.degraded === true,
  }
}

/**
 * A 面 `ticket_create` 的缺名门（E1-1/E1-2 单一实现；**永不猜默认名**）。
 *
 * - `explicitName` 非空 ⇒ 放行（显式名由调用方负责；非法形态由工具层 `stringArg/枚举` 另行校验）；
 * - `rotation='per-ticket'` 且缺名 ⇒ `{ok:false, code:'manager-name-required'}` + nextActions（per-ticket 每链/每环
 * 独立总管名，不能猜默认名）；
 * - `rotation='per-chain'/'reuse'` 且缺名 ⇒ 解析本工作区已注册且存活（未归档）总管；解析到 ⇒ 用解析名建票；
 * 解析不到/多候选 ⇒ 结构化错误 + nextActions。
 *
 * @param {{rotation?:string, explicitName?:string, state?:object, facts?:object, candidates?:object[],
 *   liveManagers?:object[], archiveSeeds?:object[], archivedSessionIds?:Iterable<string>,
 *   liveSessionIds?:Iterable<string>, extraNames?:string[], ticketId?:string, date?:string,
 *   now?:Date|number}} [input]
 * @returns {{ok:true, managerName:string, rotation:string, source:string,
 *   managerSessionId?:string, managerLive?:boolean, candidates?:object[], degraded?:boolean}
 *   | {ok:false, code:string, rotation:string, message:string, nextActions:string[],
 *      suggestedManagerName?:string, occupancy?:object, candidates?:object[], degraded?:boolean}}
 */
export function resolveManagerNameForCreate(input = {}) {
  const i = isObject(input) ? input : {}
  const rotation = rotationOf(i.rotation)
  const explicitName = textOf(i.explicitName)
  if (explicitName !== '') {
    return { ok: true, managerName: explicitName, rotation, source: 'explicit', degraded: false }
  }
  let facts
  try {
    facts = isObject(i.facts) && i.facts.names instanceof Set ? i.facts : collectManagerNameFacts(i)
  } catch {
    facts = { names: new Set(), archivedNames: new Set(), archivedIdsAvailable: false, degraded: true }
  }
  if (rotation === 'per-ticket') {
    const actions = buildManagerMissingActions({ ...i, facts })
    return {
      ok: false,
      code: 'manager-name-required',
      rotation,
      degraded: facts.degraded === true,
      message: 'route=manager 未传 manager：必须传 manager 名（per-ticket 轮换每链/每环使用独立总管名，不猜默认名）',
      suggestedManagerName: actions.suggestedName,
      suggestedNames: actions.suggestedNames,
      occupancy: actions.occupancy,
      nextActions: actions.nextActions,
    }
  }
  const resolved = resolveRegisteredManager({ ...i, facts, rotation })
  if (resolved.ok === true) {
    return {
      ok: true,
      managerName: resolved.candidate.name,
      managerSessionId: resolved.candidate.sessionId,
      managerLive: resolved.candidate.live === true,
      rotation,
      source: 'resolved-registered',
      candidates: resolved.candidates,
      degraded: facts.degraded === true,
    }
  }
  const actions = buildManagerMissingActions({ ...i, facts })
  const message = resolved.code === 'manager-name-ambiguous'
    ? `route=manager 未传 manager：per-chain/reuse 需解析本工作区已注册且存活（未归档）的总管，当前有多个候选无法自动选择 ⇒ 必须显式传 manager 名`
    : `route=manager 未传 manager：per-chain/reuse 需解析本工作区已注册且存活（未归档）的总管，当前解析不到 ⇒ 必须显式传 manager 名（可先按建议名建总管再重发）`
  return {
    ok: false,
    code: resolved.code,
    rotation,
    degraded: facts.degraded === true,
    message,
    candidates: resolved.candidates,
    suggestedManagerName: actions.suggestedName,
    suggestedNames: actions.suggestedNames,
    occupancy: actions.occupancy,
    nextActions: actions.nextActions,
  }
}

/**
 * 票面 manager 失败/排队恢复识别（A 面读侧增强用；B2 亦可复用判定）。
 *
 * @param {object} ticket 票（读视图）
 * @returns {undefined | {kind:'failed'|'queued', code:string}}
 *   - failed：`status=needs_you` 且 `error` 含 `manager-missing`（旧失败票也可）；
 *   - queued：`status=queued` 且 `queuedReason` ∈ `{manager-missing, manager-archived, manager-spawn-required}`。
 */
export function managerFailureOf(ticket) {
  try {
    if (!isObject(ticket)) return undefined
    const status = textOf(ticket.status)
    const errorText = `${textOf(ticket.error)} ${textOf(ticket.needsYouReason)}`
    if (status === 'needs_you' && /manager-missing/.test(errorText)) return { kind: 'failed', code: 'manager-missing' }
    if (status === 'queued') {
      const queuedReason = textOf(ticket.queuedReason)
      if (queuedReason === 'manager-missing' || queuedReason === 'manager-archived' || queuedReason === 'manager-spawn-required') {
        return { kind: 'queued', code: queuedReason }
      }
    }
    return undefined
  } catch {
    return undefined
  }
}
