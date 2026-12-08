/**
 * state-catalog.js — 早期版本 / F9-A R1
 *
 * **状态词表 / 中文标签 / 层级 / 展示派生 的单一来源（纯函数叶子）**。
 *
 * 唯一权威边界（⛔ 不造第二套状态机）：
 *  - 票/链**六态词表、needs_you reason、终态、活跃态、暂停原因、六态中文文案**一律 import 自
 *    `host/status-normalize.js`（六态唯一权威）；本文件只做展示层的组合与分区，不复制状态机、不改写路径。
 *  - `abandoned` 仅**常量占位**（F9-C 才落写入/级联；见 `早期证据目录` §2）：
 * 不在 `UNIFIED_STATUSES`、不进迁移表、本文件不写 state。
 *    → 早期版本 / F9-B R1 追加（additive，⛔ 不改上面语义）：`SCOPE_ITEM_PERSISTED_STATES` 登记 v2 起
 *    **落库**的 item 5 值词表（含 `abandoned`）；本文件仍不写 state，abandon 运行时写路径仍属 F9-C/B4，
 * 迁移脚本只在回填时把既有 `excluded` 软删项映射为 `abandoned`（原 excluded 读取语义保留）。
 *  - scope item 8 态来自 `host/scopes.js:53-62`（该模块仅内部常量、未导出）；本文件按同值登记为
 *    **展示词表**，单测用源码锚校验两侧不漂移。scope 无 status 字段（派生），此处只登记目标展示相位。
 *  - 4 辅助对象状态集按 `F9-design-card.md §1.2` 的目标模型登记（manager/worker/review/watchdog）；
 * 运行态内部细节（如 `workers.js` 的 starting/settled/disposed 等）不在此另造状态机，未知值降级展示。
 *  - 10 个降级项只登记「overlay / 记录」放置方式，**不写状态**（installGate/pause/followups/compression/
 *    retention/archive/contextAttribution/notes/schedule/longruns）。
 *
 * 纯函数约束：零 IO、零副作用、只读派生；不 import `storage.js`/`node:fs`，无状态写入入口；
 * 不修改入参（单测用冻结入参验证）。`schemaVersion` 不参与本文件（⛔ 不改 state schema）。
 */

import {
  ACTIVE_STATUSES,
  HOLD_NEXT_RING_PAUSED_REASON,
  HUMAN_NEEDS_YOU_REASONS,
  INSTALL_GATE_PAUSED_REASON,
  NEEDS_YOU_REASON,
  NEEDS_YOU_REASONS,
  PAUSE_REASON_LABELS,
  RETRYABLE_STATUSES,
  REVIEW_PENDING_PAUSED_REASON,
  STATUS_LABELS,
  TERMINAL_STATUSES,
  UNIFIED_STATUS,
  UNIFIED_STATUSES,
  chainDisplayLabel,
  needsYouReasonLabelOf,
  normalizeChain,
  normalizeTicket,
  pauseReasonLabelOf,
  textOf,
  ticketDisplayLabel,
} from './status-normalize.js'

// 六态权威常量按引用 re-export：消费方（R2 看板/工具/通知）可只从 catalog 取展示口径，
// 但值的唯一权威仍是 status-normalize.js（⛔ 本文件不写字面量副本）。
export {
  ACTIVE_STATUSES,
  HOLD_NEXT_RING_PAUSED_REASON,
  HUMAN_NEEDS_YOU_REASONS,
  INSTALL_GATE_PAUSED_REASON,
  NEEDS_YOU_REASON,
  NEEDS_YOU_REASONS,
  PAUSE_REASON_LABELS,
  RETRYABLE_STATUSES,
  REVIEW_PENDING_PAUSED_REASON,
  STATUS_LABELS,
  TERMINAL_STATUSES,
  UNIFIED_STATUS,
  UNIFIED_STATUSES,
}

// ---------------------------------------------------------------------------
// 小工具（纯函数，永不抛）
// ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 自有键查表（⛔ 不吃原型链）。
 * 普通对象下标会把 `__proto__`/`constructor`/`toString` 等原型键误当命中；所有展示表/文案表
 * 一律经此函数，未命中返回 undefined 交给未知值降级（保证「未知值永不抛」）。
 */
const ownLookup = (table, key) => (Object.hasOwn(table, key) ? table[key] : undefined)

/** 深冻结（仅用于本文件自有的静态词表；无环）。 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return Object.freeze(value)
}

/** 单条展示词表项（冻结）。 */
function displayEntry(label, phase, sections) {
  return Object.freeze({ label, phase, sections: Object.freeze(sections.slice()) })
}

// ---------------------------------------------------------------------------
// 展示相位 / 面板分区
// ---------------------------------------------------------------------------

/** 展示相位（只用于分区/排序/文案；⛔ 不是状态值、不落库、不进状态机）。 */
export const DISPLAY_PHASE = Object.freeze({
  WAITING: 'waiting',
  READY: 'ready',
  ACTIVE: 'active',
  BLOCKED: 'blocked',
  ATTENTION: 'attention',
  DONE: 'done',
  ENDED: 'ended',
  DEFERRED: 'deferred',
  HIDDEN: 'hidden',
  UNKNOWN: 'unknown',
})

/** 面板分区（3 核心 + 4 辅助；R2 接线按此分区，不新增交互）。 */
export const PANEL_SECTIONS = Object.freeze({
  SCOPES: 'scopes',
  TICKETS: 'tickets',
  CHAINS: 'chains',
  MANAGERS: 'managers',
  WORKERS: 'workers',
  REVIEWS: 'reviews',
  WATCHDOG: 'watchdog',
})

// ---------------------------------------------------------------------------
// ① 状态词表 / 层级（3 核心 + 4 辅助 + 降级标记）
// ---------------------------------------------------------------------------

/**
 * scope 目标展示相位（设计卡 §1.1：未开始/进行中/待收口/已归档；scope 无 status 字段、全派生）。
 * ⛔ 不新增持久化字段；R2 仅展示派生结果。
 */
export const SCOPE_STATES = Object.freeze(['not-started', 'in-progress', 'closure-ready', 'archived'])

/** scope item 派生状态（同值锚定 `host/scopes.js:53-62`；⛔ 不落库，`excluded` 是 deferred 的原因而非第 9 态）。 */
export const SCOPE_ITEM_STATES = Object.freeze([
  'planned',
  'blocked',
  'ready',
  'running',
  'done',
  'failed',
  'deferred',
  'needsUser',
])

/** 废弃态常量（早期版本 / F9-C R1 起已进 `status-normalize#UNIFIED_STATUS` 状态机；与 UNIFIED_STATUS.ABANDONED 同值）。 */
export const ABANDONED_STATUS = 'abandoned'
/** 废弃态中文文案（与 `status-normalize#STATUS_LABELS.abandoned` 同值）。 */
export const ABANDONED_LABEL = '已废弃'

/**
 * 票/链展示词表 = 七态（引用 status-normalize；早期版本 / F9-C R1 起 abandoned 已在 UNIFIED_STATUSES 内，
 * ⛔ 不再二次追加（否则重复 8 项）；本表与词表逐值同源）。
 */
export const TICKET_CHAIN_STATUSES = Object.freeze([...UNIFIED_STATUSES])

/**
 * 核心三对象层级。
 * - scope：派生（无 status 字段）；
 * - scope item：派生（8 态）；
 * - ticket + chain：持久化（七态：queued/running/paused/needs_you/done/stopped/abandoned）。
 */
export const CORE_OBJECTS = deepFreeze([
  {
    id: 'scope',
    label: '授权范围',
    kind: 'derived',
    statusSource: 'aggregated-from-items',
    persistedStatusField: null,
    states: SCOPE_STATES,
    sections: [PANEL_SECTIONS.SCOPES],
  },
  {
    id: 'scope-item',
    label: '范围项',
    kind: 'derived',
    statusSource: 'ticket-or-chain-projection',
    persistedStatusField: null,
    states: SCOPE_ITEM_STATES,
    sections: [PANEL_SECTIONS.SCOPES],
  },
  {
    id: 'ticket+chain',
    label: '工单与任务链',
    kind: 'persisted',
    statusSource: 'status-normalize',
    persistedStatusField: 'status',
    states: TICKET_CHAIN_STATUSES,
    sections: [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS],
  },
])

/** 辅助四对象层级（设计卡 §1.2 目标模型；状态集仅作展示词表）。 */
export const AUXILIARY_OBJECTS = deepFreeze([
  {
    id: 'manager',
    label: '总管',
    kind: 'auxiliary',
    states: Object.freeze(['active', 'archived']),
    extra: 'ring',
    sections: [PANEL_SECTIONS.MANAGERS],
  },
  {
    id: 'worker',
    label: '执行者',
    kind: 'auxiliary',
    states: Object.freeze(['spawned', 'running', 'done', 'failed', 'lost']),
    extra: null,
    sections: [PANEL_SECTIONS.WORKERS],
  },
  {
    id: 'review',
    label: '审阅',
    kind: 'auxiliary',
    states: Object.freeze(['pending', 'approved', 'rejected']),
    extra: null,
    sections: [PANEL_SECTIONS.REVIEWS],
  },
  {
    id: 'watchdog',
    label: '看门狗',
    kind: 'auxiliary',
    states: Object.freeze(['open', 'acked', 'dismissed']),
    extra: 'level-L1-L3',
    sections: [PANEL_SECTIONS.WATCHDOG],
  },
])

/** 降级项的放置方式（只标 overlay/记录；⛔ 不写状态、不加状态值）。 */
export const DEGRADED_PLACEMENT = Object.freeze({
  OVERLAY: 'overlay',
  RECORD: 'record',
})

/**
 * 10 个降级项（设计卡 §1.3）：只登记放置方式与说明，⛔ 无 status 字段、不参与状态机。
 * followups 目标为退役（F9-E 另批），本批仅登记为记录型降级项，⛔ 不删不改。
 */
export const DEGRADED_MARKERS = deepFreeze([
  { id: 'installGate', label: '安装门', placement: DEGRADED_PLACEMENT.OVERLAY, note: '门标记；链 paused(install-gate)，不是独立状态' },
  { id: 'pause', label: '暂停标记', placement: DEGRADED_PLACEMENT.OVERLAY, note: 'paused + reason 标记 + 审计（pauseState/pauseAudit）' },
  { id: 'followups', label: '待办账本', placement: DEGRADED_PLACEMENT.RECORD, note: '记录/账本；F9-E 目标退役，本批仅登记不动' },
  { id: 'compression', label: '压缩', placement: DEGRADED_PLACEMENT.RECORD, note: '事件/统计记录' },
  { id: 'retention', label: '保留期', placement: DEGRADED_PLACEMENT.RECORD, note: '清理账本记录' },
  { id: 'archive', label: '归档', placement: DEGRADED_PLACEMENT.RECORD, note: '归档索引/记录' },
  { id: 'contextAttribution', label: '上下文归属', placement: DEGRADED_PLACEMENT.RECORD, note: '归属账本记录' },
  { id: 'notes', label: '备注', placement: DEGRADED_PLACEMENT.RECORD, note: '备注记录' },
  { id: 'schedule', label: '排期', placement: DEGRADED_PLACEMENT.RECORD, note: '排期记录' },
  { id: 'longruns', label: '长跑', placement: DEGRADED_PLACEMENT.RECORD, note: '长跑登记记录' },
])

/** 层级计数（单测/文档断言用；核心 3 / 辅助 4 / 降级 10）。 */
export const LAYER_COUNTS = Object.freeze({
  core: CORE_OBJECTS.length,
  auxiliary: AUXILIARY_OBJECTS.length,
  degraded: DEGRADED_MARKERS.length,
})

// ---------------------------------------------------------------------------
// ② 展示映射（scope / scope item / ticket+chain / 辅助）
// ---------------------------------------------------------------------------

/** scope 展示映射（派生相位，无 status 字段）。 */
export const SCOPE_DISPLAY = deepFreeze({
  'not-started': displayEntry('未开始', DISPLAY_PHASE.WAITING, [PANEL_SECTIONS.SCOPES]),
  'in-progress': displayEntry('进行中', DISPLAY_PHASE.ACTIVE, [PANEL_SECTIONS.SCOPES]),
  'closure-ready': displayEntry('待收口', DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.SCOPES]),
  archived: displayEntry('已归档', DISPLAY_PHASE.HIDDEN, [PANEL_SECTIONS.SCOPES]),
})

/** scope item 8 态展示映射（`excluded` 走 reason 覆盖见 `scopeItemDisplayOf`）。 */
export const SCOPE_ITEM_DISPLAY = deepFreeze({
  planned: displayEntry('待开始', DISPLAY_PHASE.WAITING, [PANEL_SECTIONS.SCOPES]),
  blocked: displayEntry('受阻', DISPLAY_PHASE.BLOCKED, [PANEL_SECTIONS.SCOPES]),
  ready: displayEntry('可放行', DISPLAY_PHASE.READY, [PANEL_SECTIONS.SCOPES]),
  running: displayEntry('进行中', DISPLAY_PHASE.ACTIVE, [PANEL_SECTIONS.SCOPES]),
  done: displayEntry('已完成', DISPLAY_PHASE.DONE, [PANEL_SECTIONS.SCOPES]),
  failed: displayEntry('失败', DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.SCOPES]),
  deferred: displayEntry('已延后', DISPLAY_PHASE.DEFERRED, [PANEL_SECTIONS.SCOPES]),
  needsUser: displayEntry('待你处理', DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.SCOPES]),
})

// ---------------------------------------------------------------------------
// ②b scope item **持久状态 5 值**（schema v2；F9-B R1 新增，只登记展示口径）
// ---------------------------------------------------------------------------
/**
 * 早期版本 / F9-B R1
 *
 * **item 持久状态（`state.scopes[].items[].state`，schema v2）展示词表**。
 *
 * ⚠️ 与上面的 `SCOPE_ITEM_STATES`（8 态**读时派生视图**）**不是同一套**：
 *  - 5 值是 v2 起**落库**的独立状态机（写侧常量权威＝`host/scopes.js#SCOPE_ITEM_PERSISTED_STATE`；
 * 本文件按同值登记展示词表，单测用源码锚校验两侧不漂移）；
 *  - 8 态仍由 `scopes.js#deriveItemView` 派生（B3 才切读侧 dual-read）。
 * ⛔ 本表不写 state、不参与派生、不进 `CORE_OBJECTS.states`（F9-A 已交付语义零改动）；
 * `abandoned` 的写路径（item/级联）由 F9-C R1 提供（`superagent_scope_abandon` / `scope_drop` / 迁移回填）。
 */
export const SCOPE_ITEM_PERSISTED_STATES = Object.freeze(['pending', 'ready', 'running', 'done', 'abandoned'])

/** item 持久状态 5 值展示映射（相位/分区；未知值降级）。 */
export const SCOPE_ITEM_PERSISTED_DISPLAY = deepFreeze({
  pending: displayEntry('待开始', DISPLAY_PHASE.WAITING, [PANEL_SECTIONS.SCOPES]),
  ready: displayEntry('可放行', DISPLAY_PHASE.READY, [PANEL_SECTIONS.SCOPES]),
  running: displayEntry('进行中', DISPLAY_PHASE.ACTIVE, [PANEL_SECTIONS.SCOPES]),
  done: displayEntry('已完成', DISPLAY_PHASE.DONE, [PANEL_SECTIONS.SCOPES]),
  abandoned: displayEntry(ABANDONED_LABEL, DISPLAY_PHASE.HIDDEN, [PANEL_SECTIONS.SCOPES]),
})

/** item 持久状态中文文案（由 `SCOPE_ITEM_PERSISTED_DISPLAY` 派生，⛔ 不写第二份字面量）。 */
export const SCOPE_ITEM_PERSISTED_LABELS = Object.freeze(
  Object.fromEntries(Object.entries(SCOPE_ITEM_PERSISTED_DISPLAY).map(([key, entry]) => [key, entry.label])),
)

/**
 * 是否合法 item 持久状态（5 值；`textOf` + 数组 includes ⇒ ⛔ 不吃原型链键）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isScopeItemPersistedState(value) {
  return SCOPE_ITEM_PERSISTED_STATES.includes(textOf(value))
}

/**
 * item 持久状态展示派生（5 值；未知值降级、永不抛、只读）。
 * @param {unknown} state
 * @returns {{state:string,label:string,phase:string,sections:string[],known:boolean,abandoned?:boolean}}
 */
export function scopeItemPersistedDisplayOf(state) {
  const raw = textOf(state)
  const entry = ownLookup(SCOPE_ITEM_PERSISTED_DISPLAY, raw)
  if (entry === undefined) {
    const unknown = unknownDisplayOf(raw, [PANEL_SECTIONS.SCOPES])
    return { state: raw, label: unknown.label, phase: unknown.phase, sections: unknown.sections, known: false }
  }
  return {
    state: raw,
    label: entry.label,
    phase: entry.phase,
    sections: [...entry.sections],
    known: true,
    ...(raw === ABANDONED_STATUS ? { abandoned: true } : {}),
  }
}

/**
 * scope item reason 文案（25 个 reason code，锚定 `scopes.js:64-97` 的 code 集；
 * 带参数后缀 `:<x>` 由 `scopeReasonLabelOf` 追加）。
 */
export const SCOPE_REASON_LABELS = Object.freeze({
  'deps-not-done': '依赖未完成',
  'gate-not-done': '门未完成',
  'resource-busy': '资源占用',
  paused: '工作区已暂停',
  silent: '静默中',
  'no-slot': '并发槽位不足',
  'evidence-missing': '证据缺失（只读告警）',
  'source-done': '源文档已完成',
  'source-needs-you': '源文档待你处理',
  'needs-review': '源文档待复核',
  'source-unavailable': '源文档不可读',
  'source-drifted': '源文档已漂移',
  'ticket-needs-you': '工单待你处理',
  'ticket-failed': '工单失败',
  'ticket-stopped': '工单已停止',
  'ticket-missing': '工单缺失',
  'chain-missing': '链缺失',
  'chain-stopped': '链已停止',
  'chain-needs-you': '链待你处理',
  'install-approval-required': '待安装批准',
  'scope-inactive': 'scope 已归档',
  'source-removed': '源项已删除',
  'source-changed': '源项已变更',
  excluded: '已排除（软删）',
  // 早期版本 / F9-B R3：v2 持久 `item.state='abandoned'` 的展示 reason
  // （与 scopes.js#SCOPE_REASONS.ABANDONED 同键同源；F9-A 既有 25 条文案语义不变，仅 additive）。
  abandoned: '已废弃（需求取消）',
  'chain-ring-missing': '环下标越界',
})

/** 票/链展示映射（六态文案引用 status-normalize；`stopped` 仅留作旧账本/归档快照只读展示）。 */
export const TICKET_CHAIN_DISPLAY = deepFreeze({
  queued: displayEntry(STATUS_LABELS.queued, DISPLAY_PHASE.WAITING, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS]),
  running: displayEntry(STATUS_LABELS.running, DISPLAY_PHASE.ACTIVE, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS]),
  paused: displayEntry(STATUS_LABELS.paused, DISPLAY_PHASE.BLOCKED, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS]),
  needs_you: displayEntry(STATUS_LABELS.needs_you, DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS]),
  done: displayEntry(STATUS_LABELS.done, DISPLAY_PHASE.DONE, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS]),
  // R2：legacy 只读展示（旧账本/归档快照里的 stopped；新账本不再产生，读归一为 paused）。
  stopped: displayEntry(STATUS_LABELS.stopped, DISPLAY_PHASE.ENDED, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS]),
  abandoned: displayEntry(ABANDONED_LABEL, DISPLAY_PHASE.HIDDEN, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS]),
})

/** 辅助四对象展示映射（标签仅展示层；未知值降级，不扩状态机）。 */
export const MANAGER_DISPLAY = deepFreeze({
  active: displayEntry('在岗', DISPLAY_PHASE.ACTIVE, [PANEL_SECTIONS.MANAGERS]),
  archived: displayEntry('已归档', DISPLAY_PHASE.HIDDEN, [PANEL_SECTIONS.MANAGERS]),
})

export const WORKER_DISPLAY = deepFreeze({
  spawned: displayEntry('已创建', DISPLAY_PHASE.WAITING, [PANEL_SECTIONS.WORKERS]),
  running: displayEntry('运行中', DISPLAY_PHASE.ACTIVE, [PANEL_SECTIONS.WORKERS]),
  done: displayEntry('已完成', DISPLAY_PHASE.DONE, [PANEL_SECTIONS.WORKERS]),
  failed: displayEntry('失败', DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.WORKERS]),
  lost: displayEntry('已丢失', DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.WORKERS]),
})

export const REVIEW_DISPLAY = deepFreeze({
  pending: displayEntry('待审阅', DISPLAY_PHASE.WAITING, [PANEL_SECTIONS.REVIEWS]),
  approved: displayEntry('已通过', DISPLAY_PHASE.DONE, [PANEL_SECTIONS.REVIEWS]),
  rejected: displayEntry('已打回', DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.REVIEWS]),
})

export const WATCHDOG_DISPLAY = deepFreeze({
  open: displayEntry('未处理', DISPLAY_PHASE.ATTENTION, [PANEL_SECTIONS.WATCHDOG]),
  acked: displayEntry('已确认', DISPLAY_PHASE.ACTIVE, [PANEL_SECTIONS.WATCHDOG]),
  dismissed: displayEntry('已忽略', DISPLAY_PHASE.HIDDEN, [PANEL_SECTIONS.WATCHDOG]),
})

/** 辅助对象 id → 展示表（供 `auxiliaryDisplayOf` 单入口）。 */
const AUXILIARY_DISPLAY_BY_ID = Object.freeze({
  manager: MANAGER_DISPLAY,
  worker: WORKER_DISPLAY,
  review: REVIEW_DISPLAY,
  watchdog: WATCHDOG_DISPLAY,
})

// ---------------------------------------------------------------------------
// ③ 客户端 UI 可见文案（uiLabel）单一来源（裁定：视觉零变化 + 单一来源）
// ---------------------------------------------------------------------------
/**
 * 早期版本 / F9-A R2：**客户端可见文案的单一来源**。
 *
 * 背景：`plugin/client.js` 是浏览器模块（`window.__ModuleLoader__.load`，无构建、不能 import host），
 * 其状态词现值经既有测试锁定且用户可见 ⇒ **本批不改可见字面值**。因此把 client 现值收进本文件为
 * `uiLabel`（zh + en 两语），由 `board.js` 快照下发、client 按 locale 读取；client 内旧 i18n 键仅作
 * **旧服务端回退**（快照缺 `uiLabels` 时，既有渲染逐字不变）。
 *
 * ⚠️ `uiLabel` 与各方 `label` 是**两个语义**：
 *  - `label`＝host 侧规范中文（工具面/报告/看板 `displayLabel` 用，本批不改）；
 *  - `uiLabel`＝客户端可见文案现值（本批保真；两者差异见 `早期证据目录 §早期编号`，
 * 统一属可见文案变更，需用户知晓后另批）。
 * ⛔ 本表不新增状态值、不参与状态机；`source-done`/`excluded`/`unknown` 是 badge **展示键**
 * （非第 9/10 态），只为覆盖 client 现有查表空间。
 */
export const UI_LABEL_LOCALES = Object.freeze(['zh', 'en'])

/**
 * 票状态 UI 文案（值 = client `status.*` 现值；六态含 `paused`，附 legacy 归一前词与
 * `pausing`/`reviewPending` 子态）。
 * 键空间＝client `status.*` 六态/子态查表空间；`waiting*`/`compressionFailed` 属等待/压缩提示，
 * 见下方 `waiting`/`compression` 组（⛔ 不是票状态值、不参与状态机）。
 */
export const TICKET_STATUS_UI_LABELS = deepFreeze({
  queued: { zh: '排队中', en: 'queued' },
  running: { zh: '进行中', en: 'running' },
  paused: { zh: '已暂停', en: 'paused' },
  needs_you: { zh: '等你决定', en: 'needs you' },
  reviewPending: { zh: '待总管审阅', en: 'awaiting manager review' },
  done: { zh: '已完成', en: 'done' },
  failed: { zh: '失败', en: 'failed' },
  // R2：legacy 只读文案（旧账本 stopped；新账本不再产生）。
  stopped: { zh: '已停止', en: 'stopped' },
  // 早期版本 / F9-C R2：废弃态可见文案（catalog 唯一来源；client 经 board 快照
  // `uiLabels` 读取；⛔ 非新状态值——abandoned 已由 F9-C R1 进状态机，此处只补展示词）。
  abandoned: { zh: '已废弃', en: 'abandoned' },
  interrupted: { zh: '中断', en: 'interrupted' },
  blocked_memory: { zh: '阻塞(档案)', en: 'blocked (memory)' },
  pausing: { zh: '暂停中（等当前步完成）', en: 'pausing (waiting for current step)' },
})

/** 链状态 UI 文案（值 = client `chain.*` 现值；与票同态但可见词不同）。 */
export const CHAIN_STATUS_UI_LABELS = deepFreeze({
  queued: { zh: '排队中', en: 'queued' },
  running: { zh: '进行中', en: 'running' },
  paused: { zh: '已暂停', en: 'paused' },
  needs_you: { zh: '待处理', en: 'needs you' },
  done: { zh: '已完成', en: 'done' },
  stopped: { zh: '已停止', en: 'stopped' },
  // 早期版本 / F9-C R2：链废弃可见文案（与票同值；catalog 唯一来源）。
  abandoned: { zh: '已废弃', en: 'abandoned' },
})

/** needs_you reason UI 文案（值 = client `needsYou.reason.*` 现值；与 status-normalize 文案同值）。 */
export const NEEDS_YOU_REASON_UI_LABELS = deepFreeze({
  failed: { zh: '执行失败', en: 'failed' },
  interrupted: { zh: '中断（可重试）', en: 'interrupted' },
  'memory-blocked': { zh: '档案阻塞（修复后重试）', en: 'blocked (memory)' },
  unknown: { zh: '状态无法判定', en: 'unknown' },
  'review-pending': { zh: '待总管审阅', en: 'awaiting manager review' },
  'worker-lost': { zh: '执行者会话丢失', en: 'worker session lost' },
  // 早期版本 / F9-D R1：settle 无报告（即时判定）文案（= client `needsYou.reason.*` 同值）。
  'worker-no-report': { zh: '执行者结束但无有效报告', en: 'worker ended without report' },
  'user-question': { zh: '等你回答', en: 'awaiting your answer' },
})

/** 链暂停原因 UI 文案（值 = client `chain.pause.*` 现值；与 PAUSE_REASON_LABELS 同值）。 */
export const PAUSE_REASON_UI_LABELS = deepFreeze({
  'install-gate': { zh: '等安装批准', en: 'awaiting install approval' },
  'hold-next-ring': { zh: '待秘书放行', en: 'waiting for secretary release' },
  'review-pending': { zh: '待总管审阅', en: 'awaiting manager review' },
  user: { zh: '用户暂停', en: 'paused by user' },
})

/**
 * 内部等待 `waitKind` 行内文案（值 = client `status.waiting*` 现值；票/链行共用）。
 * ⛔ 非票六态值、非 needs_you reason；只为收口 client 现有可见文案（缺口裁定）。
 */
export const WAITING_UI_LABELS = deepFreeze({
  waitingReview: { zh: '等待总管审阅完成中', en: 'waiting for manager review' },
  waitingExecutorFix: { zh: '等待执行者修复完成中', en: 'waiting for executor fix' },
  waitingManager: { zh: '等待总管处理完成中', en: 'waiting for manager handling' },
  waitingNextRing: { zh: '等待下一执行单元启动中', en: 'waiting for next execution unit' },
})

/**
 * 链压缩失败提示文案（值 = client `status.compressionFailed` 现值；链行 aux 提示）。
 * ⛔ 非链状态值、非 needs_you reason（链不阻断）；只为收口 client 现有可见文案。
 */
export const COMPRESSION_UI_LABELS = deepFreeze({
  compressionFailed: { zh: '压缩失败（已记录 requested-unconfirmed，链不阻断）', en: 'compaction failed (recorded requested-unconfirmed; chain not blocked)' },
})

/**
 * 早期版本 / F9-C R2：**「已废弃」默认折叠区** UI 文案单一来源
 * （票列表 / 链列表 / scope 卡片三处折叠区共用；默认收起、点击展开）。
 *
 * ⛔ 不是状态值、不进状态机；`{n}` 由 client `t()` 插值（=废弃行数）。
 * client 旧服务端回退键同值（`abandoned.expand`/`abandoned.collapse`，单测逐项断言相等）。
 */
export const ABANDONED_SECTION_UI_LABELS = deepFreeze({
  expand: { zh: '▸ 已废弃（{n}）', en: '▸ abandoned ({n})' },
  collapse: { zh: '▾ 已废弃（{n}）', en: '▾ abandoned ({n})' },
})

/**
 * scope item badge 展示键 UI 文案（值 = client `scopes.state.*` 现值）。
 * 键空间＝8 派生态 + `source-done`/`excluded`/`unknown` 三个 badge 展示键（⛔ 非新状态）。
 */
export const SCOPE_ITEM_UI_LABELS = deepFreeze({
  planned: { zh: '待排', en: 'planned' },
  blocked: { zh: '待依赖', en: 'pending deps' },
  ready: { zh: '可放行', en: 'ready' },
  running: { zh: '进行中', en: 'running' },
  done: { zh: '已完成', en: 'done' },
  failed: { zh: '失败', en: 'failed' },
  deferred: { zh: '延后', en: 'deferred' },
  needsUser: { zh: '需你处理', en: 'needs you' },
  // 早期版本 / F9-C R2：scope item 显式废弃（v2 持久 state=abandoned）badge 文案（catalog 唯一来源）。
  abandoned: { zh: '已废弃', en: 'abandoned' },
  'source-done': { zh: '已完成', en: 'done' },
  excluded: { zh: '已排除（保留30天）', en: 'excluded (kept 30d)' },
  unknown: { zh: '—', en: '—' },
})

/** 面板 7 分区文字（3 核 + 4 辅助；`uiLabel` 仅覆盖 client 已渲染的 3 核区标题）。 */
export const PANEL_SECTION_LABELS = deepFreeze({
  scopes: { label: '授权范围', layer: 'core', uiLabel: { zh: '授权范围', en: 'Authorized scopes' } },
  tickets: { label: '工单', layer: 'core', uiLabel: { zh: '工单', en: 'Tickets' } },
  chains: { label: '任务链', layer: 'core', uiLabel: { zh: '任务链', en: 'Chains' } },
  managers: { label: '总管', layer: 'auxiliary', uiLabel: { zh: '总管', en: 'Managers' } },
  workers: { label: '执行者', layer: 'auxiliary', uiLabel: { zh: '执行者', en: 'Executors' } },
  reviews: { label: '审阅', layer: 'auxiliary', uiLabel: { zh: '审阅', en: 'Reviews' } },
  watchdog: { label: '看门狗', layer: 'auxiliary', uiLabel: { zh: '看门狗', en: 'Watchdog' } },
})

/** 全部 uiLabel 表（board 快照 `uiLabels` 字段直接下发的唯一聚合；client 按 locale 读取）。 */
export const UI_LABELS = deepFreeze({
  ticketStatus: TICKET_STATUS_UI_LABELS,
  chainStatus: CHAIN_STATUS_UI_LABELS,
  needsYouReason: NEEDS_YOU_REASON_UI_LABELS,
  pauseReason: PAUSE_REASON_UI_LABELS,
  scopeItem: SCOPE_ITEM_UI_LABELS,
  waiting: WAITING_UI_LABELS,
  compression: COMPRESSION_UI_LABELS,
  // 早期版本 / F9-C R2：「已废弃」折叠区文案（票/链/scope 三处共用；⛔ 非状态词表）。
  abandonedSection: ABANDONED_SECTION_UI_LABELS,
})

/**
 * 从 uiLabel 表取单条可见文案（纯函数、永不抛；缺失/locale 非 en ⇒ zh，再缺 ⇒ undefined）。
 * @param {object} labels UI_LABELS 或其子表
 * @param {string} group 分组键（ticketStatus/chainStatus/needsYouReason/pauseReason/scopeItem/waiting/compression）
 * @param {string} key 状态/原因键
 * @param {string} [locale] 'zh'|'en'（其它 ⇒ zh）
 * @returns {string|undefined}
 */
export function uiLabelOf(labels, group, key, locale) {
  const table = isObject(labels) ? ownLookup(labels, textOf(group)) : undefined
  if (!isObject(table)) return undefined
  const entry = ownLookup(table, textOf(key))
  if (!isObject(entry)) return undefined
  const value = textOf(entry[textOf(locale) === 'en' ? 'en' : 'zh'])
  return value === '' ? undefined : value
}

/** 未知值统一降级项（永不抛）。 */
function unknownDisplayOf(raw, sections) {
  const text = textOf(raw)
  return {
    status: text === '' ? 'unknown' : text,
    label: text === '' ? '未知状态' : `未知状态（${text}）`,
    phase: DISPLAY_PHASE.UNKNOWN,
    sections: sections.slice(),
    known: false,
  }
}

/** scope 展示派生（未知值降级；只读）。 */
export function scopeDisplayOf(state) {
  const raw = textOf(state)
  const entry = ownLookup(SCOPE_DISPLAY, raw)
  if (entry === undefined) return unknownDisplayOf(raw, [PANEL_SECTIONS.SCOPES])
  return { status: raw, label: entry.label, phase: entry.phase, sections: [...entry.sections], known: true }
}

/** scope reason → 中文文案（精确匹配优先，其次 `base:suffix`；未知回退原值）。 */
export function scopeReasonLabelOf(reason) {
  const raw = textOf(reason)
  if (raw === '') return ''
  const exact = ownLookup(SCOPE_REASON_LABELS, raw)
  if (exact !== undefined) return exact
  const colon = raw.indexOf(':')
  if (colon > 0) {
    const base = ownLookup(SCOPE_REASON_LABELS, raw.slice(0, colon))
    if (base !== undefined) return `${base}（${raw.slice(colon + 1)}）`
  }
  return raw
}

/**
 * scope item 展示派生（8 态 + excluded/reason；未知值降级，永不抛）。
 * 入参可为状态字符串，或 item 视图/行 `{state, reason, excluded}`。
 */
export function scopeItemDisplayOf(itemOrState, reasonArg) {
  const input = isObject(itemOrState) ? itemOrState : null
  const state = textOf(input !== null ? input.state : itemOrState)
  const reason = textOf(input !== null && input.reason !== undefined ? input.reason : reasonArg)
  const excluded = input !== null && input.excluded === true
  if (excluded) {
    return {
      state: 'deferred',
      label: SCOPE_REASON_LABELS.excluded,
      phase: DISPLAY_PHASE.DEFERRED,
      sections: [PANEL_SECTIONS.SCOPES],
      reason: 'excluded',
      reasonLabel: SCOPE_REASON_LABELS.excluded,
      known: true,
      excluded: true,
    }
  }
  const entry = ownLookup(SCOPE_ITEM_DISPLAY, state)
  const reasonLabel = reason === '' ? '' : scopeReasonLabelOf(reason)
  if (entry === undefined) {
    return {
      ...unknownDisplayOf(state, [PANEL_SECTIONS.SCOPES]),
      reason: reason === '' ? null : reason,
      reasonLabel: reasonLabel === '' ? null : reasonLabel,
    }
  }
  return {
    state,
    label: entry.label,
    phase: entry.phase,
    sections: [...entry.sections],
    reason: reason === '' ? null : reason,
    reasonLabel: reasonLabel === '' ? null : reasonLabel,
    known: true,
    excluded: excluded,
  }
}

/** 票/链状态字符串展示派生（7 值；未知值降级，永不抛）。 */
export function ticketChainDisplayOf(status) {
  const raw = textOf(status)
  const entry = ownLookup(TICKET_CHAIN_DISPLAY, raw)
  if (entry === undefined) return unknownDisplayOf(raw, [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS])
  return {
    status: raw,
    label: entry.label,
    phase: entry.phase,
    sections: [...entry.sections],
    known: true,
    // 早期版本 / F9-C R1：abandoned 已进状态机（真实写路径已存在）⇒ 只读标记，⛔ 不再标 placeholder。
    ...(raw === ABANDONED_STATUS ? { abandoned: true } : {}),
  }
}

/** 票展示派生（状态读时归一 + needs_you/paused reason 文案；未知值经 status-normalize 降级为 needs_you(unknown)）。
 * 早期版本 / F9-C R1：`abandoned` 已进 status-normalize 状态机（`superagent_ticket_abandon` 写路径），
 * 真实行按「已废弃」展示（默认折叠区由 C2 展示环接线）。 */
export function ticketDisplayOf(ticket) {
  const view = normalizeTicket(ticket)
  const status = isObject(view) ? textOf(view.status) : ''
  const entry = ownLookup(TICKET_CHAIN_DISPLAY, status)
  const needsYouReason = status === UNIFIED_STATUS.NEEDS_YOU && isObject(view) ? textOf(view.needsYouReason) : ''
  const pauseReason = status === UNIFIED_STATUS.PAUSED && isObject(view) ? textOf(view.pauseReason) : ''
  return {
    status,
    label: ticketDisplayLabel(ticket),
    phase: entry !== undefined ? entry.phase : DISPLAY_PHASE.ATTENTION,
    sections: entry !== undefined ? [...entry.sections] : [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS],
    reason: needsYouReason !== '' ? needsYouReason : (pauseReason !== '' ? pauseReason : null),
    reasonLabel: needsYouReason !== '' ? needsYouReasonLabelOf(needsYouReason) : (pauseReason !== '' ? pauseReasonLabelOf(pauseReason) : null),
    known: entry !== undefined,
    ...(isObject(view) && typeof view.legacyStatus === 'string' ? { legacyStatus: view.legacyStatus } : {}),
  }
}

/** 链展示派生（六态读时归一 + pauseReason 文案；未知值降级，永不抛）。 */
export function chainDisplayOf(chain) {
  const view = normalizeChain(chain)
  const status = isObject(view) ? textOf(view.status) : ''
  const entry = ownLookup(TICKET_CHAIN_DISPLAY, status)
  const needsYouReason = status === UNIFIED_STATUS.NEEDS_YOU && isObject(view) ? textOf(view.needsYouReason) : ''
  const pauseReason = status === UNIFIED_STATUS.PAUSED && isObject(view) ? textOf(view.pauseReason) : ''
  return {
    status,
    label: chainDisplayLabel(chain),
    phase: entry !== undefined ? entry.phase : DISPLAY_PHASE.ATTENTION,
    sections: entry !== undefined ? [...entry.sections] : [PANEL_SECTIONS.TICKETS, PANEL_SECTIONS.CHAINS],
    reason: needsYouReason !== '' ? needsYouReason : (pauseReason !== '' ? pauseReason : null),
    reasonLabel: needsYouReason !== '' ? needsYouReasonLabelOf(needsYouReason) : (pauseReason !== '' ? pauseReasonLabelOf(pauseReason) : null),
    known: entry !== undefined,
    ...(isObject(view) && typeof view.legacyStatus === 'string' ? { legacyStatus: view.legacyStatus } : {}),
  }
}

/** 辅助对象状态展示派生（manager/worker/review/watchdog；未知对象/状态降级，永不抛）。 */
export function auxiliaryDisplayOf(objectId, status) {
  const id = textOf(objectId)
  const table = ownLookup(AUXILIARY_DISPLAY_BY_ID, id)
  const raw = textOf(status)
  if (table === undefined) {
    return { objectId: id, ...unknownDisplayOf(raw, []) }
  }
  const entry = ownLookup(table, raw)
  if (entry === undefined) return { objectId: id, ...unknownDisplayOf(raw, []) }
  return { objectId: id, status: raw, label: entry.label, phase: entry.phase, sections: [...entry.sections], known: true }
}
