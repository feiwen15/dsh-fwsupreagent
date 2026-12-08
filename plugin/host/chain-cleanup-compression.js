/**
 * chain-cleanup-compression.js — 链清理期压缩失败**真值判据 + 只读投影**（R0/X2，2026-12-02）。
 *
 * 背景（【已核实】，X1 诊断 §Q5 / `.superagent/tmp/ctxfix/x1-diagnosis.md`）：
 *  1) 账本里 `chain.cleanup.compression.result=failed` 大多是**幻影**：`withState` 读视图不解 `$ref`
 *     （`storage.js:660-668` vs `:447-448`/`:1003-1012`），写盘去重把 `lastCompression` 换成
 *     `{ $ref: 'lastCompressionSuccess' }` ⇒ 事务内 `last.ok !== true` ⇒ 一次**成功**被判成 failed
 *     （形态：`at:null` + `code:'compaction-failed'` + `message:''`）；
 *  2) 判据单点：`review-compliance.js#buildChainCleanupRecord`（`last.ok !== true` ⇒ failed）；
 *  3) 计数器（`state.compressionCounters`）**从不**记录链清理期压缩失败（唯一写入点 `compress-tool.js`），
 *     ⇒ 「连续失败次数」结构性恒为 0，不能直接拿 counters 当清理期失败摘要。
 *
 * 本模块提供：
 *  - {@link chainCleanupCompressionIsRecordedFailure}：单条 `chain.cleanup.compression` 是否为**已记录的失败**
 *    （排除 `$ref` 未解 / 非对象 / 已完成）⇒ 真值判据唯一实现（读写两侧共用，⛔ 不造第二套）；
 *  - {@link shouldProcessChainCleanupCompression}：写入侧（`buildChainCleanupRecord`）是否应把
 *    `options.lastCompression` 落进 cleanup 记录（`$ref` 未解 ⇒ 不判 failed，⛔ 不伪称成功）；
 *  - {@link chainCleanupCompressionAnomalyOf}：**只读**投影 `{failedCount, consecutiveFailed, recentChainId,
 *    recentErrorCode, recentAt}`（全量面 + compact 面 + 每轮唤醒行共用）；
 *  - {@link buildChainCleanupCompressionLine}：每轮唤醒文本用的一行事实（调用方负责缺省不追加）。
 *
 * 硬边界：⛔ 改压缩行为/重试/切引擎；⛔ 改存量账本（只读过滤，审计口径仍可见假失败行）；
 * ⛔ 改 `storage.js` hydrate 全局面；零 `@deepseek-ai/*` import、零 IO、永不抛。
 */

/** 写入侧：`lastCompression` 形态不可解（`$ref` 指针/非对象）⇒ 不据其判失败。 */
export const CHAIN_CLEANUP_COMPRESSION_UNRESOLVED_CODE = 'compression-record-unhydrated'

/** 历史幻影失败的形态指纹（X1 §Q5；仅用于标注，**不**据此改写账本）。 */
const PHANTOM_CODE = 'compaction-failed'
/** 投影里最多比较多少条链（有界；链数 100 量级，全量线性扫描可接受但这里仍显式给出上限）。 */
const MAX_CHAINS_SCANNED = 2000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * `options.lastCompression` 是否**不可解**（写盘去重的 `$ref` 指针 / 非对象）。
 *
 * `buildChainCleanupRecord` 今日是 `isObject({$ref}) === true` ⇒ 走失败分支；
 * 这正是 59~61 条幻影失败的**根因**（调用方传进来的是未 hydrate 的读视图字段）。
 * @param {unknown} lastCompression
 * @returns {boolean}
 */
export function isUnresolvedCompressionRecord(lastCompression) {
  try {
    if (!isObject(lastCompression)) return false
    const ref = textOf(lastCompression.$ref)
    if (ref !== '') return true
    const keys = Object.keys(lastCompression)
    return keys.length === 1 && keys[0] === '$ref'
  } catch {
    return false
  }
}

/**
 * 写入侧判据：`buildChainCleanupRecord` 是否应把 `options.lastCompression` 落进 cleanup 记录。
 *
 * - `undefined`/`null` ⇒ false（今日行为：不写 superagent-compress 结果，逐字不变）；
 * - `$ref` 未解 ⇒ **false**（改前会走进失败分支产 `result:'failed'` + `at:null` ⇒ 幻影；修正）；
 * - 其它对象 ⇒ true（成功/失败的既有分支逐字不变）。
 * @param {unknown} lastCompression
 * @returns {boolean}
 */
export function shouldProcessChainCleanupCompression(lastCompression) {
  try {
    if (!isObject(lastCompression)) return false
    return !isUnresolvedCompressionRecord(lastCompression)
  } catch {
    return false
  }
}

/**
 * 单条 `chain.cleanup.compression` 是否为**已记录的真失败**（读侧真值判据）。
 *
 * 判定（全部满足才算失败）：
 *  1) `result === 'failed'`（`review-compliance.js` 失败分支的落账形态）；
 *  2) `at` 为**非空字符串**（真失败总带尝试时刻；`$ref` 幻影的形态是 `at:null`）；
 *  3) `confirmed !== true`（成功记录不可能是失败）。
 *
 * @param {unknown} compression `chain.cleanup.compression`
 * @returns {boolean}
 */
export function chainCleanupCompressionIsRecordedFailure(compression) {
  try {
    if (!isObject(compression)) return false
    if (compression.result !== 'failed') return false
    if (compression.confirmed === true) return false
    return textOf(compression.at).trim() !== ''
  } catch {
    return false
  }
}

/**
 * 单条记录是否命中**历史幻影指纹**（`at:null` + `compaction-failed` + 空 message）——只读标注用。
 * @param {unknown} compression
 * @returns {boolean}
 */
export function chainCleanupCompressionIsPhantomShape(compression) {
  try {
    if (!isObject(compression)) return false
    if (compression.result !== 'failed') return false
    if (textOf(compression.at).trim() !== '') return false
    const code = textOf(compression.error?.code)
    if (code !== PHANTOM_CODE) return false
    // 形态守卫：真失败带真实 message；幻影的 message 恒空（readState 视图 $ref 指针没有 message）。
    return textOf(compression.error?.message) === ''
  } catch {
    return false
  }
}

/**
 * 链清理期压缩失败**只读投影**（纯函数，永不抛）。
 *
 * 读源（优先级与理由）：
 *  1) `state.chains[*].cleanup.compression`（**唯一**记录「链清理期压缩」结果的地方；`flow-core.js:2966`
 *     把事务内 `state.lastCompression` 交给 `buildChainCleanupRecord`；因此它能区分「链清理期失败」与
 *     「其它压缩失败」——后者的唯一写入点 `compress-tool.js:496-516` 只写 counters / lastCompression*）；
 *  2) `state.compressionCounters.consecutiveFailures`（**全量**连续失败，含清理期之外的尝试）——
 *     作为「全局」口径并列回显，**不**与清理期计数混加（⛔ 互补口径混算）；
 *  3) `state.lastCompressionFailure`（最近一次真失败记录，带 retryable/attempts/pointer）——只在
 *     「清理期最近失败缺席」时作为 `recentAt/recentErrorCode` 的回退，`recentSource` 如实标注。
 *
 * @param {unknown} state `storage.readState()` 视图（或事务视图；只读）
 * @param {{max?:number}} [options] `max` = 投影不覆盖的链数上限（缺省 2000）
 * @returns {{failedCount:number, consecutiveFailed:number, recentChainId:string|null,
 *   recentErrorCode:string|null, recentAt:string|null, recentSource:string|null,
 *   phantomSuspectedCount:number, scannedChains:number, truncated:boolean}}
 *   `consecutiveFailed` = 清理期失败条数（＝失败序列长度，见函数内注释）；
 *   `failedCount`/`consecutiveFailed` 都是**链清理期**口径；全局口径另见 `state.compressionCounters`
 *  （返回体 `records.counters`），两者⛔ 不加和。`phantomSuspectedCount` 只标注历史幻影，不参与任何判断。
 */
export function chainCleanupCompressionAnomalyOf(state, options = {}) {
  const empty = Object.freeze({
    failedCount: 0,
    consecutiveFailed: 0,
    recentChainId: null,
    recentErrorCode: null,
    recentAt: null,
    recentSource: null,
    phantomSuspectedCount: 0,
    scannedChains: 0,
    truncated: false,
  })
  try {
    const doc = isObject(state) ? state : {}
    const opts = isObject(options) ? options : {}
    const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : MAX_CHAINS_SCANNED
    const chainMap = isObject(doc.chains) ? doc.chains : {}
    const ids = Object.keys(chainMap)
    const scanIds = ids.slice(0, max)
    const rows = []
    let phantomSuspectedCount = 0
    for (const id of scanIds) {
      const chain = chainMap[id]
      if (!isObject(chain)) continue
      const cleanup = isObject(chain.cleanup) ? chain.cleanup : undefined
      if (cleanup === undefined) continue
      const compression = cleanup.compression
      if (chainCleanupCompressionIsPhantomShape(compression)) phantomSuspectedCount += 1
      if (!chainCleanupCompressionIsRecordedFailure(compression)) continue
      rows.push({
        chainId: textOf(chain.id) || id,
        at: textOf(compression.at),
        code: textOf(compression.error?.code),
        cleanupAt: textOf(cleanup.at),
      })
    }
    // 最近失败：按压缩尝试时刻倒序（同刻按链号稳定排序）；时刻可比才参与。
    rows.sort((a, b) => (a.at === b.at ? (a.chainId < b.chainId ? 1 : (a.chainId > b.chainId ? -1 : 0)) : (a.at < b.at ? 1 : -1)))
    const recent = rows.length > 0 ? rows[0] : null
    // 「连续」= 链清理期失败的先后序列长度（每次链清理压缩都是一个独立事件；此后没有成功事件
    // 就不会被替换）。⛔ 不与 counters.consecutiveFailures 混算（那是全量压缩口径，见 @returns 说明）。
    const consecutiveFailed = recent === null ? 0 : rows.length
    // 回退源：最近清理期失败缺席时，display 用全局最近失败（如实标注 source）。
    let recentChainId = recent === null ? null : recent.chainId
    let recentErrorCode = recent === null ? null : (recent.code === '' ? PHANTOM_CODE : recent.code)
    let recentAt = recent === null ? null : recent.at
    let recentSource = recent === null ? null : 'chain.cleanup.compression'
    if (recent === null) {
      const failure = isObject(doc.lastCompressionFailure) ? doc.lastCompressionFailure : null
      const at = failure === null ? '' : textOf(failure.at)
      if (at !== '') {
        recentErrorCode = textOf(failure.code) || null
        recentAt = at
        recentSource = 'state.lastCompressionFailure'
      }
    }
    return {
      failedCount: rows.length,
      consecutiveFailed,
      recentChainId,
      recentErrorCode,
      recentAt,
      recentSource,
      phantomSuspectedCount,
      scannedChains: scanIds.length,
      truncated: ids.length > scanIds.length,
    }
  } catch {
    return { ...empty }
  }
}

/**
 * 每轮唤醒文本用的一行（**纯事实**：链号 / 失败次数 / 最近错误码 / 来源 + 指针）。
 * 无失败 ⇒ 返回 `''`（调用方不追加 ⇒ 旧文本逐字不变）。
 * @param {ReturnType<typeof chainCleanupCompressionAnomalyOf>} anomaly
 * @returns {string}
 */
export function buildChainCleanupCompressionLine(anomaly) {
  try {
    const a = isObject(anomaly) ? anomaly : {}
    const failedCount = Number.isInteger(a.failedCount) ? a.failedCount : 0
    const consecutive = Number.isInteger(a.consecutiveFailed) ? a.consecutiveFailed : 0
    if (failedCount <= 0 && consecutive <= 0 && textOf(a.recentAt) === '') return ''
    const chainId = textOf(a.recentChainId)
    const code = textOf(a.recentErrorCode)
    const at = textOf(a.recentAt)
    const source = textOf(a.recentSource)
    const parts = []
    parts.push(`压缩失败：链清理期压缩失败 ${failedCount} 条（连续 ${consecutive}）`)
    if (chainId !== '') parts.push(`最近链 ${chainId}`)
    if (code !== '') parts.push(`错误码 ${code.length > 80 ? `${code.slice(0, 79)}…` : code}`)
    if (at !== '') parts.push(`于 ${at}`)
    if (source !== '' && source !== 'chain.cleanup.compression') parts.push(`来源 ${source}`)
    const phantom = Number.isInteger(a.phantomSuspectedCount) ? a.phantomSuspectedCount : 0
    if (phantom > 0) parts.push(`另有 ${phantom} 条历史$ref幻影行（at:null）不计数`)
    return `${parts.join('；')}。只读提示：⛔ 不自动重试/不切引擎；` +
      `详情 \`superagent_compression_status({compact:false})\` 的 \`compressionAnomaly\`。`
  } catch {
    return ''
  }
}
