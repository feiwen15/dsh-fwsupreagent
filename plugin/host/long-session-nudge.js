/**
 * long-session-nudge.js — L8
 *
 * **长会话内存提醒的纯函数单一来源**（零 IO / 零 timer / 零 import / 永不抛；风格同 `host/memory-watch.js`）。
 *
 * 按用户要求
 * lead 裁定（A 口径）＝主触发 = 会话长度/内容量 **＋ 内存水位 warn/critical**，
 * 轮次 200/50 是长度腿的可计算实现之一。
 *
 * 写死口径（R1 §1.3/§1.4/§2/§4/§5）：
 *  1. **长度腿**：`roundNo >= 200` 起每 50 轮一档 ⇒ `tier = floor(roundNo / 50)`（200→4、249→4、250→5…）；
 * 同档只提醒一次（键 `sessionId|round:<tier>`；`round:*` **不因水位回落重置**——轮次单调）。
 *  2. **水位腿**：`level ∈ {warn,critical}`（判级单一来源=`memory-watch.js#memoryLevelOf`，调用方传入）；
 *     `level:warn` 与 `level:critical` 各自独立键；同 level 冷却 6h（生产传 `MEMORY_ALERT_REMIND_MS`）。
 *  3. **水位回落重置**：本轮观测 `normal` 且上次观测 ∈ {warn,critical} ⇒ 返回需清的两把 `level:*` 键
 *     （冷却时钟不回拨：`firedAt` 不清）⇒ 6h 外再次越阈可再提醒；`unknown`（采样非法）⇒ 不判级、不重置。
 *  4. **最近成功压缩跳过（lead 裁定 7 = 时间窗近似，标【推断】）**：最近一次成功压缩在 30min 内 ⇒ 本次不提醒
 *     （回落重置仍执行）；时间戳不可得 ⇒ fail-open（照常判提醒）。
 *  5. **只提醒目标 lead**：本模块不做投递判定；调用方（`context-attribution.js` 的 lead 面 driver）只对
 * 已 attach 的 lead 会话求值（`index.js#attachLeadSession` 单挂接点）。
 *
 * 边界：全部导出永不抛；非法输入返回降级值（'' / null / due:false / unknown）。
 */

/** 长度腿起始轮次（按用户要求）；常量，⛔ settings 键）。 */
export const LONG_SESSION_AFTER_ROUNDS = 200
/** 长度腿档位间隔（按用户要求）；常量，⛔ settings 键）。 */
export const LONG_SESSION_EVERY_ROUNDS = 50
/** 压缩后跳过窗口（30min；lead 裁定 7 的时间窗近似；【推断】精度未真机验证）。 */
export const LONG_SESSION_COMPACT_SKIP_MS = 30 * 60 * 1000
/**
 * 同 level 冷却回退值（6h）。生产调用方必须传 `memory-watch.js#MEMORY_ALERT_REMIND_MS`（单一来源）；
 * 本值仅在调用方未传时兜底，⛔ 新拍配置。
 */
export const LONG_SESSION_LEVEL_COOLDOWN_FALLBACK_MS = 6 * 60 * 60 * 1000

/** 水位级别（与 `memory-watch.js#MEMORY_LEVELS` 同词表；⛔ 复制判定，只做入参归一）。 */
export const LONG_SESSION_LEVELS = Object.freeze({
  NORMAL: 'normal',
  WARN: 'warn',
  CRITICAL: 'critical',
  UNKNOWN: 'unknown',
})

/**
 * heapUsed 文案主语（R2-b，2026-12-02；词面与 `memory-watch.js#MEMORY_HEAP_SUBJECT` 一致）：
 * V8 堆是**进程级**共享读数 ⇒ ⛔ 写成「本会话」（本模块零 import leaf，故不复用该常量、不复制判定）。
 */
export const LONG_SESSION_HEAP_SUBJECT = 'DSH Host 进程'

/** 给 lead 的引导句（仅真唤醒版追加；让 lead 用普通消息转告用户）。 */
export const LONG_SESSION_WAKE_GUIDE = '请用一句普通消息转告用户，并继续当前环；⛔ 不要自行停链/改设置。'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/** 级别归一（只认 4 值；其它 ⇒ unknown；永不抛）。 */
function levelOf(value) {
  const text = textOf(value)
  if (text === LONG_SESSION_LEVELS.NORMAL) return LONG_SESSION_LEVELS.NORMAL
  if (text === LONG_SESSION_LEVELS.WARN) return LONG_SESSION_LEVELS.WARN
  if (text === LONG_SESSION_LEVELS.CRITICAL) return LONG_SESSION_LEVELS.CRITICAL
  return LONG_SESSION_LEVELS.UNKNOWN
}

/** 时间戳归一（number ms / ISO 字符串；非法 ⇒ undefined）。 */
function timestampMsOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  const text = textOf(value)
  if (text === '') return undefined
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** 键存在判定（Set / 数组 / 普通对象；坏输入 ⇒ false）。 */
function hasKeyOf(keys, key) {
  try {
    if (keys instanceof Set) return keys.has(key)
    if (Array.isArray(keys)) return keys.includes(key)
    if (isObject(keys)) return keys[key] === true
    return false
  } catch {
    return false
  }
}

/** 水位腿幂等键（`sessionId|level:<warn|critical>`）。 */
export function longSessionLevelKeyOf(sessionId, level) {
  const sid = textOf(sessionId)
  const normalized = levelOf(level)
  if (normalized !== LONG_SESSION_LEVELS.WARN && normalized !== LONG_SESSION_LEVELS.CRITICAL) return ''
  return `${sid}|level:${normalized}`
}

/** 长度腿幂等键（`sessionId|round:<tier>`）。 */
export function longSessionRoundKeyOf(sessionId, tier) {
  const sid = textOf(sessionId)
  if (!Number.isInteger(tier) || tier <= 0) return ''
  return `${sid}|round:${tier}`
}

/**
 * 长度腿档位（纯函数；永不抛）：`roundNo < 200` ⇒ null；否则 `floor(roundNo/50)`（200→4、250→5…）。
 * @param {unknown} roundNo
 * @returns {number|null}
 */
export function longSessionRoundTierOf(roundNo) {
  try {
    if (!Number.isInteger(roundNo) || roundNo < LONG_SESSION_AFTER_ROUNDS) return null
    return Math.floor(roundNo / LONG_SESSION_EVERY_ROUNDS)
  } catch {
    return null
  }
}

/**
 * 提醒判定（纯函数；永不抛）。状态由调用方（lead 面 driver）进程内持有：
 *  - `keys`：已提醒档位键集合（Set/数组/对象皆可）；
 *  - `firedAt`：水位腿最近一次**成功投递**时刻（`{[warn|critical]: ms}`；回落重置不回拨）；
 *  - `lastLevel`：上一次观测到的水位级别（正常/降级/unknown 语义见文件头）。
 *
 * @param {{sessionId?:unknown, roundNo?:unknown, level?:unknown, lastLevel?:unknown,
 *   keys?:unknown, firedAt?:unknown, nowMs?:unknown, cooldownMs?:unknown,
 *   lastCompressionSuccessAt?:unknown, compactSkipMs?:unknown}} [input]
 * @returns {{due:boolean, levelDue:boolean, roundDue:boolean, tier:number|null, level:string,
 *   resetLevelKeys:string[], fireKeys:string[], reason:string|null, skipReason:string|null,
 *   nextLastLevel:string, nowMs:number}}
 */
export function longSessionNudgeDecisionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const base = {
    due: false,
    levelDue: false,
    roundDue: false,
    tier: null,
    level: LONG_SESSION_LEVELS.UNKNOWN,
    resetLevelKeys: [],
    fireKeys: [],
    reason: null,
    skipReason: null,
    nextLastLevel: LONG_SESSION_LEVELS.UNKNOWN,
    nowMs: 0,
  }
  try {
    const sessionId = textOf(i.sessionId)
    const roundNo = Number.isInteger(i.roundNo) && i.roundNo >= 0 ? i.roundNo : 0
    const level = levelOf(i.level)
    const lastLevel = levelOf(i.lastLevel)
    const nowMs = typeof i.nowMs === 'number' && Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
    const cooldownMs = typeof i.cooldownMs === 'number' && Number.isFinite(i.cooldownMs) && i.cooldownMs >= 0
      ? i.cooldownMs
      : LONG_SESSION_LEVEL_COOLDOWN_FALLBACK_MS
    const compactSkipMs = typeof i.compactSkipMs === 'number' && Number.isFinite(i.compactSkipMs) && i.compactSkipMs >= 0
      ? i.compactSkipMs
      : LONG_SESSION_COMPACT_SKIP_MS
    const firedAt = isObject(i.firedAt) ? i.firedAt : {}

    // ① 回落重置（水位腿）；`unknown` 不重置、不清 lastLevel。
    const resetLevelKeys = []
    let nextLastLevel = lastLevel
    if (level === LONG_SESSION_LEVELS.NORMAL) {
      if (lastLevel === LONG_SESSION_LEVELS.WARN || lastLevel === LONG_SESSION_LEVELS.CRITICAL) {
        resetLevelKeys.push(
          longSessionLevelKeyOf(sessionId, LONG_SESSION_LEVELS.WARN),
          longSessionLevelKeyOf(sessionId, LONG_SESSION_LEVELS.CRITICAL),
        )
      }
      nextLastLevel = LONG_SESSION_LEVELS.NORMAL
    } else if (level === LONG_SESSION_LEVELS.WARN || level === LONG_SESSION_LEVELS.CRITICAL) {
      nextLastLevel = level
    }

    // ② 两腿命中（未计压缩跳过）。
    let levelDue = false
    if (level === LONG_SESSION_LEVELS.WARN || level === LONG_SESSION_LEVELS.CRITICAL) {
      const levelKey = longSessionLevelKeyOf(sessionId, level)
      if (levelKey !== '' && !hasKeyOf(i.keys, levelKey)) {
        const lastFired = typeof firedAt[level] === 'number' && Number.isFinite(firedAt[level]) ? firedAt[level] : null
        levelDue = lastFired === null || nowMs - lastFired >= cooldownMs
      }
    }
    const tier = longSessionRoundTierOf(roundNo)
    const roundDue = tier !== null && !hasKeyOf(i.keys, longSessionRoundKeyOf(sessionId, tier))

    // ③ 最近成功压缩（30min 时间窗，lead 裁定 7）⇒ 本次跳过（回落重置已算好，仍由调用方执行）。
    const lastCompactionMs = timestampMsOf(i.lastCompressionSuccessAt)
    const recentCompaction = lastCompactionMs !== undefined
      && nowMs >= lastCompactionMs
      && nowMs - lastCompactionMs < compactSkipMs
    if (recentCompaction) {
      return {
        ...base,
        tier,
        level,
        resetLevelKeys,
        nextLastLevel,
        nowMs,
        skipReason: 'recent-compaction',
      }
    }

    // 2026-12-04 用户裁定「改成轮次超过200轮，**且**水位到 warn」：两条腿从 `||` 改为 `&&`。
    // 语义：单轮次达标（≥200，如内存正常）不再单独提醒；单水位达标（轮次不够）也不由本模块提醒
    // （内存真告警仍由 watchdog-runner 独立落 state.watchdog，⛔ 本改动不影响那条路）。
    const due = levelDue && roundDue
    const fireKeys = []
    // 两腿同时命中才提醒 ⇒ 一次把**两把键都记上**：既避免同档重复提醒（round 键），
    // 也保留水位升级时的再提醒能力（level 键 warn→critical 是另一把键）。
    if (due) {
      fireKeys.push(longSessionLevelKeyOf(sessionId, level))
      if (roundDue && tier !== null) fireKeys.push(longSessionRoundKeyOf(sessionId, tier))
    }
    const reason = due
      ? (roundDue && tier !== null ? 'round+level' : 'round+level')
      : null
    return {
      ...base,
      due,
      levelDue,
      roundDue,
      tier,
      level,
      resetLevelKeys,
      fireKeys: fireKeys.filter((key) => key !== ''),
      reason,
      nextLastLevel,
      nowMs,
    }
  } catch {
    return base
  }
}

/**
 * 提醒文案（一行；≤260 字；字段缺失显示 `?`；永不抛）。用户可见路径的**唯一文案**（wake 与降级同一行）。
 *
 * **R2-b 口径（2026-12-02）**：`heapUsed` 是**插件所在进程（DSH Host）**的 V8 堆总占用（进程内所有会话之和），
 * ⛔ 不是「本会话」⇒ 文案带主语 `DSH Host 进程 heapUsed …`；`本会话已 N 轮`/`本会话 turn N（真实发言 N 轮）`
 * 是**会话长度腿**（真属本会话），逐字保留。⛔ 改判定/阈值（判定在 `longSessionNudgeDecisionOf`）。
 *
 * @param {{turnNo?:unknown, roundNo?:unknown, logBytes?:unknown, heapUsed?:unknown, level?:unknown}} [input]
 * @returns {string}
 */
export function buildLongSessionNudgeLine(input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const level = levelOf(i.level)
    const levelText = level === LONG_SESSION_LEVELS.UNKNOWN ? '?' : level
    const roundText = Number.isInteger(i.roundNo) && i.roundNo >= 0 ? String(i.roundNo) : '?'
    const logText = typeof i.logBytes === 'number' && Number.isFinite(i.logBytes) && i.logBytes >= 0
      ? `${(i.logBytes / (1024 ** 2)).toFixed(1)}MB`
      : '?MB'
    const heapText = typeof i.heapUsed === 'number' && Number.isFinite(i.heapUsed) && i.heapUsed >= 0
      ? `${(i.heapUsed / (1024 ** 3)).toFixed(2)}GB`
      : '?GB'
    // 显示层（0.6.75 加批 / R2）：turnNo 为 `>0` 整数 ⇒ 展示会话 turn（GUI 口径）并并列真实发言轮数；
    // 缺失/非法（含 0、负数、非整数）⇒ 逐字回退旧文案。⛔ 不参与判定/阈值（判定在 longSessionNudgeDecisionOf）。
    const turnText = Number.isInteger(i.turnNo) && i.turnNo > 0 ? String(i.turnNo) : ''
    // R2-b（2026-12-02）：heapUsed 标**进程口径**（`DSH Host 进程 heapUsed`；V8 堆为进程内所有会话共享，
    // ⛔ 不是本会话）——长度腿 `本会话已 N 轮` / `本会话 turn N（真实发言 N 轮）` 逐字保留（真属本会话）。
    const head = turnText === ''
      ? `【长会话·内存】本会话已 ${roundText} 轮 / 日志 ${logText} / ${LONG_SESSION_HEAP_SUBJECT} heapUsed ${heapText}（水位 ${levelText}）：`
      : `【长会话·内存】本会话 turn ${turnText}（真实发言 ${roundText} 轮）/ 日志 ${logText} / ${LONG_SESSION_HEAP_SUBJECT} heapUsed ${heapText}（水位 ${levelText}）：`
    return `${head}崩溃风险随会话长度上升，建议在链边界开新会话并交接（superagent_compress({action:"gen-ctx",label:"…"}) ` +
      '导出 A 档 → 刷新 .superagent/tmp/交接/当前.md → superagent_handover → 旧会话归档）；⛔ 不打断当前环。'
  } catch {
    return ''
  }
}
