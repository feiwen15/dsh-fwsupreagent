/**
 * scopes.js — 早期版本 / 0.6.40 环1
 * **授权范围账本（scope）+ 依赖投影**核心（纯逻辑；零 `@deepseek-ai/*` import）。
 *
 * 口径（早期版本 S 环 早期更新：scope 只入账，推进靠 lead 手动放行）：
 *  - scope 只承载「**还没建票的那部分授权**」：未物化项在工单账本里天然不存在，由 scope 可见/可依赖/可收口；
 *  - **状态全派生**（⛔ 不双写、不造第四状态机）：deps 推导 + 物化后**投影**票状态；
 *    `state.scopes[].items[]` **⛔ 不落任何 status 字段**；deferred/needsUser 只在 item.note 标记 + 上报中出现；
 * 早期版本 / F9-B：schema v2 起另有**持久 `item.state`**（pending/ready/running/done/abandoned；B1 建字段 +
 * 迁移，B2 写侧维护 create/add/sync/update/drop）；早期版本 / v1 兼容退役 R2 起：**读侧 v1 已 fail-closed**
 *    （`storage.js#readStateRaw` 版本闸；生产 `ctx.schemaVersion` 恒为 2 ⇒ 读持久值），`ctx.schemaVersion<2`/缺失
 * 的旧 8 态派生**仅供迁移脚本内部**（⛔ 不再是生产读侧回退路径）；
 *  - 完成判据 = 物化票 `done`（evidence 缺失只做只读告警）；源文档 ✅/完成时间（source-done）只在**无票**时作完成事实
 *    （Q2 裁定：有票以票为唯一权威）；
 *  - `ready(item) = depsSatisfied ∧ resourceFree ∧ !pausedOrSilent`；
 *    `releaseAllowed(item) = ready ∧ slotFree`；
 *  - 文档即授权：sourcePath 解析出的项 = 已授权；新增项由 `scope_sync` 自动入账（**不建票、永不自动建票**）；
 * 删除/改 key ⇒ 原 item 保留 + note 追加 `deferred(reason:source-removed|source-changed)` + 上报；
 *  - **建票唯一入口 = lead 显式调用 `superagent_scope_release`**（手动放行，走原 `ticketCreated` 派发链）；
 * 无自动放行驱动、无 hold/冻结/绑定窗口/confirm 派生（早期版本 S 环彻底删除，⛔ 不保留兼容字段）；
 *  - ⛔ scope 永不预建票；lead/用户只在「收口门 / 异常须裁定 / 通知流」三处出现，**ready 不问人**。
 *
 * 分开的 IO：
 *  - 纯函数（读 state 视图 + 注入 ctx）→ `deriveScopeView` / `buildReleaseTicketInput`；
 *  - 源文档读取（只读；允许工作区外绝对路径，⛔ 不写源文件）→ `resolveScopeSourcePath` / `readScopeSource`。
 *
 * 与工单/链的关系：建票/派发**复用** `host/tickets.js#createTicket` 与 index.js 的 `ticketCreated` 派发链
 * （route=manager → assignManagerTicket；executor → startWorker）；本模块不写第四状态机。
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve as resolvePath } from 'node:path'

import { parseScopeMarkdown, SCOPE_GATE_DEP_PREFIX, SCOPE_RESOURCE_DEP_PREFIX } from './plan.js'
// R1a（T-20261206-690）：链↔scope 绑定投影与 `chain-authority.js` **同口径**（归档不参与、多命中 ambiguous）。
// ⛔ 不另写第二套归档过滤/歧义判定。
import { scopeBindingsOfChain } from './chain-authority.js'
// 早期环 V：item 级「动工前必读上下文指针」`contextRefs` 的结构归一**复用 T 环单一实现**
// （`normalizeContextRefs`：数组/字符串/空串/超长/超量/去重保序）⇒ ⛔ 不另写第二套归一。
import { mergeContextRefs, normalizeContextRefs, normalizeRefText } from './context-refs.js'
import * as pauseCore from './pause-core.js'
// C4 / 2026-12-01（scope 三件套）：Q12 收口裁决记录 `scope.review` 的归一**单一来源**在 scope-audit.js
// （纯逻辑 leaf，零 IO）；本模块只做账本字段白名单归一/读侧投影（⛔ 不另写第二套形状归一）。
import { normalizeScopeReviewOf } from './scope-audit.js'
import { activeHoldsOf } from './selfcheck-quiet.js'
// 早期版本 A6/7 D6：workspace 暂停「独立载体」纯读派生（已过期 pause: hold 行 = 第二载体；
// hold TTL 到期后长暂停仍可识别/处置）。⛔ 只读；写入侧在 index.js（B 文件，本环不改）。
import { workspacePauseCarrierOf } from './watchdog-control.js'
// 六态读时归一化单一口径（早期环2）：票逻辑状态只认 `status-normalize.fromTicketStatus`（⛔ 不自造映射）。
import { uniqueStrings, textOf, fromTicketStatus, fromChainStatus } from './status-normalize.js'
// 状态机收敛 R5（T-20261205-657）：scope item 的「链/票状态 → 派生视图 / 持久值」映射**显式表单源**
// = `scope-status-map.js`（叶子；只 import status-normalize ⇒ 本模块 import 它无环）。
// ⛔ 别在本文件再写状态→派生状态的第二份映射（新增/删除状态只改表一处）。
import { scopeItemDerivedOf, SCOPE_ITEM_VIEW_STATES } from './scope-status-map.js'
// 早期版本b / 0.6.41 环1 R1：链绑定只读投影的**链状态枚举 / 安装门原因**
// 以 `host/chain.js` 实际导出为准（⛔ 不自造链状态词表；本模块只做「链状态 → scope item 派生状态」映射）。
import { CHAIN_STATUS, INSTALL_GATE_REASON } from './chain.js'
// 早期版本：派生层槽位读数（runningWorkers/maxConcurrentWorkers）复用同一纯函数。
import { shouldDeferDispatch } from './runtime-config.js'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/**
 * item 派生状态（**只派生、不落库**；`source-done` 是 done 的派生标记不是第 9 态）。
 * R5（T-20261205-657）：值集单源上移到 `scope-status-map.js#SCOPE_ITEM_VIEW_STATES`（⛔ 不再本地重写字面量）。
 */
const SCOPE_ITEM_STATUSES = SCOPE_ITEM_VIEW_STATES

/**
 * 早期版本 / F9-B R1
 *
 * **scope item 持久状态（`state.scopes[].items[].state`）5 值词表 —— schema v2 新增字段的唯一写侧常量**。
 *
 * - 与上面的 `SCOPE_ITEM_STATUSES`（8 态**读时派生视图**，⛔ 仍不落库）**不是同一套**：
 *   5 值是 v2 起落库的独立状态机（B2 起由票/链驱动、lead 可 abandon；B4 接线）；
 *   8 态仍由 `deriveItemView` 派生（早期版本起：v2 项的 reason/gates 事实来源；旧派生仅供迁移脚本内部）。
 * - 本批（B1）只做**写侧最小接入**：新建 item 写初值 + 归一化保留合法值 + 迁移脚本按旧派生回填；
 *   ⛔ 不改读侧派生、⛔ 不改 excluded/closure/审核门语义、⛔ 不产生 abandoned 写路径。
 * - `abandoned` 与展示层 `state-catalog.js#ABANDONED_STATUS` 同值；B1 仅在**迁移**时把既有
 *   `excluded` 软删项映射为 abandoned（原 excluded 语义保留：非阻断/可回捞/不可 release）。
 */
export const SCOPE_ITEM_PERSISTED_STATE = Object.freeze({
  PENDING: 'pending',
  READY: 'ready',
  RUNNING: 'running',
  DONE: 'done',
  ABANDONED: 'abandoned',
})

/** 持久状态 5 值（顺序＝设计卡 §1.1：pending/ready/running/done/abandoned）。 */
export const SCOPE_ITEM_PERSISTED_STATES = Object.freeze(Object.values(SCOPE_ITEM_PERSISTED_STATE))

/**
 * 是否合法 item 持久状态（5 值；`textOf` 归一 + 数组 includes ⇒ ⛔ 不吃原型链键）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isScopeItemPersistedState(value) {
  return SCOPE_ITEM_PERSISTED_STATES.includes(textOf(value))
}

/**
 * **scope item 授权等级（`authz`）5 值词表 —— schema v7 新增字段的唯一写侧常量**。
 *
 * 授权源：`docs/授权范围-2026-12-07-authz等级记录.md` §0① / §三（只记录，⛔ 不做执行层/硬拦）。
 * - 顺序＝升级方向：`readonly`(L0) < `strict`(L1) < `suggest`(L2) < `extend`(L3) < `goal`(L4)。
 * - **强制存在**：每个 item 都必须有 `authz`（新建默认 `suggest`（L2）；归一/读侧缺失兜底 `suggest`（L2）；迁移全量补齐）。
 * - 升级（序号变大）必须带 `authzReason`（用户原话/批准记录，只入审计 + item.note，⛔ 不落 item 字段）；
 *   降级/同值不要求；秘书可降不可升（升级来源必须是用户原话/批准记录）。
 * - ⛔ 本字段不改变 release/gates/deliveryClass/acceptance 任何行为（等级违规靠审阅兜底）。
 */
export const SCOPE_AUTHZ_LEVELS = Object.freeze({
  READONLY: 'readonly',
  STRICT: 'strict',
  SUGGEST: 'suggest',
  EXTEND: 'extend',
  GOAL: 'goal',
})

/** 授权等级 5 值（顺序即升级方向；代码固定枚举）。 */
export const SCOPE_AUTHZ_ORDER = Object.freeze(Object.values(SCOPE_AUTHZ_LEVELS))

/** 新建/缺失兜底默认值＝L2 建议执行（2026-12-07 用户「改默认L2」）。 */
export const SCOPE_AUTHZ_DEFAULT = SCOPE_AUTHZ_LEVELS.SUGGEST

/** 授权等级显示名（`authzLabelOf` 单源；⛔ 各处不另写 "Lx …" 字面量）。 */
export const SCOPE_AUTHZ_LABELS = Object.freeze({
  [SCOPE_AUTHZ_LEVELS.READONLY]: 'L0 只读',
  [SCOPE_AUTHZ_LEVELS.STRICT]: 'L1 按机制',
  [SCOPE_AUTHZ_LEVELS.SUGGEST]: 'L2 建议执行',
  [SCOPE_AUTHZ_LEVELS.EXTEND]: 'L3 可扩机制',
  [SCOPE_AUTHZ_LEVELS.GOAL]: 'L4 目标优先',
})

/**
 * 授权等级「仍要问」文本（**卡面注入单源**；与授权文档 §三「仍必须问用户」列同口径）。
 *
 * 2026-12-07（authz 记录批 R4 / ring-plan §R4 + lead D4）：放行票 / 执行者卡 / 链审阅卡 / 交接状态卡
 * 共用同一行文案 ⇒ 只在本模块维护，⛔ 各调用点不复制「仍要问」长文。
 */
export const SCOPE_AUTHZ_STILL_ASK = Object.freeze({
  [SCOPE_AUTHZ_LEVELS.READONLY]: '任何写文件/改代码/安装/删除',
  [SCOPE_AUTHZ_LEVELS.STRICT]: '机制/范围/验收变化',
  [SCOPE_AUTHZ_LEVELS.SUGGEST]: '机制外变化/安装/不可逆/合并',
  [SCOPE_AUTHZ_LEVELS.EXTEND]: '安装/重启/发布/不可逆/树合并/提交/改验收',
  [SCOPE_AUTHZ_LEVELS.GOAL]: '安装/重启/发布/不可逆/树合并/提交/目标变化',
})

/** 等级序号（非法/缺失一律按默认 `suggest`（L2）处理；仅供本模块升级判定）。 */
function authzRankOf(value) {
  const index = SCOPE_AUTHZ_ORDER.indexOf(textOf(value))
  return index >= 0 ? index : SCOPE_AUTHZ_ORDER.indexOf(SCOPE_AUTHZ_DEFAULT)
}

/**
 * 是否合法授权等级（5 值；`textOf` 归一 + 数组 includes ⇒ ⛔ 不吃原型链键）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isScopeAuthzLevel(value) {
  return SCOPE_AUTHZ_ORDER.includes(textOf(value))
}

/**
 * 授权等级显示名（未知值 ⇒ 空串；调用方自行决定兜底文案）。
 * @param {unknown} value
 * @returns {string}
 */
export function authzLabelOf(value) {
  const code = textOf(value)
  return Object.prototype.hasOwnProperty.call(SCOPE_AUTHZ_LABELS, code) ? SCOPE_AUTHZ_LABELS[code] : ''
}

/**
 * `newAuthz` 是否为相对 `oldAuthz` 的**升级**（序号变大；缺失/非法按 `suggest`（L2）兜底）。
 * 升级必须带 `authzReason`；降级/同值不要求。
 * @param {unknown} oldAuthz
 * @param {unknown} newAuthz
 * @returns {boolean}
 */
export function isAuthzUpgradeOf(oldAuthz, newAuthz) {
  return authzRankOf(newAuthz) > authzRankOf(oldAuthz)
}

/**
 * 授权等级「仍要问」文本（缺失/非法按默认 `suggest`（L2）兜底；未知 code 不回空）。
 * @param {unknown} value
 * @returns {string}
 */
export function authzStillAskOf(value) {
  const code = isScopeAuthzLevel(value) ? textOf(value) : SCOPE_AUTHZ_DEFAULT
  const text = SCOPE_AUTHZ_STILL_ASK[code]
  return typeof text === 'string' && text !== '' ? text : SCOPE_AUTHZ_STILL_ASK[SCOPE_AUTHZ_DEFAULT]
}

/**
 * **卡面单行**（放行票 / 执行者卡 / 链审阅卡 / 交接状态卡共用；2026-12-07 R4 + lead D4/D5）。
 *
 * 格式：`授权等级：L1 strict｜仍要问：机制/范围/验收变化`（`Lx` = 序号，`code` = 5 值枚举）。
 * 实测最长（L4 goal）≈ 97 UTF-8 字节，缺省 suggest（L2）≈ 79B；一行短文本，⛔ 不是执行层/硬拦/deny。
 * @param {unknown} value
 * @returns {string}
 */
export function authzCardLineOf(value) {
  const code = isScopeAuthzLevel(value) ? textOf(value) : SCOPE_AUTHZ_DEFAULT
  const level = SCOPE_AUTHZ_ORDER.indexOf(code)
  return `授权等级：L${level} ${code}｜仍要问：${authzStillAskOf(code)}`
}

/**
 * 按链解析绑定 item 的授权卡面行（**卡面 caller 单一入口**；fail-soft 永不抛）。
 *
 * 2026-12-07（authz 记录批 R4 / lead D4）：caller 按 `chain.scopeId` 找绑定 item（`item.chainId === chain.id`）；
 *  - 命中且 `item.authz` 为合法 5 值 ⇒ `authzCardLineOf(item.authz)`；
 *  - 无链 / 无 item / item 缺 authz / item.authz 非法 / 脏 state ⇒ `''`（caller 不插行，旧卡逐字不变）。
 * ⚠️ 必须读**原始** `item.authz`（⛔ 先 normalize）：`normalizeScopeItem` 会把缺失/非法 authz 兜底成 `suggest`（L2），
 * 用它做 fail-soft 判定会把「无 authz」误渲染成 L1 strict 行。`authzCardLineOf` 自身的 suggest 兜底只服务
 * 直接构造卡面（放行票 / 执行者卡 caller 已解析出合法值）的调用方。
 * @param {object} state `storage.readState()` 视图（或含 `scopes` 的账本快照）
 * @param {object} chain 链行（至少 `id`；`scopeId` 可选）
 * @returns {string}
 */
export function authzLineForChainOf(state, chain) {
  try {
    const chainId = textOf(isObject(chain) ? chain.id : '')
    if (chainId === '') return ''
    if (!isObject(state) || !Array.isArray(state.scopes)) return ''
    const scopeId = textOf(chain?.scopeId)
    for (const scope of state.scopes) {
      if (!isObject(scope)) continue
      if (scopeId !== '' && textOf(scope.id) !== scopeId) continue
      const items = Array.isArray(scope.items) ? scope.items : []
      for (const item of items) {
        if (!isObject(item) || textOf(item.chainId) !== chainId) continue
        return isScopeAuthzLevel(item.authz) ? authzCardLineOf(item.authz) : ''
      }
    }
    return ''
  } catch {
    return ''
  }
}

/**
 * 新建 item 的**初始持久状态**（B1 写侧口径；B2 起 sync/update 按实时读数推进）：
 *  - 无任何依赖 token（含 `gate:`/`resource:`）⇒ `ready`（可放行候选；仍需 lead 手动 `scope_release`）
 *  - 有任何依赖 ⇒ `pending`（等依赖/门完成）
 * ⛔ 不看票（新建 item 不可能已物化）；⛔ 不落 8 态派生（读侧 B3 起对 v2 账本按持久值展示）。
 * @param {{deps?:unknown}} item
 * @returns {'pending'|'ready'}
 */
export function initialScopeItemStateOf(item) {
  const deps = uniqueStrings(isObject(item) ? item.deps : [])
  return deps.length === 0 ? SCOPE_ITEM_PERSISTED_STATE.READY : SCOPE_ITEM_PERSISTED_STATE.PENDING
}

/**
 * **旧派生 8 态 → v2 持久 5 态** 唯一映射（迁移回填用；纯函数、永不抛）。
 *
 * 输入＝`deriveItemView` 产出的 item 视图（B1 ⛔ 不改该派生，⛔ 不另造第二套派生）。
 * 规则（顺序即优先级）：
 *  ① `excluded === true`（软删）⇒ `abandoned`（映射原 excluded 语义；B4 起才有 abandon 写路径）
 *  ② 派生 `done` ⇒ `done`
 *  ③ 已物化（`ticketId`/`chainId` 非空；含票/链异常态）⇒ `running`（工作已开始、未完成）
 *  ④ 未物化且派生 `ready` ⇒ `ready`
 *  ⑤ 其余（planned/blocked/failed/deferred/needsUser）⇒ `pending`
 *
 * ⚠️ 已物化项（rule③；含票 failed/needs_you/stopped）= `running`（5 值词表无 `failed`）：
 *    B3 读侧 dual-read 必须**按票/链状态派生展示** failed/needsUser/blocked（见 `applyPersistedItemStateOf`；
 *    ⛔ 静默显示为 running）；只有**未物化**项的 planned/blocked/deferred/needsUser 才落 `pending`
 *    （展示仍按依赖/源事实给 reason；B4 票/链驱动接线后由持久 state 推进）。
 * @param {object} itemView
 * @returns {'pending'|'ready'|'running'|'done'|'abandoned'}
 */
export function itemStateFromDerivedViewOf(itemView) {
  if (!isObject(itemView)) return SCOPE_ITEM_PERSISTED_STATE.PENDING
  if (itemView.excluded === true) return SCOPE_ITEM_PERSISTED_STATE.ABANDONED
  if (textOf(itemView.state) === 'done') return SCOPE_ITEM_PERSISTED_STATE.DONE
  if (textOf(itemView.ticketId) !== '' || textOf(itemView.chainId) !== '') return SCOPE_ITEM_PERSISTED_STATE.RUNNING
  if (textOf(itemView.state) === 'ready') return SCOPE_ITEM_PERSISTED_STATE.READY
  return SCOPE_ITEM_PERSISTED_STATE.PENDING
}

/**
 * 早期版本 / F9-B R2：
 * **写侧状态判定单一实现**（create/add/sync 新建项初值、restore/undefer 复判共用）。
 *
 * 判定顺序（与读侧派生**同一依赖实现** `depsSatisfiedOf`，⛔ 不另写第二套）：
 *  ① 已物化（`ticketId`/`chainId` 非空；含新建预绑定项）⇒ `running`（与 B1 迁移映射同口径：
 * 工作已开始未完成；完成/终态由 B4 票/链驱动）；
 *  ② 依赖（item-key / `gate:<name>` / `resource:<name>`）**全部满足** ⇒ `ready`
 *     （gate 满足=既有 `gateStateOf` 口径：`doneAt` 非空 + evidence 非空）；
 *  ③ 其余 ⇒ `pending`。
 * ⛔ 不评估槽位/暂停/静默（那是放行时读侧 gate，不是持久初值）；⛔ 不写 done（完成只由票/链驱动）。
 *
 * @param {object} scope 含 items[]/gates/resources 的候选 scope（新建项已在内）
 * @param {object} item 待判 item
 * @param {object} [ctx] 读侧依赖上下文（tickets/chains/scopes/sourceMap/sourceAvailable/occupancy…）
 * @returns {'pending'|'ready'|'running'}
 */
export function deriveScopeItemPersistedStateOf(scope, item, ctx = {}) {
  return readScopeItemPersistedStateOf(scope, item, ctx).state
}

/** 判定读数（内部单一实现；带 reasons 供 plan/测试）。 */
function readScopeItemPersistedStateOf(scope, item, ctx = {}) {
  if (!isObject(item)) return { state: SCOPE_ITEM_PERSISTED_STATE.PENDING, reasons: [] }
  if (textOf(item.ticketId) !== '' || textOf(item.chainId) !== '') {
    return { state: SCOPE_ITEM_PERSISTED_STATE.RUNNING, reasons: [] }
  }
  const reading = depsSatisfiedOf(scope, item, isObject(ctx) ? ctx : {})
  return {
    state: reading.satisfied ? SCOPE_ITEM_PERSISTED_STATE.READY : SCOPE_ITEM_PERSISTED_STATE.PENDING,
    reasons: reading.problems,
  }
}

/**
 * 早期版本 / F9-B R2：对**新建 item 集合**应用上面的判定（写路径事务内调用；纯内存、幂等）。
 *  - `ctx.parsed`（源文档解析结果）存在且未显式给 `sourceMap` ⇒ 内部按源文档建 sourceMap
 *    （item-key 依赖按源文档 ✅ 判定满足，与读侧派生同口径）；
 *  - 只改 `item.state`（不碰其它字段）；返回逐项计划供审计事件用。
 * @param {object} scope 候选 scope（含全部 items）
 * @param {object[]} items 本次新建（或需初值判定）的 item 引用
 * @param {object} [ctx]
 * @returns {{changed:boolean, plan:Array<{key:string, from:string|null, to:string, changed:boolean, reasons:string[]}>}}
 */
export function applyInitialScopeItemStatesOf(scope, items, ctx = {}) {
  const base = isObject(ctx) ? ctx : {}
  const effective = { ...base }
  if (!(base.sourceMap instanceof Map) && isObject(base.parsed)) {
    effective.sourceMap = sourceMapOf(base.parsed)
    effective.sourceAvailable = base.sourceAvailable !== false
  }
  const plan = []
  let changed = false
  for (const item of Array.isArray(items) ? items : []) {
    if (!isObject(item)) continue
    const from = isScopeItemPersistedState(item.state) ? textOf(item.state) : null
    const reading = readScopeItemPersistedStateOf(scope, item, effective)
    const itemChanged = from !== reading.state
    if (itemChanged) item.state = reading.state
    if (itemChanged) changed = true
    plan.push({ key: textOf(item.key), from, to: reading.state, changed: itemChanged, reasons: reading.reasons })
  }
  return { changed, plan }
}

/**
 * 早期版本 / F9-B R2：**旧账本缺/非法 `state` 的项按 B1 迁移规则补写**（sync 写路径；幂等、只补缺失）。
 * 规则复用 B1 单一映射：`deriveScopeView` 派生视图 → `itemStateFromDerivedViewOf`（⛔ 不造第二套派生）。
 * ⚠️ 只处理缺失/非法值；既有合法 state（含 lead 显式写入）一律不改（B4 票/链驱动除外）。
 * @param {object} scope 归一化 scope（调用方事务内 live 行）
 * @param {object} [ctx] `deriveScopeView` 上下文（tickets/chains/scopes/sources…）
 * @returns {{changed:Array<{key:string,from:null,to:string}>, count:number}}
 */
export function backfillMissingScopeItemStatesOf(scope, ctx = {}) {
  const items = isObject(scope) && Array.isArray(scope.items) ? scope.items : []
  const missing = items.filter((item) => isObject(item) && !isScopeItemPersistedState(item.state))
  if (missing.length === 0) return { changed: [], count: 0 }
  let view = null
  try {
    view = deriveScopeView(scope, isObject(ctx) ? ctx : {})
  } catch {
    view = null
  }
  const viewByKey = new Map()
  for (const row of Array.isArray(view?.items) ? view.items : []) {
    if (isObject(row)) viewByKey.set(textOf(row.key), row)
  }
  const changed = []
  for (const item of missing) {
    const next = itemStateFromDerivedViewOf(viewByKey.get(textOf(item.key)))
    if (!isScopeItemPersistedState(next)) continue
    item.state = next
    changed.push({ key: textOf(item.key), from: null, to: next })
  }
  return { changed, count: changed.length }
}

/**
 * 早期版本 / F9-B R4：
 * **未物化 pending 项的「依赖满足 ⇒ ready」复算**（R-1 消解；只升级、不降级）。
 *
 * 背景：B3 读侧 `pending` 权威（⛔ 不升级为 ready，防误报可放行）⇒ 迁移后依赖才满足的项会永久 `planned`
 * 直到 `scope_sync`。B4 在票/链终态/审阅驱动时（以及 `scope_sync`）调用本函数，按与写侧同一判定
 * `deriveScopeItemPersistedStateOf`（→ `depsSatisfiedOf`）把**未物化**项 `pending → ready`。
 *
 * 边界：
 *  - 只处理 `state==='pending'` 且无 ticketId/chainId、未 excluded/abandoned 的项；`ready` 不降级
 *    （事实 blocker 由读侧派生降级展示，B3 口径）；`done`/`running` 永不手写；归档 scope 只读；v2 才写。
 *  - 幂等：依赖未满足/已是 ready ⇒ 0 变更。
 * @param {object} scope 归一化/原始 scope（含 items[]/gates/resources）
 * @param {object} [ctx] `depsSatisfiedOf` 上下文（tickets/chains/scopes/occupancy/sourceMap/sourceAvailable…）
 * @returns {{changed:Array<{key:string,from:string,to:string,reasons:string[]}>}}
 */
export function recomputeScopeItemReadinessOf(scope, ctx = {}) {
  const changed = []
  if (!isObject(scope) || scope.archived === true || !Array.isArray(scope.items)) return { changed }
  const base = isObject(ctx) ? ctx : {}
  const at = textOf(base.nowIso) || isoOf(Date.now())
  for (const item of scope.items) {
    if (!isObject(item)) continue
    if (item.excluded === true) continue
    if (textOf(item.state) !== SCOPE_ITEM_PERSISTED_STATE.PENDING) continue
    if (textOf(item.ticketId) !== '' || textOf(item.chainId) !== '') continue
    const reading = readScopeItemPersistedStateOf(scope, item, base)
    if (reading.state !== SCOPE_ITEM_PERSISTED_STATE.READY) continue
    item.state = SCOPE_ITEM_PERSISTED_STATE.READY
    item.updatedAt = at
    scope.updatedAt = at
    changed.push({ key: textOf(item.key), from: SCOPE_ITEM_PERSISTED_STATE.PENDING, to: SCOPE_ITEM_PERSISTED_STATE.READY, reasons: reading.reasons })
  }
  return { changed }
}

/**
 * 早期版本 / F9-B R4：state 级 R-1 复算（票/链终态/审阅装配层调用；同一事务内、幂等）。
 * 早期版本 / v1 兼容退役 R2 起：v1 账本在该函数之前已被 `withState`/`readState` 的版本闸拒绝 ⇒ 本跳过不可达
 *（保留为纯函数防御，⛔ 不再产生 v1 写侧兼容路径）；归档 scope 跳过。
 * @param {object} state live state（withState 内）
 * @param {object} [ctx] 可注入 tickets/chains/scopes/occupancy/sourceMap…（缺省取 state 账本事实）
 * @returns {{changed:Array<{scopeId:string,key:string,from:string,to:string}>}}
 */
export function recomputeScopeItemReadinessInStateOf(state, ctx = {}) {
  const changed = []
  if (!isObject(state) || !Number.isInteger(state.schemaVersion) || state.schemaVersion < 2) return { changed }
  if (!Array.isArray(state.scopes)) return { changed }
  const base = { ...(isObject(ctx) ? ctx : {}) }
  if (!isObject(base.tickets)) base.tickets = isObject(state.tickets) ? state.tickets : {}
  if (!isObject(base.chains)) base.chains = isObject(state.chains) ? state.chains : {}
  if (!Array.isArray(base.scopes)) base.scopes = state.scopes
  for (const scope of state.scopes) {
    const result = recomputeScopeItemReadinessOf(scope, base)
    // 早期版本 / F9-C R3：R-1 复算行必须带 `itemKey`（审计 `scope/updated`
    // 的定位字段；旧实现只回 `key` ⇒ `index.js#emitScopeItemStateEvents` 读出 `itemKey=null`）。
    // `key` 保留（scope 级调用的既有契约）；`itemKey` 为审计消费的单一字段名。
    for (const row of result.changed) changed.push({ scopeId: textOf(scope?.id), itemKey: row.key, ...row })
  }
  return { changed }
}


// F-18（2026-12-03）：`done` 加入显式写入白名单（顺序＝持久 5 值序去掉 running ⇒ 与 `SCOPE_ITEM_PERSISTED_STATES`
// 子序列一致）。口径：`done` = 人工确认完成（未物化/已物化均可写；不走 Q12 审核门，证据由既有审核兜底）；
// `running` 仍由票/链驱动 ⛔ 不手写。已知后果：① done 不 sticky（见 `scope-item-driver.js#isDrivableItemOf`），
// 后续票/链迁移仍可覆写回 running；② 手工 done 后该 item 不可再废弃（`scope/item-done-not-abandonable`，
// 见 `materializedAbandonGateOf`）。
export const SCOPE_ITEM_MANUAL_STATES = Object.freeze([
  SCOPE_ITEM_PERSISTED_STATE.PENDING,
  SCOPE_ITEM_PERSISTED_STATE.READY,
  SCOPE_ITEM_PERSISTED_STATE.DONE,
  SCOPE_ITEM_PERSISTED_STATE.ABANDONED,
])

/** 是否合法显式 state（四值 pending/ready/done/abandoned；原型键不误命中）。 */
export function isScopeItemManualState(value) {
  return SCOPE_ITEM_MANUAL_STATES.includes(textOf(value))
}

/**
 * 早期版本 / F9-C R3：item 是否**已物化**（绑定票/链）的单一判定。
 *
 * 用途：① 写侧 state 驱动/废弃门禁分支；② Q12 审核的 `materialized` 分流（未物化 vs 已物化历史项）。
 * ⛔ 只认账本绑定字段事实（`ticketId`/`chainId` 非空），⛔ 不吃调用方布尔/派生视图（防漏传 flag 误放）。
 * @param {object} item scope item（归一化或原始行）
 * @returns {boolean}
 */
export function isMaterializedScopeItemOf(item) {
  return isObject(item) && (textOf(item.ticketId) !== '' || textOf(item.chainId) !== '')
}

/**
 * 早期版本 / F9-B R2/R4：**显式 state 写入预检**（纯函数；工具层审核门前调用 + 事务内复核共用）。
 *
 * 安全边界（与 drop 同口径）：
 *  - scope 必须存在且未归档（⛔ 已归档不可改 state）；
 *  - 同值 ⇒ `noop`（工具层短路：零写入/零事件）；
 *  - 未物化项：白名单 `pending/ready/done/abandoned`（`done` = 人工确认完成，⛔ 不走 Q12 审核门）；
 *  - **已物化项**（ticketId/chainId 非空）：
 *      · `pending/ready` ⇒ 拒绝 `scope/item-state-driven`（state 由票/链驱动，B4）；
 *      · `done` ⇒ 允许（人工确认完成；绑定票/链**已 done** ⇒ 拒绝 `scope/item-already-done`——已由票/链驱动，
 *        ⛔ 不需手写；绑定目标缺失 ⇒ 不拦，fail-soft 交读侧派生展示）；
 *      · `abandoned` ⇒ 仍走 `materializedAbandonGateOf`——已物化的 `abandoned` 为 **B4 历史停票项收口唯一能力面**，
 *        仅 lead 显式 + `ctx` 证明「票/链全终态（stopped）+ 非 done」才允许；`done` 不可废弃（只能归档隐藏）；
 *        票/链缺失或仍活动 ⇒ 拒绝（⛔ 猜/造数据）；
 *  - 已知后果（F-18 放宽 `done` 后）：① `done` **不 sticky**——`scope-item-driver.js#isDrivableItemOf` 只排除
 *    `abandoned`/`excluded`，后续绑定票/链迁移回 running/done 时会覆写手工 `done`；② 手工 `done` 后该 item
 *    **不可再废弃**（`scope/item-done-not-abandonable`：done 只能归档隐藏；需求取消请用新的变更项记录）；
 *  - `excluded`（已软删）项：`abandoned` 幂等 no-op；`pending|ready` 拒绝（先 `scope_sync` 恢复）；
 *  - `abandoned` 且被其它项 deps 引用 ⇒ 拒绝 `scope/item-abandon-depended`（会永久阻断收口）。
 *
 * @param {object} scope 归一化 scope
 * @param {string} itemKey
 * @param {string} nextState pending|ready|done|abandoned
 * @param {{tickets?:object, chains?:object}} [ctx] 已物化废弃门禁所需的票/链事实（state.tickets/state.chains）
 * @returns {{ok:true, item:object, oldState:string|null, newState:string, changed:boolean, noop?:boolean,
 *   materializedAbandon?:object} | {ok:false, code:string, message:string, [k:string]:any}}
 */
export function planScopeItemStateWriteOf(scope, itemKey, nextState, ctx = {}) {
  const key = textOf(itemKey)
  if (!isObject(scope)) return { ok: false, code: 'scope/not-found', message: 'scope 不存在' }
  if (scope.archived === true) return { ok: false, code: 'scope/archived', message: `scope ${textOf(scope.id)} 已归档，⛔ 不可改 item state（归档为只读终态）` }
  const item = (Array.isArray(scope.items) ? scope.items : []).find((row) => isObject(row) && textOf(row.key) === key)
  if (item === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${textOf(scope.id)} 无 item ${key}` }
  const next = textOf(nextState)
  if (!isScopeItemManualState(next)) {
    return {
      ok: false,
      code: 'scope/invalid-item-state',
      message: `state="${next}" 不在显式写入白名单（仅 ${SCOPE_ITEM_MANUAL_STATES.join('/')}；running 由票/链驱动，⛔ 不手写）`,
      allowed: [...SCOPE_ITEM_MANUAL_STATES],
    }
  }
  const oldState = isScopeItemPersistedState(item.state) ? textOf(item.state) : null
  if (oldState === next) return { ok: true, item, oldState, newState: next, changed: false, noop: true }
  if (item.excluded === true) {
    if (next === SCOPE_ITEM_PERSISTED_STATE.ABANDONED) {
      return { ok: true, item, oldState, newState: SCOPE_ITEM_PERSISTED_STATE.ABANDONED, changed: false, noop: true, alreadyExcluded: true }
    }
    return {
      ok: false,
      code: 'scope/item-excluded',
      message: `item ${key} 已软删（excluded）⇒ ⛔ 不可显式改 state=${next}；先让源文档同 key 再现并 scope_sync 解除 excluded`,
    }
  }
  let materializedAbandon = null
  if (isMaterializedScopeItemOf(item)) {
    if (next !== SCOPE_ITEM_PERSISTED_STATE.ABANDONED && next !== SCOPE_ITEM_PERSISTED_STATE.DONE) {
      return {
        ok: false,
        code: 'scope/item-state-driven',
        message: `item ${key} 已物化（ticketId=${textOf(item.ticketId) || '-'} chainId=${textOf(item.chainId) || '-'}）⇒ state 由票/链驱动（B4 接线），⛔ scope_update 不手写`,
        ticketId: textOf(item.ticketId) || null,
        chainId: textOf(item.chainId) || null,
      }
    }
    // F-18：已物化项写 done = 人工确认完成；但绑定目标**已 done** ⇒ 已由票/链驱动，⛔ 不需手写（结构化拒绝）。
    // 票/链**缺失** ⇒ 不拦（沿用 fail-soft：由读侧派生展示，⛔ 猜/造数据）。
    if (next === SCOPE_ITEM_PERSISTED_STATE.DONE) {
      const tickets = isObject(ctx) && isObject(ctx.tickets) ? ctx.tickets : {}
      const chains = isObject(ctx) && isObject(ctx.chains) ? ctx.chains : {}
      const ticketId = textOf(item.ticketId)
      if (ticketId !== '') {
        const ticket = isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
        if (ticket !== undefined && fromTicketStatus(ticket.status) === SCOPE_ITEM_PERSISTED_STATE.DONE) {
          return {
            ok: false,
            code: 'scope/item-already-done',
            message: `item ${key} 绑定的票 ${ticketId} 已 done ⇒ 由票/链驱动，⛔ 不需手写`,
            ticketId,
            ticketStatus: SCOPE_ITEM_PERSISTED_STATE.DONE,
          }
        }
      }
      const chainId = textOf(item.chainId)
      if (chainId !== '') {
        const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
        if (chain !== undefined && fromChainStatus(chain) === SCOPE_ITEM_PERSISTED_STATE.DONE) {
          return {
            ok: false,
            code: 'scope/item-already-done',
            message: `item ${key} 绑定的链 ${chainId} 已 done ⇒ 由票/链驱动，⛔ 不需手写`,
            chainId,
            chainStatus: SCOPE_ITEM_PERSISTED_STATE.DONE,
          }
        }
      }
    }
    if (next === SCOPE_ITEM_PERSISTED_STATE.ABANDONED) {
      const gate = materializedAbandonGateOf(item, isObject(ctx) ? ctx : {})
      if (gate.ok !== true) return gate
      materializedAbandon = gate.reading
    }
  }
  if (next === SCOPE_ITEM_PERSISTED_STATE.ABANDONED) {
    const dependents = dependentsOf(scope, key)
    if (dependents.length > 0) {
      return {
        ok: false,
        code: 'scope/item-abandon-depended',
        message: `item ${key} 被其它项依赖（dependents=${dependents.map((row) => row.key).join(',')}）⇒ ⛔ 不可废弃（先处理依赖/改 deps）`,
        dependents,
      }
    }
  }
  return { ok: true, item, oldState, newState: next, changed: true, ...(materializedAbandon === null ? {} : { materializedAbandon }) }
}

/**
 * 早期版本 / F9-B R4：**已物化项显式废弃门禁**（纯函数；历史「已停票项」唯一安全路径）。
 *
 * 允许条件（全部满足）：
 *  - item 当前持久 state ≠ `done`（设计卡 §2：done 不可废弃，只能归档隐藏）；
 *  - 每个绑定目标都**存在**且**逻辑终态**：票 `stopped`/`abandoned`（可恢复停止/已废弃；已完成 done 属完成事实，
 * 不允许当废弃）、链 `stopped`/`abandoned`；缺失 ⇒ 拒绝（⛔ 猜/造数据）。
 *  - **链绑定项**：除 `chain.status` 外，必须逐票核 `chain.ticketIds` 全部终态（done/stopped/abandoned）；
 *    ticketIds 缺失/票缺失/任一环票非终态 ⇒ fail-closed 拒绝（⛔ 只信 chain.status）。
 * 失败原因结构化返回（工具层零写入、审核门不会被调用）。
 * @param {object} item 归一化 item
 * @param {{tickets?:object, chains?:object}} ctx
 */
function materializedAbandonGateOf(item, ctx) {
  if (textOf(item.state) === SCOPE_ITEM_PERSISTED_STATE.DONE) {
    return {
      ok: false,
      code: 'scope/item-done-not-abandonable',
      message: `item ${textOf(item.key)} 已完成（state=done）⇒ ⛔ 不可废弃（done 只能归档隐藏；需求取消请用新的变更项记录）`,
    }
  }
  const terminal = []
  const tickets = isObject(ctx.tickets) ? ctx.tickets : {}
  const chains = isObject(ctx.chains) ? ctx.chains : {}
  const ticketId = textOf(item.ticketId)
  if (ticketId !== '') {
    const ticket = isObject(tickets[ticketId]) ? tickets[ticketId] : undefined
    if (ticket === undefined) {
      return {
        ok: false,
        code: 'scope/item-ticket-missing',
        message: `item ${textOf(item.key)} 绑定的票 ${ticketId} 不在账本 ⇒ ⛔ 无法证明「票全终态」（fail-closed，⛔ 猜/造数据）`,
        ticketId,
      }
    }
    const ticketStatus = fromTicketStatus(ticket.status)
    if (ticketStatus === 'done') {
      return {
        ok: false,
        code: 'scope/item-done-not-abandonable',
        message: `item ${textOf(item.key)} 绑定的票 ${ticketId} 已 done（完成事实）⇒ ⛔ 不可废弃（done 只能归档隐藏）`,
        ticketId,
        ticketStatus,
      }
    }
    // 早期版本 / F9-C R1：`abandoned` 亦为终态（需求取消已定）⇒ 不再阻挡物品软收口。
    // R2：`paused`（含迁移后/旧 stopped，无在飞 worker）也允许软收口；running/queued/needs_you 仍拒绝。
    if (!['paused', 'abandoned'].includes(ticketStatus)) {
      return {
        ok: false,
        code: 'scope/item-not-terminal',
        message: `item ${textOf(item.key)} 绑定的票 ${ticketId} 状态=${ticketStatus}（非终态）⇒ ⛔ 不可废弃；仅「票已 stopped/abandoned」的历史项可软收口（先 stop/retry 落定）`,
        ticketId,
        ticketStatus,
      }
    }
    terminal.push({ kind: 'ticket', id: ticketId, status: ticketStatus })
  }
  const chainId = textOf(item.chainId)
  if (chainId !== '') {
    const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
    if (chain === undefined) {
      return {
        ok: false,
        code: 'scope/item-chain-missing',
        message: `item ${textOf(item.key)} 绑定的链 ${chainId} 不在账本 ⇒ ⛔ 无法证明「链终态」（fail-closed，⛔ 猜/造数据）`,
        chainId,
      }
    }
    const chainStatus = fromChainStatus(chain)
    if (chainStatus === 'done') {
      return {
        ok: false,
        code: 'scope/item-done-not-abandonable',
        message: `item ${textOf(item.key)} 绑定的链 ${chainId} 已 done（完成事实）⇒ ⛔ 不可废弃（done 只能归档隐藏）`,
        chainId,
        chainStatus,
      }
    }
    // R2：链 paused（含迁移后/旧 stopped）同样可软收口（下方仍逐票核环票；paused 环票视为已落定）。
    if (!['paused', 'abandoned'].includes(chainStatus)) {
      return {
        ok: false,
        code: 'scope/item-not-terminal',
        message: `item ${textOf(item.key)} 绑定的链 ${chainId} 状态=${chainStatus}（非终态）⇒ ⛔ 不可废弃；仅「链已 stopped/abandoned」的历史项可软收口`,
        chainId,
        chainStatus,
      }
    }
    // 早期版本 / F9-C R3：**⛔ 只信 chain.status**——`chain.stopChain` 可留
    // running 环票（历史/外部改动）⇒ 链 stopped 但环票仍在飞时不得软收口。逐票核 `chain.ticketIds`：
    // 缺失/空 ⇒ fail-closed（无法证明全终态）；票缺失 ⇒ fail-closed；任一环票非终态（queued/running/
    // paused/needs_you，含旧失败族归一为 needs_you）⇒ 拒绝。终态口径 = done/stopped/abandoned（票终态词表）。
    const ringTicketIds = Array.isArray(chain.ticketIds) ? uniqueStrings(chain.ticketIds.map((value) => textOf(value))) : []
    if (ringTicketIds.length === 0) {
      return {
        ok: false,
        code: 'scope/item-chain-tickets-missing',
        message: `item ${textOf(item.key)} 绑定的链 ${chainId} 无 \`chain.ticketIds\` 证据 ⇒ ⛔ 无法证明「环票全终态」（fail-closed；⛔ 只信 chain.status）`,
        chainId,
        chainStatus,
      }
    }
    const ringTerminal = []
    const activeRingTickets = []
    for (const ringTicketId of ringTicketIds) {
      const ringTicket = isObject(tickets[ringTicketId]) ? tickets[ringTicketId] : undefined
      if (ringTicket === undefined) {
        return {
          ok: false,
          code: 'scope/item-chain-ticket-missing',
          message: `item ${textOf(item.key)} 绑定的链 ${chainId} 的环票 ${ringTicketId} 不在账本 ⇒ ⛔ 无法证明「环票全终态」（fail-closed，⛔ 猜/造数据）`,
          chainId,
          chainStatus,
          ticketId: ringTicketId,
        }
      }
      const ringStatus = fromTicketStatus(ringTicket.status)
      // R2：paused（含迁移后/旧 stopped）无在飞 worker ⇒ 视为已落定，不算活跃环票。
      if (ringStatus === 'queued' || ringStatus === 'running' || ringStatus === 'needs_you') {
        activeRingTickets.push({ id: ringTicketId, status: ringStatus })
        continue
      }
      ringTerminal.push({ kind: 'ticket', id: ringTicketId, status: ringStatus })
    }
    if (activeRingTickets.length > 0) {
      return {
        ok: false,
        code: 'scope/item-chain-ticket-active',
        message: `item ${textOf(item.key)} 绑定的链 ${chainId} 仍有非终态环票（${activeRingTickets.map((row) => `${row.id}=${row.status}`).join('、')}）⇒ ⛔ 不可废弃；先逐票 stop/retry 落定（⛔ 只信 chain.status）`,
        chainId,
        chainStatus,
        activeTickets: activeRingTickets,
      }
    }
    // 审核证据：链 + 各环票终态（Q12 可按 terminal 列逐条核；⛔ 只给链自身状态）。
    terminal.push({ kind: 'chain', id: chainId, status: chainStatus }, ...ringTerminal)
  }
  return {
    ok: true,
    reading: {
      terminal,
      note: '已物化历史项软收口：保留票/链/账本与事件（⛔ 物理删除）；abandoned=需求取消/放弃，非失败/完成',
    },
  }
}

/**
 * 早期版本 / F9-B R2：在事务内应用显式 state 写入（预检复用 `planScopeItemStateWriteOf`）。
 * @param {object} scope 归一化 live scope
 * @param {string} itemKey
 * @param {string} nextState
 * @param {{by?:string, at?:string}} [options]
 * @returns {ReturnType<typeof planScopeItemStateWriteOf>}
 */
export function applyScopeItemStateWriteOf(scope, itemKey, nextState, options = {}) {
  const plan = planScopeItemStateWriteOf(scope, itemKey, nextState, isObject(options?.ctx) ? options.ctx : {})
  if (plan.ok !== true || plan.changed !== true) return plan
  const at = textOf(options?.at) || isoOf(Date.now())
  plan.item.state = plan.newState
  plan.item.updatedAt = at
  scope.updatedAt = at
  return plan
}

/**
 * 早期版本 / F9-C R1：**显式废弃恢复预检**（纯函数；`superagent_scope_abandon({action:'restore'})` 用）。
 *
 * 口径（⛔ 物理删除；保留 item/证据/事件）：
 *  - scope 必须存在且未归档；item 必须存在；`excluded`（软删）⇒ 拒绝（恢复走源文档同 key 再现 + `scope_sync`）；
 *  - 非 `abandoned` ⇒ 幂等 no-op（`changed:false`，零写入）；
 *  - 恢复目标：**未物化** ⇒ 与写侧同一判定 `deriveScopeItemPersistedStateOf`（deps/gate 满足 ⇒ ready，否则 pending）；
 *    **已物化** ⇒ `running`（工作已开始未完成；完成/终态事实仍由票/链/读侧派生）。
 *  - 幂等：同值 no-op；⛔ 不改票/链状态；⛔ 不绕过 Q12（恢复是反向动作，⛔ 无需审核门）。
 * @param {object} scope
 * @param {string} itemKey
 * @param {{tickets?:object, chains?:object, scopes?:object[], sourceMap?:Map, sourceAvailable?:boolean, occupancy?:object}} [ctx]
 */
export function planScopeItemRestoreOf(scope, itemKey, ctx = {}) {
  const key = textOf(itemKey)
  if (!isObject(scope)) return { ok: false, code: 'scope/not-found', message: 'scope 不存在' }
  if (scope.archived === true) return { ok: false, code: 'scope/archived', message: `scope ${textOf(scope.id)} 已归档，⛔ 不可改 item state（归档为只读终态）` }
  const item = (Array.isArray(scope.items) ? scope.items : []).find((row) => isObject(row) && textOf(row.key) === key)
  if (item === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${textOf(scope.id)} 无 item ${key}` }
  if (item.excluded === true) {
    return {
      ok: false,
      code: 'scope/item-excluded',
      message: `item ${key} 已软删（excluded）⇒ ⛔ 不走废弃恢复；源文档同 key 再现后 scope_sync 解除（scope/item-restored）`,
    }
  }
  const oldState = isScopeItemPersistedState(item.state) ? textOf(item.state) : null
  if (oldState !== SCOPE_ITEM_PERSISTED_STATE.ABANDONED) {
    return { ok: true, item, oldState, newState: oldState, changed: false, noop: true, notAbandoned: true }
  }
  const materialized = isMaterializedScopeItemOf(item)
  const effectiveCtx = isObject(ctx) ? { ...ctx } : {}
  if (!(effectiveCtx.sourceMap instanceof Map) && isObject(effectiveCtx.parsed)) {
    effectiveCtx.sourceMap = sourceMapOf(effectiveCtx.parsed)
    if (effectiveCtx.sourceAvailable === undefined) effectiveCtx.sourceAvailable = true
  }
  const reading = materialized
    ? { state: SCOPE_ITEM_PERSISTED_STATE.RUNNING, reasons: [] }
    : readScopeItemPersistedStateOf(scope, item, effectiveCtx)
  return { ok: true, item, oldState, newState: reading.state, changed: true, materialized, reasons: reading.reasons }
}

/**
 * 早期版本 / F9-C R1：在事务内应用废弃恢复（预检复用 `planScopeItemRestoreOf`）。
 * @param {object} scope
 * @param {string} itemKey
 * @param {{ctx?:object, at?:string}} [options]
 * @returns {ReturnType<typeof planScopeItemRestoreOf>}
 */
export function applyScopeItemRestoreOf(scope, itemKey, options = {}) {
  const plan = planScopeItemRestoreOf(scope, itemKey, isObject(options?.ctx) ? options.ctx : {})
  if (plan.ok !== true || plan.changed !== true) return plan
  const at = textOf(options?.at) || isoOf(Date.now())
  plan.item.state = plan.newState
  plan.item.updatedAt = at
  scope.updatedAt = at
  return plan
}

/**
 * 状态原因 code（结构化；面板/事件/report 同源）。
 * R5（T-20261205-657）：派生映射表 `scope-status-map.js` 的行 reason 是同值字面量（表不能 import 本模块，
 * 否则 `scopes → scope-status-map → scopes` 成环）；两侧一致性由 `m211-statemachine-scope-map.test.mjs` 逐值断言。
 */
export const SCOPE_REASONS = Object.freeze({
  DEPS_NOT_DONE: 'deps-not-done',
  GATE_NOT_DONE: 'gate-not-done',
  RESOURCE_BUSY: 'resource-busy',
  PAUSED: 'paused',
  SILENT: 'silent',
  NO_SLOT: 'no-slot',
  EVIDENCE_MISSING: 'evidence-missing',
  SOURCE_DONE: 'source-done',
  SOURCE_NEEDS_YOU: 'source-needs-you',
  SOURCE_NEEDS_REVIEW: 'needs-review',
  SOURCE_UNAVAILABLE: 'source-unavailable',
  SOURCE_DRIFTED: 'source-drifted',
  TICKET_NEEDS_YOU: 'ticket-needs-you',
  TICKET_FAILED: 'ticket-failed',
  // R5（T-20261205-657）：`ticket-stopped` 已**不再生产**（R2 stop/pause 合并：旧 stopped 读归一 paused ⇒
  // blocked(paused)）。保留为历史字面量（旧归档快照/事件只读渲染兼容），⛔ 新增派生不得再用。
  TICKET_STOPPED: 'ticket-stopped',
  TICKET_MISSING: 'ticket-missing',
  // 早期版本b / 0.6.41 环1 R1：①b 链绑定投影的结构化原因
  // （链缺失/链 needs_you/安装门待批；普通 paused 复用上面的 `PAUSED`）。
  CHAIN_MISSING: 'chain-missing',
  // R5：`chain-stopped` 同 `ticket-stopped` —— 历史字面量，生产不再产出（旧 stopped 链读归一 paused）。
  CHAIN_STOPPED: 'chain-stopped',
  CHAIN_NEEDS_YOU: 'chain-needs-you',
  INSTALL_APPROVAL_REQUIRED: 'install-approval-required',
  SCOPE_INACTIVE: 'scope-inactive',
  SOURCE_REMOVED: 'source-removed',
  SOURCE_CHANGED: 'source-changed',
  // 早期环 V：软删（excluded）派生 reason —— 非阻断（对齐 deferred(no-slot)：
  // 不勾销/可归档/可回捞/不可 release）；源文档同 key 再现 ⇒ 解除。
  EXCLUDED: 'excluded',
  // 早期版本 / F9-B R3：持久 `item.state='abandoned'`（显式废弃=
  // 需求取消/放弃，非失败/完成）的只读派生 reason —— 非阻断收口（对齐 deferred(no-slot)/excluded）。
  // ⚠️ `excluded` 软删优先识别：同一 item 同时有 excluded 时展示 reason 仍为 excluded（dual-read 口径）。
  ABANDONED: 'abandoned',
  // 早期环 V：`bindChain(ringIndex)` 精确投影时环下标越界（state 被外部改动等）⇒
  // fail-soft 派生 blocked（写路径已硬拒绝；此处只保证不猜 done）。
  CHAIN_RING_MISSING: 'chain-ring-missing',
})

/**
 * 早期版本 Chain A · A4/7：长期 no-slot 判据（ms）。
 * 口径 = 收口门 closure 落账 `checkedAt` 距今 ≥ 24h，且该 closure `itemsLeft` 中该 item 带 `no-slot` 原因
 * ⇒ 视为「长期 no-slot」⇒ 纯派生降级 `deferred(no-slot)`（不落 item status；slotFree 恢复即回 ready）。
 * ⛔ 不新增 settings.json 键（模块常量，测试用固定 nowMs/closure.checkedAt 覆盖）。
 */
export const SCOPE_NO_SLOT_DEFER_MS = 24 * 60 * 60 * 1000

/** 审计事件 kind。 */
export const SCOPE_EVENTS = Object.freeze({
  CREATED: 'scope/created',
  SYNCED: 'scope/synced',
  UPDATED: 'scope/updated',
  RELEASED: 'scope/released',
  // 早期环 V：scope 项增删通道 + 30 天真删事件
  // （复用 `scope/*` 命名既有风格；⛔ 不自造新命名空间）。
  ITEM_ADDED: 'scope/item-added',
  ITEM_DROPPED: 'scope/item-dropped',
  ITEM_RESTORED: 'scope/item-restored',
  ITEM_PURGED: 'scope/item-purged',
  // 早期版本 / F9-C R1：
  // 显式废弃（需求取消/放弃）审计事件（scope_update state=abandoned / superagent_scope_abandon 共用）。
  ITEM_ABANDONED: 'scope/item-abandoned',
  // C2 / 2026-12-01（scope 三件套）：acceptance 冻结/拒绝审计（action=frozen|rejected；
  // 总管 C2 裁定 R-1：冻结与「冻结后改被拒」各落一行，⛔ 不改账本）。
  ACCEPTANCE_FROZEN: 'scope/acceptance-frozen',
})

/**
 * 早期环 V：
 * 软删（`excluded`）项的**保留期默认天数**。口径与产物保留单源对齐
 * （`artifact-retention.js#ARTIFACT_RETENTION_DEFAULT_DAYS` = 30）；运行期由里程碑管道把
 * `settings.artifactRetentionDays` 解析后的天数传入，⛔ 不新增 settings 键。
 */
export const SCOPE_ITEM_PURGE_RETENTION_DAYS = 30

/** 放行 route（md 无 route 列 ⇒ 默认 executor；items[] 显式输入可带 route）。 */
const SCOPE_ROUTES = Object.freeze(['executor', 'manager'])
const SCOPE_DEFAULT_ROUTE = 'executor'

/** 上限（防失控）。 */
export const SCOPE_LIMITS = Object.freeze({
  items: 500,
  title: 200,
  note: 4000,
  reason: 200,
  deps: 50,
  evidence: 50,
  path: 800,
  gateEvidence: 30,
  key: 80,
  gate: 120,
  // 早期环 V：item 级 contextRefs 条数上限（与 T 环 context-refs 同一上限口径）。
  contextRefs: 40,
  // N-4 R2：scope 单一负责会话 id 长度上限（session id 形如 `session-<uuid>`≈44 字符；120 留余量）。
  leadSessionId: 120,
  // C2 / 2026-12-01（scope 三件套）：summary / acceptance / ctx 上限（⛔ 不新增 settings 键）。
  summary: 600,
  acceptanceItems: 20,
  acceptanceText: 300,
  deliveryFormat: 1000,
  // scope 级 ctx 指针指向的已存在文件字节上限（A 档汇总；防读入失控）。
  ctxBytes: 16 * 1024 * 1024,
  // T-20261206-684：跨 scope 依赖条数上限（scope.dependsOn；纯账本可选字段，⛔ 不新增 settings 键）。
  dependsOn: 20,
})

const ITEM_KEY_RE = /^[A-Za-z][A-Za-z0-9._-]{0,79}$/
/**
 * T-20261206-684：scope 依赖目标 id 形状（与现存 `S-<10 hex>` 兼容；⛔ 不写死 10 位，
 * 避免未来 id 形态变化误杀；长度上限由 SCOPE_LIMITS.dependsOn 之外的单条 65 字符夹住）。
 */
const SCOPE_DEP_ID_RE = /^S-[A-Za-z0-9._-]{1,64}$/
/** 早期版本 A7/7：item 改绑历史上限（只增不删；超出丢最旧，防长期膨胀）。 */
const BINDINGS_HISTORY_MAX = 20
const GATE_TOKEN_RE = new RegExp(`^${SCOPE_GATE_DEP_PREFIX}`, 'i')
const RESOURCE_TOKEN_RE = new RegExp(`^${SCOPE_RESOURCE_DEP_PREFIX}`, 'i')
const SOURCE_MAX_BYTES = 2 * 1024 * 1024
const DEFER_MARK_RE = /deferred\(reason:([a-z0-9-]+)(?::([^)]*))?\)|undeferred\(reason:([a-z0-9-]+)\)/gi

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isoOf = (ms) => {
  try {
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : ''
  } catch {
    return ''
  }
}
const sha256Hex = (text) => createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
const clipText = (value, max) => {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) : text
}

// ---------------------------------------------------------------------------
// 形状归一（旧 state 无 scopes / 脏行 ⇒ fail-soft，永不抛）
// ---------------------------------------------------------------------------

/**
 * 早期版本 R6：归档 scope 的**归档时快照**归一化（只读展示口径）。
 * 背景：归档 scope 的 item 绑定链可能被账本归档移除 ⇒ 投影失效后重新派生会把 6/6 done 退化成 1/6。
 * 修法：archive 时冻结 progress/closureReady/items 快照；列表/面板显示快照而非重新派生。
 * 归一化白名单（防脏数据；上限 500 项）：archivedProgress/archivedCounts/archivedClosureReady/archivedItems。
 */
const ARCHIVED_ITEMS_MAX = 500
function normalizeArchivedProgress(raw, done, total) {
  const source = isObject(raw) ? raw : {}
  const d = Number.isInteger(source.done) && source.done >= 0 ? source.done : done
  const t = Number.isInteger(source.total) && source.total >= 0 ? source.total : total
  if (!Number.isInteger(d) || !Number.isInteger(t)) return null
  const ratio = t === 0 ? 0 : Math.min(1, d / t)
  return {
    total: t,
    done: d,
    ratio: Number.isFinite(source.ratio) ? source.ratio : ratio,
    text: textOf(source.text) || `${d}/${t}`,
  }
}
function normalizeArchivedCounts(raw) {
  if (!isObject(raw)) return null
  const out = {}
  for (const key of ['total', 'planned', 'blocked', 'ready', 'running', 'done', 'failed', 'deferred', 'needsUser', 'sourceDone', 'materialized', 'excluded', 'abandoned']) {
    if (Number.isInteger(raw[key]) && raw[key] >= 0) out[key] = raw[key]
  }
  return Number.isInteger(out.total) ? out : null
}
function normalizeArchivedItems(raw) {
  const list = []
  for (const row of Array.isArray(raw) ? raw : []) {
    if (!isObject(row)) continue
    const key = textOf(row.key)
    if (key === '') continue
    list.push({
      key,
      title: clipText(textOf(row.title) || key, SCOPE_LIMITS.title),
      state: textOf(row.state) || 'done',
      reason: textOf(row.reason) || null,
      reasons: uniqueStrings(row.reasons),
      ticketId: textOf(row.ticketId) || null,
      chainId: textOf(row.chainId) || null,
      // 早期环 V：归档冻结快照保留 excluded 标记（回捞可见；不阻断收口）。
      ...(row.excluded === true ? { excluded: true } : {}),
      ...(row.excluded === true && textOf(row.droppedReason) !== '' ? { droppedReason: clipText(textOf(row.droppedReason), SCOPE_LIMITS.reason) } : {}),
      // T-4（KI-01）：归档冻结快照保留显式废弃（abandoned）只读标记（回捞可见；不阻断收口）。
      ...(row.abandoned === true ? { abandoned: true } : {}),
    })
    if (list.length >= ARCHIVED_ITEMS_MAX) break
  }
  return list
}

/**
 * 早期版本 R6：从派生视图生成归档时冻结快照（archive 工具写路径调用；纯函数）。
 * @param {{items:object[], counts:object, progress:object, closureReady:boolean}} view deriveScopeView 结果
 */
export function buildArchivedSnapshotOf(view) {
  const items = Array.isArray(view?.items) ? view.items : []
  const counts = isObject(view?.counts) ? view.counts : { total: items.length, done: items.filter(item => item?.state === 'done').length }
  const progress = isObject(view?.progress)
    ? view.progress
    : { total: counts.total, done: counts.done, ratio: counts.total === 0 ? 0 : counts.done / counts.total, text: `${counts.done}/${counts.total}` }
  // 早期环 V：冻结快照含 **excluded 计数**（软删项不勾销/不阻断收口；归档后可回捞）。
  const excludedCount = items.filter(item => item?.excluded === true).length
  // T-4（KI-01）：冻结快照含 **abandoned 计数**（显式废弃项不勾销/不阻断收口；excluded 优先，同
  // deriveScopeView#abandonedItems 口径 ⇒ 计数与回放后的 abandonedCount 同源）。
  const abandonedCount = items.filter(item => item?.abandoned === true && item?.excluded !== true).length
  return {
    archivedProgress: {
      total: progress.total,
      done: progress.done,
      ratio: progress.ratio,
      text: progress.text,
    },
    archivedCounts: {
      ...counts,
      ...(excludedCount > 0 ? { excluded: excludedCount } : {}),
      ...(abandonedCount > 0 ? { abandoned: abandonedCount } : {}),
    },
    archivedClosureReady: view?.closureReady === true,
    archivedItems: items.slice(0, ARCHIVED_ITEMS_MAX).map(item => ({
      key: textOf(item.key),
      title: clipText(textOf(item.title) || textOf(item.key), SCOPE_LIMITS.title),
      state: textOf(item.state) || 'done',
      reason: textOf(item.reason) || null,
      reasons: uniqueStrings(item.reasons),
      ticketId: textOf(item.ticketId) || null,
      chainId: textOf(item.chainId) || null,
      ...(item?.excluded === true ? { excluded: true } : {}),
      ...(item?.excluded === true && textOf(item.droppedReason) !== '' ? { droppedReason: clipText(textOf(item.droppedReason), SCOPE_LIMITS.reason) } : {}),
      // T-4（KI-01）：冻结快照保留显式废弃（abandoned）只读标记（excluded 优先时也保留双表示标记）。
      ...(item?.abandoned === true ? { abandoned: true } : {}),
    })),
  }
}

/**
 * 早期版本 R6：取归档 scope 的冻结快照（仅在 archived===true 且快照合法时返回；
 * 旧归档行无快照 ⇒ null（保持旧派生行为，报告声明兼容面））。
 */
export function archivedSnapshotOf(scope) {
  if (isObject(scope) !== true || scope.archived !== true) return null
  const items = normalizeArchivedItems(scope.archivedItems)
  const counts = normalizeArchivedCounts(scope.archivedCounts)
  const progress = normalizeArchivedProgress(scope.archivedProgress, counts?.done, counts?.total ?? items.length)
  if (progress === null || counts === null) return null
  const map = new Map(items.map(item => [item.key, item]))
  return {
    progress,
    counts,
    closureReady: scope.archivedClosureReady === true || (counts.total > 0 && counts.done >= counts.total),
    items,
    itemOf: (key) => map.get(textOf(key)),
  }
}

/** 归一化 gate 行（lead 显式断言：done + evidence ⇒ 满足 gate:<name> 依赖）。 */function normalizeGateRow(raw) {
  const source = isObject(raw) ? raw : (typeof raw === 'string' ? { name: raw } : {})
  const name = clipText(textOf(source.name), SCOPE_LIMITS.gate)
  if (name === '') return null
  return {
    name,
    ...(textOf(source.sourceText) !== '' ? { sourceText: textOf(source.sourceText) } : {}),
    ...(textOf(source.declaredBy) !== '' ? { declaredBy: textOf(source.declaredBy) } : {}),
    ...(textOf(source.declaredAt) !== '' ? { declaredAt: textOf(source.declaredAt) } : {}),
    ...(textOf(source.doneAt) !== '' ? { doneAt: textOf(source.doneAt) } : {}),
    ...(textOf(source.by) !== '' ? { by: textOf(source.by) } : {}),
    evidence: uniqueStrings(source.evidence),
    ...(textOf(source.note) !== '' ? { note: clipText(textOf(source.note), SCOPE_LIMITS.note) } : {}),
  }
}

/**
 * 早期版本 A7/7：归一化单条改绑历史 `{from,to,at,by,kind?,reason?}`。
 * 非法（无 to）⇒ null；只保留白名单字段（⛔ 不保留任意脏字段）。
 */
function normalizeBindingHistoryEntryOf(raw) {
  if (!isObject(raw)) return null
  const to = clipText(textOf(raw.to), 80)
  if (to === '') return null
  return {
    from: clipText(textOf(raw.from), 80),
    to,
    at: textOf(raw.at) || '',
    by: textOf(raw.by) || '',
    ...(textOf(raw.kind) !== '' ? { kind: textOf(raw.kind) } : {}),
    ...(textOf(raw.reason) !== '' ? { reason: clipText(textOf(raw.reason), SCOPE_LIMITS.note) } : {}),
  }
}

/** 早期版本 A7/7 [D16]：归一化 bindingsHistory（上限 20，保留最近）。 */
function normalizeBindingsHistoryOf(raw) {
  const list = []
  for (const row of Array.isArray(raw) ? raw : []) {
    const entry = normalizeBindingHistoryEntryOf(row)
    if (entry !== null) list.push(entry)
  }
  return list.slice(-BINDINGS_HISTORY_MAX)
}

// ---------------------------------------------------------------------------
// C2 / 2026-12-01（scope 三件套）：summary / acceptance / deliverable / ctx 归一 + acceptance 冻结
//
// 口径（总管裁定 `_tmp/scope3/c2-rulings.md` R-1/R-2/R-6/R-8）：
//  - 全部**可选只增**（旧 v2 账本/归档 scope 缺字段 ⇒ 零行为变化）；
//  - `normalizeScope` 显式白名单归一（长度/形状/属性顺序稳定 = sync 幂等 0 diff 前提；
//    非法/空 ⇒ 显式 delete，⛔ 保留脏值）；
//  - acceptance 仅秘书写盘（scope_create/scope_update）；首次物化时冻结（写 frozenAt/frozenBy），
//    冻结后改 ⇒ 结构化拒绝 + 审计；
//  - deliverable / ctx 是指针对象 {path, sha256?, bytes?}；ctx 写入前必须已存在且 sha/bytes 实算一致
//    （校验在工具层 `scopeCtxArgOf`，本模块只做形状白名单归一）。
// ---------------------------------------------------------------------------

/** acceptance 内容字段（白名单 + 稳定顺序；frozenAt/frozenBy 由冻结写路径单源写入）。 */
export const SCOPE_ACCEPTANCE_FIELDS = Object.freeze(['deliverableTypes', 'evidenceTypes', 'reviewChecklist', 'verification', 'deliveryFormat'])
const SCOPE_ACCEPTANCE_ARRAY_FIELDS = Object.freeze(['deliverableTypes', 'evidenceTypes', 'reviewChecklist', 'verification'])
const SHA256_HEX_RE = /^[0-9a-f]{64}$/

/** 归一 acceptance 清单数组（去空/去重/裁剪/上限；⛔ 不改语义、不保留脏值）。 */
function normalizeAcceptanceListOf(raw) {
  const out = []
  for (const row of Array.isArray(raw) ? raw : []) {
    const text = clipText(textOf(row), SCOPE_LIMITS.acceptanceText)
    if (text === '' || out.includes(text)) continue
    out.push(text)
    if (out.length >= SCOPE_LIMITS.acceptanceItems) break
  }
  return out
}

/**
 * 归一**已存盘** acceptance（读侧 fail-soft：非法/空 ⇒ null；白名单 + 稳定属性顺序）。
 * frozenAt/frozenBy 只在合法时保留（冻结标记只读；⛔ 不猜语义）。
 * @returns {object|null}
 */
export function normalizeAcceptanceOf(raw) {
  if (!isObject(raw)) return null
  const out = {}
  for (const field of SCOPE_ACCEPTANCE_ARRAY_FIELDS) {
    const list = normalizeAcceptanceListOf(raw[field])
    if (list.length > 0) out[field] = list
  }
  const deliveryFormat = clipText(textOf(raw.deliveryFormat), SCOPE_LIMITS.deliveryFormat)
  if (deliveryFormat !== '') out.deliveryFormat = deliveryFormat
  const frozenAt = textOf(raw.frozenAt)
  if (frozenAt !== '' && Number.isFinite(Date.parse(frozenAt))) out.frozenAt = frozenAt
  const frozenBy = clipText(textOf(raw.frozenBy), SCOPE_LIMITS.leadSessionId)
  if (frozenBy !== '') out.frozenBy = frozenBy
  return Object.keys(out).length > 0 ? out : null
}

/** acceptance 内容键（忽略 frozenAt/frozenBy；用于冻结后变更判定与幂等比较）。 */
export function acceptanceContentKeyOf(raw) {
  const acceptance = normalizeAcceptanceOf(raw)
  if (acceptance === null) return ''
  const content = {}
  for (const field of SCOPE_ACCEPTANCE_FIELDS) {
    if (acceptance[field] !== undefined) content[field] = acceptance[field]
  }
  return JSON.stringify(content)
}

/**
 * 校验**写入参数** acceptance（严格：未知字段/类型/超限 ⇒ 结构化拒绝；⛔ 静默丢弃）。
 * @returns {{ok:true, acceptance:object} | {ok:false, code:string, message:string}}
 */
export function buildAcceptanceInputOf(raw) {
  if (!isObject(raw)) {
    return { ok: false, code: 'scope/acceptance-invalid', message: 'acceptance 必须是对象 {deliverableTypes?, evidenceTypes?, reviewChecklist?, verification?, deliveryFormat?}' }
  }
  const allowed = new Set(SCOPE_ACCEPTANCE_FIELDS)
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      return { ok: false, code: 'scope/acceptance-invalid', message: `acceptance 未知字段 ${key}（允许 ${SCOPE_ACCEPTANCE_FIELDS.join('/')}；frozenAt/frozenBy 由冻结写路径单源写入，⛔ 不接受输入）` }
    }
  }
  const content = {}
  for (const field of SCOPE_ACCEPTANCE_ARRAY_FIELDS) {
    if (raw[field] === undefined) continue
    if (!Array.isArray(raw[field])) return { ok: false, code: 'scope/acceptance-invalid', message: `acceptance.${field} 必须是字符串数组` }
    if (raw[field].length > SCOPE_LIMITS.acceptanceItems) return { ok: false, code: 'scope/acceptance-item-too-many', message: `acceptance.${field} 条数上限 ${SCOPE_LIMITS.acceptanceItems}` }
    const list = []
    for (const value of raw[field]) {
      if (typeof value !== 'string' || value.trim() === '') return { ok: false, code: 'scope/acceptance-invalid', message: `acceptance.${field} 只能是非空字符串（收到 ${JSON.stringify(value)}）` }
      const text = value.trim()
      if (text.length > SCOPE_LIMITS.acceptanceText) return { ok: false, code: 'scope/acceptance-text-too-long', message: `acceptance.${field} 单条上限 ${SCOPE_LIMITS.acceptanceText} 字符` }
      if (!list.includes(text)) list.push(text)
    }
    if (list.length > 0) content[field] = list
  }
  if (raw.deliveryFormat !== undefined) {
    if (typeof raw.deliveryFormat !== 'string') return { ok: false, code: 'scope/acceptance-invalid', message: 'acceptance.deliveryFormat 必须是字符串' }
    const text = raw.deliveryFormat.trim()
    if (text.length > SCOPE_LIMITS.deliveryFormat) return { ok: false, code: 'scope/acceptance-text-too-long', message: `acceptance.deliveryFormat 上限 ${SCOPE_LIMITS.deliveryFormat} 字符` }
    if (text !== '') content.deliveryFormat = text
  }
  if (Object.keys(content).length === 0) {
    return { ok: false, code: 'scope/acceptance-empty', message: 'acceptance 至少声明一项（交付物类型/证据类型/审阅清单/验证方式/交付格式）' }
  }
  return { ok: true, acceptance: content }
}

/** 归一**已存盘** deliverable 指针（读侧 fail-soft：非法/空 ⇒ null）。 */
export function normalizeDeliverableOf(raw) {
  if (!isObject(raw)) return null
  const path = clipText(textOf(raw.path), SCOPE_LIMITS.path)
  if (path === '') return null
  const out = { path }
  const sha256 = textOf(raw.sha256).toLowerCase()
  if (SHA256_HEX_RE.test(sha256)) out.sha256 = sha256
  if (Number.isInteger(raw.bytes) && raw.bytes >= 0) out.bytes = raw.bytes
  return out
}

/**
 * 校验**写入参数** deliverable（严格形状/上限；可选 sha256/bytes；⛔ 自动派生/读文件）。
 * @returns {{ok:true, deliverable:object} | {ok:false, code:string, message:string}}
 */
export function buildDeliverableInputOf(raw) {
  if (!isObject(raw)) {
    return { ok: false, code: 'scope/deliverable-invalid', message: 'deliverable 必须是对象 {path, sha256?, bytes?}' }
  }
  const allowed = new Set(['path', 'sha256', 'bytes'])
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return { ok: false, code: 'scope/deliverable-invalid', message: `deliverable 未知字段 ${key}（允许 path/sha256/bytes）` }
  }
  if (typeof raw.path !== 'string' || raw.path.trim() === '') {
    return { ok: false, code: 'scope/deliverable-path-required', message: 'deliverable.path 必填（非空字符串）' }
  }
  const path = raw.path.trim()
  if (path.length > SCOPE_LIMITS.path) return { ok: false, code: 'scope/deliverable-path-too-long', message: `deliverable.path 上限 ${SCOPE_LIMITS.path} 字符` }
  const deliverable = { path }
  if (raw.sha256 !== undefined) {
    if (typeof raw.sha256 !== 'string' || !SHA256_HEX_RE.test(raw.sha256.trim().toLowerCase())) {
      return { ok: false, code: 'scope/deliverable-invalid', message: 'deliverable.sha256 必须是 64 位小写十六进制' }
    }
    deliverable.sha256 = raw.sha256.trim().toLowerCase()
  }
  if (raw.bytes !== undefined) {
    if (!Number.isInteger(raw.bytes) || raw.bytes < 0) return { ok: false, code: 'scope/deliverable-invalid', message: 'deliverable.bytes 必须是非负整数' }
    deliverable.bytes = raw.bytes
  }
  return { ok: true, deliverable }
}

/** 归一**已存盘** ctx 指针（读侧 fail-soft：path 必填；sha256/bytes 非法 ⇒ 该字段丢弃；空 ⇒ null）。 */
export function normalizeCtxPointerOf(raw) {
  if (!isObject(raw)) return null
  const path = clipText(textOf(raw.path), SCOPE_LIMITS.path)
  if (path === '') return null
  const out = { path }
  const sha256 = textOf(raw.sha256).toLowerCase()
  if (SHA256_HEX_RE.test(sha256)) out.sha256 = sha256
  if (Number.isInteger(raw.bytes) && raw.bytes >= 0) out.bytes = raw.bytes
  return out
}

/** acceptance 是否已冻结（读侧只读判定；frozenAt 合法即视为冻结）。 */
export function isScopeAcceptanceFrozenOf(scope) {
  const acceptance = normalizeAcceptanceOf(scope?.acceptance)
  return acceptance !== null && textOf(acceptance.frozenAt) !== ''
}

/**
 * **冻结** acceptance（原地修改 scope；调用方持有 withState 事务 / 新建 record 上下文）。
 * 口径（R-1/R-8b）：首次物化时冻结；frozenBy=scope.leadSessionId（lead 签）优先，无则由写盘会话
 * originSessionId 兜底（审计标 frozenByKind:"session"）；⛔ 不新造签名体系。
 * @returns {{frozen:false, reason?:string, alreadyFrozen?:boolean, frozenAt?:string, frozenBy?:string}
 *   | {frozen:true, frozenAt:string, frozenBy:string, frozenByKind:'lead'|'session'}}
 */
export function freezeScopeAcceptanceOf(scope, options = {}) {
  if (!isObject(scope)) return { frozen: false, reason: 'scope-invalid' }
  const acceptance = normalizeAcceptanceOf(scope.acceptance)
  if (acceptance === null) return { frozen: false, reason: 'no-acceptance' }
  if (textOf(acceptance.frozenAt) !== '') {
    return { frozen: false, alreadyFrozen: true, frozenAt: acceptance.frozenAt, frozenBy: textOf(acceptance.frozenBy) }
  }
  const at = textOf(options.at) || isoOf(Date.now())
  const leadSessionId = textOf(options.leadSessionId)
  const sessionId = textOf(options.by)
  const frozenBy = leadSessionId !== '' ? clipText(leadSessionId, SCOPE_LIMITS.leadSessionId) : clipText(sessionId !== '' ? sessionId : 'unknown', SCOPE_LIMITS.leadSessionId)
  const content = {}
  for (const field of SCOPE_ACCEPTANCE_FIELDS) {
    if (acceptance[field] !== undefined) content[field] = acceptance[field]
  }
  scope.acceptance = { ...content, frozenAt: at, frozenBy }
  return { frozen: true, frozenAt: at, frozenBy, frozenByKind: leadSessionId !== '' ? 'lead' : 'session' }
}

/**
 * acceptance 冻结/拒绝审计事件（kind=`scope/acceptance-frozen`；⛔ 不改账本、⛔ 新增 state 顶层键）。
 * @param {{action:'frozen'|'rejected', scopeId:string, scopeTitle?:string, trigger:string, at:string,
 *   originSessionId?:string, frozenAt?:string, frozenBy?:string, frozenByKind?:string,
 *   leadSessionId?:string, requested?:object, message?:string}} input
 */
export function buildAcceptanceFrozenEventOf(input = {}) {
  const i = isObject(input) ? input : {}
  const at = textOf(i.at) || isoOf(Date.now())
  const frozenAt = textOf(i.frozenAt)
  const frozenBy = textOf(i.frozenBy)
  const leadSessionId = textOf(i.leadSessionId)
  return {
    kind: SCOPE_EVENTS.ACCEPTANCE_FROZEN,
    at,
    action: i.action === 'rejected' ? 'rejected' : 'frozen',
    scopeId: textOf(i.scopeId),
    ...(textOf(i.scopeTitle) === '' ? {} : { scopeTitle: textOf(i.scopeTitle) }),
    trigger: textOf(i.trigger),
    ...(frozenAt === '' ? {} : { frozenAt }),
    ...(frozenBy === '' ? {} : { frozenBy }),
    ...(textOf(i.frozenByKind) === '' ? {} : { frozenByKind: textOf(i.frozenByKind) }),
    ...(leadSessionId === '' ? {} : { leadSessionId }),
    ...(isObject(i.requested) ? { requested: i.requested } : {}),
    ...(textOf(i.message) === '' ? {} : { message: textOf(i.message).slice(0, 500) }),
    ...(textOf(i.originSessionId) === '' ? {} : { originSessionId: textOf(i.originSessionId) }),
    infoOnly: true,
  }
}


/**
 * 归一化单条 item（**白名单字段**：⛔ 不含/不保留 `status`；状态全派生）。
 * 非法（无 key）⇒ null（调用方过滤，fail-soft）。
 */
function normalizeScopeItem(raw) {
  if (!isObject(raw)) return null
  const key = clipText(textOf(raw.key), SCOPE_LIMITS.key)
  if (key === '' || !ITEM_KEY_RE.test(key)) return null
  const item = {
    key,
    title: clipText(textOf(raw.title) || key, SCOPE_LIMITS.title),
    deps: uniqueStrings(raw.deps).slice(0, SCOPE_LIMITS.deps),
    ticketId: textOf(raw.ticketId) || null,
    chainId: textOf(raw.chainId) || null,
    evidence: uniqueStrings(raw.evidence).slice(0, SCOPE_LIMITS.evidence),
    note: typeof raw.note === 'string' ? clipText(raw.note, SCOPE_LIMITS.note) : '',
  }
  // 早期版本 / F9-B R1（B2 起写侧维护）：item 持久状态（`state`，仅 5 值）。旧 v1 账本缺字段 ⇒
  // **不出字段**（读侧 B3 dual-read 对缺失项回退旧派生）；⛔ 非法值不猜语义（丢弃该字段，迁移脚本按旧派生回填并计数）。
  // 字段位置固定在 note 之后：多次 normalize/写盘属性顺序稳定（sync 幂等 0 diff 的可复现前提）。
  if (isScopeItemPersistedState(raw.state)) item.state = textOf(raw.state)
  // 2026-12-07（authz 记录批 R2 / 授权文档 §0⑧）：授权等级 **强制存在**——缺失/非法一律兜底 `suggest`
  // （读兜底；合法 5 值逐字保留）。字段位置固定在 state 之后：多次 normalize/写盘属性顺序稳定（sync 幂等 0 diff 前提）。
  // ⛔ 不落 `authzReason`（reason 只进审计事件 + 既有 item.note 一行，见 `appendScopeItemAuthzNoteOf`）。
  item.authz = isScopeAuthzLevel(raw.authz) ? textOf(raw.authz) : SCOPE_AUTHZ_DEFAULT
  if (textOf(raw.resource) !== '') item.resource = clipText(textOf(raw.resource), 80)
  if (textOf(raw.est) !== '') item.est = clipText(textOf(raw.est), 80)
  if (textOf(raw.sourceEvidence) !== '') item.sourceEvidence = clipText(textOf(raw.sourceEvidence), 500)
  if (textOf(raw.route) === 'manager') item.route = 'manager'
  if (textOf(raw.depsEditedAt) !== '') item.depsEditedAt = textOf(raw.depsEditedAt)
  if (textOf(raw.createdAt) !== '') item.createdAt = textOf(raw.createdAt)
  if (textOf(raw.updatedAt) !== '') item.updatedAt = textOf(raw.updatedAt)
  // 早期环 V：item 级「动工前必读上下文指针」`contextRefs`（顺序即读取顺序；
  // 结构归一复用 T 环单一实现；非法/超限 ⇒ 丢弃该字段，⛔ 不静默改读法）。
  const contextRefsNormalized = normalizeContextRefs(raw.contextRefs, { field: 'contextRefs', max: SCOPE_LIMITS.contextRefs })
  if (contextRefsNormalized.ok === true && contextRefsNormalized.refs.length > 0) item.contextRefs = contextRefsNormalized.refs
  // 早期环 V：`bindChain(ringIndex)` 精确投影（0-based，与 chain.tasks 下标一致；
  // 未给 ⇒ 链级投影向后兼容）。只保留非负整数；非法值 ⇒ 丢弃字段（写路径已硬拒绝）。
  if (Number.isInteger(raw.ringIndex) && raw.ringIndex >= 0) item.ringIndex = raw.ringIndex
  // 早期环 V：软删（excluded）状态 + 留痕（账本保留；30 天保留期后真删）。
  // 白名单：excluded 只认 true；droppedAt/droppedBy/droppedReason 缺失 ⇒ 空串（只读展示）。
  if (raw.excluded === true) {
    item.excluded = true
    item.droppedAt = textOf(raw.droppedAt)
    item.droppedBy = textOf(raw.droppedBy)
    item.droppedReason = clipText(textOf(raw.droppedReason), SCOPE_LIMITS.reason)
  }
  // 早期版本 / F9-B R1：item 持久状态（`state`，仅 5 值）已在函数开头归一（字段顺序固定）；
  // 旧 v1 账本缺字段 ⇒ 不出字段（读侧 B3 dual-read 对缺失项回退旧派生）；非法值已在开头丢弃。
  // 早期版本 A7/7：改绑历史（只读回捞；投影按 item.chainId/ticketId 最新绑定 ⇒ 历史不影响派生）。
  const bindingsHistory = normalizeBindingsHistoryOf(raw.bindingsHistory)
  if (bindingsHistory.length > 0) item.bindingsHistory = bindingsHistory
  return item
}

/** 归一化单个 scope（保留未知根字段 ⇒ R2 closure 等前向兼容；items 白名单）。 */
export function normalizeScope(raw) {
  if (!isObject(raw)) return null
  const id = textOf(raw.id)
  if (id === '') return null
  const items = []
  const seen = new Set()
  if (Array.isArray(raw.items)) {
    for (const row of raw.items) {
      const item = normalizeScopeItem(row)
      if (item === null || seen.has(item.key)) continue
      seen.add(item.key)
      items.push(item)
    }
  }
  const gates = []
  if (Array.isArray(raw.gates)) {
    for (const row of raw.gates) {
      const gate = normalizeGateRow(row)
      if (gate === null || gates.some(existing => existing.name === gate.name)) continue
      gates.push(gate)
    }
  }
  // 早期版本 R6：归档快照三件（旧行无 ⇒ 保持旧派生行为）。
  const archivedCountsRaw = raw.archived === true ? normalizeArchivedCounts(raw.archivedCounts) : null
  const archivedItemsRaw = raw.archived === true ? normalizeArchivedItems(raw.archivedItems) : []
  // T-20261206-684：跨 scope 依赖（可选；旧账本缺字段 ⇒ 字面量不出键）。
  // 显式白名单归一：每项 trim + 形状校验 + 去重保序 + 条数上限；非法项丢弃（⛔ 不猜语义、不保留脏值），
  // 与 leadSessionId 同款末尾显式 delete（覆盖 `...raw` 透传的脏值）。
  const dependsOn = uniqueStrings(raw.dependsOn)
    .map((value) => textOf(value).trim())
    .filter((value) => SCOPE_DEP_ID_RE.test(value))
    .slice(0, SCOPE_LIMITS.dependsOn)
  const normalized = {
    ...raw,
    id,
    title: clipText(textOf(raw.title) || id, SCOPE_LIMITS.title),
    sourcePath: clipText(textOf(raw.sourcePath), SCOPE_LIMITS.path),
    sourceSha256: textOf(raw.sourceSha256),
    ...(Number.isFinite(raw.bytes) ? { bytes: raw.bytes } : {}),
    createdAt: textOf(raw.createdAt) || '',
    updatedAt: textOf(raw.updatedAt) || textOf(raw.createdAt) || '',
    items,
    gates,
    resources: uniqueStrings(raw.resources),
    // T-20261206-684：跨 scope 依赖只增可选字段（位置固定在 resources 之后、leadSessionId 之前
    // ⇒ 多次 normalize/写盘属性顺序稳定 = sync 幂等 0 diff 前提）。
    ...(dependsOn.length === 0 ? {} : { dependsOn }),
    // N-4 R2：scope 单一负责会话（**只增可选字段**，单值；旧账本缺字段 ⇒ 不出字段，读侧逐字兼容）。
    // 显式白名单归一（只认字符串 + 长度上限；非法/空 ⇒ 丢弃该字段，⛔ 不猜语义、不保留脏值）。
    // 位置固定在 resources 之后、hold 之前（多次 normalize/写盘属性顺序稳定 = sync 幂等 0 diff 前提）。
    ...(textOf(raw.leadSessionId) === '' ? {} : { leadSessionId: clipText(textOf(raw.leadSessionId), SCOPE_LIMITS.leadSessionId) }),
    // C2 / 2026-12-01（scope 三件套）：summary / acceptance / deliverable / ctx 只增可选字段。
    // 与 leadSessionId 同款显式白名单归一：非法/空 ⇒ 字面量不出键 + 末尾显式 delete（覆盖 `...raw` 透传脏值）；
    // 属性顺序固定（summary→acceptance→deliverable→ctx）⇒ 多次 normalize/写盘顺序稳定（sync 幂等 0 diff 前提）。
    ...(textOf(raw.summary) === '' ? {} : { summary: clipText(textOf(raw.summary), SCOPE_LIMITS.summary) }),
    acceptance: normalizeAcceptanceOf(raw.acceptance) ?? undefined,
    deliverable: normalizeDeliverableOf(raw.deliverable) ?? undefined,
    ctx: normalizeCtxPointerOf(raw.ctx) ?? undefined,
    // C4 / 2026-12-01（scope 三件套）：Q12 收口裁决记录（只增可选字段；仅 `superagent_scope_archive`
    // approve 后由工具层单源写入；非法/缺 verdict ⇒ 字面量不出键 + 末尾显式 delete，⛔ 不猜语义）。
    review: normalizeScopeReviewOf(raw.review) ?? undefined,
    // 早期版本 S 环：hold 机制彻底删除 ⇒ 显式不保留历史 state 里可能残留的 scope.hold 字段（白名单归一）。
    hold: undefined,
    archived: raw.archived === true,
    // 早期版本 / 0.6.45 环1：归档元数据归一化（archived:true 才保留；read 视图
    // 白名单字段，⛔ 不落 status）。写入只由 `superagent_scope_archive` 经 withState 完成。
    ...(raw.archived === true
      ? {
        archivedAt: textOf(raw.archivedAt),
        archivedBy: textOf(raw.archivedBy),
        ...(textOf(raw.archivedNote) !== '' ? { archivedNote: clipText(textOf(raw.archivedNote), SCOPE_LIMITS.note) } : {}),
        // 早期版本 R6：归档时冻结快照（只读；列表/面板显示归档时值而非重新派生）。
        // 非法/缺失 ⇒ 显式 undefined（覆盖 `...raw` 透传的脏字段，白名单归一）。
        archivedProgress: archivedCountsRaw !== null ? normalizeArchivedProgress(raw.archivedProgress, archivedCountsRaw.done, archivedCountsRaw.total) : undefined,
        archivedCounts: archivedCountsRaw ?? undefined,
        archivedClosureReady: archivedCountsRaw !== null ? raw.archivedClosureReady === true : undefined,
        archivedItems: archivedItemsRaw.length > 0 ? archivedItemsRaw : undefined,
      }
      : {}),
    ...(isObject(raw.lastSync) ? { lastSync: { ...raw.lastSync } } : {}),
    ...(isObject(raw.closure) ? { closure: { ...raw.closure } } : {}),
  }
  // N-4 R2：`leadSessionId` 非法/空 ⇒ **显式删除**（覆盖 `...raw` 透传的脏值/旧未知字段；合法值已在字面量中
  // 按上限归一，且因 spread 已含该键而保持原属性位置 ⇒ 多次 normalize/写盘属性顺序稳定 = sync 幂等 0 diff 前提）。
  if (textOf(raw.leadSessionId) === '') delete normalized.leadSessionId
  // T-20261206-684：`dependsOn` 非法/空 ⇒ 显式删除（覆盖 `...raw` 透传的脏值/旧未知字段）。
  if (dependsOn.length === 0) delete normalized.dependsOn
  // C2：新字段非法/空 ⇒ 显式删除（覆盖 `...raw` 透传的脏值/旧未知字段；合法值已按上限归一）。
  if (textOf(raw.summary) === '') delete normalized.summary
  if (normalized.acceptance === undefined) delete normalized.acceptance
  if (normalized.deliverable === undefined) delete normalized.deliverable
  if (normalized.ctx === undefined) delete normalized.ctx
  if (normalized.review === undefined) delete normalized.review
  return normalized
}

/** 读 state 视图里的全部 scope（归一化 clone；缺省/损坏 ⇒ []）。 */
export function normalizeScopes(state) {
  try {
    const raw = isObject(state) && Array.isArray(state.scopes) ? state.scopes : []
    const out = []
    for (const row of raw) {
      const scope = normalizeScope(row)
      if (scope !== null) out.push(scope)
    }
    return out
  } catch {
    return []
  }
}

/** 写路径：确保 `state.scopes` 存在（纯内存；返回 live 数组）。 */
export function ensureScopesForWrite(state) {
  if (!isObject(state)) return []
  if (!Array.isArray(state.scopes)) state.scopes = []
  return state.scopes
}

/** 按 id 找 scope（未归一化行或归一化行均可）。 */
export function findScopeById(scopes, id) {
  const target = textOf(id)
  if (target === '') return undefined
  const list = Array.isArray(scopes) ? scopes : []
  for (const row of list) {
    if (isObject(row) && textOf(row.id) === target) return row
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 标识 / 去重（幂等）
// ---------------------------------------------------------------------------

/**
 * 幂等键：同 title + sourcePath + sourceSha256（文档来源）或 title + items 指纹（items[] 来源）。
 * @returns {string} sha256 十六进制
 */
export function dedupeKeyOf(input = {}) {
  const title = textOf(input.title)
  const sourcePath = textOf(input.sourcePath)
  const sourceSha256 = textOf(input.sourceSha256)
  if (sourcePath !== '') return sha256Hex(JSON.stringify({ title, sourcePath, sourceSha256 }))
  const items = (Array.isArray(input.items) ? input.items : []).map((item) => ({
    key: textOf(item?.key),
    title: textOf(item?.title),
    deps: uniqueStrings(item?.deps),
    resource: textOf(item?.resource),
  }))
  return sha256Hex(JSON.stringify({ title, items }))
}

/** scope id（确定性：`S-<dedupeKey 前 10 位>`；同内容重复 create ⇒ 同 id）。 */
function scopeIdFromDedupeKey(dedupeKey) {
  return `S-${sha256Hex(`scope:${textOf(dedupeKey)}`).slice(0, 10)}`
}

// ---------------------------------------------------------------------------
// 建 scope：输入校验 / 从源文档构建
// ---------------------------------------------------------------------------

/** 依赖 token 分类（item key / gate:<name> / resource:<name>）。 */
function depTokenOf(token) {
  const text = textOf(token)
  if (text === '') return { kind: 'invalid', name: '' }
  const gate = GATE_TOKEN_RE.exec(text)
  if (gate !== null) return { kind: 'gate', name: text.slice(gate[0].length).trim() }
  const resource = RESOURCE_TOKEN_RE.exec(text)
  if (resource !== null) return { kind: 'resource', name: text.slice(resource[0].length).trim() }
  return { kind: 'key', name: text }
}

/** 校验 items 依赖图（自环/未知 key/环）；返回错误清单（空 = 通过）。 */
function dependencyErrorsOf(items) {
  const errors = []
  const keySet = new Set(items.map(item => item.key))
  for (const item of items) {
    for (const token of item.deps) {
      const dep = depTokenOf(token)
      if (dep.kind !== 'key') continue
      if (dep.name === item.key) {
        errors.push({ code: 'scope/dep-self', message: `item ${item.key} 依赖自己（${token}）⇒ 拒绝创建（自环）`, key: item.key, dep: token })
        continue
      }
      if (!keySet.has(dep.name)) {
        errors.push({ code: 'scope/unknown-dep', message: `item ${item.key} 依赖未知 key "${dep.name}"（⛔ 不允许口头依赖；外部条件请用 gate:<name> 并声明）`, key: item.key, dep: token })
      }
    }
  }
  // 环检测（颜色：0=未访问 1=栈中 2=完成）
  const state = new Map(items.map(item => [item.key, 0]))
  const stack = []
  const visit = (key) => {
    const color = state.get(key)
    if (color === 1) {
      const start = stack.indexOf(key)
      const cycle = [...stack.slice(start), key]
      errors.push({ code: 'scope/dep-cycle', message: `依赖环：${cycle.join(' -> ')} ⇒ 拒绝创建`, cycle })
      return true
    }
    if (color === 2) return false
    state.set(key, 1)
    stack.push(key)
    const item = items.find(row => row.key === key)
    let found = false
    for (const token of item?.deps ?? []) {
      const dep = depTokenOf(token)
      if (dep.kind === 'key' && state.has(dep.name)) {
        if (visit(dep.name)) found = true
      }
    }
    stack.pop()
    state.set(key, 2)
    return found
  }
  for (const item of items) visit(item.key)
  return errors
}

/**
 * 建 scope 前的**硬校验**（立项卡 §4.1-6/§2.1-⑦）：
 * 依赖环/自环、未知 dep key、未声明 `gate:`/`resource:` ⇒ 拒绝并给可执行错误信息。
 *
 * @param {{items?:Array<object>, gates?:Array<object|string>, resources?:Array<string>}} input
 * @returns {{ok:true} | {ok:false, code:string, message:string, errors:Array<object>}}
 */
export function validateScopeInput(input = {}) {
  const errors = []
  const items = []
  const rawItems = Array.isArray(input.items) ? input.items : []
  if (rawItems.length === 0) return { ok: false, code: 'scope/items-required', message: 'scope 必须至少包含 1 个 item（sourcePath 解析或 items[] 输入）', errors }
  if (rawItems.length > SCOPE_LIMITS.items) return { ok: false, code: 'scope/too-many-items', message: `items 上限 ${SCOPE_LIMITS.items}`, errors }
  const seenKeys = new Set()
  for (const [index, raw] of rawItems.entries()) {
    if (!isObject(raw)) { errors.push({ code: 'scope/item-invalid', message: `items[${index}] 不是对象` }); continue }
    const key = textOf(raw.key)
    if (key === '' || !ITEM_KEY_RE.test(key)) {
      errors.push({ code: 'scope/item-key-invalid', message: `items[${index}] key 非法（${key || '(空)'}；允许字母开头、字母数字._-、≤80）`, index })
      continue
    }
    if (seenKeys.has(key)) { errors.push({ code: 'scope/item-key-duplicate', message: `item key 重复：${key}`, key }); continue }
    seenKeys.add(key)
    if (textOf(raw.title) === '') { errors.push({ code: 'scope/item-title-required', message: `item ${key} 缺 title`, key }); continue }
    if (raw.ticketId !== undefined && textOf(raw.ticketId) !== '') {
      errors.push({ code: 'scope/item-ticket-forbidden', message: `item ${key} 不接受 ticketId 输入（票是唯一权威；物化时由插件回写）`, key })
      continue
    }
    const deps = uniqueStrings(raw.deps)
    if (deps.length > SCOPE_LIMITS.deps) { errors.push({ code: 'scope/item-deps-too-many', message: `item ${key} deps 上限 ${SCOPE_LIMITS.deps}`, key }); continue }
    for (const token of deps) {
      const dep = depTokenOf(token)
      if (dep.kind === 'invalid') errors.push({ code: 'scope/dep-invalid', message: `item ${key} 依赖 token 非法：${token}`, key })
      else if ((dep.kind === 'gate' || dep.kind === 'resource') && dep.name === '') errors.push({ code: 'scope/dep-invalid', message: `item ${key} 伪依赖缺名字：${token}`, key })
    }
    items.push({ key, title: textOf(raw.title), deps, resource: textOf(raw.resource) })
  }
  const gateNames = new Set()
  const resourceNames = new Set()
  for (const [index, rawGate] of (Array.isArray(input.gates) ? input.gates : []).entries()) {
    const gate = normalizeGateRow(rawGate)
    if (gate === null) { errors.push({ code: 'scope/gate-invalid', message: `gates[${index}] 缺 name` }); continue }
    if (gateNames.has(gate.name)) continue
    gateNames.add(gate.name)
  }
  for (const [index, rawResource] of (Array.isArray(input.resources) ? input.resources : []).entries()) {
    const name = textOf(rawResource)
    if (name === '') { errors.push({ code: 'scope/resource-invalid', message: `resources[${index}] 为空` }); continue }
    resourceNames.add(name)
  }
  for (const item of items) {
    if (textOf(item.resource) !== '') resourceNames.add(textOf(item.resource))
  }
  // 伪依赖声明校验
  for (const item of items) {
    for (const token of item.deps) {
      const dep = depTokenOf(token)
      if (dep.kind === 'gate' && !gateNames.has(dep.name)) {
        errors.push({ code: 'scope/undeclared-gate', message: `item ${item.key} 依赖 gate:"${dep.name}" 但 scope 未声明该 gate（gates[] 里加 {name:"${dep.name}"}）`, key: item.key, dep: token })
      }
      if (dep.kind === 'resource' && !resourceNames.has(dep.name)) {
        errors.push({ code: 'scope/undeclared-resource', message: `item ${item.key} 依赖 resource:"${dep.name}" 但 scope 未声明该 resource（resources[] 或 item.resource）`, key: item.key, dep: token })
      }
    }
  }
  const depErrors = dependencyErrorsOf(items)
  errors.push(...depErrors)
  if (errors.length > 0) {
    return {
      ok: false,
      code: errors[0].code,
      message: errors.map(error => error.message).join('；'),
      errors,
    }
  }
  return { ok: true }
}

/**
 * T-20261206-684：**跨 scope 依赖声明硬校验**（纯函数；零 IO、永不抛、零写入）。
 *
 * 口径（R1-review §2.2；D3 采纳「门要有约束力」）：
 *  1) 条数 > `SCOPE_LIMITS.dependsOn` ⇒ `scope/scope-deps-too-many`；
 *  2) 形状非法 ⇒ `scope/invalid-scope-dep`；
 *  3) 自环（依赖自己）⇒ `scope/scope-dep-self`；
 *  4) 目标不在本工作区 `state.scopes` ⇒ `scope/unknown-scope-dep`（state 按工作区分文件，本地查不到即不存在；
 *     ⛔ 不跨工作区解析、⛔ 不猜）；
 *  5) 目标已归档 ⇒ `scope/archived-dep`（归档=只读终态，⛔ 不作为新依赖声明）；
 *  6) 重复 ⇒ 去重保留首个（不报错）；
 *  7) 环：候选边并入现盘 scope 图做 DFS 三色检测（复用 `dependencyErrorsOf` 的算法形态）⇒ `scope/scope-dep-cycle`。
 *
 * ⚠ 与 item 依赖的区别：item 依赖在建 scope 时一次校；scope 依赖是跨账本边，每次 create/update 都要对
 * 「现盘全图 + 候选边」重算。
 *
 * @param {unknown} dependsOn 候选依赖列表（`scope_create` / `scope_update` 输入）
 * @param {{scopes?:Array<object>, selfId?:string}} [ctx] `scopes`=现盘归一化 scope 行；`selfId`=被改 scope id
 * @returns {{ok:true, dependsOn:string[]} | {ok:false, code:string, message:string, errors:Array<object>, cycle?:string[]}}
 */
export function validateScopeDependsOnOf(dependsOn, ctx = {}) {
  const c = isObject(ctx) ? ctx : {}
  const scopesList = Array.isArray(c.scopes) ? c.scopes : []
  const selfId = textOf(c.selfId)
  const errors = []
  const requested = uniqueStrings(dependsOn).map((value) => textOf(value).trim())
  const unique = []
  for (const id of requested) {
    if (id === '') continue
    if (!unique.includes(id)) unique.push(id)
  }
  if (unique.length > SCOPE_LIMITS.dependsOn) {
    errors.push({ code: 'scope/scope-deps-too-many', message: `dependsOn 上限 ${SCOPE_LIMITS.dependsOn}（收到 ${unique.length}）` })
  }
  for (const index of unique.keys()) {
    const id = unique[index]
    if (!SCOPE_DEP_ID_RE.test(id)) {
      errors.push({ code: 'scope/invalid-scope-dep', message: `dependsOn[${index}] 非法 scope id "${id}"（形如 S-xxxxxxxxxx）`, dep: id })
      continue
    }
    if (id === selfId) {
      errors.push({ code: 'scope/scope-dep-self', message: `scope ${selfId} 不能依赖自己（自环）`, dep: id })
      continue
    }
    const target = findScopeById(scopesList, id)
    if (target === undefined) {
      errors.push({ code: 'scope/unknown-scope-dep', message: `依赖的 scope "${id}" 不在本工作区（⛔ 不允许口头依赖；先建该 scope）`, dep: id })
      continue
    }
    if (target.archived === true) {
      errors.push({ code: 'scope/archived-dep', message: `依赖的 scope "${id}" 已归档（归档=只读终态）⇒ ⛔ 不接受新依赖声明`, dep: id })
    }
  }
  // 环检测：现盘图 + 候选边（selfId 的边以候选为准；新 scope selfId='' ⇒ 只把候选边加到图上）。
  if (!errors.some((row) => row.code === 'scope/unknown-scope-dep' || row.code === 'scope/invalid-scope-dep' || row.code === 'scope/scope-deps-too-many')) {
    const edges = new Map()
    for (const row of scopesList) {
      const id = textOf(row?.id)
      if (id === '') continue
      if (id === selfId) continue
      edges.set(id, uniqueStrings(row?.dependsOn).map((value) => textOf(value).trim()).filter((value) => value !== ''))
    }
    if (selfId !== '') {
      edges.set(selfId, unique.filter((id) => id !== selfId))
    } else {
      // 新 scope：候选边在归一后会挂在「即将创建的行」上；此处检测候选集合内部 + 与现盘图形成的环。
      const newId = textOf(c.newScopeId)
      if (newId !== '') edges.set(newId, unique.filter((id) => id !== newId))
    }
    const found = scopeDepCycleOf(edges)
    if (found.length > 0) {
      errors.push({ code: 'scope/scope-dep-cycle', message: `跨 scope 依赖环：${found.join(' -> ')} ⇒ 拒绝（⛔ 自相矛盾的依赖）`, cycle: found })
    }
  }
  if (errors.length > 0) {
    return {
      ok: false,
      code: errors[0].code,
      message: errors.map((row) => row.message).join('；'),
      errors,
      ...(errors.some((row) => Array.isArray(row.cycle)) ? { cycle: errors.find((row) => Array.isArray(row.cycle)).cycle } : {}),
    }
  }
  return { ok: true, dependsOn: unique }
}

/**
 * scope 依赖图环检测（DFS 三色；返回首个环的路径，空数组=无环）。
 * @param {Map<string,string[]>} edges
 * @returns {string[]}
 */
function scopeDepCycleOf(edges) {
  const color = new Map()
  const stack = []
  let found = []
  const visit = (id) => {
    if (found.length > 0) return true
    const c = color.get(id) ?? 0
    if (c === 1) {
      const start = stack.indexOf(id)
      found = [...stack.slice(start < 0 ? 0 : start), id]
      return true
    }
    if (c === 2) return false
    color.set(id, 1)
    stack.push(id)
    for (const next of edges.get(id) ?? []) {
      if (visit(next)) return true
    }
    stack.pop()
    color.set(id, 2)
    return false
  }
  for (const id of edges.keys()) {
    if (visit(id)) break
  }
  return found
}

/**
 * T-20261206-684：`deriveScopeView` 的 scope 级依赖投影 / 完成谓词（纯函数、只读、永不抛、不递归）。
 *
 * - 只查**直接依赖**的 `closureReady`（不递归 ⇒ 脏环也不会死循环；正常环在建/改时已拒绝）；
 * - 目标完成谓词用 `deriveScopeView(target, {ignoreScopeDeps:true})`：同时抑制 target 自己的 item 级
 *   scope 门槛**且**跳过 scope 级 blockedBy 计算（防脏环递归）；
 * - 目标缺失（脏账本/被真删）⇒ **未完成**（fail-closed，`reason:'missing'`；⛔ 不猜 done）；
 * - 归档目标用归档冻结快照给出 closureReady；快照缺失时按现盘重算（归档门前已要求 closureReady）。
 *
 * @param {object} scope 归一化 scope
 * @param {object} [ctx] 派生上下文（`tickets/chains/sources/schemaVersion/scopes|scopesList`）
 * @returns {{dependsOn:string[], blockedBy:Array<{id:string, reason:string}>, satisfied:boolean}}
 */
export function scopeDependenciesReadingOf(scope, ctx = {}) {
  const result = { dependsOn: [], blockedBy: [], satisfied: true }
  try {
    const dependsOn = uniqueStrings(isObject(scope) ? scope.dependsOn : [])
      .map((value) => textOf(value).trim())
      .filter((value) => value !== '')
    if (dependsOn.length === 0) return result
    result.dependsOn = dependsOn
    const c = isObject(ctx) ? ctx : {}
    const list = Array.isArray(c.scopes)
      ? c.scopes
      : (Array.isArray(c.scopesList) ? c.scopesList : [scope])
    for (const depId of dependsOn) {
      const target = findScopeById(list, depId)
      if (target === undefined) {
        result.blockedBy.push({ id: depId, reason: 'missing' })
        continue
      }
      let targetView
      try {
        targetView = deriveScopeView(target, {
          ...c,
          scopes: list,
          ignoreScopeDeps: true,
          scopeDepsBlocked: [],
        })
      } catch {
        result.blockedBy.push({ id: depId, reason: 'unreadable' })
        continue
      }
      if (targetView.closureReady === true) continue
      result.blockedBy.push({ id: depId, reason: isObject(target) && target.archived === true ? 'archived-incomplete' : 'not-closed' })
    }
    result.satisfied = result.blockedBy.length === 0
    return result
  } catch {
    return result
  }
}

/**
 * T-20261206-684：`scope_release` 的**跨 scope 依赖门**（纯判定；工具层用它在 `withState` 之前硬拒绝）。
 *
 * 只拦**未物化**项（无 ticketId/chainId）——已物化在飞项不因「后补依赖」被卡死（R1-review §3.2）。
 *
 * @param {object} view `deriveScopeView` 结果（含 blockedBy，仅 dependsOn 非空时出现）
 * @param {{ticketId?:unknown, chainId?:unknown}} item 账本 item / item 视图
 * @returns {{materialized:boolean, blocked:boolean, blockedBy:string[]}}
 */
export function scopeDependencyReleaseGateOf(view, item) {
  const blockedBy = (Array.isArray(view?.blockedBy) ? view.blockedBy : [])
    .map((id) => textOf(id))
    .filter((id) => id !== '')
  const materialized = textOf(item?.ticketId) !== '' || textOf(item?.chainId) !== ''
  return { materialized, blocked: materialized !== true && blockedBy.length > 0, blockedBy }
}

/** 从解析结果构建 state item 数组（含 needsReview 标志，便于派生上报；⛔ 无 status 字段）。 */
export function buildItemsFromParsed(parsed, { nowIso = isoOf(Date.now()) } = {}) {
  const list = []
  for (const row of Array.isArray(parsed?.items) ? parsed.items : []) {
    const item = {
      key: textOf(row.key),
      title: clipText(textOf(row.title) || textOf(row.key), SCOPE_LIMITS.title),
      deps: uniqueStrings(row.deps),
      ticketId: null,
      chainId: null,
      evidence: [],
      note: '',
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    if (textOf(row.resource) !== '') item.resource = textOf(row.resource)
    if (textOf(row.est) !== '') item.est = clipText(textOf(row.est), 80)
    if (textOf(row.evidencePtr) !== '') item.sourceEvidence = clipText(textOf(row.evidencePtr), 500)
    // route：md 无 route 列 ⇒ 默认 executor；items[] 显式输入可带 route。
    if (textOf(row.route) === 'manager') item.route = 'manager'
    // 早期环 V [Q18 ⑨]：源文档/解析行带的 item 级 contextRefs 也保留（顺序即读取顺序）。
    const parsedRefs = normalizeContextRefs(row.contextRefs, { field: 'contextRefs', max: SCOPE_LIMITS.contextRefs })
    if (parsedRefs.ok === true && parsedRefs.refs.length > 0) item.contextRefs = parsedRefs.refs
    // 早期版本 / F9-B R1：新建 item 写初始持久状态（deps/gate 声明 ⇒ pending/ready）。
    item.state = initialScopeItemStateOf(item)
    // 2026-12-07（authz 记录批 R2）：源文档/解析行无授权列 ⇒ 新建项默认 `suggest`（强制存在）。
    item.authz = SCOPE_AUTHZ_DEFAULT
    list.push(item)
  }
  return list
}

/** 从 items[] 工具输入构建 state item 数组（⛔ 不接受 ticketId/chainId）。 */
export function buildItemsFromInput(rawItems, { nowIso = isoOf(Date.now()) } = {}) {
  const list = []
  for (const raw of Array.isArray(rawItems) ? rawItems : []) {
    if (!isObject(raw)) continue
    const item = {
      key: textOf(raw.key),
      title: clipText(textOf(raw.title) || textOf(raw.key), SCOPE_LIMITS.title),
      deps: uniqueStrings(raw.deps),
      ticketId: null,
      chainId: null,
      evidence: uniqueStrings(raw.evidence).slice(0, SCOPE_LIMITS.evidence),
      note: typeof raw.note === 'string' ? clipText(raw.note, SCOPE_LIMITS.note) : '',
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    if (textOf(raw.resource) !== '') item.resource = textOf(raw.resource)
    if (textOf(raw.est) !== '') item.est = clipText(textOf(raw.est), 80)
    if (textOf(raw.route) === 'manager') item.route = 'manager'
    // 早期环 V [Q18 ⑨]：显式加项/建账 items[] 可带 item 级 contextRefs（动工前必读指针）。
    const inputRefs = normalizeContextRefs(raw.contextRefs, { field: 'contextRefs', max: SCOPE_LIMITS.contextRefs })
    if (inputRefs.ok === true && inputRefs.refs.length > 0) item.contextRefs = inputRefs.refs
    // 早期版本 / F9-B R1：新建 item 写初始持久状态（deps/gate 声明 ⇒ pending/ready）。
    item.state = initialScopeItemStateOf(item)
    // 2026-12-07（authz 记录批 R2）：显式 items[] 可带合法 authz（非法值由工具层结构化拒绝）；
    // 缺省/非法一律落 `suggest` ⇒ 该路径（scope_add 直接 push、不跑最终 normalize）也**永不缺 authz**。
    item.authz = isScopeAuthzLevel(raw.authz) ? textOf(raw.authz) : SCOPE_AUTHZ_DEFAULT
    list.push(item)
  }
  return list
}

/** `contextRefs` 比较键（Windows 大小写不敏感；分隔符统一 `/`；与 T 环/映射表同口径）。 */
function contextRefKeyOf(value) {
  const text = normalizeRefText(value)
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * 早期版本 F5 R2：item 级 `contextRefs` 的**唯一写路径**（IO-free 纯函数）。
 *
 * - 归一/去重/顺序保持复用 T 环单一实现（`normalizeContextRefs` + `mergeContextRefs`），⛔ 另写第二套；
 * - `mode:'merge'`（缺省；F5 自动指针）= **保留既有手写 refs + 追加新 refs**（pathKey 去重、既有顺序在前）；
 * - `mode:'replace'`（`scope_update` 人工覆盖路径）= 整体替换（`[]` ⇒ 清空字段），与旧内联实现逐字等价；
 * - 只修改传入的归一化 scope 对象（调用方持有 `withState` 事务），⛔ 不做 IO；
 * - 失败返回结构化 code（fail-loud：超上限/非法 refs/无该 item 不静默）。
 *
 * @param {object} scope 归一化 scope（含 items[]；调用方事务内 from `normalizeScopes(state)`）
 * @param {string} itemKey
 * @param {unknown} refs 新增/替换的 refs（数组；`[]`=清空仅对 replace 生效）
 * @param {{mode?:'merge'|'replace', field?:string}} [options]
 * @returns {{ok:true, scope:object, item:object, refs:string[], changed:boolean, added:string[], removed:string[]} | {ok:false, code:string, message:string}}
 */
export function setItemContextRefs(scope, itemKey, refs, options = {}) {
  if (!isObject(scope) || !Array.isArray(scope.items)) {
    return { ok: false, code: 'scope/invalid-scope', message: 'scope 必须是含 items[] 的归一化对象（写路径由调用方持 withState 事务）' }
  }
  const key = textOf(itemKey)
  if (key === '') return { ok: false, code: 'scope/item-key-required', message: 'itemKey 为空' }
  const item = scope.items.find((row) => isObject(row) && textOf(row.key) === key)
  if (item === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${textOf(scope.id)} 无 item ${key}` }
  const opts = isObject(options) ? options : {}
  const mode = opts.mode === 'replace' ? 'replace' : 'merge'
  const incoming = normalizeContextRefs(refs, { field: textOf(opts.field) || 'contextRefs', max: SCOPE_LIMITS.contextRefs })
  if (incoming.ok !== true) return incoming
  const currentRefs = (Array.isArray(item.contextRefs) ? item.contextRefs : [])
    .filter((row) => typeof row === 'string')
    .map((row) => normalizeRefText(row))
    .filter((row) => row !== '')
  const nextRefs = mode === 'replace' ? [...incoming.refs] : mergeContextRefs(currentRefs, incoming.refs)
  if (nextRefs.length > SCOPE_LIMITS.contextRefs) {
    return {
      ok: false,
      code: 'scope/context-refs-too-many',
      message: `item ${key} 的 contextRefs 合并后超上限 ${SCOPE_LIMITS.contextRefs}（当前 ${currentRefs.length}，新增 ${incoming.refs.length}）⇒ ⛔ 不写（先人工清理）`,
    }
  }
  const currentKeys = new Set(currentRefs.map(contextRefKeyOf))
  const nextKeys = new Set(nextRefs.map(contextRefKeyOf))
  const added = nextRefs.filter((row) => !currentKeys.has(contextRefKeyOf(row)))
  const removed = currentRefs.filter((row) => !nextKeys.has(contextRefKeyOf(row)))
  const changed = JSON.stringify(currentRefs) !== JSON.stringify(nextRefs)
  if (changed) {
    if (nextRefs.length > 0) item.contextRefs = nextRefs
    else delete item.contextRefs
  }
  return { ok: true, scope, item, refs: nextRefs, changed, added, removed }
}

/**
 * A2（T-20261205-628）：`scope_create` 缺省 lead 的**自动归属规划**（纯函数；IO 结果由工具层注入）。
 *
 * 用户裁定（逐字）：「建任何scope，创建者都应该自动成为lead」。
 * 规则（fail-closed，⛔ 不裸抄创建者 sessionId）：
 *  1) **显式**给出 `leadSessionId` ⇒ 原语义逐字不变（含 `""`=显式不设 ⇒ 不自动补）；
 *  2) 未显式给出 ⇒ 用调用者**上溯 root** 的结果（工具层经 hook `sessionAscendRoot` 复用
 *     `chain-advance#ascendToTopLevelAgent`；上溯失败由 hook 回 `ok:false`）；
 *  3) 上溯失败 / root 校验失败 ⇒ **不写**（`leadSessionId:''`）并回传明确 code（⛔ 写非法/子会话 id）。
 *
 * @param {{hasExplicit?:boolean, explicitLeadSessionId?:unknown,
 *          ascended?:{ok?:boolean, sessionId?:unknown, code?:unknown, reason?:unknown},
 *          validation?:{ok?:boolean, code?:unknown, message?:unknown}}} [input]
 * @returns {{ok:boolean, leadSessionId:string, source:'explicit'|'explicit-empty'|'caller-root',
 *            auto:boolean, code?:string, message?:string}}
 */
export function planScopeLeadSessionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const hasExplicit = i.hasExplicit === true
  const explicit = textOf(i.explicitLeadSessionId)
  if (hasExplicit) {
    return { ok: true, leadSessionId: explicit, source: explicit === '' ? 'explicit-empty' : 'explicit', auto: false }
  }
  const ascended = isObject(i.ascended) ? i.ascended : {}
  const ascendedSessionId = textOf(ascended.sessionId)
  if (ascended.ok !== true || ascendedSessionId === '') {
    // 工具层 code 统一 `scope/` 命名空间（hook 回的是裸 `root-unresolved`/`agent-unavailable`）。
    const rawCode = textOf(ascended.code)
    const code = rawCode === ''
      ? 'scope/lead-session-root-unresolved'
      : (rawCode.startsWith('scope/') ? rawCode : `scope/lead-session-${rawCode}`)
    return {
      ok: false,
      leadSessionId: '',
      source: 'caller-root',
      auto: true,
      code,
      ...(textOf(ascended.reason) === '' ? {} : { message: textOf(ascended.reason) }),
    }
  }
  const validation = isObject(i.validation) ? i.validation : {}
  if (validation.ok !== true) {
    return {
      ok: false,
      leadSessionId: '',
      source: 'caller-root',
      auto: true,
      code: textOf(validation.code) || 'scope/invalid-lead-session',
      ...(textOf(validation.message) === '' ? {} : { message: textOf(validation.message) }),
    }
  }
  return { ok: true, leadSessionId: ascendedSessionId, source: 'caller-root', auto: true }
}

/** 组装 scope 记录（纯函数；校验/去重后由工具层 withState 落库）。 */
export function buildScopeRecord(input = {}) {
  const nowIso = textOf(input.nowIso) || isoOf(Date.now())
  const items = Array.isArray(input.items) ? input.items.map(item => normalizeScopeItem(item)).filter(item => item !== null) : []
  const gates = []
  for (const rawGate of Array.isArray(input.gates) ? input.gates : []) {
    const gate = normalizeGateRow(rawGate)
    if (gate === null) continue
    const existing = gates.find(row => row.name === gate.name)
    if (existing !== undefined) {
      if (gate.sourceText !== undefined && existing.sourceText === undefined) existing.sourceText = gate.sourceText
      continue
    }
    gates.push(gate)
  }
  const resources = uniqueStrings(input.resources)
  for (const item of items) if (item.resource !== undefined && !resources.includes(item.resource)) resources.push(item.resource)
  const dedupeKey = dedupeKeyOf({
    title: input.title,
    sourcePath: input.sourcePath,
    sourceSha256: input.sourceSha256,
    items,
  })
  // C2 / 2026-12-01（scope 三件套）：可选只增字段（调用方已完成参数严格校验；此处只读归一，失败 ⇒ 不出字段）。
  const summary = clipText(textOf(input.summary), SCOPE_LIMITS.summary)
  const acceptance = normalizeAcceptanceOf(input.acceptance)
  const deliverable = normalizeDeliverableOf(input.deliverable)
  const ctx = normalizeCtxPointerOf(input.ctx)
  // T-20261206-684：跨 scope 依赖（调用方已完成存在/本区/未归档/自环/环/上限校验；此处只读归一）。
  const dependsOn = uniqueStrings(input.dependsOn)
    .map((value) => textOf(value).trim())
    .filter((value) => SCOPE_DEP_ID_RE.test(value))
    .slice(0, SCOPE_LIMITS.dependsOn)
  return {
    id: textOf(input.id) || scopeIdFromDedupeKey(dedupeKey),
    title: clipText(textOf(input.title) || '授权范围', SCOPE_LIMITS.title),
    sourcePath: clipText(textOf(input.sourcePath), SCOPE_LIMITS.path),
    sourceSha256: textOf(input.sourceSha256),
    ...(Number.isFinite(input.bytes) ? { bytes: input.bytes } : {}),
    dedupeKey,
    createdAt: nowIso,
    updatedAt: nowIso,
    items,
    gates,
    resources,
    // T-20261206-684：跨 scope 依赖（可选只增字段；属性顺序固定 = 写盘稳定）。
    ...(dependsOn.length === 0 ? {} : { dependsOn }),
    // N-4 R2：写入白名单——scope 单一负责会话（可选单值；调用方已完成 root/本区/未归档校验）。
    ...(textOf(input.leadSessionId) === '' ? {} : { leadSessionId: clipText(textOf(input.leadSessionId), SCOPE_LIMITS.leadSessionId) }),
    // C2：scope 三件套（可选只增；属性顺序固定 = 写盘稳定）。
    ...(summary === '' ? {} : { summary }),
    ...(acceptance === null ? {} : { acceptance }),
    ...(deliverable === null ? {} : { deliverable }),
    ...(ctx === null ? {} : { ctx }),
    archived: false,
    ...(textOf(input.createdBy) !== '' ? { createdBy: textOf(input.createdBy) } : {}),
  }
}

// ---------------------------------------------------------------------------
// 源文档（只读）
// ---------------------------------------------------------------------------

/**
 * 解析 sourcePath（**允许工作区外绝对路径**——只读；相对路径必须落在 workspace 内）。
 * @returns {{ok:true, path:string} | {ok:false, code:string, message:string}}
 */
export function resolveScopeSourcePath(workspace, sourcePath) {
  const raw = textOf(sourcePath)
  if (raw === '') return { ok: false, code: 'scope/source-path-required', message: 'sourcePath 为空' }
  if (raw.length > SCOPE_LIMITS.path) return { ok: false, code: 'scope/source-path-too-long', message: `sourcePath 上限 ${SCOPE_LIMITS.path}` }
  if (isAbsolute(raw)) return { ok: true, path: resolvePath(raw) }
  const workspaceText = textOf(workspace)
  if (workspaceText === '') return { ok: false, code: 'scope/workspace-unknown', message: '未解析出工作区，无法解析相对 sourcePath' }
  const absolute = resolvePath(workspaceText, raw)
  const rel = relative(workspaceText, absolute)
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, code: 'scope/source-outside-workspace', message: `相对 sourcePath 必须落在工作区内（绝对路径才允许工作区外只读）：${raw}` }
  }
  return { ok: true, path: absolute }
}

/**
 * 只读读取源文档（⛔ 绝不写源文件/其目录）。fail-soft 结构化错误。
 * @param {string} workspace
 * @param {string} sourcePath
 * @param {{readFile?:Function}} [deps]
 * @returns {Promise<{ok:true, absolutePath:string, text:string, bytes:number, sha256:string}
 *   | {ok:false, code:string, message:string, absolutePath?:string}>}
 */
async function readScopeSource(workspace, sourcePath, deps = {}) {
  const resolved = resolveScopeSourcePath(workspace, sourcePath)
  if (resolved.ok !== true) return resolved
  const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
  try {
    const text = await readFileFn(resolved.path, 'utf8')
    const bytes = Buffer.byteLength(text, 'utf8')
    if (bytes > SOURCE_MAX_BYTES) {
      return { ok: false, code: 'scope/source-too-large', message: `源文档 ${bytes}B 超过上限 ${SOURCE_MAX_BYTES}B`, absolutePath: resolved.path }
    }
    return { ok: true, absolutePath: resolved.path, text, bytes, sha256: sha256Hex(text) }
  } catch (error) {
    const code = isObject(error) && typeof error.code === 'string' ? error.code : ''
    return {
      ok: false,
      code: code === 'ENOENT' ? 'scope/source-missing' : 'scope/source-unreadable',
      message: code === 'ENOENT'
        ? `源文档不存在：${resolved.path}`
        : `源文档不可读：${resolved.path}（${error instanceof Error ? error.message : String(error)}）`,
      absolutePath: resolved.path,
    }
  }
}

/**
 * 读源文档 + 解析（工具/驱动共用；fail-soft）。
 * @returns {Promise<{ok:true, absolutePath:string, sha256:string, bytes:number, parsed:object}
 *   | {ok:false, code:string, message:string, absolutePath?:string}>}
 */
export async function readScopeSourceParsed(workspace, sourcePath, deps = {}) {
  const read = await readScopeSource(workspace, sourcePath, deps)
  if (read.ok !== true) return read
  const parse = typeof deps.parse === 'function' ? deps.parse : parseScopeMarkdown
  const parsed = parse(read.text, { file: read.absolutePath })
  if (parsed.ok !== true) {
    return {
      ok: false,
      code: parsed.code ?? 'scope/parse-failed',
      message: parsed.message ?? 'source parse failed',
      absolutePath: read.absolutePath,
      ...(Array.isArray(parsed.diagnostics) ? { diagnostics: parsed.diagnostics } : {}),
    }
  }
  return { ok: true, absolutePath: read.absolutePath, sha256: read.sha256, bytes: read.bytes, parsed }
}

// ---------------------------------------------------------------------------
// sync：源文档 ⇒ 账本（新增=自动授权；删除/改 key=deferred+上报；幂等）
// ---------------------------------------------------------------------------

/** 从 item.note 解析 deferred/undeferred 标记（**结构化派生**，不落 status 字段）。 */
export function deferInfoOf(item) {
  const note = typeof item?.note === 'string' ? item.note : ''
  if (note === '') return null
  let result = null
  DEFER_MARK_RE.lastIndex = 0
  for (const match of note.matchAll(DEFER_MARK_RE)) {
    if (textOf(match[3]) !== '') {
      result = null
      continue
    }
    result = { reason: textOf(match[1]), ...(textOf(match[2]) !== '' ? { detail: textOf(match[2]) } : {}) }
  }
  return result
}

/** 在 item.note 追加一行延迟标记（幂等：同 reason 已存在则不重复）。 */
function appendDeferredMarker(item, reason, nowIso, detail = '') {
  const marker = `deferred(reason:${reason}${detail === '' ? '' : `:${detail}`})`
  const note = typeof item.note === 'string' ? item.note : ''
  if (note.includes(marker)) return false
  item.note = `${note}${note === '' ? '' : '\n'}[${nowIso}] ${marker}`
  item.updatedAt = nowIso
  return true
}

function appendUndeferredMarker(item, reason, nowIso) {
  const marker = `undeferred(reason:${reason})`
  const note = typeof item.note === 'string' ? item.note : ''
  if (note.includes(marker) && deferInfoOf(item) === null) return false
  item.note = `${note}${note === '' ? '' : '\n'}[${nowIso}] ${marker}`
  item.updatedAt = nowIso
  return true
}

/**
 * 把源文档解析结果对账进 scope（**原地修改** scope；调用方持有 withState 事务）。
 *
 * - 新增 key ⇒ 追加 item（自动授权入流水线；**不建票**，等 lead 手动 scope_release 放行）；
 * - 删除 key ⇒ 原 item 保留 + note 追加 `deferred(reason:source-removed)`；
 * - 改 key（旧 key 消失但同 title 的新 key 出现）⇒ `deferred(reason:source-changed)`；
 * - 同 key 再现 ⇒ note 追加 `undeferred(reason:source-returned)`（解除 deferred 派生）；
 * - **早期版本 / F9-B R2（追加口径）**：源文档同 key 再现 / undefer 时，除清 `excluded/dropped*` 外，
 *   `state='abandoned'` 必须**同步复判**回 `pending|ready`（按 deps/gate 同判定函数；含 legacy 缺 state 项），
 * 保证 `excluded` ↔ `abandoned` 双表示一致（⛔ 只清一半）；
 * - 同 key：title/est/resource/sourceEvidence 以源文档为准；deps 除非已被 `scope_update` 手工调整
 *   （`depsEditedAt`）否则也以源文档为准；声明式 gates/resources 合并（只增不删）。
 *
 * @param {object} scope
 * @param {object} parsed
 * @param {{nowIso?:string, by?:string, stateCtx?:object}} [options] `stateCtx`=复判依赖上下文
 *   （tickets/chains/scopes…；缺省 ⇒ 只按源文档事实+账本事实保守判定）
 * @returns {{added:string[], deferred:Array<{key:string,reason:string}>, changed:Array<{key:string,fields:string[]}>,
 *   undeferred:string[], restored:string[], stateReset:Array<{key:string,oldState:string|null,newState:string}>,
 *   needsReview:string[], sourceChanged:boolean, sha256:string}}
 */
export function applyParsedSourceToScope(scope, parsed, { nowIso = isoOf(Date.now()), by = '', stateCtx = undefined } = {}) {
  const report = { added: [], deferred: [], changed: [], undeferred: [], restored: [], stateReset: [], needsReview: [], sourceChanged: false, sha256: '' }
  if (!isObject(scope) || !isObject(parsed) || parsed.ok !== true || !Array.isArray(parsed.items)) return report
  const stateResetKeys = new Set()
  const sourceItems = new Map()
  for (const row of parsed.items) {
    const key = textOf(row.key)
    if (key !== '' && !sourceItems.has(key)) sourceItems.set(key, row)
  }
  report.sha256 = textOf(parsed.sha256) || textOf(parsed.hash)
  report.sourceChanged = report.sha256 !== textOf(scope.sourceSha256)
  const existing = new Map()
  for (const item of scope.items) existing.set(item.key, item)
  // 同 key 更新（源文档为准）
  for (const [key, source] of sourceItems.entries()) {
    const item = existing.get(key)
    if (item === undefined) continue
    const fields = []
    if (textOf(source.title) !== '' && source.title !== item.title) { item.title = clipText(source.title, SCOPE_LIMITS.title); fields.push('title') }
    const sourceEst = textOf(source.est)
    if (sourceEst !== '' && sourceEst !== (item.est ?? '')) { item.est = clipText(sourceEst, 80); fields.push('est') }
    const sourceResource = textOf(source.resource)
    if (sourceResource !== '' && sourceResource !== (item.resource ?? '')) { item.resource = sourceResource; fields.push('resource') }
    const sourceEvidence = textOf(source.evidencePtr)
    if (sourceEvidence !== '' && sourceEvidence !== (item.sourceEvidence ?? '')) { item.sourceEvidence = clipText(sourceEvidence, 500); fields.push('sourceEvidence') }
    const sourceDeps = uniqueStrings(source.deps)
    const currentDeps = uniqueStrings(item.deps)
    if (JSON.stringify(sourceDeps) !== JSON.stringify(currentDeps)) {
      if (textOf(item.depsEditedAt) === '') { item.deps = sourceDeps; fields.push('deps') }
      // 手工调整过 deps ⇒ 不覆盖（源文档改动只在 report 里提示，不静默改口径）
      else fields.push('deps-source-differs(manual-kept)')
    }
    if (fields.length > 0) {
      item.updatedAt = nowIso
      report.changed.push({ key, fields })
    }
    // 早期环 V：源文档同 key **再现** ⇒ 解除软删 `excluded`（恢复授权入账；
    // 事件 `scope/item-restored` 由工具层落账）。源文档仍缺失的项在下方 removed 分支保持 excluded（不重复标记）。
    if (item.excluded === true) {
      delete item.excluded
      delete item.droppedAt
      delete item.droppedBy
      delete item.droppedReason
      item.updatedAt = nowIso
      report.restored.push(key)
      stateResetKeys.add(key)
    }
    // 之前 deferred（源移除/变更）后同 key 再现 ⇒ 解除
    const before = deferInfoOf(item)
    if (before !== null && (before.reason === SCOPE_REASONS.SOURCE_REMOVED || before.reason === SCOPE_REASONS.SOURCE_CHANGED)) {
      appendUndeferredMarker(item, 'source-returned', nowIso)
      report.undeferred.push(key)
      if (textOf(item.state) === SCOPE_ITEM_PERSISTED_STATE.ABANDONED) stateResetKeys.add(key)
    }
    if (source.needsReview === true) report.needsReview.push(key)
  }
  // 新增 key（自动授权）
  const newKeys = [...sourceItems.keys()].filter(key => !existing.has(key))
  if (newKeys.length > 0) {
    const built = buildItemsFromParsed({ items: newKeys.map(key => sourceItems.get(key)) }, { nowIso })
    for (const item of built) {
      scope.items.push(item)
      report.added.push(item.key)
    }
  }
  // 删除/改 key ⇒ 原 item 保留 + deferred 标记 + 上报
  const removed = [...existing.keys()].filter(key => !sourceItems.has(key))
  const addedTitles = new Map()
  for (const key of report.added) {
    const row = sourceItems.get(key)
    if (row === undefined) continue
    const title = textOf(row.title)
    if (title !== '') addedTitles.set(title, key)
  }
  for (const key of removed) {
    const item = existing.get(key)
    if (item === undefined) continue
    if (textOf(item.ticketId) !== '') continue // 已物化项：票是唯一权威；不改其 note（只在源文档删除时仍上报）
    // 早期环 V [Q14 ⑤]：已被软删（excluded）的项在源文档仍缺失时**保持 excluded**（⛔ 不重复标 deferred 噪音）。
    if (item.excluded === true) continue
    const sameTitle = addedTitles.get(item.title)
    const reason = sameTitle !== undefined ? SCOPE_REASONS.SOURCE_CHANGED : SCOPE_REASONS.SOURCE_REMOVED
    const detail = sameTitle !== undefined ? sameTitle : ''
    const changed = appendDeferredMarker(item, reason, nowIso, detail)
    report.deferred.push({ key, reason, ...(sameTitle !== undefined ? { newKey: sameTitle } : {}), ...(changed ? {} : { alreadyMarked: true }) })
  }
  // 声明式 gates/resources 合并（⛔ 只增不删：不缩范围）
  for (const gate of Array.isArray(parsed.gates) ? parsed.gates : []) {
    const normalized = normalizeGateRow(gate)
    if (normalized === null) continue
    if (!scope.gates.some(row => row.name === normalized.name)) scope.gates.push(normalized)
  }
  for (const resource of uniqueStrings(parsed.resources)) {
    if (!scope.resources.includes(resource)) scope.resources.push(resource)
  }
  // 早期版本 / F9-B R2（追加口径）：restore / undefer 的 `abandoned` 复判 —— 在新项全部入账、gates/resources
  // 合并完成后统一跑一次（依赖查找/门完成度读数与读侧同口径 deriveScopeItemPersistedStateOf）。
  if (stateResetKeys.size > 0) {
    const resetCtx = {
      ...(isObject(stateCtx) ? stateCtx : {}),
      sourceMap: sourceMapOf(parsed),
      sourceAvailable: true,
    }
    for (const key of stateResetKeys) {
      const item = existing.get(key)
      if (!isObject(item)) continue
      const previous = isScopeItemPersistedState(item.state) ? textOf(item.state) : null
      if (previous !== null && previous !== SCOPE_ITEM_PERSISTED_STATE.ABANDONED) continue
      const next = deriveScopeItemPersistedStateOf(scope, item, resetCtx)
      item.state = next
      item.updatedAt = nowIso
      report.stateReset.push({ key, oldState: previous, newState: next })
    }
  }
  scope.sourceSha256 = report.sha256
  if (Number.isFinite(parsed.bytes)) scope.bytes = parsed.bytes
  scope.updatedAt = nowIso
  scope.lastSync = {
    at: nowIso,
    ...(by === '' ? {} : { by }),
    sha256: report.sha256,
    added: report.added,
    deferred: report.deferred.map(row => row.key),
    needsReview: report.needsReview,
  }
  return report
}

// ---------------------------------------------------------------------------
// 投影：票状态 / 资源占用 / 依赖满足 / 暂停静默读数
// ---------------------------------------------------------------------------

/** 票的逻辑六态（兼容旧值；缺失 ⇒ needs_you；与 status-normalize 同口径）。 */
function ticketStatusOf(ticket) {
  if (!isObject(ticket)) return 'needs_you'
  try {
    return fromTicketStatus(ticket.status)
  } catch {
    return 'needs_you'
  }
}

/** item 的证据（票 evidence 与账本 evidence 并集；用于完成判据）。 */
function evidenceOf(ctx, item) {
  const ticket = isObject(ctx?.tickets) && textOf(item?.ticketId) !== '' ? ctx.tickets[textOf(item.ticketId)] : undefined
  const ticketEvidence = isObject(ticket) ? uniqueStrings(ticket.evidence) : []
  const itemEvidence = uniqueStrings(item?.evidence)
  const all = [...ticketEvidence]
  for (const path of itemEvidence) if (!all.includes(path)) all.push(path)
  return { ticketEvidence, itemEvidence, all, nonEmpty: all.length > 0 }
}

/**
 * 资源占用表（**由投影计算，⛔ 不另存**）：resource → 正在 running 的物化项。
 * @param {Array<object>} scopes 归一化 scopes（本 workspace 全部 scope；跨 scope 同资源互斥）
 * @param {object} tickets state.tickets（票唯一权威）
 */
export function resourceOccupancyOf(scopes, tickets) {
  const map = {}
  for (const scope of Array.isArray(scopes) ? scopes : []) {
    for (const item of Array.isArray(scope?.items) ? scope.items : []) {
      const resource = textOf(item?.resource)
      const ticketId = textOf(item?.ticketId)
      if (resource === '' || ticketId === '') continue
      const ticket = isObject(tickets) ? tickets[ticketId] : undefined
      if (ticketStatusOf(ticket) !== 'running') continue
      if (!Array.isArray(map[resource])) map[resource] = []
      map[resource].push({ scopeId: scope.id, key: item.key, ticketId })
    }
  }
  return map
}

/**
 * N-4 R2：链/票的**单一归属占用方**（只读投影扫描；零 IO、fail-soft 永不抛）。
 *
 * 语义（用户 2026-12-01「票和任务链单一scope」）：一个链/票同一时刻只能被**一个** scope 绑定；
 * 归属事实=各 scope 的 `item.chainId` / `item.ticketId` 只读投影（⛔ 不新增 chain.scopeId/ticket.scopeId 持久字段）。
 * 扫描范围=传入的全部 scope 行（**含已归档**：归档不撤销绑定；仅约束新写入，历史绑定不迁移）。
 *
 * @param {Array<object>} scopes scope 行数组（归一化行或账本行均可；只读）
 * @param {'chain'|'ticket'} kind
 * @param {string} id 目标链/票 id
 * @returns {{scopeId:string, itemKey:string, archived:boolean} | null} 首个占用方；无占用 ⇒ null
 */
export function scopeBindingOwnerOf(scopes, kind, id) {
  try {
    if (kind !== 'chain' && kind !== 'ticket') return null
    const field = kind === 'chain' ? 'chainId' : 'ticketId'
    const target = textOf(id)
    if (target === '') return null
    for (const scope of Array.isArray(scopes) ? scopes : []) {
      if (!isObject(scope)) continue
      for (const item of Array.isArray(scope.items) ? scope.items : []) {
        if (!isObject(item)) continue
        if (textOf(item[field]) !== target) continue
        return {
          scopeId: textOf(scope.id),
          itemKey: textOf(item.key),
          archived: scope.archived === true,
        }
      }
    }
    return null
  } catch {
    return null
  }
}

/**
 * N-4 R3（授权 §三 R3-4）：链所属 scope 的**负责会话**（只读投影扫描；零 IO、fail-soft 永不抛）。
 *
 * 语义：链终态触发的里程碑压缩/委托注入目标 = 该链所属 scope 的 `leadSessionId`。
 * 归属事实=各 scope 的 `item.chainId` 只读投影（与 `scopeBindingOwnerOf` 同源，⛔ 不新增
 * `chain.scopeId` 持久字段）；只取**非归档** scope 的 `leadSessionId`（R1 裁定 R-8/R-10：
 * 未归档优先；归档 scope 的 lead 大概率已归档）。
 *
 * tie-break（历史 3 条跨 scope 链，R1 裁定⑤不迁移）：
 *  - 非归档命中恰好 1 个 ⇒ `ok:true`（`scopeId/sessionId`）；
 *  - 0 个 ⇒ `ok:false, code:'scope-lead-not-found'`（调用方回落现状）；
 *  - ≥2 个 ⇒ `ok:false, code:'scope-lead-ambiguous'` + `ambiguous:true`（**⛔ 猜**，回落现状）。
 *
 * @param {Array<object>} scopes scope 行数组（归一化行或账本行均可；只读）
 * @param {string} chainId 目标链 id
 * @returns {{ok:boolean, scopeId:string, sessionId:string, code:string|null,
 *   ambiguous:boolean, considered:Array<{scopeId:string,itemKey:string,sessionId:string,accepted:boolean}>}}
 */
export function scopeLeadOfChainOf(scopes, chainId) {
  const base = { ok: false, scopeId: '', sessionId: '', code: null, ambiguous: false, considered: [] }
  try {
    const target = textOf(chainId)
    if (target === '') return { ...base, code: 'no-chain-id' }
    // R1a：与 `chain-authority.js#effectiveChainOwnerOf` **同一归档/歧义口径**
    // （只取未归档 scope；同 scope 多环 item 天然去重；多 scope 不同 lead ⇒ ambiguous）。
    const bindings = scopeBindingsOfChain({ scopes: Array.isArray(scopes) ? scopes : [] }, { id: target })
    const rows = []
    for (const scope of bindings.live) {
      const sessionId = textOf(scope.leadSessionId)
      if (sessionId === '') continue
      const item = (Array.isArray(scope.items) ? scope.items : [])
        .find((row) => isObject(row) && textOf(row.chainId) === target)
      rows.push({ scopeId: textOf(scope.id), itemKey: textOf(item?.key), sessionId })
    }
    if (rows.length === 0) {
      return { ...base, code: 'scope-lead-not-found', considered: [] }
    }
    const leads = [...new Set(rows.map((row) => row.sessionId))]
    if (leads.length > 1) {
      return {
        ...base,
        code: 'scope-lead-ambiguous',
        ambiguous: true,
        considered: rows.map((row) => ({ ...row, accepted: false })),
      }
    }
    const lead = leads[0]
    return {
      ok: true,
      scopeId: rows[0].scopeId,
      sessionId: lead,
      code: null,
      ambiguous: false,
      considered: rows.map((row) => ({ ...row, accepted: row.sessionId === lead })),
    }
  } catch {
    return { ...base, code: 'internal' }
  }
}

/** 该 item 的 resource 是否空闲（无**其它** running 物化项占用）。 */
function isResourceFreeOf(ctx, scope, item) {
  const resource = textOf(item?.resource)
  if (resource === '') return { free: true, holders: [] }
  const occupancy = isObject(ctx?.occupancy) ? ctx.occupancy : resourceOccupancyOf(ctx?.scopes, ctx?.tickets)
  const holders = (Array.isArray(occupancy[resource]) ? occupancy[resource] : [])
    .filter(row => !(row.scopeId === scope?.id && row.key === item?.key))
  return { free: holders.length === 0, holders }
}

/** 判断 gate 是否满足（lead 用 scope_update 标注 done + evidence）。 */
function gateStateOf(scope, name) {
  const target = textOf(name)
  const gate = (Array.isArray(scope?.gates) ? scope.gates : []).find(row => textOf(row.name) === target)
  if (gate === undefined) return { declared: false, done: false, evidence: [] }
  const evidence = uniqueStrings(gate.evidence)
  const done = textOf(gate.doneAt) !== '' && evidence.length > 0
  return { declared: true, done, doneAt: textOf(gate.doneAt) || undefined, evidence }
}

/** 依赖满足判定（item key / gate:<name> / resource:<name>；全部满足 ⇒ satisfied）。 */
function depsSatisfiedOf(scope, item, ctx) {
  const sourceMap = isObject(ctx?.sourceMap) && ctx.sourceMap instanceof Map ? ctx.sourceMap : new Map()
  const sourceAvailable = ctx?.sourceAvailable !== false
  const itemsByKey = new Map()
  for (const row of Array.isArray(scope?.items) ? scope.items : []) itemsByKey.set(row.key, row)
  const problems = []
  // T-20261206-684：**跨 scope 依赖门（单点）**——未满足的 scope 依赖与 item 依赖同口径进 `problems`
  // ⇒ 复用既有派生链，未物化项派生 blocked（reason `scope-dep-not-done:S-…`）、写侧初值 pending、
  // release 不可放行；⛔ 不另写第二套。已物化项在 `deriveItemView` 的票/链分支直接返回，不经过本函数
  // （在飞工作不因后补依赖被卡死）。
  // `ctx.ignoreScopeDeps:true` 只给「目标是否完成」的谓词用（防脏环递归）；
  // `ctx.scopeDepsBlocked` 由 `deriveScopeView` 单点注入（同一次派生只算一遍）。
  if (ctx?.ignoreScopeDeps !== true) {
    const blocked = Array.isArray(ctx?.scopeDepsBlocked)
      ? ctx.scopeDepsBlocked
      : scopeDependenciesReadingOf(scope, ctx).blockedBy
    for (const row of blocked) {
      const id = textOf(isObject(row) ? row.id : row)
      if (id !== '') problems.push(`scope-dep-not-done:${id}`)
    }
  }
  for (const token of uniqueStrings(item?.deps)) {
    const dep = depTokenOf(token)
    if (dep.kind === 'gate') {
      const gate = gateStateOf(scope, dep.name)
      if (!gate.done) problems.push(`${SCOPE_REASONS.GATE_NOT_DONE}:${dep.name}`)
      continue
    }
    if (dep.kind === 'resource') {
      const occupancy = isObject(ctx?.occupancy) ? ctx.occupancy : resourceOccupancyOf(ctx?.scopes, ctx?.tickets)
      const holders = Array.isArray(occupancy[dep.name]) ? occupancy[dep.name] : []
      if (holders.length > 0) problems.push(`${SCOPE_REASONS.RESOURCE_BUSY}:${dep.name}`)
      continue
    }
    const key = dep.name
    const depItem = itemsByKey.get(key)
    if (depItem === undefined) { problems.push(`${SCOPE_REASONS.DEPS_NOT_DONE}:${key}(unknown)`); continue }
    // 早期环 V [Q14]：软删（excluded）项不可作为可满足依赖（⛔ 不把「已排除」当 done；写路径已拒绝
    // 「被依赖项 drop」，此处为旧账本/外部改动兜底）。
    if (depItem.excluded === true) { problems.push(`${SCOPE_REASONS.DEPS_NOT_DONE}:${key}(${SCOPE_REASONS.EXCLUDED})`); continue }
    if (textOf(depItem.ticketId) !== '') {
      const ticket = isObject(ctx?.tickets) ? ctx.tickets[textOf(depItem.ticketId)] : undefined
      const evidence = evidenceOf(ctx, depItem)
      if (ticketStatusOf(ticket) === 'done' && evidence.nonEmpty) continue
      problems.push(`${SCOPE_REASONS.DEPS_NOT_DONE}:${key}`)
      continue
    }
    // 早期版本 R1：**链绑定依赖**分支——依赖项无 ticketId 且 chainId 非空 ⇒
    // 以链为只读权威投影（与 deriveItemView ①b 同口径 `fromChainStatus`）：链 done ⇒ 依赖满足；
    // 其余状态（running/paused/needs_you/stopped/unknown）与链缺失 ⇒ 不满足，reason 带明确链状态：
    // `deps-not-done:<key>(chain-<status>)`（缺失 ⇒ `(chain-missing)`）。
    // 优先级：ticketId 分支（票=唯一权威）→ chainId → 源文档分支（保持现状不变）；ctx.chains 缺失 ⇒
    // 按链缺失处理（不满足，⛔ 不抛错）。
    if (textOf(depItem.chainId) !== '') {
      const chains = isObject(ctx?.chains) ? ctx.chains : {}
      const chainId = textOf(depItem.chainId)
      const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
      if (chain !== undefined && fromChainStatus(chain) === CHAIN_STATUS.DONE) continue
      const statusLabel = chain === undefined ? 'missing' : fromChainStatus(chain)
      problems.push(`${SCOPE_REASONS.DEPS_NOT_DONE}:${key}(chain-${statusLabel})`)
      continue
    }
    // 无票已完成项：以源文档 ✅/完成时间（source-done）为完成事实（Q2）；源不可读 ⇒ 不能算 done
    if (!sourceAvailable) { problems.push(`${SCOPE_REASONS.DEPS_NOT_DONE}:${key}`); continue }
    const sourceRow = sourceMap.get(key)
    if (isObject(sourceRow) && sourceRow.done === true) continue
    problems.push(`${SCOPE_REASONS.DEPS_NOT_DONE}:${key}`)
  }
  return { satisfied: problems.length === 0, problems }
}

/**
 * 工作区暂停读数（复用 pause-core：用户暂停的 chain/ticket 存在 ⇒ paused）。
 *
 * 早期版本 A6/7 D6：**独立载体扩展**（只读；既有键/语义不变 + 新增 additive 键）——
 * `paused = 既有 paused 行命中原逻辑 || pause carrier 非空（active 或 expired）`；
 * 新增 `carrier`（'paused-rows'|'pause-hold'|'pause-hold-expired'|null）、`hold`（carrier 行摘要）、
 * `longPause`（expired 载体 → 长暂停待 lead 处置）、`expiredAt`。⛔ 不碰 state/不续期/不发事件。
 *
 * @param {object} state
 * @param {number} [nowMs] 判定时刻（缺省 Date.now()；carrier 过期判定用）
 */
export function workspacePauseReading(state, nowMs) {
  const rows = []
  try {
    for (const [id, chain] of Object.entries(isObject(state?.chains) ? state.chains : {})) {
      if (!isObject(chain)) continue
      if (pauseCore.isUserPaused(chain) || pauseCore.hasPauseRequest(chain)) rows.push({ type: 'chain', id })
    }
    for (const [id, ticket] of Object.entries(isObject(state?.tickets) ? state.tickets : {})) {
      if (!isObject(ticket)) continue
      if (pauseCore.isUserPaused(ticket) || pauseCore.hasPauseRequest(ticket)) rows.push({ type: 'ticket', id })
    }
  } catch {
    /* fail-soft */
  }
  const carrierReading = workspacePauseCarrierOf(state, Number.isFinite(nowMs) ? nowMs : Date.now())
  const hasActiveCarrier = carrierReading.active.length > 0
  const hasExpiredCarrier = carrierReading.expired.length > 0
  const carrier = rows.length > 0
    ? 'paused-rows'
    : (hasActiveCarrier ? 'pause-hold' : (hasExpiredCarrier ? 'pause-hold-expired' : null))
  const holdRow = hasActiveCarrier ? carrierReading.active[0] : (hasExpiredCarrier ? carrierReading.longPause : null)
  return {
    paused: rows.length > 0 || hasActiveCarrier || hasExpiredCarrier,
    pausedItems: rows.slice(0, 20),
    count: rows.length,
    carrier,
    hold: holdRow === null || holdRow === undefined
      ? null
      : {
          holdId: holdRow.holdId,
          reason: holdRow.reason,
          createdAt: holdRow.createdAt,
          expiresAt: holdRow.expiresAt,
          expired: hasActiveCarrier ? false : true,
          by: holdRow.by,
        },
    longPause: hasExpiredCarrier ? carrierReading.longPause : null,
    expiredAt: hasExpiredCarrier && carrierReading.longPause !== null ? carrierReading.longPause.expiresAt : null,
  }
}

/** 工作区静默读数（复用 watchdog hold：`state.watchdog.holds` 生效 ⇒ silent / secretary-hold）。 */
export function workspaceSilentReading(state, nowMs) {
  try {
    const holds = activeHoldsOf(state, Number.isFinite(nowMs) ? nowMs : Date.now())
    return { silent: holds.length > 0, holds: holds.map(hold => ({ holdId: hold.holdId, scope: hold.scope, id: hold.id, reason: hold.reason, expiresAt: hold.expiresAt })) }
  } catch {
    return { silent: false, holds: [] }
  }
}

/** 源文档解析结果 → key→item 映射（派生用）。 */
function sourceMapOf(parsed) {
  const map = new Map()
  for (const row of Array.isArray(parsed?.items) ? parsed.items : []) {
    const key = textOf(row.key)
    if (key !== '' && !map.has(key)) map.set(key, row)
  }
  return map
}

// ---------------------------------------------------------------------------
// 派生视图（状态全派生）
// ---------------------------------------------------------------------------

function sourceEntryOf(itemKey, ctx) {
  const sourceMap = ctx?.sourceMap instanceof Map ? ctx.sourceMap : new Map()
  return sourceMap.get(textOf(itemKey))
}

function buildDepTokensOf(item) {
  const itemKeys = []
  const gateDeps = []
  const resourceDeps = []
  for (const token of uniqueStrings(item?.deps)) {
    const dep = depTokenOf(token)
    if (dep.kind === 'key') itemKeys.push(dep.name)
    else if (dep.kind === 'gate') gateDeps.push(dep.name)
    else if (dep.kind === 'resource') resourceDeps.push(dep.name)
  }
  return { itemKeys, gateDeps, resourceDeps }
}

function publicItemOf(item) {
  return {
    key: item.key,
    title: item.title,
    deps: [...item.deps],
    ...(item.resource !== undefined ? { resource: item.resource } : {}),
    ...(item.est !== undefined ? { est: item.est } : {}),
    ...(item.sourceEvidence !== undefined ? { sourceEvidence: item.sourceEvidence } : {}),
    ...(item.route === 'manager' ? { route: 'manager' } : {}),
    ticketId: item.ticketId ?? null,
    chainId: item.chainId ?? null,
    note: typeof item.note === 'string' ? item.note : '',
    // 2026-12-07（authz 记录批 R2 / lead D2）：**始终输出** authz（缺失兜底 suggest）；⛔ 不输出 authzReason
    // （reason 只在 item.note 审计行 + 事件中，避免 item 全链路多字段）。
    authz: isScopeAuthzLevel(item.authz) ? textOf(item.authz) : SCOPE_AUTHZ_DEFAULT,
    // 早期环 V [Q18 ⑨]：item 级「动工前必读上下文指针」（只读回捞；顺序＝读取顺序；旧账本无 ⇒ 不出字段）。
    ...(Array.isArray(item.contextRefs) && item.contextRefs.length > 0 ? { contextRefs: [...item.contextRefs] } : {}),
    // 早期环 V [Q18 ⑩]：bindChain(ringIndex) 精确投影下标（0-based；未给 ⇒ 链级兼容，不出字段）。
    ...(Number.isInteger(item.ringIndex) ? { ringIndex: item.ringIndex } : {}),
    // 早期环 V [Q14]：软删（excluded）留痕（账本保留；30 天保留期后真删；回捞可见/面板灰显）。
    ...(item.excluded === true
      ? {
        excluded: true,
        droppedAt: textOf(item.droppedAt) || null,
        droppedBy: textOf(item.droppedBy) || null,
        droppedReason: textOf(item.droppedReason) || null,
      }
      : {}),
    // 早期版本 A7/7：改绑历史只读回捞（仅存在时出现；旧账本输出逐字不变）。
    ...(Array.isArray(item.bindingsHistory) && item.bindingsHistory.length > 0
      ? { bindingsHistory: item.bindingsHistory.map(row => ({ ...row })) }
      : {}),
  }
}

/**
 * 2026-12-07（authz 记录批 R2 / lead D8）：把 authz 变更写入既有 `item.note`（detail 可见；⛔ 不新增 item 字段）。
 *
 * 格式：`[authz] <old>→<new>｜reason=<用户原话/批准记录>｜by=<session>`（降级 reason 可空）。
 * 仅记录用途：⛔ 不改变任何执行门禁/审批语义。note 上限沿用 `SCOPE_LIMITS.note`（超出裁剪）。
 *
 * @param {object} item 账本 item（原地追加 note）
 * @param {{oldAuthz?:unknown, newAuthz?:unknown, authzReason?:unknown, by?:unknown}} input
 * @returns {{ok:boolean, line?:string, code?:string}}
 */
export function appendScopeItemAuthzNoteOf(item, { oldAuthz, newAuthz, authzReason = '', by = '' } = {}) {
  if (!isObject(item)) return { ok: false, code: 'scope/invalid-item' }
  const oldCode = isScopeAuthzLevel(oldAuthz) ? textOf(oldAuthz) : SCOPE_AUTHZ_DEFAULT
  const newCode = isScopeAuthzLevel(newAuthz) ? textOf(newAuthz) : SCOPE_AUTHZ_DEFAULT
  const line = `[authz] ${oldCode}→${newCode}｜reason=${textOf(authzReason)}｜by=${textOf(by)}`
  const current = typeof item.note === 'string' ? item.note : ''
  item.note = clipText(current === '' ? line : `${current}\n${line}`, SCOPE_LIMITS.note)
  return { ok: true, line }
}

function sourcePublicOf(sourceEntry, { sourceParseOk, sourceAvailable }) {
  if (!sourceAvailable) return { available: false, present: null, done: false }
  if (sourceEntry === undefined) return { available: true, present: false, done: false, ...(sourceParseOk ? {} : { parseOk: false }) }
  return {
    available: true,
    present: true,
    done: sourceEntry.done === true,
    ...(textOf(sourceEntry.statusText) !== '' ? { statusText: textOf(sourceEntry.statusText) } : {}),
    ...(textOf(sourceEntry.completedAt) !== '' ? { completedAt: textOf(sourceEntry.completedAt) } : {}),
    ...(sourceEntry.needsReview === true ? { needsReview: true } : {}),
    ...(sourceEntry.sourceNeedsUser === true ? { sourceNeedsUser: true } : {}),
  }
}

/**
 * 早期版本b / 0.6.41 环1 R1：
 * **①b 链绑定**的只读进度投影（与 `host/chain.js#chainStatus().progress` 同口径：
 * `cursor` = 已完成环数（0-based）、`total` = 计划环数（缺 tasks 时回退 ticketIds）、`remaining` = 未完成环数）。
 * ⛔ 只读投影：不写 item 状态字段、不双写、不加持久字段。
 */
function chainProgressOf(chain) {
  const tasks = Array.isArray(chain?.tasks) ? chain.tasks : []
  const ticketIds = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
  const total = tasks.length > 0 ? tasks.length : ticketIds.length
  const cursor = Number.isInteger(chain?.cursor) && chain.cursor >= 0 ? chain.cursor : 0
  return { cursor, total, remaining: Math.max(0, total - cursor) }
}

/**
 * 早期版本b / 0.6.41 环1 R1：**链状态 → scope item 派生状态**（链级投影）。
 *
 * R5（T-20261205-657）：状态→派生视图的映射**只在本函数调用外置显式表**
 * （`scope-status-map.js#SCOPE_ITEM_VIEW_MAP.chain`，表驱动）；本函数只做「链缺失」前置判定 + 表查询。
 * 表口径：`done ⇒ done`；`paused + 安装门待批 ⇒ needsUser(install-approval-required)`、其余 `paused ⇒ blocked(paused)`；
 * `needs_you ⇒ needsUser(chain-needs-you)`；`abandoned ⇒ deferred(abandoned)`（非阻断 + 只读 abandoned 标记）；
 * `queued/running ⇒ running`。
 * R2 stop/pause 合并后：旧 `stopped` 经 `fromChainStatus` 读归一为 `paused` ⇒ blocked(paused)，
 * ⛔ 不再有 stopped→failed(chain-stopped)（该 reason 仅作历史字典保留，生产不产出）。
 * @returns {{state:string, reason:string|null, abandoned?:true}}
 */
function deriveChainBoundStateOf(chain, chainStatus) {
  if (!isObject(chain)) return { state: 'blocked', reason: SCOPE_REASONS.CHAIN_MISSING }
  const mapped = scopeItemDerivedOf('chain', chain, chainStatus)
  return mapped === null ? { state: 'running', reason: null } : mapped
}

/**
 * 早期版本 Chain A · A4/7：**长期 no-slot** 证据判定（纯函数，读既有 `scope.closure` 落账；
 * ⛔ 不新写 state / 不落 item status / 不加 settings 键）。
 *
 * 长期成立（任一）：
 *  ① closure 记录 `checkedAt` 可解析且 `nowMs - checkedAt >= SCOPE_NO_SLOT_DEFER_MS`（24h），
 * 且其 `itemsLeft` 含本 item key 且 reason/reasons 含 `no-slot`（= 至少 24h 前收口门就观察到它卡在无槽）；
 *  ② **已降级记忆**：closure 记录里该项已被收口门记为 `deferred(no-slot)`（`softDeferred===true` 或
 *     state==='deferred' && reason==='no-slot'）⇒ 继续降级。防止「降级后收口门重写新 checkedAt ⇒ 长期证据
 * 重新归零 ⇒ ready/deferred 每轮振荡 ⇒ 违反 D10 同签名不重发」。
 * closure 缺失/不可解析/不含该 item ⇒ false（保守：保持现盘 ready+no-slot，不误降级）。
 *
 * @param {object} scope 归一化 scope（含可选 closure）
 * @param {string} itemKey
 * @param {number} nowMs
 * @returns {boolean}
 */
function deferredNoSlotLongTermOf(scope, itemKey, nowMs) {
  const closure = isObject(scope?.closure) ? scope.closure : null
  if (closure === null) return false
  const rows = Array.isArray(closure.itemsLeft) ? closure.itemsLeft : []
  const key = textOf(itemKey)
  const row = rows.find((entry) => isObject(entry) && textOf(entry.key) === key)
  if (!isObject(row)) return false
  const reasons = [textOf(row.reason), ...uniqueStrings(row.reasons)]
  const hasNoSlot = reasons.some((reason) => reason === SCOPE_REASONS.NO_SLOT || reason.startsWith(`${SCOPE_REASONS.NO_SLOT}:`))
  if (!hasNoSlot) return false
  if (row.softDeferred === true) return true
  const state = textOf(row.state)
  const reason = textOf(row.reason)
  if (state === 'deferred' && reason === SCOPE_REASONS.NO_SLOT) return true
  const checkedAt = Date.parse(textOf(closure.checkedAt))
  if (!Number.isFinite(checkedAt)) return false
  const now = Number.isFinite(nowMs) ? nowMs : Date.now()
  return now - checkedAt >= SCOPE_NO_SLOT_DEFER_MS
}

/**
 * 早期环 V：**`bindChain(ringIndex)` 按环精确投影**（纯函数）。
 *
 * 口径（规格 `早期证据目录` ⑩）：
 *  - `ringIndex` **0-based**，与 `chain.tasks` 下标一致（报告/工具描述均写明）；
 *  - item 状态按该环派生：环标题 `chain.tasks[i]` + 对应票 `chain.ticketIds[i]` 的票状态；
 *  - **环已 done 但链未终态 ⇒ 该 item 可显示 done**（按环，不按链；如 cursor 已越过该环）；
 *  - 未给 `ringIndex` ⇒ 调用方走既有链级投影（本函数不参与，向后兼容）；
 *  - 越界/链缺失 ⇒ fail-soft blocked（写路径已硬拒绝；⛔ 不猜 done）。
 *  - R5（T-20261205-657）：环票/链状态 → 派生视图查 `scope-status-map.js#SCOPE_ITEM_VIEW_MAP`
 *    （`ring`/`chain` 两个口径），⛔ 本函数不写第二份状态映射。
 *
 * @param {object|undefined} chain 原始链行（state.chains[id]）
 * @param {number} ringIndex 0-based 环下标
 * @param {object} tickets state.tickets（票为唯一权威）
 * @returns {{ok:boolean, total:number, index:number, number:number, title:string, state:string,
 *   reason:string|null, ticketId:string|null, ticketStatus:string|null, ticket?:object}}
 */
function ringProjectionOf(chain, ringIndex, tickets) {
  const tasks = Array.isArray(chain?.tasks) ? chain.tasks : []
  const ticketIds = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
  const total = tasks.length > 0 ? tasks.length : ticketIds.length
  const index = Number.isInteger(ringIndex) ? ringIndex : -1
  const base = { ok: true, total, index, number: index + 1, title: '', state: 'planned', reason: null, ticketId: null, ticketStatus: null }
  if (index < 0 || total <= 0 || index >= total) {
    return { ...base, ok: false, state: 'blocked', reason: SCOPE_REASONS.CHAIN_RING_MISSING }
  }
  const task = isObject(tasks[index]) ? tasks[index] : {}
  const title = textOf(task.title) || textOf(task.task)
  const ticketId = textOf(ticketIds[index]) || ''
  const ticket = ticketId !== '' && isObject(tickets) ? tickets[ticketId] : undefined
  if (isObject(ticket)) {
    const status = ticketStatusOf(ticket)
    // R5（T-20261205-657）：状态→派生视图只查显式表（`scope-status-map.js#SCOPE_ITEM_VIEW_MAP.ring`；
    // ⛔ 此处不再写第二份映射）。旧 stopped 已由 ticketStatusOf/fromTicketStatus 读归一为 paused ⇒ blocked(paused)。
    const mapped = scopeItemDerivedOf('ring', ticket, status)
    if (mapped === null) return { ...base, title, ticketId, ticketStatus: status, ticket, state: 'running', reason: null }
    return {
      ...base,
      title,
      ticketId,
      ticketStatus: status,
      ticket,
      state: mapped.state,
      reason: mapped.reason,
      ...(mapped.abandoned === true ? { abandoned: true } : {}),
    }
  }
  // 无票（lazy 建票尚未发生 / 票被账本归档移除）：按环 cursor + 链状态派生（⛔ 不猜 done 除下列确定性证据）。
  const cursor = Number.isInteger(chain?.cursor) && chain.cursor >= 0 ? chain.cursor : 0
  if (index < cursor) return { ...base, title, ticketId: ticketId || null, state: 'done', reason: null }
  const chainStatus = fromChainStatus(chain)
  // R5：链状态→派生视图只查显式表（`scope-status-map.js#SCOPE_ITEM_VIEW_MAP.chain`）；
  // 表给 running（queued/running）时再按 cursor 位置区分「当前环 running / 未来环 planned」。
  const mapped = scopeItemDerivedOf('chain', chain, chainStatus)
  if (mapped !== null && mapped.state !== 'running') {
    return {
      ...base,
      title,
      ticketId: ticketId || null,
      state: mapped.state,
      reason: mapped.reason,
      ...(mapped.abandoned === true ? { abandoned: true } : {}),
    }
  }
  if (index === cursor) return { ...base, title, ticketId: ticketId || null, state: 'running', reason: null }
  return { ...base, title, ticketId: ticketId || null, state: 'planned', reason: null }
}

// ---------------------------------------------------------------------------
// 早期版本 / F9-B R3
//
// **v2 账本读 `item.state`（持久 5 值）**。
//
// 早期版本 / v1 兼容退役 R2：**读侧 v1（schemaVersion<2/缺失）
// 已在 `storage.js#readStateRaw` 单点 fail-closed** ⇒ 生产派生 ctx.schemaVersion 恒为 2，旧 8 态派生回退
// **不可达**；本文件保留纯函数旧派生仅供 `tools/migrate-v1-v2.mjs` 内部（A16 硬约束：迁移回填依据）与单测，
// ⛔ 不再作为生产读侧兼容分支。
//
// 判定（⛔ 不猜语义/不静默改读法）：
//  - 权威开关 = `ctx.schemaVersion >= 2`（state 账本的 schemaVersion；**v1 账本内遗留/手写 item.state
// 不作判据**——与 早期版本 attempt3「遗留 items[].state 与派生事实相反 ⇒ 必须以派生为准」回归守卫一致；
// 迁移后 v2 账本才切读持久值）；
//  - 单项缺失/非法 `state` ⇒ 该项回退旧派生（v2 混合账本；迁移未跑也不炸）；
//  - `excluded`（软删旧标记）**优先**识别：展示保持旧 `deferred(reason:excluded)`，只补 `persistedState`/
//    `abandoned` 只读标记（B1 R-2 / B2 R-6 跨环不变量）；`state='abandoned'` 与 excluded 双表示只读兼容；
//  - 持久值只决定**生命周期口径**；`reason/gates/evidence/ready/releaseAllowed` 仍按票/链/依赖/源事实派生。
// ---------------------------------------------------------------------------

/** 是否启用 v2 持久 state 读侧权威（账本 schemaVersion >= 2；生产恒 2；缺省/旧账本仅迁移内部纯函数调用）。 */
function persistedItemStateAuthorityOf(ctx) {
  return Number.isInteger(ctx?.schemaVersion) && ctx.schemaVersion >= 2
}

/** item 合法持久 state（非法/缺失 ⇒ null ⇒ dual-read 回退旧派生）。 */
function persistedItemStateOf(item) {
  return isScopeItemPersistedState(item?.state) ? textOf(item.state) : null
}

/**
 * **v2 持久 5 值 × 事实 → 展示口径**（唯一映射；输入旧派生视图，输出只读展示视图）。
 *
 * | 持久 state | 展示 | 说明 |
 * |---|---|---|
 * | `abandoned`（无 excluded） | `deferred(reason:abandoned)` | 非阻断收口、不可 release；`abandoned:true` 标记 |
 * | `abandoned` + `excluded` | 旧 `deferred(reason:excluded)` | **excluded 优先**（软删）；补 `abandoned:true` |
 * | `done` | `done` | 权威：即使票/链/源事实缺失也认完成（证据空仍只读 `evidenceMissing` 告警） |
 * | `running` + 已物化 | 票/链事实派生（`done`/`failed`/`needsUser`/`blocked`/`planned`/`running`） | **跨环契约**：v1 迁移把失败/待处理票也落 running ⇒ ⛔ 静默显示 running；reason 仍为 `ticket-failed`/`ticket-needs-you:*`/`ticket-stopped` 等 |
 * | `running` + 未物化 | `running` | 持久值权威（异常/外部改动兜底；B2 正常写路径不产生） |
 * | `ready` | 旧派生（`ready`/`blocked`/`deferred`/`needsUser`/`done`） | 事实可**降级**（依赖/资源/暂停/源事实 blocker），不升级 |
 * | `pending` | 旧派生；旧派生为 `ready` ⇒ `planned` | pending＝未推进到 ready：事实全满足也只显示待开始（⛔ 不误报可放行） |
 *
 * ⛔ 不改既有输出键语义：仅 v2 命中项追加 `persistedState`/`abandoned` 只读字段；v1/无 state 项**逐字节不变**
 * （早期版本起 v1 读侧已 fail-closed ⇒ 生产不可达；旧派生仅供迁移内部）。
 * @param {object} rawItem 归一化账本 item（含持久 state）
 * @param {object} view 旧派生 item 视图（`deriveItemView` 结果）
 * @param {object} ctx 派生上下文（读 `schemaVersion`）
 * @returns {object} 展示视图（新对象；入参不改）
 */
function applyPersistedItemStateOf(rawItem, view, ctx) {
  if (persistedItemStateAuthorityOf(ctx) !== true) return view
  const persisted = persistedItemStateOf(rawItem)
  if (persisted === null) return view
  const base = { ...view, persistedState: persisted }
  // ① excluded 优先：软删旧标记的展示/收口语义完全保留（dual-read 双表示只读标注）。
  if (rawItem.excluded === true) {
    return persisted === SCOPE_ITEM_PERSISTED_STATE.ABANDONED ? { ...base, abandoned: true } : base
  }
  // ② 显式废弃（需求取消）：非阻断 deferred；未物化/已物化都按持久值权威（B4 才写已物化废弃级联）。
  if (persisted === SCOPE_ITEM_PERSISTED_STATE.ABANDONED) {
    return {
      ...base,
      state: 'deferred',
      reason: SCOPE_REASONS.ABANDONED,
      reasons: [SCOPE_REASONS.ABANDONED],
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      waitState: [],
      abandoned: true,
    }
  }
  // ③ 完成：持久值权威（票/链被归档移除、未物化源项等也不退回 blocked）。
  if (persisted === SCOPE_ITEM_PERSISTED_STATE.DONE) {
    const evidence = Array.isArray(view.evidence) ? view.evidence : []
    return {
      ...base,
      state: 'done',
      reason: null,
      reasons: [],
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      waitState: [],
      ...(evidence.length === 0 ? { evidenceMissing: true } : {}),
    }
  }
  // ④ 进行中：已物化 ⇒ 展示按票/链事实细化（失败/待处理/阻塞可见，⛔ 静默 running）；未物化 ⇒ 持久值权威。
  if (persisted === SCOPE_ITEM_PERSISTED_STATE.RUNNING) {
    if (textOf(rawItem.ticketId) !== '' || textOf(rawItem.chainId) !== '') return base
    return {
      ...base,
      state: 'running',
      reason: null,
      reasons: [],
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      waitState: [],
    }
  }
  // ⑤ 待推进（pending）：旧派生为 ready 也只是「待开始」，⛔ 不显示可放行；其余事实态原样保留。
  if (persisted === SCOPE_ITEM_PERSISTED_STATE.PENDING) {
    if (view.state !== 'ready') return base
    return {
      ...base,
      state: 'planned',
      reason: null,
      reasons: [],
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      waitState: [],
    }
  }
  // ⑥ ready：持久值证明曾被判可放行；当前事实 blocker（依赖/资源/暂停/源漂移/延期…）仍可降级展示。
  return base
}

/**
 * 派生单个 item 的**旧 8 态视图**（唯一旧算法；state/ready/releaseAllowed 都在这里算）。
 * v2 账本由 `applyPersistedItemStateOf` 在结果上按持久 `item.state` 修饰（reason/gates/evidence 仍来自本函数）。
 * @returns {object} JSON-safe item view
 */
function deriveItemView(scope, item, ctx) {
  const nowMs = Number.isFinite(ctx?.nowMs) ? ctx.nowMs : Date.now()
  const tickets = isObject(ctx?.tickets) ? ctx.tickets : {}
  const ticket = textOf(item.ticketId) !== '' ? tickets[textOf(item.ticketId)] : undefined
  const evidence = evidenceOf(ctx, item)
  const { itemKeys: depKeys, gateDeps, resourceDeps } = buildDepTokensOf(item)
  const sourceEntry = sourceEntryOf(item.key, ctx)
  const sourceParseOk = ctx?.sourceParseOk !== false
  const sourceAvailable = ctx?.sourceAvailable !== false
  const gates = {
    depsSatisfied: false,
    resourceFree: true,
    paused: ctx?.paused === true,
    silent: ctx?.silent === true,
    slotFree: !shouldDeferDispatch(ctx?.runningWorkers, ctx?.maxConcurrentWorkers),
  }
  const reasons = []
  const gateReadings = { gateDeps: [], resourceDeps: [], slot: null }
  let state = 'blocked'
  // 早期版本 R2 B8：证据缺失只提示不降级。
  let evidenceMissing = false
  // 早期版本b / R2：abandoned 只读标记（仅物化票分支命中时置 true；不新增持久字段）。
  let abandoned = false
  // ①a 软删（excluded）项（早期环 V）：派生 `deferred(reason:excluded)` ——
  //     **不勾销、不阻断收口、可归档/可回捞**（对齐 deferred(no-slot)）；不可 release/不放行、不参与调度。
  //     ⛔ 不落 item status 字段（状态全派生）；30 天保留期后由里程碑管道真删（`scope/item-purged`）。
  if (item.excluded === true) {
    return {
      ...publicItemOf(item),
      state: 'deferred',
      reason: SCOPE_REASONS.EXCLUDED,
      reasons: [SCOPE_REASONS.EXCLUDED],
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      gates,
      gateReadings,
      evidence: evidence.all,
      ticket: null,
      source: sourcePublicOf(sourceEntry, { sourceParseOk, sourceAvailable }),
      depKeys,
      gateDeps,
      resourceDeps,
      waitState: [],
    }
  }
  // ①b 链绑定项（早期版本b / 0.6.41 环1 R1）：ticketId 空且 chainId 非空 ⇒ 链为只读权威投影。
  // 状态一律派生自链（⛔ 不写 item 状态字段、不双写、不加持久字段）；item view 增只读 `chain` 投影。
  // 插在「① 物化票」前（两者互斥：①b 要求 ticketId 空）。
  // 早期环 V [Q18 ⑩]：item 带 `ringIndex` ⇒ **按环精确投影**（环标题/环状态 + 对应票状态；
  // 环 done 但链未终态 ⇒ item 可显示 done）；未给 ⇒ 既有链级投影（向后兼容）。
  if (textOf(item.ticketId) === '' && textOf(item.chainId) !== '') {
    const boundChains = isObject(ctx?.chains) ? ctx.chains : {}
    const chainId = textOf(item.chainId)
    const chain = isObject(boundChains[chainId]) ? boundChains[chainId] : undefined
    const chainStatus = chain === undefined ? '' : fromChainStatus(chain)
    const ring = Number.isInteger(item.ringIndex) && chain !== undefined
      ? ringProjectionOf(chain, item.ringIndex, tickets)
      : null
    const mapped = ring !== null
      ? { state: ring.state, reason: ring.reason, abandoned: ring.abandoned === true }
      : deriveChainBoundStateOf(chain, chainStatus)
    gates.depsSatisfied = true
    const chainResourceReading = isResourceFreeOf(ctx, scope, item)
    gates.resourceFree = chainResourceReading.free
    if (mapped.reason !== null) reasons.push(mapped.reason)
    return {
      ...publicItemOf(item),
      state: mapped.state,
      reason: reasons[0] ?? null,
      reasons,
      // 早期版本b / R2：abandoned 只读标记须传到 item 视图（`blockingClosureItems` 按 item.abandoned 放行）。
      ...(mapped.abandoned === true ? { abandoned: true } : {}),
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      gates,
      gateReadings,
      evidence: evidence.all,
      ticket: null,
      // 早期环 V [Q18 ⑩]：按环投影的只读明细（仅 ringIndex 绑定项出现；链级兼容项不出字段）。
      ...(ring !== null
        ? {
          ring: {
            index: ring.index,
            number: ring.number,
            total: ring.total,
            title: ring.title,
            text: `${ring.number}/${ring.total}${ring.title === '' ? '' : ` · ${ring.title}`}`,
            ticketId: ring.ticketId || null,
            ticketStatus: ring.ticketStatus || null,
            ok: ring.ok === true,
          },
        }
        : {}),
      chain: {
        id: chainId,
        status: chain === undefined ? null : chainStatus,
        progress: chain === undefined ? null : chainProgressOf(chain),
        ...(ring !== null ? { ringIndex: ring.index } : {}),
      },
      source: sourcePublicOf(sourceEntry, { sourceParseOk, sourceAvailable }),
      depKeys,
      gateDeps,
      resourceDeps,
      waitState: mapped.state === 'blocked' ? reasons : [],
    }
  }
  // ① 物化项：票为唯一权威
  if (textOf(item.ticketId) !== '') {
    const status = ticketStatusOf(ticket)
    gates.depsSatisfied = true
    const resourceReading = isResourceFreeOf(ctx, scope, item)
    gates.resourceFree = resourceReading.free
    if (ticket === undefined) {
      state = 'blocked'
      reasons.push(SCOPE_REASONS.TICKET_MISSING)
    } else {
      // R5（T-20261205-657）：票状态→派生视图只查显式表（`scope-status-map.js#SCOPE_ITEM_VIEW_MAP.ticket`；
      // ⛔ 此处不再写第二份映射）。旧 stopped 已由 ticketStatusOf/fromTicketStatus 读归一为 paused ⇒ blocked(paused)。
      const mapped = scopeItemDerivedOf('ticket', ticket, status)
      if (mapped === null) {
        state = 'running'
      } else {
        state = mapped.state
        if (mapped.reason !== null) reasons.push(mapped.reason)
        if (mapped.abandoned === true) abandoned = true
        // 早期版本 R2 B8：票是唯一状态权威 ⇒ 票 done 即认 item=done；
        // 证据缺失（票 evidence ∪ item.evidence 并集为空）只给 `evidenceMissing:true` 只读警告，
        // ⛔ 不降级 needsUser / 不挂 evidence-missing reason / 不阻断 closureReady 与归档；
        // ⛔ 不伪造 evidence（不改票/不改 item 持久字段）。
        if (state === 'done') evidenceMissing = !evidence.nonEmpty
      }
    }
    return {
      ...publicItemOf(item),
      state,
      reason: reasons[0] ?? null,
      reasons,
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      gates,
      gateReadings,
      evidence: evidence.all,
      // 早期版本 R2 B8：证据缺失只读警告（仅命中时出现；⛔ state 结构不变 —— 派生视图字段）。
      ...(evidenceMissing ? { evidenceMissing: true } : {}),
      ...(abandoned ? { abandoned: true } : {}),
      ticket: ticket === undefined
        ? null
        : {
          id: textOf(ticket.id),
          status: ticketStatusOf(ticket),
          ...(textOf(ticket.needsYouReason) !== '' ? { needsYouReason: textOf(ticket.needsYouReason) } : {}),
        },
      source: sourcePublicOf(sourceEntry, { sourceParseOk, sourceAvailable }),
      depKeys,
      gateDeps,
      resourceDeps,
      waitState: state === 'blocked' ? reasons : [],
    }
  }
  // ② 未物化项：deferred / source 事实 / gates 派生
  const defers = deferInfoOf(item)
  if (defers !== null) {
    return {
      ...publicItemOf(item),
      state: 'deferred',
      reason: defers.reason,
      reasons: [defers.reason],
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      gates,
      gateReadings,
      evidence: evidence.all,
      ticket: null,
      source: sourcePublicOf(sourceEntry, { sourceParseOk, sourceAvailable }),
      depKeys,
      gateDeps,
      resourceDeps,
      waitState: [],
    }
  }
  if (scope.archived === true) {
    return {
      ...publicItemOf(item),
      state: 'planned',
      reason: SCOPE_REASONS.SCOPE_INACTIVE,
      reasons: [SCOPE_REASONS.SCOPE_INACTIVE],
      ready: false,
      releaseAllowed: false,
      releaseBlockedBy: [],
      gates,
      gateReadings,
      evidence: evidence.all,
      ticket: null,
      source: sourcePublicOf(sourceEntry, { sourceParseOk, sourceAvailable }),
      depKeys,
      gateDeps,
      resourceDeps,
      waitState: [],
    }
  }
  // 依赖/资源/暂停/静默（全部可读事实；⛔ 不询问人）
  const deps = depsSatisfiedOf(scope, item, ctx)
  gates.depsSatisfied = deps.satisfied
  if (!deps.satisfied) reasons.push(...deps.problems)
  for (const name of gateDeps) {
    const gate = gateStateOf(scope, name)
    gateReadings.gateDeps.push({ name, declared: gate.declared, done: gate.done, ...(gate.evidence.length > 0 ? { evidence: gate.evidence } : {}) })
  }
  const resourceReading = isResourceFreeOf(ctx, scope, item)
  gates.resourceFree = resourceReading.free
  for (const name of resourceDeps) {
    const holders = isObject(ctx?.occupancy) ? (ctx.occupancy[name] ?? []) : []
    gateReadings.resourceDeps.push({ name, free: holders.length === 0, holders: holders.length })
  }
  if (!gates.resourceFree) reasons.push(`${SCOPE_REASONS.RESOURCE_BUSY}:${textOf(item.resource)}`)
  if (gates.paused) reasons.push(SCOPE_REASONS.PAUSED)
  if (gates.silent) reasons.push(SCOPE_REASONS.SILENT)
  // source 事实（仅无票；源文档为授权来源）
  if (!sourceAvailable) {
    state = 'blocked'
    reasons.unshift(SCOPE_REASONS.SOURCE_UNAVAILABLE)
  } else if (sourceParseOk && ctx?.sourceBacked === true && sourceEntry === undefined) {
    // 账本项已不在源文档（尚未 sync）⇒ 显示漂移；⛔ 不猜它 ready
    state = 'blocked'
    reasons.unshift(SCOPE_REASONS.SOURCE_DRIFTED)
  } else if (sourceEntry !== undefined && sourceEntry.done === true) {
    state = 'done'
  } else if (sourceEntry !== undefined && sourceEntry.needsReview === true) {
    state = 'needsUser'
    reasons.unshift(SCOPE_REASONS.SOURCE_NEEDS_REVIEW)
  } else if (sourceEntry !== undefined && sourceEntry.sourceNeedsUser === true) {
    state = 'needsUser'
    reasons.unshift(SCOPE_REASONS.SOURCE_NEEDS_YOU)
  } else if (reasons.length > 0) {
    state = 'blocked'
  } else {
    state = 'ready'
    if (!gates.slotFree) reasons.push(SCOPE_REASONS.NO_SLOT)
  }
  // 早期版本 A4/7：长期 no-slot 纯派生降级 —— 本应 ready 但并发槽仍被占（gates.slotFree=false）且
  // closure 落账已证明「长期」（≥24h 或已降级记忆）⇒ state='deferred'、reason='no-slot'。
  // ⛔ 不落 item status 字段；slotFree 恢复后本分支不命中 ⇒ 同派生立即回 ready（可回捞/自动恢复）。
  let deferredNoSlot = false
  if (state === 'ready' && gates.slotFree === false && deferredNoSlotLongTermOf(scope, item.key, nowMs)) {
    state = 'deferred'
    reasons.length = 0
    reasons.push(SCOPE_REASONS.NO_SLOT)
    deferredNoSlot = true
  }
  gateReadings.slot = { running: Number.isFinite(ctx?.runningWorkers) ? ctx.runningWorkers : 0, limit: Number.isFinite(ctx?.maxConcurrentWorkers) ? ctx.maxConcurrentWorkers : null }
  return {
    ...publicItemOf(item),
    state,
    reason: reasons[0] ?? null,
    reasons,
    ready: state === 'ready',
    releaseAllowed: state === 'ready' && gates.slotFree,
    releaseBlockedBy: state === 'ready' && !gates.slotFree ? [SCOPE_REASONS.NO_SLOT] : [],
    // 早期版本 A4/7 [D13] 只读语义标记（仅命中时出现；默认全量字节基线不含 ⇒ 不影响既往输出）：
    //  - deferredNoSlot=true ⇒ 长期 no-slot 派生的 deferred（收口门/归档按此识别 soft deferred）。
    ...(deferredNoSlot ? { deferredNoSlot: true } : {}),
    gates,
    gateReadings,
    evidence: evidence.all,
    ticket: null,
    source: sourcePublicOf(sourceEntry, { sourceParseOk, sourceAvailable }),
    depKeys,
    gateDeps,
    resourceDeps,
    waitState: state === 'blocked' ? reasons : [],
  }
}

/** 依赖树（父 -> 子；只用 item-key 依赖；gate/resource 伪依赖不进树）。 */
function buildDependencyTree(view) {
  const items = Array.isArray(view?.items) ? view.items : []
  const byKey = new Map(items.map(item => [item.key, item]))
  const childrenOf = new Map()
  const isChild = new Set()
  for (const item of items) {
    for (const key of item.depKeys ?? []) {
      if (!byKey.has(key)) continue
      if (!childrenOf.has(key)) childrenOf.set(key, [])
      childrenOf.get(key).push(item.key)
      isChild.add(item.key)
    }
  }
  const roots = items.filter(item => !isChild.has(item.key))
  const lines = []
  const visited = new Set()
  const walk = (key, depth) => {
    if (visited.has(key) || depth > 50) return
    visited.add(key)
    const item = byKey.get(key)
    if (item === undefined) return
    lines.push({ key, depth, title: item.title, state: item.state, reason: item.reason })
    const children = Array.isArray(childrenOf.get(key)) ? [...childrenOf.get(key)] : []
    children.sort((left, right) => items.findIndex(row => row.key === left) - items.findIndex(row => row.key === right))
    for (const child of children) walk(child, depth + 1)
  }
  for (const root of roots) walk(root.key, 0)
  // 兜底：环（校验应已拒绝，但旧账本/损坏数据不吞项）
  for (const item of items) if (!visited.has(item.key)) walk(item.key, 0)
  return lines
}

/** 依赖树箭头文本（如 `A4 -> A5 -> A6 -> {A7, B3 -> B4, C3}`；根分行）。 */
function buildDependencyText(view) {
  const items = Array.isArray(view?.items) ? view.items : []
  const byKey = new Map(items.map(item => [item.key, item]))
  const childrenOf = new Map()
  const isChild = new Set()
  for (const item of items) {
    for (const key of item.depKeys ?? []) {
      if (!byKey.has(key)) continue
      if (!childrenOf.has(key)) childrenOf.set(key, [])
      childrenOf.get(key).push(item.key)
      isChild.add(item.key)
    }
  }
  const format = (key) => {
    const children = (childrenOf.get(key) ?? [])
      .slice()
      .sort((left, right) => items.findIndex(row => row.key === left) - items.findIndex(row => row.key === right))
    if (children.length === 0) return key
    if (children.length === 1) return `${key} → ${format(children[0])}`
    return `${key} → {${children.map(child => format(child)).join(', ')}}`
  }
  const roots = items.filter(item => !isChild.has(item.key)).map(item => item.key)
  const parts = roots.map(root => format(root))
  // 环兜底（正常不会出现）
  for (const item of items) if (!roots.includes(item.key) && !parts.some(part => part.includes(item.key))) parts.push(format(item.key))
  return parts.join('\n')
}

/**
 * 派生整个 scope 视图（状态 + 阻塞原因 + 依赖树 + 进度 + source drift）。
 *
 * @param {object} scope 归一化 scope
 * @param {object} ctx
 * @param {number} [ctx.nowMs]
 * @param {object} [ctx.tickets] state.tickets
 * @param {object} [ctx.chains] state.chains（早期版本b R1：①b 链绑定投影；缺省 {} ⇒ 绑定项 blocked(chain-missing)）
 * @param {Array<object>} [ctx.scopes] 本 workspace 全部 scope（资源占用跨 scope）
 * @param {object} [ctx.sources] scopeId -> 解析结果 `{ok, parsed}`（driver/list 注入；缺省 ⇒ 源不可用）
 * @param {boolean} [ctx.paused] workspace 暂停读数
 * @param {boolean} [ctx.silent] workspace 静默读数
 * @param {number} [ctx.runningWorkers]
 * @param {number} [ctx.maxConcurrentWorkers]
 * @param {number} [ctx.schemaVersion] 账本 schemaVersion（生产恒 2；<2/缺省仅迁移内部旧派生/单测）
 */
export function deriveScopeView(scope, ctx = {}) {
  const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now()
  const scopes = Array.isArray(ctx.scopes) ? ctx.scopes : [scope]
  const occupancy = isObject(ctx.occupancy) ? ctx.occupancy : resourceOccupancyOf(scopes, ctx.tickets)
  const sourceInfo = isObject(ctx.sources) ? ctx.sources[scope.id] : undefined
  const sourceParseOk = sourceInfo === undefined ? true : sourceInfo?.ok === true
  const sourceAvailable = sourceInfo === undefined
    ? scope.sourcePath === ''
    : sourceInfo?.ok === true
  const parsed = sourceInfo?.ok === true ? sourceInfo.parsed : undefined
  const sourceMap = sourceMapOf(parsed)
  // T-20261206-684：跨 scope 依赖只读投影（仅 dependsOn 非空时才真正计算 ⇒ 旧账本零成本、输出逐字不变）。
  // `ignoreScopeDeps:true` 是「完成谓词」专用开关：不投影 blockedBy、不向 item 注入 scope 门槛。
  const scopeDeps = ctx.ignoreScopeDeps === true
    ? { dependsOn: [], blockedBy: [], satisfied: true }
    : scopeDependenciesReadingOf(scope, ctx)
  const itemCtx = {
    ...ctx,
    occupancy,
    sourceMap,
    sourceParseOk,
    sourceAvailable,
    sourceBacked: scope.sourcePath !== '',
    scopes,
    // item 级判定只读本视图已算好的阻塞集（⛔ 每个 item 重算一遍）；完成谓词路径显式跳过。
    scopeDepsBlocked: scopeDeps.blockedBy,
    ignoreScopeDeps: ctx.ignoreScopeDeps === true,
  }
  const items = scope.items.map((rawItem) => applyPersistedItemStateOf(rawItem, deriveItemView(scope, rawItem, itemCtx), itemCtx))
  let counts = {
    total: items.length,
    planned: 0,
    blocked: 0,
    ready: 0,
    running: 0,
    done: 0,
    failed: 0,
    deferred: 0,
    needsUser: 0,
    sourceDone: 0,
    materialized: 0,
  }
  for (const item of items) {
    if (counts[item.state] !== undefined) counts[item.state] += 1
    if (item.source?.done === true) counts.sourceDone += 1
    if (item.ticketId !== null) counts.materialized += 1
  }
  // 早期版本 R6：归档 scope 显示**归档时冻结快照**，
  // 而非重新派生（item 绑定链被账本归档移除 ⇒ 投影失效会把 6/6 done 退化成 1/6）。
  // 旧归档行无快照 ⇒ null（保持旧派生行为；报告声明兼容面）。
  const archivedSnapshot = archivedSnapshotOf(scope)
  if (archivedSnapshot !== null) {
    for (const item of items) {
      const frozen = archivedSnapshot.itemOf(item.key)
      if (frozen === undefined) continue
      item.state = frozen.state
      item.reason = frozen.reason
      item.reasons = [...frozen.reasons]
      item.ready = false
      item.releaseAllowed = false
      item.releaseBlockedBy = []
      item.waitState = frozen.state === 'blocked' ? [...frozen.reasons] : []
      // 早期版本 A4/7 [D13]：归档冻结快照里 deferred(no-slot) 项保持可识别的只读标记（回捞口径同源）。
      if (frozen.state === 'deferred' && textOf(frozen.reason) === SCOPE_REASONS.NO_SLOT) item.deferredNoSlot = true
      // 早期环 V [Q14 ③]：冻结快照里记录 excluded 标记（归档后可回捞；不阻断收口）。
      if (frozen.excluded === true) {
        item.excluded = true
        if (textOf(frozen.droppedReason) !== '') item.droppedReason = textOf(frozen.droppedReason)
      }
      // T-4（KI-01）：冻结快照里记录 abandoned 标记 —— 归档后票/链投影被账本归档移除时，
      // 读侧不再能凭票状态派生 `abandoned` ⇒ 必须从快照回填（否则回放显示 deferred(reason:abandoned)
      // 却丢「已废弃」标记，abandonedKeys/abandonedCount 也一并丢失）。
      if (frozen.abandoned === true) item.abandoned = true
    }
    counts = {
      total: archivedSnapshot.counts.total,
      planned: 0,
      blocked: 0,
      ready: 0,
      running: 0,
      done: 0,
      failed: 0,
      deferred: 0,
      needsUser: 0,
      sourceDone: 0,
      materialized: 0,
      ...archivedSnapshot.counts,
    }
  }
  const sourceDrift = (() => {
    if (scope.sourcePath === '') return null
    if (sourceInfo === undefined) return { available: false, checked: false, reason: 'source-not-read' }
    if (sourceInfo.ok !== true) return { available: false, checked: true, code: sourceInfo.code, message: sourceInfo.message }
    const parsedKeys = [...sourceMap.keys()]
    const ledgerKeys = scope.items.map(item => item.key)
    return {
      available: true,
      checked: true,
      sha256: parsed.sha256 ?? parsed.hash ?? '',
      ledgerSha256: scope.sourceSha256,
      changed: (parsed.sha256 ?? parsed.hash ?? '') !== scope.sourceSha256,
      added: parsedKeys.filter(key => !ledgerKeys.includes(key)),
      removed: ledgerKeys.filter(key => !parsedKeys.includes(key)),
      needsReview: Array.isArray(parsed.needsReview) ? parsed.needsReview : [],
      diagnostics: Array.isArray(parsed.diagnostics) ? parsed.diagnostics : [],
      bytes: parsed.bytes,
      sections: Array.isArray(parsed.sections) ? parsed.sections : [],
    }
  })()
  const tree = buildDependencyTree({ items })
  // 早期版本 A4/7：收口口径 = **阻断项=0**（不再是「items 全 done」）：
  // 阻断项 = 非 done 且非长期 no-slot 派生 deferred(no-slot) 的项；既有 deferred(source-removed/changed)、
  // failed/needsUser/blocked/running/ready 等**仍阻断**。deferred(no-slot) = 不勾销但可归档（可回捞）。
  // 早期环 V [Q14 ③]：软删 excluded 项**非阻断**（对齐 deferred(no-slot)：不勾销、可归档、可回捞）。
  // 早期版本 / F9-B R3 [B3-3]：v2 持久 `state='abandoned'`（显式废弃）**非阻断**（对齐 excluded/no-slot）。
  const blockingClosureItems = items.filter((item) => item.state !== 'done' && item.deferredNoSlot !== true && item.excluded !== true && item.abandoned !== true)
  const deferredNoSlotItems = items.filter((item) => item.deferredNoSlot === true)
  const excludedItems = items.filter((item) => item.excluded === true)
  // 早期版本 / F9-B R3：显式废弃（无 excluded 软删标记）单列只读键；与 excluded 双表示分开（excluded 优先）。
  const abandonedItems = items.filter((item) => item.abandoned === true && item.excluded !== true)
  // 早期版本 R2 B8：证据缺失只读告警键（票已 done 即认；命中时才出现 ⇒ 默认字节基线不回归）。
  const evidenceMissingItems = items.filter((item) => item.evidenceMissing === true)
  const progress = archivedSnapshot !== null
    ? { ...archivedSnapshot.progress }
    : {
      total: counts.total,
      done: counts.done,
      ratio: counts.total === 0 ? 0 : counts.done / counts.total,
      text: `${counts.done}/${counts.total}`,
    }
  return {
    id: scope.id,
    title: scope.title,
    sourcePath: scope.sourcePath,
    sourceSha256: scope.sourceSha256,
    // C2 / 2026-12-01（scope 三件套）：只读投影（仅声明时出现 ⇒ 旧账本/默认输出逐字不回归）。
    ...(textOf(scope.summary) === '' ? {} : { summary: textOf(scope.summary) }),
    ...(isObject(scope.acceptance) ? { acceptance: JSON.parse(JSON.stringify(scope.acceptance)) } : {}),
    ...(isObject(scope.deliverable) ? { deliverable: JSON.parse(JSON.stringify(scope.deliverable)) } : {}),
    ...(isObject(scope.ctx) ? { ctx: JSON.parse(JSON.stringify(scope.ctx)) } : {}),
    // C4 / 2026-12-01（scope 三件套）：Q12 收口裁决只读投影（仅声明时出现 ⇒ 旧账本输出逐字不回归）。
    ...(isObject(scope.review) ? { review: JSON.parse(JSON.stringify(scope.review)) } : {}),
    // N-4 R2：scope 单一负责会话只读投影（仅写入了该字段的 scope 才出现 ⇒ 旧账本输出逐字不变）。
    ...(textOf(scope.leadSessionId) !== '' ? { leadSessionId: textOf(scope.leadSessionId) } : {}),
    // T-20261206-684：跨 scope 依赖只读投影（仅 `dependsOn` 非空时出现 ⇒ 旧账本/默认输出逐字不回归）。
    // ⛔ 不改 counts/progress/closureReady：依赖门只影响 item 能否 ready/release，不改「收口」定义。
    ...(scopeDeps.dependsOn.length === 0
      ? {}
      : {
        dependsOn: [...scopeDeps.dependsOn],
        blockedBy: scopeDeps.blockedBy.map((row) => textOf(row?.id)).filter((id) => id !== ''),
        depsSatisfied: scopeDeps.satisfied === true,
      }),
    ...(Number.isFinite(scope.bytes) ? { bytes: scope.bytes } : {}),
    archived: scope.archived === true,
    // 早期版本 R6 [N6-追加]：归档冻结快照只读投影（progressFrozen=true 时 progress/counts/closureReady 取自快照）。
    ...(archivedSnapshot !== null
      ? { archivedProgress: { ...archivedSnapshot.progress }, archivedCounts: { ...counts }, progressFrozen: true }
      : (scope.archived === true ? { progressFrozen: false } : {})),
    // 早期版本 / 0.6.45 环1：归档元数据只读投影（scope_list/面板可查；旧 archived 行无元数据 ⇒ 空串）。
    ...(scope.archived === true
      ? {
        archivedAt: textOf(scope.archivedAt),
        archivedBy: textOf(scope.archivedBy),
        ...(textOf(scope.archivedNote) !== '' ? { archivedNote: textOf(scope.archivedNote) } : {}),
      }
      : {}),
    createdAt: scope.createdAt,
    updatedAt: scope.updatedAt,
    items,
    counts,
    progress,
    readyKeys: items.filter(item => item.state === 'ready').map(item => item.key),
    blockedKeys: items.filter(item => item.state === 'blocked').map(item => item.key),
    needsUserKeys: items.filter(item => item.state === 'needsUser').map(item => item.key),
    deferredKeys: items.filter(item => item.state === 'deferred').map(item => item.key),
    dependencyTree: tree,
    dependencyText: buildDependencyText({ items }),
    sourceDrift,
    // 早期版本 A4/7 [D13]：closureReady 改「阻断项=0」（done 或仅 deferred(no-slot)）；归档快照沿用冻结值。
    closureReady: archivedSnapshot !== null
      ? archivedSnapshot.closureReady === true
      : (counts.total > 0 && blockingClosureItems.length === 0),
    // 只读明细（仅命中时出现；默认全量字节基线不含 ⇒ D12 默认输出不回归）。
    ...(deferredNoSlotItems.length > 0
      ? {
        deferredNoSlotKeys: deferredNoSlotItems.map(item => item.key),
        blockingClosureKeys: blockingClosureItems.map(item => item.key),
      }
      : {}),
    // 早期版本 R2 B8：done 但证据缺失的 item 只读告警键（不阻断收口；仅命中时出现）。
    ...(evidenceMissingItems.length > 0 ? { evidenceMissingKeys: evidenceMissingItems.map(item => item.key) } : {}),
    // 早期环 V [Q14 ③]：`scope_list` 投影加 excludedKeys/excludedCount（软删项：不勾销/非阻断/可回捞；
    // 仅命中时出现 ⇒ 旧账本/默认输出字节不回归）。
    ...(excludedItems.length > 0
      ? { excludedKeys: excludedItems.map(item => item.key), excludedCount: excludedItems.length }
      : {}),
    // 早期版本 / F9-B R3：显式废弃项只读投影（v2 命中才出现；非阻断收口/不可 release/可在「已废弃」折叠区展示）。
    ...(abandonedItems.length > 0
      ? { abandonedKeys: abandonedItems.map(item => item.key), abandonedCount: abandonedItems.length }
      : {}),
  }
}

/** scope 简报（list 全量时每 scope 一行；不含 items 全量）。 */
export function scopeSummaryOf(view) {
  return {
    id: view.id,
    title: view.title,
    sourcePath: view.sourcePath,
    // C2 / 2026-12-01（scope 三件套）：简报只读投影（仅声明时出现）。
    ...(textOf(view.summary) === '' ? {} : { summary: textOf(view.summary) }),
    ...(isObject(view.acceptance) ? { acceptance: JSON.parse(JSON.stringify(view.acceptance)) } : {}),
    ...(isObject(view.deliverable) ? { deliverable: JSON.parse(JSON.stringify(view.deliverable)) } : {}),
    ...(isObject(view.ctx) ? { ctx: JSON.parse(JSON.stringify(view.ctx)) } : {}),
    // C4 / 2026-12-01（scope 三件套）：Q12 收口裁决随简报返回（仅声明时出现 ⇒ 旧账本逐字不回归）。
    ...(isObject(view.review) ? { review: JSON.parse(JSON.stringify(view.review)) } : {}),
    // N-4 R2：负责会话随简报返回（仅命中时出现 ⇒ 旧账本逐字不变）。
    ...(textOf(view.leadSessionId) !== '' ? { leadSessionId: textOf(view.leadSessionId) } : {}),
    // T-20261206-684：跨 scope 依赖随简报返回（仅 dependsOn 非空时出现 ⇒ 旧账本逐字不变）。
    ...(Array.isArray(view.dependsOn) && view.dependsOn.length > 0
      ? {
        dependsOn: [...view.dependsOn],
        blockedBy: Array.isArray(view.blockedBy) ? [...view.blockedBy] : [],
        depsSatisfied: view.depsSatisfied === true,
      }
      : {}),
    progress: view.progress,
    counts: view.counts,
    // 早期版本 R6 [N6-追加]：归档 scope 冻结快照标记随简报返回（列表可读 progressFrozen）。
    ...(view.progressFrozen === true ? { progressFrozen: true, archivedProgress: view.archivedProgress } : {}),
    readyKeys: view.readyKeys,
    blockedKeys: view.blockedKeys,
    needsUserKeys: view.needsUserKeys,
    deferredKeys: view.deferredKeys,
    // 早期环 V [Q14 ③]：软删（excluded）项随简报返回（仅命中时出现；可回捞/非阻断）。
    ...(Array.isArray(view.excludedKeys) && view.excludedKeys.length > 0
      ? { excludedKeys: [...view.excludedKeys], excludedCount: view.excludedKeys.length }
      : {}),
    // 早期版本 / F9-B R3：显式废弃（abandoned）项随简报返回（仅命中时出现；非阻断/不可 release）。
    ...(Array.isArray(view.abandonedKeys) && view.abandonedKeys.length > 0
      ? { abandonedKeys: [...view.abandonedKeys], abandonedCount: view.abandonedKeys.length }
      : {}),
    // 早期版本 R2 B8：done 但缺证据的告警键随简报返回（仅命中时出现）。
    ...(Array.isArray(view.evidenceMissingKeys) && view.evidenceMissingKeys.length > 0
      ? { evidenceMissingKeys: [...view.evidenceMissingKeys] }
      : {}),
    dependencyText: view.dependencyText,
    closureReady: view.closureReady,
    // 早期版本 / 0.6.45 环1：归档标记随简报返回（scope_list 省略 id 时仍可见 archived；默认列出不隐藏）。
    archived: view.archived === true,
    ...(view.archived === true
      ? {
        archivedAt: textOf(view.archivedAt),
        archivedBy: textOf(view.archivedBy),
        ...(textOf(view.archivedNote) !== '' ? { archivedNote: textOf(view.archivedNote) } : {}),
      }
      : {}),
    ...(view.sourceDrift !== null ? { sourceDrift: { changed: view.sourceDrift.changed, available: view.sourceDrift.available, added: view.sourceDrift.added, removed: view.sourceDrift.removed, needsReview: view.sourceDrift.needsReview } } : {}),
  }
}

// ---------------------------------------------------------------------------
// T-20261206-684：门开一行（跨 scope 依赖门打开的**一次性通知**；A-lite 只通知、⛔ 不自动建链/开工）
// ---------------------------------------------------------------------------

/** 门开通知幂等键（逐字：`SCOPE-READY:<依赖方>:<被打开的依赖>`；⛔ 加 I5: 前缀）。 */
export function scopeReadyNoticeKeyOf(dependentScopeId, openingScopeId) {
  return `SCOPE-READY:${textOf(dependentScopeId)}:${textOf(openingScopeId)}`
}

/** 全账本预扫：同 key 是否已成功投递过（`chain.injections[key]` 成功记录；只读、⛔ 零写入）。 */
function scopeReadyAlreadySentOf(state, key) {
  const chains = isObject(state?.chains) ? state.chains : {}
  for (const chain of Object.values(chains)) {
    if (!isObject(chain) || !isObject(chain.injections)) continue
    const record = chain.injections[key]
    if (isObject(record) && (record.ok === true || record.status === 'sent')) return true
  }
  return false
}

/**
 * 门开一行**扫描**（纯函数；只读 state、零写入、永不抛、不递归）。
 *
 * 触发语义：`chainId` 的链终态=`done` 且其 `chain.scopeId` 指向的 scope **收口完成**
 * （`closureReady`；链 done 只是触发事件，不是完成判据）⇒ 对**直接依赖**它的每个 scope 各产出一条通知。
 * 多依赖：只有该 scope 的 `blockedBy` 清空（所有依赖都完成）才通知；因此 S-B 只在**最后一个**依赖完成时收到一条。
 *
 * 关键口径（R1-review §4.2）：
 *  - 目标完成谓词走 `ignoreScopeDeps:true`（防脏环递归；正常环在建/改时已拒绝）；
 *  - 归档 / 无 lead ⇒ 逐条可见 skip（⛔ 不回落工作区 lead/秘书）；
 *  - 跨链重复：预扫全账本 `chain.injections[key]` 成功记录（读侧、零写入）⇒ `already-sent`；
 *  - 源文档由调用方预读注入 `sources`（缺源 ⇒ 目标按未完成，fail-closed）。
 *
 * @param {object} state `storage.readState()` 视图
 * @param {{chainId?:string, sources?:object, nowMs?:number}} [options]
 * @returns {{notices:Array<{dependentScopeId:string, openingScopeId:string, leadSessionId:string, key:string}>,
 *   skipped:Array<{scopeId:string, reason:string}>}}
 */
export function scopeReadyNoticesOf(state, options = {}) {
  const notices = []
  const skipped = []
  try {
    const i = isObject(options) ? options : {}
    const doc = isObject(state) ? state : {}
    const chainId = textOf(i.chainId)
    const chain = chainId !== '' && isObject(doc.chains) ? doc.chains[chainId] : undefined
    if (!isObject(chain)) {
      skipped.push({ scopeId: '', reason: 'chain-missing' })
      return { notices, skipped }
    }
    if (fromChainStatus(chain) !== CHAIN_STATUS.DONE) {
      skipped.push({ scopeId: '', reason: 'chain-not-done' })
      return { notices, skipped }
    }
    const openingScopeId = textOf(chain.scopeId)
    if (openingScopeId === '') {
      skipped.push({ scopeId: '', reason: 'chain-unbound' })
      return { notices, skipped }
    }
    const scopesList = normalizeScopes(doc)
    const opening = findScopeById(scopesList, openingScopeId)
    if (opening === undefined) {
      skipped.push({ scopeId: openingScopeId, reason: 'scope-missing' })
      return { notices, skipped }
    }
    const ctx = {
      nowMs: Number.isFinite(i.nowMs) ? i.nowMs : Date.now(),
      tickets: isObject(doc.tickets) ? doc.tickets : {},
      chains: isObject(doc.chains) ? doc.chains : {},
      scopes: scopesList,
      sources: isObject(i.sources) ? i.sources : {},
      ...(Number.isInteger(doc.schemaVersion) ? { schemaVersion: doc.schemaVersion } : {}),
    }
    const openingView = deriveScopeView(opening, { ...ctx, ignoreScopeDeps: true })
    if (openingView.closureReady !== true) {
      skipped.push({ scopeId: openingScopeId, reason: 'opening-not-closed' })
      return { notices, skipped }
    }
    for (const dependent of scopesList) {
      if (!isObject(dependent)) continue
      const dependentScopeId = textOf(dependent.id)
      if (dependentScopeId === '' || dependentScopeId === openingScopeId) continue
      const deps = uniqueStrings(dependent.dependsOn).map((value) => textOf(value).trim())
      if (!deps.includes(openingScopeId)) continue
      if (dependent.archived === true) {
        skipped.push({ scopeId: dependentScopeId, reason: 'archived' })
        continue
      }
      const reading = scopeDependenciesReadingOf(dependent, ctx)
      if (reading.blockedBy.length > 0) {
        skipped.push({ scopeId: dependentScopeId, reason: `waiting-scope-dep:${reading.blockedBy.map((row) => textOf(row?.id)).join(',')}` })
        continue
      }
      const leadSessionId = textOf(dependent.leadSessionId)
      if (leadSessionId === '') {
        skipped.push({ scopeId: dependentScopeId, reason: 'scope-ready-no-lead' })
        continue
      }
      const key = scopeReadyNoticeKeyOf(dependentScopeId, openingScopeId)
      if (scopeReadyAlreadySentOf(doc, key)) {
        skipped.push({ scopeId: dependentScopeId, reason: 'already-sent' })
        continue
      }
      notices.push({ dependentScopeId, openingScopeId, leadSessionId, key })
    }
    return { notices, skipped }
  } catch {
    return { notices, skipped }
  }
}

// ---------------------------------------------------------------------------
// 手动放行：建票输入 / 事件（唯一建票入口 = `superagent_scope_release`）
// ---------------------------------------------------------------------------

/**
 * 构造建票输入（**复用 `host/tickets.js#createTicket` 语义**；route 按 item 类型）。
 *
 * 并发基线可见性 B2 前置条件：**只增**两个可选键 `contextRefs`（原始声明）/ `contextRefsResolved`（解析结果）——
 * `createTicket`（`tickets.js:253-258`）本就支持、`ticket_create`（`tools/ticket.js:107-108`）同口径；
 * 空数组**不写**（旧票形状逐字不变）。已绑定链的 item 由调用方**不传** ⇒ 上下文单一来源＝链环卡。
 * 归属树补全 U3-②：返回体另带 `scopeId`（放行票所属 scope）。
 * A 批（2026-12-04）：release 票**继承 item 的 `chainId`**（`createTicket` 已支持该键）——
 * 已绑链 item ⇒ 票 `chainId = item.chainId`（不再落 `null` 成链外票）；空/空白/非串 ⇒ **不写该键**（旧形状逐字不变）。
 * @returns {{title:string, verbatim:string, task:string, delivery:string, route:string, scopeId:string, chainId?:string}}
 */
export function buildReleaseTicketInput(scope, item, options = {}) {
  const sourcePointer = textOf(scope.sourcePath) !== ''
    ? `${scope.sourcePath}${textOf(scope.sourceSha256) !== '' ? `（sourceSha256=${scope.sourceSha256.slice(0, 16)}…）` : ''}`
    : 'items[] 输入（文档即授权）'
  const depsText = uniqueStrings(item.deps)
  const lines = [
    `【授权范围物化｜文档即授权】scope ${scope.id}「${scope.title}」`,
    `来源：${sourcePointer}`,
    `任务项：${item.key} ${item.title}`,
    // 2026-12-07（authz 记录批 R4 / lead D4）：放行票任务文本在「任务项」后注入授权等级 + 仍要问
    // （单源 `authzCardLineOf`；只记录/可见，⛔ 不做执行层/硬拦；release task 上限 8000，安全）。
    authzCardLineOf(item.authz),
    `依赖：${depsText.length === 0 ? '无' : depsText.join(', ')}`,
  ]
  if (textOf(item.resource) !== '') lines.push(`资源：${item.resource}（同资源互斥）`)
  if (textOf(item.est) !== '') lines.push(`估时：${item.est}`)
  if (textOf(item.sourceEvidence) !== '') lines.push(`源文档证据指针：${item.sourceEvidence}`)
  lines.push(
    '放行方式：秘书手动放行（scope_release 显式触发；scope 只入账，⛔ 不自动建票）',
    '',
    '执行要求：严格按授权范围源文档中该项执行（先读源文档对应段落）；完成后报告：改了哪些文件、测试命令与结果、证据（相对路径）、风险点、未完成项。',
    '边界：⛔ 不扩大范围、不顺手改其它项、不替用户做审查决定；完成后停下等审查。',
  )
  return {
    title: clipText(`【授权范围 ${scope.id}·${item.key}】${item.title}`, 200),
    verbatim: clipText(`文档即放行：${sourcePointer} 中的任务项 ${item.key}「${item.title}」`, 2000),
    task: lines.join('\n').slice(0, 8000),
    delivery: textOf(options.delivery) || '完成后报告：改了哪些文件、测试命令与结果、证据（相对路径）、风险点、未完成项；完成后停下等待审查，不自动合并、不替用户做审查决定。',
    route: item.route === 'manager' ? 'manager' : SCOPE_DEFAULT_ROUTE,
    // A 批（2026-12-04）：release 票继承 item 的链归属（`createTicket` 只认 `source.chainId`，缺省落 null
    // ⇒ 已绑链项放行出的票会变「链外票」）。取值口径同 `normalizeScopeItem`（`textOf`）；**空/空白/非串不写键**。
    ...(textOf(item.chainId) !== '' ? { chainId: textOf(item.chainId) } : {}),
    originSessionId: textOf(options.originSessionId),
    // 归属树补全 U3-②：放行票自带其所属 scope id（`tickets.js#createTicket` 已支持该字段）。
    scopeId: textOf(scope.id),
    ...(textOf(options.workspaceRoot) !== '' ? { workspaceRoot: textOf(options.workspaceRoot) } : {}),
    // 并发基线可见性 B2 前置条件：item 级「动工前必读」指针随放行票落账（与 `ticket_create` 同口径；空数组不写）。
    ...(Array.isArray(options.contextRefs) && options.contextRefs.length > 0 ? { contextRefs: options.contextRefs } : {}),
    ...(Array.isArray(options.contextRefsResolved) && options.contextRefsResolved.length > 0 ? { contextRefsResolved: options.contextRefsResolved } : {}),
  }
}

/** `scope/released` 事件（手动放行审计；含触发原因 + 各 gate 读数）。 */
export function buildReleasedEvent({ scope, item, ticketId, gates, via = 'manual', at = isoOf(Date.now()), originSessionId = '', stateChanges }) {
  return {
    kind: SCOPE_EVENTS.RELEASED,
    at,
    scopeId: scope.id,
    scopeTitle: scope.title,
    sourcePath: scope.sourcePath || null,
    itemKey: item.key,
    itemTitle: item.title,
    ticketId,
    route: item.route === 'manager' ? 'manager' : SCOPE_DEFAULT_ROUTE,
    reason: via === 'manual' ? 'manual-release' : 'gates-satisfied',
    via,
    gates: isObject(gates) ? gates : {},
    ...(Array.isArray(stateChanges) && stateChanges.length > 0 ? { stateChanges } : {}),
    ...(textOf(originSessionId) !== '' ? { originSessionId } : {}),
    infoOnly: true,
  }
}

// ---------------------------------------------------------------------------
// 早期环 V：scope 项增删通道（软删 excluded + 30 天真删）
//
// 口径（`早期证据目录` ①–⑦）：
//  - drop **只软删**：item 标 excluded + droppedAt/droppedBy/droppedReason；账本保留（可回捞/面板灰显）；
//  - 安全限制：仅未物化项（无 ticketId/无绑定链/非 running|done）；被其它项 deps 引用 ⇒ 拒绝并列 dependents；
//  - excluded ⇒ 非阻断收口（对齐 deferred(no-slot)）、不可 release、不参与调度；
//  - 30 天保留期后由**既有里程碑清理管道**真删（`planScopeItemPurge`/`applyScopeItemPurge`；
//    ⛔ 不新建 timer/settings 键；删除前 manifest/事件由 host/scope-purge.js 写）。
// ---------------------------------------------------------------------------

/**
 * 派生**依赖该 key 的其它项**（item-key 伪依赖；gate/resource 不算）。
 * @param {object} scope 归一化 scope
 * @param {string} key 被删项 key
 * @returns {Array<{key:string,title:string,excluded:boolean}>}
 */
export function dependentsOf(scope, key) {
  const target = textOf(key)
  const rows = []
  for (const item of Array.isArray(scope?.items) ? scope.items : []) {
    if (!isObject(item) || textOf(item.key) === target) continue
    const { itemKeys } = buildDepTokensOf(item)
    if (!itemKeys.includes(target)) continue
    rows.push({ key: item.key, title: textOf(item.title), excluded: item.excluded === true })
  }
  return rows
}

/**
 * drop 前的**安全校验**（纯函数；工具层预检 + 事务内复核共用，零写入）。
 * @param {object} scope 归一化 scope
 * @param {string} itemKey
 * @param {{itemState?:string, itemReason?:string}} [ctx] 派生视图读数（running/done 限制用；缺省 ⇒ 只做物化/绑定检查）
 * @returns {{ok:true, alreadyExcluded?:boolean} | {ok:false, code:string, message:string, [k:string]:any}}
 */
export function validateScopeItemDrop(scope, itemKey, ctx = {}) {
  const key = textOf(itemKey)
  if (!isObject(scope)) return { ok: false, code: 'scope/not-found', message: 'scope 不存在' }
  if (scope.archived === true) return { ok: false, code: 'scope/archived', message: `scope ${scope.id} 已归档，⛔ 不可再消项` }
  const item = (Array.isArray(scope.items) ? scope.items : []).find(row => textOf(row?.key) === key)
  if (item === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${scope.id} 无 item ${key}` }
  if (item.excluded === true) return { ok: true, alreadyExcluded: true }
  if (textOf(item.ticketId) !== '') {
    return {
      ok: false,
      code: 'scope/item-drop-materialized',
      message: `item ${key} 已物化（ticketId=${textOf(item.ticketId)}）⇒ ⛔ 不可 drop（⛔ 不删票/不改链；已物化项只由票/链状态机管理）`,
      ticketId: textOf(item.ticketId),
    }
  }
  if (textOf(item.chainId) !== '') {
    return {
      ok: false,
      code: 'scope/item-drop-bound-chain',
      message: `item ${key} 已绑定链 ${textOf(item.chainId)} ⇒ ⛔ 不可 drop（⛔ 不改链；先由秘书处理链绑定/归档后再消项）`,
      chainId: textOf(item.chainId),
    }
  }
  const itemState = textOf(ctx?.itemState)
  if (itemState === 'running' || itemState === 'done') {
    return {
      ok: false,
      code: 'scope/item-drop-state',
      message: `item ${key} 派生状态=${itemState}${textOf(ctx?.itemReason) === '' ? '' : `（${textOf(ctx.itemReason)}）`} ⇒ 仅未物化且非 running/done 项可 drop`,
      state: itemState,
      reason: textOf(ctx?.itemReason) || null,
    }
  }
  const dependents = dependentsOf(scope, key)
  if (dependents.length > 0) {
    return {
      ok: false,
      code: 'scope/item-drop-depended',
      message: `item ${key} 被其它项依赖（dependents=${dependents.map(row => row.key).join(',')}）⇒ 先处理依赖（改 deps/消项顺序）再 drop`,
      dependents,
    }
  }
  return { ok: true }
}

/**
 * **软删**（原地修改 scope；调用方持有 withState 事务）：标 excluded + 留痕，账本保留。
 * 早期版本 / F9-B R2：软删同时写**持久 `state='abandoned'`**（原 excluded 语义保留 ⇒
 * `excluded/droppedAt/droppedBy/droppedReason` 旧标记不动，dual-read 兼容；B3 起读侧仍以 excluded 优先）。
 * @param {object} scope 归一化 scope
 * @param {{key:string, reason:string, by?:string, at:string}} input
 * @returns {{changed:boolean, item:object|null, oldState:string|null, newState:string|null}}
 */
export function applyScopeItemDrop(scope, input = {}) {
  const key = textOf(input.key)
  const at = textOf(input.at) || isoOf(Date.now())
  const item = (Array.isArray(scope?.items) ? scope.items : []).find(row => textOf(row?.key) === key)
  if (!isObject(item)) return { changed: false, item: null, oldState: null, newState: null }
  const oldState = isScopeItemPersistedState(item.state) ? textOf(item.state) : null
  if (item.excluded === true) return { changed: false, item, oldState, newState: oldState }
  item.excluded = true
  item.droppedAt = at
  item.droppedBy = textOf(input.by) || 'unknown'
  item.droppedReason = clipText(textOf(input.reason), SCOPE_LIMITS.reason)
  // 早期版本 F9-B R2：软删 ⇔ 废弃双表示（state 与 excluded 同步写；restore 时同步清，⛔ 只清一半）。
  item.state = SCOPE_ITEM_PERSISTED_STATE.ABANDONED
  item.updatedAt = at
  scope.updatedAt = at
  return { changed: true, item, oldState, newState: SCOPE_ITEM_PERSISTED_STATE.ABANDONED }
}

/**
 * 30 天保留期清理**计划**（纯函数；`excluded` 且 `droppedAt` 满 `retentionDays` 天 ⇒ 真删候选）。
 * 复用既有里程碑清理管道传入的 `artifactRetentionDays`（缺省 `SCOPE_ITEM_PURGE_RETENTION_DAYS`），
 * ⛔ 不新建 timer/settings 键。
 *
 * 边界：29d 保留、31d 真删；`droppedAt` 不可解析 ⇒ 跳过（fail-soft，⛔ 不猜时限）；
 * 仍被其它项 deps 引用 ⇒ 跳过并列 skipped（fail-soft 保护；drop 时已拒绝被依赖项）。
 * @param {Array<object>|object} scopesInput 归一化 scopes 数组 或 state（取 state.scopes）
 * @param {{nowMs?:number, retentionDays?:number}} [options]
 */
export function planScopeItemPurge(scopesInput, options = {}) {
  const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now()
  const retentionDays = Number.isInteger(options?.retentionDays) && options.retentionDays > 0
    ? options.retentionDays
    : SCOPE_ITEM_PURGE_RETENTION_DAYS
  const dayMs = 24 * 60 * 60 * 1000
  const cutoffMs = nowMs - retentionDays * dayMs
  const scopesList = Array.isArray(scopesInput)
    ? scopesInput
    : normalizeScopes(isObject(scopesInput) ? scopesInput : undefined)
  const candidates = []
  const skipped = []
  for (const scope of scopesList) {
    if (!isObject(scope)) continue
    const items = Array.isArray(scope.items) ? scope.items : []
    for (const item of items) {
      if (!isObject(item) || item.excluded !== true) continue
      const droppedAt = textOf(item.droppedAt)
      const droppedMs = Date.parse(droppedAt)
      if (!Number.isFinite(droppedMs)) {
        skipped.push({ scopeId: textOf(scope.id), key: textOf(item.key), reason: 'dropped-at-unparseable' })
        continue
      }
      if (nowMs - droppedMs < retentionDays * dayMs) continue
      const dependents = dependentsOf(scope, item.key)
      if (dependents.length > 0) {
        skipped.push({ scopeId: textOf(scope.id), key: textOf(item.key), reason: 'referenced-by-dependents', dependents: dependents.map(row => row.key) })
        continue
      }
      const ageDays = Math.floor(Math.max(0, nowMs - droppedMs) / dayMs)
      candidates.push({
        scopeId: textOf(scope.id),
        scopeTitle: textOf(scope.title),
        sourcePath: textOf(scope.sourcePath),
        archived: scope.archived === true,
        key: textOf(item.key),
        title: textOf(item.title),
        droppedAt,
        droppedBy: textOf(item.droppedBy),
        droppedReason: textOf(item.droppedReason),
        ageDays,
        retentionDays,
        cutoffAt: isoOf(cutoffMs),
      })
    }
  }
  return {
    ok: true,
    nowMs,
    retentionDays,
    cutoffAt: isoOf(cutoffMs),
    candidates,
    skipped,
    counts: { scannedScopes: scopesList.length, purge: candidates.length, skipped: skipped.length },
  }
}

/**
 * 在 state 事务内**真删**候选（幂等、fail-soft）：从 `scope.items` 移除（已 archived 的 scope 同步从
 * 冻结快照 `archivedItems` 移除并修正 `archivedCounts`，保证「真删」后回捞面不再出现）。
 * @param {object} state mutable state 文档（withState 内）
 * @param {object} plan `planScopeItemPurge()` 结果
 * @param {{at?:string}} [options]
 * @returns {{purged:object[], skipped:object[]}}
 */
export function applyScopeItemPurge(state, plan, options = {}) {
  const at = textOf(options?.at) || isoOf(Date.now())
  const candidates = Array.isArray(plan?.candidates) ? plan.candidates : []
  const purged = []
  const skipped = []
  if (!isObject(state) || !Array.isArray(state.scopes)) return { purged, skipped }
  const known = new Set(state.scopes.map(row => textOf(row?.id)))
  for (const row of candidates) {
    const scopeId = textOf(row?.scopeId)
    if (!known.has(scopeId)) skipped.push({ scopeId, key: textOf(row?.key), reason: 'scope-not-found' })
  }
  const byScope = new Map()
  for (const row of candidates) {
    const scopeId = textOf(row?.scopeId)
    if (scopeId === '') continue
    if (!byScope.has(scopeId)) byScope.set(scopeId, [])
    byScope.get(scopeId).push(row)
  }
  for (const scopeRow of state.scopes) {
    if (!isObject(scopeRow)) continue
    const rows = byScope.get(textOf(scopeRow.id))
    if (!Array.isArray(rows) || rows.length === 0) continue
    const items = Array.isArray(scopeRow.items) ? scopeRow.items : []
    const liveByKey = new Map()
    for (const item of items) if (isObject(item)) liveByKey.set(textOf(item.key), item)
    const purgeKeys = new Set()
    for (const row of rows) {
      const key = textOf(row.key)
      const item = liveByKey.get(key)
      if (!isObject(item) || item.excluded !== true) {
        skipped.push({ scopeId: textOf(row.scopeId), key, reason: 'not-found-on-apply' })
        continue
      }
      purgeKeys.add(key)
    }
    if (purgeKeys.size === 0) continue
    scopeRow.items = items.filter((item) => !(isObject(item) && purgeKeys.has(textOf(item.key))))
    // 归档 scope：冻结快照同步真删（否则「真删」后仍能从 archivedItems 回捞到已删项），并修正计数。
    let removedArchived = 0
    if (scopeRow.archived === true && Array.isArray(scopeRow.archivedItems)) {
      const before = scopeRow.archivedItems.length
      scopeRow.archivedItems = scopeRow.archivedItems.filter((item) => !(isObject(item) && purgeKeys.has(textOf(item.key)) && item.excluded === true))
      removedArchived = before - scopeRow.archivedItems.length
      if (removedArchived > 0 && isObject(scopeRow.archivedCounts)) {
        for (const counter of ['total', 'deferred', 'excluded']) {
          if (Number.isInteger(scopeRow.archivedCounts[counter])) scopeRow.archivedCounts[counter] = Math.max(0, scopeRow.archivedCounts[counter] - removedArchived)
        }
        if (isObject(scopeRow.archivedProgress) && Number.isInteger(scopeRow.archivedProgress.total)) {
          scopeRow.archivedProgress.total = Math.max(0, scopeRow.archivedProgress.total - removedArchived)
        }
      }
    }
    scopeRow.updatedAt = at
    for (const row of rows) {
      if (!purgeKeys.has(textOf(row.key))) continue
      purged.push({ ...row, purgedAt: at, purgeReason: `retention-${row.retentionDays ?? SCOPE_ITEM_PURGE_RETENTION_DAYS}d` })
    }
  }
  return { purged, skipped }
}
