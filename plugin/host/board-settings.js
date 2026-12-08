/**
 * board-settings.js — 看板设置层（S14 拆分自 board.js）。
 *
 * 承载 board.js 的 settings 职责 与**最底层原语**：
 *  - 设置 schema：BOARD_ACTIONS / DEFAULT_SETTINGS / NON_SCHEMA_SETTING_KEYS / SETTINGS_RULES
 *  - 校验/合并/持久化：validateSetting / mergeSettings / loadSettings / saveSettings / settingsPathOf / mirrorMaxConcurrent
 *  - 原语（供 board-snapshot.js / board-http.js 复用，单一来源）：
 *    isObject / fail（BoardError 工厂）/ messageOf / codeOf / nowOf / workspacePathOf / writeJsonAtomic
 *    / ruleOf / perSessionConcurrencyReadingOf
 *
 * 拆分口径（S14 R2）：**纯移动**——函数体逐字节原样；唯一改动是被兄弟块引用的内部名字加 `export`。
 * 公开契约不变：`board.js` 仍是聚合根，同名 re-export 这些名字（既有调用方零改动）。
 *
 * 设计约束（继承）：零 `@deepseek-ai/*` import；只 `node:*` + 本地 host 模块。
 *
 * @module dsh-fwsupreagent/host/board-settings
 */

import { copyFile, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ARTIFACT_RETENTION_DEFAULT_DAYS, ARTIFACT_RETENTION_MAX_DAYS, ARTIFACT_RETENTION_MIN_DAYS } from './artifact-retention.js'
// C7（T-20261204-595）：回退点保留面的总容量上限 —— 唯一允许新增的设置键 `revertCapacityMb`
// （默认/范围/解析单源在 `revert-retention.js`，⛔ 本文件不写第二份字面量）。
import {
  REVERT_CAPACITY_DEFAULT_MB,
  REVERT_CAPACITY_MAX_MB,
  REVERT_CAPACITY_MIN_MB,
  REVERT_CAPACITY_SETTING_KEY,
  REVERT_KEEP_RINGS_PER_CHAIN,
} from './revert-retention.js'
import { DEFAULT_ARCHIVE_DIR, SUPERAGENT_DIR, resolveWorkspacePath } from './workspace-root.js'
import { MEMORY_OVERRIDE_MAX_BYTES, MEMORY_RATIO_CRITICAL_DEFAULT, MEMORY_RATIO_MAX, MEMORY_RATIO_MIN, MEMORY_RATIO_WARN_DEFAULT } from './memory-watch.js'
import { MANAGER_CONTEXT_GUARD_DEFAULTS, MANAGER_CONTEXT_GUARD_RATIO_RANGE } from './manager-context-guard.js'
import { DEFAULT_ANNOUNCEMENT_PATH } from './announcement.js'
import { PROMPT_LAYERS_BUDGET_LIMITS } from './prompt-budget.js'
import { DEFAULT_MAX_CONCURRENT_PER_LEAD, sessionConcurrencyReading } from './concurrency.js'

const MANAGER_CONTEXT_CHECKPOINT_RATIO_DEFAULT = MANAGER_CONTEXT_GUARD_DEFAULTS.checkpointRatio
/** G2b-1：总管上下文换人阈值默认值（= guard 默认对，单一来源）。 */
const MANAGER_CONTEXT_ROTATE_RATIO_DEFAULT = MANAGER_CONTEXT_GUARD_DEFAULTS.rotateRatio
/** G2b-1：两键合法范围（= guard 消费端回退范围，单一来源）。 */
const MANAGER_CONTEXT_RATIO_MIN = MANAGER_CONTEXT_GUARD_RATIO_RANGE.min
const MANAGER_CONTEXT_RATIO_MAX = MANAGER_CONTEXT_GUARD_RATIO_RANGE.max
/**
 * 早期版本：
 * 陈旧「总管准备中」判定阈值 —— running/route=manager 票超过该时长仍无进展 ⇒ 标记 stale（客户端隐藏或标过期）。
 * 集中常量（无新增配置开关）。
 */

const SETTINGS_FILE = join(SUPERAGENT_DIR, 'settings.json')
/** 快照 schema 版本。 */

export const BOARD_ACTIONS = Object.freeze([
  'ticket.retry',
  'ticket.stop',
  'chain.start',
  'chain.pause',
  'chain.stop',
  'memory.approve',
  'memory.reject',
  'memory.acceptDrift',
  // 早期版本 R6：日报功能整体下线（按用户要求）
  // ⇒ 日报 action 已从白名单与 dispatch 删除（历史 `.superagent/reports/*.md` 只移不删、原位保留）。
  // 早期版本：手动盘点/补跑子代理退役（默认 dryRun=true 的 action 参数）。
  'agents.cleanup',
  // 早期版本：面板「给秘书留言」→ `.superagent/notes.json`（秘书下次激活读取并清空）。
  'note.add',
  // 早期版本 C10 ⑳：看板 dismiss 单条 watchdog 告警（写 state.watchdog.dismissed + 审计事件）。
  'watchdog.dismiss',
  // 2026-12-02 用户看板：通告 info 行「知道了」——按 notice id 单删 `.superagent/notices.json`（无 id=全清）。
  // 不是新工具：复用 notices.js#clearNotices；数据源/文件 schema 不变。
  'notice.clear',
  // 早期版本 Ring3 C2 视图整理（幂等；审计 `panel/tidy`；不动账本）。
  'panel.tidy',
  // 早期版本 Ring3 C1：env/habits 超限/整理时把旧条目移入 `.superagent/prompts/归档/`（只移不删 + README）。
  // 仅 API（与 docsTidy 同惯例，不做 UI）；payload `{layer:'env'|'habits', titles?, keepLatest?}`。
  'prompts.archive',
  // 早期环3：账本全量归档两段式（dryRun 摘要 → confirm:true 才写）。
  // payload `{scope?, before?, keepRecent?, dryRun?}`；apply 必须显式 `{dryRun:false, confirm:true}`（插件不替用户/lead 确认）。
  'archive.run',
  // O5-R2（D4）：`cleanup.list`/`cleanup.trash` 已随回收站下线（用户裁定 Q1）⇒ board 不再暴露会话清理 action。
  // 早期版本 R3：面板统一整理管道**人工入口**（用户显式说「整理面板」时执行一次；
  // 属用户指令非自动触发；自动触发只走里程碑，本 action 不注册任何触发器/定时器）。
  // payload `{dryRun?}`；dryRun 缺省 true（只出重判清单/步骤预览），显式 `{dryRun:false}` 才写。
  'panel.organize',
])

/**
 * workspace 级设置默认值。
 * 早期版本 U 环：原型遗留的「固定口径」键与 5 个无生产读取的死键已**永久删除**
 * （⛔ 不保留 deprecated 兼容）；里程碑压缩占比门槛键同批删除（键清单见 `早期证据目录`）。
 */
export const DEFAULT_SETTINGS = Object.freeze({
  schemaVersion: 1,
  // 早期版本：工作区存档目录（可见；每条链/顶层工单一个 md）与资产复制开关。
  archiveDir: DEFAULT_ARCHIVE_DIR,
  archiveAssets: true,
  // 早期版本：配置生效（UI 不恢复；API 可读写）。
  limits: { maxConcurrentWorkers: 1 },
  wait: { noForegroundWait: true },
  executor: { deliveryRequirements: '完成后报告：改了哪些文件、测试命令与结果、风险点、未完成项；完成后停下等待审查，不自动合并、不替用户做审查决定。并行优先：能并行的子任务/验证尽量并行（串行只用于真实依赖），长任务先起以最快完成。' },
  // 早期版本：早期版本的三个项目管理键补进 settings schema（此前只在 runtime-config
  // 里被读取；settings.json 手写/API POST 会被当 unknown key 400/ignored）。默认值=通用插件关闭态。
  installApprovalGate: false,
  // 早期版本 R2：压缩引擎开关 —— m5（默认：fwsuperagent preset realm 的
  // 自研 M5 薄壳；本地机械切优先，官方 LLM 摘要仅在超窗/overflow 兜底）| stock（一键回退宿主原生引擎，
  // 逐调用纯委派、无残留）。env `SUPERAGENT_COMPRESS_ENGINE` 覆盖；改后无需重装（引擎层逐调用读）。
  compressEngine: 'm5',
  workspaceAnnouncementPath: DEFAULT_ANNOUNCEMENT_PATH,
  workspaceAnnouncementWorkers: false,
  // 早期版本 / 0.6.30：代码级里程碑「参考文档整理」（docs tidy）三键。
  // 仅 API 可读写、不做 UI（早期版本已移除设置 UI 的现状保持）；也可直接改 `.superagent/settings.json`。
  docsTidyEnabled: false,
  docsTidyKeepLatest: 1,
  docsTidyKeep: [],
  // 早期版本 / 0.6.31 Ring1：
  // 总管轮换模式（仅 API；默认 per-chain；强轮换：未建/未注册 ⇒ queued，仅真实创建尝试失败才回落 reuse）。enum kind 见 SETTINGS_RULES。
  // Ring2 ⑲：扩展 per-ticket（默认仍 per-chain）。
  managerRotation: 'per-chain',
  // G2b-1（概念收敛批 R3）：总管上下文**阈值比例**两键（仅 API；只影响 guard 提示判定，⛔ 不改宿主自动压缩）。
  // 默认 0.5/0.6（用户口径「总管满 60% 换总管」）；范围 0.05–0.95；checkpoint ≥ rotate ⇒ 消费端整组回退默认对。
  managerContextCheckpointRatio: MANAGER_CONTEXT_CHECKPOINT_RATIO_DEFAULT,
  managerContextRotateRatio: MANAGER_CONTEXT_ROTATE_RATIO_DEFAULT,
  // 早期版本 / 0.6.31 Ring2 ⑬：
  // watchdog 多工作区巡检设置（仅 API，不做 UI；范围校验见 SETTINGS_RULES；非法值 400 / 未知键 400）。
  watchdogEnabled: true,
  watchdogRunningTimeoutMinutes: 20,
  watchdogNeedsYouTimeoutMinutes: 60,
  watchdogScanIntervalSeconds: 60,
  selfCheckMinutes: 20,
  watchdogAutoAction: 'none',
  // 早期 R2：
  // 内存水位**比例阈值**（warn/critical = 比例 × V8 堆上限；默认 0.85/0.95、范围 0.2–1；无堆上限回退
  // 1.5/1.8GiB）+ 本机**临时覆盖** 3 个扁平键（字节 0=未设、正数 ≤64GiB；ISO 空串=不过期；到期由既有巡检
  // tick 现算回落比例口径，⛔ 新 timer/state 字段）。
  memoryWarnRatio: MEMORY_RATIO_WARN_DEFAULT,
  memoryCriticalRatio: MEMORY_RATIO_CRITICAL_DEFAULT,
  memoryWarnBytesOverride: 0,
  memoryCriticalBytesOverride: 0,
  memoryOverrideExpiresAt: '',
  // 早期版本 / 0.6.50 R3：**空闲激活 lead** 阈值（分钟）——
  // `scope 未收口 && 无进行中任务 && lead 最后激活 > 本阈值` ⇒ 插件向 lead 注入「继续：scope 未收口，请推进」，
  // 此后**每 ≥ 本阈值分钟重复**（早期版本 S 环；原「同窗口只提醒一次」已改）。
  // 默认 20（按用户要求）；范围 1–1440；settings 文档由 schema 重新生成。
  idleActivationMinutes: 20,
  // 早期版本 C9b/C9c：
  // watchdog 告警默认 **lead-first**（只写 state/事件/注入 lead），用户面板「需要你做什么」默认**不渲染告警行**；
  // `shown` 恢复旧行为（仍受 C9b 短标题规则约束）。仅 API，不做 UI。
  watchdogPanelAlerts: 'hidden',
  // 早期版本 / 0.6.31 Ring2 ⑰：会话行递归运行数旋转圈徽标（仅 API）。
  sessionRowBadge: true,
  sessionRowBadgeIntervalSeconds: 5,
  maxConcurrent: 1,
  // 早期版本 A2：**每会话（lead/总管）并发执行者上限**——默认 8、可经设置 API
  // 调 1–8（写后下一次派发即生效）；按 parentSessionId 分组计数，多会话互不阻塞；插件不额外加全局并发
  // 上限（全局物理天花板 = 平台 maxActiveSubagents）。见 `host/concurrency.js`。
  maxConcurrentPerLead: DEFAULT_MAX_CONCURRENT_PER_LEAD,
  // 早期：
  // **层总量预算**（env+habits+公告 注入块合计）——默认 17,100B、可调
  // 5,000–50,000；写入超限拒绝（零写）、注入超限 warn+回退；role 固定 39,900B、face=role+layers 联动。
  // 默认值/范围由 `prompt-budget.js#PROMPT_LAYERS_BUDGET_LIMITS` 单源派生（⛔ 不写字面量）。
  promptLayersBudgetBytes: PROMPT_LAYERS_BUDGET_LIMITS.defaultBytes,
  maxRetries: 3,
  // 早期版本 R3：产物保留天数（默认 30、范围 7–365，非法 fail-closed 不写）。
  // 两阶段：产物先归档；归档满 N 天永久删除（删前 dryRun 清单+manifest+审计；只里程碑触发）。
  // 与 `superagent_archive` 的 `keepRecent`（账本归档保留）语义分开，⛔ 不混用同一键。
  artifactRetentionDays: ARTIFACT_RETENTION_DEFAULT_DAYS,
  // C7（T-20261204-595）：一环一回退点的**总容量上限**（MB）——默认 500、可调 1–102400；
  // 「总容量搞一个设置，写成可变的」（用户 2026-12-04 20:0x 定档）。只约束 `.superagent/revert/` 保留面
  // （超限按**最旧先删**；与「每链 10 环」「30 天」三重上限同时生效）。
  revertCapacityMb: REVERT_CAPACITY_DEFAULT_MB,
  // 早期版本 R9/H2：`notifyCooldownMs` 已**从设置表删除**（不再进 SETTINGS_RULES/
  // DEFAULT_SETTINGS；settings.json 旧键由 loadSettings 放行保留、运行期 20min 冷却常量不变）。
  // 早期版本 A1 / E7：参考文档「打开」行为模式 ——
  // system=Windows 系统默认关联程序（默认；早期版本 T7 起由系统设置决定、⛔ 不硬编码应用）|
  // preview=面板内嵌只读预览 | browser-tab=同源 /file-preview 新标签（早期版本旧行为，兼容保留）。
  referenceOpenMode: 'system',
  // 早期环 T（「动工前必读上下文」）：contextRefs 的项目级**上下文根**
  // （默认 ''=不启用；相对 contextRefs 优先按它解析、解析不到回退工作区根；可配工作区外绝对根，只读）。
  // ⛔ 不硬编码本机路径（多机/发布通用）；相对路径按本键解析后才注入任务卡绝对路径。
  taskContextRoot: '',
})

/**
 * NON_SCHEMA 设置键：`settings.json` 里存在、但**不在** `SETTINGS_RULES`（不经设置 API）的键。
 *
 * 早期版本 R9/H2：
 *  - 顶层键清单必须与 `settings-catalog.js#NON_SCHEMA_SETTINGS_DOC` 的顶层键一致（m87-早期版本-r9 断言防漂移）；
 *  - `loadSettings` 对这些键**代码级放行**：原样读入 `settings`、⛔ 不再记 `ignored`（消费方各自归一——
 * 归档类经 `archive-store.archiveSettingsOf`，旧嵌套键经 `runtime-config`）；
 *  - `notifyCooldownMs` 已从设置表删除后迁入本清单：settings.json 旧键保留可查、运行期 20min 常量不变
 *    （`escalation.js` / `watchdog-runner.js`），本键当前无运行期消费者。
 */

export const NON_SCHEMA_SETTING_KEYS = Object.freeze([
  'schemaVersion',
  'updatedAt',
  'archiveDir',
  'archiveAssets',
  'limits',
  'wait',
  'executor',
  'notifyCooldownMs',
])

/**
 * 设置字段校验表（类型/范围/固定值）**＋ 设置口径元数据（单一来源）**。
 *
 * 早期版本 R1：每个键在既有校验字段（kind/min/max/values/…）之外补口径
 * 元数据 —— `label` 中文名、`aliases` 自然语言别名（S4「名词→key」映射的唯一来源，⛔ 不另建第二份表）、
 * `default` 默认值（须与 `DEFAULT_SETTINGS` 同值：m78 测试逐键断言防漂移）、`impact` 影响说明、
 * `change` 修改方式、`risk` 风险等级（`low`|`medium`|`high`；high=仅用户明话可改）。
 * 派生消费方：`host/settings-catalog.js`（只读工具 `superagent_settings_list`、`docs/设置口径.md` 生成与
 * 逐键校验、后续面板只读区 H4）。**范围/枚举不重复手写**——由既有 kind/min/max/values/allowZero/zeroOrMin/
 * maxItems/maxItem 派生（见 settings-catalog.js#rangeTextOf），避免两处漂移。
 */

export const SETTINGS_RULES = Object.freeze({
  maxConcurrent: {
    kind: 'int',
    min: 1,
    max: 8,
    label: '最大并发执行者',
    aliases: ['最大并发', '并发上限', '并行数', '并发执行者'],
    default: 1,
    impact: '兼容/镜像口径：平台「子智能体」容量（maxActiveSubagents）的镜像显示值，同时是 scope 槽位等只读读数的数据源；插件派发**不再以它加全局硬限**——超限由每会话 `maxConcurrentPerLead` 与平台物理天花板约束（改平台设置后对新派发生效）。',
    change: '对话/API：POST /superagent/api/settings（跟随平台容量时只接受与平台一致的值）；改后对新派发生效。',
    risk: 'medium',
  },
  // 早期版本 A2：
  // 每会话（lead/总管）并发上限——按用户要求+
  // 按 parentSessionId 分组计数；插件不额外加全局并发上限。
  maxConcurrentPerLead: {
    kind: 'int',
    min: 1,
    max: 8,
    label: '每会话并发执行者上限',
    aliases: ['每会话并发', '会话并发上限', '每会话并发数', '每会话上限'],
    default: 8,
    impact: '每个会话（秘书会话与总管会话都算）同时下辖执行者上限（默认 8、可调 1–8）；按 parentSessionId 分组计数，多会话额度互不阻塞；超限票保持 queued（concurrency-deferred），槽位释放后自动补派。插件不额外加全局并发上限——全局物理天花板 = 平台 DSH「子智能体」maxActiveSubagents（值来自平台，不是插件设置）。',
    change: '对话/API：POST /superagent/api/settings；整数 1–8；改后下一次派发即生效（无需重启/重装）。',
    risk: 'medium',
  },
  // 早期：
  // **唯一硬门 = 层总量**（env+habits+公告 注入块合计）——
  // 单文件 6,144B 与公告 4,096B 降级为参考值（不再拒绝写入/跳过注入/截断）。
  // 默认值/范围由 `prompt-budget.js#PROMPT_LAYERS_BUDGET_LIMITS` 单源派生（⛔ 不写字面量）。
  promptLayersBudgetBytes: {
    kind: 'int',
    min: PROMPT_LAYERS_BUDGET_LIMITS.min,
    max: PROMPT_LAYERS_BUDGET_LIMITS.max,
    label: '提示词层总量预算',
    aliases: ['层总量', '提示词层预算', '层预算', 'env+habits+公告上限', '提示词预算'],
    default: PROMPT_LAYERS_BUDGET_LIMITS.defaultBytes,
    impact: 'env+habits+公告 注入块合计上限（默认 17,100B、可调 5,000–50,000）：写入（node tools/write-prompt-layer.mjs / prompts.archive）超限 ⇒ 拒绝且零写入；注入侧超限 ⇒ warn + 按 last-valid 回退（不阻断会话）。role 固定 39,900B、face=role+layers 自动联动；单文件 6,144B 与公告 4,096B 仅参考、不再拒绝/截断。改后下一次写/下一次看板刷新生效（逐次现读 settings，无需重打包/重启）。',
    change: 'POST /superagent/api/settings（面板只读展示，改值走 API/对话）；整数 5,000–50,000；越界 400 board/invalid-setting；手改非法值读侧回落默认。',
    risk: 'medium',
  },
  maxRetries: {
    kind: 'int',
    min: 0,
    max: 10,
    label: '最大重试次数',
    aliases: ['最大重试', '重试次数', '重试上限'],
    default: 3,
    impact: 'schema 保留键：重试上限口径（0–10）。插件内部通知重试用内置常量，当前未见从 settings.maxRetries 读取【已核实】；用户裁定仍按高风险处理。',
    change: '对话/API：POST /superagent/api/settings；整数 0–10。',
    risk: 'high',
  },
  installApprovalGate: {
    kind: 'boolean',
    label: '安装审批门',
    aliases: ['安装门', '安装审批门', '安装批准', '安装gate', '安装审批'],
    default: false,
    impact: 'true ⇒ 环结束若产物需安装：链停 awaiting-install-approval + 注入秘书「安装请求」，须用户批准安装+重启后 chain_start 才推进；⛔ 不得自动安装/重启。',
    change: '对话/API：POST /superagent/api/settings；改后对后续审阅/链推进生效，无需重启【推断】。仅用户明话可改。',
    risk: 'high',
  },
  compressEngine: {
    kind: 'enum',
    values: ['m5', 'stock'],
    label: '压缩引擎',
    aliases: ['压缩引擎', '压缩引擎选择', 'm5引擎'],
    default: 'm5',
    impact: 'm5=自研 M5 薄壳（本地机械切优先，官方 LLM 摘要仅在超窗/overflow 兜底）；stock=一键回退宿主原生引擎（逐调用纯委派）。',
    change: '对话/API：POST /superagent/api/settings（env SUPERAGENT_COMPRESS_ENGINE 可覆盖）；改后无需重装（引擎层逐调用读）。',
    risk: 'medium',
  },
  workspaceAnnouncementWorkers: {
    kind: 'boolean',
    label: '公告注入执行者面',
    aliases: ['公告注入执行者', 'worker公告', '公告是否注入执行者'],
    default: false,
    impact: '项目公告是否也注入执行者（worker）会话面；默认 false（只注入秘书/总管面）。',
    change: '对话/API：POST /superagent/api/settings；改后对后续派单注入生效。',
    risk: 'low',
  },
  workspaceAnnouncementPath: {
    kind: 'string',
    max: 500,
    label: '项目公告路径',
    aliases: ['公告路径', '公告文件', '项目公告'],
    default: DEFAULT_ANNOUNCEMENT_PATH,
    impact: '工作区项目公告文件路径（默认 .superagent/公告.md）；公告注入秘书/总管提示（缺失/超限 fail-soft）。',
    change: '对话/API：POST /superagent/api/settings；字符串 ≤500。',
    risk: 'low',
  },
  docsTidyEnabled: {
    kind: 'boolean',
    label: '文档整理开关',
    aliases: ['文档整理', 'docs整理', '参考文档整理'],
    default: false,
    impact: '代码级里程碑「参考文档整理」（docs tidy）开关；开启后按 keepLatest/keep 把旧文档移到 docs/归档/（只移不删；授权/口径/流程类文档代码级硬保护不归档）。',
    change: '对话/API：POST /superagent/api/settings；里程碑触发时生效。',
    risk: 'medium',
  },
  docsTidyKeepLatest: {
    kind: 'int',
    min: 0,
    max: 10,
    label: '文档整理保留份数',
    aliases: ['保留份数', '同类保留最新', '文档保留份数'],
    default: 1,
    impact: '文档整理时每类保留最新 N 份（0–10），其余按 keep 清单保留后归档（只移不删；授权/口径/流程类文档代码级硬保护不归档）。',
    change: '对话/API：POST /superagent/api/settings；整数 0–10。',
    risk: 'low',
  },
  docsTidyKeep: {
    kind: 'stringList',
    maxItems: 50,
    maxItem: 200,
    label: '文档整理保留清单',
    aliases: ['保留清单', '固定保留文档', 'docs保留清单'],
    default: [],
    impact: '文档整理时固定保留的精确文件名清单（≤50 项、每项 ≤200 字符；restart-dsh.md 恒保留不可移除；授权/口径/流程类文档另有代码级硬保护不可移除）。',
    change: '对话/API：POST /superagent/api/settings；字符串数组或逗号分隔字符串。',
    risk: 'medium',
  },
  managerRotation: {
    kind: 'enum',
    values: ['reuse', 'per-chain', 'per-ticket'],
    label: '总管轮换模式',
    aliases: ['轮换模式', '一链一总管', '总管轮换', '每环换总管', '总管模式'],
    default: 'per-chain',
    impact: 'reuse=跨链复用同名总管；per-chain=每条任务链新总管（终态归档）；per-ticket=任务链上每个执行单元独立总管（未建/未注册 ⇒ 该执行单元保持 queued，仅真实创建失败才回落 reuse）。',
    change: '对话/API：POST /superagent/api/settings；改后对后续派单/轮换生效。',
    risk: 'medium',
  },
  // G2b-1（概念收敛批 R3）：总管上下文**阈值比例**两键（默认/范围单一来源=manager-context-guard.js）。
  // 只影响 guard 提示判定（I3「总管上下文」小节 / 看板「检测不可得」视图），⛔ 不改宿主自动压缩配置。
  managerContextCheckpointRatio: {
    kind: 'number',
    min: MANAGER_CONTEXT_RATIO_MIN,
    max: MANAGER_CONTEXT_RATIO_MAX,
    label: '总管上下文检查点比例',
    aliases: ['总管检查点比例', '上下文检查点阈值', '检查点比例', '总管上下文检查点'],
    default: MANAGER_CONTEXT_CHECKPOINT_RATIO_DEFAULT,
    impact: '总管会话上下文压力（projcache pressureTokens/contextWindow）达到本比例即提示：建议稳定窗口压缩或落检查点后继续（默认 0.5、范围 0.05–0.95）。只影响 guard 提示文案，⛔ 不改宿主自动压缩（≈0.8 水位）。与 managerContextRotateRatio 合并后必须 检查点<换人，否则消费端整组回退默认 0.5/0.6（设置层两键独立校验）。',
    change: '对话/API：POST /superagent/api/settings；数值 0.05–0.95；改后下一次环边界判定即生效（逐次现读，无需重启）。越界 400 board/invalid-setting。',
    risk: 'medium',
  },
  managerContextRotateRatio: {
    kind: 'number',
    min: MANAGER_CONTEXT_RATIO_MIN,
    max: MANAGER_CONTEXT_RATIO_MAX,
    label: '总管上下文换人比例',
    aliases: ['总管换人比例', '上下文换人阈值', '换人比例', '总管上下文换人'],
    default: MANAGER_CONTEXT_ROTATE_RATIO_DEFAULT,
    impact: '总管会话上下文压力达到本比例即建议环边界换新总管（用户口径「总管满 60% 换总管」；默认 0.6、范围 0.05–0.95）。per-ticket 轮换不适用（每环已换人）；per-chain/reuse 单总管才判定。必须大于检查点比例，否则消费端整组回退默认对。只影响提示，⛔ 不自动换人、⛔ 不改宿主自动压缩。',
    change: '对话/API：POST /superagent/api/settings；数值 0.05–0.95；改后下一次环边界判定即生效（逐次现读，无需重启）。越界 400 board/invalid-setting。',
    risk: 'medium',
  },
  watchdogEnabled: {
    kind: 'boolean',
    label: '看门狗开关',
    aliases: ['看门狗', '巡检', '巡检开关', 'watchdog'],
    default: true,
    impact: '多工作区巡检/周期自检执行开关（watchdog 层）；关闭后不自动巡检/注入（真异常仍落账本）。',
    change: '对话/API：POST /superagent/api/settings；或秘书面 superagent_watchdog_control({action:"set"})（仅自检周期，非本键）。',
    risk: 'medium',
  },
  watchdogRunningTimeoutMinutes: {
    kind: 'int',
    min: 5,
    max: 240,
    label: '看门狗运行超时分钟',
    aliases: ['看门狗超时', '运行超时', '巡检运行超时'],
    default: 20,
    impact: 'running 执行单元超时判定阈值（5–240 分钟）；超时进入 watchdog 告警/升级判定。',
    change: '对话/API：POST /superagent/api/settings；整数 5–240。',
    risk: 'medium',
  },
  watchdogNeedsYouTimeoutMinutes: {
    kind: 'int',
    min: 5,
    max: 1440,
    label: '看门狗待处理超时分钟',
    aliases: ['需你超时', '待处理超时', 'needs_you超时'],
    default: 60,
    impact: 'needs_you（待用户/待处理）状态的超时判定阈值（5–1440 分钟）。',
    change: '对话/API：POST /superagent/api/settings；整数 5–1440。',
    risk: 'medium',
  },
  watchdogScanIntervalSeconds: {
    kind: 'int',
    min: 10,
    max: 600,
    label: '看门狗巡检间隔秒',
    aliases: ['巡检间隔', '扫描间隔', '巡检周期'],
    default: 60,
    impact: 'watchdog 巡检扫描间隔（10–600 秒）。',
    change: '对话/API：POST /superagent/api/settings；整数 10–600。',
    risk: 'low',
  },
  selfCheckMinutes: {
    kind: 'int',
    min: 0,
    max: 240,
    allowZero: true,
    zeroOrMin: 5,
    label: '自检周期分钟',
    aliases: ['自检', '自检周期', '自检间隔', '20分钟自检'],
    default: 20,
    impact: '周期自检（=秘书活性看护）间隔（0=关；5–240 分钟）；每 20min 判定：有进行中工作且不属三类等待态（安装门 pending/等待用户答复/暂停或 hold）⇒ 唤醒活跃秘书一行（含最近检查点/下一步，重复唤醒是预期）；无进行中工作或冷秘书不唤醒（只写账本/看板）；正常判定只更新 state/看板（事件瘦身）。',
    change: '秘书面 superagent_watchdog_control({action:"set",intervalMinutes})（写本键并即时 reschedule，不重启）；API 亦可。',
    risk: 'medium',
  },
  watchdogAutoAction: {
    kind: 'enum',
    values: ['none', 'mark-stalled'],
    label: '看门狗自动动作',
    aliases: ['看门狗自动动作', '自动动作', '自动处置'],
    default: 'none',
    impact: 'none=只告警；mark-stalled=对长时间无活动的 running 执行单元自动标记 stalled（不自动停止/删除）。',
    change: '对话/API：POST /superagent/api/settings；枚举 none|mark-stalled。',
    risk: 'medium',
  },
  // 早期 R2：内存水位**比例阈值**（warn/critical × V8 堆上限；
  // 默认 0.85/0.95、范围 0.2–1）+ **本机临时覆盖** 3 个扁平键（0=未设 ≤64GiB；ISO 空=不过期；到期由既有
  // 巡检 tick 现算回落比例口径）。⛔ 新校验 kind（复用既有 number/int/string）。
  memoryWarnRatio: {
    kind: 'number',
    min: MEMORY_RATIO_MIN,
    max: MEMORY_RATIO_MAX,
    label: '内存水位 warn 比例',
    aliases: ['内存warn比例', '内存warn阈值比例', 'warn水位比例', '内存警告比例'],
    default: MEMORY_RATIO_WARN_DEFAULT,
    impact: '内存水位 warn 阈值 = 本值 × 本进程实际 V8 堆上限（v8.getHeapStatistics().heap_size_limit；默认 0.85、范围 0.2–1）。判级为纯比例、不取 min 封顶：本机实测堆上限 4,288MB ⇒ 0.85 时为 3,645MB；4GiB 堆 ⇒ 3.40GB；12GiB 堆 ⇒ 10.20GB。heapLimit 不可得时回落 1.5GiB 绝对默认。只影响 watchdog 内存水位提醒判级。',
    change: '对话/API：POST /superagent/api/settings；数值 0.2–1；改后下一轮既有 watchdog 巡检生效（逐次现读，无需重启）。越界 400 board/invalid-setting。',
    risk: 'medium',
  },
  memoryCriticalRatio: {
    kind: 'number',
    min: MEMORY_RATIO_MIN,
    max: MEMORY_RATIO_MAX,
    label: '内存水位 critical 比例',
    aliases: ['内存critical比例', '内存critical阈值比例', 'critical水位比例', '内存严重比例'],
    default: MEMORY_RATIO_CRITICAL_DEFAULT,
    impact: '内存水位 critical 阈值 = 本值 × 本进程实际 V8 堆上限（v8.getHeapStatistics().heap_size_limit；默认 0.95、范围 0.2–1）。判级为纯比例、不取 min 封顶：本机实测堆上限 4,288MB ⇒ 0.95 时为 4,074MB；4GiB 堆 ⇒ 3.80GB；12GiB 堆 ⇒ 11.40GB。heapLimit 不可得时回落 1.8GiB 绝对默认。与 warn 比例合并后必须 critical>warn，否则消费端回落默认 0.85/0.95（设置层两键独立校验）。',
    change: '对话/API：POST /superagent/api/settings；数值 0.2–1；改后下一轮既有 watchdog 巡检生效（逐次现读，无需重启）。越界 400 board/invalid-setting。',
    risk: 'medium',
  },
  memoryWarnBytesOverride: {
    kind: 'int',
    min: 1,
    max: MEMORY_OVERRIDE_MAX_BYTES,
    allowZero: true,
    zeroOrMin: 1,
    label: '内存水位 warn 临时覆盖字节',
    aliases: ['内存warn覆盖', 'warn临时覆盖字节', '内存warn字节覆盖', '内存warn临时阈值'],
    default: 0,
    impact: '本机临时覆盖：>0 时 warn 直接用该绝对字节（0=未设、走 memoryWarnRatio 比例口径）；合法正数 ≤64GiB。与 memoryCriticalBytesOverride 合并后必须 critical>warn，否则整组覆盖被忽略、回落比例口径。到期时间见 memoryOverrideExpiresAt（到点由既有巡检 tick 自动回落）。只影响 watchdog 内存水位提醒判级。',
    change: '对话/API：POST /superagent/api/settings；整数 0 或 1–68719476736（字节；0=未设）；改后下一轮巡检生效。越界/非法 400 board/invalid-setting。',
    risk: 'medium',
  },
  memoryCriticalBytesOverride: {
    kind: 'int',
    min: 1,
    max: MEMORY_OVERRIDE_MAX_BYTES,
    allowZero: true,
    zeroOrMin: 1,
    label: '内存水位 critical 临时覆盖字节',
    aliases: ['内存critical覆盖', 'critical临时覆盖字节', '内存critical字节覆盖', '内存critical临时阈值'],
    default: 0,
    impact: '本机临时覆盖：>0 时 critical 直接用该绝对字节（0=未设、走 memoryCriticalRatio 比例口径）；合法正数 ≤64GiB。与 memoryWarnBytesOverride 合并后必须 critical>warn，否则整组覆盖被忽略、回落比例口径。到期时间见 memoryOverrideExpiresAt。',
    change: '对话/API：POST /superagent/api/settings；整数 0 或 1–68719476736（字节；0=未设）；改后下一轮巡检生效。越界/非法 400 board/invalid-setting。',
    risk: 'medium',
  },
  memoryOverrideExpiresAt: {
    kind: 'string',
    max: 40,
    label: '内存水位覆盖到期时间',
    aliases: ['内存覆盖到期', '覆盖过期时间', '内存临时覆盖到期', 'memoryOverride到期'],
    default: '',
    impact: '本机内存水位临时覆盖的到期时间（ISO 8601；空串=不过期）。到点后覆盖自动失效、回落比例口径（由既有巡检 tick 现算 nowMs，⛔ 新 timer/state 字段）；不可解析 ⇒ 整组覆盖被忽略、回落比例口径（不可解析即不生效，永不抛）。',
    change: '对话/API：POST /superagent/api/settings；字符串 ≤40（ISO 8601 时间串；空串=不过期）。',
    risk: 'medium',
  },
  // 早期版本 / 0.6.50 R3：**空闲激活 lead**（口径 v2）。
  // 条件 = scope 未收口 && 无进行中任务（排队/暂停/待收口也算空闲）&& lead 最后激活 > 本阈值；
  // 动作 = 向 lead 注入一行「继续：scope 未收口，请推进」（**每 ≥ 本阈值分钟重复**，lead 活动或 scope 收口后停止）；
  // 投递失败 ⇒ `idle/nudge-unavailable` 事件 + 登记 injectedOk:false（Q1=A：⛔ 不产看板告警行）。
  // 0.6.75 新加批 A：`0` = 关闭（0–1440；⛔ 不建票/不派单/不改 lead 状态）。
  idleActivationMinutes: {
    kind: 'int',
    min: 0,
    max: 1440,
    label: '空闲激活秘书阈值分钟',
    aliases: ['空闲激活', '激活秘书', '秘书空闲', '空转提醒', 'idle激活'],
    default: 20,
    impact: 'scope 未收口且无进行中任务时，秘书最后激活超过该分钟数 ⇒ 插件注入「继续：scope 未收口，请推进」，此后每 ≥ 该分钟数重复一行（直到秘书活动或 scope 收口；不建票/不派单）。0–1440 分钟；0=关闭空闲激活（不注入、不落新登记）；1–1440 时按上述周期提醒。',
    change: '对话/API：POST /superagent/api/settings；整数 0–1440（0=关闭）；改后下一轮 watchdog 巡检生效（无需重启）。',
    risk: 'low',
  },
  // 早期环 T：contextRefs 的项目级**上下文根**
  // （默认 ''=不启用；相对路径优先按它解析、解析不到回退工作区根；可配工作区外绝对根，只读）。
  taskContextRoot: {
    kind: 'string',
    max: 500,
    label: '上下文根目录 taskContextRoot',
    aliases: ['上下文根', '任务上下文根', 'context根', '任务上下文目录'],
    default: '',
    impact: '任务卡/创建校验里 `contextRefs`（动工前必读上下文）相对路径的解析根：默认空=不启用（按工作区根解析）| 配置后相对路径优先按它解析、解析不到回退工作区根 | 可配工作区外绝对目录（只读，⛔ 不写）。改后下一次建链/建票解析生效（无需重启）。',
    change: '对话/API：POST /superagent/api/settings；字符串 ≤500（空=不启用；相对/绝对路径；⛔ 不硬编码本机路径）。',
    risk: 'low',
  },
  watchdogPanelAlerts: {
    kind: 'enum',
    values: ['hidden', 'shown'],
    label: '看门狗告警面板显示',
    aliases: ['告警面板', '面板告警', '看门狗告警'],
    default: 'hidden',
    impact: 'hidden=秘书优先（默认：告警只写账本/事件（不再注入秘书），用户面板不渲染告警行）；shown=恢复旧行为（面板渲染，仍受短标题约束）。',
    change: '对话/API：POST /superagent/api/settings；枚举 hidden|shown。',
    risk: 'low',
  },
  sessionRowBadge: {
    kind: 'boolean',
    label: '会话行徽标',
    aliases: ['行徽标', '旋转圈徽标', '会话徽标'],
    default: true,
    impact: '会话行递归运行数旋转圈徽标开关。',
    change: '对话/API：POST /superagent/api/settings。',
    risk: 'low',
  },
  sessionRowBadgeIntervalSeconds: {
    kind: 'int',
    min: 3,
    max: 30,
    label: '会话行徽标轮询秒',
    aliases: ['徽标轮询间隔', '徽标刷新', '徽标间隔'],
    default: 5,
    impact: '会话行徽标轮询间隔（3–30 秒）。',
    change: '对话/API：POST /superagent/api/settings；整数 3–30。',
    risk: 'low',
  },
  artifactRetentionDays: {
    kind: 'int',
    min: ARTIFACT_RETENTION_MIN_DAYS,
    max: ARTIFACT_RETENTION_MAX_DAYS,
    label: '产物保留天数',
    aliases: ['归档天数', '产物保留天数', '归档保留天数', '清理天数'],
    default: ARTIFACT_RETENTION_DEFAULT_DAYS,
    impact: `A2 保留期统一（2026-12-01 架构整合）：① **统一保留面真删**——登记表覆盖 tmp 双路径（迁移前/迁移后；dist=最终产物例外）、「${SUPERAGENT_DIR}/归档」条目（⛔ 不删日期目录/空目录）、artifacts 四面（assets / archive-docs / old-versions / legacy-archive；**assets 不再永久保留**，满 N 天条目级真删）、context 导出、state-backups（30 天 + 最近 5 份 + 最新 1 份保护）、registry-cache（被 state hash 指针引用的文件保护）、reports、audit 清单、compress-fallback/归档（按日期目录名判龄）、backup/manual、memory·prompts 归档子目录、回收站非会话产物、events/journal 行级；满 N 天按条目真删（删前 dryRun 清单 + purge manifest(path/sha256/bytes) + 审计事件）。② **KEEP（⛔ 不删）**——state/settings/公告/notes/notices/context-tasks、events/journal 文件本体、memory·prompts **当前文件**、保留索引主文件。③ **保护项**——活跃票链与存档 id、未归档 scope evidence、contextRefs、context 映射指针、registry hash、state-backups 最新 5 份、测试引用证据、当前批、活文件、日期目录结构。④ **会话面排除**——会话记录归 DSH；插件不再自动搬/删会话（回收站 trash/restore 与自动 trash→purge 已于 O5-R2 下线，手动 purge 见工具 superagent_session_cleanup）；非会话插件产物仍清理。⑤ 触发不变：只里程碑（chain-terminal/batch-close/install-gate-settled/manual），⛔ 无 timer / 无新 settings 键 / 无「立即清理」按钮；20min 自检只做**一行提示**（超 7 天未执行且有超期候选），⛔ 不自动执行清理。`,
    change: '对话/API：POST /superagent/api/settings；整数 7–365，非法值 fail-closed 不写；下一次里程碑生效，无需重启。仅用户明话可改。',
    risk: 'high',
  },
  // C7（T-20261204-595）：一环一回退点保留面的**总容量上限**（唯一新增键；用户原话「总容量搞一个设置，写成可变的」）。
  revertCapacityMb: {
    kind: 'int',
    min: REVERT_CAPACITY_MIN_MB,
    max: REVERT_CAPACITY_MAX_MB,
    label: '回退点总容量上限 MB',
    aliases: ['回退容量', '回退点容量', '回退总容量', '回退库容量', '可退容量'],
    default: REVERT_CAPACITY_DEFAULT_MB,
    impact: `一环一回退点（\`.superagent/revert/\`：每环改前内容 pre + 收口 post，内容按 sha256 去重）的**每工作区总容量上限**，默认 ${REVERT_CAPACITY_DEFAULT_MB} MB、范围 ${REVERT_CAPACITY_MIN_MB}–${REVERT_CAPACITY_MAX_MB}（二进制 MB）。三重上限**同时生效**（缺一不可）：① 每链最近 ${REVERT_KEEP_RINGS_PER_CHAIN} 环可退；② 30 天（沿用 artifactRetentionDays）；③ 本键的总容量——超限按**最旧先删**。清理面 = 保留面登记表里的 \`revert\` 面（\`engine:'purge-now'\` + minKeep ${REVERT_KEEP_RINGS_PER_CHAIN} + protect）：**blob 引用计数**（删一环不得删别环仍引用的 pre/post，引用归零才删）、**当前环 KEEP**（正在运行那一环的 pre/post 永不清理）、删前 dryRun 清单 + purge manifest(path/sha256/bytes) + 审计行（\`revert/journal/journal.jsonl\`）；只**里程碑**触发（chain-terminal / batch-close / manual），⛔ 无定时器、⛔ 不删 units/blobs/retention 目录本身（空目录保留）。改大 ⇒ 回溯保留更多历史环；改小 ⇒ 下一次里程碑按最旧先删收敛。`,
    change: `对话/API：POST /superagent/api/settings；整数 ${REVERT_CAPACITY_MIN_MB}–${REVERT_CAPACITY_MAX_MB}（MB），越界 fail-closed 不写；存储值缺失/非法 ⇒ 运行期回落默认 ${REVERT_CAPACITY_DEFAULT_MB}（并在保留面读数里标 invalid）；下一次里程碑生效，无需重启。`,
    risk: 'medium',
  },
  // 早期版本 A1 / E7：面板「项目参考文档 → 打开」的行为模式。
  // 用户口径（早期）：要「直接用系统默认程序打开文件」，不是面板预览；早期版本 T7 起改为
  // **Windows 系统默认关联**（无关联 ⇒ OS 原生「打开方式」选择器；⛔ 不硬编码任何应用，可发布到其它电脑）。
  // 因此默认 system；preview/browser-tab 为可选（兼容 早期版本 R2 的浏览器预览行为）。
  // 客户端从看板快照 `settingsReadonly` 读取本键（每 8s 轮询刷新）⇒ 改后无需重启。
  referenceOpenMode: {
    kind: 'enum',
    values: ['system', 'preview', 'browser-tab'],
    label: '参考文档打开方式',
    aliases: ['参考文档打开', '打开方式', '系统默认程序打开', 'open模式'],
    default: 'system',
    impact: 'Windows 默认关联程序打开（打开前只读探测扩展名默认关联，不写注册表）；无默认关联 ⇒ 系统原生「打开方式」选择器，选择器不可用 ⇒ 结构化失败 + 可执行提示（Windows 设置→默认应用）；失败结构化可见；preview=面板只读预览；browser-tab=旧同源 /file-preview 新标签；改后 ≤8s 面板轮询生效、无需重启。',
    change: '对话/API：POST /superagent/api/settings；改后无需重启。',
    risk: 'low',
  },
})

/**
 * 读平台 `@deepseek-ai/dsh-subagent` 的 `maxActiveSubagents`（DSH 设置 → 子智能体；
 * 平台会在每次新建/冷恢复 activation 前重新采样，因此改平台设置即生效）。
 * 插件不自建并发上限，跟随平台值；取不到时返回 undefined（回退静态默认 8）。
 */

export function readPlatformSubagentCapacity(ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('subagents') : ctx?.subagents
    const field = service?.config?.maxActiveSubagents
    const raw = typeof field?.get === 'function' ? field.get() : field
    return Number.isSafeInteger(raw) && raw > 0 ? raw : undefined
  } catch {
    return undefined
  }
}

/**
 * B 批（T-20261207-706）：读平台 `@deepseek-ai/dsh-subagent` 的 `maxDepth`（DSH 设置 → 子智能体）。
 *
 * 与 `readPlatformSubagentCapacity` **同源 reader**（getter / 裸 number 兼容；live 形态是 `config.maxDepth.get()`）。
 * 平台 schema = `z.number().step(1).min(0).max(MAX_SAFE_INTEGER).default(1).volatile()`
 * ⇒ `0` 是合法值（不能当「读不到」），只有**非负 safe integer** 才返回。
 * 读不到 / 非法 / 抛错 ⇒ `undefined`（调用方 fail-safe：B 条件 `maxDepth>=2` 不满足 ⇒ 回退 A）。
 *
 * @param {object} ctx host ctx（`ctx.get('subagents')` 服务）
 * @returns {number|undefined}
 */
export function readPlatformSubagentMaxDepth(ctx) {
  try {
    const service = typeof ctx?.get === 'function' ? ctx.get('subagents') : ctx?.subagents
    const field = service?.config?.maxDepth
    const raw = typeof field?.get === 'function' ? field.get() : field
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined
  } catch {
    return undefined
  }
}

/**
 * 自有键查表（⛔ 不吃原型链）。
 * 早期版本 / F9-C R4：普通对象下标会把 `constructor`/`__proto__` 等原型键当命中
 * （`SETTINGS_RULES['constructor']` 返回 Function、`PAUSE_REASON_LABELS['toString']` 返回函数）⇒ 统一经本函数。
 */

const ownValueOf = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined)

/**
 * 写自有键（⛔ 不吃原型链；`target['__proto__'] = v` 会改原型、不产生自有属性）。
 * 早期版本 / F9-C R4：settings 文件里若含 `__proto__` 自有关键字，读入仍须是自有属性。
 */
const setOwnValue = (target, key, value) => {
  Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true })
}

/** 单键规则；`maxConcurrent` 在拿到平台容量时以平台值为上限（跟随平台设置）。 */

export function ruleOf(key, capacity) {
  const rule = ownValueOf(SETTINGS_RULES, key)
  if (rule === undefined) return undefined
  if (key === 'maxConcurrent' && Number.isSafeInteger(capacity) && capacity > 0) return { ...rule, max: capacity }
  return rule
}

/** 预期失败（稳定 code）。S14：class 随 fail/messageOf/codeOf 一并迁入本文件，导出供兄弟块 instanceof 判定。 */
export class BoardError extends Error {
  constructor(code, message, details) {
    super(message)
    this.name = 'BoardError'
    this.code = code
    if (details !== undefined) this.details = details
  }
}


export function fail(code, message, details) {
  throw new BoardError(code, message, details)
}


export function messageOf(error) {
  if (error instanceof BoardError) return error.message
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error)
}


export function codeOf(error, fallback) {
  if (error instanceof BoardError) return error.code
  if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.includes('/')) return error.code
  return fallback
}


export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 当前时间（可注入 clock）。 */

export function nowOf(deps) {
  if (deps?.now instanceof Date) return deps.now
  return typeof deps?.now === 'function' ? deps.now() : new Date()
}

/** workspace 路径校验（绝对/相对都解析；空串给可读错误）。早期版本 R5-L：解析收口 workspace-root。 */

export function workspacePathOf(workspace) {
  const resolved = resolveWorkspacePath(workspace)
  if (resolved === undefined) {
    fail('board/no-workspace', 'workspace must be a non-empty directory path')
  }
  return resolved
}

/** 原子写 JSON 文件（tmp→fsync→rename；Windows copy+unlink 兜底）。 */

async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const text = `${JSON.stringify(value, null, 2)}\n`
  const tmp = `${path}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`
  let handle
  try {
    handle = await open(tmp, 'w')
    await handle.writeFile(text, 'utf8')
    try {
      await handle.sync()
    } catch {
      /* fsync best-effort */
    }
    await handle.close()
    handle = undefined
    try {
      await rename(tmp, path)
    } catch {
      await copyFile(tmp, path)
      await unlink(tmp).catch(() => {})
    }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => {})
    await unlink(tmp).catch(() => {})
  }
}


export function settingsPathOf(workspace) {
  return join(workspacePathOf(workspace), SETTINGS_FILE)
}

/** 校验单个设置值；返回 {ok,value} 或抛 BoardError。 */

function validateSetting(key, value, capacity) {
  const rule = ruleOf(key, capacity)
  if (rule === undefined) fail('board/unknown-setting', `unknown setting: ${String(key)}`)
  if (rule.kind === 'const') {
    if (value !== rule.value) fail('board/invalid-setting', `setting "${key}" is fixed to ${JSON.stringify(rule.value)}`)
    return value
  }
  if (rule.kind === 'string') {
    if (typeof value !== 'string') fail('board/invalid-setting', `setting "${key}" must be a string`)
    if (value.length > rule.max) fail('board/invalid-setting', `setting "${key}" is too long (max ${rule.max} chars)`)
    return value
  }
  if (rule.kind === 'int') {
    if (typeof value !== 'number' || !Number.isInteger(value)) fail('board/invalid-setting', `setting "${key}" must be an integer`)
    // 早期版本 / 0.6.31 Ring2 ⑬：selfCheckMinutes 支持 0=关（其余必须在 5–240）；`allowZero` 仅对 0 放行。
    const hasZeroOrMin = Number.isInteger(rule.zeroOrMin)
    if (rule.allowZero === true && value === 0) return 0
    if (value < rule.min || value > rule.max) {
      fail('board/invalid-setting', hasZeroOrMin
        ? `setting "${key}" must be 0 or between ${rule.zeroOrMin} and ${rule.max}`
        : `setting "${key}" must be between ${rule.min} and ${rule.max}`)
    }
    if (hasZeroOrMin && value > 0 && value < rule.zeroOrMin) {
      fail('board/invalid-setting', `setting "${key}" must be 0 or between ${rule.zeroOrMin} and ${rule.max}`)
    }
    return value
  }
  if (rule.kind === 'boolean') {
    if (typeof value !== 'boolean') fail('board/invalid-setting', `setting "${key}" must be a boolean`)
    return value
  }
  if (rule.kind === 'number') {
    // 早期版本 / M5.2 R3：新增 number 校验 kind（0–1 浮点；早期版本 U 删占比门槛键后当前无键使用，保留通用校验能力）。
    if (typeof value !== 'number' || !Number.isFinite(value)) fail('board/invalid-setting', `setting "${key}" must be a number`)
    if (value < rule.min || value > rule.max) {
      fail('board/invalid-setting', `setting "${key}" must be between ${rule.min} and ${rule.max}`)
    }
    return value
  }
  if (rule.kind === 'enum') {
    // 早期版本 / 0.6.31 Ring1：新增 enum 校验 kind（`managerRotation`: reuse|per-chain）。
    const values = Array.isArray(rule.values) ? rule.values.filter((item) => typeof item === 'string') : []
    if (typeof value !== 'string' || !values.includes(value)) {
      fail('board/invalid-setting', `setting "${key}" must be one of ${values.join('|')}`)
    }
    return value
  }
  if (rule.kind === 'stringList') {
    // 早期版本 / 0.6.30：数组或逗号分隔字符串 ⇒ 归一为去重字符串数组；
    // 上限 maxItems（≤50）与单字符串 maxItem（≤200）。
    const maxItems = Number.isInteger(rule.maxItems) ? rule.maxItems : 50
    const maxItem = Number.isInteger(rule.maxItem) ? rule.maxItem : 200
    const rawItems = Array.isArray(value)
      ? value
      : (typeof value === 'string' ? value.split(',') : undefined)
    if (rawItems === undefined) fail('board/invalid-setting', `setting "${key}" must be a string array or a comma-separated string`)
    const items = []
    for (const item of rawItems) {
      if (typeof item !== 'string') fail('board/invalid-setting', `setting "${key}" items must be strings`)
      const text = item.trim()
      if (text === '') continue
      if (text.length > maxItem) fail('board/invalid-setting', `setting "${key}" item is too long (max ${maxItem} chars)`)
      if (!items.includes(text)) items.push(text)
    }
    if (items.length > maxItems) fail('board/invalid-setting', `setting "${key}" has too many items (max ${maxItems})`)
    return items
  }
  fail('board/invalid-setting', `setting "${key}" has an unsupported rule`)
}

/**
 * 纯函数：把补丁合并进当前设置（校验所有键；未知键拒绝）。
 * @param {object} current 当前有效设置
 * @param {object} patch 部分更新
 * @returns {{settings: object, changed: string[]}}
 */

export function mergeSettings(current, patch, options = {}) {
  if (!isObject(patch)) fail('board/invalid-settings', 'settings patch must be a JSON object')
  const capacity = isObject(options) ? options.capacity : undefined
  const base = { ...DEFAULT_SETTINGS, ...(isObject(current) ? current : {}) }
  const changed = []
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'schemaVersion' || key === 'revision' || key === 'platformSubagentCapacity') continue
    const validated = validateSetting(key, value, capacity)
    if (base[key] !== validated) {
      base[key] = validated
      changed.push(key)
    }
  }
  base.schemaVersion = DEFAULT_SETTINGS.schemaVersion
  return { settings: base, changed }
}

/**
 * 读 workspace 设置：文件缺失/损坏 ⇒ 默认值（不创建文件）；非法存储值回落默认并记录 ignored。
 * @param {string} workspace
 * @returns {Promise<{ok:true,path,settings,defaults,exists,ignored:string[],updatedAt:string|null}|{ok:false,code,message}>}
 */

export async function loadSettings(workspace, options = {}) {
  try {
    const capacity = isObject(options) ? options.capacity : undefined
    const path = settingsPathOf(workspace)
    let raw
    try {
      raw = JSON.parse(await readFile(path, 'utf8'))
    } catch (error) {
      const code = error !== null && typeof error === 'object' ? error.code : undefined
      if (code === 'ENOENT') return { ok: true, path, exists: false, settings: { ...DEFAULT_SETTINGS }, defaults: { ...DEFAULT_SETTINGS }, ignored: [], updatedAt: null }
      return { ok: true, path, exists: false, settings: { ...DEFAULT_SETTINGS }, defaults: { ...DEFAULT_SETTINGS }, ignored: ['unreadable-file'], updatedAt: null }
    }
    const settings = { ...DEFAULT_SETTINGS }
    const ignored = []
    let updatedAt = null
    if (isObject(raw)) {
      if (typeof raw.updatedAt === 'string') updatedAt = raw.updatedAt
      for (const [key, value] of Object.entries(raw)) {
        if (key === 'updatedAt' || key === 'schemaVersion') continue
        // 早期版本 R9/H2：NON_SCHEMA 键**代码级放行**（原样读入、⛔ 不记 ignored；
        // 消费方各自归一：archiveSettingsOf / runtime-config 旧嵌套读取）。
        if (NON_SCHEMA_SETTING_KEYS.includes(key)) {
          setOwnValue(settings, key, value)
          continue
        }
        try {
          setOwnValue(settings, key, validateSetting(key, value, capacity))
        } catch {
          ignored.push(key)
        }
      }
    } else {
      ignored.push('malformed-json')
    }
    for (const key of Object.keys(DEFAULT_SETTINGS)) if (settings[key] === undefined) settings[key] = DEFAULT_SETTINGS[key]
    return { ok: true, path, exists: true, settings, defaults: { ...DEFAULT_SETTINGS }, ignored, updatedAt }
  } catch (error) {
    return { ok: false, code: codeOf(error, 'board/settings-read-failed'), message: messageOf(error) }
  }
}

/**
 * 保存（部分更新）workspace 设置：校验 → 合并 → 原子写。
 * @param {string} workspace
 * @param {object} patch 部分字段
 * @returns {Promise<{ok:true,path,settings,changed:string[],updatedAt}|{ok:false,code,message}>}
 */

export async function saveSettings(workspace, patch, options = {}) {
  try {
    const current = await loadSettings(workspace, options)
    if (current.ok !== true) return current
    const { settings, changed } = mergeSettings(current.settings, patch, options)
    const updatedAt = new Date().toISOString()
    await writeJsonAtomic(current.path, { ...settings, updatedAt })
    return { ok: true, path: current.path, settings: { ...settings }, changed, updatedAt }
  } catch (error) {
    return { ok: false, code: codeOf(error, 'board/settings-write-failed'), message: messageOf(error) }
  }
}

/** 把平台子智能体容量镜像进设置视图（插件不自建并发上限，跟随平台）。 */

export function mirrorMaxConcurrent(settings, capacity) {
  if (!isObject(settings)) return settings
  if (!Number.isSafeInteger(capacity) || capacity <= 0) return settings
  return { ...settings, maxConcurrent: capacity, platformSubagentCapacity: capacity }
}

/**
 * 早期版本 A2：每会话并发只读读数（「每会话已用/上限」）。
 *
 * 纯派生（计数/判定全部在 `host/concurrency.js`，⛔ 不另造第二套）；`input.settings` = 已加载 settings,
 * `workers` = worker 公开记录（可跨工作区），`tickets` = 本工作区票 map。
 * 打回修（attempt2）：`input.workspace` 传入时按本工作区过滤（GET /scopes 的 workerRows 是全量；
 * 不过滤 ⇒ 多工作区 global.running 偏大）；`workspaceOfTicket` 用于记录缺 workspaceDir 时按票兜底。
 * 失败/缺参 ⇒ null（调用方如实显示「—」，⛔ 不伪造 0/上限）。
 * @param {{settings?:object, workers?:object[], tickets?:object, sessionId?:string, platformCapacity?:number,
 *   workspace?:string, workspaceOfTicket?:(ticketId:string)=>(string|undefined)}} [input]
 * @returns {object|null}
 */

export function perSessionConcurrencyReadingOf(input = {}) {
  try {
    const source = isObject(input) ? input : {}
    const settings = isObject(source.settings) ? source.settings : {}
    return sessionConcurrencyReading({
      workers: source.workers,
      tickets: source.tickets,
      sessionId: typeof source.sessionId === 'string' ? source.sessionId : '',
      maxConcurrentPerLead: Number.isInteger(settings.maxConcurrentPerLead) ? settings.maxConcurrentPerLead : DEFAULT_MAX_CONCURRENT_PER_LEAD,
      platformCapacity: source.platformCapacity,
      // 打回修：传了 workspace 才过滤（buildBoardSnapshot 的 workers 已由行级防线过滤；GET /scopes 需在此收口）。
      workspace: typeof source.workspace === 'string' ? source.workspace : undefined,
      workspaceOfTicket: typeof source.workspaceOfTicket === 'function' ? source.workspaceOfTicket : undefined,
    })
  } catch {
    return null
  }
}

