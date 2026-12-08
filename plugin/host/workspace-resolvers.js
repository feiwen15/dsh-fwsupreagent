// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 5063–5070 / 5082–5427，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { candidateFilesOf, resolveDshHome, sessionsDirOf, workspaceOfRecord } from './session-usage.js'
import { SUPERAGENT_DIR, agentWorkspaceRootOf, sessionWorkspaceRootOf } from './workspace-root.js'

/** `<cwd>/.superagent/state.json` 是否存在（同步，永不抛）。 */
export function hasSuperagentState(cwd) {
  try {
    return typeof cwd === 'string' && cwd !== '' && existsSync(join(cwd, SUPERAGENT_DIR, 'state.json')) === true
  } catch {
    return false
  }
}
/**
 * 早期版本 [B]：会话工作区解析（**只读**）——派单候选跨工作区校验用。
 *
 * 顺序（永不抛；读不到 ⇒ undefined = unknown，**允许**派单并 trace）：
 *  1. live agent `session.header.cwd`（调用方传入 `agentOf`）；
 *  2. projcache 只读后备：`<DSH_HOME>/storages/session_projcache/sessions/<candidateFiles>` 的
 *     `record.rows.workingDirectory.val`（复用 session-usage.js 的解析工具，版本守卫不在这里强制；
 * 解析失败即 unknown）。
 *
 * 刻意不用 `sessionQuery.observeSession`（派单热路径上引入一次额外 await；live 冷总管有
 * `header.cwd` 的持久化会话通常也能经 projcache 读到；两路都读不到就 trace unknown 不误判）。
 *
 * @param {string} sessionId
 * @param {{agentOf?: Function, homeDir?: string, trace?: Function}} [deps]
 * @returns {string|undefined}
 */
export function resolveCandidateWorkspaceReadonly(sessionId, deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const id = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (id === '') return undefined
  // ① live agent header.cwd（agentOf 可注入；缺省由调用方在 apply 里接 ctx.get('agents')）
  try {
    if (typeof d.agentOf === 'function') {
      const agent = d.agentOf(id)
      const cwd = headerOfAgent(agent).cwd
      if (typeof cwd === 'string' && cwd.trim() !== '') return cwd.trim()
    }
  } catch { /* fall through */ }
  // ② projcache 只读
  try {
    const home = resolveDshHome(d.homeDir)
    const dir = sessionsDirOf(home)
    for (const name of candidateFilesOf(id)) {
      const path = join(dir, name)
      if (existsSync(path) !== true) continue
      const parsed = JSON.parse(readFileSync(path, 'utf8'))
      const record = parsed?.record !== null && typeof parsed?.record === 'object' ? parsed.record : parsed
      const workspace = workspaceOfRecord(record)
      if (typeof workspace === 'string' && workspace.trim() !== '') return workspace.trim()
    }
  } catch { /* unknown */ }
  return undefined
}

/** 安全读 `agent.session.header`（读不到 ⇒ 空对象）。 */
export function headerOfAgent(agent) {
  try {
    const header = agent?.session?.header
    return header !== null && typeof header === 'object' ? header : {}
  } catch {
    return {}
  }
}

/** 顶层会话？（无 `parentSession` 且 `origin !== 'subagent'`）。 */
export function isTopLevelAgent(agent) {
  const header = headerOfAgent(agent)
  return typeof header.parentSession !== 'string' && header.origin !== 'subagent'
}

/** 取 live agent 的 cwd：header 候选优先，其次 `workingDirectory.get(session)`；读不到 ⇒ ''。
 * 早期版本 R5-L：候选提取收口 `host/workspace-root.js`（不本地复制）。 */
export function agentCwdOf(agent, workingDirectory) {
  const fromHeader = agentWorkspaceRootOf(agent)
  if (fromHeader !== '') return fromHeader
  return sessionWorkspaceRootOf(workingDirectory, agent?.session)
}

/**
 * 早期版本 · D：从 live agents 解析 Superagent 工作区（**纯函数**，export 供单测）。
 *
 * 取代「依赖 `workingDirectory.defaultDirectory`」的旧口径：DSH 重启后它会先指向 profile 目录
 * （宿主 profile 目录（如 `~/.dsh/profiles/desktop`）⇒ 看板空白，早期版本 ⑤）。新口径按
 * `agent.session.header.cwd`（dsh-session SessionHeader.cwd，已核实）扫描：
 *   1) 顶层会话且目录有 `.superagent/state.json` ⇒ 命中（回归正常工作区）；
 *   2) 任意会话且目录有 state.json（会话先注册 teammate 也不误判）；
 *   3) 都没有 ⇒ fallback 第一个顶层/任一会话 cwd（保持旧行为，等待后续写操作）。
 *
 * @param {{agents?: object[], workingDirectory?: object, hasStateFile?: Function}} [options]
 * @returns {Promise<{workspace?: string, source: 'state'|'fallback'|'none', scanned: number}>}
 */
export async function resolveWorkspaceFromAgents(options = {}) {
  const o = options !== null && typeof options === 'object' ? options : {}
  const agents = Array.isArray(o.agents) ? o.agents : []
  const hasStateFile = typeof o.hasStateFile === 'function' ? o.hasStateFile : hasSuperagentState
  const top = []
  const all = []
  for (const agent of agents) {
    const cwd = agentCwdOf(agent, o.workingDirectory)
    if (cwd === '') continue
    all.push(cwd)
    if (isTopLevelAgent(agent)) top.push(cwd)
  }
  const pick = (list) => {
    for (const cwd of list) {
      try {
        if (hasStateFile(cwd) === true) return cwd
      } catch {
        /* next */
      }
    }
    return undefined
  }
  const withState = pick(top) ?? pick(all)
  if (typeof withState === 'string' && withState !== '') return { workspace: withState, source: 'state', scanned: all.length }
  const fallback = top[0] ?? all[0]
  return {
    ...(typeof fallback === 'string' && fallback !== '' ? { workspace: fallback } : {}),
    source: typeof fallback === 'string' && fallback !== '' ? 'fallback' : 'none',
    scanned: all.length,
  }
}

/**
 * 早期版本：工作区解析器（**export 供单测**）。
 *
 * 修复点：早期版本把扫描的 `fallback` 也缓存进 `activeWorkspace` ⇒ 重启后先扫到别的项目
 * （`另一项目工作区`，无 `.superagent/state.json`）就把看板钉死在错误工作区，直到一次写操作。
 * 新规则：
 *  - **只缓存权威结果**：`source==='state'`（目录里有 `.superagent/state.json`）或显式
 *    `setWorkspace()`（工具执行带出来的真实工作区）；`fallback`/`none` **绝不写入** `activeWorkspace`，
 * 最多记 `weak` 标记用于 trace。
 *  - `resolve()` 未命中权威结果时**每次调用都重新扫描**（廉价：读 live agents + existsSync）。
 *  - `boardWorkspace()` 供看板：未命中时每次请求重扫（`board.js` 已改为 `await` 解析结果）。
 *  - `warm(delaysMs)`：apply 后的多次预热重试（默认 300ms / 1.5s / 5s，命中即停）。
 *
 * @param {{ctx?: object, trace?: Function|((text:string)=>void), listAgents?: Function,
 *   workingDirectory?: Function, defaultWorkspace?: Function, hasStateFile?: Function,
 *   onAuthoritative?: (workspace:string, source:'state'|'tool') => void}} [deps]
 * @returns {{
 *   active: () => string|undefined, source: () => string|undefined, cached: () => boolean,
 *   setWorkspace: (value: string) => void,
 *   resolve: () => Promise<{workspace?: string, source: string, cached: boolean, scanned: number}>,
 *   boardWorkspace: () => Promise<string|undefined>,
 *   warm: (delaysMs?: number[]) => Promise<{ok: boolean, attempts: number, workspace?: string, source?: string}>,
 *   weak: () => string|undefined,
 * }}
 */
export function createWorkspaceResolver(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const hasStateFile = typeof d.hasStateFile === 'function' ? d.hasStateFile : hasSuperagentState
  const listAgents = typeof d.listAgents === 'function'
    ? d.listAgents
    : () => {
      try {
        return d.ctx?.get?.('agents')?.list?.() ?? []
      } catch {
        return []
      }
    }
  const workingDirectory = typeof d.workingDirectory === 'function'
    ? d.workingDirectory
    : () => {
      try {
        return d.ctx?.get?.('workingDirectory')
      } catch {
        return undefined
      }
    }
  const defaultWorkspace = typeof d.defaultWorkspace === 'function' ? d.defaultWorkspace : () => undefined
  const onAuthoritative = typeof d.onAuthoritative === 'function' ? d.onAuthoritative : () => {}
  /** 早期版本：权威 workspace 首次/变更可用时通知（boot 恢复在事件后补踢，避免落 fallback 目录）。 */
  const notifyAuthoritative = (workspace, authoritySource) => {
    try { onAuthoritative(workspace, authoritySource) } catch { /* never throws */ }
  }

  /** 权威工作区（source: 'state' 扫描命中 / 'tool' 工具执行带出）。 */
  let activeWorkspace
  let activeSource
  /** 非权威候选（只在 trace/诊断里用，**不参与缓存与看板取值**）。 */
  let weakWorkspace
  let lastMissTraceAt = 0

  const active = () => (typeof activeWorkspace === 'string' && activeWorkspace !== '' ? activeWorkspace : undefined)
  const source = () => activeSource
  const weak = () => weakWorkspace
  const cached = () => active() !== undefined

  /** 工具执行/派单带出的真实工作区 = 权威结果。 */
  const setWorkspace = (value) => {
    try {
      if (typeof value === 'string' && value !== '') {
        activeWorkspace = value
        activeSource = 'tool'
        weakWorkspace = undefined
        notifyAuthoritative(value, 'tool')
      }
    } catch { /* never throws */ }
  }

  /** 解析一次：已缓存权威结果 ⇒ 直接返回；否则扫描 live agents（未命中不缓存）。 */
  const resolve = async () => {
    const ready = active()
    if (ready !== undefined) return { workspace: ready, source: activeSource ?? 'state', cached: true, scanned: 0 }
    let scanned = 0
    let resolved
    try {
      resolved = await resolveWorkspaceFromAgents({ agents: listAgents(), workingDirectory: workingDirectory(), hasStateFile })
      scanned = resolved?.scanned ?? 0
    } catch {
      resolved = { source: 'none', scanned: 0 }
    }
    if (resolved?.source === 'state' && typeof resolved.workspace === 'string' && resolved.workspace !== '') {
      activeWorkspace = resolved.workspace
      activeSource = 'state'
      weakWorkspace = undefined
      traceFn(`workspace resolved from live agents (state, scanned=${scanned}): ${resolved.workspace}`)
      notifyAuthoritative(resolved.workspace, 'state')
      return { workspace: resolved.workspace, source: 'state', cached: false, scanned }
    }
    if (typeof resolved?.workspace === 'string' && resolved.workspace !== '') weakWorkspace = resolved.workspace
    const now = Date.now()
    if (now - lastMissTraceAt > 5000) {
      lastMissTraceAt = now
      traceFn(`workspace scan: no state hit (scanned=${scanned}, weak=${weakWorkspace ?? '(none)'}) ⇒ 不缓存`)
    }
    return { ...(weakWorkspace !== undefined ? { workspace: weakWorkspace } : {}), source: resolved?.source ?? 'none', cached: false, scanned }
  }

  /**
   * 看板取值：每次未命中权威结果就重扫；都没有就回落 host 默认目录（允许首帧空）。
   *
   * 早期版本：**`source==='state'` 与 `source==='tool'` 都是权威**——
   * 工具执行带出的工作区（`setWorkspace`）必须直接返回；早期版本只认 'state'，导致 ticket_create 后
   * 看板回落 profile 目录（真机）。只有 fallback/none 才回落 defaultWorkspace()。
   */
  const boardWorkspace = async () => {
    const resolved = await resolve()
    if ((resolved?.source === 'state' || resolved?.source === 'tool') && typeof resolved.workspace === 'string' && resolved.workspace !== '') {
      return resolved.workspace
    }
    const fallback = defaultWorkspace()
    return typeof fallback === 'string' && fallback !== '' ? fallback : undefined
  }

  /** apply 后的多次预热重试（默认 300ms / 1.5s / 5s）；命中权威结果立即停止。 */
  const warm = async (delaysMs = [300, 1500, 5000]) => {
    const delays = Array.isArray(delaysMs) ? delaysMs : []
    let attempts = 0
    for (const delay of delays) {
      const wait = Number.isFinite(delay) && delay > 0 ? delay : 0
      if (wait > 0) {
        await new Promise((settle) => {
          try {
            const timer = setTimeout(settle, wait)
            timer?.unref?.()
          } catch {
            settle()
          }
        })
      }
      if (cached()) return { ok: true, attempts, workspace: active(), source: activeSource }
      attempts += 1
      await resolve()
      if (cached()) return { ok: true, attempts, workspace: active(), source: activeSource }
    }
    traceFn(`workspace warm: no state hit after ${attempts} attempt(s)`)
    return { ok: false, attempts, ...(weakWorkspace !== undefined ? { workspace: weakWorkspace, source: 'weak' } : {}) }
  }

  return { active, source, cached, setWorkspace, resolve, boardWorkspace, warm, weak }
}

/**
 * 早期版本：**按会话 id 解析工作区**（看板请求的权威来源；只读，永不抛）。
 *
 * 按用户要求
 * ⇒ 看板数据必须跟"发起请求的会话"的工作区绑定，不能全局解析。
 *
 * 解析顺序（只读，绝不激活/不写盘）：
 *  1. **live agent**：`ctx.get('agents').get(sessionId)?.session.header.cwd`（最权威、最快）；
 *  2. **sessionQuery.observeSession(id)**：DSH 0.2.2 只读观察（实时优先 + 持久化补，返回克隆 header；
 * 冷会话也能读到 `header.cwd`，不激活 Agent——`dsh-session-query` README「脱离存储的结果」）；
 *  3. **session store**：`ctx.get('sessions').get(id)`（live session，部分装配可用）。
 * ①读不到/②抛错/③读不到 ⇒ 返回 undefined（**调用方不得回退全局/其它工作区**），由 board.js 回 409。
 *
 * 刻意**不用** `sessionController.resolveAgent`：它可能恢复冷会话并产生写（违反 早期版本 C「读路径零写入」）。
 *
 * @param {{ctx?: object, trace?: Function, listAgents?: Function}} [deps]
 * @returns {(sessionId: string) => Promise<{workspace: string, source: 'live-agent'|'session-query'|'session-store'}|undefined>}
 */
export function createSessionWorkspaceResolver(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const serviceOf = (name) => {
    try {
      return typeof d.ctx?.get === 'function' ? d.ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }
  /** 从 agent/session/observation 等对象里取 header 工作区（只读；读不到 ⇒ ''）。
   * 早期版本 R5-L：header 候选提取收口 workspace-root#agentWorkspaceRootOf
   *  （形状兼容 agent.session.header / {header} / 字符串；本函数保留 trim 旧口径）。 */
  const cwdOf = (value) => {
    const root = agentWorkspaceRootOf(value)
    return root === '' ? '' : root.trim()
  }
  const signalOf = () => {
    try {
      return new AbortController().signal
    } catch {
      return undefined
    }
  }

  return async function resolveWorkspaceForSession(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '') return undefined
    // ① live agent（精确 live 会话）
    try {
      const agents = serviceOf('agents')
      const agent = agents !== null && typeof agents?.get === 'function' ? agents.get(id) : undefined
      const cwd = cwdOf(agent)
      if (cwd !== '') return { workspace: cwd, source: 'live-agent' }
    } catch {
      /* fall through */
    }
    // ② 只读会话观察（冷会话/未激活也能读 header；不激活、不写）
    try {
      const query = serviceOf('sessionQuery')
      if (query !== null && typeof query?.observeSession === 'function') {
        const options = {}
        const signal = signalOf()
        if (signal !== undefined) options.signal = signal
        const observed = await query.observeSession(id, options)
        const cwd = cwdOf(observed)
        if (cwd !== '') return { workspace: cwd, source: 'session-query' }
      }
    } catch {
      /* fall through */
    }
    // ③ live session store（部分组装可用；get 返回 live session）
    try {
      const sessions = serviceOf('sessions')
      const session = sessions !== null && typeof sessions?.get === 'function' ? sessions.get(id) : undefined
      const cwd = cwdOf(session)
      if (cwd !== '') return { workspace: cwd, source: 'session-store' }
    } catch {
      /* fall through */
    }
    traceFn(`board/session-workspace-unresolved ${id}`)
    return undefined
  }
}
