/**
 * manager-context-guard.js — 早期版本 R2 / M2
 *
 * 一链一总管（per-chain / reuse 单总管）下的**上下文压力阈值兜底提示**：纯逻辑、零 IO、永不抛。
 *
 * 背景（M1 结论，见 `早期证据目录`）：
 *  - DSH 0.2.2-rc.5 每个 fwsuperagent preset 会话自带 stock `compaction-basic`（`auto=true` /
 *    `thresholdRatio=0.8`，`agent/pre-step` 自动触发）⇒ **live** 总管会话可被宿主自动压缩；
 *  - 但插件 host 面拿不到 preset realm 的 `ctx.compaction`（isolated），无法在 idle 窗口替总管压缩；
 * 冷/脱离 SessionStore 的会话又 `cannot append outside a SessionStore`（ENV-6）⇒ 显式压缩只能由
 *    root/lead 代办或换人交接。
 *  - ⇒ 长链（预计 ≥10 环）接近宿主自动压缩阈值时，插件在 I3（环边界压缩指令）附一条**只读提示**：
 * 到检查点阈值 ⇒ 建议 root 压缩/落检查点后再继续；到换人阈值 ⇒ 建议环边界换新总管（兜底）。
 *
 * 边界（硬约束）：
 *  - 本模块**只做判定与文案**（纯函数）；⛔ 不读盘、不注入、不改 state/settings、不自动换人、不伪造压缩成功；
 *  - 阈值默认值是本模块的代码常量；**运行期阈值由 apply 侧从 settings 读入并作 `thresholds` 入参传入**
 *    （`settings.managerContextCheckpointRatio` / `managerContextRotateRatio`，本模块 ⛔ 不自己读 settings）；
 *  - 只有 **非 per-ticket**（per-chain / reuse ⇒ 单总管贯穿）才有意义；per-ticket 每环已换人 ⇒ none；
 *  - G2b-1：`usage` 不可得**不再是静默**——`managerContextAdvisoryViewOf` 产出「检测不可得」视图
 *    （看板/注入提示是硬要求）；仍 ⛔ 不换人（本模块无副作用，换人执行面属后续环）。
 */

import { isPerTicketRotation, normalizeManagerRotation } from './manager-rotation.js'

/** 兜底提示动作（纯视图字段，不触发任何副作用）。 */
export const MANAGER_CONTEXT_GUARD_ACTIONS = Object.freeze({
  /** 未到阈值 / 不适用：只报数，不建议动作。 */
  NONE: 'none',
  /** 达到检查点阈值：建议稳定窗口由 root 压缩 / 落检查点后再继续（优先保持同一总管）。 */
  CHECKPOINT: 'checkpoint-advisory',
  /** 达到换人阈值：建议环边界换新总管（per-chain 兜底；交接用窗口卡/链账本）。 */
  ROTATE: 'rotate-advisory',
})

/**
 * 默认阈值（比例；`usage.ratio = pressureTokens / contextWindow`）。
 *  - `checkpointRatio 0.5`：总管上下文到 50% 即提示落检查点（用户口径「满 60% 换总管」前的预警点）；
 *  - `rotateRatio 0.6`：到 60% 即建议环边界换新总管（用户原话「比如总管满60%换总管这种」）；
 *  - `autoCompactionRatio 0.8`：仅用于文案说明宿主自动压缩水位（与宿主编译常量一致，只读参考）。
 * 运行期实际阈值以 settings 两键为准（apply 侧读入 ⇒ `thresholds` 入参）；本常量是缺省/回退默认对。
 */
export const MANAGER_CONTEXT_GUARD_DEFAULTS = Object.freeze({
  checkpointRatio: 0.5,
  rotateRatio: 0.6,
  autoCompactionRatio: 0.8,
})

/** settings 两键（消费端回退/范围口径的单一来源；⛔ 不在 apply 侧重复写字面量）。 */
export const MANAGER_CONTEXT_GUARD_SETTING_KEYS = Object.freeze({
  CHECKPOINT: 'managerContextCheckpointRatio',
  ROTATE: 'managerContextRotateRatio',
})

/** settings 两键合法范围（与 `board.js#SETTINGS_RULES` 同值；本模块只做消费端回退判定）。 */
export const MANAGER_CONTEXT_GUARD_RATIO_RANGE = Object.freeze({ min: 0.05, max: 0.95 })

/** 单行注入文案硬上限（字符；注入面一行 + 指针口径）。 */
export const MANAGER_CONTEXT_GUARD_TEXT_MAX = 300

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 从 settings（或任意键值对象）取总管上下文阈值入参（纯函数；永不抛）。
 *
 * 口径：两键各自须是 `MANAGER_CONTEXT_GUARD_RATIO_RANGE` 内的有限数字（越界/非数字 ⇒ 丢弃该键，
 * 由 `normalizeManagerContextGuardThresholds` 回退默认）；`checkpoint >= rotate` **整组回退默认对**
 * （由 normalize 实现）。settings 缺失/未设 ⇒ 返回 `{}` ⇒ 全套默认 0.5/0.6。
 * @param {object|null|undefined} settings workspace settings（或 `null`）
 * @returns {{checkpointRatio?:number, rotateRatio?:number}}
 */
export function managerContextThresholdsOfSettings(settings) {
  try {
    if (!isObject(settings)) return {}
    const { min, max } = MANAGER_CONTEXT_GUARD_RATIO_RANGE
    const pick = (key) => {
      const value = numberAt(settings[key])
      return value !== undefined && value >= min && value <= max ? value : undefined
    }
    const checkpointRatio = pick(MANAGER_CONTEXT_GUARD_SETTING_KEYS.CHECKPOINT)
    const rotateRatio = pick(MANAGER_CONTEXT_GUARD_SETTING_KEYS.ROTATE)
    return {
      ...(checkpointRatio !== undefined ? { checkpointRatio } : {}),
      ...(rotateRatio !== undefined ? { rotateRatio } : {}),
    }
  } catch {
    return {}
  }
}

/**
 * 「检测不可得」的原因（projcache 读数侧，纯函数）：
 *  `projcache-missing` / `projcache-bad-json` 由 `apply-wire-1#readManagerContextUsageOfSession` 产出；
 *  形态不符（`context-window-unavailable` / `pressure-tokens-unavailable` / `usage-parse-failed`）由
 *  `managerContextUsageOf` 产出。本函数只按 reason 归类，⛔ 不猜数值。
 * @param {object|null|undefined} usage
 * @returns {'projcache-missing'|'projcache-bad-json'|'projcache-unreadable'|'usage-unavailable'}
 */
export function managerContextUnavailableKindOf(usage) {
  const reason = isObject(usage) && typeof usage.reason === 'string' ? usage.reason : ''
  if (reason === 'projcache-missing' || reason === 'projcache-bad-json' || reason === 'projcache-unreadable') return reason
  return 'usage-unavailable'
}

/** 有限数字（非字符串；NaN/±Infinity ⇒ undefined）。 */
function numberAt(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 归一化阈值：只接受 0 < ratio < 1 的有限数字；非法/缺省 ⇒ 默认值（逐键回退，永不抛）。
 * `checkpointRatio` 必须 < `rotateRatio`，否则回退默认对（避免自相矛盾的判定）。
 * @param {object|null|undefined} input
 * @returns {{checkpointRatio:number, rotateRatio:number, autoCompactionRatio:number}}
 */
export function normalizeManagerContextGuardThresholds(input) {
  const source = isObject(input) ? input : {}
  const defaults = MANAGER_CONTEXT_GUARD_DEFAULTS
  const pick = (value, fallback) => {
    const number = numberAt(value)
    return number !== undefined && number > 0 && number < 1 ? number : fallback
  }
  let checkpointRatio = pick(source.checkpointRatio, defaults.checkpointRatio)
  let rotateRatio = pick(source.rotateRatio, defaults.rotateRatio)
  if (!(checkpointRatio < rotateRatio)) {
    checkpointRatio = defaults.checkpointRatio
    rotateRatio = defaults.rotateRatio
  }
  return { checkpointRatio, rotateRatio, autoCompactionRatio: defaults.autoCompactionRatio }
}

/**
 * 从 projcache 形态（或已拍平形态）解析上下文压力。
 *
 * 接受三种输入（逐层收敛，永不抛）：
 *  1. 完整 projcache 文档 `{version, record:{rows:{contextPressure:{val:{...}}, agentPreset:{val}}}}`；
 *  2. `record.rows`（同上内层）；
 *  3. 已拍平 `{contextWindow, pressureTokens, surfaceTokens, sampledSurfaceTokens}`。
 *
 * 口径：`pressureTokens` 优先（宿主 ver=5 投影），缺失回退 `sampledSurfaceTokens` → `surfaceTokens`；
 * `contextWindow` 必须 > 0，否则不可得。DSH 内部投影**非公开契约**（只读、形态守卫；不符 ⇒ 不可得，不猜）。
 *
 * @param {unknown} input
 * @returns {{available:boolean, reason?:string, contextWindow?:number, pressureTokens?:number,
 *   surfaceTokens?:number|null, ratio?:number, agentPreset?:string|null}}
 */
export function managerContextUsageOf(input) {
  try {
    const doc = isObject(input) ? input : {}
    const rows = isObject(doc.record) && isObject(doc.record.rows)
      ? doc.record.rows
      : (isObject(doc.rows) ? doc.rows : doc)
    const valueOfRow = (key) => (isObject(rows[key]) && isObject(rows[key].val) ? rows[key].val : undefined)
    const pressureVal = valueOfRow('contextPressure')
    const flat = (isObject(pressureVal) ? pressureVal : (isObject(rows.contextPressure) ? rows.contextPressure : doc))
    const contextWindow = numberAt(flat.contextWindow)
    const pressureTokens = numberAt(flat.pressureTokens) ?? numberAt(flat.sampledSurfaceTokens) ?? numberAt(flat.surfaceTokens)
    const surfaceTokens = numberAt(flat.surfaceTokens) ?? numberAt(flat.sampledSurfaceTokens) ?? null
    const agentPresetVal = (isObject(rows.agentPreset) && typeof rows.agentPreset.val === 'string') ? rows.agentPreset.val : doc.agentPreset
    const agentPreset = typeof agentPresetVal === 'string' && agentPresetVal !== '' ? agentPresetVal : null
    if (contextWindow === undefined || contextWindow <= 0) {
      return { available: false, reason: 'context-window-unavailable' }
    }
    if (pressureTokens === undefined || pressureTokens < 0) {
      return { available: false, reason: 'pressure-tokens-unavailable' }
    }
    return {
      available: true,
      contextWindow,
      pressureTokens,
      surfaceTokens,
      ratio: Number(Math.min(1, pressureTokens / contextWindow).toFixed(4)),
      agentPreset,
    }
  } catch {
    return { available: false, reason: 'usage-parse-failed' }
  }
}

/**
 * 判定一链一总管是否到达兜底阈值（纯函数；无副作用）。
 *
 * 规则（顺序固定）：
 *  1. per-ticket 轮换 ⇒ none（每环已换人，本兜底不适用）；
 *  2. usage 不可得 ⇒ none（只报不可得，不猜、不按拍脑袋数据提示）；
 *  3. ratio ≥ rotateRatio ⇒ rotate-advisory；
 *  4. ratio ≥ checkpointRatio ⇒ checkpoint-advisory；
 *  5. 其余 ⇒ none（低于阈值）。
 * 未知 rotation 值按默认（per-chain）处理（normalizeManagerRotation 同口径）。
 *
 * @param {{rotation?:string, usage?:object, ringsDone?:number, total?:number, chainId?:string,
 *   thresholds?:object}} [input]
 * @returns {{action:string, reason:string, rotation:string, ratio:number|null,
 *   thresholds:object, ringsDone:number|null, total:number|null, chainId:string|null, usage:object}}
 */
export function evaluateManagerRotationFallback(input = {}) {
  const i = isObject(input) ? input : {}
  const rotation = normalizeManagerRotation(i.rotation)
  const thresholds = normalizeManagerContextGuardThresholds(i.thresholds)
  const usage = isObject(i.usage) ? i.usage : managerContextUsageOf(i.usage)
  const ringsDone = Number.isInteger(i.ringsDone) && i.ringsDone >= 0 ? i.ringsDone : null
  const total = Number.isInteger(i.total) && i.total > 0 ? i.total : null
  const chainId = typeof i.chainId === 'string' && i.chainId !== '' ? i.chainId : null
  const base = { action: MANAGER_CONTEXT_GUARD_ACTIONS.NONE, reason: '', rotation, ratio: null, thresholds, ringsDone, total, chainId, usage }
  if (isPerTicketRotation(rotation)) return { ...base, reason: 'per-ticket-rotates-each-ring' }
  if (usage?.available !== true) return { ...base, reason: 'usage-unavailable' }
  const ratio = numberAt(usage.ratio)
  if (ratio === undefined) return { ...base, reason: 'usage-unavailable' }
  let action = MANAGER_CONTEXT_GUARD_ACTIONS.NONE
  let reason = 'below-checkpoint-threshold'
  if (ratio >= thresholds.rotateRatio) {
    action = MANAGER_CONTEXT_GUARD_ACTIONS.ROTATE
    reason = 'context-pressure-at-or-above-rotate-threshold'
  } else if (ratio >= thresholds.checkpointRatio) {
    action = MANAGER_CONTEXT_GUARD_ACTIONS.CHECKPOINT
    reason = 'context-pressure-at-or-above-checkpoint-threshold'
  }
  return { ...base, action, reason, ratio }
}

/**
 * 注入面/看板面的**视图判定**：
 *  1. 到达阈值（checkpoint/rotate）⇒ 返回视图（原低噪口径不变）；
 *  2. `action='none'` 且 **usage 检测不可得**（调用方给了 usage、但 `available!==true`，非 per-ticket）⇒ 仍返回视图
 *     （G2b-1：看板/注入提示「检测不可得」是硬要求，⛔ 不得静默；reason 保留 `usage-unavailable`，具体原因见 `usage.reason`）；
 *  3. `action='none'` 且 usage 可得但**低于检查点阈值**、或**未给 usage**（契约缺失 ≠ 检测不可得）⇒ `undefined`；
 *  4. per-ticket ⇒ `undefined`（每环已换人，本兜底不适用）。
 *
 * `evaluateManagerRotationFallback` 自身保持返回 none 视图不变（纯逻辑可观测性零回归），本函数只做过滤。
 *
 * @param {object} [input] 同 `evaluateManagerRotationFallback`
 * @returns {object|undefined} 到阈值或「检测不可得」的视图；其余 ⇒ undefined
 */
export function managerContextAdvisoryViewOf(input = {}) {
  const i = isObject(input) ? input : {}
  const view = evaluateManagerRotationFallback(i)
  if (view.action !== MANAGER_CONTEXT_GUARD_ACTIONS.NONE) return view
  if (isPerTicketRotation(view.rotation)) return undefined
  // usage 缺省 = 调用方契约缺失（不是「检测不可得」）⇒ 不伪造不可得视图。
  if (!isObject(i.usage)) return undefined
  return view.usage?.available === true ? undefined : view
}

/** 百分比（0–100 整数；ratio 非法 ⇒ null）。 */
function percentOf(ratio) {
  const value = numberAt(ratio)
  return value === undefined ? null : Math.round(value * 1000) / 10
}

/** 「检测不可得」的中文原因（与 `managerContextUnavailableKindOf` 一一对应；⛔ 不猜数值）。 */
const UNAVAILABLE_KIND_TEXT = Object.freeze({
  'projcache-missing': '会话上下文投影文件未就绪（projcache-missing）',
  'projcache-bad-json': '上下文投影文件解析失败（projcache-bad-json）',
  'projcache-unreadable': '上下文投影文件不可读（projcache-unreadable）',
  'usage-unavailable': '投影形态不符（无 contextWindow/pressureTokens；usage-unavailable）',
})

/** 「检测不可得」原因一句话（按 reason 白名单查表；⛔ 不猜数值）。 */
function unavailableTextOf(view) {
  const kind = managerContextUnavailableKindOf(view?.usage)
  return Object.prototype.hasOwnProperty.call(UNAVAILABLE_KIND_TEXT, kind) ? UNAVAILABLE_KIND_TEXT[kind] : UNAVAILABLE_KIND_TEXT['usage-unavailable']
}

/** 视图是否为「检测不可得」（action=none 且 usage 不可得）。 */
function isUnavailableView(view) {
  return view?.action === MANAGER_CONTEXT_GUARD_ACTIONS.NONE && view?.usage?.available !== true
}

/** 建议动作一句话（视图 → 文本；⛔ 不写成"已压缩/已换人"）。 */
function recommendationOf(view) {
  const action = view?.action
  if (action === MANAGER_CONTEXT_GUARD_ACTIONS.ROTATE) {
    return '建议环边界换新总管（per-chain 兜底；交接用窗口卡 + 链账本，不要期待子会话自压缩）'
  }
  if (action === MANAGER_CONTEXT_GUARD_ACTIONS.CHECKPOINT) {
    return '建议在稳定窗口由 root/秘书压缩或落检查点后继续（一链一总管优先保持同一总管）'
  }
  if (isUnavailableView(view)) {
    return '检测不可得：不猜数值、不换人（宿主 projcache 未就绪或形态不符，请人工确认总管上下文）'
  }
  return '未到阈值：无需动作（宿主自动压缩仍在兜底）'
}

/**
 * 一行提示文本（I3 注入面用；≤ `MANAGER_CONTEXT_GUARD_TEXT_MAX` 字符，不含换行）。
 * `none` 也返回一行（只报数），由调用方决定是否展示。
 * @param {object} view `evaluateManagerRotationFallback` 返回值
 * @returns {string}
 */
export function buildManagerContextGuardLine(view) {
  try {
    const v = isObject(view) ? view : {}
    const thresholds = normalizeManagerContextGuardThresholds(v.thresholds)
    const percent = percentOf(v.ratio)
    const pressure = percent === null ? '不可得' : `${percent}%`
    const ratioText = v.usage?.available === true
      ? `${pressure}（${v.usage.pressureTokens}/${v.usage.contextWindow}）`
      : pressure
    const unavailableText = isUnavailableView(v) ? `｜检测不可得原因 ${unavailableTextOf(v)}` : ''
    const chain = typeof v.chainId === 'string' && v.chainId !== '' ? v.chainId : '-'
    const ringText = Number.isInteger(v.ringsDone) && Number.isInteger(v.total) ? `完成 ${v.ringsDone}/${v.total} 环` : '环进度未知'
    const line = `【总管上下文】链 ${chain}｜${ringText}｜压力 ${ratioText}${unavailableText}｜阈值 检查点≥${Math.round(thresholds.checkpointRatio * 100)}%、换人≥${Math.round(thresholds.rotateRatio * 100)}%｜${recommendationOf(v)}（⛔ 插件不伪造压缩/换人结果）`
    return line.length <= MANAGER_CONTEXT_GUARD_TEXT_MAX ? line : `${line.slice(0, MANAGER_CONTEXT_GUARD_TEXT_MAX - 1)}…`
  } catch {
    return ''
  }
}

/**
 * 多行小节（`buildCompressInstruction` I3 注入用；纯文本，无副作用）。
 * 只在 `managerContext` 视图存在时由调用方追加 ⇒ 旧调用（无该参数）逐字不变。
 * @param {object} view
 * @returns {string}
 */
export function managerContextSectionOf(view) {
  try {
    if (!isObject(view)) return ''
    const v = view
    const thresholds = normalizeManagerContextGuardThresholds(v.thresholds)
    const percent = percentOf(v.ratio)
    const ratioLine = v.usage?.available === true
      ? `${percent}%（pressureTokens ${v.usage.pressureTokens} / contextWindow ${v.usage.contextWindow}）`
      : '不可得（宿主 projcache 未就绪/形态不符；不猜）'
    const unavailableLine = isUnavailableView(v)
      ? [`- 检测不可得：${unavailableTextOf(v)}｜不猜数值、不换人（看板/本提示为保证可见，不是静默）`]
      : []
    const ringLine = Number.isInteger(v.ringsDone) && Number.isInteger(v.total)
      ? `${v.ringsDone}/${v.total} 环`
      : '未知'
    return [
      '## 总管上下文（一链一总管兜底）',
      `- 轮换模式：${v.rotation ?? 'per-chain'}｜已完成 ${ringLine}｜压力：${ratioLine}`,
      ...unavailableLine,
      `- 阈值：检查点 ≥${Math.round(thresholds.checkpointRatio * 100)}%｜换人 ≥${Math.round(thresholds.rotateRatio * 100)}%｜宿主自动压缩 ≈${Math.round(thresholds.autoCompactionRatio * 100)}%`,
      `- 建议：${recommendationOf(v)}。`,
      '- 口径：本行只是提示，⛔ 插件不代压缩、不自动换人、不伪造压缩成功；实际压缩由 root/秘书在稳定窗口执行。',
    ].join('\n')
  } catch {
    return ''
  }
}
