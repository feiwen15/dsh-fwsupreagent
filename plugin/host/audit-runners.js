// O2-R2 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 7331–7801，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { AUDIT_CONTEXT_INHERITANCE, AUDIT_FORK_PROVIDER, PAUSE_AUDIT_RAW_LIMIT, PAUSE_AUDIT_STATS_PROBE_TIMEOUT_MS, normalizePauseAuditOutput, resolvePauseAuditVerdictOf, startAuditActivation } from './audit-pure.js'
import { isObject } from './index-helpers.js'
import * as pauseAudit from './pause-audit.js'
import { sha256Of as layerBlockHash } from './prompt-layers.js'
import * as scopeAudit from './scope-audit.js'
import * as statusNorm from './status-normalize.js'
import * as workers from './workers.js'

/**
 * 早期环 T：**收口审核 AI 会话执行体工厂**（可导出/可真实装配测试）。
 *
 * 输入=lead 上下文 + scope 快照（源文档/items/证据/派生状态）+ 待收口理由（buildScopeAuditPrompt）；
 * 输出=结构化结论 + 逐条理由（parseScopeAuditVerdict；无 reasons ⇒ `audit-reasons-missing` 不放行）；
 * 超时/不可用 ⇒ 结构化 `{ok:false, code}`（调用方按「上报用户 + 不执行」结算，⛔ 不默认通过）。
 *
 * @param {{get?:(key:string)=>any, trace?:(line:string)=>void, cleanupTimeoutMs?:number}} env
 * @returns {(input:object) => Promise<object>} runScopeAuditSession
 */
export function createScopeAuditSessionRunner(env = {}) {
  const e = isObject(env) ? env : {}
  const get = typeof e.get === 'function' ? e.get : () => undefined
  const traceFn = typeof e.trace === 'function' ? e.trace : () => {}
  const cleanupTimeoutMs = Number.isFinite(e.cleanupTimeoutMs) && e.cleanupTimeoutMs > 0
    ? e.cleanupTimeoutMs
    : pauseAudit.PAUSE_AUDIT_CLEANUP_TIMEOUT_MS

  /** 有界清理（dispose + archive；单步超时，⛔ 不阻塞主流程）。 */
  async function boundedCleanupStep(label, fn) {
    if (typeof fn !== 'function') return { label, status: 'skipped' }
    let timer
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __timeout: true }), cleanupTimeoutMs)
      if (isObject(timer) && typeof timer.unref === 'function') timer.unref()
    })
    try {
      const settled = await Promise.race([
        Promise.resolve().then(fn).then(() => ({ __done: true }), (error) => ({ __failed: true, error })),
        timeout,
      ])
      clearTimeout(timer)
      if (isObject(settled) && settled.__timeout === true) return { label, status: 'timeout' }
      if (isObject(settled) && settled.__failed === true) return { label, status: 'failed', message: (settled.error instanceof Error ? settled.error.message : String(settled.error)).slice(0, 300) }
      return { label, status: 'done' }
    } catch (error) {
      try { clearTimeout(timer) } catch { /* fail-soft */ }
      return { label, status: 'failed', message: (error instanceof Error ? error.message : String(error)).slice(0, 300) }
    }
  }

  async function runScopeAuditSession(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
    if (workspace === '') return { ok: false, code: 'no-workspace', reason: '缺少工作区' }
    let service
    try {
      const candidates = [
        typeof get === 'function' ? get('subagents') : undefined,
        typeof get === 'function' ? get('subagent') : undefined,
      ]
      service = candidates.find((candidate) => isObject(candidate) && typeof candidate.startActivation === 'function')
    } catch { service = undefined }
    if (!isObject(service)) return { ok: false, code: 'subagent-unavailable', reason: "审核会话无法创建（get('subagents').startActivation 不可用）" }
    const parent = isObject(i.parentAgent) ? i.parentAgent : undefined
    if (parent === undefined) return { ok: false, code: 'parent-agent-missing', reason: '无发起会话 Agent（无法创建独立审核子会话；⛔ 不冒充秘书/总管会话）' }
    // 早期环 F2：**单一归一入口**。
    // 旧实现 `buildScopeAuditPrompt(auditInput)` 会在 prompt 内对已归一快照**再归一一次** ⇒ 顶层
    // title/items/derived/dropItem 被当成不存在 ⇒ 审核 AI 收到空快照（真机 archive/add 审核 reject）。
    // 现在：`buildScopeAuditInput` 只调一次，prompt 走 last-mile `buildScopeAuditPromptOf`（不再归一）。
    const auditInput = scopeAudit.buildScopeAuditInput({ ...i, workspace, leadContext: i.leadContext })
    const prompt = scopeAudit.buildScopeAuditPromptOf(auditInput)
    const auditIdText = statusNorm.textOf(auditInput.auditId)
    const rawChildId = `${scopeAudit.SCOPE_AUDIT_SESSION_PREFIX}${auditIdText}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 64)
    const childId = rawChildId.replace(/^-+|-+$/g, '') || `${scopeAudit.SCOPE_AUDIT_SESSION_PREFIX}${Date.now()}`
    // 早期环 F1：
    // DSH `ctx.subagents.startActivation(spec)` ⇒ `trackStartup(root, spec.signal, …)` 首行即
    // `signal.throwIfAborted()`（ASAR `trackStartup` 实现实读；fork/spawn 两条路径同）⇒ **spec 缺 `signal`
    // 会直接 TypeError `Cannot read properties of undefined (reading 'throwIfAborted')`**（真机
    // `scope/audit-unavailable` / code=`audit-session-start-failed` 已取证，见 F1 报告 §真机取证）。
    // 参照暂停审核（本文件 `createPauseAuditSessionRunner`：controller 先建、spec 传 `signal: controller.signal`）：
    // 在 start 调用**之前**创建同一 controller；超时分支与 catch 分支的 `controller.abort()` 复用同一实例
    // （⛔ 不改暂停审核路径；⛔ 不给审核会话另造取消通道）。
    const controller = new AbortController()
    const started = await startAuditActivation(service, {
      childId,
      label: `收口审核 ${auditIdText}`.slice(0, 80),
      prompt: [{ type: 'text', text: prompt }],
      parent,
      cwd: workspace,
      signal: controller.signal,
      delivery: 'parent',
    })
    if (started.ok !== true) {
      traceFn(`scope audit session start failed: ${started.reason ?? started.code}`, workspace)
      return { ok: false, code: started.code ?? 'audit-session-start-failed', reason: started.reason, attempts: started.attempts }
    }
    const activation = started.activation
    const provider = started.provider
    const contextInheritance = provider === AUDIT_FORK_PROVIDER ? AUDIT_CONTEXT_INHERITANCE.FORK : AUDIT_CONTEXT_INHERITANCE.SPAWN_DIGEST
    const sessionId = typeof activation?.childId === 'string' && activation.childId !== '' ? activation.childId : childId
    const settlement = activation?.result
    const resultPromise = settlement !== null && typeof settlement?.then === 'function'
      ? settlement
      : (isObject(settlement) && typeof settlement.promise?.then === 'function' ? settlement.promise : undefined)
    if (resultPromise === undefined) {
      return { ok: false, code: 'audit-session-no-result', reason: '审核会话未返回结果句柄（宿主 seam 形状不符）', sessionId, provider, contextInheritance }
    }
    const timeoutMs = Number.isFinite(i.timeoutMs) && i.timeoutMs > 0 ? i.timeoutMs : scopeAudit.SCOPE_AUDIT_TIMEOUT_MS
    const cleanup = async () => {
      const dispose = await boundedCleanupStep('dispose', typeof activation?.dispose === 'function' ? () => activation.dispose() : undefined)
      const archive = await boundedCleanupStep('archive', () => {
        const registry = typeof get === 'function' ? get('workspaceRegistry') : undefined
        if (isObject(registry) && typeof registry.archiveSession === 'function') return registry.archiveSession(sessionId, { reason: 'scope-audit-done' })
        return undefined
      })
      return { attempted: true, dispose: dispose.status, archive: archive.status, timedOut: dispose.status === 'timeout' || archive.status === 'timeout' }
    }
    let timer
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __scopeAuditTimeout: true }), timeoutMs)
      if (isObject(timer) && typeof timer.unref === 'function') timer.unref()
    })
    try {
      const settled = await Promise.race([resultPromise, timeoutPromise])
      clearTimeout(timer)
      if (isObject(settled) && settled.__scopeAuditTimeout === true) {
        try { controller.abort() } catch { /* fail-soft */ }
        return { ok: false, code: 'timeout', reason: `审核 AI 在 ${Math.round(timeoutMs / 1000)}s 内未裁决`, sessionId, provider, contextInheritance, timeoutMs, cleanup: await cleanup() }
      }
      const output = normalizePauseAuditOutput(settled)
      const cleanupResult = await cleanup()
      if (output === '') return { ok: false, code: 'collection-empty', reason: '审核 AI 回执为空（无最终文本块）', sessionId, provider, contextInheritance, cleanup: cleanupResult }
      const parsed = scopeAudit.parseScopeAuditVerdict(output)
      if (parsed.ok !== true) {
        return { ok: false, code: parsed.code, reason: parsed.reason, raw: statusNorm.textOf(parsed.raw).slice(0, PAUSE_AUDIT_RAW_LIMIT), partial: parsed.partial, sessionId, provider, contextInheritance, cleanup: cleanupResult }
      }
      return {
        ok: true,
        decision: parsed.verdict.decision,
        reason: parsed.verdict.reason,
        reasons: parsed.verdict.reasons,
        evidence: parsed.verdict.evidence,
        // C4 / 2026-12-01（scope 三件套）：裁决卡扩展字段（claims/未实现/偏差/风险/lead 建议）。
        // 旧回执未给这些键 ⇒ 空清单（decision/reasons 语义与旧路径逐字一致）。
        claims: Array.isArray(parsed.verdict.claims) ? parsed.verdict.claims : [],
        unimplemented: Array.isArray(parsed.verdict.unimplemented) ? parsed.verdict.unimplemented : [],
        deviations: Array.isArray(parsed.verdict.deviations) ? parsed.verdict.deviations : [],
        risks: Array.isArray(parsed.verdict.risks) ? parsed.verdict.risks : [],
        leadActions: Array.isArray(parsed.verdict.leadActions) ? parsed.verdict.leadActions : [],
        raw: parsed.verdict.raw.slice(0, PAUSE_AUDIT_RAW_LIMIT),
        sessionId,
        provider,
        contextInheritance,
        cleanup: cleanupResult,
      }
    } catch (error) {
      clearTimeout(timer)
      try { controller.abort() } catch { /* fail-soft */ }
      return { ok: false, code: 'audit-session-failed', reason: `审核会话执行失败：${error instanceof Error ? error.message : String(error)}`, sessionId, provider, contextInheritance, cleanup: await cleanup() }
    }
  }

  return runScopeAuditSession
}

/**
 * 早期环4 attempt2：**独立暂停审核 AI 会话执行体工厂**（可导出/可真实装配测试）。
 *
 * 口径不变（环4 plan §0 默认口径 / §2-3）：
 *  - **按需创建独立子会话**（生产 ctx.get('subagents').startActivation；与 worker 同一宿主 seam）；
 *    childId=`pause-audit-<auditId>` ⇒ 与 lead/总管/执行者均不同 sessionId（上下文隔离）；
 *  - 输入=暂停理由 + 链/票/scope/最近活动快照 + 时间（buildPauseAuditPrompt）；
 *  - 输出=结构化裁决（approve/reject + 理由 + 证据）；审核会话**审完归档**（dispose + archive best-effort）；
 *  - 不可用/超时/回执不可解析/parent 缺失 ⇒ 结构化 `{ok:false, code, reason}`（调用方按「不暂停+告警」结算）。
 *
 * 生产装配：apply() 内 `createPauseAuditSessionRunner({ get: (key) => ctx.get(key), trace })`；
 * 单测真实装配：传入 fake `get`（`subagents.startActivation` / `workspaceRegistry.archiveSession` /
 * `sessionQuery.observeSession`=统计探测）。
 *
 * 早期版本 R4 E4A-4：返回值额外带 `stats`（steps/llmMs/toolMs/ttftMs/messageTokens；不可得 ⇒ null+原因），
 * 由调用方落 `pause/audit-*` 审计事件（插件自证；⛔ 不伪造）。
 *
 * @param {{get?:(key:string)=>any, trace?:(line:string)=>void, cleanupTimeoutMs?:number,
 *   statsProbeTimeoutMs?:number}} env
 * @returns {(input:{workspace?:string, audit?:object, snapshot?:object, requester?:string, parentAgent?:object, timeoutMs?:number}) => Promise<object>} runPauseAuditSession
 */
export function createPauseAuditSessionRunner(env = {}) {
  const e = isObject(env) ? env : {}
  const get = typeof e.get === 'function' ? e.get : () => undefined
  const traceFn = typeof e.trace === 'function' ? e.trace : () => {}
  // 早期版本 R4 G7：清理单步有界超时（测试可传小值；生产默认 5s/步）。
  const cleanupTimeoutMs = Number.isFinite(e.cleanupTimeoutMs) && e.cleanupTimeoutMs > 0
    ? e.cleanupTimeoutMs
    : pauseAudit.PAUSE_AUDIT_CLEANUP_TIMEOUT_MS

  // 早期版本 R4 E4A-4：**审核会话统计探测**（best-effort；插件自证，⛔ 不靠人翻宿主 session 记录）。
  // 只读探针结论（ASAR 0.2.x：dsh-subagent/types/activation.js#captureLocalResult + dsh-session-stats /
  // dsh-token-meter projection 定义已核实）：
  //  - `activation.result` = `{output, stopReason, structured?}` —— **不含** steps/llmMs/toolMs/ttftMs/messageTokens；
  //  - 宿主只读服务 `sessionQuery.observeSession(id,{projectionMode:'all'})` 的 `projections.values` 含
  //    `sessionStats`（steps/llmMs/toolMs/ttftMs/decodeMs…）与 `contextBreakdown`（messageTokens）⇒ 首选来源；
  //  - 观测不到 ⇒ 5 字段 null + reason/note（⛔ 不伪造；⛔ 不读 projcache 文件回填冒充自证 —— P3 口径）。
  //  - `activation.result` 若自带统计形状（容器/fake 宿主扩展）⇒ 作为探测失败后的 best-effort 回退（如实标 source）。
  const statsProbeTimeoutMs = Number.isFinite(e.statsProbeTimeoutMs) && e.statsProbeTimeoutMs > 0
    ? e.statsProbeTimeoutMs
    : PAUSE_AUDIT_STATS_PROBE_TIMEOUT_MS
  const STATS_PROBE_FALLBACK_REASONS = new Set(['host-session-query-unavailable', 'probe-failed', 'probe-timeout', 'no-projections', 'no-stats-fields'])

  /** 释放 observeSession observation（Symbol.dispose/dispose/release；永不抛）。 */
  function disposeAuditObservation(observation) {
    try {
      if (observation === null || typeof observation !== 'object') return
      if (typeof observation.dispose === 'function') { observation.dispose(); return }
      if (typeof observation.release === 'function') { observation.release(); return }
      if (typeof observation[Symbol.dispose] === 'function') observation[Symbol.dispose]()
    } catch { /* best-effort */ }
  }

  /** 有界等待：超时 ⇒ reject `{__statsProbeTimeout:true}`（timer unref，不挂住进程）；永不抛同步异常。 */
  function statsProbeBounded(promise) {
    return new Promise((resolve, reject) => {
      let timer
      const timeout = new Promise((_resolve, rejectTimeout) => {
        timer = setTimeout(() => rejectTimeout(Object.assign(new Error('stats probe timeout'), { __statsProbeTimeout: true })), statsProbeTimeoutMs)
        if (isObject(timer) && typeof timer.unref === 'function') timer.unref()
      })
      Promise.resolve(promise).then(
        (value) => { clearTimeout(timer); resolve(value) },
        (error) => { clearTimeout(timer); reject(error) },
      )
      void timeout.catch((error) => { clearTimeout(timer); reject(error) })
    })
  }

  /**
   * 探测审核会话统计（宿主只读服务；永不抛；不可得 ⇒ 5 字段 null + reason/note）。
   * @param {string} sessionId
   * @returns {Promise<object>} pause-audit.js#normalizePauseAuditSessionStats 形状
   */
  async function probeAuditSessionStats(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '') return pauseAudit.emptyPauseAuditSessionStats('no-audit-session', '审核会话未创建（无 sessionId 可观测）')
    let query
    try { query = typeof get === 'function' ? get('sessionQuery') : undefined } catch { query = undefined }
    if (!isObject(query) || typeof query.observeSession !== 'function') {
      return pauseAudit.emptyPauseAuditSessionStats('host-session-query-unavailable', '宿主 sessionQuery.observeSession 不可用（插件侧无法自证统计）')
    }
    let observation
    try {
      observation = await statsProbeBounded(query.observeSession(id, { projectionMode: 'all' }))
      const values = isObject(observation?.projections) && isObject(observation.projections.values)
        ? observation.projections.values
        : (isObject(observation?.values) ? observation.values : undefined)
      if (!isObject(values)) {
        return pauseAudit.emptyPauseAuditSessionStats('no-projections', '宿主 sessionQuery 未返回 projections.values（形状不符）', pauseAudit.PAUSE_AUDIT_STATS_SOURCES.HOST_QUERY)
      }
      const stats = pauseAudit.normalizePauseAuditSessionStats(values, { source: pauseAudit.PAUSE_AUDIT_STATS_SOURCES.HOST_QUERY })
      if (stats.reason === 'no-stats-fields') {
        return pauseAudit.emptyPauseAuditSessionStats('no-stats-fields', '宿主 projections.values 无 sessionStats/contextBreakdown 字段（该会话可能未持久化统计）', pauseAudit.PAUSE_AUDIT_STATS_SOURCES.HOST_QUERY)
      }
      return stats
    } catch (error) {
      const timedOut = isObject(error) && error.__statsProbeTimeout === true
      return pauseAudit.emptyPauseAuditSessionStats(
        timedOut ? 'probe-timeout' : 'probe-failed',
        `统计探测${timedOut ? `超时 ${statsProbeTimeoutMs}ms` : `失败：${error instanceof Error ? error.message : String(error)}`}`,
        pauseAudit.PAUSE_AUDIT_STATS_SOURCES.HOST_QUERY,
      )
    } finally {
      disposeAuditObservation(observation)
    }
  }

  /**
   * 早期环4：**独立暂停审核 AI 会话**执行体
   * （host 装配注入 `createPauseResumeHooks({runPauseAudit})`）。
   *
   * 口径（环4 plan §0 默认口径 / §2-3）：
   *  - **按需创建独立子会话**（`get('subagents').startActivation`，与 worker 同一宿主 seam，插件代码创建=合规；
   * 总管不 spawn）；childId=`pause-audit-<auditId>` ⇒ 与 lead/总管/执行者均不同 sessionId（上下文隔离）；
   *  - 输入=暂停理由 + 链/票/scope/最近活动快照 + 时间（`buildPauseAuditPrompt`）；
   *  - 输出=结构化裁决（approve/reject + 理由 + 证据）；审核会话**审完归档**（dispose + 既有 archive 机制 best-effort，
   *    ⛔ 不删除）；
   *  - 不可用/超时/回执不可解析 ⇒ 结构化 `{ok:false, code}`（调用方按「不暂停+告警」默认口径结算，⛔ 不伪造裁决）。
   *
   * @param {{workspace:string, audit:object, snapshot?:object, requester?:string, parentAgent?:object, timeoutMs?:number}} input
   * @returns {Promise<{ok:true, verdict:{decision:string, reason:string, evidence:string[], raw:string}, sessionId:string}
   *   | {ok:false, code:string, reason:string, sessionId?:string}>}
   */
  async function runPauseAuditSession(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
    const audit = isObject(i.audit) ? i.audit : {}
    if (workspace === '') return { ok: false, code: 'no-workspace', reason: '缺少工作区' }
    let service
    let diagnostic = ''
    try {
      const candidates = [
        typeof get === 'function' ? get('subagents') : undefined,
        typeof get === 'function' ? get('subagent') : undefined,
      ]
      service = candidates.find((candidate) => isObject(candidate) && typeof candidate.startActivation === 'function') ?? candidates.find((candidate) => candidate !== null && candidate !== undefined && typeof candidate.startActivation === 'function')
      if (service === undefined || service === null) {
        diagnostic = candidates.map((candidate, index) => `${index === 0 ? 'subagents' : 'subagent'}=${candidate === undefined || candidate === null ? 'undefined' : (typeof candidate.startActivation === 'function' ? 'ok' : 'no-startActivation')}`).join(';')
      }
    } catch (error) {
      diagnostic = `probe-failed: ${error instanceof Error ? error.message : String(error)}`
    }
    if (service === undefined || service === null) {
      return { ok: false, code: 'subagent-unavailable', reason: `审核会话无法创建（get('subagents').startActivation 不可用${diagnostic === '' ? '' : `：${diagnostic}`}）` }
    }
    const parent = isObject(i.parentAgent) ? i.parentAgent : undefined
    if (parent === undefined) {
      return { ok: false, code: 'parent-agent-missing', reason: '无发起会话 Agent（无法创建独立审核子会话；⛔ 不冒充秘书/总管会话）' }
    }
    const prompt = pauseAudit.buildPauseAuditPrompt({ audit, snapshot: i.snapshot, workspace })
    const auditIdText = typeof audit.auditId === 'string' ? audit.auditId.trim() : ''
    // 早期版本 R4 G8：childId 前缀单一来源 = pause-audit.js#PAUSE_AUDIT_SESSION_PREFIX（decorate.js 按同一
    // 前缀识别审核会话并装代码级只读 deny 面；⛔ 两处不各写一份字面量）。
    const rawChildId = `${pauseAudit.PAUSE_AUDIT_SESSION_PREFIX}${auditIdText}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').slice(0, 64)
    const childId = rawChildId.replace(/^-+|-+$/g, '') || `${pauseAudit.PAUSE_AUDIT_SESSION_PREFIX}${Date.now()}`
    // 早期版本 R3 T3：**审阅类子代理**（pause 审核会话）走高档 effort=high —— E4A 根因之一=
    // 审核会话 effort=max + 7.6 万 token 致 103s 超时；审阅档 high 保质量、压时延。派发前双闸
    // （provider capability + LLM 预检）任一不满足 ⇒ 不传 agentOptions（沿用父会话档位）⇒
    // 审核会话创建/失败/超时/清理语义不变（⛔ 不新增失败分支、不伪造生效）。
    const reviewEffortOverride = await workers.resolveSubagentEffortOverride({
      plan: workers.effortPlanForTaskType(workers.REVIEW_SESSION_TASK_TYPE),
      service,
      llm: typeof get === 'function' ? get('llm') : undefined,
      parent,
      provider: 'spawn',
    })
    traceFn(`pause audit effort ${reviewEffortOverride.applied ? 'applied' : 'inherit'}: ${reviewEffortOverride.applied ? reviewEffortOverride.reasoningEffort : reviewEffortOverride.reason}`)
    const controller = new AbortController()
    let activation
    // 早期环 T：**fork 优先**继承 lead 已完成轮次上下文（独立子会话），
    // fork 不可用 ⇒ spawn 回退（prompt 内已带 `leadContext` 摘录；记录 provider/inheritance 供审计）。
    const started = await startAuditActivation(service, {
      childId,
      label: `暂停审核 ${auditIdText}`.slice(0, 80),
      prompt: [{ type: 'text', text: prompt }],
      parent,
      cwd: workspace,
      signal: controller.signal,
      delivery: 'parent',
      // 早期版本 R3 T3：只在双闸通过时下发 reasoning effort（否则不传 ⇒ 沿用父会话档位）。
      ...(reviewEffortOverride.applied ? { agentOptions: { reasoningEffort: reviewEffortOverride.reasoningEffort } } : {}),
    })
    if (started.ok !== true) {
      traceFn(`pause audit session start failed: ${String(started.reason)}`)
      return { ok: false, code: started.code ?? 'audit-session-start-failed', reason: started.reason }
    }
    activation = started.activation
    const auditProvider = started.provider
    const contextInheritance = auditProvider === AUDIT_FORK_PROVIDER ? AUDIT_CONTEXT_INHERITANCE.FORK : AUDIT_CONTEXT_INHERITANCE.SPAWN_DIGEST
    const sessionId = typeof activation?.childId === 'string' && activation.childId !== '' ? activation.childId : childId
    const settlement = activation?.result
    const resultPromise = settlement !== null && typeof settlement?.then === 'function'
      ? settlement
      : (isObject(settlement) && settlement.promise !== null && typeof settlement.promise?.then === 'function' ? settlement.promise : undefined)
    // 早期版本 R4 G7：**有界清理**（dispose/archive 单步超时）。
    // 宿主 `activation.dispose()` 会「等待整个子树完全停稳」（ASAR dsh-subagent-spawn-in-process README
    // 已核实）；审核 AI 卡死 / 宿主 result 不 settle 时，清理调用本身也可能长时间不返回。后台审核任务
    // 无限 await 清理 ⇒ 任务永不 settle ⇒ `inflightPauseAudits` 残留、`drainPauseAudits()`（卸载/测试）
    // 被阻塞、session 句柄/disposers 引用残留（早期版本 R4 报告 §3-5 遗留）。⇒ 每步 Promise.race 有界：
    // 超时只 trace + 结构化 `cleanup` 结果，**不阻塞主流程**；⛔ 不改 watchdog 超时扫描兜底结算语义。
    const runBoundedCleanupStep = async (label, fn) => {
      if (typeof fn !== 'function') return { label, status: 'skipped' }
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ __pauseAuditCleanupTimeout: true }), cleanupTimeoutMs)
        if (isObject(timer) && typeof timer.unref === 'function') timer.unref()
      })
      try {
        const settled = await Promise.race([
          Promise.resolve().then(fn).then(() => ({ __done: true }), (error) => ({ __failed: true, error })),
          timeout,
        ])
        clearTimeout(timer)
        if (isObject(settled) && settled.__pauseAuditCleanupTimeout === true) {
          traceFn(`pause audit cleanup ${label} timeout ${sessionId} (${Math.round(cleanupTimeoutMs / 1000)}s)`)
          return { label, status: 'timeout' }
        }
        if (isObject(settled) && settled.__failed === true) {
          const message = settled.error instanceof Error ? settled.error.message : String(settled.error)
          traceFn(`pause audit cleanup ${label} failed ${sessionId}: ${message.slice(0, 200)}`)
          return { label, status: 'failed', message: message.slice(0, 300) }
        }
        return { label, status: 'done' }
      } catch (error) {
        try { clearTimeout(timer) } catch { /* fail-soft */ }
        return { label, status: 'failed', message: (error instanceof Error ? error.message : String(error)).slice(0, 300) }
      }
    }
    /** 清理只做一次（幂等）；返回 JSON-safe 报告（timedOut=true ⇒ 有清理步超时，句柄可能残留）。 */
    let cleanupReport
    const cleanup = async () => {
      if (cleanupReport !== undefined) return cleanupReport
      const report = { attempted: true, dispose: 'skipped', archive: 'skipped', timedOut: false }
      const disposeStep = await runBoundedCleanupStep('dispose', typeof activation?.dispose === 'function' ? () => activation.dispose() : undefined)
      report.dispose = disposeStep.status
      if (typeof disposeStep.message === 'string') report.disposeError = disposeStep.message
      // 审完归档（⛔ 不删除）：复用既有 workspaceRegistry.archiveSession（best-effort；同样有界）。
      const archiveStep = await runBoundedCleanupStep('archive', () => {
        const registry = typeof get === 'function' ? get('workspaceRegistry') : undefined
        if (isObject(registry) && typeof registry.archiveSession === 'function') {
          return registry.archiveSession(sessionId, { reason: 'pause-audit-done' })
        }
        return undefined
      })
      report.archive = archiveStep.status
      if (typeof archiveStep.message === 'string') report.archiveError = archiveStep.message
      report.timedOut = report.dispose === 'timeout' || report.archive === 'timeout'
      cleanupReport = report
      return report
    }
    if (resultPromise === undefined) {
      // 早期版本 R4 E4A-4：无 result 句柄也尽量探测统计（会话可能存在），再清理。
      const stats = await probeAuditSessionStats(sessionId)
      const cleanupResult = await cleanup()
      return { ok: false, code: 'audit-session-no-result', reason: '审核会话未返回结果句柄（宿主 seam 形状不符）', sessionId, provider: auditProvider, contextInheritance, stats, cleanup: cleanupResult }
    }
    const timeoutMs = Number.isFinite(i.timeoutMs) && i.timeoutMs > 0 ? i.timeoutMs : pauseAudit.PAUSE_AUDIT_TIMEOUT_MS
    let timer
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ __pauseAuditTimeout: true }), timeoutMs)
      if (isObject(timer) && typeof timer.unref === 'function') timer.unref()
    })
    try {
      const settled = await Promise.race([resultPromise, timeoutPromise])
      clearTimeout(timer)
      if (isObject(settled) && settled.__pauseAuditTimeout === true) {
        // 早期版本 R4 E4A-4：超时也要有可观测统计（真机本次靠 session 记录才定位 steps/llmMs；插件侧自证）。
        const stats = await probeAuditSessionStats(sessionId)
        try { controller.abort() } catch { /* fail-soft */ }
        const cleanupResult = await cleanup()
        return { ok: false, code: 'timeout', reason: `审核 AI 在 ${Math.round(timeoutMs / 1000)}s 内未裁决`, sessionId, timeoutMs, stats, cleanup: cleanupResult }
      }
      // 早期版本 B6/E4：宿主真实 `output` 是内容块数组（见本文件上方 E4 段注释）
      // ⇒ 先归一到文本再解析；空输出与「已回执但解析失败」分开归类（⛔ 不再统一 verdict-unparsed）。
      const output = normalizePauseAuditOutput(settled)
      // 早期版本 R4 E4A-4：结算前探测统计（sessionQuery 只读服务；不可得 ⇒ null+原因；result 自带统计作回退）。
      let stats = await probeAuditSessionStats(sessionId)
      if (STATS_PROBE_FALLBACK_REASONS.has(stats.reason)) {
        const fromResult = pauseAudit.normalizePauseAuditSessionStats(isObject(settled) ? settled : {}, { source: pauseAudit.PAUSE_AUDIT_STATS_SOURCES.RESULT })
        if (!STATS_PROBE_FALLBACK_REASONS.has(fromResult.reason)) stats = fromResult
      }
      const cleanupResult = await cleanup()
      if (output === '') {
        return { ok: false, code: 'collection-empty', reason: '审核 AI 回执为空（无最终文本块；reasoning 不计入裁决）', sessionId, provider: auditProvider, contextInheritance, stats, cleanup: cleanupResult }
      }
      const resolved = resolvePauseAuditVerdictOf(output)
      if (resolved.via === 'compat') traceFn(`pause audit verdict parsed via compat ${sessionId}`)
      if (resolved.verdict === null) {
        const raw = output.slice(0, PAUSE_AUDIT_RAW_LIMIT)
        const preview = raw.slice(0, 200).replace(/\s+/g, ' ').trim()
        const truncated = output.length > raw.length ? `，已落账前 ${raw.length} 字` : ''
        return {
          ok: false,
          code: 'verdict-unparsed',
          reason: `审核 AI 已回执但无法解析为结构化 approve/reject（raw ${output.length} 字${truncated}；sha256:${layerBlockHash(raw).slice(0, 16)}；预览：${preview}）`,
          sessionId,
          raw,
          stats,
          cleanup: cleanupResult,
        }
      }
      return { ok: true, verdict: resolved.verdict, via: resolved.via, sessionId, provider: auditProvider, contextInheritance, stats, cleanup: cleanupResult }
    } catch (error) {
      clearTimeout(timer)
      // 早期版本 R4 E4A-4：执行失败也尽量探测统计（会话可能已运行若干步）。
      const stats = await probeAuditSessionStats(sessionId)
      try { controller.abort() } catch { /* fail-soft */ }
      const cleanupResult = await cleanup()
      return { ok: false, code: 'audit-session-failed', reason: `审核会话执行失败：${error instanceof Error ? error.message : String(error)}`, sessionId, provider: auditProvider, contextInheritance, stats, cleanup: cleanupResult }
    }
  }

  return runPauseAuditSession
}
