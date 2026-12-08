/**
 * adapter.js — the single place where `@deepseek-ai/*` imports and Host-feature
 * detection live.
 *
 * Why: the plugin must keep working across DSH patch releases (0.2.x). Upstream
 * packages are resolved by the Host's runtime resolution — they are not in the
 * plugin's own node_modules — and their host services can be absent in a given
 * profile composition. Every load here is therefore *dynamic* and fail-soft: an
 * unavailable package or service yields `undefined` / a plain description, never
 * a throw.
 *
 * INSTALL PROTOCOL (M0 empirical finding, 早期):
 * - `link:` install keeps this package's realpath outside the profile, so the
 *   DSH runtime resolution does NOT cover this module and every `@deepseek-ai/*`
 *   import below fails with "Cannot find package" (only `@deepseek-ai/cordis`
 *   resolved in the M0 run).
 * - `file:`/tgz install copies the package inside the profile, where the
 *   resolution applies and these imports can succeed.
 * - Consequence: a plugin that only uses `ctx.*` services can survive `link:`;
 *   anything importing upstream modules must be installed from a tgz built by
 *   `tools/pack-plugin.mjs` (and the package's `files` list must include this
 *   file — pnpm's `file:` install filters by `files`, which is how adapter.js
 *   went missing once).
 *
 * Shape reference: dsh-live-compact v1.1.5 adapter.js:1-16 (MIT, see THIRD_PARTY_NOTICES.md) and its shell.js
 * four-level degradation (dsh-live-compact v1.1.5 shell.js:107-148; MIT, see THIRD_PARTY_NOTICES.md).
 * M0 rule: declaration/detection only — nothing here mutates a session.
 */

/** Upstream packages this plugin may need, grouped by purpose. */
export const PACKAGES = Object.freeze({
  // core seams
  cordis: '@deepseek-ai/cordis',
  tools: '@deepseek-ai/dsh-tools',
  systemPrompt: '@deepseek-ai/dsh-system-prompt',
  commands: '@deepseek-ai/dsh-commands',
  // agent / session
  agent: '@deepseek-ai/dsh-agent',
  session: '@deepseek-ai/dsh-session',
  // compaction (M2 transition + M5 own engine)
  compaction: '@deepseek-ai/dsh-compaction',
  compactionBasic: '@deepseek-ai/dsh-compaction-basic',
  // client bridge
  typert: '@deepseek-ai/dsh-typert-protocol',
  // config
  schema: '@deepseek-ai/schemastery',
  configEditor: '@deepseek-ai/dsh-config-editor',
})

/** @type {Map<string, Promise<unknown>>} specifier → pending/settled import */
const loadCache = new Map()

/**
 * Dynamically import one upstream package, once. Never throws.
 * @param {string} specifier package specifier, e.g. `@deepseek-ai/dsh-tools`
 * @returns {Promise<unknown | undefined>} the module namespace, or undefined
 */
export function load(specifier) {
  if (typeof specifier !== 'string' || specifier === '') return Promise.resolve(undefined)
  let pending = loadCache.get(specifier)
  if (pending === undefined) {
    pending = import(specifier).catch((error) => {
      // Keep the failure for `probeAll()` diagnostics; a retry in the same Host
      // generation would resolve to the same missing mapping.
      loadCache.set(`${specifier}#error`, error)
      return undefined
    })
    loadCache.set(specifier, pending)
  }
  return pending
}

/**
 * Whether one upstream package is importable from this plugin.
 * @param {string} specifier
 * @returns {Promise<boolean>}
 */
export async function has(specifier) {
  return (await load(specifier)) !== undefined
}

/**
 * Named loaders, so call sites never spell a package name.
 *
 * 宿主适配预留层（R1 死代码清理裁定，早期，授权范围-早期-早期版本.md §S）：
 * 以下具名加载器当前生产调用点为 0（生产统一走 `load()` / `probeAll()`），是**有意保留的
 * 预留接入面** —— 供宿主或未来接线按包名直接调用，避免包名散落到各调用点。全树零引用是
 * 预期状态，⛔ 不得按"死代码"删除；删除/收窄须经 lead 裁定。
 */
export const loadCordis = () => load(PACKAGES.cordis)
export const loadTools = () => load(PACKAGES.tools)
export const loadSystemPrompt = () => load(PACKAGES.systemPrompt)
export const loadCommands = () => load(PACKAGES.commands)
export const loadAgent = () => load(PACKAGES.agent)
export const loadSession = () => load(PACKAGES.session)
export const loadCompaction = () => load(PACKAGES.compaction)
export const loadCompactionBasic = () => load(PACKAGES.compactionBasic)
export const loadTypert = () => load(PACKAGES.typert)
export const loadSchema = () => load(PACKAGES.schema)
export const loadConfigEditor = () => load(PACKAGES.configEditor)

/**
 * Import every declared upstream package and report the outcome.
 * Bounded and sequential on purpose: this runs inside a model tool call.
 * @returns {Promise<Array<{ specifier: string, ok: boolean, error?: string }>>}
 */
export async function probeAll() {
  const report = []
  for (const specifier of Object.values(PACKAGES)) {
    const module = await load(specifier)
    const error = loadCache.get(`${specifier}#error`)
    report.push({
      specifier,
      ok: module !== undefined,
      ...(module === undefined && error !== undefined
        ? { error: String(error && error.message ? error.message : error) }
        : {}),
    })
  }
  return report
}

/**
 * Reset the import cache (tests / a forced re-probe after HMR).
 * 宿主适配预留层（R1 裁定：默认保留）：当前零引用，供测试/强制重探入口；⛔ 不得按死代码删除。
 */
export function resetAdapterCache() {
  loadCache.clear()
}

/**
 * Read a Cordis service without requiring an injection.
 * `ctx.get(name)` throws when the name is malformed; callers must not throw.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {string} name service name
 * @returns {unknown | undefined}
 */
export function serviceOf(ctx, name) {
  try {
    if (ctx === undefined || typeof ctx.get !== 'function') return undefined
    return ctx.get(name)
  } catch {
    return undefined
  }
}

/**
 * Whether a service is provided on this context.
 * 宿主适配预留层（R1 裁定：默认保留）：当前零引用，与 `serviceOf` 成对提供给宿主探测面；
 * ⛔ 不得按死代码删除。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {string} name
 * @returns {boolean}
 */
export function hasService(ctx, name) {
  return serviceOf(ctx, name) !== undefined
}

/**
 * Describe a service's public surface without calling it.
 * Methods include the prototype chain (Cordis services are class instances) and
 * own function properties; each entry carries an optional bounded source excerpt
 * so the probe can show the real parameter names of `create`/`compactNow`/`inject`.
 * @param {unknown} service
 * @param {{ sourceChars?: number, sources?: string[] }} [options]
 * @returns {undefined | { type: string, ctor: string, methods: Array<{ name: string, arity: number, source?: string }> }}
 */
export function describeService(service, options = {}) {
  if (service === undefined || service === null) return undefined
  const { sourceChars = 200, sources = [] } = options
  const names = new Set()
  let cursor = service
  for (let depth = 0; depth < 4 && cursor !== null && cursor !== undefined; depth += 1) {
    for (const name of Object.getOwnPropertyNames(cursor)) names.add(name)
    cursor = Object.getPrototypeOf(cursor)
  }
  const methods = []
  for (const name of [...names].sort()) {
    if (name === 'constructor') continue
    let value
    try {
      value = service[name]
    } catch {
      continue
    }
    if (typeof value !== 'function') continue
    const entry = { name, arity: value.length }
    if (sources.includes(name)) {
      try {
        entry.source = String(value).replace(/\s+/g, ' ').slice(0, sourceChars)
      } catch {
        /* non-serializable function: leave the source out */
      }
    }
    methods.push(entry)
  }
  const ctor = service.constructor && typeof service.constructor.name === 'string' ? service.constructor.name : 'unknown'
  return { type: Object.prototype.toString.call(service), ctor, methods }
}

/**
 * Describe the Cordis context surface a plugin can use for per-agent decoration.
 * Existence checks only — nothing is registered or mutated.
 * @param {import('@deepseek-ai/cordis').Context} scope an `agent.ctx` or the Host ctx
 * @param {string[]} [serviceNames] extra service names to report
 * @returns {object}
 */
export function describeContext(scope, serviceNames = []) {
  const report = {
    isContext: scope !== undefined,
    services: {},
  }
  for (const name of ['systemPrompt', 'tools', 'commands', 'compaction', 'skills', 'settings', ...serviceNames]) {
    const service = serviceOf(scope, name)
    report.services[name] = service === undefined ? { present: false } : { present: true, ...describeService(service) }
  }
  return report
}
