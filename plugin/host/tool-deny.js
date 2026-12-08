/**
 * tool-deny.js — 工具面 **restrict deny** 的共享实现（早期版本 R4 G8 提取；零 `@deepseek-ai/*` import）。
 *
 * 背景：宿主的 `tools.restrict({deny})` 只做**可见性收窄**、不注册/注销工具；契约（ASAR 已核实，
 * `dsh-tools/lib/index.js:453-467`）：作用在 scoped ctx（`agent.ctx`），名字必须属于
 * `view(scope).restrictableNames`，否则**整批抛错**。⇒ 调用前必须先用 restrictableNames 过滤。
 *
 * 本模块把「先判 view(agent).restrictableNames 再 tools.restrict({deny})」抽成单一实现，
 * 供两处复用（避免多套实现漂移）：
 *  - `host/session-face.js#installFaceToolDeny`（早期版本 D4 秘书/总管面 deny `ask_user_question`）；
 *  - `host/decorate.js#installAuditRestriction`（早期版本 R4 G8 审核 AI 会话只读 deny 白名单）。
 *
 * 口径（与 早期版本 D4 先例一致）：
 *  - fail-soft：服务缺失/名字不可 restrict/调用抛错 ⇒ 返回结构化 report，**永不抛**、不阻断会话面；
 *  - **注册数不变**：restrict 不注册/不注销工具；
 *  - 返回的 disposer 由调用方决定挂到哪（会话面 disposers / agentCtx.effect）。
 */

const isObject = (value) => value !== null && typeof value === 'object'

/**
 * 从候选名字里挑出当前可被 `tools.restrict` 命名的那些（fail-soft，永不抛）。
 *
 * 优先 `tools.view(agent).restrictableNames`；不可用时退回 `tools.get(name, agent)`；
 * 两者都不可用 ⇒ 返回 []（宁可不下发 restrict，也不触发宿主"未知名整批抛错"）。
 *
 * @param {{agentCtx?:object, agent?:object, candidates?:string[]}} [input]
 * @returns {string[]} 可安全传给 restrict 的名字（保持入参顺序、去重）
 */
export function resolveRestrictableNames({ agentCtx, agent, candidates } = {}) {
  const wanted = (Array.isArray(candidates) ? candidates : [])
    .filter((name) => typeof name === 'string' && name !== '')
  const unique = [...new Set(wanted)]
  if (unique.length === 0) return []
  const ctx = isObject(agentCtx) ? agentCtx : undefined
  const tools = ctx !== undefined ? ctx.tools : undefined
  if (tools === undefined || tools === null) return []
  const scope = agent ?? agentCtx
  let known
  try {
    if (typeof tools.view === 'function') {
      const view = tools.view(scope)
      const names = view?.restrictableNames
      if (names instanceof Set) known = names
      else if (names !== null && names !== undefined && typeof names[Symbol.iterator] === 'function') known = new Set(names)
    }
  } catch {
    known = undefined
  }
  const out = []
  for (const name of unique) {
    if (known !== undefined) {
      if (known.has(name)) out.push(name)
      continue
    }
    if (typeof tools.get === 'function') {
      try { if (tools.get(name, scope) !== undefined) out.push(name) } catch { /* 当作不可用 */ }
    }
  }
  return out
}

/**
 * 安装工具面 deny 收窄（fail-soft；restrict 不注册工具 ⇒ 注册计数不变）。
 *
 * @param {{agentCtx?:object, agent?:object, disposers?:Function[], deny?:string[],
 *   wrapEffect?:boolean, effectTag?:string}} [input]
 *   - `agentCtx`：scoped ctx（= agent.ctx；必填，缺失 ⇒ restrict-unavailable）；
 *   - `agent`：live agent（`view(scope)` 的 scope key，默认等于 agentCtx 的兜底）；
 *   - `disposers`：撤销函数收集数组（可选；wrapEffect=true 时收 effect 返回的 disposer）；
 *   - `deny`：候选 deny 名单（`resolveRestrictableNames` 过滤后实际下发）；
 *   - `wrapEffect`：true ⇒ 用 `agentCtx.effect(() => tools.restrict(...), tag)` 包一层（会话面先例）；
 *   - `effectTag`：effect 标签（trace 可读）。
 * @returns {{ok:boolean, code:string, denied:string[], skipped?:string[], message?:string}}
 */
export function installToolDeny({ agentCtx, agent, disposers, deny, wrapEffect = false, effectTag = 'superagent.tool-deny' } = {}) {
  const report = { ok: false, code: 'not-attempted', denied: [] }
  const ctx = isObject(agentCtx) ? agentCtx : undefined
  const tools = ctx !== undefined ? ctx.tools : undefined
  if (tools === undefined || tools === null || typeof tools.restrict !== 'function') {
    report.code = 'restrict-unavailable'
    return report
  }
  const candidates = (Array.isArray(deny) ? deny : []).filter((name) => typeof name === 'string' && name !== '')
  if (candidates.length === 0) {
    report.code = 'empty-deny'
    return report
  }
  const denied = resolveRestrictableNames({ agentCtx: ctx, agent, candidates })
  const skipped = candidates.filter((name) => !denied.includes(name))
  if (skipped.length > 0) report.skipped = skipped
  if (denied.length === 0) {
    // 名字一个都不可 restrict（插件未装/版本不支持/未注册）⇒ 跳过（fail-soft，⛔ 不裸调用）。
    report.code = 'not-restrictable'
    return report
  }
  try {
    const dispose = (wrapEffect === true && typeof ctx.effect === 'function')
      ? ctx.effect(() => tools.restrict({ deny: denied }), effectTag)
      : tools.restrict({ deny: denied })
    if (typeof dispose === 'function' && Array.isArray(disposers)) disposers.push(dispose)
    report.ok = true
    report.code = 'denied'
    report.denied = [...denied]
  } catch (error) {
    report.code = 'restrict-failed'
    report.message = error instanceof Error ? error.message : String(error)
  }
  return report
}
