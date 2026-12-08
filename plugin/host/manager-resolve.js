// plugin/host/manager-resolve.js — 总管名字解析**单一实现**（T-20261205-668 / R2）
//
// 真机缺陷（C-20261205-183，证据 `.superagent/tmp/ctxfix/manager-binding-bug.md`）：
//   `chain_create` 按名字解析总管时只读 `state.managers` 并取数组**第一条**；而 `state.managers`
//   是**追加写**（managers.js:149 `rows.push(row)`）⇒ 旧同名行永远在前 ⇒ 新 live 总管被跳过、
//   旧会话被钉进 `chain.managerSessionId`（I4/I1 投递 cold-unresumable、审阅 review/not-allowed）。
//
// 本模块是「按名解析总管」的**单一实现**（链创建 / 票派单共用同一纯核心）：
//  - `pickManagerCandidateOf`：纯选择核心（无 IO、永不抛；直接单测）；
//  - `resolveManagerBindingOf`：ctx 编排（显式 sessionId 快路径**逐字不变** + live 树候选 +
//    宿主归档剔除 + 同名歧义 fail-closed）。
//
// 选择算法（确定性，R2 口径 §R2.1）：
//  1) raw 精确命中已注册 sessionId（state.managers / 各链 managers[] / chain.managerSessionId）
//     ⇒ 直接返回 `session-id:*`（显式 id 优先，行为零变化）；
//  2) 名字路径：`teams.managerCandidates`（live 子代理树优先）+ state 证据（注册表 / 链 managers[] /
//     旧链 managerName 兼容）；
//  3) 过滤：宿主归档集合命中即剔除（`undefined`＝不可得，⛔ 不得当空集语义）；行级 archived/archivedAt 命中即剔除；
//  4) 按 sessionId 去重（保留 via 信息更全者）；
//  5) 0 个 ⇒ `manager-name-unresolved`；1 个 ⇒ 采用；
//  6) ≥2 个：恰好 1 个 live（via==='tree' 或 registry 且非 cold）⇒ 采用该 live 行；
//     否则 `manager-name-ambiguous`（回显全候选，⛔ 不静默取旧行，零写入）；
//  7) 超龄（>24h，按**原始 state.managers 行** updatedAt/addedAt）**只标** stale/ageHours，⛔ 不剔除、
//     ⛔ 不新增 lastSeenAt（updatedAt 不是最后活跃时间；见 R1 §8）。
//
// 边界（硬）：⛔ 不改 state/事件 kind/settings/schemaVersion；⛔ 新增 lastSeenAt；⛔ 按年龄剔除。
// 约束：零 `@deepseek-ai/*` import；所有导出永不抛。

import { textOf } from './status-normalize.js'
import { readState } from './storage.js'
import { archivedSessionIdsOfCtx } from './workspace-registry.js'
import { managerCandidates } from './teams.js'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 同名多候选且无唯一 live ⇒ fail-closed 错误码（链创建 / 票派单共用）。 */
export const MANAGER_NAME_AMBIGUOUS = 'manager-name-ambiguous'
/** 名字解析不到任何会话（沿用现状文案/指引）。 */
export const MANAGER_NAME_UNRESOLVED = 'manager-name-unresolved'

/** 超龄阈值：只标记 stale，⛔ 按年龄剔除（R1 §4.5 / §8）。 */
export const MANAGER_STALE_MS = 24 * 60 * 60 * 1000

/** via 优先级（同 sessionId 去重时保留信息更全的行；tree 最高，注册表次之）。 */
const VIA_SCORE = Object.freeze({ tree: 5, registry: 4, 'state-registry': 3, 'chain-managers': 2, chain: 1, roster: 1 })

/** 会话 id 归一化（`{id}` / string 兼容；非串/空 ⇒ ''）。 */
function idTextOf(value) {
  try {
    if (typeof value === 'string') return textOf(value)
    if (isObject(value) && typeof value.id === 'string') return textOf(value.id)
    return ''
  } catch {
    return ''
  }
}

/** 归档集合归一：string ⇒ [x]；Iterable ⇒ 数组；不可得/非法 ⇒ `undefined`（⛔ 当空集）。 */
function archivedSetOf(value) {
  try {
    if (value === undefined || value === null) return undefined
    if (typeof value === 'string') return new Set([value])
    if (typeof value[Symbol.iterator] === 'function') {
      const out = new Set()
      for (const item of value) {
        if (typeof item === 'string' && item !== '') out.add(item)
      }
      return out
    }
    return undefined
  } catch {
    return undefined
  }
}

/** now 归一为毫秒数（number / Date / ISO 串；非法 ⇒ Date.now()）。 */
function nowMsOf(value) {
  try {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (value instanceof Date) {
      const ms = value.getTime()
      return Number.isFinite(ms) ? ms : Date.now()
    }
    if (typeof value === 'string' && value.trim() !== '') {
      const ms = Date.parse(value)
      return Number.isFinite(ms) ? ms : Date.now()
    }
    return Date.now()
  } catch {
    return Date.now()
  }
}

/** ISO 串 ⇒ 毫秒数（非法/空 ⇒ undefined；⛔ 不默认 now）。 */
function isoMsOf(value) {
  try {
    const text = textOf(value)
    if (text === '') return undefined
    const ms = Date.parse(text)
    return Number.isFinite(ms) ? ms : undefined
  } catch {
    return undefined
  }
}

/** via 分数（去重时保留更高分；同级保留先到者）。 */
function viaScoreOf(candidate) {
  const score = VIA_SCORE[candidate.via]
  return typeof score === 'number' ? score : 0
}

/** 候选是否 live：树成员，或注册表行且未被判冷（`cold!==true`）。 */
function isLiveOf(candidate) {
  return candidate.via === 'tree' || (candidate.via === 'registry' && candidate.cold !== true)
}

/**
 * 候选来源 source 字符串（写审计 `chain/create.managerBinding` / 返回体）。
 *  - `live:tree`：树成员（含「树成员同时登记在注册表」——teams.js:824-830 会把 via 改写为 registry，
 *    但 channel 仍为 `subagents`，据此保留树来源，避免 A1 事故场景被降级成 live:registry）；
 *  - `live:registry`：注册表命中且 live（`agents.list` 内有、树里无名 ⇒ channel=agent-inject）；
 *  - `name:registry`：仅注册表命中（冷/无法判活，保持 m180 现有 source 值）；
 *  - `name:chain-managers` / `name:chain`：链环行 / 旧链链级名（state-only 兼容路径）；
 *  - `name:roster`：旧 roster。
 */
function sourceOf(candidate) {
  try {
    if (candidate.via === 'tree') return 'live:tree'
    if (candidate.via === 'registry') {
      if (candidate.cold === true) return 'name:registry'
      return candidate.channel === 'subagents' ? 'live:tree' : 'live:registry'
    }
    if (candidate.via === 'chain-managers') return 'name:chain-managers'
    if (candidate.via === 'chain') return 'name:chain'
    if (candidate.via === 'roster') return 'name:roster'
    return 'name:registry'
  } catch {
    return 'name:registry'
  }
}

/** 归一化一条候选（保留 id/name/via/channel/cold/archived 标记/时间戳；非法 ⇒ undefined）。 */
function normalizeCandidateOf(row, wantedName) {
  try {
    if (!isObject(row)) return undefined
    const id = idTextOf(row.id ?? row.sessionId)
    if (id === '') return undefined
    const name = textOf(row.name) || wantedName
    const via = textOf(row.via) || 'registry'
    const archivedAt = textOf(row.archivedAt)
    return {
      id,
      name,
      via,
      ...(textOf(row.channel) === '' ? {} : { channel: textOf(row.channel) }),
      ...(row.cold === true ? { cold: true } : {}),
      ...(row.archived === true ? { archived: true } : {}),
      ...(archivedAt === '' ? {} : { archivedAt }),
      ...(textOf(row.updatedAt) === '' ? {} : { updatedAt: textOf(row.updatedAt) }),
      ...(textOf(row.addedAt) === '' ? {} : { addedAt: textOf(row.addedAt) }),
    }
  } catch {
    return undefined
  }
}

/** 超龄只标记：有原始时间戳才计算 stale/ageHours（⛔ 不默认 now 造「刚活跃」假象）。 */
function decorateStaleOf(candidate, nowMs) {
  const timeMs = isoMsOf(candidate.updatedAt) ?? isoMsOf(candidate.addedAt)
  if (timeMs === undefined) return candidate
  const ageHours = Math.round(((nowMs - timeMs) / 3_600_000) * 10) / 10
  return {
    ...candidate,
    ageHours,
    stale: nowMs - timeMs > MANAGER_STALE_MS,
  }
}

/** 错误载荷里的候选回显（sessionId/name/via/cold/updatedAt/stale/ageHours；⛔ 内部候选对象不外泄）。 */
function candidateEchoOf(candidate) {
  return {
    sessionId: candidate.id,
    name: candidate.name,
    via: candidate.via,
    ...(candidate.cold === true ? { cold: true } : {}),
    ...(candidate.updatedAt === undefined ? {} : { updatedAt: candidate.updatedAt }),
    ...(candidate.ageHours === undefined ? {} : { ageHours: candidate.ageHours }),
    ...(candidate.stale === true ? { stale: true } : {}),
  }
}

/** 成功载荷（`sessionId/name/source/candidate`；candidate 保留 id 供票派单写票面）。 */
function okResultOf(candidate) {
  return {
    ok: true,
    sessionId: candidate.id,
    name: candidate.name,
    source: sourceOf(candidate),
    candidate,
  }
}

/** 恢复指引（含「显式传 manager=<sessionId>」硬串，供错误载荷/派单通知复用）。 */
function nextActionsOf(wantedName) {
  const name = textOf(wantedName) || 'manager-<链短号>'
  return [
    '显式传 manager=<sessionId>（用真实会话 id 覆盖名字解析；⛔ 不猜旧行）',
    `或先 subagent(name="${name}") 建唯一总管并用 superagent_chain_managers_set 注册，确认同名旧行已归档后重试`,
  ]
}

/**
 * 纯选择核心（无 IO；`chain_create` / 票派单共用；永不抛）。
 *
 * @param {Array<{id?:string, sessionId?:string, name?:string, via?:string, channel?:string, cold?:boolean,
 *   archived?:boolean, archivedAt?:string, updatedAt?:string, addedAt?:string}>} candidates
 * @param {{wantedName?:string, archivedSessionIds?:Iterable<string>|string|undefined, now?:number|Date|string}} [options]
 *   `archivedSessionIds` 缺省/`undefined` = 宿主归档集合不可得 ⇒ 不做归档剔除（⛔ 当空集）；`[]` = 可得且为空。
 * @returns {{ok:true, sessionId:string, name:string, source:string, candidate:object}
 *   | {ok:false, code:string, candidates:object[], nextActions:string[], message:string}}
 */
export function pickManagerCandidateOf(candidates, options = {}) {
  try {
    const opts = isObject(options) ? options : {}
    const wantedName = textOf(opts.wantedName)
    const archivedSet = archivedSetOf(opts.archivedSessionIds)
    const nowMs = nowMsOf(opts.now)
    if (wantedName === '') {
      return {
        ok: false,
        code: MANAGER_NAME_UNRESOLVED,
        candidates: [],
        nextActions: nextActionsOf(''),
        message: '总管名为空：无法解析会话（⛔ 不猜默认名）',
      }
    }
    const lower = wantedName.toLowerCase()
    const byId = new Map()
    for (const raw of Array.isArray(candidates) ? candidates : []) {
      const candidate = normalizeCandidateOf(raw, wantedName)
      if (candidate === undefined) continue
      if (candidate.name.toLowerCase() !== lower) continue
      if (candidate.archived === true || candidate.archivedAt !== undefined) continue
      if (archivedSet !== undefined && archivedSet.has(candidate.id)) continue
      const existing = byId.get(candidate.id)
      if (existing === undefined || viaScoreOf(candidate) > viaScoreOf(existing)) byId.set(candidate.id, candidate)
    }
    const list = [...byId.values()].map(candidate => decorateStaleOf(candidate, nowMs))
    if (list.length === 0) {
      return {
        ok: false,
        code: MANAGER_NAME_UNRESOLVED,
        candidates: [],
        nextActions: nextActionsOf(wantedName),
        message: `chain_create: 解析不到总管 "${wantedName}" 的会话（已查 live 子代理树 / state.managers 注册表 / 各链 managers[] / 各链 managerName）。先 subagent(name="${wantedName}") 建总管并注册（superagent_chain_managers_set 或派单注册）再建链；⛔ 不接受未注册的名字（否则链上的 managerSessionId 会是假 id，审阅照样不可用）。`,
      }
    }
    if (list.length === 1) return okResultOf(list[0])
    const live = list.filter(isLiveOf)
    if (live.length === 1) return okResultOf(live[0])
    return {
      ok: false,
      code: MANAGER_NAME_AMBIGUOUS,
      candidates: list.map(candidateEchoOf),
      nextActions: nextActionsOf(wantedName),
      message: `总管名 "${wantedName}" 同名去重后命中 ${list.length} 个不同会话（live=${live.length}），无法唯一判定 ⇒ fail-closed（⛔ 不静默取旧行；零写入）。候选：${list.map(row => `${row.id}${row.ageHours === undefined ? '' : `(ageHours=${row.ageHours})`}`).join(' / ')}。请显式传 manager=<sessionId>（或先归档/清理同名旧行后重试）。`,
    }
  } catch {
    return {
      ok: false,
      code: MANAGER_NAME_UNRESOLVED,
      candidates: [],
      nextActions: [],
      message: '解析总管名时异常（fail-closed；⛔ 不产假 id）',
    }
  }
}

/**
 * 显式 sessionId 快路径（逐字沿用旧 `resolveChainManagerBindingOf` step ①）：只认已注册 id。
 * 命中 ⇒ `session-id:*`（**不**做归档剔除 —— 显式 id 优先，行为不变）。
 * @returns {{ok:true, sessionId:string, name:string, source:string}|undefined}
 */
function explicitSessionBindingOf(state, value) {
  const managersArr = Array.isArray(state?.managers) ? state.managers.filter(isObject) : []
  const chainsArr = isObject(state?.chains) ? Object.values(state.chains).filter(isObject) : []
  for (const row of managersArr) {
    if (textOf(row.sessionId) !== value) continue
    return { ok: true, sessionId: value, name: textOf(row.name) || value, source: 'session-id:registry' }
  }
  for (const chain of chainsArr) {
    for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
      if (isObject(row) && textOf(row.sessionId) === value) {
        return { ok: true, sessionId: value, name: textOf(row.name) || value, source: 'session-id:chain-managers' }
      }
    }
    if (textOf(chain.managerSessionId) === value) {
      return { ok: true, sessionId: value, name: textOf(chain.managerName) || value, source: 'session-id:chain' }
    }
  }
  return undefined
}

/**
 * state 证据候选（注册表 + 链环行 + 旧链链级名；state-only，⛔ 不判 live）。
 * 注册表行标 `via:'state-registry'`：state 本身无法证明会话仍 live（live 判定只信 `teams.managerCandidates`）。
 */
function stateEvidenceCandidatesOf(state, wantedName) {
  const out = []
  const lower = wantedName.toLowerCase()
  const chainsArr = isObject(state?.chains) ? Object.values(state.chains).filter(isObject) : []
  const managersArr = Array.isArray(state?.managers) ? state.managers.filter(isObject) : []
  for (const row of managersArr) {
    if (textOf(row.name).toLowerCase() !== lower) continue
    const id = textOf(row.sessionId)
    if (id === '') continue
    out.push({
      id,
      name: textOf(row.name) || wantedName,
      via: 'state-registry',
      ...(textOf(row.registeredAt) === '' ? {} : { addedAt: textOf(row.registeredAt) }),
    })
  }
  for (const chain of chainsArr) {
    for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
      if (!isObject(row) || textOf(row.name).toLowerCase() !== lower) continue
      if (textOf(row.archivedAt) !== '' || row.archived === true) continue
      const id = textOf(row.sessionId)
      if (id === '') continue
      out.push({
        id,
        name: textOf(row.name) || wantedName,
        via: 'chain-managers',
        ...(textOf(row.registeredAt) === '' ? {} : { addedAt: textOf(row.registeredAt) }),
      })
    }
    if (textOf(chain.managerName).toLowerCase() !== lower) continue
    const id = textOf(chain.managerSessionId)
    if (id === '') continue
    out.push({ id, name: textOf(chain.managerName) || wantedName, via: 'chain' })
  }
  return out
}

/**
 * 把**原始 state.managers 行**的时间戳挂到候选上（只补缺；⛔ 不信任 `listManagers` 补的 nowIso()）。
 * 供 stale/ageHours 只标记用。
 */
function attachRawTimestampsOf(rows, state) {
  const times = new Map()
  for (const row of Array.isArray(state?.managers) ? state.managers : []) {
    if (!isObject(row)) continue
    const id = textOf(row.sessionId)
    if (id === '') continue
    const updatedAt = textOf(row.updatedAt)
    const addedAt = textOf(row.addedAt)
    if (updatedAt === '' && addedAt === '') continue
    times.set(id, {
      ...(updatedAt === '' ? {} : { updatedAt }),
      ...(addedAt === '' ? {} : { addedAt }),
    })
  }
  if (times.size === 0) return
  for (const row of rows) {
    if (!isObject(row)) continue
    const time = times.get(idTextOf(row.id))
    if (time === undefined) continue
    if (textOf(row.updatedAt) === '' && time.updatedAt !== undefined) row.updatedAt = time.updatedAt
    if (textOf(row.addedAt) === '' && time.addedAt !== undefined) row.addedAt = time.addedAt
  }
}

/**
 * ctx 编排解析（async；供 `chain_create` / `chain_create_from_plan` 调用；永不抛）。
 *
 * @param {object} ctx 插件 ctx（`teams.managerCandidates` / `archivedSessionIdsOfCtx` 用）
 * @param {object|undefined} exec 工具执行上下文（`exec.agent` = live 树根）
 * @param {string} workspace 工作区目录（注册表 + 当前环候选）
 * @param {string} raw 总管名或 sessionId
 * @param {{state?:object, archivedSessionIds?:Iterable<string>|string|undefined, now?:number|Date|string}} [options]
 *   `state`：事务内传入**同一事务的 live state**（保留读-写窗口防漂移）；缺省 ⇒ 只读现盘。
 *   `archivedSessionIds`：显式给定时（含 `undefined`）原样使用；缺省 ⇒ `archivedSessionIdsOfCtx(ctx)`。
 * @returns {Promise<object>} `pickManagerCandidateOf` 结果；显式 id 命中时为 `{ok:true,sessionId,name,source}`。
 */
export async function resolveManagerBindingOf(ctx, exec, workspace, raw, options = {}) {
  try {
    const value = textOf(raw)
    if (value === '') {
      return { ok: false, code: 'manager-name-invalid', message: 'chain_create: `manager` 不能为空' }
    }
    const opts = isObject(options) ? options : {}
    let state = isObject(opts.state) ? opts.state : undefined
    if (state === undefined) {
      try {
        state = await readState(workspace)
      } catch {
        state = {}
      }
    }
    const stateDoc = isObject(state) ? state : {}
    // ① 显式 sessionId：逐字沿用旧行为（⛔ 归档剔除；⛔ 改 source）。
    const exact = explicitSessionBindingOf(stateDoc, value)
    if (exact !== undefined) return exact
    // ② 名字路径：live 树候选优先 + state 证据（链 managers[] / 旧链 managerName）。
    const candidates = []
    try {
      const rows = await managerCandidates(ctx, exec?.agent, value, { workspace })
      for (const row of Array.isArray(rows) ? rows : []) candidates.push(row)
    } catch {
      /* fail-soft：服务缺失 ⇒ 只剩 state 证据 */
    }
    for (const row of stateEvidenceCandidatesOf(stateDoc, value)) candidates.push(row)
    attachRawTimestampsOf(candidates, stateDoc)
    const archivedSessionIds = Object.hasOwn(opts, 'archivedSessionIds')
      ? opts.archivedSessionIds
      : archivedSessionIdsOfCtx(ctx)
    return pickManagerCandidateOf(candidates, {
      wantedName: value,
      archivedSessionIds,
      ...(opts.now === undefined ? {} : { now: opts.now }),
    })
  } catch {
    return {
      ok: false,
      code: MANAGER_NAME_UNRESOLVED,
      candidates: [],
      nextActions: nextActionsOf(textOf(raw)),
      message: '解析总管会话时异常（fail-closed；⛔ 不产假 id）',
    }
  }
}
