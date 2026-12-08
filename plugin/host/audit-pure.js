// O2-R2 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 6473–7329，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { loadSettings as loadWorkspaceSettings } from './board.js'
import * as contextExportModule from './context-export.js'
import * as contextRefsModule from './context-refs.js'
import { settledTextOf } from './dispatch-defer.js'
import { evaluateWorkBaseline, WORK_BASELINE_CODE, WRITE_LOCK_CODE } from './gates.js'
import { scopeActivityOf } from './idle-activation.js'
import { isNonEmptyString, isObject } from './index-helpers.js'
import * as pauseAudit from './pause-audit.js'
import * as scopeAudit from './scope-audit.js'
import * as statusNorm from './status-normalize.js'
import { appendEvent, isSchemaVersionGateError, readState, withState } from './storage.js'
import { trace } from './trace.js'
import { SUPERAGENT_DIR } from './workspace-root.js'
import { isFresh, isLockTarget, pruneExpired, readLockDoc } from './write-lock.js'

/** 审核 raw 落账上限（与 pause-audit.js#resolvePauseAudit 的 raw ≤8000 截断同值；单一常量）。 */
export const PAUSE_AUDIT_RAW_LIMIT = 8000

/** 内容块 → 文本（仅字符串或 `type` 缺省/`text` 的 `{text}`；reasoning 等按宿主 parent-notification 口径排除）。 */
function auditTextBlockOf(block) {
  if (typeof block === 'string') return block
  if (!isObject(block) || typeof block.text !== 'string') return ''
  const type = typeof block.type === 'string' ? block.type.trim().toLowerCase() : ''
  if (type !== '' && type !== 'text') return ''
  return block.text
}

/** 模块级文本归一（与 hooks 内 `textOf` 同源 `statusNorm.textOf`；E4 纯函数不在 hooks 作用域内）。 */
const auditTextOf = (value) => statusNorm.textOf(value)

/**
 * 审核会话结算输出归一：宿主真实形状（内容块数组）→ 单一文本；永不抛。
 * 支持（优先级从高到低）：`settled.output` 内容块数组 / `output.content` 数组 / `output` 字符串
 * （复用 `settledTextOf`，与 worker settle 同一实现）→ 顶层 `text`/`message`/`content` 字符串或块数组
 * → 单块 `{text}` 容器 → `settled` 本身为字符串。
 * @param {any} settled 宿主 activation result（`{output, stopReason, structured?}` 或测试 fake）
 * @returns {string} 归一文本（空输出 ⇒ ''）
 */
export function normalizePauseAuditOutput(settled) {
  try {
    const direct = settledTextOf(settled)
    if (direct !== '') return direct
    if (typeof settled === 'string') return settled.trim()
    const containers = [settled, settled?.text, settled?.message, settled?.content, settled?.output]
    for (const value of containers) {
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
      if (Array.isArray(value)) {
        const text = value.map(auditTextBlockOf).filter((row) => row.trim() !== '').join('\n').trim()
        if (text !== '') return text
      }
      if (isObject(value)) {
        const text = auditTextBlockOf(value)
        if (text.trim() !== '') return text.trim()
      }
    }
    return ''
  } catch {
    return ''
  }
}

/** decision/verdict/result 值 → `approve`|`reject`|''（同义词与 pause-audit.js#parsePauseAuditVerdict 同表）。 */
function normalizePauseAuditDecision(value) {
  const v = auditTextOf(value).toLowerCase()
  if (['approve', 'approved', '通过', '同意', '批准'].includes(v)) return 'approve'
  if (['reject', 'rejected', '驳回', '拒绝', '不同意'].includes(v)) return 'reject'
  return ''
}

/**
 * 从文本提取平衡花括号 JSON 对象候选（**末尾优先**：start 位置倒序）。
 * 正确处理字符串内 `{`/`}`/转义；有界（原文 >200k 只扫末尾 200k，最多处理最后 400 个 `{`）。
 */
function pauseAuditJsonCandidates(rawText) {
  const text = typeof rawText === 'string' ? rawText : ''
  const tail = text.length > 200000 ? text.slice(-200000) : text
  const starts = []
  for (let i = 0; i < tail.length; i += 1) {
    if (tail[i] === '{') starts.push(i)
  }
  const candidates = []
  const from = Math.max(0, starts.length - 400)
  for (let k = starts.length - 1; k >= from && candidates.length < 300; k -= 1) {
    const begin = starts[k]
    let depth = 0
    let inString = false
    let escaped = false
    for (let j = begin; j < tail.length; j += 1) {
      const ch = tail[j]
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) {
          candidates.push(tail.slice(begin, j + 1))
          break
        }
      }
    }
  }
  return candidates
}

/**
 * 兼容扫描（仅在既有 parser 返回 null 后调用）：兼容审核 AI 实际输出格式
 * （JSON 前后说明文字 / Markdown 代码块 / JSON 内含嵌套花括号 / 前后缀其它 JSON 片段）。
 * 取**最后一个**可 `JSON.parse` 且含 decision|verdict|result 的对象；归一化与既有 parser 一致
 * （reason 截断 2000 / evidence 字符串化截断 20 / raw=整段原文）。
 * @param {string} rawText
 * @returns {{decision:'approve'|'reject', reason:string, evidence:string[], raw:string} | null}
 */
export function parsePauseAuditVerdictCompat(rawText) {
  const text = typeof rawText === 'string' ? rawText : ''
  if (text.trim() === '') return null
  for (const candidate of pauseAuditJsonCandidates(text)) {
    let parsed
    try { parsed = JSON.parse(candidate) } catch { continue }
    if (!isObject(parsed)) continue
    const decision = normalizePauseAuditDecision(parsed.decision ?? parsed.verdict ?? parsed.result)
    if (decision === '') continue
    const evidenceRaw = Array.isArray(parsed.evidence)
      ? parsed.evidence
      : (auditTextOf(parsed.evidence) === '' ? [] : [parsed.evidence])
    return {
      decision,
      reason: (auditTextOf(parsed.reason ?? parsed.why ?? parsed.message) || (decision === 'approve' ? '审核通过' : '审核驳回')).slice(0, 2000),
      evidence: evidenceRaw.map((row) => (typeof row === 'string' ? row : JSON.stringify(row))).slice(0, 20),
      raw: text,
    }
  }
  return null
}

/** 裁决解析（parser 优先；兼容扫描仅补位）。`via` 供 trace/单测区分来源。 */
export function resolvePauseAuditVerdictOf(rawText) {
  const primary = pauseAudit.parsePauseAuditVerdict(rawText)
  if (primary !== null) return { verdict: primary, via: 'parser' }
  const compat = parsePauseAuditVerdictCompat(rawText)
  if (compat !== null) return { verdict: compat, via: 'compat' }
  return { verdict: null, via: 'none' }
}

/**
 * 审核失败分类（机器码 → 类别/告警标题；⛔ 不改 status 集合、不新增事件 kind）。
 * kind ∈ timeout | verdict-unparsed | collection-empty | <真实 code>。
 */
export function pauseAuditFailureOf(code) {
  const c = auditTextOf(code) || 'unavailable'
  if (c === 'timeout') return { code: c, kind: 'timeout', title: '暂停审核超时' }
  if (c === 'verdict-unparsed') return { code: c, kind: 'verdict-unparsed', title: '暂停审核回执无法解析' }
  if (c === 'collection-empty' || c === 'audit-session-no-result') {
    return { code: c, kind: 'collection-empty', title: '暂停审核回执为空' }
  }
  return { code: c, kind: c, title: '暂停审核不可用' }
}

/**
 * 早期版本 R4 E4A-4：**审核会话统计探测上界**（毫秒）。
 * 结算路径 best-effort 探测，不阻塞主流程（超时 ⇒ null+原因，⛔ 不伪造）。
 */
export const PAUSE_AUDIT_STATS_PROBE_TIMEOUT_MS = 1500

/**
 * 早期环 T attempt2 [N1 修复｜审阅 r16-T-review.md §7-N1]：**收口审核结算投影**（纯函数）。
 *
 * host 执行体 `scopeClosureAuditOf` 与单测共用同一实现：审核 runner 结果 → 审计事件（approved /
 * rejected / timeout / unavailable / reasons-missing）+ 看板告警 + 工具返回体。
 * 背景：D1–D3 此前用 fake hook 绕过 host 执行体 ⇒ host 级事件/告警路径无测试；本投影把
 * 「结论 → 事件/告警/返回体」映射收成可独立断言的可测执行体（`pushAlert` 实际调用仍在 host 闭包）。
 *
 * @param {{auditId?:string, scopeId?:string, outcome?:object, timeoutMs?:number, at?:string}} input
 * @returns {{kind:'approve'|'reject'|'needs-user', events:object[], alert:object|null, toolResult:object}}
 */
/**
 * C4 / 2026-12-01（scope 三件套）：结算投影携带的**裁决卡扩展字段**（纯函数）。
 * 仅非空时出现 ⇒ 旧审核路径（无扩展字段）的事件/返回体字节不回归；上限：claims ≤20、清单 ≤10。
 * @param {object} outcome 审核 runner 返回体
 * @returns {{claims?:object[], unimplemented?:string[], deviations?:string[], risks?:string[], leadActions?:string[]}}
 */
function scopeAuditCardFieldsOf(outcome) {
  const o = isObject(outcome) ? outcome : {}
  const out = {}
  if (Array.isArray(o.claims) && o.claims.length > 0) out.claims = o.claims.slice(0, 20)
  for (const key of ['unimplemented', 'deviations', 'risks', 'leadActions']) {
    if (Array.isArray(o[key]) && o[key].length > 0) out[key] = o[key].slice(0, 10)
  }
  return out
}

export function scopeClosureAuditSettlementOf(input = {}) {
  const i = isObject(input) ? input : {}
  const auditId = statusNorm.textOf(i.auditId)
  const scopeId = statusNorm.textOf(i.scopeId)
  const outcome = isObject(i.outcome) ? i.outcome : {}
  // 早期环 V [Q18 ⑬]：drop/add 复用同一结算投影（auditKind 缺省 closure ⇒ 既有字节/文案不变）。
  const auditKind = statusNorm.textOf(i.auditKind) || scopeAudit.SCOPE_AUDIT_KINDS.CLOSURE
  const auditLabel = auditKind === scopeAudit.SCOPE_AUDIT_KINDS.DROP
    ? '消项审核'
    : (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ADD
      ? '加项审核'
      : (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ABANDON ? '废弃审核' : '收口审核'))
  const at = statusNorm.textOf(i.at) || new Date().toISOString()
  const timeoutMs = Number.isFinite(i.timeoutMs) && i.timeoutMs > 0 ? i.timeoutMs : scopeAudit.SCOPE_AUDIT_TIMEOUT_MS
  const decision = scopeAudit.decideScopeAuditOutcome(outcome, { kind: auditKind })
  const inheritance = statusNorm.textOf(outcome.contextInheritance)
  const auditSessionId = statusNorm.textOf(outcome.sessionId) || null
  const baseEvent = { at, auditId, scopeId, kindOfAudit: auditKind, timeoutMs, auditSessionId, ...(inheritance === '' ? {} : { contextInheritance: inheritance }) }
  // C4（scope 三件套）：裁决卡扩展字段随事件/返回体（仅非空时出现 ⇒ 旧路径字节不回归）。
  const cardFields = scopeAuditCardFieldsOf(outcome)
  if (decision.ok === true) {
    return {
      kind: 'approve',
      events: [{
        kind: scopeAudit.SCOPE_AUDIT_EVENTS.APPROVED,
        ...baseEvent,
        decision: 'approve',
        reason: statusNorm.textOf(outcome.reason).slice(0, 1000),
        reasons: Array.isArray(outcome.reasons) ? outcome.reasons.slice(0, 40) : [],
        evidence: Array.isArray(outcome.evidence) ? outcome.evidence.slice(0, 20) : [],
        ...cardFields,
      }],
      alert: null,
      toolResult: {
        ok: true,
        decision: 'approve',
        auditId,
        auditSessionId,
        contextInheritance: inheritance || null,
        reasons: Array.isArray(outcome.reasons) ? outcome.reasons : [],
        reason: statusNorm.textOf(outcome.reason),
        action: decision.action,
        ...cardFields,
        message: auditKind === scopeAudit.SCOPE_AUDIT_KINDS.CLOSURE
          ? '收口审核通过（结论一致）⇒ 放行归档'
          : `${auditLabel}通过（结论一致）⇒ 放行执行`,
      },
    }
  }
  if (decision.decision === 'reject') {
    return {
      kind: 'reject',
      events: [{
        kind: scopeAudit.SCOPE_AUDIT_EVENTS.REJECTED,
        ...baseEvent,
        decision: 'reject',
        reason: statusNorm.textOf(outcome.reason).slice(0, 1000),
        reasons: decision.reasons ?? [],
        reasonsText: decision.reasonsText ?? '',
        needsLead: true,
        ...cardFields,
      }],
      alert: null,
      toolResult: { ok: false, code: decision.code, decision: 'reject', auditId, auditSessionId, contextInheritance: inheritance || null, reasons: decision.reasons ?? [], reasonsText: decision.reasonsText ?? '', needsLead: true, leadNextSteps: decision.leadNextSteps ?? [], ...cardFields, message: decision.message },
    }
  }
  // 超时 / 不可用 / 未给逐条理由 / 不可解析 ⇒ 上报用户（needs-user/看板 attention + 事件）+ 不执行。
  const failureCode = statusNorm.textOf(outcome.code) || 'unavailable'
  const eventKind = /reasons-missing/.test(failureCode)
    ? scopeAudit.SCOPE_AUDIT_EVENTS.REASONS_MISSING
    : (failureCode === 'timeout' ? scopeAudit.SCOPE_AUDIT_EVENTS.TIMEOUT : scopeAudit.SCOPE_AUDIT_EVENTS.UNAVAILABLE)
  return {
    kind: 'needs-user',
    events: [{ kind: eventKind, ...baseEvent, ok: false, code: failureCode, reason: statusNorm.textOf(outcome.reason).slice(0, 1000), needsUser: true, notArchived: true }],
    alert: {
      key: `scope-audit:${auditId}:${failureCode}`,
      kind: failureCode === 'timeout' ? 'scope-audit-timeout' : 'scope-audit-unavailable',
      severity: 'critical',
      title: `${auditLabel}${failureCode === 'timeout' ? '超时' : '不可用'}·未执行`,
      message: `scope=${scopeId}，audit=${auditId}，code=${failureCode}；已按口径**未执行**并上报用户（needs-user）。${statusNorm.textOf(outcome.reason).slice(0, 300)}`,
      suggestAction: auditKind === scopeAudit.SCOPE_AUDIT_KINDS.CLOSURE
        ? '检查审核 AI 可用性后重新调用 superagent_scope_archive（重审）；或由用户裁定；⛔ 审核超时/不可用不会自动归档'
        : `检查审核 AI 可用性后重新调用（重审）；或由用户裁定；⛔ 审核超时/不可用不会自动执行`,
      scopeId,
      ageMs: 0,
    },
    toolResult: { ok: false, code: decision.code, needsUser: true, auditId, auditSessionId, contextInheritance: inheritance || null, reason: statusNorm.textOf(outcome.reason), reasons: [], message: decision.message },
  }
}

/**
 * 早期环 T attempt3 [N6-b 修复｜审阅 r16-T-review.md §A3-N6-b]：**收口审核 reject 的 lead 主动通知**
 * （与暂停审核 reject 复用**同一既有单一通知漏斗** notifyLead；⛔ 不新造第二套通道/事件 kind）。
 *
 * 一致性口径（与 N6-a 对齐）：
 *  - 同步工具返回已含 `reasons/reasonsText/needsLead/leadNextSteps`（「返回 lead」已满足，**不替代**本通知）；
 *  - 本通知**追加**一行到 lead：「【收口审核】未通过｜<理由摘要>｜处置：未归档，按审核意见继续」；
 *  - approve / needs-user 不注入（needs-user 走既有告警 + needs-you；approve 无异议即放行）；
 *  - 注入结果并入既有 `scope/audit-rejected` 事件 `leadNotice` 与工具返回体（可核、失败不静默）。
 *
 * @param {{notifyLead?:Function}} [deps] `notifyLead`=既有漏斗（生产 apply 注入 `leadNotificationFunnel.notifyLead`）
 * @returns {(input:{workspace?:string, auditId?:string, scopeId?:string, originSessionId?:string, scopeLeadSessionId?:string, scopeChainIds?:string[], settlement?:object}) => Promise<object|null>}
 */
export function createScopeAuditLeadNotifier(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const notifyLeadFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
  return async function notifyScopeAuditReject(input = {}) {
    const i = isObject(input) ? input : {}
    const settlement = isObject(i.settlement) ? i.settlement : {}
    if (settlement.kind !== 'reject') return null
    if (notifyLeadFn === undefined) return { ok: false, code: 'notify-unavailable' }
    const toolResult = isObject(settlement.toolResult) ? settlement.toolResult : {}
    // 早期环 V [Q18 ⑬]：drop/add reject 用同一通知漏斗，标题按动作区分（closure 文案保持逐字不变）。
    const auditKind = statusNorm.textOf(i.auditKind) || scopeAudit.SCOPE_AUDIT_KINDS.CLOSURE
    const noticeLabel = auditKind === scopeAudit.SCOPE_AUDIT_KINDS.DROP
      ? '消项审核'
      : (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ADD
        ? '加项审核'
        : (auditKind === scopeAudit.SCOPE_AUDIT_KINDS.ABANDON ? '废弃审核' : '收口审核'))
    const noticeDispose = auditKind === scopeAudit.SCOPE_AUDIT_KINDS.CLOSURE ? '未归档，按审核意见继续' : '未执行，按审核意见处理'
    const reasonsText = statusNorm.textOf(toolResult.reasonsText)
    const reasonsBrief = reasonsText !== ''
      ? reasonsText.slice(0, 300)
      : (statusNorm.textOf(toolResult.message).slice(0, 300) || '审核未通过（未给理由摘要）')
    const workspace = statusNorm.textOf(i.workspace)
    const scopeId = statusNorm.textOf(i.scopeId)
    const chainIds = Array.isArray(i.scopeChainIds)
      ? i.scopeChainIds.filter((row) => typeof row === 'string' && row !== '').slice(0, 20)
      : []
    const context = {
      ...(scopeId === '' ? {} : { scopeId }),
      ...(statusNorm.textOf(i.scopeLeadSessionId) === '' ? {} : { scopeLeadSessionId: statusNorm.textOf(i.scopeLeadSessionId) }),
      ...(chainIds.length === 0 ? {} : { scopeChainIds: chainIds }),
      ...(statusNorm.textOf(i.originSessionId) === '' ? {} : { originSessionId: statusNorm.textOf(i.originSessionId) }),
    }
    try {
      const notified = await notifyLeadFn({
        workspace,
        point: 'SCOPECLOSURE-AUDIT',
        text: `【${noticeLabel}】未通过｜${reasonsBrief}｜处置：${noticeDispose}`,
        context,
        emitEvent: false,
      })
      return {
        ok: notified?.ok === true,
        targetSessionId: isNonEmptyString(notified?.targetSessionId) ? notified.targetSessionId : null,
        resolvedVia: isNonEmptyString(notified?.resolvedVia) ? notified.resolvedVia : null,
        code: isNonEmptyString(notified?.code) ? notified.code : null,
      }
    } catch (error) {
      return { ok: false, code: 'notify-threw', message: String(error).slice(0, 200) }
    }
  }
}

// ---------------------------------------------------------------------------
// 早期环 T
// 审核 AI「继承 lead 上下文」通道。
//
// 实现口径（可核）：
//  - **fork 优先**：`ctx.subagents.startActivation({provider:'fork', parent: leadAgent, ...})` —— DSH fork
// 提供方会在创建时捕获父级**已完成轮次前缀**（宿主 dsh-subagent-fork README：`prepareContinuable()`
//    captures the parent's completed-turn prefix once at creation）⇒ 审核 AI 真正继承 lead 上下文；
//  - **spawn 回退**：fork 不可用/不支持/创建失败 ⇒ 退 `provider:'spawn'` + prompt 内显式附
//    `leadContext` 摘录（由 `readAuditLeadContextDigest` 从账本/事件/公告组装）⇒ 仍按「继承上下文」口径复核，
// 并在审核记录/事件标 `contextInheritance`（fork / spawn+lead-digest），⛔ 不冒充 fork；
//  - **R2 补（早期「审核上下文取最新」｜工单）**：fork 种子只到父级最后一个 `turn/end`
//    （宿主 `dsh-subagent-fork-in-process` README:36）⇒ **触发审核的那一轮（含用户最新撤销/改口）永不进 fork 上下文**；
// 旧摘录又只读账本 verbatim（建链/建票写一次）/审计事件/公告 ⇒ 两路同缺。故两路都补 `leadContext` 头部的
//    「触发时刻最新真实用户原文」段（`readLatestUserTurnsSectionOf` ← 宿主只读 `sessionQuery.readSession`；
// 纯字符串拼接，不改判据/阈值/模型，不新增事件字段与注入点）。
//  - 两种路径都是**独立子会话**（childId 前缀区分，⛔ 不是 lead/总管/执行者会话），审完 dispose+归档。
// ---------------------------------------------------------------------------

/** 审核上下文继承模式（审计事件/报告可核）。 */
export const AUDIT_CONTEXT_INHERITANCE = Object.freeze({
  /** fork provider：继承 lead 已完成轮次前缀（首选）。 */
  FORK: 'fork',
  /** spawn provider + 显式 lead 上下文摘录（fork 不可用时的回退；⛔ 不冒充继承）。 */
  SPAWN_DIGEST: 'spawn+lead-digest',
})

/** fork provider 名（DSH dsh-tool-subagent config: provider: fork）。 */
export const AUDIT_FORK_PROVIDER = 'fork'

/**
 * 审核会话 provider 候选（fork 优先，spawn 回退）。
 * 服务暴露 provider 清单时按清单过滤（避免对未注册 provider 白跑一次失败）；
 * 清单不可得 ⇒ 先 fork 后 spawn 逐个尝试（失败即回退，⛔ 不静默）。
 * @param {object} service ctx.subagents
 * @returns {string[]}
 */
export function auditProviderCandidatesOf(service) {
  const fallback = [AUDIT_FORK_PROVIDER, 'spawn']
  try {
    const providers = service?.providers
    if (providers !== null && providers !== undefined) {
      const has = (name) => (typeof providers.has === 'function' ? providers.has(name) : (typeof providers.get === 'function' ? providers.get(name) !== undefined : (isObject(providers) ? providers[name] !== undefined : false)))
      const candidates = fallback.filter((name) => name === 'spawn' || has(name))
      return candidates.length > 0 ? candidates : ['spawn']
    }
    const names = Array.isArray(service?.providerNames) ? service.providerNames : []
    if (names.length > 0) {
      const candidates = fallback.filter((name) => name === 'spawn' || names.includes(name))
      return candidates.length > 0 ? candidates : ['spawn']
    }
  } catch { /* 清单不可得 ⇒ 逐个尝试 */ }
  return fallback
}

/**
 * 创建审核子会话（fork 优先；失败逐个回退）。返回 `{ok:true, activation, provider, attempts}` /
 * `{ok:false, code:'audit-session-start-failed', reason, attempts}`。
 * @param {object} service ctx.subagents
 * @param {object} spec startActivation 基础 spec（不含 provider）
 */
export async function startAuditActivation(service, spec) {
  const attempts = []
  for (const provider of auditProviderCandidatesOf(service)) {
    try {
      const activation = await service.startActivation({ ...spec, provider })
      return { ok: true, activation, provider, attempts }
    } catch (error) {
      attempts.push(`${provider}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { ok: false, code: 'audit-session-start-failed', reason: `审核会话创建失败（已尝试 ${attempts.join('；')}）`, attempts }
}

/**
 * 组装「lead 上下文摘录」（spawn 回退路径的显式继承兜底；纯只读 + fail-soft）。
 *
 * 来源（lead 可见面）：① **触发时刻最新真实用户原文**（R2 补；会话日志 seq 锚点，置头部、独立预算 ≤3000 字）；
 * ② 链/票原话与任务（verbatim/task，按最近更新取≤6 条，各截断 400 字；⚠️ 建票/建链时写一次 ⇒ 非最新轮）；
 * ③ scope 账本摘要（id/标题/归档/进度/未决项计数）；④ 最近 20 条审计事件（kind + 关键字段，单行≤240 字）；
 * ⑤ 工作区公告（≤2000 字）。⛔ 不改账本、不读其它会话私有内容；读不到 ⇒ 明确注明不可得（⛔ 不编造）。
 * @param {{workspace?:string, limit?:number, originSessionId?:string, sessionQuery?:object}} input
 *   `originSessionId`/`sessionQuery` 仅在给出时尝试读「触发时刻最新用户原文」（缺失 ⇒ 旧输出逐字不变）
 * @returns {Promise<string>}
 */
export async function readAuditLeadContextDigest(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
  if (workspace === '') return ''
  const lines = []
  // R2：
  // **触发时刻最新真实用户原文段**（置摘录头部，避开 14000/12000 截断；独立预算 ≤3000 字）。
  // 根因：fork 种子只到父级最后一个 turn/end（宿主 fork README:36）⇒ 触发审核那一轮（含用户撤销/改口）
  // 永不进上下文；旧摘录只读账本 verbatim/审计事件/公告，同样没有「刚说的话」。
  // 读取：宿主官方只读 `sessionQuery.readSession(originSessionId)`（live 优先，含 in-flight 轮）。
  // fail-soft：不可得/抛错 ⇒ 段内显式注明（⛔ 不放宽判据、⛔ 不伪造、⛔ 不阻断审核）。
  const latestUserTurns = await readLatestUserTurnsSectionOf({ originSessionId: i.originSessionId, sessionQuery: i.sessionQuery })
  let state
  try { state = await readState(workspace) } catch { state = undefined }
  if (isObject(state)) {
    try {
      const chains = Object.values(isObject(state.chains) ? state.chains : {})
        .filter((row) => isObject(row) && typeof row.verbatim === 'string' && row.verbatim.trim() !== '')
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        .slice(0, 6)
      if (chains.length > 0) {
        lines.push('【链原话/口径（秘书侧；建票/建链时原话，非最新轮）】')
        for (const chain of chains) lines.push(`- ${statusNorm.textOf(chain.id)} ${statusNorm.textOf(chain.title).slice(0, 80)}｜原话：${statusNorm.textOf(chain.verbatim).slice(0, 400)}`)
      }
      const tickets = Object.values(isObject(state.tickets) ? state.tickets : {})
        .filter((row) => isObject(row) && typeof row.verbatim === 'string' && row.verbatim.trim() !== '')
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
        .slice(0, 6)
      if (tickets.length > 0) {
        lines.push('【票原话/任务（秘书侧；建票/建链时原话，非最新轮）】')
        for (const ticket of tickets) lines.push(`- ${statusNorm.textOf(ticket.id)} [${statusNorm.textOf(ticket.status)}]｜原话：${statusNorm.textOf(ticket.verbatim).slice(0, 400)}`)
      }
      const scopeRows = Object.values(isObject(state.scopes) ? state.scopes : {}).filter(isObject).slice(0, 10)
      if (scopeRows.length > 0) {
        lines.push('【scope 账本摘要】')
        for (const scope of scopeRows) {
          const items = Array.isArray(scope.items) ? scope.items : []
          const open = items.filter((item) => isObject(item) && item.state !== 'done').length
          lines.push(`- ${statusNorm.textOf(scope.id)} ${statusNorm.textOf(scope.title).slice(0, 80)}｜archived=${scope.archived === true}｜items=${items.length}｜未勾销=${open}`)
        }
      }
    } catch { /* 摘录 best-effort */ }
  }
  try {
    const eventsPath = join(workspace, SUPERAGENT_DIR, 'events.jsonl')
    const text = readFileSync(eventsPath, 'utf8')
    const rows = text.trim() === '' ? [] : text.trim().split('\n').slice(-20)
    if (rows.length > 0) {
      lines.push('【最近审计事件（秘书可见）】')
      for (const row of rows) {
        try {
          const event = JSON.parse(row)
          if (!isObject(event)) continue
          const brief = {
            ...(statusNorm.textOf(event.kind) === '' ? {} : { kind: statusNorm.textOf(event.kind) }),
            ...(statusNorm.textOf(event.chainId) === '' ? {} : { chainId: statusNorm.textOf(event.chainId) }),
            ...(statusNorm.textOf(event.ticketId) === '' ? {} : { ticketId: statusNorm.textOf(event.ticketId) }),
            ...(statusNorm.textOf(event.scopeId) === '' ? {} : { scopeId: statusNorm.textOf(event.scopeId) }),
            ...(statusNorm.textOf(event.reason) === '' ? {} : { reason: statusNorm.textOf(event.reason).slice(0, 120) }),
            ...(statusNorm.textOf(event.at) === '' ? {} : { at: statusNorm.textOf(event.at) }),
          }
          lines.push(`- ${JSON.stringify(brief).slice(0, 240)}`)
        } catch { /* 单行坏数据跳过 */ }
      }
    }
  } catch { /* events 不可读 ⇒ 不编造 */ }
  try {
    const announcement = readFileSync(join(workspace, SUPERAGENT_DIR, '公告.md'), 'utf8').trim()
    if (announcement !== '') lines.push(`【工作区公告】\n${announcement.slice(0, 2000)}`)
  } catch { /* 公告不存在 */ }
  if (lines.length === 0 && latestUserTurns.section === '') return ''
  // R2：最新用户原文段置头部（其后 ledger 摘录照旧；旧调用方无该段 ⇒ 除两处标注外逐字不变）。
  const body = latestUserTurns.section === '' ? lines : [latestUserTurns.section, '', ...lines]
  return ['（秘书可见上下文摘录：fork 不可用时的显式继承兜底；来源=账本/事件/公告，只读）', ...body].join('\n').slice(0, 14000)
}

/**
 * R2：读「触发时刻最新真实用户原文」段（Q12 审核上下文补齐）。
 *
 * **永不抛**；返回 `{ok, code, section, events?, message?}`：
 *  - `originSessionId` 缺失 ⇒ `{ok:false, code:'no-origin-session', section:''}`
 *    （**不加任何段** ⇒ 旧调用方输出逐字不变，向后兼容）；
 *  - `sessionQuery.readSession` 缺失/抛错/0 条真实用户原文 ⇒ `section` 为「（最新用户轮次不可得：<原因>）」
 * 的显式段（fail-soft：⛔ 不放宽判据、⛔ 不伪造、⛔ 不阻断审核）；
 *  - 命中 ⇒ `section` 为带 `#seq/turn/时间` 锚点的逐字段（§`contextExportModule#latestUserTurnsDigestOf`）。
 *
 * 只读约束：仅调用宿主官方只读 `readSession`（live 优先、深拷贝快照；⛔ 不写缓存/不落 state/不读私聊）。
 * @param {{originSessionId?:string, sessionQuery?:object}} input
 * @returns {Promise<{ok:boolean, code:string, section:string, events?:number, message?:string}>}
 */
export async function readLatestUserTurnsSectionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = statusNorm.textOf(i.originSessionId)
  if (sessionId === '') return { ok: false, code: 'no-origin-session', section: '' }
  const unavailable = (code, reason) => ({ ok: false, code, section: latestUserTurnsUnavailableSectionOf(reason), message: reason })
  const query = isObject(i.sessionQuery) ? i.sessionQuery : undefined
  if (query === undefined || typeof query.readSession !== 'function') {
    return unavailable('session-query-unavailable', '宿主只读会话服务不可用（sessionQuery.readSession 缺失）')
  }
  let loaded
  try {
    loaded = await query.readSession(sessionId)
  } catch (error) {
    return unavailable('read-session-failed', `读 lead 会话日志失败（${error instanceof Error ? error.message : String(error)}）`)
  }
  const events = Array.isArray(loaded?.events) ? loaded.events : []
  const section = contextExportModule.latestUserTurnsDigestOf(events)
  if (section === '') return unavailable('no-user-turns', 'lead 会话日志中未找到真实用户轮次')
  return { ok: true, code: 'ok', section, events: events.length }
}

/** 「最新用户轮次不可得」显式段（fail-soft；⛔ 不伪造原话）。 */
function latestUserTurnsUnavailableSectionOf(reason) {
  return `【触发时刻最新用户原话（逐字；来源=lead 会话日志 seq 锚点）】\n（最新用户轮次不可得：${statusNorm.textOf(reason).slice(0, 200)}）`
}

/**
 * 早期环 F2：**scope 审核快照的相关未处理 followups**（纯函数，可单测）。
 *
 * 审核 prompt 标准 5 要求核「是否存在未处理的 followups/风险/未决项被收口掩盖」，而旧快照完全没有
 * followups 字段（真机 reject 理由：「快照未提供 followups/needsUser 信息」）。
 * 来源（账本权威；⛔ 不读 events/不猜）：
 *  - 顶层 `state.followups`（数组；兼容对象 map 形态）；
 *  - 旧账本 `state.chains[<相关链>].followups`（早期版本及以前，只投影不迁移）。
 * 相关性（任一命中）：行 `scopeId===scopeId`、行 `chainId ∈ item.chainId`、行 `ticketId ∈ item.ticketId`，
 * 或 `row.source.{scopeId,chainId,ticketId}` 同口径命中。
 * 「未处理」= `status` 不是 `done`/`dismissed`（与看板/待办口径一致；已完成项不阻塞收口）。
 * 输出有界（≤20 条，updatedAt 降序、同值按 id）⇒ 快照可核且不膨胀。
 * @param {object} state 账本（readState 结果；只读）
 * @param {{scopeId?:string, items?:object[]}} input
 * @returns {object[]} `{id,where,kind,status,content,chainId,ticketId,needsUser,pointer,updatedAt}`
 */
export function collectScopeAuditFollowupsOf(state, input = {}) {
  const i = isObject(input) ? input : {}
  const scopeId = statusNorm.textOf(i.scopeId)
  const items = Array.isArray(i.items) ? i.items.filter(isObject) : []
  const chainIds = new Set(items.map((row) => statusNorm.textOf(row.chainId)).filter((id) => id !== ''))
  const ticketIds = new Set(items.map((row) => statusNorm.textOf(row.ticketId)).filter((id) => id !== ''))
  const terminal = (status) => status === 'done' || status === 'dismissed'
  const relatedOf = (row) => {
    const source = isObject(row.source) ? row.source : {}
    const rowScope = statusNorm.textOf(row.scopeId)
    const rowChain = statusNorm.textOf(row.chainId)
    const rowTicket = statusNorm.textOf(row.ticketId)
    const srcScope = statusNorm.textOf(source.scopeId)
    const srcChain = statusNorm.textOf(source.chainId)
    const srcTicket = statusNorm.textOf(source.ticketId)
    if (scopeId !== '' && (rowScope === scopeId || srcScope === scopeId)) return true
    if (rowChain !== '' && chainIds.has(rowChain)) return true
    if (rowTicket !== '' && ticketIds.has(rowTicket)) return true
    if (srcChain !== '' && chainIds.has(srcChain)) return true
    if (srcTicket !== '' && ticketIds.has(srcTicket)) return true
    return false
  }
  const rows = []
  const seen = new Set()
  // `implied`：链内 followups 的来源链（行内可能不重复记 chainId；按「迭代来源链」判相关）。
  const push = (row, where, implied = {}) => {
    if (!isObject(row)) return
    const status = statusNorm.textOf(row.status)
    if (terminal(status)) return
    if (!relatedOf(row) && statusNorm.textOf(implied.chainId) === '') return
    if (!relatedOf(row) && !chainIds.has(statusNorm.textOf(implied.chainId))) return
    const id = statusNorm.textOf(row.id)
    const dedupe = id !== '' ? id : `${where}:${statusNorm.textOf(row.content).slice(0, 80)}`
    if (seen.has(dedupe)) return
    seen.add(dedupe)
    const source = isObject(row.source) ? row.source : {}
    rows.push({
      id: id === '' ? null : id,
      where,
      kind: statusNorm.textOf(row.kind),
      status,
      content: statusNorm.textOf(row.content),
      chainId: statusNorm.textOf(row.chainId) || statusNorm.textOf(source.chainId) || statusNorm.textOf(implied.chainId) || null,
      ticketId: statusNorm.textOf(row.ticketId) || statusNorm.textOf(source.ticketId) || null,
      needsUser: row.needsUser === true,
      pointer: statusNorm.textOf(row.pointer),
      updatedAt: statusNorm.textOf(row.updatedAt),
    })
  }
  try {
    const topRows = Array.isArray(state?.followups) ? state.followups : (isObject(state?.followups) ? Object.values(state.followups) : [])
    for (const row of topRows) push(row, 'state.followups')
    const chains = isObject(state?.chains) ? state.chains : {}
    for (const chainId of chainIds) {
      const chain = chains[chainId]
      for (const row of Array.isArray(chain?.followups) ? chain.followups : []) push(row, `chains.${chainId}.followups`, { chainId })
    }
  } catch { /* 快照 best-effort（读不到 ⇒ 空，⛔ 不伪造） */ }
  rows.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return String(b.updatedAt).localeCompare(String(a.updatedAt))
    return String(a.id ?? '').localeCompare(String(b.id ?? ''))
  })
  return rows.slice(0, 20)
}

/** 写锁警告/拒绝清单条数上限（与 contextRead 的 40 同口径）。 */
const WRITE_LOCK_MAX_REPORTED = 40

/** 与 `context-refs.js#normalizeRefText` 同口径：统一 `/`、去 `./` 前缀、trim。 */
function normalizeWriteLockPathText(value) {
  const text = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : ''
  return text.replace(/^\.\//, '')
}

/** 与 `gates.js#workBaselinePathKey` / `write-lock.js#pathKeyOf` 同口径（Win 大小写不敏感）。 */
function writeLockPathKeyOf(value) {
  const text = normalizeWriteLockPathText(value)
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * 闸 2 专用：`_tmp/**` 前缀 ⇒ 判为**机制内部路径**，⛔ 当写锁目标文件（总管终版裁定 Q4）。
 *
 * 背景：`gates.js#isWorkBaselineTarget` 的白名单**只排除** `.superagent/tmp/` 前缀与 `state.json` 基名
 * （见 `gates.js` 内 `isWorkBaselineTarget` 函数体），**⛔ 排除 `_tmp/`** ⇒ `_tmp/a.json|a.mjs|a.yml`
 * 这类产品后缀会被判成“目标文件”。而 `_tmp/` 是机制自己的暂存区（`write-lock.json`、`test-run-lock.json`、
 * 全量日志、变异副本…），把它们纳入闸 2 会误伤（且与本机制自己的锁文件构成自锁风险，授权 §二-5）。
 *
 * ⚠ **边界（务必看清）**：本排除**只作用于闸 2 的目标文件判定**（即 `evaluateWriteLockReport` 的 `targets`）。
 * ⛔ 不改 `gates.js#isWorkBaselineTarget`（那是 B2 工作基线共享口径，改它会波及 B2），
 * ⛔ 不改 `write-lock.js#isLockTarget`（CLI / W3 侧口径不受影响）。
 *
 * 判定口径：归一后为 `_tmp` 或 `_tmp/...`（相对路径开头）；`a/_tmp/b.json` 这类**中间** `_tmp/` 段**不算**内部路径。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isInternalTmpPath(value) {
  const key = writeLockPathKeyOf(value)
  if (key === '') return false
  return key === '_tmp' || key.startsWith('_tmp/')
}

/** 同 `gates.js` 的缺省放行判据：无/非数组 ⇒ `[]`（⛔ 把脏数据当「改了没声明」）。 */
function writeLockFilesOf(value) {
  const rows = Array.isArray(value) ? value : []
  const keys = []
  const paths = []
  for (const row of rows) {
    if (typeof row !== 'string' || row.trim() === '') continue
    const key = writeLockPathKeyOf(row)
    if (key === '' || keys.includes(key)) continue
    keys.push(key)
    paths.push(row.trim())
  }
  return paths
}

/**
 * 文件锁机制 W4（[按要求]；施工卡 `.superagent/tmp/filelock/w4-card.md` §我的推断 3/4/5/7）：**报告层两道判据**
 * （纯函数；零 I/O、永不抛）。
 *
 *  - **硬（闸 2）**：`report.files[]` 含**别人正持锁**的文件 ⇒ `ok:false`（门禁码 `gate/write-lock`），拒绝 done。
 *    「别人」唯一判据（施工卡 §推断 3）：holder 的 `owner` **归一后 ≠ ticketId** ⇒ 算别人的锁（⛔ 比 chainId、⛔ 自造派生规则）。
 *    `ticketId` 为空 ⇒ 不判定（调用方早退，返回体逐字不变）。
 *  - **软（只增字段）**：`warnings[]` 条目 `{file, owner, chainId, ticketId, expiresAt, type}`：
 *    - `type:'foreign-lock'`：该目标文件被别人持锁（与硬拒同时出现，供调用方回显）；
 *    - `type:'undeclared'`：本票有 holder 且报告改了自己锁之外的目标文件；或本票无 holder 但盘上有其他活跃 holder
 *      且报告改了目标文件（＝动了别人正在加锁的领域却没申明）。**⛔ 阻断**。
 *  - **白名单（BL-8 硬项）**：目标文件一律调 **`write-lock.js#isLockTarget`**（⛔ 直接调 `gates.js#isWorkBaselineTarget`；
 *    `pathKeyOf` 只用于比对键）。机制内部路径（`.superagent/tmp/**`、`.superagent/state.json`）由 `isLockTarget` 侧天然排除；
 *    **`_tmp/**` 由本层 `isInternalTmpPath` 额外排除**（总管终版裁定 Q4：`gates.js` 共享口径 ⛔ 改）⇒
 *    ⛔ 报警/拒绝（授权 §二-5 防死锁）。
 *  - **缺省放行**：`report.files[]` 为空 / 无活跃 holder ⇒ `{ok:true, active:false, warnings:[]}`（调用方**返回体逐字不变**）。
 *  - ⚠ **闸 2 只能防「带着别人的锁交付」，⛔ 防不住文件已被改坏**（报告期才拦，文件可能已改动）。
 *
 * @param {{holders?:object[], files?:unknown, ticketId?:unknown, nowMs?:number}} [input]
 * @returns {{ok:boolean, code:string, active:boolean, warnings:object[], conflicts:object[], heldFiles:string[], targets:string[]}}
 */
export function evaluateWriteLockReport(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(Number(i.nowMs)) ? Number(i.nowMs) : Date.now()
  // W5 ② S4（[按要求]；`w5-card-v2.md` §二 · 总管裁 B）：**自己人判据同时接受票号与 worker 会话名**。
  // 事实：执行者卡（`workers.js:1021`，禁区 ⛔ 改）要求 `--owner <你的会话名>` ⇒ 实际落盘 owner 是
  // `worker-<票号>`，而原判据只拿 `ticketId` 比 ⇒ `'worker-t-…' !== 't-…'` ⇒ 自己的锁被判成别人的锁 ⇒ 闸 2 自拦。
  // 空票号 ⇒ `ticketText === ''` 早退（保持既有「ticketId 空 ⇒ 返回体逐字不变」语义；⛔ 让 `''`/`'worker-'` 成自己的锁）。
  const ticketText = typeof i.ticketId === 'string' ? i.ticketId.trim() : ''
  const selfKeys = new Set([
    writeLockPathKeyOf(ticketText),
    writeLockPathKeyOf(`worker-${ticketText}`),
  ])
  // 目标文件 = `isLockTarget`（write-lock.js，唯一白名单入口，BL-8 硬项）+ 闸 2 层 `_tmp/` 排除（总管 Q4）。
  const targets = writeLockFilesOf(i.files).filter((path) => isLockTarget(path) && !isInternalTmpPath(path))
  const result = { ok: true, code: '', active: false, warnings: [], conflicts: [], heldFiles: [], targets }
  if (ticketText === '' || targets.length === 0) return result
  const holders = Array.isArray(i.holders) ? i.holders.filter(isObject) : []
  // 只有活跃（未过期）holder 参与判定：过期锁不构成冲突，也不算「盘上有人在加锁」。
  const live = holders.filter((holder) => isFresh(holder, nowMs))
  if (live.length === 0) return result
  result.active = true
  const heldMine = new Set()
  const heldByOthers = new Map()
  let selfHoldsAnything = false
  for (const holder of live) {
    const owner = typeof holder.owner === 'string' ? holder.owner.trim() : ''
    const mine = selfKeys.has(writeLockPathKeyOf(owner))
    if (mine) selfHoldsAnything = true
    const files = Array.isArray(holder.files) ? holder.files : []
    for (const file of files) {
      if (typeof file !== 'string') continue
      const key = writeLockPathKeyOf(file)
      if (key === '') continue
      if (mine) {
        heldMine.add(key)
      } else if (!heldByOthers.has(key)) {
        heldByOthers.set(key, {
          file: file.trim(),
          owner,
          chainId: typeof holder.chainId === 'string' ? holder.chainId : null,
          ticketId: typeof holder.ticketId === 'string' ? holder.ticketId : null,
          expiresAt: Number.isFinite(Number(holder.expiresAt)) ? Number(holder.expiresAt) : null,
        })
      }
    }
  }
  for (const target of targets) {
    const key = writeLockPathKeyOf(target)
    if (heldMine.has(key)) {
      result.heldFiles.push(target)
      continue
    }
    const other = heldByOthers.get(key)
    if (other !== undefined) {
      result.conflicts.push({ ...other })
      result.warnings.push({ ...other, type: 'foreign-lock' })
      continue
    }
    // undeclared：本票自己有锁，但没锁这个；或本票完全没锁，却改了别人正在加锁的领域。
    result.warnings.push({
      file: target,
      owner: '',
      chainId: null,
      ticketId: null,
      expiresAt: null,
      type: 'undeclared',
      reason: selfHoldsAnything ? 'self-missing' : 'no-self-holder',
    })
  }
  if (result.conflicts.length > 0) {
    result.ok = false
    result.code = WRITE_LOCK_CODE
    result.conflicts = result.conflicts.slice(0, WRITE_LOCK_MAX_REPORTED)
  }
  result.warnings = result.warnings.slice(0, WRITE_LOCK_MAX_REPORTED)
  result.heldFiles = [...new Set(result.heldFiles)].slice(0, WRITE_LOCK_MAX_REPORTED)
  return result
}

/**
 * 早期环 T：**报告声明门禁**（任务卡「动工前必读」的代码级闭环）。
 *
 * 有 `contextRefs` 的票，`superagent_report(state=done)` 必须带 `contextRead{refs:[全部],quotes:[≥1]}`：
 *  - 覆盖全部 refs + ≥1 条关键用户原文/结论 ⇒ 通过，并把声明回写到票（`ticket.contextRead`；
 *    Q12 收口审核 AI 审阅项可核，⛔ 不伪造）；
 *  - 缺失/漏项/无引用 ⇒ 结构化拒绝 `gate/context-not-declared` + 事件（完成门禁 red，⛔ 不算 done）。
 *
 * @param {{workspace:string, ticketId:string, report:object}} input
 * @returns {Promise<object|undefined>} 拒绝体；通过/无 refs ⇒ undefined
 */
export async function reportContextReadGateOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
  const ticketId = statusNorm.textOf(i.ticketId)
  const report = isObject(i.report) ? i.report : {}
  if (workspace === '' || ticketId === '') return undefined
  // 只对终态完成报告强制（progress/waiting/failed/blocked 不拦，避免打断正常汇报）。
  if (statusNorm.textOf(report.state) !== 'done') return undefined
  let state
  try {
    state = await readState(workspace)
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：账本 schema 闸错误 ⇒ 拒绝报告（⛔ 当「无 contextRefs」静默放行）。
    if (!isSchemaVersionGateError(error)) return undefined
    return {
      ok: false,
      code: error.code,
      message: error.message,
      ...(error.statePath === undefined ? {} : { statePath: error.statePath }),
      ...(error.migrationCommand === undefined ? {} : { migrationCommand: error.migrationCommand }),
      schemaVersion: error.schemaVersion ?? null,
      reason: error.reason ?? null,
    }
  }
  const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
  if (!isObject(ticket)) return undefined
  // 并发基线可见性 B2：**工作基线声明**校验（默认放行；在其前面加一条，不改既有 contextRead 条件/顺序）。
  // 缺省不传 `report.workBaseline` ⇒ `enforced:false`、`ok:true` ⇒ 落到下面的既有路径（返回体逐字不变）。
  // ⛔ 拒绝时**不落事件**（授权 §二.2 禁新事件 kind；`gate/work-baseline` 是门禁码不是事件 kind）。
  const baseline = evaluateWorkBaseline({ ticket, report })
  if (baseline.ok !== true) {
    trace(`report workBaseline gate rejected ${ticketId}: ${(baseline.reasons ?? []).join(' | ')}`)
    return {
      ok: false,
      code: WORK_BASELINE_CODE,
      ticketId,
      reasons: baseline.reasons ?? [],
      missing: baseline.missing ?? [],
      computed: baseline.computed ?? {},
      message: `完成门禁拒绝（${WORK_BASELINE_CODE}）：${(baseline.reasons ?? []).join('；')}（补齐后重新 report，⛔ 不算完成）`,
    }
  }
  // 文件锁机制 W4（[按要求]）：**报告层两道判据**（接在工作基线之后、`refs` 判空**之前**——施工卡 §推断 2：
  // `refs.length === 0` 的早退会让「无 contextRefs 的票」永远走不到闸 2；⛔ 改既有条件/顺序）。
  //  - 无 `files[]` / 无活跃锁 ⇒ `active:false`、`warnings:[]` ⇒ 往下落到既有路径，返回体与旧版**逐字一致**；
  //  - 软：改了未声明（`undeclared`）/ 别人持锁（`foreign-lock`）⇒ 只增 `writeLockWarnings[]`，⛔ 阻断；
  //  - 硬（闸 2）：`files[]` 含别人正持锁文件 ⇒ 拒绝 done（门禁码 `gate/write-lock`，⛔ 落事件/新事件 kind，只 `trace()`）；
  //  - 读锁只读（`readLockDoc` + `pruneExpired`，⛔ 写盘/⛔ acquire/release）；锁文件缺失/损坏 ⇒ fail-open（不报警不拒）。
  let writeLockWarnRows = []
  try {
    const lockDoc = pruneExpired(readLockDoc(workspace).doc, Date.now()).doc
    const verdict = evaluateWriteLockReport({
      holders: Array.isArray(lockDoc.holders) ? lockDoc.holders : [],
      files: report.files,
      ticketId,
    })
    if (verdict.warnings.length > 0) {
      writeLockWarnRows = verdict.warnings
      trace(`report writeLock warnings ${ticketId}: ${verdict.warnings.map((row) => `${row.type}:${row.file}`).join(', ')}`)
    }
    if (verdict.ok !== true) {
      trace(`report writeLock gate rejected ${ticketId}: ${verdict.conflicts.map((row) => `${row.file}@${row.owner}`).join(' | ')}`)
      return {
        ok: false,
        code: WRITE_LOCK_CODE,
        ticketId,
        files: verdict.conflicts.map((row) => row.file),
        conflicts: verdict.conflicts,
        writeLockWarnings: verdict.warnings,
        message: `完成门禁拒绝（${WRITE_LOCK_CODE}）：${verdict.conflicts.map((row) => `${row.file} 正被 ${row.owner || '（未登记 owner）'} 持锁${row.chainId ? `（链 ${row.chainId}` : '（'}${row.ticketId ? ` / 票 ${row.ticketId}` : ''}${row.expiresAt ? ` / 至 ${new Date(row.expiresAt).toISOString()}` : ''}）`).join('；')}。⚠ 闸 2 只防「带着别人的锁交付」，⛔ 防不住文件已被改坏。等对方 release / 换文件 / 报总管协调后重新 report（⛔ 不算完成）。`,
      }
    }
  } catch (error) {
    writeLockWarnRows = []
    trace(`report writeLock evaluate failed ${ticketId}: ${String(error).slice(0, 200)}`)
  }
  // W5 ① P0（[按要求]；`w5-card-v2.md` §一）：**删除软判据透传返回对象**。
  // 原 `if (writeLockWarnRows.length > 0) return { ok:true, ticketId, writeLockWarnings:[...] }` 会返回
  // **非 undefined** ⇒ 调用方 `apply-wire-4.js:2940`（`if (contextGate !== undefined) return contextGate`，禁区 ⛔ 改）
  // **早退** ⇒ `flow.handleReport` 不执行 ⇒ done 永不发生、票永久卡 `running`（＝软警告吞 report）。
  // 删除后回落到下方既有路径（`refs` 判空 ⇒ `undefined`）；软警告内容**只落 trace**（上方 `:853` 那行，保留不动）。
  // ⛔ 保留 `writeLockWarnRows` 的计算（`let` + 赋值 + `trace()`）；⛔ 动闸 2 硬拒分支。
  const refs = Array.isArray(ticket.contextRefs) ? ticket.contextRefs.filter((row) => typeof row === 'string' && row.trim() !== '') : []
  if (refs.length === 0) return undefined
  let taskContextRoot = ''
  try {
    const loaded = await loadWorkspaceSettings(workspace)
    if (loaded?.ok === true && isObject(loaded.settings) && typeof loaded.settings.taskContextRoot === 'string') taskContextRoot = loaded.settings.taskContextRoot.trim()
  } catch { /* 设置不可读 ⇒ 按工作区根解析（fail-soft；覆盖校验仍按 refs 文本比较） */ }
  const coverage = contextRefsModule.validateContextReadCoverage({ requiredRefs: refs, contextRead: report.contextRead, workspace, taskContextRoot })
  if (coverage.ok === true) {
    try {
      await withState(workspace, (live) => {
        const target = isObject(live.tickets) ? live.tickets[ticketId] : undefined
        if (!isObject(target)) return undefined
        const declared = contextRefsModule.normalizeContextRead(report.contextRead)
        target.contextRead = {
          at: new Date().toISOString(),
          refs: declared.ok === true ? declared.refs.slice(0, 40) : [],
          quoteCount: declared.ok === true ? declared.quotes.length : 0,
          coveredAll: true,
        }
        target.updatedAt = new Date().toISOString()
        return undefined
      })
    } catch (error) {
      trace(`report contextRead persist failed ${ticketId}: ${String(error)}`)
    }
    return undefined
  }
  try {
    await appendEvent(workspace, {
      kind: contextRefsModule.CONTEXT_REF_EVENTS.GATE_NOT_DECLARED,
      at: new Date().toISOString(),
      ticketId,
      refCount: refs.length,
      missingReads: (coverage.missing ?? []).slice(0, 40),
      quotesOk: coverage.quotesOk === true,
      reason: coverage.message,
      originSessionId: null,
    })
  } catch { /* 审计 best-effort（门禁结果不变） */ }
  return {
    ok: false,
    code: contextRefsModule.CONTEXT_REF_CODES.GATE_NOT_DECLARED,
    ticketId,
    needsContextRead: true,
    contextReadField: 'contextRead',
    requiredRefs: refs,
    missingReads: (coverage.missing ?? []).slice(0, 40),
    quotesOk: coverage.quotesOk === true,
    message: `完成门禁拒绝：本票声明了 contextRefs（${refs.length} 项）⇒ superagent_report(state="done") 必须带 \`contextRead{refs:[全部],quotes:[≥1 条关键用户原话/结论]}\`。${coverage.message ?? ''}（已落事件 \`gate/context-not-declared\`；补齐后重新 report，⛔ 不算完成）`,
  }
}

/**
 * 早期环 T
 * **无活动 scope 创建确认门**（host 单一来源）。
 *
 *  - 活动 scope 判定复用 S 环 `scopeActivityOf`（有未勾销项/暂停中非归档 scope ⇒ active）；
 *  - 无活动 scope ⇒ **先警告 + 要确认**（结构化 `scope-confirm-required`；⛔ 工具层不直接创建/派发）；
 *  - 显式 `confirmSkipScope:true` 才放行；放行后由工具层在**拿到链/票号后**回调
 *    `scopeSkipConfirmed` hook 落 `scope/skip-confirmed`（链/票号 + 调用方 session + 理由；看板可见）。
 *
 * @param {{readState?:Function, appendEvent?:Function}} [deps]
 * @returns {(input:object)=>Promise<object>} scopeConfirmGate
 */
export function createScopeConfirmGate(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readStateFn = typeof d.readState === 'function' ? d.readState : readState
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : appendEvent
  return async function scopeConfirmGate(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
    if (workspace === '') return { ok: true, required: false, activity: null, reason: 'no-workspace' }
    let state
    try { state = await readStateFn(workspace) } catch { state = undefined }
    let activity
    try { activity = scopeActivityOf(state) } catch { activity = { active: false, reason: 'state-unreadable', openScopeCount: 0, openItemCount: 0, unarchivedScopeCount: 0, scopeIds: [] } }
    const activityBrief = {
      reason: statusNorm.textOf(activity?.reason) || null,
      openScopeCount: Number.isFinite(activity?.openScopeCount) ? activity.openScopeCount : 0,
      openItemCount: Number.isFinite(activity?.openItemCount) ? activity.openItemCount : 0,
      unarchivedScopeCount: Number.isFinite(activity?.unarchivedScopeCount) ? activity.unarchivedScopeCount : 0,
      scopeIds: Array.isArray(activity?.scopeIds) ? activity.scopeIds.slice(0, 20) : [],
    }
    if (activity?.active === true) return { ok: true, required: false, activity: activityBrief }
    const confirmed = i.confirmSkipScope === true
    const warning = '未绑定 scope，watchdog 不会监督该任务；如需继续请确认跳过 scope'
    if (!confirmed) {
      return {
        ok: false,
        code: 'scope-confirm-required',
        required: true,
        needsConfirm: true,
        confirmField: 'confirmSkipScope',
        warning,
        activity: activityBrief,
        message: `⚠️ ${warning}。当前工作区没有「进行中/排队/暂停/收口中」的 scope（reason=${activityBrief.reason ?? 'unknown'}）⇒ ⛔ 未创建/未派发。确认要继续 ⇒ 带 \`confirmSkipScope:true\`（可选 \`skipScopeReason\` 写理由）重新调用。`,
      }
    }
    // 审计延后到工具层拿到链/票号后由 scopeSkipConfirmed 日志记录（含链/票号 + 调用方 session + 理由）。
    return { ok: true, required: true, confirmed: true, warning, activity: activityBrief, reason: statusNorm.textOf(i.skipScopeReason) }
  }
}

/**
 * 早期环 T [Q12]：显式确认跳过 scope 后落审计 `scope/skip-confirmed`
 * （链/票号 + 调用方 session + 理由；看板可见，⛔ 不静默）。
 * @param {{appendEvent?:Function}} [deps]
 */
export function createScopeSkipConfirmedLogger(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : appendEvent
  return async function logScopeSkipConfirmed(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
    if (workspace === '') return { ok: false, code: 'no-workspace' }
    try {
      await appendEventFn(workspace, {
        kind: 'scope/skip-confirmed',
        at: new Date().toISOString(),
        warning: '未绑定 scope，watchdog 不会监督该任务',
        tool: statusNorm.textOf(i.tool) || null,
        route: statusNorm.textOf(i.route) || null,
        chainId: statusNorm.textOf(i.chainId) || null,
        ticketId: statusNorm.textOf(i.ticketId) || null,
        callerSessionId: statusNorm.textOf(i.callerSessionId) || null,
        reason: statusNorm.textOf(i.reason).slice(0, 300),
        ...(isObject(i.activity) ? { scopeActivity: i.activity } : {}),
      })
      return { ok: true, logged: true }
    } catch (error) {
      return { ok: false, code: 'event-failed', message: error instanceof Error ? error.message : String(error) }
    }
  }
}

/**
 * 建链 scope 归属「多候选」⇒ **lead 主动通知一行**（不静默跳过）。
 *
 * 触发面：`chain_create` / `chain_create_from_plan` 在「有多个活跃 scope 且无
 * `docs/授权范围-*.md` 路径匹配」时不猜目标（`skipped='scope-ambiguous'`），建链后回调 hook；
 * 本工厂把它投给 lead。口径：
 *  - 复用**既有单一通知漏斗** `notifyLead`（因果目标解析 → 注入 → 审计；`emitEvent:false` ⇒ ⛔ 不新增事件 kind，
 *    审计事实已在 `chain/create` 的 `scopeBindSkipped`/`scopeBindCandidates` 附加字段）；
 *  - 只处理 `scope-ambiguous`（其余 skip 原因返回 null、不注入）；缺链号/候选为空仍如实投递
 *    （文本标「未知」/不列候选，⛔ 不静默），仅漏斗未接线时返回结构化 `notify-unavailable`；
 *  - 每链一次（建链路径本身每链只回调一次，⛔ 不需要额外冷却/去重表）。
 *
 * @param {{notifyLead?:Function}} [deps] `notifyLead`=既有漏斗（生产 apply 注入 `leadNotificationFunnel.notifyLead`）
 * @returns {(input:{workspace?:string, chainId?:string, tool?:string, skipped?:string, doc?:string,
 *   candidates?:Array<object>, originSessionId?:string}) => Promise<object|null>}
 */
export function createScopeBindingLeadNotifier(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const notifyLeadFn = typeof d.notifyLead === 'function' ? d.notifyLead : undefined
  return async function notifyScopeBindingSkipped(input = {}) {
    const i = isObject(input) ? input : {}
    if (statusNorm.textOf(i.skipped) !== 'scope-ambiguous') return null
    if (notifyLeadFn === undefined) return { ok: false, code: 'notify-unavailable' }
    const workspace = statusNorm.textOf(i.workspace)
    const chainId = statusNorm.textOf(i.chainId)
    const candidates = (Array.isArray(i.candidates) ? i.candidates : [])
      .filter((row) => isObject(row) && statusNorm.textOf(row.scopeId) !== '')
      .slice(0, 20)
    const doc = statusNorm.textOf(i.doc)
    const list = candidates
      .map((row) => {
        const freeItems = Number.isFinite(row.freeItems) ? Number(row.freeItems) : 0
        return `${statusNorm.textOf(row.scopeId)}「${statusNorm.textOf(row.title).slice(0, 40)}」空闲项 ${freeItems}`
      })
      .join('；')
    const why = doc === ''
      ? '且未声明 `docs/授权范围-*.md`（无法按源文档路径唯一匹配）'
      : `已声明 ${doc}，但与活跃 scope 的源文档路径不匹配`
    const text = [
      `【建链 scope 归属】链 ${chainId === '' ? '(未知)' : chainId} 未自动绑定：工作区有 ${candidates.length} 个活跃 scope，${why}。`,
      candidates.length === 0 ? '' : `候选：${list}。`,
      '⇒ 建链需带 scope 归属（U4 起 fail-closed：多活跃歧义/无可绑项直接拒绝并零写入，不再产出无归属链）。处理：用 `scope_update` 的 `bindChain` 把链绑定到指定项；或下次建链传 `scopeId`/`itemKey` 显式绑定。',
    ].join('')
    try {
      const notified = await notifyLeadFn({
        workspace,
        point: 'SCOPEBINDING',
        text,
        context: {
          ...(chainId === '' ? {} : { chainId }),
          ...(statusNorm.textOf(i.originSessionId) === '' ? {} : { originSessionId: statusNorm.textOf(i.originSessionId) }),
          ...(candidates.length === 0 ? {} : { scopeIds: candidates.map((row) => statusNorm.textOf(row.scopeId)) }),
        },
        ...(chainId === '' ? {} : { objectRefs: { chainId } }),
        emitEvent: false,
      })
      return {
        ok: notified?.ok === true,
        targetSessionId: isNonEmptyString(notified?.targetSessionId) ? notified.targetSessionId : null,
        resolvedVia: isNonEmptyString(notified?.resolvedVia) ? notified.resolvedVia : null,
        code: isNonEmptyString(notified?.code) ? notified.code : null,
      }
    } catch (error) {
      return { ok: false, code: 'notify-threw', message: String(error).slice(0, 200) }
    }
  }
}
