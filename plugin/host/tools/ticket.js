// plugin/host/tools/ticket.js — ticket 族（create/list/show/wait/stop/retry/abandon/note）+ review 归一 helper
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （1211–1862、5701–6120），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { ABANDON_ACTIONS, abandonAuditGateOf, abandonFaceForbiddenOf, isScopeObject } from './scope-helpers.js'
import { LIMITS, RETRYABLE_STATUS, ToolFailure, enumArg, fail, intArg, plain, sessionIdOf, stringArg } from './args.js'
import { TICKET_LIST_COMPACT_LIMITS, apiOf, asTicket, compactTicketListRow, describeTicketCreateNext, requireTicket, ticketStatusValues, ticketSummary } from './views.js'
import { TRIM_TOOL_OUTPUT_DIR, trimToolOutput } from './output.js'
import { appendContextEvent, contextRefsInputOf, contextRefsRejectPayload, deliveryClassParamOf, scopeConfirmGateOf, scopeConfirmRequiredPayload } from './context-helpers.js'
import { collectManagerNamingInputOf, managerNameErrorPayloadOf, managerRecoveryOf, managerRotationOfWorkspace, managerTicketCreateRouteErrorOf } from './manager-name.js'
import { fireHook } from './hook-state.js'
import { appendEvent, readState, resolveWorkspace, withState } from '../storage.js'
import { SUPERAGENT_DIR } from '../workspace-root.js'
import { join } from 'node:path'
import * as tickets from '../tickets.js'
import * as contextRefs from '../context-refs.js'
import * as contextInject from '../context-inject.js'
import { fromChainStatus, fromTicketStatus, isReviewPending, isTerminalEquivalentTicket, normalizeTicket, queuedMarkerProjectionOf } from '../status-normalize.js'
import { CHAIN_RING_STOP_CONFIRM, chainRingStopGuardOf } from '../chain-ring-guard.js'
import { TEXT_REPORT_LIMITS } from '../worker-text-report.js'
import { needsAttentionOf } from '../needs-attention.js'
import { noticesViewOf } from '../notices.js'
import * as followups from '../chain-followups.js'
import { isValidAgentName } from '../manager-rotation.js'
import { resolveManagerNameForCreate } from '../manager-naming.js'
import { readWorkspaceSettings } from '../runtime-config.js'
// G5：无链任务取消 —— 判据单一来源（纯函数/零 IO/永不抛；只产出软警告视图，⛔ 不拒绝建票）。
import { chainRequiredAuditOf, chainRequiredOf, chainRequiredRejectPayloadOf, chainRequiredWarningOf } from '../chain-required.js'

async function ticketCreate(ctx, args, exec, face, guard) {
  const workspace = resolveWorkspace(ctx, exec)
  const title = stringArg(args, 'title', { required: true, max: LIMITS.title })
  const task = stringArg(args, 'task', { required: true, max: LIMITS.task })
  const verbatim = stringArg(args, 'verbatim', { max: LIMITS.verbatim, fallback: task })
  const delivery = stringArg(args, 'delivery', { max: LIMITS.delivery, fallback: '' }) || null
  // 环 10：显式票类型（类A/B/C）；缺省不写字段（读侧缺省类A，旧票形状不变）。
  // 显式非法值 ⇒ 结构化拒绝（⛔ 不静默当类A；执行者面没有本工具 ⇒ 执行者不得自标）。
  const deliveryClassCheck = deliveryClassParamOf(args?.deliveryClass)
  if (deliveryClassCheck.ok !== true) return deliveryClassCheck
  const deliveryClass = deliveryClassCheck.value
  // 早期版本两级派单：新增 route='manager'（秘书→总管的排链工单，
  // 复用现有 ticket 工具，用户裁 4）。**默认仍是 executor**（现状行为；工单队列仍是执行者载体）——
  // 任务卡里写的"默认 self"与现有实现/设计稿 §3.0 冲突，按现状保留并在交付报告注明。
  const route = enumArg(args, 'route', ['self', 'executor', 'manager'], { fallback: 'executor' })
  // 仅 route='manager' 用：指定总管名（并行链 manager-<链号>）。
  // 早期版本 A3/7 [E1-1]：缺省必须是**空**（⛔ 不再 fallback 到默认名 `manager`；缺名门见下）。
  let managerName = stringArg(args, 'manager', { max: LIMITS.manager, fallback: '' })
  // 总管面建票只 route=executor；route=manager/self 代码拒绝（先于落账）。
  const routeError = managerTicketCreateRouteErrorOf(guard !== null && typeof guard === 'object' && guard.managerRouteGate === true, route)
  if (routeError !== undefined) return routeError
  const originSessionId = sessionIdOf(exec)
  // -------------------------------------------------------------------------
  // G5（取消无链任务，2026-12-02 用户明话「不搞无链任务了，干脆一环链也可以啊」）：
  // **落票前**按单一来源判据算**一次**「是否应走链」——命中且非白名单 ⇒ 照旧落票（软警告，⛔ 不拒绝）。
  // 同一份判据结果供：① 审计增量字段；② 返回体 `warning` 键（命中才加，不命中不加 ⇒ 旧返回体逐字一致）。
  // 判据只增返回字段；⛔ 不改票字段/state/schema，⛔ 不新增事件 kind，⛔ 不改工具名/参数。
  // 白名单（代码级事实）= 内部路径（`internalOrigin`/`face='internal'`/已声明内部模块）/ 任务链入口 / 已在链内。
  // ⚠️ 判据只看 route/face（本入口无 chainId 概念）：`createTicket` 会把 null 当缺省，读票上 chainId 不可靠。
  // -------------------------------------------------------------------------
  const chainRequired = chainRequiredOf({ route, face: typeof face === 'string' ? face : '' })
  // 早期版本 R1（环＝监控锚点；用户原话「需要先有环，但这属于强制总管填插件内容而已（保证插件可以监控到）」）：
  // **顶层 executor ＝ 无环派执行者 ⇒ 硬拒绝**（插件盯不到 worker）。拒绝在**落票前**返回（零落票/零事件/零 hook），
  // 复用 `ticket/chain-required` 码；顶层 self 仍只软警告。⛔ 不看环数（建链不预设环数）。
  const chainRequiredReject = chainRequiredRejectPayloadOf(chainRequired, { workspace })
  if (chainRequiredReject !== undefined) return chainRequiredReject
  // -------------------------------------------------------------------------
  // 早期环 T：两道创建前门禁（全部**先于落票/事件/hook**，零写入）：
  //  ① contextRefs 存在性校验（`context/missing`；相对路径优先按 taskContextRoot 解析、回退工作区根）；
  //  ② 无活动 scope 绑定的创建确认门（`scope-confirm-required`；显式 confirmSkipScope 才放行 + 审计）。
  // route=self（本会话自办小活）不在 Q12 范围（只约束 manager/executor 派发）。
  // -------------------------------------------------------------------------
  const contextChecked = await contextRefsInputOf(workspace, args?.contextRefs, { field: 'contextRefs' })
  if (contextChecked.ok !== true) return contextRefsRejectPayload(workspace, contextChecked, { tool: 'ticket_create', route })
  const skipScopeGate = (route === 'manager' || route === 'executor') ? await scopeConfirmGateOf(workspace, args) : { required: false, confirmed: false }
  if (skipScopeGate.invalid === true) {
    return { ok: false, code: 'superagent/invalid-args', message: '`confirmSkipScope` must be a boolean（确认跳过 scope 用 true；缺省=false 需确认）', workspace, ledgerUnchanged: true }
  }
  if (skipScopeGate.rejected !== undefined) {
    return { ...scopeConfirmRequiredPayload(workspace, skipScopeGate, { tool: 'ticket_create', route }), ...skipScopeGate.rejected, workspace, ledgerUnchanged: true }
  }
  if (skipScopeGate.required === true && skipScopeGate.confirmed !== true) {
    return scopeConfirmRequiredPayload(workspace, skipScopeGate, { tool: 'ticket_create', route })
  }
  // 早期版本 A3/7 [E1-1/E1-2]：route=manager 缺名门 —— **先于落票/事件/hook**（零落票、零 hook）：
  //   - per-ticket ⇒ `manager-name-required`（必须传 manager 名；不猜默认名）+ nextActions；
  //   - per-chain/reuse ⇒ 解析本区已注册且存活（未归档）总管，解析到则回填其名；解析不到/多候选 ⇒ 结构化错误+nextActions。
  let managerResolution
  if (route === 'manager') {
    const rotation = await managerRotationOfWorkspace(workspace)
    let namingInput = {}
    if (managerName === '') namingInput = await collectManagerNamingInputOf(ctx, workspace, exec)
    const plan = resolveManagerNameForCreate({ ...namingInput, rotation, explicitName: managerName })
    if (plan.ok !== true) return managerNameErrorPayloadOf(plan, workspace)
    managerName = plan.managerName
    managerResolution = plan
  }
  const created = await withState(workspace, (state) => {
    const create = apiOf(tickets, ['createTicket', 'create'])
    const ticket = asTicket(create(state, {
      title,
      verbatim,
      task,
      delivery,
      route,
      originSessionId,
      workspaceRoot: workspace,
      // 环 10：显式票类型落票（缺省不写字段 ⇒ 类A；执行者面无本工具 ⇒ 不得自标）。
      ...(deliveryClass !== '' ? { deliveryClass } : {}),
      // 早期环 T：contextRefs 原始声明 + 解析后绝对路径/字节/行数（任务卡注入用）。
      ...(contextChecked.refs.length > 0 ? { contextRefs: contextChecked.refs } : {}),
      ...(contextChecked.entries.length > 0 ? { contextRefsResolved: contextChecked.entries } : {}),
    }))
    // createTicket 只认固定字段白名单 ⇒ 总管名在 state 里就地补写（工单对象随 plain() 一起回给模型）。
    if (managerName !== '' && ticket !== null && typeof ticket === 'object') {
      ticket.managerName = managerName
      ticket.updatedAt = new Date().toISOString()
    }
    return ticket
  })
  const ticket = plain(created)
  // G5：审计复用既有 `ticket/create`（⛔ 不新增事件 kind），只在命软警告时**只增** chainRequired 字段。
  // ⚠️ 用**落票前算出的同一份判据**（`chainRequired`）：审计与返回体同源，⛔ 不重复推导（防两处口径漂移）。
  await appendEvent(workspace, { kind: 'ticket/create', ticketId: ticket.id, route, originSessionId, ...(managerName !== '' ? { managerName } : {}), ...(deliveryClass !== '' ? { deliveryClass } : {}), ...(contextChecked.refs.length > 0 ? { contextRefCount: contextChecked.refs.length } : {}), ...chainRequiredAuditOf(chainRequired) })
  // 早期环 T [Q18]：contextRefs 校验通过审计（含 refs 计数 + 解析 root；看板可见）。
  if (contextChecked.refs.length > 0) {
    await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.VALIDATED, contextRefs.contextEventPayload({
      kind: contextRefs.CONTEXT_REF_EVENTS.VALIDATED,
      refs: contextChecked.refs,
      entries: contextChecked.entries,
      workspace,
      taskContextRoot: contextChecked.taskContextRoot,
      ticketId: ticket.id,
      refIds: contextChecked.entries.map((row) => row.absolutePath),
      source: 'ticket_create',
    }))
  }
  // 早期环 T [Q12]：显式确认跳过 scope 的审计在**拿到票号后**落 `scope/skip-confirmed`
  // （链/票号 + 调用方 session + 理由；看板可见，⛔ 不静默）。
  if (skipScopeGate.required === true && skipScopeGate.confirmed === true) {
    await fireHook('scopeSkipConfirmed', {
      workspace,
      tool: 'ticket_create',
      route,
      ticketId: ticket.id,
      callerSessionId: originSessionId ?? null,
      reason: typeof skipScopeGate.reason === 'string' ? skipScopeGate.reason : '',
      activity: skipScopeGate.activity ?? null,
    })
  }
  // 早期版本 F6 环3：建票入口 ctx 注入（**fail-soft：任何失败都不阻断建票**）。
  //  - 返回体 additive `contextInjection`/`contextBudget`（未寻址 ⇒ ⛔ 不加字段，旧行为逐字不变）；
  //  - 预算按**调用方 face**（manager 面 400K / 秘书·lead 面 150K 保守；face 由工具登记面决定）；
  //  - route=manager ⇒ hook 描述符交 index.dispatchCreatedTicket 构造**总管 assignment 卡**注入块（收件方=总管，
  // 按 manager 400K 构造）；route=executor ⇒ 执行者任务卡不在 F6 范围（⛔ 不注入，边界 trace 在 index）；
  //  - 审计 `context/injection` 只记有界字段（⛔ 正文/大字段）；4-① 超阈值兜底见 context-inject 常量。
  const contextInjection = await contextInject.prepareTicketContextInjection({
    workspace,
    ticketId: ticket.id,
    chainId: typeof ticket.chainId === 'string' ? ticket.chainId : '',
    route,
    role: face === 'manager' ? 'manager' : 'lead',
    face: typeof face === 'string' ? face : '',
    contextTaskKey: stringArg(args, 'contextTaskKey', { max: 200, fallback: '' }),
    refs: contextChecked.refs,
  })
  if (contextInjection.attempted === true && contextInjection.auditEvent !== undefined) {
    try { await appendEvent(workspace, contextInjection.auditEvent) } catch { /* 审计 best-effort（不阻断建票） */ }
  }
  const hookResult = await fireHook('ticketCreated', {
    workspace, ticket, route, originSessionId, agent: exec?.agent,
    ...(contextInjection.attempted === true ? { contextInject: contextInjection.hookPayload } : {}),
  })
  // 早期版本 C6：next 文案按**实际落账结果**动态生成（host hook 已派单/排队/延迟；读回最新票）。
  // 旧文案（恒 delivered to "manager" / 恒"立即起执行者"）已删除。
  let liveTicket = ticket
  try {
    const fresh = await readState(workspace)
    const found = fresh?.tickets?.[ticket.id]
    if (found !== null && typeof found === 'object' && !Array.isArray(found)) liveTicket = plain(found)
  } catch { /* 读不到 ⇒ 用创建快照（next 至少不谎称已启动） */ }
  // 早期版本 A3/7 [E1-5]：读侧增强 —— 派单失败（manager-missing）时附 helper nextActions（建议名/占用/换名示例）。
  let recovery
  if (route === 'manager') {
    try {
      const rotation = managerResolution !== undefined && typeof managerResolution.rotation === 'string'
        ? managerResolution.rotation
        : await managerRotationOfWorkspace(workspace)
      recovery = await managerRecoveryOf(ctx, workspace, exec, liveTicket, rotation)
    } catch {
      recovery = undefined
    }
  }
  const next = describeTicketCreateNext({
    route,
    ticket: liveTicket,
    hookResult,
    managerName,
    ...(recovery === undefined ? {} : { managerNaming: recovery }),
  })
  return {
    ok: true,
    workspace,
    route,
    ticket: liveTicket,
    // 环 10 [Q9 ⑧]：显式票类型回显（缺省不出现该键 ⇒ 旧返回体不变；读侧缺省类A）。
    ...(deliveryClass !== '' ? { deliveryClass } : {}),
    ...(managerResolution !== undefined && managerResolution.source !== 'explicit'
      ? {
        managerResolution: {
          managerName: managerResolution.managerName,
          managerSessionId: managerResolution.managerSessionId,
          source: managerResolution.source,
          managerLive: managerResolution.managerLive === true,
          ...(Array.isArray(managerResolution.candidates) ? { candidates: managerResolution.candidates } : {}),
        },
      }
      : {}),
    ...(recovery === undefined
      ? {}
      : { nextActions: recovery.nextActions, suggestedManagerName: recovery.suggestedName, occupancy: recovery.occupancy }),
    ...(contextInjection.attempted === true ? { contextInjection: contextInjection.contextInjection } : {}),
    ...(contextInjection.attempted === true && contextInjection.contextBudget !== undefined ? { contextBudget: contextInjection.contextBudget } : {}),
    // G5：无链业务票**只增**软警告（不命中 ⇒ 不出现该键，旧返回体逐字一致）；照旧 ok:true、照旧派发。
    ...(() => {
      // 与审计同源：复用落票前算出的判据（⛔ 不读票上 chainId —— createTicket 会把 null 当缺省）。
      const warning = chainRequiredWarningOf(chainRequired)
      return warning === undefined ? {} : { warning }
    })(),
    next,
  }
}

async function ticketList(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const status = enumArg(args, 'status', ticketStatusValues(), { fallback: undefined })
  // 早期版本a 终审修复：schema 早已放行 'manager'，这里漏了 ⇒ 补上（两级派单可见）。
  const route = enumArg(args, 'route', ['self', 'executor', 'manager'], { fallback: undefined })
  const limit = intArg(args, 'limit', { min: 1, max: 200, fallback: 50 })
  // 早期版本 R2 B4：compact 行投影（缺省 false ⇒ 下方返回体与旧版逐字节一致）。
  if (args?.compact !== undefined && typeof args.compact !== 'boolean') {
    fail('superagent/invalid-args', '`compact` must be a boolean')
  }
  const compact = args?.compact === true
  const state = await readState(workspace)
  const list = apiOf(tickets, ['listTickets', 'list'])
  const raw = list(state, { status, route, limit })
  const rows = (Array.isArray(raw) ? raw : Array.isArray(raw?.tickets) ? raw.tickets : Object.values(state.tickets ?? {})).slice(0, limit)
  // 早期版本 / 0.6.38 环1 A：`status='needs_you'` 返回**指向统一聚合**的文案/字段；
  // ⛔ 票过滤语义不变（仍只列 needs_you 状态票；聚合五来源见 needs-attention.js）。
  // 面板计数口径修正：与看板 counts 同源——watchdog 段仅面板 `watchdogPanelAlerts='shown'` 时计入。
  const attentionSettings = status === 'needs_you' ? await readWorkspaceSettings(workspace) : null
  const unified = status === 'needs_you'
    ? (() => {
      // 2026-12-02 用户看板：聚合显式传 notices 视图（通告/暂停原因/链结算 info 行，total 含 info）；
      // 读失败 fail-soft 为空（不阻断 ticket_list；数据源仍是 .superagent/notices.json）。
      const noticesView = (() => {
        try { return noticesViewOf(workspace) } catch { return { total: 0, items: [] } }
      })()
      const aggregate = needsAttentionOf(state, {
        includeWatchdogAlerts: attentionSettings?.watchdogPanelAlerts === 'shown',
        notices: Array.isArray(noticesView.items) ? noticesView.items : [],
      })
      return {
        total: aggregate.total,
        bySource: { ...aggregate.bySource },
        scope: aggregate.scope,
        note: '票过滤语义不变（仅列 status=needs_you 的票）；「待你裁定」统一聚合（escalations.open ∪ reviewPending ∪ installGate.pending ∪ watchdog.attention ∪ notices（info 级告知：通告/暂停原因/链结算））见本字段或 superagent_status.needsAttention（同一函数 needs-attention.js#needsAttentionOf）',
      }
    })()
    : null
  return {
    ok: true,
    workspace,
    count: rows.length,
    // 缺省（compact 缺省/false）：⛔ 不加任何新键，保持旧返回体逐字节不变（m82 rA6 依赖 resultSummary 字段）。
    ...(compact ? { compact: true, limits: TICKET_LIST_COMPACT_LIMITS } : {}),
    tickets: rows.map(compact ? compactTicketListRow : ticketSummary),
    ...(unified === null ? {} : { needsAttention: unified }),
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.38 环1 D：`superagent_ticket_show` 返回体裁剪
//   - `compact:true` ⇒ 核心字段 + evidence/tests/summary 等**有界截断**（长票 ~27KB ⇒ 返回 <10KB）；
//   - `fields:[...]` ⇒ 白名单字段投影（长文本按项有界截断）；
//   - 默认（两者都缺省）⇒ **逐字段等价 0.6.37** `{ok, workspace, ticket: plain(ticket)}`（回归用例锁定）。
// ⛔ 只读投影，不改账本/不写 state。
// ---------------------------------------------------------------------------

/** `fields` 白名单（ticket_create 初始字段 + transition PATCHABLE_FIELDS + 工具层扩展字段）。 */
export const TICKET_SHOW_FIELD_WHITELIST = Object.freeze([
  'id', 'title', 'verbatim', 'task', 'delivery', 'route', 'status', 'needsYouReason', 'needsYouAt',
  'legacyStatus', 'chainId', 'originSessionId', 'workspaceRoot', 'createdAt', 'updatedAt', 'endedAt',
  'lastEndedAt', 'workerSessionId', 'workerSession', 'managerName', 'managerSessionId', 'sessionId',
  'result', 'evidence', 'notes', 'review', 'flow', 'pendingDecision', 'error', 'reason', 'cost',
  'lastRetryAt', 'retriedBy', 'convertedToChain', 'supersededBy', 'attempts', 'pausedFrom', 'pausedAt',
  'pausedBy', 'pauseReason', 'pauseRequested', 'pauseAppliedAt', 'resumeToReason', 'queuedReason',
  'queuedAt', 'lastNeedsYouReason', 'stalled', 'tests', 'deliveryClass',
  // 归属树补全 U5：票所属 scope（反查用；旧票无该字段 ⇒ 该字段返回 undefined，⛔ 不抛）。
  'scopeId',
])

/** compact 模式有界上限（保证长票 JSON <10KB）。 */
export const TICKET_SHOW_COMPACT_LIMITS = Object.freeze({
  summary: 800,
  note: 500,
  notesMax: 3,
  evidenceMax: 5,
  evidenceItem: 300,
  testsMax: 10,
  testItem: 300,
  pendingDecision: 800,
  objectMaxKeys: 12,
  text: 1000,
  targetBytes: 9 * 1024,
})

const truncateText = (value, max) => {
  const text = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
  return text.length > max ? `${text.slice(0, max)}…[truncated ${text.length} chars]` : text
}

const jsonBytesOf = (value) => {
  try { return Buffer.byteLength(JSON.stringify(value), 'utf8') } catch { return 0 }
}

/** 通用有界拷贝：字符串截断、数组截断、对象键数截断（深度 2；用于 fields 投影）。 */
function boundValueOf(value, depth = 0, tracker = { truncated: 0 }) {
  if (typeof value === 'string') {
    if (value.length > TICKET_SHOW_COMPACT_LIMITS.text) { tracker.truncated += 1; return truncateText(value, TICKET_SHOW_COMPACT_LIMITS.text) }
    return value
  }
  if (value === null || typeof value !== 'object') return value
  if (depth >= 2) {
    const json = JSON.stringify(value)
    if (json !== undefined && json.length > TICKET_SHOW_COMPACT_LIMITS.text) {
      tracker.truncated += 1
      return `${json.slice(0, TICKET_SHOW_COMPACT_LIMITS.text)}…[truncated]`
    }
    return value
  }
  if (Array.isArray(value)) {
    const max = 10
    const rows = value.slice(0, max).map((item) => boundValueOf(item, depth + 1, tracker))
    if (value.length > max) tracker.truncated += 1
    return rows
  }
  const out = {}
  for (const [key, item] of Object.entries(value).slice(0, TICKET_SHOW_COMPACT_LIMITS.objectMaxKeys)) {
    out[key] = boundValueOf(item, depth + 1, tracker)
  }
  return out
}

/** `fields` 参数白名单校验（非法 ⇒ ToolFailure；返回去重字段数组或 undefined）。 */
function normalizeTicketShowFields(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) fail('superagent/invalid-args', '`fields` must be an array of ticket field names')
  const fields = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') fail('superagent/invalid-args', '`fields` entries must be non-empty strings')
    const name = item.trim()
    if (!TICKET_SHOW_FIELD_WHITELIST.includes(name)) {
      fail('superagent/invalid-args', `\`fields\` contains unsupported field "${name}"; allowed: ${TICKET_SHOW_FIELD_WHITELIST.join(', ')}`)
    }
    if (!fields.includes(name)) fields.push(name)
  }
  if (fields.length === 0) fail('superagent/invalid-args', '`fields` must contain at least one field name')
  if (fields.length > 30) fail('superagent/invalid-args', '`fields` accepts at most 30 field names')
  return fields
}

/** compact 视图：核心字段 + result/evidence/notes/review/pendingDecision 有界截断。 */
function compactTicketOf(ticket) {
  if (ticket === null || typeof ticket !== 'object') return null
  const view = normalizeTicket(ticket)
  const limits = TICKET_SHOW_COMPACT_LIMITS
  const noteRows = Array.isArray(view.notes) ? view.notes : []
  const evidenceRows = Array.isArray(view.evidence) ? view.evidence : []
  const result = isObjectForCompact(view.result) ? view.result : undefined
  // 早期版本 A6/7 C1：compact 路径同样过滤上一 attempt 残留摘要。
  const resultSummaryStale = tickets.isStaleResult(view) === true
  const review = isObjectForCompact(view.review) ? view.review : undefined
  const pendingDecision = view.pendingDecision
  const tests = result !== undefined && Array.isArray(result.tests)
    ? result.tests.slice(0, limits.testsMax).map((row) => truncateText(typeof row === 'string' ? row : JSON.stringify(row), limits.testItem))
    : undefined
  const resultSummary = !resultSummaryStale && result !== undefined && typeof result.summary === 'string'
    ? truncateText(result.summary, limits.summary)
    : null
  const compact = {
    id: view.id,
    title: view.title,
    status: view.status,
    ...(view.status === 'needs_you' && typeof view.needsYouReason === 'string' ? { needsYouReason: view.needsYouReason } : {}),
    ...(typeof view.legacyStatus === 'string' ? { legacyStatus: view.legacyStatus } : {}),
    route: view.route ?? null,
    chainId: view.chainId ?? null,
    originSessionId: view.originSessionId ?? null,
    createdAt: view.createdAt ?? null,
    updatedAt: view.updatedAt ?? null,
    endedAt: view.endedAt ?? null,
    workerSessionId: view.workerSessionId ?? null,
    managerName: view.managerName ?? null,
    managerSessionId: view.managerSessionId ?? null,
    resultSummary,
    ...(resultSummaryStale ? { resultSummaryStale: true } : {}),
    ...(tests === undefined ? {} : { tests }),
    ...(result !== undefined && typeof result.error === 'string' ? { resultError: truncateText(result.error, limits.note) } : {}),
    evidence: evidenceRows.slice(0, limits.evidenceMax).map((row) => truncateText(typeof row === 'string' ? row : JSON.stringify(row), limits.evidenceItem)),
    notes: noteRows.slice(-limits.notesMax).map((row) => truncateText(typeof row === 'string' ? row : JSON.stringify(row), limits.note)),
    ...(review === undefined ? {} : {
      review: {
        state: review.state ?? null,
        ...(typeof review.note === 'string' ? { note: truncateText(review.note, limits.note) } : {}),
        ...(typeof review.rejectCount === 'number' ? { rejectCount: review.rejectCount } : {}),
      },
    }),
    ...(pendingDecision === undefined || pendingDecision === null ? {} : { pendingDecision: truncateText(typeof pendingDecision === 'string' ? pendingDecision : JSON.stringify(pendingDecision), limits.pendingDecision) }),
    ...(isObjectForCompact(view.convertedToChain) ? { convertedToChain: boundValueOf(view.convertedToChain) } : {}),
    ...(isObjectForCompact(view.supersededBy) ? { supersededBy: boundValueOf(view.supersededBy) } : {}),
    compact: true,
    originalBytes: jsonBytesOf(ticket),
    omitted: ['verbatim', 'task', 'delivery', 'attempts', 'flow', 'cost', 'workspaceRoot', 'full result/notes/evidence 明细（有界截断，见 compact 限制）'],
  }
  // 兜底：极端长行仍 >9KB ⇒ 退最小核心（保证验收 <10KB，且如实标 compactFallback）。
  if (jsonBytesOf(compact) > limits.targetBytes) {
    return {
      id: view.id,
      title: view.title,
      status: view.status,
      route: view.route ?? null,
      createdAt: view.createdAt ?? null,
      updatedAt: view.updatedAt ?? null,
      endedAt: view.endedAt ?? null,
      resultSummary: resultSummary === null ? null : truncateText(resultSummary, 300),
      ...(resultSummaryStale ? { resultSummaryStale: true } : {}),
      compact: true,
      compactFallback: true,
      originalBytes: jsonBytesOf(ticket),
      bytes: jsonBytesOf(compact),
    }
  }
  return compact
}

function isObjectForCompact(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** `fields` 投影：id 恒随返回（定位用；明确文档化），其余按白名单 + 有界拷贝。 */
function pickTicketFields(ticket, fields) {
  if (ticket === null || typeof ticket !== 'object') return null
  const view = normalizeTicket(ticket)
  const picked = { id: view.id }
  const tracker = { truncated: 0 }
  // 早期版本 A5/7 D3：queued 标记按**单一来源投影**取值（非 queued ⇒ null，
  // 不回放历史残留字符串）；其余字段仍按归一化视图原样有界拷贝。
  const queuedMarkers = queuedMarkerProjectionOf(ticket)
  for (const name of fields) {
    if (name === 'id') continue
    const value = Object.prototype.hasOwnProperty.call(queuedMarkers, name) ? queuedMarkers[name] : view[name]
    picked[name] = value === undefined ? null : boundValueOf(value, 0, tracker)
  }
  return { ticket: picked, truncatedFields: tracker.truncated }
}

/**
 * 早期版本 A5/7 D3：`ticket_show` **默认全量路径**的 queued 标记读侧归一
 * （单一来源 = status-normalize.js#queuedMarkerProjectionOf；与 board#ticketRow 共用；⛔ 不写账本）。
 * 只覆盖**原票已有的键**（原本没有 `queuedReason`/`queuedAt` 的票不新增字段，保持「默认逐字段等价旧形状」）；
 * 非 queued 行（含 done/stopped 历史残留）⇒ 该键值为 null。`fields` 投影路径见 pickTicketFields。
 */
function applyQueuedMarkerProjection(shown, source) {
  if (shown === null || typeof shown !== 'object' || Array.isArray(shown)) return shown
  const projection = queuedMarkerProjectionOf(source)
  if (Object.prototype.hasOwnProperty.call(shown, 'queuedReason')) shown.queuedReason = projection.queuedReason
  if (Object.prototype.hasOwnProperty.call(shown, 'queuedAt')) shown.queuedAt = projection.queuedAt
  return shown
}


async function ticketShow(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  if (args?.compact !== undefined && typeof args.compact !== 'boolean') {
    fail('superagent/invalid-args', '`compact` must be a boolean')
  }
  const compact = args?.compact === true
  const fields = normalizeTicketShowFields(args?.fields)
  const state = await readState(workspace)
  const ticket = requireTicket(state, id)
  // D 项：fields 优先于 compact（两者同传 ⇒ fields 投影；文档化）。
  if (fields !== undefined) {
    const picked = pickTicketFields(ticket, fields)
    return { ok: true, workspace, fields, ticket: picked.ticket, ...(picked.truncatedFields > 0 ? { truncatedFields: picked.truncatedFields } : {}) }
  }
  if (compact) {
    const compactTicket = compactTicketOf(ticket)
    return { ok: true, workspace, compact: true, ticket: compactTicket, bytes: jsonBytesOf(compactTicket) }
  }
  // 早期版本/M5.2 R3：**未传 compact/fields** 时默认全量返回 ⇒ 超 3000 token 投影到
  // `.superagent/tmp/toolout/<date>/<sessionShort>-<sha16>.json`（返回指针 + 关键字段摘要；⛔ 不改账本/存储）。
  // 早期版本 A5/7 D3：默认全量路径的 queued 标记读侧归一（非 queued 历史残留 ⇒ null，不回放旧原因）。
  return trimToolOutput({ ok: true, workspace, ticket: applyQueuedMarkerProjection(plain(ticket), ticket) }, {
    pointerDir: workspace === '' ? '' : join(workspace, TRIM_TOOL_OUTPUT_DIR),
    workspace,
    sessionId: sessionIdOf(exec),
    tool: 'superagent_ticket_show',
  })
}

// ---------------------------------------------------------------------------
// 早期版本 R1 W1：
// `superagent_wait_for_report` —— **正规等待动作**（总管/秘书面共享只读面）。
//
// 背景：总管/lead 无「等下级」正规动作 ⇒ 只能撞前台等待守卫（提示"改后台"答非所问，4/10 总管 +
// lead 10 次事故）。本工具不等待任何东西：读一次账本给出「报告就绪 ⇒ 报告指针；未就绪 ⇒ pending +
// 结束回合/冷唤醒指引」——**立即返回**，⛔ 不阻塞、不轮询。
//   - ready 判据（只读）：`ticket.review.state === 'pending'`（= chain.js#isReviewPendingTicket 同口径）
// 或 status ∈ {done, stopped, needs_you} 且 result 有 summary + tests/evidence/files 任一非空；
//   - pending ⇒ hint 必须给出「结束回合 + 链驱动/冷唤醒 + ⛔ wait_agent/job_output{wait:true}/前台 sleep·轮询」；
//   - 写路径：无（单次 readState + 纯计算；⛔ 不 withState/appendEvent/fireHook/新审计事件/新 settings 键）。
// ---------------------------------------------------------------------------

/** wait_for_report 报告字段有界上限（复用 ticket_show compact 口径；长报告返回体也保持有界）。 */
export const WAIT_FOR_REPORT_LIMITS = Object.freeze({
  summary: TICKET_SHOW_COMPACT_LIMITS.summary,
  tests: TICKET_SHOW_COMPACT_LIMITS.testsMax,
  testItem: TICKET_SHOW_COMPACT_LIMITS.testItem,
  evidence: TICKET_SHOW_COMPACT_LIMITS.evidenceMax,
  evidenceItem: TICKET_SHOW_COMPACT_LIMITS.evidenceItem,
  files: 20,
  fileItem: 300,
  nextSteps: 20,
  nextStepItem: 300,
})

/** 可交报告的终态票状态（needs_you=执行者报告 failed/user-question 后的落点，报告仍在 result）。 */
const WAIT_REPORT_READY_STATUS = Object.freeze(['done', 'needs_you'])

/** 有界字符串数组投影（对象项按 JSON 串截断，见 TICKET_SHOW_COMPACT_LIMITS 同口径）。 */
function boundedTextArrayOf(value, max, itemMax) {
  const rows = Array.isArray(value) ? value.filter((row) => row !== undefined && row !== null) : []
  const kept = rows.slice(0, max).map((row) => truncateText(typeof row === 'string' ? row : JSON.stringify(row), itemMax))
  return { rows: kept, omitted: Math.max(0, rows.length - kept.length) }
}

/** 票上的证据行（ticket.evidence + result.evidence；string 或 {path,sha256,bytes}；按 path 去重）。 */
function evidencePathsOf(ticket, result) {
  const rows = []
  for (const source of [Array.isArray(ticket.evidence) ? ticket.evidence : [], Array.isArray(result.evidence) ? result.evidence : []]) {
    for (const row of source) {
      if (typeof row === 'string' && row.trim() !== '') rows.push(row.trim())
      else if (isObjectForCompact(row) && typeof row.path === 'string' && row.path.trim() !== '') rows.push(row.path.trim())
    }
  }
  const seen = new Set()
  return rows.filter((path) => (seen.has(path) ? false : (seen.add(path), true)))
}

/** 报告就绪判定（只读；review.pending 优先，口径同 chain.js#isReviewPendingTicket ⇒ 单一来源 status-normalize#isReviewPending）。 */
function reportReadyOf(ticket, result) {
  if (isReviewPending(ticket)) return true
  // 早期版本 A6/7 C1：queued/running 的**上一 attempt 残留摘要**
  // 不得误判为「报告就绪」（旧账本兼容；数据层单一来源 = tickets.js#isStaleResult）。
  if (tickets.isStaleResult(ticket) === true) return false
  const status = typeof ticket.status === 'string' ? ticket.status : ''
  if (!WAIT_REPORT_READY_STATUS.includes(status)) return false
  const summary = typeof result.summary === 'string' ? result.summary.trim() : ''
  if (summary === '') return false
  // 计划口径：summary 非空 + tests/evidence/files 任一非空（= 有可看内容，不是空壳"完成"）。
  return [result.tests, result.evidence, result.files].some((value) => Array.isArray(value) && value.length > 0)
}

/** 报告指针：账本行 + ticket_show 回捞 + 报告文件路径（evidence 里找 report/报告 优先，其次 .md）。 */
function reportPointerOf(ticketId, evidencePaths) {
  const reportPath = evidencePaths.find((path) => /report|报告/i.test(path)) ?? evidencePaths.find((path) => /\.md$/i.test(path)) ?? null
  return {
    ledger: `${SUPERAGENT_DIR}/state.json tickets/${ticketId}`,
    ticketShow: `superagent_ticket_show({id:"${ticketId}",compact:true})`,
    reportPath,
    evidencePaths: evidencePaths.slice(0, TICKET_SHOW_COMPACT_LIMITS.evidenceMax),
  }
}

async function ticketWaitForReport(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  // 单次 readState（只读；⛔ 不走 withState/appendEvent/fireHook —— 等待动作零写副作用）。
  const state = await readState(workspace)
  const view = normalizeTicket(requireTicket(state, id))
  const status = typeof view.status === 'string' ? view.status : ''
  const chainId = typeof view.chainId === 'string' && view.chainId !== '' ? view.chainId : null
  const reviewState = isObjectForCompact(view.review) && typeof view.review.state === 'string' ? view.review.state : null
  const result = isObjectForCompact(view.result) ? view.result : {}
  const ticket = { id: view.id, status, chainId, reviewState }
  const evidencePaths = evidencePathsOf(view, result)
  const pointer = reportPointerOf(id, evidencePaths)
  const awaitingReview = isReviewPending(view)

  if (!reportReadyOf(view, result)) {
    return {
      ok: true,
      state: 'pending',
      ticket,
      awaitingReview: false,
      pointer,
      hint: '报告未就绪（执行者尚未交报告/未结束）⇒ **结束你的回合**，链驱动会在有进展时**冷唤醒**你。⛔ 不要 wait_agent / job_output{wait:true} / 前台 sleep·轮询（前台阻塞会被 guard 拒绝 ⇒ 该结束回合，不是改写法绕过）。',
      next: '结束回合等冷唤醒；唤醒后再调本工具或 superagent_ticket_show 取报告。⛔ 不轮询。',
    }
  }

  const tests = boundedTextArrayOf(result.tests, WAIT_FOR_REPORT_LIMITS.tests, WAIT_FOR_REPORT_LIMITS.testItem)
  const evidence = boundedTextArrayOf(result.evidence, WAIT_FOR_REPORT_LIMITS.evidence, WAIT_FOR_REPORT_LIMITS.evidenceItem)
  const files = boundedTextArrayOf(result.files, WAIT_FOR_REPORT_LIMITS.files, WAIT_FOR_REPORT_LIMITS.fileItem)
  const nextSteps = boundedTextArrayOf(result.nextSteps, WAIT_FOR_REPORT_LIMITS.nextSteps, WAIT_FOR_REPORT_LIMITS.nextStepItem)
  return {
    ok: true,
    state: 'ready',
    ticket,
    awaitingReview,
    report: {
      summary: typeof result.summary === 'string' ? truncateText(result.summary, WAIT_FOR_REPORT_LIMITS.summary) : null,
      tests: tests.rows,
      evidence: evidence.rows,
      files: files.rows,
      ...(nextSteps.rows.length === 0 ? {} : { nextSteps: nextSteps.rows }),
      reportedAt: typeof result.reportedAt === 'string' ? result.reportedAt : null,
      omitted: { tests: tests.omitted, evidence: evidence.omitted, files: files.omitted, nextSteps: nextSteps.omitted },
    },
    pointer,
    next: awaitingReview
      ? '按 superagent_review({ticketId,decision,compliance,...}) 审阅（approve/reject）；审阅后链驱动推进。'
      : '报告已就绪：按 pointer.ticketShow / pointer.reportPath 读全文并向上汇报；工单已终态。',
  }
}


/** 终态票判定（早期版本 Ring2 E：历史票可只打取代标记、不再改状态机；早期版本六态 + 终态等价 needs_you）。 */
const isTerminalTicketRow = (ticket) => isTerminalEquivalentTicket(ticket)

/**
 * 环守卫断言（秘书事故补漏 A 原实现，R2 判据 11 起改为**包装 host 层单一来源**）：判定/文案/载荷形状
 * 全部来自 `../chain-ring-guard.js` 的 `chainRingStopGuardOf`（看板 `ticket.stop` 共用同一实现，⛔ 不复制）；
 * 本函数只保留「口令放行 + 把拒绝载荷转成 `fail()`（extra 随 ToolFailure 透出到 errorPayload）」这一步，
 * `superagent_ticket_stop` 的对外行为逐字不变。
 */
function assertChainRingStopAllowed(state, ticket, confirm) {
  if (confirm === CHAIN_RING_STOP_CONFIRM) return
  const rejection = chainRingStopGuardOf(state, ticket)
  if (rejection === null) return
  const { code, message, ...extra } = rejection
  fail(code, message, extra)
}

/**
 * 秘书调度事故补漏 E（2026-12-02 裁定 S1 + 轻量补写者）：**盘上改动来源可追溯**的最小补写。
 *
 * `ticket_stop`（含 `supersededBy` 通道）与 `ticket_retry` 共用本 helper：把「本环已由哪个 worker 写入过哪些文件」
 * 追加进票 note（`attempts[].sessionId` ∪ `result.files`）。⛔ 不新增 state 键 / 事件 kind / schema。
 *  - note 形态**照抄** `ticketNote`：`{ at, text, sessionId }`（`ticket.js` ticketNote 内同一行形态）；
 *  - files 上限 40（**单一来源** `worker-text-report.js` 的 `TEXT_REPORT_LIMITS.files`，import 使用，⛔ 不再本地镜像）；
 *  - 两源皆空 ⇒ **不追加**（⛔ 造空 note）；需要在守卫判定**之后**调用（守卫拒绝 ⇒ 事务被打断 ⇒ 零写盘、不追加）。
 *  - C-20261203-481（E）：`includeEvidence` 可选、**缺省 false**——`report done` 路径（`flow-core.js#handleReport`）
 *    按验收 E-2 把 `result.evidence[].path`（`{path,sha256,bytes}` 或字符串条目）并进写入清单；既有 stop/retry
 *    三处**不传** ⇒ 路径/文案/触发条件逐字不变（仍只追加 note，零新 state 键/事件 kind）。
 *  - **取舍（C-20261203-481 复审判定）**：文本里的「执行者会话」**只从 `attempts[].sessionId` 派生**——
 *    传进来的 `sessionId` 参数只是 note 的**作者**（`note.sessionId`，照抄 `ticketNote` 形态），
 *    **绝不回填成写入会话行**；`attempts` 为空/无有效 sessionId ⇒ 不写会话行（只写文件清单，或两源皆空不写）。
 *    ⇒ 报告的调用方会话（`handleReport` 的 `input.workerSessionId`）**不参与**写入会话判定。
 *
 * @returns {boolean} 是否追加了 note
 */
function appendWorkerWriteSourceNote(ticket, { sessionId, at, includeEvidence = false }) {
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts : []
  const workerSessionIds = []
  for (const attempt of attempts) {
    const id = typeof attempt?.sessionId === 'string' ? attempt.sessionId.trim() : ''
    if (id !== '' && !workerSessionIds.includes(id)) workerSessionIds.push(id)
  }
  const resultFiles = Array.isArray(ticket.result?.files) ? ticket.result.files : []
  // E-481：evidence 只在显式 opt-in 时并入（`result.evidence` 与 files 同形取值；非字符串/无 path 行跳过）。
  const pathRows = includeEvidence === true && Array.isArray(ticket.result?.evidence)
    ? [...resultFiles, ...ticket.result.evidence]
    : resultFiles
  const paths = []
  for (const row of pathRows) {
    const path = typeof row === 'string'
      ? row.trim()
      : (typeof row?.path === 'string' ? row.path.trim() : '')
    if (path !== '' && !paths.includes(path)) paths.push(path)
  }
  if (workerSessionIds.length === 0 && paths.length === 0) return false
  const shownPaths = paths.slice(0, TEXT_REPORT_LIMITS.files)
  const omitted = paths.length - shownPaths.length
  const parts = []
  if (workerSessionIds.length > 0) parts.push(`执行者会话：${workerSessionIds.join(', ')}`)
  if (shownPaths.length > 0) parts.push(`写入文件（${paths.length}）：${shownPaths.join(', ')}${omitted > 0 ? ` …（另 ${omitted} 个已截断）` : ''}`)
  else parts.push('写入文件：未报告')
  const text = `【工单 note·自动补写】本环已由 worker 写入过以下文件 —— ${parts.join('；')}。`
    + '完整证据见 `superagent_ticket_show({id,compact:true})`；改动可追溯性自查见 `plugin/README.md` §5.3。'
  if (!Array.isArray(ticket.notes)) ticket.notes = []
  ticket.notes.push({ at, text, sessionId })
  return true
}

/**
 * 早期版本 / 0.6.35 Ring2 E：
 * `superagent_ticket_stop({supersededBy})` = 「停止/收口一张票 + 标记它已被后续票/链取代」的**最小标记通道**。
 *
 * 语义：
 *  - 活跃票 ⇒ 正常 stop（状态机 transition + 既有 ticketStopped hook，排空/归档照旧），随后打标记；
 *  - 终态票（done/failed/stopped/interrupted，如历史 interrupted 票）⇒ **只打标记、不改状态**；
 *  - 数据字段：`ticket.supersededBy = { by, at, reason, bySessionId }`（watchdog 历史票豁免判据①）；
 *  - 审计：`ticket/superseded` 事件（仅标记变化时 append，幂等）；活跃票另有既有 `ticket/stop` 事件。
 * 幂等：同票同 `supersededBy` 二次调用 ⇒ `changed:false`、不再 append 事件/不重复 stop。
 *
 * @returns {Promise<{ok:boolean, workspace:string, ticket:object, supersededBy:string, changed:boolean, transitioned:boolean}>}
 */
async function ticketStopSupersede(ctx, args, exec, { workspace, id, reason, supersededBy, originSessionId, confirm = '' }) {
  if (supersededBy === id) fail('superagent/invalid-args', '`supersededBy` must not be the ticket itself')
  let suffixNoteAdded = false
  const outcome = await withState(workspace, (state) => {
    const ticket = requireTicket(state, id)
    // 秘书事故补漏 A：supersededBy 通道同样过链内当前票守卫（否则可绕过主通道）。
    assertChainRingStopAllowed(state, ticket, confirm)
    const now = new Date().toISOString()
    let transitioned = false
    if (!isTerminalTicketRow(ticket)) {
      const transition = apiOf(tickets, ['transition', 'transitionTicket'])
      // R2：ticket_stop = 可恢复暂停（落 paused，⛔ 不再写 stopped）；worker 收口 hook 仍触发。
      const next = asTicket(transition(state, ticket, 'paused', { reason: reason || null }))
      if (reason !== '') next.reason = reason
      transitioned = true
    }
    const previousBy = typeof ticket.supersededBy === 'string'
      ? ticket.supersededBy
      : (ticket.supersededBy !== null && typeof ticket.supersededBy === 'object' ? String(ticket.supersededBy.by ?? '') : '')
    const changed = previousBy !== supersededBy
    if (changed) {
      ticket.supersededBy = { by: supersededBy, at: now, reason: reason || '', bySessionId: originSessionId }
      ticket.updatedAt = now
    }
    // 秘书事故补漏 E：停/取代收口时补写「本环已由哪个 worker 写入过哪些文件」（守卫已在上面筛过；两源皆空不写）。
    suffixNoteAdded = appendWorkerWriteSourceNote(ticket, { sessionId: originSessionId, at: now })
    return { changed, transitioned, ticket: asTicket(ticket) }
  })
  const ticket = plain(outcome.ticket)
  if (outcome.transitioned === true) {
    await appendEvent(workspace, { kind: 'ticket/stop', ticketId: id, reason, originSessionId })
    await fireHook('ticketStopped', { workspace, ticket, originSessionId, agent: exec?.agent })
  }
  if (outcome.changed === true) {
    await appendEvent(workspace, { kind: 'ticket/superseded', ticketId: id, supersededBy, reason, originSessionId })
    // 取代标记落账后补一次审计事件（幂等：仅变化时）。
    try { await fireHook('ticketSuperseded', { workspace, ticket, supersededBy, originSessionId }) } catch { /* hook fail-soft */ }
  }
  return { ok: true, workspace, ticket, supersededBy, changed: outcome.changed === true, transitioned: outcome.transitioned === true, ...(outcome.suffixNoteAdded === true ? { workerWriteSourceNoteAdded: true } : {}) }
}

async function ticketStop(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  // 早期版本 Ring2 E：可选「取代标记」通道（与 stop 合并：活跃票 stop+标记；终态票只标记）。
  const supersededBy = stringArg(args, 'supersededBy', { max: 80, fallback: '' })
  // 秘书事故补漏 A：可选环守卫确认（`confirm:"chain-ring"`）。
  const confirm = stringArg(args, 'confirm', { max: 40, fallback: '' })
  const originSessionId = sessionIdOf(exec)
  if (supersededBy !== '') {
    return ticketStopSupersede(ctx, args, exec, { workspace, id, reason, supersededBy, originSessionId, confirm })
  }
  const stopped = await withState(workspace, (state) => {
    const transition = apiOf(tickets, ['transition', 'transitionTicket'])
    const ticket = requireTicket(state, id)
    // 秘书事故补漏 A：链内当前环票守卫（fail() 打断事务 ⇒ 零写盘）。
    assertChainRingStopAllowed(state, ticket, confirm)
    const now = new Date().toISOString()
    // R2：ticket_stop = 可恢复暂停（落 paused，⛔ 不再写 stopped）；worker 收口 hook 仍触发。
    const next = asTicket(transition(state, ticket, 'paused', { reason: reason || null }))
    if (reason !== '') next.reason = reason
    // 秘书事故补漏 E：stop 收口时补写「本环已由哪个 worker 写入过哪些文件」（两源皆空不写）。
    const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(next, { sessionId: originSessionId, at: now })
    return { ticket: next, workerWriteSourceNoteAdded }
  })
  const ticket = plain(stopped.ticket)
  await appendEvent(workspace, { kind: 'ticket/stop', ticketId: id, reason, originSessionId })
  await fireHook('ticketStopped', { workspace, ticket, originSessionId, agent: exec?.agent })
  return { ok: true, workspace, ticket, ...(stopped.workerWriteSourceNoteAdded === true ? { workerWriteSourceNoteAdded: true } : {}) }
}

// [O3-R1] 以下接原 tools-main.js:5701–6120 段（同一族，逐字移动）。

async function ticketRetry(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  // 早期版本 A3/7 [E1-4]：可选 `manager` =「重试换 manager」（复用既有工具，⛔ 不新增工具）。
  // 缺省 '' ⇒ 与旧行为逐字等价（向后兼容）；仅 route=manager 排链票允许换名。
  const managerArg = stringArg(args, 'manager', { max: LIMITS.manager, fallback: '' })
  const originSessionId = sessionIdOf(exec)
  const retried = await withState(workspace, (state) => {
    const transition = apiOf(tickets, ['transition', 'transitionTicket'])
    const ticket = requireTicket(state, id)
    const logicalStatus = fromTicketStatus(ticket.status)
    // R2：可重试集合单一来源 = tickets.RETRYABLE_STATUS（= status-normalize；args 常量仅兜底）。
    const retryableStatuses = Array.isArray(tickets.RETRYABLE_STATUS) ? tickets.RETRYABLE_STATUS : RETRYABLE_STATUS
    if (!retryableStatuses.includes(logicalStatus)) {
      fail('superagent/not-retryable', `ticket ${id} is "${logicalStatus}"; retry is only allowed from ${retryableStatuses.join('/')}`)
    }
    let managerSwap = undefined
    if (managerArg !== '') {
      // 换 manager 只对排链票；非法名/非法路由 ⇒ 结构化错误 + **零写盘**（fail() 打断事务，不落 queued）。
      if (ticket.route !== 'manager') {
        fail('superagent/invalid-args', `\`manager\` 换名只适用于 route=manager 的排链工单（ticket ${id} route=${String(ticket.route)}）；执行者票请直接 retry`)
      }
      if (isValidAgentName(managerArg) !== true) {
        fail('superagent/invalid-args', `manager 名非法："${managerArg}"（DSH 名字限 1–32 位小写字母/数字/连字符、以字母开头、不能是 lead）`)
      }
      const previous = typeof ticket.managerName === 'string' ? ticket.managerName : ''
      ticket.managerName = managerArg
      managerSwap = { from: previous, to: managerArg }
    }
    // 早期版本 / F9-B R4：retry（含 done→queued 重开）由票状态机同事务
    // 驱动 item.state（done→running，⛔ 永久卡 done）；返回 changes 供既有 ticket/retry 事件留 before/after。
    const moved = transition(state, ticket, 'queued', { lastRetryAt: new Date().toISOString(), retriedBy: originSessionId })
    const next = asTicket(moved)
    next.lastRetryAt = new Date().toISOString()
    next.retriedBy = originSessionId
    // transition 不清 managerName；换名后确保落盘值 = 新名（同一事务）。
    if (managerSwap !== undefined) next.managerName = managerSwap.to
    // 秘书事故补漏 E：重试（会重跑执行者）前补写「上一轮由哪个 worker 写入过哪些文件」（两源皆空不写）。
    const workerWriteSourceNoteAdded = appendWorkerWriteSourceNote(next, { sessionId: originSessionId, at: next.lastRetryAt })
    return {
      ticket: next,
      managerSwap,
      workerWriteSourceNoteAdded,
      scopeItemStates: Array.isArray(moved?.scopeItemStates) ? moved.scopeItemStates : [],
    }
  })
  const ticket = plain(retried.ticket)
  // [E1-4 审计留痕]：换 manager 时既有 `ticket/retry` 事件带 from/to（不改事件 kind、不新增状态字段）。
  await appendEvent(workspace, {
    kind: 'ticket/retry',
    ticketId: id,
    originSessionId,
    ...(retried.managerSwap === undefined ? {} : { managerName: retried.managerSwap.to, managerNamePrev: retried.managerSwap.from }),
    // 早期版本 / F9-B R4：done→queued 重开的 scope item 状态回退（before/after）随既有事件留痕。
    ...(Array.isArray(retried.scopeItemStates) && retried.scopeItemStates.length > 0
      ? { scopeItemStates: retried.scopeItemStates }
      : {}),
  })
  await fireHook('ticketRetried', { workspace, ticket, originSessionId, agent: exec?.agent })
  // 早期版本 A3/7 [E1-5]：重派后若仍是 manager-missing 失败/排队 ⇒ 附 helper nextActions（建议名/占用/换名示例）。
  let liveTicket = ticket
  try {
    const fresh = await readState(workspace)
    const found = fresh !== null && typeof fresh === 'object' && fresh.tickets !== undefined ? fresh.tickets[id] : undefined
    if (found !== null && typeof found === 'object' && !Array.isArray(found)) liveTicket = plain(found)
  } catch { /* 读不到 ⇒ 用工具快照（不谎称结果） */ }
  let recovery
  try {
    const rotation = await managerRotationOfWorkspace(workspace)
    recovery = await managerRecoveryOf(ctx, workspace, exec, liveTicket, rotation)
  } catch {
    recovery = undefined
  }
  return {
    ok: true,
    workspace,
    ticket: liveTicket,
    ...(retried.managerSwap === undefined ? {} : { managerSwap: retried.managerSwap }),
    ...(retried.workerWriteSourceNoteAdded === true ? { workerWriteSourceNoteAdded: true } : {}),
    ...(recovery === undefined
      ? {}
      : { nextActions: recovery.nextActions, suggestedManagerName: recovery.suggestedName, occupancy: recovery.occupancy }),
  }
}

/**
 * 早期版本 / F9-C R1：
 * `superagent_ticket_abandon`（仅秘书/lead 面；Q12 审核门；action=abandon|restore）。
 *
 * abandon（默认）：
 *  - 仅 lead 在用户明话后执行；⛔ done 不可废弃；⛔ running 需先 `ticket_stop`（避免 orphan worker）；
 *  - 活动链的**当前环票** ⛔ 直接废弃（会卡链）⇒ 先 chain_abandon/chain_stop 或等链终态；
 *  - 必须过 Q12 审核门（unwired/reject/timeout ⇒ **零写入**）；成功 ⇒ `tickets.transition(...,'abandoned')`
 *    （同事务驱动 scope item.state）+ 事件 `ticket/abandoned`（by/at/reason + 审核结论）+ 字段
 *    `abandonedFrom/At/By/Reason`；幂等（已 abandoned ⇒ changed:false 零写入/零事件）。
 * restore：
 *  - 误废恢复（⛔ 不是 retry）：目标＝原 `abandonedFrom`（running 回退 queued；缺失 ⇒ queued）；
 *  - 保留原票/attempts/evidence/notes/result；链仍 abandoned 时拒绝（先恢复链）；事件 `ticket/restored`；
 *  - 恢复到 queued ⇒ 复用 `ticketRetried` hook 走既有派发链（⛔ 不新造派发路径）。
 */
async function ticketAbandonTool(ctx, args, exec, face) {
  const forbidden = abandonFaceForbiddenOf(face)
  if (forbidden !== undefined) return forbidden
  const workspace = resolveWorkspace(ctx, exec)
  const action = enumArg(args, 'action', ABANDON_ACTIONS, { fallback: 'abandon' })
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  const originSessionId = sessionIdOf(exec) ?? ''
  if (action === 'restore') {
    const restored = await withState(workspace, (state) => tickets.restoreAbandonedTicket(state, id, {
      by: originSessionId,
      reason,
      at: new Date().toISOString(),
    }))
    if (restored.ok !== true) return { workspace, action, ...restored }
    const ticket = plain(restored.ticket)
    await appendEvent(workspace, {
      kind: 'ticket/restored',
      ticketId: id,
      from: 'abandoned',
      to: restored.to,
      reason,
      originSessionId,
      ...(Array.isArray(restored.scopeItemStates) && restored.scopeItemStates.length > 0
        ? { scopeItemStates: restored.scopeItemStates }
        : {}),
    })
    if (restored.to === 'queued') {
      await fireHook('ticketRetried', { workspace, ticket, originSessionId, agent: exec?.agent })
    }
    return {
      ok: true,
      workspace,
      action: 'restore',
      changed: true,
      ticket,
      from: 'abandoned',
      to: restored.to,
      ...(restored.preferred === null ? {} : { preferred: restored.preferred }),
    }
  }
  if (reason === '') fail('superagent/invalid-args', '`reason` is required for abandon（废弃必须给具体理由，交 Q12 审核 AI 复核）')
  const stateBefore = await readState(workspace)
  const ticketBefore = isScopeObject(stateBefore?.tickets) && Object.hasOwn(stateBefore.tickets, id) ? stateBefore.tickets[id] : undefined
  if (!isScopeObject(ticketBefore)) return { ok: false, code: 'superagent/ticket-not-found', message: `ticket ${id} 不存在`, ledgerUnchanged: true }
  const current = fromTicketStatus(ticketBefore.status)
  if (current === tickets.TICKET_STATUS.ABANDONED) {
    return {
      ok: true,
      workspace,
      action: 'abandon',
      changed: false,
      idempotent: true,
      ticket: ticketSummary(plain(ticketBefore)),
      note: '幂等：工单已 abandoned（changed:false；零写入/零事件）。',
    }
  }
  if (current === tickets.TICKET_STATUS.DONE) {
    return {
      ok: false,
      code: 'ticket/done-not-abandonable',
      message: `ticket ${id} 已 done（完成事实）⇒ ⛔ 不可废弃（done 只能归档隐藏；需求取消请另立变更项）`,
      ledgerUnchanged: true,
    }
  }
  if (current === tickets.TICKET_STATUS.RUNNING) {
    return {
      ok: false,
      code: 'ticket/running-requires-stop',
      message: `ticket ${id} 状态=running（在飞）⇒ ⛔ 不直接废弃（避免 orphan worker）；先 superagent_ticket_stop 停止执行者并落定后再废弃`,
      guidance: '先 ticket_stop（或等本环报告落定）再重试 ticket_abandon',
      ledgerUnchanged: true,
    }
  }
  const chainId = typeof ticketBefore.chainId === 'string' ? ticketBefore.chainId : ''
  const chainBefore = chainId !== '' && isScopeObject(stateBefore?.chains) && Object.hasOwn(stateBefore.chains, chainId)
    ? stateBefore.chains[chainId]
    : undefined
  if (isScopeObject(chainBefore)) {
    const chainStatus = fromChainStatus(chainBefore)
    const cursor = Number.isInteger(chainBefore.cursor) ? chainBefore.cursor : 0
    const cursorTicketId = Array.isArray(chainBefore.ticketIds) ? chainBefore.ticketIds[cursor] : undefined
    if (!['done', 'abandoned'].includes(chainStatus) && cursorTicketId === id) {
      return {
        ok: false,
        code: 'ticket/current-ring-in-active-chain',
        message: `ticket ${id} 是活动链 ${chainId} 的当前环票 ⇒ ⛔ 直接废弃会卡链；先用 chain_abandon({cascade:true}) 收口整链，或 chain_stop 落定`,
        chainId,
        chainStatus,
        guidance: '先 chain_abandon({cascade:true})（或 chain_stop）再处置该票',
        ledgerUnchanged: true,
      }
    }
  }
  const auditGate = await abandonAuditGateOf(workspace, exec, {
    targetKind: 'ticket',
    targetId: id,
    title: typeof ticketBefore.title === 'string' ? ticketBefore.title : '',
    currentStatus: current,
    reason,
    ticketId: id,
    originSessionId,
    agent: exec?.agent,
  })
  if (auditGate.ok !== true) return { workspace, action, ...auditGate, ledgerUnchanged: true }
  const now = new Date().toISOString()
  const outcome = await withState(workspace, (state) => {
    const live = requireTicket(state, id)
    const liveStatus = fromTicketStatus(live.status)
    if (liveStatus !== current) {
      return { ok: false, code: 'ticket/state-changed', message: `ticket ${id} 状态已变为 ${liveStatus} ⇒ 本次未废弃（审核已结束，可重新调用）`, ledgerUnchanged: true }
    }
    const moved = tickets.transition(state, live, tickets.TICKET_STATUS.ABANDONED, {
      reason,
      abandonedBy: originSessionId,
      endedAt: now,
    })
    if (moved?.ok !== true) return { ok: false, code: moved?.code ?? 'ticket/abandon-failed', message: moved?.message ?? 'ticket abandon failed', ledgerUnchanged: true }
    const ticket = asTicket(moved)
    if (reason !== '') ticket.reason = reason
    return {
      ok: true,
      ticket,
      from: moved.from,
      to: moved.to,
      ...(Array.isArray(moved.scopeItemStates) && moved.scopeItemStates.length > 0 ? { scopeItemStates: moved.scopeItemStates } : {}),
    }
  })
  if (outcome.ok !== true) return { workspace, action, ...outcome }
  const ticket = plain(outcome.ticket)
  await appendEvent(workspace, {
    kind: 'ticket/abandoned',
    at: now,
    ticketId: id,
    ...(chainId === '' ? {} : { chainId }),
    from: outcome.from,
    to: 'abandoned',
    reason,
    by: originSessionId === '' ? 'unknown' : originSessionId,
    audit: {
      auditId: auditGate.audit?.auditId ?? null,
      state: auditGate.audit?.state ?? 'approved',
      contextInheritance: auditGate.audit?.contextInheritance ?? null,
      reasonCount: Array.isArray(auditGate.audit?.reasons) ? auditGate.audit.reasons.length : 0,
    },
    ...(Array.isArray(outcome.scopeItemStates) && outcome.scopeItemStates.length > 0 ? { scopeItemStates: outcome.scopeItemStates } : {}),
  })
  return {
    ok: true,
    workspace,
    action: 'abandon',
    changed: true,
    ticket,
    from: outcome.from,
    to: 'abandoned',
    audit: auditGate.audit,
    note: '废弃＝需求取消/放弃（⛔ 失败/完成）；票/证据/事件全部保留；误废用同一工具 action:"restore"。',
  }
}


async function ticketNote(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const text = stringArg(args, 'text', { required: true, max: LIMITS.note })
  const originSessionId = sessionIdOf(exec)
  const result = await withState(workspace, (state) => {
    const ticket = requireTicket(state, id)
    const now = new Date().toISOString()
    if (!Array.isArray(ticket.notes)) ticket.notes = []
    ticket.notes.push({ at: now, text, sessionId: originSessionId })
    ticket.updatedAt = now
    // 早期版本 Ring2 ⑧：把「本次 note 序号 + 票运行态快照」带回工具层，供 hook 决定是否注入运行中 worker
    // （只读快照；不改变 notes 写入语义）。
    return {
      id: ticket.id,
      noteCount: ticket.notes.length,
      at: now,
      status: typeof ticket.status === 'string' ? ticket.status : '',
      workerSessionId: typeof ticket.workerSessionId === 'string' ? ticket.workerSessionId : '',
      chainId: typeof ticket.chainId === 'string' ? ticket.chainId : '',
      title: typeof ticket.title === 'string' ? ticket.title : '',
    }
  })
  await appendEvent(workspace, { kind: 'ticket/note', ticketId: id, originSessionId })
  // 早期版本 / 0.6.33 Ring2 ⑧：note 写入后补 hook —— 票 running 且有
  // workerSessionId ⇒ 向 worker 注入一行【工单备注】（复用 injectOnce 幂等/冷唤醒；失败 fail-soft，
  // 不影响本工具成功/notes 入账本）。非 running / 无 worker ⇒ 只入账本；派单/换轮卡由
  // `workers.appendTicketNotesSection`（D95-3）注入最新 3 条手写备注（跳过 SPEC 自动注，⛔ 墙钟）。
  // 早期版本 Ring2 ⑧：hook payload 用运行态快照；工具返回保持原有 `{id,noteCount,at}` 形状（+可选 noteInjection）。
  const { status: liveStatus, workerSessionId: liveWorkerSessionId, chainId: liveChainId, title: liveTitle, ...baseResult } = plain(result)
  const noteInjection = await fireHook('ticketNoteAdded', {
    workspace,
    ticket: {
      id: baseResult.id,
      status: liveStatus,
      workerSessionId: liveWorkerSessionId,
      chainId: liveChainId,
      title: liveTitle,
    },
    note: { text, at: baseResult.at },
    noteIndex: baseResult.noteCount,
    originSessionId,
    agent: exec?.agent,
  })
  return { ok: true, workspace, ...baseResult, ...(noteInjection === undefined ? {} : { noteInjection }) }
}

// ---------------------------------------------------------------------------
// 审阅门 R1（superagent_review，只给总管面）
// ---------------------------------------------------------------------------

/** 校验/归一化审阅时可选覆盖的测试项（`[{cmd, exit, output?}]`）；非法 ⇒ ToolFailure。 */
function normalizeReviewTests(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) fail('review/invalid-tests', '`tests` 必须是数组（每项 {cmd, exit, output?}）')
  if (raw.length > LIMITS.reviewTests) fail('review/invalid-tests', `\`tests\` 最多 ${LIMITS.reviewTests} 项`)
  const out = []
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      fail('review/invalid-tests', `\`tests[${index}]\` 必须是对象 {cmd, exit, output?}`)
    }
    const cmd = stringArg(item, 'cmd', { required: true, max: 400 })
    if (!Number.isInteger(item.exit)) fail('review/invalid-tests', `\`tests[${index}].exit\` 必须是整数`)
    const output = typeof item.output === 'string'
      ? (item.output.length > 4000 ? item.output.slice(0, 4000) : item.output)
      : undefined
    out.push({ cmd, exit: item.exit, ...(output === undefined ? {} : { output }) })
  }
  return out
}

/**
 * 校验/归一化「符合度表」（`[{item, verdict:'met'|'gap', handling?:'blocked'|'followup', note?}]`）。
 * 按用户要求
 *
 * 工具层只校验**结构**（非空/合法性）；业务规则（链工单 approve 必须有非空 compliance、
 * gap+blocked 不得 approve、gap+followup 先落链）在 index.js 的事务里执行，保证"不改状态"。
 * 非法 ⇒ ToolFailure（`review/invalid-compliance`），不改任何状态。
 *
 * @param {unknown} raw `compliance` 参数
 * @returns {Array<{item:string, verdict:string, handling?:string, note?:string}>|undefined}
 */
function normalizeCompliance(raw) {
  if (raw === undefined || raw === null) return undefined
  if (!Array.isArray(raw)) fail('review/invalid-compliance', '`compliance` 必须是数组（每项 {item, verdict, handling?, note?}）')
  if (raw.length > LIMITS.reviewCompliance) fail('review/invalid-compliance', `\`compliance\` 最多 ${LIMITS.reviewCompliance} 项`)
  const out = []
  for (const [index, entry] of raw.entries()) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      fail('review/invalid-compliance', `\`compliance[${index}]\` 必须是对象 {item, verdict, handling?, note?}`)
    }
    // 手写校验（不用 stringArg/enumArg）：compliance 的失败码统一为 review/invalid-compliance，
    // 与 host 平面的校验码保持一致（工具层/流程层可互换断言）。
    const item = typeof entry.item === 'string' ? entry.item.trim() : ''
    if (item === '') fail('review/invalid-compliance', `\`compliance[${index}].item\` 不能为空`)
    if (item.length > 300) fail('review/invalid-compliance', `\`compliance[${index}].item\` 过长（最多 300 字符）`)
    if (entry.verdict !== 'met' && entry.verdict !== 'gap') {
      fail('review/invalid-compliance', `\`compliance[${index}].verdict\` 必须是 met|gap`)
    }
    let handling
    if (entry.handling !== undefined && entry.handling !== null && entry.handling !== '') {
      if (entry.handling !== 'blocked' && entry.handling !== 'followup') {
        fail('review/invalid-compliance', `\`compliance[${index}].handling\` 必须是 blocked|followup`)
      }
      handling = entry.handling
    }
    if (entry.verdict === 'gap' && handling === undefined) {
      fail('review/invalid-compliance', `\`compliance[${index}]\`（gap）必须给 handling: blocked|followup`)
    }
    const note = typeof entry.note === 'string' ? entry.note.trim() : ''
    if (note.length > 500) fail('review/invalid-compliance', `\`compliance[${index}].note\` 过长（最多 500 字符）`)
    out.push({ item, verdict: entry.verdict, ...(handling === undefined ? {} : { handling }), ...(note === '' ? {} : { note }) })
  }
  return out
}

/**
 * 早期版本：校验/归一化 `superagent_review` 的可选参数 `installRequest`
 * （安装审批门五要素+是否需重启）。结构非法 ⇒ ToolFailure（`review/invalid-install-request`）**不改状态**。
 *
 * 说明：是否真正生效（暂停链+注入秘书）由项目 `settings.installApprovalGate` 决定（host 平面；
 * 默认 false ⇒ 忽略并 trace），工具层只做结构校验。
 *
 * @param {unknown} raw
 * @returns {undefined | {version:string, packagePath:string, sha16:string, rollback:string, impact:string, restartNeeded:boolean}}
 */
function normalizeInstallRequest(raw) {
  if (raw === undefined || raw === null) return undefined
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    fail('review/invalid-install-request', '`installRequest` 必须是对象 {version, packagePath, sha16, rollback, impact, restartNeeded}')
  }
  const text = (key, max) => {
    const value = typeof raw[key] === 'string' ? raw[key].trim() : ''
    if (value === '') fail('review/invalid-install-request', `\`installRequest.${key}\` 不能为空（安装请求五要素）`)
    if (value.length > max) fail('review/invalid-install-request', `\`installRequest.${key}\` 过长（最多 ${max} 字符）`)
    return value
  }
  const version = text('version', 80)
  const packagePath = text('packagePath', 300)
  const sha16 = text('sha16', 80)
  if (!/^[0-9a-f]{16}$/i.test(sha16)) {
    fail('review/invalid-install-request', '`installRequest.sha16` 必须是 16 位十六进制（sha256 前 16 位）')
  }
  const rollback = text('rollback', 400)
  const impact = text('impact', 800)
  if (typeof raw.restartNeeded !== 'boolean') {
    fail('review/invalid-install-request', '`installRequest.restartNeeded` 必须是布尔值（是否需重启）')
  }
  return { version, packagePath, sha16: sha16.toLowerCase(), rollback, impact, restartNeeded: raw.restartNeeded }
}

/**
 * 早期版本：校验/归一化 `superagent_chain_start` 的可选参数 `installApproval`（安装后恢复链的批准记录）。
 * @param {unknown} raw
 * @returns {undefined | {by?:string, note?:string}}
 */
function normalizeInstallApproval(raw) {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    fail('review/invalid-install-approval', '`installApproval` 必须是对象 {by?, note?}')
  }
  const by = typeof raw.by === 'string' ? raw.by.trim().slice(0, 120) : ''
  const note = typeof raw.note === 'string' ? raw.note.trim().slice(0, 500) : ''
  return { ...(by === '' ? {} : { by }), ...(note === '' ? {} : { note }) }
}

export { ticketCreate, ticketList, ticketShow, ticketWaitForReport, ticketStop, ticketRetry, ticketAbandonTool, ticketNote, normalizeReviewTests, normalizeCompliance, normalizeInstallRequest, normalizeInstallApproval, appendWorkerWriteSourceNote }
