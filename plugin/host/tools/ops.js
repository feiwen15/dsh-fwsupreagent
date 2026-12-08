// plugin/host/tools/ops.js — ops 族（退役 followups/escalation/chain_managers_set/handover）+ FOLLOWUPS_DEPRECATED_MARK
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （110–126、6228–6795），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { LIMITS, ToolFailure, enumArg, fail, intArg, plain, sessionIdOf, stringArg } from './args.js'
import { fireHook, setToolHooks } from './hook-state.js'
import { appendEvent, readState, resolveWorkspace, withState } from '../storage.js'
import * as followups from '../chain-followups.js'
import * as followupUpdate from '../followup-update.js'
import { ESCALATION_CAP, ackEscalationRow, summarizeEscalations } from '../escalation.js'
import { isValidAgentName } from '../manager-rotation.js'
import * as managers from '../managers.js'
import { createSubagentCatalogReader } from '../subagent-catalog.js'
import { managerCandidates } from '../teams.js'

/**
 * 早期版本 / F9-E E2：**followups 机制退役**标记（E1 已停自动写）。
 *
 * 读入口（`superagent_status.followups` / `superagent_chain_status.followups`）只读兼容 1 批；
 * 新建入口 `superagent_chain_followup_add` **已退役**（调用返回结构化错误 `followups-retired`，零写入/零事件）；
 * 收口入口 `superagent_followup_update` / `superagent_chain_followup_update` 仅保留**既有行**收口
 * （status/note/evidence 等，⛔ 不得新增行）。描述与返回体带本标记；⛔ 本批不删工具/读入口，后续随账本归档删除。
 */
export const FOLLOWUPS_DEPRECATED_MARK = Object.freeze({
  deprecated: true,
  retired: true,
  since: 'F9-E E2',
  readOnlyCompat: false,
  legacyWriteCompat: true,
  addRetired: true,
  note: 'followups 机制已退役（补漏上报：worker suggestions → 总管逐条裁定 → 秘书加批）。读入口只读兼容 1 批；新建入口已退役（返回 followups-retired）；update 仅既有行收口（⛔ 不得新增）；后续随账本归档删除。',
})
// [O3-R1] 以下接原 tools-main.js:6228–6795 段（同一族，逐字移动）。

// ---------------------------------------------------------------------------
// 链 followups（推荐后续/未完成/风险）
// ---------------------------------------------------------------------------

/**
 * `superagent_chain_followup_add`：**已退役（E2 attempt2 lead 裁定）**——不再写入。
 *
 * 历史：把"推荐后续/未完成/风险"写进链账本（总管专用）。followups 机制退役后，新缺口走补漏上报
 * （执行者 suggestions[]（带证据）→ 总管逐条裁定 → 链终态报告「补漏上报」段 → lead 加批）。
 * 本工具保留注册（⛔ 不删工具）但**零写入/零事件**，固定返回结构化错误 `followups-retired`；
 * 存量旧行收口用已弃用的 `superagent_chain_followup_update`（仅既有行）。
 *
 * @returns `{ok:false, code:'followups-retired', retired:true, message}`（永不写 state）
 */
async function chainFollowupAdd(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  return {
    ok: false,
    code: 'followups-retired',
    retired: true,
    workspace,
    message: 'followups 机制已退役：superagent_chain_followup_add 不再新增（结构化错误 followups-retired，零写入）；新缺口请走补漏上报（执行者 suggestions[]（带证据）→ 总管逐条裁定 → 链终态报告「补漏上报」段 → 秘书加批）。存量旧行收口用 superagent_chain_followup_update（仅既有行）。',
  }
}

/**
 * `superagent_chain_followup_update`：更新 followup（状态 pending→scheduled→done / 内容/分类/批次）。
 *
 * @returns `{ok, chainId, followup}`；未知 id ⇒ `followup/not-found`（不改状态）
 */
async function chainFollowupUpdate(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const chainId = stringArg(args, 'chainId', { required: true, max: 80 })
  const followupId = stringArg(args, 'followupId', { required: true, max: 120 })
  const status = enumArg(args, 'status', [...followups.FOLLOWUP_STATUSES], { fallback: undefined })
  const content = stringArg(args, 'content', { max: LIMITS.followupContent, fallback: '' })
  const kind = enumArg(args, 'kind', [...followups.FOLLOWUP_KINDS], { fallback: undefined })
  const suggestedBatch = stringArg(args, 'suggestedBatch', { max: LIMITS.followupBatch, fallback: '' })
  const note = stringArg(args, 'note', { max: LIMITS.followupNote, fallback: '' })
  // 早期版本 [追加要求 A/B]：triage（done/scheduled/escalated）/ 待裁定 / 办结证据 / 指针。
  const disposition = enumArg(args, 'disposition', [...followups.FOLLOWUP_DISPOSITIONS], { fallback: undefined })
  const needsUser = typeof args?.needsUser === 'boolean' ? args.needsUser : undefined
  const evidence = stringArg(args, 'evidence', { max: 500, fallback: '' })
  const pointer = stringArg(args, 'pointer', { max: 300, fallback: '' })
  const originSessionId = sessionIdOf(exec)
  const now = new Date().toISOString()
  const updated = await withState(workspace, (state) => {
    const chain = state.chains?.[chainId]
    if (chain === null || chain === undefined || typeof chain !== 'object') {
      fail('superagent/not-found', `chain ${chainId} not found`)
    }
    const result = followups.updateFollowup(chain, followupId, {
      ...(status === undefined ? {} : { status }),
      ...(content === '' ? {} : { content }),
      ...(kind === undefined ? {} : { kind }),
      ...(suggestedBatch === '' ? {} : { suggestedBatch }),
      ...(note === '' ? {} : { note }),
      ...(disposition === undefined ? {} : { disposition }),
      ...(needsUser === undefined ? {} : { needsUser }),
      ...(evidence === '' ? {} : { evidence }),
      ...(pointer === '' ? {} : { pointer }),
    }, { now })
    if (result.ok !== true) {
      // 早期版本 R4：链内 not-found 的 fail-soft 建议（suggestedId/suggestedIds）透传到工具失败载荷；
      // 仍结构化 `followup/not-found`、零写入/零事件（ToolFailure 在 withState mutate 内抛出 ⇒ 不写盘）。
      fail(result.code ?? 'followup/invalid', result.message ?? 'followup update failed', {
        ...(typeof result.suggestedId === 'string' && result.suggestedId !== '' ? { suggestedId: result.suggestedId } : {}),
        ...(Array.isArray(result.suggestedIds) && result.suggestedIds.length > 1 ? { suggestedIds: result.suggestedIds } : {}),
      })
    }
    return result
  })
  const followup = plain(updated.followup)
  // 早期版本 / 0.6.38 Ring2：链内 done 缺 evidence 同口径返回 warning（fail-soft，不阻断）。
  const evidenceWarning = followupUpdate.followupEvidenceWarningOf({
    status: typeof status === 'string' ? status : undefined,
    disposition: typeof disposition === 'string' ? disposition : undefined,
    row: updated.followup,
  })
  await appendEvent(workspace, {
    kind: 'chain/followup-update',
    chainId,
    followupId: followup.id,
    status: followup.status,
    originSessionId,
    // fold-loss（早期版本 R3）：折叠子行按 id triage ⇒ 复活为普通行（审计可查；事件 kind 不变）。
    ...(updated.resurrected === true ? { resurrectedFromCollapse: updated.collapseId ?? '' } : {}),
    ...(evidenceWarning === undefined ? {} : { evidenceWarning: evidenceWarning.code }),
  })
  return {
    ok: true,
    workspace,
    chainId,
    followup,
    ...(updated.resurrected === true ? { resurrectedFromCollapse: updated.collapseId ?? '' } : {}),
    ...(evidenceWarning === undefined ? {} : { warning: evidenceWarning }),
    // 早期版本 / F9-E E2：followups 已退役 ⇒ 本工具仅存量行收口兼容（不得新增；返回体带 deprecated 标记）。
    deprecated: FOLLOWUPS_DEPRECATED_MARK,
  }
}

/**
 * 早期版本 / 0.6.31 Ring1 ⑫
 * `superagent_followup_update` —— **顶层 followup triage 写入入口**。
 *
 * 语义：
 *  - 按 `id` 查**顶层** `state.followups`（无 chainId 也能查；顶层先查）；
 *  - 顶层 id 不存在 ⇒ 在 `state.chains[].followups` 里找同 id ⇒ **委托既有链逻辑**
 *    `followups.updateFollowup`（向后兼容；链内 status 沿用 pending|scheduled|done）；
 *  - 可更新：`status`（顶层枚举 pending|scheduled|done|dismissed）、`needsUser`、`disposition`、
 *    `suggestedBatch`、`evidence`（**路径数组**；链内兼容为逗号串）、`note`（**追加**不覆盖）、`reason`（审计）；
 *  - 每次真实写入 append `followup/update` 事件（id/from→to/by/at/reason/evidence）+ 顶层行 `updatedAt/updatedBy`；
 *  - **幂等**：同状态/同值 ⇒ no-op 不发事件；结构化错误：`followup/not-found`、`followup/invalid-status`、`followup/invalid`。
 *
 * @returns `{ok, workspace, scope:'top'|'chain', followup, changed, noop?}`；失败 `{ok:false, code, message}`
 */
async function followupUpdateTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: followupUpdate.FOLLOWUP_UPDATE_LIMITS.id })
  // 早期版本 ⑫：status 用字符串原型透传给纯逻辑校验 ⇒ 非法值返回结构化 `followup/invalid-status`
  // （schema enum 只是给模型看的提示；结构化错误码由 followup-update.js 统一给出）。
  const status = stringArg(args, 'status', { fallback: undefined })
  const disposition = enumArg(args, 'disposition', [...followupUpdate.TOP_LEVEL_FOLLOWUP_DISPOSITIONS], { fallback: undefined })
  let needsUser
  if (args?.needsUser !== undefined && args?.needsUser !== null) {
    if (typeof args.needsUser !== 'boolean') fail('superagent/invalid-args', '`needsUser` must be a boolean')
    needsUser = args.needsUser
  }
  const suggestedBatch = stringArg(args, 'suggestedBatch', { max: LIMITS.followupBatch, fallback: undefined })
  const note = stringArg(args, 'note', { max: LIMITS.followupNote, fallback: undefined })
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  let evidence
  if (args?.evidence !== undefined && args?.evidence !== null) {
    if (!Array.isArray(args.evidence)) fail('superagent/invalid-args', '`evidence` must be an array of file paths (or a single string list)')
    const rawItems = args.evidence
    for (const item of rawItems) {
      if (typeof item !== 'string') fail('superagent/invalid-args', '`evidence` items must be strings')
    }
    evidence = rawItems
  }
  const by = sessionIdOf(exec) ?? 'unknown'
  const at = new Date().toISOString()
  const outcome = await withState(workspace, (state) => {
    const top = followupUpdate.updateTopLevelFollowup(Array.isArray(state.followups) ? state.followups : [], {
      id,
      status,
      disposition,
      needsUser,
      suggestedBatch,
      note,
      evidence,
      by,
      now: at,
      reason,
    })
    if (top.ok === true) return { scope: 'top', ...top }
    if (top.code !== 'followup/not-found') return { scope: 'top', ok: false, code: top.code, message: top.message }
    // 链内 id 兼容：委托既有链逻辑（顶层找不到才走这里；不改变链 followup 语义）。
    for (const chain of Object.values(state.chains ?? {})) {
      if (chain === null || typeof chain !== 'object' || !Array.isArray(chain.followups)) continue
      const target = chain.followups.find((row) => row !== null && typeof row === 'object' && row.id === id)
      const patch = {
        ...(status === undefined ? {} : { status }),
        ...(disposition === undefined ? {} : { disposition }),
        ...(needsUser === undefined ? {} : { needsUser }),
        ...(suggestedBatch === undefined ? {} : { suggestedBatch }),
        ...(note === undefined ? {} : { note }),
        ...(evidence === undefined ? {} : { evidence: evidence.join(', ') }),
      }
      if (target === undefined) {
        // fold-loss（早期版本 R3）：折叠子行没有顶层行 ⇒ updateFollowup 按 id 复活后 triage（不静默丢）。
        // 找不到该 id 时 updateFollowup 只返回 not-found（零写入），因此可安全逐链尝试。
        const probe = followups.updateFollowup(chain, id, patch, { now: at })
        if (probe.ok !== true) continue
        return {
          scope: 'chain',
          ok: true,
          chainId: typeof chain.id === 'string' ? chain.id : '',
          row: probe.followup,
          before: { status: null, needsUser: false },
          ...(probe.resurrected === true ? { resurrected: true } : {}),
        }
      }
      const before = { status: target.status ?? null, needsUser: target.needsUser === true }
      const result = followups.updateFollowup(chain, id, patch, { now: at })
      if (result.ok !== true) return { scope: 'chain', ok: false, chainId: chain.id ?? '', code: result.code ?? 'followup/invalid', message: result.message ?? 'followup update failed' }
      return { scope: 'chain', ok: true, chainId: typeof chain.id === 'string' ? chain.id : '', row: result.followup, before }
    }
    // 早期版本 R5/N6：旧 id（迁移改名/形态变化）⇒ 透出 suggestedId（fail-soft 只给建议；仍 not-found、零写入）。
    return {
      scope: 'top',
      ok: false,
      code: 'followup/not-found',
      message: top.message,
      ...(typeof top.suggestedId === 'string' && top.suggestedId !== '' ? { suggestedId: top.suggestedId } : {}),
    }
  })
  if (outcome.ok !== true) {
    return {
      ok: false,
      code: outcome.code ?? 'followup/invalid',
      message: outcome.message ?? 'followup update failed',
      ...(typeof outcome.suggestedId === 'string' && outcome.suggestedId !== '' ? { suggestedId: outcome.suggestedId } : {}),
    }
  }
  // 早期版本 / 0.6.38 Ring2：disposition=done 但行仍无 evidence ⇒
  // fail-soft warning（ok:true 不阻断；顶层/链内同口径，evidence 数组/字符串两种形态都认）。
  const evidenceWarning = followupUpdate.followupEvidenceWarningOf({
    status: typeof status === 'string' ? status : undefined,
    disposition: typeof disposition === 'string' ? disposition : undefined,
    row: outcome.row,
  })
  if (outcome.scope === 'top') {
    if (outcome.noop === true) {
      return {
        ok: true,
        workspace,
        scope: 'top',
        noop: true,
        followup: plain(outcome.row),
        ...(evidenceWarning === undefined ? {} : { warning: evidenceWarning }),
        // 早期版本 / F9-E E2：followups 已退役 ⇒ 本工具仅存量行收口兼容（不得新增；返回体带 deprecated 标记）。
        deprecated: FOLLOWUPS_DEPRECATED_MARK,
      }
    }
    await appendEvent(workspace, {
      kind: 'followup/update',
      id,
      scope: 'top',
      from: outcome.fromStatus ?? null,
      to: outcome.toStatus ?? null,
      by,
      at,
      reason,
      ...(Array.isArray(outcome.evidenceUpdated) ? { evidence: outcome.evidenceUpdated } : {}),
      ...(Array.isArray(outcome.changedFields) ? { changedFields: outcome.changedFields } : {}),
      ...(evidenceWarning === undefined ? {} : { evidenceWarning: evidenceWarning.code }),
    })
    return {
      ok: true,
      workspace,
      scope: 'top',
      followup: plain(outcome.row),
      changed: outcome.changed === true,
      changedFields: outcome.changedFields ?? [],
      ...(evidenceWarning === undefined ? {} : { warning: evidenceWarning }),
      deprecated: FOLLOWUPS_DEPRECATED_MARK,
    }
  }
  // 链内写入：审计事件沿用 followup/update（id/from→to/by/at/reason/evidence）。
  await appendEvent(workspace, {
    kind: 'followup/update',
    id,
    scope: 'chain',
    chainId: outcome.chainId,
    from: outcome.before?.status ?? null,
    to: plain(outcome.row)?.status ?? null,
    by,
    at,
    reason,
    // fold-loss（早期版本 R3）：折叠子行按 id triage ⇒ 已复活为普通行（审计可查；事件 kind 不变）。
    ...(outcome.resurrected === true ? { resurrectedFromCollapse: true } : {}),
    ...(evidence === undefined ? {} : { evidence }),
    ...(evidenceWarning === undefined ? {} : { evidenceWarning: evidenceWarning.code }),
  })
  return {
    ok: true,
    workspace,
    scope: 'chain',
    chainId: outcome.chainId,
    followup: plain(outcome.row),
    changed: true,
    ...(outcome.resurrected === true ? { resurrectedFromCollapse: true } : {}),
    ...(evidenceWarning === undefined ? {} : { warning: evidenceWarning }),
    deprecated: FOLLOWUPS_DEPRECATED_MARK,
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.31 Ring2 ⑭ 分层上报工具（只读列表 + 回执）
// ---------------------------------------------------------------------------

/**
 * `superagent_escalation_list`（只读；总管面 + 秘书面）：列本工作区 `state.escalations`（open 优先）。
 * 数据源 = workspace 级 `state.escalations`（不改 chain/ticket 状态机）；只读 ⇒ 不写事件。
 */
async function escalationListTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const state = await readState(workspace)
  const summary = summarizeEscalations(state)
  return {
    ok: true,
    workspace,
    open: summary.open,
    needsUser: summary.needsUser,
    byLayer: summary.byLayer,
    rows: summary.rows,
    total: summary.total,
    cap: ESCALATION_CAP,
    note: '只读：分层升级（L1 总管未启动 / L2 总管无响应 / L3 需用户裁定）；处置后请 superagent_escalation_ack 回执，或让目标会话继续活动（自动 cleared）。',
  }
}

/**
 * `superagent_escalation_ack`（总管面 + 秘书面）：显式回执一条 open 升级。
 * 幂等：已非 open ⇒ changed=false、不发事件；真实写入 append `escalation/acked`，清看板 needsUser 行。
 * 参数：`{id?|key?}`（二选一；兼容 id=key）+ 可选 `note`。
 */
async function escalationAckTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { max: 300, fallback: '' })
  const key = stringArg(args, 'key', { max: 300, fallback: '' })
  if (id === '' && key === '') fail('superagent/invalid-args', '`id` 或 `key` 至少给一个')
  const note = stringArg(args, 'note', { max: LIMITS.reason, fallback: '' })
  const by = sessionIdOf(exec) ?? 'unknown'
  const at = new Date().toISOString()
  const outcome = await withState(workspace, (state) => {
    const rows = Array.isArray(state.escalations) ? state.escalations : []
    const acked = ackEscalationRow(rows, { ...(id === '' ? {} : { id }), ...(key === '' ? {} : { key }), by, note, at })
    if (acked.ok !== true) return acked
    if (acked.changed === true) {
      state.escalations = rows.map((row, index) => (index === acked.index ? acked.row : row))
    }
    return acked
  })
  if (outcome.ok !== true) return { ok: false, workspace, code: outcome.code ?? 'escalation/invalid', message: outcome.message ?? 'ack failed' }
  if (outcome.changed !== true) {
    return { ok: true, workspace, changed: false, noop: true, row: plain(outcome.row), note: '该升级不是 open 状态（已 ack/cleared 或不存在）' }
  }
  await appendEvent(workspace, {
    kind: 'escalation/acked',
    escalation: {
      key: outcome.row?.key ?? null,
      chainId: outcome.row?.chainId ?? null,
      ticketId: outcome.row?.ticketId ?? null,
      layer: outcome.row?.layer ?? null,
    },
    by,
    note,
    at,
  })
  return { ok: true, workspace, changed: true, row: plain(outcome.row) }
}

/**
 * 早期版本 R4：
 * 总管 `name` → `sessionId` **只读解析**（仅当调用方省略 `sessionId` 时使用）。
 *
 * 背景：DSH `subagent` 工具只返回名字、不返回 session id；此前 schema 把 `sessionId` 设为 required
 * ⇒ lead 每环被迫直读 `.superagent/state.json` 手抄 id（违反「唯一状态源只经 `superagent_*` 读写」口径）。
 *
 * 解析来源（全部只读；任一不可用 ⇒ 该来源 0 候选，不阻断其它来源；永不抛）：
 *  1) 宿主 live 子代理树 + 本工作区 `state.managers` 注册表 + 旧 roster（`teams.managerCandidates`；
 * 只认 `name` **精确匹配**；via=tree/registry/roster）；
 *  2) 调用方会话的 DSH `subagentCatalog` 投影（直接子会话 `name` 精确匹配；宿主 sessionQuery 优先 →
 *     projcache 兜底；via=catalog/projcache）。
 * 去重后：1 个 id ⇒ 解析成功；≥2 个不同 id ⇒ `manager-session-id-ambiguous`（候选可见，⛔ 不静默挑一个）；
 * 0 个 ⇒ `manager-session-id-required`（附可执行取 id 指引）。⛔ 永不猜 id。
 *
 * @param {object} ctx 插件 ctx（取 `subagents`/`agents`/`sessionQuery` 宿主服务；缺失 fail-soft）
 * @param {object} exec 工具执行上下文（`exec.agent` = 调用方 live agent）
 * @param {string} workspace 本工作区（注册表/工作区隔离）
 * @param {string} name 总管的注册名（建议 `manager-<链短号>-r<ring>`）
 * @returns {Promise<{ok:true,sessionId:string,via:string}
 *   | {ok:false,code:'manager-session-id-required'|'manager-session-id-ambiguous',message:string,name:string,candidates?:Array<{sessionId:string,via:string}>,nextActions?:string[]}>}
 */
async function resolveManagerSessionIdOf(ctx, exec, workspace, name) {
  const wanted = typeof name === 'string' ? name.trim() : ''
  if (wanted === '') {
    return {
      ok: false,
      code: 'manager-session-id-required',
      message: '`managers[].sessionId` 缺省时必须给 `name`（按名字解析会话 id），或显式传 `sessionId`；⛔ 不静默猜 id。',
      name: '',
      nextActions: ['显式传 managers[].sessionId', '给 managers[].name 后重试（如 manager-<链短号>-r<ring>）'],
    }
  }
  /** @type {Array<{sessionId: string, via: string}>} */
  const candidates = []
  const pushCandidate = (sessionId, via) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '') return
    if (candidates.some((row) => row.sessionId === id)) return
    candidates.push({ sessionId: id, via })
  }
  // 1) 宿主 live 子代理树 + state.managers 注册表 + 旧 roster（精确名）。
  try {
    const rows = await managerCandidates(ctx, exec?.agent, wanted, { workspace })
    for (const row of Array.isArray(rows) ? rows : []) {
      if (row === null || typeof row !== 'object') continue
      if (row.name !== wanted) continue // ⛔ 只认精确名：不按前缀/模糊/默认名挑
      const via = row.via === 'registry' ? 'registry' : (row.via === 'roster' ? 'roster' : 'tree')
      pushCandidate(row.id, via)
    }
  } catch {
    /* fail-soft：树/注册表不可用 ⇒ 交给 catalog 兜底 */
  }
  // 2) 调用方会话的 DSH subagentCatalog 投影（直接子会话；含非 manager-* 命名）。
  try {
    const callerSessionId = sessionIdOf(exec)
    if (callerSessionId !== null) {
      const reader = createSubagentCatalogReader({ ctx })
      const catalog = await reader.read(callerSessionId)
      if (catalog !== null && typeof catalog === 'object' && catalog.ok === true) {
        const via = typeof catalog.source === 'string' && catalog.source.startsWith('host-api') ? 'catalog' : 'projcache'
        for (const child of Array.isArray(catalog.children) ? catalog.children : []) {
          if (child === null || typeof child !== 'object') continue
          if (child.name !== wanted) continue // 只认 name 精确匹配（label 是描述文本，不参与解析）
          pushCandidate(child.id, via)
        }
      }
    }
  } catch {
    /* fail-soft：catalog 不可用 ⇒ 只用树/注册表结果（可能 0 候选 ⇒ 结构化错误） */
  }
  if (candidates.length === 1) {
    return { ok: true, sessionId: candidates[0].sessionId, via: candidates[0].via }
  }
  if (candidates.length > 1) {
    return {
      ok: false,
      code: 'manager-session-id-ambiguous',
      message: `名字 ${wanted} 解析出 ${candidates.length} 个不同 sessionId（${candidates.map((row) => `${row.sessionId}(${row.via})`).join(', ')}）⇒ ⛔ 不静默挑一个；请显式传 managers[].sessionId 消歧（先核对哪个是本次新建的总管）。`,
      name: wanted,
      candidates,
      nextActions: ['显式传 managers[].sessionId（按 name 核对 state.managers）', '必要时 superagent_agent_cleanup({dryRun:true}) 盘点会话 id'],
    }
  }
  return {
    ok: false,
    code: 'manager-session-id-required',
    message: `无法按 name 解析 managers[].sessionId（name=${wanted}，候选 0 个）：⛔ 不静默猜 id。取 id 步骤：① 显式传 sessionId；② 从 .superagent/state.json 的 state.managers 按 name 读 sessionId（只读）；③ superagent_agent_cleanup({dryRun:true}) 盘点会话名↔id（registryRows）；④ 确认该总管 subagent 已创建且属于调用方会话。`,
    name: wanted,
    nextActions: ['显式传 managers[].sessionId', '按 state.managers 的 name 行读 sessionId', 'superagent_agent_cleanup({dryRun:true}) 盘点会话 id'],
  }
}

/**
 * `superagent_chain_managers_set`（仅秘书面）：总管注册（**逐环 / 全链双模式**）。
 *
 * 模式（按行 `scope` 区分；同一次调用不得混用，混合/多条 chain 行 ⇒ `chain-managers/mixed-scope` 零写入）：
 *  - 逐环（默认，per-ticket）：`{ring, sessionId?, name?}` ⇒ 写 `chain.managers[ring]`（既有语义逐字不变）；
 *  - 全链（per-chain）：`{scope:"chain", sessionId?, name?}` ⇒ 一次写 `chain.managerSessionId/managerName/updatedAt`，
 *    接管**全链所有环（含尚未 lazy 创建的环）**；⛔ 不写 `chain.managers[]`/`managersPending`，`ring` 必须缺省
 *    （同时给 ring ⇒ 结构化拒绝）。一次调用最多 1 条 chain 行。
 *
 * 校验（工具层）：chainId 非空、managers 非空数组（≤50）、逐环行 ring 1–50（chain 行禁止 ring）/ **sessionId 可省略**
 * （省略时按 `name` 解析：宿主 live 子代理树 / `state.managers` 注册表 / subagentCatalog 投影，精确名；
 * 不可解析 ⇒ `manager-session-id-required`，歧义 ⇒ `manager-session-id-ambiguous`；⛔ 不静默猜）/
 * name 可选且合法（DSH 名字 1–32 位小写字母数字连字符、以字母开头、非 lead）。状态写入/归属/工作区/面可识别
 * 校验由宿主 hook（`chainManagersSet`）执行：幂等、校验 ring 范围/名字/会话归属/工作区/manager-face 可识别/已归档拒绝注册，非法 400。
 */
async function chainManagersSetTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const chainId = stringArg(args, 'chainId', { required: true, max: 200 })
  const raw = Array.isArray(args?.managers) ? args.managers : undefined
  if (raw === undefined || raw.length === 0) fail('superagent/invalid-args', '`managers` must be a non-empty array')
  if (raw.length > 50) fail('superagent/invalid-args', '`managers` has too many entries (max 50)')
  const managers = []
  // 早期版本 R4 N1：本次按 name 自动解析出的行（显式 sessionId 路径不产生 ⇒ 返回体与旧版逐字节一致）。
  const resolvedManagers = []
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      fail('superagent/invalid-args', `\`managers[${index}]\` must be an object`)
    }
    const scope = stringArg(item, 'scope', { max: 20, fallback: '' })
    if (scope !== '' && scope !== 'chain') {
      fail('superagent/invalid-args', `\`managers[${index}].scope\` 仅支持 "chain"（逐环模式不给 scope；零写入）`)
    }
    const isChainScope = scope === 'chain'
    const ring = intArg(item, 'ring', { min: 1, max: 50, fallback: undefined })
    if (isChainScope) {
      // 全链模式一次接管所有环：再给单环 ring 语义冲突（这是 `{scope:"chain"} + {ring}` 混用的主要误用形态）。
      if (Number.isInteger(ring)) {
        fail('chain-managers/mixed-scope', `\`managers[${index}]\` 同时给了 scope:"chain" 与 ring=${ring}：全链模式一次接管所有环，⛔ 不得再指定单环（零写入）`)
      }
    } else if (!Number.isInteger(ring)) {
      fail('superagent/invalid-args', `\`managers[${index}].ring\` is required (1-based；全链模式请改用 scope:"chain")`)
    }
    const explicitSessionId = stringArg(item, 'sessionId', { max: 200, fallback: '' })
    const name = stringArg(item, 'name', { max: 64, fallback: '' })
    if (name !== '' && !isValidAgentName(name)) {
      fail('chain-managers/invalid-name', `\`managers[${index}].name\` 非法（${name}）：DSH 名字限 1–32 位小写字母/数字/连字符、以字母开头、不能是 lead`)
    }
    let sessionId = explicitSessionId
    if (sessionId === '') {
      const resolved = await resolveManagerSessionIdOf(ctx, exec, workspace, name)
      if (resolved.ok !== true) {
        const { ok: _ignored, ...detail } = resolved
        return { ok: false, ...detail, index, ...(isChainScope ? { scope: 'chain' } : { ring }) }
      }
      sessionId = resolved.sessionId
      resolvedManagers.push(isChainScope
        ? { scope: 'chain', name, sessionId, via: resolved.via }
        : { ring, name, sessionId, via: resolved.via })
    }
    managers.push(isChainScope
      ? { sessionId, ...(name === '' ? {} : { name }), scope: 'chain' }
      : { ring, sessionId, ...(name === '' ? {} : { name }) })
  }
  // 全链行**最多 1 条**，且**不得与逐环行混用**（一次调用要么全链接管、要么逐环注册；混合 ⇒ 零写入拒绝）。
  const chainRows = managers.filter((row) => row.scope === 'chain')
  if (chainRows.length > 1) {
    fail('chain-managers/mixed-scope', `一次调用最多 1 条 scope:"chain" 行（本次 ${chainRows.length} 条）：全链模式只写链级总管，重复行无意义（零写入）`)
  }
  if (chainRows.length > 0 && chainRows.length !== managers.length) {
    fail('chain-managers/mixed-scope', 'scope:"chain" 行不得与逐环行混用：全链接管与逐环注册请分两次调用（零写入）')
  }
  const outcome = await fireHook('chainManagersSet', {
    workspace,
    chainId,
    managers,
    originSessionId: sessionIdOf(exec),
    agent: exec?.agent,
  })
  if (outcome === undefined) {
    return {
      ok: false,
      workspace,
      code: 'chain-managers/unavailable',
      message: '宿主未注入 chainManagersSet hook（旧组装）：无法校验会话归属/工作区或补派当环；请升级插件后重试',
    }
  }
  if (resolvedManagers.length === 0) return outcome
  return { ...outcome, resolvedManagers }
}

/**
 * `superagent_handover`（仅秘书/lead 面）。
 *
 * **会话接管**：宿主无「改父子关系」API ⇒ 换会话时把活跃链所属 scope——或**显式 scopeId
 * （scope-only，无链也可；0 条活动链未给 scopeId ⇒ no-active-chain，⛔ 不猜）**——的 leadSessionId
 * 迁移到新 lead 会话，并可选注册
 * 当前环新总管。执行体=`index.js` `setToolHooks.handover`（host/handover.js）。
 *
 * 工具层职责（只做参数校验 + 结构化透传，⛔ 不直接写 state）：
 *  - `toSessionId` 缺省=调用方会话（新会话里直接说「接管」即可）；
 *  - `scopeId` 可选：scope-only 目标（**须显式**；无活动链也可；与 chainId 同传时须属于同一 scope）；
 *  - `manager` 可选：`{ring?, name?, sessionId?}`；`sessionId` 省略时按 `name` 复用既有解析器
 *    （`resolveManagerSessionIdOf`，与 `chain_managers_set` 同一实现；⛔ 不静默猜 id）；
 *  - `expectCursor` 可选：防并发换会话（与现盘 `chain.cursor` 不符 ⇒ 结构化拒绝，零迁移；仅链分支）。
 * ⛔ 边界：不建票/不派新票/不改票链业务状态/不重跑 in-flight（in-flight 默认等完成，返回建议）。
 */
async function handoverTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const chainId = stringArg(args, 'chainId', { max: 200, fallback: '' })
  const scopeId = stringArg(args, 'scopeId', { max: 80, fallback: '' })
  const toSessionIdArg = stringArg(args, 'toSessionId', { max: 200, fallback: '' })
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  const expectCursor = intArg(args, 'expectCursor', { min: 0, max: 100000, fallback: undefined })
  const callerSessionId = sessionIdOf(exec)
  const toSessionId = toSessionIdArg !== '' ? toSessionIdArg : callerSessionId
  if (toSessionId === '') {
    fail('superagent/invalid-args', '`toSessionId` 不可解析（既未显式传、调用方会话 id 也不可得）')
  }
  let manager
  const rawManager = args?.manager
  if (rawManager !== undefined && rawManager !== null) {
    if (typeof rawManager !== 'object' || Array.isArray(rawManager)) {
      fail('superagent/invalid-args', '`manager` must be an object {ring?, name?, sessionId?}')
    }
    const ring = intArg(rawManager, 'ring', { min: 1, max: 50, fallback: undefined })
    const name = stringArg(rawManager, 'name', { max: 64, fallback: '' })
    if (name !== '' && !isValidAgentName(name)) {
      fail('handover/invalid-manager-name', `\`manager.name\` 非法（${name}）：DSH 名字限 1–32 位小写字母/数字/连字符、以字母开头、不能是 lead`)
    }
    let sessionId = stringArg(rawManager, 'sessionId', { max: 200, fallback: '' })
    if (sessionId === '') {
      if (name === '') fail('superagent/invalid-args', '`manager` 需 `sessionId` 或 `name`（缺省无法注册总管）')
      const resolved = await resolveManagerSessionIdOf(ctx, exec, workspace, name)
      if (resolved.ok !== true) {
        const { ok: _ignored, ...detail } = resolved
        return { ok: false, ...detail, chainId: chainId === '' ? null : chainId }
      }
      sessionId = resolved.sessionId
    }
    manager = {
      ...(Number.isInteger(ring) ? { ring } : {}),
      ...(name === '' ? {} : { name }),
      sessionId,
    }
  }
  const outcome = await fireHook('handover', {
    workspace,
    ...(chainId === '' ? {} : { chainId }),
    ...(scopeId === '' ? {} : { scopeId }),
    toSessionId,
    ...(reason === '' ? {} : { reason }),
    ...(expectCursor === undefined ? {} : { expectCursor }),
    ...(manager === undefined ? {} : { manager }),
    originSessionId: callerSessionId,
  })
  if (outcome === undefined) {
    return {
      ok: false,
      workspace,
      code: 'handover/unavailable',
      message: '宿主未注入 handover hook（旧组装）：请升级插件后重试（setToolHooks.handover）',
    }
  }
  return outcome
}


export { chainFollowupAdd, chainFollowupUpdate, followupUpdateTool, escalationListTool, escalationAckTool, chainManagersSetTool, handoverTool }
