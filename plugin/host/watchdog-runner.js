/**
 * watchdog-runner.js — 早期版本 / 0.6.31 Ring2 ⑬
 * 「还有一件事，watchdog呢？刚刚另一个会话总管停摆了1小时没人管。应该在运行期保持隔一段时间自检。比如20分钟」
 *
 * 真机根因（lead 已诊断）：`host/watchdog.js` 阈值已有 20min，但接线 (`index.js`) 只扫
 * `resolveActiveWorkspace()` **单工作区** + `onAlerts` 只 trace ⇒ 另一个会话/工作区的总管停摆无人管。
 *
 * 本模块提供**多工作区巡检器**（接线层；`scanAlerts` 纯函数保持不动）：
 *  A. 多工作区枚举：① `ctx.get('workspaceRegistry')` 可列 API 只读探测 → ② `workspaceResolver.active()`
 *     → ③ 进程内已知集合 → ④ fallback 只读扫 `${DSH_HOME}/storages/session_projcache/sessions/*` 的
 *     `record.rows.workingDirectory.val`，过滤存在 `<ws>/.superagent/state.json`；**60s 缓存**；单区失败 fail-soft。
 *  B. 三落点（每告警，工作区内闭环）：① `watchdog/alert` 事件；② 该区 `state.watchdog={lastScanAt,alerts[]}`
 *     （cap 50、同 key 更新不重复、新在前）；③ 注入该区 lead（R1/T-20261205-676：目标 = 未归档
 *     `scope.leadSessionId` / 显式因果锚；工作区 lead 单例与 `deps.resolveLead` 回退已删除；解析不到 ⇒
 *     仅落账不注入，fail-soft）；
 *     **不跨工作区展示**。20min 冷却 + 连续两轮 severity→critical 一次升级；
 *     autoAction 默认 none（`mark-stalled` 仅只读标注 `ticket.stalled`，**不改状态机**）。
 *  C. `selfCheckMinutes`（默认 20；0=关；5–240）独立定时器：汇总全部已知工作区
 *     **按任务去重**的 running/needs_you/failed 计数（早期环4：环票折叠进链=1、链父单不计）、
 *     超时告警、安装门 pending、链 paused 超时；**2026-12-06 巡检改造**：每 tick（scope 活动门通过后）
 *     生成一行 `【巡检】链状态 + 可开工 scope + 安装门/等待用户 + 指针` 投给负责 lead
 *     （去离开判定；同一 lead 合并一行、不同 lead 各一行；scopeNudge/leadStall 只审计不注入）。
 * 全局间隔取已知 ws settings 最小正数，否则 20。
 *
 * 约束：零 `@deepseek-ai/*` import；注入 IO；永不抛。
 *
 * 早期版本 / 0.6.32：
 *  - C10 ⑳：告警 **dismiss（看板 POST action `watchdog.dismiss`）+ TTL 24h 自动过期 +
 * 审计事件（`watchdog/dismissed` / `watchdog/expired`）+ 看板入口/计数**；被 dismiss 的 key 在 TTL 内
 * 不再重复告警/注入（白名单与 C8 同源：已归档/插件自派会话不产生告警）。
 *  - D5：每工作区日志改走注入的 `traceAt(workspace, line)`（不再串到「最近解析工作区」的日志）；
 * 未提供 traceAt 时回落全局 trace（兼容旧调用/测试）。
 *  - O2：selfCheck 的 `installGatePending` **只计 running/paused 链**（stopped/done 残留
 *    pending gate 不再当常驻异常；链终态归一 cancelled 见 chain.js `clearTerminalInstallGate`）。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { ALERT_KIND, DEFAULT_THRESHOLDS, LEGACY_ALERT_KIND_MAP, scanAlerts, suggestActions } from './watchdog.js'
import { resolveDshHome, sessionsDirOf } from './session-usage.js'
// 早期版本 / 0.6.36 Ring1：root 会话校验迁到 `host/lead-session.js`（R1/T-20261205-676 后只保留
// `validateSession`/`rootSessionVerdictOf`；工作区级 lead 候选链已删除）。这里只保留失败码 import。
import { LEAD_SESSION_MISSING_CODE } from './lead-session.js'
// 早期版本 R5-L：工作区比较键实现收口到 host/workspace-root.js（单一来源；
// 旧私有副本 `normalizeWorkspaceKeyOf` 已删除，import 别名保留内部名字以缩小 diff）。
import { SUPERAGENT_DIR, workspaceKeyOf as normalizeWorkspaceKeyOf } from './workspace-root.js'
// 早期版本 R1-A：巡检消费 `state.longRuns`（**只读**）——
// 纯函数在 `host/longrun.js`（阈值=代码常量 10min，⛔ 新 settings 键/新字段）；本文件只做 scanOnce 接线；
// 命中行走既有告警账本/merge 冷却/注入漏斗（key=`longrun:<id>`，⛔ 新事件 kind）。
import {
  LONGRUN_PENDING_ALERT_TIMEOUT_MS,
  buildLongrunPendingAlert,
  buildLongrunPendingInstruction,
  longrunOverdueRowsOf,
} from './longrun.js'
// 早期版本 O2：installGate 只计活跃链（running/paused；单一口径见 ticket-identity.js）。
import { isActiveChainStatus } from './ticket-identity.js'
// 早期版本 / 0.6.37 环2：自检计数按六态口径（needs_you 排除 review-pending）。
import { NEEDS_YOU_REASON, positiveInt, toMs, textOf, fromChainStatus, fromTicketStatus, isReviewPending, isTerminalChain, isTerminalEquivalentTicket, isTerminalStatus, normalizeChain, normalizeTicket, chainPauseReasonOf, HOLD_NEXT_RING_PAUSED_REASON } from './status-normalize.js'
// 早期版本 / 0.6.37 环4：selfCheck 计数按**任务去重**
// （环票折叠进链=1、链父单不计）——与 board/client/status 同口径（active-tasks.js 单点实现）。
// 早期版本 S 环：
// **周期闸 = scope 活动门**（`idle-activation.js#scopeActivityOf`）：存在「进行中/排队/暂停/收口中」的 scope
// 才跑周期自检/巡检；全部归档/无 scope ⇒ 不工作（不扫描/不自检/不注入/不提示）。
// 原 早期版本「running+queued>0 才跑周期自检/巡检」的**票据活动闸已删除**（S 环）；任务计数仍用于自检摘要/签名。
// 早期环5：**同签名去重**单点纯函数仍保留
// （`selfcheck-quiet.js`）：同签名不再 20min 重发（+6h 长提醒）。
// ⛔ 不实现 design-card §F.2 全量 quietReason 机 / §F.3 DSH schedule seam（被修订 8/10/11 覆盖）。
// 早期环6：**秘书 hold 叠加静默** ——
// hold 生效期抑制周期自检/巡检的**注入**（真异常 critical/needs_you/escalation 仍注入；
// 告警账本/事件/巡检执行/escalation tick 不受影响），判定复用 `selfcheck-quiet.js#isHoldActiveOf`。
import {
  SELF_CHECK_LONG_REMIND_MS,
  SELF_CHECK_SUPPRESS_REASONS,
  activeHoldsOf,
  injectionAuditOf,
  selfCheckActivityOf,
  selfCheckDueOf,
  selfCheckSignatureOf,
} from './selfcheck-quiet.js'
// 早期版本 / 0.6.38 环1 A：周期自检摘要行「待你决定」= 统一聚合（needs-attention.js 单点实现；
// 与 `superagent_status.needsAttention` / 看板 counts.needsUser **同一函数**，⛔ 不得两套算法）。
// 早期版本-F11 环2：**注入侧复用同一噪声判定** `isNoiseArchivedManagerInfoAlertOf`
// （manager-archived info+advisory 聚合摘要不注入 lead；账本/面板只读保留；⛔ 第三套判据）。
import { isNoiseArchivedManagerInfoAlertOf, needsAttentionOf } from './needs-attention.js'
// 早期版本 / F9-D R2：**同 subject 单注入**——扫描注入成功后把 subject 键集合
// 传给 workspaceHook（→ escalation tick 跳过同对象重复注入）；subject 键单一来源=attention-subject.js
// （needs-attention.js 已 re-export；本文件直接 import 叶子以避免经聚合模块）。
import { attentionSubjectKeyOf } from './attention-subject.js'
// 早期版本 / 0.6.38 环1 B：自检 summary 补父单交付统计口径（已交付/已交接链父单；四处同源）。
import { deliveryStatsOf } from './delivery-stats.js'
// 早期版本 R2-A1：通知追踪字段白名单单一来源（host/notification-address.js）。
// 早期版本 R4-B1：selfcheck/injected|suppressed 既有事件追加通知四字段（同一白名单构造点）。
// 早期版本 R6-K：待裁变化通知的因果目标解析/兜底 trace 复用
// notification-address 单一映射（traceOriginSession / 归属解析 / 归档集合 / via 词表；⛔ 不另造第二套）。
import {
  NOTIFICATION_TRACE_VIA,
  notificationArchivedSessionIdsOf,
  notificationTargetEligibleOf,
  notificationTraceEventFieldsOf,
  pickNotificationTraceFields,
  traceOriginSession,
} from './notification-address.js'
// 早期版本 / 0.6.50 R3：**空闲激活 lead**（口径 v2）+
// **D2b-1 lead liveness 只读告警**。纯函数在 `host/idle-activation.js`；本文件只做 scope 活动门**之前**的接线
// （S 环起空闲提醒＝有活跃 scope + 无进行中任务；排队/暂停/待收口也算空闲，每 ≥ 阈值分钟重复一行）。
import {
  buildIdleActivationRecord,
  buildIdleNudgeText,
  idleActivationDecisionOf,
  leadLivenessDecisionOf,
  noRunningTasksOf,
  openScopeSummaryOf,
  scopeActivityOf,
  // T-20261204-580（nudge3 A2）：**scope 三态单点** —— 剩余项口径 + scope 级暂停读数，供
  // 活性看护定义域扩展 / workspace 级回退通道共用；scopeNudge/leadStall 由 `idle-activation.js` 内同源导出。
  scopeRemainingSummaryOf,
  scopeRemainingViewOf,
} from './idle-activation.js'
// 早期版本-F11 环1：**scope 督促**
// （未收口 scope ready/planned 项无活跃链、或链 paused/失败族超时 ⇒ 注入 lead 一行督促；
// 同签名 20min 去重；⛔ 不建票/不建链/不改状态）。纯函数决策层在 idle-activation.js，本文件只做
// `selfCheckOnce` 接线（复用既有单一通知漏斗 + 既有 `idle/nudge`/`selfcheck/suppressed` 事件 kind）。
// 早期版本-F11 环2：**lead 停滞监督**（ready 项无活跃链且
// 距上次推进 > 60min ⇒ 一行督促；paused/silent/hold 绝不催）+ 降噪（终态票告警即清 / advisory 摘要不注入 /
// actionable 白名单）；复用 R1 的候选/签名/20min 去重/注入/审计通道（双向去重，一轮最多一条 lead 注入）。
import {
  buildLeadStallRecord,
  buildLeadStallText,
  buildScopeNudgeRecord,
  buildScopeNudgeText,
  isLeadStallRecentOf,
  isScopeNudgeRecentOf,
  LEAD_STALL_DUE_REASONS,
  LEAD_STALL_SUPPRESS_REASONS,
  leadStallDecisionOf,
  leadStallRecordOf,
  SCOPE_NUDGE_DUE_REASONS,
  scopeNudgeDecisionOf,
  scopeNudgeRecordOf,
} from './idle-activation.js'
// 早期版本-F13 环1：**watchdog 巡检内存水位**
// （复用既有 `scanOnce` 巡检定时器，⛔ 新 timer；采样 `process.memoryUsage()` + `node:v8 getHeapStatistics().heap_size_limit`；
// 早期 R2：判定改 **V8 堆上限比例**（默认 0.50/0.60；无堆上限回退
// 1.5/1.8GiB）+ 本机临时覆盖（3 个扁平键；到期由既有 tick 自动回落）⇒ 仅经既有单一通知
// 漏斗后台注入活动 lead 一行 + 既有 `selfcheck/injected` 审计（reason=memory-watermark）；
// ⛔ 看板/attention/告警账本/自动暂停重启；同签名进程内去重 + 升级立即 + 回落清签名）。纯函数在 `host/memory-watch.js`。
import { getHeapStatistics } from 'node:v8'
import {
  MEMORY_ALERT_REMIND_MS,
  MEMORY_LEVELS,
  MEMORY_TARGET_KINDS,
  buildMemoryAlertText,
  buildMemoryQueueAlertText,
  memoryAlertDecisionOf,
  memoryLevelOf,
  memorySampleOf,
  memorySignatureOf,
  memoryTargetFallbackDecisionOf,
  memoryThresholdsOf,
  selectLatestNonTerminalChainOf,
  // 多工作区内存告警去重：唯一投递目标纯函数（memory-watch leaf）。
  selectMemoryDeliveryTargetOf,
} from './memory-watch.js'

// 早期版本-F13 环1 attempt2：**暂停期注入抑制判定**复用
// `host/scopes.js#workspacePauseReading`（用户暂停唯一派生：paused 行/pause carrier；`idle-activation.js:281` 同用法）；
// 秘书 hold 复用既有 `selfcheck-quiet.js#activeHoldsOf`（本文件已 import）。⛔ 新机制/新 timer/settings。
import { SCOPE_REASONS, normalizeScopes, scopeDependenciesReadingOf, workspacePauseReading } from './scopes.js'
// 2026-12-07 W1：巡检内容按 lead 归属 —— 链/票归属判定**单一权威** = `chain-authority.js`
// （`chain.scopeId` ∪ `scope.items[].chainId` 双源并集 + ambiguous/归档口径；⛔ 散读 `chain.scopeId`、⛔ 自造第二套）。
import { scopeBindingsOfChain, ticketScopeBindingOf } from './chain-authority.js'

/**
 * 早期版本-F13 环1 attempt2：暂停/秘书 hold 期内存水位注入**抑制原因**
 * （`selfcheck/suppressed` 既有 kind 的 payload.reason 值，写死；⛔ 新事件 kind）。
 */
const MEMORY_WATERMARK_SUPPRESS_REASONS = Object.freeze({
  PAUSED: 'paused',
  SECRETARY_HOLD: 'secretary-hold',
})

/** watchdog 设置默认值（⑬ E；仅 API，不做 UI）。 */
export const DEFAULT_WATCHDOG_SETTINGS = Object.freeze({
  watchdogEnabled: true,
  watchdogRunningTimeoutMinutes: 20,
  watchdogNeedsYouTimeoutMinutes: 60,
  watchdogScanIntervalSeconds: 60,
  selfCheckMinutes: 20,
  watchdogAutoAction: 'none',
  // 早期版本 R3：空闲激活阈值（分钟）——scope 未收口 + 无进行中任务 + lead
  // 最后激活超阈值 ⇒ 激活 lead「继续：scope 未收口，请推进」，此后每 ≥ 阈值分钟重复一行。
  // 早期版本 S 环：默认 60 → **20**（settings 值由 lead 维护）。
  // 0.6.75 新加批 A（T-20261129-327）：`0` = **关闭空闲激活投递**（范围 0–1440；归一化保留 0，
  // ⛔ 不再回落默认 20；判定层 `idleActivationDecisionOf` 对 `thresholdMs<=0` 返回 reason=disabled）。
  idleActivationMinutes: 20,
})

/** 设置范围（与 board SETTINGS_RULES 一致；`idleActivationMinutes` 0=关闭）。 */
const WATCHDOG_LIMITS = Object.freeze({
  runningTimeoutMinutes: { min: 5, max: 240 },
  needsYouTimeoutMinutes: { min: 5, max: 1440 },
  scanIntervalSeconds: { min: 10, max: 600 },
  selfCheckMinutes: { min: 5, max: 240 },
  idleActivationMinutes: { min: 0, max: 1440 },
})

/** autoAction 枚举。 */
const WATCHDOG_AUTO_ACTIONS = Object.freeze(['none', 'mark-stalled'])

/** `state.watchdog.alerts` 上限。 */
export const WATCHDOG_ALERTS_CAP = 50
/**
 * 早期版本 / 0.6.41 环5 R5-B：告警 `rounds` 上限。
 * 背景：现场 `watchdog/alert` rounds max=181（历史无上限，长挂告警每轮 +1 无限增长）⇒ 封顶防无界
 * 增长/噪音。语义：只封顶**账本/事件可见的轮次计数**（到顶后保持），⛔ 不影响首见/冷却/升级判定
 * （升级按 `escalatedAt` 一次性；提醒按 `notifiedAt`/提醒点）。
 */
export const WATCHDOG_ALERT_ROUNDS_CAP = 100
/** 告警通知冷却（20min；⛔ `running-timeout` 走 age 翻倍提醒点通道，见 RUNNING_TIMEOUT_REMIND_*）。 */
export const WATCHDOG_ALERT_COOLDOWN_MS = 20 * 60 * 1000
/**
 * 早期版本 / 0.6.38 环1 C：`running-timeout` 告警**再提醒策略**（⭐ 与其它告警 kind 的
 * 20min 冷却通道分离；其它 kind 冷却语义不变）：
 *  - 首次命中超时阈值 ⇒ 注入一次（1× 提醒点）；
 *  - 之后只在 **age 翻倍提醒点**（2×/4×/8×… 超时阈值）注入一次，⛔ 不再按 20min 冷却反复注入；
 *  - 相邻提醒点间隔随翻倍增长、**间隔封顶 2h**（`RUNNING_TIMEOUT_REMIND_INTERVAL_CAP_MS`）：
 * 间隔 = min(上次间隔×2, 2h) ⇒ 长跑告警不会无限稀疏，最长约每 2h 一次；
 *  - 同签名同 age 不重发（提醒点一旦跨过只注入一次；`notifiedAgeMs` 落告警账本行）。
 * 选「翻倍提醒点」而非「≥2h 才再提醒」的理由：①与 R3 验收「critical 后各翻倍点各 1 次、非翻倍点 0 次」
 * 直接对应、可判据化；②早期 20m→40m→80m 对合法长跑前 1h 只提醒 2 次、后期自然降频，噪声曲线优于固定 2h；
 * ③2h 封顶避免 8×/16× 之后提醒过稀（长时间真卡死仍会被看见）。
 */
export const RUNNING_TIMEOUT_REMIND_INTERVAL_CAP_MS = 2 * 60 * 60 * 1000

/**
 * 纯函数：`running-timeout` 的下一个提醒点（age 阈值 ms）。
 *
 * 序列：T, 2T, 4T, 8T, …（T = 超时阈值；相邻间隔逐次翻倍、封顶 `capMs`）。
 * 返回**严格大于** `previousAgeMs` 的第一个提醒点；入参非法 ⇒ 按 T 返回。
 *
 * @param {number} previousAgeMs 上一次注入时的 age（无 ⇒ 0）
 * @param {number} [thresholdMs] 超时阈值 T（缺省 DEFAULT_THRESHOLDS.runningTimeoutMs）
 * @param {{capMs?:number}} [options]
 * @returns {number}
 */
export function nextRunningTimeoutRemindAgeOf(previousAgeMs, thresholdMs, options = {}) {
  const capMs = Number.isFinite(options?.capMs) && options.capMs > 0 ? options.capMs : RUNNING_TIMEOUT_REMIND_INTERVAL_CAP_MS
  const threshold = Number.isFinite(thresholdMs) && thresholdMs > 0 ? thresholdMs : DEFAULT_THRESHOLDS.runningTimeoutMs
  const previous = Number.isFinite(previousAgeMs) && previousAgeMs > 0 ? previousAgeMs : 0
  let point = threshold
  let gap = threshold
  for (let index = 0; index < 4096; index += 1) {
    if (point > previous) return point
    point += Math.min(gap, capMs)
    gap = Math.min(gap * 2, capMs)
  }
  return point
}

/**
 * 纯函数：age 之前（含）最大的提醒点（旧账本行无 `notifiedAgeMs` 时用于推导「已注入过第几个点」）。
 * @param {number} ageMs
 * @param {number} [thresholdMs]
 * @param {{capMs?:number}} [options]
 * @returns {number|undefined}
 */
export function runningTimeoutRemindedPointOf(ageMs, thresholdMs, options = {}) {
  const capMs = Number.isFinite(options?.capMs) && options.capMs > 0 ? options.capMs : RUNNING_TIMEOUT_REMIND_INTERVAL_CAP_MS
  const threshold = Number.isFinite(thresholdMs) && thresholdMs > 0 ? thresholdMs : DEFAULT_THRESHOLDS.runningTimeoutMs
  const age = Number.isFinite(ageMs) && ageMs > 0 ? ageMs : 0
  let point = threshold
  let gap = threshold
  let hit
  for (let index = 0; index < 4096; index += 1) {
    if (point > age) break
    hit = point
    point += Math.min(gap, capMs)
    gap = Math.min(gap * 2, capMs)
  }
  return hit
}

/** 早期版本 C10：告警 TTL（24h）——超过 TTL 的持续告警自动 `expired`（audit `watchdog/expired`，不再常驻看板）。 */
export const WATCHDOG_ALERT_TTL_MS = 24 * 60 * 60 * 1000
// ---------------------------------------------------------------------------
// 早期版本 R6-K：
// **待裁内容变化通知（因果 lead 口径）**常量 —— 复用既有事件 kind/告警账本，零新 kind/settings/工具。
// ---------------------------------------------------------------------------
/** 兜底失败 fail-loud 单一 alert key 前缀：`notify-fallback-failed:<target>`（TTL 24h=既有告警账本默认，可 dismiss）。 */
export const NOTIFY_FALLBACK_FAILED_ALERT_PREFIX = 'notify-fallback-failed:'
/** 变化通知复用既有 `selfcheck/injected` kind 的 reason（Q5：零新 kind）。 */
export const ATTENTION_CHANGED_REASON = 'attention-changed'
/** `state.selfCheck.attentionNotified` 记录上限（防长期膨胀；超出按 key 稳定序保留末段）。 */
export const ATTENTION_NOTIFIED_CAP = 50
/** 一行变化通知最多列出的 top id 数。 */
export const ATTENTION_NOTICE_TOP_IDS = 5
/** needsAttention 四来源枚举/顺序（与 `needs-attention.js#needsAttentionOf.bySource` 同键；展示/签名/记录共用）。
 * 早期版本 / F9-E E2：followups 机制退役 ⇒ 来源键删除（⛔ 不再出现 followups 计数/签名段）。 */
export const ATTENTION_SOURCE_KEYS = Object.freeze(['escalations', 'reviewPending', 'installGate', 'watchdog'])
/** 兜底原因枚举（lead 12:52 写死：`archived|unreachable|missing`）。 */
export const ATTENTION_FALLBACK_REASONS = Object.freeze({
  ARCHIVED: 'archived',
  UNREACHABLE: 'unreachable',
  MISSING: 'missing',
})
/**
 * 早期版本 R6-K attempt2：fail-loud 告警**保活刷新间隔**。
 *
 * 背景（审阅 probe-k3 45×1min 实测）：既有 `mergeWatchdogAlerts` 对「本轮未再探测到」的行只在
 * `WATCHDOG_ALERT_COOLDOWN_MS`（20min）内保留 ⇒ 一次性 fail-loud 行约 21min 后从账本消失
 * （无活动场景永不再现），达不到 Q5「TTL 24h、可 dismiss、不静默丢」。
 * 保活口径：对 `ok:false` 且未 dismiss/未过 TTL 的失败批，每轮保证同 key 告警行存在，并把 `lastAt`
 * 刷新到 ≤ 本间隔内（使其始终落在既有 20min 保留窗口内）。⛔ 不改既有 merge 冷却语义、⛔ 不重复写事件。
 */
export const NOTIFY_FAILURE_KEEPALIVE_REFRESH_MS = 5 * 60 * 1000
/** 早期版本 C10：`state.watchdog.dismissed` 记录上限。 */
const WATCHDOG_DISMISSED_CAP = 100
/** 连续两轮未消失 ⇒ severity 升 critical（≥2 轮）。 */
const WATCHDOG_ESCALATE_ROUNDS = 2
/** 已知工作区枚举缓存（60s）。 */
const KNOWN_WORKSPACES_CACHE_MS = 60000
/** 每轮最多巡检工作区数（防异常环境失控）。 */
const KNOWN_WORKSPACES_LIMIT = 20
/** projcache 扫描预算（默认）。 */
const WORKSPACE_SCAN_BUDGET_MS = 400
const WORKSPACE_SCAN_MAX_FILES = 2000

/** 新增告警 kind（⑯/⑱ 复用 ⑬ 三落点）。 */
const EXTRA_ALERT_KINDS = Object.freeze({
  MANAGER_SPAWNED_SUBAGENT: 'manager-spawned-subagent',
  WORKER_SPAWNED_SUBAGENT: 'worker-spawned-subagent',
  MANAGER_TURN_ERROR: 'manager-turn-error',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * 早期版本 / v1 兼容退役 R2：账本 schema 闸错误（`state/schema-*`）必须可见/上抛，
 * ⛔ 静默吞成「无 state/旧快照/跳过工作区」。识别=code 前缀（本模块经注入 deps.readState 读账本）。
 */
const isSchemaGateErrorOf = (error) => error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-')
/** 秒→分钟。 */
const minutesToMs = (minutes, fallbackMinutes) => {
  const value = Number.isInteger(minutes) && minutes > 0 ? minutes : fallbackMinutes
  return value * 60000
}

/**
 * 归一化 watchdog 设置（非法/缺失 ⇒ 默认；永不抛）。
 * @param {object} settings workspace settings 对象
 * @returns {{watchdogEnabled:boolean, watchdogRunningTimeoutMinutes:number, watchdogNeedsYouTimeoutMinutes:number,
 *   watchdogScanIntervalSeconds:number, selfCheckMinutes:number, watchdogAutoAction:'none'|'mark-stalled'}}
 */
export function normalizeWatchdogSettings(settings) {
  const raw = isObject(settings) ? settings : {}
  const intInRange = (value, range, fallback) => (
    Number.isInteger(value) && value >= range.min && value <= range.max ? value : fallback
  )
  const selfCheckRaw = raw.selfCheckMinutes
  const selfCheckMinutes = selfCheckRaw === 0
    ? 0
    : intInRange(selfCheckRaw, WATCHDOG_LIMITS.selfCheckMinutes, DEFAULT_WATCHDOG_SETTINGS.selfCheckMinutes)
  return {
    watchdogEnabled: raw.watchdogEnabled === undefined ? DEFAULT_WATCHDOG_SETTINGS.watchdogEnabled : raw.watchdogEnabled === true,
    watchdogRunningTimeoutMinutes: intInRange(raw.watchdogRunningTimeoutMinutes, WATCHDOG_LIMITS.runningTimeoutMinutes, DEFAULT_WATCHDOG_SETTINGS.watchdogRunningTimeoutMinutes),
    watchdogNeedsYouTimeoutMinutes: intInRange(raw.watchdogNeedsYouTimeoutMinutes, WATCHDOG_LIMITS.needsYouTimeoutMinutes, DEFAULT_WATCHDOG_SETTINGS.watchdogNeedsYouTimeoutMinutes),
    watchdogScanIntervalSeconds: intInRange(raw.watchdogScanIntervalSeconds, WATCHDOG_LIMITS.scanIntervalSeconds, DEFAULT_WATCHDOG_SETTINGS.watchdogScanIntervalSeconds),
    selfCheckMinutes,
    watchdogAutoAction: WATCHDOG_AUTO_ACTIONS.includes(textOf(raw.watchdogAutoAction)) ? textOf(raw.watchdogAutoAction) : DEFAULT_WATCHDOG_SETTINGS.watchdogAutoAction,
    // 早期版本 R3：空闲激活阈值（非法/越界 ⇒ 默认 20）。
    // 0.6.75 新加批 A：`0` 合法 = 关闭（保留 0 交由判定层 `idleActivationDecisionOf` reason=disabled）。
    idleActivationMinutes: intInRange(raw.idleActivationMinutes, WATCHDOG_LIMITS.idleActivationMinutes, DEFAULT_WATCHDOG_SETTINGS.idleActivationMinutes),
  }
}

/** 设置 → scanAlerts 阈值覆盖。 */
export function thresholdsOfSettings(settings) {
  const normalized = normalizeWatchdogSettings(settings)
  return {
    runningTimeoutMs: minutesToMs(normalized.watchdogRunningTimeoutMinutes, DEFAULT_WATCHDOG_SETTINGS.watchdogRunningTimeoutMinutes),
    needsYouTimeoutMs: minutesToMs(normalized.watchdogNeedsYouTimeoutMinutes, DEFAULT_WATCHDOG_SETTINGS.watchdogNeedsYouTimeoutMinutes),
    chainPausedTimeoutMs: DEFAULT_THRESHOLDS.chainPausedTimeoutMs,
    terminalGraceMs: DEFAULT_THRESHOLDS.terminalGraceMs,
    memoryBlockedTimeoutMs: DEFAULT_THRESHOLDS.memoryBlockedTimeoutMs,
    // 早期版本 Ring2：B1 顶层 manager 活动阈值 / E 历史票超龄阈值（默认常量，
    // 不新增 settings 键；测试/宿主可经 thresholds 覆盖）。
    managerSilentMs: DEFAULT_THRESHOLDS.managerSilentMs,
    historicalTicketAgeMs: DEFAULT_THRESHOLDS.historicalTicketAgeMs,
  }
}

/** 告警唯一 key（同区去重/更新）。 */
export function alertKeyOf(alert) {
  const i = isObject(alert) ? alert : {}
  const subject = textOf(i.ticketId) || textOf(i.chainId) || textOf(i.sessionId) || textOf(i.key) || '-'
  return `${textOf(i.kind) || 'alert'}:${subject}`
}

/**
 * 早期版本 / 0.6.41 环5 R5-B：
 * 告警 `rounds` 封顶（生产 merge 与事件 payload 共用；投影脚本复用同一函数）。
 * @param {unknown} rounds
 * @returns {number} 1..WATCHDOG_ALERT_ROUNDS_CAP
 */
export function watchdogAlertRoundsOf(rounds) {
  return Math.min(Math.max(positiveInt(rounds), 1), WATCHDOG_ALERT_ROUNDS_CAP)
}

/**
 * 早期版本 / 0.6.41 环5 R5-B：
 * `inject-queue-limit`（同轮注入配额上限 ⇒ 未送达）单独标记字段（生产事件与投影共用）。
 * @param {unknown} injectedCode
 * @returns {object} 命中 ⇒ `{undelivered:true, undeliveredReason:'inject-queue-limit'}`；否则 `{}`
 */
export function watchdogAlertUndeliveredMarkOf(injectedCode) {
  return textOf(injectedCode) === 'inject-queue-limit' ? { undelivered: true, undeliveredReason: 'inject-queue-limit' } : {}
}

/**
 * 早期版本 R8b（收敛版）：
 * 通知漏斗审计字段（**可选追加**；注入器未返回审计 ⇒ 返回 `{}`，事件/记录字段逐字不变）。
 * 可追踪链：`targetSessionId` + `sourceSessionId` + `tracePath` + `objectRefs` + `resolvedVia`（+ legacy）。
 * @param {object} [result] 注入器返回（生产=`index.js` 单一通知漏斗，`result.audit`）
 * @returns {object}
 */
function traceAuditFieldsOf(result) {
  const audit = isObject(result?.audit) ? result.audit : undefined
  if (audit === undefined) return {}
  // 早期版本 R2-A1：复用单一白名单（text 口径：字符串非空才落；字段集合不变）。
  return pickNotificationTraceFields(audit)
}

/**
 * 早期版本 / 0.6.41 环5 R5-B：
 * `watchdog/alert` 事件 payload **单一构造点**（生产巡检/外部告警共用；环5 投影脚本复用同一函数）。
 *  - L3-② `rounds` 封顶 `WATCHDOG_ALERT_ROUNDS_CAP`（长挂告警计数不无界增长）；
 *  - L3-③ `inject-queue-limit`（同轮注入配额上限 ⇒ **未送达**）单独标记 `undelivered:true`，
 * 与 `injectedCode` 同源、不伪造已送达；其它失败码不标（仍是「尝试失败」语义）。
 * @param {{workspace?:string, alert?:object, audit?:object, at?:string}} [input]
 * @returns {object}
 */
export function buildWatchdogAlertEventPayload(input = {}) {
  const i = isObject(input) ? input : {}
  const alert = isObject(i.alert) ? i.alert : {}
  const audit = isObject(i.audit) ? i.audit : {}
  const injectedCode = audit.injectedCode ?? null
  return {
    kind: 'watchdog/alert',
    workspace: textOf(i.workspace),
    ticketId: alert.ticketId ?? null,
    chainId: alert.chainId ?? null,
    sessionId: alert.sessionId ?? null,
    alertKind: alert.kind,
    severity: alert.severity,
    ageMs: alert.ageMs,
    rounds: watchdogAlertRoundsOf(alert.rounds),
    message: alert.message,
    injectedTo: audit.injectedTo ?? null,
    injectedMode: audit.injectedMode ?? null,
    injectedOk: audit.injectedOk === true,
    injectedCode,
    injectedAt: audit.injectedAt ?? null,
    ...watchdogAlertUndeliveredMarkOf(injectedCode),
    // 早期版本 R8b（收敛版）：通知可追踪字段（复用既有 `watchdog/alert` kind；字段可选追加、无 migration）。
    // 早期版本 R2-A1：白名单/复制口径收敛到单一实现（text 口径；字段集合与旧展开逐字一致）。
    ...pickNotificationTraceFields(audit),
    // 早期版本 R6-K：兜底原因（`archived|unreachable|missing` 等）——只增可选字段；
    // 旧事件无该字段时逐字不变。
    ...(textOf(audit.fallbackReason) === '' ? {} : { fallbackReason: textOf(audit.fallbackReason) }),
    at: textOf(i.at) || new Date().toISOString(),
  }
}

/**
 * 早期环2：旧 alert kind → 新 kind（读兼容；dismissed/已存 alerts 行归一）。
 * 例：`failed-unhandled:T-1` ⇒ `needs-you-failed:T-1`（同 key 不重复告警/不重复注入）。
 */
function normalizeAlertKindValue(value) {
  const kind = textOf(value)
  // 早期版本 / F9-C R4：只认自有键（`constructor` 等原型键不得返回 Function 当 kind）。
  return (Object.hasOwn(LEGACY_ALERT_KIND_MAP, kind) ? LEGACY_ALERT_KIND_MAP[kind] : undefined) ?? kind
}

/** 归一化 alert key（旧 kind 前缀 → 新 kind 前缀；非字符串原样）。 */
function normalizeAlertKey(key) {
  const text = textOf(key)
  if (text === '') return text
  const index = text.indexOf(':')
  if (index <= 0) return normalizeAlertKindValue(text)
  return `${normalizeAlertKindValue(text.slice(0, index))}${text.slice(index)}`
}

/** 64 位内时间戳（ms）安全格式化为 ISO。 */
const iso = (ms) => new Date(ms).toISOString()

/**
 * 早期版本-F13 环1：生产默认 V8 堆上限读取（`node:v8 getHeapStatistics().heap_size_limit`）。
 * 不可得/非法 ⇒ undefined（调用方 fail-soft：不判级、不注入、⛔ 假分母兜底）。永不抛。
 */
function defaultHeapLimitBytesOf() {
  try {
    const stats = getHeapStatistics()
    const limit = isObject(stats) ? stats.heap_size_limit : undefined
    return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : undefined
  } catch {
    return undefined
  }
}

/**
 * 已知工作区枚举器（多来源 fail-soft + 60s 缓存）。
 *
 * @param {object} deps
 * @param {()=>string|undefined} [deps.activeWorkspace] resolver.active() 权威工作区
 * @param {()=>Iterable<string>} [deps.knownWorkspaces] 进程内已知集合（工具/看板 hook 累积）
 * @param {(ws:string)=>boolean} [deps.hasStateFile] 是否存在 `.superagent/state.json`
 * @param {()=>Promise<object[]>|object[]} [deps.probeRegistry] workspaceRegistry 可列 API 探测（返回 `{workingDirectory|cwd|root|path}` 数组）
 * @param {()=>Promise<string[]>} [deps.scanProjcache] projcache 只读扫描（默认实现见 `scanProjcacheWorkspaces`）
 * @param {number} [deps.cacheMs]
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>number} [deps.now]
 * **sources 口径（早期版本 R4）**：`sources.<source>Count` = 该来源贡献的**去重后**工作区数
 * （`registryCount`/`resolver-activeCount`/`known-setCount`/`projcacheCount`）；`sources.registry` 与
 * `sources.projcache` 保留来源 label（`workspaceRegistry*` / `scanned=N` / `failed`），计数不再覆盖 label。
 * @returns {{list:()=>Promise<{workspaces:string[], sources:object, cached:boolean}>, reset:()=>void}}
 */
export function createKnownWorkspaceLister(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const cacheMs = Number.isFinite(d.cacheMs) && d.cacheMs >= 0 ? d.cacheMs : KNOWN_WORKSPACES_CACHE_MS
  const clock = typeof d.now === 'function' ? d.now : () => Date.now()
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const normalizer = typeof d.normalizeWorkspace === 'function' ? d.normalizeWorkspace : normalizeWorkspaceKeyOf
  const hasStateFile = typeof d.hasStateFile === 'function' ? d.hasStateFile : () => true
  const rawScan = typeof d.scanProjcache === 'function' ? d.scanProjcache : (options) => scanProjcacheWorkspaces(options)
  const cache = { at: 0, value: null }
  let lastError = null

  /** 探测 workspaceRegistry 的可列 API（只读；失败返回 [] + trace source=unavailable）。 */
  async function registryWorkspaces() {
    const out = []
    let source = 'unavailable'
    try {
      const probe = typeof d.probeRegistry === 'function' ? d.probeRegistry() : undefined
      const value = probe !== null && typeof probe?.then === 'function' ? await probe : probe
      if (Array.isArray(value)) {
        for (const row of value) {
          const ws = textOf(row?.workingDirectory) || textOf(row?.cwd) || textOf(row?.root) || textOf(row?.path) || textOf(row)
          if (ws !== '') out.push(ws)
        }
        source = out.length > 0 ? 'workspaceRegistry' : 'registry-empty'
      }
    } catch {
      source = 'registry-probe-failed'
    }
    return { out, source }
  }

  async function list() {
    const nowMs = clock()
    if (cache.value !== null && nowMs - cache.at <= cacheMs) return { ...cache.value, cached: true }
    const sources = {}
    const workspaces = []
    const seen = new Set()
    const add = (ws, source) => {
      // ⚠ 存在性检查用**原始路径**（normalize 会小写，反而查不到真实文件）；去重用归一 key。
      const raw = textOf(ws)
      if (raw === '') return
      let keep = true
      try { keep = hasStateFile(raw) !== false } catch { keep = true }
      if (keep !== true) { sources.filteredNoState = (sources.filteredNoState ?? 0) + 1; return }
      const key = normalizer(raw)
      if (key === '' || seen.has(key)) return
      seen.add(key)
      workspaces.push(raw)
      // 早期版本 R4：**计数键与来源标签分离**（`<source>Count`）——旧实现写 `sources[source]`，
      // 随后 `sources.registry = registry.source`（label）把计数覆盖成 `workspaceRegistry<N>`；projcache 的
      // `scanned=N` label 同样会被计数拼接污染。计数一律落 `<source>Count`，label 字段保持可读。
      sources[`${source}Count`] = (sources[`${source}Count`] ?? 0) + 1
    }
    // ① workspaceRegistry 可列 API
    try {
      const registry = await registryWorkspaces()
      sources.registry = registry.source
      for (const ws of registry.out) add(ws, 'registry')
    } catch { sources.registry = 'failed' }
    // ② resolver.active()
    try {
      if (typeof d.activeWorkspace === 'function') {
        const active = d.activeWorkspace()
        if (textOf(active) !== '') add(active, 'resolver-active')
      }
    } catch { sources.resolver = 'failed' }
    // ③ 进程内已知集合
    try {
      if (typeof d.knownWorkspaces === 'function') {
        for (const ws of d.knownWorkspaces() ?? []) {
          if (textOf(ws) !== '') add(ws, 'known-set')
        }
      }
    } catch { sources.knownSet = 'failed' }
    // ④ projcache 只读扫描（过滤有 state.json 的目录）
    if (workspaces.length === 0) {
      try {
        const scanned = await rawScan({ budgetMs: d.scanBudgetMs, maxFiles: d.scanMaxFiles, now: clock })
        sources.projcache = `scanned=${scanned?.scanned ?? 0}`
        for (const ws of scanned?.workspaces ?? []) if (hasStateFile(ws)) add(ws, 'projcache')
      } catch (error) {
        sources.projcache = 'failed'
        lastError = error instanceof Error ? error.message : String(error)
      }
    }
    // 全部来源都空 ⇒ 仍尝试 projcache（active/known 可能只是 fallback 目录）。
    if (workspaces.length === 0 && sources.projcache === undefined) {
      try {
        const scanned = await rawScan({ budgetMs: d.scanBudgetMs, maxFiles: d.scanMaxFiles, now: clock })
        sources.projcache = `scanned=${scanned?.scanned ?? 0}`
        for (const ws of scanned?.workspaces ?? []) if (hasStateFile(ws)) add(ws, 'projcache')
      } catch { sources.projcache = 'failed' }
    }
    // ⚠ 存在性检查已在 add() 内按**原始路径**完成（normalize 后小写会查不到真实文件）。
    const filtered = workspaces.slice(0, KNOWN_WORKSPACES_LIMIT)
    const value = { workspaces: filtered, sources, lastError }
    cache.at = nowMs
    cache.value = value
    traceFn(`watchdog workspaces: ${value.workspaces.length} sources=${JSON.stringify(sources)}`)
    return { ...value, cached: false }
  }

  return {
    list,
    reset: () => { cache.at = 0; cache.value = null },
  }
}

/**
 * 只读扫描 projcache 会话目录，收集 distinct 工作区（`record.rows.workingDirectory.val` 优先，
 * `record.identity.cwd` 兜底）。带文件数上限 + 时间预算；永不抛。
 * @param {{homeDir?:string, budgetMs?:number, maxFiles?:number, now?:()=>number}} [options]
 * @returns {Promise<{ok:boolean, workspaces:string[], scanned:number, truncated:boolean, dir?:string}>}
 */
export async function scanProjcacheWorkspaces(options = {}) {
  const opts = isObject(options) ? options : {}
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const budgetMs = Number.isFinite(opts.budgetMs) && opts.budgetMs > 0 ? opts.budgetMs : WORKSPACE_SCAN_BUDGET_MS
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : WORKSPACE_SCAN_MAX_FILES
  const deadline = clock() + budgetMs
  const workspaces = []
  const seen = new Set()
  let scanned = 0
  let truncated = false
  try {
    const home = resolveDshHome(opts.homeDir)
    if (home === '') return { ok: false, workspaces, scanned, truncated, code: 'no-dsh-home' }
    const dir = sessionsDirOf(home)
    if (dir === '') return { ok: false, workspaces, scanned, truncated, code: 'no-sessions-dir' }
    let names
    try {
      names = await readdir(dir)
    } catch {
      return { ok: false, workspaces, scanned, truncated, code: 'sessions-dir-unreadable', dir }
    }
    for (const name of names) {
      if (scanned >= maxFiles) { truncated = true; break }
      if (clock() > deadline) { truncated = true; break }
      if (!name.endsWith('.json')) continue
      scanned += 1
      try {
        const text = await readFile(join(dir, name), 'utf8')
        const parsed = JSON.parse(text)
        const record = isObject(parsed) && isObject(parsed.record) ? parsed.record : parsed
        const rows = isObject(record?.rows) ? record.rows : undefined
        const fromRows = textOf(isObject(rows) && isObject(rows.workingDirectory) ? rows.workingDirectory.val : undefined)
        const ws = fromRows !== '' ? fromRows : textOf(isObject(record?.identity) ? record.identity.cwd : undefined)
        if (ws === '') continue
        const key = normalizeWorkspaceKeyOf(ws)
        if (seen.has(key)) continue
        seen.add(key)
        workspaces.push(ws)
        if (workspaces.length >= 50) { truncated = true; break }
      } catch { /* skip unreadable/corrupt */ }
    }
    return { ok: true, workspaces, scanned, truncated, dir }
  } catch (error) {
    return { ok: false, workspaces, scanned, truncated, code: 'internal', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 早期版本：lead 解析已迁到 `host/lead-session.js`。
 * ⛔ 本模块不再取「链 originSessionId」作 lead 解析（per-ticket 下=链创建总管，真机缺陷根因）；
 * 保留同名导出仅为旧单测/调用方兼容（语义=候选链第一个 **未校验** 候选，生产路径必须用
 * `createLeadSessionResolver().resolve()`，见 `deps.resolveLead`）。
 */

/** C9：短标题上限（与 client.js 同口径：≤24 字符/汉字，首句优先）。 */
export const SHORT_ALERT_MAX = 24

/**
 * C9：把长文本压成「一行短标题」（首句优先；超出 max 截断加 …；空白归一）。永不抛。
 * @param {string} value
 * @param {number} [max]
 * @returns {string}
 */
export function shortAlertText(value, max = SHORT_ALERT_MAX) {
  const limit = Number.isInteger(max) && max > 3 ? max : SHORT_ALERT_MAX
  const raw = textOf(value).replace(/\s+/g, ' ')
  if (raw === '') return ''
  const firstClause = raw.split(/[。！？；;!?\n]/)[0]?.trim() ?? ''
  const base = firstClause !== '' ? firstClause : raw
  return base.length > limit ? `${base.slice(0, limit - 1)}…` : base
}

/** 告警注入文本（**一行** + 计数 + 指针；C9：长文留 detail/工具可查）。 */
export function buildAlertInjectionText(workspace, alert, options = {}) {
  const i = isObject(alert) ? alert : {}
  const opts = isObject(options) ? options : {}
  const severity = textOf(i.severity) || 'warning'
  const action = shortAlertText(textOf(i.suggestAction) || suggestActions(i), 32)
  const subject = shortAlertText(textOf(i.message) || textOf(i.kind) || '异常')
  const dueCount = Number.isInteger(opts.dueCount) && opts.dueCount > 0 ? opts.dueCount : 1
  const totalCount = Number.isInteger(opts.totalCount) && opts.totalCount > 0 ? opts.totalCount : dueCount
  const pointer = textOf(opts.pointer) || `${workspace}/${SUPERAGENT_DIR}/state.json#watchdog.alerts`
  const key = textOf(i.key)
  return `【watchdog ${severity}】${subject}｜本轮 ${dueCount} 条 / 共 ${totalCount} 条${key === '' ? '' : `｜key=${key}`}｜建议：${action}｜指针：${pointer}`
}

// ---------------------------------------------------------------------------
// 早期版本 R6-K：
// **待裁内容变化通知（因果 lead 口径）纯函数段**（零 IO、永不抛）。
//
// 口径（lead 12:45/12:50/12:52 + Q5 裁定，逐条对应 range-review §2K 改动点）：
//  ① 目标解析=**因果来源优先**：needsAttention item → 其对象引用（escalation 行内 originSessionId 等显式来源 /
//     escalation.chainId|ticketId / installGate.chainId / watchdog alert 行 / 票号）→ 复用
//     `notification-address.js#traceOriginSession`
// 单一映射回溯最初会话（链 owner / 票 origin / scope.createdBy / 记录来源；⛔ 不另造映射）。
//  **活动 lead 仅兜底**（因果目标 archived/unreachable/missing ⇒ 最近活跃 lead，见 runner 内
//  `sendNoticeWithFallback`；trace 落 resolvedVia=`fallback-active-lead` + fallbackReason）。
//  ② 变化即通知：按 item 的因果 session 分组（同 session 多条合并一行）；幂等 key =
//     hash(sessionId + sorted ids) 存 `state.selfCheck.attentionNotified`（条目消失/归零复位）。
//  ③ 复用既有 `selfcheck/injected` kind + reason=`attention-changed`（⛔ 零新 kind；Q5）。
//  ④ 15min 自检与 signature 抑制语义不变：本通知**不经活动闸**（不依赖 running/queued）。
// ---------------------------------------------------------------------------

/** FNV-1a 32bit 稳定短哈希（同输入同输出、跨进程/跨平台稳定；纯函数、永不抛）。 */
export function stableHashOf(value) {
  const text = textOf(value)
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

/**
 * 变化通知分组幂等 key：`attn-<hash(sessionId|sorted ids)>`（lead 12:45「ids hash，同批一次」）。
 * @param {string} sessionId 因果 session（无归属 ⇒ ''）
 * @param {string[]} ids needsAttention item id 列表
 * @returns {string}
 */
export function attentionNoticeKeyOf(sessionId, ids) {
  const list = (Array.isArray(ids) ? ids : []).map((id) => textOf(id)).filter((id) => id !== '').sort()
  return `attn-${stableHashOf(`${textOf(sessionId)}|${list.join(',')}`)}`
}

/** 读 `state.selfCheck.attentionNotified` 记录（只保留对象行；缺失/非法 ⇒ {}）。 */
export function attentionNotifiedOf(state) {
  const doc = isObject(state) ? state : {}
  const selfCheck = isObject(doc.selfCheck) ? doc.selfCheck : {}
  const raw = isObject(selfCheck.attentionNotified) ? selfCheck.attentionNotified : {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isObject(value)) continue
    out[textOf(key)] = { ...value }
  }
  return out
}

/** 顶层/链内 followup 行读取已随 F9-E E2 退役（needsAttention 不再产出 followups 来源 ⇒ 无按 id 反查需求）。 */

/** 升级行（state.escalations 数组/对象两形状；按 key/id 反查；找不到 ⇒ undefined）。 */
function escalationRowOf(state, id) {
  const target = textOf(id)
  if (target === '') return undefined
  const doc = isObject(state) ? state : {}
  try {
    const raw = Array.isArray(doc.escalations)
      ? doc.escalations
      : (isObject(doc.escalations) ? Object.values(doc.escalations) : [])
    for (const row of raw) {
      if (!isObject(row)) continue
      if (textOf(row.key) === target || textOf(row.id) === target) return row
    }
  } catch { /* fail-soft */ }
  return undefined
}

/** watchdog 告警行（按 item id=key 反查；找不到 ⇒ undefined）。 */
function watchdogAlertRowOf(state, id) {
  const target = textOf(id)
  if (target === '') return undefined
  const doc = isObject(state) ? state : {}
  try {
    const rows = isObject(doc.watchdog) && Array.isArray(doc.watchdog.alerts) ? doc.watchdog.alerts : []
    for (const row of rows) {
      if (isObject(row) && textOf(row.key) === target) return row
    }
  } catch { /* fail-soft */ }
  return undefined
}

/**
 * 单个 needsAttention item → 通知寻址上下文（对象引用；喂 `traceOriginSession`/漏斗的中间量展开）。
 * 只读、纯函数、永不抛；⛔ 不猜目标（无引用 ⇒ 空对象 ⇒ 归无归属组）。
 * @param {object} state
 * @param {object} item `needsAttentionOf().items[]`
 * @returns {object}
 */
export function attentionItemContextOf(state, item) {
  const i = isObject(item) ? item : {}
  const doc = isObject(state) ? state : {}
  const ctx = {}
  const source = textOf(i.source)
  const ticketId = textOf(i.ticketId)
  const chainId = textOf(i.chainId)
  if (ticketId !== '') ctx.ticketId = ticketId
  if (chainId !== '') ctx.chainId = chainId
  try {
    let row
    if (source === 'escalations') row = escalationRowOf(doc, textOf(i.id))
    else if (source === 'watchdog') row = watchdogAlertRowOf(doc, textOf(i.id))
    if (isObject(row)) {
      if (source === 'escalations') ctx.escalation = row
      else if (source === 'watchdog') ctx.alert = row
      // 行内显式来源字段（因果来源优先；与 traceOriginSession ① 同字段口径）。
      for (const field of ['originSessionId', 'callerSessionId', 'createdBy', 'by', 'sourceSessionId']) {
        const value = textOf(row[field])
        if (value !== '') ctx[field] = value
      }
    }
    if (source === 'installGate' && chainId !== '') ctx.installGate = { chainId }
  } catch { /* fail-soft：无上下文 ⇒ 归无归属 */ }
  return ctx
}

/**
 * 因果解析失败原因归类（lead 12:52 写死三值 `archived|unreachable|missing`）：
 *  - 任一候选因 archived-session 被拒 ⇒ `archived`；
 *  - 有票/链/scope 引用但对象缺失（*missing）⇒ `missing`；
 *  - 其余（无归属候选/不可判定）⇒ `missing`（无因果目标）。
 * @param {object} traced `traceOriginSession` 结果
 * @returns {'archived'|'unreachable'|'missing'}
 */
export function attentionUnresolvedReasonOf(traced) {
  const rows = Array.isArray(traced?.considered) ? traced.considered : []
  if (rows.some((row) => isObject(row) && row.accepted === false && textOf(row.reason) === 'archived-session')) {
    return ATTENTION_FALLBACK_REASONS.ARCHIVED
  }
  if (rows.some((row) => isObject(row) && row.accepted === false && /-missing$|missing$/u.test(textOf(row.reason)))) {
    return ATTENTION_FALLBACK_REASONS.MISSING
  }
  return ATTENTION_FALLBACK_REASONS.MISSING
}

/**
 * 因果解析失败时**被拒的候选 session**（archived/账本过滤等；供兜底 trace/fail-loud key 保留因果归属）。
 * @param {object} traced `traceOriginSession` 结果
 * @returns {string}
 */
export function attentionRejectedSessionIdOf(traced) {
  const rows = Array.isArray(traced?.considered) ? traced.considered : []
  for (const row of rows) {
    if (!isObject(row) || row.accepted === true) continue
    const id = textOf(row.sessionId)
    if (id !== '') return id
  }
  return ''
}

/**
 * **变化通知规划纯函数**（range-review §2K ②）：按 needsAttention item 的**因果 session 分组**，
 * 同 session 多条合并一行；幂等 key=`hash(sessionId+sorted ids)`；对比 `previous` 记录标记 changed。
 *
 * - 无 item ⇒ `groups:[]`、`records:{}`（**归零复位**：条目消失后记录清空，下次新增再通知一次）。
 * - `previous` 缺省读 `state.selfCheck.attentionNotified`；`pending:true`（上次中断）视为可重试⇒changed。
 * - 因果解析复用 `traceOriginSession`（notification-address 单一映射；含账本/归档过滤）。
 *
 * @param {object} state `storage.readState()` 视图或原始 state（只读）
 * @param {object} [previous] 上一轮记录（缺省读 state）
 * @param {{maxTopIds?:number, maxRecordIds?:number, archivedIds?:Set<string>}} [options]
 *   `archivedIds`：registry/state 已归档会话集合（生产由 runner 合并注入；缺省=state 派生集合）
 *   —— 因果候选被归档过滤后 ⇒ 该组归无归属（reason=archived），由活动 lead 兜底路径处理。
 * @returns {{total:number, bySource:object, groups:Array<object>, records:object, changedCount:number}}
 */
export function attentionNoticePlanOf(state, previous, options = {}) {
  const doc = isObject(state) ? state : {}
  const opts = isObject(options) ? options : {}
  const maxTop = Number.isInteger(opts.maxTopIds) && opts.maxTopIds > 0 ? opts.maxTopIds : ATTENTION_NOTICE_TOP_IDS
  const maxRecordIds = Number.isInteger(opts.maxRecordIds) && opts.maxRecordIds > 0 ? opts.maxRecordIds : ATTENTION_NOTIFIED_CAP
  const traceOpts = opts.archivedIds instanceof Set ? { archivedIds: opts.archivedIds } : {}
  const previousRecords = isObject(previous) ? previous : attentionNotifiedOf(doc)
  let attention = { total: 0, bySource: {}, items: [] }
  try { attention = needsAttentionOf(doc) } catch { /* fail-soft：无聚合 ⇒ 空 */ }
  const bySourceZero = { escalations: 0, reviewPending: 0, installGate: 0, watchdog: 0 }
  const groupsBySession = new Map()
  try {
    for (const item of Array.isArray(attention.items) ? attention.items : []) {
      if (!isObject(item)) continue
      const itemId = textOf(item.id) || '?'
      const itemSource = textOf(item.source)
      const ctx = attentionItemContextOf(doc, item)
      let traced
      try {
        traced = traceOriginSession(doc, ctx, traceOpts)
      } catch {
        traced = { ok: false, sessionId: '', source: '', resolvedVia: NOTIFICATION_TRACE_VIA.NONE, tracePath: '', objectRefs: { chainId: null, ticketId: null, scopeId: null }, considered: [] }
      }
      const sessionId = traced?.ok === true ? textOf(traced.sessionId) : ''
      const groupKey = sessionId // '' = 无归属组
      let group = groupsBySession.get(groupKey)
      if (group === undefined) {
        group = {
          sessionId,
          ids: [],
          bySource: { ...bySourceZero },
          reason: sessionId === '' ? attentionUnresolvedReasonOf(traced) : '',
          unresolvedSessionId: sessionId === '' ? attentionRejectedSessionIdOf(traced) : '',
          resolution: sessionId !== ''
            ? {
                source: textOf(traced.source),
                resolvedVia: textOf(traced.resolvedVia) || textOf(traced.source) || 'explicit',
                tracePath: textOf(traced.tracePath),
                objectRefs: isObject(traced.objectRefs) ? { ...traced.objectRefs } : { chainId: null, ticketId: null, scopeId: null },
              }
            : {
                source: '',
                resolvedVia: NOTIFICATION_TRACE_VIA.NONE,
                tracePath: '',
                // 因果未命中时仍保留已走路径的对象引用（trace 四字段完整；⛔ 不因失败丢归属信息）。
                objectRefs: isObject(traced.objectRefs) ? { ...traced.objectRefs } : { chainId: null, ticketId: null, scopeId: null },
              },
        }
        groupsBySession.set(groupKey, group)
      }
      if (!group.ids.includes(itemId)) group.ids.push(itemId)
      if (ATTENTION_SOURCE_KEYS.includes(itemSource)) group.bySource[itemSource] += 1
    }
  } catch { /* fail-soft：返回已分组部分 */ }
  const groups = []
  const records = {}
  for (const group of groupsBySession.values()) {
    const ids = group.ids.slice().sort()
    const key = attentionNoticeKeyOf(group.sessionId, ids)
    const count = ATTENTION_SOURCE_KEYS.reduce((sum, sourceKey) => sum + (Number.isInteger(group.bySource[sourceKey]) ? group.bySource[sourceKey] : 0), 0)
    const prior = isObject(previousRecords[key]) ? previousRecords[key] : undefined
    // `pending:true` 只由 runner 认领（claim）写入；规划输出的记录不带 pending ⇒ 同批二次规划 changed=false。
    const retryAfterInterrupt = prior !== undefined && prior.pending === true
    groups.push({
      key,
      sessionId: group.sessionId,
      unresolvedSessionId: textOf(group.unresolvedSessionId),
      ids,
      count,
      bySource: { ...group.bySource },
      topIds: ids.slice(0, maxTop),
      reason: textOf(group.reason),
      resolution: group.resolution,
      changed: prior === undefined || retryAfterInterrupt,
    })
    records[key] = prior !== undefined && retryAfterInterrupt !== true
      ? { ...prior }
      : { sessionId: group.sessionId, ids: ids.slice(0, maxRecordIds), count, at: null }
  }
  // 记录有界：按 key 稳定序保留末段（当前批通常远小于上限）。
  const keys = Object.keys(records).sort()
  const cappedRecords = {}
  for (const key of keys.slice(-ATTENTION_NOTIFIED_CAP)) cappedRecords[key] = records[key]
  return {
    total: Number.isInteger(attention.total) ? attention.total : 0,
    bySource: isObject(attention.bySource) ? { ...attention.bySource } : { ...bySourceZero },
    groups,
    records: cappedRecords,
    changedCount: groups.filter((group) => group.changed === true).length,
  }
}

/**
 * 一行变化通知文本（range-review §2K：`待你决定 N（escalations x/reviewPending y/…）top: id…；指针 state.json`）。
 * 单行、有界（top 默认 5）；⛔ 不换行/不展开长文（详情走账本指针）。
 * @param {string} workspace
 * @param {object} group `attentionNoticePlanOf().groups[]`
 * @param {{pointer?:string}} [options]
 * @returns {string}
 */
export function buildAttentionChangedText(workspace, group, options = {}) {
  const g = isObject(group) ? group : {}
  const opts = isObject(options) ? options : {}
  const bySource = isObject(g.bySource) ? g.bySource : {}
  const parts = []
  for (const sourceKey of ATTENTION_SOURCE_KEYS) {
    const count = Number.isInteger(bySource[sourceKey]) && bySource[sourceKey] > 0 ? bySource[sourceKey] : 0
    if (count > 0) parts.push(`${sourceKey} ${count}`)
  }
  const ids = (Array.isArray(g.topIds) ? g.topIds : []).map((id) => textOf(id)).filter((id) => id !== '')
  const count = Number.isInteger(g.count) && g.count >= 0 ? g.count : ids.length
  const pointer = textOf(opts.pointer) || `${textOf(workspace)}/${SUPERAGENT_DIR}/state.json#needsAttention`
  return `【待你决定】${count} 项待裁决（${parts.join(' / ') || '见账本'}）${ids.length > 0 ? `｜top: ${ids.join('、')}` : ''}｜指针：${pointer}`
}

/** fail-loud 单一 alert key（`notify-fallback-failed:<target>`；target 缺失 ⇒ `unattributed`）。 */
export function notifyFallbackFailedKeyOf(target) {
  const id = textOf(target)
  return `${NOTIFY_FALLBACK_FAILED_ALERT_PREFIX}${id === '' ? 'unattributed' : id}`
}

/** fail-loud 告警行 kind（既有告警账本行 kind，⛔ 非事件 kind；Q5 单一 alert key 的承载）。 */
const NOTIFY_FAILURE_ALERT_KIND = 'notify-fallback-failed'
/** fail-loud 告警建议动作（首次 push 与保活重建共用单一文案）。 */
const NOTIFY_FAILURE_SUGGEST_ACTION = '检查秘书会话是否在线/已归档；必要时重开秘书会话或由用户在本看板处理待裁项（该告警 TTL 24h，可 dismiss）'

/**
 * 失败批记录 → fail-loud alert key（`state.selfCheck.attentionNotified` 记录形状）。
 * 记录内 `alertKey`（认领失败时落）优先；旧记录按 `sessionId` 回退；均缺失 ⇒ `unattributed`。
 */
export function notifyFailureRecordAlertKeyOf(record) {
  const row = isObject(record) ? record : {}
  const explicit = textOf(row.alertKey)
  if (explicit !== '') return explicit
  return notifyFallbackFailedKeyOf(textOf(row.sessionId))
}

/**
 * fail-loud 告警文案（首次 push 与保活重建共用单一构造点；`{count, bySource, code}` 形状）。
 * @param {{count?:number, bySource?:object, code?:string}} input
 * @returns {string}
 */
export function notifyFailureAlertMessageOf(input = {}) {
  const i = isObject(input) ? input : {}
  const bySource = isObject(i.bySource) ? i.bySource : {}
  const parts = ATTENTION_SOURCE_KEYS
    .map((sourceKey) => `${sourceKey} ${Number.isInteger(bySource[sourceKey]) ? bySource[sourceKey] : 0}`)
    .join(' / ')
  const count = Number.isInteger(i.count) && i.count >= 0 ? i.count : 0
  const code = textOf(i.code)
  return `待你决定 ${count} 项无法通知到因果/活动秘书（${parts}${code === '' ? '' : `；code=${code}`}）⇒ 请在秘书会话恢复后处理，或在本看板处置该批待裁项。`
}

/**
 * fail-loud 告警**幂等保活**（纯函数；attempt2）。
 *
 * 既有 `mergeWatchdogAlerts` 对「本轮未再探测到」的行只在 20min 冷却内保留 ⇒ 一次性 fail-loud 行
 * ~20min 后从账本消失（无活动场景永不再现）。本函数把 `notify-fallback-failed:*` 行与
 * `state.selfCheck.attentionNotified` 的**失败记录**（`ok:false`，不含 `pending:true` 认领中断行）对齐：
 *  - 未 dismiss、未过 TTL ⇒ 行必须存在：缺失即重建（首见时间沿用记录 `at`）；
 * 行 `lastAt` 超过 `refreshMs`（默认 5min）⇒ 刷新（持续落在既有 20min 保留窗口内）；
 *  - 已处置（对应失败记录消失）/ 已 dismiss / 超 TTL ⇒ 移除该行（⛔ 不常驻）；
 *  - ⛔ **不写事件**：首发由 `pushAlert` 写一次 `watchdog/alert`；保活只改账本行（幂等、不刷屏）。
 *
 * @param {object[]} alerts `state.watchdog.alerts`
 * @param {object} records `attentionNotifiedOf(state)` 记录
 * @param {{nowMs?:number, ttlMs?:number, refreshMs?:number, dismissedKeys?:Iterable<string>}} [options]
 * @returns {{alerts:object[], added:number, refreshed:number, removed:number, kept:number, changed:boolean}}
 */
export function applyNotifyFailureKeepalive(alerts, records, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : WATCHDOG_ALERT_TTL_MS
  const refreshMs = Number.isFinite(opts.refreshMs) && opts.refreshMs > 0 ? opts.refreshMs : NOTIFY_FAILURE_KEEPALIVE_REFRESH_MS
  const dismissedKeys = new Set()
  try {
    for (const key of opts.dismissedKeys ?? []) {
      const normalized = normalizeAlertKey(textOf(key))
      if (normalized !== '') dismissedKeys.add(normalized)
    }
  } catch { /* fail-soft：无 dismiss 白名单 */ }
  // 期望保留的失败批（`ok:false` 且非认领中断；dismiss/TTL 外 ⇒ 不应保留）。
  const wanted = new Map()
  for (const record of Object.values(isObject(records) ? records : {})) {
    if (!isObject(record) || record.ok !== false || record.pending === true) continue
    const alertKey = notifyFailureRecordAlertKeyOf(record)
    const normalizedKey = normalizeAlertKey(alertKey)
    if (dismissedKeys.has(normalizedKey)) continue
    const failedAtMs = toMs(record.at)
    if (failedAtMs !== undefined && nowMs - failedAtMs > ttlMs) continue
    // 自反馈防护：fail-loud 告警行自身会进入 needsAttention ⇒ 会生成「ids 全为该 alertKey」的失败批次；
    // 该批次不参与保活（否则告警行自我续命到 TTL，处置后也不消失）。原批（含真实待裁项）照常保活。
    const ids = Array.isArray(record.ids) ? record.ids.map((id) => textOf(id)).filter((id) => id !== '') : []
    const selfFeedbackOnly = ids.length > 0 && ids.every((id) => id === alertKey)
    if (selfFeedbackOnly === true) continue
    wanted.set(normalizedKey, { alertKey, record, failedAtMs })
  }
  const out = []
  let refreshed = 0
  let removed = 0
  let kept = 0
  for (const row of Array.isArray(alerts) ? alerts : []) {
    if (!isObject(row)) continue
    const key = normalizeAlertKey(textOf(row.key) || alertKeyOf(row))
    const isFailLoud = key.startsWith(NOTIFY_FALLBACK_FAILED_ALERT_PREFIX) || textOf(row.kind) === NOTIFY_FAILURE_ALERT_KIND
    if (!isFailLoud) { out.push(row); continue }
    const want = wanted.get(key)
    if (want === undefined) { removed += 1; continue }
    wanted.delete(key)
    kept += 1
    const lastAtMs = toMs(row.lastAt)
    if (lastAtMs === undefined || nowMs - lastAtMs > refreshMs) {
      // 保活刷新：只动 lastAt（首见 firstAt 保持；记录缺失首见时间时按失败记录 at 补，不伪造更早时间）。
      refreshed += 1
      const firstAtMs = toMs(row.firstAt)
      out.push({
        ...row,
        ...(firstAtMs === undefined && want.failedAtMs !== undefined ? { firstAt: iso(want.failedAtMs) } : {}),
        lastAt: iso(nowMs),
      })
    } else {
      out.push(row)
    }
  }
  let added = 0
  for (const want of wanted.values()) {
    const record = want.record
    added += 1
    out.push({
      key: want.alertKey,
      kind: NOTIFY_FAILURE_ALERT_KIND,
      severity: 'critical',
      ticketId: null,
      chainId: null,
      sessionId: textOf(record.sessionId) || null,
      ageMs: 0,
      title: '待裁变化通知投递失败',
      message: notifyFailureAlertMessageOf(record),
      suggestAction: NOTIFY_FAILURE_SUGGEST_ACTION,
      firstAt: iso(want.failedAtMs ?? nowMs),
      lastAt: iso(nowMs),
      rounds: 1,
      notifiedAt: null,
    })
  }
  return { alerts: out, added, refreshed, removed, kept, changed: added > 0 || refreshed > 0 || removed > 0 }
}

/**
 * C10：dismissed 记录里仍在 TTL 内的 key 集合（被 dismiss 的告警在 TTL 内不再重复告警/注入）。
 * @param {object} watchdog `state.watchdog` 或 {@link watchdogStateOf} 结果
 * @param {{nowMs?:number, ttlMs?:number}} [options]
 * @returns {Set<string>}
 */
export function dismissedKeysOf(watchdog, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : WATCHDOG_ALERT_TTL_MS
  const keys = new Set()
  try {
    for (const row of dismissedRowsOf(watchdog)) {
      const at = toMs(row.at ?? row.dismissedAt)
      if (at !== undefined && nowMs - at > ttlMs) continue
      const key = textOf(row.key)
      if (key !== '') keys.add(key)
    }
  } catch { /* fail-soft */ }
  return keys
}

/** C10：归一化 `state.watchdog.dismissed[]`（cap 100；只留对象行）。 */
function dismissedRowsOf(watchdog) {
  try {
    const raw = isObject(watchdog) ? watchdog.dismissed : undefined
    if (!Array.isArray(raw)) return []
    return raw.filter(isObject).slice(0, WATCHDOG_DISMISSED_CAP)
  } catch {
    return []
  }
}

/**
 * C10：把 dismiss 记录按 TTL 清理（过期记录移除；返回保留数组）。纯函数。
 * @param {object[]} rows
 * @param {{nowMs?:number, ttlMs?:number}} [options]
 */
export function expireDismissedRows(rows, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : WATCHDOG_ALERT_TTL_MS
  const kept = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isObject(row)) continue
    const at = toMs(row.at ?? row.dismissedAt)
    if (at !== undefined && nowMs - at > ttlMs) continue
    kept.push(row)
  }
  return kept.slice(0, WATCHDOG_DISMISSED_CAP)
}

/** 自检摘要文本（一行 + 指针）。 */
export function buildSelfCheckText(workspace, summary) {
  const i = isObject(summary) ? summary : {}
  // 早期版本 / 0.6.38 环1 A = **待你裁定统一聚合**（needs-attention.js 同源）。
  // 旧调用方/旧单测只给 needsYou ⇒ 回退旧字段（向后兼容，不伪造）。
  const needsAttention = Number.isInteger(i.needsAttention) && i.needsAttention >= 0 ? i.needsAttention : positiveInt(i.needsYou)
  const head = `【自检】${workspace} 运行中 ${positiveInt(i.running)} / 待你决定 ${needsAttention} / 失败 ${positiveInt(i.failed)} / 超时告警 ${positiveInt(i.alerts)}`
  const extras = []
  if (positiveInt(i.installGatePending) > 0) extras.push(`安装门待批 ${i.installGatePending}`)
  if (positiveInt(i.chainPaused) > 0) extras.push(`链暂停 ${i.chainPaused}`)
  if (positiveInt(i.chainNeedsYou) > 0) extras.push(`链待处理 ${i.chainNeedsYou}`)
  if (positiveInt(i.reviewPending) > 0) extras.push(`待总管审阅 ${i.reviewPending}`)
  if (positiveInt(i.pausedTickets) > 0) extras.push(`工单暂停 ${i.pausedTickets}`)
  if (positiveInt(i.escalations) > 0) extras.push(`升级未处置 ${i.escalations}`)
  const pointer = textOf(i.pointer) || `${workspace}/${SUPERAGENT_DIR}/state.json（tickets/chains/watchdog/escalations）`
  return `${head}${extras.length > 0 ? `｜${extras.join(' / ')}` : ''}｜指针：${pointer}`
}

// ---------------------------------------------------------------------------
//  **定时巡检（20min 无条件唤醒）** —— 每 tick 一行「链状态 + 可开工 scope + 指针」
//
// 口径来源（lead 2026-12-06 D1–D4 拍板；R1-review `.superagent/tmp/watchdogbeat/R1-review.md` §2.2/§2.3/§2.6）：
//  - **去离开判定**：不再看 lead 是否在线/近况活跃；每 tick（scope 活动门通过后）都生成一行；
//  - D1：零活跃 scope 区不发（`scopeActivityOf` 门保留在 `selfCheckOnce` 最前，⛔ 本函数不判）；
//  - D3：同一 lead 合并一行（行内汇总本区全部可开工 scope），不同 lead 各一行（投递层按
//    `(workspace, sessionId)` 去重）；**2026-12-07 W1 起内容也按 lead 归属**：每行只含该 lead
//    负责 scope 的链/安装门/等待用户/可开工项（`scopeMode:'scopes'`），无 scope 归属目标用
//    `scopeMode:'fallback'` 只收 workspace 级（无归属/ambiguous）内容并标注 fallback；
//  - D4：`ready` 即便带 `no-slot`（槽满）**仍算可开工**，行内标 `〔no-slot K〕`；长期 `deferred(no-slot)` 不算。
//
// 纯函数（零 IO、永不抛）；只读 state 派生，⛔ 写 state/事件/settings/schema。
// ---------------------------------------------------------------------------

/** 巡检行硬上限（字符；单行有界；⛔ 新 settings 键）。 */
export const SELF_CHECK_PATROL_MAX_CHARS = 800

/** 巡检注入/抑制 reason（既有 `selfcheck/injected|suppressed` kind 的 payload.reason；⛔ 新事件 kind）。 */
export const SELF_CHECK_PATROL_REASONS = Object.freeze({
  INJECTED: 'selfcheck-patrol',
  PAUSED_OR_HOLD: 'paused-or-hold',
  COLD_LEAD: 'cold-lead',
  LEAD_MISSING: 'lead-missing',
  INJECT_FAILED: 'inject-failed',
})

/** 巡检注入 code（写既有 `state.selfCheck.injectedCode`；成功非 null；wake 降级可见）。 */
export const SELF_CHECK_PATROL_CODES = Object.freeze({
  INJECTED: 'injected',
  WAKE_FALLBACK_PREFIX: 'wake-fallback:',
  INJECT_FAILED: 'inject-failed',
})

/**
 * 注入结果 → 审计 code（**成功也非 null**；wake 冷却/失败降级成功 ⇒ `wake-fallback:<wakeCode>`）。
 * 复用既有 `injectionAuditOf` 语义：把本函数返回的 code 作为 result.code 传入即可落进 injectedCode。
 * @param {object} notice `injectNoticeToSession` 返回
 * @returns {string}
 */
export function injectedCodeOf(notice) {
  const n = isObject(notice) ? notice : {}
  const code = textOf(n.code)
  const wakeCode = textOf(n.wakeCode)
  if (n.ok === true) {
    if (n.wakeFallbackUsed === true) return `${SELF_CHECK_PATROL_CODES.WAKE_FALLBACK_PREFIX}${wakeCode || 'wake-failed'}`
    return code || SELF_CHECK_PATROL_CODES.INJECTED
  }
  return code || wakeCode || SELF_CHECK_PATROL_CODES.INJECT_FAILED
}

/** 链短名列表（≤3 + 「等N」；确定性：按 chainId 字典序）。 */
function patrolChainNamesOf(rows) {
  const names = rows.slice(0, 3).map((row) => textOf(row.name)).filter((name) => name !== '')
  if (names.length === 0) return ''
  const more = rows.length - names.length
  return `（${names.join('、')}${more > 0 ? ` 等${more}` : ''}）`
}

/**
 * 巡检行（纯函数；见块首口径）。返回：
 * `{ok, workspace, text, chains, scopes, counts, pointer, noSlotCount}`
 * 内容过滤（可选，缺省不传 = 旧全量口径逐字不变）：
 *  - `scopeMode:'scopes'` + `scopeIds`: 只含这些 scope 负责的链/安装门/等待用户/可开工 scope；
 *  - `scopeMode:'fallback'`: 只含**无归属/ambiguous** 内容（workspace 级），不出现可开工 scope 行；
 *    ambiguous 链（多未归档 scope 指向不同 lead）另标 `〔ambiguous N：链短名…〕`（与 fallback 标注分开）。
 * 归属判定统一走 `chain-authority.js`（双源并集；⛔ 只认 `chain.scopeId`）。
 * @param {{workspace?:string, stateDoc?:object, nowMs?:number, sources?:object,
 *   runningWorkers?:number, maxConcurrentWorkers?:number,
 *   scopeMode?:'scopes'|'fallback', scopeIds?:string[]}} [input]
 */
export function buildSelfCheckPatrolOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const doc = isObject(i.stateDoc) ? i.stateDoc : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const pointer = `${workspace}/${SUPERAGENT_DIR}/state.json（chains/scopes）`
  const emptyChains = { running: 0, queued: 0, paused: 0, needsYou: 0 }
  const emptyCounts = { ...emptyChains, readyScopes: 0, readyItems: 0, noSlotCount: 0, installGatePending: 0, waitingUser: 0 }
  const failSoftText = () => `【巡检】${workspace}｜链：无活跃链｜可开工 scope：无｜安装门待批 0 / 等待用户 0｜指针：${pointer}`
  try {
    // 内容按 lead 归属（W1）：`scopeMode` 缺省 ⇒ 旧全量口径（本函数其余逻辑逐字不变）。
    const scopeMode = textOf(i.scopeMode)
    const filterMode = scopeMode === 'scopes' || scopeMode === 'fallback' ? scopeMode : ''
    const targetScopeIds = []
    if (filterMode === 'scopes' && Array.isArray(i.scopeIds)) {
      for (const raw of i.scopeIds) {
        const scopeId = textOf(raw)
        if (scopeId !== '' && !targetScopeIds.includes(scopeId)) targetScopeIds.push(scopeId)
      }
    }
    const targetScopeIdSet = new Set(targetScopeIds)
    const chains = isObject(doc.chains) ? doc.chains : {}
    // 归属判定**单点**（`chain-authority.js`：`chain.scopeId` ∪ `scope.items[].chainId`）；
    // ambiguous（多未归档 scope 指向不同 lead）⇒ 不进任何 scope 行，只在 fallback 行展示；
    // 只绑归档 scope 的链按 `bound=true` 处理（归档不参与 ownership；两处都不显示）。
    const ownedChainIds = new Set()
    const fallbackChainIds = new Set()
    // fallback 行单独标注 ambiguous（多未归档 scope 指向不同 lead）；与「无归属」分开，⛔ 混为一谈。
    const ambiguousChainRows = []
    if (filterMode !== '') {
      for (const [rawChainId, chain] of Object.entries(chains)) {
        if (!isObject(chain)) continue
        const chainId = textOf(rawChainId)
        if (chainId === '') continue
        let bindings
        try { bindings = scopeBindingsOfChain(doc, chain) } catch { bindings = undefined }
        if (!isObject(bindings)) continue
        if (bindings.ambiguous === true) {
          fallbackChainIds.add(chainId)
          if (filterMode === 'fallback') {
            ambiguousChainRows.push({ chainId, name: shortAlertText(textOf(chain.title) || chainId, 16) })
          }
          continue
        }
        if (filterMode === 'scopes') {
          // 归属不明（有未归档 scope 但 lead 全空）⇒ 不进任何 scope 行。
          if (bindings.leads.length > 0
            && bindings.live.some((row) => targetScopeIdSet.has(textOf(row?.id)))) ownedChainIds.add(chainId)
        } else {
          // fallback：未归档 scope 全无（且不是只绑归档）⇒ 无归属；有未归档 scope 但都没 lead ⇒ 归属不明。
          // 只绑归档 scope（bound=true, live=[]）⇒ 两处都不显示（R1 Q2-A：归档不参与 ownership）。
          const unowned = bindings.live.length === 0 ? bindings.bound !== true : bindings.leads.length === 0
          if (unowned) fallbackChainIds.add(chainId)
        }
      }
    }
    const chainVisibleInMode = (chainId) => (filterMode === ''
      ? true
      : (filterMode === 'scopes' ? ownedChainIds.has(chainId) : fallbackChainIds.has(chainId)))
    const ticketVisibleInMode = (ticket) => {
      if (filterMode === '') return true
      // 链票跟随链归属（同一权威）；无链/链缺失 ⇒ 票→scope 权威反投影（item 优先、快照回退）。
      const chainId = textOf(ticket.chainId)
      if (chainId !== '' && isObject(chains[chainId])) return chainVisibleInMode(chainId)
      let binding
      try { binding = ticketScopeBindingOf(doc, ticket) } catch { binding = undefined }
      if (!isObject(binding)) return false
      if (filterMode === 'scopes') return binding.ok === true && targetScopeIdSet.has(textOf(binding.scopeId))
      // fallback：无归属/归属歧义；只绑归档 scope 的票按「归属归档」处理（两处都不显示）。
      return binding.ok !== true && textOf(binding.code) !== 'scope-archived'
    }
    const buckets = { running: [], queued: [], paused: [], needs_you: [] }
    let installGatePending = 0
    for (const [rawChainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      const chainId = textOf(rawChainId)
      if (chainId === '') continue
      if (!chainVisibleInMode(chainId)) continue
      const status = fromChainStatus(chain)
      // 安装门待批：只计 running/paused 活跃链的 pending gate（与自检 summary 同口径）。
      if (isObject(chain.installGate)
        && textOf(chain.installGate.state) === 'pending'
        && isActiveChainStatus(status)) installGatePending += 1
      if (!Object.prototype.hasOwnProperty.call(buckets, status)) continue
      buckets[status].push({ chainId, name: shortAlertText(textOf(chain.title) || chainId, 16) })
    }
    for (const key of Object.keys(buckets)) buckets[key].sort((left, right) => left.chainId.localeCompare(right.chainId))
    const activeChainCount = buckets.running.length + buckets.queued.length + buckets.paused.length + buckets.needs_you.length
    let chainPart
    if (activeChainCount === 0) chainPart = '无活跃链'
    else {
      const segments = [`running ${buckets.running.length}${patrolChainNamesOf(buckets.running)}`]
      if (buckets.queued.length > 0) segments.push(`queued ${buckets.queued.length}${patrolChainNamesOf(buckets.queued)}`)
      segments.push(`paused ${buckets.paused.length}${patrolChainNamesOf(buckets.paused)}`)
      segments.push(`needs_you ${buckets.needs_you.length}${patrolChainNamesOf(buckets.needs_you)}`)
      chainPart = segments.join('｜')
    }
    // 等待用户计数（needs_you + needsYouReason=user-question）。
    let waitingUser = 0
    for (const ticket of Object.values(isObject(doc.tickets) ? doc.tickets : {})) {
      if (!isObject(ticket)) continue
      if (!ticketVisibleInMode(ticket)) continue
      const view = normalizeTicket(ticket)
      if (fromTicketStatus(view.status) !== 'needs_you') continue
      if (textOf(view.needsYouReason) === NEEDS_YOU_REASON.USER_QUESTION) waitingUser += 1
    }
    // 可开工 scope（D4）：非暂停 scope 的 unclaimed ∩ state==='ready'（=依赖满足）；no-slot 仍算 ready 并标注。
    let scopeSummary = null
    try {
      scopeSummary = scopeRemainingSummaryOf(doc, {
        nowMs,
        ...(isObject(i.sources) ? { sources: i.sources } : {}),
        ...(Number.isFinite(i.runningWorkers) ? { runningWorkers: i.runningWorkers } : {}),
        ...(Number.isFinite(i.maxConcurrentWorkers) ? { maxConcurrentWorkers: i.maxConcurrentWorkers } : {}),
      })
    } catch { scopeSummary = null }
    const scopeRows = []
    let readyItems = 0
    let noSlotCount = 0
    for (const row of Array.isArray(scopeSummary?.scopes) ? scopeSummary.scopes : []) {
      if (!isObject(row) || row.paused === true) continue
      // 可开工 scope：scopes 模式只含 target scope；fallback（workspace 级）不出现任何 scope 行。
      if (filterMode === 'scopes' && !targetScopeIdSet.has(textOf(row.scopeId))) continue
      if (filterMode === 'fallback') continue
      const readyRows = (Array.isArray(row.unclaimed) ? row.unclaimed : [])
        .filter((item) => isObject(item) && textOf(item.state) === 'ready')
      if (readyRows.length === 0) continue
      const noSlotOfRow = readyRows.filter((item) => textOf(item.reason) === SCOPE_REASONS.NO_SLOT
        || (Array.isArray(item.reasons) && item.reasons.some((reason) => textOf(reason) === SCOPE_REASONS.NO_SLOT))).length
      scopeRows.push({
        scopeId: textOf(row.scopeId),
        name: shortAlertText(textOf(row.title) || textOf(row.scopeId), 16),
        readyCount: readyRows.length,
        noSlotCount: noSlotOfRow,
        keys: readyRows.map((item) => textOf(item.key)).filter((key) => key !== '').slice(0, 3),
      })
      readyItems += readyRows.length
      noSlotCount += noSlotOfRow
    }
    scopeRows.sort((left, right) => left.scopeId.localeCompare(right.scopeId))
    let scopePart = '无'
    if (scopeRows.length > 0) {
      const rows = scopeRows.slice(0, 3).map((row) => {
        const keys = row.keys.length > 0
          ? `：${row.keys.join('、')}${row.readyCount > row.keys.length ? ` 等${row.readyCount}` : ''}`
          : ''
        return `${row.name} ${row.readyCount} 项 ready${keys}${row.noSlotCount > 0 ? `〔no-slot ${row.noSlotCount}〕` : ''}`
      })
      if (scopeRows.length > 3) rows.push(`等${scopeRows.length - 3} 个`)
      scopePart = `${scopeRows.length} 个（${rows.join('；')}）`
    }
    const urge = '⚡能推进⇒立刻开批；暂停 scope⇒superagent_notice 落 need you；⛔只回「等你回复」'
    // fallback 标注放在前缀后（不会被 800 截断的尾部丢掉；⛔ 换行）。
    const fallbackTag = filterMode === 'fallback' ? '〔fallback：workspace 级/无 scope 归属〕' : ''
    // ambiguous 标注独立于 fallback 标注（Q4：ambiguous 与真正无归属必须可区分）；确定性排序、≤3 名 + 等N。
    ambiguousChainRows.sort((left, right) => left.chainId.localeCompare(right.chainId))
    const ambiguousNames = ambiguousChainRows.slice(0, 3).map((row) => row.name).filter((name) => name !== '')
    const ambiguousMore = ambiguousChainRows.length - ambiguousNames.length
    const ambiguousTag = filterMode === 'fallback' && ambiguousChainRows.length > 0
      ? `〔ambiguous ${ambiguousChainRows.length}${ambiguousNames.length > 0 ? `：${ambiguousNames.join('、')}${ambiguousMore > 0 ? ` 等${ambiguousMore}` : ''}` : ''}〕`
      : ''
    let text = `【巡检】${workspace}${fallbackTag}${ambiguousTag}｜链：${chainPart}｜可开工 scope：${scopePart}｜安装门待批 ${installGatePending} / 等待用户 ${waitingUser}｜指针：${pointer}｜${urge}`
    // 单行有界（硬上限；⛔ 换行）。
    if (text.length > SELF_CHECK_PATROL_MAX_CHARS) text = `${text.slice(0, SELF_CHECK_PATROL_MAX_CHARS - 1)}…`
    return {
      ok: true,
      workspace,
      text,
      chains: { running: buckets.running.length, queued: buckets.queued.length, paused: buckets.paused.length, needsYou: buckets.needs_you.length },
      scopes: scopeRows,
      counts: {
        running: buckets.running.length,
        queued: buckets.queued.length,
        paused: buckets.paused.length,
        needsYou: buckets.needs_you.length,
        readyScopes: scopeRows.length,
        readyItems,
        noSlotCount,
        installGatePending,
        waitingUser,
      },
      pointer,
      noSlotCount,
    }
  } catch {
    return { ok: false, workspace, text: failSoftText(), chains: emptyChains, scopes: [], counts: emptyCounts, pointer, noSlotCount: 0 }
  }
}

// ===========================================================================
//  **保留期清理：20min 自检只提示不执行**（A2/D12；授权文档 A2 行 + 环计划 §2.1-1）
//
// 判据（只读，零写入）：
//  - `state.artifactRetention.lastRun.at` 距今 > `RETENTION_CLEANUP_HINT_DAYS`（7）天（缺失/非法 ⇒ 视为从未执行）；
//  - 且**轻量只读读数**显示至少一面存在超期候选（有界 readdir + stat，每面 ≤ `RETENTION_CLEANUP_PROBE_MAX_ENTRIES` 条；
//    ⛔ 全量扫描 / ⛔ 写盘 / ⛔ 改 state 结构）。
//
// 注入（一行）：复用既有周期自检注入通道（活性看护文案），仅在既有注入发生时**追加一行**；
// 去重签名落 `state.selfCheck.summary.retentionHint`（签名不变不重复注入；条件消失即清记录；仅**真投递成功**才登记）。
// ⛔ 本段只读判定 + 文案：不调用任何清理入口、不新增 timer / settings 键 / 事件 kind（m154 R2 静态负断言锁定）。
// ===========================================================================

/** A2/D12：保留期清理「超期未执行」提示阈值（天）；⛔ 新 settings 键（保留天数沿用既有设置语义）。 */
export const RETENTION_CLEANUP_HINT_DAYS = 7
/** 轻量读数上界：每面最多处理的条目数（有界 readdir/stat；⛔ 全量扫描）。 */
export const RETENTION_CLEANUP_PROBE_MAX_ENTRIES = 8
/**
 * 轻量读数登记面（迁移前后双路径的**只读子集**；与 artifact-retention 登记表同口径但**不承载删除语义**）。
 * 本表只用于「是否存在超期候选」的只提示判定；真正清理仍由 artifact-retention 单一执行器负责。
 */
export const RETENTION_CLEANUP_PROBE_SURFACES = Object.freeze([
  Object.freeze({ id: 'tmp', rel: '_tmp' }),
  Object.freeze({ id: 'tmp-target', rel: `${SUPERAGENT_DIR}/tmp` }),
  Object.freeze({ id: 'archive', rel: `${SUPERAGENT_DIR}/归档` }),
  Object.freeze({ id: 'context', rel: `${SUPERAGENT_DIR}/context` }),
  Object.freeze({ id: 'state-backups', rel: `${SUPERAGENT_DIR}/state-backups` }),
  Object.freeze({ id: 'registry-cache', rel: `${SUPERAGENT_DIR}/registry-cache` }),
  Object.freeze({ id: 'reports', rel: `${SUPERAGENT_DIR}/reports` }),
  Object.freeze({ id: 'artifacts', rel: `${SUPERAGENT_DIR}/artifacts` }),
])

/** 一天毫秒（本段私有；⛔ 与其它模块常量混用）。 */
const RETENTION_HINT_DAY_MS = 24 * 60 * 60 * 1000

/** 保留期清理提示文案（**严格一行**：天数 + 建议动作指针）。纯函数、永不抛。 */
export function buildRetentionCleanupHintText(input = {}) {
  const i = isObject(input) ? input : {}
  const staleDays = Number.isInteger(i.staleDays) && i.staleDays > 0 ? i.staleDays : RETENTION_CLEANUP_HINT_DAYS
  const dayPart = i.never === true
    ? `从未执行过里程碑保留期清理（阈值 ${staleDays} 天）`
    : `距上次里程碑保留期清理已 ${positiveInt(i.runDays)} 天（阈值 ${staleDays} 天）`
  const surfaces = (Array.isArray(i.surfaces) ? i.surfaces : []).filter(isObject)
  const surfacePart = surfaces.map((row) => `${textOf(row.id)}(≥${positiveInt(row.count)})`).join('/')
  return `【保留期清理】${dayPart}；超期候选面：${surfacePart}——仅提示不自动执行，请由链/批次里程碑触发或人工 panel.organize。`
}

/**
 * 保留期清理提示判定（纯函数；只读输入 ⇒ 是否提示 / 是否应注入 / 去重签名 / 一行文案）。
 * @param {{nowMs?:number,lastRunAt?:string,staleDays?:number,overdueSurfaces?:Array<{id:string,count:number}>,previousSignature?:string}} input
 */
export function retentionCleanupHintOf(input = {}) {
  const i = isObject(input) ? input : {}
  const empty = { prompt: false, due: false, stale: false, never: true, runDays: null, staleDays: RETENTION_CLEANUP_HINT_DAYS, surfaces: [], surfaceCounts: [], signature: '', text: '' }
  try {
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
    const staleDays = Number.isInteger(i.staleDays) && i.staleDays > 0 ? i.staleDays : RETENTION_CLEANUP_HINT_DAYS
    const lastRunAt = textOf(i.lastRunAt)
    const lastRunMs = toMs(lastRunAt)
    const never = lastRunMs === undefined
    const runDays = never ? null : Math.max(0, Math.floor((nowMs - lastRunMs) / RETENTION_HINT_DAY_MS))
    const stale = never === true || nowMs - lastRunMs > staleDays * RETENTION_HINT_DAY_MS
    const surfaceCounts = (Array.isArray(i.overdueSurfaces) ? i.overdueSurfaces : [])
      .filter((row) => isObject(row) && textOf(row.id) !== '' && positiveInt(row.count) > 0)
      .map((row) => ({ id: textOf(row.id), count: positiveInt(row.count) }))
    const ids = [...new Set(surfaceCounts.map((row) => row.id))].sort()
    const prompt = stale === true && ids.length > 0
    const signature = prompt === true
      ? `retention-cleanup:${never === true ? 'never' : String(lastRunMs)}:${staleDays}:${ids.join(',')}`
      : ''
    const previousSignature = textOf(i.previousSignature)
    const due = prompt === true && previousSignature !== signature
    return {
      prompt,
      due,
      stale,
      never,
      runDays,
      staleDays,
      surfaces: ids,
      surfaceCounts,
      signature,
      text: prompt === true ? buildRetentionCleanupHintText({ never, runDays, staleDays, surfaces: surfaceCounts }) : '',
    }
  } catch {
    return empty
  }
}

/**
 * 轻量只读读数：有界 readdir + stat，返回「存在超期候选」的面（count>0）。
 * 约束：⛔ 全量扫描（每面 ≤ maxEntries 条）、⛔ 写盘、⛔ 改 state；单面/单项失败 fail-soft 跳过。
 * @param {string} workspace
 * @param {{nowMs?:number,retentionDays?:number,maxEntries?:number}} [options]
 * @returns {Promise<Array<{id:string,count:number}>>}
 */
export async function retentionOverdueProbeOf(workspace, options = {}) {
  const out = []
  try {
    const ws = textOf(workspace)
    if (ws === '') return out
    const i = isObject(options) ? options : {}
    const maxEntries = Number.isInteger(i.maxEntries) && i.maxEntries > 0 ? i.maxEntries : RETENTION_CLEANUP_PROBE_MAX_ENTRIES
    const retentionDays = Number.isInteger(i.retentionDays) && i.retentionDays > 0 ? i.retentionDays : 30
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
    const cutoffMs = nowMs - retentionDays * RETENTION_HINT_DAY_MS
    for (const surface of RETENTION_CLEANUP_PROBE_SURFACES) {
      try {
        const entries = await readdir(join(ws, surface.rel), { withFileTypes: true })
        let expired = 0
        let examined = 0
        for (const entry of entries) {
          if (examined >= maxEntries) break
          // 最终产物例外（安装包 dist）不作为「超期候选」提示依据。
          if (surface.id === 'tmp' && entry.name === 'dist') continue
          examined += 1
          try {
            const info = await stat(join(ws, surface.rel, entry.name))
            if (Number.isFinite(info.mtimeMs) && info.mtimeMs < cutoffMs) expired += 1
          } catch { /* 单项 fail-soft */ }
        }
        if (expired > 0) out.push({ id: surface.id, count: expired })
      } catch { /* 面缺失/不可读 ⇒ 跳过（fail-soft；⛔ 新目录/⛔ 写盘） */ }
    }
  } catch { /* 永不抛 */ }
  return out
}

/**
 * 20min 自检的保留期清理提示 pass（只读判定；生产由 `selfCheckOnce` 调用）。
 * @param {{workspace?:string,stateDoc?:object,settings?:object,nowMs?:number,probeOf?:Function}} input
 */
export async function retentionCleanupHintPassOf(input = {}) {
  const empty = { prompt: false, due: false, stale: false, never: true, runDays: null, staleDays: RETENTION_CLEANUP_HINT_DAYS, surfaces: [], surfaceCounts: [], signature: '', text: '' }
  try {
    const i = isObject(input) ? input : {}
    const stateDoc = isObject(i.stateDoc) ? i.stateDoc : {}
    const settings = isObject(i.settings) ? i.settings : {}
    const marker = isObject(stateDoc.artifactRetention) ? stateDoc.artifactRetention : {}
    const lastRun = isObject(marker.lastRun) ? marker.lastRun : {}
    const selfCheck = isObject(stateDoc.selfCheck) ? stateDoc.selfCheck : {}
    const previousSummary = isObject(selfCheck.summary) ? selfCheck.summary : {}
    const previousHint = isObject(previousSummary.retentionHint) ? previousSummary.retentionHint : {}
    // 非法/缺失天数 ⇒ 用默认 30 天做**只读提示**判据（真正清理仍由 artifact-retention 严格 fail-closed）。
    const rawDays = Number.isInteger(settings.artifactRetentionDays) ? settings.artifactRetentionDays : 30
    const retentionDays = rawDays > 0 ? rawDays : 30
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
    const workspace = textOf(i.workspace)
    let overdueSurfaces = []
    if (typeof i.probeOf === 'function') {
      overdueSurfaces = await i.probeOf({ workspace, nowMs, retentionDays })
    } else {
      overdueSurfaces = await retentionOverdueProbeOf(workspace, { nowMs, retentionDays })
    }
    if (!Array.isArray(overdueSurfaces)) overdueSurfaces = []
    return retentionCleanupHintOf({
      nowMs,
      lastRunAt: textOf(lastRun.at),
      staleDays: RETENTION_CLEANUP_HINT_DAYS,
      overdueSurfaces,
      previousSignature: textOf(previousHint.signature),
    })
  } catch {
    return empty
  }
}

/**
 * 下一次「去重登记」记录（纯函数）：仅**真投递成功**才登记签名；条件消失 ⇒ null（清记录）。
 * @param {{previous?:object,hint?:object,delivered?:boolean,at?:string}} input
 */
export function nextRetentionHintRecordOf(input = {}) {
  const i = isObject(input) ? input : {}
  const previous = isObject(i.previous) ? i.previous : {}
  const hint = isObject(i.hint) ? i.hint : {}
  const prior = isObject(previous.summary) && isObject(previous.summary.retentionHint) ? previous.summary.retentionHint : null
  if (hint.prompt !== true) return null
  if (hint.due === true && i.delivered === true) {
    return {
      signature: textOf(hint.signature),
      surfaces: Array.isArray(hint.surfaces) ? hint.surfaces.map((id) => textOf(id)).filter(Boolean) : [],
      at: textOf(i.at) || null,
    }
  }
  return prior
}

// ===========================================================================
//  **lead 活性看护**（20min 自检=唯一周期唤醒通道）
//
// 按用户要求
//
//
//
// 口径（lead R2 硬约束，覆盖 R1 报告 §2.2 的 blanket suppressed）：
//  - **按工作项逐条排除**后剩余工作 >0 ⇒ 唤醒；唯一整体抑制 = workspace 级 paused/silent/hold
//    （`workspacePauseReading`/`activeHoldsOf`）；
//  - 链 `paused`：该链自身不计「进行中工作」，但链下 running/queued 票仍按工作项计入（有剩余即唤醒）；
//    **唯一例外**：`pauseReason='hold-next-ring'`（环总管审阅后等 lead 放行）＝进行中工作项，计 1
//    （按用户要求；仍必须 `chain_start` 放行）；
//  - install gate pending：**只排除该链**（该链工作不计），其他链/票照常判定；
//  - needs_you 且 reason=user-question：**只排除该票**；其余 needs_you（failed/interrupted/
//    worker-no-report/unknown 等）算工作；
//  - running / queued 待派 / reviewPending 一律算工作。
// 零新 state/schema/settings/事件 kind；纯函数（零 IO、永不抛）。
// ===========================================================================

// ⚠️ deprecated（2026-12-06 巡检改造，T-20261206-685）：以下 `LEAD_RECENT_ACTIVITY_MS` /
// `LEAD_ACTIVITY_WATCH` / `leadActivityWatchDecisionOf` / `buildLeadActivityWakeText` /
// `buildScopeLeadActivityWakeText` 仅保留为**旧纯函数导出**（旧单测/诊断），
// ⛔ 不得再接回 `selfCheckOnce` —— 周期注入行已统一为 `buildSelfCheckPatrolOf`（去离开判定）。
/**
 * lead「最近真实活动」窗口（模块常量；⛔ 不新增 settings 键）。
 *
 * 10min = 半个 20min 自检周期：窗口内仍有会话事件/工具调用 ⇒ lead 仍在跑回合，
 * 不能判「你大概率离开了」；窗口外且非 running 才按真 idle 唤醒。
 */
export const LEAD_RECENT_ACTIVITY_MS = 10 * 60 * 1000

/** lead 活性看护事件 reason（复用既有 `selfcheck/injected|suppressed` kind；仅七值）。 */
export const LEAD_ACTIVITY_WATCH = Object.freeze({
  /** 唤醒 ⇒ `selfcheck/injected` 的 reason。 */
  INJECTED_REASON: 'lead-activity-watch',
  /** 不唤醒 ⇒ `selfcheck/suppressed` 的 reason（六值）。 */
  SUPPRESSED_REASONS: Object.freeze({
    PAUSED_OR_HOLD: 'paused-or-hold',
    INSTALL_GATE_PENDING: 'install-gate-pending',
    WAITING_USER: 'waiting-user',
    NO_ACTIVE_WORK: 'no-active-work',
    COLD_LEAD: 'cold-lead',
    /** lead 回合进行中/最近窗口内有真实活动 ⇒ 不判「离开」（与真 idle 区分）。 */
    LEAD_RECENTLY_ACTIVE: 'lead-recently-active',
  }),
})

/** 授权变更：停用通知的零投递审计 code（`injectedOk:false` 如实标记，⛔ 不伪造已投递）。 */
export const SLIM_NO_PUSH_CODE = 'slim-no-push'

/**
 * T-20261204-580（nudge3 A2）：活性看护**工作项来源**（`leadActivityWatchDecisionOf` 新增只读字段
 * `scopeWork`；⛔ 不改既有 `work` 键集 —— `work.total` 仍只数票/链）。
 */
export const SCOPE_WORK_SOURCES = Object.freeze({
  /** 没有工作区；按 0（旧口径）。 */
  NONE: 'none',
  /** scope 三态读数**不可用**（派生抛错）⇒ fail-open 回落票/链口径（⛔ 不据此判「无工作」，避免静默丢督促）。 */
  UNAVAILABLE: 'unavailable',
  /** 按 scope 负责会话逐 scope 投递（该 scope 未推进）⇒ 工作项由投递循环按 scope 计（⛔ 不重复计 workspace 项）。 */
  SCOPE_BOUND: 'scope-bound',
  /** workspace 级：未绑链剩余项计 1 个工作项。 */
  WORKSPACE: 'workspace',
  /** workspace 级：仅该 scope 绑定的 chain-stalled 链（-1 计数）计 1 个工作项。 */
  CHAIN_STALL: 'chain-stall',
})

/**
 * lead 活性看护判定（纯函数；按工作项逐条排除）。
 *
 * ⚠️ deprecated（2026-12-06 巡检改造）：**不接生产** —— 周期注入行已改为
 * `buildSelfCheckPatrolOf`（每 tick 一行「链状态 + 可开工 scope + 指针」，去离开判定）。
 * 本函数仅保留给旧纯函数单测/诊断，⛔ 不得再接回 `selfCheckOnce`。
 *
 * 判定顺序：①workspace 级 paused/hold（唯一整体抑制）→ ②逐票/逐链收集工作项
 * （install-gate 链整链排除、needs_you(user-question) 单票排除、paused 自身不计）→
 * ③剩余工作 >0 且 lead **无最近真实活动** ⇒ wake；lead 回合进行中（`leadStatus==='running'`）
 * 或最近 `LEAD_RECENT_ACTIVITY_MS` 内有活动 ⇒ 抑制为 `lead-recently-active`（不判「离开」）；
 * 否则 reason 依次取 `install-gate-pending` / `waiting-user` / `no-active-work`。
 *
 * `liveLeadActivityMs`/`leadStatus` 均为**可选**：缺省（undefined）⇒ 旧判定逐字不变。
 *
 * **T-20261204-580 定义域扩展（推送选路②，「未绑链剩余项」纳入唯一保留的 20min 活性看护）**：
 * `options.scopeBound`（缺省 false = 旧票/链口径逐字不变；true = 按 scope 负责会话投递，即
 * `scopeLeadTargetsOf` 有目标时的 tick 实况）。按用户口径「要么在运行，要么你暂停 scope 需要落一个
 * need you，要么 watchdog 不断激活你」：
 *  - `scopeBound === true`：工作项仍由投递循环按 scope 计（`scopeWork.source='scope-bound'`），本判定只用
 *    scope 三态读数**排除**该 scope 绑定的 hold-next-ring 链（该 scope 已按其负责会话单独投递，避免双投）；
 *    票/链口径**照旧**（未绑 scope 的在飞票照旧唤醒）。
 *  - workspace 级（`scopeBound` 缺省 false）：无票、无链在飞且无 install-gate/waiting-user 排除时，
 *    **任一未归档且未暂停的 scope 有未绑定工作项** ⇒ 计 1 个工作项 ⇒ `wake=true, reason='lead-activity-watch'`
 *    （既有 reason，⛔ 新值）。**票/链口径逐字不变**（`work.total` 仍只数票/链；未绑 scope 的在飞票照旧唤醒）。
 *  - ⛔ `no-slot/deferred/excluded/abandoned` 不产生工作项；⛔ 不改 `work` 键集（`work.total` 仍=票+链）；
 *    新增只读字段 `scopeWork`（`workItemCount`/`scopeId`/`itemKeys`/`counts`/`pendingScopes`/`scopeReadings`/`source`）。
 *
 * @param {object} state `storage.readState()` 视图
 * `options.runningWorkers/maxConcurrentWorkers`（T-20261204-580 打回修 G2）：派发视图**真实读数**，
 * 透传给剩余项派生（`slotFree`/no-slot）；缺省 ⇒ 不提供 ⇒ 派生层不据此判 no-slot（fail-open）。
 *
 * @param {{nowMs?:number, workspace?:string, liveLeadActivityMs?:number, leadStatus?:string,
 *   scopeBound?:boolean, scopeSources?:object, runningWorkers?:number, maxConcurrentWorkers?:number}} [options]
 * @returns {{wake:boolean, reason:string, paused:boolean, holds:number,
 *   work:{running:number, queued:number, reviewPending:number, needsYouOther:number, chains:number, total:number},
 *   excluded:{installGateChains:string[], waitingUserTickets:string[]},
 *   pointer:{chainId:string, ring:number, ringTotal:number, ticketIds:string[]},
 *   scopeWork:{source:string, workItemCount:number, queuedScopes:string[], pendingScopes:string[],
 *     pausedScopes:string[], scopeId:string, itemKeys:string[], chains:string[], counts:object}}}
 */
export function leadActivityWatchDecisionOf(state, options = {}) {
  const i = isObject(options) ? options : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  // 最近真实活动读数（可选入参；缺省 ⇒ undefined = 旧判定逐字不变）。
  const liveLeadActivityMs = typeof i.liveLeadActivityMs === 'number' && Number.isFinite(i.liveLeadActivityMs)
    ? i.liveLeadActivityMs
    : undefined
  const leadStatus = textOf(i.leadStatus)
  // T-20261204-580：scope 负责会话投递是否生效（**缺省 false ⇒ 旧票/链口径逐字不变**；true ⇒ 该 scope 绑定的
  // hold-next-ring 链交由负责会话通道投递，workspace 级不重复计）。
  const scopeBound = i.scopeBound === true
  const reasons = LEAD_ACTIVITY_WATCH.SUPPRESSED_REASONS
  const scopeWork = {
    source: SCOPE_WORK_SOURCES.NONE,
    workItemCount: 0,
    queuedScopes: [],
    pendingScopes: [],
    pausedScopes: [],
    scopeId: '',
    itemKeys: [],
    chains: [],
    counts: { ready: 0, planned: 0, blocked: 0, needsUser: 0, failed: 0, total: 0 },
    // scopeId → 剩余项读数（只读；供逐 scope 文案如实述「未开跑剩余 N 项」）。
    scopeReadings: {},
  }
  const decision = {
    wake: false,
    reason: reasons.NO_ACTIVE_WORK,
    paused: false,
    holds: 0,
    work: { running: 0, queued: 0, reviewPending: 0, needsYouOther: 0, chains: 0, total: 0 },
    excluded: { installGateChains: [], waitingUserTickets: [] },
    pointer: {
      chainId: '',
      ring: 0,
      ringTotal: 0,
      ticketIds: [],
      // 最近检查点/下一步（只读 state 派生；⛔ 读事件文件/猜内容）。
      checkpointTicketId: '',
      checkpointStatus: '',
      checkpointAt: '',
      nextStep: '',
    },
    scopeWork,
  }
  try {
    const stateDoc = isObject(state) ? state : {}
    // ① 唯一整体抑制：workspace 级 paused/silent（`workspacePauseReading`）+ 秘书 hold 账本。
    let paused = false
    try { paused = workspacePauseReading(stateDoc, nowMs).paused === true } catch { paused = false }
    let holds = 0
    try { holds = activeHoldsOf(stateDoc, nowMs).length } catch { holds = 0 }
    decision.paused = paused
    decision.holds = holds
    if (paused === true || holds > 0) {
      decision.reason = reasons.PAUSED_OR_HOLD
      return decision
    }
    // ①' T-20261204-580：scope 三态读数（剩余项口径单点；派生抛错 ⇒ fail-open 回落票/链口径）。
    let scopeSummary = null
    try {
      scopeSummary = scopeRemainingSummaryOf(stateDoc, {
        nowMs,
        ...(isObject(i.scopeSources) ? { sources: i.scopeSources } : {}),
        // T-20261204-580 打回修（G2）：**slotFree 真实派发视图** —— 生产 `selfCheckOnce` 注入真实读数
        // （worker registry 在跑数 + 平台容积上限）；缺省（未注入/非有限值）⇒ 不提供 ⇒ 派生层不据此判
        // no-slot（fail-open，⛔ 用 0/1 常量冒充）。
        ...(Number.isFinite(i.runningWorkers) ? { runningWorkers: i.runningWorkers } : {}),
        ...(Number.isFinite(i.maxConcurrentWorkers) ? { maxConcurrentWorkers: i.maxConcurrentWorkers } : {}),
      })
    } catch { scopeSummary = null }
    if (scopeSummary === null) {
      scopeWork.source = SCOPE_WORK_SOURCES.UNAVAILABLE
    } else {
      scopeWork.queuedScopes = [...scopeSummary.unclaimedScopes]
      scopeWork.pendingScopes = [...scopeSummary.unclaimedScopes]
      scopeWork.pausedScopes = [...scopeSummary.pausedScopes]
      for (const row of Array.isArray(scopeSummary.scopes) ? scopeSummary.scopes : []) {
        if (!isObject(row)) continue
        const rowScopeId = textOf(row.scopeId)
        if (rowScopeId === '') continue
        scopeWork.scopeReadings[rowScopeId] = {
          remaining: Array.isArray(row.remaining) ? row.remaining.length : 0,
          unclaimed: Array.isArray(row.unclaimed) ? row.unclaimed.length : 0,
          paused: row.paused === true,
          counts: isObject(row.counts) ? { ...row.counts } : null,
          // T-20261206-684：跨 scope 依赖阻塞只读读数（旧账本 ⇒ 空数组 ⇒ 与改动前逐字等价）。
          blockedBy: Array.isArray(row.blockedBy) ? [...row.blockedBy] : [],
        }
      }
      if (scopeBound) scopeWork.source = SCOPE_WORK_SOURCES.SCOPE_BOUND
    }
    const chains = isObject(stateDoc.chains) ? stateDoc.chains : {}
    const tickets = isObject(stateDoc.tickets) ? stateDoc.tickets : {}
    // ② install gate pending 只排除该链（`isActiveChainStatus` 与既有自检口径一致）。
    const installGateChainIds = new Set()
    for (const [rawChainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      if (isObject(chain.installGate)
        && textOf(chain.installGate.state) === 'pending'
        && isActiveChainStatus(fromChainStatus(chain))) {
        const chainId = textOf(rawChainId)
        installGateChainIds.add(chainId)
        decision.excluded.installGateChains.push(chainId)
      }
    }
    // 环票 → 链归属（链 `ticketIds` 为权威；`ticket.chainId` 兜底）。
    const ticketChainOf = new Map()
    for (const [rawChainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      for (const rawTicketId of (Array.isArray(chain.ticketIds) ? chain.ticketIds : [])) {
        const ticketId = textOf(rawTicketId)
        if (ticketId !== '') ticketChainOf.set(ticketId, textOf(rawChainId))
      }
    }
    const inFlight = []
    const excludedByInstallGateOf = (ticketId, ticket) => {
      const chainId = ticketChainOf.get(ticketId) || textOf(ticket.chainId)
      return chainId !== '' && installGateChainIds.has(chainId)
    }
    // T-20261204-580：**scope 覆盖的 hold 链整链不计**（该 scope 有未绑定剩余项＝排队态 ⇒ 由 scope 三态/
    // 负责会话通道覆盖；其链下票经 `ticketChainOf` 也不会在本通道计，⛔ 双投）。
    // 无 scope 覆盖的 hold 链仍按旧口径计 1（下方链循环例外）。
    const scopeCoveredHoldChains = new Set()
    if (scopeSummary !== null) {
      for (const row of Array.isArray(scopeSummary.scopes) ? scopeSummary.scopes : []) {
        if (!isObject(row) || row.paused === true) continue
        if (!Array.isArray(row.unclaimed) || row.unclaimed.length === 0) continue
        for (const scopeChainKey of Array.isArray(row.activeChains) ? row.activeChains : []) {
          // `activeChains` 为 `activeChainItemKeysOf` 的 **item key**；按 scope.items 反查其 chainId（⛔ 猜测键名）。
          for (const scopeItem of Array.isArray(row.items) ? row.items : []) {
            if (!isObject(scopeItem) || textOf(scopeItem.key) !== textOf(scopeChainKey)) continue
            const chainId = textOf(scopeItem.chainId)
            if (chainId === '') continue
            const coveredChain = isObject(chains[chainId]) ? chains[chainId] : undefined
            if (coveredChain === undefined) continue
            if (!isObject(coveredChain.pauseOverlay)
              && fromChainStatus(coveredChain) === 'paused'
              && textOf(chainPauseReasonOf(coveredChain)) === HOLD_NEXT_RING_PAUSED_REASON) {
              scopeCoveredHoldChains.add(chainId)
            }
          }
        }
      }
    }
    const excludedByCoveredHoldOf = (ticketId, ticket) => {
      const chainId = ticketChainOf.get(ticketId) || textOf(ticket.chainId)
      return chainId !== '' && scopeCoveredHoldChains.has(chainId)
    }
    // ③ 逐票收集工作项（终态/install-gate 链/暂停票/等待用户票均排除）。
    for (const [rawTicketId, ticket] of Object.entries(tickets)) {
      if (!isObject(ticket)) continue
      const ticketId = textOf(rawTicketId)
      const view = normalizeTicket(ticket)
      if (!isObject(view)) continue
      // ⛔ 只排除**真终态**（done/stopped/abandoned）；needs_you(failed/interrupted/memory-blocked 等)
      // 按 lead R2 硬约束「其余 needs_you 算工作」计入（终态等价语义不用于看护判据）。
      if (isTerminalStatus(fromTicketStatus(view.status))) continue
      if (excludedByInstallGateOf(ticketId, view)) continue
      if (excludedByCoveredHoldOf(ticketId, view)) continue
      const status = fromTicketStatus(view.status)
      if (status === 'running') {
        if (isReviewPending(view)) decision.work.reviewPending += 1
        else decision.work.running += 1
        inFlight.push(ticketId)
        continue
      }
      if (status === 'queued') {
        decision.work.queued += 1
        inFlight.push(ticketId)
        continue
      }
      if (status === 'needs_you') {
        const reason = textOf(view.needsYouReason)
        if (reason === NEEDS_YOU_REASON.USER_QUESTION) {
          decision.excluded.waitingUserTickets.push(ticketId)
          continue
        }
        decision.work.needsYouOther += 1
        inFlight.push(ticketId)
      }
      // paused 票：不计工作（暂停语义保留）；终态/其它状态不计。
    }
    // ④ 逐链收集：running/queued 链自身算工作；paused 链自身不计（链下票已在上方逐票计入），
    //    **例外：pauseReason='hold-next-ring' 的链计 1 个工作项**（等 lead 放行＝进行中工作）；
    //    needs_you(user-question) 链（等用户）不计；install-gate 链整链排除。
    for (const [rawChainId, chain] of Object.entries(chains)) {
      if (!isObject(chain)) continue
      const chainId = textOf(rawChainId)
      if (installGateChainIds.has(chainId)) continue
      const status = fromChainStatus(chain)
      if (status === 'paused') {
        //  hold-next-ring（等 lead
        // 放行）＝**进行中工作项**：计入看护并复用既有 20min 唤醒通道（⛔ 新 timer/阈值/独立提醒）。
        // 其余 paused（用户暂停/安装门 pending 已整链排除/其它）仍不计。判据单源 = status-normalize
        // #chainPauseReasonOf（⛔ 第二份字面量/派生）。已叠用户暂停 overlay 的 hold 链仍按用户暂停静默
        // （pause-core#pauseOneChain 对已 paused 链只写 pauseOverlay、不改原原因）。
        if (!isObject(chain.pauseOverlay)
          && textOf(chainPauseReasonOf(chain)) === HOLD_NEXT_RING_PAUSED_REASON) {
          // T-20261204-580：该链所在 scope 有**未绑定剩余项**（排队态）⇒ 该 scope 未推进由 scope 三态/负责会话覆盖，
          // workspace 级不再重复计工作项（⛔ 双投）；否则按旧口径计 1（等 lead 放行＝进行中工作）。
          if (scopeCoveredHoldChains.has(chainId)) continue
          decision.work.chains += 1
        }
        continue
      }
      if (status === 'needs_you') {
        const reason = textOf(normalizeChain(chain).needsYouReason)
        if (reason === NEEDS_YOU_REASON.USER_QUESTION) continue
        decision.work.chains += 1
        continue
      }
      if (status === 'running' || status === 'queued') decision.work.chains += 1
    }
    const work = decision.work
    work.total = work.running + work.queued + work.reviewPending + work.needsYouOther + work.chains
    // T-20261204-580：workspace 级「未绑链剩余项」工作项 —— 无票、无链在飞、且**无既有等待态排除**
    // （install-gate / waiting-user 优先，等安装审批/等用户答复的 scope 不被剩余项唤醒）⇒
    // 任一未归档且未暂停 scope 有未绑定工作项 ⇒ 计 1（⛔ 不改 work 键集，只进 scopeWork）。
    const waitingExcluded = decision.excluded.installGateChains.length > 0 || decision.excluded.waitingUserTickets.length > 0
    if (work.total === 0 && waitingExcluded !== true) {
      if (scopeSummary !== null) {
        const pendingRows = (Array.isArray(scopeSummary.scopes) ? scopeSummary.scopes : [])
          .filter((row) => isObject(row) && row.paused !== true && Array.isArray(row.unclaimed) && row.unclaimed.length > 0)
          // T-20261206-684：跨 scope 依赖未满足的 scope **不计 workspace 级工作项**（⛔ 假催；已由门开一行覆盖）。
          .filter((row) => !Array.isArray(row.blockedBy) || row.blockedBy.length === 0)
        if (pendingRows.length > 0) {
          const primary = pendingRows[0]
          const counts = { ready: 0, planned: 0, blocked: 0, needsUser: 0, failed: 0, total: 0 }
          for (const row of pendingRows) {
            const rowCounts = isObject(row.counts) ? row.counts : {}
            for (const key of Object.keys(counts)) {
              if (key === 'total') continue
              if (Number.isFinite(rowCounts[key])) counts[key] += rowCounts[key]
            }
          }
          scopeWork.source = SCOPE_WORK_SOURCES.WORKSPACE
          scopeWork.workItemCount = pendingRows.length
          scopeWork.scopeId = textOf(primary.scopeId)
          scopeWork.itemKeys = pendingRows
            .flatMap((row) => (Array.isArray(row.unclaimed) ? row.unclaimed : []).map((item) => textOf(item.key)))
            .filter((key) => key !== '')
            .slice(0, 5)
          scopeWork.counts = counts
        }
      } else {
        // 派生读数不可用 ⇒ fail-open：**scopeBound 已确认（按 scope 投递）时不另造工作项**，
        // 否则（无 scope 目标 / 未确认）按「读数未知 ⇒ 不断静默」补 1 项并如实标 unavailable。
        if (scopeBound !== true) {
          scopeWork.source = SCOPE_WORK_SOURCES.UNAVAILABLE
          scopeWork.workItemCount = 1
        }
      }
    }
    if (work.total > 0 || scopeWork.workItemCount > 0) {
      // 最近真实活动（回合进行中 / 窗口内有工具调用或输出）⇒ 不判「离开」。
      // 仅看 idle 计时会把「正在长工具调用/分析轮次」误判为离开。
      const recentlyActive = leadStatus === 'running'
        || (liveLeadActivityMs !== undefined && nowMs - liveLeadActivityMs < LEAD_RECENT_ACTIVITY_MS)
      if (recentlyActive) {
        decision.wake = false
        decision.reason = reasons.LEAD_RECENTLY_ACTIVE
      } else {
        decision.wake = true
        decision.reason = LEAD_ACTIVITY_WATCH.INJECTED_REASON
      }
    } else if (decision.excluded.installGateChains.length > 0) {
      decision.reason = reasons.INSTALL_GATE_PENDING
    } else if (decision.excluded.waitingUserTickets.length > 0) {
      decision.reason = reasons.WAITING_USER
    } else {
      decision.reason = reasons.NO_ACTIVE_WORK
    }
    // ⑤ 状态指针（只读；供一行文案）：最新非终态链 + 当前环 + 在飞票（≤3）。
    //    R3-C：附「最近检查点/下一步」——取链**当前票**（`ticketIds[cursor]`）的状态/更新时间；
    // 无当前票时退链 `updatedAt`（仍只读 state；⛔ 读 events.jsonl/⛔ 猜测）。
    try {
      const selected = selectLatestNonTerminalChainOf([{ workspace: textOf(i.workspace), stateDoc }], { isTerminal: isTerminalChain })
      if (selected.ok === true && selected.chainId !== '' && isObject(chains[selected.chainId])) {
        const pointerChain = chains[selected.chainId]
        const cursorRaw = Number.isInteger(pointerChain.cursor) && pointerChain.cursor >= 0 ? pointerChain.cursor : 0
        decision.pointer.chainId = selected.chainId
        decision.pointer.ring = cursorRaw + 1
        decision.pointer.ringTotal = Array.isArray(pointerChain.tasks) ? pointerChain.tasks.length : 0
        const currentTicketId = Array.isArray(pointerChain.ticketIds) ? textOf(pointerChain.ticketIds[cursorRaw]) : ''
        const chainAt = textOf(pointerChain.updatedAt)
        if (currentTicketId !== '') {
          decision.pointer.checkpointTicketId = currentTicketId
          const currentTicket = isObject(tickets[currentTicketId]) ? tickets[currentTicketId] : undefined
          if (currentTicket !== undefined) {
            const view = normalizeTicket(currentTicket)
            decision.pointer.checkpointStatus = textOf(fromTicketStatus(view.status))
            decision.pointer.checkpointAt = textOf(view.updatedAt) || textOf(currentTicket.updatedAt) || chainAt
            if (isReviewPending(view)) {
              decision.pointer.nextStep = `等待总管审阅 ${currentTicketId}`
            } else {
              const status = fromTicketStatus(view.status)
              if (status === 'running') decision.pointer.nextStep = `等待 ${currentTicketId} 汇报`
              else if (status === 'queued') decision.pointer.nextStep = `派发 ${currentTicketId}`
              else if (status === 'needs_you') decision.pointer.nextStep = `处理 ${currentTicketId} 待处理项`
              else if (status === 'paused') decision.pointer.nextStep = `处置 ${currentTicketId}（暂停中）`
            }
          } else {
            decision.pointer.checkpointAt = chainAt
          }
        } else {
          decision.pointer.checkpointAt = chainAt
        }
        if (decision.pointer.nextStep === '') {
          decision.pointer.nextStep = decision.pointer.ringTotal > 0
            ? `继续推进环 ${decision.pointer.ring}/${decision.pointer.ringTotal}`
            : `继续推进链 ${selected.chainId}`
        }
      }
    } catch { /* 指针 fail-soft：无链时文案降级「无链」 */ }
    // R3-C：无链但存在在飞票（顶层票）⇒ 检查点取首个在飞票的**真实**状态/更新时间（仍只读 state、⛔ 伪造）。
    if (decision.pointer.chainId === '' && inFlight.length > 0) {
      const leadTicketId = inFlight[0]
      const leadTicket = isObject(tickets[leadTicketId]) ? tickets[leadTicketId] : undefined
      if (leadTicket !== undefined) {
        const leadView = normalizeTicket(leadTicket)
        decision.pointer.checkpointTicketId = leadTicketId
        decision.pointer.checkpointStatus = textOf(fromTicketStatus(leadView.status))
        decision.pointer.checkpointAt = textOf(leadView.updatedAt) || textOf(leadTicket.updatedAt)
      }
    }
    decision.pointer.ticketIds = inFlight.filter((id) => id !== '').slice(0, 3)
    if (decision.pointer.chainId === '' && decision.pointer.nextStep === '') {
      // T-20261204-580：无票无链但 scope 有未推进剩余项 ⇒ 下一步指向该 scope（⛔ 不伪造票号）。
      if (scopeWork.workItemCount > 0 && scopeWork.scopeId !== '') {
        decision.pointer.nextStep = scopeWork.chains.length > 0
          ? `处置 scope ${scopeWork.scopeId}（绑定链 paused ${scopeWork.chains[0]}）`
          : `推进 scope ${scopeWork.scopeId} 剩余项 ${scopeWork.counts.total > 0 ? scopeWork.counts.total : scopeWork.itemKeys.length} 项`
      } else {
        decision.pointer.nextStep = decision.pointer.ticketIds.length > 0
          ? `处理在飞票 ${decision.pointer.ticketIds[0]}`
          : `处理待办 ${work.total} 项`
      }
    }
    return decision
  } catch {
    // 判定异常 ⇒ fail-closed：不唤醒（调用方按 reason 落 suppressed + trace）。
    return decision
  }
}

/**
 * lead 活性看护唤醒文案（**严格一行**）：固定前缀 + 当前链/环/在飞票 + **最近检查点/下一步** + 状态指针。
 *
 * 「最近检查点/下一步」（取链当前票/
 * 最近事件）⇒ 本条覆盖 R2「⛔ 不写下一步/检查点」的旧口径（新指令 > 旧条款，留痕于 `早期证据目录`）。
 * 检查点数据只来自 `leadActivityWatchDecisionOf` 的只读 state 派生（当前票 id/状态/updatedAt；⛔ 读事件文件/猜内容）；
 * 无链/无当前票 ⇒ 如实降级（⛔ 伪造）。`nextStep` 缺省按在飞票/待办数降级。仍严格一行。
 * T-20261204-580：`unscheduledScope`（无票无链但只要 scope 有未推进剩余项时=true）⇒ 「当前」段改述
 * scope 待推进（⛔ 不伪造「无链」）；`urge` 固定动作指令句按同一标志改用含**三态**的版本
 * （运行 / 排队 / 因 need you 暂停 —— 用户 2026-12-04 逐字口径）。
 * @param {{workspace?:string, chainId?:string, ring?:number, ringTotal?:number,
 *   ticketIds?:string[], workCount?:number, nextStep?:string, unscheduledScope?:boolean,
 *   scopeId?:string, scopeItemKeys?:string[],
 *   checkpoint?:{ticketId?:string, status?:string, at?:string}}} [input]
 * @returns {string}
 */
export function buildLeadActivityWakeText(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const chainId = textOf(i.chainId)
  const ring = positiveInt(i.ring)
  const ringTotal = positiveInt(i.ringTotal)
  const ticketIds = (Array.isArray(i.ticketIds) ? i.ticketIds : [])
    .map((value) => textOf(value))
    .filter((id) => id !== '')
    .slice(0, 3)
  const workCount = positiveInt(i.workCount)
  const unscheduledScope = i.unscheduledScope === true
  const scopeId = textOf(i.scopeId)
  const scopeItemKeys = (Array.isArray(i.scopeItemKeys) ? i.scopeItemKeys : [])
    .map((value) => textOf(value))
    .filter((key) => key !== '')
    .slice(0, 3)
  const checkpoint = isObject(i.checkpoint) ? i.checkpoint : {}
  const checkpointTicketId = textOf(checkpoint.ticketId)
  const checkpointStatus = textOf(checkpoint.status)
  const checkpointAt = textOf(checkpoint.at)
  const parts = []
  if (chainId !== '') {
    parts.push(`链 ${chainId}${ring > 0 ? `（环 ${ring}${ringTotal > 0 ? `/${ringTotal}` : ''}）` : ''}`)
  }
  if (ticketIds.length > 0) parts.push(`在飞票 ${ticketIds.join('、')}`)
  let current
  if (parts.length > 0) current = parts.join(' · ')
  else if (unscheduledScope) {
    current = scopeId === ''
      ? '无链（scope 有剩余项未开跑）'
      : `无链（scope ${scopeId} 有剩余项未开跑${scopeItemKeys.length > 0 ? `：${scopeItemKeys.join('、')}` : ''}）`
  } else current = `无链（待办 ${workCount} 项）`
  const checkpointPart = checkpointTicketId !== ''
    ? `票 ${checkpointTicketId}${checkpointStatus !== '' ? ` ${checkpointStatus}` : ''}${checkpointAt !== '' ? `（更新 ${checkpointAt}）` : ''}`
    : (chainId !== ''
      ? `无当前票${checkpointAt !== '' ? `（链更新 ${checkpointAt}）` : ''}`
      : (ticketIds.length > 0
        ? `无链（在飞票 ${ticketIds.join('、')}，无更新时间）`
        : (unscheduledScope ? '无（无链/无在飞票；scope 剩余项未开跑）' : '无（无链/无在飞票）')))
  const nextStep = textOf(i.nextStep) !== ''
    ? textOf(i.nextStep)
    : (ticketIds.length > 0 ? `处理在飞票 ${ticketIds[0]}` : `处理待办 ${workCount} 项`)
  // 用户 2026-12-03 明确要求（逐字）：「应该改代码里面的唤醒提示词」——
  // 原文案只给「在哪/下一步」，**无动作指令** ⇒ lead 被唤醒后回一句「等你回复」就结束回合，
  // 看护认为催过了、lead 认为等过了，双方都不动（既没落 need you、也没推进）。
  // ⇒ 唤醒不是通知而是**催办**：必须带动作指令。
  // 用户 2026-12-03 追加（逐字）：「自检提示词直接写成让你自检自己负责的scope以及在推进任务，确保推进就完事了，
  //   我不太信任代码，更信任你」⇒ 文案改为「自检自己负责的 scope」而不是让代码列出 scope 清单
  //   （代码判断 ready 项依赖 deriveScopeView 推导，可能错；由 lead 自己查 state 更可靠）。
  // ⚠ 保持**严格一行**（m124-w04 / m125-c01 锁设计「严格一行」；追加换行会让两条同时挂）
  //   ⇒ 催办指令并入同一行末尾，用「；」分隔，不新增换行。
  // T-20261204-580（用户 2026-12-04 逐字「要么在运行，要么你暂停scope应该需要落一个need you出来，
  //   要么watchdog不断激活你」）⇒ scope 有未推进剩余项时，把**三态**写进同一句：运行/排队/暂停（暂停须落 need you）。
  const urge = unscheduledScope
    ? '⚡自检：先查你自己负责的 scope（scope.leadSessionId=本会话）与在推任务的真实状态；scope 三态只允许「运行 / 排队 / 因 need you 暂停」——有剩余项未开跑⇒立刻开批推进（排队）；要暂停该 scope⇒superagent_notice 落 need you 说明原因（⛔只回「等你回复」就结束＝悬着）；子代理在跑⇒只检查别碰文件'
    : '⚡自检：先查你自己负责的 scope（scope.leadSessionId=本会话）与在推任务的真实状态；能推进⇒立刻推进并说明做了什么；子代理在跑⇒只检查别碰文件；在等用户⇒superagent_notice 落 need you（⛔只回「等你回复」就结束＝悬着）'
  return `【看护】你大概率离开了；当前：${current}；最近检查点：${checkpointPart}；下一步：${nextStep}；工作仍在进行（指针：${workspace}/${SUPERAGENT_DIR}/state.json）；${urge}`
}

/**
 * N-4 R3-1（授权 §三 R3-1；lead 裁定 Q1=逐 scope）**按 scope 的负责会话目标**（纯函数；零 IO、永不抛）。
 *
 * 语义（用户 2026-12-01「每个 scope 由加进 scope 的会话负责执行。看门狗负责提示相应会话」）：
 *  - 目标集合 = 每个**非归档** scope 的 `leadSessionId`（单值，R2 写入侧已校验 root/本工作区/未归档）；
 *  - 仅当该 scope **有进行中工作**才收提示：
 *    ① **剩余项**（单一判据 `idle-activation.js#scopeRemainingViewOf`，与候选 A 同一套；
 *       T-20261204-580 打回修 G1：口径 = `ready/planned/blocked/needsUser/failed`，
 *       排除 `done`/`deferred(no-slot/excluded/abandoned)`；只剩 deferred ⇒ `no-active-work`）；
 *    ② 绑定链 `running`/`paused`/`needs_you`（`scope.items[].chainId` 只读投影）；
 *  - 去重键 = `workspace+scopeId`（调用方投递 key 形如 `self-check:<scopeId>`）；
 *  - 无绑定 scope 不产生目标（回落现状由调用方做，⛔ 额外注入）；
 *  - 只读 state 派生（⛔ 新 state 持久字段/新 timer/新注入点）。
 *
 * @param {object} state `storage.readState()` 视图
 * @param {{nowMs?:number, sources?:object, runningWorkers?:number, maxConcurrentWorkers?:number}} [options]
 *   `runningWorkers/maxConcurrentWorkers`: 派发视图真实读数（缺省 ⇒ 不判 no-slot，fail-open）
 * @returns {{targets:Array<{scopeId:string, sessionId:string, openItems:number, chains:string[]}>,
 *   considered:Array<{scopeId?:string, sessionId?:string, accepted:boolean, reason:string}>}}
 */
export function scopeLeadTargetsOf(state, options = {}) {
  const i = isObject(options) ? options : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const result = { targets: [], considered: [] }
  try {
    const doc = isObject(state) ? state : {}
    let scopesList = []
    try { scopesList = normalizeScopes(doc) } catch { scopesList = [] }
    if (scopesList.length === 0) return result
    // ① 剩余项（**单一判据**：`idle-activation.js#scopeRemainingViewOf`，与候选 A 同一套；
    //   T-20261204-580 打回修 G1 —— 旧口径 `openScopeSummaryOf().itemsLeftCount`（全非 done）已删，
    //   秘书 19:4x 裁定第 1 条：⛔ 保留两套）。
    //   口径 = `ready/planned/blocked/needsUser/failed`；只剩 `done/deferred(no-slot/excluded/abandoned)` ⇒ 0。
    const remainingItemsByScope = new Map()
    // T-20261206-684：scopeId → 未完成依赖 id 列表（仅 dependsOn 非空且未满足时出现）。
    const blockedByByScope = new Map()
    const derivedCtx = {
      nowMs,
      tickets: isObject(doc.tickets) ? doc.tickets : {},
      chains: isObject(doc.chains) ? doc.chains : {},
      ...(Number.isInteger(doc.schemaVersion) ? { schemaVersion: doc.schemaVersion } : {}),
      scopesList,
      sources: isObject(i.sources) ? i.sources : {},
      // slotFree 真实读数（缺省 ⇒ 派生层不据此判 no-slot，fail-open；⛔ 0/1 常量冒充）。
      ...(Number.isFinite(i.runningWorkers) ? { runningWorkers: i.runningWorkers } : {}),
      ...(Number.isFinite(i.maxConcurrentWorkers) ? { maxConcurrentWorkers: i.maxConcurrentWorkers } : {}),
    }
    for (const scope of scopesList) {
      if (!isObject(scope) || scope.archived === true) continue
      const scopeId = textOf(scope.id)
      if (scopeId === '') continue
      const remaining = scopeRemainingViewOf(scope, derivedCtx).remaining
      remainingItemsByScope.set(scopeId, remaining.length)
      // T-20261206-684：跨 scope 依赖未满足 ⇒ 本 scope **不产生催办目标**（⛔ 假催；门开一行负责通知）。
      const depReading = scopeDependenciesReadingOf(scope, derivedCtx)
      if (depReading.blockedBy.length > 0) {
        blockedByByScope.set(scopeId, depReading.blockedBy.map((row) => textOf(row?.id)).filter((id) => id !== ''))
      }
    }
    // ② 绑定链 running/paused/needs_you（只读投影；⛔ 新 chain.scopeId 字段）。
    const chains = isObject(doc.chains) ? doc.chains : {}
    for (const scope of scopesList) {
      if (!isObject(scope) || scope.archived === true) continue
      const scopeId = textOf(scope.id)
      if (scopeId === '') continue
      // T-20261206-684：依赖未完成的 scope ⇒ **不产生目标**（不向 S-B lead 发「开批推进」；门开一行补通知）。
      const scopeBlockedBy = blockedByByScope.get(scopeId) ?? []
      if (scopeBlockedBy.length > 0) {
        result.considered.push({ scopeId, accepted: false, reason: `waiting-scope-dep:${scopeBlockedBy.join(',')}` })
        continue
      }
      const sessionId = textOf(scope.leadSessionId)
      if (sessionId === '') {
        result.considered.push({ scopeId, accepted: false, reason: 'no-lead-session' })
        continue
      }
      const openItems = remainingItemsByScope.get(scopeId) ?? 0
      const activeChains = []
      for (const item of Array.isArray(scope.items) ? scope.items : []) {
        const chainId = textOf(isObject(item) ? item.chainId : '')
        if (chainId === '' || activeChains.includes(chainId)) continue
        const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
        if (chain === undefined) continue
        const status = fromChainStatus(chain)
        if (status === 'running' || status === 'paused' || status === 'needs_you') activeChains.push(chainId)
      }
      if (openItems <= 0 && activeChains.length === 0) {
        result.considered.push({ scopeId, sessionId, accepted: false, reason: 'no-active-work' })
        continue
      }
      result.considered.push({ scopeId, sessionId, accepted: true, reason: 'active-work' })
      result.targets.push({ scopeId, sessionId, openItems, chains: activeChains })
    }
    return result
  } catch {
    return result
  }
}

/**
 * R3-1 **scope 负责会话活性看护文案**（严格一行；scope 维度；与 `buildLeadActivityWakeText` 同风格，
 * ⛔ 不复用 workspace 级判定指针以免串 scope）。
 *
 * T-20261204-580：追加**三态**说明（用户 2026-12-04 逐字「scope要么在运行，要么在排队，要么因为某个need you暂停」）
 * + 「lead 若暂停 scope 须落一条 need you」的结构化提示（**不阻断**，⛔ 新事件 kind）。
 * @param {{workspace?:string, scopeId?:string, openItems?:number, chains?:string[], remaining?:number}} [input]
 * @returns {string}
 */
export function buildScopeLeadActivityWakeText(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const scopeId = textOf(i.scopeId)
  const openItems = positiveInt(i.openItems)
  const remaining = positiveInt(i.remaining)
  const chains = (Array.isArray(i.chains) ? i.chains : []).map((value) => textOf(value)).filter((id) => id !== '')
  const parts = []
  if (openItems > 0) parts.push(`未收口待办 ${openItems} 项`)
  if (remaining > 0) parts.push(`未开跑剩余 ${remaining} 项`)
  if (chains.length > 0) parts.push(`绑定链 ${chains.slice(0, 3).join('、')}${chains.length > 3 ? ' 等' : ''}`)
  const current = parts.length > 0 ? parts.join(' · ') : '有待推进工作'
  return `【看护】你负责的 scope ${scopeId} 有进行中工作：${current}；三态只允许「运行 / 排队 / 因 need you 暂停」——有剩余项未开跑⇒开批推进；要暂停该 scope⇒superagent_notice 落 need you 说明原因（⛔只回「等你回复」就结束＝悬着）；请继续推进（指针：${workspace}/${SUPERAGENT_DIR}/state.json）`
}

/**
 * 合并告警（同 key 更新、新在前、cap 50）+ 冷却/升级 + C10 dismiss/TTL：
 *
 * 早期环1 C：**`running-timeout` 不再按 20min 冷却反复注入**，改按 age 翻倍提醒点
 * （1×/2×/4×/8×… 超时阈值；相邻间隔翻倍、封顶 2h）注入一次；其余 kind 仍走 20min 冷却（语义不变）。
 * 账本合并/dismiss/TTL/severity 升级（rounds≥2 ⇒ critical）语义不变；`escalated` 列表仍如实返回
 * （调用方/审计可用），但 running-timeout 的**注入**不由 escalation 触发（只由提醒点触发）。
 *
 * 早期版本 Ring2 B2：新增 **`advisory:true` 信息性告警**语义（用于
 * `manager-archived` 终态票聚合摘要的生成期降级）——① **不**按 rounds≥2 升 critical（避免降噪 2 轮后
 * 失效）；② **只首次出现时通知一次**（不套 20min 冷却重复注入）；③ `advisory` 标记随行持久
 * （下一轮 previousRow 仍识别）。缺省无该字段 ⇒ 全部既有语义不变（零回归）。
 *
 * @param {object[]} previous 已有 state.watchdog.alerts
 * @param {object[]} current 本轮扫描/探测器产出的告警
 * @param {{nowMs:number,cooldownMs?:number,cap?:number,escalateRounds?:number,
 *   ttlMs?:number, dismissedKeys?:Iterable<string>, runningTimeoutMs?:number,
 *   runningTimeoutRemindCapMs?:number}} options
 * @returns {{alerts:object[], due:object[], escalated:object[], expired:object[]}}
 *   - alerts：写回 state 的归一化数组（含 firstAt/lastAt/rounds/notifiedAt/severity；
 *     running-timeout 行另有 `notifiedAgeMs`（上次注入 age）与 `nextRemindAtAgeMs`（下个提醒点））；
 *   - due：本轮应通知（注入 lead + event）的告警（running-timeout=提醒点通道；其它=无 notifiedAt 或已过冷却）；
 *   - escalated：本轮 severity 升 critical 的告警（一次）；
 *   - expired：超过 TTL 被自动过期的告警（C10；调用方写 `watchdog/expired` 审计事件）。
 */
export function mergeWatchdogAlerts(previous, current, options = {}) {
  const opts = isObject(options) ? options : {}
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
  const cooldownMs = Number.isFinite(opts.cooldownMs) && opts.cooldownMs > 0 ? opts.cooldownMs : WATCHDOG_ALERT_COOLDOWN_MS
  const cap = Number.isInteger(opts.cap) && opts.cap > 0 ? opts.cap : WATCHDOG_ALERTS_CAP
  const escalateRounds = Number.isInteger(opts.escalateRounds) && opts.escalateRounds > 0 ? opts.escalateRounds : WATCHDOG_ESCALATE_ROUNDS
  // 早期环1 C：running-timeout 提醒点参数（阈值 T + 间隔封顶 cap）。
  const runningTimeoutMs = Number.isFinite(opts.runningTimeoutMs) && opts.runningTimeoutMs > 0
    ? opts.runningTimeoutMs
    : DEFAULT_THRESHOLDS.runningTimeoutMs
  const runningTimeoutRemindCapMs = Number.isFinite(opts.runningTimeoutRemindCapMs) && opts.runningTimeoutRemindCapMs > 0
    ? opts.runningTimeoutRemindCapMs
    : RUNNING_TIMEOUT_REMIND_INTERVAL_CAP_MS
  // C10：TTL（24h）与 dismiss 白名单。
  const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : WATCHDOG_ALERT_TTL_MS
  const dismissedKeys = opts.dismissedKeys instanceof Set ? opts.dismissedKeys : new Set(
    (() => {
      try { return [...(opts.dismissedKeys ?? [])].filter((item) => typeof item === 'string' && item !== '') } catch { return [] }
    })(),
  )
  // 早期环2：旧 kind 的 dismissed key 归一（24h 读兼容，不重复告警）。
  const normalizedDismissedKeys = new Set([...dismissedKeys].map((key) => normalizeAlertKey(key)))
  const previousByKey = new Map()
  for (const row of Array.isArray(previous) ? previous : []) {
    if (!isObject(row)) continue
    const normalized = { ...row, kind: normalizeAlertKindValue(row.kind) }
    const key = normalizeAlertKey(textOf(row.key) || alertKeyOf(normalized))
    previousByKey.set(key, normalized)
  }
  const alerts = []
  const due = []
  const escalated = []
  const expired = []
  for (const raw of Array.isArray(current) ? current : []) {
    if (!isObject(raw)) continue
    const currentRow = { ...raw, kind: normalizeAlertKindValue(raw.kind) }
    const key = normalizeAlertKey(textOf(raw.key) || alertKeyOf(currentRow))
    // C10：被 dismiss 的 key 在 TTL 内不再回到告警列表（不重复注入/展示）。
    if (normalizedDismissedKeys.has(key)) continue
    const previousRow = previousByKey.get(key)
    const severityRank = { critical: 0, warning: 1, info: 2 }
    let severity = previousRow !== undefined && previousRow.severity === 'critical'
      ? 'critical'
      : (textOf(raw.severity) || 'warning')
    const firstAt = previousRow !== undefined ? (textOf(previousRow.firstAt) || textOf(raw.at) || iso(nowMs)) : (textOf(raw.at) || iso(nowMs))
    const lastAt = iso(nowMs)
    // L3-②（早期环5 R5-B）：rounds 封顶 `WATCHDOG_ALERT_ROUNDS_CAP`（到顶保持；⛔ 不改升级/注入判定）。
    const rounds = previousRow !== undefined
      ? Math.min(positiveInt(previousRow.rounds) + 1, WATCHDOG_ALERT_ROUNDS_CAP)
      : 1
    // C10：TTL 24h ⇒ 持续超过 TTL 的告警自动 expired（写审计事件，不再常驻告警列表）。
    const firstAtMs = toMs(firstAt)
    if (firstAtMs !== undefined && nowMs - firstAtMs > ttlMs) {
      expired.push({ key, kind: currentRow.kind, firstAt, lastAt, ttlMs, message: textOf(raw.message) })
      continue
    }
    let escalatedNow = false
    // 早期版本 Ring2 B2：`advisory:true` 的**信息性告警**
    // （如 `manager-archived` 终态票聚合摘要）——生成期已降级 info，**不再按「连续两轮」升 critical**；
    // 注入侧也只首次通知（见下方 notifyDue），避免「降级 info 后 2 轮又被升回 critical」把降噪失效。
    const advisory = raw.advisory === true || previousRow?.advisory === true
    if (previousRow !== undefined && rounds >= escalateRounds && severity !== 'critical' && previousRow.escalatedAt === undefined && advisory !== true) {
      severity = 'critical'
      escalatedNow = true
    }
    const ageMs = Number.isFinite(raw.ageMs) && raw.ageMs > 0 ? Math.floor(raw.ageMs) : 0
    // 早期环1 C：**running-timeout 注入时机 = age 提醒点通道**（1×/2×/4×…；间隔封顶 2h）；
    // 其它 kind 保持既有规则（无 notifiedAt 或已过 20min 冷却）。
    const isRunningTimeout = currentRow.kind === ALERT_KIND.RUNNING_TIMEOUT
    let notifyDue
    let notifiedAgeMs
    let nextRemindAtAgeMs
    if (isRunningTimeout) {
      const previousNotifiedAge = Number.isFinite(previousRow?.notifiedAgeMs)
        ? previousRow.notifiedAgeMs
        : (previousRow !== undefined
          ? runningTimeoutRemindedPointOf(ageMs, runningTimeoutMs, { capMs: runningTimeoutRemindCapMs })
          : undefined)
      if (previousRow === undefined || previousRow.notifiedAt === undefined || previousRow.notifiedAt === null) {
        // 首次出现 / 从未成功通知过 ⇒ 1× 提醒点注入一次。
        notifyDue = true
      } else if (previousNotifiedAge === undefined) {
        // 已注入过但账本无 notifiedAgeMs（0.6.37 旧行）⇒ 不重复注入，等下个提醒点。
        notifyDue = false
      } else {
        // 同签名同 age 不重发：提醒点严格大于上次注入 age 且当前 age 已跨过该点。
        notifyDue = ageMs >= nextRunningTimeoutRemindAgeOf(previousNotifiedAge, runningTimeoutMs, { capMs: runningTimeoutRemindCapMs })
      }
      notifiedAgeMs = notifyDue ? ageMs : previousNotifiedAge
      nextRemindAtAgeMs = nextRunningTimeoutRemindAgeOf(
        Number.isFinite(notifiedAgeMs) ? notifiedAgeMs : ageMs,
        runningTimeoutMs,
        { capMs: runningTimeoutRemindCapMs },
      )
    } else if (advisory === true) {
      // 早期版本 Ring2 B2：advisory（信息性）告警**只首次出现时通知一次**；持续存在不重复注入
      // （不套 20min 冷却 ⇒ 终态票历史残留不会每 20min 刷一条 lead 注入）。
      notifyDue = previousRow === undefined
    } else {
      notifyDue = previousRow === undefined
        || previousRow.notifiedAt === undefined
        || previousRow.notifiedAt === null
        || nowMs - (toMs(previousRow.notifiedAt) ?? 0) >= cooldownMs
    }
    const merged = {
      key,
      kind: currentRow.kind,
      severity,
      ticketId: textOf(raw.ticketId) || null,
      chainId: textOf(raw.chainId) || null,
      sessionId: textOf(raw.sessionId) || null,
      // N-4 R3：scope 维度告警只增可选 `scopeId`（旧告警行不出现该键 ⇒ 账本逐字兼容）。
      ...(textOf(raw.scopeId) === '' ? {} : { scopeId: textOf(raw.scopeId) }),
      role: textOf(raw.role) || null,
      ageMs,
      message: textOf(raw.message),
      suggestAction: textOf(raw.suggestAction) || suggestActions(raw),
      // 早期版本 C9b：数据层补 `title` **短字段**（≤24 字符/汉字、
      // 首句优先、超长截断加 …），原文 `message`/`suggestAction`/`key` 原样保留供工具/接口查询；
      // 看板渲染路径只使用本短字段（长文不进渲染，C9b 按用户要求）。
      title: shortAlertText(textOf(raw.title) || textOf(raw.message) || textOf(raw.kind) || '异常'),
      firstAt,
      lastAt,
      rounds,
      notifiedAt: notifyDue ? lastAt : (textOf(previousRow?.notifiedAt) || null),
      // 早期环1 C：running-timeout 提醒点状态（同 age 不重发；旧行缺 ⇒ 不伪造）。
      ...(isRunningTimeout ? {
        ...(Number.isFinite(notifiedAgeMs) ? { notifiedAgeMs: Math.floor(notifiedAgeMs) } : {}),
        ...(Number.isFinite(nextRemindAtAgeMs) ? { nextRemindAtAgeMs: Math.floor(nextRemindAtAgeMs) } : {}),
      } : {}),
      // 早期环5：告警注入审计字段
      // （同 key 更新时由调用方 `applyAlertInjectionAudit` 覆盖为最新注入；本轮未注入 ⇒ 保留上次；
      // 旧 state 行无字段 ⇒ null，⛔ 不伪造"已注入/未注入"结论）。
      injectedTo: textOf(previousRow?.injectedTo) || null,
      injectedMode: textOf(previousRow?.injectedMode) || null,
      injectedOk: typeof previousRow?.injectedOk === 'boolean' ? previousRow.injectedOk : null,
      injectedCode: textOf(previousRow?.injectedCode) || null,
      injectedAt: textOf(previousRow?.injectedAt) || null,
      ...(raw.childCount !== undefined ? { childCount: raw.childCount } : {}),
      ...(Array.isArray(raw.childNames) ? { childNames: raw.childNames.slice(0, 5) } : {}),
      // 早期版本 Ring2 B2：信息性告警标记随行持久（下一轮 previousRow 仍可识别 ⇒ 不升级/不重复注入）。
      ...(advisory === true ? { advisory: true } : {}),
      ...(escalatedNow ? { escalatedAt: lastAt } : (textOf(previousRow?.escalatedAt) !== '' ? { escalatedAt: textOf(previousRow.escalatedAt) } : {})),
      ...(severityRank[severity] !== undefined ? {} : {}),
    }
    alerts.push(merged)
    if (notifyDue) due.push(merged)
    if (escalatedNow) escalated.push(merged)
  }
  // 保留上一轮里本轮未再出现、但仍在冷却期内的告警（短暂抖动不重复通知；超过冷却仍未再出现 ⇒ 丢弃）。
  for (const [key, row] of previousByKey) {
    if (alerts.some((alert) => alert.key === key)) continue
    const lastAtMs = toMs(row.lastAt)
    if (lastAtMs !== undefined && nowMs - lastAtMs <= cooldownMs) {
      // 早期版本 C9b：保留行同样保证 `title` 短字段存在（旧 state 行缺 title ⇒ 按 message 首句补）。
      alerts.push({ ...row, title: textOf(row.title) || shortAlertText(textOf(row.message) || textOf(row.kind) || '异常') })
    }
  }
  // 排序：critical 先、age 大先；cap。
  alerts.sort((left, right) => {
    const rank = { critical: 0, warning: 1, info: 2 }
    const diff = (rank[left.severity] ?? 9) - (rank[right.severity] ?? 9)
    if (diff !== 0) return diff
    return (Number(right.ageMs) || 0) - (Number(left.ageMs) || 0)
  })
  return { alerts: alerts.slice(0, cap), due, escalated, expired }
}

/**
 * 早期环5：
 * 把本轮**注入审计**写回告警行（纯函数；同 key 覆盖为最新注入，未注入行原样保留）。
 *
 * @param {object[]} alerts `mergeWatchdogAlerts().alerts` 或已有数组
 * @param {Map<string, object>|object} auditByKey key ⇒ `{injectedTo,injectedMode,injectedOk,injectedCode,injectedAt}`
 * @returns {object[]} 新数组（不修改入参）
 */
export function applyAlertInjectionAudit(alerts, auditByKey) {
  const audit = auditByKey instanceof Map
    ? auditByKey
    : new Map(Object.entries(isObject(auditByKey) ? auditByKey : {}))
  const rows = Array.isArray(alerts) ? alerts : []
  return rows.map((row) => {
    if (!isObject(row)) return row
    const key = textOf(row.key) || alertKeyOf(row)
    const hit = audit.get(key)
    if (!isObject(hit)) return row
    return {
      ...row,
      injectedTo: textOf(hit.injectedTo) || null,
      injectedMode: textOf(hit.injectedMode) || null,
      injectedOk: hit.injectedOk === true,
      injectedCode: textOf(hit.injectedCode) || null,
      injectedAt: textOf(hit.injectedAt) || null,
    }
  })
}

/**
 *  **`lead-inactive` 唤醒独立 predicate**（⛔ 不改 alert 产出/严重度/
 * 文案，也不改 `idle-activation.js#leadLivenessDecisionOf` 的 `pendingWork` 口径）：
 *
 *   wakeWorthy = needsYou>0 ∪ reviewPending>0 ∪ openEscalations>0
 *
 * - `needsYou`：`selfcheck-quiet.js#selfCheckActivityOf`（任务口径；与 lead liveness/自检同一来源，
 * 已排除 review-pending 的“内部等待”）；
 * - `reviewPending`：**直接计数**未终态且 `review.state='pending'` 的票（`status-normalize.js#isReviewPending`
 * 单一谓词）——不靠 `openEscalations` 间接覆盖（W1 §2 修正：review 无响应未必已生成升级行）；
 * - `openEscalations`：`state.escalations` 未 cleared 且未 ack 的行（与 liveness 判定同口径）。
 *
 * fail-closed：state 不可用 / 任一来源抛错 ⇒ `ok:false`（调用方**不唤醒**，trace 记原因）。
 * 纯函数、零 IO、永不抛。
 *
 * @param {object} state storage.readState() 视图或原始 state
 * @returns {{ok:boolean, wakeWorthy:boolean, code?:string, counts?:{needsYou:number,reviewPending:number,openEscalations:number}}}
 */
export function leadInactiveWakePredicateOf(state) {
  if (!isObject(state)) return { ok: false, wakeWorthy: false, code: 'state-unavailable' }
  try {
    const needsYou = selfCheckActivityOf(state).counts.needsYou
    let reviewPending = 0
    const tickets = isObject(state.tickets) ? state.tickets : {}
    for (const ticket of Object.values(tickets)) {
      if (!isObject(ticket)) continue
      if (isTerminalEquivalentTicket(ticket)) continue
      if (isReviewPending(ticket)) reviewPending += 1
    }
    let openEscalations = 0
    for (const row of Array.isArray(state.escalations) ? state.escalations : []) {
      if (isObject(row) && textOf(row.state) !== 'cleared' && textOf(row.ackedAt) === '') openEscalations += 1
    }
    return {
      ok: true,
      wakeWorthy: needsYou > 0 || reviewPending > 0 || openEscalations > 0,
      counts: { needsYou, reviewPending, openEscalations },
    }
  } catch (error) {
    return { ok: false, wakeWorthy: false, code: 'predicate-failed', message: String(error).slice(0, 200) }
  }
}

// ---------------------------------------------------------------------------
// 早期版本-F11 环2：
// **告警注入侧降噪**（纯函数段；零 IO、永不抛）——
//  ① 终态票 timeout 告警**立即清**（不等 TTL/冷却）：票级告警目标票已终态等价（复用
//     `status-normalize.js#isTerminalEquivalentTicket` 单一口径，⛔ 另写终态判定）⇒ 从账本移除并审计；
//  ② manager-archived info+advisory 聚合摘要**不注入**（复用 needs-attention 噪声判定单点；账本保留）；
//  ③ 只对 actionable（白名单）注入：非 actionable（info/advisory）不注入；**未知 kind 默认按旧行为注入 + trace**
//     （fail-loud，⛔ 不吞）。
// ---------------------------------------------------------------------------

/**
 * actionable 告警 kind 白名单（`state.watchdog.alerts` 的可能生产者逐条列全；来源：
 * `watchdog.js#scanAlerts` 的 ALERT_KIND + 历史读兼容 kind + `watchdog-runner` 追加探测
 * （lead-* / idle-nudge-unavailable / notify-fallback-failed）+ `agents-cleanup.js#detectArchivedManagerRefs`
 * + `subagent-detection.js#SPAWN_ALERT_KINDS` + `turn-errors.js#buildTurnErrorWatchdogAlert` +
 * `failure-report.js` 降级告警 + 暂停审核告警（`index.js#auditAlert`）。
 * ⛔ 未列入的 kind 不等于不注入（未知 kind 走 fail-loud 注入，见判定函数）。
 */
export const ACTIONABLE_ALERT_KINDS = Object.freeze([
  // 扫描侧（watchdog.js#scanAlerts）
  'running-timeout',
  'needs-you-timeout',
  'needs-you-failed',
  'needs-you-interrupted',
  'needs-you-memory-blocked',
  'needs-you-worker-lost',
  'needs-you-unknown',
  'chain-paused-timeout',
  'pause-freeze-timeout',
  // 旧 kind（读兼容；merge 时归一，但账本历史行/纯函数直入仍需识别）
  'failed-unhandled',
  'interrupted-unhandled',
  'memory-blocked',
  'worker-session-lost',
  // 追加探测侧
  'manager-archived',
  'manager-spawned-subagent',
  'worker-spawned-subagent',
  'manager-turn-error',
  'pause-audit-timeout',
  'pause-audit-unavailable',
  'lead-inactive',
  'lead-unresolvable',
  'idle-nudge-unavailable',
  'notify-fallback-failed',
  'failure-report-degraded',
  // 早期版本 / F9-D R2：settle 无报告告警（D1 已由 guard 首发；
  // 起扫描器每轮重探同一 key ⇒ 本 kind 正式纳入注入白名单，避免未知 kind fail-loud 分支噪音）。
  'worker-no-report',
  // 早期版本 R1-A：长命令托管登记超时未执行（告警行 kind；
  // 复用既有告警账本/dismiss/TTL/注入通道；key=`longrun:<id>`）。
  'longrun-pending',
  // W5 ③：文件写锁冲突（告警行 kind；acquire 冲突时由 `write-lock.js#recordWriteLockConflictAlert` 落行；
  // 复用既有告警账本/dismiss/TTL/注入通道；key=`write-lock:<pathKey>`）。
  'write-lock-conflict',
])

/**
 * 可被「目标票终态」**立即清理**的时间性/等待性告警 kind（R2-①；失败族不在此列 ⇒ ⛔ 不清，仍须人工处置）。
 */
export const TERMINAL_PURGEABLE_ALERT_KINDS = Object.freeze([
  'running-timeout',
  'needs-you-timeout',
  'pause-freeze-timeout',
])

/**
 * 单条告警的 actionable 判定（纯函数、永不抛）。
 *
 * 判定顺序（写死）：
 * ```
 * 非法行 ⇒ 不可注入（invalid）
 * needs-attention 噪声判定命中（manager-archived info+advisory 聚合摘要）⇒ 不注入
 * advisory === true ⇒ 不注入（信息性告警）
 * kind ∈ ACTIONABLE_ALERT_KINDS ⇒ 注入
 * severity === 'info' ⇒ 不注入（非 actionable；⛔ 不为 info 刷 lead）
 * 其它（未知 kind / 未知来源，warning|critical）⇒ **按旧行为注入**（fail-loud，调用方 trace）
 * ```
 * @param {object} alert 告警行
 * @param {object} [state] state 文档（噪声判定需要票状态；缺省 {} ⇒ 保守保留）
 * @returns {{actionable:boolean, reason:string, unknownKind:boolean}}
 */
export function actionableAlertDecisionOf(alert, state = {}) {
  const row = isObject(alert) ? alert : undefined
  if (row === undefined) return { actionable: false, reason: 'invalid', unknownKind: false }
  // ② manager-archived info+advisory 聚合摘要：复用 needs-attention 单一噪声判定（⛔ 第三套判据）。
  try {
    if (isNoiseArchivedManagerInfoAlertOf(state, row) === true) {
      return { actionable: false, reason: 'manager-archived-info-summary', unknownKind: false }
    }
  } catch { /* fail-soft：判定异常 ⇒ 继续白名单判定（不吞真告警） */ }
  if (row.advisory === true) return { actionable: false, reason: 'advisory', unknownKind: false }
  const kind = normalizeAlertKindValue(textOf(row.kind))
  if (ACTIONABLE_ALERT_KINDS.includes(kind)) return { actionable: true, reason: 'whitelisted', unknownKind: false }
  if (textOf(row.severity).toLowerCase() === 'info') return { actionable: false, reason: 'info-severity', unknownKind: false }
  // ③ 未知 kind：默认按旧行为注入（fail-loud；调用方 trace 明示，⛔ 不吞）。
  return { actionable: true, reason: 'unknown-kind-injected', unknownKind: true }
}

/** 是否 actionable 告警（`actionableAlertDecisionOf().actionable` 薄封装；导出供单测/消费方）。 */
export function isActionableAlertOf(alert, state = {}) {
  return actionableAlertDecisionOf(alert, state).actionable === true
}

/**
 * ① 终态票告警**立即清**（纯函数；不修改入参）：
 * 票级告警（带 `ticketId`）目标票在本区**已终态等价**（`isTerminalEquivalentTicket` 单一口径）⇒ 从
 * `alerts`/`due` 移除并作为 `expired` 返回（调用方写 `watchdog/expired reason=target-terminal` 审计）。
 * 失效保护：票缺失/不可判定/非对象 ⇒ 保留（⛔ 不误删非终态/未知告警）。
 *
 * 仅清理**时间性/等待性**告警 kind（`TERMINAL_PURGEABLE_ALERT_KINDS`）：失败族（needs-you-failed /
 * interrupted / memory-blocked / worker-lost 等）即便票已终态等价（failed 亦属终态等价），**仍须人工处置 /
 * 可追溯 ⇒ ⛔ 不清**（否则 critical 真异常告警被即时抹掉，违背「⛔ 不误删」）。
 * @param {{alerts?:object[], due?:object[]}} merged `mergeWatchdogAlerts()` 结果（或其等价形状）
 * @param {object} state state 文档（读 `tickets`）
 * @returns {{alerts:object[], due:object[], expired:Array<object>}}
 */
export function purgeTerminalTicketAlertsOf(merged, state) {
  const input = isObject(merged) ? merged : {}
  const alerts = Array.isArray(input.alerts) ? input.alerts : []
  const due = Array.isArray(input.due) ? input.due : []
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const removedKeys = new Set()
  const expired = []
  const kept = []
  for (const row of alerts) {
    if (!isObject(row)) { kept.push(row); continue }
    const kind = normalizeAlertKindValue(textOf(row.kind))
    if (!TERMINAL_PURGEABLE_ALERT_KINDS.includes(kind)) { kept.push(row); continue }
    const ticketId = textOf(row.ticketId)
    if (ticketId === '') { kept.push(row); continue }
    const ticket = tickets[ticketId]
    if (!isObject(ticket)) { kept.push(row); continue }
    let terminal = false
    try { terminal = isTerminalEquivalentTicket(ticket) === true } catch { terminal = false }
    if (terminal !== true) { kept.push(row); continue }
    const key = textOf(row.key) || alertKeyOf(row)
    removedKeys.add(key)
    expired.push({
      key,
      alertKind: textOf(row.kind) || 'unknown',
      ticketId,
      firstAt: textOf(row.firstAt) || null,
      lastAt: textOf(row.lastAt) || null,
    })
  }
  const keptDue = due.filter((row) => !removedKeys.has(textOf(row?.key) || (isObject(row) ? alertKeyOf(row) : '')))
  return { alerts: kept, due: keptDue, expired }
}

/** 从 state 归一化已有 watchdog 账本（C10：含 dismissed 记录）。 */
export function watchdogStateOf(state) {
  const raw = isObject(state?.watchdog) ? state.watchdog : {}
  return {
    lastScanAt: textOf(raw.lastScanAt) || null,
    alerts: Array.isArray(raw.alerts) ? raw.alerts.filter(isObject).slice(0, WATCHDOG_ALERTS_CAP) : [],
    dismissed: Array.isArray(raw.dismissed) ? raw.dismissed.filter(isObject).slice(0, WATCHDOG_DISMISSED_CAP) : [],
  }
}

/**
 * R1 可观测（wake 失败 message 可见）：错误/消息文本单行化 + ≤200。
 * 只用于返回值与 trace；⛔ 不含注入正文、⛔ 不进事件/账本/state schema。
 * @param {unknown} value
 * @returns {string}
 */
export function notificationMessageOf(value) {
  const raw = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
  return raw.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200)
}

/**
 * R1 可观测：单次直投结果归一（`injectToSessionOnce` 唯一返回形状）。
 * `message/mode/capability` 原样透传（message 单行 ≤200）；其余字段/语义与旧实现逐字一致。
 * @param {unknown} result 上游注入结果
 * @param {string} sessionId 目标会话（上游缺 targetSessionId 时回填）
 * @returns {{ok:boolean, mode:string|null, code:string|null, delivered:boolean, targetSessionId:string,
 *   message?:string, capability?:string}}
 */
export function notificationAttemptOf(result, sessionId) {
  const r = isObject(result) ? result : {}
  const message = notificationMessageOf(r.message)
  const capability = textOf(r.capability)
  return {
    ok: r.ok === true,
    mode: textOf(r.mode) || null,
    code: textOf(r.code) || null,
    delivered: r.ok === true && r.delivered !== false,
    targetSessionId: textOf(r.targetSessionId) || sessionId,
    ...(message !== '' ? { message } : {}),
    ...(capability !== '' ? { capability } : {}),
  }
}

/**
 * R1 可观测：wake 尝试审计字段（`injectNoticeToSession` 返回体单一来源）。
 * 既有键 `wakeAttempted/wakeOk/wakeCode` 语义不变；`message/mode/capability` 只进返回值/trace
 * （⛔ 不进事件/账本 schema）。
 * @param {unknown} attempt `injectToSessionOnce` 的 wake 尝试结果
 * @returns {{wakeAttempted:true, wakeOk:boolean, wakeCode:string|null,
 *   message?:string, mode?:string, capability?:string}}
 */
export function wakeAttemptOf(attempt) {
  const a = isObject(attempt) ? attempt : {}
  const message = notificationMessageOf(a.message)
  const mode = textOf(a.mode)
  const capability = textOf(a.capability)
  return {
    wakeAttempted: true,
    wakeOk: a.ok === true,
    wakeCode: a.ok === true ? null : (textOf(a.code) || 'wake-failed'),
    ...(message !== '' ? { message } : {}),
    ...(mode !== '' ? { mode } : {}),
    ...(capability !== '' ? { capability } : {}),
  }
}

/**
 * 创建多工作区 watchdog 巡检器（注入 IO；永不抛）。
 *
 * @param {object} deps
 * @param {(workspace:string)=>Promise<object>} deps.readState
 * @param {(workspace:string, mutate:(state:object)=>any)=>Promise<any>} deps.withState
 * @param {(workspace:string, event:object)=>Promise<void>} [deps.appendEvent]
 * @param {(workspace:string)=>Promise<object>} [deps.loadSettings] 返回 `{ok,settings}`（board.loadSettings 绑定）
 * @param {{list:()=>Promise<{workspaces:string[]}>}} deps.knownWorkspaces createKnownWorkspaceLister 实例
 * @param {(input:{workspace:string,state:object,settings:object,nowMs:number,thresholds:object})=>Promise<object[]>} [deps.extraAlertsOf]
 * 额外告警探测器（⑯ 自起子代理 / ⑱ 回合异常等）；返回 ⑬ 告警形状数组。
 * @param {(ticket:object)=>({state:'alive'|'lost'|'unknown', lastActivityMs?:number})} [deps.probeManager]
 * 早期版本 Ring2 B1：manager 票的总管会话存活/活动探测（缺省 ⇒ unknown ⇒ 保持 O3 旧行为）。
 * @param {(input:{workspace:string,state:object,settings:object})=>Promise<object>} [deps.workspaceHook]
 * 每工作区扫描后的钩子（⑭ 升级引擎 tick 等）；结果忽略。
 * @param {(workspace:string)=>Promise<number>} [deps.selfCheckExtraOf] 额外自检计数（⑭ 升级未处置数）
 * @param {(input:{workspace:string,sessionId:string,text:string})=>Promise<object>} [deps.injectLead]
 * @param {(workspace:string,state:object)=>Promise<{ok?:boolean,sessionId?:string,source?:string,code?:string}>} [deps.resolveLead]
 * 早期版本：**校验型** lead 解析（state.leadSession 主源+回退链+root 校验）；缺省=state 候选壳（无校验）。
 * @param {(input:object)=>Promise<object>} [deps.resolveNotifyTarget] 早期版本 R6-K：单一通知漏斗目标解析
 *   （生产=`createNotificationFunnel().resolveTarget`；attribution 选择权威 + trace）。仅归属命中
 *   （legacy!==true）算因果目标；未接 `injectToSession` 时本通道不启用。
 * @param {(input:object)=>Promise<object>} [deps.injectToSession] 早期版本 R6-K：直投**已解析目标会话**的
 * 注入原语（生产=通知漏斗注入适配器：live-first → 冷回退；
 * R1 可观测起返回 `{ok,mode,code,delivered,targetSessionId,message?,capability?}`）。
 * @param {()=>Iterable<string>} [deps.archivedSessionIds] 早期版本 R6-K：optional；registry 已归档会话集合
 *   （与 state 派生集合合并后用于因果/活动 lead 可达性过滤；⛔ 不唤醒/不恢复已归档会话）。
 * @param {(line:string)=>void} [deps.trace]
 * @param {(workspace:string,line:string)=>void} [deps.traceAt]
 * @param {()=>number} [deps.now]
 * @param {number} [deps.scanIntervalMs] 固定扫描间隔（测试）；缺省按 settings 全局最小正数
 * @param {number} [deps.selfCheckIntervalMs] 固定自检间隔（测试）
 * @param {(workspace:string, state:object)=>number} [deps.countRunningWorkers] T-20261204-580（G2）：
 *   **真实派发视图**的在跑 worker 数（生产=`workers.listWorkers()` 过滤本工作区；缺省 ⇒ 不提供 ⇒
 *   剩余项派生不据此判 no-slot，fail-open）。
 * @param {(workspace:string)=>Promise<{maxConcurrentWorkers?:number}>} [deps.runtimeConfig] T-20261204-580（G2）：
 *   槽位容积上限（生产=`{maxConcurrentWorkers: 平台 maxActiveSubagents}`，与 scope 收口门同源；缺省 ⇒ 同上 fail-open）。
 * @returns {object} `{scanOnce, selfCheckOnce, start, stop, status, listWorkspaces, pushAlert, snapshotOf}`
 */
export function createWatchdogRunner(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  // 早期版本 D5：工作区级日志直达该工作区 `_tmp/plugin-apply.log`（不串到“最近解析工作区”）。
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : undefined
  const traceWs = (workspace, line) => {
    try {
      if (traceAtFn !== undefined) { traceAtFn(workspace, line); return }
    } catch { /* fall through to global trace */ }
    traceFn(line)
  }
  const clock = typeof d.now === 'function' ? d.now : () => Date.now()
  /**
   * T-20261204-580（打回修 G2）：**slotFree 真实派发视图**读数（与 scope 收口门
   * `scope-closure.js` 的 `countRunningWorkers`/`runtimeConfig` 同源；生产接线在 apply-wire-5）。
   * 未接线/读数非有限值 ⇒ 不提供 ⇒ 剩余项派生**不据此判 no-slot**（fail-open，⛔ 0/1 常量冒充）。
   */
  const slotReadingsOf = async (workspace, stateDoc) => {
    const readings = {}
    if (typeof d.countRunningWorkers === 'function') {
      try {
        const running = d.countRunningWorkers(workspace, stateDoc)
        if (Number.isFinite(running)) readings.runningWorkers = running
      } catch { /* fail-soft：读数不可得 ⇒ 不提供 */ }
    }
    if (typeof d.runtimeConfig === 'function') {
      try {
        const runtime = await d.runtimeConfig(workspace)
        const limit = isObject(runtime) ? runtime.maxConcurrentWorkers : undefined
        if (Number.isFinite(limit)) readings.maxConcurrentWorkers = limit
      } catch { /* fail-soft：读数不可得 ⇒ 不提供 */ }
    }
    return readings
  }
  /**
   * 早期版本：lead 解析依赖（生产由 index.js 注入校验型 resolver；
   * 缺省=state 候选壳（无会话校验，仅兼容旧单测；⛔ 不回退到「链 originSessionId」）。
   */
  // R1（T-20261205-676）：⛔ 不再有 state 候选壳兜底；未接线 ⇒ fail-closed（lead-session-missing）。
  const resolveLeadFn = typeof d.resolveLead === 'function'
    ? d.resolveLead
    : async () => ({ ok: false, sessionId: '', code: LEAD_SESSION_MISSING_CODE })
  /**
   * 早期版本 R3：lead 最后活动读数（index.js 注入
   * `bestActivityMsOf`：进程内 live 活动表 → projcache mtime 兜底；缺省 ⇒ 只用 `state.leadSession.at`）。
   */
  const activityOfFn = typeof d.activityOf === 'function' ? d.activityOf : undefined
  /**
   *  lead 面通知改**唤醒**的 live 前置：
   * 生产接线 `index.js` 注入 `isLiveSession`（`liveAgentOf(sessionId) !== undefined`）与 `wakeGate`
   * （复用 `index.js#resolveSecretaryWakeGate`：暂停/静默/fail-closed）。缺任一 ⇒ 不唤醒（旧行为逐字不变）。
   * ⛔ 不在本文件复制门语义 / 不新造唤醒通道。
   */
  const isLiveSessionFn = typeof d.isLiveSession === 'function' ? d.isLiveSession : undefined
  const wakeGateFn = typeof d.wakeGate === 'function' ? d.wakeGate : undefined
  /** 早期版本 R3：scope 源文档只读预读（index.js 注入 `readScopeSourcesOf`；缺省 ⇒ {} 保守派生）。 */
  const readScopeSourcesFn = typeof d.readScopeSources === 'function' ? d.readScopeSources : undefined
  /**
   * 早期环4：暂停审核超时扫描
   * （index.js 注入 `pauseResumeHooks.sweepPauseAudits`）。复用既有巡检周期驱动，⛔ 不新起 timer；
   * 超时口径=不暂停+告警（sweep 内部落 watchdog 账本/事件）。缺省 ⇒ 不扫（旧单测行为不变）。
   */
  const pauseAuditSweepFn = typeof d.pauseAuditSweep === 'function' ? d.pauseAuditSweep : undefined
  /**
   * 早期版本-F13 环1：内存采样依赖 ——
   * 生产缺省=`process.memoryUsage()` + `node:v8 getHeapStatistics().heap_size_limit`；测试可注入假采样。
   * `scanOnce` 每轮只在工作区循环前调用一次（进程级口径；⛔ 每工作区重复采样/⛔ 新 timer）。
   */
  const memoryUsageFn = typeof d.memoryUsage === 'function' ? d.memoryUsage : () => process.memoryUsage()
  const heapLimitBytesFn = typeof d.heapLimitBytes === 'function' ? d.heapLimitBytes : defaultHeapLimitBytesOf
  /**
   * 早期 R2：内存水位阈值读取（比例 + 本机临时覆盖）。
   * 单一来源=`memory-watch.js#memoryThresholdsOf`（纯函数）；本 helper 只把每区已读 settings 的
   * 2 个比例键 + 3 个覆盖扁平键组装成 options（`0`=未设；空串=不过期）——无新增 IO/state/timer。
   */
  const memoryThresholdOptionsOf = (settings, nowMs) => {
    const s = isObject(settings) ? settings : {}
    const options = { nowMs }
    if (typeof s.memoryWarnRatio === 'number') options.warnRatio = s.memoryWarnRatio
    if (typeof s.memoryCriticalRatio === 'number') options.criticalRatio = s.memoryCriticalRatio
    const override = {}
    if (Number.isSafeInteger(s.memoryWarnBytesOverride) && s.memoryWarnBytesOverride > 0) override.warnBytes = s.memoryWarnBytesOverride
    if (Number.isSafeInteger(s.memoryCriticalBytesOverride) && s.memoryCriticalBytesOverride > 0) override.criticalBytes = s.memoryCriticalBytesOverride
    const expiresAt = textOf(s.memoryOverrideExpiresAt)
    if (expiresAt !== '') override.expiresAt = expiresAt
    if (Object.keys(override).length > 0) options.override = override
    return options
  }
  /** 每区/目标链阈值（纯函数；缺值 ⇒ 默认比例口径；无堆上限 ⇒ 绝对回退）。 */
  const memoryThresholdsOfDoc = (settings, sample, nowMs) => memoryThresholdsOf(sample, memoryThresholdOptionsOf(settings, nowMs))
  /** 同签名去重/状态机进程内记忆（闭包 Map；⛔ state 顶层键/嵌套字段/事件外持久化）。key=workspace。 */
  const memoryAlertStates = new Map()
  /**
   * 早期版本-F13 环R3：**全局（跨工作区）**内存水位排队提醒的去重状态
   * （单槽位；仅进程内，⛔ state/持久化）。签名口径 = `memorySignatureOf(目标工作区, sample, level)`
   * （`目标工作区|level|5%档位`；报告写死为 R1 签名的全局化兼容口径）。
   */
  let memoryChainAlertState

  /**
   *  **内存告警唯一投递目标**（只读、fail-soft）：
   * 预读每区 lead 最后活动（`leadSignalOf` 单一来源：校验型 resolver + `activityOf`），无读数 ⇒ 退
   * `state.leadSession.at`；交纯函数 `selectMemoryDeliveryTargetOf` 选「最新 lead 所在区」。
   * 只在本轮高水位且**无目标链**（R1 兼容回落路径）时调用；无候选 ⇒ `ok:false`（调用方按首区兜底，⛔ 伪造）。
   */
  async function memoryDeliveryTargetOf(docs) {
    const rows = []
    for (const doc of docs) {
      if (!isObject(doc)) continue
      const workspace = textOf(doc.workspace)
      if (workspace === '') continue
      let activityMs
      try {
        const signal = await leadSignalOf(workspace, doc.stateDoc)
        activityMs = signal.lastActivityMs
      } catch { activityMs = undefined }
      rows.push({ workspace, activityMs: Number.isFinite(activityMs) ? activityMs : undefined })
    }
    return selectMemoryDeliveryTargetOf(rows)
  }

  /** 解析 lead 会话 + 最后活动（fail-soft；永不抛；不猜目标）。 */
  async function leadSignalOf(workspace, stateDoc) {
    let resolution = { ok: false, sessionId: '', code: LEAD_SESSION_MISSING_CODE }
    try {
      const resolved = await resolveLeadFn(workspace, stateDoc)
      if (isObject(resolved)) resolution = resolved
    } catch { /* fail-soft：保持 missing（不猜目标） */ }
    const sessionId = textOf(resolution.sessionId)
    let lastActivityMs
    if (sessionId !== '' && typeof activityOfFn === 'function') {
      try {
        const value = await activityOfFn({ workspace, sessionId, state: stateDoc })
        if (typeof value === 'number' && Number.isFinite(value)) lastActivityMs = value
      } catch { /* fail-soft：无读数 ⇒ 回落 leadSession.at */ }
    }
    return { resolution, sessionId, lastActivityMs }
  }

  /**
   * 早期版本 R3：scope 活动门**之后**的空闲激活（D2 v2）+ lead liveness（D2b-1）。
   *
   * 由调用方在 scope 活动门后调用（S 环：无活跃 scope ⇒ 调用方直接跳过，不进入本函数）：
   *  - **无进行中任务**（`noRunningTasksOf().noRunningTasks === true`；排队/暂停/待收口也算空闲）⇒ 真跑空闲激活：
   *    ① scope 未收口 → 便宜判定；有未收口项才预读 scope 源文档复算；
   *    ② 决策命中（有未收口 scope + 无进行中任务 + lead 超阈值 + 距上次提醒 ≥ 阈值）⇒
   * 注入 lead「继续：scope 未收口，请推进」（**每 ≥ 阈值分钟重复**）+ 写 `state.idleActivation`
   *       + `idle/nudge` / `idle/nudge-unavailable` 事件（投递=活动 lead → 单一通知漏斗 → 既有 injectLead 兜底）；
   * 失败只写事件 + `injectedOk:false`（Q1=A：⛔ 不产看板告警行）；
   *    ③ D4 liveness 只读告警候选（lead 不可解析 / 超阈值无活动 + 待处置）⇒ 落账 + 事件；
   *  - 有进行中任务 ⇒ 只返回 D4 告警候选（由既有告警管线统一 merge/注入；⛔ 不在此处 nudge）。
   *
   * @param {{workspace:string, stateDoc:object, settings:object, nowMs:number, holdActive:boolean}} input
   * @returns {Promise<{leadSignal:object, nudge:object|null, alerts:object[], decision:object|null, gated:boolean}>}
   */
  async function idleLivenessPass(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const stateDoc = isObject(i.stateDoc) ? i.stateDoc : {}
    const settings = isObject(i.settings) ? i.settings : {}
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : clock()
    const at = iso(nowMs)
    const leadSignal = await leadSignalOf(workspace, stateDoc)
    const activity = selfCheckActivityOf(stateDoc)
    // 早期版本 S 环：空闲提醒条件＝无**进行中**任务（排队/暂停/待收口仍算空闲）；任务计数仅用于 liveness 读数。
    const runningOnly = noRunningTasksOf(stateDoc)
    const out = { leadSignal, nudge: null, alerts: [], decision: null, gated: runningOnly.noRunningTasks === true }
    // R4-③：wake+普通注入双失败的升级告警候选（在 pre-gate 落账**之后**入 `out.alerts`：
    // 由主巡检 merge/due 单一通道写账本+事件（20min 冷却去重），⛔ 不经 pre-gate 通道重复写事件）。
    let deliveryFailureAlert = null
    // 有进行中任务：D1 不适用（定义域=无进行中任务）；只做 D4 只读告警候选（交既有管线）。
    if (out.gated !== true) {
      const liveness = leadLivenessDecisionOf({
        state: stateDoc,
        nowMs,
        settings,
        leadResolution: leadSignal.resolution,
        liveLeadActivityMs: leadSignal.lastActivityMs,
        counts: { running: activity.running, queued: activity.queued },
        openScopeCount: 0,
      })
      if (isObject(liveness.alert)) out.alerts.push(liveness.alert)
      return out
    }
    // ① scope 未收口：先便宜判定（不读源文档）；有未收口项才预读源文档复算（省每轮空转读盘）。
    let sources
    try {
      const cheap = openScopeSummaryOf(stateDoc, { nowMs })
      if (cheap.openItemCount > 0 && typeof readScopeSourcesFn === 'function') {
        try { sources = await readScopeSourcesFn(workspace, stateDoc) } catch { sources = undefined }
      }
    } catch { /* fail-soft：按无源文档派生（保守计入未收口项） */ }
    const decision = idleActivationDecisionOf({
      state: stateDoc,
      nowMs,
      settings,
      liveLeadActivityMs: leadSignal.lastActivityMs,
      sources,
      holdActive: i.holdActive === true,
      workspace,
      // 早期版本-F11 环1：同轮/邻轮不重复催 —— 本窗口内 watchdog 已通过
      // scope 督促注入过一行 ⇒ 空闲激活不再重复提醒（20min 窗口；无督促记录时既有语义零变化）。
      // 早期版本-F11 环2：lead 停滞督促同属「watchdog 已催」⇒ 一并去重（一轮最多一条 lead 注入）。
      scopeNudgeRecent: isScopeNudgeRecentOf(stateDoc, nowMs) || isLeadStallRecentOf(stateDoc, nowMs),
    })
    out.decision = decision
    if (decision.trigger) {
      const summary = isObject(decision.openScopeSummary) ? decision.openScopeSummary : {}
      const scopeIds = Array.isArray(summary.scopeIds) ? summary.scopeIds : []
      const text = buildIdleNudgeText({
        workspace,
        scopeIds,
        openItemCount: summary.openItemCount,
      })
      // 0.6.75 新加批 A（T-20261129-327）：**恢复真实投递**（判定/去重/抑制语义逐字不变）。
      // 投递阶梯：活动 lead（既有单点）⇒ 既有单一通知漏斗（带 wake，失败单次降级普通注入）
      // ⇒ 既有校验型 `injectLead` 兜底；都失败 ⇒ `idle/nudge-unavailable` + `injectedOk:false`
      // （⛔ 伪造成功；Q1=A：失败不产看板告警行）。
      const context = { surface: 'idle-activation', eventKind: 'idle/nudge', scopeIds: scopeIds.slice(0, 20) }
      const attempts = []
      // ① 目标锁 root（0.6.75 wake 修复）：活动 lead 仅当被校验型 resolver **证明为 root** 才作目标；
      //    否则一律回落 root lead（⛔ 非 root active 不作目标、⛔ 不把 nudge 降级注入到非 root 会话；⛔ 猜目标）。
      const rootLeadId = textOf(leadSignal.sessionId)
      const validRootIds = []
      const listedValidIds = isObject(leadSignal.resolution) && Array.isArray(leadSignal.resolution.validSessionIds)
        ? leadSignal.resolution.validSessionIds
        : []
      for (const id of listedValidIds) {
        const validId = textOf(id)
        if (validId !== '' && !validRootIds.includes(validId)) validRootIds.push(validId)
      }
      if (rootLeadId !== '' && !validRootIds.includes(rootLeadId)) validRootIds.push(rootLeadId)
      let activeSessionId = ''
      try {
        const active = await activeLeadTargetOf(workspace, stateDoc)
        if (isObject(active) && active.ok === true) activeSessionId = textOf(active.sessionId)
      } catch { activeSessionId = '' }
      const targetSessionId = activeSessionId !== '' && validRootIds.includes(activeSessionId)
        ? activeSessionId
        : rootLeadId
      let injection = {
        ok: false,
        sessionId: targetSessionId || textOf(leadSignal.sessionId) || null,
        mode: null,
        code: targetSessionId === '' ? LEAD_SESSION_MISSING_CODE : 'inject-failed',
        attempts,
      }
      // ② 既有单一通知漏斗直投（wake 口径：逐次 live+门通过才真唤醒；wake 失败 ⇒ 既有实现单次降级普通注入）。
      //    仅已验证 root 目标进入漏斗（非 root active 已在解析阶段排除，⛔ 失败后再改投 = 双投/刷屏）。
      if (targetSessionId !== '') {
        let attempt
        try {
          attempt = await injectNoticeToSession({
            workspace,
            sessionId: targetSessionId,
            text,
            point: 'IDLE',
            key: 'idle-nudge',
            context,
            wakeEligible: true,
            wakeFallback: true,
          })
        } catch (error) {
          attempt = { ok: false, code: 'inject-threw', targetSessionId, mode: null, message: String(error).slice(0, 200) }
        }
        attempts.push({ via: 'funnel', ok: attempt.ok === true, code: textOf(attempt.code) || null })
        injection = {
          ok: attempt.ok === true,
          sessionId: textOf(attempt.targetSessionId) || targetSessionId,
          mode: textOf(attempt.mode) || null,
          code: textOf(attempt.code) || (attempt.ok === true ? 'injected' : 'inject-failed'),
          attempts,
          ...(attempt.wakeAttempted === true ? { wakeAttempted: true, wakeOk: attempt.wakeOk === true, wakeCode: textOf(attempt.wakeCode) || null } : {}),
          ...(attempt.wakeFallbackUsed === true ? { wakeFallbackUsed: true } : {}),
          // R4-③：失败 message 只进 out.nudge/告警行文案（⛔ 不进事件/state 键）。
          ...(textOf(attempt.message) !== '' ? { message: textOf(attempt.message) } : {}),
        }
      }
      // ③ 漏斗未成功 ⇒ 既有 `injectLead`（单一漏斗 legacy 适配器，可见留痕）；root-first（⛔ 非 root active 作兜底目标）。
      if (injection.ok !== true && typeof d.injectLead === 'function') {
        const fallbackSessionId = rootLeadId || targetSessionId
        let result
        try {
          result = await d.injectLead({ workspace, sessionId: fallbackSessionId, text, context })
        } catch (error) {
          traceWs(workspace, `idle nudge inject failed workspace=${workspace}: ${String(error)}`)
          result = { ok: false, code: 'inject-threw' }
        }
        const ok = isObject(result) && result.ok === true
        const auditTarget = isObject(result) && isObject(result.audit) ? textOf(result.audit.targetSessionId) : ''
        attempts.push({ via: 'legacy-inject-lead', ok, code: isObject(result) ? (textOf(result.code) || null) : null })
        injection = {
          ok,
          sessionId: auditTarget || fallbackSessionId || null,
          mode: isObject(result) ? (textOf(result.mode) || null) : null,
          code: (isObject(result) ? textOf(result.code) : '') || (ok ? 'injected' : 'inject-failed'),
          attempts,
          ...(isObject(result) && isObject(result.audit) ? { audit: result.audit } : {}),
          // R4-③：legacy 覆盖时仍保留漏斗失败 message/wake 审计（升级文案用；⛔ 不进事件/state 键）。
          ...(textOf(injection.message) !== '' ? { message: textOf(injection.message) } : {}),
          ...(injection.wakeAttempted === true ? { wakeAttempted: true, wakeOk: injection.wakeOk === true, wakeCode: textOf(injection.wakeCode) || null } : {}),
        }
      }
      // ④ 落账 state.idleActivation（既有形状；同窗口幂等；失败 fail-soft 不阻断巡检）。
      try {
        await d.withState(workspace, (live) => {
          live.idleActivation = buildIdleActivationRecord({
            decision,
            nowMs,
            injectedTo: injection.sessionId,
            injectedMode: injection.mode,
            injectedOk: injection.ok,
            injectedCode: injection.code,
          })
          return true
        })
      } catch (error) {
        traceWs(workspace, `idle nudge record failed workspace=${workspace}: ${String(error)}`)
      }
      // ⑤ 事件（复用既有 kind：成功 `idle/nudge` / 失败 `idle/nudge-unavailable`；`attempts` 只进 out.nudge/trace）。
      try {
        if (typeof d.appendEvent === 'function') {
          await d.appendEvent(workspace, {
            kind: injection.ok ? 'idle/nudge' : 'idle/nudge-unavailable',
            workspace,
            scopeIds: scopeIds.slice(0, 20),
            openItemCount: Number.isFinite(summary.openItemCount) ? summary.openItemCount : 0,
            windowKey: textOf(decision.windowKey),
            reason: textOf(decision.reason),
            leadSessionId: leadSignal.sessionId || null,
            injectedTo: injection.sessionId,
            injectedMode: injection.mode,
            injectedOk: injection.ok,
            injectedCode: injection.code,
            ...(isObject(injection.audit) ? traceAuditFieldsOf({ audit: injection.audit }) : {}),
            at,
          })
        }
      } catch { /* event best-effort */ }
      out.nudge = { ...injection, text }
      traceWs(workspace, `idle nudge workspace=${workspace} trigger=${injection.ok === true ? 'injected' : 'unavailable'} openItems=${summary.openItemCount} lead=${leadSignal.sessionId || '-'} target=${targetSessionId || '-'} active=${activeSessionId || '-'} root=${rootLeadId || '-'} code=${textOf(injection.code) || '-'} wake=${textOf(injection.wakeCode) || '-'}`)
      // R4-③ **一次升级**（复用既有 watchdog 账本/告警通道；⛔ 第二套机制/⛔ 新事件 kind）：
      // wake 失败 **且** 普通注入也失败（本轮所有投递通道都未送达）⇒ 推 1 条 attention。
      //  - kind 复用既有白名单 `idle-nudge-unavailable`（alert 行 kind，⛔ 事件 kind；原产出者已随 Q1=A 退役，
      //    此处按 R4 授权恢复为「空闲激活投递失败」升级载体）；
      //  - key 含 target ⇒ 同一 (workspace,target,point=IDLE) 在既有 20min 告警冷却内**不重复**（不每轮刷屏）；
      //  - 文案带 point/target/code/message（message/wakeCode 由 R1 透传，单行 ≤200）。
      if (injection.ok !== true) {
        const code = textOf(injection.wakeCode) || textOf(injection.code) || 'inject-failed'
        const message = textOf(injection.message)
        deliveryFailureAlert = {
          key: `idle-nudge-unavailable:${textOf(injection.sessionId) || 'unattributed'}`,
          kind: 'idle-nudge-unavailable',
          severity: 'warning',
          sessionId: textOf(injection.sessionId) || null,
          message: `空闲激活注入失败（wake 与普通注入均未送达）point=IDLE target=${textOf(injection.sessionId) || '-'} code=${code}${message === '' ? '' : ` message=${message}`}`,
          suggestAction: '检查 lead 会话是否在线/可唤醒；恢复后手动推进未收口 scope（该告警同 target/point 20min 冷却内不重复，可 dismiss）',
        }
      }
    } else if (decision.resetPrevious) {
      // 同一空转窗口结束（lead/用户活动前移 或 scope 已收口）⇒ 清窗口标记（下次空闲重新计时/提醒）。
      try {
        await d.withState(workspace, (live) => {
          if (isObject(live.idleActivation)) delete live.idleActivation
          return true
        })
      } catch { /* fail-soft */ }
      try {
        if (typeof d.appendEvent === 'function') {
          await d.appendEvent(workspace, { kind: 'idle/window-reset', workspace, reason: textOf(decision.reason), at })
        }
      } catch { /* event best-effort */ }
    } else {
      // R4（T8）：决策 trace 带**实际活动读数**——真机可核「nudge 注入后 activity 不再前移」，
      // 诊断「6min 重复」自反馈（插件自身注入被当 lead 活动 ⇒ lead-resumed 重置窗口）。
      traceWs(workspace, `idle check workspace=${workspace}: no-nudge (${textOf(decision.reason) || 'unknown'}) activity=${Number.isFinite(decision.leadLastActivityMs) ? iso(decision.leadLastActivityMs) : '-'} idleMs=${Number.isFinite(decision.idleMs) ? decision.idleMs : '-'}`)
    }
    // ④ D2b-1 liveness 只读告警（含 lead 不可解析 / 超阈值无活动 + 待处置项）。
    const liveness = leadLivenessDecisionOf({
      state: stateDoc,
      nowMs,
      settings,
      leadResolution: leadSignal.resolution,
      liveLeadActivityMs: leadSignal.lastActivityMs,
      counts: { running: activity.running, queued: activity.queued },
      openScopeCount: isObject(decision.openScopeSummary) && Array.isArray(decision.openScopeSummary.openScopes) ? decision.openScopeSummary.openScopes.length : 0,
    })
    if (isObject(liveness.alert)) out.alerts.push(liveness.alert)
    // ⑤ 落账/清理：pre-gate 告警合并进既有 watchdog 账本（同 key 更新、冷却、TTL；空态不写）。
    await reconcilePreGateAlerts(workspace, stateDoc, out.alerts, nowMs)
    // R4-③ 一次升级：双失败候选在 pre-gate 落账**之后**入列 ⇒ 由主巡检 merge/due 单一通道写
    // 账本 + `watchdog/alert` 事件 + attention（同一 (workspace,target,point) 20min 冷却内不重复）。
    if (deliveryFailureAlert !== null) out.alerts.push(deliveryFailureAlert)
    return out
  }

  /** 活动闸前的告警落账（D1 不可唤醒/D4 liveness）：复用既有 merge 语义，空态零写入。 */
  async function reconcilePreGateAlerts(workspace, stateDoc, alertCandidates, nowMs) {
    try {
      const previousWatchdog = watchdogStateOf(stateDoc)
      const current = (Array.isArray(alertCandidates) ? alertCandidates : []).filter(isObject)
      if (previousWatchdog.alerts.length === 0 && current.length === 0) return { ok: true, written: false }
      const dismissedRows = expireDismissedRows(previousWatchdog.dismissed, { nowMs })
      const dismissedKeys = dismissedKeysOf({ dismissed: dismissedRows }, { nowMs })
      const normalizedCurrent = current.map((alert) => ({
        ...alert,
        key: textOf(alert.key) || alertKeyOf(alert),
        suggestAction: textOf(alert.suggestAction) || suggestActions(alert),
        at: textOf(alert.at) || iso(nowMs),
      }))
      const merged = mergeWatchdogAlerts(previousWatchdog.alerts, normalizedCurrent, { nowMs, dismissedKeys })
      await d.withState(workspace, (live) => {
        const holds = isObject(live.watchdog) && Array.isArray(live.watchdog.holds) ? live.watchdog.holds : []
        live.watchdog = { lastScanAt: iso(nowMs), alerts: merged.alerts, dismissed: dismissedRows, holds }
        return true
      })
      for (const alert of merged.due) {
        try {
          if (typeof d.appendEvent === 'function') {
            await d.appendEvent(workspace, buildWatchdogAlertEventPayload({
              workspace,
              alert,
              audit: { lead: textOf(alert.sessionId) || '', failCode: 'idle-watch' },
              at: iso(nowMs),
            }))
          }
        } catch { /* event best-effort */ }
      }
      for (const row of merged.expired) {
        try {
          if (typeof d.appendEvent === 'function') {
            await d.appendEvent(workspace, { kind: 'watchdog/expired', workspace, key: row.key, alertKind: row.kind, firstAt: row.firstAt, ttlMs: row.ttlMs, at: iso(nowMs) })
          }
        } catch { /* event best-effort */ }
      }
      traceWs(workspace, `idle/liveness pre-gate alerts workspace=${workspace}: current=${current.length} merged=${merged.alerts.length} due=${merged.due.length}`)
      return { ok: true, written: true }
    } catch (error) {
      traceWs(workspace, `idle/liveness pre-gate alert reconcile failed workspace=${workspace}: ${String(error)}`)
      return { ok: false, written: false }
    }
  }

  /**
   * 早期版本-F11 环1：
   * **scope 督促**（周期自检内的推进型监督；纯函数决策在 `idle-activation.js#scopeNudgeDecisionOf`）。
   *
   * 语义（写死）：
   *  ① 前置「工作区无进行中任务」（与既有空闲激活同一定义域：避免其它任务推进时刷屏/双提醒）；
   *  ② 候选 A=未收口 scope 有 ready/planned 项且无活跃链；候选 B=链 paused/失败族超 60min；
   *  ③ 抑制优先：暂停/静默/秘书 hold / 同窗口空闲激活已提醒 / 本轮自检摘要已注入；
   *  ④ 同签名 20min 去重；上次注入失败 ⇒ 下轮重试；同签名 ≥20min ⇒ 周期再提醒；
   *  ⑤ 注入经既有单一通知漏斗（活动 lead 优先；旧接线 `injectLead` 兜底）；失败只落审计不猜目标；
   *  ⑥ ⛔ 不建票/不建链/不改 scope item/票/链状态（只读派生 + 注入 + 审计 + `state.selfCheck.scopeNudge` 登记）。
   * 永不抛（内部 try/catch）。
   * @param {{workspace:string, stateDoc:object, nowMs:number, holdActive?:boolean, summaryAttempted?:boolean}} input
   * @returns {Promise<{ok:boolean, skipped?:string, injected?:boolean, suppressed?:string, signature?:string}>}
   */
  async function scopeNudgePass(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const stateDoc = isObject(i.stateDoc) ? i.stateDoc : {}
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : clock()
    const at = iso(nowMs)
    try {
      // ① 前置：无进行中任务（running 链/票=0；排队/暂停/待收口不算进行中，与 noRunningTasksOf 单点同口径）。
      let noRunning = false
      try { noRunning = noRunningTasksOf(stateDoc).noRunningTasks === true } catch { noRunning = false }
      if (noRunning !== true) return { ok: true, skipped: 'active-tasks' }
      // ② scope 源文档只读预读（与空闲激活/收口门同一 IO 口径；缺省 ⇒ 保守派生）。
      let sources
      if (typeof readScopeSourcesFn === 'function') {
        try { sources = await readScopeSourcesFn(workspace, stateDoc) } catch { sources = undefined }
      }
      const decision = scopeNudgeDecisionOf({
        state: stateDoc,
        nowMs,
        sources,
        holdActive: i.holdActive === true,
        summaryAttempted: i.summaryAttempted === true,
        // 早期版本-F11 环2 双向去重：近期 lead 停滞督促已注入 ⇒ R1 本轮不重复催。
        leadStallRecent: i.leadStallRecent === true,
      })
      const previous = isObject(decision.previous) ? decision.previous : null
      const candidateCount = Array.isArray(decision.candidates) ? decision.candidates.length : 0
      // ③ 候选消失（开批/收口/链恢复）⇒ 旧去重登记失效（复用既有 reset 语义：清登记；⛔ 不写业务状态）。
      if (candidateCount === 0) {
        if (previous !== null || scopeNudgeRecordOf(stateDoc) !== null) {
          try {
            await d.withState(workspace, (live) => {
              if (isObject(live.selfCheck) && Object.prototype.hasOwnProperty.call(live.selfCheck, 'scopeNudge')) {
                delete live.selfCheck.scopeNudge
              }
              return true
            })
          } catch (error) {
            traceWs(workspace, `scope nudge reset failed workspace=${workspace}: ${String(error)}`)
          }
          traceWs(workspace, `scope nudge reset workspace=${workspace}（候选消失：开批/收口/链恢复；旧登记失效）`)
        }
        return { ok: true, skipped: 'no-candidates' }
      }
      // ④ 抑制（暂停/静默/hold/空闲激活已提醒/本轮摘要已注入）：只落审计，不注入；同抑制原因+同签名窗口内不重复写事件。
      if (decision.trigger !== true) {
        const reason = textOf(decision.reason)
        if (decision.suppressDeduped !== true) {
          // 外部抑制（pause/silent/hold/空闲激活已提醒/本轮摘要已注入）才写登记（解除后条件仍在 ⇒ 立即督促）；
          // 自去重（signature）不覆盖已注入登记（否则下轮会误判「外部抑制解除」而每轮注入）。
          if (decision.persistSuppression === true) {
            try {
              await d.withState(workspace, (live) => {
                if (!isObject(live.selfCheck)) live.selfCheck = {}
                live.selfCheck.scopeNudge = buildScopeNudgeRecord({ decision, nowMs, status: 'suppressed', suppressionReason: reason })
                return true
              })
            } catch (error) {
              traceWs(workspace, `scope nudge suppressed record failed workspace=${workspace}: ${String(error)}`)
            }
          }
          //  **抑制分支 trace-only**：停用通道（scopeNudge）
          // 外部抑制（paused/silent/hold/摘要/空闲）不再写 `selfcheck/suppressed` 事件（旧行为会与活性看护
          // 同 tick 叠加 → 2 条）；检测判据/去重登记（上方 `selfCheck.scopeNudge`）保留，只 trace 留痕。
          traceWs(workspace, `scope nudge workspace=${workspace}: suppressed reason=${reason}（trace-only；不写事件）`)
        }
        traceWs(workspace, `scope nudge workspace=${workspace}: suppressed reason=${reason}（不注入）`)
        return { ok: true, suppressed: reason }
      }
      //  **停推送**：检测判据/去重登记/审计字段保留，
      // 不再注入 lead（零 wake、零消息）、不再写本通道事件（每 tick 每区只由活性看护写 1 条既有事件）。
      const audit = injectionAuditOf({ failCode: SLIM_NO_PUSH_CODE })
      const ok = audit.injectedOk === true
      // ⑥ 落账（去重/重试单一登记点；失败也落 ⇒ 下轮 inject-retry）。⛔ 只写 selfCheck.scopeNudge 子字段。
      try {
        await d.withState(workspace, (live) => {
          if (!isObject(live.selfCheck)) live.selfCheck = {}
          live.selfCheck.scopeNudge = buildScopeNudgeRecord({
            decision,
            nowMs,
            injectedTo: audit.injectedTo,
            injectedMode: audit.injectedMode,
            injectedOk: ok,
            injectedCode: audit.injectedCode,
          })
          return true
        })
      } catch (error) {
        traceWs(workspace, `scope nudge record failed workspace=${workspace}: ${String(error)}`)
      }
      // ⑦  本通道事件停止（零推送、零 wake）；判定/登记照旧，trace 留痕。
      traceWs(workspace, `scope nudge suppressed (${SLIM_NO_PUSH_CODE}) workspace=${workspace} reason=${textOf(decision.reason)} scopes=${Number.isFinite(decision.counts?.scopes) ? decision.counts.scopes : 0} chains=${Number.isFinite(decision.counts?.chains) ? decision.counts.chains : 0}`)
      return { ok: true, injected: ok, suppressed: SLIM_NO_PUSH_CODE, signature: textOf(decision.signature) }
    } catch (error) {
      traceWs(workspace, `scope nudge pass failed workspace=${workspace}: ${String(error)}`)
      return { ok: false, code: 'scope-nudge-failed' }
    }
  }

  /**
   * 早期版本-F11 环2：
   * **lead 停滞监督**（周期自检内的推进型监督；纯函数决策在 `idle-activation.js#leadStallDecisionOf`）。
   *
   * 与 R1 `scopeNudgePass` 的差异（写死）：
   *  ① **无「工作区无进行中任务」前置** —— 定义域=「其它任务在跑、但 scope 的 ready 项长时间无推进」；
   *  ② 额外要求「距上次推进 > LEAD_STALL_MS(60min)」（单点读数：lead 活动 ∪ scope/项/绑定票/链推进时间取 max）；
   *  ③ 抑制顺序：paused → silent(watchdog hold) → 秘书 hold → R1 近期已催 → 空闲激活 → 本轮摘要；
   * 同签名 20min 去重；上次注入失败重试；外部抑制解除后条件仍在 ⇒ 立即催；
   *  ④ ⛔ 不建票/不建链/不改 scope item/票/链状态；只写 `state.selfCheck.leadStall` 登记 + 审计事件；
   *  ⑤ 注入复用既有单一通知漏斗（活动 lead 优先；旧接线 `injectLead` 兜底；失败只落审计、⛔ 不猜目标）。
   * 永不抛（内部 try/catch）。
   * @param {{workspace:string, stateDoc:object, nowMs:number, holdActive?:boolean,
   *   summaryAttempted?:boolean, scopeNudgeRecent?:boolean}} input
   * @returns {Promise<{ok:boolean, skipped?:string, injected?:boolean, suppressed?:string, signature?:string}>}
   */
  async function leadStallPass(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const stateDoc = isObject(i.stateDoc) ? i.stateDoc : {}
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : clock()
    const at = iso(nowMs)
    try {
      // ① 无「无进行中任务」前置（本通道定义域含「其它任务在跑」）；scope 源文档只读预读与 R1 同口径。
      let sources
      if (typeof readScopeSourcesFn === 'function') {
        try { sources = await readScopeSourcesFn(workspace, stateDoc) } catch { sources = undefined }
      }
      // ② lead 最后活动读数（live 优先；缺省回落 state.leadSession.at；不可解析 ⇒ 进度读数 fail-closed）。
      let liveLeadActivityMs
      try {
        const leadSignal = await leadSignalOf(workspace, stateDoc)
        liveLeadActivityMs = leadSignal.lastActivityMs
      } catch { liveLeadActivityMs = undefined }
      const decision = leadStallDecisionOf({
        state: stateDoc,
        nowMs,
        sources,
        liveLeadActivityMs,
        holdActive: i.holdActive === true,
        summaryAttempted: i.summaryAttempted === true,
        scopeNudgeRecent: i.scopeNudgeRecent === true,
      })
      const previous = isObject(decision.previous) ? decision.previous : null
      const candidateCount = Array.isArray(decision.candidates) ? decision.candidates.length : 0
      // ③ 候选消失（开批/收口/链恢复/进度推进到阈值内）⇒ 旧去重登记失效（清登记；⛔ 不写业务状态）。
      if (candidateCount === 0) {
        if (previous !== null || leadStallRecordOf(stateDoc) !== null) {
          try {
            await d.withState(workspace, (live) => {
              if (isObject(live.selfCheck) && Object.prototype.hasOwnProperty.call(live.selfCheck, 'leadStall')) {
                delete live.selfCheck.leadStall
              }
              return true
            })
          } catch (error) {
            traceWs(workspace, `lead stall reset failed workspace=${workspace}: ${String(error)}`)
          }
          traceWs(workspace, `lead stall reset workspace=${workspace}（候选消失：开批/收口/推进；旧登记失效）`)
        }
        return { ok: true, skipped: 'no-candidates' }
      }
      // ④ 抑制（暂停/静默/hold/双向去重/摘要）：只落审计，不注入；同抑制原因+同签名窗口内不重复写事件。
      if (decision.trigger !== true) {
        const reason = textOf(decision.reason)
        if (decision.suppressDeduped !== true) {
          if (decision.persistSuppression === true) {
            try {
              await d.withState(workspace, (live) => {
                if (!isObject(live.selfCheck)) live.selfCheck = {}
                live.selfCheck.leadStall = buildLeadStallRecord({ decision, nowMs, status: 'suppressed', suppressionReason: reason })
                return true
              })
            } catch (error) {
              traceWs(workspace, `lead stall suppressed record failed workspace=${workspace}: ${String(error)}`)
            }
          }
          //  **抑制分支 trace-only**：停用通道（leadStall）
          // 外部抑制不再写 `selfcheck/suppressed` 事件；检测判据/去重登记（上方 `selfCheck.leadStall`）保留。
          traceWs(workspace, `lead stall workspace=${workspace}: suppressed reason=${reason}（trace-only；不写事件）`)
        }
        traceWs(workspace, `lead stall workspace=${workspace}: suppressed reason=${reason}（不注入）`)
        return { ok: true, suppressed: reason }
      }
      //  **停推送**：检测判据/去重登记/审计字段保留，
      // 不再注入 lead（零 wake、零消息）、不再写本通道事件（每 tick 每区只由活性看护写 1 条既有事件）。
      const audit = injectionAuditOf({ failCode: SLIM_NO_PUSH_CODE })
      const ok = audit.injectedOk === true
      // ⑥ 落账（去重/重试单一登记点；失败也落 ⇒ 下轮 inject-retry）。⛔ 只写 selfCheck.leadStall 子字段。
      try {
        await d.withState(workspace, (live) => {
          if (!isObject(live.selfCheck)) live.selfCheck = {}
          live.selfCheck.leadStall = buildLeadStallRecord({
            decision,
            nowMs,
            injectedTo: audit.injectedTo,
            injectedMode: audit.injectedMode,
            injectedOk: ok,
            injectedCode: audit.injectedCode,
          })
          return true
        })
      } catch (error) {
        traceWs(workspace, `lead stall record failed workspace=${workspace}: ${String(error)}`)
      }
      // ⑦  本通道事件停止（零推送、零 wake）；判定/登记照旧，trace 留痕。
      traceWs(workspace, `lead stall suppressed (${SLIM_NO_PUSH_CODE}) workspace=${workspace} reason=${textOf(decision.reason)} scopes=${Number.isFinite(decision.counts?.scopes) ? decision.counts.scopes : 0}`)
      return { ok: true, injected: ok, suppressed: SLIM_NO_PUSH_CODE, signature: textOf(decision.signature) }
    } catch (error) {
      traceWs(workspace, `lead stall pass failed workspace=${workspace}: ${String(error)}`)
      return { ok: false, code: 'lead-stall-failed' }
    }
  }

  // -------------------------------------------------------------------------
  // 早期版本 R6-K：
  // **待裁变化通知接线**（因果目标优先 → 活动 lead 兜底 → fail-loud；活动闸前执行）。
  //
  // 依赖注入（生产 index.js 接线；旧单测/旧接线未注入 ⇒ 不启用本通道，旧行为逐字不变）：
  //  - `deps.injectToSession(input)`：直投**已解析目标会话**的注入原语（生产=单一通知漏斗的注入适配器：
  //    live-first → 冷回退；返回 `{ok,mode,code,delivered,targetSessionId}`）。
  //  - `deps.resolveNotifyTarget(input)`：单一通知漏斗的目标解析（attribution 选择权威 + trace；生产=
  //    `createNotificationFunnel().resolveTarget`）。仅归属命中（`legacy!==true`）算因果目标
  //    （⛔ 不把历史 `state.leadSession` 当因果来源）。
  //  - `deps.archivedSessionIds()`：可选；registry 已归档会话集合（与 state 派生集合合并后过滤）。
  // -------------------------------------------------------------------------
  const notifyDirectEnabled = typeof d.injectToSession === 'function'
  const notifyResolveEnabled = typeof d.resolveNotifyTarget === 'function'
  /** 同 workspace 变化通知在途集合（进程内防并发重复；单线程 + await 交错时必要）。 */
  const attentionPassInFlight = new Set()

  /** 归档会话集合（state 派生 + index.js 注入的 registry 归档集合；只读、fail-soft）。 */
  function archivedIdsOf(stateDoc) {
    const out = notificationArchivedSessionIdsOf(stateDoc)
    if (typeof d.archivedSessionIds === 'function') {
      try {
        const extra = d.archivedSessionIds()
        if (extra !== null && extra !== undefined && typeof extra[Symbol.iterator] === 'function') {
          for (const value of extra) {
            const id = textOf(value)
            if (id !== '') out.add(id)
          }
        }
      } catch { /* fail-soft：仅用 state 派生集合 */ }
    }
    return out
  }

  /**
   * **活动 lead 目标（仅兜底）** —— lead 12:52「该 workspace live lead；多候选取最近活跃，
   * trace 记候选与被选者」：
   *  1) 候选序 = **未归档 scope 的 `leadSessionId`**（R1/T-20261205-676：工作区级 lead 单例/候选链已整体删除）；
   *  2) 逐个过 `notificationTargetEligibleOf`（账本总管/执行者 + 已归档排除，fail-closed）；
   *  3) 用注入的 `deps.activityOf`（生产=`bestActivityMsOf`：进程内 live 活动表 → projcache mtime 兜底）
   * 取**最近活跃**者；trace(`considered`) 记全部候选/被选者；
   *  4) 全部无活动读数/无 scope lead ⇒ `{ok:false, code, nextActions}`（fail-closed，⛔ 无单例回退）。
   * ⛔ 不唤醒/不恢复已归档会话（归档集合直接排除）；解析不到 ⇒ `{ok:false}`（调用方 fail-loud）。
   * @returns {Promise<{ok:boolean, sessionId:string, source:string, code?:string, considered:object[],
   *   nextActions?:string[]}>}
   */
  async function activeLeadTargetOf(workspace, stateDoc) {
    const doc = isObject(stateDoc) ? stateDoc : {}
    const archived = archivedIdsOf(doc)
    const considered = []
    // R1（T-20261205-676）：活动 lead 候选只认**未归档 scope 的 leadSessionId**（⛔ 工作区 lead 单例）。
    const scopeRows = Array.isArray(doc.scopes) ? doc.scopes : []
    const candidates = scopeRows
      .filter((row) => isObject(row) && row.archivedAt === undefined && row.archived !== true)
      .map((row) => ({ sessionId: textOf(row.leadSessionId), source: 'scope-lead' }))
      .filter((row) => row.sessionId !== '')
    let best
    for (const candidate of candidates) {
      const sessionId = textOf(candidate?.sessionId)
      if (sessionId === '') continue
      const verdict = notificationTargetEligibleOf(doc, sessionId, archived)
      if (verdict.ok !== true) {
        considered.push({ sessionId, via: 'active-lead-candidate', accepted: false, reason: verdict.code, source: textOf(candidate?.source) || null })
        continue
      }
      let activityMs
      if (typeof activityOfFn === 'function') {
        try {
          const value = await activityOfFn({ workspace, sessionId, state: doc })
          if (typeof value === 'number' && Number.isFinite(value)) activityMs = value
        } catch { /* fail-soft：无读数 */ }
      }
      const row = { sessionId, via: 'active-lead-candidate', accepted: true, activityMs: activityMs ?? null, source: textOf(candidate?.source) || null, selected: false }
      considered.push(row)
      if (activityMs !== undefined && (best === undefined || activityMs > best.activityMs)) best = row
    }
    if (best !== undefined) {
      best.selected = true
      best.reason = 'most-recent-active'
      return { ok: true, sessionId: best.sessionId, source: 'active-lead-activity', considered }
    }
    // R1（T-20261205-676）：⛔ 不再回退工作区 lead resolver；无 scope lead ⇒ fail-closed + nextActions。
    return {
      ok: false,
      sessionId: '',
      source: '',
      code: LEAD_SESSION_MISSING_CODE,
      considered,
      nextActions: [
        '为未归档 scope 设置 leadSessionId（新建 scope 用 scope_create 显式 lead；既有 scope 改 lead 用 superagent_handover）',
        '⛔ 全局工作区 lead（已删除）不再作为兜底目标',
      ],
    }
  }

  /**
   *  **本批唤醒可行性判定**（只组合既有依赖，
   * ⛔ 不复制门语义、⛔ 不新造唤醒通道）：
   *  - 目标会话必须 `isLiveSession(sessionId)===true` —— **live 前置逐次落在实际投递目标上**（cold ⛔ resume：
   * 告警/attention 的目标在 `sendNoticeWithFallback` 内才解析，不能在循环前对单一 sessionId 判定）；
   *  - 且 `wakeGate({workspace})` 返回 `wake===true`（暂停/静默/fail-closed；来源=`index.js#resolveSecretaryWakeGate`）；
   *  - 依赖未接线/抛错 ⇒ 不唤醒（fail-closed，旧行为逐字不变）。
   * @returns {Promise<{wake:boolean, reason:string}>} reason 仅供 trace（⛔ 不进 state/事件 schema）
   */
  async function wakePlanOf(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = textOf(i.sessionId)
    if (sessionId === '') return { wake: false, reason: 'no-session-id' }
    if (typeof isLiveSessionFn !== 'function') return { wake: false, reason: 'live-probe-unavailable' }
    let live = false
    try { live = isLiveSessionFn(sessionId) === true } catch { live = false }
    if (live !== true) return { wake: false, reason: 'not-live' }
    if (typeof wakeGateFn !== 'function') return { wake: false, reason: 'wake-gate-unavailable' }
    let gate
    try { gate = await wakeGateFn({ workspace: textOf(i.workspace) }) } catch { gate = undefined }
    if (!isObject(gate) || gate.wake !== true) return { wake: false, reason: textOf(gate?.reason) || 'gate-closed' }
    return { wake: true, reason: 'live-and-gate-active' }
  }

  /** 单次直投（内部实现；wake 已由调用方决定；⛔ 不含降级逻辑）。永不抛。 */
  async function injectToSessionOnce(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = textOf(i.sessionId)
    if (sessionId === '') return { ok: false, code: 'no-session-id', targetSessionId: null, mode: null }
    if (notifyDirectEnabled !== true) return { ok: false, code: 'inject-unavailable', targetSessionId: sessionId, mode: null }
    try {
      const result = await d.injectToSession({
        workspace: textOf(i.workspace),
        sessionId,
        text: textOf(i.text),
        point: textOf(i.point) || 'WATCHDOG-ATTENTION',
        key: textOf(i.key),
        context: isObject(i.context) ? i.context : {},
        wake: i.wake === true,
      })
      // R1 可观测：`message/mode/capability` 由 `notificationAttemptOf` 原样透传（⛔ 不改事件/state）。
      return notificationAttemptOf(result, sessionId)
    } catch (error) {
      return { ok: false, code: 'inject-threw', targetSessionId: sessionId, mode: null, message: String(error).slice(0, 200) }
    }
  }

  /** 直投一个已解析目标会话（live-first → 冷回退；注入原语=生产单一漏斗注入适配器）。永不抛。
   *   `input.wake===true` ⇒ 透传 `wake` 给注入适配器（wake 模式只做
   *  followup/steer 真唤醒，禁 coldNotice/inject 冒充；缺省 false ⇒ 旧调用零变化）。
   *   opt-in 两参数（旧调用不传 ⇒ 语义逐字不变）：
   *   - `wakeEligible===true`：**逐次投递前**按实际目标判 live+门（`wakePlanOf`）；不满足 ⇒ 普通注入；
   *   - `wakeFallback===true`：wake 失败 ⇒ **同一条文本立刻普通注入 1 次**（单次、不循环；⛔ 静默丢），
   * 返回 `wakeAttempted/wakeOk/wakeCode/message/mode/capability` 供审计/trace（R1 可观测；
   * ⛔ 不改 state/事件 schema，message/mode/capability 只进返回值与 trace）。 */
  async function injectNoticeToSession(input = {}) {
    const i = isObject(input) ? input : {}
    let wake = i.wake === true
    let wakeReason = ''
    if (wake !== true && i.wakeEligible === true) {
      const plan = await wakePlanOf({ workspace: i.workspace, sessionId: i.sessionId })
      wake = plan.wake === true
      wakeReason = plan.reason
      if (wake !== true) {
        traceWs(textOf(i.workspace), `watchdog wake skipped workspace=${textOf(i.workspace)} point=${textOf(i.point) || 'WATCHDOG-ATTENTION'} session=${textOf(i.sessionId)} reason=${wakeReason}（普通注入不变）`)
      }
    }
    const first = await injectToSessionOnce({ ...i, wake })
    if (wake !== true) return first
    // R1 可观测：wake 尝试的 message/mode/capability 只进返回值/trace（⛔ 事件/state schema 不变）。
    const wakeAttempt = wakeAttemptOf(first)
    if (first.ok !== true) {
      const message = notificationMessageOf(first.message)
      traceWs(textOf(i.workspace), `watchdog wake failed workspace=${textOf(i.workspace)} point=${textOf(i.point) || 'WATCHDOG-ATTENTION'} key=${textOf(i.key)} session=${textOf(i.sessionId)} code=${textOf(first.code) || 'wake-failed'} message=${message || '-'} mode=${textOf(first.mode) || '-'} capability=${textOf(first.capability) || '-'}`)
    }
    if (first.ok === true || i.wakeFallback !== true) return { ...first, ...wakeAttempt }
    // wake 失败降级：同一 text/key/point/context 立刻普通注入一次（⛔ 不重试 wake、不循环）。
    const degraded = await injectToSessionOnce({ ...i, wake: false })
    traceWs(textOf(i.workspace), `watchdog wake degraded workspace=${textOf(i.workspace)} point=${textOf(i.point) || 'WATCHDOG-ATTENTION'} key=${textOf(i.key)} session=${textOf(i.sessionId)} code=${textOf(first.code) || 'wake-failed'} result=${degraded.ok === true ? 'inject-ok' : 'inject-failed'}（wake 失败单次降级普通注入）`)
    return { ...degraded, ...wakeAttempt, wakeFallbackUsed: true }
  }

  /** 通知 trace 字段（四字段 + resolvedVia + fallbackReason；复用单一白名单 `pickNotificationTraceFields`）。 */
  function noticeTraceFieldsOf(notice) {
    const n = isObject(notice) ? notice : {}
    const picked = pickNotificationTraceFields({
      targetSessionId: textOf(n.targetSessionId),
      sourceSessionId: textOf(n.sourceSessionId),
      tracePath: textOf(n.tracePath),
      resolvedVia: textOf(n.resolvedVia),
      ...(isObject(n.objectRefs) ? { objectRefs: n.objectRefs } : {}),
    }, { projectObjectRefs: true })
    const fallbackReason = textOf(n.fallbackReason)
    return fallbackReason === '' ? picked : { ...picked, fallbackReason }
  }

  /**
   * **目标解析 → 投递 → 活动 lead 兜底**（K 单一实现；scan 告警/变化通知共用）：
   *  1) 因果目标：`causalHint`（变化通知规划已解析）或 `deps.resolveNotifyTarget`（生产漏斗；
   * 只有归属命中且 `legacy!==true` 才算因果；⛔ 不把历史 state.leadSession 当因果）；
   *  2) 直投（live-first → 冷回退）；
   *  3) 投递失败/无因果目标 ⇒ 活动 lead 兜底（`activeLeadTargetOf`；最近活跃；trace 落
   *     `resolvedVia=fallback-active-lead` + `fallbackReason ∈ archived|unreachable|missing`）；
   *  4) 仍失败 ⇒ `{ok:false}`（调用方按 K 口径 fail-loud；⛔ 不静默丢）。
   * 永不抛。
   * @param {{workspace:string, stateDoc:object, text:string, point?:string, key?:string, context?:object,
   *   causalHint?:object, causalReason?:string}} input
   */
  async function sendNoticeWithFallback(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const stateDoc = isObject(i.stateDoc) ? i.stateDoc : {}
    const text = textOf(i.text)
    const point = textOf(i.point) || 'WATCHDOG-NOTICE'
    const key = textOf(i.key)
    const context = isObject(i.context) ? i.context : {}
    //  wake 透传（仅 lead-inactive 且 predicate 命中的调用方置 true；
    // 两跳（causal / 活动 lead 兜底）都带同一 wake 语义；fallback 顺序/审计不变）。
    const wake = i.wake === true
    //  opt-in：本批 7 条 lead 面通知的 wake 判定**逐次投递前**
    // 落在实际 target 上（目标在下面才解析；⛔ 不在循环前对单一 sessionId 判）。
    // 同一事件最多 1 次 wake 尝试：首次 wake 尝试（无论成败）后，后续兜底投递只做普通注入（⛔ 二次唤醒）。
    const wakeEligible = i.wakeEligible === true
    const wakeFallback = i.wakeFallback === true
    let wakeTried = false
    let lastWakeAttempt = null
    const wakeInputOf = () => {
      if (wake === true) return { wake: true, wakeFallback }
      if (wakeEligible !== true || wakeTried === true) return { wake: false, wakeFallback }
      return { wakeEligible: true, wakeFallback }
    }
    const noteWakeAttempt = (attempt) => {
      if (isObject(attempt) && attempt.wakeAttempted === true) {
        wakeTried = true
        lastWakeAttempt = attempt
      }
    }
    const attempts = []
    let causal = null
    // 原因：调用方（变化通知规划）已给出 `causalReason` ⇒ 以此为准（其按 item 对象引用归类）；
    // 否则从漏斗解析的 considered 归类（scan 告警路径）。
    let causalReason = textOf(i.causalReason)
    const hint = isObject(i.causalHint) ? i.causalHint : undefined
    if (hint !== undefined && textOf(hint.sessionId) !== '') {
      causal = {
        ok: true,
        sessionId: textOf(hint.sessionId),
        source: textOf(hint.source) || 'attributed',
        resolvedVia: textOf(hint.resolvedVia) || 'explicit',
        tracePath: textOf(hint.tracePath),
        objectRefs: isObject(hint.objectRefs) ? hint.objectRefs : { chainId: null, ticketId: null, scopeId: null },
      }
    } else if (notifyResolveEnabled === true) {
      let resolved
      try {
        resolved = await d.resolveNotifyTarget({
          workspace,
          state: stateDoc,
          archivedSessionIds: archivedIdsOf(stateDoc),
          context,
        })
      } catch { resolved = undefined }
      if (isObject(resolved) && resolved.ok === true && resolved.legacy !== true && textOf(resolved.sessionId) !== '') {
        causal = {
          ok: true,
          sessionId: textOf(resolved.sessionId),
          source: textOf(resolved.source) || 'attributed',
          resolvedVia: textOf(resolved.resolvedVia) || 'explicit',
          tracePath: textOf(resolved.tracePath),
          objectRefs: isObject(resolved.objectRefs) ? resolved.objectRefs : { chainId: null, ticketId: null, scopeId: null },
        }
      } else {
        if (causalReason === '') causalReason = attentionUnresolvedReasonOf(isObject(resolved) ? resolved : { considered: [] })
      }
    }
    let delivered = null
    let targetSessionId = null
    let resolvedVia = NOTIFICATION_TRACE_VIA.NONE
    let tracePath = ''
    // 因果未命中时仍可给到已走路径的对象引用（调用方 hint；trace 四字段完整）。
    let objectRefs = isObject(i.objectRefsHint)
      ? { chainId: textOf(i.objectRefsHint.chainId) || null, ticketId: textOf(i.objectRefsHint.ticketId) || null, scopeId: textOf(i.objectRefsHint.scopeId) || null }
      : { chainId: null, ticketId: null, scopeId: null }
    let sourceSessionId = ''
    let fallbackReason = ''
    if (causal !== null) {
      const attempt = await injectNoticeToSession({ workspace, sessionId: causal.sessionId, text, point, key, context, ...wakeInputOf() })
      noteWakeAttempt(attempt)
      attempts.push({ stage: 'causal', sessionId: causal.sessionId, ok: attempt.ok, code: attempt.code ?? null })
      if (attempt.ok) {
        delivered = attempt
        targetSessionId = causal.sessionId
        sourceSessionId = causal.sessionId
        resolvedVia = causal.resolvedVia
        tracePath = causal.tracePath
        objectRefs = isObject(causal.objectRefs) ? causal.objectRefs : objectRefs
      } else {
        sourceSessionId = causal.sessionId
        fallbackReason = ATTENTION_FALLBACK_REASONS.UNREACHABLE
      }
    } else {
      fallbackReason = causalReason
      sourceSessionId = textOf(i.causalSourceId)
    }
    if (delivered === null) {
      const active = await activeLeadTargetOf(workspace, stateDoc)
      if (active.ok === true) {
        if (causal !== null && active.sessionId === causal.sessionId) {
          attempts.push({ stage: 'fallback', sessionId: active.sessionId, ok: false, code: 'same-target-failed' })
        } else {
          const attempt = await injectNoticeToSession({ workspace, sessionId: active.sessionId, text, point, key, context, ...wakeInputOf() })
          noteWakeAttempt(attempt)
          attempts.push({ stage: 'fallback', sessionId: active.sessionId, ok: attempt.ok, code: attempt.code ?? null })
          if (attempt.ok) {
            delivered = attempt
            targetSessionId = active.sessionId
            resolvedVia = NOTIFICATION_TRACE_VIA.FALLBACK_ACTIVE_LEAD
            tracePath = `${fallbackReason === '' ? ATTENTION_FALLBACK_REASONS.MISSING : fallbackReason}→active-lead:${active.sessionId}`
            objectRefs = isObject(causal?.objectRefs) ? causal.objectRefs : objectRefs
          }
        }
      } else {
        attempts.push({ stage: 'fallback', sessionId: '', ok: false, code: textOf(active.code) || 'active-lead-missing' })
        if (fallbackReason === '') fallbackReason = ATTENTION_FALLBACK_REASONS.MISSING
      }
    }
    const ok = delivered !== null && delivered.ok === true
    const lastAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : undefined
    return {
      ok,
      delivered: ok && delivered.delivered !== false,
      targetSessionId: ok ? targetSessionId : null,
      mode: ok ? delivered.mode : null,
      code: ok ? null : (textOf(lastAttempt?.code) || 'notify-failed'),
      sourceSessionId,
      tracePath: ok ? tracePath : '',
      objectRefs: ok ? objectRefs : { chainId: null, ticketId: null, scopeId: null },
      resolvedVia: ok ? resolvedVia : NOTIFICATION_TRACE_VIA.NONE,
      fallbackReason: textOf(resolvedVia) === NOTIFICATION_TRACE_VIA.FALLBACK_ACTIVE_LEAD ? fallbackReason : '',
      causal: causal !== null,
      attempts,
      // 唤醒尝试结果（供审计/trace 留痕；⛔ 不改 state/事件 schema）。
      wakeAttempted: wakeTried,
      wakeOk: lastWakeAttempt === null ? null : lastWakeAttempt.wakeOk === true,
      wakeCode: lastWakeAttempt === null ? null : (textOf(lastWakeAttempt.wakeCode) || null),
    }
  }

  /**
   * 早期版本-F13 环1 attempt2：**暂停/秘书 hold 期内存水位注入抑制判定**。
   *
   * 口径（写死；只读、零副作用、永不抛）：
   *  - ① 用户暂停：`scopes.js#workspacePauseReading(stateDoc, nowMs).paused === true`（单一来源；
   *    = paused chain/ticket 行 || active pause carrier || expired pause carrier（长暂停待处置））⇒ reason=`paused`；
   *  - ② 秘书 hold：`selfcheck-quiet.js#activeHoldsOf(stateDoc, nowMs).length > 0` ⇒ reason=`secretary-hold`；
   *  - **优先级 paused > secretary-hold**（真实 workspace 作息暂停会同时带 `pause:` hold；按暂停记更准确）。
   *  - ⛔ 不写 state/看板/attention、⛔ 新 timer/settings/事件 kind；判定异常 fail-soft ⇒ 按不抑制（旧行为，不静默丢告警）。
   *
   * @param {object} stateDoc 本轮已读 state 快照
   * @param {number} nowMs 判定时刻
   * @returns {{suppressed:boolean, reason:string|null, holdId:string|null, scope:string|null, carrier?:string|null}}
   */
  function memoryInjectSuppressionOf(stateDoc, nowMs) {
    try {
      const pauseReading = workspacePauseReading(stateDoc, nowMs)
      if (pauseReading?.paused === true) {
        return {
          suppressed: true,
          reason: MEMORY_WATERMARK_SUPPRESS_REASONS.PAUSED,
          holdId: null,
          scope: null,
          carrier: textOf(pauseReading.carrier) || null,
        }
      }
    } catch { /* fail-soft：判定失败 ⇒ 按不抑制（旧行为） */ }
    try {
      const holdRows = activeHoldsOf(stateDoc, nowMs)
      if (holdRows.length > 0) {
        return {
          suppressed: true,
          reason: MEMORY_WATERMARK_SUPPRESS_REASONS.SECRETARY_HOLD,
          holdId: textOf(holdRows[0]?.holdId) || null,
          scope: textOf(holdRows[0]?.scope) || 'workspace',
          carrier: null,
        }
      }
    } catch { /* fail-soft：判定失败 ⇒ 按不抑制（旧行为） */ }
    return { suppressed: false, reason: null, holdId: null, scope: null, carrier: null }
  }

  /**
   * 早期版本-F13 环1：
   * **内存水位 pass**（scanOnce 每轮每活动工作区调用一次；采样结果由调用方每轮提供一次）。
   *
   * 语义（写死）：
   *  ① 判级/签名/去重全部走 `host/memory-watch.js` 纯函数（单一来源；本函数只做接线）；
   *  ② 命中 ⇒ 仅经既有单一通知漏斗后台注入**活动 lead** 一行（`activeLeadTargetOf` → `injectNoticeToSession`；
   * 旧 `injectLead` 兜底）；都失败 ⇒ 只落审计（`injectedTo:null`，⛔ 猜目标/伪造成功）；
   *  ③ 审计复用既有 `selfcheck/injected`（`reason='memory-watermark'`；payload 有界、失败如实）；
   *  ④ **零副作用**：⛔ 不写 `state.watchdog` 告警账本/attention/board 投影，⛔ 自动暂停/重启/节流，
   *     ⛔ 新增 state 字段/事件 kind；去重状态只存进程内闭包 Map；
   *  ⑤ fail-soft：任何异常只 trace 一行，不抛、不阻断巡检主流程；
   *  ⑥ **暂停/秘书 hold 期抑制**（attempt2 [审阅 B1]）：due 命中但 `workspacePauseReading.paused` 或
   *     `activeHoldsOf>0` ⇒ **不注入**、只写既有 `selfcheck/suppressed`（reason=`paused`/`secretary-hold`）+ trace；
   * 去重状态 `injectedAt:null`（⛔ 当作已注入）⇒ 恢复后首轮仍高水位 ⇒ `inject-retry` 再注入。
   *  ⑦  `deliver:false`（多区去重：本区非当前活跃区）⇒ 不注入、不唤醒；保留去重状态
   *     （`injectedAt=at`）+ 1 条既有 `selfcheck/suppressed` 审计（reason=`other-workspace-dedup`）；只 trace。
   *  ⑧  阈值由调用方按**本区自身** settings 解析（比例 0.50/0.60 × 堆上限；
   * 本机临时覆盖）；本函数只接 `thresholdOptions`/`thresholds`，缺省 ⇒ 默认比例口径。
   * @param {{workspace:string, stateDoc:object, sample:object, nowMs?:number,
   *   deliver?:boolean, otherHighWaterCount?:number, thresholdOptions?:object, thresholds?:object}} input
   * @returns {Promise<{ok:boolean, level:string, injected:boolean, signature?:string, decision?:object}>}
   */
  async function memoryWatchPass(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const sample = isObject(i.sample) ? i.sample : {}
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : clock()
    const at = iso(nowMs)
    const thresholds = isObject(i.thresholds)
      ? i.thresholds
      : memoryThresholdsOf(sample, isObject(i.thresholdOptions) ? i.thresholdOptions : {})
    try {
      // 临时覆盖生效/过期只 trace（D6：⛔ 新事件 kind/payload 字段）。
      if (thresholds.overrideActive === true || textOf(thresholds.code).startsWith('override-')) {
        traceWs(workspace, `watchdog memory watermark thresholds workspace=${workspace} source=${textOf(thresholds.source) || 'ratio'} override=${thresholds.overrideActive === true ? 'active' : 'ignored'} code=${textOf(thresholds.code) || '-'} warn=${(thresholds.warnBytes / (1024 ** 3)).toFixed(2)}GB critical=${(thresholds.criticalBytes / (1024 ** 3)).toFixed(2)}GB`)
      }
      const level = memoryLevelOf(sample, { warnBytes: thresholds.warnBytes, criticalBytes: thresholds.criticalBytes })
      const signature = memorySignatureOf(workspace, sample, level)
      const previous = memoryAlertStates.get(workspace)
      const decision = memoryAlertDecisionOf(previous, { workspace, sample, level, signature }, {
        remindMs: MEMORY_ALERT_REMIND_MS,
        nowMs,
      })
      if (decision.action === 'reset') {
        // 首次即低于 warn（无上一状态）⇒ 静默空转；只有真的从水位线上回落才清签名并 trace。
        if (previous !== undefined) {
          memoryAlertStates.delete(workspace)
          traceWs(workspace, `watchdog memory watermark workspace=${workspace}: reset（回落至 warn 阈值以下，heapUsed=${Number.isFinite(sample.heapUsed) ? (sample.heapUsed / (1024 ** 3)).toFixed(2) : '?'}GB < warn ${(thresholds.warnBytes / (1024 ** 3)).toFixed(2)}GB；再次越阈可再报）`)
        }
        return { ok: true, level, injected: false, reset: previous !== undefined, signature, decision }
      }
      if (decision.due !== true) {
        // 同签名/同 level 漂移/降级/unknown：静默（不写事件、不动账本、不注入）；仅登记状态供下轮比较。
        if (decision.action === 'adopt') {
          memoryAlertStates.set(workspace, {
            signature,
            level,
            bucketPct: Number.isInteger(sample.bucketPct) ? sample.bucketPct : null,
            injectedAt: previous?.injectedAt ?? null,
          })
          traceWs(workspace, `watchdog memory watermark workspace=${workspace}: suppressed=${textOf(decision.suppressReason) || 'not-due'} level=${level} ratio=${textOf(sample.ratioPct)}%`)
        }
        return { ok: true, level, injected: false, suppressed: textOf(decision.suppressReason) || null, signature, decision }
      }
      // 早期版本-F13 环1 attempt2：**暂停/秘书 hold 期抑制** ——
      // 暂停期静默省 token（按用户要求+ lead 裁定「只落审计、不注入；恢复后首轮
      // 若仍高水位再注入」）。判定复用既有单点（`memoryInjectSuppressionOf`：paused / secretary-hold）；
      // ⛔ 写 state/看板/attention、⛔ 新 kind/timer/settings：只写既有 `selfcheck/suppressed` 审计 + trace。
      if (decision.due === true) {
        const suppression = memoryInjectSuppressionOf(i.stateDoc, nowMs)
        if (suppression.suppressed === true) {
          // 去重状态：记录本轮签名/级别，但**注入时刻存 null**（⛔ 当作已注入）⇒ 恢复后首轮仍高水位
          // ⇒ `memoryAlertDecisionOf` 判 `inject-retry` 再注入（证明抑制未污染去重状态）。
          memoryAlertStates.set(workspace, {
            signature,
            level,
            bucketPct: Number.isInteger(sample.bucketPct) ? sample.bucketPct : null,
            injectedAt: null,
          })
          // 审计：复用既有 `selfcheck/suppressed`（reason 写死 paused|secretary-hold；payload 有界，无正文）。
          try {
            if (typeof d.appendEvent === 'function') {
              await d.appendEvent(workspace, {
                kind: 'selfcheck/suppressed',
                workspace,
                // 与既有 F11 `source:'watchdog-scope-nudge'` 同风格的有界来源标记（便于审计/消费方区分）。
                source: 'watchdog-memory-watermark',
                reason: suppression.reason,
                level,
                ratio: Number.isFinite(sample.ratio) ? Math.round(sample.ratio * 10000) / 10000 : null,
                signature,
                ...(suppression.reason === MEMORY_WATERMARK_SUPPRESS_REASONS.PAUSED
                  ? { carrier: suppression.carrier }
                  : { holdId: suppression.holdId, scope: suppression.scope }),
                injectedTo: null,
                injectedOk: false,
                at,
              })
            }
          } catch { /* 审计事件 best-effort：不阻断巡检 */ }
          traceWs(workspace, `watchdog memory watermark workspace=${workspace}: suppressed=${suppression.reason} level=${level} ratio=${textOf(sample.ratioPct)}% signature=${signature}（暂停/hold 期只审计不注入；恢复后首轮仍高水位再注入）`)
          return { ok: true, level, injected: false, suppressed: suppression.reason, signature, decision }
        }
      }
      //  **非当前活跃区 ⇒ 不投递、只记账本**：
      // 高水位时只向「当前活跃区/最新 lead」投递一条；其它区保留进程内去重状态（`injectedAt=at`，避免每轮重复审计）
      // + 写 1 条既有 `selfcheck/suppressed` 审计（source=watchdog-memory-watermark / reason=other-workspace-dedup），
      // ⛔ 不注入/不唤醒（跨区汇总写入目标区那一条文案）。
      if (i.deliver === false) {
        memoryAlertStates.set(workspace, {
          signature,
          level,
          bucketPct: Number.isInteger(sample.bucketPct) ? sample.bucketPct : null,
          injectedAt: at,
        })
        try {
          if (typeof d.appendEvent === 'function') {
            await d.appendEvent(workspace, {
              kind: 'selfcheck/suppressed',
              workspace,
              source: 'watchdog-memory-watermark',
              reason: 'other-workspace-dedup',
              level,
              ratio: Number.isFinite(sample.ratio) ? Math.round(sample.ratio * 10000) / 10000 : null,
              signature,
              injectedTo: null,
              injectedOk: false,
              at,
            })
          }
        } catch { /* 审计事件 best-effort：不阻断巡检 */ }
        traceWs(workspace, `watchdog memory watermark workspace=${workspace}: deduped（多区去重：仅当前活跃区投递；本区仅记账本）level=${level} ratio=${textOf(sample.ratioPct)}% signature=${signature}`)
        return { ok: true, level, injected: false, suppressed: 'other-workspace-dedup', signature, decision }
      }
      // 命中阈值/升级/长提醒/重试 ⇒ 一行文案 + 既有通知漏斗（活动 lead 优先；旧 injectLead 兜底）。
      // R3-B：多区时在唯一投递文案里附「跨区汇总」一句（其它区已仅记账本/看板）。
      const text = buildMemoryAlertText(sample, level, {
        workspace,
        thresholds,
        ...(Number.isInteger(i.otherHighWaterCount) && i.otherHighWaterCount > 0
          ? { otherHighWaterCount: i.otherHighWaterCount }
          : {}),
      })
      const injection = { ok: false, sessionId: null, mode: null, code: 'lead-missing', audit: null, attempts: [] }
      let active
      try { active = await activeLeadTargetOf(workspace, i.stateDoc) } catch { active = undefined }
      const activeSessionId = textOf(active?.sessionId)
      const memoryNoticeContext = { surface: 'watchdog', eventKind: 'selfcheck/injected', reason: 'memory-watermark', level, signature }
      if (activeSessionId !== '') {
        const attempted = await injectNoticeToSession({
          workspace,
          sessionId: activeSessionId,
          text,
          point: 'WATCHDOG',
          key: `memory-watermark:${level}`,
          context: memoryNoticeContext,
          //  live lead 才唤醒（cold ⛔ resume / 门拒 ⇒ 普通注入不变）；
          // wake 失败 ⇒ 单次降级普通注入 + trace 留痕。
          wakeEligible: true,
          wakeFallback: true,
        })
        injection.attempts.push({ stage: 'active-lead', sessionId: activeSessionId, ok: attempted.ok === true, code: attempted.code ?? null })
        if (attempted.ok === true) {
          injection.ok = true
          injection.sessionId = textOf(attempted.targetSessionId) || activeSessionId
          injection.mode = attempted.mode ?? null
          injection.code = textOf(attempted.code) || 'injected'
        } else {
          injection.code = textOf(attempted.code) || 'inject-failed'
        }
      } else {
        injection.code = textOf(active?.code) || 'lead-missing'
        injection.attempts.push({ stage: 'active-lead', sessionId: '', ok: false, code: injection.code })
      }
      // 旧 injectLead 兜底（未接线 injectToSession / 活动 lead 直投失败；沿用既有注入器单一实现，⛔ 二套投递）。
      if (injection.ok !== true && typeof d.injectLead === 'function') {
        let legacyLead = activeSessionId
        if (legacyLead === '') {
          try {
            const resolved = await resolveLeadFn(workspace, i.stateDoc)
            legacyLead = textOf(resolved?.sessionId)
          } catch { legacyLead = '' }
        }
        if (legacyLead !== '') {
          try {
            const result = await d.injectLead({
              workspace,
              sessionId: legacyLead,
              text,
              context: memoryNoticeContext,
            })
            const auditLead = textOf(result?.audit?.targetSessionId) || legacyLead
            injection.attempts.push({ stage: 'legacy-inject', sessionId: auditLead, ok: result?.ok === true, code: textOf(result?.code) || null })
            if (result?.ok === true) {
              injection.ok = true
              injection.sessionId = auditLead
              injection.mode = textOf(result?.mode) || 'inject'
              injection.code = textOf(result?.code) || 'injected'
              injection.audit = isObject(result?.audit) ? result.audit : null
            } else if (injection.code === '' || injection.code === 'lead-missing') {
              injection.code = textOf(result?.code) || 'inject-failed'
            }
          } catch (error) {
            traceWs(workspace, `watchdog memory watermark legacy inject failed workspace=${workspace}: ${String(error)}`)
            injection.code = 'inject-failed'
          }
        }
      }
      if (textOf(injection.code) === '') injection.code = 'inject-failed'
      // 审计：复用既有 selfcheck/injected（reason=memory-watermark）；失败注入 injectedOk:false / injectedTo:null（不伪造）。
      try {
        if (typeof d.appendEvent === 'function') {
          await d.appendEvent(workspace, {
            kind: 'selfcheck/injected',
            workspace,
            reason: 'memory-watermark',
            level,
            ratio: Number.isFinite(sample.ratio) ? Math.round(sample.ratio * 10000) / 10000 : null,
            heapUsed: Number.isFinite(sample.heapUsed) ? sample.heapUsed : null,
            heapLimit: Number.isFinite(sample.heapLimitBytes) ? sample.heapLimitBytes : null,
            heapTotal: Number.isFinite(sample.heapTotal) ? sample.heapTotal : null,
            rss: Number.isFinite(sample.rss) ? sample.rss : null,
            signature,
            injectedTo: injection.ok === true ? injection.sessionId : null,
            injectedMode: injection.ok === true ? injection.mode : null,
            injectedOk: injection.ok === true,
            injectedCode: injection.code,
            ok: injection.ok === true,
            code: injection.code,
            ...(isObject(injection.audit) ? traceAuditFieldsOf({ audit: injection.audit }) : {}),
            at,
          })
        }
      } catch { /* 审计事件 best-effort：不阻断巡检 */ }
      if (injection.ok === true) {
        memoryAlertStates.set(workspace, {
          signature,
          level,
          bucketPct: Number.isInteger(sample.bucketPct) ? sample.bucketPct : null,
          injectedAt: at,
        })
      }
      const reason = textOf(decision.reason)
      traceWs(workspace, `watchdog memory watermark workspace=${workspace} level=${level} ratio=${textOf(sample.ratioPct)}% signature=${signature} reason=${reason || '-'} injected=${injection.ok === true} target=${injection.ok === true ? injection.sessionId : '-'} code=${textOf(injection.code) || '-'}`)
      return { ok: true, level, injected: injection.ok === true, signature, decision, injection }
    } catch (error) {
      traceWs(workspace, `watchdog memory watermark failed workspace=${workspace}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * 早期版本-F13 环R3：
   * **内存水位「强制排队提醒」全局 pass**（`scanOnce` 收集全部工作区 state 快照后每轮**一次**调用）。
   *
   * 语义（写死）：
   *  ① 目标 = 全局最新非终态链（`memory-watch.js#selectLatestNonTerminalChainOf`；非终态判定 =
   *     `status-normalize.js#isTerminalChain` 单一来源，由本文件注入）；本文件只做接线，⛔ 每区重复选取；
   *  ② 目标解析顺序（不猜、不伪造）：a. 该链所属工作区 lead（优先既有通知漏斗 `resolveNotifyTarget`
   * 因果解析 chainId 对象引用；未命中/不可用 ⇒ 既有校验型 `resolveLead`/state leadSession）；
   *     b. a 不可达 ⇒ 该区活动 lead（`activeLeadTargetOf`）；c. 再不可达 ⇒ 只落审计
   *     （`injectedTo:null/injectedOk:false/targetKind:none`，⛔ 编造目标/成功）；
   *  ③ 每轮最多 1 条；去重/升级/回落/6h 长提醒沿用 R1 状态机（`memoryAlertDecisionOf`；签名=目标工作区|level|档位）；
   *  ④ 目标区暂停/秘书 hold ⇒ 只写既有 `selfcheck/suppressed`（reason=paused/secretary-hold）+ trace，不注入
   *     （沿用 R1 语义；去重状态 `injectedAt:null` ⇒ 恢复后首轮仍高水位再注入）；
   *  ⑤ 审计复用既有 `selfcheck/injected`（reason=memory-watermark；payload 有界，加
   *     `targetChainId/targetWorkspace/targetKind(chain-lead|active-lead|none)`；注入尝试与失败均如实）；
   *  ⑥ **零副作用**：⛔ 写 state/看板/attention/告警账本，⛔ 自动暂停/停链/节流；去重状态只存进程内闭包变量；
   *     fail-soft：任何异常只 trace 一行，不抛、不阻断巡检主流程。
   *
   * @param {{selection:object, docs:Array<{workspace:string, stateDoc:object}>, sample:object, nowMs?:number}} input
   * @returns {Promise<{ok:boolean, level:string, injected:boolean, targetKind:string}>}
   */
  async function memoryChainWatermarkPass(input = {}) {
    const i = isObject(input) ? input : {}
    const selection = isObject(i.selection) ? i.selection : {}
    const sample = isObject(i.sample) ? i.sample : {}
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : clock()
    const at = iso(nowMs)
    const targetChainId = textOf(selection.chainId)
    const targetWorkspace = textOf(selection.workspace)
    const docs = Array.isArray(i.docs) ? i.docs : []
    let targetStateDoc
    let targetSettings
    for (const doc of docs) {
      if (!isObject(doc) || textOf(doc.workspace) !== targetWorkspace) continue
      targetStateDoc = isObject(doc.stateDoc) ? doc.stateDoc : doc.state
      targetSettings = isObject(doc.settings) ? doc.settings : undefined
      break
    }
    const stateDoc = isObject(targetStateDoc) ? targetStateDoc : {}
    const traceTarget = `targetChain=${targetChainId || '-'} targetWorkspace=${targetWorkspace || '-'}`
    //  chain pass 用**目标区自身** settings 的阈值（⛔ 全局合并/取最高）。
    const thresholds = memoryThresholdsOfDoc(targetSettings, sample, nowMs)
    try {
      if (thresholds.overrideActive === true || textOf(thresholds.code).startsWith('override-')) {
        traceFn(`watchdog memory watermark chain thresholds source=${textOf(thresholds.source) || 'ratio'} override=${thresholds.overrideActive === true ? 'active' : 'ignored'} code=${textOf(thresholds.code) || '-'} ${traceTarget}`)
      }
      const level = memoryLevelOf(sample, { warnBytes: thresholds.warnBytes, criticalBytes: thresholds.criticalBytes })
      const signature = memorySignatureOf(targetWorkspace, sample, level)
      const previous = memoryChainAlertState
      const decision = memoryAlertDecisionOf(previous, { workspace: targetWorkspace, sample, level, signature }, {
        remindMs: MEMORY_ALERT_REMIND_MS,
        nowMs,
      })
      if (decision.action === 'reset') {
        if (previous !== undefined) {
          memoryChainAlertState = undefined
          traceFn(`watchdog memory watermark chain reset（回落至 warn 以下，ratio=${textOf(sample.ratioPct)}%；清全局目标签名）`)
        }
        return { ok: true, level, injected: false, targetKind: MEMORY_TARGET_KINDS.NONE }
      }
      if (decision.due !== true) {
        if (decision.action === 'adopt') {
          memoryChainAlertState = {
            signature,
            level,
            bucketPct: Number.isInteger(sample.bucketPct) ? sample.bucketPct : null,
            injectedAt: previous?.injectedAt ?? null,
            targetChainId: textOf(previous?.targetChainId),
            targetWorkspace: textOf(previous?.targetWorkspace),
          }
          traceFn(`watchdog memory watermark chain suppressed=${textOf(decision.suppressReason) || 'not-due'} level=${level} ratio=${textOf(sample.ratioPct)}% ${traceTarget}`)
        }
        return { ok: true, level, injected: false, targetKind: MEMORY_TARGET_KINDS.NONE }
      }
      // ④ 目标区暂停/秘书 hold ⇒ 只审计不注入（沿用 R1 语义；去重状态 injectedAt=null ⇒ 恢复后首轮再注入）。
      const suppression = memoryInjectSuppressionOf(stateDoc, nowMs)
      if (suppression.suppressed === true) {
        memoryChainAlertState = {
          signature,
          level,
          bucketPct: Number.isInteger(sample.bucketPct) ? sample.bucketPct : null,
          injectedAt: null,
          targetChainId,
          targetWorkspace,
        }
        try {
          if (typeof d.appendEvent === 'function') {
            await d.appendEvent(targetWorkspace, {
              kind: 'selfcheck/suppressed',
              workspace: targetWorkspace,
              source: 'watchdog-memory-watermark',
              reason: suppression.reason,
              level,
              ratio: Number.isFinite(sample.ratio) ? Math.round(sample.ratio * 10000) / 10000 : null,
              signature,
              ...(suppression.reason === MEMORY_WATERMARK_SUPPRESS_REASONS.PAUSED
                ? { carrier: suppression.carrier }
                : { holdId: suppression.holdId, scope: suppression.scope }),
              targetChainId,
              targetWorkspace,
              targetKind: MEMORY_TARGET_KINDS.NONE,
              injectedTo: null,
              injectedOk: false,
              at,
            })
          }
        } catch { /* 审计事件 best-effort：不阻断巡检 */ }
        traceWs(targetWorkspace, `watchdog memory watermark chain suppressed=${suppression.reason} level=${level} ratio=${textOf(sample.ratioPct)}% ${traceTarget}（目标区暂停/hold 期只审计不注入；恢复后首轮仍高水位再注入）`)
        return { ok: true, level, injected: false, targetKind: MEMORY_TARGET_KINDS.NONE }
      }
      // ②a 目标 = 该链所属工作区的 lead：既有通知漏斗因果解析（chainId 对象引用）→ 校验型 lead 解析。
      let chainLeadSessionId = ''
      let chainLeadSource = ''
      if (notifyResolveEnabled === true) {
        try {
          const resolved = await d.resolveNotifyTarget({
            workspace: targetWorkspace,
            state: stateDoc,
            archivedSessionIds: archivedIdsOf(stateDoc),
            context: { chainId: targetChainId },
          })
          const resolvedId = isObject(resolved) ? textOf(resolved.sessionId) : ''
          if (isObject(resolved) && resolved.ok === true && resolved.legacy !== true && resolvedId !== '') {
            chainLeadSessionId = resolvedId
            chainLeadSource = textOf(resolved.source) || 'notify-funnel'
          }
        } catch { /* fail-soft：漏斗异常 ⇒ 走校验型 lead 解析 */ }
      }
      if (chainLeadSessionId === '') {
        let resolvedLead
        try { resolvedLead = await resolveLeadFn(targetWorkspace, stateDoc) } catch { resolvedLead = undefined }
        const resolvedLeadId = isObject(resolvedLead) ? textOf(resolvedLead.sessionId) : ''
        if (resolvedLeadId !== '') {
          chainLeadSessionId = resolvedLeadId
          chainLeadSource = 'resolve-lead'
        }
      }
      const text = buildMemoryQueueAlertText(sample, level, {
        workspace: targetWorkspace,
        chainId: targetChainId,
        thresholds,
      })
      const noticeContext = {
        surface: 'watchdog',
        eventKind: 'selfcheck/injected',
        reason: 'memory-watermark',
        level,
        signature,
        targetChainId,
        targetWorkspace,
      }
      let injection = {
        ok: false,
        sessionId: null,
        mode: null,
        code: 'lead-missing',
        targetKind: MEMORY_TARGET_KINDS.NONE,
        source: '',
      }
      const injectAttempt = async (sessionId, targetKind) => injectNoticeToSession({
        workspace: targetWorkspace,
        sessionId,
        text,
        point: 'WATCHDOG',
        key: `memory-watermark:${level}`,
        context: noticeContext,
        // 目标区 live lead 才唤醒（逐次按实际 target 判；cold ⛔ resume）。
        wakeEligible: true,
        wakeFallback: true,
      })
      const chainPlan = memoryTargetFallbackDecisionOf({ chainLeadSessionId, code: 'lead-missing' })
      if (chainPlan.targetKind === MEMORY_TARGET_KINDS.CHAIN_LEAD) {
        const attempted = await injectAttempt(chainPlan.sessionId, MEMORY_TARGET_KINDS.CHAIN_LEAD)
        if (attempted.ok === true) {
          injection = {
            ok: true,
            sessionId: textOf(attempted.targetSessionId) || chainPlan.sessionId,
            mode: attempted.mode ?? null,
            code: textOf(attempted.code) || 'injected',
            targetKind: MEMORY_TARGET_KINDS.CHAIN_LEAD,
            source: chainLeadSource,
          }
        } else {
          injection.code = textOf(attempted.code) || 'inject-failed'
        }
      }
      // ②b a 不可达（解析不到/直投失败）⇒ 该区活动 lead（`activeLeadTargetOf`；⛔ 猜目标）。
      let activeLeadCode = ''
      if (injection.ok !== true) {
        let active
        try { active = await activeLeadTargetOf(targetWorkspace, stateDoc) } catch { active = undefined }
        const activeLeadSessionId = textOf(active?.sessionId)
        activeLeadCode = textOf(active?.code)
        const activePlan = memoryTargetFallbackDecisionOf({
          chainLeadSessionId: '',
          activeLeadSessionId,
          code: activeLeadCode || injection.code,
        })
        if (activePlan.targetKind === MEMORY_TARGET_KINDS.ACTIVE_LEAD) {
          if (activePlan.sessionId === chainLeadSessionId) {
            // 同一目标已投递失败 ⇒ 不再重复投递（保持原失败 code，如实审计）。
          } else {
            const attempted = await injectAttempt(activePlan.sessionId, MEMORY_TARGET_KINDS.ACTIVE_LEAD)
            if (attempted.ok === true) {
              injection = {
                ok: true,
                sessionId: textOf(attempted.targetSessionId) || activePlan.sessionId,
                mode: attempted.mode ?? null,
                code: textOf(attempted.code) || 'injected',
                targetKind: MEMORY_TARGET_KINDS.ACTIVE_LEAD,
                source: 'active-lead',
              }
            } else if (injection.code === 'lead-missing') {
              injection.code = textOf(attempted.code) || 'inject-failed'
            }
          }
        } else if (injection.code === 'lead-missing') {
          injection.code = activePlan.code || 'lead-missing'
        }
      }
      // ②c 再不可达 ⇒ 只落审计（targetKind=none，⛔ 伪造目标/成功）。
      if (injection.ok !== true) {
        injection.targetKind = MEMORY_TARGET_KINDS.NONE
        if (textOf(injection.code) === '') injection.code = 'lead-missing'
      }
      // ⑤ 审计：复用既有 selfcheck/injected（reason=memory-watermark；payload 有界；失败如实）。
      try {
        if (typeof d.appendEvent === 'function') {
          await d.appendEvent(targetWorkspace, {
            kind: 'selfcheck/injected',
            workspace: targetWorkspace,
            reason: 'memory-watermark',
            level,
            ratio: Number.isFinite(sample.ratio) ? Math.round(sample.ratio * 10000) / 10000 : null,
            heapUsed: Number.isFinite(sample.heapUsed) ? sample.heapUsed : null,
            heapLimit: Number.isFinite(sample.heapLimitBytes) ? sample.heapLimitBytes : null,
            heapTotal: Number.isFinite(sample.heapTotal) ? sample.heapTotal : null,
            rss: Number.isFinite(sample.rss) ? sample.rss : null,
            signature,
            targetChainId,
            targetWorkspace,
            targetKind: injection.targetKind,
            injectedTo: injection.ok === true ? injection.sessionId : null,
            injectedMode: injection.ok === true ? injection.mode : null,
            injectedOk: injection.ok === true,
            injectedCode: injection.code,
            ok: injection.ok === true,
            code: injection.code,
            at,
          })
        }
      } catch { /* 审计事件 best-effort：不阻断巡检 */ }
      if (injection.ok === true) {
        memoryChainAlertState = {
          signature,
          level,
          bucketPct: Number.isInteger(sample.bucketPct) ? sample.bucketPct : null,
          injectedAt: at,
          targetChainId,
          targetWorkspace,
        }
      }
      traceFn(`watchdog memory watermark chain level=${level} ratio=${textOf(sample.ratioPct)}% signature=${signature} reason=${textOf(decision.reason) || '-'} ${traceTarget} candidates=${Number.isInteger(selection.candidates) ? selection.candidates : 0} targetKind=${injection.targetKind} injected=${injection.ok === true} target=${injection.ok === true ? injection.sessionId : '-'} code=${textOf(injection.code) || '-'}`)
      return { ok: true, level, injected: injection.ok === true, targetKind: injection.targetKind }
    } catch (error) {
      traceFn(`watchdog memory watermark chain failed ${traceTarget}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * **变化即通知**（range-review §2K ②③；在活动闸**之前**执行 ⇒ 不被 activity 抑制）：
   *  1) 纯函数规划（因果 session 分组 + ids hash 幂等）；
   *  2) withState **原子认领**（写 `pending:true` 记录；防 scan/selfCheck 双通道并发重复）；
   *  3) 逐组：直投因果 session（live-first）→ 活动 lead 兜底 → 双失败 fail-loud（单一 alert key）；
   *  4) 成功 ⇒ 既有 `selfcheck/injected` kind + `reason=attention-changed` + 四字段（⛔ 零新 kind）。
   *  5) 记录结果（成功/失败均落；失败同批一次不回刷；fail-loud 保证可见；条目消失/归零 ⇒ 复位）。
   * 未接线（旧单测/旧接线）⇒ `{ok:false, skipped:true}`（旧行为逐字不变）。永不抛。
   * @param {string} workspace
   * @param {object} [stateDocHint] 本轮已读 state 快照（缺省自行 readState）
   * @returns {Promise<{ok:boolean, skipped?:boolean, code?:string, total?:number, groups?:number,
   *   changed?:number, delivered?:number, failed?:number, results?:object[]}>}
   */
  async function attentionChangePass(workspace, stateDocHint) {
    if (notifyDirectEnabled !== true) return { ok: false, skipped: true, code: 'notify-deps-unavailable' }
    //  **停推送**：待裁变化通知不再投递；不认领、
    // 不写 `attentionNotified`、不产生 fail-loud 行（检测/规划/保活代码整块保留在下方，按授权暂停运行）。
    traceWs(workspace, `attention change notice skipped (${SLIM_NO_PUSH_CODE}) workspace=${workspace}`)
    return { ok: true, skipped: true, code: SLIM_NO_PUSH_CODE }
    // 以下检测/规划/认领/投递/保活实现整块保留（授权：停推送 ≠ 删判据；由上方策略闸统一隔离；
    // 如需恢复投递，仅需撤掉上方 return）。
    if (attentionPassInFlight.has(workspace)) return { ok: false, skipped: true, code: 'attention-pass-in-flight' }
    attentionPassInFlight.add(workspace)
    try {
      let stateDoc = isObject(stateDocHint) ? stateDocHint : undefined
      if (stateDoc === undefined) {
        // 早期版本 / v1 兼容退役 R2：schema 闸错误上抛（⛔ 吞成 no-state 静默跳过）。
        try {
          stateDoc = await d.readState(workspace)
        } catch (error) {
          if (isSchemaGateErrorOf(error)) throw error
          stateDoc = undefined
        }
      }
      if (!isObject(stateDoc)) return { ok: false, code: 'no-state' }
      let claimed = []
      let planTotal = 0
      try {
        const claim = await d.withState(workspace, (live) => {
          const archivedIds = archivedIdsOf(live)
          const livePlan = attentionNoticePlanOf(live, undefined, { archivedIds })
          const livePrevious = attentionNotifiedOf(live)
          // attempt2：认领条件纳入 **pending（认领后中断）** —— `changed===true` 已覆盖
          // 「无旧记录」与「旧记录 pending:true（上轮认领后进程中断，无投递结论）」两种可认领情形；
          // ⛔ 不得再按「已存在记录」排除（旧实现把 pending 批次永久过滤 ⇒ 静默丢失 + 记录被降级为普通记录）。
          const claimedGroups = livePlan.groups.filter((group) => group.changed === true
            && (isObject(livePrevious[group.key]) !== true || livePrevious[group.key].pending === true))
          const nextRecords = { ...livePlan.records }
          for (const group of claimedGroups) {
            nextRecords[group.key] = { sessionId: group.sessionId, ids: group.ids.slice(0, ATTENTION_NOTIFIED_CAP), count: group.count, at: null, pending: true }
          }
          if (!isObject(live.selfCheck)) live.selfCheck = {}
          const before = JSON.stringify(attentionNotifiedOf(live))
          const after = JSON.stringify(nextRecords)
          if (before !== after) live.selfCheck.attentionNotified = nextRecords
          return { groups: claimedGroups, total: livePlan.total, groupsCount: livePlan.groups.length }
        })
        claimed = Array.isArray(claim?.groups) ? claim.groups : []
        planTotal = Number.isInteger(claim?.total) ? claim.total : 0
      } catch (error) {
        traceWs(workspace, `attention change notice claim failed workspace=${workspace}: ${String(error)}`)
        return { ok: false, code: 'claim-failed' }
      }
      let delivered = 0
      let failed = 0
      const results = []
      for (const group of claimed) {
        let alertKey = ''
        const text = buildAttentionChangedText(workspace, group)
        const hint = group.sessionId !== ''
          ? {
              sessionId: group.sessionId,
              source: textOf(group.resolution?.source) || 'attributed',
              resolvedVia: textOf(group.resolution?.resolvedVia) || 'explicit',
              tracePath: textOf(group.resolution?.tracePath),
              objectRefs: isObject(group.resolution?.objectRefs) ? group.resolution.objectRefs : undefined,
            }
          : undefined
        const notice = await sendNoticeWithFallback({
          workspace,
          stateDoc,
          text,
          point: 'WATCHDOG-ATTENTION',
          key: group.key,
          context: { surface: 'watchdog-attention', eventKind: 'selfcheck/injected' },
          causalHint: hint,
          causalReason: textOf(group.reason),
          causalSourceId: textOf(group.unresolvedSessionId),
          objectRefsHint: isObject(group.resolution?.objectRefs) ? group.resolution.objectRefs : undefined,
          // 待裁变化通知投递已停用（本函数入口策略闸）；下方实现整块保留、
          // 当前不可达。恢复投递时再恢复 wakeEligible/wakeFallback（⛔ 停用期不保留第二个唤醒落点）。
          wakeEligible: false,
          wakeFallback: false,
        })
        const at = iso(clock())
        if (notice.ok === true) {
          delivered += 1
          try {
            if (typeof d.appendEvent === 'function') {
              await d.appendEvent(workspace, {
                kind: 'selfcheck/injected',
                workspace,
                signature: textOf(isObject(stateDoc.selfCheck) ? stateDoc.selfCheck.signature : ''),
                injectedTo: notice.targetSessionId,
                injectedMode: notice.mode ?? null,
                injectedOk: true,
                injectedCode: notice.code ?? null,
                reason: ATTENTION_CHANGED_REASON,
                reminder: false,
                // B3（attempt2）：⛔ 不再向既有事件追加自造字段（attentionKey/attentionSessionId/
                // attentionIds/attentionCount/attentionBySource 已删除；批次可由 `reason + targetSessionId + tracePath`
                // 定位）。事件仅保留既有字段 + trace 四字段/resolvedVia(+fallbackReason)。
                ...noticeTraceFieldsOf(notice),
                at,
              })
            }
          } catch { /* event best-effort */ }
          results.push({ key: group.key, sessionId: group.sessionId, ok: true, targetSessionId: notice.targetSessionId, resolvedVia: notice.resolvedVia, fallbackReason: textOf(notice.fallbackReason) || null, attempts: notice.attempts })
        } else {
          failed += 1
          alertKey = notifyFallbackFailedKeyOf(textOf(group.sessionId) || textOf(group.unresolvedSessionId))
          results.push({ key: group.key, sessionId: group.sessionId, ok: false, resolvedVia: notice.resolvedVia, fallbackReason: textOf(notice.fallbackReason) || null, alertKey, attempts: notice.attempts })
          try {
            const liveWatchdog = watchdogStateOf(stateDoc)
            const normalizedAlertKey = normalizeAlertKey(alertKey)
            // C10 dismiss 语义（attempt2 一并收口）：TTL 内已 dismiss 的 key ⇒ 不再重复告警/写事件（⛔ 刷屏）。
            const dismissedNow = new Set([...dismissedKeysOf(liveWatchdog, { nowMs: clock() })].map((key) => normalizeAlertKey(key)))
            const exists = liveWatchdog.alerts.some((row) => isObject(row) && normalizeAlertKey(textOf(row.key) || alertKeyOf(row)) === normalizedAlertKey)
            if (exists !== true && dismissedNow.has(normalizedAlertKey) !== true) {
              await pushAlert(workspace, {
                key: alertKey,
                kind: NOTIFY_FAILURE_ALERT_KIND,
                severity: 'critical',
                sessionId: group.sessionId || null,
                title: '待裁变化通知投递失败',
                message: notifyFailureAlertMessageOf({ count: group.count, bySource: group.bySource, code: notice.code }),
                suggestAction: NOTIFY_FAILURE_SUGGEST_ACTION,
                ttlMs: WATCHDOG_ALERT_TTL_MS,
                at,
              })
            }
          } catch { /* fail-loud best-effort */ }
        }
        // 结果记录（成功/失败均落：同批一次、防 60s 周期回刷；失败由 fail-loud alert 保证可见）。
        try {
          await d.withState(workspace, (live) => {
            if (!isObject(live.selfCheck)) live.selfCheck = {}
            const records = attentionNotifiedOf(live)
            records[group.key] = {
              sessionId: group.sessionId,
              ids: group.ids.slice(0, ATTENTION_NOTIFIED_CAP),
              count: group.count,
              at,
              ok: notice.ok === true,
              targetSessionId: notice.targetSessionId,
              resolvedVia: notice.resolvedVia,
              ...(textOf(notice.fallbackReason) === '' ? {} : { fallbackReason: notice.fallbackReason }),
              // attempt2：失败记录落 fail-loud 重建所需的最小字段（key 单一来源/文案来源/
              // 告警行内容），供保活纯函数在账本行被既有 merge 丢弃后**幂等重建**（⛔ 不加事件字段）。
              ...(notice.ok === true ? {} : {
                alertKey,
                bySource: { ...group.bySource },
                ...(textOf(notice.code) === '' ? {} : { code: textOf(notice.code) }),
              }),
            }
            live.selfCheck.attentionNotified = records
            return true
          })
        } catch { /* record best-effort */ }
      }
      // attempt2：**fail-loud 幂等保活**（每轮；未 dismiss/未过 TTL ⇒ 终态前恒可见）。
      // 先按本轮快照只读预判是否需要写盘（`withState` 每次调用都会落盘；无变化 ⇒ 不写，避免空转 churn）；
      // 需要时在写事务内按 ready 状态重算（缺失重建 / lastAt ≤ 5min 刷新 / 处置·dismiss·TTL ⇒ 移除）。
      // ⛔ 不写事件（首发已由 pushAlert 写一次 `watchdog/alert`）；仅账本行变更。
      let keepalive = { added: 0, refreshed: 0, removed: 0, kept: 0 }
      let keepaliveChanged = false
      try {
        const probeNow = clock()
        const probeWatchdog = watchdogStateOf(stateDoc)
        const probeDismissedRows = expireDismissedRows(probeWatchdog.dismissed, { nowMs: probeNow })
        const probeDismissed = dismissedKeysOf({ dismissed: probeDismissedRows }, { nowMs: probeNow })
        const probe = applyNotifyFailureKeepalive(probeWatchdog.alerts, attentionNotifiedOf(stateDoc), { nowMs: probeNow, dismissedKeys: probeDismissed })
        if (probe.changed === true) {
          const synced = await d.withState(workspace, (live) => {
            const nowMs = clock()
            const liveWatchdog = watchdogStateOf(live)
            const dismissedRows = expireDismissedRows(liveWatchdog.dismissed, { nowMs })
            const dismissedKeys = dismissedKeysOf({ dismissed: dismissedRows }, { nowMs })
            const next = applyNotifyFailureKeepalive(liveWatchdog.alerts, attentionNotifiedOf(live), { nowMs, dismissedKeys })
            if (next.changed !== true) return { changed: false }
            if (!isObject(live.watchdog)) live.watchdog = {}
            const holds = Array.isArray(live.watchdog.holds) ? live.watchdog.holds : []
            live.watchdog = {
              lastScanAt: textOf(live.watchdog.lastScanAt) || null,
              alerts: next.alerts,
              dismissed: dismissedRows,
              holds,
            }
            return { changed: true, added: next.added, refreshed: next.refreshed, removed: next.removed, kept: next.kept }
          })
          keepaliveChanged = isObject(synced) && synced.changed === true
          if (keepaliveChanged) keepalive = { added: synced.added, refreshed: synced.refreshed, removed: synced.removed, kept: synced.kept }
        }
      } catch (error) {
        traceWs(workspace, `attention failure keepalive failed workspace=${workspace}: ${String(error)}`)
      }
      if (claimed.length > 0) {
        traceWs(workspace, `attention change notice workspace=${workspace} total=${planTotal} changed=${claimed.length} delivered=${delivered} failed=${failed}`)
      }
      if (keepaliveChanged) {
        traceWs(workspace, `attention failure keepalive workspace=${workspace} added=${keepalive.added} refreshed=${keepalive.refreshed} removed=${keepalive.removed} kept=${keepalive.kept}`)
      }
      return { ok: true, total: planTotal, groups: claimed.length, changed: claimed.length, delivered, failed, results, keepaliveChanged }
    } finally {
      attentionPassInFlight.delete(workspace)
    }
  }

  const state = {
    scanning: false,
    selfChecking: false,
    scanTimer: null,
    selfCheckTimer: null,
    lastScanAt: null,
    lastSelfCheckAt: null,
    lastScanResult: null,
    lastSelfCheckResult: null,
    scans: 0,
    selfChecks: 0,
    lastError: null,
    workspaces: [],
    scanIntervalMs: null,
    selfCheckIntervalMs: null,
  }
  /**
   * G-P2-1：代次号 —— `start()/reschedule()` 是异步的（await 读工作区设置）；
   * `stop()` 自增代次，异步体在每个 await 后检查代次，变化即放弃启动定时器
   * （修复"卸载早于 start 完成 ⇒ stop 清空后 reschedule 又 setInterval"的竞态）。
   */
  let disposedGeneration = 0

  async function settingsOf(workspace) {
    try {
      if (typeof d.loadSettings === 'function') {
        const loaded = await d.loadSettings(workspace)
        if (isObject(loaded) && loaded.ok === true && isObject(loaded.settings)) return loaded.settings
      }
    } catch { /* fall through */ }
    return { ...DEFAULT_WATCHDOG_SETTINGS }
  }

  /** 全局扫描间隔 = 已知 ws settings 最小正数，否则默认 60s。 */
  async function effectiveScanIntervalMs(workspaces) {
    if (Number.isFinite(d.scanIntervalMs) && d.scanIntervalMs > 0) return d.scanIntervalMs
    let min = Infinity
    for (const workspace of workspaces) {
      const settings = await settingsOf(workspace)
      const normalized = normalizeWatchdogSettings(settings)
      const ms = normalized.watchdogScanIntervalSeconds * 1000
      if (ms > 0 && ms < min) min = ms
    }
    return Number.isFinite(min) ? min : DEFAULT_WATCHDOG_SETTINGS.watchdogScanIntervalSeconds * 1000
  }

  /** 全局自检间隔 = 已知 ws settings 最小正数（0=关）；全 0/无设置 ⇒ 20min。 */
  async function effectiveSelfCheckIntervalMs(workspaces) {
    if (Number.isFinite(d.selfCheckIntervalMs) && d.selfCheckIntervalMs > 0) return d.selfCheckIntervalMs
    let min = Infinity
    let enabled = 0
    for (const workspace of workspaces) {
      const settings = await settingsOf(workspace)
      const normalized = normalizeWatchdogSettings(settings)
      if (normalized.selfCheckMinutes === 0) continue
      enabled += 1
      const ms = normalized.selfCheckMinutes * 60000
      if (ms > 0 && ms < min) min = ms
    }
    if (enabled === 0) return null // 全部关闭
    return Number.isFinite(min) ? min : DEFAULT_WATCHDOG_SETTINGS.selfCheckMinutes * 60000
  }

  /**
   * 一轮多工作区巡检（fail-soft：单区失败只 trace，不影响其它区）。
   * 早期环5：**活动闸** — 任务口径无 running/queued 的区跳过巡检（记 `skipped`）。
   * @param {{force?:boolean}} [options]
   * @returns {Promise<object>} `{ok, scanned, skipped, workspaces:number, alerts:number, due:number, failures:number}`
   */
  async function scanOnce(options = {}) {
    if (state.scanning) return { ok: false, code: 'already-running' }
    state.scanning = true
    const startedAt = clock()
    let scanned = 0
    let skipped = 0
    let totalAlerts = 0
    let dueCount = 0
    let failures = 0
    // 早期版本-F13 环1：**每轮采样一次**（进程级；⛔ 新 timer、⛔ 每工作区重复采样）。
    // 早期 R2：判级阈值按各区 settings 的比例 × heapLimit 现算
    // （本机临时覆盖/到期回落由 `memoryThresholdsOf` 现算）；heapLimit 不可得 ⇒ 1.5/1.8GiB 绝对回退
    // （仅 ratio 展示为 null）。
    // 采样异常/usage 非法 ⇒ fail-soft：只 trace 一行，不判级、不注入、不阻断巡检主流程。
    let memorySample = null
    try {
      const usage = memoryUsageFn()
      const heapLimitBytes = heapLimitBytesFn()
      memorySample = memorySampleOf(usage, { heapLimitBytes })
      if (memorySample.ok !== true) {
        traceFn(`watchdog memory sample skipped code=${textOf(memorySample.code) || 'unknown'}`)
      }
    } catch (error) {
      memorySample = null
      traceFn(`watchdog memory sample failed: ${String(error)}`)
    }
    try {
      let workspaces = []
      try {
        const listed = typeof d.knownWorkspaces?.list === 'function' ? await d.knownWorkspaces.list() : { workspaces: [] }
        workspaces = Array.isArray(listed?.workspaces) ? listed.workspaces : []
        state.workspaces = workspaces
      } catch (error) {
        state.lastError = `list-workspaces: ${error instanceof Error ? error.message : String(error)}`
        return { ok: false, code: 'list-workspaces-failed', message: state.lastError }
      }
      // 早期版本-F13 环R3：全工作区 state 快照收集器（watchdogEnabled 工作区；
      // 收集与 scope 活动门解耦 —— 目标选取域 = plan §R3.0.1「全部已知工作区」，随后**一次**全局选取）。
      // `memoryActiveDocs` = 通过既有 scope 活动门的工作区（决定 watchdog 是否工作 + 无目标链时的 R1 兼容路径）。
      const memoryDocs = []
      const memoryActiveDocs = []
      for (const workspace of workspaces) {
        if (typeof workspace !== 'string' || workspace === '') continue
        try {
          const settings = await settingsOf(workspace)
          const normalized = normalizeWatchdogSettings(settings)
          if (normalized.watchdogEnabled !== true) {
            traceWs(workspace, `watchdog skip disabled workspace=${workspace}`)
            continue
          }
          // 早期版本 R6-K：变化通知可能写账本/记录 ⇒ 通知后按需刷新快照（let；下方重读）。
          let stateDoc = await d.readState(workspace)
          memoryDocs.push({ workspace, stateDoc, settings })
          // =====================================================================
          // 早期版本 S 环：**scope 活动门（周期巡检工作条件）**。
          // 存在「进行中/排队/暂停/收口中」的 scope 才工作；全部归档/无 scope ⇒ 不工作：
          // 不扫描告警、不写 watchdog 账本、不自检、不注入、不提示（仅 trace 一行）。未绑定 scope 的活动链/票不管。
          // 早期版本 / F9-B R3：scope 派生读取点已 dual-read `item.state`
          // （v2 账本以持久 5 值为权威、v1/缺失回退旧 8 态派生）——单一实现在 `host/scopes.js#deriveScopeView`，
          // 本文件经 `idle-activation.js#scopeActivityOf/openScopeSummaryOf` 同口径读取，⛔ 不另读/不猜 state。
          // =====================================================================
          const scopeActivity = scopeActivityOf(stateDoc, { nowMs: clock() })
          if (scopeActivity.active !== true) {
            skipped += 1
            traceWs(workspace, `watchdog scan workspace=${workspace}: skipped（无进行中/排队/暂停/收口中的 scope；scope 活动门 reason=${textOf(scopeActivity.reason)}）`)
            continue
          }
          // 早期版本-F13 环R3：记录通过 scope 活动门的活动工作区（R1 兼容路径用；
          // 水位 pass 已改为循环后**全局一次**（见下方），⛔ 每区重复判定/注入）。
          memoryActiveDocs.push({ workspace, stateDoc, settings })
          // 早期环4：暂停审核超时扫描（在活动闸**之前**跑 —— pending-audit 定义域
          // 可能恰好无 running/queued 活动；超时=不暂停+告警，⛔ 不静默 applied、⛔ 不阻断巡检）。
          try {
            if (pauseAuditSweepFn !== undefined) {
              await pauseAuditSweepFn({ workspace, stateDoc, nowMs: clock() })
            }
          } catch (error) {
            traceWs(workspace, `pause audit sweep failed workspace=${workspace}: ${String(error)}`)
          }
          // 早期版本 R3：**活动闸之前的**空闲激活（D2 v2）+ lead liveness
          // 子步骤。D1 定义域恰是「无活跃任务」⇒ 若挂闸后 extraAlertsOf 会永不触发；此处先跑（自带幂等/冷却），
          // 既有告警扫描的活动闸语义**不变**（下面照旧 skip）。
          // 早期环6：**秘书 hold 叠加静默**
          // 判定提前到闸前（空闲激活也须遵循既有 hold 静默语义；critical 告警仍不静默）。
          const holdRows = activeHoldsOf(stateDoc, clock())
          const holdActive = holdRows.length > 0
          const preGate = await idleLivenessPass({
            workspace,
            stateDoc,
            settings: normalized,
            nowMs: clock(),
            holdActive,
          })
          // 早期版本 R6-K：**变化即通知**在活动闸**之前**执行 ——
          // 待裁项变化不依赖 running/queued（旧缺陷：无活跃任务时整区跳过 ⇒ 因果 lead 永远收不到）。
          // 幂等记录（state.selfCheck.attentionNotified）保证只通知一次；未接线/无变化 ⇒ 空转（旧行为不变）。
          try {
            const attentionNotice = await attentionChangePass(workspace, stateDoc)
            if (attentionNotice?.ok === true && (attentionNotice.changed > 0 || attentionNotice.failed > 0)) {
              traceWs(workspace, `watchdog scan workspace=${workspace}: attention-changed total=${attentionNotice.total} changed=${attentionNotice.changed} delivered=${attentionNotice.delivered} failed=${attentionNotice.failed}`)
            }
            // 通知/保活可能写入 watchdog 账本（兜底失败 fail-loud、保活刷新 lastAt）⇒ 后续巡检用**新鲜**快照；
            // 否则下方 `live.watchdog = {alerts: auditedAlerts}` 全量写回会把这批告警行抹掉（实测 R6-11 红）。
            if (attentionNotice?.ok === true && (attentionNotice.changed > 0 || attentionNotice.keepaliveChanged === true)) {
              try { stateDoc = await d.readState(workspace) } catch { /* 保持旧快照 */ }
            }
          } catch (error) {
            traceWs(workspace, `attention change notice failed workspace=${workspace}: ${String(error)}`)
          }
          // 早期版本 S 环：原「无 running/queued 活跃任务 ⇒ 跳过告警扫描」的**票据活动闸已删除**；
          // 工作条件由上方的 scope 活动门决定（有活跃 scope 即照常扫描/自检/注入）。
          if (holdActive) {
            traceWs(workspace, `watchdog scan workspace=${workspace}: secretary-hold active（${textOf(holdRows[0]?.holdId) || 'hold'}）；仅抑制非 critical 注入（账本/事件/升级 tick 照旧）`)
          }
          const thresholds = thresholdsOfSettings(normalized)
          // 早期版本 Ring2 B1：顶层 manager 票若总管会话存活/近期活跃 ⇒ 不报 running-timeout
          // （探测由 index.js 注入：agents 存活 + 进程内 sessionActivityMs；缺省 ⇒ unknown ⇒ O3 旧行为）。
          const scanResult = scanAlerts(stateDoc, {
            now: clock(),
            thresholds,
            ...(typeof d.probeManager === 'function' ? { managerProbe: (ticket) => d.probeManager(ticket) } : {}),
          })
          const standardAlerts = Array.isArray(scanResult?.alerts) ? scanResult.alerts : []
          // 早期版本 R1-A：**state.longRuns 超时未执行巡检**。
          // 只读 state（⛔ 不改结构/字段/事件/settings）；两态：`status=pending`（at 起算未注入/未执行）与
          // `status=injected` 且 `injectedAt` 超阈值（已托管但登记无完成态字段 ⇒ 文案如实「未收到执行记录」）；
          // cancelled / 其它终态 / 锚点不可解析 ⇒ 不产出。命中行沿用既有告警行形状（key=`longrun:<id>`）
          // ⇒ 走既有 merge/冷却/due/注入/审计/账本通道（⛔ 第二套去重/注入）。
          // 扫描异常 fail-soft：只 trace 一行、不阻断主巡检（ticket/chain 告警照常）。
          let longrunAlerts = []
          const longrunEntryByKey = new Map()
          try {
            const longrunNowMs = clock()
            for (const entry of longrunOverdueRowsOf({ state: stateDoc, nowMs: longrunNowMs })) {
              const longrunAlert = buildLongrunPendingAlert(entry, { nowMs: longrunNowMs })
              if (!isObject(longrunAlert)) continue
              longrunAlerts.push(longrunAlert)
              longrunEntryByKey.set(longrunAlert.key, entry)
            }
          } catch (error) {
            longrunAlerts = []
            longrunEntryByKey.clear()
            traceWs(workspace, `watchdog longrun scan failed workspace=${workspace}: ${String(error)}`)
          }
          let extraAlerts = Array.isArray(preGate?.alerts) ? preGate.alerts.filter(isObject) : []
          if (typeof d.extraAlertsOf === 'function') {
            try {
              const extra = await d.extraAlertsOf({ workspace, state: stateDoc, settings: normalized, nowMs: clock(), thresholds })
              extraAlerts = [...extraAlerts, ...(Array.isArray(extra) ? extra.filter(isObject) : [])]
            } catch (error) {
              traceWs(workspace, `watchdog extra alerts failed workspace=${workspace}: ${String(error)}`)
            }
          }
          const currentAlerts = [...extraAlerts, ...longrunAlerts, ...standardAlerts.map((alert) => ({
            ...alert,
            key: alertKeyOf(alert),
            suggestAction: suggestActions(alert),
            at: scanResult.scannedAt,
          }))]
          const previousWatchdog = watchdogStateOf(stateDoc)
          // C10：dismiss 白名单（TTL 内被 dismiss 的 key 不再告警）+ TTL 24h 自动过期。
          const dismissedRows = expireDismissedRows(previousWatchdog.dismissed, { nowMs: clock() })
          const dismissedKeys = dismissedKeysOf({ dismissed: dismissedRows }, { nowMs: clock() })
          const merged = mergeWatchdogAlerts(previousWatchdog.alerts, currentAlerts, {
            nowMs: clock(),
            dismissedKeys,
            // 早期环1 C：running-timeout 提醒点阈值 T = 本区 settings 超时阈值。
            runningTimeoutMs: thresholds.runningTimeoutMs,
          })
          // 早期版本-F11 环2 降噪①：**终态票 timeout 告警立即清** ——
          // 票级告警目标票已终态等价 ⇒ 本轮回写前直接移除（不 refresh、不等 TTL 24h/20min 冷却）；
          // 票缺失/不可判定/非终态 ⇒ 保留（⛔ 不误删）。审计事件在下方 C10 过期循环之后写。
          const terminalPurge = purgeTerminalTicketAlertsOf(merged, stateDoc)
          if (terminalPurge.expired.length > 0) {
            merged.alerts = terminalPurge.alerts
            merged.due = terminalPurge.due
          }
          // 早期版本-F11 环2 降噪②③：**注入侧 actionable 过滤** ——
          // manager-archived info+advisory 摘要 / advisory / info 级告警不进入 lead 注入通道（账本只读保留）；
          // 未知 kind 按旧行为注入 + trace（fail-loud，⛔ 不吞）；非 actionable 行 `notifiedAt` 复位 null（账本如实）。
          const suppressedAlertRows = []
          {
            const actionableDue = []
            for (const alert of merged.due) {
              const decision = actionableAlertDecisionOf(alert, stateDoc)
              if (decision.actionable === true) {
                actionableDue.push(alert)
                if (decision.unknownKind === true) {
                  traceWs(workspace, `watchdog alert filter workspace=${workspace}: unknown alert kind=${textOf(alert.kind)} key=${textOf(alert.key) || alertKeyOf(alert)} 按旧行为注入（fail-loud）`)
                }
                continue
              }
              suppressedAlertRows.push({ key: textOf(alert.key) || alertKeyOf(alert), kind: textOf(alert.kind), reason: decision.reason })
            }
            merged.due = actionableDue
            if (suppressedAlertRows.length > 0) {
              const suppressedKeys = new Set(suppressedAlertRows.map((row) => row.key))
              merged.alerts = merged.alerts.map((row) => {
                if (!isObject(row)) return row
                const key = textOf(row.key) || alertKeyOf(row)
                return suppressedKeys.has(key) ? { ...row, notifiedAt: null } : row
              })
              traceWs(workspace, `watchdog alert filter workspace=${workspace}: non-actionable suppressed=${suppressedAlertRows.length}（不注入；账本保留）kinds=${[...new Set(suppressedAlertRows.map((row) => row.kind))].join(',')}`)
            }
          }
          const lastScanAt = scanResult.scannedAt ?? iso(clock())
          // 落点①：`watchdog/alert` 事件；落点③：注入 lead（同轮上限 3 条，避免刷屏；C9 一行+计数+指针）。
          // 早期版本 R6-K：
          // 新接线可用时，目标解析改**因果来源优先** —— 告警行自带 ticketId/chainId/对象引用 ⇒ 经单一通知
          // 漏斗回溯到其最初会话；投递失败/无因果目标 ⇒ 活动 lead 兜底（trace `fallback-active-lead` +
          // fallbackReason）；⛔ 不再以 legacy `resolveLead`（state.leadSession 主源）为前置闸。
          // 未接线新原语（旧单测/旧接线）⇒ 保持旧路径逐字不变（见下方 else 分支）。
          //  **停推送**：告警只写账本/事件/看板
          // （`state.watchdog.alerts` + `watchdog/alert` 事件 + dismiss/TTL + `workspaceHook` 的 L1–L3 tick
          // 全部保留），不再注入 lead、不再唤醒（含 lead-inactive 独立 wake）。审计如实标 `slim-no-push`。
          // 早期版本 / F9-D R2：本轮无成功注入 ⇒ subject 去重集合恒空（不误抑制 escalation 注入）。
          const injectedSubjectKeys = new Set()
          const injectionAudit = new Map()
          for (const alert of merged.due) {
            const alertKey = textOf(alert.key) || alertKeyOf(alert)
            injectionAudit.set(alertKey, injectionAuditOf({ failCode: SLIM_NO_PUSH_CODE }))
            traceWs(workspace, `watchdog alert delivery disabled (${SLIM_NO_PUSH_CODE}) workspace=${workspace} alert=${alertKey} kind=${textOf(alert.kind)}`)
            try {
              if (typeof d.appendEvent === 'function') {
                // 早期环5 R5-B：payload 走单一构造点（rounds 封顶 + 未送达单独标记）。
                await d.appendEvent(workspace, buildWatchdogAlertEventPayload({ workspace, alert, audit: injectionAudit.get(alertKey), at: iso(clock()) }))
              }
            } catch { /* event best-effort */ }
          }
          // 落点②：state.watchdog（C10：dismissed 记录同处保留，供看板展示/审计； 注入审计写回行）。
          // 早期环6：**保留 `state.watchdog.holds`**（秘书 hold 账本，由 `superagent_watchdog_control` 写；
          // 巡检重建 watchdog 对象时不得丢弃，否则 hold 静默会被下一次 scan 抹掉）。
          const auditedAlerts = applyAlertInjectionAudit(merged.alerts, injectionAudit)
          await d.withState(workspace, (live) => {
            const holds = isObject(live.watchdog) && Array.isArray(live.watchdog.holds) ? live.watchdog.holds : []
            live.watchdog = { lastScanAt, alerts: auditedAlerts, dismissed: dismissedRows, holds }
            return true
          })
          // C10：TTL 过期 ⇒ `watchdog/expired` 审计事件（不再常驻）。
          for (const row of merged.expired) {
            try {
              if (typeof d.appendEvent === 'function') {
                await d.appendEvent(workspace, { kind: 'watchdog/expired', workspace, key: row.key, alertKind: row.kind, firstAt: row.firstAt, ttlMs: row.ttlMs, at: iso(clock()) })
              }
            } catch { /* best-effort */ }
          }
          // 早期版本-F11 环2 降噪①审计：终态票告警立即清 ⇒ 复用既有 `watchdog/expired`
          // kind（⛔ 零新 kind），payload 加 `reason='target-terminal'` + ticketId。
          for (const row of terminalPurge.expired) {
            try {
              if (typeof d.appendEvent === 'function') {
                await d.appendEvent(workspace, {
                  kind: 'watchdog/expired',
                  workspace,
                  key: row.key,
                  alertKind: row.alertKind,
                  ticketId: row.ticketId,
                  firstAt: row.firstAt,
                  reason: 'target-terminal',
                  at: iso(clock()),
                })
              }
            } catch { /* best-effort */ }
          }
          // autoAction=mark-stalled：只读标注（不改状态机；默认不写）。
          if (normalized.watchdogAutoAction === 'mark-stalled') {
            const stalledAlerts = merged.due.filter((alert) => alert.kind === ALERT_KIND.RUNNING_TIMEOUT && textOf(alert.ticketId) !== '')
            if (stalledAlerts.length > 0) {
              try {
                await d.withState(workspace, (live) => {
                  for (const alert of stalledAlerts) {
                    const ticket = isObject(live.tickets) ? live.tickets[alert.ticketId] : undefined
                    if (!isObject(ticket)) continue
                    ticket.stalled = { at: iso(clock()), ageMs: alert.ageMs, kind: alert.kind }
                  }
                  return true
                })
              } catch (error) {
                traceWs(workspace, `watchdog mark-stalled failed workspace=${workspace}: ${String(error)}`)
              }
            }
          }
          // 工作区钩子（⑭ 升级引擎 tick 等）
          if (typeof d.workspaceHook === 'function') {
            try {
              // 早期版本 / F9-D R2：injectedSubjectKeys = 本区本轮告警注入成功的对象集合（只读）；
              // 生产 index.js 转交 `escalationEngine.tick(ws,{suppressedSubjectKeys})` ⇒ 同 subject 一轮只一条注入。
              await d.workspaceHook({ workspace, state: stateDoc, settings: normalized, injectedSubjectKeys })
            } catch (error) {
              traceWs(workspace, `watchdog workspace hook failed workspace=${workspace}: ${String(error)}`)
            }
          }
          scanned += 1
          totalAlerts += merged.alerts.length
          dueCount += merged.due.length
          if (merged.alerts.length > 0) {
            traceWs(workspace, `watchdog scan workspace=${workspace} alerts=${merged.alerts.length} due=${merged.due.length} critical=${merged.alerts.filter((alert) => alert.severity === 'critical').length}`)
          }
        } catch (error) {
          failures += 1
          // 早期版本 / v1 兼容退役 R2：schema 闸错误保留 code（readStateRaw 已落 `state/schema-blocked` 审计一行）。
          const code = isSchemaGateErrorOf(error) ? ` code=${error.code}` : ''
          traceWs(workspace, `watchdog scan workspace failed ${workspace}:${code} ${String(error)}`)
        }
      }
      // 早期版本-F13 环R3 + 早期 R2：**全局内存水位 pass**（每轮一次）：
      //  ① **各区用自身 settings 判自身 level**（比例 × 堆上限 + 本机临时覆盖；⛔ 全局合并/取 min/max/最高）；
      //  ② 最新非终态链所属区**按自身阈值**命中 ⇒ chain pass（targetSettings；单条排队提醒，R1 每区路径整轮不执行）；
      //  ③ 目标区未命中/无目标链 ⇒ R1 每区路径（各区自身阈值；多区去重只投最新 lead 一区，其它区仅记账本）；
      //  ④ 全活动区 normal/unknown ⇒ 清全局目标签名 + 每区 pass 各自 reset（沿用 R1 语义）；
      //  ⑤ 无活动工作区（scope 活动门全不通过）⇒ 整段不工作；fail-soft：异常只 trace 一行、不阻断巡检。
      if (memorySample !== null && memoryActiveDocs.length > 0) {
        try {
          const memoryNowMs = clock()
          const zoneRows = memoryActiveDocs.map((doc) => {
            const thresholdOptions = memoryThresholdOptionsOf(doc.settings, memoryNowMs)
            const thresholds = memoryThresholdsOf(memorySample, thresholdOptions)
            const level = memoryLevelOf(memorySample, { warnBytes: thresholds.warnBytes, criticalBytes: thresholds.criticalBytes })
            return { doc, thresholdOptions, thresholds, level }
          })
          const highRows = zoneRows.filter((row) => row.level === MEMORY_LEVELS.WARN || row.level === MEMORY_LEVELS.CRITICAL)
          let selection = null
          if (highRows.length > 0) {
            try {
              selection = selectLatestNonTerminalChainOf(memoryDocs, { isTerminal: isTerminalChain })
            } catch (error) {
              selection = null
              traceFn(`watchdog memory watermark chain selection failed: ${String(error)}`)
            }
          }
          // chain pass 目标区自身阈值命中才走（目标区未命中 ⇒ 逐区路径，⛔ 全局取最高）。
          let chainTargetDoc
          if (isObject(selection) && selection.ok === true) {
            const targetDoc = memoryDocs.find((doc) => isObject(doc) && textOf(doc.workspace) === textOf(selection.workspace))
            if (isObject(targetDoc)) {
              const targetThresholds = memoryThresholdsOfDoc(targetDoc.settings, memorySample, memoryNowMs)
              const targetLevel = memoryLevelOf(memorySample, { warnBytes: targetThresholds.warnBytes, criticalBytes: targetThresholds.criticalBytes })
              if (targetLevel === MEMORY_LEVELS.WARN || targetLevel === MEMORY_LEVELS.CRITICAL) chainTargetDoc = targetDoc
            }
          }
          if (chainTargetDoc !== undefined) {
            await memoryChainWatermarkPass({ selection, docs: memoryDocs, sample: memorySample, nowMs: memoryNowMs })
          } else {
            if (memoryChainAlertState !== undefined) {
              memoryChainAlertState = undefined
              traceFn('watchdog memory watermark chain reset（回落至 warn 以下，清全局目标签名）')
            }
            const deliverRows = highRows.length > 0 ? highRows : zoneRows
            let targetWorkspace = ''
            if (highRows.length > 0) {
              const deliveryTarget = await memoryDeliveryTargetOf(deliverRows.map((row) => row.doc))
              targetWorkspace = deliveryTarget.ok === true
                ? deliveryTarget.workspace
                : textOf(deliverRows[0]?.doc?.workspace)
            }
            for (const row of zoneRows) {
              const isTarget = highRows.length > 0 && textOf(row.doc.workspace) === targetWorkspace
              await memoryWatchPass({
                workspace: row.doc.workspace,
                stateDoc: row.doc.stateDoc,
                sample: memorySample,
                nowMs: memoryNowMs,
                thresholdOptions: row.thresholdOptions,
                thresholds: row.thresholds,
                ...(highRows.length > 0 ? { deliver: isTarget } : {}),
                ...(isTarget && deliverRows.length > 1 ? { otherHighWaterCount: deliverRows.length - 1 } : {}),
              })
            }
          }
        } catch (error) {
          traceFn(`watchdog memory watermark global pass failed: ${String(error)}`)
        }
      }
      state.scans += 1
      state.lastScanAt = iso(clock())
      state.lastScanResult = { ok: true, scanned, skipped, workspaces: workspaces.length, alerts: totalAlerts, due: dueCount, failures, durationMs: clock() - startedAt }
      state.lastError = failures > 0 ? `workspace-failures:${failures}` : null
      return state.lastScanResult
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error)
      traceFn(`watchdog scan failed: ${state.lastError}`)
      return { ok: false, code: 'internal', message: state.lastError }
    } finally {
      state.scanning = false
    }
  }

  /**
   * 一轮周期自检（汇总全部已知工作区；异常 ⇒ 各 lead 一行摘要+指针；无异常 ⇒ 静默只 trace）。
   * @returns {Promise<object>}
   */
  async function selfCheckOnce() {
    if (state.selfChecking) return { ok: false, code: 'already-running' }
    state.selfChecking = true
    try {
      let workspaces = state.workspaces
      if (!Array.isArray(workspaces) || workspaces.length === 0) {
        try {
          const listed = typeof d.knownWorkspaces?.list === 'function' ? await d.knownWorkspaces.list() : { workspaces: [] }
          workspaces = Array.isArray(listed?.workspaces) ? listed.workspaces : []
        } catch { workspaces = [] }
      }
      let abnormal = 0
      let checked = 0
      let skipped = 0
      let injectedCount = 0
      let suppressedCount = 0
      let lastInjectedTo = null
      let lastInjectedOk = false
      const summaries = []
      for (const workspace of workspaces) {
        if (typeof workspace !== 'string' || workspace === '') continue
        try {
          const settings = await settingsOf(workspace)
          const normalized = normalizeWatchdogSettings(settings)
          if (normalized.selfCheckMinutes === 0) continue
          const stateDoc = await d.readState(workspace)
          // 早期版本 S 环：**scope 活动门（周期自检工作条件）** ——
          // 无进行中/排队/暂停/收口中的 scope（全部归档/无 scope）⇒ 不工作：不自检、不写 state、不发事件、不注入（仅 trace）。
          const scopeActivity = scopeActivityOf(stateDoc, { nowMs: clock() })
          if (scopeActivity.active !== true) {
            skipped += 1
            traceWs(workspace, `selfCheck workspace=${workspace}: skipped（无进行中/排队/暂停/收口中的 scope；scope 活动门 reason=${textOf(scopeActivity.reason)}）`)
            continue
          }
          // 早期版本 R6-K：**变化即通知**在活动闸**之前**执行
          // （不依赖 running/queued；scan 关闭或间隔更长时由此通道兜底）。幂等记录防重复；
          // 未接线新原语 ⇒ 直接返回 skipped（旧行为逐字不变）。
          try {
            const attentionNotice = await attentionChangePass(workspace, stateDoc)
            if (attentionNotice?.ok === true && attentionNotice.changed > 0) {
              traceWs(workspace, `selfCheck workspace=${workspace}: attention-changed total=${attentionNotice.total} changed=${attentionNotice.changed} delivered=${attentionNotice.delivered} failed=${attentionNotice.failed}`)
            }
          } catch (error) {
            traceWs(workspace, `attention change notice failed workspace=${workspace}: ${String(error)}`)
          }
          // 早期版本 S 环：原「无 running/queued 活跃任务 ⇒ 跳过周期自检」的**票据活动闸已删除**；
          // 工作条件由上方 scope 活动门决定；任务计数仍用于 summary/签名。
          const activity = selfCheckActivityOf(stateDoc)
          const taskCounts = activity.counts
          const tickets = isObject(stateDoc?.tickets) ? Object.values(stateDoc.tickets).filter(isObject) : []
          const chains = isObject(stateDoc?.chains) ? Object.values(stateDoc.chains).filter(isObject) : []
          const ticketViews = tickets.map((ticket) => normalizeTicket(ticket))
          // 早期环2 六态口径：needsYou 只计「需要人」（排除 review-pending）；reviewPending 单列。
          // 早期环4 [E.3-④]：**按任务去重** —— `running/needsYou/failed` = 活跃链 + 顶层票
          // （环票折叠进链=1；链父单不计；旧账本父单读视图已 done）。单点实现在 active-tasks.js
          // （与 board counts.activeTasks / client 标题 / superagent_status.activeTasks 四处同口径）。
          const running = taskCounts.running
          const queued = taskCounts.queued
          const needsYou = taskCounts.needsYou
          const failed = taskCounts.failed
          const pausedTasks = taskCounts.pausedTasks
          const activeTasks = taskCounts.activeTasks
          // 兼容字段 `pausedTickets`（票级明细；任务口径看 pausedTasks）。
          const pausedTickets = ticketViews.filter((ticket) => fromTicketStatus(ticket.status) === 'paused').length
          const reviewPending = ticketViews.filter((ticket) => fromTicketStatus(ticket.status) === 'running'
            && isReviewPending(ticket)).length
          const watchdog = watchdogStateOf(stateDoc)
          const alerts = watchdog.alerts.length
          // 早期版本 O2：只计 **running/paused** 链的 pending installGate；stopped/done 残留不算待批
          // （链终态归一 cancelled 见 chain.js `clearTerminalInstallGate`）。
          const installGatePending = chains.filter((chain) => isObject(chain.installGate)
            && textOf(chain.installGate.state) === 'pending'
            && isActiveChainStatus(fromChainStatus(chain))).length
          const chainPaused = chains.filter((chain) => fromChainStatus(chain) === 'paused').length
          const chainNeedsYou = chains.filter((chain) => fromChainStatus(chain) === 'needs_you').length
          let escalations = 0
          if (typeof d.selfCheckExtraOf === 'function') {
            try {
              const extra = await d.selfCheckExtraOf(workspace)
              if (isObject(extra) && Number.isInteger(extra.escalations)) escalations = extra.escalations
            } catch { /* ignore */ }
          }
          // 早期环1 A = 待你裁定统一聚合（与 status/board **同一函数**）。
          // 早期环1 B：自检 summary 补父单交付统计口径（已交付/已交接链父单）。
          const needsAttention = needsAttentionOf(stateDoc)
          const delivery = deliveryStatsOf(stateDoc)
          const summary = {
            workspace,
            // 早期环4：running/needsYou/failed 均为**任务**口径（链按 1 计；环票折叠；父单不计）。
            running,
            queued,
            // needsYou 保留任务口径（活动闸/签名/真异常判定用）；展示行改用 needsAttention（统一聚合）。
            needsYou,
            // 早期环1 A：统一聚合总数（五来源）+ 明细计数（与 status.needsAttention 同源）。
            needsAttention: needsAttention.total,
            needsAttentionBySource: { ...needsAttention.bySource },
            // 早期环1 B：父单交付统计口径（delivered 不含链父单；convertedParents 单列）。
            delivered: delivery.delivered,
            convertedParents: delivery.convertedParents,
            failed,
            pausedTasks,
            activeTasks,
            pausedTickets,
            reviewPending,
            chainNeedsYou,
            alerts,
            installGatePending,
            chainPaused,
            escalations,
            pointer: `${workspace}/${SUPERAGENT_DIR}/state.json（tickets/chains/watchdog/escalations）`,
            at: iso(clock()),
          }
          summaries.push(summary)
          checked += 1
          const hasAbnormal = running > 0 || needsYou > 0 || failed > 0 || alerts > 0 || installGatePending > 0 || chainPaused > 0 || escalations > 0
          if (hasAbnormal) abnormal += 1
          // =====================================================================
          //  **20min 自检 = lead 活性看护唯一周期唤醒通道**
          // 按用户要求
          //
          //  - 每 20min 判定一次、命中即唤醒（⛔ 无「同一会话一次」、⛔ 无「2 次升级 L3」、⛔ 零幂等状态）；
          //  - 按工作项逐条排除后剩余工作 >0 ⇒ 唤醒 live lead；**但 lead 回合进行中/最近窗口内有
          //    真实活动 ⇒ 不判「离开」**（`lead-recently-active`，与 idle 计时区分）；等待态仅 3 类
          //    （workspace paused/hold、install gate pending 链、needs_you(user-question) 票）；
          //  - 体检记录照写（state.selfCheck）；每 tick 每区恰 1 条 `selfcheck/injected|suppressed` 事件；
          //  - cold lead：⛔ resume，只 trace + 看板 attention 行；唤醒通道（wakeEligible/wakeFallback/
          //    live-only/per-lead 冷却）原样复用（⛔ 零新 timer/零新注入点/零新 kind/零新 state 字段）。
          // =====================================================================
          const nowIso = iso(clock())
          const signature = selfCheckSignatureOf(summary)
          const previous = isObject(stateDoc.selfCheck) ? stateDoc.selfCheck : {}
          // A2/D12：保留期清理「只提示不执行」判定（只读；有界 readdir/stat；⛔ 不清理 / ⛔ 写盘 / ⛔ 改 state 结构）。
          // 命中 ⇒ 并入**同一行巡检**（`；` 分隔；⛔ 换行，保持严格一行）。
          const retentionHint = await retentionCleanupHintPassOf({
            workspace,
            stateDoc,
            settings,
            nowMs: clock(),
            probeOf: typeof d.retentionOverdueProbeOf === 'function' ? d.retentionOverdueProbeOf : undefined,
          })
          const retentionHintSuffix = retentionHint.due === true ? `；${retentionHint.text}` : ''
          let retentionHintDelivered = false
          // =====================================================================
          //  **定时巡检（20min 无条件唤醒；去离开判定）**
          //  - 每 tick（scope 活动门通过后）生成一行「链状态 + 可开工 scope + 指针」并投递给每个负责 lead；
          //  - ⛔ 不再看 lead 是否在线/回合进行中/10min 内有活动（旧 `lead-recently-active` 闸已删除）；
          //  - 显式静默（workspace paused / 秘书 hold）仍抑制（用户/秘书显式控制，不是 lead 在线判定）；
          //  - D3：同一 lead 合并一行（行内汇总本区全部可开工 scope），不同 lead 各一行（按 (workspace,sessionId) 去重）；
          //  - 既有唤醒通道原样复用（wakeEligible/wakeFallback + wake 失败单次降级普通注入；降级 code 落 injectedCode）。
          // =====================================================================
          const patrolNowMs = clock()
          // T-20261206-684：跨 scope 依赖的**目标完成谓词**需要源文档（缺源 ⇒ 目标按未完成，fail-closed）；
          // 复用既有 `readScopeSourcesFn`（与候选 A 同一 IO 口径；未接线/失败 ⇒ 保守派生）。
          let patrolScopeSources
          if (typeof readScopeSourcesFn === 'function') {
            try { patrolScopeSources = await readScopeSourcesFn(workspace, stateDoc) } catch { patrolScopeSources = undefined }
          }
          const slotReadings = await slotReadingsOf(workspace, stateDoc)
          // W1：巡检内容按 lead 归属 —— 先备公共入参，逐 target 构建自己的文本（见下方投递循环）。
          const patrolBase = {
            workspace,
            stateDoc,
            nowMs: patrolNowMs,
            ...(isObject(patrolScopeSources) ? { sources: patrolScopeSources } : {}),
            ...slotReadings,
          }
          // 目标选择（D3）：逐 scope 负责会话，按 (workspace,sessionId) 去重；无 scope 目标 ⇒ 既有活动 lead 回退（⛔ 猜目标）。
          const scopeLeads = scopeLeadTargetsOf(stateDoc, {
            nowMs: patrolNowMs,
            ...(isObject(patrolScopeSources) ? { sources: patrolScopeSources } : {}),
            ...slotReadings,
          })
          // W1：按 lead 聚合其**全部未归档 scope**（授权 ③；至少含产生 target 的 scope）——
          // 只影响内容构建，不影响 target 选择/顺序/去重（下方 pushTarget 逐字不变）。
          const scopeIdsByLead = new Map()
          try {
            for (const scope of normalizeScopes(stateDoc)) {
              if (!isObject(scope) || scope.archived === true) continue
              const lead = textOf(scope.leadSessionId)
              const scopeId = textOf(scope.id)
              if (lead === '' || scopeId === '') continue
              if (!scopeIdsByLead.has(lead)) scopeIdsByLead.set(lead, [])
              const list = scopeIdsByLead.get(lead)
              if (!list.includes(scopeId)) list.push(scopeId)
            }
          } catch { /* fail-soft：聚合失败 ⇒ 每 target 至少用产生 target 的 scope */ }
          // ① 显式静默（唯一保留的整行抑制；⛔ 不再按 lead 在线/近况活跃抑制）。
          let suppressReason = ''
          try {
            if (workspacePauseReading(stateDoc, patrolNowMs).paused === true) suppressReason = SELF_CHECK_PATROL_REASONS.PAUSED_OR_HOLD
          } catch { /* fail-soft：读数异常 ⇒ 不据此静默 */ }
          if (suppressReason === '') {
            try {
              if (activeHoldsOf(stateDoc, patrolNowMs).length > 0) suppressReason = SELF_CHECK_PATROL_REASONS.PAUSED_OR_HOLD
            } catch { /* fail-soft：同上 */ }
          }
          const targetRows = []
          const seenTargets = new Set()
          const pushTarget = (sessionId, scopeId) => {
            const id = textOf(sessionId)
            if (id === '') return
            const dedupeKey = `${workspace}\u0000${id}`
            if (seenTargets.has(dedupeKey)) return
            seenTargets.add(dedupeKey)
            targetRows.push({ sessionId: id, scopeId: textOf(scopeId) })
          }
          if (suppressReason === '') {
            for (const target of scopeLeads.targets) pushTarget(target.sessionId, target.scopeId)
            if (targetRows.length === 0) {
              let active
              try { active = await activeLeadTargetOf(workspace, stateDoc) } catch { active = undefined }
              if (isObject(active) && active.ok === true) pushTarget(active.sessionId, '')
              else traceWs(workspace, `selfCheck workspace=${workspace}: ${LEAD_SESSION_MISSING_CODE}（巡检无目标；仅 trace+看板）`)
            }
          }
          // W1：保留期提示只随 fallback/无归属行投递；本 tick 无 fallback 目标 ⇒ 不发（trace，⛔ 塞进 per-scope 行）。
          if (retentionHint.due === true && !targetRows.some((row) => row.scopeId === '')) {
            traceWs(workspace, `selfCheck patrol workspace=${workspace}: 保留期提示未投递（本 tick 无 fallback/无 scope 归属目标；⛔ 不塞进 per-scope 行）`)
          }
          // ② 逐目标投递：cold lead ⇒ 既有看板行（⛔ resume）；live ⇒ 既有唤醒+降级通道。
          const attempted = []
          const coldRows = []
          for (const target of targetRows) {
            // W1：内容按 lead 归属（scopeId='' = fallback 目标 ⇒ 只收 workspace 级无归属内容）。
            const targetScopeMode = target.scopeId === '' ? 'fallback' : 'scopes'
            let targetScopeIds = []
            if (targetScopeMode === 'scopes') {
              targetScopeIds = [...(scopeIdsByLead.get(target.sessionId) ?? [])]
              if (!targetScopeIds.includes(target.scopeId)) targetScopeIds.unshift(target.scopeId)
            }
            let live = false
            if (typeof isLiveSessionFn === 'function') {
              try { live = isLiveSessionFn(target.sessionId) === true } catch { live = false }
            }
            if (live !== true) {
              coldRows.push(target)
              traceWs(workspace, `selfCheck patrol workspace=${workspace}: target=${target.sessionId} scope=${target.scopeId || '-'} cold（不 resume、不投递；仅 trace+看板）`)
              try {
                const coldKey = target.scopeId !== '' ? `lead-inactive:cold:${target.scopeId}` : 'lead-inactive:cold'
                const exists = watchdogStateOf(stateDoc).alerts.some((row) => isObject(row) && textOf(row.key) === coldKey)
                if (exists !== true) {
                  await pushAlert(workspace, {
                    key: coldKey,
                    kind: 'lead-inactive',
                    severity: 'critical',
                    ...(target.scopeId === '' ? {} : { scopeId: target.scopeId }),
                    sessionId: target.sessionId,
                    title: target.scopeId === '' ? '秘书不可唤醒（定时巡检）' : 'scope 负责会话不可唤醒（定时巡检）',
                    message: target.scopeId === ''
                      ? '本区处于活跃 scope，但秘书会话不可达/非 live；定时巡检未投递（⛔ cold resume）。请重开/激活秘书会话，或由用户在看板处理。'
                      : `scope ${target.scopeId} 有进行中工作但负责会话不可达/非 live；定时巡检未投递（⛔ cold resume）。请重开/激活该负责会话，或由用户在看板处理。`,
                    suggestAction: '重开/激活负责会话后继续；⛔ 不自动 cold resume',
                    ttlMs: WATCHDOG_ALERT_TTL_MS,
                    at: nowIso,
                  })
                }
              } catch (error) {
                traceWs(workspace, `selfCheck patrol cold lead attention failed workspace=${workspace}: ${String(error)}`)
              }
              continue
            }
            let notice
            // 每个 target 构建**自己的**文本（target 选择/wake/冷却/审计不变；仅内容归属变化）。
            const targetPatrol = targetScopeMode === 'fallback'
              ? buildSelfCheckPatrolOf({ ...patrolBase, scopeMode: 'fallback' })
              : buildSelfCheckPatrolOf({ ...patrolBase, scopeMode: 'scopes', scopeIds: targetScopeIds })
            const targetText = targetScopeMode === 'fallback' ? `${targetPatrol.text}${retentionHintSuffix}` : targetPatrol.text
            try {
              notice = await injectNoticeToSession({
                workspace,
                sessionId: target.sessionId,
                text: targetText,
                point: 'WATCHDOG-SELFCHECK',
                // 同 tick 去重键（D3）：同一 lead 只一行；跨 tick ⛔ 签名/冷却抑制（每 tick 一行）。
                key: 'self-check:patrol',
                context: { surface: 'watchdog-self-check', eventKind: 'watchdog/self-check' },
                // 既有唤醒通道原样复用（live-only + per-lead 20min 冷却 + 在途单飞；失败降级普通注入 1 次）。
                wakeEligible: true,
                wakeFallback: true,
              })
            } catch (error) {
              notice = { ok: false, code: 'inject-threw', targetSessionId: target.sessionId, mode: null, message: String(error).slice(0, 200) }
            }
            attempted.push({
              sessionId: textOf(notice.targetSessionId) || target.sessionId,
              scopeId: target.scopeId,
              ok: notice.ok === true,
              code: textOf(notice.code) || null,
              notice,
            })
            if (retentionHint.due === true && notice.ok === true && targetScopeMode === 'fallback') retentionHintDelivered = true
            traceWs(workspace, `selfCheck patrol workspace=${workspace} target=${textOf(notice.targetSessionId) || target.sessionId} ${notice.ok === true ? 'ok' : `failed code=${textOf(notice.code) || '-'}`}${notice.wakeFallbackUsed === true ? ` wake-fallback=${textOf(notice.wakeCode) || '-'}` : ''}`)
          }
          // ③ 审计（§2.6.1：成功 injectedCode 非 null；wake 冷却/失败降级成功 ⇒ `wake-fallback:<wakeCode>`）。
          const okRows = attempted.filter((row) => row.ok === true)
          const injectedAttempted = attempted.length > 0
          const coldLead = injectedAttempted !== true && coldRows.length > 0
          let audit = injectionAuditOf({ failCode: LEAD_SESSION_MISSING_CODE })
          if (injectedAttempted) {
            const primary = okRows[0] ?? attempted[0]
            const primaryNotice = isObject(primary.notice) ? primary.notice : {}
            audit = {
              ...injectionAuditOf({
                lead: okRows.length > 0 ? primary.sessionId : '',
                result: { ok: okRows.length > 0, mode: textOf(primaryNotice.mode) || null, code: injectedCodeOf(primaryNotice) },
                failCode: SELF_CHECK_PATROL_CODES.INJECT_FAILED,
              }),
              ...(okRows.length > 0 ? { injectedAt: nowIso } : {}),
              ...noticeTraceFieldsOf({
                targetSessionId: primary.sessionId,
                // 非因果目标（定时巡检=workspace 级）⇒ `active-lead` 标记（⛔ 不伪装因果归属）。
                resolvedVia: NOTIFICATION_TRACE_VIA.ACTIVE_LEAD,
                tracePath: okRows.length > 0 ? `selfcheck-patrol:${primary.sessionId}` : '',
                objectRefs: { chainId: null, ticketId: null, scopeId: primary.scopeId ?? null },
              }),
            }
          }
          const injectedTo = injectedAttempted ? audit.injectedTo : null
          const injectedMode = injectedAttempted ? audit.injectedMode : null
          const injectedOk = injectedAttempted && audit.injectedOk === true
          const injectedCode = injectedAttempted ? audit.injectedCode : null
          const eventReason = suppressReason !== ''
            ? suppressReason
            : (injectedAttempted ? SELF_CHECK_PATROL_REASONS.INJECTED : (coldLead ? SELF_CHECK_PATROL_REASONS.COLD_LEAD : SELF_CHECK_PATROL_REASONS.LEAD_MISSING))
          const counts = {
            running,
            queued,
            needsYou,
            // 早期环1 A：统一聚合总数 + 五来源（与 status/board 同源）。
            needsAttention: needsAttention.total,
            needsAttentionBySource: { ...needsAttention.bySource },
            // 早期环1 B：父单交付统计口径（四处同源）。
            delivered: delivery.delivered,
            convertedParents: delivery.convertedParents,
            failed,
            pausedTasks,
            activeTasks,
            alerts,
            installGatePending,
            chainPaused,
            escalations,
          }
          // A2/D12：去重登记 —— 仅「提示真投递成功」才写签名（签名不变不重复注入；条件消失即清记录）。
          const retentionHintRecord = nextRetentionHintRecordOf({ previous, hint: retentionHint, delivered: retentionHintDelivered, at: nowIso })
          if (retentionHintRecord !== null) summary.retentionHint = retentionHintRecord
          await d.withState(workspace, (live) => {
            // 早期版本 R6-K：**保留变化通知幂等记录** —— 本写点全量替换 `state.selfCheck`
            // 对象，若不保留 `attentionNotified` 会把同一轮/上一轮变化通知记录抹掉 ⇒ 下一轮重复通知（违背幂等）。
            const attentionNotified = isObject(live.selfCheck) && isObject(live.selfCheck.attentionNotified)
              ? live.selfCheck.attentionNotified
              : undefined
            // 早期版本-F11 环1：**保留 scope 督促去重登记** —— 本写点全量替换
            // `state.selfCheck` 对象，若不保留 `scopeNudge` 会把上一轮督促登记抹掉 ⇒ 下一轮重复督促（违背去重）。
            const scopeNudgeRecord = isObject(live.selfCheck) && isObject(live.selfCheck.scopeNudge)
              ? live.selfCheck.scopeNudge
              : undefined
            // 早期版本-F11 环2：**保留 lead 停滞督促去重登记**（同上；否则下一轮重复催）。
            const leadStallRecord = isObject(live.selfCheck) && isObject(live.selfCheck.leadStall)
              ? live.selfCheck.leadStall
              : undefined
            live.selfCheck = {
              ...(attentionNotified === undefined ? {} : { attentionNotified }),
              ...(scopeNudgeRecord === undefined ? {} : { scopeNudge: scopeNudgeRecord }),
              ...(leadStallRecord === undefined ? {} : { leadStall: leadStallRecord }),
              lastCheckAt: nowIso,
              signature,
              summary: { ...summary },
              counts: { ...counts },
              injectedTo: injectedAttempted ? injectedTo : (textOf(previous.injectedTo) || null),
              injectedMode: injectedAttempted ? injectedMode : (textOf(previous.injectedMode) || null),
              injectedOk: injectedAttempted ? injectedOk : (typeof previous.injectedOk === 'boolean' ? previous.injectedOk : null),
              injectedCode: injectedAttempted ? injectedCode : (textOf(previous.injectedCode) || null),
              injectedAt: injectedAttempted && injectedOk ? (textOf(audit.injectedAt) || nowIso) : (textOf(previous.injectedAt) || null),
              // 早期版本 R8b（收敛版）：通知可追踪审计（可选字段追加；注入未发生/无审计 ⇒ 不出现）。
              ...(injectedAttempted ? traceAuditFieldsOf({ audit }) : {}),
            }
            return true
          })
          // ④ 事件：**每 tick 恰 1 条**（注入尝试 ⇒ selfcheck/injected（成功/失败如实）；显式静默/cold/无目标 ⇒ suppressed）。
          //    复用既有 kind；reason 只用 SELF_CHECK_PATROL_REASONS 枚举；⛔ 新 kind/新字段。
          if (injectedAttempted) injectedCount += 1
          else suppressedCount += 1
          if (injectedAttempted && injectedOk) {
            lastInjectedTo = injectedTo
            lastInjectedOk = true
          }
          try {
            if (typeof d.appendEvent === 'function') {
              await d.appendEvent(workspace, {
                kind: injectedAttempted ? 'selfcheck/injected' : 'selfcheck/suppressed',
                workspace,
                signature,
                injectedTo: injectedAttempted ? injectedTo : null,
                injectedMode: injectedAttempted ? injectedMode : null,
                injectedOk: injectedAttempted ? injectedOk : false,
                injectedCode: injectedAttempted ? injectedCode : null,
                reason: eventReason,
                // 既有事件追加通知四字段（保留/判定结果可追溯；旧字段不变、零新 kind）。
                ...notificationTraceEventFieldsOf(audit),
                at: nowIso,
              })
            }
          } catch { /* event best-effort */ }
          if (suppressReason !== '' || injectedAttempted !== true) {
            traceWs(workspace, `selfCheck patrol workspace=${workspace}: 本 tick 未注入 reason=${eventReason}（paused/hold/cold/无目标；⛔ 不伪造已注入）`)
          }
          //  **检测判据保留、投递停用**：scope 督促 / lead 停滞仍每 tick 判定
          // 并写既有去重登记（state.selfCheck.scopeNudge|leadStall），但零注入、零事件（只 trace）。
          const nudgeNowMs = clock()
          const nudgeHoldActive = activeHoldsOf(stateDoc, nudgeNowMs).length > 0
          let scopedNudge = null
          try {
            scopedNudge = await scopeNudgePass({
              workspace,
              stateDoc,
              nowMs: nudgeNowMs,
              holdActive: nudgeHoldActive,
              summaryAttempted: false,
              leadStallRecent: isLeadStallRecentOf(stateDoc, nudgeNowMs),
            })
          } catch (error) {
            traceWs(workspace, `selfCheck scope nudge failed workspace=${workspace}: ${String(error)}`)
          }
          try {
            await leadStallPass({
              workspace,
              stateDoc,
              nowMs: nudgeNowMs,
              holdActive: nudgeHoldActive,
              summaryAttempted: false,
              scopeNudgeRecent: scopedNudge?.injected === true || isScopeNudgeRecentOf(stateDoc, nudgeNowMs),
            })
          } catch (error) {
            traceWs(workspace, `selfCheck lead stall failed workspace=${workspace}: ${String(error)}`)
          }
          if (hasAbnormal !== true) traceWs(workspace, `selfCheck workspace=${workspace}: quiet（无异常计数；巡检 reason=${eventReason}）`)
        } catch (error) {
          // 早期版本 / v1 兼容退役 R2：schema 闸错误保留 code（readStateRaw 已落审计一行；⛔ 仅 trace）。
          const code = isSchemaGateErrorOf(error) ? ` code=${error.code}` : ''
          traceWs(workspace, `selfCheck workspace failed ${workspace}:${code} ${String(error)}`)
        }
      }
      state.selfChecks += 1
      state.lastSelfCheckAt = iso(clock())
      state.lastSelfCheckResult = {
        ok: true,
        checked,
        abnormal,
        summaries: summaries.length,
        injected: injectedCount,
        suppressed: suppressedCount,
        skipped,
        injectedTo: lastInjectedTo,
        injectedOk: lastInjectedOk,
      }
      if (abnormal === 0) traceFn(`selfCheck done: quiet workspaces=${summaries.length} skipped=${skipped}`)
      return state.lastSelfCheckResult
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error)
      traceFn(`selfCheck failed: ${state.lastError}`)
      return { ok: false, code: 'internal', message: state.lastError }
    } finally {
      state.selfChecking = false
    }
  }

  /** 重新按当前工作区设置调整定时器间隔（幂等；测试可直接跳过）。 */
  async function reschedule() {
    try {
      const generation = disposedGeneration
      let workspaces = state.workspaces
      if (!Array.isArray(workspaces) || workspaces.length === 0) {
        try {
          const listed = typeof d.knownWorkspaces?.list === 'function' ? await d.knownWorkspaces.list() : { workspaces: [] }
          workspaces = Array.isArray(listed?.workspaces) ? listed.workspaces : []
          state.workspaces = workspaces
        } catch { workspaces = [] }
      }
      const scanMs = await effectiveScanIntervalMs(workspaces)
      const selfCheckMs = await effectiveSelfCheckIntervalMs(workspaces)
      // G-P2-1：异步读设置期间已 stop（插件卸载）⇒ 不再安装任何定时器。
      if (generation !== disposedGeneration) return { ok: false, code: 'disposed', scanIntervalMs: state.scanIntervalMs, selfCheckIntervalMs: state.selfCheckIntervalMs }
      if (Number.isFinite(scanMs) && scanMs !== state.scanIntervalMs) {
        state.scanIntervalMs = scanMs
        if (state.scanTimer !== null) clearInterval(state.scanTimer)
        state.scanTimer = setInterval(() => { scanOnce().catch(() => {}) }, scanMs)
        state.scanTimer?.unref?.()
        traceFn(`watchdog scan timer: ${scanMs}ms`)
      }
      if (selfCheckMs !== null && selfCheckMs !== state.selfCheckIntervalMs) {
        state.selfCheckIntervalMs = selfCheckMs
        if (state.selfCheckTimer !== null) clearInterval(state.selfCheckTimer)
        state.selfCheckTimer = setInterval(() => { selfCheckOnce().catch(() => {}) }, selfCheckMs)
        state.selfCheckTimer?.unref?.()
        traceFn(`watchdog selfCheck timer: ${selfCheckMs}ms`)
      }
      if (selfCheckMs === null && state.selfCheckTimer !== null) {
        clearInterval(state.selfCheckTimer)
        state.selfCheckTimer = null
        state.selfCheckIntervalMs = null
      }
      return { ok: true, scanIntervalMs: state.scanIntervalMs, selfCheckIntervalMs: state.selfCheckIntervalMs }
    } catch (error) {
      traceFn(`watchdog reschedule failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /** 启动定时器（非阻塞 .unref；永不抛）。 */
  async function start() {
    try {
      const generation = disposedGeneration
      await reschedule()
      // G-P2-1：start 的 await 期间被 stop（卸载）⇒ 如实返回，不报"已启动"。
      if (generation !== disposedGeneration) return { ok: false, code: 'disposed', scanning: false }
      state.lastError = null
      return { ok: true, scanning: state.scanTimer !== null, scanIntervalMs: state.scanIntervalMs, selfCheckIntervalMs: state.selfCheckIntervalMs }
    } catch (error) {
      state.lastError = error instanceof Error ? error.message : String(error)
      return { ok: false, code: 'timer-failed', message: state.lastError }
    }
  }

  /** 停止定时器（幂等）。 */
  function stop() {
    // G-P2-1：先自增代次 ⇒ 在途 start/reschedule 的异步体在下一个检查点放弃安装定时器。
    disposedGeneration += 1
    for (const key of ['scanTimer', 'selfCheckTimer']) {
      if (state[key] !== null) {
        try { clearInterval(state[key]) } catch { /* best-effort */ }
        state[key] = null
      }
    }
    return { ok: true }
  }

  /** 只读状态（看板心跳/诊断）。 */
  function status() {
    return {
      ok: true,
      enabled: true,
      lastScanAt: state.lastScanAt,
      lastSelfCheckAt: state.lastSelfCheckAt,
      scans: state.scans,
      selfChecks: state.selfChecks,
      scanning: state.scanning,
      selfChecking: state.selfChecking,
      workspaces: state.workspaces.length,
      scanIntervalMs: state.scanIntervalMs,
      selfCheckIntervalMs: state.selfCheckIntervalMs,
      lastError: state.lastError,
      lastScanResult: state.lastScanResult,
      lastSelfCheckResult: state.lastSelfCheckResult,
      // 早期环5：最近一次周期自检的**真实注入目标**（status 直接可断言；
      // 无成功注入 ⇒ null/false，⛔ 不伪造）。
      lastSelfCheckTarget: isObject(state.lastSelfCheckResult) ? (state.lastSelfCheckResult.injectedTo ?? null) : null,
      lastSelfCheckInjectedOk: isObject(state.lastSelfCheckResult) ? state.lastSelfCheckResult.injectedOk === true : false,
      // 早期版本 S 环：周期自检/巡检工作条件＝scope 活动门
      // （存在进行中/排队/暂停/收口中的 scope 才工作；全部归档/无 scope ⇒ 不工作）。
      selfCheckGate: 'scope:active',
      selfCheckLongRemindMs: SELF_CHECK_LONG_REMIND_MS,
    }
  }

  /** 列出当前已知工作区（看板/工具/诊断）。 */
  async function listWorkspaces() {
    try {
      const listed = typeof d.knownWorkspaces?.list === 'function' ? await d.knownWorkspaces.list() : { workspaces: [] }
      return listed
    } catch (error) {
      return { workspaces: [], sources: { error: String(error) } }
    }
  }

  /**
   * 追加一条外部告警（⑱ 回合异常 / 其他即时探测器）：写该区 state.watchdog.alerts + `watchdog/alert` 事件。
   * 同 key 更新（不重复）；与巡检共用冷却（notifiedAt 由调用方决定）。
   * @param {string} workspace
   * @param {object} alert ⑬ 告警形状
   * @returns {Promise<{ok:boolean, key?:string, code?:string}>}
   */
  async function pushAlert(workspace, alert) {
    try {
      if (typeof workspace !== 'string' || workspace === '' || !isObject(alert)) return { ok: false, code: 'bad-input' }
      const key = textOf(alert.key) || alertKeyOf(alert)
      const normalized = {
        ...alert,
        key,
        kind: textOf(alert.kind) || 'watchdog-alert',
        severity: ['critical', 'warning', 'info'].includes(textOf(alert.severity)) ? textOf(alert.severity) : 'warning',
        message: textOf(alert.message),
        suggestAction: textOf(alert.suggestAction) || suggestActions(alert),
        at: textOf(alert.at) || iso(clock()),
      }
      await d.withState(workspace, (live) => {
        const previousWatchdog = watchdogStateOf(live)
        const dismissedRows = expireDismissedRows(previousWatchdog.dismissed, { nowMs: clock() })
        const dismissedKeys = dismissedKeysOf({ dismissed: dismissedRows }, { nowMs: clock() })
        const merged = mergeWatchdogAlerts(previousWatchdog.alerts, [normalized], { nowMs: clock(), dismissedKeys })
        // 早期环6：保留秘书 hold 账本（同上；pushAlert 不得抹掉 `state.watchdog.holds`）。
        const holds = isObject(live.watchdog) && Array.isArray(live.watchdog.holds) ? live.watchdog.holds : []
        live.watchdog = {
          lastScanAt: isObject(live.watchdog) ? textOf(live.watchdog.lastScanAt) || null : null,
          alerts: merged.alerts,
          dismissed: dismissedRows,
          holds,
        }
        return true
      })
      if (typeof d.appendEvent === 'function') {
        // 早期环5 R5-B：rounds 同样封顶（外部告警无注入审计字段 ⇒ 保持原 payload 形状）。
        const rounds = Number.isInteger(normalized.rounds) ? Math.min(normalized.rounds, WATCHDOG_ALERT_ROUNDS_CAP) : 1
        await d.appendEvent(workspace, {
          kind: 'watchdog/alert',
          workspace,
          ticketId: normalized.ticketId ?? null,
          chainId: normalized.chainId ?? null,
          sessionId: normalized.sessionId ?? null,
          ...(textOf(normalized.scopeId) === '' ? {} : { scopeId: textOf(normalized.scopeId) }),
          alertKind: normalized.kind,
          severity: normalized.severity,
          ageMs: normalized.ageMs ?? 0,
          rounds,
          message: normalized.message,
          at: normalized.at,
        })
      }
      traceWs(workspace, `watchdog push ${key} workspace=${workspace}`)
      return { ok: true, key }
    } catch (error) {
      traceWs(workspace, `watchdog pushAlert failed ${workspace}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /**
   * 早期版本 C10：**dismiss 一条告警**（看板入口 `POST /superagent/api/action {action:'watchdog.dismiss', key}`）。
   *
   * 语义：把该 key 从 `state.watchdog.alerts` 移除 + 写入 `state.watchdog.dismissed[]`（TTL 24h 内该 key
   * 不再重复告警/注入；TTL 后自动失效）+ 审计事件 `watchdog/dismissed`。幂等（重复 dismiss 更新 at）。
   *
   * @param {string} workspace
   * @param {string} key 告警 key（`alertKeyOf` 形状：`kind:subject`）
   * @param {{by?:string, reason?:string, at?:string}} [options]
   * @returns {Promise<{ok:boolean, key?:string, removed?:boolean, dismissedCount?:number, code?:string}>}
   */
  async function dismissAlert(workspace, key, options = {}) {
    const opts = isObject(options) ? options : {}
    const keyText = textOf(key)
    if (typeof workspace !== 'string' || workspace === '' || keyText === '') return { ok: false, code: 'bad-input' }
    try {
      const at = textOf(opts.at) || iso(clock())
      const record = {
        key: keyText,
        at,
        by: textOf(opts.by) || 'unknown',
        ...(textOf(opts.reason) === '' ? {} : { reason: textOf(opts.reason).slice(0, 200) }),
      }
      let removed = false
      let dismissedCount = 0
      await d.withState(workspace, (live) => {
        const current = watchdogStateOf(live)
        const keptAlerts = current.alerts.filter((alert) => {
          const alertKey = textOf(alert.key) || alertKeyOf(alert)
          if (alertKey === keyText) { removed = true; return false }
          return true
        })
        const keptDismissed = expireDismissedRows(current.dismissed, { nowMs: clock() }).filter((row) => textOf(row.key) !== keyText)
        keptDismissed.push(record)
        if (!isObject(live.watchdog)) live.watchdog = {}
        live.watchdog = {
          lastScanAt: current.lastScanAt,
          alerts: keptAlerts,
          dismissed: keptDismissed.slice(-WATCHDOG_DISMISSED_CAP),
        }
        dismissedCount = live.watchdog.dismissed.length
        return true
      })
      try {
        if (typeof d.appendEvent === 'function') {
          await d.appendEvent(workspace, { kind: 'watchdog/dismissed', workspace, key: keyText, removed, by: record.by, reason: record.reason ?? null, at })
        }
      } catch { /* best-effort */ }
      traceWs(workspace, `watchdog dismiss ${keyText} workspace=${workspace} removed=${removed} by=${record.by}`)
      return { ok: true, key: keyText, removed, dismissedCount }
    } catch (error) {
      traceWs(workspace, `watchdog dismissAlert failed ${workspace}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /** 读一个工作区的 watchdog 账本（看板/诊断用；不触发扫描）。 */
  async function snapshotOf(workspace) {
    try {
      if (typeof workspace !== 'string' || workspace === '') return { lastScanAt: null, alerts: [], dismissed: [] }
      const stateDoc = await d.readState(workspace)
      return watchdogStateOf(stateDoc)
    } catch (error) {
      // 早期版本 / v1 兼容退役 R2：schema 闸错误 → 结构化错误字段（⛔ 静默空快照冒充「无告警」）。
      if (isSchemaGateErrorOf(error)) {
        return {
          lastScanAt: null,
          alerts: [],
          dismissed: [],
          ok: false,
          code: error.code,
          message: error instanceof Error ? error.message : String(error),
          schemaVersion: error.schemaVersion ?? null,
          ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
          ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
        }
      }
      return { lastScanAt: null, alerts: [], dismissed: [] }
    }
  }

  return { scanOnce, selfCheckOnce, start, stop, status, listWorkspaces, pushAlert, dismissAlert, snapshotOf, reschedule, rules: DEFAULT_WATCHDOG_SETTINGS }
}
