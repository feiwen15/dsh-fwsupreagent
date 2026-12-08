/**
 * teams.js — DSH Agent Teams 域服务（`ctx.agentTeams`）的 fail-soft 封装（早期版本 · 总管职位 P0）。
 *
 * 按用户要求⇒
 * 设计稿 v3（内部文档）§2.1/§3.0/§3.6 的团队能力封装。
 *
 * 为什么要这一层：
 *  - 总管 = Agent Team teammate（roster name `manager` / 并行链 `manager-<链号>`），插件按
 *    **团队身份**而不是 preset 决定挂哪个会话面（§2.1 会话分类 gate）；
 *  - 秘书→总管的排链工单靠 `sendMessage(leadAgent, {target:'manager'})` 投递（§3.0 第 1 级派单）；
 *  - 链结束的 T1 清理靠 `inject` 给总管会话发指令（§3.6）。
 *
 * DSH 事实（`早期证据目录` 已核实，早期）：
 *  - 服务名 `agentTeams`，方法 `tryMembership(agent)` / `membership(agent)` / `listMembers(agent)` /
 *    `spawnTeammate(caller, {name,description,prompt,context,provider,signal})` /
 *    `sendMessage(caller, {target,content,signal})`；
 *  - `listMembers` / `sendMessage` / `spawnTeammate` 内部都先 `membership(caller)`，**非成员会抛**
 *    （`TEAM_NOT_MEMBER`）⇒ 本模块一律 try/catch，拿不到就返回 undefined / [] / `{ok:false}`；
 *  - `spawnTeammate` / `sendMessage` 都要 `request.signal`（服务里 `AbortSignal.any([request.signal, …])`，
 * 传 undefined 会抛 TypeError）⇒ 本模块给一个**永不中止**的 signal；
 *  - `spawn_teammate` 无 preset/model/cwd 入参（teammate 继承 Lead preset）⇒ 总管身份只能靠会话面区分；
 *  - 只有 Lead 能 spawn；名字永久占用**不可删除**（旧 Team roster 的 8 名上限已不在场；
 * 现行限额见 `@deepseek-ai/dsh-subagent` config：`maxDepth:2` / `maxActiveSubagents:50`（仅限活跃，
 * 历史 inactive 成员变长属预期；退役＝archiveSession 归档隐藏）。
 *
 * 硬约束：零 `@deepseek-ai/*` import；所有导出函数 try/catch，**永不抛**（拿不到服务返回
 * undefined / 空数组 / `{ok:false}`），与 decorate.js / session-face.js 的降级约定一致。
 *
 * 早期版本：新增 `managerFaceAttribution()` 归属判定。
 * 早期版本实测（`_tmp/plugin-apply.log` manager-face 行）：其它工作区（如 `E\ws`）的
 * teammate 也被挂了总管面（`4032ce67` / `b772a6f0` / `b426c1d9`）。新判定 =「只有 teammate 属于
 * **本工作区、且 supervisor 是本插件主会话**时才挂 `manager-face`」；任一读不到/不满足 ⇒ 不挂
 * （fail-soft，宁可不挂也不误挂）。本函数是纯判定（只用 ctx + 入参），**永不抛**。
 *
 * 早期版本：**DSH 0.2.2-rc.3 双模适配**。
 * 新版 DSH 的 `ctx.agentTeams` 只剩任务 DAG（`tryMembership/listMembers/spawnTeammate/sendMessage`
 * 已移除），teammates = **subagent 树成员**，新服务 `ctx.subagents`（dsh-subagent 0.2.2-rc.3）：
 *   - `rootOf(caller)`（精确 live 调用方）/ `namesOf(agent)` → `{self,parent}`（根=`lead`，
 * 后代是全名路径如 `manager`、`manager/worker`；需精确 live 才会解析，冷会话抛 UNAUTHORIZED）；
 *   - `listDescendants(rootSessionId, signal)` → 持久目录行（`{kind:'child', id, path, mode, activity}`，
 * 冷成员也能发现 ⇒ 找总管用这条，sendMessage 可唤醒冷目标）；
 *   - `sendMessage(sender, targetId, content, options)`（`options.signal` 必填；targetId=目标会话 id）。
 * 源码依据：`app.asar/dsh/node_modules/@deepseek-ai/dsh-subagent/lib/index.js:1644-1711/2445-2543/3019-3155`
 * （只读核对，早期）。新路径判据：**本工作区 state 注册表**
 * （`chains[].managerSessionId`+`tickets[].managerSessionId`）或 **live 子代理树名** `manager`/`manager-*`；
 * 旧 API 存在时完全保持旧逻辑（旧环境/旧测试不受影响）。所有新路径 fail-soft（返回 `{ok:false,...}`，不抛）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

// 早期版本：持久总管注册表（`state.managers`）读取器 —— teams.js 不重复实现注册表形状。
import { listManagers } from './managers.js'
// 早期版本b R1：注入 source 结构化 provenance 载体（本文件是 lead/总管/秘书
// 直投通道 `injectToAgent` 的唯一消息构造点）。
import { buildInjectionProvenanceSource } from './chain-provenance.js'
// 注入来源标记（三类，单一来源）：跨会话注入（agent-message）统一带来源标记；缺省=代码自动注入。
import { decorateInjectText } from './injection-source.js'
import { SUPERAGENT_DIR, agentWorkspaceRootOf, sessionWorkspaceRootOf, workspaceKeyOf } from './workspace-root.js'

const isObject = value => value !== null && typeof value === 'object'

/** 任意值 → 可读错误文本（永不抛）。 */
function errorText(error) {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'unknown error'
  }
}

/** 安全取一个 Host 服务（`ctx.get` 也可能抛）。 */
function serviceOf(ctx, name) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
  } catch {
    return undefined
  }
}

/** 永不中止的 AbortSignal（团队服务要求必须给 signal）。 */
function neverAbortSignal() {
  try {
    return new AbortController().signal
  } catch {
    return undefined
  }
}

/**
 * 取 `ctx.agentTeams` 域服务；不可用/取不到 ⇒ undefined。
 * @param {object} ctx Host ctx（root 或 agent.ctx 都可以；团队服务是 host 级）
 */
export function teamsServiceOf(ctx) {
  try {
    const service = serviceOf(ctx, 'agentTeams')
    return isObject(service) ? service : undefined
  } catch {
    return undefined
  }
}

/**
 * 团队服务是否可用（存在且 `tryMembership` 是函数）。
 * 旧环境/未装 team bundle ⇒ false；早期版本起新 DSH（`ctx.subagents`）也算可用。
 * @param {object} ctx
 * @returns {boolean}
 */
export function teamAvailable(ctx) {
  try {
    const service = teamsServiceOf(ctx)
    if (Boolean(service) && typeof service.tryMembership === 'function') return true
    return subagentsUsable(ctx)
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// 早期版本：新 DSH（0.2.2+）`ctx.subagents` 双模适配
// ---------------------------------------------------------------------------

/** 总管名判定：`manager` 或并行链 `manager-<链号>`（树全名不含 `/`，嵌套成员不算总管）。 */
function isManagerName(name) {
  return typeof name === 'string' && !name.includes('/') && (name === 'manager' || name.startsWith('manager-'))
}

/**
 * 取新 DSH 的 `ctx.subagents` 域服务（dsh-subagent 0.2.2+）；旧环境 ⇒ undefined。
 * @param {object} ctx
 * @returns {object|undefined}
 */
function subagentsServiceOf(ctx) {
  try {
    const service = serviceOf(ctx, 'subagents')
    return isObject(service) ? service : undefined
  } catch {
    return undefined
  }
}

/**
 * 新通道是否可用（判定只做 duck-typing，不调用）：
 *  - `ctx.subagents` 有 `sendMessage`（发消息）；
 *  - `ctx.agents` 有 `get`（取 live agent，sendMessage/rootOf 的失败臂兜底要用）。
 * @param {object} ctx
 * @returns {boolean}
 */
function subagentsUsable(ctx) {
  try {
    const service = subagentsServiceOf(ctx)
    if (!service || typeof service.sendMessage !== 'function') return false
    const agents = serviceOf(ctx, 'agents')
    return isObject(agents) && typeof agents.get === 'function'
  } catch {
    return false
  }
}

/** 取会话 id（字符串或 `{id}`），读不到 ⇒ ''。 */
function idText(value) {
  try {
    if (typeof value === 'string') return value
    if (isObject(value) && typeof value.id === 'string') return value.id
    return ''
  } catch {
    return ''
  }
}

/**
 * 本工作区 state 里的总管注册表（**同步读**，永不抛）。
 *
 * 早期版本：**优先读持久注册表 `state.managers`**（`[{sessionId,name,source,updatedAt}]`），
 * 再兼容旧式 `chains[].managerSessionId` + `tickets[].managerSessionId`（迁移前的旧 state）。
 * 这样看板清理把 tickets/chains 归档清空后，总管仍然可被识别（`managerFaceAttribution` via=state）。
 *
 * 跨工作区安全：只读**该会话自己 cwd** 下的 `.superagent/state.json`，其它工作区的注册表读不到
 * ⇒ 不会误认。cwd 空/文件缺失/JSON 损坏 ⇒ `{ids:空, names:空, ok:false}`（调用方继续走树名判定）。
 *
 * @param {string} cwd 会话工作目录（`agent.session.header.cwd`）
 * @returns {{ids: Set<string>, names: Map<string,string>, rows: Array<{sessionId: string, name: string}>, source: 'managers'|'legacy'|'none', ok: boolean}}
 */
export function managerRegistryOf(cwd) {
  const ids = new Set()
  const names = new Map()
  const rows = []
  const add = (sessionId, name) => {
    const id = typeof sessionId === 'string' ? sessionId : ''
    if (id === '') return
    if (!ids.has(id)) {
      ids.add(id)
      rows.push({ sessionId: id, name: name !== '' ? name : 'manager' })
    }
    if (!names.has(id) || (names.get(id) === 'manager' && name !== '')) names.set(id, name !== '' ? name : 'manager')
  }
  try {
    if (typeof cwd !== 'string' || cwd === '') return { ids, names, rows, source: 'none', ok: false }
    const path = join(cwd, SUPERAGENT_DIR, 'state.json')
    if (existsSync(path) !== true) return { ids, names, rows, source: 'none', ok: false }
    const raw = JSON.parse(readFileSync(path, 'utf8'))
    if (!isObject(raw)) return { ids, names, rows, source: 'none', ok: true }
    // 1) 持久注册表（权威；Lead/本插件写入）
    const managers = listManagers(raw)
    for (const row of managers) add(row.sessionId, typeof row.name === 'string' && row.name !== '' ? row.name : 'manager')
    // 2) 旧式：tickets/chains[].managerSessionId（迁移前/旧版本 state 兼容）
    const collect = (row) => {
      if (!isObject(row)) return
      const id = typeof row.managerSessionId === 'string' ? row.managerSessionId : ''
      if (id === '') return
      add(id, typeof row.managerName === 'string' && row.managerName !== '' ? row.managerName : 'manager')
    }
    for (const row of Object.values(isObject(raw.chains) ? raw.chains : {})) collect(row)
    for (const row of Object.values(isObject(raw.tickets) ? raw.tickets : {})) collect(row)
    return {
      ids,
      names,
      rows,
      source: managers.length > 0 ? 'managers' : (ids.size > 0 ? 'legacy' : 'none'),
      ok: true,
    }
  } catch {
    return { ids, names, rows, source: 'none', ok: false }
  }
}

/**
 * 读一个 live 会话在子代理树里的名字（新 DSH `subagents.namesOf`，同步、fail-soft）。
 * 根 ⇒ 不返回（`lead` 不是总管）；冷会话/非树成员/服务缺失 ⇒ undefined。
 *
 * @param {object} ctx
 * @param {object} agent exact live agent
 * @returns {{self: string, parent?: string}|undefined}
 */
export function treeNameOf(ctx, agent) {
  try {
    const service = subagentsServiceOf(ctx)
    if (!service || typeof service.namesOf !== 'function') return undefined
    const info = service.namesOf(agent)
    if (!isObject(info)) return undefined
    const self = typeof info.self === 'string' ? info.self : ''
    if (self === '' || self === 'lead') return undefined
    return {
      self,
      ...(typeof info.parent === 'string' && info.parent !== '' ? { parent: info.parent } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * 早期版本 · B：新 DSH 下的总管面归属判定（旧 membership 不可用时使用）。
 *
 * 双源（任一命中即 `ok:true`，并给出 `via` 便于 trace `manager-face-source`）：
 *  1. `via:'state'`：会话 id ∈ 本工作区 state 注册表（`managerRegistryOf(header.cwd)`）；
 *  2. `via:'tree'`：live 子代理树名 `manager`/`manager-*`；树根若能用 `deps.mainGate` 判定，
 * 要求它**是本插件主会话**（跨工作区/别人的树不会误认）。
 * 救援 env `溯源标记`：
 * `SUPERAGENT_FORCE_MANAGER=<sessionId>`（默认不设；命中 ⇒ `via:'env'`）。
 *
 * **永不抛**：任一环节读不到/抛错都返回 `{ok:false, code, reason}`。
 *
 * @param {object} ctx
 * @param {object} agent live agent
 * @param {{mainGate?: Function, managerRegistryOf?: Function, forceManagerSessionId?: string}} [deps]
 * @returns {{ok: boolean, code: string, reason: string, via?: 'state'|'tree'|'env', name?: string, cwd?: string}}
 */
function newManagerFaceAttribution(ctx, agent, deps = {}) {
  const d = isObject(deps) ? deps : {}
  const skip = (code, extra = {}) => ({
    ok: false,
    code,
    reason: typeof extra.reason === 'string' && extra.reason !== '' ? extra.reason : (MANAGER_FACE_REASONS[code] ?? code),
    ...(typeof extra.name === 'string' && extra.name !== '' ? { name: extra.name } : {}),
    ...(typeof extra.cwd === 'string' && extra.cwd !== '' ? { cwd: extra.cwd } : {}),
  })
  try {
    if (!isObject(agent)) return skip(MANAGER_FACE_CODES.badAgent)
    const sessionId = idText(agent)
    if (sessionId === '') return skip(MANAGER_FACE_CODES.badAgent, { reason: '会话 id 读不到' })

    // 0) 救援 env（默认不设）
    const forced = typeof d.forceManagerSessionId === 'string'
      ? d.forceManagerSessionId
      : (typeof process !== 'undefined' && isObject(process.env) && typeof process.env.SUPERAGENT_FORCE_MANAGER === 'string'
        ? process.env.SUPERAGENT_FORCE_MANAGER
        : '')
    if (forced !== '' && forced === sessionId) {
      return { ok: true, code: MANAGER_FACE_CODES.attributed, via: 'env', reason: 'SUPERAGENT_FORCE_MANAGER 救援命中（默认不设）' }
    }

    // 新模前提：`ctx.subagents` 存在（=旧 membership API 已被移除的 0.2.2+ 环境）。
    // 两者都没有 ⇒ 视作 team 能力不可用（保持旧 `notTeammate` 口径，旧测试/旧环境语义不变）。
    const service = subagentsServiceOf(ctx)
    if (!isObject(service)) {
      return skip(MANAGER_FACE_CODES.notTeammate, {
        reason: `${MANAGER_FACE_REASONS[MANAGER_FACE_CODES.notTeammate]}：旧 membership 已移除，且没有 ctx.subagents 服务`,
      })
    }

    const cwd = cwdText(sessionHeaderOf(agent)?.cwd)

    // 1) 本工作区 state 注册表（chains[].managerSessionId + tickets[].managerSessionId）
    const readRegistry = typeof d.managerRegistryOf === 'function' ? d.managerRegistryOf : managerRegistryOf
    let registry
    try {
      registry = readRegistry(cwd)
    } catch {
      registry = { ids: new Set(), names: new Map(), ok: false }
    }
    try {
      if (registry?.ids?.has?.(sessionId) === true) {
        const name = typeof registry?.names?.get === 'function' ? registry.names.get(sessionId) : undefined
        return {
          ok: true,
          code: MANAGER_FACE_CODES.attributed,
          via: 'state',
          reason: '本工作区 state 注册表登记的总管会话',
          ...(typeof name === 'string' && name !== '' ? { name } : {}),
          ...(cwd !== '' ? { cwd: normalizeCwd(cwd) } : {}),
        }
      }
    } catch { /* fail-soft：继续走树名 */ }

    // 2) live 子代理树名 manager / manager-*
    const tree = treeNameOf(ctx, agent)
    if (tree && isManagerName(tree.self)) {
      const mainGate = typeof d.mainGate === 'function' ? d.mainGate : undefined
      if (mainGate !== undefined && typeof service.rootOf === 'function') {
        let root
        try {
          root = service.rootOf(agent)
        } catch {
          root = undefined
        }
        let gateOk = false
        try {
          gateOk = isObject(root) ? mainGate(root) === true : false
        } catch {
          gateOk = false
        }
        if (gateOk !== true) {
          return skip(MANAGER_FACE_CODES.supervisorNotSuperagent, {
            reason: `live 树名=${tree.self}，但树根未通过 mainGate（不是本插件主会话）`,
            name: tree.self,
            ...(cwd !== '' ? { cwd: normalizeCwd(cwd) } : {}),
          })
        }
      }
      return {
        ok: true,
        code: MANAGER_FACE_CODES.attributed,
        via: 'tree',
        reason: 'live 子代理树名是 manager/manager-*',
        name: tree.self,
        ...(cwd !== '' ? { cwd: normalizeCwd(cwd) } : {}),
      }
    }

    // 3) 既不在注册表、树名也不是总管 ⇒ 不是总管（fail-soft：不挂）
    const detail = registry?.ok === true
      ? `不在本工作区总管注册表（${registry.ids.size} 个），live 树名=${tree?.self ?? '(未解析)'}`
      : `本工作区没有可读的 state 注册表，live 树名=${tree?.self ?? '(未解析)'}`
    return skip(MANAGER_FACE_CODES.notManager, { reason: `${MANAGER_FACE_REASONS[MANAGER_FACE_CODES.notManager]}：${detail}` })
  } catch (error) {
    return skip(MANAGER_FACE_CODES.attributionFailed, { reason: errorText(error) })
  }
}

/**
 * 判定一个 live Agent 的团队身份并**区分"查不到"与"查失败"**（会话分类 gate 用）。
 *
 * - `{available:true, membership:{...}}`：团队服务正常，且这个 agent 是成员（lead/teammate）；
 * - `{available:true, membership:undefined}`：团队服务正常，但这个会话不是成员
 *   （普通 subagent 子会话 / 陌生会话）⇒ 调用方据此"跳过装饰"；
 * - `{available:false, code}`：服务缺失或 `tryMembership` 抛错（旧环境/服务异常）
 *   ⇒ 调用方据此**回落旧 mainGate 逻辑**，不要把秘书面误跳过。
 *
 * DSH 语义（`dsh-experimental-agent-team/lib/index.js:873-906`，已核实）：
 *  - 顶层会话（无 parentSession）且无 subagent descriptor ⇒ `{role:'lead', name:'lead'}`；
 *  - roster 里 active/provisioning 的成员 ⇒ `{role:'teammate', name:<成员名>}`；
 *  - 带 subagent descriptor 的普通子会话 ⇒ 返回 undefined（正是"非成员"）。
 *
 * @param {object} ctx
 * @param {object} agent
 * @returns {{available: boolean, membership?: object, code?: string, message?: string}}
 */
export function membershipLookup(ctx, agent) {
  try {
    if (!isObject(agent)) return { available: false, code: 'bad-agent' }
    const service = teamsServiceOf(ctx)
    if (!service || typeof service.tryMembership !== 'function') return { available: false, code: 'teams-unavailable' }
    let raw
    try {
      raw = service.tryMembership(agent)
    } catch (error) {
      return { available: false, code: 'membership-failed', message: errorText(error) }
    }
    if (!isObject(raw)) return { available: true, membership: undefined }
    return {
      available: true,
      membership: {
        role: typeof raw.role === 'string' ? raw.role : undefined,
        name: typeof raw.name === 'string' ? raw.name : undefined,
        id: typeof raw.id === 'string' ? raw.id : undefined,
        root: raw.root,
      },
    }
  } catch (error) {
    return { available: false, code: 'membership-failed', message: errorText(error) }
  }
}

/**
 * 判定一个 live Agent 的团队身份（`lead` / `teammate`），非成员（普通 subagent / 陌生会话）⇒ undefined。
 * 语义见 `membershipLookup`（这里只取 membership，查询失败与非成员都返回 undefined）。
 *
 * @param {object} ctx
 * @param {object} agent
 * @returns {{role?: string, name?: string, id?: string, root?: object}|undefined}
 */
export function membershipOf(ctx, agent) {
  return membershipLookup(ctx, agent).membership
}

// ---------------------------------------------------------------------------
// 早期版本：总管面归属判定（fail-soft）
// ---------------------------------------------------------------------------

/** 归属判定的 code 常量（trace/测试用；reason 只是给人看的文本）。 */
export const MANAGER_FACE_CODES = Object.freeze({
  attributed: 'attributed',
  badAgent: 'bad-agent',
  notTeammate: 'not-teammate',
  /** 早期版本：新 DSH 下既不在本工作区注册表、树名也不是 manager（普通子代理会话）。 */
  notManager: 'not-manager',
  supervisorUnresolved: 'supervisor-unresolved',
  supervisorNotSuperagent: 'supervisor-not-superagent',
  cwdUnresolved: 'cwd-unresolved',
  workspaceMismatch: 'workspace-mismatch',
  notSuperagentWorkspace: 'not-superagent-workspace',
  attributionFailed: 'attribution-failed',
})

/** code → 默认 reason（可被具体判定覆盖，含更细的读失败信息）。 */
const MANAGER_FACE_REASONS = Object.freeze({
  [MANAGER_FACE_CODES.attributed]: '本工作区 teammate，且 supervisor 是本插件主会话 ⇒ 挂总管面',
  [MANAGER_FACE_CODES.badAgent]: '不是 live agent 对象',
  [MANAGER_FACE_CODES.notTeammate]: '不是 Team teammate（成员关系不可用/非成员）',
  [MANAGER_FACE_CODES.notManager]: '不是总管（注册表/树名都没命中）',
  [MANAGER_FACE_CODES.supervisorUnresolved]: '读不到 supervisor 会话（parentSession 空或 live agent 取不到）',
  [MANAGER_FACE_CODES.supervisorNotSuperagent]: 'supervisor 不是本插件的主会话（mainGate=false/未提供）',
  [MANAGER_FACE_CODES.cwdUnresolved]: 'teammate/supervisor 的 cwd 读不到',
  [MANAGER_FACE_CODES.workspaceMismatch]: 'teammate 与 supervisor 不在同一工作区',
  [MANAGER_FACE_CODES.notSuperagentWorkspace]: 'teammate 工作区下没有 .superagent/state.json',
  [MANAGER_FACE_CODES.attributionFailed]: '归属判定自身抛错（fail-soft：不挂）',
})

/** 安全读 `agent.session.header`（读不到/抛错 ⇒ undefined）。 */
function sessionHeaderOf(agent) {
  try {
    const header = agent?.session?.header
    return isObject(header) ? header : undefined
  } catch {
    return undefined
  }
}

/** 任意值 → 字符串（只认字符串，避免对象/数字混进路径比较）；读不到 ⇒ ''。 */
function cwdText(value) {
  try {
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/** `path.resolve` 规范化（失败时退回原值，永不抛）。 */
function normalizeCwd(value) {
  try {
    return resolve(value)
  } catch {
    return value
  }
}

/**
 * 两个 cwd 是否同一个工作区：`path.resolve` 规范化后**大小写不敏感**比较
 * （Windows 路径语义；`E\ws` 与 `e:\ws\` 视为同一目录）。
 * 任一侧读不到/非法 ⇒ false（归入 workspace-mismatch / cwd-unresolved 的保守侧）。
 * 早期版本 R5-L：比较键收口到 host/workspace-root.js#workspaceKeyOf。
 */
function sameWorkspacePath(left, right) {
  const a = workspaceKeyOf(left)
  const b = workspaceKeyOf(right)
  return a !== '' && b !== '' && a === b
}

/**
 * 默认 cwd 读取（永不抛）：
 *  - teammate：`agent.session.header.cwd`（DSH `SessionHeader.cwd` 字段，`dsh-session` 已核实）；
 *  - supervisor：先 `header.cwd`，再退 `ctx.get('workingDirectory').get(supervisor.session)`
 *    （supervisor 的 header 未必带 cwd，主会话的 workingDirectory 才是权威来源）。
 * 测试可通过 `deps.cwdOf(agent, role)` 整体替换。
 */
function resolveCwdOf(ctx, agent, role) {
  // 早期版本 R5-L：header 候选/服务 get 收口到 host/workspace-root.js
  // （header 候选字段比旧 `header.cwd` 单键更全；supervisor 仍先 header 再 workingDirectory.get，
  // 顺序与旧实现一致 ⇒ 行为不变）。
  const fromHeader = agentWorkspaceRootOf(agent)
  if (fromHeader !== '') return fromHeader
  if (role !== 'supervisor') return ''
  try {
    return sessionWorkspaceRootOf(serviceOf(ctx, 'workingDirectory'), agent?.session)
  } catch {
    return ''
  }
}

/** 默认 state.json 存在性检查：`<cwd>/.superagent/state.json`（同步 existsSync，永不抛）。 */
function defaultHasStateFile(cwd) {
  try {
    return existsSync(join(cwd, SUPERAGENT_DIR, 'state.json')) === true
  } catch {
    return false
  }
}

/**
 * 早期版本：判定一个 Team teammate 是否该挂总管面。
 *
 * 全部满足才 `ok:true`（缺一即不挂，fail-soft）：
 *  1. `membershipLookup(ctx, agent)` 可用且 `role === 'teammate'`；
 *  2. `agent.session.header.parentSession` 非空，且 `ctx.get('agents').get(id)` 取得到 live supervisor；
 *  3. `deps.mainGate(supervisor) === true`（本插件服务的 fwsuperagent 主会话）——
 * 本模块**不 import session-face**（避免环），由 decorate.js 把 opts.mainGate 传进来；
 *  4. teammate 与 supervisor 的 cwd 都能读到，且 `path.resolve` 规范化后大小写不敏感相等；
 *  5. 该 cwd 下存在 `.superagent/state.json`（是 Superagent 工作区）。
 *
 * 不使用 `state.managerSessionId` 判定（时序不可行：链还没建/总管还没 spawn 时读不到）。
 * **永不抛**：任一环节读不到/抛错都返回 `{ok:false, code, reason}`。
 *
 * 早期版本：双模入口——旧 `ctx.agentTeams.tryMembership` **可用** ⇒ 走本文旧逻辑
 * （完全保持，旧环境/旧测试不受影响）；旧 API 已移除（DSH 0.2.2+）⇒ 转 `newManagerFaceAttribution`
 * （本工作区 state 注册表 / live 子代理树名双源）。
 *
 * @param {object} ctx Host ctx（root；取 `agentTeams` / `subagents` / `agents` / `workingDirectory`）
 * @param {object} agent live teammate agent
 * @param {{mainGate?: Function, cwdOf?: Function, hasStateFile?: Function, managerRegistryOf?: Function,
 *   forceManagerSessionId?: string}} [deps]
 * 测试可注入：`mainGate(supervisor)` / `cwdOf(agent, role)` / `hasStateFile(cwd)` / 新模注册表读取。
 * @returns {{ok: boolean, code: string, reason: string, via?: string, cwd?: string, supervisorSessionId?: string}}
 */
export function managerFaceAttribution(ctx, agent, deps = {}) {
  const d = isObject(deps) ? deps : {}
  // 早期版本：旧 API 不可用（DSH 0.2.2-rc.3 已移除 tryMembership）⇒ 新双源判定。
  let legacyAvailable = false
  try {
    legacyAvailable = membershipLookup(ctx, agent)?.available === true
  } catch {
    legacyAvailable = false
  }
  if (legacyAvailable !== true) return newManagerFaceAttribution(ctx, agent, d)
  const skip = (code, extra = {}) => ({
    ok: false,
    code,
    reason: typeof extra.reason === 'string' && extra.reason !== ''
      ? extra.reason
      : (MANAGER_FACE_REASONS[code] ?? code),
    ...(typeof extra.cwd === 'string' && extra.cwd !== '' ? { cwd: extra.cwd } : {}),
    ...(typeof extra.supervisorSessionId === 'string' && extra.supervisorSessionId !== ''
      ? { supervisorSessionId: extra.supervisorSessionId }
      : {}),
  })
  try {
    // 1) 必须是 Team teammate。
    if (!isObject(agent)) return skip(MANAGER_FACE_CODES.badAgent)
    const lookup = membershipLookup(ctx, agent)
    if (lookup?.available !== true || lookup?.membership?.role !== 'teammate') {
      const detail = lookup?.available === true
        ? `membership.role=${lookup?.membership?.role ?? 'undefined'}（不是 teammate）`
        : `team 服务不可用/查询失败（${lookup?.code ?? 'unknown'}）`
      return skip(MANAGER_FACE_CODES.notTeammate, { reason: `${MANAGER_FACE_REASONS[MANAGER_FACE_CODES.notTeammate]}：${detail}` })
    }

    // 2) supervisor 会话必须可解析。
    const supervisorSessionId = cwdText(sessionHeaderOf(agent)?.parentSession)
    if (supervisorSessionId === '') {
      return skip(MANAGER_FACE_CODES.supervisorUnresolved, { reason: 'session.header.parentSession 为空' })
    }
    let supervisor
    try {
      const agentsService = serviceOf(ctx, 'agents')
      supervisor = isObject(agentsService) && typeof agentsService.get === 'function'
        ? agentsService.get(supervisorSessionId)
        : undefined
    } catch (error) {
      return skip(MANAGER_FACE_CODES.supervisorUnresolved, {
        reason: `ctx.get('agents').get 抛错：${errorText(error)}`,
        supervisorSessionId,
      })
    }
    if (!isObject(supervisor)) {
      return skip(MANAGER_FACE_CODES.supervisorUnresolved, {
        reason: `找不到 live supervisor agent：${supervisorSessionId}`,
        supervisorSessionId,
      })
    }

    // 3) supervisor 必须是本插件服务的 fwsuperagent 主会话（mainGate 由调用方注入）。
    const mainGate = typeof d.mainGate === 'function' ? d.mainGate : undefined
    if (mainGate === undefined) {
      return skip(MANAGER_FACE_CODES.supervisorNotSuperagent, {
        reason: '未提供 mainGate，无法确认 supervisor 是本插件主会话',
        supervisorSessionId,
      })
    }
    let gateOk = false
    try {
      gateOk = mainGate(supervisor) === true
    } catch (error) {
      return skip(MANAGER_FACE_CODES.supervisorNotSuperagent, {
        reason: `mainGate 抛错：${errorText(error)}`,
        supervisorSessionId,
      })
    }
    if (!gateOk) {
      return skip(MANAGER_FACE_CODES.supervisorNotSuperagent, {
        reason: 'mainGate(supervisor)=false（不是 fwsuperagent 主会话）',
        supervisorSessionId,
      })
    }

    // 4) teammate 与 supervisor 必须同一工作区（resolve 规范化 + 大小写不敏感）。
    const cwdOf = typeof d.cwdOf === 'function' ? d.cwdOf : (value, role) => resolveCwdOf(ctx, value, role)
    const readCwd = (value, role) => {
      try {
        return cwdText(cwdOf(value, role))
      } catch {
        return ''
      }
    }
    const teammateCwd = readCwd(agent, 'teammate')
    const supervisorCwd = readCwd(supervisor, 'supervisor')
    if (teammateCwd === '' || supervisorCwd === '') {
      return skip(MANAGER_FACE_CODES.cwdUnresolved, {
        reason: `teammate cwd=${teammateCwd || '(空)'} / supervisor cwd=${supervisorCwd || '(空)'}`,
        cwd: teammateCwd === '' ? undefined : normalizeCwd(teammateCwd),
        supervisorSessionId,
      })
    }
    const normalizedTeammateCwd = normalizeCwd(teammateCwd)
    if (!sameWorkspacePath(teammateCwd, supervisorCwd)) {
      return skip(MANAGER_FACE_CODES.workspaceMismatch, {
        reason: `teammate cwd=${normalizedTeammateCwd} ≠ supervisor cwd=${normalizeCwd(supervisorCwd)}`,
        cwd: normalizedTeammateCwd,
        supervisorSessionId,
      })
    }

    // 5) 该工作区必须是 Superagent 工作区（有 .superagent/state.json）。
    const hasStateFile = typeof d.hasStateFile === 'function' ? d.hasStateFile : defaultHasStateFile
    let stateFileExists = false
    try {
      stateFileExists = hasStateFile(teammateCwd) === true
    } catch {
      stateFileExists = false
    }
    if (!stateFileExists) {
      return skip(MANAGER_FACE_CODES.notSuperagentWorkspace, {
        reason: `${normalizedTeammateCwd} 下没有 .superagent/state.json`,
        cwd: normalizedTeammateCwd,
        supervisorSessionId,
      })
    }

    return {
      ok: true,
      code: MANAGER_FACE_CODES.attributed,
      reason: MANAGER_FACE_REASONS[MANAGER_FACE_CODES.attributed],
      cwd: normalizedTeammateCwd,
      supervisorSessionId,
    }
  } catch (error) {
    return skip(MANAGER_FACE_CODES.attributionFailed, { reason: errorText(error) })
  }
}

/**
 * 读 roster（Lead 行 + teammate 行）。不是成员 / 服务不可用 / 方法抛错 ⇒ []。
 * @param {object} ctx
 * @param {object} leadAgent 精确 live 的 Lead Agent（或任一 live 成员）
 * @returns {object[]}
 */
export function listMembersOf(ctx, leadAgent) {
  try {
    if (!isObject(leadAgent)) return []
    const service = teamsServiceOf(ctx)
    if (!service || typeof service.listMembers !== 'function') return []
    const rows = service.listMembers(leadAgent)
    return Array.isArray(rows) ? rows.filter(isObject) : []
  } catch {
    return []
  }
}

/**
 * 从 roster 找总管（`role==='teammate'` 且 `name===name`）。找不到 ⇒ undefined。
 * @param {object} ctx
 * @param {object} leadAgent
 * @param {string} [name='manager'] 总管名（并行链 `manager-<链号>`）
 * @returns {object|undefined} roster 行（含 `id`＝teammate 会话 id、`name`、`role`、`status`）
 */
export function findManager(ctx, leadAgent, name = 'manager') {
  try {
    const wanted = typeof name === 'string' && name !== '' ? name : 'manager'
    for (const row of listMembersOf(ctx, leadAgent)) {
      if (row?.role === 'teammate' && row?.name === wanted) return row
    }
  } catch {
    /* fail-soft：找不到就是没有 */
  }
  return undefined
}

/**
 * 早期版本：找总管候选（**新 API 优先，旧 API 兼容**）。
 *
 * 三路来源（早期版本增补第 3 路，按优先级排序：**精确名 → state 注册表 → live 树名**）：
 *  1. **live 子代理树名**（`ctx.subagents.rootOf(leadAgent)` → `listDescendants(root.id, signal)`
 * 持久目录，冷成员也能发现）：`kind==='child'` 且树全名 `manager`/`manager-*`（顶层，不含 `/`）
 *     ⇒ `{id, name, channel:'subagents', via:'tree', activity?, mode?}`；`sendMessage` 可唤醒冷目标。
 *  2. **本工作区 state 注册表**（早期版本 ·  缺陷 1 根因修复）：DSH 0.2.2 里旧 DSH 创建的 teammate
 *     `0c30d723` 在树里**没有名字**（`namesOf`/`listDescendants` 的 name=session id）⇒ 树名路径永不命中，
 * 尽管 `state.json` 的 `chains/tickets[].managerSessionId` 明确登记了它。故第三路取
 *     `managerRegistryOf(options.workspace)` 的 id ∩ **live agents**（`ctx.get('agents').list()`）⇒
 *     `{id, name: 注册表 managerName|'manager', channel:'agent-inject', via:'registry'}`（需 inject 投递）；
 * 若同一 id 也在树行里，则保留树行的 `subagents` 通道并标 `via:'registry'`（能 subagents 投递更好）。
 *     **跨工作区隔离**：只读传入 `options.workspace` 的 state.json；不传 workspace 时本路跳过。
 *  3. 旧 DSH：`listMembersOf` 的 `role==='teammate'` 行 ⇒ `{id, name, channel:'team-message', via:'roster'}`。
 *
 * **永不抛**：服务缺失/调用抛错都只是少一条候选。
 *
 * @param {object} ctx
 * @param {object} leadAgent 精确 live 的秘书（树根）
 * @param {string} [name='manager'] 期望的总管名（`ticket.managerName`）
 * @param {{workspace?: string}} [options] `workspace` = 本工作区目录（注册表路径必需；缺省跳过该路）
 * @returns {Promise<Array<{id: string, name: string, channel: 'subagents'|'team-message'|'agent-inject', via: 'tree'|'registry'|'roster'}>>}
 */
export async function managerCandidates(ctx, leadAgent, name = 'manager', options = {}) {
  const wanted = typeof name === 'string' && name !== '' ? name : 'manager'
  const o = isObject(options) ? options : {}
  const workspace = typeof o.workspace === 'string' && o.workspace !== '' ? o.workspace : ''
  const rows = []
  const seen = new Set()
  const push = (row) => {
    if (!isObject(row)) return undefined
    const id = typeof row.id === 'string' ? row.id : ''
    if (id === '' || seen.has(id)) return undefined
    seen.add(id)
    rows.push(row)
    return row
  }

  // 1) 新 API：live 子代理树 + 持久目录（listDescendants 不激活会话也能发现成员）。
  try {
    const service = subagentsServiceOf(ctx)
    if (service && typeof service.listDescendants === 'function' && typeof service.rootOf === 'function' && isObject(leadAgent)) {
      let rootId
      try {
        const root = service.rootOf(leadAgent)
        rootId = isObject(root) && typeof root.id === 'string' && root.id !== '' ? root.id : undefined
      } catch {
        rootId = undefined
      }
      if (rootId !== undefined) {
        let list = []
        try {
          list = await service.listDescendants(rootId, neverAbortSignal())
        } catch {
          list = []
        }
        for (const row of Array.isArray(list) ? list : []) {
          if (!isObject(row) || row.kind !== 'child') continue
          const path = typeof row.path === 'string' ? row.path : ''
          if (!isManagerName(path)) continue
          push({
            id: row.id,
            name: path,
            channel: 'subagents',
            via: 'tree',
            ...(typeof row.activity === 'string' ? { activity: row.activity } : {}),
            ...(typeof row.mode === 'string' ? { mode: row.mode } : {}),
          })
        }
      }
    }
  } catch {
    /* fail-soft：新通道读不到就只剩注册表/旧通道 */
  }

  // 2) 早期版本  + 早期版本 [任务单 A]：本工作区持久注册表（state.managers 优先，兼容旧 tickets/chains）
  //    **不再要求 live**：冷成员也返回候选（channel='subagents-cold'，靠 sendMessage 按 Session id 冷恢复唤醒）。
  try {
    if (workspace !== '') {
      const registry = managerRegistryOf(workspace)
      if (registry.ok === true && registry.rows.length > 0) {
        const agentsService = serviceOf(ctx, 'agents')
        let live = []
        try {
          live = isObject(agentsService) && typeof agentsService.list === 'function' ? agentsService.list() : []
        } catch {
          live = []
        }
        const liveIds = new Set()
        for (const agent of Array.isArray(live) ? live : []) {
          const id = isObject(agent) && typeof agent.id === 'string' ? agent.id : ''
          if (id !== '') liveIds.add(id)
        }
        for (const row of registry.rows) {
          const id = row.sessionId
          const registeredName = typeof row.name === 'string' && row.name !== '' ? row.name : 'manager'
          const existing = rows.find(item => item.id === id)
          if (existing) {
            // 同一成员已在树里：保留树行（channel='subagents' 最适合投递），标记注册表归属。
            existing.via = 'registry'
            if (!isManagerName(existing.name)) existing.name = registeredName
            continue
          }
          const isLive = liveIds.has(id)
          push({
            id,
            name: registeredName,
            // 冷成员：subagents-cold（sendMessage 冷恢复）；live 但树里无名：agent-inject（早期版本口径）。
            channel: isLive ? 'agent-inject' : 'subagents-cold',
            via: 'registry',
            ...(isLive ? {} : { cold: true }),
          })
        }
      }
    }
  } catch {
    /* fail-soft：注册表读不到就只剩树名/旧通道 */
  }

  // 3) 旧 API：roster 的 teammate 行（旧环境/旧测试）。
  try {
    for (const row of listMembersOf(ctx, leadAgent)) {
      if (row?.role !== 'teammate') continue
      const rowName = typeof row.name === 'string' ? row.name : ''
      if (!isManagerName(rowName)) continue
      push({
        id: row.id,
        name: rowName,
        channel: 'team-message',
        via: 'roster',
        ...(typeof row.status === 'string' ? { status: row.status } : {}),
      })
    }
  } catch {
    /* fail-soft */
  }

  // 排序：精确名（= ticket.managerName）→ state 注册表 → 树名/roster。
  const rank = (row) => {
    if (row.name === wanted) return 0
    if (row.via === 'registry') return 1
    return 2
  }
  return rows.sort((a, b) => rank(a) - rank(b))
}

/**
 * 代 Lead 创建一个 teammate 总管（`context:'fresh'`、provider `spawn`）。
 *
 * 只有 Lead 能 spawn（服务端 `TEAM_LEAD_REQUIRED`），`caller` 必须是精确的 live Lead Agent；
 * teammate 继承 Lead 的 preset（无 preset 入参）⇒ 身份靠会话面（§2.1）。名字永久占用。
 *
 * 早期版本：新 DSH 已无 `spawnTeammate`（removed），teammate 由**模型的
 * `subagent(name=…)` 工具**创建（插件拿不到模型侧工具调用）⇒ 新环境返回
 * `{ok:false, code:'spawn-by-secretary'}`，由 index.js 的失败文案消费（D1.1 口径）。
 *
 * @param {object} ctx
 * @param {object} leadAgent 精确 live 的 Lead Agent
 * @param {{name?: string, description?: string, prompt?: string}} [options]
 * @returns {Promise<{ok: boolean, member?: object, code?: string, message?: string}>}
 */
export async function spawnManager(ctx, leadAgent, options = {}) {
  try {
    const service = teamsServiceOf(ctx)
    if (!service || typeof service.spawnTeammate !== 'function') {
      // 新 DSH：teammate 由秘书用 subagent(name="manager") 创建（插件不代建）。
      if (subagentsUsable(ctx)) {
        return {
          ok: false,
          code: 'spawn-by-secretary',
          message: '请秘书用 subagent(name="manager") 建总管（DSH 0.2.2 起不再有 spawn_teammate 工具）',
        }
      }
      return { ok: false, code: 'teams-unavailable', message: 'ctx.agentTeams.spawnTeammate 不可用（team 服务未安装）' }
    }
    if (!isObject(leadAgent)) {
      return { ok: false, code: 'lead-missing', message: '需要一个活跃的秘书会话才能 spawn teammate' }
    }
    const name = typeof options?.name === 'string' && options.name !== '' ? options.name : 'manager'
    const rawDescription = typeof options?.description === 'string' && options.description.trim() !== ''
      ? options.description.trim()
      : '总管：一条任务链一个'
    // 服务端校验：description 去空白后 1..200 字符（roster/README 已核实）。
    const description = rawDescription.length > 200 ? `${rawDescription.slice(0, 199)}…` : rawDescription
    const prompt = typeof options?.prompt === 'string' ? options.prompt : ''
    const result = await service.spawnTeammate(leadAgent, {
      name,
      description,
      prompt: [{ type: 'text', text: prompt }],
      context: 'fresh',
      provider: 'spawn',
      signal: neverAbortSignal(),
    })
    const member = isObject(result?.member) ? result.member : isObject(result) ? result : undefined
    if (!member) return { ok: false, code: 'spawn-no-member', message: 'spawnTeammate 没有返回成员行' }
    return { ok: true, member, code: 'spawned' }
  } catch (error) {
    return { ok: false, code: 'spawn-failed', message: errorText(error) }
  }
}

/**
 * 以某个 live 成员身份给另一个成员发消息（秘书→总管的排链工单载体；**新旧双模**）。
 *
 * 旧 DSH：`ctx.agentTeams.sendMessage(fromAgent, {target:<名>, content, signal})`（非成员会抛）。
 * 新 DSH：`ctx.subagents.sendMessage(sender, targetId, content, {signal})`
 * ——targetId 是**目标会话 id**（`managerCandidates` 的 `id`）；只剩名字时用 `resolveName` 解析
 * （解析结果与名字相同 ⇒ 树里没有该名，返回 `target-unresolved`）。消息正文仍是
 * `[{type:'text',text}]` 块数组（源码 `createAgentMessage` 已核实）。
 * 旧 API 存在时以旧通道为准（失败即 `send-failed`，不掉进新通道，保持旧语义）。
 *
 * @param {object} ctx
 * @param {object} fromAgent 精确 live 的发送方（秘书＝树根）
 * @param {string|{id?: string, name?: string}} target 目标（名字或候选行）
 * @param {string} text 消息正文
 * @returns {Promise<{ok: boolean, code?: string, channel?: 'team-message'|'subagents', targetId?: string, message?: string}>}
 */
export async function sendToMember(ctx, fromAgent, target, text) {
  try {
    if (!isObject(fromAgent)) return { ok: false, code: 'sender-missing', message: '需要一个 live 发送方 Agent' }
    const targetId = isObject(target) && typeof target.id === 'string' && target.id !== '' ? target.id : ''
    const targetName = typeof target === 'string'
      ? target
      : (isObject(target) && typeof target.name === 'string' ? target.name : '')
    if (targetName === '' && targetId === '') return { ok: false, code: 'target-missing', message: '缺少目标成员名/会话 id' }
    const content = [{ type: 'text', text: String(text ?? '') }]
    const signal = neverAbortSignal()

    // 1) 旧通道优先（旧环境语义不变：失败即 send-failed）。
    const legacy = teamsServiceOf(ctx)
    if (legacy && typeof legacy.sendMessage === 'function' && targetName !== '') {
      try {
        await legacy.sendMessage(fromAgent, { target: targetName, content, signal })
        return { ok: true, code: 'sent', channel: 'team-message' }
      } catch (error) {
        return { ok: false, code: 'send-failed', channel: 'team-message', message: errorText(error) }
      }
    }

    // 2) 新通道：subagents.sendMessage(sender, targetId, content, {signal})。
    const service = subagentsServiceOf(ctx)
    if (!service || typeof service.sendMessage !== 'function') {
      return { ok: false, code: 'teams-unavailable', message: 'ctx.agentTeams.sendMessage / ctx.subagents.sendMessage 都不可用' }
    }
    let resolvedId = targetId
    if (resolvedId === '') {
      if (typeof service.resolveName !== 'function') {
        return { ok: false, code: 'target-unresolved', channel: 'subagents', message: `没有会话 id，且 subagents.resolveName 不可用（${targetName}）` }
      }
      let resolved
      try {
        resolved = await service.resolveName(fromAgent, targetName, signal)
      } catch (error) {
        return { ok: false, code: 'target-unresolved', channel: 'subagents', message: `解析总管名失败：${errorText(error)}` }
      }
      if (typeof resolved !== 'string' || resolved === '' || resolved === targetName) {
        return { ok: false, code: 'target-unresolved', channel: 'subagents', message: `树里找不到名为 ${targetName} 的成员` }
      }
      resolvedId = resolved
    }
    await service.sendMessage(fromAgent, resolvedId, content, { signal })
    return { ok: true, code: 'sent', channel: 'subagents', targetId: resolvedId }
  } catch (error) {
    return { ok: false, code: 'send-failed', message: errorText(error) }
  }
}

/**
 * 早期版本：把冷总管拒收/不可恢复类错误归类为 `target-unresumable`。
 *
 * 新 DSH `subagents.sendMessage` 对「目标不是可继续成员 / 不在树里 / 根不在线」抛 SubagentError
 * （code: `NOT_RESUMABLE` / `CONTINUATION_UNAVAILABLE` / `UNAUTHORIZED` / `AGENT_NAME_NOT_FOUND`，
 * 消息如 `subagent "…" has no supported continuation state and cannot be resumed`、`agent "…" is not
 * a member of this subagent tree`、`agent has no active runtime owner`）。这类失败 ⇒ 注册表项失效
 * （index.js 负责删除并给 manager-missing 指引）。
 *
 * @param {unknown} error
 * @returns {'target-unresumable'|'send-failed'}
 */
function classifyColdSendError(error) {
  try {
    const code = isObject(error) && typeof error.code === 'string' ? error.code : ''
    if (['NOT_RESUMABLE', 'CONTINUATION_UNAVAILABLE', 'UNAUTHORIZED', 'AGENT_NAME_NOT_FOUND'].includes(code)) return 'target-unresumable'
    const message = errorText(error)
    if (/not resumable|cannot be resumed|has no supported continuation|no active runtime owner|is not a member of this subagent tree|absent from its creator catalog|tree root is not live|UNAUTHORIZED/i.test(message)) {
      return 'target-unresumable'
    }
    return 'send-failed'
  } catch {
    return 'send-failed'
  }
}

/**
 * 早期版本：按 **Session id 冷恢复**给总管投递（秘书→总管派单的冷通道）。
 *
 * 新 DSH 的 `ctx.subagents.sendMessage(sender, targetId, content, options)` 支持目标为**冷(未激活)**
 * 的可继续成员：只恢复目标本身（不激活创建祖先）。这正是重启后 inactive manager 的派单路径。
 * 失败分类见 `classifyColdSendError`（`target-unresumable` ⇒ 调用方清注册表 + manager-missing）。
 *
 * @param {object} ctx
 * @param {object} fromAgent 精确 live 的发送方（秘书＝树根）
 * @param {string} sessionId 目标会话 id（持久注册表里的 sessionId）
 * @param {string} text 消息正文
 * @returns {Promise<{ok: boolean, code?: string, channel?: 'subagents-cold', targetId?: string, message?: string}>}
 */
export async function sendToColdMember(ctx, fromAgent, sessionId, text) {
  try {
    if (!isObject(fromAgent)) return { ok: false, code: 'sender-missing', channel: 'subagents-cold', message: '需要一个 live 发送方 Agent（树根）' }
    const targetId = typeof sessionId === 'string' && sessionId !== '' ? sessionId : ''
    if (targetId === '') return { ok: false, code: 'target-missing', channel: 'subagents-cold', message: '缺少目标 sessionId' }
    const service = subagentsServiceOf(ctx)
    if (!service || typeof service.sendMessage !== 'function') {
      return { ok: false, code: 'teams-unavailable', channel: 'subagents-cold', message: 'ctx.subagents.sendMessage 不可用（team 服务未安装）' }
    }
    const content = [{ type: 'text', text: String(text ?? '') }]
    const signal = neverAbortSignal()
    await service.sendMessage(fromAgent, targetId, content, { signal })
    return { ok: true, code: 'sent', channel: 'subagents-cold', targetId }
  } catch (error) {
    return { ok: false, code: classifyColdSendError(error), channel: 'subagents-cold', message: errorText(error) }
  }
}

/**
 * live Agent → 会话 id（`session.header.id` → `session.id` → `id`；读不到 ⇒ ''；永不抛）。
 * 早期版本 Ring1 A2：暴露给冷通知调用方做「sender 会话 id」判定，避免各模块各写一套。
 * @param {object} agent
 * @returns {string}
 */
export function sessionIdOfLiveAgent(agent) {
  try {
    const header = isObject(agent) ? agent.session?.header : undefined
    if (isObject(header) && typeof header.id === 'string' && header.id !== '') return header.id
    const sessionId = isObject(agent) ? agent.session?.id : undefined
    if (typeof sessionId === 'string' && sessionId !== '') return sessionId
    const id = isObject(agent) ? agent.id : undefined
    return typeof id === 'string' ? id : ''
  } catch {
    return ''
  }
}

/**
 * 早期版本：解析一个可用于**冷投递**的 live 发送方（sender 必须与目标同树）。
 *
 * 优先级：`hintSessionId`（若 live 且未被排除）→ 顶层主会话（root/lead；无 parentSession 且
 * origin≠subagent）→ 任一 live agent（均排除 exclude）。
 * 早期版本 R4-B1：本函数=**单 sender 兼容面**（旧 seam/旧测试）；生产冷投递候选阶梯统一由
 * `coldSenderCandidatesOf`（6 级，本模块）提供 —— `chain-driver#sendColdInjection` 与
 * `createColdNoticeSender` 共用同一阶梯（旧注释「与 chain-driver 同口径」现已由单一实现兑现）。
 *
 * 早期版本 / 0.6.39 Ring1 A2：**sender 永不含 target**。
 * 缺陷根因：`hintSessionId` 调用点恒传目标 sessionId，target live 时旧实现把 hint 自身当 sender ⇒
 * DSH `sendMessage` 因 `sender.id===targetId` 抛 UNAUTHORIZED（'send_message requires another agent in
 * the subagent tree'）⇒ 归一出 `cold-unresolvable`：live 目标的冷通知必然失败、非 live 目标反而成功
 * （早期版本真机 10:26:48/10:26:52 + 早期版本 11:17:19 样本）。修法（最小）：hint 仅在 live **且 ≠**
 * `options.excludeSessionId` 时优先；否则按 root/lead → 任一 live（均排除目标）回退；无候选 ⇒
 * undefined，由调用方结构化失败（`cold-no-sender`）+ degradeColdNotice 降级。
 *
 * @param {object} ctx
 * @param {string} [hintSessionId]
 * @param {{excludeSessionId?:string}} [options] `excludeSessionId`=目标会话（sender 不得等于它）
 * @returns {object|undefined} live Agent（找不到 ⇒ undefined，永不抛）
 */
export function resolveLiveSender(ctx, hintSessionId, options = {}) {
  try {
    const opts = isObject(options) ? options : {}
    const excludeSessionId = typeof opts.excludeSessionId === 'string' ? opts.excludeSessionId.trim() : ''
    const isExcluded = (agent) => excludeSessionId !== '' && sessionIdOfLiveAgent(agent) === excludeSessionId
    const agents = (() => {
      try {
        return typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
      } catch {
        return undefined
      }
    })()
    if (agents === undefined || agents === null) return undefined
    if (typeof hintSessionId === 'string' && hintSessionId !== '' && typeof agents.get === 'function') {
      const direct = agents.get(hintSessionId)
      // 优先 hint（同树调用方语义），但 **hint 不能是目标自身**。
      if (isObject(direct) && !isExcluded(direct)) return direct
    }
    const list = typeof agents.list === 'function' ? agents.list().filter(isObject).filter((agent) => !isExcluded(agent)) : []
    // root/lead 优先（sender 与目标同树的最稳定选择）。
    const top = list.find((agent) => {
      const header = agent !== null && typeof agent === 'object' ? agent.session?.header : undefined
      if (!isObject(header)) return false
      return typeof header.parentSession !== 'string' && header.origin !== 'subagent'
    })
    return top ?? list[0]
  } catch {
    return undefined
  }
}

/** live Agent 是否顶层主会话（无 parentSession 且 origin≠subagent；只读；永不抛）。 */
function isTopLevelLiveAgentOf(agent) {
  try {
    const header = isObject(agent) ? agent.session?.header : undefined
    if (!isObject(header)) return false
    return typeof header.parentSession !== 'string' && header.origin !== 'subagent'
  } catch {
    return false
  }
}

/**
 * 早期版本 R4-B1：**冷投递 sender 候选阶梯唯一实现**（`溯源标记
 * ` 6 级阶梯下沉本模块；`createColdNoticeSender`（原 teams.resolveLiveSender 3 级）与
 * `chain-driver#sendColdInjection` 共用 ⇒ 候选口径「3 级 vs 6 级」两套收敛为一套）。
 *
 * 回退顺序（与旧 chain-driver 逐级同序/同 via 标签，⛔ 不改既有分类名）：
 *   ① `injectedSender`（调用方 resolver 注入）→ ② target live ⇒ rootOf(target) → ③ hint live ⇒ rootOf(hint)
 *   → ④ live 顶层根：listDescendants(rootId) 含 target ⇒ 该根提到最前 → ⑤ 全部 live 顶层根 → ⑥ 任意 live。
 * 约束：sender **永不含 target**（DSH `sendMessage` 对 sender.id===targetId 抛 UNAUTHORIZED）。
 * 服务/agent 列表可显式注入（chain-driver 测试 seam）或从 ctx 读取（生产）。
 *
 * @param {{ctx?:object, agents?:Array<object>|object, service?:object, targetSessionId?:string,
 *   hintSessionId?:string, injectedSender?:object}} [input]
 * @returns {Promise<Array<{agent:object, sessionId:string, via:string}>>} 去重有序候选（永不抛）
 */
export async function coldSenderCandidatesOf(input = {}) {
  const i = isObject(input) ? input : {}
  const targetSessionId = typeof i.targetSessionId === 'string' ? i.targetSessionId.trim() : ''
  const hintSessionId = typeof i.hintSessionId === 'string' ? i.hintSessionId.trim() : ''
  const ctx = isObject(i.ctx) ? i.ctx : undefined
  const service = isObject(i.service) ? i.service : (ctx === undefined ? undefined : subagentsServiceOf(ctx))
  const out = []
  const seen = new Set()
  const push = (agent, via) => {
    try {
      const sessionId = agent?.session?.header?.id
      if (typeof sessionId !== 'string' || sessionId === '' || seen.has(sessionId)) return
      // sender 永不含 target（DSH sendMessage 对 sender.id===targetId 抛 UNAUTHORIZED）。
      if (sessionId === targetSessionId) return
      seen.add(sessionId)
      out.push({ agent, sessionId, via })
    } catch {
      /* ignore */
    }
  }
  let live = []
  try {
    let agents = i.agents
    if (agents === undefined && ctx !== undefined) {
      try { agents = ctx.get?.('agents') } catch { agents = undefined }
    }
    if (Array.isArray(agents)) live = agents.filter(isObject)
    else if (isObject(agents) && typeof agents.list === 'function') live = agents.list().filter(isObject)
  } catch {
    live = []
  }
  const byId = new Map()
  for (const agent of live) {
    const id = agent?.session?.header?.id
    if (typeof id === 'string' && id !== '') byId.set(id, agent)
  }
  const rootOf = (agent) => {
    try {
      const root = typeof service?.rootOf === 'function' ? service.rootOf(agent) : undefined
      return isObject(root) ? root : undefined
    } catch {
      return undefined
    }
  }
  // ① 调用方注入的 sender 优先（测试/旧组装兼容）
  if (isObject(i.injectedSender)) push(i.injectedSender, 'injected-sender')
  // ② target 自身 live ⇒ 其树根
  const targetLive = byId.get(targetSessionId)
  if (isObject(targetLive)) push(rootOf(targetLive) ?? targetLive, 'rootOf(target)')
  // ③ hint（发起/所属会话）live ⇒ 其树根
  const hintLive = hintSessionId !== '' ? byId.get(hintSessionId) : undefined
  if (isObject(hintLive)) push(rootOf(hintLive) ?? hintLive, 'rootOf(hint)')
  // ④ 遍历 live 顶层根：listDescendants(rootId) 含 target ⇒ 该根提到最前（同树证据）
  const roots = live.filter((agent) => isTopLevelLiveAgentOf(agent))
  for (const root of roots) {
    const rootId = root?.session?.header?.id
    if (typeof rootId !== 'string' || rootId === '') continue
    try {
      if (typeof service?.listDescendants === 'function') {
        const rows = await service.listDescendants(rootId)
        const found = Array.isArray(rows) ? rows.find((row) => isObject(row) && row.id === targetSessionId) : undefined
        if (isObject(found)) {
          push(root, 'tree-root-of(target)')
          const index = out.findIndex((row) => row.sessionId === rootId)
          if (index > 0) {
            const [row] = out.splice(index, 1)
            out.unshift(row)
          }
        }
      }
    } catch {
      /* 目录读取失败 ⇒ 继续用其它候选 */
    }
    push(root, 'live-root')
  }
  // ⑤ 任意 live 兜底（旧行为：取顶层/第一个 live）
  for (const agent of live) push(agent, 'live-any')
  return out
}

/**
 * 团队注入消息构造（`injectToAgent`/`wakeAgent` 共用；字段逐字不变）。
 *
 * 抽出的唯一目的＝让“唤醒投递”复用同一 message 形状（注入来源标记/账号 + 结构化 provenance），
 * ⛔ 不改任何字段语义/顺序（旧 `injectToAgent` 行为逐字不变）。
 *
 * C-20261205-192 R1：投递原语层**统一 inject 信封**（单一装饰点之一）——
 *  - 文本 = `decorateInjectText(...)`：已带信封幂等；`[用户原话]`/`[宿主通知]` 原样；
 *    `[子agent反馈]` 仅 note 加信封；无 kind 的块只补 `[代码自动注入]`（任务卡/未知块不动）；
 *  - kind 顺序：`meta.injectKind` → 文本前缀兜底表 → 无（不装饰）；`meta.injectPtr` 可显式给指针。
 *
 * @param {string} text
 * @param {{chainId?:string, ticketId?:string, kind?:string, injectKind?:string, injectPtr?:string,
 *   point?:string, scopeId?:string}} [meta]
 * @returns {object}
 */
function buildAgentMessageOf(text, meta) {
  const metaObj = isObject(meta) ? meta : {}
  return {
    id: `superagent:team:${Date.now()}`,
    role: 'user',
    // 注入来源标记 + 统一信封：跨会话注入统一带标记（缺省=代码自动注入；
    // 已带 `[子agent反馈]`/`用户原文标记` 的块原样保留，⛔ 不叠加、不互串）。
    content: [{
      type: 'text',
      text: decorateInjectText(String(text ?? ''), {
        injectKind: metaObj.injectKind,
        injectPtr: metaObj.injectPtr,
        point: metaObj.point,
        chainId: metaObj.chainId,
        ticketId: metaObj.ticketId,
        scopeId: metaObj.scopeId,
      }),
    }],
    source: {
      kind: 'agent-message',
      form: 'relay',
      superagent: buildInjectionProvenanceSource({
        chainId: isObject(meta) ? meta.chainId : '',
        ticketId: isObject(meta) ? meta.ticketId : '',
        kind: isObject(meta) ? meta.kind : '',
      }),
    },
  }
}

/**
 * 直接给某个会话追加一条 user 消息（团队消息不可用时的兜底通道，也是链结束 T1 清理指令的通道）。
 * 只做 `agent.inject`（其次 `agent.steer`），拿不到就 fail-soft。
 *
 * 早期版本：新 API 双保险——`ctx.get('agents')` 取不到时再读 `ctx.agents`
 * 属性（cordis traceable 代理下两者可能不同）。
 *
 * @param {object} ctx
 * @param {string} sessionId 目标会话 id（总管 teammate 的会话 id ＝ 候选行的 `id`）
 * @param {string} text
 * @param {{chainId?:string, ticketId?:string, kind?:string}} [meta]
 * 早期版本b R1：可选来源元数据；有链号/工单号时在 source 里加结构化
 *   `superagent={plugin:'superagent',chainId,ticketId,kind}`（宿主 v4 保留 source 额外字段）。
 * @returns {{ok: boolean, code?: string, mode?: string, message?: string}}
 */
export function injectToAgent(ctx, sessionId, text, meta) {
  try {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, code: 'bad-session', message: '缺少目标 sessionId' }
    }
    const serviceOfAgents = () => {
      const fromGet = serviceOf(ctx, 'agents')
      if (isObject(fromGet)) return fromGet
      try {
        const direct = ctx?.agents
        return isObject(direct) ? direct : undefined
      } catch {
        return undefined
      }
    }
    const agents = serviceOfAgents()
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
    if (!isObject(agent)) return { ok: false, code: 'agent-missing', message: `找不到 live agent: ${sessionId}` }
    const message = buildAgentMessageOf(text, meta)
    if (typeof agent.inject === 'function') {
      agent.inject(message)
      return { ok: true, code: 'injected', mode: 'inject' }
    }
    if (typeof agent.steer === 'function') {
      agent.steer(message)
      return { ok: true, code: 'steered', mode: 'steer' }
    }
    return { ok: false, code: 'inject-unavailable', message: 'agent.inject/steer 都不可用' }
  } catch (error) {
    return { ok: false, code: 'inject-failed', message: errorText(error) }
  }
}

/**
 *  **真唤醒投递**（live agent）：
 * `followup` 优先（宿主语义=入 next-turn inbox 且 `wakeDriver` 起 turn），旧宿主无 `followup` 则退 `steer`
 * （next-step + wakeup）。
 *
 * 硬口径（⛔ 不得放宽）：
 *  - **⛔ 不调用 `agent.inject`**：`inject` 只入下一 step inbox、不唤醒（DSH `agent.ts:188-190`），
 * 把 inject 当成功＝W2a 要修的“排队到用户发话才到达”事故本身；
 *  - **⛔ 不吞错**：`followup/steer` 抛错 ⇒ `{ok:false, code:'wake-threw'}`（错误进 code/message，不伪造成功）；
 *  - running 态 ⇒ `followup` 只排下一 turn（宿主 `agent.ts:171-182/235-245`）⇒ 返回
 *    `mode:'followup-queued'`，**不得当作已起 turn**（调用方按“已投递/排队”如实记账）；
 *  - status 读不到（旧宿主）⇒ 按 idle 口径报 `followup`（调用不发生改变时无 queued 证据，不臆造）。
 *
 * @param {object} agent live Agent（`session.header` 由调用方先验 root）
 * @param {string} text 一行 + 指针（调用方组装，本函数不改文案）
 * @param {{chainId?:string, ticketId?:string, kind?:string}} [meta]
 * @returns {{ok:boolean, mode?:string, code?:string, message?:string, status?:string}|Promise<{ok:boolean, mode?:string, code?:string, message?:string, status?:string}>}
 * 同步对象；若宿主 `followup/steer` 返回 thenable，则返回 Promise（调用方 `await`），错误同样归一为 `wake-threw`。
 */
export function wakeAgent(agent, text, meta) {
  try {
    if (!isObject(agent)) return { ok: false, code: 'wake-agent-unavailable', message: '缺少 live agent' }
    const message = buildAgentMessageOf(text, meta)
    let status = ''
    try {
      status = typeof agent.status === 'string' ? agent.status : ''
    } catch {
      status = ''
    }
    const followup = typeof agent.followup === 'function' ? agent.followup : undefined
    const steer = followup === undefined && typeof agent.steer === 'function' ? agent.steer : undefined
    if (followup === undefined && steer === undefined) {
      return { ok: false, code: 'wake-method-unavailable', message: 'agent.followup/steer 都不可用' }
    }
    const mode = followup !== undefined
      ? (status === 'running' ? 'followup-queued' : 'followup')
      : (status === 'running' ? 'steer-queued' : 'steer')
    let returned
    try {
      returned = followup !== undefined ? agent.followup(message) : agent.steer(message)
    } catch (error) {
      return { ok: false, code: 'wake-threw', message: errorText(error), status }
    }
    if (returned !== null && typeof returned === 'object' && typeof returned.then === 'function') {
      return Promise.resolve(returned).then(
        () => ({ ok: true, code: 'woke', mode, status }),
        (error) => ({ ok: false, code: 'wake-threw', message: errorText(error), status }),
      )
    }
    return { ok: true, code: 'woke', mode, status }
  } catch (error) {
    return { ok: false, code: 'wake-threw', message: errorText(error) }
  }
}

/** 工单字段的安全文本化（缺字段给占位，绝不抛）。 */
function fieldText(value, fallback = '（未提供）') {
  if (typeof value === 'string' && value.trim() !== '') return value
  if (typeof value === 'number') return String(value)
  return fallback
}

/**
 * 纯函数：把 `route:'manager'` 的排链工单渲染成总管任务卡（秘书→总管第 1 级派单的正文）。
 *
 * 字段对齐设计稿 §3.0「秘书→总管工单字段」：标题 /用户原文标记逐字 / 目标与范围 / 验收与证据 /
 * 禁止事项 / 第一步（按插件注入的总管提示词执行：评估可行性、chain_create 排链、逐环派执行者、链结束 T1 清理）。
 *
 * 环3（2)）：可选 `options.contextInjection`（F6 任务 ctx 注入块；已由
 * `context-inject.js#buildTicketManagerCardInjection` 按总管 400K 预算构造，含块头/来源/摘要标注）。
 * 语义：**旧调用（无 options）输出逐字不变**；有注入块 ⇒ 在末尾追加独立段落（⛔ 改写旧正文）。
 *
 * @param {object} ticket 排链工单（state.json 形状）
 * @param {{contextInjection?:string}} [options]
 * @returns {string}
 */
export function buildManagerAssignmentCard(ticket, options) {
  try {
    const id = fieldText(ticket?.id, '（未知工单号）')
    const title = fieldText(ticket?.title, '（未命名排链工单）')
    const verbatim = fieldText(ticket?.verbatim, '（未提供：请向秘书确认用户原话）')
    const task = fieldText(ticket?.task)
    const delivery = fieldText(ticket?.delivery, '（未提供：按总管默认口径给出验收与证据要求）')
    const lines = [
      `【fw supreagent 排链工单】${id} · ${title}`,
      '',
      '## 用户原话',
      verbatim,
      '',
      '## 目标与范围',
      task,
      '',
      '## 验收与证据要求',
      delivery,
      '',
      '## 禁止事项',
      '- 不自动合并、不做树合并（worktree/分支合回主树须用户明话）。',
      '- 不越界：只做本工单声明的范围，不碰工作区之外的文件。',
      '- 不改插件（plugin/）、不改全局配置/preset/skill。',
      '',
      '## 你的第一步',
      '按插件注入的总管提示词执行：先评估可行性并回秘书确认口径，再 chain_create 排链、逐环 ticket_create(route=executor) 派发；链结束做 T1 清理并把交接摘要发秘书。',
    ]
    // F6 环3：任务 ctx 注入块（可选；调用方未传 ⇒ 旧卡逐字不变）。
    const ctxBlock = typeof options?.contextInjection === 'string' ? options.contextInjection.trim() : ''
    if (ctxBlock !== '') {
      lines.push('')
      lines.push('## 任务 ctx 注入（F6 · 代码自动注入）')
      lines.push('以下为本工单对应任务的 ctx 内容（收件方=总管，预算 400K tokens；超限已按「从后往前读满+机械摘要」构造，摘要部分⛔ 不可当逐字依据）：')
      lines.push(ctxBlock)
    }
    return lines.join('\n')
  } catch {
    return '【fw supreagent 排链工单】（任务卡渲染失败：请直接读 state.json 里该工单的 title/verbatim/task/delivery）'
  }
}
