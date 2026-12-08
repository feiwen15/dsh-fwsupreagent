// plugin/host/tools/scope.js — scope 族 9 个工具 handler（create/sync/list/update/release/archive/drop/add/abandon）
//
// O3-R2 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （310–327、667–1189、1276–2242、2339–3289），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { SCOPE_LIST_COMPACT_OMITTED, applyPreBindingsOf, compactScopeDetailOf, compactScopeSummaryOf, readScopeSourcesOf, scopeAcceptanceArgOf, scopeBriefOf, scopeCtxArgOf, scopeDeliverableArgOf, scopeItemContextRefsArgOf, scopeItemDropAuditOf, scopeSyncViewContextOf, scopeViewContextOf, slotReadingOf, stampScopeCtx, validateLeadSessionTargetOf } from './scope-core.js'
import { appendEvent, readState, resolveWorkspace, withState } from '../storage.js'
import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import * as contextRefs from '../context-refs.js'
import * as contextExport from '../context-export.js'
import * as scopes from '../scopes.js'
import { applyTicketDrivenItemStatesOf, applyChainDrivenItemStatesOf } from '../scope-item-driver.js'
import { buildScopeReviewRecordOf, scopeAuditVerdictCardOf } from '../scope-audit.js'
import { LIMITS, enumArg, fail, intArg, plain, sessionIdOf, stringArg } from '../tools/args.js'
import { apiOf, asTicket } from '../tools/views.js'
import { contextRefsInputOf, contextRefsRejectPayload } from '../tools/context-helpers.js'
import { ABANDON_ACTIONS, abandonAuditGateOf, abandonFaceForbiddenOf, applyScopeBindOf, isScopeObject, scopeAuditInvokeOf, scopeItemWriteAuditOf, textOfScope, validateBindTargetOf } from '../tools/scope-helpers.js'
import { fireHook, fireHookResult } from '../tools/hook-state.js'
// 2026-12-05（A 档 ctx 链路修复）：scope 级 `_scope.md` 刷新通道
// （`regenerateScopeContexts` 的唯一生产调用点；⛔ 第二套聚合/⛔ 新事件 kind）。
import { refreshScopeContextsAfterScopeChange } from '../context-autogen.js'
// 早期版本 R1（环＝监控锚点）：无链派执行者的**拒绝判据单一来源**（与 `ticket_create` 同源；⛔ 不复制判据逻辑）。
// scope_release 是唯一建票入口 ⇒ 必须与 `ticket_create` 出口同口径（授权文档 `docs/授权范围-2026-12-04-scope-release-无链派发门禁.md`）。
import { chainRequiredRejectPayloadOf } from '../chain-required.js'

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.40 环1：授权范围账本（scope）工具
// （早期版本 / 0.6.45 环1 +1 归档 ⇒ 6 个：create/sync/list/update/release/archive；早期版本 S 环删 hold ⇒ 7→6）
//
// 分工：核心纯逻辑在 `host/scopes.js`（状态全派生/依赖/资源/门）；本层只做
// 参数校验 + `withState` 事务 + 审计事件 + 「解析后不建票」边界；手动放行派发复用 `ticketCreated` hook。
// 权限：`scope_list` 进 MAIN（秘书+总管只读）；其余写入口进 SECRETARY_ONLY（lead/秘书干预入口）。
// ---------------------------------------------------------------------------


/**
 * 早期版本b / 0.6.41 环1 R1：绑定目标「本工作区归属」判定用的路径归一。
 * 早期版本 R5-L：实现收口到 `host/workspace-root.js#workspaceKeyOf`（单一来源；
 * 与 `host/board.js#workspaceKeyOf` 同口径：resolve + 分隔符统一 + Windows 大小写不敏感 + 去尾分隔符）。
 * ⛔ 不 import board.js（工具层保持零看板依赖）；字段缺失/为空 ⇒ 视为归属未知 ⇒ 不因该字段拒绝（旧账本兼容）。
 */


// [O3-R2] 以下接原 tools-main.js:667–1189 段（同一族，逐字移动）。

/**
 * 2026-12-07（authz 记录批 R2，授权文档 §0⑧ + lead D9）：单条 `items[]` 的 `authz`/`authzReason` 解析。
 *
 * - 缺省 ⇒ `suggest`（L2，强制存在）；给了非法值 ⇒ 结构化拒绝 + `allowed`（⛔ 不静默兜底、不写零）。
 * - 升级（序号 > 默认 suggest（L2），即 extend/goal）**必须带** `authzReason`（用户原话/批准记录）；
 *   suggest 属默认值 ⇒ 不强制 reason；`readonly`/`strict` 属降级/收窄 ⇒ 不要求 reason。`authzReason` 只入 `item.note` 审计行与事件，⛔ 不落 item 字段。
 * - `create` 与 `scope_add` 共用（同一判据，⛔ 不写第二套）。
 *
 * @param {unknown} raw items[] 单行
 * @param {{index?:number, key?:string}} where 错误定位信息
 * @returns {{ok:true, authz:string, authzReason:string} | {ok:false, code:string, message:string, allowed?:string[], ledgerUnchanged?:boolean}}
 */
function scopeItemAuthzInputOf(raw, { index = 0, key = '' } = {}) {
  const where = key === '' ? `items[${index}]` : `items[${index}]（${key}）`
  const hasAuthz = Object.prototype.hasOwnProperty.call(raw ?? {}, 'authz')
  const code = hasAuthz ? textOfScope(raw.authz) : scopes.SCOPE_AUTHZ_DEFAULT
  if (hasAuthz && !scopes.isScopeAuthzLevel(code)) {
    return {
      ok: false,
      code: 'scope/invalid-authz',
      message: `${where} authz="${textOfScope(raw.authz)}" 非法：仅 ${scopes.SCOPE_AUTHZ_ORDER.join('/')}`,
      allowed: [...scopes.SCOPE_AUTHZ_ORDER],
      index,
      ...(key === '' ? {} : { key }),
      ledgerUnchanged: true,
    }
  }
  const authzReason = textOfScope(raw.authzReason).trim().slice(0, scopes.SCOPE_LIMITS.reason)
  if (scopes.isAuthzUpgradeOf(scopes.SCOPE_AUTHZ_DEFAULT, code) && authzReason === '') {
    return {
      ok: false,
      code: 'scope/authz-reason-required',
      message: `${where} authz="${code}" 高于默认 suggest（L2，即 extend/goal）：升级必须带 authzReason（用户原话/批准记录）`,
      authz: code,
      allowed: [...scopes.SCOPE_AUTHZ_ORDER],
      index,
      ...(key === '' ? {} : { key }),
      ledgerUnchanged: true,
    }
  }
  return { ok: true, authz: code, authzReason }
}

/**
 * `superagent_scope_create`：从授权范围源文档（或 items[]）建 scope 账本。
 * **文档即授权**：解析出的项=已授权；解析后**不建票、永不自动建票**（建票唯一入口=lead 手动 release）。
 * 幂等：同 title+sourcePath+sourceSha256（或 title+items 指纹）重复调用 ⇒ 返回同一 scope。
 * `dryRun:true` ⇒ 只出解析预览（零写入；lead 首次核对/修含糊行用，立项卡 §2.1-⑤）。
 */
async function scopeCreateTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const title = stringArg(args, 'title', { required: true, max: scopes.SCOPE_LIMITS.title })
  const sourcePath = stringArg(args, 'sourcePath', { max: scopes.SCOPE_LIMITS.path, fallback: '' })
  // 早期版本 R5：`sourcePath` 与 `items[]` **二选一**。
  // 旧行为：两者同传时走 sourcePath 分支、`items[]` 被**静默忽略**（调用方会误判为 items 非法/被合并）⇒
  // 结构化拒绝 `scope/args-conflict`（⛔ 不静默取其一、⛔ 不合并；dryRun 同传同样拒绝）；空 `items:[]` 不算同传。
  const itemsInput = Array.isArray(args?.items) ? args.items : []
  if (sourcePath !== '' && itemsInput.length > 0) {
    return {
      ok: false,
      code: 'scope/args-conflict',
      message: '`sourcePath` 与 `items[]` 二选一（dev85 R5/N3）：两者同传时 items[] 会被 sourcePath 覆盖（静默忽略）⇒ 已拒绝；请只传其中一个（sourcePath=授权范围源文档；items[]=直接给授权项）。',
    }
  }
  // N-4 R2：scope 单一负责会话（可选单值）。`scope_create` 只做首次写入（显式 `""`=不设；**缺省=自动 root**，见下）；
  // 写入前校验 root 主会话 + 本工作区 + 未归档（hook 同源 lead-session 判据；fail-closed）。
  // 幂等命中时**忽略** leadSessionId 并显式返回 `leadSessionIdIgnored:true`（与 bindings 先例同口径，⛔ 静默写入）。
  // A2（T-20261205-628，用户裁定「建任何scope，创建者都应该自动成为lead」）：**未显式给出** `leadSessionId`
  // （不是传 `""`）⇒ 自动取「调用者上溯 root」写入（hook `sessionAscendRoot` → 复用
  // `chain-advance#ascendToTopLevelAgent`；⛔ 不裸抄 `sessionIdOf(exec)`：per-ticket 总管不是 root）。
  // 上溯失败 / root 校验失败 ⇒ **不写** lead（fail-closed）+ 返回体 `leadSessionAuto.code` 明示；⛔ 不阻断建 scope。
  const hasLeadSessionArg = Object.prototype.hasOwnProperty.call(args ?? {}, 'leadSessionId')
  const explicitLeadSessionId = hasLeadSessionArg ? stringArg(args, 'leadSessionId', { max: scopes.SCOPE_LIMITS.leadSessionId, fallback: '' }) : ''
  let leadSessionIdArg = explicitLeadSessionId
  let leadSessionAuto
  if (hasLeadSessionArg) {
    if (explicitLeadSessionId !== '') {
      const leadCheck = await validateLeadSessionTargetOf(workspace, explicitLeadSessionId)
      if (leadCheck.ok !== true) return leadCheck
    }
  } else {
    const ascendResult = await fireHookResult('sessionAscendRoot', { workspace, agent: exec?.agent })
    // hook 未接线（旧装配/未升级）⇒ fail-closed 不写 lead；**不新增返回键**（既有返回键集冻结契约不动）。
    const ascendUnavailable = ascendResult.wired !== true
    const ascended = ascendResult.ok === true && isScopeObject(ascendResult.value)
      ? ascendResult.value
      : { ok: false, code: ascendUnavailable ? 'scope/lead-session-ascend-unavailable' : 'scope/lead-session-root-unresolved' }
    const ascendedSessionId = isScopeObject(ascended) ? textOfScope(ascended.sessionId) : ''
    const autoPlan = scopes.planScopeLeadSessionOf({
      hasExplicit: false,
      ascended,
      ...(ascended.ok === true && ascendedSessionId !== ''
        ? { validation: await validateLeadSessionTargetOf(workspace, ascendedSessionId) }
        : {}),
    })
    leadSessionIdArg = autoPlan.leadSessionId
    leadSessionAuto = autoPlan.ok === true
      ? { ok: true, sessionId: autoPlan.leadSessionId, source: autoPlan.source }
      : (ascendUnavailable === true
          ? undefined
          : { ok: false, code: autoPlan.code, ...(textOfScope(autoPlan.message) === '' ? {} : { message: autoPlan.message }) })
  }
  // C2 / 2026-12-01（scope 三件套）：scope 级可选字段写入参数（summary/acceptance/deliverable/ctx）。
  // 写侧仅秘书面；参数严格校验（非法 ⇒ 结构化拒绝、零写入）。
  const hasSummaryArg = Object.prototype.hasOwnProperty.call(args ?? {}, 'summary')
  const summaryArg = hasSummaryArg ? stringArg(args, 'summary', { max: scopes.SCOPE_LIMITS.summary, fallback: '' }) : ''
  const acceptanceArg = scopeAcceptanceArgOf(args)
  if (acceptanceArg.ok !== true) return acceptanceArg
  const deliverableArg = scopeDeliverableArgOf(args)
  if (deliverableArg.ok !== true) return deliverableArg
  const ctxArg = await scopeCtxArgOf(workspace, args)
  if (ctxArg.ok !== true) return ctxArg
  // T-20261206-684：跨 scope 依赖门（create 可选；update 同校验口径）。
  // 校验（形状/存在/本区/未归档/自环/跨 scope 环/≤20）在 `withState` **之前** fail-closed（零写入）。
  const hasDependsOnArg = Object.prototype.hasOwnProperty.call(args ?? {}, 'dependsOn')
  let dependsOnArg = []
  if (hasDependsOnArg) {
    if (!Array.isArray(args.dependsOn)) fail('superagent/invalid-args', '`dependsOn` must be an array of scope ids (S-…)')
    dependsOnArg = args.dependsOn.map((value) => {
      if (typeof value !== 'string' || value.trim() === '') fail('superagent/invalid-args', '`dependsOn[]` must be non-empty strings (scope ids like S-…)')
      return value.trim()
    })
  }
  let dependsOnSources = {}
  if (dependsOnArg.length > 0) {
    const stateForDeps = await readState(workspace)
    const scopesForDeps = scopes.normalizeScopes(stateForDeps)
    const depCheck = scopes.validateScopeDependsOnOf(dependsOnArg, { scopes: scopesForDeps, selfId: '' })
    if (depCheck.ok !== true) {
      return {
        ok: false,
        workspace,
        code: depCheck.code,
        message: depCheck.message,
        errors: depCheck.errors,
        ...(depCheck.cycle === undefined ? {} : { cycle: depCheck.cycle }),
        ledgerUnchanged: true,
      }
    }
    dependsOnArg = depCheck.dependsOn
    // 完成谓词要读依赖目标源文档（只读预读；读失败 ⇒ 目标按未完成，fail-closed，⛔ 不猜 done）。
    try { dependsOnSources = await readScopeSourcesOf(workspace, scopesForDeps) } catch { dependsOnSources = {} }
  }
  const dryRun = args?.dryRun === true
  const originSessionId = sessionIdOf(exec) ?? ''
  const nowIso = new Date().toISOString()
  const rawGates = Array.isArray(args?.gates) ? args.gates : []
  const rawResources = Array.isArray(args?.resources) ? args.resources : []
  // 早期版本 S 环：**hold/冻结机制已彻底删除** —— `scope_create` 不再接受 `holdMinutes`、
  // 不再「创建即冻结」；scope 只入账、永不自动建票（建票唯一入口=lead 显式 `superagent_scope_release`）。
  // 早期版本 R6：预绑定/managedBy（建 scope 时直接把 item 绑到既有链/票，
  // 避免「先建链再补绑」的窗口；此前只能 create 后 scope_update 补绑）。两种等价输入：
  // ① sourcePath 路径：顶层 `bindings:[{key, managedBy}]`；② items[] 路径：行内 `managedBy`（或 bindings[]）。
  // managedBy = "C-…"/"T-…" 或 {kind:'chain'|'ticket', id}；硬校验与 scope_update 同源（目标存在/本工作区/非归档）。
  const collectBindingRowsOf = () => {
    const rows = []
    for (const raw of Array.isArray(args?.bindings) ? args.bindings : []) rows.push(raw)
    for (const raw of Array.isArray(args?.items) ? args.items : []) {
      if (!isScopeObject(raw) || raw.managedBy === undefined) continue
      rows.push({ key: raw.key, managedBy: raw.managedBy })
    }
    return rows
  }
  const applyPreBindingsIfAnyOf = async (itemsToBind) => {
    const rows = collectBindingRowsOf()
    if (rows.length === 0) return { ok: true, prebound: [] }
    const state = await readState(workspace)
    return applyPreBindingsOf(itemsToBind, rows, state, workspace)
  }
  let items
  let gates = rawGates
  let resources = rawResources
  let sourceRead
  let prebound = []
  // 2026-12-07（authz 记录批 R2）：items[] 路径的授权等级审计（仅非默认值时出现；sourcePath 路径恒 suggest（L2））。
  let createAuthzChanges = []
  if (sourcePath !== '') {
    const read = await scopes.readScopeSourceParsed(workspace, sourcePath)
    if (read.ok !== true) {
      return { ok: false, code: read.code, message: read.message, ...(read.diagnostics === undefined ? {} : { diagnostics: read.diagnostics }) }
    }
    sourceRead = read
    const parsed = read.parsed
    if (dryRun) {
      // dryRun 也做只读的预绑定校验（目标存在/本工作区/非归档；零写入）。
      const bindingCheck = await applyPreBindingsIfAnyOf(parsed.items.map(item => ({ key: item.key, chainId: null, ticketId: null })))
      if (bindingCheck.ok !== true) return bindingCheck
      return {
        ok: true,
        dryRun: true,
        nothingWritten: true,
        noTicketsBuilt: true,
        workspace,
        sourcePath: read.absolutePath,
        sourceSha256: read.sha256,
        sourceBytes: read.bytes,
        itemCount: parsed.items.length,
        sections: parsed.sections,
        needsReview: parsed.needsReview ?? [],
        needsReviewItems: parsed.items.filter(item => item.needsReview === true).map(item => ({ key: item.key, title: item.title, reviewReasons: item.reviewReasons ?? [], statusText: item.statusText, deps: item.deps })),
        ...(leadSessionIdArg === '' ? {} : { leadSessionId: leadSessionIdArg }),
        ...(leadSessionAuto === undefined ? {} : { leadSessionAuto }),
        items: parsed.items.map(item => ({
          key: item.key,
          title: item.title,
          section: item.section,
          deps: item.deps,
          // 2026-12-07（authz 记录批 R2）：源文档无授权列 ⇒ 预览也显式给默认 suggest（L2）（⛔ 预览不缺 authz）。
          authz: scopes.SCOPE_AUTHZ_DEFAULT,
          resource: item.resource ?? null,
          est: item.est ?? null,
          evidencePtr: item.evidencePtr ?? null,
          done: item.done === true,
          completedAt: item.completedAt ?? null,
          needsReview: item.needsReview === true,
          statusText: item.statusText,
        })),
        gates: parsed.gates,
        resources: parsed.resources,
        diagnostics: parsed.diagnostics,
        ...(bindingCheck.prebound.length > 0 ? { prebound: bindingCheck.prebound } : {}),
        note: 'dryRun 预览：零写入、不建票。含糊行(needsReview)请先修源文档或 scope_update 补 deps/gates 后再 create（文档即授权 ⇒ 解析出的项即为已授权）。',
      }
    }
    items = scopes.buildItemsFromParsed(parsed, { nowIso })
    gates = [...(parsed.gates ?? []), ...rawGates]
    resources = [...(parsed.resources ?? []), ...rawResources]
  } else {
    if (!Array.isArray(args?.items) || args.items.length === 0) {
      fail('superagent/invalid-args', '`sourcePath` or a non-empty `items[]` is required')
    }
    // ⛔ items[] 不接受 ticketId/chainId：票是唯一权威（物化时由插件回写）。
    // 2026-12-07（authz 记录批 R2）：authz/authzReason 在建账前**结构化校验**（非法/升级无 reason ⇒ 零写零事件）。
    const authzRows = []
    for (const [index, raw] of args.items.entries()) {
      if (!isScopeObject(raw)) continue
      const hasTicket = typeof raw.ticketId === 'string' && raw.ticketId.trim() !== ''
      const hasChain = typeof raw.chainId === 'string' && raw.chainId.trim() !== ''
      if (hasTicket || hasChain) {
        return {
          ok: false,
          code: 'scope/item-ticket-forbidden',
          message: `items[${index}] 不接受 ticketId/chainId 输入（票是唯一权威；物化时由插件回写）`,
        }
      }
      const authzInput = scopeItemAuthzInputOf(raw, { index, key: textOfScope(raw.key) })
      if (authzInput.ok !== true) return authzInput
      if (authzInput.authz !== scopes.SCOPE_AUTHZ_DEFAULT || authzInput.authzReason !== '') {
        authzRows.push({ key: textOfScope(raw.key), authz: authzInput.authz, authzReason: authzInput.authzReason })
      }
    }
    items = scopes.buildItemsFromInput(args.items, { nowIso })
    // D8：reason 落既有 item.note 一行（detail 可见；⛔ 不新增 item.authzReason 字段）。
    const authzByKey = new Map(authzRows.map(row => [row.key, row]))
    for (const item of items) {
      const row = authzByKey.get(textOfScope(item.key))
      if (row === undefined) continue
      scopes.appendScopeItemAuthzNoteOf(item, {
        oldAuthz: scopes.SCOPE_AUTHZ_DEFAULT,
        newAuthz: row.authz,
        authzReason: row.authzReason,
        by: originSessionId,
      })
    }
    createAuthzChanges = authzRows.map(row => ({
      key: row.key,
      oldAuthz: scopes.SCOPE_AUTHZ_DEFAULT,
      newAuthz: row.authz,
      authzReason: row.authzReason === '' ? null : row.authzReason,
      by: originSessionId === '' ? 'unknown' : originSessionId,
    }))
    // 早期版本 R6 [N6]：先跑既有 input 校验（⛔ ticketId/chainId 不作 items[] 输入），再应用预绑定
    // （预绑定写的是 item.chainId/ticketId 只读绑定；校验必须针对用户原始输入，否则会被自身绑定误判 forbidden）。
    const validationBeforeBind = scopes.validateScopeInput({ items, gates, resources })
    if (dryRun) {
      const bindingCheck = validationBeforeBind.ok === true ? await applyPreBindingsIfAnyOf(items) : { ok: true, prebound: [] }
      if (bindingCheck.ok !== true) return bindingCheck
      prebound = bindingCheck.prebound
      return {
        ok: validationBeforeBind.ok === true,
        dryRun: true,
        nothingWritten: true,
        noTicketsBuilt: true,
        workspace,
        itemCount: items.length,
        items,
        ...(leadSessionIdArg === '' ? {} : { leadSessionId: leadSessionIdArg }),
        ...(leadSessionAuto === undefined ? {} : { leadSessionAuto }),
        ...(prebound.length > 0 ? { prebound } : {}),
        ...(validationBeforeBind.ok === true ? {} : { code: validationBeforeBind.code, message: validationBeforeBind.message, errors: validationBeforeBind.errors }),
        note: 'dryRun 预览：零写入、不建票。',
      }
    }
    if (validationBeforeBind.ok !== true) {
      return { ok: false, code: validationBeforeBind.code, message: validationBeforeBind.message, errors: validationBeforeBind.errors }
    }
  }
  const validation = scopes.validateScopeInput({ items, gates, resources })
  if (validation.ok !== true) {
    return { ok: false, code: validation.code, message: validation.message, errors: validation.errors }
  }
  const ledgerPath = sourceRead === undefined ? '' : sourceRead.absolutePath
  const sourceSha256 = sourceRead === undefined ? '' : sourceRead.sha256
  const sourceBytes = sourceRead === undefined ? undefined : sourceRead.bytes
  const dedupeKey = scopes.dedupeKeyOf({ title, sourcePath: ledgerPath, sourceSha256, items })
  const findExistingScopeOfDedupeKey = (scopesList) => scopesList.find((row) => {
    const key = scopes.dedupeKeyOf({
      title: row.title,
      sourcePath: row.sourcePath,
      sourceSha256: row.sourceSha256,
      items: row.items,
    })
    return key === dedupeKey
  })
  // N-4 R2 修复（B1，m77-dev76-ring6 r6-n6-5）：**幂等命中判定先于预绑定单一归属校验**。
  // 旧顺序＝先 `applyPreBindingsIfAnyOf`（以新建 scope 视角 selfScopeId='' 全局扫描）再在事务内按 dedupeKey
  // 判幂等 ⇒ 重复 create（同 title/items、带 bindings）时目标链/票已被「首次创建的本 scope」占用 ⇒ 被误判为
  // 其它 scope 占用、返回 `scope/target-bound-elsewhere`，破坏既有「幂等命中返回同一 scope + bindingsIgnored
  // （预绑定只在新建生效）」语义（m77-r6 幂等正确性断言 + 生产重复 create 行为回归）。
  // 修法：带 bindings 时先只读探测幂等命中 —— 命中 ⇒ 跳过预绑定校验（预绑定本就只在新建生效），交由下面
  // withState 内同源 dedupeKey 判定走既有幂等返回；未命中 ⇒ 照旧做预绑定单一归属校验（不削弱单一归属）。
  const preBindRowsPresent = collectBindingRowsOf().length > 0
  const existingBeforePreBind = preBindRowsPresent && prebound.length === 0
    ? findExistingScopeOfDedupeKey(scopes.normalizeScopes(await readState(workspace)))
    : undefined
  // 预绑定应用（sourcePath 与 items[] 路径统一；items[] 路径前面只在校验后应用，避免误判）。
  if (prebound.length === 0 && existingBeforePreBind === undefined) {
    const bindingApplied = await applyPreBindingsIfAnyOf(items)
    if (bindingApplied.ok !== true) return bindingApplied
    prebound = bindingApplied.prebound
  }
  const written = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const scopesList = scopes.normalizeScopes(state)
    const existing = findExistingScopeOfDedupeKey(scopesList)
    if (existing !== undefined) return { ok: true, idempotent: true, scope: existing }
    const record = scopes.buildScopeRecord({
      title,
      sourcePath: ledgerPath,
      sourceSha256,
      ...(sourceBytes === undefined ? {} : { bytes: sourceBytes }),
      ...(leadSessionIdArg === '' ? {} : { leadSessionId: leadSessionIdArg }),
      // C2 / 2026-12-01（scope 三件套）：可选只增字段（参数已在事务外严格校验）。
      ...(hasSummaryArg && summaryArg !== '' ? { summary: summaryArg } : {}),
      ...(acceptanceArg.present === true ? { acceptance: acceptanceArg.acceptance } : {}),
      ...(deliverableArg.present === true ? { deliverable: deliverableArg.deliverable } : {}),
      ...(ctxArg.present === true ? { ctx: ctxArg.pointer } : {}),
      items,
      gates,
      resources,
      ...(dependsOnArg.length === 0 ? {} : { dependsOn: [...dependsOnArg] }),
      nowIso,
      createdBy: originSessionId,
    })
    // 早期版本 / F9-B R2：新建 item 持久 state 按 **deps/gate**
    // 判定（复用读侧同一依赖实现 `depsSatisfiedOf`：item-key/gate/resource 三类同口径；源文档 ✅ 可满足依赖）：
    // 依赖满足且无未完成 gate ⇒ `ready`；否则 `pending`；预绑定（已物化）项 ⇒ `running`（票/链驱动口径）。
    scopes.applyInitialScopeItemStatesOf(record, record.items, {
      tickets: isScopeObject(state.tickets) ? state.tickets : {},
      chains: isScopeObject(state.chains) ? state.chains : {},
      scopes: [...scopesList, record],
      ...(Number.isInteger(state.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
      ...(Object.keys(dependsOnSources).length === 0 ? {} : { sources: dependsOnSources }),
      ...(sourceRead !== undefined && sourceRead.parsed !== undefined ? { parsed: sourceRead.parsed } : {}),
    })
    scopes.ensureScopesForWrite(state).push(record)
    // 早期版本 / F9-B R4：预绑定（已物化）项按票/链事实驱动（目标已 done ⇒ done；否则 running；同事务、幂等）。
    const preboundTicketIds = record.items.map((item) => (isScopeObject(item) ? String(item.ticketId ?? '') : '')).filter((ticketId) => ticketId !== '')
    const preboundChainIds = record.items
      .filter((item) => isScopeObject(item) && String(item.ticketId ?? '') === '')
      .map((item) => String(item.chainId ?? ''))
      .filter((chainId) => chainId !== '')
    const preboundStateChanges = [
      ...(preboundTicketIds.length > 0
        ? applyTicketDrivenItemStatesOf(state, { ticketIds: preboundTicketIds, at: nowIso, source: 'scope-create-prebound' }).changed
        : []),
      ...(preboundChainIds.length > 0
        ? applyChainDrivenItemStatesOf(state, { chainIds: preboundChainIds, at: nowIso, source: 'scope-create-prebound' }).changed
        : []),
    ]
    // C2 R-8a：create 预绑定（managedBy/bindings 生效 ⇒ 已物化）＝首次物化 ⇒ 同事务冻结 acceptance。
    const materializedAtCreate = record.items.some((item) => isScopeObject(item)
      && (textOfScope(item.ticketId) !== '' || textOfScope(item.chainId) !== ''))
    const acceptanceFrozen = materializedAtCreate
      ? scopes.freezeScopeAcceptanceOf(record, { by: originSessionId, at: nowIso, leadSessionId: textOfScope(record.leadSessionId) })
      : { frozen: false, reason: 'not-materialized' }
    return { ok: true, idempotent: false, scope: record, preboundStateChanges, acceptanceFrozen }
  })
  const record = written.scope
  // C2 R-1：冻结审计（create 预绑定路径；action=frozen；⛔ 不改其它事件）。
  if (written.idempotent !== true && written.acceptanceFrozen !== undefined && written.acceptanceFrozen.frozen === true) {
    await appendEvent(workspace, scopes.buildAcceptanceFrozenEventOf({
      action: 'frozen',
      scopeId: record.id,
      scopeTitle: record.title,
      trigger: 'create-prebind',
      at: new Date().toISOString(),
      originSessionId,
      frozenAt: written.acceptanceFrozen.frozenAt,
      frozenBy: written.acceptanceFrozen.frozenBy,
      frozenByKind: written.acceptanceFrozen.frozenByKind,
      leadSessionId: textOfScope(record.leadSessionId),
    }))
  }
  if (written.idempotent === true) {
    // 早期版本 R6 [N6]：幂等命中 ⇒ 返回同一 scope；预绑定**只在新建生效**（幂等不重写账本；
    // 需补绑请用 scope_update bindChain/bindTicket，保持「只追加/调整 + 硬校验」单一入口）。
    // 早期版本 R6：显式 await 派生上下文（行为与 async IIFE 采纳等价；消除调用点歧义）。
    const stateAfterCreate = await readState(workspace)
    const scopesAfterCreate = scopes.normalizeScopes(stateAfterCreate)
    const sourcesAfterCreate = await readScopeSourcesOf(workspace, scopesAfterCreate, { onlyId: record.id })
    const createViewCtx = await scopeViewContextOf(workspace, stateAfterCreate, scopesAfterCreate, { sources: sourcesAfterCreate })
    return {
      ok: true,
      idempotent: true,
      workspace,
      scope: scopeBriefOf(record, createViewCtx),
      sourcePath: record.sourcePath || null,
      sourceSha256: record.sourceSha256 || null,
      noTicketsBuilt: true,
      ...(collectBindingRowsOf().length > 0 ? { prebound: [], bindingsIgnored: true } : {}),
      // N-4 R2：幂等命中不重写账本 ⇒ 显式 leadSessionId 同样不生效（与 bindings 先例一致：⛔ 静默写入）。
      ...(hasLeadSessionArg && leadSessionIdArg !== '' ? { leadSessionIdIgnored: true } : {}),
      // A2：自动 lead 也只在新建生效 ⇒ 幂等命中显式说明**未写**（⛔ 让调用方以为已自动成为 lead）。
      ...(leadSessionAuto !== undefined && leadSessionAuto.ok === true
        ? { leadSessionAuto: { ...leadSessionAuto, applied: false, reason: 'idempotent-hit' } }
        : {}),
      note: `幂等：同 title+sourcePath+hash（或 title+items 指纹）已存在 ⇒ 返回同一 scope；未建票。预绑定只在新建生效（幂等命中不重写；需补绑用 scope_update bindChain/bindTicket）。${hasLeadSessionArg && leadSessionIdArg !== '' ? ' leadSessionId 也只在新建生效（本次已忽略）⇒ 需改负责会话用 superagent_handover（scope_update 的 lead 写已拒绝）。' : ''}`,
    }
  }
  await appendEvent(workspace, {
    kind: scopes.SCOPE_EVENTS.CREATED,
    at: nowIso,
    scopeId: record.id,
    title: record.title,
    sourcePath: record.sourcePath || null,
    sourceSha256: record.sourceSha256 || null,
    itemCount: record.items.length,
    // N-4 R2：负责会话审计（仅写入时出现；旧事件逐字兼容）。
    ...(textOfScope(record.leadSessionId) === '' ? {} : { leadSessionId: textOfScope(record.leadSessionId) }),
    // 早期版本 / F9-B R2：新建 item 持久 state 审计（before=null；之后由 sync/update/票链驱动推进）。
    itemStates: record.items.map(item => ({ key: item.key, state: item.state ?? null })),
    // 2026-12-07（authz 记录批 R2）：授权等级强制存在（逐项快照）+ 非默认等级的升级审计（复用既有 kind，⛔ 新 kind）。
    itemAuthz: record.items.map(item => ({ key: item.key, authz: item.authz ?? scopes.SCOPE_AUTHZ_DEFAULT })),
    ...(createAuthzChanges.length > 0 ? { authzChanges: createAuthzChanges } : {}),
    needsReview: sourceRead === undefined ? [] : (sourceRead.parsed.needsReview ?? []),
    originSessionId,
  })
  // 早期版本 D2-R3（P5）④：scope 创建成功 ⇒ **上下文重整提醒/检查**（hook 执行体=index.js
  // `setToolHooks.scopeCreated` → context-attribution driver：记账 scopeReorgs + 唤醒 lead 重整归属；
  // fail-soft：hook 异常不影响 scope 创建结果）。
  await fireHook('scopeCreated', {
    workspace,
    scope: record,
    scopeId: record.id,
    itemKeys: (Array.isArray(record.items) ? record.items : []).map((item) => item?.key).filter((key) => typeof key === 'string' && key !== ''),
    originSessionId,
  })
  // C2 R-8d：scope 级单文件 A 档 ctx（item 级 A 档确定性聚合；默认 `.superagent/context/<scopeId>/_scope.md`）。
  // 仅新建路径；用户显式给 ctx 指针时以用户为准（不自动覆盖）。fail-soft：失败不阻断 scope 创建。
  let ctxAuto = null
  let ctxAutoWarning = ''
  if (ctxArg.present !== true) {
    try {
      const generated = await contextExport.generateScopeContextArchive({ workspace, scope: record })
      if (generated.ok === true) {
        // P1-3：指针写回＝`stampScopeCtx` **唯一写路径**（回填/巡检复用同一实现；⛔ 手改 state）。
        const stamped = await stampScopeCtx({ workspace, scopeId: record.id, path: generated.path, sha256: generated.sha256, bytes: generated.bytes })
        if (stamped.ok === true) {
          // 2026-12-02：追加**只读诊断**（只增不改既有键）——「只写不核」曾导致建了 5 个 scope 全是空骨架
          // 而调用方完全看不出（用户原话「你应该在建scope时提示一下…需要提前标以及核查ack」）。
          const ctxDiagnosis = {
            contentOk: generated.contentOk === true,
            skeletonItems: Array.isArray(generated.skeletonItems) ? generated.skeletonItems : [],
            emptyItems: Array.isArray(generated.emptyItems) ? generated.emptyItems : [],
          }
          ctxAuto = { path: generated.path, sha256: generated.sha256, bytes: generated.bytes, written: generated.written, rounds: generated.rounds, missingItemFiles: generated.missingItemFiles, ...ctxDiagnosis }
          if (ctxDiagnosis.contentOk !== true) {
            const itemCount = Array.isArray(record.items) ? record.items.length : 0
            const badCount = new Set([...ctxDiagnosis.skeletonItems, ...ctxDiagnosis.emptyItems]).size
            // ⛔ 不阻断建 scope（fail-soft 语义不变）：只给一行可见 warning。
            ctxAutoWarning = `scope/ctx-empty: ${itemCount} 个 item 中 ${badCount} 个无实质正文（骨架=${ctxDiagnosis.skeletonItems.length}、缺文件=${ctxDiagnosis.emptyItems.length}）⇒ ctx 只是骨架，注入等于没注入；请修正后 scope_sync 重建或按 ctx 正文通道重新生成（⛔ 不静默忽略）`
          }
          await appendEvent(workspace, {
            kind: scopes.SCOPE_EVENTS.UPDATED,
            at: new Date().toISOString(),
            scopeId: record.id,
            changed: ['ctx'],
            source: 'scope-ctx-autogen',
            ctx: { path: generated.path, sha256: generated.sha256, bytes: generated.bytes },
            ...(originSessionId === '' ? {} : { originSessionId }),
          })
        } else {
          ctxAuto = { ok: false, code: stamped.code ?? 'scope/ctx-record-failed', message: 'ctx 文件已生成但账本指针写入失败' }
        }
      } else {
        // fail-soft：无 item 级 A 档文件/生成失败 ⇒ 跳过（⛔ 不改 scope_create 返回体：旧行为逐字不变）。
        ctxAuto = null
      }
    } catch (error) {
      // fail-soft：生成异常 ⇒ 跳过（⛔ 不阻断 scope 创建、⛔ 不改旧返回体）。
      ctxAuto = null
    }
  }
  const state = await readState(workspace)
  const scopesList = scopes.normalizeScopes(state)
  const sources = await readScopeSourcesOf(workspace, scopesList, { onlyId: record.id })
  const freshScope = scopes.findScopeById(scopesList, record.id) ?? record
  const scopeView = scopeBriefOf(freshScope, await scopeViewContextOf(workspace, state, scopesList, { sources }))
  return {
    ok: true,
    idempotent: false,
    workspace,
    scope: scopeView,
    sourcePath: record.sourcePath || null,
    sourceSha256: record.sourceSha256 || null,
    ...(leadSessionAuto === undefined ? {} : { leadSessionAuto }),
    needsReview: sourceRead === undefined ? [] : (sourceRead.parsed.needsReview ?? []),
    diagnostics: sourceRead === undefined ? [] : (sourceRead.parsed.diagnostics ?? []),
    ...(prebound.length > 0 ? { prebound } : {}),
    ...(written.acceptanceFrozen !== undefined && written.acceptanceFrozen.frozen === true
      ? { acceptanceFrozen: { frozenAt: written.acceptanceFrozen.frozenAt, frozenBy: written.acceptanceFrozen.frozenBy } }
      : {}),
    ...(ctxArg.present === true ? { ctxSource: 'explicit' } : (ctxAuto !== null ? { ctxAuto } : {})),
    ...(ctxAutoWarning === '' ? {} : { warnings: [ctxAutoWarning] }),
    noTicketsBuilt: true,
    noItemStatusField: true,
    note: '解析后**不建票**（scope 永不预建票、**永不自动建票**）：未物化项对工单账本不可见；建链后用 scope_update bindChain 纳管，确需单独执行 ⇒ 秘书显式 superagent_scope_release 手动放行（唯一建票入口；无 auto/hold/冻结）。',
  }
}

/**
 * `superagent_scope_sync`：重解析 sourcePath 与账本对账（**幂等**）。
 * 新增项 = 自动授权入账（不建票）；删除/改 key ⇒ 原 item 保留 + note 追加
 * `deferred(reason:source-removed|source-changed)` + 事件 + 结果上报（⛔ 不静默删、不缩范围）；
 * 源缺失/不可读 ⇒ 结构化错误、fail-soft（不改账本）。
 */
async function scopeSyncTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const originSessionId = sessionIdOf(exec) ?? ''
  const stateBefore = await readState(workspace)
  const scopesList = scopes.normalizeScopes(stateBefore)
  const scope = scopes.findScopeById(scopesList, id)
  if (scope === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在（先用 superagent_scope_create 或 superagent_scope_list 确认）` }
  if (scope.sourcePath === '') return { ok: false, code: 'scope/no-source', message: `scope ${id} 无 sourcePath（items[] 建），无需 sync` }
  const read = await scopes.readScopeSourceParsed(workspace, scope.sourcePath)
  if (read.ok !== true) {
    return { ok: false, code: read.code, message: read.message, scopeId: id, sourcePath: scope.sourcePath, ledgerUnchanged: true, ...(read.diagnostics === undefined ? {} : { diagnostics: read.diagnostics }) }
  }
  const nowIso = new Date().toISOString()
  // 早期版本 / F9-B R2：sync 写侧上下文（新建项初值 / restore 复判 / 旧账本缺 state 回填共用）。
  // 只读派生上下文（源文档=刚解析结果；tickets/chains/scopes 来自事务前只读 state）。
  const syncViewCtx = await scopeViewContextOf(workspace, stateBefore, scopesList, { sources: { [id]: read } })
  // T-20261206-684：跨 scope 依赖门 —— 任一 scope 声明 `dependsOn` ⇒ 预读全部源文档（只读；目标完成谓词用；
  // 读失败 ⇒ 该目标按未完成，fail-closed）。无 dependsOn 的账本 ⇒ 零额外 IO、旧行为逐字不变。
  const depSourcesNeeded = scopesList.some((row) => isScopeObject(row) && Array.isArray(row.dependsOn) && row.dependsOn.length > 0)
  const depSources = depSourcesNeeded ? await readScopeSourcesOf(workspace, scopesList) : {}
  const applied = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const liveScopes = scopes.normalizeScopes(state)
    const live = scopes.findScopeById(liveScopes, id)
    if (live === undefined) return { ok: false, code: 'scope/not-found' }
    const stateCtx = {
      tickets: isScopeObject(state.tickets) ? state.tickets : {},
      chains: isScopeObject(state.chains) ? state.chains : {},
      scopes: liveScopes,
      ...(Number.isInteger(state.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
      ...(Object.keys(depSources).length === 0 ? {} : { sources: depSources }),
    }
    const report = scopes.applyParsedSourceToScope(live, read.parsed, { nowIso, by: originSessionId, stateCtx })
    // ① 新增项初值：与 create/add 同一判定（deps/gate；源文档 ✅ 依赖可满足 ⇒ ready）。
    const addedItems = live.items.filter((item) => isScopeObject(item) && report.added.includes(item.key))
    const initial = scopes.applyInitialScopeItemStatesOf(live, addedItems, { ...stateCtx, parsed: read.parsed })
    // ② 旧账本缺/非法 state 项按 B1 迁移规则补写（唯一映射 deriveScopeView → 5 态；只补缺失）。
    const backfill = scopes.backfillMissingScopeItemStatesOf(live, syncViewCtx)
    // ③ 早期版本 / F9-B R4 [R-1]：未物化 pending 项「依赖满足 ⇒ ready」复算（只升级；deps/gate 同判定）。
    const sourceMap = new Map((Array.isArray(read.parsed?.items) ? read.parsed.items : []).map((row) => [String(row?.key ?? ''), row]))
    const readiness = scopes.recomputeScopeItemReadinessOf(live, {
      tickets: stateCtx.tickets,
      chains: stateCtx.chains,
      scopes: stateCtx.scopes,
      sourceMap,
      sourceAvailable: true,
      nowIso,
      ...(Number.isInteger(state.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
      ...(Object.keys(depSources).length === 0 ? {} : { sources: depSources }),
    })
    // 早期版本 / F9-B R2：写盘前按白名单再归一一次（state 字段位置固定 ⇒ 重复 sync 逐字节 0 diff；
    // 回填/新增项在事务内是追加赋值，若不归一会与 normalize 的属性顺序不同）。
    const finalScope = scopes.normalizeScope(live)
    const index = state.scopes.findIndex(row => isScopeObject(row) && String(row.id ?? '') === id)
    if (index >= 0) state.scopes[index] = finalScope
    return { ok: true, scope: finalScope, report, initial, backfill, readiness }
  })
  if (applied.ok !== true) return applied
  const report = applied.report
  // 早期版本 / F9-B R2：state 变更审计（before/after；新建项 before=null）。仅变更项进事件。
  const stateChanges = [
    ...(Array.isArray(applied.initial?.plan) ? applied.initial.plan : [])
      .map((row) => ({ key: row.key, oldState: null, newState: row.to, cause: 'created' })),
    ...(Array.isArray(report.stateReset) ? report.stateReset : []).map((row) => ({ key: row.key, oldState: row.oldState, newState: row.newState, cause: 'restored' })),
    ...(Array.isArray(applied.backfill?.changed) ? applied.backfill.changed : []).map((row) => ({ key: row.key, oldState: null, newState: row.to, cause: 'backfill' })),
    // 早期版本 / F9-B R4 [R-1]：依赖满足复算（pending → ready；仅升级）。
    ...(Array.isArray(applied.readiness?.changed) ? applied.readiness.changed : []).map((row) => ({ key: row.key, oldState: row.from, newState: row.to, cause: 'readiness' })),
  ]
  await appendEvent(workspace, {
    kind: scopes.SCOPE_EVENTS.SYNCED,
    at: nowIso,
    scopeId: id,
    sourcePath: read.absolutePath,
    sourceSha256: read.sha256,
    sourceChanged: report.sourceChanged === true,
    added: report.added,
    deferred: report.deferred,
    changed: report.changed,
    undeferred: report.undeferred,
    needsReview: report.needsReview,
    // 早期版本 / F9-B R2：item.state 变更审计（before/after；仅变更时出现 ⇒ 旧事件形状兼容）。
    ...(stateChanges.length > 0 ? { stateChanges } : {}),
    originSessionId,
  })
  // 早期环 V [Q14 ⑤]：源文档同 key 再现 ⇒ 解除软删（excluded）+ 事件 `scope/item-restored`。
  if (Array.isArray(report.restored) && report.restored.length > 0) {
    await appendEvent(workspace, {
      kind: scopes.SCOPE_EVENTS.ITEM_RESTORED,
      at: nowIso,
      scopeId: id,
      keys: report.restored,
      restoredCount: report.restored.length,
      sourcePath: read.absolutePath,
      sourceSha256: read.sha256,
      originSessionId,
      // 早期版本 / F9-B R2：restore 同步清 abandoned 并复判（before/after 审计；⛔ 只清 excluded 一半）。
      ...(Array.isArray(report.stateReset) && report.stateReset.length > 0
        ? { stateChanges: report.stateReset.map((row) => ({ key: row.key, oldState: row.oldState, newState: row.newState })) }
        : {}),
      by: originSessionId === '' ? 'unknown' : originSessionId,
      note: '源文档同 key 再现 ⇒ 解除 excluded（恢复授权入账），并按 deps/gate 复判 item.state（abandoned 同步清除）',
    })
  }
  // 早期版本 F5 R2 [ring-plan §R2.2-2]：新增项 ⇒ host hook 生成初稿/增量 A 档 ctx + item.contextRefs 自动指针
  // （执行体=index.js `setToolHooks.scopeItemsChanged` → context-autogen；`fireHook` never throws ⇒ 失败不改本工具结果）。
  await fireHook('scopeItemsChanged', {
    workspace,
    scopeId: id,
    addedKeys: Array.isArray(report.added) ? [...report.added] : [],
    originSessionId,
  })
  // 早期版本 / 0.6.46 环1：`scopeViewContextOf` 是 async，
  // 漏 await ⇒ ctx 是 Promise（sources/tickets 读数丢失：sourceDone/done 归零、物化票误判 blocked，
  // 与 scope_list 不同口径）；此处必须 `await`（参照 scope_create/scope_list/release）。
  const stateAfter = await readState(workspace)
  const scopesAfter = scopes.normalizeScopes(stateAfter)
  const sources = await readScopeSourcesOf(workspace, scopesAfter, { onlyId: id })
  const scopeView = scopeBriefOf(applied.scope, await scopeViewContextOf(workspace, stateAfter, scopesAfter, { sources }))
  return {
    ok: true,
    workspace,
    scopeId: id,
    sourcePath: read.absolutePath,
    sourceSha256: read.sha256,
    sourceChanged: report.sourceChanged === true,
    added: report.added,
    changed: report.changed,
    deferred: report.deferred,
    undeferred: report.undeferred,
    restored: report.restored,
    needsReview: report.needsReview,
    diagnostics: read.parsed.diagnostics,
    // 早期版本 / F9-B R2：state 复判/补写明细（空数组 ⇒ 旧返回体兼容；⛔ 读侧派生不变）。
    stateReset: report.stateReset,
    stateChanges,
    // 早期版本 / F9-B R4 [R-1]：本次 sync 的 pending→ready 复算明细（空=无变化）。
    readinessChanges: Array.isArray(applied.readiness?.changed) ? applied.readiness.changed : [],
    scope: scopeView,
    noTicketsBuilt: true,
    note: report.deferred.length > 0
      ? `⚠ 上报：${report.deferred.length} 项在源文档被删除/改 key ⇒ 原 item 保留 + deferred(reason) 标记，待秘书手动处理（不自动建票）；面板可见，⛔ 不静默销项。`
      : '对账完成：新增项=自动授权入账（不建票；建票唯一入口=秘书手动 scope_release）。',
  }
}

// [O3-R2] 以下接原 tools-main.js:1276–2242 段（同一族，逐字移动）。

/**
 * `superagent_scope_list`：只读派生视图（**归 MAIN 面：秘书+总管可读**）。
 * 含派生状态 + 结构化阻塞原因 + 依赖树文本 + 进度 + source drift + 暂停/静默读数。
 * `compact:true` ⇒ 精简返回体（D12；默认缺省=false=全量，行为/字节不变）。
 * ⛔ 只读：不写账本、不建票、不改状态。
 */
async function scopeListTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { max: 80, fallback: '' })
  const compact = args?.compact === true
  if (args?.compact !== undefined && typeof args.compact !== 'boolean') {
    fail('superagent/invalid-args', '`compact` must be a boolean')
  }
  const state = await readState(workspace)
  const scopesList = scopes.normalizeScopes(state)
  if (scopesList.length === 0) {
    return { ok: true, workspace, scopes: [], note: '本工作区还没有授权范围账本（用 superagent_scope_create 从源文档建；scope 只记"还没建票的授权"）。' }
  }
  const selected = id === '' ? scopesList : [scopes.findScopeById(scopesList, id)]
  if (id !== '' && selected[0] === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在` }
  const sources = await readScopeSourcesOf(workspace, selected)
  const viewCtx = await scopeViewContextOf(workspace, state, scopesList, { sources })
  const views = selected.map(scope => scopes.deriveScopeView(scope, viewCtx))
  // 2026-12-07（authz 记录批 R2 / lead D2）：full detail 逐项补 `authzLabel`（authz 已由 publicItemOf 强制输出；
  // label 只在 detail/compact 视图层给，⛔ 不给 item 全链路加字段）。
  const detailViewOf = (view) => ({
    ...view,
    items: (Array.isArray(view.items) ? view.items : []).map(item => ({
      ...item,
      authzLabel: scopes.authzLabelOf(item.authz),
    })),
  })
  if (id !== '') {
    const view = detailViewOf(views[0])
    if (compact) {
      return {
        ok: true,
        workspace,
        compact: true,
        scope: compactScopeDetailOf(view),
        slotReading: slotReadingOf(viewCtx),
        pauseReading: viewCtx.pauseReading,
        silentReading: viewCtx.silentReading,
        omitted: [...SCOPE_LIST_COMPACT_OMITTED],
        note: `精简视图（items 只留 key/state/reason/gates 摘要；已省略 note/evidence/dependencyTree/sourceDrift 明细）；全量含 note 与明细，按需回捞：superagent_scope_list({id:"${view.id}"})。`,
      }
    }
    return {
      ok: true,
      workspace,
      scope: view,
      slotReading: slotReadingOf(viewCtx),
      pauseReading: viewCtx.pauseReading,
      silentReading: viewCtx.silentReading,
      // 早期版本 / F9-B R3：note 也按 dual-read 口径分流 —— 早期版本 / v1 兼容退役 R2 起 v1 读侧已 fail-closed
      // （生产 ctx 恒 v2）；v2 账本声明持久 item.state 权威（reason/gates 仍按事实派生）。
      note: (Number.isInteger(viewCtx.schemaVersion) && viewCtx.schemaVersion >= 2)
        ? '只读派生视图：**schemaVersion≥2 账本（现行 v7）**以持久 `item.state`（pending/ready/running/done/abandoned）为生命周期权威（reason/gates/evidence 仍按依赖/票/链/源事实派生；excluded 软删优先展示 deferred(excluded)）；缺失 state 项回退旧 8 态派生（混合账本）。sourceDone=源文档 ✅/完成时间（仅无票项）；needsUser(reason:needs-review)=源文档含糊行待秘书补口径。'
        : '只读派生视图：状态=deps 推导 + 物化后投影票状态（⛔ 无 item status 字段）；sourceDone=源文档 ✅/完成时间（仅无票项）；needsUser(reason:needs-review)=源文档含糊行待秘书补口径。（防御分支：v1 账本读侧已 fail-closed，须先跑 `node tools/migrate-v1-v2.mjs` 迁移。）',
    }
  }
  if (compact) {
    return {
      ok: true,
      workspace,
      compact: true,
      scopes: views.map(compactScopeSummaryOf),
      totalScopes: views.length,
      archivedCount: views.filter(view => view.archived === true).length,
      slotReading: slotReadingOf(viewCtx),
      pauseReading: { paused: viewCtx.pauseReading.paused, count: viewCtx.pauseReading.count },
      silentReading: { silent: viewCtx.silentReading.silent, count: viewCtx.silentReading.holds.length },
      omitted: [...SCOPE_LIST_COMPACT_OMITTED],
      note: `精简简报（省略 dependencyText/sourceDrift 明细）；逐项 key/state/reason/gates 摘要：superagent_scope_list({id:"<id>",compact:true})；全量：superagent_scope_list({id:"<id>"})。`,
    }
  }
  return {
    ok: true,
    workspace,
    scopes: views.map(view => scopes.scopeSummaryOf(view)),
    totalScopes: views.length,
    // 早期版本 / 0.6.45 环1：归档 scope 仍可见（含 archived 标记，⛔ 不删项）；
    // 单列 archivedCount 便于秘书区分「常驻口径」与「历史归档」。
    archivedCount: views.filter(view => view.archived === true).length,
    slotReading: slotReadingOf(viewCtx),
    pauseReading: { paused: viewCtx.pauseReading.paused, count: viewCtx.pauseReading.count },
    silentReading: { silent: viewCtx.silentReading.silent, count: viewCtx.silentReading.holds.length },
    note: '全量简报（id 省略；archived:true=已收口归档、面板常驻不显示，仍可只读查询）；要看逐项派生状态/阻塞原因/依赖树明细请传 id。',
  }
}

/**
 * `superagent_scope_update`：只追加/调整（⛔ 不能删项/加项）。
 * - itemKey：note 追加、evidence 追加、deps 调整（自环/未知 key/gate 未声明 ⇒ 拒绝）；
 * - gate：lead 显式断言 `gate:<name>` 已满足（**done + evidence 必填**；done:false 可重开）；
 * - 早期版本b / 0.6.41 环1 R1：`bindChain` / `bindTicket` 二选一 ⇒
 *   **纳管既有链/票**（只把目标 id 写进 item.chainId/item.ticketId 做只读投影；⛔ 不新建、不改目标、
 * 不写目标状态）。硬校验：itemKey 必填、目标存在+本工作区+非归档。
 * - 早期版本 S 环：删除 confirm 开关与「绑定窗口 `bindIntentAt`」派生（无自动放行驱动，不存在抢跑）。
 * - **早期版本 A7/7：允许改绑（覆盖旧绑定）** —— 同 kind 覆盖与跨 kind 覆盖均支持；
 * 跨 kind 覆盖时**同时清空另一类绑定**（一项同一时刻只保留 1 个绑定，⛔ 不做一项多绑）；
 *   「已有绑定且发生变化」时向 `item.bindingsHistory` 追加 `{from,to,at,by,kind,reason?}`（只增不删、
 * 上限 20 条、旧账本无字段 ⇒ 兼容）；投影/closureReady 仍按 `item.chainId/ticketId` **最新绑定**派生，
 * 旧绑定不再影响；审计复用 `scope/updated`（加 rebindFrom/rebindTo 字段，⛔ 不新增 kind）。
 */

async function scopeUpdateTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const itemKey = stringArg(args, 'itemKey', { max: scopes.SCOPE_LIMITS.key, fallback: '' })
  const gateName = stringArg(args, 'gate', { max: scopes.SCOPE_LIMITS.gate, fallback: '' })
  // 早期版本 / F9-B R2：显式 state 写入参数
  // （pending/ready/done/abandoned；done=人工确认完成、⛔ 不走 Q12 审核门；abandoned=显式废弃必须过 Q12 审核门；
  //  running 由票/链驱动，⛔ 不手写）。
  const nextStateArg = stringArg(args, 'state', { max: 40, fallback: '' })
  const stateReason = stringArg(args, 'reason', { max: scopes.SCOPE_LIMITS.reason, fallback: '' })
  // 2026-12-07（authz 记录批 R2）：item 授权等级写入（5 值）+ 升级原因（用户原话/批准记录）。
  // `authzReason` 只入审计事件 + item.note 一行，⛔ 不落 item 字段（lead D8）；降级/同值可空。
  const hasAuthzArg = Object.prototype.hasOwnProperty.call(args ?? {}, 'authz')
  const authzArg = hasAuthzArg ? stringArg(args, 'authz', { max: 40, fallback: '' }) : ''
  const authzReason = stringArg(args, 'authzReason', { max: scopes.SCOPE_LIMITS.reason, fallback: '' })
  // N-4 R2（T-20261206-683 环B 改口径）：`leadSessionId` 是 scope 级字段；**写路径已拒绝**——
  // 改负责会话的唯一入口 = `superagent_handover`（含 scope-only 无链分支）。这里在**任何参数层校验/
  // state 读/写之前**结构化拒绝（零写零事件；非法类型/超长也统一 redirect，⛔ 不给第二写面留缝）；
  // 读侧（scope_list/看板/normalizeScope）保留字段。
  const hasLeadSessionArg = Object.prototype.hasOwnProperty.call(args ?? {}, 'leadSessionId')
  if (hasLeadSessionArg) {
    const rawLead = args?.leadSessionId
    const requestedLeadSessionId = typeof rawLead === 'string'
      ? (rawLead.trim() === '' ? null : rawLead.trim().slice(0, scopes.SCOPE_LIMITS.leadSessionId))
      : (rawLead === null || rawLead === undefined ? null : '(非字符串，已拒绝)')
    return {
      ok: false,
      workspace,
      scopeId: id,
      code: 'scope/lead-write-via-handover',
      message: '改负责会话（scope.leadSessionId）的唯一入口是 superagent_handover（scope_update 只读/展示 lead，⛔ 不再写）',
      requestedLeadSessionId,
      nextActions: [
        `superagent_handover({scopeId:"${id}", toSessionId:"<新 root 会话>"})`,
        '新会话先发消息 attach 只证明 root 有效，≠ 授权；授权锚=当前 scope lead 发起（scope 无 lead ⇒ 先建 scope，⛔ createdBy 不兜底）',
        `只读查看负责会话：superagent_scope_list({id:"${id}"})`,
      ],
      ledgerUnchanged: true,
    }
  }
  // C2 / 2026-12-01（scope 三件套）：scope 级可选字段（summary/acceptance/deliverable/ctx）。
  // T-20261206-684：scope 级 `dependsOn`（跨 scope 依赖；[]=清空；与 itemKey/gate ⛔ 同传）。
  const hasDependsOnArg = Object.prototype.hasOwnProperty.call(args ?? {}, 'dependsOn')
  let dependsOnArg = []
  if (hasDependsOnArg) {
    if (!Array.isArray(args.dependsOn)) fail('superagent/invalid-args', '`dependsOn` must be an array of scope ids (S-…)')
    dependsOnArg = args.dependsOn.map((value) => {
      if (typeof value !== 'string' || value.trim() === '') fail('superagent/invalid-args', '`dependsOn[]` must be non-empty strings (scope ids like S-…)')
      return value.trim()
    })
  }
  // 与 leadSessionId 同属 scope 级 ⇒ ⛔ 不与 itemKey/gate 同传；与 leadSessionId 可同批（同属 scope 级）。
  const hasSummaryArg = Object.prototype.hasOwnProperty.call(args ?? {}, 'summary')
  const summaryArg = hasSummaryArg ? stringArg(args, 'summary', { max: scopes.SCOPE_LIMITS.summary, fallback: '' }) : ''
  const acceptanceArg = scopeAcceptanceArgOf(args)
  if (acceptanceArg.ok !== true) return acceptanceArg
  const deliverableArg = scopeDeliverableArgOf(args)
  if (deliverableArg.ok !== true) return deliverableArg
  const ctxArg = await scopeCtxArgOf(workspace, args)
  if (ctxArg.ok !== true) return ctxArg
  const hasScopeLevelEdit = hasLeadSessionArg || hasSummaryArg || hasDependsOnArg || acceptanceArg.present === true || deliverableArg.present === true || ctxArg.present === true
  if (itemKey === '' && gateName === '' && !hasScopeLevelEdit) fail('superagent/invalid-args', '`itemKey`, `gate`, `summary`, `dependsOn`, `acceptance`, `deliverable` or `ctx` is required')
  if (hasScopeLevelEdit && (itemKey !== '' || gateName !== '')) fail('superagent/invalid-args', '`summary`/`dependsOn`/`acceptance`/`deliverable`/`ctx` 是 scope 级字段：⛔ 不与 `itemKey`/`gate` 同传（请分两次调用）')
  if (itemKey !== '' && gateName !== '') fail('superagent/invalid-args', '`itemKey` and `gate` are mutually exclusive')
  if (nextStateArg !== '' && gateName !== '') fail('superagent/invalid-args', '`state` and `gate` are mutually exclusive')
  if (nextStateArg !== '' && itemKey === '') fail('superagent/invalid-args', '`itemKey` is required with `state`')
  if (nextStateArg !== '' && !scopes.isScopeItemManualState(nextStateArg)) {
    return {
      ok: false,
      code: 'scope/invalid-item-state',
      message: `state="${nextStateArg}" 不在显式写入白名单（仅 ${scopes.SCOPE_ITEM_MANUAL_STATES.join('/')}；running 由票/链驱动，⛔ 不手写）`,
      allowed: [...scopes.SCOPE_ITEM_MANUAL_STATES],
      ledgerUnchanged: true,
    }
  }
  // 2026-12-07（authz 记录批 R2）：authz 属 item 级 ⇒ 必须带 itemKey；与 gate 互斥（一次只写一类）。
  if (hasAuthzArg && itemKey === '') fail('superagent/invalid-args', '`itemKey` is required with `authz`')
  if (hasAuthzArg && gateName !== '') fail('superagent/invalid-args', '`authz` and `gate` are mutually exclusive')
  if (hasAuthzArg && !scopes.isScopeAuthzLevel(authzArg)) {
    return {
      ok: false,
      workspace,
      scopeId: id,
      code: 'scope/invalid-authz',
      message: `authz="${authzArg}" 非法：仅 ${scopes.SCOPE_AUTHZ_ORDER.join('/')}（⛔ 不猜语义、零写入）`,
      allowed: [...scopes.SCOPE_AUTHZ_ORDER],
      ledgerUnchanged: true,
    }
  }
  // 早期版本b R1：bindChain/bindTicket 二选一（不新增工具，仅本工具扩参；工具面计数不变）。
  const bindChainArg = stringArg(args, 'bindChain', { max: 80, fallback: '' })
  const bindTicketArg = stringArg(args, 'bindTicket', { max: 80, fallback: '' })
  if (bindChainArg !== '' && bindTicketArg !== '') fail('superagent/invalid-args', '`bindChain` and `bindTicket` are mutually exclusive (二选一)')
  const bindKind = bindChainArg !== '' ? 'chain' : (bindTicketArg !== '' ? 'ticket' : '')
  const bindId = bindKind === 'chain' ? bindChainArg : bindTicketArg
  if (nextStateArg !== '' && bindKind !== '') {
    fail('superagent/invalid-args', '`state` 与 `bindChain`/`bindTicket` 互斥（绑定即物化 ⇒ state 由票/链驱动，⛔ 手写会与票唯一权威冲突）')
  }
  if (bindKind !== '') {
    if (itemKey === '') fail('superagent/invalid-args', '`itemKey` is required with `bindChain`/`bindTicket`')
    if (bindKind === 'chain' && !/^C-[A-Za-z0-9._-]{1,79}$/.test(bindChainArg)) fail('superagent/invalid-args', '`bindChain` must be a chain id like C-20261118-024')
    if (bindKind === 'ticket' && !/^T-[A-Za-z0-9._-]{1,79}$/.test(bindTicketArg)) fail('superagent/invalid-args', '`bindTicket` must be a ticket id like T-20261118-097')
  }
  // 早期环 V [Q18 ⑨/⑩]：item 级 contextRefs（含顺序；结构归一复用 T 环实现）+ bindChain(ringIndex)
  // 按环精确投影（0-based，与 chain.tasks 下标一致；未给 ⇒ 链级投影向后兼容）。
  const contextRefsArg = scopeItemContextRefsArgOf(args)
  if (contextRefsArg.ok !== true) fail(contextRefsArg.code ?? 'superagent/invalid-args', contextRefsArg.message)
  const ringIndexArg = intArg(args, 'ringIndex', { min: 0, max: LIMITS.chainTasks, fallback: undefined })
  if (ringIndexArg !== undefined && bindKind !== 'chain') fail('superagent/invalid-args', '`ringIndex` 只能与 `bindChain` 同用（按环精确投影；ticket 绑定不支持）')
  const note = stringArg(args, 'note', { max: scopes.SCOPE_LIMITS.note, fallback: '' })
  const evidence = Array.isArray(args?.evidence) ? args.evidence : undefined
  if (evidence !== undefined) {
    for (const path of evidence) {
      if (typeof path !== 'string' || path.trim() === '') fail('superagent/invalid-args', '`evidence[]` must be non-empty strings (file paths)')
    }
  }
  const hasDeps = Object.prototype.hasOwnProperty.call(args ?? {}, 'deps')
  let deps
  if (hasDeps) {
    if (!Array.isArray(args.deps)) fail('superagent/invalid-args', '`deps` must be an array of strings')
    deps = args.deps.map(value => {
      if (typeof value !== 'string' || value.trim() === '') fail('superagent/invalid-args', '`deps[]` must be non-empty strings')
      return value.trim()
    })
  }
  const gateDone = args?.done !== false
  const nowIso = new Date().toISOString()
  const originSessionId = sessionIdOf(exec) ?? ''
  // 早期版本b R1：绑定前置校验 + 同值幂等短路（读路径只读；命中 no-op ⇒ 零写入/零事件，不进 withState）。
  if (bindKind !== '') {
    const stateBefore = await readState(workspace)
    const scopesBefore = scopes.normalizeScopes(stateBefore)
    const scopeBefore = scopes.findScopeById(scopesBefore, id)
    if (scopeBefore === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在` }
    if (scopeBefore.archived === true) return { ok: false, code: 'scope/archived', message: `scope ${id} 已归档，⛔ 不可再绑定链/票（绑定属更新写路径）` }
    const itemBefore = scopeBefore.items.find(row => row.key === itemKey)
    if (itemBefore === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${id} 无 item ${itemKey}（⛔ scope_update 不能加项；新增走源文档+scope_sync）` }
    if (itemBefore.excluded === true && bindKind !== '') {
      return { ok: false, code: 'scope/item-excluded', message: `item ${itemKey} 已软删（excluded）⇒ ⛔ 不可再绑定链/票（源文档再现用 scope_sync 解除）`, ledgerUnchanged: true }
    }
    // N-4 R2：单一归属硬校验（目标已被其它 scope 绑定 ⇒ 拒绝 + 给占用方；同 scope 幂等放行）。
    const targetBefore = validateBindTargetOf(stateBefore, workspace, bindKind, bindId, { enforceSingleOwner: true, selfScopeId: id, scopes: scopesBefore })
    if (targetBefore.ok !== true) return targetBefore
    // 早期环 V [Q18 ⑩]：ringIndex 越界 ⇒ 结构化拒绝（0-based；total = tasks.length 或回退 ticketIds.length）。
    if (bindKind === 'chain' && ringIndexArg !== undefined) {
      const boundChain = isScopeObject(stateBefore.chains) ? stateBefore.chains[bindId] : undefined
      const ringTotal = Array.isArray(boundChain?.tasks) && boundChain.tasks.length > 0
        ? boundChain.tasks.length
        : (Array.isArray(boundChain?.ticketIds) ? boundChain.ticketIds.length : 0)
      if (ringIndexArg >= ringTotal) {
        return {
          ok: false,
          code: 'scope/ring-index-out-of-range',
          message: `ringIndex=${ringIndexArg} 越界：链 ${bindId} 共 ${ringTotal} 环（0-based 合法范围 0..${ringTotal - 1}）⇒ ⛔ 不写绑定`,
          chainId: bindId,
          ringIndex: ringIndexArg,
          ringTotal,
          ledgerUnchanged: true,
        }
      }
    }
    // 早期版本 A7/7：不再拒绝「已绑定另一类」——允许改绑覆盖（跨 kind 覆盖时清空另一字段；
    // 一项同一时刻只保留 1 个绑定，⛔ 不做一项多绑）。非法目标仍由 validateBindTargetOf fail-closed 拒绝。
    const otherField = bindKind === 'chain' ? 'ticketId' : 'chainId'
    const otherValue = otherField === 'ticketId' ? itemBefore.ticketId : itemBefore.chainId
    const sameValue = bindKind === 'chain' ? itemBefore.chainId : itemBefore.ticketId
    // 早期环 V [Q18 ⑩]：同链 + 同 ringIndex 才是 no-op（ringIndex 变化 ⇒ 需要写）。
    const currentRing = Number.isInteger(itemBefore.ringIndex) ? itemBefore.ringIndex : undefined
    const ringSame = bindKind === 'chain'
      ? (ringIndexArg !== undefined ? currentRing === ringIndexArg : currentRing === undefined)
      : currentRing === undefined
    const contextRefsSame = contextRefsArg.present !== true
      || JSON.stringify(contextRefsArg.refs) === JSON.stringify(Array.isArray(itemBefore.contextRefs) ? itemBefore.contextRefs : [])
    const noOtherEdits = note === '' && evidence === undefined && deps === undefined && contextRefsSame
    if (typeof sameValue === 'string' && sameValue === bindId && (typeof otherValue !== 'string' || otherValue === '') && ringSame && noOtherEdits) {
      return {
        ok: true,
        workspace,
        scopeId: id,
        itemKey,
        changed: [],
        idempotent: true,
        noop: true,
        ...(bindKind === 'chain'
          ? { bound: { chainId: bindId, ...(ringIndexArg !== undefined ? { ringIndex: ringIndexArg } : {}) } }
          : { bound: { ticketId: bindId } }),
        note: '幂等：同值绑定/同 ringIndex no-op（零写入/零事件；绑定仅变化写，同值不重复审计）。',
      }
    }
  }
  // 早期版本 / F9-B R2：显式 state 前置门（只读预检 + 幂等短路 + abandoned 的 Q12 审核门）。
  // ⛔ 未过审核门绝不进 withState；abandoned 复用既有 `scopeAudit` hook（kind=drop 的项级审核口径：
  // 未物化/无依赖/理由充分），⛔ 不新增审核 kind、⛔ 不绕过。
  let stateAudit = null
  if (nextStateArg !== '') {
    const stateDoc = await readState(workspace)
    const stateDocScopes = scopes.normalizeScopes(stateDoc)
    const scopeStateBefore = scopes.findScopeById(stateDocScopes, id)
    if (scopeStateBefore === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在`, ledgerUnchanged: true }
    const planned = scopes.planScopeItemStateWriteOf(scopeStateBefore, itemKey, nextStateArg, {
      tickets: stateDoc.tickets,
      chains: stateDoc.chains,
    })
    if (planned.ok !== true) return { ok: false, workspace, scopeId: id, itemKey, ledgerUnchanged: true, ...planned }
    const otherEdits = note !== '' || evidence !== undefined || deps !== undefined || contextRefsArg.present === true
    if (planned.changed !== true && otherEdits !== true) {
      return {
        ok: true,
        workspace,
        scopeId: id,
        itemKey,
        changed: [],
        idempotent: true,
        noop: true,
        oldState: planned.oldState,
        newState: planned.newState,
        note: planned.alreadyExcluded === true
          ? '幂等：item 已软删（excluded）且 state=abandoned（changed:false；零写入/零事件）。'
          : '幂等：state 与目标同值（changed:false；零写入/零事件）。',
      }
    }
    if (nextStateArg === scopes.SCOPE_ITEM_PERSISTED_STATE.ABANDONED && planned.changed === true) {
      const sources = await readScopeSourcesOf(workspace, stateDocScopes, { onlyId: id })
      const viewCtx = await scopeViewContextOf(workspace, stateDoc, stateDocScopes, { sources })
      const viewBefore = scopes.deriveScopeView(scopeStateBefore, viewCtx)
      const itemView = viewBefore.items.find((row) => row.key === itemKey) ?? null
      // 复用 drop 口径的**单一**审核投影（未物化/无依赖/理由充分；⛔ 不复制第二套投影）。
      const gate = await scopeItemDropAuditOf(workspace, {
        scopeId: id,
        scope: scopeStateBefore,
        viewBefore,
        item: {
          key: itemKey,
          title: planned.item?.title ?? null,
          state: itemView?.state ?? null,
          reason: itemView?.reason ?? null,
          ticketId: planned.item?.ticketId ?? null,
          chainId: planned.item?.chainId ?? null,
          persistedState: planned.oldState,
          // 早期版本 / F9-B R4：已物化历史停票项收口（需求取消，非失败/完成）——审核口径按 abandon 分支，
          // 快照附「票/链全终态 + 非 done」证据；⛔ 不走普通 drop（未物化）标准。
          // 早期版本 / F9-C R3：`materialized` 以绑定字段事实判定（单一来源 scopes.isMaterializedScopeItemOf），
          // 未物化/已物化由 Q12 按此分流（⛔ 只凭 gate 返回值推断）。
          ...(nextStateArg === scopes.SCOPE_ITEM_PERSISTED_STATE.ABANDONED
            ? {
              abandon: true,
              materialized: scopes.isMaterializedScopeItemOf(planned.item),
              ...(planned.materializedAbandon?.terminal !== undefined ? { terminal: planned.materializedAbandon.terminal } : {}),
            }
            : {}),
        },
        reason: stateReason === '' ? 'scope_update 显式废弃（state=abandoned；需求取消，非失败/完成）' : stateReason,
        originSessionId,
        agent: exec?.agent,
      })
      if (gate.ok !== true) return { workspace, scopeId: id, itemKey, ...gate }
      stateAudit = gate.audit
    }
  }
  // 2026-12-07（authz 记录批 R2）：authz 前置预检（只读 + 幂等短路；升级无 reason ⇒ 结构化拒绝、零写入）。
  // 事务内还有二次复核（防跨进程读-写窗口），口径同源。
  let authzPlan = null
  if (hasAuthzArg) {
    const stateForAuthz = await readState(workspace)
    const scopeForAuthz = scopes.findScopeById(scopes.normalizeScopes(stateForAuthz), id)
    if (scopeForAuthz === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在`, ledgerUnchanged: true }
    if (scopeForAuthz.archived === true) {
      return { ok: false, workspace, scopeId: id, code: 'scope/archived', message: `scope ${id} 已归档（归档=只读终态）⇒ ⛔ 不可再改 item authz`, ledgerUnchanged: true }
    }
    const itemForAuthz = scopeForAuthz.items.find(row => row.key === itemKey)
    if (itemForAuthz === undefined) {
      return { ok: false, code: 'scope/item-not-found', message: `scope ${id} 无 item ${itemKey}（⛔ scope_update 不能加项；新增走源文档+scope_sync）`, ledgerUnchanged: true }
    }
    const oldAuthz = scopes.isScopeAuthzLevel(itemForAuthz.authz) ? textOfScope(itemForAuthz.authz) : scopes.SCOPE_AUTHZ_DEFAULT
    if (scopes.isAuthzUpgradeOf(oldAuthz, authzArg) && authzReason === '') {
      return {
        ok: false,
        workspace,
        scopeId: id,
        itemKey,
        code: 'scope/authz-reason-required',
        message: `authz ${oldAuthz}→${authzArg} 属升级：必须带 authzReason（用户原话/批准记录；⛔ 秘书不得自行升级）`,
        oldAuthz,
        newAuthz: authzArg,
        allowed: [...scopes.SCOPE_AUTHZ_ORDER],
        ledgerUnchanged: true,
      }
    }
    const authzSame = oldAuthz === authzArg
    const hasOtherItemEdits = note !== '' || evidence !== undefined || deps !== undefined
      || contextRefsArg.present === true || nextStateArg !== '' || bindKind !== ''
    if (authzSame && hasOtherItemEdits !== true) {
      return {
        ok: true,
        workspace,
        scopeId: id,
        itemKey,
        changed: [],
        idempotent: true,
        noop: true,
        oldAuthz,
        newAuthz: authzArg,
        authzReason: authzReason === '' ? null : authzReason,
        note: '幂等：authz 与目标同值（changed:false；零写入/零事件）。',
      }
    }
    authzPlan = { oldAuthz, newAuthz: authzArg, authzReason, by: originSessionId }
  }
  // T-20261206-684：跨 scope 依赖**预检**（存在/本区/未归档/自环/环/≤20；`withState` 前 fail-closed ⇒ 零写入）。
  if (hasDependsOnArg) {
    const stateForDepends = await readState(workspace)
    const scopesForDepends = scopes.normalizeScopes(stateForDepends)
    const liveForDepends = scopes.findScopeById(scopesForDepends, id)
    if (liveForDepends === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在`, ledgerUnchanged: true }
    if (liveForDepends.archived === true) {
      return { ok: false, workspace, scopeId: id, code: 'scope/archived', message: `scope ${id} 已归档（归档=只读终态）⇒ ⛔ 不可再改 dependsOn`, ledgerUnchanged: true }
    }
    const depCheck = scopes.validateScopeDependsOnOf(dependsOnArg, { scopes: scopesForDepends, selfId: id })
    if (depCheck.ok !== true) {
      return {
        ok: false,
        workspace,
        scopeId: id,
        code: depCheck.code,
        message: depCheck.message,
        errors: depCheck.errors,
        ...(depCheck.cycle === undefined ? {} : { cycle: depCheck.cycle }),
        ledgerUnchanged: true,
      }
    }
    dependsOnArg = depCheck.dependsOn
  }
  // C2 R-1：acceptance 冻结后改 ⇒ **只读预检拒绝 + 审计**（进 withState 前返回 ⇒ 账本零写入；
  // 事务内仍有二次防御检查，防跨进程读-写窗口）。
  if (hasSummaryArg || hasDependsOnArg || acceptanceArg.present === true || deliverableArg.present === true || ctxArg.present === true) {
    // 归档 scope 只读终态：新字段写入同样拒绝（预检零写入；事务内二次防御）。
    const stateForFields = await readState(workspace)
    const scopeForFields = scopes.findScopeById(scopes.normalizeScopes(stateForFields), id)
    if (scopeForFields === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在`, ledgerUnchanged: true }
    if (scopeForFields.archived === true) {
      return { ok: false, code: 'scope/archived', message: `scope ${id} 已归档（归档=只读终态）⇒ ⛔ 不可再改 scope 级字段（summary/dependsOn/acceptance/deliverable/ctx）`, scopeId: id, ledgerUnchanged: true }
    }
  }
  if (acceptanceArg.present === true) {
    const stateForFrozen = await readState(workspace)
    const scopeForFrozen = scopes.findScopeById(scopes.normalizeScopes(stateForFrozen), id)
    if (scopeForFrozen !== undefined && scopeForFrozen.archived !== true && scopes.isScopeAcceptanceFrozenOf(scopeForFrozen)) {
      if (scopes.acceptanceContentKeyOf(acceptanceArg.acceptance) !== scopes.acceptanceContentKeyOf(scopeForFrozen.acceptance)) {
        const frozen = scopes.normalizeAcceptanceOf(scopeForFrozen.acceptance)
        const rejection = {
          ok: false,
          code: 'scope/acceptance-frozen',
          message: `acceptance 已冻结（frozenAt=${textOfScope(frozen?.frozenAt)} frozenBy=${textOfScope(frozen?.frozenBy)}）：执行前冻结的验收契约 ⛔ 不可修改；如确需调整 ⇒ 走审计/新建 scope（⛔ 静默改口径）`,
          workspace,
          scopeId: id,
          scopeTitle: textOfScope(scopeForFrozen.title),
          frozenAt: textOfScope(frozen?.frozenAt),
          frozenBy: textOfScope(frozen?.frozenBy),
          ...(textOfScope(scopeForFrozen.leadSessionId) === '' ? {} : { leadSessionId: textOfScope(scopeForFrozen.leadSessionId) }),
          requested: acceptanceArg.acceptance,
          ledgerUnchanged: true,
        }
        await appendEvent(workspace, scopes.buildAcceptanceFrozenEventOf({
          action: 'rejected',
          scopeId: id,
          scopeTitle: textOfScope(scopeForFrozen.title),
          trigger: 'update',
          at: nowIso,
          originSessionId,
          frozenAt: rejection.frozenAt,
          frozenBy: rejection.frozenBy,
          leadSessionId: rejection.leadSessionId,
          requested: acceptanceArg.acceptance,
          message: rejection.message,
        }))
        return rejection
      }
    }
  }
  const updated = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const liveScopes = scopes.normalizeScopes(state)
    const live = scopes.findScopeById(liveScopes, id)
    if (live === undefined) return { ok: false, code: 'scope/not-found' }
    const changed = []
    let resultItem = null
    let resultGate = null
    let bound = null
    let rebound = null
    let stateApplied = null
    let authzApplied = null
    let leadSessionApplied = null
    let acceptanceFrozen = null
    let scopeFields = null
    // N-4 R2（T-20261206-683）：负责会话写分支已删除——改 lead 唯一入口=handover（本工具早退拒绝）。
    // C2 / 2026-12-01（scope 三件套）：scope 级字段写入（summary/acceptance/deliverable/ctx）。
    // acceptance 冻结后改 ⇒ 结构化拒绝（事务内判定；审计在事务外落一行，⛔ 不改账本）。
    if (hasSummaryArg || hasDependsOnArg || acceptanceArg.present === true || deliverableArg.present === true || ctxArg.present === true) {
      if (live.archived === true) {
        return { ok: false, code: 'scope/archived', message: `scope ${id} 已归档（归档=只读终态）⇒ ⛔ 不可再改 scope 级字段（summary/dependsOn/acceptance/deliverable/ctx）` }
      }
      scopeFields = {}
      if (hasDependsOnArg) {
        const currentDeps = (Array.isArray(live.dependsOn) ? live.dependsOn : []).map((value) => textOfScope(value)).filter((value) => value !== '')
        if (JSON.stringify(currentDeps) !== JSON.stringify(dependsOnArg)) {
          if (dependsOnArg.length === 0) delete live.dependsOn
          else live.dependsOn = [...dependsOnArg]
          changed.push('dependsOn')
          scopeFields.dependsOn = dependsOnArg.length === 0 ? null : [...dependsOnArg]
        }
      }
      if (hasSummaryArg) {
        const current = textOfScope(live.summary)
        if (summaryArg === '') {
          if (current !== '') { delete live.summary; changed.push('summary'); scopeFields.summary = null }
        } else if (current !== summaryArg) {
          live.summary = summaryArg
          changed.push('summary')
          scopeFields.summary = summaryArg
        }
      }
      if (acceptanceArg.present === true) {
        const currentKey = scopes.acceptanceContentKeyOf(live.acceptance)
        const nextKey = scopes.acceptanceContentKeyOf(acceptanceArg.acceptance)
        if (nextKey !== currentKey) {
          if (scopes.isScopeAcceptanceFrozenOf(live)) {
            const frozen = scopes.normalizeAcceptanceOf(live.acceptance)
            return {
              ok: false,
              code: 'scope/acceptance-frozen',
              message: `acceptance 已冻结（frozenAt=${textOfScope(frozen?.frozenAt)} frozenBy=${textOfScope(frozen?.frozenBy)}）：执行前冻结的验收契约 ⛔ 不可修改；如确需调整 ⇒ 走审计/新建 scope（⛔ 静默改口径）`,
              scopeId: id,
              scopeTitle: live.title,
              frozenAt: textOfScope(frozen?.frozenAt),
              frozenBy: textOfScope(frozen?.frozenBy),
              ...(textOfScope(live.leadSessionId) === '' ? {} : { leadSessionId: textOfScope(live.leadSessionId) }),
              requested: acceptanceArg.acceptance,
              ledgerUnchanged: true,
            }
          }
          live.acceptance = acceptanceArg.acceptance
          changed.push('acceptance')
          scopeFields.acceptance = acceptanceArg.acceptance
        }
      }
      if (deliverableArg.present === true) {
        const current = isScopeObject(live.deliverable) ? live.deliverable : null
        if (JSON.stringify(current) !== JSON.stringify(deliverableArg.deliverable)) {
          live.deliverable = deliverableArg.deliverable
          changed.push('deliverable')
          scopeFields.deliverable = deliverableArg.deliverable
        }
      }
      if (ctxArg.present === true) {
        const current = isScopeObject(live.ctx) ? live.ctx : null
        if (JSON.stringify(current) !== JSON.stringify(ctxArg.pointer)) {
          live.ctx = ctxArg.pointer
          changed.push('ctx')
          scopeFields.ctx = ctxArg.pointer
        }
      }
    }
    if (gateName !== '') {
      const gate = live.gates.find(row => row.name === gateName)
      if (gate === undefined) {
        return { ok: false, code: 'scope/unknown-gate', message: `gate "${gateName}" 未在 scope ${id} 声明（gates[] 无此项；⛔ 不允许口头依赖）`, guidance: `先在 create 的 gates[] 声明 gate，或改源文档后 scope_sync` }
      }
      if (gateDone) {
        if (evidence === undefined || evidence.length === 0) {
          return { ok: false, code: 'scope/gate-evidence-required', message: `标注 gate "${gateName}" done 必须带 evidence[]（文件路径）` }
        }
        gate.doneAt = nowIso
        gate.by = originSessionId
        gate.evidence = [...new Set([...(Array.isArray(gate.evidence) ? gate.evidence : []), ...evidence.map(value => value.trim())])]
        if (note !== '') gate.note = `${gate.note === undefined ? '' : `${gate.note}\n`}[${nowIso}] ${note}`
        changed.push('gate.done')
      } else {
        delete gate.doneAt
        gate.by = null
        gate.evidence = []
        if (note !== '') gate.note = `${gate.note === undefined ? '' : `${gate.note}\n`}[${nowIso}] reopen: ${note}`
        changed.push('gate.reopen')
      }
      resultGate = gate
    } else if (itemKey !== '') {
      const item = live.items.find(row => row.key === itemKey)
      if (item === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${id} 无 item ${itemKey}（⛔ scope_update 不能加项；新增走源文档+scope_sync）` }
      // 早期环 V [Q14/Q18 ⑨]：软删项不可再绑定链/票（⛔ 已排除项不进调度）；contextRefs 可继续维护（恢复路径）。
      if (item.excluded === true && bindKind !== '') {
        return { ok: false, code: 'scope/item-excluded', message: `item ${itemKey} 已软删（excluded）⇒ ⛔ 不可再绑定链/票（源文档再现用 scope_sync 解除）` }
      }
      // 2026-12-07（authz 记录批 R2）：授权等级写入（事务内复核升级 reason；同值 no-op 不写 note/事件）。
      if (authzPlan !== null) {
        if (live.archived === true) {
          return { ok: false, code: 'scope/archived', message: `scope ${id} 已归档（归档=只读终态）⇒ ⛔ 不可再改 item authz` }
        }
        const currentAuthz = scopes.isScopeAuthzLevel(item.authz) ? textOfScope(item.authz) : scopes.SCOPE_AUTHZ_DEFAULT
        if (scopes.isAuthzUpgradeOf(currentAuthz, authzPlan.newAuthz) && authzPlan.authzReason === '') {
          return {
            ok: false,
            code: 'scope/authz-reason-required',
            message: `authz ${currentAuthz}→${authzPlan.newAuthz} 属升级：必须带 authzReason（用户原话/批准记录；⛔ 秘书不得自行升级）`,
            oldAuthz: currentAuthz,
            newAuthz: authzPlan.newAuthz,
            allowed: [...scopes.SCOPE_AUTHZ_ORDER],
            ledgerUnchanged: true,
          }
        }
        if (currentAuthz !== authzPlan.newAuthz) {
          item.authz = authzPlan.newAuthz
          scopes.appendScopeItemAuthzNoteOf(item, {
            oldAuthz: currentAuthz,
            newAuthz: authzPlan.newAuthz,
            authzReason: authzPlan.authzReason,
            by: originSessionId,
          })
          authzApplied = {
            oldAuthz: currentAuthz,
            newAuthz: authzPlan.newAuthz,
            authzReason: authzPlan.authzReason,
            by: originSessionId,
          }
          changed.push('authz')
        }
      }
      // 早期版本 / F9-B R2：显式 state 写入（事务内复核；审核门已在事务外通过）。
      if (nextStateArg !== '') {
        const stateWrite = scopes.applyScopeItemStateWriteOf(live, itemKey, nextStateArg, {
          by: originSessionId,
          at: nowIso,
          ctx: { tickets: state.tickets, chains: state.chains },
        })
        if (stateWrite.ok !== true) return stateWrite
        if (stateWrite.changed === true) {
          changed.push('state')
          stateApplied = {
            oldState: stateWrite.oldState,
            newState: stateWrite.newState,
            ...(stateWrite.materializedAbandon === undefined
              ? {}
              : { materialized: true, terminal: stateWrite.materializedAbandon.terminal }),
          }
        }
      }
      if (note !== '') {
        item.note = `${item.note === '' ? '' : `${item.note}\n`}[${nowIso}] ${note}`
        changed.push('note')
      }
      if (evidence !== undefined) {
        item.evidence = [...new Set([...(Array.isArray(item.evidence) ? item.evidence : []), ...evidence.map(value => value.trim())])]
        changed.push('evidence')
      }
      // 早期版本 F5 R2 [单源收敛]：item 级 contextRefs 写入改走 `scopes.setItemContextRefs`（replace 模式=原覆盖语义；
      // F5 自动指针走 merge 模式；⛔ 不保留第二套写路径）。
      if (contextRefsArg.present === true) {
        const refsWritten = scopes.setItemContextRefs(live, itemKey, contextRefsArg.refs, { mode: 'replace' })
        if (refsWritten.ok !== true) return { ok: false, code: refsWritten.code, message: refsWritten.message }
        if (refsWritten.changed === true) changed.push('contextRefs')
      }
      if (deps !== undefined) {
        // 早期版本 R1：deps 编辑校验前对 trialItems **sanitize**——
        // 只保留校验器契约字段（key/title/deps/resource），剥离运行期字段（ticketId/chainId/note/evidence/depsEditedAt/...）。
        // 根因：旧实现把账本原样行（插件回写的 ticketId/chainId）喂给 validateScopeInput，而校验器对任何非空
        // ticketId 一律返回 scope/item-ticket-forbidden ⇒ 只要 scope 有票绑定项，deps 永远改不了。
        // ⛔ validateScopeInput 本体不改：创建路径与「新增项禁填 ticketId」语义完全不变（本路径是既有项编辑，
        // 绑定字段由插件回写、不是用户输入）。
        const contractItemOf = (row, nextDeps) => {
          const trial = { key: row.key, title: row.title, deps: nextDeps }
          if (row.resource !== undefined) trial.resource = row.resource
          return trial
        }
        const trialItems = live.items.map(row => row.key === itemKey ? contractItemOf(row, deps) : contractItemOf(row, row.deps))
        const validation = scopes.validateScopeInput({ items: trialItems, gates: live.gates, resources: live.resources })
        if (validation.ok !== true) return { ok: false, code: validation.code, message: validation.message, errors: validation.errors }
        // 早期环 V [Q14]：deps 不得引用已软删（excluded）项（已排除项不可作为可满足依赖 ⇒ 会永久阻断收口）。
        const excludedKeySet = new Set(live.items.filter(row => row.excluded === true).map(row => row.key))
        const badDep = deps.find((token) => {
          const name = token.startsWith('gate:') || token.startsWith('resource:') ? '' : token
          return name !== '' && name !== itemKey && excludedKeySet.has(name)
        })
        if (badDep !== undefined) {
          return { ok: false, code: 'scope/dep-excluded', message: `deps 引用已软删项 "${badDep}" ⇒ ⛔ 不允许（先处理该项：源文档再现 scope_sync 恢复，或改 deps）`, dep: badDep }
        }
        item.deps = deps
        item.depsEditedAt = nowIso
        changed.push('deps')
      }
      // 早期版本b R1：绑定既有链/票（只写 item.chainId/item.ticketId 只读绑定；⛔ 不写目标状态/不加持久字段）。
      // 早期版本 A7/7：允许改绑覆盖（同 kind / 跨 kind）；跨 kind 时清空另一字段（同时只保留 1 个绑定）；
      // 「已有绑定且变化」⇒ bindingsHistory 追加 {from,to,at,by,kind,reason?}（上限 20，只增不删）。
      if (bindKind !== '') {
        if (live.archived === true) return { ok: false, code: 'scope/archived', message: `scope ${id} 已归档，⛔ 不可再绑定链/票` }
        // N-4 R2：事务内二次单一归属复核（防读-写窗口内账本被其它写者改动；与预检同源）。
        const target = validateBindTargetOf(state, workspace, bindKind, bindId, { enforceSingleOwner: true, selfScopeId: id, scopes: scopes.normalizeScopes(state) })
        if (target.ok !== true) return target
        // 早期版本 [单源]：绑定写路径抽到 `applyScopeBindOf`（建链自动归属共用；字段语义逐字不变，
        // 含 bindChain(ringIndex) 按环精确投影 / bindTicket 清 ringIndex / 改绑 bindingsHistory ≤20）。
        const bindWrite = applyScopeBindOf(live, item, bindKind, bindId, {
          ...(bindKind === 'chain' ? { ringIndex: ringIndexArg } : {}),
          by: originSessionId,
          at: nowIso,
          note,
        })
        if (bindWrite.ok !== true) return bindWrite
        for (const field of bindWrite.changed) changed.push(field)
        bound = bindWrite.bound
        rebound = bindWrite.rebound
        // C2 R-8a：纳管既有链/票＝首次物化 ⇒ 同事务冻结 acceptance（无 acceptance/已冻结 ⇒ no-op）。
        const frozen = scopes.freezeScopeAcceptanceOf(live, { by: originSessionId, at: nowIso, leadSessionId: textOfScope(live.leadSessionId) })
        if (frozen.frozen === true) {
          acceptanceFrozen = frozen
          changed.push('acceptanceFrozen')
        }
      }
      if (bindKind === '' || changed.length > 0) item.updatedAt = nowIso
      resultItem = item
    }
    live.updatedAt = nowIso
    const index = state.scopes.findIndex(row => isScopeObject(row) && String(row.id ?? '') === id)
    if (index >= 0) state.scopes[index] = live
    // 早期版本 / F9-B R4：**纳管既有票/链 ⇒ item.state=running（目标已 done ⇒ done）**（同事务、幂等）。
    // 与票状态机/链终态共用同一驱动实现；⛔ 本工具不手写 running/done。
    const bindDriven = bindKind === 'ticket'
      ? applyTicketDrivenItemStatesOf(state, { ticketId: bindId, at: nowIso, source: 'scope-bind-ticket' })
      : (bindKind === 'chain'
        ? applyChainDrivenItemStatesOf(state, { chainId: bindId, at: nowIso, source: 'scope-bind-chain' })
        : { changed: [] })
    return {
      ok: true,
      changed,
      item: resultItem,
      gate: resultGate,
      scope: live,
      bound,
      rebound,
      stateApplied,
      authzApplied,
      stateChanges: bindDriven.changed,
      leadSession: leadSessionApplied,
      acceptanceFrozen,
      scopeFields,
    }
  })
  if (updated.ok !== true) {
    // C2 R-1：冻结后改 acceptance ⇒ 拒绝审计一行（复用 kind `scope/acceptance-frozen`；⛔ 不改账本）。
    if (updated.code === 'scope/acceptance-frozen') {
      await appendEvent(workspace, scopes.buildAcceptanceFrozenEventOf({
        action: 'rejected',
        scopeId: id,
        scopeTitle: updated.scopeTitle,
        trigger: 'update',
        at: nowIso,
        originSessionId,
        frozenAt: updated.frozenAt,
        frozenBy: updated.frozenBy,
        leadSessionId: updated.leadSessionId,
        requested: updated.requested,
        message: updated.message,
      }))
    }
    return updated
  }
  // C2 R-1：首次物化冻结审计（release/bind 路径；action=frozen）。
  if (updated.acceptanceFrozen !== null && updated.acceptanceFrozen !== undefined && updated.acceptanceFrozen.frozen === true) {
    await appendEvent(workspace, scopes.buildAcceptanceFrozenEventOf({
      action: 'frozen',
      scopeId: id,
      scopeTitle: updated.scope?.title,
      trigger: bindKind === 'chain' ? 'bind-chain' : (bindKind === 'ticket' ? 'bind-ticket' : 'update'),
      at: nowIso,
      originSessionId,
      frozenAt: updated.acceptanceFrozen.frozenAt,
      frozenBy: updated.acceptanceFrozen.frozenBy,
      frozenByKind: updated.acceptanceFrozen.frozenByKind,
      leadSessionId: textOfScope(updated.scope?.leadSessionId),
    }))
  }
  // 早期版本b R1：绑定 no-op（幂等）不写审计事件——「仅变化写」；旧路径（无 bind）保持原有写事件行为不变。
  const bindNoop = bindKind !== '' && updated.changed.length === 0
  if (!bindNoop) {
    await appendEvent(workspace, {
      kind: scopes.SCOPE_EVENTS.UPDATED,
      at: nowIso,
      scopeId: id,
      ...(itemKey !== '' ? { itemKey } : {}),
      ...(gateName !== '' ? { gate: gateName, gateDone } : {}),
      // 复用既有 kind（⛔ 不新增事件 kind）；绑定审计只加字段：bind=chain|ticket + bindId
      // + D16 改绑审计 rebindFrom/rebindTo（仅改绑时出现，旧事件逐字兼容）。
      ...(bindKind !== ''
        ? {
          bind: bindKind,
          bindId,
          ...(updated.rebound !== null && updated.rebound !== undefined
            ? { rebindFrom: updated.rebound.from, rebindTo: updated.rebound.to }
            : {}),
        }
        : {}),
      // 早期版本 / F9-B R2：显式 state 写入的 before/after 审计字段
      // （scopeId/itemKey/oldState/newState/reason/by/at；at 已在事件顶层；abandoned 附 Q12 审核结论）。
      ...(updated.stateApplied !== null && updated.stateApplied !== undefined
        ? {
          oldState: updated.stateApplied.oldState,
          newState: updated.stateApplied.newState,
          reason: stateReason === '' ? 'explicit-state-write' : stateReason,
          by: originSessionId === '' ? 'unknown' : originSessionId,
          ...(updated.stateApplied.materialized === true
            ? { materialized: true, terminal: Array.isArray(updated.stateApplied.terminal) ? updated.stateApplied.terminal : [] }
            : {}),
          ...(stateAudit !== null
            ? { audit: { auditId: stateAudit.auditId, state: stateAudit.state, contextInheritance: stateAudit.contextInheritance, reasonCount: Array.isArray(stateAudit.reasons) ? stateAudit.reasons.length : 0 } }
            : {}),
        }
        : {}),
      // 2026-12-07（authz 记录批 R2）：授权等级写入审计（复用既有 `scope/updated`；⛔ 不新增 kind）。
      // oldAuthz/newAuthz/authzReason/by 四字段与既有 oldState/newState/reason/by 同构。
      ...(updated.authzApplied !== null && updated.authzApplied !== undefined
        ? {
          oldAuthz: updated.authzApplied.oldAuthz,
          newAuthz: updated.authzApplied.newAuthz,
          authzReason: updated.authzApplied.authzReason === '' ? null : updated.authzApplied.authzReason,
          by: updated.authzApplied.by === '' ? 'unknown' : updated.authzApplied.by,
        }
        : {}),
      // 早期版本 / F9-B R4：纳管既有票/链触发的 item.state 驱动（before/after；复用既有 scope/updated kind）。
      ...(Array.isArray(updated.stateChanges) && updated.stateChanges.length > 0 ? { stateChanges: updated.stateChanges } : {}),
      // N-4 R2：负责会话审计（scope 级字段；清空 ⇒ leadSessionIdCleared:true；旧事件逐字兼容）。
      ...(updated.leadSession !== null && updated.leadSession !== undefined
        ? {
          leadSessionId: updated.leadSession.cleared ? null : updated.leadSession.sessionId,
          ...(updated.leadSession.cleared ? { leadSessionIdCleared: true } : {}),
        }
        : {}),
      // C2 / 2026-12-01（scope 三件套）：scope 级字段写入审计（仅变化时出现；⛔ 不改既有字段语义）。
      ...(updated.scopeFields !== null && updated.scopeFields !== undefined
        ? {
          scopeFields: {
            ...(updated.scopeFields.summary !== undefined ? { summary: updated.scopeFields.summary } : {}),
            // T-20261206-684：跨 scope 依赖写入审计（清空 ⇒ null；仅变化时出现）。
            ...(updated.scopeFields.dependsOn !== undefined ? { dependsOn: updated.scopeFields.dependsOn } : {}),
            ...(updated.scopeFields.acceptance !== undefined ? { acceptance: updated.scopeFields.acceptance } : {}),
            ...(updated.scopeFields.deliverable !== undefined ? { deliverable: updated.scopeFields.deliverable } : {}),
            ...(updated.scopeFields.ctx !== undefined ? { ctx: updated.scopeFields.ctx } : {}),
          },
        }
        : {}),
      changed: updated.changed,
      originSessionId,
    })
  }
  // 2026-12-05（A 档 ctx 链路修复 / 触发点①）：**scope_update 提交后**刷新 scope 级 `_scope.md`。
  // - 位置：`withState` 事务（:1012）与审计事件之后 ⇒ after-commit（⛔ 事务内做文件 IO）；
  // - 该 scope 已归档 ⇒ 不刷新（⛔ 回补历史 scope）；
  // - fail-soft + 不 await（`fireAndForget`）：失败只 trace，⛔ 不改本工具返回值、⛔ 不阻断调用方；
  // - 残余（如实 trace，⛔ 伪装成功）：`scope/ctx-no-item-files`（无 item 级 A 档文件可聚合）、
  //   `scope/ctx-manual-handwritten`（手写 `_scope.md` **拒覆盖**，既有保护不变）。
  try {
    const ctxScope = updated.scope !== null && updated.scope !== undefined ? updated.scope : null
    if (ctxScope === null || ctxScope.archived !== true) {
      await refreshScopeContextsAfterScopeChange({ workspace, scopeIds: [id], deps: { readState }, fireAndForget: true })
    }
  } catch (error) {
    // 永不抛：刷新失败不影响 scope_update 结果。
  }
  // 2026-12-05（A 环 ci-unified-address）：bindChain 成功后**强制寻址注入**（review §5-A6 / §9-Q4 推荐 A）：
  // 新内部 hook `scopeChainBound`（⛔ 新事件 kind / settings / schema），after-commit 触发（⛔ 事务内做 IO）。
  // 幂等：同值绑定在上方 no-op 短路（不重复触发）；换环/改绑 ⇒ 注入键含 ring/taskKey 去重。
  // fail-soft：hook 未接线/抛错 ⇒ 返回体不加字段、绑定结果不变（fireHook 本身 never throws，另加 try 防御）。
  let boundContextInjection
  if (bindKind === 'chain' && !bindNoop) {
    try {
      boundContextInjection = await fireHook('scopeChainBound', {
        workspace,
        scopeId: id,
        itemKey,
        chainId: bindId,
        ...(ringIndexArg === undefined ? {} : { ringIndex: ringIndexArg }),
        originSessionId,
      })
    } catch {
      boundContextInjection = undefined
    }
  }
  // 早期版本 / 0.6.46 环1：同上，`scopeViewContextOf` 必须 await
  // （否则返回的 counts/progress 与同一 state 上 scope_list 不同口径）。
  const stateAfter = await readState(workspace)
  const scopesAfter = scopes.normalizeScopes(stateAfter)
  const sources = await readScopeSourcesOf(workspace, scopesAfter, { onlyId: id })
  return {
    ok: true,
    workspace,
    scopeId: id,
    ...(itemKey !== '' ? { itemKey } : {}),
    ...(gateName !== '' ? { gate: updated.gate } : {}),
    ...(bindKind !== ''
      ? {
        bound: updated.bound ?? (bindKind === 'chain' ? { chainId: bindId } : { ticketId: bindId }),
        idempotent: updated.changed.length === 0,
        ...(updated.rebound !== null && updated.rebound !== undefined ? { rebound: updated.rebound } : {}),
      }
      : {}),
    changed: updated.changed,
    // N-4 R2：负责会话变更只读回显（清空 ⇒ leadSessionId:null + cleared:true；未变更路径不出现）。
    ...(updated.leadSession !== null && updated.leadSession !== undefined
      ? {
        leadSessionId: updated.leadSession.cleared ? null : updated.leadSession.sessionId,
        ...(updated.leadSession.cleared ? { cleared: true } : {}),
      }
      : {}),
    // 早期版本 / F9-B R2：显式 state 返回体（before/after；abandoned 附审核结论）。
    ...(updated.stateApplied !== null && updated.stateApplied !== undefined
      ? {
        oldState: updated.stateApplied.oldState,
        newState: updated.stateApplied.newState,
        ...(updated.stateApplied.materialized === true
          ? { materialized: true, terminal: Array.isArray(updated.stateApplied.terminal) ? updated.stateApplied.terminal : [] }
          : {}),
        ...(stateAudit !== null ? { audit: stateAudit } : {}),
      }
      : {}),
    ...(updated.authzApplied !== null && updated.authzApplied !== undefined
      ? {
        oldAuthz: updated.authzApplied.oldAuthz,
        newAuthz: updated.authzApplied.newAuthz,
        ...(updated.authzApplied.authzReason === '' ? {} : { authzReason: updated.authzApplied.authzReason }),
      }
      : {}),
    ...(Array.isArray(updated.stateChanges) && updated.stateChanges.length > 0 ? { stateChanges: updated.stateChanges } : {}),
    // C2 / 2026-12-01（scope 三件套）：scope 级字段只读回显（仅本次写入且变化时出现）。
    ...(updated.scopeFields !== null && updated.scopeFields !== undefined && Object.keys(updated.scopeFields).length > 0
      ? {
        ...(updated.scopeFields.summary !== undefined ? { summary: updated.scopeFields.summary } : {}),
        ...(updated.scopeFields.dependsOn !== undefined ? { dependsOn: updated.scopeFields.dependsOn } : {}),
        ...(updated.scopeFields.acceptance !== undefined ? { acceptance: updated.scopeFields.acceptance } : {}),
        ...(updated.scopeFields.deliverable !== undefined ? { deliverable: updated.scopeFields.deliverable } : {}),
        ...(updated.scopeFields.ctx !== undefined ? { ctx: updated.scopeFields.ctx } : {}),
      }
      : {}),
    ...(updated.acceptanceFrozen !== null && updated.acceptanceFrozen !== undefined && updated.acceptanceFrozen.frozen === true
      ? { acceptanceFrozen: { frozenAt: updated.acceptanceFrozen.frozenAt, frozenBy: updated.acceptanceFrozen.frozenBy, frozenByKind: updated.acceptanceFrozen.frozenByKind } }
      : {}),
    // A 环：bindChain 强制注入的 additive 回显（仅在 hook 实际接线且 attempted 时出现；skip 时含 skipped/reason）。
    ...(isScopeObject(boundContextInjection) && boundContextInjection.attempted === true && isScopeObject(boundContextInjection.contextInjection)
      ? { contextInjection: boundContextInjection.contextInjection }
      : {}),
    scope: scopeBriefOf(updated.scope, await scopeViewContextOf(workspace, stateAfter, scopesAfter, { sources })),
    note: nextStateArg !== ''
      ? '显式 state 写入（pending/ready/done/abandoned；done=人工确认完成、不走 Q12 审核门；abandoned=显式废弃已过 Q12 审核门；running 由票/链驱动，⛔ 不手写；restore 由 scope_sync 复判）。'
      : (bindKind !== ''
        ? '纳管既有链/票：item 只读投影目标状态（⛔ 不新建票/链、不改目标状态）；允许改绑覆盖（同一时刻只保留 1 个绑定，历史见 item.bindingsHistory；同值幂等 no-op）。'
        : (authzPlan !== null
          ? (updated.authzApplied === null || updated.authzApplied === undefined
            ? 'authz 同值 no-op（changed 不含 authz；未写 note/审计）。'
            : '授权等级写入：item.authz 落库 + note 追加 `[authz] <old>→<new>｜reason=…｜by=…` + `scope/updated` 审计 oldAuthz/newAuthz/authzReason/by（⛔ 不做执行层/硬拦；升级须用户原话/批准记录）。')
          : 'scope 级字段（summary/dependsOn/acceptance/deliverable/ctx）只追加/调整：acceptance 首次物化时冻结（冻结后 ⛔ 改）；deliverable 链终态后回填（可覆盖，每次写审计）；ctx 只接受已存在文件指针（sha256/bytes 实算校验）；dependsOn=跨 scope 依赖（存在/本区/未归档/自环/环/≤20 硬校验；[]=清空）。负责会话只读；改 lead 走 superagent_handover。')),
  }
}

/**
 * `superagent_scope_release`：**唯一建票入口 = lead 显式手动放行**（早期版本 S 环：无自动放行驱动）。
 * 建 1 票并走**与 superagent_ticket_create 同一派发链**（`ticketCreated` hook）。
 * ⛔ 已物化/deferred(source-removed|source-changed) 不可放行；其余 gate 按手动 override 处理（结果记录 fromState/reasons）。
 */
async function scopeReleaseTool(ctx, args, exec, face) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const key = stringArg(args, 'key', { required: true, max: scopes.SCOPE_LIMITS.key })
  const reason = stringArg(args, 'reason', { max: scopes.SCOPE_LIMITS.reason, fallback: '' })
  const originSessionId = sessionIdOf(exec)
  const nowIso = new Date().toISOString()
  // 预读派生视图（记录 override 前的 gates 读数；只读）
  const stateBefore = await readState(workspace)
  const scopesBefore = scopes.normalizeScopes(stateBefore)
  const scopeBefore = scopes.findScopeById(scopesBefore, id)
  if (scopeBefore === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在` }
  const sources = await readScopeSourcesOf(workspace, scopesBefore, { onlyId: id })
  const viewCtx = await scopeViewContextOf(workspace, stateBefore, scopesBefore, { sources })
  const view = scopes.deriveScopeView(scopeBefore, viewCtx)
  const itemView = view.items.find(item => item.key === key)
  if (itemView === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${id} 无 item ${key}` }
  // 早期环 V [Q14]：软删（excluded）项**不可 release/不放行**（不参与调度；等价 deferred 非阻断）。
  if (itemView.excluded === true) {
    return {
      ok: false,
      code: 'scope/item-excluded',
      message: `item ${key} 已软删（excluded；reason=${textOfScope(itemView.droppedReason) || '-'}）⇒ ⛔ 不可 release/不放行；源文档同 key 再现 ⇒ scope_sync 解除 excluded 后再放行`,
      workspace,
      scopeId: id,
      itemKey: key,
      excluded: true,
      droppedAt: itemView.droppedAt ?? null,
      ledgerUnchanged: true,
    }
  }
  // T-20261206-684：**跨 scope 依赖门**（硬拒绝，非手动 override；D3「门要有约束力」）。
  // 只拦**未物化**项（无 ticketId/chainId）——已物化在飞项不因后补依赖被卡死（R1-review §3.2）；
  // 位置在 `withState` 之前 ⇒ `ledgerUnchanged:true`（零票/零事件/零 state 字节变化）。
  const depGate = scopes.scopeDependencyReleaseGateOf(view, itemView)
  if (depGate.blocked === true) {
    return {
      ok: false,
      code: 'scope/dep-blocked',
      message: `scope ${id} 的跨 scope 依赖未完成（blockedBy=${depGate.blockedBy.join(',')}）⇒ ⛔ 不可 release；等依赖 scope 收口后再放行（门开时会自动通知其 leadSessionId）`,
      workspace,
      scopeId: id,
      itemKey: key,
      blockedBy: depGate.blockedBy,
      ledgerUnchanged: true,
    }
  }
  // 依赖目标的源文档（事务内复核用；仅 dependsOn 非空时预读，只读）。
  const releaseDepSources = Array.isArray(view.dependsOn) && view.dependsOn.length > 0
    ? await readScopeSourcesOf(workspace, scopesBefore)
    : {}
  // 早期环 V [Q18 ⑨]：**未绑定链** item 的 release 门禁——`contextRefs`（动工前必读上下文指针）不可为空，
  // 且 refs 文件必须存在（与 T 环 create 校验**同源实现** `context-refs.js`；⛔ 不重复写两套）。
  // 已绑定链的 item：上下文单一来源＝链环卡 `contextRefs`（T 环建链时已硬校验）⇒ 本层不重复要求。
  const releaseItemRow = scopeBefore.items.find(row => row.key === key)
  const releaseBoundChainId = textOfScope(releaseItemRow?.chainId)
  // 并发基线可见性 B2 前置条件：`contextRefsInputOf` 的解析结果**提到块外**，事务内才看得见
  // （原来在 `releaseBoundChainId === ''` 块内 ⇒ 建票时拿不到 ⇒ scope 票丢 contextRefs）。
  let releaseRefsResolved = { refs: [], entries: [] }
  if (releaseBoundChainId === '') {
    const releaseRefs = Array.isArray(releaseItemRow?.contextRefs) ? releaseItemRow.contextRefs : []
    if (releaseRefs.length === 0) {
      return {
        ok: false,
        code: 'scope/context-required',
        message: `item ${key} 未绑定链且未声明 item 级 contextRefs（动工前必读上下文指针）⇒ ⛔ 不可 release；先用 scope_update({id,itemKey:"${key}",contextRefs:["任务上下文/README.md","…/T-x.md",…]}) 写入（顺序＝README→任务文件→相关指针）后重试。已绑定链 item 用环卡 contextRefs 单一来源（免本层）`,
        workspace,
        scopeId: id,
        itemKey: key,
        ledgerUnchanged: true,
        needsContextRefs: true,
        contextRefsField: 'contextRefs',
      }
    }
    const releaseRefsChecked = await contextRefsInputOf(workspace, releaseRefs, { field: 'contextRefs' })
    if (releaseRefsChecked.ok !== true) {
      return await contextRefsRejectPayload(workspace, releaseRefsChecked, { tool: 'scope_release', scopeId: id, itemKey: key })
    }
    // 沿用既有解析结果（⛔ 不新增第二套 refs 存在性校验）；事务内按此落票。
    releaseRefsResolved = {
      refs: Array.isArray(releaseRefsChecked.refs) ? releaseRefsChecked.refs : [],
      entries: Array.isArray(releaseRefsChecked.entries) ? releaseRefsChecked.entries : [],
    }
  }
  // ---------------------------------------------------------------------------
  // 早期版本 R1（环＝监控锚点）：**无链派执行者 ⇒ 事务前硬拒绝**（与 `ticket_create` 出口同口径）。
  // 授权：`docs/授权范围-2026-12-04-scope-release-无链派发门禁.md`（用户原话「修」，2026-12-04 18:58）。
  //  - 判据/拒绝载荷**同源** `chain-required.js#chainRequiredRejectPayloadOf`（⛔ 不复制判据、⛔ 不新写文案）；
  //  - **必须在 `withState` 之前**（`withState` 必写 `updatedAt` ⇒ 事务内拒绝做不到 `ledgerUnchanged:true`），
  //    且早于任何 `appendEvent`/`fireHook` ⇒ 零票/零事件/零 hook/零 state 字节变化；
  //  - route 与 `scopes.js#buildReleaseTicketInput`（`item.route==='manager' ? 'manager' : SCOPE_DEFAULT_ROUTE`）
  //    **同式**（`SCOPE_DEFAULT_ROUTE==='executor'`）；`chainId` = item 的 bindChain 结果（已绑链 ⇒ 白名单 `in-chain`，不误伤）；
  //  - 位置取舍：放在既有 excluded/contextRefs 门禁之后、**读侧 defer 短路之后**（顺序见下块），
  //    保留现盘优先级（缺 refs 仍先报 `scope/context-required`/`context/missing`，既有断言不误伤）；
  //    **本门禁的实际触发放在 defer 短路之后**（`releaseChainRequiredReject` 在此只算、不 return）：
  //    deferred 项是「源文档已删/改 key 的僵尸项」，应先报 `scope/item-deferred`（A2 整改实测：先 return 门禁 ⇒ m63-28 撞 chain-required）；
  //  - 返回体**原样**是 `ticket_create` 的拒绝载荷（⛔ 不塞 scopeId/itemKey）⇒ 两入口逐字段同构。
  // ---------------------------------------------------------------------------
  const releaseChainRequiredReject = chainRequiredRejectPayloadOf(
    {
      route: releaseItemRow?.route === 'manager' ? 'manager' : 'executor',
      chainId: releaseBoundChainId,
      face: typeof face === 'string' ? face : '',
    },
    { workspace },
  )
  // ---------------------------------------------------------------------------
  // 总管裁定（A1 §3.2 + A2 卡）：**读侧 defer 短路**——放在门禁**之前**、`withState` 之前。
  //  - 判据同源复用 `scopes.deferInfoOf` + `scopes.SCOPE_REASONS`（⛔ 不新写第二套逻辑；事务内同名检查仍在，防两次读之间被 drop）；
  //  - 固定顺序：excluded → contextRefs → **defer(读侧)** → chainRequired → withState；
  //  - 事务前返回 ⇒ 零写（`ledgerUnchanged:true`）；载荷与事务内 `scope/item-deferred` 同 code/同 message。
  // ---------------------------------------------------------------------------
  const deferInfo = scopes.deferInfoOf(releaseItemRow)
  if (deferInfo !== null && (deferInfo.reason === scopes.SCOPE_REASONS.SOURCE_REMOVED || deferInfo.reason === scopes.SCOPE_REASONS.SOURCE_CHANGED)) {
    return {
      ok: false,
      code: 'scope/item-deferred',
      message: `item ${key} 已被源文档删除/改 key（deferred:${deferInfo.reason}）⇒ ⛔ 不放行（不缩范围≠扩大范围；请改源文档或上报）`,
      workspace,
      scopeId: id,
      itemKey: key,
      ledgerUnchanged: true,
    }
  }
  if (releaseChainRequiredReject !== undefined) return releaseChainRequiredReject
  const released = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const liveScopes = scopes.normalizeScopes(state)
    const live = scopes.findScopeById(liveScopes, id)
    if (live === undefined) return { ok: false, code: 'scope/not-found' }
    const item = live.items.find(row => row.key === key)
    if (item === undefined) return { ok: false, code: 'scope/item-not-found' }
    // 早期环 V [Q14]：事务内复核（防两次读之间被 drop）⇒ excluded 不可放行。
    if (item.excluded === true) return { ok: false, code: 'scope/item-excluded', message: `item ${key} 已软删（excluded）⇒ ⛔ 不可 release` }
    if (typeof item.ticketId === 'string' && item.ticketId !== '') {
      return { ok: false, code: 'scope/already-materialized', message: `item ${key} 已物化（ticketId=${item.ticketId}）；幂等：同 item 不放行两次` }
    }
    // T-20261206-684：**事务内复核**跨 scope 依赖（防两次读之间依赖变化；失败 ⇒ 零建票/零写）。
    if (textOfScope(item.chainId) === '') {
      const liveDepReading = scopes.scopeDependenciesReadingOf(live, {
        tickets: isScopeObject(state.tickets) ? state.tickets : {},
        chains: isScopeObject(state.chains) ? state.chains : {},
        scopes: liveScopes,
        ...(Number.isInteger(state.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
        ...(Object.keys(releaseDepSources).length === 0 ? {} : { sources: releaseDepSources }),
      })
      if (liveDepReading.blockedBy.length > 0) {
        const blockedIds = liveDepReading.blockedBy.map((row) => textOfScope(row?.id)).filter((value) => value !== '')
        return {
          ok: false,
          code: 'scope/dep-blocked',
          message: `scope ${id} 的跨 scope 依赖未完成（blockedBy=${blockedIds.join(',')}）⇒ ⛔ 不可 release（事务内复核）`,
          blockedBy: blockedIds,
          ledgerUnchanged: true,
        }
      }
    }
    const defer = scopes.deferInfoOf(item)
    if (defer !== null && (defer.reason === scopes.SCOPE_REASONS.SOURCE_REMOVED || defer.reason === scopes.SCOPE_REASONS.SOURCE_CHANGED)) {
      return { ok: false, code: 'scope/item-deferred', message: `item ${key} 已被源文档删除/改 key（deferred:${defer.reason}）⇒ ⛔ 不放行（不缩范围≠扩大范围；请改源文档或上报）` }
    }
    const create = apiOf(tickets, ['createTicket', 'create'])
    const ticket = asTicket(create(state, scopes.buildReleaseTicketInput(live, item, {
      originSessionId: originSessionId ?? '',
      workspaceRoot: workspace,
      via: 'manual',
      nowIso,
      // 并发基线可见性 B2 前置条件：未绑定链的 item ⇒ 其 item 级 contextRefs 随票落账
      // （已绑定链 ⇒ `releaseRefsResolved` 保持空 ⇒ 不写；createTicket 白名单本就支持这两字段）。
      contextRefs: releaseRefsResolved.refs,
      contextRefsResolved: releaseRefsResolved.entries,
    })))
    item.ticketId = ticket.id
    item.updatedAt = nowIso
    live.updatedAt = nowIso
    const index = state.scopes.findIndex(row => isScopeObject(row) && String(row.id ?? '') === id)
    if (index >= 0) state.scopes[index] = live
    // 早期版本 / F9-B R4：**派单/建票 ⇒ item.state=running**（预绑定已 done 票 ⇒ done；同事务、幂等）。
    // 与 tickets.transition 共用同一驱动实现（⛔ 不另写第二套映射）。
    const driven = applyTicketDrivenItemStatesOf(state, {
      ticketId: ticket.id,
      at: nowIso,
      source: 'scope-release',
    })
    // C2 R-8a：首次 release（首次物化）⇒ 同事务冻结 acceptance（无 acceptance/已冻结 ⇒ no-op）。
    const acceptanceFrozen = scopes.freezeScopeAcceptanceOf(live, { by: originSessionId ?? '', at: nowIso, leadSessionId: textOfScope(live.leadSessionId) })
    return { ok: true, ticket: JSON.parse(JSON.stringify(ticket)), scope: live, item, stateChanges: driven.changed, acceptanceFrozen }
  })
  if (released.ok !== true) return released
  const ticket = released.ticket
  // C2 R-1/R-8a：release 首次物化冻结审计（action=frozen）。
  if (released.acceptanceFrozen !== undefined && released.acceptanceFrozen.frozen === true) {
    await appendEvent(workspace, scopes.buildAcceptanceFrozenEventOf({
      action: 'frozen',
      scopeId: id,
      scopeTitle: released.scope?.title,
      trigger: 'release',
      at: nowIso,
      originSessionId: originSessionId ?? '',
      frozenAt: released.acceptanceFrozen.frozenAt,
      frozenBy: released.acceptanceFrozen.frozenBy,
      frozenByKind: released.acceptanceFrozen.frozenByKind,
      leadSessionId: textOfScope(released.scope?.leadSessionId),
    }))
  }
  await appendEvent(workspace, scopes.buildReleasedEvent({
    scope: scopeBefore,
    item: released.item,
    ticketId: ticket.id,
    gates: {
      via: 'manual',
      overridden: true,
      fromState: itemView.state,
      reasons: itemView.reasons,
      gates: itemView.gates,
    },
    via: 'manual',
    at: nowIso,
    originSessionId: originSessionId ?? '',
    stateChanges: released.stateChanges,
  }))
  // 同一派发链：复用 ticketCreate 的 ticketCreated hook（manager→assignManagerTicket / executor→startWorker）
  const hookResult = await fireHook('ticketCreated', {
    workspace,
    ticket,
    route: ticket.route,
    originSessionId,
    agent: exec?.agent,
  })
  let liveTicket = ticket
  try {
    const fresh = await readState(workspace)
    const found = fresh?.tickets?.[ticket.id]
    if (isScopeObject(found)) liveTicket = plain(found)
  } catch { /* 读不到 ⇒ 用创建快照 */ }
  return {
    ok: true,
    workspace,
    scopeId: id,
    itemKey: key,
    ticketId: ticket.id,
    route: ticket.route,
    ticket: liveTicket,
    overridden: {
      via: 'manual-release',
      reason: reason || 'manual-release',
      fromState: itemView.state,
      fromReasons: itemView.reasons,
      gates: itemView.gates,
    },
    hookResult: hookResult === undefined ? null : hookResult,
    ...(Array.isArray(released.stateChanges) && released.stateChanges.length > 0 ? { stateChanges: released.stateChanges } : {}),
    ...(released.acceptanceFrozen !== undefined && released.acceptanceFrozen.frozen === true
      ? { acceptanceFrozen: { frozenAt: released.acceptanceFrozen.frozenAt, frozenBy: released.acceptanceFrozen.frozenBy, frozenByKind: released.acceptanceFrozen.frozenByKind } }
      : {}),
    note: '手动放行 override：已建 1 票并走与 superagent_ticket_create 同一派发链（ticketCreated hook）；幂等（同 item 不放行两次）。',
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.45 环1：授权范围账本「已收口 scope 归档」（仅秘书面）
//
// 语义：归档=**标记/只读隐藏**（⛔ 不删项、⛔ 不手改 state 结构）；写路径只走 `withState`
// （`archived:true` + `archivedAt`/`archivedBy`/`archivedNote`）；审计复用既有 `scope/updated`
// （changed:["archived"]，⛔ 不新增事件 kind —— m70-15 冻结既有 kind 集合）。
// 门禁：派生 `closureReady===true`（**阻断项=0**：done + 长期 no-slot 的 deferred(no-slot) 不阻断；
// pending/failed/blocked/needsUser 等仍阻断；早期版本 A4/7 D13）才可归档；
// 未收口 ⇒ 结构化拒绝 `scope/not-closed` + openItems；幂等（重复归档 ⇒ changed:false，零写入/零事件）。
// ---------------------------------------------------------------------------

// [O3-R2] 以下接原 tools-main.js:2339–3289 段（同一族，逐字移动）。

/** scope_archive 工具：把已收口 scope 标记归档（仅秘书面）。
 * - 门禁：派生 `closureReady===true`（阻断项=0；done + 长期 no-slot 的 deferred(no-slot) 可归档，不勾销/可回捞）才可归档；未收口 ⇒ `{ok:false, code:'scope/not-closed'}`（零写入）；
 * - 幂等：已归档/重复调用 ⇒ `changed:false`（零写入/零事件，archived 元数据不变）；
 * - 边界：归档只写 archived 元数据（⛔ 不删 item/票、不写 item status、不缩范围）；面板常驻不再显示，
 *   `scope_list` 仍可只读查询（archived 标记 + items 数不变）。
 */
async function scopeArchiveTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const note = stringArg(args, 'note', { max: scopes.SCOPE_LIMITS.note, fallback: '' })
  const nowIso = new Date().toISOString()
  const originSessionId = sessionIdOf(exec) ?? ''
  const archivedBy = originSessionId === '' ? 'unknown' : originSessionId
  const stateBefore = await readState(workspace)
  const scopesBefore = scopes.normalizeScopes(stateBefore)
  const scopeBefore = scopes.findScopeById(scopesBefore, id)
  if (scopeBefore === undefined) {
    return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在（先用 superagent_scope_list 确认；⛔ 不新建/不猜 id）` }
  }
  const archivedMetaOf = (scope) => ({
    archivedAt: typeof scope?.archivedAt === 'string' && scope.archivedAt !== '' ? scope.archivedAt : null,
    archivedBy: typeof scope?.archivedBy === 'string' && scope.archivedBy !== '' ? scope.archivedBy : null,
    ...(typeof scope?.archivedNote === 'string' && scope.archivedNote !== '' ? { archivedNote: scope.archivedNote } : {}),
  })
  // 幂等短路：已归档 ⇒ changed:false（零写入/零事件；archivedAt 保持首次值，不覆盖）。
  const excludedCountOf = (scope) => (Array.isArray(scope?.items) ? scope.items.filter((item) => isScopeObject(item) && item.excluded === true).length : 0)
  if (scopeBefore.archived === true) {
    return {
      ok: true,
      changed: false,
      idempotent: true,
      alreadyArchived: true,
      workspace,
      scopeId: id,
      archived: true,
      ...archivedMetaOf(scopeBefore),
      itemCount: Array.isArray(scopeBefore.items) ? scopeBefore.items.length : 0,
      // 早期环 V [Q14 ③]：软删项计数随归档返回（不勾销/非阻断；可回捞）。
      excludedCount: excludedCountOf(scopeBefore),
      // C4：已落账的 Q12 裁决只读随幂等返回（旧归档行无该字段 ⇒ 不出键）。
      ...(isScopeObject(scopeBefore.review) ? { review: scopeBefore.review, verdict: scopeBefore.review.verdict } : {}),
      note: '幂等：scope 已归档（changed:false；零写入/零事件；archived 元数据不变）。',
    }
  }
  // 门禁（读路径预检）：仅派生 closureReady===true 可归档；未收口 ⇒ 结构化拒绝，不写账本。
  const sources = await readScopeSourcesOf(workspace, scopesBefore, { onlyId: id })
  const viewCtx = await scopeViewContextOf(workspace, stateBefore, scopesBefore, { sources })
  const viewBefore = scopes.deriveScopeView(scopeBefore, viewCtx)
  // 早期版本 A4/7 [D13]：deferred(no-slot)（长期 no-slot 纯派生降级）**不阻断收口/可归档**（不勾销、可回捞）。
  const deferredNoSlotCount = Array.isArray(viewBefore.deferredNoSlotKeys) ? viewBefore.deferredNoSlotKeys.length : 0
  // 早期环 V [Q14 ③]：excluded（软删）项**非阻断**收口/可归档；归档冻结快照计数。
  const excludedCount = Array.isArray(viewBefore.excludedKeys) ? viewBefore.excludedKeys.length : 0
  if (viewBefore.closureReady !== true) {
    return {
      ok: false,
      code: 'scope/not-closed',
      message: `scope ${id} 未收口：派生 closureReady=false（存在阻断项；done + 长期 no-slot 的 deferred(no-slot) + 软删 excluded + 显式废弃 abandoned 视为不阻断）⇒ ⛔ 不可归档；先收口（票 done + evidence）或上报，⛔ 不隐式缩范围/不删项`,
      workspace,
      scopeId: id,
      archived: false,
      ledgerUnchanged: true,
      closureReady: false,
      deferredNoSlotCount,
      progress: viewBefore.progress,
      counts: viewBefore.counts,
      openItems: viewBefore.items
        .filter(item => item.state !== 'done')
        .slice(0, 50)
        .map(item => ({
          key: item.key,
          state: item.state,
          reason: item.reason,
          //  / X1-4：展示口径与真正阻断逻辑对齐（scopes.js:2609 单源：
          // 非 done 且非 deferred(no-slot)、非 excluded 软删、非 abandoned 显式废弃才阻断）。
          // 改前只按 `deferredNoSlot !== true` ⇒ excluded/abandoned 被误标 blocksClosure=true，与
          // closureReady 派生（scopes.js:2604-2607）不一致。
          blocksClosure: item.state !== 'done' && item.deferredNoSlot !== true && item.excluded !== true && item.abandoned !== true,
          ...(item.deferredNoSlot === true ? { deferredNoSlot: true } : {}),
          // 非阻断原因只读回显（excluded 优先；对齐 scopes.js:2613 abandonedItems 口径）。
          ...(item.excluded === true ? { excluded: true } : {}),
          ...(item.abandoned === true && item.excluded !== true ? { abandoned: true } : {}),
        })),
    }
  }
  // -------------------------------------------------------------------------
  // 早期环 T
  // **收口审核门**（新增；此前只有 closureReady 代码门）。
  //  - 审核方=继承 lead 上下文的独立审核 AI（host hook `scopeAudit`；独立子会话、fork 优先）；
  //  - 输入=lead 上下文 + scope 快照（源文档/items/证据/派生状态）+ 待收口理由；
  //  - 结论一致 ⇒ 放行归档；不一致 ⇒ **不自动放行**，逐条理由返回 lead（修改后重审/调整 scope/上报）；
  //  - 超时/不可用 ⇒ 上报用户（needs-user/看板 attention + 事件）+ **不执行**；
  //  - hook 未接线（旧装配/工具层单测）⇒ 保持既有 code 门行为（向后兼容；生产 apply() 必接线，新测试覆盖）。
  // -------------------------------------------------------------------------
  const sourceDocPaths = []
  try {
    for (const row of (Array.isArray(sources) ? sources : [])) {
      const file = typeof row === 'string' ? row : (row !== null && typeof row === 'object' ? (row.file ?? row.path ?? row.sourcePath) : '')
      if (typeof file === 'string' && file.trim() !== '') sourceDocPaths.push(file.trim())
    }
  } catch { /* 源文档路径仅审计展示 */ }
  const auditViewItems = (Array.isArray(viewBefore.items) ? viewBefore.items : []).slice(0, 100).map((item) => ({
    key: item?.key ?? null,
    title: item?.title ?? null,
    state: item?.state ?? null,
    ticketId: item?.ticketId ?? null,
    chainId: item?.chainId ?? null,
    // 早期环 F2 [快照字段补全]：软删项可核（excluded + 何时/谁/为什么），与 scope.items 同源。
    excluded: item?.excluded === true,
    droppedAt: item?.droppedAt ?? null,
    droppedBy: item?.droppedBy ?? null,
    droppedReason: item?.droppedReason ?? null,
    deferredNoSlot: item?.deferredNoSlot === true,
    // 早期环 F7：审核投影补 evidence/note
    // —— 旧投影只有 key/title/state/ticketId/chainId/excluded/dropped*/deferredNoSlot ⇒ 审核 AI 恒判
    // 「快照 items 无 evidence 数组 ⇒ 无法独立核验交付」。与 scope.items/派生 view 同源（viewBefore.items 的
    // evidence 已由 `scopes.js#evidenceOf` 合并「票 evidence ∪ 账本 evidence」；note 来自 publicItemOf）；
    // 有界：evidence ≤10、note ≤300（与 scope-audit 归一层同口径）。
    evidence: Array.isArray(item?.evidence) ? item.evidence.slice(0, 10) : [],
    note: typeof item?.note === 'string' ? item.note.slice(0, 300) : '',
    //  R2：审核投影必须
    // 透出「非阻断原因/标记」——持久 abandoned 在读侧已映射为 `deferred(reason:abandoned)`（scopes.js
    // applyPersistedItemStateOf），旧投影连 reason/abandoned 一并丢掉 ⇒ 审核 AI 只看到裸 deferred
    // ⇒ 判「未勾销阻断项」误拒（实测  / SA-20261128022730-07）。abandoned 仅 true 时出现
    // ⇒ 普通 scope 快照字节不回归（与 excluded/dropped* 同口径）。字段顺序放在 note 之后以保住
    // m90-f7 既有接线锚的窗口（且不新增第三处 items 引用文本）。
    reason: item?.reason ?? null,
    ...(item?.abandoned === true ? { abandoned: true } : {}),
  }))
  let closureAudit
  const invoked = await scopeAuditInvokeOf(workspace, {
    kind: 'closure',
    scopeId: id,
    // C4 / 2026-12-01（scope 三件套）：Q12 审阅对象扩到 scope 收口——除 items（含 evidence）外，
    // 把 scope 摘要 / 验收契约 / 交付物指针一并进审核输入（只读指针+摘要；⛔ 不读交付物正文）。
    // 旧 scope 未声明这些字段 ⇒ 不出现该键（旧审核快照/事件字节不回归）。
    scope: plain({
      id: scopeBefore.id,
      title: scopeBefore.title,
      items: Array.isArray(scopeBefore.items) ? scopeBefore.items : [],
      ...(typeof scopeBefore.summary === 'string' && scopeBefore.summary !== '' ? { summary: scopeBefore.summary } : {}),
      ...(isScopeObject(scopeBefore.acceptance) ? { acceptance: plain(scopeBefore.acceptance) } : {}),
      ...(isScopeObject(scopeBefore.deliverable) ? { deliverable: plain(scopeBefore.deliverable) } : {}),
    }),
    view: {
      closureReady: true,
      progress: plain(viewBefore.progress ?? null),
      counts: plain(viewBefore.counts ?? null),
      // 早期环 F2 [快照字段补全]：此前 archive 路径未传 excludedKeys（只看得到 item.excluded 看不到汇总）。
      excludedKeys: Array.isArray(viewBefore.excludedKeys) ? viewBefore.excludedKeys.slice(0, 50) : [],
      deferredNoSlotKeys: Array.isArray(viewBefore.deferredNoSlotKeys) ? viewBefore.deferredNoSlotKeys.slice(0, 50) : [],
      //  R2：显式废弃汇总（与 excludedKeys 同形；scope_list 已有同键只读投影
      // `scopes.js#deriveScopeView`）。审核 AI 据此核对「closureReady=true 与 items 上的 abandoned 标记
      // 一致」，⛔ 不再把「已废弃」当「未勾销阻断项」。
      abandonedKeys: Array.isArray(viewBefore.abandonedKeys) ? viewBefore.abandonedKeys.slice(0, 50) : [],
      items: auditViewItems,
    },
    sourceDocs: sourceDocPaths.slice(0, 20),
    reason: note !== '' ? note : '已收口（派生 closureReady=true，阻断项=0）申请归档',
    note,
    originSessionId,
    agent: exec?.agent,
  })
  // 收口审核 = fail-closed：hook 未接线/抛错 ⇒ **不归档**（⛔ 不再跳过审核直接归档）。
  if (invoked.ok !== true) {
    const failure = invoked.failure
    return {
      ok: false,
      code: failure.code,
      needsUser: true,
      workspace,
      scopeId: id,
      archived: false,
      ledgerUnchanged: true,
      closureReady: true,
      hookName: failure.hookName,
      auditState: failure.auditState,
      ...(failure.errorName === undefined ? {} : { errorName: failure.errorName, errorMessage: failure.errorMessage }),
      message: `${failure.message}（收口审核通道不可用 ⇒ 本次不执行归档）`,
    }
  }
  const audited = invoked.audited
  // C4 / 2026-12-01（scope 三件套）：**收口裁决卡**（pass|conditional|fail + claims/未实现/偏差/风险/lead 建议）。
  // 映射是展示/文档层，门禁仍以 decision approve/reject 为权威（⛔ 不弱化门；映射口径 C1 digest §2e）；
  // approve ⇒ 卡落 `scope.review`（读侧只读投影/面板显示唯一数据源）；reject/needs-user ⇒ 卡只回传不落账（零写入）。
  const verdictCard = scopeAuditVerdictCardOf(audited)
  const reviewRecord = verdictCard === null ? null : buildScopeReviewRecordOf(verdictCard, { auditId: audited.auditId ?? '', reviewedAt: nowIso })
  const verdictFactsOf = (card) => (card === null ? {} : {
    verdict: card.verdict,
    claimsCount: card.claims.length,
    claimsMissingCount: card.claimsMissing,
    unimplementedCount: card.unimplemented.length,
    deviationCount: card.deviations.length,
    riskCount: card.risks.length,
    leadActionCount: card.leadActions.length,
  })
  // 裁决映射（approve 才继续归档；reject ⇒ 交 lead、needs-user/超时 ⇒ 上报用户，均零写入）。
  {
    const auditInfo = {
      closureAudit: {
        auditId: audited.auditId ?? null,
        state: audited.ok === true ? 'approved' : (audited.needsUser === true ? 'needs-user' : 'rejected'),
        decision: audited.decision ?? null,
        contextInheritance: audited.contextInheritance ?? null,
        reasons: Array.isArray(audited.reasons) ? audited.reasons.slice(0, 40) : [],
        reasonsText: typeof audited.reasonsText === 'string' ? audited.reasonsText : '',
        leadNextSteps: Array.isArray(audited.leadNextSteps) ? audited.leadNextSteps : [],
        // C4：裁决卡只读摘要（完整卡在返回体 `verdictCard` / 存盘 `review`；旧审核路径无该字段 ⇒ 字节不回归）。
        ...verdictFactsOf(verdictCard),
      },
    }
    if (audited.ok !== true) {
      if (audited.needsUser === true) {
        return {
          ok: false,
          code: audited.code ?? 'scope/audit-unavailable',
          needsUser: true,
          workspace,
          scopeId: id,
          archived: false,
          ledgerUnchanged: true,
          closureReady: true,
          message: audited.message ?? '收口审核超时/不可用 ⇒ 已上报用户（needs-user/看板 attention + 审计事件）；⛔ 本次不执行归档、⛔ 不自动重试成默认通过',
          ...auditInfo,
        }
      }
      return {
        ok: false,
        code: audited.code ?? 'scope/audit-rejected',
        decision: 'reject',
        needsLead: true,
        workspace,
        scopeId: id,
        archived: false,
        ledgerUnchanged: true,
        closureReady: true,
        reasons: Array.isArray(audited.reasons) ? audited.reasons : [],
        reasonsText: typeof audited.reasonsText === 'string' ? audited.reasonsText : '',
        leadNextSteps: Array.isArray(audited.leadNextSteps) ? audited.leadNextSteps : [],
        message: audited.message ?? '收口审核不一致（reject）⇒ 不自动放行；审核意见已返回秘书，由秘书决定修改后重审/调整 scope/上报',
        // C4：reject ⇒ 裁决卡 `verdict:"fail"` 一并回传（零写入：不落 scope.review）；旧审核路径无卡 ⇒ 不出字段。
        ...(verdictCard === null ? {} : { verdictCard, verdict: verdictCard.verdict }),
        ...auditInfo,
      }
    }
    closureAudit = auditInfo.closureAudit
  }
  const written = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const liveScopes = scopes.normalizeScopes(state)
    const live = scopes.findScopeById(liveScopes, id)
    if (live === undefined) return { ok: false, code: 'scope/not-found' }
    if (live.archived === true) return { ok: true, changed: false, idempotent: true, scope: live }
    // 事务内复算门禁（fail-closed；防两次读之间状态变化 ⇒ 不归档未收口 scope）。
    const liveView = scopes.deriveScopeView(live, scopeSyncViewContextOf(state, liveScopes, sources, {
      runningWorkers: viewCtx.runningWorkers,
      maxConcurrentWorkers: viewCtx.maxConcurrentWorkers,
    }))
    if (liveView.closureReady !== true) {
      return { ok: false, code: 'scope/not-closed', message: `scope ${id} 在事务内复算未收口（closureReady=false）⇒ 不归档`, closureReady: false, progress: liveView.progress }
    }
    live.archived = true
    live.archivedAt = nowIso
    live.archivedBy = archivedBy
    if (note !== '') live.archivedNote = note
    // 早期版本 R6：**归档时冻结 progress/closureReady/items 快照**
    // （item 绑定链随后被 ledger 归档移除 ⇒ 投影失效后重派生会把 6/6 退化成 1/6；
    // 列表/面板此后显示 archivedProgress 等只读字段，而非重新派生）。
    const frozen = scopes.buildArchivedSnapshotOf(liveView)
    live.archivedProgress = frozen.archivedProgress
    live.archivedCounts = frozen.archivedCounts
    live.archivedClosureReady = frozen.archivedClosureReady
    if (frozen.archivedItems.length > 0) live.archivedItems = frozen.archivedItems
    // C4 / 2026-12-01（scope 三件套）：Q12 收口裁决卡落账（approve 才有；只增字段，
    // ⛔ 不改 item/归档语义；读侧 only 投影 + 面板「裁决摘要」唯一数据源）。
    if (reviewRecord !== null) live.review = reviewRecord
    live.updatedAt = nowIso
    const index = state.scopes.findIndex(row => isScopeObject(row) && String(row.id ?? '') === id)
    if (index >= 0) state.scopes[index] = live
    return { ok: true, changed: true, scope: live, itemCount: live.items.length, progress: frozen.archivedProgress, frozen }
  })
  if (written.ok !== true) return { workspace, ...written }
  const scopeWritten = written.scope
  if (written.changed !== true) {
    return {
      ok: true,
      changed: false,
      idempotent: true,
      alreadyArchived: true,
      workspace,
      scopeId: id,
      archived: true,
      ...archivedMetaOf(scopeWritten),
      itemCount: Array.isArray(scopeWritten.items) ? scopeWritten.items.length : 0,
      ...(isScopeObject(scopes.archivedSnapshotOf(scopeWritten)?.progress) ? { progress: scopes.archivedSnapshotOf(scopeWritten).progress, progressFrozen: true } : {}),
      // C4：并发/重复归档 ⇒ 已落账裁决只读随返回体（无 ⇒ 不出键）。
      ...(isScopeObject(scopeWritten.review) ? { review: scopeWritten.review, verdict: scopeWritten.review.verdict } : {}),
      note: '幂等：并发/重复归档 ⇒ changed:false（零写入/零事件；archived 元数据不变）。',
    }
  }
  const archivedAt = typeof scopeWritten.archivedAt === 'string' && scopeWritten.archivedAt !== '' ? scopeWritten.archivedAt : nowIso
  // 审计：复用既有 scope/updated kind（⛔ 不新增事件 kind）+ archived 字段。
  await appendEvent(workspace, {
    kind: scopes.SCOPE_EVENTS.UPDATED,
    at: nowIso,
    scopeId: id,
    archived: true,
    archivedAt,
    archivedBy,
    ...(note === '' ? {} : { note }),
    changed: ['archived'],
    closureReady: true,
    // 早期版本 A4/7 [D13]：归档口径含「done + deferred(no-slot)」，事件同源计数（不勾销；可回捞）。
    deferredNoSlotCount,
    // 早期环 V [Q14 ③]：软删 excluded 项计数（非阻断收口；归档后可回捞）。
    excludedCount,
    itemCount: written.itemCount,
    progress: written.progress,
    originSessionId,
    // 早期环 T [Q12]：收口审核结论（approve 放行；审计含 auditId/继承模式/理由计数）。
    ...(closureAudit === undefined ? {} : { closureAudit: { auditId: closureAudit.auditId, state: closureAudit.state, contextInheritance: closureAudit.contextInheritance, reasonCount: Array.isArray(closureAudit.reasons) ? closureAudit.reasons.length : 0, ...(closureAudit.verdict === undefined ? {} : { verdict: closureAudit.verdict, claimsMissingCount: closureAudit.claimsMissingCount, unimplementedCount: closureAudit.unimplementedCount, riskCount: closureAudit.riskCount }) } }),
  })
  // 归档后复读（返回体=账本事实；items 数不变、零删项）。
  const stateAfter = await readState(workspace)
  // 早期版本 D2-R2（P3 ⑤）：scope 归档成功 ⇒ 里程碑上下文清理（hook fail-soft；未接线/旧装配 ⇒ 旧行为逐字不变）。
  await fireHook('scopeArchived', { workspace, scopeId: id, archivedAt, changed: true })
  const scopesAfter = scopes.normalizeScopes(stateAfter)
  const scopeAfter = scopes.findScopeById(scopesAfter, id)
  const itemCountAfter = Array.isArray(scopeAfter?.items) ? scopeAfter.items.length : written.itemCount
  return {
    ok: true,
    changed: true,
    idempotent: false,
    workspace,
    scopeId: id,
    title: typeof scopeWritten.title === 'string' ? scopeWritten.title : null,
    archived: true,
    archivedAt,
    archivedBy,
    ...(note === '' ? {} : { archivedNote: note }),
    itemCount: itemCountAfter,
    itemsUnchanged: itemCountAfter === written.itemCount,
    progress: written.progress,
    // 早期版本 R6 [N6-追加]：progress 为**归档时冻结快照**（此后 ledger 归档/投影失效不再改变读数）。
    progressFrozen: true,
    archivedProgress: written.progress,
    closureReady: true,
    // 早期版本 A4/7 [D13]：admission 含 done + deferred(no-slot)（未勾销但**不阻断收口**）；归档后仍可回捞。
    deferredNoSlotCount,
    // 早期环 V [Q14 ③]：excluded 计数（软删项不勾销/非阻断；冻结快照 archivedCounts.excluded 同源）。
    excludedCount: Number.isFinite(written.frozen?.archivedCounts?.excluded) ? written.frozen.archivedCounts.excluded : excludedCount,
    archivedClosureReady: scopeWritten.archivedClosureReady === true,
    // 早期环 T [Q12]：收口审核（继承 lead 上下文的独立审核 AI）结论与逐条理由（approve 才走到这里）。
    ...(closureAudit === undefined ? {} : { closureAudit }),
    // C4 / 2026-12-01（scope 三件套）：**收口裁决卡**（pass|conditional|fail + claims/未实现/偏差/风险/lead 建议）
    // 与已落账的 scope.review 只读记录；旧审核路径（无扩展字段）也会产卡（pass/fail），仅新增返回键。
    ...(verdictCard === null ? {} : { verdictCard }),
    ...(reviewRecord === null ? {} : { review: reviewRecord, verdict: reviewRecord.verdict }),
    noItemsDeleted: true,
    noTicketsTouched: true,
    note: '已收口 scope 归档：archived:true（只读隐藏；面板常驻不显示，scope_list 仍可查）；⛔ 不删项/不删票、不改 item 状态；幂等（重复归档 changed:false）。dev82 D13：允许「仅剩 deferred(no-slot)（长期 no-slot，不阻断收口）」的 scope 归档——该项**不勾销**、归档后仍可经 scope_list({id}) 回捞（冻结快照 state=deferred/reason=no-slot）。',
  }
}

/**
 * `superagent_scope_drop`：**软删** scope 项（秘书/lead 面；早期环 V）。
 *
 * 行为＝软删（⛔ 不真删、⛔ 不删票/不改链）：
 *  - item 标 `excluded:true` + `droppedAt/droppedBy/droppedReason`，账本**保留**（`scope_list` 可回捞、
 * 面板可见/灰显）；派生 `deferred(reason:excluded)` ⇒ **不阻断收口**、可归档、不可 release、不参与调度；
 *  - 限制（安全）：仅**未物化**项可 drop（无 ticketId、无绑定链、派生状态非 running/done；F-18 起手工持久
 *  `done` 同样不可 drop——读侧按持久 state 派生 done ⇒ `scope/item-drop-state`）；被其它项 deps 引用 ⇒
 * 拒绝并列出 dependents（先处理依赖）；已物化/已绑定 ⇒ 结构化拒绝（⛔ 不删票、⛔ 不改链）；
 *  - **必须过 Q12 审阅通道**（按用户要求；复用 T 环 `scopeAudit` hook：
 * 继承 lead 上下文的独立审核 AI 复核；不一致 ⇒ 不执行、意见交 lead；超时/不可用 ⇒ 上报用户、不执行）；
 *  - 幂等：重复 drop 同 key ⇒ `changed:false`（零写入/零事件）；审计事件 `scope/item-dropped`；
 *  - 30 天保留期后由**既有里程碑清理管道**真删（`scope/item-purged` + `.superagent/归档/<date>/` manifest；
 *    ⛔ 不新建 timer/settings 键）。
 */
async function scopeDropTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const key = stringArg(args, 'key', { required: true, max: scopes.SCOPE_LIMITS.key })
  const reason = stringArg(args, 'reason', { required: true, max: scopes.SCOPE_LIMITS.reason })
  if (args?.confirm === false) {
    return { ok: false, code: 'scope/drop-not-confirmed', message: '`confirm:false` ⇒ 不执行消项（消项必须显式确认并通过 Q12 审阅通道）', ledgerUnchanged: true }
  }
  const originSessionId = sessionIdOf(exec) ?? ''
  const at = new Date().toISOString()
  const stateBefore = await readState(workspace)
  const scopesBefore = scopes.normalizeScopes(stateBefore)
  const scopeBefore = scopes.findScopeById(scopesBefore, id)
  if (scopeBefore === undefined) {
    return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在（先用 superagent_scope_list 确认；⛔ 不新建/不猜 id）`, ledgerUnchanged: true }
  }
  const sources = await readScopeSourcesOf(workspace, scopesBefore, { onlyId: id })
  const viewCtx = await scopeViewContextOf(workspace, stateBefore, scopesBefore, { sources })
  const viewBefore = scopes.deriveScopeView(scopeBefore, viewCtx)
  const itemView = viewBefore.items.find(row => row.key === key)
  if (itemView === undefined) {
    return { ok: false, code: 'scope/item-not-found', message: `scope ${id} 无 item ${key}`, ledgerUnchanged: true, scopeId: id, itemKey: key }
  }
  const check = scopes.validateScopeItemDrop(scopeBefore, key, { itemState: itemView.state, itemReason: itemView.reason })
  if (check.ok !== true) return { workspace, scopeId: id, itemKey: key, ledgerUnchanged: true, ...check }
  // 早期版本 / F9-B R2：drop 写 `state='abandoned'` 前的 before 读数（审计 before/after）。
  const itemBeforeRaw = (Array.isArray(scopeBefore.items) ? scopeBefore.items : []).find((row) => isScopeObject(row) && row.key === key)
  const oldPersistedState = scopes.isScopeItemPersistedState(itemBeforeRaw?.state) ? textOfScope(itemBeforeRaw.state) : null
  const excludedKeys = Array.isArray(viewBefore.excludedKeys) ? [...viewBefore.excludedKeys] : []
  const idempotentPayload = (view) => ({
    ok: true,
    changed: false,
    idempotent: true,
    alreadyExcluded: true,
    workspace,
    scopeId: id,
    itemKey: key,
    excluded: true,
    droppedAt: itemView.droppedAt ?? null,
    droppedBy: itemView.droppedBy ?? null,
    droppedReason: itemView.droppedReason ?? null,
    excludedKeys: view !== null ? (view.excludedKeys ?? excludedKeys) : excludedKeys,
    excludedCount: view !== null ? (view.excludedCount ?? excludedKeys.length) : excludedKeys.length,
    ledgerUnchanged: true,
    note: '幂等：该 item 已处于 excluded（changed:false；零写入/零事件）。',
  })
  if (check.alreadyExcluded === true) return idempotentPayload(null)
  // Q12 审阅门（drop 必须过；输入=lead 上下文继承 + scope 快照 + 待消项理由/安全证据；
  // 投影单一实现=scopeItemDropAuditOf，与 scope_update(state=abandoned) 共用，⛔ 不复制第二套）。
  const gate = await scopeItemDropAuditOf(workspace, {
    scopeId: id,
    scope: scopeBefore,
    viewBefore,
    item: {
      key,
      title: itemView.title,
      state: itemView.state,
      reason: itemView.reason,
      ticketId: itemView.ticketId ?? null,
      chainId: itemView.chainId ?? null,
    },
    reason,
    originSessionId,
    agent: exec?.agent,
  })
  if (gate.ok !== true) return { workspace, scopeId: id, itemKey: key, excluded: false, ...gate }
  const written = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const liveScopes = scopes.normalizeScopes(state)
    const live = scopes.findScopeById(liveScopes, id)
    if (live === undefined) return { ok: false, code: 'scope/not-found' }
    const recheck = scopes.validateScopeItemDrop(live, key)
    if (recheck.ok !== true) return recheck
    if (recheck.alreadyExcluded === true) return { ok: true, changed: false, alreadyExcluded: true, scope: live }
    const applied = scopes.applyScopeItemDrop(live, { key, reason, by: originSessionId, at })
    const index = state.scopes.findIndex(row => isScopeObject(row) && String(row.id ?? '') === id)
    if (index >= 0) state.scopes[index] = live
    return { ok: true, changed: applied.changed, scope: live, item: plain(applied.item), oldState: applied.oldState, newState: applied.newState }
  })
  if (written.ok !== true) return { workspace, scopeId: id, itemKey: key, ...written }
  if (written.changed !== true) return idempotentPayload(null)
  await appendEvent(workspace, {
    kind: scopes.SCOPE_EVENTS.ITEM_DROPPED,
    at,
    scopeId: id,
    itemKey: key,
    itemTitle: written.item?.title ?? null,
    reason,
    droppedBy: originSessionId === '' ? 'unknown' : originSessionId,
    originSessionId,
    // 早期版本 / F9-B R2：软删同时写持久 state='abandoned'（旧 excluded 标记保留 ⇒ dual-read 兼容）；
    // 审计 before/after（scopeId/itemKey/oldState/newState/reason/by/at；at 在事件顶层）。
    oldState: written.oldState ?? oldPersistedState,
    newState: written.newState ?? scopes.SCOPE_ITEM_PERSISTED_STATE.ABANDONED,
    by: originSessionId === '' ? 'unknown' : originSessionId,
    // Q12 审阅结论（approve 才走到这里；审计含 auditId/继承模式/理由计数）。
    audit: { auditId: gate.audit.auditId, state: gate.audit.state, contextInheritance: gate.audit.contextInheritance, reasonCount: Array.isArray(gate.audit.reasons) ? gate.audit.reasons.length : 0 },
  })
  const stateAfter = await readState(workspace)
  const scopesAfter = scopes.normalizeScopes(stateAfter)
  const scopeAfter = scopes.findScopeById(scopesAfter, id)
  const sourcesAfter = await readScopeSourcesOf(workspace, scopesAfter, { onlyId: id })
  const viewAfter = scopeAfter === undefined ? null : scopes.deriveScopeView(scopeAfter, await scopeViewContextOf(workspace, stateAfter, scopesAfter, { sources: sourcesAfter }))
  return {
    ok: true,
    changed: true,
    idempotent: false,
    workspace,
    scopeId: id,
    itemKey: key,
    itemTitle: written.item?.title ?? null,
    excluded: true,
    droppedAt: at,
    droppedBy: originSessionId === '' ? 'unknown' : originSessionId,
    droppedReason: reason,
    // 早期版本 / F9-B R2：持久 state 双写（excluded 旧标记同时保留；返回 before/after 便于调用方核对）。
    oldState: written.oldState ?? oldPersistedState,
    newState: written.newState ?? scopes.SCOPE_ITEM_PERSISTED_STATE.ABANDONED,
    excludedKeys: viewAfter?.excludedKeys ?? [key],
    excludedCount: viewAfter?.excludedCount ?? 1,
    closureReady: viewAfter?.closureReady === true,
    audit: gate.audit,
    noItemsDeleted: true,
    noTicketsTouched: true,
    scope: viewAfter === null ? null : scopeBriefOf(scopeAfter, await scopeViewContextOf(workspace, stateAfter, scopesAfter, { sources: sourcesAfter })),
    note: '软删（excluded）：账本保留（scope_list 可回捞/面板灰显）；不阻断收口/可归档、不可 release、不参与调度；30 天保留期后由里程碑清理管道真删（scope/item-purged + 归档 manifest；⛔ 不新建 timer/settings 键）。',
  }
}

/**
 * `superagent_scope_add`：**显式加项通道**（秘书/lead 面；早期环 V）。
 *
 * 行为：向既有 scope 追加 item（⛔ 不建票、⛔ 不自动派单；放行仍只由 `scope_release` 手动触发）：
 *  - 参数 `{id, items:[{key,title,deps?,note?,contextRefs?,resource?,est?,route?}], reason?}`；
 *  - 幂等：key 已存在 ⇒ 该 key `changed:false`（⛔ 不覆盖既有 item）；
 *  - 已 `excluded` 的 key ⇒ 拒绝（先 `scope_sync` 让源文档同 key 再现（解除 excluded）或换 key）；
 *  - 有 `sourcePath` 的 scope ⇒ 返回提示「优先改源文档 + scope_sync」（文档即授权单一来源），但**不阻止**显式加项；
 *  - ⛔ 不能加 gate/resource 依赖而不声明（沿用 create 校验口径 validateScopeInput）；
 *  - **必须过 Q12 审阅通道**（复用 T 环 `scopeAudit` hook；不一致 ⇒ 不执行、意见交 lead；超时/不可用 ⇒ 上报用户）。
 */
async function scopeAddTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const rawItems = Array.isArray(args?.items) ? args.items : []
  if (rawItems.length === 0) fail('superagent/invalid-args', '`items` must be a non-empty array')
  if (rawItems.length > 200) fail('superagent/invalid-args', '`items` 最多 200 项')
  const reason = stringArg(args, 'reason', { max: scopes.SCOPE_LIMITS.reason, fallback: '' })
  const originSessionId = sessionIdOf(exec) ?? ''
  const nowIso = new Date().toISOString()
  // 结构校验（key/title/ticketId/chainId/contextRefs）——⛔ 不静默丢非法项。
  const normalizedRows = []
  const seenKeys = new Set()
  for (const [index, raw] of rawItems.entries()) {
    if (!isScopeObject(raw)) return { ok: false, code: 'scope/item-invalid', message: `items[${index}] 必须是对象`, ledgerUnchanged: true }
    const key = textOfScope(raw.key)
    if (key === '') return { ok: false, code: 'scope/item-key-invalid', message: `items[${index}] 缺 key`, ledgerUnchanged: true, index }
    if (seenKeys.has(key)) return { ok: false, code: 'scope/item-key-duplicate', message: `items 内 key 重复：${key}（一次调用内 ⛔ 不覆盖）`, ledgerUnchanged: true, key }
    seenKeys.add(key)
    if (textOfScope(raw.title) === '') return { ok: false, code: 'scope/item-title-required', message: `items[${index}]（${key}）缺 title`, ledgerUnchanged: true, key }
    if (textOfScope(raw.ticketId) !== '') return { ok: false, code: 'scope/item-ticket-forbidden', message: `items[${index}]（${key}）不接受 ticketId 输入（票是唯一权威；物化时由插件回写）`, ledgerUnchanged: true, key }
    if (textOfScope(raw.chainId) !== '') return { ok: false, code: 'scope/item-binding-forbidden', message: `items[${index}]（${key}）不接受 chainId 输入（绑定走 scope_update bindChain；⛔ 不建链）`, ledgerUnchanged: true, key }
    const refs = contextRefs.normalizeContextRefs(raw.contextRefs, { field: `items[${index}].contextRefs`, max: scopes.SCOPE_LIMITS.contextRefs })
    if (refs.ok !== true) return { ok: false, code: refs.code, message: refs.message, ledgerUnchanged: true, key }
    // 2026-12-07（authz 记录批 R2）：加项同 create 口径（缺省 suggest（L2）；非法/>L2 升级无 reason ⇒ 结构化拒绝、零写）。
    const authzInput = scopeItemAuthzInputOf(raw, { index, key })
    if (authzInput.ok !== true) return authzInput
    normalizedRows.push({ ...raw, key, title: textOfScope(raw.title), contextRefs: refs.refs, authz: authzInput.authz, authzReason: authzInput.authzReason })
  }
  const stateBefore = await readState(workspace)
  const scopesBefore = scopes.normalizeScopes(stateBefore)
  const scopeBefore = scopes.findScopeById(scopesBefore, id)
  if (scopeBefore === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在（先用 superagent_scope_list 确认）`, ledgerUnchanged: true }
  if (scopeBefore.archived === true) return { ok: false, code: 'scope/archived', message: `scope ${id} 已归档，⛔ 不可再加项`, ledgerUnchanged: true }
  // 早期环 F2 [快照字段补全]：add 审核快照此前只传 scope（无 view/sourceDocs）⇒ derived 恒 false/null，
  // 与 archive/drop 判据不一致。这里与 drop/archive 同口径派生**只读视图**（tickets/chains/源文档/槽位读数），
  // 仅用于审核快照，⛔ 不写账本/不建票。
  const sourcesBefore = await readScopeSourcesOf(workspace, scopesBefore, { onlyId: id })
  // T-20261206-684：本 scope 声明 dependsOn ⇒ 预读全部源文档（新项初值判定的目标完成谓词；只读）。
  const addDepSources = Array.isArray(scopeBefore.dependsOn) && scopeBefore.dependsOn.length > 0
    ? await readScopeSourcesOf(workspace, scopesBefore)
    : {}
  const viewCtxBefore = await scopeViewContextOf(workspace, stateBefore, scopesBefore, { sources: sourcesBefore })
  const viewBefore = scopes.deriveScopeView(scopeBefore, viewCtxBefore)
  // 早期版本 / F9-B R2：加项初值判定用的源文档解析结果（有 sourcePath 才有；只读，与审核快照同源）。
  const sourceBeforeParsed = isScopeObject(sourcesBefore)
    && isScopeObject(sourcesBefore[id])
    && sourcesBefore[id].ok === true
    ? sourcesBefore[id].parsed
    : undefined
  const sourceDocPathsBefore = []
  try {
    for (const row of (Array.isArray(sourcesBefore) ? sourcesBefore : [])) {
      const file = typeof row === 'string' ? row : (row !== null && typeof row === 'object' ? (row.file ?? row.path ?? row.sourcePath) : '')
      if (typeof file === 'string' && file.trim() !== '') sourceDocPathsBefore.push(file.trim())
    }
  } catch { /* 源文档路径仅审计展示 */ }
  const sourceHint = scopeBefore.sourcePath === ''
    ? ''
    : `本 scope 有 sourcePath（文档即授权）：优先改源文档 + superagent_scope_sync（显式加项仅用于用户明确要求的补充项）`
  const existingByKey = new Map(scopeBefore.items.map(row => [row.key, row]))
  const idempotentKeys = []
  const toAdd = []
  for (const row of normalizedRows) {
    const existing = existingByKey.get(row.key)
    if (existing !== undefined) {
      if (existing.excluded === true) {
        return {
          ok: false,
          code: 'scope/item-excluded',
          message: `key ${row.key} 已软删（excluded）⇒ ⛔ 不可加项；先让源文档同 key 再现并 superagent_scope_sync（解除 excluded），或换 key`,
          key: row.key,
          ledgerUnchanged: true,
          sourceHint: sourceHint === '' ? undefined : sourceHint,
        }
      }
      idempotentKeys.push(row.key)
      continue
    }
    toAdd.push(row)
  }
  if (toAdd.length === 0) {
    return {
      ok: true,
      changed: false,
      idempotent: true,
      workspace,
      scopeId: id,
      added: [],
      idempotentKeys,
      ...(sourceHint === '' ? {} : { sourceHint }),
      note: '幂等：所有 key 已存在（changed:false；⛔ 不覆盖既有 item；新增走源文档 + scope_sync 或换 key）。',
    }
  }
  // 依赖/伪依赖校验（沿用 create 校验口径；既有项 sanitize 为契约字段）。
  const contractOf = (row) => {
    const trial = { key: textOfScope(row.key), title: textOfScope(row.title), deps: Array.isArray(row.deps) ? row.deps.map(value => (typeof value === 'string' ? value.trim() : '')).filter(value => value !== '') : [] }
    if (textOfScope(row.resource) !== '') trial.resource = textOfScope(row.resource)
    return trial
  }
  const trialItems = [...scopeBefore.items.map(contractOf), ...toAdd.map(contractOf)]
  const validation = scopes.validateScopeInput({ items: trialItems, gates: scopeBefore.gates, resources: scopeBefore.resources })
  if (validation.ok !== true) return { ok: false, code: validation.code, message: validation.message, errors: validation.errors, ledgerUnchanged: true }
  // deps 不得引用已软删（excluded）项（已排除项不可作为可满足依赖）。
  const excludedKeySet = new Set(scopeBefore.items.filter(row => row.excluded === true).map(row => row.key))
  for (const row of toAdd) {
    const badDep = (Array.isArray(row.deps) ? row.deps : []).find((token) => typeof token === 'string' && !token.startsWith('gate:') && !token.startsWith('resource:') && excludedKeySet.has(token.trim()))
    if (badDep !== undefined) {
      return { ok: false, code: 'scope/dep-excluded', message: `item ${row.key} 的 deps 引用已软删项 "${badDep}" ⇒ ⛔ 不允许（先恢复该项或改 deps）`, ledgerUnchanged: true, dep: badDep, key: row.key }
    }
  }
  // Q12 审阅门（add 必须过）
  const proposed = toAdd.map(row => ({
    key: row.key,
    title: row.title,
    deps: Array.isArray(row.deps) ? row.deps.filter(value => typeof value === 'string') : [],
    contextRefs: row.contextRefs,
    // 2026-12-07（authz 记录批 R2）：审核快照投影授权等级（只读；供审核 AI 判断是否越级）。
    authz: row.authz,
    ...(row.authzReason === '' ? {} : { authzReason: row.authzReason }),
    ...(textOfScope(row.resource) !== '' ? { resource: textOfScope(row.resource) } : {}),
  }))
  const gate = await scopeItemWriteAuditOf(workspace, {
    kind: 'add',
    scopeId: id,
    scope: plain({ id: scopeBefore.id, title: scopeBefore.title, items: scopeBefore.items }),
    // 早期环 F2 [快照字段补全]：与 drop/archive 同口径的派生状态 + 源文档（审核 AI 可核收口影响）。
    view: {
      closureReady: viewBefore.closureReady === true,
      progress: plain(viewBefore.progress ?? null),
      counts: plain(viewBefore.counts ?? null),
      excludedKeys: Array.isArray(viewBefore.excludedKeys) ? viewBefore.excludedKeys.slice(0, 50) : [],
      items: (Array.isArray(viewBefore.items) ? viewBefore.items : []).slice(0, 100).map((row) => ({
        key: row?.key ?? null,
        title: row?.title ?? null,
        state: row?.state ?? null,
        // 2026-12-07（authz 记录批 R2）：审核快照投影授权等级（只读；缺失兜底 suggest（L2））。
        authz: scopes.isScopeAuthzLevel(row?.authz) ? textOfScope(row.authz) : scopes.SCOPE_AUTHZ_DEFAULT,
        reason: row?.reason ?? null,
        ticketId: row?.ticketId ?? null,
        chainId: row?.chainId ?? null,
        excluded: row?.excluded === true,
        deferredNoSlot: row?.deferredNoSlot === true,
        // 早期环 F7：add 审核投影补 evidence/note（口径同 archive/drop；与 scope.items/派生 view 同源）。
        evidence: Array.isArray(row?.evidence) ? row.evidence.slice(0, 10) : [],
        note: typeof row?.note === 'string' ? row.note.slice(0, 300) : '',
      })),
    },
    sourceDocs: sourceDocPathsBefore.slice(0, 20),
    proposedItems: proposed,
    idempotentKeys,
    reason: reason === '' ? '显式加项（scope_add）' : reason,
    originSessionId,
    agent: exec?.agent,
  })
  if (gate.ok !== true) return { workspace, scopeId: id, added: [], ...gate }
  const written = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const liveScopes = scopes.normalizeScopes(state)
    const live = scopes.findScopeById(liveScopes, id)
    if (live === undefined) return { ok: false, code: 'scope/not-found' }
    if (live.archived === true) return { ok: false, code: 'scope/archived' }
    const liveKeys = new Map(live.items.map(row => [row.key, row]))
    const added = []
    const skipped = []
    const builtItems = []
    const authzReasonByKey = new Map(toAdd.map(row => [row.key, textOfScope(row.authzReason)]))
    for (const row of toAdd) {
      const existing = liveKeys.get(row.key)
      if (existing !== undefined) {
        if (existing.excluded === true) return { ok: false, code: 'scope/item-excluded', key: row.key }
        skipped.push(row.key)
        continue
      }
      const built = scopes.buildItemsFromInput([row], { nowIso })[0]
      if (built === undefined) return { ok: false, code: 'scope/item-invalid', key: row.key }
      // 2026-12-07（authz 记录批 R2 / D8）：非默认授权等级 ⇒ note 追加一行（reason 不落 item 字段）。
      if (built.authz !== scopes.SCOPE_AUTHZ_DEFAULT) {
        scopes.appendScopeItemAuthzNoteOf(built, {
          oldAuthz: scopes.SCOPE_AUTHZ_DEFAULT,
          newAuthz: built.authz,
          authzReason: authzReasonByKey.get(row.key) ?? '',
          by: originSessionId,
        })
      }
      live.items.push(built)
      liveKeys.set(row.key, built)
      builtItems.push(built)
      added.push(row.key)
    }
    if (added.length === 0) return { ok: true, changed: false, scope: live, added, skipped }
    // 早期版本 / F9-B R2：新增 item 持久 state 按 deps/gate 判定（与 create/sync 同一函数；
    // 源文档 ✅ 依赖可满足 ⇒ ready；否则 pending）；⛔ 不覆盖既有 item 的 state。
    const initial = scopes.applyInitialScopeItemStatesOf(live, builtItems, {
      tickets: isScopeObject(state.tickets) ? state.tickets : {},
      chains: isScopeObject(state.chains) ? state.chains : {},
      scopes: liveScopes,
      ...(Number.isInteger(state.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
      ...(Object.keys(addDepSources).length === 0 ? {} : { sources: addDepSources }),
      ...(sourceBeforeParsed !== undefined ? { parsed: sourceBeforeParsed } : {}),
    })
    live.updatedAt = nowIso
    const index = state.scopes.findIndex(row => isScopeObject(row) && String(row.id ?? '') === id)
    if (index >= 0) state.scopes[index] = live
    return { ok: true, changed: true, scope: live, added, skipped, initial, authzSnapshot: builtItems.map(item => ({ key: item.key, authz: item.authz })), authzChanges: builtItems.filter(item => item.authz !== scopes.SCOPE_AUTHZ_DEFAULT).map(item => ({ key: item.key, oldAuthz: scopes.SCOPE_AUTHZ_DEFAULT, newAuthz: item.authz, authzReason: (authzReasonByKey.get(item.key) ?? '') === '' ? null : authzReasonByKey.get(item.key), by: originSessionId === '' ? 'unknown' : originSessionId })) }
  })
  if (written.ok !== true) return { workspace, scopeId: id, added: [], ...written }
  const stateAfter = await readState(workspace)
  const scopesAfter = scopes.normalizeScopes(stateAfter)
  const scopeAfter = scopes.findScopeById(scopesAfter, id)
  const sourcesAfter = await readScopeSourcesOf(workspace, scopesAfter, { onlyId: id })
  const viewAfter = scopeAfter === undefined ? null : scopes.deriveScopeView(scopeAfter, await scopeViewContextOf(workspace, stateAfter, scopesAfter, { sources: sourcesAfter }))
  if (written.changed !== true) {
    return {
      ok: true,
      changed: false,
      idempotent: true,
      workspace,
      scopeId: id,
      added: [],
      idempotentKeys: [...new Set([...idempotentKeys, ...(written.skipped ?? [])])],
      ...(sourceHint === '' ? {} : { sourceHint }),
      scope: viewAfter === null ? null : scopeBriefOf(scopeAfter, await scopeViewContextOf(workspace, stateAfter, scopesAfter, { sources: sourcesAfter })),
      note: '幂等：并发/重复加项 ⇒ 全部 key 已存在（changed:false；零写入）。',
    }
  }
  await appendEvent(workspace, {
    kind: scopes.SCOPE_EVENTS.ITEM_ADDED,
    at: nowIso,
    scopeId: id,
    keys: written.added,
    addedCount: written.added.length,
    idempotentKeys: [...new Set([...idempotentKeys, ...(written.skipped ?? [])])],
    // 早期版本 / F9-B R2：新增项持久 state 审计（before=null）。
    ...(Array.isArray(written.initial?.plan) && written.initial.plan.length > 0
      ? { stateChanges: written.initial.plan.map((row) => ({ key: row.key, oldState: null, newState: row.to })) }
      : {}),
    // 2026-12-07（authz 记录批 R2）：授权等级逐项快照（强制存在）+ 非默认等级升级审计（复用既有 kind，⛔ 新 kind）。
    itemAuthz: Array.isArray(written.authzSnapshot) ? written.authzSnapshot : [],
    ...(Array.isArray(written.authzChanges) && written.authzChanges.length > 0 ? { authzChanges: written.authzChanges } : {}),
    reason: reason === '' ? null : reason,
    originSessionId,
    audit: { auditId: gate.audit.auditId, state: gate.audit.state, contextInheritance: gate.audit.contextInheritance, reasonCount: Array.isArray(gate.audit.reasons) ? gate.audit.reasons.length : 0 },
  })
  // 早期版本 F5 R2 [ring-plan §R2.2-2]：显式新增项成功 ⇒ 同上 host hook（只对新增 item 生成；幂等命中路径在上方早退不触发）。
  await fireHook('scopeItemsChanged', {
    workspace,
    scopeId: id,
    addedKeys: Array.isArray(written.added) ? [...written.added] : [],
    originSessionId,
  })
  return {
    ok: true,
    changed: true,
    idempotent: false,
    workspace,
    scopeId: id,
    added: written.added,
    addedCount: written.added.length,
    idempotentKeys: [...new Set([...idempotentKeys, ...(written.skipped ?? [])])],
    audit: gate.audit,
    noTicketsBuilt: true,
    ...(sourceHint === '' ? {} : { sourceHint }),
    // 早期版本 / F9-B R2：新增项初值（持久 state；与 get 读数一致）。
    ...(Array.isArray(written.initial?.plan)
      ? { itemStates: written.initial.plan.map((row) => ({ key: row.key, state: row.to })) }
      : {}),
    // 2026-12-07（authz 记录批 R2）：新增项授权等级只读回显（强制存在）。
    ...(Array.isArray(written.authzSnapshot) ? { itemAuthz: written.authzSnapshot } : {}),
    scope: viewAfter === null ? null : scopeBriefOf(scopeAfter, await scopeViewContextOf(workspace, stateAfter, scopesAfter, { sources: sourcesAfter })),
    note: '显式加项：scope 追加 item（⛔ 不建票/不自动派单；建票唯一入口=秘书手动 scope_release）；有 sourcePath 的 scope 优先改源文档+scope_sync。',
  }
}

async function scopeAbandonTool(ctx, args, exec, face) {
  const forbidden = abandonFaceForbiddenOf(face)
  if (forbidden !== undefined) return forbidden
  const workspace = resolveWorkspace(ctx, exec)
  const action = enumArg(args, 'action', ABANDON_ACTIONS, { fallback: 'abandon' })
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const key = stringArg(args, 'key', { required: true, max: scopes.SCOPE_LIMITS.key })
  const reason = stringArg(args, 'reason', { max: scopes.SCOPE_LIMITS.reason, fallback: '' })
  const originSessionId = sessionIdOf(exec) ?? ''
  const at = new Date().toISOString()
  if (action === 'restore') {
    const stateBefore = await readState(workspace)
    const scopesBefore = scopes.normalizeScopes(stateBefore)
    const scopeBefore = scopes.findScopeById(scopesBefore, id)
    if (scopeBefore === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在`, ledgerUnchanged: true }
    const sources = await readScopeSourcesOf(workspace, scopesBefore, { onlyId: id })
    const viewCtx = await scopeViewContextOf(workspace, stateBefore, scopesBefore, { sources })
    const parsed = isScopeObject(sources[id]) && sources[id].ok === true ? sources[id].parsed : undefined
    const restoreCtx = {
      tickets: isScopeObject(stateBefore?.tickets) ? stateBefore.tickets : {},
      chains: isScopeObject(stateBefore?.chains) ? stateBefore.chains : {},
      scopes: scopesBefore,
      ...(parsed === undefined ? { sourceAvailable: scopeBefore.sourcePath === '' } : { parsed }),
    }
    // 预检短路（⛔ 进 withState）：非 abandoned/excluded/归档/不存在 ⇒ 结构化返回且逐字节零写入。
    const planned = scopes.planScopeItemRestoreOf(scopeBefore, key, restoreCtx)
    if (planned.ok !== true) return { ok: false, workspace, action, scopeId: id, itemKey: key, ledgerUnchanged: true, ...planned }
    if (planned.changed !== true) {
      return {
        ok: true,
        workspace,
        action: 'restore',
        changed: false,
        idempotent: true,
        scopeId: id,
        itemKey: key,
        oldState: planned.oldState ?? null,
        newState: planned.oldState ?? null,
        note: '幂等：item 当前不是 abandoned（changed:false；零写入/零事件）。',
      }
    }
    const written = await withState(workspace, (state) => {
      scopes.ensureScopesForWrite(state)
      const liveScopes = scopes.normalizeScopes(state)
      const live = scopes.findScopeById(liveScopes, id)
      if (live === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在` }
      const applied = scopes.applyScopeItemRestoreOf(live, key, { ctx: restoreCtx, at })
      if (applied.ok !== true || applied.changed !== true) return applied
      const index = state.scopes.findIndex((row) => isScopeObject(row) && String(row.id ?? '') === id)
      if (index >= 0) state.scopes[index] = live
      return applied
    })
    if (written.ok !== true) return { workspace, action, ...written, ledgerUnchanged: true }
    if (written.changed !== true) {
      return {
        ok: true,
        workspace,
        action: 'restore',
        changed: false,
        idempotent: true,
        scopeId: id,
        itemKey: key,
        oldState: written.oldState ?? null,
        newState: written.oldState ?? null,
        note: '幂等：item 当前不是 abandoned（changed:false；零写入/零事件）。',
      }
    }
    await appendEvent(workspace, {
      kind: scopes.SCOPE_EVENTS.ITEM_RESTORED,
      at,
      scopeId: id,
      itemKey: key,
      oldState: written.oldState,
      newState: written.newState,
      ...(written.materialized === true ? { materialized: true } : {}),
      reason: reason === '' ? null : reason,
      by: originSessionId === '' ? 'unknown' : originSessionId,
      via: 'manual-restore',
    })
    return {
      ok: true,
      workspace,
      action: 'restore',
      changed: true,
      scopeId: id,
      itemKey: key,
      oldState: written.oldState,
      newState: written.newState,
      ...(written.materialized === true ? { materialized: true } : {}),
      note: '废弃恢复：item.state 按 deps/gate 复判（未物化）/running（已物化）；⛔ 不改票/链状态。',
    }
  }
  if (reason === '') fail('superagent/invalid-args', '`reason` is required for abandon（废弃必须给具体理由，交 Q12 审核 AI 复核）')
  const stateBefore = await readState(workspace)
  const scopesBefore = scopes.normalizeScopes(stateBefore)
  const scopeBefore = scopes.findScopeById(scopesBefore, id)
  if (scopeBefore === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在`, ledgerUnchanged: true }
  const planned = scopes.planScopeItemStateWriteOf(scopeBefore, key, scopes.SCOPE_ITEM_PERSISTED_STATE.ABANDONED, {
    tickets: stateBefore?.tickets,
    chains: stateBefore?.chains,
  })
  if (planned.ok !== true) return { ok: false, workspace, scopeId: id, itemKey: key, ledgerUnchanged: true, ...planned }
  if (planned.changed !== true) {
    return {
      ok: true,
      workspace,
      action: 'abandon',
      changed: false,
      idempotent: true,
      scopeId: id,
      itemKey: key,
      oldState: planned.oldState,
      newState: planned.newState,
      note: planned.alreadyExcluded === true
        ? '幂等：item 已软删（excluded）且 state=abandoned（changed:false；零写入/零事件）。'
        : '幂等：state 与目标同值（changed:false；零写入/零事件）。',
    }
  }
  const sources = await readScopeSourcesOf(workspace, scopesBefore, { onlyId: id })
  const viewCtx = await scopeViewContextOf(workspace, stateBefore, scopesBefore, { sources })
  const viewBefore = scopes.deriveScopeView(scopeBefore, viewCtx)
  const itemView = Array.isArray(viewBefore?.items) ? viewBefore.items.find((row) => row.key === key) : undefined
  const auditGate = await abandonAuditGateOf(workspace, exec, {
    targetKind: 'scope-item',
    targetId: id,
    targetKey: key,
    title: planned.item?.title ?? key,
    currentStatus: textOfScope(itemView?.state) || textOfScope(planned.oldState),
    reason,
    ticketId: planned.item?.ticketId ?? null,
    chainId: planned.item?.chainId ?? null,
    materialized: scopes.isMaterializedScopeItemOf(planned.item),
    terminal: planned.materializedAbandon?.terminal ?? [],
    originSessionId,
    agent: exec?.agent,
  })
  if (auditGate.ok !== true) return { workspace, action, scopeId: id, itemKey: key, ...auditGate, ledgerUnchanged: true }
  const written = await withState(workspace, (state) => {
    scopes.ensureScopesForWrite(state)
    const liveScopes = scopes.normalizeScopes(state)
    const live = scopes.findScopeById(liveScopes, id)
    if (live === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${id} 不存在` }
    const applied = scopes.applyScopeItemStateWriteOf(live, key, scopes.SCOPE_ITEM_PERSISTED_STATE.ABANDONED, {
      by: originSessionId,
      at,
      ctx: { tickets: state.tickets, chains: state.chains },
    })
    if (applied.ok !== true || applied.changed !== true) return applied
    const index = state.scopes.findIndex((row) => isScopeObject(row) && String(row.id ?? '') === id)
    if (index >= 0) state.scopes[index] = live
    return applied
  })
  if (written.ok !== true) return { workspace, action, scopeId: id, itemKey: key, ...written, ledgerUnchanged: true }
  await appendEvent(workspace, {
    kind: scopes.SCOPE_EVENTS.ITEM_ABANDONED,
    at,
    scopeId: id,
    itemKey: key,
    oldState: written.oldState,
    newState: written.newState,
    ...(written.materializedAbandon !== undefined && written.materializedAbandon !== null
      ? { materialized: true, terminal: Array.isArray(written.materializedAbandon.terminal) ? written.materializedAbandon.terminal : [] }
      : {}),
    reason,
    by: originSessionId === '' ? 'unknown' : originSessionId,
    audit: {
      auditId: auditGate.audit?.auditId ?? null,
      state: auditGate.audit?.state ?? 'approved',
      contextInheritance: auditGate.audit?.contextInheritance ?? null,
      reasonCount: Array.isArray(auditGate.audit?.reasons) ? auditGate.audit.reasons.length : 0,
    },
  })
  return {
    ok: true,
    workspace,
    action: 'abandon',
    changed: true,
    scopeId: id,
    itemKey: key,
    oldState: written.oldState,
    newState: written.newState,
    ...(written.materializedAbandon !== undefined && written.materializedAbandon !== null
      ? { materialized: true, terminal: Array.isArray(written.materializedAbandon.terminal) ? written.materializedAbandon.terminal : [] }
      : {}),
    audit: auditGate.audit,
    note: '废弃＝需求取消/放弃（⛔ 失败/完成）；账本/证据/事件保留；误废用同一工具 action:"restore"。',
  }
}



export { stampScopeCtx, scopeCreateTool, scopeSyncTool, scopeListTool, scopeUpdateTool, scopeReleaseTool, scopeArchiveTool, scopeDropTool, scopeAddTool, scopeAbandonTool }
