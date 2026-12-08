/**
 * storage.js — Superagent M1 shared state layer. Zero `@deepseek-ai/*` imports
 * (M0 finding: host-plane modules load from the workspace path, where upstream
 * packages are not resolvable; `ctx.*` services + `node:*` only).
 *
 * Layout per workspace (the project the Session works in):
 *   <workspace>/.superagent/state.json    single-writer state document
 *   <workspace>/.superagent/events.jsonl  append-only audit/event log
 *
 * Concurrency: all mutations go through `withState()`, serialized per state dir
 * in this Host process (single-writer invariant, same rule as the plan).
 */
// S02（C-20261204-149）：`stat` 用于 events 滚动前的体积检查（与 journal.js:15 同源；只加不改已有绑定）。
import { appendFile, copyFile as copyFileReal, mkdir, readdir, readFile, rename as renameReal, stat, unlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SUPERAGENT_DIR, resolveWorkspaceRoot, superagentDirOf, workspaceKeyOf } from './workspace-root.js'
// S12（C-20261204-154）：`state.json` 跨进程互斥锁原语（leaf 模块；inline 本文件的 trace 走 lock 模块内部惰性 import，
// ⛔ 不在此新增 trace 静态 import 扇出）。取放锁只在 `withState` 内，⛔ 不碰 `readState`/`writeState` 内部。
import { acquireStateLock, releaseStateLock } from './state-lock.js'
// ---------------------------------------------------------------------------
// 早期版本 R4：写路径 **fs 注入缝**（只覆盖 `rename` / `copyFile` 两个绑定）。
// 缺省 = 真实实现（⚠️ 零行为变化）；单测经 `setStateWriteFsForTests` 注入桩，覆盖「rename 全部失败 +
// copyFile 成功 + 读回校验」的受限降级三分支（沙箱无法自然构造 rename 全失败序列）。
// 调用点原文保持不变（`await rename(tmp, target)` / `await copyFile(tmp, target)`）⇒ 既有 m84 P0-00 源码锚不弱化。
// ---------------------------------------------------------------------------
let rename = renameReal
let copyFile = copyFileReal
/**
 * @internal 测试专用：注入写路径 fs 桩（`{rename?, copyFile?}`；未给的沿用上一绑定）；返回旧绑定表便于还原。
 * ⛔ 生产代码不得调用（仅测试用；不改运行时语义/不改写入契约）。
 * @param {{rename?:Function, copyFile?:Function}} [next]
 * @returns {{rename:Function, copyFile:Function}}
 */
export function setStateWriteFsForTests(next) {
  const previous = { rename, copyFile }
  const overrides = next !== null && typeof next === 'object' ? next : {}
  if (typeof overrides.rename === 'function') rename = overrides.rename
  if (typeof overrides.copyFile === 'function') copyFile = overrides.copyFile
  return previous
}
// 早期版本 / 0.6.37 环2：旧账本读时归一化（唯一入口 readState）。
// status-normalize 是纯函数模块（零 IO / 零 @deepseek-ai import），不会造成循环依赖。
import { hydrateChainTaskTexts, normalizeState, textOf } from './status-normalize.js'
// ⚠ S12 state-lock import 已移除（2026-12-04 回退）：见 withState 处注释。备份在 `.superagent/tmp/s98-r8/reverted/`。

/**
 * State schema version (bump on breaking shape changes + add a migration).
 *
 * 早期版本 / F9-B R1
 * + 按用户要求批准（Q44）：
 *  **v1 → v2**＝`state.scopes[].items[].state` 新增持久字段（仅 5 值
 *  `pending|ready|running|done|abandoned`；词表权威 `host/scopes.js#SCOPE_ITEM_PERSISTED_STATE`）。
 *
 * C2 / 2026-12-01（scope 三件套；用户定档 `docs/授权范围-2026-12-01-scope三件套.md` + 公告 §6）：
 *  **v2 → v3**＝`state.scopes[]` 新增可选只增字段 `summary` / `acceptance` / `deliverable` / `ctx`
 *  （acceptance 首次物化冻结；口径权威 `host/scopes.js` 的 `SCOPE_ACCEPTANCE_FIELDS` 与归一函数）。
 *
 * 归属树补全 / 2026-12-03（`docs/授权范围-2026-12-02-归属树补全.md`；用户明话批准 3→4）：
 *  **v3 → v4**＝**活跃**链/票新增可选只增字段 `scopeId`（string；链/票所属授权 scope）。
 *  - 只回填**非终态**行（判据＝下面的 `ACTIVE_TASK_STATUSES`，与 `active-tasks.js#activeTasksOf` 同一集合）；
 *  - 终态（旧）行 `scopeId` **留缺/不写键、⛔ 不删**（用户明话「等到30天删」，30 天归档管道负责）；
 *  - 归属事实**双写**：`item.chainId`/`item.ticketId`（既有）与 `chain.scopeId`/`ticket.scopeId`（新增）
 *    在同一事务同生同灭，`scope_update bindChain/bindTicket` 改绑时**两侧同步改写**（口径见 `scopes.js#scopeBindingOwnerOf`）。
 *
 * 状态机收敛 / 2026-12-05（scope S-931a3c3f91 / T-20261205-658；用户原话「可以，剩下scope你全部开工。」）：
 *  **v4 → v5**＝`stopped` 状态退役（与 `paused` 合并；词表权威 `status-normalize.js#UNIFIED_STATUS` 六态）：
 *  - `chains[].status` / `tickets[].status` 的旧值 `stopped` 一律迁移为 `paused`（可恢复；⛔ 不新增第七态）；
 *  - 只改这两个字段 + `schemaVersion`；其它字段（含 `stoppedReason`/`endedAt`/`cleanup`/`attempts`/`result`）
 *    逐字保留，⛔ 删行、⛔ 补 `pausedReason`/`pausedFrom`（恢复语义见 `pause-core.js#effectivePauseReasonOf`）；
 *  - 迁移后旧 `stopped` 仍可只读归一（`LEGACY_PAUSE_STATUS_MAP`），回滚/归档快照可渲染；⛔ 不动
 *    `scopes[].items[].state` / `events.jsonl` / 归档快照。
 *
 * 数据环「彻底删除工作区 lead 单例」/ 2026-12-06（T-20261206-680 / 链 C-20261205-195；
 * 用户原话「之后把工作区lead那个设定彻底删干净。兜底是建立scope那个会话，实在不行就报错都行」）：
 *  **v5 → v6**＝删除两个**顶层** state 键（A3 起已停写、代码环已停读；见 `lead-session.js` 头注释）：
 *  - 删除 `state.leadSession`（工作区 lead 单例）/ `state.leadSessions`（root attach 记录表）；
 *  - 只删这两个白名单键 + 最后写 `schemaVersion`；其它字段逐字保留（⛔ 不碰 `scope.leadSessionId` /
 *    `chain.ownerSessionId` / `ticket.originSessionId`：前者是 scope 权威，后者是显式因果锚点）；
 *  - 唯一入口＝`tools/migrate-v5-v6.mjs`（默认 dryRun；`--apply` 前备份 `_tmp/migrate-v5-v6/pre-v6-state.json`
 *    + `.sha256`；真实工作区须 `--confirm-real-workspace`；链内 ⛔ apply，等用户明话）。
 *
 * scope item 授权等级 authz 记录批 / 2026-12-07（`docs/授权范围-2026-12-07-authz等级记录.md` §0⑦⑧；
 * 用户原话「不需要执行层，我只需要记录要求……」）：
 *  **v6 → v7**＝每个 `state.scopes[].items[]` 强制补 `authz`（5 值枚举；缺省/迁移值 = `suggest`）：
 *  - 只补缺失的 `item.authz`（已有合法 5 值 ⇒ 逐字保留；非法值 ⇒ 结构化报错、⛔ 不猜不覆盖）；
 *  - 其它字段/顶层形状逐字保留（⛔ 不补 note/authzReason；⛔ 不动 tickets/chains/counters/archive）；
 *  - 唯一入口＝`tools/migrate-v6-v7.mjs`（默认 dryRun；`--apply` 前备份 `_tmp/migrate-v6-v7/pre-v7-state.json`
 *    + `.sha256`；真实工作区须 `--confirm-real-workspace`；链内 ⛔ apply，等用户明话）。
 *
 * 口径（v1 兼容退役 / v2 迁移 / v3→v4 / v4→v5 / v5→v6 / v6→v7；⛔ 不扩大）：
 *  - **新建账本**由 `emptyState()` 写 `STATE_SCHEMA_VERSION`（=7）；
 *  - **v1 账本读侧已退役**：`readStateRaw` 版本闸 fail-closed（`state/schema-v1-requires-migration`）；
 *  - **v2 账本**：读侧 fail-closed（`state/schema-v2-requires-migration`；含 v2→v3 迁移指北）；
 *  - **v3 账本**：读侧 fail-closed（`state/schema-v3-requires-migration`；含 v3→v4 迁移指北）；
 *  - **v4 账本**：读侧 fail-closed（`state/schema-v4-requires-migration`；含 v4→v5 迁移指北）；
 *  - **v5 账本**：读侧 fail-closed（`state/schema-v5-requires-migration`；含 v5→v6 迁移指北）；
 *  - **v6 账本**：读侧 fail-closed（`state/schema-v6-requires-migration`；含 v6→v7 迁移指北：
 *    v7 只给每个 scope item 补 `authz:"suggest"`，其它字段逐字保留）；
 *  - 唯一升级路径＝显式迁移脚本（dryRun 默认；`--apply` 前先备份 + 原子 rename，失败零部分写；幂等），
 *    ⛔ 不手改真实 state.json；迁移脚本 fs 直读、不经本闸。
 *  - ⚠️ **迁移与安装/重启必须同一步**：旧插件读更高版本账本会命 `state/schema-too-new`
 *    ⇒ 整个工作区不可读写。`tools/migrate-v4-v5.mjs` / `tools/migrate-v5-v6.mjs` / `tools/migrate-v6-v7.mjs`
 *    的 `--apply` 已对此做**代码级拒绝**。
 *  公告 §6：格式变更唯一入口＝bump `schemaVersion` + 显式迁移脚本 + 迁移测试 + 用户明话批准。
 */
export const STATE_SCHEMA_VERSION = 7

/**
 * **活跃任务状态集合**（单一来源）：`queued|running|paused|needs_you`。
 * 与 `host/active-tasks.js#activeTasksOf`、`board.js` 活跃口径同一集合（`session-identity-card` 等只读消费）。
 * 2026-12-03 收口到 storage.js：迁移脚本（`tools/migrate-v3-v4.mjs`）的回填判据必须与读侧活跃口径**同源**，
 * ⛔ 不允许迁移脚本里再写一份字面量（两处漂移＝回填错行）。
 */
export const ACTIVE_TASK_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])

/**
 * **历史目标版本**（迁移链 ⛔ 跨级的单一来源；`tools/migrate-v1-v2.mjs` / `tools/migrate-v2-v3.mjs` 均由此取）。
 *
 * 为什么单独一个常量（2026-12-03 归属树补全 / schema v3→v4 环）：
 * 两个历史迁移脚本的目标版本**必须固定**（v1→**2**、v2→**3**），⛔ 不能跟随 `STATE_SCHEMA_VERSION`
 * ——否则一旦当前版本 bump（v3→v4），`migrate-v2-v3` 会「升级」成 v2→v4（跨级）而**悄悄改语义**；
 * 更糟的是 `migrate-v2-v3.mjs` 会因此**静态 import 当前版本常量**，其文件正文随当前版本漂移，
 * 依赖其文本的锚点测试（m98-f9b-r5 `STATE_SCHEMA_VERSION` 文本锚）被无故连坐。
 *
 * 口径：**历史脚本只认下面的字面量目标**；读取「当前插件支持到哪一版」一律走 `STATE_SCHEMA_VERSION`。
 * 本常量只**加不改**（既有两个值不再变）。
 */
export const STATE_SCHEMA_HISTORICAL_TARGETS = Object.freeze({ v1v2: 2, v2v3: 3 })

/** Directory (in a project workspace) that holds Superagent state.
 * 早期版本 R5-L：`.superagent` 目录名收口 workspace-root#superagentDirOf。 */
export function stateDirOf(workspace) {
  return superagentDirOf(workspace)
}

/** Path of the state document. */
export function statePathOf(workspace) {
  return join(stateDirOf(workspace), 'state.json')
}

/** Path of the append-only event log. */
export function eventsPathOf(workspace) {
  return join(stateDirOf(workspace), 'events.jsonl')
}

// ---------------------------------------------------------------------------
// 早期版本 P0 / 0.6.55：
// **账本安全加固**（GATE 前置）。事故：早期 真实 `.superagent/state.json`
// 由 ≈5,956,609B 被覆盖成 1,578B 空账本（175 票/30 链丢失；无写前备份）。
//  ① 写前备份：已存在的 state ⇒ `<workspace>/.superagent/state-backups/state-<UTC时间戳>-<sha16>.json`
//     （滚动保留最近 N≥5 份 + manifest 记 sha256/bytes/时间；备份失败不阻断主写但留事件 trace，⛔ 不静默）；
//  ② 读失败 fail-closed：只对 **ENOENT（首次建账本）** 返回空状态；读/解析/形状校验失败 ⇒ 抛
//     `storage/state-unreadable`，`withState` 据此**拒绝写入**（⛔ 不再静默空写覆盖真实账本）；
//  ③ 原子写：唯一临时名（`<target>.tmp-<pid>-<random>`）+ rename 失败有限重试；**删除无条件**原地
//     `copyFile` 覆盖降级（事故路径）——仅允许受限降级（目标不存在，或目标存在但已有写前备份 +
// 写后读回复核 sha256；见 `restrictedFallbackReplace`）；仍失败 ⇒ 清临时件 + 抛 `storage/write-failed`；
//  ④ 测试隔离守卫：测试运行器进程对**真实工作区**的 state 写入直接拒绝（读允许；临时工作区不受影响）。
// 识别测试运行器：`NODE_TEST_CONTEXT`（默认隔离的子进程）**或** `process.execArgv` 含 `--test*`
// （本项目全量命令 `node --test --test-isolation=none` 实测**不设** NODE_TEST_CONTEXT，只有 execArgv）。
// ---------------------------------------------------------------------------

/** 写前备份目录（workspace 相对；与 state.json 同目录）。 */
export const STATE_BACKUP_DIR_REL = `${SUPERAGENT_DIR}/state-backups`
/** 写前备份滚动保留份数（要求 N≥5；按文件名 UTC 时间戳排序保留最新 N 份）。
 * A2/D8（T-20261201-373）：10 → **5**（授权文档 A2 行「state-backups（30 天+最近 5 份+最新 1 份保护）」；
 * 与 artifact-retention.RETENTION_STATE_BACKUPS_KEEP=5 双闸：写侧滚动 5、删除面也按「最新 5 保护」防御）。 */
export const STATE_BACKUP_KEEP = 5
/** 备份 manifest（sha256/bytes/时间；损坏/缺失不阻塞，可读时用于审计与恢复定位）。 */
export const STATE_BACKUP_MANIFEST_REL = `${STATE_BACKUP_DIR_REL}/manifest.json`
/** state 原子写 rename 失败重试次数（总尝试 = 本值；≥3 即满足「重试 ≥2 次」）。 */
export const STATE_WRITE_RENAME_ATTEMPTS = 3
/** rename 重试短退避（毫秒；长度 = 尝试次数-1）。 */
const STATE_WRITE_RENAME_BACKOFF_MS = Object.freeze([15, 40])
/** 写前备份降频时间窗默认值（**0＝不降频**：每次写都备份，行为与改造前逐字节一致）。
 * S01 R2（T-20261204-534，总管裁定 A）：降频＝**显式 opt-in**——只有
 * `writeState(ws, state, { backupWindowMs: N })` 显式传 N>0 才降频；⛔ 不引入 settings 键。
 * 降频语义：距**最近一次真实存在的备份**（manifest 最新 entry 的 `at`，回退最新备份文件名
 * 内嵌的 UTC 时间戳；R9 持久信号 ⇒ 多进程共享同一窗口）不足 N 毫秒 ⇒ 本次不复制，复用该备份
 * （`ok:true` + `path` 指向真实存在文件，供受限降级判「有备份」）。
 * **可恢复窗口**：启用窗口 N 后，最坏情况丢失「最近一次备份之后 N 毫秒内的变更」；
 * 回退点跨度 ≈ N × STATE_BACKUP_KEEP（keep=5 不变，裁定 B）。 */
export const STATE_BACKUP_WINDOW_DEFAULT_MS = 0
/** 备份窗口参数上限（防误传小时级）；超上限归零（不降频）。 */
const STATE_BACKUP_WINDOW_MAX_MS = 24 * 60 * 60 * 1000

/** 结构化账本错误（带 `code`；调用方可按 code 分流/落看板，⛔ 不静默）。 */
export class StorageError extends Error {
  /**
   * @param {string} code 例如 `storage/state-unreadable` / `storage/write-failed` / `storage/test-isolation-denied`
   * @param {string} message 人读说明（含路径/原因）
   * @param {object} [extra] 附加结构化字段（workspace/reason/bytes/cause/attempts…）
   */
  constructor(code, message, extra = {}) {
    super(message)
    this.name = 'StorageError'
    this.code = code
    this.ok = false
    for (const [key, value] of Object.entries(isObject(extra) ? extra : {})) {
      if (key === 'code' || key === 'message' || key === 'name' || key === 'ok' || key === 'stack') continue
      this[key] = value
    }
  }

  /** 结构化投影（日志/看板/测试断言用；不展开 cause 细节）。 */
  toJSON() {
    return {
      ok: false,
      code: this.code,
      message: this.message,
      ...(this.workspace === undefined ? {} : { workspace: this.workspace }),
      // 早期版本 / v1 兼容退役 R2：schema 闸字段（v1 迁移指北/看板 409 结构化投影必需；⛔ 不丢字段）。
      ...(this.statePath === undefined ? {} : { statePath: this.statePath }),
      ...(this.migrationCommand === undefined ? {} : { migrationCommand: this.migrationCommand }),
      ...(this.schemaVersion === undefined ? {} : { schemaVersion: this.schemaVersion }),
      ...(this.reason === undefined ? {} : { reason: this.reason }),
    }
  }
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const sha256OfBytes = (bytes) => createHash('sha256').update(bytes).digest('hex')

/** 路径比较口径（绝对化 + Windows 小写 + 去尾分隔符）。 */
function normalizePathForCompare(pathValue) {
  // 早期版本 R5-L：真实工作区判定键与全局工作区比较键同源（workspaceKeyOf）；
  // isRealWorkspace 的**安全守卫语义不变**（只收口键归一实现，不削弱守卫）。
  return workspaceKeyOf(pathValue)
}

/** 本模块所属插件仓库根（`<repo>/plugin/host/storage.js` ⇒ `<repo>`；用于真实工作区判定）。 */
const STORAGE_MODULE_FILE = fileURLToPath(import.meta.url)
const REPO_ROOT = dirname(dirname(dirname(STORAGE_MODULE_FILE)))

/**
 * 当前进程是否为测试运行器进程。
 * - `NODE_TEST_CONTEXT` 非空 ⇒ node --test 默认隔离（process）下的子进程；
 * - `process.execArgv` 含 `--test`/`--test-*` ⇒ 本项目全量命令 `--test-isolation=none`（实测不设上者）；
 * - 入口即 `*.test.mjs|cjs|js` ⇒ `node plugin/test/xxx.test.mjs` 直跑形态。
 * @returns {boolean}
 */
export function isTestRuntime() {
  const context = process.env.NODE_TEST_CONTEXT
  if (typeof context === 'string' && context !== '') return true
  const execArgv = Array.isArray(process.execArgv) ? process.execArgv : []
  if (execArgv.some((arg) => typeof arg === 'string' && (arg === '--test' || arg.startsWith('--test-')))) return true
  const entry = typeof process.argv?.[1] === 'string' ? process.argv[1] : ''
  return /\.test\.(?:mjs|cjs|js)$/i.test(entry)
}

/**
 * 是否**真实工作区**（测试隔离守卫的保护对象）：本模块定位出的插件仓库根（`<repo>`，
 * 其 `.superagent/state.json` 即真实账本）。`resolveWorkspace()` 的 `process.cwd()` 回退在
 * 本项目全量测试下恰好 = 仓库根，因此覆盖事故同款路径。
 *
 *多个既有测试的**临时工作区**会自建
 * `.superagent/settings.json` + `.superagent/公告.md` 组合（如 m29/m29b），标志判定会误伤
 * 「测试自建临时工作区的 state 写入」——任务硬约束 ⛔ 不得误伤。故只用**精确定位**（绝对路径归一）。
 * @param {string} workspace
 * @returns {boolean}
 */
export function isRealWorkspace(workspace) {
  if (typeof workspace !== 'string' || workspace === '') return false
  return normalizePathForCompare(workspace) === normalizePathForCompare(REPO_ROOT)
}

/**
 * 测试进程对真实工作区 state 的**写入**守卫（④）：测试运行器进程 + 真实工作区 ⇒ 抛结构化错误。
 * 读不受影响（m74 F03 等只读夹具照常）。临时工作区（`_tmp/**`、mkdtemp）不触发。
 * @param {string} workspace
 */
function assertStateWriteAllowed(workspace) {
  if (!isTestRuntime()) return
  if (!isRealWorkspace(workspace)) return
  throw new StorageError(
    'storage/test-isolation-denied',
    `测试运行器进程禁止写真实工作区账本（workspace=${workspace}）；测试必须使用临时工作区（读仍允许）`,
    { workspace, reason: 'real-workspace-write-in-test-runtime' },
  )
}

/** 备份保留份数归一（默认 `STATE_BACKUP_KEEP`；测试/灰度可注入，要求 ≥5，传小值仅测试用）。 */
function normalizeBackupKeep(options) {
  const keep = isObject(options) ? options.backupKeep : undefined
  return Number.isInteger(keep) && keep >= 1 ? keep : STATE_BACKUP_KEEP
}

/** 备份文件名里的 UTC 时间戳（`早期T124545123Z`；可排序，无 Windows 非法字符）。 */
function backupStampOf(now = new Date()) {
  return now.toISOString().replace(/[:.]/g, '')
}

/**
 * 写前备份降频窗口归一（缺省/非法/≤0 ⇒ **0＝不降频**；仅测试/灰度注入正整数才降频）。
 * @param {object} options
 * @returns {number} 毫秒（≥0）
 */
function normalizeBackupWindowMs(options) {
  const value = isObject(options) ? options.backupWindowMs : undefined
  if (!Number.isFinite(value) || value <= 0) return STATE_BACKUP_WINDOW_DEFAULT_MS
  return value > STATE_BACKUP_WINDOW_MAX_MS ? STATE_BACKUP_WINDOW_DEFAULT_MS : value
}

/** 备份文件名 → 文件名内嵌 UTC 时间戳的毫秒数（`state-2026-12-03T163310415Z-<sha16>.json`；不可解析 ⇒ null）。 */
function backupStampMsOf(fileName) {
  const match = typeof fileName === 'string' ? /^state-(\d{4})-(\d{2})-(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z-/.exec(fileName) : null
  if (match === null) return null
  const [, year, month, day, hour, minute, second, millis] = match
  const ms = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second), Number(millis))
  return Number.isFinite(ms) ? ms : null
}

/**
 * 最近一次**真实存在**的写前备份（降频窗口的持久信号源；R5/R9）。
 *
 * 顺序：① `state-backups/manifest.json` entries 里最新一条 `file` 命中且文件**存在**；
 * ② 目录内按文件名（UTC 时间戳前缀，可排序）倒序第一个存在的 `state-*.json`；③ 都没有 ⇒ null。
 * 多进程/多会话共享 `.superagent/state-backups/` ⇒ 窗口判据不是进程内存，跨写者一致。
 * @param {string} backupDir
 * @returns {Promise<{path:string, file:string, atMs:number, sha256?:string, bytes?:number} | null>}
 */
async function latestExistingStateBackup(backupDir) {
  const entries = await readBackupManifest(backupDir)
  for (const entry of entries) {
    const path = join(backupDir, entry.file)
    if (!existsSync(path)) continue
    const atMs = Number.isFinite(Date.parse(entry.at)) ? Date.parse(entry.at) : (backupStampMsOf(entry.file) ?? Date.now())
    return { path, file: entry.file, atMs, sha256: typeof entry.sha256 === 'string' ? entry.sha256 : undefined, bytes: Number.isFinite(entry.bytes) ? entry.bytes : undefined }
  }
  const names = (await readdir(backupDir).catch(() => [])).filter((name) => /^state-.+\.json$/.test(name)).sort().reverse()
  for (const name of names) {
    const path = join(backupDir, name)
    if (!existsSync(path)) continue
    const atMs = backupStampMsOf(name)
    if (atMs === null) continue
    return { path, file: name, atMs }
  }
  return null
}

/** 最近一次备份失败的结构化标记（事件 append 也失败时的进程内 trace；⛔ 不静默）。 */
let lastStateBackupFailure = null

/** 最近一次写前备份失败记录（null=从未失败/无）。 */
export function getLastStateBackupFailure() {
  return lastStateBackupFailure === null ? null : { ...lastStateBackupFailure }
}

/** state 读失败 ⇒ 结构化不可读错误（fail-closed 唯一构造点）。 */
function stateUnreadable(workspace, extra) {
  const reason = typeof extra?.reason === 'string' ? extra.reason : 'unknown'
  return new StorageError(
    'storage/state-unreadable',
    `state 不可读（${reason}），拒绝按空状态继续（避免空账本覆盖真实账本）：${statePathOf(workspace)}`,
    { workspace, ...extra, reason },
  )
}

/**
 * state 形状校验（只拒绝「确定不是账本文档」的形态；缺字段仍按 normalizeStateShape 兼容旧账本）：
 * 顶层必须 JSON 对象；`tickets`/`chains`/`counters` 若存在必须是对象。
 * 早期版本 / v1 兼容退役 R2：`schemaVersion` 的类型/版本判定统一移交 `schemaGateErrorOf`（与迁移脚本同口径；
 * 缺失/非数字 ⇒ `state/schema-version-missing`，⛔ 不再落到 `storage/state-unreadable`）。
 * @returns {{ok:true}|{ok:false,reason:string}}
 */
function validateStateShape(raw) {
  if (!isObject(raw)) return { ok: false, reason: 'not-object' }
  for (const key of ['tickets', 'chains', 'counters']) {
    if (key in raw && !isObject(raw[key])) return { ok: false, reason: `${key}-not-object` }
  }
  return { ok: true }
}

/** Default empty state. */
function emptyState() {
  return {
    schemaVersion: STATE_SCHEMA_VERSION,
    tickets: {},
    chains: {},
    counters: { ticket: 0, chain: 0 },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

/** Whether `value` is a plain object. */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Merge persisted state onto defaults so older/partial files keep working（形状归一，不改状态值）。 */
function normalizeStateShape(raw) {
  const base = emptyState()
  if (!isObject(raw)) return base
  return {
    ...base,
    ...raw,
    tickets: isObject(raw.tickets) ? raw.tickets : {},
    chains: isObject(raw.chains) ? raw.chains : {},
    counters: { ...base.counters, ...(isObject(raw.counters) ? raw.counters : {}) },
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / v1 兼容退役 R2 + C2（v2→v3）+ 归属树补全（v3→v4）+ 状态机收敛（v4→v5）
// + 数据环删除工作区 lead 单例（v5→v6）
//
// **账本 schema 版本闸（fail-closed）**：读侧遇到 `state.schemaVersion !== STATE_SCHEMA_VERSION` 一律结构化报错，
// 存量低版本须按迁移链**逐级**显式迁移（脚本 fs 直读、不经本闸）：
//   v1 ⇒ `tools/migrate-v1-v2.mjs` → v2 ⇒ `tools/migrate-v2-v3.mjs` → v3 ⇒ `tools/migrate-v3-v4.mjs` → v4
//      ⇒ `tools/migrate-v4-v5.mjs` → v5 ⇒ `tools/migrate-v5-v6.mjs` → v6 ⇒ `tools/migrate-v6-v7.mjs` → v7
//
// 版本边界（⛔ 不猜版本；公告 §6「停、报秘书」）：
//  - 缺失 / 非数字          ⇒ `state/schema-version-missing`
//  - `=== 1`                ⇒ `state/schema-v1-requires-migration`（migrationCommand 指 v1→v2 脚本；
//                              消息注明 v1 需**逐级**迁移到当前版本）
//  - `=== 2`                ⇒ `state/schema-v2-requires-migration`（migrationCommand 指 `migrate-v2-v3`）
//  - `=== 3`                ⇒ `state/schema-v3-requires-migration`（migrationCommand 指 `migrate-v3-v4`）
//  - `=== 4`                ⇒ `state/schema-v4-requires-migration`（migrationCommand 指 `migrate-v4-v5`）
//  - `=== 5`                ⇒ `state/schema-v5-requires-migration`（migrationCommand 指 `migrate-v5-v6`）
//  - `=== 6`                ⇒ `state/schema-v6-requires-migration`（migrationCommand 指 `migrate-v6-v7`：
//                              v7 只给每个 scope item 补 `authz:"suggest"`，其它字段逐字保留）
//  - `> 当前`               ⇒ `state/schema-too-new`（该账本由更新版本写入 ⇒ 请升级插件；⛔ 不按低版本读）
//  - 其它（`<1` / `0` / `1.5` …）⇒ `state/schema-version-unsupported`
//  - `=== 当前`             ⇒ 放行
// 闸只认**顶层** `state.schemaVersion`；其它模块/嵌套 schema（settings/archive/…）不受影响。
// ---------------------------------------------------------------------------

/**
 * 迁移链（低版本 → 当前版本的唯一指北；`migrationCommandOf` 按起始版本取**第一跳**）。
 * ⚠ 新增一跳时只改这里 + 对应分支，⛔ 分散写命令字符串（防「消息说 A 脚本、实际该跑 B」）。
 */
const MIGRATION_CHAIN = Object.freeze([
  { from: 1, script: 'migrate-v1-v2.mjs' },
  { from: 2, script: 'migrate-v2-v3.mjs' },
  { from: 3, script: 'migrate-v3-v4.mjs' },
  { from: 4, script: 'migrate-v4-v5.mjs' },
  { from: 5, script: 'migrate-v5-v6.mjs' },
  { from: 6, script: 'migrate-v6-v7.mjs' },
])

/** 迁移命令文本（错误消息 + 结构化字段同源；路径含空格时加引号，Windows 反斜杠原样）。
 *  `version` 缺省/非 1 ⇒ 保持 m123 既有原文（`migrate-v2-v3`）不变。 */
function migrationCommandOf(workspace, version) {
  const hop = MIGRATION_CHAIN.find((row) => row.from === version)
  const script = hop === undefined ? 'migrate-v2-v3.mjs' : hop.script
  return `node tools/${script} --workspace "${workspace}"`
}

/** v1 旧账本的迁移指北（保持 m123 既有 migrationCommand 原文；消息另注明需逐级迁移）。 */
function migrationCommandV1Of(workspace) {
  return `node tools/migrate-v1-v2.mjs --workspace "${workspace}"`
}

/** 从 `MIGRATION_CHAIN` 起位版本开始的**完整**逐级命令串（人读消息用；⛔ 重复构造）。 */
function migrationChainTextOf(workspace, fromVersion) {
  const start = MIGRATION_CHAIN.findIndex((row) => row.from === fromVersion)
  if (start < 0) return migrationCommandOf(workspace, fromVersion)
  return MIGRATION_CHAIN.slice(start).map((row) => `node tools/${row.script} --workspace "${workspace}"`).join(' → ')
}

/**
 * 构造 schema 版本闸错误（唯一构造点；⛔ 调用方不得自行拼第二个版本判断）。
 * @param {object} parsed 磁盘解析后的原始对象
 * @param {string} workspace absolute project directory
 * @returns {StorageError|null} null=可读（当前版本）
 */
function schemaGateErrorOf(parsed, workspace) {
  const hasVersion = isObject(parsed) && Object.hasOwn(parsed, 'schemaVersion')
  const version = hasVersion ? parsed.schemaVersion : undefined
  const statePath = statePathOf(workspace)
  const migrationCommand = version === 1 ? migrationCommandV1Of(workspace) : migrationCommandOf(workspace, version)
  const base = { workspace, statePath, reason: '', migrationCommand }
  if (version === STATE_SCHEMA_VERSION) return null
  // 与迁移脚本同口径：缺失/非数字优先于 too-new 判断。
  if (!hasVersion || !Number.isFinite(version)) {
    return new StorageError(
      'state/schema-version-missing',
      `state.schemaVersion 缺失/非数字：${statePath}。v1 读兼容已退役 ⇒ fail-closed（新建账本恒 v${STATE_SCHEMA_VERSION}；缺失=损坏/旧账本）。若确认是 v1 旧账本，先备份再逐级显式迁移：${migrationChainTextOf(workspace, 1)}；脚本对缺失版本同样拒绝 ⇒ 停、报秘书核对版本，⛔ 不猜版本。`,
      { ...base, schemaVersion: version ?? null, reason: 'schema-version-missing' },
    )
  }
  if (version === 1) {
    return new StorageError(
      'state/schema-v1-requires-migration',
      `v1 账本读兼容已退役（schemaVersion=1）：${statePath}。v1 需**逐级**迁移（当前插件支持 v${STATE_SCHEMA_VERSION}）：${migrationChainTextOf(workspace, 1)}（每步默认 dryRun，确认后加 --apply；脚本先备份 + 原子写 + 写后复核，失败回滚）。全部完成并与安装/重启同批后本工作区才可读写。`,
      { ...base, schemaVersion: version, reason: 'schema-v1' },
    )
  }
  if (version === 2) {
    const supportsCurrent = migrationChainTextOf(workspace, 2)
    return new StorageError(
      'state/schema-v2-requires-migration',
      `v2 账本读兼容已退役（schemaVersion=2，当前插件支持 ${STATE_SCHEMA_VERSION}）：${statePath}。请先显式迁移：${supportsCurrent}（每步默认 dryRun，确认后加 --apply；脚本先备份 + 原子写 + 写后复核，失败回滚）。⛔ 不静默兼容 v2 写入；迁移须与安装/重启新版本同一步（迁移后旧插件读高版本会报 schema-too-new）。`,
      { ...base, schemaVersion: version, reason: 'schema-v2' },
    )
  }
  if (version === 3) {
    return new StorageError(
      'state/schema-v3-requires-migration',
      `v3 账本读兼容已退役（schemaVersion=3，当前插件支持 ${STATE_SCHEMA_VERSION}；v4 新增活跃链/票可选只增字段 scopeId）：${statePath}。请先显式迁移：${migrationChainTextOf(workspace, 3)}（默认 dryRun，确认后加 --apply；脚本先备份 + 原子写 + 写后复核，失败回滚）。⚠️ **apply 后必须立即安装支持 v${STATE_SCHEMA_VERSION} 的插件并重启，⛔ 中间不得任何读操作**（旧插件读 v${STATE_SCHEMA_VERSION} 会报 schema-too-new ⇒ 本工作区不可用）。`,
      { ...base, schemaVersion: version, reason: 'schema-v3' },
    )
  }
  if (version === 4) {
    return new StorageError(
      'state/schema-v4-requires-migration',
      `v4 账本读兼容已退役（schemaVersion=4，当前插件支持 ${STATE_SCHEMA_VERSION}；v5 将 stopped 状态合并为 paused，只改 chains/tickets 的 status）：${statePath}。安装步顺序（统一口径）：① 先 dryRun 复核 stopped 链/票计数 + 悬空 chainId/终态链下票清单（脚本现算；R6 dryRun 实测 13 链/32 票 + 2 悬空/1 abandoned 链，正式 apply 前必须重跑）：${migrationChainTextOf(workspace, 4)}；② 用户明话安装时由 lead 显式确认执行：node tools/migrate-v4-v5.mjs --apply --confirm-real-workspace --workspace "${workspace}"；③ 立即安装支持 v${STATE_SCHEMA_VERSION} 的插件并重启；④ 重启后本工作区恢复可读写。真实工作区不带 --confirm-real-workspace ⇒ 拒绝且零写；脚本在 workspace（不在 tgz）；链内 ⛔ apply。⚠️ **apply 后到重启前 ⛔ 任何读操作**（旧插件读 v${STATE_SCHEMA_VERSION} 会报 schema-too-new ⇒ 本工作区不可用）。`,
      { ...base, schemaVersion: version, reason: 'schema-v4' },
    )
  }
  if (version === 5) {
    return new StorageError(
      'state/schema-v5-requires-migration',
      `v5 账本读兼容已退役（schemaVersion=5，当前插件支持 ${STATE_SCHEMA_VERSION}；v6 删除工作区 lead 单例 state.leadSession / state.leadSessions 两个顶层键，其它字段逐字保留）：${statePath}。安装步顺序（统一口径）：① 先 dryRun 复核两字段存在性/形状 + before/after sha256（本工作区现算，⛔ 硬编码）：${migrationChainTextOf(workspace, 5)}；② 用户明话安装时由 lead 显式确认执行：node tools/migrate-v5-v6.mjs --apply --confirm-real-workspace --workspace "${workspace}"；③ 立即安装支持 v${STATE_SCHEMA_VERSION} 的插件并重启；④ 重启后本工作区恢复可读写。真实工作区不带 --confirm-real-workspace ⇒ 拒绝且零写；脚本在 workspace（不在 tgz）；链内 ⛔ apply。⚠️ **apply 后到重启前 ⛔ 任何读操作**（旧插件读 v${STATE_SCHEMA_VERSION} 会报 schema-too-new ⇒ 本工作区不可用）。`,
      { ...base, schemaVersion: version, reason: 'schema-v5' },
    )
  }
  if (version === 6) {
    return new StorageError(
      'state/schema-v6-requires-migration',
      `v6 账本读兼容已退役（schemaVersion=6，当前插件支持 v${STATE_SCHEMA_VERSION}；v7 给每个 scope item 强制补授权等级 \`authz\`（缺省 \`suggest\`（L2），已有合法值保留），其它字段逐字保留）：${statePath}。安装步顺序（统一口径）：① 先 dryRun 复核 item 数/缺 authz 数/非法值 + before/after sha256（本工作区现算，⛔ 硬编码）：${migrationChainTextOf(workspace, 6)}；② 用户明话安装时由 lead 显式确认执行：node tools/migrate-v6-v7.mjs --apply --confirm-real-workspace --workspace "${workspace}"；③ 立即安装支持 v${STATE_SCHEMA_VERSION} 的插件并重启；④ 重启后本工作区恢复可读写。真实工作区不带 --confirm-real-workspace ⇒ 拒绝且零写；脚本在 workspace（不在 tgz）；链内 ⛔ apply。⚠️ **apply 后到重启前 ⛔ 任何读操作**（旧插件读 v${STATE_SCHEMA_VERSION} 会报 schema-too-new ⇒ 本工作区不可用）。`,
      { ...base, schemaVersion: version, reason: 'schema-v6' },
    )
  }
  if (version > STATE_SCHEMA_VERSION) {
    return new StorageError(
      'state/schema-too-new',
      `state.schemaVersion=${version} 高于本插件支持的 ${STATE_SCHEMA_VERSION} ⇒ 该账本由更新版本写入，请升级插件：${statePath}。⛔ 不降级/不按 v${STATE_SCHEMA_VERSION} 读（升级前本工作区不可读写）。`,
      { ...base, schemaVersion: version, reason: 'schema-too-new' },
    )
  }
  return new StorageError(
    'state/schema-version-unsupported',
    `state.schemaVersion=${version} 不受支持（仅 ${STATE_SCHEMA_VERSION} 可读；1/2/3/4/5/6 可迁移）：${statePath}。停、报秘书核对版本，⛔ 不猜/不降级。`,
    { ...base, schemaVersion: version, reason: 'schema-version-unsupported' },
  )
}

/** 进程内审计去重（每 workspace × 版本 × code 只落一次；防 board tick/watchdog 每轮刷 events）。 */
const schemaBlockedAudited = new Set()

/**
 * 落一行 schema 审计事件（best-effort；⛔ 失败不影响 fail-closed 结果）。
 * 去重键＝workspace|schemaVersion|code；测试进程读真实工作区时不写（与写隔离守卫一致）。
 */
async function auditSchemaBlockedOf(workspace, error) {
  if (isTestRuntime() && isRealWorkspace(workspace)) return
  const key = `${normalizePathForCompare(workspace)}|${error.schemaVersion === undefined || error.schemaVersion === null ? 'missing' : error.schemaVersion}|${error.code}`
  if (schemaBlockedAudited.has(key)) return
  schemaBlockedAudited.add(key)
  await appendEvent(workspace, {
    kind: 'state/schema-blocked',
    code: error.code,
    workspace,
    statePath: error.statePath ?? statePathOf(workspace),
    schemaVersion: error.schemaVersion ?? null,
    reason: error.reason ?? null,
    migrationCommand: error.migrationCommand ?? null,
  })
}

/**
 * 是否账本 schema 版本闸错误（各消费方 catch 必须**原样 rethrow**，⛔ 吞成空账本/降级/静默跳过）。
 * @param {unknown} error
 * @returns {boolean}
 */
export function isSchemaVersionGateError(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-')
}

/**
 * Read this workspace's state **raw** (磁盘原样 + 形状归一；**不做六态归一化**)。
 *
 * 早期版本 P0：**读失败 fail-closed**——
 *  - 只有文件不存在（ENOENT = 首次建账本）才返回 `emptyState()`；
 *  - 读失败 / JSON 解析失败 / 形状校验失败 ⇒ 抛 `StorageError('storage/state-unreadable')`。
 *    （旧实现对任何错误静默返回空状态，是 早期 事故「空账本覆盖真实账本」的放大路径。）
 * 早期版本 / v1 兼容退役 R2：形状校验后加**账本 schema 版本闸**（`schemaGateErrorOf`）——
 *  `schemaVersion !== STATE_SCHEMA_VERSION` ⇒ 结构化 fail-closed（含迁移命令/审计一行），⛔ 不再静默兼容低版本。
 *
 * 用途（design-card §B.1）：
 *  - `withState` 的读-改-写事务（mutate 拿到磁盘原行 ⇒ 旧行 status 不会被自动改写）；
 *  - 写路径/搬运行（ledger-archive 原样搬运、journal 原样核对）。
 * @param {string} workspace absolute project directory
 * @returns {Promise<object>}
 * @throws {StorageError} code=`storage/state-unreadable`（读/解析/形状失败；ENOENT 不抛）
 *   | `state/schema-v1-requires-migration` | `state/schema-v2-requires-migration`
 *   | `state/schema-v3-requires-migration` | `state/schema-v4-requires-migration`
 *   | `state/schema-v5-requires-migration`
 *   | `state/schema-version-missing`
 *   | `state/schema-version-unsupported` | `state/schema-too-new`
 */
export async function readStateRaw(workspace) {
  let bytes
  try {
    bytes = await readFile(statePathOf(workspace))
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState()
    throw stateUnreadable(workspace, { reason: 'read-failed', cause: String(error?.code ?? error?.message ?? error) })
  }
  const text = bytes.toString('utf8')
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw stateUnreadable(workspace, { reason: 'parse-failed', bytes: bytes.length, cause: String(error?.message ?? error) })
  }
  const shape = validateStateShape(parsed)
  if (shape.ok !== true) throw stateUnreadable(workspace, { reason: shape.reason, bytes: bytes.length })
  const schemaBlocked = schemaGateErrorOf(parsed, workspace)
  if (schemaBlocked !== null) {
    await auditSchemaBlockedOf(workspace, schemaBlocked)
    throw schemaBlocked
  }
  return normalizeStateShape(parsed)
}

/** 缓存条目总预算（按「解析后对象估算字节」计）。 */
export const STATE_READ_CACHE_MAX_BYTES = 80 * 1024 * 1024
/** 缓存条目数上限（兜底：防大量微小工作区把 Map 撑大）。 */
export const STATE_READ_CACHE_MAX_ENTRIES = 16
/**
 * 解析后堆占用 / 文件字节的系数（R1 design §1.3 实测 10/20/50MB = 1.314 / 1.312 / 1.308 ⇒ 取 1.32）。
 * 80MiB 是反算下限：50MB 账本 estBytes ≈ 52,451,171 x 1.32 ≈ 69.2MB，64MiB 装不下单份 50MB。
 * 单条 estBytes 超预算 = bypass（不缓存，照常返回原链结果），不为它突破预算。
 */
export const STATE_READ_CACHE_EST_FACTOR = 1.32

/** key = workspaceKeyOf(statePath)：Map 插入序即 LRU 序（命中 delete+set 移到末尾）。 */
const stateReadCache = new Map()
let stateReadCacheLimits = { maxBytes: STATE_READ_CACHE_MAX_BYTES, maxEntries: STATE_READ_CACHE_MAX_ENTRIES }
/** 「近期条目」判定窗口，仅用于 recentEvictions 诊断计数（不参与命中判定）。 */
const STATE_READ_CACHE_RECENT_MS = 1000
/**
 * 进程内只读计数（由 getStateReadCacheStats() 导出）。
 * - hits / misses：命中 / 走原链（含 stat 三元组不符、sha 不符）。
 * - bypasses：读到值但不缓存（ENOENT 空账本、单条超预算、建缓存时 fs 异常）。
 * - evictions：被淘汰条目数（= recentEvictions + sizeEvictions）。
 * - recentEvictions：近 1 秒内写入的条目被淘汰次数（写后失效的读放大证据，见 readState JSDoc）。
 * - sizeEvictions：因 estBytes 超预算被淘汰的次数。
 */
const stateReadCacheCounters = { hits: 0, misses: 0, bypasses: 0, evictions: 0, recentEvictions: 0, sizeEvictions: 0 }

/** 缓存键（空键表示不可缓存，直接走原链）。 */
function stateReadCacheKeyOf(workspace) {
  try {
    return workspaceKeyOf(statePathOf(workspace))
  } catch {
    return ''
  }
}

/**
 * 只读快照（供 R3 验证「确实命中」与「占用不超预算」）。
 * heapBytes = process.memoryUsage().heapUsed（进程级读数，仅用于校验 estBytes 系数）；
 * heapFactor = heapBytes / 各条目文件字节之和，可与 STATE_READ_CACHE_EST_FACTOR 对照。
 * 不产生事件、不写盘、不注册定时器。
 */
export function getStateReadCacheStats() {
  let estBytes = 0
  let fileBytes = 0
  for (const entry of stateReadCache.values()) {
    estBytes += entry.estBytes
    fileBytes += entry.bytes
  }
  const heapBytes = process.memoryUsage().heapUsed
  return {
    ...stateReadCacheCounters,
    entries: stateReadCache.size,
    estBytes,
    fileBytes,
    maxBytes: stateReadCacheLimits.maxBytes,
    maxEntries: stateReadCacheLimits.maxEntries,
    heapBytes,
    heapFactor: fileBytes > 0 ? heapBytes / fileBytes : 0,
  }
}

/** @internal 测试/诊断：清空条目并重置计数（生产代码不调用）。 */
export function clearStateReadCache() {
  stateReadCache.clear()
  for (const key of Object.keys(stateReadCacheCounters)) stateReadCacheCounters[key] = 0
  return getStateReadCacheStats()
}

/**
 * @internal 测试专用：临时改预算（形如既有 setStateWriteFsForTests 的先例）。
 * 生产代码不得调用；next=null 还原默认；返回改动前的生效值。
 * @param {{maxBytes?:number, maxEntries?:number}|null} next
 * @returns {{maxBytes:number, maxEntries:number}}
 */
export function setStateReadCacheLimitsForTests(next) {
  const previous = { ...stateReadCacheLimits }
  const overrides = isObject(next) ? next : {}
  stateReadCacheLimits = {
    maxBytes: Number.isFinite(overrides.maxBytes) && overrides.maxBytes > 0 ? overrides.maxBytes : STATE_READ_CACHE_MAX_BYTES,
    maxEntries: Number.isFinite(overrides.maxEntries) && overrides.maxEntries > 0 ? Math.floor(overrides.maxEntries) : STATE_READ_CACHE_MAX_ENTRIES,
  }
  pruneStateReadCache()
  return previous
}

/** 失效单个工作区（writeState 成功后调用）。 */
function invalidateStateReadCache(workspace) {
  const key = stateReadCacheKeyOf(workspace)
  if (key === '') return
  stateReadCache.delete(key)
}

/** 淘汰最旧一条（Map 首项 = 最久未用）；按「近期建的条目」分类计数后删除。 */
function evictOldestStateReadCacheEntry() {
  const oldest = stateReadCache.keys().next()
  if (oldest.done === true) return false
  const entry = stateReadCache.get(oldest.value)
  stateReadCache.delete(oldest.value)
  stateReadCacheCounters.evictions += 1
  // 近 1 秒内刚建就淘汰 = 「写后失效 → 写后首读再建 → 又被淘汰」的读放大（只计数，不改变行为）
  if (entry !== undefined && Date.now() - entry.at < STATE_READ_CACHE_RECENT_MS) stateReadCacheCounters.recentEvictions += 1
  return true
}

/** 淘汰到「条目数 <= maxEntries 且 estBytes <= maxBytes」：从最旧（Map 首项）开始删。无定时器/无句柄。 */
function pruneStateReadCache() {
  while (stateReadCache.size > stateReadCacheLimits.maxEntries) {
    if (!evictOldestStateReadCacheEntry()) break
  }
  const sumOf = () => {
    let total = 0
    for (const entry of stateReadCache.values()) total += entry.estBytes
    return total
  }
  while (stateReadCache.size > 0 && sumOf() > stateReadCacheLimits.maxBytes) {
    stateReadCacheCounters.sizeEvictions += 1
    if (!evictOldestStateReadCacheEntry()) break
  }
}

/**
 * 命中判定：stat 三元组相同 且 读盘复算 sha 相同，才返回该条目；否则 null。
 * 任何 fs 异常都删 key 并返回 null（回落原链，不让缓存层吞掉安全链错误）。
 * @returns {Promise<object|null>}
 */
async function stateReadCacheHitOf(key, workspace) {
  if (key === '') return null
  const entry = stateReadCache.get(key)
  if (entry === undefined) return null
  let info
  try {
    info = await stat(statePathOf(workspace))
  } catch {
    // ENOENT / 任意 stat 失败：绝不复用旧条目（删后读到旧缓存 = 数据错），回落原链。
    stateReadCache.delete(key)
    return null
  }
  if (info.mtimeMs !== entry.mtimeMs || info.size !== entry.size || info.ino !== entry.ino) return null
  let bytes
  try {
    bytes = await readFile(statePathOf(workspace))
  } catch {
    stateReadCache.delete(key)
    return null
  }
  if (sha256OfBytes(bytes) !== entry.sha256) return null
  // 命中：LRU 移到末尾
  stateReadCache.delete(key)
  stateReadCache.set(key, entry)
  return entry
}

/**
 * 未命中后建缓存（在 readStateRaw 成功之后调用）。
 * raw 必须是 readStateRaw 刚返回的同一份快照（与磁盘 sha 同源；不从 writeState 回填）。
 */
async function stateReadCacheStore(workspace, key, raw) {
  try {
    const path = statePathOf(workspace)
    const bytes = await readFile(path)
    const info = await stat(path)
    const estBytes = Math.ceil(bytes.length * STATE_READ_CACHE_EST_FACTOR) + 1024
    // 单条超预算 = bypass（不缓存，不允许单条突破预算）
    if (estBytes > stateReadCacheLimits.maxBytes) {
      stateReadCacheCounters.bypasses += 1
      return
    }
    stateReadCache.delete(key)
    stateReadCache.set(key, {
      mtimeMs: info.mtimeMs,
      size: info.size,
      ino: info.ino,
      sha256: sha256OfBytes(bytes),
      raw,
      bytes: bytes.length,
      estBytes,
      at: Date.now(),
    })
    pruneStateReadCache()
  } catch {
    // 建缓存失败（竞态删除/权限）就等于本次不缓存，不影响已成功读到的值。
    stateReadCache.delete(key)
  }
}

/**
 * Read this workspace's state **归一化视图**（旧账本读时归一化唯一入口；零副作用）。
 *
 * 返回的每个 ticket/chain 是**派生视图**（旧 status 映射为六态 + legacyStatus/needsYouReason/pauseReason），
 * 其余字段浅拷贝；⛔ 不写回、不产生事件、不手改历史 state。所有读方（watchdog/board/tools/cleanup/
 * report/restart-recovery/escalation/index 决策）默认走本函数。
 *
 * 早期版本 / 0.6.41 环6 R6-A：额外做**写盘去重的读时还原**
 * （`lastCompression` 指针 / `lastAgentCleanup` registry 表 hash 指针 ⇒ readState 读值逐字节等价旧全量）。
 *
 * ⚠️ **调用方契约（S06 R2；lead 2026-12-04 裁定）**：本函数返回的对象**对调用方只读**，
 * ⛔ **不得原地修改返回对象（含嵌套字段）**。命中缓存时顶层视图与每个票/链行都是新实例，
 * 但**行内嵌套对象/数组与缓存快照共享引用** ⇒ 原地改会在后续命中里残留（改造前不会）。
 * 需要改写请改用 `withState`（唯一写入口）或自行做副本。
 * 已据此核查三大消费方：`board.js` / `watchdog-runner.js` / `scope-closure.js` 零原地修改。
 *
 * ⚠️ **写后失效的读放大（如实交代，⛔ 不藏）**：`writeState` 成功后**删掉**该工作区条目（D4 = 失效不回填），
 * 所以「写 → 立刻读」这种调用形态里每次写后首读都要全量 `readFile + JSON.parse`（10MB ≈ 30ms），
 * 写密集的循环（如每票 `withState` 后读 `report`）**拿不到缓存收益**，相比改造前还多一次 `stat`（≈0.04ms）。
 * 回填（写路径多 parse 一次）被 lead 2026-12-04 裁定否决（写路径 parse 成本 ≈ 读路径省下的成本，净收益≈0）。
 * 诊断口径：若 `getStateReadCacheStats().recentEvictions` 显著大于 `hits`，说明该进程是「写多读少」形态，
 * 缓存对它无收益 ⇒ 可考虑（不在本批）改成写后回填或对写密集工作区关闭缓存。⛔ 本函数不做「写后首读跳过缓存」类
 * 计时窗口：那需要时间戳判据，且会把「写后并发读到他进程写入」的窗口放大（正确性优先）。
 * @param {string} workspace absolute project directory
 * @returns {Promise<object>}
 */
export async function readState(workspace) {
  const key = stateReadCacheKeyOf(workspace)
  // ① 命中路径（stat 三元组 + 读盘 sha 复算）；命中 ⇒ 用缓存快照**重建视图**（D5）
  const hit = await stateReadCacheHitOf(key, workspace)
  if (hit !== null) {
    stateReadCacheCounters.hits += 1
    return hydrateStateView(workspace, normalizeState(hit.raw))
  }
  // ② 未命中：安全链原样（一行不改）—— readStateRaw 内部仍是 readFile → parse → 形状/版本闸 → normalizeStateShape
  stateReadCacheCounters.misses += 1
  const raw = await readStateRaw(workspace)
  if (key === '') return hydrateStateView(workspace, normalizeState(raw))
  // ③ 建缓存：ENOENT（首次建账本）**不缓存**——emptyState 每次新生成时间戳，缓存会冻结行为（D2）
  try {
    await stat(statePathOf(workspace))
  } catch {
    stateReadCache.delete(key)
    stateReadCacheCounters.bypasses += 1
    return hydrateStateView(workspace, normalizeState(raw))
  }
  await stateReadCacheStore(workspace, key, raw)
  return hydrateStateView(workspace, normalizeState(raw))
}


// ---------------------------------------------------------------------------
// 写前备份（①）：state-backups 滚动 + manifest（sha256/bytes/时间）
// ---------------------------------------------------------------------------

/** 备份目录绝对路径。 */
export function stateBackupDirOf(workspace) {
  return join(workspace, ...STATE_BACKUP_DIR_REL.split('/'))
}

/** 读 manifest（缺失/损坏 ⇒ 空表；永不抛——备份审计失败不阻断主写）。 */
async function readBackupManifest(backupDir) {
  try {
    const doc = JSON.parse(await readFile(join(backupDir, 'manifest.json'), 'utf8'))
    const entries = Array.isArray(doc?.entries) ? doc.entries.filter((entry) => isObject(entry) && typeof entry.file === 'string') : []
    return entries
  } catch {
    return []
  }
}

/** 记录一条备份 manifest（同文件去重 + 只保留最新 keep 条；失败忽略——返回给调用方决定 trace）。 */
async function recordBackupManifest(backupDir, entry, keep) {
  const previous = await readBackupManifest(backupDir)
  const entries = [entry, ...previous.filter((row) => row.file !== entry.file)].slice(0, keep)
  const doc = { schemaVersion: 1, updatedAt: new Date().toISOString(), keep, entries }
  await writeFile(join(backupDir, 'manifest.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
}

/** 滚动裁剪：按文件名（UTC 时间戳前缀，可排序）保留最新 keep 份备份。返回被清理文件名。 */
async function pruneStateBackups(backupDir, keep) {
  const names = (await readdir(backupDir).catch(() => [])).filter((name) => /^state-.+\.json$/.test(name)).sort()
  const excess = names.length - keep
  if (excess <= 0) return []
  const removed = names.slice(0, excess)
  await Promise.all(removed.map((name) => unlink(join(backupDir, name)).catch(() => {})))
  return removed
}

/** 备份失败 ⇒ 结构化记录 + 事件 trace（appendEvent 自身 best-effort 且永不抛）。 */
async function recordBackupFailure(workspace, error) {
  const record = {
    ok: false,
    code: 'storage/backup-failed',
    at: new Date().toISOString(),
    workspace,
    cause: String(error?.code ?? error?.message ?? error),
  }
  lastStateBackupFailure = record
  await appendEvent(workspace, { kind: 'state/backup-failed', ...record })
  return record
}

/**
 * ① 写前备份：把**已存在**的 state 复制到 `<workspace>/.superagent/state-backups/state-<UTC时间戳>-<sha16>.json`。
 * 备份失败**不阻断主写**（在安全链上主写仍有唯一临时名 + 原子 rename），但必须留 trace（事件 `state/backup-failed`
 * + 进程内 `getLastStateBackupFailure()`），⛔ 不静默。
 *
 * S01 R2 降频（默认 `backupWindowMs=0`＝不降频 ⇒ 与本函数改造前行为逐字节一致）：
 * 距最近一次**真实存在**的备份不足窗口 ⇒ 本次不复制，返回
 * `{ok:true, skipped:'window', file, path, sha256, bytes}`——`ok:true` + 真实存在的 `path`
 * 是受限降级（`restrictedFallbackReplace`）判「有备份」的唯一依据（R5）；
 * 最近备份**不存在**（被 prune/他进程删）⇒ 不认窗口，照常新建备份（R5 fail-closed 不被弱化）。
 * 窗口内**首次**写（无任何备份）与窗口外首写都照常备份（manifest/prune 不变）。
 * @param {string} workspace
 * @param {{backupKeep?:number, backupWindowMs?:number, nowMs?:number}} [options]
 * @returns {Promise<{ok:boolean, skipped?:string, file?:string, path?:string, sha256?:string, bytes?:number, removed?:string[], code?:string}>}
 */
async function backupStateBeforeWrite(workspace, options = {}) {
  const backupDir = stateBackupDirOf(workspace)
  const target = statePathOf(workspace)
  let bytes
  try {
    bytes = await readFile(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: true, skipped: 'no-state' } // 首次建账本：无可备份
    return recordBackupFailure(workspace, error)
  }
  try {
    const sha256 = sha256OfBytes(bytes)
    const windowMs = normalizeBackupWindowMs(options)
    if (windowMs > 0) {
      // R9：窗口判据取**持久信号**（备份目录内真实存在的最近一份），⛔ 不用进程内存
      const latest = await latestExistingStateBackup(backupDir)
      const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now()
      if (latest !== null && nowMs - latest.atMs < windowMs) {
        return {
          ok: true,
          skipped: 'window',
          file: latest.file,
          path: latest.path,
          ...(typeof latest.sha256 === 'string' ? { sha256: latest.sha256 } : {}),
          ...(Number.isFinite(latest.bytes) ? { bytes: latest.bytes } : {}),
        }
      }
    }
    const record = { file: `state-${backupStampOf()}-${sha256.slice(0, 16)}.json`, sha256, bytes: bytes.length, at: new Date().toISOString(), source: 'state.json' }
    const keep = normalizeBackupKeep(options)
    await mkdir(backupDir, { recursive: true })
    await writeFile(join(backupDir, record.file), bytes)
    const removed = await pruneStateBackups(backupDir, keep)
    await recordBackupManifest(backupDir, record, keep)
    return { ok: true, ...record, path: join(backupDir, record.file), removed }
  } catch (error) {
    return recordBackupFailure(workspace, error)
  }
}

/**
 * **受限**降级替换（仅当 rename 有限重试**全部失败**时启用）：原地 `copyFile` + **读回复核 sha256**。
 *
 * 允许条件（环票原文口径）：「目标不存在」或「写后可校验完整替换（读回复核 sha）」：
 *  a) 目标**不存在**（首次建账本，覆盖不到任何旧账本）⇒ 复制后读回校验；不一致 ⇒ 删除刚建目标恢复原状；
 *  b) 目标**存在** ⇒ 必须已有本次写前备份 `backup.ok===true` ⇒ 复制后读回校验；不一致/异常 ⇒ 用备份字节还原目标；
 *  c) 目标存在且**无备份** ⇒ 直接拒绝（⛔ 不做无条件原地覆盖；事故路径已删）。
 *
 * S01 R2（R5）：降频「跳过」时 `backup.path` 指向最近一份既有备份 ⇒ 复用前做 `existsSync` 复核，
 * 文件已不在（他进程 prune/删除）⇒ 按「无备份」处理（`no-backup-for-in-place-fallback`，fail-closed），
 * ⛔ 不把不存在的路径当「有备份」而走还原失败的静默路径。
 * 返回结构 `{ok, mode?}`；失败由调用方统一落 `state/write-failed` 事件并抛结构化错误。
 * @returns {Promise<{ok:boolean, mode?:string, cause?:string}>}
 */
async function restrictedFallbackReplace(workspace, { target, tmp, expectedSha, backup }) {
  const targetExists = existsSync(target)
  const hasBackup = isObject(backup) && backup.ok === true && typeof backup.path === 'string' && existsSync(backup.path)
  if (targetExists && !hasBackup) return { ok: false, cause: 'no-backup-for-in-place-fallback' }
  const restore = async () => {
    if (targetExists && hasBackup) await copyFile(backup.path, target).catch(() => {})
    else await unlink(target).catch(() => {})
  }
  try {
    await copyFile(tmp, target)
    const readBack = await readFile(target)
    if (sha256OfBytes(readBack) === expectedSha) return { ok: true, mode: targetExists ? 'copy-verified-existing' : 'copy-new-target' }
    await restore()
    return { ok: false, cause: 'readback-sha-mismatch' }
  } catch (error) {
    await restore()
    return { ok: false, cause: `fallback-copy-failed:${String(error?.code ?? error?.message ?? error)}` }
  }
}

/**
 * Atomically write the state document（早期版本 P0 重写：①写前备份 ③原子唯一临时名 + rename 重试）。
 * 1) 写前备份已存在的 state（失败不阻断，留 trace）；
 * 2) 写唯一临时文件（pid+随机后缀，并发写/多进程互不踩名）；
 * 3) rename 覆盖目标，失败有限重试 + 短退避；全部失败 ⇒ 仅走**受限**降级（`restrictedFallbackReplace`：
 * 目标不存在，或目标存在但已有写前备份 + 读回复核 sha）⇒ 仍不满足则清理临时件并抛
 *    `storage/write-failed`（fail-closed，保留旧账本不动；⛔ 无条件原地覆盖降级已删除）。
 * ④ 测试隔离守卫：测试运行器进程写真实工作区 ⇒ 抛 `storage/test-isolation-denied`（读允许）。
 * @param {string} workspace
 * @param {object} state
 * @param {{backupKeep?:number, backupWindowMs?:number, nowMs?:number, dedupe?:boolean}} [options]
 *   - `backupKeep`：备份保留份数（默认 `STATE_BACKUP_KEEP`；仅测试/灰度注入）
 *   - `backupWindowMs`：写前备份降频窗口 ms（**缺省 0＝不降频**，见 `STATE_BACKUP_WINDOW_DEFAULT_MS`）
 *   - `dedupe`：写盘去重开关（缺省 `STATE_WRITE_DEDUPE_ENABLED`；`false` ⇒ 旧全量写盘格式）
 * @returns {Promise<{ok:true, backup:object, fallback?:string}>}
 */
export async function writeState(workspace, state, options = {}) {
  // ④ 测试进程对真实工作区的 state 写入直接拒绝（唯一写入口；withState 也经此处）
  assertStateWriteAllowed(workspace)
  const dir = stateDirOf(workspace)
  await mkdir(dir, { recursive: true })
  const target = statePathOf(workspace)
  // ① 写前备份（已存在才备份；失败不阻断主写但留 trace）
  const backup = await backupStateBeforeWrite(workspace, options)
  // 早期版本 / 0.6.41 环6 R6-A：写盘前去重（只改磁盘形态，不改入参）。
  const diskState = await stateForDisk(workspace, state, options)
  // S01 R2（T-20261204-534）：写盘文本改 **compact**（`JSON.stringify(diskState)`，尾 `\n` 与 LF 保留）。
  // 读侧只 `JSON.parse`（`readStateRaw`）⇒ 格式无关、旧 pretty 账本照常可读；省 ~12% 字节与每次写的 IO。
  const text = `${JSON.stringify(diskState)}\n`
  const expectedSha = sha256OfBytes(Buffer.from(text, 'utf8'))
  // ③ 唯一临时名（pid+随机后缀），避免并发写共享固定名 `state.json.tmp` 互相截断/搬错内容。
  // 以旧固定名 `${target}.tmp` 为派生基准（同一表达式内替换后缀），保留既有 m69-1 源码锚语义（先 .tmp 再 rename）。
  const tmp = `${target}.tmp`.replace(/\.tmp$/, `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
  await writeFile(tmp, text, 'utf8')
  let lastError = null
  for (let attempt = 0; attempt < STATE_WRITE_RENAME_ATTEMPTS; attempt += 1) {
    try {
      await rename(tmp, target)
      lastError = null
      break
    } catch (error) {
      lastError = error
      const backoff = STATE_WRITE_RENAME_BACKOFF_MS[attempt]
      if (backoff !== undefined) await sleep(backoff)
    }
  }
  if (lastError !== null) {
    // 受限降级：目标不存在 或（目标存在 + 已有写前备份 + 读回复核 sha 一致）才允许原地替换
    const fallback = await restrictedFallbackReplace(workspace, { target, tmp, expectedSha, backup })
    await unlink(tmp).catch(() => {})
    if (fallback.ok === true) {
      await unlink(`${target}.tmp`).catch(() => {})
      // S06 R2（D4）：写成功 ⇒ **失效**该工作区读缓存（不回填；代价与理由见 readState 上方 JSDoc）。
      // 失败路径**不**失效（磁盘未变，且 writeState fail-closed 保证旧账本未动）。
      invalidateStateReadCache(workspace)
      return { ok: true, backup, fallback: fallback.mode }
    }
    const record = {
      ok: false,
      code: 'storage/write-failed',
      at: new Date().toISOString(),
      workspace,
      attempts: STATE_WRITE_RENAME_ATTEMPTS,
      cause: fallback.cause ?? String(lastError?.code ?? lastError?.message ?? lastError),
    }
    await appendEvent(workspace, { kind: 'state/write-failed', ...record })
    throw new StorageError('storage/write-failed', `state 原子写失败（rename 重试 ${STATE_WRITE_RENAME_ATTEMPTS} 次未成功，未覆盖旧账本）：${target}`, record)
  }
  // 历史遗留：旧实现固定临时名 `${target}.tmp` 的残留在本次成功后清理（只清本目标同名前缀；失败忽略）
  await unlink(`${target}.tmp`).catch(() => {})
  // S06 R2（D4）：写成功 ⇒ 失效该工作区读缓存（正常 rename 路径）。失败路径**不**失效（磁盘未变）。
  invalidateStateReadCache(workspace)
  return { ok: true, backup }
}

// ---------------------------------------------------------------------------
// S02（C-20261204-149 · 工单 T-20261204-537）：`events.jsonl` 按大小自动滚动。
// 定案来源：`_tmp/fix-s98/S02S03-design.md` §2.1 D1（阈值 16 MiB / 保留 3 份 / 同目录 rename / 只移不删）。
// 数据格式冻结（用户原话）：「不改 events 的事件 kind、不改 schemaVersion。只做滚动/保留策略。」
// ⇒ 本段只加「滚动 / 保留」策略：归档文件 = 原文件字节，事件行内容零变化，不改 kind/schemaVersion/
//   字段结构，不重写历史行（只对未来写入生效），也不新增 settings 键。
// 与既有保留机制的关系（避免两套打架）：`ledger-archive.js#runEventsScope/runEventsPurge` 只读写
//   **当前** `events.jsonl`（行级、按天/按天+行数），本机制只把**入口文件**整体 rename 成归档；
//   两边文件集不相交（age 逻辑不碰带戳归档，滚动不删/不改 live 行）⇒ 互不冲突，故不改造 ledger-archive。
// 说明：本文件的 `rename`/`copyFile` 已被上方 state 写路径的**注入缝**占用（默认真实实现），
//   这里直接用 import 进来的 `renameReal` 别名，⛔ 不复用可被测试替换的 `rename` 绑定。
// ---------------------------------------------------------------------------
/** events 滚动阈值（16 MiB；现盘 19.1MB 部署后首次 append 即触发，P0 现象立刻可见）。 */
export const EVENTS_ROTATE_MAX_BYTES = 16 * 1024 * 1024
/** events 带戳归档保留份数（只作用于本机制产出的 `events.<ts>.jsonl`）。 */
export const EVENTS_ROTATE_KEEP = 3
/** 测试专用滚动注入点（`null` ⇒ 真实 `maybeRotateEvents`）；⛔ 生产代码不得设置。 */
let eventsRotateOverride = null

/**
 * @internal 测试专用：覆盖 `appendEvent` 内的滚动实现（用于验证 fail-soft：滚动抛错仍必须写入）。
 * @param {null|((workspace: string) => Promise<unknown>|unknown)} next
 * @returns {typeof eventsRotateOverride} 旧注入值（便于还原）
 */
export function setEventsRotateForTest(next) {
  const previous = eventsRotateOverride
  eventsRotateOverride = typeof next === 'function' || next === null ? next : previous
  return previous
}

/** 归档文件名：`events.<ts>.jsonl`（`ts` 与 journal 同口径，把 `:`/`.` 换成 `-`）。 */
function eventsArchiveNameOf(ts) {
  return `events.${ts}.jsonl`
}

/**
 * 归档文件的**严格**正则（锚定完整 ISO 时间戳）。
 * ⛔ 红线（design §4.3）：不要照抄 journal.js:70 的 `/^journal\..+\.jsonl$/`（过宽）。
 * 宽松正则会把别的同事文件也纳入 prune 范围；严格到时间戳后，只有本机制产出的文件可能被删。
 */
const EVENTS_ARCHIVE_RE = /^events\.\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z(?:-p\d+)?\.jsonl$/

/**
 * S02：按大小滚动 `events.jsonl`（> EVENTS_ROTATE_MAX_BYTES ⇒ rename 成带戳归档，
 * 只保留最近 EVENTS_ROTATE_KEEP 个**本机制带戳归档**）。
 * 语义：只移不删主文件（⛔ truncate / ⛔ unlink 主文件）；归档与主文件同目录 ⇒ rename 原子、跨盘风险为零。
 * **永不抛**：任何 stat/rename/readdir/unlink 错误只跳过，返回 `{rotated:false, error}`。
 * @param {string} workspace
 * @param {{stat?:Function,rename?:Function,readdir?:Function,unlink?:Function,now?:Function}} [deps]
 *   注入点（默认 node:fs/promises）；`now` 注入归档时间戳（默认 `new Date()`）。
 * @returns {Promise<{rotated:boolean, file?:string, pruned?:string[], error?:string, bytes?:number}>}
 */
export async function maybeRotateEvents(workspace, deps = {}) {
  try {
    if (typeof workspace !== 'string' || workspace.trim() === '') return { rotated: false }
    const statFn = typeof deps.stat === 'function' ? deps.stat : stat
    const renameFn = typeof deps.rename === 'function' ? deps.rename : renameReal
    const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
    const unlinkFn = typeof deps.unlink === 'function' ? deps.unlink : unlink
    const path = eventsPathOf(workspace)
    let info
    try {
      info = await statFn(path)
    } catch {
      // ENOENT（首次写入）⇒ 无事可做；其它 stat 错误同样跳过（下面 append 自然会报/被吞）。
      return { rotated: false }
    }
    if (!info || typeof info.size !== 'number' || info.size <= EVENTS_ROTATE_MAX_BYTES) {
      return { rotated: false, bytes: info?.size }
    }
    const dir = stateDirOf(workspace)
    const nowFn = typeof deps.now === 'function' ? deps.now : () => new Date()
    const ts = nowFn().toISOString().replace(/[:.]/g, '-')
    // 同一毫秒内二次滚动 ⇒ 加 `-p<n>` 后缀避免覆盖已存在的归档（正则允许该后缀）。
    const names = await readdirFn(dir)
    let archive = eventsArchiveNameOf(ts)
    for (let n = 2; names.includes(archive) && n < 1000; n += 1) archive = eventsArchiveNameOf(`${ts}-p${n}`)
    await renameFn(path, join(dir, archive))
    // 保留：只对**本机制带戳归档**做份数裁剪；⛔ 永不 unlink `events.jsonl` 本体或任何其它文件。
    const pruned = []
    const archives = (await readdirFn(dir)).filter((name) => EVENTS_ARCHIVE_RE.test(name)).sort()
    while (archives.length > EVENTS_ROTATE_KEEP) {
      const oldest = archives.shift()
      try {
        await unlinkFn(join(dir, oldest))
        pruned.push(oldest)
      } catch {
        /* best-effort：删不掉就留着，下轮再试 */
      }
    }
    return { rotated: true, file: archive, pruned, bytes: info.size }
  } catch (error) {
    // 诊断自身绝不抛（例如 Windows 上 rename 被其它进程句柄占用）⇒ 跳过滚动，append 照常。
    return { rotated: false, error: String(error) }
  }
}

/** Append one event to the workspace event log. Never throws to callers. */
export async function appendEvent(workspace, event) {
  const dir = stateDirOf(workspace)
  try {
    await mkdir(dir, { recursive: true })
    // S02（C-20261204-149）：写前先按大小滚动（照抄 journal.js:57-81 的 maybeRotate 范式：先 stat 再 rename 再 prune）。
    // 双保险：maybeRotateEvents 自身 try/catch 永不抛；这里再包一层 try/catch，
    // 保证「滚动诊断自身不许抛」——任何滚动异常都只跳过滚动，下面的事件写入照常落盘。
    try {
      await (eventsRotateOverride === null ? maybeRotateEvents : eventsRotateOverride)(workspace)
    } catch {
      /* rotation is best-effort: never let it break the event write */
    }
    await appendFile(eventsPathOf(workspace), `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`, 'utf8')
  } catch {
    /* event logging is best-effort; state is the source of truth */
  }
}

/** Per-state-dir mutation queues (in-process single writer). */
const queues = new Map()

/**
 * Serialized read-modify-write of a workspace's state.
 * The mutate callback receives the **live raw** state object (磁盘原行；不做六态归一化) and may
 * mutate it; the result of the callback is returned, and the state is written on success.
 * 读时归一化只发生在 readState 视图层（design-card §B.1），因此旧行 status 不会被事务自动改写。
 *
 * 早期版本 P0：**读失败 fail-closed**——`readStateRaw` 抛
 * `storage/state-unreadable` 时本事务：
 *  1) 落审计事件 `state/read-failed`（结构化成对：code/reason/bytes；best-effort）；
 *  2) **不调用 mutate、不写盘**（⛔ 不得用空状态覆盖真实账本），抛结构化错误给调用方。
 * @template T
 * @param {string} workspace
 * @param {(state: object) => T | Promise<T>} mutate
 * @returns {Promise<T>}
 * @throws {StorageError} code=`storage/state-unreadable`（读失败）| `storage/test-isolation-denied` | `storage/write-failed`
 */
export function withState(workspace, mutate) {
  const key = stateDirOf(workspace)
  const previous = queues.get(key) ?? Promise.resolve()
  const run = previous.then(async () => {
    // S12（C-20261204-154 / T-20261204-556）：**跨进程互斥**。进程内 `queues` 只保证同进程串行，
    // 跨进程（DSH 主进程 vs CLI / 另一 DSH）会**无声丢更新**（实测两进程各 100 次 ⇒ 磁盘仅 107）。
    // 取锁位置：**queue 轮到自己之后**（F8：进程内已串行，无需与队列重复加锁）、`readStateRaw` **之前**
    // ⇒ 锁覆盖整个「读→mutate→写」临界区。
    // ⛔ 读/写失败一律 fail-closed（不读→不 mutate→不写，state 字节不动）；mutate/写盘抛错也必放锁（D8）。
    // ⛔ 测试进程对真实工作区的写本来就被 `writeState` 的隔离守卫拒掉 ⇒ 这里跳过取锁，避免测试给真实工作区建锁文件。
    const stateLockSkipped = isTestRuntime() && isRealWorkspace(workspace)
    const stateLock = stateLockSkipped
      ? null
      : await acquireStateLock(workspace, { owner: `storage-pid-${process.pid}` })
    try {
      let read
      try {
        // 早期版本 / 0.6.41 环6 R6-B：事务读到的是**还原后的链任务正文**
        // （写盘形态是 `{$ticketTask}` 指针；还原只做读视图，写回时由 stateForDisk 再次去重）。
        read = hydrateChainTaskTexts(await readStateRaw(workspace))
      } catch (error) {
        // fail-closed：读失败绝不空写覆盖；落结构化审计事件（不写真实工作区的除外——测试隔离时读真实账本失败只抛不写）
        if (error?.code === 'storage/state-unreadable' && !(isTestRuntime() && isRealWorkspace(workspace))) {
          await appendEvent(workspace, {
            kind: 'state/read-failed',
            code: error.code,
            reason: error.reason ?? null,
            bytes: error.bytes ?? null,
            workspace,
            message: error.message,
          })
        }
        throw error
      }
      const result = await mutate(read)
      read.updatedAt = new Date().toISOString()
      await writeState(workspace, read)
      return result
    } finally {
      // D8：mutate 抛错 / 写盘失败 / 读失败都必须放锁，否则下一次事务要空等 TTL。
      if (stateLock !== null) await releaseStateLock(workspace, { token: stateLock.token })
    }
  })
  queues.set(key, run.catch(() => {}))
  return run
}

/** Allocate the next ticket id, e.g. `早期编号`. */
export function nextTicketId(state, now = new Date()) {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  const n = (state.counters.ticket = (state.counters.ticket ?? 0) + 1)
  return `T-${stamp}-${String(n).padStart(3, '0')}`
}

/** Allocate the next chain id, e.g. `早期编号`. */
export function nextChainId(state, now = new Date()) {
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`
  const n = (state.counters.chain = (state.counters.chain ?? 0) + 1)
  return `C-${stamp}-${String(n).padStart(3, '0')}`
}

/**
 * Workspace directory of the calling session. Same precedence as the T1 panel
 * plugin / M0 probe: `workingDirectory.get(session)` → `defaultDirectory` →
 * Host cwd. Never throws.
 *
 * 早期版本 R5-L：本函数是**准口径**（原 `storage.js:564` 实现）；
 * 已收口为 `host/workspace-root.js#resolveWorkspaceRoot` 的薄 adapter —— 本文件保留旧名/签名
 * （tools-main/memory-tools/index 等 60+ 调用方契约不变），候选顺序 = service.get(session) →
 * agent header → defaultDirectory → cwd。
 * @param {object} ctx plugin context
 * @param {any} execution tool execution context
 * @returns {string}
 */
export function resolveWorkspace(ctx, execution) {
  return resolveWorkspaceRoot({ ctx, execution, fallbackCwd: true })
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export function objectSchema(properties, required = []) {
  return { type: 'object', properties, additionalProperties: false, ...(required.length > 0 ? { required } : {}) }
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const listOf = (value) => (Array.isArray(value) ? value.filter(isObject) : [])

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export function seamOf(deps, name) {
  const d = isObject(deps) ? deps : {}
  try {
    if (typeof d.getSeam === 'function') return d.getSeam(name)
    if (isObject(d.seams) && typeof d.seams[name] === 'function') return d.seams[name]()
    return undefined
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.41 环5 R5-A：**事件表内容寻址存储**。
//
// `agent/cleanup` / `agent/cleanup-milestone` 等 L1 事件不再把同一张 registry 表三写进每条事件；
// 事件只带 `registryHash` + 计数 + 指针，全表按 hash 存 `<workspace>/.superagent/registry-cache/<hash>.json`。
//  - 内容不可变 + 只增不改/不删 ⇒ 全部历史表 hash 永久可回溯（**LRU 20 仅进程内读缓存**，不淘汰磁盘）；
//  - 同 hash 幂等（已存在不重写）；写临时文件再原子替换（崩溃安全）；
//  - 数据层落点=D1=A（JSON/IO 落既有 storage.js，⛔ 不新增文件）。
// ---------------------------------------------------------------------------

/** 内容存储目录（workspace 相对；content-addressed）。 */
export const REGISTRY_TABLE_STORE_REL = `${SUPERAGENT_DIR}/registry-cache`
/** 进程内 LRU 读缓存上限（磁盘不淘汰 ⇒ 历史回溯不受 20 限制）。 */
export const REGISTRY_TABLE_CACHE_MAX = 20

/** 进程内 LRU 读缓存（hash → rows）。 */
const registryTableCache = new Map()

/** LRU 触碰（超上限淘汰最久未用；磁盘文件不动）。 */
function registryTableCacheTouch(hash, rows) {
  const key = textOf(hash)
  if (key === '') return
  if (registryTableCache.has(key)) registryTableCache.delete(key)
  registryTableCache.set(key, rows)
  while (registryTableCache.size > REGISTRY_TABLE_CACHE_MAX) registryTableCache.delete(registryTableCache.keys().next().value)
}

/**
 * 表 hash（内容寻址键；与 早期环1 现场基线同口径 sha256 前 16 hex）。
 * @param {unknown} table 行数组
 * @returns {string}
 */
export function registryTableHashOf(table) {
  try {
    return createHash('sha256').update(JSON.stringify(Array.isArray(table) ? table : [])).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

/** 内容存储文件绝对路径（hash 已校验；非法 ⇒ ''）。 */
export function registryTableStorePathOf(workspace, hash) {
  const key = textOf(hash)
  if (textOf(workspace) === '' || !/^[0-9a-f]{16}$/.test(key)) return ''
  return join(workspace, ...REGISTRY_TABLE_STORE_REL.split('/'), `${key}.json`)
}

/** 事件里的表指针（workspace 相对路径；仅供审计/回溯定位）。 */
export function registryTableStoreRefOf(hash) {
  const key = textOf(hash)
  return /^[0-9a-f]{16}$/.test(key) ? `${REGISTRY_TABLE_STORE_REL}/${key}.json` : ''
}

/**
 * 内容寻址存一张表（幂等：同 hash 已存在 ⇒ 不重写；临时文件+原子替换；永不抛）。
 * @param {string} workspace
 * @param {unknown} table 行数组（registry rows / staleManagersSkipped）
 * @returns {Promise<{ok:boolean, hash?:string, ref?:string, written?:boolean, bytes?:number, code?:string}>}
 */
export async function storeRegistryTable(workspace, table) {
  try {
    const rows = Array.isArray(table) ? table : []
    const hash = registryTableHashOf(rows)
    const file = registryTableStorePathOf(workspace, hash)
    if (hash === '' || file === '') return { ok: false, code: 'bad-input' }
    registryTableCacheTouch(hash, rows)
    if (existsSync(file)) return { ok: true, hash, ref: registryTableStoreRefOf(hash), written: false }
    const text = JSON.stringify({ schemaVersion: 1, hash, bytes: Buffer.byteLength(JSON.stringify(rows)), rows })
    await mkdir(dirname(file), { recursive: true })
    // 与 state 同构缺陷：这里仍是**固定临时名** + rename 失败原地写降级。
    // 影响面小：内容寻址存储（同 hash 幂等、只增不改；写坏只影响该 hash 的读回 fail-soft），
    // 但并发写同一 hash 首建时仍可能互相截断 ⇒ 后续批可改唯一临时名（本环只记录不动，避免扩大范围）。
    const tmp = `${file}.tmp`
    await writeFile(tmp, text, 'utf8')
    try {
      await rename(tmp, file)
    } catch {
      // Windows rename-over 兼容：直接写目标 + 清理临时件。
      await writeFile(file, text, 'utf8')
      await unlink(tmp).catch(() => {})
    }
    return { ok: true, hash, ref: registryTableStoreRefOf(hash), written: true, bytes: Buffer.byteLength(text) }
  } catch {
    return { ok: false, code: 'store-failed' }
  }
}

/**
 * 按 hash 读回全表（进程内 LRU 缓存优先；磁盘内容寻址/永不删除；永不抛）。
 * @param {string} workspace
 * @param {string} hash
 * @returns {Promise<object[]|null>} 缺表/损坏 ⇒ null（调用方如实 resolved:false）
 */
export async function readRegistryTable(workspace, hash) {
  try {
    const key = textOf(hash)
    if (!/^[0-9a-f]{16}$/.test(key)) return null
    if (registryTableCache.has(key)) {
      const cached = registryTableCache.get(key)
      registryTableCacheTouch(key, cached)
      return cached
    }
    const file = registryTableStorePathOf(workspace, key)
    if (file === '' || !existsSync(file)) return null
    const doc = JSON.parse(await readFile(file, 'utf8'))
    const rows = Array.isArray(doc?.rows) ? doc.rows : null
    if (rows !== null) registryTableCacheTouch(key, rows)
    return rows
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.41 环6 R6-A：**state 同内容多份写去重**。
//
// 只改「写盘形态 + 读时还原」，⛔ 不删字段、⛔ 不改读值（lead R2 口径）：
//  ① `lastCompression` 与 `lastCompressionSuccess` 同内容（最近一次尝试=最近成功）⇒ 磁盘只存成功单份
//     + 指针 `{$ref:'lastCompressionSuccess'}`；readState 还原为两份逐字节相等的对象（字段都保留）。
//  ② `lastAgentCleanup.registryRows/registryKept` 全表按 hash 存 `.superagent/registry-cache/`（复用环5
// 内容寻址存储）⇒ 磁盘只存 `{$tableRef:<hash>,$count:n}`；readState 还原全表（缺表 ⇒ 空表+unresolved，不伪造）。
//  - fail-soft：存储失败 ⇒ 保留原全量写盘（不丢证据）；
//  - 回退开关 `STATE_WRITE_DEDUPE_ENABLED=false` ⇒ 旧写盘格式（读路径**仍**兼容指针，保证可回读）。
// ---------------------------------------------------------------------------
export const STATE_WRITE_DEDUPE_ENABLED = true
/** `lastCompression` 与成功单份同内容时的指针标记。 */
export const COMPRESSION_SUCCESS_REF = 'lastCompressionSuccess'
/** registry 全表指针键。 */
const TABLE_REF_KEY = '$tableRef'
/** `lastAgentCleanup` 里按内容寻址落盘的表键（写盘 `stateForDisk` 与读时 `hydrateStateView` **共用同一键表**）。
 * S01 R2 追加 `staleManagersSkipped`（marker 名 `${key}Unresolved`/`${key}Ref`/`${key}Count` 由键名派生，自动同步）。 */
const CLEANUP_TABLE_REF_KEYS = Object.freeze(['registryRows', 'registryKept', 'staleManagersSkipped'])
const jsonTextOf = (value) => {
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}
const sameJsonValue = (a, b) => jsonTextOf(a) === jsonTextOf(b)

/** 表内容寻址存储 → `{$tableRef:hash,$count:n}`（失败 ⇒ null ⇒ 调用方保留原全量）。 */
async function tableRefOf(workspace, table) {
  if (!Array.isArray(table)) return null
  const stored = await storeRegistryTable(workspace, table)
  if (stored.ok !== true || typeof stored.hash !== 'string') return null
  return { [TABLE_REF_KEY]: stored.hash, $count: table.length }
}

/**
 * 早期版本 / 0.6.41 环6 R6-B：链任务正文二选一（**只做同内容去重**）。
 *
 * 仅当 `chain.ticketIds[i]` 指向的票存在、且 `tickets[ticketId].task` 与 `chain.tasks[i].task` **逐字节相同**时，
 * 把链任务正文换成票指针 `{ $ticketTask: ticketId }`（正文唯一权威=tickets.task）。
 * ⛔ 未建票环（无 ticketId / 票缺 / 正文不同）一律**不动**：`chains.tasks[].task` 是未派环任务正文的唯一副本
 * （lead R3 硬验收；违反=reject）。纯函数、失败安全；无改动 ⇒ 返回原对象。
 *
 * @param {object} chains state.chains
 * @param {object} tickets state.tickets
 * @returns {object} chains（或原对象）
 */
function slimChainTasks(chains, tickets) {
  if (!isObject(chains)) return chains
  let changed = false
  let nextChains = null
  for (const [chainId, chain] of Object.entries(chains)) {
    if (!isObject(chain) || !Array.isArray(chain.tasks)) continue
    const ids = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
    let tasksOut = null
    for (let i = 0; i < chain.tasks.length; i++) {
      const task = chain.tasks[i]
      const ticketId = ids[i]
      if (!isObject(task) || typeof task.task !== 'string' || task.task === '' || typeof ticketId !== 'string') continue
      const ticket = isObject(tickets) ? tickets[ticketId] : undefined
      if (!isObject(ticket) || typeof ticket.task !== 'string' || ticket.task !== task.task) continue
      if (tasksOut === null) tasksOut = chain.tasks.slice()
      tasksOut[i] = { ...task, task: { $ticketTask: ticketId } }
    }
    if (tasksOut === null) continue
    changed = true
    if (nextChains === null) nextChains = { ...chains }
    nextChains[chainId] = { ...chain, tasks: tasksOut }
  }
  return changed && nextChains !== null ? nextChains : chains
}

/**
 * 写盘前去重（纯形态变换；返回新对象，**不改入参**；永不抛）。
 * @param {string} workspace
 * @param {object} state
 * @param {{enabled?:boolean}} [options] `enabled:false` ⇒ 旧写盘格式（回退开关/单测用）
 * @returns {Promise<object>}
 */
export async function stateForDisk(workspace, state, options = {}) {
  try {
    const enabled = isObject(options) && options.enabled !== undefined ? options.enabled === true : STATE_WRITE_DEDUPE_ENABLED === true
    if (enabled !== true || !isObject(state)) return state
    let out = state
    // ① lastCompression ↔ lastCompressionSuccess 同内容 ⇒ 成功单份 + 指针
    //    （已是指针 ⇒ 直接跳过，避免每次写都 JSON.stringify 两份 15KB 记录）
    const compression = out.lastCompression
    if (isObject(compression) && compression.$ref !== COMPRESSION_SUCCESS_REF && isObject(state.lastCompressionSuccess) && sameJsonValue(compression, state.lastCompressionSuccess)) {
      out = { ...out, lastCompression: { $ref: COMPRESSION_SUCCESS_REF } }
    }
    // ② lastAgentCleanup registry 全表内容寻址（只存 hash 指针；读时还原）
    // 读视图的 fail-soft 痕迹
    // （`*Unresolved`/`*Ref`/`*Count`/`storeMissing`）**只存在于读视图，不落盘**；
    // 且「store 缺失 ⇒ 读不到」不能被误判成「空表」写回覆盖原指针 ⇒ 未解析的表原样保留 pointer。
    // S01 R2：`staleManagersSkipped`（实测 409 行 / 58KB，占 lastAgentCleanup 98%）纳入同一
    // `TABLE_REF_KEY` 内容寻址 ⇒ 磁盘只存 `{$tableRef,$count}`；
    // ⛔ 不采用「只落前 5 样本」方案——那会改变 readState 读值（读不到全表）＝改数据结构语义。
    const cleanup = out.lastAgentCleanup
    if (isObject(cleanup)) {
      const next = { ...cleanup }
      let changed = false
      for (const key of CLEANUP_TABLE_REF_KEYS) {
        const unresolved = cleanup[`${key}Unresolved`] === true
        if (unresolved) {
          const ref = cleanup[`${key}Ref`]
          if (isObject(ref) && typeof ref[TABLE_REF_KEY] === 'string') {
            next[key] = { [TABLE_REF_KEY]: ref[TABLE_REF_KEY], ...(Number.isFinite(ref.$count) ? { $count: ref.$count } : {}) }
            changed = true
          }
        } else if (Array.isArray(cleanup[key])) {
          const ref = await tableRefOf(workspace, cleanup[key])
          if (ref !== null && ref !== undefined) {
            next[key] = ref
            changed = true
          }
        }
        for (const marker of [`${key}Unresolved`, `${key}Ref`, `${key}Count`]) {
          if (marker in next) {
            delete next[marker]
            changed = true
          }
        }
      }
      if ('storeMissing' in next) {
        delete next.storeMissing
        changed = true
      }
      if (changed) out = { ...out, lastAgentCleanup: next }
    }
    // ③ chains.tasks[].task 与 tickets.task 二选一（只对已建票且正文逐字节相同的行存指针；未建票环不动）
    const slimmed = slimChainTasks(out.chains, out.tickets)
    if (slimmed !== out.chains) out = { ...out, chains: slimmed }
    return out
  } catch {
    return state
  }
}

/**
 * 读时还原（readState 视图层；永不写盘；永不抛）。
 * @param {string} workspace
 * @param {object} view normalizeState 视图
 * @returns {Promise<object>}
 */
export async function hydrateStateView(workspace, view) {
  try {
    if (!isObject(view)) return view
    let out = view
    // ① 压缩记录指针 → 两份逐字节相等的对象（成功单份为真源）
    const compression = out.lastCompression
    if (isObject(compression) && compression.$ref === COMPRESSION_SUCCESS_REF) {
      const success = out.lastCompressionSuccess
      out = { ...out, lastCompression: isObject(success) ? JSON.parse(JSON.stringify(success)) : null }
    }
    // ② registry/stale 表指针 → 全表（缺表 ⇒ 空表 + unresolved 标记，⛔ 不伪造内容）
    // registry store 缺失/损坏 ⇒ fail-soft 降级：
    //  - 不抛错（readRegistryTable 已 fail-soft；本函数只做纯视图变换）；
    //  - **计数**：pointer 的 `$count` 保留为 `*Count`（审计可判「有几行没读到」）；
    //  - **storeMissing** 聚合标记（读视图唯一）；逐表 `*Unresolved` 保留（兼容 m66 旧断言）；
    //  - **原指针** `*Ref` 保留 ⇒ 写路径（stateForDisk）原样写回 pointer，不把「读不到」误判成
    //    「没有 cleanup / 空表」而覆盖指针（数据可修：把 registry-cache 文件放回即可恢复）。
    // S01 R2：`staleManagersSkipped` 与 registry 两键**同构**（同一 `CLEANUP_TABLE_REF_KEYS`）⇒
    // 写盘换成指针后读值仍为全表逐字节相等；旧账本（整表数组）不进分支 ⇒ 读路径零变化。
    const cleanup = out.lastAgentCleanup
    if (isObject(cleanup)) {
      const hasAnyRef = CLEANUP_TABLE_REF_KEYS.some((key) => isObject(cleanup[key]) && typeof cleanup[key][TABLE_REF_KEY] === 'string')
      if (hasAnyRef) {
        const next = { ...cleanup }
        let storeMissing = false
        for (const key of CLEANUP_TABLE_REF_KEYS) {
          const ref = cleanup[key]
          if (!isObject(ref) || typeof ref[TABLE_REF_KEY] !== 'string') continue
          const hash = ref[TABLE_REF_KEY]
          const count = Number.isFinite(ref.$count) ? ref.$count : null
          const rows = await readRegistryTable(workspace, hash)
          if (Array.isArray(rows)) {
            next[key] = rows
            continue
          }
          next[key] = []
          next[`${key}Unresolved`] = true
          next[`${key}Ref`] = { [TABLE_REF_KEY]: hash, ...(count === null ? {} : { $count: count }) }
          if (count !== null) next[`${key}Count`] = count
          storeMissing = true
        }
        if (storeMissing) next.storeMissing = true
        out = { ...out, lastAgentCleanup: next }
      }
    }
    return out
  } catch {
    return view
  }
}
