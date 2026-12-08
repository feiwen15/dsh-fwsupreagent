/**
 * compression-delegation.js — 早期版本 / 0.6.35 Ring4 压缩执行者上移（纯逻辑，可单测）。
 *
 * 背景（已核实，见 `_tmp/compress-fallback/` + state.lastCompressionFailure + `_tmp/compress-tool.log`）：
 * 插件压缩引擎需要宿主 SessionStore；**root/用户会话有，总管/执行者子会话没有** ⇒ 子会话发起的
 * 链边界/里程碑/总管记忆/cleanup 压缩必然失败（`session "…" cannot append outside a SessionStore`，
 *   retryable=false，非重试 bug）。本工作区唯一成功样本 = 早期 lead root 会话
 *   （compactionId e30aaa35…，shadowed 293,516 tokens）。
 *
 * 口径（D1）：
 *  - 链边界/里程碑/总管记忆/cleanup 的压缩**执行者上移到 lead(root) 会话**：插件在这些触发点**注入**
 *    「请 lead 调 superagent_compress」指令（一行 + 幂等键去重），由根会话真正执行压缩；
 *  - 子会话侧的请求只记 `delegatedTo:'lead'`（**不再期待子会话成功**，⛔ 不写假成功）；
 *  - 幂等键：`<cause>:<chainId>:<ticketId|ref>` 落 `state.compressionDelegations`（cap 200），
 * 同一键只注入一次，失败只更新 marker（不重复刷屏）。
 *
 * 零 `@deepseek-ai/*` import；纯函数（写盘/注入由调用方注入 IO）。
 *
 * 早期版本 R2 attempt2：`mode='m5-force'` 文案（host 先写 force 队列后仍注入
 * lead，由工具调用消费）；注入行统一经 `noise.js#shrinkInjectionLines` 截断（一行 + 上限，长文只进账本）。
 */
import { shrinkInjectionLines } from './noise.js'
// 早期版本 R2-A1：通知追踪字段白名单单一来源（host/notification-address.js）。
import { pickNotificationTraceFields } from './notification-address.js'
// 早期版本 R4：里程碑跳过只读投影（events.jsonl 审计事件 → 视图字段；本模块不写）。
// 早期版本 R2：压力门控跳过**复用**同一只读事件 kind（`milestone/skipped-below-ratio`；
// ⛔ 不新增事件 kind），事件 payload 由本模块纯函数产出、由调用方写 events.jsonl。
import { milestoneSkipRowOf, milestoneSkipSummaryOf } from './compression-observability.js'

/** 审计事件 kind（events.jsonl）。 */
export const COMPRESSION_DELEGATION_KIND = 'compression/delegated'
/** state 幂等标记键。 */
export const COMPRESSION_DELEGATIONS_STATE_KEY = 'compressionDelegations'
/** marker 上限（超出后淘汰最旧；只保审计/去重，不承载业务）。 */
export const COMPRESSION_DELEGATION_MAX_KEYS = 200
/**
 * 早期版本 R5：`compressionDelegations` marker **TTL**（默认 7 天）。
 *
 * 为何 7 天：marker 只承载两件事——① 同触发点幂等（同一 `<cause>:<chain>:<subject>` 不重复注入）；
 * ② 注入结果审计。链边界/里程碑/总管记忆/cleanup 的同一键在真实链生命周期内不会跨周重复（本批最长链
 * ≈1 天；早期版本/75 归档默认保留 30 天）⇒ 7 天足够覆盖「同一窗口补投/冷唤醒重试」，之后剪除可让
 * 同一 trigger 在极端长链重新请求压缩（否则旧 marker 永久抑制新请求）。纯代码常量（⛔ 不新增
 * settings 键；如需调整由后续批报口径）。
 */
export const COMPRESSION_DELEGATION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** prune 审计事件 kind（events.jsonl；只读可核）。 */
export const COMPRESSION_DELEGATION_PRUNED_KIND = 'compression/delegations-pruned'
/** prune 单次审计事件里最多列出的 key 数（防事件膨胀；被剪总数另行计数）。 */
export const COMPRESSION_DELEGATION_PRUNED_LIST_MAX = 50
/** 转派原因（账本/提示词统一口径）。 */
export const COMPRESSION_DELEGATION_REASON = 'subagent-has-no-session-store-delegated-to-lead'
/** 早期版本 / 0.6.41 环5 R5-B：事件内 reason 截断上限（字）。 */
export const COMPRESSION_DELEGATION_REASON_MAX = 200

/**
 * 早期版本 / 0.6.41 环5 R5-B：
 * `compression/delegated` 事件**只写 key / 结果 / 时间**（+ 幂等语义需要的 deferred/审计字段）。
 * `cause/chainId/ticketId/ref` 已编码在 key（`<cause>:<chainId>:<subject>`）⇒ 不再重复入事件；
 * `workspace` 是同一工作区冗余；`reason` 若出现则截断 ≤`COMPRESSION_DELEGATION_REASON_MAX` 字。
 * @param {object} payload 生产写点组装的完整 payload
 * @returns {object} 精简 payload（不改入参；字段集合是原集合的子集 + reason 截断）
 */
export function compactCompressionDelegationEvent(payload) {
  const source = isObject(payload) ? payload : {}
  const out = {
    kind: COMPRESSION_DELEGATION_KIND,
    key: textOf(source.key) || null,
    at: textOf(source.at) || new Date().toISOString(),
    ok: source.ok === true,
  }
  for (const field of ['code', 'mode', 'sessionId', 'delegatedTo', 'deferredAt', 'injectionMode']) {
    const value = textOf(source[field])
    if (value !== '') out[field] = value
  }
  // 早期版本 R8b（收敛版）：可追踪字段（复用既有 `compression/delegated` kind；字段可选追加、无 migration）：
  // `targetSessionId/tracePath/resolvedVia` 让通知事件可沿中间量回溯到最初会话（缺省 ⇒ 字段不出现，旧行为逐字不变）。
  // 早期版本 R2-A1：白名单/复制口径收敛到 `notification-address.js#pickNotificationTraceFields`
  // （text 口径 + objectRefs 三键投影；`trim:false` 对齐本模块旧本地 `textOf`「不 trim」口径）。
  Object.assign(out, pickNotificationTraceFields(source, { projectObjectRefs: true, trim: false }))
  // 早期版本 R1 [E9B]：注入目标解析失败（多 root 无归属 `unattributed-multi-root` / 无 root 等）⇒
  // 事件必须**显式** `sessionId:null`（可见失败；⛔ 不静默省略成「没这个字段」）。
  if (source.sessionId === null && !Object.prototype.hasOwnProperty.call(out, 'sessionId')) out.sessionId = null
  if (source.milestone === true) out.milestone = true
  if (source.deferred === true) out.deferred = true
  if (source.deferredFlush === true) out.deferredFlush = true
  if (isObject(source.active)) {
    out.active = {
      running: Number.isInteger(source.active.running) ? source.active.running : 0,
      queued: Number.isInteger(source.active.queued) ? source.active.queued : 0,
    }
  }
  const reason = textOf(source.reason)
  if (reason !== '') out.reason = reason.slice(0, COMPRESSION_DELEGATION_REASON_MAX)
  return out
}

/**
 * 合法 cause 集合（四个触发点；未知 cause 归一为 milestone 不静默）。
 * 早期版本 R2-A2：本模块为**单点来源**——`m5-compaction-bridge.js#M5_FORCE_CAUSES` /
 * `m5-compaction-behavior.js#MILESTONE_CAUSES` 改为 import 本常量的别名（旧名保留，值/冻结语义不变）。
 */
export const COMPRESSION_DELEGATION_CAUSES = Object.freeze(['chain-boundary', 'milestone', 'manager-memory', 'chain-cleanup'])

/**
 * 早期版本 / M5.2 R3：里程碑压缩总开关 settings 键。
 *
 * chain-driver I3 T1 压缩指令都短路）；缺省/非法值 ⇒ true（保持现状，安全默认）。
 * 运行期逐次读 `.superagent/settings.json`（免重装）；本模块只提供纯判定，IO 由调用方注入。
 *
 * 早期版本 U 环：里程碑**占比门槛已删除**
 * （含 早期版本 R2 的链边界压力门控，随旧四触发点拆除一并移除；不再有任何 min-ratio 设置键读取）。
 */

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * 里程碑压缩是否开启（纯函数；设计卡 §3.5）。
 * 只有**显式 false** 才关闭：缺键（旧 workspace/未写 settings）/非 boolean 非法值 ⇒ true（现状行为）。
 * @param {object|null|undefined} settings `.superagent/settings.json` 解析结果（或 board loadSettings().settings）
 * @returns {boolean}
 */

/**
 * 从 board `loadSettings()` / runtime-config `readWorkspaceSettings()` 两种读法归一化 settings 对象
 * （两者形状不同：前者 `{ok,settings}`，后者裸对象）——调用方 IO 注入时统一走这里。
 * @param {unknown} loaded
 * @returns {object}
 */
export function settingsObjectOf(loaded) {
  if (!isObject(loaded)) return {}
  if (isObject(loaded.settings)) return loaded.settings
  return loaded
}

/**
 * 幂等键（确定性；同一触发点只注入一次）。
 * @param {{cause?:string, chainId?:string, ticketId?:string, ref?:string}} [input]
 * @returns {string}
 */
export function compressionDelegationKeyOf(input = {}) {
  const source = isObject(input) ? input : {}
  const cause = COMPRESSION_DELEGATION_CAUSES.includes(source.cause) ? source.cause : 'milestone'
  const chainId = textOf(source.chainId).trim()
  const subject = textOf(source.ticketId).trim() || textOf(source.ref).trim()
  return `${cause}:${chainId || '-'}:${subject || '-'}`
}

/** 注入行硬上限（字符）：一行 + 计数 + 指针，长文只进账本（早期版本 R2 C 降噪口径）。 */
export const COMPRESSION_DELEGATION_TEXT_MAX = 240

/**
 * 注入文案模式（**由注入/补投时的当前状态判定**，⛔ 不用 marker 旧 mode）：
 * - `m5-force`：M5 引擎已挂载 ⇒ forceLocalCut 先跑本地机械切（早期版本 M 去开关：核心常开）；
 * - `checkpoint`：引擎 stock / force 未排队 ⇒ 现行 checkpoint 文案（lead 调 superagent_compress）。
 * 真源：`compressEngine`（settings/env，运行期逐调用读）+ `state.compressionEngine`（挂载证据）。
 * 早期版本 M：两态已删除（本地机械切开关已移除，核心常开）。
 */
export const COMPRESSION_INJECTION_MODES = Object.freeze({
  M5_FORCE: 'm5-force',
  CHECKPOINT: 'checkpoint',
})

/**
 * 归一注入文案模式：只接受两个合法值；未知/缺省 ⇒ checkpoint（安全默认=旧文案）。
 * @param {unknown} value
 * @returns {'m5-force'|'checkpoint'}
 */
function normalizeCompressionInjectionModeOf(value) {
  const text = textOf(value)
  if (text === COMPRESSION_INJECTION_MODES.M5_FORCE) return COMPRESSION_INJECTION_MODES.M5_FORCE
  return COMPRESSION_INJECTION_MODES.CHECKPOINT
}

/**
 * 一行指令文本（早期版本 C9 一行注入口径：不含换行；含工具名/幂等键/落点指针/不伪造成功口径）。
 * ⛔ 这是给 **lead(root)** 的指令：根会话有 SessionStore，调 superagent_compress 才会真正成功。
 * 早期版本 R2 attempt2：`mode='m5-force'`（host 触发点）注入 lead；
 * `mode` 缺省 = checkpoint 旧文案。
 * 早期版本 M：唯一 trigger 保留里程碑；文案选择由调用方按**当前**状态传入。
 * @param {{cause?:string, key?:string, ref?:string, chainId?:string, ticketId?:string, mode?:string, milestone?:boolean}} [input]
 * @returns {string}
 */
export function buildCompressionDelegationText(input = {}) {
  const source = isObject(input) ? input : {}
  const cause = COMPRESSION_DELEGATION_CAUSES.includes(source.cause) ? source.cause : 'milestone'
  const key = textOf(source.key) || compressionDelegationKeyOf(source)
  const ref = textOf(source.ticketId).trim() || textOf(source.ref).trim() || '-'
  const chainId = textOf(source.chainId).trim() || '-'
  const milestoneTag = cause === 'milestone' || source.milestone === true ? '｜里程碑' : ''
  const injectionMode = normalizeCompressionInjectionModeOf(source.mode)
  let line
  if (injectionMode === COMPRESSION_INJECTION_MODES.M5_FORCE) {
    line = `【压缩代办｜M5 强制的里程碑压缩｜请秘书调 superagent_compress】链 ${chainId}｜原因 ${cause}${milestoneTag}｜对象 ${ref}｜幂等键 ${key}｜M5 引擎已挂载（去开关后核心常开）：里程碑链终态默认按链 provenance 全切并写 compression/performed 审计；结果写 state.lastCompression* 与 engine.m5.lastForce（⛔ 不伪造成功）。`
  } else {
    line = `【压缩代办｜请秘书调 superagent_compress】链 ${chainId}｜原因 ${cause}${milestoneTag}｜对象 ${ref}｜幂等键 ${key}｜子会话无宿主 SessionStore（cannot append outside a SessionStore），压缩执行已上移到根会话；请在本会话稳定窗口调用 superagent_compress 压缩根会话上下文，并在报告里附结果（⛔ 插件不伪造成功，失败如实记录）。`
  }
  // 早期版本 R2 attempt2：注入行统一走降噪 util（一行 + 截断 + 上限；长文只进账本）。
  const shrunk = shrinkInjectionLines([line], { maxLines: 1, maxChars: COMPRESSION_DELEGATION_TEXT_MAX })
  return shrunk.length > 0 ? shrunk[0] : ''
}

/**
 * 幂等规划：同 key 已存在 ⇒ changed:false（不再注入）；否则生成 marker 并给出本次要写入的完整映射。
 * 纯函数（不写 state；调用方把 `markers` 写回 `state[COMPRESSION_DELEGATIONS_STATE_KEY]`）。
 * 早期版本 R3 D1：`injectionMode` = 注入时**当前**状态下选定的文案模式
 * （m5-force/checkpoint）；`mode` 仍是「请求时是否已排 force」事实（m5-force|checkpoint）。
 * 两者可能不同（请求时 m5、注入时 stock/机械切关）⇒ 文案按 `injectionMode`，marker 同时留痕两事实。
 * @param {object} state workspace state 文档
 * @param {{cause?:string, key?:string, chainId?:string, ticketId?:string, ref?:string, mode?:string,
 *   injectionMode?:string, m5ForceKey?:string, milestone?:boolean, now?:string}} [options]
 * @returns {{ok:boolean, changed:boolean, key:string, marker:object|null, markers:object, text:string, deduped:boolean}}
 */
export function planCompressionDelegation(state, options = {}) {
  try {
    const source = isObject(options) ? options : {}
    const key = textOf(source.key) || compressionDelegationKeyOf(source)
    const cause = COMPRESSION_DELEGATION_CAUSES.includes(source.cause) ? source.cause : 'milestone'
    const at = textOf(source.now) || new Date().toISOString()
    const doc = isObject(state) ? state : {}
    const prior = isObject(doc[COMPRESSION_DELEGATIONS_STATE_KEY]) ? doc[COMPRESSION_DELEGATIONS_STATE_KEY] : {}
    if (isObject(prior[key])) {
      return { ok: true, changed: false, key, marker: prior[key], markers: prior, text: '', deduped: true }
    }
    const mode = source.mode === 'm5-force' ? 'm5-force' : 'checkpoint'
    // 注入文案模式：调用方按注入时当前状态给；缺省 ⇒ 与 mode 同口径（旧调用零行为变化）。
    const injectionMode = normalizeCompressionInjectionModeOf(source.injectionMode === undefined ? mode : source.injectionMode)
    const marker = {
      key,
      cause,
      chainId: textOf(source.chainId) || null,
      ticketId: textOf(source.ticketId) || null,
      ref: textOf(source.ref) || null,
      requested: true,
      delegatedTo: 'lead',
      // 早期版本 R2：压缩模式 —— m5-force=已优先写 M5 引擎强制入口
      // （host 不能直连 preset realm 压缩服务；请求由 realm 侧 superagent_compress 消费）；
      // checkpoint=回退现有「注入 lead 调 superagent_compress」路径。⛔ 不把 requested 当 done。
      mode,
      // 早期版本 R3 D1：注入时实际文案模式（may differ：请求时 m5 → 注入时 stock/机械切关 ⇒ checkpoint/
      // 及 stock）；只作审计留痕，读取方以最新 settings/state 重算为准。
      injectionMode,
      // attempt2：queued 事实单独留痕（force 队列幂等键指针；⛔ 不是 done——消费结果在 state.compressionForce）。
      ...(mode === 'm5-force' ? { queued: true, m5ForceKey: textOf(source.m5ForceKey).trim() || key } : {}),
      // 链终态（cleanup）同时是里程碑（口径「链边界＝里程碑」）⇒ 结构化标注，避免"里程碑路径无证据"。
      ...(source.milestone === true ? { milestone: true } : {}),
      requestedAt: at,
      injectedAt: null,
      injectedOk: false,
      injectedTo: null,
      injectedMode: null,
      injectedCode: null,
      reason: COMPRESSION_DELEGATION_REASON,
    }
    // cap：淘汰最旧（按 requestedAt 升序；缺时间戳的排最前）。
    const entries = Object.entries({ ...prior, [key]: marker })
    let markers = { ...prior, [key]: marker }
    if (entries.length > COMPRESSION_DELEGATION_MAX_KEYS) {
      const sorted = entries.sort((a, b) => {
        const at_ = textOf(a[1]?.requestedAt)
        const bt = textOf(b[1]?.requestedAt)
        return at_ < bt ? -1 : at_ > bt ? 1 : 0
      })
      markers = {}
      for (const [rowKey, row] of sorted.slice(sorted.length - COMPRESSION_DELEGATION_MAX_KEYS)) markers[rowKey] = row
    }
    const text = buildCompressionDelegationText({ cause, key, chainId: source.chainId, ticketId: source.ticketId, ref: source.ref, milestone: source.milestone === true, mode: injectionMode })
    return { ok: true, changed: true, key, marker, markers, text, deduped: false }
  } catch {
    return { ok: false, changed: false, key: '', marker: null, markers: {}, text: '', deduped: false }
  }
}

/**
 * 早期版本 R5：`compressionDelegations` markers **TTL + cap prune**（纯函数）。
 *
 * 背景（实测）：live state 125 条/88 条无 TTL、无 prune 入口；既有 cap 200 只在**新增 marker 时**
 * 淘汰最旧（`planCompressionDelegation`），旧 markers 永不消失（早期版本归档后仍 52KB）。本函数提供
 * **幂等 prune 入口**（调用方=里程碑/稳定窗口维护路径；旧四触发点接线已按拆除，
 * ⛔ 不新增定时器/触发器）：
 *  - **TTL**：`requestedAt` 早于 `now - ttlMs` ⇒ 剪除；**但待补投行保留**（`deferred===true` 且
 *    `injectedAt` 空，或 `flushing===true`）——它们仍可能被 flush 注入，剪掉=丢事实（cap 兜底）；
 *  - **cap**：TTL 后仍超 `maxKeys` ⇒ 先淘汰最旧**已结算**行，再淘汰最旧待补投行（保证有界）；
 *  - 时间戳非法 ⇒ 不按 TTL 剪（不可判定不动；cap 仍生效）；返回 before/after 计数与字节估算、
 * 被剪 key 列表（审计用；列表截断见 `COMPRESSION_DELEGATION_PRUNED_LIST_MAX`）。
 * ⛔ 不改入参 state（返回新 markers 映射，由调用方写回）。
 *
 * @param {object} state workspace state 文档
 * @param {{now?:string, ttlMs?:number, maxKeys?:number}} [options]
 * @returns {{ok:boolean, changed:boolean, markers:object, prunedKeys:string[], keptKeys:string[],
 *   beforeCount:number, afterCount:number, bytesBefore:number, bytesAfter:number,
 *   ttlMs:number, maxKeys:number, pendingKept:number}}
 */
export function pruneCompressionDelegations(state, options = {}) {
  try {
    const opts = isObject(options) ? options : {}
    const doc = isObject(state) ? state : {}
    const prior = isObject(doc[COMPRESSION_DELEGATIONS_STATE_KEY]) ? doc[COMPRESSION_DELEGATIONS_STATE_KEY] : {}
    const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : COMPRESSION_DELEGATION_TTL_MS
    const maxKeys = Number.isInteger(opts.maxKeys) && opts.maxKeys > 0 ? opts.maxKeys : COMPRESSION_DELEGATION_MAX_KEYS
    const nowMs = Date.parse(textOf(opts.now) || new Date().toISOString())
    const beforeCount = Object.keys(prior).length
    const bytesBefore = byteLengthOfJson(prior)
    const pendingKeptOf = (row) => isObject(row)
      && ((row.deferred === true && (textOf(row.injectedAt) === '')) || row.flushing === true)
    // ① TTL：老且已结算 ⇒ 剪；不可判定时间 ⇒ 保留（不猜）。
    const afterTtl = {}
    let pendingKept = 0
    for (const [key, row] of Object.entries(prior)) {
      const pending = pendingKeptOf(row)
      const requestedMs = Date.parse(textOf(row?.requestedAt))
      const expired = pending !== true && Number.isFinite(nowMs) && Number.isFinite(requestedMs) && (nowMs - requestedMs > ttlMs)
      if (expired === true) continue
      afterTtl[key] = row
      if (pending === true) pendingKept += 1
    }
    // ② cap：TTL 后仍超上限 ⇒ 先淘汰最旧已结算，再淘汰最旧待补投（有界兜底）。
    let kept = afterTtl
    const keys = Object.keys(afterTtl)
    if (keys.length > maxKeys) {
      const sorted = keys
        .map((key) => ({ key, row: afterTtl[key], pending: pendingKeptOf(afterTtl[key]) }))
        .sort((a, b) => {
          // 先剪已结算（pending=false 排前），同组按 requestedAt 升序（缺时间戳排最前）。
          if (a.pending !== b.pending) return a.pending ? 1 : -1
          const at = textOf(a.row?.requestedAt)
          const bt = textOf(b.row?.requestedAt)
          if (at === bt) return a.key.localeCompare(b.key)
          return at < bt ? -1 : 1
        })
      const keepSet = new Set(sorted.slice(sorted.length - maxKeys).map((row) => row.key))
      kept = {}
      pendingKept = 0
      for (const [key, row] of Object.entries(afterTtl)) {
        if (!keepSet.has(key)) continue
        kept[key] = row
        if (pendingKeptOf(row)) pendingKept += 1
      }
    }
    const prunedKeys = Object.keys(prior).filter((key) => !Object.prototype.hasOwnProperty.call(kept, key))
    const changed = prunedKeys.length > 0
    return {
      ok: true,
      changed,
      markers: changed ? kept : prior,
      prunedKeys,
      keptKeys: Object.keys(kept),
      beforeCount,
      afterCount: Object.keys(kept).length,
      bytesBefore,
      bytesAfter: changed ? byteLengthOfJson(kept) : bytesBefore,
      ttlMs,
      maxKeys,
      pendingKept,
    }
  } catch {
    return {
      ok: false, changed: false, markers: {}, prunedKeys: [], keptKeys: [], beforeCount: 0, afterCount: 0,
      bytesBefore: 0, bytesAfter: 0, ttlMs: COMPRESSION_DELEGATION_TTL_MS, maxKeys: COMPRESSION_DELEGATION_MAX_KEYS, pendingKept: 0,
    }
  }
}

/** 纯 JS 字节估算（JSON UTF-8；无 Buffer 环境也不抛）。 */
function byteLengthOfJson(value) {
  try {
    const text = JSON.stringify(value) ?? ''
    if (typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function') return Buffer.byteLength(text, 'utf8')
    return text.length
  } catch {
    return 0
  }
}

/**
 * 账本记录用片段（写进 boundary/managerMemory/cleanup.compression 的 `delegatedTo` 事实）。
 * @param {{key?:string, cause?:string, at?:string}} [input]
 * @returns {{delegatedTo:'lead', delegationKey:string, delegatedAt:string, confirmed:false, result:'delegated', reason:string}}
 */
export function compressionDelegationRecordOf(input = {}) {
  const source = isObject(input) ? input : {}
  const key = textOf(source.key) || compressionDelegationKeyOf(source)
  const at = textOf(source.at) || new Date().toISOString()
  return {
    delegatedTo: 'lead',
    delegationKey: key,
    delegatedAt: at,
    confirmed: false,
    // 兼容旧口径：delegated=已转派（≠ 成功）；mode 如实标 m5-force|checkpoint。⛔ 不写假成功。
    result: 'delegated',
    mode: source.mode === 'm5-force' ? 'm5-force' : 'checkpoint',
    // attempt2：queued=true 只表示「M5 force 请求已排队且 lead 已注入提示」，消费结果在
    // state.compressionForce / state.compressionEngine.lastForce（⛔ 不把 queued 当 done）。
    ...(source.queued === true ? { queued: true, ...(textOf(source.m5ForceKey).trim() !== '' ? { m5ForceKey: textOf(source.m5ForceKey).trim() } : {}) } : {}),
    reason: COMPRESSION_DELEGATION_REASON,
  }
}

/** 已转派数（state.compressionDelegations 条目数；只读）。 */
function compressionDelegationCountOf(state) {
  try {
    const map = isObject(state) && isObject(state[COMPRESSION_DELEGATIONS_STATE_KEY]) ? state[COMPRESSION_DELEGATIONS_STATE_KEY] : {}
    return Object.keys(map).length
  } catch {
    return 0
  }
}

/** 取最近 N 条转派记录（按 requestedAt 倒序；只读）。 */
export function recentCompressionDelegationsOf(state, limit = 10) {
  const max = Number.isInteger(limit) && limit > 0 ? limit : 10
  try {
    const map = isObject(state) && isObject(state[COMPRESSION_DELEGATIONS_STATE_KEY]) ? state[COMPRESSION_DELEGATIONS_STATE_KEY] : {}
    return Object.values(map)
      .filter(isObject)
      .sort((a, b) => (textOf(a.requestedAt) < textOf(b.requestedAt) ? 1 : -1))
      .slice(0, max)
      .map((row) => ({
        key: textOf(row.key),
        cause: textOf(row.cause),
        chainId: textOf(row.chainId) || null,
        ticketId: textOf(row.ticketId) || null,
        requestedAt: textOf(row.requestedAt) || null,
        injectedAt: textOf(row.injectedAt) || null,
        injectedOk: row.injectedOk === true,
        injectedTo: textOf(row.injectedTo) || null,
        delegatedTo: 'lead',
      }))
  } catch {
    return []
  }
}

/**
 * 压缩计数口径（D2 面板/工具显示「根会话：成功 N／子会话：待 lead 代压缩 M」）。
 *
 * - N = `state.compressionCounters.success`（**根会话成功**；子会话结构上不可能成功）；
 * 兼容旧 state：旧 counters 只有 success/failure/consecutiveFailures。
 * - M = `unsupportedSubagent`（工具侧子会话失败分类计数） + `state.compressionDelegations` 条目数
 *   （宿主触发点已注入 lead 的代压缩请求）。两者都是"待 lead 代压缩"，合并展示但分别保留原始计数。
 * - `failure/consecutiveFailures` 只统计**真实压缩失败**（D2：SessionStore 结构限制不计入）。
 *
 * @param {object} state
 * @returns {{rootSuccess:number, subagentDelegated:number, unsupportedSubagent:number, delegationCount:number,
 *   failure:number, consecutiveFailures:number, lastSuccessAt:string|null, lastFailureAt:string|null,
 *   lastUnsupportedAt:string|null, summary:string}}
 */
export function compressionCountersSummaryOf(state) {
  const doc = isObject(state) ? state : {}
  const counters = isObject(doc.compressionCounters) ? doc.compressionCounters : {}
  const num = (value) => (Number.isFinite(value) && value >= 0 ? value : 0)
  const rootSuccess = num(counters.success)
  const unsupportedSubagent = num(counters.unsupportedSubagent)
  const delegationCount = compressionDelegationCountOf(doc)
  const subagentDelegated = unsupportedSubagent + delegationCount
  const failure = num(counters.failure)
  const consecutiveFailures = num(counters.consecutiveFailures)
  const lastSuccessAt = textOf(counters.lastSuccessAt) || null
  const lastFailureAt = textOf(counters.lastFailureAt) || null
  const lastUnsupportedAt = textOf(counters.lastUnsupportedAt) || null
  return {
    rootSuccess,
    subagentDelegated,
    unsupportedSubagent,
    delegationCount,
    failure,
    consecutiveFailures,
    lastSuccessAt,
    lastFailureAt,
    lastUnsupportedAt,
    summary: `根会话：成功 ${rootSuccess}／子会话：待秘书代压缩 ${subagentDelegated}`,
  }
}

/**
 * 看板只读视图（client 直接渲染 `summary` 一行；数字字段保留供重算/核对）。
 *
 * 早期版本 R4：新增 `milestoneSkip` —— 里程碑占比门跳过的**只读投影**
 * （来源=`.superagent/events.jsonl` 的 `milestone/skipped-below-ratio` 审计事件，由调用方只读预读后经
 * `extras.milestoneSkip` 传入；本函数仍纯 state 视图，⛔ 不写 state/不新写路径）。无记录/不可读 ⇒ null
 * （⛔ 不伪造 0 条）。
 * @param {object} state
 * @param {{milestoneSkip?: {latest?:object|null}|null, breakdown?:object|null, sessionId?:string}} [extras]
 *   F11/R4：`breakdown` = 只读 CONTEXT BREAKDOWN 投影（`host/context-breakdown.js` 单点实现；缺失 ⇒ null，
 *   ⛔ 不伪造；面板路径不读会话日志）。
 *   dev98 T2（D3）：`sessionId` = 本视图绑定的**面板会话**（只增归属字段；`extras.sessionId` 优先，
 *   回退 `extras.breakdown.sessionId`；空/非串 ⇒ null，⛔ 不伪造）。
 * @returns {{summary:string, rootSuccess:number, subagentDelegated:number, unsupportedSubagent:number,
 *   delegationCount:number, failure:number, consecutiveFailures:number, lastSuccessAt:string|null,
 *   lastFailureAt:string|null, milestoneSkip:object|null, breakdown:object|null, sessionId:string|null,
 *   note:string}|null}
 */
export function compressionViewOf(state, extras = {}) {
  try {
    const summary = compressionCountersSummaryOf(state)
    // 里程碑跳过只读投影（白名单字段 + 同源一行文案；kind 不符/缺字段 ⇒ null，不伪造）。
    let milestoneSkip = null
    try {
      const source = isObject(extras) && isObject(extras.milestoneSkip) ? extras.milestoneSkip : null
      const row = source === null ? null : milestoneSkipRowOf(source.latest)
      const line = row === null ? null : milestoneSkipSummaryOf(row)
      if (row !== null && line !== null) milestoneSkip = { ...row, summary: line }
    } catch {
      milestoneSkip = null
    }
    let breakdown = null
    try {
      breakdown = isObject(extras) && isObject(extras.breakdown) ? extras.breakdown : null
    } catch {
      breakdown = null
    }
    // dev98 T2（D3）：会话归属（只增字段；面板 breakdown 行/decision 行的「→ 会话」来源）。
    let sessionId = null
    try {
      const direct = isObject(extras) ? extras.sessionId : undefined
      const fromBreakdown = breakdown !== null ? breakdown.sessionId : undefined
      const candidate = textOf(direct) || textOf(fromBreakdown)
      sessionId = candidate === '' ? null : candidate
    } catch {
      sessionId = null
    }
    return {
      summary: summary.summary,
      rootSuccess: summary.rootSuccess,
      subagentDelegated: summary.subagentDelegated,
      unsupportedSubagent: summary.unsupportedSubagent,
      delegationCount: summary.delegationCount,
      failure: summary.failure,
      consecutiveFailures: summary.consecutiveFailures,
      lastSuccessAt: summary.lastSuccessAt,
      lastFailureAt: summary.lastFailureAt,
      milestoneSkip,
      // F11/R4：只读 CONTEXT BREAKDOWN（字段只增；缺失 ⇒ null，不伪造）。
      breakdown,
      // dev98 T2：本视图绑定会话（只增；无 ⇒ null，旧服务端/旧快照缺字段 ⇒ client 不渲染）。
      sessionId,
      note: '根会话成功=counters.success；子会话待秘书代压缩=unsupportedSubagent 计数 + 已注入秘书的代压缩请求数（delegatedTo:lead）；failure/consecutiveFailures 只计真实失败（SessionStore 结构限制不计入）。milestoneSkip=里程碑占比门跳过的只读投影（events.jsonl 尾 1MB 内最新 `milestone/skipped-below-ratio` 审计；无记录/不可读 ⇒ null）。breakdown=只读 CONTEXT BREAKDOWN（tool/text/summaries token/占比 + 压缩块账本 + 最近决策行；面板路径只用 state 锚点/宿主节点，不读会话日志；不可得 ⇒ available:false，不伪造）。dev98 T2：sessionId=本视图绑定面板会话（extras.sessionId 优先，回退 breakdown.sessionId；无 ⇒ null，不伪造）。',
    }
  } catch {
    return null
  }
}