// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 13785–14006，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { isNonEmptyString, isObject } from './index-helpers.js'
import { LEAD_SESSION_MISSING_CODE } from './lead-session.js'
import { LONGRUN_EVENTS, buildLongrunInstruction, planLongrunRegistration, planLongrunTransition } from './longrun.js'
import { createLiveFirstLineSender } from './notice-senders.js'
import * as statusNorm from './status-normalize.js'
import { trace } from './trace.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/**
 * 早期版本 / 0.6.35 Ring2 B7：长命令托管的宿主实现（总管面 + 早期版本 B5 起秘书/lead 面同源）。
 *
 * 早期版本 / 0.6.36 Ring1：抽成**模块级工厂**（生产在 apply 接线，单测可注入
 * spy `injectToAgent`/`coldNotice`/`resolveLead`）。
 *
 * R1/T-20261205-676：工作区级 lead 解析器已删除；生产装配**不再注入** `resolveLead` ⇒ 缺省 fail-closed
 * （`lead-session-missing`：仅登记、不注入；⛔ 无单例兜底）。
 *
 * 流程（**只登记 + 注入一行，不启动进程、不新建执行器**）：
 *  ① `planLongrunRegistration` 纯规划（同 command+cwd+pointer 指纹 ⇒ 幂等复用旧行，不重复注入）；
 *  ② `state.longRuns` 落账（cap 50，只移不删式截断）+ 审计 `longrun/registered`；
 *  ③ 解析 lead 目标（可选注入 `resolveLead`；R1 起生产不注入 ⇒ 缺省 fail-closed `lead-session-missing`）→ 注入**一行**（命令+落盘指针+验收；`injectToAgent` → 冷唤醒 `coldNotice`
 * 回退，回退目标同源）→ `longrun/injected` 审计 + 行内 injected* 字段；
 *  ④ 登记幂等：重复调用返回 `deduped:true` 且不二次注入（首次失败则允许补投）。
 * ⛔ 命令必须由 lead 会话名下 job 执行/存活（总管会话回合结束/轮换会杀死自己的 job，见 B6 事故）。
 *
 * @param {object} [deps]
 * @param {(exec:object)=>string|undefined} [deps.resolveWorkspace] 调用会话解析工作区
 * @param {(workspace:string)=>Promise<object>} [deps.readState]
 * @param {(workspace:string, mutate:(state:object)=>any)=>Promise<any>} [deps.withState]
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent]
 * @param {(sessionId:string, text:string)=>object} [deps.injectToAgent] 立即注入（teams.injectToAgent）
 * @param {(input:object)=>Promise<object>} [deps.coldNotice] 冷唤醒回退
 * @param {(workspace:string, state:object)=>Promise<{ok?:boolean,sessionId?:string,source?:string,code?:string}>|{ok?:boolean,sessionId?:string,source?:string,code?:string}} [deps.resolveLead]
 *   **校验型** lead 解析（生产=唯一未归档 scope lead，见 `resolveUniqueScopeLeadOf`）；缺省 ⇒ lead-session-missing（不猜）。
 * @param {(agent:object)=>string} [deps.membershipNameOf] 调用会话的 teammate 名（登记 requestedName）
 * @param {(line:string)=>void} [deps.trace]
 * @param {(workspace:string, line:string)=>void} [deps.traceAt]
 * @param {()=>string} [deps.now]
 * @returns {(args?:object, exec?:object)=>Promise<object>}
 */
export function createLongrunHostHandler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => undefined
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : async () => undefined
  const injectToAgentFn = typeof d.injectToAgent === 'function' ? d.injectToAgent : () => ({ ok: false, code: 'no-injector' })
  const coldNoticeFn = typeof d.coldNotice === 'function' ? d.coldNotice : async () => ({ ok: false, code: 'no-cold-notice' })
  const resolveLeadFn = typeof d.resolveLead === 'function'
    ? d.resolveLead
    : async () => ({ ok: false, sessionId: '', code: LEAD_SESSION_MISSING_CODE })
  const resolveWorkspaceFn = typeof d.resolveWorkspace === 'function' ? d.resolveWorkspace : () => undefined
  const membershipNameOfFn = typeof d.membershipNameOf === 'function' ? d.membershipNameOf : () => ''
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : (_workspace, line) => traceFn(line)
  const nowOf = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  // 早期版本 R2-A1：长命令托管 lead 通知行统一投递（live-first → 冷回退；底层=createLiveFirstNoticeSender）。
  const liveFirstLine = createLiveFirstLineSender({ liveInject: injectToAgentFn, coldNotice: coldNoticeFn, trace: traceFn })

  return async function handleLongrunHost(args = {}, exec = {}) {
    try {
      const workspace = (() => {
        try { return resolveWorkspaceFn(exec) } catch { return undefined }
      })()
      if (typeof workspace !== 'string' || workspace === '') return { ok: false, code: 'no-workspace' }
      if (typeof withStateFn !== 'function') return { ok: false, code: 'no-with-state' }
      const a = isObject(args) ? args : {}
      const requestedBy = typeof exec?.agent?.session?.id === 'string' && exec.agent.session.id !== ''
        ? exec.agent.session.id
        : (typeof exec?.agent?.id === 'string' ? exec.agent.id : '')
      const requestedName = (() => {
        try {
          const name = membershipNameOfFn(exec?.agent)
          return typeof name === 'string' ? name : ''
        } catch { return '' }
      })()
      // -----------------------------------------------------------------------
      // 长跑可见性 R1：执行回执动作（claim/done/cancel）——**只做 `state.longRuns[].execution`
      // 状态流转**（纯函数 `planLongrunTransition`，幂等）：
      //  - ⛔ 不注入 lead / ⛔ 不写审计事件（复用既有 trace 留痕，不新增 events kind）/ ⛔ 不启动进程；
      //  - register 分支保持既有逻辑逐字不变（缺省 action 即 register；旧调用只带 command ⇒ 同路径）。
      // -----------------------------------------------------------------------
      const action = statusNorm.textOf(a.action) || 'register'
      if (action !== 'register') {
        if (action !== 'claim' && action !== 'done' && action !== 'cancel') {
          return { ok: false, code: 'longrun/invalid-action', message: `unknown action: ${action}` }
        }
        const transition = await withStateFn(workspace, (state) => {
          const plan = planLongrunTransition({
            state,
            action,
            id: a.id,
            jobId: a.jobId,
            claimedBy: requestedBy,
            nowMs: Date.now(),
          })
          // changed===true 才回写（幂等零写；⛔ 不伪造 execution）。
          if (plan.ok === true && plan.changed === true) state.longRuns = plan.rows
          return plan
        })
        if (transition?.ok !== true) return transition
        const row = isObject(transition.row) ? transition.row : {}
        const transitionId = statusNorm.textOf(row.id) || statusNorm.textOf(a.id)
        const changed = transition.changed === true
        traceAtFn(workspace, action === 'claim'
          ? `longrun ${transitionId}: claim job=${statusNorm.textOf(a.jobId) || '-'} by=${requestedBy || '-'} changed=${changed}`
          : `longrun ${transitionId}: ${action} by=${requestedBy || '-'} changed=${changed}`)
        return {
          ok: true,
          action,
          id: transitionId,
          changed,
          ...(changed ? {} : { deduped: true }),
          execution: isObject(row.execution) ? { ...row.execution } : null,
          pointer: `${SUPERAGENT_DIR}/state.json#longRuns`,
        }
      }
      const planned = await withStateFn(workspace, (state) => {
        const plan = planLongrunRegistration({
          state,
          command: a.command,
          cwd: a.cwd,
          outputPointer: a.outputPointer,
          purpose: a.purpose,
          acceptance: a.acceptance,
          requestedBy,
          requestedName,
          nowMs: Date.now(),
        })
        if (plan.ok !== true) return plan
        state.longRuns = plan.rows
        return plan
      })
      if (planned?.ok !== true) return planned
      const row = isObject(planned.row) ? planned.row : {}
      if (planned.changed === true) {
        try {
          await appendEventFn(workspace, {
            kind: LONGRUN_EVENTS.REGISTERED,
            workspace,
            id: row.id,
            key: row.key,
            command: String(row.command ?? '').slice(0, 200),
            outputPointer: row.outputPointer ?? null,
            requestedBy: requestedBy || null,
            requestedName: requestedName || null,
            at: nowOf(),
          })
        } catch { /* audit best-effort */ }
      }
      // 幂等：已成功注入过 ⇒ 不再重复注入（首轮失败允许补投）。
      const alreadyInjected = isNonEmptyString(row.injectedAt) && row.injectedOk !== false
      if (alreadyInjected) {
        return {
          ok: true,
          id: row.id,
          deduped: true,
          command: row.command,
          outputPointer: row.outputPointer,
          acceptance: row.acceptance ?? '',
          injected: { ok: true, sessionId: row.injectedTo ?? null, mode: row.injectedMode ?? null, deduped: true },
        }
      }
      let snapshot
      try { snapshot = await readStateFn(workspace) } catch { snapshot = undefined }
      const leadResolution = await resolveLeadFn(workspace, snapshot)
      const lead = isObject(leadResolution) && typeof leadResolution.sessionId === 'string' ? leadResolution.sessionId : ''
      if (lead === '') {
        const rejected = isObject(leadResolution) && Array.isArray(leadResolution.rejected)
          ? leadResolution.rejected.map((row2) => `${row2.sessionId}:${row2.code}`).join(',')
          : ''
        // attempt3：如实回传解析器的结构化原因（scope-lead-missing / scope-lead-ambiguous / ...），
        // ⛔ 不再一律压成 lead-session-missing（否则「多 scope 歧义」不可见）。
        const failureCode = isObject(leadResolution) && typeof leadResolution.code === 'string' && leadResolution.code !== ''
          ? leadResolution.code
          : LEAD_SESSION_MISSING_CODE
        traceAtFn(workspace, `longrun ${row.id}: ${failureCode}（无唯一未归档 scope lead）⇒ 仅登记未注入；rejected=${rejected || '-'}`)
        return { ok: true, id: row.id, deduped: planned.deduped === true, command: row.command, outputPointer: row.outputPointer, acceptance: row.acceptance ?? '', injected: { ok: false, code: failureCode } }
      }
      const text = buildLongrunInstruction(row)
      // 早期版本 R2-A1：live→cold 内联阶梯收敛到 createLiveFirstNoticeSender（经行级适配器）。
      // 早期版本：冷回退目标 == 同一 resolver 解析出的 lead（同源，不另取 chain origin）。
      const sent = await liveFirstLine({ sessionId: lead, text, hintSessionId: lead })
      const injected = {
        ok: sent.ok,
        sessionId: lead,
        mode: sent.mode,
        // 旧契约：code=实际投递成功/失败通道的码（live 成功 ⇒ live.code；冷回退成功 ⇒ cold.code；
        // 双失败 ⇒ 首次 live 码）。适配器 `code` 是 helper 最终结果码，不用于此。
        code: sent.ok
          ? ((isObject(sent.live) && sent.live.ok === true) ? (sent.live.code ?? null) : (isObject(sent.cold) ? (sent.cold.code ?? null) : null))
          : (typeof sent.live?.code === 'string' ? sent.live.code : null),
      }
      const at = nowOf()
      try {
        await withStateFn(workspace, (state) => {
          const rows = Array.isArray(state.longRuns) ? state.longRuns : []
          const target = rows.find((item) => isObject(item) && item.id === row.id)
          if (isObject(target)) {
            target.injectedAt = at
            target.injectedTo = lead
            target.injectedMode = injected.mode
            target.injectedOk = injected.ok
            target.status = injected.ok ? 'injected' : 'pending'
          }
          return true
        })
      } catch { /* fail-soft */ }
      try {
        await appendEventFn(workspace, {
          kind: LONGRUN_EVENTS.INJECTED,
          workspace,
          id: row.id,
          sessionId: lead,
          ok: injected.ok,
          mode: injected.mode,
          code: injected.code,
          leadSource: isObject(leadResolution) ? (leadResolution.source ?? null) : null,
          at,
        })
      } catch { /* best-effort */ }
      traceAtFn(workspace, `longrun ${row.id}: injected=${injected.ok} lead=${lead} leadSource=${isObject(leadResolution) ? (leadResolution.source ?? '-') : '-'} mode=${injected.mode ?? '-'} pointer=${row.outputPointer}`)
      return {
        ok: true,
        id: row.id,
        deduped: planned.deduped === true,
        command: row.command,
        outputPointer: row.outputPointer,
        acceptance: row.acceptance ?? '',
        injected,
        pointer: `${workspace}/${SUPERAGENT_DIR}/state.json#longRuns`,
      }
    } catch (error) {
      traceFn(`longrun host failed: ${String(error)}`)
      return { ok: false, code: 'longrun/internal', message: String(error) }
    }
  }
}
