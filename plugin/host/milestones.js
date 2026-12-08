// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 3940–5050，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { join } from 'node:path'
import { buildChainArchive, buildTicketArchive, copyArchiveAssets, productsOf, readArchiveSettings, shouldArchiveTicketFile, writeArchive } from './archive-store.js'
import { COMPRESSION_DELEGATIONS_STATE_KEY, COMPRESSION_DELEGATION_KIND, COMPRESSION_DELEGATION_PRUNED_KIND, COMPRESSION_DELEGATION_PRUNED_LIST_MAX, COMPRESSION_INJECTION_MODES, buildCompressionDelegationText, compactCompressionDelegationEvent, compressionDelegationKeyOf, compressionDelegationRecordOf, planCompressionDelegation, pruneCompressionDelegations, settingsObjectOf } from './compression-delegation.js'
import { applyDocsTidy, normalizeDocsTidySettings, planDocsTidy, readDocsEntries } from './docs-tidy.js'
import { isNonEmptyString, isObject } from './index-helpers.js'
import { beginIntent, finishIntent } from './journal.js'
import { LEAD_SESSION_MISSING_CODE } from './lead-session.js'
import { compressionInjectionPlanOf, requestM5Force, sweepStaleForceRequests } from './m5-compaction-bridge.js'
import { createLiveFirstLineSender } from './notice-senders.js'
import { PROMPT_LAYERS_MILESTONE_DEDUPE_KEY, PROMPT_LAYERS_MILESTONE_KIND, PROMPT_LAYERS_MILESTONE_WINDOW_MS, PROMPT_LAYERS_STATE_KEY, buildMilestoneWindowText, milestoneSourceOf, planLayerMilestone, planMilestoneContentWindow } from './prompt-layers.js'
import { readWorkspaceSettings } from './runtime-config.js'
import { appendEvent, readState, withState } from './storage.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/**
 * 早期版本 / 0.6.30：里程碑存档写入工厂（生产 apply 与测试共用同一份代码）。
 *
 * 背景（早期版本/0.6.29 回归缺陷）：原 `runMilestoneArchive()` 定义在 apply() 作用域内，却引用了只存在于
 * `createFlowCore` 作用域的 `traceFn`（apply 作用域只有 `trace`）⇒ 首次 `writeOne`（beginIntent）即
 * `ReferenceError: traceFn is not defined`，整步被内层 catch 吞掉（fail-soft），链/票存档全部静默失败。
 * 现场证据：`_tmp/plugin-apply.log` L3314 `早期 milestone archive chain-terminal
 * failed (fail-soft): ReferenceError: traceFn is not defined` + L3315 `written=0 skipped=0 failed=1`；
 * 对照 0.6.28 L2997 `written=2 skipped=0 failed=0`（C-007 正常）。
 *
 * 修法：把函数体移出 apply 闭包、依赖显式注入（`{readState, withState, appendEvent, trace}`），
 * apply 用真实依赖创建它并照旧传给 `agentCleanupMilestone.archive`；测试可直接用**真实依赖形态**
 * 调用本工厂（见 `plugin/test/m33-早期版本-milestone-archive.test.mjs`），覆盖生产接线而不只测注入假件。
 *
 * @param {{readState?:Function, withState?:Function, appendEvent?:Function, trace?:Function}} [deps]
 * @returns {(input?:object) => Promise<object>}
 */
export function createMilestoneArchiver(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const withStateFn = typeof d.withState === 'function' ? d.withState : withState
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : appendEvent
  const trace = typeof d.trace === 'function' ? d.trace : () => {}

  /**
   * 里程碑存档写入（链终态写 C-*.md；顶层执行单元终态写 T-*.md；链内环执行单元不单独建文件）。
   * 顺序：完成报告→退役→压缩→本函数→triage；只写工作区存档目录 `<archiveDir>/`（A1 默认 `.superagent/artifacts/archive-docs/`）；失败 fail-soft；幂等。
   */
  return async function runMilestoneArchive(input = {}) {
    const workspace = typeof input.workspace === 'string' ? input.workspace : ''
    const context = isObject(input.context) ? input.context : {}
    const cause = typeof input.cause === 'string' ? input.cause : 'milestone'
    const retiredSessions = Array.isArray(input.retiredSessions) ? input.retiredSessions : []
    const summary = { written: [], skipped: [], failed: [] }
    if (workspace === '') { summary.failed.push({ code: 'no-workspace' }); return summary }
    try {
      const state = await readStateFn(workspace)
      const settings = await readArchiveSettings(workspace)
      const tickets = isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
      const eventsPath = `${SUPERAGENT_DIR}/events.jsonl`
      const statePath = `${SUPERAGENT_DIR}/state.json`
      const nowIso = new Date().toISOString()
      const writeOne = async (archive, products) => {
        // 早期版本：archive 写入写前意图 + commit/abort。
        const archiveTxn = await beginIntent(workspace, 'archive.write', { id: archive.id, path: join(workspace, settings.archiveDir, `${archive.id}.md`) }, {}, { trace })
        const result = await writeArchive({ workspace, archive, settings, now: nowIso, deps: { withState: withStateFn, readState: readStateFn, trace } })
        await finishIntent(workspace, archiveTxn.txnId, result?.ok === true ? 'commit' : 'abort', result?.ok === true ? {} : { code: result?.code ?? 'archive-write-failed' }, { trace })
        if (result?.ok === true && result.skipped === 'unchanged') summary.skipped.push({ id: archive.id, path: result.path })
        else if (result?.ok === true) summary.written.push({ id: archive.id, path: result.path, bytes: result.bytes })
        else summary.failed.push({ id: archive.id, code: result?.code ?? 'archive-write-failed' })
        // 资产复制（可选；fail-soft）
        try {
          const copied = await copyArchiveAssets({ workspace, id: archive.id, products, settings, deps: { trace } })
          if (Array.isArray(copied?.copied) && copied.copied.length > 0) summary.assets = (summary.assets ?? 0) + copied.copied.length
        } catch (error) {
          trace(`archive assets ${archive.id} failed: ${String(error)}`)
        }
      }
      const chainId = typeof context.chainId === 'string' ? context.chainId : ''
      if (chainId !== '') {
        const chain = isObject(state?.chains?.[chainId]) ? state.chains[chainId] : undefined
        if (chain !== undefined) {
          const archive = buildChainArchive({ chain, tickets, retiredSessions, now: nowIso, eventsPath, statePath })
          const products = []
          for (const ticketId of Array.isArray(chain.ticketIds) ? chain.ticketIds : []) {
            const row = isObject(state?.tickets?.[ticketId]) ? state.tickets[ticketId] : undefined
            if (row !== undefined) products.push(...productsOf(row))
          }
          await writeOne(archive, products)
        }
      }
      const ticketIds = []
      if (typeof context.ticketId === 'string' && context.ticketId !== '') ticketIds.push(context.ticketId)
      if (Array.isArray(context.closedTicketIds)) for (const id of context.closedTicketIds) if (typeof id === 'string' && id !== '') ticketIds.push(id)
      for (const ticketId of [...new Set(ticketIds)]) {
        const ticket = isObject(state?.tickets?.[ticketId]) ? state.tickets[ticketId] : undefined
        if (ticket === undefined) continue
        // 链内环执行单元不单独建文件（只进所属链文件）；顶层=chainId 空 或 route=manager 的任务链入口。
        const chainIdOfTicket = typeof ticket.chainId === 'string' ? ticket.chainId : ''
        if (!shouldArchiveTicketFile(ticket)) continue
        const chain = chainIdOfTicket !== '' && isObject(state?.chains?.[chainIdOfTicket]) ? state.chains[chainIdOfTicket] : undefined
        const archive = buildTicketArchive({ ticket, chain, retiredSessions, now: nowIso, eventsPath, statePath })
        await writeOne(archive, productsOf(ticket))
      }
      try {
        await appendEventFn(workspace, {
          kind: 'agent/archive',
          cause,
          written: summary.written.map((row) => row.id),
          skipped: summary.skipped.map((row) => row.id),
          failed: summary.failed.map((row) => row.id ?? row.code),
          assets: summary.assets ?? 0,
          at: nowIso,
        })
      } catch { /* best-effort */ }
      trace(`milestone archive ${cause}: written=${summary.written.length} skipped=${summary.skipped.length} failed=${summary.failed.length}`)
      return summary
    } catch (error) {
      trace(`milestone archive ${cause} failed (fail-soft): ${String(error)}`)
      summary.failed.push({ code: 'internal', message: String(error) })
      return summary
    }
  }
}

/**
 * 早期版本 / 0.6.38 Ring2：里程碑整理提示 runner 工厂（生产 apply 与测试共用）。
 *
 * 两层去重（固定顺序）：
 *  ① **同链/同 cause+ref**：`state.promptLayersMilestone` 单槽 marker（`planLayerMilestone` 原语义，不回归）；
 *  ② **内容 hash + 60s 短窗口**：窗口内同文案不重复注入；窗口末合并注入**一条**并带合并计数/来源链数。
 *     R6 症状（同链 `chain-cleanup` + `chain-terminal` 相隔 ~0.2s 双注入）⇒ ②合并为 1 条。
 *
 * 关键口径：
 *  - 窗口状态**持久化**在 `state.promptLayersMilestoneDedupe`（单槽；⛔ 不是进程内 Map，重启可恢复）；
 *  - 「延后」= 记录 `injectedAt:null`；窗口末 `schedule`（默认 setTimeout+unref）flush；
 * 定时器丢失/进程重启 ⇒ 下一次触发先补 flush 过期未注入窗口（同 contentHash+windowStartedAt 幂等，不重复）；
 *  - 注入走 teams.injectToAgent（coldNotice 回退），审计 `prompt-layers/milestone-hint` 独立事件；
 *    ⛔ 不占用 I1–I6 注入点；每次 flush 只发**一条** milestone-hint。
 *  - 永不抛（fail-soft）。
 *
 * @param {{withState?:Function, readState?:Function, appendEvent?:Function, injectToAgent?:Function,
 *   coldNotice?:Function, leadOf?:Function, schedule?:Function, now?:Function, trace?:Function}} [deps]
 * @returns {((workspace:string, cause:string, ref?:string|null) => Promise<object>) & {flushPending:Function}}
 */
export function createPromptLayersMilestoneRunner(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : withState
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : appendEvent
  const injectToAgentFn = typeof d.injectToAgent === 'function' ? d.injectToAgent : undefined
  const coldNoticeFn = typeof d.coldNotice === 'function' ? d.coldNotice : undefined
  // R1（T-20261205-676）：⛔ 不再默认工作区 lead；leadOf 必须由调用方显式注入（scope lead），缺失 ⇒ 空串 fail-closed。
  const leadOfFn = typeof d.leadOf === 'function' ? d.leadOf : () => ''
  const scheduleFn = typeof d.schedule === 'function'
    ? d.schedule
    : (fn, ms) => {
      // unref：定时器不得阻塞插件进程退出（窗口提示允许随进程停止而丢失——由下次触发补 flush）。
      const timer = setTimeout(() => { try { void fn() } catch { /* fail-soft */ } }, Math.max(0, Number.isFinite(ms) ? ms : PROMPT_LAYERS_MILESTONE_WINDOW_MS))
      if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
      return timer
    }
  const nowOf = typeof d.now === 'function' ? d.now : () => new Date()
  const trace = typeof d.trace === 'function' ? d.trace : () => {}
  // 早期版本 R2-A1：本 runner 的 lead 通知行统一投递（live-first → 冷回退；底层=createLiveFirstNoticeSender）。
  const liveFirstLine = createLiveFirstLineSender({ liveInject: injectToAgentFn, coldNotice: coldNoticeFn, trace })
  /**
   * G-P1-3：窗口 flush 定时器句柄登记 + 关闭标记。
   * dispose（经 ctx.effect 接线）⇒ 清当前 timer + closed=true；回调/入口先判 closed，卸载后不写 state/不注入。
   */
  const activeTimers = new Set()
  let closed = false

  /** 取当前时间 Date（注入 now 可为 Date/ISO/ms；非法 ⇒ now）。 */
  const nowDateOf = () => {
    try {
      const value = nowOf()
      const parsed = value instanceof Date ? value : new Date(typeof value === 'string' ? value : Number(value))
      return Number.isNaN(parsed.getTime()) ? new Date() : parsed
    } catch {
      return new Date()
    }
  }

  /**
   * 解析本区注入目标（string 或 `{sessionId,source,code}`；失败 ⇒ 空 + code）。
   *
   * 早期版本 R1 [E9B]：`targetContext`（`{cause, ref, sources[]}` 等）透传给 `leadOf`；生产=注入寻址单一来源
   *（`resolveInjectionAddress`：票 origin → chain.owner → 任务链入口/链 origin → 仅唯一 root；多 root 无归属 ⇒ code）。
   */
  async function resolveLeadOf(workspace, state, targetContext = {}) {
    let lead = ''
    let leadSource = ''
    let code = ''
    let tracePath = ''
    let objectRefs = null
    let resolvedVia = ''
    try {
      const resolved = await leadOfFn(state, { workspace, ...(isObject(targetContext) ? targetContext : {}) })
      if (typeof resolved === 'string') lead = resolved
      else if (isObject(resolved)) {
        lead = typeof resolved.sessionId === 'string' ? resolved.sessionId : ''
        leadSource = typeof resolved.source === 'string' ? resolved.source : ''
        if (lead === '' && typeof resolved.code === 'string' && resolved.code !== '') code = resolved.code
        // 早期版本 R8b（收敛版）：可追踪审计字段（生产=`resolveInjectionAddress` 返回 tracePath/objectRefs/traceResolvedVia）。
        tracePath = typeof resolved.tracePath === 'string' ? resolved.tracePath : ''
        objectRefs = isObject(resolved.objectRefs) ? resolved.objectRefs : null
        resolvedVia = typeof resolved.traceResolvedVia === 'string' ? resolved.traceResolvedVia : ''
      }
    } catch {
      lead = ''
      code = code || 'lead-resolve-failed'
    }
    return { lead, leadSource, code, tracePath, objectRefs, resolvedVia }
  }

  /** 注入 lead 一行（injectToAgent → coldNotice 回退；失败如实返回，不伪造成功；目标解析失败码透传）。 */
  async function injectLeadLine(workspace, state, text, targetContext = {}) {
    const { lead, leadSource, code: targetCode, tracePath, objectRefs, resolvedVia } = await resolveLeadOf(workspace, state, targetContext)
    let injected = {
      ok: false,
      code: lead === '' ? (targetCode || LEAD_SESSION_MISSING_CODE) : 'not-attempted',
      sessionId: lead || null,
      mode: null,
      source: leadSource || null,
      tracePath: tracePath || '',
      objectRefs: objectRefs ?? null,
      resolvedVia: resolvedVia || '',
    }
    if (lead !== '' && typeof injectToAgentFn === 'function') {
      // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器；
      // 旧契约不变：成功 mode=底层通道值、成功 code=null、失败码=首次 live 码或 inject-failed）。
      const sent = await liveFirstLine({ sessionId: lead, text, hintSessionId: lead })
      injected = {
        ok: sent.ok,
        sessionId: lead,
        mode: sent.mode,
        code: sent.ok ? null : (typeof sent.live?.code === 'string' && sent.live.code !== '' ? sent.live.code : 'inject-failed'),
        source: leadSource || null,
        tracePath: tracePath || '',
        objectRefs: objectRefs ?? null,
        resolvedVia: resolvedVia || '',
      }
    }
    return injected
  }

  /** 窗口来源链去重列表（审计/文案共用；只读）。 */
  function sourceChainsOf(record) {
    const sources = Array.isArray(record?.sources) ? record.sources.filter(isObject) : []
    return [...new Set(sources.map((row) => (isNonEmptyString(row.chainId) ? row.chainId.trim() : '')).filter((id) => id !== ''))]
  }

  /**
   * 补注入当前窗口（幂等）：原子取走 pending 记录 → 注入一条合并文本 → 回写记录/marker → 审计。
   * @param {string} workspace
   */
  async function flushPending(workspace) {
    // G-P1-3：已卸载（closed）⇒ 入口气短返回，不再写 state / 注入 lead。
    if (closed === true) return { ok: true, flushed: false, skipped: 'disposed' }
    const ws = typeof workspace === 'string' ? workspace : ''
    if (ws === '') return { ok: false, code: 'no-workspace', flushed: false }
    try {
      // ① 原子取走待注入窗口（flushing 标记防并发重复注入；已注入/不存在 ⇒ 跳过）。
      const taken = await withStateFn(ws, (state) => {
        const doc = isObject(state?.[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY]) ? state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] : undefined
        if (!isObject(doc)) return { ok: true, skipped: 'no-record' }
        if (isNonEmptyString(doc.injectedAt)) return { ok: true, skipped: 'already-injected' }
        if (doc.flushing === true) return { ok: true, skipped: 'flushing' }
        doc.flushing = true
        doc.flushStartedAt = nowDateOf().toISOString()
        return { ok: true, record: { ...doc } }
      })
      if (!isObject(taken?.record)) return { ok: true, flushed: false, skipped: taken?.skipped ?? 'none' }
      const record = taken.record
      const text = buildMilestoneWindowText(record)
      // ② 注入 lead（窗口末唯一一次注入）。
      // 早期版本 R1 [E9B]：按窗口记录 `sources[]`（含 ticketId/chainId/ref）**逐源**解析唯一目标 →
      // 唯一目标才注入；多目标/无归属 ⇒ ok:false + code（审计事件可见，⛔ 不注入任一 root）。
      let injected = { ok: false, code: 'not-attempted', sessionId: null, mode: null, source: null }
      try {
        const state = await readStateFn(ws)
        const sources = Array.isArray(record.sources) ? record.sources.filter(isObject) : []
        injected = await injectLeadLine(ws, state, text, {
          cause: isNonEmptyString(record.cause) ? record.cause : undefined,
          ref: isNonEmptyString(record.ref) ? record.ref : undefined,
          // 逐源上下文：rows = [{key,cause,ref,chainId,ticketId,at}]（planMilestoneContentWindow 记录）。
          sources: sources.map((row) => ({
            ...(isNonEmptyString(row.ticketId) ? { ticketId: row.ticketId } : {}),
            ...(isNonEmptyString(row.chainId) ? { chainId: row.chainId } : {}),
            ...(isNonEmptyString(row.ref) ? { ref: row.ref } : {}),
            ...(isNonEmptyString(row.cause) ? { cause: row.cause } : {}),
          })),
        })
      } catch {
        injected = { ok: false, code: 'inject-threw', sessionId: null, mode: null, source: null }
      }
      const injectedAt = nowDateOf().toISOString()
      const sourceChains = sourceChainsOf(record)
      const mergedCount = Number.isInteger(record.mergedCount) && record.mergedCount > 0 ? record.mergedCount : 1
      // ③ 回写窗口记录（仅当仍是同一窗口）+ 同链路 marker 注入结果。
      try {
        await withStateFn(ws, (state) => {
          const doc = isObject(state?.[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY]) ? state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] : undefined
          if (isObject(doc) && doc.contentHash === record.contentHash && doc.windowStartedAt === record.windowStartedAt) {
            doc.injectedAt = injectedAt
            doc.injectedOk = injected.ok === true
            doc.injectedTo = injected.sessionId ?? null
            doc.injectedMode = injected.mode ?? null
            doc.injectedCode = injected.code ?? null
            doc.injectedSource = injected.source ?? null
            doc.flushing = false
            doc.flushedAt = injectedAt
          }
          const marker = isObject(state?.[PROMPT_LAYERS_STATE_KEY]) ? state[PROMPT_LAYERS_STATE_KEY] : undefined
          if (isObject(marker) && marker.key === record.firstKey) {
            marker.injectedAt = injectedAt
            marker.injectedOk = injected.ok === true
            marker.injectedTo = injected.sessionId ?? null
            marker.injectedMode = injected.mode ?? null
            marker.injectedCode = injected.code ?? null
            marker.injectedSource = injected.source ?? null
          }
          return true
        })
      } catch { /* fail-soft */ }
      // ④ 审计：独立 milestone-hint 事件（合并计数/来源链数写入同一行；⛔ 不占 I1–I6）。
      try {
        const sources = Array.isArray(record.sources) ? record.sources.filter(isObject) : []
        await appendEventFn(ws, {
          kind: PROMPT_LAYERS_MILESTONE_KIND,
          workspace: ws,
          key: isNonEmptyString(record.firstKey) ? record.firstKey : null,
          cause: isNonEmptyString(record.cause) ? record.cause : null,
          ref: isNonEmptyString(record.ref) ? record.ref : null,
          keys: sources.map((row) => (isNonEmptyString(row.key) ? row.key : null)),
          sessionId: injected.sessionId ?? null,
          ok: injected.ok === true,
          mode: injected.mode ?? null,
          code: injected.code ?? null,
          // 早期版本 R1 [E9B]：命中来源（ticket-origin/chain-owner/.../lead-unique-root；失败 ⇒ null）。
          targetSource: injected.source ?? null,
          // 早期版本 R8b（收敛版）：可追踪字段（复用既有 milestone-hint kind；字段可选追加、无 migration）。
          ...(isNonEmptyString(injected.sessionId) ? { targetSessionId: injected.sessionId } : {}),
          ...(isNonEmptyString(injected.tracePath) ? { tracePath: injected.tracePath } : {}),
          ...(isObject(injected.objectRefs) ? { objectRefs: injected.objectRefs } : {}),
          ...(isNonEmptyString(injected.resolvedVia) ? { resolvedVia: injected.resolvedVia } : {}),
          at: injectedAt,
          mergedCount,
          sourceCount: sourceChains.length > 0 ? sourceChains.length : sources.length,
          sourceChains,
          windowMs: Number.isFinite(record.windowMs) && record.windowMs > 0 ? record.windowMs : PROMPT_LAYERS_MILESTONE_WINDOW_MS,
          windowStartedAt: isNonEmptyString(record.windowStartedAt) ? record.windowStartedAt : null,
          windowEndsAt: isNonEmptyString(record.windowEndsAt) ? record.windowEndsAt : null,
          deferredMs: (() => {
            const startMs = Date.parse(isNonEmptyString(record.windowStartedAt) ? record.windowStartedAt : '')
            const endMs = Date.parse(injectedAt)
            return Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : null
          })(),
        })
      } catch { /* 审计 best-effort */ }
      trace(`prompt-layers milestone window flushed: merged=${mergedCount} chains=${sourceChains.length} injected=${injected.ok === true} lead=${injected.sessionId ?? '-'} code=${injected.code ?? '-'}`)
      return {
        ok: true,
        flushed: true,
        key: isNonEmptyString(record.firstKey) ? record.firstKey : null,
        injected,
        mergedCount,
        sourceCount: sourceChains.length > 0 ? sourceChains.length : (Array.isArray(record.sources) ? record.sources.length : 1),
        sourceChains,
        text,
      }
    } catch (error) {
      trace(`prompt-layers milestone window flush failed: ${String(error)}`)
      return { ok: false, code: 'internal', flushed: false, message: String(error) }
    }
  }

  /** 单次规划（withState 事务内；只读 state + 需要时写窗口记录/marker）。 */
  async function planAndCommit(workspace, cause, ref) {
    const now = nowDateOf()
    return withStateFn(workspace, (state) => {
      const plan = planLayerMilestone(state, { cause, ref, workspace, now: () => now })
      if (plan.ok !== true) return { ok: false, code: 'plan-failed' }
      const doc = isObject(state?.[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY]) ? state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] : undefined
      // ⓪ 恢复优先：上一窗口已过窗但未注入（定时器丢失/进程重启）⇒ 即使本次被同链 marker 去重也要补注入（不丢）。
      if (isObject(doc) && !isNonEmptyString(doc.injectedAt) && doc.flushing !== true) {
        const endsMs = Date.parse(isNonEmptyString(doc.windowEndsAt) ? doc.windowEndsAt : '')
        if (!Number.isFinite(endsMs) || endsMs <= now.getTime()) return { ok: true, needsStaleFlush: true, key: plan.key }
      }
      if (plan.changed !== true) return { ok: true, deduped: true, key: plan.key }
      const source = milestoneSourceOf(state, cause, ref)
      const windowPlan = planMilestoneContentWindow(state, {
        text: plan.text,
        key: plan.key,
        cause: source.cause,
        ref: source.ref,
        chainId: source.chainId,
        ticketId: source.ticketId,
        now,
      })
      if (windowPlan.ok !== true) return { ok: false, code: windowPlan.code ?? 'window-plan-failed' }
      if (windowPlan.action === 'merge-injected') {
        // 同文案且本窗口已注入 ⇒ 静默合并计数（窗口内不再注入，⛔ 不重复）。
        state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] = windowPlan.record
        return { ok: true, merged: true, dedupe: true, key: plan.key, mergedCount: windowPlan.record.mergedCount }
      }
      if (windowPlan.action === 'merge-pending') {
        state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] = windowPlan.record
        return {
          ok: true,
          merged: true,
          pending: true,
          key: plan.key,
          mergedCount: windowPlan.record.mergedCount,
          windowEndsAt: windowPlan.windowEndsAt,
        }
      }
      // action === 'start'
      if (isObject(windowPlan.stale)) {
        // 旧窗口已过但未注入 ⇒ 先补注入旧窗口（不丢），本次下一轮再规划（不覆盖旧记录）。
        state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] = { ...windowPlan.stale, flushing: false }
        return { ok: true, needsStaleFlush: true, stale: { ...windowPlan.stale }, key: plan.key }
      }
      state[PROMPT_LAYERS_MILESTONE_DEDUPE_KEY] = windowPlan.record
      state[PROMPT_LAYERS_STATE_KEY] = plan.marker
      return { ok: true, started: true, key: plan.key, windowEndsAt: windowPlan.windowEndsAt, record: { ...windowPlan.record } }
    })
  }

  /**
   * G-P1-3：登记窗口 flush 定时器句柄的调度包装
   * （dispose 时统一 clearTimeout；回调执行前判 closed，卸载后不再写 state/注入）。
   * @param {Function} fn 回调（fail-soft 包裹）
   * @param {number} ms 延迟
   * @returns {boolean} 是否已调度（closed/异常 ⇒ false）
   */
  function scheduleTracked(fn, ms) {
    if (closed === true) return false
    let timer
    const runOnce = () => {
      try { activeTimers.delete(timer) } catch { /* ignore */ }
      if (closed === true) return undefined
      try {
        // 返回回调结果（Promise）⇒ 注入型 schedule（测试/诊断）可 await 窗口末 flush 完成。
        return fn()
      } catch {
        return undefined
      }
    }
    try {
      timer = scheduleFn(runOnce, ms)
      if (timer !== undefined && timer !== null) activeTimers.add(timer)
      return true
    } catch (error) {
      trace(`prompt-layers milestone schedule failed: ${String(error)}`)
      return false
    }
  }

  /** 调度一次窗口末 flush（fail-soft；unref 不阻塞进程；句柄登记供 dispose 清理）。 */
  function scheduleFlush(workspace, windowEndsAt) {
    const endsMs = Date.parse(isNonEmptyString(windowEndsAt) ? windowEndsAt : '')
    const delay = Number.isFinite(endsMs) ? Math.max(0, endsMs - nowDateOf().getTime()) : PROMPT_LAYERS_MILESTONE_WINDOW_MS
    scheduleTracked(() => flushPending(workspace), delay)
  }

  /**
   * 主入口：`runPromptLayersMilestone(workspace, cause, ref)`。
   * @returns `{ok, changed, deduped?, pending?, merged?, key, windowEndsAt?, mergedCount?}`
   */
  async function run(workspace, cause, ref) {
    // G-P1-3：已卸载（closed）⇒ 不再规划/写 state/注入（热关后无副作用）。
    if (closed === true) return { ok: true, changed: false, skipped: 'disposed' }
    const ws = typeof workspace === 'string' ? workspace : ''
    if (ws === '') return { ok: false, code: 'no-workspace' }
    try {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const planned = await planAndCommit(ws, cause, ref)
        if (planned?.ok !== true) return { ok: false, code: planned?.code ?? 'plan-failed' }
        if (planned.needsStaleFlush === true) {
          await flushPending(ws)
          continue
        }
        if (planned.started === true) {
          scheduleFlush(ws, planned.windowEndsAt)
          return {
            ok: true,
            changed: true,
            pending: true,
            deferred: true,
            key: planned.key,
            windowEndsAt: planned.windowEndsAt,
            mergedCount: planned.record?.mergedCount ?? 1,
          }
        }
        if (planned.pending === true) {
          const endsMs = Date.parse(isNonEmptyString(planned.windowEndsAt) ? planned.windowEndsAt : '')
          if (Number.isFinite(endsMs) && endsMs <= nowDateOf().getTime()) {
            // 窗口已过但仍 pending（定时器丢失）⇒ 立即补注入（下一轮恢复路径亦可）。
            scheduleTracked(() => flushPending(ws), 0)
          }
          return {
            ok: true,
            changed: true,
            merged: true,
            pending: true,
            key: planned.key,
            windowEndsAt: planned.windowEndsAt,
            mergedCount: planned.mergedCount ?? 1,
          }
        }
        if (planned.merged === true) {
          return { ok: true, changed: false, deduped: true, merged: true, key: planned.key ?? null, mergedCount: planned.mergedCount ?? 1 }
        }
        if (planned.deduped === true) return { ok: true, changed: false, deduped: true, key: planned.key ?? null }
        return { ok: true, ...planned }
      }
      return { ok: false, code: 'stale-flush-loop' }
    } catch (error) {
      trace(`prompt-layers milestone failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  const runner = (workspace, cause, ref) => run(workspace, cause, ref)
  runner.flushPending = flushPending
  // 早期版本 R1 attempt2：预算守卫一行告警复用本漏斗投 lead（同一寻址/同一投递阶梯），
  // ⛔ 不在 prompt-layers pre-step 里自造第二套 lead 注入实现。
  runner.injectLeadLine = injectLeadLine
  /** G-P1-3：热移除销毁 —— 清当前窗口 timer + 拒绝后续 flush（幂等；永不抛）。 */
  runner.dispose = () => {
    closed = true
    for (const timer of activeTimers) {
      try { clearTimeout(timer) } catch { /* best-effort */ }
    }
    activeTimers.clear()
    return { ok: true }
  }
  return runner
}

/**
 * 早期版本 / 0.6.35 Ring4：压缩执行者上移工厂（生产 apply 与测试共用同一份代码）。
 *
 * 背景：插件压缩引擎需宿主 SessionStore；root/用户会话有，总管/执行者子会话没有 ⇒ 子会话发起的
 * 链边界/里程碑/总管记忆/cleanup 压缩必然失败（`cannot append outside a SessionStore`）。本工厂在
 * 这些触发点**注入 lead(root)** 一行「请 lead 调 superagent_compress」指令（幂等键去重），子会话请求
 * 只记 `delegatedTo:lead`（不期待成功、不伪造成功）。
 *
 * 顺序：① withState 规划并落 `state.compressionDelegations[key]`（同键 ⇒ deduped，不重复注入）→
 * ② readState 解析本区 lead/root（**校验型 resolver**；⛔ 不取 chain.originSessionId）→ ③ 注入
 * （injectToAgent → coldNotice 回退，回退目标同源）→ ④ 回写 marker.injected* → ⑤ 审计 `compression/delegated`。
 * 永不抛（fail-soft）。
 *
 * 早期版本 / 0.6.36 Ring1：`leadOf(state, ctx)` 允许返回 string 或
 * `{sessionId, source, code}`；生产由调用方注入 **scope lead**（R1/T-20261205-676：工作区级 lead 解析器已删除，
 * 未注入/解析不到 ⇒ 空串 fail-closed，⛔ 无单例兜底）。
 *
 * 早期版本 / 0.6.38 Ring2：压缩委派提示**延后到稳定窗口**——
 *  - 注入前读单一口径活跃计数（`activeCountsOf`；生产=active-tasks.js#selfCheckTaskCountsOf）：
 *    `running + queued > 0` ⇒ 本次只落 marker（`deferred:true/deferredAt/deferredActive`）、不注入、不丢；
 *  - `running + queued === 0`（稳定窗口）⇒ 先把历史 deferred markers 补注入（flushDeferred，幂等不重复），
 * 再注入本次；链终态/reportCompletion 也会触发 `flushDeferred`（见 createFlowCore 接线）；
 *  - `activeCountsOf` 缺省 ⇒ 不启用闸（旧测试/旧调用零行为变化；生产 apply 必传）。
 *
 * @param {{withState?:Function, readState?:Function, appendEvent?:Function, injectToAgent?:Function,
 *   coldNotice?:Function, leadOf?:Function, activeCountsOf?:Function, readSettings?:Function,
 *   trace?:Function, now?:Function}} [deps]
 * @returns {((workspace:string, input?:object) => Promise<object>) & {flushDeferred:Function}}
 */
export function createCompressionDelegator(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : withState
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : appendEvent
  const injectToAgentFn = typeof d.injectToAgent === 'function' ? d.injectToAgent : undefined
  const coldNoticeFn = typeof d.coldNotice === 'function' ? d.coldNotice : undefined
  // R1（T-20261205-676）：⛔ 不再默认工作区 lead；leadOf 必须由调用方显式注入（scope lead），缺失 ⇒ 空串 fail-closed。
  const leadOfFn = typeof d.leadOf === 'function' ? d.leadOf : () => ''
  const activeCountsOfFn = typeof d.activeCountsOf === 'function' ? d.activeCountsOf : undefined
  const trace = typeof d.trace === 'function' ? d.trace : () => {}
  // 早期版本 R2-A1：压缩委派 lead 通知行统一投递（live-first → 冷回退；底层=createLiveFirstNoticeSender）。
  const liveFirstLine = createLiveFirstLineSender({ liveInject: injectToAgentFn, coldNotice: coldNoticeFn, trace })
  const nowOf = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  // 早期版本 / M5.2 R3：里程碑压缩开关读值（生产 = board loadSettings；
  // 缺省 ⇒ true=保持现状；读失败也按 true，不静默改链路）。
  // 早期版本 R3 D1：同一读值顺带产出**注入时当前状态**计划
  // ⛔ 不再用 marker.mode / 请求时 mode 当唯一真源（切 stock / 机械切关后旧 mode 会产出假文案）。
  const readSettingsFn = typeof d.readSettings === 'function' ? d.readSettings : undefined
  const currentInjectionPlanOf = async (workspace) => {
    let settings
    let settingsKnown = false
    if (readSettingsFn !== undefined) {
      try {
        settings = settingsObjectOf(await readSettingsFn(workspace))
        settingsKnown = true
      } catch (error) {
        trace(`compression delegation settings read failed (treat defaults): ${String(error)}`)
      }
    }
    let state
    try { state = await readStateFn(workspace) } catch { state = undefined }
    return {
      plan: compressionInjectionPlanOf({ settings, state, settingsKnown, env: process.env }),
      settings: isObject(settings) ? settings : {},
    }
  }
  /** stale force 队列清理（D1：切回 stock / 超 TTL ⇒ 标 stale 不消费；幂等 fail-soft）。 */
  const sweepStaleForces = async (workspace, plan) => {
    try {
      const swept = await sweepStaleForceRequests(workspace, {
        readState: readStateFn,
        withState: withStateFn,
        engineKind: plan.engineKind,
        now: nowOf,
        trace,
      })
      if (swept.changed === true) trace(`compression delegation ${workspace}: stale force marked=${swept.staleKeys.length} engineKind=${plan.engineKind}`)
      return swept
    } catch {
      return { ok: false, changed: false, staleKeys: [] }
    }
  }
  /** force 排队成功后的文案模式：单态（早期版本 M 去开关后本地机械切核心常开 ⇒ 始终 m5-force）。 */
  const textModeAfterQueueOf = (plan) => COMPRESSION_INJECTION_MODES.M5_FORCE

  /**
   * 早期版本 R5：`compressionDelegations` markers **TTL/cap prune**
   * （幂等；复用本工厂既有触发点，⛔ 不新增定时器/触发器）。
   *
   * 真机实测 markers 88 条 / JSON 62KB、无 TTL、无 prune 入口（旧 cap 200 只在新增时淘汰）。
   * 本函数在四触发点（`runCompressionDelegation`）与稳定窗口（`flushDeferred`）各跑一次：
   * 纯函数 `pruneCompressionDelegations` 规划（TTL 7d + cap 200；待补投 deferred 行保留）⇒ 单事务写回
   * `state.compressionDelegations` ⇒ changed 时审计 `compression/delegations-pruned`（before/after
   * counts+bytes+被剪 key 样本）⇒ 双跑幂等（第二次 changed=false、零事件）。
   * @param {string} workspace
   * @returns {Promise<{ok:boolean, changed:boolean, beforeCount:number, afterCount:number, bytesBefore:number, bytesAfter:number, prunedKeys:string[], ttlMs:number, maxKeys:number}>}
   */
  async function pruneDelegationMarkers(workspace) {
    const ws = typeof workspace === 'string' ? workspace : ''
    if (ws === '') return { ok: false, changed: false, beforeCount: 0, afterCount: 0, bytesBefore: 0, bytesAfter: 0, prunedKeys: [], ttlMs: 0, maxKeys: 0 }
    const at = nowOf()
    try {
      const planned = await withStateFn(ws, (state) => {
        const plan = pruneCompressionDelegations(state, { now: at })
        if (plan.ok !== true || plan.changed !== true) {
          return { ok: plan.ok === true, changed: false, beforeCount: plan.beforeCount, afterCount: plan.afterCount, bytesBefore: plan.bytesBefore, bytesAfter: plan.bytesAfter, prunedKeys: [], ttlMs: plan.ttlMs, maxKeys: plan.maxKeys }
        }
        state[COMPRESSION_DELEGATIONS_STATE_KEY] = plan.markers
        return { ok: true, changed: true, beforeCount: plan.beforeCount, afterCount: plan.afterCount, bytesBefore: plan.bytesBefore, bytesAfter: plan.bytesAfter, prunedKeys: plan.prunedKeys, ttlMs: plan.ttlMs, maxKeys: plan.maxKeys }
      })
      if (planned?.changed === true) {
        try {
          await appendEventFn(ws, {
            kind: COMPRESSION_DELEGATION_PRUNED_KIND,
            retention: 'ttl-cap',
            ttlMs: planned.ttlMs,
            maxKeys: planned.maxKeys,
            beforeCount: planned.beforeCount,
            afterCount: planned.afterCount,
            bytesBefore: planned.bytesBefore,
            bytesAfter: planned.bytesAfter,
            prunedCount: planned.prunedKeys.length,
            prunedKeys: planned.prunedKeys.slice(0, COMPRESSION_DELEGATION_PRUNED_LIST_MAX),
            at,
          })
        } catch { /* 审计 best-effort */ }
        trace(`compression delegation prune ${ws}: ${planned.beforeCount} -> ${planned.afterCount} (pruned=${planned.prunedKeys.length}, bytes ${planned.bytesBefore} -> ${planned.bytesAfter})`)
      }
      return planned ?? { ok: false, changed: false, beforeCount: 0, afterCount: 0, bytesBefore: 0, bytesAfter: 0, prunedKeys: [], ttlMs: 0, maxKeys: 0 }
    } catch (error) {
      trace(`compression delegation prune failed: ${String(error)}`)
      return { ok: false, changed: false, beforeCount: 0, afterCount: 0, bytesBefore: 0, bytesAfter: 0, prunedKeys: [], ttlMs: 0, maxKeys: 0 }
    }
  }

  /** 稳定窗口判定（复用 active-tasks 单一口径；缺省/计数失败 ⇒ 按稳定处理=旧行为）。 */
  async function activeWindowOf(workspace) {
    if (activeCountsOfFn === undefined) return { enabled: false, running: 0, queued: 0, busy: 0 }
    let counts = { running: 0, queued: 0 }
    try {
      const state = await readStateFn(workspace)
      const got = await activeCountsOfFn(state)
      if (isObject(got)) {
        counts = {
          running: Number.isFinite(got.running) ? Math.max(0, got.running) : 0,
          queued: Number.isFinite(got.queued) ? Math.max(0, got.queued) : 0,
        }
      } else if (Number.isFinite(got)) {
        counts = { running: Math.max(0, got), queued: 0 }
      }
    } catch {
      /* fail-soft：计数失败 ⇒ 按稳定处理（不改变旧注入行为） */
    }
    return { enabled: true, running: counts.running, queued: counts.queued, busy: counts.running + counts.queued }
  }

  /**
   * 解析注入目标（readState + leadOf；fail-soft ⇒ 空）。
   *
   * 早期版本 R1 [E9B]：`targetContext` 透传本次注入所属 `{cause, chainId, ticketId, ref}` 给 `leadOf`
   *（生产=`resolveInjectionAddress` 单一来源；⛔ 不再只按 workspace 取「最新 root」）。
   * 失败时返回 `code`（如 `unattributed-multi-root` / `lead-session-missing`），供调用方落可见失败。
   * @param {string} workspace
   * @param {{cause?:string, chainId?:string, ticketId?:string, ref?:string}} [targetContext]
   */
  async function resolveLeadOf(workspace, targetContext = {}) {
    let lead = ''
    let leadSource = ''
    let code = ''
    let tracePath = ''
    let objectRefs = null
    let resolvedVia = ''
    try {
      const state = await readStateFn(workspace)
      const resolved = typeof leadOfFn === 'function'
        ? await leadOfFn(state, { workspace, ...(isObject(targetContext) ? targetContext : {}) })
        : ''
      if (typeof resolved === 'string') {
        lead = resolved
      } else if (isObject(resolved)) {
        lead = typeof resolved.sessionId === 'string' ? resolved.sessionId : ''
        leadSource = typeof resolved.source === 'string' ? resolved.source : ''
        if (lead === '' && typeof resolved.code === 'string' && resolved.code !== '') code = resolved.code
        // 早期版本 R8b（收敛版）：可追踪审计字段（生产=`resolveInjectionAddress` 返回 tracePath/objectRefs/traceResolvedVia）。
        tracePath = typeof resolved.tracePath === 'string' ? resolved.tracePath : ''
        objectRefs = isObject(resolved.objectRefs) ? resolved.objectRefs : null
        resolvedVia = typeof resolved.traceResolvedVia === 'string' ? resolved.traceResolvedVia : ''
      }
    } catch { lead = ''; code = code || 'lead-resolve-failed' }
    return { lead, leadSource, code, tracePath, objectRefs, resolvedVia }
  }

  /** 注入一行（injectToAgent → coldNotice 回退；如实返回；`failureCode`=目标解析失败码，缺省 lead-session-missing）。 */
  async function injectLine(lead, text, failureCode = LEAD_SESSION_MISSING_CODE) {
    let injected = { ok: false, code: lead === '' ? failureCode : 'not-attempted', sessionId: lead || null, mode: null }
    if (lead === '' || typeof injectToAgentFn !== 'function') return injected
    // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器）。
    const sent = await liveFirstLine({ sessionId: lead, text, hintSessionId: lead })
    injected = {
      ok: sent.ok,
      sessionId: lead,
      mode: sent.mode,
      code: sent.ok ? null : (typeof sent.live?.code === 'string' && sent.live.code !== '' ? sent.live.code : 'inject-failed'),
    }
    return injected
  }

  /**
   * 稳定窗口补注入：把所有 `deferred:true` 且未注入的委派提示各注入一次（幂等；不重复）。
   * 活跃票存在 ⇒ 本轮跳过（等下次稳定窗口）。永不抛。
   * @param {string} workspace
   */
  async function flushDeferred(workspace) {
    const ws = typeof workspace === 'string' ? workspace : ''
    if (ws === '') return { ok: false, code: 'no-workspace', flushed: 0 }
    try {
      // 早期版本 R5：稳定窗口先做 markers TTL/cap prune（幂等；changed 才写审计）。
      await pruneDelegationMarkers(ws)
      // 早期版本 R3 D1：**补投时**按当前状态判定（settings 主源 + state 挂载证据）。
      // 早期版本 M 追加2：里程碑压缩总开关已删除（并入 M5 常开；补投按当前门槛/引擎状态正常出文案）。
      const { plan } = await currentInjectionPlanOf(ws)
      // 早期版本 R3 D1：切回 stock / 超 TTL 的 force 请求标 stale（不消费；补投前清理，幂等）。
      await sweepStaleForces(ws, plan)
      const window = await activeWindowOf(ws)
      if (window.enabled === true && window.busy > 0) {
        return { ok: true, flushed: 0, skipped: 'active-tickets', active: { running: window.running, queued: window.queued } }
      }
      // ① 原子取走待补注入 markers（flushing 防并发重复注入）。
      const taken = await withStateFn(ws, (state) => {
        const map = isObject(state?.[COMPRESSION_DELEGATIONS_STATE_KEY]) ? state[COMPRESSION_DELEGATIONS_STATE_KEY] : undefined
        if (!isObject(map)) return { ok: true, rows: [] }
        const rows = []
        for (const [rowKey, marker] of Object.entries(map)) {
          if (!isObject(marker)) continue
          if (marker.deferred !== true) continue
          if (typeof marker.injectedAt === 'string' && marker.injectedAt !== '') continue
          if (marker.flushing === true) continue
          marker.flushing = true
          rows.push({ key: rowKey, marker: { ...marker } })
        }
        return { ok: true, rows }
      })
      const rows = Array.isArray(taken?.rows) ? taken.rows : []
      if (rows.length === 0) return { ok: true, flushed: 0, skipped: 'none' }
      const results = []
      for (const row of rows) {
        const marker = row.marker
        const key = isNonEmptyString(marker.key) ? marker.key : row.key
        const text = buildCompressionDelegationText({
          cause: marker.cause,
          key,
          chainId: marker.chainId,
          ticketId: marker.ticketId,
          ref: marker.ref,
          milestone: marker.milestone === true,
          // 早期版本 R3 D1：**不再按 marker.mode**（请求时旧 mode 会产出假文案：
          // 请求时 m5-force、补投时已切 stock / 机械切关）。按 flush 时当前状态 plan.textMode：
          // 当前 m5 且已挂载 ⇒ m5-force（单态；本地机械切核心常开）；否则 checkpoint。
          mode: plan.textMode,
        })
        // 早期版本 R1 [E9B]：**逐 marker** 传上下文解析目标（⛔ 所有 deferred 共用首个 lead ⇒ 多票跨 root 时串台）。
        const { lead, leadSource, code: targetCode, tracePath, objectRefs, resolvedVia } = await resolveLeadOf(ws, {
          cause: isNonEmptyString(marker.cause) ? marker.cause : undefined,
          chainId: isNonEmptyString(marker.chainId) ? marker.chainId : undefined,
          ticketId: isNonEmptyString(marker.ticketId) ? marker.ticketId : undefined,
          ref: isNonEmptyString(marker.ref) ? marker.ref : undefined,
        })
        const injected = await injectLine(lead, text, targetCode || LEAD_SESSION_MISSING_CODE)
        const injectedAt = nowOf()
        // ② 回写 marker（只更新同键；幂等：deferred=false + injected*）。
        try {
          await withStateFn(ws, (state) => {
            const map = isObject(state?.[COMPRESSION_DELEGATIONS_STATE_KEY]) ? state[COMPRESSION_DELEGATIONS_STATE_KEY] : undefined
            const live = isObject(map) && isObject(map[row.key]) ? map[row.key] : undefined
            if (!isObject(live)) return false
            live.injectedAt = injectedAt
            live.injectedOk = injected.ok === true
            live.injectedTo = injected.sessionId ?? null
            live.injectedMode = injected.mode ?? null
            live.injectedInjectionMode = plan.textMode
            live.injectedCode = injected.code ?? null
            live.injectedSource = leadSource || null
            live.deferred = false
            live.flushing = false
            live.injectedAfterDefer = true
            live.deferredFlushedAt = injectedAt
            return true
          })
        } catch { /* fail-soft */ }
        // ③ 审计（与首次注入同一 kind；deferredFlush 标记来源）。
        try {
          // 早期环5 R5-B：只写 key/结果/时间（cause/chainId/ticketId 已编码在 key）。
          await appendEventFn(ws, compactCompressionDelegationEvent({
            kind: COMPRESSION_DELEGATION_KIND,
            workspace: ws,
            key,
            cause: isNonEmptyString(marker.cause) ? marker.cause : null,
            ref: isNonEmptyString(marker.ref) ? marker.ref : null,
            chainId: isNonEmptyString(marker.chainId) ? marker.chainId : null,
            ticketId: isNonEmptyString(marker.ticketId) ? marker.ticketId : null,
            ...(marker.milestone === true ? { milestone: true } : {}),
            delegatedTo: 'lead',
            sessionId: injected.sessionId ?? null,
            ok: injected.ok === true,
            mode: injected.mode ?? null,
            injectionMode: plan.textMode,
            code: injected.code ?? null,
            deferredFlush: true,
            deferredAt: isNonEmptyString(marker.deferredAt) ? marker.deferredAt : null,
            // 早期版本 R8b（收敛版）：可追踪字段（复用既有 compression/delegated kind；字段可选追加）。
            ...(isNonEmptyString(tracePath) ? { tracePath } : {}),
            ...(isObject(objectRefs) ? { objectRefs } : {}),
            ...(isNonEmptyString(resolvedVia) ? { resolvedVia } : {}),
            ...(isNonEmptyString(injected.sessionId) ? { targetSessionId: injected.sessionId } : {}),
            at: injectedAt,
          }))
        } catch { /* 审计 best-effort */ }
        results.push({ key, injected, deferredAt: isNonEmptyString(marker.deferredAt) ? marker.deferredAt : null })
      }
      trace(`compression delegation flush: flushed=${results.length} targets=${results.map((row) => `${row.key}->${row.injected.sessionId ?? row.injected.code ?? '-'}`).join(',')}`)
      return { ok: true, flushed: results.length, injected: results }
    } catch (error) {
      trace(`compression delegation flush failed: ${String(error)}`)
      return { ok: false, code: 'internal', flushed: 0, message: String(error) }
    }
  }

  async function runCompressionDelegation(workspace, input = {}) {
    const source = isObject(input) ? input : {}
    const ws = typeof workspace === 'string' ? workspace : ''
    if (ws === '') return { ok: false, code: 'no-workspace' }
    try {
      // 早期版本 R5：四触发点统一先做 markers TTL/cap prune（幂等；不新增触发器）。
      await pruneDelegationMarkers(ws)
      const key = typeof source.key === 'string' && source.key !== ''
        ? source.key
        : compressionDelegationKeyOf(source)
      // 早期版本 R3 D1：**注入时当前状态**计划（settings 主源 + state 挂载证据）：
      // 文案模式与是否排队都由它判定，⛔ 不再用请求时 mode 作后续文案真源。
      const { plan: injectionPlan } = await currentInjectionPlanOf(ws)
      // 早期版本 R3 D1：切回 stock / 超 TTL 的 force 请求标 stale（不消费；幂等）。
      await sweepStaleForces(ws, injectionPlan)
      // ⓪ 早期版本 R2：**四个触发点优先写 M5 force 请求**（链边界 accept /
      // 里程碑 / 总管记忆 / cleanup 都经本函数）。attempt2 修正两处缺陷：
      //  (a) attempt1 的 `trace: traceFn` 引用了本作用域不存在的变量（ReferenceError 被 catch 吞掉 ⇒
      //      queued 恒 false，M5 force 桥在生产路径**从未执行**）；改为本作用域的 `trace`。
      //  (b) queued **不再是终点** —— 写队列后继续走下面的统一「marker → 稳定窗口 → 注入 lead」路径
      //      （M5 模式文案，驱动 lead 调 superagent_compress 消费 force 队列）；attempt1 的
      //      「queued 后直接 `injected:null` return」会让四触发点只静默排队、无人消费。
      // 早期版本 R3 D1：仅当**当前状态**判定「引擎 m5 且已挂载」才排队（settings=stock 时⛔ 不再凭旧 state
      // 记录排队——那正是「切回 stock 后过期 force 请求」来源）；请求失败 ⇒ queued:false ⇒ 回退 checkpoint 文案。
      let m5Force = { queued: false }
      if (injectionPlan.forceAvailable === true) {
        try {
          m5Force = await requestM5Force(ws, {
            cause: source.cause,
            chainId: source.chainId,
            ticketId: source.ticketId,
            ref: source.ref,
            key,
          }, { readState: readStateFn, withState: withStateFn, trace })
        } catch { m5Force = { queued: false } }
      }
      const m5Queued = m5Force.queued === true
      const forceKey = typeof m5Force.key === 'string' && m5Force.key !== '' ? m5Force.key : key
      const mode = m5Queued ? 'm5-force' : 'checkpoint'
      // 文案模式（注入时当前状态）：排队成功 ⇒ m5-force（单态）；否则 checkpoint。
      const injectionMode = m5Queued ? textModeAfterQueueOf(injectionPlan) : COMPRESSION_INJECTION_MODES.CHECKPOINT
      if (m5Queued) trace(`compression ${key}: m5-force queued (engineKind=m5) key=${forceKey} injectionMode=${injectionMode}`)
      // ① 幂等规划 + 落 marker（同键 ⇒ 不再注入；mode/queued/m5ForceKey/injectionMode 如实入 marker）。
      const planned = await withStateFn(ws, (state) => {
        const plan = planCompressionDelegation(state, {
          ...source,
          key,
          mode,
          injectionMode,
          ...(m5Queued ? { m5ForceKey: forceKey } : {}),
          now: nowOf(),
        })
        if (plan.ok !== true || plan.changed !== true) return plan
        state[COMPRESSION_DELEGATIONS_STATE_KEY] = plan.markers
        return plan
      })
      if (planned?.changed !== true) {
        return { ok: true, changed: false, deduped: true, key: planned?.key ?? key, mode, injectionMode, queued: m5Queued, injected: null }
      }
      // ② 早期版本 E/R6：稳定窗口闸 —— 活跃票（running/queued）存在 ⇒ 延后注入（marker 记 deferred，不丢）；
      // 稳定窗口 ⇒ 先补注入历史 deferred，再注入本次（同窗口一次性完成，不重复）。
      const activeWindow = await activeWindowOf(ws)
      if (activeWindow.enabled === true && activeWindow.busy > 0) {
        const deferredAt = nowOf()
        try {
          await withStateFn(ws, (state) => {
            const map = isObject(state[COMPRESSION_DELEGATIONS_STATE_KEY]) ? state[COMPRESSION_DELEGATIONS_STATE_KEY] : undefined
            const marker = isObject(map) && isObject(map[key]) ? map[key] : undefined
            if (!isObject(marker)) return false
            marker.deferred = true
            marker.deferredAt = deferredAt
            marker.deferredReason = 'active-tickets'
            marker.deferredActive = { running: activeWindow.running, queued: activeWindow.queued }
            marker.injectedOk = false
            return true
          })
        } catch { /* fail-soft */ }
        try {
          // 早期环5 R5-B：只写 key/结果/时间（幂等语义必需的 deferred/active 保留）。
          await appendEventFn(ws, compactCompressionDelegationEvent({
            kind: COMPRESSION_DELEGATION_KIND,
            workspace: ws,
            key,
            cause: typeof source.cause === 'string' ? source.cause : null,
            ref: typeof source.ref === 'string' ? source.ref : null,
            chainId: typeof source.chainId === 'string' ? source.chainId : null,
            ticketId: typeof source.ticketId === 'string' ? source.ticketId : null,
            ...(source.milestone === true ? { milestone: true } : {}),
            delegatedTo: 'lead',
            deferred: true,
            mode,
            injectionMode,
            ok: false,
            code: 'deferred-active-tickets',
            active: { running: activeWindow.running, queued: activeWindow.queued },
            at: deferredAt,
          }))
        } catch { /* 审计 best-effort */ }
        trace(`compression delegation ${key}: deferred (active running=${activeWindow.running} queued=${activeWindow.queued}) mode=${mode}`)
        return {
          ok: true,
          changed: true,
          key,
          deferred: true,
          deferredReason: 'active-tickets',
          active: { running: activeWindow.running, queued: activeWindow.queued },
          mode,
          injectionMode,
          queued: m5Queued,
          ...(m5Queued ? { m5ForceKey: forceKey } : {}),
          injected: null,
        }
      }
      if (activeWindow.enabled === true) {
        // 稳定窗口 ⇒ 补注入历史 deferred（fail-soft；不阻断本次注入）。
        try { await flushDeferred(ws) } catch { /* fail-soft */ }
      }
      // ② 解析注入目标并注入一行（fail-soft：解析不到/注入失败都如实记录）。
      // 早期版本 R1 [E9B]：`leadOf` 收 `{workspace, cause, chainId, ticketId, ref}` 上下文（生产=注入寻址单一来源；
      // ⛔ 不再只按 workspace 取最新 root）。目标解析失败 ⇒ 不注入、`injected.code`/marker.injectedCode 记失败码。
      const targetContext = {
        ...(typeof source.cause === 'string' && source.cause !== '' ? { cause: source.cause } : {}),
        ...(typeof source.chainId === 'string' && source.chainId !== '' ? { chainId: source.chainId } : {}),
        ...(typeof source.ticketId === 'string' && source.ticketId !== '' ? { ticketId: source.ticketId } : {}),
        ...(typeof source.ref === 'string' && source.ref !== '' ? { ref: source.ref } : {}),
      }
      const target = await resolveLeadOf(ws, targetContext)
      const lead = target.lead
      const leadSource = target.leadSource
      const injected = await injectLine(lead, planned.text, target.code || LEAD_SESSION_MISSING_CODE)
      const injectedAt = nowOf()
      // ③ 回写 marker.injected*（只更新同键 marker；键被淘汰/改写 ⇒ 不覆盖）。
      try {
        await withStateFn(ws, (state) => {
          const map = isObject(state[COMPRESSION_DELEGATIONS_STATE_KEY]) ? state[COMPRESSION_DELEGATIONS_STATE_KEY] : undefined
          const marker = isObject(map) && isObject(map[key]) ? map[key] : undefined
          if (!isObject(marker)) return false
          marker.injectedAt = injectedAt
          marker.injectedOk = injected.ok === true
          marker.injectedTo = injected.sessionId ?? null
          marker.injectedMode = injected.mode ?? null
          marker.injectedCode = injected.code ?? null
          marker.injectedSource = leadSource || null
          return true
        })
      } catch { /* fail-soft */ }
      // ④ 审计（best-effort）。
      try {
        // 早期环5 R5-B：只写 key/结果/时间。
        await appendEventFn(ws, compactCompressionDelegationEvent({
          kind: COMPRESSION_DELEGATION_KIND,
          workspace: ws,
          key,
          cause: typeof source.cause === 'string' ? source.cause : null,
          ref: typeof source.ref === 'string' ? source.ref : null,
          chainId: typeof source.chainId === 'string' ? source.chainId : null,
          ticketId: typeof source.ticketId === 'string' ? source.ticketId : null,
          ...(source.milestone === true ? { milestone: true } : {}),
          delegatedTo: 'lead',
          sessionId: injected.sessionId ?? null,
          ok: injected.ok === true,
          mode: injected.mode ?? null,
          injectionMode,
          code: injected.code ?? null,
          // 早期版本 R8b（收敛版）：可追踪字段（复用既有 compression/delegated kind；字段可选追加）。
          ...(isNonEmptyString(target.tracePath) ? { tracePath: target.tracePath } : {}),
          ...(isObject(target.objectRefs) ? { objectRefs: target.objectRefs } : {}),
          ...(isNonEmptyString(target.resolvedVia) ? { resolvedVia: target.resolvedVia } : {}),
          ...(isNonEmptyString(injected.sessionId) ? { targetSessionId: injected.sessionId } : {}),
          at: injectedAt,
        }))
      } catch { /* 审计 best-effort */ }
      trace(`compression delegation ${key}: injected=${injected.ok === true} lead=${injected.sessionId ?? '-'}${leadSource ? ` leadSource=${leadSource}` : ''} mode=${injected.mode ?? '-'} compressionMode=${mode} injectionMode=${injectionMode}${injected.code ? ` code=${injected.code}` : ''}`)
      return {
        ok: true,
        changed: true,
        key,
        mode,
        injectionMode,
        queued: m5Queued,
        ...(m5Queued ? { m5ForceKey: forceKey } : {}),
        injected,
        // 账本片段：result 保持 delegated（≠ done）；queued 只说明「强制请求已排队、注入已发」。
        record: compressionDelegationRecordOf({
          key,
          at: injectedAt,
          mode,
          ...(m5Queued ? { queued: true, m5ForceKey: forceKey } : {}),
        }),
      }
    } catch (error) {
      trace(`compression delegation failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  // 早期版本 E/R6：暴露稳定窗口补注入（createFlowCore 在执行单元/链终态触发；测试可直接注入调用）。
  const runner = (workspace, input) => runCompressionDelegation(workspace, input)
  runner.flushDeferred = flushDeferred
  // 早期版本 R5：暴露幂等 prune 入口（单测/维护用；生产由上面两个既有触发点自动调用）。
  runner.pruneDelegationMarkers = pruneDelegationMarkers
  return runner
}

/**
 * 早期版本 / 0.6.30：代码级里程碑「参考文档整理」工厂。
 *
 * 口径（lead 早期 裁决；见 `口径/记忆与档案口径.md` §8.4）：
 *  - 触发点＝**顶层执行单元终态 + 链终态**，环级执行单元不触发（与 followups 里程碑同点）；
 *  - 仅 `settings.docsTidyEnabled === true` 执行（默认关闭；本工作区由 lead 装后置 true）；
 *  - trace `docs tidy <cause>: kept=N archived=M skipped=K` + `appendEvent({kind:'docs/tidy',...})`；
 *  - 失败 fail-soft 只 trace（不影响里程碑/账本）；幂等（第二次无新移动 ⇒ no-op）。
 *
 * @param {{readSettings?:Function, readEntries?:Function, plan?:Function, apply?:Function,
 *   appendEvent?:Function, trace?:Function, now?:Function}} [deps]
 * @returns {(workspace:string, cause?:string) => Promise<object>}
 */
export function createDocsTidyMilestone(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readSettingsFn = typeof d.readSettings === 'function' ? d.readSettings : readWorkspaceSettings
  const readEntriesFn = typeof d.readEntries === 'function' ? d.readEntries : readDocsEntries
  const planFn = typeof d.plan === 'function' ? d.plan : planDocsTidy
  const applyFn = typeof d.apply === 'function' ? d.apply : applyDocsTidy
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : appendEvent
  const trace = typeof d.trace === 'function' ? d.trace : () => {}
  const nowOf = typeof d.now === 'function' ? d.now : () => new Date()

  return async function runDocsTidyMilestone(workspace, cause) {
    const ws = typeof workspace === 'string' ? workspace : ''
    const causeText = typeof cause === 'string' && cause !== '' ? cause : 'milestone'
    try {
      if (ws === '') return { ok: false, code: 'no-workspace' }
      const settings = await readSettingsFn(ws)
      const config = normalizeDocsTidySettings(settings)
      if (config.enabled !== true) {
        trace(`docs tidy ${causeText}: skipped (docsTidyEnabled=false)`)
        return { ok: true, skipped: 'disabled', kept: [], archived: [], skippedRows: [], dateDir: null }
      }
      const now = nowOf()
      const entries = await readEntriesFn(ws)
      const plan = planFn(entries, settings)
      const applied = await applyFn(ws, plan, { now })
      const keptRows = Array.isArray(applied?.kept) ? applied.kept : []
      const archivedRows = Array.isArray(applied?.archived) ? applied.archived : []
      const skippedRows = Array.isArray(applied?.skipped) ? applied.skipped : []
      trace(`docs tidy ${causeText}: kept=${keptRows.length} archived=${archivedRows.length} skipped=${skippedRows.length}`)
      try {
        const at = now instanceof Date && Number.isFinite(now.getTime()) ? now.toISOString() : new Date().toISOString()
        await appendEventFn(ws, {
          kind: 'docs/tidy',
          cause: causeText,
          kept: keptRows.map((row) => row.name),
          archived: archivedRows.map((row) => row.name),
          skipped: skippedRows.map((row) => row.name),
          dateDir: typeof applied?.dateDir === 'string' ? applied.dateDir : null,
          at,
        })
      } catch { /* best-effort */ }
      return applied
    } catch (error) {
      trace(`docs tidy ${causeText} failed (fail-soft): ${String(error)}`)
      return { ok: false, code: 'internal', message: String(error) }
    }
  }
}
