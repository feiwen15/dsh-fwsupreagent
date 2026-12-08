/**
 * watchdog-control.js — 早期版本 / 0.6.37 环6
 * **秘书面 `superagent_watchdog_control` 的执行体**（status/set/hold/resume/holds）。
 *
 * 口径来源（现行）：
 *  - design-card §G.1（action/入参/返回/校验）、§G.2（**即时生效**：`saveSettings` + `watchdogRunner.reschedule()`，
 * 不重启 DSH）、§G.3（仅秘书面；TTL 必填 5–1440min；⛔ 不能关真异常告警/L1–L3；审计事件；state 形状）；
 *  - lead-rulings 修订 8/10（§F.3 DSH schedule 作废 ⇒ `status.schedule` 不实现，改为 hold/活动闸视图）
 * 与修订 11（`state.watchdog.holds` 由 R6 落地，供周期自检/巡检叠加静默）；
 *  - lead 工单附注③（hold 生效期纳入自检/巡检抑制）、④（注入失败重试）、⑤（边界）。
 *
 * 分工：**本模块只做执行体**（真实 IO 依赖由 `index.js` 注入）；参数校验/工具契约在
 * `plugin/host/tools-main.js`（工具层只做参数校验 + fireHook），纯判定在 `selfcheck-quiet.js`
 * （`activeHoldsOf`/`isHoldActiveOf`，watchdog-runner 两个闸点共用同一实现）。
 *
 * 边界（写死）：
 *  - ⛔ 不能关闭真异常告警与 L1–L3：`set` 只改 `settings.selfCheckMinutes`（0=关周期摘要）；无
 *    watchdogEnabled/阈值/升级参数；hold 只影响周期自检/巡检的**注入**，告警账本（state/事件）、
 * 巡检执行与 escalation tick 不受影响（`watchdog-runner.js` 保证）。
 *  - ⛔ 不手改历史 state：hold 账本用 `withState` 只增删 `state.watchdog.holds`；
 *  - hold 必须 TTL（5–1440min）或显式 `expiresAt`；过期自动失效（`holds` 动作清理并记
 *    `watchdog/hold-expired`）；
 *  - 默认值不变：无 settings 时 20min（`DEFAULT_WATCHDOG_SETTINGS.selfCheckMinutes`，本模块不写该常量）。
 */
import {
  WATCHDOG_HOLDS_CAP,
  WATCHDOG_HOLD_SCOPES,
  activeHoldsOf,
  holdsOf,
  isHoldExpired,
} from './selfcheck-quiet.js'
import { toMs, textOf } from './status-normalize.js'

/** action 枚举（工具定义 `superagent_watchdog_control.action`）。 */
export const WATCHDOG_CONTROL_ACTIONS = Object.freeze(['status', 'set', 'hold', 'resume', 'holds'])

/** hold scope 枚举（与 `selfcheck-quiet.js` 纯判定同源；工具定义用）。 */
export { WATCHDOG_HOLD_SCOPES }

/**
 * 范围/上限（与 `board.js` SETTINGS_RULES.selfCheckMinutes `{min:0,max:240,zeroOrMin:5}` 同口径）：
 * `intervalMinutes` 0=关 或 5–240；hold TTL 5–1440min。
 */
export const WATCHDOG_CONTROL_LIMITS = Object.freeze({
  intervalMinutes: Object.freeze({ min: 5, max: 240 }),
  ttlMinutes: Object.freeze({ min: 5, max: 1440 }),
  reasonMax: 200,
  noteMax: 2000,
  holdsCap: WATCHDOG_HOLDS_CAP,
})

/** 默认周期自检间隔（= watchdog-runner/board 默认 20min；本模块只读，不新增 settings 键）。 */
export const DEFAULT_SELF_CHECK_MINUTES = 20

/** 审计事件（design-card §G.3）。 */
export const WATCHDOG_CONTROL_EVENTS = Object.freeze({
  SETTINGS_UPDATED: 'watchdog/settings-updated',
  HOLD_SET: 'watchdog/hold-set',
  HOLD_CLEAR: 'watchdog/hold-clear',
  HOLD_EXPIRED: 'watchdog/hold-expired',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 非法参数失败（工具层同 code：`superagent/invalid-args`）。 */
function invalid(message) {
  return { ok: false, code: 'superagent/invalid-args', message }
}

/** ISO（非法 ⇒ null）。 */
function isoOf(ms) {
  try {
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : null
  } catch {
    return null
  }
}

/**
 * `selfCheckMinutes` 归一：0=关；5–240 合法；非法/缺失 ⇒ null（调用方回默认）。
 * @param {unknown} value
 * @returns {number|null}
 */
function normalizeSelfCheckMinutes(value) {
  const raw = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(raw)) return null
  if (raw === 0) return 0
  const { min, max } = WATCHDOG_CONTROL_LIMITS.intervalMinutes
  return raw >= min && raw <= max ? raw : null
}

/** hold 行的对外投影（JSON-safe；不含内部实现细节）。 */
function publicHoldRow(row) {
  const normalized = isObject(row) ? row : {}
  return {
    holdId: textOf(normalized.holdId),
    scope: textOf(normalized.scope),
    id: textOf(normalized.id) || null,
    reason: textOf(normalized.reason),
    note: textOf(normalized.note) || null,
    createdAt: textOf(normalized.createdAt) || null,
    expiresAt: textOf(normalized.expiresAt) || null,
    by: textOf(normalized.by) || null,
  }
}

/** 新 holdId（时间戳 base36 + 计数，单进程唯一；不依赖随机数）。 */
let holdSeq = 0
function nextHoldId(nowMs) {
  holdSeq += 1
  return `hold-${nowMs.toString(36)}-${holdSeq.toString(36)}`
}

// ---------------------------------------------------------------------------
// 早期版本 R3 / G5：**workspace 暂停的明确信号**
//
// 现状缺口（FU 原文）：workspace 级作息暂停在「批边界空闲、无 active chain/ticket 可标记」时
// 无暂停信号（pauseScope 对空账本 = nothing-to-pause）⇒ D1 条件④读不到暂停，scope 未收口 +
// lead>60min 仍可能 nudge。
//
// 等价实现（与 FO「pause SOP 强制绑 watchdog hold」口径一致，选择理由见 `早期证据目录` §5）：
//  - pause 执行体（index.js `applyPauseNow`，仅 scope=workspace 且 applied 成功）在**同一 withState
// 事务**内强制绑定一条 workspace 级 watchdog hold（`reason` 前缀 `pause:`，TTL 走既有上限 1440min）；
//  - D1 既有 `workspaceSilentReading`（scopes.js → selfcheck-quiet.js#activeHoldsOf）即可读到该信号 ⇒
//    `reason='workspace-silent'`，⛔ 不新增 D1 判定点/不改 scopes.js（早期版本交付件保持逐字节一致）；
//  - resume(workspace) 由执行体清理这些 hold（只清 `pause:` 前缀行，⛔ 不动用户手工 hold），审计沿用既有
//    `watchdog/hold-set` / `watchdog/hold-clear` 事件（⛔ 不新增事件 kind/状态字段/注入点）。
// ---------------------------------------------------------------------------

/** workspace 暂停 hold 的 reason 前缀（isWorkspacePauseHold 的单一判据）。 */
export const PAUSE_WORKSPACE_HOLD_REASON_PREFIX = 'pause:'
/** workspace 暂停 hold 的 TTL（分钟；沿用既有 hold 上限 1440，⛔ 禁止无限静默）。 */
export const PAUSE_WORKSPACE_HOLD_TTL_MINUTES = WATCHDOG_CONTROL_LIMITS.ttlMinutes.max

/** 行是否为「workspace 暂停」hold（纯读；永不抛）。 */
function isWorkspacePauseHoldRow(row) {
  if (!isObject(row)) return false
  return textOf(row.scope) === 'workspace'
    && textOf(row.reason).startsWith(PAUSE_WORKSPACE_HOLD_REASON_PREFIX)
}

/**
 * 读 workspace 暂停 hold 行（只读快照；非法 ⇒ []）。供测试/看板/诊断复用，⛔ 不改 state。
 * @param {object} state
 * @returns {object[]}
 */
function workspacePauseHoldRowsOf(state) {
  try {
    const rows = isObject(state?.watchdog) && Array.isArray(state.watchdog.holds) ? state.watchdog.holds : []
    return rows.filter(isWorkspacePauseHoldRow).map((row) => JSON.parse(JSON.stringify(row)))
  } catch {
    return []
  }
}

// ---------------------------------------------------------------------------
// 早期版本 A6/7 D6：**长暂停 TTL（1440min）独立载体**（纯读侧）。
//
// 缺口（已核实）：workspace 暂停信号唯一载体是 `state.watchdog.holds` 的 `pause:*` 行（TTL 上限 1440min）；
// 到期后 `activeHoldsOf` 不再认它 ⇒ 空批边界（无 paused chain/ticket 行可读）时 >24h 长暂停**不可见**
// （D1 可能恢复 nudge、lead 也无从识别）。写入侧在 B 文件 index.js（本环不改）；本模块新增**纯读**派生：
//  - **独立载体 = 已过期的 `pause:` hold 行本身**（state.json 持久化 ⇒ 重启后仍可读；与「paused chain/ticket
// 行」并列，不再要求 hold active）。⛔ 本函数只读：不写 state、不续期 expiresAt、不发事件、不加定时器。
//  - 读侧把 expired 载体并入 `scopes.js#workspacePauseReading` ⇒ D1 长暂停不 nudge（既有 workspace-paused
// 分支）；`workspaceSilentReading` 仍只认 active（「暂停识别」与「注入静默」两口径分离，SOP 写明）。
// 处置：lead 显式 `superagent_resume(scope=workspace)`（既有执行体清 `pause:` 行）/ 重新 pause 刷新 hold；
// ⛔ 不自动续期。SOP = `docs/口径-长暂停TTL与暂停信号SOP.md`。
// ---------------------------------------------------------------------------

/** 归一化一条 pause carrier 行（稳定字段形状；永不抛）。 */
function pauseCarrierRowOf(row) {
  const expiresAt = textOf(row.expiresAt) || null
  return {
    holdId: textOf(row.holdId) || null,
    scope: 'workspace',
    reason: textOf(row.reason) || null,
    note: textOf(row.note) || null,
    createdAt: textOf(row.createdAt) || null,
    expiresAt,
    expiredAt: expiresAt,
    by: textOf(row.by) || null,
  }
}

/**
 * **workspace 暂停独立载体读数**（纯读；永不抛；⛔ 不改 state/不续期/不发事件）。
 *
 * @param {object} state storage state 文档（只读）
 * @param {number} [nowMs] 判定时刻（缺省 Date.now()）
 * @returns {{active:object[], expired:object[], longPause:object|null}}
 *   - `active`：未过期的 pause hold（= 既有单一载体语义）；
 *   - `expired`：已过期的 pause hold（**第二个载体**，hold TTL 到期后仍可识别长暂停）；
 *   - `longPause`：`expired` 中 createdAt 最新的一条（含 holdId/reason/expiresAt/expiredAt/by），无 ⇒ null。
 */
export function workspacePauseCarrierOf(state, nowMs) {
  try {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now()
    const active = []
    const expired = []
    for (const row of workspacePauseHoldRowsOf(state)) {
      const carrier = pauseCarrierRowOf(row)
      const expiresMs = toMs(carrier.expiresAt)
      if (expiresMs !== undefined && expiresMs > now) active.push(carrier)
      else expired.push(carrier)
    }
    let longPause = null
    for (const row of expired) {
      if (longPause === null) { longPause = row; continue }
      const candidateMs = toMs(row.createdAt) ?? 0
      const currentMs = toMs(longPause.createdAt) ?? 0
      if (candidateMs > currentMs) longPause = row
    }
    return { active, expired, longPause }
  } catch {
    return { active: [], expired: [], longPause: null }
  }
}

/**
 * 在 state 上绑定/刷新「workspace 暂停」watchdog hold（纯内存；调用方必须在 `withState` 事务内调用）。
 *
 * 幂等：已有 pause hold ⇒ 刷新 expiresAt（取更晚者）/reason/by/note，不新增重复行；
 * 行形状与 `superagent_watchdog_control` 写的 hold 完全一致（selfcheck-quiet#activeHoldsOf 可读）。
 *
 * @param {object} state storage state 文档（原地改）
 * @param {{at?:string, by?:string, reason?:string, nowMs?:number, ttlMinutes?:number}} [options]
 * @returns {{ok:boolean, changed:boolean, hold:object|null}}
 */
export function bindWorkspacePauseHoldInPlace(state, options = {}) {
  try {
    if (!isObject(state)) return { ok: false, changed: false, hold: null }
    const o = isObject(options) ? options : {}
    const nowMs = Number.isFinite(o.nowMs) ? o.nowMs : (toMs(o.at) ?? Date.now())
    const at = textOf(o.at) || isoOf(nowMs) || new Date(nowMs).toISOString()
    const by = textOf(o.by) || 'secretary'
    const rawReason = textOf(o.reason) || 'user'
    const holdReason = `${PAUSE_WORKSPACE_HOLD_REASON_PREFIX}${rawReason}`.slice(0, WATCHDOG_CONTROL_LIMITS.reasonMax)
    const ttlMinutes = Number.isInteger(o.ttlMinutes)
      && o.ttlMinutes >= WATCHDOG_CONTROL_LIMITS.ttlMinutes.min
      && o.ttlMinutes <= WATCHDOG_CONTROL_LIMITS.ttlMinutes.max
      ? o.ttlMinutes
      : PAUSE_WORKSPACE_HOLD_TTL_MINUTES
    const expiresAt = isoOf(nowMs + ttlMinutes * 60000)
    const note = `workspace pause bound by pause host（by=${by}，reason=${rawReason}；resume(workspace) 解除）`.slice(0, WATCHDOG_CONTROL_LIMITS.noteMax)
    const watchdog = isObject(state.watchdog) ? state.watchdog : {}
    const rows = Array.isArray(watchdog.holds) ? watchdog.holds.filter(isObject) : []
    const existing = rows.find(isWorkspacePauseHoldRow)
    if (existing !== undefined) {
      let changed = false
      const previousExpiresMs = toMs(existing.expiresAt)
      if (previousExpiresMs === undefined || (toMs(expiresAt) ?? 0) > previousExpiresMs) {
        existing.expiresAt = expiresAt
        changed = true
      }
      if (textOf(existing.reason) !== holdReason) { existing.reason = holdReason; changed = true }
      if (textOf(existing.by) !== by) { existing.by = by; changed = true }
      if (textOf(existing.note) !== note) { existing.note = note; changed = true }
      state.watchdog = { ...watchdog, holds: rows }
      return { ok: true, changed, hold: JSON.parse(JSON.stringify(existing)) }
    }
    const row = {
      holdId: nextHoldId(nowMs),
      scope: 'workspace',
      reason: holdReason,
      note,
      createdAt: at,
      expiresAt,
      by,
    }
    rows.push(row)
    // 与 hold() 同口径：cap 50，超出淘汰最早到期行（不淘汰刚创建的）。
    const sorted = [...rows].sort((left, right) => (toMs(left.expiresAt) ?? 0) - (toMs(right.expiresAt) ?? 0))
    const overflow = Math.max(0, rows.length - WATCHDOG_HOLDS_CAP)
    const kept = overflow === 0 ? rows : rows.filter((item) => !sorted.slice(0, overflow).includes(item))
    state.watchdog = { ...watchdog, holds: kept }
    return { ok: true, changed: true, hold: JSON.parse(JSON.stringify(row)) }
  } catch {
    return { ok: false, changed: false, hold: null }
  }
}

/**
 * 清理 state 上的「workspace 暂停」watchdog hold（纯内存；调用方在 `withState` 事务内调用）。
 * 只清 `pause:` 前缀行；用户/秘书手工 hold 不受影响。幂等：无匹配 ⇒ cleared=[]。
 * @param {object} state
 * @returns {{ok:boolean, cleared:object[]}}
 */
export function clearWorkspacePauseHoldsInPlace(state) {
  try {
    if (!isObject(state) || !isObject(state.watchdog) || !Array.isArray(state.watchdog.holds)) {
      return { ok: true, cleared: [] }
    }
    const rows = state.watchdog.holds.filter(isObject)
    const cleared = rows.filter(isWorkspacePauseHoldRow)
    if (cleared.length === 0) return { ok: true, cleared: [] }
    state.watchdog = { ...state.watchdog, holds: rows.filter((row) => !cleared.includes(row)) }
    return { ok: true, cleared: cleared.map((row) => JSON.parse(JSON.stringify(row))) }
  } catch {
    return { ok: true, cleared: [] }
  }
}

/**
 * 创建秘书面 watchdog 控制执行体（真实 IO 由 `index.js` 注入；测试用内存 fake）。
 *
 * @param {object} deps
 * @param {(workspace:string)=>Promise<object>} deps.readState 归一化 state 视图（storage.readState）
 * @param {(workspace:string, mutate:(state:object)=>any)=>Promise<any>} deps.withState（storage.withState）
 * @param {(workspace:string, event:object)=>Promise<any>} deps.appendEvent（storage.appendEvent）
 * @param {(workspace:string)=>Promise<{ok:boolean,settings?:object,code?:string}>} deps.loadSettings（board.loadSettings）
 * @param {(workspace:string, patch:object)=>Promise<{ok:boolean,settings?:object,changed?:string[],code?:string}>} deps.saveSettings（board.saveSettings）
 * @param {()=>object|null} [deps.watchdogStatus]（watchdogRunner.status）
 * @param {()=>Promise<object>} [deps.reschedule]（watchdogRunner.reschedule —— `set` 即时生效）
 * @param {()=>number} [deps.now]
 * @param {(line:string)=>void} [deps.trace]
 * @returns {{action:(input:object)=>Promise<object>, status:Function, set:Function, hold:Function, resume:Function, holds:Function}}
 */
export function createWatchdogControl(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const clock = typeof d.now === 'function' ? d.now : () => Date.now()
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowMsOf = () => {
    try {
      const value = clock()
      return Number.isFinite(value) ? value : Date.now()
    } catch {
      return Date.now()
    }
  }
  const safeEvent = async (workspace, event) => {
    try {
      if (typeof d.appendEvent === 'function') await d.appendEvent(workspace, event)
    } catch (error) {
      traceFn(`watchdog control event failed: ${String(error)}`)
    }
  }
  const readStateOf = async (workspace) => {
    try {
      if (typeof d.readState === 'function') return await d.readState(workspace)
    } catch (error) {
      traceFn(`watchdog control readState failed: ${String(error)}`)
    }
    return {}
  }
  const loadSettingsOf = async (workspace) => {
    try {
      if (typeof d.loadSettings === 'function') {
        const loaded = await d.loadSettings(workspace)
        if (isObject(loaded) && loaded.ok === true && isObject(loaded.settings)) return loaded.settings
      }
    } catch (error) {
      traceFn(`watchdog control loadSettings failed: ${String(error)}`)
    }
    return undefined
  }
  /** 当前 `selfCheckMinutes`（缺省 = 20 默认；0=关）。 */
  const selfCheckMinutesOf = async (workspace) => {
    const settings = await loadSettingsOf(workspace)
    const normalized = normalizeSelfCheckMinutes(settings?.selfCheckMinutes)
    return normalized === null ? DEFAULT_SELF_CHECK_MINUTES : normalized
  }
  const intervalMsOfMinutes = (minutes) => (minutes === 0 ? null : minutes * 60000)

  /**
   * 只读状态（selfCheck 开/关、间隔、下次预计、最近一次、hold/静默原因与来源）。
   * @param {{workspace:string}} input
   */
  async function status(input = {}) {
    const workspace = textOf(input.workspace)
    if (workspace === '') return invalid('`workspace` 为空（看板/工具必须绑定工作区）')
    const nowMs = nowMsOf()
    const selfCheckMinutes = await selfCheckMinutesOf(workspace)
    const intervalMs = intervalMsOfMinutes(selfCheckMinutes)
    const stateDoc = await readStateOf(workspace)
    const holds = activeHoldsOf(stateDoc, nowMs)
    const runnerStatus = (() => {
      try { return isObject(d.watchdogStatus) ? d.watchdogStatus() : (typeof d.watchdogStatus === 'function' ? d.watchdogStatus() : null) } catch { return null }
    })()
    const stored = isObject(stateDoc?.selfCheck) ? stateDoc.selfCheck : {}
    const lastCheckAt = textOf(runnerStatus?.lastSelfCheckAt) || textOf(stored.lastCheckAt) || null
    const lastCheckMs = toMs(lastCheckAt)
    const baseMs = lastCheckMs !== undefined && lastCheckMs <= nowMs ? lastCheckMs : nowMs
    const nextExpectedAt = intervalMs === null ? null : isoOf(Math.max(nowMs, baseMs + intervalMs))
    return {
      ok: true,
      workspace,
      enabled: selfCheckMinutes > 0,
      selfCheckMinutes,
      intervalMinutes: selfCheckMinutes,
      intervalMs,
      nextExpectedAt,
      lastCheckAt,
      lastInjectedAt: textOf(stored.injectedAt) || null,
      // 最近一次成功注入目标：state.selfCheck.injectedTo 优先；旧账本缺 ⇒ runner.status 的
      // lastSelfCheckTarget 兜底（⛔ 不伪造：两者都无 ⇒ null）。
      lastInjectedTo: textOf(stored.injectedTo) || textOf(runnerStatus?.lastSelfCheckTarget) || null,
      lastResult: isObject(runnerStatus?.lastSelfCheckResult) ? runnerStatus.lastSelfCheckResult : null,
      selfCheckGate: textOf(runnerStatus?.selfCheckGate) || 'activity:running-or-queued',
      holdActive: holds.length > 0,
      quietReason: holds.length > 0 ? 'secretary-hold' : null,
      quietSource: holds.length > 0 ? textOf(holds[0].holdId) || null : null,
      holds: holds.map(publicHoldRow),
      holdsCount: holds.length,
      note: 'set 只影响周期自检注入；⛔ 告警（state.watchdog.alerts）与 escalation L1–L3 不受影响',
      at: isoOf(nowMs),
    }
  }

  /**
   * 改自检开关/间隔（即时生效：saveSettings + reschedule，不重启 DSH）。
   * @param {{workspace:string, enabled?:boolean, intervalMinutes?:number, by?:string}} input
   */
  async function set(input = {}) {
    const workspace = textOf(input.workspace)
    if (workspace === '') return invalid('`workspace` 为空')
    const hasInterval = input.intervalMinutes !== undefined && input.intervalMinutes !== null
    const hasEnabled = typeof input.enabled === 'boolean'
    if (!hasInterval && !hasEnabled) return invalid('`set` 需要 `intervalMinutes` 或 `enabled` 其一（幂等）')
    const current = await selfCheckMinutesOf(workspace)
    let nextMinutes
    if (hasInterval) {
      nextMinutes = normalizeSelfCheckMinutes(input.intervalMinutes)
      if (nextMinutes === null) {
        const { min, max } = WATCHDOG_CONTROL_LIMITS.intervalMinutes
        return invalid(`\`intervalMinutes\` 必须是 0（关）或 ${min}–${max} 的整数`)
      }
    }
    if (hasEnabled) {
      if (input.enabled === false) nextMinutes = 0
      else if (nextMinutes === undefined) nextMinutes = current === 0 ? DEFAULT_SELF_CHECK_MINUTES : current
    }
    // 显式冲突（一个要开一个要关）⇒ 拒绝（不让调用方以为生效；避免静默按其一执行）。
    if (hasInterval && hasEnabled) {
      const wantsOn = input.enabled !== false
      const intervalOn = nextMinutes !== 0
      if (wantsOn !== intervalOn) {
        return invalid('`enabled` 与 `intervalMinutes` 冲突（一个要开、一个要关）⇒ 只传其一或给一致值')
      }
    }
    if (typeof d.saveSettings !== 'function') {
      return { ok: false, code: 'watchdog-control/settings-unavailable', message: 'saveSettings 未接线（index.js 装配）' }
    }
    const saved = await (async () => {
      try { return await d.saveSettings(workspace, { selfCheckMinutes: nextMinutes }) } catch (error) {
        return { ok: false, code: 'watchdog-control/settings-write-failed', message: String(error) }
      }
    })()
    if (saved?.ok !== true) {
      return { ok: false, code: saved?.code ?? 'watchdog-control/settings-write-failed', message: saved?.message ?? 'settings 写入失败' }
    }
    const changed = Array.isArray(saved.changed) ? saved.changed.filter((key) => typeof key === 'string') : []
    const effective = normalizeSelfCheckMinutes(saved?.settings?.selfCheckMinutes)
    const selfCheckMinutes = effective === null ? nextMinutes : effective
    const intervalMs = intervalMsOfMinutes(selfCheckMinutes)
    const nowMs = nowMsOf()
    if (changed.includes('selfCheckMinutes')) {
      // 审计事件（design-card §G.3 `watchdog/settings-updated`；与 board `settings/updated` 并存）。
      await safeEvent(workspace, {
        kind: WATCHDOG_CONTROL_EVENTS.SETTINGS_UPDATED,
        workspace,
        changed,
        selfCheckMinutes,
        enabled: selfCheckMinutes > 0,
        by: textOf(input.by) || null,
        at: isoOf(nowMs),
      })
    }
    // 即时生效：不重启 DSH，直接重排 runner 定时器（`watchdog-runner.js#reschedule`）。
    let rescheduled = { ok: false, code: 'reschedule-unavailable' }
    if (typeof d.reschedule === 'function') {
      try { rescheduled = await d.reschedule() } catch (error) {
        rescheduled = { ok: false, code: 'reschedule-failed', message: String(error) }
      }
    }
    return {
      ok: true,
      workspace,
      changed,
      selfCheckMinutes,
      intervalMinutes: selfCheckMinutes,
      enabled: selfCheckMinutes > 0,
      intervalMs,
      rescheduled: rescheduled?.ok !== false,
      selfCheckIntervalMs: Number.isFinite(rescheduled?.selfCheckIntervalMs) ? rescheduled.selfCheckIntervalMs : null,
      nextExpectedAt: intervalMs === null ? null : isoOf(nowMs + intervalMs),
      note: selfCheckMinutes === 0
        ? '周期自检摘要已关闭（selfCheckMinutes=0）；⛔ 告警扫描与 escalation L1–L3 不受影响（真异常照旧写账本/注入）'
        : '周期自检已开启；即时生效（reschedule，未重启 DSH）',
      at: isoOf(nowMs),
    }
  }

  /** 读 state 里的 hold 账本（raw 行；withState 内部用）。 */
  const rawHoldsOf = (live) => (isObject(live?.watchdog) && Array.isArray(live.watchdog.holds) ? live.watchdog.holds.filter(isObject) : [])

  /**
   * 在 withState 里清过期 hold 行，返回过期行（供调用方发 `watchdog/hold-expired`）。
   * @returns {object[]} 被清除的过期行
   */
  const purgeExpiredInPlace = (live, nowMs) => {
    const watchdog = isObject(live.watchdog) ? live.watchdog : {}
    const rows = rawHoldsOf(live)
    const kept = []
    const expired = []
    for (const row of rows) {
      if (isHoldExpired(row, nowMs)) expired.push(row)
      else kept.push(row)
    }
    if (expired.length > 0) {
      live.watchdog = { ...watchdog, holds: kept }
    }
    return expired
  }

  const emitExpired = async (workspace, expired, nowMs) => {
    for (const row of expired) {
      await safeEvent(workspace, {
        kind: WATCHDOG_CONTROL_EVENTS.HOLD_EXPIRED,
        workspace,
        holdId: textOf(row.holdId) || null,
        scope: textOf(row.scope) || null,
        id: textOf(row.id) || null,
        expiresAt: textOf(row.expiresAt) || null,
        at: isoOf(nowMs),
      })
    }
  }

  /**
   * 设 hold（TTL 必填 5–1440min 或 expiresAt；幂等：同 scope+id+reason 未过期 ⇒ 更新 expiresAt）。
   * @param {{workspace:string, scope:string, id?:string, reason:string, ttlMinutes?:number, expiresAt?:string, note?:string, by?:string}} input
   */
  async function hold(input = {}) {
    const workspace = textOf(input.workspace)
    if (workspace === '') return invalid('`workspace` 为空')
    const scope = textOf(input.scope)
    if (!WATCHDOG_HOLD_SCOPES.includes(scope)) return invalid(`\`scope\` 必须是 ${WATCHDOG_HOLD_SCOPES.join('/')} 之一`)
    const id = textOf(input.id)
    if (scope !== 'workspace' && id === '') return invalid(`\`id\` 在 scope=${scope} 时必填（链号/工单号）`)
    if (scope === 'workspace' && id !== '') return invalid('`id` 在 scope=workspace 时不允许（工作区级 hold 不针对单个对象）')
    const reason = textOf(input.reason)
    if (reason === '') return invalid('`reason` 必填（≤200 字，hold 原因写入账本/审计）')
    if (reason.length > WATCHDOG_CONTROL_LIMITS.reasonMax) return invalid(`\`reason\` 过长（max ${WATCHDOG_CONTROL_LIMITS.reasonMax}）`)
    const note = textOf(input.note)
    if (note.length > WATCHDOG_CONTROL_LIMITS.noteMax) return invalid(`\`note\` 过长（max ${WATCHDOG_CONTROL_LIMITS.noteMax}）`)
    const nowMs = nowMsOf()
    // TTL：ttlMinutes（5–1440）或显式 expiresAt（ISO，必须未来）——至少其一（禁止无限静默）。
    const hasTtl = input.ttlMinutes !== undefined && input.ttlMinutes !== null
    const hasExpiresAt = input.expiresAt !== undefined && input.expiresAt !== null && textOf(input.expiresAt) !== ''
    if (!hasTtl && !hasExpiresAt) return invalid('`ttlMinutes`（5–1440）或 `expiresAt`（ISO，未来时间）必填 —— ⛔ 禁止无限静默')
    let expiresMs
    const { min: ttlMin, max: ttlMax } = WATCHDOG_CONTROL_LIMITS.ttlMinutes
    if (hasTtl) {
      const ttl = typeof input.ttlMinutes === 'number' ? input.ttlMinutes : Number(input.ttlMinutes)
      if (!Number.isInteger(ttl) || ttl < ttlMin || ttl > ttlMax) return invalid(`\`ttlMinutes\` 必须是 ${ttlMin}–${ttlMax} 的整数`)
      expiresMs = nowMs + ttl * 60000
    } else {
      expiresMs = toMs(input.expiresAt)
      if (expiresMs === undefined) return invalid('`expiresAt` 必须是可解析的 ISO 时间')
      if (expiresMs <= nowMs) return invalid('`expiresAt` 必须在未来（过期 hold 无意义）')
    }
    const expiresAt = isoOf(expiresMs)
    if (typeof d.withState !== 'function') {
      return { ok: false, code: 'watchdog-control/state-unavailable', message: 'withState 未接线（index.js 装配）' }
    }
    const stateDoc = await readStateOf(workspace)
    // scope/id 必须能对应到本区账本对象（防止 hold 写错工作区/错对象）。
    if (scope === 'chain' && !isObject(stateDoc?.chains?.[id])) {
      return { ok: false, code: 'superagent/not-found', message: `链 ${id} 不在本工作区账本（scope/id 不匹配）` }
    }
    if (scope === 'ticket' && !isObject(stateDoc?.tickets?.[id])) {
      return { ok: false, code: 'superagent/not-found', message: `工单 ${id} 不在本工作区账本（scope/id 不匹配）` }
    }
    const outcome = await (async () => {
      try {
        return await d.withState(workspace, (live) => {
          const expired = purgeExpiredInPlace(live, nowMs)
          const watchdog = isObject(live.watchdog) ? live.watchdog : {}
          const rows = rawHoldsOf(live)
          let changed = true
          let row = rows.find((item) => textOf(item.scope) === scope && textOf(item.id) === id && textOf(item.reason) === reason)
          if (row !== undefined) {
            // 幂等：同 scope+id+reason 未过期 ⇒ 更新 expiresAt（取更晚者），changed=false。
            const previousMs = toMs(row.expiresAt)
            changed = false
            if (previousMs === undefined || expiresMs > previousMs) row.expiresAt = expiresAt
            if (note !== '' && row.note !== note) { row.note = note; }
          } else {
            row = {
              holdId: nextHoldId(nowMs),
              scope,
              ...(id === '' ? {} : { id }),
              reason,
              ...(note === '' ? {} : { note }),
              createdAt: isoOf(nowMs),
              expiresAt,
              by: textOf(input.by) || null,
            }
            rows.push(row)
          }
          // cap 50：超出淘汰**最早到期**行（不淘汰刚创建的）。
          const sorted = [...rows].sort((left, right) => (toMs(left.expiresAt) ?? 0) - (toMs(right.expiresAt) ?? 0))
          const overflow = Math.max(0, rows.length - WATCHDOG_HOLDS_CAP)
          const kept = overflow === 0 ? rows : rows.filter((item) => !sorted.slice(0, overflow).includes(item))
          live.watchdog = { ...watchdog, holds: kept }
          return { changed, hold: JSON.parse(JSON.stringify(row)), expired }
        })
      } catch (error) {
        return { ok: false, code: 'watchdog-control/state-write-failed', message: String(error) }
      }
    })()
    if (outcome?.ok === false) return { ok: false, code: outcome.code, message: outcome.message }
    await emitExpired(workspace, Array.isArray(outcome.expired) ? outcome.expired : [], nowMs)
    await safeEvent(workspace, {
      kind: WATCHDOG_CONTROL_EVENTS.HOLD_SET,
      workspace,
      holdId: outcome.hold?.holdId ?? null,
      scope,
      id: id === '' ? null : id,
      reason,
      note: note === '' ? null : note,
      createdAt: outcome.hold?.createdAt ?? null,
      expiresAt: outcome.hold?.expiresAt ?? null,
      changed: outcome.changed === true,
      by: textOf(input.by) || null,
      at: isoOf(nowMs),
    })
    const stateAfter = await readStateOf(workspace)
    return {
      ok: true,
      workspace,
      changed: outcome.changed === true,
      hold: publicHoldRow(outcome.hold),
      holdsCount: activeHoldsOf(stateAfter, nowMs).length,
      note: 'hold 只静默周期自检/巡检**注入**（TTL 到期自动解除）；⛔ 告警账本与 L1–L3 不受影响',
      at: isoOf(nowMs),
    }
  }

  /**
   * 提前解除 hold（幂等：不存在 ⇒ {ok:true, cleared:0}）。
   * @param {{workspace:string, holdId?:string, scope?:string, id?:string, by?:string}} input
   */
  async function resume(input = {}) {
    const workspace = textOf(input.workspace)
    if (workspace === '') return invalid('`workspace` 为空')
    const holdId = textOf(input.holdId)
    const scope = textOf(input.scope)
    const id = textOf(input.id)
    if (holdId === '' && scope === '') return invalid('`resume` 需要 `holdId` 或 `scope`（scope=workspace 清全部工作区 hold；chain/ticket 需 id）')
    if (scope !== '' && !WATCHDOG_HOLD_SCOPES.includes(scope)) return invalid(`\`scope\` 必须是 ${WATCHDOG_HOLD_SCOPES.join('/')} 之一`)
    if (scope !== '' && scope !== 'workspace' && id === '') return invalid(`\`id\` 在 scope=${scope} 时必填`)
    const nowMs = nowMsOf()
    if (typeof d.withState !== 'function') {
      return { ok: false, code: 'watchdog-control/state-unavailable', message: 'withState 未接线（index.js 装配）' }
    }
    const outcome = await (async () => {
      try {
        return await d.withState(workspace, (live) => {
          const expired = purgeExpiredInPlace(live, nowMs)
          const watchdog = isObject(live.watchdog) ? live.watchdog : {}
          const rows = rawHoldsOf(live)
          const cleared = []
          const kept = []
          for (const row of rows) {
            const matchById = holdId !== '' && textOf(row.holdId) === holdId
            const matchByScope = scope !== ''
              && textOf(row.scope) === scope
              && (scope === 'workspace' ? true : textOf(row.id) === id)
            if (matchById || matchByScope) cleared.push(row)
            else kept.push(row)
          }
          if (cleared.length > 0) live.watchdog = { ...watchdog, holds: kept }
          return { cleared: cleared.map((row) => JSON.parse(JSON.stringify(row))), expired }
        })
      } catch (error) {
        return { ok: false, code: 'watchdog-control/state-write-failed', message: String(error) }
      }
    })()
    if (outcome?.ok === false) return { ok: false, code: outcome.code, message: outcome.message }
    const cleared = Array.isArray(outcome.cleared) ? outcome.cleared : []
    for (const row of cleared) {
      await safeEvent(workspace, {
        kind: WATCHDOG_CONTROL_EVENTS.HOLD_CLEAR,
        workspace,
        holdId: textOf(row.holdId) || null,
        scope: textOf(row.scope) || null,
        id: textOf(row.id) || null,
        by: textOf(input.by) || null,
        at: isoOf(nowMs),
      })
    }
    await emitExpired(workspace, Array.isArray(outcome.expired) ? outcome.expired : [], nowMs)
    const stateAfter = await readStateOf(workspace)
    return {
      ok: true,
      workspace,
      cleared: cleared.length,
      clearedIds: cleared.map((row) => textOf(row.holdId)).filter((value) => value !== ''),
      holdsCount: activeHoldsOf(stateAfter, nowMs).length,
      at: isoOf(nowMs),
    }
  }

  /**
   * 列 hold（只读视图；过期行读取时自动清除并记 `watchdog/hold-expired` —— design-card §G.1）。
   * @param {{workspace:string}} input
   */
  async function holds(input = {}) {
    const workspace = textOf(input.workspace)
    if (workspace === '') return invalid('`workspace` 为空')
    const nowMs = nowMsOf()
    const stateDoc = await readStateOf(workspace)
    let rows = holdsOf(stateDoc)
    let expiredCleared = 0
    if (rows.some((row) => isHoldExpired(row, nowMs)) && typeof d.withState === 'function') {
      const outcome = await (async () => {
        try {
          return await d.withState(workspace, (live) => {
            const expired = purgeExpiredInPlace(live, nowMs)
            return { expired }
          })
        } catch (error) {
          traceFn(`watchdog control holds purge failed: ${String(error)}`)
          return { expired: [] }
        }
      })()
      await emitExpired(workspace, Array.isArray(outcome.expired) ? outcome.expired : [], nowMs)
      expiredCleared = Array.isArray(outcome.expired) ? outcome.expired.length : 0
      rows = holdsOf(await readStateOf(workspace))
    }
    const active = activeHoldsOf(await readStateOf(workspace), nowMs)
    const activeIds = new Set(active.map((row) => row.holdId))
    return {
      ok: true,
      workspace,
      holds: rows.filter((row) => !isHoldExpired(row, nowMs)).map(publicHoldRow),
      holdsCount: active.length,
      activeHoldIds: [...activeIds],
      expiredCleared,
      at: isoOf(nowMs),
    }
  }

  /**
   * 统一入口（index.js `setToolHooks.watchdogControl` 用它；action 分派）。
   * @param {{action?:string, workspace?:string}} input
   */
  async function action(input = {}) {
    const payload = isObject(input) ? input : {}
    const name = textOf(payload.action) || 'status'
    if (!WATCHDOG_CONTROL_ACTIONS.includes(name)) return invalid(`\`action\` 必须是 ${WATCHDOG_CONTROL_ACTIONS.join('/')} 之一`)
    try {
      if (name === 'status') return await status(payload)
      if (name === 'set') return await set(payload)
      if (name === 'hold') return await hold(payload)
      if (name === 'resume') return await resume(payload)
      return await holds(payload)
    } catch (error) {
      traceFn(`watchdog control ${name} failed: ${String(error)}`)
      return { ok: false, code: 'watchdog-control/internal', message: error instanceof Error ? error.message : String(error) }
    }
  }

  return { action, status, set, hold, resume, holds }
}
