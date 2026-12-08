/**
 * Superagent — compression adapter layer.
 *
 * Two generations live here:
 *   - M0 `createCompressionStrategy(ctx, opts)` — probe + record + call skeleton
 *     for "force one compaction for a session" (kept for compatibility/probe).
 *   - M2 `createBoundaryCompressor(ctx, opts)` — chain-boundary compression used
 *     by the ticket/chain flow. **Fallback is the default**: worker sessions are
 *     closed at the boundary (fresh session = context reset) and the main session
 *     receives a short "chain checkpoint" hint that live-compact compacts on its
 *     next turn. Force (`compactNow`) is opt-in only and falls back on any failure.
 *     Events go to `.superagent/tmp/m2/compression-events.jsonl`.
 *
 * 职责（实现稿 §7.5.2 / 项目计划 §5.9）：链边界压缩 = "尽力而为"：
 *   1) 探测宿主是否提供可编程强制压缩入口（`ctx.compaction`）；
 *   2) 对指定会话尝试触发一次压缩；
 *   3) 拿不到入口/触发失败 → 记录 fallback（worker：调用方关闭会话；main：调用方注入提示），
 * 不阻塞任务链、不抛错；
 *   4) 事件写 `.superagent/tmp/m2/compression-events.jsonl`，`status()` 供看板角标。
 *
 * M0 结论（证据见 `docs/reuse-live-compact.md` §3；源码位于宿主运行时
 * `@deepseek-ai/` 包内，本机安装路径不入发布物）：
 *   - 可行入口：`ctx.get("compaction").compactNow(agent, signal, commandId)`；
 *     `agent` 来自 `ctx.get("agents").get(sessionId)`（agent.id === session.id）。
 * 官方 `/compact` 命令就是这样调的（dsh-command-compact/lib/index.js:9,55）。
 *   - `compactIfNeeded(agent, trigger, signal)` 也存在，但只接受
 *     `"pressure" | "context-overflow"` 且按阈值决定做不做 → 不是强制入口。
 *   - `summarize(input, agent, signal)` 是子类定制钩子，不提交 surface 变更 → 不是触发入口。
 *   - live-compact 的引擎继承 BasicCompactionEngine，因此也有 `compactNow`；但它
 * 强制触发走的是"官方模型摘要"分支，不是 live-compact 的本地小切
 *     （live-compact index.js:1724-1738,1755,1779；本地小切只由 agent/status idle 自动触发，
 * 无公开入口）。
 *   - 因此：worker 会话边界压缩的合理动作其实是"关闭换新会话"（fallback 即目标行为）；
 *     main 会话在链边界通常正在 running → compactNow 会抛 ManualCompactionError("busy")
 *     → 应走"注入提示，交给 live-compact 下一轮自动收"。
 *
 * M0 真机实测（docs/M0-现场记录.md §7）：`ctx.get("compaction")` 在 host ctx 与
 * agent.ctx 都拿不到 —— compaction 是 preset realm 级服务。所以 M2 链边界**默认回退**，
 * 只有把引擎挂进 preset realm（或 M5 自研引擎成为 preset 级 provider）后 force 才可能成功；
 * force 仍需 opt-in（默认 false），且任何失败都回退为默认动作。
 *
 * 设计约束：
 *   - 本文件除 node: 内置模块外零依赖、不静态 import `@deepseek-ai/*`（版本漂移隔离，
 * 与 dsh-live-compact（v1.1.5，MIT，见 THIRD_PARTY_NOTICES.md）adapter.js 同一思路）；服务全部经 ctx 运行时探测。
 *   - 所有探测/调用/写文件都 try/catch；`request()` / `onBoundary()` 永不抛错。
 *   - 宿主入口（plugin/index.js，Lead 所有）负责把 `createBoundaryCompressor` 的
 *     `onBoundary` 接到 chain 推进之后；本文件不修改入口。
 */

import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

// A4 单根整合：tmp 写点单源 = workspace-root#TMP_DIR（`.superagent/tmp`；本地 leaf、零业务依赖）。
import { TMP_DIR } from './workspace-root.js'

/** 默认事件文件名（相对 workspaceRoot）。 */
const COMPRESSION_EVENTS_FILE = join(TMP_DIR, 'm0', 'compression-events.jsonl')

/** ManualCompactionError 的 closed-union 失败码（dsh-command-compact/lib/index.js:18-47）。 */
const MANUAL_ERROR_CODES = new Set(['busy', 'cancelled', 'changed', 'summary', 'commit', 'persistence'])

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_BUFFERED_EVENTS = 100
const LIVE_COMPACT_PACKAGE = 'dsh-live-compact'

const iso = (ms) => new Date(ms).toISOString()

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function positiveInt(value, fallback) {
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/** 读服务：优先 ctx.get（Cordis 服务查找），再兜底根上下文的属性/查找。 */
function readCompactionService(ctx) {
  const attempts = []
  const tryRead = (label, read) => {
    try {
      const value = read()
      if (value !== undefined && value !== null) return { service: value, via: label }
      attempts.push({ label, result: 'undefined' })
    } catch (error) {
      attempts.push({ label, result: 'threw', error: errorText(error) })
    }
    return null
  }
  const direct = tryRead('ctx.get("compaction")', () => ctx?.get?.('compaction'))
  if (direct) return { ...direct, attempts }
  const prop = tryRead('ctx.compaction', () => ctx?.compaction)
  if (prop) return { ...prop, attempts }
  const rootGet = tryRead('ctx.root.get("compaction")', () => ctx?.root?.get?.('compaction'))
  if (rootGet) return { ...rootGet, attempts }
  const rootProp = tryRead('ctx.root.compaction', () => ctx?.root?.compaction)
  if (rootProp) return { ...rootProp, attempts }
  return { service: undefined, via: '', attempts }
}

/** 读 agent 注册表（dsh-agent：ctx.agents.get(id) → live Agent，agent.id === session.id）。 */
function readAgentRegistry(ctx) {
  const candidates = [
    () => ctx?.agents,
    () => ctx?.get?.('agents'),
    () => ctx?.root?.get?.('agents'),
  ]
  for (const read of candidates) {
    try {
      const value = read()
      if (value && typeof value.get === 'function') return value
    } catch {
      // ignore
    }
  }
  return undefined
}

/** 沿原型链收集构造器名，用于识别"装的是哪个引擎"。 */
function constructorChain(value, limit = 6) {
  const names = []
  let node = value
  for (let step = 0; node && step < limit; step += 1) {
    let name = ''
    try {
      name = typeof node.constructor === 'function' ? node.constructor.name : ''
    } catch {
      name = ''
    }
    if (name && !names.includes(name)) names.push(name)
    try {
      node = Object.getPrototypeOf(node)
    } catch {
      node = null
    }
  }
  return names
}

function functionSource(fn) {
  try {
    return typeof fn === 'function' ? Function.prototype.toString.call(fn) : ''
  } catch {
    return ''
  }
}

/**
 * 识别 compaction 服务的引擎类型。
 * live-compact 的引擎类名是 SpineCompactionEngine（dsh-live-compact v1.1.5 index.js:515；MIT，见 THIRD_PARTY_NOTICES.md），
 * 且其 summarize 覆盖里出现 liveCompact 字样（index.js:1724-1725）→ 作为二次信号。
 */
function classifyEngine(service) {
  if (!service) return { kind: 'absent', classChain: [], signals: [] }
  const classChain = constructorChain(service)
  const signals = []
  const summarizeSource = functionSource(service.summarize)
  if (summarizeSource.includes('liveCompact')) signals.push('summarize-source:liveCompact')
  if (summarizeSource.includes('spine-extract') || summarizeSource.includes('spine')) signals.push('summarize-source:spine')
  const head = classChain[0] || ''
  if (classChain.includes('UnavailableCompaction')) return { kind: 'live-compact-unavailable', classChain, signals: [...signals, 'class:UnavailableCompaction'] }
  if (/Spine/.test(head) || signals.some((signal) => signal.startsWith('summarize-source:'))) {
    return { kind: 'live-compact', classChain, signals: [...signals, `class:${head}`] }
  }
  if (classChain.includes('BasicCompactionEngine')) return { kind: 'stock', classChain, signals: [...signals, 'class:BasicCompactionEngine'] }
  return { kind: 'unknown', classChain, signals: [...signals, `class:${head || 'unknown'}`] }
}

/** 解析包是否可加载（live-compact 用 top-level await，require 不行 → 先 import.meta.resolve）。 */
function packageResolvable(id, opts) {
  const via = []
  const importMetaResolve = import.meta.resolve
  if (typeof importMetaResolve === 'function') {
    try {
      importMetaResolve(id)
      via.push('import.meta.resolve')
    } catch {
      // not resolvable from this module
    }
  }
  try {
    const require = createRequire(import.meta.url)
    require.resolve(id)
    via.push('createRequire.resolve')
  } catch {
    // ignore
  }
  const profileDir = (() => {
    try {
      const profile = opts?.profileContext?.dir ?? opts?.ctx?.get?.('profileContext')?.dir ?? ''
      return typeof profile === 'string' ? profile : ''
    } catch {
      return ''
    }
  })()
  const extraRoots = [opts?.workspaceRoot, profileDir, ...(Array.isArray(opts?.packageSearchRoots) ? opts.packageSearchRoots : [])]
    .filter((root) => typeof root === 'string' && root.length > 0)
  for (const root of extraRoots) {
    try {
      if (existsSync(join(root, 'node_modules', id, 'package.json'))) via.push(`node_modules:${root}`)
    } catch {
      // ignore
    }
  }
  return { installed: via.length > 0, via }
}

/** 服务 + 引擎 + live-compact 的完整探测快照（无副作用）。 */
export function probeCompactionService(ctx, opts = {}) {
  const compaction = opts.compaction ?? readCompactionService(ctx)
  const { service, via, attempts } = compaction
  const engine = classifyEngine(service)
  const methods = {
    compactNow: typeof service?.compactNow === 'function',
    compactIfNeeded: typeof service?.compactIfNeeded === 'function',
    summarize: typeof service?.summarize === 'function',
  }
  const liveCompact = packageResolvable(LIVE_COMPACT_PACKAGE, { ...opts, ctx })
  const canForce = Boolean(service) && methods.compactNow
  return {
    servicePresent: Boolean(service),
    serviceVia: via,
    serviceLookupAttempts: attempts,
    engineKind: engine.kind,
    classChain: engine.classChain,
    signals: engine.signals,
    methods,
    canForce,
    /** 强制入口：只有 compactNow 是一次"提交式"强制压缩。 */
    forceEntry: canForce ? 'compactNow' : '',
    /** 强制触发出来的压缩类型：compactNow → 引擎 summarize → 官方模型摘要（live-compact 亦然）。 */
    forcedCutKind: canForce ? 'official-model-summary' : '',
    /** live-compact 的本地小切没有公开入口，只由 agent/status idle 自动触发。 */
    localCutEntry: 'none-public',
    liveCompact: {
      installed: liveCompact.installed,
      loaded: engine.kind === 'live-compact' || engine.kind === 'live-compact-unavailable',
      detectedBy: liveCompact.via,
      engineKind: engine.kind,
    },
    agentRegistryPresent: (() => {
      try {
        return Boolean(readAgentRegistry(ctx))
      } catch {
        return false
      }
    })(),
  }
}

/** 解析一个 session 目标 → { sessionId, role, agent }。 */
function resolveTarget(ctx, item, config) {
  const registry = (() => {
    try {
      return readAgentRegistry(ctx)
    } catch {
      return undefined
    }
  })()
  const lookup = (id) => {
    if (!id || !registry) return undefined
    try {
      return registry.get(id)
    } catch {
      return undefined
    }
  }
  let role = ''
  let hint = ''
  let sessionId = ''
  let agent
  if (typeof item === 'string') {
    sessionId = item
  } else if (item && typeof item === 'object') {
    sessionId = item.sessionId || item.session?.id || item.id || ''
    role = typeof item.role === 'string' ? item.role : ''
    hint = typeof item.hint === 'string' ? item.hint : ''
    if (typeof item.runMaintenance === 'function' && item.session) agent = item
  }
  if (!agent) agent = lookup(sessionId)
  if (!role) {
    if (config.mainSessionId && sessionId === config.mainSessionId) role = 'main'
    else if (typeof config.roleOf === 'function') role = config.roleOf(sessionId) || ''
  }
  if (!role) role = 'worker'
  return { sessionId, role, agent, hint }
}

/** fallback 动作建议（动作由调用方执行；这里只给 action + 指引）。 */
function fallbackFor(role) {
  if (role === 'main') {
    return {
      action: 'inject-checkpoint-hint',
      owner: 'caller',
      detail: 'main session is busy/not idle at the boundary; caller injects a chain-boundary hint and live-compact compacts on the next turn',
    }
  }
  return {
    action: 'close-session',
    owner: 'caller',
    detail: 'worker session closes at the boundary; the next ticket starts a fresh session (context reset)',
  }
}

function classifyCompactionError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const name = typeof error?.name === 'string' ? error.name : ''
  if (name === 'ManualCompactionError' || MANUAL_ERROR_CODES.has(code)) {
    if (code === 'busy') {
      return {
        result: 'fallback',
        code,
        detail: 'agent is running or not idle (manual compaction requires an idle agent); defer to idle or use the documented fallback',
      }
    }
    return { result: 'failed', code: code || 'manual-compaction', detail: errorText(error) }
  }
  if (code === 'ETIMEOUT') return { result: 'failed', code, detail: errorText(error) }
  return { result: 'failed', code: code || 'unknown', detail: errorText(error) }
}

/** 带超时的强制压缩调用；引擎忽略 signal 时也不至于挂死调用方。 */
async function forceCompactNow({ service, agent, timeoutMs, commandId }) {
  let timer
  const controller = typeof AbortController === 'function' ? new AbortController() : undefined
  const timeoutError = () => Object.assign(new Error(`compactNow exceeded ${timeoutMs}ms`), { code: 'ETIMEOUT' })
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller?.abort(timeoutError())
      } catch {
        // ignore
      }
      reject(timeoutError())
    }, timeoutMs)
  })
  try {
    const task = Promise.resolve().then(() => service.compactNow(agent, controller?.signal, commandId))
    task.catch(() => {}) // 超时后底层 Promise 仍可能 rejection，避免 unhandled
    const result = await Promise.race([task, timeout])
    if (result === null || result === undefined) {
      return { result: 'noop', detail: 'no compactable history (compactNow returned null)' }
    }
    return {
      result: 'done',
      detail: 'compactNow committed',
      shadowedSeqs: Number.isInteger(result.shadowedSeqs?.length) ? result.shadowedSeqs.length : undefined,
      shadowedTokenCount: typeof result.shadowedTokenCount === 'number' ? result.shadowedTokenCount : undefined,
      summarySeq: Number.isInteger(result.summarySeq) ? result.summarySeq : undefined,
    }
  } catch (error) {
    return classifyCompactionError(error)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function resolveEventsPath(config) {
  if (config.eventsPath) return resolve(config.eventsPath)
  const root = config.workspaceRoot || process.cwd()
  return join(root, COMPRESSION_EVENTS_FILE)
}

/**
 * 创建一期压缩策略（live-compact 适配器）。
 *
 * @param {object} ctx 宿主插件 context（读 `ctx.get("compaction")` / `ctx.get("agents")`）
 * @param {object} [opts]
 * @param {boolean} [opts.execute=false] true 才真正调用 compactNow（M0 默认只探测+记录）
 * @param {number} [opts.timeoutMs=30000] 单次 compactNow 上限
 * @param {string} [opts.mainSessionId] 主会话 id（用于 role 判定与 fallback 文案）
 * @param {string} [opts.workspaceRoot=process.cwd()] `.superagent/tmp/m0/...` 的根
 * @param {string} [opts.eventsPath] 直接指定 JSONL 路径（覆盖 workspaceRoot）
 * @param {string[]} [opts.packageSearchRoots] 额外 live-compact 安装探测根
 * @param {Function} [opts.roleOf] `(sessionId) => 'main'|'worker'`
 * @param {{info:Function,warn:Function}} [opts.logger] 可选日志
 * @param {Function} [opts.now] 时间源（测试注入）
 */
function createCompressionStrategy(ctx, opts = {}) {
  const config = {
    execute: opts.execute === true,
    timeoutMs: positiveInt(opts.timeoutMs, DEFAULT_TIMEOUT_MS),
    mainSessionId: typeof opts.mainSessionId === 'string' ? opts.mainSessionId : '',
    workspaceRoot: typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : '',
    eventsPath: typeof opts.eventsPath === 'string' ? opts.eventsPath : '',
    packageSearchRoots: Array.isArray(opts.packageSearchRoots) ? opts.packageSearchRoots : [],
    roleOf: typeof opts.roleOf === 'function' ? opts.roleOf : null,
    logger: opts.logger,
    now: typeof opts.now === 'function' ? opts.now : Date.now,
  }
  const eventsPath = resolveEventsPath(config)
  const counters = { requests: 0, done: 0, noop: 0, fallback: 0, failed: 0, skipped: 0, dryRun: 0 }
  const state = { last: null, lastFallback: null, consecutiveFailures: 0, eventsWritable: null, buffered: [] }

  const appendEvent = (event) => {
    try {
      mkdirSync(dirname(eventsPath), { recursive: true })
      appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, 'utf8')
      state.eventsWritable = { ok: true, at: event.ts }
      return { ok: true }
    } catch (error) {
      state.eventsWritable = { ok: false, at: event.ts, error: errorText(error) }
      state.buffered.push(event)
      while (state.buffered.length > MAX_BUFFERED_EVENTS) state.buffered.shift()
      return { ok: false, error: errorText(error) }
    }
  }

  const readService = () => readCompactionService(ctx)

  const probe = () => {
    try {
      return probeCompactionService(ctx, {
        workspaceRoot: config.workspaceRoot,
        packageSearchRoots: config.packageSearchRoots,
        compaction: readService(),
      })
    } catch (error) {
      return {
        servicePresent: false,
        canForce: false,
        engineKind: 'probe-error',
        classChain: [],
        methods: { compactNow: false, compactIfNeeded: false, summarize: false },
        liveCompact: { installed: false, loaded: false, detectedBy: [] },
        error: errorText(error),
      }
    }
  }

  const status = () => {
    let snapshot
    try {
      snapshot = probe()
    } catch (error) {
      snapshot = { servicePresent: false, canForce: false, error: errorText(error) }
    }
    return {
      ok: true,
      at: iso(config.now()),
      milestone: 'M0',
      strategy: 'live-compact-adapter',
      executeEnabled: config.execute,
      service: {
        present: snapshot.servicePresent,
        via: snapshot.serviceVia || '',
        lookupAttempts: snapshot.serviceLookupAttempts || [],
        engineKind: snapshot.engineKind,
        classChain: snapshot.classChain || [],
        methods: snapshot.methods,
        canForce: snapshot.canForce,
        forceEntry: snapshot.forceEntry || '',
        forcedCutKind: snapshot.forcedCutKind || '',
        localCutEntry: 'none-public',
      },
      liveCompact: snapshot.liveCompact,
      counters: { ...counters },
      consecutiveFailures: state.consecutiveFailures,
      last: state.last,
      lastFallback: state.lastFallback,
      eventsPath,
      eventsWritable: state.eventsWritable,
      bufferedEvents: state.buffered.length,
    }
  }

  /**
   * 请求一次边界压缩（尽力而为，永不抛错）。
   * @param {object} args
   * @param {string} [args.reason='chain-boundary']
   * @param {Array<string|object>} [args.sessions] session id / {sessionId|session, role} / live Agent
   * @param {string} [args.afterTicket]
   * @param {boolean} [args.execute] 单次覆盖默认 execute
   */
  const request = async ({ reason = 'chain-boundary', sessions = [], afterTicket = null, execute } = {}) => {
    const at = iso(config.now())
    counters.requests += 1
    const snapshot = probe()
    const executeNow = execute === true || (execute !== false && config.execute)
    const list = Array.isArray(sessions) ? sessions : sessions ? [sessions] : []
    const targets = list.length > 0 ? list.map((item) => resolveTarget(ctx, item, config)) : []
    const results = []
    try {
      if (targets.length === 0) {
        results.push({ sessionId: '', role: 'unknown', result: 'skipped', code: 'no-sessions', detail: 'request() needs at least one session/agent target' })
        counters.skipped += 1
      }
      for (const target of targets) {
        const base = { sessionId: target.sessionId || '', role: target.role }
        if (!target.sessionId) {
          counters.skipped += 1
          results.push({ ...base, result: 'skipped', code: 'no-session-id', detail: 'target has no resolvable session id' })
          continue
        }
        if (!snapshot.canForce) {
          counters.fallback += 1
          const code = snapshot.servicePresent ? 'no-force-entry' : 'no-compaction-service'
          results.push({ ...base, result: 'fallback', code, ...fallbackFor(target.role) })
          continue
        }
        if (!target.agent) {
          counters.fallback += 1
          results.push({ ...base, result: 'fallback', code: 'agent-unavailable', reason: 'no live agent for this session (closed or not created yet)', ...fallbackFor(target.role) })
          continue
        }
        if (!executeNow) {
          counters.dryRun += 1
          results.push({ ...base, result: 'dry-run', plan: 'compactNow', detail: 'M0 probe mode: entry available; set execute:true to actually call compactNow' })
          continue
        }
        const commandId = `superagent-chain-${Date.parse(at)}-${target.sessionId.slice(0, 8)}`
        const outcome = await forceCompactNow({ service: readService().service, agent: target.agent, timeoutMs: config.timeoutMs, commandId })
        if (outcome.result === 'done') counters.done += 1
        else if (outcome.result === 'noop') counters.noop += 1
        else if (outcome.result === 'fallback') counters.fallback += 1
        else counters.failed += 1
        const merged = outcome.result === 'fallback'
          ? { ...base, result: 'fallback', code: outcome.code, reason: outcome.detail, ...fallbackFor(target.role) }
          : { ...base, ...outcome }
        results.push(merged)
      }
    } catch (error) {
      counters.failed += 1
      results.push({ sessionId: '', role: 'unknown', result: 'failed', code: 'internal', detail: errorText(error) })
    }

    const failedNow = results.some((item) => item.result === 'failed')
    state.consecutiveFailures = failedNow ? state.consecutiveFailures + 1 : 0
    const fallback = results.find((item) => item.result === 'fallback')
    if (fallback) state.lastFallback = { at, reason, afterTicket, sessionId: fallback.sessionId, role: fallback.role, code: fallback.code || '', action: fallback.action || '' }
    const event = {
      v: 1,
      ts: at,
      milestone: 'M0',
      kind: 'compression/request',
      reason,
      afterTicket,
      execute: executeNow,
      probe: {
        servicePresent: snapshot.servicePresent,
        engineKind: snapshot.engineKind,
        canForce: snapshot.canForce,
        methods: snapshot.methods,
        liveCompactInstalled: snapshot.liveCompact?.installed === true,
        liveCompactLoaded: snapshot.liveCompact?.loaded === true,
      },
      results,
    }
    const write = appendEvent(event)
    state.last = { at, reason, afterTicket, results, eventWritten: write.ok }
    try {
      config.logger?.info?.(`superagent compression: reason=${reason} execute=${executeNow} results=${results.map((item) => `${item.role}:${item.result}`).join(',') || 'none'}`)
    } catch {
      // ignore logger failures
    }
    return { ok: !failedNow, at, reason, afterTicket, execute: executeNow, results, probe: event.probe, eventWritten: write.ok, eventsPath }
  }

  return {
    request,
    status,
    /** 只读探测（不写事件、不调引擎），供 M0 探针/看板使用。 */
    probe: status,
  }
}

// ---------------------------------------------------------------------------
// M2 — chain-boundary compression (fallback-first)
// ---------------------------------------------------------------------------

/**
 * M2 boundary-compression event log (relative to `workspaceRoot`).
 * Kept separate from the M0 probe log so board/ops can read one directory.
 */
export const BOUNDARY_EVENTS_FILE = join(TMP_DIR, 'm2', 'compression-events.jsonl')

/** Actions a boundary compressor can hand back to the caller. */
export const BOUNDARY_ACTION = Object.freeze({
  CLOSE_SESSION: 'close-session',
  INJECT_HINT: 'inject-checkpoint-hint',
  COMPACT_NOW: 'compact-now',
})

const BOUNDARY_KINDS = Object.freeze({
  BOUNDARY: 'compression/boundary',
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Default Chinese "chain checkpoint" hint for the main session. The caller
 * injects it with `agent.inject({ content: [{ type: 'text', text }], source })`;
 * live-compact then compacts the retired part on the next turn (local, prefix-safe).
 *
 * @param {{afterTicket?: string, chainId?: string}} [info]
 * @returns {string}
 */
export function boundaryCheckpointHint({ afterTicket = '', chainId = '' } = {}) {
  const ticket = typeof afterTicket === 'string' && afterTicket !== '' ? afterTicket : '上一任务'
  const chain = typeof chainId === 'string' && chainId !== '' ? `（链 ${chainId}）` : ''
  return `链检查点：${ticket} 已结束${chain}，从这里开始进入下一任务。前序任务的过程细节不必再回读；需要旧原文时按工具结果里的指针/备份显式查看。请直接开始新任务。`
}

function resolveBoundaryEventsPath(config) {
  if (typeof config.eventsPath === 'string' && config.eventsPath !== '') return resolve(config.eventsPath)
  const root = config.workspaceRoot || process.cwd()
  return join(root, BOUNDARY_EVENTS_FILE)
}

function agentById(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  try {
    const registry = readAgentRegistry(ctx)
    const agent = registry?.get?.(sessionId)
    return agent ?? undefined
  } catch {
    return undefined
  }
}

/**
 * Probe the preset-realm compaction service reachable from one live agent.
 * M0 measured that the host ctx cannot see it; a preset-scoped `agent.ctx`
 * (or the agent handle itself) is the only plausible future mount point.
 *
 * @param {object|undefined} agent
 * @returns {{present:boolean, via:string, service:object|undefined, engineKind:string,
 *            methods:{compactNow:boolean}, attempts:Array<object>}}
 */
export function probeAgentCompaction(agent) {
  const attempts = []
  const scopes = []
  try {
    if (agent?.ctx !== undefined && agent?.ctx !== null) scopes.push({ label: 'agent.ctx', scope: agent.ctx })
  } catch {
    /* ignore */
  }
  scopes.push({ label: 'agent', scope: agent })
  for (const { label, scope } of scopes) {
    let service
    try {
      service = typeof scope?.get === 'function' ? scope.get('compaction') : scope?.compaction
    } catch (error) {
      attempts.push({ label, result: 'threw', error: errorText(error) })
      continue
    }
    if (service === undefined || service === null) {
      attempts.push({ label, result: 'undefined' })
      continue
    }
    const engine = classifyEngine(service)
    return {
      present: true,
      via: label,
      service,
      engineKind: engine.kind,
      methods: { compactNow: typeof service.compactNow === 'function' },
      attempts,
    }
  }
  return { present: false, via: '', service: undefined, engineKind: 'absent', methods: { compactNow: false }, attempts }
}

/** Resolve the chain object to write a boundary record into (state+chainId or chain). */
function chainOf(input) {
  try {
    if (isPlainObject(input?.chain)) return input.chain
    const state = input?.state
    const chainId = typeof input?.chainId === 'string' ? input.chainId : ''
    if (isPlainObject(state) && chainId !== '' && isPlainObject(state.chains)) {
      const chain = state.chains[chainId]
      return isPlainObject(chain) ? chain : undefined
    }
  } catch {
    /* ignore */
  }
  return undefined
}

/**
 * Write one boundary record into `chain.boundaryCompression.records`.
 * M1's `advanceChain` already appends `{afterTicket, at, result:"pending"}`;
 * this completes that record in place when present, otherwise appends.
 *
 * @returns {{mode:'updated-pending'|'appended'|'none', index?:number, record:object}}
 */
function writeBoundaryRecord(chain, record) {
  try {
    if (!isPlainObject(chain)) return { mode: 'none', record }
    if (!isPlainObject(chain.boundaryCompression)) {
      chain.boundaryCompression = { trigger: record.trigger ?? 'acceptance-pass', records: [] }
    }
    if (!Array.isArray(chain.boundaryCompression.records)) chain.boundaryCompression.records = []
    const records = chain.boundaryCompression.records
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const item = records[index]
      if (isPlainObject(item) && item.afterTicket === record.afterTicket && item.result === 'pending') {
        const at = typeof item.at === 'string' && item.at !== '' ? item.at : record.at
        Object.assign(item, record, { at })
        chain.updatedAt = record.at
        return { mode: 'updated-pending', index, record: item }
      }
    }
    records.push({ ...record })
    chain.updatedAt = record.at
    return { mode: 'appended', index: records.length - 1, record: records[records.length - 1] }
  } catch {
    return { mode: 'none', record }
  }
}

/**
 * Build one fallback action for a role. The caller executes the action:
 * worker -> close the worker session; main -> `agent.inject()` the hint text.
 */
function fallbackActionFor(role, sessionId, hintText) {
  if (!sessionId) return null
  if (role === 'main') {
    return {
      kind: BOUNDARY_ACTION.INJECT_HINT,
      sessionId,
      owner: 'caller',
      text: hintText,
      detail: 'main session receives a chain-boundary hint; live-compact compacts the retired span on its next turn',
    }
  }
  return {
    kind: BOUNDARY_ACTION.CLOSE_SESSION,
    sessionId,
    owner: 'caller',
    detail: 'worker session closes at the boundary; the next ticket starts a fresh session (context reset)',
  }
}

function actionLabelOf(actions) {
  const labels = []
  if (actions.worker) labels.push(actions.worker.kind)
  if (actions.main) labels.push(actions.main.kind)
  return [...new Set(labels)].join('+')
}

function detailOf(actions, mode, result, forceReason) {
  const parts = []
  if (actions.worker) parts.push(`worker=${actions.worker.kind}`)
  if (actions.main) parts.push(`main=${actions.main.kind}`)
  if (mode === 'force') parts.push(`force=${result === 'done' ? 'done' : (forceReason || 'fallback')}`)
  return parts.join('; ').slice(0, 300)
}

/**
 * Create the M2 chain-boundary compressor.
 *
 * Default mode is **fallback** (M0 finding: the host plane cannot reach the
 * preset-realm compaction service):
 *   - workerSessionId -> action `close-session` (caller closes the session);
 *   - mainSessionId   -> action `inject-checkpoint-hint` with the hint text.
 *
 * Force mode (`mode:"force"` or `force:true`, opt-in) additionally probes each
 * live agent's preset scope for `compaction.compactNow`, attempts it once, and
 * falls back per session on any failure. `result:"done"` is returned only when
 * every requested session was forced successfully.
 *
 * @param {object} ctx plugin context (`ctx.get("agents")` for live agents)
 * @param {object} [opts]
 * @param {'fallback'|'force'} [opts.mode='fallback'] force is opt-in
 * @param {boolean} [opts.force=false] alias for `mode:"force"`
 * @param {number} [opts.timeoutMs=30000] per-session compactNow upper bound
 * @param {string} [opts.workspaceRoot=process.cwd()] root for `.superagent/tmp/m2/...`
 * @param {string} [opts.eventsPath] explicit JSONL path (overrides workspaceRoot)
 * @param {string} [opts.mainSessionId] default main session id
 * @param {string} [opts.workerSessionId] default worker session id
 * @param {(info:{afterTicket:string,chainId:string,trigger:string})=>string} [opts.hint]
 *        custom checkpoint hint builder
 * @param {{info?:Function,warn?:Function}} [opts.logger]
 * @param {Function} [opts.now] time source (tests)
 */
export function createBoundaryCompressor(ctx, opts = {}) {
  const config = {
    mode: opts.mode === 'force' || opts.force === true ? 'force' : 'fallback',
    timeoutMs: positiveInt(opts.timeoutMs, DEFAULT_TIMEOUT_MS),
    workspaceRoot: typeof opts.workspaceRoot === 'string' ? opts.workspaceRoot : '',
    eventsPath: typeof opts.eventsPath === 'string' ? opts.eventsPath : '',
    mainSessionId: typeof opts.mainSessionId === 'string' ? opts.mainSessionId : '',
    workerSessionId: typeof opts.workerSessionId === 'string' ? opts.workerSessionId : '',
    hint: typeof opts.hint === 'function' ? opts.hint : boundaryCheckpointHint,
    logger: opts.logger,
    now: typeof opts.now === 'function' ? opts.now : Date.now,
  }
  const eventsPath = resolveBoundaryEventsPath(config)
  const counters = { boundaries: 0, done: 0, fallback: 0, failed: 0, forceAttempts: 0, forceUnavailable: 0 }
  const state = { last: null, lastFallback: null, eventsWritable: null, buffered: [] }
  /** Last session ids seen by onBoundary, so status()/probe() can report their scopes. */
  const sessionsSeen = { main: config.mainSessionId, worker: config.workerSessionId }

  const appendEvent = (event) => {
    try {
      mkdirSync(dirname(eventsPath), { recursive: true })
      appendFileSync(eventsPath, `${JSON.stringify(event)}\n`, 'utf8')
      state.eventsWritable = { ok: true, at: event.ts }
      return { ok: true }
    } catch (error) {
      state.eventsWritable = { ok: false, at: event.ts, error: errorText(error) }
      state.buffered.push(event)
      while (state.buffered.length > MAX_BUFFERED_EVENTS) state.buffered.shift()
      return { ok: false, error: errorText(error) }
    }
  }

  const buildHint = (info) => {
    try {
      const text = config.hint(info)
      if (typeof text === 'string' && text.trim() !== '') return text
    } catch {
      /* fall through to the built-in hint */
    }
    return boundaryCheckpointHint(info)
  }

  /**
   * Chain-boundary entry point. Always returns an object; never throws.
   *
   * @param {object} input
   * @param {string} [input.afterTicket] finished ticket id (written into the record)
   * @param {string} [input.chainId]
   * @param {string} [input.mainSessionId]
   * @param {string} [input.workerSessionId]
   * @param {string} [input.trigger='acceptance-pass'] chain boundary compression trigger
   * @param {object} [input.state] state document (with `chains[chainId]`) to complete the record in place
   * @param {object} [input.chain] chain object alternative to state+chainId
   * @returns {Promise<object>} `{ok, at, result:"fallback"|"done", record, action, actions, wrote, force, eventWritten, eventsPath}`
   */
  async function onBoundary(input = {}) {
    const at = iso(config.now())
    counters.boundaries += 1
    try {
      const source = isPlainObject(input) ? input : {}
      const afterTicket = typeof source.afterTicket === 'string' ? source.afterTicket : ''
      const chainId = typeof source.chainId === 'string' ? source.chainId : ''
      const trigger = typeof source.trigger === 'string' && source.trigger !== '' ? source.trigger : 'acceptance-pass'
      const mainSessionId = typeof source.mainSessionId === 'string' ? source.mainSessionId : config.mainSessionId
      const workerSessionId = typeof source.workerSessionId === 'string' ? source.workerSessionId : config.workerSessionId
      if (mainSessionId !== '') sessionsSeen.main = mainSessionId
      if (workerSessionId !== '') sessionsSeen.worker = workerSessionId
      if (mainSessionId === '' && workerSessionId === '') {
        counters.failed += 1
        appendEvent({
          v: 1,
          ts: at,
          milestone: 'M2',
          kind: BOUNDARY_KINDS.BOUNDARY,
          afterTicket,
          chainId,
          trigger,
          mode: config.mode,
          result: 'skipped',
          code: 'no-sessions',
          detail: 'onBoundary needs at least one of mainSessionId/workerSessionId',
        })
        return { ok: false, at, code: 'no-sessions', message: 'onBoundary: mainSessionId or workerSessionId is required', eventsPath }
      }

      const hintText = buildHint({ afterTicket, chainId, trigger })
      const mainAgent = agentById(ctx, mainSessionId)
      const workerAgent = agentById(ctx, workerSessionId)
      const actions = {
        worker: fallbackActionFor('worker', workerSessionId, hintText),
        main: fallbackActionFor('main', mainSessionId, hintText),
      }
      const force = {
        enabled: config.mode === 'force',
        attempted: false,
        serviceFound: false,
        reason: config.mode === 'force' ? '' : 'opt-in disabled (fallback is the M2 default)',
      }
      /** @type {{worker:null|object, main:null|object}} */
      const forced = { worker: null, main: null }
      let result = 'fallback'

      if (config.mode === 'force') {
        counters.forceAttempts += 1
        force.attempted = true
        const targets = [
          { role: 'worker', sessionId: workerSessionId, agent: workerAgent },
          { role: 'main', sessionId: mainSessionId, agent: mainAgent },
        ].filter((target) => target.sessionId !== '')
        const probed = targets.map((target) => ({ ...target, probe: probeAgentCompaction(target.agent) }))
        force.serviceFound = probed.some((target) => target.probe.present && target.probe.methods.compactNow)
        if (!force.serviceFound) {
          counters.forceUnavailable += 1
          force.reason = 'preset-compaction-service-unavailable'
        }
        const outcomes = []
        for (const target of probed) {
          if (!target.agent) {
            outcomes.push({ role: target.role, sessionId: target.sessionId, result: 'fallback', code: 'agent-unavailable' })
            continue
          }
          if (!target.probe.present || !target.probe.methods.compactNow) {
            outcomes.push({ role: target.role, sessionId: target.sessionId, result: 'fallback', code: 'preset-service-unavailable' })
            continue
          }
          const commandId = `superagent-boundary-${Date.parse(at)}-${target.role}`
          const outcome = await forceCompactNow({
            service: target.probe.service,
            agent: target.agent,
            timeoutMs: config.timeoutMs,
            commandId,
          })
          if (outcome.result === 'done' || outcome.result === 'noop') {
            outcomes.push({ role: target.role, sessionId: target.sessionId, result: 'done', outcome })
          } else {
            outcomes.push({ role: target.role, sessionId: target.sessionId, result: 'fallback', code: outcome.code || 'force-failed', reason: outcome.detail })
          }
        }
        for (const outcome of outcomes) {
          forced[outcome.role] = outcome
          if (outcome.result === 'done') {
            actions[outcome.role] = {
              kind: BOUNDARY_ACTION.COMPACT_NOW,
              sessionId: outcome.sessionId,
              owner: 'caller',
              detail: 'forced one compaction (official-summary path); force result is in the M2 compression event',
            }
          }
        }
        const allDone = outcomes.length > 0 && outcomes.every((outcome) => outcome.result === 'done')
        result = allDone ? 'done' : 'fallback'
        if (!allDone && force.reason === '') {
          force.reason = outcomes.some((outcome) => outcome.code === 'agent-unavailable')
            ? 'agent-unavailable'
            : 'force-failed-fallback'
        }
      } else {
        // Fallback default: still probe agent scopes read-only so the board/event
        // can answer "would force have been possible here?" (it is usually not).
        const probes = [
          probeAgentCompaction(workerAgent),
          probeAgentCompaction(mainAgent),
        ]
        force.serviceFound = probes.some((probe) => probe.present && probe.methods.compactNow)
      }

      const action = actionLabelOf(actions)
      const detail = detailOf(actions, config.mode, result, force.reason)
      // 早期版本 / 0.6.35 Ring4：压缩执行者上移 —— 子会话（总管/执行者）没有宿主 SessionStore，
      // 边界压缩请求不期待本会话成功：调用方传 `delegateTo:'lead'` 时账本记 `delegatedTo:'lead'` +
      // 幂等键（真正执行由插件注入 lead(root) 的「请 lead 调 superagent_compress」指令完成；不伪造成功）。
      const delegation = source.delegateTo === 'lead'
        ? {
          delegatedTo: 'lead',
          delegationKey: typeof source.delegationKey === 'string' ? source.delegationKey : '',
          delegatedAt: at,
          reason: 'subagent-has-no-session-store-delegated-to-lead',
        }
        : null
      const record = {
        afterTicket,
        at,
        result,
        action,
        trigger,
        chainId,
        detail,
        ...(delegation === null ? {} : { delegatedTo: 'lead', delegationKey: delegation.delegationKey }),
      }
      const chain = chainOf(source)
      const wrote = chain ? writeBoundaryRecord(chain, record) : { mode: 'none', record }
      const finalRecord = wrote.record ?? record

      if (result === 'done') counters.done += 1
      else counters.fallback += 1
      state.last = { at, afterTicket, chainId, trigger, result, action, wrote: wrote.mode }
      if (result !== 'done') {
        state.lastFallback = { at, afterTicket, chainId, result, action, reason: force.reason || 'fallback-default' }
      }
      const forceOut = {
        ...force,
        worker: forced.worker ? { result: forced.worker.result, code: forced.worker.code ?? null } : null,
        main: forced.main ? { result: forced.main.result, code: forced.main.code ?? null } : null,
      }

      const event = {
        v: 1,
        ts: at,
        milestone: 'M2',
        kind: BOUNDARY_KINDS.BOUNDARY,
        afterTicket,
        chainId,
        trigger,
        mode: config.mode,
        result,
        action,
        detail,
        wrote: wrote.mode,
        force: forceOut,
        delegation: delegation === null
          ? null
          : {
            delegatedTo: 'lead',
            key: delegation.delegationKey,
            reason: delegation.reason,
            note: 'child-session-compression-delegated-to-root; execution done by lead superagent_compress injection (idempotent)',
          },
        sessions: {
          worker: workerSessionId === '' ? null : { sessionId: workerSessionId, hasAgent: Boolean(workerAgent), action: actions.worker?.kind ?? null },
          main: mainSessionId === '' ? null : { sessionId: mainSessionId, hasAgent: Boolean(mainAgent), action: actions.main?.kind ?? null },
        },
      }
      const write = appendEvent(event)
      try {
        config.logger?.info?.(`superagent boundary compression: result=${result} action=${action} mode=${config.mode} wrote=${wrote.mode}`)
      } catch {
        /* ignore logger failures */
      }
      return {
        ok: true,
        at,
        result,
        record: finalRecord,
        action,
        actions,
        wrote: wrote.mode,
        force: forceOut,
        delegation: delegation === null ? null : { delegatedTo: 'lead', key: delegation.delegationKey },
        eventWritten: write.ok,
        eventsPath,
      }
    } catch (error) {
      counters.failed += 1
      try {
        appendEvent({
          v: 1,
          ts: at,
          milestone: 'M2',
          kind: BOUNDARY_KINDS.BOUNDARY,
          result: 'failed',
          code: 'internal',
          error: errorText(error),
        })
      } catch {
        /* ignore */
      }
      return { ok: false, at, code: 'internal', message: errorText(error), eventsPath }
    }
  }

  /** Read-only snapshot for the board / probe tools. */
  function status() {
    const at = iso(config.now())
    let hostProbe
    try {
      const found = readCompactionService(ctx)
      hostProbe = {
        present: Boolean(found.service),
        via: found.via,
        engineKind: classifyEngine(found.service).kind,
        canForce: typeof found.service?.compactNow === 'function',
        note: 'M0 finding: compaction is a preset-realm service; the host ctx cannot reach it (docs/M0-现场记录.md §7)',
      }
    } catch (error) {
      hostProbe = { present: false, via: '', engineKind: 'absent', canForce: false, error: errorText(error) }
    }
    const workerProbe = probeAgentCompaction(agentById(ctx, sessionsSeen.worker))
    const mainProbe = probeAgentCompaction(agentById(ctx, sessionsSeen.main))
    return {
      ok: true,
      at,
      milestone: 'M2',
      mode: config.mode,
      forceEnabled: config.mode === 'force',
      counters: { ...counters },
      last: state.last,
      lastFallback: state.lastFallback,
      eventsPath,
      eventsWritable: state.eventsWritable,
      bufferedEvents: state.buffered.length,
      fallbackActions: {
        worker: BOUNDARY_ACTION.CLOSE_SESSION,
        main: BOUNDARY_ACTION.INJECT_HINT,
      },
      serviceProbe: {
        host: hostProbe,
        worker: { present: workerProbe.present, via: workerProbe.via, engineKind: workerProbe.engineKind, canForce: workerProbe.methods.compactNow },
        main: { present: mainProbe.present, via: mainProbe.via, engineKind: mainProbe.engineKind, canForce: mainProbe.methods.compactNow },
      },
    }
  }

  return {
    onBoundary,
    status,
    /** Alias: read-only snapshot, same as `status()`. */
    probe: status,
  }
}
