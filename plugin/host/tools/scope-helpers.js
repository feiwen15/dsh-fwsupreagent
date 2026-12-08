// plugin/host/tools/scope-helpers.js — 跨族共享 helper（scope 区内的绑定/授权文档/Q12 审核/废弃门）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （2105–2108、2116–2162、2202–2235、2317–2696、3619–3620、4545–4654、4695–4750），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { fail, stringArg } from './args.js'
import { fireHookResult } from './hook-state.js'
import { readState } from '../storage.js'
import { workspaceKeyOf } from '../workspace-root.js'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import * as contextRefs from '../context-refs.js'
import { scopeActivityOf } from '../idle-activation.js'
import * as scopes from '../scopes.js'
import { applyChainDrivenItemStatesOf } from '../scope-item-driver.js'
import { SCOPE_AUDIT_KINDS } from '../scope-audit.js'

const isScopeObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 早期版本 R6 [N6]：scope 面字符串归一（非字符串 ⇒ ''；只用于预绑定/描述口径，不改既有工具逻辑）。 */
const textOfScope = (value) => (typeof value === 'string' ? value : '')

// [O3-R1] 以下接原 tools-main.js:2116–2162 段（同一族，逐字移动）。

/**
 * 早期版本b / 0.6.41 环1 R1：`scope_update` 绑定目标的**硬校验**（存在 / 非归档 / 本工作区归属）。
 * N-4 R2：可选 `options.enforceSingleOwner` ⇒ 追加**单一归属**硬校验（目标链/票已被其它 scope 绑定 ⇒ 拒绝）。
 * ⛔ 只读：不写 state、不改目标实体；校验错误一律返回结构化 `{ok:false, code, message}`（不 throw）。
 * @param {object} state 账本（读视图或事务内 live 均可；只读访问）
 * @param {string} workspace 当前工作区
 * @param {'chain'|'ticket'} kind
 * @param {string} id 目标 id
 * @param {{enforceSingleOwner?:boolean, scopes?:object[], selfScopeId?:string}} [options]
 * @returns {{ok:true, kind:string, id:string, row:object} | {ok:false, code:string, message:string}}
 */
function validateBindTargetOf(state, workspace, kind, id, options = {}) {
  const verdict = validateBindTargetEntityOf(state, workspace, kind, id)
  if (verdict.ok !== true) return verdict
  // N-4 R2：单一归属（用户「票和任务链单一scope」；扫描含已归档 ⇒ 归档不撤销绑定，仅约束新写入）。
  if (options?.enforceSingleOwner === true) {
    const ownerCheck = validateSingleOwnerOf(Array.isArray(options.scopes) ? options.scopes : [], kind, id, textOfScope(options.selfScopeId))
    if (ownerCheck.ok !== true) return ownerCheck
  }
  return verdict
}

/**
 * N-4 R2：单一归属判定（纯函数包装；扫描全部 scope 含归档；同 scope 幂等放行）。
 * @param {object[]} scopesList scope 行（归一化行或账本行；只读）
 * @param {'chain'|'ticket'} kind
 * @param {string} targetId
 * @param {string} selfScopeId 当前写入方 scope（命中占用方且相同 ⇒ 放行；空 ⇒ 无自我）
 * @returns {{ok:true, owner:object|null} | {ok:false, code:string, message:string, occupiedBy:object, targetKind:string, targetId:string, ledgerUnchanged:true}}
 */
function validateSingleOwnerOf(scopesList, kind, targetId, selfScopeId) {
  const owner = scopes.scopeBindingOwnerOf(scopesList, kind, targetId)
  if (owner === null) return { ok: true, owner: null }
  const self = textOfScope(selfScopeId)
  if (self !== '' && owner.scopeId === self) return { ok: true, owner }
  const targetLabel = kind === 'chain' ? '链' : '票'
  return {
    ok: false,
    code: 'scope/target-bound-elsewhere',
    message: `${targetLabel} ${targetId} 已被其它 scope 绑定（占用方 scope=${owner.scopeId}${owner.archived === true ? '（已归档）' : ''} item=${owner.itemKey === '' ? '-' : owner.itemKey}）⇒ ⛔ 单一归属：同一链/票只能属于一个 scope（不抢旧绑定、不迁移历史绑定；改绑需先人工处理占用方）`,
    occupiedBy: { scopeId: owner.scopeId, itemKey: owner.itemKey, archived: owner.archived },
    targetKind: kind,
    targetId,
    ledgerUnchanged: true,
  }
}

// [O3-R1] 以下接原 tools-main.js:2202–2235 段（同一族，逐字移动）。

function validateBindTargetEntityOf(state, workspace, kind, id) {
  const workspaceKey = workspaceKeyOf(workspace)
  const sameWorkspaceOf = (root) => {
    const key = workspaceKeyOf(root)
    return key === '' || workspaceKey === '' ? true : key === workspaceKey
  }
  if (kind === 'chain') {
    const chainsMap = isScopeObject(state?.chains) ? state.chains : {}
    const chain = isScopeObject(chainsMap[id]) ? chainsMap[id] : undefined
    if (chain === undefined) {
      return { ok: false, code: 'scope/bind-chain-not-found', message: `链 ${id} 不在本工作区账本（不存在或已归档/已摘除）；⛔ 不新建链、不跨区绑定` }
    }
    if (chain.archived === true || (typeof chain.archivedAt === 'string' && chain.archivedAt !== '')) {
      return { ok: false, code: 'scope/bind-chain-archived', message: `链 ${id} 已归档（archived/archivedAt），⛔ 不可绑定到 scope 项` }
    }
    if (!sameWorkspaceOf(chain.workspaceRoot)) {
      return { ok: false, code: 'scope/bind-chain-cross-workspace', message: `链 ${id} 属于其它工作区（workspaceRoot=${String(chain.workspaceRoot)}），⛔ 不可跨工作区绑定` }
    }
    return { ok: true, kind, id, row: chain }
  }
  const ticketsMap = isScopeObject(state?.tickets) ? state.tickets : {}
  const ticket = isScopeObject(ticketsMap[id]) ? ticketsMap[id] : undefined
  if (ticket === undefined) {
    return { ok: false, code: 'scope/bind-ticket-not-found', message: `票 ${id} 不在本工作区账本（不存在或已归档/已摘除）；⛔ 不新建票、不跨区绑定` }
  }
  if (ticket.archived === true || (typeof ticket.archivedAt === 'string' && ticket.archivedAt !== '')) {
    return { ok: false, code: 'scope/bind-ticket-archived', message: `票 ${id} 已归档（archived/archivedAt），⛔ 不可绑定到 scope 项` }
  }
  if (!sameWorkspaceOf(ticket.workspaceRoot)) {
    return { ok: false, code: 'scope/bind-ticket-cross-workspace', message: `票 ${id} 属于其它工作区（workspaceRoot=${String(ticket.workspaceRoot)}），⛔ 不可跨工作区绑定` }
  }
  return { ok: true, kind, id, row: ticket }
}

// [O3-R1] 以下接原 tools-main.js:2317–2696 段（同一族，逐字移动）。

/**
 * 授权文档识别（工作区内 `docs/授权范围-*.md`；按声明顺序取首个命中；**零 IO**）。
 * 入参＝各入口已解析的 entries 组（链级在前、环级按序；`contextRefs.validateContextRefs` 产物）。
 * ⛔ 工作区外/其它目录/任意 md 一律不认（避免把普通文档当授权）。
 * @param {string} workspace
 * @param {Array<Array<object>>} entryGroups
 * @returns {{ok:boolean, ref:string, absolutePath:string, count:number}}
 */
function authorizationDocOf(workspace, entryGroups) {
  const matches = []
  for (const group of Array.isArray(entryGroups) ? entryGroups : []) {
    for (const entry of Array.isArray(group) ? group : []) {
      if (!isScopeObject(entry)) continue
      const absolutePath = typeof entry.absolutePath === 'string' ? entry.absolutePath : ''
      if (absolutePath === '') continue
      const rel = relative(workspace, absolutePath).replace(/\\/g, '/')
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
      if (/^docs\/授权范围-[^/]+\.md$/i.test(rel)) matches.push({ ref: rel, absolutePath })
    }
  }
  return {
    ok: matches.length > 0,
    ref: matches.length > 0 ? matches[0].ref : '',
    absolutePath: matches.length > 0 ? matches[0].absolutePath : '',
    count: matches.length,
  }
}

/**
 * `scope/required` 拒绝体（无活跃 scope + 无授权文档；**零写入**：不建链/不建票/不建 scope/不落事件）。
 * ⛔ 不再返回 `needsConfirm`/`confirmField`（bypass 已废弃，不再提供「确认跳过」出口）。
 */
function scopeRequiredPayload(workspace, meta = {}) {
  const extra = isScopeObject(meta) ? meta : {}
  return {
    ok: false,
    code: 'scope/required',
    needsScopeDoc: true,
    scopeDocPattern: 'docs/授权范围-*.md',
    message: '⚠️ 建链前必须先有授权 scope：当前工作区没有「进行中/排队/暂停/收口中」的 scope，且 contextRefs（链级 ∪ 各环级）未声明 `docs/授权范围-*.md` ⇒ ⛔ **未创建链/未建票/未派单（零写入）**。做法：① 写一份 3 行授权文档 `docs/授权范围-<日期>-<主题>.md`（授权范围/目标/边界）并在建链时放进 contextRefs（插件会自动建 `[auto] ` scope 并绑定，不建票）；或 ② 先 `superagent_scope_create` 登记范围。临时单步小活走 `superagent_ticket_create`（顶层票不受此门禁影响）。`confirmSkipScope` **已废弃**：传 true 不再放行。',
    workspace,
    ledgerUnchanged: true,
    ...extra,
  }
}

/**
 * scope 活跃/拒绝读数归一（**唯一判定来源仍是 host hook** `scopeConfirm` → `scopeActivityOf`；工具层只读回显）。
 * - hook 未接线（旧装配/工具层单测）⇒ `{mode:'legacy'}`：逐字旧行为（不拦、不建 scope）；
 * - hook 判定活跃 ⇒ `{mode:'active'}`；inactive ⇒ 有授权文档 `create`，无文档 `required`。
 * @param {{invalid?:boolean, required?:boolean, confirmed?:boolean, rejected?:object, activity?:object}} gate
 * @param {{ok:boolean, ref:string}} doc
 */
function chainScopeDecisionOf(gate, doc) {
  if (gate?.invalid === true) return { mode: 'invalid', active: false, activity: null, scopeIds: [] }
  const activity = isScopeObject(gate?.activity) ? gate.activity : null
  if (activity === null && gate?.rejected === undefined) return { mode: 'legacy', active: false, activity: null, scopeIds: [] }
  // host 门在活跃时返回 required:false 且无 rejected；inactive 时或 rejected（未确认）或 required+confirmed（曾确认）。
  const active = gate?.rejected === undefined && gate?.required !== true
  return {
    mode: active ? 'active' : (doc?.ok === true ? 'create' : 'required'),
    active,
    activity,
    scopeIds: Array.isArray(activity?.scopeIds) ? activity.scopeIds.slice(0, 20) : [],
  }
}

/** ISO 时钟（工具层细节）。 */
function isoNowOf() {
  return new Date().toISOString()
}

/**
 * 授权文档只读元数据（sha256/bytes）——**只读哈希、不解析**（⛔ 不依赖 parseScopeMarkdown；
 * 文档内容不参与建 scope；读取失败 ⇒ fail-soft 留空，不阻断建链）。
 * @returns {{ok:true, sha256:string, bytes:number} | {ok:false}}
 */
async function authorizationDocMetaOf(absolutePath) {
  try {
    const buffer = await readFile(absolutePath)
    return { ok: true, sha256: createHash('sha256').update(buffer).digest('hex'), bytes: buffer.length }
  } catch {
    return { ok: false }
  }
}

/**
 * 绑定写路径（**单一实现**：`scope_update bindChain/bindTicket` 与建链自动归属共用）。
 * 只做纯内存写入（目标存在性/归档/工作区归属已由调用方 `validateBindTargetOf` 校验）：
 * 写 `item[field]=bindId`、跨 kind 清另一字段、`ringIndex` 只对链绑定有意义、改绑追加 `bindingsHistory`（上限 20）。
 * @param {object} scope scope 行（live）
 * @param {object} item item 行（live）
 * @param {'chain'|'ticket'} bindKind
 * @param {string} bindId
 * @param {{ringIndex?:number, by?:string, at?:string, note?:string}} [options]
 * @returns {{ok:true, changed:string[], bound:object, rebound:object|null} | {ok:false, code:string, message:string}}
 */
function applyScopeBindOf(scope, item, bindKind, bindId, options = {}) {
  const opts = isScopeObject(options) ? options : {}
  if (!isScopeObject(scope) || !isScopeObject(item) || (bindKind !== 'chain' && bindKind !== 'ticket')) {
    return { ok: false, code: 'scope/item-not-found', message: '绑定写路径参数非法（scope/item/bindKind）' }
  }
  const field = bindKind === 'chain' ? 'chainId' : 'ticketId'
  const otherField = bindKind === 'chain' ? 'ticketId' : 'chainId'
  const priorSame = typeof item[field] === 'string' ? item[field] : ''
  const priorOther = typeof item[otherField] === 'string' ? item[otherField] : ''
  const priorValue = priorSame !== '' ? priorSame : priorOther
  const hadBinding = priorValue !== ''
  const desiredRing = bindKind === 'chain' ? opts.ringIndex : undefined
  const priorRing = Number.isInteger(item.ringIndex) ? item.ringIndex : undefined
  const ringWillChange = desiredRing !== priorRing
  const willChange = priorSame !== bindId || priorOther !== '' || ringWillChange
  const changed = []
  let rebound = null
  if (willChange) {
    item[field] = bindId
    if (priorOther !== '') item[otherField] = null
    if (bindKind === 'chain' && desiredRing !== undefined) item.ringIndex = desiredRing
    else delete item.ringIndex
    if (hadBinding && priorSame !== bindId) {
      const history = Array.isArray(item.bindingsHistory) ? item.bindingsHistory : []
      history.push({
        from: priorValue,
        to: bindId,
        at: textOfScope(opts.at) || isoNowOf(),
        by: textOfScope(opts.by),
        kind: bindKind,
        ...(textOfScope(opts.note) !== '' ? { reason: textOfScope(opts.note) } : {}),
      })
      item.bindingsHistory = history.slice(-BINDINGS_HISTORY_MAX)
    }
    if (priorSame !== bindId) changed.push(field)
    if (priorOther !== '') changed.push(otherField)
    if (ringWillChange) changed.push('ringIndex')
    if (hadBinding && priorSame !== bindId) rebound = { from: priorValue, to: bindId, kind: bindKind }
  }
  const bound = bindKind === 'chain'
    ? { chainId: bindId, ...(desiredRing !== undefined ? { ringIndex: desiredRing } : {}) }
    : { ticketId: bindId }
  return { ok: true, changed, bound, rebound }
}

/** 该 scope 行是否可作为自动归属目标（未归档）。 */
function isBindableScopeRowOf(row) {
  return isScopeObject(row) && row.archived !== true
}

/** 从候选活跃 scope 行里选目标：优先 sourcePath 命中授权文档；唯一活跃 scope 直接用；多候选不猜。 */
function pickActiveScopeRowOf(rows, doc) {
  const list = Array.isArray(rows) ? rows.filter(isBindableScopeRowOf) : []
  if (list.length === 0) return null
  if (doc?.ok === true) {
    const matched = list.find((row) => textOfScope(row.sourcePath).replace(/\\/g, '/') === doc.ref)
    if (matched !== undefined) return matched
  }
  if (list.length === 1) return list[0]
  return null
}

/**
 * 可被链绑定的 item（单一判定：未软删 / 未物化 / 非 done·abandoned；⛔ 不抢旧绑定、⛔ 不加项）。
 * 自动归属与显式绑定共用本函数（⛔ 不保留第二套「空闲项」判定）。
 */
function chainBindableItemsOf(scopeRow) {
  const items = Array.isArray(scopeRow?.items) ? scopeRow.items : []
  return items.filter((item) => isScopeObject(item)
    && item.excluded !== true
    && textOfScope(item.ticketId) === ''
    && textOfScope(item.chainId) === ''
    && textOfScope(item.state) !== 'done'
    && textOfScope(item.state) !== 'abandoned')
}

/**
 * 多候选 scope 的只读摘要（供返回体/审计/lead 通知；有界 ≤20 个，按候选顺序）。
 * @param {object[]} rows 候选活跃 scope 行
 * @returns {Array<{scopeId:string, title:string, freeItems:number}>}
 */
function scopeBindingCandidatesOf(rows) {
  const list = Array.isArray(rows) ? rows.filter((row) => isScopeObject(row)) : []
  return list.slice(0, 20).map((row) => ({
    scopeId: String(row.id ?? ''),
    title: textOfScope(row.title),
    freeItems: chainBindableItemsOf(row).length,
  }))
}

/**
 * 把一个 item 的链绑定写到 scope 行（首个未绑定项；无空闲项 ⇒ 跳过，⛔ 不抢旧绑定、⛔ 不加项）。
 * N-4 R2：单一归属——目标链已被其它 scope 绑定 ⇒ 跳过（`skipped:'target-bound-elsewhere'`，不 rollback 建链）。
 * @returns {{bound:boolean, itemKey:string, skipped:string|null, occupiedBy?:object}}
 */
function bindChainToScopeRowOf(scopeRow, chain, { originSessionId, nowIso, scopes: scopesList } = {}) {
  const selfScopeId = textOfScope(scopeRow?.id)
  const ownerCheck = validateSingleOwnerOf(scopesList, 'chain', textOfScope(chain?.id), selfScopeId)
  if (ownerCheck.ok !== true) return { bound: false, itemKey: '', skipped: 'target-bound-elsewhere', occupiedBy: ownerCheck.occupiedBy }
  const free = chainBindableItemsOf(scopeRow)[0]
  if (free === undefined) return { bound: false, itemKey: '', skipped: 'no-free-item' }
  const write = applyScopeBindOf(scopeRow, free, 'chain', chain.id, { by: originSessionId, at: nowIso })
  if (write.ok !== true) return { bound: false, itemKey: '', skipped: 'bind-failed' }
  // C2 R-8a（低成本补充）：建链自动归属＝首次物化 ⇒ 同事务冻结 acceptance（无 acceptance/已冻结 ⇒ no-op）。
  const acceptanceFrozen = scopes.freezeScopeAcceptanceOf(scopeRow, { by: originSessionId, at: nowIso, leadSessionId: textOfScope(scopeRow.leadSessionId) })
  return { bound: true, itemKey: textOfScope(free.key), skipped: null, acceptanceFrozen }
}

/**
 * 显式绑定目标解析（`chain_create` / `chain_create_from_plan` 的可选 `scopeId`/`itemKey`）：
 * **只读校验 + 不猜**——scope 必须存在于**本工作区账本**（不存在等价于跨工作区，⛔ 不新建/不跨区）、
 * 未归档；itemKey 给定 ⇒ 必须存在、未软删、未物化、非 done/abandoned；
 * itemKey 缺省 ⇒ 取该 scope 首个可绑项（与自动归属同一「可绑项」判定），无可用项 ⇒ 结构化拒绝。
 * @param {object} state 账本（读写事务内 live 或只读视图）
 * @param {string} workspace 当前工作区（跨工作区校验）
 * @param {{scopeId?:string, itemKey?:string}} [input]
 * @returns {{ok:true, scopeId:string, itemKey:string, scope:object, item:object} | {ok:false, code:string, message:string}}
 */
function planExplicitChainScopeBindOf(state, workspace, input = {}) {
  const wanted = textOfScope(input?.scopeId)
  const key = textOfScope(input?.itemKey)
  const liveScopes = scopes.ensureScopesForWrite(state)
  const scopeRow = scopes.findScopeById(liveScopes, wanted)
  if (scopeRow === undefined) {
    return { ok: false, code: 'scope/not-found', message: `scope ${wanted} 不在本工作区账本（不存在或属其它工作区；⛔ 不新建 scope、不猜 id）` }
  }
  const scopeWorkspace = textOfScope(scopeRow.workspaceRoot)
  const workspaceKey = workspaceKeyOf(workspace)
  if (scopeWorkspace !== '' && workspaceKey !== '' && workspaceKeyOf(scopeWorkspace) !== workspaceKey) {
    return { ok: false, code: 'scope/cross-workspace', message: `scope ${wanted} 属于其它工作区（workspaceRoot=${scopeWorkspace}），⛔ 不跨工作区绑定` }
  }
  if (scopeRow.archived === true) {
    return { ok: false, code: 'scope/archived', message: `scope ${wanted} 已归档（归档为只读终态），⛔ 不可再绑定链` }
  }
  const items = Array.isArray(scopeRow.items) ? scopeRow.items : []
  if (key !== '') {
    const item = items.find((row) => isScopeObject(row) && textOfScope(row.key) === key)
    if (item === undefined) {
      return { ok: false, code: 'scope/item-not-found', message: `scope ${wanted} 无 item ${key}（⛔ 建链不新增项；新增走源文档 + scope_sync / scope_add）` }
    }
    if (item.excluded === true) {
      return { ok: false, code: 'scope/item-excluded', message: `item ${key} 已软删（excluded）⇒ ⛔ 不可绑定（源文档再现后用 scope_sync 解除）` }
    }
    if (scopes.isMaterializedScopeItemOf(item)) {
      return {
        ok: false,
        code: 'scope/item-materialized',
        message: `item ${key} 已物化（ticketId=${textOfScope(item.ticketId) || '-'} chainId=${textOfScope(item.chainId) || '-'}）⇒ ⛔ 显式绑定只接受未物化项（改绑走 scope_update bindChain）`,
      }
    }
    const stateText = textOfScope(item.state)
    if (stateText === 'done' || stateText === 'abandoned') {
      return { ok: false, code: 'scope/item-not-bindable', message: `item ${key} state=${stateText} ⇒ ⛔ 不可绑定（只接受未物化且未终态项）` }
    }
    return { ok: true, scopeId: wanted, itemKey: key, scope: scopeRow, item }
  }
  const free = chainBindableItemsOf(scopeRow)[0]
  if (free === undefined) {
    return {
      ok: false,
      code: 'scope/no-free-item',
      message: `scope ${wanted} 没有可绑定的 item（全部已物化/已软删/done/abandoned）⇒ ⛔ 显式绑定失败（先在源文档加项并 scope_sync）`,
    }
  }
  return { ok: true, scopeId: wanted, itemKey: textOfScope(free.key), scope: scopeRow, item: free }
}

/**
 * 显式绑定的归一结果（与 `applyChainScopeLinkOf` 同返回形状 + `explicit:true`；
 * `ok:false` ⇒ 调用方必须零写入、不建链）。
 * @returns {{ok:true, created:false, scopeId:string, itemKey:string, bound:boolean, skipped:null, auto:false,
 *   doc:string, warning:string, explicit:true} | {ok:false, code:string, message:string}}
 */
function applyExplicitChainScopeLinkOf(state, { chain, scopeId, itemKey, workspace, originSessionId, nowIso }) {
  const planned = planExplicitChainScopeBindOf(state, workspace, { scopeId, itemKey })
  if (planned.ok !== true) return planned
  // N-4 R2：显式绑定同样受单一归属约束（目标链已被其它 scope 绑定 ⇒ 结构化拒绝 + 零写入）。
  const ownerCheck = validateSingleOwnerOf(scopes.ensureScopesForWrite(state), 'chain', textOfScope(chain?.id), planned.scopeId)
  if (ownerCheck.ok !== true) return ownerCheck
  const at = textOfScope(nowIso) || isoNowOf()
  const write = applyScopeBindOf(planned.scope, planned.item, 'chain', chain.id, { by: originSessionId, at })
  if (write.ok !== true) return { ok: false, code: write.code ?? 'scope/bind-failed', message: write.message ?? '显式绑定写入失败' }
  // C2 R-8a（低成本补充）：显式建链绑定＝首次物化 ⇒ 同事务冻结 acceptance。
  const acceptanceFrozen = scopes.freezeScopeAcceptanceOf(planned.scope, { by: originSessionId, at, leadSessionId: textOfScope(planned.scope.leadSessionId) })
  return {
    ok: true,
    created: false,
    scopeId: planned.scopeId,
    itemKey: planned.itemKey,
    bound: write.changed.includes('chainId'),
    skipped: null,
    auto: false,
    doc: '',
    warning: '',
    explicit: true,
    acceptanceFrozen,
  }
}

/**
 * 建链入口的显式绑定入参归一（`scopeId`/`itemKey` 均可选：都缺省 ⇒ 既有推导逐字不变）。
 * `itemKey` 单独给 ⇒ 拒绝（跨 scope 无法唯一确定，⛔ 不猜）。
 * @returns {{ok:true, requested:boolean, scopeId:string, itemKey:string} | {ok:false, code:string, message:string}}
 */
function explicitChainScopeArgsOf(args) {
  const scopeId = textOfScope(stringArg(args, 'scopeId', { max: 80, fallback: '' }))
  const itemKey = textOfScope(stringArg(args, 'itemKey', { max: 80, fallback: '' }))
  if (scopeId === '' && itemKey !== '') {
    return { ok: false, code: 'superagent/invalid-args', message: '`itemKey` 必须与 `scopeId` 同传（⛔ 不在多个 scope 之间猜同 key 项）' }
  }
  return { ok: true, requested: scopeId !== '', scopeId, itemKey }
}

/**
 * 建链同事务的 scope 归属（自动建 scope / 复用活跃 scope + 链级绑定）。
 * ⛔ 不建票/不 release/不改 scope 模型；返回结构化结果（失败由调用方决定是否回滚事务）。
 * @returns {{ok:true, created:boolean, scopeId:string, itemKey:string, bound:boolean, skipped:string|null,
 *   auto:boolean, doc:string, warning:string, candidates?:Array<{scopeId:string, title:string, freeItems:number}>}}
 */
function applyChainScopeLinkOf(state, { chain, decision, doc, docRead, originSessionId, nowIso }) {
  const empty = { ok: true, created: false, scopeId: '', itemKey: '', bound: false, skipped: null, auto: false, doc: '', warning: '' }
  const at = textOfScope(nowIso) || isoNowOf()
  const liveScopes = scopes.ensureScopesForWrite(state)
  // N-4 R2：建链自动绑定/自动建 scope 同样遵守单一归属（目标链已被其它 scope 绑定 ⇒ ⛔ 不抢旧绑定：
  // 只跳过 + 审计，不 rollback 建链——与既有 no-free-item/scope-ambiguous 的「跳过」风格一致）。
  const chainOwner = scopes.scopeBindingOwnerOf(liveScopes, 'chain', textOfScope(chain?.id))
  if (chainOwner !== null) {
    return { ...empty, scopeId: chainOwner.scopeId, skipped: 'target-bound-elsewhere', occupiedBy: chainOwner }
  }
  if (decision?.active === true) {
    const unarchived = liveScopes.filter(isBindableScopeRowOf)
    const wanted = new Set(Array.isArray(decision.scopeIds) ? decision.scopeIds.map((id) => String(id)) : [])
    const byId = unarchived.filter((row) => wanted.has(String(row.id ?? '')))
    // T-20261205-670（R1 §2.3-⑤）：活跃读数给了 `scopeIds` ⇒ 只认这些目标；若它们已全部不可绑
    // （读后被归档等竞态）⇒ **⛔ 不回退全量未归档**（那会绑到活跃读数之外的 scope ＝ 猜绑）。
    // 仅 `scopeIds` 为空（pausedActive 场景）才用全量未归档（既有行为不变）。
    const rows = wanted.size > 0 ? byId : unarchived
    const picked = pickActiveScopeRowOf(rows, doc)
    if (picked === null) {
      if (rows.length === 0) return { ...empty, skipped: 'no-active-scope' }
      // 多候选且无授权文档路径匹配：判定不变（⛔ 不猜），但把候选显式带出，
      // 供建链入口留审计 + 通知 lead 一行（⛔ 静默 skip 会漂移 scope 归属）。
      return { ...empty, skipped: 'scope-ambiguous', candidates: scopeBindingCandidatesOf(rows) }
    }
    const bind = bindChainToScopeRowOf(picked, chain, { originSessionId, nowIso: at, scopes: liveScopes })
    return { ...empty, scopeId: String(picked.id ?? ''), itemKey: bind.itemKey, bound: bind.bound, skipped: bind.skipped, doc: doc?.ok === true ? doc.ref : '', ...(bind.occupiedBy === undefined ? {} : { occupiedBy: bind.occupiedBy }), ...(bind.acceptanceFrozen === undefined ? {} : { acceptanceFrozen: bind.acceptanceFrozen }) }
  }
  // inactive + 有授权文档 ⇒ 自动建 `[auto] ` scope（或复用同 dedupeKey/同 id 的既有 scope）
  if (doc?.ok !== true) return { ...empty, skipped: 'no-auth-doc' }
  const chainTitle = textOfScope(chain?.title)
  const title = `[auto] ${chainTitle === '' ? textOfScope(chain?.id) : chainTitle}`
  const sourceSha256 = docRead?.ok === true && typeof docRead.sha256 === 'string' ? docRead.sha256 : ''
  const sourceBytes = docRead?.ok === true && Number.isFinite(docRead.bytes) ? docRead.bytes : undefined
  const items = scopes.buildItemsFromInput([{
    key: 'AUTO',
    title: chainTitle === '' ? textOfScope(chain?.id) : chainTitle,
    note: `来源授权文档 ${doc.ref}；chain ${textOfScope(chain?.id)}（建链自动建 scope，⛔ 不建票/不 release）`,
  }], { nowIso: at })
  items[0].chainId = chain.id
  const record = scopes.buildScopeRecord({
    title,
    sourcePath: doc.ref,
    sourceSha256,
    ...(sourceBytes === undefined ? {} : { bytes: sourceBytes }),
    items,
    nowIso: at,
    createdBy: originSessionId,
  })
  const warning = docRead?.ok === true ? '' : '授权文档只读读取失败 ⇒ scope sourceSha256/bytes 留空（不阻断建链）'
  const existing = liveScopes.find((row) => isScopeObject(row) && textOfScope(row.id) === record.id)
  if (existing !== undefined) {
    if (!isBindableScopeRowOf(existing)) return { ...empty, scopeId: record.id, skipped: 'scope-archived', auto: true, doc: doc.ref, warning }
    const bind = bindChainToScopeRowOf(existing, chain, { originSessionId, nowIso: at, scopes: liveScopes })
    return { ...empty, scopeId: record.id, itemKey: bind.itemKey, bound: bind.bound, skipped: bind.skipped, auto: true, doc: doc.ref, warning, ...(bind.occupiedBy === undefined ? {} : { occupiedBy: bind.occupiedBy }), ...(bind.acceptanceFrozen === undefined ? {} : { acceptanceFrozen: bind.acceptanceFrozen }) }
  }
  scopes.applyInitialScopeItemStatesOf(record, record.items, {
    tickets: isScopeObject(state.tickets) ? state.tickets : {},
    chains: isScopeObject(state.chains) ? state.chains : {},
    scopes: [...liveScopes, record],
  })
  liveScopes.push(record)
  // 建链事务内同口径驱动（v2 账本写持久 item.state；v1 只保留初值，与 scope_create 预绑定同口径）。
  try { applyChainDrivenItemStatesOf(state, { chainId: chain.id, at, source: 'chain-auto-scope' }) } catch { /* fail-soft：初值已落 */ }
  return { ...empty, created: true, scopeId: record.id, itemKey: 'AUTO', bound: true, auto: true, doc: doc.ref, warning }
}

/**
 * 归属树补全 U4：**建链强制归属**的收尾判据——`applyChainScopeLinkOf` 返回「没有真正绑到 scope」时，
 * 调用方必须让事务失败（零写入），⛔ 不得产出「`ok:true` 但 `chain.scopeId` 为空」的无归属链。
 *
 * 「真正绑定」= `ok !== false` 且 `bound === true`（新建 `[auto]` scope 并绑 AUTO 项时同时
 * `created:true,bound:true`；仅有 `created:true` 不算归属）。其余（`skipped`/`bound:false`/`ok:false`）一律拒绝：
 * - `target-bound-elsewhere` ⇒ `scope/chain-bound-elsewhere`（该链已被其它 scope 持有）
 * - `scope-ambiguous` ⇒ `scope/ambiguous`（多活跃 scope 且无授权文档路径匹配；⛔ 不猜）
 * - `no-free-item` ⇒ `scope/no-free-item`（活跃 scope 无可绑项）
 * - `no-active-scope` / `no-auth-doc` / `scope-archived` / `bind-failed` / 其它 ⇒ `scope/required`
 * 返回体**零写入**（事务由调用方回滚）；`ledgerUnchanged:true` 与既有拒绝体同口径。
 * @param {object|null} scopeLink `applyChainScopeLinkOf` 的返回值
 * @param {{tool?:string, chain?:object, workspace?:string}} [meta]
 * @returns {null | {ok:false, code:string, message:string, workspace?:string, ledgerUnchanged:true}}
 */
function chainScopeLinkFailOf(scopeLink, meta = {}) {
  const info = isScopeObject(meta) ? meta : {}
  const link = isScopeObject(scopeLink) ? scopeLink : null
  // T-20261205-670（R1 §2.3-④）：判据收紧为「真正绑定到项」——只有 `bound===true` 才算归属成立。
  // 自动建 `[auto]` scope 路径同时 `created:true,bound:true`（见 applyChainScopeLinkOf 末尾）；仅
  // `created:true` 但 `bound:false` 不构成归属 ⇒ 必须拒绝（防御性收紧，现实现不产出该组合）。
  if (link !== null && link.ok !== false && link.bound === true) return null
  const skipped = link !== null && link.ok !== false ? textOfScope(link.skipped) : ''
  const scopeId = link !== null ? textOfScope(link.scopeId) : ''
  const tool = textOfScope(info.tool) || 'chain_create'
  const chainId = textOfScope(info.chain?.id)
  const why = skipped === '' ? 'unknown' : skipped
  const code = why === 'target-bound-elsewhere'
    ? 'scope/chain-bound-elsewhere'
    : why === 'scope-ambiguous' ? 'scope/ambiguous' : why === 'no-free-item' ? 'scope/no-free-item' : 'scope/required'
  const hint = why === 'target-bound-elsewhere'
    ? `链 ${chainId} 已被 scope ${scopeId || '?'} 绑定（单一归属）⇒ ⛔ 不重复绑定`
    : why === 'scope-ambiguous'
      ? `有多个活跃 scope 且无授权文档路径匹配（候选：${Array.isArray(link?.candidates) ? link.candidates.map((row) => `${row.scopeId}(${row.title}/空闲项 ${row.freeItems})`).join(', ') : '?'}）⇒ ⛔ 不猜；请传 \`scopeId\`（+ 可选 \`itemKey\`）显式指定`
      : why === 'no-free-item'
        ? `scope ${scopeId || '?'} 没有可绑定的项（全部已物化/已软删/done/abandoned）⇒ 先在源文档加项并 scope_sync，或显式指定可绑项`
        : '建链没有拿到 scope 归属（无活跃 scope / 无授权文档 / 授权 scope 已归档 / 绑定失败）'
  return {
    ok: false,
    code,
    message: `⚠️ ${tool} 建链必须带 scope 归属：${hint}。⛔ **未创建链/未建票/未派单（零写入）**。`,
    ...(textOfScope(info.workspace) !== '' ? { workspace: textOfScope(info.workspace) } : {}),
    scopeSkipReason: why,
    // 只在多候选路径带出（与既有 scopeBindingSkipped 同源；其余路径 ⛔ 不加字段 ⇒ 旧返回体形状不变）。
    ...(why === 'scope-ambiguous' && Array.isArray(link?.candidates)
      ? { candidates: link.candidates.map((row) => ({ scopeId: row.scopeId, title: row.title, freeItems: row.freeItems })) }
      : {}),
    nextActions: code === 'scope/ambiguous'
      ? ['传 scopeId（+ 可选 itemKey）显式绑定后重建链', '或先归档/收口多余 scope，只留一个活跃 scope']
      : code === 'scope/no-free-item'
        ? ['在源文档加项后 superagent_scope_sync，并显式传 itemKey']
        : ['写 docs/授权范围-<日期>-<主题>.md 并放进 contextRefs（自动建 [auto] scope）', '或先 superagent_scope_create 登记范围'],
    ledgerUnchanged: true,
  }
}

// [O3-R1] 以下接原 tools-main.js:3619–3620 段（同一族，逐字移动）。

const BINDINGS_HISTORY_MAX = 20

// [O3-R1] 以下接原 tools-main.js:4545–4654 段（同一族，逐字移动）。

/**
 * 调 Q12 审阅通道（`scopeAudit` hook）并归一**传输层**结果。
 *
 * 三态：hook 未接线 / hook 抛错（带 hookName + errorName + errorMessage）/ 拿到裁决对象。
 * ⛔ 本函数不判 approve/reject（裁决语义由调用方按既有分支处理）。
 * @param {string} workspace
 * @param {object} payload 审核输入（⛔ 不含 workspace，本函数补）
 * @returns {Promise<{ok:true, audited:object} | {ok:false, failure:{code:string, message:string,
 *   hookName:string, auditState:string, errorName?:string, errorMessage?:string}}>}
 */
async function scopeAuditInvokeOf(workspace, payload) {
  const result = await fireHookResult('scopeAudit', { workspace, ...payload })
  if (result.ok === true && result.value !== undefined && result.value !== null) {
    return { ok: true, audited: result.value }
  }
  if (result.wired !== true) {
    return {
      ok: false,
      failure: {
        code: 'scope/audit-unavailable',
        hookName: 'scopeAudit',
        auditState: 'unwired',
        message: 'Q12 审阅通道不可用（host `scopeAudit` 未接线）⇒ 已上报用户（needs-user）；⛔ 本次未执行（零写入）',
      },
    }
  }
  const errorName = typeof result.errorName === 'string' && result.errorName !== '' ? result.errorName : 'EmptyHookResult'
  const errorMessage = typeof result.errorMessage === 'string' && result.errorMessage !== ''
    ? result.errorMessage
    : '`scopeAudit` hook 未返回裁决对象（undefined/null）'
  return {
    ok: false,
    failure: {
      code: 'scope/audit-unavailable',
      hookName: 'scopeAudit',
      auditState: 'hook-error',
      errorName,
      errorMessage,
      message: `Q12 审阅通道异常（host \`scopeAudit\` 抛出 ${errorName}: ${errorMessage}）⇒ 已上报用户（needs-user）；⛔ 本次未执行（零写入）`,
    },
  }
}

/**
 * scope 项增删的 **Q12 审阅门**（drop/add 执行前必须过；复用 T 环 `scopeAudit` hook）。
 * @param {string} workspace
 * @param {object} payload `{kind:'drop'|'add', scopeId, scope, view, item?, proposedItems?, reason, originSessionId, agent}`
 * @returns {Promise<{ok:true, audit:object} | {ok:false, code:string, needsLead?:boolean, needsUser?:boolean,
 *   ledgerUnchanged:true, message:string, hookName?:string, auditState?:string, errorName?:string,
 *   errorMessage?:string, audit:object|null, reasons?:object[], reasonsText?:string, leadNextSteps?:string[]}>}
 */
async function scopeItemWriteAuditOf(workspace, payload) {
  const invoked = await scopeAuditInvokeOf(workspace, payload)
  if (invoked.ok !== true) {
    const failure = invoked.failure
    return {
      ok: false,
      code: failure.code,
      needsUser: true,
      ledgerUnchanged: true,
      hookName: failure.hookName,
      auditState: failure.auditState,
      ...(failure.errorName === undefined ? {} : { errorName: failure.errorName, errorMessage: failure.errorMessage }),
      message: failure.message,
      audit: null,
      reasons: [],
      reasonsText: '',
      leadNextSteps: ['恢复审核通道后重新调用（重审）', '或上报用户裁定'],
    }
  }
  const audited = invoked.audited
  const audit = {
    auditId: audited.auditId ?? null,
    state: audited.ok === true ? 'approved' : (audited.needsUser === true ? 'needs-user' : 'rejected'),
    decision: audited.decision ?? null,
    contextInheritance: audited.contextInheritance ?? null,
    reasons: Array.isArray(audited.reasons) ? audited.reasons.slice(0, 40) : [],
    reasonsText: typeof audited.reasonsText === 'string' ? audited.reasonsText : '',
    leadNextSteps: Array.isArray(audited.leadNextSteps) ? audited.leadNextSteps : [],
  }
  if (audited.ok === true) return { ok: true, audit }
  if (audited.needsUser === true) {
    return {
      ok: false,
      code: audited.code ?? 'scope/audit-unavailable',
      needsUser: true,
      ledgerUnchanged: true,
      message: audited.message ?? '增删审核超时/不可用 ⇒ 已上报用户（needs-user）；⛔ 本次未执行、⛔ 不自动重试成默认通过',
      audit,
      reasons: audit.reasons,
      reasonsText: audit.reasonsText,
      leadNextSteps: audit.leadNextSteps,
    }
  }
  return {
    ok: false,
    code: audited.code ?? 'scope/audit-rejected',
    decision: 'reject',
    needsLead: true,
    ledgerUnchanged: true,
    message: audited.message ?? '增删审核不一致（reject）⇒ 不执行；审核意见已返回秘书，由秘书决定修改后重审/上报',
    audit,
    reasons: audit.reasons,
    reasonsText: audit.reasonsText,
    leadNextSteps: audit.leadNextSteps.length > 0
      ? audit.leadNextSteps
      : ['按审核意见修改后重新调用（重审）', '或上报用户裁定'],
  }
}

// [O3-R1] 以下接原 tools-main.js:4695–4750 段（同一族，逐字移动）。

const ABANDON_ACTIONS = Object.freeze(['abandon', 'restore'])

/** 废弃/恢复仅秘书/lead 面（⛔ 总管面/执行者面；面判断来自 wrap 第 4 参）。 */
function abandonFaceForbiddenOf(face) {
  if (face === 'manager') {
    return {
      ok: false,
      code: 'superagent/face-forbidden',
      message: '废弃/恢复仅秘书面（⛔ 总管面/执行者面）：abandoned 只由秘书在用户明话后执行',
      ledgerUnchanged: true,
    }
  }
  return undefined
}

/**
 * 早期版本 / F9-C R1：**三对象废弃审核请求（同一 Q12 投影）**。
 *
 * 走既有 `scopeAudit` hook（`kind=abandon`；继承 lead 上下文的独立审核 AI）：agent 侧 `index.js#scopeAuditGateOf`
 * 会 readState 收集上下文、落 `scope/audit-*` 事件并返回 approve/reject/timeout；unwired/reject/timeout ⇒
 * 工具层零写入（`scopeItemWriteAuditOf` 统一映射）。
 * 快照：scopeId=目标 id、scope.items=[目标摘要]（ticket/chain 用同一项级快照形状，`targetKind` 区分审核标准）。
 */
async function abandonAuditGateOf(workspace, exec, input = {}) {
  const i = isScopeObject(input) ? input : {}
  const targetKind = textOfScope(i.targetKind) || 'ticket'
  const targetId = textOfScope(i.targetId)
  const targetKey = textOfScope(i.targetKey) || targetId
  const title = textOfScope(i.title)
  const auditItem = {
    key: targetKey,
    title,
    state: textOfScope(i.currentStatus),
    reason: textOfScope(i.reason),
    ticketId: textOfScope(i.ticketId) || null,
    chainId: textOfScope(i.chainId) || null,
    abandon: true,
    materialized: i.materialized === true,
    targetKind,
    ...(i.cascade === true ? { cascade: true } : {}),
    ...(Array.isArray(i.terminal) ? { terminal: i.terminal.slice(0, 10) } : {}),
    ...(Array.isArray(i.targetTickets) ? { targetTickets: i.targetTickets.slice(0, 20) } : {}),
  }
  const kindLabel = targetKind === 'chain' ? '任务链' : (targetKind === 'ticket' ? '工单' : 'scope 项')
  return scopeItemWriteAuditOf(workspace, {
    kind: SCOPE_AUDIT_KINDS.ABANDON,
    scopeId: targetId,
    scope: { id: targetId, title: `${kindLabel} ${targetId}：${title}`, items: [auditItem] },
    view: { closureReady: false, progress: null, counts: { total: 1, done: 0 }, excludedKeys: [], items: [auditItem] },
    item: auditItem,
    reason: textOfScope(i.reason),
    originSessionId: textOfScope(i.originSessionId),
    agent: i.agent,
  })
}


export { isScopeObject, textOfScope, validateBindTargetOf, authorizationDocOf, scopeRequiredPayload, chainScopeDecisionOf, isoNowOf, authorizationDocMetaOf, applyScopeBindOf, planExplicitChainScopeBindOf, applyExplicitChainScopeLinkOf, explicitChainScopeArgsOf, applyChainScopeLinkOf, chainScopeLinkFailOf, scopeAuditInvokeOf, scopeItemWriteAuditOf, ABANDON_ACTIONS, abandonFaceForbiddenOf, abandonAuditGateOf }
