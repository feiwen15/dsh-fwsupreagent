/**
 * 早期版本 R3 / 0.6.47：产物生命周期清理（两阶段）。
 *
 * 口径（环计划 §R3 A 段逐字）：
 *  - **C1** `settings.artifactRetentionDays`：默认 **30**、范围 **7–365**、非法 **fail-closed 不写**；
 * 与 `superagent_archive` 的 `keepRecent`（账本归档保留）**语义分开**（本键只约束「产物清理」）。
 *  - **C2** 两阶段：产物先归档 → 归档满 N 天**按条目永久删除**（用户已授权永久删除、不二次确认弹窗）；
 * 删除前必须 **dryRun 清单落盘 + manifest（path/sha256/bytes）+ 审计事件**；
 * 保护规则：**当前批产物 / 活动行·在飞票链 / `_tmp/dist` / `_tmp/m0` / `_tmp/dsh-*` 不动**；
 *    ⛔ 不碰 `~/.dsh`（宿主所有权）。
 *  - **早期环 D1（已被 A2 取代，历史口径）**：`assets` 面曾由「两阶段（≈2N 天）」统一为「满 N 天只移不删」；
 *    **A2（T-20261201-373）起取消 assets 永久保留**：assets 面与历史归档件满 N 天**条目级真删**
 *    （`isRetainedAssetRetentionItemOf`/`retainedAssetArchivePathsOf` 仅保留识别/审计用途）。
 *    插件运行时产物面（`_tmp` 等 W 统一真删）语义不回退；KEEP 清单按 A2/D5 收窄、引用保护扩展。
 *  - **历史：早期版本 R8/H1 stage B 条目级**：删除单元＝保留索引 item（按 `archivedAt`）+ `.superagent/归档/<date>/`
 *    内过期条目（条目自身 mtime/索引时间满 N 天；直接子项=条目）；⛔ 不删整个日期目录（执行期二次守卫）、空目录保留。
 *    **A2/D6 起回收站会话条目从本模块移出**（会话归 DSH；本模块不再盘点/委派，`purge.delegated` 恒空）。
 * 保留天数/根目录常量单源（R2-10/11/27：根=`workspace-root.SUPERAGENT_ARCHIVE_DIR|SUPERAGENT_TRASH_DIR`；
 * 天数=`ARTIFACT_RETENTION_DEFAULT_DAYS`/`parseArtifactRetentionDays`，⛔ 不跨域当 ledger keepRecent）。
 *  - **C2 触发（最终口径，硬性）**：**只里程碑触发**（链终态 / 批次收口 / 安装门结算），复用插件既有
 * 里程碑点；⛔ 不因会话激活/子代理通知触发；⛔ 不设每日定时器；同一里程碑幂等一次。
 * 本模块**不注册任何触发器**（无 timer / 无 hook），只接受调用方传入的 `trigger` 白名单值。
 *  - **早期版本 R8 / H1**：
 *    stage B = **条目级**永久删除，删除单元＝
 *      ① 保留索引 manifest item（按 `archivedAt`）；② `.superagent/归档/<date>/` 内**过期条目**（条目自身
 *      mtime/索引时间满 N 天；直接子项=条目）；③ `.superagent/回收站/<date>/` 的**会话条目**——删除权唯一=
 *      `session-cleanup.purgeSessions`（自动清理同进程预览→confirm；**手动 purge 的 confirm 门保留**，自动 vs
 * 手动两语义不混），本模块只读盘点并标 `delegated`（⛔ 不直接删回收站，R2-09）。
 *    **⛔ 不删整个日期目录**（执行期二次守卫：日期目录入候选即拒删）；**空目录保留**；
 * 保留天数/根目录常量单源（R2-10/11/27：根=`workspace-root.SUPERAGENT_ARCHIVE_DIR|SUPERAGENT_TRASH_DIR`；
 * 天数=`ARTIFACT_RETENTION_DEFAULT_DAYS`/`parseArtifactRetentionDays`，⛔ 不跨域当 ledger keepRecent）。
 *  - **C3 覆盖面（A2 起 = `RETENTION_SURFACES` 登记表；A2 为 19 面，C7 起 20 面 —— 新增回退点保留面 `revert`；历史 C3 白名单仅背景）**：
 *    `.superagent/归档/**`（条目级）、tmp 双路径（`_tmp` + `.superagent/tmp`；dist=最终产物例外）、
 *    artifacts 四面（assets / archive-docs / old-versions / legacy-archive）、context、state-backups（5+1）、
 *    **revert（回退点：单元 + 内容寻址 blob；30 天 + 每链 10 环 + 总容量 `revertCapacityMb`）**、
 *    registry-cache（hash 引用保护）、reports、audit 清单、compress-fallback/归档（日期目录名判龄）、
 *    backup/manual、memory·prompts 归档、回收站非会话产物、events/journal 行级；
 *    **会话面（回收站会话条目 / session-cleanup 委派）已排除**（A2/D6，会话归 DSH）。
 *  - **C4** 面板一行「归档后 N 天清理」+ 可改天数即时生效（board 快照视图 `artifactRetentionViewOf`）；
 *    ⛔ 无「立即清理」按钮/动作。
 *  - **早期版本 R3 [H5 接线]**：过期内容自动归档改为**按天判定 + 次日执行**（stage A；满 N 天当天不动、次日归档）；
 *    **memory 过期内容**由注入执行体 `MemoryService.autoArchive` 按天切片归档
 *    （`.superagent/memory/归档/<date>/` + README/manifest，只移不删、无删除路径、无需逐次批准）；
 *    ⛔ 不另造第二套清理机制、不新增永久删除路径；**早期版本 R8 起 stage B 改为条目级**（见上 H1 条，
 * 日期目录结构保留、空目录保留、回收站会话条目委派 session-cleanup purge）。
 *
 * 与既有 `ledger-archive.js` 的关系（⛔ 不另造名单/不重写账本归档）：
 *  - 复用其 `EVIDENCE_ALLOW_PREFIXES`/`EVIDENCE_DENY_PREFIXES`/`LEDGER_ARCHIVE_DIRNAME`（同名单对齐）；
 *  - 本模块只做「产物」的两阶段老化/永久删除；账本归档仍由 `superagent_archive` 负责（里程碑管道先跑账本归档）。
 *
 * 被测试引用证据的豁免（环 followup）：`collectTestReferencedEvidencePaths()` 在里程碑时
 * 只读扫描 `plugin/test/*.test.mjs` 中的 `_tmp/...` 字面量 ⇒ 这些路径一律进保护清单，⛔ 不归档/不删除。
 *
 * 零 `@deepseek-ai/*` import；IO 直连 node:fs（与 ledger-archive 同风格），state 写入只经注入的
 * `readState`/`withState`（⛔ 不手改 state 文件）；对外入口永不抛。
 *
 * - **A2 单根整合 R1（2026-12-01，T-20261201-373）：保留期统一 + 取消 assets 永久保留**。
 *   ① `RETENTION_SURFACES` 登记表（本文件内**纯数据、唯一来源**）覆盖授权文档 A2 行全部面：
 *      tmp 双路径（`_tmp` + `.superagent/tmp`；`dist`=最终产物例外）、`.superagent/归档/`、
 *      artifacts 四面（assets / archive-docs / old-versions / legacy-archive，含迁移前 legacy 路径）、
 *      `context/`、`state-backups/`（30 天 + 最近 5 份 + 最新 1 份保护）、`registry-cache/`（被 state
 *      hash 指针引用文件保护）、`reports/`、audit 清单（保留索引主文件保护）、`compress-fallback/归档`
 *      （**日期目录名判龄**，修正 mtime=快照时间导致归档件被立即删的缺陷）、`backup/manual/`、
 *      `memory/归档` + `prompts/归档`、events/journal 行级（events 行清理执行器仍归
 *      `ledger-archive.runEventsPurge`，本模块只登记不重写）。
 *   ② **取消 assets 永久保留**：assets 面满 N 天**条目级真删**（mtime 严格早于 cutoff；不再 stage A 搬移、
 *      不再 `retained` 跳过删除）；历史归档件（`face:"assets"` / `movedFrom` 判定仍保留识别能力）满期
 *      同样可删；**保留索引主文件 `归档/artifact-retention/manifest.json` 仍受保护**；legacy
 *      `fw-supreagent/assets` 前缀识别保留（A1/D7 兼容，⛔ 回归）。
 *   ③ **KEEP 收窄**：只保留活文件（state/settings/公告/notes/notices/context-tasks/events·journal 文件本体）、
 *      memory/prompts **当前文件**（归档子目录纳入 30 天）、保留索引主文件、活跃引用；`docs` 与 blanket
 *      `ARTIFACTS_DIR` 行从 KEEP 移除；`_tmp/dist` 改为「**最终产物例外**」保护（仍绝不删）。
 *   ④ **会话面排除**：不再登记/盘点回收站会话条目、不再委派 session-cleanup purge（会话归 DSH；
 *      回收站**非会话插件产物**仍由 trash-nonsession 面清理）。
 *   ⑤ 触发面不变（只里程碑）；⛔ 新 timer / 新 settings 键；审计三件套字段只增（候选带 `surface` 字段）。
 */
import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { EVIDENCE_ALLOW_PREFIXES, EVIDENCE_DENY_PREFIXES, LEDGER_ARCHIVE_DIRNAME } from './ledger-archive.js'
import { fromChainStatus, fromTicketStatus, isTerminalStatus } from './status-normalize.js'
import {
  ARTIFACTS_DIR,
  DEFAULT_ARCHIVE_ASSETS_DIR,
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_OLD_VERSIONS_DIR,
  LEGACY_ARCHIVE_DIR,
  SUPERAGENT_ARCHIVE_DIR,
  SUPERAGENT_DIR,
  SUPERAGENT_TRASH_DIR,
  TMP_DIR,
  archiveLayoutOf,
} from './workspace-root.js'
// 早期版本 R9/H2 [R4-07]：archiveDir 归一**单源** = archive-store.archiveSettingsOf（⛔ 本模块不再内联目录名/归一副本）。
import { archiveSettingsOf } from './archive-store.js'
// C7（T-20261204-595）：`revert` 回退保留面的计算体（blob 引用计数 ＋ 三重上限 ＋ 当前环 KEEP）。
// 只 import **纯函数/同步只读**（本模块在扫描/计划阶段调用；执行阶段沿用本文件既有 removePath）。
import {
  REVERT_BLOBS_DIRNAME,
  REVERT_CAPACITY_SETTING_KEY,
  REVERT_KEEP_RINGS_PER_CHAIN,
  REVERT_PROTECT_REASONS,
  REVERT_RETENTION_ROOT_REL,
  REVERT_UNITS_DIRNAME,
  blobRefCountOf,
  listRevertBlobsOf,
  listRevertUnitsOf,
  parseRevertCapacityMb,
  planRevertRetentionOf,
  revertCapacityBytesOf,
} from './revert-retention.js'
// C7：回退面目录布局（单源 = `revert-target.js#revertLayoutOf`；⛔ 本文件不内联第二份目录名）。
import { revertLayoutOf } from './revert-target.js'
import { localDateOf, nowDateOf } from './time.js'
import { writeJsonAtomic as writeAtomicJsonFile, writeTextAtomic } from './atomic-write.js'
// A2/D6（T-20261201-373）：**会话面排除** —— 不再 import session-cleanup（会话条目归 DSH/既有通路；
// 本模块不再盘点回收站会话条目、不委派 purge；回收站非会话插件产物仍由 trash-nonsession 面清理）。
import {
  isSamePosixPathOrChild as samePathOrChild,
  posixPathOf,
  workspaceRelativePosixOf as relPathOf,
} from './path-containment.js'
// ---------------------------------------------------------------------------
// C1：设置键（schema 在 board.js；本模块只做运行期解析/视图）
// ---------------------------------------------------------------------------

/** settings 键名。 */
export const ARTIFACT_RETENTION_SETTING_KEY = 'artifactRetentionDays'
/** 默认保留天数（C1：默认 30）。 */
export const ARTIFACT_RETENTION_DEFAULT_DAYS = 30
/** 合法范围（C1：7–365；非法 ⇒ fail-closed 不写/不删）。 */
export const ARTIFACT_RETENTION_MIN_DAYS = 7
export const ARTIFACT_RETENTION_MAX_DAYS = 365
/** 审计事件 kind。 */
export const ARTIFACT_RETENTION_EVENT = 'artifact/retention'
/** state 指针键（幂等 marker + 最近运行摘要）。 */
export const ARTIFACT_RETENTION_STATE_KEY = 'artifactRetention'
/** 产物保留根（相对 workspace；与账本归档同日录根下的独立命名空间）。 */
export const ARTIFACT_RETENTION_DIRNAME = join(LEDGER_ARCHIVE_DIRNAME, 'artifact-retention')
/** 保留根下的审计子目录（dryRun 清单 / purge manifest；⛔ 永不被本模块删除）。 */
export const ARTIFACT_RETENTION_AUDIT_DIRNAME = 'audit'
/** 保留根下的老化索引文件名（path/sha256/bytes/archivedAt）。 */
export const ARTIFACT_RETENTION_MANIFEST_NAME = 'manifest.json'
/** 插件回收站目录（相对 workspace；C3 只读盘点/委派面）。
 * 早期版本 R8 [R2-10]：**字面量单一来源 = workspace-root.SUPERAGENT_TRASH_DIR**（本导出为兼容别名；
 * 回收站内容删除权唯一归 session-cleanup purge —— 本模块 ⛔ 不直接删，见 H1 条）。 */
export const ARTIFACT_TRASH_DIRNAME = SUPERAGENT_TRASH_DIR
/** 插件资产目录**默认**相对路径（C3 覆盖）。早期版本 R9/H2 [R4-07]：运行期按调用方传入的 archiveDir
 * 解析（`artifact-assets` 面扫描/保护判定）；本导出仅为默认兼容别名，单源归一=archive-store.archiveSettingsOf。
 * A1/D4（T-20261201-366）：默认 = `DEFAULT_ARCHIVE_ASSETS_DIR`（`<ARTIFACTS_DIR>/assets`）——运行期路径一律经
 * `archiveLayoutOf()` 取 **layout.assetsDir**，⛔ 不再 `join(archiveDir,'assets')` 硬编码（新默认下二者不同）。 */
export const ARTIFACT_ASSETS_DIRNAME = DEFAULT_ARCHIVE_ASSETS_DIR
/** 触发白名单（**最终口径：只里程碑**；manual=用户显式「整理面板」的人工入口，属用户指令非自动触发）。 */
export const ARTIFACT_RETENTION_TRIGGERS = Object.freeze(['chain-terminal', 'batch-close', 'install-gate-settled', 'manual'])
// A2/D2（T-20261201-373）：C3 覆盖面常量 **由 RETENTION_SURFACES 登记表派生**（见下方常量区，⛔ 不另写第二份名单）。
/**
 * **已知被既有测试引用**的证据路径（环 followup 回认；静态豁免，永不归档/删除）。
 * 这些路径由测试在运行期读取（m77-12/13/20 读 ring1 证据；m29b-14 同类先例读 早期版本日志），
 * 因此即使不在当前批/也不在动态扫描命中，也必须进保护清单（⛔ 全量测试不得因产物清理而失败）。
 */
export const TEST_REFERENCED_EVIDENCE_ALWAYS_PROTECTED = Object.freeze([
  '_tmp/dev76/ring1/evidence/lead-compress-verify.md',
  '_tmp/dev76/ring1/evidence/compression-state.json',
  '_tmp/m0/API-probe-result.json',
  '_tmp/dev55',
])
/**
 * 早期版本 R4：**在飞票/链的 `_tmp` 产物指针**保护原因。
 * 背景（R3 报告 §3 残余）：活动行/在飞票链产物豁免此前只按「当前批 `早期证据目录` + 白名单目录 +
 * 测试引用证据」保护，未按活动票/链逐行跟踪其 `_tmp` 产物指针 ⇒ 老批目录中仍被在飞票链引用的产物
 * 可能被归档/删除。R4 补：`collectInFlightArtifactPathsOf(state)` 从**非终态**票/链的稳定字段
 * （evidence/result/outputPointer/pointer/tasks 等）提取 `_tmp/...` 指针 ⇒ 保护清单（本原因可审计）。
 */
export const IN_FLIGHT_ARTIFACT_PROTECTED_REASON = 'in-flight-ticket-product'
/** 在飞产物指针收集上限（每票/链逐层有界；防里程碑 IO/内存失控）。 */
export const IN_FLIGHT_ARTIFACT_PATHS_MAX = 200
/** 幂等 marker 上限（state 内 dedupeKeys 条目数）。 */
export const ARTIFACT_RETENTION_DEDUPE_CAP = 100
/** 最近运行摘要上限（state 内 runs 条目数）。 */
export const ARTIFACT_RETENTION_RUNS_CAP = 20
/** 单次返回/清单明细上限（超出如实标 truncated）。 */
const MAX_LIST_ITEMS = 200
/** 单条目录枚举 sha 明细上限。 */
const MAX_TREE_FILES = 500
/** 归档日期目录条目扫描上限（有界；防里程碑 IO/内存失控）。 */
const MAX_ARCHIVE_ITEMS = 500
/** 一天毫秒数。 */
const DAY_MS = 24 * 60 * 60 * 1000
/** writer 标识。 */
const WRITER = 'dsh-superagent/artifact-retention'
/** manifest schema 版本。 */
const SCHEMA_VERSION = 1

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * 早期版本 / v1 兼容退役 R2：
 * **账本 schema 版本闸错误**（`storage.js#readStateRaw` 抛 `state/schema-*`）⛔ 不得被本模块吞成
 * 「无保护集/无 dedupe marker 继续跑」——v1 工作区若继续清理，可能在飞产物无保护被归档/真删。
 * 识别 = code 前缀（本模块只经 deps 注入 readState，不 import storage.js）。
 * @param {unknown} error
 * @returns {boolean}
 */
function isSchemaGateErrorOf(error) {
  return error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-')
}

// ---------------------------------------------------------------------------
// 早期环 W：统一保留期真删（KEEP 清单 + 其余满 30 天全删）
//
// 按用户要求
// 语义纠正：H1 之前 `_tmp` 只处理证据白名单目录（其余无人管）、归档 README/manifest 永久保留、
// 回收站非会话条目不在删除面 —— 本环统一为：**KEEP 清单不删，其余插件运行时产物满 `artifactRetentionDays`
// （默认 30 天）全部真删**；删除单元仍为条目级（⛔ 不删 `.superagent/归档|回收站/<date>` 日期目录本身，空目录保留）。
//
// 引用保护（⛔ 不删）：活跃/未终态票链产物指针、未归档 scope 的 evidence 指向文件、被既有测试引用的证据、
// 当前批 `早期证据目录`、KEEP 清单、最近 N 天内的一切。
// 只里程碑触发（复用同一管道）；⛔ 不新建 timer、⛔ 不新增 settings 键。
// ---------------------------------------------------------------------------
// 早期环 D1（已被 A2 取代，保留历史说明）：assets 面两阶段 ≈2N 天 → 「只移不删」。
// A2（T-20261201-373）起：**取消 assets 永久保留** —— assets 面满 N 天条目级真删（不再 stage A 搬移），
// 历史归档件满期同样可删；保留索引主文件 `${ARTIFACT_RETENTION_DIRNAME}/manifest.json` 仍受保护；
// `isRetainedAssetRetentionItemOf` / `retainedAssetArchivePathsOf` 保留导出名与 legacy 前缀识别，
// 但⛔ 不再作为「跳过删除/永久保护」依据（仅识别/审计用途）。
// ---------------------------------------------------------------------------

/** A2/D5：最终产物例外（最终产物输出，插件 ⛔ 永不删除；从旧 KEEP 迁出，语义=最终产物而非活文件）。 */
export const FINAL_PRODUCT_EXCEPTION_PATHS = Object.freeze(['_tmp/dist', `${TMP_DIR}/dist`])
/** 最终产物例外保护原因。 */
export const FINAL_PRODUCT_PROTECTED_REASON = 'final-product-exception'
/** compress-fallback 归档子目录由专用日期目录面处理，通用 tmp 面 ⛔ 触碰（D11/mtime 缺陷修正）。 */
export const DATED_ARCHIVE_FACE_HANDLED_REASON = 'dated-archive-handled-by-dedicated-face'
/** context 导出主清单（`context/_manifest.json`）保护原因。 */
export const CONTEXT_MANIFEST_PROTECTED_REASON = 'context-export-manifest'
/** context 活跃引用（映射表非 archived 任务的 files/exports）保护原因。 */
export const CONTEXT_ACTIVE_REF_PROTECTED_REASON = 'context-active-reference'
/** registry-cache 被 state hash 指针引用保护原因。 */
export const REGISTRY_REF_PROTECTED_REASON = 'registry-cache-referenced'
/** state-backups 最近 N 份保护原因。 */
export const STATE_BACKUP_NEWEST_PROTECTED_REASON = 'state-backup-newest'
/** state-backups manifest 保护原因（删则无法按 sha256/时间定位恢复点）。 */
export const STATE_BACKUP_MANIFEST_PROTECTED_REASON = 'state-backup-manifest'
/** 在飞（未终态）票/链存档 id / 资产目录保护原因（archive-docs / assets 面）。 */
export const ACTIVE_ARCHIVE_ID_PROTECTED_REASON = 'active-archive-id'
/** A2/D8：state-backups 保留期面份数地板（与写侧 storage.STATE_BACKUP_KEEP=5 双闸；测试断言对齐）。 */
export const RETENTION_STATE_BACKUPS_KEEP = 5
/** 保留索引 manifest 的 posix 路径（定义提前：KEEP/保护判定单源使用）。 */
const POSIX_RETENTION_MANIFEST = posixPathOf(join(ARTIFACT_RETENTION_DIRNAME, ARTIFACT_RETENTION_MANIFEST_NAME))

/**
 * **A2/D2 `RETENTION_SURFACES` 保留面登记表**（纯数据；扫描/计划/执行/面板/报告**唯一来源**）。
 *
 * 行形状（字段只增不改；`paths` = 工作区相对 canonical posix；`legacyPaths` = 迁移前/旧布局路径）：
 * `{ id, face, kind:'tmp'|'archive'|'cache'|'derived'|'live-ledger', paths, legacyPaths,
 *    engine:'purge-now'|'line-purge', retentionDaysKey, minKeep?, newestProtect?, protect:[...],
 *    audit, executor, note }`
 *  - `engine:'purge-now'` = 满 N 天条目级真删（扫描阶段完成保护判定；执行阶段二次保护）；
 *  - `engine:'line-purge'` = 行级删（events 由 `ledger-archive.runEventsPurge` 执行、journal 本模块执行）。
 *  - `protect` = 保护类目标签（keep/final-product/in-flight/scope-evidence/test-reference/current-batch/
 *    live-file/context-ref/context-mapping/registry-ref/state-backup-newest/state-backup-manifest/
 *    retention-index/active-archive-id/dated-archive/compress-fallback-dated-archive）。
 *  - **触发器/保留天数不在这里**：沿用 `ARTIFACT_RETENTION_TRIGGERS` / `artifactRetentionDays`（⛔ 新键）。
 *  - artifacts 面的 `paths` 写**默认布局**；运行期按 `archiveLayoutOf(settings.archiveDir)` 解析（D3 双路径）。
 */
function retentionSurfaceRowOf(definition) {
  const def = isObject(definition) ? definition : {}
  return Object.freeze({
    id: textOf(def.id),
    face: textOf(def.face) || textOf(def.id),
    kind: textOf(def.kind) || 'archive',
    paths: Object.freeze((Array.isArray(def.paths) ? def.paths : []).map(posixPathOf).filter(Boolean)),
    legacyPaths: Object.freeze((Array.isArray(def.legacyPaths) ? def.legacyPaths : []).map(posixPathOf).filter(Boolean)),
    engine: def.engine === 'line-purge' ? 'line-purge' : 'purge-now',
    retentionDaysKey: ARTIFACT_RETENTION_SETTING_KEY,
    minKeep: Number.isInteger(def.minKeep) ? def.minKeep : 0,
    newestProtect: Number.isInteger(def.newestProtect) ? def.newestProtect : 0,
    protect: Object.freeze([...new Set(Array.isArray(def.protect) ? def.protect.map(textOf).filter(Boolean) : [])]),
    audit: textOf(def.audit) || ARTIFACT_RETENTION_EVENT,
    executor: textOf(def.executor),
    note: textOf(def.note),
  })
}

/** A2/D2 登记表（19 面 → C7 起 **20 面**：新增回退点保留面 `revert`；覆盖授权文档 A2 行全部可增长面；会话面**不在表内**）。 */
export const RETENTION_SURFACES = Object.freeze([
  retentionSurfaceRowOf({
    id: 'tmp', face: 'tmp', kind: 'tmp', paths: ['_tmp', TMP_DIR], engine: 'purge-now',
    protect: ['keep', 'final-product', 'in-flight', 'scope-evidence', 'test-reference', 'current-batch', 'live-file', 'context-ref', 'dated-archive'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanTmpUnified',
    note: `迁移前 _tmp / 迁移后 ${TMP_DIR} 双路径；dist=最终产物例外；compress-fallback/归档 归专用日期面`,
  }),
  retentionSurfaceRowOf({
    id: 'archive', face: 'archive-extras', kind: 'archive', paths: [SUPERAGENT_ARCHIVE_DIR, `${ARTIFACT_RETENTION_DIRNAME}/audit`],
    engine: 'purge-now',
    protect: ['keep', 'in-flight', 'scope-evidence', 'test-reference', 'retention-index', 'active-archive-id'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanArchiveExtrasUnified',
    note: '账本/事件/证据按日归档 + 保留根 audit 历史清单：条目级 30 天；日期目录结构保留；保留索引主文件受保护',
  }),
  retentionSurfaceRowOf({
    id: 'assets', face: 'artifacts-assets', kind: 'archive', paths: [DEFAULT_ARCHIVE_ASSETS_DIR],
    legacyPaths: [`${LEGACY_ARCHIVE_DIR}/assets`], engine: 'purge-now',
    protect: ['keep', 'in-flight', 'active-archive-id', 'final-product'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanArtifactFaces + planArtifactRetention',
    note: 'A2 取消永久保留：运行期 layout.assetsDir 满 N 天条目级真删（mtime 严格早于 cutoff）；legacy 目录前缀（LEGACY_ARCHIVE_DIR）识别保留',
  }),
  retentionSurfaceRowOf({
    id: 'archive-docs', face: 'artifacts-archive-docs', kind: 'archive', paths: [DEFAULT_ARCHIVE_DIR],
    legacyPaths: [LEGACY_ARCHIVE_DIR], engine: 'purge-now',
    protect: ['keep', 'in-flight', 'active-archive-id'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanArtifactsArchiveDocs',
    note: '运行期 layout.docsDir；未终态票/链 id 与同 id 最新版保护',
  }),
  retentionSurfaceRowOf({
    id: 'old-versions', face: 'artifacts-old-versions', kind: 'archive', paths: [DEFAULT_OLD_VERSIONS_DIR],
    legacyPaths: [`${LEGACY_ARCHIVE_DIR}/归档`], engine: 'purge-now',
    protect: ['keep', 'active-archive-id'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanArtifactsOldVersions',
    note: '运行期 layout.oldVersionsDir；同 id 最新版保护（只删更旧副本）',
  }),
  retentionSurfaceRowOf({
    id: 'legacy-archive', face: 'artifacts-legacy-archive', kind: 'archive',
    paths: [`${ARTIFACTS_DIR}/legacy-archive`, `${SUPERAGENT_DIR}/archive`], engine: 'purge-now',
    protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanLegacyArchives',
    note: `T-358 禁用英文 ${SUPERAGENT_DIR}/archive（迁移前清理面）+ 迁移后 artifacts/legacy-archive；迁移后自然清空`,
  }),
  retentionSurfaceRowOf({
    id: 'artifacts-audit', face: 'retention-audit', kind: 'archive', paths: [`${ARTIFACTS_DIR}/audit`],
    engine: 'purge-now', protect: ['keep', 'retention-index'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanArtifactsAudit + scanArchiveExtrasUnified',
    note: '迁移清单/保留索引历史件 30 天；保留索引主文件受保护；现行 retention audit 由 archive-extras 面覆盖',
  }),
  retentionSurfaceRowOf({
    id: 'context', face: 'context', kind: 'derived', paths: [`${SUPERAGENT_DIR}/context`], engine: 'purge-now',
    protect: ['keep', 'context-ref', 'context-mapping', 'context-manifest'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanContextUnified',
    note: 'ctx 导出派生物 30 天；映射表非 archived 任务的 files/exports + _manifest.json 主清单保护（⛔ 改映射 schema）',
  }),
  retentionSurfaceRowOf({
    // C7（T-20261204-595）：id 由 `state-backups` 改为 `state-backups+cache` —— 保留面 id 新增 `revert`，
    // 而 `state-backups` 的 id 与**嵌套的** state-backups 面（被 `audit-log-cache` 面调度）重名 ⇒ 两行 id 冲突。
    // 这里只改 `id`；`face` 仍是 `audit-log-cache`（面板 facet 不变），扫描/清理行为逐字不变。
    id: 'state-backups+cache', face: 'audit-log-cache', kind: 'cache', paths: [`${SUPERAGENT_DIR}/state-backups`],
    engine: 'purge-now', minKeep: RETENTION_STATE_BACKUPS_KEEP, newestProtect: 1,
    protect: ['keep', 'state-backup-newest', 'state-backup-manifest'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanStateBackupsUnified',
    note: `30 天 + 最近 ${RETENTION_STATE_BACKUPS_KEEP} 份 + 最新 1 份保护；写侧滚动 STATE_BACKUP_KEEP 同改 5（双闸）`,
  }),
  retentionSurfaceRowOf({
    // C7（T-20261204-595）：**回退点保留面**（一环一回退点 · `.superagent/revert/`）。
    // 三重上限同时生效（缺一不可）：每链最近 `REVERT_KEEP_RINGS_PER_CHAIN`(10) 环 / 30 天 / 总容量 `revertCapacityMb`(默认 500MB)；
    // **blob 引用计数**：删一环不得删别环仍引用的 pre/post（引用归零才删）；**当前环 KEEP**；⛔ 删日期/容器目录（空目录保留）。
    id: 'revert', face: 'revert', kind: 'cache', paths: [REVERT_RETENTION_ROOT_REL],
    engine: 'purge-now', minKeep: REVERT_KEEP_RINGS_PER_CHAIN, newestProtect: 0,
    protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanRevertUnified',
    note: `回退点单元/内容寻址 blob：30 天 + 每链最近 ${REVERT_KEEP_RINGS_PER_CHAIN} 环 + 总容量 settings.${REVERT_CAPACITY_SETTING_KEY}（默认 500MB，超限最旧先删）+ blob 引用计数 + 当前环 KEEP；⛔ 无定时器；⛔ 删 units/blobs/retention 目录本身`,
  }),
  retentionSurfaceRowOf({
    id: 'registry-cache', face: 'audit-log-cache', kind: 'cache', paths: [`${SUPERAGENT_DIR}/registry-cache`],
    engine: 'purge-now', protect: ['keep', 'registry-ref'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanRegistryCacheUnified',
    note: '内容寻址缓存 30 天；被 state.lastAgentCleanup.registryRows/registryKept 的 $tableRef hash 指针引用文件保护',
  }),
  retentionSurfaceRowOf({
    id: 'reports', face: 'audit-log-cache', kind: 'cache', paths: [`${SUPERAGENT_DIR}/reports`],
    engine: 'purge-now', protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanReportsUnified',
    note: '历史日报残留 30 天（写点已下线）',
  }),
  retentionSurfaceRowOf({
    id: 'settings-backup', face: 'audit-log-cache', kind: 'cache', paths: [`${SUPERAGENT_DIR}/settings.json.bak-`],
    engine: 'purge-now', protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanAuditLogCacheUnified',
    note: '设置备份文件前缀面 30 天',
  }),
  retentionSurfaceRowOf({
    id: 'compress-fallback', face: 'compress-fallback', kind: 'tmp',
    paths: [`_tmp/compress-fallback/归档`, `${TMP_DIR}/compress-fallback/归档`],
    engine: 'purge-now', protect: ['keep'],
    audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanCompressFallbackArchive',
    note: 'compress-fallback/归档 按**日期目录名**判龄 30 天真删（主目录保留最近 20 由写侧负责；通用 tmp 面 ⛔ 删归档子目录）',
  }),
  retentionSurfaceRowOf({
    id: 'backup-manual', face: 'backup-manual', kind: 'archive', paths: [`${SUPERAGENT_DIR}/backup/manual`],
    engine: 'purge-now', protect: ['keep', 'in-flight'], audit: ARTIFACT_RETENTION_EVENT,
    executor: 'artifact-retention:scanBackupManualUnified',
    note: '迁移后目标面（30 天条目级真删）；迁移前为空 ⇒ 0 候选；⛔ 本单不扫/不删工作区根 backup/（迁移归 A4）',
  }),
  retentionSurfaceRowOf({
    id: 'memory-archive', face: 'memory-archive', kind: 'archive', paths: [`${SUPERAGENT_DIR}/memory/归档`],
    engine: 'purge-now', protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanMemoryPromptsArchives',
    note: 'memory 当前文件永久（KEEP）；归档子目录 30 天（授权 §三.4）',
  }),
  retentionSurfaceRowOf({
    id: 'prompts-archive', face: 'prompts-archive', kind: 'archive', paths: [`${SUPERAGENT_DIR}/prompts/归档`],
    engine: 'purge-now', protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanMemoryPromptsArchives',
    note: 'prompts 当前文件永久（KEEP）；归档子目录 30 天（授权 §三.4）',
  }),
  retentionSurfaceRowOf({
    id: 'trash-nonsession', face: 'trash-nonsession', kind: 'archive', paths: [SUPERAGENT_TRASH_DIR],
    engine: 'purge-now', protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:scanTrashNonSessionUnified',
    note: '回收站非会话插件产物（孤儿 items/meta、catalog-logs、purge-manifest）30 天；**会话条目排除**（会话归 DSH / session-cleanup）',
  }),
  retentionSurfaceRowOf({
    id: 'journal-lines', face: 'journal-lines', kind: 'live-ledger', paths: [`${SUPERAGENT_DIR}/journal.jsonl`],
    engine: 'line-purge', protect: ['keep'], audit: ARTIFACT_RETENTION_EVENT, executor: 'artifact-retention:executeJournalPurge',
    note: 'journal.jsonl 行级按 `at` 判龄 30 天；文件本体 KEEP；不可解析行保留',
  }),
  retentionSurfaceRowOf({
    id: 'events-lines', face: 'events-lines', kind: 'live-ledger', paths: [`${SUPERAGENT_DIR}/events.jsonl`],
    engine: 'line-purge', protect: ['keep'], audit: 'retention/purge', executor: 'ledger-archive:runEventsPurge',
    note: '**登记面**：events.jsonl 行级 30 天清理由 ledger-archive.runEventsPurge 执行（本单只登记，⛔ 不重写）',
  }),
])
/** 登记表 id 列表（测试/报告/面板 facet 引用）。 */
export const RETENTION_SURFACE_IDS = Object.freeze(RETENTION_SURFACES.map((row) => row.id))
/** C3 覆盖面（board/报告/测试统一引用；A2 起 = 登记表 id 全集，⛔ 不另写平行名单）。 */
export const ARTIFACT_RETENTION_FACES = Object.freeze([...RETENTION_SURFACE_IDS])
/** 统一删除面 face 名全集（候选 face 字段；由登记表派生）。 */
export const UNIFIED_RETENTION_FACES = Object.freeze([...new Set(RETENTION_SURFACES.map((row) => row.face))])

/**
 * **KEEP 清单**（⛔ 永不删除；代码常量单一来源，测试逐项锁定）。
 * `path` = 工作区相对 posix 路径；目录=前缀保护（其下全部保留），`except` = 前缀内**排除**的子前缀
 * （A2：memory/prompts 当前文件永久、`归档` 子目录纳入 30 天）。
 */
export const UNIFIED_RETENTION_KEEP = Object.freeze([
  Object.freeze({ path: `${SUPERAGENT_DIR}/state.json`, kind: 'file', reason: '账本活文件', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/settings.json`, kind: 'file', reason: '设置（运行配置）', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/公告.md`, kind: 'file', reason: '公告（用户可见）', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/notes.json`, kind: 'file', reason: '备注活文件', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/notices.json`, kind: 'file', reason: '通知活文件', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/context-tasks.json`, kind: 'file', reason: 'ctx 映射表活文件', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/events.jsonl`, kind: 'file', reason: '事件账本文件本体（行级清理归 ledger-archive）', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/journal.jsonl`, kind: 'file', reason: '操作日志文件本体（行级清理归本模块）', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/memory`, kind: 'dir', except: Object.freeze(['归档']), reason: '长期记忆当前档（归档子目录 30 天）', requiredBy: 'A2/D5' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/prompts`, kind: 'dir', except: Object.freeze(['归档']), reason: '提示词当前档（归档子目录 30 天）', requiredBy: 'A2/D5' }),
  Object.freeze({ path: POSIX_RETENTION_MANIFEST, kind: 'file', reason: '保留索引主文件（删除面/资产识别判定依据）', requiredBy: 'A2/D5' }),
])
/** KEEP 命中原因（'' ⇒ 不在 KEEP 清单；`except` 前缀命中 ⇒ 不保护）。 */
export function unifiedRetentionKeepReasonOf(relPath) {
  const path = posixPathOf(relPath)
  if (path === '') return ''
  for (const row of UNIFIED_RETENTION_KEEP) {
    if (Array.isArray(row.except)
      && row.except.some((segment) => samePathOrChild(path, posixPathOf(join(row.path, segment))))) continue
    if (samePathOrChild(path, row.path)) return `keep:${row.path}`
  }
  return ''
}
/** 最终产物例外命中原因（'' ⇒ 不是最终产物；A2/D5：`_tmp/dist` 从 KEEP 迁出，仍绝不删）。 */
export function finalProductExceptionReasonOf(relPath) {
  const path = posixPathOf(relPath)
  if (path === '') return ''
  for (const ref of FINAL_PRODUCT_EXCEPTION_PATHS) {
    if (samePathOrChild(path, ref)) return FINAL_PRODUCT_PROTECTED_REASON
  }
  return ''
}
/**
 * 插件自有 audit/logs/cache 运行时产物面（③f）。
 * A2 起保留 `.superagent/archive` 从本名单迁出（改由 `legacy-archive` 保留面登记，含迁移后目标路径）。
 */
export const UNIFIED_AUDIT_LOG_CACHE_PATHS = Object.freeze([
  Object.freeze({ path: `${SUPERAGENT_DIR}/state-backups`, kind: 'dir', label: 'state 备份缓存（30 天 + 最近 5 份保护）' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/registry-cache`, kind: 'dir', label: '注册表缓存（被 hash 指针引用文件保护）' }),
  Object.freeze({ path: `${SUPERAGENT_DIR}/reports`, kind: 'dir', label: '日报审计' }),
])
/** journal 日志（行级按 `at` 判龄；插件操作日志）。 */
export const UNIFIED_JOURNAL_LOG_PATH = `${SUPERAGENT_DIR}/journal.jsonl`
/**
 * C8b（T-20261205-605）：回退点保留面的统一 purge 保护原因（`unifiedFaceProtectedReasonOf` 命中 ⇒ 跳过/拒删）。
 * @see unifiedFaceProtectedReasonOf 的说明（本面保留判定唯一在 `revert-retention.js#planRevertRetentionOf`）
 */
export const REVERT_RETENTION_ROOT_PROTECTED_REASON = 'revert-retention-self-managed'
/** settings 备份文件前缀（`<SUPERAGENT_DIR>/settings.json.bak-*`；插件产生的配置备份缓存，满期真删）。 */
export const UNIFIED_SETTINGS_BACKUP_PREFIX = `${SUPERAGENT_DIR}/settings.json.bak-`
/** 规则名（purge manifest/事件可审计；A2 扩到全部保留面）。 */
export const UNIFIED_RETENTION_RULES = Object.freeze({
  tmp: 'unified-tmp-expired',
  archiveExtra: 'unified-archive-extra-expired',
  trashNonSession: 'unified-trash-nonsession-expired',
  auditLogCache: 'unified-audit-log-cache-expired',
  settingsBackup: 'unified-settings-backup-expired',
  journalLines: 'unified-journal-lines-expired',
  asset: 'asset-expired',
  archiveDoc: 'artifact-archive-doc-expired',
  oldVersion: 'artifact-old-version-expired',
  legacyArchive: 'artifact-legacy-archive-expired',
  retentionAudit: 'retention-audit-expired',
  context: 'context-export-expired',
  compressFallbackArchive: 'compress-fallback-archive-expired',
  backupManual: 'backup-manual-expired',
  memoryArchive: 'memory-archive-expired',
  promptsArchive: 'prompts-archive-expired',
  stateBackup: 'state-backup-expired',
  registryCache: 'registry-cache-expired',
  reports: 'reports-expired',
})
/** 运行期**活文件**（tmp 面额外保护：正在运行的测试锁文件等；双路径）。 */
export const UNIFIED_LIVE_TMP_PROTECTED_PATHS = Object.freeze(['_tmp/test-run-lock.json', `${TMP_DIR}/test-run-lock.json`])
/** tmp 面扫描根（迁移前 `_tmp` + 迁移后 `.superagent/tmp`；D3 双路径）。 */
export const RETENTION_TMP_SCAN_ROOTS = Object.freeze(['_tmp', TMP_DIR])
/** `_tmp` 统一扫描上限（有界；防里程碑 IO/内存失控）。 */
export const UNIFIED_TMP_SCAN_ENTRIES_MAX = 300000
/** 统一面单次候选上限（超出如实标 truncated，剩余下次里程碑继续）。 */
export const UNIFIED_PURGE_CANDIDATES_MAX = 50000
/** manifest 内逐条 sha256 明细上限（超出只记 path/bytes 并标 truncated）。 */
export const UNIFIED_MANIFEST_DIGESTS_MAX = 1000
/** 保护引用收集上限（在飞指针/contextRefs/registry 指针/活跃存档 id；有界防失控）。 */
export const RETENTION_PROTECTED_REFS_MAX = 500


const isObjectOfUnified = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const unifiedTextOf = (value) => (typeof value === 'string' ? value.trim() : '')

/** tmp 双路径根判定（`_tmp` 迁移前 / `.superagent/tmp` 迁移后）；'' = 不在 tmp 面。 */
export function tmpRootOfPath(relPath) {
  const path = posixPathOf(relPath)
  if (path === '') return ''
  for (const root of RETENTION_TMP_SCAN_ROOTS) {
    const prefix = posixPathOf(root)
    if (prefix !== '' && (path === prefix || path.startsWith(`${prefix}/`))) return prefix
  }
  return ''
}

/**
 * `_tmp` 引用保护索引（性能：逐文件判保护时只比较「同首段目录」的引用项；`_tmp` 有 8 万+ 文件、
 * 测试引用清单 269+ 条，逐条全量比较会拖到 40s+）。惰性缓存到 protection 对象（不可变注入对象则每次重建）。
 * A2/D3：双路径 `_tmp/**` ∪ `.superagent/tmp/**`（桶键 = 根后首段目录）。
 */
function tmpProtectionIndexOf(opts) {
  if (opts.__tmpIndex !== undefined) return opts.__tmpIndex
  const buckets = new Map()
  const add = (list, kind) => {
    for (const item of Array.isArray(list) ? list : []) {
      const value = posixPathOf(item)
      const root = value === '' ? '' : tmpRootOfPath(value)
      if (root === '') continue
      const rest = value.slice(root.length).replace(/^\//, '')
      const segment = rest.split('/')[0] ?? ''
      if (segment === '') continue
      let bucket = buckets.get(segment)
      if (bucket === undefined) {
        bucket = { protectedPaths: [], inFlightArtifactPaths: [], testReferenced: [], evidencePaths: [], contextRefPaths: [] }
        buckets.set(segment, bucket)
      }
      bucket[kind].push(value)
    }
  }
  add(opts.protectedPaths, 'protectedPaths')
  add(opts.inFlightArtifactPaths, 'inFlightArtifactPaths')
  add(opts.testReferenced, 'testReferenced')
  add(opts.evidencePaths, 'evidencePaths')
  add(opts.contextRefPaths, 'contextRefPaths')
  const index = { buckets }
  try {
    Object.defineProperty(opts, '__tmpIndex', { value: index, enumerable: false, configurable: true })
  } catch {
    /* frozen/密封注入对象 ⇒ 不缓存（行为不变，仅慢） */
  }
  return index
}

/**
 * tmp 统一面保护判定（KEEP/最终产物/引用/当前批/测试/活文件/contextRefs/日期归档面；⛔ 不再用 H1 evidence 白名单/黑名单）。
 * 返回 `protected-container:<reason>` 表示「候选目录本身可保留、但内部有受保护文件 ⇒ 可下钻删除其它超期项」。
 */
export function unifiedTmpProtectedReasonOf(relPath, options = {}) {
  const path = posixPathOf(relPath)
  const root = tmpRootOfPath(path)
  if (root === '') return 'outside-artifact-faces'
  const keep = unifiedRetentionKeepReasonOf(path)
  if (keep !== '') return keep
  // A2/D5：最终产物例外（_tmp/dist 等）从 KEEP 迁出，仍绝不删（⛔ 不折叠删除）。
  const finalProduct = finalProductExceptionReasonOf(path)
  if (finalProduct !== '') return finalProduct
  // A2/D11：compress-fallback/归档 由专用日期目录面按日期名判龄（归档件 mtime=原快照时间 ⇒ 通用面会立即删）。
  if (samePathOrChild(path, `${root}/compress-fallback/归档`)) return DATED_ARCHIVE_FACE_HANDLED_REASON
  const opts = isObjectOfUnified(options) ? options : {}
  // candidate 在保护项之下/相等 ⇒ 整项保护；保护项在 candidate 之下 ⇒ 容器保护（可下钻删其它到期项）。
  const verdictOf = (candidate, item, reason) => {
    if (samePathOrChild(candidate, item)) return reason
    if (samePathOrChild(item, candidate)) return `protected-container:${reason}`
    return ''
  }
  const rest = path.slice(root.length).replace(/^\//, '')
  const segment = rest.split('/')[0] ?? ''
  const bucket = segment === '' ? undefined : tmpProtectionIndexOf(opts).buckets.get(segment)
  if (bucket !== undefined) {
    for (const item of bucket.protectedPaths) {
      const verdict = verdictOf(path, item, 'protected-path')
      if (verdict !== '') return verdict
    }
    for (const item of bucket.inFlightArtifactPaths) {
      const verdict = verdictOf(path, item, IN_FLIGHT_ARTIFACT_PROTECTED_REASON)
      if (verdict !== '') return verdict
    }
    for (const item of bucket.testReferenced) {
      const verdict = verdictOf(path, item, 'test-referenced-evidence')
      if (verdict !== '') return verdict
    }
    for (const item of bucket.evidencePaths) {
      const verdict = verdictOf(path, item, 'scope-or-followup-evidence')
      if (verdict !== '') return verdict
    }
    for (const item of bucket.contextRefPaths) {
      const verdict = verdictOf(path, item, CONTEXT_ACTIVE_REF_PROTECTED_REASON)
      if (verdict !== '') return verdict
    }
  }
  for (const dir of Array.isArray(opts.currentBatchDirs) ? opts.currentBatchDirs : []) {
    const ref = posixPathOf(dir)
    if (ref !== '' && samePathOrChild(path, ref)) return 'current-batch'
  }
  for (const item of UNIFIED_LIVE_TMP_PROTECTED_PATHS) {
    if (samePathOrChild(path, item)) return 'live-runtime-file'
  }
  return ''
}

/**
 * 归档/回收站/audit/artifacts/context 等**非 tmp** 保留面保护判定
 * （KEEP + 最终产物 + 保留索引 + 引用 + context 映射 + registry hash + state-backup 最新份 + 活跃存档 id；
 * ⛔ 不套 `.superagent` 活文件整树保护——这些是产物面）。
 * A2 起**移除** assets 归档件「永久保护」分支（取消永久保留）；`isRetainedAssetRetentionItemOf` 仍保留识别能力。
 */
export function unifiedFaceProtectedReasonOf(relPath, options = {}) {
  const path = posixPathOf(relPath)
  if (path === '') return 'empty-path'
  // C8b（T-20261205-605）：**回退点保留面由自身保留判据决定去留**（`.superagent/revert/**`）。
  // 本面候选只可能来自 `scanRevertRetentionUnified`（已按 `revert-retention.js#planRevertRetentionOf` 判完：
  // 三重上限 + 当前环 KEEP + blob 引用计数），⛔ 通用规则（活文件 KEEP / 在飞产物指针 / 活跃存档 id…）与它**不是同一张表**，
  // 不得在计划阶段再判第二次（实测：本面候选只剩 1/11，且执行期 `protected-at-exec` 把剩下的拒掉）。
  // ⚠ 执行期的二次保护（本函数）同样跳过本面：回退面的删除由 `revert-retention.js#runRevertRetention` 负责。
  if (samePathOrChild(path, REVERT_RETENTION_ROOT_REL)) return ''
  const keep = unifiedRetentionKeepReasonOf(path)
  if (keep !== '') return keep
  const finalProduct = finalProductExceptionReasonOf(path)
  if (finalProduct !== '') return finalProduct
  // 保留索引主文件 = 删除面/资产识别判定依据 ⇒ ⛔ 不删。
  if (POSIX_RETENTION_MANIFEST !== '' && path === POSIX_RETENTION_MANIFEST) return RETAINED_ASSET_INDEX_PROTECTED_REASON
  // context 导出主清单（`context/_manifest.json`）⇒ ⛔ 不删。
  if (path === `${SUPERAGENT_DIR}/context/_manifest.json`) return CONTEXT_MANIFEST_PROTECTED_REASON
  // state-backups manifest ⇒ 与备份夹同生共死（恢复点定位依据）。
  if (path === `${SUPERAGENT_DIR}/state-backups/manifest.json`) return STATE_BACKUP_MANIFEST_PROTECTED_REASON
  const opts = isObjectOfUnified(options) ? options : {}
  const both = (candidate, item) => samePathOrChild(candidate, item) || samePathOrChild(item, candidate)
  const referenceLists = [
    [opts.protectedPaths, 'protected-path'],
    [opts.inFlightArtifactPaths, IN_FLIGHT_ARTIFACT_PROTECTED_REASON],
    [opts.testReferenced, 'test-referenced-evidence'],
    [opts.evidencePaths, 'scope-or-followup-evidence'],
    [opts.contextRefPaths, CONTEXT_ACTIVE_REF_PROTECTED_REASON],
    [opts.contextMappingPaths, CONTEXT_ACTIVE_REF_PROTECTED_REASON],
    [opts.registryRefPaths, REGISTRY_REF_PROTECTED_REASON],
    [opts.stateBackupNewestPaths, STATE_BACKUP_NEWEST_PROTECTED_REASON],
  ]
  for (const [list, reason] of referenceLists) {
    for (const ref of Array.isArray(list) ? list : []) {
      const item = posixPathOf(ref)
      if (item !== '' && both(path, item)) return reason
    }
  }
  // 在飞（未终态）票/链对应存档 id：`<id>.md` 文件 / `<id>/` 资产目录 ⇒ ⛔ 不删。
  const base = path.split('/').pop() ?? ''
  if (base !== '') {
    for (const ref of Array.isArray(opts.activeArchiveFiles) ? opts.activeArchiveFiles : []) {
      if (base === posixPathOf(ref)) return ACTIVE_ARCHIVE_ID_PROTECTED_REASON
    }
    for (const ref of Array.isArray(opts.activeEntityIds) ? opts.activeEntityIds : []) {
      if (base === posixPathOf(ref)) return ACTIVE_ARCHIVE_ID_PROTECTED_REASON
    }
  }
  return ''
}

// 早期版本 R7-B2：时间/日期 helper 单源（time.js）；路径包含/相对化单源（path-containment.js）。
// 保留本地名字仅为最小 diff；语义由单源实现逐字承接（M-03 / R2-19）。
const nowOf = nowDateOf

/** 绝对/工作区外路径判定（保护优先：说不清就保护；posixPathOf 单源）。 */
function isAbsoluteLike(value) {
  const text = posixPathOf(value)
  if (text === '') return false
  if (text.startsWith('/') || text.startsWith('~/') || /^[A-Za-z]:\//.test(text)) return true
  return false
}

/**
 * 早期版本 R9/H2 [R4-07]：archiveDir 归一单源（缺省/非法 ⇒ DEFAULT_ARCHIVE_DIR）。
 * - 运行期由**调用方**传入 settings.archiveDir 归一后的值（index.js 里程碑管道用 archive-store.archiveSettingsOf）；
 * - 本模块 ⛔ 不再内联第二份目录名/归一副本；消费点（assets 扫描 + 路径保护判定）统一读本函数结果。
 * @param {unknown} value
 * @returns {string}
 */
function archiveDirNameOf(value) {
  return archiveSettingsOf({ archiveDir: value }).archiveDir
}

// ---------------------------------------------------------------------------
// C1：天数解析（纯）
// ---------------------------------------------------------------------------

/**
 * 解析 artifactRetentionDays：整数且 7–365 ⇒ ok；否则 fail-closed（返回原因，⛔ 不静默回退成可删值）。
 * @param {unknown} value
 * @returns {{ok:true, days:number}|{ok:false, code:string, reason:string, days:number}}
 */
export function parseArtifactRetentionDays(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return { ok: false, code: 'artifact-retention/invalid-days', reason: 'artifactRetentionDays 必须是整数', days: ARTIFACT_RETENTION_DEFAULT_DAYS }
  }
  if (value < ARTIFACT_RETENTION_MIN_DAYS || value > ARTIFACT_RETENTION_MAX_DAYS) {
    return {
      ok: false,
      code: 'artifact-retention/invalid-days',
      reason: `artifactRetentionDays 必须在 ${ARTIFACT_RETENTION_MIN_DAYS}–${ARTIFACT_RETENTION_MAX_DAYS} 之间（当前 ${value}）`,
      days: ARTIFACT_RETENTION_DEFAULT_DAYS,
    }
  }
  return { ok: true, days: value }
}

/**
 * 从 workspace 设置解析生效天数（缺失/非法 ⇒ 返回 invalid=true + 默认天数；调用方**删除路径**必须
 * 用 `ok` 判定，⛔ 非法值绝不执行永久删除）。
 * @param {object|undefined} settings
 * @param {string[]} [ignored] loadSettings 的 ignored 键
 */
export function resolveArtifactRetentionDays(settings, ignored = []) {
  const raw = isObject(settings) ? settings[ARTIFACT_RETENTION_SETTING_KEY] : undefined
  const parsed = raw === undefined
    ? { ok: true, days: ARTIFACT_RETENTION_DEFAULT_DAYS, source: 'default' }
    : { ...parseArtifactRetentionDays(raw), source: 'settings' }
  const ignoredKeys = Array.isArray(ignored) ? ignored : []
  const invalid = parsed.ok !== true || ignoredKeys.includes(ARTIFACT_RETENTION_SETTING_KEY)
  return {
    ok: parsed.ok !== true ? false : true,
    days: parsed.days,
    source: parsed.source ?? 'default',
    invalid,
    ...(parsed.ok === true ? {} : { reason: parsed.reason, code: parsed.code }),
  }
}

// ---------------------------------------------------------------------------
// C2：保护规则（当前批 / 活动行·在飞票链由调用方注入 protectedSessionIds；_tmp 黑名单 / dsh-* / 测试引用）
// ---------------------------------------------------------------------------

/** posix 常量（保护判定用）。 */
const POSIX_LEDGER_ARCHIVE = posixPathOf(LEDGER_ARCHIVE_DIRNAME)
const POSIX_TRASH = posixPathOf(ARTIFACT_TRASH_DIRNAME)
const POSIX_RETENTION = posixPathOf(ARTIFACT_RETENTION_DIRNAME)

// ---------------------------------------------------------------------------
// 早期环 D1 → A2：assets 归档件/索引项**识别**（单源；A2 起不再永久保留）
// ---------------------------------------------------------------------------

/** assets 归档面在保留索引中的 `face` 标记（历史保留索引项仍带该字段；A2 只作识别/审计）。 */
export const ARTIFACT_ASSETS_FACE = 'assets'
/** assets 归档件保护原因（A2 起**不再使用**；保留导出名做兼容/审计标注）。 */
export const RETAINED_ASSET_ARCHIVE_PROTECTED_REASON = 'retained-asset-archive'
/** 保留索引 manifest 自身保护原因（删除面/资产识别判定依据 ⛔ 不删）。 */
export const RETAINED_ASSET_INDEX_PROTECTED_REASON = 'retained-asset-index'

/**
 * 保留索引项是否属于 **assets 归档件**（识别/审计用；A2 起**不再**作为永久保护/跳过删除依据）。
 * 判据（任一）：`face === "assets"`；或 `movedFrom` 位于 assets 面之下——
 * **当前布局** = `archiveLayoutOf(archiveDir).assetsDir`（默认 `<ARTIFACTS_DIR>/assets`；旧/自定义 `<archiveDir>/assets`），
 * **legacy 前缀** = `fw-supreagent/assets`（A1/D7：迁移后旧保留索引 `movedFrom` 仍须判 assets，回归不破）。
 * 无来源信息的旧索引项**不**按 assets 处理（保守：按普通归档条目老化删除，不扩大保留面）。
 * @param {unknown} item 保留索引 manifest item
 * @param {unknown} [archiveDir] settings.archiveDir 归一值（缺省 DEFAULT_ARCHIVE_DIR）
 * @returns {boolean}
 */
export function isRetainedAssetRetentionItemOf(item, archiveDir) {
  const row = isObjectOfUnified(item) ? item : {}
  if (unifiedTextOf(row.face) === ARTIFACT_ASSETS_FACE) return true
  const movedFrom = posixPathOf(unifiedTextOf(row.movedFrom))
  if (movedFrom === '') return false
  // A1/D7：当前布局 assetsDir + legacy 默认目录 assets 前缀（二者任一命中 ⇒ 判定为 assets 归档件）。
  const layout = archiveLayoutOf(archiveDirNameOf(archiveDir))
  const prefixes = [posixPathOf(layout.assetsDir), posixPathOf(join(LEGACY_ARCHIVE_DIR, 'assets'))]
  return prefixes.some((prefix) => prefix !== '' && samePathOrChild(movedFrom, prefix))
}

/**
 * 从保留索引 manifest doc 收集 assets 归档件路径（限保留根内；posix、去重、排序）。
 * A2 起仅作识别/审计明细（⛔ 不再用于「统一面排除永久删除」）。
 * @param {unknown} manifestDoc `readRetentionManifest().doc`（或同形状 `{items:[]}`）
 * @param {unknown} [archiveDir]
 * @returns {string[]}
 */
export function retainedAssetArchivePathsOf(manifestDoc, archiveDir) {
  const items = isObjectOfUnified(manifestDoc) && Array.isArray(manifestDoc.items) ? manifestDoc.items : []
  const out = []
  for (const item of items) {
    if (!isRetainedAssetRetentionItemOf(item, archiveDir)) continue
    const path = posixPathOf(unifiedTextOf(item.path))
    if (path === '' || !samePathOrChild(path, POSIX_RETENTION)) continue
    if (!out.includes(path)) out.push(path)
  }
  return out.sort()
}

/**
 * tmp 产物指针 token 提取（posix 归一；去掉尾部标点；只接受工作区相对 tmp 双路径前缀）。
 * A2/D3：`_tmp/...`（迁移前）∪ `.superagent/tmp/...`（迁移后）。
 */
function tmpArtifactTokensOf(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return []
  const out = []
  for (const token of raw.match(/(?:_tmp|\.superagent[\\/]tmp)[/\\][A-Za-z0-9._\-/\\]*/g) ?? []) {
    const normalized = posixPathOf(token).replace(/[.,;:)\]}'"`]+$/, '')
    if (tmpRootOfPath(normalized) === '' || normalized === '_tmp/' || normalized === `${TMP_DIR}/`) continue
    if (normalized.includes('..')) continue
    if (!out.includes(normalized)) out.push(normalized)
  }
  return out
}

/** 单行递归提取 `_tmp` 指针（有界深度/条目；只扫字符串值）。 */
function collectTmpTokensOf(value, out, state = { depth: 0, items: 0 }, depthLimit = 4) {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    if (state.items >= IN_FLIGHT_ARTIFACT_PATHS_MAX * 5) return
    state.items += 1
    for (const token of tmpArtifactTokensOf(value)) {
      if (out.length < IN_FLIGHT_ARTIFACT_PATHS_MAX && !out.includes(token)) out.push(token)
    }
    return
  }
  if (state.depth >= depthLimit) return
  if (Array.isArray(value)) {
    for (const item of value) {
      collectTmpTokensOf(item, out, { depth: state.depth + 1, items: state.items }, depthLimit)
      if (state.items >= IN_FLIGHT_ARTIFACT_PATHS_MAX * 5 || out.length >= IN_FLIGHT_ARTIFACT_PATHS_MAX) return
    }
    return
  }
  if (!isObject(value)) return
  for (const item of Object.values(value)) {
    collectTmpTokensOf(item, out, { depth: state.depth + 1, items: state.items }, depthLimit)
    if (state.items >= IN_FLIGHT_ARTIFACT_PATHS_MAX * 5 || out.length >= IN_FLIGHT_ARTIFACT_PATHS_MAX) return
  }
}

/**
 * 早期版本 R4：收集**非终态票/链**引用的 `_tmp` 产物指针（纯函数、永不抛）。
 *
 * 口径：
 *  - 只扫**非终态**（active）票/链：终态票/链的产物由保留期机制正常老化，无需保护；
 *  - 只从稳定字段提取（票=`evidence`/`result`/`artifacts`/`outputPointer`/`pointer`/`deliverables`；
 * 链=`outputPointer`/`artifacts`/`tasks`），递归有界（深度 4 / 条目 5×上限）；
 *  - 命中 `_tmp/<...>` 工作区相对 token ⇒ 保护清单（false-positive 仅多保护，不会误删）；
 *  - 上限 `IN_FLIGHT_ARTIFACT_PATHS_MAX`（超出截断，保护优先）。
 *
 * @param {object} state
 * @returns {string[]} posix 工作区相对路径（去重排序；无 ⇒ []）
 */
export function collectInFlightArtifactPathsOf(state) {
  const out = []
  try {
    const tickets = isObject(state?.tickets) ? state.tickets : {}
    const chains = isObject(state?.chains) ? state.chains : {}
    const ticketFields = ['id', 'evidence', 'result', 'artifacts', 'outputPointer', 'pointer', 'deliverables', 'files']
    const chainFields = ['id', 'outputPointer', 'artifacts', 'pointer', 'deliverables', 'tasks', 'followups']
    for (const ticket of Object.values(tickets)) {
      if (!isObject(ticket)) continue
      if (isTerminalStatus(fromTicketStatus(ticket.status))) continue
      for (const field of ticketFields) collectTmpTokensOf(ticket[field], out)
      if (out.length >= IN_FLIGHT_ARTIFACT_PATHS_MAX) break
    }
    if (out.length < IN_FLIGHT_ARTIFACT_PATHS_MAX) {
      for (const chain of Object.values(chains)) {
        if (!isObject(chain)) continue
        if (isTerminalStatus(fromChainStatus(chain))) continue
        for (const field of chainFields) collectTmpTokensOf(chain[field], out)
        if (out.length >= IN_FLIGHT_ARTIFACT_PATHS_MAX) break
      }
    }
  } catch {
    /* fail-soft：收集失败 ⇒ 无额外保护（既有保护规则不回归） */
  }
  return out.slice(0, IN_FLIGHT_ARTIFACT_PATHS_MAX).sort()
}

/**
 * 早期环 W [Q15]：收集**引用保护**的 evidence 指针（未归档 scope items / followups），
 * 这些文件/目录满 30 天也 ⛔ 不删（任务卡 ② 引用保护 + ⑤ 删证据文件前查引用）。
 *
 * 覆盖：
 *  - `state.scopes[]`（`archived!==true`）items 的 `evidence`（字符串 / `{path}` / 数组）与 `note` 中的 `_tmp/…` token；
 *  - `state.followups[]` 的 `evidence` / `pointer` / `note` 中的 `_tmp/…` token（任何状态：指针仍被引用即保护）。
 * 只认工作区相对 `_tmp/...` token（与在飞产物保护同口径）；纯函数、永不抛、有界。
 * @param {object} state
 * @returns {string[]} posix 工作区相对路径（去重排序）
 */
export function collectEvidenceProtectionPathsOf(state) {
  const out = []
  try {
    const scopes = Array.isArray(state?.scopes) ? state.scopes : []
    for (const scope of scopes) {
      if (!isObject(scope) || scope.archived === true) continue
      for (const item of Array.isArray(scope.items) ? scope.items : []) {
        if (!isObject(item)) continue
        for (const field of ['evidence', 'note', 'deliverable', 'sourcePath']) collectTmpTokensOf(item[field], out)
        if (out.length >= IN_FLIGHT_ARTIFACT_PATHS_MAX) break
      }
      if (out.length >= IN_FLIGHT_ARTIFACT_PATHS_MAX) break
    }
    if (out.length < IN_FLIGHT_ARTIFACT_PATHS_MAX) {
      for (const row of Array.isArray(state?.followups) ? state.followups : []) {
        if (!isObject(row)) continue
        for (const field of ['evidence', 'pointer', 'note', 'lastReason', 'content']) collectTmpTokensOf(row[field], out)
        if (out.length >= IN_FLIGHT_ARTIFACT_PATHS_MAX) break
      }
    }
  } catch {
    /* fail-soft：收集失败 ⇒ 无额外保护（既有保护规则不回归） */
  }
  return out.slice(0, IN_FLIGHT_ARTIFACT_PATHS_MAX).sort()
}

// ---------------------------------------------------------------------------
// A2/D7：保护项扩展（活跃 contextRefs / context 映射 / registry hash / state-backup 最新份 / 活跃存档 id）
// ---------------------------------------------------------------------------

/** 工作区相对路径 token 提取（contextRefs 等指针文本；接受 `.superagent/...`、`_tmp/...` 等可见前缀）。 */
const PROTECTABLE_PATH_TOKEN_RE = /(?:\.superagent|_tmp|context|docs|plugin|口径|sources|analysis)[/\\][^\s'"`<>|,;]+/gu
function workspaceRelativePathTokensOf(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw.trim() === '') return []
  const out = []
  for (const token of raw.match(PROTECTABLE_PATH_TOKEN_RE) ?? []) {
    const normalized = posixPathOf(token).replace(/[.,;:)\]}'"`]+$/, '')
    if (normalized === '') continue
    if (isAbsoluteLike(normalized)) continue
    if (normalized.includes('..')) continue
    if (!out.includes(normalized)) out.push(normalized)
  }
  return out
}

/** 递归提取工作区相对指针 token（有界深度/条目；只扫字符串值）。 */
function collectPathTokensOf(value, out, state = { depth: 0, items: 0 }, depthLimit = 3) {
  if (value === null || value === undefined) return
  if (typeof value === 'string') {
    if (state.items >= RETENTION_PROTECTED_REFS_MAX * 5) return
    state.items += 1
    for (const token of workspaceRelativePathTokensOf(value)) {
      if (out.length < RETENTION_PROTECTED_REFS_MAX && !out.includes(token)) out.push(token)
    }
    return
  }
  if (state.depth >= depthLimit) return
  if (Array.isArray(value)) {
    for (const item of value) {
      collectPathTokensOf(item, out, { depth: state.depth + 1, items: state.items }, depthLimit)
      if (state.items >= RETENTION_PROTECTED_REFS_MAX * 5 || out.length >= RETENTION_PROTECTED_REFS_MAX) return
    }
    return
  }
  if (!isObject(value)) return
  for (const item of Object.values(value)) {
    collectPathTokensOf(item, out, { depth: state.depth + 1, items: state.items }, depthLimit)
    if (state.items >= RETENTION_PROTECTED_REFS_MAX * 5 || out.length >= RETENTION_PROTECTED_REFS_MAX) return
  }
}

/**
 * A2/D7：在飞（未终态）票/链的**存档 id**（archive-docs 的 `<id>.md` / assets 的 `<id>/` 保护）。
 * @param {object} state
 * @returns {{entityIds:string[], files:string[]}} 原始 id 与 `<id>.md` 文件名（去重排序、有界）
 */
export function collectActiveArchiveProtectionOf(state) {
  const entityIds = new Set()
  try {
    const tickets = isObject(state?.tickets) ? state.tickets : {}
    for (const [key, ticket] of Object.entries(tickets)) {
      if (!isObject(ticket)) continue
      if (isTerminalStatus(fromTicketStatus(ticket.status))) continue
      const id = textOf(ticket.id) || key
      if (id !== '') entityIds.add(id)
      if (entityIds.size >= RETENTION_PROTECTED_REFS_MAX) break
    }
    if (entityIds.size < RETENTION_PROTECTED_REFS_MAX) {
      const chains = isObject(state?.chains) ? state.chains : {}
      for (const [key, chain] of Object.entries(chains)) {
        if (!isObject(chain)) continue
        if (isTerminalStatus(fromChainStatus(chain))) continue
        const id = textOf(chain.id) || key
        if (id !== '') entityIds.add(id)
        if (entityIds.size >= RETENTION_PROTECTED_REFS_MAX) break
      }
    }
  } catch {
    /* fail-soft：收集失败 ⇒ 无额外保护（既有保护规则不回归） */
  }
  const ids = [...entityIds].sort()
  return { entityIds: ids, files: ids.map((id) => `${id}.md`) }
}

/**
 * A2/D7：**contextRefs 活跃引用**保护（未终态票/链 + 未归档 scope items 的 contextRefs 指向文件）。
 * 覆盖 `.superagent/context/**` 等派生物面：被活跃任务引用的 ctx 导出 ⛔ 不删。
 * @param {object} state
 * @returns {string[]} 工作区相对 posix 路径（去重排序、有界）
 */
export function collectContextRefProtectionPathsOf(state) {
  const out = []
  try {
    const collect = (value) => {
      if (out.length >= RETENTION_PROTECTED_REFS_MAX) return
      collectPathTokensOf(value, out)
    }
    for (const ticket of Object.values(isObject(state?.tickets) ? state.tickets : {})) {
      if (!isObject(ticket) || isTerminalStatus(fromTicketStatus(ticket.status))) continue
      collect(ticket.contextRefs)
      if (out.length >= RETENTION_PROTECTED_REFS_MAX) break
    }
    if (out.length < RETENTION_PROTECTED_REFS_MAX) {
      for (const chain of Object.values(isObject(state?.chains) ? state.chains : {})) {
        if (!isObject(chain) || isTerminalStatus(fromChainStatus(chain))) continue
        collect(chain.contextRefs)
        if (out.length >= RETENTION_PROTECTED_REFS_MAX) break
      }
    }
    if (out.length < RETENTION_PROTECTED_REFS_MAX) {
      for (const scope of Array.isArray(state?.scopes) ? state.scopes : []) {
        if (!isObject(scope) || scope.archived === true) continue
        for (const item of Array.isArray(scope.items) ? scope.items : []) {
          if (!isObject(item)) continue
          collect(item.contextRefs)
          if (out.length >= RETENTION_PROTECTED_REFS_MAX) break
        }
        if (out.length >= RETENTION_PROTECTED_REFS_MAX) break
      }
    }
  } catch {
    /* fail-soft：收集失败 ⇒ 无额外保护（既有保护规则不回归） */
  }
  return out.slice(0, RETENTION_PROTECTED_REFS_MAX).sort()
}

/**
 * A2/D7：registry-cache 被 **state hash 指针引用**的文件保护（`lastAgentCleanup.registryRows/registryKept`
 * 的 `$tableRef`；以及读视图 fail-soft 的 `*Ref` 标记）。⛔ 删了会让看板在册/待命读数降级。
 * @param {object|null} state **原始磁盘 state**（hydration 前；读视图会展开全表丢失指针）
 * @returns {string[]} `.superagent/registry-cache/<hash>.json` 列表（去重排序）
 */
export function collectRegistryRefPathsOf(state) {
  const out = []
  try {
    const cleanup = isObject(state?.lastAgentCleanup) ? state.lastAgentCleanup : {}
    const pushHash = (hash) => {
      const key = textOf(hash)
      if (!/^[0-9a-f]{16}$/.test(key)) return
      const rel = `${SUPERAGENT_DIR}/registry-cache/${key}.json`
      if (!out.includes(rel)) out.push(rel)
    }
    for (const key of ['registryRows', 'registryKept', 'staleManagersSkipped']) {
      const ref = cleanup[key]
      if (isObject(ref) && typeof ref.$tableRef === 'string') pushHash(ref.$tableRef)
      const metaRef = cleanup[`${key}Ref`]
      if (isObject(metaRef) && typeof metaRef.$tableRef === 'string') pushHash(metaRef.$tableRef)
    }
    for (const value of Object.values(cleanup)) {
      if (isObject(value) && typeof value.$tableRef === 'string') pushHash(value.$tableRef)
    }
  } catch {
    /* fail-soft */
  }
  return out.sort()
}

/**
 * 读取**原始磁盘 state**（hydration 前）用于引用保护收集。
 * 说明：`deps.readState` 返回的是 hydration 视图（registry 全表已展开、`$tableRef` 指针消失），
 * 若只用读视图会漏掉「哪些 registry-cache 文件仍被引用」；故本模块直读 `.superagent/state.json`
 * （只读、失败 fail-soft ⇒ 无额外保护；里程碑频率 ≤ 数次/批，可接受）。
 * @param {string} workspace
 * @returns {Promise<object|null>}
 */
async function readRawStateForProtectionOf(workspace) {
  const ws = textOf(workspace)
  if (ws === '') return null
  try {
    const parsed = JSON.parse(await readFile(join(ws, SUPERAGENT_DIR, 'state.json'), 'utf8'))
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * A2/D7：context 映射表（`context-tasks.json`）中 **status 非 archived** 任务的 `files`/`exports`
 * 指针文件保护（含未归档 scope 的树归属；scope.archived=true 视为已归档）。⛔ 改映射 schema/格式。
 * @param {string} workspace
 * @returns {Promise<string[]>} 工作区相对 posix 路径（去重排序、有界）
 */
export async function collectContextMappingProtectionPathsOf(workspace) {
  const ws = textOf(workspace)
  if (ws === '') return []
  let mapping
  try {
    mapping = JSON.parse(await readFile(join(ws, SUPERAGENT_DIR, 'context-tasks.json'), 'utf8'))
  } catch {
    return []
  }
  if (!isObject(mapping)) return []
  const out = []
  const pushFiles = (row) => {
    if (!isObject(row)) return
    for (const field of ['files', 'exports']) {
      for (const file of Array.isArray(row[field]) ? row[field] : []) {
        const path = posixPathOf(textOf(isObject(file) ? file.path : file))
        if (path === '' || isAbsoluteLike(path) || path.includes('..')) continue
        if (!out.includes(path)) out.push(path)
        if (out.length >= RETENTION_PROTECTED_REFS_MAX) return
      }
    }
  }
  try {
    const scopes = isObject(mapping.scopes) ? mapping.scopes : {}
    for (const scope of Object.values(scopes)) {
      if (!isObject(scope) || scope.archived === true) continue
      for (const task of Object.values(isObject(scope.tasks) ? scope.tasks : {})) {
        if (!isObject(task) || textOf(task.status) === 'archived') continue
        pushFiles(task)
        if (out.length >= RETENTION_PROTECTED_REFS_MAX) break
      }
      if (out.length >= RETENTION_PROTECTED_REFS_MAX) break
    }
    if (out.length < RETENTION_PROTECTED_REFS_MAX) {
      for (const task of Object.values(isObject(mapping.tasks) ? mapping.tasks : {})) {
        if (!isObject(task) || textOf(task.status) === 'archived') continue
        pushFiles(task)
        if (out.length >= RETENTION_PROTECTED_REFS_MAX) break
      }
    }
  } catch {
    /* fail-soft */
  }
  return out.slice(0, RETENTION_PROTECTED_REFS_MAX).sort()
}

/**
 * A2/D8：state-backups 最近 `RETENTION_STATE_BACKUPS_KEEP` 份（含最新 1 份）保护路径。
 * 按文件名 UTC 时间戳排序（与 storage.pruneStateBackups 同口径），双闸防御历史残留/并发。
 * @param {string} workspace
 * @returns {Promise<string[]>}
 */
export async function collectStateBackupNewestPathsOf(workspace) {
  const ws = textOf(workspace)
  if (ws === '') return []
  try {
    const names = (await readdir(join(ws, SUPERAGENT_DIR, 'state-backups')))
      .filter((name) => /^state-.+\.json$/.test(name))
      .sort()
      .reverse()
      .slice(0, RETENTION_STATE_BACKUPS_KEEP)
    return names.map((name) => `${SUPERAGENT_DIR}/state-backups/${name}`).sort()
  } catch {
    return []
  }
}

/**
 * 判断一条产物路径是否**受保护**（⛔ 不归档/不删除）。返回 '' 表示可处理，否则返回保护原因。
 *
 * 保护清单（与 C2 判据逐条对齐）：
 *  - `~/.dsh/**` / 工作区外绝对路径 ⇒ `outside-workspace`（宿主所有权，⛔ 不碰）；
 *  - `.superagent/**` 活文件（state/settings/events/prompts/公告…）⇒ `live-state-file`；
 * 仅 `.superagent/归档/**`、`.superagent/回收站/**` 属产物清理面（放行给专门扫描器）；
 *  - `_tmp/dist`、`_tmp/m0`、`_tmp/_queue`、`_tmp/dsh-*`、`_tmp/rstest` ⇒ 受保护目录；
 *  - 当前批目录（如 `早期证据目录`）⇒ `current-batch`；
 *  - 被既有测试引用的证据路径 ⇒ `test-referenced-evidence`（followup）；
 *  - **在飞票/链的 `_tmp` 产物指针** ⇒ `in-flight-ticket-product`（早期版本 R4）；
 *  - 存档面：assets 面（`archiveLayoutOf().assetsDir`，默认 `<ARTIFACTS_DIR>/assets`）⇒ 放行（`''`；
 *    A2 起由 plan 阶段按「满 N 天真删」处理，本函数仅作历史识别口径）；
 *    存档根（`archiveDir`，默认 `<ARTIFACTS_DIR>/archive-docs`）其余内容 ⇒ `ticket-archive-product`（⛔ 不动）。
 *    ⚠ 这两条**必须先于** `.superagent/**` 活文件保护判定（A1/D4 P0：否则新默认 assets 被整树判 live-state-file ⇒
 *    assets 面保护静默失效）。
 *
 * @param {string} relPath 工作区相对路径（posix 或 windows 分隔）
 * @param {{testReferenced?:string[], currentBatchDirs?:string[], protectedPaths?:string[],
 *   inFlightArtifactPaths?:string[], archiveDir?:string}} [options]
 *   `archiveDir` = settings.archiveDir 归一后的值（早期版本 R9/H2 [R4-07]；缺省 DEFAULT_ARCHIVE_DIR）
 */
export function protectedArtifactReasonOf(relPath, options = {}) {
  const opts = isObject(options) ? options : {}
  const raw = typeof relPath === 'string' ? relPath : ''
  if (raw.trim() === '') return 'empty-path'
  if (isAbsoluteLike(raw)) return 'outside-workspace'
  const path = posixPathOf(raw)
  if (path === '' || path === '.' || path === '..') return 'empty-path'
  // 早期版本 R9/H2 [R4-07]：存档/资产面目录来自**传入的 archiveDir**（单源归一），⛔ 不再硬编码目录名。
  // A1/D3+D4：assets 面取 layout.assetsDir（默认 = `<ARTIFACTS_DIR>/assets`，≠ `join(archiveDir,'assets')`）。
  const archiveDirName = archiveDirNameOf(opts.archiveDir)
  const posixArchiveDir = posixPathOf(archiveDirName)
  const posixAssets = posixPathOf(archiveLayoutOf(archiveDirName).assetsDir)

  // 调用方显式追加保护（如「活动行/在飞票链产物」指针、测试注入；判定=candidate 等于/位于保护项之下）。
  for (const item of Array.isArray(opts.protectedPaths) ? opts.protectedPaths : []) {
    const itemPath = posixPathOf(item)
    if (itemPath === '') continue
    if (samePathOrChild(path, itemPath)) return 'protected-path'
  }
  // 早期版本 R4：在飞票/链引用的 `_tmp` 产物指针（老批目录中的在飞产物不归档/不删除）。
  // ⚠ 与 protectedPaths 不同：**祖先目录包含受保护文件时也保护该目录**（否则整目录归档会把在飞产物一并移走）。
  for (const item of Array.isArray(opts.inFlightArtifactPaths) ? opts.inFlightArtifactPaths : []) {
    const itemPath = posixPathOf(item)
    if (itemPath === '') continue
    if (samePathOrChild(path, itemPath) || samePathOrChild(itemPath, path)) return IN_FLIGHT_ARTIFACT_PROTECTED_REASON
  }
  // 已知被既有测试引用的证据（静态豁免）——先于目录名单判定，保证永不入清单。
  // 注意：这里**不加祖先规则**（保持 R3 口径：候选目录按 current-batch/受保护目录原因单列）。
  for (const item of TEST_REFERENCED_EVIDENCE_ALWAYS_PROTECTED) {
    if (samePathOrChild(path, item)) return 'test-referenced-evidence'
  }

  // A1/D4（T-20261201-366 P0 修复）：存档面判定**先于** `.superagent/**` 活文件保护分支。
  // 新默认 archiveDir = `.superagent/artifacts/archive-docs` 时，assets 面在 `.superagent/artifacts/assets`：
  // 若先走 `.superagent` 前缀 ⇒ 一律 live-state-file ⇒ stage A 永不产出候选、assets「只移不删」静默失效。
  // 顺序（D4）：assets ⇒ 放行（''）；archiveDir ⇒ ticket-archive-product；再 `.superagent/**` ⇒ live-state-file/特殊面放行。
  if (path === posixAssets || path.startsWith(`${posixAssets}/`)) return ''
  if (path === posixArchiveDir || path.startsWith(`${posixArchiveDir}/`)) return 'ticket-archive-product'

  if (path === SUPERAGENT_DIR || path.startsWith(`${SUPERAGENT_DIR}/`)) {
    if (samePathOrChild(path, POSIX_LEDGER_ARCHIVE) || samePathOrChild(path, POSIX_TRASH)) return ''
    return 'live-state-file'
  }

  if (tmpRootOfPath(path) !== '') {
    const root = tmpRootOfPath(path)
    const rest = path.slice(root.length).replace(/^\//, '')
    const segment = rest.split('/')[0] ?? ''
    if (segment.startsWith('dsh-')) return 'runtime-probe-dir'
    const denied = EVIDENCE_DENY_PREFIXES.find((prefix) => segment === prefix || segment.startsWith(prefix))
    if (denied !== undefined) return 'protected-artifact-dir'
    for (const dir of Array.isArray(opts.currentBatchDirs) ? opts.currentBatchDirs : []) {
      if (samePathOrChild(path, dir)) return 'current-batch'
    }
    for (const ref of Array.isArray(opts.testReferenced) ? opts.testReferenced : []) {
      if (samePathOrChild(path, ref)) return 'test-referenced-evidence'
    }
    return ''
  }

  return 'outside-artifact-faces'
}

/**
 * 当前批目录（`_tmp/dev<N>` / `.superagent/tmp/dev<N>` 取最大编号；无 ⇒ []）。用途：C2「当前批产物不动」。
 * A2/D3：双路径（迁移前 `_tmp` / 迁移后 `.superagent/tmp`）。
 * @param {string} workspace
 */
export async function currentBatchDirsOf(workspace) {
  const out = []
  for (const rootRel of RETENTION_TMP_SCAN_ROOTS) {
    try {
      const entries = await readdir(join(workspace, rootRel), { withFileTypes: true })
      let best = -1
      let bestName = ''
      for (const entry of entries) {
        if (entry.isDirectory() !== true) continue
        const matched = /^dev(\d+)$/.exec(entry.name)
        if (matched === null) continue
        const number = Number(matched[1])
        if (Number.isFinite(number) && number > best) {
          best = number
          bestName = entry.name
        }
      }
      if (bestName !== '') out.push(posixPathOf(join(rootRel, bestName)))
    } catch {
      /* 根不存在 ⇒ 无当前批 */
    }
  }
  return out
}

/**
 * 只读扫描测试源码中的 tmp 证据字面量 ⇒ 保护清单（被既有测试引用的证据 ⛔ 不归档/不删除）。
 * 口径：只读 `plugin/test/*.test.mjs`（递归、上限 500 文件/4MB）；提取 `_tmp/...`（迁移前）与
 * `.superagent/tmp/...`（迁移后）token；解析失败 ⇒ []（fail-soft，按「无额外保护」继续，不阻断里程碑）。
 *
 * @param {{workspace:string, testDir?:string, maxFiles?:number, maxBytes?:number}} input
 * @returns {Promise<string[]>} 工作区相对 posix 路径（去重排序）
 */
export async function collectTestReferencedEvidencePaths(input = {}) {
  const workspace = textOf(input.workspace)
  if (workspace === '') return []
  const testDir = textOf(input.testDir) === '' ? join(workspace, 'plugin', 'test') : input.testDir
  const maxFiles = Number.isInteger(input.maxFiles) ? input.maxFiles : 500
  const maxBytes = Number.isInteger(input.maxBytes) ? input.maxBytes : 4 * 1024 * 1024
  const found = new Set()
  try {
    const stack = [testDir]
    let files = 0
    let bytes = 0
    while (stack.length > 0 && files < maxFiles && bytes < maxBytes) {
      const current = stack.pop()
      let entries
      try {
        entries = await readdir(current, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isDirectory()) {
          stack.push(join(current, entry.name))
          continue
        }
        if (!entry.isFile() || !entry.name.endsWith('.mjs')) continue
        files += 1
        if (files > maxFiles || bytes >= maxBytes) break
        let text
        try {
          text = await readFile(join(current, entry.name), 'utf8')
        } catch {
          continue
        }
        bytes += text.length
        const matched = text.match(/(?:_tmp|\.superagent[\\/]tmp)[/\\][A-Za-z0-9._\-/\\]*/g) ?? []
        for (const token of matched) {
          // 去掉尾部标点/引号（正则已排除引号），统一 posix；至少 `<root>/<seg>` 两段。
          const normalized = posixPathOf(token).replace(/[.,;:)]+$/, '')
          const root = tmpRootOfPath(normalized)
          if (root === '' || normalized === `${root}/`) continue
          found.add(normalized)
        }
      }
    }
    return [...found].sort()
  } catch {
    return []
  }
}

/**
 * 保护上下文（默认从 workspace 现算；调用方可注入覆盖用于纯测试）。
 * 早期版本 R9/H2 [R4-07]：`archiveDir`（settings.archiveDir 归一后）一并进上下文 ⇒ 路径保护判定单源。
 * 早期环 W [Q15]：`evidencePaths` = 未归档 scope/followups evidence 引用（引用保护，满期也 ⛔ 不删）。
 * A2/D7：新增 `contextRefPaths`（活跃 contextRefs）、`activeArchiveFiles`/`activeEntityIds`（在飞票链存档 id）、
 * `registryRefPaths`（registry hash 指针）、`contextMappingPaths`（映射表非 archived 任务指针）、
 * `stateBackupNewestPaths`（state-backups 最近 5 份保护）。
 * @param {{workspace:string, archiveDir?:string, protectedPaths?:string[], testReferencedPaths?:string[], currentBatchDirs?:string[],
 *   inFlightArtifactPaths?:string[], evidencePaths?:string[], contextRefPaths?:string[], activeArchiveFiles?:string[],
 *   activeEntityIds?:string[], registryRefPaths?:string[], contextMappingPaths?:string[], stateBackupNewestPaths?:string[]}} input
 */
export async function protectionContextOf(input = {}) {
  const workspace = textOf(input.workspace)
  const archiveDir = archiveDirNameOf(input.archiveDir)
  const protectedPaths = (Array.isArray(input.protectedPaths) ? input.protectedPaths : []).map(posixPathOf).filter(Boolean)
  const scanned = Array.isArray(input.testReferencedPaths)
    ? input.testReferencedPaths.map(posixPathOf).filter(Boolean)
    : await collectTestReferencedEvidencePaths({ workspace })
  // 动态扫描（测试源码字面量）+ 已知静态豁免合并。
  const testReferenced = [...new Set([...TEST_REFERENCED_EVIDENCE_ALWAYS_PROTECTED, ...scanned])]
  const currentBatchDirs = Array.isArray(input.currentBatchDirs)
    ? input.currentBatchDirs.map(posixPathOf).filter(Boolean)
    : await currentBatchDirsOf(workspace)
  // 早期版本 R4：在飞票/链的 tmp 产物指针（调用方可注入；生产由 runArtifactRetention 从 state 现场收集）。
  const inFlightArtifactPaths = (Array.isArray(input.inFlightArtifactPaths) ? input.inFlightArtifactPaths : [])
    .map(posixPathOf)
    .filter(Boolean)
  // 早期环 W [Q15]：未归档 scope / followups 的 evidence 引用（引用保护）。
  const evidencePaths = (Array.isArray(input.evidencePaths) ? input.evidencePaths : [])
    .map(posixPathOf)
    .filter(Boolean)
  // A2/D7：contextRefs 活跃引用 / 在飞票链存档 id。
  const contextRefPaths = (Array.isArray(input.contextRefPaths) ? input.contextRefPaths : []).map(posixPathOf).filter(Boolean)
  const activeArchiveFiles = (Array.isArray(input.activeArchiveFiles) ? input.activeArchiveFiles : []).map(posixPathOf).filter(Boolean)
  const activeEntityIds = (Array.isArray(input.activeEntityIds) ? input.activeEntityIds : []).map(posixPathOf).filter(Boolean)
  // A2/D7：registry hash 引用（原始 state 指针）+ 映射表非 archived 任务指针 + state-backups 最近 5 份。
  const registryRefPaths = (Array.isArray(input.registryRefPaths) ? input.registryRefPaths : []).map(posixPathOf).filter(Boolean)
  const contextMappingPaths = Array.isArray(input.contextMappingPaths)
    ? input.contextMappingPaths.map(posixPathOf).filter(Boolean)
    : await collectContextMappingProtectionPathsOf(workspace)
  const stateBackupNewestPaths = Array.isArray(input.stateBackupNewestPaths)
    ? input.stateBackupNewestPaths.map(posixPathOf).filter(Boolean)
    : await collectStateBackupNewestPathsOf(workspace)
  return {
    archiveDir,
    protectedPaths,
    testReferenced,
    currentBatchDirs,
    inFlightArtifactPaths,
    evidencePaths,
    contextRefPaths,
    activeArchiveFiles,
    activeEntityIds,
    registryRefPaths,
    contextMappingPaths,
    stateBackupNewestPaths,
  }
}

// ---------------------------------------------------------------------------
// C2/C3：文件系统扫描（只读）
// ---------------------------------------------------------------------------

/** 目录项描述（posix relPath + 绝对路径 + kind + mtimeMs + bytes）。 */
async function describeEntry(workspace, absPath, kindHint) {
  const relPath = relPathOf(workspace, absPath)
  if (relPath === '') return undefined
  let info
  try {
    info = await lstat(absPath)
  } catch {
    return undefined
  }
  // 符号链接不跟随（防越界/防意外删除链接目标）。
  if (info.isSymbolicLink()) return undefined
  const kind = kindHint ?? (info.isDirectory() ? 'dir' : info.isFile() ? 'file' : 'other')
  if (kind === 'other') return undefined
  return {
    relPath,
    absPath,
    kind,
    mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0,
    bytes: kind === 'file' ? info.size : null,
  }
}

/** 枚举目录直接子项（文件+目录；排序稳定；失败 ⇒ []）。 */
async function listChildrenOf(workspace, absDir) {
  let entries
  try {
    entries = await readdir(absDir, { withFileTypes: true })
  } catch {
    return []
  }
  const rows = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const row = await describeEntry(workspace, join(absDir, entry.name), entry.isDirectory() ? 'dir' : 'file')
    if (row !== undefined) rows.push(row)
  }
  return rows.sort((left, right) => left.relPath.localeCompare(right.relPath))
}

/** 读取保留索引 manifest（缺失/损坏 ⇒ 空骨架）。 */
async function readRetentionManifest(workspace) {
  const path = join(workspace, ARTIFACT_RETENTION_DIRNAME, ARTIFACT_RETENTION_MANIFEST_NAME)
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (!isObject(parsed)) throw new Error('manifest not object')
    return {
      path,
      exists: true,
      doc: {
        schemaVersion: Number.isInteger(parsed.schemaVersion) ? parsed.schemaVersion : SCHEMA_VERSION,
        writer: textOf(parsed.writer) || WRITER,
        updatedAt: textOf(parsed.updatedAt) || null,
        items: Array.isArray(parsed.items) ? parsed.items.filter(isObject) : [],
        runs: Array.isArray(parsed.runs) ? parsed.runs.filter(isObject) : [],
      },
    }
  } catch {
    return { path, exists: false, doc: { schemaVersion: SCHEMA_VERSION, writer: WRITER, updatedAt: null, items: [], runs: [] } }
  }
}

/** 日期目录名 `YYYY-MM-DD` 判定（`<=` 比较由字符串序保证）。 */
function isDateDirName(name) {
  return /^\d{4}-\d{2}-\d{2}$/.test(name)
}

/** lstat（失败 ⇒ null；永不抛）。 */
async function lstatSafe(absPath) {
  try {
    return await lstat(absPath)
  } catch {
    return null
  }
}

/**
 * 早期环 W：通用「超期条目」递归扫描（条目级；纯只读）。
 *
 * - 目录内**全部内容超期且无保护** ⇒ 折叠为**整目录候选**（一次删干净；空目录按目录 mtime 判龄）；
 * - 有任一保护命中/未超期子项 ⇒ 目录保留，超期子项逐条候选；
 * - 符号链接不跟随（记保护跳过）、`.git` 目录跳过；有界（entries/candidates 上限，超出标 truncated）。
 *
 * @param {{workspace:string, relRoot:string, cutoffMs:number, face:string, rule:string, unitPrefix?:string,
 *   protectedReasonOf?:Function, allowEmptyDirs?:boolean, timestampOf?:Function,
 *   maxEntries?:number, maxCandidates?:number}} input
 * @returns {Promise<{candidates:object[], protected:object[], counts:object, truncated:boolean}>}
 */
async function scanExpiredTree(input = {}) {
  const workspace = textOf(input.workspace)
  const relRoot = posixPathOf(textOf(input.relRoot))
  const cutoffMs = Number.isFinite(input.cutoffMs) ? input.cutoffMs : 0
  const face = textOf(input.face) || 'unified'
  // A2/D2：候选带 `surface`（登记表 id；缺省 = face），供 manifest/事件逐面审计与去重。
  const surface = textOf(input.surface) || face
  const rule = textOf(input.rule) || 'unified-expired'
  const unitPrefix = textOf(input.unitPrefix) || face
  const protectedReasonOf = typeof input.protectedReasonOf === 'function' ? input.protectedReasonOf : () => ''
  const timestampOf = typeof input.timestampOf === 'function' ? input.timestampOf : (_rel, mtimeMs) => mtimeMs
  const allowEmptyDirs = input.allowEmptyDirs === true
  // 早期环 W：`collapseDirs:false` ⇒ 只出**文件级**候选（目录永不整体删；用于会被同进程继续写入的
  // `.superagent/归档/artifact-retention/**` 等保留根内部面，避免把本次运行刚写的 audit/manifest 一并删掉）。
  const collapseDirs = input.collapseDirs !== false
  const maxEntries = Number.isInteger(input.maxEntries) ? input.maxEntries : UNIFIED_TMP_SCAN_ENTRIES_MAX
  const maxCandidates = Number.isInteger(input.maxCandidates) ? input.maxCandidates : UNIFIED_PURGE_CANDIDATES_MAX
  const out = {
    candidates: [],
    protected: [],
    counts: { scannedFiles: 0, scannedDirs: 0, candidateFiles: 0, candidateBytes: 0, keptFiles: 0, protectedEntries: 0 },
    truncated: false,
  }
  if (workspace === '' || relRoot === '') return out
  const rootAbs = join(workspace, relRoot)
  const rootInfo = await lstatSafe(rootAbs)
  if (rootInfo === null || rootInfo.isDirectory() !== true) return out
  let entriesSeen = 0
  const guard = (rel) => {
    const reason = textOf(protectedReasonOf(rel))
    if (reason !== '') {
      out.counts.protectedEntries += 1
      if (out.protected.length < MAX_LIST_ITEMS) out.protected.push({ path: rel, reason })
      return reason
    }
    return ''
  }
  const pushCandidate = (list, row) => {
    if (list.length >= maxCandidates) {
      out.truncated = true
      return false
    }
    list.push(row)
    return true
  }
  const candidateOfFile = (rel, abs, info) => {
    const ts = timestampOf(rel, info.mtimeMs)
    if (!Number.isFinite(ts) || ts >= cutoffMs) {
      out.counts.keptFiles += 1
      return undefined
    }
    return {
      relPath: rel,
      absPath: abs,
      kind: 'file',
      mtimeMs: info.mtimeMs,
      timestamp: new Date(ts).toISOString(),
      timestampSource: ts === info.mtimeMs ? 'mtime' : 'manifest-archivedAt',
      bytes: info.size,
      face,
      surface,
      rule,
      unit: `${unitPrefix}-file`,
    }
  }
  const walk = async (absDir, relDir) => {
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      return { candidates: [], fullyExpired: false, files: 0, bytes: 0 }
    }
    const dirInfo = await lstatSafe(absDir)
    const dirMtimeMs = Number.isFinite(dirInfo?.mtimeMs) ? dirInfo.mtimeMs : 0
    const candidates = []
    let fully = true
    let files = 0
    let bytes = 0
    for (const entry of entries) {
      entriesSeen += 1
      if (entriesSeen > maxEntries) {
        out.truncated = true
        fully = false
        break
      }
      const rel = `${relDir}/${entry.name}`
      const abs = join(absDir, entry.name)
      if (entry.isSymbolicLink() || (entry.isDirectory() && entry.name === '.git')) {
        guard(rel)
        fully = false
        continue
      }
      const rawReason = textOf(protectedReasonOf(rel))
      if (rawReason !== '') {
        out.counts.protectedEntries += 1
        if (out.protected.length < MAX_LIST_ITEMS) out.protected.push({ path: rel, reason: rawReason })
        // 「容器保护」= 该目录内有受保护文件 ⇒ 目录保留、可下钻删除其它超期项（W：`_tmp/m0` 等探测目录除
        // 被测试/在飞引用的具体证据外仍可回收）。
        if (entry.isDirectory() && rawReason.startsWith('protected-container:')) {
          const sub = await walk(abs, rel)
          files += sub.files
          bytes += sub.bytes
          fully = false
          for (const row of sub.candidates) {
            if (pushCandidate(candidates, row) === false) break
          }
          continue
        }
        fully = false
        continue
      }
      if (entry.isDirectory()) {
        out.counts.scannedDirs += 1
        const sub = await walk(abs, rel)
        files += sub.files
        bytes += sub.bytes
        if (sub.fullyExpired === true) {
          if (sub.files > 0 || allowEmptyDirs === true) {
            pushCandidate(candidates, {
              relPath: rel,
              absPath: abs,
              kind: 'dir',
              mtimeMs: dirMtimeMs,
              bytes: sub.bytes,
              files: sub.files,
              face,
              surface,
              rule,
              unit: `${unitPrefix}-dir`,
            })
          } else {
            fully = false
          }
        } else {
          fully = false
          for (const row of sub.candidates) {
            if (pushCandidate(candidates, row) === false) break
          }
        }
        continue
      }
      if (!entry.isFile()) {
        fully = false
        continue
      }
      out.counts.scannedFiles += 1
      const info = await lstatSafe(abs)
      if (info === null) {
        fully = false
        continue
      }
      files += 1
      bytes += info.size
      const candidate = candidateOfFile(rel, abs, info)
      if (candidate === undefined) {
        fully = false
        continue
      }
      if (pushCandidate(candidates, candidate) === false) fully = false
    }
    if (fully === true && collapseDirs === true) {
      if (files > 0) return { candidates: [], fullyExpired: true, files, bytes }
      const emptyExpired = allowEmptyDirs === true && dirMtimeMs > 0 && dirMtimeMs < cutoffMs
      if (emptyExpired === true) return { candidates: [], fullyExpired: true, files: 0, bytes: 0 }
      return { candidates, fullyExpired: false, files: 0, bytes: 0 }
    }
    return { candidates, fullyExpired: false, files, bytes }
  }
  let rootEntries
  try {
    rootEntries = await readdir(rootAbs, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of rootEntries) {
    entriesSeen += 1
    if (entriesSeen > maxEntries) {
      out.truncated = true
      break
    }
    const rel = `${relRoot}/${entry.name}`
    const abs = join(rootAbs, entry.name)
    if (entry.isSymbolicLink()) {
      guard(rel)
      continue
    }
    const rawReason = textOf(protectedReasonOf(rel))
    if (rawReason !== '') {
      out.counts.protectedEntries += 1
      if (out.protected.length < MAX_LIST_ITEMS) out.protected.push({ path: rel, reason: rawReason })
      if (entry.isDirectory() && rawReason.startsWith('protected-container:')) {
        const sub = await walk(abs, rel)
        for (const row of sub.candidates) {
          if (pushCandidate(out.candidates, row) === false) break
        }
      }
      continue
    }
    if (entry.isDirectory()) {
      out.counts.scannedDirs += 1
      const sub = await walk(abs, rel)
      if (sub.fullyExpired === true) {
        if (sub.files > 0 || allowEmptyDirs === true) {
          pushCandidate(out.candidates, {
            relPath: rel,
            absPath: abs,
            kind: 'dir',
            mtimeMs: 0,
            bytes: sub.bytes,
            files: sub.files,
            face,
            surface,
            rule,
            unit: `${unitPrefix}-dir`,
          })
        }
      } else {
        for (const row of sub.candidates) {
          if (pushCandidate(out.candidates, row) === false) break
        }
      }
      continue
    }
    if (!entry.isFile()) continue
    out.counts.scannedFiles += 1
    const info = await lstatSafe(abs)
    if (info === null) continue
    const candidate = candidateOfFile(rel, abs, info)
    if (candidate !== undefined) pushCandidate(out.candidates, candidate)
  }
  out.counts.candidateFiles = out.candidates.reduce((sum, row) => sum + (Number.isFinite(row.files) ? row.files : 1), 0)
  out.counts.candidateBytes = out.candidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0)
  return out
}

/** A2/D3 tmp 面：`_tmp/**`（迁移前）∪ `.superagent/tmp/**`（迁移后）统一扫描（KEEP/最终产物/引用保护外到期即删）。 */
async function scanTmpUnified(workspace, { cutoffMs, protection }) {
  const combined = { candidates: [], protected: [], counts: { scannedFiles: 0, scannedDirs: 0, candidateFiles: 0, candidateBytes: 0, keptFiles: 0, protectedEntries: 0 }, truncated: false }
  for (const root of RETENTION_TMP_SCAN_ROOTS) {
    const part = await scanExpiredTree({
      workspace,
      relRoot: posixPathOf(root),
      cutoffMs,
      face: 'tmp',
      surface: 'tmp',
      rule: UNIFIED_RETENTION_RULES.tmp,
      unitPrefix: 'tmp',
      allowEmptyDirs: true,
      protectedReasonOf: (rel) => unifiedTmpProtectedReasonOf(rel, protection),
    })
    combined.candidates.push(...part.candidates)
    combined.protected.push(...part.protected)
    for (const key of ['scannedFiles', 'scannedDirs', 'candidateFiles', 'candidateBytes', 'keptFiles', 'protectedEntries']) {
      combined.counts[key] += Number.isFinite(part.counts?.[key]) ? part.counts[key] : 0
    }
    combined.truncated = combined.truncated || part.truncated === true
  }
  combined.counts.candidateFiles = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.files) ? row.files : 1), 0)
  combined.counts.candidateBytes = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0)
  return combined
}

// ---------------------------------------------------------------------------
// A2/D2/D3：新增保留面扫描（artifacts 四面 / context / memory·prompts 归档 / compress-fallback /
// backup-manual / state-backups / registry-cache / reports）；全部只读、有界、失败 fail-soft。
// ---------------------------------------------------------------------------

/** 空扫描合并容器。 */
function emptyScanCombined() {
  return {
    candidates: [],
    protected: [],
    counts: { scannedFiles: 0, scannedDirs: 0, candidateFiles: 0, candidateBytes: 0, keptFiles: 0, protectedEntries: 0 },
    truncated: false,
  }
}

/** 把单个扫描结果并入合并容器（计数逐项累加；truncated 取或）。 */
function mergeScanPart(combined, part) {
  if (!isObject(part)) return combined
  combined.candidates.push(...(Array.isArray(part.candidates) ? part.candidates : []))
  combined.protected.push(...(Array.isArray(part.protected) ? part.protected : []))
  for (const key of ['scannedFiles', 'scannedDirs', 'candidateFiles', 'candidateBytes', 'keptFiles', 'protectedEntries']) {
    combined.counts[key] += Number.isFinite(part.counts?.[key]) ? part.counts[key] : 0
  }
  combined.truncated = combined.truncated || part.truncated === true
  return combined
}

/** 目录树内 `*.md` 按「文件名（id）」聚合：最新版 relPath + 同 id 版本数（有界；只读）。 */
async function newestMarkdownByBaseNameOf(workspace, relDir) {
  const map = new Map()
  const rootAbs = join(workspace, posixPathOf(relDir))
  const rootInfo = await lstatSafe(rootAbs)
  if (rootInfo === null || rootInfo.isDirectory() !== true) return map
  const stack = [rootAbs]
  let seen = 0
  while (stack.length > 0) {
    const abs = stack.pop()
    let entries
    try {
      entries = await readdir(abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      seen += 1
      if (seen > MAX_TREE_FILES) return map
      if (entry.isSymbolicLink()) continue
      const childAbs = join(abs, entry.name)
      if (entry.isDirectory()) {
        stack.push(childAbs)
        continue
      }
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue
      const relPath = relPathOf(workspace, childAbs)
      if (relPath === '') continue
      const info = await lstatSafe(childAbs)
      if (info === null) continue
      const current = map.get(entry.name)
      const mtimeMs = Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0
      if (current === undefined) {
        map.set(entry.name, { relPath, mtimeMs, count: 1 })
      } else {
        current.count += 1
        if (mtimeMs > current.mtimeMs) {
          current.relPath = relPath
          current.mtimeMs = mtimeMs
        }
      }
    }
  }
  return map
}

/** A2/D4：artifacts/archive-docs（运行期 layout.docsDir；满 N 天文件级真删；活跃 id/同 id 最新版保护）。 */
async function scanArtifactsArchiveDocs(workspace, { cutoffMs, protection, archiveDir }) {
  const combined = emptyScanCombined()
  const layout = archiveLayoutOf(archiveDir)
  const rootRel = posixPathOf(layout.docsDir)
  const newest = await newestMarkdownByBaseNameOf(workspace, rootRel)
  const protectedReasonOf = (rel) => {
    const path = posixPathOf(rel)
    const base = path.split('/').pop() ?? ''
    const row = newest.get(base)
    // 「同 id 最新版」保护仅在**同 id 多版本**时生效（单版本 ⇒ 满期可删，符合授权 §三.1「存档 md 30 天删」）。
    if (row !== undefined && row.count > 1 && row.relPath === path) return 'newest-archive-version'
    return unifiedFaceProtectedReasonOf(path, protection)
  }
  mergeScanPart(combined, await scanExpiredTree({
    workspace,
    relRoot: rootRel,
    cutoffMs,
    face: 'artifacts-archive-docs',
    surface: 'archive-docs',
    rule: UNIFIED_RETENTION_RULES.archiveDoc,
    unitPrefix: 'archive-doc',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  }))
  return combined
}

/** A2/D4：artifacts/old-versions（运行期 layout.oldVersionsDir；文件级真删；同 id 最新版保护）。 */
async function scanArtifactsOldVersions(workspace, { cutoffMs, protection, archiveDir }) {
  const combined = emptyScanCombined()
  const layout = archiveLayoutOf(archiveDir)
  const rootRel = posixPathOf(layout.oldVersionsDir)
  const newest = await newestMarkdownByBaseNameOf(workspace, rootRel)
  const protectedReasonOf = (rel) => {
    const path = posixPathOf(rel)
    const base = path.split('/').pop() ?? ''
    const row = newest.get(base)
    if (row !== undefined && row.count > 1 && row.relPath === path) return 'newest-archive-version'
    return unifiedFaceProtectedReasonOf(path, protection)
  }
  mergeScanPart(combined, await scanExpiredTree({
    workspace,
    relRoot: rootRel,
    cutoffMs,
    face: 'artifacts-old-versions',
    surface: 'old-versions',
    rule: UNIFIED_RETENTION_RULES.oldVersion,
    unitPrefix: 'old-version',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  }))
  return combined
}

/** A2/D3：legacy 归档面 —— 迁移前 `.superagent/archive`（禁用作 archiveDir）+ 迁移后 artifacts/legacy-archive。 */
async function scanLegacyArchives(workspace, { cutoffMs, protection }) {
  const combined = emptyScanCombined()
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  for (const rootRel of [`${ARTIFACTS_DIR}/legacy-archive`, `${SUPERAGENT_DIR}/archive`]) {
    mergeScanPart(combined, await scanExpiredTree({
      workspace,
      relRoot: rootRel,
      cutoffMs,
      face: 'artifacts-legacy-archive',
      surface: 'legacy-archive',
      rule: UNIFIED_RETENTION_RULES.legacyArchive,
      unitPrefix: 'legacy-archive',
      allowEmptyDirs: false,
      protectedReasonOf,
    }))
  }
  return combined
}

/** A2/D2：artifacts/audit（迁移清单/保留索引历史件 30 天；当前 retention audit 由 archive-extras 覆盖）。 */
async function scanArtifactsAudit(workspace, { cutoffMs, protection }) {
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  return scanExpiredTree({
    workspace,
    relRoot: `${ARTIFACTS_DIR}/audit`,
    cutoffMs,
    face: 'retention-audit',
    surface: 'artifacts-audit',
    rule: UNIFIED_RETENTION_RULES.retentionAudit,
    unitPrefix: 'retention-audit',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  })
}

/** A2/D10：context 导出派生物（30 天；映射活跃引用/_manifest 主清单保护；⛔ 改映射 schema）。 */
async function scanContextUnified(workspace, { cutoffMs, protection }) {
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  return scanExpiredTree({
    workspace,
    relRoot: `${SUPERAGENT_DIR}/context`,
    cutoffMs,
    face: 'context',
    surface: 'context',
    rule: UNIFIED_RETENTION_RULES.context,
    unitPrefix: 'context-export',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  })
}

/** A2/D5：memory/归档 + prompts/归档（当前文件由 KEEP 保护；归档子目录 30 天，日期目录结构保留）。 */
async function scanMemoryPromptsArchives(workspace, { cutoffMs, protection }) {
  const combined = emptyScanCombined()
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  mergeScanPart(combined, await scanExpiredTree({
    workspace,
    relRoot: `${SUPERAGENT_DIR}/memory/归档`,
    cutoffMs,
    face: 'memory-archive',
    surface: 'memory-archive',
    rule: UNIFIED_RETENTION_RULES.memoryArchive,
    unitPrefix: 'memory-archive',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  }))
  mergeScanPart(combined, await scanExpiredTree({
    workspace,
    relRoot: `${SUPERAGENT_DIR}/prompts/归档`,
    cutoffMs,
    face: 'prompts-archive',
    surface: 'prompts-archive',
    rule: UNIFIED_RETENTION_RULES.promptsArchive,
    unitPrefix: 'prompts-archive',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  }))
  return combined
}

/**
 * A2/D11：compress-fallback/归档 专用面 —— **按日期目录名判龄**（满 N 天当天不动、次日删），
 * 修正归档件 mtime=原快照时间导致通用 tmp 面立即删除的缺陷；主目录保留最近 20 由写侧负责。
 */
async function scanCompressFallbackArchive(workspace, { cutoffDate, protection }) {
  const combined = emptyScanCombined()
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  for (const rootRel of [`_tmp/compress-fallback/归档`, `${TMP_DIR}/compress-fallback/归档`]) {
    const rootPosix = posixPathOf(rootRel)
    const rootAbs = join(workspace, rootPosix)
    let entries
    try {
      entries = await readdir(rootAbs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || !isDateDirName(entry.name)) continue
      if (!(entry.name < cutoffDate)) continue // 日期目录未满 N 天（含当天）⇒ 不动；次日才处理
      const stack = [join(rootAbs, entry.name)]
      while (stack.length > 0 && combined.candidates.length < UNIFIED_PURGE_CANDIDATES_MAX) {
        const abs = stack.pop()
        let children
        try {
          children = await readdir(abs, { withFileTypes: true })
        } catch {
          continue
        }
        for (const child of children) {
          if (child.isSymbolicLink()) continue
          const childAbs = join(abs, child.name)
          if (child.isDirectory()) {
            stack.push(childAbs)
            continue
          }
          if (!child.isFile()) continue
          const relPath = relPathOf(workspace, childAbs)
          if (relPath === '') continue
          if (protectedReasonOf(relPath) !== '') {
            combined.counts.protectedEntries += 1
            continue
          }
          const info = await lstatSafe(childAbs)
          if (info === null) continue
          combined.counts.scannedFiles += 1
          const timestamp = new Date(`${entry.name}T00:00:00`).toISOString()
          combined.candidates.push({
            relPath,
            absPath: childAbs,
            kind: 'file',
            mtimeMs: Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0,
            timestamp,
            timestampSource: 'date-dir-name',
            bytes: info.size,
            face: 'compress-fallback',
            surface: 'compress-fallback',
            rule: UNIFIED_RETENTION_RULES.compressFallbackArchive,
            unit: 'compress-fallback-archived-file',
          })
        }
      }
    }
  }
  combined.counts.candidateFiles = combined.candidates.length
  combined.counts.candidateBytes = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0)
  return combined
}

/** A2/D2：backup/manual（迁移后目标面；迁移前为空 ⇒ 0 候选；⛔ 不扫工作区根 backup/）。 */
async function scanBackupManualUnified(workspace, { cutoffMs, protection }) {
  const combined = emptyScanCombined()
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  mergeScanPart(combined, await scanExpiredTree({
    workspace,
    relRoot: `${SUPERAGENT_DIR}/backup/manual`,
    cutoffMs,
    face: 'backup-manual',
    surface: 'backup-manual',
    rule: UNIFIED_RETENTION_RULES.backupManual,
    unitPrefix: 'backup-manual',
    allowEmptyDirs: false,
    protectedReasonOf,
  }))
  return combined
}

/** A2/D8：state-backups（30 天 + 最近 5 份 + 最新 1 份保护；manifest.json 保护）。 */
async function scanStateBackupsUnified(workspace, { cutoffMs, protection }) {
  const newest = new Set((await collectStateBackupNewestPathsOf(workspace)).map(posixPathOf))
  const protectedReasonOf = (rel) => {
    if (newest.has(posixPathOf(rel))) return STATE_BACKUP_NEWEST_PROTECTED_REASON
    return unifiedFaceProtectedReasonOf(rel, protection)
  }
  return scanExpiredTree({
    workspace,
    relRoot: `${SUPERAGENT_DIR}/state-backups`,
    cutoffMs,
    face: 'audit-log-cache',
    surface: 'state-backups',
    rule: UNIFIED_RETENTION_RULES.stateBackup,
    unitPrefix: 'state-backup',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  })
}

/** C7：revert 保留面（回退点单元 + 内容寻址 blob；引用计数 + 三重上限 + 当前环 KEEP）。 */
async function scanRevertUnified(workspace, { cutoffMs, nowMs, capacityMb, revertState }) {
  return scanRevertRetentionUnified(workspace, { cutoffMs, nowMs, capacityMb, revertState })
}

/**
 * **C7（T-20261204-595）**：回退点保留面（`${REVERT_RETENTION_ROOT_REL}/`）扫描。
 *
 * 与通用 `scanExpiredTree` 的差别（口径 §10.1「三重上限同时生效」）：
 * - **只出「单元 + 引用归零的 blob」两类候选**，⛔ 不把 `units/`、`blobs/`、`retention/`、`journal/` 容器目录本身当候选
 *   （「⛔ 不删日期目录本身（空目录保留）」的同口径：容器目录结构保留）；
 * - 判定在 `revert-retention.js#planRevertRetentionOf`（纯函数）：30 天 **＋** 每链最近 10 环 **＋** 总容量
 *   `revertCapacityMb`（超限**最旧先删**）**＋ 当前环 KEEP** **＋ blob 引用计数**（删一环不得删别环仍引用的 pre/post）；
 * - 单条候选带 `surface:'revert'`，执行阶段仍会过一遍 `unifiedFaceProtectedReasonOf` 二次保护 + `removePath`
 *   （该函数对本面**不**总体豁免：候选由本扫描器给出，不额外套用通用活文件规则；KEEP/引用计数已在计划阶段判完）。
 *
 * @param {string} workspace
 * @param {{cutoffMs:number, nowMs:number, capacityMb:number, revertState?:object}} input
 */
async function scanRevertRetentionUnified(workspace, input = {}) {
  const out = {
    candidates: [],
    protected: [],
    counts: { scannedFiles: 0, scannedDirs: 0, candidateFiles: 0, candidateBytes: 0, keptFiles: 0, protectedEntries: 0 },
    truncated: false,
    revert: null,
  }
  const layout = revertLayoutOf(workspace)
  if (layout === null) return out
  // 当前环 KEEP 的输入由调用方显式给出（账本零改动：本模块⛔ 读 state.json）。
  const revertState = isObject(input.revertState) ? input.revertState : {}
  const units = listRevertUnitsOf({ workspace, now: input.nowMs })
  const blobs = listRevertBlobsOf(workspace)
  if (units.length === 0 && blobs.length === 0) {
    out.revert = { units: 0, blobs: 0, unitCandidates: 0, blobCandidates: 0, capacityMb: input.capacityMb }
    return out
  }
  const planned = planRevertRetentionOf({
    units,
    blobs,
    cutoffMs: input.cutoffMs,
    minKeep: REVERT_KEEP_RINGS_PER_CHAIN,
    newestProtect: 0,
    capacityBytes: revertCapacityBytesOf(input.capacityMb),
    now: input.nowMs,
    openRingKeys: revertState?.openRingKeys,
    currentChainIds: revertState?.currentChainIds,
  })
  out.counts.scannedFiles = units.length + blobs.length
  out.counts.scannedDirs = units.length
  for (const row of planned.protectedUnits) {
    out.counts.protectedEntries += 1
    if (out.protected.length < MAX_LIST_ITEMS) out.protected.push({ path: `${REVERT_RETENTION_ROOT_REL}/units/${row.ringKey}`, reason: row.reason })
  }
  const candidateKeys = new Set(planned.candidates.map((unit) => unit.ringKey))
  // 删单元后**仍存活**的引用（来自保留单元）⇒ 这些 blob ⛔ 不删（引用计数核心）。
  const survivingRefs = new Set()
  for (const unit of units) {
    if (unit.readable !== true || candidateKeys.has(unit.ringKey)) continue
    for (const sha of unit.refs) survivingRefs.add(sha)
  }
  const refCount = blobRefCountOf(units)
  for (const unit of planned.candidates) {
    const timeMs = Number.isFinite(unit.timeMs) ? unit.timeMs : input.cutoffMs
    out.candidates.push({
      relPath: posixPathOf(join(REVERT_RETENTION_ROOT_REL, REVERT_UNITS_DIRNAME, unit.ringKey)),
      absPath: unit.unitDir,
      kind: 'dir',
      mtimeMs: timeMs,
      timestamp: new Date(timeMs).toISOString(),
      timestampSource: 'revert-closedAt',
      bytes: Number(unit.bytes) || 0,
      face: 'revert',
      surface: 'revert',
      rule: 'revert-retention-capacity',
      unit: 'revert-unit',
    })
    out.counts.candidateFiles += 1
    out.counts.candidateBytes += Number(unit.bytes) || 0
  }
  for (const blob of blobs) {
    const holders = refCount.get(blob.name) ?? new Set()
    const keptHolders = [...holders].filter((ringKey) => !candidateKeys.has(ringKey))
    if (holders.size === 0 || keptHolders.length > 0 || survivingRefs.has(blob.name)) {
      out.counts.keptFiles += 1
      if (keptHolders.length > 0 && out.protected.length < MAX_LIST_ITEMS) {
        out.protected.push({ path: `${REVERT_RETENTION_ROOT_REL}/blobs/${blob.name}`, reason: REVERT_PROTECT_REASONS.BLOB_REFERENCED })
      }
      continue
    }
    out.candidates.push({
      relPath: posixPathOf(join(REVERT_RETENTION_ROOT_REL, REVERT_BLOBS_DIRNAME, blob.name)),
      absPath: blob.path,
      kind: 'file',
      mtimeMs: 0,
      timestamp: new Date(0).toISOString(),
      timestampSource: 'blob-unreferenced',
      bytes: Number(blob.bytes) || 0,
      face: 'revert',
      surface: 'revert',
      rule: 'revert-retention-blob-unreferenced',
      unit: 'revert-blob',
    })
    out.counts.candidateFiles += 1
    out.counts.candidateBytes += Number(blob.bytes) || 0
  }
  out.revert = {
    units: units.length,
    blobs: blobs.length,
    unitCandidates: planned.candidates.length,
    blobCandidates: out.candidates.length - planned.candidates.length,
    protectedUnits: planned.protectedUnits.length,
    // C8b（T-20261205-605）：**当前环 KEEP 实测计数**（本次扫描真按 `openRingKeys`/`currentChainIds`/
    // 环写者锁新鲜 / 显式点名 KEEP 的单元数 + 保留下来的在飞环键）。分母 `openRingKeys` 由生产层传入
    // ⇒ 生产报告可一眼看出「KEEP 真的生效了」，⛔ 不必再从 protected 文案反推。
    currentRingUnits: planned.protectedUnits.filter((row) => row.reason === REVERT_PROTECT_REASONS.CURRENT_RING).length,
    openRingKeys: Array.isArray(revertState.openRingKeys) ? [...revertState.openRingKeys] : [],
    capacityMb: input.capacityMb,
  }
  return out
}

/** A2/D9：registry-cache（30 天；被 state hash 指针引用文件保护）。 */
async function scanRegistryCacheUnified(workspace, { cutoffMs, protection }) {
  const combined = emptyScanCombined()
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  mergeScanPart(combined, await scanExpiredTree({
    workspace,
    relRoot: `${SUPERAGENT_DIR}/registry-cache`,
    cutoffMs,
    face: 'audit-log-cache',
    surface: 'registry-cache',
    rule: UNIFIED_RETENTION_RULES.registryCache,
    unitPrefix: 'registry-cache',
    allowEmptyDirs: false,
    protectedReasonOf,
  }))
  return combined
}

/** A2/D9：reports（历史日报残留 30 天）。 */
async function scanReportsUnified(workspace, { cutoffMs, protection }) {
  const combined = emptyScanCombined()
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  mergeScanPart(combined, await scanExpiredTree({
    workspace,
    relRoot: `${SUPERAGENT_DIR}/reports`,
    cutoffMs,
    face: 'audit-log-cache',
    surface: 'reports',
    rule: UNIFIED_RETENTION_RULES.reports,
    unitPrefix: 'reports',
    allowEmptyDirs: false,
    protectedReasonOf,
  }))
  return combined
}
async function scanArchiveExtrasUnified(workspace, { cutoffMs, protection }) {
  const combined = { candidates: [], protected: [], counts: { scannedFiles: 0, scannedDirs: 0, candidateFiles: 0, candidateBytes: 0, keptFiles: 0, protectedEntries: 0 }, truncated: false }
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  const merge = (part) => {
    combined.candidates.push(...part.candidates)
    combined.protected.push(...part.protected)
    for (const key of ['scannedFiles', 'scannedDirs', 'candidateFiles', 'candidateBytes', 'keptFiles', 'protectedEntries']) {
      combined.counts[key] += Number.isFinite(part.counts?.[key]) ? part.counts[key] : 0
    }
    combined.truncated = combined.truncated || part.truncated === true
  }
  // 保留根内部的 audit/manifest 由本模块同进程续写 ⇒ 只做文件级候选（⛔ 不折叠整目录，避免删掉本次运行刚写的清单）。
  merge(await scanExpiredTree({
    workspace,
    relRoot: posixPathOf(join(LEDGER_ARCHIVE_DIRNAME, 'artifact-retention')),
    cutoffMs,
    face: 'archive-extras',
    rule: UNIFIED_RETENTION_RULES.archiveExtra,
    unitPrefix: 'archive-retention',
    allowEmptyDirs: false,
    collapseDirs: false,
    protectedReasonOf,
  }))
  merge(await scanExpiredTree({
    workspace,
    relRoot: posixPathOf(join(LEDGER_ARCHIVE_DIRNAME, 'panel-organize')),
    cutoffMs,
    face: 'archive-extras',
    rule: UNIFIED_RETENTION_RULES.archiveExtra,
    unitPrefix: 'archive-organize',
    allowEmptyDirs: false,
    protectedReasonOf,
  }))
  // 归档根直接文件（README.md/manifest.json 等；⛔ 不动 `归档/<date>` 日期目录本身）。
  try {
    const rootAbs = join(workspace, LEDGER_ARCHIVE_DIRNAME)
    const entries = await readdir(rootAbs, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const rel = posixPathOf(join(LEDGER_ARCHIVE_DIRNAME, entry.name))
      if (protectedReasonOf(rel) !== '') continue
      const info = await lstatSafe(join(rootAbs, entry.name))
      if (info === null) continue
      combined.counts.scannedFiles += 1
      if (info.mtimeMs < cutoffMs) {
        combined.candidates.push({
          relPath: rel,
          absPath: join(rootAbs, entry.name),
          kind: 'file',
          mtimeMs: info.mtimeMs,
          timestamp: new Date(info.mtimeMs).toISOString(),
          timestampSource: 'mtime',
          bytes: info.size,
          face: 'archive-extras',
          rule: UNIFIED_RETENTION_RULES.archiveExtra,
          unit: 'archive-root-file',
        })
      } else combined.counts.keptFiles += 1
    }
  } catch {
    /* 归档根不存在 ⇒ 无候选 */
  }
  combined.counts.candidateFiles = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.files) ? row.files : 1), 0)
  combined.counts.candidateBytes = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0)
  return combined
}

/**
 * W-③e 回收站**非会话条目**真删面（取代 H1「暂不纳入」口径）：
 * `catalog-logs/**`、孤儿 `items/<id>`（无 meta）、孤儿 `meta/<id>.json`、`manifest/*.purge.json` 满期即删；
 * **会话条目（items+meta 有 meta 的）仍委派 session-cleanup purge（单一删除权+confirm 门，⛔ 本模块零删除）**。
 */
async function scanTrashNonSessionUnified(workspace, { cutoffMs, cutoffDate, protection }) {
  const combined = { candidates: [], protected: [], counts: { scannedFiles: 0, scannedDirs: 0, candidateFiles: 0, candidateBytes: 0, keptFiles: 0, protectedEntries: 0, orphanItems: 0, orphanMeta: 0, purgeManifests: 0, catalogLogEntries: 0 }, truncated: false }
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  const merge = (part) => {
    combined.candidates.push(...part.candidates)
    combined.protected.push(...part.protected)
    for (const key of ['scannedFiles', 'scannedDirs', 'candidateFiles', 'candidateBytes', 'keptFiles', 'protectedEntries']) {
      combined.counts[key] += Number.isFinite(part.counts?.[key]) ? part.counts[key] : 0
    }
    combined.truncated = combined.truncated || part.truncated === true
  }
  // 会话条目=items 与 meta 成对（成对 ⇒ 委派 session-cleanup purge；单边 ⇒ 孤儿，纳入真删）；⛔ 不猜不删。
  const trashRoot = join(workspace, ARTIFACT_TRASH_DIRNAME)
  let dateDirs = []
  try {
    dateDirs = (await readdir(trashRoot, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && isDateDirName(entry.name))
      .map((entry) => entry.name)
      .sort()
  } catch {
    return combined
  }
  for (const date of dateDirs) {
    if (date > cutoffDate) continue
    const dateRel = posixPathOf(join(ARTIFACT_TRASH_DIRNAME, date))
    const dateAbs = join(trashRoot, date)
    let children
    try {
      children = await readdir(dateAbs, { withFileTypes: true })
    } catch {
      continue
    }
    const metaIds = new Set()
    try {
      const metaEntries = await readdir(join(dateAbs, 'meta'), { withFileTypes: true })
      for (const entry of metaEntries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue
        metaIds.add(entry.name.replace(/\.json$/, ''))
      }
    } catch {
      /* 无 meta 目录 */
    }
    // 会话条目判定＝**items 目录与 meta 成对**（成对 ⇒ 委派 session-cleanup purge；单边 ⇒ 孤儿，纳入真删）。
    const itemIds = new Set()
    try {
      const itemEntries = await readdir(join(dateAbs, 'items'), { withFileTypes: true })
      for (const entry of itemEntries) {
        if (entry.isDirectory()) itemIds.add(entry.name)
      }
    } catch {
      /* 无 items 目录 */
    }
    const pairedIds = new Set([...itemIds].filter((id) => metaIds.has(id)))
    for (const entry of children) {
      const childRel = `${dateRel}/${entry.name}`
      const childAbs = join(dateAbs, entry.name)
      if (protectedReasonOf(childRel) !== '') continue
      if (entry.isDirectory() && entry.name === 'items') {
        let itemEntries = []
        try {
          itemEntries = await readdir(childAbs, { withFileTypes: true })
        } catch {
          itemEntries = []
        }
        for (const item of itemEntries) {
          if (!item.isDirectory()) continue
          const itemRel = `${childRel}/${item.name}`
          if (pairedIds.has(item.name)) continue // 会话条目（items+meta 成对）⇒ session-cleanup purge（本模块零删除）
          combined.counts.orphanItems += 1
          merge(await scanExpiredTree({
            workspace,
            relRoot: itemRel,
            cutoffMs,
            face: 'trash-nonsession',
            rule: UNIFIED_RETENTION_RULES.trashNonSession,
            unitPrefix: 'trash-orphan-item',
            allowEmptyDirs: true,
            protectedReasonOf,
          }))
        }
        continue
      }
      if (entry.isDirectory() && entry.name === 'meta') {
        let metaEntries = []
        try {
          metaEntries = await readdir(childAbs, { withFileTypes: true })
        } catch {
          metaEntries = []
        }
        for (const meta of metaEntries) {
          if (!meta.isFile() || !meta.name.endsWith('.json')) continue
          const id = meta.name.replace(/\.json$/, '')
          if (pairedIds.has(id)) continue
          const metaRel = `${childRel}/${meta.name}`
          if (protectedReasonOf(metaRel) !== '') continue
          const info = await lstatSafe(join(childAbs, meta.name))
          if (info === null) continue
          combined.counts.scannedFiles += 1
          if (info.mtimeMs < cutoffMs) {
            combined.counts.orphanMeta += 1
            combined.candidates.push({ relPath: metaRel, absPath: join(childAbs, meta.name), kind: 'file', mtimeMs: info.mtimeMs, timestamp: new Date(info.mtimeMs).toISOString(), timestampSource: 'mtime', bytes: info.size, face: 'trash-nonsession', rule: UNIFIED_RETENTION_RULES.trashNonSession, unit: 'trash-orphan-meta' })
          } else combined.counts.keptFiles += 1
        }
        continue
      }
      if (entry.isDirectory() && entry.name === 'manifest') {
        merge(await scanExpiredTree({
          workspace,
          relRoot: childRel,
          cutoffMs,
          face: 'trash-nonsession',
          rule: UNIFIED_RETENTION_RULES.trashNonSession,
          unitPrefix: 'trash-purge-manifest',
          allowEmptyDirs: false,
          protectedReasonOf,
        }))
        try {
          const manifestEntries = await readdir(childAbs, { withFileTypes: true })
          combined.counts.purgeManifests += manifestEntries.filter((row) => row.isFile()).length
        } catch {
          /* 无 manifest 目录 */
        }
        continue
      }
      if (entry.isDirectory() && entry.name === 'catalog-logs') {
        merge(await scanExpiredTree({
          workspace,
          relRoot: childRel,
          cutoffMs,
          face: 'trash-nonsession',
          rule: UNIFIED_RETENTION_RULES.trashNonSession,
          unitPrefix: 'trash-catalog-log',
          allowEmptyDirs: false,
          protectedReasonOf,
        }))
        continue
      }
      // 未知子项（保守：按通用超期扫描处理）
      if (entry.isDirectory()) {
        merge(await scanExpiredTree({
          workspace,
          relRoot: childRel,
          cutoffMs,
          face: 'trash-nonsession',
          rule: UNIFIED_RETENTION_RULES.trashNonSession,
          unitPrefix: 'trash-entry',
          allowEmptyDirs: false,
          protectedReasonOf,
        }))
        continue
      }
      if (entry.isFile()) {
        combined.counts.scannedFiles += 1
        const info = await lstatSafe(childAbs)
        if (info === null) continue
        if (info.mtimeMs < cutoffMs) {
          combined.candidates.push({ relPath: childRel, absPath: childAbs, kind: 'file', mtimeMs: info.mtimeMs, timestamp: new Date(info.mtimeMs).toISOString(), timestampSource: 'mtime', bytes: info.size, face: 'trash-nonsession', rule: UNIFIED_RETENTION_RULES.trashNonSession, unit: 'trash-entry-file' })
        } else combined.counts.keptFiles += 1
      }
    }
  }
  combined.counts.candidateFiles = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.files) ? row.files : 1), 0)
  combined.counts.candidateBytes = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0)
  return combined
}

/** A2/D2：audit/logs/cache 面 —— state-backups（5+1 保护）/ registry-cache（hash 引用保护）/ reports + settings 备份。 */
async function scanAuditLogCacheUnified(workspace, { cutoffMs, protection }) {
  const combined = emptyScanCombined()
  mergeScanPart(combined, await scanStateBackupsUnified(workspace, { cutoffMs, protection }))
  mergeScanPart(combined, await scanRegistryCacheUnified(workspace, { cutoffMs, protection }))
  mergeScanPart(combined, await scanReportsUnified(workspace, { cutoffMs, protection }))
  const protectedReasonOf = (rel) => unifiedFaceProtectedReasonOf(rel, protection)
  // settings 配置备份（`.superagent/settings.json.bak-*`；插件产生的备份缓存，满期真删）。
  try {
    const rootAbs = join(workspace, SUPERAGENT_DIR)
    const entries = await readdir(rootAbs, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const rel = posixPathOf(join(SUPERAGENT_DIR, entry.name))
      if (!rel.startsWith(UNIFIED_SETTINGS_BACKUP_PREFIX)) continue
      if (protectedReasonOf(rel) !== '') continue
      const info = await lstatSafe(join(rootAbs, entry.name))
      if (info === null) continue
      combined.counts.scannedFiles += 1
      if (info.mtimeMs < cutoffMs) {
        combined.candidates.push({ relPath: rel, absPath: join(rootAbs, entry.name), kind: 'file', mtimeMs: info.mtimeMs, timestamp: new Date(info.mtimeMs).toISOString(), timestampSource: 'mtime', bytes: info.size, face: 'audit-log-cache', surface: 'settings-backup', rule: UNIFIED_RETENTION_RULES.settingsBackup, unit: 'settings-backup-file' })
      } else combined.counts.keptFiles += 1
    }
  } catch {
    /* .superagent 不存在 ⇒ 无候选 */
  }
  combined.counts.candidateFiles = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.files) ? row.files : 1), 0)
  combined.counts.candidateBytes = combined.candidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0)
  return combined
}

/**
 * W-③c `events.jsonl`/`journal.jsonl` 超期行**真删**计划（纯函数；原子重写执行见 `run*Purge`）。
 * 口径：行 `at` 可解析且早于 cutoff ⇒ 超期；无法解析的行**一律保留**（不冒险丢内容）。
 * @param {string} text
 * @param {{cutoffMs:number, maxSample?:number}} options
 */
export function planJsonlLinePurge(text, options = {}) {
  const cutoffMs = Number.isFinite(options.cutoffMs) ? options.cutoffMs : 0
  const maxSample = Number.isInteger(options.maxSample) ? options.maxSample : 200
  const lines = []
  for (const line of textOf(text).split('\n')) {
    if (line.trim() === '') continue
    let row = null
    try {
      row = JSON.parse(line)
    } catch {
      row = null
    }
    const at = row !== null && typeof row === 'object' ? Date.parse(textOf(row.at)) : Number.NaN
    lines.push({ line, at: Number.isFinite(at) ? at : 0 })
  }
  const kept = []
  const expired = []
  for (const row of lines) {
    if (row.at > 0 && row.at < cutoffMs) expired.push(row)
    else kept.push(row)
  }
  return {
    totalLines: lines.length,
    expiredLines: expired.length,
    keptLines: kept.length,
    keptText: kept.length > 0 ? `${kept.map((row) => row.line).join('\n')}\n` : '',
    sample: expired.slice(0, maxSample).map((row) => {
      try {
        const parsed = JSON.parse(row.line)
        return { at: textOf(parsed.at) || null, kind: textOf(parsed.kind) || null, seq: Number.isFinite(parsed.seq) ? parsed.seq : null }
      } catch {
        return { at: null, kind: null, seq: null }
      }
    }),
  }
}

/** W-③c journal 日志计划（读文件；缺失 ⇒ 空计划；只读）。 */
async function planJournalPurgeOf(workspace, { cutoffMs }) {
  const relPath = posixPathOf(UNIFIED_JOURNAL_LOG_PATH)
  const absPath = join(workspace, relPath)
  const info = await lstatSafe(absPath)
  if (info === null || info.isFile() !== true) return { path: relPath, exists: false, plan: { totalLines: 0, expiredLines: 0, keptLines: 0, keptText: '', sample: [] }, beforeSha256: null, beforeBytes: null, mtimeMs: null }
  let text
  try {
    text = await readFile(absPath, 'utf8')
  } catch {
    return { path: relPath, exists: false, plan: { totalLines: 0, expiredLines: 0, keptLines: 0, keptText: '', sample: [] }, beforeSha256: null, beforeBytes: null, mtimeMs: null }
  }
  const plan = planJsonlLinePurge(text, { cutoffMs })
  const digest = digestOf(text)
  return { path: relPath, absPath, exists: true, plan, beforeSha256: digest.sha256, beforeBytes: digest.bytes, mtimeMs: info.mtimeMs }
}

/**
 * A2/D2：统一保留面扫描编排（只读；供 scanArtifactFaces 调用）。
 * 以 `RETENTION_SURFACES` 登记表为单一来源分发到各面扫描器；**同一真实路径只出一次候选**（D3 去重）；
 * 候选统一补 `surface` 字段（登记表 id），并产出逐面计数 `counts`/`bySurface`。
 */
async function scanUnifiedRetentionFaces({ workspace, cutoffMs, cutoffDate, protection, archiveDir, nowMs, settings, revertState }) {
  const tmp = await scanTmpUnified(workspace, { cutoffMs, protection })
  const archiveExtras = await scanArchiveExtrasUnified(workspace, { cutoffMs, protection })
  const trashNonSession = await scanTrashNonSessionUnified(workspace, { cutoffMs, cutoffDate, protection })
  const auditLogCache = await scanAuditLogCacheUnified(workspace, { cutoffMs, protection })
  const archiveDocs = await scanArtifactsArchiveDocs(workspace, { cutoffMs, protection, archiveDir })
  const oldVersions = await scanArtifactsOldVersions(workspace, { cutoffMs, protection, archiveDir })
  const legacyArchives = await scanLegacyArchives(workspace, { cutoffMs, protection })
  const artifactsAudit = await scanArtifactsAudit(workspace, { cutoffMs, protection })
  const context = await scanContextUnified(workspace, { cutoffMs, protection })
  const memoryPromptArchives = await scanMemoryPromptsArchives(workspace, { cutoffMs, protection })
  const compressFallback = await scanCompressFallbackArchive(workspace, { cutoffDate, protection })
  const backupManual = await scanBackupManualUnified(workspace, { cutoffMs, protection })
  const revert = await scanRevertUnified(workspace, {
    cutoffMs,
    nowMs: Number.isFinite(nowMs) ? nowMs : Date.now(),
    // ⚠ C8b（T-20261205-605）修：原实现把**整个 settings 对象**传给 `revertCapacityMbOf`（`Number({})` = NaN ⇒
    //   回落 500MB 默认）⇒ 用户设的 `revertCapacityMb` 在生产**从不生效**、容量上限形同虚设。单源归一后传数值。
    capacityMb: revertCapacityMbOf({ [REVERT_CAPACITY_SETTING_KEY]: settings?.[REVERT_CAPACITY_SETTING_KEY] }),
    revertState: isObject(revertState) ? revertState : {},
  })
  const journal = await planJournalPurgeOf(workspace, { cutoffMs })
  const parts = { tmp, archiveExtras, trashNonSession, auditLogCache, archiveDocs, oldVersions, legacyArchives, artifactsAudit, context, memoryPromptArchives, compressFallback, backupManual, revert }
  const candidates = []
  const protectedRows = []
  const seen = new Set()
  for (const part of Object.values(parts)) {
    for (const row of Array.isArray(part.candidates) ? part.candidates : []) {
      const relPath = posixPathOf(textOf(row.relPath))
      if (relPath === '' || seen.has(relPath)) continue
      seen.add(relPath)
      candidates.push({ ...row, relPath, surface: textOf(row.surface) || textOf(row.face) || 'unified' })
    }
    for (const row of Array.isArray(part.protected) ? part.protected : []) {
      if (protectedRows.length >= MAX_LIST_ITEMS) break
      if (isObject(row) && textOf(row.path) !== '') protectedRows.push(row)
    }
  }
  const bySurface = {}
  for (const row of candidates) {
    const key = textOf(row.surface) || 'unified'
    bySurface[key] = (bySurface[key] ?? 0) + 1
  }
  const counts = {
    tmp: tmp.counts,
    archiveExtras: archiveExtras.counts,
    trashNonSession: trashNonSession.counts,
    auditLogCache: auditLogCache.counts,
    archiveDocs: archiveDocs.counts,
    oldVersions: oldVersions.counts,
    legacyArchives: legacyArchives.counts,
    artifactsAudit: artifactsAudit.counts,
    context: context.counts,
    memoryPromptArchives: memoryPromptArchives.counts,
    compressFallback: compressFallback.counts,
    backupManual: backupManual.counts,
    revert: { ...revert.counts, ...(isObject(revert.revert) ? revert.revert : {}) },
    journal: { totalLines: journal.plan.totalLines, expiredLines: journal.plan.expiredLines, keptLines: journal.plan.keptLines },
    bySurface,
  }
  return {
    candidates,
    protected: protectedRows,
    counts,
    total: {
      candidates: candidates.length,
      files: candidates.reduce((sum, row) => sum + (Number.isFinite(row.files) ? row.files : 1), 0),
      bytes: candidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0),
      journalExpiredLines: journal.plan.expiredLines,
      truncated: Object.values(parts).some((part) => part.truncated === true),
      surfaces: RETENTION_SURFACE_IDS.filter((id) => !['assets', 'journal-lines', 'events-lines'].includes(id)).length,
    },
    journal,
  }
}

/**
 * C7：回退点保留面的总容量上限（MB）——**唯一允许的新 settings 键 `revertCapacityMb`**。
 *
 * 缺省/非法 ⇒ 默认 500（`revert-retention.js#parseRevertCapacityMb` 单源解析与范围校验）。
 * 取 `∞` 不合法也不安全（容量上限失效），故非法一律回落默认值而非放大。
 * @param {unknown} settings settings 对象（或 undefined）
 * @returns {number} 1–102400 的整数 MB
 */
export function revertCapacityMbOf(settings) {
  const doc = isObject(settings) ? settings : {}
  return parseRevertCapacityMb(doc[REVERT_CAPACITY_SETTING_KEY]).mb
}

/**
 * 扫描产物面（只读；不写任何文件）。
 *
 * 早期版本 R9/H2 [R4-07]：`archiveDir`（settings.archiveDir 归一后）决定 assets 扫描面；缺省 DEFAULT_ARCHIVE_DIR。
 * 早期环 W [Q15]：统一保留期真删面（`retentionDays` 默认 30 + `protection` 引用保护上下文）。
 * A2（T-20261201-373）：登记表全表面扫描（tmp 双路径/归档/artifacts 四面/context/state-backups/registry-cache/
 * reports/audit/compress-fallback 日期目录/backup-manual/memory·prompts 归档/journal 行级）；**会话面排除**
 * （不再盘点回收站会话条目）；assets 面仅只读枚举（真删在 plan 阶段按 A2 语义判定）。
 * C7（T-20261204-595）：新增 `revert` 面（回退点单元 + blob；`settings.revertCapacityMb` 容量上限）。
 * @param {{workspace:string, now?:Date|string|Function, archiveDir?:string, retentionDays?:number, protection?:object,
 *          settings?:object, revertState?:object}} input
 * @returns {Promise<{ok:boolean, archiveDir:string, faces:object, retentionManifest:object, warnings:string[]}>}
 */
export async function scanArtifactFaces(input = {}) {
  const workspace = textOf(input.workspace)
  const archiveDir = archiveDirNameOf(input.archiveDir)
  // A1/D3+D4：assets 扫描面 = layout.assetsDir（默认 `<ARTIFACTS_DIR>/assets`；旧/自定义 `<archiveDir>/assets`）。
  const layout = archiveLayoutOf(archiveDir)
  const warnings = []
  const faces = {
    assets: [],
    archiveDateDirs: [],
    // 早期版本 R8 [H1]：归档日期目录**内条目**（条目级删除单元；日期目录自身永不入删除面）。
    archiveItems: [],
    trashDateDirs: [],
    retentionItems: [],
    // 早期环 W [Q15] → A2/D2：统一保留面（登记表全表面；逐面 counts + bySurface）。
    unified: null,
  }
  if (workspace === '') return { ok: false, archiveDir, code: 'artifact-retention/no-workspace', faces, retentionManifest: { path: null, exists: false, doc: { items: [], runs: [] } }, warnings }
  // ① assets 面（产物资产；只读枚举。A2 起满期**条目级真删**，不再 stage A 归档——判定在 plan 阶段）。
  //    A1/D4：路径 = layout.assetsDir（默认 `.superagent/artifacts/assets`；旧/自定义 `<archiveDir>/assets`）。
  try {
    const rows = await listChildrenOf(workspace, join(workspace, layout.assetsDir))
    faces.assets = rows
  } catch {
    warnings.push('assets-scan-skipped')
  }
  // ③ `.superagent/归档/<YYYY-MM-DD>/`（账本归档日录；artifact-retention 自身不是日期名 ⇒ 天然排除）。
  try {
    const archiveRoot = join(workspace, LEDGER_ARCHIVE_DIRNAME)
    const entries = await readdir(archiveRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !isDateDirName(entry.name)) continue
      const row = await describeEntry(workspace, join(archiveRoot, entry.name), 'dir')
      if (row !== undefined) faces.archiveDateDirs.push({ ...row, date: entry.name })
    }
    faces.archiveDateDirs.sort((left, right) => left.date.localeCompare(right.date))
  } catch {
    warnings.push('archive-scan-skipped')
  }
  // ③b 早期版本 R8 [H1]：归档日期目录**内条目**（直接子项=条目；只读枚举，⛔ 不递归/不写盘）。
  // 删除单元=条目（⛔ 不是日期目录）；README.md/manifest.json 在 plan 阶段作为审计/指针保护。
  try {
    const archiveItems = []
    for (const dateRow of faces.archiveDateDirs) {
      if (archiveItems.length >= MAX_ARCHIVE_ITEMS) break
      const children = await listChildrenOf(workspace, dateRow.absPath)
      for (const child of children) {
        if (archiveItems.length >= MAX_ARCHIVE_ITEMS) break
        archiveItems.push({ ...child, date: dateRow.date, dateDir: dateRow.relPath })
      }
    }
    faces.archiveItems = archiveItems
    if (archiveItems.length >= MAX_ARCHIVE_ITEMS) warnings.push('archive-items-truncated')
  } catch {
    warnings.push('archive-items-scan-skipped')
  }
  // ④ `.superagent/回收站/<YYYY-MM-DD>/`（历史回收站日录；**只读计数**）。A2/D6：**会话面排除** ——
  //    不再盘点会话条目、不再委派 session-cleanup purge（会话归 DSH；回收站非会话插件产物由 trash-nonsession 面清理）。
  try {
    const trashRoot = join(workspace, ARTIFACT_TRASH_DIRNAME)
    const entries = await readdir(trashRoot, { withFileTypes: true })
    for (const entry of entries) {
      if (!entry.isDirectory() || !isDateDirName(entry.name)) continue
      const row = await describeEntry(workspace, join(trashRoot, entry.name), 'dir')
      if (row !== undefined) faces.trashDateDirs.push({ ...row, date: entry.name })
    }
    faces.trashDateDirs.sort((left, right) => left.date.localeCompare(right.date))
  } catch {
    warnings.push('trash-scan-skipped')
  }
  // ⑤ 保留索引里的历史归档产物（A2 起 assets 归档件/索引项**不再永久保护**：满 archivedAt 满 N 天真删；
  //    保留索引主文件 `manifest.json` 仍受 KEEP 保护）。此处只读枚举，删除判定在 plan 阶段）。
  const manifest = await readRetentionManifest(workspace)
  faces.retentionItems = manifest.doc.items.filter((item) => textOf(item.path) !== '')
  // A2：assets 归档件路径仅作**识别/审计明细**（⛔ 不再传入统一面保护排除删除）。
  faces.retainedAssetPaths = retainedAssetArchivePathsOf(manifest.doc, archiveDir)
  // ⑥ A2/D2：统一保留面扫描（登记表全表面；`_tmp`+`.superagent/tmp` 双路径/归档/artifacts/context/cache/日期目录面/journal 行）。
  try {
    const cutoff = artifactCutoffOf({ now: input.now, retentionDays: input.retentionDays })
    const baseProtection = isObject(input.protection) ? input.protection : { archiveDir }
    const nowMs = (() => {
      const value = input.now
      if (typeof value === 'function') {
        try { return Number(value()) } catch { return Date.now() }
      }
      if (value instanceof Date) return value.getTime()
      const parsed = Number.isFinite(Number(value)) ? Number(value) : Date.parse(textOf(value))
      return Number.isFinite(parsed) ? parsed : Date.now()
    })()
    faces.unified = await scanUnifiedRetentionFaces({
      workspace,
      cutoffMs: cutoff.cutoffMs,
      cutoffDate: cutoff.cutoffDate,
      protection: baseProtection,
      archiveDir,
      nowMs,
      settings: isObject(input.settings) ? input.settings : {},
      revertState: isObject(input.revertState) ? input.revertState : {},
    })
  } catch {
    warnings.push('unified-retention-scan-skipped')
    faces.unified = {
      candidates: [],
      protected: [],
      counts: {},
      total: { candidates: 0, files: 0, bytes: 0, journalExpiredLines: 0, truncated: false },
      journal: null,
    }
  }
  return { ok: true, workspace, archiveDir, faces, retentionManifest: { path: relPathOf(workspace, manifest.path), exists: manifest.exists, doc: manifest.doc }, warnings }
}

// ---------------------------------------------------------------------------
// C2：计划（纯函数；扫描结果 + 保护上下文 ⇒ 归档/删除清单；⛔ 不写盘）
// ---------------------------------------------------------------------------

/**
 * 计算 cutoff（now − N 天）。
 * @param {{now?:Date|string|Function, retentionDays:number}} input
 */
function artifactCutoffOf(input = {}) {
  const now = nowOf(input.now)
  const days = Number.isInteger(input.retentionDays) ? input.retentionDays : ARTIFACT_RETENTION_DEFAULT_DAYS
  const cutoffMs = now.getTime() - days * DAY_MS
  return {
    retentionDays: days,
    nowMs: now.getTime(),
    nowIso: now.toISOString(),
    cutoffMs,
    cutoffIso: new Date(cutoffMs).toISOString(),
    cutoffDate: localDateOf(new Date(cutoffMs)),
    todayDate: localDateOf(now),
  }
}

/**
 * 早期版本 R3：产物**归档**的「按天 + 次日执行」判定。
 *
 * 判据：内容日期（本地日）**严格早于**截止日期（now − N 天所在日）⇒ 可归档。
 * 即内容满 N 天当天不动、**次日**才归档（用户裁定「自动归档、次日执行」）；
 * 与精确毫秒 `mtimeMs <= cutoffMs` 相比只多一天缓冲，不改变保护/删除口径。
 *
 * @param {number} mtimeMs 内容修改时间（毫秒）
 * @param {{cutoffDate:string}} cutoff `artifactCutoffOf()` 结果
 * @returns {boolean}
 */
export function artifactArchiveDueByDayOf(mtimeMs, cutoff) {
  if (!Number.isFinite(mtimeMs)) return false
  if (cutoff === null || typeof cutoff !== 'object' || !isDateDirName(textOf(cutoff.cutoffDate))) return false
  return localDateOf(new Date(mtimeMs)) < cutoff.cutoffDate
}

/**
 * 纯计划：保留面删除清单（A2：**只真删、不归档**；assets 取消永久保留）。
 *
 * 删除单元：
 *  ① assets 面（`layout.assetsDir`）满 `artifactRetentionDays` **条目级真删**（mtime 严格早于 cutoff；
 *     不再 stage A 搬移，不再 `retained` 跳过）；
 *  ② 保留索引条目（含历史 assets 归档件：A2 起满 archivedAt 同样真删；保留索引主文件/audit 清单除外）；
 *  ③ `.superagent/归档/<date>/` 内过期条目（日期目录满 N 天才处理其条目）；
 *  ④ 统一保留面（登记表全表面；扫描阶段已做 KEEP/最终产物/引用保护；此处按面去重合并）。
 * **A2/D6 会话面排除**：`purge.delegated` 恒空（不再盘点/委派回收站会话条目）。
 *
 * @param {{retentionDays:number, now?:Date|string|Function, scan:object, protection?:object}} input
 * @returns {{ok:boolean, cutoff:object, archive:{candidates:object[], bytes:number}, purge:{candidates:object[], delegated:object[]}, retained:object, protected:object[], counts:object}}
 */
export function planArtifactRetention(input = {}) {
  const scan = isObject(input.scan) ? input.scan : {}
  const faces = isObject(scan.faces) ? scan.faces : {}
  const cutoff = artifactCutoffOf({ now: input.now, retentionDays: input.retentionDays })
  const protection = isObject(input.protection) ? input.protection : {}
  const protectedRows = []
  const guard = (relPath) => {
    const reason = unifiedFaceProtectedReasonOf(relPath, protection)
    if (reason !== '') protectedRows.push({ path: relPath, reason })
    return reason === ''
  }
  const warnings = Array.isArray(scan.warnings) ? [...scan.warnings] : []
  // A2：stage A 搬移退役 ⇒ archive 恒空（字段保留做向后兼容；memory 切片归档仍由 deps.memoryArchive 执行）。
  const archiveCandidates = []
  // A2：assets 归档件「受保护未删」明细 = 保护计数（⛔ 不再代表永久保留；旧名 retained 仅保留 API 形状）。
  const retainedAssets = []
  let assetsPurge = 0
  const purgeCandidates = []
  const seenPurge = new Set()
  const pushPurge = (row) => {
    const relPath = posixPathOf(textOf(row.relPath))
    if (relPath === '' || seenPurge.has(relPath)) return false
    seenPurge.add(relPath)
    purgeCandidates.push({ ...row, relPath, surface: textOf(row.surface) || textOf(row.face) || 'unified' })
    return true
  }

  // ① assets 面（A2/D4）：满 N 天 = mtime **严格早于** cutoff ⇒ 条目级真删。
  for (const row of Array.isArray(faces.assets) ? faces.assets : []) {
    if (!isObject(row)) continue
    const reason = unifiedFaceProtectedReasonOf(row.relPath, protection)
    if (reason !== '') {
      protectedRows.push({ path: row.relPath, reason })
      continue
    }
    const mtimeMs = Number.isFinite(row.mtimeMs) ? row.mtimeMs : Number.NaN
    if (!Number.isFinite(mtimeMs) || mtimeMs >= cutoff.cutoffMs) continue
    const pushed = pushPurge({
      ...row,
      face: 'artifacts-assets',
      surface: 'assets',
      rule: UNIFIED_RETENTION_RULES.asset,
      unit: 'artifact-asset',
      timestamp: new Date(mtimeMs).toISOString(),
      timestampSource: 'mtime',
    })
    if (pushed) assetsPurge += 1
  }

  // ② 保留索引条目：archivedAt 满 N 天 ⇒ 真删；保留索引主文件受保护；audit 清单由 audit 面管理。
  for (const item of Array.isArray(faces.retentionItems) ? faces.retentionItems : []) {
    if (!isObject(item)) continue
    const relPath = posixPathOf(textOf(item.path))
    if (relPath === '' || !samePathOrChild(relPath, POSIX_RETENTION)) continue
    if (samePathOrChild(relPath, posixPathOf(join(ARTIFACT_RETENTION_DIRNAME, ARTIFACT_RETENTION_AUDIT_DIRNAME)))) continue
    if (relPath === POSIX_RETENTION_MANIFEST) continue
    const archivedAtMs = Date.parse(textOf(item.archivedAt))
    if (!Number.isFinite(archivedAtMs) || archivedAtMs > cutoff.cutoffMs) continue
    const isAsset = isRetainedAssetRetentionItemOf(item, protection.archiveDir)
    const reason = unifiedFaceProtectedReasonOf(relPath, protection)
    if (reason !== '') {
      protectedRows.push({ path: relPath, reason })
      if (isAsset) {
        retainedAssets.push({
          path: relPath,
          kind: textOf(item.kind) === 'file' ? 'file' : 'dir',
          archivedAt: textOf(item.archivedAt),
          face: textOf(item.face) || null,
          movedFrom: textOf(item.movedFrom) || null,
          reason,
        })
      }
      continue
    }
    const pushed = pushPurge({
      relPath,
      absPath: join(scan.workspace ?? '', relPath),
      kind: textOf(item.kind) === 'file' ? 'file' : 'dir',
      face: isAsset ? 'artifacts-assets' : 'retention',
      surface: isAsset ? 'assets' : 'archive',
      rule: isAsset ? UNIFIED_RETENTION_RULES.asset : 'retention-aged',
      unit: 'retention-manifest-item',
      archivedAt: textOf(item.archivedAt),
      timestamp: new Date(archivedAtMs).toISOString(),
      timestampSource: 'manifest-archivedAt',
    })
    if (pushed && isAsset) assetsPurge += 1
  }
  // ③ 归档日期目录内条目：日期目录满 N 天才处理其条目；条目自身过期时间优先取保留索引 archivedAt，
  // 否则取条目 lstat mtime（“条目自身时间”口径；目录被后续写入 ⇒ mtime 更新 ⇒ 更保守地保留）。
  const archiveDateDirByDate = new Map(
    (Array.isArray(faces.archiveDateDirs) ? faces.archiveDateDirs : [])
      .filter(isObject)
      .map((row) => [textOf(row.date), row]),
  )
  const retentionIndexMsByPath = new Map()
  for (const item of Array.isArray(faces.retentionItems) ? faces.retentionItems : []) {
    if (!isObject(item)) continue
    const itemPath = posixPathOf(textOf(item.path))
    if (itemPath === '') continue
    retentionIndexMsByPath.set(itemPath, Date.parse(textOf(item.archivedAt)))
  }
  for (const item of Array.isArray(faces.archiveItems) ? faces.archiveItems : []) {
    if (!isObject(item)) continue
    const date = textOf(item.date)
    if (!isDateDirName(date)) continue
    if (!archiveDateDirByDate.has(date)) continue
    if (date > cutoff.cutoffDate) continue // 日期目录未满 N 天 ⇒ 其内条目一律不动（与旧日录口径一致）
    const relPath = posixPathOf(textOf(item.relPath))
    if (relPath === '') continue
    if (!guard(relPath)) continue
    const indexedMs = retentionIndexMsByPath.has(relPath) ? retentionIndexMsByPath.get(relPath) : Number.NaN
    const mtimeMs = Number.isFinite(item.mtimeMs) ? item.mtimeMs : Number.NaN
    const effectiveMs = Number.isFinite(indexedMs) ? indexedMs : mtimeMs
    if (!Number.isFinite(effectiveMs) || effectiveMs > cutoff.cutoffMs) continue
    pushPurge({
      ...item,
      relPath,
      face: 'archive',
      surface: 'archive',
      rule: 'archive-item-expired',
      unit: 'archive-item',
      timestamp: new Date(effectiveMs).toISOString(),
      timestampSource: Number.isFinite(indexedMs) ? 'manifest-archivedAt' : 'mtime',
    })
  }

  // ④ A2/D2：统一保留面（登记表全表面；扫描阶段已做 KEEP/最终产物/引用/映射/hash 最新份保护）——到期即删。
  const unified = isObject(faces.unified) ? faces.unified : {}
  for (const row of Array.isArray(unified.candidates) ? unified.candidates : []) {
    if (!isObject(row)) continue
    pushPurge(row)
  }
  const unifiedProtected = Array.isArray(unified.protected) ? unified.protected : []
  for (const row of unifiedProtected.slice(0, MAX_LIST_ITEMS)) {
    if (isObject(row) && textOf(row.path) !== '') protectedRows.push({ path: textOf(row.path), reason: textOf(row.reason) })
  }

  const archiveBytes = archiveCandidates.reduce((sum, row) => sum + (Number.isFinite(row.bytes) ? row.bytes : 0), 0)
  const unifiedCounts = isObject(unified.counts) ? unified.counts : {}
  const unifiedTotal = isObject(unified.total) ? unified.total : { candidates: 0, files: 0, bytes: 0, journalExpiredLines: 0, truncated: false }
  const bySurface = {}
  for (const row of purgeCandidates) {
    const key = textOf(row.surface) || 'unified'
    bySurface[key] = (bySurface[key] ?? 0) + 1
  }
  return {
    ok: true,
    cutoff,
    archive: { candidates: archiveCandidates, bytes: archiveBytes },
    // A2/D6：会话面排除 ⇒ delegated 恒空（字段保留，兼容既有消费方形状）。
    purge: { candidates: purgeCandidates, delegated: [] },
    unified: { candidates: unified.candidates ?? [], counts: unifiedCounts, total: unifiedTotal, protected: unifiedProtected, journal: unified.journal ?? null },
    // A2：retained.assets = assets 归档件被**保护未删**明细（保护计数；⛔ 非永久保留）。
    retained: { assets: retainedAssets.slice(0, MAX_LIST_ITEMS), unifiedSkipped: 0 },
    protected: protectedRows.slice(0, MAX_LIST_ITEMS),
    counts: {
      faceAssets: (Array.isArray(faces.assets) ? faces.assets : []).length,
      faceArchiveDateDirs: (Array.isArray(faces.archiveDateDirs) ? faces.archiveDateDirs : []).length,
      faceArchiveItems: (Array.isArray(faces.archiveItems) ? faces.archiveItems : []).length,
      faceTrashDateDirs: (Array.isArray(faces.trashDateDirs) ? faces.trashDateDirs : []).length,
      // A2/D6：会话条目不再盘点/委派（恒 0，字段保留兼容）。
      faceTrashSessionItems: 0,
      faceRetentionItems: (Array.isArray(faces.retentionItems) ? faces.retentionItems : []).length,
      archive: archiveCandidates.length,
      purge: purgeCandidates.length,
      purgeDelegated: 0,
      // A2/D4：assets 真删候选数 + 被保护未删数（旧名 retainedAssets 语义已改；⛔ 不再永久保留）。
      assetsPurge,
      retainedAssets: retainedAssets.length,
      retainedUnified: 0,
      protected: protectedRows.length,
      purgeBySurface: bySurface,
      // 统一面计数（逐面）：候选数/文件数/字节/journal 超期行/bySurface。
      unified: {
        candidates: Number.isFinite(unifiedTotal.candidates) ? unifiedTotal.candidates : 0,
        files: Number.isFinite(unifiedTotal.files) ? unifiedTotal.files : 0,
        bytes: Number.isFinite(unifiedTotal.bytes) ? unifiedTotal.bytes : 0,
        journalExpiredLines: Number.isFinite(unifiedTotal.journalExpiredLines) ? unifiedTotal.journalExpiredLines : 0,
        truncated: unifiedTotal.truncated === true,
        bySurface: isObject(unifiedCounts.bySurface) ? { ...unifiedCounts.bySurface } : {},
        byFace: Object.fromEntries(Object.entries(unifiedCounts).map(([key, value]) => [key, isObject(value) ? value : {}])),
      },
    },
    warnings,
  }
}

// ---------------------------------------------------------------------------
// C2：执行（两阶段 + dryRun 清单 + manifest + 审计；⛔ 永不抛）
// ---------------------------------------------------------------------------

/** sha256 + bytes（Buffer/字符串）。 */
function digestOf(buffer) {
  const data = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer), 'utf8')
  return { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length }
}

/** 文件 sha256/bytes（缺失/失败 ⇒ null）。 */
async function digestFile(absPath) {
  try {
    return digestOf(await readFile(absPath))
  } catch {
    return null
  }
}

/**
 * 目录/文件树摘要（path/sha256/bytes 明细，有界）。删除/归档前取证（manifest 依据）。
 * @returns {Promise<{kind:string, files:number, bytes:number, sha256:string|null, entries:object[], truncated:boolean}>}
 */
async function digestTree(absPath) {
  let info
  try {
    info = await lstat(absPath)
  } catch {
    return { kind: 'missing', files: 0, bytes: 0, sha256: null, entries: [], truncated: false }
  }
  if (info.isFile()) {
    const digest = await digestFile(absPath)
    return {
      kind: 'file',
      files: digest === null ? 0 : 1,
      bytes: digest?.bytes ?? 0,
      sha256: digest?.sha256 ?? null,
      entries: digest === null ? [] : [{ path: '', sha256: digest.sha256, bytes: digest.bytes }],
      truncated: false,
    }
  }
  const entries = []
  let bytes = 0
  let truncated = false
  const stack = [{ abs: absPath, rel: '' }]
  while (stack.length > 0) {
    if (entries.length >= MAX_TREE_FILES) {
      truncated = true
      break
    }
    const current = stack.pop()
    let children
    try {
      children = await readdir(current.abs, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      const childRel = current.rel === '' ? child.name : `${current.rel}/${child.name}`
      const childAbs = join(current.abs, child.name)
      if (child.isSymbolicLink()) continue
      if (child.isDirectory()) {
        stack.push({ abs: childAbs, rel: childRel })
        continue
      }
      if (!child.isFile()) continue
      if (entries.length >= MAX_TREE_FILES) {
        truncated = true
        break
      }
      const digest = await digestFile(childAbs)
      if (digest === null) continue
      entries.push({ path: posixPathOf(childRel), sha256: digest.sha256, bytes: digest.bytes })
      bytes += digest.bytes
    }
  }
  entries.sort((left, right) => left.path.localeCompare(right.path))
  const sha256 = entries.length === 0 ? null : digestOf(entries.map((entry) => `${entry.path}:${entry.sha256}`).join('\n')).sha256
  return { kind: 'dir', files: entries.length, bytes, sha256, entries, truncated }
}

/** 原子写 JSON（单源 = atomic-write.js#writeJsonAtomic：唯一临时名+rename+失败清理；
 * 失败 ⇒ 旧错误码 atomic-write-failed，调用方 fail-soft 语义不变）。 */
async function writeJsonAtomic(path, value) {
  try {
    await writeAtomicJsonFile(path, value)
  } catch {
    throw new Error('atomic-write-failed')
  }
}

/** 移动（rename；跨设备回退 copy+unlink 由同工作区保证基本不触发）。 */
async function movePath(from, to) {
  await mkdir(join(to, '..'), { recursive: true })
  try {
    await rename(from, to)
    return { ok: true }
  } catch (error) {
    return { ok: false, code: 'move-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/** 免费目标名（避免重名覆盖）。 */
async function freeNameInDir(dirAbs, baseName) {
  const taken = new Set()
  try {
    for (const entry of await readdir(dirAbs, { withFileTypes: true })) taken.add(entry.name)
  } catch {
    /* 目录不存在 ⇒ 空集 */
  }
  if (!taken.has(baseName)) return baseName
  const index = baseName.lastIndexOf('.')
  const stem = index > 0 ? baseName.slice(0, index) : baseName
  const ext = index > 0 ? baseName.slice(index) : ''
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${stem}-${n}${ext}`
    if (!taken.has(candidate)) return candidate
  }
  return `${stem}-${Date.now().toString(36)}${ext}`
}

/** 递归删除（文件/目录；失败记 error）。 */
async function removePath(absPath) {
  try {
    await rm(absPath, { recursive: true, force: true, maxRetries: 2 })
    return { ok: true }
  } catch (error) {
    return { ok: false, code: 'delete-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 早期环 W [Q15]：`journal.jsonl` 超期行**真删**执行体（原子重写 + 计划后并发变化保护；fail-soft 永不抛）。
 * @param {string} workspace
 * @param {{cutoffMs:number, plan?:object|null}} input `plan` = 扫描阶段 `planJournalPurgeOf` 结果（缺省现场重算）
 */
async function executeJournalPurge(workspace, input = {}) {
  const absPath = join(workspace, posixPathOf(UNIFIED_JOURNAL_LOG_PATH))
  let current = isObject(input.plan) ? input.plan : null
  if (current === null) current = await planJournalPurgeOf(workspace, { cutoffMs: Number.isFinite(input.cutoffMs) ? input.cutoffMs : 0 })
  const base = {
    relPath: posixPathOf(UNIFIED_JOURNAL_LOG_PATH),
    changed: false,
    expiredLines: Number.isFinite(current?.plan?.expiredLines) ? current.plan.expiredLines : 0,
    keptLines: Number.isFinite(current?.plan?.keptLines) ? current.plan.keptLines : 0,
    beforeSha256: current?.beforeSha256 ?? null,
    afterSha256: current?.beforeSha256 ?? null,
    bytes: Number.isFinite(current?.beforeBytes) ? current.beforeBytes : 0,
  }
  if (current?.exists !== true || base.expiredLines === 0) return { ok: true, ...base }
  // 并发保护：重读校验（内容 sha 与计划时一致才重写）。
  let textNow
  try {
    textNow = await readFile(absPath, 'utf8')
  } catch (error) {
    return { ...base, ok: false, code: 'journal-read-failed', message: error instanceof Error ? error.message : String(error) }
  }
  if (digestOf(textNow).sha256 !== base.beforeSha256) {
    return { ...base, ok: false, code: 'journal-changed', message: 'journal.jsonl 在计划后发生变化 ⇒ 本次不重写（下次里程碑重试）' }
  }
  try {
    await writeTextAtomic(absPath, current.plan.keptText)
  } catch (error) {
    return { ...base, ok: false, code: 'journal-rewrite-failed', message: error instanceof Error ? error.message : String(error) }
  }
  const after = digestOf(current.plan.keptText)
  return { ...base, ok: true, changed: true, afterSha256: after.sha256, bytes: after.bytes }
}

/**
 * 写保留索引 manifest（合并 items/runs；items 只保留仍存在的产物）。
 * @param {{workspace:string, doc:object, archiveEntries:object[], purgedPaths:string[], runEntry:object}} input
 */
async function writeRetentionManifest(input) {
  const dir = join(input.workspace, ARTIFACT_RETENTION_DIRNAME)
  const path = join(dir, ARTIFACT_RETENTION_MANIFEST_NAME)
  const purged = new Set((input.purgedPaths ?? []).map(posixPathOf))
  const keepItems = (input.doc.items ?? []).filter((item) => !purged.has(posixPathOf(textOf(item.path))))
  for (const entry of input.archiveEntries ?? []) {
    if (!isObject(entry) || textOf(entry.path) === '') continue
    keepItems.push({
      path: posixPathOf(textOf(entry.path)),
      movedFrom: posixPathOf(textOf(entry.movedFrom)),
      kind: textOf(entry.kind) === 'file' ? 'file' : 'dir',
      sha256: typeof entry.sha256 === 'string' ? entry.sha256 : null,
      bytes: Number.isFinite(entry.bytes) ? entry.bytes : 0,
      files: Number.isFinite(entry.files) ? entry.files : 0,
      archivedAt: textOf(entry.archivedAt),
      face: textOf(entry.face) || 'archive',
    })
  }
  const runs = [...(input.doc.runs ?? []), input.runEntry].slice(-50)
  const doc = {
    schemaVersion: SCHEMA_VERSION,
    writer: WRITER,
    updatedAt: new Date().toISOString(),
    items: keepItems.slice(-2000),
    runs,
  }
  await mkdir(dir, { recursive: true })
  await writeJsonAtomic(path, doc)
  return { path, doc }
}

/**
 * 保留面真删执行体（dryRun 默认 true；永久删除授权=按用户要求口径，⛔ 不弹二次确认）。
 *
 * A2（T-20261201-373）：条目级删除保留索引 item + 归档日录内过期条目（⛔ 不删日期目录，空目录保留）+
 * 登记表全表面到期条目；**会话面排除**（不再盘点/委派回收站会话条目）。A2 起 `assets` 同口径**真删**。
 *
 * @param {{workspace:string, archiveDir?:string, dryRun?:boolean, retentionDays?:number, trigger?:string, milestoneKey?:string,
 *   now?:Date|string|Function, deps?:object}} input
 *   `archiveDir` = settings.archiveDir 归一后的值（早期版本 R9/H2 [R4-07]；缺省 DEFAULT_ARCHIVE_DIR）
 *   deps: `{readState, withState, appendEvent, trace, memoryArchive, protection}`（均可缺省；缺省=不写 state/不审计；
 *   会话执行体注入不再消费 —— A2/D6 会话面排除）
 *   `memoryArchive({workspace,dryRun,retentionDays,trigger,milestoneKey,now})` = 上层注入的 memory 自动归档执行体
 *   （`MemoryService.autoArchive`，早期版本 R3 H5；只移不删）。
 * @returns {Promise<object>}
 */
export async function runArtifactRetention(input = {}) {
  const workspace = textOf(input.workspace)
  // 早期版本 R9/H2 [R4-07]：archiveDir 由调用方按 settings 归一后传入（缺省 DEFAULT_ARCHIVE_DIR；本模块单源归一）。
  const archiveDir = archiveDirNameOf(input.archiveDir)
  const dryRun = input.dryRun !== false
  const trigger = textOf(input.trigger) || 'manual'
  const milestoneKey = textOf(input.milestoneKey)
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const now = nowOf(input.now)
  const runId = `artifact-${now.toISOString().replace(/[:.]/g, '').slice(0, 15)}-${Math.random().toString(36).slice(2, 6)}`
  const base = {
    ok: true,
    dryRun,
    runId,
    workspace,
    archiveDir,
    trigger,
    milestoneKey: milestoneKey === '' ? null : milestoneKey,
    retentionDays: null,
    skipped: null,
    counts: { archive: 0, purge: 0, purgeDelegated: 0, protected: 0, archiveBytes: 0, purgeFiles: 0, purgeBytes: 0, memoryArchived: 0, memorySlices: 0, unifiedCandidates: 0, unifiedFiles: 0, unifiedBytes: 0, journalExpiredLines: 0, journalPurged: false },
    archive: { moved: [], failures: [] },
    purge: { deleted: [], delegated: [], failures: [] },
    protected: [],
    sessions: null,
    manifestPath: null,
    readmePath: null,
    memory: null,
    dryRunPath: null,
    purgeManifestPath: null,
    audit: false,
    stateApplied: false,
    idempotent: false,
    notes: [],
  }
  const result = { ...base }
  try {
    if (workspace === '') return { ...result, ok: false, code: 'artifact-retention/no-workspace' }
    // C2 触发白名单：只里程碑（manual=用户显式整理面板的人工入口）。
    if (!ARTIFACT_RETENTION_TRIGGERS.includes(trigger)) {
      return { ...result, ok: false, code: 'artifact-retention/non-milestone-trigger', message: `trigger 必须是 ${ARTIFACT_RETENTION_TRIGGERS.join('|')} 之一（⛔ 会话激活/子代理通知/每日定时器不得触发产物清理）` }
    }
    if (trigger !== 'manual' && milestoneKey === '') {
      return { ...result, ok: false, code: 'artifact-retention/milestone-key-required', message: '里程碑触发必须带 milestoneKey（同一里程碑幂等一次）' }
    }
    // C1：天数必须合法（非法 ⇒ fail-closed，绝不永久删除）。
    const parsedDays = parseArtifactRetentionDays(input.retentionDays)
    if (parsedDays.ok !== true) {
      return { ...result, ok: false, code: parsedDays.code, message: parsedDays.reason, retentionDays: parsedDays.days }
    }
    result.retentionDays = parsedDays.days
    // 同里程碑幂等一次（只对里程碑 + apply；dryRun 不落 marker，便于预览后真跑）。
    const readStateFn = typeof deps.readState === 'function' ? deps.readState : undefined
    const withStateFn = typeof deps.withState === 'function' ? deps.withState : undefined
    if (trigger !== 'manual' && readStateFn !== undefined) {
      try {
        const state = await readStateFn(workspace)
        const marker = isObject(state?.[ARTIFACT_RETENTION_STATE_KEY]) ? state[ARTIFACT_RETENTION_STATE_KEY] : {}
        const dedupeKeys = isObject(marker.dedupeKeys) ? marker.dedupeKeys : {}
        if (textOf(dedupeKeys[milestoneKey]) !== '') {
          return { ...result, skipped: 'milestone-dedup', counts: { ...result.counts }, notes: ['幂等：同一里程碑已经跑过产物清理（跳过；不重复归档/删除）'] }
        }
      } catch (error) {
        // 早期版本 / v1 兼容退役 R2：schema 闸错误必须 rethrow（⛔ 按「无 marker」继续跑清理）。
        if (isSchemaGateErrorOf(error)) throw error
        /* 读不到 state ⇒ 继续（幂等由后续 marker 兜底），不阻断 */
      }
    }
    // 保护上下文 + 扫描 + 计划。
    // 早期版本 R4：默认保护上下文由 state 现场收集「在飞票/链的 _tmp 产物指针」
    // （非终态票/链 evidence/result/tasks 等稳定字段；终态不保护）；deps.protection 显式注入时优先。
    let protection
    if (isObject(deps.protection)) {
      protection = deps.protection
    } else {
      let stateForProtection = isObject(deps.state) ? deps.state : undefined
      if (stateForProtection === undefined && readStateFn !== undefined) {
        // 早期版本 / v1 兼容退役 R2：schema 闸错误 ⛔ 不得吞成「无保护集」；直接拒绝本次清理（fail-closed）。
        try {
          stateForProtection = await readStateFn(workspace)
        } catch (error) {
          if (isSchemaGateErrorOf(error)) throw error
          stateForProtection = undefined
        }
      }
      const inFlightArtifactPaths = collectInFlightArtifactPathsOf(stateForProtection)
      // 早期环 W [Q15]：未归档 scope / followups 的 evidence 引用（满期也 ⛔ 不删）。
      const evidencePaths = collectEvidenceProtectionPathsOf(stateForProtection)
      // A2/D7：活跃 contextRefs + 在飞票/链存档 id（archive-docs/assets 保护）。
      const contextRefPaths = collectContextRefProtectionPathsOf(stateForProtection)
      const activeArchive = collectActiveArchiveProtectionOf(stateForProtection)
      // A2/D7：registry hash 指针保护 —— 读**原始磁盘 state**（hydration 视图会展开全表丢失 $tableRef）。
      const rawStateForRefs = await readRawStateForProtectionOf(workspace)
      const registryRefPaths = collectRegistryRefPathsOf(rawStateForRefs)
      protection = await protectionContextOf({
        workspace,
        archiveDir,
        ...(inFlightArtifactPaths.length > 0 ? { inFlightArtifactPaths } : {}),
        ...(evidencePaths.length > 0 ? { evidencePaths } : {}),
        ...(contextRefPaths.length > 0 ? { contextRefPaths } : {}),
        ...(activeArchive.files.length > 0 ? { activeArchiveFiles: activeArchive.files } : {}),
        ...(activeArchive.entityIds.length > 0 ? { activeEntityIds: activeArchive.entityIds } : {}),
        ...(registryRefPaths.length > 0 ? { registryRefPaths } : {}),
      })
    }
    const scan = await scanArtifactFaces({
      workspace,
      now,
      archiveDir,
      retentionDays: parsedDays.days,
      protection,
      // C7：回退点保留面的容量上限读 `settings.revertCapacityMb`（缺省 500MB）；
      // 当前环 KEEP 由 `deps.revertState` 显式给出（本模块零账本访问 ⇒ 不从 state 派生、⛔ 不新增账本读取）。
      settings: isObject(deps.settings) ? deps.settings : (isObject(input.settings) ? input.settings : {}),
      revertState: isObject(deps.revertState) ? deps.revertState : (isObject(input.revertState) ? input.revertState : {}),
    })
    if (scan.ok !== true) return { ...result, ok: false, code: scan.code ?? 'artifact-retention/scan-failed' }
    const plan = planArtifactRetention({ retentionDays: parsedDays.days, now, scan, protection })
    result.counts = {
      ...result.counts,
      archive: plan.counts.archive,
      purge: plan.counts.purge,
      purgeDelegated: plan.counts.purgeDelegated ?? 0,
      protected: plan.counts.protected,
      archiveBytes: plan.archive.bytes,
      unifiedCandidates: plan.counts.unified?.candidates ?? 0,
      unifiedFiles: plan.counts.unified?.files ?? 0,
      unifiedBytes: plan.counts.unified?.bytes ?? 0,
      journalExpiredLines: plan.counts.unified?.journalExpiredLines ?? 0,
      // A2/D4：assets 真删候选数 + 被保护未删数（旧名 retainedAssets 语义已改；⛔ 不再永久保留）。
      assetsPurge: plan.counts.assetsPurge ?? 0,
      retainedAssets: plan.counts.retainedAssets ?? 0,
      retainedUnified: plan.counts.retainedUnified ?? 0,
    }
    result.unifiedCounts = plan.counts.unified ?? null
    // C8b（T-20261205-605）：回退点面的**当前环 KEEP 实测计数**（见 `scanRevertRetentionUnified` 的 `revert` 段）
    // 单独透出到运行报告 ⇒ 生产上可一眼核对「KEEP 输入来自哪条真实在飞链、钉住了几个单元」，⛔ 只存在于 manifest。
    // 注意：本面删除由 `revert-retention.js#runRevertRetention` 执行，统一 purge 恒跳过（见 `unifiedFaceProtectedReasonOf`）。
    result.revertUnified = isObject(plan.counts?.unified?.byFace?.revert) ? plan.counts.unified.byFace.revert : null
    result.journal = plan.unified?.journal ?? null
    // A2/D4：assets 归档件被保护未删明细（保护计数；⛔ 非永久保留）。
    result.retained = plan.retained ?? { assets: [], unifiedSkipped: 0 }
    if (result.counts.assetsPurge > 0) {
      result.notes.push(`A2：assets 面满 ${parsedDays.days} 天真删候选 ${result.counts.assetsPurge} 项（取消永久保留；不再 stage A 搬移；保留索引 manifest.json 受保护）`)
    }
    if (result.counts.retainedAssets > 0) {
      result.notes.push(`A2：assets 归档件被保护未删 ${result.counts.retainedAssets} 项（活跃引用/在飞 id 等；⛔ 非永久保留，保护解除后满期照删）`)
    }
    // W：cutoff（now − retentionDays）暴露给调用方/审计（dryRun 统计与报告引用）。
    result.cutoff = plan.cutoff ?? null
    result.protected = plan.protected
    // 早期版本 R4：在飞票/链产物指针保护计数（审计可读）。
    result.inFlightProtected = plan.protected.filter((row) => row.reason === IN_FLIGHT_ARTIFACT_PROTECTED_REASON).length
    if (result.inFlightProtected > 0) result.notes.push(`在飞票/链产物指针保护 ${result.inFlightProtected} 项（⛔ 不归档/不删除；followup F-C-20261119-032-19）`)
    const publicCandidate = (row) => ({
      path: row.relPath,
      kind: row.kind,
      face: row.face,
      rule: row.rule,
      ...(textOf(row.unit) !== '' ? { unit: row.unit } : {}),
      ...(textOf(row.delegate) !== '' ? { delegate: row.delegate } : {}),
      ...(textOf(row.timestamp) !== '' ? { timestamp: row.timestamp } : {}),
      ...(textOf(row.timestampSource) !== '' ? { timestampSource: row.timestampSource } : {}),
      ...(Number.isFinite(row.bytes) ? { bytes: row.bytes } : {}),
      ...(Number.isFinite(row.mtimeMs) ? { mtime: new Date(row.mtimeMs).toISOString() } : {}),
    })
    result.archive.moved = plan.archive.candidates.slice(0, MAX_LIST_ITEMS).map(publicCandidate)
    result.purge.deleted = plan.purge.candidates.slice(0, MAX_LIST_ITEMS).map(publicCandidate)
    // A2/D6：会话面排除 —— 不再盘点/委派回收站会话条目（`purge.delegated` 恒空；会话归 DSH / 既有第④步通路）。
    result.purge.delegated = []
    // A2/D6：会话执行体注入不再被消费（会话面从本模块保留期登记表排除；result.sessions 保留 null 形状）。


    // 早期版本 R3：**memory 过期内容自动按天切片归档**（同本里程碑机制触发）。
    // ⛔ 不另造第二套清理机制：本模块只做编排/审计，真正移动由上层注入的 `MemoryService.autoArchive` 执行
    // （按天切片 `.superagent/memory/归档/<date>/` + README/manifest；**只移不删**、无删除路径、不需逐次批准）。
    // dryRun 与 apply 都调用（dryRun 时执行体只出计划零写入）；注入缺失 ⇒ 如实 skipped（fail-soft，不阻断其它步骤）。
    const memoryArchive = typeof deps.memoryArchive === 'function' ? deps.memoryArchive : undefined
    const memoryParams = { workspace, dryRun, retentionDays: parsedDays.days, trigger, milestoneKey: result.milestoneKey, now }
    const runMemoryArchive = async () => {
      if (memoryArchive === undefined) {
        result.memory = { ok: false, code: 'memory-archive-unwired' }
        result.notes.push('memoryArchive 未注入 ⇒ memory 自动归档由上层接线负责（本模块只声明接线点）')
        return result.memory
      }
      try {
        const outcome = await memoryArchive(memoryParams)
        result.memory = isObject(outcome) ? outcome : { ok: false, code: 'memory-archive-invalid-result' }
      } catch (error) {
        result.memory = { ok: false, code: 'memory-archive-failed', message: error instanceof Error ? error.message : String(error) }
      }
      result.counts.memoryArchived = Number.isFinite(result.memory?.movedBlocks) ? result.memory.movedBlocks : 0
      result.counts.memorySlices = Array.isArray(result.memory?.slices) ? result.memory.slices.length : 0
      if (result.memory?.ok === false) result.notes.push(`memory 自动归档失败（fail-soft）: ${result.memory.code ?? 'unknown'}`)
      return result.memory
    }

    if (dryRun === true) {
      result.notes.push('dryRun：只出清单，零写入（apply 传 dryRun:false；由里程碑管道自动执行）')
      result.notes.push(`条目级：只删「条目」（归档日录条目/保留索引项/登记表各面）；⛔ 不删日期目录（空目录保留）；会话面已排除（会话归 DSH）`)
      result.notes.push(`统一保留面（A2 登记表 ${RETENTION_SURFACES.length} 面）：到期候选 ${result.counts.unifiedCandidates} 项 / ${result.counts.unifiedFiles} 文件 / ${result.counts.unifiedBytes} bytes；journal 超期行 ${result.counts.journalExpiredLines}（KEEP 清单 + 最终产物例外 + 引用保护不删）`)
      // C7：回退点保留面读数（三重上限 + 引用计数 + 当前环 KEEP；dryRun 只出清单、零删除）。
      const revertPart = isObject(plan.counts.unified?.revert) ? plan.counts.unified.revert : null
      if (revertPart !== null) {
        result.notes.push(`回退点保留面（revert）：单元 ${revertPart.units ?? 0} / blob ${revertPart.blobs ?? 0}；候选单元 ${revertPart.unitCandidates ?? 0} + 引用归零 blob ${revertPart.blobCandidates ?? 0}；保护单元 ${revertPart.protectedUnits ?? 0}（三重上限：30 天 + 每链 ${REVERT_KEEP_RINGS_PER_CHAIN} 环 + 总容量 settings.${REVERT_CAPACITY_SETTING_KEY}=${revertPart.capacityMb ?? '?'}MB，超限最旧先删；当前环 KEEP；⛔ 无定时器）`)
      }
      // A2/D4：assets 取消永久保留（满 N 天真删）；历史归档件同样可删。
      result.notes.push(`assets 面（A2）：满 ${parsedDays.days} 天**条目级真删**（mtime 严格早于 cutoff；取消永久保留、不再 stage A 搬移；保留索引 manifest.json 受保护）；本次候选 ${result.counts.assetsPurge} 项`)
      await runMemoryArchive()
      result.idempotent = plan.counts.archive === 0 && plan.counts.purge === 0 && (Number.isFinite(result.counts.memoryArchived) ? result.counts.memoryArchived === 0 : true)
      trace(`artifact retention dryRun: archive=${plan.counts.archive} purge=${plan.counts.purge} assets=${result.counts.assetsPurge} protected=${plan.counts.protected} unified=${result.counts.unifiedCandidates} journal=${result.counts.journalExpiredLines} memory=${result.counts.memoryArchived}`)
      return result
    }

    // A2/D6：会话执行体注入已不再消费（会话面从保留期登记表排除；result.sessions 保留 null 形状）。
    // ---------------- apply：先落 dryRun 清单，再归档（A2 起恒空），再永久删除 ----------------
    const rootDir = join(workspace, ARTIFACT_RETENTION_DIRNAME)
    const auditDir = join(rootDir, ARTIFACT_RETENTION_AUDIT_DIRNAME)
    const dateDir = join(rootDir, localDateOf(now))
    await mkdir(auditDir, { recursive: true })
    // A2：stage A 搬移退役 ⇒ 无归档候选时不再创建保留根日期目录（避免空目录累积）。
    if (plan.archive.candidates.length > 0) await mkdir(dateDir, { recursive: true })
    // ① 删除前 dryRun 清单落盘（path/kind/face/rule；取证依据）。
    const dryRunPath = join(auditDir, `dry-run-${runId}.json`)
    await writeJsonAtomic(dryRunPath, {
      schemaVersion: SCHEMA_VERSION,
      writer: WRITER,
      runId,
      at: now.toISOString(),
      trigger,
      milestoneKey: result.milestoneKey,
      retentionDays: parsedDays.days,
      cutoff: plan.cutoff,
      stage: 'pre-delete',
      archive: plan.archive.candidates.map(publicCandidate),
      purge: plan.purge.candidates.map(publicCandidate),
      // 早期版本 R8 [H1]：回收站会话条目=委派 session-cleanup purge（本模块零删除；清单留作前后对照证据）。
      delegated: plan.purge.delegated.map(publicCandidate),
      protected: plan.protected,
      // 早期版本 D1：assets 归档件/保留索引项 = 只移不删（⛔ 不在 purge 清单；保留证据可审计）。
      retained: plan.retained ?? { assets: [], unifiedSkipped: 0 },
    })
    result.dryRunPath = relPathOf(workspace, dryRunPath)
    // ② stage A：产物归档（老化起点；manifest 记 archivedAt）。
    const archiveEntries = []
    const movedAbs = []
    for (const candidate of plan.archive.candidates) {
      if (candidate.absPath === undefined || relPathOf(workspace, candidate.absPath) === '') continue
      const digest = await digestTree(candidate.absPath)
      const targetName = await freeNameInDir(dateDir, candidate.absPath.split(/[\\/]/).pop() ?? 'artifact')
      const target = join(dateDir, targetName)
      const moved = await movePath(candidate.absPath, target)
      if (moved.ok !== true) {
        result.archive.failures.push({ path: candidate.relPath, code: moved.code ?? 'move-failed', message: moved.message ?? '' })
        continue
      }
      const relTarget = relPathOf(workspace, target)
      archiveEntries.push({
        path: relTarget,
        movedFrom: candidate.relPath,
        kind: candidate.kind,
        sha256: digest.sha256,
        bytes: digest.bytes,
        files: digest.files,
        archivedAt: now.toISOString(),
        face: candidate.face,
        truncated: digest.truncated === true,
      })
      movedAbs.push(target)
    }
    result.archive.moved = archiveEntries.map((entry) => ({
      path: entry.path,
      movedFrom: entry.movedFrom,
      sha256: entry.sha256,
      bytes: entry.bytes,
      files: entry.files,
    }))
    result.counts.archive = archiveEntries.length
    result.counts.archiveBytes = archiveEntries.reduce((sum, entry) => sum + entry.bytes, 0)
    if (archiveEntries.length > 0) {
      // 早期版本 D1：assets 归档 = 只移不删（满 N 天当天不动、次日移入保留根；⛔ 不退化为两阶段 2N 天）。
      result.notes.push(`assets 只移不删（D1）：本次归档 ${archiveEntries.length} 项（按天判定、满 N 天当天不动次日移入保留根；归档件/保留索引项 ⛔ 不进永久删除阶段）`)
    }
    // 早期版本 R3 [H5]：归档日期目录保留 README（只移不删 + 回退指引；主 manifest 仍由保留索引承担）。
    if (archiveEntries.length > 0) {
      try {
        const readmePath = join(dateDir, 'README.md')
        let existingReadme = ''
        try {
          existingReadme = await readFile(readmePath, 'utf8')
        } catch {
          existingReadme = ''
        }
        // 早期版本 R8 [H1]：口径文字统一为「超期条目自动清理；目录结构保留」（用户裁定 + lead Q3）。
        const principle = '只移不删：归档产物原样保存在本日期目录，需要时从本目录移回原路径。超期清理=**条目级**：保留索引按 archivedAt、归档日录按条目自身时间满 N 天后**逐条**永久删除（用户已授权自动清理、不弹确认；⛔ 不删日期目录，空目录保留）；会话回收站条目由 session-cleanup purge 按条目删除（手动 purge 仍需二次确认）。'
        const head = existingReadme.trim() === ''
          ? [`# 产物归档 ${localDateOf(now)}`, '', `- 归档时间：${now.toISOString()}`, `- 触发：${trigger}${result.milestoneKey === null ? '' : `（里程碑 ${result.milestoneKey}）`}`, `- 保留天数：${parsedDays.days}（截止日期 ${plan.cutoff.cutoffDate}；按天判定、次日执行）`, `- 原则：${principle}`, ''].join('\n')
          : existingReadme
        const section = [
          `## 追加 ${now.toISOString()}`,
          '',
          `- 触发：${trigger}${result.milestoneKey === null ? '' : `（里程碑 ${result.milestoneKey}）`}`,
          ...archiveEntries.map((entry) => `- ${entry.movedFrom} → ${entry.path}（${entry.kind} / ${entry.bytes} bytes / sha256 ${entry.sha256 ?? '—'}）`),
          '',
        ].join('\n')
        await writeFile(readmePath, `${head.replace(/\s+$/, '')}\n\n${section}`, 'utf8')
        result.readmePath = relPathOf(workspace, readmePath)
      } catch {
        result.notes.push('产物归档 README 写入失败（fail-soft；归档本身已完成）')
      }
    }
    // ②b 早期版本 R3 [H5]：memory 过期内容自动按天切片归档（只移不删；复用本里程碑执行序）。
    await runMemoryArchive()
    // ③ stage B：条目级永久删除（保留索引老化项 + 归档日录内过期条目）；每条先取证再删。
    // 早期版本 R8 [H1]：⛔ 不删整个日期目录（执行期二次守卫：日期目录本身入候选 ⇒ 拒删并记失败）；
    // 回收站会话条目 ⛔ 不在本循环（委派 session-cleanup purge，见 result.purge.delegated）。
    const purgedPaths = []
    const purgeEntries = []
    for (const candidate of plan.purge.candidates) {
      const absPath = candidate.absPath !== undefined && candidate.absPath !== '' ? candidate.absPath : join(workspace, candidate.relPath)
      const relPath = relPathOf(workspace, absPath)
      // H1 硬守卫：归档/回收站日期目录本身**永不可**作为删除单元（空目录保留口径）。
      const dateDirPattern = new RegExp(`^${posixPathOf(LEDGER_ARCHIVE_DIRNAME)}/\\d{4}-\\d{2}-\\d{2}$|^${posixPathOf(ARTIFACT_TRASH_DIRNAME)}/\\d{4}-\\d{2}-\\d{2}$`)
      if (dateDirPattern.test(posixPathOf(relPath)) || dateDirPattern.test(posixPathOf(candidate.relPath))) {
        result.purge.failures.push({ path: candidate.relPath, code: 'date-dir-delete-refused', message: '条目级删除口径：⛔ 不删整个日期目录（空目录保留）' })
        continue
      }
      // 执行期二次保护：tmp 面用统一 tmp 保护（KEEP/最终产物/引用/当前批/活文件）；
      // 其余面用统一 face 保护（KEEP/保留索引/引用/映射/hash 最新份/活跃 id）。
      // ⚠ compress-fallback 日期归档面在 tmp 根下但由专用面判龄，⛔ 不套 tmp 的「日期归档面不触碰」保护。
      // ⚠ C8b（T-20261205-605）：**回退点面（`.superagent/revert/**`）不在通用规则范畴** —— 它的候选由
      //   `scanRevertRetentionUnified` 按 `revert-retention.js#planRevertRetentionOf` 判好（三重上限 + 当前环 KEEP +
      //   blob 引用计数），而通用规则（活文件 KEEP / 在飞产物指针 / 活跃存档 id…）**不是同一张表**；
      //   实测（生产装配 + 真实在飞链）通用规则会把剩下的候选以 `protected-at-exec` 整面拒掉 ⇒ 本面在此跳过。
      const isTmpCandidate = textOf(candidate.face) === 'tmp'
        || (textOf(candidate.face) !== 'compress-fallback' && tmpRootOfPath(relPath) !== '')
      const isRevertCandidate = samePathOrChild(posixPathOf(relPath), REVERT_RETENTION_ROOT_REL)
      const execReason = isRevertCandidate
        ? ''
        : (isTmpCandidate ? unifiedTmpProtectedReasonOf(relPath, protection) : unifiedFaceProtectedReasonOf(relPath, protection))
      if (relPath === '' || execReason !== '') {
        result.purge.failures.push({ path: candidate.relPath, code: 'protected-at-exec', message: `执行期二次保护命中（${execReason || 'empty-path'}；跳过）` })
        continue
      }
      const digest = await digestTree(absPath)
      if (digest.kind === 'missing') {
        purgedPaths.push(candidate.relPath)
        continue
      }
      const removed = await removePath(absPath)
      if (removed.ok !== true) {
        result.purge.failures.push({ path: candidate.relPath, code: removed.code ?? 'delete-failed', message: removed.message ?? '' })
        continue
      }
      purgedPaths.push(candidate.relPath)
      purgeEntries.push({
        path: candidate.relPath,
        kind: digest.kind,
        face: candidate.face,
        // A2/D2：保留面登记表 id（manifest/事件逐面审计；字段只增）。
        ...(textOf(candidate.surface) !== '' ? { surface: candidate.surface } : {}),
        rule: candidate.rule,
        ...(textOf(candidate.unit) !== '' ? { unit: candidate.unit } : {}),
        ...(textOf(candidate.timestamp) !== '' ? { timestamp: candidate.timestamp } : {}),
        ...(textOf(candidate.timestampSource) !== '' ? { timestampSource: candidate.timestampSource } : {}),
        sha256: digest.sha256,
        bytes: digest.bytes,
        files: digest.files,
        filesTruncated: digest.truncated === true,
        entries: digest.entries.slice(0, MAX_LIST_ITEMS),
      })
    }
    result.purge.deleted = purgeEntries.map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      face: entry.face,
      ...(entry.unit !== undefined ? { unit: entry.unit } : {}),
      sha256: entry.sha256,
      bytes: entry.bytes,
      files: entry.files,
    }))
    result.counts.purge = purgeEntries.length
    result.counts.purgeFiles = purgeEntries.reduce((sum, entry) => sum + entry.files, 0)
    result.counts.purgeBytes = purgeEntries.reduce((sum, entry) => sum + entry.bytes, 0)
    // ③b 早期环 W [Q15]：`journal.jsonl` 超期行**真删**（原子重写 + 并发保护；unified.journal 计划来自扫描面）。
    const journalRun = await executeJournalPurge(workspace, { cutoffMs: plan.cutoff.cutoffMs, plan: plan.unified?.journal ?? null })
    result.journal = journalRun
    result.counts.journalPurged = journalRun.changed === true
    if (journalRun.ok !== true) result.notes.push(`journal 行清理失败（fail-soft）: ${journalRun.code ?? 'unknown'}`)
    // ④ 删除 manifest（path/sha256/bytes）+ 老化索引 manifest。
    const purgeManifestPath = join(auditDir, `purge-manifest-${runId}.json`)
    const runEntry = {
      runId,
      at: now.toISOString(),
      trigger,
      milestoneKey: result.milestoneKey,
      retentionDays: parsedDays.days,
      cutoff: plan.cutoff,
      archived: archiveEntries.length,
      purged: purgeEntries.length,
      protected: plan.protected.length,
      // 早期版本 D1：assets 只移不删面计数（保留而未删；run 摘要可审计）。
      retainedAssets: plan.counts.retainedAssets ?? 0,
      retainedUnified: plan.counts.retainedUnified ?? 0,
      unified: { ...(plan.counts.unified ?? {}) },
      journal: { expiredLines: journalRun.expiredLines ?? 0, changed: journalRun.changed === true },
    }
    await writeJsonAtomic(purgeManifestPath, {
      schemaVersion: SCHEMA_VERSION,
      writer: WRITER,
      kind: 'artifact-retention-purge',
      runId,
      at: now.toISOString(),
      // A2 条目级 + 取消 assets 永久保留口径（⛔ 不删日期目录；会话面已排除；归档 README/manifest 满期同样真删）。
      reason: `按条目永久删除满 ${parsedDays.days} 天的归档条目/保留索引项/登记表保留面产物（用户授权自动清理、无二次确认弹窗；⛔ 不删日期目录；**assets 不再永久保留（A2）**；含归档 README/manifest、回收站非会话条目、audit/logs/cache、context/artifacts/cache/compress-fallback 日期目录；会话面排除）`,
      cutoff: plan.cutoff,
      // 明细上限：超大面（`_tmp` 数万文件）只落前 N 条明细 + 完整计数（防 manifest 失控；⛔ 不丢数量）。
      items: purgeEntries.slice(0, UNIFIED_MANIFEST_DIGESTS_MAX),
      itemsTruncated: purgeEntries.length > UNIFIED_MANIFEST_DIGESTS_MAX,
      counts: { ...result.counts },
      retained: plan.retained ?? { assets: [], unifiedSkipped: 0 },
      unified: { ...(plan.counts.unified ?? {}), journal: { expiredLines: journalRun.expiredLines ?? 0, changed: journalRun.changed === true, beforeSha256: journalRun.beforeSha256 ?? null, afterSha256: journalRun.afterSha256 ?? null } },
      // A2/D6：会话面排除 ⇒ 委派清单恒空（字段保留兼容）。
      delegated: [],
      failed: result.purge.failures,
    })
    result.purgeManifestPath = relPathOf(workspace, purgeManifestPath)
    let manifestWritten = false
    try {
      const written = await writeRetentionManifest({
        workspace,
        doc: scan.retentionManifest?.doc ?? { items: [], runs: [] },
        archiveEntries,
        purgedPaths,
        runEntry,
      })
      manifestWritten = true
      result.manifestPath = relPathOf(workspace, written.path)
    } catch (error) {
      result.archive.failures.push({ code: 'manifest-write-failed', message: error instanceof Error ? error.message : String(error) })
    }
    // ⑤ 审计事件（fail-soft：失败不否定已完成的删除，但如实标 audit:false）。
    if (typeof deps.appendEvent === 'function') {
      try {
        await deps.appendEvent(workspace, {
          kind: ARTIFACT_RETENTION_EVENT,
          runId,
          trigger,
          milestoneKey: result.milestoneKey,
          retentionDays: parsedDays.days,
          cutoff: plan.cutoff,
          counts: { ...result.counts },
          // 早期环 W [Q15]：统一保留期真删面逐面计数 + journal 行级结果（字段只增不改）。
          unified: { ...(plan.counts.unified ?? {}), journal: { expiredLines: journalRun.expiredLines ?? 0, keptLines: journalRun.keptLines ?? 0, changed: journalRun.changed === true, beforeSha256: journalRun.beforeSha256 ?? null, afterSha256: journalRun.afterSha256 ?? null } },
          archive: archiveEntries.slice(0, 50).map((entry) => ({ path: entry.path, movedFrom: entry.movedFrom, sha256: entry.sha256, bytes: entry.bytes })),
          // 早期版本 R8 [H1]：purge 条目附带 unit/rule（条目级口径可审计）；A2 起附 `surface`（登记表面 id）。
          purge: purgeEntries.slice(0, 100).map((entry) => ({ path: entry.path, sha256: entry.sha256, bytes: entry.bytes, files: entry.files, ...(entry.unit === undefined ? {} : { unit: entry.unit }), ...(entry.rule === undefined ? {} : { rule: entry.rule }), ...(entry.surface === undefined ? {} : { surface: entry.surface }) })),
          // A2/D6：会话面排除 ⇒ purgeDelegated 恒空；sessions 恒 null（字段保留形状兼容）。
          purgeDelegated: [],
          protected: plan.protected.slice(0, 50),
          sessions: null,
          dryRunPath: result.dryRunPath,
          purgeManifestPath: result.purgeManifestPath,
          manifestPath: result.manifestPath,
          at: now.toISOString(),
        })
        result.audit = true
      } catch {
        result.audit = false
      }
    }
    // ⑥ state 指针（幂等 marker + 最近运行摘要；⛔ 不手改 state 文件）。
    if (withStateFn !== undefined) {
      try {
        const at = now.toISOString()
        await withStateFn(workspace, (state) => {
          const current = isObject(state[ARTIFACT_RETENTION_STATE_KEY]) ? state[ARTIFACT_RETENTION_STATE_KEY] : {}
          const dedupeKeys = { ...(isObject(current.dedupeKeys) ? current.dedupeKeys : {}) }
          if (trigger !== 'manual' && result.milestoneKey !== null) dedupeKeys[result.milestoneKey] = at
          const keys = Object.keys(dedupeKeys).slice(-ARTIFACT_RETENTION_DEDUPE_CAP)
          const dedupe = {}
          for (const key of keys) dedupe[key] = dedupeKeys[key]
          const runs = [...(Array.isArray(current.runs) ? current.runs : []), {
            runId,
            at,
            trigger,
            milestoneKey: result.milestoneKey,
            retentionDays: parsedDays.days,
            archived: archiveEntries.length,
            purged: purgeEntries.length,
            protected: plan.protected.length,
            unifiedCandidates: Number.isFinite(result.counts.unifiedCandidates) ? result.counts.unifiedCandidates : 0,
            unifiedFiles: Number.isFinite(result.counts.unifiedFiles) ? result.counts.unifiedFiles : 0,
            unifiedBytes: Number.isFinite(result.counts.unifiedBytes) ? result.counts.unifiedBytes : 0,
            journalExpiredLines: Number.isFinite(result.counts.journalExpiredLines) ? result.counts.journalExpiredLines : 0,
            dryRun: false,
            manifestPath: result.manifestPath,
            purgeManifestPath: result.purgeManifestPath,
          }].slice(-ARTIFACT_RETENTION_RUNS_CAP)
          state[ARTIFACT_RETENTION_STATE_KEY] = {
            schemaVersion: SCHEMA_VERSION,
            dedupeKeys: dedupe,
            runs,
            lastRun: runs[runs.length - 1] ?? null,
            updatedAt: at,
          }
          return true
        })
        result.stateApplied = true
      } catch (error) {
        trace(`artifact retention state marker failed (fail-soft): ${String(error)}`)
      }
    }
    result.manifestWritten = manifestWritten
    // A2/D6：会话面排除 ⇒ idempotent 只看归档/删除条目（archive 恒 0；memory 归档另有计数）。
    result.idempotent = archiveEntries.length === 0 && purgeEntries.length === 0
    if (result.idempotent) result.notes.push('幂等：无可归档/可删除产物（已处理或未到保留期）')
    result.ok = result.archive.failures.length === 0 && result.purge.failures.length === 0
    if (result.archive.failures.length > 0 || result.purge.failures.length > 0) {
      result.code = result.purge.failures[0]?.code ?? result.archive.failures[0]?.code ?? 'artifact-retention/partial-failure'
      result.message = `${result.archive.failures.length + result.purge.failures.length} 个失败（账本/产物未被破坏；明细见 failures）`
    }
    trace(`artifact retention apply: archived=${archiveEntries.length} purged=${purgeEntries.length} protected=${plan.protected.length} audit=${result.audit} state=${result.stateApplied}`)
    return result
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 降级成 artifact-retention/internal）。
    if (isSchemaGateErrorOf(error)) {
      return {
        ...result,
        ok: false,
        code: error.code,
        message: error instanceof Error ? error.message : String(error),
        ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
        ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
        schemaVersion: error.schemaVersion ?? null,
        reason: error.reason ?? null,
      }
    }
    return { ...result, ok: false, code: 'artifact-retention/internal', message: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// C4：面板只读视图（一行「归档后 N 天清理」+ 可改天数）
// ---------------------------------------------------------------------------

/** 最近一次运行摘要（state 指针；缺失 ⇒ null，不伪造）。 */
function lastArtifactRetentionRunOf(state) {
  const marker = isObject(state?.[ARTIFACT_RETENTION_STATE_KEY]) ? state[ARTIFACT_RETENTION_STATE_KEY] : {}
  const lastRun = isObject(marker.lastRun) ? marker.lastRun : null
  if (lastRun === null) return null
  return {
    runId: textOf(lastRun.runId) || null,
    at: textOf(lastRun.at) || null,
    withDays: Number.isInteger(lastRun.retentionDays) ? lastRun.retentionDays : null,
    archived: Number.isFinite(lastRun.archived) ? lastRun.archived : 0,
    purged: Number.isFinite(lastRun.purged) ? lastRun.purged : 0,
    trigger: textOf(lastRun.trigger) || null,
    manifestPath: textOf(lastRun.manifestPath) || null,
    purgeManifestPath: textOf(lastRun.purgeManifestPath) || null,
  }
}

/**
 * 面板视图（C4）：一行「归档后 N 天清理」+ 可改天数（客户端经 settings API 即时生效，无需重启；
 * ⛔ 无「立即清理」按钮/动作）。
 *
 * @param {{settings?:object, ignored?:string[], state?:object}} input
 */
export function artifactRetentionViewOf(input = {}) {
  const resolved = resolveArtifactRetentionDays(input.settings, Array.isArray(input.ignored) ? input.ignored : [])
  const days = resolved.ok === true ? resolved.days : resolved.days
  return {
    settingKey: ARTIFACT_RETENTION_SETTING_KEY,
    days,
    defaultDays: ARTIFACT_RETENTION_DEFAULT_DAYS,
    minDays: ARTIFACT_RETENTION_MIN_DAYS,
    maxDays: ARTIFACT_RETENTION_MAX_DAYS,
    editable: true,
    effective: resolved.ok === true,
    invalid: resolved.invalid === true,
    ...(resolved.ok === true ? {} : { invalidReason: resolved.reason }),
    // A2/D2：面板一行 = 统一保留面真删（assets 取消永久保留；会话面排除）。
    line: `运行时产物与存档保留 ${days} 天后按条目真删（assets 不再永久保留；会话面已排除）`,
    hint: `统一保留面（A2 登记表 ${RETENTION_SURFACES.length} 面）：① **到期条目真删**——tmp 双路径（\`_tmp\` + \`${TMP_DIR}\`；\`dist\`=最终产物例外）、\`${SUPERAGENT_DIR}/归档\` 条目（⛔ 不删日期目录/空目录）、artifacts 四面（assets / archive-docs / old-versions / legacy-archive；**assets 不再是永久保留**）、context 导出、state-backups（30 天 + 最近 5 份 + 最新 1 份保护）、registry-cache（被 state hash 指针引用文件保护）、reports、audit 清单、compress-fallback/归档（按日期目录名判龄）、backup/manual、memory·prompts 归档子目录、回收站非会话产物、events/journal 行级（events 行执行为 ledger-archive；journal 为本模块）——满 ${days} 天按条目真删（删前 dryRun 清单 + purge manifest(path/sha256/bytes) + 审计事件）；② **KEEP（⛔ 不删）**——state/settings/公告/notes/notices/context-tasks/events·journal 文件本体、memory·prompts **当前文件**、保留索引主文件 \`${ARTIFACT_RETENTION_DIRNAME}/manifest.json\`；③ **保护项**——活跃票链指针与存档 id、未归档 scope/followups evidence、**contextRefs 活跃引用**、context 映射表非 archived 任务指针、registry hash 指针、state-backups 最新 5 份、测试引用证据、当前批、活文件、日期目录结构；④ **会话面排除**——回收站会话条目归 DSH/session-cleanup，本模块不再盘点/委派。只里程碑触发，无「立即清理」按钮；20min 自检只提示不执行（距上次清理 > 7 天且轻量读数发现超期候选时追加一行提示，⛔ 不自执行清理）。`,
    facets: [...ARTIFACT_RETENTION_FACES],
    lastRun: lastArtifactRetentionRunOf(input.state),
  }
}
