/**
 * scope-closure.js — 早期版本 / 0.6.40 环2
 * **授权范围收口门（closure）核心**：scope 静默判定 + 未勾销清单 + `state.scopes[].closure` 落账 +
 * `scope/closure-check` 事件 + lead 一行注入（**静默状态/内容跃迁时发一次**）。零 `@deepseek-ai/*` import。
 *
 * 口径（唯一权威 = `早期证据目录` §6 + `早期证据目录` §3.11；
 * 注入门禁被 **早期版本 A4/7 [D10] + 2026-11-21 10:17 裁定**覆盖）：
 *  - 触发 = **scope 静默**：无活跃物化票（该 scope 内无 running 派生项）且无在跑/待批链绑定
 *    （早期版本 S 环起**移除「无当前可自动放行候选」条件**：自动放行驱动已删除，推进靠 lead 手动 release）；
 *  - 动作 = 生成**未勾销清单**（非 done 项 + 结构化原因）⇒ `state.scopes[].closure =
 *    {checkedBy, checkedAt, itemsLeft[]}` + 事件 `scope/closure-check` + **一行注入 lead**（含 scope 明细指针）；
 *  - `itemsLeft=[]` ⇒ 记 closure + 「可收口」提示，**不注入噪音**；
 *  - **注入门禁（D10）**：只在静默状态/内容**跃迁**时注入一次（`previous=null` 或 `signature` 变化）；
 *    **同内容/同签名（含上次注入失败）永不重发**（⛔ 不再有「同签名失败重试」路径）；**⛔ 无每日限流**
 *    （同日多次真实跃迁 ⇒ 每次各 1 条；跨天无跃迁 ⇒ 不注入）；`attempts` 仅只读观测。
 *  - **D13**：收口清单保留全部非 done 项（不勾销/不删项）；`deferredNoSlot=true` 的长期 no-slot 派生项
 * 行内标 `softDeferred=true`/`blocksClosure=false`（不阻断收口，可归档、可回捞）；closureReady 取派生
 *    「阻断项=0」口径（done + deferred(no-slot) 全覆盖），通知写明「未勾销 N 项」与 deferred(no-slot) 计数。
 *  - lead 处置（release / deferred）改变签名后可再检；⛔ 不静默销项、⛔ 不缩范围。
 *
 * 状态全派生：本模块**不写 item 状态**，只读 `host/scopes.js#deriveScopeView` 派生结果；
 * `closure` 是收口门自身的检查记录（checkedBy/checkedAt/itemsLeft/签名），不是第四状态机。
 *
 * @module dsh-fwsupreagent/host/scope-closure
 */

import { createHash } from 'node:crypto'

import {
  deriveScopeView,
  normalizeScopes,
  readScopeSourceParsed,
  workspacePauseReading,
  workspaceSilentReading,
} from './scopes.js'
import { uniqueStrings, textOf, fromChainStatus } from './status-normalize.js'
// 早期版本 R2-A1：通知追踪字段白名单单一来源（host/notification-address.js）。
import { pickNotificationTraceFields } from './notification-address.js'
// 早期版本b / 0.6.41 环1 R1：静默活跃判定只看链终态
// （链状态枚举以 `host/chain.js#CHAIN_STATUS` 为准，⛔ 不自造词表）。
import { CHAIN_STATUS } from './chain.js'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 收口门审计事件 kind（用户在任务卡明确指定：`scope/closure-check`）。 */
export const SCOPE_CLOSURE_EVENT = 'scope/closure-check'

/** 收口门默认参数（⛔ 不新增 settings.json 键；只走驱动注入参数/apply config 现有口径）。 */
export const SCOPE_CLOSURE_DEFAULTS = Object.freeze({
  enabled: true,
  /** 检查间隔（ms）：scope 静默检查周期（独立于已删除的 auto 放行驱动）。 */
  intervalMs: 60_000,
  /** 每轮最多扫多少个已知工作区（防失控）。 */
  maxWorkspaces: 10,
  /**
   * ⚠️ legacy（早期版本 A4/7 [D10] 起**不再驱动注入门禁**，仅保留常量/参数/status 读兼容）：
   * 旧口径「同签名注入失败最多重试 N 次」已被 2026-11-21 10:17 裁定覆盖 ——
   * **同签名（含上次注入失败）一律不再注入**，注入只在静默状态/内容跃迁时发一次（⛔ 无每日限流）。
   */
  maxInjectAttempts: 3,
  /** 事件/closure 清单里保留的 itemsLeft 行上限（防膨胀；完整清单见 state）。 */
  itemsLeftEventCap: 50,
})

/** 未勾销项分类（任务卡口径：未物化/失败/延后/needsUser；running 为防御性兜底）。 */
export const SCOPE_CLOSURE_LEFT_KINDS = Object.freeze([
  'unmaterialized',
  'failed',
  'deferred',
  'needsUser',
  'running',
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isoOf = (ms) => {
  try {
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : ''
  } catch {
    return ''
  }
}
const sha16Of = (value) => createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex').slice(0, 16)
const clipText = (value, max) => {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) : text
}
// ---------------------------------------------------------------------------
// 纯函数：未勾销清单 / 签名 / 静默判定 / 注入文本
// ---------------------------------------------------------------------------

/** 是否已 bound（纳管既有链/票的只读投影项；item 字段 ticketId/chainId 任一非空）。 */
function isBoundItemOf(item) {
  return textOf(item?.ticketId) !== '' || textOf(item?.chainId) !== ''
}

/** 单个非 done 项的分类（按派生状态映射；早期版本 S 环删除 hold 机制后无 hold 分类）。 */
export function closureKindOf(item) {
  const state = textOf(item?.state)
  if (state === 'done') return 'done'
  if (state === 'deferred') return 'deferred'
  if (state === 'failed') return 'failed'
  if (state === 'needsUser') return 'needsUser'
  if (state === 'running') return 'running'
  return 'unmaterialized'
}

/**
 * 构造未勾销清单（**非 done 项** + 结构化原因；source-done 项在派生层已是 done ⇒ 自动排除，Q2 口径）。
 * @param {object} view `deriveScopeView` 结果
 * @returns {Array<{key:string,title:string,state:string,kind:string,reason:string|null,reasons:string[],ticketId:string|null,sourceDone:boolean,needsReview:boolean}>}
 */
export function buildClosureItemsLeft(view) {
  const items = Array.isArray(view?.items) ? view.items : []
  const out = []
  for (const item of items) {
    if (!isObject(item)) continue
    if (item.state === 'done') continue
    const bound = isBoundItemOf(item)
    const effectiveReasons = uniqueStrings(item.reasons)
    const kind = closureKindOf({ ...item, reasons: effectiveReasons })
    if (kind === 'done') continue
    const rawReason = textOf(item.reason)
    // 早期版本 A4/7：`deferredNoSlot=true`（scopes.js 长期 no-slot 纯派生降级）⇒ 行内只读标记
    // softDeferred / blocksClosure=false：**不勾销**但**不阻断收口**（可归档、可回捞；⛔ 不删项/不改 item 状态）。
    const softDeferred = item.deferredNoSlot === true
    // 早期版本 / F9-B R3 [B3-3]：v2 持久 state='abandoned'（显式废弃）⇒ 同样不勾销但**不阻断收口**
    // （对齐 deferred(no-slot)/excluded；excluded 软删项仍保留旧 blocksClosure 口径不变）。
    const softAbandoned = item.abandoned === true
    out.push({
      key: textOf(item.key) || '?',
      title: clipText(textOf(item.title) || textOf(item.key) || '?', 200),
      state: textOf(item.state) || 'unknown',
      kind,
      reason: rawReason || null,
      reasons: effectiveReasons,
      ticketId: textOf(item.ticketId) || null,
      ...(item.ticket?.status !== undefined ? { ticketStatus: textOf(item.ticket.status) } : {}),
      sourceDone: item.source?.done === true,
      needsReview: item.source?.needsReview === true || item.reasons?.includes?.('needs-review') === true,
      ...(bound ? { bound: true } : {}),
      blocksClosure: softDeferred !== true && softAbandoned !== true,
      ...(softDeferred ? { softDeferred: true } : {}),
      ...(softAbandoned ? { softAbandoned: true } : {}),
    })
  }
  return out
}

/** 未勾销清单签名（同 scope 同清单 ⇒ 同签名；lead 处置改变清单 ⇒ 签名变）。 */
export function closureSignatureOf(scopeId, itemsLeft) {
  const rows = (Array.isArray(itemsLeft) ? itemsLeft : []).map((item) => [
    textOf(item?.key),
    textOf(item?.state),
    textOf(item?.kind),
    textOf(item?.reason),
  ])
  return sha16Of(JSON.stringify({ scopeId: textOf(scopeId), items: rows }))
}

/**
 * scope 视图内「绑定到**非终态链**」的 item key 列表（active-chain 判据**单点实现**；
 * `isScopeQuiescent` 与 watchdog scope 督促（早期版本-F11 环1）共用，⛔ 不造第二套链活跃判定）。
 *
 * 口径（与 isScopeQuiescent 原实现逐字一致）：item.chainId 非空 + 链存在 + `fromChainStatus` 非
 * DONE/STOPPED/ABANDONED（早期版本b：abandoned 亦为终态）⇒ 活跃；链不存在（chain-missing）不算活跃；archived scope 由调用方先排除。
 * @param {object} view `deriveScopeView` 结果
 * @param {object} [ctx] 派生上下文（`{chains}`）
 * @returns {string[]} item key 列表（去空；顺序按 view.items）
 */
export function activeChainItemKeysOf(view, ctx = {}) {
  const items = Array.isArray(view?.items) ? view.items : []
  const chains = isObject(ctx?.chains) ? ctx.chains : {}
  const activeChains = []
  for (const item of items) {
    if (!isObject(item)) continue
    const chainId = textOf(item.chainId)
    if (chainId === '') continue
    const chain = isObject(chains[chainId]) ? chains[chainId] : undefined
    if (chain === undefined) continue
    const status = fromChainStatus(chain)
    // 早期版本b / R2：abandoned（需求取消/放弃）与 done 同属终态 ⇒ 不算 active-chain。
    // R2：stopped 已删（旧值读归一为 paused ⇒ paused 仍算 active/可恢复）。
    if (status === CHAIN_STATUS.DONE || status === CHAIN_STATUS.ABANDONED) continue
    activeChains.push(textOf(item.key))
  }
  return activeChains.filter((key) => key !== '')
}

/**
 * scope 静默判定（收口门触发条件）：**无活跃物化票 且 无在跑/待批链绑定**（早期版本 S 环删除「无当前可自动放行候选」条件）。
 *
 * 早期版本b / 0.6.41 环1 R1：**chain 绑定的非终态链也算活跃**——
 * 链 paused(含安装门 awaiting-install-approval)/needs_you 的绑定项派生 state 不是 running（blocked/needsUser），
 * 只看 running 会把「链还在跑」误判静默并注入收口清单 ⇒ 显式按 `ctx.chains` 判非终态链为活跃。
 * 终态链（done/stopped）按现有语义（done ⇒ 项 done 不进清单；stopped ⇒ 项 failed 正常进清单）。
 * 链不存在（chain-missing）不算「非终态链」⇒ 保持可静默（由未勾销清单如实上报绑定缺失）。
 * @param {object} scope 归一化 scope
 * @param {object} view deriveScopeView 结果
 * @param {object} ctx 派生上下文（与 deriveScopeView 同口径；早期版本 S 环起不再复算放行候选）
 * @returns {{quiescent:boolean, reason:string, activeTickets?:string[], activeChains?:string[]}}
 */
export function isScopeQuiescent(scope, view, ctx = {}) {
  if (scope?.archived === true) return { quiescent: false, reason: 'archived' }
  const items = Array.isArray(view?.items) ? view.items : []
  const running = items.filter((item) => isObject(item) && item.state === 'running')
  if (running.length > 0) {
    return { quiescent: false, reason: 'active-tickets', activeTickets: running.map((item) => textOf(item.key)).filter((key) => key !== '') }
  }
  // 早期版本b R1：chain 绑定的非终态链也算活跃（不判静默、不注入收口清单）——判据单点 = activeChainItemKeysOf。
  const activeChains = activeChainItemKeysOf(view, ctx)
  if (activeChains.length > 0) {
    return { quiescent: false, reason: 'active-chain', activeChains }
  }
  return { quiescent: true, reason: 'silent' }
}

/** 收口门读取（state.scopes[].closure 归一化，供面板/测试/事件共用）。 */
export function normalizeClosureRecord(raw) {
  if (!isObject(raw)) return null
  const itemsLeftRaw = Array.isArray(raw.itemsLeft) ? raw.itemsLeft : []
  const itemsLeft = []
  for (const row of itemsLeftRaw) {
    if (!isObject(row)) continue
    const key = textOf(row.key)
    if (key === '') continue
    // 早期版本 A4/7 [D11 只读兼容]：旧 name 归一为新规范名（不回写旧名）；[D13] 保留 softDeferred/blocksClosure 只读标记。
    const softDeferred = row.softDeferred === true
    // 早期版本 / F9-B R3：保留显式废弃只读标记（不勾销/不阻断；旧记录无该字段 ⇒ 行为不变）。
    const softAbandoned = row.softAbandoned === true
    itemsLeft.push({
      key,
      title: clipText(textOf(row.title) || key, 200),
      state: textOf(row.state) || 'unknown',
      kind: textOf(row.kind) || 'unmaterialized',
      reason: textOf(row.reason) === '' ? null : textOf(row.reason),
      reasons: uniqueStrings(row.reasons),
      ticketId: textOf(row.ticketId) || null,
      sourceDone: row.sourceDone === true,
      needsReview: row.needsReview === true,
      blocksClosure: softDeferred !== true && softAbandoned !== true,
      ...(softDeferred ? { softDeferred: true } : {}),
      ...(softAbandoned ? { softAbandoned: true } : {}),
    })
  }
  const notified = isObject(raw.notified)
    ? {
      at: textOf(raw.notified.at) || null,
      ok: raw.notified.ok === true,
      skipped: textOf(raw.notified.skipped) || null,
      code: textOf(raw.notified.code) || null,
      sessionId: textOf(raw.notified.sessionId) || null,
      mode: textOf(raw.notified.mode) || null,
      signature: textOf(raw.notified.signature) || null,
      attempts: Number.isInteger(raw.notified.attempts) && raw.notified.attempts >= 0 ? raw.notified.attempts : 0,
      // 早期版本 R8：目标解析来源/回退留痕（只读审计；⛔ 非事件 kind）。
      targetSource: textOf(raw.notified.targetSource) || null,
      resolvedVia: textOf(raw.notified.resolvedVia) || null,
      ...(Array.isArray(raw.notified.considered) ? { considered: raw.notified.considered.filter(isObject).slice(0, 8) } : {}),
    }
    : null
  const blockingItemsLeftCount = itemsLeft.filter((row) => row.blocksClosure !== false).length
  const deferredNoSlotCount = itemsLeft.filter((row) => row.softDeferred === true).length
  return {
    checkedBy: textOf(raw.checkedBy) || '',
    checkedAt: textOf(raw.checkedAt) || '',
    signature: textOf(raw.signature) || '',
    itemsLeft,
    itemsLeftCount: itemsLeft.length,
    blockingItemsLeftCount,
    deferredNoSlotCount,
    // 早期版本 A4/7 [D13]：closureReady 以落账值优先（「阻断项=0」派生口径在写点算）；旧记录无该字段 ⇒ 兼容旧口径。
    closureReady: typeof raw.closureReady === 'boolean' ? raw.closureReady : itemsLeft.length === 0,
    notified,
    ...(isObject(raw.quiescence) ? { quiescence: { ...raw.quiescence } } : {}),
    ...(Number.isFinite(raw.injectAttempts) ? { injectAttempts: raw.injectAttempts } : {}),
  }
}

/** 一行注入文本（lead 只看一行 + 指针到 scope 明细；itemsLeft=[] 不调用本函数）。 */
export function buildClosureNotice({ workspace = '', scope, view, itemsLeft, signature, closureReady = false } = {}) {
  const rows = Array.isArray(itemsLeft) ? itemsLeft : []
  const scopeId = textOf(scope?.id) || '?'
  const title = clipText(textOf(scope?.title) || scopeId, 80)
  const progress = isObject(view?.progress) ? view.progress : { done: 0, total: rows.length }
  const total = Number.isFinite(progress.total) ? progress.total : rows.length
  const done = Number.isFinite(progress.done) ? progress.done : Math.max(0, total - rows.length)
  const shown = rows.slice(0, 8).map((item) => {
    const kind = textOf(item.kind)
    const reason = textOf(item.reason)
    // 早期版本 R5：**去重前缀**。
    // reason 已带 `${kind}:` 前缀时只显示一次，其它格式（含依赖首因如 `deps-not-done:R1`、
    // `unmaterialized:deps-not-done:A1`）保持原样（纯文案，零语义变化；签名口径不含渲染文本）。
    const display = reason === ''
      ? kind
      : (kind !== '' && reason.startsWith(`${kind}:`) ? reason : `${kind}:${reason}`)
    return `${item.key}(${display})`
  })
  const suffix = rows.length > shown.length ? `…等 ${rows.length} 项` : ''
  const deferredNoSlot = rows.filter((row) => row.softDeferred === true).length
  // 早期版本 / F9-B R3：显式废弃（softAbandoned）同样不阻断收口，通知计数并列（旧账本 0 命中 ⇒ 文本逐字不变）。
  const softAbandoned = rows.filter((row) => row.softAbandoned === true).length
  // 早期版本 A4/7 [D13]：未勾销项里若含 deferred(no-slot)（不阻断收口）⇒ 明示计数；当 closureReady 且未勾销>0 时
  // 文本给「可归档（未勾销 N 项均为 deferred(no-slot)，不阻断收口）」——**不勾销/不删项**。
  const softParts = []
  if (deferredNoSlot > 0) softParts.push(`deferred(no-slot) ${deferredNoSlot} 项`)
  if (softAbandoned > 0) softParts.push(`已废弃 ${softAbandoned} 项`)
  const softNote = softParts.length > 0 ? `；其中 ${softParts.join('、')}不阻断收口` : ''
  const archiveNote = closureReady === true && rows.length > 0
    ? (softAbandoned > 0
        ? ` ⇒ 可归档（未勾销 ${rows.length} 项中 ${softParts.join('、')}不阻断收口）`
        : ` ⇒ 可归档（未勾销 ${rows.length} 项均为 deferred(no-slot)，不阻断收口）`)
    : ''
  const pointer = `superagent_scope_list({id:"${scopeId}"})`
  return `【授权范围收口门】scope ${scopeId}「${title}」已静默（无活跃票）：未勾销 ${rows.length}/${total} 项（done ${done}）—— ${shown.join('、')}${suffix}${softNote}${archiveNote} ⇒ 明细 ${pointer}（closure 已落 state.scopes[].closure，签名 ${textOf(signature)}）${workspace === '' ? '' : `｜workspace ${workspace}`}`
}

/**
 * 批量汇总签名（同一通知目标（lead）的多个静默 scope 同轮 ⇒ 同签名；
 * 用于注入幂等键 `SCOPECLOSURE:batch:<hash>` 与文本留痕；⛔ 含各 scope 自己的签名。）
 */
export function closureBatchSignatureOf(rows) {
  const parts = (Array.isArray(rows) ? rows : [])
    .map((row) => `${textOf(row?.scope?.id)}:${textOf(row?.signature)}`)
    .sort()
  return sha16Of(parts.join('\n'))
}

/**
 * 多 scope 汇总一行（同 lead 的 2+ 静默 scope 只发一条；单 scope 仍用 `buildClosureNotice`，文本逐字不变）。
 * 口径：N 个 scope 静默 + 逐 scope id + 未勾销共 M 项 + 明细指针；每 scope 的 closure/事件仍各自落账。
 */
export function buildClosureBatchNotice({ workspace = '', rows = [], batchSignature = '' } = {}) {
  const list = (Array.isArray(rows) ? rows : []).filter((row) => isObject(row) && isObject(row.scope))
  const shown = list.slice(0, 8)
  const ids = list.map((row) => textOf(row.scope.id) || '?')
  const shownIds = shown.map((row) => textOf(row.scope.id) || '?')
  const suffix = ids.length > shownIds.length ? `…等 ${ids.length} 个` : ''
  const total = list.reduce((sum, row) => sum + (Array.isArray(row.itemsLeft) ? row.itemsLeft.length : 0), 0)
  const pointers = shownIds.map((id) => `superagent_scope_list({id:"${id}"})`).join('、')
  return `【授权范围收口门】${ids.length} 个 scope 静默：${shownIds.join('/')}${suffix}，未勾销共 ${total} 项 ⇒ 明细 ${pointers}（closure 已落 state.scopes[].closure，签名 batch:${textOf(batchSignature)}）${workspace === '' ? '' : `｜workspace ${workspace}`}`
}

/** 可收口提示（itemsLeft=[]；不进注入，只落 closure/事件/面板）。 */
export function buildClosureReadyHint({ scope, view, signature } = {}) {
  const scopeId = textOf(scope?.id) || '?'
  const title = clipText(textOf(scope?.title) || scopeId, 80)
  const progress = isObject(view?.progress) ? view.progress : { done: 0, total: 0 }
  return `【授权范围收口门】scope ${scopeId}「${title}」全部勾销（${progress.done}/${progress.total}）⇒ 可收口（closure 已记，签名 ${textOf(signature)}；不注入噪音）`
}

/** 构造 closure 记录（写入 `state.scopes[].closure`；签名/未勾销清单/注入结果同源）。 */
export function buildClosureRecord({
  scope,
  view,
  itemsLeft,
  signature,
  checkedBy = 'plugin:scope-closure-driver',
  checkedAt = isoOf(Date.now()),
  quiescence = {},
  injected = null,
  previous = null,
  closureReady = null,
} = {}) {
  const rows = Array.isArray(itemsLeft) ? itemsLeft : []
  const previousNotified = isObject(previous?.notified) ? previous.notified : null
  // 早期版本 A4/7 [D10]：attempts 仅**只读观测**（不再驱动重试门禁；同签名含失败一律不重发）。
  const notified = isObject(injected)
    ? {
      at: checkedAt,
      ok: injected.ok === true,
      skipped: textOf(injected.skipped) || null,
      code: textOf(injected.code) || null,
      sessionId: textOf(injected.sessionId) || null,
      mode: textOf(injected.mode) || null,
      signature,
      attempts: (Number.isInteger(previousNotified?.attempts) ? previousNotified.attempts : 0) + (injected.ok === true || textOf(injected.skipped) !== '' ? 0 : 1),
      // 早期版本 R8：归属解析来源/resolvedVia/considered 摘要（审计留痕；字段新增，不改事件 kind）。
      targetSource: textOf(injected.targetSource) || null,
      resolvedVia: textOf(injected.resolvedVia) || null,
      // 早期版本 R8b（收敛版）：可追踪字段（targetSessionId+tracePath+objectRefs；复用既有记录结构，字段可选追加）。
      // 早期版本 R2-A1：白名单/复制口径收敛到 `notification-address.js#pickNotificationTraceFields`
      // （text 口径；`resolvedVia` 仍由上行显式赋值 —— 本记录恒有该键 ⇒ 不在白名单展开中重复）。
      ...pickNotificationTraceFields(injected, { fields: ['targetSessionId', 'sourceSessionId', 'tracePath'] }),
      ...(Array.isArray(injected.considered) ? { considered: injected.considered.filter(isObject).slice(0, 8) } : {}),
      // 多 scope 汇总注入：批键/批大小/成员/未勾销总数（字段可选追加；单 scope 不出现该键）。
      ...(isObject(injected.batch) ? { batch: { ...injected.batch, scopeIds: Array.isArray(injected.batch.scopeIds) ? [...injected.batch.scopeIds] : [] } } : {}),
    }
    : (previousNotified !== null && textOf(previousNotified.signature) === signature ? previousNotified : null)
  const blockingItemsLeftCount = rows.filter((row) => row.blocksClosure !== false).length
  const deferredNoSlotCount = rows.filter((row) => row.softDeferred === true).length
  return {
    checkedBy: textOf(checkedBy) || 'plugin:scope-closure-driver',
    checkedAt,
    signature,
    itemsLeft: rows,
    itemsLeftCount: rows.length,
    // 早期版本 A4/7 [D13]：closureReady 优先取派生视图口径（阻断项=0，含 done+deferred(no-slot)）；缺省回退清单口径。
    closureReady: typeof closureReady === 'boolean' ? closureReady : blockingItemsLeftCount === 0,
    blockingItemsLeftCount,
    deferredNoSlotCount,
    ...(isObject(quiescence) ? { quiescence: { ...quiescence } } : {}),
    notified,
  }
}

// ---------------------------------------------------------------------------
// 周期驱动（真实 IO 由 index.js 注入；可注入 fake 便于单测）
// ---------------------------------------------------------------------------

/**
 * 收口门周期驱动。
 *
 * deps:
 *  - readState(workspace) → state；withState(workspace, mutate) → mutate 结果；
 *  - appendEvent(workspace, event)；listWorkspaces() → string[]；
 *  - resolveLead(workspace, state) → `{sessionId}`/string（checkedBy 用；缺省 ⇒ 'plugin:scope-closure-driver'）；
 *  - injectLead({workspace, state, text}) → `{ok,code,sessionId,mode}`（**复用既有 lead 解析/注入口径**；缺省 ⇒ 不注入、fail-soft 记 code）；
 *  - countRunningWorkers(workspace, state) → number；runtimeConfig(workspace) → `{maxConcurrentWorkers}`；
 *  - readSource(workspace, sourcePath) → `readScopeSourceParsed` 结果（缺省用 host/scopes.js 同实现）；
 *  - now()、trace(line)；enabled/intervalMs/maxWorkspaces/maxInjectAttempts 可覆盖。
 *
 * @returns {{runOnce:(options?:object)=>Promise<object>, start:Function, stop:Function, status:Function}}
 */
export function createScopeClosureDriver(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : async () => ({})
  const withStateFn = typeof d.withState === 'function' ? d.withState : async (_workspace, mutate) => mutate({})
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : async () => undefined
  const listWorkspacesFn = typeof d.listWorkspaces === 'function' ? d.listWorkspaces : async () => []
  const resolveLeadFn = typeof d.resolveLead === 'function' ? d.resolveLead : async () => undefined
  // 早期版本 R8：**按 scope 归属解析通知目标**（注入；
  // 生产=index.js 统一通知目标解析：scope.leadSessionId（失效则绑定链 ownerSessionId）→ 无归属回退
  // 记录的 state.leadSession/校验型 lead resolver 并带 resolvedVia 留痕）。缺省 ⇒ 旧 resolveLead 口径不变。
  const resolveTargetFn = typeof d.resolveTarget === 'function' ? d.resolveTarget : undefined
  // 早期版本 R8b（收敛版）：
  // **单一通知漏斗入口**（回溯解析 scope.createdBy/绑定链 owner → 注入 → 审计留痕）。
  // 缺省 ⇒ 走既有 resolveTarget/injectLead 口径（旧测试/未接线环境零行为变化）。
  const notifyLeadFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
  const injectLeadFn = typeof d.injectLead === 'function' ? d.injectLead : undefined
  const countRunningWorkersFn = typeof d.countRunningWorkers === 'function' ? d.countRunningWorkers : () => 0
  const runtimeConfigFn = typeof d.runtimeConfig === 'function' ? d.runtimeConfig : async () => ({ maxConcurrentWorkers: 1 })
  const readSourceFn = typeof d.readSource === 'function' ? d.readSource : readScopeSourceParsed
  const nowFn = typeof d.now === 'function' ? d.now : () => Date.now()
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const intervalMs = Number.isInteger(d.intervalMs) && d.intervalMs > 0 ? d.intervalMs : SCOPE_CLOSURE_DEFAULTS.intervalMs
  const maxWorkspaces = Number.isInteger(d.maxWorkspaces) && d.maxWorkspaces > 0 ? d.maxWorkspaces : SCOPE_CLOSURE_DEFAULTS.maxWorkspaces
  const maxInjectAttempts = Number.isInteger(d.maxInjectAttempts) && d.maxInjectAttempts > 0 ? d.maxInjectAttempts : SCOPE_CLOSURE_DEFAULTS.maxInjectAttempts
  const enabled = d.enabled !== false
  let timer = null
  let running = false
  let lastRunAt = null
  let lastReport = null

  const isoAt = () => isoOf(nowFn())

  /** 源文档事实（fail-soft；仅 sourcePath scope 读取，⛔ 不写源文件）。 */
  async function readSources(workspace, scopesList) {
    const sources = {}
    for (const scope of scopesList) {
      if (textOf(scope.sourcePath) === '') continue
      try {
        sources[scope.id] = await readSourceFn(workspace, scope.sourcePath)
      } catch (error) {
        sources[scope.id] = { ok: false, code: 'scope/source-unreadable', message: error instanceof Error ? error.message : String(error) }
      }
    }
    return sources
  }

  /** 复用既有 lead 解析口径（只用于 checkedBy 标注；取不到 ⇒ plugin 标识，不伪造）。 */
  async function leadSessionOf(workspace, state) {
    try {
      const resolved = await resolveLeadFn(workspace, state)
      if (typeof resolved === 'string') return textOf(resolved)
      if (isObject(resolved)) return textOf(resolved.sessionId)
    } catch { /* fail-soft */ }
    return ''
  }

  /** 单 scope 既有注入路径（目标解析 → 注入 → trace；文本/字段逐字不变，单 scope 不走聚合）。 */
  async function injectSingleScopeOf(workspace, state, row) {
    const { scope, view, itemsLeft, signature, closureReady } = row
    let injected = null
    // 早期版本 R8：**按 scope 归属解析**通知目标——
    // scope.leadSessionId（失效则绑定链 chain.ownerSessionId）→ 无归属回退记录的 state.leadSession/
    // 校验型 lead resolver；⛔ 不再只按 workspace 取「最近接入的 lead」（真机串台事故）。
    let leadSession = ''
    let targetSource = null
    let resolvedVia = null
    let considered = []
    let targetCode = ''
    let tracePath = ''
    let objectRefs = null
    let sourceSessionId = null
    let legacy = false
    const text = buildClosureNotice({ workspace, scope, view, itemsLeft, signature, closureReady })
    if (notifyLeadFn !== undefined) {
      // **单一漏斗**（生产）：回溯解析 scope.leadSessionId（失效 ⇒ 绑定链 owner）→ 注入 → 审计；
      // ⛔ 不取「最近接入 lead」；回溯不到 ⇒ code=notify-target-unresolvable 可见失败（无注入）。
      try {
        const notified = await notifyLeadFn({
          workspace,
          state,
          text,
          key: `SCOPECLOSURE:${scope.id}:${signature}`,
          context: {
            ...(isObject(scope) ? { scopeId: scope.id } : {}),
            ...(isObject(scope) && textOf(scope.leadSessionId) !== '' ? { scopeLeadSessionId: textOf(scope.leadSessionId) } : {}),
          },
          emitEvent: false,
        })
        leadSession = textOf(notified?.targetSessionId)
        targetSource = textOf(notified?.traced?.source) || null
        resolvedVia = textOf(notified?.resolvedVia) || null
        considered = Array.isArray(notified?.traced?.considered)
          ? notified.traced.considered.filter(isObject).slice(-8)
          : []
        tracePath = textOf(notified?.tracePath)
        objectRefs = isObject(notified?.objectRefs) ? notified.objectRefs : null
        sourceSessionId = textOf(notified?.sourceSessionId)
        legacy = notified?.legacy === true
        injected = {
          ok: notified?.ok === true,
          skipped: null,
          code: notified?.ok === true ? null : (textOf(notified?.code) || 'inject-failed'),
          sessionId: leadSession === '' ? null : leadSession,
          mode: textOf(notified?.injected?.mode) || null,
          targetSource,
          resolvedVia,
          considered,
          targetSessionId: leadSession === '' ? null : leadSession,
          sourceSessionId: sourceSessionId === '' ? null : sourceSessionId,
          tracePath,
          ...(objectRefs === null ? {} : { objectRefs }),
          ...(legacy ? { legacy: true } : {}),
        }
      } catch (error) {
        injected = {
          ok: false,
          skipped: null,
          code: 'inject-threw',
          sessionId: null,
          mode: null,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    } else if (resolveTargetFn !== undefined) {
      let target
      try {
        target = await resolveTargetFn(workspace, { state, scope, view })
      } catch {
        target = { ok: false, code: 'target-resolve-failed', resolvedVia: 'none' }
      }
      if (target?.ok === true && textOf(target.sessionId) !== '') {
        leadSession = textOf(target.sessionId)
        targetSource = textOf(target.source) || null
        resolvedVia = textOf(target.resolvedVia) || null
        considered = Array.isArray(target.considered) ? target.considered.filter(isObject).slice(-8) : []
      } else {
        targetCode = textOf(target?.code) || 'lead-session-missing'
        resolvedVia = textOf(target?.resolvedVia) || 'none'
        considered = Array.isArray(target?.considered) ? target.considered.filter(isObject).slice(-8) : []
      }
    } else {
      try {
        const lead = await resolveLeadFn(workspace, state)
        leadSession = typeof lead === 'string' ? textOf(lead) : (isObject(lead) ? textOf(lead.sessionId) : '')
      } catch { leadSession = '' }
    }
    const auditTarget = { targetSource, resolvedVia, considered }
    if (notifyLeadFn === undefined) {
      if (injectLeadFn === undefined) {
        injected = { ok: false, skipped: null, code: 'lead-inject-unavailable', sessionId: leadSession === '' ? null : leadSession, mode: null, ...auditTarget }
      } else if (leadSession === '') {
        injected = { ok: false, skipped: null, code: targetCode || 'lead-session-missing', sessionId: null, mode: null, ...auditTarget }
      } else {
        try {
          const result = await injectLeadFn({ workspace, state, sessionId: leadSession, text })
          injected = {
            ok: result?.ok === true,
            skipped: null,
            code: result?.ok === true ? null : (textOf(result?.code) || 'inject-failed'),
            sessionId: leadSession,
            mode: textOf(result?.mode) || null,
            ...auditTarget,
          }
        } catch (error) {
          injected = { ok: false, skipped: null, code: 'inject-threw', sessionId: leadSession, mode: null, message: error instanceof Error ? error.message : String(error), ...auditTarget }
        }
      }
    }
    traceFn(`scope closure: ${workspace} ${scope.id} 未勾销 ${itemsLeft.length} 项 ⇒ 注入 lead=${leadSession || '-'} via=${resolvedVia ?? '-'} source=${targetSource ?? '-'} ok=${injected.ok} code=${injected.code ?? '-'}${tracePath === '' ? '' : ` trace=${tracePath}`}`)
    return injected
  }

  /**
   * 多 scope 静默收口门：按解析出的通知目标（lead）聚合。
   *
   * 口径（本环）：同一目标会话的 2+ 静默 scope 本轮只注入**一条汇总**
   * （key=`SCOPECLOSURE:batch:<hash>`）；单 scope / 目标解析失败 ⇒ 不聚合，走既有逐 scope 细条（文本逐字不变）。
   * 目标解析只读（不注入/不落账）；各 scope 的 closure 落账与 `scope/closure-check` 事件仍逐 scope 保留。
   */
  async function planClosureBatches(workspace, state, pending) {
    if (notifyLeadFn === undefined || resolveTargetFn === undefined) return
    const candidates = pending.filter((row) => Array.isArray(row.itemsLeft) && row.itemsLeft.length > 0)
    if (candidates.length < 2) return
    const groups = new Map()
    for (const row of candidates) {
      let target
      try {
        target = await resolveTargetFn(workspace, { state, scope: row.scope, view: row.view })
      } catch {
        target = undefined
      }
      row.resolvedTarget = isObject(target) ? target : null
      const sessionId = isObject(target) && target.ok === true ? textOf(target.sessionId) : ''
      if (sessionId === '') continue
      if (!groups.has(sessionId)) groups.set(sessionId, { sessionId, target, rows: [] })
      groups.get(sessionId).rows.push(row)
    }
    for (const group of groups.values()) {
      if (group.rows.length < 2) continue
      const batchSignature = closureBatchSignatureOf(group.rows)
      const key = `SCOPECLOSURE:batch:${batchSignature}`
      const scopeIds = group.rows.map((row) => textOf(row.scope.id))
      const itemsLeftTotal = group.rows.reduce((sum, row) => sum + row.itemsLeft.length, 0)
      const text = buildClosureBatchNotice({ workspace, rows: group.rows, batchSignature })
      let notified
      try {
        notified = await notifyLeadFn({
          workspace,
          state,
          text,
          key,
          target: group.target,
          context: { scopeIds: [...scopeIds] },
          emitEvent: false,
        })
      } catch (error) {
        notified = { ok: false, code: 'inject-threw', message: error instanceof Error ? error.message : String(error) }
      }
      const base = {
        ok: notified?.ok === true,
        skipped: null,
        code: notified?.ok === true ? null : (textOf(notified?.code) || 'inject-failed'),
        sessionId: textOf(notified?.targetSessionId) || group.sessionId,
        mode: textOf(notified?.injected?.mode) || null,
        batch: { key, size: group.rows.length, scopeIds: [...scopeIds], itemsLeftTotal },
      }
      for (const row of group.rows) {
        const resolved = isObject(row.resolvedTarget) ? row.resolvedTarget : {}
        // 归属回退标记/来源会话按**本 scope 自己的解析结果**记（同批可能混有归属命中与回退）。
        const rowLegacy = resolved.legacy === true
        row.batch = {
          key,
          size: group.rows.length,
          injected: {
            ...base,
            sourceSessionId: rowLegacy ? null : group.sessionId,
            legacy: rowLegacy,
            targetSource: textOf(resolved.source) || null,
            resolvedVia: textOf(resolved.resolvedVia) || null,
            considered: Array.isArray(resolved.considered) ? resolved.considered.filter(isObject).slice(-8) : [],
            tracePath: textOf(resolved.tracePath),
            objectRefs: isObject(resolved.objectRefs) ? resolved.objectRefs : null,
          },
        }
      }
      traceFn(`scope closure: ${workspace} 批量汇总 ${group.rows.length} 个 scope（${scopeIds.join(',')}）未勾销共 ${itemsLeftTotal} 项 ⇒ 注入 lead=${base.sessionId} ok=${base.ok} code=${base.code ?? '-'} key=${key}`)
    }
  }

  /** 每 workspace 一轮：静默 scope → 未勾销清单 → closure 落账 → 事件 → 一行注入（同签名幂等）。 */
  async function runWorkspace(workspace) {
    const nowMs = nowFn()
    const checkedAt = isoAt()
    const state = await readStateFn(workspace)
    const scopesList = normalizeScopes(state)
    const report = { workspace, checked: [], skipped: [], unchanged: [] }
    if (scopesList.length === 0) return { ...report, skippedTotal: 'no-scopes' }
    const sources = await readSources(workspace, scopesList)
    const pauseReading = (() => { try { return workspacePauseReading(state) } catch { return { paused: false } } })()
    const silentReading = (() => { try { return workspaceSilentReading(state, nowMs) } catch { return { silent: false } } })()
    const runningWorkersRaw = countRunningWorkersFn(workspace, state)
    const runningWorkers = Number.isFinite(runningWorkersRaw) ? runningWorkersRaw : 0
    let runtime = { maxConcurrentWorkers: 1 }
    try { runtime = (await runtimeConfigFn(workspace)) ?? runtime } catch { /* fail-soft */ }
    const ctx = {
      nowMs,
      tickets: isObject(state.tickets) ? state.tickets : {},
      // 早期版本b / 0.6.41 环1 R1：①b 链绑定投影/静默活跃判定需要 state.chains（缺省 {}，旧调用兼容）。
      chains: isObject(state.chains) ? state.chains : {},
      // 早期版本 / F9-B R3：收口门未勾销清单/closureReady 与读路径同口径
      // （早期版本 / v1 兼容退役 R2 起生产恒 v2——读侧 v1 已 fail-closed；旧派生仅供迁移内部）。
      ...(Number.isInteger(state.schemaVersion) ? { schemaVersion: state.schemaVersion } : {}),
      scopes: scopesList,
      sources,
      paused: pauseReading.paused === true,
      silent: silentReading.silent === true,
      runningWorkers,
      maxConcurrentWorkers: Number.isFinite(runtime.maxConcurrentWorkers) ? runtime.maxConcurrentWorkers : 1,
    }
    const readings = { paused: ctx.paused, silent: ctx.silent, runningWorkers, maxConcurrentWorkers: ctx.maxConcurrentWorkers }
    // 第一遍：派生 + 分类（判定与顺序与既有逐项路径一致；只读，不注入/不落账）。
    const pending = []
    for (const scope of scopesList) {
      const view = deriveScopeView(scope, ctx)
      const quiescence = isScopeQuiescent(scope, view, ctx)
      if (quiescence.quiescent !== true) {
        report.skipped.push({ scopeId: scope.id, scopeTitle: scope.title, reason: quiescence.reason, activeTickets: quiescence.activeTickets ?? [], activeChains: quiescence.activeChains ?? [], candidateKey: quiescence.candidateKey ?? null })
        continue
      }
      const itemsLeft = buildClosureItemsLeft(view)
      const signature = closureSignatureOf(scope.id, itemsLeft)
      const previous = isObject(scope.closure) ? normalizeClosureRecord(scope.closure) : null
      const previousSame = previous !== null && previous.signature === signature
      // 早期版本 Chain A · A4/7：
      // 注入门禁 = **静默状态/内容跃迁时发一次**（previous=null 或 signature 变化；itemsLeft>0 时）；
      //  **同签名（含上次注入失败/ok=false/skipped）一律不再注入**，reason='same-signature'（防重复噪音）；
      //  ⛔ **无每日限流**（不引入按日/按天的时间窗口逻辑）：同日多次真实跃迁 ⇒ 每次各 1 条；跨天无跃迁 ⇒ 不注入。
      if (previousSame && previous.notified !== null) {
        report.unchanged.push({ scopeId: scope.id, signature, itemsLeftCount: itemsLeft.length, reason: 'same-signature' })
        continue
      }
      pending.push({
        scope,
        view,
        quiescence,
        itemsLeft,
        signature,
        previous,
        closureReady: view.closureReady === true,
        batch: null,
      })
    }
    // 多 scope 静默 ⇒ 同 lead 聚合一条汇总（单 scope/目标解析失败仍走既有细条，文本逐字不变）。
    await planClosureBatches(workspace, state, pending)
    // 第二遍：按既有顺序逐 scope 落 closure/事件（注入结果可来自汇总或既有单 scope 路径）。
    for (const row of pending) {
      const { scope, view, quiescence, itemsLeft, signature, previous, closureReady } = row
      let injected = null
      if (itemsLeft.length === 0) {
        // itemsLeft=[] ⇒ 记 closure + 「可收口」，**不注入噪音**。
        injected = { ok: true, skipped: 'closeable', code: null, sessionId: null, mode: null }
        const leadSession = await leadSessionOf(workspace, state)
        traceFn(`scope closure: ${workspace} ${scope.id} 可收口（${view.progress?.text ?? ''}）；不注入噪音${leadSession === '' ? '' : ` lead=${leadSession}`}`)
      } else if (isObject(row.batch)) {
        // 汇总注入结果逐 scope 复用（closure/事件仍按 scope 各自落账，⛔ 不合并账本行）。
        injected = row.batch.injected
        const leadSession = textOf(injected?.sessionId)
        traceFn(`scope closure: ${workspace} ${scope.id} 未勾销 ${itemsLeft.length} 项 ⇒ 汇总注入 lead=${leadSession || '-'} ok=${injected?.ok === true} code=${injected?.code ?? '-'} key=${row.batch.key} size=${row.batch.size}`)
      } else {
        injected = await injectSingleScopeOf(workspace, state, row)
      }
      const checkedBy = textOf(injected?.sessionId) !== ''
        ? textOf(injected.sessionId)
        : (await leadSessionOf(workspace, state)) || 'plugin:scope-closure-driver'
      const record = buildClosureRecord({
        scope,
        view,
        itemsLeft,
        signature,
        checkedBy,
        checkedAt,
        quiescence: { ...quiescence, ...readings },
        injected,
        previous,
        closureReady,
      })
      // 落账（withState 事务；scope 已被别的写入删除 ⇒ fail-soft 报告）
      let saved = false
      try {
        const written = await withStateFn(workspace, (raw) => {
          const liveScopes = Array.isArray(raw?.scopes) ? raw.scopes : []
          const live = liveScopes.find((entry) => isObject(entry) && textOf(entry.id) === scope.id)
          if (live === undefined) return { ok: false, code: 'scope-missing' }
          live.closure = JSON.parse(JSON.stringify(record))
          return { ok: true }
        })
        saved = written?.ok === true
      } catch (error) {
        traceFn(`scope closure: ${workspace} ${scope.id} closure 落账失败 ${error instanceof Error ? error.message : String(error)}`)
      }
      const event = {
        kind: SCOPE_CLOSURE_EVENT,
        at: checkedAt,
        scopeId: scope.id,
        scopeTitle: scope.title,
        sourcePath: textOf(scope.sourcePath) || null,
        checkedBy,
        signature,
        itemsLeftCount: itemsLeft.length,
        // 早期版本 A4/7 [D13]：closureReady 取派生「阻断项=0」口径；同时落未勾销总数/阻断数/deferred(no-slot) 数。
        closureReady,
        blockingItemsLeftCount: record.blockingItemsLeftCount,
        deferredNoSlotCount: record.deferredNoSlotCount,
        itemsLeft: itemsLeft.slice(0, SCOPE_CLOSURE_DEFAULTS.itemsLeftEventCap),
        injected: {
          ok: injected?.ok === true,
          skipped: textOf(injected?.skipped) || null,
          code: textOf(injected?.code) || null,
          sessionId: textOf(injected?.sessionId) || null,
          mode: textOf(injected?.mode) || null,
          // 早期版本 R8：事件记录**实际投递目标**对应的解析来源/回退留痕（字段新增，⛔ 不新增 kind）。
          targetSource: textOf(injected?.targetSource) || null,
          resolvedVia: textOf(injected?.resolvedVia) || null,
          // 早期版本 R8b（收敛版）：可追踪字段（targetSessionId+tracePath+objectRefs；复用既有事件 kind，字段可选追加）。
          ...(textOf(injected?.targetSessionId) === '' ? {} : { targetSessionId: textOf(injected.targetSessionId) }),
          ...(textOf(injected?.sourceSessionId) === '' ? {} : { sourceSessionId: textOf(injected.sourceSessionId) }),
          ...(textOf(injected?.tracePath) === '' ? {} : { tracePath: textOf(injected.tracePath) }),
          ...(isObject(injected?.objectRefs) ? { objectRefs: injected.objectRefs } : {}),
          ...(injected?.legacy === true ? { legacy: true } : {}),
          ...(Array.isArray(injected?.considered) && injected.considered.length > 0 ? { considered: injected.considered } : {}),
          // 多 scope 汇总注入的批键/批大小/成员（字段可选追加；事件 kind 不变）。
          ...(isObject(injected?.batch) ? { batch: { ...injected.batch, scopeIds: [...injected.batch.scopeIds] } } : {}),
        },
        quiescence: { ...quiescence, ...readings },
        infoOnly: true,
        ...(saved ? {} : { persisted: false }),
      }
      try { await appendEventFn(workspace, event) } catch (error) { traceFn(`scope closure: event append failed ${error instanceof Error ? error.message : String(error)}`) }
      report.checked.push({
        scopeId: scope.id,
        scopeTitle: scope.title,
        signature,
        itemsLeftCount: itemsLeft.length,
        closureReady,
        blockingItemsLeftCount: record.blockingItemsLeftCount,
        deferredNoSlotCount: record.deferredNoSlotCount,
        persisted: saved,
        injected: event.injected,
      })
      if (textOf(injected?.skipped) === 'closeable') traceFn(`scope closure: ${workspace} ${scope.id} 可收口 closure 已记（${itemsLeft.length === 0 ? '0' : itemsLeft.length} 项未勾销）`)
    }
    return report
  }

  /** 一轮扫描（全部已知 workspace；每 workspace 各自独立静默判定）。 */
  async function runOnce(options = {}) {
    if (!enabled) return { ok: true, skipped: 'disabled', checked: [], workspaces: [] }
    if (running) return { ok: true, skipped: 'running', checked: [], workspaces: [] }
    running = true
    const startedAt = nowFn()
    const report = { ok: true, at: isoOf(startedAt), checked: [], workspaces: [], errors: [] }
    try {
      let listed
      try {
        listed = await listWorkspacesFn()
      } catch (error) {
        listed = []
        report.errors.push({ workspace: null, error: error instanceof Error ? error.message : String(error) })
      }
      const workspaces = (Array.isArray(listed) ? listed : Array.isArray(listed?.workspaces) ? listed.workspaces : [])
        .map((workspace) => textOf(workspace))
        .filter((workspace) => workspace !== '')
        .filter((workspace, index, all) => all.indexOf(workspace) === index)
        .slice(0, options.maxWorkspaces ?? maxWorkspaces)
      for (const workspace of workspaces) {
        try {
          const result = await runWorkspace(workspace)
          report.workspaces.push({
            workspace,
            checked: result.checked.map((row) => ({ scopeId: row.scopeId, signature: row.signature, itemsLeftCount: row.itemsLeftCount, closureReady: row.closureReady, persisted: row.persisted, injected: { ok: row.injected?.ok === true, skipped: row.injected?.skipped ?? null, code: row.injected?.code ?? null } })),
            skipped: result.skipped,
            unchanged: result.unchanged,
            skippedTotal: result.skippedTotal ?? null,
          })
          report.checked.push(...result.checked.map((row) => ({ workspace, ...row })))
        } catch (error) {
          // 早期版本 / v1 兼容退役 R2：schema 闸错误保留 code + 迁移指北（⛔ 仅 message 丢 code/静默跳过）。
          const schemaCode = error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-') ? error.code : null
          report.errors.push({
            workspace,
            error: error instanceof Error ? error.message : String(error),
            ...(schemaCode === null ? {} : {
              code: schemaCode,
              ...(typeof error.statePath === 'string' ? { statePath: error.statePath } : {}),
              ...(typeof error.migrationCommand === 'string' ? { migrationCommand: error.migrationCommand } : {}),
              schemaVersion: error.schemaVersion ?? null,
              reason: error.reason ?? null,
            }),
          })
          traceFn(`scope closure: workspace ${workspace} 检查失败 ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } finally {
      running = false
      lastRunAt = startedAt
      lastReport = report
    }
    return report
  }

  /** 启动周期驱动（`setInterval(...).unref()`；由 index.js 的 ctx.effect 释放）。 */
  function start() {
    if (timer !== null || !enabled) return { ok: timer !== null, intervalMs }
    timer = setInterval(() => {
      void runOnce().catch((error) => traceFn(`scope closure: run failed ${error instanceof Error ? error.message : String(error)}`))
    }, intervalMs)
    if (typeof timer?.unref === 'function') timer.unref()
    traceFn(`scope closure driver started: interval=${intervalMs}ms maxWorkspaces=${maxWorkspaces}`)
    return { ok: true, intervalMs }
  }

  /** 停止周期驱动（ctx.effect 释放；幂等）。 */
  function stop() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
      traceFn('scope closure driver stopped')
    }
  }

  function status() {
    return {
      enabled,
      intervalMs,
      maxWorkspaces,
      maxInjectAttempts,
      timerActive: timer !== null,
      running,
      lastRunAt: lastRunAt === null ? null : isoOf(lastRunAt),
      lastReport,
    }
  }

  return { runOnce, start, stop, status }
}
