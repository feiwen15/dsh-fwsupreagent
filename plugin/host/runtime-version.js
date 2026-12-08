/**
 * runtime-version.js — 早期版本 / 0.6.47 Ring1 V1
 *
 * DSH 版本探测链的**单一实现**（probe 同源）：
 *  - `superagent_probe`（`host/probe.js` #1 `host.dshVersion` / `host.runtimeSource`）与
 * 提示词分层 env 版本校验/注入（`host/prompt-layers.js` 的 env 头 `dshVersion` 比对）必须读
 *    **同一个真实版本锚点**；否则 `~/.dsh/dsh-runtimes/<runtime>/runtime.json` 的滞后
 *    `desktopVersion` 会让 env 层误报「需复核 env」。
 *  - 早期 实测：DSH `0.2.2-rc.5` 已运行（`superagent_probe` host.dshVersion 与 app.asar 均 rc.5），
 * 而 runtime.json 仍写 `desktopVersion=0.2.2-rc.3`（宿主元数据滞后）⇒ runtime.json 只在
 *    probe 链全部拿不到时作 fallback（见 `prompt-layers.readDshVersion`）。
 *
 * 探测链（与 `probe.js` 原 `resolveRuntimeVersion` 完全同序抽出，避免 probe ⇄ prompt-layers 循环依赖）：
 *  1) `pluginPackages.packageOf('@deepseek-ai/dsh-app-boot', source)`（loader row 的包版本）；
 *  2) 任一 mounted 第一方 `@deepseek-ai/*` row 的包版本；
 *  3) Electron `<resourcesPath>/app.asar/dsh/node_modules/@deepseek-ai/dsh/package.json`（只读）；
 *  4) `process.env.DSH_VERSION`；
 *  5) `'unknown'`（⛔ 不编造版本）。
 *
 * 进程内版本恒定：`index.js` 在 apply 时解析一次并 `setDetectedRuntimeVersion` 缓存，
 * 供 env/habits 分层校验、注入块、看板/status 只读视图共用（`dshVersionSource` 如实反映来源）。
 *
 * 零 `@deepseek-ai/*` 静态 import（`adapter.serviceOf` 只读 ctx 服务，不加载上游包）。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { serviceOf } from '../adapter.js'

/** 探测不到时的如实占位（⛔ 不编造）。 */
export const RUNTIME_VERSION_UNKNOWN = 'unknown'
/** 探测来源标签（与 probe 历史输出保持同一字符串口径）。 */
export const RUNTIME_VERSION_SOURCE = Object.freeze({
  APP_BOOT: 'pluginPackages:app-boot',
  APP_ASAR: 'electron-resources/app.asar',
  ENV: 'env:DSH_VERSION',
  UNKNOWN: 'unknown',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
/** 安全取值（永不抛）。 */
function tryGet(fn) {
  try {
    return fn()
  } catch {
    return undefined
  }
}

/** 本进程已解析的版本快照（`{version, source}`；未知不缓存）。 */
let detectedRuntime = null

/**
 * 探测链实现（同步；纯读取，永不抛）。
 *
 * @param {{pluginPackages?: object, entries?: Array<{name?: string, source?: string}>,
 *   resourcesPath?: string, envVersion?: string, readFileSync?: Function}} [deps]
 *   pluginPackages：cordis `pluginPackages` 服务（`packageOf(name, source) -> {version}`）；
 *   entries：loader row 序列化数组（`{name, source}`，与 probe `serializeEntry` 同形）；
 *   resourcesPath：Electron `process.resourcesPath` 覆盖（测试/离线脚本可注入）；
 *   envVersion：`process.env.DSH_VERSION` 覆盖（测试可注入）；
 *   readFileSync：文件读取覆盖（Electron 的 fs 能直读 app.asar，裸 Node 不能 ⇒ 离线脚本可注入
 *   asar-aware reader 复用同一链读真实 app.asar 内容）。
 * @returns {{version: string, source: string}}
 */
export function resolveRuntimeVersionSync(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readFileSyncFn = typeof d.readFileSync === 'function' ? d.readFileSync : readFileSync
  const pluginPackages = d.pluginPackages
  const versionOf = (name, source) => {
    const version = tryGet(() => pluginPackages?.packageOf?.(name, source)?.version)
    return textOf(version) !== '' ? version : undefined
  }
  const entries = Array.isArray(d.entries) ? d.entries : []
  // 1) app-boot row 优先（app-boot 的版本即发行版版本）。
  const appBoot = entries.find((entry) => isObject(entry) && entry.name === '@deepseek-ai/dsh-app-boot')
  if (appBoot !== undefined) {
    const version = versionOf(appBoot.name, appBoot.source)
    if (version !== undefined) return { version, source: RUNTIME_VERSION_SOURCE.APP_BOOT }
  }
  // 2) 任一 mounted 第一方 row 共享同一发行版版本。
  for (const entry of entries) {
    if (isObject(entry) !== true || typeof entry.name !== 'string' || entry.name.startsWith('@deepseek-ai/') !== true) continue
    const version = versionOf(entry.name, entry.source)
    if (version !== undefined) return { version, source: `pluginPackages:${entry.name}` }
  }
  // 3) Electron：直接读 app.asar 里的 dsh package.json（只读；Host 自己的 fs 能读 asar）。
  const resourcesPath = typeof d.resourcesPath === 'string' && d.resourcesPath !== ''
    ? d.resourcesPath
    : tryGet(() => process.resourcesPath)
  if (typeof resourcesPath === 'string' && resourcesPath !== '') {
    try {
      const pkg = JSON.parse(
        readFileSyncFn(join(resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'),
      )
      if (typeof pkg.version === 'string' && pkg.version !== '') {
        return { version: pkg.version, source: RUNTIME_VERSION_SOURCE.APP_ASAR }
      }
    } catch {
      /* fall through：asar 不可读（非 Electron/路径差异）⇒ 继续兜底 */
    }
  }
  // 4) env。5) unknown（不编造）。
  const envVersion = typeof d.envVersion === 'string' ? d.envVersion : tryGet(() => process.env.DSH_VERSION)
  if (typeof envVersion === 'string' && envVersion !== '') return { version: envVersion, source: RUNTIME_VERSION_SOURCE.ENV }
  return { version: RUNTIME_VERSION_UNKNOWN, source: RUNTIME_VERSION_SOURCE.UNKNOWN }
}

/**
 * 从 Host ctx 收集探测输入（loader rows 序列化口径与 `probe.serializeEntry` 一致：
 * `entry.options.name` + `entry.parent.tree.ctx.baseUrl`）。永不为抛。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @returns {{pluginPackages: object | undefined, entries: Array<{name: string, source: string}>}}
 */
function runtimeVersionInputsOfContext(ctx) {
  const pluginPackages = serviceOf(ctx, 'pluginPackages')
  const entries = []
  try {
    const loader = (() => {
      try { return ctx?.loader } catch { return undefined }
    })() ?? serviceOf(ctx, 'loader')
    if (loader !== undefined && loader !== null && typeof loader.entries === 'function') {
      for (const entry of loader.entries()) {
        entries.push({
          name: tryGet(() => entry?.options?.name),
          source: textOf(tryGet(() => String(entry?.parent?.tree?.ctx?.baseUrl))),
        })
      }
    }
  } catch {
    /* loader 不可用 ⇒ 只用 pluginPackages/asar/env 兜底 */
  }
  return { pluginPackages, entries }
}

/**
 * ctx 版探测链（index.js apply/激活注入点调用；与 superagent_probe 同一实现）。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @returns {{version: string, source: string}}
 */
export function resolveRuntimeVersionOfContext(ctx) {
  try {
    return resolveRuntimeVersionSync(runtimeVersionInputsOfContext(ctx))
  } catch {
    return { version: RUNTIME_VERSION_UNKNOWN, source: RUNTIME_VERSION_SOURCE.UNKNOWN }
  }
}

/**
 * 缓存本进程探测结果（未知不缓存——留给读侧 fallback 链每次重试）。
 * @param {{version?: string, source?: string} | null | undefined} snapshot
 * @returns {boolean} 是否写入缓存
 */
export function setDetectedRuntimeVersion(snapshot) {
  const version = isObject(snapshot) ? textOf(snapshot.version) : ''
  if (version === '' || version === RUNTIME_VERSION_UNKNOWN) return false
  detectedRuntime = {
    version,
    source: textOf(snapshot.source) !== '' ? snapshot.source : RUNTIME_VERSION_SOURCE.UNKNOWN,
  }
  return true
}

/** 读缓存（无 ⇒ null；返回副本，防调用方改写）。 */
export function getDetectedRuntimeVersion() {
  return detectedRuntime === null ? null : { ...detectedRuntime }
}

/** 清缓存（测试隔离用；产品路径不调用）。 */
export function resetDetectedRuntimeVersion() {
  detectedRuntime = null
}
