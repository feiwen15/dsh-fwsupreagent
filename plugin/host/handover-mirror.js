/**
 * handover-mirror.js — handover 后**旧子会话报告/回复抄送新会话**（交接镜像登记 + 镜像投递 + 周期收口）。
 *
 * 授权：`docs/授权范围-2026-12-02-handover子会话路由.md` H2（②镜像投递 / ⑤周期结束收口）。
 * 用户原话：「子会话把自己任务干完，期间所有回复至少复制给新会话一份。然后全部旧子会话
 * 生命周期结束，新会话自建子会话，就算 handover 周期结束了。」
 *
 * ## 三条硬口径（授权文档 §二）
 *  1. **只增**：登记行只写 `state.handoverMirrors`（**新增顶层键**；`state.schemaVersion` 仍=3，⛔ bump/迁移）。
 *     旧账本缺该键 ⇒ 读侧 `[]`（fail-soft，不 migrate）；脏行读取时归一/跳过（⛔ 不抛）。
 *  2. **fail-soft**：全链路永不抛；投不到不阻塞原流程（采集方拿到 `{ok:false,code}` 直接忽略，只 trace）。
 *  3. **幂等**：消息 id 唯一键 `<chainId>:<kind>:<safeKey>`；投递前查登记行 `deliveredKeys` 命中即跳过，
 *     投递成功后记键 ⇒ 同一消息只投一次。
 *
 * ## 不打扰（⛔ 起轮/⛔ 改业务状态）
 *  - 投递只用 `agent.inject`（A 通道 = 既有 inbox→pre-step，**只入 next-step inbox，不起轮**）；
 *  - **⛔ 不用 steer**（steer 会打断新会话当前轮）；非 live ⇒ `skipped`，**⛔ 冷唤醒/resume/followup**；
 *  - 不写票/链任何业务字段（只写本模块自己的登记行）。
 *
 * ## 抄送判定（避免重复与噪音）
 *  - 消息的**原投递目标 === 新会话** ⇒ 已可见，不抄送（`already-visible`）；
 *  - 原目标是旧树（旧环总管/旧 lead）⇒ 抄送（这正是授权文档要补的缺口）；
 *  - 无从判定（旧账本/无目标）⇒ 抄送（授权口径「**至少**一份」优先）。
 *
 * ## 周期结束（收口）
 *  - **权威收口**：链终态 ⇒ `closeByChain(chainId,'chain-terminal')`（既有清理点 `flow-core.js#cleanupManagerChain`
 *    调用，⛔ 不新增 timer）；
 *  - **惰性收口**：采集/开行前若「旧会话集合全部 ∈ 归档 ∪ 非 live」或「链已终态」⇒ 关闭（⛔ 新机制）；
 *  - **被取代**：同链再次 handover（新 from→新 to）不关旧行，**双写**——旧批次的报告对新旧两个新会话都要可见；
 *    同 from→to 重复 handover ⇒ 不新增行、不重置投递簿记（`changed:false` 语义不受影响）；
 *  - 关闭后采集入口直接 `{ok:true,skipped:'mirror-closed'}`、**零投递**；重复关闭 no-op。
 *
 * ⛔ 边界：不写 events（不新增事件 kind，审计走 trace + 登记行自身状态）；零宿主 SDK import；
 * 只依赖 node 内建 + 两个**纯函数** host 模块（chain-authority / injection-source；无 IO），便于单测与静态锚。
 */

import { effectiveChainOwnerOf } from './chain-authority.js'
import { ensureInjectionMark } from './injection-source.js'

/** state 顶层键（新增；⛔ 不改 schemaVersion）。 */
export const HANDOVER_MIRROR_STATE_KEY = 'handoverMirrors'

/** 镜像消息 id 前缀（单一来源；测试/审计对账用）。 */
export const HANDOVER_MIRROR_MESSAGE_PREFIX = 'superagent:handover-mirror:'

/** 登记行状态。 */
export const HANDOVER_MIRROR_STATUS = Object.freeze({
  /** 交接周期进行中：旧子会话报告/回复持续抄送新会话。 */
  ACTIVE: 'active',
  /** 已收口：不再投递（重复关闭 no-op）。 */
  CLOSED: 'closed',
})

/** 收口原因（closedReason）。 */
export const HANDOVER_MIRROR_CLOSE_REASONS = Object.freeze({
  /** 链终态（权威收口点 = cleanupManagerChain）。 */
  CHAIN_TERMINAL: 'chain-terminal',
  /** 旧子会话集合全部归档/非 live（惰性收口）。 */
  OLD_SESSIONS_ENDED: 'old-sessions-ended',
  /** 链已终态但未走 cleanupManagerChain（如 chain_stop；惰性可见）。 */
  CHAIN_INACTIVE: 'chain-inactive',
  /** 旧集合为空（无旧子会话可抄送）。 */
  EMPTY: 'no-old-sessions',
  /** 取票/快照失败 ⇒ **不猜**：登记保留 active + `resolution:'unresolved'` 待人工（⛔ 不按「无旧会话」收口）。 */
  UNRESOLVED: 'old-sessions-unresolved',
})

/** 登记行有界：旧会话集合 / 投递键簿记上限（⛔ 无界膨胀）。 */
export const HANDOVER_MIRROR_MAX_OLD_IDS = 100
/** 投递键簿记上限（保留最近 N 条；溢出丢最旧——极端下只可能重复投一次，不丢新消息）。 */
export const HANDOVER_MIRROR_MAX_DELIVERED_KEYS = 200
/** 登记行保留上限（超出丢最旧的已关闭行；active 行优先保留）。 */
export const HANDOVER_MIRROR_MAX_ROWS = 20
/** 镜像正文上限（字符；有界，⛔ 异常长报告炸新会话上下文）。 */
export const HANDOVER_MIRROR_MAX_CHARS = 1200

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 字符串归一（非字符串 ⇒ ''；去首尾空白）。 */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 单行归一（空白折叠）。 */
function singleLineOf(value) {
  return textOf(value).replace(/\s+/gu, ' ')
}

/** 正文归一：去 CR、压空行（保留换行，报告可读），再按上限截断。 */
function bodyOf(value, maxChars = HANDOVER_MIRROR_MAX_CHARS) {
  const raw = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
  const text = raw.replace(/\r\n?/gu, '\n').replace(/\n{3,}/gu, '\n\n').trim()
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`
}

/** 幂等键安全化：只留 `[A-Za-z0-9_.:-]`，其余（含 `:` 冲突）→ `_`；保证段可拆且稳定。 */
function safeKeyOf(value) {
  return singleLineOf(value).replace(/[^A-Za-z0-9_.-]/gu, '_')
}

/**
 * 镜像唯一键（登记行主键）：`<chainId>:<toSessionId>`。
 * 同链同目标 ⇒ 同一行（重复 handover 幂等不新增）；同链换目标 ⇒ 新行（旧行保留双写，见模块头）。
 * R1b-2：scope-only 多链 = **每链一行**（`chainId` 天然区分）；同链同 `toSessionId` 幂等（⛔ 键结构不变）。
 *
 * @param {{chainId?:string, toSessionId?:string}} [input]
 * @returns {string} 键（缺段用空串，⛔ 猜补）
 */
export function mirrorKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  return `${safeKeyOf(i.chainId)}:${safeKeyOf(i.toSessionId)}`
}

/**
 * 消息唯一键（登记行 `deliveredKeys` 内）：`<chainId>:<kind>:<safeKey>`。
 *
 * @param {{chainId?:string, kind?:string, key?:string}} [input]
 * @returns {string}
 */
export function mirrorMessageKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  return `${safeKeyOf(i.chainId)}:${safeKeyOf(i.kind)}:${safeKeyOf(i.key)}`
}

/**
 * 消息 id（宿主会话日志 `user/message.id`；grep/对账用）。
 *
 * @param {{chainId?:string, kind?:string, key?:string}} [input]
 * @returns {string} `superagent:handover-mirror:<chainId>:<kind>:<safeKey>`
 */
export function mirrorMessageIdOf(input = {}) {
  return `${HANDOVER_MIRROR_MESSAGE_PREFIX}${mirrorMessageKeyOf(input)}`
}

/** 单条镜像的正文标题（逐字稳定；来源标记由 `ensureInjectionMark` 统一补，⛔ 冒充用户原文）。 */
const KIND_LABELS = Object.freeze({
  'worker-report': '执行者报告',
  'worker-ask': '执行者提问',
  'review-request': '审阅请求（I1）',
  'review-decision': '审阅裁决',
  'secretary-report': '终态报告',
})

/**
 * 镜像正文（**唯一构造点**）。
 *
 * 首行固定说明这是「旧子会话的抄送」而非新会话自己的任务；⛔ 不写成命令式要求新会话动手。
 *
 * @param {{kind?:string, ticketId?:string, fromSessionId?:string, body?:string, at?:string}} [input]
 * @returns {string} 多行文本（首部已带 `[子agent反馈]` 标记；≤ `HANDOVER_MIRROR_MAX_CHARS` + 头部）
 */
export function buildMirrorText(input = {}) {
  const i = isObject(input) ? input : {}
  const kind = singleLineOf(i.kind)
  // 原型键守卫：`kind` 是外部输入（采集方/旧账本），裸查表会命中 `__proto__`/`constructor` 等返回 Object/Function
  // ⇒ 必须 `Object.hasOwn` 先核自有键（与 `plugin/client.js` TRIGGER_TEXT_KEYS 同款收口；m102 r4-15 全仓扫描）。
  const label = Object.hasOwn(KIND_LABELS, kind) ? KIND_LABELS[kind] : (kind === '' ? '消息' : kind)
  const ticketId = singleLineOf(i.ticketId)
  const fromSessionId = singleLineOf(i.fromSessionId)
  const body = bodyOf(i.body)
  const head = `[交接镜像·只读抄送] 旧子会话 ${fromSessionId === '' ? '(未知)' : fromSessionId}${ticketId === '' ? '' : ` / ${ticketId}`} 的${label}已抄送至此会话（原流程照常）；⛔ 本行不是新任务，无需因它起活。`
  const text = `${head}\n---\n${body}`
  // 来源标记：子 agent 产出 ⇒ `[子agent反馈]`（⛔ code 冒充插件、⛔ user 冒充用户原文）。
  return ensureInjectionMark(text, 'subagent')
}

/**
 * 镜像消息形状（与 `handover-silent.js` 先例一致：v4 producer-owned kind）。
 *
 * @param {object} [input]
 * @returns {{id:string, role:'user', content:Array<{type:'text',text:string}>, source:{kind:'agent-message',form:'relay'}}}
 */
export function buildMirrorMessage(input = {}) {
  const i = isObject(input) ? input : {}
  return {
    id: mirrorMessageIdOf(i),
    role: 'user',
    content: [{ type: 'text', text: buildMirrorText(i) }],
    source: { kind: 'agent-message', form: 'relay' },
  }
}

/** 投递认领有效期（毫秒；超时未转正的认领视为失效 ⇒ 可重新认领，极端下最多重复投一次，⛔ 不永久吞消息）。 */
export const HANDOVER_MIRROR_CLAIM_TTL_MS = 5 * 60 * 1000

/** 目录归一：旧账本可能给 null/裸字符串/数组 ⇒ 总是返回新数组（fail-soft）。 */
function idsOf(value, max = HANDOVER_MIRROR_MAX_OLD_IDS) {
  const rows = Array.isArray(value) ? value : []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    const id = textOf(row)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    out.push(id)
    if (out.length >= max) break
  }
  return out
}

/** 字符串数组（投递键簿记；有界保留最近 N 条）。 */
function keysOf(value, max = HANDOVER_MIRROR_MAX_DELIVERED_KEYS) {
  const rows = Array.isArray(value) ? value.filter((row) => typeof row === 'string' && row !== '') : []
  return rows.length <= max ? [...rows] : rows.slice(rows.length - max)
}

/** 有效认领表（`{messageKey: at}`；丢弃超 TTL 的失效认领；⛔ 非对象/脏值 ⇒ 空）。 */
function claimsOf(row, at, max = HANDOVER_MIRROR_MAX_DELIVERED_KEYS) {
  const raw = isObject(row?.claimedKeys) ? row.claimedKeys : {}
  const nowMs = Date.parse(textOf(at))
  const out = {}
  let count = 0
  for (const [messageKey, claimedAt] of Object.entries(raw)) {
    const key = textOf(messageKey)
    if (key === '') continue
    const claimedMs = Date.parse(textOf(claimedAt))
    const expired = Number.isFinite(nowMs) && Number.isFinite(claimedMs) && nowMs - claimedMs > HANDOVER_MIRROR_CLAIM_TTL_MS
    if (expired) continue
    if (count >= max) break
    out[key] = textOf(claimedAt)
    count += 1
  }
  return out
}

/**
 * 归一一条登记行（**永不抛**；脏行 ⇒ null 由调用方跳过）。
 *
 * @param {unknown} row
 * @returns {object|null}
 */
export function normalizeMirrorRow(row) {
  if (!isObject(row)) return null
  const chainId = textOf(row.chainId)
  const toSessionId = textOf(row.toSessionId)
  const fromSessionId = textOf(row.fromSessionId)
  if (chainId === '' || toSessionId === '') return null
  const status = row.status === HANDOVER_MIRROR_STATUS.CLOSED ? HANDOVER_MIRROR_STATUS.CLOSED : HANDOVER_MIRROR_STATUS.ACTIVE
  const closedAt = textOf(row.closedAt)
  // 认领 TTL 以行自身 updatedAt 为参照（归一必须**幂等**：反复读写不得让同一认领在本次会话内过期）。
  const atForClaims = textOf(row.updatedAt) || textOf(row.openedAt) || new Date().toISOString()
  const claims = claimsOf(row, atForClaims)
  return {
    key: textOf(row.key) || mirrorKeyOf({ chainId, toSessionId }),
    chainId,
    toSessionId,
    ...(fromSessionId === '' ? {} : { fromSessionId }),
    ...(textOf(row.cursor) === '' ? {} : { cursor: textOf(row.cursor) }),
    ...(textOf(row.managerSessionId) === '' ? {} : { managerSessionId: textOf(row.managerSessionId) }),
    oldSessionIds: idsOf(row.oldSessionIds),
    // 旧集合解析状态（resolved/empty/unresolved）：区分「确无旧会话」与「取票失败」（B1；⛔ 缺省按 resolved 兼容旧行）。
    resolution: row.resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.EMPTY || row.resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED
      ? row.resolution
      : HANDOVER_MIRROR_OLD_SESSION_STATUS.RESOLVED,
    // R1b-2（D 展示面）：解析原因 + 缺失形状字段（只增；旧行缺省 ⇒ 不写键）。
    ...(textOf(row.resolutionReason) === '' ? {} : { resolutionReason: textOf(row.resolutionReason) }),
    ...(Array.isArray(row.shapeMissing) ? { shapeMissing: row.shapeMissing.filter((field) => typeof field === 'string' && field !== '').slice(0, 20) } : {}),
    ticketCount: Number.isInteger(row.ticketCount) && row.ticketCount >= 0 ? row.ticketCount : 0,
    // until 条件（只读声明；实际判定见 `oldSessionsEndedOf`，⛔ 不靠它做副作用）。
    until: isObject(row.until) ? { ...row.until } : undefined,
    status,
    openedAt: textOf(row.openedAt),
    updatedAt: textOf(row.updatedAt) || textOf(row.openedAt),
    ...(closedAt === '' ? {} : { closedAt }),
    ...(textOf(row.closedReason) === '' ? {} : { closedReason: textOf(row.closedReason) }),
    deliveredKeys: keysOf(row.deliveredKeys),
    // 投递认领（M-1：先认领后投递；超 TTL 自动失效，⛔ 不永久占位）。
    ...(Object.keys(claims).length === 0 ? {} : { claimedKeys: claims }),
    ...(Array.isArray(row.deliveredOrder) ? { deliveredOrder: row.deliveredOrder.filter((id) => typeof id === 'string' && id !== '').slice(0, HANDOVER_MIRROR_MAX_DELIVERED_KEYS) } : {}),
    deliveredCount: Number.isInteger(row.deliveredCount) && row.deliveredCount >= 0 ? row.deliveredCount : keysOf(row.deliveredKeys).length,
    skippedCount: Number.isInteger(row.skippedCount) && row.skippedCount >= 0 ? row.skippedCount : 0,
    ...(textOf(row.lastDeliveryAt) === '' ? {} : { lastDeliveryAt: textOf(row.lastDeliveryAt) }),
    ...(textOf(row.lastSkipCode) === '' ? {} : { lastSkipCode: textOf(row.lastSkipCode) }),
    ...(textOf(row.lastSkipAt) === '' ? {} : { lastSkipAt: textOf(row.lastSkipAt) }),
    ...(textOf(row.lastError) === '' ? {} : { lastError: textOf(row.lastError) }),
  }
}

/**
 * 读登记行列表（旧账本缺键/非数组 ⇒ `[]`；脏行跳过；⛔ 不抛）。**只读**，不改入参。
 *
 * @param {object} state
 * @returns {object[]}
 */
export function readMirrorRows(state) {
  try {
    const doc = isObject(state) ? state : {}
    const rows = doc[HANDOVER_MIRROR_STATE_KEY]
    if (!Array.isArray(rows)) return []
    const out = []
    for (const row of rows) {
      const normalized = normalizeMirrorRow(row)
      if (normalized !== null) out.push(normalized)
    }
    return out
  } catch {
    return []
  }
}

/** 按链取 active 登记行（多行 ⇒ 全返回：同链多次 handover 双写）。 */
function activeRowsOf(state, chainId) {
  const id = textOf(chainId)
  if (id === '') return []
  return readMirrorRows(state).filter((row) => row.chainId === id && row.status === HANDOVER_MIRROR_STATUS.ACTIVE)
}

/**
 * 本链登记行的**轻量指纹**（S1 并发漂移检测；只读，⛔ 无副作用）。
 *
 * 用于「读快照 → 事务内认领」之间比对：行集合/状态/已投键/认领键不一致 ⇒ 账本已被并发改写 ⇒ 本次不投。
 *
 * @param {object} state
 * @param {string} chainId
 * @returns {string}
 */
export function mirrorSignatureOf(state, chainId) {
  try {
    const id = textOf(chainId)
    const rows = readMirrorRows(state).filter((row) => row.chainId === id)
    return JSON.stringify(rows.map((row) => [
      row.key,
      row.status,
      row.deliveredKeys.join(','),
      Object.keys(row.claimedKeys ?? {}).join(','),
    ]))
  } catch {
    return ''
  }
}

/** 写入登记行列表（就地改 `state.handoverMirrors`；超上限丢最旧**已关闭**行，⛔ 丢 active）。 */
function writeMirrorRows(state, rows) {
  let list = Array.isArray(rows) ? rows : []
  if (list.length > HANDOVER_MIRROR_MAX_ROWS) {
    const excess = list.length - HANDOVER_MIRROR_MAX_ROWS
    const keep = []
    let dropped = 0
    for (const row of list) {
      if (dropped < excess && isObject(row) && row.status === HANDOVER_MIRROR_STATUS.CLOSED) {
        dropped += 1
        continue
      }
      keep.push(row)
    }
    list = keep.slice(-HANDOVER_MIRROR_MAX_ROWS)
  }
  state[HANDOVER_MIRROR_STATE_KEY] = list
  return list
}

/**
 * 开/更新镜像登记行（**在 handover 的 `withState` 事务内调用**；fail-soft —— 永不抛）。
 *
 * 幂等：同 `chain:to` 已有行 ⇒ 原地更新（不新增、**不重置** `deliveredKeys`）；已被惰性收口关闭的行
 * 且链仍活动 ⇒ 重新激活（同一批旧会话继续抄送）。
 *
 * @param {object} state live state 文档（就地修改）
 * @param {object} input `{chainId, toSessionId, fromSessionId, oldSessionIds, managerSessionId, until, cursor, at,
 *   resolution?, resolutionReason?, shapeMissing?}`（R1b-2：reason/shape 只增展示字段）
 * @returns {{ok:boolean, code?:string, created?:boolean, updated?:boolean, key?:string, row?:object, error?:string}}
 */
export function openMirrorInState(state, input = {}) {
  try {
    const i = isObject(input) ? input : {}
    if (!isObject(state)) return { ok: false, code: 'mirror/no-state' }
    const chainId = textOf(i.chainId)
    const toSessionId = textOf(i.toSessionId)
    if (chainId === '' || toSessionId === '') return { ok: false, code: 'mirror/bad-input' }
    const at = textOf(i.at) || new Date().toISOString()
    const key = mirrorKeyOf({ chainId, toSessionId })
    const oldSessionIds = idsOf(i.oldSessionIds)
    // B1：解析状态与取票数随行登记（`unresolved` ⇒ ⛔ 不按「无旧会话」收口，见 `oldSessionsEndedOf` / capture ③）。
    const resolution = i.resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.EMPTY || i.resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED
      ? i.resolution
      : HANDOVER_MIRROR_OLD_SESSION_STATUS.RESOLVED
    const ticketCount = Number.isInteger(i.ticketCount) && i.ticketCount >= 0 ? i.ticketCount : 0
    const rows = readMirrorRows(state)
    const index = rows.findIndex((row) => row.key === key)
    if (index < 0) {
      const opened = normalizeMirrorRow({
        key,
        chainId,
        toSessionId,
        fromSessionId: textOf(i.fromSessionId),
        cursor: Number.isInteger(i.cursor) ? String(i.cursor) : '',
        managerSessionId: textOf(i.managerSessionId),
        oldSessionIds,
        resolution,
        // R1b-2（D）：解析原因/缺失形状随行持久化（capture 读 `unresolved` 原因用；只增键）。
        ...(textOf(i.resolutionReason) === '' ? {} : { resolutionReason: textOf(i.resolutionReason) }),
        ...(Array.isArray(i.shapeMissing) ? { shapeMissing: i.shapeMissing } : {}),
        ticketCount,
        until: isObject(i.until) ? i.until : { kind: 'chain-terminal-or-old-sessions-ended' },
        status: HANDOVER_MIRROR_STATUS.ACTIVE,
        openedAt: at,
        updatedAt: at,
        deliveredKeys: [],
        deliveredCount: 0,
        skippedCount: 0,
      })
      rows.push(opened)
      writeMirrorRows(state, rows)
      return { ok: true, created: true, updated: false, key, row: opened }
    }
    const prior = rows[index]
    const reopen = prior.status === HANDOVER_MIRROR_STATUS.CLOSED
    // 解析状态只**升级**：`unresolved` 是「没取到」的证据，后续成功解析才可改写（⛔ 不因再次取票失败把 resolved 打回）。
    const nextResolution = resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED
      ? (prior.resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED ? HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED : prior.resolution)
      : resolution
    // 原因与状态同步「只升级」：resolved 行再遇 unresolved 快照时，reason/shape 不得被打回。
    const incomingReason = textOf(i.resolutionReason)
    const nextReason = (resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED && prior.resolution !== HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED)
      ? textOf(prior.resolutionReason)
      : incomingReason
    const incomingShapeMissing = Array.isArray(i.shapeMissing) ? i.shapeMissing : undefined
    const nextShapeMissing = (resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED && prior.resolution !== HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED)
      ? (Array.isArray(prior.shapeMissing) ? prior.shapeMissing : undefined)
      : incomingShapeMissing
    const merged = normalizeMirrorRow({
      ...prior,
      fromSessionId: textOf(i.fromSessionId) || prior.fromSessionId,
      ...(Number.isInteger(i.cursor) ? { cursor: String(i.cursor) } : {}),
      ...(textOf(i.managerSessionId) === '' ? {} : { managerSessionId: textOf(i.managerSessionId) }),
      // 旧集合取**并集**（同链再次 handover 时旧集合可能扩大；⛔ 丢已有 id 会漏抄送）。
      oldSessionIds: [...prior.oldSessionIds, ...oldSessionIds],
      resolution: nextResolution,
      ...(nextReason === '' ? {} : { resolutionReason: nextReason }),
      ...(Array.isArray(nextShapeMissing) ? { shapeMissing: nextShapeMissing } : {}),
      ticketCount: Math.max(prior.ticketCount ?? 0, ticketCount),
      until: isObject(i.until) ? i.until : prior.until,
      status: HANDOVER_MIRROR_STATUS.ACTIVE,
      updatedAt: at,
      ...(reopen ? { closedAt: '', closedReason: '' } : {}),
    })
    if (merged !== null) rows[index] = merged
    writeMirrorRows(state, rows)
    return { ok: true, created: false, updated: true, reopened: reopen, key, row: merged ?? prior }
  } catch (error) {
    return { ok: false, code: 'mirror/open-failed', error: String(error) }
  }
}

/**
 * 追加一条投递簿记（**在 `withState` 事务内调用**；键已存在 ⇒ no-op）。
 *
 * @param {object} state
 * @param {{chainId?:string, toSessionId?:string, messageKey?:string, messageId?:string, at?:string}} input
 * @returns {{ok:boolean, recorded:boolean, code?:string}}
 */
export function recordMirrorDeliveryInState(state, input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const key = mirrorKeyOf({ chainId: i.chainId, toSessionId: i.toSessionId })
    const messageKey = textOf(i.messageKey)
    if (messageKey === '') return { ok: false, recorded: false, code: 'mirror/bad-input' }
    const at = textOf(i.at) || new Date().toISOString()
    const rows = readMirrorRows(state)
    const index = rows.findIndex((row) => row.key === key)
    if (index < 0) return { ok: false, recorded: false, code: 'mirror-no-row' }
    const prior = rows[index]
    if (prior.deliveredKeys.includes(messageKey)) return { ok: true, recorded: false, code: 'duplicate' }
    // 认领转正：移除认领 + 追加已投（同一事务内，⛔ 不留「已投但仍认领」的中间态）。
    const claims = claimsOf(prior, at)
    delete claims[messageKey]
    const next = normalizeMirrorRow({
      ...prior,
      deliveredKeys: [...prior.deliveredKeys, messageKey],
      deliveredOrder: [...(Array.isArray(prior.deliveredOrder) ? prior.deliveredOrder : []), textOf(i.messageId)].filter((id) => id !== ''),
      deliveredCount: prior.deliveredCount + 1,
      claimedKeys: claims,
      lastDeliveryAt: at,
      updatedAt: at,
    })
    if (next !== null) rows[index] = next
    writeMirrorRows(state, rows)
    return { ok: true, recorded: true }
  } catch (error) {
    return { ok: false, recorded: false, code: 'mirror/record-failed', error: String(error) }
  }
}

/**
 * **投递前认领**（M-1 幂等原子性；在 `withState` 事务内调用）。
 *
 * 问题（2026-12-02 审阅 M-1）：原实现「先 `agent.inject`，再记 `deliveredKeys`」——两步之间失败（写事务抛）
 * 或两个采集并发 ⇒ 同一消息会被投两次。改为**先认领后投递**：
 *  - 事务内把 messageKey 写入 `claimedKeys`（= 认领凭证）；已有 `deliveredKeys` 或仍有效的 `claimedKeys` ⇒ `no-op`（不投）；
 *  - 投递成功 ⇒ `recordMirrorDeliveryInState` 转正（`deliveredKeys` 追加、认领移除）；
 *  - 投递失败/未投出 ⇒ `releaseMirrorClaimInState` 回滚认领（下次同消息可重投，⛔ 不永久吞掉消息）；
 *  - 认领超过 `HANDOVER_MIRROR_CLAIM_TTL_MS` 未转正（进程在投递中途死掉）⇒ 视为失效，可重新认领（极端下最多重复投一次）。
 *
 * @param {object} state live state 文档（就地修改）
 * @param {{chainId?:string, toSessionId?:string, messageKey?:string, at?:string}} input
 * @returns {{ok:boolean, claimed:boolean, code?:string}} `{ok:true,claimed:false,code:'duplicate'}` = 已被投过/正被认领
 */
export function claimMirrorDeliveryInState(state, input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const key = mirrorKeyOf({ chainId: i.chainId, toSessionId: i.toSessionId })
    const messageKey = textOf(i.messageKey)
    if (messageKey === '') return { ok: false, claimed: false, code: 'mirror/bad-input' }
    const at = textOf(i.at) || new Date().toISOString()
    const rows = readMirrorRows(state)
    const index = rows.findIndex((row) => row.key === key)
    if (index < 0) return { ok: false, claimed: false, code: 'mirror-no-row' }
    const prior = rows[index]
    if (prior.deliveredKeys.includes(messageKey)) return { ok: true, claimed: false, code: 'duplicate' }
    const claims = claimsOf(prior, at)
    if (Object.hasOwn(claims, messageKey)) return { ok: true, claimed: false, code: 'claimed' }
    const next = normalizeMirrorRow({
      ...prior,
      claimedKeys: { ...claims, [messageKey]: at },
      updatedAt: at,
    })
    if (next !== null) rows[index] = next
    writeMirrorRows(state, rows)
    return { ok: true, claimed: true }
  } catch (error) {
    return { ok: false, claimed: false, code: 'mirror/claim-failed', error: String(error) }
  }
}

/**
 * **回滚认领**（投递失败/未投出；在 `withState` 事务内调用；幂等）。
 *
 * @param {object} state
 * @param {{chainId?:string, toSessionId?:string, messageKey?:string, code?:string, at?:string}} input
 * @returns {{ok:boolean, released:boolean}}
 */
export function releaseMirrorClaimInState(state, input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const key = mirrorKeyOf({ chainId: i.chainId, toSessionId: i.toSessionId })
    const messageKey = textOf(i.messageKey)
    if (messageKey === '') return { ok: false, released: false }
    const at = textOf(i.at) || new Date().toISOString()
    const rows = readMirrorRows(state)
    const index = rows.findIndex((row) => row.key === key)
    if (index < 0) return { ok: false, released: false }
    const prior = rows[index]
    const claims = claimsOf(prior, at)
    if (!Object.hasOwn(claims, messageKey)) return { ok: true, released: false }
    delete claims[messageKey]
    const next = normalizeMirrorRow({
      ...prior,
      claimedKeys: claims,
      skippedCount: prior.skippedCount + 1,
      ...(textOf(i.code) === '' ? {} : { lastSkipCode: textOf(i.code), lastSkipAt: at }),
      updatedAt: at,
    })
    if (next !== null) rows[index] = next
    writeMirrorRows(state, rows)
    return { ok: true, released: true }
  } catch {
    return { ok: false, released: false }
  }
}

/**
 * 记一次跳过（可观测：⛔ 静默失败；下次同消息再触发时重试）。
 *
 * @param {object} state
 * @param {{chainId?:string, toSessionId?:string, code?:string, at?:string}} input
 * @returns {{ok:boolean}}
 */
export function recordMirrorSkipInState(state, input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const key = mirrorKeyOf({ chainId: i.chainId, toSessionId: i.toSessionId })
    const code = textOf(i.code)
    if (code === '') return { ok: false }
    const at = textOf(i.at) || new Date().toISOString()
    const rows = readMirrorRows(state)
    const index = rows.findIndex((row) => row.key === key)
    if (index < 0) return { ok: false }
    const prior = rows[index]
    const next = normalizeMirrorRow({
      ...prior,
      skippedCount: prior.skippedCount + 1,
      lastSkipCode: code,
      lastSkipAt: at,
      updatedAt: at,
    })
    if (next !== null) rows[index] = next
    writeMirrorRows(state, rows)
    return { ok: true }
  } catch {
    return { ok: false }
  }
}

/**
 * 关闭登记行（**在 `withState` 事务内调用**；幂等 —— 已关闭行 no-op）。
 *
 * @param {object} state
 * @param {{chainId?:string, toSessionId?:string, reason?:string, at?:string}} input `toSessionId` 缺省 ⇒ 关该链全部 active 行
 * @returns {{ok:boolean, closed?:string[], code?:string}}
 */
export function closeMirrorInState(state, input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const chainId = textOf(i.chainId)
    if (chainId === '') return { ok: false, code: 'mirror/bad-input' }
    const toSessionId = textOf(i.toSessionId)
    const at = textOf(i.at) || new Date().toISOString()
    const reason = textOf(i.reason) || HANDOVER_MIRROR_CLOSE_REASONS.CHAIN_TERMINAL
    const rows = readMirrorRows(state)
    const closed = []
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]
      if (row.chainId !== chainId || row.status !== HANDOVER_MIRROR_STATUS.ACTIVE) continue
      if (toSessionId !== '' && row.toSessionId !== toSessionId) continue
      rows[index] = { ...row, status: HANDOVER_MIRROR_STATUS.CLOSED, closedAt: at, closedReason: reason, updatedAt: at }
      closed.push(row.key)
    }
    if (closed.length === 0) return { ok: true, closed: [] }
    writeMirrorRows(state, rows)
    return { ok: true, closed }
  } catch (error) {
    return { ok: false, code: 'mirror/close-failed', error: String(error) }
  }
}

/**
 * 「旧子会话全部结束」判定（**只读**；无 live 证据 ⇒ 不判结束，保守继续抄送）。
 *
 * 口径（授权文档 §三-3：「旧子会话全部结束后，镜像登记自动收口」）：
 *  - **空集合 ⛔ 不算结束**（2026-12-02 审阅阻断 B1 修正）：空集合的含义是「本链既无总管也无执行者会话」，
 *    这既可能是**确无旧会话**（`EMPTY`：取票成功但链上没有任何会话 ⇒ 按 EMPTY 收口），也可能是
 *    **取票失败**（`UNRESOLVED`：链行读不到/票表悬挂 ⇒ **不猜**，标记待人工）——两者都不是「旧会话已结束」的证据。
 *    需要「确无旧会话即收口」的调用方显式传 `emptyEnds: true`（且只在该集合由 `EMPTY` 状态产生时）。
 *  - 有任一旧会话 **既不在归档集合、又可能 live**（`liveOf` 返回 true，或返回 null = 不可得）⇒ 未结束；
 *  - 全部旧会话都「已归档」或「确定非 live（liveOf=false）」⇒ 结束。
 *  ⛔ 不把旧 lead（root 本身）当条件：`oldSessionIds` 由 `collectOldSubSessions` 收集时已排除新会话与旧 lead。
 *
 * @param {{oldSessionIds?:string[], emptyEnds?:boolean, archivedSessionIds?:Iterable<string>|Set<string>|string[]|undefined, liveOf?:(sessionId:string)=>boolean|null}} [input]
 * @returns {{ended:boolean, reason:'empty'|'all-archived'|'all-not-live'|'pending'|'no-evidence', pending:string[]}}
 */
export function oldSessionsEndedOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ids = idsOf(i.oldSessionIds)
  if (ids.length === 0) {
    if (i.emptyEnds === true) return { ended: true, reason: 'empty', pending: [] }
    return { ended: false, reason: 'empty', pending: [] }
  }
  let archived
  if (i.archivedSessionIds instanceof Set) archived = i.archivedSessionIds
  else if (Array.isArray(i.archivedSessionIds)) archived = new Set(i.archivedSessionIds.filter((id) => typeof id === 'string'))
  else archived = undefined // 不可得 ⇒ ⛔ 不当空集
  const liveOfFn = typeof i.liveOf === 'function' ? i.liveOf : undefined
  const pending = []
  let anyArchived = false
  let anyNotLive = false
  let anyLive = false
  for (const id of ids) {
    const isArchived = archived !== undefined && archived.has(id)
    if (isArchived) anyArchived = true
    if (isArchived) continue
    let live = null
    if (liveOfFn !== undefined) {
      try {
        const value = liveOfFn(id)
        live = typeof value === 'boolean' ? value : null
      } catch {
        live = null
      }
    }
    if (live === false) {
      anyNotLive = true
      continue
    }
    if (live === true) anyLive = true
    pending.push(id)
  }
  if (pending.length > 0) return { ended: false, reason: 'pending', pending }
  if (anyLive) return { ended: false, reason: 'pending', pending: [] }
  if (ids.length > 0 && archived === undefined && anyNotLive) {
    // 归档集合不可得但每个旧会话都确定非 live ⇒ 仍可判结束（live 是更强证据）。
    return { ended: true, reason: 'all-not-live', pending: [] }
  }
  if (archived === undefined) return { ended: false, reason: 'no-evidence', pending: ids }
  if (anyArchived && !anyNotLive) return { ended: true, reason: 'all-archived', pending: [] }
  return { ended: true, reason: 'all-not-live', pending: [] }
}

/**
 * 链是否已终态（只读；**本模块是归档/镜像口径，不是账本状态机**——集合含历史归档别名与旧值）。
 * 账本终态唯一权威仍是 `status-normalize#TERMINAL_STATUSES`（done/abandoned）；此处保留
 * `stopped`（旧账本/归档快照只读）与 `archived/aborted/terminal/completed/failed`（历史镜像别名）。
 */
const TERMINAL_CHAIN_STATUSES = Object.freeze(['done', 'stopped', 'archived', 'aborted', 'terminal', 'completed', 'failed'])
/** 活动链状态（`chained` 之外一律非活动 ⇒ 惰性收口要看它）。 */
const ACTIVE_CHAIN_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])

/**
 * 链状态判定（只读；缺链 ⇒ 'missing'；未知状态 ⇒ 'unknown'）。
 *
 * @param {object} state
 * @param {string} chainId
 * @returns {'active'|'terminal'|'missing'|'unknown'}
 */
export function chainStateOf(state, chainId) {
  try {
    const doc = isObject(state) ? state : {}
    const chains = isObject(doc.chains) ? doc.chains : {}
    const chain = chains[textOf(chainId)]
    if (!isObject(chain)) return 'missing'
    const status = textOf(chain.status).toLowerCase()
    if (ACTIVE_CHAIN_STATUSES.includes(status)) return 'active'
    if (TERMINAL_CHAIN_STATUSES.includes(status)) return 'terminal'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 本链**全部环票 id**（只读；真实账本形状多来源并集，⛔ 只认 `chain.ticketIds`）。
 *
 * 为什么必须多来源（2026-12-02 实读 `.superagent/state.json` 的 `C-20261202-115` 反例）：
 *  - 真账本 per-ticket 链上**同时**有 `ticketIds` 与 `rings[].ticketId`/`currentTicketId` 的不同变体
 *    （同一账本里历史链只有 `ticketIds`、新链只有 `rings`/`currentTicketId`）；
 *  - 只读 `chain.ticketIds` ⇒ 另一形态下取票为空 ⇒ 执行者/attempts 全部漏掉（旧集合只剩环总管）。
 *
 * 来源：① `chain.ticketIds[]`；② `chain.rings[].ticketId`；③ `chain.currentTicketId`；
 *      ④ `state.tickets[*].chainId === chainId`（反向遍历）。
 *
 * @param {object} state
 * @param {string} chainId
 * @returns {{ids:string[], via:object}} `via` 记录每个来源命中数量（可观测「取票是否成功」）
 */
export function chainTicketIdsOf(state, chainId) {
  const via = { ticketIds: 0, rings: 0, currentTicketId: 0, ticketChainId: 0 }
  try {
    const doc = isObject(state) ? state : {}
    const id = textOf(chainId)
    if (id === '') return { ids: [], via }
    const chain = isObject(doc.chains) ? doc.chains[id] : undefined
    const out = []
    const seen = new Set()
    const add = (value, source) => {
      const ticketId = textOf(value)
      if (ticketId === '' || seen.has(ticketId)) return
      seen.add(ticketId)
      out.push(ticketId)
      via[source] += 1
    }
    if (isObject(chain)) {
      for (const value of Array.isArray(chain.ticketIds) ? chain.ticketIds : []) add(value, 'ticketIds')
      for (const row of Array.isArray(chain.rings) ? chain.rings : []) if (isObject(row)) add(row.ticketId, 'rings')
      add(chain.currentTicketId, 'currentTicketId')
    }
    const tickets = isObject(doc.tickets) ? doc.tickets : {}
    for (const [ticketId, ticket] of Object.entries(tickets)) {
      if (isObject(ticket) && textOf(ticket.chainId) === id) add(ticketId, 'ticketChainId')
    }
    return { ids: out, via }
  } catch {
    return { ids: [], via }
  }
}

/** 旧子会话集合解析状态（**可观测**；用于区分「确无旧会话」与「取票失败」，⛔ 不猜）。 */
export const HANDOVER_MIRROR_OLD_SESSION_STATUS = Object.freeze({
  /** 有会话，且至少一条会话来源。
   *  注意：集合非空**不等于完整**（宿主子代理目录不在账本里，见模块头「快照只覆盖旧链既有会话」）。 */
  RESOLVED: 'resolved',
  /** 取票来源成功、但该链没有任何旧子会话 ⇒ 真「确无旧会话」（按 EMPTY 收口）。 */
  EMPTY: 'empty',
  /** 取票失败（链行缺失/不可读/取票来源全空且无可用链形状）⇒ **不猜**：不按「无旧会话」收口，标记待人工。 */
  UNRESOLVED: 'unresolved',
})

/** 判空口径的票状态（未开跑 ⇒ 既无执行者会话、也不会有「正在干」的旧子会话）。 */
const NOT_STARTED_TICKET_STATUSES = Object.freeze(['pending', 'queued', 'planned'])

/** 形状判定字段（顺序稳定；`missing`/`known` 可见，⛔ 无界膨胀）。 */
const CHAIN_SHAPE_FIELDS = Object.freeze([
  'ticketIds',
  'rings',
  'managers',
  'managerSessionId',
  'currentTicketId',
  'ownerSessionId',
  'scopeId',
  'status',
])

/**
 * 链行形状明细（R1b-1 D；⛔ 不猜数据）。
 * ownership 字段按 `effectiveChainOwnerOf(chain, state)` 判——传 state 才能识别「只经
 * `scope.items[].chainId` 绑定」的链（修 R1b-1 前的假阴性；归档 scope 不参与同 R1a）。
 *
 * @param {object} chain 链行
 * @param {object} [state] state 文档
 * @returns {{ok:boolean, known:string[], missing:string[]}}
 */
function chainShapeOf(chain, state) {
  const known = []
  if (isObject(chain)) {
    if (Array.isArray(chain.ticketIds)) known.push('ticketIds')
    if (Array.isArray(chain.rings)) known.push('rings')
    if (Array.isArray(chain.managers)) known.push('managers')
    if (textOf(chain.managerSessionId) !== '') known.push('managerSessionId')
    if (textOf(chain.currentTicketId) !== '') known.push('currentTicketId')
    if (effectiveChainOwnerOf(chain, state) !== '') known.push('ownerSessionId')
    if (textOf(chain.scopeId) !== '') known.push('scopeId')
    if (textOf(chain.status) !== '') known.push('status')
  }
  return { ok: known.length > 0, known, missing: CHAIN_SHAPE_FIELDS.filter((field) => !known.includes(field)) }
}

/** 链行是否为本模块认得的「链形状」（R1b-1：state 参与 ownership 判定）。 */
function isChainShaped(chain, state) {
  return chainShapeOf(chain, state).ok
}

/**
 * 收集「旧子会话集合」（handover 时刻快照；**只读**，多来源并集，⛔ 不猜）。
 *
 * 来源（全部既有账本字段，⛔ 不读宿主内部树）：
 *  1. `chain.managers[].sessionId`（per-ticket 各环总管）；
 *  2. `chain.managerSessionId` / `chain.managerParentSessionId`；
 *  3. 本链票（环票 id 由 `chainTicketIdsOf` 多来源并集取得）的
 *     `ticket.managerSessionId` / `ticket.workerSessionId` / `attempts[].sessionId`；
 *  4. `state.managers[].sessionId`（总管注册表；仅当本链有引用时才算旧会话）。
 * 过滤：去掉新会话自身、旧 lead（`fromSessionId`，root 本身不是「子会话」），以及 `excludeSessionIds`。
 *
 * @param {object} state
 * @param {{chainId?:string, toSessionId?:string, fromSessionId?:string, excludeSessionIds?:string[]}} [input]
 * @returns {string[]} 有界去重列表
 */
export function collectOldSubSessionIds(state, input = {}) {
  return collectOldSubSessions(state, input).ids
}

/**
 * 同 `collectOldSubSessionIds`，但**带解析状态**（区分「确无旧会话」/「取票失败」；收口口径见 `oldSessionsEndedOf`）。
 *
 * @param {object} state
 * @param {{chainId?:string, toSessionId?:string, fromSessionId?:string, excludeSessionIds?:string[]}} [input]
 * @returns {{ids:string[], status:'resolved'|'empty'|'unresolved', ticketCount:number, via:object,
 *   reason:'resolved'|'empty'|'chain-missing'|'chain-sparse'|'tickets-unreadable'|'no-tickets-active-chain',
 *   shape:{ok:boolean, known:string[], missing:string[]}}}
 *   `reason`/`shape` 为 R1b-1 只增可见字段（`status` 判定口径逐字保持；ownership 判定改传 state）。
 */
export function collectOldSubSessions(state, input = {}) {
  const empty = {
    ids: [],
    status: HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED,
    ticketCount: 0,
    via: {},
    reason: 'chain-missing',
    shape: { ok: false, known: [], missing: [...CHAIN_SHAPE_FIELDS] },
  }
  try {
    const i = isObject(input) ? input : {}
    const doc = isObject(state) ? state : {}
    const chainId = textOf(i.chainId)
    if (chainId === '') return empty
    const chain = isObject(doc.chains) ? doc.chains[chainId] : undefined
    const ticketScan = chainTicketIdsOf(doc, chainId)
    const ticketCount = ticketScan.ids.length
    const out = new Set()
    const add = (value) => {
      const id = textOf(value)
      if (id !== '') out.add(id)
    }
    if (isObject(chain)) {
      for (const row of Array.isArray(chain.managers) ? chain.managers : []) if (isObject(row)) add(row.sessionId)
      add(chain.managerSessionId)
      add(chain.managerParentSessionId)
    }
    const tickets = isObject(doc.tickets) ? doc.tickets : {}
    for (const ticketId of ticketScan.ids) {
      const ticket = tickets[ticketId]
      if (!isObject(ticket)) continue
      add(ticket.managerSessionId)
      add(ticket.workerSessionId)
      for (const attempt of Array.isArray(ticket.attempts) ? ticket.attempts : []) {
        if (isObject(attempt)) add(attempt.sessionId)
      }
    }
    // 注册表只作补充：只收本链已引用的会话（⛔ 把别的链总管当旧子会话）。
    // 本实现只从 chain.managers/tickets 取（`state.managers[]` 无 chainId 反查，⛔ 按名字猜归属）。
    const to = textOf(i.toSessionId)
    const from = textOf(i.fromSessionId)
    const excluded = new Set((Array.isArray(i.excludeSessionIds) ? i.excludeSessionIds : []).map((id) => textOf(id)).filter((id) => id !== ''))
    const list = [...out].filter((id) => {
      if (id === to || id === from) return false
      if (excluded.has(id)) return false
      return true
    })
    const ids = list.slice(0, HANDOVER_MIRROR_MAX_OLD_IDS)
    // 取票失败判定（⛔ 猜）：
    //  - 链行缺失 / 不是链形状 ⇒ unresolved（账本读不出这条链，集合无论如何都不可信）；
    //  - 有环票但一票都读不出 ⇒ unresolved（例如票表被裁/链引用悬挂）；
    //  - 无环票时链仍在活动态且不是「计划/暂停但未开跑」⇒ unresolved（执行者会话可能就是不可见的，⛔ 不当没有）。
    const chainStatus = textOf(chain?.status).toLowerCase()
    const shape = chainShapeOf(chain, doc)
    const ticketsUnreadable = ticketCount > 0 && ticketScan.ids.every((ticketId) => !isObject(tickets[ticketId]))
    const noTicketsOnActiveChain = ticketCount === 0 && !NOT_STARTED_TICKET_STATUSES.includes(chainStatus)
    let status = HANDOVER_MIRROR_OLD_SESSION_STATUS.RESOLVED
    let reason = 'resolved'
    if (isChainShaped(chain, doc) !== true) {
      status = HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED
      reason = isObject(chain) ? 'chain-sparse' : 'chain-missing'
    } else if (ticketsUnreadable) {
      status = HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED
      reason = 'tickets-unreadable'
    } else if (noTicketsOnActiveChain) {
      status = HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED
      reason = 'no-tickets-active-chain'
    } else if (ids.length === 0) {
      status = HANDOVER_MIRROR_OLD_SESSION_STATUS.EMPTY
      reason = 'empty'
    }
    return { ids, status, ticketCount, via: { ...ticketScan.via }, reason, shape }
  } catch {
    return empty
  }
}

/**
 * 镜像投递器工厂（**IO 全注入**；返回函数永不抛）。
 *
 * 与 `handover-silent.js` 的差别（授权口径「不打扰」）：
 *  - **只用 `agent.inject`**（A 通道，只入 next-step inbox，不起轮）；**⛔ 不用 steer**（会打断新会话当前轮）；
 *  - 非 live / 不可得 ⇒ `skipped`（`target-not-live` / `live-unknown`），**⛔ 冷唤醒/resume/followup**。
 *
 * @param {object} [deps]
 * @param {(sessionId:string)=>any} [deps.agentOf] live agent 解析（缺失/抛错 ⇒ 视为非 live）
 * @param {(sessionId:string)=>boolean|null} [deps.liveOf] 仅判断 live（不可得 ⇒ null）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {(input:object)=>Promise<{ok:boolean, injected:boolean, mode?:string, targetSessionId?:string, messageId?:string, code?:string, skipped?:string}>}
 */
export function createHandoverMirrorDeliverer(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const agentOfFn = typeof d.agentOf === 'function' ? d.agentOf : () => undefined
  const liveOfFn = typeof d.liveOf === 'function' ? d.liveOf : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}

  return async function deliverHandoverMirror(input = {}) {
    const i = isObject(input) ? input : {}
    const toSessionId = singleLineOf(i.toSessionId)
    const kind = singleLineOf(i.kind)
    const sourceKey = singleLineOf(i.key)
    if (toSessionId === '') return { ok: false, injected: false, code: 'mirror/bad-target', targetSessionId: null }
    if (kind === '' || sourceKey === '') return { ok: false, injected: false, code: 'mirror/bad-input', targetSessionId: toSessionId }
    if (textOf(i.body) === '') return { ok: false, injected: false, code: 'mirror/empty-body', targetSessionId: toSessionId }
    let live = null
    if (liveOfFn !== undefined) {
      try {
        const value = liveOfFn(toSessionId)
        live = typeof value === 'boolean' ? value : null
      } catch {
        live = null
      }
    }
    if (live === false) return { ok: true, injected: false, skipped: 'target-not-live', targetSessionId: toSessionId }
    let agent
    try {
      agent = agentOfFn(toSessionId)
    } catch (error) {
      traceFn(`handover mirror agent lookup failed: ${String(error)}`)
      return { ok: false, injected: false, code: 'agent-lookup-failed', targetSessionId: toSessionId }
    }
    if (!isObject(agent)) {
      return live === null
        ? { ok: true, injected: false, skipped: 'live-unknown', targetSessionId: toSessionId }
        : { ok: true, injected: false, skipped: 'target-not-live', targetSessionId: toSessionId }
    }
    if (typeof agent.inject !== 'function') {
      return { ok: false, injected: false, code: 'inject-unavailable', targetSessionId: toSessionId }
    }
    const message = buildMirrorMessage({
      chainId: i.chainId,
      kind,
      key: sourceKey,
      ticketId: i.ticketId,
      fromSessionId: i.fromSessionId,
      body: i.body,
      at: i.at,
    })
    try {
      await agent.inject(message)
      return { ok: true, injected: true, mode: 'inject', targetSessionId: toSessionId, messageId: message.id }
    } catch (error) {
      traceFn(`handover mirror inject failed: ${String(error)}`)
      return { ok: false, injected: false, code: 'inject-failed', targetSessionId: toSessionId }
    }
  }
}

/**
 * 镜像采集器工厂（生产接线唯一入口）：**采集点 → 判定 → 投递 → 簿记** 全链路 fail-soft。
 *
 * @param {object} [deps]
 * @param {(workspace:string)=>Promise<object|undefined>} [deps.readState] 读 state（缺 ⇒ 全部 skip）
 * @param {(workspace:string, mutate:(state:object)=>any)=>Promise<any>} [deps.withState] 事务写（缺 ⇒ 只投不记，⛔ 幂等失效）
 * @param {(sessionId:string)=>any} [deps.agentOf]
 * @param {(sessionId:string)=>boolean|null} [deps.liveOf]
 * @param {()=>Iterable<string>|Set<string>|string[]|undefined} [deps.archivedSessionIds] 归档集合（undefined=不可得）
 * @param {()=>string} [deps.now]
 * @param {(line:string)=>void} [deps.trace]
 * @returns {{
 *   capture:(input:object)=>Promise<object>,
 *   closeByChain:(input:{workspace:string, chainId:string, reason?:string})=>Promise<object>,
 *   closeByChainInState:(state:object, input?:object)=>object,
 *   readRows:(state:object)=>object[],
 * }}
 */
export function createHandoverMirror(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const agentOfFn = typeof d.agentOf === 'function' ? d.agentOf : () => undefined
  const liveOfFn = typeof d.liveOf === 'function' ? d.liveOf : undefined
  const archivedIdsFn = typeof d.archivedSessionIds === 'function' ? d.archivedSessionIds : undefined
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}

  const deliver = createHandoverMirrorDeliverer({ agentOf: agentOfFn, liveOf: liveOfFn, trace: traceFn })

  const archivedNow = () => {
    if (archivedIdsFn === undefined) return undefined
    try {
      const value = archivedIdsFn()
      if (value === undefined) return undefined
      if (value instanceof Set) return value
      return new Set(Array.isArray(value) ? value.filter((id) => typeof id === 'string') : [])
    } catch {
      return undefined
    }
  }

  const liveOfSafe = (sessionId) => {
    if (liveOfFn === undefined) return null
    try {
      const value = liveOfFn(sessionId)
      return typeof value === 'boolean' ? value : null
    } catch {
      return null
    }
  }

  /**
   * 采集一条「旧子会话 → 新会话」消息并抄送（幂等 + fail-soft）。
   *
   * 输入：`{workspace, chainId, kind, key, ticketId?, fromSessionId?, body?, deliveredTo?}`
   *  - `kind`：`worker-report|worker-ask|review-request|review-decision|secretary-report`；
   *  - `key`：稳定身份（⛔ 时间戳/随机数）；
   *  - `deliveredTo`：原投递目标（=== 某个新会话 ⇒ 已可见，不抄送）。
   *
   * @param {object} [input]
   * @returns {Promise<object>} `{ok, skipped?, delivered?:Array, errors?:Array}`
   */
  async function capture(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const chainId = textOf(i.chainId)
    const kind = singleLineOf(i.kind)
    const key = singleLineOf(i.key)
    if (workspace === '' || chainId === '' || kind === '' || key === '') {
      return { ok: false, code: 'mirror/bad-input', deliveredCount: 0 }
    }
    if (textOf(i.body) === '') return { ok: true, skipped: 'empty-body', deliveredCount: 0 }
    if (readStateFn === undefined) return { ok: true, skipped: 'no-state-reader', deliveredCount: 0 }
    let state
    try {
      state = await readStateFn(workspace)
    } catch (error) {
      traceFn(`handover mirror readState failed: ${String(error)}`)
      return { ok: false, code: 'mirror/state-unreadable', deliveredCount: 0 }
    }
    if (!isObject(state)) return { ok: true, skipped: 'no-state', deliveredCount: 0 }
    const rows = activeRowsOf(state, chainId)
    if (rows.length === 0) return { ok: true, skipped: 'no-mirror', deliveredCount: 0 }
    const messageKey = mirrorMessageKeyOf({ chainId, kind, key })
    const deliveredTo = textOf(i.deliveredTo)
    const delivered = []
    const errors = []
    const skipped = []
    const unresolved = []
    let drift = 0
    for (const row of rows) {
      try {
        // ① 已投 ⇒ 幂等跳过（同消息只投一次）。
        if (row.deliveredKeys.includes(messageKey)) {
          skipped.push({ toSessionId: row.toSessionId, skipped: 'duplicate' })
          continue
        }
        // ② 原目标已送达该新会话 ⇒ 已可见，不抄送（⛔ 重复）。
        if (deliveredTo !== '' && deliveredTo === row.toSessionId) {
          skipped.push({ toSessionId: row.toSessionId, skipped: 'already-visible' })
          continue
        }
        // ③ 惰性收口：链已终态 / 旧会话全结束 且该行**确实投递过**（deliveredCount>0）⇒ 关闭行 + 不投递。
        //
        // 空集合口径（2026-12-02 审阅阻断 B1 修正）：
        //  - `resolution === 'empty'`（取票成功且链上确无任何旧会话）⇒ `emptyEnds:true` ⇒ 按 EMPTY 收口；
        //  - `resolution === 'unresolved'`（取票失败/账本读不出链）⇒ **不猜**：不收口、照常尝试投递（投不到就 skip 簿记），
        //    并把原因暴露在 capture 返回的 `unresolved` 上（⛔ 静默当「无旧会话」）。
        const resolution = textOf(row.resolution) || HANDOVER_MIRROR_OLD_SESSION_STATUS.RESOLVED
        if (resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.UNRESOLVED) {
          unresolved.push({
            toSessionId: row.toSessionId,
            skipped: 'old-sessions-unresolved',
            // R1b-2（D 展示面）：把登记行持久化的解析原因带给 capture 调用方（旧行无该键 ⇒ 不写）。
            ...(textOf(row.resolutionReason) === '' ? {} : { reason: textOf(row.resolutionReason) }),
          })
        }
        const ended = oldSessionsEndedOf({
          oldSessionIds: row.oldSessionIds,
          emptyEnds: resolution === HANDOVER_MIRROR_OLD_SESSION_STATUS.EMPTY,
          archivedSessionIds: archivedNow(),
          liveOf: liveOfSafe,
        })
        const chainState = chainStateOf(state, chainId)
        //
        // 为什么必须带「投递过」这半条（2026-12-02 施工期实测反例）：旧集合是 handover 时刻的快照，
        // 但 `T-1` 这种**正在跑**的票其执行者会话此刻可能还**没被宿主注册**（live 不可得）⇒ 不带该条件时
        // 「全部旧会话非 live」在交接刚完成那一刻就成立 ⇒ 第一次采集即误收口、永远投不出「至少一份」。
        // 「已投递过」证明交接后确有旧子会话在工作；此时旧集合全结束才是真的周期结束。
        // `T-1` 这种「执行者尚未注册」的窗口期：不关闭、继续尝试投递（投不到就 skip 簿记，不抛）。
        if ((ended.ended === true || chainState === 'terminal') && (chainState === 'terminal' || row.deliveredCount > 0)) {
          const reason = chainState === 'terminal'
            ? HANDOVER_MIRROR_CLOSE_REASONS.CHAIN_TERMINAL
            : (ended.reason === 'empty' ? HANDOVER_MIRROR_CLOSE_REASONS.EMPTY : HANDOVER_MIRROR_CLOSE_REASONS.OLD_SESSIONS_ENDED)
          if (withStateFn !== undefined) {
            try {
              await withStateFn(workspace, (live) => closeMirrorInState(live, { chainId, toSessionId: row.toSessionId, reason, at: nowFn() }))
            } catch (error) {
              traceFn(`handover mirror close failed ${chainId}: ${String(error)}`)
            }
          }
          skipped.push({ toSessionId: row.toSessionId, skipped: `mirror-closed:${reason}` })
          continue
        }
        // ④ **先认领后投递**（M-1 幂等原子性）：认领失败/已被投过/正被另一次采集认领 ⇒ 不投。
        const claimAt = nowFn()
        if (withStateFn !== undefined) {
          // S1（审阅建议）：认领写进**另一份读快照** —— 若期间账本被并发改写（本模块行集合与键集合不一致），
          // 先放弃本次投递（`state-drift`），由下一条消息在稳定的账本上重试；⛔ 不在漂移账本上追加认领/投递。
          const signatureBefore = mirrorSignatureOf(state, chainId)
          let claim
          try {
            claim = await withStateFn(workspace, (live) => {
              if (mirrorSignatureOf(live, chainId) !== signatureBefore) return { ok: false, claimed: false, code: 'state-drift' }
              return claimMirrorDeliveryInState(live, { chainId, toSessionId: row.toSessionId, messageKey, at: claimAt })
            })
          } catch (error) {
            // 认领写失败 ⇒ **⛔ 不投**（否则就回到「先投后记」的重复投递窗口）；下次同消息重试。
            traceFn(`handover mirror claim failed ${chainId}: ${String(error)}`)
            skipped.push({ toSessionId: row.toSessionId, skipped: 'claim-failed' })
            errors.push({ toSessionId: row.toSessionId, code: 'claim-failed' })
            continue
          }
          if (!isObject(claim) || claim.ok !== true || claim.claimed !== true) {
            const claimCode = textOf(claim?.code) || 'claim-noop'
            skipped.push({ toSessionId: row.toSessionId, skipped: claimCode === 'duplicate' ? 'duplicate' : claimCode })
            // 漂移/已被他人认领 = 正常并发结果（⛔ 不算错误，下一条消息重试）。
            if (claimCode !== 'state-drift' && claimCode !== 'claimed' && (!isObject(claim) || claim.ok !== true)) errors.push({ toSessionId: row.toSessionId, code: claimCode })
            if (claimCode === 'state-drift') drift += 1
            continue
          }
        }
        // ⑤ 投递（只 inject，不 steer/不唤醒）。
        const result = await deliver({
          chainId,
          toSessionId: row.toSessionId,
          kind,
          key,
          ticketId: i.ticketId,
          fromSessionId: textOf(i.fromSessionId) || row.fromSessionId || '',
          body: i.body,
          at: textOf(i.at) || nowFn(),
        })
        const at = nowFn()
        if (result.injected === true) {
          delivered.push({ toSessionId: row.toSessionId, messageId: result.messageId ?? null })
          if (withStateFn !== undefined) {
            try {
              await withStateFn(workspace, (live) => recordMirrorDeliveryInState(live, {
                chainId,
                toSessionId: row.toSessionId,
                messageKey,
                messageId: result.messageId,
                at,
              }))
            } catch (error) {
              // 转正失败 ⇒ 认领仍在（TTL 内不会被重投 ⇒ ⛔ 不重复投）；TTL 过期后极端下最多再投一次。
              traceFn(`handover mirror record failed ${chainId}: ${String(error)}`)
            }
          }
          continue
        }
        // ⑥ 投不到 ⇒ **回滚认领**（下次同消息可重投）+ 记跳过（可观测；⛔ 不抛、⛔ 阻塞原流程）。
        const skipCode = textOf(result.skipped) || textOf(result.code) || 'inject-failed'
        skipped.push({ toSessionId: row.toSessionId, skipped: skipCode })
        if (withStateFn !== undefined) {
          try {
            await withStateFn(workspace, (live) => releaseMirrorClaimInState(live, { chainId, toSessionId: row.toSessionId, messageKey, code: skipCode, at }))
          } catch (error) {
            traceFn(`handover mirror claim release failed ${chainId}: ${String(error)}`)
          }
        }
        if (result.ok === false) errors.push({ toSessionId: row.toSessionId, code: skipCode })
      } catch (error) {
        traceFn(`handover mirror capture row failed ${chainId}: ${String(error)}`)
        errors.push({ toSessionId: row.toSessionId, code: 'internal' })
      }
    }
    if (delivered.length > 0) traceFn(`handover mirror ${chainId} ${kind} delivered=${delivered.length}`)
    return {
      ok: errors.length === 0,
      deliveredCount: delivered.length,
      ...(delivered.length === 0 ? {} : { delivered }),
      ...(skipped.length === 0 ? {} : { skipped }),
      ...(unresolved.length === 0 ? {} : { unresolved }),
      ...(drift === 0 ? {} : { stateDrift: drift }),
      ...(errors.length === 0 ? {} : { errors }),
    }
  }

  /**
   * 收口（现状事务内版本；供 `cleanupManagerChain` 在同一 `withState` 里调用 —— ⛔ 不再开事务）。
   *
   * @param {object} state live state
   * @param {{chainId?:string, reason?:string, at?:string}} [input]
   * @returns {{ok:boolean, closed?:string[]}}
   */
  function closeByChainInState(state, input = {}) {
    const i = isObject(input) ? input : {}
    return closeMirrorInState(state, { chainId: i.chainId, reason: textOf(i.reason) || HANDOVER_MIRROR_CLOSE_REASONS.CHAIN_TERMINAL, at: textOf(i.at) || nowFn() })
  }

  /**
   * 收口（独立事务版本；fail-soft 永不抛）。
   *
   * @param {{workspace?:string, chainId?:string, reason?:string}} [input]
   * @returns {Promise<{ok:boolean, closed?:string[], code?:string}>}
   */
  async function closeByChain(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const chainId = textOf(i.chainId)
    if (workspace === '' || chainId === '') return { ok: false, code: 'mirror/bad-input' }
    if (withStateFn === undefined) return { ok: false, code: 'mirror/no-writer' }
    try {
      return await withStateFn(workspace, (live) => closeByChainInState(live, { chainId, reason: i.reason, at: nowFn() }))
    } catch (error) {
      traceFn(`handover mirror closeByChain failed ${chainId}: ${String(error)}`)
      return { ok: false, code: 'mirror/close-failed' }
    }
  }

  return { capture, closeByChain, closeByChainInState, readRows: readMirrorRows }
}
