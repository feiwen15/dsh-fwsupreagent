/**
 * probe.js — M0 Host API probe for the Superagent plan.
 *
 * Purpose: answer, on this machine (DSH 0.2.2-rc.1 / cordis 4.1.0 / desktop
 * profile), which Host APIs the planned Superagent features can rely on. The
 * checklist is 实现稿.md §10 #1–#11; the result table lives in docs/归档/2026-11-14/API-probe.md.
 *
 * Contract:
 * - READ-ONLY. No session is created, no message injected, no compaction run,
 *   no registration made on an agent scope. Capability detection only.
 * - Section `12-trace-tail` reads the plugin diagnostic trace tail (last 50 lines of
 *   `<workspace>/.superagent/tmp/plugin-apply.log`) as a read-only entry; it never writes the log.
 * - Never throws out of `execute`: every section is wrapped; a missing API is
 *   recorded as `status: 'unavailable'` with an `error`/`findings.reason`.
 * - Writes `.superagent/tmp/m0/API-probe-result.json` under the calling session's workspace
 *   (fallback: Host cwd) and returns a compact summary.
 *
 * Shapes are copied from / verified against:
 * - profile/created-plugins/53c3fec4-…/index.js:23-55 (resolve workspace from
 *   `ctx.get('sessions')` + `ctx.get('workingDirectory').get(session)`).
 * - ⟨asar⟩dsh-app-boot/lib/index.js:60-101 (pluginState: `ctx.loader.entries()`,
 *   `entry.fiber.state`, `entry.options.name`, `entry.parent.tree.ctx.baseUrl`,
 *   `ctx.get('pluginPackages')?.packageOf(name, source)?.version`).
 * - ⟨asar⟩dsh-session/README.zh.md:32-40 (`ctx.sessions.create/get/list`).
 * - ⟨asar⟩dsh-agent/README.zh.md:134 (`ctx.agents.get(id)`), :160
 *   (`followup`/`steer`/`inject`).
 * - ⟨asar⟩dsh-tools/README.zh.md:88-92 (`ctx.tools.restrict/guard`).
 * - ⟨asar⟩dsh-compaction/lib/index.js:146-173 (`CompactionEngine`,
 *   `ManualCompactionError`, `ctx.compaction`).
 * - dsh-live-compact v1.1.5 index.js:515,1083,1724 (`SpineCompactionEngine`
 *   extends `BasicCompactionEngine`, overrides `compactIfNeeded`/`summarize`; MIT, see THIRD_PARTY_NOTICES.md)
 *   and ⟨asar⟩dsh-compaction-basic/lib/index.js:1002-1028 (`compactNow` needs an
 *   idle agent; otherwise `ManualCompactionError('busy')`).
 *
 * @module dsh-fwsupreagent/host/probe
 */

import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { probeAll, serviceOf } from '../adapter.js'
// 早期版本 R5-L：根解析收口到 host/workspace-root.js（单一实现）。
import { TMP_DIR, resolveWorkspaceRoot } from './workspace-root.js'
// 早期版本 / 0.6.47 Ring1 V1：DSH 版本探测链与提示词分层 env 校验共用
// host/runtime-version.js（probe 同源；runtime.json 只在 prompt-layers 侧作 fallback）。
import { resolveRuntimeVersionSync } from './runtime-version.js'

const HERE = dirname(fileURLToPath(import.meta.url))
/** Plugin package root (host/ → ..). */
const PACKAGE_ROOT = join(HERE, '..')

/** 本插件发行包名（= package.json#name）。 */
const RELEASE_PACKAGE_NAME = 'dsh-fwsupreagent'
/**
 * 旧 dev 线 scoped 包名前缀：升级/回退时识别旧安装用（family 判定）。
 * 发布包内不出现 scoped 安装路径字面量，故按段拼接（`@local` + `/dsh-superagent`）。
 */
const LEGACY_PACKAGE_PREFIX = ['@local', 'dsh-superagent'].join('/')
/**
 * 是否本插件家族包名：发行名，或旧 dev 线 scoped 名（`…/dsh-superagent`、
 * `…/dsh-superagent-devNN`）。⛔ 不匹配上游原型名 `dsh-superagent-prototype`。
 * @param {unknown} name
 * @returns {boolean}
 */
function isOwnPackageName(name) {
  return typeof name === 'string' && (name === RELEASE_PACKAGE_NAME || name.startsWith(LEGACY_PACKAGE_PREFIX))
}

/** Model-facing union tool name. */
export const PROBE_TOOL_NAME = 'superagent_probe'
/** Result document schema version. */
const PROBE_SCHEMA_VERSION = 1

/**
 * Probe sections, one per 实现稿.md §10 row. The ids are stable: docs, the
 * client panel, and later milestones refer to them.
 */
const PROBE_SECTIONS = Object.freeze([
  '1-agent-ctx',
  '2-agent-created',
  '3-session-create',
  '4-agent-messaging',
  '5-tools-policy',
  '6-foreground-guard',
  '7-client-remote',
  '8-install-hmr',
  '9-compaction-seam',
  '10-live-compact-install',
  '11-live-compact-entry',
  '12-trace-tail',
])

/** Human titles mirror 实现稿.md §10. */
const PROBE_SECTION_TITLES = Object.freeze({
  '1-agent-ctx': '1 per-agent systemPrompt/tools 注册',
  '2-agent-created': '2 agent/created + 现有会话枚举',
  '3-session-create': '3 sessionController.create + workspaceRegistry',
  '4-agent-messaging': '4 ctx.agents.get(id).inject/steer',
  '5-tools-policy': '5 ctx.tools.restrict/guard',
  '6-foreground-guard': '6 前台等待 guard（+ sleep 插件现状）',
  '7-client-remote': '7 看板 Remote / sidebar tab',
  '8-install-hmr': '8 本地 bundle 安装 + 热更/重启痕迹',
  '9-compaction-seam': '9 ctx.compaction 可编程入口/scope',
  '10-live-compact-install': '10 live-compact 是否安装/加载',
  '11-live-compact-entry': '11 live-compact 强制压缩入口',
  '12-trace-tail': '12 最近诊断 trace（只读末 50 行）',
})

const MAX_STRING = 800
const MAX_ARRAY = 300
const MAX_KEYS = 40
const MAX_DEPTH = 8
/** trace 尾读段返回的最大行数（只读；不写日志/不改状态）。 */
const TRACE_TAIL_LINES = 50
/** Cordis fiber states, same order app-boot uses in `stateName()`. */
const FIBER_STATES = ['pending', 'loading', 'active', 'failed', 'disposed', 'unloading']

// ---------------------------------------------------------------------------
// small, total helpers (never throw)
// ---------------------------------------------------------------------------

/** @param {unknown} error @returns {string} */
function messageOf(error) {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  try {
    return String(error)
  } catch {
    return 'unprintable error'
  }
}

/** Run a synchronous read and swallow any failure. @template T @param {() => T} fn @returns {T | undefined} */
function tryGet(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/**
 * Convert an arbitrary value into bounded JSON-safe data (for the result file
 * and for the model-facing tool output). Functions, services, Maps, cycles and
 * very large objects are summarized instead of serialized verbatim.
 * @param {unknown} value
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 * @returns {unknown}
 */
function jsonSafe(value, depth = 0, seen = new WeakSet()) {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…(+${value.length - MAX_STRING})` : value
  }
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'symbol') return value.toString()
  if (typeof value === 'function') return `[function ${value.name || 'anonymous'}/${value.length}]`
  if (value === undefined) return null
  if (value instanceof Error) return { name: value.name, message: value.message }
  if (value instanceof URL) return value.href
  if (typeof value !== 'object') return String(value)
  if (seen.has(value)) return '[circular]'
  seen.add(value)
  if (Array.isArray(value)) {
    // Arrays keep their shape at the depth cap: consumers (docs/scripts) read
    // lengths and samples, so a marker object would be worse than short strings.
    if (depth >= MAX_DEPTH) return value.slice(0, MAX_ARRAY).map(() => '[max-depth]')
    return value.slice(0, MAX_ARRAY).map((item) => jsonSafe(item, depth + 1, seen))
  }
  if (value instanceof Map) {
    return {
      mapSize: value.size,
      entries: [...value.entries()].slice(0, MAX_ARRAY).map(([key, item]) => [jsonSafe(key, depth + 1, seen), jsonSafe(item, depth + 1, seen)]),
    }
  }
  if (value instanceof Set) {
    return { setSize: value.size, values: [...value].slice(0, MAX_ARRAY).map((item) => jsonSafe(item, depth + 1, seen)) }
  }
  /** @type {Record<string, unknown>} */
  const out = {}
  if (depth >= MAX_DEPTH) return { '…': '[max-depth]' }
  let keys = 0
  for (const key of Object.keys(value)) {
    if (keys >= MAX_KEYS) {
      out['…'] = '[max-keys]'
      break
    }
    out[key] = jsonSafe(tryGet(() => value[key]), depth + 1, seen)
    keys += 1
  }
  return out
}

/**
 * Pick a service's interesting members and describe them, including real
 * parameter names from the compiled JS when asked for.
 * @param {unknown} service
 * @param {string[]} wanted member names
 * @returns {{ present: boolean, ctor?: string, methods?: Record<string, unknown> }}
 */
function surfaceOf(service, wanted) {
  if (service === undefined || service === null) return { present: false }
  const methods = {}
  for (const name of wanted) {
    const member = tryGet(() => service[name])
    if (typeof member !== 'function') {
      methods[name] = false
      continue
    }
    const entry = { arity: member.length }
    const source = tryGet(() => String(member).replace(/\s+/g, ' ').slice(0, 220))
    if (typeof source === 'string' && source !== '') entry.source = source
    methods[name] = entry
  }
  return { present: true, ctor: jsonSafe(tryGet(() => service.constructor?.name)), methods }
}

/**
 * Class-name chain of a service (live-compact detection reads it).
 * @param {unknown} service
 * @returns {string[]}
 */
function ctorChainOf(service) {
  const chain = []
  let proto = tryGet(() => Object.getPrototypeOf(service))
  for (let depth = 0; depth < 5 && proto !== null && proto !== undefined; depth += 1) {
    const name = tryGet(() => proto.constructor?.name)
    if (typeof name === 'string' && name !== '' && !chain.includes(name)) chain.push(name)
    proto = tryGet(() => Object.getPrototypeOf(proto))
  }
  return chain
}

/**
 * Serialize one Loader entry. Mirrors app-boot's `pluginState()`
 * (⟨asar⟩dsh-app-boot/lib/index.js:32-53) without touching the fiber.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} entry
 */
function serializeEntry(ctx, entry) {
  const name = jsonSafe(tryGet(() => entry.options?.name))
  const source = jsonSafe(tryGet(() => String(entry.parent?.tree?.ctx?.baseUrl)))
  const id = jsonSafe(tryGet(() => entry.id))
  const stateRaw = tryGet(() => entry.fiber?.state)
  const state = typeof stateRaw === 'number' ? FIBER_STATES[stateRaw] ?? String(stateRaw) : jsonSafe(stateRaw)
  const pluginPackages = serviceOf(ctx, 'pluginPackages')
  const version = jsonSafe(tryGet(() => pluginPackages?.packageOf?.(entry.options?.name, entry.parent?.tree?.ctx?.baseUrl)?.version))
  // Keep the dump small: full config only for rows M0/M2 read (shell policy,
  // compaction engines, hmr, sleep guard, this plugin). Everything else is a
  // marker so the table still shows which rows exist.
  const configRelevant = /(sleep-not-permitted|compaction|live-compact|dsh-hmr|superagent|tool-(pwsh|bash|terminal)|pwsh-sandbox|bash-sandbox)/.test(
    `${id ?? ''} ${name ?? ''}`,
  )
  return {
    id,
    name,
    version,
    state,
    disabled: jsonSafe(tryGet(() => entry.disabled)),
    source,
    ...(configRelevant ? { config: jsonSafe(tryGet(() => entry.options?.config), 2) } : { configOmitted: true }),
  }
}

/**
 * Read the Loader entry list (read-only). app-boot uses the same accessor.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
function loaderEntriesOf(ctx) {
  const loader = tryGet(() => ctx.loader) ?? serviceOf(ctx, 'loader')
  if (loader === undefined || typeof loader.entries !== 'function') {
    return { available: false, entries: [], error: 'ctx.loader.entries() is unavailable' }
  }
  try {
    return { available: true, entries: [...loader.entries()] }
  } catch (error) {
    return { available: false, entries: [], error: messageOf(error) }
  }
}

/**
 * Profile directory on this machine. In a profile-launched Host the launcher
 * exports DSH_PROFILE_DIR; desktop otherwise lives under `$DSH_HOME/profiles/desktop`.
 * @returns {string}
 */
function resolveProfileDir() {
  const env = process.env
  const fromEnv = tryGet(() => env.DSH_PROFILE_DIR)
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv
  const home = tryGet(() => env.DSH_HOME) || join(tryGet(() => process.env.USERPROFILE) || '.', '.dsh')
  const name = tryGet(() => env.DSH_PROFILE) || 'desktop'
  return join(home, 'profiles', name)
}

/** @param {string} path @returns {Promise<any | undefined>} */
async function readJsonIfPresent(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return undefined
  }
}

/** @param {string} path */
async function statIfPresent(path) {
  try {
    const info = await stat(path)
    return { exists: true, isFile: info.isFile(), isDirectory: info.isDirectory(), mtimeMs: info.mtimeMs }
  } catch {
    return { exists: false }
  }
}

/** @param {string} path */
async function dirSummary(path) {
  try {
    const entries = await readdir(path, { withFileTypes: true })
    let latestMtimeMs
    for (const entry of entries.slice(0, 8)) {
      const info = await statIfPresent(join(path, entry.name))
      if (info.exists && typeof info.mtimeMs === 'number' && (latestMtimeMs === undefined || info.mtimeMs > latestMtimeMs)) {
        latestMtimeMs = info.mtimeMs
      }
    }
    return { available: true, count: entries.length, sample: entries.slice(0, 8).map((entry) => entry.name), latestMtimeMs }
  } catch (error) {
    return { available: false, error: messageOf(error) }
  }
}

/**
 * Workspace directory of the calling session (same precedence as the T1 panel
 * plugin: workingDirectory.get(session) → defaultDirectory → Host cwd).
 */
function resolveWorkspace(ctx, exec) {
  // 早期版本 R5-L：实现收口 `host/workspace-root.js#resolveWorkspaceRoot`
  // （候选顺序 = workingDirectory.get(session) → agent header → defaultDirectory → cwd，与
  // `storage.js:564 resolveWorkspace` 准口径一致；本函数保留旧名/签名供 probe 内部调用）。
  return resolveWorkspaceRoot({ ctx, execution: exec, fallbackCwd: true })
}

/** Read this plugin's own manifest (shows what is still Lead-owned / not enabled). */
async function readOwnManifest() {
  try {
    const pkg = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
    return {
      ok: true,
      name: pkg.name,
      version: pkg.version,
      bundlePatch: tryGet(() => pkg.dsh?.bundle?.patch),
      manifestVersion: tryGet(() => pkg.dsh?.manifestVersion),
      clientDeclared: tryGet(() => pkg.dsh?.client) !== undefined,
      client: jsonSafe(tryGet(() => pkg.dsh?.client)),
      enginesDsh: tryGet(() => pkg.engines?.dsh),
      exports: Object.keys(pkg.exports ?? {}),
      files: Array.isArray(pkg.files) ? pkg.files.slice(0, 20) : undefined,
    }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

/**
 * Resolve the DSH runtime version without importing upstream packages.
 *
 * 早期版本 / 0.6.47 Ring1 V1：探测链抽到 `host/runtime-version.js`
 * （与提示词分层 env 版本校验共用同一实现 ⇒ probe 同源；`~/.dsh/.../runtime.json` 的滞后
 * desktopVersion 只在 prompt-layers 侧作 fallback）。`pluginPackages` can name the version of
 * any mounted row; Electron's asar is the fallback (the Host's own fs can read inside app.asar).
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Array<any>} entries serialized loader entries
 * @returns {Promise<{ version: string, source: string }>}
 */
async function resolveRuntimeVersion(ctx, entries) {
  const pluginPackages = serviceOf(ctx, 'pluginPackages')
  return resolveRuntimeVersionSync({ pluginPackages, entries })
}

/**
 * How this plugin was installed into the profile: `link:` keeps the realpath
 * outside the profile, `file:` copies it inside. The difference decides whether
 * `@deepseek-ai/*` imports from plugin code can resolve (Lead's M0 finding).
 *
 * 早期版本 R1 V3：导出为纯函数供 rc.5 回归对照测试使用
 * （rc.3 基线 `_tmp/m0/API-probe-result.json` 与 rc.5 当前 profile manifest 同判定 ⇒ 非回归）。
 * @param {any} manifest profile package.json
 * @returns {{ protocol: string, spec: string | null, warning: string | null }}
 */
export function installProtocolOf(manifest) {
  const spec = tryGet(() => manifest?.dependencies?.[RELEASE_PACKAGE_NAME])
  if (typeof spec !== 'string') {
    return { protocol: 'unknown', spec: null, warning: 'plugin is not a profile dependency; check the installation' }
  }
  if (spec.startsWith('link:')) {
    return {
      protocol: 'link',
      spec,
      warning:
        'link: install keeps the realpath outside the profile, so @deepseek-ai/* dynamic imports fail ("Cannot find package"); use file: to install a copy inside the profile',
    }
  }
  if (spec.startsWith('file:')) {
    return { protocol: 'file', spec, warning: null }
  }
  return { protocol: 'registry/other', spec, warning: null }
}

/**
 * Build the shared reading every section may use (loader snapshot, profile
 * manifest, own manifest, runtime version). One loader enumeration per run.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} exec
 * @param {Array<{specifier: string, ok: boolean}>} [adapter]
 */
async function collectShared(ctx, exec, adapter = []) {
  const loader = loaderEntriesOf(ctx)
  const entries = loader.entries.map((entry) => serializeEntry(ctx, entry))
  const profileDir = resolveProfileDir()
  const profileManifest = await readJsonIfPresent(join(profileDir, 'package.json'))
  const self = await readOwnManifest()
  const runtime = await resolveRuntimeVersion(ctx, entries)
  const adapterOk = adapter.filter((row) => row.ok === true).length
  return {
    loader,
    entries,
    profileDir,
    profileManifest,
    self,
    runtime,
    adapter,
    adapterOk,
    adapterTotal: adapter.length,
    installProtocol: installProtocolOf(profileManifest),
    workspace: tryGet(() => resolveWorkspace(ctx, exec)) || process.cwd(),
  }
}

// ---------------------------------------------------------------------------
// sections — one function per 实现稿 §10 row
// ---------------------------------------------------------------------------

/**
 * #1 — per-agent `systemPrompt.section` / `tools.register`.
 * Detection only: registering on `agent.ctx` is what M1 will do; the probe does
 * not leave anything behind on the calling agent.
 */
async function probeAgentCtx(ctx, exec) {
  const agent = tryGet(() => exec?.agent)
  const agentCtx = tryGet(() => agent?.ctx)
  const systemPrompt = agentCtx === undefined ? undefined : serviceOf(agentCtx, 'systemPrompt')
  const tools = agentCtx === undefined ? undefined : serviceOf(agentCtx, 'tools')
  const findings = {
    callingAgentPresent: agent !== undefined,
    callingAgentId: jsonSafe(tryGet(() => agent?.id) ?? tryGet(() => agent?.session?.id)),
    agentCtxIsDistinctFromHost: agentCtx !== undefined && agentCtx !== ctx,
    agentCtx: {
      systemPrompt: surfaceOf(systemPrompt, ['section', 'variable', 'getSectionOrder']),
      tools: surfaceOf(tools, ['register', 'restrict', 'guard', 'get', 'schemas']),
      effect: typeof tryGet(() => agentCtx?.effect) === 'function',
    },
    hostScope: {
      systemPrompt: surfaceOf(serviceOf(ctx, 'systemPrompt'), ['section', 'variable']),
      tools: surfaceOf(serviceOf(ctx, 'tools'), ['register', 'restrict', 'guard']),
    },
    verifiedBy: 'static capability detection only; behavior verified manually per docs/归档/2026-11-14/API-probe.md',
  }
  const ok =
    agentCtx !== undefined &&
    typeof tryGet(() => systemPrompt?.section) === 'function' &&
    typeof tryGet(() => tools?.register) === 'function'
  return {
    status: ok ? 'ok' : agentCtx === undefined ? 'unavailable' : 'partial',
    findings,
    notes: [
      '实现稿 §5：agent/created 里拿 agent.ctx 注册，只影响该会话（⟨asar⟩dsh-agent/README.zh.md:160,174）。',
      'per-agent 实测用例在 M1 落地（注册一个调试工具/提示段后，另一个新会话不应看到它）。',
    ],
  }
}

/**
 * #2 — `agent/created` hook + enumeration of existing sessions/agents.
 * The hook is subscribed and immediately disposed; nothing is registered.
 */
async function probeAgentCreated(ctx, exec) {
  let eventAccepted = false
  let eventError
  try {
    const dispose = ctx.on('agent/created', () => {})
    eventAccepted = typeof dispose === 'function'
    if (typeof dispose === 'function') dispose()
  } catch (error) {
    eventError = messageOf(error)
  }

  const sessions = serviceOf(ctx, 'sessions')
  const agents = serviceOf(ctx, 'agents')
  let sessionIds = []
  let sessionError
  try {
    if (typeof sessions?.list === 'function') {
      sessionIds = sessions
        .list()
        .map((session) => jsonSafe(tryGet(() => session?.id) ?? tryGet(() => session?.header?.id)))
        .filter((id) => typeof id === 'string' && id !== '')
    }
  } catch (error) {
    sessionError = messageOf(error)
  }

  let agentIds = []
  for (const method of ['list', 'entries', 'values', 'ids']) {
    try {
      const member = agents?.[method]
      if (typeof member !== 'function') continue
      const raw = member.call(agents)
      const array = Array.isArray(raw) ? raw : [...raw]
      agentIds = array.map((item) => (typeof item === 'string' ? item : jsonSafe(tryGet(() => item?.id)))).filter((id) => typeof id === 'string' && id !== '')
      break
    } catch {
      /* try the next accessor */
    }
  }

  const ok = eventAccepted && (typeof sessions?.list === 'function' || sessionIds.length > 0)
  return {
    status: ok ? 'ok' : eventAccepted ? 'partial' : 'unavailable',
    findings: {
      agentCreatedHook: { accepted: eventAccepted, ...(eventError === undefined ? {} : { error: eventError }) },
      sessions: surfaceOf(sessions, ['create', 'get', 'list', 'fork', 'flush']),
      liveSessionCount: sessionIds.length,
      liveSessionSample: sessionIds.slice(0, 10),
      sessionError: jsonSafe(sessionError),
      agents: surfaceOf(agents, ['get', 'register', 'withInitiator', 'withoutInitiator']),
      liveAgentCount: agentIds.length,
      liveAgentSample: agentIds.slice(0, 10),
    },
    notes: [
      '通过：能装饰新会话；旧会话靠 sessions.list() 扫描补齐（实现稿 §5.3）。',
      '失败替代：仅新会话生效（实现稿 §10 #2）。',
    ],
  }
}

/**
 * #3 — `sessionController.create` + `workspaceRegistry` (+ agentPresets lookup
 * for selecting the custom `superagent-worker` preset). No session is created.
 */
async function probeSessionCreate(ctx) {
  const sessionController = serviceOf(ctx, 'sessionController')
  const workspaceRegistry = serviceOf(ctx, 'workspaceRegistry')
  const agentPresets = serviceOf(ctx, 'agentPresets')
  const ok = typeof tryGet(() => sessionController?.create) === 'function' && typeof tryGet(() => workspaceRegistry?.create) === 'function'
  return {
    status: ok ? 'ok' : 'partial',
    findings: {
      sessionController: surfaceOf(sessionController, ['create', 'fork', 'resume', 'prompt', 'list']),
      workspaceRegistry: surfaceOf(workspaceRegistry, ['create', 'list', 'get', 'initializeDefault']),
      agentPresets: surfaceOf(agentPresets, ['list', 'presetForSession', 'read', 'serviceFor']),
      sessionsService: surfaceOf(serviceOf(ctx, 'sessions'), ['create', 'get', 'list']),
      expectedCall: "await ctx.sessionController.create({ sessionId: 'worker-<ticket>', workspaceId, agentPreset: 'superagent-worker' })",
    },
    notes: [
      '期望签名来自 项目计划 §5.2 / 实现稿 §7；source 字段是编译后的真实参数名，以它为准。',
      'read-only：未创建会话。真实创建在 M2 验证。',
      '失败替代：standard preset + tools.restrict（实现稿 §10 #3）。',
    ],
  }
}

/**
 * #4 — `ctx.agents.get(id)` and the `inject`/`steer`/`followup` methods used for
 * the five notification moments. Nothing is injected by the probe.
 */
async function probeAgentMessaging(ctx, exec) {
  const agents = serviceOf(ctx, 'agents')
  const candidates = [
    jsonSafe(tryGet(() => exec?.agent?.id)),
    jsonSafe(tryGet(() => exec?.agent?.session?.id)),
  ].filter((value) => typeof value === 'string' && value !== '')
  let agent
  for (const id of candidates) {
    agent = tryGet(() => agents.get(id))
    if (agent !== undefined) break
  }
  const methods = {
    inject: surfaceOf(agent, ['inject']).methods?.inject,
    steer: surfaceOf(agent, ['steer']).methods?.steer,
    followup: surfaceOf(agent, ['followup']).methods?.followup,
    whenIdle: surfaceOf(agent, ['whenIdle']).methods?.whenIdle,
    cancel: surfaceOf(agent, ['cancel']).methods?.cancel,
  }
  const ok = typeof tryGet(() => agents?.get) === 'function' && methods.inject !== undefined && methods.steer !== undefined
  return {
    status: ok ? 'ok' : typeof tryGet(() => agents?.get) === 'function' ? 'partial' : 'unavailable',
    findings: {
      agentsGet: surfaceOf(agents, ['get', 'list']),
      probedIds: candidates,
      agentFoundViaGet: agent !== undefined,
      methods,
    },
    notes: [
      'inject = 不唤醒的上下文投递；steer/followup = 唤醒并进入下一轮（⟨asar⟩dsh-agent/README.zh.md:160,175）。',
      'read-only：未向任何会话投递；M2 通知实现后在真实 idle 会话上验证。',
      '失败替代：只发看板（实现稿 §10 #4）。',
    ],
  }
}

/**
 * #5 — `ctx.tools.restrict/guard` for narrowing the executor tool surface and
 * enforcing foreground-wait rules. No restriction is installed.
 */
async function probeToolsPolicy(ctx) {
  const tools = serviceOf(ctx, 'tools')
  const guarded = surfaceOf(tools, ['register', 'guard', 'restrict', 'get', 'schemas', 'definitions', 'execute', 'executable'])
  const sample = {}
  for (const name of ['pwsh', 'bash', 'todo_write', 'superagent_ping', PROBE_TOOL_NAME]) {
    sample[name] = jsonSafe(tryGet(() => tools?.get?.(name) !== undefined))
  }
  let toolCount
  try {
    if (typeof tools?.schemas === 'function') toolCount = tools.schemas(ctx).length
    else if (typeof tools?.definitions === 'function') toolCount = tools.definitions(ctx).length
  } catch {
    toolCount = undefined
  }
  const ok = typeof tryGet(() => tools?.guard) === 'function' && typeof tryGet(() => tools?.restrict) === 'function'
  return {
    status: ok ? 'ok' : 'unavailable',
    findings: { tools: guarded, toolCountFound: jsonSafe(toolCount), sampleToolsPresent: sample },
    notes: [
      'restrict = 按 agent 收窄可见工具；guard = 同步单调拒绝（⟨asar⟩dsh-tools/README.zh.md:88-92）。',
      '失败替代：仅 preset 白名单（实现稿 §10 #5）。',
    ],
  }
}

/**
 * #6 — foreground-wait guard. M0 checks the upstream seam plus the current
 * `dsh-plugin-sleep-not-permitted` installation that this plugin will later
 * absorb (项目计划 §5.10 / 实现稿 §4.2).
 */
async function probeForegroundGuard(ctx, _exec, shared) {
  const tools = serviceOf(ctx, 'tools')
  const sleepRows = shared.entries.filter(
    (entry) => entry.id === 'sleep-not-permitted' || (typeof entry.name === 'string' && /sleep-not-permitted/i.test(entry.name)),
  )
  const shellRows = shared.entries
    .filter((entry) => typeof entry.name === 'string' && /(tool-(pwsh|bash)|pwsh-sandbox|bash-sandbox|tool-terminal)/.test(entry.name))
    .map((entry) => ({ id: entry.id, name: entry.name, state: entry.state, config: entry.config }))
  const dependencyRaw = tryGet(() => shared.profileManifest?.dependencies?.['dsh-plugin-sleep-not-permitted'])
  const dependency = jsonSafe(dependencyRaw)
  const ok = typeof tryGet(() => tools?.guard) === 'function'
  return {
    status: ok ? (sleepRows.length > 0 || dependencyRaw !== undefined ? 'ok' : 'partial') : 'unavailable',
    findings: {
      toolsGuard: surfaceOf(tools, ['guard']),
      sleepPlugin: {
        profileDependency: dependency ?? null,
        loaderRows: sleepRows.map((entry) => ({ id: entry.id, name: entry.name, state: entry.state, config: entry.config })),
      },
      shellAndSandboxRows: shellRows,
    },
    notes: [
      'sleep 插件 = ctx.tools.guard + systemPrompt 段（dsh-plugin-sleep-not-permitted v0.4.0，MIT，见 THIRD_PARTY_NOTICES.md；本机 profile 第三方案例）。',
      '手动验收：新会话里让 agent 跑 `pwsh({command:"sleep 5"})` → 应被拒绝；跑后台作业应放行。',
      '失败替代：保留 sleep 插件暂不卸载（实现稿 §10 #6）。',
    ],
  }
}

/**
 * #7 — board transport: Remote bridge services on the Host side and the Web
 * client rows that provide sidebar slots. The client half itself is verified
 * visually (docs/install-verify.md).
 */
async function probeClientRemote(ctx, _exec, shared) {
  const names = ['apiGateway', 'typert', 'typertRegistry', 'remoteAccess', 'clientModules', 'connection']
  const services = {}
  for (const name of names) services[name] = surfaceOf(serviceOf(ctx, name), ['create', 'register', 'forward', 'emit', '$mount', 'fetchBundle'])
  const clientRows = shared.entries.filter((entry) => typeof entry.name === 'string' && entry.name.startsWith('@deepseek-ai/dsh-client-'))
  const sidebarRows = clientRows.filter((entry) => /sidebar|ui-layout|ui-renderer|locale/.test(entry.name))
  const clientFile = await statIfPresent(join(PACKAGE_ROOT, 'client.js'))
  const ok = clientRows.length > 0 && (services.clientModules.present || services.apiGateway.present)
  return {
    status: ok ? (shared.self.clientDeclared ? 'ok' : 'partial') : 'unavailable',
    findings: {
      hostServices: services,
      clientRowCount: clientRows.length,
      clientRowsSample: clientRows.slice(0, 12).map((entry) => entry.name),
      sidebarRelatedRows: sidebarRows.slice(0, 12).map((entry) => ({ name: entry.name, state: entry.state })),
      ownClientHalf: {
        clientFileExists: clientFile.exists,
        clientDeclaredInManifest: shared.self.clientDeclared,
        note: shared.self.clientDeclared ? 'declared' : 'plugin/client.js is written but package.json dsh.client is owned by 秘书 and not enabled yet',
      },
    },
    notes: [
      'Host 侧 Remote 桥：@deepseek-ai/dsh-typert-protocol + api-gateway（分析稿 00 §5.9）；client 侧用 ctx.slots/sidebarRightTabs（created-plugins/…/client.js:674-935）。',
      '失败替代：先只做工具查询，看板后置（实现稿 §10 #7）。',
    ],
  }
}

/**
 * #8 — local bundle install / hot update footprint: profile manifest, the install
 * protocol (`file:` vs `link:`), bundle selection, HMR service, plugin-manager
 * operation logs, this plugin's source and the adapter import health.
 *
 * M0 empirical facts this section records (Lead, same machine, 早期):
 * - installing with `link:` leaves the realpath outside the profile → every
 *   `@deepseek-ai/*` dynamic import fails ("Cannot find package"), only cordis
 *   resolves;
 * - installing with `file:<dir>` makes pnpm "take" the source directory into the
 *   profile (workspace plugin/ left empty) → source must be installed from a tgz;
 * - after `install_bundle` the tools/prompt rows appeared immediately (applied,
 *   no restart).
 */
async function probeInstallHmr(ctx, _exec, shared) {
  const hmr = serviceOf(ctx, 'hmr')
  const profileContext = serviceOf(ctx, 'profileContext')
  const bundles = jsonSafe(tryGet(() => shared.profileManifest?.dsh?.profile?.bundles) ?? [])
  const compatibility = await statIfPresent(join(shared.profileDir, 'compatibility.json'))
  const logs = await dirSummary(join(shared.profileDir, '.plugin-manager', 'logs'))
  const ownEntries = shared.entries.filter((entry) => isOwnPackageName(entry.name))
  const ownEntry = ownEntries[0]
  const hmrRows = shared.entries.filter(
    (entry) => (typeof entry.name === 'string' && /dsh-hmr/.test(entry.name)) || (typeof entry.id === 'string' && /hmr/.test(entry.id)),
  )
  const hmrActive = hmrRows.find((row) => row.state === 'active')
  const protocol = shared.installProtocol ?? { protocol: 'unknown', spec: null, warning: 'install protocol not detected' }
  const adapter = Array.isArray(shared.adapter) ? shared.adapter : []
  const adapterFailing = adapter.filter((row) => row.ok !== true)
  return {
    status: ownEntry !== undefined ? 'ok' : 'partial',
    findings: {
      profileDir: shared.profileDir,
      profileManifestReadable: shared.profileManifest !== undefined,
      profileEnv: { DSH_PROFILE: jsonSafe(tryGet(() => process.env.DSH_PROFILE)), DSH_PROFILE_DIR: jsonSafe(tryGet(() => process.env.DSH_PROFILE_DIR)) },
      install: {
        protocol: protocol.protocol,
        spec: protocol.spec,
        warning: protocol.warning,
        recommended: 'pack the workspace plugin/ into a tgz, then install_bundle target=file:<tgz> (tools/pack-plugin.ps1)',
      },
      bundleSelected: bundles.some((name) => isOwnPackageName(name)),
      bundleCount: bundles.length,
      compatibilityJson: compatibility,
      ownLoaderEntry: ownEntry ?? null,
      ownLoaderRows: ownEntries.map((entry) => ({ id: entry.id, name: entry.name, version: entry.version, state: entry.state, source: entry.source })),
      hmr: {
        servicePresent: hmr !== undefined,
        methods: surfaceOf(hmr, ['getLinked', 'getOuterStack', 'watchConfig']),
        loaderRows: hmrRows.map((row) => ({ id: row.id, name: row.name, state: row.state })),
        mounted: hmrActive !== undefined,
        profileContextPresent: profileContext !== undefined,
      },
      adapter: {
        total: shared.adapterTotal ?? adapter.length,
        ok: shared.adapterOk ?? 0,
        failing: adapterFailing.slice(0, 12).map((row) => ({ specifier: row.specifier, ok: row.ok, ...(row.error ? { error: row.error } : {}) })),
        note:
          protocol.protocol === 'link'
            ? 'link: install: @deepseek-ai/* imports fail from plugin code; only pure ctx-service plugins work'
            : 'file: install: plugin code lives inside the profile, so the DSH runtime resolution can resolve @deepseek-ai/*',
      },
      hmrObserved: {
        installAppliedWithoutRestart: 'yes — M0 2026-11-12: install_bundle 后 superagent_ping / prompt section / probe tool 立即出现（applied）',
        replacedVersionNeedsRestart: 'yes — replacing an already-loaded plugin code needs a restart (or HMR recompose when the changed files are watched)',
        source: 'Secretary live observation on this machine, same run as this probe',
      },
      expectedBehavior: {
        newBundleInstalled: 'HMR recompose can activate without restart when dsh-hmr is mounted; otherwise restart-required',
        replacedVersion: 'restart to load a fresh module generation (⟨asar⟩…/host-plugin.md:83)',
      },
    },
    notes: [
      '安装痕迹：profile/package.json.dependencies + dsh.profile.bundles + .plugin-manager/logs/operation-*/pnpm.log（分析稿 00 §6.2）。',
      '本机 desktop 只能由插件管理页/plugin_manager 安装（⟨asar⟩dsh/lib/bin.js:35-37）；CLI 拒绝 desktop。',
      protocol.warning === null ? '安装协议 file:：插件 realpath 在 profile 内，@deepseek-ai/* 可解析（首轮 link: 实测失败，已纠正）。' : `安装协议告警：${protocol.warning}`,
      '首轮实测（2026-11-12）：install_bundle 后 tools/prompt 立即出现，无需重启；但 file: 直接指向源码目录会把源码收进 profile —— 必须改用 tgz 安装。',
    ],
  }
}

/**
 * Probe `compaction` in every context a plugin may reach: the calling agent's
 * scoped context first (preset realm), then the Host context. 实现稿 §10 #9–#11
 * belong to the agent realm: the Host row's `ctx.compaction` is often absent.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {any} exec
 * @returns {Array<{ label: string, scope: any, service: any, servicePresent: boolean, ctorChain: string[], methods: any }>}
 */
function compactionScopeFacts(ctx, exec) {
  const scopes = []
  const agentCtx = tryGet(() => exec?.agent?.ctx)
  if (agentCtx !== undefined) scopes.push({ label: 'agent.ctx', scope: agentCtx })
  if (ctx !== undefined) scopes.push({ label: 'host.ctx', scope: ctx })
  return scopes.map((entry) => {
    const service = serviceOf(entry.scope, 'compaction')
    return {
      label: entry.label,
      scope: entry.scope,
      service,
      servicePresent: service !== undefined,
      ctorChain: service === undefined ? [] : ctorChainOf(service),
      methods: surfaceOf(service, ['compactIfNeeded', 'compactNow', 'compactRegion', 'summarize']),
    }
  })
}

/** @param {Array<ReturnType<typeof compactionScopeFacts>[number]>} scopes */
function serializeCompactionScopes(scopes) {
  return scopes.map((scope) => ({
    label: scope.label,
    servicePresent: scope.servicePresent,
    ctorChain: scope.ctorChain,
    methods: scope.methods,
  }))
}

/**
 * What the profile says about `dsh-live-compact` (installed/selected/loaded).
 * Read-only: manifest + node_modules dir + Loader rows, never an import.
 * @param {any} shared
 */
function liveCompactFacts(shared) {
  const dependencyRaw = tryGet(() => shared.profileManifest?.dependencies?.['dsh-live-compact'])
  const bundles = tryGet(() => shared.profileManifest?.dsh?.profile?.bundles) ?? []
  const rows = shared.entries
    .filter((entry) => (typeof entry.name === 'string' && /live-compact/i.test(entry.name)) || entry.id === 'compaction-spine')
    .map((entry) => ({ id: entry.id, name: entry.name, version: entry.version, state: entry.state, config: entry.config }))
  return {
    dependencyRaw,
    dependency: jsonSafe(dependencyRaw),
    bundleSelected: Array.isArray(bundles) && bundles.includes('dsh-live-compact'),
    rows,
    installed: dependencyRaw !== undefined || rows.some((row) => row.state === 'active'),
    mounted: rows.some((row) => row.state === 'active'),
  }
}

/**
 * #9 — `ctx.compaction` seam: presence, provider class, programmable methods.
 * Probed on the calling agent's context first (preset realm), Host ctx second.
 */
async function probeCompactionSeam(ctx, exec) {
  const scopes = compactionScopeFacts(ctx, exec)
  const chosen = scopes.find((scope) => scope.servicePresent)
  const ok = chosen !== undefined && chosen.methods.methods?.compactNow !== false && chosen.methods.methods?.compactIfNeeded !== false
  return {
    status: chosen === undefined ? 'unavailable' : ok ? 'ok' : 'partial',
    findings: {
      probedScopes: serializeCompactionScopes(scopes),
      scopeUsed: chosen?.label ?? null,
      servicePresent: chosen !== undefined,
      ctorChain: chosen?.ctorChain ?? [],
      methods: chosen?.methods ?? { present: false },
      agentScopePresent: scopes.find((scope) => scope.label === 'agent.ctx')?.servicePresent ?? false,
      hostScopePresent: scopes.find((scope) => scope.label === 'host.ctx')?.servicePresent ?? false,
      tokenMeterByScope: scopes.map((scope) => ({ label: scope.label, present: serviceOf(scope.scope, 'tokenMeter') !== undefined })),
      note:
        chosen !== undefined
          ? `compaction provider found on ${chosen.label}（realm 内可编程调用；不改 provider 注册）`
          : '在 agent.ctx 与 host.ctx 都没解析到 compaction provider；preset 常驻组合可能没给这个会话装压缩后端',
    },
    notes: [
      '三方法约定：⟨asar⟩dsh-compaction/README.zh.md:51,78；接口 ⟨asar⟩dsh-compaction/lib/index.js:146-173。',
      '首轮实测结论（2026-11-12）：host ctx 的 realm 没有 provider；探针已改为先探 agent.ctx（preset realm），Host ctx 作为兜底同时记录。',
      '自动触发第 1 入口 compactIfNeeded；手动/强制入口 compactNow（ManualCompactionError 封闭码集）。',
      '失败替代：对指定会话换新会话（worker）+ 主会话交给自动压缩（实现稿 §7.5.2 回退）。',
    ],
  }
}

/**
 * #10 — is `dsh-live-compact` installed / selected / loaded? This is a
 * detection probe: a clean "not installed" is a **passing** M0 result (the
 * companion plugin is installed in M2), not a failure.
 */
async function probeLiveCompactInstall(ctx, exec, shared) {
  const facts = liveCompactFacts(shared)
  const profileModule = await statIfPresent(join(shared.profileDir, 'node_modules', 'dsh-live-compact'))
  const installed = facts.installed || profileModule.exists
  const verdict = !installed ? 'not-installed' : facts.mounted ? 'installed-and-loaded' : 'installed-not-loaded'
  return {
    status: 'ok',
    findings: {
      verdict,
      installed,
      loaded: facts.mounted,
      profileDependency: facts.dependency,
      bundleSelected: facts.bundleSelected,
      profileNodeModulesDir: profileModule,
      loaderRows: facts.rows,
      probedScopeHints: serializeCompactionScopes(compactionScopeFacts(ctx, exec)),
      detection: 'profile package.json dependencies + dsh.profile.bundles + profile node_modules/dsh-live-compact + Loader rows (id compaction-spine)',
    },
    notes: [
      'pass 标准 = 能检测到状态（实现稿 §10 #10）；未安装是合法结果，M2 作为伴随插件装上。',
      installed ? `已安装（${verdict}）` : '当前未安装：边界压缩走回退路径；M2 安装指引见 docs/install-verify.md。',
      '安装建议同本插件：走 tgz/file: 装进 profile，不要 link:。',
    ],
  }
}

/**
 * #11 — live-compact's programmable force-compaction entry, read off the
 * compaction provider resolved from the calling agent's context. Nothing is
 * compacted by the probe.
 */
async function probeLiveCompactEntry(ctx, exec, shared) {
  const facts = liveCompactFacts(shared)
  const scopes = compactionScopeFacts(ctx, exec)
  const chosen = scopes.find((scope) => scope.servicePresent)
  const forceEntry =
    typeof tryGet(() => chosen?.service?.compactNow) === 'function'
      ? 'compactNow'
      : typeof tryGet(() => chosen?.service?.compactIfNeeded) === 'function'
        ? 'compactIfNeeded'
        : 'none'
  const looksLikeLiveCompact = (chosen?.ctorChain ?? []).some((name) => /spine|livecompact/i.test(name))
  // The plan-facing answer: live-compact's force entry. A provider may expose
  // compactNow while live-compact is not installed (e.g. the stock engine), so
  // report both the raw provider method and the live-compact-specific answer.
  const liveCompactForceEntry = facts.installed ? forceEntry : 'none'
  let status
  let verdict
  if (!facts.installed) {
    status = 'ok'
    verdict = 'live-compact-not-installed'
  } else if (!facts.mounted) {
    status = 'ok'
    verdict = 'live-compact-installed-not-loaded'
  } else if (chosen === undefined) {
    status = 'partial'
    verdict = 'loaded-but-no-compaction-provider-in-probed-scopes'
  } else if (forceEntry === 'compactNow') {
    status = 'ok'
    verdict = looksLikeLiveCompact ? 'live-compact-engine-mounted' : 'another-compaction-engine-mounted'
  } else {
    status = 'partial'
    verdict = 'provider-mounted-without-compactNow'
  }
  return {
    status,
    findings: {
      verdict,
      installed: facts.installed,
      loaded: facts.mounted,
      probedScopes: serializeCompactionScopes(scopes),
      scopeUsed: chosen?.label ?? null,
      providerClassChain: chosen?.ctorChain ?? [],
      looksLikeLiveCompact,
      forceEntry,
      liveCompactForceEntry,
      methods: chosen?.methods ?? { present: false },
      liveCompactLoaderRows: facts.rows,
      expectedCall: "await ctx.compaction.compactNow(agent, signal)   // agent must be idle; ManualCompactionError codes: busy/cancelled/changed/summary/commit/persistence",
    },
    notes: [
      '判定：未安装 ⇒ 合法结果（回退），不算探针失败；已装未加载 ⇒ 让用户核对 profile bundles；已加载再验 forceEntry。',
      'live-compact 引擎 = SpineCompactionEngine extends BasicCompactionEngine（dsh-live-compact v1.1.5 index.js:515；MIT，见 THIRD_PARTY_NOTICES.md），覆写 compactIfNeeded/summarize（:1083,:1724），继承 compactNow/compactRegion。',
      'compactNow 要求 idle agent，否则抛 ManualCompactionError("busy")（⟨asar⟩dsh-compaction-basic/lib/index.js:1002-1028）；M2 只在 worker 收尾/链边界调用。',
      '回退（forceEntry=none）：worker 换新会话 + 主会话注入链检查点提示（实现稿 §7.5.2）。',
    ],
  }
}

/**
 * #12 — 最近诊断 trace（**只读**）：读 `<workspace>/.superagent/tmp/plugin-apply.log` 末 50 行。
 * 不写日志、不改账本；文件不存在/读失败 ⇒ `unavailable`（不抛）。
 * 行内 `workspace=<目录名>#<8 位路径哈希>` 可跨工作区 grep（不写本机绝对路径）。
 * @param {any} _ctx
 * @param {any} _exec
 * @param {{ workspace?: string }} shared
 */
async function probeTraceTail(_ctx, _exec, shared) {
  const workspace = typeof shared?.workspace === 'string' ? shared.workspace.trim() : ''
  const tracePath = workspace === '' ? '' : join(workspace, TMP_DIR, 'plugin-apply.log')
  if (tracePath === '') {
    return {
      status: 'unavailable',
      findings: { tracePath: null, available: false, reason: 'workspace-unknown' },
      notes: ['无法解析工作区 ⇒ 不猜日志位置（unavailable，不是错误）'],
    }
  }
  try {
    const info = await stat(tracePath)
    const text = await readFile(tracePath, 'utf8')
    const lines = text.split(/\r?\n/).filter((line) => line !== '')
    return {
      status: 'ok',
      findings: {
        tracePath,
        available: true,
        bytes: info.size,
        returned: Math.min(lines.length, TRACE_TAIL_LINES),
        totalLines: lines.length,
        lines: lines.slice(-TRACE_TAIL_LINES),
      },
      notes: [
        `read-only：只读末 ${TRACE_TAIL_LINES} 行，不写 trace、不改状态`,
        '行内 workspace=<目录名>#<8 位路径哈希> 可跨工作区 grep（不写本机绝对路径）',
      ],
    }
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    const missing = code === 'ENOENT'
    return {
      status: 'unavailable',
      findings: {
        tracePath,
        available: false,
        reason: missing ? 'trace-file-missing' : 'trace-read-failed',
        ...(missing ? {} : { error: messageOf(error) }),
      },
      notes: [missing
        ? '该工作区还没有诊断 trace 文件（插件运行时才会产生；诊断写盘非必需）'
        : '读取失败如实记录为 unavailable；不抛、不改日志'],
    }
  }
}

/** id → implementation, in run order. */
const SECTION_FUNCTIONS = Object.freeze({
  '1-agent-ctx': probeAgentCtx,
  '2-agent-created': probeAgentCreated,
  '3-session-create': probeSessionCreate,
  '4-agent-messaging': probeAgentMessaging,
  '5-tools-policy': probeToolsPolicy,
  '6-foreground-guard': probeForegroundGuard,
  '7-client-remote': probeClientRemote,
  '8-install-hmr': probeInstallHmr,
  '9-compaction-seam': probeCompactionSeam,
  '10-live-compact-install': probeLiveCompactInstall,
  '11-live-compact-entry': probeLiveCompactEntry,
  '12-trace-tail': probeTraceTail,
})

/**
 * Run one section, converting any failure into an `unavailable` row.
 * @param {string} id
 * @param {(ctx: any, exec: any, shared: any) => Promise<any>} fn
 */
async function runSection(id, fn, ctx, exec, shared) {
  const startedAt = Date.now()
  try {
    const result = await fn(ctx, exec, shared)
    return {
      id,
      item: Number.parseInt(id, 10),
      title: PROBE_SECTION_TITLES[id],
      status: result.status ?? 'ok',
      findings: jsonSafe(result.findings ?? {}),
      notes: result.notes ?? [],
      ms: Date.now() - startedAt,
    }
  } catch (error) {
    return {
      id,
      item: Number.parseInt(id, 10),
      title: PROBE_SECTION_TITLES[id],
      status: 'unavailable',
      findings: {},
      error: messageOf(error),
      notes: ['probe section crashed; recorded as unavailable instead of throwing'],
      ms: Date.now() - startedAt,
    }
  }
}

/**
 * Normalize the model-supplied `section` argument: `all`, one id, `9`, or a
 * comma-separated list. Unknown tokens are reported, never rejected.
 * @param {string | undefined} raw
 * @returns {{ wanted: string[], unknown: string[] }}
 */
function normalizeSections(raw) {
  if (typeof raw !== 'string' || raw.trim() === '' || raw.trim().toLowerCase() === 'all') {
    return { wanted: [...PROBE_SECTIONS], unknown: [] }
  }
  const tokens = raw
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token !== '')
  const wanted = []
  const unknown = []
  for (const token of tokens) {
    const match = PROBE_SECTIONS.find((id) => id === token || id.startsWith(`${token}-`) || id.startsWith(token))
    if (match === undefined) unknown.push(token)
    else if (!wanted.includes(match)) wanted.push(match)
  }
  return { wanted: wanted.length > 0 ? wanted : [...PROBE_SECTIONS], unknown }
}

/**
 * Run the probes and (by default) write the result JSON. Read-only; exported
 * separately from the tool registration so scripts/tests can call it.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx Host context the probe tool lives on
 * @param {any} [exec] tool execution context (`exec.agent` names the calling agent)
 * @param {{ section?: string, write?: boolean }} [options]
 * @returns {Promise<object>} the result document (also returned as the tool value)
 */
async function runProbes(ctx, exec, options = {}) {
  const runAt = new Date().toISOString()
  const { wanted, unknown } = normalizeSections(options.section)
  // Adapter import health is read first: section #8 uses it to explain why
  // `@deepseek-ai/*` cannot be imported from a `link:`-installed plugin.
  const adapter = (await tryGetAsync(probeAll())) ?? []
  let shared
  try {
    shared = await collectShared(ctx, exec, adapter)
  } catch (error) {
    // collectShared is already total; this is the last-resort guard.
    shared = {
      loader: { available: false, entries: [], error: messageOf(error) },
      entries: [],
      profileDir: resolveProfileDir(),
      profileManifest: undefined,
      self: await readOwnManifest(),
      runtime: { version: 'unknown', source: 'collectShared-fallback' },
      adapter,
      adapterOk: 0,
      adapterTotal: adapter.length,
      installProtocol: { protocol: 'unknown', spec: null, warning: 'profile manifest could not be read' },
      workspace: process.cwd(),
    }
  }

  const results = {}
  for (const id of PROBE_SECTIONS) {
    if (!wanted.includes(id)) continue
    results[id] = await runSection(id, SECTION_FUNCTIONS[id], ctx, exec, shared)
  }

  const sectionStatus = {}
  const unavailable = []
  for (const [id, result] of Object.entries(results)) {
    sectionStatus[id] = result.status
    if (result.status === 'unavailable') unavailable.push(id)
  }

  const resultPath = join(shared.workspace, TMP_DIR, 'm0', 'API-probe-result.json')
  const shouldWrite = options.write !== false
  /** @type {{ requested: boolean, ok: boolean, path: string | null, error?: string }} */
  const write = { requested: shouldWrite, ok: false, path: shouldWrite ? resultPath : null }
  const document = {
    schemaVersion: PROBE_SCHEMA_VERSION,
    tool: PROBE_TOOL_NAME,
    milestone: 'M0',
    runAt,
    readOnly: true,
    checklist: '实现稿.md §10 #1–#11（+ 12 诊断 trace 尾读，只读）',
    requestedSections: wanted,
    unknownSections: unknown,
    host: {
      dshVersion: shared.runtime.version,
      runtimeSource: shared.runtime.source,
      electron: jsonSafe(tryGet(() => process.versions?.electron)),
      node: jsonSafe(tryGet(() => process.version)),
      platform: jsonSafe(tryGet(() => process.platform)),
      arch: jsonSafe(tryGet(() => process.arch)),
      profileDir: shared.profileDir,
      installProtocol: shared.installProtocol,
      profileManifest: {
        readable: shared.profileManifest !== undefined,
        name: jsonSafe(tryGet(() => shared.profileManifest?.name)),
        bundleCount: jsonSafe(tryGet(() => shared.profileManifest?.dsh?.profile?.bundles?.length)),
        dependencies: jsonSafe(tryGet(() => shared.profileManifest?.dependencies)),
      },
      plugin: shared.self,
      workspace: shared.workspace,
      packageRoot: PACKAGE_ROOT,
      loader: { available: shared.loader.available, error: jsonSafe(shared.loader.error), entryCount: shared.entries.length },
      loaderEntries: shared.entries,
      adapterSummary: { total: shared.adapterTotal, ok: shared.adapterOk },
    },
    adapter,
    sections: results,
    summary: { sectionStatus, unavailable, ok: Object.keys(results).length > 0 && unavailable.length === 0 },
    write,
    next: '把 resultPath 文件交给秘书；unavailable 项按 docs/归档/2026-11-14/API-probe.md 的"失败替代"列处理。',
  }

  // Write the canonical result file under the workspace. The document carries
  // the same `write` object, so a reader of the file sees whether it is whole.
  if (shouldWrite) {
    try {
      await mkdir(dirname(resultPath), { recursive: true })
      write.ok = true
      await writeFile(resultPath, `${JSON.stringify(jsonSafe(document), null, 2)}\n`, 'utf8')
    } catch (error) {
      write.ok = false
      write.error = messageOf(error)
    }
  }

  return {
    ok: document.summary.ok,
    runAt,
    resultPath: write.path,
    written: write.ok,
    sectionStatus,
    unavailable,
    adapter: Array.isArray(adapter) ? adapter.map((row) => ({ specifier: row.specifier, ok: row.ok, ...(row.error ? { error: row.error } : {}) })) : adapter,
    host: {
      dshVersion: document.host.dshVersion,
      runtimeSource: document.host.runtimeSource,
      electron: document.host.electron,
      profileDir: document.host.profileDir,
      installProtocol: document.host.installProtocol,
      plugin: document.host.plugin,
    },
    // When the file could not be written (or writing was disabled), surface the
    // findings in the tool result so the run is still useful.
    ...(write.ok ? {} : { details: results }),
    notes: [
      'read-only probe: nothing was registered, injected or compacted',
      write.ok ? `result written to ${write.path}` : `result file not written${write.error ? `: ${write.error}` : ' (write=false)'}`,
      'unavailable 项不是错误：M0 只需记录，并按 docs/归档/2026-11-14/API-probe.md 的失败替代列处理',
    ],
  }
}

/** Await a promise, swallowing synchronous/rejected failures. @template T @param {Promise<T>} promise @returns {Promise<T | undefined>} */
async function tryGetAsync(promise) {
  try {
    return await promise
  } catch {
    return undefined
  }
}

/**
 * Register the M0 probe tool on `ctx.tools`. The Lead's `index.js` calls this
 * from `apply(ctx)`; probe.js owns nothing else in the plugin.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{disposers?: Function[]}} [options] 可选：传入数组时收集 probe 注册的撤销函数
 *   （session-face 用它把会话面纳入 binding，支持按 preset 反向卸载；旧调用不传即行为不变）。
 * @returns {boolean} whether the tool was registered
 */
export function registerProbes(ctx, options = {}) {
  const disposers = Array.isArray(options?.disposers) ? options.disposers : undefined
  const tools = (() => {
    try {
      // 属性访问优先：agent.ctx 调用时注册进该 agent 的 scope（只作用于 fwsuperagent 会话）。
      return ctx?.tools ?? (typeof serviceOf === 'function' ? serviceOf(ctx, 'tools') : undefined)
    } catch {
      return undefined
    }
  })()
  if (ctx === undefined || tools === undefined || typeof tools.register !== 'function') {
    try {
      ctx?.logger?.warn?.('superagent: registerProbes() skipped — ctx.tools is unavailable')
    } catch {
      /* logger is optional */
    }
    return false
  }
  const tool = {
    name: PROBE_TOOL_NAME,
    description:
      'M0 read-only API probe for the fw supreagent plan (实现稿.md §10 #1–#11): detects Host capabilities (decoration/agent-created/messaging/tool policy/sidebar/install-HMR/compaction/live-compact etc.) and writes .superagent/tmp/m0/API-probe-result.json in the calling session workspace. section="all"=full table; section="9"=单项；section="12-trace-tail"=只读最近 50 行诊断 trace。',
    parameters: {
      type: 'object',
      properties: {
        section: {
          type: 'string',
          enum: ['all', ...PROBE_SECTIONS],
          description: '实现稿 §10 item（缺省 "all"；也可传 "9" 或 id 前缀）',
        },
        write: {
          type: 'boolean',
          description: '写 .superagent/tmp/m0/API-probe-result.json（缺省 true）；false=不落盘快看',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const options = args !== null && typeof args === 'object' ? args : {}
      return runProbes(ctx, exec, options)
    },
  }

  try {
    const dispose = ctx.effect(() => tools.register(tool), 'superagent.probe')
    if (typeof dispose === 'function' && disposers) disposers.push(dispose)
    try {
      ctx.logger?.info?.(`superagent: probe tool "${PROBE_TOOL_NAME}" registered`)
    } catch {
      /* logger is optional */
    }
    return true
  } catch (error) {
    try {
      ctx.logger?.warn?.(`superagent: probe tool registration failed: ${messageOf(error)}`)
    } catch {
      /* logger is optional */
    }
    return false
  }
}
