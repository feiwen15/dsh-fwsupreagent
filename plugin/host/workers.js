/**
 * workers.js — Superagent M2 执行者会话生命周期（Host 平面，零 `@deepseek-ai/*` import）。
 *
 * 职责：一张工单 → 一个执行者会话（`worker-<ticketId>`）+ 一个独立工作目录
 * （`<workspace>/worktrees/<ticketId>`），投递任务卡、追加上下文、停止、事件映射。
 * 会话创建/装饰复用 `./decorate.js` 的 `createWorkerSession` / `decorateWorkerSession`（M0 已建）。
 *
 * 约束与事实（证据见 docs/API-probe.md v2 真机结果）：
 *  - 只用 `ctx.*` 服务 + `node:*`；link/工作区安装形态下 `@deepseek-ai/*` 运行时不可解析。
 *  - 探针 #3 ok：`sessionController.create/resolveAgent/rename` 可用；`workspaceRegistry.create` 可用。
 *  - 探针 #4 ok：`agents.get(id)` 与 `inject/steer/followup` 可用。
 *  - 探针 #5 ok：`tools.restrict/guard` 可用（装饰侧已做名字过滤）。
 *  - 探针 #9 unavailable：Host 平面拿不到 preset realm 的 `ctx.compaction` → M2 不接压缩（回退口径）。
 *
 * 借鉴来源（只借思路/接口形状，代码为本项目重写）：
 *  - `dsh-superagent-prototype src/executor/dsh.ts:24-26`（`worker-<ticketId>` 命名；MIT，见 THIRD_PARTY_NOTICES.md）、
 *    `:424-470`（launch：目录准备 → 建/复用会话 → 投 assignment）、`:357-370`（stop：取消 turn）、
 *    `:476-512`（install：agent/status、session/event、agent/error 事件接线）；
 *  - `dsh-superagent-prototype src/app/delivery.ts:66-85`（inject/steer/followup 三种投递语义；MIT，见 THIRD_PARTY_NOTICES.md）；
 *  - `实现稿.md §7`（工作目录、任务卡、超时、重试、并发）、§4.2（执行者汇报工具）；
 *  - `docs/reuse-superagent.md` §2.5/§2.7/§2.9（会话创建参数、通知投递、会话销毁）。
 *
 * 失败约定：所有公开函数 **不抛**；失败返回 `{ ok: false, code, message }`。
 * 事件映射（onEvent）只给"状态建议"，不改工单——工单状态由调用方用 `tickets.js` 迁移。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { installDecoration } from './decorate.js'
// 早期版本 / 0.6.35 Ring1 A①：执行者会话 id ⇄ 票号解析（单一口径纯函数，
// 派生 attempt id 的基名候选/账本绑定判据都在 ticket-identity.js；本模块只管注册表/别名）。
import {
  ticketIdCandidatesOfSession,
  baseTicketIdOfSession,
  ledgerHasWorkerSession,
  sessionMatchesTicketId,
} from './ticket-identity.js'
// 早期版本 / 0.6.37 环2：在途判定按六态归一化（旧失败族 ⇒ needs_you）。
import { errorMessageOf as errorText, isNonEmptyString, fromTicketStatus } from './status-normalize.js'
// 注入来源标记（三类，单一来源）：执行者任务卡/消息缺省=代码自动注入。
import { INJECTION_SOURCE_MARKS, decorateInjectText, ensureInjectionMark } from './injection-source.js'
// 早期版本 R5-L：工作区比较键收口到 host/workspace-root.js#workspaceKeyOf（leaf 模块，零环）。
import { workspaceKeyOf } from './workspace-root.js'
// 早期环 T：任务卡「动工前必读」段（解析后绝对路径 + 字节/行数；
// 注入不截断、全数列出；四步 + 完成 report 的 contextRead 声明要求）。
import { buildPreWorkContextSection, contextRefEntriesOf } from './context-refs.js'
// D95-3：派单卡注入「票面备注与
// 裁决（派单快照）」段——纯函数单一来源在 `ticket-note-inject.js`，本模块只在**选卡后**接线
// （含自定义 `options.taskCard` 直投，如 I2 打回卡）；fail-soft，⛔ 不阻断派单。
import { BRIEF_NOTES_SECTION_HEAD, buildTicketNotesCardSection } from './ticket-note-inject.js'
// 早期版本 / F9-D R1：worker 生命周期五态**单一派生**（spawned/running/done/failed/lost）。
// 公开记录（看板/工具/诊断消费点）只带派生值；调度内部判据仍用原始 record.status（见 IN_FLIGHT_* / isReusableWorkerRecord）。
import { workerLifecycleStateOf } from './worker-lifecycle.js'

/** 执行者会话 id 前缀（与 decorate.js / 原型 dsh.ts:24-26 一致）。 */
const WORKER_SESSION_PREFIX = 'worker-'
/** M2 默认 agent preset：先用 DSH 标准 preset，不依赖自定义 preset（Lead 指示）。 */
export const DEFAULT_WORKER_PRESET = 'standard'
/** 默认交付要求（工单没写 delivery 时用）。 */
export const DEFAULT_DELIVERY =
  '完成后报告：改了哪些文件、测试命令与结果、风险点、未完成项；完成后停下等待审查，不自动合并、不替用户做审查决定。'
/**
 * 任务卡**正文**上限（字符），防止模型被超长输入拖垮。
 *
 * 早期环 T attempt2 段是
 * **保护区**——不参与本上限、永不截断（全数列出按用户要求）。
 * 本上限只约束保护区之外的正文；正文超限时先截尾部，必要时才截保护区之前的原话段（保护区仍完整保留）。
 */
const TASK_CARD_MAX_CHARS = 6000
/** 任务卡截断标记（唯一来源；保护区前后都复用）。 */
const TASK_CARD_TRUNCATION_MARK = '\n…（任务卡已截断，完整内容见工单记录）'
const GIT_TIMEOUT_MS = 60_000

// ---------------------------------------------------------------------------
// 进程内状态
// ---------------------------------------------------------------------------

/** sessionId → 执行者记录（只在当前 Host 进程内有效；DSH 重启后由 M4 恢复） */
const registry = new Map()
/** 早期版本 A①③：sessionId → {ticketId, reason, at} 别名表（续/唤醒/重试补登记；幂等，上限 512）。 */
const aliasRegistry = new Map()
/** ctx → decoration API（懒加载，每 ctx 一个实例） */
const decorations = new WeakMap()
/** ctx → 额外 decoration 选项（configureWorkers 可覆盖下一次懒加载） */
const decorationOptions = new WeakMap()
/** 消息 id 序号（同进程内唯一） */
let messageSeq = 0

/**
 * G-P1-1：模块代次号。
 * 插件每次卸载 dispose 时 +1；在途异步流程（装饰重试等）捕获启动时代次，代次变化即自行停止，
 * 避免"卸载后仍写 registry/继续装饰会话"。热启动后从 0 尺寸/0 序号开始（不读上一代残留）。
 */
let loadGeneration = 0

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const nowIso = () => new Date().toISOString()
const fail = (code, message) => ({ ok: false, code, message })
const trim = (value, max) => (typeof value === 'string' ? value.slice(0, max) : '')

/** 目录名安全化（ticketId 由 storage 生成，形如 `早期编号`，这里仍做防御）。 */
function safeName(value) {
  const text = String(value ?? '').replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')
  return text || `worker-${Date.now()}`
}

/** 取 ctx 上的服务：优先属性，其次 ctx.get(name)，最后 ctx.root.get(name)（只读、失败返回 undefined）。 */
function serviceOf(ctx, name) {
  try {
    if (ctx?.[name] !== undefined) return ctx[name]
  } catch {
    /* 属性访问被 Cordis inject 限制拦截：继续用 get 路径 */
  }
  try {
    if (typeof ctx?.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value
    }
  } catch {
    /* get 抛错：按不可用处理 */
  }
  try {
    if (typeof ctx?.root?.get === 'function') {
      const value = ctx.root.get(name)
      if (value !== undefined) return value
    }
  } catch {
    /* root.get 抛错：按不可用处理 */
  }
  return undefined
}

function agentsOf(ctx) {
  const agents = serviceOf(ctx, 'agents')
  return agents && typeof agents.get === 'function' ? agents : undefined
}

/** 会话 id 规整：接受 ticket/记录/字符串。 */
function ticketIdOf(value) {
  if (typeof value === 'string' && value !== '') return value
  if (isObject(value) && isNonEmptyString(value.ticketId)) return value.ticketId
  if (isObject(value) && isNonEmptyString(value.id)) return value.id
  return undefined
}

/** 由 ticketId 生成规范会话 id。 */
export function workerSessionId(ticketId) {
  return `${WORKER_SESSION_PREFIX}${String(ticketId)}`
}

/**
 * 由会话 id 还原 ticketId（**基名候选，不认账**；认账查账本/注册表）。
 * 兼容重试/派生后缀：`-a<n>`、`-a<n>-<suffix>`（如真机 `-a1-kn2f`/`-a2-1015`）。
 * 早期版本 A①：改用 ticket-identity 单一口径（`ticketIdCandidatesOfSession` 的基名候选）。
 */
export function ticketIdOfSession(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : (isObject(sessionId) ? sessionId.id : undefined)
  if (typeof id !== 'string' || !id.startsWith(WORKER_SESSION_PREFIX)) return undefined
  const base = baseTicketIdOfSession(id)
  return base === '' ? undefined : base
}

/** 是否执行者会话：先看本进程登记表/别名表，再退回 `worker-` 前缀规则（重启后仍可判）。 */
export function isWorkerSession(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId : (isObject(sessionId) ? sessionId.id : undefined)
  if (typeof id !== 'string' || id === '') return false
  return registry.has(id) || aliasRegistry.has(id) || id.startsWith(WORKER_SESSION_PREFIX)
}

/**
 * 取一条执行者记录（sessionId / ticketId / 派生 sessionId 均可），不存在返回 undefined。
 * 早期版本 A①：精确 key → 别名表 → 派生基名候选（仍只在**同票**记录内找，不 fail-open 到任意票）。
 */
export function getWorker(reference) {
  if (typeof reference === 'string') {
    if (registry.has(reference)) return registry.get(reference)
    const alias = aliasRegistry.get(reference)
    if (alias !== undefined) {
      const byAlias = recordOfTicketId(alias.ticketId)
      if (byAlias !== undefined) return byAlias
    }
    for (const candidate of [reference, ...ticketIdCandidatesOfSession(reference)]) {
      const record = recordOfTicketId(candidate)
      if (record !== undefined) return record
    }
    return undefined
  }
  const ticketId = ticketIdOf(reference)
  if (ticketId === undefined) return undefined
  return recordOfTicketId(ticketId)
}

/** 按票号找记录（同票可能有多条历史记录：优先 running/idle 活记录，其次最近 startedAt）。 */
function recordOfTicketId(ticketId) {
  let best
  let bestStarted = -Infinity
  for (const record of registry.values()) {
    if (record.ticketId !== ticketId) continue
    const status = typeof record.status === 'string' ? record.status : ''
    if (status === 'running' || status === 'idle') return record
    const started = typeof record.startedAt === 'string' ? Date.parse(record.startedAt) : NaN
    const startedMs = Number.isFinite(started) ? started : -Infinity
    if (best === undefined || startedMs >= bestStarted) {
      best = record
      bestStarted = startedMs
    }
  }
  return best
}

/** 只读快照（JSON 安全，不含 agent 引用）：给看板/自检/测试用。 */
export function listWorkers() {
  return [...registry.values()].map(record => publicRecord(record))
}

/** 别名表只读快照（诊断/测试用）。 */
function listWorkerAliases() {
  return [...aliasRegistry.entries()].map(([sessionId, row]) => ({ sessionId, ...row }))
}

/** 清空进程内登记（卸载/测试用；不 cancel 会话——用 stop 逐个停）。 */
export function resetWorkers() {
  const count = registry.size
  registry.clear()
  return count
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.35 Ring1 A①③
//
//
// ③ 续会话/唤醒/重试时**补登记别名**（实际 sessionId ↔ 基名 `worker-<票号>`）：resume/冷唤醒可能
// 产生派生会话 id（`-a<n>-<suffix>`），或并发派发把 registry 行覆盖/删除（真机：
// 双派发导致首会话 registry 行被覆盖后删除 ⇒ superagent_report 返回 not-a-worker-session）。
// 别名表 sessionId→ticketId 幂等写入 + 审计事件由宿主（index.js）落 `worker/alias-registered`。
// ① 身份解析：`resolveWorkerIdentity(sessionId)` 只返回**候选 + via**；认账（票存在/账本绑定）由宿主
// 上下文（state 台账）完成 —— 本模块不读 state，保持零依赖/永不抛。
// ---------------------------------------------------------------------------

/** 别名表上限（防止进程长跑无限增长；超出丢最早条目）。 */
const WORKER_ALIAS_LIMIT = 512

/**
 * 幂等登记一条 worker 别名：`sessionId → ticketId`（reason 仅审计）。
 * @param {string} sessionId 实际会话 id（可为派生变体）
 * @param {string} ticketId 票号（基名）
 * @param {{reason?:string, at?:string}} [options]
 * @returns {{ok:boolean, changed:boolean, sessionId:string, ticketId:string, reason:string, code?:string}}
 */
export function registerWorkerAlias(sessionId, ticketId, options = {}) {
  const sid = isNonEmptyString(sessionId) ? sessionId.trim() : ''
  const tid = isNonEmptyString(ticketId) ? ticketId.trim() : ''
  const reason = isObject(options) && isNonEmptyString(options.reason) ? options.reason.trim() : 'unspecified'
  const at = isObject(options) && isNonEmptyString(options.at) ? options.at : nowIso()
  if (sid === '' || tid === '') return { ok: false, changed: false, sessionId: sid, ticketId: tid, reason, code: 'bad-input' }
  const existing = aliasRegistry.get(sid)
  if (existing !== undefined && existing.ticketId === tid) {
    return { ok: true, changed: false, sessionId: sid, ticketId: tid, reason }
  }
  aliasRegistry.set(sid, { ticketId: tid, reason, at })
  if (aliasRegistry.size > WORKER_ALIAS_LIMIT) {
    const oldest = aliasRegistry.keys().next().value
    if (typeof oldest === 'string') aliasRegistry.delete(oldest)
  }
  return { ok: true, changed: true, sessionId: sid, ticketId: tid, reason }
}

/** 查别名（sessionId → ticketId；不存在返回 ''）。 */
export function ticketIdOfAlias(sessionId) {
  const sid = isNonEmptyString(sessionId) ? sessionId.trim() : ''
  if (sid === '') return ''
  const row = aliasRegistry.get(sid)
  return row === undefined ? '' : row.ticketId
}

/** 清空别名表（测试/卸载用）。 */
export function resetWorkerAliases() {
  const count = aliasRegistry.size
  aliasRegistry.clear()
  return count
}

/**
 * G-P1-1：插件卸载时重置**模块级**进程内状态（幂等、永不抛）。
 *
 * 覆盖：`registry`（worker 记录）/`aliasRegistry`（别名）/`messageSeq`（消息 id 序号）+
 * 代次号自增（让在途异步流程自行停止）。`decorations`/`decorationOptions` 是 WeakMap(ctx)，
 * 旧 ctx 不可达即回收，无需清理。
 *
 * @returns {{ok:true, generation:number, workers:number, aliases:number}}
 */
export function disposeWorkerModuleState() {
  let workers = 0
  let aliases = 0
  try { workers = registry.size; registry.clear() } catch { /* best-effort */ }
  try { aliases = aliasRegistry.size; aliasRegistry.clear() } catch { /* best-effort */ }
  try { messageSeq = 0 } catch { /* best-effort */ }
  loadGeneration += 1
  return { ok: true, generation: loadGeneration, workers, aliases }
}

/** 当前模块代次号（在途异步流程判停用；只读）。 */
export function workerLoadGeneration() {
  return loadGeneration
}

/**
 * 早期版本 A① 身份解析（注册表/别名/派生候选；**不读 state**、永不抛）。
 *
 * `via`：`registry`（精确登记行）/ `alias`（补登记别名）/ `derived`（派生基名候选命中同票记录）。
 * 返回的 `ticketId` 仍需宿主用 state 台账复核（票存在 + 会话绑定），复核不过 ⇒ fail-closed。
 *
 * @param {unknown} sessionId
 * @returns {{ok:boolean, code?:string, sessionId:string, ticketId?:string, recordSessionId?:string,
 *   via?:'registry'|'alias'|'derived', candidates?:string[], record?:object}}
 */
export function resolveWorkerIdentity(sessionId) {
  const sid = isNonEmptyString(sessionId) ? sessionId.trim() : ''
  if (sid === '') return { ok: false, code: 'no-session-id', sessionId: '' }
  const exact = registry.get(sid)
  if (exact !== undefined) {
    return { ok: true, sessionId: sid, ticketId: exact.ticketId, recordSessionId: exact.sessionId, via: 'registry', record: exact }
  }
  const alias = aliasRegistry.get(sid)
  if (alias !== undefined) {
    const record = recordOfTicketId(alias.ticketId)
    return { ok: true, sessionId: sid, ticketId: alias.ticketId, recordSessionId: record?.sessionId, via: 'alias', record }
  }
  const candidates = ticketIdCandidatesOfSession(sid)
  for (const candidate of candidates) {
    const record = recordOfTicketId(candidate)
    if (record !== undefined) {
      return { ok: true, sessionId: sid, ticketId: record.ticketId, recordSessionId: record.sessionId, via: 'derived', candidates, record }
    }
  }
  return { ok: false, code: 'not-a-worker-session', sessionId: sid, ...(candidates.length > 0 ? { candidates } : {}) }
}

/**
 * 票台账绑定判据（纯函数便捷封装）：账本记录过该会话，或会话基名与票号一致（派生 id 允许）。
 * @param {object} ticket
 * @param {string} sessionId
 * @returns {{match:boolean, via:'ledger'|'derived'|''}}
 */
function ticketLedgerBindsSession(ticket, sessionId) {
  const ledger = ledgerHasWorkerSession(ticket, sessionId)
  if (ledger.match) return { match: true, via: 'ledger' }
  if (sessionMatchesTicketId(sessionId, ticket?.id)) return { match: true, via: 'derived' }
  return { match: false, via: '' }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.34 Ring1 A③/A⑤
//
// A③ 同票重复派发幂等：旧实现只有 `start()` 内的「进程 registry 已有活会话 ⇒ reused」一道闸，
//   registry.set 发生在异步窗口末端 ⇒ stop→retry × in-flight deferred / 两次并发 startWorker 可双建会话。
// 本区提供纯判据（票在途 + worker 记录活 ⇒ 复用）+ 单飞 Map，供 index.js 派发入口使用。
// A⑤ 并发槽跨工作区隔离：旧实现用**全局** registry 数 running ⇒ 他区（godot）3 个 worker 把本区派发
//   defer 掉（早期 真机：T-042 `dispatch deferred: concurrency (running=3 limit=1)`，
// 本区 0 worker）。本区提供「按 workspaceDir 归一比较」的计槽纯函数；缺/非法 workspaceDir 的记录
// 按 `options.workspaceOfTicket(ticketId)`（宿主用票 `workspaceRoot` 兜底）再判，仍无法判定 ⇒ **不计入**
//   （宁可本区少算一格，也不让他区 worker 卡住本区派发；判据见环1 报告）。
// ---------------------------------------------------------------------------

/** 派发「在途」判据用到的票状态（此时再派 = 重复派发）。 */
const IN_FLIGHT_TICKET_STATUSES = Object.freeze(['running', 'needs_you'])
/** 派发「在途」判据用到的 worker 记录状态（进程内仍活）。 */
const IN_FLIGHT_WORKER_STATUSES = Object.freeze(['running', 'idle'])

/**
 * 工作区路径比较键：`path.resolve` + Windows 大小写不敏感 + 去尾部分隔符。永不抛（非法 ⇒ ''）。
 * 早期版本 R5-L：实现收口到 `host/workspace-root.js#workspaceKeyOf`
 * （旧名保留为导出别名 ⇒ index.js / `m42` 等既有调用方契约不变）。
 * @param {unknown} value
 * @returns {string}
 */
export const workspaceCompareKeyOf = workspaceKeyOf

/**
 * 一条 worker 记录是否属于指定工作区（A⑤）。
 * - 记录 `workspaceDir` 可判定 ⇒ 与 workspace 归一比较；
 * - 记录缺/非法 `workspaceDir`（旧记录/兜底链）⇒ 返回 `false`（**不计入本区**，见文件头判据）；
 * 需要兜底时由调用方传 `fallbackWorkspaceDir`（如 `ticket.workspaceRoot`）。
 *
 * @param {object} record `listWorkers()` / `getWorker()` 形状的记录
 * @param {string} workspace 当前工作区
 * @param {{fallbackWorkspaceDir?:string}} [options]
 * @returns {boolean}
 */
export function workerBelongsToWorkspace(record, workspace, options = {}) {
  const workspaceKey = workspaceCompareKeyOf(workspace)
  if (workspaceKey === '') return false
  const recordKey = workspaceCompareKeyOf(record?.workspaceDir)
  if (recordKey !== '') return recordKey === workspaceKey
  const fallbackKey = workspaceCompareKeyOf(options?.fallbackWorkspaceDir)
  return fallbackKey !== '' && fallbackKey === workspaceKey
}

/**
 * 本工作区「占并发槽」的 worker 数（A⑤：`status==='running'` 才算占槽，与旧口径一致）。
 *
 * @param {object[]} records `listWorkers()` 结果（可跨工作区）
 * @param {string} workspace 当前工作区
 * @param {{workspaceOfTicket?:(ticketId:string)=>string|undefined}} [options]
 *        `workspaceOfTicket`：记录缺 workspaceDir 时按票 `workspaceRoot` 兜底（宿主注入）
 * @returns {number}
 */
export function countRunningWorkersForWorkspace(records, workspace, options = {}) {
  const workspaceOfTicket = typeof options?.workspaceOfTicket === 'function' ? options.workspaceOfTicket : undefined
  const rows = Array.isArray(records) ? records : []
  let count = 0
  for (const record of rows) {
    if (!isObject(record)) continue
    if (record.status !== 'running') continue
    const fallbackWorkspaceDir = workspaceOfTicket !== undefined && isNonEmptyString(record.ticketId)
      ? workspaceOfTicket(record.ticketId)
      : undefined
    if (workerBelongsToWorkspace(record, workspace, { fallbackWorkspaceDir })) count += 1
  }
  return count
}

/**
 * 早期版本 R5：**复用派发也要增长 attempts**（纯函数）。
 *
 * 真机症状（R4 §0）：`resume→redispatch` 账本标已重派、attempts 追加**重复 n=1**；复用路径
 * （同票在途 ⇒ `reuse:true`）旧实现**完全不追加 attempts** ⇒ 看板尝试数 / restart-recovery 最近
 * worker / cost 汇总 / I1 幂等键（attempt 口径）全部失准。
 *
 * 口径：复用=一次**真实派发动作**（只是复用既有执行者会话，不建新会话）⇒ 追加一条带
 * `reused:true` 的 attempt 行（`n=既有 attempts.length+1`，`sessionId`=在途 worker 会话，
 * `startedAt`=本次派发时刻）；并附 `reusedReason` 供账本核对（不伪造新会话）。上限
 * `MAX_REUSED_ATTEMPTS` 防死循环补派把 attempts 撑爆（超限只保留最近 N 条并保持 n 连续语义）。
 * @param {{attempts?:object[], inFlight?:{sessionId?:string,reason?:string}, at?:string}} [input]
 * @returns {{entry:object, attempts:object[], capped:boolean}}
 */
export const MAX_REUSED_ATTEMPTS = 100

export function planReusedDispatchAttempt(input = {}) {
  const i = isObject(input) ? input : {}
  const existing = Array.isArray(i.attempts) ? i.attempts.filter(isObject) : []
  const sessionId = isNonEmptyString(i.inFlight?.sessionId) ? i.inFlight.sessionId.trim() : ''
  const at = isNonEmptyString(i.at) ? i.at : new Date().toISOString()
  const entry = {
    n: nextAttemptNumber(existing),
    sessionId: sessionId || null,
    startedAt: at,
    reused: true,
    ...(isNonEmptyString(i.inFlight?.reason) ? { reusedReason: i.inFlight.reason } : {}),
  }
  const next = [...existing, entry]
  return {
    entry,
    attempts: next.length > MAX_REUSED_ATTEMPTS ? next.slice(-MAX_REUSED_ATTEMPTS) : next,
    capped: next.length > MAX_REUSED_ATTEMPTS,
  }
}

/**
 * 早期环6 A4：**attempts 编号不得重复**（纯函数）。
 *
 * 真机幻影：账本 attempts 出现重复 n=1（旧实现 n=length+1，用旧票快照
 * attempts=[] 重派 ⇒ 又写 n=1）。口径：`n = max(已有 n)+1`（无有效 n ⇒ 1）——对历史重复行也单调递增。
 * @param {object[]} [attempts]
 * @returns {number}
 */
export function nextAttemptNumber(attempts) {
  const rows = Array.isArray(attempts) ? attempts.filter(isObject) : []
  let max = 0
  for (const row of rows) {
    const n = Number.isFinite(row.n) ? Math.floor(row.n) : 0
    if (n > max) max = n
  }
  return max + 1
}

/**
 * 早期环6 A4：追加一条派发 attempt（**去重同 sessionId**；n 单调不重复）。
 * 宿主 startActivation 命中旧会话/重复结算时，同会话不重复追加 attempt 行。
 * @param {object[]} [attempts]
 * @param {{n?:number, sessionId?:string, startedAt?:string, reused?:boolean, reusedReason?:string}} [entry]
 * @returns {{attempts:object[], entry:object, duplicate:boolean, capped:boolean}}
 */
export function appendDispatchAttempt(attempts, entry = {}) {
  const existing = Array.isArray(attempts) ? attempts.filter(isObject) : []
  const e = isObject(entry) ? entry : {}
  const sessionId = isNonEmptyString(e.sessionId) ? e.sessionId.trim() : ''
  const at = isNonEmptyString(e.startedAt) ? e.startedAt : new Date().toISOString()
  if (sessionId !== '') {
    const prior = existing.find((row) => isNonEmptyString(row.sessionId) && row.sessionId === sessionId)
    if (prior !== undefined) return { attempts: existing, entry: prior, duplicate: true, capped: false }
  }
  const next = {
    n: Number.isInteger(e.n) && e.n > 0 ? e.n : nextAttemptNumber(existing),
    ...(sessionId === '' ? {} : { sessionId }),
    startedAt: at,
    ...(e.reused === true ? { reused: true } : {}),
    ...(isNonEmptyString(e.reusedReason) ? { reusedReason: e.reusedReason } : {}),
  }
  const rows = [...existing, next]
  return { attempts: rows.length > MAX_REUSED_ATTEMPTS ? rows.slice(-MAX_REUSED_ATTEMPTS) : rows, entry: next, duplicate: false, capped: rows.length > MAX_REUSED_ATTEMPTS }
}

/**
 * 早期环6 A4：规划执行者子会话 id（**不撞历史/已 dispose 的旧激活**）。
 *
 * 真机幻影：旧实现 childId 只由 attempts.length 派生（`-a1`），旧票快照 attempts=[] 重派 ⇒ childId
 * 撞旧会话 `worker-T-…-a1-hsg6`，宿主 startActivation 命中已 dispose 旧激活返回成功但不重启 turn。
 * 口径：attemptN = {@link nextAttemptNumber}；候选 `base`（a1）/`base-aN`；若候选已被占用
 * （registry 有旧记录 / attempts 里用过）⇒ 加唯一后缀 `-r2`..`-rN`（⛔ 不覆盖旧会话 id）。
 *
 * @param {{ticketId:string, attempts?:object[], isTaken?:(sessionId:string)=>boolean}} [input]
 * @returns {{attemptN:number, childId:string, baseId:string, collision:boolean, suffix:string}}
 */
export function planSubagentChildId(input = {}) {
  const i = isObject(input) ? input : {}
  const ticketId = isNonEmptyString(i.ticketId) ? i.ticketId.trim() : ''
  const attempts = Array.isArray(i.attempts) ? i.attempts.filter(isObject) : []
  const isTaken = typeof i.isTaken === 'function' ? i.isTaken : () => false
  const attemptN = nextAttemptNumber(attempts)
  const baseId = workerSessionId(ticketId)
  const usedSessions = new Set(attempts.map((row) => (isNonEmptyString(row.sessionId) ? row.sessionId.trim() : '')).filter((id) => id !== ''))
  const primary = attemptN > 1 ? `${baseId}-a${attemptN}` : baseId
  const taken = (candidate) => {
    if (usedSessions.has(candidate)) return true
    try { return isTaken(candidate) === true } catch { return false }
  }
  if (taken(primary) !== true) return { attemptN, childId: primary, baseId, collision: false, suffix: '' }
  for (let index = 2; index <= 32; index += 1) {
    const candidate = `${primary}-r${index}`
    if (taken(candidate) !== true) return { attemptN, childId: candidate, baseId, collision: true, suffix: `-r${index}` }
  }
  const fallback = `${primary}-r${Date.now().toString(36)}`
  return { attemptN, childId: fallback, baseId, collision: true, suffix: '-rn' }
}

/**
 * 早期环6 A4：**真启动校验**（纯函数）——"宿主说 started.ok" 不等于"执行者真的在跑"。
 *
 * 判据（与工单 A4 追加强制项一致）：
 *  - 无 live 探测能力 ⇒ `verified:'unknown'`（如实标未知，⛔ 不伪造 true）；
 *  - 会话不可解析 ⇒ `verified:'false'` + `code:'worker-start-unverified'`（幻影：只写账本无活会话）；
 *  - 会话 live 且活动时间可判定：`activityAt > previousActivityAt`（或 ≥ startedAt-1s）⇒ true；否则 false
 *    + `code:'worker-activity-stale'`（projcache 停住 = 有会话但无活动 = 幻影同族）。
 * @param {{started?:object, live?:boolean|undefined, activityAt?:string, previousActivityAt?:string,
 *   startedAt?:string}} [input]
 * @returns {{verified:'true'|'false'|'unknown', live:boolean|null, activityMoved:boolean|null, code:string, at:string|null, previousAt:string|null}}
 */
export function verifyWorkerStartOf(input = {}) {
  const i = isObject(input) ? input : {}
  const started = isObject(i.started) ? i.started : {}
  const at = isNonEmptyString(i.activityAt) ? i.activityAt.trim() : ''
  const previousAt = isNonEmptyString(i.previousActivityAt) ? i.previousActivityAt.trim() : ''
  const startedAt = isNonEmptyString(i.startedAt) ? i.startedAt.trim() : ''
  const live = i.live === true ? true : (i.live === false ? false : null)
  if (started.ok === false) {
    return { verified: 'false', live, activityMoved: null, code: isNonEmptyString(started.code) ? started.code : 'worker-start-failed', at: at || null, previousAt: previousAt || null }
  }
  if (live === null) return { verified: 'unknown', live: null, activityMoved: null, code: 'live-probe-unavailable', at: at || null, previousAt: previousAt || null }
  if (live === false) return { verified: 'false', live: false, activityMoved: null, code: 'worker-start-unverified', at: at || null, previousAt: previousAt || null }
  let activityMoved = null
  const atMs = at === '' ? undefined : Date.parse(at)
  const prevMs = previousAt === '' ? undefined : Date.parse(previousAt)
  const startMs = startedAt === '' ? undefined : Date.parse(startedAt)
  if (Number.isFinite(atMs) && Number.isFinite(prevMs)) activityMoved = atMs > prevMs
  else if (Number.isFinite(atMs) && Number.isFinite(startMs)) activityMoved = atMs >= startMs - 1000
  if (activityMoved === false) return { verified: 'false', live: true, activityMoved: false, code: 'worker-activity-stale', at: at || null, previousAt: previousAt || null }
  return { verified: 'true', live: true, activityMoved, code: 'worker-start-verified', at: at || null, previousAt: previousAt || null }
}


/**
 * A③ 同票重复派发判据（纯函数）：`state` 票在途 + `workerSessionId` 非空 + 对应 worker 记录仍活
 * ⇒ 复用已有执行者，**不建新会话**（早期版本 R5 P1A 起**照常追加 attempts 行**，见 planReusedDispatchAttempt）。
 *
 * @param {{ticket?:object, record?:object}} input
 *        `ticket`=state 里的票快照（不是调用方手里的旧对象）；`record`=`workers.getWorker(ticketId)`
 * @returns {{reuse:boolean, reason:string, sessionId?:string, status?:string}}
 */
export function decideInFlightDispatch(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : undefined
  const record = isObject(i.record) ? i.record : undefined
  const status = isNonEmptyString(ticket?.status) ? fromTicketStatus(ticket.status) : ''
  const workerSessionId = isNonEmptyString(ticket?.workerSessionId) ? ticket.workerSessionId.trim() : ''
  if (!IN_FLIGHT_TICKET_STATUSES.includes(status)) return { reuse: false, reason: `ticket-${status || 'unknown'}` }
  if (workerSessionId === '') return { reuse: false, reason: 'no-worker-session' }
  if (record === undefined) return { reuse: false, reason: 'no-worker-record' }
  const recordStatus = isNonEmptyString(record.status) ? record.status.trim() : ''
  if (!IN_FLIGHT_WORKER_STATUSES.includes(recordStatus)) return { reuse: false, reason: `worker-${recordStatus || 'unknown'}` }
  return { reuse: true, reason: 'in-flight', sessionId: workerSessionId, status }
}

/**
 * 早期版本 B5：**执行者记录是否可被 `start()` 幂等复用（纯函数）**。
 *
 * 判据（单一来源 = 模块内 {@link IN_FLIGHT_WORKER_STATUSES}）：只有 `status ∈ {running,idle}` 的**在途**
 * 记录才可复用；其余一律不可复用，`start()` 跳过复用分支继续建新会话（⛔ 不删旧 registry 行：
 * `planSubagentChildId` 的 `isTaken` 仍须避撞已 dispose 的旧激活 id）。
 *
 * 根因（R3 真机，`早期证据目录`）：
 * `cancelTurn()`（interrupt 暂停）会保留 registry 行与 `agent` 引用并标 `status='paused'`（供
 * `resumeTurn` 同会话续跑，设计正确）；旧 `start()` 复用闸门只判「有记录 ∧ agent 可解析」⇒ resume
 * 的 `redispatch-worker` 命中 paused 记录，返回**已 dispose** 的旧 sessionId ⇒ `worker/start-verify`
 * `live:false`、同一陈旧 sessionId 重试 5 次耗尽、票卡 queued（capture：3 条 start-verify 全旧 id、
 * 期间无新 alias-registered/started）。
 *
 * `starting` 也不可复用：此时尚未拿到 live agent，复用之等于把未验证会话当在途（同票并发由
 * `startWorker` 单飞闸兜底）；`settled/settle-error/error/missing/card-failed/interrupted/...` 同理。
 *
 * @param {object} record 进程内 worker 记录（`getWorker(...)` 产物）
 * @returns {boolean} `true` = 可复用；非法/未知记录 ⇒ `false`（永不抛）
 */
export function isReusableWorkerRecord(record) {
  if (!isObject(record)) return false
  const status = isNonEmptyString(record.status) ? record.status.trim() : ''
  return IN_FLIGHT_WORKER_STATUSES.includes(status)
}

/**
 * A③ superseded settle 判据（纯函数）：票当前 `workerSessionId` 与本条 settle 记录不一致 ⇒ 这是
 * 旧/重复 worker 的迟到 settle，必须抑制（不 onReport、不判 failed）。
 *
 * @param {object} liveTicket state 里的票快照
 * @param {object} record settle 的 worker 记录
 * @returns {boolean}
 */
export function isSupersededSettlement(liveTicket, record) {
  const liveSessionId = isNonEmptyString(liveTicket?.workerSessionId) ? liveTicket.workerSessionId.trim() : ''
  const recordSessionId = isNonEmptyString(record?.sessionId) ? record.sessionId.trim() : ''
  if (liveSessionId === '' || recordSessionId === '') return false
  return liveSessionId !== recordSessionId
}

/**
 * A③ 单飞（single-flight）：同 key 的并发调用只执行一次，后来者 await 同一个 promise。
 * 幂等 Map 在 promise 落定（成功/失败）后自动清理 ⇒ 下一次调用重新执行。
 *
 * @returns {{run:(key:string, fn:()=>Promise<any>|any)=>Promise<any>, has:(key:string)=>boolean, size:()=>number}}
 */
export function createSingleFlight() {
  const inFlight = new Map()
  const run = (key, fn) => {
    const id = typeof key === 'string' ? key : ''
    if (id === '' || typeof fn !== 'function') return Promise.resolve(undefined)
    const existing = inFlight.get(id)
    if (existing !== undefined) return existing
    let promise
    try {
      promise = Promise.resolve(fn())
    } catch (error) {
      promise = Promise.reject(error)
    }
    const tracked = promise.finally(() => {
      if (inFlight.get(id) === tracked) inFlight.delete(id)
    })
    inFlight.set(id, tracked)
    return tracked
  }
  return {
    run,
    has: (key) => inFlight.has(typeof key === 'string' ? key : ''),
    size: () => inFlight.size,
  }
}

/** 记录对外形状（去掉 agent 等不可序列化引用）。 */
function publicRecord(record) {
  // 早期版本 / F9-D R1：五态派生值 = 展示/聚合消费点的**单一来源**（board 等只读这两个字段，⛔ 不各自推导）。
  const lifecycle = workerLifecycleStateOf(record)
  return {
    ticketId: record.ticketId,
    sessionId: record.sessionId,
    workspaceDir: record.workspaceDir,
    workspaceKind: record.workspaceKind,
    agentPreset: record.agentPreset,
    status: record.status,
    lifecycleState: lifecycle.state,
    lifecycleReason: lifecycle.reason,
    attempt: record.attempt,
    startedAt: record.startedAt,
    lastEventAt: record.lastEventAt ?? null,
    lastEventType: record.lastEventType ?? null,
    lastError: record.lastError ?? null,
    cardChars: record.cardChars ?? null,
  }
}

/** 取（或懒建）本 ctx 的 decoration 实例；options.decoration 可注入 Lead 已建的实例。 */
function acquireDecoration(ctx, options) {
  if (isObject(options?.decoration)) return options.decoration
  const cached = decorations.get(ctx)
  if (cached) return cached
  const overrides = decorationOptions.get(ctx) ?? {}
  let created
  try {
    created = installDecoration(ctx, {
      rescanOnInstall: false, // workers 自行管理它创建的会话，避免与主会话装饰抢跑
      workerPreset: options?.agentPreset || overrides.workerPreset || DEFAULT_WORKER_PRESET,
      workerPermissionPreset: 'workspace-write', // 执行者用 workspace-write（项目计划 §4.7）
      workerExtraAllow: ['superagent_report', 'superagent_ask'],
      ...overrides,
    })
  } catch (error) {
    return undefined
  }
  decorations.set(ctx, created)
  return created
}

/** 配置本 ctx 的 decoration 懒加载选项（Lead 集成时可用；也可直接在 start 的 opts 里传 decoration）。 */
export function configureWorkers(ctx, options = {}) {
  if (!isObject(ctx)) return false
  if (!isObject(options)) return false
  decorationOptions.set(ctx, { ...(decorationOptions.get(ctx) ?? {}), ...options })
  decorations.delete(ctx) // 下次重新安装
  return true
}

// ---------------------------------------------------------------------------
// 任务卡 / 消息
// ---------------------------------------------------------------------------

/** 一条用户角色消息（形状同 `@deepseek-ai/dsh-llm` 的 createUserMessage 产物；Host 平面不能 import 它）。
 *  0.2.2 的 `agent.followup/steer/inject` 只把消息塞进 inbox（结构化克隆，无运行时 schema 校验），
 *  source.kind='agent-message' 是宿主内置的"会话间转达"来源（asar: dsh-action-cards/lib/typert.host.js
 * 的 MessageSourceMap / AgentMessageSource）。 */
function makeMessage(text, { ticketId, senderSessionId, kind = 'task' }) {
  messageSeq += 1
  const id = `superagent:${ticketId}:${kind}:${messageSeq}:${randomUUID().slice(0, 8)}`
  return Object.freeze({
    id,
    role: 'user',
    content: Object.freeze([Object.freeze({ type: 'text', text: ensureInjectionMark(text, 'code') })]),
    source: Object.freeze({
      kind: 'agent-message',
      form: 'relay',
      ...(isNonEmptyString(senderSessionId) ? { senderSessionId } : {}),
    }),
  })
}

/**
 * 早期版本 B3 [D8-B：重派卡证据不丢]：重试卡「上一轮摘要」取值。
 *
 * 主 `ticket.result.summary` 非空 ⇒ **逐字沿用原行为**（既有语义不变；回归锁 m2-workers/m44）；
 * 为空（retry/interrupt 写路径已把旧 result.summary 迁入 attempts[]，见 host/tickets.js D8-A）⇒
 * 从 attempts **由末尾向前**找最近一条非空 `resultSummary`（迁移字段）作为上一轮摘要；
 * 都没有 ⇒ ''（卡里沿用原 `error`/「（无摘要）」兜底，不猜）。
 */
function priorResultSummaryOf(ticket) {
  const direct = typeof ticket?.result?.summary === 'string' ? ticket.result.summary : ''
  if (direct !== '') return direct
  const rows = Array.isArray(ticket?.attempts) ? ticket.attempts : []
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index]
    const summary = isObject(row) && typeof row.resultSummary === 'string' ? row.resultSummary : ''
    if (summary !== '') return summary
  }
  return ''
}

// ---------------------------------------------------------------------------
// 早期版本 B4：resume/redispatch 任务卡注入前次 attempt 证据文件清单
// ---------------------------------------------------------------------------

/** D9：清单展示上限（条）/ 单条路径字符上限 / 清单行字符上限（N 计数不受展示上限影响）。 */
export const PRIOR_EVIDENCE_SHOW_MAX = 10
export const PRIOR_EVIDENCE_PATH_MAX = 200
export const PRIOR_EVIDENCE_LINE_MAX = 1200

/**
 * 早期版本 B4 [D9]：前次 attempt 证据路径归一（纯函数；无 IO、不读盘、不算 sha）。
 *
 * 与 `index.js#evidencePathsOfTicket`（早期版本 F/R7 同一口径）**同语义**。为什么本模块再实现一遍：
 * index.js 已 `import * as workers`，反向 import index.js 会成环 ⇒ 单一来源放本模块并导出，index.js 复用。
 *  - 来源顺序：`ticket.result.evidence`（前次 attempt 报告证据，优先）→ `ticket.evidence`（契约合并历史证据；
 *    `index.enrichEvidence` 会把报告证据并入，两源同路径极常见 ⇒ 必须去重，否则卡内同一指针出现两行）；
 *  - shape 兼容：string 与 `{path,sha256,bytes}`（生产 state 实测 109/109 张有证据票为对象形态；string 仅旧 fixture）；
 *  - 按 path trim 去重保序；脏条目（null/数字/空 path/非数组）忽略、不抛；无证据 ⇒ []。
 *
 * @param {object} ticket
 * @returns {string[]}
 */
export function priorAttemptEvidencePaths(ticket) {
  const out = []
  const push = (row) => {
    const path = typeof row === 'string'
      ? row.trim()
      : (isObject(row) && typeof row.path === 'string' ? row.path.trim() : '')
    if (path !== '' && !out.includes(path)) out.push(path)
  }
  const collect = (value) => { if (Array.isArray(value)) for (const row of value) push(row) }
  try {
    collect(ticket?.result?.evidence)
    collect(ticket?.evidence)
  } catch {
    /* 脏输入 ⇒ 返回已收集部分（不抛） */
  }
  return out
}

/**
 * 早期版本 B4 [D9]：卡片「前次 attempt 证据文件」清单行（纯函数；不读盘/不算 sha）。
 *
 * 触发：`attempts` 非空（=retry / resume→redispatch 的新 attempt；首轮不注入）**且**两源归一后路径非空；
 * 否则返回 ''（调用方不追加、不出现空标题/悬空引用）。文本形如：
 * `- 前次 attempt 证据文件（N 个；先读这些文件、勿重复造已存在产物）：path1；path2；…`
 *  - N = **去重后总数**（⛔ 不是展示条数）；展示最多 10 条，超出追加 `；…（+K）`；
 *  - 单条 path 裁剪 ≤200 字符、整行 ≤1200 字符（防把任务卡推过 `TASK_CARD_MAX_CHARS` 截掉尾部节）。
 *
 * @param {object} ticket
 * @returns {string} '' = 不注入
 */
export function buildPriorAttemptEvidenceSection(ticket) {
  if (!Array.isArray(ticket?.attempts) || ticket.attempts.length === 0) return ''
  const paths = priorAttemptEvidencePaths(ticket)
  if (paths.length === 0) return ''
  const head = `- 前次 attempt 证据文件（${paths.length} 个；先读这些文件、勿重复造已存在产物）：`
  const shown = []
  let used = head.length
  for (const row of paths) {
    if (shown.length >= PRIOR_EVIDENCE_SHOW_MAX) break
    const path = row.length > PRIOR_EVIDENCE_PATH_MAX ? `${row.slice(0, PRIOR_EVIDENCE_PATH_MAX)}…` : row
    const piece = `${shown.length === 0 ? '' : '；'}${path}`
    // 预留省略标注（`；…（+K）`）与安全余量，保证整行不超上限
    if (used + piece.length + 16 > PRIOR_EVIDENCE_LINE_MAX) break
    shown.push(path)
    used += piece.length
  }
  const omitted = paths.length - shown.length
  let line = `${head}${shown.join('；')}`
  if (omitted > 0) line += `；…（+${omitted}）`
  if (line.length > PRIOR_EVIDENCE_LINE_MAX) line = `${line.slice(0, PRIOR_EVIDENCE_LINE_MAX - 12)}…（截断）`
  return line
}

/**
 * 任务卡正文截断（**「动工前必读」段＝保护区，永不截断**）。
 *
 * 早期环 T attempt2：旧实现把整卡在
 * `TASK_CARD_MAX_CHARS` 处一刀切，而「动工前必读」段位于用户原文之后 ⇒ 长原话（合法 ≤8000）时
 * refs 清单被裁甚至整段丢失（与按用户要求冲突）。
 * 现口径：`maxChars` 只约束**保护区之外的正文**；截断顺序 = 先截保护区之后的尾部，仍超才截保护区
 * 之前的头部（原话段），保护区始终完整；极端情况下卡总长可 = maxChars + 保护区长度。
 *
 * @param {string} card 完整卡文本
 * @param {string} protectedBlock 保护区文本（'动工前必读'段；''=无保护区 ⇒ 旧行为）
 * @param {number} [maxChars] 正文上限（缺省 TASK_CARD_MAX_CHARS）
 * @returns {string}
 */
export function truncateTaskCardPreservingProtected(card, protectedBlock, maxChars = TASK_CARD_MAX_CHARS) {
  const text = typeof card === 'string' ? card : ''
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : TASK_CARD_MAX_CHARS
  const block = typeof protectedBlock === 'string' ? protectedBlock : ''
  const marker = TASK_CARD_TRUNCATION_MARK
  if (text.length <= limit) return text
  const start = block === '' ? -1 : text.indexOf(block)
  if (start < 0) return `${text.slice(0, Math.max(0, limit - marker.length))}${marker}`
  const head = text.slice(0, start)
  const tail = text.slice(start + block.length)
  // 保护区之外正文未超限（只是保护区本身把总长推过上限）⇒ 不截任何内容。
  if (head.length + tail.length <= limit) return text
  // ① 头部放得下：先截保护区之后的尾部，保护区完整保留在原位。
  if (head.length + marker.length <= limit) {
    const room = Math.max(0, limit - head.length - marker.length)
    return `${head}${block}${tail.slice(0, room)}${marker}`
  }
  // ② 头部（原话段等）自身已超正文预算：截头部，保护区完整保留在标记之后。
  return `${head.slice(0, Math.max(0, limit - marker.length))}${marker}${block}`
}

// ---------------------------------------------------------------------------
// C3（scope 三件套 A+B）：环票意图切片（A）
//
// 总管在环票 `ticket.task` 开头写固定标记块（`【意图切片】`，兼容 `【意图切片（总管写）】`；
// 条目 3–5 行：目标/为什么/边界/用户原话摘录），本层把它渲染成执行者卡「## 意图切片」独立段，
// 并把该块从「## 任务说明」去重。**载体复用环票 task**（⛔ 不新增字段体系；设计见
// `_tmp/scope3/c3-design.md` D1/D2）。无标记/空块/非字符串 task ⇒ 旧卡逐字兼容（不注入空标题）。
// B（contextRefs → A 档段落）沿用既有「动工前必读」机制，本文件零改其口径。
// ---------------------------------------------------------------------------

/** 意图切片段头（执行者卡固定文案；测试/文档共用单一来源）。 */
export const INTENT_SLICE_SECTION_HEAD = '## 意图切片（总管写；目标/为什么/边界/用户原话）'

/** 意图切片标记行：`【意图切片】` / `【意图切片（总管写）】`（全角括号后缀 ≤24 字符）。 */
export const INTENT_SLICE_MARKER_RE = /^【意图切片(?:（[^）]{0,24}）)?】$/

/**
 * 从 `ticket.task` 提取意图切片块（纯函数、永不抛、无 IO）。
 *
 * 规则：
 *  - 找第一行 trim 后匹配 `INTENT_SLICE_MARKER_RE` 的标记行；
 *  - 块内容 = 标记行之后连续非空行，遇**空行** / 下一个 `【…】` 块标题行 / `#` 标题行 / EOF 结束；
 *  - 只有标记行没有内容（空块）⇒ 视为无切片（旧卡逐字兼容）；
 *  - `remainder` = 从 task 删除该块后的正文（去首尾空行；块可在任意位置，只认第一块）。
 *
 * @param {unknown} task 环票 `ticket.task`
 * @returns {{found:boolean, lines:string[], remainder:string}}
 */
export function extractIntentSliceOf(task) {
  const text = typeof task === 'string' ? task : ''
  const plain = { found: false, lines: [], remainder: text }
  if (text === '') return plain
  const rows = text.split('\n')
  const start = rows.findIndex((row) => INTENT_SLICE_MARKER_RE.test(row.trim()))
  if (start < 0) return plain
  const block = [rows[start].trim()]
  let end = start + 1
  for (; end < rows.length; end += 1) {
    const trimmed = rows[end].trim()
    if (trimmed === '') break
    if (/^【[^】]+】$/.test(trimmed)) break
    if (/^#{1,6}\s/.test(trimmed)) break
    block.push(rows[end].replace(/\s+$/, ''))
  }
  // 终止空行归入块（去重后不残留多余空行；多空行只吞 1 行，其余原样保留）。
  if (end < rows.length && rows[end].trim() === '') end += 1
  if (block.length <= 1) return plain
  const remainder = [...rows.slice(0, start), ...rows.slice(end)].join('\n').replace(/^\n+/, '').replace(/\n+$/, '')
  return { found: true, lines: block.slice(1), remainder }
}

/**
 * 意图切片段文本（''=不注入；纯函数）。
 * @param {ReturnType<typeof extractIntentSliceOf>} extracted
 * @returns {string}
 */
function buildIntentSliceSectionOf(extracted) {
  if (extracted === null || typeof extracted !== 'object' || extracted.found !== true) return ''
  const rows = Array.isArray(extracted.lines)
    ? extracted.lines.filter((row) => typeof row === 'string' && row.trim() !== '')
    : []
  if (rows.length === 0) return ''
  return `${INTENT_SLICE_SECTION_HEAD}\n${rows.join('\n')}`
}

/** 拼任务卡：原话/任务/交付要求/工作目录/汇报格式/禁止事项（+ 重试时的上一轮摘要）。 */
export function buildTaskCard(ticket, record, options = {}) {
  const delivery = isNonEmptyString(ticket?.delivery)
    ? ticket.delivery
    : (isNonEmptyString(options?.deliveryRequirements) ? options.deliveryRequirements : DEFAULT_DELIVERY)
  const lines = []
  lines.push(`[代码自动注入] 【fw supreagent 工单】${ticket?.id ?? record.ticketId} · ${ticket?.title ?? '未命名工单'}`)
  if (isNonEmptyString(ticket?.chainId)) lines.push(`任务链：${ticket.chainId}（只做本工单，不要管链的其它步骤）`)
  lines.push('')
  // 注入来源标记：本节内容＝用户原文 ⇒ `用户原文标记`（⛔ 不改写）。
  lines.push(`## 用户原话（${INJECTION_SOURCE_MARKS.user} 逐字原文，⛔ 不得改写）`)
  lines.push(isNonEmptyString(ticket?.verbatim) ? ticket.verbatim : '（无原话，以下面的任务说明为准）')
  lines.push('')
  // 早期环 T：**动工前必读上下文**（`contextRefs` 解析后绝对路径 +
  // 字节/行数摘要；全数列出、⛔ 不截断；四步读法 + 完成报告 contextRead 声明要求）。无 refs ⇒ 不注入该段。
  const preWorkEntries = contextRefEntriesOf(ticket)
  // 早期版本 D2-R2（P3 ④ 用时注入）：小文件全文注入由 context-refs 在校验时预读（entry.content/inline）后
  // 于本段直接注入；大文件指针+强制读。entries 无 inline 字段（旧账本）⇒ 旧行为逐字不变。
  const preWorkSection = buildPreWorkContextSection(preWorkEntries)
  // C3（意图切片 A）：独立段插在「用户原话」之后、「动工前必读」之前；无切片/空块 ⇒ 不注入（旧卡逐字兼容）。
  const intentSlice = extractIntentSliceOf(ticket?.task)
  const intentSliceSection = buildIntentSliceSectionOf(intentSlice)
  if (intentSliceSection !== '') { lines.push(intentSliceSection); lines.push('') }
  if (preWorkSection !== '') { lines.push(preWorkSection); lines.push('') }
  lines.push('## 任务说明')
  // C3：切片已渲染为独立段 ⇒ 任务说明用去重后的正文；remainder 为空（task 只有切片）⇒ 回退原 task，不丢信息/不造新文案。
  lines.push(intentSlice.found && isNonEmptyString(intentSlice.remainder)
    ? intentSlice.remainder
    : (isNonEmptyString(ticket?.task) ? ticket.task : '（未提供任务说明；按原话理解并先说明你的计划）'))
  lines.push('')
  // D95-3：**票面备注与裁决（派单快照）**
  // 段（「任务说明」后 /「交付要求」前；无备注 ⇒ 不追加、不出现空标题）。实现单一来源＝
  // `ticket-note-inject.buildTicketNotesCardSection`；本层插入使其计入 `TASK_CARD_MAX_CHARS` 预算，
  // 且 `options.taskCard` 直投旁路由 `appendTicketNotesSection` 兜底（段头幂等，⛔ 不双写）。
  const briefNotesSection = buildTaskNotesSectionOf(ticket)
  if (briefNotesSection !== '') { lines.push(briefNotesSection); lines.push('') }
  // 2026-12-07（authz 记录批 R4 / lead D4）：执行者卡授权等级 + 仍要问，插在「## 交付要求」前一行。
  // 幂等：放行票 `task` 已自带该行（`buildReleaseTicketInput`）⇒ 不重复插；无 `options.authzLine`
  // ⇒ 旧卡逐字不变；单行短文本（缺省 suggest（L2）≈79B / 最长 L4 ≈98B），⛔ 不破坏 4096B/6000 预算。
  const authzLine = isNonEmptyString(options?.authzLine) ? options.authzLine.trim() : ''
  const taskHasAuthzLine = typeof ticket?.task === 'string' && ticket.task.includes('授权等级：')
  if (authzLine !== '' && !taskHasAuthzLine) { lines.push(authzLine); lines.push('') }
  lines.push('## 交付要求')
  lines.push(delivery)
  const prior = Array.isArray(ticket?.attempts) && ticket.attempts.length > 0
    ? ticket.attempts[ticket.attempts.length - 1]
    : undefined
  // 早期版本 B3 [D8-B]：result.summary 为空时回退 attempts[] 最近迁移的 resultSummary（重试卡证据链不断）。
  const priorSummary = priorResultSummaryOf(ticket)
  if (prior) {
    lines.push('')
    lines.push('## 上一轮摘要（这是重试，不要重复已完成的工作）')
    lines.push(priorSummary || (typeof ticket?.error === 'string' && ticket.error ? `上一轮失败原因：${ticket.error}` : '（无摘要）'))
    // 早期版本 / 0.6.35 Ring1 B5：
    // 重派任务卡加「仅增量/仅验证」硬约束（先读上次 attempt 结果与 evidence，不重做已存在产物）。
    const priorTests = Array.isArray(ticket?.result?.tests) ? ticket.result.tests.filter(isObject) : []
    // 早期版本 B4：**修既有 dormant 证据清单块**——早期版本 B5 的 `priorEvidence` 只收
    // `typeof row === 'string'`，而生产契约 `ticket.evidence` 是 `{path,sha256,bytes}` 对象（state 实测 109/109），
    // 且本处只读 `ticket.evidence` ⇒ 真实账本上清单行从不出现。改为 shape 归一（string/object）+ 两源
    // （result.evidence 优先 ∪ ticket.evidence）+ 按 path 去重；无证据 ⇒ ''（不追加、不出现空标题）。
    // ⛔ 不保留旧 string-only「上次证据文件（N 条）」行（同一清单只允许一处；避免 R6 文本重复）。
    const priorEvidenceLine = buildPriorAttemptEvidenceSection(ticket)
    lines.push('')
    lines.push('## 重试硬约束（仅增量/仅验证）')
    // 早期版本 B4 [D9]：无清单时不指向不存在的「下方清单」（悬空引用条件化）。
    lines.push(priorEvidenceLine === ''
      ? '- **先读上次 attempt 的结果与 evidence**（上轮未记录 evidence 文件；也读 `.superagent/tmp/` 下上轮报告/日志），确认哪些产物已存在。'
      : '- **先读上次 attempt 的结果与 evidence**（见下方清单；也读 `.superagent/tmp/` 下上轮报告/日志），确认哪些产物已存在。')
    lines.push('- **不重做已存在产物**：已落盘的文件/测试/打包/证据默认视为已完成，只做【增量改动】或【验证复核】；发现确实需要重做时，在报告里写明理由与范围。')
    lines.push('- **幂等判据**（继承 dev61 A③）：同票不重复派发、不重复落盘；若发现产物已存在 ⇒ 只验证并如实报告（`已验证、未重做`），⛔ 不要为了"看起来在干活"再跑一遍全量。')
    if (priorTests.length > 0) {
      lines.push(`- 上次测试证据（${priorTests.length} 条）：${priorTests.slice(0, 8).map((row) => `${typeof row.cmd === 'string' ? row.cmd : '?'} → exit=${Number.isFinite(row.exit) ? row.exit : '?'}`).join('；')}${priorTests.length > 8 ? '；…' : ''}`)
    }
    if (priorEvidenceLine !== '') lines.push(priorEvidenceLine)
  }
  lines.push('')
  lines.push('## 工作目录')
  lines.push(`${record.workspaceDir}（只能在这个目录内改动；它已按项目仓库准备）`)
  lines.push('')
  // 早期版本 / 0.6.31 Ring2 ⑭⑯⑱：开工汇报 / 禁自起子代理 / 升级处置回执。
  lines.push('## 开工与协作（代码级要求）')
  lines.push('- **开工汇报**：开工后第一时间让插件/总管看到"已启动"（本会话创建+首次活动即算启动；若收到「升级 L1·未启动」，先确认自己的执行者会话确实在跑并回报。⛔ 不要在收到升级后沉默）。')
  lines.push('- **收到升级/审阅请求必须处置**：收到总管审阅请求或分层升级（L1/L2）→ 按提示处置并用 `superagent_escalation_ack` 回执（或让目标会话继续活动自动 cleared）；⛔ 只回执不处理 = 静默升层。')
  lines.push('- **⛔ 不得自行 spawn 子代理/执行者**：本工单的活自己干；需要并行研究/拆活 ⇒ 在报告 nextSteps 写明交总管/秘书走插件工单，⛔ 不自行创建 subagent（watchdog 会扫 `subagentCatalog` 并告警）。')
  // 文件锁机制 W4（[按要求]）：动工前先 acquire。只增第 4 条，⛔ 改既有三条；
  // `superagent_report` 层有两道判据（软：改了未声明文件 ⇒ 只增 `writeLockWarnings[]` 不阻断；
  // 硬＝闸 2：报告 `files[]` 含**别人正持锁**的文件 ⇒ 拒绝 done，门禁码 `gate/write-lock`），卡面须先说清。
  // S07 / R3c G5（lead 硬要求）：自动 acquire 已由 `write-lock-guard.js` 落在 `write`/`edit` 工具上，
  // owner 恒 = `worker-<票号>` ⇒ 卡面**⛔ 再教人用 `--owner <会话名>` 手跑 CLI**（那会造出第二个命名空间、
  // 同一票两行锁）。手工 CLI 只留给「用 shell 改文件」的情形，且 owner 必须与守卫同口径。
  lines.push('- **写锁已自动**：`write`/`edit` 改产品文件时守卫自动 acquire（owner = `worker-<本票号>`，TTL 10min，动手续期），冲突会直接拒绝并给出 holder/到期/自救；终态（done/failed/blocked）报告成功即自动 release。⛔ 不要再用 `--owner <你的会话名>` 手工加锁（那是另一个命名空间，同票会占两行锁）。仅当用 `bash`/`pwsh` 等**不经守卫**的方式改产品文件时，才手工 `node tools/write-lock.mjs acquire --owner worker-<票号> --ticket <票号> --files a.js,b.js`（owner 必须 = `worker-<票号>`），完成/失败都 `release --owner worker-<票号> --all`；冲突（exit 2）⇒ ⛔ 不硬抢，报总管。报告 `files[]` 含别人正持锁的文件 ⇒ 拒绝 done（门禁码 `gate/write-lock`）；改了未声明文件 ⇒ 只返回 `writeLockWarnings[]` 警告。')
  lines.push('')
  lines.push('## 汇报方式')
  lines.push('完成后**优先**在最终消息里按下面字段输出结构化报告（子会话会自动把最终输出回报给父会话）；')
  lines.push('若 `superagent_report` 工具可用，也可以调用它（state=done|failed|blocked，summary≤600 字）。')
  lines.push('报告字段：改了哪些文件、测试命令与结果、风险点、未完成项。子会话里没有这个工具时不要报错，直接输出文本报告即可。')
  lines.push('')
  lines.push('## 禁止事项')
  lines.push('- 不自动合并 PR、不替用户做审查决定（只报告建议）')
  lines.push('- 不修改工作目录以外的文件；不安装依赖、不改全局配置')
  // 早期版本 / F9-D R1 旧口径（执行者面不注册该工具 ⇒ 只写 nextSteps 交总管/lead）**已被 早期版本 R2 B1 覆盖**：
  // 执行者面**已条件注册** `superagent_longrun_host`（同一 name/handler/定义，定义单一来源 host/longrun.js；
  // `core.longrunHost` 可用才装）⇒ 长命令改为「先登记托管」：登记落 `state.longRuns` + 向 lead/root 注入一行
  // （命令+落盘指针+验收），由 lead 会话名下 job 执行；登记**不启动进程**。仍 ⛔ 执行者自起后台 job 干等
  // （回合结束被宿主 teardown）；工具不可用/登记被拒 ⇒ 退回写进报告 nextSteps 交总管/lead 托管（旧兜底保留）。
  // 早期版本 R2：
  // 执行者面后台禁令已落到 guard（HOST-09 workaround）⇒ 卡文案同步一句「run_in_background 会被 guard 拒绝，
  // 长任务必须 superagent_longrun_host 托管」。与 `decorate.js#DEFAULT_WORKER_PROMPT` 两处口径一致
  // （m114 同时断言两处；提示词在 ≤7100B 内等长改写，⛔ 不扩预算）。
  lines.push('- 不做前台阻塞等待：⛔ 不要为了等长命令在自己回合内起后台 job 干等（回合结束/宿主清理会 teardown 你名下 job，看起来像失联）；**长命令必须 `superagent_longrun_host` 托管**（执行者面已条件注册该工具：登记 = 落 `state.longRuns` + 向秘书/root 注入一行（命令 + 落盘指针 + 验收），由秘书会话名下 job 执行；⛔ 登记不自动启动进程、⛔ 不得把「已登记」当「已执行」。工具不可用/登记被拒 ⇒ 把命令 + 落盘指针 + 验收写进报告 `nextSteps`，交总管/秘书托管执行）；短命令/只读核查照常前台跑，不要 sleep 轮询；执行者面 `run_in_background` 会被 guard 拒绝，长任务必须 `superagent_longrun_host` 托管')
  lines.push('- 不向用户直接提问：需要决策时报告 state=blocked 并写清问题与可选方案')
  const card = lines.join('\n')
  // 链推进时给下一环任务卡追加"上一环交接"（I5 之外的另一处
  // 链驱动注入：上一环结果摘要 / 审阅结论 / 窗口卡指针）。suffix 优先保留，正文超长先截正文。
  const suffix = typeof options?.taskCardSuffix === 'string' && options.taskCardSuffix.trim() !== ''
    ? options.taskCardSuffix
    : ''
  if (suffix === '') {
    return truncateTaskCardPreservingProtected(card, preWorkSection)
  }
  const room = Math.max(2000, TASK_CARD_MAX_CHARS - suffix.length - 48)
  const body = truncateTaskCardPreservingProtected(card, preWorkSection, room)
  return `${body}\n${suffix}`
}

// ---------------------------------------------------------------------------
// D95-3
// 派单卡「票面备注与裁决（派单快照）」段接线。
//
// 现状缺口（R1 审阅 `早期证据目录` §2.1）：`buildTaskCard` 完全不读
// `ticket.notes`/`pendingDecision`；手写备注只有 N1「运行中注入」一条通道，首派/换轮/重试的卡
// 不带 ⇒ 执行者（工具面无 `superagent_ticket_show`）看不到 lead 裁决。接线两层（**同一纯函数**，
// 段头幂等 ⇒ 最终卡只出现一次，⛔ 不双写）：
//  ① `buildTaskCard` 内：插在「## 任务说明」之后、「## 交付要求」之前（自然位置；计入 6000 预算）；
//  ② `start`/`startSubagent` **选卡之后**两处：`appendTicketNotesSection` 兜底自定义
//     `options.taskCard` 直投路径（I2 打回卡等，`buildTaskCard` 被绕过）。
// 段内容/上限/去重/时间戳全部复用 `ticket-note-inject.buildTicketNotesCardSection`（单一来源）；
// fail-soft：脏数据/抛错取属性 ⇒ 保持原卡，⛔ 不阻断派单。
// ---------------------------------------------------------------------------

/**
 * 票面备注段（fail-soft 取票面 `notes`/`pendingDecision`；脏数据/异常 getter ⇒ ''）。
 * @param {object} ticket
 * @returns {string} 段文本；'' = 不注入
 */
function buildTaskNotesSectionOf(ticket) {
  try {
    return buildTicketNotesCardSection(ticket?.notes, ticket?.pendingDecision)
  } catch {
    return ''
  }
}

/**
 * 任务卡「交付要求」标题锚（D95-3 标准卡插入点；标准卡固定存在）。
 *
 *  / X1-6：自定义卡（I2 打回卡等）不一定有「## 交付要求」⇒ 旧实现追尾，
 * 备注段落在卡尾（动工前不易见）。现按**优先级**取第一个存在的标题插其前（与标准卡「任务说明后/
 * 交付要求前」同口径）；全部缺失（自由文本卡）才追尾兜底。
 */
const TASK_CARD_DELIVERY_HEADING = '\n## 交付要求'
const TASK_CARD_NOTES_ANCHORS = Object.freeze([
  TASK_CARD_DELIVERY_HEADING,
  '\n## 产出格式',
  '\n## 汇报方式',
  '\n## 工作目录',
])

/**
 * 派单卡追加「票面备注与裁决（派单快照）」段（纯函数，永不抛）。
 *
 * @param {string} card 已选定的任务卡文本（`buildTaskCard` 产物或自定义 `taskCard`）
 * @param {object} ticket 工单（只读 `notes`/`pendingDecision`；脏数据 fail-soft）
 * @returns {string} 注入后的卡文本；无备注/无待裁/失败 ⇒ 原卡
 */
export function appendTicketNotesSection(card, ticket) {
  try {
    const text = typeof card === 'string' ? card : ''
    if (text === '') return text
    const section = buildTaskNotesSectionOf(ticket)
    if (section === '') return text
    if (text.includes(BRIEF_NOTES_SECTION_HEAD)) return text
    let at = -1
    for (const anchor of TASK_CARD_NOTES_ANCHORS) {
      const index = text.lastIndexOf(anchor)
      if (index >= 0) { at = index; break }
    }
    if (at >= 0) {
      const head = text.slice(0, at).replace(/\n+$/, '')
      return `${head}\n\n${section}\n\n${text.slice(at + 1)}`
    }
    // 完全无已知标题（自由文本卡）⇒ 追尾兜底（仍确保动工前可见）。
    return `${text.replace(/\n+$/, '')}\n\n${section}`
  } catch {
    return typeof card === 'string' ? card : ''
  }
}

/**
 * 派单卡统一收口（选卡 → 票面备注段 → 6000 正文预算）。
 *
 *  / X1-6：`options.taskCard` 直投（I2 打回卡等）旧实现**绕过**
 * `TASK_CARD_MAX_CHARS`（6000）截断，与 `buildTaskCard` 口径不一致 ⇒ 自定义卡也走同一
 * `truncateTaskCardPreservingProtected`（备注段先注入再截，段落不会被裁掉）。
 * 标准卡仍由 `buildTaskCard` 内部截断（保护区=「动工前必读」）——此处⛔ 不二次截断，避免保护区被裁。
 *
 * @param {object} ticket
 * @param {object} record
 * @param {object} [options] `{taskCard?, taskCardSuffix?}`
 * @returns {string}
 */
export function buildDispatchCard(ticket, record, options = {}) {
  const custom = typeof options?.taskCard === 'string' && options.taskCard !== '' ? options.taskCard : ''
  if (custom === '') return appendTicketNotesSection(buildTaskCard(ticket, record, options), ticket)
  // 自定义卡：备注段先注入，再按 6000 正文预算截断；备注段本身按保护区处理（⛔ 被裁掉 ⇒ 动工前必见）。
  const section = buildTaskNotesSectionOf(ticket)
  const withNotes = appendTicketNotesSection(custom, ticket)
  return truncateTaskCardPreservingProtected(withNotes, section === '' ? '' : section)
}

/**
 * 把消息交给执行者会话（三种投递语义对应 DSH 的 followup/steer/inject）。
 * @returns {{ok:true, mode:string, messageId:string}|{ok:false, code:string, message:string}}
 */
function sendToAgent(agent, text, { ticketId, senderSessionId, kind = 'task', preferredMode } = {}) {
  const message = makeMessage(text, { ticketId, senderSessionId, kind })
  const modes = []
  if (preferredMode) modes.push(preferredMode)
  // 空闲会话用 followup 唤醒；运行中用 steer 注入下一步；两者都失败再 inject（不唤醒，兜底只保证入历史）。
  if (typeof agent?.status === 'string' && agent.status === 'running') modes.push('steer', 'followup', 'inject')
  else modes.push('followup', 'steer', 'inject')
  const errors = []
  for (const mode of [...new Set(modes)]) {
    try {
      if (mode === 'steer' && typeof agent?.steer === 'function') { agent.steer(message); return { ok: true, mode, messageId: message.id } }
      if (mode === 'followup' && typeof agent?.followup === 'function') { agent.followup(message); return { ok: true, mode, messageId: message.id } }
      if (mode === 'inject' && typeof agent?.inject === 'function') { agent.inject(message); return { ok: true, mode, messageId: message.id } }
    } catch (error) {
      errors.push(`${mode}: ${errorText(error)}`)
    }
  }
  return fail('deliver-failed', errors.join('; ') || 'agent has no followup/steer/inject')
}

// ---------------------------------------------------------------------------
// 工作目录（git worktree 优先，失败降级普通目录）
// ---------------------------------------------------------------------------

/** 路径是否存在（不抛）。 */
async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** 目录是否非空（不抛）。 */
async function dirHasEntries(path) {
  try {
    return (await readdir(path)).length > 0
  } catch {
    return false
  }
}

/** 是否 git 仓库（有 .git 文件或目录；不抛）。 */
async function isGitRepo(root) {
  try {
    await stat(join(root, '.git'))
    return true
  } catch {
    return false
  }
}

/** 跑 git（不抛，返回 {ok, stdout, stderr}）。 */
function runGit(args, cwd) {
  return new Promise(resolve => {
    try {
      execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
        resolve({ ok: !error, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), error: error ? errorText(error) : undefined })
      })
    } catch (error) {
      resolve({ ok: false, stdout: '', stderr: '', error: errorText(error) })
    }
  })
}

/**
 * 准备工单工作目录：`<workspace>/worktrees/<ticketId>`。
 * git 仓库优先 `git worktree add`（带 `-b superagent/<id>`，失败退 `--detach`），再失败/非 git 就普通目录。
 * 已存在且非空视为"已准备"（原型 dsh.ts:434 同口径），不重复 add。
 *
 * @returns {{ok:true, dir:string, kind:'existing'|'git-worktree'|'git-worktree-detached'|'plain', gitError?:string}
 *   |{ok:false, code:string, message:string}}
 */
export async function prepareWorkspace(ticket, options = {}) {
  try {
    const ticketId = ticketIdOf(ticket)
    if (ticketId === undefined) return fail('bad-ticket', 'prepareWorkspace: ticket.id is required')
    const root = isNonEmptyString(options.workspaceRoot)
      ? options.workspaceRoot
      : (isNonEmptyString(ticket?.workspaceRoot) ? ticket.workspaceRoot : process.cwd())
    // M2 fallback: plugin-created subdirectories do not inherit the user's
    // WRITE_OWNER ACE, so DSH's per-session sandbox can fail to provision a fresh
    // `worktrees/<id>` (`SetNamedSecurityInfoW failed Win32 5: grantWrite`).
    // Until the ACL provisioning fix (M4), the executor Session reuses the
    // already-provisioned project workspace (`same`). Git worktree stays available
    // via `worktreeMode: 'git'` once the ACL issue is solved.
    if (options.worktreeMode === 'same') return { ok: true, dir: root, kind: 'same' }
    const worktreesRoot = join(root, 'worktrees')
    const dir = join(worktreesRoot, safeName(ticketId))
    try {
      await mkdir(worktreesRoot, { recursive: true })
    } catch (error) {
      return fail('workspace-failed', `cannot create ${worktreesRoot}: ${errorText(error)}`)
    }
    if (await dirHasEntries(dir)) return { ok: true, dir, kind: 'existing' }
    if (!(await exists(dir))) {
      // 目录不存在才尝试 git worktree；存在但为空则直接沿用（普通目录语义）
      if (await isGitRepo(root)) {
        const branch = `superagent/${safeName(ticketId)}`
        const branchRun = await runGit(['worktree', 'add', '-b', branch, dir], root)
        if (branchRun.ok) return { ok: true, dir, kind: 'git-worktree' }
        const detached = await runGit(['worktree', 'add', '--detach', dir], root)
        if (detached.ok) return { ok: true, dir, kind: 'git-worktree-detached', gitError: branchRun.error }
        const gitError = `${branchRun.stderr || branchRun.error}; ${detached.stderr || detached.error}`
        try {
          await mkdir(dir, { recursive: true })
          return { ok: true, dir, kind: 'plain', gitError: trim(gitError, 500) }
        } catch (error) {
          return fail('workspace-failed', `git worktree failed (${trim(gitError, 300)}) and mkdir failed: ${errorText(error)}`)
        }
      }
    }
    try {
      await mkdir(dir, { recursive: true })
      return { ok: true, dir, kind: 'plain' }
    } catch (error) {
      return fail('workspace-failed', `cannot create ${dir}: ${errorText(error)}`)
    }
  } catch (error) {
    return fail('workspace-failed', errorText(error))
  }
}

// ---------------------------------------------------------------------------
// 会话解析
// ---------------------------------------------------------------------------

/** 尝试解析已存在的会话；不存在/不支持返回 undefined（不抛）。 */
async function resolveSessionAgent(ctx, sessionId) {
  const controller = serviceOf(ctx, 'sessionController')
  if (!controller || typeof controller.resolveAgent !== 'function') return undefined
  try {
    const found = await controller.resolveAgent(sessionId)
    return isObject(found) && !found.error && isObject(found.agent) ? found.agent : undefined
  } catch {
    return undefined
  }
}

/** 修掉一个 stale 记录（会话已不在）：只清登记，不 cancel。 */
function forgetRecord(record) {
  if (record && registry.get(record.sessionId) === record) registry.delete(record.sessionId)
}

/**
 * 早期版本 B5：**作废一条执行者记录（复用失败自愈；内部 API）**。
 *
 * 触发（index.js `startWorkerInner` 真启动校验失败分支）：`started.reused===true` 且本次校验
 * `live===false` ⇒ 被复用的记录其实已死（复用时 `resolveAgent` 仍可解析存储中的会话，但 live 探测
 * 解析不到 agent）。只把该记录 `status` 改为 `'disposed'`（移出 `start()` 复用候选，见
 * {@link isReusableWorkerRecord}），**⛔ 不 delete registry 行**：`planSubagentChildId` 依赖
 * `registry.has(candidate)` 避撞已 dispose 的旧激活 id（早期版本 A4 幻影修复），删了会重新撞 id。
 *
 * 幂等/永不抛；不改 state、不 cancel 会话、不改 ticket 账本。已非在途的记录 ⇒ `changed:false`（不重复写）。
 *
 * @param {string|object} reference sessionId / ticketId / 记录（`getWorker` 同口径）
 * @param {{reason?:string}} [options]
 * @returns {{ok:boolean, changed:boolean, sessionId:string, ticketId:string, status:string, code?:string}}
 */
export function invalidateWorkerRecord(reference, options = {}) {
  const opts = isObject(options) ? options : {}
  try {
    const record = getWorker(reference)
    if (!isObject(record)) {
      return { ok: false, changed: false, sessionId: '', ticketId: '', status: '', code: 'no-record' }
    }
    const ticketId = isNonEmptyString(record.ticketId) ? record.ticketId : ''
    const sessionId = isNonEmptyString(record.sessionId) ? record.sessionId : ''
    const status = isNonEmptyString(record.status) ? record.status.trim() : ''
    if (isReusableWorkerRecord(record) !== true) {
      return { ok: true, changed: false, sessionId, ticketId, status }
    }
    record.status = 'disposed'
    const reason = isNonEmptyString(opts.reason) ? opts.reason.trim() : 'dispatch-reuse-unverified'
    record.lastError = `invalidated: ${reason}`
    return { ok: true, changed: true, sessionId, ticketId, status: 'disposed' }
  } catch {
    return { ok: false, changed: false, sessionId: '', ticketId: '', status: '', code: 'internal' }
  }
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 早期版本 R3 T3
// 子代理 reasoning_effort 分档：**任务类型 → 档位**单一来源映射 + 派发前双闸。
//
// 可传性（只读核实，宿主 DSH 0.2.2-rc.5 ASAR 源码 + 现盘 plugin）：
//  - plugin 派发 seam = `ctx.subagents.startActivation(spec)`（本文件 startSubagent）；宿主
//    `SubagentStartRequest.agentOptions?: AgentOptions`（dsh-subagent/src/types.ts:170-177）
// 在 in-process 子级上合并进 Child AgentOptions（dsh-subagent/src/child-agent.ts:98-119），
// 再由 dsh-agent 写入请求头并作用于每个请求（dsh-agent/README.md:43）⇒ **可传**。
//  - 宿主 spawn provider 广告 `agentOptions: true`（dsh-subagent-spawn-in-process/src/index.ts:39-44）；
// 宿主对未广告该能力的 provider 会抛 `UNSUPPORTED_CAPABILITY`（dsh-subagent/src/index.ts:580-599）。
//  - 宿主 LLM 运行时会校验 effort 是否被该 model 广告，未广告 ⇒ 抛 `UNSUPPORTED_REASONING_EFFORT`
//    （dsh-llm/src/index.ts:927-955）⇒ 本模块派发前用 `llm.resolveCallConfig` 预检，失败即**不传**。
//  - `decorate.js` 不参与模型路由/强度（createWorkerSession 只传 agentPreset；无 agentOptions 参数）⇒
// 档位只能经 startActivation(agentOptions) 下发，装饰器不能替代。
//
// 失败语义（⛔ 不改）：任何档位/预检失败都**只回退 inherit（不传 agentOptions，沿用父会话档位）**，
// 派发成功/失败码、重试、装饰、结算路径全部不变（不新增失败分支）。
// ---------------------------------------------------------------------------

/** 任务类型：机械任务（跑测试/填报告/改断言）。 */
export const SUBAGENT_TASK_TYPE_MECHANICAL = 'mechanical'
/** 任务类型：诊断（找根因/定位）。 */
export const SUBAGENT_TASK_TYPE_DIAGNOSIS = 'diagnosis'
/** 任务类型：审阅/审核/复核（含 pause 审核会话）。 */
export const SUBAGENT_TASK_TYPE_REVIEW = 'review'
/** 任务类型：设计/方案/架构。 */
export const SUBAGENT_TASK_TYPE_DESIGN = 'design'
/** pause 审核会话的任务类型 = 审阅（index.js `createPauseAuditSessionRunner` 引用）。 */
export const REVIEW_SESSION_TASK_TYPE = SUBAGENT_TASK_TYPE_REVIEW

/** effort 档位 id（与 dsh-llm-deepseek 广告的 reasoning effort id 同形：off/low/high/max）。 */
export const SUBAGENT_EFFORT_LOW = 'low'
export const SUBAGENT_EFFORT_HIGH = 'high'
/** 档位 = 不覆盖（沿用父会话档位；未知任务类型的默认档）。 */
export const SUBAGENT_EFFORT_INHERIT = 'inherit'
/** 未知任务类型默认档（⛔ 不猜类型：不传 agentOptions，保持旧行为）。 */
export const DEFAULT_SUBAGENT_EFFORT_TIER = SUBAGENT_EFFORT_INHERIT

/**
 * 任务类型 → 档位映射表（本环唯一口径）。
 * 机械任务低档省 token；诊断/审阅/设计高档保质量（E4A 根因=审核会话 effort=max + 7.6 万 token
 * 致 103s 超时 ⇒ 审阅档用 high 而非 max）；未知类型 inherit（沿用父会话档位，⛔ 不改现状）。
 */
export const SUBAGENT_EFFORT_TIER_BY_TASK_TYPE = Object.freeze({
  [SUBAGENT_TASK_TYPE_MECHANICAL]: SUBAGENT_EFFORT_LOW,
  [SUBAGENT_TASK_TYPE_DIAGNOSIS]: SUBAGENT_EFFORT_HIGH,
  [SUBAGENT_TASK_TYPE_REVIEW]: SUBAGENT_EFFORT_HIGH,
  [SUBAGENT_TASK_TYPE_DESIGN]: SUBAGENT_EFFORT_HIGH,
})

/** 档位 → 下发给宿主的 reasoning effort id（inherit ⇒ 不传，故无条目）。 */
const SUBAGENT_EFFORT_ID_BY_TIER = Object.freeze({
  [SUBAGENT_EFFORT_LOW]: 'low',
  [SUBAGENT_EFFORT_HIGH]: 'high',
})

/** 任务类型别名（显式标注 `任务类型: <值>` 时归一；中英文都收）。 */
const SUBAGENT_TASK_TYPE_ALIASES = Object.freeze({
  mechanical: SUBAGENT_TASK_TYPE_MECHANICAL,
  mech: SUBAGENT_TASK_TYPE_MECHANICAL,
  机械: SUBAGENT_TASK_TYPE_MECHANICAL,
  机械任务: SUBAGENT_TASK_TYPE_MECHANICAL,
  diagnosis: SUBAGENT_TASK_TYPE_DIAGNOSIS,
  diagnose: SUBAGENT_TASK_TYPE_DIAGNOSIS,
  诊断: SUBAGENT_TASK_TYPE_DIAGNOSIS,
  诊断任务: SUBAGENT_TASK_TYPE_DIAGNOSIS,
  review: SUBAGENT_TASK_TYPE_REVIEW,
  审阅: SUBAGENT_TASK_TYPE_REVIEW,
  审核: SUBAGENT_TASK_TYPE_REVIEW,
  审查: SUBAGENT_TASK_TYPE_REVIEW,
  复核: SUBAGENT_TASK_TYPE_REVIEW,
  审阅任务: SUBAGENT_TASK_TYPE_REVIEW,
  审核任务: SUBAGENT_TASK_TYPE_REVIEW,
  design: SUBAGENT_TASK_TYPE_DESIGN,
  设计: SUBAGENT_TASK_TYPE_DESIGN,
  设计任务: SUBAGENT_TASK_TYPE_DESIGN,
})

/** 显式类型标注（总管可在工单标题/任务正文写 `任务类型: 机械` / `taskType=mechanical`）。 */
const SUBAGENT_TASK_TYPE_MARKER_RE = /(?:任务类型|taskType|task_type|effortType)\s*[:=：]\s*([A-Za-z\u4e00-\u9fa5_-]{1,16})/i

/** 关键词推断表（顺序=优先级：审阅 > 诊断 > 设计 > 机械；机器可读字段缺失时的启发式兜底）。 */
const SUBAGENT_TASK_TYPE_KEYWORDS = Object.freeze([
  [SUBAGENT_TASK_TYPE_REVIEW, Object.freeze(['审阅', '审核', '审查', '复核', '复验', '评审', '会审'])],
  [SUBAGENT_TASK_TYPE_DIAGNOSIS, Object.freeze(['诊断', '排查', '定位', '根因', '分析', '复盘', '核查'])],
  [SUBAGENT_TASK_TYPE_DESIGN, Object.freeze(['设计', '方案', '架构', '规划', '可行性', '评估', '选型'])],
])
/** 机械任务关键词（跑测试/填报告/改断言…；只认明确机械动作，不认泛化的「测试」二字）。 */
const MECHANICAL_TASK_KEYWORDS = Object.freeze([
  '跑测试', '执行测试', '全量测试', '全量×', '回归测试', '单测', '填报告', '填表',
  '改断言', '修断言', '断言同步', '格式化', '重命名', '改名', '回填', '同步文档',
  '补文档', '更新文档', '复制文件', '移动文件', '批量替换', '补日志', '打包', '解包',
  '核对清单', '变更清单',
])

/** 归一任务类型（中文/英文别名 ⇒ 规范类型；未知/空 ⇒ ''）。
 * 早期版本 / F9-C R4：只认自有键（任务卡文本里的 `constructor` 等原型键不得返回 Function）。 */
export function normalizeSubagentTaskType(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().toLowerCase()
  if (text === '') return ''
  return (Object.hasOwn(SUBAGENT_TASK_TYPE_ALIASES, text) ? SUBAGENT_TASK_TYPE_ALIASES[text] : undefined) ?? ''
}

/**
 * 从文本里读**显式**任务类型标注（如 `任务类型: 机械` / `taskType=review`）。
 * @param {string} text
 * @returns {string} 规范任务类型；没有/无法识别 ⇒ ''
 */
export function explicitSubagentTaskTypeOf(text) {
  if (typeof text !== 'string' || text === '') return ''
  const matched = SUBAGENT_TASK_TYPE_MARKER_RE.exec(text)
  if (matched === null) return ''
  return normalizeSubagentTaskType(matched[1])
}

/**
 * 关键词推断任务类型（显式标注缺失时的兜底；优先级 审阅 > 诊断 > 设计 > 机械）。
 * @param {string} text
 * @returns {string} 规范任务类型；无命中 ⇒ ''
 */
export function inferSubagentTaskType(text) {
  if (typeof text !== 'string' || text === '') return ''
  for (const [taskType, keywords] of SUBAGENT_TASK_TYPE_KEYWORDS) {
    if (keywords.some((keyword) => text.includes(keyword))) return taskType
  }
  if (MECHANICAL_TASK_KEYWORDS.some((keyword) => text.includes(keyword))) return SUBAGENT_TASK_TYPE_MECHANICAL
  return ''
}

/**
 * 任务类型 → 档位计划（纯函数；未知类型 ⇒ inherit + reasoningEffort=null）。
 * @param {string} taskType
 * @returns {{taskType:string, tier:string, reasoningEffort:string|null, source:string}}
 */
export function effortPlanForTaskType(taskType) {
  const normalized = normalizeSubagentTaskType(taskType)
  if (normalized === '') {
    return { taskType: '', tier: DEFAULT_SUBAGENT_EFFORT_TIER, reasoningEffort: null, source: 'default' }
  }
  const tier = SUBAGENT_EFFORT_TIER_BY_TASK_TYPE[normalized]
  return {
    taskType: normalized,
    tier,
    reasoningEffort: SUBAGENT_EFFORT_ID_BY_TIER[tier] ?? null,
    source: 'type',
  }
}

/** 取任务卡用于推断的文本：标题优先（链内环标题=任务摘要）；标题缺失/占位 ⇒ 任务首行。 */
function taskInferenceTextOf(ticket) {
  const title = typeof ticket?.title === 'string' ? ticket.title.trim() : ''
  if (title !== '' && title !== '未命名工单') return title
  const task = typeof ticket?.task === 'string' ? ticket.task : ''
  const firstLine = task.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '') ?? ''
  return firstLine
}

/**
 * 工单 → effort 档位计划（显式标注 > 标题/首行关键词推断 > 默认 inherit）。
 * @param {object} ticket
 * @returns {{taskType:string, tier:string, reasoningEffort:string|null, source:'explicit'|'inferred'|'default'}}
 */
export function effortPlanForTicket(ticket) {
  const source = isObject(ticket) ? ticket : {}
  const title = typeof source.title === 'string' ? source.title.trim() : ''
  const task = typeof source.task === 'string' ? source.task : ''
  const explicit = explicitSubagentTaskTypeOf(`${title}\n${task}`)
  if (explicit !== '') return { ...effortPlanForTaskType(explicit), source: 'explicit' }
  const inferred = inferSubagentTaskType(taskInferenceTextOf(source))
  if (inferred !== '') return { ...effortPlanForTaskType(inferred), source: 'inferred' }
  return { taskType: '', tier: DEFAULT_SUBAGENT_EFFORT_TIER, reasoningEffort: null, source: 'default' }
}

/** 读父会话当前生效路由（与宿主 child-agent.ts#parentAgentOptionsForDelegation 同口径：请求头优先、options 兜底）。 */
function parentRouteOptionsOf(parent) {
  if (!isObject(parent)) return undefined
  try {
    const header = typeof parent.session?.requestHeader === 'function' ? parent.session.requestHeader() : undefined
    if (isObject(header?.config)) return header.config
  } catch {
    /* 请求头读失败 ⇒ options 兜底 */
  }
  return isObject(parent.options) ? parent.options : undefined
}

/**
 * 派发前把「档位计划」解析成实际可下发的 `agentOptions.reasoningEffort`（**永不抛**）。
 *
 * 双闸（任一不满足 ⇒ applied=false，不传 agentOptions ⇒ 沿用父会话档位，⛔ 不新增失败分支）：
 *  ① provider capability：宿主 `subagents.getProvider(name).capabilities.agentOptions === true`
 *     （rc.5 spawn provider 已广告；拿不到 capability ⇒ 不传，避免宿主抛 UNSUPPORTED_CAPABILITY）；
 *  ② LLM 预检：`llm.resolveCallConfig({provider, model, reasoningEffort})` 不抛（未广告的 effort 会被宿主
 * 在首个请求前拒绝；预检失败 ⇒ 不传，避免把派发成功换成请求期失败）。
 *
 * @param {{plan?:object, service?:object, llm?:object, parent?:object, provider?:string}} input
 * @returns {Promise<{applied:boolean, reasoningEffort:string|null, tier:string, taskType:string,
 *   reason:string, provider:string, model:string}>}
 */
export async function resolveSubagentEffortOverride(input = {}) {
  const i = isObject(input) ? input : {}
  const plan = isObject(i.plan) ? i.plan : effortPlanForTaskType('')
  const base = {
    applied: false,
    reasoningEffort: null,
    tier: typeof plan.tier === 'string' ? plan.tier : DEFAULT_SUBAGENT_EFFORT_TIER,
    taskType: typeof plan.taskType === 'string' ? plan.taskType : '',
    reason: '',
    provider: '',
    model: '',
  }
  const effort = isNonEmptyString(plan.reasoningEffort) ? plan.reasoningEffort.trim() : ''
  if (effort === '') return { ...base, reason: 'tier-inherit' }
  try {
    // ① provider capability 闸（拿不到 capability ⇒ 不传；只在明确 true 时下发）。
    const providerName = isNonEmptyString(i.provider) ? i.provider.trim() : 'spawn'
    const service = i.service
    if (!isObject(service) || typeof service.getProvider !== 'function') {
      return { ...base, reason: 'capability-unverifiable' }
    }
    const providerInfo = service.getProvider(providerName)
    const capabilities = isObject(providerInfo?.capabilities) ? providerInfo.capabilities : undefined
    if (capabilities === undefined || capabilities.agentOptions !== true) {
      return { ...base, reason: `provider-lacks-agent-options:${providerName}` }
    }
    // ② 父会话路由 + LLM 预检闸。
    const route = parentRouteOptionsOf(i.parent)
    if (!isObject(route) || !isNonEmptyString(route.provider) || !isNonEmptyString(route.model)) {
      return { ...base, reason: 'parent-route-unavailable' }
    }
    const llm = i.llm
    if (!isObject(llm) || typeof llm.resolveCallConfig !== 'function') {
      return { ...base, reason: 'llm-unavailable' }
    }
    await llm.resolveCallConfig({ provider: route.provider, model: route.model, reasoningEffort: effort })
    return {
      ...base,
      applied: true,
      reasoningEffort: effort,
      reason: 'applied',
      provider: route.provider,
      model: route.model,
    }
  } catch (error) {
    // 预检/能力探测任何异常 ⇒ 回退 inherit（⛔ 不改变派发失败语义，⛔ 不抛）。
    return { ...base, reason: `preflight-failed:${errorText(error).slice(0, 160)}` }
  }
}

/**
 * M3/B 形态：把执行者变成**主会话的 subagent 子会话**（不是新的顶层主会话）。
 *
 * 早期版本：DSH 0.2.2-rc.3 契约（源码只读核对 dsh-subagent/lib/index.js）：
 * `ctx.subagents.startActivation({ provider, label, name?, childId?, prompt:[{type:'text',text}...],
 * parent: liveAgent, signal, delivery:'parent', cwd?, maxDepth?, agentOptions?, agentPreset? })`
 * → `{ childId, name, messageId, result: Promise<{output,stopReason}>, dispose }`（本地 provider 保证 messageId）。
 * 旧版的 `request:{cwd,prompt,parent,maxDepth}` 嵌套在 0.2.2 会被拆成 `request.parent` 之外的**不存在**的
 * 顶层 `parent`，导致启动即 TypeError。子会话带 parentSession 血缘：侧边栏缩进、不是"新主会话"；
 * `delivery:'parent'` 时子级结束时运行时会自动把最终输出作为 user-role 完成通知投递给父会话 → 即"自动回报"。
 *
 * @param {object} ctx
 * @param {object} ticket
 * @param {object} options `{parentAgent!, workspaceRoot?, taskCard?, subagentProvider?, onSettled?, onStarted?}`
 * @returns {Promise<object>} 与 `start()` 相同形状的成功/失败结果
 */
async function startSubagent(ctx, ticket, options = {}) {
  try {
    const ticketId = ticketIdOf(ticket)
    if (ticketId === undefined) return fail('bad-ticket', 'start: ticket.id is required')
    const candidates = [serviceOf(ctx, 'subagents'), serviceOf(ctx, 'subagent')]
    let service = candidates.find((candidate) => candidate && typeof candidate.startActivation === 'function')
    let diagnostic = ''
    if (!service) {
      diagnostic = candidates
        .map((candidate, index) => {
          const name = index === 0 ? 'subagents' : 'subagent'
          if (!candidate) return `${name}=undefined`
          try {
            return `${name}={${Object.keys(candidate).slice(0, 20).join(',')}}`
          } catch {
            return `${name}=<unreadable>`
          }
        })
        .join('; ')
    }
    if (!service) {
      return fail('subagent-unavailable', `start: ctx.subagents.startActivation is unavailable (${diagnostic})`)
    }
    const parent = options.parentAgent
    if (!isObject(parent)) return fail('parent-agent-missing', 'start: options.parentAgent is required in subagent mode')

    const root = isNonEmptyString(options.workspaceRoot)
      ? options.workspaceRoot
      : (isNonEmptyString(ticket?.workspaceRoot) ? ticket.workspaceRoot : undefined)
    const plannedChild = planSubagentChildId({
      ticketId,
      attempts: ticket.attempts,
      // 早期环6 A4：**不撞已注册/已 dispose 的旧激活 id**（真机幻影根因：childId 复用旧会话 id ⇒
      // 宿主 startActivation 命中旧激活返回成功但不重启 turn）。
      isTaken: (candidate) => registry.has(candidate),
    })
    const attemptN = plannedChild.attemptN
    const label = `${ticketId} ${trim(ticket?.title, 60)}`.trim()
    const provisional = { ticketId, workspaceDir: root, workspaceKind: 'subagent', agentPreset: 'inherit', attempt: { n: attemptN } }
    // D95-3  + X1-6：选卡后统一注入「票面备注与裁决（派单快照）」段（含自定义卡），
    // 自定义卡同口径计入 6000 正文预算（buildDispatchCard 单一来源）。
    const card = buildDispatchCard(ticket, provisional, options)

    // 早期版本 R3 T3：任务类型 → effort 档位（机械=low / 诊断|审阅|设计=high / 未知=inherit）。
    // 派发前 capability + LLM 双闸在 resolveSubagentEffortOverride 内完成；任一不满足 ⇒ 不传 agentOptions
    // （沿用父会话档位）⇒ 派发成功/失败码、重试、装饰、结算语义与旧版逐字一致。
    const effortPlan = effortPlanForTicket(ticket)
    const effortOverride = await resolveSubagentEffortOverride({
      plan: effortPlan,
      service,
      llm: serviceOf(ctx, 'llm'),
      parent,
      provider: isNonEmptyString(options.subagentProvider) ? options.subagentProvider : 'spawn',
    })

    const controller = options.signal === undefined ? new AbortController() : undefined
    // Reserve the child id ourselves and pre-register it, so decorate.js sees a worker
    // session at agent/created (before the child's first step). Without this the child is
    // decorated as a main session: wrong prompt, memory injection and no worker tools.
    let childId = plannedChild.childId
    const record = {
      ticketId,
      sessionId: childId,
      workspaceDir: root,
      workspaceKind: 'subagent',
      agentPreset: 'inherit',
      agent: undefined,
      activation: undefined,
      abortController: controller,
      status: 'starting',
      attempt: { n: attemptN, sessionId: childId, startedAt: nowIso() },
      startedAt: nowIso(),
      taskMessageId: null,
      cardChars: card.length,
      lastEventAt: null,
      lastEventType: null,
      lastError: null,
      // 早期版本 R3 T3：档位解析结果（内部可观测；⛔ 不在 publicRecord/返回体里新增字段，避免改接口面）。
      effort: {
        taskType: effortPlan.taskType,
        tier: effortPlan.tier,
        source: effortPlan.source,
        applied: effortOverride.applied,
        reasoningEffort: effortOverride.applied ? effortOverride.reasoningEffort : null,
        reason: effortOverride.reason,
      },
    }
    registry.set(childId, record)
    const spec = (id) => ({
      childId: id,
      provider: isNonEmptyString(options.subagentProvider) ? options.subagentProvider : 'spawn',
      label,
      // 早期版本：DSH 0.2.2-rc.3 的 `ctx.subagents.startActivation(spec)` 是**扁平契约**
      // （源码 dsh-subagent/lib/index.js:3019-3036 读 spec.provider/spec.childId/spec.maxDepth/spec.parent.id/
      // spec.prompt/spec.delivery/spec.signal；startLocal:1479-1512 读 spec.parent/spec.label/spec.childId/
      // spec.delivery/spec.agentOptions/spec.agentPreset/spec.maxDepth）。早期版本及以前仍发旧嵌套
      // `{request:{cwd,prompt,parent,maxDepth}}` ⇒ 顶层没有 `parent` ⇒ `spec.parent.id` 抛
      // `Cannot read properties of undefined (reading 'id')`（真机链环1 失败根因）。
      // 注意：**不传 `name`**（ticketId 含大写/连字符不符合新 DSH 名字校验 `^[a-z][a-z0-9-]{0,31}$`），
      // 用预留的 `childId`（worker-<ticketId>）即可。
      prompt: [{ type: 'text', text: card }],
      parent,
      ...(isNonEmptyString(root) ? { cwd: root } : {}),
      ...(options.subagentMaxDepth !== undefined ? { maxDepth: options.subagentMaxDepth } : {}),
      signal: options.signal ?? controller.signal,
      delivery: 'parent',
      // 早期版本 R3 T3：只在双闸通过时下发 reasoning effort；否则不传（沿用父会话档位）。
      ...(effortOverride.applied ? { agentOptions: { reasoningEffort: effortOverride.reasoningEffort } } : {}),
    })
    let activation
    try {
      activation = await service.startActivation(spec(childId))
    } catch (error) {
      // Reserved canonical id may collide with a leftover Session from an earlier attempt.
      registry.delete(childId)
      childId = `${plannedChild.baseId}-a${attemptN}-${Math.random().toString(36).slice(2, 6)}`
      record.sessionId = childId
      record.attempt.sessionId = childId
      registry.set(childId, record)
      try {
        activation = await service.startActivation(spec(childId))
      } catch (retryError) {
        registry.delete(childId)
        return fail('subagent-start-failed', errorText(retryError))
      }
    }
    const resolvedChildId = isNonEmptyString(activation?.childId) ? activation.childId : childId
    if (resolvedChildId !== childId) {
      registry.delete(childId)
      record.sessionId = resolvedChildId
      record.attempt.sessionId = resolvedChildId
      childId = resolvedChildId
      registry.set(childId, record)
    }
    record.activation = activation
    record.status = 'running'
    record.taskMessageId = isNonEmptyString(activation.messageId) ? activation.messageId : null
    // 早期版本 A①③：派发成功即登记「实际 sessionId → 票号」别名（幂等；审计事件由宿主接线落）。
    registerWorkerAlias(childId, ticketId, { reason: 'dispatch' })

    // 装饰子会话（best effort，带短重试）：worker 提示段/工具白名单/worker 工具/guard/permission。
    // agent/created 事件通常先到并装饰（childId 已预登记 + worker- 前缀），这里作为兜底；
    // 刚启动时 resolveAgent 可能还没就绪（T-015 实测过），所以重试而不是一次放弃。
    const attachDecoration = async () => {
      const agent = await resolveSessionAgent(ctx, childId)
      if (!agent) return false
      record.agent = agent
      const decoration = acquireDecoration(ctx, options)
      if (decoration && typeof decoration.decorateWorkerSession === 'function') {
        decoration.decorateWorkerSession(agent, ticketId)
      }
      record.lastError = null
      return true
    }
    try {
      if (!(await attachDecoration())) {
        record.lastError = 'child agent not resolvable yet; decoration retry scheduled'
        // G-P1-1：装饰重试循环最多再跑 8×150ms —— 插件卸载后必须停止
        // （否则会在热关后继续给会话打装饰/写 registry）。捕获启动代次，代次变化即退出。
        const generation = loadGeneration
        for (let attempt = 0; attempt < 8; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 150))
          if (generation !== loadGeneration) break
          try {
            if (await attachDecoration()) break
          } catch {
            /* 继续重试，最终仍有 agent/created 装饰兜底 */
          }
        }
      }
    } catch (error) {
      record.lastError = `decorate: ${errorText(error)}`
    }

    // 结算观察：自动回报 + 兜底把工单推进终态（若执行者没主动 report）。
    // 早期版本 [audit B]：DSH 0.2.2 的 `receipt.result` 是 **Promise**（`activation.result.promise`，源码
    // dsh-subagent/lib/index.js:2208-2215）；同时兼容误传内部 `{promise,resolve,reject}` 形状。
    const settlement = activation?.result
    const settlementPromise = settlement !== null && typeof settlement?.then === 'function'
      ? settlement
      : (settlement?.promise !== null && typeof settlement?.promise?.then === 'function' ? settlement.promise : undefined)
    if (settlementPromise !== undefined) {
      settlementPromise.then(
        (result) => {
          record.status = 'settled'
          record.settledAt = nowIso()
          try {
            if (typeof options.onSettled === 'function') options.onSettled(publicRecord(record), result)
          } catch (error) {
            record.lastError = `onSettled: ${errorText(error)}`
          }
        },
        (error) => {
          record.status = 'settle-error'
          record.lastError = errorText(error)
          try {
            if (typeof options.onSettled === 'function') options.onSettled(publicRecord(record), undefined, error)
          } catch (settleError) {
            record.lastError = `onSettled: ${errorText(settleError)}`
          }
        },
      )
    }

    try {
      if (typeof options.onStarted === 'function') options.onStarted(publicRecord(record), ticket)
    } catch (error) {
      /* 集成回调失败不影响已建好的会话（fail-soft）；与 onSettled 惯例一致：记入 record.lastError 留痕。 */
      record.lastError = `onStarted: ${errorText(error)}`
    }
    return {
      ok: true,
      ticketId,
      sessionId: childId,
      workspaceDir: root,
      workspaceKind: 'subagent',
      agentPreset: 'inherit',
      attempt: record.attempt,
      messageId: record.taskMessageId,
      cardChars: record.cardChars,
      subagent: true,
    }
  } catch (error) {
    return fail('internal', errorText(error))
  }
}

/**
 * 为一张工单启动执行者会话（幂等：同一工单已有活会话时直接返回 reused）。
 *
 * 流程：工作目录（worktrees/<ticketId>，git 优先）→ decorate.createWorkerSession（`worker-<id>`、
 * 默认 standard preset、workspace-write）→ 投任务卡（followup 唤醒）→ 登记。
 *
 * @param {object} ctx 插件 Host 上下文
 * @param {object} ticket 工单（tickets.js 的 ticket；需要 id，可选 workspaceRoot/verbatim/task/delivery/chainId）
 * @param {object} [options] `{mode?:'session'|'subagent', parentAgent?, workspaceRoot?, agentPreset?, decoration?, taskCard?,
 *   reuseExistingSession?, forceNewSession?, senderSessionId?, onStarted?(record, ticket), onSettled?(record, result, error?)}`
 *   `mode:'subagent'` 走 `ctx.subagents.startActivation`（子会话形态，B 方案）；
 * 缺省/`mode:'session'` 走顶层 Session 形态（需 parentAgent 之外的服务）。
 * @returns {Promise<{ok:true, ticketId:string, sessionId:string, workspaceDir:string, workspaceKind:string,
 *   agentPreset:string, attempt:{n:number, sessionId:string, startedAt:string}, messageId:string, cardChars:number,
 *   reused?:true} | {ok:false, code:string, message:string, sessionId?:string, workspaceDir?:string}>}
 */
export async function start(ctx, ticket, options = {}) {
  try {
    if (!isObject(ctx)) return fail('bad-ctx', 'start: ctx is required')
    const ticketId = ticketIdOf(ticket)
    if (ticketId === undefined) return fail('bad-ticket', 'start: ticket.id is required')
    if (!isObject(ticket)) return fail('bad-ticket', 'start: ticket object is required')

    // 幂等：已有**在途**会话直接复用。
    // 早期版本 B5：旧闸门只判「有记录 ∧ agent 可解析」就 reused —— interrupt 暂停
    // 留下的 `paused` 记录仍带 agent 引用（cancelTurn 为 resumeTurn 续跑保留），但会话已 dispose ⇒
    // redispatch 拿到陈旧 sessionId、真启动校验 live=false、5 次重试同一死会话耗尽。改为**记录状态门**：
    // 仅 running/idle 可复用；非在途记录不 early-return（继续建新会话），也**不删**该行
    // （planSubagentChildId 的 isTaken 依赖 registry.has 避撞旧激活 id；recordOfTicketId 优先新 running 行）。
    const existing = getWorker(ticketId)
    if (existing && options.forceNewSession !== true) {
      if (isReusableWorkerRecord(existing) === true) {
        const agent = existing.agent ?? await resolveSessionAgent(ctx, existing.sessionId)
        if (agent) {
          existing.agent = agent
          // 早期版本 A①③：复用（续跑）时也补登记别名（幂等）。
          registerWorkerAlias(existing.sessionId, ticketId, { reason: 'reuse' })
          return {
            ok: true, reused: true, ticketId, sessionId: existing.sessionId, workspaceDir: existing.workspaceDir,
            workspaceKind: existing.workspaceKind, agentPreset: existing.agentPreset, attempt: existing.attempt,
            messageId: existing.taskMessageId ?? null, cardChars: existing.cardChars ?? 0,
          }
        }
        forgetRecord(existing) // 记录 stale（会话已不在）→ 重新建
      }
    }

    // B 形态：执行者作为主会话的 subagent 子会话（不是新的顶层主会话）。
    if (options.mode === 'subagent' || options.subagent === true) {
      return startSubagent(ctx, ticket, options)
    }

    const workspace = await prepareWorkspace(ticket, options)
    if (!workspace.ok) return workspace

    const decoration = acquireDecoration(ctx, options)
    if (!decoration || typeof decoration.createWorkerSession !== 'function') {
      return fail('decoration-unavailable', 'start: decorate.createWorkerSession is unavailable')
    }

    const agentPreset = isNonEmptyString(options.agentPreset) ? options.agentPreset : DEFAULT_WORKER_PRESET
    const attemptN = (Array.isArray(ticket.attempts) ? ticket.attempts.length : 0) + 1
    const canonical = workerSessionId(ticketId)
    let sessionId = canonical
    // 上一轮会话可能还留在 DSH 里（我们没有删除 API）：重试时换一个带尝试序号的会话 id，
    // 保证"重试=新会话"（实现稿 §7）且仍然满足 worker- 前缀/映射规则。
    if (!options.reuseExistingSession) {
      const alive = await resolveSessionAgent(ctx, canonical)
      if (alive) sessionId = `${canonical}-a${attemptN}`
    }

    const title = `${ticketId} ${trim(ticket.title, 60)}`.trim()
    let created = await decoration.createWorkerSession({
      ticketId, sessionId, cwd: workspace.dir, title, agentPreset,
      workspaceId: options.workspaceId,
    })
    if (!created.ok && sessionId !== canonical) {
      // 极少见：带后缀的 id 也冲突/创建失败 → 报错前不再无限重试
      created = { ...created, error: created.error ?? 'session create failed' }
    }
    if (!created.ok) {
      return fail('session-create-failed', created.error ?? 'decorate.createWorkerSession failed')
    }
    const resolvedSessionId = isNonEmptyString(created.sessionId) ? created.sessionId : sessionId

    const record = {
      ticketId,
      sessionId: resolvedSessionId,
      workspaceDir: workspace.dir,
      workspaceKind: workspace.kind,
      agentPreset,
      agent: created.agent,
      status: 'running',
      attempt: { n: attemptN, sessionId: resolvedSessionId, startedAt: nowIso() },
      startedAt: nowIso(),
      taskMessageId: null,
      cardChars: 0,
      lastEventAt: null,
      lastEventType: null,
      lastError: null,
    }
    registry.set(resolvedSessionId, record)
    // 早期版本 A①③：派发成功即登记「实际 sessionId → 票号」别名（幂等；审计事件由宿主接线落）。
    registerWorkerAlias(resolvedSessionId, ticketId, { reason: 'dispatch' })

    // D95-3  + X1-6：选卡后统一注入备注段；自定义卡同口径计入 6000 正文预算。
    const card = buildDispatchCard(ticket, record, options)
    record.cardChars = card.length
    const senderSessionId = isNonEmptyString(options.senderSessionId)
      ? options.senderSessionId
      : (isNonEmptyString(ticket.originSessionId) ? ticket.originSessionId : undefined)
    const sent = sendToAgent(created.agent, card, { ticketId, senderSessionId, kind: 'task' })
    if (!sent.ok) {
      record.status = 'card-failed'
      return { ok: false, code: 'task-card-failed', message: sent.message, sessionId: resolvedSessionId, workspaceDir: workspace.dir }
    }
    record.taskMessageId = sent.messageId
    record.status = created.agent?.status === 'idle' ? 'idle' : 'running'
    try {
      if (typeof options.onStarted === 'function') options.onStarted(publicRecord(record), ticket)
    } catch {
      /* 集成回调失败不影响已建好的会话 */
    }
    return {
      ok: true, ticketId, sessionId: resolvedSessionId, workspaceDir: workspace.dir, workspaceKind: workspace.kind,
      agentPreset, attempt: record.attempt, messageId: sent.messageId, cardChars: record.cardChars,
    }
  } catch (error) {
    return fail('internal', errorText(error))
  }
}

/**
 * 向运行中的执行者会话追加上下文（用户补充、链 handoff、memo 等）。
 * 投递顺序：运行中 steer → followup → inject（兜底只保证进历史）。
 *
 * @param {object} ctx
 * @param {object|string} ticketOrId 工单对象或 ticketId
 * @param {string} text
 * @param {object} [options] `{mode?, kind?, senderSessionId?}`
 * @returns {{ok:true, sessionId:string, ticketId:string, mode:string, messageId:string}
 *   | {ok:false, code:string, message:string}}
 */
export async function deliver(ctx, ticketOrId, text, options = {}) {
  try {
    const ticketId = ticketIdOf(ticketOrId)
    if (ticketId === undefined) return fail('bad-ticket', 'deliver: ticket or ticketId is required')
    if (!isNonEmptyString(text)) return fail('empty-text', 'deliver: text must be a non-empty string')
    const record = getWorker(ticketId)
    if (!record) return fail('no-worker', `deliver: no worker session for ticket ${ticketId}`)
    const agents = agentsOf(ctx)
    const agent = record.agent ?? agents?.get(record.sessionId)
    if (!agent) {
      record.status = 'missing'
      return fail('no-agent', `deliver: worker session ${record.sessionId} is not loaded`)
    }
    record.agent = agent
    const kind = isNonEmptyString(options.kind) ? options.kind : 'context'
    const senderSessionId = isNonEmptyString(options.senderSessionId) ? options.senderSessionId : undefined
    const sent = sendToAgent(agent, text, { ticketId, senderSessionId, kind, preferredMode: options.mode })
    if (!sent.ok) return fail('deliver-failed', sent.message)
    record.lastEventAt = nowIso()
    return { ok: true, sessionId: record.sessionId, ticketId, mode: sent.mode, messageId: sent.messageId }
  } catch (error) {
    return fail('internal', errorText(error))
  }
}

/**
 * 停止执行者会话：cancel 当前 turn（默认丢弃未处理 inbox）+ 释放该会话的装饰 + 清登记。
 * 会话本身保留在 DSH 里供审计（0.2.2 未提供删除会话的受支持入口）。
 *
 * @param {object} ctx
 * @param {object|string} ticketOrId
 * @param {object} [options] `{reason?, keepInbox?}`
 * @returns {{ok:true, ticketId:string, sessionId:string, cancelled:boolean, wasIdle:boolean}
 *   | {ok:false, code:string, message:string}}
 */
export async function stop(ctx, ticketOrId, options = {}) {
  try {
    const ticketId = ticketIdOf(ticketOrId)
    if (ticketId === undefined) return fail('bad-ticket', 'stop: ticket or ticketId is required')
    const record = getWorker(ticketId)
    const sessionId = record?.sessionId ?? (typeof ticketOrId === 'string' && ticketOrId.startsWith(WORKER_SESSION_PREFIX)
      ? ticketOrId
      : workerSessionId(ticketId))
    const agents = agentsOf(ctx)
    const agent = record?.agent ?? agents?.get(sessionId)
    if (!agent && !record) return fail('no-worker', `stop: no worker session for ticket ${ticketId} (${sessionId})`)
    let cancelled = false
    let wasIdle = true
    // subagent 形态：优先用 activation dispose 精确取消这次委派（会等待子树停稳）。
    if (record?.activation && typeof record.activation.dispose === 'function') {
      try {
        if (record.abortController && record.abortController.signal.aborted === false) record.abortController.abort()
      } catch {
        /* abort 只是加速取消，失败不影响 dispose */
      }
      try {
        await record.activation.dispose()
        cancelled = true
        wasIdle = false
      } catch (error) {
        record.lastError = `dispose: ${errorText(error)}`
      }
    }
    if (!cancelled && agent && typeof agent.cancel === 'function') {
      wasIdle = agent.status !== 'running'
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: options.keepInbox === true })
        cancelled = true
      } catch (error) {
        record && (record.lastError = `cancel: ${errorText(error)}`)
      }
    }
    // 释放装饰（agent/disposed 监听之外的第二道保险；release 可重复调用）
    try {
      const decoration = decorations.get(ctx) ?? options.decoration
      if (decoration && typeof decoration.release === 'function') decoration.release(sessionId)
    } catch {
      /* 装饰释放失败不影响停止 */
    }
    const reason = isNonEmptyString(options.reason) ? options.reason : 'stopped'
    if (record) {
      record.status = 'stopped'
      record.stoppedAt = nowIso()
      record.stopReason = reason
      registry.delete(sessionId)
    }
    return { ok: true, ticketId, sessionId, cancelled, wasIdle }
  } catch (error) {
    return fail('internal', errorText(error))
  }
}

/**
 * 早期版本b R4：**暂停取消当前 turn**
 * （保留会话身份可续）—— `stop()` 的取消原语 + **不走注销终态**。
 *
 * 早期版本 D2-R1：**worker（叶子）优先 `agent.cancel({kind:'user'})`**——只中止当前
 * turn、会话保持 live（暂停恢复走既有 live 续跑路径：装饰/工具面不拆、上下文在），`activation.dispose()` 仅兜底
 *（dispose 会等待整棵子树停稳，语义更重；叶子 worker 不需要）。⛔ 不改 `stop()`（注销终态仍 dispose 优先）。
 *
 * 与 `stop()` 的差异（design：pause 不是停止，恢复要能原会话续跑）：
 *  - 优先 `agent.cancel({kind:'user'})`（保持会话 live）/ 失败再 `activation.dispose()` 兜底（先 abort 加速）；
 *  - ⛔ 不 `decoration.release()`、⛔ 不写 `record.status='stopped'`、⛔ 不 `registry.delete()`；
 *  - 取消成功后记录标 `status='paused'`（非在飞 ⇒ 不占并发槽 / 不重复取消）+ `pausedAt`，
 * 保留 `agent` 引用与 registry 行，等 `resumeTurn()`/live 唤醒用同一会话续跑（resume 反向恢复）。
 * 早期版本 B5 复用判据不变：paused 记录仍**不可复用**（`isReusableWorkerRecord` 只认 running/idle）。
 *
 * @param {object} ctx
 * @param {object|string} ticketOrId 票/记录/sessionId（同 stop 的解析口径）
 * @param {{reason?:string, keepInbox?:boolean}} [options]
 * @returns {{ok:true, ticketId:string, sessionId:string, cancelled:boolean, wasIdle:boolean, mode:string}
 *   | {ok:false, code:string, message:string}}
 */
export async function cancelTurn(ctx, ticketOrId, options = {}) {
  try {
    const reference = ticketIdOf(ticketOrId)
    if (reference === undefined) return fail('bad-ticket', 'cancelTurn: ticket or ticketId is required')
    const record = getWorker(ticketOrId)
    const sessionId = record?.sessionId ?? (typeof ticketOrId === 'string' && ticketOrId.startsWith(WORKER_SESSION_PREFIX)
      ? ticketOrId
      : workerSessionId(reference))
    const ticketId = record?.ticketId ?? reference
    const agents = agentsOf(ctx)
    const agent = record?.agent ?? agents?.get(sessionId)
    if (!agent && !record) return fail('no-worker', `cancelTurn: no worker session for ticket ${ticketId} (${sessionId})`)
    const opts = isObject(options) ? options : {}
    let cancelled = false
    let wasIdle = true
    let mode = 'none'
    let error
    // 早期版本 D2-R1：**worker（叶子）取消优先 agent.cancel({kind:'user'})**——
    // 只中止当前 turn、会话保持 live（暂停恢复可走既有 live 续跑：装饰/工具面/上下文都在）；
    // 失败（agent 缺失/无 cancel/抛错）才升级 `activation.dispose()` 兜底（会等待子树停稳）。
    if (agent && typeof agent.cancel === 'function') {
      wasIdle = agent.status !== 'running'
      try {
        agent.cancel({ kind: 'user' }, { keepInbox: opts.keepInbox !== false })
        cancelled = true
        mode = 'agent-cancel'
      } catch (caught) {
        error = `cancel: ${errorText(caught)}`
        if (record) record.lastError = error
      }
    }
    // 兜底：subagent 形态 activation dispose（会等待子树停稳）；abort 只是加速取消。
    if (!cancelled && record?.activation && typeof record.activation.dispose === 'function') {
      mode = 'activation-dispose'
      try {
        if (record.abortController && record.abortController.signal.aborted === false) record.abortController.abort()
      } catch {
        /* abort 失败不影响 dispose */
      }
      try {
        wasIdle = false
        await record.activation.dispose()
        cancelled = true
      } catch (caught) {
        error = `${error === undefined ? '' : 'fallback-'}dispose: ${errorText(caught)}`
        record.lastError = error
      }
    }
    if (!cancelled) {
      return fail(error === undefined ? 'cancel-unavailable' : 'cancel-failed', error ?? 'cancelTurn: 没有可用的取消原语（activation/agent.cancel）')
    }
    if (record) {
      record.agent = agent
      record.status = 'paused'
      record.pausedAt = nowIso()
      record.pauseReason = isNonEmptyString(opts.reason) ? opts.reason : 'pause'
    }
    return { ok: true, ticketId, sessionId, cancelled, wasIdle, mode }
  } catch (error) {
    return fail('internal', errorText(error))
  }
}

/**
 * 早期版本b R4：**暂停恢复后原会话续跑**（resume 反向恢复，省 token 口径）。
 *
 * 给仍 live 的执行者会话投一条「暂停恢复、从断点继续」消息（followup/steer/inject 兜底，与 `deliver`
 * 同口径）；成功 ⇒ 记录 `status='running'`；无记录/agent 不在 ⇒ 结构化 `no-agent`（调用方按不可续走按票重派）。
 *
 * @param {object} ctx
 * @param {object|string} ticketOrId
 * @param {string} text 恢复继续指令（非空）
 * @param {{senderSessionId?:string}} [options]
 * @returns {{ok:true, ticketId:string, sessionId:string, mode:string, messageId:string}
 *   | {ok:false, code:string, message:string}}
 */
export async function resumeTurn(ctx, ticketOrId, text, options = {}) {
  try {
    const reference = ticketIdOf(ticketOrId)
    if (reference === undefined) return fail('bad-ticket', 'resumeTurn: ticket or ticketId is required')
    if (!isNonEmptyString(text)) return fail('empty-text', 'resumeTurn: text must be a non-empty string')
    const opts = isObject(options) ? options : {}
    const record = getWorker(ticketOrId)
    const sessionId = record?.sessionId ?? (typeof ticketOrId === 'string' && ticketOrId.startsWith(WORKER_SESSION_PREFIX)
      ? ticketOrId
      : workerSessionId(reference))
    const ticketId = record?.ticketId ?? reference
    const agents = agentsOf(ctx)
    const agent = record?.agent ?? agents?.get(sessionId)
    if (!agent) {
      if (record) record.status = 'missing'
      return fail('no-agent', `resumeTurn: worker session ${sessionId} is not loaded`)
    }
    if (record) record.agent = agent
    // C-20261205-192 R1（审阅 B1 修复）：**续跑消息统一 inject 信封，单次入口在此**——
    // 所有 resume 投递（含 apply-wire-3 的 live 续跑）都经本函数 ⇒ 首行
    // `[代码自动注入] [fw-superagent|resume] <摘要>｜ptr=<state#tickets/…>`；已带信封时幂等不叠。
    // ⛔ 不改 makeMessage（任务卡也走它，任务卡/身份提示词零改动边界）。
    // 会话 id（`worker-<票号>`）不作 ptr 对象（state 里没有该键）⇒ 无票号时 ptr 走 `-`。
    const ptrTicketId = typeof ticketId === 'string' && !ticketId.startsWith(WORKER_SESSION_PREFIX) ? ticketId : ''
    const deliveredText = decorateInjectText(text, {
      injectKind: 'resume',
      ...(ptrTicketId === '' ? {} : { ticketId: ptrTicketId }),
    })
    const sent = sendToAgent(agent, deliveredText, {
      ticketId,
      senderSessionId: isNonEmptyString(opts.senderSessionId) ? opts.senderSessionId : undefined,
      kind: 'context',
    })
    if (!sent.ok) return fail('resume-failed', sent.message)
    if (record) {
      record.status = 'running'
      record.lastEventAt = nowIso()
      record.resumedAt = nowIso()
    }
    return { ok: true, ticketId, sessionId, mode: sent.mode, messageId: sent.messageId }
  } catch (error) {
    return fail('internal', errorText(error))
  }
}

/**
 * 事件 → 执行者状态建议（不改工单，调用方用 tickets.js 迁移）。
 * 支持传入 session 事件（`{type, data}`）或 agent 级事件（`{type:'agent/error', error}`）。
 *
 * `suggestion.status` 取值：`idle`（turn 正常结束，等汇报）/`needs_you`（blocked）/
 * `failed`（error/max-tokens）/`interrupted`（interrupted/会话销毁）/`stopped`（aborted，被别人取消）。
 *
 * @param {{sessionId:string, event:object}} input
 * @returns {{ok:true, worker:true, sessionId:string, ticketId:string, kind:string,
 *   suggestion?:{status:string, reason?:string}, detail?:object} | {ok:false, code:string, message:string}}
 */
export function onEvent(input) {
  try {
    if (!isObject(input)) return fail('bad-event', 'onEvent: {sessionId, event} is required')
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined
    const event = isObject(input.event) ? input.event : undefined
    if (sessionId === undefined) return fail('bad-event', 'onEvent: sessionId is required')
    if (event === undefined) return fail('bad-event', 'onEvent: event object is required')
    const record = registry.get(sessionId)
    if (!record) return fail('not-worker-session', `onEvent: ${sessionId} is not a registered worker session`)
    const type = typeof event.type === 'string' ? event.type : 'unknown'
    const data = isObject(event.data) ? event.data : event
    record.lastEventAt = nowIso()
    record.lastEventType = type
    const result = { ok: true, worker: true, sessionId, ticketId: record.ticketId, kind: type }
    const reasonOf = value => (isObject(value) && typeof value.kind === 'string' ? value.kind : (typeof value === 'string' ? value : undefined))

    if (type === 'turn/end') {
      const reasonKind = reasonOf(data.reason)
      const map = { completed: 'idle', blocked: 'needs_you', error: 'failed', 'max-tokens': 'failed', interrupted: 'interrupted', aborted: 'stopped', forked: 'idle' }
      const status = map[reasonKind] ?? 'idle'
      record.status = status === 'idle' ? 'idle' : status
      result.suggestion = { status, ...(reasonKind ? { reason: `turn/${reasonKind}` } : {}) }
      result.detail = { turn: data.turn ?? null, reasonKind: reasonKind ?? null }
      return result
    }
    if (type === 'agent/error') {
      const message = errorText(event.error ?? data.error ?? data.message ?? 'agent error')
      record.lastError = message
      record.status = 'error'
      result.suggestion = { status: 'failed', reason: trim(message, 300) }
      return result
    }
    if (type === 'agent/status') {
      const status = typeof data.status === 'string' ? data.status : undefined
      if (status === 'idle' || status === 'running') record.status = status
      result.detail = { status: status ?? null }
      return result
    }
    if (type === 'agent/disposed') {
      record.status = 'disposed'
      result.suggestion = { status: 'interrupted', reason: 'session-disposed' }
      return result
    }
    if (type === 'assistant/message') {
      result.detail = { progress: true }
      return result
    }
    return result
  } catch (error) {
    return fail('internal', errorText(error))
  }
}
