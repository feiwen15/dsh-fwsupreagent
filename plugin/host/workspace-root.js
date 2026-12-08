/**
 * workspace-root.js — 工作区根解析 / 工作区键归一的**单一 leaf 模块**（早期版本 R5-L）。
 *
 * 按用户要求
 *
 * 设计（对齐 `早期证据目录` §2 L + R2-12/R2-13）：
 *  - `workspaceKeyOf(value)`：**唯一**工作区比较键实现（原 ≥6 份副本收口；口径与旧
 *    `session-usage.normalizeWorkspaceKey` 对齐并补 `path.resolve`）：
 *    **入参先 trim**（空白-only ⇒ `''`：未知/不猜，对齐旧 11/12 实现；padded 值按 trim 后解析）
 *    → resolve（尽力）→ 分隔符统一 `/` → 去尾分隔符 → Windows 小写（非 Windows 保留大小写）；空/非法 ⇒ ''。
 *  - `resolveWorkspaceRoot(input)`：**唯一**根解析实现。候选优先级：
 *      ① 显式 `workspace`/`explicit`
 *      ② ctx `workingDirectory.get(session)`（= `storage.js:564 resolveWorkspace` 准口径）
 *      ③ agent session header（`cwd`/`workspace`/`workingDirectory`/`workspaceDir`；旧
 *         `m5-compaction-bridge#workspaceOf` / `m5-compaction-engine#workspaceOfAgent` /
 *         `compress-tool` 三处复制口径）
 *      ④ ctx `workingDirectory.defaultDirectory`
 *      ⑤ state 记录（`workspaceRoot`/`workspace`/`workspaceDir`）
 *      ⑥ 无 ⇒ fail-closed `''`（不猜；仅 `fallbackCwd:true` 才回 `process.cwd()`，供 storage/probe 旧契约）
 *  - `agentWorkspaceRootOf` / `sessionWorkspaceRootOf` / `serviceSessionWorkspaceOf` /
 *    `defaultWorkspaceDirectoryOf`：上述候选链的**分段 helper**——供扫描/注入/teams 等需要
 * 自定义先后顺序的调用方复用同一实现，⛔ 不再各写一份候选提取。
 *  - `resolveWorkspacePath(value)`：校验 + 绝对化（board/prompt-layers/memory 共用）。
 *  - `superagentDirOf(workspace)`：`<workspace>/.superagent`（账本根）。
 *  - `DEFAULT_ARCHIVE_DIR` / `SUPERAGENT_DIR`：根目录名**字面量单一来源**
 *    （'fw-supreagent' 旧副本 = R4-07；H2 收敛 archiveDir 时只认这里）。
 *  - 单根整合 A1（2026-12-01）：唯一根 `.superagent/` 下再分级；`ARTIFACTS_DIR` /
 *    `DEFAULT_ARCHIVE_DIR` / `DEFAULT_ARCHIVE_ASSETS_DIR` / `DEFAULT_OLD_VERSIONS_DIR` / `TMP_DIR`
 *    常量单源（archiveDir 默认 → `.superagent/artifacts/archive-docs`；旧默认存档目录名保留为
 *    `LEGACY_ARCHIVE_DIR` 兼容/迁移判定）。
 *  - `normalizeArchiveDirName(value)`：settings.archiveDir 归一/白名单**唯一实现**（纯函数、零 IO；
 *    旧 archive-store / compress-engine / m5-compaction-engine 三份副本收口）。
 *  - `archiveLayoutOf(archiveDirName)`：归档布局三路径（docs/assets/old-versions）单源。
 *
 * 硬约束：leaf（只 import `node:path`）、零 IO、永不抛；⛔ 不 import 任何 host 业务模块（防依赖环）。
 */

import { join, resolve as resolvePath } from 'node:path'

/** 账本目录名（workspace-relative；state.json/events.jsonl/settings.json 等的父目录；唯一根）。 */
export const SUPERAGENT_DIR = '.superagent'
/**
 * 插件产物子根（workspace-relative；唯一根 `.superagent/` 下的再分级目录）。
 * 工作区存档（docs/assets/old-versions）全部在此之下（A1 单根整合；迁移执行归 A4）。
 */
export const ARTIFACTS_DIR = `${SUPERAGENT_DIR}/artifacts`
/** 工作区存档目录名（workspace-relative；settings.archiveDir 可覆盖默认；默认 = `<ARTIFACTS_DIR>/archive-docs`）。 */
export const DEFAULT_ARCHIVE_DIR = `${ARTIFACTS_DIR}/archive-docs`
/** assets 子目录默认相对路径（workspace-relative；`<ARTIFACTS_DIR>/assets`）。 */
export const DEFAULT_ARCHIVE_ASSETS_DIR = `${ARTIFACTS_DIR}/assets`
/** 存档旧版本目录默认相对路径（workspace-relative；`<ARTIFACTS_DIR>/old-versions`；A2 保留扫描面预留）。 */
export const DEFAULT_OLD_VERSIONS_DIR = `${ARTIFACTS_DIR}/old-versions`
/**
 * 旧默认存档目录名（workspace-relative 可见目录；**兼容/迁移判定常量，⛔ 不再作为默认值**）。
 * 旧工作区 settings.json 显式 `archiveDir` 值继续生效（行为逐字不变）；迁移（A4）后归入 artifacts。
 */
export const LEGACY_ARCHIVE_DIR = 'fw-supreagent'
/** 插件临时产物目录名（workspace-relative；目标态 `.superagent/tmp`；A4 迁移后才切换写点，本批只定义常量）。 */
export const TMP_DIR = `${SUPERAGENT_DIR}/tmp`
/**
 * 账本归档根目录名（workspace-relative；**`.superagent/归档` 字面量单一来源**，早期版本 R8/R2-11）。
 * 多 writer 共用（ledger-archive 写 ledger/events/evidence/存档下沉 + memory 写 memory-backup +
 * artifact-retention/panel-organize 独立子目录，见 ledger-archive README「同日归档策略」）。
 * ⚠ 与 `DEFAULT_ARCHIVE_DIR`（存档根）及存档目录内 `<archiveDir>/归档/`、`.superagent/memory/归档/`、
 * `docs/归档/` 是**同名不同根**，⛔ 不可合并（R2-11）。
 */
export const SUPERAGENT_ARCHIVE_DIR = join(SUPERAGENT_DIR, '归档')
/**
 * 插件回收站根目录名（workspace-relative；**`.superagent/回收站` 字面量单一来源**，早期版本 R8/R2-10）。
 * 子目录契约（items/meta/manifest/catalog-logs）由唯一 writer/删除权模块 `session-cleanup.js` 维护；
 * artifact-retention 只读盘点回收站会话条目并委派 session-cleanup purge 删除（⛔ 不直接删）。
 */
export const SUPERAGENT_TRASH_DIR = join(SUPERAGENT_DIR, '回收站')

/** agent session header 里的工作区候选字段（旧 bridge/engine/compress-tool 复制对的顺序）。 */
const AGENT_WORKSPACE_HEADER_KEYS = Object.freeze(['cwd', 'workspace', 'workingDirectory', 'workspaceDir'])
/** state 记录里的工作区候选字段（旧票/链行 `workspaceRoot` 口径）。 */
const STATE_WORKSPACE_KEYS = Object.freeze(['workspaceRoot', 'workspace', 'workspaceDir'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * 工作区比较键（**唯一实现**；Windows 大小写不敏感 + 分隔符统一 `/` + 去尾分隔符）。
 *
 * 旧实现差异（本函数收口后统一）：
 *  - `board/index/tools-main/reference-docs`：`path.resolve` + 恒小写（非 Windows 也小写）；
 *  - `session-usage/watchdog-runner/lead-session/agents-cleanup/subagent-detection`：不 resolve、
 * 仅 Windows 小写；但两者都先 trim（`status-normalize.textOf` / 显式 `value.trim()`）⇒ 空白-only ⇒ ''。
 * 本实现 = trim + resolve + 分隔符统一 + 仅 Windows 小写（与 `session-usage.normalizeWorkspaceKey`
 * 的平台条件对齐）。所有生产调用方传入的都是绝对路径 ⇒ 语义等价；相对路径现在按 cwd 解析（更严格）。
 *
 * 早期版本 R5-L attempt2（审阅 B1 修正）：空白-only `'   '`/`'\t'` 恢复 fail-closed `''`（未知/不猜）——
 * 消费方（board 行保留 / tools-main bind 归属 / agents-cleanup 跨区判定）以 `key === ''` 表示不可判定；
 * padded 值按 trim 后 resolve（旧 11/12 实现同口径）。
 *
 * @param {unknown} value 工作区路径
 * @returns {string} 归一比较键；空/空白-only/非法 ⇒ ''
 */
export function workspaceKeyOf(value) {
  const raw = textOf(value).trim()
  if (raw === '') return ''
  let key
  try {
    key = resolvePath(raw)
  } catch {
    key = raw
  }
  try {
    key = key.replace(/\\/g, '/')
    while (key.length > 1 && key.endsWith('/')) key = key.slice(0, -1)
    return process.platform === 'win32' ? key.toLowerCase() : key
  } catch {
    return ''
  }
}

/**
 * 工作区路径校验 + 绝对化（旧 `board.js#workspacePathOf` / `prompt-layers.js#resolveWorkspacePath`
 * / `memory.js#workspaceOf` 三处同型实现的单一来源）。
 * @param {unknown} value
 * @returns {string|undefined} 绝对路径；空/非字符串/非法 ⇒ undefined（调用方决定报错口径）
 */
export function resolveWorkspacePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    return resolvePath(value.trim())
  } catch {
    return undefined
  }
}

/**
 * `<workspace>/.superagent`（账本根；旧 `storage.js#stateDirOf` 口径）。
 * 保持「workspace 原样拼接」（不 resolve）以逐字兼容 storage 旧返回值。
 * @param {unknown} workspace
 * @returns {string} 空 workspace/非法 ⇒ ''
 */
export function superagentDirOf(workspace) {
  const root = textOf(workspace)
  if (root === '') return ''
  try {
    return join(root, SUPERAGENT_DIR)
  } catch {
    return ''
  }
}

/**
 * settings.archiveDir 归一 + 隐藏目录白名单（**唯一实现**；旧 archive-store / compress-engine /
 * m5-compaction-engine 三份副本收口；纯函数、零 IO、永不抛）。
 *
 * A1 单根整合口径（`_tmp/dir-consolidate/a1-ring-plan.md` D2）：插件内容只允许写唯一根
 * `.superagent/` 之下，⛔ 不允许再出现第二个点开头根目录。规则：
 *  1) 非字符串 / trim 空 ⇒ `''`（调用方各自回默认）；
 *  2) 绝对路径（`/`、`\`、盘符、`~` 开头）⇒ `''`；
 *  3) `\` ⇒ `/`、去尾 `/`；分段后任一段为空 / `.` / `..` ⇒ `''`；
 *  4) 任一段以 `.` 开头时：仅当**首段 === `.superagent`** 且段数 ≥ 2 且其余段不以 `.` 开头
 *     且归一值**不属于 `.superagent/archive` 前缀**（`===` 或 `startsWith('.superagent/archive/')`）
 *     ⇒ 允许；否则 `''`（`.superagent/artifacts/archive-docs` 允许；裸 `.superagent`、
 *     `.superagent/archive` 及其全部子孙、`.hidden`、`.superagent/.x` 拒绝）；
 *  5) 非点开头可见相对名（旧默认/自定义目录）⇒ 原样允许（旧 settings 显式值继续生效）。
 * @param {unknown} value settings.archiveDir 原文
 * @returns {string} 归一 posix 相对目录名；非法/空 ⇒ ''
 */
export function normalizeArchiveDirName(value) {
  try {
    if (typeof value !== 'string') return ''
    let raw = value.trim()
    if (raw === '') return ''
    // 绝对路径 / 家目录写法：按平台无关口径拒绝（⛔ 不依赖 path.isAbsolute 的平台差异）。
    if (/^[\\/]/u.test(raw) || /^[A-Za-z]:/u.test(raw) || raw.startsWith('~')) return ''
    raw = raw.replace(/\\/gu, '/')
    while (raw.length > 1 && raw.endsWith('/')) raw = raw.slice(0, -1)
    if (raw === '') return ''
    const parts = raw.split('/')
    if (parts.some((part) => part === '' || part === '.' || part === '..')) return ''
    const hasHiddenSegment = parts.some((part) => part.startsWith('.'))
    if (hasHiddenSegment) {
      const firstIsRoot = parts[0] === SUPERAGENT_DIR
      const restVisible = parts.slice(1).every((part) => part.startsWith('.') !== true)
      // D6：`.superagent/archive` 是 artifact-retention 按树扫描的**真删面** ⇒ 精确值与其全部子孙
      // （`.superagent/archive/**`）都禁止作 archiveDir（前缀拒绝，防存档与真删面重叠）。
      const isLegacyEnglishArchive = raw === `${SUPERAGENT_DIR}/archive`
        || raw.startsWith(`${SUPERAGENT_DIR}/archive/`)
      if (!firstIsRoot || parts.length < 2 || !restVisible || isLegacyEnglishArchive) return ''
    }
    return raw
  } catch {
    return ''
  }
}

/**
 * 归档布局三路径单源（workspace-relative；A1 `_tmp/dir-consolidate/a1-ring-plan.md` D3）。
 * - 默认（`DEFAULT_ARCHIVE_DIR`）⇒ docs=默认、assets=`<ARTIFACTS_DIR>/assets`、oldVersions=`<ARTIFACTS_DIR>/old-versions`；
 * - 旧/自定义可见目录（`LEGACY_ARCHIVE_DIR`、`my-archive` 等）⇒ 沿用旧工作区行为逐字不变
 *   （docs=目录本身、assets=`<dir>/assets`、oldVersions=`<dir>/归档`）。
 * @param {unknown} archiveDirName settings.archiveDir（未归一/已归一均可）
 * @returns {{docsDir:string, assetsDir:string, oldVersionsDir:string}}
 */
export function archiveLayoutOf(archiveDirName) {
  const dir = normalizeArchiveDirName(archiveDirName) || DEFAULT_ARCHIVE_DIR
  if (dir === DEFAULT_ARCHIVE_DIR) {
    return { docsDir: DEFAULT_ARCHIVE_DIR, assetsDir: DEFAULT_ARCHIVE_ASSETS_DIR, oldVersionsDir: DEFAULT_OLD_VERSIONS_DIR }
  }
  return { docsDir: dir, assetsDir: `${dir}/assets`, oldVersionsDir: `${dir}/归档` }
}

/**
 * 从 agent / session / observation 形状的对象取工作区根（header 候选）。
 *
 * 形状兼容（旧 `bridge#workspaceOf`、`engine#workspaceOfAgent`、`compress-tool` 及
 * `index#createSessionWorkspaceResolver#cwdOf`）：
 *  - `agent.session.header.{cwd|workspace|workingDirectory|workspaceDir}`；
 *  - `{header:{cwd}}`（session store / sessionQuery observation 克隆 header）；
 *  - 直接字符串（部分调用方传 cwd 字符串）。
 *
 * @param {unknown} value
 * @returns {string} 工作区路径；读不到 ⇒ ''
 */
export function agentWorkspaceRootOf(value) {
  try {
    if (typeof value === 'string') return value.trim()
    if (value === null || typeof value !== 'object') return ''
    const header = isObject(value.header)
      ? value.header
      : (isObject(value.session) && isObject(value.session.header) ? value.session.header : undefined)
    if (header === undefined) return ''
    for (const key of AGENT_WORKSPACE_HEADER_KEYS) {
      const candidate = header[key]
      if (typeof candidate === 'string' && candidate !== '') return candidate
    }
    return ''
  } catch {
    return ''
  }
}

/**
 * 从 `workingDirectory` 服务对象解析某 session 的工作目录（旧 storage/probe/teams/index 四处
 * 同型 `workingDirectory.get(session)` 的单一来源）。
 * @param {unknown} workingDirectory `workingDirectory` 服务
 * @param {unknown} session DSH session 对象（`agent.session` / session store 行）
 * @returns {string} 工作区路径；服务不可用/session 为空/读不到 ⇒ ''
 */
export function sessionWorkspaceRootOf(workingDirectory, session) {
  if (session === undefined || session === null) return ''
  try {
    if (!isObject(workingDirectory) || typeof workingDirectory.get !== 'function') return ''
    const value = workingDirectory.get(session)
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/** `ctx.get('workingDirectory')`（永不抛）。 */
function workingDirectoryServiceOf(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : undefined
  } catch {
    return undefined
  }
}

/**
 * 经 ctx 的 `workingDirectory` 服务解析 session 工作目录（候选②）。
 * @param {unknown} ctx plugin context
 * @param {unknown} session session 对象
 * @returns {string}
 */
export function serviceSessionWorkspaceOf(ctx, session) {
  return sessionWorkspaceRootOf(workingDirectoryServiceOf(ctx), session)
}

/**
 * ctx `workingDirectory.defaultDirectory`（候选④；旧 `index#defaultWorkspace` 口径）。
 * @param {unknown} ctx
 * @returns {string}
 */
export function defaultWorkspaceDirectoryOf(ctx) {
  try {
    const directory = workingDirectoryServiceOf(ctx)?.defaultDirectory
    return typeof directory === 'string' && directory !== '' ? directory : ''
  } catch {
    return ''
  }
}

/**
 * 工作区根解析（**唯一实现**）。
 *
 * 候选优先级见文件头：显式 → ctx service session → agent header → ctx defaultDirectory →
 * state 记录 → fail-closed（可选 cwd 回退）。返回值是“候选原值”（不 resolve、不归一），
 * 因为各调用方契约不同：storage/probe 保留 service 返回的原始字符串；需要比较/绝对化时另用
 * `workspaceKeyOf` / `resolveWorkspacePath`。
 *
 * @param {{
 *   workspace?: string, explicit?: string, agent?: unknown, session?: unknown, execution?: unknown,
 *   ctx?: unknown, workingDirectory?: unknown, state?: unknown, fallbackCwd?: boolean,
 * }} [input]
 * @returns {string} 工作区路径；候选全无 ⇒ ''（fallbackCwd:true ⇒ process.cwd()）
 */
export function resolveWorkspaceRoot(input = {}) {
  const o = isObject(input) ? input : {}
  // ① 显式 workspace / explicit（最高优先；不看其它候选）
  const explicit = textOf(o.workspace) !== '' ? textOf(o.workspace) : textOf(o.explicit)
  if (explicit !== '') return explicit

  const execution = isObject(o.execution) ? o.execution : undefined
  const executionAgent = isObject(execution?.agent) ? execution.agent : undefined
  const agent = o.agent !== undefined && o.agent !== null ? o.agent : executionAgent
  const session = o.session !== undefined && o.session !== null
    ? o.session
    : (isObject(agent) ? agent.session : (isObject(executionAgent) ? executionAgent.session : undefined))
  const ctx = o.ctx
  const workingDirectory = o.workingDirectory

  // ② ctx workingDirectory.get(session) —— storage.js:564 准口径（服务权威，先于 header）
  if (ctx !== undefined && ctx !== null) {
    const fromService = serviceSessionWorkspaceOf(ctx, session)
    if (fromService !== '') return fromService
  } else if (workingDirectory !== undefined && workingDirectory !== null) {
    const fromService = sessionWorkspaceRootOf(workingDirectory, session)
    if (fromService !== '') return fromService
  }

  // ③ agent session header（无 service / service 未命中时的旧 header-first 口径）
  const fromAgent = agentWorkspaceRootOf(agent)
  if (fromAgent !== '') return fromAgent

  // ④ ctx workingDirectory.defaultDirectory
  const fromDefault = defaultWorkspaceDirectoryOf(ctx)
  if (fromDefault !== '') return fromDefault

  // ⑤ state 记录（票/链行 workspaceRoot 口径；只读，不猜）
  if (isObject(o.state)) {
    for (const key of STATE_WORKSPACE_KEYS) {
      const candidate = o.state[key]
      if (typeof candidate === 'string' && candidate !== '') return candidate
    }
  }

  // ⑥ fail-closed；仅显式 fallbackCwd 才回写 host cwd（storage/probe 旧契约）
  if (o.fallbackCwd === true) {
    try {
      return process.cwd()
    } catch {
      return ''
    }
  }
  return ''
}
