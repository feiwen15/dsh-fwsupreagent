import { SUPERAGENT_DIR } from './workspace-root.js'
import { textOf } from './status-normalize.js'
// R2（T-20261205-668）：按名选择总管的**单一纯核心**（链创建与票派单共用；同名歧义 fail-closed）。
import { MANAGER_NAME_AMBIGUOUS, pickManagerCandidateOf } from './manager-resolve.js'
/**
 * manager-rotation.js — 早期版本 / 0.6.31 Ring1
 *
 * 总管轮换（`managerRotation`）纯逻辑：模式归一化 / 每链总管命名 / 派单候选选择 / 通知文案。
 *
 * 背景（按用户要求）

 * 设计（lead 裁决，`早期证据目录` §1 D / §5.1 #4 / §5.2 #9）：
 *  - `reuse`：现行为（同名总管跨链复用；链终态不归档）；
 *  - `per-chain`（默认）：秘书先 `subagent(name="manager-<ticket 短号>")`，再
 *    `superagent_ticket_create(route="manager", manager=<同名>)`；链终态归档该链总管 + `manager/rotated`；
 *  - 无匹配 tree 候选：**默认保持 queued + 通知秘书（强轮换，⛔ 不得静默回落旧总管）**；仅当调用方显式传入
 *    「创建/解析新总管的真实尝试失败」信号（`attemptFailed===true`）且存在健康既有候选 ⇒ 才允许回落 reuse
 *    （trace `manager rotation fallback reuse` + 通知）。一个健康候选都没有 ⇒ 票保持 queued（不得 failed）；
 *    `agent/created` 命中 queued 票的 `managerName` 后补装+派单。
 *  - 强轮换裁定来源：lead 早期 复审打回（口径「无候选 ⇒ queued+通知、不得静默回落；
 * 仅尝试创建/解析失败才可回落」）。旧实现「只要有任何候选就 fallback-reuse」已删除。
 *
 * 约束：零 `@deepseek-ai/*` import；纯函数（无 IO / 无 ctx）⇒ 单测直接断言；所有函数永不抛。
 */

/** 轮换模式枚举（settings `managerRotation`）。 */
// 早期版本 / 0.6.31 Ring2 ⑲：
// 扩展 per-ticket（链上每一环独立总管）；默认仍 per-chain（用户未要求改默认；per-ticket=能力实现+测试）。
export const MANAGER_ROTATION_MODES = Object.freeze(['reuse', 'per-chain', 'per-ticket'])

/** 默认模式：per-chain（按用户要求裁决；**仅真实的创建尝试失败**才允许回落 reuse，未尝试不回落）。 */
export const DEFAULT_MANAGER_ROTATION = 'per-chain'

/** 链终态轮换审计事件 kind（append 到 `<workspace>/.superagent/events.jsonl`）。 */
export const MANAGER_ROTATED_EVENT = 'manager/rotated'

/**
 * 早期版本 R2-A2：总管面「补装/派单」默认退避序列（毫秒）——单一来源。
 * 消费点：`index.js` 的 face 补装调度 / queued 派单 / 派单重试三个调度器的缺省值
 * + 本文件派单空转通知文案的 delays 展示；调用方仍可显式注入 `delaysMs`/`retryDelaysMs` 覆盖
 * （覆盖语义不变，序列值与默认档数不变）。
 */
export const MANAGER_RETRY_DELAYS_MS = Object.freeze([500, 1500, 5000])

/** 票 queued 原因（看板可读；写在 `ticket.queuedReason`）。 */
export const MANAGER_QUEUE_REASONS = Object.freeze({
  /** per-chain 未建/未注册新总管（即使有健康既有候选也不静默回落）⇒ 等秘书建总管。 */
  spawnRequired: 'manager-spawn-required',
  /** 派单前补装总管面仍失败 ⇒ 无面不派单。 */
  faceUnavailable: 'manager-face-unavailable',
  /**
   * 早期版本 C3：票/链引用的总管会话**已被归档** ⇒ 强轮换接管
   * （必须新建总管；⛔ 不静默复用已归档会话，不再只表现旧会话回合 blocked）。
   */
  archivedManager: 'manager-archived',
  /**
   * 早期版本 C4：dispatcher `matched>0 assigned=0` 退避重试期间
   * 仍无候选可派 ⇒ 显式 queued 原因（看板可见；不再只有 trace）。
   */
  dispatchPending: 'manager-dispatch-pending',
})

/**
 * G2b-2（概念收敛批 R4）：per-chain 动态轮换触发 hold 时的 `ticket.queuedReason`。
 * 复用既有 `manager-spawn-required`（⛔ 不新增枚举值；语义同为「下环总管待秘书创建/注册」）。
 */
export const MANAGER_ROTATE_HOLD_QUEUE_REASON = MANAGER_QUEUE_REASONS.spawnRequired

/** 动态轮换通知 reason（幂等键 `chainId+ring+reason` 的组成部分；稳定字符串）。 */
export const MANAGER_CONTEXT_ROTATE_REASON = 'manager-context-rotate'

/** 派单候选选择动作。 */
export const MANAGER_SELECT_ACTIONS = Object.freeze({
  assign: 'assign',
  fallbackReuse: 'fallback-reuse',
  queue: 'queue',
  missing: 'missing',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 *链的**计划环数**（lazy 建票下 `ticketIds.length` 只到当前环，
 * 不能当总环数——真机实例：计划 8 环却显示「第 7/7 环」）。
 * 口径：`tasks.length`（计划任务数）优先 ⇒ `progress.total` ⇒ `ticketIds.length` 兜底；永不抛。
 */
export function plannedRingTotalOf(chain) {
  try {
    if (Array.isArray(chain?.tasks) && chain.tasks.length > 0) return chain.tasks.length
    if (Number.isInteger(chain?.progress?.total) && chain.progress.total > 0) return chain.progress.total
    if (Array.isArray(chain?.ticketIds)) return chain.ticketIds.length
    return undefined
  } catch {
    return undefined
  }
}

/**
 * 归一化轮换模式：合法值原样返回；其余（缺失/非法/非字符串）⇒ 默认值。
 * @param {unknown} value
 * @param {string} [fallback]
 * @returns {'reuse'|'per-chain'}
 */
export function normalizeManagerRotation(value, fallback = DEFAULT_MANAGER_ROTATION) {
  try {
    if (typeof value === 'string' && MANAGER_ROTATION_MODES.includes(value)) return value
    return MANAGER_ROTATION_MODES.includes(fallback) ? fallback : DEFAULT_MANAGER_ROTATION
  } catch {
    return DEFAULT_MANAGER_ROTATION
  }
}

/** 是否 per-chain 模式（非法值按默认值处理）。 */
export function isPerChainRotation(value) {
  return normalizeManagerRotation(value) === 'per-chain'
}

/** 是否 per-ticket 模式（链上每环独立总管）。 */
export function isPerTicketRotation(value) {
  return normalizeManagerRotation(value) === 'per-ticket'
}

/**
 * 派单选择用模式：per-ticket 的**链级派单票**（route=manager）沿用 per-chain 选择语义
 * （秘书仍按 `manager-<ticket 短号>` 先建总管再建票；环级总管的注册/派发由 per-ticket 流程单独管理）。
 */
export function assignmentRotationOf(rotation) {
  return isPerTicketRotation(rotation) ? 'per-chain' : normalizeManagerRotation(rotation)
}

/**
 * 票的期望总管名（`superagent_ticket_create` 的 `manager` 参数；缺省 `manager`）。
 * @param {object} ticket
 * @returns {string}
 */
function managerNameOfTicket(ticket) {
  try {
    const raw = isObject(ticket) ? textOf(ticket.managerName) : ''
    return raw === '' ? 'manager' : raw
  } catch {
    return 'manager'
  }
}

/** DSH agent 名约束：1–32 位小写字母/数字/连字符、以字母开头、不能是 `lead`。 */
const AGENT_NAME_PATTERN = /^[a-z][a-z0-9-]{0,31}$/

/** 名字是否合法（与 DSH `isAgentName` 同口径；用于提示词文案自检）。 */
export function isValidAgentName(value) {
  return typeof value === 'string' && AGENT_NAME_PATTERN.test(value) && value !== 'lead'
}

/**
 * `manager-<ticket 短号>`：ticket id 去掉 `T-` 前缀并小写（非 [a-z0-9-] 归一为 `-`）。
 * 例：`早期编号` ⇒ `manager-20261114-027`（21 字符 ≤32）。
 * 缺 id/归一化后为空 ⇒ `manager`（保守：仍可用，只是不唯一）。
 * @param {object|string} ticketOrId
 * @returns {string}
 */
export function perChainManagerNameOf(ticketOrId) {
  try {
    const rawId = typeof ticketOrId === 'string'
      ? ticketOrId
      : (isObject(ticketOrId) && typeof ticketOrId.id === 'string' ? ticketOrId.id : '')
    let short = String(rawId).trim().toLowerCase()
    if (short.startsWith('t-')) short = short.slice(2)
    short = short.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    if (short === '') return 'manager'
    const name = `manager-${short}`
    if (name.length <= 32) return name
    return name.slice(0, 32).replace(/-+$/g, '')
  } catch {
    return 'manager'
  }
}

/**
 * per-ticket 模式的环总管名：`manager-<chain 短号>-r<ring>`（ring 从 1 开始）。
 * 例：链 `早期编号` 第 2 环 ⇒ `manager-20261114-010-r2`（23 字符 ≤32）。
 * @param {object|string} chainOrId
 * @param {number} ring 1-based
 * @returns {string}
 */
export function perTicketManagerNameOf(chainOrId, ring) {
  try {
    const rawId = typeof chainOrId === 'string'
      ? chainOrId
      : (isObject(chainOrId) && typeof chainOrId.id === 'string' ? chainOrId.id : '')
    let short = String(rawId).trim().toLowerCase()
    if (short.startsWith('c-')) short = short.slice(2)
    short = short.replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
    const ringNo = Number.isInteger(ring) && ring > 0 ? ring : 1
    if (short === '') return `manager-r${ringNo}`
    const name = `manager-${short}-r${ringNo}`
    if (name.length <= 32) return name
    return name.slice(0, 32).replace(/-+$/g, '')
  } catch {
    return 'manager'
  }
}

/**
 * ENV-16 · per-chain 建链绑定总管：把建链传入的 `manager`（名字或 sessionId）解析成**真实 sessionId**。
 *
 * 为什么需要它：per-chain 是默认轮换模式，但 `createChain` 从不写 `chain.managerSessionId`
 * ⇒ 建链后该字段恒为缺省/`null` ⇒ 派单能派、**无人可审阅**（`review/not-allowed`）。
 * 建链时按本函数把「总管名 → 真实会话」钉进链上，是审阅可用的前提。
 *
 * ⚠️ 本函数是 **state-only 兼容入口**（保留给既有单测/旧调用）：生产建链改走
 * `manager-resolve.js#resolveManagerBindingOf`（ctx 感知、live 优先、宿主归档剔除），票派单走同一纯核心
 * `pickManagerCandidateOf`。state 本身无法证明会话仍 live ⇒ 注册表候选按 `cold:true` 处理、⛔ 不冒充 live。
 *
 * 解析顺序：
 *  1) `raw` 本身就是已注册会话的 sessionId（`state.managers` / 各链 `managers[]` / `chain.managerSessionId`）；
 *  2) 名字路径交给**单一纯核心** `pickManagerCandidateOf`：`state.managers` 同名行 / 任意链 `managers[]`
 *     同名未归档行 / 任意链 `managerName` 同名（旧链兼容）。
 * 同名命中多行且无法唯一判定 ⇒ `manager-name-ambiguous`（⛔ 取第一条：`managers.js:149` 是
 * `rows.push(row)` 追加写 ⇒ 旧同名行永远在前，「注册/链创建顺序即新旧顺序」是**错误契约**）。
 *
 * 纯函数、永不抛。
 *
 * @param {object} state state 文档（只读）
 * @param {string} raw 总管名或 sessionId
 * @returns {{ok:true, sessionId:string, name:string, source:string}
 *   | {ok:false, code:'manager-name-invalid'|'manager-name-unresolved'|'manager-name-ambiguous',
 *      message:string, candidates?:object[], nextActions?:string[]}}
 */
export function resolveChainManagerBindingOf(state, raw) {
  try {
    const value = textOf(raw)
    if (value === '') {
      return { ok: false, code: 'manager-name-invalid', message: 'chain_create: `manager` 不能为空' }
    }
    // 允许「合法 DSH 名」或「会话 id」两种形态，其余直接拒（防把错别字/带空格的名字钉进链上）。
    // 会话 id 的形态判据：无空白、长度 ≥8、且不是明显非 id 的字符集（宽松但**拒绝空白**是关键——
    // `"BAD NAME!"` 这类应为 invalid，⛔ 不能因长度 ≥8 就当成 id 放过）。
    const looksLikeSessionId = !/\s/.test(value) && value.length >= 8
    if (isValidAgentName(value) !== true && looksLikeSessionId !== true) {
      return {
        ok: false,
        code: 'manager-name-invalid',
        message: `chain_create: \`manager\`="${value}" 既不是合法 DSH 名（1–32 位小写字母/数字/连字符、以字母开头、不能是 lead），也不是会话 id（会话 id 不得含空白且长度 ≥8）`,
      }
    }
    const lower = value.toLowerCase()
    const chainsArr = isObject(state?.chains) ? Object.values(state.chains).filter(isObject) : []
    const managersArr = Array.isArray(state?.managers) ? state.managers.filter(isObject) : []
    const nameMatches = (row) => textOf(row.name).toLowerCase() === lower
    // 1) 直接是 sessionId（显式 id 优先；行为零变化）
    for (const row of managersArr) {
      if (textOf(row.sessionId) !== value) continue
      return { ok: true, sessionId: value, name: textOf(row.name) || value, source: 'session-id:registry' }
    }
    for (const chain of chainsArr) {
      for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
        if (isObject(row) && textOf(row.sessionId) === value) {
          return { ok: true, sessionId: value, name: textOf(row.name) || value, source: 'session-id:chain-managers' }
        }
      }
      if (textOf(chain.managerSessionId) === value) {
        return { ok: true, sessionId: value, name: textOf(chain.managerName) || value, source: 'session-id:chain' }
      }
    }
    // 2) 名字路径：交给单一纯核心（⛔ 本文件不再自带第二套「取第一条」实现）。
    const candidates = []
    for (const row of managersArr) {
      if (nameMatches(row) !== true) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '') continue
      // state-only ⇒ 无法判 live ⇒ cold:true（纯核心据此走 name:registry，⛔ 冒充 live）。
      candidates.push({ id: sessionId, name: textOf(row.name) || value, via: 'registry', cold: true })
    }
    for (const chain of chainsArr) {
      for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
        if (isObject(row) !== true || nameMatches(row) !== true) continue
        if (textOf(row.archivedAt) !== '') continue
        const sessionId = textOf(row.sessionId)
        if (sessionId === '') continue
        candidates.push({ id: sessionId, name: textOf(row.name) || value, via: 'chain-managers' })
      }
      if (textOf(chain.managerName).toLowerCase() !== lower) continue
      const sessionId = textOf(chain.managerSessionId)
      if (sessionId === '') continue
      candidates.push({ id: sessionId, name: textOf(chain.managerName) || value, via: 'chain' })
    }
    const picked = pickManagerCandidateOf(candidates, { wantedName: value })
    if (picked.ok === true) {
      return { ok: true, sessionId: picked.sessionId, name: picked.name, source: picked.source }
    }
    return {
      ok: false,
      code: picked.code,
      message: picked.message,
      candidates: picked.candidates,
      nextActions: picked.nextActions,
    }
  } catch {
    return { ok: false, code: 'manager-name-unresolved', message: 'chain_create: 解析总管会话时异常' }
  }
}

/** 归一化一条链总管注册行（`{ring,sessionId,name,archivedAt?}`；非法 ⇒ undefined）。 */
function normalizeChainManagerRow(raw) {
  if (!isObject(raw)) return undefined
  const ring = Number.isInteger(raw.ring) && raw.ring > 0 ? raw.ring : undefined
  const sessionId = textOf(raw.sessionId)
  if (ring === undefined || sessionId === '') return undefined
  const name = textOf(raw.name)
  return {
    ring,
    sessionId,
    ...(name === '' ? {} : { name }),
    registeredAt: textOf(raw.registeredAt) || undefined,
    ...(textOf(raw.archivedAt) === '' ? {} : { archivedAt: textOf(raw.archivedAt) }),
  }
}

/**
 * 归一化链的 per-ticket 总管注册表（`chain.managers`）。
 * 形态：`[{ring(1-based), sessionId, name, registeredAt?, archivedAt?}]`（按 ring 升序、同 ring 后者覆盖前者）。
 * @param {object} chain
 * @returns {Array<{ring:number,sessionId:string,name?:string,registeredAt?:string,archivedAt?:string}>}
 */
export function normalizeChainManagers(chain) {
  try {
    const raw = Array.isArray(chain?.managers) ? chain.managers : []
    const byRing = new Map()
    for (const row of raw) {
      const normalized = normalizeChainManagerRow(row)
      if (normalized === undefined) continue
      byRing.set(normalized.ring, normalized)
    }
    return [...byRing.values()].sort((left, right) => left.ring - right.ring)
  } catch {
    return []
  }
}

/**
 * 早期版本 C11：链总管摘要（per-ticket 环列表；**报告/看板/存档不只写旧 managerSessionId**）。
 *
 * 返回 `{mode, rings, currentRing, currentManagerSessionId, currentManagerName, archiveRings}`：
 *  - 非 per-ticket（无 chain.managers）⇒ `{mode:'single', rings:[{ring:1,sessionId:chain.managerSessionId...}]}`；
 *  - per-ticket ⇒ 每环 `{ring,sessionId,name,archived,archivedAt}`，`currentRing`=cursor+1 的未归档总管。
 *
 * @param {object} chain
 * @returns {{mode:'single'|'per-ticket', rings:object[], currentRing:number, currentManagerSessionId:string,
 *   currentManagerName:string, archiveRings:number[]}}
 */
export function managerRingsSummaryOf(chain) {
  const empty = { mode: 'single', rings: [], currentRing: 1, currentManagerSessionId: '', currentManagerName: '', archiveRings: [] }
  try {
    const rows = normalizeChainManagers(chain)
    const cursor = Number.isInteger(chain?.cursor) ? chain.cursor : 0
    const currentRing = cursor + 1
    if (rows.length === 0) {
      const singleId = textOf(chain?.managerSessionId)
      const singleName = textOf(chain?.managerName)
      return {
        ...empty,
        rings: singleId === '' ? [] : [{ ring: 1, sessionId: singleId, name: singleName, archived: false }],
        currentManagerSessionId: singleId,
        currentManagerName: singleName,
      }
    }
    const rings = rows.map((row) => ({
      ring: row.ring,
      sessionId: row.sessionId,
      name: textOf(row.name),
      archived: textOf(row.archivedAt) !== '',
      ...(textOf(row.archivedAt) === '' ? {} : { archivedAt: textOf(row.archivedAt) }),
      ...(textOf(row.registeredAt) === '' ? {} : { registeredAt: textOf(row.registeredAt) }),
    }))
    const current = rings.find((row) => row.ring === currentRing && row.archived !== true) ?? rings.find((row) => row.archived !== true)
    return {
      mode: 'per-ticket',
      rings,
      currentRing,
      currentManagerSessionId: current?.sessionId ?? '',
      currentManagerName: current?.name ?? '',
      archiveRings: rings.map((row) => row.ring),
    }
  } catch {
    return empty
  }
}

/** 链总管摘要的一行人读文本（存档/报告共用；per-ticket 列出各环）。 */
export function managerRingsLineOf(chain) {
  const summary = managerRingsSummaryOf(chain)
  if (summary.mode === 'per-ticket') {
    const parts = summary.rings.map((row) => `r${row.ring}=${row.sessionId}${row.name === '' ? '' : `(${row.name})`}${row.archived === true ? `[archived@${row.archivedAt ?? '?'}]` : ''}`)
    return `per-ticket 各环总管：${parts.join('；') || '（无）'}（当前环 r${summary.currentRing}=${summary.currentManagerSessionId || '（缺）'}）`
  }
  return `总管会话：${summary.currentManagerSessionId || '（无）'}`
}

/**
 * 取某环的当前总管（per-ticket；未注册 ⇒ undefined）。
 * 匹配优先级：`ring` 精确 → 链内 ticketId 反推的环号；归档行仍返回（调用方按 archivedAt 判定）。
 * @param {object} chain
 * @param {number} ring 1-based
 * @returns {{ring:number, sessionId:string, name?:string, registeredAt?:string, archivedAt?:string}|undefined}
 */
export function ringManagerOf(chain, ring) {
  try {
    const rows = normalizeChainManagers(chain)
    const ringNo = Number.isInteger(ring) && ring > 0 ? ring : undefined
    if (ringNo === undefined) return undefined
    return rows.find((row) => row.ring === ringNo)
  } catch {
    return undefined
  }
}

/** per-ticket：链创建后通知秘书「先建第 1 环总管并注册；后续环到票前再建/注册下一环」（给建议名 + 工具名）。 */
function buildChainManagersSetNotice(chain, options = {}) {
  try {
    const chainId = textOf(chain?.id) || '?'
    const ringCount = Number.isInteger(options?.ringCount) && options.ringCount > 0
      ? options.ringCount
      : (plannedRingTotalOf(chain) ?? 0)
    const names = []
    for (let ring = 1; ring <= Math.max(1, ringCount); ring += 1) names.push(perTicketManagerNameOf(chain, ring))
    // 早期版本 R6：惰性登记文案（先建第 1 环；后续环到票前再建/注册下一环）。
    return `【per-ticket 轮换】链 ${chainId} 已创建（${ringCount} 环，每环独立总管）。**先建第 1 环总管并注册**：subagent(name="${names[0]}") → superagent_chain_managers_set({chainId:"${chainId}", managers:[{ring:1,sessionId,name:"${names[0]}"}]})；**后续环到票前再建/注册下一环**（不必一次建满；未注册/缺环 ⇒ 该环票保持 queued + 通知，不会 failed；注册后插件自动补派当环并注入状态卡）。建议名：${names.join(' / ')}（DSH 名字限 1–32 位小写字母/数字/连字符）。`
  } catch {
    return '【per-ticket 轮换】链已创建：请先建第 1 环总管并用 superagent_chain_managers_set 注册；后续环到票前再建/注册下一环。'
  }
}

/** per-ticket：当前环缺注册 ⇒ 通知秘书（票保持 queued，不得 failed）。 */
function buildChainManagersMissingNotice(chain, ring, options = {}) {
  const chainId = textOf(chain?.id) || '?'
  const ringNo = Number.isInteger(ring) && ring > 0 ? ring : 1
  const name = perTicketManagerNameOf(chain, ringNo)
  const ticketId = textOf(options?.ticketId)
  return `【per-ticket 缺环总管】链 ${chainId} 第 ${ringNo} 环${ticketId !== '' ? `（工单 ${ticketId}）` : ''}未注册总管 ⇒ 该环保持 queued + 已通知秘书。请先 subagent(name="${name}") 再用 superagent_chain_managers_set({chainId:"${chainId}", managers:[{ring:${ringNo}, sessionId, name:"${name}"}]}) 注册；注册后插件自动补装总管面并派单/注入状态卡。`
}

/**
 * per-ticket：换人交接「状态卡」（环推进时注入下一环总管，保证换人不丢状态）。
 * @param {object} chain
 * @param {{ring:number, total?:number, nextTicketId?:string, prevTicketId?:string, prevSummary?:string,
 *   resultPointer?:string, followups?:Array<object>, installGate?:object, ctxInjectNote?:string}} context
 *   `ctxInjectNote`（C 环 ci-ring-handoff-inject）：可选一行「本环 ctx 注入摘要」——
 *   正文由 `context-inject.js#prepareRingContextInjection` + **单一投递** `deliverManagerCtxInjection`
 *   （既有通知漏斗 notifyLead + driver 原语）**单独**投环总管（400K，键含 ring）；本卡只附
 *   bytes/truncated/digest/sha/指针摘要；多义/非 mapping ⇒ 卡上可见 skip（reason+指针，⛔ 静默）。
 *   缺省（旧调用）输出逐字不变。
 * @returns {string}
 */
export function buildRingHandoffCard(chain, context = {}) {
  try {
    const chainId = textOf(chain?.id) || '?'
    const title = textOf(chain?.title)
    const ring = Number.isInteger(context?.ring) && context.ring > 0 ? context.ring : 1
    const total = Number.isInteger(context?.total) && context.total > 0
      ? context.total
      : plannedRingTotalOf(chain)
    const followups = Array.isArray(context?.followups) ? context.followups.filter(isObject).slice(0, 20) : []
    const pendingFollowups = followups.filter((row) => textOf(row.status) !== 'done')
    const lines = [
      `【per-ticket 状态卡 · 链 ${chainId}${title === '' ? '' : `「${title}」`}】你接手第 ${ring}/${total ?? '?'} 环。`,
      `- 账本指针：${textOf(context?.resultPointer) || `<workspace>/${SUPERAGENT_DIR}/state.json chains/${chainId}`}`,
      `- 上一环：${textOf(context?.prevTicketId) || '（无/链首环）'}${textOf(context?.prevSummary) === '' ? '' : `｜结果：${textOf(context.prevSummary).slice(0, 300)}`}`,
      `- 本环工单：${textOf(context?.nextTicketId) || '（未定）'}（插件会自动派执行者；你负责审阅与放行）`,
      // 2026-12-07（authz 记录批 R4 / lead D4）：可选一行「授权等级 + 仍要问」（缺省 '' ⇒ 旧卡逐字不变）。
      ...(textOf(context?.authzLine) === '' ? [] : [textOf(context.authzLine)]),
      `- 未决 followups：${pendingFollowups.length} 条${pendingFollowups.length > 0 ? `（${pendingFollowups.slice(0, 5).map((row) => textOf(row.content).slice(0, 40)).join('；')}）` : ''}`,
      // 环3 F6：可选一行 ctx 注入指针（仅当调用方给出；缺省旧卡逐字不变）。
      ...(textOf(context?.ctxInjectNote) === '' ? [] : [textOf(context.ctxInjectNote)]),
      `- 必读：项目计划/口径/delivery/本环任务说明；审阅请用 superagent_review（链工单必须带 compliance）。你只负责本环，⛔ 不手改 state.json、不自行 spawn 子代理。`,
    ]
    if (isObject(context?.installGate) && textOf(context.installGate.state) === 'pending') {
      lines.push('- ⚠ 安装审批门处于 pending：链已暂停 awaiting-install-approval，等用户批准安装+重启后由秘书 chain_start 恢复。')
    }
    return lines.join('\n')
  } catch {
    return '【per-ticket 状态卡】链/账本指针见 .superagent/state.json；你负责本环审阅，⛔ 不手改 state、不自行 spawn 子代理。'
  }
}

/**
 * per-chain 模式下的派单候选选择（纯函数）。
 *
 * 候选已由调用方按工作区校验/已归档过滤（见 index.js `createManagerAssigner`）。
 *
 * 强轮换口径（lead 早期 复审打回裁定）：
 *  - 精确名候选（`row.name === ticket.managerName`，**不限 via：tree/registry/roster/冷候选均可**）⇒ assign
 *    （早期版本 C13：注册表/冷候选精确名可派；archived/跨区/无面由调用方过滤与派单门负责）；
 *  - R2（T-20261205-668）：精确名选择改走单一纯核心 `pickManagerCandidateOf` —— 同名多候选**恰好 1 个 live**
 *    ⇒ 选 live；否则 `manager-name-ambiguous` ⇒ **queued（不 failed、⛔ 静默选旧行）** + nextActions；
 *  - 未见精确名时**默认 queue**（`manager-spawn-required` + 通知秘书），**即使 candidates 里有健康既有总管
 * 也不回落**——回退信号必须来自显式的「真实创建/解析尝试失败」（`attemptFailed===true`），
 *    ⛔ 不得由「存在候选」推断（插件不自建 subagent ⇒ 生产通常无真实尝试，仅测试/未来调用方注入）；
 *  - `attemptFailed===true` 且存在健康候选 ⇒ fallback-reuse（trace + 通知）；
 *  - 无候选（无论是否尝试失败）⇒ queue。
 *
 * @param {{rotation?: string, managerName?: string, candidates?: object[],
 *   attemptFailed?: boolean, attemptError?: string}} input
 *   candidates: `[{id, name, via:'tree'|'registry'|'roster', channel, ...}]`（保持 managerCandidates 顺序）
 *   attemptFailed: 仅当**真实发生**过创建/解析新总管的尝试且失败时为 true（缺省 false）
 *   attemptError: 尝试失败错误码（如 name-conflict/roster-limit），供 trace/通知
 * @returns {{action:'assign'|'fallback-reuse'|'queue'|'missing', candidate?:object,
 *   reason:string, queueReason?:string, wantedName:string, attemptFailed:boolean, attemptError:string}}
 */
export function selectManagerCandidate(input = {}) {
  const i = isObject(input) ? input : {}
  // 早期版本 / 0.6.31 Ring2 ⑲：per-ticket 的链级派单票沿用 per-chain 语义（环级总管注册单独走 chain.managers）。
  const rotation = assignmentRotationOf(i.rotation)
  const wantedName = textOf(i.managerName) === '' ? 'manager' : textOf(i.managerName)
  const candidates = Array.isArray(i.candidates) ? i.candidates.filter(isObject).filter((row) => textOf(row.id) !== '') : []
  // 强轮换：显式「尝试失败」信号（不得从 candidates 存在与否推断）。
  const attemptFailed = i.attemptFailed === true
  const attemptError = textOf(i.attemptError)
  const base = { wantedName, attemptFailed, attemptError }

  if (rotation === 'reuse') {
    // reuse = 现行为：按 managerCandidates 排序取第一个候选（精确名 → 注册表 → 树名）。
    if (candidates.length > 0) return { ...base, action: MANAGER_SELECT_ACTIONS.assign, candidate: candidates[0], reason: 'reuse-first-candidate' }
    return { ...base, action: MANAGER_SELECT_ACTIONS.missing, reason: 'manager-missing' }
  }

  // 早期版本 C13：
  // 旧实现只接受 `via==='tree'` 的精确名候选 ⇒ 名字已精确匹配的 registry / 冷候选（via=registry/roster）
  // 也被判 queue（真机 `manager dispatch queued ... matched=1 assigned=0` 根因）。
  // 现在：**精确名匹配接受任意来源**；archived / 跨工作区 / 无面等约束由调用方
  // `validateCandidates`（archived+跨区过滤）与派单前补装门（无面不派单）负责，语义不放宽。
  // reuse 语义（上方分支）与「未尝试失败不回落旧总管」口径保持不变。
  // R2（T-20261205-668）：per-chain 精确名分支改用**单一纯核心**（live 优先；同名多候选且无唯一 live
  // ⇒ fail-closed ⇒ 票保持 queued，⛔ 静默选旧行）。reuse 分支（上方）保持现状不动。
  const picked = pickManagerCandidateOf(candidates, { wantedName })
  if (picked.ok === true) {
    return {
      ...base,
      action: MANAGER_SELECT_ACTIONS.assign,
      candidate: picked.candidate,
      reason: picked.source === 'live:tree' ? 'per-chain-tree-match' : 'per-chain-exact-name-match',
    }
  }
  if (picked.code === MANAGER_NAME_AMBIGUOUS) {
    return {
      ...base,
      action: MANAGER_SELECT_ACTIONS.queue,
      reason: 'per-chain-name-ambiguous',
      queueReason: MANAGER_QUEUE_REASONS.spawnRequired,
      ambiguous: {
        code: picked.code,
        candidates: picked.candidates,
        nextActions: picked.nextActions,
        message: picked.message,
      },
    }
  }

  // 强轮换：未见精确 tree 名 ⇒ 默认 queued（即使有健康既有候选也不静默回落）；
  // 仅「真实创建/解析尝试失败 + 有健康候选」才允许回落 reuse。
  if (attemptFailed === true && candidates.length > 0) {
    return {
      ...base,
      action: MANAGER_SELECT_ACTIONS.fallbackReuse,
      candidate: candidates[0],
      reason: 'per-chain-spawn-attempt-failed-fallback-reuse',
    }
  }
  return {
    ...base,
    action: MANAGER_SELECT_ACTIONS.queue,
    reason: attemptFailed === true ? 'per-chain-spawn-attempt-failed-no-candidate' : 'per-chain-spawn-required',
    queueReason: MANAGER_QUEUE_REASONS.spawnRequired,
  }
}

/**
 * 通知秘书：per-chain 票 queued，需要先建哪个总管（文案含名字 + 创建顺序 + 强轮换不回退说明）。
 *
 * @param {object} ticket
 * @param {object} [extra] `{reason?:string, managerName?:string, attemptError?:string}`
 * @returns {string} 单条通知文本（≤300 字，notifier 会再截断）
 */
export function buildManagerSpawnRequiredNotice(ticket, extra = {}) {
  const id = isObject(ticket) ? textOf(ticket.id) || '?' : '?'
  const name = isObject(extra) && textOf(extra.managerName) !== ''
    ? textOf(extra.managerName)
    : perChainManagerNameOf(ticket)
  const reason = isObject(extra) ? textOf(extra.reason) : ''
  const attemptError = isObject(extra) ? textOf(extra.attemptError) : ''
  const attemptLine = attemptError === ''
    ? '未检测到"创建尝试失败"信号，不会静默回落旧总管。'
    : `上次创建尝试失败（${attemptError}），且无健康既有总管可回落。`
  // R2（T-20261205-668）：同名歧义（无唯一 live）⇒ 显式回显候选 + nextActions（缺省不改变旧文案）。
  const ambiguousCandidates = isObject(extra) && Array.isArray(extra.ambiguousCandidates)
    ? extra.ambiguousCandidates.filter(isObject)
    : []
  const ambiguousLine = ambiguousCandidates.length >= 2
    ? `检测到同名总管 ${name} 有 ${ambiguousCandidates.length} 个不同会话候选（${ambiguousCandidates.map((row) => textOf(row.sessionId) || '?').join(' / ')}），无法唯一判定（manager-name-ambiguous）⇒ 票保持 queued。请显式指定：manager=<sessionId>（或先清理/归档同名旧行后重试）。`
    : ''
  const nextActions = isObject(extra) && Array.isArray(extra.nextActions)
    ? extra.nextActions.filter((line) => typeof line === 'string' && line !== '')
    : []
  const nextLine = nextActions.length === 0 ? '' : `下一步：${nextActions.join('；')}。`
  return `排链工单 ${id} 保持 queued（${reason || MANAGER_QUEUE_REASONS.spawnRequired}）：per-chain 轮换需要先建总管 ${name}——${attemptLine}${ambiguousLine}${nextLine}请先 subagent(name="${name}")，再 superagent_ticket_create(route:"manager", manager="${name}")；建好后插件会在 agent/created 自动补装总管面并派单。`
}

/**
 * 早期版本 C3：通知秘书「票/链引用的总管已被归档」⇒ 强轮换接管。
 * 与 spawn-required 的区别：这里**明确告知之前的总管已归档**（不再只表现旧回合 blocked），
 * 要求新建总管接管；⛔ 不静默复用已归档会话（插件也不会把它当候选）。
 * @param {object} ticket
 * @param {{managerName?:string, archivedSessionId?:string, ring?:number, chainId?:string}} [extra]
 * @returns {string}
 */
export function buildManagerArchivedNotice(ticket, extra = {}) {
  const id = isObject(ticket) ? textOf(ticket.id) || '?' : '?'
  const e = isObject(extra) ? extra : {}
  const name = textOf(e.managerName) !== '' ? textOf(e.managerName) : perChainManagerNameOf(ticket)
  const archivedId = textOf(e.archivedSessionId)
  const ringLine = Number.isInteger(e.ring) && e.ring > 0 ? `第 ${e.ring} 环` : ''
  return `排链工单 ${id} 保持 queued（${MANAGER_QUEUE_REASONS.archivedManager}）：${ringLine}原总管会话${archivedId === '' ? '' : ` ${archivedId}`}已被归档（critical 告警已写 watchdog/看板）⇒ 强轮换接管，需新建总管 ${name}。请先 subagent(name="${name}")，再 superagent_ticket_create(route:"manager", manager="${name}")（或对该票 superagent_ticket_retry）；⛔ 不要唤醒/复用已归档会话，也不要手改 state.json。`
}

/**
 * 早期版本 C4：通知秘书「派单空转」
 * （dispatcher `matched>0 assigned=0`）——以前只有 trace；现在退避重试 + 可见告警 + 明确下一步。
 * @param {object} ticket
 * @param {{managerName?:string, matched?:number, code?:string, retries?:number, delaysMs?:number[]}} [extra]
 * @returns {string}
 */
export function buildManagerDispatchEmptyNotice(ticket, extra = {}) {
  const id = isObject(ticket) ? textOf(ticket.id) || '?' : '?'
  const e = isObject(extra) ? extra : {}
  const name = textOf(e.managerName) !== '' ? textOf(e.managerName) : managerNameOfTicket(ticket)
  const matched = Number.isInteger(e.matched) && e.matched > 0 ? e.matched : 1
  const code = textOf(e.code) || 'no-candidate'
  const delays = Array.isArray(e.delaysMs) && e.delaysMs.length > 0 ? e.delaysMs : MANAGER_RETRY_DELAYS_MS
  const retries = Number.isInteger(e.retries) && e.retries >= 0 ? e.retries : delays.length
  return `派单空转告警：总管 ${name} 已就绪、匹配 ${matched} 张 queued 排链票但本次 assigned=0（原因=${code}）⇒ 已按 ${delays.map((ms) => `${ms}ms`).join('/')} 退避重试（≤${retries} 次）。票保持 queued（queuedReason 看板可见）。重试仍 0 ⇒ 检查总管面/工作区归属，或重建总管后对该票 superagent_ticket_retry。`
}

/** 通知秘书：派单前总管面补装失败（无面不派单，票保持 queued）。 */
export function buildManagerFaceUnavailableNotice(ticket, extra = {}) {  const id = isObject(ticket) ? textOf(ticket.id) || '?' : '?'
  const name = isObject(extra) && textOf(extra.managerName) !== ''
    ? textOf(extra.managerName)
    : managerNameOfTicket(ticket)
  const code = isObject(extra) ? textOf(extra.code) : ''
  return `排链工单 ${id} 保持 queued（${MANAGER_QUEUE_REASONS.faceUnavailable}）：总管 ${name} 的会话面补装失败${code === '' ? '' : `（${code}）`}，按「无面不派单」未投递。请重试、或重建/唤醒该总管后重新派单；看板可见 queued 原因。`
}

/**
 * trace/通知：per-chain「新总管创建尝试失败 ⇒ 回落 reuse 健康既有总管」的说明。
 * 强轮换口径：**仅在"真实尝试失败"时才允许回落**；未尝试时不得静默复用旧总管（那些情形走 queued 通知）。
 */
export function buildManagerRotationFallbackNotice(ticket, extra = {}) {
  const id = isObject(ticket) ? textOf(ticket.id) || '?' : '?'
  const wanted = isObject(extra) && textOf(extra.managerName) !== '' ? textOf(extra.managerName) : perChainManagerNameOf(ticket)
  const actual = isObject(extra) && textOf(extra.fallbackName) !== '' ? textOf(extra.fallbackName) : managerNameOfTicket(ticket)
  const reason = isObject(extra) ? textOf(extra.reason) : ''
  const attemptError = isObject(extra) ? textOf(extra.attemptError) : ''
  const why = attemptError !== '' ? `创建尝试失败（${attemptError}）` : `创建尝试失败（${reason || 'attempt-failed'}）`
  return `排链工单 ${id}：per-chain 新总管 ${wanted} ${why} ⇒ 按秘书强轮换口径回落 reuse 健康既有总管 ${actual}（仅在"真实尝试失败"时允许回落；未尝试不会静默复用旧总管）。若确需轮换，请先 subagent(name="${wanted}") 再建票。`
}

// ---------------------------------------------------------------------------
// G2b-2（概念收敛批 R4）：per-chain 总管上下文**动态轮换执行面**的纯逻辑
//   —— 环边界判据 / 派发闸判据（同源）、hold 原因、通知文案与幂等键。
//   约束：纯函数、零 IO、永不抛；⛔ 建 agent、⛔ 改 state（落账由 apply/flow 既有通道做）。
// ---------------------------------------------------------------------------

/** 阈值缺省（与 `manager-context-guard.js#MANAGER_CONTEXT_GUARD_DEFAULTS` 同值；本模块 ⛔ import 以免循环）。 */
const ROTATE_DEFAULT_THRESHOLDS = Object.freeze({ checkpointRatio: 0.5, rotateRatio: 0.6 })

/** 阈值归一（0<ratio<1；`checkpoint >= rotate` ⇒ 整组回退默认对；与 guard 同口径）。 */
function normalizeRotateThresholds(input) {
  const source = isObject(input) ? input : {}
  const pick = (value, fallback) => (typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 1 ? value : fallback)
  let checkpointRatio = pick(source.checkpointRatio, ROTATE_DEFAULT_THRESHOLDS.checkpointRatio)
  let rotateRatio = pick(source.rotateRatio, ROTATE_DEFAULT_THRESHOLDS.rotateRatio)
  if (!(checkpointRatio < rotateRatio)) {
    checkpointRatio = ROTATE_DEFAULT_THRESHOLDS.checkpointRatio
    rotateRatio = ROTATE_DEFAULT_THRESHOLDS.rotateRatio
  }
  return { checkpointRatio, rotateRatio }
}

/**
 * 票在链内的环号（1-based；以 `chain.ticketIds` 顺序为准；未知 ⇒ 1）。
 *
 * **权威定义在此**（S13 收敛）：`apply-wire-4.js` / `per-ticket.js` / `flow-core.js` 一律 import 本函数，
 * ⛔ 不得内联第二份、⛔ 不得复制函数体（原「同口径但 ⛔ 不导出」的说法正是 4 份实现的成因，2026-12-04 撤销）。
 * 入参语义：内部 `textOf`（`status-normalize.js:202`，trim 版，非串 ⇒ ''）⇒ 调用方传**原始 id** 即可。
 */
export function ringIndexOfTicketOf(chain, ticketId) {
  try {
    const ids = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
    const index = ids.indexOf(textOf(ticketId))
    return index >= 0 ? index + 1 : 1
  } catch {
    return 1
  }
}

/**
 * G2b-2：某环「已注册且未归档」的总管行（`chain.managers[ring]`；纯函数）。
 * 归档行不算注册（与 per-ticket 派发闸 `ringManagerDispatchGateOf` 同口径）。
 * @param {object} chain
 * @param {number} ring 1-based
 * @returns {{ring:number, sessionId:string, name?:string}|undefined}
 */
export function registeredRingManagerOf(chain, ring) {
  if (!(Number.isInteger(ring) && ring > 0)) return undefined
  try {
    const row = normalizeChainManagers(chain).find((item) => item.ring === ring)
    if (!isObject(row)) return undefined
    return textOf(row.archivedAt) === '' ? row : undefined
  } catch {
    return undefined
  }
}

/**
 * G2b-2：**per-chain 待注册闸**（纯函数；环边界判定与派发闸共用同一判据 = P0-1）。
 *
 *  - rotation 非 per-chain（per-ticket / reuse / 非法值）⇒ `applies:false, ok:true`（零行为变化）；
 *  - `usage` 不可得（未给 / available!==true / ratio 非有限数）⇒ **不换人**（不可得 ≠ 需换人）；
 *  - `ratio < rotateRatio` ⇒ 放行；
 *  - `ratio >= rotateRatio` 且该环**已注册未归档** ⇒ 放行（新总管已就位）；
 *  - `ratio >= rotateRatio` 且该环**未注册** ⇒ `ok:false` + `queuedReason=manager-spawn-required`（**不 failed**）。
 *
 * @param {{chain?:object, rotation?:string, ticketId?:string, usage?:object, thresholds?:object}} [input]
 * @returns {{ok:boolean, applies:boolean, ring:number, code?:string, queuedReason?:string,
 *   managerSessionId?:string, ratio?:number, rotateRatio?:number, skipped?:string}}
 */
export function perChainRotateHoldGateOf(input = {}) {
  const i = isObject(input) ? input : {}
  const chain = isObject(i.chain) ? i.chain : undefined
  const ring = chain === undefined ? 0 : ringIndexOfTicketOf(chain, textOf(i.ticketId))
  if (chain === undefined) return { ok: true, applies: false, ring }
  if (isPerChainRotation(i.rotation) !== true) return { ok: true, applies: false, ring }
  const usage = isObject(i.usage) ? i.usage : undefined
  const ratio = usage?.available === true && typeof usage.ratio === 'number' && Number.isFinite(usage.ratio) ? usage.ratio : undefined
  if (ratio === undefined) return { ok: true, applies: false, ring, skipped: 'usage-unavailable' }
  const thresholds = normalizeRotateThresholds(i.thresholds)
  if (ratio < thresholds.rotateRatio) return { ok: true, applies: true, ring, ratio, rotateRatio: thresholds.rotateRatio }
  const registered = registeredRingManagerOf(chain, ring)
  if (registered !== undefined) {
    return { ok: true, applies: true, ring, ratio, rotateRatio: thresholds.rotateRatio, managerSessionId: textOf(registered.sessionId) }
  }
  return {
    ok: false,
    applies: true,
    ring,
    code: MANAGER_ROTATE_HOLD_QUEUE_REASON,
    queuedReason: MANAGER_ROTATE_HOLD_QUEUE_REASON,
    ratio,
    rotateRatio: thresholds.rotateRatio,
  }
}

/** G2b-2：动态轮换通知幂等键（`chainId+ring+reason`；同链同环同原因只通知 1 行）。 */
export function managerRotateNoticeKeyOf(chainOrId, ring, reason = MANAGER_CONTEXT_ROTATE_REASON) {
  try {
    const rawId = typeof chainOrId === 'string'
      ? chainOrId
      : (isObject(chainOrId) && typeof chainOrId.id === 'string' ? chainOrId.id : '')
    const chainId = textOf(rawId) || '?'
    const ringNo = Number.isInteger(ring) && ring > 0 ? ring : 1
    return `${chainId}|r${ringNo}|${textOf(reason) || MANAGER_CONTEXT_ROTATE_REASON}`
  } catch {
    return `?|r1|${MANAGER_CONTEXT_ROTATE_REASON}`
  }
}

/**
 * G2b-2：通知秘书「per-chain 总管上下文达换人阈值 ⇒ 下一环已 hold，请建新总管并注册」（单行纯文本）。
 * 含 ratio / 阈值 / 建议名 `manager-<链短号>-r<下环号>` / 步骤 subagent→chain_managers_set / 幂等键。
 * ⛔ 插件不自建总管；⛔ 不改链/票状态。
 * @param {object} chain
 * @param {{ring?:number, ticketId?:string, ratio?:number|null, thresholds?:object, trigger?:string}} [extra]
 * @returns {string}
 */
export function buildManagerRotateNotice(chain, extra = {}) {
  try {
    const e = isObject(extra) ? extra : {}
    const chainId = textOf(chain?.id) || '?'
    const ringNo = Number.isInteger(e.ring) && e.ring > 0 ? e.ring : (Number.isInteger(chain?.cursor) ? chain.cursor + 1 : 1)
    const name = perTicketManagerNameOf(chain, ringNo)
    const thresholds = normalizeRotateThresholds(e.thresholds)
    const ticketId = textOf(e.ticketId)
    const key = managerRotateNoticeKeyOf(chain, ringNo)
    const hasRatio = typeof e.ratio === 'number' && Number.isFinite(e.ratio)
    const ratioLabel = hasRatio
      ? `总管上下文 ${Math.round(e.ratio * 1000) / 10}% ≥ 换人阈值 ${Math.round(thresholds.rotateRatio * 100)}%`
      : `总管上下文达换人阈值（读数不可得，默认 ${Math.round(thresholds.rotateRatio * 100)}%）`
    return `【总管上下文动态轮换】链 ${chainId} 第 ${ringNo} 环${ticketId === '' ? '' : `（工单 ${ticketId}）`}已 hold：${ratioLabel}（检查点 ${Math.round(thresholds.checkpointRatio * 100)}%）⇒ 插件不会把下一环交给旧总管（该环保持 queued，不 failed）。请：① subagent(name="${name}", description="总管：第 ${ringNo} 环", prompt=总管启动单) 建新总管；② superagent_chain_managers_set({chainId:"${chainId}", managers:[{ring:${ringNo}, sessionId, name:"${name}"}]}) 注册；注册后插件自动补派该环并注入状态卡。幂等键 ${key}。`
  } catch {
    return '【总管上下文动态轮换】总管上下文达换人阈值 ⇒ 下一环已 hold（queued，不 failed）；请建新总管并用 superagent_chain_managers_set 注册。'
  }
}
