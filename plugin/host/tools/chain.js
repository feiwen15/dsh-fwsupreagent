// plugin/host/tools/chain.js — chain 族（create/from_plan/append/start/pause/stop/abandon/pause/resume）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （6796–8313），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { ABANDON_ACTIONS, abandonAuditGateOf, abandonFaceForbiddenOf, applyChainScopeLinkOf, applyExplicitChainScopeLinkOf, authorizationDocMetaOf, authorizationDocOf, chainScopeDecisionOf, chainScopeLinkFailOf, explicitChainScopeArgsOf, isScopeObject, isoNowOf, planExplicitChainScopeBindOf, scopeRequiredPayload } from './scope-helpers.js'
import { LIMITS, enumArg, errorPayload, fail, intArg, plain, sessionIdOf, stringArg } from './args.js'
import { apiOf, asChainResult, chainSummary } from './views.js'
import { appendContextEvent, contextReadGatePayloadOf, contextRefsInputOf, contextRefsRejectPayload, deliveryClassParamOf, scopeConfirmGateOf } from './context-helpers.js'
import { fireHook, setToolHooks } from './hook-state.js'
// R3（T-20261205-633）：级联停链后的 `ticketStopped` 收口唯一入口（panel-organize 自动收口同口径共用）。
import { fireTicketStoppedHooks, stoppedCascadeTicketsOf } from '../stop-cascade-hooks.js'
import { normalizeInstallApproval } from './ticket.js'
import { trimToolOutput } from './output.js'
import { appendEvent, readState, resolveWorkspace, withState } from '../storage.js'
import { readFile, readdir, stat } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { baseName, hashText, parseCardFiles, parsePlanText, stepsToChainTasks } from '../plan.js'
import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import { normalizeDeliveryClass } from '../ticket-class.js'
import * as contextRefs from '../context-refs.js'
import * as contextInject from '../context-inject.js'
import { fromChainStatus, fromTicketStatus } from '../status-normalize.js'
import { PAUSE_SCOPES, PAUSE_SUBAGENTS } from '../pause-core.js'
import { PAUSE_AUDIT_TOOL_SOURCES } from '../pause-audit.js'
import { isPerChainRotation, isValidAgentName, perChainManagerNameOf, ringManagerOf } from '../manager-rotation.js'
// R2（T-20261205-668）：总管名字解析**单一实现**（live 树优先 + 同名歧义 fail-closed + 宿主归档剔除）。
// `chain_create` 与 `chain_create_from_plan` 的预检/事务内解析都调它；票派单共用同一纯核心。
import { resolveManagerBindingOf } from '../manager-resolve.js'
import * as managers from '../managers.js'
import * as scopes from '../scopes.js'
import { managerRotationOfWorkspace } from './manager-name.js'

// ---------------------------------------------------------------------------
// chain tools
// ---------------------------------------------------------------------------

async function chainCreate(ctx, args, exec, face) {
  const workspace = resolveWorkspace(ctx, exec)
  const title = stringArg(args, 'title', { required: true, max: LIMITS.title })
  const originSessionId = sessionIdOf(exec)
  // 环 10：链级票类型缺省（环票按 task 级 > 链级 > 类A 继承；非法值结构化拒绝）。
  const chainClassCheck = deliveryClassParamOf(args?.deliveryClass)
  if (chainClassCheck.ok !== true) return chainClassCheck
  const chainDeliveryClass = chainClassCheck.value
  const rawTasks = Array.isArray(args?.tasks) ? args.tasks : undefined
  if (rawTasks === undefined || rawTasks.length === 0) fail('superagent/invalid-args', '`tasks` must be a non-empty array')
  if (rawTasks.length > LIMITS.chainTasks) fail('superagent/invalid-args', `\`tasks\` has too many entries (max ${LIMITS.chainTasks})`)
  // 逐项先校验 task 级票类型（非法即拒绝，⛔ 不静默当类A）。
  for (let index = 0; index < rawTasks.length; index++) {
    const item = rawTasks[index]
    if (item === null || typeof item !== 'object') continue
    const taskClassCheck = deliveryClassParamOf(item.deliveryClass, `tasks[${index}].deliveryClass`)
    if (taskClassCheck.ok !== true) return taskClassCheck
  }
  const tasks = rawTasks.map((item, index) => {
    if (item === null || typeof item !== 'object') fail('superagent/invalid-args', `\`tasks[${index}]\` must be an object`)
    const taskClass = normalizeDeliveryClass(item.deliveryClass)
    return {
      title: stringArg(item, 'title', { required: true, max: LIMITS.title }),
      task: stringArg(item, 'task', { required: true, max: LIMITS.task }),
      delivery: stringArg(item, 'delivery', { max: LIMITS.delivery, fallback: '' }) || null,
      ...(taskClass !== '' ? { deliveryClass: taskClass } : {}),
      // 早期环 T [Q18]：环级 contextRefs（原始声明；存在性校验/读取门禁在下方统一做）。
      ...(item.contextRefs !== undefined ? { contextRefs: item.contextRefs } : {}),
    }
  })
  // -------------------------------------------------------------------------
  // 早期环 T：建链前**三道门禁**（全部先于建链/落票/hook，零写入）：
  //  ① 存在性：链级 + 逐环 contextRefs 全部 stat 通过，否则 `context/missing`（列缺失项与解析结果）；
  //  ② 读取门禁：声明了 refs ⇒ 必须带 `contextRead` 覆盖**全部** refs + ≥1 条关键用户原文/结论，
  // 否则 `context/not-read-before-chain`（⛔ 不建链、⛔ 不派单——用途 1「全量读后再建链出工作卡，防跑歪」）；
  //  ③ 无活动 scope 创建确认门：`scope-confirm-required`，显式 `confirmSkipScope:true` 才放行 + 审计。
  // -------------------------------------------------------------------------
  const chainContextChecked = await contextRefsInputOf(workspace, args?.contextRefs, { field: 'contextRefs' })
  if (chainContextChecked.ok !== true) return contextRefsRejectPayload(workspace, chainContextChecked, { tool: 'chain_create' })
  const taskContextChecked = []
  for (let index = 0; index < tasks.length; index++) {
    const checked = await contextRefsInputOf(workspace, tasks[index].contextRefs, { field: `tasks[${index}].contextRefs` })
    if (checked.ok !== true) return contextRefsRejectPayload(workspace, checked, { tool: 'chain_create', ringIndex: index })
    taskContextChecked.push(checked)
    if (checked.refs.length > 0) tasks[index].contextRefs = checked.refs
    else delete tasks[index].contextRefs
    if (checked.entries.length > 0) tasks[index].contextRefsResolved = checked.entries
  }
  const requiredContextRefs = contextRefs.mergeContextRefs(chainContextChecked.refs, ...taskContextChecked.map((row) => row.refs))
  const taskContextRoot = chainContextChecked.taskContextRoot
  const contextReadChecked = contextRefs.normalizeContextRead(args?.contextRead)
  if (contextReadChecked.ok !== true) {
    return { ok: false, code: contextReadChecked.code, message: contextReadChecked.message, workspace, ledgerUnchanged: true }
  }
  if (requiredContextRefs.length > 0) {
    const coverage = contextRefs.validateContextReadCoverage({
      requiredRefs: requiredContextRefs,
      contextRead: args?.contextRead,
      workspace,
      taskContextRoot,
    })
    if (coverage.ok !== true) {
      await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN, contextRefs.contextEventPayload({
        kind: contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN,
        refs: requiredContextRefs,
        entries: [...chainContextChecked.entries, ...taskContextChecked.flatMap((row) => row.entries)],
        missing: coverage.missing,
        workspace,
        taskContextRoot,
        reason: coverage.message,
        source: 'chain_create',
      }))
      return contextReadGatePayloadOf({ refs: requiredContextRefs }, coverage, { tool: 'chain_create', workspace })
    }
  }
  // 早期版本 [C′]：进 scope 是建链前提（bypass 已废弃）。授权文档识别＝链级 ∪ 各环级 contextRefs
  // （lead R2 钉口径：只写环级 refs 的链不得误判 `scope/required`）。
  const nowIso = isoNowOf()
  const authDoc = authorizationDocOf(workspace, [chainContextChecked.entries, ...taskContextChecked.map((row) => row.entries)])
  const authDocRead = authDoc.ok === true ? await authorizationDocMetaOf(authDoc.absolutePath) : null
  const scopeDecision = chainScopeDecisionOf(await scopeConfirmGateOf(workspace, args), authDoc)
  if (scopeDecision.mode === 'invalid') {
    return { ok: false, code: 'superagent/invalid-args', message: '`confirmSkipScope` must be a boolean（⚠️ 该参数已废弃：传 true 不再放行；进 scope 是建链前提）', workspace, ledgerUnchanged: true }
  }
  const bypassIgnored = scopeDecision.mode !== 'legacy' && args?.confirmSkipScope === true
  // 0.6.75：显式 scope 绑定（可选 `scopeId`/`itemKey`）——给定则精确绑定（存在/本工作区/未归档/未物化校验，
  // 失败 ⇒ 结构化拒绝且零写入）；缺省 ⇒ 既有推导（自动归属/自动建 scope）逐字不变。显式命中时不再走自动推导。
  const explicitScopeArgs = explicitChainScopeArgsOf(args)
  if (explicitScopeArgs.ok !== true) {
    return { ok: false, code: explicitScopeArgs.code, message: explicitScopeArgs.message, workspace, ledgerUnchanged: true }
  }
  let explicitBindTarget = null
  if (explicitScopeArgs.requested === true) {
    const planned = planExplicitChainScopeBindOf(await readState(workspace), workspace, explicitScopeArgs)
    if (planned.ok !== true) return { ok: false, code: planned.code, message: planned.message, workspace, ledgerUnchanged: true }
    explicitBindTarget = { scopeId: planned.scopeId, itemKey: planned.itemKey }
  }
  // 显式绑定本身即满足「进 scope」前提 ⇒ 无活动 scope 门只在缺省推导路径生效。
  if (scopeDecision.mode === 'required' && explicitBindTarget === null) {
    return scopeRequiredPayload(workspace, {
      tool: 'chain_create',
      contextRefCount: requiredContextRefs.length,
      authorizationDocCount: authDoc.count,
      bypassIgnored,
      readGate: requiredContextRefs.length > 0 ? 'passed' : 'not-required',
    })
  }
  const chainCreateInput = {
    title,
    tasks,
    originSessionId,
    workspaceRoot: workspace,
    ...(chainDeliveryClass !== '' ? { deliveryClass: chainDeliveryClass } : {}),
    ...(chainContextChecked.refs.length > 0 ? { contextRefs: chainContextChecked.refs } : {}),
    ...(chainContextChecked.entries.length > 0 ? { contextRefsResolved: chainContextChecked.entries } : {}),
  }
  // ENV-16 · per-chain 建链绑定总管（缺陷：per-chain 下 chain.managerSessionId 恒 null ⇒ 执行者能派、
  // 无人可审阅 review/not-allowed）。口径（P1 §四 选项 C，边界逐字）：
  //  - per-chain 模式 ⇒ **必须传 manager**（缺省 ⇒ 结构化拒绝 `manager-name-required`，⛔ 不静默写 null）；
  //  - 其余模式（per-ticket/reuse）⇒ `manager` 参数**忽略**，行为零变化（per-ticket 环总管仍由
  //    `chain_managers_set` 注册，建链不绑）。
  // 解析在事务**外**做一次（fail-early、零写入）；在事务内按现盘 state 再解析一次，避免读-写窗口内
  // 注册表变化导致绑到过期/不存在的会话。
  // R2（T-20261205-668）：两处都调用**单一解析器** `resolveManagerBindingOf`（live 树优先 + 同名歧义 fail-closed
  // + 宿主归档剔除）；显式 `manager=<sessionId>` 快路径行为逐字不变，`source` 值域可新增 live:tree/live:registry。
  const managerArg = stringArg(args, 'manager', { max: LIMITS.manager, fallback: '' })
  // 形态门：合法 DSH 名 或 会话 id（无空白且 ≥8）；其余先于任何读盘/事务拒绝（零写入）。
  // 与 manager-rotation.js#resolveChainManagerBindingOf 的形态判据**同口径**（两处都判，防绕过）。
  if (managerArg !== '' && isValidAgentName(managerArg) !== true && (!/\s/.test(managerArg) && managerArg.length >= 8) !== true) {
    return {
      ok: false,
      code: 'superagent/invalid-args',
      message: `\`manager\` 非法："${managerArg}"（必须是合法 DSH 名：1–32 位小写字母/数字/连字符、以字母开头、不能是 lead；或直接给会话 id——不得含空白且长度 ≥8）`,
      workspace,
      ledgerUnchanged: true,
    }
  }
  let rotation = 'per-chain'
  try { rotation = await managerRotationOfWorkspace(workspace) } catch { rotation = 'per-chain' }
  const bindManager = isPerChainRotation(rotation)
  if (bindManager === true && managerArg === '') {
    // 零写入拒绝：给出建议名与正确用法（与 ticket_create 的 manager-name-required E1-1 同口径）。
    const suggestedName = perChainManagerNameOf(`C-${String(Date.now()).slice(-6)}`)
    return {
      ok: false,
      code: 'manager-name-required',
      workspace,
      rotation,
      ledgerUnchanged: true,
      message: `当前 managerRotation=${rotation}（per-chain：一条链一个总管贯穿全程）：建链必须传 \`manager\`（总管名或会话 id）。先 subagent(name="${suggestedName}") 建总管，再 superagent_chain_create({..., manager:"${suggestedName}"})。⛔ 不传会建出 managerSessionId=null 的链（执行者能派、无人可审阅 review/not-allowed = ENV-16 缺陷）。`,
      suggestedManagerName: suggestedName,
      nextActions: [
        `1) subagent(name="${suggestedName}") 建本链总管`,
        `2) superagent_chain_create({title, tasks:[…], manager:"${suggestedName}"}) 建链（报总管名，建链时解析成真实 sessionId 写入 chain.managerSessionId）`,
        '3) 若总管已存在且已注册，直接传其名字或会话 id',
      ],
    }
  }
  if (bindManager === true && managerArg !== '') {
    const preCheck = await resolveManagerBindingOf(ctx, exec, workspace, managerArg)
    if (preCheck.ok !== true) {
      return {
        ok: false,
        code: preCheck.code,
        workspace,
        rotation,
        manager: managerArg,
        ledgerUnchanged: true,
        message: preCheck.message,
        ...(Array.isArray(preCheck.candidates) ? { candidates: preCheck.candidates } : {}),
        ...(Array.isArray(preCheck.nextActions) ? { nextActions: preCheck.nextActions } : {}),
      }
    }
  }
  // 事务内再解析一次（读-写窗口防漂移）：解析不到/歧义 ⇒ 整个事务不落（零写入，⛔ 不建 managerSessionId=假 id/旧 id 的链）。
  let managerBinding = null
  const created = await withState(workspace, async (state) => {
    const create = apiOf(chains, ['createChain', 'create'])
    if (bindManager === true) {
      // 事务内传**同一事务的 live state**（显式 sessionId 证据按现盘复核；活候选仍由 ctx 提供）。
      const binding = await resolveManagerBindingOf(ctx, exec, workspace, managerArg, { state })
      if (binding.ok !== true) return { failed: binding }
      managerBinding = binding
      chainCreateInput.managerSessionId = binding.sessionId
      chainCreateInput.managerName = binding.name
    }
    if (explicitBindTarget !== null) {
      // 事务内复核（读-写窗口内账本可能已被其它写者改动）：不满足 ⇒ 不建链（零写入语义由调用方返回）。
      const liveTarget = planExplicitChainScopeBindOf(state, workspace, explicitBindTarget)
      if (liveTarget.ok !== true) return { failed: liveTarget }
      const chainRow = asChainResult(create(state, chainCreateInput))
      const scopeLink = applyExplicitChainScopeLinkOf(state, {
        chain: chainRow,
        scopeId: explicitBindTarget.scopeId,
        itemKey: explicitBindTarget.itemKey,
        workspace,
        originSessionId,
        nowIso,
      })
      if (scopeLink.ok !== true) {
        // T-20261205-670（R1 §2.3-③）：显式绑定失败与自动路径同口径撤回本次事务写入（防御性；新建链结构上
        // 不该已被别处绑定，但读-写窗口内若 live 复核通过而绑定写入失败，⛔ 不留半条链/环票）。
        chains.rollbackChainCreationOf(state, chainRow)
        return { failed: scopeLink }
      }
      chains.applyChainScopeIdOf(state, chainRow, scopeLink)
      return { chain: chainRow, scopeLink }
    }
    const chainRow = asChainResult(create(state, chainCreateInput))
    if (scopeDecision.mode === 'legacy') return { chain: chainRow, scopeLink: null }
    // 同一事务：链 + 自动 scope + 绑定同生同灭（失败 ⇒ 整个事务不落，⛔ 不留无 scope 链）。
    const scopeLink = applyChainScopeLinkOf(state, {
      chain: chainRow,
      decision: scopeDecision,
      doc: authDoc,
      docRead: authDocRead,
      originSessionId,
      nowIso,
    })
    // 归属树补全 U4：建链强制归属 —— 绑定**没真正发生**（skip 路径）⇒ 撤回本次事务写入并拒绝，
    // ⛔ 不再产出「ok:true 但 chain.scopeId 为空」的无归属链（零写入：见 chains.rollbackChainCreationOf）。
    const scopeFail = chainScopeLinkFailOf(scopeLink, { tool: 'chain_create', chain: chainRow, workspace })
    if (scopeFail !== null) {
      chains.rollbackChainCreationOf(state, chainRow)
      return { failed: scopeFail }
    }
    // 归属树补全 U3-④：绑定成功后把 scopeId 回写链行 + 首环票（skip 路径不写，⛔ 不伪造归属）。
    chains.applyChainScopeIdOf(state, chainRow, scopeLink)
    return { chain: chainRow, scopeLink }
  })
  if (created.failed !== undefined) {
    // R2：解析失败（unresolved/ambiguous）⇒ 零写入 + 结构化载荷（候选/nextActions 可见，⛔ 静默）。
    // T-20261205-670（R1 §2.3-②）：失败体**透传 helper 全量决策字段**（candidates/scopeSkipReason/nextActions），
    // 纯 additive；⛔ 不再收窄成固定几键（m137-01 需要 scopeSkipReason 判「为什么被拒」）。
    return {
      ...created.failed,
      ok: false,
      workspace,
      ledgerUnchanged: true,
    }
  }
  const chain = plain(created.chain)
  const scopeLink = isScopeObject(created.scopeLink) ? created.scopeLink : null
  if (scopeLink !== null && scopeLink.created === true) {
    // 复用既有 kind `scope/created`（⛔ 不新增事件 kind）；附加 auto/chainId 溯源字段（不改既有字段语义）。
    await appendEvent(workspace, {
      kind: scopes.SCOPE_EVENTS.CREATED,
      at: nowIso,
      scopeId: scopeLink.scopeId,
      title: `[auto] ${String(chain.title ?? '')}`,
      sourcePath: scopeLink.doc || null,
      sourceSha256: authDocRead?.ok === true ? authDocRead.sha256 : null,
      itemCount: 1,
      itemStates: [{ key: 'AUTO', state: 'running' }],
      needsReview: [],
      auto: true,
      chainId: chain.id,
      originSessionId,
    })
    // fail-soft：与 scope_create 同口径通知上下文归属驱动（⛔ 不影响建链结果）。
    try {
      await fireHook('scopeCreated', {
        workspace,
        scopeId: scopeLink.scopeId,
        itemKeys: ['AUTO'],
        chainId: chain.id,
        auto: true,
        originSessionId,
      })
    } catch { /* hook best-effort */ }
  }
  if (scopeLink !== null && scopeLink.created !== true && scopeLink.bound === true) {
    // 复用活跃 scope 的自动绑定 / 显式指定时的精确绑定：复用既有 kind `scope/updated`（附加 source 溯源字段）。
    await appendEvent(workspace, {
      kind: scopes.SCOPE_EVENTS.UPDATED,
      at: nowIso,
      scopeId: scopeLink.scopeId,
      ...(scopeLink.itemKey !== '' ? { itemKey: scopeLink.itemKey } : {}),
      bind: 'chain',
      bindId: chain.id,
      changed: ['chainId'],
      source: scopeLink.explicit === true ? 'chain-explicit' : 'chain-auto',
      originSessionId,
    })
    // C2 R-8a（低成本补充）：建链绑定＝首次物化 ⇒ 冻结审计（无 acceptance/已冻结 ⇒ 不落事件）。
    if (scopeLink.acceptanceFrozen !== undefined && scopeLink.acceptanceFrozen !== null && scopeLink.acceptanceFrozen.frozen === true) {
      await appendEvent(workspace, scopes.buildAcceptanceFrozenEventOf({
        action: 'frozen',
        scopeId: scopeLink.scopeId,
        scopeTitle: '',
        trigger: 'chain-create',
        at: nowIso,
        originSessionId,
        frozenAt: scopeLink.acceptanceFrozen.frozenAt,
        frozenBy: scopeLink.acceptanceFrozen.frozenBy,
        frozenByKind: scopeLink.acceptanceFrozen.frozenByKind,
      }))
    }
  }
  await appendEvent(workspace, {
    kind: 'chain/create',
    chainId: chain.id,
    ticketCount: tasks.length,
    originSessionId,
    ...(chainDeliveryClass !== '' ? { deliveryClass: chainDeliveryClass } : {}),
    ...(requiredContextRefs.length > 0 ? { contextRefCount: requiredContextRefs.length } : {}),
    // ENV-16：per-chain 建链绑定总管的审计（复用既有 kind 附加字段，⛔ 不新增事件 kind）。
    ...(managerBinding !== null ? { managerBinding: managerBinding.source, managerName: managerBinding.name, managerSessionId: managerBinding.sessionId } : {}),
    // 早期版本 [C′]：bypass 被忽略的审计（复用既有 kind 附加字段；⛔ 不落 `scope/skip-confirmed`）。
    ...(bypassIgnored ? { confirmSkipScopeIgnored: true, ...(typeof args?.skipScopeReason === 'string' && args.skipScopeReason.trim() !== '' ? { skipScopeReason: args.skipScopeReason.trim().slice(0, 300) } : {}) } : {}),
    ...(scopeLink !== null ? {
      scopeBinding: scopeLink.created === true ? 'auto-created' : (scopeLink.bound === true ? 'bound-active-scope' : 'skipped'),
      ...(scopeLink.scopeId !== '' ? { scopeId: scopeLink.scopeId } : {}),
      ...(scopeLink.skipped !== null ? { scopeBindSkipped: scopeLink.skipped } : {}),
      ...(scopeLink.explicit === true ? { scopeBindExplicit: true } : {}),
      ...(Array.isArray(scopeLink.candidates) && scopeLink.candidates.length > 0
        ? { scopeBindCandidates: scopeLink.candidates.map((row) => row.scopeId) }
        : {}),
    } : {}),
  })
  // 早期环 T [Q18]：contextRefs 校验通过审计（含 refs 计数 + 解析 root + 链/环票号）。
  if (requiredContextRefs.length > 0) {
    await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.VALIDATED, contextRefs.contextEventPayload({
      kind: contextRefs.CONTEXT_REF_EVENTS.VALIDATED,
      refs: requiredContextRefs,
      entries: [...chainContextChecked.entries, ...taskContextChecked.flatMap((row) => row.entries)],
      workspace,
      taskContextRoot,
      chainId: chain.id,
      ticketId: Array.isArray(chain.ticketIds) ? chain.ticketIds[0] ?? null : null,
      refIds: requiredContextRefs,
      source: 'chain_create',
    }))
  }
  // 早期版本 [C′]：`scopeSkipConfirmed` 不再 fire（bypass 已废弃）；跳过/忽略的审计改为
  // `chain/create` 附加字段 `confirmSkipScopeIgnored` + `scopeBinding/scopeBindSkipped`（⛔ 不新增事件 kind）。
  const firstTicketId = Array.isArray(chain.ticketIds) ? chain.ticketIds[0] ?? null : null
  // 早期版本 F6 环2：建链入口 ctx 注入（**fail-soft：任何失败都不阻断建链**）。
  //  - 收件方预算：总管面（face==='manager'）⇒ 400K；秘书/lead 面（含未知/缺失）⇒ 150K 保守；
  //  - 返回体 additive `contextInjection`/`contextBudget`（未寻址 ⇒ ⛔ 不加字段，旧行为逐字不变）；
  //  - 审计 `context/injection` 只记有界字段（⛔ 正文/大字段）；lead 面内容由 `chainCreated` hook 投递。
  //    （4-① A1 投影：本返回体不走 trimToolOutput；超安全阈值 ⇒ 正文改 hook/injectOnce，见 context-inject.js 常量）
  const contextInjection = await contextInject.prepareChainContextInjection({
    workspace,
    chainId: chain.id,
    ticketId: firstTicketId,
    role: face === 'manager' ? 'manager' : 'lead',
    face: typeof face === 'string' ? face : '',
    contextTaskKey: stringArg(args, 'contextTaskKey', { max: 200, fallback: '' }),
    refs: requiredContextRefs,
    chainRefs: chainContextChecked.refs,
    // A 环（ci-unified-address）：建链即把 scope 绑定与本环 refs 交给统一寻址（①→④），
    // ⛔ 不再只依赖「显式 key / refs 唯一匹配」；无源 ⇒ 可见 skip（attempted 恒 true，N2/E1）。
    scopeId: scopeLink !== null ? scopeLink.scopeId : '',
    scopeItemKey: scopeLink !== null ? scopeLink.itemKey : '',
    ringRefs: Array.isArray(tasks[0]?.contextRefs) ? tasks[0].contextRefs : [],
    ...(tasks.length > 0 ? { ringIndex: 0 } : {}),
    ringCount: tasks.length,
  })
  if (contextInjection.attempted === true && contextInjection.auditEvent !== undefined) {
    try { await appendEvent(workspace, contextInjection.auditEvent) } catch { /* 审计 best-effort（不阻断建链） */ }
  }
  // 早期版本 F6 环3：排链自适应预算审计（`context/budget` 有界字段：tokens/环数/警告计数；
  // ⛔ 正文/大字段）。警告只提示不拒绝建链（拒绝仅参数非法）——链已按原逻辑建好，这里仅留痕 + 返回体字段。
  if (contextInjection.attempted === true && contextInjection.contextBudget !== undefined) {
    try {
      await appendEvent(workspace, contextInject.chainBudgetAuditOf({
        chainId: chain.id,
        role: contextInjection.contextBudget.role,
        budget: contextInjection.contextBudget,
      }))
    } catch { /* 审计 best-effort（不阻断建链） */ }
  }
  await fireHook('chainCreated', {
    workspace, chain, ticketId: firstTicketId, originSessionId, agent: exec?.agent,
    ...(contextInjection.attempted === true ? { contextInject: contextInjection.hookPayload } : {}),
  })
  // 多活跃 scope 且无授权文档路径匹配 ⇒ 通知 lead 一行（复用既有单一通知漏斗；hook 未接线 ⇒
  // 不阻断建链，返回体仍带候选）。⛔ 不静默 skip：否则项永不更新、scope 收不了口。
  if (scopeLink !== null && scopeLink.skipped === 'scope-ambiguous') {
    try {
      await fireHook('scopeBindingSkipped', {
        workspace,
        tool: 'chain_create',
        chainId: chain.id,
        skipped: scopeLink.skipped,
        doc: authDoc.ok === true ? authDoc.ref : '',
        candidates: Array.isArray(scopeLink.candidates) ? scopeLink.candidates : [],
        originSessionId,
      })
    } catch { /* hook best-effort：通知失败不改建链结果（审计已在 chain/create） */ }
  }
  return {
    ok: true,
    workspace,
    chain: chainSummary(chain),
    ticketId: firstTicketId,
    ticketIds: Array.isArray(chain.ticketIds) ? chain.ticketIds : [],
    ...(chainDeliveryClass !== '' ? { deliveryClass: chainDeliveryClass } : {}),
    ...(bypassIgnored ? { confirmSkipScopeIgnored: true } : {}),
    // ENV-16：显式回显绑定结果（秘书可见「总管钉在谁身上」；未绑定 ⇒ 不加字段，旧形状不变）。
    ...(managerBinding !== null
      ? { managerBinding: { manager: managerArg, managerName: managerBinding.name, managerSessionId: managerBinding.sessionId, source: managerBinding.source, rotation } }
      : {}),
    ...(scopeLink !== null
      ? {
        scopeBinding: {
          auto: scopeLink.auto === true,
          created: scopeLink.created === true,
          scopeId: scopeLink.scopeId === '' ? null : scopeLink.scopeId,
          itemKey: scopeLink.itemKey === '' ? null : scopeLink.itemKey,
          bound: scopeLink.bound === true,
          ...(scopeLink.skipped !== null ? { skipped: scopeLink.skipped } : {}),
          doc: scopeLink.doc === '' ? null : scopeLink.doc,
          ...(scopeLink.warning !== '' ? { warning: scopeLink.warning } : {}),
          ...(scopeLink.explicit === true ? { explicit: true } : {}),
          ...(Array.isArray(scopeLink.candidates) && scopeLink.candidates.length > 0
            ? { candidates: scopeLink.candidates.map((row) => ({ scopeId: row.scopeId, title: row.title, freeItems: row.freeItems })) }
            : {}),
        },
      }
      : {}),
    ...(contextInjection.attempted === true ? { contextInjection: contextInjection.contextInjection } : {}),
    ...(contextInjection.attempted === true && contextInjection.contextBudget !== undefined ? { contextBudget: contextInjection.contextBudget } : {}),
  }
}

/**
 * 从计划文件 / 施工卡目录创建任务链（用户需求：链要能追踪到文件）。
 * 解析 checklist / ## 小节 / 目录里的 .md 施工卡 → 每一步带来源（file/heading/line）。
 */
async function chainCreateFromPlan(ctx, args, exec, face) {
  const workspace = resolveWorkspace(ctx, exec)
  const rawPath = stringArg(args, 'planPath', { required: true, max: 400 })
  const mode = enumArg(args, 'mode', ['auto', 'checklist', 'headings', 'dir'], { fallback: 'auto' })
  const title = stringArg(args, 'title', { max: LIMITS.title, fallback: '' })
  const delivery = stringArg(args, 'delivery', { max: LIMITS.delivery, fallback: '' })
  // 环 10：链级票类型缺省（计划链同样可显式标记；非法值结构化拒绝）。
  const planClassCheck = deliveryClassParamOf(args?.deliveryClass)
  if (planClassCheck.ok !== true) return planClassCheck
  const planDeliveryClass = planClassCheck.value
  const maxSteps = intArg(args, 'maxSteps', { min: 1, max: 200, fallback: 40 })
  const originSessionId = sessionIdOf(exec)
  const resolvedPath = isAbsolute(rawPath) ? rawPath : join(workspace, rawPath)
  const rel = relative(workspace, resolvedPath).replace(/\\/g, '/')
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, code: 'superagent/plan-outside-workspace', message: `planPath 必须在工作区内：${rawPath}` }
  }
  let info
  try {
    info = await stat(resolvedPath)
  } catch {
    return { ok: false, code: 'superagent/plan-not-found', message: `找不到计划文件/目录：${rel}` }
  }
  let steps
  let plan
  try {
    if (info.isDirectory()) {
      if (mode !== 'auto' && mode !== 'dir') {
        return { ok: false, code: 'superagent/plan-bad-mode', message: `目录施工卡只支持 mode=auto|dir（收到 ${mode}）` }
      }
      const names = (await readdir(resolvedPath))
        .filter((name) => /\.md$/i.test(name) && !name.startsWith('_'))
        .sort((left, right) => left.localeCompare(right, 'zh-Hans-CN', { numeric: true }))
        .slice(0, maxSteps)
      if (names.length === 0) return { ok: false, code: 'superagent/plan-no-cards', message: `目录里没有 .md 施工卡：${rel}` }
      const files = []
      for (const name of names) files.push({ name, content: await readFile(join(resolvedPath, name), 'utf8') })
      steps = parseCardFiles(files, { dir: rel })
      plan = { file: rel, mode: 'dir', totalSteps: steps.length, hash: hashText(files.map((file) => `${file.name}\n${file.content}`).join('\n---\n')) }
    } else {
      const text = await readFile(resolvedPath, 'utf8')
      const parsed = parsePlanText(text, { file: rel, mode: mode === 'dir' ? 'auto' : mode })
      if (!parsed.ok) return { ok: false, code: `superagent/${parsed.code}`, message: parsed.message }
      steps = parsed.steps.slice(0, maxSteps)
      plan = { file: rel, mode: parsed.mode, totalSteps: steps.length, hash: parsed.hash }
    }
  } catch (error) {
    return { ok: false, code: 'superagent/plan-read-failed', message: error instanceof Error ? error.message : String(error) }
  }
  if (!Array.isArray(steps) || steps.length === 0) return { ok: false, code: 'superagent/plan-no-steps', message: '没有解析出任何步骤' }
  const preview = args.preview === true
  const stepsView = steps.map((step, index) => ({ index: index + 1, title: step.title, source: step.source }))
  if (preview) {
    return { ok: true, preview: true, workspace, plan, steps: stepsView }
  }
  // -------------------------------------------------------------------------
  // 早期环 T attempt3 [N5 修复｜审阅 r16-T-review.md §A3-N5]：本入口与 chain_create **同口径三道门禁**
  // （全部先于建链/落票/hook，零写入）：
  //  ① contextRefs（链级）存在性校验，缺失 ⇒ `context/missing`（零写入）；
  //  ② 声明 refs ⇒ 必须带 contextRead 覆盖**全部** refs + ≥1 条关键用户原文/结论，否则
  //     `context/not-read-before-chain`（⛔ 不建链、⛔ 不派单）；
  //  ③ 无活动 scope ⇒ 结构化 `scope-confirm-required`（零写入、不派单）；显式 `confirmSkipScope:true`
  // 才放行，并在拿到链/票号后落 `scope/skip-confirmed`（链/票号 + 调用方 session + 理由）。
  // 本工具的任务全部来自计划解析（无环级 refs 入参）⇒ requiredContextRefs=链级 refs（首票继承链级 refs
  // 由既有建票口径 chain.js#ticketOf 合并，不另造）。preview 只读不创建 ⇒ 不过门禁（上已返回）。
  // -------------------------------------------------------------------------
  const planContextChecked = await contextRefsInputOf(workspace, args?.contextRefs, { field: 'contextRefs' })
  if (planContextChecked.ok !== true) return contextRefsRejectPayload(workspace, planContextChecked, { tool: 'chain_create_from_plan' })
  const planRequiredRefs = planContextChecked.refs
  const planContextReadChecked = contextRefs.normalizeContextRead(args?.contextRead)
  if (planContextReadChecked.ok !== true) {
    return { ok: false, code: planContextReadChecked.code, message: planContextReadChecked.message, workspace, ledgerUnchanged: true }
  }
  if (planRequiredRefs.length > 0) {
    const coverage = contextRefs.validateContextReadCoverage({
      requiredRefs: planRequiredRefs,
      contextRead: args?.contextRead,
      workspace,
      taskContextRoot: planContextChecked.taskContextRoot,
    })
    if (coverage.ok !== true) {
      await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN, contextRefs.contextEventPayload({
        kind: contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN,
        refs: planRequiredRefs,
        entries: planContextChecked.entries,
        missing: coverage.missing,
        workspace,
        taskContextRoot: planContextChecked.taskContextRoot,
        reason: coverage.message,
        source: 'chain_create_from_plan',
      }))
      return contextReadGatePayloadOf({ refs: planRequiredRefs }, coverage, { tool: 'chain_create_from_plan', workspace })
    }
  }
  // 早期版本 [C′]：与 chain_create 同口径（bypass 已废弃；无活跃 scope ⇒ 有授权文档自动建 scope，无文档拒绝）。
  const planNowIso = isoNowOf()
  const planAuthDoc = authorizationDocOf(workspace, [planContextChecked.entries])
  const planAuthDocRead = planAuthDoc.ok === true ? await authorizationDocMetaOf(planAuthDoc.absolutePath) : null
  const planScopeDecision = chainScopeDecisionOf(await scopeConfirmGateOf(workspace, args), planAuthDoc)
  if (planScopeDecision.mode === 'invalid') {
    return { ok: false, code: 'superagent/invalid-args', message: '`confirmSkipScope` must be a boolean（⚠️ 该参数已废弃：传 true 不再放行；进 scope 是建链前提）', workspace, ledgerUnchanged: true }
  }
  const planBypassIgnored = planScopeDecision.mode !== 'legacy' && args?.confirmSkipScope === true
  // 0.6.75：显式 scope 绑定（可选 `scopeId`/`itemKey`）——与 `chain_create` 同口径（校验失败 ⇒ 结构化拒绝且零写入）。
  const planExplicitScopeArgs = explicitChainScopeArgsOf(args)
  if (planExplicitScopeArgs.ok !== true) {
    return { ok: false, code: planExplicitScopeArgs.code, message: planExplicitScopeArgs.message, workspace, ledgerUnchanged: true }
  }
  let planExplicitBindTarget = null
  if (planExplicitScopeArgs.requested === true) {
    const planned = planExplicitChainScopeBindOf(await readState(workspace), workspace, planExplicitScopeArgs)
    if (planned.ok !== true) return { ok: false, code: planned.code, message: planned.message, workspace, ledgerUnchanged: true }
    planExplicitBindTarget = { scopeId: planned.scopeId, itemKey: planned.itemKey }
  }
  // 显式绑定本身即满足「进 scope」前提 ⇒ 无活动 scope 门只在缺省推导路径生效。
  if (planScopeDecision.mode === 'required' && planExplicitBindTarget === null) {
    return scopeRequiredPayload(workspace, {
      tool: 'chain_create_from_plan',
      contextRefCount: planRequiredRefs.length,
      authorizationDocCount: planAuthDoc.count,
      bypassIgnored: planBypassIgnored,
      readGate: planRequiredRefs.length > 0 ? 'passed' : 'not-required',
    })
  }
  const tasks = stepsToChainTasks(steps, plan)
  const planCreateInput = {
    title: title !== '' ? title : `计划：${baseName(rel)}`,
    tasks,
    plan,
    originSessionId,
    workspaceRoot: workspace,
    route: 'executor',
    delivery,
    ...(planDeliveryClass !== '' ? { deliveryClass: planDeliveryClass } : {}),
    // 早期环 T attempt3 [N5]：与 chain_create 同口径落链级 refs + 解析结果（首票继承由建票口径合并）。
    ...(planContextChecked.refs.length > 0 ? { contextRefs: planContextChecked.refs } : {}),
    ...(planContextChecked.entries.length > 0 ? { contextRefsResolved: planContextChecked.entries } : {}),
  }
  // R2（T-20261205-668）：与 `chain_create` 同口径的可选 `manager` 绑定 —— per-chain 且给了 manager ⇒
  // 用**同一解析器**解析成真实 sessionId 写入链上（审计/回显同 chain_create）；per-chain 没给 ⇒ 照旧建链 +
  // 非阻断提示 `managerBindingMissing:true` + nextActions（⛔ hard reject：既有 12 处调用不传 manager）；
  // 非 per-chain ⇒ 参数忽略（per-ticket/reuse 行为零变化）。
  const planManagerArg = stringArg(args, 'manager', { max: LIMITS.manager, fallback: '' })
  if (planManagerArg !== '' && isValidAgentName(planManagerArg) !== true && (!/\s/.test(planManagerArg) && planManagerArg.length >= 8) !== true) {
    return {
      ok: false,
      code: 'superagent/invalid-args',
      message: `\`manager\` 非法："${planManagerArg}"（必须是合法 DSH 名：1–32 位小写字母/数字/连字符、以字母开头、不能是 lead；或直接给会话 id——不得含空白且长度 ≥8）`,
      workspace,
      ledgerUnchanged: true,
    }
  }
  let planRotation = 'per-chain'
  try { planRotation = await managerRotationOfWorkspace(workspace) } catch { planRotation = 'per-chain' }
  const planBindManager = isPerChainRotation(planRotation)
  if (planBindManager === true && planManagerArg !== '') {
    const preCheck = await resolveManagerBindingOf(ctx, exec, workspace, planManagerArg)
    if (preCheck.ok !== true) {
      return {
        ok: false,
        code: preCheck.code,
        workspace,
        rotation: planRotation,
        manager: planManagerArg,
        ledgerUnchanged: true,
        message: preCheck.message,
        ...(Array.isArray(preCheck.candidates) ? { candidates: preCheck.candidates } : {}),
        ...(Array.isArray(preCheck.nextActions) ? { nextActions: preCheck.nextActions } : {}),
      }
    }
  }
  let planManagerBinding = null
  const created = await withState(workspace, async (state) => {
    const create = apiOf(chains, ['createChain', 'create'])
    if (planBindManager === true && planManagerArg !== '') {
      // 事务内按同一事务的 live state 再解析一次（读-写窗口防漂移）；失败 ⇒ 零写入。
      const binding = await resolveManagerBindingOf(ctx, exec, workspace, planManagerArg, { state })
      if (binding.ok !== true) return { failed: binding }
      planManagerBinding = binding
      planCreateInput.managerSessionId = binding.sessionId
      planCreateInput.managerName = binding.name
    }
    if (planExplicitBindTarget !== null) {
      // 事务内复核（读-写窗口内账本可能已被其它写者改动）：不满足 ⇒ 不建链。
      const liveTarget = planExplicitChainScopeBindOf(state, workspace, planExplicitBindTarget)
      if (liveTarget.ok !== true) return { failed: liveTarget }
      const result = asChainResult(create(state, planCreateInput), { action: true })
      if (!isScopeObject(result) || result.chain === undefined || result.chain === null) {
        return { ...(isScopeObject(result) ? result : { chain: result }), scopeLink: null }
      }
      const scopeLink = applyExplicitChainScopeLinkOf(state, {
        chain: result.chain,
        scopeId: planExplicitBindTarget.scopeId,
        itemKey: planExplicitBindTarget.itemKey,
        workspace,
        originSessionId,
        nowIso: planNowIso,
      })
      if (scopeLink.ok !== true) {
        // T-20261205-670（R1 §2.3-③）：与 chain_create 同口径 —— 显式绑定失败 ⇒ 撤回本次事务写入。
        chains.rollbackChainCreationOf(state, result.chain)
        return { failed: scopeLink }
      }
      chains.applyChainScopeIdOf(state, result.chain, scopeLink)
      return { ...result, scopeLink }
    }
    const raw = create(state, planCreateInput)
    const result = asChainResult(raw, { action: true })
    if (planScopeDecision.mode === 'legacy' || !isScopeObject(result) || result.chain === undefined || result.chain === null) {
      return { ...(isScopeObject(result) ? result : { chain: result }), scopeLink: null }
    }
    // 同一事务：链 + 自动 scope + 绑定同生同灭（⛔ 不留无 scope 链）。
    const scopeLink = applyChainScopeLinkOf(state, {
      chain: result.chain,
      decision: planScopeDecision,
      doc: planAuthDoc,
      docRead: planAuthDocRead,
      originSessionId,
      nowIso: planNowIso,
    })
    // 归属树补全 U4：与 chain_create 同口径（第二份实现必须同步；含撤回写入）。
    const planScopeFail = chainScopeLinkFailOf(scopeLink, { tool: 'chain_create_from_plan', chain: result.chain, workspace })
    if (planScopeFail !== null) {
      chains.rollbackChainCreationOf(state, result.chain)
      return { failed: planScopeFail }
    }
    chains.applyChainScopeIdOf(state, result.chain, scopeLink)
    return { ...result, scopeLink }
  })
  if (created.failed !== undefined) {
    // T-20261205-670（R1 §2.3-②）：与 chain_create 同口径 —— 失败体透传 helper 全量决策字段（纯 additive）。
    return {
      ...created.failed,
      ok: false,
      workspace,
      ledgerUnchanged: true,
    }
  }
  if (!created || created.ok === false || created.chain === undefined || created.chain === null) {
    return { ok: false, code: created?.code ?? 'superagent/chain-create-failed', message: created?.message ?? 'createChain failed' }
  }
  const chain = plain(created.chain)
  const planScopeLink = isScopeObject(created.scopeLink) ? created.scopeLink : null
  if (planScopeLink !== null && planScopeLink.created === true) {
    await appendEvent(workspace, {
      kind: scopes.SCOPE_EVENTS.CREATED,
      at: planNowIso,
      scopeId: planScopeLink.scopeId,
      title: `[auto] ${String(chain.title ?? '')}`,
      sourcePath: planScopeLink.doc || null,
      sourceSha256: planAuthDocRead?.ok === true ? planAuthDocRead.sha256 : null,
      itemCount: 1,
      itemStates: [{ key: 'AUTO', state: 'running' }],
      needsReview: [],
      auto: true,
      chainId: chain.id,
      originSessionId,
    })
    try {
      await fireHook('scopeCreated', {
        workspace,
        scopeId: planScopeLink.scopeId,
        itemKeys: ['AUTO'],
        chainId: chain.id,
        auto: true,
        originSessionId,
      })
    } catch { /* hook best-effort */ }
  }
  if (planScopeLink !== null && planScopeLink.created !== true && planScopeLink.bound === true) {
    await appendEvent(workspace, {
      kind: scopes.SCOPE_EVENTS.UPDATED,
      at: planNowIso,
      scopeId: planScopeLink.scopeId,
      ...(planScopeLink.itemKey !== '' ? { itemKey: planScopeLink.itemKey } : {}),
      bind: 'chain',
      bindId: chain.id,
      changed: ['chainId'],
      source: planScopeLink.explicit === true ? 'chain-explicit' : 'chain-auto',
      originSessionId,
    })
    // C2 R-8a（低成本补充）：建链绑定＝首次物化 ⇒ 冻结审计。
    if (planScopeLink.acceptanceFrozen !== undefined && planScopeLink.acceptanceFrozen !== null && planScopeLink.acceptanceFrozen.frozen === true) {
      await appendEvent(workspace, scopes.buildAcceptanceFrozenEventOf({
        action: 'frozen',
        scopeId: planScopeLink.scopeId,
        scopeTitle: '',
        trigger: 'chain-create-from-plan',
        at: planNowIso,
        originSessionId,
        frozenAt: planScopeLink.acceptanceFrozen.frozenAt,
        frozenBy: planScopeLink.acceptanceFrozen.frozenBy,
        frozenByKind: planScopeLink.acceptanceFrozen.frozenByKind,
      }))
    }
  }
  await appendEvent(workspace, {
    kind: 'chain/create',
    chainId: chain.id,
    ticketCount: tasks.length,
    originSessionId,
    plan: plan.file,
    // R2：计划链可选 manager 的绑定审计（复用既有 kind 附加字段，⛔ 不新增事件 kind）。
    ...(planManagerBinding !== null ? { managerBinding: planManagerBinding.source, managerName: planManagerBinding.name, managerSessionId: planManagerBinding.sessionId } : {}),
    ...(planBypassIgnored ? { confirmSkipScopeIgnored: true, ...(typeof args?.skipScopeReason === 'string' && args.skipScopeReason.trim() !== '' ? { skipScopeReason: args.skipScopeReason.trim().slice(0, 300) } : {}) } : {}),
    ...(planScopeLink !== null ? {
      scopeBinding: planScopeLink.created === true ? 'auto-created' : (planScopeLink.bound === true ? 'bound-active-scope' : 'skipped'),
      ...(planScopeLink.scopeId !== '' ? { scopeId: planScopeLink.scopeId } : {}),
      ...(planScopeLink.skipped !== null ? { scopeBindSkipped: planScopeLink.skipped } : {}),
      ...(planScopeLink.explicit === true ? { scopeBindExplicit: true } : {}),
      ...(Array.isArray(planScopeLink.candidates) && planScopeLink.candidates.length > 0
        ? { scopeBindCandidates: planScopeLink.candidates.map((row) => row.scopeId) }
        : {}),
    } : {}),
  })
  // 早期版本 [C′]：`scopeSkipConfirmed` 不再 fire（bypass 已废弃；忽略/跳过改由 `chain/create` 附加字段审计）。
  const firstTicketId = Array.isArray(chain.ticketIds) ? chain.ticketIds[0] ?? null : null
  // 早期环 T attempt3 [N5]：contextRefs 校验通过审计（含 refs 计数 + 解析 root + 链/首票号）。
  if (planRequiredRefs.length > 0) {
    await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.VALIDATED, contextRefs.contextEventPayload({
      kind: contextRefs.CONTEXT_REF_EVENTS.VALIDATED,
      refs: planRequiredRefs,
      entries: planContextChecked.entries,
      workspace,
      taskContextRoot: planContextChecked.taskContextRoot,
      chainId: chain.id,
      ticketId: firstTicketId,
      refIds: planRequiredRefs,
      source: 'chain_create_from_plan',
    }))
  }
  // 早期环 T attempt3 [N5/Q12]：显式确认跳过 scope 的审计（早期版本 [C′]：bypass 已废弃 ⇒ 分支删除）。
  // 早期版本 F6 环2：计划链同口径 ctx 注入（fail-soft；⛔ 阻断建链）。
  const contextInjection = await contextInject.prepareChainContextInjection({
    workspace,
    chainId: chain.id,
    ticketId: firstTicketId,
    role: face === 'manager' ? 'manager' : 'lead',
    face: typeof face === 'string' ? face : '',
    contextTaskKey: stringArg(args, 'contextTaskKey', { max: 200, fallback: '' }),
    refs: planRequiredRefs,
    chainRefs: planContextChecked.refs,
    // A 环：计划链同口径（scope 绑定 + 本环 refs → 统一寻址；无源 ⇒ 可见 skip）。
    scopeId: planScopeLink !== null ? planScopeLink.scopeId : '',
    scopeItemKey: planScopeLink !== null ? planScopeLink.itemKey : '',
    ringRefs: Array.isArray(tasks[0]?.contextRefs) ? tasks[0].contextRefs : [],
    ...(tasks.length > 0 ? { ringIndex: 0 } : {}),
    ringCount: tasks.length,
  })
  if (contextInjection.attempted === true && contextInjection.auditEvent !== undefined) {
    try { await appendEvent(workspace, contextInjection.auditEvent) } catch { /* 审计 best-effort（不阻断建链） */ }
  }
  // 早期版本 F6 环3：计划链同口径排链预算审计（有界；警告不拒绝建链）。
  if (contextInjection.attempted === true && contextInjection.contextBudget !== undefined) {
    try {
      await appendEvent(workspace, contextInject.chainBudgetAuditOf({
        chainId: chain.id,
        role: contextInjection.contextBudget.role,
        budget: contextInjection.contextBudget,
      }))
    } catch { /* 审计 best-effort（不阻断建链） */ }
  }
  await fireHook('chainCreated', {
    workspace, chain, ticketId: firstTicketId, originSessionId, agent: exec?.agent,
    ...(contextInjection.attempted === true ? { contextInject: contextInjection.hookPayload } : {}),
  })
  // 多活跃 scope 且无授权文档路径匹配 ⇒ 通知 lead 一行（与 `chain_create` 同口径；hook 未接线不阻断建链）。
  if (planScopeLink !== null && planScopeLink.skipped === 'scope-ambiguous') {
    try {
      await fireHook('scopeBindingSkipped', {
        workspace,
        tool: 'chain_create_from_plan',
        chainId: chain.id,
        skipped: planScopeLink.skipped,
        doc: planAuthDoc.ok === true ? planAuthDoc.ref : '',
        candidates: Array.isArray(planScopeLink.candidates) ? planScopeLink.candidates : [],
        originSessionId,
      })
    } catch { /* hook best-effort：通知失败不改建链结果（审计已在 chain/create） */ }
  }
  return {
    ok: true,
    workspace,
    plan,
    steps: stepsView,
    chain: chainSummary(chain),
    ticketId: firstTicketId,
    ticketIds: Array.isArray(chain.ticketIds) ? chain.ticketIds : [],
    ...(planBypassIgnored ? { confirmSkipScopeIgnored: true } : {}),
    // R2：plan-chain 可选总管绑定的回显（字段形状与 chain_create 同；未绑定 ⇒ 不加字段）。
    ...(planManagerBinding !== null
      ? { managerBinding: { manager: planManagerArg, managerName: planManagerBinding.name, managerSessionId: planManagerBinding.sessionId, source: planManagerBinding.source, rotation: planRotation } }
      : {}),
    // R2：per-chain 计划链没传 manager ⇒ **非阻断**提示（⛔ hard reject；建链后注册链级总管即可）。
    ...(planBindManager === true && planManagerArg === ''
      ? {
        managerBindingMissing: true,
        rotation: planRotation,
        nextActions: [
          `1) subagent(name="${perChainManagerNameOf(chain.id)}") 建本链总管`,
          `2) superagent_chain_managers_set({chainId:"${chain.id}", managers:[{scope:"chain", name:"${perChainManagerNameOf(chain.id)}"}]}) 注册（sessionId 可省略，插件按 name 解析；同名歧义 ⇒ manager-session-id-ambiguous）`,
        ],
      }
      : {}),
    ...(planScopeLink !== null
      ? {
        scopeBinding: {
          auto: planScopeLink.auto === true,
          created: planScopeLink.created === true,
          scopeId: planScopeLink.scopeId === '' ? null : planScopeLink.scopeId,
          itemKey: planScopeLink.itemKey === '' ? null : planScopeLink.itemKey,
          bound: planScopeLink.bound === true,
          ...(planScopeLink.skipped !== null ? { skipped: planScopeLink.skipped } : {}),
          doc: planScopeLink.doc === '' ? null : planScopeLink.doc,
          ...(planScopeLink.warning !== '' ? { warning: planScopeLink.warning } : {}),
          ...(planScopeLink.explicit === true ? { explicit: true } : {}),
          ...(Array.isArray(planScopeLink.candidates) && planScopeLink.candidates.length > 0
            ? { candidates: planScopeLink.candidates.map((row) => ({ scopeId: row.scopeId, title: row.title, freeItems: row.freeItems })) }
            : {}),
        },
      }
      : {}),
    ...(contextInjection.attempted === true ? { contextInjection: contextInjection.contextInjection } : {}),
    ...(contextInjection.attempted === true && contextInjection.contextBudget !== undefined ? { contextBudget: contextInjection.contextBudget } : {}),
  }
}

async function chainStart(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  // 早期版本：安装审批门 —— 用户批准安装+重启后，秘书带 installApproval 调本工具，
  // 插件清 gate（state=approved + clearedAt/approvedBy）并恢复链。pending gate 未带批准 ⇒ 拒绝（不绕过门）。
  const installApproval = normalizeInstallApproval(args?.installApproval)
  const originSessionId = sessionIdOf(exec)
  // 早期环3：**与统一 resume 同一核心**（scope=chain）——
  // 恢复 pausedFrom + 链内票 + 补推（下一环补推由 hook 的 continueChainAfterResume 完成，语义与旧 chainStarted 一致）；
  // 安装门 pending 未带批准 ⇒ 仍拒绝（不绕过批准）。hook 未接线（旧装配/单测）⇒ 走下方旧纯函数路径。
  const hooked = await fireHook('resumeScope', {
    workspace,
    scope: 'chain',
    id,
    originSessionId,
    // chain_start 兼容路径 = 显式放行（hold-next-ring 等设计内暂停可由 lead/秘书 chain_start 放行；
    // 安装门仍必须 installApproval，不绕过）。
    allowDesignPauseReasons: true,
    ...(installApproval === undefined ? {} : { installApproval }),
  })
  if (hooked !== undefined) {
    if (hooked.ok !== true) {
      return { ok: false, code: hooked.code ?? 'superagent/chain-failed', message: hooked.message ?? 'chain start blocked' }
    }
    const state = await readState(workspace)
    const chain = state !== null && typeof state === 'object' && state.chains !== null && typeof state.chains === 'object'
      ? state.chains[id]
      : undefined
    const blocked = Array.isArray(hooked.blocked)
      ? hooked.blocked.find((row) => row !== null && typeof row === 'object' && row.code === 'install-approval-required')
      : undefined
    if (blocked !== undefined) {
      const gate = chain !== undefined && typeof chains.installGateLite === 'function' ? chains.installGateLite(chain) : undefined
      return {
        ok: false,
        code: 'superagent/install-approval-required',
        message: blocked.guidance ?? 'chain is awaiting install approval',
        ...(gate === undefined ? {} : { installGate: gate }),
        guidance: blocked.guidance ?? '该链停在 awaiting-install-approval（安装审批门）。请先把安装请求报用户批准并完成安装+重启，再调用 superagent_chain_start({id, installApproval:{by,note}})。',
      }
    }
    const chainChanged = Array.isArray(hooked.changed?.chains) ? hooked.changed.chains[0] : undefined
    const gatePending = chain !== undefined && typeof chain === 'object' && chain.installGate !== null && typeof chain.installGate === 'object'
      && chain.installGate.state === 'pending'
    // 早期环3 修复（REJECT A｜design-card §C.1/§C.7）：旧 `chain_start` 成功后会写 `chain/start` 审计事件
    // （下方旧纯函数路径 L1517 附近），hooks 接线后此前被提前 return 跳过；补推（chainStarted 语义）已由
    // `resumeScope` 的 continuation 覆盖（非 paused 链见 index.js resumeScope 的 unchangedActive 分支），
    // 这里仅恢复旧审计事件（与新核心 `pause/*`/`resume/*` 并存，行为不回归）。
    await appendEvent(workspace, {
      kind: 'chain/start',
      chainId: id,
      originSessionId,
      ...(installApproval === undefined
        ? {}
        : { installApproval: { by: installApproval.by ?? originSessionId, ...(installApproval.note === undefined ? {} : { note: installApproval.note }) } }),
      ...(chainChanged?.gateCleared === true ? { installGateCleared: true } : {}),
    })
    return {
      ok: true,
      workspace,
      chainId: id,
      changed: chainChanged !== undefined,
      chain: chainSummary(plain(chain)),
      ...(chainChanged?.gateCleared === true ? { installGateCleared: true, installApprovalAccepted: true } : {}),
      ...(installApproval !== undefined && chainChanged?.gateCleared !== true && !gatePending ? { installApprovalIgnored: true } : {}),
      ...(Array.isArray(hooked.skipped) && hooked.skipped.length > 0 ? { skipped: plain(hooked.skipped) } : {}),
    }
  }
  let blocked
  let result
  try {
    result = await withState(workspace, (state) => {
      const resume = typeof chains.resumeChainGuarded === 'function'
        ? (live, chainId, options) => chains.resumeChainGuarded(live, chainId, options)
        : (live, chainId) => apiOf(chains, ['resumeChain', 'startChain', 'start'])(live, chainId)
      const raw = resume(state, id, {
        installApproval,
        by: originSessionId,
        at: new Date().toISOString(),
      })
      if (raw !== null && typeof raw === 'object' && raw.ok === false) {
        blocked = raw
        return { changed: null, chain: null, gateCleared: false }
      }
      const shaped = asChainResult(raw, { action: true })
      return {
        changed: shaped.changed ?? null,
        chain: shaped.chain ?? shaped,
        gateCleared: raw.gateCleared === true,
        installApprovalIgnored: raw.installApprovalIgnored === true,
        installGate: raw.chain?.installGate ?? undefined,
      }
    })
  } catch (error) {
    return errorPayload(error)
  }
  if (blocked !== undefined) {
    const rawCode = typeof blocked.code === 'string' ? blocked.code : 'superagent/chain-failed'
    const code = rawCode === 'install-approval-required' ? 'superagent/install-approval-required' : rawCode
    return {
      ok: false,
      code,
      message: blocked.message ?? 'chain start blocked',
      ...(blocked.installGate === undefined ? {} : { installGate: blocked.installGate }),
      guidance: '该链停在 awaiting-install-approval（安装审批门）。请先把安装请求报用户批准并完成安装+重启，再调用 superagent_chain_start({id, installApproval:{by,note}})。',
    }
  }
  await appendEvent(workspace, {
    kind: 'chain/start',
    chainId: id,
    originSessionId,
    ...(installApproval === undefined
      ? {}
      : { installApproval: { by: installApproval.by ?? originSessionId, ...(installApproval.note === undefined ? {} : { note: installApproval.note }) } }),
    ...(result.gateCleared === true ? { installGateCleared: true } : {}),
  })
  await fireHook('chainStarted', { workspace, chainId: id, changed: result.changed, chain: plain(result.chain), originSessionId, agent: exec?.agent, installApproval })
  return {
    ok: true,
    workspace,
    chainId: id,
    changed: result.changed,
    chain: chainSummary(plain(result.chain)),
    ...(result.gateCleared === true ? { installGateCleared: true, installApprovalAccepted: true } : {}),
    ...(result.installApprovalIgnored === true ? { installApprovalIgnored: true } : {}),
  }
}

async function chainPause(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const originSessionId = sessionIdOf(exec)
  // 早期环3 [design-card §C.1]：保留旧工具名，内部走统一 pause 核心（scope=chain ⇒ 链 + 链内活跃票；
  // 在飞执行者只打 pauseRequested）。hook 未接线 ⇒ 旧纯函数路径（行为不回归）。
  const hooked = await fireHook('pauseScope', { workspace, scope: 'chain', id, reason: 'user', confirm: '', originSessionId })
  if (hooked !== undefined) {
    if (hooked.ok !== true) {
      return { ok: false, code: hooked.code ?? 'superagent/chain-failed', message: hooked.message ?? 'chain pause failed' }
    }
    const state = await readState(workspace)
    const chain = state !== null && typeof state === 'object' && state.chains !== null && typeof state.chains === 'object'
      ? state.chains[id]
      : undefined
    return {
      ok: true,
      workspace,
      chainId: id,
      changed: Array.isArray(hooked.changed?.chains) && hooked.changed.chains.length > 0,
      chain: chainSummary(plain(chain)),
      changedItems: plain(hooked.changedItems ?? []),
      requested: plain(hooked.requested ?? []),
      skipped: plain(hooked.skipped ?? []),
    }
  }
  const result = await withState(workspace, (state) => {
    const pause = apiOf(chains, ['pauseChain', 'pause'])
    const raw = asChainResult(pause(state, id), { action: true })
    return { changed: raw.changed ?? null, chain: raw.chain ?? raw }
  })
  await appendEvent(workspace, { kind: 'chain/pause', chainId: id, originSessionId })
  return { ok: true, workspace, chainId: id, changed: result.changed, chain: chainSummary(plain(result.chain)) }
}

/**
 * 早期环3：`superagent_pause`（统一暂停，仅秘书面）。
 *
 * 参数 `{scope:'chain'|'ticket'|'workspace', id?, reason?, note?, confirm?, subagents?, source?}`；source 缺省 user（直通，
 * 向后兼容用户明话/作息定时/脚本调用），仅显式 secretary（秘书/lead 自主判断）⇒ 过独立审核 AI；执行体在
 * index.js `setToolHooks.pauseScope`（pause-core 原子置位 + 审计；缺省在飞执行者只打 pauseRequested，
 * 边界冻结）。早期版本b R4：`subagents:"interrupt"` ⇒ 范围内在飞 worker/manager 先取消当前 turn
 * （会话身份保留可续）再立即冻结，登记 pauseState.subagents[] 供 resume 反向恢复；取消不了如实 degraded。
 * 工具层只做参数校验；hook 未接线 ⇒ 结构化 unavailable（不伪造成功）。
 */
async function pauseUnified(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const scope = enumArg(args, 'scope', PAUSE_SCOPES, { required: true })
  const subagents = enumArg(args, 'subagents', PAUSE_SUBAGENTS, { fallback: 'keep' })
  const id = stringArg(args, 'id', { max: 80, fallback: '' })
  if ((scope === 'chain' || scope === 'ticket') && id === '') {
    fail('superagent/invalid-args', `\`id\` is required when scope=${scope}`)
  }
  if (scope === 'workspace' && id !== '') {
    fail('superagent/invalid-args', '`id` is not allowed when scope=workspace（工作区级暂停不针对单个对象）')
  }
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: 'user' })
  const note = stringArg(args, 'note', { max: LIMITS.note, fallback: '' })
  const confirm = stringArg(args, 'confirm', { max: 40, fallback: '' })
  if (confirm !== '' && confirm !== 'workspace') fail('superagent/invalid-args', '`confirm` only accepts "workspace"')
  // 早期环4：来源标记（**缺省 user** ⇒ 直通 applied，向后兼容不传 source 的用户作息定时/脚本；
  // 仅显式 secretary=秘书/lead 自主判断 ⇒ 过独立审核 AI；rhythm 同 user 直通；⛔ 不得省略口径）。
  const source = enumArg(args, 'source', PAUSE_AUDIT_TOOL_SOURCES, { fallback: 'user' })
  const originSessionId = sessionIdOf(exec)
  const hooked = await fireHook('pauseScope', { workspace, scope, id, reason, note, confirm, subagents, source, originSessionId, agent: exec?.agent })
  if (hooked !== undefined) return hooked
  return {
    ok: false,
    code: 'superagent/pause-unavailable',
    message: '统一暂停执行体未接线（index.js setToolHooks.pauseScope）；请检查插件装配（旧 chain_pause 仍可用）',
  }
}

/**
 * 早期环3：`superagent_resume`（统一恢复，仅秘书面）。
 *
 * 参数 `{scope:'chain'|'ticket'|'workspace', id?, note?}`；按 `pausedFrom` 恢复并补推（不重复派单/注入）；
 * 安装门 pending ⇒ `blocked(install-approval-required)`（须 `superagent_chain_start({installApproval})`）；
 * done/abandoned 终态不可 resume；旧 stopped 读归一为 paused ⇒ 可 resume。执行体在 index.js `setToolHooks.resumeScope`。
 */
async function resumeUnified(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const scope = enumArg(args, 'scope', PAUSE_SCOPES, { required: true })
  const id = stringArg(args, 'id', { max: 80, fallback: '' })
  if ((scope === 'chain' || scope === 'ticket') && id === '') {
    fail('superagent/invalid-args', `\`id\` is required when scope=${scope}`)
  }
  if (scope === 'workspace' && id !== '') {
    fail('superagent/invalid-args', '`id` is not allowed when scope=workspace')
  }
  const note = stringArg(args, 'note', { max: LIMITS.note, fallback: '' })
  const originSessionId = sessionIdOf(exec)
  const hooked = await fireHook('resumeScope', { workspace, scope, id, note, originSessionId })
  if (hooked !== undefined) return hooked
  return {
    ok: false,
    code: 'superagent/resume-unavailable',
    message: '统一恢复执行体未接线（index.js setToolHooks.resumeScope）；请检查插件装配（旧 chain_start 仍可用）',
  }
}

/**
 * R1（T-20261205-629）：`chain_stop` 级联停 running/needs_you 环票后的收口。
 *
 * `chains.stopChain`（chain.js，纯内存模块）现会把 `chain.ticketIds` 内原状态
 * running/needs_you/queued/paused 的环票一并 transition 到 **paused**（R2：stop=可恢复暂停）；但 chain.js **不断 worker**
 * （硬约束：零 ctx 依赖 / 无文件 IO）。worker 会话由本工具在**事务提交后**对「原 running/needs_you」
 * 级联票复用**既有** `ticketStopped` hook 收口（`apply-wire-5.js:1029-1033`：
 * `workers.stop(ticket.id)` + `app.hideWorkerSession(sessionId)`），与 `superagent_ticket_stop`
 * 的收口路径同一口径（`tools/ticket.js#ticketStop` 也 fire 同一 hook）。
 * queued/paused 从未起过 worker ⇒ 不触发（既有级联行为逐字不变）。
 *
 * R3（T-20261205-633）：本路径与 `panel-organize.js` 的自动收口（chain-stop 行直调 `ctx.stopChain`）
 * 共用 `host/stop-cascade-hooks.js` 唯一入口（⛔ 两条路径各写一套）。
 */
async function chainStop(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  // R8（T-20261205-660）：`reason` 只是**审计来源标签**（落 `chain/stop` 事件 + `stopChain` 的既有 `pauseNote`）；
  // 链的暂停原因统一为 'user'（stop = pause 等价 ⇒ `superagent_resume` 可恢复）。
  const originSessionId = sessionIdOf(exec)
  const result = await withState(workspace, (state) => {
    const stop = apiOf(chains, ['stopChain', 'stop'])
    const raw = asChainResult(stop(state, id, reason || undefined), { action: true })
    // 事务内：从 `stopChain` 的只读明细 `cascaded` 中取「原 running/needs_you」的级联票，
    // 做 JSON 深拷贝快照带回（事务外 hook 用快照，⛔ 不持有/外泄 live 账本行）。
    // 判据只用 `cascaded[].from`（级联前逻辑状态）⇒ 只可能来自 `chain.ticketIds` 内本链票；
    // 唯一实现 = `stop-cascade-hooks.js#stoppedCascadeTicketsOf`（与面板自动收口同口径）。
    const stoppedTickets = stoppedCascadeTicketsOf(state, raw.cascaded)
    return { changed: raw.changed ?? null, chain: raw.chain ?? raw, stoppedTickets }
  })
  await appendEvent(workspace, { kind: 'chain/stop', chainId: id, reason, originSessionId })
  // 事务提交后：逐票触发既有 ticketStopped 收口（停 worker + hide 会话 + 环收口）。
  // R3：唯一入口 = `stop-cascade-hooks.js#fireTicketStoppedHooks`（⛔ 本文件不另写循环）。
  await fireTicketStoppedHooks({ workspace, stoppedTickets: result.stoppedTickets, originSessionId, agent: exec?.agent })
  // R2（T-20261205-654）：`chain_stop` = `chain_pause` **等价别名**（可恢复）⇒ ⛔ 不再触发
  // `chainStopped`（T1 清理/总管轮换/完成报告/里程碑压缩属于「链结束」，不属于暂停）。
  // 事件 kind `chain/stop` 保留（审计兼容，⛔ 不新增 kind）。
  const chainSnapshot = plain(result.chain)
  // 让「停=暂停」的后果可发现——成功返回体带固定 guidance（逐字；R2 按子串断言）。
  // ⛔ 不改 chain.js 纯函数返回、⛔ 不新增事件 kind/不改 schema/不改 state。
  return {
    ok: true,
    workspace,
    chainId: id,
    changed: result.changed,
    chain: chainSummary(chainSnapshot),
    guidance: '链已暂停（chain_stop = chain_pause 等价别名，可恢复）：被级联停的环票为 paused（worker 已收口）；继续用 superagent_chain_start / superagent_resume，重做请新开任务链。',
  }
}

/**
 * 早期版本 / F9-C R1：
 * `superagent_chain_abandon`（仅秘书/lead 面；Q12 审核门；action=abandon|restore）。
 *
 * abandon：⛔ done 不可废弃；running 环票须先 ticket_stop；未终态环票**必须有显式 `cascade:true`** 才级联
 * （级联默认不自动）；成功 ⇒ `chains.abandonChain`（同事务级联 queued/paused/needs_you 环票 → abandoned）
 * + 事件 `chain/abandoned`（by/at/reason/cascade/cascadedTicketIds + 审核结论）+ `abandonedFrom/At/By/Reason`。
 * restore：误废恢复（⛔ 不是 chain_start）⇒ 原 `abandonedFrom`（running→queued；缺失⇒queued）；
 * 事件 `chain/restored`；恢复到 queued/running ⇒ 复用 `chainStarted` hook 续跑（⛔ 不新造续跑路径）。
 */
async function chainAbandonTool(ctx, args, exec, face) {
  const forbidden = abandonFaceForbiddenOf(face)
  if (forbidden !== undefined) return forbidden
  const workspace = resolveWorkspace(ctx, exec)
  const action = enumArg(args, 'action', ABANDON_ACTIONS, { fallback: 'abandon' })
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  if (args?.cascade !== undefined && typeof args.cascade !== 'boolean') fail('superagent/invalid-args', '`cascade` must be a boolean')
  const cascade = args?.cascade === true
  const originSessionId = sessionIdOf(exec) ?? ''
  if (action === 'restore') {
    const restored = await withState(workspace, (state) => chains.restoreChain(state, id, {
      by: originSessionId,
      reason,
      at: new Date().toISOString(),
    }))
    if (restored.ok !== true) return { workspace, action, ...restored }
    const chain = plain(restored.chain)
    await appendEvent(workspace, {
      kind: 'chain/restored',
      chainId: id,
      from: 'abandoned',
      to: restored.to,
      reason,
      originSessionId,
      ...(Array.isArray(restored.abandonedTicketIds) && restored.abandonedTicketIds.length > 0
        ? { abandonedTicketIds: restored.abandonedTicketIds }
        : {}),
    })
    if (restored.to === 'queued' || restored.to === 'running') {
      await fireHook('chainStarted', { workspace, chain, chainId: id, originSessionId, agent: exec?.agent })
    }
    return {
      ok: true,
      workspace,
      action: 'restore',
      changed: true,
      chainId: id,
      chain: chainSummary(chain),
      from: 'abandoned',
      to: restored.to,
      ...(restored.preferred === null ? {} : { preferred: restored.preferred }),
      ...(Array.isArray(restored.abandonedTicketIds) && restored.abandonedTicketIds.length > 0
        ? { abandonedTicketIds: restored.abandonedTicketIds, hint: '这些环票仍 abandoned（级联不自动反向）；逐票用 superagent_ticket_abandon({action:\'restore\'}) 恢复' }
        : {}),
    }
  }
  if (reason === '') fail('superagent/invalid-args', '`reason` is required for abandon（废弃必须给具体理由，交 Q12 审核 AI 复核）')
  const stateBefore = await readState(workspace)
  const chainBefore = isScopeObject(stateBefore?.chains) && Object.hasOwn(stateBefore.chains, id) ? stateBefore.chains[id] : undefined
  if (!isScopeObject(chainBefore)) return { ok: false, code: 'superagent/chain-not-found', message: `chain ${id} 不存在`, ledgerUnchanged: true }
  const current = fromChainStatus(chainBefore)
  if (current === chains.CHAIN_STATUS.ABANDONED) {
    return {
      ok: true,
      workspace,
      action: 'abandon',
      changed: false,
      idempotent: true,
      chainId: id,
      chain: chainSummary(plain(chainBefore)),
      note: '幂等：链已 abandoned（changed:false；零写入/零事件）。',
    }
  }
  if (current === chains.CHAIN_STATUS.DONE) {
    return { ok: false, code: 'chain/done-not-abandonable', message: `chain ${id} 已 done（完成事实）⇒ ⛔ 不可废弃（done 只能归档隐藏）`, ledgerUnchanged: true }
  }
  const cursor = Number.isInteger(chainBefore.cursor) ? chainBefore.cursor : 0
  const targetTickets = (Array.isArray(chainBefore.ticketIds) ? chainBefore.ticketIds : [])
    .map((ticketId, index) => {
      const ticket = isScopeObject(stateBefore?.tickets) && Object.hasOwn(stateBefore.tickets, ticketId) ? stateBefore.tickets[ticketId] : undefined
      if (!isScopeObject(ticket)) return undefined
      return { id: ticketId, status: fromTicketStatus(ticket.status), current: index === cursor }
    })
    .filter((row) => row !== undefined)
  const runningTickets = targetTickets.filter((row) => row.status === 'running')
  if (runningTickets.length > 0) {
    return {
      ok: false,
      code: 'chain/has-running-tickets',
      message: `chain ${id} 有在飞环票 ${runningTickets.map((row) => row.id).join(',')}（running）⇒ ⛔ 先 superagent_ticket_stop 再废弃（本工具不在飞断 worker）`,
      ticketIds: runningTickets.map((row) => row.id),
      ledgerUnchanged: true,
    }
  }
  const activeTickets = targetTickets.filter((row) => ['queued', 'paused', 'needs_you'].includes(row.status))
  if (activeTickets.length > 0 && cascade !== true) {
    return {
      ok: false,
      code: 'chain/has-active-tickets',
      message: `chain ${id} 有未终态环票 ${activeTickets.map((row) => row.id).join(',')}（queued/paused/needs_you）⇒ 级联默认不自动：传 cascade:true 一并废弃（显式参数）`,
      ticketIds: activeTickets.map((row) => row.id),
      cascadeRequired: true,
      ledgerUnchanged: true,
    }
  }
  const auditGate = await abandonAuditGateOf(workspace, exec, {
    targetKind: 'chain',
    targetId: id,
    title: typeof chainBefore.title === 'string' ? chainBefore.title : '',
    currentStatus: current,
    reason,
    chainId: id,
    cascade,
    targetTickets,
    originSessionId,
    agent: exec?.agent,
  })
  if (auditGate.ok !== true) return { workspace, action, ...auditGate, ledgerUnchanged: true }
  const now = new Date().toISOString()
  const outcome = await withState(workspace, (state) => chains.abandonChain(state, id, {
    cascade,
    reason,
    by: originSessionId,
    at: now,
  }))
  if (outcome.ok !== true) return { workspace, action, ...outcome }
  const chain = plain(outcome.chain)
  await appendEvent(workspace, {
    kind: 'chain/abandoned',
    at: now,
    chainId: id,
    from: outcome.from,
    to: 'abandoned',
    reason,
    by: originSessionId === '' ? 'unknown' : originSessionId,
    cascade,
    ...(Array.isArray(outcome.cascadedTicketIds) && outcome.cascadedTicketIds.length > 0 ? { cascadedTicketIds: outcome.cascadedTicketIds } : {}),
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
    chainId: id,
    chain: chainSummary(chain),
    from: outcome.from,
    to: 'abandoned',
    ...(Array.isArray(outcome.cascadedTicketIds) && outcome.cascadedTicketIds.length > 0 ? { cascadedTicketIds: outcome.cascadedTicketIds } : {}),
    audit: auditGate.audit,
    note: '废弃＝需求取消/放弃（⛔ 失败/完成）；票/链/证据/事件全部保留；误废用同一工具 action:"restore"。',
  }
}

/**
 * 早期版本 / 0.6.46 环2 B2：`superagent_chain_append` 的
 * 总管面权限视图（只读）。
 *
 * 口径（任务卡 verbatim）：「权限实现：总管面调用须校验 `chain.managerSessionId` 或 per-ticket
 * `chain.managers[currentRing].sessionId`（当前调用会话）；秘书/lead 面放行；无权限 ⇒ 结构化拒绝
 * （code 明确）；⛔ 不放开给执行者面」。
 *  - `face !== 'manager'`（秘书/lead 面）⇒ 放行；
 *  - `face === 'manager'` ⇒ 当前会话必须是本链**当前总管**：
 *    `chain.managerSessionId` 或 per-ticket `chain.managers[cursor+1].sessionId`（未归档行）；
 * 已归档行不算（⛔ 旧环总管不得继续改链）。
 *
 * @param {object} chain 原始链行（state.chains[id]，含 managers）
 * @param {object} exec 工具执行上下文
 * @param {'secretary'|'manager'|undefined} face 注册面标记（wrap 第 4 参）
 * @returns {{allowed:boolean, role:string, code?:string, message?:string, allowedSessionIds?:string[]}}
 */
function chainAppendPermissionOf(chain, exec, face) {
  if (face !== 'manager') return { allowed: true, role: face === 'secretary' ? 'secretary' : 'unknown' }
  const caller = sessionIdOf(exec)
  const allowedSessionIds = []
  const chainManagerSessionId = typeof chain?.managerSessionId === 'string' ? chain.managerSessionId.trim() : ''
  if (chainManagerSessionId !== '') allowedSessionIds.push(chainManagerSessionId)
  const cursor = Number.isInteger(chain?.cursor) ? chain.cursor : 0
  const currentRingManager = ringManagerOf(chain, cursor + 1)
  if (currentRingManager !== undefined
    && typeof currentRingManager.sessionId === 'string' && currentRingManager.sessionId !== ''
    && (typeof currentRingManager.archivedAt !== 'string' || currentRingManager.archivedAt === '')) {
    allowedSessionIds.push(currentRingManager.sessionId)
  }
  const unique = [...new Set(allowedSessionIds)]
  if (caller !== null && unique.includes(caller)) return { allowed: true, role: 'manager', allowedSessionIds: unique }
  return {
    allowed: false,
    role: 'manager',
    code: 'superagent/chain-append-forbidden',
    message: `chain_append 总管面权限不足：仅本链当前总管（chain.managerSessionId 或 per-ticket managers[cursor+1].sessionId）可追加/编辑；当前会话=${caller ?? '（无）'}，本链当前总管=${unique.length === 0 ? '（未登记）' : unique.join(',')}`,
    allowedSessionIds: unique,
  }
}

/**
 * 早期版本 / 0.6.46 环2 B2：链追加/编辑环工具执行体。
 *
 * 职责边界：本层只做**参数校验 + 权限校验 + withState 事务 + 审计事件**；链结构变更走
 * `chain.js` 纯函数（`appendChainTasks` / `editChainTask`），⛔ 不改链既有 cursor/触发语义。
 * 终态链/空 tasks/超上限/越权全部在 `withState` 内抛结构化错误 ⇒ **零写入**（事务内抛错不落盘）。
 *
 * @param {object} ctx 插件 ctx
 * @param {object} args 工具参数
 * @param {object} exec 工具执行上下文
 * @param {'secretary'|'manager'|undefined} face 注册面标记（wrap 第 4 参）
 * @returns {Promise<object>} `{ok, chainId, action, added|index, total, cursor, ticketIds|changed, chain}`
 */
async function chainAppend(ctx, args, exec, face) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = stringArg(args, 'id', { required: true, max: 80 })
  const action = enumArg(args, 'action', ['append', 'edit', 'meta'], { fallback: 'append' })
  const originSessionId = sessionIdOf(exec)
  const roleOf = face === 'manager' ? 'manager' : 'secretary'
  const at = new Date().toISOString()
  const runInState = (mutate) => withState(workspace, (state) => {
    const chain = state.chains?.[id]
    if (chain === null || chain === undefined || typeof chain !== 'object') {
      fail('superagent/not-found', `chain ${id} not found`)
    }
    const permission = chainAppendPermissionOf(chain, exec, face)
    if (permission.allowed !== true) fail(permission.code ?? 'superagent/chain-append-forbidden', permission.message ?? 'chain_append not allowed')
    const result = mutate(state, chain)
    if (result !== null && typeof result === 'object' && result.ok === false) {
      fail(result.code ?? 'superagent/chain-append-failed', result.message ?? 'chain_append failed')
    }
    return result
  })

  if (action === 'edit') {
    const rawIndex = args?.index
    if (rawIndex === undefined || rawIndex === null) fail('superagent/invalid-args', '`index` is required when action=edit')
    const index = intArg(args, 'index', { min: 0, max: LIMITS.chainTasks, fallback: undefined })
    const title = stringArg(args, 'title', { max: LIMITS.title, fallback: '' })
    const task = stringArg(args, 'task', { max: LIMITS.task, fallback: '' })
    const delivery = stringArg(args, 'delivery', { max: LIMITS.delivery, fallback: '' })
    // 票类型订正（仅对未动工票同步生效；非法值结构化拒绝，⛔ 不静默当类A）。
    const editClassCheck = deliveryClassParamOf(args?.deliveryClass)
    if (editClassCheck.ok !== true) return editClassCheck
    const editDeliveryClass = editClassCheck.value
    // 早期环 T：edit 可同步替换未开始环的 contextRefs
    // （先存在性校验，缺失 ⇒ `context/missing` 且零写入；读取门禁不在 edit 上重复）。
    let editContextChecked
    if (args?.contextRefs !== undefined) {
      editContextChecked = await contextRefsInputOf(workspace, args.contextRefs, { field: 'contextRefs' })
      if (editContextChecked.ok !== true) return contextRefsRejectPayload(workspace, editContextChecked, { tool: 'chain_append', action: 'edit', chainId: id, index })
    }
    if (title === '' && task === '' && delivery === '' && editDeliveryClass === '' && editContextChecked === undefined) {
      fail('superagent/invalid-args', 'edit needs at least one of `title`/`task`/`delivery`/`deliveryClass`/`contextRefs`')
    }
    const patch = { title, task, delivery }
    if (editDeliveryClass !== '') patch.deliveryClass = editDeliveryClass
    if (editContextChecked !== undefined) {
      patch.contextRefs = editContextChecked.refs
      patch.contextRefsResolved = editContextChecked.entries
    }
    const written = await runInState((state) => chains.editChainTask(state, id, index, patch, { at }))
    await appendEvent(workspace, {
      kind: 'chain/edit',
      chainId: id,
      index,
      changed: written.changedFields,
      total: written.total,
      cursor: written.cursor,
      originSessionId,
      role: roleOf,
      // 未动工环票的票面同步结果（同事务；无票面同步时不写这两个字段 ⇒ 旧事件形状不变）。
      ...(isScopeObject(written.ticketSync)
        ? { ticketId: written.ticketSync.ticketId, ticketChanged: written.ticketSync.changedFields }
        : {}),
    })
    if (editContextChecked !== undefined && editContextChecked.refs.length > 0) {
      await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.VALIDATED, contextRefs.contextEventPayload({
        kind: contextRefs.CONTEXT_REF_EVENTS.VALIDATED,
        refs: editContextChecked.refs,
        entries: editContextChecked.entries,
        workspace,
        taskContextRoot: editContextChecked.taskContextRoot,
        chainId: id,
        source: 'chain_append(edit)',
        refIds: editContextChecked.refs,
      }))
    }
    return {
      ok: true,
      workspace,
      chainId: id,
      action: 'edit',
      index,
      changed: written.changedFields,
      total: written.total,
      cursor: written.cursor,
      ...(isScopeObject(written.ticketSync) ? { ticketSync: written.ticketSync } : {}),
      chain: chainSummary(plain(written.chain)),
    }
  }

  // 早期环 V：`action:"meta"` 改链标题（⛔ 不新建工具；工具面计数不变）。
  //  - 权限=秘书面/本链当前总管（与 append/edit 同一权限函数）；
  //  - 「N 环」一致性校验：标题含「N 环」且 N !== tasks.length ⇒ **warn + 审计 `chain/title-mismatch`**（不阻断改名）；
  //  - 幂等：同标题 ⇒ changed:false（零写入/零事件）；审计 `chain/meta-updated`。
  // 链  R2：meta 增加可选 `contextRefs`
  // ——**链级重钉**：存在性校验（context/missing）+ contextRead 门禁（同 chain_create 口径）+ 只读现盘重解析，
  // 原子刷新 `chain.contextRefs`/`chain.contextRefsResolved`（⛔ 不改环级 refs/建链门禁/state 结构；审计复用
  // `chain/meta-updated` + `context/validated`，⛔ 不新增事件 kind）。`title` 改为可选（仅重钉 refs 时可不传）。
  if (action === 'meta') {
    const metaTitle = stringArg(args, 'title', { max: LIMITS.title, fallback: '' })
    const wantsRefs = args?.contextRefs !== undefined
    if (metaTitle === '' && !wantsRefs) fail('superagent/invalid-args', 'meta needs at least one of `title`/`contextRefs`')
    const stateBefore = await readState(workspace)
    const chainBefore = isScopeObject(stateBefore?.chains) ? stateBefore.chains[id] : undefined
    if (!isScopeObject(chainBefore)) return { ok: false, code: 'superagent/not-found', message: `chain ${id} not found` }
    const permission = chainAppendPermissionOf(chainBefore, exec, face)
    if (permission.allowed !== true) {
      return { ok: false, code: permission.code ?? 'superagent/chain-append-forbidden', message: permission.message ?? 'chain_append not allowed' }
    }
    const totalBefore = Array.isArray(chainBefore.tasks) && chainBefore.tasks.length > 0
      ? chainBefore.tasks.length
      : (Array.isArray(chainBefore.ticketIds) ? chainBefore.ticketIds.length : 0)
    // --- 全部校验（存在性/读取门禁）先于 withState ⇒ 拒绝路径零状态写 ---
    let metaRefs
    let metaEntries
    let metaTaskContextRoot = ''
    if (wantsRefs) {
      const checked = await contextRefsInputOf(workspace, args.contextRefs, { field: 'contextRefs' })
      if (checked.ok !== true) return contextRefsRejectPayload(workspace, checked, { tool: 'chain_append', action: 'meta', chainId: id })
      metaRefs = checked.refs
      metaEntries = checked.entries
      metaTaskContextRoot = checked.taskContextRoot
      if (metaRefs.length > 0) {
        // 与 chain_create 同口径：required = 新链级 refs ∪ 既有全部环级 refs（环级 refs 语义不变）。
        const ringRefs = (Array.isArray(chainBefore.tasks) ? chainBefore.tasks : [])
          .flatMap((task) => (Array.isArray(task?.contextRefs) ? task.contextRefs : []))
        const requiredRefs = contextRefs.mergeContextRefs(metaRefs, ringRefs)
        const coverage = contextRefs.validateContextReadCoverage({
          requiredRefs,
          contextRead: args?.contextRead,
          workspace,
          taskContextRoot: metaTaskContextRoot,
        })
        if (coverage.ok !== true) {
          await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN, contextRefs.contextEventPayload({
            kind: contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN,
            refs: requiredRefs,
            entries: metaEntries,
            missing: coverage.missing,
            workspace,
            taskContextRoot: metaTaskContextRoot,
            reason: coverage.message,
            chainId: id,
            source: 'chain_append(meta)',
          }))
          return contextReadGatePayloadOf({ refs: requiredRefs }, coverage, { tool: 'chain_append', action: 'meta', chainId: id, workspace })
        }
      }
    }
    const currentTitle = typeof chainBefore.title === 'string' ? chainBefore.title : ''
    const titleChanged = metaTitle !== '' && metaTitle !== currentTitle
    const refsChanged = wantsRefs && !chains.chainContextRefsEqual(chainBefore, metaRefs, metaEntries)
    const previousRefCount = Array.isArray(chainBefore.contextRefs) ? chainBefore.contextRefs.length : 0
    const ringMatch = metaTitle === '' ? null : /(?:^|[^0-9])(\d+)\s*环/.exec(metaTitle)
    const declaredRings = ringMatch === null ? null : Number(ringMatch[1])
    const mismatch = declaredRings !== null && declaredRings !== totalBefore
    if (!titleChanged && !refsChanged) {
      return {
        ok: true,
        changed: false,
        idempotent: true,
        workspace,
        chainId: id,
        action: 'meta',
        title: currentTitle,
        total: totalBefore,
        cursor: Number.isInteger(chainBefore.cursor) ? chainBefore.cursor : 0,
        titleTotalMismatch: mismatch,
        ...(mismatch ? { declaredRings, actualRings: totalBefore } : {}),
        ...(wantsRefs ? { contextRefCount: previousRefCount, previousContextRefCount: previousRefCount, changedFields: [] } : {}),
        chain: chainSummary(plain(chainBefore)),
        note: '幂等：标题/链级 contextRefs 均未变化（changed:false；零写入/零事件）。',
      }
    }
    const written = await runInState((state) => {
      const out = {}
      if (titleChanged) {
        const titled = chains.updateChainTitle(state, id, metaTitle, { at, maxTitle: LIMITS.title })
        if (titled?.ok === false) return titled
        out.title = titled
      }
      if (wantsRefs) {
        const refsOut = chains.updateChainContextRefs(state, id, { refs: metaRefs, entries: metaEntries }, { at })
        if (refsOut?.ok === false) return refsOut
        out.refs = refsOut
      }
      return {
        ok: true,
        chain: out.refs?.chain ?? out.title?.chain,
        title: out.title?.title ?? currentTitle,
        previousTitle: out.title?.previousTitle ?? currentTitle,
        total: out.refs?.total ?? out.title?.total ?? totalBefore,
        cursor: out.refs?.cursor ?? out.title?.cursor ?? (Number.isInteger(chainBefore.cursor) ? chainBefore.cursor : 0),
        changedFields: [
          ...(out.title?.changed === true ? ['title'] : []),
          ...(out.refs?.changed === true ? ['contextRefs'] : []),
        ],
        contextRefCount: out.refs?.refCount ?? previousRefCount,
        previousContextRefCount: out.refs?.previousRefCount ?? previousRefCount,
      }
    })
    await appendEvent(workspace, {
      kind: 'chain/meta-updated',
      chainId: id,
      title: written.title,
      previousTitle: written.previousTitle,
      total: written.total,
      cursor: written.cursor,
      changedFields: written.changedFields,
      ...(wantsRefs ? { contextRefCount: written.contextRefCount, previousContextRefCount: written.previousContextRefCount } : {}),
      originSessionId,
      role: roleOf,
    })
    if (mismatch) {
      await appendEvent(workspace, {
        kind: 'chain/title-mismatch',
        chainId: id,
        title: written.title,
        declaredRings,
        actualRings: totalBefore,
        originSessionId,
        action: 'warn',
        note: '标题「N 环」与实际环数不一致（warn + 审计；不阻断改名；请秘书复核）',
      })
    }
    if (wantsRefs && metaRefs.length > 0) {
      await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.VALIDATED, contextRefs.contextEventPayload({
        kind: contextRefs.CONTEXT_REF_EVENTS.VALIDATED,
        refs: metaRefs,
        entries: metaEntries,
        workspace,
        taskContextRoot: metaTaskContextRoot,
        chainId: id,
        source: 'chain_append(meta)',
        refIds: metaRefs,
      }))
    }
    return {
      ok: true,
      changed: true,
      workspace,
      chainId: id,
      action: 'meta',
      title: written.title,
      previousTitle: written.previousTitle,
      total: written.total,
      cursor: written.cursor,
      changedFields: written.changedFields,
      ...(wantsRefs ? { contextRefCount: written.contextRefCount, previousContextRefCount: written.previousContextRefCount } : {}),
      titleTotalMismatch: mismatch,
      ...(mismatch
        ? { declaredRings, actualRings: totalBefore, warning: `⚠ 标题声明 ${declaredRings} 环 / 实际 ${totalBefore} 环不一致（已 warn + 审计 chain/title-mismatch；不阻断改名）` }
        : {}),
      chain: chainSummary(plain(written.chain)),
      audit: 'chain/meta-updated',
    }
  }

  // action=append（缺省）
  const rawTasks = Array.isArray(args?.tasks) ? args.tasks : undefined
  if (rawTasks === undefined || rawTasks.length === 0) fail('superagent/invalid-args', '`tasks` must be a non-empty array')
  if (rawTasks.length > LIMITS.chainTasks) fail('superagent/invalid-args', `\`tasks\` has too many entries (max ${LIMITS.chainTasks})`)
  const tasks = rawTasks.map((item, index) => {
    if (item === null || typeof item !== 'object') fail('superagent/invalid-args', `\`tasks[${index}]\` must be an object`)
    return {
      title: stringArg(item, 'title', { required: true, max: LIMITS.title }),
      task: stringArg(item, 'task', { required: true, max: LIMITS.task }),
      delivery: stringArg(item, 'delivery', { max: LIMITS.delivery, fallback: '' }) || null,
      ...(item.contextRefs !== undefined ? { contextRefs: item.contextRefs } : {}),
    }
  })
  // 早期环 T [Q18]：逐环 contextRefs 存在性校验（缺失 ⇒ `context/missing`，零写入不追加）。
  let appendedRefCount = 0
  let appendTaskContextRoot = ''
  const appendedEntries = []
  for (let index = 0; index < tasks.length; index++) {
    if (tasks[index].contextRefs === undefined) continue
    const checked = await contextRefsInputOf(workspace, tasks[index].contextRefs, { field: `tasks[${index}].contextRefs` })
    if (checked.ok !== true) return contextRefsRejectPayload(workspace, checked, { tool: 'chain_append', action: 'append', chainId: id, ringIndex: index })
    if (checked.refs.length > 0) tasks[index].contextRefs = checked.refs
    else delete tasks[index].contextRefs
    if (checked.entries.length > 0) tasks[index].contextRefsResolved = checked.entries
    appendTaskContextRoot = checked.taskContextRoot
    appendedRefCount += checked.refs.length
    appendedEntries.push(...checked.entries)
  }
  // -------------------------------------------------------------------------
  // 早期环 T attempt3 [N5 修复｜审阅 r16-T-review.md §A3-N5]：append（创建新环）与 chain_create **同口径**：
  //  ① contextRefs 存在性校验已在上面逐环完成（缺失 ⇒ context/missing 零写入）；
  //  ② 声明了环级 refs ⇒ 必须带 contextRead 覆盖**全部** refs + ≥1 条关键用户原文/结论，否则
  //     `context/not-read-before-chain`（零写入，不追加环）；
  //  ③ 无活动 scope ⇒ `scope-confirm-required`（零写入、不追加）；显式 confirmSkipScope 才放行，
  // 并在写入成功后落 `scope/skip-confirmed`（链号 + 链首票号 + 调用方 session + 理由）。
  // 边界：action=edit 只改未开始环、不创建环 ⇒ 不过②确认门/读取门禁（存在性校验已在上方 edit 分支）。
  // -------------------------------------------------------------------------
  const appendRequiredRefs = contextRefs.mergeContextRefs(...tasks.map((row) => row.contextRefs))
  const appendContextReadChecked = contextRefs.normalizeContextRead(args?.contextRead)
  if (appendContextReadChecked.ok !== true) {
    return { ok: false, code: appendContextReadChecked.code, message: appendContextReadChecked.message, workspace, ledgerUnchanged: true }
  }
  if (appendRequiredRefs.length > 0) {
    const coverage = contextRefs.validateContextReadCoverage({
      requiredRefs: appendRequiredRefs,
      contextRead: args?.contextRead,
      workspace,
      taskContextRoot: appendTaskContextRoot,
    })
    if (coverage.ok !== true) {
      await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN, contextRefs.contextEventPayload({
        kind: contextRefs.CONTEXT_REF_EVENTS.NOT_READ_BEFORE_CHAIN,
        refs: appendRequiredRefs,
        entries: appendedEntries,
        missing: coverage.missing,
        workspace,
        taskContextRoot: appendTaskContextRoot,
        reason: coverage.message,
        source: 'chain_append(append)',
        chainId: id,
      }))
      return contextReadGatePayloadOf({ refs: appendRequiredRefs }, coverage, { tool: 'chain_append', action: 'append', chainId: id, workspace })
    }
  }
  // 早期版本 [C′]：append 与 chain_create 同口径——bypass 已废弃（`confirmSkipScope` 一律忽略）；
  // 无活跃 scope ⇒ `scope/required` 零写入。⚠️ append **不自动建 scope**（C′ 只作用于新建链；
  // 无授权文档识别 ⇒ doc 恒 false），需先 scope_create/scope_update bindChain 或新建带授权文档的链。
  const appendScopeDecision = chainScopeDecisionOf(await scopeConfirmGateOf(workspace, args), { ok: false, ref: '', absolutePath: '', count: 0 })
  if (appendScopeDecision.mode === 'invalid') {
    return { ok: false, code: 'superagent/invalid-args', message: '`confirmSkipScope` must be a boolean（⚠️ 该参数已废弃：传 true 不再放行；进 scope 是建链前提）', workspace, ledgerUnchanged: true }
  }
  const appendBypassIgnored = appendScopeDecision.mode !== 'legacy' && args?.confirmSkipScope === true
  if (appendScopeDecision.mode === 'required') {
    return scopeRequiredPayload(workspace, {
      tool: 'chain_append',
      action: 'append',
      chainId: id,
      contextRefCount: appendRequiredRefs.length,
      authorizationDocCount: 0,
      bypassIgnored: appendBypassIgnored,
      readGate: appendRequiredRefs.length > 0 ? 'passed' : 'not-required',
      note: 'append 不自动建 scope（C′ 只作用于新建链）：请先 superagent_scope_create 或 scope_update bindChain 纳管本链后再追加。',
    })
  }
  const written = await runInState((state) => chains.appendChainTasks(state, id, tasks, { maxTasks: LIMITS.chainTasks, at }))
  await appendEvent(workspace, {
    kind: 'chain/append',
    chainId: id,
    added: written.added,
    total: written.total,
    cursor: written.cursor,
    originSessionId,
    role: roleOf,
    ...(appendedRefCount > 0 ? { contextRefCount: appendedRefCount } : {}),
    // 早期版本 [C′]：bypass 被忽略的审计（复用既有 kind 附加字段；⛔ 不落 `scope/skip-confirmed`）。
    ...(appendBypassIgnored ? { confirmSkipScopeIgnored: true, ...(typeof args?.skipScopeReason === 'string' && args.skipScopeReason.trim() !== '' ? { skipScopeReason: args.skipScopeReason.trim().slice(0, 300) } : {}) } : {}),
  })
  if (appendedRefCount > 0) {
    await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.VALIDATED, contextRefs.contextEventPayload({
      kind: contextRefs.CONTEXT_REF_EVENTS.VALIDATED,
      refs: tasks.flatMap((row) => (Array.isArray(row.contextRefs) ? row.contextRefs : [])),
      entries: appendedEntries,
      workspace,
      chainId: id,
      source: 'chain_append(append)',
    }))
  }
  // 早期环 T attempt3 [N5/Q12]：显式确认跳过 scope 的审计（早期版本 [C′]：bypass 已废弃 ⇒ 分支删除）。
  return {
    ok: true,
    workspace,
    chainId: id,
    action: 'append',
    added: written.added,
    total: written.total,
    cursor: written.cursor,
    ticketIds: written.ticketIds,
    chain: chainSummary(plain(written.chain)),
    ...(appendBypassIgnored ? { confirmSkipScopeIgnored: true } : {}),
  }
}


export { chainCreate, chainCreateFromPlan, chainStart, chainPause, pauseUnified, resumeUnified, chainStop, chainAbandonTool, chainAppend }
