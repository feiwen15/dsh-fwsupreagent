/**
 * memory-watch.js — 早期版本-F13 环1
 * ＋ 早期版本-F13 T4
 * **watchdog 巡检内存水位纯函数单一来源**（零 IO / 零 timer / 零 import / 永不抛；风格同 host/concurrency.js）。
 *
 * 按用户要求
 * lead 启动单补全：仅后台注入一行给
 * 活动 lead，⛔ 看板/attention/自动暂停/重启/新 timer/新配置键。
 *
 * 早期 R2：
 *  1. **判定口径 = 纯比例**（2026-12-04 用户裁定去掉 min 封顶）：
 *     判级 = 纯比例：warn = memoryWarnRatio × heapLimitBytes、critical = memoryCriticalRatio × heapLimitBytes
 *     （2026-12-04 用户裁定「哦，哪里的 min？去掉」；旧 C′ 取 min 使比例设置形同虚设）
 *     （heapLimitBytes 不可得 ⇒ 回落绝对兜底 1.5/1.8 GiB）
 *     本机实测 heap_size_limit=4,288MB ⇒ warn 3,645MB / critical 4,074MB
 *  2. **本机临时覆盖**（3 个扁平配置键由 runner 组装为 `{warnBytes?,criticalBytes?,expiresAt?}` 传入）：
 * 生效期用绝对值；`expiresAt` 到点由既有巡检 tick 现算回落比例口径（⛔ 新 timer/state 字段）；
 * 非法/次序非法 ⇒ 忽略整组回落比例（永不抛）。
 *  3. **无堆上限**（heapLimitBytes 不可得）⇒ 回退 1.5GiB/1.8GiB 绝对默认（⛔ 改常量值）。
 * **纯比例口径（2026-12-04 用户裁定；取代 2026-12-02 的 C′ 取 min）**：
 * 有 `heapLimitBytes` 即 `warn = 比例×limit`、`critical = 比例×limit`，**不对绝对兜底取 min**。
 * 旧 C′ 取 min 在默认 0.85/0.95 下对一切 limit ≳ 2GiB 都封顶到 1.50/1.80GiB ⇒ `memoryWarnRatio` /
 * `memoryCriticalRatio` 设置项**形同虚设**（比例改多少都不影响阈值）；这正是用户裁定去掉 min 的动机。
 * 现口径下阈值**随堆上限走**：4GiB ⇒ 3.40/3.80GiB、12GiB ⇒ 10.20/11.40GiB、本机 4,288MB ⇒ 3,645/4,074MB。
 * `cappedWarn/cappedCritical` 保留为**恒 false** 的兼容字段（旧调用方可读，⛔ 新配置键）。
 * 绝对兜底（`MEMORY_WARN_HEAP_USED_BYTES`/`MEMORY_CRITICAL_HEAP_USED_BYTES`）**只在 limit 不可得时**使用。
 * 判定仍走 `memoryLevelOf`：显式 `{warnBytes,criticalBytes}` 优先兼容旧调用；缺省经
 *     `memoryThresholdsOf` 取比例/覆盖字节（均含等于）。`MEMORY_WARN_RATIO`/`MEMORY_CRITICAL_RATIO`
 * 仅作 **deprecated 兼容导出**（旧测试/展示），**不参与判定**。
 * 文案（纯比例，无「取 min」串）：`阈值 warn 3.40GB（85.0%）/ critical 3.80GB（95.0%）`（4GiB 堆样本）；
 * 覆盖期显示「覆盖至 <ISO>」；无堆上限显示绝对值并标「回退」。去重/冷却/签名/看护语义不变（本批只改阈值来源与文案）。
 *  4. **签名** = `workspace|level|档位`；档位=ratio 百分比**向下取整到 5 的倍数**（60/65/70/75/80…，上限 100）。
 * 无 V8 上限时无档位（签名 ''；去重仍按 level 语义）。ratio 原值以 ratioPct 一位小数写审计/文案。
 *  5. **去重状态机**（状态由调用方进程内 Map 持有，⛔ state 键/持久化）：
 *     - 首报（无上一状态）⇒ 注入；
 *     - 升级 warn→critical ⇒ **立即**注入（不等去重窗口）；
 *     - 同 level 且距上次成功注入 < 6h ⇒ 抑制（同签名 reason=same-signature；同 level 档位漂移 reason=watermark-drift
 *       ——**写死：同一 level 内最多每 6h 再提醒一次**，避免爬升期逐档刷屏）；
 *     - 同 level 距上次注入 ≥ 6h ⇒ 长提醒一次（remindMs 可注入，默认 6h，语义同既有 SELF_CHECK_LONG_REMIND_MS）；
 *     - 回落至 warn 以下 ⇒ reset（清签名，再次越阈可再报）；
 *     - critical→warn 降级 ⇒ 只更新状态不注入（同 level 语义延续）；
 *     - 上一状态 `injectedAt` 不可解析（上次注入失败/未成功）⇒ reason=inject-retry（下轮重试，不静默 6h）；
 *     - level=unknown（采样非法）⇒ 不判级、不注入、**不清签名**。
 *  6. 文案一行：级别 / heapUsed（GB+百分比；**主语=`DSH Host 进程`**）/ V8 堆上限(+**分母来源**「本进程实际；≠ dsh.cmd/GUI
 * 启动参数」；不可得 ⇒ `?GB（本进程不可得）`) / heapTotal / rss / 阈值（比例 / 覆盖 / 回退） / 建议 / 「不会自动暂停/停链」。
 *
 * **R2-a（2026-12-02）口径主语**：heapUsed 是**插件所在进程（DSH Host）**的 V8 堆总占用（进程内所有会话/agent/工具调用之和），
 * ⛔ 不是「本会话」；分母是本进程**实际** `v8.getHeapStatistics().heap_size_limit`，⛔ 不是启动参数（`dsh.cmd`/GUI 快捷方式的
 * `--max-old-space-size` 未作用于 Host，见 `.superagent/tmp/memcal/memcal-diagnosis.md`）。两处告警文案同步加主语+分母来源。
 *
 * 边界：全部导出永不抛；非法输入返回降级值（'' / 'unknown' / ok:false / due:false）。
 */

/** 内存水位 warn 绝对阈值（heapUsed 字节，含等于；1.5GiB；**无 V8 堆上限时回退**；⛔ 配置键）。 */
export const MEMORY_WARN_HEAP_USED_BYTES = 1.5 * 1024 ** 3
/** 内存水位 critical 绝对阈值（heapUsed 字节，含等于；1.8GiB；**无 V8 堆上限时回退**；⛔ 配置键）。 */
export const MEMORY_CRITICAL_HEAP_USED_BYTES = 1.8 * 1024 ** 3
/** 内存水位 warn 比例默认值（warn = 本值 × V8 堆上限；范围 0.2–1）。 */
export const MEMORY_RATIO_WARN_DEFAULT = 0.85
/** 内存水位 critical 比例默认值（critical = 本值 × V8 堆上限；范围 0.2–1）。 */
export const MEMORY_RATIO_CRITICAL_DEFAULT = 0.95
/** 比例取值下限（消费端与设置校验同一范围）。 */
export const MEMORY_RATIO_MIN = 0.2
/** 比例取值上限（消费端与设置校验同一范围；1 = 放开原 0.9 硬上限）。 */
export const MEMORY_RATIO_MAX = 1
/** 本机临时覆盖绝对字节上限（64GiB；0=未设）。 */
export const MEMORY_OVERRIDE_MAX_BYTES = 64 * 1024 ** 3
/** @deprecated 仅兼容旧测试/展示（原 heapUsed/heap_size_limit 比例口径），**不参与判定**，勿用于新代码。 */
export const MEMORY_WARN_RATIO = 0.60
/** @deprecated 仅兼容旧测试/展示（原 heapUsed/heap_size_limit 比例口径），**不参与判定**，勿用于新代码。 */
export const MEMORY_CRITICAL_RATIO = 0.75
/** 签名档位粒度（百分比；向下取整到该倍数）。 */
export const MEMORY_RATIO_BUCKET_PERCENT = 5
/** 同一 level 再提醒/长提醒间隔（6h；语义同 `selfcheck-quiet.js#SELF_CHECK_LONG_REMIND_MS`，⛔ 配置键）。 */
export const MEMORY_ALERT_REMIND_MS = 6 * 60 * 60 * 1000

/** 水位级别枚举。 */
export const MEMORY_LEVELS = Object.freeze({
  NORMAL: 'normal',
  WARN: 'warn',
  CRITICAL: 'critical',
  /** 不判级（V8 堆上限不可得/采样非法）——调用方只 trace，不注入。 */
  UNKNOWN: 'unknown',
})

/** 需要注入的时机原因（审计/测试可读；payload 唯一来源）。 */
export const MEMORY_ALERT_DUE_REASONS = Object.freeze({
  FIRST_THRESHOLD: 'first-threshold',
  LEVEL_UPGRADE: 'level-upgrade',
  LONG_REMIND: 'long-remind',
  INJECT_RETRY: 'inject-retry',
})

/** 不注入的抑制原因。 */
export const MEMORY_ALERT_SUPPRESS_REASONS = Object.freeze({
  LEVEL_UNKNOWN: 'level-unknown',
  BELOW_WARN: 'below-warn',
  SAME_SIGNATURE: 'same-signature',
  WATERMARK_DRIFT: 'watermark-drift',
  LEVEL_DOWNGRADE: 'level-downgrade',
  EVALUATION_FAILED: 'evaluation-failed',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/** 非负有限数字（否则 null；永不抛）。 */
function nonNegativeNumberOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** 正有限数字（否则 null）。 */
function positiveNumberOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** 字节阈值归一（正有限数；非法 ⇒ 默认；⛔ 抛）。 */
function bytesOptionOf(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

/** 时间戳归一（number ms 或 ISO 字符串；非法 ⇒ undefined）。 */
function timestampMsOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const text = textOf(value)
  if (text === '') return undefined
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 字节 → GB 文本（两位小数；非法 ⇒ '?'）。 */
function gbTextOf(bytes) {
  const value = nonNegativeNumberOf(bytes)
  if (value === null) return '?'
  return (value / (1024 ** 3)).toFixed(2)
}

/** 比例归一（0.2–1 有限数；缺省/非法 ⇒ null，由调用方决定回落）。 */
function ratioOptionOf(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= MEMORY_RATIO_MIN && value <= MEMORY_RATIO_MAX ? value : null
}

/**
 * 覆盖单字段归一（`0`/缺省 = 未设 ⇒ undefined；正数且 ≤64GiB ⇒ 数值；
 * 其它（负数/字符串/NaN/超上限）⇒ null=非法，整组覆盖作废）。
 */
function overrideBytesFieldOf(override, key) {
  if (!Object.hasOwn(override, key)) return undefined
  const value = override[key]
  if (value === undefined || value === null || value === 0) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > MEMORY_OVERRIDE_MAX_BYTES) return null
  return Math.round(value)
}

/**
 * 临时覆盖归一（纯函数；永不抛）。返回 `{active, reason, warnBytes?, criticalBytes?, expiresAtMs?, expiresAtIso}`：
 *  - `expiresAt` 缺失/空串 ⇒ 不过期；不可解析 ⇒ reason='invalid-expiresAt'（整组忽略）；
 *  - 到点（<= nowMs）⇒ reason='expired'（整组忽略，回落比例口径）；
 *  - 字段 `0`/缺省 = 未设；负数/超上限/非数 ⇒ reason='invalid-bytes'（整组忽略）；
 *  - 整组无任何字节字段 ⇒ reason='empty'（不生效）。
 */
function memoryOverrideOf(override, nowMs) {
  const inactive = (reason) => ({ active: false, reason, warnBytes: undefined, criticalBytes: undefined, expiresAtMs: undefined, expiresAtIso: '' })
  if (override === undefined || override === null) return inactive('absent')
  if (!isObject(override)) return inactive('invalid-shape')
  let expiresAtMs
  let expiresAtIso = ''
  if (Object.hasOwn(override, 'expiresAt')) {
    const raw = override.expiresAt
    if (typeof raw === 'string') expiresAtIso = raw.trim()
    if (expiresAtIso !== '') {
      expiresAtMs = timestampMsOf(expiresAtIso)
      if (expiresAtMs === undefined) return inactive('invalid-expiresAt')
      if (!(expiresAtMs > nowMs)) return inactive('expired')
    }
  }
  const warnBytes = overrideBytesFieldOf(override, 'warnBytes')
  const criticalBytes = overrideBytesFieldOf(override, 'criticalBytes')
  if (warnBytes === null || criticalBytes === null) return inactive('invalid-bytes')
  if (warnBytes === undefined && criticalBytes === undefined) return inactive('empty')
  return { active: true, reason: null, warnBytes, criticalBytes, expiresAtMs, expiresAtIso }
}

/** 比例百分比文案（一位小数；非法 ⇒ '?'）。 */
function percentTextOf(ratio) {
  return typeof ratio === 'number' && Number.isFinite(ratio) ? (ratio * 100).toFixed(1) : '?'
}

/**
 * 阈值文案（D4 写死）：比例 ⇒ `warn 3.40GB（85.0%）/ critical 3.80GB（95.0%）`（4GiB 堆样本）；
 * 覆盖生效 ⇒ `warn X.XXGB / critical Y.YYGB（覆盖至 <ISO>|覆盖）`；无堆上限回退 ⇒ 绝对值 + `（回退）`。
 *
 * 2026-12-04 起判级为**纯比例**，`cappedWarn/cappedCritical` 恒 false ⇒ 恒走「值GB（P%）」分支，文案不再出现「取 min」。
 * 下方封顶分支**保留为死路兼容**（仅当旧调用方手搓 `cappedWarn:true` 的 thresholds 时可达），⛔ 删。
 */
function thresholdTextOf(thresholds) {
  const t = isObject(thresholds) ? thresholds : {}
  const warnBytes = bytesOptionOf(t.warnBytes, MEMORY_WARN_HEAP_USED_BYTES)
  const criticalBytes = bytesOptionOf(t.criticalBytes, MEMORY_CRITICAL_HEAP_USED_BYTES)
  if (t.overrideActive === true) {
    const expiresAtText = textOf(t.expiresAtIso)
    return `阈值 warn ${gbTextOf(warnBytes)}GB / critical ${gbTextOf(criticalBytes)}GB（覆盖${expiresAtText === '' ? '' : `至 ${expiresAtText}`}）`
  }
  if (t.source === 'absolute-fallback') {
    return `阈值 warn ${gbTextOf(warnBytes)}GB / critical ${gbTextOf(criticalBytes)}GB（回退）`
  }
  const heapLimitBytes = positiveNumberOf(t.heapLimitBytes)
  const cappedWarn = t.cappedWarn === true && heapLimitBytes !== null
  const cappedCritical = t.cappedCritical === true && heapLimitBytes !== null
  if (!cappedWarn && !cappedCritical) {
    return `阈值 warn ${gbTextOf(warnBytes)}GB（${percentTextOf(t.warnRatio)}%）/ critical ${gbTextOf(criticalBytes)}GB（${percentTextOf(t.criticalRatio)}%）`
  }
  const limitText = gbTextOf(heapLimitBytes)
  /** 单档：封顶 ⇒ `值GB（P%×LGB=原值GB，取 min）`；未封顶 ⇒ `值GB（P%）`（逐字同旧串）。 */
  const partOf = (bytes, ratio, capped) => (capped
    ? `${gbTextOf(bytes)}GB（${percentTextOf(ratio)}%×${limitText}GB=${gbTextOf(bytesOptionOf(ratio, 0) * heapLimitBytes)}GB，取 min）`
    : `${gbTextOf(bytes)}GB（${percentTextOf(ratio)}%）`)
  return `阈值 warn ${partOf(warnBytes, t.warnRatio, cappedWarn)} / critical ${partOf(criticalBytes, t.criticalRatio, cappedCritical)}`
}

/**
 * **内存水位阈值解析**（纯函数；永不抛）。**纯比例**（2026-12-04 用户裁定去掉 min 封顶）：
 * 有 heapLimit ⇒ `warn = warnRatio × heapLimit`、`critical = criticalRatio × heapLimit`
 * （默认 0.85/0.95，范围 0.2–1；**不对绝对兜底取 min**）；无 heapLimit ⇒ 1.5/1.8GiB 绝对回退。
 * `cappedWarn/cappedCritical` 保留为**恒 false** 的兼容字段（旧调用方/审计可读；⛔ 新配置键）。
 * 本机临时覆盖成立（未过期且字段合法、合并后 critical>warn）⇒ 用绝对值，缺字段取比例值。
 * 非法比例/覆盖 ⇒ 回落默认/忽略整组，`code` 如实（不影响返回字节，调用方仍可判级）。
 *
 * @param {object} sample `memorySampleOf()` 结果（`heapLimitBytes` 可缺失）
 * @param {{warnRatio?:unknown, criticalRatio?:unknown, override?:unknown, nowMs?:unknown}} [options]
 * @returns {{ok:boolean, code:string|null, warnBytes:number, criticalBytes:number, warnRatio:number,
 *   criticalRatio:number, source:'ratio'|'override'|'absolute-fallback', overrideActive:boolean,
 *   expiresAtMs:number|null, expiresAtIso:string, heapLimitBytes:number|null,
 *   cappedWarn:boolean, cappedCritical:boolean}}
 */
export function memoryThresholdsOf(sample, options = {}) {
  const base = {
    ok: false,
    code: null,
    warnBytes: MEMORY_WARN_HEAP_USED_BYTES,
    criticalBytes: MEMORY_CRITICAL_HEAP_USED_BYTES,
    warnRatio: MEMORY_RATIO_WARN_DEFAULT,
    criticalRatio: MEMORY_RATIO_CRITICAL_DEFAULT,
    source: 'absolute-fallback',
    overrideActive: false,
    expiresAtMs: null,
    expiresAtIso: '',
    heapLimitBytes: null,
    cappedWarn: false,
    cappedCritical: false,
  }
  try {
    const opts = isObject(options) ? options : {}
    const sourceSample = isObject(sample) ? sample : {}
    const heapLimitBytes = positiveNumberOf(sourceSample.heapLimitBytes)
    const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
    let warnRatio = MEMORY_RATIO_WARN_DEFAULT
    let criticalRatio = MEMORY_RATIO_CRITICAL_DEFAULT
    let code = null
    const warnCandidate = Object.hasOwn(opts, 'warnRatio') ? ratioOptionOf(opts.warnRatio) : warnRatio
    const criticalCandidate = Object.hasOwn(opts, 'criticalRatio') ? ratioOptionOf(opts.criticalRatio) : criticalRatio
    if (warnCandidate === null || criticalCandidate === null || !(criticalCandidate > warnCandidate)) {
      code = 'ratio-invalid'
    } else {
      warnRatio = warnCandidate
      criticalRatio = criticalCandidate
    }
    let warnBytes
    let criticalBytes
    let source
    let cappedWarn = false
    let cappedCritical = false
    if (heapLimitBytes !== null) {
      const ratioWarnBytes = Math.round(warnRatio * heapLimitBytes)
      const ratioCriticalBytes = Math.round(criticalRatio * heapLimitBytes)
      // 2026-12-04 用户裁定「去掉 min」：**纯比例口径**，不再对绝对兜底取 min。
      // 旧 C′ 取 min（< 2026-12-04）在默认 0.85/0.95 下对一切 limit ≥ 2GiB 都封顶到 1.50/1.80GiB
      // ⇒ `memoryWarnRatio`/`memoryCriticalRatio` 设置项**形同虚设**（旧 T-469 注释已自认此点）。
      // 现口径：warn = warnRatio × heapLimitBytes、critical = criticalRatio × heapLimitBytes，随堆上限走。
      // 绝对兜底（MEMORY_WARN/CRITICAL_HEAP_USED_BYTES）**仅在 heapLimitBytes 不可得时**使用（见 else 分支）。
      warnBytes = ratioWarnBytes
      criticalBytes = ratioCriticalBytes
      cappedWarn = false
      cappedCritical = false
      if (!(criticalBytes > warnBytes)) {
        // 防御非法比例组合（正常 0.85<0.95 ⇒ 不会走到这里）：
        // 按绝对兜底重算；仍不成立 ⇒ 用兜底对。
        warnBytes = MEMORY_WARN_HEAP_USED_BYTES
        criticalBytes = MEMORY_CRITICAL_HEAP_USED_BYTES
      }
      source = 'ratio'
    } else {
      warnBytes = MEMORY_WARN_HEAP_USED_BYTES
      criticalBytes = MEMORY_CRITICAL_HEAP_USED_BYTES
      source = 'absolute-fallback'
    }
    let overrideActive = false
    let expiresAtMs = null
    let expiresAtIso = ''
    const override = memoryOverrideOf(opts.override, nowMs)
    if (override.active === true) {
      const mergedWarn = override.warnBytes === undefined ? warnBytes : override.warnBytes
      const mergedCritical = override.criticalBytes === undefined ? criticalBytes : override.criticalBytes
      if (mergedCritical > mergedWarn) {
        warnBytes = mergedWarn
        criticalBytes = mergedCritical
        overrideActive = true
        expiresAtMs = override.expiresAtMs === undefined ? null : override.expiresAtMs
        expiresAtIso = override.expiresAtIso
        source = 'override'
      } else if (code === null) {
        code = 'override-order-invalid'
      }
    } else if (override.reason !== 'absent' && override.reason !== 'empty' && code === null) {
      code = `override-${override.reason}`
    }
    // 覆盖生效 ⇒ 阈值为配置绝对值，不再标「封顶」（文案走覆盖分支，逐字不变）。
    if (overrideActive) {
      cappedWarn = false
      cappedCritical = false
    }
    return {
      ok: isObject(sample) ? sample.ok === true : false,
      code,
      warnBytes,
      criticalBytes,
      warnRatio,
      criticalRatio,
      source,
      overrideActive,
      expiresAtMs,
      expiresAtIso,
      heapLimitBytes,
      cappedWarn,
      cappedCritical,
    }
  } catch {
    return { ...base, code: 'evaluation-failed' }
  }
}

/**
 * 采样归一（纯函数；永不抛）。**T4：V8 堆上限不可得不再使采样不可用**——判级只依赖 heapUsed 绝对字节；
 * `ratio/ratioPct/bucketPct` 仅在有上限时计算用于展示/签名，否则 null（⛔ 假分母）。
 *
 * @param {{heapUsed?:unknown, heapTotal?:unknown, rss?:unknown}} usage `process.memoryUsage()` 形状
 * @param {{heapLimitBytes?:unknown}} [options] V8 `getHeapStatistics().heap_size_limit`（不可得 ⇒ undefined）
 * @returns {{ok:boolean, code:string|null, heapUsed:number|null, heapTotal:number|null, rss:number|null,
 *   heapLimitBytes:number|null, hasHeapLimit:boolean, ratio:number|null, ratioPct:number|null, bucketPct:number|null}}
 */
export function memorySampleOf(usage, options = {}) {
  const source = isObject(usage) ? usage : {}
  const opts = isObject(options) ? options : {}
  const heapUsed = nonNegativeNumberOf(source.heapUsed)
  const heapTotal = nonNegativeNumberOf(source.heapTotal)
  const rss = nonNegativeNumberOf(source.rss)
  const heapLimitBytes = positiveNumberOf(opts.heapLimitBytes)
  const base = {
    heapUsed,
    heapTotal,
    rss,
    heapLimitBytes,
    hasHeapLimit: heapLimitBytes !== null,
    ratio: null,
    ratioPct: null,
    bucketPct: null,
  }
  if (heapUsed === null || heapTotal === null || rss === null) {
    return { ok: false, code: 'usage-invalid', ...base }
  }
  if (heapLimitBytes === null) {
    // R2：无上限仍按 1.5/1.8GiB 绝对回退判级（ratio 仅展示/签名，不可得 ⇒ null）。
    return { ok: true, code: null, ...base }
  }
  let ratio
  try {
    ratio = heapUsed / heapLimitBytes
  } catch {
    return { ok: false, code: 'usage-invalid', ...base }
  }
  if (!Number.isFinite(ratio)) return { ok: false, code: 'usage-invalid', ...base }
  const ratioPct = Math.round(ratio * 1000) / 10
  // 档位以「一位小数百分比」为基数再向下取整到 5 的倍数（避免 heapUsed 取整造成 0.649999… 落到低一档的边界抖动）。
  const bucketPct = Math.min(100, Math.floor(ratioPct / MEMORY_RATIO_BUCKET_PERCENT) * MEMORY_RATIO_BUCKET_PERCENT)
  return { ok: true, code: null, ...base, ratio, ratioPct, bucketPct }
}

/**
 * 判级（纯函数；永不抛）：显式 `{warnBytes, criticalBytes}` 优先（旧调用/自定义阈值兼容；非法 ⇒ 回落模块绝对默认）；
 * 缺省经 `memoryThresholdsOf(sample, {warnRatio, criticalRatio, override, nowMs})` 取比例/覆盖字节（均含等于）。
 * `sample.ok!==true`/heapUsed 非法 ⇒ 'unknown'（调用方不注入）；V8 上限不可得 ⇒ 绝对回退判级。
 *
 * @param {object} sample `memorySampleOf()` 结果
 * @param {{warnBytes?:unknown, criticalBytes?:unknown, warnRatio?:unknown, criticalRatio?:unknown,
 *   override?:unknown, nowMs?:unknown}} [options] 阈值（字节显式优先；否则比例/临时覆盖）
 * @returns {'normal'|'warn'|'critical'|'unknown'}
 */
export function memoryLevelOf(sample, options = {}) {
  const opts = isObject(options) ? options : {}
  try {
    if (!isObject(sample) || sample.ok !== true) return MEMORY_LEVELS.UNKNOWN
    const heapUsed = nonNegativeNumberOf(sample.heapUsed)
    if (heapUsed === null) return MEMORY_LEVELS.UNKNOWN
    let warnBytes
    let criticalBytes
    if (Object.hasOwn(opts, 'warnBytes') || Object.hasOwn(opts, 'criticalBytes')) {
      warnBytes = bytesOptionOf(opts.warnBytes, MEMORY_WARN_HEAP_USED_BYTES)
      criticalBytes = bytesOptionOf(opts.criticalBytes, MEMORY_CRITICAL_HEAP_USED_BYTES)
    } else {
      const thresholds = memoryThresholdsOf(sample, opts)
      warnBytes = bytesOptionOf(thresholds.warnBytes, MEMORY_WARN_HEAP_USED_BYTES)
      criticalBytes = bytesOptionOf(thresholds.criticalBytes, MEMORY_CRITICAL_HEAP_USED_BYTES)
    }
    if (!(criticalBytes > warnBytes)) {
      warnBytes = MEMORY_WARN_HEAP_USED_BYTES
      criticalBytes = MEMORY_CRITICAL_HEAP_USED_BYTES
    }
    if (heapUsed >= criticalBytes) return MEMORY_LEVELS.CRITICAL
    if (heapUsed >= warnBytes) return MEMORY_LEVELS.WARN
    return MEMORY_LEVELS.NORMAL
  } catch {
    return MEMORY_LEVELS.UNKNOWN
  }
}

/**
 * 同签名身份（纯函数；仅 warn/critical 产生签名；normal/unknown ⇒ ''）。
 *
 * @param {unknown} workspace
 * @param {object} sample
 * @param {unknown} level
 * @returns {string} `workspace|level|档位` 或 ''
 */
export function memorySignatureOf(workspace, sample, level) {
  try {
    const normalizedLevel = textOf(level)
    if (normalizedLevel !== MEMORY_LEVELS.WARN && normalizedLevel !== MEMORY_LEVELS.CRITICAL) return ''
    if (!isObject(sample) || sample.ok !== true || !Number.isInteger(sample.bucketPct)) return ''
    return `${textOf(workspace)}|${normalizedLevel}|${sample.bucketPct}`
  } catch {
    return ''
  }
}

/**
 * 内存口径主语（R2-a，2026-12-02）：`heapUsed` 是**插件所在进程**（DSH Host）的 V8 堆总占用
 * （该进程内所有会话/agent/工具调用之和），**不是本会话**。文案必须带主语，避免读者拿
 * `dsh.cmd`/GUI 快捷方式的 `--max-old-space-size` 去比而误判「阈值错了」。
 */
export const MEMORY_HEAP_SUBJECT = 'DSH Host 进程'
/**
 * 分母来源（R2-a）：`V8 堆上限` 取**本进程实际** `v8.getHeapStatistics().heap_size_limit`
 * （与 `watchdog-runner.js#defaultHeapLimitBytesOf` 同源），≠ 启动参数里的 `--max-old-space-size`。
 */
export const MEMORY_HEAP_LIMIT_SOURCE = '（本进程实际；≠ dsh.cmd/GUI 启动参数）'
/** 分母不可得时的如实标注（R2-a；⛔ 不伪造分母）。 */
export const MEMORY_HEAP_LIMIT_SOURCE_MISSING = '（本进程不可得）'

/**
 * heapUsed 主语串（一行内拼装用）：`DSH Host 进程 heapUsed 1.50GB`。
 * @param {unknown} heapUsed
 * @returns {string}
 */
function heapUsedTextOf(heapUsed) {
  return `${MEMORY_HEAP_SUBJECT} heapUsed ${gbTextOf(heapUsed)}GB`
}

/**
 * 上限串（一行内拼装用）：有分母 ⇒ `V8 堆上限 4.09GB（本进程实际；≠ dsh.cmd/GUI 启动参数）`；
 * 不可得 ⇒ `V8 堆上限 ?GB（本进程不可得）`（`?GB` 逐字保留）。
 * @param {unknown} heapLimitBytes
 * @returns {string}
 */
function heapLimitTextOf(heapLimitBytes) {
  const limit = positiveNumberOf(heapLimitBytes)
  return `V8 堆上限 ${gbTextOf(limit)}GB${limit === null ? MEMORY_HEAP_LIMIT_SOURCE_MISSING : MEMORY_HEAP_LIMIT_SOURCE}`
}

/**
 * 注入文案（一行；级别 / heapUsed(GB+百分比；**DSH Host 进程**口径) / V8 堆上限(+分母来源) / heapTotal / rss / 建议 /
 * 不会自动暂停声明）。非法输入 ⇒ ''（永不抛）。
 *
 * @param {object} sample
 * @param {unknown} level
 * @param {{workspace?:unknown, otherHighWaterCount?:unknown, thresholds?:object}} [context]
 *   `otherHighWaterCount`（可选，>0）=同进程其它活动区同处高水位的数量（R3-B 多区去重：跨区汇总一处；
 * 不传 ⇒ 文本逐字不变）。
 *   `thresholds`（可选）=`memoryThresholdsOf()` 结果；不传 ⇒ 按 sample 现算默认比例（文案永远真实）。
 * @returns {string}
 */
export function buildMemoryAlertText(sample, level, context = {}) {
  try {
    const normalizedLevel = textOf(level)
    if (normalizedLevel !== MEMORY_LEVELS.WARN && normalizedLevel !== MEMORY_LEVELS.CRITICAL) return ''
    if (!isObject(sample) || sample.ok !== true) return ''
    const ctx = isObject(context) ? context : {}
    const thresholds = isObject(ctx.thresholds) ? ctx.thresholds : memoryThresholdsOf(sample)
    const pctText = Number.isFinite(sample.ratioPct) ? sample.ratioPct.toFixed(1) : '?'
    const workspace = textOf(ctx.workspace)
    const tail = workspace === '' ? '' : `（workspace=${workspace}）`
    const otherHighWaterCount = Number.isInteger(ctx.otherHighWaterCount) && ctx.otherHighWaterCount > 0 ? ctx.otherHighWaterCount : 0
    return `【内存水位·${normalizedLevel}】${heapUsedTextOf(sample.heapUsed)}（${pctText}%）；` +
      `${heapLimitTextOf(sample.heapLimitBytes)}；heapTotal ${gbTextOf(sample.heapTotal)}GB；rss ${gbTextOf(sample.rss)}GB；` +
      `${thresholdTextOf(thresholds)} ⇒ ` +
      '建议：收口运行中链、降低并发；内存处理＝关掉/归档长轮大会话 + 换会话（交接迁移）；watchdog 不会自动暂停/停链，由你决策' +
      (otherHighWaterCount > 0 ? `；跨区汇总：同进程另有 ${otherHighWaterCount} 个活动区同处高水位（仅记账本/看板，不重复唤醒）` : '') +
      tail
  } catch {
    return ''
  }
}

/**
 * 去重/升级/回落/重提醒状态机（纯函数；永不抛）。状态对象由调用方进程内 Map 持有：
 * `{signature:string, level:'warn'|'critical', bucketPct?:number|null, injectedAt:string|number|null}`。
 *
 * @param {object|undefined|null} previous 上一状态（无 ⇒ undefined）
 * @param {{workspace?:unknown, sample?:object, level?:unknown, signature?:unknown}} next 本轮状态
 * @param {{remindMs?:number, nowMs?:number}} [options]
 * @returns {{due:boolean, action:'inject'|'adopt'|'reset'|'none', reason:string|null, suppressReason:string|null,
 *   reset:boolean, level:string, signature:string}}
 */
export function memoryAlertDecisionOf(previous, next, options = {}) {
  const opts = isObject(options) ? options : {}
  const remindMs = typeof opts.remindMs === 'number' && Number.isFinite(opts.remindMs) && opts.remindMs >= 0
    ? opts.remindMs
    : MEMORY_ALERT_REMIND_MS
  const nowMs = typeof opts.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const n = isObject(next) ? next : {}
  const level = textOf(n.level)
  const signature = textOf(n.signature)
  const base = { level, signature, due: false, action: 'none', reason: null, suppressReason: null, reset: false }
  try {
    if (level === MEMORY_LEVELS.UNKNOWN) {
      return { ...base, action: 'none', suppressReason: MEMORY_ALERT_SUPPRESS_REASONS.LEVEL_UNKNOWN, reset: false }
    }
    if (level === MEMORY_LEVELS.NORMAL) {
      return { ...base, action: 'reset', suppressReason: MEMORY_ALERT_SUPPRESS_REASONS.BELOW_WARN, reset: true }
    }
    if (level !== MEMORY_LEVELS.WARN && level !== MEMORY_LEVELS.CRITICAL) {
      return { ...base, action: 'none', suppressReason: MEMORY_ALERT_SUPPRESS_REASONS.LEVEL_UNKNOWN, reset: false }
    }
    const prev = isObject(previous) ? previous : undefined
    const prevLevel = textOf(prev?.level)
    const prevValid = prevLevel === MEMORY_LEVELS.WARN || prevLevel === MEMORY_LEVELS.CRITICAL
    if (!prevValid) {
      return { ...base, due: true, action: 'inject', reason: MEMORY_ALERT_DUE_REASONS.FIRST_THRESHOLD }
    }
    if (prevLevel !== level) {
      if (level === MEMORY_LEVELS.CRITICAL) {
        return { ...base, due: true, action: 'inject', reason: MEMORY_ALERT_DUE_REASONS.LEVEL_UPGRADE }
      }
      // critical→warn：水位回落但仍在 warn 区间 ⇒ 不重复注入，只刷新状态（升级再触发）。
      return { ...base, action: 'adopt', suppressReason: MEMORY_ALERT_SUPPRESS_REASONS.LEVEL_DOWNGRADE, reset: false }
    }
    const prevInjectedMs = timestampMsOf(prev.injectedAt)
    if (prevInjectedMs === undefined) {
      return { ...base, due: true, action: 'inject', reason: MEMORY_ALERT_DUE_REASONS.INJECT_RETRY }
    }
    if (nowMs - prevInjectedMs >= remindMs) {
      return { ...base, due: true, action: 'inject', reason: MEMORY_ALERT_DUE_REASONS.LONG_REMIND }
    }
    const sameSignature = signature !== '' && signature === textOf(prev.signature)
    return {
      ...base,
      action: 'adopt',
      suppressReason: sameSignature
        ? MEMORY_ALERT_SUPPRESS_REASONS.SAME_SIGNATURE
        : MEMORY_ALERT_SUPPRESS_REASONS.WATERMARK_DRIFT,
      reset: false,
    }
  } catch {
    return { ...base, action: 'none', suppressReason: MEMORY_ALERT_SUPPRESS_REASONS.EVALUATION_FAILED, reset: false }
  }
}

// ---------------------------------------------------------------------------
// 早期版本-F13 环R3
// 内存水位「强制排队提醒」目标选取（纯函数；维持本模块 zero-import 纯 leaf 属性：非终态判定由调用方
// 注入 `status-normalize.js#isTerminalChain`（单一来源），本模块不复制状态词表）。
//  - `selectLatestNonTerminalChainOf(workspaces, {isTerminal})`：全工作区「最新非终态链」全局选取；
//  - `buildMemoryQueueAlertText(sample, level, {chainId, workspace})`：含「请等排队」「暂缓开新链」的一行文案；
//  - `memoryTargetFallbackDecisionOf({chainLeadSessionId, activeLeadSessionId, code})`：目标回落决策
//    （chain-lead → active-lead → none；⛔ 不伪造目标/成功）。
// ---------------------------------------------------------------------------

/** R3 目标回落决策的 `targetKind` 枚举（审计 payload 值；写死）。 */
export const MEMORY_TARGET_KINDS = Object.freeze({
  /** 该链所属工作区的 lead（经既有通知漏斗因果解析 / 校验型 lead 解析）。 */
  CHAIN_LEAD: 'chain-lead',
  /** 目标不可达 ⇒ 回落该区活动 lead（`activeLeadTargetOf`）。 */
  ACTIVE_LEAD: 'active-lead',
  /** 再不可达 ⇒ 只落审计（⛔ 不伪造目标/成功）。 */
  NONE: 'none',
})

/**
 * 全局「最新非终态链」选取（纯函数；永不抛）。
 *
 * 写死口径（报告同口径）：
 *  - 候选域 = 入参 `workspaces`（调用方 = `knownWorkspaces.list()` 各 watchdogEnabled 工作区的 state 快照）；
 * 逐个 `state.chains` 取**非终态**链：`options.isTerminal`（生产注入 `status-normalize.js#isTerminalChain`）
 * 为唯一判定来源；缺注入 ⇒ fail-safe 不选（`code='terminal-predicate-missing'`），⛔ 不复制状态词表；
 *  - 选中 = `createdAt` 最新的非终态链；`createdAt` 缺失/不可解析 ⇒ **视为最旧（rank=0，不参与胜出）**，
 * 仅当没有任何可解析候选时按 chainId 字典序最大 tiebreak；
 *  - createdAt 相同 ⇒ tiebreak = **chainId 字典序最大**（与遍历顺序无关、确定性）；
 *  - 无候选 ⇒ `ok:false, code='no-active-chain'`（调用方按无目标处理，⛔ 伪造）。
 *
 * @param {Array<{workspace?:unknown, stateDoc?:object, state?:object}>} [workspaces]
 * @param {{isTerminal?:(chain:object, chainId?:string)=>boolean}} [options]
 * @returns {{ok:boolean, code:string|null, chainId:string, workspace:string, chainStatus:string,
 *   createdAt:string, createdAtMs:number|null, candidates:number,
 *   considered:Array<{chainId:string, workspace:string, status:string, createdAt:string, createdAtMs:number|null}>}}
 */
export function selectLatestNonTerminalChainOf(workspaces, options = {}) {
  const base = {
    ok: false,
    code: 'no-active-chain',
    chainId: '',
    workspace: '',
    chainStatus: '',
    createdAt: '',
    createdAtMs: null,
    candidates: 0,
    considered: [],
  }
  try {
    const opts = isObject(options) ? options : {}
    const isTerminal = typeof opts.isTerminal === 'function' ? opts.isTerminal : null
    if (isTerminal === null) return { ...base, code: 'terminal-predicate-missing' }
    const docs = Array.isArray(workspaces) ? workspaces : []
    const considered = []
    let best = null
    let candidates = 0
    for (const doc of docs) {
      if (!isObject(doc)) continue
      const workspace = textOf(doc.workspace)
      const state = isObject(doc.stateDoc) ? doc.stateDoc : (isObject(doc.state) ? doc.state : undefined)
      const chains = isObject(state) && isObject(state.chains) ? state.chains : undefined
      if (chains === undefined) continue
      for (const chainId of Object.keys(chains)) {
        const chain = chains[chainId]
        if (!isObject(chain)) continue
        let terminal = true
        try { terminal = isTerminal(chain, chainId) === true } catch { terminal = true }
        if (terminal === true) continue
        const status = textOf(chain.status)
        const createdAt = textOf(chain.createdAt)
        const createdAtMs = timestampMsOf(chain.createdAt)
        const row = {
          chainId,
          workspace,
          status,
          createdAt,
          createdAtMs: createdAtMs === undefined ? null : createdAtMs,
        }
        candidates += 1
        considered.push(row)
        const rank = createdAtMs === undefined ? 0 : 1
        if (best === null) {
          best = { ...row, rank }
          continue
        }
        if (rank > best.rank) {
          best = { ...row, rank }
          continue
        }
        if (rank < best.rank) continue
        // rank 相同：可解析候选比 createdAt；不可解析候选（rank=0）直接竞争 chainId tiebreak。
        if (rank === 1) {
          if (row.createdAtMs > best.createdAtMs) {
            best = { ...row, rank }
            continue
          }
          if (row.createdAtMs < best.createdAtMs) continue
        }
        if (row.chainId > best.chainId) best = { ...row, rank }
      }
    }
    if (best === null) return { ...base, candidates, considered }
    return {
      ok: true,
      code: null,
      chainId: best.chainId,
      workspace: best.workspace,
      chainStatus: best.status,
      createdAt: best.createdAt,
      createdAtMs: best.createdAtMs,
      candidates,
      considered,
    }
  } catch {
    return base
  }
}

/**
 * 目标回落决策（纯函数；永不抛）：`chainLeadSessionId` 有效 ⇒ chain-lead；否则 `activeLeadSessionId`
 * 有效 ⇒ active-lead；都无效 ⇒ none（`code` 如实透传，缺省 `lead-missing`）。⛔ 不伪造目标/成功。
 *
 * @param {{chainLeadSessionId?:unknown, activeLeadSessionId?:unknown, code?:unknown}} [input]
 * @returns {{targetKind:'chain-lead'|'active-lead'|'none', sessionId:string, code:string|null}}
 */
export function memoryTargetFallbackDecisionOf(input = {}) {
  const i = isObject(input) ? input : {}
  try {
    const chainLeadSessionId = textOf(i.chainLeadSessionId)
    const activeLeadSessionId = textOf(i.activeLeadSessionId)
    if (chainLeadSessionId !== '') {
      return { targetKind: MEMORY_TARGET_KINDS.CHAIN_LEAD, sessionId: chainLeadSessionId, code: null }
    }
    if (activeLeadSessionId !== '') {
      return { targetKind: MEMORY_TARGET_KINDS.ACTIVE_LEAD, sessionId: activeLeadSessionId, code: null }
    }
    return { targetKind: MEMORY_TARGET_KINDS.NONE, sessionId: '', code: textOf(i.code) || 'lead-missing' }
  } catch {
    return { targetKind: MEMORY_TARGET_KINDS.NONE, sessionId: '', code: 'evaluation-failed' }
  }
}

/**
 *  **内存告警唯一投递目标**选取（纯函数；永不抛）。
 *
 * 口径：高水位时只投递「当前活跃区/最新 lead」**一条**；其它区仅记账本/看板（调用方 `memoryWatchPass({deliver:false})`）。
 *  - 候选 `activityMs`（该区 lead 最后活动时刻；调用方预读 `leadSignalOf`，单一来源）取**最大**；
 *  - `activityMs` 不可解析 ⇒ 视为最旧（rank 0，不参与胜出）；
 *  - 并列 ⇒ `workspace` 字典序较**小**者胜（确定性、与入参顺序无关）；
 *  - 空候选 ⇒ `{ok:false, code:'no-candidates'}`（调用方不得伪造目标）。
 *
 * @param {Array<{workspace?:unknown, activityMs?:unknown}>} [candidates]
 * @returns {{ok:boolean, code:string|null, workspace:string, index:number, activityMs:number|null, candidates:number}}
 */
export function selectMemoryDeliveryTargetOf(candidates) {
  const base = { ok: false, code: 'no-candidates', workspace: '', index: -1, activityMs: null, candidates: 0 }
  try {
    const rows = Array.isArray(candidates) ? candidates : []
    let best = null
    let count = 0
    rows.forEach((row, index) => {
      if (!isObject(row)) return
      const workspace = textOf(row.workspace)
      if (workspace === '') return
      count += 1
      const activityMs = typeof row.activityMs === 'number' && Number.isFinite(row.activityMs) ? row.activityMs : null
      const candidate = { workspace, index, activityMs, rank: activityMs === null ? 0 : 1 }
      if (best === null) { best = candidate; return }
      if (candidate.rank > best.rank) { best = candidate; return }
      if (candidate.rank < best.rank) return
      if (candidate.rank === 1) {
        if (candidate.activityMs > best.activityMs) { best = candidate; return }
        if (candidate.activityMs < best.activityMs) return
      }
      // 并列/均不可解析 ⇒ workspace 字典序较小者（确定性 tiebreak）。
      if (candidate.workspace < best.workspace) best = candidate
    })
    if (best === null) return { ...base, candidates: count }
    return { ok: true, code: null, workspace: best.workspace, index: best.index, activityMs: best.activityMs, candidates: count }
  } catch {
    return base
  }
}

/**
 * **强制排队提醒文案**（一行；永不抛）：必含「请等排队」「暂缓开新链」+ 水位级别/ratio/heapUsed（**DSH Host 进程**主语）/
 * V8 heapLimit(+分母来源) / heapTotal/rss/阈值绝对 GB + 目标链号/工作区指针 +。
 * 非法输入 ⇒ ''（调用方不会走到这里）。
 *
 * @param {object} sample `memorySampleOf()` 结果
 * @param {unknown} level 'warn'|'critical'
 * @param {{workspace?:unknown, chainId?:unknown, thresholds?:object}} [context]
 *   `thresholds`（可选）=`memoryThresholdsOf()` 结果；不传 ⇒ 按 sample 现算默认比例（文案永远真实）。
 * @returns {string}
 */
export function buildMemoryQueueAlertText(sample, level, context = {}) {
  try {
    const normalizedLevel = textOf(level)
    if (normalizedLevel !== MEMORY_LEVELS.WARN && normalizedLevel !== MEMORY_LEVELS.CRITICAL) return ''
    if (!isObject(sample) || sample.ok !== true) return ''
    const ctx = isObject(context) ? context : {}
    const thresholds = isObject(ctx.thresholds) ? ctx.thresholds : memoryThresholdsOf(sample)
    const pctText = Number.isFinite(sample.ratioPct) ? sample.ratioPct.toFixed(1) : '?'
    const chainId = textOf(ctx.chainId)
    const workspace = textOf(ctx.workspace)
    const targetText = chainId === ''
      ? ''
      : `${chainId}${workspace === '' ? '' : `（workspace=${workspace}）`}`
    return `【内存水位·${normalizedLevel}】${heapUsedTextOf(sample.heapUsed)}（${pctText}%）；` +
      `${heapLimitTextOf(sample.heapLimitBytes)}；heapTotal ${gbTextOf(sample.heapTotal)}GB；rss ${gbTextOf(sample.rss)}GB；` +
      `${thresholdTextOf(thresholds)}；最新开链${targetText === '' ? '' : ` ${targetText}`} ⇒ ` +
      '请等排队：暂缓开新链，等运行中链收口/水位回落后再开；内存处理＝关掉/归档长轮大会话 + 换会话（交接迁移）；watchdog 不会自动暂停/停链，由你决策'
  } catch {
    return ''
  }
}
