/**
 * m5-compaction-provider.js — P4 策略②：**自 provide compaction provider**（继承 stock 引擎）。
 *
 * 背景/根因（真机证据 `_tmp/m5-compaction.log:1258-1261`；`早期证据目录` Q20）：
 *  - 旧 M5 是「探测宿主 stock 引擎实例 → 给它打 own-property 包装（compactIfNeeded/compactNow/
 *    summarize）」的薄壳；装 早期版本后真机 `m5 attach aborted (engine not writable): method
 *    compactIfNeeded not writable` ⇒ 包装原子失败 ⇒ fail-closed 回退 stock ⇒ 里程碑 cut 无落点
 *    （`attachedAt=null`）。根因是「包装别人的只读实例」，不是缺插件/缺引擎。
 *  - 修法（按按用户要求）：**不再包装**，改由本模块在 preset
 * 的 compaction 隔离组里**自己 provide `ctx.compaction`**——导出 cordis 插件（Entry），其构造时
 * 实例化**继承 `@deepseek-ai/dsh-compaction-basic#BasicCompactionEngine` 的自有引擎**
 *    （基类经 `adapter.js#loadCompactionBasic` 动态 import 面取得，⛔ 零静态 `@deepseek-ai/*` import）。
 * 同 realm 单 provider：组合配置里 stock `compaction-basic` 行由本 provider 行**替换**（不是并存）。
 *
 * 行为（⛔ 不重写行为层：直接复用 `host/m5-compaction-behavior.js#createBehaviors`）：
 *  - `compactIfNeeded`：默认**委派 stock**（hook 内 `officialFallback` → 基类原实现）：DSH 自带
 *    ≈80% 阈值自动压缩路径**原样保留**；非里程碑/无链/无归属 ⇒ 全部走该 stock 路径；
 *  - `compactNow`：同「M5 优先入口在显式 force，默认 stock 兜底」——委派基类原实现（官方 LLM 摘要），
 * 与 U 环已审行为层语义一致（⛔ 本环不改行为层）；
 *  - `summarize`：M5 机械切事务内返回锚点卡（M5 优先）；`officialDepth>0`（stock 自动/官方摘要）
 * 委派基类 `summarize`（stock 兜底，官方 LLM 摘要保留）；
 *  - `forceLocalCut`（compress-tool `superagent_compress` 消费）：**链终态里程碑**先跑 M5 机械全切
 *    （行为层 milestoneChainCutOf；唯一压缩触发点 / 按链 provenance fail-closed 等控制面不变），
 * 切后**仍超预算**再走 stock 官方压缩补刀（`behaviors.compactIfNeeded('pressure')`，由 stock 自己的
 * 阈值门决定做不做；失败 fail-soft 不吞主结果）；
 *  - M5 自身 fail-closed ⇒ **stock 等价**：wiring 未就绪/行为层抛错（且错误非源自 stock）⇒ 直接调基类
 * 原实现（不抛不阻断）；错误源自 stock（`originals` 已调用）⇒ 原样抛出（stock 语义等价，不重试）。
 *
 * 可观测（沿用 `state.compressionEngine` 语义，⛔ 不改消费方）：
 *  - 复用 `m5-compaction-engine.js` 纯函数（`engineStatusFieldsOf`/`engineStatusAfterRecord`/
 *    `readEngineStatus`/`chainCutFactsFromState`/`installAttachGenerationGuard` 等）；
 *  - **`attachedAt` 由 provider 初始化成功时写**（非包装）：provider 构造成功 + 首次拿到 agent 会话时
 *    （realm 挂载时工作区不可知——重启后 `workingDirectory.defaultDirectory` 会先指向 profile 目录，
 * 见 `workspace-root.js` 头注；故延到首个 agent 感知调用写，仍由 provider 自己写、非包装器写）。
 *    **F3**：引擎实例按 preset realm 共享 ⇒ 写点按**调用 agent 自身工作区**隔离、
 * 每个工作区各写一次（`workspaceKeyOf` 归一；⛔ 单槽/跨会话缓存；见 createAttachedWriter）。
 *  - record/audit/chainCutFacts 一律**逐调用**用该 agent 的会话工作区（`resolveWorkspaceRoot({agent,ctx})`，
 * 不缓存）；record/audit 写本工作区；`updatedAt` 随写。
 *
 * 降级/热安全：
 *  - 基类不可用（adapter 动态 import 失败）⇒ Entry 构造返回 undefined ⇒ **provider 不注册**（组合可起来，
 *    preset 不崩）；基类可用但引擎构造失败 ⇒ 同上（fail-closed；⛔ 不抛断组合）；
 *  - wiring 初始化失败 ⇒ 引擎仍注册但逐调用纯 stock（fail-closed）；
 *  - apply→dispose→apply：Service 服务注册/flavor ctx.effect 监听/ctx.on 均由 cordis fiber 自动回收；
 * 本模块另用 `installAttachGenerationGuard` 保证「异步 wiring 完成前已卸载」不写状态、不残留 wiring。
 *
 * 零静态 `@deepseek-ai/*` import（基类仅经 `../adapter.js` 动态 load；本模块只 import 本地 host 模块）。
 */

import { loadSession, serviceOf } from '../adapter.js'
import { archiveFileOf, archiveSettingsOf } from './archive-store.js'
// 早期版本-F4-2：每轮标注只读索引（F4-1 纯函数）+ 映射表链解析单一来源。
import { buildRoundAnnotationIndex } from './context-attribution.js'
import { loadContextMapping } from './context-export.js'
// X3②（R2）：node 实时标注行（纯函数、零 IO；账本空/标记失效时由 surface+provenance 实时判定切轮）。
import { nodeRoundAnnotationsOf } from './node-live-rounds.js'
import { createBehaviors } from './m5-compaction-behavior.js'
import {
  ENGINE_STATUS_STATE_KEY,
  chainCutFactsFromState,
  classChainOf,
  engineStatusAfterRecord,
  engineStatusFieldsOf,
  installAttachGenerationGuard,
  resolveEngineSwitch,
  traceTo,
  writeEngineStatus,
} from './m5-compaction-engine.js'
import { readWorkspaceSettings } from './runtime-config.js'
import { appendEvent, readState, withState } from './storage.js'
import { resolveWorkspaceRoot, workspaceKeyOf } from './workspace-root.js'

/** provider 插件显示名（cordis log/诊断用）。 */
export const PROVIDER_ENTRY_NAME = 'superagent-compaction-provider'
/** provider 引擎实例上的内部状态键（own-property，non-enumerable；dispose 幂等判定用）。 */
export const PROVIDER_ENGINE_MARK = '__superagentProviderState'
/** 基类需具备的 stock 方法（与旧包装器方法集相同；继承获取，不包装）。 */
export const STOCK_METHODS = Object.freeze(['compactIfNeeded', 'compactNow', 'compactRegion', 'summarize'])
/** 各方法在调用参数里的 agent 下标（compactIfNeeded/compactNow=0；summarize(input, agent)=1）。 */
const AGENT_ARG_INDEX = Object.freeze({ compactIfNeeded: 0, compactNow: 0, summarize: 1 })
/** 里程碑触发 reason（唯一在 M5 机械全切后做 stock 官方补刀的触发；与 compress-tool 同字面量）。 */
const MILESTONE_REASON = 'milestone-chain-cut'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const errorText = (error) => (error instanceof Error ? error.message : String(error))
const numOr = (value, fallback = 0) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback)

/**
 * 从 adapter 动态 import 结果里取 `BasicCompactionEngine` 基类（纯函数，永不抛）。
 * @param {unknown} moduleNamespace `await loadCompactionBasic()` 结果
 * @returns {Function|undefined}
 */
export function baseEngineClassOf(moduleNamespace) {
  try {
    const Base = moduleNamespace?.BasicCompactionEngine ?? moduleNamespace?.default
    return typeof Base === 'function' ? Base : undefined
  } catch {
    return undefined
  }
}

/**
 * 取基类 stock 方法实现（`this` = provider 引擎实例）并做**调用计数包装**：
 * 行为层/host 通过 `host.originals[name].call(host.engine, ...)` 调用；计数用于区分
 * 「M5 自身出错」与「stock 自身出错」——后者原样抛出（stock 等价），前者回退 stock（fail-closed）。
 * @param {Function|undefined} Base 基类
 * @param {object} engine provider 引擎实例
 * @returns {{originals: object, counters: {calls: number}}}
 */
export function createStockOriginalsOf(Base, engine) {
  const counters = { calls: 0 }
  const originals = {}
  const proto = Base?.prototype
  for (const name of STOCK_METHODS) {
    const fn = typeof proto?.[name] === 'function' ? proto[name] : undefined
    if (fn === undefined) continue
    originals[name] = function stockOriginal(...args) {
      counters.calls += 1
      return fn.apply(engine, args)
    }
  }
  return { originals, counters }
}

/**
 * 构造行为层 host 形状（与旧 `attachM5Host` 的 host 契约一致：`{engine, originals, officialDepth,
 * behaviors, config}`；`config` 故意留空 ⇒ 行为层用 DEFAULT_M5_BEHAVIOR_OPTS，不把引擎 config 当行为参数）。
 * @param {object} engine provider 引擎实例（自有实例，可写）
 * @param {{Base?:Function, behaviors?:object}} [options]
 * @returns {object}
 */
export function createProviderHost(engine, options = {}) {
  const { originals, counters } = createStockOriginalsOf(options.Base, engine)
  return {
    engine,
    originals,
    counters,
    officialDepth: 0,
    behaviors: isObject(options.behaviors) ? options.behaviors : null,
    config: undefined,
  }
}

/**
 * attachedAt 写点（provider 初始化成功后的首个 agent 感知调用；纯依赖注入、可单测）。
 *
 * **F3 修复（环1）**：provider 引擎实例按 preset realm 共享（DSH
 * `dsh-agent-preset-registry#activate` 每个 preset 定义只 mount 一个 generation，所有同 preset 会话
 * bind/join 同一实例，见 `早期证据目录` §3）⇒ 旧实现「本实例只写一次 attachedAt」
 * 会把唯一槽位写死给**首个调用者所在工作区**，其它工作区在该实例生命周期内永远轮不到写（真机
 * `_tmp/m5-compaction.log:1436` 写 `E\ws`、本工作区停在旧时间戳直到实例重建）。
 * 现改为**按工作区（workspaceKeyOf 归一）各写一次**：每次调用用 agent 自身 workspace，不跨会话/跨工作区
 * 缓存，⛔ 无单槽；写失败 ⇒ 该工作区后续调用可重试（fail-soft，永不抛）。
 * `attachedAt` getter 保留兼容（=最近一次成功写入的 attachedAt）。
 *
 * @param {{workspaceOfAgent?:Function, settingsOf?:Function, writeStatus?:Function,
 *   isDisposed?:Function, trace?:Function, env?:object, now?:Function, workspaceKey?:Function}} [options]
 */
export function createAttachedWriter(options = {}) {
  const trace = typeof options.trace === 'function' ? options.trace : () => undefined
  const workspaceOfAgent = typeof options.workspaceOfAgent === 'function' ? options.workspaceOfAgent : () => ''
  const settingsOf = typeof options.settingsOf === 'function' ? options.settingsOf : async () => ({})
  const writeStatus = typeof options.writeStatus === 'function' ? options.writeStatus : writeEngineStatus
  const isDisposed = typeof options.isDisposed === 'function' ? options.isDisposed : () => false
  const env = isObject(options.env) ? options.env : process.env
  const now = typeof options.now === 'function' ? options.now : () => new Date().toISOString()
  const workspaceKey = typeof options.workspaceKey === 'function' ? options.workspaceKey : workspaceKeyOf
  /** @type {Map<string, {at:string, workspace:string}>} workspaceKey → 已写时间戳（每工作区一次） */
  const stamped = new Map()
  const state = { attempts: 0, lastAttachedAt: null }
  return {
    get attachedAt() { return state.lastAttachedAt },
    /** 某工作区已写时间戳（未写 ⇒ null；纯查询，不写）。 */
    attachedAtOf(workspace) {
      const key = textOf(workspaceKey(textOf(workspace))) || textOf(workspace)
      return stamped.get(key)?.at ?? null
    },
    /**
     * 写**该 agent 自身工作区**的 `state.compressionEngine.attachedAt`
     * （+ engineKind/present/effectiveMode 三字段沿用单态口径）。
     * @param {object} agent 宿主 agent
     * @returns {Promise<{stamped:boolean, attachedAt:string|null, workspace?:string, reason?:string}>}
     */
    async ensureAttached(agent) {
      let workspace = ''
      try { workspace = textOf(workspaceOfAgent(agent)).trim() } catch { workspace = '' }
      if (workspace === '') return { stamped: false, attachedAt: null, reason: 'no-workspace' }
      const key = textOf(workspaceKey(workspace)) || workspace
      const existing = stamped.get(key)
      if (existing !== undefined) {
        return { stamped: false, attachedAt: existing.at, workspace: existing.workspace, reason: 'already-stamped' }
      }
      if (isDisposed() === true) return { stamped: false, attachedAt: null, workspace, reason: 'disposed' }
      try {
        const fields = engineStatusFieldsOf(await settingsOf(agent), env)
        const at = now()
        const result = await writeStatus(workspace, {
          engineKind: fields.engineKind,
          present: fields.present,
          effectiveMode: fields.effectiveMode,
          attachedAt: at,
          reason: '',
        })
        if (result?.ok === true) {
          stamped.set(key, { at, workspace })
          state.lastAttachedAt = at
          trace(`m5 provider attach ok: attachedAt=${at} workspace=${workspace}`)
          return { stamped: true, attachedAt: at, workspace }
        }
        state.attempts += 1
        trace(`m5 provider attachedAt write failed: workspace=${workspace} code=${textOf(result?.code) || 'unknown'} attempts=${state.attempts}`)
      } catch (error) {
        state.attempts += 1
        trace(`m5 provider attachedAt write failed: workspace=${workspace} ${errorText(error).slice(0, 140)} attempts=${state.attempts}`)
      }
      return { stamped: false, attachedAt: null, workspace, reason: 'write-failed' }
    },
  }
}

/**
 * provider 运行时接线（默认实现；测试可整体注入 `buildWiring` 替身）。
 *
 * 复用旧 `m5-compaction-engine.apply()` 的宿主能力注入面（measure/windowOf/switchOf/chainCutFacts/
 * audit/record/deriveMessage）——**不改行为层**，只把 host 从"被包装的 stock 实例"换成"本 provider 实例"。
 *
 * @param {object} engine provider 引擎实例
 * @param {object} ctx preset realm ctx
 * @param {{trace?:Function, Base?:Function, env?:object, now?:Function}} [options]
 * @returns {Promise<object|null>} wiring；异常 ⇒ null（调用方 fail-closed 逐调用 stock）
 */
export async function createProviderWiring(engine, ctx, options = {}) {
  const trace = typeof options.trace === 'function' ? options.trace : traceTo
  try {
    let sessionModule
    try {
      // X3②：`options.loadSession` 仅供测试/诊断注入（缺省 = 真实宿主包加载器，⛔ 改生产解析路径）；
      // 失败/未解析 ⇒ undefined ⇒ node 行 null（fail-closed，行为层按无 node 标注处理）。
      const loadSessionOf = typeof options.loadSession === 'function' ? options.loadSession : loadSession
      sessionModule = await loadSessionOf()
    } catch { sessionModule = undefined }
    // X3②：宿主消息派生（`deriveEventMessage`）提到本作用域 ⇒ node 实时行与 behavior 的
    // `blocksFromSurface` 用**同一个** deriveMessage（⛔ 两套派生，派生不一致会让区间与块对不上）。
    const deriveMessage = typeof sessionModule?.deriveEventMessage === 'function'
      ? (event) => sessionModule.deriveEventMessage(event)
      : undefined
    const guard = engine?.[PROVIDER_ENGINE_MARK]?.guard
    const workspaceOfAgent = (agent) => resolveWorkspaceRoot({ agent, ctx })
    /** 运行期逐调用读 workspace settings（读失败 ⇒ {} 走默认，不猜）。 */
    const settingsOf = async (agent) => {
      const workspace = textOf(workspaceOfAgent(agent)).trim()
      if (workspace === '') return {}
      try {
        const raw = await readWorkspaceSettings(workspace)
        return isObject(raw) ? raw : {}
      } catch {
        return {}
      }
    }
    const switchOf = async (agent) => {
      const settings = await settingsOf(agent)
      // 与旧接线同源：单态开关解析（env > settings > 默认 m5）。
      return resolveEngineSwitch({ env: process.env, settings })
    }
    const measureOf = (agent) => {
      try {
        const meter = serviceOf(ctx, 'tokenMeter')
        return typeof meter?.measure === 'function' ? meter.measure(agent?.session) : null
      } catch { return null }
    }
    const windowOf = (agent) => {
      try {
        const meter = serviceOf(ctx, 'tokenMeter')
        const pressure = typeof meter?.contextPressure === 'function' ? meter.contextPressure(agent?.session) : undefined
        const windowTokens = pressure?.contextWindow
        return Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : undefined
      } catch { return undefined }
    }
    /** 只读链事实（与旧接线同源：state.chains 六态归一 + 归档存在性 + verbatim/pathOwnership）。 */
    const chainCutFacts = async (agent) => {
      const workspace = textOf(workspaceOfAgent(agent)).trim()
      if (workspace === '') return null
      try {
        const archive = archiveSettingsOf(await settingsOf(agent))
        const state = await readState(workspace)
        const facts = chainCutFactsFromState(state, workspace, { archiveDir: archive.archiveDir, archiveFileOf })
        const verbatims = []
        for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
          if (!isObject(chain)) continue
          const chainId = textOf(chain.id)
          const verbatim = textOf(chain.verbatim).trim()
          if (chainId !== '' && verbatim !== '') verbatims.push({ chainId, text: verbatim })
        }
        return {
          chainFacts: facts.chainFacts,
          archiveDir: facts.archiveDir,
          verbatims,
          pathOwnership: facts.pathOwnership,
          // 早期版本 R2-2：票号→链唯一映射（state.tickets 同一次快照；
          // 供 cut 侧票号层 `blocksFromSurface` 的 `ticketChains`；空表 ⇒ 票号层不生效）。
          ticketChains: isObject(facts.ticketChains) ? facts.ticketChains : {},
        }
      } catch (error) {
        trace(`m5 provider chainCutFacts read failed (treat none): ${errorText(error).slice(0, 160)}`)
        return null
      }
    }
    const workspaceOf = (agent) => textOf(workspaceOfAgent(agent)).trim()
    /**
     * X3②（R2）：**node 实时标注行**（`source:'node'`）。
     *
     * 输入全部取自已载入的 agent 会话对象（`session.surface.nodes` / `session.eventAt` + 既有
     * `deriveEventMessage`），**同步只读、不产生独立 IO 轮次**。
     * fail-closed：`deriveMessage` 不可用（宿主包不可加载 ⇒ undefined，见 `createProviderWiring` 顶部
     * `loadSession()`）/ surface 不可得 / 计算异常 ⇒ `null`（调用方只用 state 索引，⛔ 抛、⛔ 猜）。
     * @param {object} agent 宿主 agent
     * @param {string} sessionId 本会话 id（写入行；行为层还会再核一次）
     * @returns {Array<object>|null}
     */
    const nodeRowsOf = (agent, sessionId) => {
      try {
        if (typeof deriveMessage !== 'function') return null
        const surfaceNodes = agent?.session?.surface?.nodes
        if (!Array.isArray(surfaceNodes)) return null
        const eventOf = typeof agent?.session?.eventAt === 'function' ? (seq) => agent.session.eventAt(seq) : undefined
        const rows = nodeRoundAnnotationsOf(surfaceNodes, eventOf, deriveMessage, { sessionId })
        return Array.isArray(rows) && rows.length > 0 ? rows : null
      } catch (error) {
        trace(`m5 provider node rows failed (treat none): ${errorText(error).slice(0, 160)}`)
        return null
      }
    }
    /**
     * 早期版本-F4-2：**每轮标注只读索引**（cut 消费唯一 IO 入口）。
     * X3②（R2）：同一次调用内追加 node 实时行（账本空/标记失效时仍能切）。
     *
     * 数据源单一权威：`readState(workspace)` 的 `state.contextAttribution.rounds[]`（targets/noOwner/
     * seqMin–seqMax/sessionId/ackAt）+ `loadContextMapping(workspace)`（v2 行内 chainId / v1 经 state.scopes
     * items 解析，统一复用 context-export 单一来源）。
     * 会话维度：`agent.session.id`（同号轮跨会话不混；旧行缺 sessionId 按 F4-1 兼容口径纳入）。
     * **单次 cut 只读一次**由行为层保证（`milestoneChainCutOf` 在多 pass 循环前取一次）；读失败 ⇒ null
     * （fail-closed：行为层按无标注走 provenance 内容推断 fallback，⛔ 不放大切割面）。
     *
     * X3②（R2）：返回 = state 行（兜底，原样追加在后）+ node 行（`source:'node'`，实时主通道）。
     * 账本空 ⇒ 只有 node 行；node 不可用 ⇒ 只有 state 行；两者都空/都失败 ⇒ null（旧行为逐字不变）。
     * 两来源同区间时的消歧（node 优先、区间不重叠）由行为层 `roundAnnotationsOf` 单点完成（⛔ 在此预裁）。
     * @param {object} agent 宿主 agent
     * @returns {Promise<object|null>} F4-1 `buildRoundAnnotationIndex` 结果 + `source:'node'` 行与 `nodeRows` 计数
     */
    const roundAnnotationIndex = async (agent) => {
      const workspace = textOf(workspaceOfAgent(agent)).trim()
      if (workspace === '') return null
      let index = null
      let stateReadError = null
      const sessionId = textOf(agent?.session?.id) || textOf(agent?.id)
      try {
        const state = await readState(workspace)
        let mapping = null
        try {
          const loaded = loadContextMapping(workspace)
          if (isObject(loaded) && loaded.ok === true) mapping = loaded.mapping
        } catch { mapping = null }
        index = buildRoundAnnotationIndex({ state, mapping, sessionId })
      } catch (error) {
        // X3②：账本读失败不再直接放弃——node 行（实时、不依赖账本）仍可驱动 cut（fail-closed：无 state 行）。
        stateReadError = error
        trace(`m5 provider roundAnnotationIndex read failed (treat none): ${errorText(error).slice(0, 160)}`)
      }
      // X3②（R2）**node 实时标注**：同一处只读追加（⛔ 不新增独立 IO 轮次——surface/eventAt 为已载入内存的同步只读）。
      // node 不可用/异常 ⇒ 只用 state 索引（fail-closed，⛔ 抛；⛔ 猜）。
      const nodeRows = nodeRowsOf(agent, sessionId)
      const stateRows = isObject(index) && index.ok === true && Array.isArray(index.byRange) ? index.byRange : []
      if (stateReadError !== null && nodeRows === null) return null
      const byRange = [...stateRows, ...(nodeRows === null ? [] : nodeRows)].filter((row) => isObject(row))
      if (byRange.length === 0) return null
      const base = isObject(index) ? index : { ok: true, byTask: {}, noOwnerRounds: [], stats: {}, notes: {} }
      return {
        ...base,
        ok: true,
        byRange,
        // 只增字段：node 行可观测计数（⛔ 改既有 byTask/stats/notes 口径）。
        nodeRows: nodeRows === null ? 0 : nodeRows.length,
      }
    }
    const audit = async (agent, event) => {
      const workspace = workspaceOf(agent)
      if (workspace === '') return
      try {
        await appendEvent(workspace, { ...(isObject(event) ? event : {}), at: new Date().toISOString() })
      } catch { /* audit best-effort */ }
    }
    const record = async (agent, row) => {
      const workspace = workspaceOf(agent)
      if (workspace === '') return
      try {
        const fields = engineStatusFieldsOf(await settingsOf(agent), process.env)
        const at = new Date().toISOString()
        await withState(workspace, (state) => {
          state[ENGINE_STATUS_STATE_KEY] = engineStatusAfterRecord(
            isObject(state[ENGINE_STATUS_STATE_KEY]) ? state : {},
            isObject(row) ? row : {},
            fields,
            at,
          )
          return true
        })
      } catch (error) {
        trace(`m5 provider record failed: ${errorText(error).slice(0, 140)}`)
      }
    }
    const attached = createAttachedWriter({
      workspaceOfAgent,
      settingsOf,
      trace,
      isDisposed: typeof guard?.isDisposed === 'function' ? () => guard.isDisposed() : undefined,
    })
    const behaviors = createBehaviors({
      ctx,
      measure: measureOf,
      windowOf,
      switchOf,
      chainCutFacts,
      roundAnnotationIndex,
      audit,
      record,
      deriveMessage,
      trace,
    })
    const host = createProviderHost(engine, { Base: options.Base, behaviors })
    return {
      host,
      behaviors,
      ensureAttached: attached.ensureAttached,
      attachedWriter: attached,
      record,
      audit,
      trace,
      workspaceOfAgent,
      /** 只读链事实（逐调用按 agent 自身 workspace；导出供真机/单测核「读的是哪个工作区」）。 */
      chainCutFacts,
      /** 早期版本-F4-2：每轮标注只读索引（逐调用按 agent 自身 workspace；单次 cut 只读一次由行为层保证）。 */
      roundAnnotationIndex,
    }
  } catch (error) {
    trace(`m5 provider wiring init failed (stock-equivalent): ${errorText(error).slice(0, 180)}`)
    return null
  }
}

/**
 * provider 引擎内部状态读取（永不抛）。
 * @param {object} engine
 * @returns {{wiring: object|null, guard: object|null, classChain: string[]}|null}
 */
export function providerStateOf(engine) {
  try {
    return engine?.[PROVIDER_ENGINE_MARK] ?? null
  } catch {
    return null
  }
}

/**
 * 纯 stock 等价调用（基类原实现；wiring 有则经计数包装 + officialDepth 标记 ⇒ 内部 summarize 走官方）。
 * @param {object} engine provider 实例
 * @param {Function} Base 基类
 * @param {string} method
 * @param {unknown[]} args
 * @param {object|null} wiring
 * @returns {Promise<unknown>}
 */
async function stockEquivalentCall(engine, Base, method, args, wiring) {
  const originals = wiring?.host?.originals
  const target = (originals !== null && originals !== undefined && typeof originals[method] === 'function')
    ? originals[method]
    : (typeof Base?.prototype?.[method] === 'function' ? Base.prototype[method] : undefined)
  if (target === undefined) {
    // 基类缺该方法（异常基类）⇒ fail-closed：不崩会话，按"无可压缩"返回（与 stock 无操作等价）。
    return method === 'summarize' ? { summary: [], provider: 'stock-unavailable', model: 'stock-unavailable' } : null
  }
  if (!isObject(wiring) || !isObject(wiring.host)) return target.apply(engine, args)
  wiring.host.officialDepth += 1
  try {
    return await target.apply(engine, args)
  } finally {
    wiring.host.officialDepth -= 1
  }
}

/**
 * 统一的「M5 优先 → stock 兜底」分发（compactIfNeeded/compactNow/summarize 共用）。
 * @param {object} engine provider 实例
 * @param {Function} Base 基类
 * @param {string} method
 * @param {unknown[]} args
 * @param {Function} trace 诊断
 * @returns {Promise<unknown>}
 */
async function dispatchToBehaviors(engine, Base, method, args, trace) {
  const state = providerStateOf(engine)
  const wiring = isObject(state) ? state.wiring : null
  const agent = args[AGENT_ARG_INDEX[method] ?? 0]
  if (!isObject(wiring)) {
    // wiring 未就绪/初始化失败 ⇒ 逐调用 stock 等价（fail-closed；不抛不阻断）。
    return stockEquivalentCall(engine, Base, method, args, null)
  }
  const counterBefore = numOr(wiring.host?.counters?.calls)
  try {
    if (typeof wiring.ensureAttached === 'function') {
      try { await wiring.ensureAttached(agent) } catch { /* attachedAt 写失败不阻断压缩 */ }
    }
    const behavior = wiring.behaviors?.[method]
    if (typeof behavior !== 'function') return stockEquivalentCall(engine, Base, method, args, wiring)
    return await behavior(wiring.host, args)
  } catch (error) {
    // 错误源自 stock 原实现（originals 已被调用）⇒ 原样抛出（stock 语义等价；不重试、不吞错）。
    if (numOr(wiring.host?.counters?.calls) > counterBefore) throw error
    trace(`m5 ${method} fail-closed (M5 自身错误，回退 stock 等价): ${errorText(error).slice(0, 180)}`)
    try {
      if (typeof wiring.record === 'function') {
        await wiring.record(agent, { mode: 'm5', fallback: true, reason: `behavior-error:${errorText(error).slice(0, 100)}` })
      }
    } catch { /* 记账 best-effort */ }
    return stockEquivalentCall(engine, Base, method, args, wiring)
  }
}

/**
 * 里程碑机械全切成功后的 stock 官方补刀（「切后仍超预算再 stock 官方 summarize 补刀」）：
 * 调行为层 `compactIfNeeded('pressure')` —— 由 stock 自己的阈值门决定是否需要官方 LLM 压缩
 * （未超预算 ⇒ stock 返回 null = 无需补刀，零 LLM 调用）；补刀失败 fail-soft，不丢已完成的机械切结果。
 * @param {object} wiring
 * @param {object} agent
 * @param {object} options forceLocalCut options
 * @param {object} result 行为层 forceLocalCut 结果
 * @returns {Promise<object>}
 */
async function officialFollowupOf(wiring, agent, options, result) {
  if (!isObject(result) || result.ok !== true || result.applied !== true) return result
  if (textOf(options?.reason) !== MILESTONE_REASON) return result
  try {
    const follow = await wiring.behaviors.compactIfNeeded(wiring.host, [agent, 'pressure', options?.signal])
    const applied = follow !== null && follow !== undefined
    return {
      ...result,
      officialFollowup: {
        ok: true,
        applied,
        ...(applied && typeof follow?.compactionId === 'string' ? { compactionId: follow.compactionId } : {}),
        ...(applied ? { shadowedTokenCount: Number.isFinite(follow?.shadowedTokenCount) ? follow.shadowedTokenCount : null } : {}),
      },
    }
  } catch (error) {
    // 补刀失败：机械切已完成且已记账（compression/performed）；这里只补结构化事实，⛔ 不吞主结果。
    return { ...result, officialFollowup: { ok: false, applied: false, reason: errorText(error).slice(0, 140) } }
  }
}

/**
 * 构造 provider 引擎类（`extends Base`；自有实例 ⇒ 不再有"实例不可写"问题）。
 * @param {Function} Base `BasicCompactionEngine`
 * @param {{trace?:Function, buildWiring?:Function}} [options]
 * @returns {Function} 引擎子类
 */
export function createProviderEngineClass(Base, options = {}) {
  const trace = typeof options.trace === 'function' ? options.trace : traceTo
  const buildWiring = typeof options.buildWiring === 'function'
    ? options.buildWiring
    : (engine, ctx) => createProviderWiring(engine, ctx, { ...options, Base, trace })
  class SuperagentM5CompactionEngine extends Base {
    /**
     * @param {object} ctx preset realm ctx（cordis 构造插件时传入）
     * @param {object} [config] 行 config（校验/默认值交给基类 resolveConfig）
     */
    constructor(ctx, config) {
      super(ctx, config)
      const state = { wiring: null, guard: null, classChain: classChainOf(this) }
      try {
        state.guard = installAttachGenerationGuard(ctx)
      } catch { state.guard = null }
      try {
        Object.defineProperty(this, PROVIDER_ENGINE_MARK, {
          value: state,
          writable: false,
          configurable: true,
          enumerable: false,
        })
      } catch { /* own-property 不可写（异常基类）⇒ 走 stock 等价；不阻断构造 */ }
      const self = this
      // 基类构造已完成（服务已 provide）；wiring 异步补齐（异步窗口内调用走 stock 等价）。
      void (async () => {
        try {
          const wiring = await buildWiring(self, ctx)
          if (isObject(state.guard) && typeof state.guard.isDisposed === 'function' && state.guard.isDisposed() === true) {
            return // 异步窗口内插件已卸载 ⇒ 不残留 wiring/不写状态
          }
          state.wiring = isObject(wiring) ? wiring : null
          if (state.wiring === null) {
            trace('m5 provider wiring unavailable: per-call stock-equivalent (fail-closed)')
            return
          }
          trace(`m5 provider attach ok: classChain=${Array.isArray(state.classChain) ? state.classChain.join('>') : '?'} (self-provided, not wrapped)`)
        } catch (error) {
          state.wiring = null
          trace(`m5 provider wiring failed (per-call stock-equivalent): ${errorText(error).slice(0, 160)}`)
        }
      })()
    }

    /** 自动压缩（≈80% 阈值）：M5 行为层默认委派 stock 原实现（DSH 兜底保留）。 */
    async compactIfNeeded(agent, trigger, signal) {
      return dispatchToBehaviors(this, Base, 'compactIfNeeded', [agent, trigger, signal], trace)
    }

    /** 手动/命令压缩：行为层官方 LLM 摘要路径（stock 兜底；M5 优先入口=显式 forceLocalCut）。 */
    async compactNow(agent, signal, sourceCommandId) {
      return dispatchToBehaviors(this, Base, 'compactNow', [agent, signal, sourceCommandId], trace)
    }

    /** 摘要钩子：机械切事务内=M5 锚点卡；officialDepth>0（stock 官方路径）=基类官方 LLM 摘要。 */
    async summarize(input, agent, signal) {
      return dispatchToBehaviors(this, Base, 'summarize', [input, agent, signal], trace)
    }

    /**
     * 显式强制入口（compress-tool `superagent_compress` 消费；唯一压缩触发点=链终态里程碑/用户手动）。
     * @param {object} agent 宿主 agent
     * @param {{reason?:string, chainId?:string, signal?:AbortSignal, nowMs?:number}} [options]
     * @returns {Promise<object>} 结构化结果（成功/结构性无切/失败如实；⛔ 不抛）
     */
    async forceLocalCut(agent, options = {}) {
      const state = providerStateOf(this)
      const wiring = isObject(state) ? state.wiring : null
      if (!isObject(wiring)) {
        return { ok: false, applied: false, reason: 'm5-provider-not-ready', code: 'm5-provider-not-ready' }
      }
      try {
        try { await wiring.ensureAttached(agent) } catch { /* attachedAt 写失败不阻断 */ }
        const result = await wiring.behaviors.forceLocalCut(wiring.host, agent, isObject(options) ? options : {})
        return await officialFollowupOf(wiring, agent, options, result)
      } catch (error) {
        trace(`m5 forceLocalCut fail-closed: ${errorText(error).slice(0, 180)}`)
        try {
          await wiring.record(agent, { mode: 'm5', fallback: true, reason: `force-error:${errorText(error).slice(0, 100)}` })
        } catch { /* 记账 best-effort */ }
        return { ok: false, applied: false, reason: `m5-fail-closed:${errorText(error).slice(0, 140)}`, code: 'm5-fail-closed' }
      }
    }
  }
  return SuperagentM5CompactionEngine
}

/**
 * 构造 cordis 插件类（Entry）：
 *  - 基类可用 ⇒ 每次插件激活实例化一个 provider 引擎（Service 构造即 provide `compaction`）；
 *  - 基类不可用/引擎构造失败 ⇒ 返回 undefined（**provider 不注册**，fail-closed；组合不崩）。
 *  - `static inject`/`static Config` 继承基类声明（依赖 tokenMeter/sessions/llm；配置默认值/校验同 stock）。
 * @param {Function|undefined} Base
 * @param {{trace?:Function, buildWiring?:Function}} [options]
 * @returns {Function} cordis 插件类
 */
export function createProviderEntryClass(Base, options = {}) {
  const trace = typeof options.trace === 'function' ? options.trace : traceTo
  const Engine = typeof Base === 'function' ? createProviderEngineClass(Base, { ...options, trace }) : undefined
  const baseInject = Array.isArray(Base?.inject) ? [...Base.inject] : []
  class SuperagentCompactionProviderEntry {
    static inject = baseInject
    static Config = Base?.Config

    constructor(ctx, config) {
      if (Engine === undefined) {
        trace('m5 provider unavailable: BasicCompactionEngine import failed ⇒ provider not registered (fail-closed)')
        return undefined
      }
      try {
        return new Engine(ctx, config)
      } catch (error) {
        trace(`m5 provider construct failed ⇒ provider not registered (fail-closed): ${errorText(error).slice(0, 180)}`)
        return undefined
      }
    }
  }
  Object.defineProperty(SuperagentCompactionProviderEntry, 'name', { value: PROVIDER_ENTRY_NAME })
  return SuperagentCompactionProviderEntry
}
