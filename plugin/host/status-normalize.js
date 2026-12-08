/**
 * status-normalize.js — 早期版本 / 0.6.37 环2
 *
 * **统一状态机唯一权威（票 + 链）**：
 *   queued / running / paused / needs_you / done / abandoned（六态；⛔ 第七态不存在）。
 *   `abandoned`（早期版本 / F9-C R1：显式废弃＝需求取消/放弃，
 *     ⛔ 失败/完成；仅 lead 在用户明话后经 `superagent_{ticket,chain,scope}_abandon` 执行；
 * `done` 不可废弃（只能归档隐藏））。
 *   R2（T-20261205-654）：`stopped` 已从词表删除 ⇒ 旧账本/快照里的 `stopped` 读时归一为
 *   `paused`（见 `LEGACY_PAUSE_STATUS_MAP`），写路径 `transition(...,'stopped')` 同样落 `paused`；
 *   `chain_stop`/`ticket_stop` 保留为等价别名（可恢复，不再产生终态）。
 *
 * 提供四类能力（全部纯函数、零 IO、零副作用；可被 host 任意模块与测试直接引用）：
 *  1) 常量：六态 / needs_you reason / 终态 / 活跃 / 可重试 / 可归档 / 旧值映射表 / 显示文案；
 *  2) 读时归一化：`normalizeTicket` / `normalizeChain` / `normalizeState` —— 只返回**派生视图**，
 *     ⛔ 不写回、不改入参（旧账本只做读时归一化，写路径才落新态）；
 *  3) 判定（单一口径）：`isTerminalStatus` / `isActiveStatus` / `isRetryableStatus` /
 *     `isTicketSettledForChain` / `isHumanNeedsYou` / `isTerminalEquivalentTicket` /
 *     `isArchivableTicket` / `isArchivableChain` 等；
 *  4) 兼容入口：`fromStatus`/`fromTicketStatus`/`fromChainStatus`（写路径先算逻辑 from 再迁移）、
 *     `legacyViewCountsOf`（只读诊断计数，供 `superagent_status` 的 legacyView 字段）。
 *
 * 旧→新映射（design-card §B.2；早期环3 同批修正 R2 遗留注释）：
 * 票：failed → needs_you(reason=failed)；interrupted → needs_you(reason=interrupted)；
 *       blocked_memory → needs_you(reason=memory-blocked)；未知/空/损坏 → needs_you(reason=unknown)；
 *       needs_you 按 review.state=pending ⇒ review-pending / pendingDecision ⇒ user-question / 否则 unknown。
 * 链：paused(failed 族) → needs_you(reason=同名)；paused(needs_you) → needs_you(unknown)；
 *       paused(review-pending) → **保持 paused(review-pending) 仅作旧账本读保真**（⛔ 无任何生产写路径：
 * 裁定 7 起「审阅等待 = running；仅交不到总管 = queued」，新流程不再产生该值）；
 *       paused(install-gate/hold-next-ring/user) → 保持 paused（pauseReason 派生）；
 *       R3（T-20261205-655）：旧 `status='failed'` 是**幽灵状态**（不在六态词表、也不是链终态）⇒
 *         needs_you(reason=failed)（`LEGACY_CHAIN_STATUS_MAP`）；⛔ 不写回、⛔ 不新增状态值；
 *       stopped → paused（R2 `LEGACY_PAUSE_STATUS_MAP`）；done/queued/running 原样；未知 → needs_you(unknown)。
 *
 * needs_you 的双重身份（R4 / T-20261205-656；**语义零变**）：
 *  - **状态**：`needs_you` 是六态之一（工作流中途「等人处理」），**不是终态**；paused 也不是终态（可恢复）。
 *  - **终态等价 reason**：仅当 `needsYouReason ∈ TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS`
 *    （failed/interrupted/memory-blocked）时，完成报告/归档/上下文清理等**终态口径**才把该票当终态。
 *  - **唯一判定入口** = `isTerminalEquivalentTicket(ticket)`（六态归一后先判真终态，再看 reason）；
 *    ⛔ 消费方不得另写状态/reason 集合。区分：`isTicketSettledForChain` 的 needs_you 是**全部**
 *    needs_you（链推进「已结算」口径），⛔ 不能当终态判定用。
 *  - 常量定义与**消费点清单**见下方 `TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS` 注释。
 *
 * 约束（design-card §A.1）：零 `@deepseek-ai/*` import；不 import 任何本地模块（避免环）；永不抛。
 * 例外（早期版本 R7-B2 / M-03）：`toMs` / `dayStamp` 实现下沉到零依赖 leaf
 * `host/time.js`，本模块**只 re-export**（同为单一来源；leaf 无 import ⇒ 无环，API 逐字不变）。
 */

// ---------------------------------------------------------------------------
// 常量（唯一权威）
// ---------------------------------------------------------------------------

/**
 * 统一六态（票/链共用同一词表）。
 * 早期版本 / F9-C R1：+`ABANDONED`（废弃＝需求取消/放弃；⛔ 失败/完成）；
 * R2（T-20261205-654）：删除 `STOPPED`（与 `PAUSED` 语义重叠）⇒ 六态；
 * 旧值 `stopped` 只经 `LEGACY_PAUSE_STATUS_MAP` 读归一为 `paused`，⛔ 不再写。
 */
export const UNIFIED_STATUS = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  PAUSED: 'paused',
  NEEDS_YOU: 'needs_you',
  DONE: 'done',
  ABANDONED: 'abandoned',
})

/** 六态值数组（按状态机表顺序）。 */
export const UNIFIED_STATUSES = Object.freeze(Object.values(UNIFIED_STATUS))

/** `needs_you` 的原因短标签（kebab-case；落 `needsYouReason`）。 */
export const NEEDS_YOU_REASON = Object.freeze({
  FAILED: 'failed',
  INTERRUPTED: 'interrupted',
  MEMORY_BLOCKED: 'memory-blocked',
  UNKNOWN: 'unknown',
  REVIEW_PENDING: 'review-pending',
  WORKER_LOST: 'worker-lost',
  USER_QUESTION: 'user-question',
  // 早期版本 / F9-D R1：执行者会话已结算但票仍 running
  // 且**无有效报告**（无 report 工具落账、无文本兜底结构化报告）⇒ settle 即时判定写入此 reason
  // （⛔ 不等 running-timeout；判定/文案见 host/worker-lifecycle.js）。
  WORKER_NO_REPORT: 'worker-no-report',
})

/** 全部 reason 值。 */
export const NEEDS_YOU_REASONS = Object.freeze(Object.values(NEEDS_YOU_REASON))

/**
 * 真终态：不可迁出（重试走 resetForRetry；废弃走显式 restore / `superagent_*_abandon({action:'restore'})`）。
 * 早期版本 / F9-C R1：`abandoned` 同属终态（非活跃、不计失败/超时、可归档）。
 */
export const TERMINAL_STATUSES = Object.freeze(['done', 'abandoned'])

/** 非终态＝活跃任务口径（design-card §A.5）。 */
export const ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'paused', 'needs_you'])

/**
 * 可重试（resetForRetry）口径：done/needs_you；旧 failed/interrupted/blocked_memory 经归一化后为
 * needs_you ⇒ 可重试。⛔ `paused`（含旧 stopped）不在其中：暂停是「恢复 resume」，不是重试；
 * ⛔ `abandoned` 不在其中：误废只能走显式 restore（不是 retry）。
 */
export const RETRYABLE_STATUSES = Object.freeze(['done', 'needs_you'])

/**
 * 「需要人处理」的 needs_you reason（watchdog/告警/activeTasks 口径）。
 * ⛔ review-pending 不在其中：等总管审阅是内部等待（lead 裁定 3/4），不计需要人、不告警。
 */
export const HUMAN_NEEDS_YOU_REASONS = Object.freeze([
  'failed',
  'interrupted',
  'memory-blocked',
  'worker-lost',
  // 早期版本 / F9-D R1：settle 无报告 = 需人处置（retry/stop），计入「人等」聚合。
  'worker-no-report',
  'unknown',
  'user-question',
])

/**
 * 终态等价 needs_you reason（可归档/完成报告「失败也报」口径，design-card §A.5）。
 *
 * **双重身份的边界（R4 / T-20261205-656；语义零变）**：
 *  - `needs_you` 本身是**工作状态**（六态之一，⛔ 不是终态）；
 *  - 只有 reason 落在本集合时，终态口径（完成报告/归档/可切链/上下文清理）才把它当终态；
 *  - **唯一判定入口** = `isTerminalEquivalentTicket`（⛔ 别处不得另写数组/ reason 分支）。
 *
 * **全仓唯一字面量**：本行是唯一定义，其它模块（含测试）必须 import 本常量；
 * R2/R3/R4 期间已删除的副本：memory.js、secretary-report.js（都改为 import 本常量）。
 *
 * **消费点清单**（R4 核对，路径相对 `plugin/host/`）：
 *  - 唯一入口：本文件 `isTerminalEquivalentTicket`（`isArchivableTicket` 复用同口径）；
 *  - 走唯一入口的消费方：needs-attention.js（isTerminalTicketIdOf）、panel-tidy.js、secretary-report.js
 *    （shouldReportTicket）、tools/ticket.js（ticket_stop 守卫）、chain-ring-guard.js（守卫⑤）、
 *    apply-wire-4.js（escalation facts）、watchdog-runner.js（告警/清理）、agents-cleanup.js（归档总管引用）、
 *    tools-main.js、board-snapshot.js；
 *  - 直接消费常量的 reason 子集统计：active-tasks.js（failed 计数）、review-compliance.js（failed 计数）、
 *    idle-activation.js、m5-compaction-engine.js（可切链终态）、memory.js（落档校验）、
 *    secretary-report.js（下一步建议失败族）；
 *  - 旧值读等价：`normalizeTicket({status:'failed'}) → needs_you(failed)`（LEGACY_TICKET_STATUS_MAP）。
 */
export const TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS = Object.freeze(['failed', 'interrupted', 'memory-blocked'])

/** 旧票状态 → 新视图映射（唯一来源；未知值另行处理为 needs_you(unknown)）。 */
export const LEGACY_TICKET_STATUS_MAP = Object.freeze({
  failed: Object.freeze({ status: 'needs_you', reason: 'failed' }),
  interrupted: Object.freeze({ status: 'needs_you', reason: 'interrupted' }),
  blocked_memory: Object.freeze({ status: 'needs_you', reason: 'memory-blocked' }),
})

/**
 * R2（T-20261205-654）：旧「可恢复停止」→ `paused` 的读/写归一（票/链共用）。
 * `stopped` 已从状态词表删除；旧账本/归档快照/旧工具调用仍可能带该值 ⇒ 一律归一为可恢复的
 * `paused`（⛔ 不新增第七态、⛔ 不改写磁盘历史行）。
 */
export const LEGACY_PAUSE_STATUS_MAP = Object.freeze({
  stopped: 'paused',
})

/**
 * R3（T-20261205-655）：旧**链**状态 → needs_you reason（failed 归位）。
 *
 * `failed` 是幽灵状态：从未在六态词表内，也不是链终态；旧账本/归档快照里可能残留
 * `chain.status='failed'` ⇒ 只读归一为 `needs_you(reason=failed)`（⛔ 不改写磁盘历史行、
 * ⛔ 不新增状态值）。与 `LEGACY_TICKET_STATUS_MAP` 同形（票侧早已有 failed 映射）。
 */
export const LEGACY_CHAIN_STATUS_MAP = Object.freeze({
  failed: Object.freeze({ status: 'needs_you', reason: 'failed' }),
})

/** 旧的「停止」值是否为可恢复停止（读归一用；非旧值 ⇒ false）。 */
export function isLegacyPauseStatus(value) {
  return textOf(value) === 'stopped'
}

/** 旧链 pausedReason → needs_you reason（失败族；见 head 注释）。 */
const LEGACY_CHAIN_NEEDS_YOU_PAUSE_REASONS = Object.freeze({
  failed: 'failed',
  'executor-failed': 'failed',
  'review-rejected-limit': 'failed',
  'retry-start-failed': 'failed',
  interrupted: 'interrupted',
  'ticket-interrupted': 'interrupted',
  blocked_memory: 'memory-blocked',
  'memory-blocked': 'memory-blocked',
})

/**
 * 链 → 排链父单（assignment）**反向指针**字段名（唯一权威；design-card §D.3）。
 *
 * 早期版本 / 0.6.37 环4：本常量从
 * `ticket-identity.js` 上移到状态归一化模块（本模块零 import，避免 `ticket-identity → status-normalize`
 * 的反向依赖）；`ticket-identity.js` 改为 re-export 同一数组（改一处两处同步）。
 */
export const CHAIN_PARENT_POINTER_KEYS = Object.freeze([
  'parentAssignmentTicketId',
  'parentTicketId',
  'assignmentTicketId',
  'managerAssignmentTicketId',
])

/**
 * 链 pausedReason 里「保持 paused」的语义标签（安装门最高优先）。
 * 早期版本 R7-B2 / R3-F03：**导出为单一来源**（原 watchdog/chain/scopes/board
 * 各自持有常量或映射副本 ⇒ 统一 import；改值只改这里）。
 */
export const INSTALL_GATE_PAUSED_REASON = 'awaiting-install-approval'
export const HOLD_NEXT_RING_PAUSED_REASON = 'hold-next-ring'
/** `chain.installGate.state` 的「待用户批准」值。 */
export const INSTALL_GATE_PENDING_STATE = 'pending'
export const REVIEW_PENDING_PAUSED_REASON = 'review-pending'

/** 状态显示文案（board/client/工具面共用；i18n key 建议 `status.*`）。 */
export const STATUS_LABELS = Object.freeze({
  queued: '排队中',
  running: '运行中',
  paused: '已暂停',
  needs_you: '待你处理',
  done: '已完成',
  // R2：`stopped` 已删出词表；仅保留为**旧账本/归档快照只读展示**文案（新账本不再产生该值）。
  stopped: '已停止',
  // 早期版本 / F9-C R1：废弃态中文文案（与 state-catalog#ABANDONED_LABEL 同值；⛔ 不写第二份字面量）。
  abandoned: '已废弃',
})

/** needs_you reason 显示文案（`needsYou.reason.*`）。 */
const NEEDS_YOU_REASON_LABELS = Object.freeze({
  failed: '执行失败',
  interrupted: '中断（可重试）',
  'memory-blocked': '档案阻塞（修复后重试）',
  unknown: '状态无法判定',
  'review-pending': '待总管审阅',
  'worker-lost': '执行者会话丢失',
  'worker-no-report': '执行者结束但无有效报告',
  'user-question': '等你回答',
})

/** 链 pauseReason 显示文案（早期版本 R7-B2 / R3-F03：导出单一来源；board/client 同表）。 */
export const PAUSE_REASON_LABELS = Object.freeze({
  'install-gate': '等安装批准',
  'hold-next-ring': '待秘书放行',
  'review-pending': '待总管审阅',
  user: '用户暂停',
})

/** 推荐处置选项（工具面/看板提示用；不改变状态）。 */
const NEEDS_YOU_OPTIONS = Object.freeze({
  failed: Object.freeze(['retry', 'stop']),
  interrupted: Object.freeze(['retry', 'stop']),
  'memory-blocked': Object.freeze(['修复档案后 retry', 'stop']),
  unknown: Object.freeze(['retry', 'stop', '人工核查']),
  'review-pending': Object.freeze([]),
  'worker-lost': Object.freeze(['retry', 'stop']),
  // 早期版本 / F9-D R1：settle 无报告 ⇒ 重派新执行者（首选）/ 终止。
  'worker-no-report': Object.freeze(['retry', 'stop']),
  'user-question': Object.freeze(['在对话中回答', 'stop']),
})

// ---------------------------------------------------------------------------
// 小工具（纯函数，永不抛）
// ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * 自有键查表（⛔ 不吃原型链）：普通对象下标会把 `__proto__`/`constructor`/`toString`/`hasOwnProperty`
 * 等原型链键当成命中，返回函数/Object.prototype 而非「未命中」。
 *
 * 早期版本 / F9-B R1：本模块**所有动态查表**一律经此函数
 * （`LEGACY_TICKET_STATUS_MAP` / `LEGACY_CHAIN_NEEDS_YOU_PAUSE_REASONS` / `STATUS_LABELS` /
 * `NEEDS_YOU_REASON_LABELS` / `PAUSE_REASON_LABELS`）。修复前实测：
 *  - `normalizeTicket({status:'constructor'})` ⇒ `status=undefined`（映射到 Function.constructor 的 `.status`）；
 *  - `fromTicketStatus('constructor')` ⇒ `undefined`（应为 `needs_you`）；
 *  - `needsYouReasonLabelOf('toString')` / `pauseReasonLabelOf('hasOwnProperty')` ⇒ 返回 Function（非 string）。
 * 未命中 ⇒ `undefined`，交给既有未知值降级（永不抛）。
 * @param {object} table 冻结查表对象
 * @param {string} key 已 `textOf` 的键
 * @returns {*}
 */
const ownValueOf = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined)

/**
 * 写入自有计数（⛔ 不吃原型链）：`table['__proto__'] = n` 在普通对象上会改原型、**不产生自有属性**
 * ⇒ 计数静默丢失。用 `defineProperty` 写自有可枚举属性（普通键行为与赋值等价，输出仍是普通对象
 * ⇒ `deepStrictEqual(..., {})` 既有断言不受影响）。
 * @param {object} table
 * @param {string} key
 * @param {number} value
 */
function setOwnValue(table, key, value) {
  Object.defineProperty(table, key, { value, enumerable: true, configurable: true, writable: true })
}

/**
 * 写自有计数（同 `setOwnValue` 的键安全语义；保留原名供既有调用点）。
 * 早期版本 / F9-C R4：`setOwnCount` 改为 `setOwnValue` 的薄封装，
 * 同一实现也用于派生视图 map 的 `__proto__` 键写入（⛔ 赋值改原型）。
 */
function setOwnCount(table, key, value) {
  setOwnValue(table, key, value)
}

/** 是否统一六态值。 */
function isUnifiedStatus(value) {
  return UNIFIED_STATUSES.includes(textOf(value))
}

/** 是否合法 needs_you reason 值。 */
export function isNeedsYouReason(value) {
  return NEEDS_YOU_REASONS.includes(textOf(value))
}

/**
 * 票状态的逻辑值（旧 failed/interrupted/blocked_memory → needs_you；旧 stopped → paused；其余原样）。
 * R2：读归一化的唯一入口（⛔ 各调用点不再各写一份 stopped 兼容分支）。
 */
function logicalTicketStatusOf(value) {
  const raw = textOf(value)
  const mapped = ownValueOf(LEGACY_TICKET_STATUS_MAP, raw)
  if (mapped !== undefined) return mapped.status
  const pauseMapped = ownValueOf(LEGACY_PAUSE_STATUS_MAP, raw)
  return pauseMapped !== undefined ? pauseMapped : raw
}

/** 是否真终态（done/abandoned；旧值先归一化）。 */
export function isTerminalStatus(value) {
  return TERMINAL_STATUSES.includes(logicalTicketStatusOf(value))
}

/** 是否活跃状态（queued/running/paused/needs_you；旧值先归一化，旧 stopped ⇒ paused ⇒ 活跃）。 */
export function isActiveStatus(value) {
  return ACTIVE_STATUSES.includes(logicalTicketStatusOf(value))
}

/** 是否可重试（done/needs_you；旧 failed/interrupted/blocked_memory 视为 needs_you）。 */
export function isRetryableStatus(value) {
  return RETRYABLE_STATUSES.includes(logicalTicketStatusOf(value))
}

/** 旧票状态映射目标（非旧值 ⇒ undefined）。 */
export function legacyTicketMappingOf(value) {
  return ownValueOf(LEGACY_TICKET_STATUS_MAP, textOf(value))
}

/** 票的逻辑状态（旧值→六态；未知/空 ⇒ needs_you）。 */
export function fromTicketStatus(value) {
  const status = logicalTicketStatusOf(value)
  if (UNIFIED_STATUSES.includes(status)) return status
  return UNIFIED_STATUS.NEEDS_YOU
}

/**
 * 链的逻辑状态（旧 pausedReason 失败族→needs_you；未知/空 ⇒ needs_you）。
 * 早期版本 R7-B2 / R3-F03：paused 分支**唯一派生** = `normalizeChain`（同名
 * 视图状态；分支逐条等价，⛔ 不再维护独立 if 链）。
 */
export function fromChainStatus(chain) {
  if (!isObject(chain)) return UNIFIED_STATUS.NEEDS_YOU
  const raw = textOf(chain.status)
  if (raw === UNIFIED_STATUS.PAUSED) return normalizeChain(chain).status
  // R2：旧账本 status=stopped ⇒ paused（可恢复；⛔ 不再当终态/unknown）。
  if (ownValueOf(LEGACY_PAUSE_STATUS_MAP, raw) !== undefined) return UNIFIED_STATUS.PAUSED
  // R3：旧 status=failed（幽灵状态）⇒ needs_you（reason 由 deriveChainNeedsYouReason 派生）。
  const legacyNeedsYou = ownValueOf(LEGACY_CHAIN_STATUS_MAP, raw)
  if (legacyNeedsYou !== undefined) return legacyNeedsYou.status
  if (UNIFIED_STATUSES.includes(raw)) return raw
  return UNIFIED_STATUS.NEEDS_YOU
}

/** 通用行逻辑状态（票/链都可用；链额外看 pausedReason）。 */
export function fromStatus(row) {
  if (!isObject(row)) return UNIFIED_STATUS.NEEDS_YOU
  if (textOf(row.status) === UNIFIED_STATUS.PAUSED && row.pausedReason !== undefined) return fromChainStatus(row)
  return fromTicketStatus(row.status)
}

// ---------------------------------------------------------------------------
// needs_you reason 派生
// ---------------------------------------------------------------------------

/**
 * 从票行派生 needs_you reason（已有合法 reason 优先；否则按 review/pendingDecision 推导）。
 * 只读；永不抛。
 */
export function deriveTicketNeedsYouReason(ticket) {
  if (!isObject(ticket)) return NEEDS_YOU_REASON.UNKNOWN
  const existing = textOf(ticket.needsYouReason)
  if (isNeedsYouReason(existing)) return existing
  // 早期版本 R2-A1：谓词单一来源 = 本文件 `isReviewPending`（下方函数声明提升；
  // review 字段由 normalizeTicket 原样浅拷贝 ⇒ 同义替换不改行为）。
  if (isReviewPending(ticket)) return NEEDS_YOU_REASON.REVIEW_PENDING
  if (isObject(ticket.pendingDecision)) {
    const question = textOf(ticket.pendingDecision.question)
    if (question !== '') return NEEDS_YOU_REASON.USER_QUESTION
  }
  return NEEDS_YOU_REASON.UNKNOWN
}

/** 从链行派生 needs_you reason。 */
export function deriveChainNeedsYouReason(chain) {
  if (!isObject(chain)) return NEEDS_YOU_REASON.UNKNOWN
  const existing = textOf(chain.needsYouReason)
  if (isNeedsYouReason(existing)) return existing
  // R3：旧链 status=failed（幽灵状态）⇒ reason=failed；⛔ 不再落 unknown。
  const legacyNeedsYou = ownValueOf(LEGACY_CHAIN_STATUS_MAP, textOf(chain.status))
  if (legacyNeedsYou !== undefined) return legacyNeedsYou.reason
  const reason = textOf(chain.pausedReason)
  const mapped = ownValueOf(LEGACY_CHAIN_NEEDS_YOU_PAUSE_REASONS, reason)
  if (typeof mapped === 'string') return mapped
  if (reason === 'needs_you') return NEEDS_YOU_REASON.UNKNOWN
  return NEEDS_YOU_REASON.UNKNOWN
}

// ---------------------------------------------------------------------------
// 读时归一化（派生视图；⛔ 不写回）
// ---------------------------------------------------------------------------

/**
 * 票的读时归一化视图（浅拷贝；底层行逐字节不变）。
 *
 * 视图字段：
 *  - `status`：六态之一（旧值映射后）；
 *  - `legacyStatus`：仅当发生映射时出现（原值字符串）；
 *  - `needsYouReason`：status=needs_you 时必有合法 reason；
 *  - 其它字段原样浅拷贝（error/result/attempts/evidence/flow/review/pendingDecision/cost 全保留）。
 * 幂等：`normalizeTicket(normalizeTicket(row))` 深相等。
 *
 * @param {object} ticket state.tickets 里的行
 * @returns {object} 视图（非法入参原样返回）
 */
export function normalizeTicket(ticket) {
  if (!isObject(ticket)) return ticket
  const raw = textOf(ticket.status)
  const mapped = ownValueOf(LEGACY_TICKET_STATUS_MAP, raw)
  const view = { ...ticket }
  // R2：旧 stopped ⇒ paused（可恢复）；源行逐字节不变，只派生视图。
  if (ownValueOf(LEGACY_PAUSE_STATUS_MAP, raw) !== undefined) {
    view.status = UNIFIED_STATUS.PAUSED
    view.legacyStatus = raw
    const pauseReason = textOf(ticket.pauseReason)
    if (pauseReason !== '') view.pauseReason = pauseReason
    return view
  }
  if (mapped !== undefined) {
    view.status = mapped.status
    view.legacyStatus = raw
    const existing = textOf(ticket.needsYouReason)
    view.needsYouReason = isNeedsYouReason(existing) ? existing : mapped.reason
    return view
  }
  if (raw === UNIFIED_STATUS.NEEDS_YOU) {
    view.status = UNIFIED_STATUS.NEEDS_YOU
    view.needsYouReason = deriveTicketNeedsYouReason(ticket)
    return view
  }
  if (UNIFIED_STATUSES.includes(raw)) {
    view.status = raw
    if (raw === UNIFIED_STATUS.PAUSED) {
      // 票暂停原因：统一暂停（R3）落 pauseReason='user'；缺省不伪造。
      const pauseReason = textOf(ticket.pauseReason)
      if (pauseReason !== '') view.pauseReason = pauseReason
    }
    return view
  }
  // 未知/空/非字符串/损坏 ⇒ 保守升级 needs_you(unknown)，整行保留。
  view.status = UNIFIED_STATUS.NEEDS_YOU
  if (raw !== '') view.legacyStatus = raw
  const existing = textOf(ticket.needsYouReason)
  view.needsYouReason = isNeedsYouReason(existing) ? existing : NEEDS_YOU_REASON.UNKNOWN
  return view
}

/**
 * 早期版本 A5/7 D3：queued 标记（`queuedReason`/`queuedAt`）
 * 读侧投影的**单一来源**（board `ticketRow` 与 `superagent_ticket_show` 共用；⛔ 不得两处各写一份 if）。
 *
 * 口径：只有六态归一后 `status==='queued'` 才允许展示/返回 queued 原因与时间；其余状态
 * （done/stopped/needs_you/running/paused，含 早期版本 A7 实测 45 条历史残留：41 done + 4 stopped）一律
 * 归一为 `null`（不返回历史字符串）。⛔ 只读投影：不改账本、不 backfill、不删 `state.tickets[*]` 字段；
 * 写侧清理由 `host/dispatch-reliability.js#clearQueuedMarkerOf` 负责（派发成功/回写 running 时清）。
 * 键是否出现由调用方决定（board 行恒有这两键；ticket_show 默认全量按原票形状、`fields` 投影按请求字段）。
 *
 * @param {object} ticket 原始账本行或 normalizeTicket 视图（内部幂等归一；非法入参 ⇒ 双 null）
 * @returns {{queuedReason: string|null, queuedAt: string|null}}
 */
export function queuedMarkerProjectionOf(ticket) {
  const nulls = { queuedReason: null, queuedAt: null }
  if (!isObject(ticket)) return nulls
  const view = normalizeTicket(ticket)
  if (textOf(view?.status) !== UNIFIED_STATUS.QUEUED) return nulls
  const queuedReason = textOf(view.queuedReason)
  const queuedAt = textOf(view.queuedAt)
  return {
    queuedReason: queuedReason === '' ? null : view.queuedReason,
    queuedAt: queuedAt === '' ? null : view.queuedAt,
  }
}

/**
 * 早期版本 chainA-r2 / A2
 * 工单**触发态**展示层相位（只读投影）。
 *
 * 语义（A2 判据）：建票＝「已触发」；派发/running＝「进行中」；queued 区分「建票未派发」（已触发）与
 * 「已进入排队/派发流程」（已触发·排队中）；paused/needs_you 有触发相位但 `inProgress=false`
 * （⛔ 不误报进行中）；done/stopped 终态 ⇒ `triggered=false`/`phase=null`（⛔ 不误报）。
 *
 * **⛔ 不是第七态**：本词表只是展示相位，不进 `UNIFIED_STATUSES`/状态机迁移表/任何写路径；
 * 单一来源消费方＝`host/board.js#ticketRow`（board 行投影），client 只渲染投影结果（⛔ 不二次派生）。
 */
export const TRIGGER_PHASE = Object.freeze({
  TRIGGERED: 'triggered',
  QUEUED: 'queued',
  RUNNING: 'running',
  PAUSED: 'paused',
  NEEDS_YOU: 'needs_you',
})

/** 触发态投影空值（终态/非法入参统一形状；client 据此不渲染）。 */
const NO_TRIGGER_PROJECTION = Object.freeze({ triggered: false, inProgress: false, phase: null })

/**
 * 票是否「仅建票、尚未派发」（用于区分 queued 的两种展示相位，A2 §①）：
 * 无 attempts 记录、无 `queuedReason`/`queuedAt`、无 workerSessionId ⇒ 建票即触发、还没进入派发/排队流程。
 * @param {object} ticket 原始账本行或 normalizeTicket 视图
 * @returns {boolean}
 */
function isCreatedOnlyTicket(ticket) {
  if (!isObject(ticket)) return false
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  if (attempts.length > 0) return false
  if (textOf(ticket.queuedReason) !== '' || textOf(ticket.queuedAt) !== '') return false
  if (textOf(ticket.workerSessionId) !== '') return false
  return true
}

/**
 * 工单触发态只读投影（**单一来源**）：返回 `{triggered, inProgress, phase}`。
 * - 建票（queued 且从未派发）⇒ `triggered=true / inProgress=false / phase='triggered'`（「已触发」）
 * - 已排队（queued 且有派发尝试/queuedReason/worker 标记）⇒ `phase='queued'`（「已触发·排队中」）
 * - running ⇒ `inProgress=true / phase='running'`（「进行中」）；paused/needs_you ⇒ 对应相位、`inProgress=false`
 * - done/stopped ⇒ `triggered=false / phase=null`（终态不误报）
 * - 旧值 failed/interrupted/blocked_memory/未知先经 `normalizeTicket` 归一化（读时口径不变）⇒ needs_you 相位
 *
 * ⛔ 纯函数：不改入参、不写账本、不新增状态值（六态唯一权威不变）。
 * @param {object} ticket 原始账本行或 normalizeTicket 视图
 * @returns {{triggered:boolean, inProgress:boolean, phase:string|null}}
 */
export function triggerProjectionOf(ticket) {
  const view = normalizeTicket(ticket)
  if (!isObject(view)) return { ...NO_TRIGGER_PROJECTION }
  const status = textOf(view.status)
  if (isTerminalStatus(status)) return { ...NO_TRIGGER_PROJECTION }
  if (status === UNIFIED_STATUS.QUEUED) {
    const phase = isCreatedOnlyTicket(view) ? TRIGGER_PHASE.TRIGGERED : TRIGGER_PHASE.QUEUED
    return { triggered: true, inProgress: false, phase }
  }
  if (status === UNIFIED_STATUS.RUNNING) return { triggered: true, inProgress: true, phase: TRIGGER_PHASE.RUNNING }
  if (status === UNIFIED_STATUS.PAUSED) return { triggered: true, inProgress: false, phase: TRIGGER_PHASE.PAUSED }
  // normalizeTicket 已把未知/旧值归一为 needs_you（needs_you 为六态兜底分支）。
  return { triggered: true, inProgress: false, phase: TRIGGER_PHASE.NEEDS_YOU }
}

/**
 * 链的读时归一化视图（浅拷贝；⛔ 不写回）。
 *
 * 视图字段：`status`（六态）、`legacyStatus`（发生映射时）、`needsYouReason`（needs_you 时）、
 * `pauseReason`（paused 时：install-gate/hold-next-ring/review-pending/user/原值）；
 * 其余字段浅拷贝（installGate/pausedReason 等原样保留）。
 *
 * @param {object} chain state.chains 里的行
 * @returns {object} 视图（非法入参原样返回）
 */
export function normalizeChain(chain) {
  if (!isObject(chain)) return chain
  const raw = textOf(chain.status)
  const view = { ...chain }
  // R2：旧 status=stopped ⇒ paused（可恢复）；缺省暂停原因按既有口径派生 'user'。
  if (ownValueOf(LEGACY_PAUSE_STATUS_MAP, raw) !== undefined) {
    const pausedReason = textOf(chain.pausedReason)
    view.status = UNIFIED_STATUS.PAUSED
    view.legacyStatus = raw
    view.pauseReason = pausedReason !== '' && pausedReason !== 'needs_you' ? pausedReason : 'user'
    return view
  }
  if (raw === UNIFIED_STATUS.PAUSED) {
    const pausedReason = textOf(chain.pausedReason)
    if (isInstallGatePendingOf(chain)) {
      view.status = UNIFIED_STATUS.PAUSED
      view.pauseReason = 'install-gate'
      return view
    }
    if (pausedReason === HOLD_NEXT_RING_PAUSED_REASON) {
      view.status = UNIFIED_STATUS.PAUSED
      view.pauseReason = HOLD_NEXT_RING_PAUSED_REASON
      return view
    }
    // 旧账本读保真：paused(review-pending) 保持 paused（⛔ 裁定 7 起无生产写路径；新流程审阅等待=running，
    // 仅「交不到总管」才用 queued+reason 表示等待，见 index.js 审阅落账分支）。
    if (pausedReason === REVIEW_PENDING_PAUSED_REASON) {
      view.status = UNIFIED_STATUS.PAUSED
      view.pauseReason = REVIEW_PENDING_PAUSED_REASON
      return view
    }
    const mappedReason = ownValueOf(LEGACY_CHAIN_NEEDS_YOU_PAUSE_REASONS, pausedReason)
    if (typeof mappedReason === 'string') {
      view.status = UNIFIED_STATUS.NEEDS_YOU
      view.legacyStatus = raw
      view.needsYouReason = mappedReason
      return view
    }
    if (pausedReason === 'needs_you') {
      view.status = UNIFIED_STATUS.NEEDS_YOU
      view.legacyStatus = raw
      view.needsYouReason = NEEDS_YOU_REASON.UNKNOWN
      return view
    }
    view.status = UNIFIED_STATUS.PAUSED
    view.pauseReason = pausedReason !== '' ? pausedReason : 'user'
    return view
  }
  if (raw === UNIFIED_STATUS.NEEDS_YOU) {
    view.status = UNIFIED_STATUS.NEEDS_YOU
    view.needsYouReason = deriveChainNeedsYouReason(chain)
    return view
  }
  if (UNIFIED_STATUSES.includes(raw)) {
    view.status = raw
    return view
  }
  // R3：旧 status=failed（幽灵状态）⇒ needs_you(reason=failed)；源行逐字节不变，只派生视图。
  const legacyNeedsYou = ownValueOf(LEGACY_CHAIN_STATUS_MAP, raw)
  if (legacyNeedsYou !== undefined) {
    view.status = legacyNeedsYou.status
    view.legacyStatus = raw
    // 与票侧 LEGACY_TICKET_STATUS_MAP 同口径：已有合法 needsYouReason 优先保留。
    const existing = textOf(chain.needsYouReason)
    view.needsYouReason = isNeedsYouReason(existing) ? existing : legacyNeedsYou.reason
    return view
  }
  view.status = UNIFIED_STATUS.NEEDS_YOU
  if (raw !== '') view.legacyStatus = raw
  view.needsYouReason = NEEDS_YOU_REASON.UNKNOWN
  return view
}

/**
 * 链账本 parent 指针集 → `ticketId → {chainId, at}` 映射（design-card §D.4；纯函数、永不抛）。
 * 同一票被多条链引用 ⇒ 取第一条（确定性；`Object.entries` 顺序即账本顺序）。
 */
function parentChainByTicketIdOf(chains) {
  const map = new Map()
  try {
    for (const [chainId, chain] of Object.entries(isObject(chains) ? chains : {})) {
      if (!isObject(chain)) continue
      for (const key of CHAIN_PARENT_POINTER_KEYS) {
        const id = textOf(chain[key])
        if (id === '' || map.has(id)) continue
        map.set(id, { chainId, at: chain.createdAt ?? null })
      }
    }
  } catch {
    /* fail-soft：派生视图失败不影响主流程 */
  }
  return map
}

/**
 * 旧账本「排链父单」读时归一（design-card §D.4；⛔ 只派生视图、不写回）：
 * `route==='manager'` + 无 `chainId` + 被任意链 parent 指针引用 + 当前视图非终态
 * ⇒ 视图 `status='done'`（**非 stopped**）+ `convertedToChain={chainId, at}` + `legacyStatus=原值`。
 *
 * 语义：父单职责=建链，链已落账即「已转化」；链本身 done/stopped 也按 done 兜底（§D.4）。
 */
function convertedParentViewOf(viewTicket, rawTicket, parent) {
  if (!isObject(viewTicket) || !isObject(parent)) return viewTicket
  if (TERMINAL_STATUSES.includes(viewTicket.status)) return viewTicket
  if (textOf(viewTicket.route) !== 'manager') return viewTicket
  if (textOf(viewTicket.chainId) !== '') return viewTicket
  const legacy = textOf(viewTicket.legacyStatus) !== '' ? textOf(viewTicket.legacyStatus) : textOf(rawTicket?.status)
  return {
    ...viewTicket,
    status: UNIFIED_STATUS.DONE,
    ...(legacy !== '' ? { legacyStatus: legacy } : {}),
    convertedToChain: { chainId: parent.chainId, at: parent.at },
  }
}

/**
 * 早期版本 / 0.6.41 环6 R6-B：链任务正文读时还原。
 *
 * 写盘去重（storage.js#stateForDisk）对「已建票且正文与 `tickets[].task` **逐字节相同**」的链任务只存
 * 指针 `{ $ticketTask: ticketId }`（link 只存票指针；未建票环正文=唯一副本 ⇒ 永不删/不动）。
 * 本函数把指针还原为票正文（⛔ 票缺/正文非字符串 ⇒ 原样保留指针，不伪造）；其它行零改动。
 * 纯函数、浅拷贝、幂等；旧账本（无指针）返回原对象（零行为变化）。
 *
 * @param {object} state 状态文档（raw）
 * @returns {object} 同内容文档（仅含指针的链任务被替换；无指针 ⇒ 原对象）
 */
export function hydrateChainTaskTexts(state) {
  if (!isObject(state) || !isObject(state.chains)) return state
  const tickets = isObject(state.tickets) ? state.tickets : {}
  let chainsOut = null
  for (const [chainId, chain] of Object.entries(state.chains)) {
    if (!isObject(chain) || !Array.isArray(chain.tasks)) continue
    const ids = Array.isArray(chain.ticketIds) ? chain.ticketIds : []
    let tasksOut = null
    for (let i = 0; i < chain.tasks.length; i++) {
      const task = chain.tasks[i]
      if (!isObject(task) || !isObject(task.task) || typeof task.task.$ticketTask !== 'string') continue
      const ticketId = typeof task.task.$ticketTask === 'string' ? task.task.$ticketTask : ids[i]
      const ticket = isObject(tickets) && typeof ticketId === 'string' ? tickets[ticketId] : undefined
      const text = isObject(ticket) && typeof ticket.task === 'string' ? ticket.task : null
      if (text === null) continue
      if (tasksOut === null) tasksOut = chain.tasks.slice()
      tasksOut[i] = { ...task, task: text }
    }
    if (tasksOut === null) continue
    if (chainsOut === null) chainsOut = { ...state.chains }
    // 早期版本 / F9-C R4：账本链 id 恰为 `__proto__` 时普通赋值会改原型/丢行（同批扫描）。
    setOwnValue(chainsOut, chainId, { ...chain, tasks: tasksOut })
  }
  if (chainsOut === null) return state
  return { ...state, chains: chainsOut }
}

/**
 * 整个 state 文档的读时归一化视图（tickets/chains 每个行浅拷贝派生；其余根字段浅拷贝）。
 * 幂等；⛔ 不写回（视图修改不影响磁盘/入参行）。
 *
 * 早期环4：额外按链 parent 指针做「父单已转化」派生
 * （旧账本 running 父单读视图 = done + convertedToChain；磁盘行逐字节不变）。
 *
 * 早期版本 / 0.6.41 环6 R6-B：先还原链任务正文指针（`hydrateChainTaskTexts`），再做六态归一
 * （旧账本零变化；新写格式读值与旧全量逐字节等价）。
 *
 * @param {object} state 状态文档（raw 或已归一化均可）
 * @returns {object}
 */
export function normalizeState(state) {
  if (!isObject(state)) return state
  const hydrated = hydrateChainTaskTexts(state)
  const view = { ...hydrated }
  const chains = isObject(hydrated.chains) ? hydrated.chains : {}
  const parents = parentChainByTicketIdOf(chains)
  if (isObject(hydrated.tickets)) {
    const tickets = {}
    for (const [id, row] of Object.entries(hydrated.tickets)) {
      const normalized = normalizeTicket(row)
      // 早期版本 / F9-C R4：票 id 恰为 `__proto__` 时普通赋值会改原型/丢行（同批扫描）。
      setOwnValue(tickets, id, convertedParentViewOf(normalized, row, parents.get(id)))
    }
    view.tickets = tickets
  }
  if (isObject(hydrated.chains)) {
    const normalizedChains = {}
    for (const [id, row] of Object.entries(chains)) setOwnValue(normalizedChains, id, normalizeChain(row))
    view.chains = normalizedChains
  }
  return view
}

// ---------------------------------------------------------------------------
// 判定（单一口径；全部接受 raw 旧值）
// ---------------------------------------------------------------------------

/** 票/链行是否终态（done/abandoned）。 */
function isTerminal(row) {
  if (!isObject(row)) return false
  const looksLikeChain = row.pausedReason !== undefined || row.ticketIds !== undefined || row.cursor !== undefined
  return TERMINAL_STATUSES.includes(looksLikeChain ? fromStatus(row) : fromTicketStatus(row.status))
}

/** 票/链行是否活跃（非终态）。 */
function isActive(row) {
  if (!isObject(row)) return false
  const status = row.pausedReason !== undefined || row.ticketIds !== undefined ? fromStatus(row) : fromTicketStatus(row.status)
  return ACTIVE_STATUSES.includes(status)
}

/** 是否 needs_you。 */
function isNeedsYou(row) {
  if (!isObject(row)) return false
  return fromTicketStatus(row.status) === UNIFIED_STATUS.NEEDS_YOU
}

/** 是否人等（needs_you 且 reason 非 review-pending；旧值先归一化）。 */
export function isHumanNeedsYou(row) {
  if (!isObject(row)) return false
  const view = normalizeTicket(row)
  if (view.status !== UNIFIED_STATUS.NEEDS_YOU) return false
  return HUMAN_NEEDS_YOU_REASONS.includes(deriveTicketNeedsYouReason(view))
}

/**
 * 是否等审阅（内部等待标记；**不限 status**）。
 *
 * 早期环3 同批修正 R2 遗留口径：新流程「worker 已交付、等总管审阅」= **running**
 * + `review.state='pending'`（⛔ 不是 needs_you）。旧实现要求 status=needs_you ⇒ 新流程下恒为 false（假阴性）；
 * 现改为只看 `review.state==='pending'`（旧账本 needs_you+review.pending 同样命中）。
 */
export function isReviewPending(row) {
  if (!isObject(row)) return false
  return isObject(row.review) && textOf(row.review.state) === 'pending'
}

/** 是否档案阻塞。 */
function isMemoryBlocked(row) {
  if (!isObject(row)) return false
  const view = normalizeTicket(row)
  if (view.status === UNIFIED_STATUS.NEEDS_YOU) return deriveTicketNeedsYouReason(view) === NEEDS_YOU_REASON.MEMORY_BLOCKED
  return textOf(row.status) === 'blocked_memory'
}

/**
 * 是否「已转化为链」的排链父单（design-card §D.3：只读溯源标记）。
 * 判据：`convertedToChain.chainId` 非空（新账本转化写入 / 旧账本读视图派生均有）。
 * 用途：完成报告过滤（父单不单独发报告，链终态 I5 为准）、活跃任务去重（父单不计任务）。
 */
export function isConvertedToChainTicket(ticket) {
  if (!isObject(ticket)) return false
  return isObject(ticket.convertedToChain) && textOf(ticket.convertedToChain.chainId) !== ''
}

/**
 * 票是否链推进的「已结算」状态（done/needs_you/stopped/abandoned；旧失败族归一后同样是 needs_you）。
 * 早期版本 / F9-C R1：`abandoned` 也是结算态（链推进遇到废弃环票：⛔ 不自动续跑下一环；由链废弃/restore 处置）。
 */
export function isTicketSettledForChain(ticket) {
  if (!isObject(ticket)) return false
  // R2：paused（含旧 stopped 读归一）也是「链推进的已结算态」——advance 遇到它落链 paused，
  // ⛔ 不再因旧 stopped 值而分裂。
  return ['done', 'needs_you', 'paused', 'abandoned'].includes(fromTicketStatus(ticket.status))
}

/** 是否废弃态（票/链；旧值先归一化）。早期版本 / F9-C R1。 */
export function isAbandonedStatus(value) {
  return fromTicketStatus(value) === UNIFIED_STATUS.ABANDONED
}

/** 链是否终态（done/abandoned）。 */
export function isTerminalChain(chain) {
  if (!isObject(chain)) return false
  return TERMINAL_STATUSES.includes(fromChainStatus(chain))
}

/** 链是否活跃（非终态）。 */
function isActiveChain(chain) {
  if (!isObject(chain)) return false
  return ACTIVE_STATUSES.includes(fromChainStatus(chain))
}

/** 链对象是否活跃（别名；与 {@link isActiveChain} 同口径，供 board/ticket-identity 共用）。 */
export function isActiveChainLike(chain) {
  return isActiveChain(chain)
}

/** 终态等价票（done/abandoned 或 needs_you(reason∈failed/interrupted/memory-blocked)；旧值先归一化）。 */
export function isTerminalEquivalentTicket(ticket) {
  if (!isObject(ticket)) return false
  const view = normalizeTicket(ticket)
  const status = fromTicketStatus(view.status)
  if (TERMINAL_STATUSES.includes(status)) return true
  if (status !== UNIFIED_STATUS.NEEDS_YOU) return false
  return TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.includes(deriveTicketNeedsYouReason(view))
}

/** 可归档票（design-card §A.5：六态 + 终态等价）。 */
export function isArchivableTicket(ticket) {
  return isTerminalEquivalentTicket(ticket)
}

/** 可归档链（done/abandoned）。 */
export function isArchivableChain(chain) {
  return isObject(chain) && TERMINAL_STATUSES.includes(fromChainStatus(chain))
}

/** 链当前是否处于「预期等待」暂停（安装门/hold-next-ring/审阅等待），不计卡死。 */
function isExpectedWaitPausedChain(chain) {
  if (!isObject(chain)) return false
  if (fromChainStatus(chain) !== UNIFIED_STATUS.PAUSED) return false
  return ['install-gate', HOLD_NEXT_RING_PAUSED_REASON, REVIEW_PENDING_PAUSED_REASON].includes(textOf(normalizeChain(chain).pauseReason))
}

/** 对象是否 paused（票/链；旧值先归一化）。 */
function isPausedObject(row) {
  if (!isObject(row)) return false
  return fromStatus(row) === UNIFIED_STATUS.PAUSED
}

/**
 * 只读诊断计数：视图里发生旧值映射的行数（供 `superagent_status.legacyView`；不落 state）。
 * @param {object} stateView normalizeState() 的结果
 * @returns {{legacyTickets:number, legacyChains:number, byLegacyStatus:object}}
 */
export function legacyViewCountsOf(stateView) {
  const out = { legacyTickets: 0, legacyChains: 0, byLegacyStatus: {} }
  try {
    const bump = (raw) => {
      const key = raw === '' ? '(empty)' : String(raw)
      // 早期版本 / F9-B R1：`__proto__` 等原型键必须作为**自有计数**落账（⛔ 吃原型链 / ⛔ 静默丢失）。
      const current = Object.hasOwn(out.byLegacyStatus, key) ? out.byLegacyStatus[key] : 0
      setOwnCount(out.byLegacyStatus, key, current + 1)
    }
    if (isObject(stateView?.tickets)) {
      for (const row of Object.values(stateView.tickets)) {
        if (isObject(row) && typeof row.legacyStatus === 'string') {
          out.legacyTickets += 1
          bump(row.legacyStatus)
        }
      }
    }
    if (isObject(stateView?.chains)) {
      for (const row of Object.values(stateView.chains)) {
        if (isObject(row) && typeof row.legacyStatus === 'string') {
          out.legacyChains += 1
          bump(row.legacyStatus)
        }
      }
    }
  } catch {
    /* fail-soft：诊断计数不影响主流程 */
  }
  return out
}

// ---------------------------------------------------------------------------
// 显示文案
// ---------------------------------------------------------------------------

/** 状态显示文案（未知值回退原文）。 */
function statusLabelOf(status) {
  const raw = textOf(status)
  return ownValueOf(STATUS_LABELS, raw) ?? (raw === '' ? '未知' : raw)
}

/** needs_you reason 显示文案（未知值回退原值/「状态无法判定」）。 */
export function needsYouReasonLabelOf(reason) {
  const raw = textOf(reason)
  return ownValueOf(NEEDS_YOU_REASON_LABELS, raw) ?? (raw === '' ? NEEDS_YOU_REASON_LABELS.unknown : raw)
}

/** 链 pauseReason 显示文案（单一来源；board.client 同表）。 */
export function pauseReasonLabelOf(reason) {
  const raw = textOf(reason)
  return ownValueOf(PAUSE_REASON_LABELS, raw) ?? (raw === '' ? '已暂停' : raw)
}

/**
 * 链安装门是否待批（早期版本 R7-B2 / R3-F03 单一派生；watchdog 豁免 / pause-core / scopes / board 共用）：
 *  - `chain.pausedReason === 'awaiting-install-approval'`，或
 *  - `chain.installGate.state === 'pending'`（trim；非对象 ⇒ false）。
 * 与旧 watchdog.isInstallGateWaitingChain 判据逐字等价（两字段 trim）。
 * @param {object} chain
 * @returns {boolean}
 */
export function isInstallGatePendingOf(chain) {
  if (!isObject(chain)) return false
  if (textOf(chain.pausedReason) === INSTALL_GATE_PAUSED_REASON) return true
  return isObject(chain.installGate) && textOf(chain.installGate.state) === INSTALL_GATE_PENDING_STATE
}

/**
 * 链「生效暂停原因」单一派生（早期版本 R7-B2 / R3-F03；原 chain.js/pause-core/scopes/board 6 套派生收口）：
 *  - 非 paused ⇒ `''`；
 *  - paused ⇒ `normalizeChain` 的 `pauseReason`（install-gate / hold-next-ring / review-pending / user / 原值；
 * 缺省原因 ⇒ `user`）。
 * @param {object} chain
 * @returns {string}
 */
export function chainPauseReasonOf(chain) {
  const view = normalizeChain(chain)
  if (!isObject(view)) return ''
  if (view.status !== UNIFIED_STATUS.PAUSED) return ''
  return textOf(view.pauseReason)
}

/**
 * 票显示文案（board/client 共用）：`待你处理（执行失败）` / `待总管审阅` / `已暂停（用户暂停）` 等。
 * @param {object} ticket
 */
export function ticketDisplayLabel(ticket) {
  const view = normalizeTicket(ticket)
  if (!isObject(view)) return '未知'
  const status = view.status
  if (status === UNIFIED_STATUS.NEEDS_YOU) {
    const reason = view.needsYouReason
    if (reason === NEEDS_YOU_REASON.REVIEW_PENDING) return ownValueOf(NEEDS_YOU_REASON_LABELS, NEEDS_YOU_REASON.REVIEW_PENDING)
    return `${STATUS_LABELS.needs_you}（${needsYouReasonLabelOf(reason)}）`
  }
  if (status === UNIFIED_STATUS.PAUSED) {
    const pauseReason = textOf(view.pauseReason)
    return pauseReason === '' ? STATUS_LABELS.paused : `${STATUS_LABELS.paused}（${pauseReasonLabelOf(pauseReason)}）`
  }
  return statusLabelOf(status)
}

/**
 * 链显示文案（board/client 共用）：`已暂停（待 lead 放行）` / `待你处理（执行失败）` 等。
 * @param {object} chain
 */
export function chainDisplayLabel(chain) {
  const view = normalizeChain(chain)
  if (!isObject(view)) return '未知'
  const status = view.status
  if (status === UNIFIED_STATUS.NEEDS_YOU) {
    return `${STATUS_LABELS.needs_you}（${needsYouReasonLabelOf(view.needsYouReason)}）`
  }
  if (status === UNIFIED_STATUS.PAUSED) {
    return `${STATUS_LABELS.paused}（${pauseReasonLabelOf(view.pauseReason)}）`
  }
  return statusLabelOf(status)
}

// ---------------------------------------------------------------------------
// 默认导出（便利 + 兼容；具名导出为唯一权威）
// ---------------------------------------------------------------------------

// 早期环3 R3-A1：跨 host 纯 exact helper 单一权威（调用方 import，勿再本地重复定义）。
export const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''

// 早期环3 R3-A1：跨 host 纯 exact helper 单一权威（调用方 import，勿再本地重复定义）。
// 早期版本 R7-B2 / M-03：实现下沉 `host/time.js`（补 Date 支持；本模块 re-export 保持 API 不变）。
export { toMs } from './time.js'

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export function freeArchiveName(name, taken) {
  const fileName = textOf(name) || 'unknown.md'
  const dot = fileName.toLowerCase().endsWith('.md') ? fileName.length - 3 : fileName.length
  const stem = fileName.slice(0, dot)
  const ext = fileName.slice(dot)
  let candidate = fileName
  let counter = 1
  while (taken.has(candidate)) {
    counter += 1
    candidate = `${stem}-${counter}${ext}`
  }
  taken.add(candidate)
  return candidate
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export function durationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  const seconds = Math.round(ms / 1000)
  const minutes = Math.floor(seconds / 60)
  const hours = Math.floor(minutes / 60)
  if (hours > 0) return `${hours}h${minutes % 60}m`
  if (minutes > 0) return `${minutes}m${seconds % 60}s`
  return `${seconds}s`
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const uniqueStrings = (values) => {
  const out = []
  if (!Array.isArray(values)) return out
  for (const value of values) {
    const text = textOf(value)
    if (text !== '' && !out.includes(text)) out.push(text)
  }
  return out
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export function countBy(rows, keyOf) {
  const counts = {}
  for (const row of rows) {
    const key = keyOf(row)
    // 早期版本 / F9-B R1：原型键（`__proto__` 等）作为自有计数写入，行为与普通键一致、不静默丢失。
    const current = Object.hasOwn(counts, key) ? counts[key] : 0
    setOwnCount(counts, key, current + 1)
  }
  return counts
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const errorText = (error) => {
  try {
    if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message.slice(0, 400)
    return String(error).slice(0, 400)
  } catch {
    return 'unknown'
  }
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const errorMessageOf = error => (error instanceof Error ? error.message : String(error ?? 'unknown error'))

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const codeOfError = (error, fallback) => {
  try {
    const code = error !== null && typeof error === 'object' ? error.code : undefined
    if (typeof code === 'string' && code !== '') return code
  } catch { /* ignore */ }
  return fallback
}

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const numOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const numberAt = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
export const positiveInt = (value) => (Number.isInteger(value) && value > 0 ? value : 0)

// 早期环3 R3-A2：同上（第二批纯 exact helper；对象/JSON/clone 落 storage.js）。
// 早期版本 R7-B2 / M-03：实现下沉 `host/time.js`（本模块 re-export；`localDateOf` 同源）。
export { dayStamp } from './time.js'
