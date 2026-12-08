// O2-R2 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 3991–4832，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { managerReportEligibilityOf } from './active-tasks.js'
import { isNonEmptyString, isObject } from './index-helpers.js'
import * as managerRotation from './manager-rotation.js'
import * as managers from './managers.js'
import { isSchemaVersionGateError, readState, withState } from './storage.js'
import { hasSuperagentState } from './workspace-resolvers.js'
import { agentWorkspaceRootOf } from './workspace-root.js'

/**
 * 早期版本 / 0.6.31 Ring1 [A]：总管面补装重试工厂（可单测；apply 用真实依赖创建）。
 *
 * `retryManagerFace(sessionId,{reason})`：reset 该会话激活补装计数 → `redecorateOnActivation` →
 * 校验总管面 binding；幂等（已绑定直接 ok）、fail-soft（decoration 缺失 ⇒ `decoration-unavailable`，
 * 派单门见 apply 的 assigner 会退化旧行为）。trace `manager-face 补装 ok/failed code`。
 *
 * @param {{getDecoration?: Function, trace?: Function, traceAt?: Function, liveAgentOf?: Function}} [deps]
 * @returns {(sessionId: string, options?: {reason?: string}) => Promise<{ok:boolean, code:string, sessionId:string}>}
 */
export function createManagerFaceRetrier(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const getDecoration = typeof d.getDecoration === 'function' ? d.getDecoration : () => undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : undefined
  const liveAgentOfFn = typeof d.liveAgentOf === 'function' ? d.liveAgentOf : () => undefined
  const emit = (line) => {
    try { traceFn(line) } catch { /* never throws */ }
  }
  /** 该会话是否已绑定总管面（读 decoration.snapshot；失败 ⇒ false）。 */
  const isBound = (sessionId) => {
    try {
      const decoration = getDecoration()
      if (decoration === undefined || typeof decoration.snapshot !== 'function') return false
      const snapshot = decoration.snapshot()
      const rows = Array.isArray(snapshot?.sessions) ? snapshot.sessions : []
      return rows.some((row) => row && row.sessionId === sessionId && row.kind === 'manager')
    } catch {
      return false
    }
  }
  return async function retryManagerFace(sessionId, options = {}) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    const reason = typeof options?.reason === 'string' && options.reason !== '' ? options.reason : 'manual'
    if (id === '') return { ok: false, code: 'bad-session', sessionId: id }
    const decoration = (() => {
      try { return getDecoration() } catch { return undefined }
    })()
    if (decoration === undefined) {
      emit(`manager-face 补装 failed ${id} code=decoration-unavailable reason=${reason}`)
      return { ok: false, code: 'decoration-unavailable', sessionId: id }
    }
    if (isBound(id) === true) {
      emit(`manager-face 补装 ok ${id} reason=${reason} via=already-decorated`)
      return { ok: true, code: 'already-decorated', sessionId: id }
    }
    try {
      if (typeof decoration.resetActivationWindow === 'function') decoration.resetActivationWindow(id)
    } catch { /* fail-soft：节流器重置失败仍继续尝试一次 */ }
    let result
    // 优先把 live agent 对象传给补装（decorate 的 resolveLiveAgent 在没有 agents 服务的
    // 注入/测试环境里也能工作；生产 agents.get 同样可用）。
    let liveAgent
    try { liveAgent = liveAgentOfFn(id) } catch { liveAgent = undefined }
    try {
      result = decoration.redecorateOnActivation(liveAgent ?? id)
    } catch (error) {
      emit(`manager-face 补装 failed ${id} code=redecorate-threw reason=${reason} error=${String(error)}`)
      return { ok: false, code: 'redecorate-threw', sessionId: id }
    }
    if (isBound(id) === true) {
      emit(`manager-face 补装 ok ${id} reason=${reason} via=${result?.skipped === 'already-decorated' ? 'already-decorated' : 'redecorated'}`)
      return { ok: true, code: 'redecorated', sessionId: id }
    }
    const code = typeof result?.skipped === 'string' && result.skipped !== ''
      ? result.skipped
      : (typeof result?.error === 'string' && result.error !== '' ? 'failed' : 'not-bound')
    emit(`manager-face 补装 failed ${id} code=${code} reason=${reason}`)
    // 已知工作区路径（live agent cwd）⇒ 直达该区日志（C）；未知 ⇒ 走全局 trace（buffer/当前区）。
    try {
      if (typeof traceAtFn === 'function') {
        const agent = liveAgentOfFn(id)
        const cwd = agentWorkspaceRootOf(agent)
        if (cwd !== '') traceAtFn(cwd, `manager-face 补装 failed ${id} code=${code} reason=${reason}`)
      }
    } catch { /* fail-soft */ }
    return { ok: false, code, sessionId: id }
  }
}

/**
 * 早期环14（N）：**总管面安装/补装单源触发入口**。
 *
 * 背景（已核实；真机 `_tmp/plugin-apply.log` 早期–04:51Z）：
 *  - assignment 路径（`route:manager` 派单）只在候选 **live** 时于投递前补装，失败 ⇒ 票回 queued
 *    （`manager-face-unavailable`）+ 通知；**不写事件**，也未注入 lead 一行；
 *  - `chain_managers_set` 注册路径对每个注册行调补装但**忽略结果**——真机样本
 *    `manager-face 补装 failed code=no-live-agent reason=per-ticket-registered`（04:50:40.603Z）
 * 之后无任何事件/告警，靠 2s 后冷唤醒→激活装饰（via=state）兜底；
 *  - 重试/恢复路径（agent/created skip 调度 / attribution / boot / dispatcher / manual-recover）各自只 trace。
 *  ⇒ 安装失败/未安装可能**静默**。 会话「工具面仅 compress」为误报（面实际已装，range-review §0
 * 已撤回），但上述**失败可见性缺口**真实存在（按用户要求：本批修，不另批）。
 *
 * 本工厂＝**唯一触发入口**（⛔ 不新增第二套安装实现）：安装动作仍走既有唯一 `retryManagerFace`
 * （内部 `decoration.redecorateOnActivation` → 分类 gate → `installManagerFace`，单源不变）。职责仅：
 *  - 统一调用与结果语义：`ok`（已装/已绑定）/ `deferred`（冷会话，等激活补装）/ `failed`；
 *  - **成功且真安装**（`code !== 'already-decorated'`）⇒ trace + 事件 `manager-face/installed`；
 *  - **冷会话**（`no-live-agent`）⇒ deferred：trace + 事件 `manager-face/install-deferred`
 *    （由会话激活补装接管；不是失败，不注入 lead；同会话去重防刷屏）；
 *  - **失败** ⇒ trace（含工作区级 traceAt）+ 事件 `manager-face/install-failed` + **注入 lead 一行**
 *    （生产经 apply 的单一通知漏斗 `notifyLead`，因果优先解析目标；事件记 `leadNotice` 结果便于追踪）；
 * 同会话失败去重（复位＝任一次成功），⛔ 不静默、⛔ 不因三条路径刷屏。
 *
 * @param {object} deps
 * @param {(sessionId:string, options?:object)=>Promise<{ok:boolean, code?:string}>} deps.retryManagerFace
 *   **既有唯一补装实现**（生产＝`createManagerFaceRetrier`；⛔ 不得传第二套安装器）
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent] 事件落盘（生产＝host/storage）
 * @param {(input:object)=>Promise<object>} [deps.notifyLead] lead 一行注入（生产＝单一通知漏斗 notifyLead）
 * @param {(line:string)=>void} [deps.trace]
 * @param {(workspace:string, line:string)=>void} [deps.traceAt]
 * @param {(sessionId:string)=>string} [deps.workspaceOf] 会话→工作区只读解析（失败事件/通知用）
 * @param {()=>string} [deps.now]
 * @returns {(input:object|string, options?:object)=>Promise<{ok:boolean, code:string, sessionId:string,
 *   reason:string, installed:boolean, deferred:boolean, workspace:string, chainId:string|null,
 *   ticketId:string|null, ring?:number, leadNotice:object|null}>}
 */
export function createManagerFaceEnsurer(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const retryFn = typeof d.retryManagerFace === 'function' ? d.retryManagerFace : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const notifyLeadFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : undefined
  const workspaceOfFn = typeof d.workspaceOf === 'function' ? d.workspaceOf : () => ''
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
  // 同会话去重（失败/延迟上限 1 条；成功即复位）；上限防长期运行无限增长。
  const DEDUPE_LIMIT = 500
  const failureReported = new Set()
  const deferReported = new Set()
  const remember = (set, key) => {
    if (set.size >= DEDUPE_LIMIT) set.clear()
    set.add(key)
  }
  const traceLine = (line) => {
    try { traceFn(line) } catch { /* trace never breaks activation */ }
  }
  const emitEvent = async (workspace, event) => {
    if (appendEventFn === undefined || workspace === '') return false
    try {
      await appendEventFn(workspace, event)
      return true
    } catch {
      return false
    }
  }
  return async function ensureManagerFace(input, options = {}) {
    const i = typeof input === 'string'
      ? { sessionId: input, ...(isObject(options) ? options : {}) }
      : (isObject(input) ? input : {})
    const sessionId = textOf(i.sessionId)
    const reason = textOf(i.reason) || 'unspecified'
    const chainId = textOf(i.chainId)
    const ticketId = textOf(i.ticketId)
    const ring = Number.isInteger(i.ring) ? i.ring : undefined
    let workspace = textOf(i.workspace)
    if (workspace === '') {
      try { workspace = textOf(workspaceOfFn(sessionId)) } catch { workspace = '' }
    }
    const at = nowFn()
    const details = {
      sessionId,
      reason,
      workspace,
      chainId: chainId === '' ? null : chainId,
      ticketId: ticketId === '' ? null : ticketId,
      ...(ring === undefined ? {} : { ring }),
    }
    if (sessionId === '') {
      traceLine(`manager-face ensure failed <no-session> reason=${reason} code=bad-session（安装未执行）`)
      return { ok: false, code: 'bad-session', installed: false, deferred: false, leadNotice: null, ...details }
    }
    let retryResult
    if (retryFn === undefined) {
      // 配置缺陷：没有唯一补装实现 ⇒ 同样按失败可见上报（⛔ 不静默）。
      retryResult = { ok: false, code: 'installer-unavailable' }
    } else {
      try { retryResult = await retryFn(sessionId, { reason }) } catch (error) { retryResult = { ok: false, code: 'retry-threw', message: String(error) } }
    }
    if (retryResult?.ok === true) {
      const code = textOf(retryResult.code) || 'ok'
      failureReported.delete(sessionId)
      deferReported.delete(sessionId)
      const installed = code !== 'already-decorated'
      if (installed === true) {
        traceLine(`manager-face ensure ok ${sessionId} reason=${reason} via=${code}${chainId === '' ? '' : ` chain=${chainId}`}`)
        await emitEvent(workspace, {
          kind: 'manager-face/installed',
          sessionId,
          code,
          reason,
          chainId: chainId === '' ? null : chainId,
          ticketId: ticketId === '' ? null : ticketId,
          ...(ring === undefined ? {} : { ring }),
          at,
        })
      }
      return { ok: true, code, installed, deferred: false, leadNotice: null, ...details }
    }
    const code = textOf(retryResult?.code) || 'failed'
    if (code === 'no-live-agent') {
      // 冷会话：补装由「会话激活 → decorate 激活路径」接管（同一唯一安装实现）；不是失败、不注入 lead。
      traceLine(`manager-face ensure deferred ${sessionId} reason=${reason} code=no-live-agent（cold；激活补装接管）`)
      if (!deferReported.has(sessionId)) {
        remember(deferReported, sessionId)
        await emitEvent(workspace, {
          kind: 'manager-face/install-deferred',
          sessionId,
          code,
          reason,
          chainId: chainId === '' ? null : chainId,
          ticketId: ticketId === '' ? null : ticketId,
          ...(ring === undefined ? {} : { ring }),
          at,
        })
      }
      return { ok: false, code, installed: false, deferred: true, leadNotice: null, ...details }
    }
    // 硬失败：trace + 事件 + 注入 lead 一行（同会话去重，避免 assignment/注册/重试三条路径刷屏）。
    traceLine(`manager-face ensure failed ${sessionId} reason=${reason} code=${code}${chainId === '' ? '' : ` chain=${chainId}`}${workspace === '' ? '（workspace-unknown）' : ''}`)
    if (traceAtFn !== undefined && workspace !== '') {
      try { traceAtFn(workspace, `manager-face ensure failed ${sessionId} reason=${reason} code=${code}`) } catch { /* fail-soft */ }
    }
    let leadNotice = null
    if (!failureReported.has(sessionId)) {
      remember(failureReported, sessionId)
      if (notifyLeadFn !== undefined) {
        const leadText = `【总管面】安装/补装失败 session=${sessionId} code=${code} 来源=${reason}${chainId === '' ? '' : ` 链=${chainId}`}${ticketId === '' ? '' : ` 票=${ticketId}`}⇒ 该会话当前没有总管面工具（report/review/链工具不可用）；请唤醒/重建该总管后补装（assignment 路径按「无面不派单」保持 queued；注册路径由激活补装兜底但需人工确认）。`
        try {
          leadNotice = await notifyLeadFn({
            workspace,
            point: 'MANAGER-FACE',
            text: leadText,
            context: {
              cause: 'manager-face-install-failed',
              ref: sessionId,
              ...(chainId === '' ? {} : { chainId }),
              ...(ticketId === '' ? {} : { ticketId }),
            },
            emitEvent: false,
          })
        } catch {
          leadNotice = { ok: false, code: 'notify-threw' }
        }
      } else {
        leadNotice = { ok: false, code: 'notify-unavailable' }
      }
      await emitEvent(workspace, {
        kind: 'manager-face/install-failed',
        sessionId,
        code,
        reason,
        chainId: chainId === '' ? null : chainId,
        ticketId: ticketId === '' ? null : ticketId,
        ...(ring === undefined ? {} : { ring }),
        leadNotice: isObject(leadNotice)
          ? {
            ok: leadNotice.ok === true,
            sessionId: isNonEmptyString(leadNotice.sessionId) ? leadNotice.sessionId : null,
            targetSessionId: isNonEmptyString(leadNotice.targetSessionId) ? leadNotice.targetSessionId : null,
            code: isNonEmptyString(leadNotice.code) ? leadNotice.code : null,
            resolvedVia: isNonEmptyString(leadNotice.resolvedVia) ? leadNotice.resolvedVia : null,
          }
          : null,
        at,
      })
    }
    return { ok: false, code, installed: false, deferred: false, leadNotice: isObject(leadNotice) ? leadNotice : null, ...details }
  }
}

/**
 * 早期版本 [A]：`agent/created` 归属 skip 后的延迟补装调度（500ms/1500ms/5000ms，≤3 次；命中即停；
 * 同一会话去重；timer.unref 不阻退出）。
 *
 * @param {{retry: Function, trace?: Function, delaysMs?: number[]}} [deps]
 * @returns {(sessionId: string, options?: {reason?: string, delaysMs?: number[],
 *   context?: {workspace?:string}}) => boolean}
 */
export function createManagerFaceRetryScheduler(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const retry = typeof d.retry === 'function' ? d.retry : async () => ({ ok: false, code: 'no-retry' })
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  /** sessionId → timers（进行中的调度集合）。 */
  const timers = new Map()
  /** G-P2-3：进行中的 setTimeout 句柄（timer → sessionId）；卸载 cancelAll 清理。 */
  const pendingTimers = new Map()
  /** 关闭标记：cancelAll 后调度器不再接受新调度。 */
  let closed = false
  /** 测试/诊断：当前正在等待补装的会话 id。 */
  const pending = () => [...timers.keys()]
  const scheduleManagerFaceRetry = (sessionId, options = {}) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '' || closed === true) return false
    const reason = typeof options?.reason === 'string' && options.reason !== '' ? options.reason : 'agent-created-skip'
    if (timers.has(id)) return false
    const delays = Array.isArray(options?.delaysMs) && options.delaysMs.length > 0 ? options.delaysMs : (Array.isArray(d.delaysMs) ? d.delaysMs : managerRotation.MANAGER_RETRY_DELAYS_MS)
    // 早期环14（N）：重试路径的上下文（workspace 等）透传给单源入口 ⇒ 失败事件/lead 行可归因到工作区。
    const context = options?.context !== null && typeof options?.context === 'object' ? options.context : {}
    timers.set(id, [])
    let index = 0
    const scheduleNext = () => {
      if (closed === true || index >= delays.length) {
        timers.delete(id)
        return
      }
      const delay = Number.isFinite(delays[index]) && delays[index] > 0 ? delays[index] : 500
      index += 1
      try {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer)
          if (closed === true) return
          void (async () => {
            try {
              const result = await retry(id, { reason, ...context })
              if (result?.ok === true) {
                timers.delete(id)
                return
              }
            } catch { /* fail-soft */ }
            scheduleNext()
          })()
        }, delay)
        pendingTimers.set(timer, id)
        if (typeof timer?.unref === 'function') timer.unref()
      } catch {
        timers.delete(id)
      }
    }
    scheduleNext()
    return true
  }
  /** 取消待执行补装（id 缺省 ⇒ 全部；幂等；永不抛）。 */
  const clearPending = (sessionId) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    let cleared = 0
    for (const [timer, owner] of [...pendingTimers.entries()]) {
      if (id !== '' && owner !== id) continue
      try { clearTimeout(timer) } catch { /* best-effort */ }
      pendingTimers.delete(timer)
      cleared += 1
    }
    if (id === '') timers.clear()
    else timers.delete(id)
    return cleared
  }
  scheduleManagerFaceRetry.cancel = (sessionId) => clearPending(sessionId)
  scheduleManagerFaceRetry.cancelAll = () => {
    closed = true
    return clearPending()
  }
  scheduleManagerFaceRetry.pending = pending
  return scheduleManagerFaceRetry
}

/**
 * 早期版本 / 0.6.31 Ring1 [B]（阻断项修复）：attribution 命中 ⇒ 写**agent 自己 cwd 所属工作区**的
 * `state.managers`（不再用全局 resolver）。cwd 读不到 / 该目录无 `.superagent/state.json` ⇒
 * 丢弃 + trace `manager registry skip cross-workspace`；写成功后触发一次幂等总管面补装（A 触发点②）。
 *
 * @param {{readState?:Function, withState?:Function, hasStateFile?:Function, agentCwdOf?:Function,
 *   trace?:Function, traceAt?:Function, retryManagerFace?:Function}} [deps]
 * @returns {(info:{sessionId?:string,name?:string,via?:string,cwd?:string}) => Promise<boolean>}
 */
export function createManagerAttributionRecorder(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const withStateFn = typeof d.withState === 'function' ? d.withState : withState
  const hasStateFile = typeof d.hasStateFile === 'function' ? d.hasStateFile : hasSuperagentState
  const agentCwdOf = typeof d.agentCwdOf === 'function' ? d.agentCwdOf : () => ''
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : traceFn
  const retryManagerFace = typeof d.retryManagerFace === 'function' ? d.retryManagerFace : undefined
  return async function recordManagerFromAttribution(info) {
    try {
      const sessionId = typeof info?.sessionId === 'string' ? info.sessionId : ''
      if (sessionId === '') return false
      let cwd = typeof info?.cwd === 'string' ? info.cwd.trim() : ''
      if (cwd === '') {
        try { cwd = String(agentCwdOf(sessionId) ?? '').trim() } catch { cwd = '' }
      }
      if (cwd === '') {
        traceFn(`manager registry skip cross-workspace agent=${sessionId} cwd=(unresolved) via=${info?.via ?? '?'} reason=cwd-unresolved`)
        return false
      }
      let stateOk = false
      try { stateOk = hasStateFile(cwd) === true } catch { stateOk = false }
      if (stateOk !== true) {
        traceFn(`manager registry skip cross-workspace agent=${sessionId} cwd=${cwd} via=${info?.via ?? '?'} reason=no-superagent-state`)
        return false
      }
      const workspace = cwd
      const name = typeof info?.name === 'string' && info.name !== '' ? info.name : 'manager'
      const current = await readStateFn(workspace)
      const existing = managers.listManagers(current).find(row => row.sessionId === sessionId)
      if (existing !== undefined && existing.name === name) {
        if (retryManagerFace !== undefined) {
          try { void retryManagerFace(sessionId, { reason: 'attribution-recorded' }) } catch { /* fail-soft */ }
        }
        return false
      }
      const result = await withStateFn(workspace, (state) => managers.upsertManager(state, {
        sessionId,
        name,
        source: managers.MANAGER_SOURCES.attribution,
      }))
      if (result?.changed === true) traceAtFn(workspace, `manager registry upsert ${sessionId} name=${name} source=attribution via=${info?.via ?? '?'} cwd=${workspace}`)
      if (retryManagerFace !== undefined) {
        try { void retryManagerFace(sessionId, { reason: 'attribution-recorded' }) } catch { /* fail-soft */ }
      }
      return result?.changed === true
    } catch (error) {
      traceFn(`manager registry upsert failed: ${String(error)}`)
      return false
    }
  }
}

/**
 * 早期版本 [⑩]：重启后 manager 面丢失补装（apply/workspace 解析后对 `state.managers` 逐个
 * `retryManagerFace`：live ⇒ redecorate；cold/不可恢复 ⇒ trace）。永不抛。
 *
 * @param {{readState?:Function, listManagers?:Function, liveAgentOf?:Function, retryManagerFace?:Function,
 *   trace?:Function, traceAt?:Function, onLiveManager?:Function}} [deps]
 * @returns {(workspace:string) => Promise<{ok:boolean, live:number, cold:number, okCount?:number, code?:string}>}
 */
export function createBootManagerFaceRetrier(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const listManagersFn = typeof d.listManagers === 'function' ? d.listManagers : managers.listManagers
  const liveAgentOfFn = typeof d.liveAgentOf === 'function' ? d.liveAgentOf : () => undefined
  const retryManagerFace = typeof d.retryManagerFace === 'function' ? d.retryManagerFace : async () => ({ ok: false, code: 'no-retry' })
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : (workspace, line) => traceFn(line)
  const onLiveManager = typeof d.onLiveManager === 'function' ? d.onLiveManager : undefined
  return async function retryManagerFacesOnBoot(workspace) {
    try {
      if (typeof workspace !== 'string' || workspace === '') return { ok: false, code: 'no-workspace', live: 0, cold: 0 }
      const state = await readStateFn(workspace)
      const rows = listManagersFn(state)
      let live = 0
      let cold = 0
      let okCount = 0
      for (const row of rows) {
        const agent = liveAgentOfFn(row.sessionId)
        if (agent === undefined) {
          cold += 1
          traceAtFn(workspace, `manager-face boot retry cold ${row.sessionId} name=${row.name} reason=boot-restart（cold/不可恢复 ⇒ 只记录，等激活补装）`)
          continue
        }
        live += 1
        const result = await retryManagerFace(row.sessionId, { reason: 'boot-restart' })
        if (result?.ok === true) {
          okCount += 1
          if (onLiveManager !== undefined) {
            try { await onLiveManager(row.sessionId) } catch { /* fail-soft */ }
          }
        }
      }
      traceAtFn(workspace, `manager-face boot retry done: managers=${rows.length} live=${live} cold=${cold} ok=${okCount}`)
      return { ok: true, live, cold, okCount }
    } catch (error) {
      traceFn(`manager-face boot retry failed: ${String(error)}`)
      return { ok: false, code: 'internal', live: 0, cold: 0 }
    }
  }
}

/**
 * 早期版本 / R2a（0.6.79 批，用户批准方案 A）：**总管面 `superagent_report` 身份解析器**（fail-closed）。
 *
 * 与执行者面 `resolveWorkerIdentityForTool` 并列、**互不复用**（总管不是 worker：无 `worker-` 前缀、
 * 无注册表/账本 worker 绑定 ⇒ 现链第一步就 fail-closed）。纯增量导出：⛔ 不改既有解析器行为。
 *
 * 解析顺序（`hint.explicitTicketId` 来自工具层第二参，纯增量消歧）：
 *  1) **显式 ticketId**（工具层已从 report patch 删除）：在候选工作区精确找票；
 *     - 票存在但 `managerSessionId ≠ 本会话` ⇒ `ticket-mismatch`（fail-closed）；
 *     - 票存在且属本会话但放行判据不过 ⇒ 对应码（`ring-ticket`/`chain-parent-ticket`/`ticket-terminal`/…）；
 *     - 找不到 ⇒ `not-a-worker-session`（⛔ 不回落枚举，防显式票号被静默换票）；
 *  2) **枚举本会话名下 manager 票**（`ticket.managerSessionId === 本会话`）：逐票过
 *     `managerReportEligibilityOf`（判据单源）；恰好 1 张 ⇒ 命中；≥2 张 ⇒ `ambiguous-manager-ticket`
 *     + 候选（请带显式 `ticketId`）；0 张 ⇒ `not-a-worker-session`；
 *  3) 任一候选工作区 schema 闸错误 ⇒ 结构化返回（同执行者面 D5 口径；⛔ 静默当「无票」）。
 *
 * 命中返回与执行者面 resolver 同形：`{ok,ticketId,sessionId,workspace,via:'manager-ticket',
 * verified:true,ticketExists:true}`（工具层「显式票号 = 解析票号 + 已验证」检查通过）。
 *
 * @param {{candidateWorkspaces?:Function, readState?:Function, trace?:Function}} [deps]
 *   `candidateWorkspaces(cwd)` ⇒ 工作区候选（生产=`candidateWorkspacesForWorker`）
 * @returns {(execution:object, hint?:{explicitTicketId?:string}) => Promise<object>}
 */
export function createManagerReportIdentityResolver(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const candidateWorkspacesFn = typeof d.candidateWorkspaces === 'function' ? d.candidateWorkspaces : () => []
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  return async function resolveManagerReportIdentity(execution, hint = {}) {
    const agent = isObject(execution?.agent) ? execution.agent : undefined
    const rawSessionId = agent?.session?.id ?? agent?.id
    const sessionId = typeof rawSessionId === 'string' ? rawSessionId.trim() : ''
    if (sessionId === '') {
      return { ok: false, code: 'not-a-worker-session', message: 'superagent_report 总管面调用需要会话 id（fail-closed）' }
    }
    let cwd = ''
    try { cwd = String(agent?.session?.header?.cwd ?? '') } catch { cwd = '' }
    let workspaces = []
    try { workspaces = candidateWorkspacesFn(cwd).filter((workspace) => typeof workspace === 'string' && workspace !== '') } catch { workspaces = [] }
    // schema 闸错误收集（v1 未迁移工作区）：同执行者面 D5 口径（⛔ 静默当作「无票」）。
    const schemaBlocked = []
    const readStateOf = async (workspace) => {
      try {
        return await readStateFn(workspace)
      } catch (error) {
        if (isSchemaVersionGateError(error)) {
          schemaBlocked.push({
            workspace,
            code: error.code,
            message: error.message,
            ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
            schemaVersion: error.schemaVersion ?? null,
          })
        }
        return undefined
      }
    }
    const schemaBlockedResult = () => {
      const first = schemaBlocked[0]
      return {
        ok: false,
        code: first.code,
        message: `${first.message}（总管 report 身份解析 fail-closed；schemaBlocked 工作区 ${schemaBlocked.length} 个）`,
        sessionId,
        schemaBlocked,
        ...(first.migrationCommand === undefined ? {} : { migrationCommand: first.migrationCommand }),
        schemaVersion: first.schemaVersion ?? null,
        reason: 'identity-schema-blocked',
      }
    }
    const explicitTicketId = isObject(hint) && typeof hint.explicitTicketId === 'string' ? hint.explicitTicketId.trim() : ''
    // ① 显式票号：只认这一张（消歧；⛔ 找不到时不回落枚举）。
    if (explicitTicketId !== '') {
      for (const workspace of workspaces) {
        const state = await readStateOf(workspace)
        if (!isObject(state)) continue
        const ticket = isObject(state.tickets) ? state.tickets[explicitTicketId] : undefined
        if (!isObject(ticket)) continue
        const ticketManager = typeof ticket.managerSessionId === 'string' ? ticket.managerSessionId : ''
        if (ticketManager !== sessionId) {
          return { ok: false, code: 'ticket-mismatch', message: `superagent_report.ticketId=${explicitTicketId} 不属本会话 ${sessionId}（fail-closed）`, sessionId, explicitTicketId }
        }
        const eligibility = managerReportEligibilityOf({ ticket, state, sessionId })
        if (eligibility.ok !== true) {
          return { ok: false, code: eligibility.code, message: eligibility.message, sessionId, ticketId: explicitTicketId }
        }
        traceFn(`manager report identity: ${explicitTicketId} (session=${sessionId}, ws=${workspace}, explicit)`)
        return { ok: true, ticketId: explicitTicketId, sessionId, workspace, via: 'manager-ticket', verified: true, ticketExists: true }
      }
      if (schemaBlocked.length > 0) return schemaBlockedResult()
      return { ok: false, code: 'not-a-worker-session', message: `superagent_report.ticketId=${explicitTicketId} 未在候选工作区找到（fail-closed；总管只能收口本票纯交付 manager 票）`, sessionId, explicitTicketId }
    }
    // ② 枚举本会话名下的 manager 票（逐票过同一个放行判据；纯交付/在途票才候选）。
    const hits = []
    for (const workspace of workspaces) {
      const state = await readStateOf(workspace)
      if (!isObject(state) || !isObject(state.tickets)) continue
      for (const [ticketId, ticket] of Object.entries(state.tickets)) {
        if (!isObject(ticket)) continue
        if (typeof ticket.managerSessionId !== 'string' || ticket.managerSessionId !== sessionId) continue
        const eligibility = managerReportEligibilityOf({ ticket, state, sessionId })
        if (eligibility.ok !== true) continue
        hits.push({ ticketId, workspace })
      }
    }
    if (hits.length === 1) {
      const hit = hits[0]
      traceFn(`manager report identity: ${hit.ticketId} (session=${sessionId}, ws=${hit.workspace})`)
      return { ok: true, ticketId: hit.ticketId, sessionId, workspace: hit.workspace, via: 'manager-ticket', verified: true, ticketExists: true }
    }
    if (hits.length > 1) {
      return {
        ok: false,
        code: 'ambiguous-manager-ticket',
        message: `本会话 ${sessionId} 名下有 ${hits.length} 张可收口 manager 票 ⇒ 请带显式 ticketId 消歧（fail-closed）`,
        sessionId,
        candidates: hits.map((hit) => hit.ticketId),
      }
    }
    if (schemaBlocked.length > 0) return schemaBlockedResult()
    return {
      ok: false,
      code: 'not-a-worker-session',
      message: `superagent_report 总管面只能收口「本票、纯交付（非链父单/非环票）」的 route=manager 票；执行者票请由执行者报告（session=${sessionId}，fail-closed）`,
      sessionId,
    }
  }
}

/**
 * 早期版本 / 0.6.31 Ring1 [D]：per-chain 新总管建好（face 装好）后，把 **queued 的 manager 票**补派给它。
 *
 * 命中条件：ticket.route==='manager' && status==='queued' &&（`ticket.managerName === 该会话树名` 或
 * `ticket.managerSessionId === 该会话 id`）。幂等：已不是 queued 就跳过。
 *
 * 早期版本 C4：`matched>0 assigned=0` **不再只 trace**：
 *  ① 退避重试（0.5/1.5/5s，≤3 次；注入 `scheduleRetry`，命中即停；旧的单次循环在时序窗口内候选为空
 * 就直接放弃 ⇒ 真机 `matched=1 assigned=0` 票永久 queued）；
 *  ② 写 `ticket.queuedReason`（缺省时 `manager-dispatch-pending`）+ `flow.lastManagerDispatch` 判定依据；
 *  ③ `manager/dispatch-empty` 事件（审计/看板可见）+ 通知秘书（原因/重试/下一步）。
 *
 * @param {{readState?:Function, trace?:Function, traceAt?:Function, liveAgentOf?:Function,
 *   candidateWorkspaceOf?:Function, retryManagerFace?:Function, resolveMainAgent?:Function,
 *   assignManagerTicket?:Function, resolveActiveWorkspace?:Function, managerNameOf?:Function,
 *   withState?:Function, notice?:Function, appendEvent?:Function, scheduleRetry?:Function}} [deps]
 * @returns {(sessionId:string, options?:{reason?:string}) => Promise<{ok:boolean, matched:number, assigned:number, code?:string}>}
 */
export function createQueuedManagerDispatcher(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : (workspace, line) => traceFn(line)
  const liveAgentOfFn = typeof d.liveAgentOf === 'function' ? d.liveAgentOf : () => undefined
  const candidateWorkspaceOfFn = typeof d.candidateWorkspaceOf === 'function' ? d.candidateWorkspaceOf : () => undefined
  const retryManagerFace = typeof d.retryManagerFace === 'function' ? d.retryManagerFace : async () => ({ ok: false, code: 'no-retry' })
  const resolveMainAgentFn = typeof d.resolveMainAgent === 'function' ? d.resolveMainAgent : async () => undefined
  const assignManagerTicket = typeof d.assignManagerTicket === 'function' ? d.assignManagerTicket : async () => ({ ok: false, code: 'no-assigner' })
  const resolveActiveWorkspace = typeof d.resolveActiveWorkspace === 'function' ? d.resolveActiveWorkspace : () => undefined
  const managerNameOf = typeof d.managerNameOf === 'function' ? d.managerNameOf : () => ''
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const noticeFn = typeof d.notice === 'function' ? d.notice : async () => undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const scheduleRetryFn = typeof d.scheduleRetry === 'function' ? d.scheduleRetry : undefined
  const retryDelaysMs = Array.isArray(d.retryDelaysMs) && d.retryDelaysMs.length > 0 ? d.retryDelaysMs : managerRotation.MANAGER_RETRY_DELAYS_MS
  /** C4：派单空转可见化（state/event/notice 三落点；fail-soft）。 */
  const recordDispatchEmpty = async ({ workspace, sessionId: id, managerName: name, matched, results, reason }) => {
    const at = new Date().toISOString()
    const lastCodes = results.map((row) => (typeof row.code === 'string' ? row.code : '')).filter((code) => code !== '')
    const code = lastCodes.length > 0 ? lastCodes[lastCodes.length - 1] : 'no-candidate'
    const targetTickets = results.map((row) => row.ticketId).filter((ticketId) => typeof ticketId === 'string')
    try {
      if (typeof withStateFn === 'function') {
        await withStateFn(workspace, (state) => {
          for (const ticketId of targetTickets) {
            const live = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
            if (!isObject(live) || live.status !== 'queued') continue
            // 保留更具体的原因（manager-spawn-required/face-unavailable 等）；没有才写 dispatch-pending。
            if (!(typeof live.queuedReason === 'string' && live.queuedReason !== '')) live.queuedReason = managerRotation.MANAGER_QUEUE_REASONS.dispatchPending
            live.queuedAt = at
            live.updatedAt = at
            live.flow = { ...(isObject(live.flow) ? live.flow : {}), lastManagerDispatch: { at, matched, assigned: 0, code, sessionId: id, reason } }
          }
          return true
        })
      }
    } catch (error) {
      traceFn(`manager dispatch empty state record failed ${id}: ${String(error)}`)
    }
    if (typeof appendEventFn === 'function') {
      try {
        await appendEventFn(workspace, {
          kind: 'manager/dispatch-empty',
          workspace,
          sessionId: id,
          name: name || null,
          matched,
          assigned: 0,
          code,
          ticketIds: targetTickets,
          reason,
          retry: { delaysMs: retryDelaysMs, scheduled: typeof scheduleRetryFn === 'function' },
          at,
        })
      } catch { /* best-effort */ }
    }
    for (const ticketId of targetTickets) {
      const snapshot = results.find((row) => row.ticketId === ticketId)?.ticket
      if (!isObject(snapshot)) continue
      try {
        await noticeFn('needs_you', snapshot, {
          text: managerRotation.buildManagerDispatchEmptyNotice(snapshot, {
            managerName: name,
            matched,
            code,
            retries: retryDelaysMs.length,
            delaysMs: retryDelaysMs,
          }),
          // 早期环6 [误报 needs_you]：派单空转=queued/补派类状态通知（不是待裁项）。
          queueReason: managerRotation.MANAGER_QUEUE_REASONS.dispatchPending,
        })
      } catch { /* notice 永不阻断 */ }
    }
    return code
  }
  return async function dispatchQueuedManagerTicketsFor(sessionId, options = {}) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '') return { ok: false, matched: 0, assigned: 0, code: 'bad-session' }
    const reason = typeof options?.reason === 'string' && options.reason !== '' ? options.reason : 'manager-activated'
    try {
      const workspace = candidateWorkspaceOfFn(id) ?? (() => {
        try { return resolveActiveWorkspace() } catch { return undefined }
      })()
      if (typeof workspace !== 'string' || workspace === '') {
        traceFn(`manager dispatch queued skipped ${id}: no-workspace (${reason})`)
        return { ok: false, matched: 0, assigned: 0, code: 'no-workspace' }
      }
      let managerName = ''
      try { managerName = String(managerNameOf(liveAgentOfFn(id)) ?? '') } catch { managerName = '' }
      const state = await readStateFn(workspace)
      const queued = Object.values(state?.tickets ?? {}).filter((ticket) => {
        if (!ticket || typeof ticket !== 'object' || ticket.route !== 'manager' || ticket.status !== 'queued') return false
        const wanted = typeof ticket.managerName === 'string' ? ticket.managerName : ''
        if (managerName !== '' && wanted === managerName) return true
        return typeof ticket.managerSessionId === 'string' && ticket.managerSessionId === id
      })
      if (queued.length === 0) {
        traceFn(`manager dispatch queued ${id}: matched=0 (${reason})`)
        return { ok: true, matched: 0, assigned: 0 }
      }
      const face = await retryManagerFace(id, { reason })
      if (face?.ok !== true) {
        traceFn(`manager dispatch queued ${id}: matched=${queued.length} wait-face code=${face?.code ?? 'unknown'} (${reason})`)
        // C4：面未就绪也是 matched>0 assigned=0 ⇒ 同样退避重试（不重复通知：面补装的告警由补装调度负责）。
        let faceRetryScheduled = false
        if (typeof scheduleRetryFn === 'function') {
          try { faceRetryScheduled = scheduleRetryFn(id, { reason: 'dispatch-face-retry', baseReason: reason, delaysMs: retryDelaysMs }) === true } catch { faceRetryScheduled = false }
        }
        return { ok: false, matched: queued.length, assigned: 0, code: face?.code ?? 'face-unavailable', retryScheduled: faceRetryScheduled }
      }
      let assigned = 0
      const results = []
      for (const ticket of queued) {
        const originSessionId = typeof ticket.originSessionId === 'string' ? ticket.originSessionId : ''
        const leadAgent = originSessionId !== '' ? await resolveMainAgentFn(originSessionId) : undefined
        const result = await assignManagerTicket(workspace, ticket, originSessionId, leadAgent)
        const ok = result?.ok === true
        if (ok) assigned += 1
        results.push({ ticketId: ticket.id, ticket, ok, code: ok ? 'assigned' : (typeof result?.code === 'string' ? result.code : 'assign-failed') })
      }
      traceAtFn(workspace, `manager dispatch queued ${id} name=${managerName || '-'}: matched=${queued.length} assigned=${assigned} (${reason})`)
      if (assigned === 0) {
        // C4 ①③：可见化 + 事件 + 通知秘书。
        const code = await recordDispatchEmpty({ workspace, sessionId: id, managerName, matched: queued.length, results, reason })
        // C4 ②：退避重试（0.5/1.5/5s，≤3 次；命中即停）。重试由注入的 scheduler 负责。
        let retryScheduled = false
        if (typeof scheduleRetryFn === 'function') {
          try { retryScheduled = scheduleRetryFn(id, { reason: 'dispatch-retry', baseReason: reason, delaysMs: retryDelaysMs }) === true } catch { retryScheduled = false }
        }
        traceAtFn(workspace, `manager dispatch empty ${id}: matched=${queued.length} assigned=0 code=${code} retryScheduled=${retryScheduled} (${reason})`)
        return { ok: false, matched: queued.length, assigned: 0, code: 'dispatch-empty', lastCode: code, retryScheduled }
      }
      return { ok: true, matched: queued.length, assigned }
    } catch (error) {
      traceFn(`manager dispatch queued failed ${id}: ${String(error)}`)
      return { ok: false, matched: 0, assigned: 0, code: 'internal' }
    }
  }
}

/**
 * 早期版本 C4：dispatcher 退避重试调度器（0.5/1.5/5s，≤3 次；命中即停；同会话去重；unref 不阻退出）。
 *
 * `retry(sessionId, options)` 返回 dispatcher 结果；`assigned>0` 或 `matched===0`（已无 queued 票）⇒ 停止。
 *
 * @param {{retry?:Function, trace?:Function, delaysMs?:number[]}} [deps]
 * @returns {(sessionId:string, options?:{reason?:string, baseReason?:string, delaysMs?:number[]}) => boolean}
 */
export function createManagerDispatchRetryScheduler(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const retry = typeof d.retry === 'function' ? d.retry : async () => ({ ok: true, matched: 0, assigned: 0 })
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const timers = new Map()
  /** G-P2-3：进行中的 setTimeout 句柄（timer → sessionId）；卸载 cancelAll 清理。 */
  const pendingTimers = new Map()
  /** 关闭标记：cancelAll 后调度器不再接受新调度。 */
  let closed = false
  const scheduleManagerDispatchRetry = (sessionId, options = {}) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '' || closed === true) return false
    if (timers.has(id)) return false
    const delays = Array.isArray(options?.delaysMs) && options.delaysMs.length > 0
      ? options.delaysMs
      : (Array.isArray(d.delaysMs) && d.delaysMs.length > 0 ? d.delaysMs : managerRotation.MANAGER_RETRY_DELAYS_MS)
    const baseReason = typeof options?.baseReason === 'string' ? options.baseReason : ''
    timers.set(id, [])
    let index = 0
    const scheduleNext = () => {
      if (closed === true || index >= delays.length) {
        timers.delete(id)
        if (closed !== true) traceFn(`manager dispatch retry exhausted ${id} (attempts=${delays.length}${baseReason === '' ? '' : ` base=${baseReason}`})`)
        return
      }
      const delay = Number.isFinite(delays[index]) && delays[index] > 0 ? delays[index] : 500
      index += 1
      const attempt = index
      try {
        const timer = setTimeout(() => {
          pendingTimers.delete(timer)
          if (closed === true) return
          void (async () => {
            let result
            try {
              result = await retry(id, { reason: `dispatch-retry-${attempt}`, baseReason })
            } catch {
              result = undefined
            }
            if (result?.assigned > 0 || result?.matched === 0) {
              timers.delete(id)
              traceFn(`manager dispatch retry stop ${id} attempt=${attempt} assigned=${result?.assigned ?? 0} (${result?.matched === 0 ? 'no-match' : 'assigned'})`)
              return
            }
            scheduleNext()
          })()
        }, delay)
        pendingTimers.set(timer, id)
        if (typeof timer?.unref === 'function') timer.unref()
      } catch {
        timers.delete(id)
      }
    }
    scheduleNext()
    return true
  }
  /** 取消待执行重试（id 缺省 ⇒ 全部；幂等；永不抛）。 */
  const clearPending = (sessionId) => {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    let cleared = 0
    for (const [timer, owner] of [...pendingTimers.entries()]) {
      if (id !== '' && owner !== id) continue
      try { clearTimeout(timer) } catch { /* best-effort */ }
      pendingTimers.delete(timer)
      cleared += 1
    }
    if (id === '') timers.clear()
    else timers.delete(id)
    return cleared
  }
  scheduleManagerDispatchRetry.cancel = (sessionId) => clearPending(sessionId)
  scheduleManagerDispatchRetry.cancelAll = () => {
    closed = true
    return clearPending()
  }
  return scheduleManagerDispatchRetry
}
