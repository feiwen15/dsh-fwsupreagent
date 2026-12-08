// plugin/host/tools/scope-core.js — scope 族共享 helper（绑定/授权文档/lead 会话校验/compact 投影/归档派生上下文）
//
// O3-R2 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （328–449、450–666、1190–1275、2243–2338），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { readState, withState } from '../storage.js'
import { SUPERAGENT_DIR } from '../workspace-root.js'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import * as contextRefs from '../context-refs.js'
import { fromTicketStatus } from '../status-normalize.js'
import * as scopes from '../scopes.js'
import { readWorkspaceSettings, resolveRuntimeConfig } from '../runtime-config.js'
import { fail, plain } from '../tools/args.js'
import { isScopeObject, scopeItemWriteAuditOf, textOfScope, validateBindTargetOf } from '../tools/scope-helpers.js'
import { fireHook, setToolHooks } from '../tools/hook-state.js'

/**
 * C2 / P1-3（2026-12-03）：把 scope 级 ctx 指针（`path`/`sha256`/`bytes`）写回
 * `state.scopes[<id>].ctx` 的**唯一写路径**（原内联在 `scope_create`；抽出供回填/巡检/刷新复用）。
 * **T-20261206-686**：本函数从 `tools/scope.js` 下移到 `scope-core.js`（避免
 * `context-autogen → tools/scope → context-autogen` 循环），`tools/scope.js` 保持同名 re-export。
 * ⛔ 手改 state；事务内以 live scope 为基（`ensureScopesForWrite` + `normalizeScopes`），只改 `ctx`/`updatedAt`。
 *
 * @param {{workspace:string, scopeId:string, path:string, sha256:string, bytes:number,
 *          withStateFn?:(workspace:string, mutate:Function)=>Promise<any>}} input
 * @returns {Promise<{ok:boolean, code?:string, message?:string, changed?:boolean, ctx?:object, previous?:object|null}>} 永不抛
 */
export async function stampScopeCtx(input = {}) {
  const workspace = textOfScope(input.workspace)
  const scopeId = textOfScope(input.scopeId)
  const path = textOfScope(input.path)
  const sha256 = textOfScope(input.sha256)
  const bytes = Number.isInteger(input.bytes) ? input.bytes : Number(input.bytes)
  if (workspace === '' || scopeId === '' || path === '' || !/^[0-9a-f]{64}$/.test(sha256) || !Number.isInteger(bytes) || bytes < 0) {
    return { ok: false, code: 'scope/ctx-stamp-invalid', message: 'stampScopeCtx 需要 workspace/scopeId/path/sha256(64 位十六进制)/bytes(非负整数)' }
  }
  const withStateFn = typeof input.withStateFn === 'function' ? input.withStateFn : withState
  try {
    const stamped = await withStateFn(workspace, (state) => {
      scopes.ensureScopesForWrite(state)
      const liveScopes = scopes.normalizeScopes(state)
      const live = scopes.findScopeById(liveScopes, scopeId)
      if (live === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${scopeId} 不存在（⛔ 不写指针）` }
      const previous = isScopeObject(live.ctx) ? live.ctx : null
      const changed = !(isScopeObject(previous) && textOfScope(previous.path) === path && textOfScope(previous.sha256) === sha256 && Number(previous.bytes) === bytes)
      live.ctx = { path, sha256, bytes }
      live.updatedAt = new Date().toISOString()
      const index = state.scopes.findIndex(row => isScopeObject(row) && String(row.id ?? '') === scopeId)
      if (index >= 0) state.scopes[index] = live
      return { ok: true, changed, ctx: { path, sha256, bytes }, previous }
    })
    if (stamped === null || typeof stamped !== 'object') return { ok: false, code: 'scope/ctx-stamp-failed', message: 'withState 返回非法结果' }
    return stamped
  } catch (error) {
    return { ok: false, code: 'scope/ctx-stamp-failed', message: String(error?.message ?? error) }
  }
}

/**
 * N-4 R2：`scope.leadSessionId` 写入前校验（root 主会话 / 本工作区 / 未归档 / 非账本总管执行者）。
 * 判据同源 hook `sessionRootVerdict`（index.js → `lead-session.js#validateCandidate`，⛔ 工具层不复制第二套判据）；
 * hook 未接线/抛错 ⇒ **fail-closed 拒绝**（与 scopeAudit 未接线口径一致）；`""`=清空 ⇒ 不校验（调用方处理）。
 * @param {string} workspace
 * @param {string} sessionId 非空
 * @returns {Promise<{ok:true, sessionId:string, verdict:object} | {ok:false, code:string, message:string, ledgerUnchanged:true}>}
 */
async function validateLeadSessionTargetOf(workspace, sessionId) {
  const id = textOfScope(sessionId)
  if (id === '') return { ok: true, sessionId: '', verdict: null }
  const verdict = await fireHook('sessionRootVerdict', { workspace, sessionId: id })
  if (verdict === undefined) {
    return {
      ok: false,
      code: 'scope/lead-session-check-unavailable',
      message: '负责会话校验执行体未接线（index.js setToolHooks.sessionRootVerdict）⇒ ⛔ fail-closed 拒绝写入 `leadSessionId`；请升级/重装插件后重试',
      ledgerUnchanged: true,
    }
  }
  if (verdict?.ok !== true) {
    const verdictCode = textOfScope(verdict?.code) || 'unknown'
    const verdictReason = textOfScope(verdict?.reason)
    return {
      ok: false,
      code: 'scope/invalid-lead-session',
      message: `leadSessionId=${id} 不是合法 root 主会话（需：无 parentSession / origin≠subagent / delegationDepth=0 / cwd 属本工作区 / preset=fwsuperagent / 未归档 / 非账本总管或执行者）⇒ ⛔ 不写入。verdict=${verdictCode}${verdictReason === '' ? '' : `(${verdictReason})`}`,
      verdict: {
        code: verdictCode,
        ...(verdictReason === '' ? {} : { reason: verdictReason }),
        ...(textOfScope(verdict?.via) === '' ? {} : { via: textOfScope(verdict.via) }),
      },
      sessionId: id,
      ledgerUnchanged: true,
    }
  }
  return { ok: true, sessionId: id, verdict }
}


/**
 * 早期版本 R6：`scope_create` **预绑定/managedBy** 归一化（纯函数；永不抛）。
 * 接受 `"C-…"/"T-…"` 字符串或 `{kind:'chain'|'ticket', id}`；仅形状校验，目标存在性/归档/工作区
 * 由 `validateBindTargetOf` 只读校验（与 `scope_update` bindChain/bindTicket 同源口径）。
 * @param {unknown} raw
 * @returns {{ok:true, kind:'chain'|'ticket', id:string, key:string} | {ok:false, code:string, message:string}}
 */
function parseManagedByOf(raw, key = '') {
  const itemKey = textOfScope(key)
  let kind = ''
  let id = ''
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (/^C-/.test(text)) { kind = 'chain'; id = text }
    else if (/^T-/.test(text)) { kind = 'ticket'; id = text }
    else return { ok: false, code: 'scope/invalid-managed-by', message: `managedBy 必须是链 id（C-…）或票 id（T-…）字符串（收到 ${JSON.stringify(raw)}）` }
  } else if (isScopeObject(raw)) {
    const rawKind = textOfScope(raw.kind)
    const rawId = textOfScope(raw.id)
    if ((rawKind !== 'chain' && rawKind !== 'ticket') || rawId === '') {
      return { ok: false, code: 'scope/invalid-managed-by', message: 'managedBy 对象形态必须是 {kind:"chain"|"ticket", id:"…"}' }
    }
    kind = rawKind
    id = rawId
  } else {
    return { ok: false, code: 'scope/invalid-managed-by', message: `managedBy 必须是字符串或 {kind,id} 对象（收到 ${typeof raw}）` }
  }
  if (kind === 'chain' && !/^C-[A-Za-z0-9._-]{1,79}$/.test(id)) return { ok: false, code: 'scope/invalid-managed-by', message: `managedBy 链 id 非法：${id}` }
  if (kind === 'ticket' && !/^T-[A-Za-z0-9._-]{1,79}$/.test(id)) return { ok: false, code: 'scope/invalid-managed-by', message: `managedBy 票 id 非法：${id}` }
  return { ok: true, kind, id, key: itemKey }
}

/**
 * 早期版本 R6 [N6]：把预绑定行应用到**新建** items（⛔ 不改目标实体；只写 item.chainId/ticketId 只读绑定）。
 * @param {object[]} items `buildItemsFrom*` 产出的 state item 数组（就地写）
 * @param {Array<{key:string, managedBy:unknown}>} rows
 * @param {object} state 只读账本（目标校验用）
 * @param {string} workspace
 * @returns {{ok:true, prebound:object[]} | {ok:false, code:string, message:string}}
 */
function applyPreBindingsOf(items, rows, state, workspace) {
  const list = Array.isArray(rows) ? rows : []
  const byKey = new Map((Array.isArray(items) ? items : []).map(item => [textOfScope(item?.key), item]))
  const seen = new Set()
  const prebound = []
  // N-4 R2：新建 scope 的预绑定同样受单一归属约束（新建 scope 尚不在账本 ⇒ 任何既有占用都算「其它 scope」）。
  const scopesList = scopes.normalizeScopes(state)
  for (const [index, row] of list.entries()) {
    if (!isScopeObject(row)) return { ok: false, code: 'scope/invalid-binding', message: `bindings[${index}] 必须是 {key, managedBy} 对象` }
    const key = textOfScope(row.key)
    if (key === '') return { ok: false, code: 'scope/invalid-binding', message: `bindings[${index}] 缺 key` }
    if (seen.has(key)) return { ok: false, code: 'scope/invalid-binding', message: `bindings 重复 key ${key}（一项只能预绑一个目标；⛔ 不覆盖）` }
    seen.add(key)
    const item = byKey.get(key)
    if (item === undefined) return { ok: false, code: 'scope/item-not-found', message: `bindings 的 key ${key} 不在本次建账 items（⛔ 不新建项；先改源文档/items）` }
    const parsed = parseManagedByOf(row.managedBy, key)
    if (parsed.ok !== true) return parsed
    const target = validateBindTargetOf(state, workspace, parsed.kind, parsed.id, { enforceSingleOwner: true, selfScopeId: '', scopes: scopesList })
    if (target.ok !== true) return target
    const other = parsed.kind === 'chain' ? item.ticketId : item.chainId
    if (textOfScope(other) !== '') return { ok: false, code: 'scope/item-binding-conflict', message: `item ${key} 已有另一类绑定（⛔ 不双绑、不覆盖）` }
    if (parsed.kind === 'chain') item.chainId = parsed.id
    else item.ticketId = parsed.id
    prebound.push({ key, kind: parsed.kind, id: parsed.id })
  }
  return { ok: true, prebound }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.73：
// **建链自动建 scope + 禁用 bypass**（三入口 = chain_create / chain_create_from_plan / chain_append）。
//  - 「进 scope 是建链前提」落到代码级：`confirmSkipScope` 参数保留但**一律忽略**（只做类型校验；
//    ⛔ 不再作为放行条件、⛔ 不再落 `scope/skip-confirmed`；按用户要求。
//  - 无活跃 scope：contextRefs（链级 ∪ 各环级）识别 `docs/授权范围-*.md` ⇒ 与建链**同一事务**内自动建
//    `[auto] ` scope（仅 1 个 `AUTO` item；⛔ 不解析文档 / ⛔ 不建票 / ⛔ 不 release / ⛔ 不建 mapping 节点）
// 并链级绑定；无授权文档 ⇒ 结构化 `scope/required`（零写入，指引「先写授权文档」）。
//  - 有活跃 scope ⇒ 不重建：绑定到**首个未绑定 item**；无空闲项 ⇒ 跳过 + 审计（链照常创建，⛔ 不抢旧绑定）。
//  - ⛔ 不改 scope 数据模型/state 结构/schema/事件 kind/settings：`auto` 只落 title 前缀 + item.note +
// 事件附加字段（复用 `scope/created` / `scope/updated`）。
// ---------------------------------------------------------------------------


/** scope 派生上下文（list/release 共用；running 数默认按 state 票近似，驱动层注入真值）。 */
async function scopeViewContextOf(workspace, state, scopesList, options = {}) {
  const sources = isScopeObject(options.sources) ? { ...options.sources } : {}
  const pauseReading = scopes.workspacePauseReading(state)
  const silentReading = scopes.workspaceSilentReading(state, Date.now())
  let maxConcurrentWorkers = 1
  try {
    const settings = await readWorkspaceSettings(workspace)
    const resolved = resolveRuntimeConfig({ settings })
    maxConcurrentWorkers = resolved.maxConcurrentWorkers
  } catch {
    maxConcurrentWorkers = 1
  }
  let runningWorkers = 0
  if (Number.isFinite(options.runningWorkers)) {
    runningWorkers = options.runningWorkers
  } else {
    for (const ticket of Object.values(isScopeObject(state?.tickets) ? state.tickets : {})) {
      if (!isScopeObject(ticket)) continue
      if (fromTicketStatus(ticket.status) !== 'running') continue
      if (ticket.route === 'manager') continue
      runningWorkers += 1
    }
  }
  return {
    nowMs: Date.now(),
    tickets: isScopeObject(state?.tickets) ? state.tickets : {},
    // 早期版本b / 0.6.41 环1 R1：①b 链绑定只读投影
    // （缺省 {}，旧调用逐项兼容；GET /superagent/api/scopes 走 board 同口径）。
    chains: isScopeObject(state?.chains) ? state.chains : {},
    // 早期版本 / F9-B R3：读侧持久 state 开关＝账本 schemaVersion。
    // 早期版本 / v1 兼容退役 R2 起：生产恒 v2（v1 读侧已 fail-closed）；ctx 透传保留（派生/迁移内部同口径，
    // ⛔ 不靠字段存在猜语义）。
    ...(Number.isInteger(state?.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
    scopes: scopesList,
    sources,
    paused: pauseReading.paused === true,
    silent: silentReading.silent === true,
    runningWorkers,
    maxConcurrentWorkers,
    pauseReading,
    silentReading,
    slotReadingSource: Number.isFinite(options.runningWorkers) ? 'worker-registry' : 'state-tickets-approx',
  }
}

/**
 * 槽位读数（**显示口径**）：`limit` = `maxConcurrent`（worker 槽位兼容读数），不是每会话上限
 * （`maxConcurrentPerLead`）——用 `label` 明示（⛔ 不改判定/settings/读数本身）。
 */
function slotReadingOf(viewCtx) {
  const limit = viewCtx.maxConcurrentWorkers
  return {
    running: viewCtx.runningWorkers,
    limit,
    source: viewCtx.slotReadingSource,
    label: 'maxConcurrent（worker 槽位读数）',
  }
}

/** 读指定/全部 scope 的源文档并解析（fail-soft；⛔ 只读）；返回 scopeId → 结果。 */
async function readScopeSourcesOf(workspace, scopesList, { onlyId = '' } = {}) {
  const sources = {}
  for (const scope of scopesList) {
    if (onlyId !== '' && scope.id !== onlyId) continue
    if (scope.sourcePath === '') continue
    sources[scope.id] = await scopes.readScopeSourceParsed(workspace, scope.sourcePath)
  }
  return sources
}

/** 从一个 scope 记录算简报（create/update/release 返回用；含进度但不建票）。 */
function scopeBriefOf(record, ctx) {
  if (record === null || record === undefined) return null
  try {
    const view = scopes.deriveScopeView(scopes.normalizeScope(record), ctx)
    return {
      id: view.id,
      title: view.title,
      sourcePath: view.sourcePath,
      sourceSha256: view.sourceSha256 || null,
      // C2 / 2026-12-01（scope 三件套）：只读投影（仅声明时出现 ⇒ 旧账本返回体逐字不变）。
      ...(view.summary === undefined ? {} : { summary: view.summary }),
      ...(view.acceptance === undefined ? {} : { acceptance: view.acceptance }),
      ...(view.deliverable === undefined ? {} : { deliverable: view.deliverable }),
      ...(view.ctx === undefined ? {} : { ctx: view.ctx }),
      // C4 / 2026-12-01：Q12 收口裁决只读投影（仅归档 approve 后才有；旧账本返回体逐字不变）。
      ...(view.review === undefined ? {} : { review: view.review }),
      // N-4 R2：负责会话随返回体（仅命中时出现 ⇒ 旧账本返回体逐字不变）。
      ...(textOfScope(view.leadSessionId) === '' ? {} : { leadSessionId: textOfScope(view.leadSessionId) }),
      progress: view.progress,
      counts: view.counts,
      // 早期版本 R6 [N6-追加]：归档冻结快照标记（列表显示归档时进度而非重派生）。
      ...(view.progressFrozen === true ? { progressFrozen: true, archivedProgress: view.archivedProgress } : {}),
      readyKeys: view.readyKeys,
      needsUserKeys: view.needsUserKeys,
      deferredKeys: view.deferredKeys,
      dependencyText: view.dependencyText,
      ...(view.sourceDrift !== null ? { sourceDrift: { changed: view.sourceDrift.changed, available: view.sourceDrift.available, needsReview: view.sourceDrift.needsReview } } : {}),
    }
  } catch {
    return { id: record.id ?? null, title: record.title ?? null, items: Array.isArray(record.items) ? record.items.length : 0 }
  }
}

// ---------------------------------------------------------------------------
// C2 / 2026-12-01（scope 三件套）：scope 级字段写入参数校验（acceptance / deliverable / ctx）
//
// 口径（总管裁定 `_tmp/scope3/c2-rulings.md` R-1/R-2/R-3/R-6/R-8）：
//  - 写侧仅秘书面 `scope_create` / `scope_update`（总管面只读；工具面零变化）；
//  - acceptance 严格白名单校验（未知字段/类型/超限 ⇒ 结构化拒绝）；冻结由物化写路径单源写入；
//  - deliverable 只做形状/上限校验（⛔ 自动派生/读文件）；
//  - ctx 指针必须指向**已存在**文件，sha256/bytes 提供时须与实算一致（⛔ 新生成器之外的读取语义变化）。
// ---------------------------------------------------------------------------

/** `acceptance` 写入参数归一（未传 ⇒ present:false；传了 ⇒ 严格校验）。 */
function scopeAcceptanceArgOf(args) {
  const present = args !== null && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, 'acceptance')
  if (!present) return { ok: true, present: false }
  const built = scopes.buildAcceptanceInputOf(args.acceptance)
  if (built.ok !== true) return { ok: false, present: true, code: built.code, message: built.message, ledgerUnchanged: true }
  return { ok: true, present: true, acceptance: built.acceptance }
}

/** `deliverable` 写入参数归一（未传 ⇒ present:false；传了 ⇒ 严格校验）。 */
function scopeDeliverableArgOf(args) {
  const present = args !== null && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, 'deliverable')
  if (!present) return { ok: true, present: false }
  const built = scopes.buildDeliverableInputOf(args.deliverable)
  if (built.ok !== true) return { ok: false, present: true, code: built.code, message: built.message, ledgerUnchanged: true }
  return { ok: true, present: true, deliverable: built.deliverable }
}

/** 账本指针路径展示归一：工作区内 ⇒ 相对路径（`/` 分隔）；工作区外绝对 ⇒ 原样（只读允许）。 */
function scopePointerDisplayPathOf(workspace, absolutePath) {
  const rel = relative(workspace, absolutePath).replace(/\\/g, '/')
  return rel === '' || rel.startsWith('..') || isAbsolute(rel) ? absolutePath : rel
}

/**
 * `ctx` 写入参数归一：解析路径（相对须在工作区内；绝对允许只读）→ 读文件 → 实算 sha256/bytes；
 * 提供 sha256/bytes 时须一致（不符 ⇒ 结构化拒绝）；返回 `{path, sha256, bytes}` 存盘指针。
 * @returns {Promise<{ok:true, present:boolean, pointer?:{path:string, sha256:string, bytes:number}}
 *   | {ok:false, code:string, message:string, ledgerUnchanged:true}>}
 */
async function scopeCtxArgOf(workspace, args) {
  const present = args !== null && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, 'ctx')
  if (!present) return { ok: true, present: false }
  const raw = args.ctx
  let path = ''
  let wantSha = ''
  let wantBytes
  if (typeof raw === 'string') {
    path = raw.trim()
  } else if (isScopeObject(raw)) {
    for (const key of Object.keys(raw)) {
      if (key !== 'path' && key !== 'sha256' && key !== 'bytes') {
        return { ok: false, present: true, code: 'scope/ctx-invalid', message: `ctx 未知字段 ${key}（允许 path/sha256/bytes）`, ledgerUnchanged: true }
      }
    }
    if (raw.path !== undefined) {
      if (typeof raw.path !== 'string') return { ok: false, present: true, code: 'scope/ctx-invalid', message: 'ctx.path 必须是字符串', ledgerUnchanged: true }
      path = raw.path.trim()
    }
    if (raw.sha256 !== undefined) {
      if (typeof raw.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(raw.sha256.trim().toLowerCase())) {
        return { ok: false, present: true, code: 'scope/ctx-invalid', message: 'ctx.sha256 必须是 64 位小写十六进制', ledgerUnchanged: true }
      }
      wantSha = raw.sha256.trim().toLowerCase()
    }
    if (raw.bytes !== undefined) {
      if (!Number.isInteger(raw.bytes) || raw.bytes < 0) return { ok: false, present: true, code: 'scope/ctx-invalid', message: 'ctx.bytes 必须是非负整数', ledgerUnchanged: true }
      wantBytes = raw.bytes
    }
  } else {
    return { ok: false, present: true, code: 'scope/ctx-invalid', message: 'ctx 必须是路径字符串或 {path, sha256?, bytes?} 对象', ledgerUnchanged: true }
  }
  if (path === '') return { ok: false, present: true, code: 'scope/ctx-path-required', message: `ctx.path 必填（指向**已存在**的 A 档文件，如 \`${SUPERAGENT_DIR}/context/<scopeId>/_scope.md\`）`, ledgerUnchanged: true }
  const resolved = scopes.resolveScopeSourcePath(workspace, path)
  if (resolved.ok !== true) return { ok: false, present: true, code: resolved.code, message: resolved.message, ledgerUnchanged: true }
  let buffer
  try {
    buffer = await readFile(resolved.path)
  } catch (error) {
    const code = isScopeObject(error) && error.code === 'ENOENT' ? 'scope/ctx-missing' : 'scope/ctx-unreadable'
    return {
      ok: false,
      present: true,
      code,
      message: code === 'scope/ctx-missing'
        ? `ctx 路径不存在：${resolved.path}（R-3：ctx 字段只接受已存在文件指针，⛔ 不自动生成到该路径）`
        : `ctx 文件不可读：${resolved.path}（${error instanceof Error ? error.message : String(error)}）`,
      ledgerUnchanged: true,
    }
  }
  if (buffer.length > scopes.SCOPE_LIMITS.ctxBytes) {
    return { ok: false, present: true, code: 'scope/ctx-too-large', message: `ctx 文件 ${buffer.length}B 超过上限 ${scopes.SCOPE_LIMITS.ctxBytes}B`, ledgerUnchanged: true }
  }
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  if (wantSha !== '' && wantSha !== sha256) {
    return { ok: false, present: true, code: 'scope/ctx-sha256-mismatch', message: `ctx sha256 与实算不一致（提供 ${wantSha}，实算 ${sha256}）⇒ ⛔ 拒绝（防脏指针）`, ledgerUnchanged: true, sha256, bytes: buffer.length }
  }
  if (wantBytes !== undefined && wantBytes !== buffer.length) {
    return { ok: false, present: true, code: 'scope/ctx-bytes-mismatch', message: `ctx bytes 与实算不一致（提供 ${wantBytes}，实算 ${buffer.length}）⇒ ⛔ 拒绝（防脏指针）`, ledgerUnchanged: true, sha256, bytes: buffer.length }
  }
  return { ok: true, present: true, pointer: { path: scopePointerDisplayPathOf(workspace, resolved.path), sha256, bytes: buffer.length } }
}

// [O3-R2] 以下接原 tools-main.js:1190–1275 段（同一族，逐字移动）。

// 早期版本 Chain A · A4/7：`scope_list({compact:true})` 精简视图 —— **只读投影**，不改派生/账本。
//  - detail（+id）：items 只留 key/title/state/reason/reasons/gates 摘要 + ticketId/chainId/sourceDone；
// 省略 note/evidence/dependencyTree/depKeys/gateReadings/source 全量与 sourceDrift 明细；note 给回捞指针。
//  - list（无 id）：只留 id/title/progress/counts/closureReady/archived/四组 key 列表。
// 默认（compact 缺省/false）路径**逐字节不变**（golden 见 `早期证据目录`）。
/** 早期版本 A4/7 [D12]：compact 投影用本地字符串归一（tools-main 无 textOf 依赖；仅只读投影）。 */
const scopeTextOf = (value) => (value === null || value === undefined ? '' : (typeof value === 'string' ? value : String(value)))
const SCOPE_LIST_COMPACT_GATE_KEYS = Object.freeze(['depsSatisfied', 'resourceFree', 'paused', 'silent', 'slotFree'])
const SCOPE_LIST_COMPACT_OMITTED = Object.freeze([
  'items[].note（按需回捞：superagent_scope_list({id}) 全量）',
  'items[].evidence',
  'items[].dependencyTree/depKeys/gateReadings/source',
  'dependencyTree',
  'dependencyText',
  'sourceDrift 明细',
])

function compactScopeItemOf(item) {
  const gates = isScopeObject(item?.gates) ? item.gates : {}
  const compactGates = {}
  for (const name of SCOPE_LIST_COMPACT_GATE_KEYS) compactGates[name] = gates[name] === true
  const contextRefs = Array.isArray(item?.contextRefs) ? item.contextRefs.filter((row) => typeof row === 'string') : []
  // 2026-12-07（authz 记录批 R2 / lead D2）：compact 是手工枚举的第二套投影 ⇒ 显式加 authz + authzLabel，
  // 与 full detail（publicItemOf）同值；缺失兜底 strict ⇒ 「任何视图都不缺 authz」。
  const authz = scopes.isScopeAuthzLevel(item?.authz) ? scopeTextOf(item.authz) : scopes.SCOPE_AUTHZ_DEFAULT
  return {
    key: scopeTextOf(item?.key),
    title: scopeTextOf(item?.title),
    state: scopeTextOf(item?.state),
    authz,
    authzLabel: scopes.authzLabelOf(authz),
    reason: scopeTextOf(item?.reason) === '' ? null : scopeTextOf(item?.reason),
    reasons: Array.isArray(item?.reasons) ? item.reasons.filter((row) => typeof row === 'string') : [],
    gates: compactGates,
    ticketId: scopeTextOf(item?.ticketId) === '' ? null : scopeTextOf(item?.ticketId),
    chainId: scopeTextOf(item?.chainId) === '' ? null : scopeTextOf(item?.chainId),
    sourceDone: item?.source?.done === true,
    ...(item?.deferredNoSlot === true ? { deferredNoSlot: true } : {}),
    // 早期版本 / F9-B R3 [B3]：v2 持久 state 只读回显（仅命中时出现 ⇒ v1/旧输出不变）。
    ...(typeof item?.persistedState === 'string' && item.persistedState !== '' ? { persistedState: item.persistedState } : {}),
    ...(item?.abandoned === true ? { abandoned: true } : {}),
    // 早期环 V [Q18 ⑨/⑩/Q14]：上下文摘要 / 环精确投影 / 软删标记（仅命中时出现 ⇒ 旧输出兼容）。
    ...(contextRefs.length > 0 ? { contextRefs, contextSummary: `${contextRefs.slice(0, 2).join(' → ')}${contextRefs.length > 2 ? ` …（共 ${contextRefs.length} 条）` : ''}` } : {}),
    ...(isScopeObject(item?.ring) ? { ring: { index: item.ring.index, number: item.ring.number, total: item.ring.total, title: item.ring.title, text: item.ring.text } } : {}),
    ...(item?.excluded === true ? { excluded: true, droppedAt: item.droppedAt ?? null, droppedReason: item.droppedReason ?? null } : {}),
  }
}

function compactScopeDetailOf(view) {
  return {
    id: view.id,
    title: view.title,
    archived: view.archived === true,
    // N-4 R2：负责会话（仅命中时出现；compact 不省略——1 个短串，非噪音）。
    ...(scopeTextOf(view.leadSessionId) === '' ? {} : { leadSessionId: scopeTextOf(view.leadSessionId) }),
    progress: view.progress,
    counts: view.counts,
    closureReady: view.closureReady === true,
    readyKeys: Array.isArray(view.readyKeys) ? [...view.readyKeys] : [],
    blockedKeys: Array.isArray(view.blockedKeys) ? [...view.blockedKeys] : [],
    needsUserKeys: Array.isArray(view.needsUserKeys) ? [...view.needsUserKeys] : [],
    deferredKeys: Array.isArray(view.deferredKeys) ? [...view.deferredKeys] : [],
    ...(Array.isArray(view.deferredNoSlotKeys) && view.deferredNoSlotKeys.length > 0 ? { deferredNoSlotKeys: [...view.deferredNoSlotKeys] } : {}),
    // 早期环 V [Q14 ③]：软删投影（仅命中时出现）。
    ...(Array.isArray(view.excludedKeys) && view.excludedKeys.length > 0 ? { excludedKeys: [...view.excludedKeys], excludedCount: view.excludedKeys.length } : {}),
    // 早期版本 / F9-B R3：显式废弃投影（仅命中时出现；非阻断/不可 release）。
    ...(Array.isArray(view.abandonedKeys) && view.abandonedKeys.length > 0 ? { abandonedKeys: [...view.abandonedKeys], abandonedCount: view.abandonedKeys.length } : {}),
    items: (Array.isArray(view.items) ? view.items : []).filter((row) => isScopeObject(row)).map(compactScopeItemOf),
    compact: true,
    omitted: [...SCOPE_LIST_COMPACT_OMITTED],
  }
}

function compactScopeSummaryOf(view) {
  return {
    id: view.id,
    title: view.title,
    ...(scopeTextOf(view.leadSessionId) === '' ? {} : { leadSessionId: scopeTextOf(view.leadSessionId) }),
    progress: view.progress,
    counts: view.counts,
    closureReady: view.closureReady === true,
    archived: view.archived === true,
    readyKeys: Array.isArray(view.readyKeys) ? [...view.readyKeys] : [],
    blockedKeys: Array.isArray(view.blockedKeys) ? [...view.blockedKeys] : [],
    needsUserKeys: Array.isArray(view.needsUserKeys) ? [...view.needsUserKeys] : [],
    deferredKeys: Array.isArray(view.deferredKeys) ? [...view.deferredKeys] : [],
    ...(Array.isArray(view.excludedKeys) && view.excludedKeys.length > 0 ? { excludedKeys: [...view.excludedKeys], excludedCount: view.excludedKeys.length } : {}),
    ...(Array.isArray(view.abandonedKeys) && view.abandonedKeys.length > 0 ? { abandonedKeys: [...view.abandonedKeys], abandonedCount: view.abandonedKeys.length } : {}),
  }
}

// [O3-R2] 以下接原 tools-main.js:2243–2338 段（同一族，逐字移动）。

/**
 * 事务内归档门禁复算用的**同步**派生上下文（无 IO；源文档结果由调用方预读注入）。
 * 字段口径与 `scopeViewContextOf` 一致（tickets/chains/sources/paused/silent/槽位读数）。
 * 早期版本 A4/7 [D13]：槽位读数必须与读路径预检同源（否则事务内 `slotFree` 被误判为 true ⇒
 * deferred(no-slot) 派生消失 ⇒ 已收口 scope 事务内复算被误拒）。
 */
function scopeSyncViewContextOf(state, scopesList, sources, slotReading = {}) {
  const pauseReading = (() => { try { return scopes.workspacePauseReading(state) } catch { return { paused: false, count: 0 } } })()
  const silentReading = (() => { try { return scopes.workspaceSilentReading(state, Date.now()) } catch { return { silent: false, holds: [] } } })()
  return {
    nowMs: Date.now(),
    tickets: isScopeObject(state?.tickets) ? state.tickets : {},
    chains: isScopeObject(state?.chains) ? state.chains : {},
    // 早期版本 / F9-B R3：事务内复算与读路径同口径（早期版本 / v1 兼容退役 R2 起生产恒 v2；v1 读侧已 fail-closed）。
    ...(Number.isInteger(state?.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
    scopes: scopesList,
    sources,
    paused: pauseReading.paused === true,
    silent: silentReading.silent === true,
    runningWorkers: Number.isFinite(slotReading.runningWorkers) ? slotReading.runningWorkers : 0,
    maxConcurrentWorkers: Number.isFinite(slotReading.maxConcurrentWorkers) ? slotReading.maxConcurrentWorkers : 0,
  }
}

// ---------------------------------------------------------------------------
// 早期环 V：scope 项增删通道公共 helper
//  - item 级 `contextRefs`（动工前必读指针）结构归一：复用 T 环 `context-refs.js#normalizeContextRefs`（单一实现）；
//  - drop/add 的 **Q12 审阅门**接线：复用 T 环 host hook `scopeAudit`（继承 lead 上下文的独立审核 AI；
//    ⛔ 工具层不重复实现审核逻辑）；hook 未接线/不可用 ⇒ needs-user 上报且不执行（⛔ 不静默 fail-closed）。
// ---------------------------------------------------------------------------

/** item 级 contextRefs 参数归一（结构；存在性由 release 门禁按 T 环同一校验实现复核）。 */
function scopeItemContextRefsArgOf(args, field = 'contextRefs') {
  const normalized = contextRefs.normalizeContextRefs(args?.contextRefs, { field, max: scopes.SCOPE_LIMITS.contextRefs })
  if (normalized.ok !== true) return normalized
  const present = args !== null && typeof args === 'object' && Object.prototype.hasOwnProperty.call(args, 'contextRefs')
  return { ok: true, refs: normalized.refs, present }
}

/** 读路径复读 scope 简报（drop/add 返回体用；fail-soft）。 */
async function scopeBriefOfId(workspace, id) {
  try {
    const state = await readState(workspace)
    const scopesAfter = scopes.normalizeScopes(state)
    const scope = scopes.findScopeById(scopesAfter, id)
    if (scope === undefined) return null
    const sources = await readScopeSourcesOf(workspace, scopesAfter, { onlyId: id })
    const ctx = await scopeViewContextOf(workspace, state, scopesAfter, { sources })
    return scopeBriefOf(scope, ctx)
  } catch {
    return null
  }
}


/**
 * 早期版本 / F9-B R2：scope 项级「drop 口径」审核请求（**单一投影实现**）。
 * 复用方：`scope_drop`（软删）+ `scope_update(state="abandoned")`（显式废弃）——两动作同一审核口径
 * （未物化/无依赖/理由充分），⛔ 不复制第二套 evidence/note/派生 state 投影。
 * @param {string} workspace
 * @param {{scopeId:string, scope:object, viewBefore:object, item:object, reason:string,
 *   originSessionId:string, agent?:object}} input
 */
async function scopeItemDropAuditOf(workspace, input = {}) {
  const viewBefore = isScopeObject(input.viewBefore) ? input.viewBefore : {}
  const auditViewItems = (Array.isArray(viewBefore.items) ? viewBefore.items : []).slice(0, 100).map((row) => ({
    key: row?.key ?? null,
    title: row?.title ?? null,
    state: row?.state ?? null,
    reason: row?.reason ?? null,
    ticketId: row?.ticketId ?? null,
    chainId: row?.chainId ?? null,
    excluded: row?.excluded === true,
    // 早期环 F7：drop 审核投影补 evidence/note（口径同 archive；与 scope.items/派生 view 同源）。
    evidence: Array.isArray(row?.evidence) ? row.evidence.slice(0, 10) : [],
    note: typeof row?.note === 'string' ? row.note.slice(0, 300) : '',
  }))
  return scopeItemWriteAuditOf(workspace, {
    kind: 'drop',
    scopeId: textOfScope(input.scopeId),
    scope: plain({ id: input.scope?.id, title: input.scope?.title, items: input.scope?.items }),
    view: {
      closureReady: viewBefore.closureReady === true,
      progress: plain(viewBefore.progress ?? null),
      counts: plain(viewBefore.counts ?? null),
      excludedKeys: Array.isArray(viewBefore.excludedKeys) ? [...viewBefore.excludedKeys] : [],
      items: auditViewItems,
    },
    item: isScopeObject(input.item) ? input.item : null,
    reason: textOfScope(input.reason),
    originSessionId: textOfScope(input.originSessionId),
    agent: input.agent,
  })
}



export { validateLeadSessionTargetOf, applyPreBindingsOf, scopeViewContextOf, slotReadingOf, readScopeSourcesOf, scopeBriefOf, scopeAcceptanceArgOf, scopeDeliverableArgOf, scopeCtxArgOf, SCOPE_LIST_COMPACT_OMITTED, compactScopeDetailOf, compactScopeSummaryOf, scopeSyncViewContextOf, scopeItemContextRefsArgOf, scopeItemDropAuditOf }
