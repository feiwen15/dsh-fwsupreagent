/**
 * milestone-compression.js — 早期版本 M 环：**唯一压缩触发点 = 里程碑**。
 *
 * 用户口径（早期，见 `早期证据目录` §M 环）：
 *  - 只有里程碑（链终态）触发压缩，压 lead(root) 根会话；链边界（chain-boundary）、总管记忆
 *    （manager-memory）、清理/每票边界等旧「四触发点强制压缩」接线**全部拆除**；其它情况交给
 *    DSH 自带自动压缩（≈80% 水位；阈值行为不可观测，【推断】）。
 *  - 占比门槛**已删除**（早期版本 U 环）：
 *    **链终态里程碑默认执行**按链 provenance 全切，不再读旧占比门槛设置键、不再有
 *    「≤35% 静默跳过 / 占比不可读跳过」。ratio 仅作事实/审计展示（可读则记，不可读记 null，不阻断）。
 *  - 非空闲 ⇒ **当场返回 busy**，不排队/不延迟/不静默（旧 deferred-active-tickets/force 队列入队全部停用）。
 *     busy 判据 = **目标 lead(root) 根会话的宿主 agent 是否空闲**
 *    （`deps.idleOf(sessionId)`；agent.status 空闲性/宿主 compaction 对空闲的真实要求）；workspace
 *    running+queued **只用于审计展示**（事件 `activeTickets`），**不得**作为 busy 判据。
 *  - 顶层执行单元（无链）终态**不触发**：唯一触发点是链终态（chain-terminal）；无链里程碑零触发、不报错。
 *  - 裁剪＝按链标记全切（见 `compress-engine.js` milestoneCut 模式；行为层 `m5-compaction-behavior.js`
 *    `milestoneChainCut`）。
 *  - 审计：实际压缩成功/失败写 `compression/performed`（ok/trigger/compactionId/shadowedTokenCount/
 *    mode/sessionId/code/durationMs/at；trigger=manual|milestone）。
 *
 * 本模块只做「触发判定 + lead 目标解析 + 一行指令注入 + 幂等账本 + 审计事件」——
 * ⛔ 不调宿主压缩引擎（host 平面拿不到 preset realm 的 ctx.compaction，架构事实见
 * `内部文档`）；真正执行在 lead 调 `superagent_compress` 时经
 * M5 薄壳 `forceLocalCut` 立即完成。
 *
 * 零 `@deepseek-ai/*` import；纯逻辑 + 注入式 IO（测试可全注入）。
 */

/** 唯一里程碑 cause（其余 cause 一律视为旧触发点，拒绝）。 */
export const MILESTONE_COMPRESSION_CAUSE = 'milestone'
/** 已拆除的旧触发 cause（防御性拒收；生产 0 调用点）。 */
export const REMOVED_COMPRESSION_CAUSES = Object.freeze(['chain-boundary', 'manager-memory', 'chain-cleanup', 'per-ticket', 'ticket-boundary'])
/** 里程碑触发幂等账本 state 键（新增顶层键 `compressionMilestones`）。 */
export const MILESTONE_LEDGER_STATE_KEY = 'compressionMilestones'
/** 账本容量上限（只承载里程碑触发事实；超出淘汰最旧）。 */
export const MILESTONE_LEDGER_MAX = 200
/** `compression/performed` 事件 kind（成功/失败都写；events.jsonl 可查）。 */
export const COMPRESSION_PERFORMED_KIND = 'compression/performed'
/** 里程碑触发指令注入来源 kind（`[代码自动注入]` 标记由注入层统一补）。 */
export const MILESTONE_INJECTION_SOURCE = 'plugin:superagent-milestone-compression'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''

/** 有限数或 null（事件/账本只写事实，不写 NaN）。 */
function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** 链号归一（只接受 `C-YYYYMMDD-N`；否则 ''）。 */
export function normalizeMilestoneChainId(value) {
  const text = textOf(value).trim()
  return /^C-\d{8}-\d{1,4}$/u.test(text) ? text : ''
}

/**
 * 里程碑触发判定（纯函数，fail-closed；⛔ 不写事件）。
 *
 * 顺序：① cause 必须= milestone（否则 trigger-removed）；② 提交忙（busy>0，仅审计展示用计数）⇒ 当场 busy；
 * ③ 否则**默认执行**（早期版本 U 环：无占比门槛——链终态即切，按用户要求）。
 * @param {{cause?:string, busy?:number}} [input]
 * @returns {{action:'compress'|'skip'|'busy', reason:string, code?:string}}
 */
export function decideMilestoneTrigger(input = {}) {
  const i = isObject(input) ? input : {}
  const cause = textOf(i.cause)
  if (cause !== MILESTONE_COMPRESSION_CAUSE) {
    return { action: 'skip', reason: 'trigger-removed', code: 'trigger-removed' }
  }
  // 说明：input 里其余字段（ratio/windowReadable/minRatio 等）不再参与判定；即使传入也忽略（保持调用兼容）。
  const busy = Number.isFinite(i.busy) ? Math.max(0, Math.trunc(i.busy)) : 0
  if (busy > 0) {
    return { action: 'busy', reason: 'compaction-busy', code: 'compaction-busy' }
  }
  return { action: 'compress', reason: 'milestone-terminal-default-cut' }
}

/**
 * 里程碑压缩指令（一行注入 lead；策略 ④「里程碑目标=lead 根会话」）。
 * 含 ack 前置确认（轮次归属必须先 ack）+ 链号/报告指针/占比事实（仅信息，不作门槛）；不贴正文（禁递归）。
 * @param {{chainId:string, ratio?:number|null, reportPath?:string}} input
 * @returns {string}
 */
export function buildCompressionInstruction(input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = normalizeMilestoneChainId(i.chainId)
  const reportPath = textOf(i.reportPath).trim()
  const ratio = finiteOrNull(i.ratio)
  const ratioText = ratio === null ? '占比不可读（不影响默认 cut）' : `当前占比 ${(ratio * 100).toFixed(1)}%（仅信息）`
  const report = reportPath === '' ? '' : `｜报告→${reportPath}`
  return `【压缩前置·必做】压缩前先确认轮次归属已 ack：调用 superagent_context_attribution({action:"check"}) 读 pendingCount，必须为 0；pendingCount>0 ⇒ 先逐轮 ack（superagent_context_attribution({action:"ack",rounds:[…],targets:[…]})，判不了归属就 noOwner:true）再压缩——未 ack 轮次被切后「轮号→target」归属永久丢失（原文可 decompress 回捞、归属补不回）。【压缩】里程碑${chainId === '' ? '' : ` ${chainId}`} 已达终态（${ratioText}）：请立即调用 superagent_compress({trigger:"milestone",chainId:"${chainId}"})——链终态**默认执行**按链标记把该链旧内容切成锚点卡（不再有占比门槛；其它链做trim：工具调用/工具结果可裁、对话与正文保留，但最近3轮/每族最新注入窗口内的块不动——**已知限制**：单轮短会话或其它链工具落在最近轮窗口内时该部分不裁；锚点卡按既有 mergeCards 语义可能并入相邻旧卡，不保证逐张保留）；本请求不排队，遇忙立即返回 busy。${report}`
}

/**
 * `compression/performed` 审计事件（成功/失败统一出口；字段白名单 + 事实化，⛔ 不伪造）。
 * @param {{ok:boolean, trigger?:string, chainId?:string, ticketId?:string, compactionId?:string,
 *   shadowedTokenCount?:number, mode?:string, sessionId?:string, code?:string, durationMs?:number,
 *   at?:string, blocksCut?:number, bytesCut?:number, ratio?:number,
 *   cutTypes?:object, unattributedBlocksCut?:number, userMessagesCut?:number, anchorLines?:number,
 *   keptRecentRounds?:number, duplicateInjectionsCut?:number, reason?:string,
 *   annotationAttribution?:object}} [input]
 * @returns {object}
 */
export function compressionPerformedEventOf(input = {}) {
  const i = isObject(input) ? input : {}
  const at = isNonEmptyString(i.at) ? i.at : new Date().toISOString()
  const trigger = i.trigger === 'manual' ? 'manual' : 'milestone'
  const ok = i.ok === true
  const out = {
    kind: COMPRESSION_PERFORMED_KIND,
    ok,
    trigger,
    at,
    mode: isNonEmptyString(i.mode) ? textOf(i.mode) : 'chain-cut',
    sessionId: isNonEmptyString(i.sessionId) ? textOf(i.sessionId) : null,
  }
  if (isNonEmptyString(i.chainId)) out.chainId = textOf(i.chainId)
  if (isNonEmptyString(i.ticketId)) out.ticketId = textOf(i.ticketId)
  // N-4 R3-4：目标=链所属 scope 负责会话时，事件带 `scopeId`（只增可选字段；旧调用不传 ⇒ 事件逐字不变）。
  if (isNonEmptyString(i.scopeId)) out.scopeId = textOf(i.scopeId)
  if (isNonEmptyString(i.compactionId)) out.compactionId = textOf(i.compactionId)
  const shadowed = finiteOrNull(i.shadowedTokenCount)
  if (shadowed !== null) out.shadowedTokenCount = Math.max(0, Math.round(shadowed))
  const duration = finiteOrNull(i.durationMs)
  if (duration !== null) out.durationMs = Math.max(0, Math.round(duration))
  if (ok !== true) out.code = isNonEmptyString(i.code) ? textOf(i.code) : 'compression-failed'
  if (isNonEmptyString(i.reason)) out.reason = textOf(i.reason).slice(0, 240)
  for (const [key, value] of [
    ['blocksCut', i.blocksCut], ['bytesCut', i.bytesCut], ['unattributedBlocksCut', i.unattributedBlocksCut],
    ['userMessagesCut', i.userMessagesCut], ['anchorLines', i.anchorLines],
    ['keptRecentRounds', i.keptRecentRounds], ['duplicateInjectionsCut', i.duplicateInjectionsCut],
  ]) {
    const n = finiteOrNull(value)
    if (n !== null) out[key] = Math.max(0, Math.round(n))
  }
  const ratio = finiteOrNull(i.ratio)
  if (ratio !== null) out.ratio = Number(ratio.toFixed(4))
  // [attempt2 追加口径] workspace 任务数仅审计展示（⛔ 非 busy 判据）：{running,queued} 有限非负才写。
  if (isObject(i.activeTickets)) {
    const running = finiteOrNull(i.activeTickets.running)
    const queued = finiteOrNull(i.activeTickets.queued)
    if (running !== null || queued !== null) {
      out.activeTickets = {
        running: running === null ? 0 : Math.max(0, Math.round(running)),
        queued: queued === null ? 0 : Math.max(0, Math.round(queued)),
      }
    }
  }
  if (isObject(i.cutTypes)) {
    const cleaned = {}
    for (const [key, value] of Object.entries(i.cutTypes)) {
      const n = finiteOrNull(value)
      if (n !== null && n > 0 && /^[a-z0-9_-]{1,32}$/iu.test(key)) cleaned[key] = Math.round(n)
    }
    if (Object.keys(cleaned).length > 0) out.cutTypes = cleaned
  }
  // 早期版本-F4-2：每轮标注消费证据（只读计数；字段白名单内扩展，⛔ 不新增 kind）。
  if (isObject(i.annotationAttribution)) {
    const cleaned = {}
    for (const key of ['rounds', 'blocks', 'target', 'other', 'noOwner', 'unresolved', 'fallback', 'sharedPending', 'protected']) {
      const n = finiteOrNull(i.annotationAttribution[key])
      if (n !== null) cleaned[key] = Math.max(0, Math.round(n))
    }
    if (Object.keys(cleaned).length > 0) out.annotationAttribution = cleaned
  }
  return out
}

/** 里程碑账本键（幂等：同一链终态只触发一次注入；已切掉的注入不再重注入）。 */
export function milestoneLedgerKeyOf(chainId) {
  const id = normalizeMilestoneChainId(chainId)
  return id === '' ? '' : `milestone:${id}`
}

/**
 * 里程碑账本视图（只读；缺省空对象）。
 * @param {object} state
 * @returns {object}
 */
export function milestoneLedgerOf(state) {
  const raw = isObject(state) && isObject(state[MILESTONE_LEDGER_STATE_KEY]) ? state[MILESTONE_LEDGER_STATE_KEY] : {}
  return raw
}

/**
 * 规划账本写入（纯函数；返回新映射 + changed；cap 淘汰最旧）。
 * @param {object} state
 * @param {{chainId:string, at?:string, patch?:object}} input
 * @returns {{ok:boolean, changed:boolean, key:string, ledger:object, entry:object|null}}
 */
export function planMilestoneLedgerWrite(state, input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = normalizeMilestoneChainId(i.chainId)
  const key = milestoneLedgerKeyOf(chainId)
  if (key === '') return { ok: false, changed: false, key: '', ledger: milestoneLedgerOf(state), entry: null }
  const ledger = { ...milestoneLedgerOf(state) }
  const at = isNonEmptyString(i.at) ? i.at : new Date().toISOString()
  const entry = { ...(isObject(ledger[key]) ? ledger[key] : {}), ...(isObject(i.patch) ? i.patch : {}), chainId, at }
  ledger[key] = entry
  const entries = Object.entries(ledger)
  let capped = ledger
  if (entries.length > MILESTONE_LEDGER_MAX) {
    const keep = entries
      .sort((a, b) => (textOf(a[1]?.at) < textOf(b[1]?.at) ? -1 : 1))
      .slice(entries.length - MILESTONE_LEDGER_MAX)
    capped = Object.fromEntries(keep)
  }
  return { ok: true, changed: true, key, ledger: capped, entry }
}

/**
 * 目标会话解析 + 注入 + 事件 + 账本 → **里程碑触发执行体**（注入式 IO，可全假件单测）。
 *
 * 行为（顺序固定）：
 *  ① cause≠milestone ⇒ `skipped=trigger-removed`（⛔ 零事件/零写入）；
 *  ② 账本已有该链触发记录（已请求/已切）⇒ `deduped:true`（重复注入计数=0；已切掉的注入不再重注入）；
 *  ③ 读 lead(root) 占比（contextUsageOf）**仅作事实/审计展示**（不可读 ⇒ ratio=null，不阻断）；
 * 链终态里程碑**默认执行**（早期版本 U 环删占比门槛：按用户要求）；
 *  ④ 解析 lead 目标（注入寻址单一来源；失败 ⇒ 写 performed ok:false 失败码，不猜目标）；
 *  ⑤ **busy 判据=目标 lead 会话宿主 agent 是否空闲**（`idleOf`，attempt2 lead 追加口径）：
 * 读不到 ⇒ fail-closed（写 ok:false code=idle-unreadable，不注入）；忙 ⇒ 当场 busy
 *     （写 `compression/performed ok:false code=compaction-busy`，不注入、不排队、不延迟；等下一次
 * 链终态里程碑再触发）；workspace running+queued 仅作审计展示（事件 `activeTickets`）；
 *  ⑥ 注入一行指令 + 写 `compression/delegated` 事件（既有 kind；cause=milestone）+ 幂等账本。
 *
 * @param {object} deps 注入依赖
 * @param {Function} deps.readState
 * @param {Function} deps.withState
 * @param {Function} deps.appendEvent
 * @param {Function} [deps.contextUsageOf]  `(workspace, {cause, chainId}) => {ratio,totalTokens,contextWindow}|null`
 *   **仅信息/审计**（不参与门槛判定）
 * @param {Function} [deps.activeCountsOf] `(state) => {running,queued}` **仅审计展示**（⛔ 不作 busy 判据）
 * @param {Function} [deps.idleOf] `(sessionId) => {readable:boolean, idle:boolean, status:string}`
 *   busy 判据：目标 lead 会话宿主 agent 空闲性（读不到 ⇒ fail-closed）
 * @param {Function} deps.resolveTarget    `({workspace,state,cause,chainId}) => {ok:true,sessionId,source,tracePath,...}|null`
 * @param {Function} deps.injectLine       `(sessionId, text) => {ok,mode,code}`
 * @param {Function} [deps.boardAlertOf]   `(workspace, alert) => Promise<object>` 看板告警通道
 *   （生产=`watchdogRunner.pushAlert`）；仅 scope 负责会话目标 cold/不可达时写一行（⛔ resume）。
 * @param {Function} [deps.trace]
 * @param {Function} [deps.now]
 * @returns {(workspace:string, source?:object) => Promise<object>}
 */
export function createMilestoneTrigger(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const trace = typeof d.trace === 'function' ? d.trace : () => undefined
  const nowOf = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const run = async (workspace, source = {}) => {
    const ws = textOf(workspace)
    const src = isObject(source) ? source : {}
    if (ws === '') return { ok: false, code: 'no-workspace', skipped: 'no-workspace' }
    const cause = textOf(src.cause)
    const chainId = normalizeMilestoneChainId(src.chainId)
    if (cause !== MILESTONE_COMPRESSION_CAUSE) {
      trace(`milestone compression ignored: cause=${cause || '-'} (trigger removed; only milestone allowed)`)
      return { ok: true, skipped: 'trigger-removed', cause, injected: null }
    }
    if (chainId === '') return { ok: false, code: 'no-chain', skipped: 'no-chain' }
    const key = milestoneLedgerKeyOf(chainId)
    let state
    try { state = await d.readState(ws) } catch { state = undefined }
    const ledgerEntry = isObject(milestoneLedgerOf(state)[key]) ? milestoneLedgerOf(state)[key] : null
    if (ledgerEntry !== null) {
      trace(`milestone compression ${chainId}: deduped (already recorded status=${ledgerEntry.status ?? '-'})`)
      return { ok: true, deduped: true, chainId, key, ledger: ledgerEntry, injected: null }
    }
    // ratio 读数（目标=lead(root) 根会话；解析与注入寻址同一来源）——**仅信息/审计**，不作门槛。
    let usage = null
    try {
      usage = typeof d.contextUsageOf === 'function'
        ? await d.contextUsageOf(ws, { cause, chainId })
        : null
    } catch (error) {
      trace(`milestone compression ${chainId}: usage read failed: ${String(error).slice(0, 160)}`)
      usage = null
    }
    const ratio = isObject(usage) && Number.isFinite(usage.ratio) ? usage.ratio : null
    //  workspace running+queued **只用于审计展示**
    // （事件字段 activeTickets），⛔ **不得**作为 busy 判据（busy 判据=目标 lead 会话宿主 agent 空闲性）。
    const activeTickets = (() => {
      try {
        const counts = typeof d.activeCountsOf === 'function' ? d.activeCountsOf(state) : null
        const running = isObject(counts) && Number.isFinite(counts.running) ? Math.max(0, Math.trunc(counts.running)) : 0
        const queued = isObject(counts) && Number.isFinite(counts.queued) ? Math.max(0, Math.trunc(counts.queued)) : 0
        return { running, queued }
      } catch { return undefined }
    })()
    const auditTickets = activeTickets === undefined ? {} : { activeTickets }
    const at = nowOf()
    const eventBase = { trigger: 'milestone', chainId, ratio, at }
    const writeEvent = async (payload) => {
      try {
        if (typeof d.appendEvent === 'function') await d.appendEvent(ws, compressionPerformedEventOf(payload))
      } catch { /* 审计 best-effort */ }
    }
    const writeLedger = async (patch) => {
      try {
        await d.withState(ws, (doc) => {
          const plan = planMilestoneLedgerWrite(doc, { chainId, at, patch })
          if (plan.ok !== true) return false
          doc[MILESTONE_LEDGER_STATE_KEY] = plan.ledger
          return true
        })
        return true
      } catch { return false }
    }
    // 目标解析：lead(root) 根会话（注入寻址单一来源；失败不猜、不静默）。
    let target = null
    try {
      target = typeof d.resolveTarget === 'function' ? await d.resolveTarget({ workspace: ws, state, cause, chainId }) : null
    } catch (error) {
      trace(`milestone compression ${chainId}: target resolve failed: ${String(error).slice(0, 160)}`)
      target = null
    }
    const targetSessionId = isObject(target) && isNonEmptyString(target.sessionId) ? textOf(target.sessionId) : ''
    // N-4 R3-4：目标来源=链所属 scope 负责会话时带 `scopeId`（事件/账本只增可选字段）。
    const targetScopeId = isObject(target) && isNonEmptyString(target.scopeId) ? textOf(target.scopeId) : ''
    if (targetScopeId !== '') eventBase.scopeId = targetScopeId
    if (targetSessionId === '') {
      const code = isObject(target) && isNonEmptyString(target.code) ? textOf(target.code) : 'lead-session-missing'
      await writeEvent({ ...eventBase, ok: false, code, reason: '秘书(root) 目标解析失败（不猜目标/不静默）' })
      // R1 裁定 Q8（2026-12-01）：`target-unresolved` **不写** `state.compressionMilestones`
      // （瞬时解析失败可重试；与 `idle-unreadable`/`busy` 现状「不写账」语义一致，⛔ 永久放弃压缩请求）。
      trace(`milestone compression ${chainId}: target unresolved code=${code}（不写账本，可重试）`)
      return { ok: false, code, chainId, ratio, injected: null }
    }
    //  busy 判据 = **目标 lead 会话的宿主 agent 是否空闲**
    // （agent.status 空闲性 / 宿主 compaction 的真实空闲要求）；⛔ 不用 workspace 任务数。读不到 ⇒
    // fail-closed（不猜空闲、不注入），留审计事件；忙 ⇒ 当场 busy（不排队/不延迟/不重试；等下一次
    // 链终态里程碑再触发）。workspace 计数只随事件留痕（activeTickets，审计展示）。
    let idleInfo = null
    try {
      idleInfo = typeof d.idleOf === 'function' ? await d.idleOf(targetSessionId) : null
    } catch (error) {
      trace(`milestone compression ${chainId}: idle read failed: ${String(error).slice(0, 160)}`)
      idleInfo = null
    }
    const idleReadable = isObject(idleInfo) && typeof idleInfo.idle === 'boolean'
    if (idleReadable !== true) {
      const statusText = isObject(idleInfo) && isNonEmptyString(idleInfo.status) ? textOf(idleInfo.status) : 'unreadable'
      await writeEvent({
        ...eventBase, ...auditTickets, ok: false, code: 'idle-unreadable',
        reason: `目标秘书会话空闲状态不可读（status=${statusText}）⇒ fail-closed 不压缩`,
      })
      // N-4 R3-4（授权 §三 R3-4）**cold/不可达只落看板（⛔ resume）**：仅当目标是链所属 scope 负责会话时
      // 追加一条看板告警（复用既有 watchdog 告警账本/通道；⛔ 不调 coldNotice/teams.sendToColdMember/不唤醒）。
      if (targetScopeId !== '') {
        try {
          if (typeof d.boardAlertOf === 'function') {
            await d.boardAlertOf(ws, {
              key: `scope-lead-cold:${chainId}`,
              kind: 'scope-lead-cold',
              severity: 'warning',
              chainId,
              scopeId: targetScopeId,
              sessionId: targetSessionId,
              title: 'scope 负责会话不可达（里程碑压缩）',
              message: `链 ${chainId} 终态里程碑压缩目标=scope ${targetScopeId} 的负责会话，但会话不可达/非 live（status=${statusText}）⇒ 未注入（⛔ cold resume）。请重开/激活该负责会话后重试。`,
              suggestAction: '重开/激活 scope 负责会话后由 lead 重试；⛔ 不自动 cold resume',
              at,
            })
          }
        } catch (error) {
          trace(`milestone compression ${chainId}: scope-lead cold board alert failed: ${String(error).slice(0, 160)}`)
        }
      }
      trace(`milestone compression ${chainId}: idle-unreadable (status=${statusText}) ⇒ fail-closed (no inject)`)
      return { ok: false, code: 'idle-unreadable', skipped: 'idle-unreadable', chainId, ratio, targetSessionId, ...(targetScopeId === '' ? {} : { scopeId: targetScopeId }), injected: null }
    }
    if (idleInfo.idle !== true) {
      const statusText = isNonEmptyString(idleInfo.status) ? textOf(idleInfo.status) : 'busy'
      await writeEvent({
        ...eventBase, ...auditTickets, ok: false, code: 'compaction-busy',
        reason: `目标秘书会话忙（status=${statusText}）⇒ 当场 busy，不排队、不延迟；等下一次链终态里程碑再触发`,
      })
      trace(`milestone compression ${chainId}: lead busy (status=${statusText}) ⇒ immediate busy (no queue/defer/retry)`)
      return { ok: true, busy: true, chainId, ratio, code: 'compaction-busy', targetSessionId, injected: null }
    }
    const instruction = buildCompressionInstruction({
      chainId,
      ratio,
      reportPath: isObject(target) && isNonEmptyString(target.reportPath) ? textOf(target.reportPath) : '',
    })
    let injected = { ok: false, code: 'not-attempted', sessionId: targetSessionId, mode: null }
    try {
      injected = typeof d.injectLine === 'function'
        ? await d.injectLine(targetSessionId, instruction)
        : { ok: false, code: 'no-injector', sessionId: targetSessionId, mode: null }
    } catch (error) {
      injected = { ok: false, code: `inject-threw:${String(error).slice(0, 120)}`, sessionId: targetSessionId, mode: null }
    }
    const injectedAt = nowOf()
    // 既有审计 kind（`compression/delegated`）：请求注入事实（真正执行结果由 compression/performed 另记）。
    try {
      if (typeof d.appendEvent === 'function') {
        await d.appendEvent(ws, {
          kind: 'compression/delegated',
          cause,
          chainId,
          milestone: true,
          delegatedTo: 'lead',
          key,
          mode: 'm5-force',
          injectionMode: 'm5-force',
          ok: injected.ok === true,
          sessionId: isNonEmptyString(injected.sessionId) ? injected.sessionId : null,
          targetSessionId,
          code: isNonEmptyString(injected.code) ? injected.code : null,
          ratio: ratio === null ? null : Number(ratio.toFixed(4)),
          ...(targetScopeId === '' ? {} : { scopeId: targetScopeId }),
          at: injectedAt,
        })
      }
    } catch { /* 审计 best-effort */ }
    await writeLedger({
      status: injected.ok === true ? 'requested' : 'request-failed',
      ratio,
      targetSessionId,
      ...(targetScopeId === '' ? {} : { scopeId: targetScopeId }),
      injectedAt,
      injectedOk: injected.ok === true,
      injectedMode: isNonEmptyString(injected.mode) ? injected.mode : null,
      code: injected.ok === true ? null : (isNonEmptyString(injected.code) ? injected.code : 'inject-failed'),
    })
    trace(`milestone compression ${chainId}: ${injected.ok === true ? 'injected' : 'inject-failed'} target=${targetSessionId} ratio=${ratio === null ? '-' : ratio.toFixed(3)}${injected.code ? ` code=${injected.code}` : ''}`)
    return {
      ok: true,
      changed: injected.ok === true,
      chainId,
      key,
      ratio,
      injected,
      targetSessionId,
      ...(targetScopeId === '' ? {} : { scopeId: targetScopeId }),
      instruction,
    }
  }
  return run
}

/**
 * 里程碑压缩结果写回账本（lead 调 `superagent_compress` 执行完成后由 compress-tool 调用；
 * 供「已切掉的注入不再重注入」判据与审计查询）。
 * @param {Function} withState
 * @param {string} workspace
 * @param {{chainId?:string, ok?:boolean, compactionId?:string, shadowedTokenCount?:number,
 *   code?:string, mode?:string, at?:string}} [result]
 * @returns {Promise<{ok:boolean, code?:string}>}
 */
export async function markMilestoneResult(withState, workspace, result = {}) {
  const ws = textOf(workspace)
  // attempt2 [审阅 B4 修复]：参数名是 `result`，函数体旧实现误用未定义标识符 `r` ⇒ 必抛 ReferenceError
  // 且被 compress-tool 的 catch 吞掉（里程碑账本永不写 performed/failed）。此处归一为 `r` 局部对象。
  const r = isObject(result) ? result : {}
  const chainId = normalizeMilestoneChainId(r.chainId)
  if (ws === '' || chainId === '' || typeof withState !== 'function') return { ok: false, code: 'bad-input' }
  const at = isNonEmptyString(r.at) ? r.at : new Date().toISOString()
  try {
    await withState(ws, (doc) => {
      const plan = planMilestoneLedgerWrite(doc, {
        chainId,
        at,
        patch: {
          status: r.ok === true ? 'performed' : 'failed',
          compactionId: isNonEmptyString(r.compactionId) ? textOf(r.compactionId) : null,
          shadowedTokenCount: finiteOrNull(r.shadowedTokenCount),
          mode: isNonEmptyString(r.mode) ? textOf(r.mode) : null,
          code: r.ok === true ? null : (isNonEmptyString(r.code) ? textOf(r.code) : 'compression-failed'),
          performedAt: at,
        },
      })
      if (plan.ok !== true) return false
      doc[MILESTONE_LEDGER_STATE_KEY] = plan.ledger
      return true
    })
    return { ok: true }
  } catch (error) {
    return { ok: false, code: `ledger-write-failed:${String(error).slice(0, 120)}` }
  }
}

export default {
  MILESTONE_COMPRESSION_CAUSE,
  REMOVED_COMPRESSION_CAUSES,
  MILESTONE_LEDGER_STATE_KEY,
  MILESTONE_LEDGER_MAX,
  COMPRESSION_PERFORMED_KIND,
  MILESTONE_INJECTION_SOURCE,
  normalizeMilestoneChainId,
  decideMilestoneTrigger,
  compressionPerformedEventOf,
  milestoneLedgerKeyOf,
  milestoneLedgerOf,
  planMilestoneLedgerWrite,
}