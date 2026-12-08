// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 7618–8086，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { isObject } from './index-helpers.js'
import { rootSessionVerdictOf } from './lead-session.js'
import * as scopes from './scopes.js'
import { headerOfAgent } from './workspace-resolvers.js'

/**
 * 同一 lead 的唤醒冷却窗口（20min；复用 escalation L2 既有口径；
 * 进程内 `Map`，⛔ 不新增 settings 键 / state 字段；重启最多多一次，持久层 `notifiedAt`/升级层仍挡）。
 */
export const WAKE_LEAD_COOLDOWN_MS = 20 * 60 * 1000

/**
 * R4 失败策略：wake 失败**退避窗口**（5min；进程内 `Map`，按 lead sessionId；重启即清、⛔ 不落 state）。
 * 退避期内 `wakeLeadSession` 直接返回 `code:'wake-backoff'`（⛔ 不 resume、⛔ 不 followup）——
 * 失败后不再每 tick 重做 live followup + cold resume；调用方（watchdog）按既有 `wakeFallback`
 * 单次普通注入（不重复刷屏）。成功即清（既有 20min 成功冷却不变）。
 */
export const WAKE_LEAD_BACKOFF_MS = 5 * 60 * 1000

/** R4：写入退避的失败码（其余失败码=目标/输入类，重试无意义或由调用方冷却，不写退避）。 */
export const WAKE_LEAD_BACKOFF_CODES = Object.freeze(['wake-threw', 'wake-agent-unavailable', 'wake-resume-failed'])

/**
 *  **L2 秘书层唤醒门**（生产 `injectSecretary` 唯一实现，等价抽出具名
 * seam 以便运行态单测；⛔ 不复制第二份门逻辑、⛔ 不改行为）：
 *
 *   paused（`scopes.workspacePauseReading`）⇒ wake=false；
 *   silent/secretary-hold（`scopes.workspaceSilentReading`）⇒ wake=false；
 *   `readState` 抛错 / 不可用 ⇒ **fail-closed**（wake=false，防“读不到也唤醒”）；
 * 正常 ⇒ wake=true（防退化成“永不唤醒”）。
 *
 * 只读、永不抛；返回 `reason` 仅用于测试/trace 可读性，不进事件/state/schema。
 * @param {{readState?:Function, workspace?:string, nowMs?:number}} [input]
 * @returns {Promise<{wake:boolean, reason:'active'|'paused'|'silent'|'read-failed'|'read-unavailable', message?:string}>}
 */
export async function resolveSecretaryWakeGate(input = {}) {
  const i = isObject(input) ? input : {}
  try {
    if (typeof i.readState !== 'function') return { wake: false, reason: 'read-unavailable' }
    const doc = await i.readState(i.workspace)
    const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
    if (scopes.workspacePauseReading(doc, nowMs).paused === true) return { wake: false, reason: 'paused' }
    if (scopes.workspaceSilentReading(doc, nowMs).silent === true) return { wake: false, reason: 'silent' }
    return { wake: true, reason: 'active' }
  } catch (error) {
    return { wake: false, reason: 'read-failed', message: String(error).slice(0, 200) }
  }
}

/**
 *  **cold 唤醒目标的 lead 候选只读判定**（fail-closed）。
 *
 * 允许集（diagnostic：现盘 `scope.leadSessionId` 为权威；createdBy 只写不判）：
 *  - 显式 allow `state.scopes[].leadSessionId`（A4a：scope 唯一可变控制者；⛔ 不放松为「任意 root」）。
 *  - R1/T-20261205-676：工作区级候选链（`leadSessionCandidatesOf`）已删除 ⇒ ⛔ 不再以
 *    `state.leadSession/leadSessions`/panelTidy/顶层票链为冷唤醒证据。
 *
 * 只读；⛔ 不改 state/事件；state 不可读 / 未注入 `readState` ⇒ `undefined`（调用方 fail-closed，⛔ 不 resume）。
 * @param {{readState?:Function, workspace?:string, sessionId?:string}} [input]
 * @returns {Promise<boolean|undefined>} true=允许 / false=不在允许集 / undefined=不可证
 */
export async function leadCandidateVerdictOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = typeof i.workspace === 'string' ? i.workspace : ''
  const sessionId = typeof i.sessionId === 'string' ? i.sessionId.trim() : ''
  if (workspace === '' || sessionId === '' || typeof i.readState !== 'function') return undefined
  let doc
  try {
    doc = await i.readState(workspace)
  } catch {
    return undefined
  }
  if (!isObject(doc)) return undefined
  // state.scopes 生产形态是**数组**（历史代码按 object 取 ⇒ 整段从未命中）；两种形态都兼容。
  const scopeRows = Array.isArray(doc.scopes) ? doc.scopes : (isObject(doc.scopes) ? Object.values(doc.scopes) : [])
  for (const scope of scopeRows) {
    // A4a 权威合并：scope 的当前控制者 = leadSessionId；createdBy 只写不判（⛔ 不再作为唤醒授权）。
    if (isObject(scope) && typeof scope.leadSessionId === 'string' && scope.leadSessionId.trim() === sessionId) return true
  }
  return false
}

/**
 *  **lead 真唤醒**：
 * live 优先；无 live 且目标确为 **cold root** 时经 `sessionController.resolveAgent` 恢复后再 `followup`。
 *
 * 语义（写死）：
 *  - **live 优先（R1 行为逐字保留）**：`ctx.get('agents').get(sessionId)` 有 live agent ⇒ 先验 root
 *    （`lead-session.js#rootSessionVerdictOf`：无 parentSession / 非 subagent / depth 0 / cwd 属本工作区 /
 *    preset 可用时匹配）⇒ `teams.wakeAgent`（followup → steer；⛔ 不调用 inject、不把 inject 当成功）；
 *  - **cold（W2b）**：无 live 且 `ctx.get('sessionController')` 可用（capability probe）⇒ 先**只读**验
 *    root/归属（`readColdHeader`＝`readSessionSnapshot`：session 日志首帧 header + projcache preset/subagent
 * 投影；归档/账本 manager·worker 排除）⇒ `controller.resolveAgent(sessionId)` 恢复（宿主 `resumes/claims`
 * 并发去重；UI 抢写 ⇒ `session/writer-held`）⇒ **恢复后必须再 wakeAgent（followup）才起 turn**
 *    （resume 不自动起 turn）⇒ 成功追加 `wakeMode:'cold-resume'`；
 *  - **cold 成员硬门（D2-11①）**：cold 目标还须在 `scope.leadSessionId` 内（`leadCandidateVerdictOf` 只读判定；
 * 内（`leadCandidateVerdictOf` 只读判定）；探针未接线/不可读 ⇒ `wake-agent-unavailable`，不在集 ⇒
 *    `wake-target-not-root`（reason=`not-lead-candidate`），两者均 ⛔ 不 resume；
 *  - **live 失败回退 cold（0.6.75 wake 修复）**：live 分支 `wakeAgent` 返回失败/抛错 ⇒ **不直接返回**，
 *    对同 id 的 root/lead 候选继续走**既有 cold 路径**（同一实现；⛔ 不复制第二套唤醒）；
 *    cold 成功 ⇒ 返回既有 cold 成功形状（覆盖 liveFailure）；cold 不可用/被硬门拒绝/恢复或投递失败 ⇒
 *    **优先如实返回 live 原码/message**（⛔ 新增字段、⛔ 伪造 `ok:true`）；
 *    live/cold 失败 trace 均带 `message`（单行/≤200；⛔ 不含注入正文/用户原话）；
 *  - **capability probe**：controller 缺失/不可用、cold 探针未接线、归档/账本不可得 ⇒ `wake-agent-unavailable`
 * 如实降级（⛔ 不崩、⛔ 不退回 inject 冒充、⛔ 不把 coldNotice/sendMessage 当冷唤醒）；
 *  - **root/归属不可证 ⇒ `wake-target-not-root`（⛔ 不 resume）**；controller 恢复失败 ⇒ `wake-resume-failed`
 *    （保留 `resumeError` 宿主错误码；writer-held/not-found/gateway-internal 有界，不立即重试刷屏）；
 *  - **per-lead 幂等/限频**：进程内 `inFlight` 以 lead sessionId 为键（live/cold 共用；跨工作区共享）
 *    + 成功后的 20min 冷却；失败不写冷却（下一轮按既有告警冷却/升级层节奏重试）；
 *  - 失败如实：`wake-agent-unavailable` / `wake-target-not-root` / `wake-method-unavailable` /
 *    `wake-resume-failed` / `wake-threw`（+ `wake-in-flight` / `wake-cooldown` 抑制码），
 *    **⛔ 任何失败都不得伪造 `ok:true`**；
 *  - ⛔ 不改事件 schema/state/L1–L3 语义；失败时调用方（L2/watchdog）按既有账本如实记 `injectedOk:false`。
 *
 * @param {{getLiveAgent?:Function, getAgentController?:Function, readColdHeader?:Function,
 *   isArchived?:Function, isManagerOrWorker?:Function, isLeadCandidate?:Function, wakeAgent?:Function,
 *   now?:Function, trace?:Function, traceAt?:Function}} [deps]
 * @returns {(input:{workspace?:string, sessionId:string, text:string, point?:string, key?:string,
 *   meta?:{chainId?:string, ticketId?:string, kind?:string}})=>Promise<{ok:boolean, code:string,
 *   mode?:string|null, wakeMode?:string, delivered?:boolean, targetSessionId?:string|null,
 *   agentStatus?:string, reason?:string, resumeError?:string, message?:string}>}
 */
export function createWakeLeadSession(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const getLiveAgentFn = typeof d.getLiveAgent === 'function' ? d.getLiveAgent : () => undefined
  //  cold 恢复通道（可选；缺失只影响 cold，live 行为零变化）。
  const getAgentControllerFn = typeof d.getAgentController === 'function' ? d.getAgentController : () => undefined
  const readColdHeaderFn = typeof d.readColdHeader === 'function' ? d.readColdHeader : undefined
  const isArchivedFn = typeof d.isArchived === 'function' ? d.isArchived : undefined
  const isManagerOrWorkerFn = typeof d.isManagerOrWorker === 'function' ? d.isManagerOrWorker : undefined
  //  cold 成员硬门探针（可选；缺失 ⇒ cold fail-closed，live 行为零变化）。
  const isLeadCandidateFn = typeof d.isLeadCandidate === 'function' ? d.isLeadCandidate : undefined
  const wakeAgentFn = typeof d.wakeAgent === 'function' ? d.wakeAgent : () => ({ ok: false, code: 'wake-method-unavailable' })
  const nowFn = typeof d.now === 'function' ? d.now : () => Date.now()
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : undefined
  /**
   * R1 可观测：wake 相关 trace 按**目标工作区**路由（有 workspace 且接线 traceAt ⇒ traceAt；
   * 空 workspace / 未接线 / traceAt 抛错 ⇒ 回落全局 trace）。⛔ 不改事件/账本 schema。
   */
  const traceWake = (workspace, line) => {
    if (typeof workspace === 'string' && workspace !== '' && traceAtFn !== undefined) {
      try { traceAtFn(workspace, line); return } catch { /* fall through to global trace */ }
    }
    traceFn(line)
  }
  /** lead sessionId → 冷却截止毫秒（per-lead；跨工作区共享；live/cold 同一把锁）。 */
  const cooldownUntil = new Map()
  /** R4 失败退避：lead sessionId → 退避截止毫秒（进程内；成功即清；⛔ 不落 state）。 */
  const backoffUntil = new Map()
  /** 在途 lead sessionId 集合（并发 scan/selfCheck 同轮单飞；live/cold 共用）。 */
  const inFlight = new Set()
  /** 安全文本归一（局部；不污染模块级）。 */
  const textOfSafe = (value) => (typeof value === 'string' ? value.trim() : '')
  /**
   *  trace/结果 message 归一（0.6.75 wake 修复：wake 失败可见）：单行化 + ≤200。
   *  只接错误对象/宿主错误串（⛔ 不含注入正文/用户原话）。
   */
  const messageOfSafe = (value) => {
    const raw = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
    return raw.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200)
  }
  /** live / 恢复后 agent 的 root 校验（与 R1 完全同口径）。 */
  const rootVerdictOfAgent = (agent, workspace) => {
    const header = headerOfAgent(agent)
    return rootSessionVerdictOf({
      cwd: header.cwd,
      parentSession: header.parentSession,
      origin: header.origin,
      delegationDepth: header.delegationDepth,
      agentPreset: header.agentPreset,
    }, { workspace })
  }
  /**
   *  controller 能力探测（web/headless/CLI 部署面差异）。
   * 缺失/不可用 ⇒ cold 降级 `wake-agent-unavailable`（⛔ 不崩、⛔ 退回 inject）。
   */
  const controllerProbeOf = () => {
    let controller
    try {
      controller = getAgentControllerFn()
    } catch (error) {
      return { ok: false, reason: 'session-controller-threw', message: String(error).slice(0, 200) }
    }
    if (!isObject(controller)) return { ok: false, reason: 'session-controller-missing' }
    if (typeof controller.resolveAgent !== 'function') return { ok: false, reason: 'session-controller-unusable' }
    return { ok: true, controller }
  }
  /**
   *  cold 目标**只读**验 root/归属（fail-closed：任一不可证 ⇒ 不 resume）。
   * 证据＝session 日志首帧 header（无 parentSession / origin≠subagent / delegationDepth=0 / cwd）
   * + projcache（preset 当前值 / subagent 投影）+ 归档集合 + 账本 manager·worker 集合。
   * @returns {Promise<{ok:boolean, code?:string, reason?:string}>}
   */
  async function coldTargetVerdictOf({ workspace, sessionId }) {
    // 归属校验必须有工作区（cwd 匹配）；空 ⇒ 不能证明归属 ⇒ 不 resume。
    if (workspace === '') return { ok: false, reason: 'no-workspace' }
    if (readColdHeaderFn === undefined) return { ok: false, code: 'wake-agent-unavailable', reason: 'cold-header-probe-unwired' }
    let snapshot
    try {
      snapshot = await readColdHeaderFn(sessionId)
    } catch {
      snapshot = { ok: false, code: 'snapshot-threw' }
    }
    if (!isObject(snapshot) || snapshot.ok !== true) {
      // 无法证明是 root（无日志/坏帧/不存在的会话）⇒ 按非 root 处理，⛔ 不 resume。
      return { ok: false, reason: `snapshot-${textOfSafe(snapshot?.code) || 'unreadable'}` }
    }
    if (snapshot.subagent === true) return { ok: false, reason: 'subagent-projection' }
    const header = isObject(snapshot.header) ? snapshot.header : {}
    const verdict = rootSessionVerdictOf({
      cwd: textOfSafe(header.cwd) || textOfSafe(snapshot.cwd),
      parentSession: header.parentSession,
      origin: header.origin,
      delegationDepth: header.delegationDepth,
      agentPreset: textOfSafe(snapshot.agentPreset),
    }, { workspace })
    if (verdict.ok !== true) {
      return { ok: false, reason: textOfSafe(verdict.reason) || textOfSafe(verdict.code) || 'not-root' }
    }
    // 与既有 resolver 同一口径（`lead-session.js` 冷校验）再排除执行者前缀会话。
    if (sessionId.startsWith('worker-')) return { ok: false, reason: 'worker-session-id' }
    // 归档：resume 是宿主写路径，不能把「不可得」当「未归档」（fail-closed）；被归档 ⇒ 非有效 root。
    if (isArchivedFn === undefined) return { ok: false, code: 'wake-agent-unavailable', reason: 'archive-probe-unwired' }
    let archived
    try {
      archived = isArchivedFn(sessionId)
    } catch {
      archived = undefined
    }
    if (archived === undefined) return { ok: false, code: 'wake-agent-unavailable', reason: 'archive-unavailable' }
    if (archived === true) return { ok: false, reason: 'session-archived' }
    // 账本 manager/worker：读不到 ⇒ 不能证明不是总管/执行者 ⇒ 不 resume。
    if (isManagerOrWorkerFn === undefined) return { ok: false, code: 'wake-agent-unavailable', reason: 'ledger-probe-unwired' }
    let excluded
    try {
      excluded = await isManagerOrWorkerFn({ workspace, sessionId })
    } catch {
      excluded = undefined
    }
    if (excluded === undefined) return { ok: false, code: 'wake-agent-unavailable', reason: 'ledger-unreadable' }
    if (excluded === true) return { ok: false, reason: 'ledger-manager-or-worker' }
    //  cold 成员硬门：目标须是 `scope.leadSessionId`（R1/T-20261205-676：工作区级 lead 候选链已删除）；
    if (isLeadCandidateFn === undefined) return { ok: false, code: 'wake-agent-unavailable', reason: 'lead-candidate-probe-unwired' }
    let leadCandidate
    try {
      leadCandidate = await isLeadCandidateFn({ workspace, sessionId })
    } catch {
      leadCandidate = undefined
    }
    if (leadCandidate === undefined) return { ok: false, code: 'wake-agent-unavailable', reason: 'lead-candidate-unreadable' }
    if (leadCandidate !== true) return { ok: false, reason: 'not-lead-candidate' }
    return { ok: true, header }
  }
  return async function wakeLeadSession(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = typeof i.sessionId === 'string' ? i.sessionId.trim() : ''
    const workspace = typeof i.workspace === 'string' ? i.workspace : ''
    const text = typeof i.text === 'string' ? i.text : ''
    const point = typeof i.point === 'string' ? i.point : ''
    const meta = isObject(i.meta) ? i.meta : undefined
    if (sessionId === '' || text === '') {
      return { ok: false, code: 'wake-invalid-input', mode: null, delivered: false, targetSessionId: sessionId === '' ? null : sessionId }
    }
    if (inFlight.has(sessionId)) {
      return { ok: false, code: 'wake-in-flight', mode: null, delivered: false, targetSessionId: sessionId }
    }
    const now = nowFn()
    const until = cooldownUntil.get(sessionId)
    if (typeof until === 'number' && now < until) {
      return { ok: false, code: 'wake-cooldown', mode: null, delivered: false, targetSessionId: sessionId, cooldownUntil: new Date(until).toISOString() }
    }
    // R4 失败退避（5min）：退避内**⛔ 不 resume、⛔ 不 followup**，直接如实返回 wake-backoff
    // （调用方按既有 wakeFallback 单次普通注入；trace 可见，⛔ 静默丢）。
    const backoff = backoffUntil.get(sessionId)
    if (typeof backoff === 'number' && now < backoff) {
      const untilIso = new Date(backoff).toISOString()
      traceWake(workspace, `wakeLeadSession backoff ${sessionId}: code=wake-backoff until=${untilIso} point=${point}`)
      return { ok: false, code: 'wake-backoff', mode: null, delivered: false, targetSessionId: sessionId, backoffUntil: untilIso }
    }
    inFlight.add(sessionId)
    // R4 allowCold 策略（工厂缺省=**允许** cold 回退，保持 F1/既有直调语义；生产调用面显式声明）：
    //  - watchdog 注入适配器（`index.js#...injectToSession` ⇒ `createNotificationFunnelInject`）缺省
    //    `allowCold!==true` ⇒ **live-only**：live 失败/无 live ⇒ ⛔ resume（不拉起大会话），如实返回；
    //  - escalation（L2 `injectSecretary`）与轮次唤醒（`context-attribution`）显式 `allowCold:true`
    //    ⇒ live 失败时允许 `resolveAgent` 冷恢复后再 followup（既有 live→cold 回退语义保留）。
    //  - 退避期内（上方）既不 resume 也不 followup。
    const allowCold = i.allowCold !== false
    /**
     * R4 失败退避结算（**唯一出口包装**）：成功 ⇒ 清退避（既有 20min 成功冷却照常写）；
     * 三类失败码（`wake-threw`/`wake-agent-unavailable`/`wake-resume-failed`）⇒ 写 5min 退避。
     * `wake-target-not-root`/`wake-invalid-input`/`wake-cooldown`/`wake-in-flight` 不写退避（非短暂故障）。
     */
    const finish = (result) => {
      const r = isObject(result) ? result : {}
      if (r.ok === true) {
        backoffUntil.delete(sessionId)
        return result
      }
      const code = textOfSafe(r.code)
      if (WAKE_LEAD_BACKOFF_CODES.includes(code)) {
        backoffUntil.set(sessionId, nowFn() + WAKE_LEAD_BACKOFF_MS)
      }
      return result
    }
    try {
      let agent
      try {
        agent = await Promise.resolve(getLiveAgentFn(sessionId))
      } catch {
        agent = undefined
      }
      // ---- live 路径（R1 行为逐字保留；0.6.75 wake 修复：失败 ⇒ liveFailure，不直接返回，继续走紧接的既有 cold 块）----
      let liveFailure
      if (isObject(agent)) {
        const verdict = rootVerdictOfAgent(agent, workspace)
        if (verdict.ok !== true) {
          traceWake(workspace, `wakeLeadSession skip ${sessionId}: wake-target-not-root code=${verdict.code} reason=${verdict.reason ?? '-'} point=${point}`)
          return finish({
            ok: false,
            code: 'wake-target-not-root',
            mode: null,
            delivered: false,
            targetSessionId: sessionId,
            reason: verdict.reason ?? verdict.code,
          })
        }
        let woke
        try {
          woke = await wakeAgentFn(agent, text, meta)
        } catch (error) {
          // 宿主 wake 抛错 ⇒ 与失败返回同口径（code=wake-threw）；⛔ 直接返回（继续既有 cold 路径）。
          const message = messageOfSafe(error)
          traceWake(workspace, `wakeLeadSession live failed ${sessionId}: code=wake-threw message=${message || '-'} point=${point}`)
          liveFailure = {
            ok: false,
            code: 'wake-threw',
            mode: null,
            delivered: false,
            targetSessionId: sessionId,
            ...(message !== '' ? { message } : {}),
          }
        }
        if (liveFailure === undefined) {
          const w = isObject(woke) ? woke : {}
          if (w.ok === true) {
            const mode = typeof w.mode === 'string' && w.mode !== '' ? w.mode : 'followup'
            const agentStatus = typeof w.status === 'string' ? w.status : ''
            cooldownUntil.set(sessionId, nowFn() + WAKE_LEAD_COOLDOWN_MS)
            traceWake(workspace, `wakeLeadSession ok ${sessionId}: mode=${mode} status=${agentStatus || '?'} point=${point} cooldown=20min`)
            return finish({ ok: true, code: 'woke', mode, delivered: true, targetSessionId: sessionId, agentStatus })
          }
          const code = typeof w.code === 'string' && w.code !== '' ? w.code : 'wake-threw'
          const message = messageOfSafe(w.message)
          traceWake(workspace, `wakeLeadSession live failed ${sessionId}: code=${code} message=${message || '-'} point=${point}`)
          liveFailure = {
            ok: false,
            code,
            mode: typeof w.mode === 'string' ? w.mode : null,
            delivered: false,
            targetSessionId: sessionId,
            ...(message !== '' ? { message } : {}),
          }
        }
      }
      /** cold 失败如实返回：live 已失败 ⇒ 优先返回 live 原码/message（覆盖 cold 失败形状；⛔ 新增字段/伪造成功）。 */
      const coldFailureOf = (failure) => (liveFailure !== undefined ? liveFailure : failure)
      // R4 allowCold：工厂缺省允许 cold（F1 既有语义），`allowCold:false` ⇒ **live-only**：
      // live 失败/无 live 会话 ⇒ ⛔ controller.resolveAgent（不拉起大会话），如实返回 live 原码。
      // watchdog 注入适配器缺省即 live-only；escalation/轮次唤醒显式 `allowCold:true`。
      if (allowCold !== true) {
        if (liveFailure !== undefined) {
          traceWake(workspace, `wakeLeadSession live-only skip cold ${sessionId}: code=${liveFailure.code} message=${liveFailure.message || '-'} point=${point}`)
          return finish(liveFailure)
        }
        traceWake(workspace, `wakeLeadSession live-only skip cold ${sessionId}: code=wake-agent-unavailable reason=not-live point=${point}`)
        return finish({ ok: false, code: 'wake-agent-unavailable', mode: null, delivered: false, targetSessionId: sessionId, capability: 'live', reason: 'live-only' })
      }
      // ---- cold 路径（W2b；live 失败时继续走同一既有实现，⛔ 不复制第二套唤醒）----
      const probe = controllerProbeOf()
      if (probe.ok !== true) {
        const message = messageOfSafe(probe.message)
        traceWake(workspace, `wakeLeadSession cold unavailable ${sessionId}: ${probe.reason} message=${message || '-'} point=${point}`)
        return finish(coldFailureOf({ ok: false, code: 'wake-agent-unavailable', mode: null, delivered: false, targetSessionId: sessionId, capability: 'cold', reason: probe.reason }))
      }
      const target = await coldTargetVerdictOf({ workspace, sessionId })
      if (target.ok !== true) {
        const code = target.code ?? 'wake-target-not-root'
        traceWake(workspace, `wakeLeadSession cold skip ${sessionId}: ${target.reason} point=${point}`)
        return finish(coldFailureOf({ ok: false, code, mode: null, delivered: false, targetSessionId: sessionId, capability: 'cold', reason: target.reason }))
      }
      // 恢复（controller 自身 `resumes/claims` 去重；UI 抢写 ⇒ session/writer-held）。
      let resolved
      try {
        resolved = await probe.controller.resolveAgent(sessionId)
      } catch (error) {
        const message = messageOfSafe(error)
        traceWake(workspace, `wakeLeadSession cold resume threw ${sessionId}: ${message || '-'} point=${point}`)
        return finish(coldFailureOf({ ok: false, code: 'wake-resume-failed', mode: null, delivered: false, targetSessionId: sessionId, capability: 'cold', resumeError: 'resolve-threw', ...(message !== '' ? { message } : {}) }))
      }
      const resumeError = isObject(resolved) && isObject(resolved.error) ? resolved.error : undefined
      const resumedAgent = isObject(resolved) && isObject(resolved.agent) ? resolved.agent : undefined
      if (!isObject(resumedAgent)) {
        const resumeCode = resumeError !== undefined
          ? (typeof resumeError.code === 'string' && resumeError.code !== '' ? resumeError.code : 'session-error')
          : 'no-agent'
        // 宿主 subagent 所有权栅栏：该会话由子代理路由持有 ⇒ 非 root，⛔ 不投递、⛔ 不再 resume。
        if (resumeCode === 'session/agent-busy') {
          traceWake(workspace, `wakeLeadSession cold skip ${sessionId}: subagent-owned point=${point}`)
          return finish(coldFailureOf({ ok: false, code: 'wake-target-not-root', mode: null, delivered: false, targetSessionId: sessionId, capability: 'cold', reason: 'subagent-owned', resumeError: resumeCode }))
        }
        const message = messageOfSafe(resumeError !== undefined ? resumeError.message : undefined)
        traceWake(workspace, `wakeLeadSession cold resume failed ${sessionId}: ${resumeCode} message=${message || '-'} point=${point}`)
        return finish(coldFailureOf({
          ok: false,
          code: 'wake-resume-failed',
          mode: null,
          delivered: false,
          targetSessionId: sessionId,
          capability: 'cold',
          resumeError: resumeCode,
          ...(message !== '' ? { message } : {}),
        }))
      }
      // 恢复后再验 root（防御：预检快照与真实 agent header 不一致 / 同 id 不同会话）——已恢复但 ⛔ 不投递。
      const postVerdict = rootVerdictOfAgent(resumedAgent, workspace)
      if (postVerdict.ok !== true) {
        traceWake(workspace, `wakeLeadSession cold post-resume skip ${sessionId}: ${postVerdict.reason ?? postVerdict.code} point=${point}`)
        return finish(coldFailureOf({ ok: false, code: 'wake-target-not-root', mode: null, delivered: false, targetSessionId: sessionId, capability: 'cold', resumed: true, reason: `post-resume-${postVerdict.reason ?? postVerdict.code}` }))
      }
      const resumedId = textOfSafe(headerOfAgent(resumedAgent).id)
      if (resumedId !== '' && resumedId !== sessionId) {
        traceWake(workspace, `wakeLeadSession cold post-resume id mismatch ${sessionId} => ${resumedId} point=${point}`)
        return finish(coldFailureOf({ ok: false, code: 'wake-target-not-root', mode: null, delivered: false, targetSessionId: sessionId, capability: 'cold', resumed: true, reason: 'post-resume-id-mismatch' }))
      }
      // **恢复后必须再 followup 才起 turn**（resume/initialize 不自动起 turn）。
      let woke
      try {
        woke = await wakeAgentFn(resumedAgent, text, meta)
      } catch (error) {
        woke = { ok: false, code: 'wake-threw', message: String(error) }
      }
      const w = isObject(woke) ? woke : {}
      if (w.ok !== true) {
        const code = typeof w.code === 'string' && w.code !== '' ? w.code : 'wake-threw'
        const message = messageOfSafe(w.message)
        traceWake(workspace, `wakeLeadSession cold failed ${sessionId}: ${code} message=${message || '-'} point=${point}`)
        return finish(coldFailureOf({
          ok: false,
          code,
          mode: typeof w.mode === 'string' ? w.mode : null,
          delivered: false,
          targetSessionId: sessionId,
          capability: 'cold',
          resumed: true,
          ...(message !== '' ? { message } : {}),
        }))
      }
      const mode = typeof w.mode === 'string' && w.mode !== '' ? w.mode : 'followup'
      const agentStatus = typeof w.status === 'string' ? w.status : ''
      cooldownUntil.set(sessionId, nowFn() + WAKE_LEAD_COOLDOWN_MS)
      traceWake(workspace, `wakeLeadSession cold ok ${sessionId}: mode=${mode} wakeMode=cold-resume status=${agentStatus || '?'} point=${point} cooldown=20min`)
      return finish({ ok: true, code: 'woke', mode, wakeMode: 'cold-resume', delivered: true, targetSessionId: sessionId, agentStatus })
    } catch (error) {
      const message = messageOfSafe(error)
      traceWake(workspace, `wakeLeadSession threw ${sessionId}: ${message || '-'} point=${point}`)
      return finish({ ok: false, code: 'wake-threw', mode: null, delivered: false, targetSessionId: sessionId, ...(message !== '' ? { message } : {}) })
    } finally {
      inFlight.delete(sessionId)
    }
  }
}
