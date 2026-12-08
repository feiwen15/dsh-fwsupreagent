/**
 * selfcheck-quiet.js — 早期版本 / 0.6.37 环5：
 * **周期自检/巡检活动闸 + 同签名去重**（纯函数；零 IO、零副作用、永不抛）。
 *
 * 口径来源（现行，覆盖 design-card §F.2/§F.3 字面）：
 *  - lead 修订 8（按用户要求
 * ）；
 *  - lead 修订 10（「删 §F.3 schedule」）；lead 修订 11（R5 口径确认：卡③作废、活动闸=唯一周期闸、
 *    §F.2 全量 quietReason 机不实现、同签名不重复注入 + 6h 长提醒保留）。
 *
 * 落地语义：
 *  1. **活动闸（唯一周期闸）**：任务口径（链算 1、执行单元折叠、任务链入口不计 —— 单点复用
 *     `active-tasks.js#selfCheckTaskCountsOf`，⛔ 不造第二套）存在 `running + queued > 0` 的链/执行单元
 *     ⇒ 周期自检与巡检才执行；都不活跃 ⇒ 零注入（仅 trace 一行，不写 state/事件）。
 * 安装门等待 / hold-next-ring / 统一 paused 等等待态天然没有 running/queued（逐态实证见 m56/
 * 环5报告 §gap：R3 边界冻结窗口内票仍 running+pauseRequested 属**例外**，如实列 gap 交 R6/R7）。
 *  2. **同签名去重**：签名不变 ⇒ 不再按 20min 冷却重发（`WATCHDOG_ALERT_COOLDOWN_MS` 只留给告警通道）；
 * 仅**签名变化**即时注入；同签名但距上次成功注入 ≥ `SELF_CHECK_LONG_REMIND_MS`（6h）⇒ 长提醒一次。
 *  3. **不实现**：§F.2 quietReason 状态机（install-gate/hold-next-ring/user-paused/secretary-hold 静默机）、
 *     §F.3 DSH schedule seam 判定、24h 陈旧闸 —— 均被修订 8/10/11 覆盖（见环5报告 §偏差，非 gap）。
 * 秘书 hold 的 TTL 静默归 R6（`superagent_watchdog_control`）。
 *
 * 本质检/巡检通道独立性：告警（`watchdog/alert` 账本+事件+注入）与 L1–L3 升级的**阈值/层级语义不变**；
 * 本模块只决定"是否值得跑/是否该再注入周期摘要"，不参与任何告警抑制判定。
 */
import { selfCheckTaskCountsOf } from './active-tasks.js'
import { positiveInt, toMs, textOf } from './status-normalize.js'

/** 同签名长提醒间隔（6h；design-card §F.2 `LONG_REMIND_MS` 默认值；0=关）。 */
export const SELF_CHECK_LONG_REMIND_MS = 6 * 60 * 60 * 1000

/**
 * 早期环6：
 * 秘书 hold（`state.watchdog.holds`）的 scope 枚举与账本上限（与 `watchdog-control.js` 同源）。
 */
export const WATCHDOG_HOLD_SCOPES = Object.freeze(['workspace', 'chain', 'ticket'])
export const WATCHDOG_HOLDS_CAP = 50

/** 未注入时的抑制原因（`selfcheck/suppressed` 事件 payload.reason）。 */
export const SELF_CHECK_SUPPRESS_REASONS = Object.freeze({
  /** 同签名（未到 6h 长提醒）⇒ 不重复注入。 */
  SIGNATURE: 'signature',
  /** 已到注入时机但 lead 解析失败/为空 ⇒ 不猜目标、不注入。 */
  LEAD_MISSING: 'lead-missing',
  /** 注入调用失败（异常/返回 ok:false）⇒ 如实记录、不丢审计。 */
  INJECT_FAILED: 'inject-failed',
  /** 早期环6：秘书 hold 生效期 ⇒ 周期注入静默
   *  （**真异常仍注入**；hold 只影响周期摘要注入，不影响告警账本/L1–L3）。 */
  SECRETARY_HOLD: 'secretary-hold',
})

/** 注入时机原因（`selfcheck/injected` 事件 payload.reason）。 */
export const SELF_CHECK_DUE_REASONS = Object.freeze({
  SIGNATURE_CHANGED: 'signature-changed',
  LONG_REMIND: 'long-remind',
  /** 早期环6：上一轮注入失败（injectedOk=false）⇒ 本轮重试。 */
  INJECT_RETRY: 'inject-retry',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * 活动闸判定（唯一周期闸；修订 8/10/11）：
 * 任务口径计数复用 `selfCheckTaskCountsOf`（链算 1、执行单元折叠、任务链入口不计）；
 * `hasActivity = running + queued > 0`。
 *
 * @param {object} state storage.readState() 视图或原始 state
 * @returns {{counts:{running:number,queued:number,needsYou:number,failed:number,pausedTasks:number,activeTasks:number},
 *   running:number, queued:number, hasActivity:boolean}}
 */
export function selfCheckActivityOf(state) {
  let counts
  try {
    counts = selfCheckTaskCountsOf(state)
  } catch {
    counts = { running: 0, queued: 0, needsYou: 0, failed: 0, pausedTasks: 0, activeTasks: 0 }
  }
  const safe = isObject(counts) ? counts : {}
  const running = positiveInt(safe.running)
  const queued = positiveInt(safe.queued)
  return {
    counts: {
      running,
      queued,
      needsYou: positiveInt(safe.needsYou),
      failed: positiveInt(safe.failed),
      pausedTasks: positiveInt(safe.pausedTasks),
      activeTasks: positiveInt(safe.activeTasks),
    },
    running,
    queued,
    hasActivity: running + queued > 0,
  }
}

/**
 * 周期自检签名。
 *
 * 早期版本 R6-K：**纳入 needsAttention /
 * needsAttentionBySource** —— 旧签名只有 `status|queued|needsYou|...` 7 段，待裁项数变化
 * （真机实证 3→5）签名不变 ⇒ `selfcheck/suppressed reason=signature`，变化永远不触发注入。
 *
 * 格式：历史 7 段**逐字保留在前**（`running|needsYou|failed|alerts|installGatePending|chainPaused|escalations`），
 * 其后追加 2 段：`<needsAttention 总数>|<escalations,reviewPending,installGate,watchdog 明细>`。
 * 早期版本 / F9-E E2：followups 退役 ⇒ 明细段删除 followups（四来源）。
 * 纯函数、永不抛。
 */
export function selfCheckSignatureOf(summary) {
  const i = isObject(summary) ? summary : {}
  const bySource = isObject(i.needsAttentionBySource) ? i.needsAttentionBySource : {}
  return [
    positiveInt(i.running),
    positiveInt(i.needsYou),
    positiveInt(i.failed),
    positiveInt(i.alerts),
    positiveInt(i.installGatePending),
    positiveInt(i.chainPaused),
    positiveInt(i.escalations),
    positiveInt(i.needsAttention),
    [
      positiveInt(bySource.escalations),
      positiveInt(bySource.reviewPending),
      positiveInt(bySource.installGate),
      positiveInt(bySource.watchdog),
    ].join(','),
  ].join('|')
}

/**
 * 注入判定（同签名不重复注入；去掉 20min 冷却重发）：
 * ```
 * sameSignature = signature === previous.signature
 * longRemind    = LONG_REMIND_MS>0 && previous.injectedAt 存在 && now-injectedAt >= LONG_REMIND_MS
 * retryAfterFailure = previous.injectedOk === false      // 早期环6：上次注入失败 ⇒ 本轮重试
 * due           = !sameSignature || longRemind || retryAfterFailure
 * ```
 *
 * @param {{signature:string, previous?:object, nowMs?:number, longRemindMs?:number}} input
 * @returns {{due:boolean, sameSignature:boolean, longRemind:boolean, retryAfterFailure:boolean, reason:string|null}}
 */
export function selfCheckDueOf(input = {}) {
  const i = isObject(input) ? input : {}
  const previous = isObject(i.previous) ? i.previous : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const remindMs = Number.isFinite(i.longRemindMs) && i.longRemindMs >= 0
    ? i.longRemindMs
    : SELF_CHECK_LONG_REMIND_MS
  const sameSignature = textOf(previous.signature) !== '' && textOf(previous.signature) === textOf(i.signature)
  const prevInjectedMs = toMs(previous.injectedAt)
  const longRemind = remindMs > 0 && prevInjectedMs !== undefined && nowMs - prevInjectedMs >= remindMs
  // 早期环6：上一次真尝试注入但失败（injectedOk=false）⇒ 下一轮重新判定为 due
  // （lead 解析失败一段时间后恢复、签名未变时不再长期 suppressed）。
  const retryAfterFailure = previous.injectedOk === false
  const due = !sameSignature || longRemind || retryAfterFailure
  const reason = !due
    ? null
    : (!sameSignature
      ? SELF_CHECK_DUE_REASONS.SIGNATURE_CHANGED
      : (longRemind ? SELF_CHECK_DUE_REASONS.LONG_REMIND : SELF_CHECK_DUE_REASONS.INJECT_RETRY))
  return { due, sameSignature, longRemind, retryAfterFailure, reason }
}

/**
 * 早期环6：
 * **秘书 hold 判定（纯函数）** —— hold 账本 `state.watchdog.holds`（per-workspace）读取/过期/命中。
 *
 * 口径（写死）：
 *  - hold 行形状 `{holdId, scope:'workspace'|'chain'|'ticket', id, reason, note, createdAt, expiresAt, by}`；
 *  - `expiresAt` 必填且必须可解析（TTL/显式 expiresAt 由工具层强制）；**不可解析 ⇒ 视为过期**
 *    （⛔ 不允许一条坏行永久静默 watchdog）；
 *  - scope 命中：`workspace`=整个工作区；`chain`=本区 `state.chains[id]` 存在；`ticket`=本区
 *    `state.tickets[id]` 存在（对象已不存在 ⇒ 不命中，残留 hold 不再静默）；
 *  - 本模块只做**判定**：不改 state、不发事件、永不抛（过期清理归 `watchdog-control.js` 工具执行体）。
 */

/** 归一化一条 hold 行（非法 ⇒ null）。 */
function normalizeHoldRow(row) {
  if (!isObject(row)) return null
  const holdId = textOf(row.holdId)
  const scope = textOf(row.scope)
  if (holdId === '' || !WATCHDOG_HOLD_SCOPES.includes(scope)) return null
  const expiresAt = textOf(row.expiresAt)
  if (expiresAt === '') return null
  return {
    holdId,
    scope,
    id: textOf(row.id),
    reason: textOf(row.reason),
    note: textOf(row.note),
    createdAt: textOf(row.createdAt) || null,
    expiresAt,
    by: textOf(row.by) || null,
  }
}

/** 读全部 hold 行（归一化；非法行丢弃；不判过期）。 */
export function holdsOf(state) {
  const raw = isObject(state?.watchdog) && Array.isArray(state.watchdog.holds) ? state.watchdog.holds : []
  const out = []
  for (const row of raw) {
    const normalized = normalizeHoldRow(row)
    if (normalized !== null) out.push(normalized)
  }
  return out
}

/** hold 是否已过期（expiresAt 不可解析 ⇒ 视为过期，fail-safe）。 */
export function isHoldExpired(row, nowMs) {
  const parsed = toMs(isObject(row) ? row.expiresAt : undefined)
  if (parsed === undefined) return true
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  return parsed <= now
}

/**
 * 作用到本 state（本工作区/本链/本票）且**未过期**的 hold 行。
 * @param {object} state storage.readState() 视图或原始 state
 * @param {number} [nowMs]
 * @returns {Array<object>} 归一化 hold 行（未过期且 scope 命中）
 */
export function activeHoldsOf(state, nowMs = Date.now()) {
  const out = []
  let rows = []
  try {
    rows = holdsOf(state)
  } catch {
    return out
  }
  const chains = isObject(state?.chains) ? state.chains : {}
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  for (const row of rows) {
    if (isHoldExpired(row, nowMs)) continue
    if (row.scope === 'workspace') { out.push(row); continue }
    if (row.scope === 'chain') {
      if (row.id !== '' && isObject(chains[row.id])) out.push(row)
      continue
    }
    if (row.scope === 'ticket') {
      if (row.id !== '' && isObject(tickets[row.id])) out.push(row)
    }
  }
  return out
}

/** 是否存在生效中的秘书 hold（周期自检/巡检注入抑制的叠加判据）。 */
function isHoldActiveOf(state, nowMs = Date.now()) {
  try {
    return activeHoldsOf(state, nowMs).length > 0
  } catch {
    return false
  }
}

/**
 * 注入审计字段（design-card §I.1/§I.2）：
 * - `injectedTo` = 真实 lead 会话 id（resolver 返回目标；解析失败/空 ⇒ null，⛔ 不伪造）；
 * - `injectedMode` = 注入模式（`inject`/`notice`/`cold`/`steer`…，取注入返回；失败 ⇒ null）；
 * - `injectedOk` = 本次是否真投出（boolean）；
 * - `injectedCode` = 注入 code（成功=注入器 code，如 `injected`/`steered`；失败=失败 code）。
 *
 * @param {{lead?:string, result?:object, failCode?:string}} input
 * @returns {{injectedTo:string|null, injectedMode:string|null, injectedOk:boolean, injectedCode:string|null}}
 */
export function injectionAuditOf(input = {}) {
  const i = isObject(input) ? input : {}
  const lead = textOf(i.lead)
  const result = isObject(i.result) ? i.result : undefined
  const ok = result !== undefined && result.ok === true && lead !== ''
  const resultCode = result !== undefined ? textOf(result.code) : ''
  return {
    injectedTo: lead !== '' ? lead : null,
    injectedMode: ok ? (textOf(result.mode) || 'inject') : null,
    injectedOk: ok,
    // 注入 code：成功=注入器 code（injected/steered/notice/cold…）；失败=注入器失败 code 优先，
    // 其次调用方给的 fallback（lead-session-missing/inject-failed/inject-unavailable…）；都没有 ⇒ null。
    injectedCode: ok ? (resultCode || null) : (resultCode || textOf(i.failCode) || null),
  }
}
