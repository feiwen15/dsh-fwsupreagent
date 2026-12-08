// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 11529–12010，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { isObject } from './index-helpers.js'
import * as statusNorm from './status-normalize.js'
import * as teams from './teams.js'
import { WAKE_LEAD_COOLDOWN_MS } from './wake-lead.js'
import { workspaceKeyOf } from './workspace-root.js'

/**
 * 冷总管唤醒执行体（**只做 cold 路径**；live 注入由调用方保留）。
 *
 * 冷解析顺序（失败全程不抛）：
 *  1) **按名解析（限同工作区/同链候选）**：有总管名时经 `teams.managerCandidates`（同工作区注册表
 *     + 当前子代理树）解析目标会话 id；候选先按 `candidateWorkspaceOf`（同工作区，不可判定 fail-open）
 *     与 `chain.ownerSessionId`（同链：链创建时写入的用户侧锚点，可解析且 live 时只扫其所在树根）收窄；
 *     ⛔ 不按 `chain.managers[].sessionId` 硬过滤——按名解析正是给「登记 id 陈旧」兜底，新 id 还没
 *     写回链账本，按 id 交集会排除唯一正确候选。登记 id 陈旧而树里同名会话已换 id 时，仅本次投递
 *     改用解析结果（不改账本）；
 *  2) **冷投递**：sender 取 `teams.coldSenderCandidatesOf`（优先「目标所在树的根」，避免跨树
 *     `sendMessage` 被宿主判 not-a-member）；阶梯不可用回退既有 `resolveLiveSender`（排目标自身）；
 *  3) **唤醒后重试**：首次投递失败 ⇒ `sessionController.resolveAgent`（**宿主契约 `{agent, error}`**）
 *     唤醒该会话后重投**一次**（唤醒失败也重投一次，避免把「宿主未接线」误判成不可唤醒）。
 *     **仅 `agent` 为对象且 `error` 缺省才算真 woke（置冷却）**；`error`（如 `session/agent-busy`
 *     ＝子代理所有权栅栏）原样透传 `code/message`、不算 woke、不置冷却；
 *  4) 仍失败才返回 `{ok:false, code, attempted, attemptError}`：`attempted` 逐次记录
 *     `{attempt, step, targetSessionId, senderSessionId, via, ok, code/mode, message?}`；
 *     `attemptError` = 末次失败码/消息 + 唤醒结论（wakeOk/wakeCode）。
 *
 * 调用方（resume 循环）据此写 lost 行与既有 `resume/redispatch` 事件；⛔ 不改事件 kind/state schema。
 * 诊断行只带会话 id/代号/失败码，不含消息正文与本机路径。
 *
 * @param {{ctx?:object, teamsApi?:object, trace?:Function, archivedSessionIdsOf?:Function,
 *   getAgentController?:Function, candidateWorkspaceOf?:Function, chainOwnerOf?:Function,
 *   now?:Function, wakeCooldownMs?:number}} [deps]
 *   `teamsApi` 缺省=host/teams.js；`getAgentController` 缺省=ctx.get('sessionController')；
 *   `candidateWorkspaceOf` 缺省不可判定（fail-open）；`chainOwnerOf({workspace, chainId})` 缺省 ''（fail-open）；
 *   `wakeCooldownMs` 缺省 `WAKE_LEAD_COOLDOWN_MS`（20min，复用既有 lead 唤醒冷却窗口；见下方注释）。
 * @returns {(input:{workspace?:string, sessionId:string, chainId?:string, managerName?:string,
 *   text:string}) => Promise<object>}
 */
export function createColdManagerWake(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const ctx = d.ctx
  const teamsApi = isObject(d.teamsApi) ? d.teamsApi : teams
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const archivedIdsFn = typeof d.archivedSessionIdsOf === 'function' ? d.archivedSessionIdsOf : () => []
  const controllerFn = typeof d.getAgentController === 'function'
    ? d.getAgentController
    : () => {
        try {
          return isObject(ctx) && typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
        } catch {
          return undefined
        }
      }
  const nowFn = typeof d.now === 'function' ? d.now : () => Date.now()
  const candidateWorkspaceOfFn = typeof d.candidateWorkspaceOf === 'function' ? d.candidateWorkspaceOf : () => undefined
  const chainOwnerOfFn = typeof d.chainOwnerOf === 'function' ? d.chainOwnerOf : () => ''
  // 复用既有 lead 唤醒冷却窗口（`WAKE_LEAD_COOLDOWN_MS`=20min，同一常量/同一口径）：lead 唤醒与
  // 冷总管唤醒是不同会话域的两个工厂，各自持有进程内 Map（⛔ 不新增 settings 键/state 字段）。
  const wakeCooldownMs = Number.isFinite(d.wakeCooldownMs) && d.wakeCooldownMs >= 0 ? d.wakeCooldownMs : WAKE_LEAD_COOLDOWN_MS
  /** 冷投递上限（首次 + 唤醒后重试一次）。 */
  const DELIVERY_MAX = 2
  /** 同一会话成功唤醒后的限频（**仅真 woke 才写**；防重复 resume 造成唤醒风暴）。 */
  const lastWokenAt = new Map()
  const coldText = (value) => statusNorm.textOf(value)
  const errorText = (error) => {
    try {
      return (error instanceof Error ? error.message : String(error)).slice(0, 300)
    } catch {
      return ''
    }
  }
  /** 冷路径失败码归一（与既有冷通知/唤醒调用方同一张表）。 */
  const normalizeColdCode = (rawCode) => {
    const code = coldText(rawCode) || 'cold-send-failed'
    if (code === 'target-unresumable') return 'cold-unresolvable'
    if (code === 'send-failed') return 'cold-send-failed'
    if (code === 'teams-unavailable') return 'cold-unavailable'
    return code
  }
  const agentsServiceOf = () => {
    try {
      return isObject(ctx) && typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    } catch {
      return undefined
    }
  }
  /** 能探活时必须 live；探针不可用（旧宿主/测试 seam）则不据此排除候选。 */
  const liveProbeOf = () => {
    const service = agentsServiceOf()
    if (!isObject(service) || typeof service.get !== 'function') return { usable: false, service: undefined }
    return { usable: true, service }
  }
  const isLiveIfProbeAvailable = (sessionId) => {
    const probe = liveProbeOf()
    if (probe.usable !== true) return true
    try {
      return isObject(probe.service.get(sessionId))
    } catch {
      return true
    }
  }
  const archivedIdsOf = () => {
    try {
      const value = archivedIdsFn()
      if (value === null || value === undefined) return new Set()
      if (typeof value === 'string') return new Set([value])
      if (typeof value[Symbol.iterator] === 'function') return new Set([...value])
      return new Set()
    } catch {
      return new Set()
    }
  }
  /**
   * 冷投递 sender 候选（有序）：冷通道 6 级阶梯优先（其中「目标所在树根」排前），
   * 阶梯不可用/无候选再回退单发 `resolveLiveSender`。均排除目标自身（宿主拒自投）。
   */
  const senderRowsOf = async (sessionId) => {
    const rows = []
    const push = (agent, via) => {
      if (!isObject(agent)) return
      const id = typeof teamsApi.sessionIdOfLiveAgent === 'function'
        ? coldText(teamsApi.sessionIdOfLiveAgent(agent))
        : coldText(agent.id)
      if (id === '' || id === sessionId) return
      if (rows.some((row) => row.sessionId === id)) return
      rows.push({ agent, sessionId: id, via: coldText(via) || 'chosen' })
    }
    if (typeof teamsApi.coldSenderCandidatesOf === 'function') {
      let ladder = []
      try {
        ladder = await teamsApi.coldSenderCandidatesOf({ ctx, targetSessionId: sessionId })
      } catch {
        ladder = []
      }
      for (const row of Array.isArray(ladder) ? ladder : []) {
        if (!isObject(row)) continue
        const rowId = coldText(row.sessionId) || (typeof teamsApi.sessionIdOfLiveAgent === 'function' ? coldText(teamsApi.sessionIdOfLiveAgent(row.agent)) : '')
        if (rowId === sessionId) continue
        if (isLiveIfProbeAvailable(rowId) !== true) continue
        push(row.agent, coldText(row.via) || 'ladder')
      }
    }
    if (rows.length === 0 && typeof teamsApi.resolveLiveSender === 'function') {
      let fallback
      try {
        fallback = teamsApi.resolveLiveSender(ctx, sessionId, { excludeSessionId: sessionId })
      } catch {
        fallback = undefined
      }
      push(fallback, 'resolveLiveSender')
    }
    return rows
  }
  /** 取 `ctx.subagents`（按名扫树时用于按「树根」去重/同链树过滤，避免同一棵树重复扫）。 */
  const subagentsServiceOf = () => {
    try {
      return isObject(ctx) && typeof ctx.get === 'function' ? ctx.get('subagents') : undefined
    } catch {
      return undefined
    }
  }
  /** live agent 的会话 id（取不到 ⇒ ''）。 */
  const sessionIdOfAgentOf = (agent) => {
    if (!isObject(agent)) return ''
    return typeof teamsApi.sessionIdOfLiveAgent === 'function'
      ? coldText(teamsApi.sessionIdOfLiveAgent(agent))
      : coldText(agent.id)
  }
  /** agent 所在树根 id（`subagents.rootOf` 不可用/非树 ⇒ ''；只用于按根去重与同链树过滤）。 */
  const rootKeyOf = (agent) => {
    if (!isObject(agent)) return ''
    try {
      const service = subagentsServiceOf()
      const root = isObject(service) && typeof service.rootOf === 'function' ? service.rootOf(agent) : undefined
      return isObject(root) ? coldText(root.id) : ''
    } catch {
      return ''
    }
  }
  /**
   * 按名解析的候选作用域（审阅非阻断 ①；lead 口径「限同工作区/同链候选」）：
   *  - **同工作区**：`candidateWorkspaceOf` 可判定且与本区不同 ⇒ 排除；**全部根都不可判定 ⇒ fail-open**
   *    （旧行为）；只要有一根可判定就按判定收窄（全部可判定且都不同区 ⇒ 空集，安全回退到登记 id）；
   *  - **同链**：`chain.ownerSessionId`（链创建时写入的用户侧锚点）可解析且 live ⇒ 只扫该 owner
   *    所在树根；不可解析/不可证 ⇒ fail-open。
   * ⛔ 不按 `chain.managers[].sessionId` 硬过滤：按名解析正是给「登记 id 陈旧」兜底，新会话 id 尚未
   *    写回链账本，按 id 交集会把唯一正确候选排除（会退化成误判 lost）。
   */
  const scopeLeadsOf = async ({ leads, workspace, chainId }) => {
    let scoped = Array.isArray(leads) ? leads.slice() : []
    const workspaceKey = workspaceKeyOf(workspace)
    if (workspaceKey !== '') {
      let determinable = 0
      const kept = scoped.filter((lead) => {
        const id = sessionIdOfAgentOf(lead)
        if (id === '') return true
        let key = ''
        try { key = workspaceKeyOf(candidateWorkspaceOfFn(id)) } catch { key = '' }
        if (key === '') return true // 不可判定 ⇒ 保留（fail-open 只针对「不可证」，不针对「证否」）
        determinable += 1
        return key === workspaceKey
      })
      // 全部根的归属都不可判定 ⇒ 旧行为（扫全量）；只要有一根可判定，就按判定结果收窄
      //（含「全部可判定且都不同区」⇒ 空集：⛔ 不跨区按名迁移，安全回退到登记 id）。
      if (determinable > 0) scoped = kept
    }
    let chainOwnerId = ''
    try {
      chainOwnerId = coldText(await chainOwnerOfFn({ workspace, chainId }))
    } catch {
      chainOwnerId = ''
    }
    if (chainOwnerId !== '') {
      const service = agentsServiceOf()
      let ownerAgent
      try {
        ownerAgent = isObject(service) && typeof service.get === 'function' ? service.get(chainOwnerId) : undefined
      } catch {
        ownerAgent = undefined
      }
      if (!isObject(ownerAgent)) {
        try {
          const liveRows = isObject(service) && typeof service.list === 'function' ? service.list() : []
          ownerAgent = (Array.isArray(liveRows) ? liveRows : []).find((agent) => sessionIdOfAgentOf(agent) === chainOwnerId)
        } catch {
          ownerAgent = undefined
        }
      }
      const ownerRoot = rootKeyOf(ownerAgent)
      if (ownerRoot !== '') {
        const kept = scoped.filter((lead) => rootKeyOf(lead) === ownerRoot)
        scoped = kept.length > 0 ? kept : [ownerAgent]
      }
    }
    return scoped
  }
  /**
   * 按名解析目标会话：在 live 顶层会话的树（先按同工作区/同链收窄，再按树根去重、有界 8 根）
   * 里找精确同名总管；`teams.managerCandidates` 同时覆盖当前树与工作区注册表（登记 id 可能陈旧）。
   * 注册表只随第一个根读一次（同一工作区重复读 state 无意义）；其余根只扫树。
   * 优先当前树行（`via==='tree'`）；登记 id 与解析结果不同 ⇒ 返回迁移目标（仅本次投递）。
   */
  const managerNameHitOf = async ({ sessionId, workspace, chainId, managerName, senders }) => {
    if (managerName === '' || typeof teamsApi.managerCandidates !== 'function') return undefined
    const leads = []
    const seenLeads = new Set()
    const pushLead = (agent) => {
      if (!isObject(agent)) return
      let key = ''
      const rootKey = rootKeyOf(agent)
      if (rootKey !== '') key = `root:${rootKey}`
      if (key === '') {
        const id = sessionIdOfAgentOf(agent)
        key = id === '' ? `anon:${leads.length}` : `agent:${id}`
      }
      if (seenLeads.has(key)) return
      seenLeads.add(key)
      leads.push(agent)
    }
    for (const row of Array.isArray(senders) ? senders : []) pushLead(row.agent)
    try {
      const service = agentsServiceOf()
      const liveRows = isObject(service) && typeof service.list === 'function' ? service.list() : []
      for (const agent of Array.isArray(liveRows) ? liveRows : []) pushLead(agent)
    } catch { /* 只用 sender 候选 */ }
    const scoped = await scopeLeadsOf({ leads, workspace, chainId })
    const archived = archivedIdsOf()
    const rows = []
    const seenIds = new Set()
    let registryRead = false
    for (const lead of scoped.slice(0, 8)) {
      const options = registryRead ? {} : { workspace }
      registryRead = true
      let candidates = []
      try {
        candidates = await teamsApi.managerCandidates(ctx, lead, managerName, options)
      } catch {
        candidates = []
      }
      for (const row of Array.isArray(candidates) ? candidates : []) {
        if (!isObject(row)) continue
        const id = coldText(row.id)
        if (id === '' || coldText(row.name) !== managerName || archived.has(id) === true) continue
        if (seenIds.has(id)) continue
        seenIds.add(id)
        rows.push(row)
      }
    }
    const self = rows.find((row) => coldText(row.id) === sessionId)
    const others = rows.filter((row) => coldText(row.id) !== sessionId)
    others.sort((left, right) => (coldText(left.via) === 'tree' ? 0 : 1) - (coldText(right.via) === 'tree' ? 0 : 1))
    if (others.length > 0) {
      return { id: coldText(others[0].id), name: managerName, via: coldText(others[0].via), source: 'name' }
    }
    if (isObject(self)) {
      return { id: sessionId, name: managerName, via: coldText(self.via), source: 'session+name' }
    }
    return undefined
  }
  /**
   * 唤醒该会话（宿主 `sessionController.resolveAgent`；只恢复会话，不伪造投递成功）。
   *
   * **宿主契约 `{agent, error}`**（与既有生产调用同口径：`host/workers.js#resolveSessionAgent`、
   * `host/chain-driver.js#resolveAgentOf`、`host/decorate.js#createWorkerSession`、
   * 本文件 `wakeLeadSession` cold 分支）：**仅 `agent` 为对象且 `error` 缺省 ⇒ 真唤醒**（置冷却）；
   * `error` 原样透传 `code/message`——`session/agent-busy`＝**子代理所有权栅栏**（宿主拒绝对由
   * 子代理路由持有的会话做 resume）；本路径目标就是子代理总管，若宿主一律拒绝，则唤醒结论如实为
   * **不可用**（wakeCode=宿主真实码，如 `session/agent-busy`，调用方据 wakeCode 判定；⛔ 不伪造成 woke），
   * 仍只重投一次并如实报 lost；无 agent 也无 error ⇒ wake-no-agent（裸 agent 返回是旧 fake 契约，不算 woke）。
   */
  const wakeOneOf = async (sessionId) => {
    const archived = archivedIdsOf()
    if (archived.has(sessionId)) return { ok: false, code: 'session-archived', skipped: true }
    const now = nowFn()
    const lastAt = lastWokenAt.get(sessionId)
    if (lastAt !== undefined && now - lastAt < wakeCooldownMs) {
      return { ok: false, code: 'wake-cooldown', skipped: true, elapsedMs: now - lastAt }
    }
    let controller
    try {
      controller = controllerFn()
    } catch {
      controller = undefined
    }
    if (!isObject(controller) || typeof controller.resolveAgent !== 'function') {
      return { ok: false, code: 'wake-unavailable', message: 'sessionController.resolveAgent 不可用' }
    }
    let resolved
    try {
      resolved = await controller.resolveAgent(sessionId)
    } catch (error) {
      return { ok: false, code: 'wake-resume-failed', message: errorText(error) }
    }
    const resolvedAgent = isObject(resolved) && isObject(resolved.agent) ? resolved.agent : undefined
    const rawError = isObject(resolved) ? resolved.error : undefined
    const resolvedError = isObject(rawError)
      ? rawError
      : (rawError !== undefined && rawError !== null
          ? { code: 'session-error', message: errorText(rawError) }
          : undefined)
    if (resolvedError === undefined && isObject(resolvedAgent)) {
      lastWokenAt.set(sessionId, nowFn())
      return { ok: true, code: 'woke', mode: 'cold-resume' }
    }
    if (resolvedError !== undefined) {
      const code = coldText(resolvedError.code) || 'session-error'
      const message = coldText(resolvedError.message)
      return {
        ok: false,
        code,
        ...(message === '' ? {} : { message: message.slice(0, 300) }),
        resumeError: code,
      }
    }
    return { ok: false, code: 'wake-no-agent', message: 'resolveAgent 未返回 agent（宿主契约应为 {agent, error}）' }
  }

  return async function coldManagerWake(input = {}) {
    const i = isObject(input) ? input : {}
    const sessionId = coldText(i.sessionId)
    const workspace = coldText(i.workspace)
    const chainId = coldText(i.chainId)
    const managerName = coldText(i.managerName)
    const text = typeof i.text === 'string' ? i.text : ''
    const attempted = []
    const failureOf = (attempt, code, message, wake) => ({
      attempt,
      code,
      ...(message === '' ? {} : { message: message.slice(0, 300) }),
      ...(isObject(wake) ? { wakeOk: wake.ok === true, wakeCode: coldText(wake.code) || null } : {}),
      at: new Date(nowFn()).toISOString(),
    })
    if (sessionId === '') {
      return { ok: false, code: 'bad-session', message: '缺少 sessionId', attempted, attemptError: failureOf(0, 'bad-session', '缺少 sessionId') }
    }
    let senders = await senderRowsOf(sessionId)
    const hit = await managerNameHitOf({ sessionId, workspace, chainId, managerName, senders })
    const targetId = isObject(hit) ? hit.id : sessionId
    if (isObject(hit)) {
      traceFn(`cold-manager resolve name=${managerName} session=${sessionId} via=${hit.via || '-'} target=${targetId}${targetId === sessionId ? ' same' : ' migrated'}`)
    }
    if (targetId !== sessionId) {
      // 登记 id 与按名解析结果不同 ⇒ sender 阶梯也须按**真实目标**重算
      //（否则可能选中不含该会话的树根，重演 not-a-member）。
      const resolvedSenders = await senderRowsOf(targetId)
      if (resolvedSenders.length > 0) senders = resolvedSenders
    }
    const deliver = async (attempt, step, to) => {
      const sender = senders.find((row) => isObject(row) && row.sessionId !== '')
      if (isObject(sender) !== true) {
        const code = 'cold-no-sender'
        const message = '无可用 live sender（排除目标自身后）'
        attempted.push({ attempt, step, targetSessionId: to, senderSessionId: '', via: '', ok: false, code, message })
        return { ok: false, code, message }
      }
      // 能力缺失 ≠ 投递失败：旧实现口径 cold-unavailable（⛔ 不误报成 cold-send-failed）。
      if (typeof teamsApi.sendToColdMember !== 'function') {
        const code = 'cold-unavailable'
        const message = 'teams.sendToColdMember 不可用'
        attempted.push({ attempt, step, targetSessionId: to, senderSessionId: sender.sessionId, via: coldText(sender.via) || '-', ok: false, code, message })
        return { ok: false, code, message }
      }
      let cold
      try {
        cold = await teamsApi.sendToColdMember(ctx, sender.agent, to, text)
      } catch (error) {
        cold = { ok: false, code: 'cold-send-failed', message: errorText(error) }
      }
      const via = coldText(sender.via) || '-'
      if (cold?.ok === true) {
        const mode = coldText(cold.channel) || 'subagents-cold'
        attempted.push({ attempt, step, targetSessionId: to, senderSessionId: sender.sessionId, via, ok: true, mode })
        return { ok: true, mode }
      }
      const code = normalizeColdCode(cold?.code)
      const message = coldText(cold?.message)
      attempted.push({
        attempt,
        step,
        targetSessionId: to,
        senderSessionId: sender.sessionId,
        via,
        ok: false,
        code,
        ...(message === '' ? {} : { message: message.slice(0, 300) }),
      })
      return { ok: false, code, message }
    }
    let last = await deliver(1, 'deliver', targetId)
    if (last.ok === true) {
      return {
        ok: true,
        mode: last.mode,
        attempted,
        resolvedBy: isObject(hit) ? hit.source : 'session',
        targetSessionId: targetId,
        ...(managerName === '' ? {} : { resolvedName: managerName }),
      }
    }
    // 首次失败 ⇒ 唤醒该会话后重投一次（唤醒失败也重投，避免宿主未接线被当成不可唤醒）。
    const wake = await wakeOneOf(targetId)
    traceFn(`cold-manager wake session=${targetId} ok=${wake.ok === true} code=${coldText(wake.code) || '-'}`)
    if (attempted.length > 0) {
      attempted[attempted.length - 1].wake = {
        ok: wake.ok === true,
        code: coldText(wake.code) || 'wake-failed',
        ...(wake.skipped === true ? { skipped: true } : {}),
      }
    }
    senders = await senderRowsOf(targetId)
    last = await deliver(2, 'wake+retry', targetId)
    if (last.ok === true) {
      return {
        ok: true,
        mode: last.mode,
        attempted,
        resolvedBy: isObject(hit) ? hit.source : 'session',
        targetSessionId: targetId,
        wake,
        ...(managerName === '' ? {} : { resolvedName: managerName }),
      }
    }
    traceFn(`cold-manager wake failed session=${targetId} code=${last.code} attempted=${attempted.length}/${DELIVERY_MAX} attempts=${attempted.map((row) => `${row.attempt}:${row.code}`).join(',')} wake=${coldText(wake.code) || '-'}`)
    return {
      ok: false,
      code: last.code,
      message: last.message === '' ? undefined : last.message,
      attempted,
      attemptError: failureOf(DELIVERY_MAX, last.code, last.message, wake),
      resolvedBy: isObject(hit) ? hit.source : 'session',
      targetSessionId: targetId,
      wake,
    }
  }
}

// ---------------------------------------------------------------------------
// 早期版本 B6/E4：审核门**裁决消费闭环**纯函数。
//
// R3 真机（/ PA-20261121030650-02）根因【已核实】：DSH `captureLocalResult()`
// 返回 `{output, stopReason}`，其中 `output = finalAssistantOutput(events) ?? []`，是**内容块数组**
// （asar `AssistantOutputFold.collect()` 原样返回最后一条 assistant/message 的 content；仓库先例
// `plugin/test/m15-worker-dispatch.test.mjs:279,303` 断言同一形状），旧实现只认
// `typeof settled.output === 'string'` ⇒ 数组读成 '' ⇒ `parsePauseAuditVerdict('')`=null
// ⇒ `unavailable(verdict-unparsed)`（审核 AI 实际已产出完整 approve JSON 却没被消费）。
// 本组纯函数只做「宿主真实输出形状 → 文本 → 结构化裁决」与失败分类；⛔ 不改 pause-audit.js（A 文件）
// 的 parser 权威语义：parser 优先，兼容扫描只补位（嵌套花括号/代码块/前后缀）。
// ---------------------------------------------------------------------------
