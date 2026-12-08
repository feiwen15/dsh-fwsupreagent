/**
 * prompt-layers.js — 早期版本 / 0.6.35 Ring3 C1
 *
 * 按用户要求

 * 原话：「2：和1一样，里程碑全量整理env+habits。注意限制一下篇幅，不要让lead越搞越大了。」
 *
 * 三层提示词的落盘与注入（纯逻辑 + 同步 IO；零 `@deepseek-ai/*` import，便于单测）：
 *  - **role（本职工作）**：在 `plugin/host/prompts.js` 正文（代码内，不落盘）；
 *  - **env（环境限制）**：`<workspace>/.superagent/prompts/env.md`（Lead 可直接编辑，无需装包）；
 *  - **habits（用户习惯）**：`<workspace>/.superagent/prompts/habits.md`（同上）。
 *
 * 硬约束：
 *  1) **唯一硬门 = 层总量**（env+habits+公告 注入块合计 ≤ settings `promptLayersBudgetBytes`，默认 17,100B、
 * 可调 5,000–50,000）：写入路径超限 **拒绝**（零写）；注入路径超限 **warn + 按 last-valid 回退**（fail-soft）。
 *     env/habits 单文件 `LAYER_MAX_BYTES=6144` 与公告 4,096B 自 早期 起**仅为参考值**：
 * 写入不再按单文件拒绝，注入不再跳过/截断（按用户要求）。
 *  2) 默认种子**幂等写盘**：仅当文件不存在时写；**不覆盖 Lead 已改内容**。
 *     ⚠ 早期版本 Ring3 attempt4（B1 阻断修复，`口径/执行口径.md:139`「读路径零写入」）：
 *     **读路径一律不 seed**（`readLayersSnapshot` 默认 `seed:false`；看板 provider / `superagent_status` /
 *     `agent/pre-step` 均只读，不创建 `.superagent/`）；**仅会话面激活注入点**（index.js
 *     `promptLayerSnapshotOf`，即 `layerActivationBlock`）显式 `seed:true` 写默认种子。
 *  3) env/habits/公告 **只受层总量（token）限制**；格式不做校验/提示（2026-12-02 用户裁定「改这些提示词没必要测试或警告」）。
 *  4) env 文件头记录 `dshVersion`；当前 DSH 版本 ≠ 记录版本 ⇒ 注入「需复核 env」提示。
 *     DSH 版本锚点 **probe 同源优先**（早期版本 R1 V1）：复用
 *     `host/runtime-version.js#resolveRuntimeVersionSync`（与 `superagent_probe` host.dshVersion
 * 同一实现：pluginPackages(loader row) → app.asar → env）；`~/.dsh/dsh-runtimes/<runtime>/runtime.json`
 * 的 `desktopVersion` 仅作 **fallback**（宿主元数据可能滞后，早期 实测 rc.5 宿主仍写 rc.3）；
 *     probe 链与 runtime.json 都拿不到 ⇒ **未知（null，不编造）**。
 *  5) 归档：超限/整理时旧条目移入 `<dir>/归档/`（**只移不删** + README 说明；路径禁止越出 workspace）。
 *  6) 里程碑：`planLayerMilestone` 生成**一行**整理提示（幂等去重，按 cause+ref），由 index.js 注入 lead；
 * 插件不自动改 env/habits 内容（Lead 执行整理）。
 * 早期版本 / 0.6.38：注入侧再加一层**内容 hash + 60s 短窗口**去重合并
 *     （`planMilestoneContentWindow`/`buildMilestoneWindowText`；窗口末合并注入一条，带合并计数/来源链数）；
 * 同链 cause+ref marker 语义不变（不回归）。
 * 早期版本 R3：单条触发的**展示正文**尾部标注本次触发 key（含 cause+票号/链号），
 * 避免不同 key 的相同通用文案在用户视角「重复两次」；幂等判定仍只用 `record.text`（⛔ 不改幂等语义）。
 *
 * 注入口径（标注来源/更新时间/size）见 `formatLayerInjection`：**总管面只注入 env、秘书面注入 env+habits**
 * （早期版本 R11-F；层选择单一来源 `LAYER_ORDER_BY_SURFACE`）；
 * `agent/pre-step` 每回合仅在**内容变化时**注入（hash 去重），另由 prompts.js 在激活时注入一次。
 * 早期版本 R11-I：token 预算 10K/7K/3K 的估算器单源＝`host/prompt-budget.js`；本文件 `layerStatusForBoard`
 * 附只读 `budget` 视图（warn-only：超限只告警、不阻断、不截断注入内容）。
 * `agent/pre-step` 属读路径：缺文件时**不写盘**（只注入「未找到」提示，等激活写点补种子）。
 * 早期版本 R1 例外：预算在限内的注入成功后，pre-step 只写 `.state/last-valid/**` 快照（env/habits 文件本身不重写）。
 *
 * 早期版本 R1：
 * **写入预算守卫**（按用户要求）——
 *  - last-valid 快照：`<workspace>/.superagent/prompts/.state/last-valid.json`（sha256/bytes/mtime/收口时点）
 *    + 内容副本 `.state/last-valid/{env,habits}.md`（原子写；**只在秘书面全量口径（role+本面分层块+公告）
 * 预算在限内的注入成功后更新**——总管面只注入 env，不得认证 habits，见 attempt2 修正）；
 *  - pre-step 注入前用 `measurePromptBudget` 现场计量（role 正文 + 本面分层块 + 公告块）：
 * 超限 ⇒ **不注入超限内容**、按 last-valid 原子回退 env/habits、写审计 `prompt-layers/budget-rejected`、
 * 注入**一行**告警；无快照 ⇒ 只 fail-closed 不注入该层（不抛断 pre-step）；
 *  - `prompts.archive` 先算后写：移动后仍超预算/单文件超限 ⇒ 拒绝（`prompt-layer/budget-exceeded`）且零写入；
 *  - `layerStatusForBoard().budget` 增只读 `lastValidAt`/`revertedAt`（既有字段不变）。
 * 预算限值仍只引用 `host/prompt-budget.js` 单源（⛔ 不在本文件写第二套数字）。
 *
 * 早期版本 R1 attempt2：
 *  - **阻断1 修法**：last-valid 只记录「秘书面全量口径」认证内容——`surface==='manager'` 即使本面预算通过
 *    （只注入 env）也**不更新快照**（否则会把未认证的 habits 写成回退源， secretary 回退退化为 fail-closed）；
 *  - **阻断2 修法**：超限一行告警经注入依赖 `injectLeadWarning` **投 lead**（生产=index.js 既有单一漏斗
 *    `createPromptLayersMilestoneRunner(...).injectLeadLine`：resolveInjectionAddress → live→cold 回退），
 * 跨会话按 signature 用持久 marker `.state/budget-warning.json` 去重（只记成功投递；失败 fail-soft 可重试），
 * 触发会话内的一行告警仍保留（既有行为不回归）。
 *
 * 早期版本 R2：
 * **文件级守卫（主防线；R1 注入前回退＝兜底，两层都保留）**——
 *  - 预算在限内的注入成功后，把 `env.md`/`habits.md` 设为**只读**（`chmod 0o444`；Windows 映射只读属性）
 *    ⇒ 外部直接编辑/`fs.writeFile` 在写时就失败（EPERM/EACCES）；锁失败 fail-soft（trace，不阻断注入）；
 *  - **唯一校验写路径** `tools/write-prompt-layer.mjs`：读 env+habits+公告 → 同一尺子
 *    （`prompt-budget.js`）预校验 → 超限 exit 2 且**零写入**（含不改只读属性）→ 通过则清只读 → 原子写 →
 * 更新 last-valid → 恢复只读；幂等（内容相同 0 内容写）；`--check` 只校验不写；
 *  - `prompts.archive`：保留 R1「先算后写」，并在写前清只读、写后复算预算（先算后写之外的第二道校验）、
 * 通过恢复只读；超限 ⇒ 回滚原内容并返回 `prompt-layer/budget-exceeded`（board 映射
 *    `board/prompt-budget-exceeded`），**零净写入**；
 *  - `rollbackPromptLayersToLastValid` 写前清只读、写后按原状态恢复（否则 R1 回退会被 R2 只读锁挡住）；
 *  - 人工应急（文档化、非常规路径）：`attrib -R` / `chmod +w` 解锁后**必须**跑
 *    `node tools/write-prompt-layer.mjs --check` 复验；不计入自动化路径。
 */

import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { dayStamp, isNonEmptyString } from './status-normalize.js'
// 早期：层总量预算 settings 同步读取（逐次现读、无缓存 ⇒ 改后即时生效）。
import { readWorkspaceSettingsSync } from './runtime-config.js'
// 早期版本 / 0.6.47 Ring1 V1：DSH 版本探测 probe 同源（与 superagent_probe 同一实现）；
// runtime.json 的 desktopVersion 仅作 fallback（宿主元数据可能滞后）。
import { getDetectedRuntimeVersion, resolveRuntimeVersionSync } from './runtime-version.js'
import { SUPERAGENT_DIR, resolveWorkspacePath, workspaceKeyOf } from './workspace-root.js'
// 早期版本 R11-F-I：注入预算估算器单源（5.7B/token；10K/7K/3K 字节硬门）。
// status/看板只读视图（layerStatusForBoard）复用同一 measure；role 正文/公告块在这里按真实函数取出。
import { MAIN_PROMPT, MANAGER_PROMPT } from './prompts.js'
import { readWorkspaceAnnouncement } from './announcement.js'
import {
  PROMPT_BUDGET_POINTER,
  PROMPT_BYTE_BUDGET,
  PROMPT_LAYERS_BUDGET_LIMITS,
  byteBudgetFor,
  measurePromptBudget,
  normalizeLayersBudgetBytes,
  promptBudgetViewOf,
} from './prompt-budget.js'
// 早期版本 R1 §1：last-valid 快照/回退写盘必须原子写（同目录临时名 + rename）。
import { writeJsonAtomic, writeTextAtomic } from './atomic-write.js'
import { decorateInjectText } from './injection-source.js'

/** env/habits 分层 schema 版本。 */
const PROMPT_LAYERS_SCHEMA_VERSION = 1
/** 分层目录（workspace 相对）。 */
export const PROMPT_LAYERS_DIR = Object.freeze([SUPERAGENT_DIR, 'prompts'])
/** 分层文件（layer → 文件名）。 */
const LAYER_FILES = Object.freeze({ env: 'env.md', habits: 'habits.md' })
/** 注入/整理顺序。 */
const LAYER_ORDER = Object.freeze(['env', 'habits'])
/**
 * 早期版本 R11-F：各面注入层——**总管面只注入 env**（habits 仅秘书面），
 * 秘书面不变（env + habits）。单一来源：`formatLayerInjection` 与测试都用本表判定「注入哪几层」。
 */
export const LAYER_ORDER_BY_SURFACE = Object.freeze({
  secretary: LAYER_ORDER,
  manager: Object.freeze(['env']),
})
/** 面 → 注入层列表（未知面按秘书面，保守）。 */
export function layersForSurface(surface) {
  return surface === 'manager' ? LAYER_ORDER_BY_SURFACE.manager : LAYER_ORDER_BY_SURFACE.secretary
}
/** 层中文名（注入标题用）。 */
const LAYER_LABELS = Object.freeze({ env: 'ENV（环境限制）', habits: 'HABITS（用户习惯）' })
/** 单文件参考值（自 早期 起**不再参与写入拒绝/注入跳过**；仅文件头/看板展示参考）。 */
export const LAYER_MAX_BYTES = 6 * 1024
/** 归档子目录名与 README 文件名（只移不删）。 */
const ARCHIVE_DIR_NAME = '归档'
const ARCHIVE_README_FILE = 'README.md'
/** 文件头注释里的元数据键（`<!-- dshVersion: x · updated: y -->`）。 */
const LAYER_HEADER_VERSION_KEY = 'dshVersion'
const LAYER_HEADER_UPDATED_KEY = 'updated'
/** 里程碑提示事件/state 键（index.js 审计用）。 */
export const PROMPT_LAYERS_MILESTONE_KIND = 'prompt-layers/milestone-hint'
export const PROMPT_LAYERS_STATE_KEY = 'promptLayersMilestone'
/**
 * 早期版本 / 0.6.38 Ring2：里程碑提示**内容去重短窗口**（毫秒）。
 * 窗口内同一文案只注入一条（窗口末合并注入，带合并计数/来源链数）；60s 对应 R6「同分钟同文案 ≤1 条」。
 */
export const PROMPT_LAYERS_MILESTONE_WINDOW_MS = 60 * 1000
/** 内容窗口去重 state 键（单槽持久化；与同链 cause:ref marker 分开，互不替代）。 */
export const PROMPT_LAYERS_MILESTONE_DEDUPE_KEY = 'promptLayersMilestoneDedupe'
/** 窗口记录 sources 明细上限（只保审计/计数，超出只计数不存明细，防 state 膨胀）。 */
const PROMPT_LAYERS_MILESTONE_MAX_SOURCES = 20
/** 注入消息 producer source kind（DSH ≥0.1.7 V4 只接受 `plugin:<name>`）。 */
const LAYER_MESSAGE_SOURCE_KIND = 'plugin:superagent-prompt-layers'
/**
 * 早期版本 R1：last-valid 快照（写入预算守卫的回退源）。
 * 目录：`<workspace>/.superagent/prompts/.state/`（只写本目录；不碰 state.json）。
 */
export const PROMPT_LAYERS_STATE_DIR = '.state'
export const PROMPT_LAST_VALID_DIR = 'last-valid'
export const PROMPT_LAST_VALID_FILE = 'last-valid.json'
/** last-valid 快照 schema 版本。 */
const PROMPT_LAST_VALID_SCHEMA_VERSION = 1
/** 超预算拒绝审计事件 kind（events.jsonl；plan §2）。 */
export const PROMPT_LAYERS_BUDGET_REJECTED_EVENT = 'prompt-layers/budget-rejected'
/**
 * 早期版本 R1 attempt2：一行告警**跨会话去重**持久 marker。
 * 路径 `<workspace>/.superagent/prompts/.state/budget-warning.json`；只记录成功投递的 signature
 * （投递失败 fail-soft，不记「已告警」⇒ 后续 pre-step 可重试；不刷会话消息）。
 */
export const PROMPT_BUDGET_WARNING_FILE = 'budget-warning.json'
/** 一行告警 marker schema 版本。 */
const PROMPT_BUDGET_WARNING_SCHEMA_VERSION = 1
/** 面中文名（一行告警/审计用）。 */
const BUDGET_SURFACE_LABELS = Object.freeze({ secretary: '秘书面', manager: '总管面' })
/** 一行告警前缀（lead 视角；plan §2 文案）。 */
const BUDGET_GUARD_WARNING_PREFIX = '【提示词层】'
/**
 * 早期版本 R2：env/habits **文件级只读锁**（主防线）。
 * `chmod 0o444` 在 POSIX 去掉写位；Windows 只有「只读属性」一档 ⇒ Node 映射为 0o444 且
 * `writeFileSync`/编辑器直写失败（EPERM/EACCES）。解锁只允许唯一校验写路径（工具/归档）临时执行。
 */
export const PROMPT_LAYER_READ_ONLY_MODE = 0o444
export const PROMPT_LAYER_WRITABLE_MODE = 0o644
/** 唯一校验写路径（相对 workspace；文档/拒绝文案/测试共用的单一字符串）。 */
export const PROMPT_LAYER_WRITE_TOOL = 'tools/write-prompt-layer.mjs'
/** 只读锁写入失败/直写拒绝的结构化错误码。 */
export const PROMPT_LAYER_READ_ONLY_CODE = 'prompt-layer/read-only'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
// 早期版本 R5-L：`resolveWorkspacePath` / 工作区比较键收口到
// `host/workspace-root.js`（旧私有 `resolveWorkspacePath` + `normalizeKey` 已删除；注入路径与
// board/memory 共用同一绝对化/归一实现）。

/** target 是否在 workspace 内（含等于；防 `..` 越界）。 */
export function isPathInsideWorkspace(workspace, target) {
  const root = resolveWorkspacePath(workspace)
  if (root === undefined || typeof target !== 'string' || target === '') return false
  const child = (() => {
    try {
      return resolve(root, target)
    } catch {
      return undefined
    }
  })()
  if (child === undefined) return false
  const rootKey = workspaceKeyOf(root)
  const childKey = workspaceKeyOf(child)
  if (rootKey === '' || childKey === '') return false
  if (childKey === rootKey) return true
  return childKey.startsWith(rootKey.endsWith('/') ? rootKey : `${rootKey}/`)
}

/** 分层目录绝对路径。 */
export function layersDirOf(workspace) {
  const root = resolveWorkspacePath(workspace)
  if (root === undefined) return undefined
  return join(root, ...PROMPT_LAYERS_DIR)
}

/** 归档目录绝对路径。 */
function archiveDirOf(workspace) {
  const dir = layersDirOf(workspace)
  return dir === undefined ? undefined : join(dir, ARCHIVE_DIR_NAME)
}

/** 分层文件绝对路径（layer 非法 ⇒ undefined）。 */
export function layerPathOf(workspace, layer) {
  const dir = layersDirOf(workspace)
  const name = LAYER_FILES[layer]
  if (dir === undefined || typeof name !== 'string') return undefined
  return join(dir, name)
}

/** last-valid 状态目录（`.superagent/prompts/.state`）。 */
export function promptLayersStateDirOf(workspace) {
  const dir = layersDirOf(workspace)
  return dir === undefined ? undefined : join(dir, PROMPT_LAYERS_STATE_DIR)
}

/** last-valid 内容副本目录（`.superagent/prompts/.state/last-valid`）。 */
export function lastValidDirOf(workspace) {
  const dir = promptLayersStateDirOf(workspace)
  return dir === undefined ? undefined : join(dir, PROMPT_LAST_VALID_DIR)
}

/** last-valid 元数据文件（`.superagent/prompts/.state/last-valid.json`）。 */
export function lastValidJsonPathOf(workspace) {
  const dir = promptLayersStateDirOf(workspace)
  return dir === undefined ? undefined : join(dir, PROMPT_LAST_VALID_FILE)
}

/** last-valid 单层内容副本路径（layer 非法 ⇒ undefined）。 */
export function lastValidLayerPathOf(workspace, layer) {
  const dir = lastValidDirOf(workspace)
  const name = LAYER_FILES[layer]
  if (dir === undefined || typeof name !== 'string') return undefined
  return join(dir, name)
}

/** 一行告警去重 marker 路径（`.superagent/prompts/.state/budget-warning.json`）。 */
export function budgetWarningPathOf(workspace) {
  const dir = promptLayersStateDirOf(workspace)
  return dir === undefined ? undefined : join(dir, PROMPT_BUDGET_WARNING_FILE)
}

/**
 * 早期版本 R2：读单层**只读锁状态**（`stat` 只读；缺失 ⇒ exists:false；永不抛）。
 *
 * 判据：POSIX 写位 `0o200`；Windows 只读属性在 Node `stat.mode` 里同样表现为写位为 0（实测 0o444）。
 *
 * @param {string} workspace
 * @param {'env'|'habits'} layer
 * @returns {{ok:boolean, layer:string, path:string|null, exists:boolean, readOnly:boolean,
 *   mode:number|null, size:number|null, mtime:string|null, code?:string, message?:string}}
 */
export function promptLayerLockStateOf(workspace, layer) {
  const path = layerPathOf(workspace, layer)
  const empty = {
    ok: true,
    layer,
    path: path ?? null,
    exists: false,
    readOnly: false,
    mode: null,
    size: null,
    mtime: null,
  }
  if (path === undefined) return { ...empty, ok: false, code: 'prompt-layer/unknown-layer', message: `unknown layer: ${String(layer)}` }
  try {
    if (existsSync(path) !== true) return empty
    const info = statSync(path)
    const mode = Number.isFinite(info.mode) ? info.mode & 0o777 : null
    return {
      ok: true,
      layer,
      path,
      exists: true,
      readOnly: mode !== null && (mode & 0o200) === 0,
      mode,
      size: Number.isFinite(info.size) ? info.size : null,
      mtime: Number.isFinite(info.mtimeMs) ? new Date(info.mtimeMs).toISOString() : null,
    }
  } catch (error) {
    return { ...empty, ok: false, code: 'prompt-layer/lock-stat-failed', message: String(error) }
  }
}

/** 读两层只读锁状态（只读、不写盘、不抛；status/测试/工具复用）。 */
export function readPromptLayersLockState(workspace) {
  const layers = {}
  const errors = []
  for (const layer of LAYER_ORDER) {
    const got = promptLayerLockStateOf(workspace, layer)
    layers[layer] = got
    if (got.ok !== true) errors.push({ layer, code: got.code ?? 'prompt-layer/lock-stat-failed', message: got.message ?? null })
  }
  return { ok: errors.length === 0, layers, errors }
}

/**
 * 早期版本 R2：设置单层只读/可写（**fail-soft**：返回结构化结果，永不抛）。
 *
 * ⚠ 除 `prompts.archive` 内部「写前清锁 / 写后恢复」与 `tools/write-prompt-layer.mjs` 外，
 * 生产代码不应调用 `readOnly:false`；人工应急仅按 README 文档执行。
 *
 * @param {string} workspace
 * @param {'env'|'habits'} layer
 * @param {boolean} [readOnly]
 * @returns {{ok:boolean, layer:string, path:string|null, exists:boolean, readOnly:boolean,
 *   changed:boolean, mode:number|null, code?:string, message?:string}}
 */
export function setPromptLayerReadOnly(workspace, layer, readOnly = true) {
  const want = readOnly === true
  const path = layerPathOf(workspace, layer)
  if (path === undefined) return { ok: false, layer, path: null, exists: false, readOnly: false, changed: false, mode: null, code: 'prompt-layer/unknown-layer', message: `unknown layer: ${String(layer)}` }
  const before = promptLayerLockStateOf(workspace, layer)
  if (before.ok !== true) {
    return { ok: false, layer, path, exists: before.exists === true, readOnly: before.readOnly === true, changed: false, mode: before.mode ?? null, code: before.code ?? 'prompt-layer/lock-stat-failed', message: before.message ?? null }
  }
  if (before.exists !== true) {
    // 缺失层不创建、不报错（激活种子/首次注入前可能尚无文件）。
    return { ok: true, layer, path, exists: false, readOnly: false, changed: false, mode: null }
  }
  if (before.readOnly === want) {
    return { ok: true, layer, path, exists: true, readOnly: want, changed: false, mode: before.mode ?? null }
  }
  try {
    chmodSync(path, want ? PROMPT_LAYER_READ_ONLY_MODE : PROMPT_LAYER_WRITABLE_MODE)
    const after = promptLayerLockStateOf(workspace, layer)
    if (after.ok !== true || after.readOnly !== want) {
      return { ok: false, layer, path, exists: true, readOnly: after.readOnly === true, changed: false, mode: after.mode ?? null, code: 'prompt-layer/lock-failed', message: `chmod 未生效（期望 readOnly=${want}）` }
    }
    return { ok: true, layer, path, exists: true, readOnly: want, changed: true, mode: after.mode ?? null }
  } catch (error) {
    return { ok: false, layer, path, exists: true, readOnly: before.readOnly === true, changed: false, mode: before.mode ?? null, code: 'prompt-layer/lock-failed', message: String(error) }
  }
}

/**
 * 早期版本 R2：批量设置两层只读/可写（缺省 env+habits；skip 缺失层；**fail-soft**）。
 *
 * @param {string} workspace
 * @param {{layers?: Array<'env'|'habits'>, readOnly?: boolean}} [options]
 * @returns {{ok:boolean, readOnly:boolean, changed:string[], layers:object, errors:Array<object>}}
 */
export function setPromptLayersReadOnly(workspace, options = {}) {
  const o = isObject(options) ? options : {}
  const want = o.readOnly !== false
  const requested = Array.isArray(o.layers) && o.layers.length > 0
    ? o.layers.filter((layer) => LAYER_ORDER.includes(layer))
    : LAYER_ORDER.slice()
  const changed = []
  const layers = {}
  const errors = []
  for (const layer of LAYER_ORDER) {
    if (requested.includes(layer) !== true) {
      layers[layer] = promptLayerLockStateOf(workspace, layer)
      continue
    }
    const got = setPromptLayerReadOnly(workspace, layer, want)
    layers[layer] = got
    if (got.ok !== true) errors.push({ layer, code: got.code ?? 'prompt-layer/lock-failed', message: got.message ?? null })
    if (got.changed === true) changed.push(layer)
  }
  return { ok: errors.length === 0, readOnly: want, changed, layers, errors }
}

/** sha256（小写 hex）。 */
export function sha256Of(text) {
  try {
    return createHash('sha256').update(typeof text === 'string' ? text : String(text ?? ''), 'utf8').digest('hex')
  } catch {
    return ''
  }
}

/** sha256 前 16 位（与仓库 announcements 的 hash16 口径一致）。 */
function hash16Of(text) {
  return sha256Of(text).slice(0, 16)
}

/** utf8 字节数。 */
function byteLengthOf(text) {
  try {
    return Buffer.byteLength(typeof text === 'string' ? text : String(text ?? ''), 'utf8')
  } catch {
    return 0
  }
}

/**
 * 读当前 DSH 版本（真实可复核锚点；**probe 同源优先**，未知不编造）。
 *
 * 优先级（早期版本 / 0.6.47 Ring1 V1）：
 *  1) **probe 同源链** `host/runtime-version.js#resolveRuntimeVersionSync`（与 `superagent_probe`
 *     host.dshVersion 同一实现）：pluginPackages(loader row) → app.asar package.json → env DSH_VERSION；
 * 本进程已由 index.js apply/激活注入点解析并缓存（`getDetectedRuntimeVersion`），直接复用缓存；
 *  2) `<home>/.dsh/dsh-runtimes/<runtime>/runtime.json` 的 `desktopVersion`（**fallback**：宿主元数据
 * 可能滞后——早期 实测 DSH rc.5 时仍写 rc.3）；
 *  3) **两者都拿不到 ⇒ 未知（null；⛔ 不编造版本）**。`plugin/package.json#engines.dsh` 只是版本口径区间，
 * 不是宿主版本 ⇒ 不再冒充版本读数（仅作为种子/文档里的"锚点缺失"说明指针）。
 *
 * 调用方显式给 `pluginPackages`/`entries`/`resourcesPath`/`envVersion` ⇒ 用同一探测链现算
 * （测试/离线脚本）；显式 `dshVersion` 仍由 `readLayersSnapshot` 提前注入（行为不变）。
 *
 * @param {{homeDir?: string, runtimeRoots?: string[], pluginPackages?: object,
 *   entries?: Array<{name?: string, source?: string}>, resourcesPath?: string, envVersion?: string}} [deps]
 * @returns {{version: string|null, source: string|null, path: string|null}}
 */
function readDshVersion(deps = {}) {
  const d = isObject(deps) ? deps : {}
  // 1) probe 同源优先（早期版本 R1 V1）：显式探测输入 ⇒ 现算；否则用本进程缓存，再否则按同一链现探。
  const hasProbeInputs = d.pluginPackages !== undefined
    || Array.isArray(d.entries)
    || d.resourcesPath !== undefined
    || d.envVersion !== undefined
  let probe = hasProbeInputs
    ? resolveRuntimeVersionSync({
        pluginPackages: d.pluginPackages,
        entries: d.entries,
        resourcesPath: d.resourcesPath,
        envVersion: d.envVersion,
        readFileSync: d.readFileSync,
      })
    : getDetectedRuntimeVersion()
  if (probe === null) probe = resolveRuntimeVersionSync({})
  if (typeof probe?.version === 'string' && probe.version !== '' && probe.version !== 'unknown') {
    return {
      version: probe.version,
      source: typeof probe.source === 'string' && probe.source !== '' ? probe.source : 'probe',
      path: null,
    }
  }
  // 2) fallback：runtime.json（宿主滞后元数据；仅 probe 源全拿不到时使用）。
  const home = typeof d.homeDir === 'string' && d.homeDir !== '' ? d.homeDir : (() => {
    try { return homedir() } catch { return undefined }
  })()
  const roots = Array.isArray(d.runtimeRoots) && d.runtimeRoots.length > 0
    ? d.runtimeRoots
    : (typeof home === 'string' && home !== '' ? [join(home, '.dsh', 'dsh-runtimes')] : [])
  for (const root of roots) {
    try {
      if (existsSync(root) !== true) continue
      const entries = readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
      for (const name of entries) {
        const path = join(root, name, 'runtime.json')
        try {
          if (existsSync(path) !== true) continue
          const parsed = JSON.parse(readFileSync(path, 'utf8'))
          const version = typeof parsed?.desktopVersion === 'string' && parsed.desktopVersion.trim() !== '' ? parsed.desktopVersion.trim() : undefined
          if (version !== undefined) return { version, source: 'dsh-runtimes/runtime.json#desktopVersion', path }
        } catch { /* 单个 runtime 坏文件跳过 */ }
      }
    } catch { /* 目录不可读跳过 */ }
  }
  // 3) 两者都没有 ⇒ 未知（⛔ 不把 engines.dsh 版本区间当宿主版本读数；调用方按 null 如实标注）。
  return { version: null, source: null, path: null }
}

/** 解析文件头元数据（`<!-- dshVersion: x · updated: y · maxBytes: 6144 -->`）。 */
export function parseLayerHeaderMeta(text) {
  const meta = { dshVersion: null, updated: null, layer: null, maxBytes: null }
  if (typeof text !== 'string' || text === '') return meta
  const head = text.slice(0, 800)
  const get = (key) => {
    const matched = head.match(new RegExp(`${key}\\s*[:：]\\s*([^·\\n>]+)`))
    return matched === null ? null : matched[1].trim()
  }
  meta.dshVersion = get(LAYER_HEADER_VERSION_KEY)
  meta.updated = get(LAYER_HEADER_UPDATED_KEY)
  meta.layer = get('layer')
  // maxBytes 单独用 digits 捕获：文件头是 `maxBytes: 6144 -->`，通用 char class 会把 `--` 一起吞进来。
  const maxBytesMatched = head.match(/maxBytes\s*[:：]\s*(\d+)/)
  meta.maxBytes = maxBytesMatched === null ? null : Number(maxBytesMatched[1])
  return meta
}

/** 默认 env 种子（每条含「最后验证日期 + DSH 版本 + 依据 file:line」；锚点均为真实文件行）。 */
function seedEnvText(options = {}) {
  const o = isObject(options) ? options : {}
  const at = typeof o.at === 'string' && o.at !== '' ? o.at : new Date().toISOString()
  const day = typeof o.day === 'string' && o.day !== '' ? o.day : dayStamp(new Date(at))
  const version = typeof o.dshVersion === 'string' && o.dshVersion !== '' ? o.dshVersion : '未知（锚点缺失，见 plugin/package.json#engines.dsh）'
  return [
    '# ENV · 环境限制（env 层）',
    '',
    `<!-- layer: env · owner: 秘书（可直接编辑本文件，无需装包） · ${LAYER_HEADER_VERSION_KEY}: ${version} · ${LAYER_HEADER_UPDATED_KEY}: ${at} · maxBytes: ${LAYER_MAX_BYTES} -->`,
    '<!-- 规则：每条 env 项必须含「最后验证日期 + DSH 版本 + 依据 file:line」；DSH 升级后先复核本文件，再改/删项。 -->',
    `<!-- 唯一硬门=层总量（env+habits+公告 ≤ settings.promptLayersBudgetBytes，默认 ${PROMPT_LAYERS_BUDGET_LIMITS.defaultBytes}B、可调 ${PROMPT_LAYERS_BUDGET_LIMITS.min}–${PROMPT_LAYERS_BUDGET_LIMITS.max}）；单文件 ${LAYER_MAX_BYTES}B 仅参考（不再按单文件拒绝/跳过注入）。旧条目移入同目录 ./${ARCHIVE_DIR_NAME}/（只移不删 + README）。 -->`,
    '<!-- dev92 R2：本文件只读；修改必须走 node tools/write-prompt-layer.mjs（越界写会被拒绝并保持只读）。 -->',
    '<!-- 结构：`## 标题` 一项；项内三行固定字段。role（本职工作）在代码内，不在本文件。 -->',
    '',
    '## ENV-1 · 工作区写边界（只写 <workspace> 内）',
    `- 最后验证：${day}`,
    `- DSH 版本：${version}`,
    '- 依据：plugin/host/storage.js:25（statePathOf 以 workspace 为根；所有插件写入都走 workspace 解析）',
    '- 结论：env/habits、state、events、归档都在 `<workspace>/.superagent/**` 内；工作区外写入需用户授权（冲突时先问）。',
    '',
    '## ENV-2 · DSH 版本口径与升级复核',
    `- 最后验证：${day}`,
    `- DSH 版本：${version}`,
    '- 依据：plugin/package.json:42（engines.dsh = ">=0.2.0-rc.2 <0.3.0"）',
    '- 结论：宿主升级后 env 层可能过期；本文件头 `dshVersion` 与当前版本不一致时，注入会带「需复核 env」提示。',
    '',
    '## ENV-3 · 会话注入契约（agent/pre-step）',
    `- 最后验证：${day}`,
    `- DSH 版本：${version}`,
    '- 依据：plugin/host/notes.js:275（createNotesPreStepHandler；waterfall (payload,next)，返回 decision.messages 追加）',
    '- 结论：pre-step 注入的 user 消息 source 必须是 `plugin:<name>`；注入失败/异常不得阻断回合（原样返回 decision）。',
    '',
    '## ENV-4 · 提示词段注册（不可 complete）',
    `- 最后验证：${day}`,
    `- DSH 版本：${version}`,
    '- 依据：plugin/host/prompts.js:328（registerPrompt；`systemPrompt.section({name,order,interpolate:false})`）',
    '- 结论：插件只贡献一个 section，**绝不 `complete:true`**（否则顶掉整条系统提示）；env/habits 作为追加块注入。',
    '',
    '## ENV-5 · 链注入点固定集合 I1–I6',
    `- 最后验证：${day}`,
    `- DSH 版本：${version}`,
    '- 依据：plugin/host/chain-driver.js:51（INJECTION_POINTS = I1..I6；注入有上限/幂等/落账）',
    '- 结论：新增注入不要自造点；里程碑整理提示走独立事件（prompt-layers/milestone-hint），不占用 I1–I6。',
    '',
    `<!-- 由 fw supreagent 插件（dev62 Ring3 C1）生成种子；秘书可直接编辑。生成时间：${at} -->`,
    '',
  ].join('\n')
}

/** 默认 habits 种子（用户习惯层；Lead 可编辑）。 */
function seedHabitsText(options = {}) {
  const o = isObject(options) ? options : {}
  const at = typeof o.at === 'string' && o.at !== '' ? o.at : new Date().toISOString()
  return [
    '# HABITS · 用户习惯（habits 层）',
    '',
    `<!-- layer: habits · owner: 秘书（可直接编辑本文件，无需装包） · ${LAYER_HEADER_UPDATED_KEY}: ${at} · maxBytes: ${LAYER_MAX_BYTES} -->`,
    `<!-- 唯一硬门=层总量（env+habits+公告 ≤ settings.promptLayersBudgetBytes，默认 ${PROMPT_LAYERS_BUDGET_LIMITS.defaultBytes}B、可调 ${PROMPT_LAYERS_BUDGET_LIMITS.min}–${PROMPT_LAYERS_BUDGET_LIMITS.max}；用户：「不要让 lead 越搞越大了」）；单文件 ${LAYER_MAX_BYTES}B 仅参考；旧条目移入 ./${ARCHIVE_DIR_NAME}/（只移不删 + README）。 -->`,
    '<!-- dev92 R2：本文件只读；修改必须走 node tools/write-prompt-layer.mjs（越界写会被拒绝并保持只读）。 -->',
    '<!-- 只写「用户长期习惯/口径偏好」；环境事实放 env.md，本职工作放代码内 role。 -->',
    '',
    '## HABIT-1 · 结论标注与反幻觉',
    '- 结论标【已核实】/【推断】/【不知道】；没读过的不说"已确认"，没跑过的不说"已通过"。',
    '- 宁可说"不知道"，不编造；说不出来源就标【推断】。',
    '',
    '## HABIT-2 · 交付格式',
    '- 交付必带：改了哪些文件、测试命令与结果（cmd + exit code）、风险点、未完成项。',
    '- 汇报一行 + 指针；长文留账本/工具查询，不贴屏。',
    '',
    '## HABIT-3 · 归档与篇幅',
    '- 归档只移不删（`Move`，不删除）；用户明确说删才删（删前备份）。',
    '- 文档/提示词只留当前有效；过程留痕归档；单文件保持短小。',
    '',
    '## HABIT-4 · 不替用户决策',
    '- 审查/批准/放行永远归用户；合并类动作一律暂停等用户明话。',
    '- 沉默不等于同意：未答复 = 不推进 + 重新提出该问题。',
    '',
    `<!-- 由 fw supreagent 插件（dev62 Ring3 C1）生成种子；秘书可直接编辑。生成时间：${at} -->`,
    '',
  ].join('\n')
}

/**
 * 幂等种子写盘（只创建缺失文件；**绝不覆盖已有内容**）。
 *
 * @param {string} workspace
 * @param {{at?: string, dshVersion?: string|null, deps?: object}} [options]
 * @returns {{ok: boolean, created: string[], existing: string[], errors: string[]}}
 */
function ensureLayerSeeds(workspace, options = {}) {
  const o = isObject(options) ? options : {}
  const at = typeof o.at === 'string' && o.at !== '' ? o.at : new Date().toISOString()
  const version = typeof o.dshVersion === 'string' && o.dshVersion !== '' ? o.dshVersion : '未知（锚点缺失，见 plugin/package.json#engines.dsh）'
  const report = { ok: true, created: [], existing: [], errors: [] }
  const dir = layersDirOf(workspace)
  if (dir === undefined) return { ok: false, created: [], existing: [], errors: ['no-workspace'] }
  try {
    if (existsSync(dir) !== true) mkdirSync(dir, { recursive: true })
  } catch (error) {
    return { ok: false, created: [], existing: [], errors: [`mkdir: ${String(error)}`] }
  }
  for (const layer of LAYER_ORDER) {
    const path = layerPathOf(workspace, layer)
    if (path === undefined) continue
    try {
      if (existsSync(path) === true) {
        report.existing.push(layer)
        continue
      }
      const text = layer === 'env' ? seedEnvText({ at, dshVersion: version }) : seedHabitsText({ at })
      writeFileSync(path, text, 'utf8')
      report.created.push(layer)
    } catch (error) {
      report.ok = false
      report.errors.push(`${layer}: ${String(error)}`)
    }
  }
  return report
}

/**
 * 读单层文件（缺失 ⇒ 返回 exists:false，不抛）。
 * @param {string} workspace
 * @param {'env'|'habits'} layer
 */
export function readLayer(workspace, layer) {
  const path = layerPathOf(workspace, layer)
  if (path === undefined) return { ok: false, code: 'prompt-layer/unknown-layer', layer, exists: false }
  try {
    if (existsSync(path) !== true) return { ok: false, code: 'prompt-layer/missing', layer, path, exists: false }
    const text = readFileSync(path, 'utf8')
    const info = statSync(path)
    const bytes = byteLengthOf(text)
    return {
      ok: true,
      layer,
      path,
      exists: true,
      text,
      bytes,
      limit: LAYER_MAX_BYTES,
      limitSemantics: 'reference',
      overLimit: bytes > LAYER_MAX_BYTES,
      sha256: sha256Of(text),
      hash16: hash16Of(text),
      updatedAt: Number.isFinite(info.mtimeMs) ? new Date(info.mtimeMs).toISOString() : null,
    }
  } catch (error) {
    return { ok: false, code: 'prompt-layer/read-failed', layer, path, exists: false, message: String(error) }
  }
}

/**
 * 只读 last-valid 快照元数据（缺失/损坏 ⇒ exists:false / ok:false；**永不写盘、永不抛**）。
 *
 * @param {string} workspace
 * @returns {{ok:boolean, exists:boolean, path:string|null, lastValidAt:string|null,
 *   revertedAt:string|null, layers:object, lastRevert:object|null, code?:string, message?:string}}
 */
export function readLastValidState(workspace) {
  const path = lastValidJsonPathOf(workspace)
  const empty = {
    ok: true,
    exists: false,
    path: path ?? null,
    lastValidAt: null,
    revertedAt: null,
    layers: {},
    lastRevert: null,
  }
  if (path === undefined) return { ...empty, ok: false, code: 'prompt-layer/no-workspace' }
  try {
    if (existsSync(path) !== true) return empty
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!isObject(parsed)) return { ...empty, ok: false, code: 'prompt-layer/last-valid-invalid' }
    const layers = {}
    if (isObject(parsed.layers)) {
      for (const layer of LAYER_ORDER) {
        const row = parsed.layers[layer]
        if (!isObject(row)) continue
        layers[layer] = {
          sha256: isNonEmptyString(row.sha256) ? row.sha256 : null,
          bytes: Number.isFinite(row.bytes) ? row.bytes : null,
          mtime: isNonEmptyString(row.mtime) ? row.mtime : null,
          at: isNonEmptyString(row.at) ? row.at : null,
        }
      }
    }
    return {
      ok: true,
      exists: true,
      path,
      lastValidAt: isNonEmptyString(parsed.updatedAt) ? parsed.updatedAt : null,
      revertedAt: isNonEmptyString(parsed?.lastRevert?.at) ? parsed.lastRevert.at : null,
      layers,
      lastRevert: isObject(parsed.lastRevert) ? { ...parsed.lastRevert } : null,
    }
  } catch (error) {
    return { ...empty, ok: false, code: 'prompt-layer/last-valid-unreadable', message: String(error) }
  }
}

/** 读 last-valid 单层内容副本（不存在/不可读 ⇒ undefined；**只读**）。 */
function readLastValidLayerText(workspace, layer) {
  const path = lastValidLayerPathOf(workspace, layer)
  if (path === undefined) return undefined
  try {
    if (existsSync(path) !== true) return undefined
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * 只读一行告警去重 marker（缺失/损坏 ⇒ `exists:false` / `ok:false`；**永不写盘、永不抛**）。
 * 早期版本 R1 attempt2：跨会话按 signature 去重（只认 `delivered:true`）。
 *
 * @param {string} workspace
 * @returns {{ok:boolean, exists:boolean, path:string|null, signature:string|null, at:string|null,
 *   surface:string|null, delivered:boolean, sessionId:string|null, code:string|null, message?:string}}
 */
export function readBudgetWarningMarker(workspace) {
  const path = budgetWarningPathOf(workspace)
  const empty = {
    ok: true,
    exists: false,
    path: path ?? null,
    signature: null,
    at: null,
    surface: null,
    delivered: false,
    sessionId: null,
    code: null,
  }
  if (path === undefined) return { ...empty, ok: false, code: 'prompt-layer/no-workspace' }
  try {
    if (existsSync(path) !== true) return empty
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!isObject(parsed)) return { ...empty, ok: false, code: 'prompt-layer/budget-warning-invalid' }
    return {
      ok: true,
      exists: true,
      path,
      signature: isNonEmptyString(parsed.signature) ? parsed.signature : null,
      at: isNonEmptyString(parsed.at) ? parsed.at : null,
      surface: isNonEmptyString(parsed.surface) ? parsed.surface : null,
      delivered: parsed.delivered === true,
      sessionId: isNonEmptyString(parsed.sessionId) ? parsed.sessionId : null,
      code: isNonEmptyString(parsed.code) ? parsed.code : null,
    }
  } catch (error) {
    return { ...empty, ok: false, code: 'prompt-layer/budget-warning-unreadable', message: String(error) }
  }
}

/**
 * 原子写一行告警去重 marker（**只在 lead 投递成功后调用**；失败返回结构化错误，不抛）。
 *
 * @param {string} workspace
 * @param {{signature?:string, surface?:string, at?:string, delivered?:boolean,
 *   sessionId?:string|null, code?:string|null, warning?:string|null}} marker
 */
export async function writeBudgetWarningMarker(workspace, marker) {
  const path = budgetWarningPathOf(workspace)
  if (path === undefined) return { ok: false, written: false, code: 'prompt-layer/no-workspace' }
  const m = isObject(marker) ? marker : {}
  const record = {
    schemaVersion: PROMPT_BUDGET_WARNING_SCHEMA_VERSION,
    signature: isNonEmptyString(m.signature) ? m.signature : null,
    surface: isNonEmptyString(m.surface) ? m.surface : null,
    at: isNonEmptyString(m.at) ? m.at : new Date().toISOString(),
    delivered: m.delivered === true,
    sessionId: isNonEmptyString(m.sessionId) ? m.sessionId : null,
    code: isNonEmptyString(m.code) ? m.code : null,
    warning: isNonEmptyString(m.warning) ? m.warning.slice(0, 400) : null,
  }
  try {
    await writeJsonAtomic(path, record)
    return { ok: true, written: true, path, record }
  } catch (error) {
    return { ok: false, written: false, code: 'prompt-layer/budget-warning-write-failed', message: String(error) }
  }
}

/**
 * 更新 last-valid 快照（**只在「秘书面全量口径（role+本面分层块+公告）预算在限内」的注入成功后调用**；原子写）。
 * 早期版本 R1 attempt2：调用方必须按 `surface==='secretary'` 门控——
 * 总管面只注入 env（habits 可能超限/未认证），若也写快照会污染回退源。
 *
 * 写入顺序：内容副本（`{env,habits}.md`）→ 元数据 JSON（收口时点最后落）。
 * 幂等：层 sha256+bytes 未变且副本存在 ⇒ 不写盘（`updated:false`）。失败 fail-soft（返回结构化错误，不抛）。
 *
 * @param {string} workspace
 * @param {object} snapshot readLayersSnapshot 的返回
 * @param {{now?: Function}} [options]
 */
export async function updateLastValidSnapshot(workspace, snapshot, options = {}) {
  const o = isObject(options) ? options : {}
  try {
    const nowFn = typeof o.now === 'function' ? o.now : () => new Date()
    const at = nowFn().toISOString()
    const existing = readLastValidState(workspace)
    const sourceLayers = isObject(snapshot?.layers) ? snapshot.layers : {}
    const layers = {}
    const contents = {}
    for (const layer of LAYER_ORDER) {
      const got = sourceLayers[layer]
      // 早期：单文件参考值超限不再阻止快照（>6144B 但层总量内的合法内容必须能成为回退源）。
      if (!isObject(got) || got.ok !== true || typeof got.text !== 'string') continue
      const text = got.text
      layers[layer] = {
        sha256: isNonEmptyString(got.sha256) ? got.sha256 : sha256Of(text),
        bytes: byteLengthOf(text),
        mtime: isNonEmptyString(got.updatedAt) ? got.updatedAt : null,
        at,
      }
      contents[layer] = text
    }
    const layerKeys = Object.keys(layers)
    if (layerKeys.length === 0) return { ok: false, code: 'prompt-layer/last-valid-empty', updated: false, at }
    const prevLayers = isObject(existing.layers) ? existing.layers : {}
    let changed = existing.exists !== true
    for (const layer of layerKeys) {
      if (changed) break
      if (prevLayers[layer]?.sha256 !== layers[layer].sha256 || prevLayers[layer]?.bytes !== layers[layer].bytes) changed = true
      else {
        const copyPath = lastValidLayerPathOf(workspace, layer)
        if (copyPath === undefined || existsSync(copyPath) !== true) changed = true
      }
    }
    if (changed !== true) {
      return { ok: true, updated: false, at: existing.lastValidAt ?? at, layers, path: existing.path ?? lastValidJsonPathOf(workspace) }
    }
    for (const layer of layerKeys) {
      const copyPath = lastValidLayerPathOf(workspace, layer)
      if (copyPath === undefined) continue
      if (readLastValidLayerText(workspace, layer) !== contents[layer]) await writeTextAtomic(copyPath, contents[layer])
    }
    const record = {
      schemaVersion: PROMPT_LAST_VALID_SCHEMA_VERSION,
      updatedAt: at,
      layers,
      lastRevert: isObject(existing.lastRevert) ? existing.lastRevert : null,
    }
    const jsonPath = lastValidJsonPathOf(workspace)
    await writeJsonAtomic(jsonPath, record)
    return { ok: true, updated: true, at, layers, path: jsonPath }
  } catch (error) {
    return { ok: false, code: 'prompt-layer/last-valid-write-failed', updated: false, message: String(error) }
  }
}

/**
 * 用 last-valid 内容副本**原子回退** env/habits 文件（plan §2）。
 *
 * 只回退有副本且与当前内容不同的层（缺失文件也会按副本恢复）；无副本的层跳过。
 * 失败 fail-soft（返回结构化 `errors`，不抛）。
 *
 * @param {string} workspace
 * @param {{now?: Function}} [options]
 * @returns {Promise<{ok:boolean, at:string, reverted:Array<object>, skipped:Array<object>, errors:Array<object>,
 *   snapshotExists:boolean, lastValidAt:string|null, revertedAt:string|null}>}
 */
export async function rollbackPromptLayersToLastValid(workspace, options = {}) {
  const o = isObject(options) ? options : {}
  const nowFn = typeof o.now === 'function' ? o.now : () => new Date()
  const at = nowFn().toISOString()
  const state = readLastValidState(workspace)
  const reverted = []
  const skipped = []
  const errors = []
  for (const layer of LAYER_ORDER) {
    const snapText = readLastValidLayerText(workspace, layer)
    if (snapText === undefined) {
      skipped.push({ layer, reason: 'no-snapshot' })
      continue
    }
    const current = readLayer(workspace, layer)
    const currentText = current.ok === true && typeof current.text === 'string' ? current.text : undefined
    if (currentText === snapText) {
      skipped.push({ layer, reason: 'already-valid' })
      continue
    }
    const target = layerPathOf(workspace, layer)
    if (target === undefined || isPathInsideWorkspace(workspace, target) !== true) {
      errors.push({ layer, message: 'path-escape' })
      continue
    }
    // 早期版本 R2：回退写前清只读、写后按**原状态**恢复——
    // 否则 R1 兜底回退会被 R2 的文件级只读锁挡住（EPERM），回退退化为失败。
    const lockBefore = promptLayerLockStateOf(workspace, layer)
    const wasReadOnly = lockBefore.ok === true && lockBefore.readOnly === true
    try {
      if (wasReadOnly) {
        const unlocked = setPromptLayerReadOnly(workspace, layer, false)
        if (unlocked.ok !== true) throw new Error(`只读锁清除失败：${unlocked.message ?? unlocked.code ?? 'unknown'}`)
      }
      await writeTextAtomic(target, snapText)
      reverted.push({
        layer,
        fromSha: currentText === undefined ? null : sha256Of(currentText),
        toSha: sha256Of(snapText),
        bytes: byteLengthOf(snapText),
        path: target,
      })
    } catch (error) {
      errors.push({ layer, message: String(error) })
    } finally {
      if (wasReadOnly) {
        const relocked = setPromptLayerReadOnly(workspace, layer, true)
        if (relocked.ok !== true) errors.push({ layer, message: `只读锁恢复失败：${relocked.message ?? relocked.code ?? 'unknown'}` })
      }
    }
  }
  return {
    ok: errors.length === 0,
    at,
    reverted,
    skipped,
    errors,
    snapshotExists: state.exists === true,
    lastValidAt: state.lastValidAt ?? null,
    revertedAt: reverted.length > 0 ? at : (state.revertedAt ?? null),
  }
}

/** 读公告注入块（缺省用真实 readWorkspaceAnnouncement；失败 ⇒ 空串，不抛）。 */
function announcementBlockOf(workspace, options = {}) {
  const o = isObject(options) ? options : {}
  try {
    const announcement = typeof o.readAnnouncement === 'function'
      ? o.readAnnouncement(workspace)
      : readWorkspaceAnnouncement(workspace)
    return typeof announcement?.block === 'string' ? announcement.block : ''
  } catch {
    return ''
  }
}

/**
 * 解析工作区有效层总量预算（settings `promptLayersBudgetBytes`；逐次现读、无缓存 ⇒ 改后即时生效）。
 * 缺省/非法（非整数或越界 5,000–50,000）⇒ 默认 17,100（`prompt-budget.js` 单源派生，⛔ 不写字面量）。
 *
 * @param {string} workspace
 * @param {{layersBudgetBytes?: number}} [options] 显式覆盖（测试/内部假设场景；缺省读 settings）
 * @returns {number}
 */
export function resolveLayersBudgetBytesOf(workspace, options = {}) {
  const o = isObject(options) ? options : {}
  if (Number.isInteger(o.layersBudgetBytes)) return normalizeLayersBudgetBytes(o.layersBudgetBytes)
  try {
    const settings = readWorkspaceSettingsSync(workspace)
    return normalizeLayersBudgetBytes(settings.promptLayersBudgetBytes)
  } catch {
    return PROMPT_LAYERS_BUDGET_LIMITS.defaultBytes
  }
}

/** 计量一面注入预算（role 正文 + 本面分层块 + 公告块；限值单源 prompt-budget.js）。 */
function measureLayerBudgetOf(workspace, snapshot, surface, options = {}) {
  const o = isObject(options) ? options : {}
  const surfaceKey = surface === 'manager' ? 'manager' : 'secretary'
  const format = typeof o.format === 'function' ? o.format : formatLayerInjection
  const layersBlock = format(snapshot, { surface: surfaceKey })
  const announcementBlock = announcementBlockOf(workspace, o)
  const layersLimitBytes = Number.isInteger(snapshot?.limits?.layersBudgetBytes)
    ? snapshot.limits.layersBudgetBytes
    : resolveLayersBudgetBytesOf(workspace, o)
  const measure = measurePromptBudget({
    surface: surfaceKey,
    roleText: surfaceKey === 'manager' ? MANAGER_PROMPT : MAIN_PROMPT,
    layersBlock,
    announcementBlock,
    layersLimitBytes,
  })
  return { surface: surfaceKey, layersBlock, announcementBlock, measure }
}

/** 一行告警里的超限读数（优先 layers+公告 scope；读不到 ⇒ 兜底文案）。 */
function budgetOverDetailOf(measure) {
  const over = Array.isArray(measure?.over) ? measure.over : []
  const layersItem = over.find((row) => row.scope === 'layers+announcement')
  const row = layersItem ?? over[0]
  if (!isObject(row)) return '读数不可用'
  const label = row.scope === 'layers+announcement' ? 'layers+公告' : (row.label ?? row.scope ?? '预算')
  return `${label} ${row.bytes}B>${row.limit}B（超 ${row.overBytes}B）`
}

/** 超限签名（去重一行告警：面 + 超限项 + 当前文件 sha）。 */
function budgetRejectionSignatureOf(surface, measure, filesBefore) {
  const over = Array.isArray(measure?.over) ? measure.over : []
  return hash16Of(JSON.stringify({
    surface,
    over: over.map((row) => [row.scope, row.bytes, row.limit]),
    env: filesBefore?.env?.sha256 ?? null,
    habits: filesBefore?.habits?.sha256 ?? null,
  }))
}

/**
 * 超预算守卫（plan §2）：超限 ⇒ 不注入超限内容；按 last-valid 原子回退；审计 + 一行告警。
 *
 * fail-soft：任何异常只 trace，不抛；调用方拿到 `rejected:true` 后自行决定注入哪些消息。
 *
 * @param {string} workspace
 * @param {object} snapshot readLayersSnapshot 的返回（注入前现场快照）
 * @param {'secretary'|'manager'} surface
 * @param {{now?:Function, trace?:Function, appendEvent?:Function, readSnapshot?:Function,
 *   readAnnouncement?:Function, format?:Function, previousSignature?:string}} [options]
 *   previousSignature：上一次拒绝签名（同签名不再重复写审计，配合一行告警去重）。
 */
export async function guardPromptLayersBudget(workspace, snapshot, surface, options = {}) {
  const o = isObject(options) ? options : {}
  const nowFn = typeof o.now === 'function' ? o.now : () => new Date()
  const traceFn = typeof o.trace === 'function' ? o.trace : () => {}
  const at = nowFn().toISOString()
  const readSnapshotFn = typeof o.readSnapshot === 'function'
    ? o.readSnapshot
    : (ws) => readLayersSnapshot(ws, { now: nowFn, seed: false })
  const before = measureLayerBudgetOf(workspace, snapshot, surface, o)
  if (before.measure.ok === true) {
    return {
      rejected: false,
      at,
      surface: before.surface,
      measure: before.measure,
      layersBlock: before.layersBlock,
      announcementBlock: before.announcementBlock,
    }
  }
  const filesBefore = {}
  for (const layer of LAYER_ORDER) {
    const got = isObject(snapshot?.layers) ? snapshot.layers[layer] : undefined
    filesBefore[layer] = isObject(got) && got.ok === true
      ? { sha256: isNonEmptyString(got.sha256) ? got.sha256 : null, bytes: Number.isFinite(got.bytes) ? got.bytes : null }
      : null
  }
  const over = Array.isArray(before.measure.over) ? before.measure.over : []
  const rollback = await rollbackPromptLayersToLastValid(workspace, { now: nowFn })
  // 回退后重算：只有重新回到限内才注入「回退后的合法内容」；否则该层整体不注入（fail-closed）。
  let afterMeasure = before.measure
  let injectedBlock = null
  if (rollback.reverted.length > 0) {
    try {
      const afterSnapshot = readSnapshotFn(workspace)
      if (isObject(afterSnapshot) && afterSnapshot.ok === true) {
        const after = measureLayerBudgetOf(workspace, afterSnapshot, surface, o)
        afterMeasure = after.measure
        if (after.measure.ok === true && typeof after.layersBlock === 'string' && after.layersBlock.trim() !== '') {
          injectedBlock = after.layersBlock
          // 早期版本 R1 attempt2：last-valid 只由**秘书面全量口径**认证；
          // 总管面即使回退后本面在限内，也不得把 habits 写进快照（它本回合没注入 habits）。
          if (before.surface === 'secretary') {
            const updated = await updateLastValidSnapshot(workspace, afterSnapshot, { now: nowFn })
            if (updated.ok !== true) traceFn(`prompt-layers budget-guard snapshot refresh failed: ${updated.code ?? ''} ${updated.message ?? ''}`)
          }
        }
      }
    } catch (error) {
      traceFn(`prompt-layers budget-guard recheck failed: ${String(error)}`)
    }
  }
  const stillOver = afterMeasure.ok !== true
  const revertedLayers = rollback.reverted.map((row) => row.layer)
  const detail = budgetOverDetailOf(before.measure)
  const lastValidDir = lastValidDirOf(workspace) ?? `<workspace>/${SUPERAGENT_DIR}/prompts/.state/last-valid/`
  const warning = revertedLayers.length > 0
    ? (stillOver
      ? `${BUDGET_GUARD_WARNING_PREFIX}预算超限已回退，但仍超限：${detail}；见 ${lastValidDir}`
      : `${BUDGET_GUARD_WARNING_PREFIX}预算超限已回退：${detail}，见 ${lastValidDir}`)
    : (rollback.snapshotExists === true
      ? `${BUDGET_GUARD_WARNING_PREFIX}预算超限已拒绝注入（last-valid 已是当前内容，无可回退）：${detail}`
      : `${BUDGET_GUARD_WARNING_PREFIX}预算超限已拒绝注入（无 last-valid 快照可回退）：${detail}`)
  const signature = budgetRejectionSignatureOf(before.surface, before.measure, filesBefore)
  // 同签名重复拒绝（无快照/仍超限的持续态）⇒ 不再重复写审计（与一行告警去重同签名；⛔ 不刷 events.jsonl）。
  const duplicateRejection = typeof o.previousSignature === 'string' && o.previousSignature !== '' && o.previousSignature === signature
  const revertedAt = revertedLayers.length > 0 ? at : null
  // last-valid.json 的 lastRevert：可观测 revertedAt（只写 `.state/`；无快照/无回退 ⇒ 不写，避免假「已回退」读数）。
  if (rollback.snapshotExists === true && revertedLayers.length > 0) {
    try {
      const jsonPath = lastValidJsonPathOf(workspace)
      const raw = JSON.parse(readFileSync(jsonPath, 'utf8'))
      if (isObject(raw)) {
        await writeJsonAtomic(jsonPath, {
          ...raw,
          schemaVersion: PROMPT_LAST_VALID_SCHEMA_VERSION,
          lastRevert: {
            at,
            surface: before.surface,
            detail,
            signature,
            reverted: revertedLayers,
            stillOver,
          },
        })
      }
    } catch (error) {
      traceFn(`prompt-layers budget-guard revert marker failed: ${String(error)}`)
    }
  }
  const event = {
    kind: PROMPT_LAYERS_BUDGET_REJECTED_EVENT,
    workspace,
    surface: before.surface,
    surfaceLabel: BUDGET_SURFACE_LABELS[before.surface] ?? before.surface,
    over: over.map((row) => ({
      scope: row.scope,
      label: row.label,
      bytes: row.bytes,
      limit: row.limit,
      overBytes: row.overBytes,
      pointer: row.pointer,
    })),
    bytes: before.measure.bytes,
    limits: before.measure.limits,
    files: filesBefore,
    rollback: {
      attempted: rollback.snapshotExists === true,
      snapshotExists: rollback.snapshotExists === true,
      reverted: rollback.reverted,
      skipped: rollback.skipped,
      errors: rollback.errors,
      lastValidAt: rollback.lastValidAt ?? null,
    },
    injection: { blocked: true, injectedRevertedBlock: injectedBlock !== null, stillOver },
    signature,
    by: 'agent/pre-step',
    at,
  }
  let audit = false
  if (duplicateRejection !== true && typeof o.appendEvent === 'function') {
    try {
      await o.appendEvent(workspace, event)
      audit = true
    } catch (error) {
      traceFn(`prompt-layers budget-rejected audit failed: ${String(error)}`)
    }
  }
  traceFn(`prompt-layers budget-rejected surface=${before.surface} reverted=${revertedLayers.join(',') || '-'} stillOver=${stillOver} audit=${audit} duplicate=${duplicateRejection}`)
  return {
    rejected: true,
    at,
    surface: before.surface,
    measure: before.measure,
    over,
    rollback,
    injectedBlock,
    warning,
    signature,
    audit,
    duplicateRejection,
    revertedAt,
    stillOver,
    lastValidAt: rollback.lastValidAt ?? null,
  }
}


/**
 * 读 env+habits 全量快照（含版本对比/校验/超限标记）。
 *
 * ⚠ **读路径零写入**（`口径/执行口径.md:139`）：默认 `seed:false` ⇒ **不创建 `.superagent/`、不写种子文件**。
 * 仅会话面**激活注入点**（index.js `promptLayerSnapshotOf` → `layerActivationBlock`）显式传 `seed:true`
 * 写默认种子（幂等，不覆盖 Lead 已改内容）；看板 provider / `superagent_status` / `agent/pre-step` 全部只读。
 *
 * @param {string} workspace
 * @param {{now?: Function, dshVersion?: string|null, dshVersionSource?: string|null, homeDir?: string,
 *   runtimeRoots?: string[], seed?: boolean}} [options]
 *   seed：`true` ⇒ 先 `ensureLayerSeeds` 幂等写默认种子（**只有真实写点/激活注入点允许**）；
 * 缺省/`false` ⇒ 纯只读（缺文件时 layers[layer].exists=false，调用方不得写盘）。
 */
export function readLayersSnapshot(workspace, options = {}) {
  const o = isObject(options) ? options : {}
  const root = resolveWorkspacePath(workspace)
  if (root === undefined) return { ok: false, code: 'prompt-layer/no-workspace', message: 'workspace is required' }
  const nowFn = typeof o.now === 'function' ? o.now : () => new Date()
  const at = nowFn().toISOString()
  const dsh = typeof o.dshVersion === 'string' && o.dshVersion.trim() !== ''
    ? { version: o.dshVersion.trim(), source: typeof o.dshVersionSource === 'string' ? o.dshVersionSource : 'injected', path: null }
    : readDshVersion(o)
  // 早期版本 Ring3 attempt4（B1 阻断修复）：seed 必须是**显式 opt-in**；读路径（board/status/pre-step）一律只读。
  const seed = o.seed === true
  const seeded = seed === true
    ? ensureLayerSeeds(workspace, { at, dshVersion: dsh.version })
    : { ok: true, created: [], existing: [], errors: [], readOnly: true }
  const layers = {}
  for (const layer of LAYER_ORDER) layers[layer] = readLayer(workspace, layer)
  const layersBudgetBytes = resolveLayersBudgetBytesOf(workspace, o)
  const envText = layers.env?.text ?? ''
  const envMeta = parseLayerHeaderMeta(envText)
  const envRecordedVersion = typeof envMeta.dshVersion === 'string' ? envMeta.dshVersion : null
  const needsReview = dsh.version !== null && envRecordedVersion !== null && dsh.version !== envRecordedVersion
  return {
    ok: true,
    schemaVersion: PROMPT_LAYERS_SCHEMA_VERSION,
    workspace: resolveWorkspacePath(workspace) ?? workspace,
    dir: layersDirOf(workspace),
    archiveDir: archiveDirOf(workspace),
    limits: { maxBytes: LAYER_MAX_BYTES, layersBudgetBytes },
    version: dsh,
    envRecordedVersion,
    needsReview,
    seeded,
    layers,
    at,
  }
}

/**
 * 生成 env/habits 注入块（**标注来源/更新时间/size**；单文件仅参考，超参考也注入全文）。
 *
 * 早期版本 R11-F：**总管面只注入 env**（habits 仅秘书面；头部/分层说明同步改），
 * 秘书面不变（env + habits）。早期：唯一硬门=层总量（settings 可调）；单文件 6144B 仅参考；来源标注不变。
 *
 * @param {object} snapshot readLayersSnapshot 的返回
 * @param {{surface?: 'secretary'|'manager'}} [options]
 * @returns {string} 空串 ⇒ 无可注入内容/快照非法
 */
export function formatLayerInjection(snapshot, options = {}) {
  if (!isObject(snapshot) || snapshot.ok !== true) return ''
  const o = isObject(options) ? options : {}
  const surfaceKey = o.surface === 'manager' ? 'manager' : 'secretary'
  const managerSurface = surfaceKey === 'manager'
  const surface = managerSurface ? '总管面' : '秘书面'
  const layers = isObject(snapshot.layers) ? snapshot.layers : {}
  const dshVersion = isNonEmptyString(snapshot.version?.version) ? snapshot.version.version : '未知'
  // 早期：唯一硬门 = 层总量（settings 可调）；单文件仅参考、超参考也注入全文。
  const layersBudget = normalizeLayersBudgetBytes(snapshot?.limits?.layersBudgetBytes)
  const lines = [
    // 注入来源标记：env/habits 分层块由插件代码注入 ⇒ `[代码自动注入]`
    // （内容可由 lead 编辑，但注入动作/元数据是代码生成；⛔ 不冒充用户原文）。
    // 早期版本 R11-F：总管面块头明确「env（总管面注入；habits 仅秘书面）」，避免读者误以为 habits 也被总管读取。
    managerSurface
      ? `[代码自动注入] 【提示词分层｜env（总管面注入；habits 仅秘书面）】`
      : `[代码自动注入] 【提示词分层｜env + habits（秘书面注入；秘书可编辑，无需装包）】`,
    managerSurface
      ? `- 分层：env（环境限制）｜habits（用户习惯；**仅秘书面注入，总管面不注入**）｜role（本职工作，代码内 plugin/host/prompts.js，不落盘）`
      : `- 分层：env（环境限制）｜habits（用户习惯）｜role（本职工作，代码内 plugin/host/prompts.js，不落盘）`,
    `- 层总量上限：${layersBudget}B（settings \`promptLayersBudgetBytes\`，范围 ${PROMPT_LAYERS_BUDGET_LIMITS.min}–${PROMPT_LAYERS_BUDGET_LIMITS.max}；写入超限拒绝、注入超限 warn）`,
    `- 单文件 ${LAYER_MAX_BYTES}B 与公告长度仅参考（不再按单文件拒绝/跳过注入；公告不截断）`,
    `- 校验口径：每条 env 项须含「最后验证日期 + DSH 版本 + 依据 file:line」`,
    `- 当前 DSH 版本：${dshVersion}（来源：${isNonEmptyString(snapshot.version?.source) ? snapshot.version.source : '未知'}）`,
  ]
  if (snapshot.needsReview === true) {
    lines.push(`⚠ 需复核 env：当前 DSH 版本 ${dshVersion} ≠ env 记录 ${snapshot.envRecordedVersion ?? '缺失'} ⇒ 请复核 env 每条后更新 env 文件头 dshVersion 与各条「DSH 版本」`)
  }
  // 2026-12-02 用户裁定「改这些提示词没必要测试或警告，不至于格式影响注入」：
  // env/habits/公告 **只受层总量（token）限制**；格式（三字段）**整套校验已删除**——
  // 函数 `validateEnvEntries`、快照 `validation` 字段、看板 `validation` 投影、相关测试断言全部移除。
  // 用户可直接改这三个文件，唯一硬门 = `promptLayersBudgetBytes`（层总量）。
  let injectedAny = false
  // F 环：按面选注入层（总管面 = ['env']；秘书面 = ['env','habits']）。
  for (const layer of layersForSurface(surfaceKey)) {
    const got = isObject(layers[layer]) ? layers[layer] : undefined
    const label = LAYER_LABELS[layer] ?? layer
    if (got === undefined || got.ok !== true) {
      // 早期版本 Ring3 attempt4（B1 阻断修复）：「缺文件注入文案按真实写点改写」——读路径（看板/status/pre-step）
      // 不创建文件；默认种子只在会话面激活注入点写入，所以这里不能再说「插件启动时已写种子」。
      lines.push(`- ${label}：未找到（期望 ${layerPathOf(snapshot.workspace, layer) ?? `<workspace>/.superagent/prompts/${LAYER_FILES[layer]}`}）。读路径不创建/不写文件：默认种子只在会话面激活注入点写入；若刚激活仍缺失 ⇒ 检查路径/权限，或由秘书手工创建该文件。`)
      continue
    }
    lines.push(`- ${label} 来源：${got.path}｜更新：${got.updatedAt ?? '未知'}｜size：${got.bytes}B（单文件参考 ${LAYER_MAX_BYTES}B）`)
    const text = typeof got.text === 'string' ? got.text.trim() : ''
    if (text === '') continue
    lines.push(`## ${label}`)
    lines.push(text)
    injectedAny = true
  }
  if (injectedAny !== true) {
    lines.push(managerSurface ? '（本回合无 env 全文可注入；按上面告警处置。）' : '（本回合无 env/habits 全文可注入；按上面告警处置。）')
  }
  return lines.join('\n')
}

/**
 * 写单层文件（早期：单文件参考值不再拒绝写入；层总量在 pre-step/校验写路径判定；只写 workspace 内）。
 *
 * @param {string} workspace
 * @param {'env'|'habits'} layer
 * @param {string} text
 * @param {{now?: Function, by?: string}} [options]
 */
export function writeLayer(workspace, layer, text, options = {}) {
  const o = isObject(options) ? options : {}
  const path = layerPathOf(workspace, layer)
  if (path === undefined) return { ok: false, code: 'prompt-layer/unknown-layer', message: `unknown layer: ${String(layer)}` }
  if (typeof text !== 'string') return { ok: false, code: 'prompt-layer/invalid-text', message: 'text must be a string' }
  if (isPathInsideWorkspace(workspace, path) !== true) return { ok: false, code: 'prompt-layer/path-escape', message: 'layer path escapes workspace' }
  const bytes = byteLengthOf(text)
  // 早期版本 R2：文件级只读锁是主防线——直写只读文件**明确拒绝**（不静默解锁）。
  // 合法写路径：`tools/write-prompt-layer.mjs`；`prompts.archive` 内部显式清锁→写→恢复。
  const lock = promptLayerLockStateOf(workspace, layer)
  if (lock.ok === true && lock.exists === true && lock.readOnly === true) {
    return {
      ok: false,
      code: PROMPT_LAYER_READ_ONLY_CODE,
      layer,
      path,
      readOnly: true,
      message: `${layer}.md 为只读文件（R2 文件级守卫）⇒ 拒绝直接写入；请走 node ${PROMPT_LAYER_WRITE_TOOL}（越界写会被拒绝并保持只读）`,
    }
  }
  const nowFn = typeof o.now === 'function' ? o.now : () => new Date()
  const at = nowFn().toISOString()
  try {
    const dir = dirname(path)
    if (existsSync(dir) !== true) mkdirSync(dir, { recursive: true })
    writeFileSync(path, text, 'utf8')
    return { ok: true, layer, path, bytes, limit: LAYER_MAX_BYTES, limitSemantics: 'reference', sha256: sha256Of(text), at, by: typeof o.by === 'string' ? o.by : null }
  } catch (error) {
    return { ok: false, code: 'prompt-layer/write-failed', layer, path, message: String(error) }
  }
}

/** 拆文件为 { header, blocks:[{title, text}] }（按 `## ` 分块；保留首块前的内容）。 */
function splitLayerBlocks(text) {
  const source = typeof text === 'string' ? text : ''
  const matches = [...source.matchAll(/^## +.*$/gm)]
  if (matches.length === 0) return { header: source, blocks: [] }
  const header = source.slice(0, matches[0].index)
  const blocks = []
  for (let index = 0; index < matches.length; index += 1) {
    const start = matches[index].index
    const end = index + 1 < matches.length ? matches[index + 1].index : source.length
    const blockText = source.slice(start, end)
    const title = (matches[index][0] ?? '').replace(/^## +/, '').trim()
    blocks.push({ title, text: blockText })
  }
  return { header, blocks }
}

/** 归档 README 内容（只移不删说明；幂等：存在即不覆盖）。 */
function archiveReadmeText() {
  return [
    '# 提示词分层归档（只移不删）',
    '',
    '- 本目录由 fw supreagent 插件（dev62 Ring3 C1）写入：env/habits 因里程碑整理或**层总量超限**时，',
    '  旧条目**从当期文件移入**这里（`env-<YYYY-MM-DD>.md` / `habits-<YYYY-MM-DD>.md`），**不删除**。',
    '- 恢复方式：手工把需要的条目复制回 `../env.md` / `../habits.md`（恢复后 env+habits+公告 注入块合计须在层总量预算内；',
    '  默认 17,100B，settings `promptLayersBudgetBytes` 可调 5,000–50,000）。',
    '- 归档动作入口：看板 action `prompts.archive`（payload `{layer: env|habits, titles?, keepLatest?}`）；',
    '  插件不自动改内容（里程碑只注入一行整理提示，整理由秘书执行）。',
    '',
  ].join('\n')
}

/**
 * 早期版本 R1 §3：候选内容的预算预校验（**纯读，不改盘**）。
 * 早期版本 R2：导出为**同一把尺子**，供归档「先算后写」与唯一校验写路径
 * `tools/write-prompt-layer.mjs`（以及归档写后复算）共用——⛔ 不写第二套限值判据。
 *
 * 用候选文本替换目标层后，与当前公告/role 用同一尺子（`prompt-budget.js`）计量两面；仍超**层总量预算**
 * （`settings.promptLayersBudgetBytes`，默认 17,100B）⇒ `ok:false`，调用方必须零写入并返回结构化 sizes/limits。
 * 单文件参考值（6,144B）只作信息字段（`singleFile`），**不再参与 ok 判定**（早期）。
 *
 * @param {string} workspace
 * @param {'env'|'habits'} layer
 * @param {string} nextText 候选当期文件文本（尚未写盘）
 * @param {{readAnnouncement?:Function, dshVersion?:string}} [options]
 */
export function precheckPromptLayersBudget(workspace, layer, nextText, options = {}) {
  const o = isObject(options) ? options : {}
  const nextBytes = byteLengthOf(nextText)
  const singleFile = { layer, bytes: nextBytes, limit: LAYER_MAX_BYTES, limitSemantics: 'reference', ok: nextBytes <= LAYER_MAX_BYTES }
  // 失败分支也回显可用的层总量预算（读 settings 单源；不可读 ⇒ 默认）。
  const fallbackBudget = byteBudgetFor(resolveLayersBudgetBytesOf(workspace, o))
  try {
    const snapshot = readLayersSnapshot(workspace, {
      seed: false,
      ...(typeof o.dshVersion === 'string' && o.dshVersion !== '' ? { dshVersion: o.dshVersion } : {}),
    })
    if (snapshot.ok !== true) {
      return {
        ok: false,
        code: 'prompt-layer/budget-check-failed',
        message: `预算预校验不可用（${snapshot.code ?? 'snapshot-unavailable'}）⇒ 拒绝归档（零写入）`,
        singleFile,
        sizes: null,
        limits: { maxBytes: LAYER_MAX_BYTES, layers: fallbackBudget.layers, role: fallbackBudget.role, face: fallbackBudget.face },
        over: [],
        surfaces: {},
      }
    }
    const layers = { ...snapshot.layers }
    const prev = isObject(layers[layer]) ? layers[layer] : {}
    layers[layer] = {
      ...prev,
      ok: true,
      exists: true,
      text: nextText,
      bytes: nextBytes,
      overLimit: singleFile.ok !== true,
      sha256: sha256Of(nextText),
      hash16: hash16Of(nextText),
    }
    const hypothetical = { ...snapshot, layers }
    const layersLimitBytes = Number.isInteger(snapshot.limits?.layersBudgetBytes)
      ? snapshot.limits.layersBudgetBytes
      : resolveLayersBudgetBytesOf(workspace, o)
    const budgetLimits = byteBudgetFor(layersLimitBytes)
    const announcementBlock = announcementBlockOf(workspace, o)
    const surfaces = {}
    const over = []
    for (const surface of ['secretary', 'manager']) {
      const block = formatLayerInjection(hypothetical, { surface })
      const measure = measurePromptBudget({
        surface,
        roleText: surface === 'manager' ? MANAGER_PROMPT : MAIN_PROMPT,
        layersBlock: block,
        announcementBlock,
        layersLimitBytes,
      })
      surfaces[surface] = {
        ok: measure.ok,
        bytes: measure.bytes,
        limits: measure.limits,
        over: measure.over,
        layersBlockBytes: byteLengthOf(block),
        announcementBlockBytes: byteLengthOf(announcementBlock),
      }
      if (measure.ok !== true) over.push(...measure.over.map((row) => ({ ...row, surface })))
    }
    const ok = over.length === 0
    return {
      ok,
      code: ok ? null : 'prompt-layer/budget-exceeded',
      message: ok
        ? null
        : `候选内容仍超层总量预算（${over.map((row) => `${row.label} ${row.bytes}B>${row.limit}B`).join('；')}）⇒ 拒绝写入（零写入；层总量预算 ${budgetLimits.layers}B，settings \`promptLayersBudgetBytes\` 可调）`,
      singleFile,
      sizes: {
        [layer]: { currentBytes: Number.isFinite(prev.bytes) ? prev.bytes : null, nextBytes, limit: LAYER_MAX_BYTES, limitSemantics: 'reference' },
        surfaces: Object.fromEntries(Object.entries(surfaces).map(([surface, row]) => [surface, {
          layersPlusAnnouncement: row.bytes.layersPlusAnnouncement,
          limit: row.limits.layers,
        }])),
      },
      limits: {
        maxBytes: LAYER_MAX_BYTES,
        layers: budgetLimits.layers,
        role: PROMPT_BYTE_BUDGET.role,
        face: budgetLimits.face,
      },
      over,
      surfaces,
    }
  } catch (error) {
    return {
      ok: false,
      code: 'prompt-layer/budget-check-failed',
      message: `预算预校验异常（${String(error)}）⇒ 拒绝归档（零写入）`,
      singleFile,
      sizes: null,
      limits: { maxBytes: LAYER_MAX_BYTES, layers: fallbackBudget.layers, role: fallbackBudget.role, face: fallbackBudget.face },
      over: [],
      surfaces: {},
    }
  }
}

/**
 * 把 env/habits 的旧条目移入 `归档/`（**只移不删** + README；路径不得越界）。
 *
 * @param {string} workspace
 * @param {'env'|'habits'} layer
 * @param {{titles?: string[], keepLatest?: number, reason?: string, now?: Function, by?: string}} [options]
 *   titles：要移走的条目标题（精确匹配 `## ` 后标题）；keepLatest：只保留最新 N 条（其余移走）。
 * @returns {object} `{ok, moved:[{title,bytes}], archivePath, readmePath, remainingBytes}`
 */
export function archiveLayerEntries(workspace, layer, options = {}) {
  const o = isObject(options) ? options : {}
  const read = readLayer(workspace, layer)
  if (read.ok !== true) return { ok: false, code: read.code ?? 'prompt-layer/read-failed', layer, message: read.message ?? 'layer unreadable' }
  const { header, blocks } = splitLayerBlocks(read.text)
  if (blocks.length === 0) return { ok: false, code: 'prompt-layer/no-entries', layer, message: 'no entries to archive' }
  const titles = Array.isArray(o.titles) ? o.titles.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : []
  const keepLatest = Number.isInteger(o.keepLatest) ? Math.max(0, o.keepLatest) : undefined
  const selected = new Set()
  if (titles.length > 0) {
    for (const title of titles) {
      const matched = blocks.findIndex((block) => block.title === title)
      if (matched >= 0) selected.add(matched)
    }
  } else if (keepLatest !== undefined) {
    for (let index = 0; index < Math.max(0, blocks.length - keepLatest); index += 1) selected.add(index)
  }
  if (selected.size === 0) return { ok: false, code: 'prompt-layer/no-match', layer, message: 'no matching entries (pass titles or keepLatest)', total: blocks.length }
  const moved = []
  const kept = []
  blocks.forEach((block, index) => {
    if (selected.has(index)) moved.push(block)
    else kept.push(block)
  })
  const remainingText = `${header}${kept.map((block) => block.text).join('')}`
  // 早期：先算后写——移动后仍超**层总量预算** ⇒ 零写入拒绝（含 sizes/limits 供 board 返回）。
  const precheck = precheckPromptLayersBudget(workspace, layer, remainingText, o)
  if (precheck.ok !== true) {
    return {
      ok: false,
      code: precheck.code ?? 'prompt-layer/budget-exceeded',
      layer,
      message: precheck.message ?? 'archive would exceed prompt budget',
      singleFile: precheck.singleFile ?? null,
      sizes: precheck.sizes ?? null,
      limits: precheck.limits ?? null,
      over: Array.isArray(precheck.over) ? precheck.over : [],
      surfaces: precheck.surfaces ?? null,
      total: blocks.length,
    }
  }
  // 早期版本 R2：文件级守卫与归档兼容——
  // 写前清只读（唯一校验写路径的临时解锁只在本次同步调用内）→ 写→ **写后复算预算** → 通过恢复只读；
  // 写后复算失败/归档写失败 ⇒ 回滚原内容并恢复**原只读状态**（零净写入，文件不会因失败留在可写态）。
  const lockBefore = promptLayerLockStateOf(workspace, layer)
  const wasReadOnly = lockBefore.ok === true && lockBefore.readOnly === true
  const unlock = setPromptLayerReadOnly(workspace, layer, false)
  if (unlock.ok !== true) {
    return {
      ok: false,
      code: unlock.code ?? 'prompt-layer/lock-failed',
      layer,
      message: `归档前清除只读失败：${unlock.message ?? unlock.code ?? 'unknown'}（零写入）`,
      moved: [],
      kept: kept.length,
    }
  }
  const restoreLock = (readOnly) => {
    const got = setPromptLayerReadOnly(workspace, layer, readOnly)
    return got.ok === true ? null : { code: got.code ?? 'prompt-layer/lock-failed', message: got.message ?? null }
  }
  const restoreOriginalContent = () => {
    try {
      return writeLayer(workspace, layer, read.text, { now: o.now, by: o.by })
    } catch (error) {
      return { ok: false, code: 'prompt-layer/write-failed', message: String(error) }
    }
  }
  const writeBack = writeLayer(workspace, layer, remainingText, { now: o.now, by: o.by })
  if (writeBack.ok !== true) {
    const lockError = restoreLock(wasReadOnly)
    return {
      ok: false,
      code: writeBack.code ?? 'prompt-layer/write-failed',
      layer,
      message: writeBack.message ?? 'write failed',
      moved: [],
      kept: kept.length,
      ...(lockError === null ? {} : { lockError }),
    }
  }
  // R2 第二道校验（R1「先算后写」之外）：以**写后真实内容**复算同一尺子；失败即回滚（零净写入）。
  const afterRead = readLayer(workspace, layer)
  const postCheck = afterRead.ok === true
    ? precheckPromptLayersBudget(workspace, layer, afterRead.text, o)
    : {
        ok: false,
        code: 'prompt-layer/budget-check-failed',
        message: `写后复算不可用（${afterRead.code ?? 'read-failed'}）⇒ 回滚归档（零净写入）`,
        singleFile: null,
        sizes: null,
        limits: null,
        over: [],
        surfaces: null,
      }
  if (postCheck.ok !== true) {
    const rollback = restoreOriginalContent()
    const lockError = restoreLock(wasReadOnly)
    return {
      ok: false,
      code: postCheck.code ?? 'prompt-layer/budget-exceeded',
      layer,
      message: postCheck.message ?? 'archive would exceed prompt budget',
      singleFile: postCheck.singleFile ?? null,
      sizes: postCheck.sizes ?? null,
      limits: postCheck.limits ?? null,
      over: Array.isArray(postCheck.over) ? postCheck.over : [],
      surfaces: postCheck.surfaces ?? null,
      total: blocks.length,
      rolledBack: rollback.ok === true,
      ...(lockError === null ? {} : { lockError }),
    }
  }
  const dir = archiveDirOf(workspace)
  if (dir === undefined) {
    restoreOriginalContent()
    const lockError = restoreLock(wasReadOnly)
    return { ok: false, code: 'prompt-layer/unknown-layer', layer, ...(lockError === null ? {} : { lockError }) }
  }
  const nowFn = typeof o.now === 'function' ? o.now : () => new Date()
  const stamp = dayStamp(nowFn())
  const archivePath = join(dir, `${layer}-${stamp}.md`)
  const readmePath = join(dir, ARCHIVE_README_FILE)
  try {
    if (existsSync(dir) !== true) mkdirSync(dir, { recursive: true })
    const archiveExists = existsSync(archivePath) === true
    const movedText = moved.map((block) => block.text.replace(/\s+$/, '')).join('\n\n')
    const archiveContent = archiveExists
      ? `${readFileSync(archivePath, 'utf8').replace(/\s+$/, '')}\n\n${movedText}\n`
      : `# ${layer} 归档（${stamp}，只移不删；来源：${read.path}）\n\n${movedText}\n`
    writeFileSync(archivePath, archiveContent, 'utf8')
    if (existsSync(readmePath) !== true) writeFileSync(readmePath, archiveReadmeText(), 'utf8')
    // 归档成功后恢复只读（R2：文件级守卫不因合法写而降级；原为可写的旧环境也在此收口）。
    const lockAfter = setPromptLayerReadOnly(workspace, layer, true)
    return {
      ok: true,
      layer,
      moved: moved.map((block) => ({ title: block.title, bytes: byteLengthOf(block.text) })),
      archivedBytes: byteLengthOf(movedText),
      archivePath,
      readmePath,
      remainingBytes: byteLengthOf(remainingText),
      limit: postCheck.limits?.layers ?? resolveLayersBudgetBytesOf(workspace, o),
      singleFileLimit: LAYER_MAX_BYTES,
      reason: typeof o.reason === 'string' ? o.reason : null,
      at: nowFn().toISOString(),
      readOnly: lockAfter.ok === true && lockAfter.readOnly === true,
      ...(lockAfter.ok === true ? {} : { lockError: { code: lockAfter.code ?? 'prompt-layer/lock-failed', message: lockAfter.message ?? null } }),
    }
  } catch (error) {
    // 归档失败 ⇒ 尽力回滚当期文件（把 moved 写回），并恢复原只读状态，避免"条目消失/守卫降级"。
    restoreOriginalContent()
    const lockError = restoreLock(wasReadOnly)
    return { ok: false, code: 'prompt-layer/archive-failed', layer, message: String(error), ...(lockError === null ? {} : { lockError }) }
  }
}

/**
 * 里程碑整理提示（纯规划；幂等去重按 cause+ref；注入文本**单行**）。
 *
 * @param {object} state `.superagent/state.json` 内容
 * @param {{cause?: string, ref?: string|null, workspace?: string, now?: Function}} [options]
 * @returns {{ok:true, changed:boolean, key:string, marker:object, text:string}}
 */
export function planLayerMilestone(state, options = {}) {
  const o = isObject(options) ? options : {}
  const nowFn = typeof o.now === 'function' ? o.now : () => new Date()
  const now = nowFn()
  const cause = typeof o.cause === 'string' && o.cause !== '' ? o.cause : 'milestone'
  const ref = typeof o.ref === 'string' && o.ref !== '' ? o.ref : null
  const key = `milestone:${cause}:${ref ?? dayStamp(now)}`
  const prev = isObject(state?.[PROMPT_LAYERS_STATE_KEY]) ? state[PROMPT_LAYERS_STATE_KEY] : undefined
  const baseDir = typeof o.workspace === 'string' && o.workspace !== ''
    ? join(o.workspace, ...PROMPT_LAYERS_DIR)
    : `<workspace>/${SUPERAGENT_DIR}/prompts`
  if (prev !== undefined && prev.key === key) {
    return { ok: true, changed: false, key, marker: { ...prev }, text: '' }
  }
  // 早期版本 Ring3 attempt4（M1 修复）：注入文本必须是**单行**（票面「注入一行整理提示」+ 早期版本 C9 口径；
  // 参照 m45-12 一行注入样式）——路径/层总量口径/归档入口/盘点指针全部内联，禁止换行。
  // 早期：单文件 6144B 降为参考值；唯一硬门=层总量（settings promptLayersBudgetBytes 可调）。
  const text = `【提示词分层｜里程碑整理】请全量整理 env+habits：${baseDir}/{env,habits}.md（唯一硬门：层总量 env+habits+公告 ≤ settings.promptLayersBudgetBytes（默认 ${PROMPT_LAYERS_BUDGET_LIMITS.defaultBytes}B、范围 ${PROMPT_LAYERS_BUDGET_LIMITS.min}–${PROMPT_LAYERS_BUDGET_LIMITS.max}）；单文件 ${LAYER_MAX_BYTES}B 仅参考；每条 env 需「最后验证日期 + DSH 版本 + 依据 file:line」；旧条目移入 ${baseDir}/${ARCHIVE_DIR_NAME}/——只移不删 + README，看板 action \`prompts.archive\` payload {layer:env|habits,titles?/keepLatest?}；盘点/校验：看板快照 \`promptLayers\`（GET /superagent/api/board）或 \`superagent_status.promptLayers\`；插件不自动改内容，整理由你（秘书）执行；同一里程碑 key 幂等，不重复提示）`
  const marker = {
    schemaVersion: PROMPT_LAYERS_SCHEMA_VERSION,
    key,
    cause,
    ref,
    at: now.toISOString(),
    injectedAt: null,
    injectedOk: null,
  }
  return { ok: true, changed: true, key, marker, text }
}

/** 把任意时间输入归一成 Date（非法 ⇒ 当前时间；纯函数，不抛）。 */
function milestoneDateOf(value) {
  try {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? new Date() : value
    const parsed = new Date(typeof value === 'string' ? value : Number(value))
    return Number.isNaN(parsed.getTime()) ? new Date() : parsed
  } catch {
    return new Date()
  }
}

/**
 * 里程碑触发来源归一（纯函数；chainId/ticketId 从 ref 与 state 现场反查，⛔ 不猜）。
 *  - ref 是链号（state.chains 命中，或形如 `C-…`）⇒ chainId；
 *  - ref 是票号（state.tickets 命中）⇒ ticketId + 该票 chainId（R6 的 chain-cleanup 触发即此形态）。
 *
 * @param {object} state 当前 state（只读）
 * @param {string} cause
 * @param {string|null} ref
 * @returns {{cause:string, ref:string|null, chainId:string|null, ticketId:string|null}}
 */
export function milestoneSourceOf(state, cause, ref) {
  const causeText = typeof cause === 'string' && cause !== '' ? cause : 'milestone'
  const refText = typeof ref === 'string' && ref.trim() !== '' ? ref.trim() : null
  const out = { cause: causeText, ref: refText, chainId: null, ticketId: null }
  if (refText === null) return out
  try {
    const chain = isObject(state?.chains) && isObject(state.chains[refText]) ? state.chains[refText] : undefined
    const ticket = isObject(state?.tickets) && isObject(state.tickets[refText]) ? state.tickets[refText] : undefined
    if (chain !== undefined) out.chainId = refText
    else if (ticket !== undefined) {
      out.ticketId = refText
      out.chainId = isNonEmptyString(ticket.chainId) ? String(ticket.chainId).trim() : null
    }
    // 兜底（state 行已清理/测试夹具）：按 ID 前缀认链号/票号，⛔ 不编造其归属链。
    if (out.chainId === null && /^C-/i.test(refText)) out.chainId = refText
    else if (out.ticketId === null && /^T-/i.test(refText) && out.chainId === null) out.ticketId = refText
  } catch {
    /* fail-soft：脏 state ⇒ 只回 cause/ref */
  }
  return out
}

/** 新窗口记录（单条触发；纯函数）。 */
function newMilestoneWindowRecord(input) {
  const now = milestoneDateOf(input.now)
  const windowMs = Number.isFinite(input.windowMs) && input.windowMs > 0 ? input.windowMs : PROMPT_LAYERS_MILESTONE_WINDOW_MS
  return {
    schemaVersion: PROMPT_LAYERS_SCHEMA_VERSION,
    contentHash: input.contentHash,
    windowMs,
    windowStartedAt: now.toISOString(),
    windowEndsAt: new Date(now.getTime() + windowMs).toISOString(),
    injectedAt: null,
    injectedOk: null,
    injectedTo: null,
    injectedMode: null,
    flushing: false,
    mergedCount: 1,
    sources: [{ ...input.entry }],
    firstKey: input.key,
    lastKey: input.key,
    cause: input.entry.cause,
    ref: input.entry.ref,
    text: input.text,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  }
}

/** 把一条新触发并入窗口记录（纯函数：返回新对象，不改入参）。 */
function mergeMilestoneWindowRecord(record, entry) {
  const sources = Array.isArray(record.sources) ? record.sources.slice() : []
  if (sources.length < PROMPT_LAYERS_MILESTONE_MAX_SOURCES) sources.push({ ...entry })
  const mergedCount = (Number.isInteger(record.mergedCount) && record.mergedCount > 0 ? record.mergedCount : 1) + 1
  return {
    ...record,
    sources,
    mergedCount,
    lastKey: entry.key,
    updatedAt: entry.at,
  }
}

/**
 * 内容窗口规划（纯函数；**不写 state**）：按内容 hash + 短窗口决定本次是
 *  - `start`：开新窗口（窗口末合并注入一条；若旧窗口已过期但未注入 ⇒ 返回 `stale` 由调用方先补注入）；
 *  - `merge-pending`：同文案且窗口未注入 ⇒ 并入同一条（窗口末一次注入，带合并计数）；
 *  - `merge-injected`：同文案且本窗口已注入 ⇒ 仅静默合并计数（窗口内不再注入，⛔ 不重复）。
 *
 * @param {object} state 当前 state（只读）
 * @param {{text:string, key:string, cause?:string, ref?:string|null, chainId?:string|null,
 *   ticketId?:string|null, now?:Date|string|number, windowMs?:number}} options
 * @returns {{ok:true, action:'start'|'merge-pending'|'merge-injected', changed:boolean,
 *   record:object, stale:object|null, dedupe:boolean, text:string, windowEndsAt:string}
 *   | {ok:false, code:string, message:string}}
 */
export function planMilestoneContentWindow(state, options = {}) {
  try {
    const o = isObject(options) ? options : {}
    const text = typeof o.text === 'string' ? o.text : ''
    if (text === '') return { ok: false, code: 'prompt-layer/milestone-empty-text', message: '里程碑注入文本为空' }
    const now = milestoneDateOf(o.now)
    const nowMs = now.getTime()
    const windowMs = Number.isFinite(o.windowMs) && o.windowMs > 0 ? o.windowMs : PROMPT_LAYERS_MILESTONE_WINDOW_MS
    const contentHash = hash16Of(text)
    const entry = {
      key: typeof o.key === 'string' ? o.key : '',
      cause: typeof o.cause === 'string' && o.cause !== '' ? o.cause : 'milestone',
      ref: typeof o.ref === 'string' && o.ref !== '' ? o.ref : null,
      chainId: typeof o.chainId === 'string' && o.chainId !== '' ? o.chainId : null,
      ticketId: typeof o.ticketId === 'string' && o.ticketId !== '' ? o.ticketId : null,
      at: now.toISOString(),
    }
    const prev = isObject(state?.[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY]) ? state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] : undefined
    const prevStartedMs = Date.parse(isNonEmptyString(prev?.windowStartedAt) ? prev.windowStartedAt : '')
    const elapsed = Number.isFinite(prevStartedMs) ? nowMs - prevStartedMs : Number.POSITIVE_INFINITY
    const sameContent = prev !== undefined && prev.contentHash === contentHash
    const prevInjected = isNonEmptyString(prev?.injectedAt)
    if (sameContent && prevInjected !== true) {
      const merged = mergeMilestoneWindowRecord(prev, entry)
      return {
        ok: true,
        action: 'merge-pending',
        changed: true,
        record: merged,
        stale: null,
        dedupe: true,
        text: buildMilestoneWindowText(merged),
        windowEndsAt: merged.windowEndsAt,
      }
    }
    if (sameContent && prevInjected === true && elapsed < windowMs) {
      const merged = mergeMilestoneWindowRecord(prev, entry)
      return {
        ok: true,
        action: 'merge-injected',
        changed: true,
        record: merged,
        stale: null,
        dedupe: true,
        text: buildMilestoneWindowText(merged),
        windowEndsAt: merged.windowEndsAt,
      }
    }
    const record = newMilestoneWindowRecord({ contentHash, windowMs, now, entry, key: entry.key, text })
    // 旧窗口过窗但**未注入**（定时器丢失/进程重启）⇒ 本次先补注入旧窗口，不丢。
    const stale = prev !== undefined && prevInjected !== true ? { ...prev, flushing: false } : null
    return { ok: true, action: 'start', changed: true, record, stale, dedupe: false, text, windowEndsAt: record.windowEndsAt }
  } catch (error) {
    return { ok: false, code: 'prompt-layer/milestone-window-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 单条窗口记录的**触发标识**（展示用；纯函数；⛔ 不参与内容 hash/幂等判定）。
 *
 * 早期版本 R3：不同里程碑 key 的提示正文此前完全相同
 *（通用文案不含 cause/票号/链号）⇒ 用户视角「重复两次」。展示层在正文尾部标注本次触发 key 以便区分；
 * 优先用窗口来源的 `key`（= `milestone:<cause>:<ref>`，含票号/链号），缺省回退 `cause:ref`。
 *
 * @param {object} record 窗口记录
 * @returns {string} 触发标识（取不到 ⇒ 空串）
 */
function milestoneTriggerLabelOf(record) {
  try {
    const r = isObject(record) ? record : {}
    const sources = Array.isArray(r.sources) ? r.sources.filter(isObject) : []
    const first = sources.length > 0 ? sources[0] : {}
    const key = isNonEmptyString(first?.key) ? first.key.trim() : (isNonEmptyString(r.firstKey) ? r.firstKey.trim() : '')
    if (key !== '') return key
    const cause = isNonEmptyString(first?.cause) ? first.cause.trim() : (isNonEmptyString(r.cause) ? r.cause.trim() : '')
    let ref = ''
    for (const candidate of [first?.ref, first?.ticketId, first?.chainId, r.ref]) {
      if (isNonEmptyString(candidate) && candidate.trim() !== '') {
        ref = candidate.trim()
        break
      }
    }
    if (cause !== '' && ref !== '') return `${cause}:${ref}`
    if (ref !== '') return ref
    return cause
  } catch {
    return ''
  }
}

/**
 * 窗口记录的**合并后注入文本**（一行；单条触发 = 原文 + 本次触发 key 标注；合并 >1 时追加合并计数/来源数）。
 * 来源链数优先按 chainId 去重（R6 的 chain-cleanup ticketId 会反查到链）；无链号时回退 ref。
 *
 * 早期版本 R3 [E9C]：「本次触发 key」只加在**展示文本**上；内容 hash / 60s 窗口合并 / 同 cause+ref
 * marker 幂等判定仍基于未变的 `record.text`（`planMilestoneContentWindow` 入口文本），⛔ 不改变幂等语义。
 *
 * @param {object} record 窗口记录
 * @returns {string} 单行文本
 */
export function buildMilestoneWindowText(record) {
  try {
    const r = isObject(record) ? record : {}
    const base = typeof r.text === 'string' ? r.text : ''
    if (base === '') return ''
    const mergedCount = Number.isInteger(r.mergedCount) && r.mergedCount > 0 ? r.mergedCount : 1
    const sources = Array.isArray(r.sources) ? r.sources.filter(isObject) : []
    const chainIds = []
    const refs = []
    for (const source of sources) {
      const chainId = isNonEmptyString(source.chainId) ? source.chainId.trim() : ''
      if (chainId !== '') {
        if (!chainIds.includes(chainId)) chainIds.push(chainId)
        continue
      }
      const ref = isNonEmptyString(source.ref) ? source.ref.trim() : (isNonEmptyString(source.key) ? source.key.trim() : '')
      if (ref !== '' && !refs.includes(ref)) refs.push(ref)
    }
    const names = chainIds.length > 0 ? chainIds : refs
    const sourceCount = names.length
    if (mergedCount <= 1 && sourceCount <= 1) {
      // E9C：单条触发的正文必须能按 key/票号/链号区分（否则不同里程碑看起来是「同一提示重复两次」）。
      const trigger = milestoneTriggerLabelOf(r)
      return trigger === '' ? base : `${base}｜本次触发 ${trigger}`
    }
    const label = chainIds.length > 0 ? '来源链' : '来源'
    const shown = names.slice(0, 5).join('、')
    const more = names.length > 5 ? `…（+${names.length - 5}）` : ''
    return `${base}｜合并 ${mergedCount} 条触发（${label} ${Math.max(sourceCount, 1)} 个：${shown}${more}）`
  } catch {
    return typeof record?.text === 'string' ? record.text : ''
  }
}

/** 看板/superagent_status 的提示词分层**只读**视图（含超限/校验/需复核/里程碑指针）。 */
export function layerStatusForBoard(workspace, options = {}) {
  const o = isObject(options) ? options : {}
  try {
    // 早期版本 Ring3 attempt4（B1 阻断修复）：看板/status 是**读路径**——强制 seed:false（调用方即使传 seed:true 也忽略），
    // 空目录不得创建 `.superagent/`（口径 执行口径:139「读路径零写入」）。
    const snapshot = readLayersSnapshot(workspace, { ...o, seed: false })
    if (snapshot.ok !== true) return { ok: false, code: snapshot.code ?? 'prompt-layer/status-failed' }
    const layerView = (layer) => {
      const got = isObject(snapshot.layers[layer]) ? snapshot.layers[layer] : {}
      const meta = parseLayerHeaderMeta(got.text)
      return {
        exists: got.ok === true,
        path: got.path ?? layerPathOf(workspace, layer) ?? null,
        bytes: Number.isFinite(got.bytes) ? got.bytes : 0,
        limit: LAYER_MAX_BYTES,
        limitSemantics: 'reference',
        overLimit: got.overLimit === true,
        updatedAt: got.updatedAt ?? null,
        sha16: got.hash16 ?? null,
        recordedDshVersion: meta.dshVersion ?? null,
        code: got.ok === true ? null : (got.code ?? null),
      }
    }
    // 早期版本 R11-I：token 预算 10K/7K/3K **只读**告警视图（status/看板共用）。
    // 计量对象＝真实注入块（role 正文 + 本面分层块 + 公告块），口径单源 `host/prompt-budget.js`；
    // 本路径仍是**读路径**（seed:false；⛔ 不写盘、不抛），超限只回结构化字段（warn-only）。
    let budget
    try {
      let announcementBlock = ''
      try {
        const announcement = readWorkspaceAnnouncement(workspace)
        announcementBlock = typeof announcement?.block === 'string' ? announcement.block : ''
      } catch {
        announcementBlock = ''
      }
      budget = promptBudgetViewOf({
        layersLimitBytes: snapshot.limits?.layersBudgetBytes,
        secretary: {
          roleText: MAIN_PROMPT,
          layersBlock: formatLayerInjection(snapshot, { surface: 'secretary' }),
          announcementBlock,
        },
        manager: {
          roleText: MANAGER_PROMPT,
          layersBlock: formatLayerInjection(snapshot, { surface: 'manager' }),
          announcementBlock,
        },
      })
    } catch (error) {
      // fail-soft：预算视图不可用不影响分层盘点视图本身。
      budget = { ok: false, code: 'prompt-budget/status-failed', message: String(error), surfaces: {}, warnings: [], pointer: PROMPT_BUDGET_POINTER }
    }
    // 早期版本 R1 §4：只读补 lastValidAt/revertedAt（既有字段不变；本路径仍零写入）。
    let lastValid = { ok: true, exists: false, lastValidAt: null, revertedAt: null }
    try {
      lastValid = readLastValidState(workspace)
    } catch {
      lastValid = { ok: false, exists: false, lastValidAt: null, revertedAt: null }
    }
    budget = {
      ...budget,
      lastValidAt: isNonEmptyString(lastValid.lastValidAt) ? lastValid.lastValidAt : null,
      revertedAt: isNonEmptyString(lastValid.revertedAt) ? lastValid.revertedAt : null,
    }
    return {
      ok: true,
      dir: snapshot.dir,
      archiveDir: snapshot.archiveDir,
      limits: snapshot.limits,
      version: snapshot.version,
      needsReview: snapshot.needsReview === true,
      envRecordedVersion: snapshot.envRecordedVersion,

      layers: { env: layerView('env'), habits: layerView('habits') },
      milestone: isObject(o.state?.[PROMPT_LAYERS_STATE_KEY]) ? { ...o.state[PROMPT_LAYERS_STATE_KEY] } : null,
      // token 预算只读视图（含每面 bytes/tokens/limits/over；超限 = warnings 非空，仅告警不阻断）。
      budget,
      pointer: `${isNonEmptyString(snapshot.dir) ? snapshot.dir : `<workspace>/${SUPERAGENT_DIR}/prompts`}/{env,habits}.md`,
    }
  } catch (error) {
    return { ok: false, code: 'prompt-layer/status-failed', message: String(error) }
  }
}

/**
 * `agent/pre-step` 注入器工厂（内容变化才注入；hash 去重；永不阻断回合）。
 *
 * 早期版本 R1：注入前先过**写入预算守卫**（`guardPromptLayersBudget`）——
 * 预算在限内 ⇒（**仅秘书面全量口径**）更新 last-valid 快照后正常注入；超限 ⇒ 不注入超限内容、
 * 按 last-valid 原子回退、写审计 `prompt-layers/budget-rejected`、注入**一行**告警（回退成功则注入回退后的合法块）。
 * 早期版本 R1 attempt2：一行告警另经 `injectLeadWarning` **投 lead**（生产=index.js
 * 既有单一漏斗 `injectLeadLine`），跨会话按 signature 持久 marker 去重；投递失败 fail-soft（不抛断 pre-step）。
 * 守卫全程 fail-soft（任何异常只 trace，不抛断 pre-step）。
 *
 * @param {{resolveWorkspace?: Function, surface?: 'secretary'|'manager', initialHash?: string|null,
 *   readSnapshot?: Function, format?: Function, trace?: Function, now?: Function,
 *   appendEvent?: Function, readAnnouncement?: Function,
 *   injectLeadWarning?: (workspace:string, text:string, context:object) => Promise<object>|object}} [deps]
 *   appendEvent：审计写入（`(workspace, event) => Promise`；index.js 注入真实 storage.appendEvent）。
 *   injectLeadWarning：一行告警投 lead（返回 `{ok, sessionId?, code?}`；失败不得抛，由本工厂兜底 trace）。
 * @returns {(payload: object, next: Function) => Promise<object>}
 */
export function createPromptLayersPreStepHandler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const resolveWorkspace = typeof d.resolveWorkspace === 'function' ? d.resolveWorkspace : () => undefined
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date()
  const surface = d.surface === 'manager' ? 'manager' : 'secretary'
  const readSnapshotFn = typeof d.readSnapshot === 'function'
    ? d.readSnapshot
    // 早期版本 Ring3 attempt4（B1 阻断修复）：pre-step 是读路径 ⇒ seed:false（不创建 .superagent/）。
    : (workspace) => readLayersSnapshot(workspace, { now: nowFn, seed: false })
  const formatFn = typeof d.format === 'function' ? d.format : formatLayerInjection
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const readAnnouncementFn = typeof d.readAnnouncement === 'function' ? d.readAnnouncement : undefined
  // 早期版本 R1 attempt2：一行告警投 lead 的注入点（缺省 ⇒ 不投，仅会话内告警）。
  const injectLeadWarningFn = typeof d.injectLeadWarning === 'function' ? d.injectLeadWarning : undefined
  const injected = new Map()
  // 早期版本 R1 §2 幂等：同一超限签名的一行告警只注入一次（回退后内容合法 ⇒ 下次自然不再告警）。
  let lastRejectSignature = ''
  if (typeof d.initialHash === 'string' && d.initialHash !== '') injected.set('__initial__', d.initialHash)
  // C-20261205-192 R1：**预算告警行**（`【提示词层】…`）走统一 inject 信封（kind=prompt-layers）；
  // env/habits 注入块与里程碑整理行各自带既有头，⛔ 不在本处二次装饰（保持块结构逐字不变）。
  const messageOf = (text) => {
    const raw = typeof text === 'string' ? text : ''
    const decorated = raw.startsWith(BUDGET_GUARD_WARNING_PREFIX)
      ? decorateInjectText(raw, {
          injectKind: 'prompt-layers',
          injectPtr: `${SUPERAGENT_DIR}/prompts/.state/last-valid/`,
        })
      : raw
    return {
      id: `superagent:prompt-layers:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      content: [{ type: 'text', text: decorated }],
      source: { kind: LAYER_MESSAGE_SOURCE_KIND },
    }
  }
  return async function promptLayersPreStepHandler(payload, next) {
    let decision
    decision = typeof next === 'function' ? await next() : { kind: 'enter', messages: [] }
    try {
      if (!isObject(decision) || decision.kind === 'reject') return decision
      const workspace = resolveWorkspace(payload?.agent)
      if (typeof workspace !== 'string' || workspace === '') return decision
      const snapshot = readSnapshotFn(workspace)
      if (!isObject(snapshot) || snapshot.ok !== true) return decision
      const key = `${surface}:${workspaceKeyOf(workspace)}`
      const budget = await guardPromptLayersBudget(workspace, snapshot, surface, {
        now: nowFn,
        trace: traceFn,
        appendEvent: appendEventFn,
        readSnapshot: readSnapshotFn,
        readAnnouncement: readAnnouncementFn,
        format: formatFn,
        previousSignature: lastRejectSignature,
      })
      if (budget.rejected === true) {
        const messages = []
        const signature = typeof budget.signature === 'string' ? budget.signature : ''
        const freshSignature = signature !== lastRejectSignature
        if (freshSignature) lastRejectSignature = signature
        // 早期版本 R1 attempt2：跨会话按 signature 去重（持久 marker，只认成功投递）。
        let warnedBefore = false
        try {
          const marker = readBudgetWarningMarker(workspace)
          warnedBefore = marker.ok === true && marker.exists === true && marker.delivered === true
            && signature !== '' && marker.signature === signature
        } catch {
          warnedBefore = false
        }
        // 触发会话内一行告警：同 handler 同签名只一次；其他会话已成功告警过同签名 ⇒ 不重复。
        if (freshSignature && warnedBefore !== true) messages.push(messageOf(budget.warning))
        // 投 lead：生产接 index.js 既有单一漏斗 `injectLeadLine`；失败 fail-soft（不记「已告警」⇒ 后续可重试）。
        if (warnedBefore !== true && typeof injectLeadWarningFn === 'function') {
          let delivery = { ok: false, code: 'not-attempted' }
          try {
            const sent = await injectLeadWarningFn(workspace, budget.warning, {
              signature,
              surface: budget.surface,
              kind: PROMPT_LAYERS_BUDGET_REJECTED_EVENT,
            })
            delivery = isObject(sent) ? sent : { ok: false, code: 'invalid-result' }
          } catch (error) {
            delivery = { ok: false, code: 'inject-threw', message: String(error) }
            traceFn(`prompt-layers budget warning lead inject failed: ${String(error)}`)
          }
          if (delivery.ok === true) {
            try {
              const written = await writeBudgetWarningMarker(workspace, {
                signature,
                surface: budget.surface,
                at: isNonEmptyString(budget.at) ? budget.at : nowFn().toISOString(),
                delivered: true,
                sessionId: isNonEmptyString(delivery.sessionId) ? delivery.sessionId : null,
                code: isNonEmptyString(delivery.code) ? delivery.code : null,
                warning: budget.warning,
              })
              if (written.ok !== true) traceFn(`prompt-layers budget warning marker write failed: ${written.code ?? ''} ${written.message ?? ''}`)
              else traceFn(`prompt-layers budget warning lead delivered session=${delivery.sessionId ?? '-'} signature=${signature}`)
            } catch (error) {
              traceFn(`prompt-layers budget warning marker write failed: ${String(error)}`)
            }
          } else {
            traceFn(`prompt-layers budget warning lead delivery failed: ${delivery.code ?? 'unknown'} signature=${signature}`)
          }
        }
        // 回退后重算仍在限内 ⇒ 注入回退后的合法块（内容 hash 去重，避免重复）。
        if (typeof budget.injectedBlock === 'string' && budget.injectedBlock.trim() !== '') {
          const rolledHash = sha256Of(budget.injectedBlock)
          if (injected.get(key) !== rolledHash) {
            messages.push(messageOf(budget.injectedBlock))
            injected.set(key, rolledHash)
            traceFn(`prompt-layers pre-step: injected rolled-back surface=${surface} workspace=${workspace} bytes=${byteLengthOf(budget.injectedBlock)}`)
          }
        }
        // 早期版本 R2：回退成功 ⇒ 内容已等于 last-valid 认证版本，立即恢复只读锁，
        // 避免「回退后仍可直写」的窗口；锁失败 fail-soft（只 trace，不阻断注入）。
        if (Array.isArray(budget.rollback?.reverted) && budget.rollback.reverted.length > 0) {
          try {
            const locked = setPromptLayersReadOnly(workspace, { readOnly: true })
            if (locked.ok !== true) traceFn(`prompt-layers read-only relock failed: ${(locked.errors ?? []).map((row) => `${row.layer}:${row.code ?? 'lock-failed'}`).join(';')}`)
            else if (locked.changed.length > 0) traceFn(`prompt-layers read-only relocked layers=${locked.changed.join(',')} workspace=${workspace}`)
          } catch (error) {
            traceFn(`prompt-layers read-only relock failed: ${String(error)}`)
          }
        }
        if (messages.length === 0) return decision
        return { ...decision, kind: 'enter', messages: [...(Array.isArray(decision.messages) ? decision.messages : []), ...messages] }
      }
      // 早期版本 R1 attempt2：last-valid 只由**秘书面全量口径**（role+本面分层块+公告）
      // 认证；总管面只注入 env（habits 可能超限），其预算通过不得写快照（否则回退源被未认证 habits 污染）。
      if (budget.surface === 'secretary' && budget.measure?.ok === true) {
        try {
          const updated = await updateLastValidSnapshot(workspace, snapshot, { now: nowFn })
          if (updated.ok !== true) traceFn(`prompt-layers last-valid snapshot failed: ${updated.code ?? ''} ${updated.message ?? ''}`)
        } catch (error) {
          traceFn(`prompt-layers last-valid snapshot failed: ${String(error)}`)
        }
      }
      // 早期版本 R2：预算在限内的注入成功后把 env/habits 设为**只读**（文件级主防线）。
      // 两面都锁：任何一面成功注入都会读 env；habits 是否本面注入不改变「改文件必须走校验写路径」的守卫口径。
      // 锁失败 fail-soft（trace；不阻断注入、不抛断 pre-step）。
      if (budget.measure?.ok === true) {
        try {
          const locked = setPromptLayersReadOnly(workspace, { readOnly: true })
          if (locked.ok !== true) traceFn(`prompt-layers read-only lock failed: ${(locked.errors ?? []).map((row) => `${row.layer}:${row.code ?? 'lock-failed'}`).join(';')}`)
          else if (locked.changed.length > 0) traceFn(`prompt-layers read-only locked layers=${locked.changed.join(',')} workspace=${workspace}`)
        } catch (error) {
          traceFn(`prompt-layers read-only lock failed: ${String(error)}`)
        }
      }
      const block = budget.layersBlock
      if (typeof block !== 'string' || block.trim() === '') return decision
      const hash = sha256Of(block)
      const initial = injected.get('__initial__')
      const previous = injected.get(key)
      if (initial !== undefined && initial === hash) {
        injected.set(key, hash)
        return decision
      }
      if (previous !== undefined && previous === hash) return decision
      injected.set(key, hash)
      traceFn(`prompt-layers pre-step: injected surface=${surface} workspace=${workspace} bytes=${byteLengthOf(block)}`)
      return { ...decision, kind: 'enter', messages: [...(Array.isArray(decision.messages) ? decision.messages : []), messageOf(block)] }
    } catch (error) {
      traceFn(`prompt-layers pre-step failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  }
}
