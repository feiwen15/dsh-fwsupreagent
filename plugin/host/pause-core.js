/**
 * pause-core.js — 早期版本 / 0.6.37 环3
 *
 * **统一暂停/恢复核心**（`superagent_pause` / `superagent_resume`，scope = chain | ticket | workspace）：
 *  - 纯逻辑：只改传入的 state 文档（`state.tickets` / `state.chains`），零 IO、零 `@deepseek-ai/*`；
 *  - 原子性由调用方（工具 hook / flow core）的 `withState` 单写者事务保证：本模块**永不抛**，
 * 失败返回 `{ok:false, code, message}`，整个事务由调用方决定是否提交；
 *  - 幂等：重复 pause/resume 同对象 ⇒ `changed=false` + `skipped.code`（不重复写时间/字段）；
 *  - 在飞执行者**不打断**（design-card §C.4）：`status=running` 且有活跃 worker 的票只写
 *    `ticket.pauseRequested`，等 flow core 的**边界冻结**（报告落账 / 审阅注入前 / 派发结算）再置 paused。
 *
 * scope 语义（design-card §C.3）：
 *  - `chain`：链置 paused(reason=user/by/at) + 链内活跃票（queued/running/needs_you）置 paused(pausedFrom=原状态)；
 * 已 done/stopped 票不动；已 paused 的链（安装门/hold-next-ring 等）⇒ 只叠加 `pauseOverlay`（不覆盖原原因）。
 *  - `ticket`：单票暂停（票属链时链保持 running，恢复时按票恢复）。
 *  - `workspace`：所有活跃链 + 非链父单的顶层活跃票（须显式 `confirm:'workspace'`；已 paused 的链跳过）。
 *
 * resume 语义（design-card §C.5）：按 `pausedFrom` 恢复并给出补推动作：
 *  - 链 pausedFrom=queued/running/needs_you ⇒ 恢复原状态（`chains.resumeChain`），再由调用方
 *    `continueChainAfterResume` 补推（advance/start-worker/none，幂等）；
 *  - 票 pausedFrom=queued ⇒ queued（补派，`scheduleDispatchDrain`）；
 *  - 票 pausedFrom=running ⇒ 有冻结报告 ⇒ 回放报告（`replay-report`）；已在等审阅 ⇒ 补投审阅
 *    （`review-handoff`，driver 幂等键去重）；worker 仍活 ⇒ 继续 running；worker 已失联 ⇒ needs_you(worker-lost)；
 *  - 票 pausedFrom=needs_you ⇒ needs_you(resumeToReason)（⛔ 不重复注入审阅）；
 *  - 安装门 pending 链 ⇒ 普通 resume **拒绝**（`install-approval-required`，仍须 `chain_start({installApproval})`）；
 *  - done/stopped ⇒ 不可 resume（`*-terminal`）；非 user 暂停原因（hold-next-ring 等）⇒ `not-user-paused`；
 *  - **早期版本 R3 P2-3**：`needs_you`（未暂停）票 ⇒ `skipped not-paused` 附带 `nextAction/guidance`
 *    （failed 族 ⇒ `ticket_retry`；review-pending ⇒ `review_first`），不再静默 no-op。
 *
 * 字段（design-card §C.2，只增不改）：
 *  - chain：`pausedFrom/pauseReason/pausedBy/pausedAt/pauseNote`（既有 pausedReason 保留设计内原因值）+ `pauseOverlay`；
 *  - ticket：`pausedFrom/pauseReason/pausedBy/pausedAt/resumeToReason/pauseAppliedAt` + `pauseRequested={at,by,reason,scope,note}`。
 *
 * 早期版本b R4：新增 state 顶层字段
 * `pauseState`（仅 `subagents:"interrupt"` 时写；缺省 keep 不写 ⇒ 旧行为/旧账本不变）：
 * ```
 * state.pauseState = {
 *   mode:'interrupt', scope, id, by, at,
 *   subagents: [{ sessionId, kind:'worker'|'manager', ticketId, chainId, status, cancelMode,
 *                 canResume, at, by, reason?, resumedAt?, redispatchedAt?, lostAt?, closedAt? }],
 *   finalizedAt?, degraded?, degradedAt?,
 * }
 * ```
 * 供 `superagent_resume` 反向恢复（原会话续跑 / 管理器唤回 / 不可续按票重派 / lost 如实列）。
 */

import { pauseChain, resumeChain, resumeChainGuarded } from './chain.js'
import { transition } from './tickets.js'
import { textOf, NEEDS_YOU_REASON, deriveTicketNeedsYouReason, fromChainStatus, fromTicketStatus, isReviewPending, isTerminalStatus, chainPauseReasonOf, isInstallGatePendingOf, normalizeChain } from './status-normalize.js'
import { fail } from './storage.js'

/** pause/resume 允许的 scope。 */
export const PAUSE_SCOPES = Object.freeze(['chain', 'ticket', 'workspace'])

/**
 * 早期版本 R4：workspace 暂停返回的终态链 **id 明细上限**（有界；
 * `count` 仍是全量）。保留 B6 降噪口径（`skipped` 只 1 条汇总行），ids 走顶层 `terminalChainIds` 只读明细。
 */
export const TERMINAL_CHAIN_IDS_CAP = 20

/**
 * `superagent_pause` 的 `subagents` 模式（早期版本b R4
 * ）：
 *  - `keep`（缺省，向后兼容）：现行语义 —— 只写 `pauseRequested`，在飞执行者不打断，等边界冻结；
 *  - `interrupt`：host 先枚举范围内在飞 worker/manager 并取消其当前 turn（保留会话身份可续），
 * 再调 `finalizePauseInterrupt` 把「已取消完」的在飞票**立即冻结**为 paused；取消失败/不可取消
 *    ⇒ 该登记记 `degraded` + 明细（⛔ 不假报"已停"）。
 * 本模块仍为纯状态逻辑（零 IO / 零 @deepseek-ai）：取消/唤醒动作在 host（index.js）执行，这里只
 * 登记 `state.pauseState.subagents[]` 供 resume 反向恢复。
 */
export const PAUSE_SUBAGENTS = Object.freeze(['keep', 'interrupt'])

/** `pauseState.subagents[]` 单条登记的 kind 封闭集合。 */
const SUBAGENT_KINDS = Object.freeze(['worker', 'manager'])
/**
 * `pauseState.subagents[]` 单条登记的 status：
 *  - `pending`：host 已枚举、取消/唤醒结果未回填（两阶段中止/进程重启的中间态；resume 按不可续处理）；
 *  - `interrupted`：已取消当前 turn（会话身份保留，可续）；
 *  - `idle`：会话 live 但当前无在飞 turn（无需取消，可续）；
 *  - `cold`：无 live 会话（不耗 token ⇒ 无需取消，如实记）；
 *  - `degraded`：取消抛错/不可取消（⛔ 不假报已停）；
 *  - `resuming`：resume 已决定唤醒、结果未回填（中间态）；
 *  - `resumed`：原会话续跑（唤醒注入成功）；
 *  - `redispatched`：原会话不可续 ⇒ 已按票重派（票恢复 queued 由 drain 派新执行者）；
 *  - `lost`：唤醒/重派都失败（如实列 lost）；
 *  - `closed`：无需反向恢复（报告回放/审阅补投/终态/degraded 关闭等），只留审计。
 */
const SUBAGENT_STATUSES = Object.freeze([
  'pending', 'interrupted', 'idle', 'cold', 'degraded', 'resuming', 'resumed', 'redispatched', 'lost', 'closed',
])
/** 仍待 resume 反向处理的登记状态（重复 pause 不重复取消；resume 只处理这些）。 */
const SUBAGENT_PENDING_RESUME_STATUSES = Object.freeze(['pending', 'interrupted', 'idle', 'cold', 'degraded'])

/** 统一暂停原因标签（design-card §C.2：chain.pauseReason / ticket.pauseReason）。 */
const PAUSE_REASON = Object.freeze({ USER: 'user' })

/** 在飞执行者等步冻结超时（design-card §C.4-4：默认 10min，watchdog 只告警不改状态）。 */
export const PAUSE_FREEZE_TIMEOUT_MS = 10 * 60_000

/** 暂停展开时视为「活跃票」的状态集合（design-card §C.3：done/stopped 不动）。 */
const PAUSE_ACTIVE_TICKET_STATUSES = Object.freeze(['queued', 'running', 'needs_you'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isoNow = () => new Date().toISOString()

/** state 文档形状保障（不抛）。 */
function ensureState(state) {
  if (!isObject(state)) return undefined
  if (!isObject(state.tickets)) state.tickets = {}
  if (!isObject(state.chains)) state.chains = {}
  return state
}

/** 行是否链（与 status-normalize.isTerminal 同判据：pausedReason/ticketIds/cursor 任一存在）。 */
function looksLikeChain(row) {
  return isObject(row) && (row.pausedReason !== undefined || row.ticketIds !== undefined || row.cursor !== undefined)
}

/**
 * 单一「生效暂停原因」判定（design-card §C.6 `effectivePauseReasonOf`）：
 * 安装门 > hold-next-ring > user；只对 paused 对象有意义，其它状态返回 `''`。
 *
 * @param {object} row 票/链行
 * @returns {'install-gate'|'hold-next-ring'|'review-pending'|'user'|string}
 */
export function effectivePauseReasonOf(row) {
  if (!isObject(row)) return ''
  if (looksLikeChain(row)) {
    if (fromChainStatus(row) !== 'paused') return ''
    // 早期版本 R7-B2 / R3-F03：链分支唯一派生 = status-normalize#chainPauseReasonOf。
    // 旧优先级（pauseReason 优先于 pausedReason）通过合并入参逐字保持。
    const reason = chainPauseReasonOf({ ...row, pausedReason: textOf(row.pauseReason) || textOf(row.pausedReason) })
    return reason === '' ? 'user' : reason
  }
  if (fromTicketStatus(row.status) !== 'paused') return ''
  const raw = textOf(row.pauseReason)
  return raw === '' ? 'user' : raw
}

/**
 * 早期版本 / F9-D R2：
 * **行级暂停标记（paused + 生效 reason）只读投影**——单一来源＝本文件 `effectivePauseReasonOf`
 * （pause-core 既有暂停原因判定），⛔ 不另写判据/不新增状态值。
 *
 * ⛔ 纯只读：不改行、不写 state；paused 是六态既有值、reason 是既有字段/派生值（非新状态）。
 * @param {object} row 票/链行
 * @returns {{paused:boolean, reason:string}}
 */
export function pausedMarkerOf(row) {
  if (!isObject(row)) return { paused: false, reason: '' }
  const status = looksLikeChain(row) ? fromChainStatus(row) : fromTicketStatus(row.status)
  if (status !== 'paused') return { paused: false, reason: '' }
  return { paused: true, reason: effectivePauseReasonOf(row) || PAUSE_REASON.USER }
}

/**
 * 早期版本 / F9-D R2：**installGate ⇒ `paused(install-gate)` 只读标记**（设计卡 §1.3：
 * 安装门是链上的 overlay 门标记，不是独立状态/状态值）。
 *
 * 既有 `chain.installGate` 账本**原样保留**（⛔ 不双写 `status`/`pausedReason` 字段；本函数零写入）。
 * @param {object} state
 * @returns {Array<{chainId:string,status:string,pauseReason:string,ticketId:string|null,gateState:string|null,pending:boolean}>}
 */
export function installGatePauseMarkersOf(state) {
  const out = []
  try {
    const chains = isObject(state?.chains) ? state.chains : {}
    for (const [chainId, chain] of Object.entries(chains)) {
      if (!isObject(chain) || !isInstallGatePendingOf(chain)) continue
      const view = normalizeChain(chain)
      out.push({
        chainId: textOf(chainId),
        status: textOf(view?.status) || 'paused',
        pauseReason: 'install-gate',
        ticketId: textOf(chain.installGate?.ticketId) || null,
        gateState: textOf(chain.installGate?.state) || null,
        pending: true,
      })
    }
  } catch {
    /* fail-soft：标记投影失败 ⇒ 返回已收集部分（⛔ 不抛/不写） */
  }
  return out
}

/**
 * 早期版本 / F9-D R2：**pauseState / pauseAudit ⇒ paused+reason 标记 + 审计只读投影**。
 *
 * 口径（⛔ 不是新状态、不写 state/账本）：
 *  - `state.pauseState`（workspace 级统一暂停的载体，仅 `subagents:'interrupt'` 时写）⇒
 *    `workspace: {paused:true, reason:'user', mode/scope/id/by/at/finalizedAt/degraded, subagents{...}}`；
 *  - `state.pauseAudit`（秘书自主暂停的审核门账本）⇒ `audit.pending`（auditId/scope/id/by/requestedAt）
 *    + `historyCount/lastStatus/lastDecidedAt`（审计可回放摘要；逐条审计仍在 pauseAudit.history/事件）。
 *  - 行级 paused+reason 走 {@link pausedMarkerOf} ⇒ `rows[]`（票/链各行的 paused+reason 只读明细，≤20 行；
 * 与既有 ticketRow/chainRow 的 pauseReason 同一派生，⛔ 不是新状态）。
 *
 * 幂等：同 state 连续调用 deepEqual；不修改入参。
 * @param {object} state
 * @returns {{placement:'overlay', workspace:object|null, rows:Array<{type:string,id:string,paused:boolean,reason:string}>,
 *   audit:{pending:object|null, historyCount:number, lastStatus:string|null, lastDecidedAt:string|null}}}
 */
export function pauseOverlayMarkerOf(state) {
  const doc = isObject(state) ? state : {}
  const raw = isObject(doc.pauseState) ? doc.pauseState : undefined
  const auditRaw = isObject(doc.pauseAudit) ? doc.pauseAudit : undefined
  const subagents = raw !== undefined && Array.isArray(raw.subagents) ? raw.subagents.filter(isObject) : []
  const pendingAudit = auditRaw !== undefined && isObject(auditRaw.pending) && textOf(auditRaw.pending.auditId) !== ''
    ? auditRaw.pending
    : null
  const history = auditRaw !== undefined && Array.isArray(auditRaw.history) ? auditRaw.history.filter(isObject) : []
  const lastHistory = history.length > 0 ? history[history.length - 1] : null
  const rows = []
  try {
    for (const [id, ticket] of Object.entries(isObject(doc.tickets) ? doc.tickets : {})) {
      const marker = pausedMarkerOf(ticket)
      if (marker.paused === true) rows.push({ type: 'ticket', id: textOf(id), ...marker })
    }
    for (const [id, chain] of Object.entries(isObject(doc.chains) ? doc.chains : {})) {
      const marker = pausedMarkerOf(chain)
      if (marker.paused === true) rows.push({ type: 'chain', id: textOf(id), ...marker })
    }
  } catch {
    /* fail-soft：行级标记失败 ⇒ 保留已收集部分（不抛/不写） */
  }
  return {
    placement: 'overlay',
    rows: rows.slice(0, 20),
    workspace: raw === undefined
      ? null
      : {
        paused: true,
        reason: PAUSE_REASON.USER,
        mode: textOf(raw.mode) || null,
        scope: textOf(raw.scope) || null,
        id: textOf(raw.id) || null,
        by: textOf(raw.by) || null,
        at: textOf(raw.at) || null,
        finalizedAt: textOf(raw.finalizedAt) || null,
        degraded: raw.degraded === true,
        subagents: {
          total: subagents.length,
          pendingResume: subagents.filter((row) => SUBAGENT_PENDING_RESUME_STATUSES.includes(textOf(row.status))).length,
          degraded: subagents.filter((row) => textOf(row.status) === 'degraded').length,
        },
      },
    audit: {
      pending: pendingAudit === null
        ? null
        : {
          auditId: textOf(pendingAudit.auditId),
          scope: textOf(pendingAudit.scope) || null,
          id: textOf(pendingAudit.id) || null,
          by: textOf(pendingAudit.by) || null,
          requestedAt: textOf(pendingAudit.requestedAt) || null,
        },
      historyCount: history.length,
      lastStatus: lastHistory === null ? null : (textOf(lastHistory.status) || null),
      lastDecidedAt: lastHistory === null ? null : (textOf(lastHistory.decidedAt) || textOf(lastHistory.appliedAt) || null),
    },
  }
}

/** 对象是否「用户统一暂停」（生效原因=user）。 */
export function isUserPaused(row) {
  return effectivePauseReasonOf(row) === PAUSE_REASON.USER
}

/** 票是否带在飞暂停请求（`pauseRequested`）。 */
export function hasPauseRequest(row) {
  return isObject(row) && isObject(row.pauseRequested)
}

/** 是否需要在该票的下一个边界冻结（running/queued 且带 pauseRequested）。 */
export function shouldFreezeAtBoundary(row) {
  if (!hasPauseRequest(row)) return false
  return ['queued', 'running'].includes(fromTicketStatus(row.status))
}

/** 取票（不抛）。 */
function ticketOf(state, ticketId) {
  if (!isObject(state) || !isObject(state.tickets)) return undefined
  const row = state.tickets[textOf(ticketId)]
  return isObject(row) ? row : undefined
}

/** 取链（不抛）。 */
function chainOf(state, chainId) {
  if (!isObject(state) || !isObject(state.chains)) return undefined
  const row = state.chains[textOf(chainId)]
  return isObject(row) ? row : undefined
}

/** 链内票 id 列表（去重、字符串）。 */
function chainTicketIdsOf(chain) {
  if (!isObject(chain) || !Array.isArray(chain.ticketIds)) return []
  return [...new Set(chain.ticketIds.filter((id) => typeof id === 'string' && id !== ''))]
}

/** 链父单 id 集合（workspace scope 不暂停「非链父单」的顶层票）。 */
function chainParentTicketIdsOf(state) {
  const out = new Set()
  if (!isObject(state) || !isObject(state.chains)) return out
  for (const chain of Object.values(state.chains)) {
    if (!isObject(chain)) continue
    for (const key of [
      'parentAssignmentTicketId',
      'parentTicketId',
      'assignmentTicketId',
      'managerAssignmentTicketId',
    ]) {
      const id = textOf(chain[key])
      if (id !== '') out.add(id)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 早期版本b R4：pause 全层级（subagents=keep|interrupt）
//  - 本段全部为**纯函数**（不 IO / 不抛）：枚举待取消会话、登记 `state.pauseState.subagents[]`、
// 取消完成后回填/冻结、resume 反向计划回填。取消/唤醒（异步 host 能力）在 index.js 执行体里做。
// ---------------------------------------------------------------------------

/** 归一化一条 `pauseState.subagents[]` 登记（脏行 ⇒ undefined；永不抛）。 */
function normalizeSubagentEntry(row, defaults = {}) {
  try {
    if (!isObject(row)) return undefined
    const sessionId = textOf(row.sessionId)
    if (sessionId === '') return undefined
    const d = isObject(defaults) ? defaults : {}
    const kind = SUBAGENT_KINDS.includes(textOf(row.kind)) ? textOf(row.kind) : 'worker'
    const status = SUBAGENT_STATUSES.includes(textOf(row.status)) ? textOf(row.status) : 'pending'
    const cancelMode = textOf(row.cancelMode) || 'none'
    const reason = textOf(row.reason)
    const entry = {
      sessionId,
      kind,
      ticketId: textOf(row.ticketId) || null,
      chainId: textOf(row.chainId) || null,
      status,
      canResume: row.canResume === true,
      cancelMode,
      at: textOf(row.at) || textOf(d.at) || isoNow(),
      by: textOf(row.by) || textOf(d.by) || 'secretary',
    }
    if (reason !== '') entry.reason = reason.slice(0, 500)
    // 唤醒/重派结果戳（resume 反向回填；只增不改）
    for (const key of ['resumedAt', 'redispatchedAt', 'lostAt', 'closedAt']) {
      const value = textOf(row[key])
      if (value !== '') entry[key] = value
    }
    if (textOf(row.resumeAction) !== '') entry.resumeAction = textOf(row.resumeAction).slice(0, 120)
    if (textOf(row.lostReason) !== '') entry.lostReason = textOf(row.lostReason).slice(0, 500)
    return entry
  } catch {
    return undefined
  }
}

/** 登记是否仍待 resume 反向处理。 */
export function isSubagentEntryPending(entry) {
  return isObject(entry) && SUBAGENT_PENDING_RESUME_STATUSES.includes(textOf(entry.status))
}

/**
 * 读 `state.pauseState.subagents[]`（只读快照；非法 ⇒ []）。
 * @param {object} state
 * @returns {object[]}
 */
export function listPauseSubagents(state) {
  try {
    if (!isObject(state) || !isObject(state.pauseState)) return []
    const rows = Array.isArray(state.pauseState.subagents) ? state.pauseState.subagents : []
    const out = []
    for (const row of rows) {
      const normalized = normalizeSubagentEntry(row)
      if (normalized !== undefined) out.push(normalized)
    }
    return out
  } catch {
    return []
  }
}

/** 暂停登记 meta（pauseState 顶层字段；只增不改）。 */
function pauseStateMetaOf(doc, { scope, id, by, at, subagents }) {
  const previous = isObject(doc.pauseState) ? doc.pauseState : {}
  return {
    ...previous,
    mode: subagents === 'interrupt' ? 'interrupt' : 'keep',
    scope,
    id: id === '' ? null : id,
    by,
    at,
    degraded: previous.degraded === true,
    subagents: Array.isArray(previous.subagents) ? previous.subagents : [],
  }
}

/**
 * 把本次枚举/取消结果合并写入 `state.pauseState.subagents[]`：
 *  - 同 sessionId 以新登记为准（新一次暂停重新登记该会话的取消方式/状态）；
 *  - 上一轮「仍待 resume」但本次没枚举到的登记**保留**（避免丢反向恢复对象）；
 *  - 上一轮已 `resumed/redispatched/lost/closed` 的登记不保留（历史在事件里）。
 * @returns {{ok:true, entries:object[], changed:boolean}}
 */
function mergePauseStateSubagents(doc, entries, meta) {
  const previous = isObject(doc.pauseState) && Array.isArray(doc.pauseState.subagents) ? doc.pauseState.subagents : []
  const merged = []
  const seen = new Set()
  let changed = false
  for (const raw of Array.isArray(entries) ? entries : []) {
    const entry = normalizeSubagentEntry(raw, meta)
    if (entry === undefined || seen.has(entry.sessionId)) continue
    seen.add(entry.sessionId)
    merged.push(entry)
    changed = true
  }
  for (const raw of previous) {
    const entry = normalizeSubagentEntry(raw, meta)
    if (entry === undefined || seen.has(entry.sessionId)) continue
    if (!isSubagentEntryPending(entry)) continue
    seen.add(entry.sessionId)
    merged.push(entry)
  }
  doc.pauseState = { ...pauseStateMetaOf(doc, meta), subagents: merged }
  return { ok: true, entries: merged, changed }
}

/**
 * 纯枚举：暂停范围内与本链树相关的**会话候选**（host 据 liveness/status 再决定取消/记录 cold/idle）。
 *
 * 枚举口径（design ①：链 managerSessionId + state.managers 已注册环总管 + 各票 workerSessionId）：
 *  - 票：scope 内活跃票（queued/running/needs_you）的 `workerSessionId`（kind=worker）；
 *  - 链：`chain.managerSessionId` + `chain.managers[].sessionId`（未归档行；kind=manager）
 *        + 链内票的 `managerSessionId`（部分链路只落在票上）；
 *  - workspace scope：额外并入 `state.managers` 全部已注册行（链 scope/ticket scope 只取与链/票相关者）；
 *  - 已归档行（`archivedAt` 非空）不复活；同 sessionId 去重（kind 以先到为准）。
 *
 * @param {object} state
 * @param {{scope:'chain'|'ticket'|'workspace', id?:string, at?:string}} options
 * @returns {{ok:true, scope:string, at:string, targets:object[], tickets:object[], chains:object[]}
 *   | {ok:false, code:string, message:string, guidance?:string}}
 */
export function collectInterruptTargets(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'collectInterruptTargets: state must be an object')
    const o = isObject(options) ? options : {}
    const scope = textOf(o.scope)
    if (!PAUSE_SCOPES.includes(scope)) {
      return fail('invalid-scope', `collectInterruptTargets: scope must be one of ${PAUSE_SCOPES.join('|')}`)
    }
    const id = textOf(o.id)
    if ((scope === 'chain' || scope === 'ticket') && id === '') {
      return fail('id-required', `collectInterruptTargets: scope=${scope} 需要 id`)
    }
    const at = textOf(o.at) || isoNow()
    const targets = new Map()
    const tickets = []
    const chains = []
    const addTarget = (row) => {
      const sessionId = textOf(row === null || row === undefined ? '' : row.sessionId)
      if (sessionId === '') return
      if (targets.has(sessionId)) return
      const kind = SUBAGENT_KINDS.includes(textOf(row.kind)) ? textOf(row.kind) : 'worker'
      targets.set(sessionId, {
        sessionId,
        kind,
        ticketId: textOf(row.ticketId) || null,
        chainId: textOf(row.chainId) || null,
        ...(textOf(row.name) === '' ? {} : { name: textOf(row.name).slice(0, 120) }),
        // 枚举来源（host 据此决定 workspace 级 state.managers 冷行是否登记，避免 pauseState 膨胀）
        via: textOf(row.via) || 'ledger',
      })
    }
    const collectTicket = (ticket, chainId) => {
      if (!isObject(ticket)) return
      const status = fromTicketStatus(ticket.status)
      if (!PAUSE_ACTIVE_TICKET_STATUSES.includes(status)) return
      const ticketId = textOf(ticket.id)
      if (ticketId === '') return
      tickets.push({ id: ticketId, chainId: chainId === '' ? null : chainId, status, workerSessionId: textOf(ticket.workerSessionId) || null })
      if (textOf(ticket.workerSessionId) !== '') addTarget({ sessionId: ticket.workerSessionId, kind: 'worker', ticketId, chainId, via: 'ticket' })
      // 部分链路的总管只落在票上（旧账本）⇒ 也纳入枚举。
      if (textOf(ticket.managerSessionId) !== '') addTarget({ sessionId: ticket.managerSessionId, kind: 'manager', ticketId, chainId, via: 'ticket' })
    }
    const collectChain = (chain) => {
      if (!isObject(chain)) return
      const chainId = textOf(chain.id)
      chains.push({ id: chainId, status: fromChainStatus(chain) })
      if (textOf(chain.managerSessionId) !== '') {
        addTarget({ sessionId: chain.managerSessionId, kind: 'manager', chainId, name: textOf(chain.managerName), via: 'chain' })
      }
      const managerRows = Array.isArray(chain.managers) ? chain.managers : []
      for (const row of managerRows) {
        if (!isObject(row)) continue
        // 已归档环总管不复活（不 cancel / 不登记）。
        if (textOf(row.archivedAt) !== '') continue
        addTarget({ sessionId: row.sessionId, kind: 'manager', chainId, name: textOf(row.name), via: 'chain' })
      }
      for (const ticketId of chainTicketIdsOf(chain)) collectTicket(ticketOf(doc, ticketId), chainId)
    }
    if (scope === 'chain') {
      const chain = chainOf(doc, id)
      if (chain === undefined) return fail('chain-not-found', `collectInterruptTargets: unknown chain ${id}`)
      collectChain(chain)
    } else if (scope === 'ticket') {
      const ticket = ticketOf(doc, id)
      if (ticket === undefined) {
        if (chainOf(doc, id) !== undefined) {
          return fail('id-is-chain', `collectInterruptTargets: ${id} 是链号；scope=ticket 需要工单号`)
        }
        return fail('ticket-not-found', `collectInterruptTargets: unknown ticket ${id}`)
      }
      const chainId = textOf(ticket.chainId)
      const chain = chainId === '' ? undefined : chainOf(doc, chainId)
      if (chain !== undefined) {
        // 单票暂停也需纳入其所属链的**当前环总管**（唤回/反向恢复对象）。
        chains.push({ id: chainId, status: fromChainStatus(chain) })
        if (textOf(chain.managerSessionId) !== '') addTarget({ sessionId: chain.managerSessionId, kind: 'manager', chainId, via: 'chain' })
        for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
          if (!isObject(row) || textOf(row.archivedAt) !== '') continue
          addTarget({ sessionId: row.sessionId, kind: 'manager', chainId, name: textOf(row.name), via: 'chain' })
        }
      }
      collectTicket(ticket, chainId)
    } else {
      const allChainRows = Object.values(doc.chains).filter(isObject)
      // `workspace` 枚举只含**范围对象**——
      // 与 `pauseScope(state,{scope:'workspace'})` 同口径只展开活跃链（非 done/stopped）。
      // 终态链的总管不是 workspace 暂停/恢复对象：既不应 cancel，也不应按 cold 登记
      // （旧行为把终态链 managerSessionId 按 via='chain' 冷登记 ⇒ pauseState 膨胀 + resume lost[] 噪音）。
      // 链/票 scope 显式点名终态对象时仍如实枚举并记 cold（本修复只改 workspace 枚举）。
      const chainRows = allChainRows
        .filter((chain) => !isTerminalStatus(fromChainStatus(chain)))
        .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')) || String(left.id).localeCompare(String(right.id)))
      for (const chain of chainRows) collectChain(chain)
      const parentIds = chainParentTicketIdsOf(doc)
      // 排除集合用**全部**链（含终态链）：终态链的环票不是顶层票（与 pauseScope workspace 同口径）。
      const chainedTicketIds = new Set()
      for (const chain of allChainRows) for (const ticketId of chainTicketIdsOf(chain)) chainedTicketIds.add(ticketId)
      const ticketRows = Object.values(doc.tickets).filter(isObject)
        .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')) || String(left.id).localeCompare(String(right.id)))
      for (const ticket of ticketRows) {
        const ticketId = textOf(ticket.id)
        if (ticketId === '' || chainedTicketIds.has(ticketId) || parentIds.has(ticketId)) continue
        collectTicket(ticket, textOf(ticket.chainId))
      }
      // state.managers 已注册总管（本工作区账本内全部注册行；冷行由 host 如实记 cold）。
      for (const row of listManagersOf(doc)) {
        addTarget({ sessionId: row.sessionId, kind: 'manager', name: textOf(row.name), via: 'managers' })
      }
    }
    return { ok: true, scope, at, targets: [...targets.values()], tickets, chains }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 *`superagent_resume` 反向恢复计划的**范围过滤**
 * （纯函数；原逻辑内联在 index.js 的 `planSubagentResume`，为可单测/单点维护上移到本模块）。
 *
 * 口径（resume 只处理 `pauseState.subagents[]` 中仍待反向恢复的登记）：
 *  - `workspace`：全部待恢复登记；
 *  - `chain`：链归属=`id` 的登记 + 其环票上的登记；
 *  - `ticket`：票本体的登记 + **票所属链的链级总管登记**（`kind='manager'`、`ticketId=null`、
 *    `chainId=票所属链`）——：单票暂停时 `collectInterruptTargets` 会把链级总管一并取消/登记，
 * 恢复必须对称唤回，否则该总管登记滞留 interrupted 且不会被任何 resume 唤回；
 *  - 非法/未知 scope ⇒ 空数组（调用方 `resumeScope` 会另行返回 invalid-scope）。
 *
 * @param {object} state
 * @param {{scope:'chain'|'ticket'|'workspace', id?:string}} options
 * @returns {object[]} 待恢复登记（never throws）
 */
export function filterSubagentResumeEntries(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return []
    const o = isObject(options) ? options : {}
    const scope = textOf(o.scope)
    const id = textOf(o.id)
    const pending = listPauseSubagents(doc).filter((entry) => isSubagentEntryPending(entry) === true)
    if (scope === 'workspace') return pending
    if (scope === 'ticket') {
      const ticket = ticketOf(doc, id)
      const ticketChainId = isObject(ticket) ? textOf(ticket.chainId) : ''
      return pending.filter((entry) => {
        const entryTicketId = textOf(entry.ticketId)
        if (entryTicketId === id) return true
        // 随票暂停而被取消的链级总管（无票归属，链归属=票所属链）也纳入反向恢复。
        return textOf(entry.kind) === 'manager'
          && entryTicketId === ''
          && ticketChainId !== ''
          && textOf(entry.chainId) === ticketChainId
      })
    }
    if (scope === 'chain') {
      return pending.filter((entry) => {
        const entryTicketId = textOf(entry.ticketId)
        if (textOf(entry.chainId) === id) return true
        const ticket = entryTicketId === '' ? undefined : ticketOf(doc, entryTicketId)
        return isObject(ticket) && textOf(ticket.chainId) === id
      })
    }
    return []
  } catch {
    return []
  }
}

/** `state.managers` 只读归一（不 import managers.js 避免循环；与 managers.listManagers 同口径）。 */
function listManagersOf(state) {
  try {
    const rows = isObject(state) && Array.isArray(state.managers) ? state.managers : []
    const out = []
    const seen = new Set()
    for (const row of rows) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '' || seen.has(sessionId)) continue
      seen.add(sessionId)
      out.push({ sessionId, name: textOf(row.name) })
    }
    return out
  } catch {
    return []
  }
}

/**
 * 报告回放快照（design-card §C.4-2 边界冻结：暂停期报告先落 `pausedFreeze.report`，
 * resume 后由 flow core 重放，避免丢「完成/失败」语义）。体积受限，不塞整份执行者输出。
 *
 * @param {object} report
 * @returns {object|undefined}
 */
function sanitizeReportForReplay(report) {
  if (!isObject(report)) return undefined
  const out = {}
  try {
    for (const key of ['state', 'summary', 'question', 'blocked', 'overflows']) {
      if (typeof report[key] === 'string') out[key] = report[key].slice(0, 4000)
    }
    for (const key of ['files', 'tests', 'evidence', 'nextSteps', 'compliance']) {
      if (Array.isArray(report[key])) {
        out[key] = JSON.parse(JSON.stringify(report[key].slice(0, 20))).map((item) => {
          if (typeof item === 'string') return item.slice(0, 1000)
          if (isObject(item) && typeof item.output === 'string') {
            return { ...item, output: item.output.slice(0, 1000) }
          }
          return item
        })
      }
    }
  } catch {
    /* fail-soft：不可序列化字段丢弃 */
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * 写「在飞暂停请求」（不打断执行者；等下一个边界由 flow core 冻结）。
 *
 * @param {object} state
 * @param {object|string} ticketOrId
 * @param {{at?:string, by?:string, reason?:string, scope?:string, note?:string}} [options]
 * @returns {{ok:true, changed:boolean, ticket:object} | {ok:false, code:string, message:string}}
 */
export function requestTicketPause(state, ticketOrId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'requestTicketPause: state must be an object')
    const ticket = isObject(ticketOrId) && typeof ticketOrId.id === 'string' ? ticketOf(doc, ticketOrId.id) : ticketOf(doc, ticketOrId)
    if (ticket === undefined) return fail('ticket-not-found', `requestTicketPause: unknown ticket ${String(ticketOrId?.id ?? ticketOrId)}`)
    const o = isObject(options) ? options : {}
    const at = textOf(o.at) || isoNow()
    if (isObject(ticket.pauseRequested)) {
      return { ok: true, changed: false, ticket, alreadyRequested: true }
    }
    const status = fromTicketStatus(ticket.status)
    if (status !== 'running' && status !== 'queued') {
      return fail('ticket-not-in-flight', `requestTicketPause: ticket ${ticket.id} is ${status}, not in flight`)
    }
    ticket.pauseRequested = {
      at,
      by: textOf(o.by) || 'secretary',
      reason: textOf(o.reason) || PAUSE_REASON.USER,
      scope: textOf(o.scope) || 'chain',
      ...(textOf(o.note) === '' ? {} : { note: textOf(o.note).slice(0, 2000) }),
    }
    ticket.updatedAt = at
    doc.updatedAt = at
    return { ok: true, changed: true, ticket }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 立即把票置 paused（`pausedFrom=原逻辑状态`）；不动终态 done/abandoned（旧 stopped 读归一为 paused ⇒ 幂等）。
 *
 * @param {object} state
 * @param {object|string} ticketOrId
 * @param {{at?:string, by?:string, reason?:string, note?:string, resumeToReason?:string}} [options]
 * @returns {{ok:true, changed:boolean, from:string, ticket:object} | {ok:false, code:string, message:string}}
 */
export function pauseTicketNow(state, ticketOrId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'pauseTicketNow: state must be an object')
    const ticket = isObject(ticketOrId) && typeof ticketOrId.id === 'string' ? ticketOf(doc, ticketOrId.id) : ticketOf(doc, ticketOrId)
    if (ticket === undefined) return fail('ticket-not-found', `pauseTicketNow: unknown ticket ${String(ticketOrId?.id ?? ticketOrId)}`)
    const o = isObject(options) ? options : {}
    const at = textOf(o.at) || isoNow()
    const from = fromTicketStatus(ticket.status)
    if (isTerminalStatus(from)) return fail('ticket-terminal', `pauseTicketNow: ticket ${ticket.id} is ${from}, cannot pause`)
    if (from === 'paused') return { ok: true, changed: false, from, ticket }
    const patch = {
      pausedFrom: from,
      pausedAt: at,
      pausedBy: textOf(o.by) || 'secretary',
      pauseReason: PAUSE_REASON.USER,
      pauseAppliedAt: at,
    }
    if (from === 'needs_you') {
      patch.resumeToReason = textOf(o.resumeToReason) || textOf(ticket.needsYouReason) || NEEDS_YOU_REASON.UNKNOWN
    }
    const moved = transition(doc, ticket, 'paused', patch)
    if (moved === undefined || moved.ok === false) {
      return { ok: false, code: moved?.code ?? 'transition-failed', message: moved?.message ?? 'pause failed' }
    }
    delete ticket.pauseRequested
    doc.updatedAt = at
    return { ok: true, changed: true, from, ticket }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 边界冻结：把带 `pauseRequested` 的票置 paused（保留 result/attempts/review 证据），
 * 并把本次报告快照落 `ticket.flow.pausedFreeze`（resume 后回放）。
 *
 * @param {object} state
 * @param {object|string} ticketOrId
 * @param {{at?:string, by?:string, reportedTo?:string, reportedReason?:string, report?:object, source?:string}} [options]
 * @returns {{ok:true, frozen:boolean, from?:string, ticket?:object} | {ok:false, code:string, message:string}}
 */
export function freezePauseRequestedTicket(state, ticketOrId, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'freezePauseRequestedTicket: state must be an object')
    const ticket = isObject(ticketOrId) && typeof ticketOrId.id === 'string' ? ticketOf(doc, ticketOrId.id) : ticketOf(doc, ticketOrId)
    if (ticket === undefined) return fail('ticket-not-found', `freezePauseRequestedTicket: unknown ticket ${String(ticketOrId?.id ?? ticketOrId)}`)
    if (!isObject(ticket.pauseRequested)) return { ok: true, frozen: false, ticket }
    const o = isObject(options) ? options : {}
    const at = textOf(o.at) || isoNow()
    const from = fromTicketStatus(ticket.status)
    const request = { ...ticket.pauseRequested }
    const by = textOf(request.by) || textOf(o.by) || 'secretary'
    const patch = {
      pausedFrom: from,
      pausedAt: at,
      pausedBy: by,
      pauseReason: PAUSE_REASON.USER,
      pauseAppliedAt: at,
    }
    const moved = transition(doc, ticket, 'paused', patch)
    if (moved === undefined || moved.ok === false) {
      return { ok: false, code: moved?.code ?? 'transition-failed', message: moved?.message ?? 'freeze failed' }
    }
    delete ticket.pauseRequested
    const report = sanitizeReportForReplay(o.report)
    ticket.flow = {
      ...(isObject(ticket.flow) ? ticket.flow : {}),
      pausedFreeze: {
        at,
        by,
        from,
        requestedAt: textOf(request.at) || null,
        requestedScope: textOf(request.scope) || null,
        reportedTo: textOf(o.reportedTo) || 'progress',
        reportedReason: textOf(o.reportedReason) || null,
        source: textOf(o.source) || 'report',
        ...(report === undefined ? {} : { report }),
      },
    }
    ticket.updatedAt = at
    doc.updatedAt = at
    return { ok: true, frozen: true, from, ticket }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 暂停一个链及其活跃票（内部；pauseScope 复用）。
 * @param {{silentTerminal?:boolean}} [options] workspace 展开传 silentTerminal=true：
 * 终态链不逐条 push skipped，改由调用方收敛成一条 `{type:'chain',code:'chain-terminal',count:N}` 汇总行
 *   （早期版本 R2 B6：pause 返回降噪；chain/ticket scope 语义不变）。
 * @returns {{paused:boolean, overlaid:boolean, from:string}}
 */
function pauseOneChain(state, chain, ctx, out, options = {}) {
  const opts = isObject(options) ? options : {}
  const status = fromChainStatus(chain)
  if (isTerminalStatus(status)) {
    if (opts.silentTerminal === true) {
      out.terminalChainCount = (Number.isInteger(out.terminalChainCount) ? out.terminalChainCount : 0) + 1
      // 早期版本 R4：有界 ids 明细（≤ TERMINAL_CHAIN_IDS_CAP；count 仍全量；不破坏汇总行形状）。
      const ids = Array.isArray(out.terminalChainIds) ? out.terminalChainIds : []
      if (ids.length < TERMINAL_CHAIN_IDS_CAP && typeof chain.id === 'string' && chain.id !== '' && !ids.includes(chain.id)) {
        ids.push(chain.id)
      }
      out.terminalChainIds = ids
    } else {
      out.skipped.push({ id: chain.id, type: 'chain', code: 'chain-terminal' })
    }
    return { paused: false, overlaid: false, from: status }
  }
  if (status === 'paused') {
    // 已 paused（安装门/hold-next-ring/既有 user）：叠加记录，不覆盖原原因（design-card §C.3/C.6）。
    // workspace scope 对已暂停链只跳过（design-card §C.3：workspace 展开不含已 paused 的安装门/hold）。
    const alreadyUser = effectivePauseReasonOf(chain) === PAUSE_REASON.USER
    const writeOverlay = !alreadyUser && ctx.scope !== 'workspace'
    if (writeOverlay) {
      chain.pauseOverlay = {
        by: ctx.by,
        at: ctx.at,
        reason: PAUSE_REASON.USER,
        ...(ctx.note === '' ? {} : { note: ctx.note }),
      }
      chain.updatedAt = ctx.at
    }
    out.skipped.push({
      id: chain.id,
      type: 'chain',
      code: 'already-paused',
      ...(writeOverlay ? { overlay: true, effectiveReason: effectivePauseReasonOf(chain) } : {}),
    })
    return { paused: false, overlaid: writeOverlay, from: status }
  }
  // 早期环3 修复（REJECT B｜design-card §C.2 `resumeToReason`）：`pauseChain` 内部会
  // `delete chain.needsYouReason/needsYouAt` ⇒ 必须在调用前捕获原 reason（与票侧 `pauseTicketNow`
  // 的「先读再 transition」同口径），否则 resumeToReason 恒为 unknown、恢复后归因丢失。
  const priorNeedsYouReason = textOf(chain.needsYouReason)
  const paused = pauseChain(state, chain.id, PAUSE_REASON.USER, { at: ctx.at, by: ctx.by, note: ctx.note })
  if (paused === undefined || paused.ok === false) {
    out.skipped.push({ id: chain.id, type: 'chain', code: paused?.code ?? 'chain-pause-failed' })
    return { paused: false, overlaid: false, from: status }
  }
  // pausedFrom=needs_you 时记录恢复目标 reason（resumeChain 依赖）。
  if (status === 'needs_you' && textOf(chain.resumeToReason) === '') {
    chain.resumeToReason = priorNeedsYouReason || NEEDS_YOU_REASON.UNKNOWN
  }
  delete chain.pauseOverlay
  out.changed.chains.push({ id: chain.id, type: 'chain', from: status, pausedFrom: chain.pausedFrom ?? status, changed: paused.changed === true })
  for (const ticketId of chainTicketIdsOf(chain)) {
    const ticket = ticketOf(state, ticketId)
    if (ticket === undefined) continue
    pauseOneTicket(state, ticket, ctx, out, { silentTerminal: true })
  }
  return { paused: true, overlaid: false, from: status }
}

/**
 * 暂停一张票（内部）：在飞（running + 活跃执行者）⇒ 只打 pauseRequested；否则立即 paused。
 */
function pauseOneTicket(state, ticket, ctx, out, options = {}) {
  const opts = isObject(options) ? options : {}
  const status = fromTicketStatus(ticket.status)
  if (!PAUSE_ACTIVE_TICKET_STATUSES.includes(status)) {
    if (opts.silentTerminal !== true) out.skipped.push({ id: ticket.id, type: 'ticket', code: 'ticket-not-active' })
    return { mode: 'skipped', from: status }
  }
  if (status === 'paused') {
    const alreadyUser = effectivePauseReasonOf(ticket) === PAUSE_REASON.USER
    if (!alreadyUser) {
      ticket.pauseOverlay = { by: ctx.by, at: ctx.at, reason: PAUSE_REASON.USER, ...(ctx.note === '' ? {} : { note: ctx.note }) }
      ticket.updatedAt = ctx.at
    }
    out.skipped.push({ id: ticket.id, type: 'ticket', code: 'already-paused', ...(alreadyUser ? {} : { overlay: true }) })
    return { mode: 'skipped', from: status }
  }
  // 在飞执行者：不打断当前步，只打标记（design-card §C.4-1）。
  if (status === 'running' && ctx.hasActiveWorker(ticket) === true) {
    const requested = requestTicketPause(state, ticket, { at: ctx.at, by: ctx.by, reason: PAUSE_REASON.USER, scope: ctx.scope, note: ctx.note })
    if (requested.ok === false) {
      out.skipped.push({ id: ticket.id, type: 'ticket', code: requested.code ?? 'pause-request-failed' })
      return { mode: 'failed', from: status }
    }
    if (requested.changed === true) {
      out.requested.push({ id: ticket.id, type: 'ticket', from: status, mode: 'pause-requested' })
    } else {
      out.requested.push({ id: ticket.id, type: 'ticket', from: status, mode: 'pause-requested', unchanged: true })
    }
    return { mode: 'requested', from: status }
  }
  const paused = pauseTicketNow(state, ticket, { at: ctx.at, by: ctx.by })
  if (paused.ok === false) {
    out.skipped.push({ id: ticket.id, type: 'ticket', code: paused.code ?? 'pause-failed' })
    return { mode: 'failed', from: status }
  }
  out.changed.tickets.push({ id: ticket.id, type: 'ticket', from: status, pausedFrom: paused.from, mode: 'paused' })
  return { mode: 'paused', from: status }
}

/**
 * 统一暂停入口（原子：调用方一个 `withState` 事务内完成；本函数只改内存 state）。
 *
 * @param {object} state
 * @param {{scope:'chain'|'ticket'|'workspace', id?:string, reason?:string, note?:string,
 *   by?:string, at?:string, confirm?:string, hasActiveWorker?:(ticket:object)=>boolean,
 *   subagents?:'keep'|'interrupt', subagentEntries?:object[]}} options
 *   `subagents='interrupt'`：host 先枚举 `collectInterruptTargets` + 取消，再把枚举/取消结果作为
 *   `subagentEntries` 传入登记到 `state.pauseState.subagents[]`（取消不在这里做，保持纯函数）。
 * @returns {{ok:true, scope:string, changed:{chains:object[], tickets:object[]}, requested:object[],
 *   changedItems:object[], skipped:object[], by:string, at:string, reason:string,
 *   subagents?:{mode:string, entries:object[]}}
 *   | {ok:false, code:string, message:string, guidance?:string}}
 */
export function pauseScope(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'pauseScope: state must be an object')
    const o = isObject(options) ? options : {}
    const scope = textOf(o.scope)
    if (!PAUSE_SCOPES.includes(scope)) {
      return fail('invalid-scope', `pauseScope: scope must be one of ${PAUSE_SCOPES.join('|')}`, { guidance: 'scope ∈ chain|ticket|workspace' })
    }
    const subagents = textOf(o.subagents) || 'keep'
    if (!PAUSE_SUBAGENTS.includes(subagents)) {
      return fail('invalid-subagents', `pauseScope: subagents must be one of ${PAUSE_SUBAGENTS.join('|')}`, { guidance: 'subagents ∈ keep|interrupt' })
    }
    const confirm = textOf(o.confirm)
    if (scope === 'workspace' && confirm !== 'workspace') {
      return fail('confirm-required', "pauseScope: scope=workspace 需要显式 confirm:'workspace'（防误伤全部活跃任务）", {
        guidance: "重试并传 confirm:'workspace'",
      })
    }
    const id = textOf(o.id)
    if ((scope === 'chain' || scope === 'ticket') && id === '') {
      return fail('id-required', `pauseScope: scope=${scope} 需要 id`)
    }
    const at = textOf(o.at) || isoNow()
    const by = textOf(o.by) || 'secretary'
    const reason = textOf(o.reason) || PAUSE_REASON.USER
    const note = textOf(o.note).slice(0, 2000)
    const ctx = {
      at,
      by,
      reason,
      note,
      scope,
      hasActiveWorker: typeof o.hasActiveWorker === 'function' ? o.hasActiveWorker : () => false,
    }
    const out = {
      ok: true,
      scope,
      reason,
      by,
      at,
      changed: { chains: [], tickets: [] },
      requested: [],
      skipped: [],
    }
    if (scope === 'chain') {
      const chain = chainOf(doc, id)
      if (chain === undefined) return fail('chain-not-found', `pauseScope: unknown chain ${id}`)
      pauseOneChain(doc, chain, ctx, out)
    } else if (scope === 'ticket') {
      const ticket = ticketOf(doc, id)
      if (ticket === undefined) {
        if (chainOf(doc, id) !== undefined) {
          return fail('id-is-chain', `pauseScope: ${id} 是链号；scope=ticket 需要工单号（暂停整链用 scope=chain）`)
        }
        return fail('ticket-not-found', `pauseScope: unknown ticket ${id}`)
      }
      pauseOneTicket(doc, ticket, ctx, out, {})
    } else {
      // workspace：所有活跃链（已 paused 的链跳过/叠加）+ 非链父单的顶层活跃票。
      const chains = Object.values(doc.chains).filter(isObject)
        .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')) || String(left.id).localeCompare(String(right.id)))
      const chainedTicketIds = new Set()
      for (const chain of chains) for (const ticketId of chainTicketIdsOf(chain)) chainedTicketIds.add(ticketId)
      // 早期版本 R2 B6：workspace 展开的终态链**不逐条 push**（返回体降噪），
      // 收敛为一条汇总行 {type:'chain',code:'chain-terminal',count:N}（chain/ticket scope 仍逐条）。
      for (const chain of chains) pauseOneChain(doc, chain, ctx, out, { silentTerminal: true })
      if (Number.isInteger(out.terminalChainCount) && out.terminalChainCount > 0) {
        out.skipped.push({ type: 'chain', code: 'chain-terminal', count: out.terminalChainCount })
      }
      delete out.terminalChainCount
      // 早期版本 R4：终态链 id 明细（有界；无命中/空 id ⇒ 不出字段；超出上限截断但 count 仍全量）。
      if (!Array.isArray(out.terminalChainIds) || out.terminalChainIds.length === 0) {
        delete out.terminalChainIds
      } else {
        out.terminalChainIds = out.terminalChainIds.slice(0, TERMINAL_CHAIN_IDS_CAP)
      }
      const parentIds = chainParentTicketIdsOf(doc)
      const tickets = Object.values(doc.tickets).filter(isObject)
        .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')) || String(left.id).localeCompare(String(right.id)))
      for (const ticket of tickets) {
        const ticketId = textOf(ticket.id)
        if (ticketId === '' || chainedTicketIds.has(ticketId) || parentIds.has(ticketId)) continue
        const status = fromTicketStatus(ticket.status)
        if (!PAUSE_ACTIVE_TICKET_STATUSES.includes(status)) continue
        pauseOneTicket(doc, ticket, ctx, out, { silentTerminal: true })
      }
    }
    // 早期版本b R4：`subagents="interrupt"` ⇒ 登记 pauseState.subagents[]（待 host 取消后
    // 由 finalizePauseInterrupt 回填状态 + 立即冻结在飞票）。keep（缺省）不写 pauseState（行为不变）。
    if (subagents === 'interrupt') {
      const entries = Array.isArray(o.subagentEntries) ? o.subagentEntries : []
      const merged = mergePauseStateSubagents(doc, entries, { scope, id, by, at, subagents })
      doc.pauseState.degraded = false
      out.subagents = { mode: 'interrupt', entries: merged.entries }
    }
    // 统一 changedItems（design-card §C.1 返回 changed 明细；chains/tickets 分列 + items 汇总）。
    out.changedItems = [...out.changed.chains, ...out.changed.tickets]
    if (out.changedItems.length === 0 && out.requested.length === 0 && out.skipped.length === 0
      && (out.subagents === undefined || out.subagents.entries.length === 0)) {
      out.skipped.push({ id: id || null, type: scope === 'chain' ? 'chain' : 'ticket', code: 'nothing-to-pause' })
    }
    doc.updatedAt = at
    return out
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 取消完成后**回填** pause 登记 + 把「已取消完」的在飞票立即冻结（早期版本b R4）。
 *
 * 两阶段暂停的第二阶段（host 在 `pauseScope` 事务 + 真实 cancel 之后调用，独立 `withState` 事务）：
 *  - `state.pauseState.subagents[]` 中 `status='pending'` 的登记按 `results[]`（host 取消结果）回填：
 *    `interrupted`/`idle` ⇒ 取消（或本无在飞 turn）成功，保留会话身份可续；
 *    `degraded` ⇒ 取消抛错/不可取消（⛔ 不假报已停，票保持 pauseRequested 等边界冻结）；
 *    `cold` ⇒ 无 live 会话（票已在第一阶段立即冻结）；
 *  - `interrupted`/`idle` 且票仍 `running + pauseRequested` ⇒ `freezePauseRequestedTicket` 立即冻结
 *    （若期间报告已按边界冻结，则本步 no-op，不重复冻结、不丢报告快照）。
 *
 * @param {object} state
 * @param {{at?:string, results?:Array<{sessionId:string, status:string, cancelMode?:string,
 *   canResume?:boolean, reason?:string, at?:string}>}} options
 * @returns {{ok:true, at:string, frozen:object[], degraded:object[], closed:object[], entries:object[]}
 *   | {ok:false, code:string, message:string}}
 */
export function finalizePauseInterrupt(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'finalizePauseInterrupt: state must be an object')
    const o = isObject(options) ? options : {}
    const at = textOf(o.at) || isoNow()
    const results = new Map()
    for (const row of Array.isArray(o.results) ? o.results : []) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '') continue
      results.set(sessionId, row)
    }
    const entries = isObject(doc.pauseState) && Array.isArray(doc.pauseState.subagents) ? doc.pauseState.subagents : []
    const frozen = []
    const degraded = []
    const closed = []
    for (const entry of entries) {
      if (!isObject(entry) || textOf(entry.status) !== 'pending') continue
      const result = results.get(textOf(entry.sessionId))
      if (result === undefined) continue
      const status = SUBAGENT_STATUSES.includes(textOf(result.status)) ? textOf(result.status) : 'degraded'
      entry.status = status
      entry.cancelMode = textOf(result.cancelMode) || 'none'
      entry.canResume = result.canResume === true
      entry.at = textOf(result.at) || at
      if (textOf(result.reason) !== '') entry.reason = textOf(result.reason).slice(0, 500)
      if (status === 'interrupted' || status === 'idle') {
        const ticketId = textOf(entry.ticketId)
        const ticket = ticketId === '' ? undefined : ticketOf(doc, ticketId)
        if (ticket !== undefined && fromTicketStatus(ticket.status) === 'running' && hasPauseRequest(ticket)) {
          const frozenTicket = freezePauseRequestedTicket(doc, ticket, {
            at,
            by: 'pause-interrupt',
            reportedTo: 'progress',
            source: 'interrupt',
          })
          if (frozenTicket.ok === true && frozenTicket.frozen === true) {
            const from = frozenTicket.from ?? 'running'
            frozen.push({ id: ticket.id, type: 'ticket', from, pausedFrom: from, mode: 'interrupted' })
          }
        }
        continue
      }
      if (status === 'degraded') {
        degraded.push({
          sessionId: entry.sessionId,
          kind: entry.kind,
          ...(textOf(entry.ticketId) === '' ? {} : { ticketId: entry.ticketId }),
          ...(textOf(entry.chainId) === '' ? {} : { chainId: entry.chainId }),
          reason: textOf(entry.reason) || 'cancel-failed',
        })
        continue
      }
      closed.push({ sessionId: entry.sessionId, kind: entry.kind, status })
    }
    if (isObject(doc.pauseState)) {
      doc.pauseState.finalizedAt = at
      doc.pauseState.degraded = degraded.length > 0
      if (degraded.length > 0) doc.pauseState.degradedAt = at
    }
    doc.updatedAt = at
    return { ok: true, at, frozen, degraded, closed, entries: entries.map((entry) => ({ ...entry })) }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 早期版本 R3 P2-3：`needs_you`（**not-paused**）票被 resume 时的下一步指引。
 *
 * 背景（PLUGIN_BUG_OPT P2-3）：旧实现对这类票只回 `{code:'not-paused'}` 跳过 ⇒ 调用方以为 resume
 * 已处理/无事可做（静默 no-op）。实际 `needs_you` 需按 reason 走不同入口：
 *  - `failed` / `interrupted` / `memory-blocked` / `worker-lost` / `unknown` / `user-question`
 *    ⇒ `nextAction:'ticket_retry'`（`superagent_ticket_retry` 重派重试）；
 *  - `review-pending`（等总管审阅）⇒ `nextAction:'review_first'`（先审阅，⛔ 不要用 retry 绕过审阅）。
 *
 * 纯只读派生（不写 state）；未知/缺 reason 按可重试处理（`unknown` 也需人工先看报告再决定）。
 *
 * @param {object} ticket 账本原始票行
 * @returns {{needsYouReason:string, nextAction:string, guidance:string}}
 */
function needsYouResumeHintOf(ticket) {
  const reason = deriveTicketNeedsYouReason(ticket)
  const ticketId = textOf(ticket?.id)
  if (reason === NEEDS_YOU_REASON.REVIEW_PENDING) {
    return {
      needsYouReason: reason,
      nextAction: 'review_first',
      guidance: `票 ${ticketId} 为 needs_you（review-pending，等总管审阅）：resume 不推进该票；先由总管 superagent_review 审阅（approve/reject），⛔ 不要用 ticket_retry 绕过审阅。`,
    }
  }
  return {
    needsYouReason: reason,
    nextAction: 'ticket_retry',
    guidance: `票 ${ticketId} 为 needs_you（${reason}）：resume 不推进该票；先处理失败原因，再用 superagent_ticket_retry {id:"${ticketId}"} 重派重试。`,
  }
}

/**
 * 恢复一张票（内部）：按 `pausedFrom` 恢复；记录补推动作。
 * @returns {{changed:boolean, to?:string, action?:string}}
 */
function resumeOneTicket(state, ticket, ctx, out) {
  const status = fromTicketStatus(ticket.status)
  const at = ctx.at
  if (isTerminalStatus(status)) {
    out.blocked.push({ id: ticket.id, type: 'ticket', code: `ticket-${status}`, message: '终态不可 resume' })
    return { changed: false }
  }
  if (status !== 'paused') {
    if (isObject(ticket.pauseOverlay)) {
      delete ticket.pauseOverlay
      ticket.updatedAt = at
      out.skipped.push({ id: ticket.id, type: 'ticket', code: 'pause-overlay-cleared' })
      return { changed: false }
    }
    if (hasPauseRequest(ticket)) {
      // 冻结前 resume ⇒ 清 pauseRequested 即可（design-card §C.4-5：无需恢复状态）。
      delete ticket.pauseRequested
      ticket.updatedAt = at
      out.skipped.push({ id: ticket.id, type: 'ticket', code: 'pause-request-cleared' })
      return { changed: false }
    }
    // 早期版本 R3 P2-3：needs_you（未暂停）不是"没事可做"——带 nextAction/guidance 指明下一步
    // （failed 族 ⇒ ticket_retry；review-pending ⇒ review_first），不再静默 no-op。
    out.skipped.push({
      id: ticket.id,
      type: 'ticket',
      code: 'not-paused',
      ...(status === 'needs_you' ? needsYouResumeHintOf(ticket) : {}),
    })
    return { changed: false }
  }
  const reason = effectivePauseReasonOf(ticket)
  if (reason !== PAUSE_REASON.USER) {
    out.blocked.push({
      id: ticket.id,
      type: 'ticket',
      code: 'not-user-paused',
      reason,
      guidance: '该暂停原因非用户统一暂停（安装门/hold 等），请按对应入口恢复',
    })
    return { changed: false }
  }
  const from = textOf(ticket.pausedFrom) || 'running'
  const flow = isObject(ticket.flow) ? ticket.flow : {}
  const frozen = isObject(flow.pausedFreeze) ? flow.pausedFreeze : undefined
  const live = typeof ctx.isWorkerLive === 'function' ? ctx.isWorkerLive(ticket) === true : false
  let to = 'running'
  let action = 'none'
  if (from === 'queued') {
    to = 'queued'
    action = 'start-worker'
  } else if (from === 'needs_you') {
    to = 'needs_you'
  } else if (typeof ctx.redispatchTicketIds === 'object' && ctx.redispatchTicketIds !== null
    && typeof ctx.redispatchTicketIds.has === 'function' && ctx.redispatchTicketIds.has(ticket.id) === true) {
    // 早期版本b R4：interrupt 暂停时取消的 worker 会话已不可续
    // （已终止/不可寻址）⇒ 恢复时**按票重派**：paused → queued，由 host 触发 drain 派新执行者
    // （不重复派单靠 drain 的 queued/容量判据；本函数只置位 + 记 action）。
    to = 'queued'
    action = 'redispatch-worker'
  } else if (frozen !== undefined && textOf(frozen.reportedTo) !== '' && textOf(frozen.reportedTo) !== 'progress') {
    // 报告已落账但被暂停冻结 ⇒ 恢复后由 flow core 回放报告（完成/失败语义不丢）。
    to = 'running'
    action = 'replay-report'
  } else if (isReviewPending(ticket)) {
    // 已交付等总管审阅（worker 已结束）⇒ 恢复 running 并由调用方补投审阅（幂等）。
    to = 'running'
    action = 'review-handoff'
  } else if (live) {
    to = 'running'
  } else {
    to = 'needs_you'
    action = 'none'
  }
  const patch = {}
  if (to === 'needs_you') {
    // pausedFrom=needs_you ⇒ 按 resumeToReason 恢复原待处理原因；pausedFrom=running 且 worker 失联 ⇒ worker-lost。
    const resumeToReason = from === 'needs_you'
      ? (textOf(ticket.resumeToReason) || textOf(ticket.lastNeedsYouReason) || NEEDS_YOU_REASON.UNKNOWN)
      : NEEDS_YOU_REASON.WORKER_LOST
    patch.needsYouReason = resumeToReason
  }
  const moved = transition(state, ticket, to, patch)
  if (moved === undefined || moved.ok === false) {
    out.skipped.push({ id: ticket.id, type: 'ticket', code: moved?.code ?? 'resume-failed' })
    return { changed: false }
  }
  delete ticket.resumeToReason
  ticket.updatedAt = at
  out.changed.tickets.push({ id: ticket.id, type: 'ticket', from: 'paused', to, pausedFrom: from, action })
  if (action !== 'none') out.redispatch.push({ ticketId: ticket.id, action })
  return { changed: true, to, action }
}

/** 链恢复时同步恢复链内票：paused ⇒ 按 pausedFrom 恢复；running 但只带 pauseRequested ⇒ 清请求（冻结前 resume）。 */
function restoreChainTickets(state, chain, ctx, out) {
  for (const ticketId of chainTicketIdsOf(chain)) {
    const ticket = ticketOf(state, ticketId)
    if (ticket === undefined) continue
    if (fromTicketStatus(ticket.status) === 'paused') {
      resumeOneTicket(state, ticket, ctx, out)
    } else if (hasPauseRequest(ticket)) {
      delete ticket.pauseRequested
      ticket.updatedAt = ctx.at
      out.skipped.push({ id: ticket.id, type: 'ticket', code: 'pause-request-cleared' })
    }
  }
}

/** 恢复一个链（内部）：按 pausedFrom 恢复链 + 链内 user-paused 票。 */
function resumeOneChain(state, chain, ctx, out) {
  const status = fromChainStatus(chain)
  const at = ctx.at
  if (isTerminalStatus(status)) {
    out.blocked.push({ id: chain.id, type: 'chain', code: `chain-${status}`, message: '终态不可 resume' })
    return { changed: false }
  }
  const gatePending = isObject(chain.installGate) && textOf(chain.installGate.state) === 'pending'
  if (status !== 'paused') {
    if (isObject(chain.pauseOverlay)) {
      delete chain.pauseOverlay
      chain.updatedAt = at
      // `status` 透出（logical 状态）：调用方（resumeScope hook）据此判断「非 paused 的活跃链」
      // 需按旧 chain_start 语义补推一次（design-card §C.1 行为不回归）。
      out.skipped.push({ id: chain.id, type: 'chain', code: 'pause-overlay-cleared', status })
      return { changed: false }
    }
    // `status` 透出（同上）：hook 层对 queued/running 的非 paused 链做旧语义补推。
    out.skipped.push({ id: chain.id, type: 'chain', code: 'not-paused', status })
    return { changed: false }
  }
  const reason = effectivePauseReasonOf(chain)
  if (gatePending || reason === 'install-gate') {
    if (ctx.installApproval === undefined) {
      out.blocked.push({
        id: chain.id,
        type: 'chain',
        code: 'install-approval-required',
        reason: 'install-gate',
        guidance: `安装门 pending：普通 resume 不绕过批准。用户批准安装+重启后调用 superagent_chain_start({id:"${chain.id}", installApproval:{by,note}}) 恢复。`,
      })
      return { changed: false }
    }
    const resumed = resumeChainGuarded(state, chain.id, { installApproval: ctx.installApproval, by: ctx.by, at })
    if (resumed === undefined || resumed.ok === false) {
      out.blocked.push({ id: chain.id, type: 'chain', code: resumed?.code ?? 'resume-failed', reason: 'install-gate' })
      return { changed: false }
    }
    out.changed.chains.push({ id: chain.id, type: 'chain', from: 'paused', to: textOf(resumed.chain?.status) || 'running', pausedFrom: 'paused', gateCleared: resumed.gateCleared === true })
    restoreChainTickets(state, chain, ctx, out)
    return { changed: true, to: textOf(resumed.chain?.status) || 'running' }
  }
  if (reason !== PAUSE_REASON.USER) {
    if (isObject(chain.pauseOverlay)) {
      delete chain.pauseOverlay
      chain.updatedAt = at
      out.skipped.push({ id: chain.id, type: 'chain', code: 'pause-overlay-cleared', effectiveReason: reason })
      return { changed: false }
    }
    // `chain_start` 兼容路径（allowDesignPauseReasons=true）可放行 hold-next-ring/旧设计原因；
    // 安装门仍走上面的 gate 分支（⛔ 永不普通放行）。`superagent_resume` 不带该开关 ⇒ blocked。
    if (ctx.allowDesignPauseReasons !== true) {
      out.blocked.push({
        id: chain.id,
        type: 'chain',
        code: 'not-user-paused',
        reason,
        guidance: reason === 'hold-next-ring'
          ? `链处于 hold-next-ring（待秘书放行）：用 superagent_chain_start({id:"${chain.id}"}) 放行`
          : `链暂停原因=${reason}（非用户统一暂停）；按对应入口恢复（安装门用 chain_start({installApproval})）`,
      })
      return { changed: false }
    }
    out.skipped.push({ id: chain.id, type: 'chain', code: 'design-pause-released', reason })
  }
  const pausedFrom = textOf(chain.pausedFrom) || 'running'
  if (textOf(chain.resumeToReason) === '' && pausedFrom === 'needs_you') {
    chain.resumeToReason = textOf(chain.needsYouReason) || NEEDS_YOU_REASON.UNKNOWN
  }
  const resumed = resumeChain(state, chain.id)
  if (resumed === undefined || resumed.ok === false) {
    out.blocked.push({ id: chain.id, type: 'chain', code: resumed?.code ?? 'resume-failed' })
    return { changed: false }
  }
  if (resumed.changed !== true) {
    out.skipped.push({ id: chain.id, type: 'chain', code: 'not-paused' })
    return { changed: false }
  }
  const to = textOf(resumed.chain?.status) || pausedFrom
  out.changed.chains.push({ id: chain.id, type: 'chain', from: 'paused', to, pausedFrom })
  restoreChainTickets(state, chain, ctx, out)
  return { changed: true, to }
}

/**
 * 统一恢复入口（原子：调用方一个 `withState` 事务内完成；本函数只改内存 state）。
 *
 * 早期版本b R4：额外接受 `subagentResume`（host 读 `pauseState.subagents[]` + 探测会话存活后
 * 给出的反向恢复计划）——
 *  - `redispatchTicketIds`：原 worker 会话不可续的票 ⇒ 恢复时置 queued（`redispatch-worker`，由 host drain 重派）；
 *  - `entries[{sessionId, outcome:'resume-session'|'redispatch'|'lost'|'closed', reason?, action?}]`：
 * 回填 `pauseState.subagents[].status`（resuming/redispatched/lost/closed），供唤醒失败后最终落 lost。
 *
 * @param {object} state
 * @param {{scope:'chain'|'ticket'|'workspace', id?:string, note?:string, by?:string, at?:string,
 *   installApproval?:object, isWorkerLive?:(ticket:object)=>boolean, subagentResume?:object}} options
 * @returns {{ok:true, scope:string, changed:{chains:object[], tickets:object[]}, changedItems:object[],
 *   redispatch:object[], skipped:object[], blocked:object[], by:string, at:string,
 *   subagents?:{entries:object[]}}
 *   | {ok:false, code:string, message:string}}
 */
export function resumeScope(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'resumeScope: state must be an object')
    const o = isObject(options) ? options : {}
    const scope = textOf(o.scope)
    if (!PAUSE_SCOPES.includes(scope)) {
      return fail('invalid-scope', `resumeScope: scope must be one of ${PAUSE_SCOPES.join('|')}`, { guidance: 'scope ∈ chain|ticket|workspace' })
    }
    const id = textOf(o.id)
    if ((scope === 'chain' || scope === 'ticket') && id === '') {
      return fail('id-required', `resumeScope: scope=${scope} 需要 id`)
    }
    const at = textOf(o.at) || isoNow()
    const subagentResume = isObject(o.subagentResume) ? o.subagentResume : undefined
    const redispatchTicketIds = new Set(
      Array.isArray(subagentResume?.redispatchTicketIds)
        ? subagentResume.redispatchTicketIds.filter((ticketId) => typeof ticketId === 'string' && ticketId !== '')
        : [],
    )
    const ctx = {
      at,
      by: textOf(o.by) || 'secretary',
      note: textOf(o.note).slice(0, 2000),
      installApproval: isObject(o.installApproval) ? o.installApproval : undefined,
      allowDesignPauseReasons: o.allowDesignPauseReasons === true,
      isWorkerLive: typeof o.isWorkerLive === 'function' ? o.isWorkerLive : () => false,
      redispatchTicketIds,
    }
    const out = {
      ok: true,
      scope,
      by: ctx.by,
      at,
      changed: { chains: [], tickets: [] },
      redispatch: [],
      skipped: [],
      blocked: [],
    }
    if (scope === 'chain') {
      const chain = chainOf(doc, id)
      if (chain === undefined) return fail('chain-not-found', `resumeScope: unknown chain ${id}`)
      resumeOneChain(doc, chain, ctx, out)
    } else if (scope === 'ticket') {
      const ticket = ticketOf(doc, id)
      if (ticket === undefined) {
        if (chainOf(doc, id) !== undefined) {
          return fail('id-is-chain', `resumeScope: ${id} 是链号；scope=ticket 需要工单号（恢复整链用 scope=chain）`)
        }
        return fail('ticket-not-found', `resumeScope: unknown ticket ${id}`)
      }
      resumeOneTicket(doc, ticket, ctx, out)
    } else {
      // workspace resume：**只枚举暂停对象**（非暂停/终态对象静默跳过，避免 blocked 噪音）；
      // paused 的安装门/hold 链进 blocked（不绕过），user-paused 链/票恢复。
      const chains = Object.values(doc.chains).filter(isObject)
        .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')) || String(left.id).localeCompare(String(right.id)))
      for (const chain of chains) {
        if (fromChainStatus(chain) !== 'paused' && !isObject(chain.pauseOverlay)) continue
        resumeOneChain(doc, chain, ctx, out)
      }
      // 顶层/链内 user-paused 票（链恢复已处理链内票；此处兜底单票暂停 + 顶层票）。
      const tickets = Object.values(doc.tickets).filter(isObject)
        .sort((left, right) => String(left.createdAt ?? '').localeCompare(String(right.createdAt ?? '')) || String(left.id).localeCompare(String(right.id)))
      for (const ticket of tickets) {
        const status = fromTicketStatus(ticket.status)
        const wants = status === 'paused' || isObject(ticket.pauseOverlay) || hasPauseRequest(ticket)
        if (!wants) continue
        resumeOneTicket(state, ticket, ctx, out)
      }
    }
    // 早期版本b R4：回填子代理反向恢复计划（resuming/redispatched/lost/closed；唤醒结果由
    // finalizeSubagentResume 二次回填）。只更新计划里点名的 sessionId ⇒ 不误伤它范围/它轮登记。
    if (subagentResume !== undefined) {
      const planned = new Map()
      for (const row of Array.isArray(subagentResume.entries) ? subagentResume.entries : []) {
        if (!isObject(row)) continue
        const sessionId = textOf(row.sessionId)
        if (sessionId !== '') planned.set(sessionId, row)
      }
      const entries = isObject(doc.pauseState) && Array.isArray(doc.pauseState.subagents) ? doc.pauseState.subagents : []
      const updated = []
      for (const entry of entries) {
        if (!isObject(entry)) continue
        const plan = planned.get(textOf(entry.sessionId))
        if (plan === undefined) continue
        const outcome = textOf(plan.outcome)
        const action = textOf(plan.action) || outcome
        if (outcome === 'resume-session') {
          entry.status = 'resuming'
          entry.canResume = true
          entry.resumeAction = action.slice(0, 120)
        } else if (outcome === 'redispatch') {
          entry.status = 'redispatched'
          entry.redispatchedAt = at
          entry.resumeAction = 'redispatch'
        } else if (outcome === 'lost') {
          entry.status = 'lost'
          entry.lostAt = at
          entry.lostReason = (textOf(plan.reason) || 'unresumable').slice(0, 500)
          entry.canResume = false
          entry.resumeAction = action.slice(0, 120)
        } else {
          entry.status = 'closed'
          entry.closedAt = at
          entry.resumeAction = (textOf(plan.reason) || 'closed').slice(0, 120)
        }
        updated.push({ ...entry })
      }
      out.subagents = { entries: updated }
    }
    out.changedItems = [...out.changed.chains, ...out.changed.tickets]
    if (out.changedItems.length === 0 && out.blocked.length === 0 && out.skipped.length === 0
      && (out.subagents === undefined || out.subagents.entries.length === 0)) {
      out.skipped.push({ id: id || null, type: scope === 'chain' ? 'chain' : 'ticket', code: 'nothing-to-resume' })
    }
    doc.updatedAt = at
    return out
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 唤醒阶段**二次回填**：把 `resuming` 登记落为 `resumed`（原会话续跑成功）或 `lost`（唤醒失败）。
 * 若唤醒失败的登记带 `ticketId` 且票仍 running ⇒ 票置 `needs_you(worker-lost)`（与 pause-core 既有
 * resume 失联口径一致，⛔ 不留"running 但没人跑"的幽灵票）；调用方在一个 `withState` 事务内调用。
 *
 * @param {object} state
 * @param {{at?:string, outcomes?:Array<{sessionId:string, status:'resumed'|'lost'|'redispatched', action?:string,
 *   reason?:string}>}} options
 * @returns {{ok:true, at:string, resumed:object[], lost:object[], redispatched:object[]}
 *   | {ok:false, code:string, message:string}}
 */
export function finalizeSubagentResume(state, options = {}) {
  try {
    const doc = ensureState(state)
    if (doc === undefined) return fail('invalid-state', 'finalizeSubagentResume: state must be an object')
    const o = isObject(options) ? options : {}
    const at = textOf(o.at) || isoNow()
    const outcomes = new Map()
    for (const row of Array.isArray(o.outcomes) ? o.outcomes : []) {
      if (!isObject(row)) continue
      const sessionId = textOf(row.sessionId)
      if (sessionId === '') continue
      outcomes.set(sessionId, row)
    }
    const entries = isObject(doc.pauseState) && Array.isArray(doc.pauseState.subagents) ? doc.pauseState.subagents : []
    const resumed = []
    const lost = []
    // 早期版本 D2-R1：方案 A 冷唤醒失败 ⇒ 回退按票重派 —— 该登记落
    // `redispatched`（不是 lost：票已按 redispatch 口径 queued、由调用方 drain 派新 attempt），与票状态一致。
    const redispatched = []
    for (const entry of entries) {
      if (!isObject(entry) || textOf(entry.status) !== 'resuming') continue
      const outcome = outcomes.get(textOf(entry.sessionId))
      if (outcome === undefined) continue
      if (textOf(outcome.status) === 'redispatched') {
        entry.status = 'redispatched'
        entry.redispatchedAt = at
        entry.resumeAction = 'redispatch'
        redispatched.push({ sessionId: entry.sessionId, kind: entry.kind, ...(textOf(entry.ticketId) === '' ? {} : { ticketId: entry.ticketId }), ...(textOf(entry.chainId) === '' ? {} : { chainId: entry.chainId }), action: 'redispatch' })
        continue
      }
      const status = textOf(outcome.status) === 'resumed' ? 'resumed' : 'lost'
      entry.resumeAction = (textOf(outcome.action) || entry.resumeAction || status).slice(0, 120)
      if (status === 'resumed') {
        entry.status = 'resumed'
        entry.resumedAt = at
        resumed.push({ sessionId: entry.sessionId, kind: entry.kind, ...(textOf(entry.ticketId) === '' ? {} : { ticketId: entry.ticketId }), ...(textOf(entry.chainId) === '' ? {} : { chainId: entry.chainId }) })
        continue
      }
      entry.status = 'lost'
      entry.lostAt = at
      entry.lostReason = (textOf(outcome.reason) || 'wake-failed').slice(0, 500)
      entry.canResume = false
      const ticketId = textOf(entry.ticketId)
      const ticket = ticketId === '' ? undefined : ticketOf(doc, ticketId)
      let ticketParked = false
      if (ticket !== undefined && fromTicketStatus(ticket.status) === 'running') {
        const moved = transition(doc, ticket, 'needs_you', { needsYouReason: NEEDS_YOU_REASON.WORKER_LOST })
        ticketParked = !(moved === undefined || moved.ok === false)
      }
      lost.push({
        sessionId: entry.sessionId,
        kind: entry.kind,
        ...(ticketId === '' ? {} : { ticketId }),
        ...(textOf(entry.chainId) === '' ? {} : { chainId: entry.chainId }),
        reason: entry.lostReason,
        ...(ticketParked ? { ticket: { id: ticketId, status: 'needs_you', needsYouReason: NEEDS_YOU_REASON.WORKER_LOST } } : {}),
      })
    }
    doc.updatedAt = at
    return { ok: true, at, resumed, lost, redispatched }
  } catch (error) {
    return fail('internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 只读汇总（状态/工具/看板诊断用；不写 state）。
 * @returns {{chains:number, tickets:number, requested:number, byReason:object}}
 */
function pauseSummaryOf(state) {
  const out = { chains: 0, tickets: 0, requested: 0, byReason: {} }
  try {
    if (!isObject(state)) return out
    for (const row of Object.values(isObject(state.chains) ? state.chains : {})) {
      if (!isObject(row)) continue
      const reason = effectivePauseReasonOf(row)
      if (reason === '') continue
      out.chains += 1
      out.byReason[reason] = (out.byReason[reason] ?? 0) + 1
    }
    for (const row of Object.values(isObject(state.tickets) ? state.tickets : {})) {
      if (!isObject(row)) continue
      if (hasPauseRequest(row)) out.requested += 1
      const reason = effectivePauseReasonOf(row)
      if (reason === '') continue
      out.tickets += 1
      out.byReason[reason] = (out.byReason[reason] ?? 0) + 1
    }
    return out
  } catch {
    return out
  }
}
