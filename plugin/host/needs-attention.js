/**
 * needs-attention.js — 早期版本 / 0.6.38 环1 A（「待你裁定」）
 *
 * **单一口径（全展示面同源；⛔ 不得两套算法）**：
 * ```
 * needsAttention = installGate.pending ∪ watchdog.attention
 *                  ∪ notices（info 级告知；**仅调用方显式传 options.notices 时计入**）
 *                  ∪ holds（hold 家族；**仅调用方显式传 options.holds 时计入**）
 * ```
 * 2026-12-05 收窄（用户口径「那两个直接删了，只给秘书即可」「票不应该能启动 need you。只有链结算和你写两个入口」）：
 * **reviewPending（needs_you 票）与 escalations（总管上抛）两源已删除**，不再计入 `total`/`bySource`/`items`/`scope`；
 * 秘书/用户查票与升级改走既有 `superagent_status` / `escalation_list`（两个账本本身不动）。
 * `bySource.escalations` / `bySource.reviewPending` 键**保留且恒为 0**（结构兼容，⛔ 不变 undefined/缺键）。
 * 消费方（均调用本函数；watchdog 段是否计入由调用方 options 决定）：
 *  - `superagent_status.needsAttention`（`plugin/host/tools-main.js`，按 settings 传参）；
 *  - 周期自检摘要行「待你决定 N」（`plugin/host/watchdog-runner.js#selfCheckOnce` →
 *    `buildSelfCheckText`；本文件改动未涉及该调用方 ⇒ 走函数**默认口径**：watchdog 段不计）；
 *  - 看板快照 `counts.needsUser`（`plugin/host/board.js#buildBoardSnapshot`）；
 *  - `superagent_ticket_list(status='needs_you')` 返回文案/字段指向（票过滤语义不变）。
 *
 * 口径细化（lead 环1 审阅口径补充，基于 早期环2 lead 裁定 7）：
 *  - **watchdog 段按 `options.includeWatchdogAlerts` 计入，默认 false**（面板计数口径修正）：
 *    面板默认 `settings.watchdogPanelAlerts='hidden'`（lead-first）⇒ 用户面板**不渲染**告警行，
 *    本聚合也不计（`total`/`bySource`/`items` 均不计），避免「N 项需要你」与实际可操作行不一致；
 *    调用方按 settings 传 `includeWatchdogAlerts: watchdogPanelAlerts === 'shown'` 才恢复旧行为。
 *  - **installGate.pending**：只计活跃链（running/paused；`fromChainStatus` 后属 ACTIVE_STATUSES）上的
 *    `installGate.state='pending'`（早期版本 O2 口径），stopped/done 残留不算。
 *  - **needs_you 的终态口径**：`needs_you` 是工作状态（⛔ 非终态）；仅当 reason ∈
 *    `status-normalize#TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS`（failed/interrupted/memory-blocked）时
 *    才按终态处理。本模块一律经**唯一判定入口** `isTerminalEquivalentTicket`（⛔ 不另写状态/reason 集合）。
 *  - **watchdog.attention**：`state.watchdog.alerts` 活跃告警行（dismiss/TTL 由 watchdog 侧维护，
 * 本函数只读当前列表，不再二次过滤）；**仅 `includeWatchdogAlerts=true` 时计入**（默认 false，见上）。
 *  - **followups 不再计入（早期版本 / F9-E E2）**：followups 机制退役——E1 停自动写、E2 面板/聚合去来源、
 * 后续迁移归档后删账本；旧账本行只读兼容，⛔ **不得再加回聚合**（否则面板出现幽灵「待你裁定」）。
 *  - **notices（用户看板统一 info 源，2026-12-02）**：秘书通告知会/暂停原因/链结算结果等**只需知道、无需操作**
 * 的条目并入同一聚合（`kind:'info'`，行带 `noticeId/createdAt`），供看板「需要你做什么」展示与「知道了」清除；
 * **仅当调用方显式传 `options.notices`（数组）时才计入**（`bySource.notices`/`items`/`total`/`scope` 同步）——
 * 20min 自检与 watchdog 告警注入计划**不传** ⇒ 旧口径（installGate+watchdog）与自检签名逐字不变。notices 数据源仍是
 * `.superagent/notices.json`（文件 schema 不变；⛔ 不改 state schema/事件 kind）。
 *
 *  - **holds（G4-R2a，2026-12-02 · 状态入口统一）**：hold 家族并入同一聚合（`bySource.holds`，行
 * `source:'holds'` + `holdKind`）。派生单一来源＝纯叶子 `attention-holds.js#attentionHoldRowsOf`：
 *   ① **holdNextRing**（链 `paused` + `pausedReason='hold-next-ring'`）——**算用户待办**
 *      （等秘书 `chain_start` 放行；`panel-tidy.js` 已同步不再归 `scheduled`）；
 *   ② **rotate hold**（per-chain 动态轮换：下一环票 `queued` + `queuedReason='manager-spawn-required'`）——
 *      **仅当调用方显式传 `options.holds.includeRotateHold === true`**（调用方须已按 settings 判 per-chain）；
 *   ③ **秘书 hold**（`state.watchdog.holds` 活跃行；过期/scope 判据同 `activeHoldsOf`）。
 * **门控**：仅当调用方显式传 `options.holds`（对象）时才派生/计入（显式性可判定）——不传 ⇒ 旧口径
 * （`bySource` 无 `holds` 键、`total`/`items`/`scope` 逐字不变），保证 20min 自检/告警注入/旧调用方零变化。
 * **去重**：同一对象（票 > 链）只算 1 行（`attention-holds.js` 内部归并；链级 hold 覆盖同链票级 hold），
 * workspace 级秘书 hold 无对象引用 ⇒ 如实单列、不参与 subject 归并（⛔ 不强并）。
 * **tidy**：调用方传 `options.holds.hidden`（`panelTidy.hidden` 视图）时，命中的 hold 行**不计 total/items**
 * （与 `counts.attention` 的 tidyHidden 扣除同口径；`bySource.tidyHidden` 单列已扣除数）。
 * **用户面隐藏 holdNextRing（2026-12-07 授权）**：用户原话「这玩意不需要用户操作，不应该展示给用户」——
 *   调用方显式传 `options.holds.includeHoldNextRing: false` 时本聚合**跳过 holdNextRing 行**
 *   （rotate hold / 秘书 hold 照常）；缺省/未传 ⇒ 与旧口径逐字一致（内部 `superagent_status`、链状态
 *   paused(hold-next-ring) 与 watchdog 工作项计数全部不动）。派生层 `attention-holds.js` 不改。
 *
 * 约束：纯函数、零 IO、零副作用、永不抛；只 import 本仓纯模块（status-normalize/attention-holds）。
 *
 * 早期版本 / F9-D R2：返回值新增只读 `subjects/subjectCount/duplicateSubjectCount`
 * ——按对象（票/链/session）归并的**单视图**（同一对象只 1 个 subject；`sources` 可列多来源）。
 * subject 键与合并计划单一来源＝`attention-subject.js`（本模块 re-export，⛔ 不写第二套判据）。
 */

import {
  textOf,
  ACTIVE_STATUSES,
  fromChainStatus,
  isTerminalEquivalentTicket,
} from './status-normalize.js'
// 早期版本 / F9-D R2：
// **同一对象只报一次**的 subject 键/合并计划单一来源（纯叶子 attention-subject.js）。
// 本模块把其函数**原样 re-export** ⇒ 消费方（watchdog-runner/escalation/tools）只从本模块取，
// ⛔ 不另写第二套 subject 判据；账本/事件仍各自如实保留（`total`/`bySource` 口径不变）。
import { attentionDedupPlanOf, attentionSubjectKeyOf, attentionSubjectKeysOf } from './attention-subject.js'
export { attentionDedupPlanOf, attentionSubjectKeyOf, attentionSubjectKeysOf }
// G4-R2a（状态入口统一）：hold 家族派生单一来源（纯叶子；⛔ 不在此内联第二份 hold 判据）。
// 本模块 re-export 其种类常量 ⇒ 消费方（board/测试）只从本模块取（与 attention-subject 同法）。
import { ATTENTION_HOLD_KINDS, attentionHoldRowsOf } from './attention-holds.js'
export { ATTENTION_HOLD_KINDS, attentionHoldRowsOf }

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** `items[]` 上限（有界；总数见 total/bySource）。 */
export const NEEDS_ATTENTION_MAX_ITEMS = 50

/** 短标题（≤60 字符；不引 watchdog-runner 以免循环依赖）。 */
function shortTextOf(value, max = 60) {
  const text = textOf(value).replace(/\s+/g, ' ')
  if (text === '') return ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 链行（id 回填到行对象，便于 items 溯源；不修改入参）。 */
function chainRowsOf(state) {
  if (!isObject(state?.chains)) return []
  return Object.entries(state.chains)
    .filter(([, chain]) => isObject(chain))
    .map(([id, chain]) => ({ id, chain }))
}

/**
 * 安装门待批行：活跃链上 `installGate.state='pending'`（早期版本 O2 口径：running/paused/queued/needs_you 链）。
 * @param {object} state
 * @returns {Array<{id:string, chainId:string}>}
 */
function installGatePendingRowsOf(state) {
  const out = []
  try {
    for (const { id, chain } of chainRowsOf(state)) {
      const gate = isObject(chain.installGate) ? chain.installGate : undefined
      if (textOf(gate?.state) !== 'pending') continue
      if (!ACTIVE_STATUSES.includes(fromChainStatus(chain))) continue
      out.push({
        id: textOf(gate.ticketId) || textOf(gate.requestedByTicketId) || id,
        chainId: id,
      })
    }
  } catch {
    return out
  }
  return out
}

/**
 * 早期版本 / 0.6.46 环1：**过滤 info 级 `manager-archived` 噪声行**。
 *
 * 噪声来源（生成期见 `agents-cleanup.js#detectArchivedManagerRefs` 早期版本 B2）：终态票引用已归档总管
 * 不再逐条 critical，改为 1 条 `severity:'info'` + `advisory:true` 聚合摘要
 * （`ticketId:null`/`chainId:null`；引用样本在 `sampleKeys`，形如
 * `manager-archived:<sessionId>:<ticketId|'state'>`）。该行=历史残留、通常无需处理，
 * 对「待你裁定」无行动价值 ⇒ 不计 total/items。
 *
 * 过滤条件（保守，⛔ 不吞未知/真告警）：
 *  ① `kind==='manager-archived'` 且 `severity==='info'`；
 *  ② 行内可解析出引用票（`ticketIds`/`ticketId`/`sampleKeys`；生成期原始告警行形状）⇒ 这些票
 * 必须**全部为终态**（唯一入口 `isTerminalEquivalentTicket`：done/abandoned 或 needs_you 的终态等价
 * reason；needs_you(review-pending/user-question 等) 不算终态；票缺失/不可判定 ⇒ 保留）；
 *  ③ 无可解析引用票（**持久化账本形状**：`mergeWatchdogAlerts` 只保留 key/severity/advisory 等，
 *     ⛔ 不保留 `count`/`sampleKeys`）⇒ 仅 `advisory===true` 才过滤：`advisory` 在生成期只由
 *     `agents-cleanup.js#detectArchivedManagerRefs` 的**终态票聚合摘要**打标（早期版本 B2，
 *     key=`manager-archived:summary:terminal`；全仓唯一生产者）⇒ 等价于"引用票全终态"的生成口径佐证；
 * 非 advisory 的 info 行无法证明 ⇒ 保留（⛔ 不吞未知/真告警）。
 * warning/critical 与其它 kind 一律照旧计入（真误归档告警不被关闭）。
 */
const ARCHIVED_MANAGER_ALERT_KIND = 'manager-archived'

/** 行内可得的「引用票」id（`ticketIds[]` / `ticketId` / `sampleKeys` 尾段；去重、忽略 `state`）。 */
function referencedTicketIdsOfAlertRow(row) {
  const ids = new Set()
  const push = (value) => {
    const id = textOf(value)
    if (id !== '') ids.add(id)
  }
  if (Array.isArray(row?.ticketIds)) for (const value of row.ticketIds) push(value)
  push(row?.ticketId)
  if (Array.isArray(row?.sampleKeys)) {
    for (const raw of row.sampleKeys) {
      const key = textOf(raw)
      if (key === '') continue
      const parts = key.split(':')
      const tail = parts.length >= 2 ? parts[parts.length - 1] : ''
      if (tail === '' || tail === 'state') continue
      push(tail)
    }
  }
  return [...ids]
}

/** 引用票是否为终态等价（票缺失 ⇒ false：不把它当"已终态"吞掉）。 */
function isTerminalTicketIdOf(state, ticketId) {
  const rows = isObject(state?.tickets) ? state.tickets : {}
  const ticket = rows[ticketId]
  return isObject(ticket) && isTerminalEquivalentTicket(ticket)
}

/** 是否 info 级 manager-archived 且引用票全终态的噪声行（过滤判据；纯函数、永不抛）。
 * 早期版本-F11 环2：**导出单一来源** —— watchdog 注入侧
 * （`watchdog-runner.js` 告警注入过滤）复用同一判据（⛔ 第三套判据）；本函数原有内部调用语义逐字不变。 */
export function isNoiseArchivedManagerInfoAlertOf(state, row) {
  if (textOf(row?.kind).toLowerCase() !== ARCHIVED_MANAGER_ALERT_KIND) return false
  if (textOf(row?.severity).toLowerCase() !== 'info') return false
  const ticketIds = referencedTicketIdsOfAlertRow(row)
  if (ticketIds.length > 0) return ticketIds.every(ticketId => isTerminalTicketIdOf(state, ticketId))
  // 持久化账本形状（生成期样本字段被 mergeWatchdogAlerts 丢弃）：advisory=终态聚合摘要生成标记。
  return row?.advisory === true
}

/**
 * watchdog 活跃告警行（`state.watchdog.alerts`；dismiss/TTL 由 watchdog 侧维护）。
 * 早期版本 B4：过滤 info 级 `manager-archived` 全终态噪声行（不计 total/items）。
 * @param {object} state
 * @returns {Array<object>}
 */
function watchdogAttentionRowsOf(state) {
  try {
    const raw = isObject(state?.watchdog) && Array.isArray(state.watchdog.alerts) ? state.watchdog.alerts : []
    return raw.filter(isObject).filter(row => !isNoiseArchivedManagerInfoAlertOf(state, row))
  } catch {
    return []
  }
}

/**
 * 「待你裁定」统一聚合（唯一实现；纯函数、永不抛）。
 *
 * 早期版本 / F9-E E2：followups 机制退役 ⇒ **不再计入聚合**（`bySource.followups` 键已删除）。
 * 2026-12-05 收窄：escalations/reviewPending 两源已删除（见文件头）；`bySource` 四键保留且两源恒为 0。
 *
 * @param {object} state storage.readState() 视图或原始 state
 * @param {{includeWatchdogAlerts?:boolean, notices?:Array<{id?:string,text?:string,createdAt?:string}>,
 *   holds?:{includeRotateHold?:boolean, includeHoldNextRing?:boolean, hidden?:object, now?:number}}} [options]
 *   includeWatchdogAlerts：watchdog 段是否计入（默认 false=面板 hidden 无渲染行时不计；
 *   面板 `watchdogPanelAlerts='shown'` 的调用方传 true，行为与旧版一致）；
 *   notices：**仅当显式传入**（数组，可为空）时才把通告/暂停原因/链结算并聚合为 `bySource.notices` + info 行；
 *   不传 ⇒ 返回形状/计数/scope 文案与旧版逐字一致（自检/告警注入计划不传）；
 *   holds：**仅当显式传入**（对象）时才把 hold 家族并聚合为 `bySource.holds` + `source:'holds'` 行；
 *   `includeRotateHold`（per-chain 动态轮换 hold，调用方按 settings 判定）、
 *   `includeHoldNextRing`（缺省 true；显式 false ⇒ 用户面**不并入 holdNextRing 行**，2026-12-07 授权）、
 *   `hidden`（panelTidy hidden 视图，命中 ⇒ 该行不计 total/items）、`now`（秘书 hold 过期判定基准毫秒）。
 * @returns {{total:number, bySource:{escalations:number,reviewPending:number,installGate:number,watchdog:number,notices?:number,holds?:number,tidyHidden?:number},
 *   items:Array<object>, truncated:boolean, maxItems:number,
 *   subjects:Array<{key:string,sources:string[],ids:string[]}>, subjectCount:number, duplicateSubjectCount:number, scope:string}}
 */
export function needsAttentionOf(state, options = {}) {
  // 面板计数口径修正：watchdog 段仅在显式要求时计入（默认 false；面板 hidden 时无告警行可操作）。
  const includeWatchdogAlerts = isObject(options) && options.includeWatchdogAlerts === true
  // 2026-12-02 用户看板：notices（info 级告知）为**可选源**——不传 ⇒ 旧口径逐字不变。
  const notices = isObject(options) && Array.isArray(options.notices) ? options.notices : undefined
  // G4-R2a：hold 家族为**可选源**（显式传 options.holds 才计；不传 ⇒ 旧口径逐字不变）。
  const holdsOption = isObject(options) && isObject(options.holds) ? options.holds : undefined
  // 2026-12-07 授权（用户面隐藏 hold-next-ring）：显式 false ⇒ 用户面聚合跳过 holdNextRing 行；
  // 缺省/未传 ⇒ true（内部/旧调用方零变化）。
  const includeHoldNextRing = holdsOption === undefined || holdsOption.includeHoldNextRing !== false
  const bySource = {
    escalations: 0,
    reviewPending: 0,
    installGate: 0,
    watchdog: 0,
    ...(notices === undefined ? {} : { notices: 0 }),
    ...(holdsOption === undefined ? {} : { holds: 0 }),
  }
  /** tidy 扣除数（仅 hold 源单列；notices/watchdog 的 tidy 过滤沿用既有「过滤不计、不单列」口径）。 */
  let holdsTidyHidden = 0
  // G4-R2b（E5 口径统一）：**聚合侧应用同一 tidy 扣除**——仅当调用方显式传 `options.tidyHiddenKeys`
  // （对象；`panelTidyOf(state).hidden` 视图）时才生效：行键命中 ⇒ 不计 total/bySource/items。
  // 行键（与 `panel-tidy.js` 自动候选键同式，⛔ 不写第二套）：
  //   notice ⇒ `notice-<id>`；watchdog ⇒ `watchdog-<alert.key>`（⑤）。
  // 不传 ⇒ 旧口径逐字不变（自检/告警注入/直接调用不受影响；显式性可判定）。
  const tidyHiddenKeys = isObject(options) && isObject(options.tidyHiddenKeys) ? options.tidyHiddenKeys : undefined
  /** 行键是否被 panelTidy 显式移出（无键 ⇒ 不扣）。 */
  const tidyDropped = (key) => tidyHiddenKeys !== undefined && textOf(key) !== '' && isObject(tidyHiddenKeys[textOf(key)])
  const items = []
  try {
    // ① 安装门待批（panel-tidy 对「门待批」不产出 hidden 键 ⇒ 无对面扣除项；口径不变）
    const gateRows = installGatePendingRowsOf(state)
    bySource.installGate = gateRows.length
    for (const row of gateRows.slice(0, 10)) {
      items.push({ source: 'installGate', id: row.id, title: '安装门待批', ticketId: row.id || null, chainId: row.chainId || null })
    }
    // ② watchdog 活跃告警（默认不计：面板 `watchdogPanelAlerts='hidden'` 时不渲染告警行 ⇒ 无可操作行；
    //    仅 `includeWatchdogAlerts=true`（面板 `='shown'`）计入，bySource.watchdog/items 与旧行为一致）。
    if (includeWatchdogAlerts) {
      const alertRows = watchdogAttentionRowsOf(state).filter((row) => !tidyDropped(`watchdog-${textOf(row.key)}`))
      bySource.watchdog = alertRows.length
      for (const row of alertRows.slice(0, 20)) {
        items.push({
          source: 'watchdog',
          id: textOf(row.key) || textOf(row.kind) || '?',
          title: shortTextOf(row.title) || shortTextOf(row.message) || 'watchdog 告警',
          ticketId: textOf(row.ticketId) || null,
          chainId: textOf(row.chainId) || null,
          severity: textOf(row.severity) || null,
          kind: textOf(row.kind) || null,
        })
      }
    }
    // ③ 秘书派生 info 行（通告/暂停原因/链结算；用户看板「需要你做什么」告知项）。
    //    仅调用方显式传 notices 时计入；无对象引用 ⇒ 不参与 subjects 单视图归并（预期）。
    //    G4-R2b：面板「知道了」= `notice-<id>` 行键 ⇒ 同一键被 tidy 移出时同口径不计（E5）。
    if (notices !== undefined) {
      const noticeRows = notices.filter(isObject).filter((row) => !tidyDropped(`notice-${textOf(row.id)}`))
      bySource.notices = noticeRows.length
      for (const row of noticeRows.slice(0, 20)) {
        const noticeId = textOf(row.id)
        items.push({
          source: 'notices',
          id: noticeId || '?',
          title: shortTextOf(row.text) || '通告',
          kind: 'info',
          noticeId: noticeId || null,
          createdAt: textOf(row.createdAt) || null,
        })
      }
    }
    // ④ hold 家族（G4-R2a：holdNextRing / rotate hold / 秘书 hold；派生单一来源=attention-holds.js）。
    //    仅调用方显式传 options.holds 时计入；行带 chainId/ticketId ⇒ 参与 subjects 单视图归并（同对象多来源只 1 subject）。
    //    options.holds.hidden（panelTidy hidden 视图）命中的行 ⇒ 不计 total/items（与 counts.attention 的 tidyHidden 扣除同口径）。
    if (holdsOption !== undefined) {
      const hidden = isObject(holdsOption.hidden) ? holdsOption.hidden : undefined
      const holdRows = attentionHoldRowsOf(state, {
        ...(holdsOption.includeRotateHold === true ? { includeRotateHold: true } : {}),
        ...(Number.isFinite(holdsOption.now) ? { now: holdsOption.now } : {}),
      })
      let counted = 0
      for (const row of holdRows) {
        // 2026-12-07 授权（用户面隐藏 hold-next-ring）：显式 includeHoldNextRing:false ⇒ 跳过该行；
        // 只跳 holdNextRing，rotate/秘书 hold 照常（⛔ 不整源删除）。
        if (!includeHoldNextRing && textOf(row.kind) === ATTENTION_HOLD_KINDS.HOLD_NEXT_RING) continue
        if (hidden !== undefined && textOf(row.tidyKey) !== '' && isObject(hidden[textOf(row.tidyKey)])) {
          holdsTidyHidden += 1
          continue
        }
        counted += 1
        items.push({
          source: 'holds',
          id: textOf(row.id) || '?',
          title: shortTextOf(row.title) || textOf(row.id) || 'hold',
          holdKind: textOf(row.kind) || null,
          ticketId: textOf(row.ticketId) || null,
          chainId: textOf(row.chainId) || null,
          holdId: textOf(row.holdId) || null,
          holdScope: textOf(row.scope) || null,
          reason: textOf(row.reason) || null,
          at: textOf(row.at) || null,
          expiresAt: textOf(row.expiresAt) || null,
        })
      }
      bySource.holds = counted
    }
  } catch {
    /* fail-soft：聚合失败 ⇒ 返回已统计部分（不抛、不伪造） */
  }
  if (holdsOption !== undefined) bySource.tidyHidden = holdsTidyHidden
  /** 全源 tidy 扣除总数（当前可计数来源仅 hold；notices/watchdog 沿用既有「过滤不计、不单列」口径）。 */
  const tidyHiddenTotal = holdsTidyHidden
  const total = bySource.escalations + bySource.reviewPending + bySource.installGate + bySource.watchdog + (bySource.notices ?? 0) + (bySource.holds ?? 0)
  const bounded = items.slice(0, NEEDS_ATTENTION_MAX_ITEMS)
  // 早期版本 / F9-D R2：**单视图（按 subject 归并，只读）**——
  // 同一票/链若同时命中多个来源（如 watchdog 告警与 holds），`sources` 列出多来源但只算 1 个 subject
  // （供注入去重/诊断；`total`/`bySource` 才是计数权威）。items 已有界 ⇒ 本视图同样有界。
  const subjectMap = new Map()
  try {
    for (const item of items) {
      const key = attentionSubjectKeyOf(item)
      if (key === '') continue
      let entry = subjectMap.get(key)
      if (entry === undefined) {
        entry = { key, sources: [], ids: [] }
        subjectMap.set(key, entry)
      }
      const source = textOf(item?.source)
      if (source !== '' && !entry.sources.includes(source)) entry.sources.push(source)
      const id = textOf(item?.id)
      if (id !== '' && !entry.ids.includes(id)) entry.ids.push(id)
    }
  } catch {
    /* fail-soft：subject 视图失败不影响 total/bySource/items */
  }
  const subjects = [...subjectMap.values()]
    .map((entry) => ({ key: entry.key, sources: entry.sources.slice().sort(), ids: entry.ids.slice(0, 10) }))
    .sort((left, right) => left.key.localeCompare(right.key))
  return {
    total,
    bySource,
    // G4-R2b（E5）：全源 tidy 扣除总数（只读诊断；**只在调用方传 tidyHiddenKeys 时出现**，旧调用方返回体逐字不变）。
    ...(tidyHiddenKeys === undefined ? {} : { tidyHidden: tidyHiddenTotal }),
    items: bounded,
    truncated: items.length > bounded.length || total > items.length,
    maxItems: NEEDS_ATTENTION_MAX_ITEMS,
    // 单视图（同一对象只 1 个 subject；`sources` 可多来源）——⛔ 不是第二套计数，total/bySource 才是权威。
    subjects,
    subjectCount: subjects.length,
    duplicateSubjectCount: subjects.filter((row) => row.sources.length > 1).length,
    // 口径同步：watchdog 段默认不计（见文件头/参数注释）；字符串如实标注当前读数是否含该来源。
    scope: `installGate.pending + ${includeWatchdogAlerts ? 'watchdog.alerts' : 'watchdog.alerts(不计：includeWatchdogAlerts=false)'}${notices === undefined ? '' : ` + notices(${bySource.notices})`}${holdsOption === undefined ? '' : ` + holds(${bySource.holds}${holdsTidyHidden > 0 ? `，tidy 扣除 ${holdsTidyHidden}` : ''})`}`,
  }
}
