// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 7173–7616，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { isObject } from './index-helpers.js'
import * as teams from './teams.js'
import { trace } from './trace.js'

/**
 * 早期版本：通知冷路径投递器（`notice` 目标会话不 live 时按 Session id 冷唤醒）。
 *
 * 早期版本只给 chain-driver 注入做了冷唤醒；`notice needs_you/result` 仍会 `session-missing`。
 * 这里复用 早期版本 `teams.sendToColdMember`（`ctx.subagents.sendMessage` 冷恢复）+ `resolveLiveSender`：
 * 成功 trace `notice … mode=subagents-cold`；失败结构化降级（`cold-unresolvable`/`cold-send-failed`），**永不抛**。
 *
 * @param {{ctx?: object, trace?: Function, teamsApi?: object}} [deps]
 * @returns {(input:{sessionId:string, text:string, hintSessionId?:string}) => Promise<
 *   {ok:true, mode:string} | {ok:false, code:string, message?:string}>}
 */
export function createColdNoticeSender(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const teamsApi = isObject(d.teamsApi) ? d.teamsApi : teams
  /** sender 的会话 id（header.id → session.id → id；DSH 拒收判据=sender.id===targetId）。 */
  const senderSessionIdOf = (agent) => {
    try {
      if (typeof teamsApi.sessionIdOfLiveAgent === 'function') return teamsApi.sessionIdOfLiveAgent(agent)
    } catch { /* fall through */ }
    try {
      const header = isObject(agent) ? agent.session?.header : undefined
      if (isObject(header) && typeof header.id === 'string') return header.id
      return isObject(agent) && typeof agent.id === 'string' ? agent.id : ''
    } catch {
      return ''
    }
  }
  // 早期版本 R4-B1：冷路径失败码**单一归一表**（`cold-unresolvable/cold-send-failed/
  // cold-unavailable` 保持既有码；teams 层旧码映射到它 ⇒ 3 级/6 级两套 sender 的失败码集合收敛）。
  const normalizeColdNoticeCode = (rawCode) => {
    if (rawCode === 'target-unresumable') return 'cold-unresolvable'
    if (rawCode === 'send-failed') return 'cold-send-failed'
    if (rawCode === 'teams-unavailable') return 'cold-unavailable'
    if (rawCode === 'sender-missing' || rawCode === 'target-missing') return 'cold-no-sender'
    return rawCode
  }
  return async function sendColdNotice(input = {}) {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId.trim() : ''
    const text = typeof input.text === 'string' ? input.text : ''
    if (sessionId === '' || text === '') return { ok: false, code: 'notice-cold-skip' }
    try {
      // 早期版本 R4-B1：**两条发送路径共用同一候选阶梯**（host/teams.js#coldSenderCandidatesOf
      // = 原 chain-driver 6 级）；本工厂原来是 teams.resolveLiveSender 单发（3 级）⇒ 候选/失败码两套。
      // 统一后：逐候选尝试 sendToColdMember（同树优先），全部失败按归一表返回既有码（兼容旧消费者）。
      if (typeof teamsApi.coldSenderCandidatesOf === 'function' && typeof teamsApi.sendToColdMember === 'function') {
        const hintSessionId = typeof input.hintSessionId === 'string' ? input.hintSessionId : sessionId
        const candidates = await teamsApi.coldSenderCandidatesOf({
          ctx: d.ctx,
          targetSessionId: sessionId,
          hintSessionId,
        })
        if (!Array.isArray(candidates) || candidates.length === 0) {
          traceFn(`notice cold ${sessionId}: cold-no-sender`)
          return { ok: false, code: 'cold-no-sender' }
        }
        const attempts = []
        let last = { code: 'cold-send-failed', message: '' }
        for (const candidate of candidates) {
          // 统一阶梯已排除 target；防御性再判（旧 teams seam / 注入 stub 兼容）。
          if (!isObject(candidate) || candidate.sessionId === sessionId) continue
          let result
          try {
            result = await teamsApi.sendToColdMember(d.ctx, candidate.agent, sessionId, text)
          } catch (error) {
            result = { ok: false, code: 'cold-send-failed', message: error instanceof Error ? error.message : String(error) }
          }
          if (result?.ok === true) {
            const mode = typeof result.channel === 'string' && result.channel !== '' ? result.channel : 'subagents-cold'
            traceFn(`notice cold ${sessionId}: mode=${mode} ok via=${candidate.via ?? '?'}${attempts.length > 0 ? ` (attempts=${attempts.length + 1})` : ''}`)
            return { ok: true, mode }
          }
          const code = normalizeColdNoticeCode(typeof result?.code === 'string' ? result.code : 'cold-send-failed')
          last = { code, message: typeof result?.message === 'string' ? result.message : '' }
          attempts.push({ sender: candidate.sessionId, via: candidate.via ?? null, code })
          traceFn(`notice cold ${sessionId}: attempt ${attempts.length} sender=${candidate.sessionId} via=${candidate.via ?? '?'} failed ${code}`)
        }
        traceFn(`notice cold ${sessionId}: ${last.code}${attempts.length > 0 ? ` (tried ${attempts.length} sender(s))` : ''}`)
        return { ok: false, code: last.code, message: last.message || undefined, attempts: attempts.length }
      }
      // 早期版本 Ring1 A2：sender **永不含 target**——
      // 旧实现把 live 的 hint（调用点恒传目标自身）当 sender ⇒ DSH 拒 sender.id===targetId ⇒
      // cold-unresolvable（live 目标冷通知必然失败）。hint 语义改「优先 root/lead」：resolveLiveSender
      // 收到 excludeSessionId 后，hint==target 时自动回退 root/lead → 任一 live（均非 target）。
      const sender = typeof teamsApi.resolveLiveSender === 'function'
        ? teamsApi.resolveLiveSender(d.ctx, typeof input.hintSessionId === 'string' ? input.hintSessionId : sessionId, { excludeSessionId: sessionId })
        : undefined
      if (!isObject(sender)) {
        traceFn(`notice cold ${sessionId}: cold-no-sender`)
        return { ok: false, code: 'cold-no-sender' }
      }
      // 防御性兜底（旧 teamsApi / 测试 seam 未实现 excludeSessionId）：sender===target 直接判失败，
      // 不再把注定被 DSH 拒收的自投送进 sendToColdMember（错误码沿用 no-sender ⇒ 走降级三落点）。
      if (senderSessionIdOf(sender) === sessionId) {
        traceFn(`notice cold ${sessionId}: cold-no-sender (sender==target excluded)`)
        return { ok: false, code: 'cold-no-sender', message: 'sender==target（排除自身后无可用 live sender）' }
      }
      if (typeof teamsApi.sendToColdMember !== 'function') {
        traceFn(`notice cold ${sessionId}: cold-unavailable`)
        return { ok: false, code: 'cold-unavailable' }
      }

      const result = await teamsApi.sendToColdMember(d.ctx, sender, sessionId, text)
      if (result?.ok === true) {
        const mode = typeof result.channel === 'string' && result.channel !== '' ? result.channel : 'subagents-cold'
        traceFn(`notice cold ${sessionId}: mode=${mode} ok`)
        return { ok: true, mode }
      }
      const rawCode = typeof result?.code === 'string' ? result.code : 'cold-send-failed'
      // 统一冷路径失败 code（要求：cold-unresolvable / cold-send-failed；teams 层 target-unresumable 归一）。
      const code = normalizeColdNoticeCode(rawCode)
      traceFn(`notice cold ${sessionId}: ${code}${result?.message ? ` (${result.message})` : ''}`)
      return { ok: false, code, message: typeof result?.message === 'string' ? result.message : undefined }
    } catch (error) {
      const code = 'cold-send-failed'
      traceFn(`notice cold ${sessionId}: ${code} internal ${String(error)}`)
      return { ok: false, code, message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/**
 * 早期版本 R4：**live-first** 通知发送器 —— 先直接投 live 会话
 * （`teams.injectToAgent`：任意 live 会话可投，含 root/lead），失败才回退既有冷唤醒 `coldNotice`。
 *
 * 背景（早期版本真机 3 次记录）：per-ticket 缺环通知（`per-ticket.js` 的 `d.injectSession`）只走
 * **cold-only** 可重试注入器（`createRetryInjector({ attempt: coldNotice })`），而通知目标是链
 * secretary/lead —— 通常是 **live root 会话**；冷通道 `ctx.subagents.sendMessage` 要求 target 在
 * sender 的 subagent 树内，root 不是任何人的 subagent ⇒ 4 次尝试全部 `cold-unresolvable` 后降级
 * （`.superagent/events.jsonl`：ring5@23:51:59Z / ring6@00:01:56Z / ring7@00:12:31Z 各 attempts=4）。
 * live-first 对 live 目标命中即停（1 次），冷目标/冷会话仍走原冷回退（语义不弱化）。
 *
 * 纯函数 + 注入式依赖（零 `@deepseek-ai/*`），永不抛；返回结构与 `coldNotice` 兼容。
 *
 * @param {{liveInject?:Function, coldNotice?:Function, trace?:Function}} [deps]
 *   `liveInject(sessionId,text)`（同步；如 `teams.injectToAgent`）| `coldNotice(input)`（异步；既有冷通知）
 * @returns {(input:{sessionId:string,text:string,hintSessionId?:string})=>Promise<{ok:boolean,mode?:string,code?:string,message?:string}>}
 */
export function createLiveFirstNoticeSender(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const liveInjectFn = typeof d.liveInject === 'function' ? d.liveInject : () => ({ ok: false, code: 'no-live-injector' })
  const coldNoticeFn = typeof d.coldNotice === 'function' ? d.coldNotice : async () => ({ ok: false, code: 'no-cold-notice' })
  return async function sendLiveFirstNotice(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = typeof i.sessionId === 'string' ? i.sessionId.trim() : ''
    const text = typeof i.text === 'string' ? i.text : ''
    if (sessionId === '' || text === '') return { ok: false, code: 'notice-cold-skip' }
    // ① live-first：live 目标即时命中（root/lead 也可；不进入冷通道 4 次重试）。
    try {
      const live = liveInjectFn(sessionId, text)
      if (isObject(live) && live.ok === true) {
        traceFn(`notice live-first ${sessionId}: ok mode=${typeof live.mode === 'string' ? live.mode : 'inject'}`)
        return { ok: true, mode: 'live-inject' }
      }
      if (isObject(live) && typeof live.code === 'string') traceFn(`notice live-first ${sessionId}: ${live.code} ⇒ cold fallback`)
    } catch (error) {
      traceFn(`notice live-first ${sessionId}: threw ${String(error)} ⇒ cold fallback`)
    }
    // ② 冷回退：保持既有 coldNotice 语义（code 归一/永不抛）。
    try {
      const cold = await coldNoticeFn(i)
      return isObject(cold) ? cold : { ok: false, code: 'cold-send-failed' }
    } catch (error) {
      return { ok: false, code: 'cold-send-failed', message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/**
 * 早期版本 R4-B1：**通知漏斗注入适配器（单一能力实现）** —— flow 域漏斗（INSTALLGATE 等）
 * 与 apply 域漏斗（watchdog/escalation/scope 收口等）共用同一注入能力：
 *   ① `injectOptions.primitive==='driver'` ⇒ 先走 `driver.injectOnce`（幂等/冷唤醒）；
 *   ② driver 不可用/失败 ⇒ **live-first → 冷回退**（与 lead 漏斗同能力；旧 flow 漏斗只支持 driver ⇒
 *      INSTALLGATE 目标为 live root 且 driver 解析不到时会直接失败）；
 *   ③ 无 driver 也无 live-first 原语 ⇒ 结构化 `inject-primitive-unavailable`（旧 flow 漏斗行为）。
 *
 * 两种 live-first 接法（调用点各自结果契约保留，**工厂级无共享可变捕获**，交叠调用隔离）：
 *  - `liveFirstNotice(input)`：flow 域生产实例（`createLiveFirstNoticeSender`；规则见 `早期证据目录`）；
 *  - `createLineSender(options)`：apply 域行级适配器（按调用携带 sourceMeta；保留旧 live/cold 结果字段）。
 *
 * @param {{driver?:object, liveFirstNotice?:Function, createLineSender?:Function, wakeInject?:Function,
 *   trace?:Function, traceAt?:Function}} [deps]
 * @returns {(input:object)=>Promise<object>} 注入结果
 *   `{ok, mode?, code?, delivered?, targetSessionId, wakeMode?, message?, capability?}`
 *   （R1 可观测：`message/mode/capability` 只进返回值与 trace，⛔ 不进事件/账本 schema）
 *   R4 `allowCold`（只走 `injectOptions`，⛔ state/settings 键）：wake 分支把
 *   `injectOptions.allowCold` 原样交给 `wakeInject`；缺省/false ⇒ wake 侧 **live-only**
 *   （watchdog 口径：live 失败 ⛔ cold resume）；escalation/轮次唤醒显式 `allowCold:true`。
 */
export function createNotificationFunnelInject(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const driver = d.driver
  const liveFirstNoticeFn = typeof d.liveFirstNotice === 'function' ? d.liveFirstNotice : undefined
  const createLineSenderFn = typeof d.createLineSender === 'function' ? d.createLineSender : undefined
  //  **唤醒投递原语**（可选）：`injectOptions.wake===true` 时唯一通道
  // （wake 模式禁 coldNotice/禁 driver/禁 inject 冒充；未接线 ⇒ `wake-agent-unavailable` 如实失败）。
  const wakeInjectFn = typeof d.wakeInject === 'function' ? d.wakeInject : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const traceAtFn = typeof d.traceAt === 'function' ? d.traceAt : undefined
  /**
   * R1 可观测：wake 相关 trace 按**目标工作区**路由（有 workspace 且接线 traceAt ⇒ traceAt；
   * 空 workspace / 未接线 / traceAt 抛错 ⇒ 回落全局 trace）。⛔ 不改事件/账本。
   */
  const traceWake = (workspace, line) => {
    if (typeof workspace === 'string' && workspace !== '' && traceAtFn !== undefined) {
      try { traceAtFn(workspace, line); return } catch { /* fall through to global trace */ }
    }
    traceFn(line)
  }
  /** R1 可观测：wake 结果/错误 message 单行化 + ≤200（只进返回值/trace）。 */
  const wakeMessageOf = (value) => {
    const raw = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
    return raw.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim().slice(0, 200)
  }

  /** live-first → 冷回退（两种适配形态结果归一；未接线 ⇒ undefined）。 */
  const sendLiveFirst = async (options, { text, targetSessionId, point }) => {
    if (createLineSenderFn !== undefined) {
      const liveFirstLine = createLineSenderFn(options)
      const sent = await liveFirstLine({ sessionId: targetSessionId, text, hintSessionId: targetSessionId })
      if (isObject(sent.live) && sent.live.ok === true) return { ok: true, mode: typeof sent.live.mode === 'string' ? sent.live.mode : 'agent-inject', delivered: true, targetSessionId }
      if (sent.coldThrew === true) {
        return { ok: false, code: 'notify-threw', message: String(sent.coldError), targetSessionId }
      }
      const coldResult = isObject(sent.cold) ? sent.cold : {}
      return {
        ok: coldResult.ok === true,
        mode: typeof coldResult.mode === 'string' ? coldResult.mode : 'cold',
        code: typeof coldResult.code === 'string' ? coldResult.code : null,
        delivered: coldResult.ok === true,
        targetSessionId,
      }
    }
    if (liveFirstNoticeFn !== undefined) {
      const sent = await liveFirstNoticeFn({ sessionId: targetSessionId, text, hintSessionId: targetSessionId })
      traceFn(`funnel inject ${point}: live-first ${sent?.ok === true ? `ok mode=${sent?.mode ?? 'inject'}` : `failed ${sent?.code ?? '?'}`}`)
      return {
        ok: sent?.ok === true,
        mode: typeof sent?.mode === 'string' ? sent.mode : null,
        code: typeof sent?.code === 'string' ? sent.code : null,
        delivered: sent?.ok === true,
        targetSessionId,
      }
    }
    return undefined
  }

  return async function funnelInject(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace : ''
    const point = typeof i.point === 'string' ? i.point : ''
    const key = typeof i.key === 'string' ? i.key : ''
    const text = typeof i.text === 'string' ? i.text : ''
    const targetSessionId = typeof i.targetSessionId === 'string' ? i.targetSessionId : ''
    const options = isObject(i.injectOptions) ? i.injectOptions : {}
    //  **wake 模式（L2 escalation / watchdog lead-inactive）**：
    // 只走可唤醒投递（followup/steer）；⛔ 不回退 coldNotice/ctx.subagents.sendMessage（非唤醒队列）、
    // ⛔ 不把 driver/inject 当唤醒；失败码透传（调用方按 injectedOk:false 如实记账）。非 wake 调用逐字不变。
    if (options.wake === true) {
      const wakeTarget = typeof targetSessionId === 'string' ? targetSessionId.trim() : ''
      if (wakeTarget === '') {
        return { ok: false, code: 'wake-target-not-root', delivered: false, targetSessionId: null, mode: null }
      }
      if (wakeInjectFn === undefined) {
        traceWake(workspace, `funnel inject ${point}: wake requested but wake injector not wired ⇒ wake-agent-unavailable`)
        return { ok: false, code: 'wake-agent-unavailable', delivered: false, targetSessionId: wakeTarget, mode: null }
      }
      try {
        const woke = await wakeInjectFn({ workspace, point, key, sessionId: wakeTarget, text, options })
        const w = isObject(woke) ? woke : {}
        const ok = w.ok === true
        const mode = typeof w.mode === 'string' && w.mode !== '' ? w.mode : null
        const code = ok ? null : (typeof w.code === 'string' && w.code !== '' ? w.code : 'wake-failed')
        const message = wakeMessageOf(w.message)
        const capability = typeof w.capability === 'string' && w.capability !== '' ? w.capability : ''
        if (ok !== true) {
          // R1 可观测：失败 trace 带 code/message/mode/capability（单行；写目标工作区）。
          traceWake(workspace, `funnel inject ${point}: wake failed code=${code} message=${message || '-'} mode=${mode ?? '-'} capability=${capability || '-'}`)
        }
        return {
          ok,
          mode,
          code,
          delivered: ok && w.delivered !== false,
          targetSessionId: typeof w.targetSessionId === 'string' && w.targetSessionId !== '' ? w.targetSessionId : wakeTarget,
          ...(typeof w.wakeMode === 'string' ? { wakeMode: w.wakeMode } : {}),
          // R1 可观测：message/mode/capability 原样透传（只进返回值/trace；事件/账本 schema 不变）。
          ...(message !== '' ? { message } : {}),
          ...(capability !== '' ? { capability } : {}),
        }
      } catch (error) {
        const message = wakeMessageOf(error)
        traceWake(workspace, `funnel inject ${point}: wake injector threw code=wake-threw message=${message || '-'} mode=- capability=-`)
        return { ok: false, code: 'wake-threw', message: String(error).slice(0, 200), delivered: false, targetSessionId: wakeTarget, mode: null }
      }
    }
    let driverFailure
    // ① driver 原语（链注入点既有语义：幂等键/冷唤醒/审计字段）。
    if (options.primitive === 'driver' && isObject(driver) && typeof driver.injectOnce === 'function') {
      try {
        const injected = await driver.injectOnce({
          workspace,
          point: typeof options.point === 'string' && options.point !== '' ? options.point : point,
          key,
          chainId: typeof options.chainId === 'string' ? options.chainId : '',
          ticketId: typeof options.ticketId === 'string' ? options.ticketId : '',
          targetSessionId,
          targetRole: typeof options.targetRole === 'string' ? options.targetRole : 'secretary',
          text,
          store: typeof options.store === 'string' ? options.store : 'chain',
          ...(isObject(options.audit) ? { audit: options.audit } : {}),
        })
        if (injected?.ok === true) return { ...injected, targetSessionId }
        driverFailure = { ...injected, targetSessionId }
        traceFn(`funnel inject ${point}: driver failed ${injected?.code ?? '?'} ⇒ live-first fallback`)
      } catch (error) {
        driverFailure = { ok: false, code: 'internal', message: String(error), targetSessionId }
        traceFn(`funnel inject ${point}: driver threw ${String(error)} ⇒ live-first fallback`)
      }
    }
    // ② live-first → 冷回退（R1-07：与 lead 漏斗同能力；旧 flow 漏斗只支持 driver）。
    try {
      const fallback = await sendLiveFirst(options, { text, targetSessionId, point })
      if (fallback !== undefined) return fallback
    } catch (error) {
      traceFn(`funnel inject ${point}: live-first threw ${String(error)}`)
      if (driverFailure !== undefined) return { ...driverFailure, code: driverFailure.code ?? 'inject-failed' }
      return { ok: false, code: 'inject-failed', message: String(error), targetSessionId }
    }
    // ③ 无可用原语：保留旧 flow 漏斗结构化失败码。
    if (driverFailure !== undefined) return driverFailure
    return { ok: false, code: 'inject-primitive-unavailable', targetSessionId }
  }
}

/**
 * 早期版本 R2-A1：lead/秘书定向通知**行级统一投递器**（live-first → 冷回退）。
 *
 * 底层投递原语 = 本文件 `createLiveFirstNoticeSender`（早期版本 R4 统一入口；⛔ 不再各点手写
 * `injectToAgent`→`coldNotice` 阶梯）。本函数只做**旧内联点结果形状适配**，保持调用点既有返回契约/
 * 审计字段（`mode` 仍为底层通道值 `inject`/`steer`；冷回退用 `cold.mode`；失败码按调用点旧逻辑取 `live`/`cold`）：
 *  - `live`：本行首次 live 注入的原始结果（未尝试 ⇒ undefined）；
 *  - `cold`：冷回退原始结果（未执行冷回退 ⇒ undefined）；
 *  - `coldThrew`/`coldError`：冷回退抛错留痕（旧内联点 try/catch fail-soft 的等价信息）；
 *  - `ok`/`mode`/`code`：统一投递结果（成功 mode=成功通道 mode；`code` 透传底层结果码供调用点映射）。
 *
 * **并发安全**（早期版本 R2-A1 attempt2 审阅 B1 修正）：捕获容器与底层 helper 均**每次调用新建**（旧 9 内联点
 * 全部是 per-call 局部变量）；同一实例被交叠调用（compression-delegator / longrun 可达并发）时结果互不串台。
 *
 * **空输入边界**（审阅 B3 修正）：旧 9 内联点均无「空 sessionId/空 text」跳过守卫——空目标会先试 live
 * （`teams.injectToAgent` 返回 `bad-session`）再冷回退；空 text 仍投递（teams 可投空文本）。早期版本 helper 对
 * 空输入直接 `notice-cold-skip`，故此处按旧口径显式走同一 live→cold 阶梯（⛔ 不跳过、⛔ 不改 helper 行为）。
 *
 * 永不抛（底层 helper 已 fail-soft；本包装同样）。
 *
 * @param {{liveInject?:Function, coldNotice?:Function, trace?:Function}} [deps]
 * @returns {(input:{sessionId:string,text:string,hintSessionId?:string})=>Promise<{ok:boolean,mode:string|null,code?:string,live?:object,cold?:object,coldThrew?:boolean,coldError?:unknown}>}
 */
export function createLiveFirstLineSender(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const liveInjectFn = typeof d.liveInject === 'function' ? d.liveInject : undefined
  const coldNoticeFn = typeof d.coldNotice === 'function' ? d.coldNotice : undefined

  // 早期版本 R2-A1：捕获容器**每次调用新建**（旧 9 内联点全部是 per-call 局部变量）；
  // ⛔ 工厂级共享可变捕获会串台 —— 同一实例被交叠调用（compression/longrun 可达并发）时结果互串。
  const captureOf = () => ({ live: undefined, cold: undefined, coldThrew: false, coldError: undefined })
  // live 捕获（旧内联 try/catch fail-soft：抛错记 inject-threw；缺 injector 保留既有 not-attempted 口径）。
  const liveOfCall = (capture, sessionId, text) => {
    if (liveInjectFn === undefined) {
      capture.live = { ok: false, code: 'not-attempted' }
      return capture.live
    }
    try {
      capture.live = liveInjectFn(sessionId, text)
    } catch (error) {
      capture.live = { ok: false, code: 'inject-threw', message: String(error) }
    }
    return capture.live
  }
  // 冷回退捕获（旧内联 fail-soft：抛错仅留痕 coldThrew/coldError，由调用点按旧映射转 code/reason）。
  const coldOfCall = async (capture, input) => {
    if (coldNoticeFn === undefined) return { ok: false, code: 'no-cold-notice' }
    try {
      capture.cold = await coldNoticeFn(input)
    } catch (error) {
      capture.coldThrew = true
      capture.coldError = error
      throw error
    }
    return capture.cold
  }

  return async function sendLiveFirstLine(input = {}) {
    const i = isObject(input) ? input : {}
    const capture = captureOf()
    // 旧内联点传**原始** sessionId/text（不 trim）；helper 会 trim 且空输入直接 notice-cold-skip，
    // 故空边界在此按旧内联口径显式走同一条 live→cold 阶梯（⛔ 不跳过、⛔ 不改 helper 行为）。
    const rawSessionId = typeof i.sessionId === 'string' ? i.sessionId : ''
    const text = typeof i.text === 'string' ? i.text : ''
    const emptyBoundary = rawSessionId.trim() === '' || text === ''
    let sent
    if (emptyBoundary) {
      // 旧口径：空目标先试 live（teams.injectToAgent 返回 bad-session）；空 text 仍投递（teams 可投空文本）；
      // live 失败/抛错后照常冷回退（旧内联无空值守卫）。
      const live = liveOfCall(capture, rawSessionId, text)
      if (!(isObject(live) && live.ok === true)) {
        try {
          await coldOfCall(capture, i)
        } catch { /* fail-soft：冷抛错仅留痕，结果形状由调用点旧映射 */ }
      }
      const liveOk = isObject(capture.live) && capture.live.ok === true
      sent = liveOk
        ? { ok: true, mode: typeof capture.live.mode === 'string' ? capture.live.mode : null }
        : { ok: false, ...(isObject(capture.live) && typeof capture.live.code === 'string' ? { code: capture.live.code } : {}) }
    } else {
      const send = createLiveFirstNoticeSender({
        // live 结果捕获（helper 只透传 ok/mode；旧内联契约需要底层 mode/code，故在此留底）。
        liveInject: (sessionId, line) => liveOfCall(capture, sessionId, line),
        // 冷回退结果捕获 + 抛错留痕（helper 会把冷抛错归一为 cold-send-failed；旧内联点据此各自映射）。
        coldNotice: (coldInput) => coldOfCall(capture, coldInput),
        trace: traceFn,
      })
      sent = await send(i)
    }
    const live = capture.live
    const cold = capture.cold
    const liveOk = isObject(live) && live.ok === true
    const coldOk = isObject(cold) && cold.ok === true
    const ok = liveOk || coldOk || sent?.ok === true
    const mode = liveOk
      ? (typeof live.mode === 'string' ? live.mode : null)
      : (coldOk && typeof cold.mode === 'string' ? cold.mode : (typeof sent?.mode === 'string' ? sent.mode : null))
    return {
      ok,
      mode,
      ...(typeof sent?.code === 'string' ? { code: sent.code } : {}),
      ...(isObject(live) ? { live } : {}),
      ...(isObject(cold) ? { cold } : {}),
      ...(capture.coldThrew ? { coldThrew: true, coldError: capture.coldError } : {}),
    }
  }
}
