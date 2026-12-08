/**
 * secretary-report.js — 早期版本 / 0.6.20
 *
 *
 * 职责（纯逻辑 + 投递编排，永不抛）：
 *  1) 终态判定：顶层工单（`isTerminalEquivalentTicket`：done/abandoned 或终态等价 needs_you；旧
 *     failed/stopped 读时归一；chainId 为空或 route=manager 的排链父单）与链终态
 *     （`TERMINAL_STATUSES`：done/abandoned；旧 stopped 读归一 paused）；链内中间环工单默认**不单独激活秘书**
 *     （`reportOnChildTickets=false`，避免刷屏；环完成已走 I1→总管审阅）。
 *  2) 完成报告：机器可读对象 + 人可读文本（对象/时间线/attempts/摘要+证据/审阅/链环与 cleanup/未决/下一步建议）。
 *  3) 幂等键：`SECREPORT:<对象 id>:<终态时刻>`（同一终态只发一次）；链终态与 I5 秘书注入**合并为同一消息**（链驱动侧复用 I5 键去重）。
 *  4) 投递：复用 早期版本/43 冷注入通道（优先 `driver.injectOnce` → `coldNotice` → `injectToSecretary`），失败结构化降级（不抛、不影响工单/链状态）。
 *  5) 落点：注入文本 + state 注入记录（driver.injectOnce 写 `ticket.flow.injections` / `chain.injections`；回退路径由本模块写同形记录）；不新建文件。
 *
 * 依赖注入（deps）：
 *  - `readState(workspace)` / `withState(workspace, fn)` / `appendEvent`
 *  - `injectOnce(input)`（chain-driver 的幂等注入，含冷唤醒）
 *  - `coldNotice({sessionId,text,hintSessionId})`（createColdNoticeSender）
 *  - `injectToSecretary(sessionId,text)`（可选兜底）
 *  - `trace(msg)`
 */
import { effectiveChainOwnerOf } from './chain-authority.js'
import { listFollowups, triageSummary } from './chain-followups.js'
// 早期版本 C11：链完成报告写 per-ticket 各环总管（不只旧 managerSessionId）。
import { managerRingsLineOf, managerRingsSummaryOf } from './manager-rotation.js'
// 早期版本 / 0.6.37 环2：完成报告终态口径 = 六态 + 终态等价 needs_you。
import { durationText, fromChainStatus, isConvertedToChainTicket, isReviewPending, isTerminalEquivalentTicket, normalizeTicket, TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS, TERMINAL_STATUSES, toMs } from './status-normalize.js'
// 早期版本 R4-B1：SECREPORT 目标收敛到 notification-address 单一解析（审计四字段单点构造）。
import { notificationTraceAuditOf } from './notification-address.js'

// ---------------------------------------------------------------------------
// 早期版本 / F9-E E1：
// **补漏上报（gap report）schema**（替代 followups 的「上报漏斗」报告面）。
//
// 漏斗：worker `superagent_report` 带 `suggestions[]`（**必带证据**：file:line / sha256 / 复现）→
//       host 校验（无证据拒收并留痕 `ticket.result.suggestionsRejected`，不入账）
//       → 链/工单终态报告新增结构化「补漏上报」段（问题/证据/影响/建议修法/优先级/域）
//       → lead 审核后按 scope item/下一批加批（总管裁定提示词属 F9-E E2）。
// 边界：⛔ 不写 followups、不建账、⛔ 不新增 state 顶层键/settings 键（建议行只进 `ticket.result`）；
// 旧 state 的 followups 读路径逐字保留（dual-read 兼容 ≥1 批）。
// ---------------------------------------------------------------------------

/** 补漏上报字段上限（与建议行 schema 一致；⛔ 不新增 settings 键，模块常量）。 */
export const GAP_REPORT_LIMITS = Object.freeze({
  problem: 500,
  evidenceItem: 300,
  evidenceCount: 8,
  impact: 300,
  fix: 500,
  domain: 60,
  note: 300,
  rows: 50,
  perReport: 20,
  rejected: 20,
})

/** 补漏上报优先级词表（可选字段；其它值忽略不伪造）。 */
export const GAP_REPORT_PRIORITIES = Object.freeze(['P0', 'P1', 'P2'])

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 字段级严格截断（结果长度 ≤ max，含省略号；schema 字段「≤N 字」用）。 */
const clipTo = (value, max) => {
  const text = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}

/** 证据 file:line（如 `plugin/host/x.js:12` / `x.js:12-20`）。 */
const GAP_EVIDENCE_FILE_LINE = /(?:^|[\s（(【\[「])(?:[A-Za-z]:)?[^\s:：，,；;）)】\]」]+:\d+(?:-\d+)?(?=$|[\s）)】\]」，,；;、])/
/** 证据 sha（7–64 位十六进制；sha256 前缀/全文均可）。 */
const GAP_EVIDENCE_SHA = /(?:^|[^0-9a-f])[0-9a-f]{7,64}(?=$|[^0-9a-f])/i
/** 证据复现（`复现：…` / `repro: …` / 命令式如 `node …`）。 */
const GAP_EVIDENCE_REPRO = /^(?:(?:复现|重现|repro(?:duce|duction)?|cmd|command|命令|步骤)\s*[:：]|(?:node|npm|pnpm|yarn|npx|pwsh|powershell|git|bash|sh|python|pytest)\b)/i

/**
 * 证据类型判定（纯函数，永不抛）：`file-line` | `sha` | `repro` | `''`（不满足必带证据口径）。
 * @param {unknown} text
 * @returns {'file-line'|'sha'|'repro'|''}
 */
export function gapEvidenceKindOf(text) {
  if (typeof text !== 'string') return ''
  const value = text.trim()
  if (value === '') return ''
  if (GAP_EVIDENCE_FILE_LINE.test(value)) return 'file-line'
  if (GAP_EVIDENCE_SHA.test(value)) return 'sha'
  if (GAP_EVIDENCE_REPRO.test(value)) return 'repro'
  return ''
}

/** 优先级归一（只接受 P0/P1/P2；大小写不敏感；其它 ⇒ ''，不伪造）。 */
function normalizeGapPriority(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().toUpperCase()
  return GAP_REPORT_PRIORITIES.includes(text) ? text : ''
}

/**
 * 单条 worker 建议归一/校验（纯函数，永不抛）。
 * 必填：`problem`（问题）+ `evidence[]`（≥1 条 file:line / sha / 复现）；缺证据 ⇒ 拒收。
 * 可选：`impact`（影响）/`fix`（建议修法）/`priority`（P0–P2）/`domain`（域）。
 *
 * @param {unknown} raw
 * @param {number} [index]
 * @returns {{ok:true, row:object} | {ok:false, reason:string, problem:string}}
 */
export function normalizeReportSuggestion(raw, index = 0) {
  try {
    if (!isRecord(raw)) return { ok: false, reason: 'not-object', problem: '' }
    const problem = textOf(raw.problem, raw.issue, raw.title)
    if (problem === '') return { ok: false, reason: 'missing-problem', problem: '' }
    const evidenceRaw = Array.isArray(raw.evidence) ? raw.evidence : (typeof raw.evidence === 'string' ? [raw.evidence] : [])
    const evidence = []
    let dropped = 0
    for (const item of evidenceRaw) {
      if (typeof item !== 'string' || item.trim() === '') { dropped += 1; continue }
      const text = item.trim()
      if (text.length > GAP_REPORT_LIMITS.evidenceItem || gapEvidenceKindOf(text) === '') { dropped += 1; continue }
      if (!evidence.includes(text)) evidence.push(text)
      if (evidence.length >= GAP_REPORT_LIMITS.evidenceCount) break
    }
    if (evidence.length === 0) {
      return { ok: false, reason: evidenceRaw.length === 0 ? 'missing-evidence' : 'evidence-not-verifiable', problem }
    }
    const row = { problem: clipTo(problem, GAP_REPORT_LIMITS.problem), evidence }
    const impact = textOf(raw.impact)
    if (impact !== '') row.impact = clipTo(impact, GAP_REPORT_LIMITS.impact)
    const fix = textOf(raw.fix, raw.suggestedFix, raw.suggestion)
    if (fix !== '') row.fix = clipTo(fix, GAP_REPORT_LIMITS.fix)
    const priority = normalizeGapPriority(raw.priority)
    if (priority !== '') row.priority = priority
    const domain = textOf(raw.domain)
    if (domain !== '') row.domain = clipTo(domain, GAP_REPORT_LIMITS.domain)
    return { ok: true, row, index, dropped }
  } catch {
    return { ok: false, reason: 'invalid', problem: '' }
  }
}

/**
 * worker 报告 `suggestions[]` 归一（host 落账前唯一校验入口；无证据 ⇒ 拒收）。
 *
 * @param {unknown} raw report.suggestions
 * @returns {{provided:boolean, accepted:object[], rejected:Array<{index:number, reason:string, problem?:string}>}}
 */
export function normalizeReportSuggestions(raw) {
  const accepted = []
  const rejected = []
  if (raw === undefined || raw === null) return { provided: false, accepted, rejected }
  if (!Array.isArray(raw)) return { provided: true, accepted, rejected: [{ index: -1, reason: 'not-array' }] }
  for (let index = 0; index < raw.length; index += 1) {
    if (accepted.length >= GAP_REPORT_LIMITS.perReport) {
      rejected.push({ index, reason: 'over-limit' })
      continue
    }
    const normalized = normalizeReportSuggestion(raw[index], index)
    if (normalized.ok === true) accepted.push(normalized.row)
    else {
      rejected.push({
        index,
        reason: normalized.reason,
        ...(normalized.problem === '' ? {} : { problem: clip(normalized.problem, 120) }),
      })
    }
  }
  return { provided: true, accepted, rejected: rejected.slice(0, GAP_REPORT_LIMITS.rejected) }
}

/**
 * 来源票证据路径归一（纯函数；⛔ 不编造）：
 * 读契约字段 `ticket.evidence`（`{path,sha256,bytes}`）∪ 报告字段 `ticket.result.evidence`（字符串/对象），
 * 按 path 去重保序。E1 起从 index.js 迁入（单一来源；index 保留再导出以兼容旧 import）。
 *
 * @param {object} ticket
 * @returns {string[]}
 */
export function evidencePathsOfTicket(ticket) {
  const out = []
  const push = (item) => {
    const path = typeof item === 'string'
      ? item.trim()
      : (isRecord(item) && typeof item.path === 'string' ? item.path.trim() : '')
    if (path !== '' && !out.includes(path)) out.push(path)
  }
  const collect = (value) => { if (Array.isArray(value)) for (const item of value) push(item) }
  try {
    collect(ticket?.result?.evidence)
    collect(ticket?.evidence)
  } catch { /* 脏输入 ⇒ 已收集部分 */ }
  return out
}

/** 审阅 gap 的显式证据（字符串/数组）；无 ⇒ 从来源票证据路径继承（可回溯，不编造）。 */
function reviewGapEvidenceOf(item, ticket) {
  const raw = isRecord(item) ? item.evidence : undefined
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.trim() !== '' ? [raw] : [])
  const out = []
  for (const entry of list) {
    if (typeof entry !== 'string' || entry.trim() === '') continue
    const text = entry.trim()
    if (text.length > GAP_REPORT_LIMITS.evidenceItem) continue
    if (!out.includes(text)) out.push(text)
    if (out.length >= GAP_REPORT_LIMITS.evidenceCount) break
  }
  if (out.length > 0) return out
  for (const path of evidencePathsOfTicket(ticket)) {
    out.push(path.length > GAP_REPORT_LIMITS.evidenceItem ? `${path.slice(0, GAP_REPORT_LIMITS.evidenceItem - 1)}…` : path)
    if (out.length >= GAP_REPORT_LIMITS.evidenceCount) break
  }
  return out
}

/** 补漏上报裁定标记（只记 accepted 上报；rejected 仅计数不建驳回池——理由在审阅意见里）。 */
export const GAP_REPORT_DECISIONS = Object.freeze(['accepted', 'rejected'])

/** 问题文本归一（去重/裁定匹配键；trim/lower/空白折叠）。 */
function gapProblemKeyOf(text) {
  return typeof text === 'string' ? text.trim().toLowerCase().replace(/\s+/g, ' ') : ''
}

/** 总管审阅裁定为 accepted 的 gap 项（`verdict=gap & handling=followup`；F9-E E2 起唯一落账通道）。 */
function reviewAcceptedGapItemsOf(ticket) {
  const compliance = Array.isArray(ticket?.review?.compliance) ? ticket.review.compliance : []
  return compliance.filter((item) => isRecord(item) && item.verdict === 'gap' && item.handling === 'followup')
}

/** 总管审阅裁定为 rejected/本次必须修的 gap 项（`gap+blocked` ⇒ 不进补漏上报清单）。 */
function reviewBlockedGapItemsOf(ticket) {
  const compliance = Array.isArray(ticket?.review?.compliance) ? ticket.review.compliance : []
  return compliance.filter((item) => isRecord(item) && item.verdict === 'gap' && item.handling === 'blocked')
}

/** 本票是否已有总管审阅裁定（有 compliance 或 review.state 已定 ⇒ 必须显式接受才入清单）。 */
function hasReviewDecisionOf(ticket) {
  const review = ticket?.review
  if (!isRecord(review)) return false
  if (Array.isArray(review.compliance)) return true
  return review.state === 'approved' || review.state === 'rejected'
}

/**
 * worker 建议是否被总管裁定接受：按问题文本匹配 review 的 gap+followup 项（trim/lower；
 * 完全相同或较长一方包含较短且较短/较长 ≥ 0.6 视为同一条）。无匹配 ⇒ 未接受。
 */
function suggestionAcceptedByReviewOf(problem, acceptedItems) {
  const key = gapProblemKeyOf(problem)
  if (key === '' || !Array.isArray(acceptedItems) || acceptedItems.length === 0) return undefined
  for (const item of acceptedItems) {
    const itemKey = gapProblemKeyOf(item.item)
    if (itemKey === '') continue
    if (itemKey === key) return item
    const min = Math.min(itemKey.length, key.length)
    const max = Math.max(itemKey.length, key.length)
    if (max >= 8 && min / max >= 0.6 && (itemKey.includes(key) || key.includes(itemKey))) return item
  }
  return undefined
}

/**
 * 汇总「补漏上报」清单（纯函数，永不抛；读 ticket.result.suggestions + ticket.review.compliance gap+followup）。
 *
 * （lead 裁定，早期）：**只记 accepted 上报** —— 每行带 `accepted:true` /
 * `decision:'accepted'` / `acceptedBy`（`review`=总管审阅裁定 / `host-validation`=票无审阅裁定时的
 * host 证据校验兜底）；`rejected` 仅计数（host 无证据拒收 / 审阅 gap+blocked / 审阅未接受），
 * ⛔ 不建驳回池（驳回理由在审阅意见里，设计卡 §5.6 口径）。
 *
 * 去重：同问题文本（trim/lower）合并为一行，合并来源票/证据；字段取首个非空（不覆盖已有值）。
 * ⛔ 不读/不写 followups。
 *
 * @param {{ticket?:object, chain?:object, tickets?:object[]}} input
 * @returns {{count:number, counts:{accepted:number, rejected:number, workerSuggestion:number, reviewGap:number,
 *   rejectedBy:{hostEvidence:number, reviewBlocked:number, noReview:number}}, rows:object[], truncated:boolean}}
 */
export function gapReportOf(input = {}) {
  const i = isRecord(input) ? input : {}
  const chain = isRecord(i.chain) ? i.chain : undefined
  const singleTicket = isRecord(i.ticket) ? i.ticket : undefined
  const allTickets = Array.isArray(i.tickets) ? i.tickets.filter(isRecord) : []
  let tickets = []
  if (chain !== undefined) {
    const ids = new Set(Array.isArray(chain.ticketIds) ? chain.ticketIds.filter((id) => typeof id === 'string') : [])
    tickets = allTickets.filter((ticket) => (typeof ticket.chainId === 'string' && ticket.chainId === chain.id) || (typeof ticket.id === 'string' && ids.has(ticket.id)))
    // 顶层票终态报告（有链但本票是父单）⇒ 本票建议也要上报（不被链 ticketIds 过滤掉）。
    if (singleTicket !== undefined && !tickets.includes(singleTicket)) tickets.push(singleTicket)
  } else if (singleTicket !== undefined) {
    tickets = [singleTicket]
  } else {
    tickets = allTickets
  }
  const rows = new Map()
  const counts = {
    accepted: 0,
    rejected: 0,
    workerSuggestion: 0,
    reviewGap: 0,
    rejectedBy: { hostEvidence: 0, reviewBlocked: 0, noReview: 0 },
  }
  const merge = (row) => {
    const key = row.problem.trim().toLowerCase()
    const existing = rows.get(key)
    if (existing === undefined) {
      rows.set(key, { ...row, sources: [...row.sources] })
      return
    }
    for (const source of row.sources) {
      if (!existing.sources.some((item) => item.kind === source.kind && item.ticketId === source.ticketId)) existing.sources.push(source)
    }
    for (const evidence of row.evidence) if (!existing.evidence.includes(evidence)) existing.evidence.push(evidence)
    for (const field of ['impact', 'fix', 'priority', 'domain', 'note']) {
      if (existing[field] === undefined && row[field] !== undefined) existing[field] = row[field]
    }
    // 同一问题既来自 worker 建议又来自审阅裁定 ⇒ acceptedBy 归最高来源（review）。
    if (row.acceptedBy === 'review') existing.acceptedBy = 'review'
  }
  for (const ticket of tickets) {
    const ticketId = textOf(ticket.id) || null
    const acceptedReview = reviewAcceptedGapItemsOf(ticket)
    const blockedReview = reviewBlockedGapItemsOf(ticket)
    const hasReviewDecision = hasReviewDecisionOf(ticket)
    // ① host 无证据拒收留痕（E1 已落 ticket.result.suggestionsRejected）⇒ 只计数，不进清单。
    const hostRejected = Array.isArray(ticket.result?.suggestionsRejected) ? ticket.result.suggestionsRejected.filter(isRecord) : []
    counts.rejected += hostRejected.length
    counts.rejectedBy.hostEvidence += hostRejected.length
    // ② 审阅 gap+blocked（本次必须修）⇒ 不进清单。
    counts.rejected += blockedReview.length
    counts.rejectedBy.reviewBlocked += blockedReview.length
    // ③ worker suggestions：有审阅裁定的票必须被 compliance 显式接受；无审阅裁定的票按 host 证据校验接受。
    const normalized = normalizeReportSuggestions(ticket.result?.suggestions)
    for (const row of normalized.accepted) {
      const matched = suggestionAcceptedByReviewOf(row.problem, acceptedReview)
      if (matched === undefined && hasReviewDecision) {
        counts.rejected += 1
        counts.rejectedBy.noReview += 1
        continue
      }
      counts.workerSuggestion += 1
      merge({
        ...row,
        accepted: true,
        decision: 'accepted',
        acceptedBy: matched === undefined ? 'host-validation' : 'review',
        sources: [{ kind: 'worker-suggestion', ticketId }],
      })
    }
    // ④ 审阅裁定 accepted 的 gap+followup 项（总管唯一裁判的落账面）。
    for (const item of acceptedReview) {
      const problem = textOf(item.item)
      if (problem === '') continue
      counts.reviewGap += 1
      const row = {
        problem: clipTo(problem, GAP_REPORT_LIMITS.problem),
        evidence: reviewGapEvidenceOf(item, ticket),
        accepted: true,
        decision: 'accepted',
        acceptedBy: 'review',
        sources: [{ kind: 'review-gap', ticketId }],
      }
      const impact = textOf(item.impact)
      if (impact !== '') row.impact = clipTo(impact, GAP_REPORT_LIMITS.impact)
      const fix = textOf(item.fix)
      if (fix !== '') row.fix = clipTo(fix, GAP_REPORT_LIMITS.fix)
      const priority = normalizeGapPriority(item.priority)
      if (priority !== '') row.priority = priority
      const domain = textOf(item.domain)
      if (domain !== '') row.domain = clipTo(domain, GAP_REPORT_LIMITS.domain)
      const note = textOf(item.note)
      if (note !== '') row.note = clipTo(note, GAP_REPORT_LIMITS.note)
      merge(row)
    }
  }
  const all = [...rows.values()]
  counts.accepted = all.length
  return {
    count: all.length,
    counts,
    rows: all.slice(0, GAP_REPORT_LIMITS.rows),
    truncated: all.length > GAP_REPORT_LIMITS.rows,
  }
}

/** 渲染「补漏上报」段（报告文本；空清单也输出稳定段；：只列 accepted，rejected 仅计数）。 */
function renderGapReport(report) {
  const gap = isRecord(report?.gapReport) ? report.gapReport : { count: 0, counts: {}, rows: [] }
  const rows = Array.isArray(gap.rows) ? gap.rows.filter(isRecord) : []
  const rejected = Number.isFinite(gap.counts?.rejected) ? gap.counts.rejected : 0
  const rejectedNote = rejected > 0 ? `；另有 ${rejected} 条被驳回（理由见审阅意见，⛔ 不进清单）` : ''
  const lines = ['## ⑩ 补漏上报（总管裁定后交秘书加批）']
  if (rows.length === 0) {
    lines.push(`- 0 条（本轮无经总管裁定 accepted 的补漏上报${rejectedNote}）`)
    return lines
  }
  const workerCount = Number.isFinite(gap.counts?.workerSuggestion) ? gap.counts.workerSuggestion : 0
  const reviewGapCount = Number.isFinite(gap.counts?.reviewGap) ? gap.counts.reviewGap : 0
  const acceptedRounded = rows.every((row) => row.accepted === true) ? 'accepted' : 'accepted（标记见 JSON）'
  lines.push(`- 共 ${scalarOf(gap.count, '0')} 条 ${acceptedRounded}（worker 建议 ${workerCount} / 审阅 gap ${reviewGapCount}${rejectedNote}）；秘书审核后按 scope item 或下一批链环加批；无证据项需补齐后才可加批`)
  const sourceLabel = (source) => `${source.ticketId ?? '?'}（${source.kind === 'worker-suggestion' ? 'worker 建议' : '审阅 gap'}）`
  rows.forEach((row, index) => {
    const meta = [row.priority ? `优先级 ${row.priority}` : '', row.domain ? `域 ${row.domain}` : '', row.acceptedBy === 'host-validation' ? '票无审阅裁定·host 证据校验' : '总管审阅裁定'].filter((item) => item !== '').join('｜')
    lines.push(`${index + 1}. ${meta === '' ? '' : `[${meta}] `}问题：${scalarOf(row.problem)}`)
    const evidence = Array.isArray(row.evidence) ? row.evidence.filter((item) => typeof item === 'string' && item !== '') : []
    lines.push(`   - 证据：${evidence.length > 0 ? evidence.join('；') : '（未提供证据）'}`)
    if (textOf(row.impact) !== '') lines.push(`   - 影响：${row.impact}`)
    if (textOf(row.fix) !== '') lines.push(`   - 建议修法：${row.fix}`)
    if (textOf(row.note) !== '') lines.push(`   - 备注：${row.note}`)
    const sources = Array.isArray(row.sources) ? row.sources.filter(isRecord) : []
    if (sources.length > 0) lines.push(`   - 来源：${sources.map(sourceLabel).join('、')}`)
  })
  if (gap.truncated === true) lines.push(`- （清单超过 ${GAP_REPORT_LIMITS.rows} 条上限已截断；完整见机器可读 JSON）`)
  return lines
}

/** 默认配置（可在 plugin config / cordis patch 里覆盖）。 */
export const DEFAULT_SECRETARY_REPORT_CONFIG = Object.freeze({
  enabled: true,
  // ⛔ 链内中间环工单默认不单独激活秘书（环完成已走 I1→总管审阅；链结束统一报告）。
  reportOnChildTickets: false,
})

/** 归一并校验配置（缺省值不可变；非法值回落默认）。 */
export function normalizeSecretaryReportConfig(raw) {
  const source = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    enabled: source.enabled !== false,
    reportOnChildTickets: source.reportOnChildTickets === true,
  }
}

/**
 * 终态口径（R2 收口；R4 复核；语义零变）：
 *  - 票：`isTerminalEquivalentTicket` **唯一入口**（done/abandoned + needs_you(reason ∈
 *    TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS)）；needs_you 本身是状态、⛔ 不是终态。
 *  - 链：单一来源 `TERMINAL_STATUSES`（done/abandoned；旧 stopped 读归一为 paused）。
 * 早期版本 / F9-C R2：+abandoned（显式废弃＝需求取消）——同属终态，
 * 报告文本按「废弃」标注（⛔ 不写成「完成」；见 renderReport）。
 * R4（T-20261205-656）：原 `TERMINAL_TICKET_STATUSES`（含**全部** needs_you）副本已删除——
 * `shouldReportTicket` 只认唯一入口，避免把 review-pending/user-question 等未结束 needs_you 当完成。
 */
const TERMINAL_CHAIN_STATUSES = TERMINAL_STATUSES

function textOf(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

function scalarOf(value, fallback = '（未提供）') {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(value)
}

function clip(value, max = 400) {
  const text = typeof value === 'string' ? value : (value === undefined || value === null ? '' : String(value))
  return text.length <= max ? text : `${text.slice(0, max)}…`
}


function isoOf(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value))) return new Date(Date.parse(value)).toISOString()
  }
  return undefined
}

/** 幂等键：`SECREPORT:<对象 id>:<终态时刻>`（同一终态只发一次）。 */
export function secretaryReportKey({ objectType, id, endedAt } = {}) {
  const objectId = textOf(id) || (objectType === 'chain' ? 'C-?' : 'T-?')
  const at = textOf(endedAt) || 'unknown'
  return `SECREPORT:${objectId}:${at}`
}

/**
 * 工单是否顶层（chainId 为空，或 route=manager 的排链父单）。
 *
 * 早期环4：**已转化为链的排链父单不算完成报告对象**
 * （父单职责=建链，交接完成即 done；链终态 I5 报告为准）。旧账本父单读视图已派生 `convertedToChain`
 * ⇒ 同一判据可过滤，⛔ 不单独为父单发报告。
 */
export function isTopLevelTicket(ticket) {
  if (ticket === null || typeof ticket !== 'object') return false
  if (isConvertedToChainTicket(ticket)) return false
  const chainId = typeof ticket.chainId === 'string' ? ticket.chainId.trim() : ''
  if (chainId === '') return true
  return ticket.route === 'manager'
}

/** 工单终态是否需要发完成报告（含配置开关）。 */
export function shouldReportTicket({ ticket, config } = {}) {
  const resolved = normalizeSecretaryReportConfig(config)
  if (resolved.enabled !== true) return false
  if (ticket === null || typeof ticket !== 'object') return false
  // 终态判定：done/abandoned 或 needs_you 终态等价（旧 failed/interrupted/blocked_memory 读时归一化为 needs_you）；
  // review-pending / user-question 等仍在流水线中的 needs_you 不发完成报告。
  if (!isTerminalEquivalentTicket(ticket)) return false
  if (isTopLevelTicket(ticket)) return true
  // 链内中间环工单：只有在显式打开 reportOnChildTickets 时才报。
  return resolved.reportOnChildTickets === true
}

/** 链终态是否需要发完成报告（含配置开关）。 */
export function shouldReportChain({ chain, config } = {}) {
  const resolved = normalizeSecretaryReportConfig(config)
  if (resolved.enabled !== true) return false
  if (chain === null || typeof chain !== 'object') return false
  return TERMINAL_CHAIN_STATUSES.includes(fromChainStatus(chain)) && typeof chain.id === 'string' && chain.id !== ''
}

/** 取链的终态时刻（幂等键用；缺失回落 updatedAt/cleanup.at）。 */
function endedAtOf(chain, nowIso = new Date().toISOString()) {
  return isoOf(chain?.endedAt, chain?.cleanup?.at, chain?.updatedAt, nowIso) ?? nowIso
}

/** 工单时间线 + 超时。 */
function timelineOf(ticket) {
  const created = isoOf(ticket?.createdAt, ticket?.startedAt)
  const started = isoOf(ticket?.startedAt, ticket?.createdAt)
  const ended = isoOf(ticket?.endedAt, ticket?.updatedAt)
  const durationMs = ended !== undefined && created !== undefined
    ? Math.max(0, toMs(ended) - toMs(created))
    : undefined
  return {
    createdAt: created ?? null,
    startedAt: started ?? null,
    endedAt: ended ?? null,
    durationMs: Number.isFinite(durationMs) ? durationMs : null,
    duration: durationText(durationMs),
  }
}

/** 审阅摘要（review.state + compliance met/gap 计数）。 */
function reviewOf(ticket) {
  const review = ticket?.review
  if (review === null || typeof review !== 'object') return null
  const compliance = Array.isArray(review.compliance) ? review.compliance : []
  let met = 0
  let gap = 0
  for (const row of compliance) {
    if (row === null || typeof row !== 'object') continue
    if (row.met === true || row.status === 'met') met += 1
    else if (row.met === false || row.status === 'gap' || typeof row.gap === 'string') gap += 1
  }
  return {
    state: typeof review.state === 'string' ? review.state : null,
    decidedAt: isoOf(review.decidedAt) ?? null,
    note: typeof review.note === 'string' ? clip(review.note, 300) : null,
    rejectCount: Number.isInteger(review.rejectCount) ? review.rejectCount : 0,
    compliance: compliance.length === 0 ? null : { total: compliance.length, met, gap },
  }
}

/** 链环摘要（每环工单 id/状态/标题）。 */
function roundsOf(chain, tickets) {
  const ticketIds = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
  const byId = new Map()
  for (const row of Array.isArray(tickets) ? tickets : []) {
    if (row !== null && typeof row === 'object' && typeof row.id === 'string') byId.set(row.id, row)
  }
  return ticketIds.map((id) => {
    const row = byId.get(id)
    return {
      id,
      status: row !== undefined && typeof row.status === 'string' ? row.status : 'unknown',
      title: row !== undefined && typeof row.title === 'string' ? clip(row.title, 120) : null,
    }
  })
}

/**
 * 单票已记录的 evidence/tests 计数（只读；**只聚合已记录，不造数**）。
 * evidence：`ticket.evidence[]` + `ticket.result.evidence[]`（与 report.js evidenceCount 同口径）；
 * tests：`ticket.result.tests[]`（门禁/审阅写入的测试证据）。
 * @param {object} ticket
 * @returns {{evidence:number, tests:number}}
 */
function artifactCountsOfTicket(ticket) {
  const row = ticket !== null && typeof ticket === 'object' ? ticket : {}
  const evidenceDirect = Array.isArray(row.evidence) ? row.evidence.length : 0
  const evidenceFromResult = Array.isArray(row.result?.evidence) ? row.result.evidence.length : 0
  const tests = Array.isArray(row.result?.tests) ? row.result.tests.length : 0
  return { evidence: evidenceDirect + evidenceFromResult, tests }
}

/**
 * 早期版本 / 0.6.35 Ring1 B2
 * 把链内**子票**已记录的 tests/evidence 聚合为计数。
 *
 * 判据：
 *  - 只聚合链 `ticketIds` 里**除本票外**的票（先按 chain.ticketIds，再补 chainId===chain.id 的票；按 id 去重）；
 *  - 只计已记录（`artifactCountsOfTicket`），缺失/非数组 ⇒ 0（不造数）；
 *  - 同一票不会重复计入（id 去重 + 排除本票）。
 *
 * @param {{ticket?:object, chain?:object, tickets?:object[]}} input
 * @returns {{evidence:number, tests:number, tickets:number, rows:Array<{id:string, evidence:number, tests:number}>}}
 */
export function aggregateChildArtifacts(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const ticket = i.ticket !== null && typeof i.ticket === 'object' ? i.ticket : {}
  const chain = i.chain !== null && typeof i.chain === 'object' ? i.chain : undefined
  const ticketList = Array.isArray(i.tickets) ? i.tickets.filter((row) => row !== null && typeof row === 'object') : []
  const ownId = typeof ticket.id === 'string' ? ticket.id : ''
  const chainId = typeof chain?.id === 'string' ? chain.id : (typeof ticket.chainId === 'string' ? ticket.chainId : '')
  const byId = new Map()
  for (const row of ticketList) {
    if (typeof row.id === 'string' && row.id !== '') byId.set(row.id, row)
  }
  const childIds = []
  const seen = new Set()
  const pushId = (id) => {
    if (typeof id !== 'string' || id === '' || id === ownId || seen.has(id)) return
    seen.add(id)
    childIds.push(id)
  }
  for (const id of Array.isArray(chain?.ticketIds) ? chain.ticketIds : []) pushId(id)
  if (chainId !== '') {
    for (const row of ticketList) {
      if (typeof row.chainId === 'string' && row.chainId === chainId) pushId(row.id)
    }
  }
  const rows = []
  let evidence = 0
  let tests = 0
  for (const id of childIds) {
    const row = byId.get(id)
    if (row === undefined) continue // 账本里缺票 ⇒ 不计（不造数）
    const counts = artifactCountsOfTicket(row)
    if (counts.evidence === 0 && counts.tests === 0) continue
    rows.push({ id, ...counts })
    evidence += counts.evidence
    tests += counts.tests
  }
  return { evidence, tests, tickets: rows.length, rows }
}

/** cleanup 摘要（compressed + followup triage 计数）。 */
function cleanupOf(chain) {
  const cleanup = chain?.cleanup
  if (cleanup === null || typeof cleanup !== 'object') return null
  const triage = cleanup.followupTriage !== null && typeof cleanup.followupTriage === 'object'
    ? cleanup.followupTriage
    : (() => {
      try {
        return triageSummary(chain)
      } catch {
        return {}
      }
    })()
  return {
    compressed: textOf(cleanup.compressed) || (cleanup.promptSent === true ? 'requested' : null),
    promptSent: cleanup.promptSent === true,
    mode: textOf(cleanup.mode) || null,
    at: isoOf(cleanup.at) ?? null,
    triage: {
      done: Number.isFinite(triage?.done) ? triage.done : 0,
      scheduled: Number.isFinite(triage?.scheduled) ? triage.scheduled : 0,
      escalated: Number.isFinite(triage?.escalated) ? triage.escalated : 0,
      untriaged: Number.isFinite(triage?.untriaged) ? triage.untriaged : 0,
    },
  }
}

/** 未决项（needsUser / escalated）+ 未 triage 警告。 */
function pendingOf(chain) {
  if (chain === null || typeof chain !== 'object') return { needsUser: [], escalated: [], untriaged: 0, warning: null }
  let rows = []
  try {
    rows = listFollowups(chain, { limit: 200 })
  } catch {
    rows = []
  }
  let counts = {}
  const cleanupTriage = chain?.cleanup?.followupTriage
  if (cleanupTriage !== null && typeof cleanupTriage === 'object' && Number.isFinite(cleanupTriage.untriaged)) {
    counts = cleanupTriage
  } else {
    try {
      counts = triageSummary(chain) ?? {}
    } catch {
      counts = {}
    }
  }
  const needsUser = []
  const escalated = []
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row === null || typeof row !== 'object') continue
    const item = {
      id: typeof row.id === 'string' ? row.id : null,
      content: clip(row.content, 200),
      kind: typeof row.kind === 'string' ? row.kind : null,
      status: typeof row.status === 'string' ? row.status : null,
    }
    if (row.needsUser === true || row.disposition === 'escalated' || row.kind === '风险' && row.status !== 'done') escalated.push(item)
    else if (row.status === 'pending' || row.status === 'scheduled') needsUser.push(item)
  }
  const untriaged = Number.isFinite(counts.untriaged) ? counts.untriaged : 0
  return {
    needsUser,
    escalated,
    untriaged,
    warning: untriaged > 0 ? `还有 ${untriaged} 条 followup 未 triage（总管待补充）` : null,
  }
}

/** 生成下一步建议（由数据推导；早期环2 六态口径）。 */
function nextStepsOf({ objectType, status, needsYouReason, pending, review, chain, gapReport }) {
  const steps = []
  // R4：失败族 reason 单一来源 = status-normalize#TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS（⛔ 字面量副本）。
  const failedFamily = status === 'needs_you' && TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.includes(needsYouReason)
  if (objectType === 'chain') {
    if (status === 'done') steps.push('请秘书终审并交付用户（按七段：结果/已实现/未实现/推断/判断过程/遗留/验证清单）')
    else if (status === 'abandoned') steps.push('链已废弃（需求取消/放弃）：请秘书确认用户意图，汇总已产出并说明放弃原因')
    else if (status === 'paused') steps.push('链处于暂停（可恢复）：要继续用 chain_start / superagent_resume；要收口用 chain_abandon')
    else steps.push('链结束于待处理状态：请秘书核对 needs_you 原因/已试过什么/选项/推荐，必要时请用户拍板')
    if (chain?.reviewPending === true) steps.push('先处理待审工单的审阅结论，再交付用户')
  } else if (status === 'done') {
    steps.push('请秘书终审核对 evidence/summary 后交付用户（无需再等链）')
  } else if (failedFamily) {
    steps.push('请秘书确认失败原因与是否需要用户决策（重试/收窄/放弃）')
  } else {
    steps.push('工单被停止：请秘书确认用户意图并说明已产出/未产出')
  }
  if (review !== null && review.state === 'rejected') steps.push('审阅曾打回：交付时说明打回原因与最终修复情况')
  if (pending.escalated.length > 0) steps.push(`待你裁定 ${pending.escalated.length} 条：交付时单列「待你裁定」（是/否/选项）`)
  else if (pending.needsUser.length > 0) steps.push(`未决 ${pending.needsUser.length} 条：交付时单列说明`)
  if (pending.warning !== null) steps.push(pending.warning)
  // 早期版本 / F9-E E1：补漏上报清单存在 ⇒ lead 审核加批（总管裁定；无证据不入清单）。
  if (isRecord(gapReport) && Number.isFinite(gapReport.count) && gapReport.count > 0) {
    steps.push(`请秘书审核「补漏上报」清单（${gapReport.count} 条）并按 scope item/下一批加批（无证据项需补证据；驳回理由写审阅意见）`)
  }
  return steps
}

/**
 * 顶层工单完成报告（机器可读 + 人可读）。
 * @param {{ticket:object, chain?:object, tickets?:object[], followups?:object[], now?:Date|string, endedAt?:string}} input
 */
export function buildTicketReport(input = {}) {
  const ticket = input.ticket !== null && typeof input.ticket === 'object' ? input.ticket : {}
  const ticketView = normalizeTicket(ticket)
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : undefined
  const nowIso = isoOf(typeof input.now === 'string' ? input.now : input.now instanceof Date ? input.now.toISOString() : undefined) ?? new Date().toISOString()
  const timeline = timelineOf(ticket)
  const endedAt = isoOf(input.endedAt, timeline.endedAt, ticket.updatedAt, nowIso) ?? nowIso
  const pending = pendingOf(chain)
  // 早期版本 B2：顶层 manager 票/链父单完成 ⇒ 聚合链内子票已记录的 tests/evidence 计数（不造数）。
  const childArtifacts = aggregateChildArtifacts({ ticket, chain, tickets: input.tickets })
  const report = {
    kind: 'completion-report',
    objectType: 'ticket',
    id: typeof ticket.id === 'string' ? ticket.id : 'T-?',
    title: typeof ticket.title === 'string' ? ticket.title : null,
    status: typeof ticketView.status === 'string' ? ticketView.status : 'unknown',
    needsYouReason: typeof ticketView.needsYouReason === 'string' ? ticketView.needsYouReason : null,
    route: typeof ticket.route === 'string' ? ticket.route : null,
    chainId: typeof ticket.chainId === 'string' ? ticket.chainId : (chain?.id ?? null),
    endedAt,
    key: null,
    generatedAt: nowIso,
    timeline,
    attempts: Array.isArray(ticket.attempts) ? ticket.attempts.length : 0,
    result: {
      summary: clip(ticket.result?.summary, 400) || null,
      evidence: Array.isArray(ticket.evidence) ? ticket.evidence.length : 0,
      tests: Array.isArray(ticket.result?.tests) ? ticket.result.tests.length : 0,
      error: clip(ticket.error, 300) || null,
      // 早期版本 B2：本票自身计数 + 链内子票聚合计数（只聚合已记录；无链/无子票 ⇒ 0）。
      own: artifactCountsOfTicket(ticket),
      childAggregate: childArtifacts,
      evidenceTotal: artifactCountsOfTicket(ticket).evidence + childArtifacts.evidence,
      testsTotal: artifactCountsOfTicket(ticket).tests + childArtifacts.tests,
    },
    review: reviewOf(ticket),
    chain: chain === undefined
      ? null
      : {
        id: typeof chain.id === 'string' ? chain.id : null,
        status: fromChainStatus(chain),
        cursor: Number.isInteger(chain.cursor) ? chain.cursor : 0,
        ticketCount: Array.isArray(chain.ticketIds) ? chain.ticketIds.length : 0,
        rounds: roundsOf(chain, input.tickets),
        cleanup: cleanupOf(chain),
        reviewPending: isReviewPending(ticket),
      },
    pending,
  }
  report.key = secretaryReportKey({ objectType: 'ticket', id: report.id, endedAt })
  // 早期版本 / F9-E E1：工单终态报告补漏上报段（worker suggestions + 审阅 gap+followup；只读聚合）。
  report.gapReport = gapReportOf({ ticket, chain, tickets: input.tickets })
  report.nextSteps = nextStepsOf({ objectType: 'ticket', status: report.status, needsYouReason: report.needsYouReason, pending, review: report.review, chain: report.chain, gapReport: report.gapReport })
  return report
}

/**
 * 链完成报告（机器可读 + 人可读）；链终态统一由 I5 秘书注入送达（与 I5 合并去重）。
 *
 * 早期版本 / 0.6.50 R3：可选 `nextBatchBlock` /
 * `nextBatchCandidates` 入参 = 链终态「下一步候选（只读）」块（与 D2b-3 落账同一纯函数来源）；
 * 报告渲染在 ⑧ 之后追加 ⑨ 段（只读展示，⛔ 不执行动作）。
 *
 * @param {{chain:object, tickets?:object[], followups?:object[], now?:Date|string, endedAt?:string,
 *   nextBatchBlock?:string, nextBatchCandidates?:object}} input
 */
export function buildChainReport(input = {}) {
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const nowIso = isoOf(typeof input.now === 'string' ? input.now : input.now instanceof Date ? input.now.toISOString() : undefined) ?? new Date().toISOString()
  const endedAt = endedAtOf(chain, nowIso)
  const pending = pendingOf(chain)
  const rounds = roundsOf(chain, input.tickets)
  // 早期版本 B2：链终态报告同样给出子票 tests/evidence 聚合计数（只聚合已记录；不看本票）。
  const chainArtifacts = aggregateChildArtifacts({ ticket: {}, chain, tickets: input.tickets })
  const created = isoOf(chain.createdAt)
  const durationMs = created !== undefined ? Math.max(0, toMs(endedAt) - toMs(created)) : undefined
  // 早期版本 C11：per-ticket 链的总管是**各环总管列表**，报告不得只写旧 chain.managerSessionId。
  const managerRings = managerRingsSummaryOf(chain)
  const report = {
    kind: 'completion-report',
    objectType: 'chain',
    id: typeof chain.id === 'string' ? chain.id : 'C-?',
    title: typeof chain.title === 'string' ? chain.title : null,
    status: fromChainStatus(chain),
    managerSessionId: typeof chain.managerSessionId === 'string' ? chain.managerSessionId : null,
    // 早期版本 C11：环总管列表（per-ticket 时 rings ≥1；single 模式为单条兼容行）。
    managerRotationMode: managerRings.mode,
    managerRings: managerRings.rings,
    currentManagerSessionId: managerRings.currentManagerSessionId || null,
    managerRingsLine: managerRingsLineOf(chain),
    endedAt,
    key: null,
    generatedAt: nowIso,
    timeline: {
      createdAt: created ?? null,
      startedAt: isoOf(chain.startedAt, chain.createdAt) ?? null,
      endedAt,
      durationMs: Number.isFinite(durationMs) ? durationMs : null,
      duration: durationText(durationMs),
    },
    cursor: Number.isInteger(chain.cursor) ? chain.cursor : 0,
    ticketCount: rounds.length,
    rounds,
    // 早期版本 B2：链内各票已记录的 tests/evidence 聚合（顶层 manager 票完成报告不再 tests=0/evidence=0）。
    artifacts: chainArtifacts,
    cleanup: cleanupOf(chain),
    pending,
  }
  report.key = secretaryReportKey({ objectType: 'chain', id: report.id, endedAt })
  // 早期版本 / F9-E E1：链终态报告补漏上报段（worker suggestions + 审阅 gap+followup；只读聚合）。
  report.gapReport = gapReportOf({ chain, tickets: input.tickets })
  report.nextSteps = nextStepsOf({ objectType: 'chain', status: report.status, needsYouReason: report.needsYouReason, pending, review: null, chain: report, gapReport: report.gapReport })
  // 早期版本 R3 D2：链终态「下一步候选」只读块（I5 文本/JSON 均可见；缺失 ⇒ 不伪造字段）。
  const nextBatchBlock = textOf(input.nextBatchBlock)
  if (nextBatchBlock !== '') {
    report.nextBatchBlock = nextBatchBlock
    const candidates = input.nextBatchCandidates !== null && typeof input.nextBatchCandidates === 'object' ? input.nextBatchCandidates : null
    if (candidates !== null) {
      report.nextBatch = {
        suggestedBatch: textOf(candidates.suggestedBatch) || null,
        counts: candidates.counts !== null && typeof candidates.counts === 'object' ? { ...candidates.counts } : null,
        pointers: candidates.pointers !== null && typeof candidates.pointers === 'object' ? { ...candidates.pointers } : null,
      }
    }
  }
  return report
}

/** 渲染人可读文本（含机器可读 JSON 块）；注入文本即此内容。 */
export function renderReport(report) {
  const object = report !== null && typeof report === 'object' ? report : {}
  const isChain = object.objectType === 'chain'
  // 早期版本 / F9-C R2：废弃＝需求取消（非完成）——标题/状态行按「废弃」标注，⛔ 不写「完成」。
  const abandoned = textOf(object.status) === 'abandoned'
  const title = isChain
    ? (abandoned ? '【链废弃｜秘书报告】' : '【链完成｜秘书报告】')
    : (abandoned ? '【工单废弃｜秘书报告】' : '【工单完成｜秘书报告】')
  const subject = `${object.id ?? '?'}${object.title ? ` · ${object.title}` : ''}`
  const lines = [
    `${title}${subject}`,
    '',
    '## ① 对象',
    `- ${isChain ? '链' : '工单'}：${scalarOf(object.id)}｜标题：${scalarOf(object.title)}｜状态：${scalarOf(object.status)}${object.route ? `｜route=${object.route}` : ''}`,
    isChain ? `- 总管会话：${textOf(object.managerRingsLine) !== '' ? textOf(object.managerRingsLine) : scalarOf(object.managerSessionId, '（无）')}｜cursor=${scalarOf(object.cursor, '0')}｜ticketCount=${scalarOf(object.ticketCount, '0')}` : null,
    '',
    '## ② 时间线',
    `- created=${scalarOf(object.timeline?.createdAt)} → started=${scalarOf(object.timeline?.startedAt)} → ended=${scalarOf(object.timeline?.endedAt)}${object.timeline?.duration ? `（耗时 ${object.timeline.duration}）` : ''}`,
    '',
  ]
  if (!isChain) {
    lines.push('## ③ 尝试次数', `- attempts=${scalarOf(object.attempts, '0')}`, '')
    // 早期版本 B2：顶层 manager 票 = 本票计数 + 链内子票聚合（tests/evidence 不再显示 0）。
    const childAgg = object.result?.childAggregate !== null && typeof object.result?.childAggregate === 'object' ? object.result.childAggregate : null
    const aggregateLine = childAgg !== null && childAgg.tickets > 0
      ? `｜子票聚合（${scalarOf(childAgg.tickets, '0')} 环有记录）：evidence=${scalarOf(childAgg.evidence, '0')} tests=${scalarOf(childAgg.tests, '0')}（合计 evidence=${scalarOf(object.result?.evidenceTotal, '0')} tests=${scalarOf(object.result?.testsTotal, '0')}）`
      : ''
    lines.push('## ④ 结果摘要与证据', `- summary：${scalarOf(object.result?.summary, '（无）')}`, `- evidence=${scalarOf(object.result?.evidence, '0')}｜tests=${scalarOf(object.result?.tests, '0')}${aggregateLine}${object.result?.error ? `｜error=${object.result.error}` : ''}`, '')
    lines.push('## ⑤ 审阅', object.review === null ? '- （无审阅记录）' : `- state=${scalarOf(object.review.state)}｜compliance：${object.review.compliance === null ? '（无）' : `met=${object.review.compliance.met} gap=${object.review.compliance.gap}`}｜rejectCount=${scalarOf(object.review.rejectCount, '0')}`, '')
  }
  if (isChain) {
    lines.push('## ③ 每环工单')
    if (Array.isArray(object.rounds) && object.rounds.length > 0) {
      for (const round of object.rounds) lines.push(`- ${round.id}：${round.status}${round.title ? `（${round.title}）` : ''}`)
    } else {
      lines.push('- （无）')
    }
    // 早期版本 B2：链终态报告给各环 tests/evidence 聚合计数（只聚合已记录）。
    const chainArtifacts = object.artifacts !== null && typeof object.artifacts === 'object' ? object.artifacts : null
    if (chainArtifacts !== null) {
      lines.push(`- 证据/测试聚合：evidence=${scalarOf(chainArtifacts.evidence, '0')} tests=${scalarOf(chainArtifacts.tests, '0')}（${scalarOf(chainArtifacts.tickets, '0')} 环有记录）`)
    }
    lines.push('')
  }
  lines.push('## ⑥ 链与清理')
  if (object.chain !== null && typeof object.chain === 'object') {
    lines.push(`- 链：${scalarOf(object.chain.id)}｜status=${scalarOf(object.chain.status)}｜cursor=${scalarOf(object.chain.cursor, '0')}｜ticketCount=${scalarOf(object.chain.ticketCount, '0')}`)
    lines.push(`- cleanup：compressed=${scalarOf(object.chain.cleanup?.compressed, '（无）')}｜triage done=${scalarOf(object.chain.cleanup?.triage?.done, '0')} scheduled=${scalarOf(object.chain.cleanup?.triage?.scheduled, '0')} escalated=${scalarOf(object.chain.cleanup?.triage?.escalated, '0')} untriaged=${scalarOf(object.chain.cleanup?.triage?.untriaged, '0')}`)
  } else if (isChain) {
    lines.push(`- cleanup：compressed=${scalarOf(object.cleanup?.compressed, '（无）')}｜triage done=${scalarOf(object.cleanup?.triage?.done, '0')} scheduled=${scalarOf(object.cleanup?.triage?.scheduled, '0')} escalated=${scalarOf(object.cleanup?.triage?.escalated, '0')} untriaged=${scalarOf(object.cleanup?.triage?.untriaged, '0')}`)
  } else {
    lines.push('- （无链：顶层工单）')
  }
  lines.push('')
  lines.push('## ⑦ 未决/待你裁定')
  if (Array.isArray(object.pending?.escalated) && object.pending.escalated.length > 0) {
    lines.push('### 待你裁定（escalated，单列）')
    for (const item of object.pending.escalated) lines.push(`- ${item.id ? `${item.id}：` : ''}${item.content}${item.kind ? `（${item.kind}）` : ''}`)
  } else {
    lines.push('- 待你裁定：无')
  }
  if (Array.isArray(object.pending?.needsUser) && object.pending.needsUser.length > 0) {
    lines.push('### 未决（needsUser/待办）')
    for (const item of object.pending.needsUser.slice(0, 20)) lines.push(`- ${item.id ? `${item.id}：` : ''}${item.content}`)
  }
  if (object.pending?.warning) lines.push(`- ⚠️ ${object.pending.warning}`)
  lines.push('')
  lines.push('## ⑧ 下一步建议')
  for (const step of Array.isArray(object.nextSteps) ? object.nextSteps : []) lines.push(`- ${step}`)
  // 早期版本 R3 D2：链终态「下一步候选」只读块（与 D2b-3 落账同一来源；⛔ 不执行动作）。
  const nextBatchBlock = textOf(object.nextBatchBlock)
  if (nextBatchBlock !== '') {
    lines.push('')
    lines.push('## ⑨ 下一步候选（只读）')
    for (const line of nextBatchBlock.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      lines.push(trimmed.startsWith('## ') ? trimmed.replace(/^## /, '### ') : trimmed)
    }
  }
  lines.push('', '## 机器可读（JSON）', '```json', JSON.stringify(object, null, 2), '```')
  // 早期版本 / F9-E E1：补漏上报段（固定 ⑩ 段位；空清单也输出，报告 schema 稳定）。
  const machineIndex = lines.lastIndexOf('## 机器可读（JSON）')
  const gapLines = renderGapReport(object)
  if (machineIndex >= 0) lines.splice(machineIndex - 1, 0, ...gapLines)
  return lines.filter((line) => line !== null).join('\n')
}

/** 目标秘书会话：工单 originSessionId → 链 parentAssignmentTicketId 的 originSessionId → 链 manager parent。 */
function resolveSecretarySessionId({ ticket, chain, tickets, scopes } = {}) {
  const direct = textOf(ticket?.originSessionId)
  if (direct !== '') return direct
  const assignmentId = chain !== null && typeof chain === 'object' && typeof chain.parentAssignmentTicketId === 'string'
    ? chain.parentAssignmentTicketId
    : ''
  if (assignmentId !== '') {
    const assignment = Array.isArray(tickets)
      ? tickets.find((row) => row !== null && typeof row === 'object' && row.id === assignmentId)
      : undefined
    const origin = textOf(assignment?.originSessionId)
    if (origin !== '') return origin
  }
  // A4b：链级兜底只认链**唯一可变控制者** ownerSessionId（origin 只记录发起者）；空再回落 manager parent。
  // A4d：有 scopes 投影 ⇒ 双源并集（链绑定 scope 时 scope lead 优先）。
  const chainOwner = effectiveChainOwnerOf(chain, Array.isArray(scopes) ? { scopes } : undefined) || textOf(chain?.managerParentSessionId)
  return chainOwner
}

/**
 * 投递一条完成报告：优先 driver.injectOnce（幂等 + 冷唤醒），回退 coldNotice / injectToSecretary。
 * 永不抛；返回 `{ok, code?, channel?, key, deduped?, target}`。
 *
 * 早期版本 R4-B1：可选 `audit`（notification-address 解析审计四字段）⇒ 透传 injectOnce，
 * 既有 `chain/injection` 事件追加 targetSessionId/tracePath/objectRefs/resolvedVia（旧字段不变）。
 */
async function deliverSecretaryReport({ workspace, report, deps = {}, targetSessionId, ticketId, chainId, store, senderSessionId, audit } = {}) {
  const key = textOf(report?.key)
  const text = renderReport(report)
  const target = textOf(targetSessionId)
    || resolveSecretarySessionId({ ticket: report?.objectType === 'ticket' ? { originSessionId: deps.ticketOriginSessionId } : undefined })
  const resolvedTarget = textOf(targetSessionId) || ''
  const traceAudit = audit !== null && typeof audit === 'object' ? audit : undefined
  const base = { ok: false, key, target: resolvedTarget, objectType: report?.objectType ?? null, objectId: report?.id ?? null }
  if (key === '') return { ...base, code: 'bad-report' }
  if (resolvedTarget === '') {
    deps.trace?.(`secretary report ${key}: skipped（target session unresolved）`)
    return { ...base, code: 'no-target-session' }
  }
  // 1) driver.injectOnce：幂等记录 + 冷唤醒（早期版本/43 通道）。
  if (typeof deps.injectOnce === 'function') {
    try {
      const input = {
        workspace,
        point: 'SECREPORT',
        key,
        targetSessionId: resolvedTarget,
        targetRole: 'secretary',
        text,
        ...(textOf(senderSessionId) !== '' ? { senderSessionId: textOf(senderSessionId) } : {}),
        ...(textOf(ticketId) !== '' ? { ticketId: textOf(ticketId), store: store ?? 'ticket' } : {}),
        ...(textOf(chainId) !== '' ? { chainId: textOf(chainId), store: store ?? 'chain' } : {}),
        ...(traceAudit === undefined ? {} : { audit: traceAudit }),
      }
      const result = await deps.injectOnce(input)
      if (result?.ok === true) {
        deps.trace?.(`secretary report ${key}: ${result.reason === 'deduped' ? 'deduped' : `sent mode=${result.mode ?? 'unknown'}`}`)
        return { ...base, ok: true, deduped: result.reason === 'deduped', channel: result.mode ?? (result.cold === true ? 'cold' : 'agent'), code: result.code }
      }
      deps.trace?.(`secretary report ${key}: injectOnce failed ${result?.code ?? 'unknown'}（尝试冷通知回退）`)
    } catch (error) {
      deps.trace?.(`secretary report ${key}: injectOnce threw ${String(error)}`)
    }
  }
  // 2) coldNotice：直接冷唤醒（createColdNoticeSender；早期版本通知冷路径）。
  if (typeof deps.coldNotice === 'function') {
    try {
      const cold = await deps.coldNotice({ sessionId: resolvedTarget, text, hintSessionId: resolvedTarget })
      if (cold?.ok === true) {
        await recordFallbackInjection({ workspace, deps, report, key, target: resolvedTarget, ticketId, chainId, store })
        deps.trace?.(`secretary report ${key}: cold notice mode=${cold.mode ?? 'cold'}`)
        return { ...base, ok: true, channel: 'cold', code: 'cold-sent' }
      }
      deps.trace?.(`secretary report ${key}: coldNotice failed ${cold?.code ?? 'unknown'}`)
    } catch (error) {
      deps.trace?.(`secretary report ${key}: coldNotice threw ${String(error)}`)
    }
  }
  // 3) injectToSecretary 兜底（老组装）。
  if (typeof deps.injectToSecretary === 'function') {
    try {
      const sent = await deps.injectToSecretary(resolvedTarget, text)
      if (sent?.ok === true) {
        await recordFallbackInjection({ workspace, deps, report, key, target: resolvedTarget, ticketId, chainId, store })
        return { ...base, ok: true, channel: 'inject', code: 'sent' }
      }
      return { ...base, code: sent?.code ?? 'send-failed' }
    } catch (error) {
      return { ...base, code: 'send-failed', message: String(error) }
    }
  }
  return { ...base, code: 'no-injection-channel' }
}

/** 回退通道成功后补一条 state 注入记录（与 driver 记录同形；best-effort）。 */
async function recordFallbackInjection({ workspace, deps, report, key, target, ticketId, chainId, store }) {
  if (typeof deps.withState !== 'function') return
  const at = new Date().toISOString()
  const record = { key, point: 'SECREPORT', target: target || null, at, status: 'sent', mode: 'cold', ok: true }
  try {
    await deps.withState(workspace, (state) => {
      if (textOf(ticketId) !== '' && state?.tickets && state.tickets[textOf(ticketId)]) {
        const ticket = state.tickets[textOf(ticketId)]
        const flow = ticket.flow !== null && typeof ticket.flow === 'object' ? ticket.flow : {}
        const rows = Array.isArray(flow.injections) ? [...flow.injections] : []
        const index = rows.findIndex((row) => row !== null && typeof row === 'object' && row.key === key)
        if (index >= 0) rows[index] = record
        else rows.push(record)
        ticket.flow = { ...flow, injections: rows.slice(-24) }
        ticket.updatedAt = at
        return true
      }
      if (textOf(chainId) !== '' && state?.chains && state.chains[textOf(chainId)]) {
        const chain = state.chains[textOf(chainId)]
        const injections = chain.injections !== null && typeof chain.injections === 'object' ? { ...chain.injections } : {}
        injections[key] = record
        chain.injections = injections
        chain.updatedAt = at
        return true
      }
      return false
    })
  } catch (error) {
    deps.trace?.(`secretary report ${key}: fallback record failed ${String(error)}`)
  }
}

/**
 * 顶层工单终态 ⇒ 激活秘书出完成报告（flow core / 工具 hook 调用；永不抛）。
 * @param {{workspace:string, ticketId:string, deps:object, config?:object, cause?:string}} input
 * @returns {Promise<object>} `{ok, skipped?, code?, key?, report?}`
 */
export async function reportTerminalTicket(input = {}) {
  const workspace = input.workspace
  const ticketId = textOf(input.ticketId)
  const deps = input.deps !== null && typeof input.deps === 'object' ? input.deps : {}
  const config = normalizeSecretaryReportConfig(input.config ?? deps.config)
  try {
    if (typeof workspace !== 'string' || workspace === '') return { ok: false, code: 'no-workspace' }
    if (ticketId === '') return { ok: false, code: 'no-ticket' }
    if (typeof deps.readState !== 'function') return { ok: false, code: 'no-read-state' }
    const state = await deps.readState(workspace)
    const ticket = state?.tickets && typeof state.tickets === 'object' ? state.tickets[ticketId] : undefined
    if (ticket === undefined || ticket === null || typeof ticket !== 'object') return { ok: false, code: 'ticket-missing' }
    if (!shouldReportTicket({ ticket, config })) {
      return { ok: true, skipped: config.enabled !== true ? 'report-disabled' : 'not-top-level-or-non-terminal', ticketId }
    }
    const chainId = typeof ticket.chainId === 'string' ? ticket.chainId : ''
    const chain = chainId !== '' && state?.chains && state.chains[chainId] !== undefined ? state.chains[chainId] : undefined
    const tickets = state?.tickets && typeof state.tickets === 'object' ? Object.values(state.tickets).filter((row) => row !== null && typeof row === 'object') : []
    const report = buildTicketReport({ ticket, chain, tickets, now: new Date(ticket.endedAt ?? ticket.updatedAt ?? Date.now()) })
    // 早期版本 R4-B1：SECREPORT 目标收敛到 notification-address 单一解析（生产 apply 接线；
    // 缺 dep（旧接线/单测）⇒ 旧 `resolveSecretarySessionId` 逐字不变）。旧解析直取 ticket/assignment/
    // chain origin（无账本/归档过滤）⇒ 目标可能变化：环报告 §R1-04 有 before→after 对照 + fixture。
    let targetResolution
    if (typeof deps.resolveTarget === 'function') {
      try {
        targetResolution = await deps.resolveTarget({
          workspace,
          state,
          context: { ticketId, ...(chainId === '' ? {} : { chainId }) },
        })
      } catch {
        targetResolution = undefined
      }
    }
    const unifiedTarget = targetResolution?.ok === true && typeof targetResolution.sessionId === 'string'
      ? targetResolution.sessionId
      : ''
    const target = unifiedTarget !== '' ? unifiedTarget : resolveSecretarySessionId({ ticket, chain, tickets, scopes: state !== null && typeof state === 'object' ? state.scopes : undefined })
    const audit = unifiedTarget !== '' ? notificationTraceAuditOf(targetResolution) : undefined
    const delivered = await deliverSecretaryReport({
      workspace,
      report,
      deps,
      targetSessionId: target,
      ticketId,
      senderSessionId: typeof ticket.managerSessionId === 'string' ? ticket.managerSessionId : undefined,
      store: 'ticket',
      ...(audit === undefined ? {} : { audit }),
    })
    deps.trace?.(`secretary report ticket ${ticketId}: ${delivered.ok ? `ok mode=${delivered.channel}` : `failed ${delivered.code}`}${input.cause ? ` cause=${input.cause}` : ''}`)
    return { ...delivered, report, cause: input.cause ?? null }
  } catch (error) {
    deps.trace?.(`secretary report ticket ${ticketId}: internal ${String(error)}`)
    return { ok: false, code: 'internal', message: String(error) }
  }
}
