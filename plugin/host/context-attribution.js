/**
 * context-attribution.js — 早期版本 D2-R3（P5）**上下文持续追加 + 每轮（会话轮次）强制划分**。
 *
 * 用户口径（早期 多轮逐字裁定；见 `早期证据目录` Q24/Q24 追加/Q24 追加 2/Q26/Q26 追加）：
 *  ① **触发＝会话轮次（round）结束，与链环解耦**（按用户要求）：每完成一轮
 *    （真实用户消息 → 该轮回复 turn 结束）代码**检测新轮**并**唤醒 lead**（注入：轮号/seq 区间/指针 +
 * 要求分类归属并追加 ctx 或判无归属）；**要求本工作区存在活跃 scope（`archived !== true`）才注入**——
 * 无活跃 scope（含仅有归档 scope）⇒ **零注入**，但轮次账本照记（用户 2026-12-05 裁定：「有 scope 之后再提醒」）；
 *  ② **判断归 lead（模型判断）**：⛔ 代码不自动判定归属；代码只做「检测 / 唤醒 / 记账 / 未 ack 下轮重复提醒」；
 *  ③ **硬性不可关**：有活跃 scope 时每轮都唤醒；未 ack ⇒ 下轮唤醒重复提醒（⛔ 无任何设置项可关，⛔ 不读 settings）；
 *  ④ **⛔ 不改链派发门禁**：这不是链门，不阻断链/票派发（Q24 追加 2 已覆盖首版「未 ack 阻断下一环」）；
 *  ⑤ 陈旧提醒：只对**已绑定链/已建票/已动工**的 scope item，且 ctx/contextRefs 文件 mtime 早于
 * 最新相关归属事件 ⇒ 复用既有 watchdog 巡检通道注入（⛔ 不建票/不派单/⛔ 新 timer）；同 scope 多候选
 * **合并一条**（带 items 列表）；无新事件不提醒（防误报）；`ack scopeId` 可整 scope 收口（见 ⑧）；
 * 新建未物化 item 不提醒（其 ctx 初稿/补建由上下文初稿生成器负责，⛔ 第二套提醒）；
 *  ⑥ scope 创建时重整：`superagent_scope_create` 成功 ⇒ 记账 scopeReorgs + 唤醒 lead 重整相关归属；
 *  ⑦ 与 P3 映射表口径一致：追加目标＝`.superagent/context-tasks.json` 的 task key；判无归属沿用「无链判定」
 *    （无唯一链号/多链歧义/与现有任务不匹配 ⇒ 无归属，⛔ 硬塞；留会话按 3 轮/3h 地板）。
 *  ⑧ 整 scope 收口：`superagent_context_attribution(action:"ack", scopeId:"S-…")` 一次清该 scope 的陈旧提醒
 *    （写入 `stale[taskKey].ackAt` ⇒ 同一 related 事件不再提醒；更晚归属事件仍重新提醒）＋既有 scope 重整；
 *    ⛔ 不隐式 ack 未判断轮次（归属判断仍归 lead）。
 *  ⑨ 自动归属排除**规划类工具的结果证据**（`chain_create`/`chain_create_from_plan`/`ticket_create`/`scope_*`）⇒
 *    建链/建 scope 的规划轮不会被误归到刚建出的链；正常工作的工具调用（call 入参/其它 result）口径不变。
 *
 * 单源复用（⛔ 第二套）：
 *  - **切轮口径**：`context-export.js#isRealUserRoundMessageEvent`（P3 `buildRoundsFromEvents` 同一函数）；
 *  - **roundNo 基准**：`context-export.js#locateSessionLogFile/decodeSessionLogBuffer/buildRoundsFromEvents`
 *    ⇒ 会话内全局编号（与映射 rounds 657–670 同口径；⛔ 装后从 1 重数）；
 *  - **映射写回**：`loadContextMapping/assignContextTask/saveContextMapping`（rounds 去重升序）；
 *  - **lead 唤醒**：既有单一通知漏斗（生产=`leadNotificationFunnel.notifyLead`；`emitEvent:false` ⇒ ⛔ 新事件 kind）；
 *  - **陈旧提醒**：既有 watchdog 巡检通道（生产=`createWatchdogRunner` 的 `workspaceHook`；⛔ 新 timer/触发面）。
 *
 * 早期版本（两项非阻断缺陷修复；不顺手重构）：
 *  - **C5 陈旧提醒 statPath workspace 感知**：`checkStale` 先按 workspace 归一路径（相对 `join(workspace)`、绝对保持原样）
 * 再 stat ⇒ ⛔ 依赖进程 cwd（生产 cwd≠workspace 时不再把相对路径误判「缺失」⇒ 不再假提醒；fail-soft 不变）。
 *  - **C6 round 身份键 `sessionId#roundNo`**：账本去重/落账/唤醒回写/ack 查询均带会话维度（同工作区多 lead 会话同号轮
 * 不再互吞/误配；旧行缺 sessionId ⇒ `#roundNo` 兼容口径：可读/可 ack、⛔ 不丢 pending）；mapping `rounds` 仍为数字
 *    （P3 schema 单源不变，跨会话同号写回合并属已知边界，见环报告 §5 未覆盖项）。
 *
 * 持久账本：`state.contextAttribution`（只经 `withState` 写；⛔ 手改 state）：
 *  `{ schemaVersion, sessions{sessionId→{roundNo,lastSeq,lastTurn,baselineSource,...}}, rounds[],
 *     scopeReorgs[], stale{taskKey→{signature,...}}, updatedAt }`
 *  rounds[] 每行：`{roundNo, seqMin, seqMax, sessionId, workspace, turn, reason, closedAt, status,
 *                   attribution:{targets,noOwner,reason,note,ackAt,ackBy}|null, wake:{at,ok,code,mode,targetSessionId}|null}`
 *
 * 约束：零 `@deepseek-ai/*` import；纯逻辑 + 注入 IO（storage/通知/文件 stat 均由 deps 注入，便于单测）；永不抛。
 */
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { getHeapStatistics } from 'node:v8'
import {
  CONTEXT_MAPPING_REL,
  CONTEXT_MAPPING_VERSION,
  assignContextTask,
  buildRoundsFromEvents,
  contextMappingScopes,
  decodeSessionLogBuffer,
  flattenContextTasks,
  isRealUserRoundMessageEvent,
  loadContextMapping,
  locateSessionLogFile,
  normalizeContextMapping,
  resolveContextTaskAddress,
  saveContextMapping,
  updateContextTask,
} from './context-export.js'
// 早期版本 C3：attach 基准流式计数的 zstd 帧切分/能力探测与 P3 解码器同一单源。
import { probeZstdCapability, splitZstdFrames } from './context-log-codec.js'
// L8：长会话内存提醒——判定/文案纯函数在新模块
// （零 import leaf），水位判级与 6h 冷却复用 `memory-watch.js` 单一来源（⛔ 复制词表/阈值）。
import {
  LONG_SESSION_WAKE_GUIDE,
  buildLongSessionNudgeLine,
  longSessionNudgeDecisionOf,
} from './long-session-nudge.js'
import {
  MEMORY_ALERT_REMIND_MS,
  memoryLevelOf,
  memorySampleOf,
} from './memory-watch.js'
// R0/X2（2026-12-02）：链清理期压缩失败**只读投影 + 一行事实**（纯函数 leaf；判据与 status 工具同源）。
import {
  buildChainCleanupCompressionLine,
  chainCleanupCompressionAnomalyOf,
} from './chain-cleanup-compression.js'
// R4/X3④「默认 noOwner」：3 轮地板**复用** compress-engine 的单一来源（`DEFAULT_OPTS.keepRounds`），
// ⛔ 本文件新拍数字（用户「⛔ 改地板阈值」）。3h 见下方 `LIVE_FLOOR_3H_MS`。
import { DEFAULT_OPTS as COMPRESS_ENGINE_DEFAULT_OPTS } from './compress-engine.js'
// A3/T-639：补 ack 提醒只在**有活跃 scope** 时注入——scope 归一化/归档判法复用 scopes.js 单一来源
// （⛔ 本文件自写第二套归一或第二套 `archived` 判法；无活跃 scope ⇒ 零注入，账本照记）。
import { normalizeScopes } from './scopes.js'

/** 既有 3 轮保护值（与 compress-engine `DEFAULT_OPTS.keepRounds` 同一常量对象 ⇒ 单一来源）。 */
const DEFAULT_KEEP_ROUNDS = COMPRESS_ENGINE_DEFAULT_OPTS.keepRounds

/** 账本 schema 版本（结构演进时 bump；旧结构按缺省归一）。 */
export const CONTEXT_ATTRIBUTION_SCHEMA_VERSION = 1
// 切轮口径单一来源：直接 re-export P3 判定函数（测试/调用方无需二次实现）。
export { isRealUserRoundMessageEvent }
// 映射表相对路径单一来源（P3 常量；⛔ 不硬编码 `.superagent/...` 字面量）。
export { CONTEXT_MAPPING_REL }
/** lead 唤醒点标签（既有通知漏斗 `point` 字段；⛔ 不是事件 kind）。 */
export const CONTEXT_ATTRIBUTION_POINT = 'CONTEXT-ATTRIBUTION'
/** 未成链陈旧提醒点标签。 */
export const CONTEXT_ATTRIBUTION_STALE_POINT = 'CONTEXT-ATTRIBUTION-STALE'
/** scope 创建重整提醒点标签。 */
export const CONTEXT_ATTRIBUTION_REORG_POINT = 'CONTEXT-ATTRIBUTION-SCOPE-REORG'
/** ack/check 工具名（**仅秘书/lead 面**；总管面/执行者面不装 ⇒ SECRETARY_ONLY）。 */
export const CONTEXT_ATTRIBUTION_TOOL_NAME = 'superagent_context_attribution'
/** 工具动作枚举（一个工具两个动作：check=只读查看；ack=lead 判断后记账/写回映射）。 */
export const CONTEXT_ATTRIBUTION_ACTIONS = Object.freeze(['check', 'ack'])
// ---------------------------------------------------------------------------
// F11/R6：
// **工具证据自动归属 + 未归属积压 watchdog**（常量；纯函数实现见下方「R6 纯函数段」）。
//  - 证据＝本轮 `tool/call` 入参 + `tool/result` 内容里的链号/票号（票经 state.tickets 解析唯一链）；
//  - 单链命中 ⇒ 自动 ack 到 `.superagent/context-tasks.json` 对应链叶（source=auto；证据=工具名+chainId+次数）；
//  - 多链/无链/映射歧义 ⇒ **不写**、继续提醒 lead；反应轮（下一轮仍命中同一链）一并 ack；
//  - 未归属积压 >10 轮 ⇒ watchdog 告警行（沿用既有 state.watchdog.alerts/看板/dismiss；advisory info，
//    ⛔ 不走既有告警注入通道）＋归属唤醒文本追加一行（同一注入点，⛔ 不新增注入点）；
// 同一积压按 signature 去重；计数随 ack/低于阈值复位。
// ---------------------------------------------------------------------------
/** 自动 ack 的 attribution.source 取值（与 lead 手工 ack 区分；`ackBy` 同为 auto）。 */
export const CONTEXT_AUTO_ACK_SOURCE = 'auto'
/** 自动 ack 的 ackBy 取值。 */
export const CONTEXT_AUTO_ACK_BY = 'auto'
/** 自动 ack 的 attribution.reason（固定口径，便于审计检索）。 */
export const CONTEXT_AUTO_ACK_REASON = 'auto-tool-evidence'
/** 未归属轮积压阈值（>阈值 ⇒ watchdog 告警 + lead 注入一行）。 */
export const CONTEXT_BACKLOG_THRESHOLD = 10
/** 积压去重 signature（同一会话同一积压只注入一次；低于阈值/ack 清零后复位）。 */
export const CONTEXT_BACKLOG_SIGNATURE = 'context-unowned-backlog'
/** watchdog 告警行 kind（⚠ 不是 events.jsonl 事件 kind；告警行沿用既有 watchdog 账本/看板/dismiss 机制）。 */
export const CONTEXT_BACKLOG_ALERT_KIND = 'context-unowned-backlog'
/** watchdog 告警行 key 前缀（逐会话一行：`context-unowned-backlog:<sessionId>`）。 */
export const CONTEXT_BACKLOG_ALERT_KEY_PREFIX = 'context-unowned-backlog:'
/** R6 证据有界（账本/内存防膨胀；⛔ 不裁既有 rounds）。 */
export const CONTEXT_AUTO_ACK_LIMITS = Object.freeze({
  maxScanChars: 200000,
  maxCallNames: 200,
  maxEvidencePerRound: 200,
  maxEvidenceRows: 20,
  maxEvidenceToolChars: 80,
})
/**
 * 自动归属的**规划类工具**（结果证据不计入归属；建链/建 scope 的规划轮不误归刚建出的链）。
 *
 * 只排除 `via==='result'` 的证据：这些工具的返回体天然带新建 chainId/票号，若当证据会把规划轮
 * 归到刚建出的链；`tool/call` 入参证据与其它工具的结果证据口径不变（真实工作轮仍自动归属）。
 */
export const CONTEXT_PLANNING_TOOL_NAMES = Object.freeze([
  'superagent_chain_create',
  'superagent_chain_create_from_plan',
  'superagent_ticket_create',
])
/** 工具名是否规划类（上表 + `superagent_scope_*` 全族；⛔ 前缀误伤：只认 `superagent_scope_` 前缀）。 */
export function isPlanningToolOf(tool) {
  const name = trimOf(tool)
  if (name === '') return false
  if (CONTEXT_PLANNING_TOOL_NAMES.includes(name)) return true
  return name.startsWith('superagent_scope_')
}
const CHAIN_ID_TOKEN_RE = /\bC-\d{8}-\d{1,4}\b/g
const TICKET_ID_TOKEN_RE = /\bT-\d{8}-\d{1,4}\b/g
const CHAIN_ID_VALID_RE = /^C-\d{8}-\d{1,4}$/u
const TICKET_ID_VALID_RE = /^T-\d{8}-\d{1,4}$/u
/** 有界上限（账本/内存；pending 永不裁剪）。 */
export const CONTEXT_ATTRIBUTION_LIMITS = Object.freeze({
  /** rounds 账本总量上限（超出裁最旧 acked；pending 永不裁）。 */
  maxRounds: 500,
  /** sessions 行上限（多会话工作区防膨胀）。 */
  maxSessions: 50,
  /** scopeReorgs 行上限（pending 永不裁）。 */
  maxScopeReorgs: 100,
  /** stale 记录行上限。 */
  maxStaleRecords: 200,
  /** 初始化期间事件缓冲上限（超过记 dropped；仅保留切轮相关事件）。 */
  maxQueuedEvents: 2000,
  /** 唤醒文本里最多列出的未 ack 轮次数（其余给计数+check 指针）。 */
  maxWakeRounds: 10,
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const trimOf = (value) => textOf(value).trim()
/**
 * 早期版本 / v1 兼容退役 R2：账本 schema 闸错误（`state/schema-*`）必须保留原 code，
 * ⛔ 吞成 undefined/`stale-check-failed` 后继续按旧基线降级（v1 工作区 fail-closed）。
 */
const isSchemaGateErrorOf = (error) => error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-')
const clone = (value) => {
  try { return JSON.parse(JSON.stringify(value)) } catch { return undefined }
}
const isoOf = (value) => {
  if (typeof value === 'string' && value !== '') return value
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  return ''
}
/** 整数数组去重升序（rounds 稳定排序口径＝P3 mapping 同口径）。 */
function uniqueSortedInts(values) {
  const set = new Set()
  for (const value of Array.isArray(values) ? values : []) {
    const n = typeof value === 'number' ? value : Number(value)
    if (!Number.isInteger(n) || n <= 0) continue
    set.add(n)
  }
  return [...set].sort((a, b) => a - b)
}

/**
 * 轮次身份键（早期版本 C6）：`sessionId#roundNo`。
 * 旧行缺 sessionId ⇒ `#roundNo` 兼容键（单会话/历史行仍可去重/可 ack；⛔ 不丢 pending）。
 */
function roundIdentityOf(row) {
  const roundNo = Number.isInteger(row?.roundNo) ? row.roundNo : 0
  const sessionId = trimOf(row?.sessionId)
  return sessionId === '' ? `#${roundNo}` : `${sessionId}#${roundNo}`
}

/**
 * 行是否属于「本会话」口径（早期版本 C6）：本会话行 + 旧无 sessionId 行（兼容可 ack）。
 * `sessionId` 为空 ⇒ 不过滤（纯函数/旧调用方兼容）。
 */
function roundMatchesSession(row, sessionId) {
  const scope = trimOf(sessionId)
  if (scope === '') return true
  const rowSessionId = trimOf(row?.sessionId)
  return rowSessionId === '' || rowSessionId === scope
}

// ---------------------------------------------------------------------------
// R4 / X3④「默认 noOwner」（**读侧降噪**；用户原话「2：默认no owner。」）
//
// 目标：未 ack 轮次**超过 3 轮 / 3h 地板**后自动跳过 ⇒ ⛔ 再出现在唤醒/提醒面（不再反复刷屏）。
//
// 边界（环计划 §R4 / 授权 §一 X3④，逐条）：
//  - ⛔ 写 mapping `noOwner` 行；⛔ 自动 ack 账本行；⛔ 删行/改状态 ⇒ **账本原样保留**（可审计/可回捞）；
//  - ⛔ 改地板阈值：**复用**既有单一来源——3 轮 = `compress-engine.js#DEFAULT_OPTS.keepRounds`，
//    3h = `m5-compaction-behavior.js#milestoneChainCutOf` 的 `3 * 60 * 60 * 1000`（提到本文件导出常量
//    `LIVE_FLOOR_3H_MS`，行为层改为引用同一常量 ⇒ 仍是一套实现，⛔ 第二套）；
//  - 地板内（<3 轮 **且** <3h）= **不跳过**（仍提醒）；
//  - 与 R2 的关系：地板**只作用于「无归属」轮次**。本读侧**不采信**任何 node 归属
//    （用户明话「text.scan 不参与」，且读侧拿不到 surface）⇒ 它的职责是「**证明该轮确定无归属**」：
//    ① 账本里 node 快照已解析到链（`attribution.autoNodeResolvedChains`）⇒ **永不被跳过**；
//    ② 本会话节账本还没覆盖/不确定（缺 sessionId 兼容行、seq 兜底计数口径可能把同会话其它 lead 会话
//       的轮计进本会话、或本会话仍有未关闭轮）⇒ **fail-closed 不跳过**（宁吵勿漏）。
//      node 侧 `resolved` 轮次另有两道防线不变：`roundAnnotationsForOf` 只裁 **有归属的 node 行** 的
//      state 重叠区间，且 engine `compress-engine.js` 的「标注 → provenance → 时间地板」顺序不动。
//  - 「跳过」只影响**读侧三面**：每轮唤醒内文 / `check` 出参 pending / 背压计数（`backlog`）；
//    账本 `rounds[]` 行数与状态**前后不变**（用例 ④ 断言）。
// ---------------------------------------------------------------------------

/** 地板轮数（＝既有 `compress-engine.js#DEFAULT_OPTS.keepRounds`；⛔ 新拍数字）。 */
export const LIVE_FLOOR_KEEP_ROUNDS = DEFAULT_KEEP_ROUNDS
/** 地板时长（＝既有 `milestoneChainCutOf` 的 `3 * 60 * 60 * 1000`；⛔ 新拍数字）。 */
export const LIVE_FLOOR_3H_MS = 3 * 60 * 60 * 1000

/** 时序值 → epoch ms（ISO / epoch 数字均可；不可解析 ⇒ undefined，⛔ 猜）。 */
function epochMsOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value > 0 ? value : undefined
  const text = trimOf(value)
  if (text === '') return undefined
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 该会话「最近 N 轮」的轮号下界（含）。
 * 排序键＝`closedAt`（缺则 `seqMax`，再缺则 `roundNo`）⇒ 与地板时长同口径；**有界**：同键最旧者先被挤出。
 * 会话轮数 < N ⇒ `null`（不足 N 轮 ⇒ 最近 N 轮覆盖全部轮次 ⇒ 空集）。
 * @param {object[]} rows **本会话** pending 行
 * @param {number} [keepRounds]
 * @returns {number|null}
 */
export function liveFloorRecentFromRoundNoOf(rows, keepRounds = LIVE_FLOOR_KEEP_ROUNDS) {  const list = (Array.isArray(rows) ? rows : []).filter(isObject)
  const keep = Number.isInteger(keepRounds) && keepRounds > 0 ? keepRounds : LIVE_FLOOR_KEEP_ROUNDS
  if (list.length < keep) return null
  const sorted = [...list].sort(compareRoundsAsc).sort((a, b) => {
    const leftMs = epochMsOf(a.closedAt) ?? (Number.isInteger(a.seqMax) ? a.seqMax : 0)
    const rightMs = epochMsOf(b.closedAt) ?? (Number.isInteger(b.seqMax) ? b.seqMax : 0)
    if (leftMs !== rightMs) return rightMs - leftMs
    return compareRoundsAsc(b, a)
  })
  const anchor = sorted[keep - 1]
  const roundNo = Number.isInteger(anchor?.roundNo) ? anchor.roundNo : 0
  return roundNo > 0 ? roundNo : null
}

/**
 * 单行是否「**确定**无归属」（读侧降噪的前提；任何不确定 ⇒ false）。
 * @param {object} row 账本行（pending）
 * @returns {{noOwner:boolean, reason:string}}
 *  - `notOwned`：lead 显式归属（targets 非空）或 node 快照已解析到链 ⇒ 有归属；
 *  - `judged`：lead 显式判过 `noOwner:true`（或带 attribution 的旧形状）⇒ ⛔ 不由读侧降噪覆盖（保留）；
 *  - `ambiguous`：旧行缺 sessionId（无法证明属本会话）；
 *  - `ownedCountSuspect`：本会话 seq 兜底计数口径可能把同会话其它 lead 会话的轮计进本会话；
 *  - `openRound`：本会话仍有未关闭轮（其归属未定）；
 *  - `noOwner`：以上皆否 ⇒ **本轮从未被判断过**且确定无归属（可被地板跳过）。
 */
function liveFloorOwnershipOf(row, ctx) {
  const attribution = isObject(row?.attribution) ? row.attribution : null
  if (attribution === null) {
    // ⚠ 正常生产路径 pending 行的 `attribution` 恒为 null（「尚未判断」）⇒ 不能把 null 当「有归属」。
    if (trimOf(row?.sessionId) === '') return { noOwner: false, reason: 'ambiguous' }
    if (ctx?.ownedCountSuspect === true) return { noOwner: false, reason: 'ownedCountSuspect' }
    if (ctx?.openRound === true) return { noOwner: false, reason: 'openRound' }
    return { noOwner: true, reason: '' }
  }
  // 显式归属（lead 判过：targets 非空）⇒ 有归属（⛔ 跳）。
  if (attribution.noOwner !== true && Array.isArray(attribution.targets) && attribution.targets.length > 0) return { noOwner: false, reason: 'notOwned' }
  // R2：node 实时快照已解析到链 ⇒ 有归属（⛔ 跳；node resolved 轮次不因地板被跳过）。
  if (Array.isArray(attribution.autoNodeResolvedChains) && attribution.autoNodeResolvedChains.some((chainId) => trimOf(chainId) !== '')) return { noOwner: false, reason: 'notOwned' }
  // R4：「无归属」的判据只能是**本轮从未被判断过**（`attribution === null`，已在上面分支处理）。
  // lead 已判 `noOwner:true`（显式 ack）/带了 attribution 却无 targets（旧形状）⇒ 都是「判断过」的轮次，
  // ⛔ 不由读侧降噪再隐式处理（⛔ 改写/覆盖 lead 的判断）⇒ 保留提醒。
  if (attribution.noOwner === true || (Array.isArray(attribution.targets) && attribution.targets.length === 0)) {
    return { noOwner: false, reason: 'judged' }
  }
  // 其余（targets 空但 noOwner=false 的边角形状）⇒ 仍受「归属不确定」三项 fail-closed 约束。
  if (trimOf(row?.sessionId) === '') return { noOwner: false, reason: 'ambiguous' }
  if (ctx?.ownedCountSuspect === true) return { noOwner: false, reason: 'ownedCountSuspect' }
  if (ctx?.openRound === true) return { noOwner: false, reason: 'openRound' }
  return { noOwner: true, reason: '' }
}

/**
 * R4「默认 noOwner」读侧拆分（纯函数、零 IO、永不抛）。
 *
 * @param {object[]} rows 待判 pending 行（**已按调用会话收敛**；引擎/纯函数调用方自行过滤）
 * @param {{sessionId?:string, nowMs?:number|string, keepRounds?:number, floorMs?:number,
 *   ownedCountSuspect?:boolean, openRound?:boolean, checkReason?:boolean}} [options]
 * @returns {{active:object[], floorSuppressed:object[]}}
 *  - `active`：仍应提醒的轮次（地板内 / 有归属 / 无法证明无归属 ⇒ fail-closed 保留）；
 *  - `floorSuppressed`：超过地板且**确定无归属** ⇒ 读侧跳过（账本原样，可审计）。
 * 顺序保持入参顺序（调用方已按 roundNo 升序 ⇒ 展示稳定）。
 */
export function splitFloorSuppressedPendingOf(rows, options = {}) {
  const out = { active: [], floorSuppressed: [] }
  try {
    const list = (Array.isArray(rows) ? rows : []).filter(isObject)
    const opts = isObject(options) ? options : {}
    if (list.length === 0) return out
    const sessionId = trimOf(opts.sessionId)
    const nowMs = epochMsOf(opts.nowMs)
    const floorMs = Number.isFinite(opts.floorMs) && opts.floorMs > 0 ? opts.floorMs : LIVE_FLOOR_3H_MS
    // fail-closed：无会话限定 / 时钟不可读 ⇒ 每轮都可能是「本会话、地板内」⇒ 一律不跳过。
    if (sessionId === '' || !Number.isFinite(nowMs)) {
      for (const row of list) out.active.push({ ...row })
      return out
    }
    // 1) 按调用会话收敛（单一过滤器 `roundMatchesSession`）。
    const scoped = list.filter((row) => roundMatchesSession(row, sessionId))
    // 2) 最近 N 轮轮号下界（会话本会话行数 < N ⇒ null ⇒ 最近 N 轮覆盖全部轮次 ⇒ 不跳过任何轮）。
    const recentFromRoundNo = liveFloorRecentFromRoundNoOf(scoped.filter((row) => trimOf(row.sessionId) === sessionId), opts.keepRounds)
    const recentCoversAll = recentFromRoundNo === null
    const ctx = { ownedCountSuspect: opts.ownedCountSuspect === true, openRound: opts.openRound === true }
    for (const row of list) {
      if (!roundMatchesSession(row, sessionId)) { out.active.push({ ...row }); continue }
      // 3) 有归属 / 无法证明无归属 ⇒ 保留（fail-closed）。
      const ownership = liveFloorOwnershipOf(row, ctx)
      if (ownership.noOwner !== true) { out.active.push({ ...row }); continue }
      // 4) 少 3 轮保护：会话不足 N 轮（最近 N 轮覆盖全部）或轮号落在最近 N 轮内 ⇒ 保留。
      if (recentCoversAll) {
        out.active.push({ ...row })
        continue
      }
      if (Number.isInteger(row.roundNo) && row.roundNo >= recentFromRoundNo) {
        out.active.push({ ...row })
        continue
      }
      // 5) 3h 地板：时刻不可读（fail-closed）/ 未满 3h ⇒ 保留。
      const atMs = epochMsOf(row.closedAt)
      if (!Number.isFinite(atMs) || !(nowMs - atMs >= floorMs)) {
        out.active.push({ ...row })
        continue
      }
      out.floorSuppressed.push({ ...row })
    }
    return out
  } catch {
    // 永不抛：异常 ⇒ 全部保留（等价旧行为，⛔ 静默漏提醒）。
    out.floorSuppressed = []
    out.active = (Array.isArray(rows) ? rows : []).filter(isObject).map((row) => ({ ...row }))
    return out
  }
}

/** 轮次稳定排序：roundNo 升序 → sessionId（多会话同号轮相邻、展示稳定）。 */
function compareRoundsAsc(a, b) {
  if (a.roundNo !== b.roundNo) return a.roundNo - b.roundNo
  return trimOf(a.sessionId).localeCompare(trimOf(b.sessionId))
}

/**
 * 工作区文件路径解析（早期版本 C5）：相对路径 `join(workspace)`，绝对路径保持原样。
 * ⛔ 不依赖进程 cwd（生产多工作区巡检 cwd≠workspace 是常态）。
 */
function resolveWorkspaceFilePath(workspace, pathValue) {
  const path = trimOf(pathValue)
  if (path === '') return ''
  try {
    return isAbsolute(path) ? path : join(trimOf(workspace), path)
  } catch {
    return path
  }
}

// ---------------------------------------------------------------------------
// F11/R6 纯函数段：工具证据提取 / 唯一链解析 / 链叶选择 / 积压 signature + 告警行
// （零 IO、永不抛；状态写入由 driver / tool handler 的 withState 事务执行）
// ---------------------------------------------------------------------------

/** 文本 → 链号/票号（去重；超长只扫前 `maxScanChars`，有界）。 */
function ownershipIdsOfText(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return { chainIds: [], ticketIds: [] }
  const limit = CONTEXT_AUTO_ACK_LIMITS.maxScanChars
  const scanned = raw.length > limit ? raw.slice(0, limit) : raw
  const chainIds = [...new Set(scanned.match(CHAIN_ID_TOKEN_RE) ?? [])]
  const ticketIds = [...new Set(scanned.match(TICKET_ID_TOKEN_RE) ?? [])]
  return { chainIds, ticketIds }
}

/**
 * 单条工具事件 → 归属证据命中（纯函数；无链号/票号 ⇒ null）。
 *
 * 证据来源（用户 22:00/22:03 口径）：`tool/call` 的入参 JSON + `tool/result` 的 content 文本；
 * `callNames`（callId→工具名）用于给 tool/result 补工具名（result 事件本身不带 name）——
 * tool/call 命中时顺带登记（有界 cap `maxCallNames`）。
 *
 * @param {object} event 会话事件（`{type,data,...}`）
 * @param {Map<string,string>} [callNames] callId→工具名（driver 内存；测试可直接传 Map）
 * @returns {{tool:string, via:'call'|'result', chainIds:string[], ticketIds:string[]}|null}
 */
export function extractToolEvidenceHitsOf(event, callNames) {
  try {
    if (!isObject(event)) return null
    const type = trimOf(event.type)
    const data = isObject(event.data) ? event.data : {}
    if (type === 'tool/call') {
      const callId = trimOf(data.callId)
      const name = trimOf(data.name) || trimOf(data.tool) || 'tool'
      if (callId !== '' && callNames !== undefined && callNames !== null && typeof callNames.set === 'function' && callNames.size < CONTEXT_AUTO_ACK_LIMITS.maxCallNames) {
        callNames.set(callId, name)
      }
      const args = typeof data.arguments === 'string'
        ? data.arguments
        : JSON.stringify(data.input ?? data.args ?? data.params ?? {})
      const ids = ownershipIdsOfText(args)
      if (ids.chainIds.length === 0 && ids.ticketIds.length === 0) return null
      return { tool: name.slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceToolChars), via: 'call', ...ids }
    }
    if (type === 'tool/result') {
      const message = isObject(data.message) ? data.message : data
      const source = isObject(message.source) ? message.source : {}
      const callId = trimOf(source.callId) || trimOf(message.toolCallId) || trimOf(data.toolCallId)
      const mappedName = callId !== '' && callNames !== undefined && callNames !== null && typeof callNames.get === 'function'
        ? trimOf(callNames.get(callId))
        : ''
      const name = trimOf(data.name) || mappedName || 'tool'
      const content = Array.isArray(message.content) ? message.content : (Array.isArray(data.content) ? data.content : [])
      const text = content.filter(isObject).map((part) => textOf(part.text)).join('\n')
      const ids = ownershipIdsOfText(text)
      if (ids.chainIds.length === 0 && ids.ticketIds.length === 0) return null
      return { tool: name.slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceToolChars), via: 'result', ...ids }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 证据命中 → 唯一链 + 逐工具计数（纯函数）。
 *
 * 解析口径：链号原样；票号经 `state.tickets[ticketId].chainId` 解析（解析不到 ⇒ 不计链、记 unresolvedTickets）；
 * 链集合大小 ≠ 1 ⇒ `{ok:false, code:'multi-chain'|'no-chain'}`（driver 不写，继续提醒 lead）。
 *
 * @param {object[]} hits `extractToolEvidenceHitsOf` 结果数组
 * @param {object} state state 文档（读 `tickets`）
 * @returns {{ok:true, chainId:string, evidence:object[], unresolvedTickets:string[]}
 *   | {ok:false, code:string, chainIds:string[], evidence:object[], unresolvedTickets:string[]}}
 */
export function resolveToolEvidenceChainOf(hits, state) {
  const chainSet = new Set()
  const unresolvedTickets = new Set()
  const rows = []
  // 规划轮排除：规划类工具的**结果**证据不计（返回体里的新建 chainId/票号不是「本轮在干这条链」的证据）。
  let planningHits = 0
  const usable = []
  for (const hit of Array.isArray(hits) ? hits : []) {
    if (!isObject(hit)) continue
    if (hit.via === 'result' && isPlanningToolOf(hit.tool)) { planningHits += 1; continue }
    usable.push(hit)
  }
  if (usable.length === 0) {
    if (planningHits > 0) return { ok: false, code: 'planning-round', chainIds: [], evidence: [], unresolvedTickets: [], planningHits }
    return { ok: false, code: 'no-chain', chainIds: [], evidence: [], unresolvedTickets: [], planningHits: 0 }
  }
  for (const hit of usable) {
    if (!isObject(hit)) continue
    const tool = (trimOf(hit.tool) || 'tool').slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceToolChars)
    const via = hit.via === 'result' ? 'result' : 'call'
    const hitChains = new Set()
    for (const chainId of Array.isArray(hit.chainIds) ? hit.chainIds : []) {
      const id = trimOf(chainId)
      if (CHAIN_ID_VALID_RE.test(id) !== true) continue
      hitChains.add(id)
      chainSet.add(id)
    }
    for (const ticketId of Array.isArray(hit.ticketIds) ? hit.ticketIds : []) {
      const id = trimOf(ticketId)
      if (TICKET_ID_VALID_RE.test(id) !== true) continue
      const chainId = ticketChainIdOf(state, id)
      if (chainId === '') { unresolvedTickets.add(id); continue }
      hitChains.add(chainId)
      chainSet.add(chainId)
    }
    for (const chainId of hitChains) rows.push({ tool, chainId, via })
  }
  const unresolved = [...unresolvedTickets].sort()
  if (chainSet.size === 0) return { ok: false, code: 'no-chain', chainIds: [], evidence: [], unresolvedTickets: unresolved }
  if (chainSet.size > 1) return { ok: false, code: 'multi-chain', chainIds: [...chainSet].sort(), evidence: [], unresolvedTickets: unresolved }
  const chainId = [...chainSet][0]
  const byTool = new Map()
  for (const row of rows) {
    if (row.chainId !== chainId) continue
    const key = `${row.tool}\u0000${row.via}`
    const aggregate = byTool.get(key) ?? { tool: row.tool, chainId, via: row.via, count: 0 }
    aggregate.count += 1
    byTool.set(key, aggregate)
  }
  const evidence = [...byTool.values()]
    .sort((a, b) => (b.count - a.count) || a.tool.localeCompare(b.tool) || a.via.localeCompare(b.via))
    .slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceRows)
  return { ok: true, chainId, evidence, unresolvedTickets: unresolved }
}

/**
 * 链号 → `.superagent/context-tasks.json` **对应链叶**（唯一寻址；纯函数）。
 *
 * 解析＝既有 `mappingRowChainIdsOf`（行内 chainId → scope item.chainId → item.ticketId→ticket.chainId →
 * 行 ticketId）；命中多叶时**只接受唯一链级叶**（row.chainId === chainId），否则 `ambiguous-chain-leaf`
 * （⛔ 不猜、不硬塞；driver 不写、继续提醒 lead）。
 *
 * @param {{mapping?:object, state?:object, chainId?:string}} input
 * @returns {{ok:true, chainId:string, row:object, address:string} | {ok:false, code:string, chainId?:string, candidates?:string[]}}
 */
export function selectAutoAckTargetOf(input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = trimOf(i.chainId)
  if (chainId === '') return { ok: false, code: 'no-chain' }
  let rows
  try {
    rows = flattenContextTasks(i.mapping)
  } catch {
    return { ok: false, code: 'mapping-unreadable', chainId }
  }
  const scopeById = scopeRowsByIdOf(i.state)
  let matches
  try {
    matches = rows.filter((row) => mappingRowChainIdsOf(row, scopeById, i.state).includes(chainId))
  } catch {
    return { ok: false, code: 'mapping-unreadable', chainId }
  }
  if (matches.length === 0) return { ok: false, code: 'no-chain-leaf', chainId }
  const direct = matches.filter((row) => trimOf(row.chainId) === chainId)
  const chosen = direct.length === 1 ? direct[0] : (direct.length === 0 && matches.length === 1 ? matches[0] : null)
  if (chosen === null) {
    return {
      ok: false,
      code: 'ambiguous-chain-leaf',
      chainId,
      candidates: matches.map((row) => trimOf(row.address) || trimOf(row.key)).filter((key) => key !== ''),
    }
  }
  return { ok: true, chainId, row: chosen, address: trimOf(chosen.address) || trimOf(chosen.key) }
}

/** 自动 ack 的 attribution.note（工具名+链号+次数；反应轮标注上轮）。 */
export function buildAutoAckNoteOf(input = {}) {
  const i = isObject(input) ? input : {}
  const evidence = (Array.isArray(i.evidence) ? i.evidence : [])
    .filter(isObject)
    .slice(0, 5)
    .map((row) => `${trimOf(row.tool) || 'tool'}（${trimOf(row.chainId)}×${Number.isInteger(row.count) ? row.count : 1}）`)
  const reaction = isObject(i.reactionOf)
    ? `；反应轮（上轮 R${Number.isInteger(i.reactionOf.roundNo) ? i.reactionOf.roundNo : '?'} 同链命中）`
    : ''
  return `自动归属（工具证据，source=${CONTEXT_AUTO_ACK_SOURCE}）：${evidence.join('、') || '—'}${reaction}`
}

/** 积压提醒行（追加到既有每轮归属唤醒文本；同一注入点，⛔ 不新增注入点）。 */
export function buildBacklogReminderLineOf(count, threshold = CONTEXT_BACKLOG_THRESHOLD) {
  const n = Number.isInteger(count) && count >= 0 ? count : 0
  const limit = Number.isInteger(threshold) && threshold >= 0 ? threshold : CONTEXT_BACKLOG_THRESHOLD
  return `未归属积压：有 ${n} 轮未标记，请补 ack（阈值 >${limit}；指针 \`superagent_context_attribution(action:"check")\`）。`
}

/**
 * 积压 signature 去重（纯函数；修改传入的 `doc.backlog`）。
 *
 * - `count > threshold` ⇒ 记录 `{sessionId,signature:'context-unowned-backlog',count,notifiedAt,updatedAt}`；
 *   `notify = 上次 signature 不同`（同一积压只注入一次，⛔ 不刷屏；警报行由调用方按当前 count 刷新）；
 * - `count <= threshold` ⇒ 删除本会话记录（计数随 ack 清零；下次再积压会重新注入）。
 *
 * @param {object} doc `state.contextAttribution`（会就地修改 `backlog`）
 * @param {{sessionId?:string, count?:number, threshold?:number, now?:string}} input
 * @returns {{notify:boolean, count:number, threshold:number, over:boolean, signature:string, previousSignature:string}}
 */
export function applyBacklogUpdateOf(doc, input = {}) {
  const i = isObject(input) ? input : {}
  const live = isObject(doc) ? doc : emptyContextAttributionState()
  if (!isObject(live.backlog)) live.backlog = {}
  const sessionId = trimOf(i.sessionId)
  const count = Number.isInteger(i.count) && i.count >= 0 ? i.count : 0
  const threshold = Number.isInteger(i.threshold) && i.threshold >= 0 ? i.threshold : CONTEXT_BACKLOG_THRESHOLD
  const now = trimOf(i.now) || new Date().toISOString()
  const previous = sessionId !== '' && isObject(live.backlog[sessionId]) ? live.backlog[sessionId] : null
  const previousSignature = trimOf(previous?.signature)
  const over = count > threshold
  if (over !== true) {
    if (sessionId !== '' && previous !== null) delete live.backlog[sessionId]
    return { notify: false, count, threshold, over: false, signature: '', previousSignature }
  }
  const signature = CONTEXT_BACKLOG_SIGNATURE
  const changed = previousSignature !== signature
  if (sessionId !== '') {
    live.backlog[sessionId] = {
      sessionId,
      signature,
      count,
      notifiedAt: changed ? now : trimOf(previous?.notifiedAt),
      updatedAt: now,
    }
  }
  return { notify: changed, count, threshold, over: true, signature, previousSignature }
}

/** 积压 watchdog 告警行（`state.watchdog.alerts`；advisory info ⇒ 沿用既有看板/dismiss/TTL，⛔ 不升级）。 */
export function backlogAlertRowOf(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = trimOf(i.sessionId)
  const count = Number.isInteger(i.count) && i.count >= 0 ? i.count : 0
  const threshold = Number.isInteger(i.threshold) && i.threshold >= 0 ? i.threshold : CONTEXT_BACKLOG_THRESHOLD
  const now = trimOf(i.now) || new Date().toISOString()
  return {
    key: `${CONTEXT_BACKLOG_ALERT_KEY_PREFIX}${sessionId}`,
    kind: CONTEXT_BACKLOG_ALERT_KIND,
    severity: 'info',
    // advisory：既有注入通道不重复注入/不升级（lead 提醒由归属唤醒文本按 signature 注入一次）。
    advisory: true,
    ticketId: null,
    chainId: null,
    sessionId: sessionId === '' ? null : sessionId,
    ageMs: Number.isFinite(i.ageMs) && i.ageMs > 0 ? Math.floor(i.ageMs) : 0,
    message: `上下文归属积压：有 ${count} 轮未标记，请补 ack（阈值 >${threshold}）`,
    suggestAction: '用 superagent_context_attribution(action:"ack", rounds:[…], targets:[…]) 补标记',
    title: `上下文积压 ${count} 轮`,
    firstAt: trimOf(i.firstAt) || now,
    lastAt: now,
    rounds: Number.isInteger(i.rounds) && i.rounds > 0 ? Math.min(100, i.rounds) : 1,
    notifiedAt: null,
  }
}

/** 写入/刷新积压告警行（就地修改 live state；同 key 更新 rounds/lastAt/message）。 */
export function upsertWatchdogBacklogAlertOf(live, input = {}) {
  if (!isObject(live)) return { ok: false, code: 'no-state' }
  const i = isObject(input) ? input : {}
  const sessionId = trimOf(i.sessionId)
  const key = `${CONTEXT_BACKLOG_ALERT_KEY_PREFIX}${sessionId}`
  if (!isObject(live.watchdog)) live.watchdog = {}
  const watchdog = live.watchdog
  const alerts = Array.isArray(watchdog.alerts) ? watchdog.alerts : (watchdog.alerts = [])
  const index = alerts.findIndex((row) => isObject(row) && trimOf(row.key) === key)
  const previous = index >= 0 && isObject(alerts[index]) ? alerts[index] : null
  const row = backlogAlertRowOf({
    sessionId,
    count: i.count,
    threshold: i.threshold,
    now: i.now,
    ageMs: i.ageMs,
    firstAt: trimOf(previous?.firstAt),
    rounds: (Number.isInteger(previous?.rounds) ? previous.rounds : 0) + 1,
  })
  if (index >= 0) alerts[index] = row
  else alerts.push(row)
  return { ok: true, key, created: index < 0, row }
}

/** 移除某会话积压告警行（count ≤ 阈值时；就地修改 live state；幂等）。 */
export function removeWatchdogBacklogAlertOf(live, sessionId) {
  if (!isObject(live) || !isObject(live.watchdog) || !Array.isArray(live.watchdog.alerts)) return { ok: true, removed: false }
  const key = `${CONTEXT_BACKLOG_ALERT_KEY_PREFIX}${trimOf(sessionId)}`
  const before = live.watchdog.alerts.length
  live.watchdog.alerts = live.watchdog.alerts.filter((row) => !(isObject(row) && trimOf(row.key) === key))
  return { ok: true, removed: live.watchdog.alerts.length !== before }
}

/** 按 `contextAttribution.backlog` 现存记录清理孤儿告警行（ack 后 ≤阈值 ⇒ backlog 记录已删）。 */
export function pruneBacklogWatchdogAlertsOf(live) {
  if (!isObject(live) || !isObject(live.watchdog) || !Array.isArray(live.watchdog.alerts)) return { ok: true, removed: 0 }
  const doc = isObject(live.contextAttribution) ? live.contextAttribution : {}
  const backlog = isObject(doc.backlog) ? doc.backlog : {}
  const keep = new Set(Object.keys(backlog).map((key) => `${CONTEXT_BACKLOG_ALERT_KEY_PREFIX}${trimOf(key)}`))
  const before = live.watchdog.alerts.length
  live.watchdog.alerts = live.watchdog.alerts.filter((row) => {
    if (!isObject(row)) return false
    const key = trimOf(row.key)
    if (key.startsWith(CONTEXT_BACKLOG_ALERT_KEY_PREFIX) !== true) return true
    return keep.has(key)
  })
  return { ok: true, removed: before - live.watchdog.alerts.length }
}

/**
 * R4/X3④：地板外「确定无归属」轮次的**一行合计**事实（纯函数；空列表 ⇒ `''`）。
 * 只陈述事实 + 只读指针；⛔ 逐轮展开（那正是要降的噪声）、⛔ 写 mapping、⛔ ack。
 * @param {object[]} rows 被读侧跳过的行（`splitFloorSuppressedPendingOf().floorSuppressed`）
 * @returns {string}
 */
export function buildFloorSuppressedLineOf(rows) {
  const list = (Array.isArray(rows) ? rows : []).filter(isObject)
  if (list.length === 0) return ''
  const rounds = list
    .map((row) => (Number.isInteger(row.roundNo) ? row.roundNo : null))
    .filter((roundNo) => roundNo !== null)
    .sort((a, b) => a - b)
  const shown = rounds.slice(0, 10)
  const roundText = shown.length === 0
    ? ''
    : `（R${shown.join('、R')}${rounds.length > shown.length ? ` 等 ${rounds.length} 轮` : ''}）`
  return `地板外无归属：另有 ${list.length} 轮${roundText}已超 ${LIVE_FLOOR_KEEP_ROUNDS} 轮/${LIVE_FLOOR_3H_MS / 3600000}h 地板且判定无归属 ⇒ 本轮不再逐轮提醒（账本原样保留、⛔ 未 ack/未改映射；可用 \`superagent_context_attribution(action:"check")\` 查全部）。`
}

// ---------------------------------------------------------------------------
// 账本结构：空文档 / 归一 / 摘要
// ---------------------------------------------------------------------------

/** 空账本（纯函数）。 */
export function emptyContextAttributionState() {
  return {
    schemaVersion: CONTEXT_ATTRIBUTION_SCHEMA_VERSION,
    sessions: {},
    rounds: [],
    scopeReorgs: [],
    stale: {},
    // F11/R6：未归属积压 signature 记录（逐会话；旧账本无该键 ⇒ 空对象，⛔ schemaVersion bump）。
    backlog: {},
  }
}

/** 归一单条 round 行（坏行 ⇒ null，不静默改语义）。 */
function normalizeRoundRow(raw) {
  if (!isObject(raw)) return null
  const roundNo = Number.isInteger(raw.roundNo) && raw.roundNo > 0 ? raw.roundNo : null
  if (roundNo === null) return null
  const attribution = isObject(raw.attribution)
    ? {
        targets: (Array.isArray(raw.attribution.targets) ? raw.attribution.targets : []).map(trimOf).filter((key) => key !== ''),
        noOwner: raw.attribution.noOwner === true,
        reason: trimOf(raw.attribution.reason),
        note: trimOf(raw.attribution.note),
        ackAt: trimOf(raw.attribution.ackAt),
        ackBy: trimOf(raw.attribution.ackBy),
        // F11/R6：工具证据自动归属的**只增字段**（旧行缺省 ⇒ 不出现，形状不变）。
        ...(trimOf(raw.attribution.source) === CONTEXT_AUTO_ACK_SOURCE ? { source: CONTEXT_AUTO_ACK_SOURCE } : {}),
        ...(Array.isArray(raw.attribution.evidence) && raw.attribution.evidence.length > 0
          ? {
              evidence: raw.attribution.evidence
                .filter(isObject)
                .slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceRows)
                .map((row) => ({
                  tool: trimOf(row.tool).slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceToolChars) || 'tool',
                  chainId: trimOf(row.chainId),
                  count: Number.isInteger(row.count) && row.count > 0 ? row.count : 1,
                  via: row.via === 'previous-round' ? 'previous-round' : (row.via === 'result' ? 'result' : 'call'),
                  ...(Number.isInteger(row.roundNo) && row.roundNo > 0 ? { roundNo: row.roundNo } : {}),
                })),
            }
          : {}),
        ...(isObject(raw.attribution.reactionOf) && Number.isInteger(raw.attribution.reactionOf.roundNo)
          ? {
              reactionOf: {
                roundNo: raw.attribution.reactionOf.roundNo,
                chainId: trimOf(raw.attribution.reactionOf.chainId),
              },
            }
          : {}),
      }
    : null
  return {
    roundNo,
    seqMin: Number.isInteger(raw.seqMin) && raw.seqMin >= 0 ? raw.seqMin : 0,
    seqMax: Number.isInteger(raw.seqMax) && raw.seqMax >= 0 ? raw.seqMax : 0,
    sessionId: trimOf(raw.sessionId),
    workspace: trimOf(raw.workspace),
    turn: Number.isInteger(raw.turn) ? raw.turn : null,
    reason: trimOf(raw.reason),
    closedAt: trimOf(raw.closedAt),
    status: raw.status === 'acked' ? 'acked' : 'pending',
    ...(attribution === null ? {} : { attribution }),
    wake: isObject(raw.wake)
      ? {
          at: trimOf(raw.wake.at),
          ok: raw.wake.ok === true,
          code: trimOf(raw.wake.code) || null,
          mode: trimOf(raw.wake.mode) || null,
          targetSessionId: trimOf(raw.wake.targetSessionId) || null,
        }
      : null,
  }
}

/** 归一账本（未知字段丢弃；坏行跳过；永不抛）。 */
export function normalizeContextAttributionState(raw) {
  const doc = emptyContextAttributionState()
  const source = isObject(raw) ? raw : {}
  const sessions = isObject(source.sessions) ? source.sessions : {}
  for (const [sessionId, row] of Object.entries(sessions)) {
    const id = trimOf(sessionId)
    if (id === '' || !isObject(row)) continue
    doc.sessions[id] = {
      sessionId: id,
      workspace: trimOf(row.workspace),
      roundNo: Number.isInteger(row.roundNo) && row.roundNo >= 0 ? row.roundNo : 0,
      lastSeq: Number.isInteger(row.lastSeq) && row.lastSeq >= 0 ? row.lastSeq : 0,
      lastTurn: Number.isInteger(row.lastTurn) ? row.lastTurn : null,
      baselineSource: trimOf(row.baselineSource),
      baselineRoundNo: Number.isInteger(row.baselineRoundNo) && row.baselineRoundNo >= 0 ? row.baselineRoundNo : 0,
      baselineSeq: Number.isInteger(row.baselineSeq) && row.baselineSeq >= 0 ? row.baselineSeq : 0,
      updatedAt: trimOf(row.updatedAt),
    }
  }
  // 早期版本 C6：去重键＝`sessionId#roundNo`（同工作区多 lead 会话同号轮都必须保留；旧行缺 sessionId 按 `#roundNo` 兼容）。
  const seen = new Set()
  for (const row of Array.isArray(source.rounds) ? source.rounds : []) {
    const normalized = normalizeRoundRow(row)
    if (normalized === null) continue
    const identity = roundIdentityOf(normalized)
    if (seen.has(identity)) continue
    seen.add(identity)
    doc.rounds.push(normalized)
  }
  for (const row of Array.isArray(source.scopeReorgs) ? source.scopeReorgs : []) {
    if (!isObject(row)) continue
    const scopeId = trimOf(row.scopeId)
    if (scopeId === '') continue
    doc.scopeReorgs.push({
      scopeId,
      at: trimOf(row.at),
      status: row.status === 'acked' ? 'acked' : 'pending',
      itemKeys: (Array.isArray(row.itemKeys) ? row.itemKeys : []).map(trimOf).filter((key) => key !== ''),
      originSessionId: trimOf(row.originSessionId),
      ackAt: trimOf(row.ackAt),
      ackBy: trimOf(row.ackBy),
      wake: isObject(row.wake) ? { at: trimOf(row.wake.at), ok: row.wake.ok === true, code: trimOf(row.wake.code) || null } : null,
    })
  }
  const stale = isObject(source.stale) ? source.stale : {}
  for (const [taskKey, row] of Object.entries(stale)) {
    const key = trimOf(taskKey)
    if (key === '' || !isObject(row)) continue
    doc.stale[key] = {
      taskKey: key,
      signature: trimOf(row.signature),
      scopeId: trimOf(row.scopeId),
      itemKey: trimOf(row.itemKey),
      relevantAt: trimOf(row.relevantAt),
      filesMaxMtime: trimOf(row.filesMaxMtime),
      lastRemindedAt: trimOf(row.lastRemindedAt),
      lastResult: isObject(row.lastResult) ? { ok: row.lastResult.ok === true, code: trimOf(row.lastResult.code) || null } : null,
      // 整 scope 一条 ack 收口的**只增字段**（旧行缺省 ⇒ 不出现，形状不变）。
      ...(trimOf(row.ackAt) === '' ? {} : { ackAt: trimOf(row.ackAt) }),
      ...(trimOf(row.ackBy) === '' ? {} : { ackBy: trimOf(row.ackBy) }),
    }
  }
  // F11/R6：积压 signature 记录（只增字段；坏行跳过）。
  const backlog = isObject(source.backlog) ? source.backlog : {}
  for (const [rawSessionId, row] of Object.entries(backlog)) {
    const sessionId = trimOf(rawSessionId)
    if (sessionId === '' || !isObject(row)) continue
    doc.backlog[sessionId] = {
      sessionId,
      signature: trimOf(row.signature),
      count: Number.isInteger(row.count) && row.count >= 0 ? row.count : 0,
      notifiedAt: trimOf(row.notifiedAt),
      updatedAt: trimOf(row.updatedAt),
    }
  }
  return doc
}

/** 账本的 workspace 级空结构（写 state 时只保证字段存在）。 */
function ensureAttributionOnLiveState(live) {
  const normalized = normalizeContextAttributionState(live?.contextAttribution)
  live.contextAttribution = normalized
  return normalized
}

/** 有界裁剪：pending 永不裁；acked 按 roundNo 保留最后 `maxRounds` 条。 */
function pruneAttributionDoc(doc) {
  const limits = CONTEXT_ATTRIBUTION_LIMITS
  const pending = doc.rounds.filter((row) => row.status === 'pending').sort(compareRoundsAsc)
  // 早期版本 C6：acked 裁剪按时间（closedAt）+ roundNo/sessionId 稳定排序（多会话同号轮不互相挤占）。
  const acked = doc.rounds.filter((row) => row.status === 'acked').sort((a, b) => {
    const atCompare = trimOf(b.closedAt).localeCompare(trimOf(a.closedAt))
    if (atCompare !== 0) return atCompare
    if (b.roundNo !== a.roundNo) return b.roundNo - a.roundNo
    return trimOf(b.sessionId).localeCompare(trimOf(a.sessionId))
  })
  const keptAcked = acked.slice(0, Math.max(0, limits.maxRounds - pending.length))
  doc.rounds = [...pending, ...keptAcked].sort(compareRoundsAsc)
  const sessionRows = Object.values(doc.sessions).sort((a, b) => trimOf(b.updatedAt).localeCompare(trimOf(a.updatedAt)))
  for (const row of sessionRows.slice(limits.maxSessions)) delete doc.sessions[row.sessionId]
  const pendingReorgs = doc.scopeReorgs.filter((row) => row.status === 'pending')
  const ackedReorgs = doc.scopeReorgs.filter((row) => row.status !== 'pending').slice(-Math.max(0, limits.maxScopeReorgs - pendingReorgs.length))
  doc.scopeReorgs = [...pendingReorgs, ...ackedReorgs]
  const staleRows = Object.values(doc.stale).sort((a, b) => trimOf(b.lastRemindedAt).localeCompare(trimOf(a.lastRemindedAt)))
  for (const row of staleRows.slice(limits.maxStaleRecords)) delete doc.stale[row.taskKey]
  // F11/R6：积压记录按会话上限有界（最旧优先淘汰；计数随 ack 的低阈值复位不受此裁剪影响）。
  if (!isObject(doc.backlog)) doc.backlog = {}
  const backlogRows = Object.values(doc.backlog).sort((a, b) => trimOf(b.updatedAt).localeCompare(trimOf(a.updatedAt)))
  for (const row of backlogRows.slice(limits.maxSessions)) delete doc.backlog[row.sessionId]
  return doc
}

/**
 * 待 ack 轮次（按 roundNo → sessionId 升序；多会话同号轮都保留）。
 *
 * 早期版本 R3/X3③（用户原话「其它会话的本来应该直接排除出去」）：`sessionId` 为**新增可选**形参。
 *  - 不传 / 传空 ⇒ **全量**（与旧调用逐字一致；纯函数/旧调用方零回归）；
 *  - 传值 ⇒ 复用单一过滤器 `roundMatchesSession`（本会话行 + 旧行缺 sessionId 的兼容行；⛔ 第二套判定）。
 * 账本仍保留全部轮次（读侧过滤，⛔ 删行/改状态 ⇒ 可审计/可回捞）。
 * @param {object} state storage.readState() 结果
 * @param {string} [sessionId] 调用会话 id（缺省=全量口径）
 */
export function pendingRoundsOf(state, sessionId) {
  const doc = normalizeContextAttributionState(isObject(state) ? state.contextAttribution : undefined)
  const scope = trimOf(sessionId)
  return doc.rounds
    .filter((row) => row.status === 'pending' && roundMatchesSession(row, scope))
    .sort(compareRoundsAsc)
}

// ---------------------------------------------------------------------------
// 每轮标注只读索引（早期版本 F4-1 / scope item F4；**纯函数、零 IO、只读**）
//
// 用户口径（lead-decisions Q37 U1/U2，逐字见范围审阅 §1）：
//  - **标注优先、内容推断 fallback**：cut（F4-2）先查本索引的轮次标注；无标注才走 provenance；
//  - **共享轮（一轮多任务）＝全部相关任务终态后才切**：索引给出 targets/chainIds 供 F4-2 判定；
//  - noOwner 轮**不参与标注裁剪**（走既有 3 轮 ∩ 3h 时间地板）；mapping 不写 noOwner（沿用现状）。
//
// 数据源单一权威：
//  - 轮次标注＝`state.contextAttribution.rounds[]`（唯一权威；targets[]/noOwner/seqMin–seqMax/sessionId/ackAt）；
//  - mapping `tasks[].rounds`＝持久兜底（G4：state rounds 上限 500 行，旧 acked 行被裁后仍可从映射表看到
//    「这些轮属该任务」；缺 seq/时间 ⇒ `source:'mapping'` + `missingTime`，cut 侧 fail-closed）；
//  - task→chain 解析：v2 行内 `chainId` 优先；v1/scope 级任务经 `state.scopes[scopeId].items[key]` 的
//    `chainId`/`ticketId`（ticketId 再经 `state.tickets[ticketId].chainId`）；解析不到 ⇒ `chainIds:[]`（⛔ 不猜）。
//  - sessionId#roundNo 维度（早期版本 C6）：mapping rounds 只有数字 ⇒ 绝不拿数字跨会话猜归属；显式 `sessionId`
// 过滤时只留本会话行 + 旧行缺 sessionId 的兼容行（与 `roundMatchesSession` 同口径）。
//
// 复用单一来源（⛔ 第二套）：normalizeContextAttributionState/normalizeRoundRow/roundMatchesSession、
// context-export 的 normalizeContextMapping/flattenContextTasks/resolveContextTaskAddress。
// 坏输入/坏行 ⇒ 永不抛；计数入 `notes`（监控 fail-soft，⛔ 放大切割面）。
// ---------------------------------------------------------------------------

/** 索引摘要里「任务分布」条数上限（只读监控有界输出；不持久化）。 */
const ROUND_ANNOTATION_TOP_TASKS = 5

/** `state.scopes` 归一为 `scopeId → scope 行`（生产=数组；兼容对象键写法；坏行忽略，永不抛）。 */
function scopeRowsByIdOf(state) {
  const scopes = isObject(state) ? state.scopes : undefined
  const map = new Map()
  if (Array.isArray(scopes)) {
    for (const row of scopes) {
      if (!isObject(row)) continue
      const id = trimOf(row.id) || trimOf(row.scopeId)
      if (id !== '') map.set(id, row)
    }
    return map
  }
  if (isObject(scopes)) {
    for (const [key, row] of Object.entries(scopes)) {
      if (!isObject(row)) continue
      const id = trimOf(row.id) || trimOf(row.scopeId) || trimOf(key)
      if (id !== '') map.set(id, row)
    }
  }
  return map
}

/** scope.items 归一为行数组（生产=数组；兼容对象键写法）。 */
function scopeItemsOf(scope) {
  const items = isObject(scope) ? scope.items : undefined
  if (Array.isArray(items)) return items.filter(isObject)
  if (isObject(items)) return Object.values(items).filter(isObject)
  return []
}

/** ticketId → chainId（`state.tickets` 单一来源；读不到 ⇒ ''，⛔ 不猜）。 */
function ticketChainIdOf(state, ticketId) {
  const id = trimOf(ticketId)
  if (id === '') return ''
  const tickets = isObject(state) ? state.tickets : undefined
  if (isObject(tickets) && isObject(tickets[id])) return trimOf(tickets[id].chainId)
  if (Array.isArray(tickets)) {
    const row = tickets.find((item) => isObject(item) && trimOf(item.id) === id)
    if (isObject(row)) return trimOf(row.chainId)
  }
  return ''
}

/**
 * 映射行 → 链号数组（解析顺序写死：行内 chainId → state scope item.chainId → item.ticketId→ticket.chainId → 行 ticketId）。
 * 解析不到 ⇒ `[]`（⛔ 不猜；cut 侧按无标注 fail-closed）。
 */
function mappingRowChainIdsOf(row, scopeById, state) {
  if (!isObject(row)) return []
  const direct = trimOf(row.chainId)
  if (direct !== '') return [direct]
  const scopeId = trimOf(row.scopeId)
  if (scopeId !== '') {
    const scope = scopeById.get(scopeId)
    if (isObject(scope)) {
      const itemKey = trimOf(row.scopeItemKey)
      const item = scopeItemsOf(scope).find((candidate) => {
        const key = trimOf(candidate.key)
        if (key === '') return false
        return itemKey !== '' ? key === itemKey : key === trimOf(row.key)
      })
      if (isObject(item)) {
        const itemChain = trimOf(item.chainId)
        if (itemChain !== '') return [itemChain]
        const itemTicket = trimOf(item.ticketId)
        if (itemTicket !== '') {
          const chain = ticketChainIdOf(state, itemTicket)
          if (chain !== '') return [chain]
        }
      }
    }
  }
  const ticketChain = ticketChainIdOf(state, trimOf(row.ticketId))
  return ticketChain === '' ? [] : [ticketChain]
}

/**
 * 每轮标注只读索引（F4-2 cut 消费 / F4-1 监控派生共用；**纯函数、零 IO、永不抛**）。
 *
 * @param {{state?:object, mapping?:object, sessionId?:string}} [input]
 *  - `state`：storage.readState() 结果（读 `state.contextAttribution` + `state.scopes`/`state.tickets` 链解析源）；
 *  - `mapping`：context-export 读到的映射表（**可选**：不传 ⇒ chainIds 全 [] 且不计 unknownKeys，
 * 给只看标注分布的监控快照用；传空映射 ⇒ 全部 target 按解析不到计 unknownKeys）；
 *  - `sessionId`：只看该会话（空 ⇒ 全量视图；旧行缺 sessionId 按兼容口径纳入）。
 * @returns {{ok:boolean, byRange:object[], byTask:object, noOwnerRounds:object[], stats:object, notes:object}}
 *  - `byRange[]`：`{fromSeq,toSeq,roundNo,sessionId,targets,noOwner,chainIds,ackAt,source:'state'|'mapping'}`
 *    （known seq 升序在前；`source:'mapping'` 为 G4 兜底行，fromSeq/toSeq=0、sessionId=''、ackAt=''，cut 侧 fail-closed）；
 *  - `byTask{target}`：`{rounds:number[], chainIds:string[], lastSeqMax:number}`（rounds 升序；noOwner 轮不计入）；
 *  - `noOwnerRounds[]`：`{roundNo,sessionId,fromSeq,toSeq,ackAt}`；
 *  - `stats`：`{rounds,acked,noOwner,multiTarget}`（rounds=本作用域归一后账本行数；acked=有效标注行数）；
 *  - `notes`：`{badRows,unknownKeys,mappingFallbackRounds,missingTime}`（坏行计数 / 无法解析到链的 distinct
 *    target 数 / 映射兜底轮数 / 缺时间轮数；只读可观测，⛔ 不作 cut 判据）。
 */
export function buildRoundAnnotationIndex(input = {}) {
  const i = isObject(input) ? input : {}
  const state = isObject(i.state) ? i.state : {}
  const sessionId = trimOf(i.sessionId)
  const mappingProvided = isObject(i.mapping)
  const notes = { badRows: 0, unknownKeys: 0, mappingFallbackRounds: 0, missingTime: 0 }
  // 坏行可观测：归一前逐行计数（normalizeContextAttributionState 静默丢弃坏行/重复行）。
  const rawRounds = isObject(state.contextAttribution) && Array.isArray(state.contextAttribution.rounds) ? state.contextAttribution.rounds : []
  for (const raw of rawRounds) if (normalizeRoundRow(raw) === null) notes.badRows += 1
  const doc = normalizeContextAttributionState(state.contextAttribution)
  const scopeById = scopeRowsByIdOf(state)
  let normalizedMapping = null
  if (mappingProvided) {
    try { normalizedMapping = normalizeContextMapping(i.mapping).mapping } catch { normalizedMapping = null }
  }
  const targetCache = new Map()
  const resolveTarget = (target) => {
    const cached = targetCache.get(target)
    if (cached !== undefined) return cached
    let chainIds = []
    if (normalizedMapping !== null) {
      try {
        const resolved = resolveContextTaskAddress(normalizedMapping, target)
        if (resolved.ok === true) chainIds = mappingRowChainIdsOf(resolved.row, scopeById, state)
      } catch { chainIds = [] }
    }
    const value = { chainIds }
    targetCache.set(target, value)
    return value
  }
  const unknownTargets = new Set()
  const byTask = {}
  const byRange = []
  const noOwnerRounds = []
  const aggregateTask = (target, chainIds, roundNo, seqMax) => {
    const row = byTask[target] ?? (byTask[target] = { rounds: [], chainIds: [], lastSeqMax: 0 })
    if (!row.rounds.includes(roundNo)) row.rounds.push(roundNo)
    for (const chainId of chainIds) if (!row.chainIds.includes(chainId)) row.chainIds.push(chainId)
    if (Number.isInteger(seqMax) && seqMax > row.lastSeqMax) row.lastSeqMax = seqMax
  }
  const rows = doc.rounds.filter((row) => roundMatchesSession(row, sessionId))
  const stateRoundNos = new Set(doc.rounds.map((row) => row.roundNo))
  let acked = 0
  let noOwnerCount = 0
  let multiTargetCount = 0
  for (const row of rows) {
    if (row.status !== 'acked') continue
    const attribution = isObject(row.attribution) ? row.attribution : null
    if (attribution === null) { notes.badRows += 1; continue }
    const targets = Array.isArray(attribution.targets) ? attribution.targets.map(trimOf).filter((key) => key !== '') : []
    const noOwner = attribution.noOwner === true
    if (targets.length === 0 && noOwner !== true) { notes.badRows += 1; continue }
    const ackAt = trimOf(attribution.ackAt)
    const chainIds = []
    const targetChains = new Map()
    if (noOwner !== true) {
      for (const target of targets) {
        const resolved = resolveTarget(target)
        targetChains.set(target, resolved.chainIds)
        for (const chainId of resolved.chainIds) if (!chainIds.includes(chainId)) chainIds.push(chainId)
        if (mappingProvided && resolved.chainIds.length === 0) unknownTargets.add(target)
      }
    }
    acked += 1
    if (noOwner === true) noOwnerCount += 1
    if (noOwner !== true && targets.length > 1) multiTargetCount += 1
    if (ackAt === '' && trimOf(row.closedAt) === '') notes.missingTime += 1
    byRange.push({
      fromSeq: row.seqMin,
      toSeq: row.seqMax,
      roundNo: row.roundNo,
      sessionId: row.sessionId,
      targets: [...targets],
      noOwner,
      chainIds,
      ackAt,
      source: 'state',
    })
    if (noOwner === true) noOwnerRounds.push({ roundNo: row.roundNo, sessionId: row.sessionId, fromSeq: row.seqMin, toSeq: row.seqMax, ackAt })
    else for (const target of targets) aggregateTask(target, targetChains.get(target) ?? [], row.roundNo, row.seqMax)
  }
  // G4 兜底：映射表持久 rounds 里、账本已无症状的轮次（state 500 上限裁掉的旧 acked 行）⇒ 只读补全。
  // 只按「state 里是否存在该 roundNo（任意会话）」判断 ⇒ 跨会话同号轮不拿数字猜归属；缺 seq/时间标 missingTime。
  if (normalizedMapping !== null) {
    let mappingRows = []
    try { mappingRows = flattenContextTasks(normalizedMapping) } catch { mappingRows = [] }
    const fallbackByRound = new Map()
    for (const row of mappingRows) {
      const mappingRounds = Array.isArray(row.rounds) ? row.rounds.filter((roundNo) => Number.isInteger(roundNo) && roundNo > 0) : []
      if (mappingRounds.length === 0) continue
      const chainIds = mappingRowChainIdsOf(row, scopeById, state)
      const key = trimOf(row.key)
      for (const roundNo of mappingRounds) {
        if (stateRoundNos.has(roundNo)) continue
        const agg = fallbackByRound.get(roundNo) ?? { roundNo, targets: [], chainIds: [], chainsByTarget: new Map() }
        if (key !== '' && !agg.targets.includes(key)) agg.targets.push(key)
        if (key !== '') agg.chainsByTarget.set(key, chainIds)
        for (const chainId of chainIds) if (!agg.chainIds.includes(chainId)) agg.chainIds.push(chainId)
        fallbackByRound.set(roundNo, agg)
      }
    }
    for (const agg of [...fallbackByRound.values()].sort((a, b) => a.roundNo - b.roundNo)) {
      byRange.push({
        fromSeq: 0,
        toSeq: 0,
        roundNo: agg.roundNo,
        sessionId: '',
        targets: agg.targets,
        noOwner: false,
        chainIds: agg.chainIds,
        ackAt: '',
        source: 'mapping',
      })
      notes.mappingFallbackRounds += 1
      notes.missingTime += 1
      for (const target of agg.targets) aggregateTask(target, agg.chainsByTarget.get(target) ?? [], agg.roundNo, 0)
    }
  }
  // seq 升序（known seq 在前；mapping 兜底无 seq ⇒ 置后，cut 侧不会按 seq 命中）。
  byRange.sort((a, b) => {
    const aKnown = a.fromSeq > 0 ? 0 : 1
    const bKnown = b.fromSeq > 0 ? 0 : 1
    if (aKnown !== bKnown) return aKnown - bKnown
    if (a.fromSeq !== b.fromSeq) return a.fromSeq - b.fromSeq
    if (a.toSeq !== b.toSeq) return a.toSeq - b.toSeq
    if (a.roundNo !== b.roundNo) return a.roundNo - b.roundNo
    return trimOf(a.sessionId).localeCompare(trimOf(b.sessionId))
  })
  const byTaskSorted = {}
  for (const key of Object.keys(byTask).sort((a, b) => a.localeCompare(b))) {
    const row = byTask[key]
    row.rounds.sort((a, b) => a - b)
    row.chainIds.sort((a, b) => a.localeCompare(b))
    byTaskSorted[key] = row
  }
  notes.unknownKeys = unknownTargets.size
  return {
    ok: true,
    byRange,
    byTask: byTaskSorted,
    noOwnerRounds,
    stats: { rounds: rows.length, acked, noOwner: noOwnerCount, multiTarget: multiTargetCount },
    notes,
  }
}

/** 索引 → 有界只读摘要（看板/工具 check 用；⛔ 不下发全量 byRange，避免 payload 膨胀）。 */
function annotationSummaryOf(index) {
  const source = isObject(index) ? index : {}
  const byTask = isObject(source.byTask) ? source.byTask : {}
  const tasks = Object.keys(byTask).map((key) => {
    const row = isObject(byTask[key]) ? byTask[key] : {}
    const rounds = Array.isArray(row.rounds) ? row.rounds.length : 0
    const chainIds = Array.isArray(row.chainIds) ? row.chainIds.filter((value) => typeof value === 'string' && value !== '').slice(0, 3) : []
    return { key, rounds, chainIds }
  })
  tasks.sort((a, b) => b.rounds - a.rounds || a.key.localeCompare(b.key))
  const stats = isObject(source.stats) ? source.stats : {}
  const notes = isObject(source.notes) ? source.notes : {}
  const countOf = (value) => (Number.isInteger(value) && value >= 0 ? value : 0)
  return {
    ok: source.ok === true,
    stats: {
      rounds: countOf(stats.rounds),
      acked: countOf(stats.acked),
      noOwner: countOf(stats.noOwner),
      multiTarget: countOf(stats.multiTarget),
    },
    taskCount: tasks.length,
    topTasks: tasks.slice(0, ROUND_ANNOTATION_TOP_TASKS),
    notes: {
      badRows: countOf(notes.badRows),
      unknownKeys: countOf(notes.unknownKeys),
      mappingFallbackRounds: countOf(notes.mappingFallbackRounds),
      missingTime: countOf(notes.missingTime),
    },
  }
}

/**
 * 只读摘要（工具 check / 看板行共用；有界）。
 * @param {object} state storage.readState() 结果
 * @param {{recentLimit?:number, mapping?:object, sessionId?:string, pendingSessionId?:string}} [options]
 *  - `mapping`/`sessionId`：可选；传映射表 ⇒ `annotation.topTasks[].chainIds` 可按 scope→chain 解析
 *    （不传 ⇒ 仍是纯读 state 的标注分布，⛔ 不误报 unknownKeys）。
 *    ⚠ `sessionId` 仍是**标注索引**作用域（cut 侧同口径，语义不变）。
 *  - `pendingSessionId`（早期版本 R3/X3③ 新增可选）：传值 ⇒ `pending`/`pendingCount`/`backlog.pendingTotal`
 *    按该会话收敛（复用 `pendingRoundsOf`+`roundMatchesSession` 单一来源）；另给全量审计口径
 *    `pendingAllCount`/`pendingOtherSessionCount`。不传 ⇒ 与旧调用**逐字一致**（看板 `board.js` 不传，口径不变）。
 *  - `pendingNowMs`（R4/X3④ 新增可选；缺省 `Date.now()`）：地板判定时钟（测试可注入）。
 *    **三态**（只增、不改既有三字段语义）：
 *    ① 传 `pendingSessionId` **且** 传 `floorSuppress !== true`（缺省）⇒
 *       `pending`/`pendingCount`/`backlog.pendingTotal` **收敛到本会话且剔除「地板外确定无归属」**（默认 noOwner），
 *       被剔除量另给 `floorSuppressedCount`/`floorSuppressedRounds`（账本原样，可审计/可回捞）；
 *    ② 传 `pendingSessionId` **且** `floorSuppress === true` ⇒ 不做地板剔除（纯会话收敛；R3 原行为）；
 *    ③ 不传 `pendingSessionId` ⇒ 与旧调用**逐字一致**（看板/旧调用零回归）。
 */
export function buildContextAttributionSnapshot(state, options = {}) {
  const opts = isObject(options) ? options : {}
  const recentLimit = Number.isInteger(opts.recentLimit) && opts.recentLimit > 0 ? opts.recentLimit : 5
  const pendingScope = trimOf(opts.pendingSessionId)
  const doc = normalizeContextAttributionState(isObject(state) ? state.contextAttribution : undefined)
  // 全量 pending（审计/兼容口径：不传 pendingSessionId 时即下方 pending 本体）。
  const pendingAll = pendingRoundsOf(state)
  const scopedPending = pendingScope === ''
    ? pendingAll
    : pendingRoundsOf(state, pendingScope)
  // R4/X3④「默认 noOwner」读侧降噪：**只在有会话作用域时**生效（无作用域＝旧口径逐字不变）。
  let pending = scopedPending
  let floorSuppressed = []
  if (pendingScope !== '' && opts.floorSuppress !== true) {
    try {
      const split = splitFloorSuppressedPendingOf(scopedPending, {
        sessionId: pendingScope,
        nowMs: Number.isFinite(opts.pendingNowMs) ? opts.pendingNowMs : Date.now(),
      })
      pending = split.active
      floorSuppressed = split.floorSuppressed
    } catch {
      pending = scopedPending
      floorSuppressed = []
    }
  }
  const acked = doc.rounds.filter((row) => row.status === 'acked').sort((a, b) => {
    if (b.roundNo !== a.roundNo) return b.roundNo - a.roundNo
    return trimOf(b.sessionId).localeCompare(trimOf(a.sessionId))
  }).slice(0, recentLimit)
  const reorgsPending = doc.scopeReorgs.filter((row) => row.status === 'pending')
  const sessions = Object.values(doc.sessions).map((row) => ({
    sessionId: row.sessionId,
    roundNo: row.roundNo,
    lastSeq: row.lastSeq,
    lastTurn: row.lastTurn,
    baselineSource: row.baselineSource,
    updatedAt: row.updatedAt,
  }))
  // 早期版本 F4-1：每轮标注只读派生（F4-2 cut 消费同一纯函数索引；这里只下发有界摘要）。
  // ⛔ 不改既有 pending/ackedRecent/counts/needsAttention 口径（纯附加只读字段）。
  const annotation = (() => {
    try {
      return annotationSummaryOf(buildRoundAnnotationIndex({ state, mapping: opts.mapping, sessionId: opts.sessionId }))
    } catch {
      return annotationSummaryOf(null)
    }
  })()
  return {
    ok: true,
    pendingCount: pending.length,
    // 早期版本 R3/X3③：全量审计口径（只增字段；不传 pendingSessionId 时恒等于 pendingCount、另计 0）。
    pendingAllCount: pendingAll.length,
    pendingOtherSessionCount: pendingAll.length - pending.length,
    // 本快照 pending 的会话作用域（null ⇒ 全量口径＝旧行为逐字一致）。
    pendingSessionId: pendingScope === '' ? null : pendingScope,
    // R4/X3④：地板外「确定无归属」被读侧跳过的量（只增字段；无作用域/看板口径恒为 0 且 rounds 为空）。
    // 账本未改动任何行 ⇒ 需要审计/回捞时用 `pendingAllCount` 或显式 `sessionId` 逃生口。
    floorSuppressedCount: floorSuppressed.length,
    floorSuppressedRounds: floorSuppressed.map((row) => row.roundNo),
    pending: pending.map((row) => ({
      roundNo: row.roundNo,
      seqMin: row.seqMin,
      seqMax: row.seqMax,
      sessionId: row.sessionId,
      turn: row.turn,
      closedAt: row.closedAt,
      wakeOk: isObject(row.wake) ? row.wake.ok === true : null,
    })),
    ackedRecent: acked.map((row) => ({
      roundNo: row.roundNo,
      sessionId: row.sessionId,
      status: row.status,
      targets: isObject(row.attribution) ? row.attribution.targets : [],
      noOwner: isObject(row.attribution) ? row.attribution.noOwner === true : false,
      ackAt: isObject(row.attribution) ? row.attribution.ackAt : '',
    })),
    scopeReorgsPending: reorgsPending.map((row) => ({ scopeId: row.scopeId, at: row.at, itemKeys: row.itemKeys })),
    staleCount: Object.keys(doc.stale).length,
    // F11/R6：未归属积压只读投影（阈值/本会话 pending 数/已通知记录；⛔ 不改 pending/ackedRecent 口径）。
    backlog: {
      threshold: CONTEXT_BACKLOG_THRESHOLD,
      pendingTotal: pending.length,
      sessions: Object.values(doc.backlog).map((row) => ({
        sessionId: row.sessionId,
        count: row.count,
        signature: row.signature,
        notifiedAt: row.notifiedAt,
      })),
    },
    sessions,
    // 早期版本 F4-1：标注只读派生（有界：stats + topTasks≤5 + notes；⛔ 不下发全量 byRange）。
    annotation,
  }
}

// ---------------------------------------------------------------------------
// 轮次检测（只按真实用户消息切轮；与 P3 buildRoundsFromEvents 同口径）
// ---------------------------------------------------------------------------

/**
 * 纯轮次追踪器：按会话事件顺序累计 round（可单测；不触碰 IO/state）。
 *
 * 语义（与 P3 `buildRoundsFromEvents` 同口径）：
 *  - 只有 `isRealUserRoundMessageEvent` 命中才开新 round；同一 turn 只开一次（多用户消息同 turn 不虚增）；
 *  - round 在「该真实用户轮所在 turn 的 `turn/end`」关闭（关闭时刻=代码检测到的「一轮结束」）；
 *  - 之后的「无真实用户消息 turn」（子代理通知/注入唤醒等）继承上一 round，不产生新轮；
 *  - 关闭行含 roundNo/seqMin/seqMax（seqMax=关闭时最后事件 seq）/turn/reason。
 *
 * F11/R6：关闭行另带 `toolEvidence[]`（本轮 `tool/call` 入参 +
 * `tool/result` 内容里的链号/票号命中；**只在轮内收集**，无 open round 的工具事件不计）；
 * `tool/result` 的工具名经内存 `callNames`（callId→name，cap 200）补齐。
 *
 * @param {{sessionId?:string, baselineRoundNo?:number, baselineSeq?:number, baselineTurn?:number}} [input]
 * @returns {{observe:(event:object, now?:()=>string)=>{closed:object[], changed:boolean}, snapshot:()=>object}}
 */
export function createRoundTracker(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = trimOf(i.sessionId)
  let roundNo = Number.isInteger(i.baselineRoundNo) && i.baselineRoundNo >= 0 ? i.baselineRoundNo : 0
  const baselineSeq = Number.isInteger(i.baselineSeq) && i.baselineSeq >= 0 ? i.baselineSeq : 0
  let lastSeq = baselineSeq
  let curTurn = Number.isInteger(i.baselineTurn) ? i.baselineTurn : null
  let confirmedTurn = null
  /** @type {{roundNo:number, seqMin:number, seqMax:number, turn:number|null}|null} */
  let open = null
  const nowFn = typeof i.now === 'function' ? i.now : () => new Date().toISOString()
  // F11/R6：本轮工具证据（关闭行带走；开新轮时清零）＋ callId→工具名内存映射（有界）。
  let roundEvidence = []
  const callNames = new Map()

  const closeOf = (reason) => {
    if (open === null) return null
    const closed = {
      roundNo: open.roundNo,
      seqMin: open.seqMin,
      seqMax: open.seqMax,
      sessionId,
      turn: open.turn,
      reason: textOf(reason),
      closedAt: nowFn(),
      status: 'pending',
      toolEvidence: roundEvidence,
    }
    roundEvidence = []
    open = null
    return closed
  }

  const observe = (event) => {
    const closed = []
    if (!isObject(event)) return { closed, changed: false }
    const seq = Number.isInteger(event.seq) && event.seq > 0 ? event.seq : null
    if (seq !== null) {
      // 初始化基准以前（=已进 P3 历史轮次/已记账）的事件不重复计数（重启幂等）。
      if (seq <= baselineSeq) return { closed, changed: false }
      if (seq <= lastSeq) return { closed, changed: false }
    }
    const data = isObject(event.data) ? event.data : {}
    const type = textOf(event.type)
    const eventTurn = Number.isInteger(data.turn) ? data.turn : null
    // F11/R6：轮内工具证据（open 轮内才收；无 round 的注入/子代理 turn 不计 ⇒ ⛔ 不硬塞）。
    if (type === 'tool/call' || type === 'tool/result') {
      const hit = extractToolEvidenceHitsOf(event, callNames)
      if (hit !== null && open !== null && roundEvidence.length < CONTEXT_AUTO_ACK_LIMITS.maxEvidencePerRound) roundEvidence.push(hit)
    }
    if (type === 'turn/start') {
      // 上一个 turn 没收到 turn/end（崩溃/中断）⇒ 先懒关闭，避免新一轮丢账。
      const lazy = closeOf('turn-start-lazy-close')
      if (lazy !== null) closed.push(lazy)
      if (eventTurn !== null) curTurn = eventTurn
      confirmedTurn = null
    } else if (isRealUserRoundMessageEvent(event)) {
      const turn = eventTurn !== null ? eventTurn : curTurn
      if (confirmedTurn !== null && turn !== null && confirmedTurn === turn) {
        if (open !== null) open.seqMax = Math.max(open.seqMax, seq ?? open.seqMax)
      } else {
        const lazy = closeOf('user-message-lazy-close')
        if (lazy !== null) closed.push(lazy)
        roundNo += 1
        confirmedTurn = turn
        open = {
          roundNo,
          seqMin: seq ?? lastSeq + 1,
          seqMax: seq ?? lastSeq + 1,
          turn,
        }
      }
    } else if (type === 'turn/end') {
      if (eventTurn !== null) curTurn = eventTurn
      const turn = eventTurn !== null ? eventTurn : curTurn
      if (open !== null && (open.turn === null || turn === null || open.turn === turn || confirmedTurn === turn)) {
        // 关闭前把本条 turn/end 的 seq 计入区间（轮结束时刻的最后一个事件）。
        if (seq !== null) open.seqMax = Math.max(open.seqMax, seq)
        const closedRow = closeOf(trimOf(data.reason?.kind) || 'turn-end')
        if (closedRow !== null) closed.push(closedRow)
        confirmedTurn = null
      }
    }
    if (open !== null && seq !== null) open.seqMax = Math.max(open.seqMax, seq)
    if (seq !== null) lastSeq = Math.max(lastSeq, seq)
    if (eventTurn !== null && type !== 'turn/end') curTurn = eventTurn
    return { closed, changed: closed.length > 0 || seq !== null }
  }

  const snapshot = () => ({
    sessionId,
    roundNo,
    lastSeq,
    lastTurn: curTurn,
    openRound: open === null ? null : { ...open },
    baselineSeq,
    evidenceCount: roundEvidence.length,
  })

  return { observe, snapshot }
}

// ---------------------------------------------------------------------------
// 唤醒/提醒文本（代码只给事实+指针+要求；⛔ 不写归属结论）
// ---------------------------------------------------------------------------

/** 轮次行单行描述（早期版本 C6：带会话维度 ⇒ 多 lead 会话同号轮可直接区分/ack）。 */
function roundLineOf(row) {
  const sessionId = trimOf(row?.sessionId)
  const session = sessionId === '' ? '' : `，会话 ${sessionId}`
  return `R${row.roundNo}（seq ${row.seqMin}–${row.seqMax}${Number.isInteger(row.turn) ? `，turn ${row.turn}` : ''}${session}）`
}

/**
 * 每轮唤醒文本（lead 视角；硬性、不可关、与链解耦）。只陈述事实与要求，不含归属判断。
 *
 * F11/R6：附加两段**只读事实**（旧调用不传 ⇒ 文本逐字不变）：
 *  - `autoAck`：本轮已按工具证据自动归属（链叶/source=auto/证据摘要）⇒ 明示无需再 ack 本轮；
 *  - `backlogLine`：未归属积压 >10 行（同一注入点追加；⛔ 不新增注入点）。
 *  - `longSessionLine`：L8 长会话内存提醒（同一注入点追加一行；不传 ⇒ 文本逐字不变）。
 *  - `compressionLine`：R0/X2 链清理期压缩失败提醒（同一注入点追加一行；不传/空 ⇒ 文本逐字不变）。
 *    内容由 `host/chain-cleanup-compression.js#buildChainCleanupCompressionLine` 生成（纯事实 + 只读指针）。
 *  - `floorSuppressedLine`：**R4/X3④ 默认 noOwner 读侧降噪**——超过 3 轮/3h 地板且**确定无归属**的轮次
 *    已从「未 ack 轮次」行移出，此处只给**一行**合计事实（不再逐轮重复提醒；账本原样可审计）。
 *    不传/空 ⇒ 文本**逐字不变**（旧调用零回归）。⚠ 只降显示噪声，⛔ 不 ack / ⛔ 写 mapping。
 * @param {{workspace?:string, closed:object[], pending?:object[], autoAck?:object, backlogLine?:string, longSessionLine?:string, compressionLine?:string, floorSuppressedLine?:string}} input
 * @returns {string}
 */
export function buildContextAttributionWakeText(input = {}) {
  const i = isObject(input) ? input : {}
  const closed = Array.isArray(i.closed) ? i.closed : []
  const pending = Array.isArray(i.pending) ? i.pending : []
  const fresh = closed.slice(0, CONTEXT_ATTRIBUTION_LIMITS.maxWakeRounds)
  // 早期版本 C6：按 `sessionId#roundNo` 身份比较（同号跨会话轮不能被误当「本轮」而漏掉未 ack 提醒）。
  const older = pending.filter((row) => !closed.some((c) => roundIdentityOf(c) === roundIdentityOf(row)))
  const olderShown = older.slice(0, CONTEXT_ATTRIBUTION_LIMITS.maxWakeRounds)
  const lines = []
  lines.push('【上下文划分｜强制·每轮·不可关】')
  lines.push(`新完成轮次：${fresh.map(roundLineOf).join('、') || '（无）'}。`)
  // F11/R6：自动归属事实（本轮已 ack ⇒ 明示无需 lead 再判断；证据可核）。
  if (isObject(i.autoAck)) {
    const roundNo = Number.isInteger(i.autoAck.roundNo) ? i.autoAck.roundNo : null
    const chainId = trimOf(i.autoAck.chainId)
    const target = trimOf(i.autoAck.target) || trimOf(i.autoAck.address)
    const evidenceText = (Array.isArray(i.autoAck.evidence) ? i.autoAck.evidence : [])
      .filter(isObject)
      .slice(0, 3)
      .map((row) => `${trimOf(row.tool) || 'tool'}（${trimOf(row.chainId)}×${Number.isInteger(row.count) ? row.count : 1}）`)
      .join('、')
    const reactionText = isObject(i.autoAck.reactionOf)
      ? `；反应轮（上轮 R${Number.isInteger(i.autoAck.reactionOf.roundNo) ? i.autoAck.reactionOf.roundNo : '?'} 同链）`
      : ''
    lines.push(`自动归属：${roundNo === null ? '本轮' : `R${roundNo}`} 已按工具证据自动标记 → ${target || '（链叶未解析）'}（链 ${chainId || '?'}；source=${CONTEXT_AUTO_ACK_SOURCE}${evidenceText === '' ? '' : `；证据 ${evidenceText}`}${reactionText}）。本轮无需再 ack（如需改判可用 ack 覆盖）。`)
  }
  if (olderShown.length > 0) {
    lines.push(`未 ack 轮次：${olderShown.map(roundLineOf).join('、')}${older.length > olderShown.length ? ` 等 ${older.length} 轮` : ''}（硬性重复提醒；⛔ 无开关可关）。`)
  }
  // R4/X3④：地板外「确定无归属」轮次只给一行合计（默认 noOwner 读侧降噪；⛔ 逐轮刷屏）。  // 不传/空 ⇒ 不追加 ⇒ 文本逐字不变（旧调用零回归）。
  if (trimOf(i.floorSuppressedLine) !== '') lines.push(trimOf(i.floorSuppressedLine))
  // F11/R6：未归属积压行（仅在跨阈值时追加；同一注入点）。
  if (trimOf(i.backlogLine) !== '') lines.push(trimOf(i.backlogLine))
  // L8：长会话内存提醒（命中文案；wake 版带引导句）——同一注入点追加一行。
  if (trimOf(i.longSessionLine) !== '') lines.push(trimOf(i.longSessionLine))
  // R0/X2：链清理期压缩失败（含连续失败）——同一注入点追加一行；去重由调用方按失败身份键判定（幂等）。
  if (trimOf(i.compressionLine) !== '') lines.push(trimOf(i.compressionLine))
  lines.push('要求：判断本轮归属（scope→chain→ticket 或「无归属」）→ 整轮追加对应 ctx（判不了 ⇒ 按无链判定记无归属，⛔ 不硬塞）→ 用 `superagent_context_attribution(action:"ack", rounds:[…])` 记账。')
  lines.push(`指针：\`superagent_context_attribution(action:"check")\`｜映射 \`${CONTEXT_MAPPING_REL}\`（追加目标＝scope→chain→ticket 树地址，如 \`S-…/C-…/T-…\`；旧 task key 兼容寻址）｜⛔ 代码不判归属、⛔ 不阻断链/票派发。`)
  return lines.join('\n')
}

/**
 * 陈旧提醒文本（watchdog 通道；**按 scope 聚合一条**；⛔ 不建票不派单）。
 *
 * 入参同 scope 多候选 ⇒ 一条文本带 items 列表（受 `CONTEXT_ATTRIBUTION_LIMITS.maxWakeRounds` 之外的
 * 行 10 上限保护）；末行给整 scope 收口指针（`ack scopeId`）。
 */
export function buildStaleReminderText(candidates) {
  const rows = (Array.isArray(candidates) ? candidates : []).filter(isObject)
  if (rows.length === 0) return ''
  const scopeIds = [...new Set(rows.map((row) => trimOf(row.scopeId)).filter((id) => id !== ''))]
  const scopeLabel = scopeIds.length === 1 ? `scope ${scopeIds[0]}` : 'scope'
  const lines = [`【上下文陈旧｜已绑定链/已动工】${scopeLabel} 的 ctx/contextRefs 文件早于最新相关归属事件，可能需要追加（仅提醒；⛔ 不建票/不派单）：`]
  for (const row of rows.slice(0, 10)) {
    lines.push(`- scope ${row.scopeId || '-'} item ${row.itemKey || '-'}（task ${row.taskKey}${row.address ? `｜树地址 ${row.address}` : ''}）：文件 mtime=${row.filesMaxMtime || '缺失'} < 最新相关事件 ${row.relevantAt || '-'}`)
  }
  if (rows.length > 10) lines.push(`- …另 ${rows.length - 10} 项（见 \`superagent_context_attribution(action:"check")\`）`)
  const ackPointer = scopeIds.length === 1
    ? `；整 scope 收口：\`superagent_context_attribution(action:"ack", scopeId:"${scopeIds[0]}")\`（不隐式 ack 未判断轮次）`
    : ''
  lines.push(`指针：\`superagent_context_attribution(action:"check")\`${ackPointer}；仍在会话 3 轮/3h 地板内。`)
  return lines.join('\n')
}

/** scope 创建时重整提醒文本（lead 视角）。 */
export function buildScopeReorgText(record) {
  const row = isObject(record) ? record : {}
  const keys = (Array.isArray(row.itemKeys) ? row.itemKeys : []).filter((key) => typeof key === 'string' && key !== '')
  return [
    '【上下文重整｜新 scope】',
    `scope ${row.scopeId || '-'} 已创建（${keys.length} 项${keys.length > 0 ? `：${keys.slice(0, 10).join('/')}` : ''}）。`,
    '要求：对相关轮次重新整理归属（可回填既有 ctx）→ 按 scope→chain→ticket 树寻址追加到对应节点（旧 task key 兼容）→ 用 `superagent_context_attribution(action:"ack", scopeId:"' + (row.scopeId || '') + '")` 记账。',
    `指针：\`superagent_context_attribution(action:"check")\`｜映射 \`${CONTEXT_MAPPING_REL}\`（scope 一级 → chain 二级 → ticket 三级）。`,
  ].join('\n')
}

// ---------------------------------------------------------------------------
// ack：账本写回（纯函数） + 映射写回（复用 P3 assignContextTask）
// ---------------------------------------------------------------------------

/**
 * 在账本上执行 lead 的 ack（纯函数；返回新 doc）。
 *
 * 早期版本 C6（round 键 sessionId 维度）：
 *  - `input.sessionId` = **调用方会话**（lead 自己）：显式 `rounds` 只在该会话行内解析（+ 旧行缺 sessionId 兼容），
 * 同工作区另一 lead 会话的同号轮**不命中**（⛔ 不误配）；未显式 `rounds` 时也只清该会话的 pending；
 *  - 显式 roundNo 在作用域内命中多行（如旧行 + 本会话行同号）⇒ **fail-closed** `context/round-session-ambiguous`，
 * 不半截 ack（⛔ 猜）；`sessionId` 为空 ⇒ 不过滤（纯函数/旧调用方兼容，多会话同号仍 fail-closed 防误配）。
 *
 * @param {object} doc 账本（会 clone，不改入参）
 * @param {{rounds?:number[], targets?:string[], noOwner?:boolean, reason?:string, note?:string,
 *          scopeId?:string, sessionId?:string, by?:string, now?:string,
 *          source?:string, evidence?:object[], reactionOf?:object}} input
 *   F11/R6：`source:'auto'` + `evidence` + `reactionOf` 为工具证据自动归属的只增字段（旧调用不传 ⇒ 形状不变）。
 * @returns {{ok:boolean, code?:string, message?:string, doc:object, acked:number[], alreadyAcked:number[],
 *   notFound:number[], ambiguous?:object[], reorgAcked:boolean, reorgNotFound:boolean, staleAcked?:number}}
 *   `staleAcked`＝本次 `scopeId` 收口的陈旧提醒条数（整 scope 一条 ack；⛔ 不隐式 ack 未判断轮次）。
 */
export function applyAttributionAck(doc, input = {}) {
  const i = isObject(input) ? input : {}
  const base = normalizeContextAttributionState(isObject(doc) ? doc : undefined)
  const working = clone(base) ?? emptyContextAttributionState()
  working.rounds = Array.isArray(working.rounds) ? working.rounds : []
  const now = trimOf(i.now) || new Date().toISOString()
  const by = trimOf(i.by) || 'lead'
  const sessionScope = trimOf(i.sessionId)
  const targets = Array.isArray(i.targets) ? i.targets.map(trimOf).filter((key) => key !== '') : []
  const noOwner = i.noOwner === true
  const scopeIdArg = trimOf(i.scopeId)
  // F11/R6：自动归属只增字段（来源校验为固定枚举 auto；证据行有界 + 字段裁剪）。
  const source = trimOf(i.source) === CONTEXT_AUTO_ACK_SOURCE ? CONTEXT_AUTO_ACK_SOURCE : ''
  const evidenceRows = (Array.isArray(i.evidence) ? i.evidence : [])
    .filter(isObject)
    .slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceRows)
    .map((row) => ({
      tool: trimOf(row.tool).slice(0, CONTEXT_AUTO_ACK_LIMITS.maxEvidenceToolChars) || 'tool',
      chainId: trimOf(row.chainId),
      count: Number.isInteger(row.count) && row.count > 0 ? row.count : 1,
      via: row.via === 'previous-round' ? 'previous-round' : (row.via === 'result' ? 'result' : 'call'),
      ...(Number.isInteger(row.roundNo) && row.roundNo > 0 ? { roundNo: row.roundNo } : {}),
    }))
  const reactionOf = isObject(i.reactionOf) && Number.isInteger(i.reactionOf.roundNo) && i.reactionOf.roundNo > 0
    ? { roundNo: i.reactionOf.roundNo, chainId: trimOf(i.reactionOf.chainId) }
    : null
  if (targets.length === 0 && noOwner !== true && scopeIdArg === '') {
    return { ok: false, code: 'context/ack-needs-judgment', message: 'ack 需要 `targets`（task key）或 `noOwner:true`（判断归秘书；代码不猜归属）', doc: base, acked: [], alreadyAcked: [], notFound: [], reorgAcked: false, reorgNotFound: false, staleAcked: 0 }
  }
  // 未显式给 rounds ⇒ 仅当本次带归属判断（targets/noOwner）时清**本会话作用域内**全部 pending；
  // 仅清 scope 重整（scopeId）不隐式 ack 轮次（⛔ 不替 lead 判断）。
  const explicitRounds = Array.isArray(i.rounds) && i.rounds.length > 0 ? uniqueSortedInts(i.rounds) : null
  const rowsToAck = []
  const acked = []
  const alreadyAcked = []
  const notFound = []
  const ambiguous = []
  if (explicitRounds !== null) {
    for (const roundNo of explicitRounds) {
      const candidates = working.rounds.filter((row) => row.roundNo === roundNo && roundMatchesSession(row, sessionScope))
      if (candidates.length === 0) { notFound.push(roundNo); continue }
      if (candidates.length > 1) {
        ambiguous.push({
          roundNo,
          rounds: candidates.map((row) => ({ sessionId: trimOf(row.sessionId) || null, roundNo, status: row.status })),
        })
        continue
      }
      rowsToAck.push(candidates[0])
    }
  } else if (targets.length > 0 || noOwner === true) {
    for (const row of working.rounds) {
      if (row.status === 'pending' && roundMatchesSession(row, sessionScope)) rowsToAck.push(row)
    }
  }
  if (ambiguous.length > 0) {
    return {
      ok: false,
      code: 'context/round-session-ambiguous',
      message: `同号轮在作用域内命中多行（旧行缺 sessionId 或跨会话）：${ambiguous.map((row) => `R${row.roundNo}〔${row.rounds.map((item) => item.sessionId ?? '(旧行)').join('/')}〕`).join('、')}；请按会话逐轮 ack（⛔ 代码不猜归属）`,
      doc: base,
      acked: [],
      alreadyAcked: [],
      notFound: [],
      ambiguous,
      reorgAcked: false,
      reorgNotFound: false,
      staleAcked: 0,
    }
  }
  const attribution = {
    targets,
    noOwner,
    reason: trimOf(i.reason),
    note: trimOf(i.note),
    ackAt: now,
    ackBy: by,
    ...(source === '' ? {} : { source }),
    ...(evidenceRows.length === 0 ? {} : { evidence: evidenceRows }),
    ...(reactionOf === null ? {} : { reactionOf }),
  }
  for (const row of rowsToAck) {
    if (row.status === 'acked') { alreadyAcked.push(row.roundNo); continue }
    row.status = 'acked'
    row.attribution = { ...attribution, targets: [...targets], noOwner }
    acked.push(row.roundNo)
  }
  let reorgAcked = false
  let reorgNotFound = false
  let staleAcked = 0
  const scopeId = trimOf(i.scopeId)
  if (scopeId !== '') {
    const reorgs = working.scopeReorgs.filter((row) => row.scopeId === scopeId && row.status === 'pending')
    if (reorgs.length === 0) reorgNotFound = true
    for (const row of reorgs) {
      row.status = 'acked'
      row.ackAt = now
      row.ackBy = by
      reorgAcked = true
    }
    // 整 scope 一条 ack 收口：该 scope 的陈旧提醒一次标记「已收口到 now」。
    // 只写 stale 记录（不删行，保留审计）；⛔ 不隐式 ack 未判断轮次（归属判断仍归 lead）。
    if (!isObject(working.stale)) working.stale = {}
    for (const row of Object.values(working.stale)) {
      if (!isObject(row) || trimOf(row.scopeId) !== scopeId) continue
      row.ackAt = now
      row.ackBy = by
      staleAcked += 1
    }
  }
  const uniqSorted = (values) => [...new Set(values)].sort((a, b) => a - b)
  // F11/R6：ack 后本会话 pending ≤ 阈值 ⇒ 清积压 signature（计数随 ack 清零；下次再积压重新注入）。
  // 只影响 `backlog` 记录，⛔ 不改 rounds/其它字段；告警行清理由 tool handler 同事务 prune。
  try {
    if (!isObject(working.backlog)) working.backlog = {}
    const clearIfBelowThreshold = (scopeSessionId) => {
      const scope = trimOf(scopeSessionId)
      if (scope === '' || !isObject(working.backlog[scope])) return
      const pendingInScope = working.rounds.filter((row) => row.status === 'pending' && roundMatchesSession(row, scope)).length
      if (pendingInScope <= CONTEXT_BACKLOG_THRESHOLD) delete working.backlog[scope]
    }
    if (sessionScope !== '') clearIfBelowThreshold(sessionScope)
    else for (const sessionId of Object.keys(working.backlog)) clearIfBelowThreshold(sessionId)
  } catch { /* fail-soft：积压记录复位失败不改变 ack 结果 */ }
  return { ok: true, doc: pruneAttributionDoc(working), acked: uniqSorted(acked), alreadyAcked: uniqSorted(alreadyAcked), notFound: uniqSorted(notFound), reorgAcked, reorgNotFound, staleAcked }
}

/**
 * 把 lead 的归属判断写回映射表（早期版本 B1：**按 scope→chain→ticket 树寻址**；旧 task key 兼容）。
 * 只更新**已存在**的叶子（⛔ 代码不新建任务；新任务由 lead 人工加映射）；rounds 去重升序。
 *
 * @param {object} mapping 归一后的 mapping（`loadContextMapping().mapping`）
 * @param {{targets?:string[], rounds?:number[], note?:string}} input `targets` = 旧 task key 或树地址
 * @returns {{ok:boolean, code?:string, message?:string, mapping?:object, changedKeys:string[], roundsByKey:object, missingKeys:string[]}}
 */
export function applyAttributionToMapping(mapping, input = {}) {
  const i = isObject(input) ? input : {}
  const rounds = uniqueSortedInts(i.rounds)
  const targets = Array.isArray(i.targets) ? i.targets.map(trimOf).filter((key) => key !== '') : []
  if (targets.length === 0) return { ok: true, mapping, changedKeys: [], roundsByKey: {}, missingKeys: [] }
  let current = isObject(mapping) ? normalizeContextMapping(mapping).mapping : { version: CONTEXT_MAPPING_VERSION, config: {}, scopes: {}, legacy: { tasks: {} }, tasks: {} }
  const missingKeys = []
  const changedKeys = []
  const roundsByKey = {}
  for (const target of targets) {
    const resolved = resolveContextTaskAddress(current, target)
    if (resolved.ok !== true) { missingKeys.push(target); continue }
    const row = resolved.row
    const merged = uniqueSortedInts([...(Array.isArray(row.rounds) ? row.rounds : []), ...rounds])
    const mergedLead = uniqueSortedInts([...(Array.isArray(row.leadRounds) ? row.leadRounds : []), ...rounds])
    const patch = {
      rounds: merged,
      ...(mergedLead.length > 0 ? { leadRounds: mergedLead } : {}),
      ...(trimOf(i.note) === '' ? {} : { notes: trimOf(i.note) }),
    }
    const updated = updateContextTask(current, row.key, patch)
    if (updated.ok !== true) {
      return { ok: false, code: updated.code ?? 'context/mapping-update-failed', message: updated.message ?? '', mapping: current, changedKeys, roundsByKey, missingKeys }
    }
    current = updated.mapping
    if (JSON.stringify(row.rounds ?? []) !== JSON.stringify(merged)) changedKeys.push(target)
    roundsByKey[target] = merged
  }
  if (missingKeys.length > 0) {
    return { ok: false, code: 'context/task-key-not-found', message: `映射表没有该 task key/树地址：${missingKeys.join('/')}（先人工加映射再 ack；⛔ 代码不自动建任务）`, mapping: current, changedKeys, roundsByKey, missingKeys }
  }
  return { ok: true, mapping: current, changedKeys, roundsByKey, missingKeys }
}

// ---------------------------------------------------------------------------
// 陈旧提醒（纯计算；文件 mtime 由调用方预取 ⇒ 便于单测）
// ---------------------------------------------------------------------------

/**
 * 陈旧提醒对象判定（纯函数）：只对**已绑定链/已建票/已动工**的 scope item 发。
 *
 * 口径：
 *  - `chainId`/`ticketId` 非空 ⇒ 已绑定链/已物化票；
 *  - `state === 'running'` ⇒ 已动工（执行中）；
 *  - 新建未物化 item（三项皆空）⇒ **不提醒**：其 ctx 初稿/缺失补建由上下文初稿生成器负责
 *    （缺失补建只算 `chainId`/`ticketId` 均空的 item），此处重复提醒只会
 *    对新 scope 刷屏（⛔ 第二套提醒/⛔ 降低判据）。
 *
 * @param {object} item `state.scopes[].items[]` 行
 * @returns {boolean}
 */
export function staleReminderEligibleItemOf(item) {
  if (!isObject(item) || item.excluded === true) return false
  if (trimOf(item.chainId) !== '' || trimOf(item.ticketId) !== '') return true
  return trimOf(item.state) === 'running'
}

/**
 * 计算「陈旧」候选（纯函数）。
 *
 * 口径：
 *  - 只算**已绑定链/已建票/已动工**的 scope item（`staleReminderEligibleItemOf`；未 excluded、scope 未 archived）；
 *  - 相关 task = 映射里 `scopeId` 匹配且 `scopeItemKey` 匹配（或 task.key 同名兜底）的 task key；
 *  - 文件 = 映射 task.files ∪ item.contextRefs（归一后工作区相对/绝对路径）；
 *  - 「最新相关事件」= 账本里 **acked 且 targets 含该 task key** 的轮次时间（lead 判断过归属 ⇒ 是真相关事件；
 * 未判断的轮次由每轮唤醒负责，不在此重复提醒）；
 *  - 该 task 已被 `ack scopeId` 收口（`stale[taskKey].ackAt`）且最新相关事件不晚于收口时点 ⇒ 不提醒
 *    （整 scope 一条 ack 收口；更晚归属事件仍重新提醒）；
 *  - `filesMaxMtimeMs < relevantAtMs`（或文件缺失）⇒ 候选；⛔ 无相关事件 ⇒ 永不提醒（防误报）。
 *
 * @param {{state:object, mapping:object, mtimes?:object}} input `mtimes{path→ms|null}`
 * @returns {object[]} 候选行（含 signature）
 */
export function computeStaleReminderCandidates(input = {}) {
  const i = isObject(input) ? input : {}
  const state = isObject(i.state) ? i.state : {}
  const mapping = isObject(i.mapping) ? i.mapping : { tasks: {} }
  const mtimes = isObject(i.mtimes) ? i.mtimes : {}
  const doc = normalizeContextAttributionState(state.contextAttribution)
  const tasks = isObject(mapping.tasks) ? mapping.tasks : {}
  /** 树地址（早期版本 B1：陈旧提醒按新树寻址）；映射不可解析 ⇒ 无地址（fail-soft，⛔ 不抛）。 */
  const addressByKey = (() => {
    try { return new Map(flattenContextTasks(mapping).map((row) => [row.key, row.address])) } catch { return new Map() }
  })()
  /** taskKey → 最新相关事件时间（acked round 的 ackAt/closedAt） */
  const relevantAtByKey = new Map()
  for (const row of doc.rounds) {
    if (row.status !== 'acked' || !isObject(row.attribution)) continue
    const at = trimOf(row.attribution.ackAt) || row.closedAt
    if (at === '') continue
    for (const key of row.attribution.targets) {
      const prev = relevantAtByKey.get(key)
      if (prev === undefined || at > prev) relevantAtByKey.set(key, at)
    }
  }
  const candidates = []
  const scopes = Array.isArray(state.scopes) ? state.scopes : []
  for (const scope of scopes) {
    if (!isObject(scope) || scope.archived === true) continue
    const scopeId = trimOf(scope.id)
    if (scopeId === '') continue
    const items = Array.isArray(scope.items) ? scope.items : []
    for (const item of items) {
      if (!staleReminderEligibleItemOf(item)) continue
      const itemKey = trimOf(item.key)
      if (itemKey === '') continue
      const taskKeys = Object.keys(tasks).filter((key) => {
        const task = isObject(tasks[key]) ? tasks[key] : {}
        if (trimOf(task.scopeId) !== scopeId) return false
        if (trimOf(task.scopeItemKey) !== '') return trimOf(task.scopeItemKey) === itemKey
        return key === itemKey
      })
      for (const taskKey of taskKeys) {
        const relevantAt = relevantAtByKey.get(taskKey)
        if (relevantAt === undefined) continue
        const task = isObject(tasks[taskKey]) ? tasks[taskKey] : {}
        const filePaths = []
        for (const file of Array.isArray(task.files) ? task.files : []) {
          const path = trimOf(isObject(file) ? file.path : file)
          if (path !== '' && !filePaths.includes(path)) filePaths.push(path)
        }
        for (const ref of Array.isArray(item.contextRefs) ? item.contextRefs : []) {
          const path = trimOf(ref)
          if (path !== '' && !filePaths.includes(path)) filePaths.push(path)
        }
        if (filePaths.length === 0) continue
        let filesMaxMtimeMs = 0
        let missing = 0
        for (const path of filePaths) {
          const ms = Number.isFinite(mtimes[path]) ? mtimes[path] : null
          if (ms === null) { missing += 1; continue }
          if (ms > filesMaxMtimeMs) filesMaxMtimeMs = ms
        }
        const relevantAtMs = Date.parse(relevantAt)
        if (!Number.isFinite(relevantAtMs)) continue
        // 整 scope 一条 ack 收口：该 task 已收口到某时点，且最新相关事件不晚于该时点 ⇒ 不重复提醒
        // （更晚的归属事件仍会重新提醒；⛔ 静默改写 ackAt）。
        const ackAtMs = Date.parse(trimOf(isObject(doc.stale[taskKey]) ? doc.stale[taskKey].ackAt : ''))
        if (Number.isFinite(ackAtMs) && relevantAtMs <= ackAtMs) continue
        const stale = missing > 0 || filesMaxMtimeMs < relevantAtMs
        if (!stale) continue
        const filesMaxMtime = filesMaxMtimeMs > 0 ? new Date(filesMaxMtimeMs).toISOString() : ''
        candidates.push({
          scopeId,
          itemKey,
          taskKey,
          address: addressByKey.get(taskKey) ?? taskKey,
          relevantAt,
          filesMaxMtime,
          filesMissing: missing,
          filePaths,
          signature: `${taskKey}|${scopeId}|${itemKey}|${relevantAt}|${filesMaxMtime}|missing=${missing}`,
        })
      }
    }
  }
  return candidates
}

// ---------------------------------------------------------------------------
// 会话日志基准（会话内全局 round 编号；复用 P3 导出器单源）
// 早期版本 C3（/ scope item C3）：**流式计数快路径**——只逐帧解压 + 逐行扫描，
// 不构建全量 events 数组（旧路径 81.6MB 真实日志 ≈2.93s / maxRSS ≈836MB ⇒ 新路径见 `早期证据目录`）。
// 语义与 P3 `decodeSessionLogBuffer + buildRoundsFromEvents` 的 `rounds/lastSeq/lastTurn` 逐字段等价；
// 边界/异常（帧撕裂、跳帧、末行非整数 seq、data.turn 非首键且巨行等）⇒ `fallback:true` 走**原全量解码**，⛔ 静默近似。
// ---------------------------------------------------------------------------

/** 逐行扫描的 JSON 结构 marker（Buffer 级；被 JSON 字符串转义后的引号不会命中 ⇒ 只匹配真实键/type 值）。 */
const LOG_LINE_BREAK = 0x0a
const LOG_LINE_TYPE_PREFIX = Buffer.from('{"type":"')
const LOG_LINE_USER_MESSAGE = Buffer.from('{"type":"user/message"')
const LOG_LINE_TURN_START = Buffer.from('{"type":"turn/start"')
const LOG_MARK_TURN_KEY = Buffer.from('"turn":')
/** DSH 事件 data.turn 恒为 data 首键（真实会话 40,777 帧/76,157 事件实测；见 `早期证据目录`）。 */
const LOG_MARK_DATA_TURN_PREFIX = Buffer.from('"data":{"turn":')
/** 超过该字节数的 marker 行不再整体 JSON.parse，只做行首数据键前缀提取（性能）。 */
const LOG_SMALL_LINE_BYTES = 8 * 1024

/** Buffer 前缀逐字节比较（避免每行 subarray+equals 的分配）。 */
function lineStartsWith(line, prefix) {
  if (line.length < prefix.length) return false
  for (let i = 0; i < prefix.length; i += 1) if (line[i] !== prefix[i]) return false
  return true
}

/** 空白字节（空格/TAB/CR；与 `String#trim` 对空行判定同口径）。 */
const isWhitespaceByte = (code) => code === 0x20 || code === 0x09 || code === 0x0d

/** 提取 Buffer 内 start 起的十进制整数（最多 16 位；非数字 ⇒ null）。 */
function readDecimalAt(buffer, start) {
  let i = start
  while (i < buffer.length && (buffer[i] === 0x20 || buffer[i] === 0x09)) i += 1
  const from = i
  while (i < buffer.length && buffer[i] >= 0x30 && buffer[i] <= 0x39) i += 1
  if (i === from) return null
  const text = buffer.toString('latin1', from, Math.min(i, from + 16))
  const value = Number(text)
  return Number.isSafeInteger(value) ? value : null
}

/**
 * 流式计数会话日志（attach 基准性能修；**不构建全量 events 数组**）。
 *
 * 口径（⛔ 第二套切轮/编号）：
 *  - 切轮判定：直接复用 P3 单源 `isRealUserRoundMessageEvent`（`context-export.js`）；
 *  - `rounds` = 含真实用户消息的 turn 去重计数（= P3 `buildRoundsFromEvents` 的 rounds.length）；
 *  - `lastTurn` = 事件流最大 turn（= 旧实现 lastRound.turns 末元素；turn 来自 turn/start 的 curTurn 与各事件 data.turn）；
 *  - `lastSeq` = 末事件 seq（整数且 >0；与旧实现同口径）。
 *
 * 快路径解析面：行首 `{"type":"` 前缀识别 —— `user/message` / `turn/start` 行整体 JSON.parse；
 * 其余行只做 Buffer 扫描（含 `"turn":` 的行：行首 256B 找 `"data":{"turn":` 前缀直接提数（DSH data.turn 首键约定），
 * 小行（≤8KB）整体 parse 兜底精确取值；巨行前缀缺失 ⇒ fallback（⛔ 近似））。
 *
 * @param {Buffer} buffer 会话日志（多帧 zstd 拼接）
 * @param {{zstd?:object}} [deps]
 * @returns {{ok:false, code:string, message?:string}
 *   | {ok:true, fallback:true, reason:string, stats:object}
 *   | {ok:true, fallback:false, rounds:number, lastSeq:number, lastTurn:number|null, stats:object}}
 */
export function countSessionRoundsFromLogBuffer(buffer, deps = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'context/empty-log', message: '会话日志为空（⛔ 不猜）' }
  }
  const probe = probeZstdCapability(deps)
  if (probe.ok !== true) {
    return { ok: false, code: probe.code ?? 'context/zstd-unavailable', message: probe.message ?? 'node:zlib zstd 不可用' }
  }
  const stats = {
    bytes: buffer.length,
    frames: 0,
    decodedFrames: 0,
    skippedFrames: 0,
    lines: 0,
    parsedLines: 0,
    turnKeyLines: 0,
    turnKeyPrefixExtracted: 0,
    realUserMessages: 0,
  }
  const split = splitZstdFrames(buffer)
  if (split.ok !== true) return { ok: true, fallback: true, reason: `frame-split:${split.code ?? 'failed'}`, stats }
  stats.frames = split.frames.length
  const decompress = probe.decompress
  let curTurn = 0
  let maxTurn = 0
  /** @type {Set<number>} */
  const userTurns = new Set()
  let lastLine = null
  const failFast = (reason) => ({ ok: true, fallback: true, reason, stats })
  for (const frame of split.frames) {
    if (frame.skippable === true) { stats.skippedFrames += 1; continue }
    let out
    try {
      out = decompress(buffer.subarray(frame.start, frame.end))
    } catch {
      // 旧实现容忍个别帧解压失败（跳帧计数）；流式路径无法等价重建 turn 图 ⇒ 交回全量解码。
      stats.skippedFrames += 1
      continue
    }
    if (!Buffer.isBuffer(out)) continue
    stats.decodedFrames += 1
    let pos = 0
    while (pos <= out.length) {
      const nl = out.indexOf(LOG_LINE_BREAK, pos)
      const end = nl === -1 ? out.length : nl
      const line = out.subarray(pos, end)
      pos = end + 1
      // 空行/纯空白行跳过（旧 decodeSessionLogBuffer 用 line.trim()==='' 同口径；首/尾非空白 ⇒ 快判非空行）。
      if (line.length === 0) { if (nl === -1) break; continue }
      if (isWhitespaceByte(line[0]) && isWhitespaceByte(line[line.length - 1])) {
        let blank = true
        for (let i = 0; i < line.length; i += 1) {
          if (!isWhitespaceByte(line[i])) { blank = false; break }
        }
        if (blank) { if (nl === -1) break; continue }
      }
      stats.lines += 1
      lastLine = line
      // DSH 事件行恒以 `{"type":"` 开头（JSON.stringify 键序）；非标准行 ⇒ fallback（不近似）。
      if (!lineStartsWith(line, LOG_LINE_TYPE_PREFIX)) return failFast('non-standard-line')
      const isUserLine = lineStartsWith(line, LOG_LINE_USER_MESSAGE)
      const isStartLine = isUserLine !== true && lineStartsWith(line, LOG_LINE_TURN_START)
      if (isUserLine || isStartLine) {
        let event
        try { event = JSON.parse(line.toString('utf8')) } catch { if (nl === -1) break; continue }
        if (!isObject(event)) { if (nl === -1) break; continue }
        stats.parsedLines += 1
        const data = isObject(event.data) ? event.data : {}
        if (isStartLine && event.type === 'turn/start') {
          curTurn = Number.isInteger(data.turn) ? data.turn : curTurn + 1
          if (curTurn > maxTurn) maxTurn = curTurn
        }
        if (isUserLine && event.type === 'user/message' && isRealUserRoundMessageEvent(event)) {
          const turn = Number.isInteger(data.turn) ? data.turn : curTurn
          if (turn > 0) { userTurns.add(turn); stats.realUserMessages += 1 }
        }
        if (Number.isInteger(data.turn) && data.turn > maxTurn) maxTurn = data.turn
        if (nl === -1) break
        continue
      }
      // 非 user/start 行：只关心事件 data.turn（用于 lastTurn 精确性）。DSH 约定 data.turn 为 data 首键。
      if (line.indexOf(LOG_MARK_TURN_KEY) === -1) { if (nl === -1) break; continue }
      stats.turnKeyLines += 1
      const prefixIndex = line.subarray(0, Math.min(line.length, 256)).indexOf(LOG_MARK_DATA_TURN_PREFIX)
      if (prefixIndex !== -1) {
        const numberStart = prefixIndex + LOG_MARK_DATA_TURN_PREFIX.length
        const value = readDecimalAt(line, numberStart)
        if (value === null) return failFast('data-turn-not-integer')
        stats.turnKeyPrefixExtracted += 1
        if (value > maxTurn) maxTurn = value
      } else if (line.length <= LOG_SMALL_LINE_BYTES) {
        let event
        try { event = JSON.parse(line.toString('utf8')) } catch { if (nl === -1) break; continue }
        if (!isObject(event)) { if (nl === -1) break; continue }
        stats.parsedLines += 1
        const data = isObject(event.data) ? event.data : {}
        if (Number.isInteger(data.turn) && data.turn > maxTurn) maxTurn = data.turn
      } else {
        return failFast('data-turn-prefix-missing')
      }
      if (nl === -1) break
    }
  }
  if (stats.skippedFrames > 0) return failFast('frame-skipped')
  if (lastLine === null) return failFast('no-lines')
  let lastEvent
  try { lastEvent = JSON.parse(lastLine.toString('utf8')) } catch { return failFast('last-line-invalid') }
  if (!isObject(lastEvent)) return failFast('last-line-invalid')
  if (!(Number.isInteger(lastEvent.seq) && lastEvent.seq > 0)) return failFast('last-seq-not-integer')
  return {
    ok: true,
    fallback: false,
    rounds: userTurns.size,
    lastSeq: lastEvent.seq,
    lastTurn: userTurns.size > 0 ? maxTurn : null,
    stats,
  }
}

/** P3 全量解码路径（流式快路径 fallback / 旧口径；字段口径单一来源保持原样）。 */
function buildSessionRoundBaselineFull(buffer) {
  const decoded = decodeSessionLogBuffer(buffer)
  if (decoded.ok !== true) return { ok: false, code: decoded.code ?? 'session-log-decode-failed', message: trimOf(decoded.message) }
  const built = buildRoundsFromEvents(decoded.events)
  if (built.ok !== true) return { ok: false, code: built.code ?? 'session-log-build-failed' }
  const rounds = Array.isArray(built.rounds) ? built.rounds : []
  const lastRound = rounds.length > 0 ? rounds[rounds.length - 1] : undefined
  const lastEvent = decoded.events.length > 0 ? decoded.events[decoded.events.length - 1] : undefined
  const lastSeq = Number.isInteger(lastEvent?.seq) && lastEvent.seq > 0
    ? lastEvent.seq
    : (Number.isInteger(lastRound?.seqMax) ? lastRound.seqMax : 0)
  const turns = Array.isArray(lastRound?.turns) ? lastRound.turns : []
  return {
    ok: true,
    rounds: rounds.length,
    lastSeq,
    lastTurn: turns.length > 0 && Number.isInteger(turns[turns.length - 1]) ? turns[turns.length - 1] : null,
  }
}

/**
 * 读一个会话日志并计算 P3 口径基准（rounds 总数 / 最后 seq / 最后 turn）。**只读**。
 * 早期版本 C3：默认走**流式计数**快路径（不建全量 events）；边界/异常 ⇒ 回退原全量解码（`method` 可见）。
 * roundNo 口径仍由 P3 单源保证（`isRealUserRoundMessageEvent` / `buildRoundsFromEvents` 同函数）。
 *
 * @param {{sessionId:string}} input
 * @returns {Promise<{ok:boolean, code?:string, rounds?:number, lastSeq?:number, lastTurn?:number,
 *   source?:string, method?:string, logPath?:string, logBytes?:number, message?:string, stats?:object}>}
 */
export async function loadSessionRoundBaseline(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = trimOf(i.sessionId)
  if (sessionId === '') return { ok: false, code: 'session-id-required' }
  try {
    const located = await locateSessionLogFile({ sessionId })
    if (located.ok !== true) return { ok: false, code: located.code ?? 'session-log-missing', message: trimOf(located.message) }
    const buffer = readFileSync(located.path)
    // ① 流式计数快路径（只解压+扫描；不构建全量事件对象）。
    const counted = countSessionRoundsFromLogBuffer(buffer)
    if (counted.ok !== true) return { ok: false, code: counted.code, message: trimOf(counted.message) }
    if (counted.fallback !== true) {
      return {
        ok: true,
        rounds: counted.rounds,
        lastSeq: counted.lastSeq,
        lastTurn: counted.lastTurn,
        source: 'p3-buildRoundsFromEvents',
        method: 'stream-count',
        logPath: located.path,
        logBytes: buffer.length,
        stats: counted.stats,
      }
    }
    // ② 边界/异常 ⇒ 原全量解码（P3 decode + buildRoundsFromEvents；⛔ 静默近似）。
    const full = buildSessionRoundBaselineFull(buffer)
    if (full.ok !== true) return full
    return {
      ok: true,
      rounds: full.rounds,
      lastSeq: full.lastSeq,
      lastTurn: full.lastTurn,
      source: 'p3-buildRoundsFromEvents',
      method: 'full-decode',
      streamFallbackReason: counted.reason,
      logPath: located.path,
      logBytes: buffer.length,
      stats: counted.stats,
    }
  } catch (error) {
    return { ok: false, code: 'session-log-read-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// 运行时驱动器（index.js 接线；IO/通知全部注入 ⇒ 可单测；⛔ 不新增 timer）
// ---------------------------------------------------------------------------

/**
 * 上下文归属驱动器（每个插件实例一个；只跟踪**已装饰的 lead/秘书主会话**）。
 *
 * deps（生产=`index.js apply` 注入；缺省 fail-soft 不动作）：
 *  - `readState(workspace)` / `withState(workspace, mutate)`：`host/storage.js` 同函数；
 *  - `notifyLead(input)`：既有单一通知漏斗（`leadNotificationFunnel.notifyLead`；`emitEvent:false`）；
 *  - `trace(line)` / `now()`；
 *  - `loadSessionBaseline({sessionId})`（缺省=`loadSessionRoundBaseline`；单测注入 fake）；
 *  - `statPath(path)`（缺省=node:fs statSync；返回 mtimeMs 或 null；陈旧检查用）。
 *    **早期版本 C5：`checkStale` 传参前已按 workspace 归一路径**（相对路径 `join(workspace)`、绝对保持）⇒ 注入实现收到的是
 * 工作区解析后的绝对路径（⛔ 依赖进程 cwd；旧注入实现若按原相对路径串查表需同步调整，见 m89 既有测试）。
 *  - `loadContextMapping/saveContextMapping`（缺省=P3 单源；单测可注入）。
 *  - `memoryUsage()` / `liveAgentOf(sessionId)` / `wakeGate({workspace})`（L8 长会话提醒）：
 *    `memoryUsage` 缺省=`process.memoryUsage`；`liveAgentOf` 缺省=恒 undefined（⇒ 不 wake，只列文本）；
 *    `wakeGate` 可选（生产=`index.js#resolveSecretaryWakeGate`，暂停/静默期不唤醒）；缺省 ⇒ 不叠加第二道门。
 *  - `heapLimitBytes()`（L8/R2-b 新增**可选** dep）：本进程 V8 堆上限（判级分母）。缺省＝
 *    `node:v8 getHeapStatistics().heap_size_limit`（与 `watchdog-runner.js#defaultHeapLimitBytesOf` 同实现口径）；
 *    返回非正/非数/抛 ⇒ 视作不可得 ⇒ 判级走 1.5/1.8GiB 绝对回退（⛔ 伪造分母）。**不是 settings 键**。
 *
 * @returns {object}
 */
export function createContextAttributionDriver(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const notifyLeadFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const baselineFn = typeof d.loadSessionBaseline === 'function' ? d.loadSessionBaseline : loadSessionRoundBaseline
  const statPathFn = typeof d.statPath === 'function' ? d.statPath : (path) => {
    try {
      const info = statSync(path)
      return Number.isFinite(info.mtimeMs) ? info.mtimeMs : null
    } catch {
      return null
    }
  }
  const loadMappingFn = typeof d.loadContextMapping === 'function' ? d.loadContextMapping : loadContextMapping
  const saveMappingFn = typeof d.saveContextMapping === 'function' ? d.saveContextMapping : saveContextMapping
  // L8：长会话提醒依赖（缺省 fail-soft：不采样异常则按 unknown 不触发、不 wake）。
  const memoryUsageFn = typeof d.memoryUsage === 'function' ? d.memoryUsage : () => process.memoryUsage()
  const liveAgentOfFn = typeof d.liveAgentOf === 'function' ? d.liveAgentOf : () => undefined
  const wakeGateFn = typeof d.wakeGate === 'function' ? d.wakeGate : undefined
  // L8/R2-b（2026-12-02）：V8 堆上限（判级分母）——**可选 dep**，缺省＝同 `watchdog-runner.js#defaultHeapLimitBytesOf`
  // 的 `getHeapStatistics().heap_size_limit`（单一实现口径，⛔ 新配置键/⛔ 读 settings）。不可得 ⇒ undefined ⇒
  // 采样无分母 ⇒ `memoryLevelOf` 按 1.5/1.8GiB 绝对回退判级（与 watchdog 同语义，⛔ 伪造分母）。
  const heapLimitBytesFn = typeof d.heapLimitBytes === 'function' ? d.heapLimitBytes : defaultHeapLimitBytesOf

  const sessions = new Map()
  let disposed = false
  let driverCounter = 0

  /**
   * 生产默认 V8 堆上限读取（L8/R2-b；与 `watchdog-runner.js#defaultHeapLimitBytesOf` 同实现口径：
   * `node:v8 getHeapStatistics().heap_size_limit`）。不可得/非法 ⇒ undefined（fail-soft，⛔ 假分母）。永不抛。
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

  /** 上限 dep 求值归一（永不抛；函数抛出/非数 ⇒ undefined）。 */
  const heapLimitBytesOf = () => {
    try {
      const value = heapLimitBytesFn()
      return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
    } catch {
      return undefined
    }
  }

  const traceLine = (line) => {
    try { traceFn(`context-attribution: ${line}`) } catch { /* fail-soft */ }
  }

  /** 会话记录（内存）。 */
  const newSessionRec = ({ sessionId, workspace, agent }) => ({
    sessionId,
    workspace,
    agent,
    init: 'pending',
    initPromise: null,
    queue: [],
    dropped: 0,
    tracker: null,
    baseline: null,
    flushChain: Promise.resolve(),
    updatedAt: nowFn(),
    // F11/R6：上一次成功自动归属（仅内存；反应轮判定用，重启后不猜）。
    lastAutoAck: null,
    // L8：长会话提醒去重状态（仅内存；⛔ state/schema 字段）。
    //  - nudgeKeys：已提醒档位键（`sessionId|level:<warn|critical>` / `sessionId|round:<tier>`）；
    //  - nudgeFiredAt：水位腿最近成功投递时刻（回落重置不回拨冷却时钟）；
    //  - nudgeLastLevel：上一次观测到的水位级别（回落重置判定用）。
    nudgeKeys: new Set(),
    nudgeFiredAt: Object.create(null),
    nudgeLastLevel: null,
    // R0/X2：链清理期压缩失败提醒的**去重身份键**（仅内存；`chainId|errorCode|at`）。
    // 同一失败只注入一次；出现更晚的失败 ⇒ 键变化 ⇒ 再注入一次（不刷屏、也不漏新失败）。⛔ state/schema 字段。
    compressionWakeKey: null,
    // R4/X3④：地板外无归属轮次（读侧降噪）合计行的**去重指纹**（仅内存；`sessionId#roundNo` 升序集合）。
    // 同一集合连续多轮不再重复追加该行（空集合 ⇒ 复位）。⛔ state/schema 字段；⛔ 影响账本。
    floorSuppressedWakeKey: '',
  })

  const withSessionChain = (rec, task) => {
    rec.flushChain = rec.flushChain.then(task).catch((error) => {
      traceLine(`session ${rec.sessionId} flush failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    return rec.flushChain
  }

  /** 持久化会话基准行（withState；不覆盖更大的 roundNo/lastSeq）。 */
  const persistSessionBaseline = async (rec) => {
    if (typeof withStateFn !== 'function') return
    const snapshot = rec.tracker.snapshot()
    try {
      await withStateFn(rec.workspace, (live) => {
        const doc = ensureAttributionOnLiveState(live)
        const prev = isObject(doc.sessions[rec.sessionId]) ? doc.sessions[rec.sessionId] : undefined
        doc.sessions[rec.sessionId] = {
          sessionId: rec.sessionId,
          workspace: rec.workspace,
          roundNo: Math.max(snapshot.roundNo, Number.isInteger(prev?.roundNo) ? prev.roundNo : 0),
          lastSeq: Math.max(snapshot.lastSeq, Number.isInteger(prev?.lastSeq) ? prev.lastSeq : 0),
          lastTurn: snapshot.lastTurn ?? (Number.isInteger(prev?.lastTurn) ? prev.lastTurn : null),
          baselineSource: trimOf(rec.baseline?.source),
          baselineRoundNo: Number.isInteger(rec.baseline?.rounds) ? rec.baseline.rounds : 0,
          baselineSeq: Number.isInteger(rec.baseline?.lastSeq) ? rec.baseline.lastSeq : 0,
          updatedAt: nowFn(),
        }
        pruneAttributionDoc(doc)
        return true
      })
    } catch (error) {
      traceLine(`persist session baseline failed session=${rec.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 初始化会话基准：日志（P3 口径）优先；读不到 ⇒ 上轮持久化账本；都没有 ⇒ 新会话 0 起步。
   * 幂等：同一会话只跑一次（attach 去重）；重启后 roundNo/lastSeq 从持久账本或日志接续（⛔ 从 1 重数）。
   */
  const initSession = async (rec) => {
    let logBaseline
    try {
      logBaseline = await baselineFn({ sessionId: rec.sessionId, workspace: rec.workspace })
    } catch (error) {
      logBaseline = { ok: false, code: 'baseline-failed', message: error instanceof Error ? error.message : String(error) }
    }
    let persisted
    try {
      const state = await readStateFn(rec.workspace)
      persisted = isObject(state?.contextAttribution?.sessions?.[rec.sessionId])
        ? normalizeContextAttributionState(state.contextAttribution).sessions[rec.sessionId]
        : undefined
    } catch (error) {
      // 早期版本 / v1 兼容退役 R2：schema 闸错误上抛（⛔ 吞成 undefined ⇒ 归因基线静默降级）。
      if (isSchemaGateErrorOf(error)) throw error
      persisted = undefined
    }
    const logOk = isObject(logBaseline) && logBaseline.ok === true
    const logRounds = logOk && Number.isInteger(logBaseline.rounds) ? logBaseline.rounds : undefined
    const logSeq = logOk && Number.isInteger(logBaseline.lastSeq) ? logBaseline.lastSeq : undefined
    const fallbackRoundNo = Number.isInteger(persisted?.roundNo) ? persisted.roundNo : 0
    const fallbackSeq = Number.isInteger(persisted?.lastSeq) ? persisted.lastSeq : 0
    const baselineRoundNo = Math.max(logRounds ?? 0, fallbackRoundNo)
    const baselineSeq = Math.max(logSeq ?? 0, fallbackSeq)
    const baselineTurn = logOk
      ? (Number.isInteger(logBaseline.lastTurn) ? logBaseline.lastTurn : (Number.isInteger(persisted?.lastTurn) ? persisted.lastTurn : null))
      : (Number.isInteger(persisted?.lastTurn) ? persisted.lastTurn : null)
    let baselineSource = 'none'
    if (logOk) baselineSource = 'log:' + trimOf(logBaseline.source)
    else if (fallbackRoundNo > 0 || fallbackSeq > 0) baselineSource = 'ledger'
    else if (isObject(logBaseline) && trimOf(logBaseline.code) !== '') baselineSource = 'none:' + trimOf(logBaseline.code)
    rec.baseline = {
      rounds: baselineRoundNo,
      lastSeq: baselineSeq,
      lastTurn: baselineTurn,
      source: baselineSource,
      logRounds: logRounds ?? null,
      persistedRoundNo: fallbackRoundNo,
      persistedSeq: fallbackSeq,
      // L8：日志路径/字节只留在**内存** rec.baseline 供提醒文案展示；
      // `persistSessionBaseline` 显式字段写入 ⇒ ⛔ 落 state（零 schema 变更）。
      logPath: logOk ? trimOf(logBaseline.logPath) : '',
      logBytes: logOk && Number.isInteger(logBaseline.logBytes) && logBaseline.logBytes >= 0 ? logBaseline.logBytes : null,
    }
    rec.tracker = createRoundTracker({
      sessionId: rec.sessionId,
      baselineRoundNo,
      baselineSeq,
      baselineTurn,
      now: nowFn,
    })
    rec.init = 'ready'
    await persistSessionBaseline(rec)
    traceLine(`baseline session=${rec.sessionId} source=${baselineSource} roundNo=${baselineRoundNo} seq=${baselineSeq}${logRounds === undefined ? '' : ` logRounds=${logRounds}`}${fallbackRoundNo > 0 ? ` ledgerRoundNo=${fallbackRoundNo}` : ''}`)
    // 初始化期间缓冲的事件：按序补处理（只处理 seq > baselineSeq 的；旧事件已在基准内）。
    const queued = rec.queue.splice(0)
    if (queued.length > 0) traceLine(`drain queued events session=${rec.sessionId} queued=${queued.length} dropped=${rec.dropped}`)
    for (const event of queued) {
      if (disposed) break
      consumeEvent(rec, event)
    }
    return { ok: true, sessionId: rec.sessionId, baseline: { ...rec.baseline } }
  }

  /**
   * 挂接一个 lead/秘书主会话（index.js `onMainDecorated` 调用；幂等）。
   * 初始化异步（会话日志解码 ~1–3s/会话，不阻塞调用方）。
   * @param {{sessionId:string, workspace:string, agent?:object}} input
   * @returns {Promise<object>}
   */
  const attachLeadSession = async (input = {}) => {
    const i = isObject(input) ? input : {}
    const sessionId = trimOf(i.sessionId)
    const workspace = trimOf(i.workspace)
    if (sessionId === '' || workspace === '') return { ok: false, code: 'context-attribution/bad-attach', message: 'sessionId/workspace required' }
    if (disposed) return { ok: false, code: 'context-attribution/disposed' }
    const existing = sessions.get(sessionId)
    if (existing !== undefined) {
      if (workspace !== existing.workspace) traceLine(`attach skip session=${sessionId} existing workspace=${existing.workspace} new=${workspace}`)
      return { ok: true, sessionId, reused: true, ready: existing.init === 'ready', baseline: existing.baseline }
    }
    const rec = newSessionRec({ sessionId, workspace, agent: i.agent })
    rec.id = ++driverCounter
    sessions.set(sessionId, rec)
    rec.initPromise = initSession(rec).catch((error) => {
      rec.init = 'ready'
      traceLine(`init failed session=${sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, code: 'init-failed' }
    })
    const result = await rec.initPromise
    return { ok: true, sessionId, reused: false, ready: rec.init === 'ready', baseline: rec.baseline, init: result }
  }

  /**
   * F11/R6：本轮工具证据 → 唯一链 ⇒ 自动 ack 到映射链叶
   * （source=auto；证据=工具名+chainId+次数）。失败一律 fail-soft 返回 code（⛔ 不硬塞、不影响唤醒）。
   *
   * 写序：mapping 先写（链叶 rounds 追加）成功后才写账本 ack；mapping 失败 ⇒ 账本保持 pending，
   * 下一轮唤醒继续提醒 lead（⛔ 不半截写）。
   *
   * @param {object} rec 会话记录
   * @param {object} closed 已关闭轮（含 `toolEvidence[]`）
   * @returns {Promise<object>} `{ok:true, chainId, target, evidence, reactionOf, acked, pending}` 或 `{ok:false, code}`
   */
  const tryAutoAckRound = async (rec, closed) => {
    const hits = Array.isArray(closed?.toolEvidence) ? closed.toolEvidence : []
    if (hits.length === 0) return { ok: false, code: 'no-tool-evidence' }
    let state = undefined
    try {
      state = await readStateFn(rec.workspace)
    } catch (error) {
      // 早期版本 / v1 兼容退役 R2：schema 闸错误上抛（⛔ 吞成 undefined 后继续自动归属/ack）。
      if (isSchemaGateErrorOf(error)) throw error
      state = undefined
    }
    const resolved = resolveToolEvidenceChainOf(hits, isObject(state) ? state : {})
    if (resolved.ok !== true) {
      traceLine(`auto-ack skip session=${rec.sessionId} R${closed.roundNo} code=${resolved.code} chains=${(resolved.chainIds ?? []).join('/') || '-'}`)
      return { ok: false, code: resolved.code, chainIds: resolved.chainIds ?? [] }
    }
    // 反应轮：紧接上一自动归属轮（roundNo+1）且命中同一链 ⇒ 一并 ack（证据含上轮命中）。
    const previous = isObject(rec.lastAutoAck) ? rec.lastAutoAck : null
    const reactionOf = previous !== null
      && trimOf(previous.chainId) === resolved.chainId
      && Number.isInteger(previous.roundNo)
      && closed.roundNo === previous.roundNo + 1
      ? { roundNo: previous.roundNo, chainId: resolved.chainId }
      : null
    const evidence = resolved.evidence.map((row) => ({ ...row, roundNo: closed.roundNo }))
    if (reactionOf !== null) {
      evidence.push({ tool: 'auto-ack(prev)', chainId: reactionOf.chainId, count: 1, via: 'previous-round', roundNo: reactionOf.roundNo })
    }
    let mapping = null
    try {
      const loaded = loadMappingFn(rec.workspace)
      mapping = isObject(loaded?.mapping) ? loaded.mapping : null
    } catch {
      mapping = null
    }
    if (mapping === null) return { ok: false, code: 'mapping-unavailable', chainId: resolved.chainId }
    const target = selectAutoAckTargetOf({ mapping, state: isObject(state) ? state : {}, chainId: resolved.chainId })
    if (target.ok !== true) {
      traceLine(`auto-ack skip session=${rec.sessionId} R${closed.roundNo} chain=${resolved.chainId} code=${target.code}`)
      return { ok: false, code: target.code, chainId: resolved.chainId, candidates: target.candidates ?? [] }
    }
    const note = buildAutoAckNoteOf({ evidence, reactionOf })
    // ① mapping 先写（只更新既有链叶；rounds 去重升序）。
    const mappingResult = applyAttributionToMapping(mapping, { targets: [target.row.key], rounds: [closed.roundNo], note })
    if (mappingResult.ok !== true) {
      traceLine(`auto-ack mapping failed session=${rec.sessionId} R${closed.roundNo}: ${mappingResult.code ?? 'unknown'}`)
      return { ok: false, code: mappingResult.code ?? 'mapping-update-failed', chainId: resolved.chainId }
    }
    if (mappingResult.changedKeys.length > 0) {
      const saved = saveMappingFn(rec.workspace, mappingResult.mapping)
      if (saved?.ok !== true) {
        traceLine(`auto-ack mapping save failed session=${rec.sessionId} R${closed.roundNo}: ${saved?.code ?? 'mapping-write-failed'}`)
        return { ok: false, code: saved?.code ?? 'mapping-write-failed', chainId: resolved.chainId }
      }
    }
    // ② 账本 ack（同一事务顺带回传最新 pending，供唤醒文本/积压判定用）。
    let applied = null
    let pendingAfter = null
    try {
      applied = await withStateFn(rec.workspace, (live) => {
        ensureAttributionOnLiveState(live)
        const result = applyAttributionAck(live.contextAttribution, {
          rounds: [closed.roundNo],
          targets: [target.row.key],
          noOwner: false,
          reason: CONTEXT_AUTO_ACK_REASON,
          note,
          sessionId: rec.sessionId,
          by: CONTEXT_AUTO_ACK_BY,
          now: nowFn(),
          source: CONTEXT_AUTO_ACK_SOURCE,
          evidence,
          reactionOf,
        })
        if (result.ok !== true) return result
        live.contextAttribution = result.doc
        pendingAfter = result.doc.rounds.filter((row) => row.status === 'pending').sort(compareRoundsAsc).map((row) => clone(row) ?? row)
        return result
      })
    } catch (error) {
      traceLine(`auto-ack state failed session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, code: 'state-write-failed', chainId: resolved.chainId }
    }
    if (applied?.ok !== true) return { ok: false, code: applied?.code ?? 'ack-failed', chainId: resolved.chainId }
    rec.lastAutoAck = { roundNo: closed.roundNo, chainId: resolved.chainId, target: target.row.key, at: nowFn() }
    traceLine(`auto-ack session=${rec.sessionId} R${closed.roundNo} chain=${resolved.chainId} target=${target.row.key} evidence=${evidence.length}`)
    return {
      ok: true,
      roundNo: closed.roundNo,
      chainId: resolved.chainId,
      target: target.row.key,
      address: target.address,
      evidence,
      reactionOf,
      acked: Array.isArray(applied.acked) ? applied.acked : [],
      pending: pendingAfter ?? [],
    }
  }

  /**
   * F11/R6：未归属积压（本会话 pending > 阈值）⇒ signature 去重 + watchdog 告警行刷新/清理。
   * 与每轮唤醒同一事务链内执行（fail-soft；⛔ 不改 rounds/pending 语义）。
   * @param {object} rec 会话记录
   * @param {object[]} pending 最新 pending 行
   * @returns {Promise<{notify:boolean, count:number, threshold:number, over:boolean}|null>}
   */
  const updateBacklogOf = async (rec, pending) => {
    if (typeof withStateFn !== 'function') return null
    const sessionPending = (Array.isArray(pending) ? pending : []).filter((row) => roundMatchesSession(row, rec.sessionId))
    const count = sessionPending.length
    const now = nowFn()
    let outcome = null
    try {
      await withStateFn(rec.workspace, (live) => {
        const doc = ensureAttributionOnLiveState(live)
        outcome = applyBacklogUpdateOf(doc, { sessionId: rec.sessionId, count, now })
        if (outcome.over === true) upsertWatchdogBacklogAlertOf(live, { sessionId: rec.sessionId, count, now })
        else removeWatchdogBacklogAlertOf(live, rec.sessionId)
        pruneAttributionDoc(doc)
        return true
      })
    } catch (error) {
      traceLine(`backlog update failed session=${rec.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return null
    }
    if (outcome !== null && outcome.over === true) {
      traceLine(`backlog session=${rec.sessionId} count=${count} notify=${outcome.notify === true} threshold=${outcome.threshold}`)
    }
    return outcome
  }

  /**
   * L8：
   * 长会话内存提醒**求值**（纯函数判定 + 文案 + 是否允许唤醒）。
   *
   *  - 两腿：水位腿（`memory-watch.js#memoryLevelOf` 判级；**R2-b 起分母=本进程实际 `heap_size_limit`**
   *    （deps `heapLimitBytes`，缺省同 `watchdog-runner.js#defaultHeapLimitBytesOf`）⇒ 与 watchdog 告警同一口径；
   *    上限不可得 ⇒ 1.5/1.8GiB 绝对回退复用单源）
   *    ＋ 长度腿（真实用户轮次 200 起每 50 轮一档）；
   *  - 回落重置：`normal` 且上次 warn/critical ⇒ 清该会话 `level:*` 键（`round:*` 不重置）；
   *  - 压缩跳过：最近成功压缩 30min 内 ⇒ 本次不提醒（lead 裁定 7 时间窗近似；【推断】）；
   *  - 唤醒：仅 live root/lead（`liveAgentOf`）且门允许（`wakeGate`）；cold ⛔ resume（lead 裁定 2/6）。
   *
   * @param {object} rec 会话记录
   * @param {{lastCompressionSuccessAt?:unknown}} [input]
   * @returns {Promise<{line:string, shouldWake:boolean, evaluation:object|null}>}
   */
  const evaluateLongSessionNudgeOf = async (rec, input = {}) => {
    const i = isObject(input) ? input : {}
    const empty = { line: '', shouldWake: false, evaluation: null }
    try {
      const snapshot = rec.tracker === null ? null : rec.tracker.snapshot()
      const roundNo = snapshot === null ? 0 : snapshot.roundNo
      const sample = memorySampleOf(memoryUsageFn(), { heapLimitBytes: heapLimitBytesOf() })
      const level = memoryLevelOf(sample)
      const parsedNow = Date.parse(nowFn())
      const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now()
      const decision = longSessionNudgeDecisionOf({
        sessionId: rec.sessionId,
        roundNo,
        level,
        lastLevel: rec.nudgeLastLevel,
        keys: rec.nudgeKeys,
        firedAt: rec.nudgeFiredAt,
        nowMs,
        // 单一来源：6h 冷却复用 `memory-watch.js#MEMORY_ALERT_REMIND_MS`（⛔ 本文件新拍常量）。
        cooldownMs: MEMORY_ALERT_REMIND_MS,
        lastCompressionSuccessAt: i.lastCompressionSuccessAt,
      })
      if (decision.resetLevelKeys.length > 0) {
        for (const key of decision.resetLevelKeys) rec.nudgeKeys.delete(key)
        traceLine(`long-session-nudge/reset session=${rec.sessionId} level=${level} keys=${decision.resetLevelKeys.join(',')}（回落至 warn 以下；再次越阈可再提醒）`)
      }
      rec.nudgeLastLevel = decision.nextLastLevel
      if (decision.due !== true) {
        if (decision.skipReason === 'recent-compaction') {
          traceLine(`long-session-nudge/skip session=${rec.sessionId} reason=recent-compaction（最近成功压缩 30min 内）`)
        }
        return { ...empty, evaluation: decision }
      }
      const logBytes = rec.baseline !== null && Number.isInteger(rec.baseline.logBytes) ? rec.baseline.logBytes : null
      const line = buildLongSessionNudgeLine({
        roundNo,
        // 显示口径（0.6.75 加批 / R2）：会话 turn 与 roundNo 同源同一次快照；缺失 ⇒ null ⇒ builder 回退旧文案。
        turnNo: snapshot === null ? null : snapshot.lastTurn,
        logBytes,
        heapUsed: sample.ok === true ? sample.heapUsed : null,
        level,
      })
      let shouldWake = false
      let gateReason = 'live-missing'
      const liveAgent = liveAgentOfFn(rec.sessionId)
      if (liveAgent !== undefined && liveAgent !== null) {
        if (wakeGateFn === undefined) {
          shouldWake = true
          gateReason = 'no-gate'
        } else {
          try {
            const gate = await wakeGateFn({ workspace: rec.workspace })
            shouldWake = gate?.wake === true
            gateReason = trimOf(gate?.reason) || 'gate'
          } catch {
            shouldWake = false
            gateReason = 'gate-threw'
          }
        }
      }
      const evaluation = {
        ...decision,
        gate: gateReason,
        roundNo,
        logBytes,
        heapUsed: sample.ok === true ? sample.heapUsed : null,
        nowMs,
      }
      return { line, shouldWake, evaluation }
    } catch (error) {
      traceLine(`long-session-nudge/evaluate-failed session=${rec.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
      return empty
    }
  }

  /**
   * L8 投递结果落地（lead 裁定 2/§2b-③）：真唤醒成功 / `followup-queued` ⇒ 落档位键（同档一次）；
   * 非 live / 门拒 / wake 失败 ⇒ **不落键**，只 trace —— 该行随**下一轮**归属唤醒文本继续注入（⛔ 静默丢）。
   */
  const commitLongSessionNudgeOf = (rec, nudge, notifyResult) => {
    try {
      const evaluation = isObject(nudge?.evaluation) ? nudge.evaluation : null
      if (evaluation === null || evaluation.due !== true) return
      const mode = trimOf(notifyResult?.mode)
      const delivered = nudge.shouldWake === true
        && mode !== ''
        && (notifyResult?.ok === true || mode === 'followup-queued')
      if (delivered) {
        for (const key of evaluation.fireKeys) rec.nudgeKeys.add(key)
        if (evaluation.level === 'warn' || evaluation.level === 'critical') {
          rec.nudgeFiredAt[evaluation.level] = evaluation.nowMs
        }
        traceLine(`long-session-nudge/woken session=${rec.sessionId} round=${evaluation.roundNo} reason=${evaluation.reason} mode=${mode} keys=${evaluation.fireKeys.join(',')}`)
        return
      }
      if (nudge.shouldWake === true) {
        traceLine(`long-session-nudge/degraded:${trimOf(notifyResult?.code) || 'wake-failed'} session=${rec.sessionId} round=${evaluation.roundNo} reason=${evaluation.reason}（不落键；下轮文本继续带行）`)
        return
      }
      traceLine(`long-session-nudge/pending session=${rec.sessionId} round=${evaluation.roundNo} reason=${evaluation.reason} gate=${evaluation.gate}（秘书非 live/门拒：普通注入随下一轮文本；⛔ cold resume）`)
    } catch (error) {
      traceLine(`long-session-nudge/commit-failed session=${rec.sessionId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** 关闭一轮 ⇒ 落账 + 唤醒 lead（每次关闭都唤醒；未 ack 的旧轮在文本里重复列出=硬性提醒）。 */
  const flushClosedRounds = (rec, closedRounds) => {
    if (closedRounds.length === 0) return
    return withSessionChain(rec, async () => {
      if (typeof withStateFn !== 'function') return
      for (const closed of closedRounds) {
        let pending = []
        let appended = false
        // A3/T-639：本轮是否**存在活跃 scope**（决定是否注入补 ack 提醒）。判据在下方同一
        // `withStateFn` 事务内按 `scopes.js#normalizeScopes` 单一来源取值（⛔ 第二套归一/自写归档判法）。
        let hasActiveScope = false
        // L8：最近一次成功压缩时刻（`state.lastCompressionSuccess.at`；驱动 30min 跳过窗口）。
        let lastCompressionSuccessAt = null
        // R0/X2：链清理期压缩失败只读投影（同一事务内 `live` 上取；⛔ 不改账本/不写 state）。
        // 判据/投影单源=chain-cleanup-compression.js（读侧排除 `$ref` 幻影：`at:null` 不计真失败）。
        let compressionAnomaly = null
        try {
          const result = await withStateFn(rec.workspace, (live) => {
            const doc = ensureAttributionOnLiveState(live)
            // 早期版本 C6：幂等键＝`sessionId#roundNo`（同工作区另一 lead 会话的同号轮不得被当「已记账」吞掉）。
            const closedIdentity = roundIdentityOf(closed)
            const exists = doc.rounds.some((row) => roundIdentityOf(row) === closedIdentity)
            if (!exists) {
              doc.rounds.push({
                roundNo: closed.roundNo,
                seqMin: closed.seqMin,
                seqMax: closed.seqMax,
                sessionId: rec.sessionId,
                workspace: rec.workspace,
                turn: Number.isInteger(closed.turn) ? closed.turn : null,
                reason: closed.reason,
                closedAt: closed.closedAt,
                status: 'pending',
                attribution: null,
                wake: null,
              })
              appended = true
            }
            const snapshot = rec.tracker.snapshot()
            doc.sessions[rec.sessionId] = {
              sessionId: rec.sessionId,
              workspace: rec.workspace,
              roundNo: snapshot.roundNo,
              lastSeq: snapshot.lastSeq,
              lastTurn: snapshot.lastTurn,
              baselineSource: trimOf(rec.baseline?.source),
              baselineRoundNo: Number.isInteger(rec.baseline?.rounds) ? rec.baseline.rounds : 0,
              baselineSeq: Number.isInteger(rec.baseline?.lastSeq) ? rec.baseline.lastSeq : 0,
              updatedAt: nowFn(),
            }
            pruneAttributionDoc(doc)
            // A3/T-639（用户原话「把提醒你搞ack那个改一下，改成有scope之后再提醒你标记ack补充上下文」）：
            // 活跃 scope 判据＝`normalizeScopes(live)` 中存在 `archived !== true` 的行（归档不算活跃）——
            // 与 scopes.js 归档判法同源，⛔ 第二套归一化/自写 archived 判定。仅影响「是否注入」，
            // 账本行/`doc.sessions` 写入照旧（⛔ 连账本一起跳过）。
            hasActiveScope = normalizeScopes(live).some((scope) => scope.archived !== true)
            lastCompressionSuccessAt = trimOf(live.lastCompressionSuccess?.at) || null
            try {
              compressionAnomaly = chainCleanupCompressionAnomalyOf(live)
            } catch {
              compressionAnomaly = null
            }
            pending = doc.rounds.filter((row) => row.status === 'pending').sort(compareRoundsAsc).map((row) => clone(row) ?? row)
            return { appended }
          })
          appended = result?.appended === true
        } catch (error) {
          traceLine(`append round failed session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        if (appended !== true) {
          traceLine(`round already recorded session=${rec.sessionId} R${closed.roundNo}（幂等跳过唤醒）`)
          continue
        }
        // F11/R6：本轮工具证据自动归属（单链/唯一链叶才写；失败 fail-soft
        // ⇒ 继续既有「判断本轮归属」提醒，⛔ 不硬塞/不改派发门禁）。
        let autoAck = null
        try {
          autoAck = await tryAutoAckRound(rec, closed)
        } catch (error) {
          traceLine(`auto-ack threw session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
        }
        // 2026-12-02：曾尝试「无工具证据 ⇒ 自动记 noOwner」兜底，但 m121-02 明确要求
        // 「本会话未 ack 的轮次必须逐轮重复提醒（⛔ 无开关可关）」⇒ **撤回**（⛔ 自动 ack 不可
        // 越过「归属判断归秘书」的口径）。上下文体积由 `superagent_compress({action:"cut",
        // mode:"hard"})` 手动硬切解决，不靠改归属语义。
        if (autoAck?.ok === true && Array.isArray(autoAck.pending)) pending = autoAck.pending
        // F11/R6：未归属积压 >10 轮 ⇒ signature 去重注入一行（同一唤醒注入点）＋ watchdog 告警行（看板/dismiss）。
        let backlog = null
        try {
          backlog = await updateBacklogOf(rec, pending)
        } catch (error) {
          traceLine(`backlog threw session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
        }
        // A3/T-639：无活跃 scope ⇒ **零注入**（不构造唤醒文本、不写 wake 记录；上方账本行/`sessions` 已照旧落盘）。
        // 位置＝已 appended、autoAck/backlog 之后、文本构造/注入之前 ⇒ 账本写入与积压计数照旧；
        // 无活跃 scope 也不消耗 floorSuppressed/compression 的既有去重指纹（避免之后有 scope 时漏提示一次）。
        if (hasActiveScope !== true) {
          traceLine(`wake-skipped: no-active-scope session=${rec.sessionId} R${closed.roundNo}`)
          continue
        }
        const closedOne = pending.find((row) => roundIdentityOf(row) === roundIdentityOf(closed))
        // R4/X3④「默认 noOwner」**读侧降噪**（用户原话「2：默认no owner。」）——
        // 超过 3 轮/3h 地板且**确定无归属**的轮次不再逐轮出现在唤醒内文与积压计数里
        // （账本 `rounds` 原样保留：⛔ 删行 / ⛔ 改状态 / ⛔ 自动 ack / ⛔ 写 mapping）。
        // fail-closed：归属不确定（旧行缺 sessionId / 本会话 seq 兜底计数口径可能混入同会话其它 lead 会话 /
        // 本会话仍有未记账轮）⇒ **不跳过**，仍逐轮提醒。
        // 位置：在 A3「本会话过滤」**之前**剔噪 ⇒ 下方 `pendingForText` 的既有过滤表达式**逐字不变**，
        // 语义仍是「按 `roundMatchesSession` 过滤本会话」（⛔ 偷换成降噪语义、⛔ 第二套会话过滤）。
        let floorSplit = { active: pending, floorSuppressed: [] }
        try {
          const snapshotForGate = rec.tracker === null ? null : rec.tracker.snapshot()
          // openRound 判据（精确、不误报）：本会话**还没记账**的真实用户轮 = 会话实时轮号 − 本会话账本行数
          // （会话 tracker 每轮关闭即推进；账本行在同一轮关闭后 append）⇒ ≥1 表示有尚未确定归属的轮 ⇒ 不跳过。
          const ownRecordedRounds = pending.filter((row) => trimOf(row.sessionId) === rec.sessionId).length
          const openRound = snapshotForGate !== null && Number.isInteger(snapshotForGate.roundNo)
            && snapshotForGate.roundNo > ownRecordedRounds
          floorSplit = splitFloorSuppressedPendingOf(pending, {
            sessionId: rec.sessionId,
            nowMs: nowFn(),
            // 归属不确定判据①：本会话基准是 seq 兜底（日志不可得）⇒ 无法断言「这些行确实是本会话自己的轮」。
            ownedCountSuspect: trimOf(rec.baseline?.source).startsWith('ledger') === true,
            // 归属不确定判据②：本会话还有未记账的轮。
            openRound,
          })
        } catch (error) {
          traceLine(`floor-suppress threw session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
          floorSplit = { active: pending, floorSuppressed: [] }
        }
        if (floorSplit.floorSuppressed.length > 0) {
          traceLine(`floor-suppress session=${rec.sessionId} R${closed.roundNo} suppressed=${floorSplit.floorSuppressed.length} active=${floorSplit.active.length}（地板外确定无归属：读侧跳过提醒，账本原样）`)
        }
        // R4：按地板**原地**预剔（`closedOne` 已在此之前取好）⇒ 下面 A3 的过滤表达式逐字不变。
        pending = floorSplit.active
        // A3 **跨会话结转**（既有语义逐字保留）——
        // 每轮唤醒文本只列**本会话** pending（按 `roundMatchesSession` 单一来源过滤；旧行缺 sessionId 兼容保留）；
        // 旧 lead 会话的未 ack 轮次**照旧保留在账本**（`check`/看板可见、可 `ack({sessionId})` 显式收口）
        // ⇒ 新 lead 不再被旧轮刷屏；⛔ 不删行/⛔ 不改 schema/⛔ 改 auto-ack 或积压口径（各自已按会话过滤）。
        // R4 衔接：`pending` 在上方已按地板**预剔**（`floorSplit.active` 原地替换）⇒ 本行过滤表达式逐字未变。
        const pendingForText = pending.filter((row) => roundMatchesSession(row, rec.sessionId))
        // 指纹（幂等）：只在与上一轮不同（本轮新完成 / 跳过集合变化）时才追加「地板外无归属」合计行，
        // 否则同一集合连续多轮会重复刷同一行（噪声源本身）。空集合 ⇒ 指纹复位（下次重新越过地板可再提示一次）。
        let floorSuppressedLine = ''
        try {
          if (floorSplit.floorSuppressed.length > 0) {
            const fingerprint = floorSplit.floorSuppressed
              .map((row) => `${trimOf(row.sessionId)}#${Number.isInteger(row.roundNo) ? row.roundNo : 0}`)
              .sort()
              .join(',')
            if (fingerprint !== rec.floorSuppressedWakeKey) {
              floorSuppressedLine = buildFloorSuppressedLineOf(floorSplit.floorSuppressed)
              rec.floorSuppressedWakeKey = fingerprint
            }
          } else {
            rec.floorSuppressedWakeKey = ''
          }
        } catch (error) {
          traceLine(`floor-suppress-line threw session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
        }
        // L8：长会话内存提醒（两腿判定 + 回落重置）——**同一注入点**追加一行；
        // 仅命中档位且 live lead 才 `injectOptions.wake:true`（⛔ 新注入点 / ⛔ 自动动作）。
        // R4 allowCold（新指令覆盖旧「⛔ cold resume」注释）：轮次/L8 唤醒属**显式 allow-cold** 面
        // ⇒ live 在唤醒瞬间消失时允许 `sessionController.resolveAgent` 恢复后 followup（既有 F1 回退语义）；
        // watchdog 面则显式 live-only（不拉起大会话）。
        let nudge = { line: '', shouldWake: false, evaluation: null }
        try {
          nudge = await evaluateLongSessionNudgeOf(rec, { lastCompressionSuccessAt })
        } catch (error) {
          traceLine(`long-session-nudge threw session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
        }
        // R0/X2：链清理期压缩失败提醒——**同一注入点**追加一行，按失败身份键 `chainId|errorCode|at` 幂等：
        //  - 无真失败（只有 `$ref` 幻影行/空账本）⇒ 行空 ⇒ 文本逐字不变；
        //  - 同一失败连续多轮 ⇒ 键不变 ⇒ 本轮不再追加（不刷屏）；
        //  - 出现更晚的失败 ⇒ 键变化 ⇒ 追加一次（不漏报）。
        // 只陈述事实 + 只读指针；⛔ 不自动重试/⛔ 不切引擎/⛔ 不写 state。
        let compressionLine = ''
        try {
          const candidate = buildChainCleanupCompressionLine(compressionAnomaly)
          if (candidate !== '') {
            const key = `${trimOf(compressionAnomaly?.recentChainId)}|${trimOf(compressionAnomaly?.recentErrorCode)}|${trimOf(compressionAnomaly?.recentAt)}`
            if (key !== rec.compressionWakeKey) {
              compressionLine = candidate
              rec.compressionWakeKey = key
            }
          }
        } catch (error) {
          traceLine(`compression-line threw session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
        }
        const text = buildContextAttributionWakeText({
          closed: closedOne === undefined ? [closed] : [closedOne],
          pending: pendingForText,
          ...(autoAck?.ok === true ? { autoAck } : {}),
          ...(backlog?.notify === true ? { backlogLine: buildBacklogReminderLineOf(backlog.count, backlog.threshold) } : {}),
          ...(nudge.line === ''
            ? {}
            : { longSessionLine: nudge.shouldWake === true ? `${nudge.line}\n${LONG_SESSION_WAKE_GUIDE}` : nudge.line }),
          ...(compressionLine === '' ? {} : { compressionLine }),
          // R4/X3④：地板外无归属合计行（同集合幂等；空 ⇒ 不传 ⇒ 文本逐字不变）。
          ...(floorSuppressedLine === '' ? {} : { floorSuppressedLine }),
        })
        let notifyResult = { ok: false, code: 'notify-unavailable' }
        if (notifyLeadFn !== undefined) {
          try {
            const notified = await notifyLeadFn({
              workspace: rec.workspace,
              point: CONTEXT_ATTRIBUTION_POINT,
              text,
              target: {
                ok: true,
                sessionId: rec.sessionId,
                source: 'context-attribution-round',
                resolvedVia: 'context-attribution-round',
                tracePath: `context-round:${rec.sessionId}`,
                objectRefs: { chainId: null, ticketId: null, scopeId: null },
              },
              emitEvent: false,
              // L8：仅在命中档位且 live lead 时置 wake（唯一既有唤醒通道；失败码由漏斗如实回传）。
              // R4：轮次/L8 唤醒显式 allow-cold（见上注释）。
              ...(nudge.shouldWake === true ? { injectOptions: { wake: true, allowCold: true } } : {}),
            })
            notifyResult = {
              ok: notified?.ok === true,
              code: notified?.ok === true ? null : (trimOf(notified?.code) || 'notify-failed'),
              mode: trimOf(notified?.injected?.mode) || null,
              targetSessionId: trimOf(notified?.targetSessionId) || null,
            }
          } catch (error) {
            notifyResult = { ok: false, code: 'notify-threw', mode: null, targetSessionId: null }
            traceLine(`wake failed session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        traceLine(`wake session=${rec.sessionId} R${closed.roundNo} seq=${closed.seqMin}-${closed.seqMax} pending=${pending.length} auto=${autoAck?.ok === true ? `${autoAck.chainId}→${autoAck.target}` : (autoAck?.code ?? '-')} backlog=${backlog?.over === true ? `${backlog.count}${backlog.notify === true ? '(notify)' : ''}` : '-'} ok=${notifyResult.ok === true} code=${notifyResult.code ?? '-'} mode=${notifyResult.mode ?? '-'}`)
        // L8：投递结果落地（真唤醒/queued 才落键；否则不落键，下轮文本继续带行）。
        commitLongSessionNudgeOf(rec, nudge, notifyResult)
        // 唤醒结果写回账本（可核；失败不静默）。
        try {
          await withStateFn(rec.workspace, (live) => {
            const doc = ensureAttributionOnLiveState(live)
            const closedIdentity = roundIdentityOf(closed)
            const row = doc.rounds.find((item) => roundIdentityOf(item) === closedIdentity)
            if (row !== undefined) {
              row.wake = {
                at: nowFn(),
                ok: notifyResult.ok === true,
                code: notifyResult.code ?? null,
                mode: notifyResult.mode ?? null,
                targetSessionId: notifyResult.targetSessionId ?? null,
              }
            }
            return true
          })
        } catch (error) {
          traceLine(`persist wake failed session=${rec.sessionId} R${closed.roundNo}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    })
  }

  /** 处理一条会话事件（已 attach 的 lead 会话才会被跟踪）。 */
  const consumeEvent = (rec, event) => {
    if (rec.init !== 'ready' || rec.tracker === null) return
    const outcome = rec.tracker.observe(event)
    if (outcome.closed.length > 0) {
      traceLine(`round closed session=${rec.sessionId} ${outcome.closed.map((row) => `R${row.roundNo}(${row.seqMin}-${row.seqMax})`).join(',')}`)
      void flushClosedRounds(rec, outcome.closed)
    }
    rec.updatedAt = nowFn()
  }

  /**
   * `session/event` 入口（index.js 监听器调用；同步、永不抛）。
   * @param {string} sessionId
   * @param {object} event
   * @returns {{tracked:boolean, queued?:boolean, closed?:number}}
   */
  const observeSessionEvent = (sessionId, event) => {
    try {
      if (disposed) return { tracked: false }
      const id = trimOf(sessionId)
      if (id === '') return { tracked: false }
      const rec = sessions.get(id)
      if (rec === undefined) return { tracked: false }
      if (rec.init !== 'ready') {
        // 初始化期缓冲（只留与切轮相关的事件：turn 边界 + 真实用户消息；注入/子代理消息不占缓冲）。
        const type = trimOf(event?.type)
        const relevant = type === 'turn/start' || type === 'turn/end' || isRealUserRoundMessageEvent(event)
        if (relevant) {
          rec.queue.push(event)
          if (rec.queue.length > CONTEXT_ATTRIBUTION_LIMITS.maxQueuedEvents) {
            rec.queue.shift()
            rec.dropped += 1
          }
        }
        return { tracked: true, queued: true }
      }
      consumeEvent(rec, event)
      return { tracked: true, closed: 0 }
    } catch (error) {
      traceLine(`observe failed session=${trimOf(sessionId)}: ${error instanceof Error ? error.message : String(error)}`)
      return { tracked: false }
    }
  }

  /** 等待会话初始化 + 已排队的 flush/唤醒完成（测试/热移除用）。 */
  const whenIdle = async (sessionId) => {
    const rows = trimOf(sessionId) === '' ? [...sessions.values()] : [sessions.get(trimOf(sessionId))].filter(Boolean)
    for (const rec of rows) {
      if (rec.initPromise !== null) await rec.initPromise.catch(() => {})
      await rec.flushChain.catch(() => {})
    }
    return { ok: true, sessions: rows.length }
  }

  /**
   * 陈旧提醒（index.js 注入 watchdog 的 `workspaceHook`；⛔ 不新 timer/触发面）。
   * 对象口径：只对**已绑定链/已建票/已动工**的 scope item（`staleReminderEligibleItemOf`）。
   * 两向口径：无新相关事件（signature 未变）⇒ 不提醒；有新事件 ⇒ 注入；同 scope 多候选合并一条。
   * 早期版本 C5：声明路径先按 `workspace` 归一（相对 join、绝对保持）再 stat（⛔ 依赖进程 cwd）。
   * @param {{workspace:string, state?:object}} input
   * @returns {Promise<{ok:boolean, code?:string, workspace?:string, candidates?:number, injected?:number,
   *   skipped?:number, scopes?:number, results?:object[]}>} `injected`=本次实际注入条数（每 scope ≤1）
   */
  const checkStale = async (input = {}) => {
    const i = isObject(input) ? input : {}
    const workspace = trimOf(i.workspace)
    if (workspace === '') return { ok: false, code: 'no-workspace', candidates: 0, injected: 0 }
    if (notifyLeadFn === undefined || typeof withStateFn !== 'function') return { ok: false, code: 'notify-unavailable', candidates: 0, injected: 0 }
    try {
      const state = isObject(i.state) ? i.state : await readStateFn(workspace)
      const loaded = loadMappingFn(workspace)
      const mapping = isObject(loaded?.mapping) ? loaded.mapping : { tasks: {} }
      // 预取文件 mtime（只 stat 声明路径；缺失 ⇒ null ⇒ 计入 stale=缺失需追加）。
      const mtimes = {}
      const tasks = isObject(mapping.tasks) ? mapping.tasks : {}
      const paths = new Set()
      for (const task of Object.values(tasks)) {
        for (const file of Array.isArray(task?.files) ? task.files : []) {
          const path = trimOf(isObject(file) ? file.path : file)
          if (path !== '') paths.add(path)
        }
      }
      const scopes = Array.isArray(state?.scopes) ? state.scopes : []
      for (const scope of scopes) {
        if (!isObject(scope) || scope.archived === true) continue
        for (const item of Array.isArray(scope.items) ? scope.items : []) {
          // 与 computeStaleReminderCandidates 同口径：只 stat 会进候选的 item 的 contextRefs。
          if (!staleReminderEligibleItemOf(item)) continue
          for (const ref of Array.isArray(item.contextRefs) ? item.contextRefs : []) {
            const path = trimOf(ref)
            if (path !== '') paths.add(path)
          }
        }
      }
      // 早期版本 C5：先按 workspace 归一（相对 join(workspace)、绝对保持）再 stat ⇒ cwd≠workspace 时不再把相对路径
      // 误判「缺失」⇒ 不再假提醒；mtimes 仍以**声明原路径**为键（computeStaleReminderCandidates 同口径）。
      for (const path of paths) mtimes[path] = statPathFn(resolveWorkspaceFilePath(workspace, path))
      const candidates = computeStaleReminderCandidates({ state, mapping, mtimes })
      if (candidates.length === 0) return { ok: true, workspace, candidates: 0, injected: 0, skipped: 0, scopes: 0 }
      let injected = 0
      let skipped = 0
      const results = []
      const staleMap = normalizeContextAttributionState(state?.contextAttribution).stale
      // 同 scope 多候选 ⇒ **合并一条**提醒（每 scope 一次 notifyLead；文案带 items 列表）；
      // signature 未变（同一最新相关事件）的候选不重复提醒（两向防误报口径不变）。
      const groups = new Map()
      for (const candidate of candidates) {
        const group = groups.get(candidate.scopeId) ?? { scopeId: candidate.scopeId, fresh: [] }
        groups.set(candidate.scopeId, group)
        const previous = staleMap[candidate.taskKey]
        if (isObject(previous) && trimOf(previous.signature) === candidate.signature) { skipped += 1; continue }
        group.fresh.push(candidate)
      }
      for (const group of groups.values()) {
        if (group.fresh.length === 0) continue
        const text = buildStaleReminderText(group.fresh)
        let notifyResult = { ok: false, code: 'notify-failed' }
        try {
          const notified = await notifyLeadFn({
            workspace,
            point: CONTEXT_ATTRIBUTION_STALE_POINT,
            text,
            context: { scopeId: group.scopeId, itemKeys: group.fresh.map((candidate) => candidate.itemKey) },
            emitEvent: false,
          })
          notifyResult = { ok: notified?.ok === true, code: notified?.ok === true ? null : (trimOf(notified?.code) || 'notify-failed') }
        } catch (error) {
          notifyResult = { ok: false, code: 'notify-threw' }
          traceLine(`stale wake threw scope=${group.scopeId}: ${error instanceof Error ? error.message : String(error)}`)
        }
        // 逐条落账（既有 stale[taskKey] 审计口径不变；同 scope 新候选一次事务写完）。
        try {
          await withStateFn(workspace, (live) => {
            const doc = ensureAttributionOnLiveState(live)
            for (const candidate of group.fresh) {
              const previous = isObject(doc.stale[candidate.taskKey]) ? doc.stale[candidate.taskKey] : undefined
              doc.stale[candidate.taskKey] = {
                taskKey: candidate.taskKey,
                signature: candidate.signature,
                scopeId: candidate.scopeId,
                itemKey: candidate.itemKey,
                relevantAt: candidate.relevantAt,
                filesMaxMtime: candidate.filesMaxMtime,
                lastRemindedAt: notifyResult.ok === true ? nowFn() : (isObject(previous) ? previous.lastRemindedAt : ''),
                lastResult: { ok: notifyResult.ok === true, code: notifyResult.code ?? null },
                // 已收口时点保留（scopeId ack 写入；只有更晚的归属事件才会重新提醒）。
                ...(isObject(previous) && trimOf(previous.ackAt) !== '' ? { ackAt: previous.ackAt } : {}),
                ...(isObject(previous) && trimOf(previous.ackBy) !== '' ? { ackBy: previous.ackBy } : {}),
              }
            }
            pruneAttributionDoc(doc)
            return true
          })
        } catch (error) {
          traceLine(`stale record failed scope=${group.scopeId}: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (notifyResult.ok === true) injected += 1
        for (const candidate of group.fresh) {
          results.push({ taskKey: candidate.taskKey, scopeId: candidate.scopeId, itemKey: candidate.itemKey, ok: notifyResult.ok === true, code: notifyResult.code ?? null })
        }
      }
      if (injected > 0 || skipped > 0) traceLine(`stale workspace=${workspace} candidates=${candidates.length} scopes=${groups.size} injected=${injected} skipped=${skipped}`)
      return { ok: true, workspace, candidates: candidates.length, injected, skipped, scopes: groups.size, results }
    } catch (error) {
      // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 吞成 stale-check-failed）。
      if (isSchemaGateErrorOf(error)) {
        return {
          ok: false,
          code: error.code,
          message: error instanceof Error ? error.message : String(error),
          candidates: 0,
          injected: 0,
          ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
          ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
          schemaVersion: error.schemaVersion ?? null,
          reason: error.reason ?? null,
        }
      }
      traceLine(`stale check failed workspace=${workspace}: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, code: 'stale-check-failed', candidates: 0, injected: 0 }
    }
  }

  /**
   * scope 创建时重整提醒（tools-main `scopeCreated` hook 调用）。记账 + 唤醒 lead；永不抛。
   * @param {{workspace:string, scope?:object, scopeId?:string, itemKeys?:string[], originSessionId?:string}} input
   */
  const onScopeCreated = async (input = {}) => {
    const i = isObject(input) ? input : {}
    const workspace = trimOf(i.workspace)
    const scopeId = trimOf(i.scopeId) || trimOf(i.scope?.id)
    if (workspace === '' || scopeId === '') return { ok: false, code: 'context-attribution/bad-scope-created' }
    if (typeof withStateFn !== 'function' || notifyLeadFn === undefined) return { ok: false, code: 'notify-unavailable' }
    const itemKeys = (Array.isArray(i.itemKeys) ? i.itemKeys : (Array.isArray(i.scope?.items) ? i.scope.items : []))
      .map((row) => trimOf(isObject(row) ? row.key : row))
      .filter((key) => key !== '')
    let record = { scopeId, at: nowFn(), status: 'pending', itemKeys, originSessionId: trimOf(i.originSessionId), wake: null }
    try {
      record = await withStateFn(workspace, (live) => {
        const doc = ensureAttributionOnLiveState(live)
        const found = doc.scopeReorgs.find((row) => row.scopeId === scopeId && row.status === 'pending')
        let row
        if (found !== undefined) {
          found.itemKeys = itemKeys.length > 0 ? itemKeys : found.itemKeys
          row = clone(found) ?? found
        } else {
          row = { scopeId, at: nowFn(), status: 'pending', itemKeys, originSessionId: trimOf(i.originSessionId), ackAt: '', ackBy: '', wake: null }
          doc.scopeReorgs.push(row)
        }
        pruneAttributionDoc(doc)
        return clone(row) ?? row
      })
    } catch (error) {
      traceLine(`scope reorg record failed scope=${scopeId}: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, code: 'reorg-record-failed' }
    }
    const text = buildScopeReorgText(record)
    let notifyResult = { ok: false, code: 'notify-failed' }
    try {
      const notified = await notifyLeadFn({
        workspace,
        point: CONTEXT_ATTRIBUTION_REORG_POINT,
        text,
        context: {
          scopeId,
          // A4a：scope 通知目标由 scope.leadSessionId 决定；⛔ 不再把调用方 origin 冒充 scope.createdBy 参与判定。
        },
        emitEvent: false,
      })
      notifyResult = { ok: notified?.ok === true, code: notified?.ok === true ? null : (trimOf(notified?.code) || 'notify-failed') }
    } catch (error) {
      notifyResult = { ok: false, code: 'notify-threw' }
      traceLine(`scope reorg wake threw scope=${scopeId}: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      await withStateFn(workspace, (live) => {
        const doc = ensureAttributionOnLiveState(live)
        const row = doc.scopeReorgs.find((item) => item.scopeId === scopeId && item.status === 'pending')
        if (row !== undefined) row.wake = { at: nowFn(), ok: notifyResult.ok === true, code: notifyResult.code ?? null }
        return true
      })
    } catch { /* fail-soft */ }
    traceLine(`scope reorg scope=${scopeId} items=${itemKeys.length} ok=${notifyResult.ok === true} code=${notifyResult.code ?? '-'}`)
    return { ok: notifyResult.ok === true, scopeId, itemKeys, code: notifyResult.code ?? null }
  }

  /** 已跟踪会话快照（诊断/测试）。 */
  const snapshot = () => ({
    ok: true,
    disposed,
    sessions: [...sessions.values()].map((rec) => ({
      sessionId: rec.sessionId,
      workspace: rec.workspace,
      init: rec.init,
      queued: rec.queue.length,
      dropped: rec.dropped,
      baseline: rec.baseline === null ? null : { ...rec.baseline },
      tracker: rec.tracker === null ? null : rec.tracker.snapshot(),
    })),
  })

  const dispose = () => {
    disposed = true
    for (const rec of sessions.values()) rec.queue.length = 0
    sessions.clear()
  }

  return {
    attachLeadSession,
    observeSessionEvent,
    whenIdle,
    checkStale,
    onScopeCreated,
    snapshot,
    dispose,
    /** 只读：某会话是否被跟踪（测试/看板诊断）。 */
    isTracking: (sessionId) => sessions.has(trimOf(sessionId)),
    /**
     * R0/X2 [需求外新增｜理由：每轮唤醒一行的**幂等**（同一失败只注入一次）必须在真实 driver 上可断言，
     * 否则判据只能靠读代码]。测试用的最小驱动器入口：取会话记录 + 直接跑一轮「关闭轮次 ⇒ 落账 ⇒ 唤醒」，
     * ⛔ 不新增生产行为（两者都只是把内部函数暴露给断言）。
     */
    __test: {
      recOf: (sessionId) => sessions.get(trimOf(sessionId)),
      flushClosedRound: (rec, closed) => flushClosedRounds(rec, [closed]),
    },
  }
}

// ---------------------------------------------------------------------------
// ack/check 工具执行体（tools-main `superagent_context_attribution` handler 复用；纯组装 + storage 事务）
// ---------------------------------------------------------------------------

/**
 * `superagent_context_attribution` 工具执行体（仅秘书/lead 面注册）。
 *
 * action=check：只读返回 pending 轮次/最近 acked/scope 重整/会话基准 + 映射表 task 列表（⛔ 零写副作用）。
 * action=ack：lead 判断后的记账：账本 rows ⇒ acked；targets ⇒ 写回 `.superagent/context-tasks.json`
 *   （复用 P3 `assignContextTask`：rounds 去重升序；只更新既有 task key）；noOwner:true ⇒ 只记无归属
 *   （⛔ 不写 mapping；留会话按 3 轮/3h 地板）；scopeId ⇒ 清 scope 重整提醒。
 *   **幂等**：重复 ack 同一批 round ⇒ `alreadyAcked`，不重复写；失败可见（fail-closed，不猜归属）。
 *   **早期版本 C6 会话作用域**：`sessionId`（ack 作用域＝目标会话；缺省=调用会话）显式 rounds 只命中该会话行（旧行缺 sessionId 兼容），
 * 未给 rounds 时也只清该会话 pending；同号轮在作用域内多行 ⇒ `context/round-session-ambiguous` fail-closed。
 * 交接修复 A3：`sessionId` 可显式传**旧 lead 会话**
 *   （跨会话收口）；`by`（审计 ackBy，缺省=sessionId）由工具面传**调用者会话** ⇒ 审计记谁 ack（⛔ 记错成目标会话）。
 * 早期版本 R3/X3③（用户原话「其它会话的本来应该直接排除出去」）：**check/ack 出参按调用会话收敛**
 *   （作用域＝显式 `sessionId`（逃生口/查旧会话）|| `by`（调用者）；两者皆空 ⇒ 全量＝旧行为逐字一致）；
 *   出参只增 `pendingAllCount`/`pendingOtherSessionCount`/`pendingSessionId`（全量审计口径）；
 *   账本不动（读侧过滤 ⇒ 全部轮次仍可审计/可回捞）。⛔ 不改唤醒/backlog/cut 三处已过滤逻辑
 *   （唤醒内文/积压计数/cut 标注索引仍各自按会话过滤，本次 diff 为空）。
 *
 * @param {{readState:Function, withState:Function}} deps
 * @returns {(input:{workspace:string, sessionId?:string, by?:string, action?:string, rounds?:number[], targets?:string[],
 *   noOwner?:boolean, reason?:string, note?:string, scopeId?:string}) => Promise<object>}
 */
export function createContextAttributionToolHandler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const loadMappingFn = typeof d.loadContextMapping === 'function' ? d.loadContextMapping : loadContextMapping
  const saveMappingFn = typeof d.saveContextMapping === 'function' ? d.saveContextMapping : saveContextMapping
  // 早期版本 F5 Ring3（ring-plan §R3.2-1）：ack 写 mapping 成功后调用的**增量刷新依赖**（由 index 装配注入；
  // 依赖方向 attribution→（注入）→export 保持不变；未注入 ⇒ 不刷新＝旧行为逐字不变）。
  const refreshContextFn = typeof d.refreshContext === 'function' ? d.refreshContext : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}

  return async function contextAttributionTool(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = trimOf(i.workspace)
    const action = CONTEXT_ATTRIBUTION_ACTIONS.includes(i.action) ? i.action : 'check'
    if (workspace === '') return { ok: false, code: 'context-attribution/no-workspace', message: 'workspace 不可解析（工具须在 fwsuperagent 会话内调用）' }
    let state
    try {
      state = await readStateFn(workspace)
    } catch (error) {
      // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 掩盖成 state-unreadable）。
      if (isSchemaGateErrorOf(error)) {
        return {
          ok: false,
          code: error.code,
          message: error instanceof Error ? error.message : String(error),
          ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
          ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
          schemaVersion: error.schemaVersion ?? null,
          reason: error.reason ?? null,
        }
      }
      return { ok: false, code: 'context-attribution/state-unreadable', message: error instanceof Error ? error.message : String(error) }
    }
    const loaded = loadMappingFn ? loadMappingFn(workspace) : loadContextMapping(workspace)
    const mapping = isObject(loaded?.mapping) ? loaded.mapping : emptyContextMappingLite()
    // 早期版本 B1：任务行 = **scope 一级遍历**（scope→chain→ticket）+ 旧 key 兼容；带稳定树地址。
    const taskRows = (() => {
      try {
        return flattenContextTasks(mapping).map((row) => ({
          key: row.key,
          address: row.address,
          node: row.node,
          status: trimOf(row.status) || 'active',
          scopeId: trimOf(row.scopeId) || null,
          chainId: trimOf(row.chainId) || null,
          ticketId: trimOf(row.ticketId) || null,
          scopeItemKey: trimOf(row.scopeItemKey) || null,
          rounds: Array.isArray(row.rounds) ? row.rounds.length : 0,
          lastRound: Array.isArray(row.rounds) && row.rounds.length > 0 ? row.rounds[row.rounds.length - 1] : null,
          files: Array.isArray(row.files) ? row.files.map((file) => trimOf(isObject(file) ? file.path : file)).filter((path) => path !== '') : [],
        }))
      } catch {
        return []
      }
    })()
    const mappingTree = (() => {
      try { return contextMappingScopes(mapping) } catch { return [] }
    })()
    if (action === 'check') {
      // 早期版本 R3/X3③（用户原话「其它会话的本来应该直接排除出去」）：出参按**调用会话**收敛 pending；
      // `sessionId` 显式传值（工具面传 ＝ 显式逃生口 / 显式查旧会话）⇒ 按该会话；两者皆空 ⇒ 全量（旧行为逐字一致）。
      const pendingScope = trimOf(i.sessionId) || trimOf(i.by)
      const snapshot = buildContextAttributionSnapshot(state, { recentLimit: 10, pendingSessionId: pendingScope })
      return {
        ok: true,
        action: 'check',
        workspace,
        sessionId: trimOf(i.sessionId) || null,
        // 出参 pending 的会话作用域（null ⇒ 全量；全量审计量见 attribution.pendingAllCount）。
        pendingSessionId: trimOf(pendingScope) || null,
        mapping: {
          path: trimOf(loaded?.path) || '',
          ok: loaded?.ok === true,
          code: trimOf(loaded?.code) || null,
          version: isObject(mapping) ? Number(mapping.version) || CONTEXT_MAPPING_VERSION : CONTEXT_MAPPING_VERSION,
          tree: mappingTree,
          tasks: taskRows,
        },
        policy: {
          judge: '秘书（模型判断；⛔ 代码不自动判定归属）',
          trigger: 'round（真实用户消息→该轮 turn 结束；与链环解耦）',
          hard: '未 ack ⇒ 下一轮唤醒重复提醒（无开关可关）；⛔ 不阻断链/票派发',
          noOwner: '判不了 ⇒ noOwner:true（⛔ 不硬塞；留会话 3 轮/3h 地板）',
          roundKey: '轮次身份＝sessionId#roundNo（多秘书会话同号轮各自记账/唤醒；ack 只清本会话，旧行缺 sessionId 按 roundNo 兼容可 ack）',
          target: `追加目标＝映射 ${CONTEXT_MAPPING_REL} 的 scope→chain→ticket 树地址（如 S-…/C-…/T-…；旧 task key 兼容寻址）`,
        },
        attribution: snapshot,
        // R4/X3④：把读侧降噪结论直接摆在出参顶层（只增字段；快照内同名段仍是权威源）。
        floorSuppressed: {
          applied: trimOf(pendingScope) !== '',
          // 本会话地板外「确定无归属」被读侧跳过的量（账本原样；⛔ ack/⛔ 写映射；需要时显式 sessionId 查全部）。
          count: snapshot.floorSuppressedCount,
          rounds: snapshot.floorSuppressedRounds,
          floor: { keepRounds: LIVE_FLOOR_KEEP_ROUNDS, floorMs: LIVE_FLOOR_3H_MS },
        },
      }
    }
    // ---- ack ----
    if (typeof withStateFn !== 'function') return { ok: false, code: 'context-attribution/storage-unavailable' }
    const roundsInput = Array.isArray(i.rounds) ? i.rounds : undefined
    if (roundsInput !== undefined) {
      const invalid = roundsInput.filter((value) => !Number.isInteger(Number(value)) || Number(value) <= 0)
      if (invalid.length > 0) return { ok: false, code: 'superagent/invalid-args', message: '`rounds` 必须是正整数数组' }
    }
    if (i.targets !== undefined && !Array.isArray(i.targets)) return { ok: false, code: 'superagent/invalid-args', message: '`targets` 必须是字符串数组（旧 task key 或 scope→chain→ticket 树地址）' }
    const targets = (Array.isArray(i.targets) ? i.targets : []).map(trimOf).filter((key) => key !== '')
    const noOwner = i.noOwner === true
    const scopeId = trimOf(i.scopeId)
    if (targets.length === 0 && noOwner !== true && scopeId === '') {
      return {
        ok: false,
        code: 'context/ack-needs-judgment',
        message: 'ack 需要 `targets`（task key）/ `noOwner:true`（判无归属）/ `scopeId`（清 scope 重整）之一 —— 归属判断归秘书，代码不猜。',
      }
    }
    const requestedRounds = roundsInput === undefined ? undefined : roundsInput.map((value) => Number(value))
    // ① 先算账本 ack 结果（纯函数；不写盘）并校验 mapping（缺 task key ⇒ fail-closed，不半截）。
    const ackPreview = applyAttributionAck(state.contextAttribution, {
      rounds: requestedRounds,
      targets,
      noOwner,
      reason: trimOf(i.reason),
      note: trimOf(i.note),
      scopeId,
      sessionId: trimOf(i.sessionId),
      by: trimOf(i.by) || trimOf(i.sessionId) || 'lead',
      now: nowFn(),
    })
    if (ackPreview.ok !== true) return ackPreview
    let mappingWrite = null
    if (targets.length > 0 && noOwner !== true) {
      const roundsToWrite = ackPreview.acked.length > 0 ? ackPreview.acked : ackPreview.alreadyAcked
      const mappingResult = applyAttributionToMapping(mapping, { targets, rounds: roundsToWrite, note: trimOf(i.note) })
      if (mappingResult.ok !== true) {
        return {
          ok: false,
          code: mappingResult.code,
          message: mappingResult.message,
          missingKeys: mappingResult.missingKeys,
          mapping: { path: trimOf(loaded?.path) || '', changedKeys: mappingResult.changedKeys },
          ledgerUnchanged: true,
          hint: `先人工把 task key 加进 \`${CONTEXT_MAPPING_REL}\`（新任务=加映射重跑；⛔ 代码不自动建任务）后重试 ack。`,
        }
      }
      if (mappingResult.changedKeys.length > 0) {
        const saved = saveMappingFn(workspace, mappingResult.mapping)
        if (saved?.ok !== true) {
          return { ok: false, code: 'context/mapping-write-failed', message: trimOf(saved?.message) || '映射表写入失败', ledgerUnchanged: true }
        }
        mappingWrite = { path: trimOf(saved.path) || trimOf(loaded?.path) || '', changedKeys: mappingResult.changedKeys, roundsByKey: mappingResult.roundsByKey }
      } else {
        mappingWrite = { path: trimOf(loaded?.path) || '', changedKeys: [], roundsByKey: mappingResult.roundsByKey }
      }
    }
    // ② mapping 写成功（或无需写）⇒ 账本 ack 落盘（原子事务）。
    let result
    try {
      result = await withStateFn(workspace, (live) => {
        ensureAttributionOnLiveState(live)
        const applied = applyAttributionAck(live.contextAttribution, {
          rounds: requestedRounds,
          targets,
          noOwner,
          reason: trimOf(i.reason),
          note: trimOf(i.note),
          scopeId,
          sessionId: trimOf(i.sessionId),
          by: trimOf(i.by) || trimOf(i.sessionId) || 'lead',
          now: nowFn(),
        })
        if (applied.ok !== true) return applied
        live.contextAttribution = applied.doc
        // F11/R6：ack 后本会话 pending ≤ 阈值 ⇒ 清积压告警行（applyAttributionAck 已清 signature；同事务 prune）。
        pruneBacklogWatchdogAlertsOf(live)
        return applied
      })
    } catch (error) {
      return { ok: false, code: 'context-attribution/state-write-failed', message: error instanceof Error ? error.message : String(error), mappingWrite }
    }
    // 早期版本 F5 Ring3（ring-plan §R3.2-1/2/3）：mapping+账本写成功后 **同一异步链内 await** 增量刷新 A 档文件。
    // - 仅当本次 ack 使 mapping rounds 实际变化（`mappingWrite.changedKeys` 非空）才刷新；⛔ fire-and-forget；
    // - 失败 fail-soft：⛔ 不改 ack 结果/账本（只回填 `contextRefresh` 供 lead 看见 + trace；重试由 watchdog 巡检）；
    // - Q7 跨会话同号轮冲突 ⇒ 刷新层 fail-loud 返回（ack 本身仍成功）。
    let contextRefresh = null
    if (typeof refreshContextFn === 'function' && isObject(mappingWrite) && Array.isArray(mappingWrite.changedKeys) && mappingWrite.changedKeys.length > 0) {
      try {
        contextRefresh = await refreshContextFn({
          workspace,
          sessionId: trimOf(i.sessionId),
          taskKeys: mappingWrite.changedKeys,
          roundsByKey: mappingWrite.roundsByKey,
          ackedRounds: result.acked,
          trigger: 'ack',
        })
      } catch (error) {
        contextRefresh = { ok: false, code: 'context/refresh-threw', message: error instanceof Error ? error.message : String(error) }
        try { traceFn(`context-attribution: ack refresh threw: ${contextRefresh.message}`) } catch { /* trace fail-soft */ }
      }
    }
    // 早期版本 R3/X3③：ack 出参同样按**本次作用域会话**收敛（与上面账本 ack 的作用域完全同源：
    // 显式 `sessionId`=目标会话 / 缺省=调用会话 `by`；两者皆空 ⇒ 全量＝旧行为逐字一致）。
    const ackScope = trimOf(i.sessionId) || trimOf(i.by)
    const pending = pendingRoundsOf({ contextAttribution: result.doc }, ackScope)
    const pendingAll = pendingRoundsOf({ contextAttribution: result.doc })
    return {
      ok: result.ok === true,
      action: 'ack',
      workspace,
      sessionId: trimOf(i.sessionId) || null,
      // 出参 pending 的会话作用域（null ⇒ 全量口径；全量审计量见 pendingAllCount）。
      pendingSessionId: ackScope === '' ? null : ackScope,
      ackedRounds: result.acked,
      alreadyAckedRounds: result.alreadyAcked,
      notFoundRounds: result.notFound,
      noOwner,
      targets,
      scopeReorg: { scopeId: scopeId || null, acked: result.reorgAcked === true, notFound: result.reorgNotFound === true },
      // 整 scope 一条 ack 收口：本次被标记「已收口」的陈旧提醒条数（只读写回 stale 记录；⛔ 不 ack 未判断轮次）。
      stale: { scopeId: scopeId || null, acked: Number.isInteger(result.staleAcked) ? result.staleAcked : 0 },
      mapping: mappingWrite,
      // 早期版本 F5 Ring3：ack 后增量刷新结果（null=无 rounds 变化/未注入；ok=false ⇒ fail-soft 可见，不影响 ack ok）。
      contextRefresh,
      pendingCount: pending.length,
      // 早期版本 R3/X3③：全量审计口径（只增字段；作用域为空时恒等于 pendingCount、另计 0）。
      pendingAllCount: pendingAll.length,
      pendingOtherSessionCount: pendingAll.length - pending.length,
      pendingRounds: pending.map((row) => row.roundNo),
      pendingRefs: pending.map((row) => ({ sessionId: trimOf(row.sessionId) || null, roundNo: row.roundNo, status: row.status })),
      // 早期版本 R3/X3③：next 文案改「本会话」口径（作用域为空⇒全量，与旧文案同义）。
      next: pending.length === 0
        ? (ackScope === '' ? '本工作区无未 ack 轮次。' : '本会话无未 ack 轮次（其它会话的轮次已排除；如需查看/收口旧会话 ⇒ 显式传 `sessionId`）。')
        : (ackScope === ''
          ? `仍有 ${pending.length} 轮待判断（下一轮唤醒会再次提醒；⛔ 无开关可关）。`
          : `本会话仍有 ${pending.length} 轮待判断（其它会话的轮次已排除；下一轮唤醒会再次提醒；⛔ 无开关可关）。`),
    }
  }

  /** 映射缺省（本函数内部用；避免 import 顺序问题）。 */
  function emptyContextMappingLite() {
    return { version: CONTEXT_MAPPING_VERSION, config: {}, scopes: {}, legacy: { tasks: {} }, tasks: {} }
  }
}

/** 映射路径（工具返回/诊断用；与 P3 同源常量）。 */
export function contextMappingHint() {
  return CONTEXT_MAPPING_REL
}

/** 供 tools-main 直接 import 的 storage 依赖（生产装配；测试可绕过）。 */
export { loadContextMapping as loadAttributionMapping, saveContextMapping as saveAttributionMapping, normalizeContextMapping as normalizeAttributionMapping }
