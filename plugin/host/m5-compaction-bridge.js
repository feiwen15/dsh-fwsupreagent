/**
 * m5-compaction-bridge.js — M5 里程碑强制压缩的 host↔realm 桥（早期版本/R2 B）。
 *
 * 架构事实（M0/W2 已核实）：`compaction` 在 preset 的 isolate 域里，host 平面拿不到
 * `ctx.compaction`（`docs/M5-engine.md §8.1`）⇒ 四个触发点（链边界 accept / 总管记忆 /
 * cleanup / 里程碑·收口，file:line 见 R2 环报告）**不能直接调用** preset realm 引擎。
 *
 * 桥的口径（失败如实、不阻塞链、幂等键沿用 compressionDelegations）：
 *  ① host 触发点 `requestM5Force()`：若 `state.compressionEngine.engineKind==='m5'`（realm 引擎已挂载），
 * 把强制请求按幂等键写进 `state.compressionForce`（cap 20；同一键不重复）→ 返回 `queued:true`；
 * 引擎未挂载/写失败 ⇒ `queued:false`（调用方回退现有 checkpoint 注入路径，⛔ 不造假成功）。
 *  ② realm 侧 `superagent_compress`（compress-tool.js）执行时消费队列 → 调 `engine.forceLocalCut`
 *    （本地机械切，不调 LLM）→ 结果写回队列 `status=done|fallback`（`result=done|fallback`）。
 *  ③ 状态：`state.compressionEngine` 由引擎写 cuts/savedTokens/rewrites/fallbacks/lastForce；
 *     host 工具只读展示，不从 probe 伪造。
 * 零 `@deepseek-ai/*` import；纯逻辑 + state IO（测试注入 deps）。
 */
import { ENGINE_STATUS_STATE_KEY, M5_KIND, STOCK_KIND, readEngineStatus, resolveEngineSwitch } from './m5-compaction-engine.js'
// 早期版本 R3 D1：注入文案/排队判定按**当前**状态（settings 主源 + state 挂载证据），
// 早期版本 R2-A2：四 cause 常量单点来源 = compression-delegation.js（本文件旧名保留为别名）。
import { COMPRESSION_DELEGATION_CAUSES } from './compression-delegation.js'
// 早期版本 R5-L：会话→workspace 根解析收口到 host/workspace-root.js。
import { resolveWorkspaceRoot } from './workspace-root.js'

export { ENGINE_STATUS_STATE_KEY }
/** force 队列状态键（host 写 → realm 消费）。 */
export const FORCE_QUEUE_STATE_KEY = 'compressionForce'
/** 队列上限（超出淘汰最旧；只承载未决请求）。 */
export const M5_FORCE_QUEUE_MAX = 20
/** 引擎状态 cuts 明细上限。 */
export const M5_STATUS_MAX_CUTS = 20
/** 触发点 cause（早期版本 R2-A2：单一来源 = compression-delegation.js；旧名保留为别名）。 */
export const M5_FORCE_CAUSES = COMPRESSION_DELEGATION_CAUSES
/** 强制模式标记。 */
const M5_FORCE_MODE = 'm5-force'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const errorText = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 从 live agent 推 workspace（与 compress-tool 同口径；永不抛）。
 *
 * 早期版本 R5-L：本函数旧实现是 header-first 复制对（R2-12 的 B 侧）；
 * 现收口到 `host/workspace-root.js#resolveWorkspaceRoot`（service.get(session) → header →
 * defaultDirectory；无候选 ⇒ fail-closed ''）。本函数保留旧名/签名供 compress-tool 等调用。
 */
export function workspaceOf(agent, ctx) {
  return resolveWorkspaceRoot({ agent, ctx })
}

/** 引擎是否已以 M5 形态挂载（state 证据；不猜）。 */
export function isM5Mounted(state) {
  try {
    const raw = isObject(state) && isObject(state[ENGINE_STATUS_STATE_KEY]) ? state[ENGINE_STATUS_STATE_KEY] : null
    return raw !== null && raw.engineKind === 'm5' && raw.present === true
  } catch { return false }
}

/**
 * 读 M5 引擎状态（只读；缺省 null）。
 * 早期版本 R2-A2：读视图归一到 engine `readEngineStatus`（单一实现，本文件只透传）——
 * 输出补齐 reason/attachedAt/officialFallbacks，`present` 归一到 `engineKind==='m5'`（原 `raw.present===true`），
 * 并保留历史 bridge 契约的 `updatedAt`（engine 视图不含该字段，按 raw 读回，不得丢）。
 */
export function readM5EngineStatus(state) {
  const status = readEngineStatus(state)
  if (status === null) return null
  const raw = isObject(state) && isObject(state[ENGINE_STATUS_STATE_KEY]) ? state[ENGINE_STATUS_STATE_KEY] : null
  return { ...status, updatedAt: textOf(raw?.updatedAt) || null }
}

/** 队列里的 pending 请求（按 requestedAt 升序；只读）。 */
export function pendingForceEntriesOf(state, { workspace = '', max = 3 } = {}) {
  try {
    const queue = isObject(state) && isObject(state[FORCE_QUEUE_STATE_KEY]) ? state[FORCE_QUEUE_STATE_KEY] : {}
    return Object.values(queue)
      .filter((row) => isObject(row) && row.status === 'pending' && (workspace === '' || row.workspace === workspace))
      .sort((a, b) => (textOf(a.requestedAt) < textOf(b.requestedAt) ? -1 : 1))
      .slice(0, Number.isInteger(max) && max > 0 ? max : 3)
  } catch { return [] }
}

/**
 * 早期版本 R3 D1：stale force 请求口径（切回 stock / 超 TTL ⇒ 不得消费）。
 *
 * 背景：force 请求 = host 触发点写给 realm 侧 `superagent_compress` 消费的一次性排队项；若引擎切回
 * stock（`compressEngine=stock`）或请求排队过久（lead 早已换窗口），消费它会执行过期的强制压缩意图。
 * 处置：**标 stale、不消费**（status/result 改 `stale`，保留 requestedAt/原始字段；不删行、不改顶层结构）。
 */
const M5_FORCE_STALE_STATUS = 'stale'
/** force 请求 TTL（毫秒）：超过即视为过期（只标 stale 不消费；链路早已推进到别的窗口）。 */
export const M5_FORCE_REQUEST_TTL_MS = 6 * 60 * 60 * 1000

/**
 * 计算应标 stale 的 pending 键（纯函数；只读不改 state）。
 * 判据：① 当前 engineKind=stock ⇒ 全部 pending 过期（切回 stock 后不得消费，见 D1 修法）；
 * ② `now - requestedAt > maxAgeMs` ⇒ 过期；requestedAt 非法 ⇒ 引擎非 stock 时保守不动（不可判定）。
 * @param {object} state workspace state 文档
 * @param {{now?:string, maxAgeMs?:number, engineKind?:string}} [options]
 * @returns {string[]}
 */
export function staleForceKeysOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const queue = isObject(state) && isObject(state[FORCE_QUEUE_STATE_KEY]) ? state[FORCE_QUEUE_STATE_KEY] : {}
  const engineKind = textOf(opts.engineKind)
  const maxAgeMs = Number.isFinite(opts.maxAgeMs) && opts.maxAgeMs > 0 ? opts.maxAgeMs : M5_FORCE_REQUEST_TTL_MS
  const nowMs = Date.parse(textOf(opts.now) || new Date().toISOString())
  const out = []
  for (const [key, row] of Object.entries(queue)) {
    if (!isObject(row) || row.status !== 'pending') continue
    if (engineKind === STOCK_KIND) { out.push(key); continue }
    const atMs = Date.parse(textOf(row.requestedAt))
    if (!Number.isFinite(atMs) || !Number.isFinite(nowMs)) continue
    if (nowMs - atMs > maxAgeMs) out.push(key)
  }
  return out
}

/** stale 行 patch（如实标注原因；不伪造 done/fallback）。 */
function staleForcePatchOf(row, { at = new Date().toISOString(), reason = 'request-ttl' } = {}) {
  const source = isObject(row) ? row : {}
  return {
    ...source,
    status: M5_FORCE_STALE_STATUS,
    result: M5_FORCE_STALE_STATUS,
    mode: M5_FORCE_MODE,
    staleReason: textOf(reason) || 'request-ttl',
    resolvedAt: at,
  }
}

/**
 * 早期版本 R5：`state.compressionForce` **残余观测口径**（纯函数，只读）。
 *
 * 背景：实测 state.compressionForce 20 条全 pending、最旧 ~6h（早期版本 R3-D1 已实现「超 TTL/切 stock
 * ⇒ 标 stale 不消费」，本条**不重复实现清理**，只补**观测/计数**：`superagent_compression_status`
 * 之前只暴露 `engine.m5.lastForce`，看不到 force 队列按 status 的计数与最旧 pending 年龄）。
 *
 * 口径：按 `status` 计数（pending/stale/done/fallback/其它=unknown）、最旧 **pending** 的
 * requestedAt/age、最近已结算（done|fallback|stale）时间；无队列 ⇒ total=0、oldestPending=null
 * （⛔ 不伪造 0 条为"健康"，note 里说明读不到与空队列的区别）。永不抛。
 *
 * @param {object} state workspace state 文档
 * @param {{now?:string|number, max?:number}} [options]
 * @returns {{total:number, byStatus:object, pending:number, oldestPending:object|null,
 *   recentPending:object[], lastResolvedAt:string|null, ttlMs:number, forcedSweepImplemented:boolean, note:string}}
 */
export function forceQueueObservabilityOf(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const max = Number.isInteger(opts.max) && opts.max > 0 ? opts.max : 5
  const queue = isObject(state) && isObject(state[FORCE_QUEUE_STATE_KEY]) ? state[FORCE_QUEUE_STATE_KEY] : {}
  const nowMs = typeof opts.now === 'number' && Number.isFinite(opts.now)
    ? opts.now
    : Date.parse(textOf(opts.now) || new Date().toISOString())
  const byStatus = { pending: 0, stale: 0, done: 0, fallback: 0, unknown: 0 }
  const pendingRows = []
  let lastResolvedAt = null
  for (const [key, row] of Object.entries(queue)) {
    if (!isObject(row)) { byStatus.unknown += 1; continue }
    const status = textOf(row.status)
    if (status === 'pending') {
      byStatus.pending += 1
      const requestedMs = Date.parse(textOf(row.requestedAt))
      pendingRows.push({
        key,
        requestedAt: textOf(row.requestedAt) || null,
        requestedMs: Number.isFinite(requestedMs) ? requestedMs : null,
        cause: textOf(row.cause) || null,
        chainId: textOf(row.chainId) || null,
        ticketId: textOf(row.ticketId) || null,
      })
      continue
    }
    if (status === 'stale') byStatus.stale += 1
    else if (status === 'done') byStatus.done += 1
    else if (status === 'fallback') byStatus.fallback += 1
    else byStatus.unknown += 1
    const resolvedAt = textOf(row.resolvedAt)
    if (resolvedAt !== '' && (lastResolvedAt === null || resolvedAt > lastResolvedAt)) lastResolvedAt = resolvedAt
  }
  pendingRows.sort((a, b) => {
    if (a.requestedMs === null && b.requestedMs === null) return a.key.localeCompare(b.key)
    if (a.requestedMs === null) return -1
    if (b.requestedMs === null) return 1
    return a.requestedMs - b.requestedMs
  })
  const oldest = pendingRows.length === 0 ? null : pendingRows[0]
  const ageMs = oldest !== null && oldest.requestedMs !== null && Number.isFinite(nowMs) ? Math.max(0, nowMs - oldest.requestedMs) : null
  return {
    total: Object.keys(queue).length,
    byStatus,
    pending: byStatus.pending,
    oldestPending: oldest === null
      ? null
      : {
        key: oldest.key,
        requestedAt: oldest.requestedAt,
        cause: oldest.cause,
        chainId: oldest.chainId,
        ticketId: oldest.ticketId,
        ageMs,
        ageMin: ageMs === null ? null : Math.floor(ageMs / 60000),
      },
    recentPending: pendingRows.slice(0, max).map((row) => ({
      key: row.key, requestedAt: row.requestedAt, cause: row.cause, chainId: row.chainId, ticketId: row.ticketId,
    })),
    lastResolvedAt,
    ttlMs: M5_FORCE_REQUEST_TTL_MS,
    forcedSweepImplemented: true,
    note: 'read-only：compressionForce 队列按 status 计数与最旧 pending 年龄；stale 清理由 dev75 R3-D1 sweepStaleForceRequests 负责（超 TTL 或切回 stock ⇒ 标 stale 不消费），本观测⛔ 不重复清理、不改队列。',
  }
}

/**
 * 清理 stale force 队列（host 触发点/注入前调用；幂等；永不抛）。
 * 只标 stale（不消费/不执行 forceLocalCut），字段兼容 `state.compressionForce`，不新增 state 顶层键。
 * @param {string} workspace
 * @param {{readState?:Function, withState?:Function, engineKind?:string, now?:Function|string, maxAgeMs?:number, trace?:Function}} [deps]
 * @returns {Promise<{ok:boolean, changed:boolean, staleKeys:string[]}>}
 */
export async function sweepStaleForceRequests(workspace, deps = {}) {
  const ws = textOf(workspace)
  const d = isObject(deps) ? deps : {}
  if (ws === '') return { ok: false, changed: false, staleKeys: [] }
  const readStateFn = typeof d.readState === 'function' ? d.readState : undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  if (readStateFn === undefined || withStateFn === undefined) return { ok: false, changed: false, staleKeys: [] }
  try {
    const state = await readStateFn(ws)
    const at = typeof d.now === 'function' ? d.now() : (textOf(d.now) || new Date().toISOString())
    const staleKeys = staleForceKeysOf(state, { now: at, maxAgeMs: d.maxAgeMs, engineKind: d.engineKind })
    if (staleKeys.length === 0) return { ok: true, changed: false, staleKeys: [] }
    const reason = textOf(d.engineKind) === STOCK_KIND ? 'engine-stock' : 'request-ttl'
    await withStateFn(ws, (doc) => {
      const queue = isObject(doc[FORCE_QUEUE_STATE_KEY]) ? doc[FORCE_QUEUE_STATE_KEY] : undefined
      if (!isObject(queue)) return false
      let changed = false
      for (const key of staleKeys) {
        if (isObject(queue[key]) && queue[key].status === 'pending') {
          queue[key] = staleForcePatchOf(queue[key], { at, reason })
          changed = true
        }
      }
      return changed
    })
    if (typeof d.trace === 'function') d.trace(`m5 force stale sweep: marked=${staleKeys.length} reason=${reason}`)
    return { ok: true, changed: true, staleKeys }
  } catch {
    return { ok: false, changed: false, staleKeys: [] }
  }
}

/**
 * 早期版本 M：**注入时当前状态** → 文案/排队判定计划（纯函数，只读）。
 * 单态（去开关后核心常开）：`compressEngine` m5 且已挂载 ⇒ `textMode='m5-force'`（里程碑>35% 即按链全切）；
 * stock/未挂载 ⇒ `checkpoint`（单态；本地机械切核心常开）。
 * @param {{settings?:object, state?:object, settingsKnown?:boolean, env?:object}} [input]
 * @returns {{engineKind:string, mounted:boolean, forceAvailable:boolean, textMode:string, source:string}}
 */
export function compressionInjectionPlanOf(input = {}) {
  const i = isObject(input) ? input : {}
  const settings = isObject(i.settings) ? i.settings : {}
  const state = isObject(i.state) ? i.state : {}
  const settingsKnown = i.settingsKnown === true
  const mounted = isM5Mounted(state)
  const engineKind = settingsKnown
    ? resolveEngineSwitch({ env: i.env, settings })
    : (mounted ? M5_KIND : STOCK_KIND)
  // 早期版本 M 追加2：里程碑压缩总开关已删除（并入 M5 常开；只剩 >35% 占比门槛）。
  const forceAvailable = engineKind === M5_KIND && mounted
  return {
    engineKind,
    mounted,
    forceAvailable,
    textMode: forceAvailable ? M5_FORCE_MODE : 'checkpoint',
    source: settingsKnown ? 'settings' : 'state-fallback',
  }
}

/** 强制结果 → 队列行 patch（done/fallback 如实，不造假成功）。 */
export function forceResultPatchOf(key, result, at = new Date().toISOString()) {
  const ok = isObject(result) && result.ok === true
  return {
    key: textOf(key),
    status: ok ? 'done' : 'fallback',
    result: ok ? 'done' : 'fallback',
    mode: M5_FORCE_MODE,
    resolvedAt: at,
    applied: ok && result.applied === true,
    ...(ok && Number.isFinite(result.savedTokens) ? { savedTokens: Math.max(0, Math.floor(result.savedTokens)) } : {}),
    ...(ok ? {} : { reason: textOf(result?.reason) || 'm5-force-failed' }),
  }
}

/**
 * host 触发点：写一条幂等强制请求（engine 未挂载 ⇒ 不写、返回 queued:false 由调用方回退）。
 * @param {string} workspace
 * @param {{cause?:string, key?:string, chainId?:string, ticketId?:string, ref?:string, now?:string}} input
 * @param {{readState?:Function, withState?:Function, trace?:Function}} [deps]
 * @returns {Promise<{queued:boolean, key:string, mode:string, reason:string}>}
 */
export async function requestM5Force(workspace, input = {}, deps = {}) {
  const ws = textOf(workspace)
  if (ws === '') return { queued: false, key: '', mode: '', reason: 'no-workspace' }
  const readState = typeof deps.readState === 'function' ? deps.readState : undefined
  const withState = typeof deps.withState === 'function' ? deps.withState : undefined
  if (readState === undefined || withState === undefined) return { queued: false, key: '', mode: '', reason: 'no-state-io' }
  try {
    const state = await readState(ws)
    if (!isM5Mounted(state)) return { queued: false, key: '', mode: '', reason: 'm5-not-mounted' }
    const source = isObject(input) ? input : {}
    const cause = M5_FORCE_CAUSES.includes(source.cause) ? source.cause : 'milestone'
    const chainId = textOf(source.chainId).trim() || '-'
    const subject = textOf(source.ticketId).trim() || textOf(source.ref).trim() || '-'
    const key = textOf(source.key).trim() || `${cause}:${chainId}:${subject}`
    const at = textOf(source.now) || new Date().toISOString()
    const queue = isObject(state[FORCE_QUEUE_STATE_KEY]) ? state[FORCE_QUEUE_STATE_KEY] : {}
    if (isObject(queue[key])) return { queued: true, key, mode: M5_FORCE_MODE, reason: 'deduped' }
    const entry = {
      key, cause, chainId, ticketId: textOf(source.ticketId) || null, ref: textOf(source.ref) || null,
      workspace: ws, status: 'pending', mode: M5_FORCE_MODE, requestedAt: at,
      requestedBy: 'host-trigger',
    }
    const next = { ...queue, [key]: entry }
    // cap：淘汰最旧（按 requestedAt），只保未决语义。
    const entries = Object.entries(next).sort((a, b) => (textOf(a[1]?.requestedAt) < textOf(b[1]?.requestedAt) ? -1 : 1))
    const capped = entries.length > M5_FORCE_QUEUE_MAX
      ? Object.fromEntries(entries.slice(entries.length - M5_FORCE_QUEUE_MAX))
      : next
    await withState(ws, (doc) => { doc[FORCE_QUEUE_STATE_KEY] = capped; return true })
    return { queued: true, key, mode: M5_FORCE_MODE, reason: '' }
  } catch (error) {
    if (typeof deps.trace === 'function') deps.trace(`m5 force request failed: ${errorText(error).slice(0, 160)}`)
    return { queued: false, key: '', mode: '', reason: 'request-failed' }
  }
}

/**
 * realm 侧（compress-tool 调用）：消费本会话待执行 force 请求 → `engine.forceLocalCut`。
 * 失败/无功能时返回结构化 `{ok:false, reason}`（调用方回退现有 compactNow 路径）。
 * @param {{engine:object, agent:object, workspace:string, state?:object, signal?:AbortSignal, commandId?:string,
 *   withState?:Function, now?:Function, trace?:Function}} input
 */
export async function consumeForceRequests(input = {}) {
  const i = isObject(input) ? input : {}
  const engine = i.engine
  if (engine === undefined || typeof engine.forceLocalCut !== 'function') return { ok: false, reason: 'no-force-entry', consumed: 0 }
  const workspace = textOf(i.workspace)
  const nowIso = typeof i.now === 'function' ? i.now() : new Date().toISOString()
  // 早期版本 R3 D1：过期 force 请求（切回 stock / 超 TTL）**不得消费** ⇒ 先标 stale 再过滤。
  const staleKeys = new Set(staleForceKeysOf(i.state, { now: nowIso, maxAgeMs: i.maxAgeMs }))
  const entries = pendingForceEntriesOf(i.state, { workspace }).filter((entry) => !staleKeys.has(entry.key))
  if (staleKeys.size > 0 && typeof i.withState === 'function' && workspace !== '') {
    try {
      await i.withState(workspace, (doc) => {
        const queue = isObject(doc[FORCE_QUEUE_STATE_KEY]) ? doc[FORCE_QUEUE_STATE_KEY] : undefined
        if (!isObject(queue)) return false
        let changed = false
        for (const key of staleKeys) {
          if (isObject(queue[key]) && queue[key].status === 'pending') {
            queue[key] = staleForcePatchOf(queue[key], { at: nowIso })
            changed = true
          }
        }
        return changed
      })
    } catch { /* fail-soft：标 stale 失败不阻断正常消费 */ }
  }
  if (entries.length === 0) return { ok: false, reason: 'no-pending-force', consumed: 0, stale: staleKeys.size }
  const results = []
  for (const entry of entries) {
    let result
    try {
      result = await engine.forceLocalCut({ ...i.agent, session: i.agent?.session }, { reason: entry.cause, key: entry.key, signal: i.signal, commandId: i.commandId })
    } catch (error) {
      result = { ok: false, applied: false, reason: `force-threw:${errorText(error).slice(0, 120)}` }
    }
    results.push({ entry, result })
    if (typeof i.withState === 'function' && workspace !== '') {
      try {
        const at = typeof i.now === 'function' ? i.now() : new Date().toISOString()
        await i.withState(workspace, (doc) => {
          const queue = isObject(doc[FORCE_QUEUE_STATE_KEY]) ? doc[FORCE_QUEUE_STATE_KEY] : {}
          if (isObject(queue[entry.key])) queue[entry.key] = { ...queue[entry.key], ...forceResultPatchOf(entry.key, result, at) }
          doc[FORCE_QUEUE_STATE_KEY] = queue
          doc[ENGINE_STATUS_STATE_KEY] = {
            ...(isObject(doc[ENGINE_STATUS_STATE_KEY]) ? doc[ENGINE_STATUS_STATE_KEY] : {}),
            engineKind: 'm5', present: true, updatedAt: at,
            ...(result?.ok === true
              ? { lastForce: { at, mode: M5_FORCE_MODE, result: 'done', key: entry.key, savedTokens: Number.isFinite(result.savedTokens) ? result.savedTokens : 0 } }
              : { lastForce: { at, mode: M5_FORCE_MODE, result: 'fallback', key: entry.key, reason: textOf(result?.reason).slice(0, 120) } }),
          }
          return true
        })
      } catch { /* fail-soft */ }
    }
  }
  const ok = results.some((row) => row.result?.ok === true)
  return { ok, consumed: results.length, results, mode: M5_FORCE_MODE, stale: staleKeys.size, ...(ok ? {} : { reason: results[0]?.result?.reason ?? 'force-fallback' }) }
}