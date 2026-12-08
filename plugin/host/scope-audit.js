/**
 * scope-audit.js — 早期环 T / 0.6.59
 *
 * **收口（closure）审核门**的纯逻辑核心（暂停审核门在 `pause-audit.js`，两者共用同一裁决 schema）：
 *  - 审核方＝**继承 lead 上下文的独立审核 AI**：独立子会话（childId=`scope-audit-<auditId>`，
 * 与 lead/总管/执行者不同 sessionId），优先 `provider:'fork'`（继承 lead 已完成轮次前缀），
 * 不可用 ⇒ 退 `provider:'spawn'` + 显式 lead 上下文摘录（`leadContext`）兜底；⛔ 不是只看派生状态；
 *  - 输入＝lead 上下文（继承/摘录）+ scope 快照（源文档/items/证据/派生状态）+ 待收口理由；
 *  - 输出＝**结构化结论 + 逐条理由**（decision + reason + `reasons:[{item,verdict,why,pointer}]`；必须给出
 *    「为什么通过 / 为什么不行」，带 item key / file:line / 证据路径指针）；⛔ 无逐条理由 ⇒ 不放行；
 *  - 结论一致 ⇒ 放行（归档）；不一致 ⇒ **不自动放行**，把审核意见返回 lead（修改后重审/调整 scope/上报）；
 *  - 审核超时 / 不可用 ⇒ **上报用户**（needs-user/看板 attention + 审计事件 + 不执行），⛔ 不静默 fail-closed、
 *    ⛔ 不自动重试成默认通过。
 *
 * 纯逻辑约束：本模块零 IO、零宿主依赖、永不抛（失败返回 `{ok:false, code, message}`）。
 */
import { jsonObjectCandidatesOf, normalizePauseAuditReasons, parsePauseAuditVerdict } from './pause-audit.js'

/** 审核超时阈值（毫秒；pause-audit 同值——单步裁决 + 网络抖动预算）。 */
export const SCOPE_AUDIT_TIMEOUT_MS = 180 * 1000

/**
 * 审核快照 JSON 的字符预算（**单一来源常量**）＝旧实现 `JSON.stringify(a, null, 2).slice(0, 16000)`
 * 的整段截断上限。早期版本链D 环4：快照改为
 * **结构化预算裁剪**（`buildScopeAuditSnapshotJson`）——JSON **恒可解析**、长度 ≤ 本值（⛔ 不再是
 * 半截 JSON）；超预算时按预算裁剪数组/字段并显式标 `truncated`（被裁字段 + 原数量）。
 */
export const SCOPE_AUDIT_SNAPSHOT_MAX_CHARS = 16000

/**
 * 审核子会话 childId 前缀（单一来源）：`decorate.js#isScopeAuditSessionId/isAuditSessionId` 按本前缀
 * 识别审核会话并装**代码级只读 deny 面**（`session-face.js#installAuditFace`），与 `pause-audit-*` 同面。
 * 早期环 T attempt2：此前 decorate 只识别 pause-audit-* ⇒ scope 审核会话无 deny 面
 * （prompt「工具面已全部禁用」不实）；现已纳入分类，prompt 与代码一致。
 */
export const SCOPE_AUDIT_SESSION_PREFIX = 'scope-audit-'

/**
 * 审核 kind：收口归档 / 暂停（暂停仍走 pause-audit pending 闭环，本模块主要服务 closure）/
 * **drop（消项）/ add（加项）**（早期环 V [Q18 ⑬]：按用户要求⇒ 复用同一审核门）/
 * **abandon（显式废弃；早期版本 / F9-C R1：ticket/chain/scope 三对象同一审核门，
 *  ⛔ 不绕过、unwired/reject/timeout ⇒ 零写入）**。
 */
export const SCOPE_AUDIT_KINDS = Object.freeze({ CLOSURE: 'closure', PAUSE: 'pause', DROP: 'drop', ADD: 'add', ABANDON: 'abandon' })

/** 审核记录状态（与 pause-audit 同口径）。 */
export const SCOPE_AUDIT_STATES = Object.freeze(['pending', 'approved', 'rejected', 'timeout', 'unavailable', 'cancelled'])

/**
 * 收口裁决卡 verdict（C4 / 2026-12-01·scope 三件套）——**展示/文档层映射**，门禁仍以
 * `decision: approve|reject` 为唯一权威（⛔ 不弱化既有 approve/reject 门；映射口径见 C1 digest §2e）：
 *  - `pass`：approve 且无未实现/偏差/风险清单（claims 全部 ok）；
 *  - `conditional`：approve + 存在未实现/偏差/风险清单（或 claims 有 missing）；
 *  - `fail`：reject。
 */
export const SCOPE_AUDIT_VERDICTS = Object.freeze(['pass', 'conditional', 'fail'])

/** 验收契约内容字段（与 `scopes.js#SCOPE_ACCEPTANCE_FIELDS` 同口径；本模块只做有界只读投影，零 IO）。 */
const AUDIT_ACCEPTANCE_FIELDS = Object.freeze(['deliverableTypes', 'evidenceTypes', 'reviewChecklist', 'verification'])
/** 裁决卡清单/字符串上限（指针+摘要口径；⛔ 不把交付物全文灌进审核 prompt）。 */
const AUDIT_CLAIMS_MAX = 20
const AUDIT_LIST_MAX = 10
const AUDIT_LIST_TEXT_MAX = 300
const AUDIT_EVIDENCE_MAX = 10

/**
 * 裁决卡 claims 归一（C4）：每条 `{claim, evidence, ok}`；`ok` 缺失/不可识别 ⇒ **按 missing 处理**
 * （保守：无显式 ok 的 claim 不算「已核验」，避免把未核验交付判 pass）。evidence 容字符串/字符串数组。
 * @param {unknown} value
 * @returns {Array<{claim:string, evidence:string[], ok:boolean}>}
 */
export function normalizeScopeAuditClaimsOf(value) {
  const out = []
  for (const row of Array.isArray(value) ? value : []) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue
    const claim = clipText(textOf(row.claim ?? row.item ?? row.title ?? row.target ?? row.statement), AUDIT_LIST_TEXT_MAX)
    const evidenceRaw = row.evidence ?? row.pointer ?? row.ref ?? row.proof
    const evidence = (Array.isArray(evidenceRaw) ? evidenceRaw : (textOf(evidenceRaw) === '' ? [] : [evidenceRaw]))
      .map((ref) => clipText(typeof ref === 'string' ? ref : JSON.stringify(ref), AUDIT_LIST_TEXT_MAX))
      .filter((ref) => ref !== '')
      .slice(0, AUDIT_EVIDENCE_MAX)
    const okRaw = row.ok ?? row.pass ?? row.status ?? row.result
    let ok = false
    if (okRaw === true) ok = true
    else if (typeof okRaw === 'string') {
      ok = ['ok', 'pass', 'passed', 'true', 'met', 'verified', '✓', '有证据'].includes(okRaw.trim().toLowerCase())
    }
    if (claim === '' && evidence.length === 0) continue
    out.push({ claim: claim || '（未标注 claim）', evidence, ok })
    if (out.length >= AUDIT_CLAIMS_MAX) break
  }
  return out
}

/** 裁决卡文本清单归一（未实现/偏差/风险/lead 建议）：去空/去重/裁剪（指针摘要口径）。 */
function auditTextListOf(value) {
  const out = []
  for (const row of Array.isArray(value) ? value : []) {
    const text = clipText(typeof row === 'string' ? row : (isObject(row) ? JSON.stringify(row) : ''), AUDIT_LIST_TEXT_MAX)
    if (text === '' || out.includes(text)) continue
    out.push(text)
    if (out.length >= AUDIT_LIST_MAX) break
  }
  return out
}

/** 验收契约只读投影归一（有界；非法/空 ⇒ null；⛔ 不改写账本、不读交付物内容）。 */
const auditAcceptanceOf = (value) => {
  if (!isObject(value)) return null
  const out = {}
  for (const field of AUDIT_ACCEPTANCE_FIELDS) {
    const list = []
    for (const row of Array.isArray(value[field]) ? value[field] : []) {
      const text = clipText(textOf(row), AUDIT_LIST_TEXT_MAX)
      if (text === '' || list.includes(text)) continue
      list.push(text)
      if (list.length >= 20) break
    }
    if (list.length > 0) out[field] = list
  }
  const deliveryFormat = clipText(textOf(value.deliveryFormat), 1000)
  if (deliveryFormat !== '') out.deliveryFormat = deliveryFormat
  const frozenAt = textOf(value.frozenAt)
  if (frozenAt !== '' && Number.isFinite(Date.parse(frozenAt))) out.frozenAt = frozenAt
  const frozenBy = clipText(textOf(value.frozenBy), 120)
  if (frozenBy !== '') out.frozenBy = frozenBy
  return Object.keys(out).length > 0 ? out : null
}

/** 交付物指针只读投影归一（path+sha256+bytes；非法/空 ⇒ null；⛔ 不读交付物内容）。 */
const auditDeliverableOf = (value) => {
  if (!isObject(value)) return null
  const path = clipText(textOf(value.path), 800)
  if (path === '') return null
  const out = { path }
  const sha256 = textOf(value.sha256).toLowerCase()
  if (/^[0-9a-f]{64}$/.test(sha256)) out.sha256 = sha256
  if (Number.isInteger(value.bytes) && value.bytes >= 0) out.bytes = value.bytes
  return out
}

/**
 * 审核审计事件（⛔ 全部落 events.jsonl，看板可见）：
 *  - requested：发起审核（scope/kind/理由/contextRefs 计数）；
 *  - approved / rejected：结论 + **逐条理由**（reasons/why/pointer）；
 *  - timeout / unavailable：超时/不可用 ⇒ needs-user 上报（+ 看板 attention，由 host 层 pushAlert）；
 *  - reasons-missing：审核 AI 未给逐条理由 ⇒ 不放行（fail-safe，不是默认通过）。
 */
export const SCOPE_AUDIT_EVENTS = Object.freeze({
  REQUESTED: 'scope/audit-requested',
  APPROVED: 'scope/audit-approved',
  REJECTED: 'scope/audit-rejected',
  TIMEOUT: 'scope/audit-timeout',
  UNAVAILABLE: 'scope/audit-unavailable',
  REASONS_MISSING: 'scope/audit-reasons-missing',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * 截断字符串并**在值内**标注原长（截断标记在 JSON 字符串值内 ⇒ `JSON.stringify` 后仍是合法 JSON；
 * 与既有 `context-export.js#clip` 的「…[截断，原长 N]」标注同风格）。`max` 非有限数 ⇒ 不截断。
 */
const clipText = (value, max) => {
  const raw = textOf(value)
  if (!Number.isFinite(max) || raw.length <= max) return raw
  return `${raw.slice(0, max)}…[截断，原长 ${raw.length}]`
}

/** 生成审核 id（可读+时间序；同毫秒内用序号防撞）。 */
export function nextScopeAuditId(at, seq = 1) {
  const stamp = textOf(at).replace(/[^0-9]/g, '').slice(0, 14)
  return `SA-${stamp || 'now'}-${String(Math.max(1, Number.isFinite(seq) ? seq : 1)).padStart(2, '0')}`
}

/** 理由行文本（注入 lead / 返回体 / 事件共用；逐条 + 指针）。 */
export function scopeAuditReasonsText(reasons) {
  const rows = Array.isArray(reasons) ? reasons : []
  if (rows.length === 0) return ''
  return rows.map((row, index) => {
    const verdict = row?.verdict === 'pass' ? '✓通过' : '✗不行'
    const pointer = textOf(row?.pointer) === '' ? '' : `｜指针：${textOf(row.pointer)}`
    return `${index + 1}) [${verdict}] ${textOf(row?.item) || '（未标注条目）'}：${textOf(row?.why) || '（未给理由）'}${pointer}`
  }).join('\n')
}

/**
 * 取审核回执中**最后一个含 decision 的 JSON 对象**（C4：裁决卡扩展字段解析）。
 * 复用 `pause-audit.js#jsonObjectCandidatesOf`（花括号平衡 + 字符串感知，与 decision 解析同源）；
 * 解析失败/不存在 ⇒ `{}`（裁决卡扩展字段退化为空清单，⛔ 不因此判失败）。
 */
function lastDecisionObjectOf(raw) {
  const candidates = jsonObjectCandidatesOf(raw)
  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    let parsed
    try { parsed = JSON.parse(candidates[index]) } catch { continue }
    if (!isObject(parsed)) continue
    if (textOf(parsed.decision) !== '' || textOf(parsed.verdict) !== '' || textOf(parsed.result) !== '') return parsed
  }
  return {}
}

/**
 * 裁决卡扩展字段（C4 / 2026-12-01·scope 三件套）：从审核回执 JSON 解析
 * `claims` / `unimplemented`（未实现）/ `deviations`（偏差）/ `risks` / `leadActions`。
 * 旧回执（只有 decision/reason/reasons/evidence）⇒ 全部空清单（逐字兼容旧审核行为）。
 */
function scopeAuditExtendedFieldsOf(raw) {
  const parsed = lastDecisionObjectOf(raw)
  return {
    claims: normalizeScopeAuditClaimsOf(parsed.claims ?? parsed.claimList ?? parsed.verifiedClaims),
    unimplemented: auditTextListOf(parsed.unimplemented ?? parsed.notImplemented ?? parsed.gaps),
    deviations: auditTextListOf(parsed.deviations ?? parsed.deviated ?? parsed.inconsistencies),
    risks: auditTextListOf(parsed.risks ?? parsed.pendingChecks ?? parsed.riskList),
    leadActions: auditTextListOf(parsed.leadActions ?? parsed.suggestions ?? parsed.recommendations ?? parsed.actions),
  }
}

/**
 * 解析审核 AI 结构化回执 → `{ok:true, verdict}` / `{ok:false, code, reason}`。
 * 结论 + 逐条理由；**无 reasons ⇒ `audit-reasons-missing`（不放行，fail-safe）**。
 * C4（scope 三件套）：`verdict` 额外带裁决卡扩展字段（claims/未实现/偏差/风险/lead 建议）；
 * decision 字段语义不变（approve/reject 仍是门禁唯一权威）。
 * @param {string} text
 * @returns {{ok:true, verdict:{decision:'approve'|'reject', reason:string, reasons:object[], evidence:string[],
 *   claims:object[], unimplemented:string[], deviations:string[], risks:string[], leadActions:string[], raw:string}}
 *   | {ok:false, code:string, reason:string, raw?:string}}
 */
export function parseScopeAuditVerdict(text) {
  const raw = typeof text === 'string' ? text : ''
  const parsed = parsePauseAuditVerdict(raw)
  if (parsed === null) {
    return { ok: false, code: 'verdict-unparsed', reason: `审核 AI 已回执但无法解析为结构化 approve/reject（raw ${raw.length} 字；预览：${raw.slice(0, 200).replace(/\s+/g, ' ')}）` }
  }
  const reasons = Array.isArray(parsed.reasons) ? parsed.reasons : normalizePauseAuditReasons([])
  if (reasons.length === 0) {
    return {
      ok: false,
      code: 'audit-reasons-missing',
      reason: `审核 AI 未给逐条理由（reasons[] 为空）⇒ 不放行：必须给出「为什么通过 / 为什么不行」并带 item key / file:line / 证据路径指针`,
      raw,
      partial: { decision: parsed.decision, reason: parsed.reason },
    }
  }
  return {
    ok: true,
    verdict: {
      decision: parsed.decision,
      reason: parsed.reason,
      reasons,
      evidence: Array.isArray(parsed.evidence) ? parsed.evidence : [],
      // C4：裁决卡扩展字段（旧回执 ⇒ 空清单，字节/语义同旧行为）。
      ...scopeAuditExtendedFieldsOf(raw),
      raw,
    },
  }
}

/**
 * 收口/消项/加项审核输入摘要（host 层 runner 组装 prompt 用；纯归一，零 IO）。
 *
 * 早期环 F2：**幂等归一 + 单一归一入口**。
 * 旧实现只从 `input.scope`/`input.view` 的**嵌套**形状读取；而 runner 先 `buildScopeAuditInput(raw)`
 * 再 `buildScopeAuditPrompt(已归一)`（prompt 内又归一一次）、drop/add 的 `buildScopeItemAuditPrompt`
 * 对已归一对象**又归一一次** ⇒ 第二次归一读不到嵌套 scope/view（一次归一的结果是**扁平**字段）⇒
 * 快照退化为 `title=""/items=[]/derived.closureReady=false,counts=null,progress=null/dropItem 丢失`。
 * 真机证据：`SA-20261123043959-02`(closure) / `SA-20261123044040-03`(add) 均因「快照不可核验」被 reject
 * （`.superagent/events.jsonl` 第 7589–7590 / 7592–7593 行；drop `SA-20261123043926-01` 快照同样空但判据
 * 不同碰巧 approve）。
 * 修法：本函数同时接受**原始嵌套输入**与**已归一扁平快照**（顶层 `title/items/derived/dropItem/followups`
 * 回填），且输出再次输入本函数时逐字段不变（幂等；判据：
 * `buildScopeAuditInput(buildScopeAuditInput(x))` 与 `buildScopeAuditInput(x)` 相等，`requestedAt` 首轮已写入）。
 * 字段补全：items 增 `droppedAt/droppedBy/droppedReason`（软删可核）；`followups`（相关未处理待办，
 * host 侧 `index.js#collectScopeAuditFollowupsOf` 过滤）。
 * 早期版本链D 环4：`leadContext` 保持本对象末字段（供 prompt 单列 14k 摘录），但**不进快照
 * JSON**；快照出口统一走 `buildScopeAuditSnapshotJson`（结构化预算裁剪 + truncated 标注，JSON 恒可解析）。
 * 早期版本链D 环3：**items.state 保真**。账本
 * `scope.items` 原始项**无 state 字段**（状态全派生；派生状态在 `view.items[*].state`），旧实现只取
 * 骨架 ⇒ 快照 items.state 恒 ""（仅 done===true 兜底），审核 AI 可判「items 状态不可核」fail-safe reject
 * （F2-review §四 F2-a / §五）。修法：以 scope.items 为骨架、按 key 合并 view.items 派生字段
 * （state/reason/deferredNoSlot/excluded/dropped* 等；派生优先，缺失才回退 item.state/done===true）。
 * @param {{auditId?:string, kind?:string, scopeId?:string, scope?:object, view?:object, reason?:string, note?:string,
 *   workspace?:string, leadContext?:string, contextRefs?:string[], tickets?:object[], followups?:object[],
 *   timeoutMs?:number, requestedAt?:string}} input
 */
export function buildScopeAuditInput(input = {}) {
  const i = isObject(input) ? input : {}
  const scope = isObject(i.scope) ? i.scope : {}
  const view = isObject(i.view) ? i.view : {}
  const derived = isObject(i.derived) ? i.derived : {}
  const kind = textOf(i.kind) || SCOPE_AUDIT_KINDS.CLOSURE
  const dropSource = isObject(i.item) ? i.item : (isObject(i.dropItem) ? i.dropItem : undefined)
  const stringsOf = (value) => (Array.isArray(value) ? value.filter((row) => typeof row === 'string' && row.trim() !== '') : [])
  const objectsOf = (value) => (Array.isArray(value) ? value.filter(isObject) : [])
  const keysOf = (value) => (Array.isArray(value) ? value.slice(0, 50) : [])
  // 早期环 F7：字符串列表去重（保序；evidence 合并用）。
  const uniqueStringsOf = (value) => {
    const out = []
    for (const row of stringsOf(value)) if (!out.includes(row)) out.push(row)
    return out
  }
  // 早期版本链D 环3：派生 view.items 按 key 建索引（骨架=账本 scope.items 原始项，无 state 等派生字段）。
  const viewItemByKey = new Map()
  for (const row of objectsOf(view.items)) {
    const key = textOf(row.key)
    if (key !== '' && !viewItemByKey.has(key)) viewItemByKey.set(key, row)
  }
  const items = Array.isArray(scope.items) ? scope.items : (Array.isArray(view.items) ? view.items : (Array.isArray(i.items) ? i.items : []))
  // C4 / 2026-12-01（scope 三件套）：**Q12 审阅对象扩展**——交付证据包（items[].evidence +
  // tickets[].resultSummary）+ 验收契约（acceptance）+ scope 摘要（summary）+ 交付物指针（deliverable）。
  // 口径：只给**指针 + 摘要**（⛔ 不读交付物内容；交付物正文由 lead/秘书按指针核）；
  // 旧 scope 未声明这些字段 ⇒ 归一结果**不出现该键**（旧快照/旧测试字节不回归）。
  const scopeSummary = clipText(textOf(i.summary) || textOf(scope.summary), 600)
  const acceptance = auditAcceptanceOf(isObject(i.acceptance) ? i.acceptance : scope.acceptance)
  const deliverable = auditDeliverableOf(isObject(i.deliverable) ? i.deliverable : scope.deliverable)
  return {
    auditId: textOf(i.auditId),
    kind,
    scopeId: textOf(i.scopeId) || textOf(scope.id),
    title: textOf(i.title) || textOf(scope.title),
    // C4：scope 摘要 / 验收契约 / 交付物指针（仅声明时出现 ⇒ 旧归一结果逐字不回归）。
    ...(scopeSummary === '' ? {} : { summary: scopeSummary }),
    ...(acceptance === null ? {} : { acceptance }),
    ...(deliverable === null ? {} : { deliverable }),
    workspace: textOf(i.workspace),
    reason: textOf(i.reason),
    note: textOf(i.note),
    requestedAt: textOf(i.requestedAt) || new Date().toISOString(),
    timeoutMs: Number.isFinite(i.timeoutMs) && i.timeoutMs > 0 ? i.timeoutMs : SCOPE_AUDIT_TIMEOUT_MS,
    contextRefs: stringsOf(i.contextRefs),
    tickets: objectsOf(i.tickets),
    items: objectsOf(items).map((item) => {
      const key = textOf(item.key)
      // 早期版本链D 环3：按 key 合并派生字段（派生优先，缺失才回退账本字段/`done`）；账本原始项无 state。
      const fromView = key !== '' ? viewItemByKey.get(key) : undefined
      const viewItem = isObject(fromView) ? fromView : {}
      const state = textOf(viewItem.state) || textOf(item.state) || (item.done === true ? 'done' : '')
      const reason = textOf(viewItem.reason) || textOf(item.reason)
      const deferredNoSlot = viewItem.deferredNoSlot === true || item.deferredNoSlot === true
      const excluded = item.excluded === true || viewItem.excluded === true
      //  R2：显式废弃
      // （abandoned）只读标记——与 excluded/deferredNoSlot 同口径（派生优先、账本回退）。旧白名单把它丢掉
      // ⇒ 持久 abandoned 项在读侧已映射为 `deferred(reason:abandoned)`，快照只剩裸 deferred ⇒ 审核 AI
      // 判「未勾销阻断项」误拒（/ SA-20261128022730-07）。仅 true 时出现 ⇒ 普通快照字节不增。
      const abandoned = item.abandoned === true || viewItem.abandoned === true
      const ledgerRefs = stringsOf(item.contextRefs)
      // 早期环 F7：items 必须带 evidence/note —— 旧白名单
      // （key/title/state/reason/ticketId/chainId/contextRefs/excluded/dropped*/deferredNoSlot）把它们丢掉
      // ⇒ 审核 AI 恒判「快照 items 无 evidence 数组 ⇒ 无法独立核验交付」（真机 6 次 archive reject）。
      // 口径：**view 派生优先**（view.items[].evidence 已由 `scopes.js#evidenceOf` 合并「票 evidence ∪ 账本 evidence」，
      // note 来自 `publicItemOf`），**账本 item.evidence/note 回退**（旧调用方不传 view.items 时兜底）；
      // evidence 去重 ≤10、note ≤300（与 tools-main 三路径投影同口径）⇒ 二次归一仍幂等（F2 f2-1 契约）。
      const viewEvidence = stringsOf(viewItem.evidence)
      const evidence = uniqueStringsOf(viewEvidence.length > 0 ? viewEvidence : stringsOf(item.evidence)).slice(0, 10)
      const note = (textOf(viewItem.note) || textOf(item.note)).slice(0, 300)
      return {
        key,
        title: textOf(item.title) || textOf(viewItem.title),
        state,
        // view 的阻断/软删原因一并保留（仅命中时出现 ⇒ 默认快照字节不回归）。
        ...(reason === '' ? {} : { reason }),
        ticketId: textOf(item.ticketId) || textOf(viewItem.ticketId) || null,
        chainId: textOf(item.chainId) || textOf(viewItem.chainId) || null,
        contextRefs: ledgerRefs.length > 0 ? ledgerRefs : stringsOf(viewItem.contextRefs),
        evidence,
        note,
        excluded,
        // 早期环 V [Q14 ③] 软删语义：archive/drop 审核必须能核到「账本保留 + 何时/谁/为什么 excluded」。
        droppedAt: textOf(item.droppedAt) || textOf(viewItem.droppedAt) || null,
        droppedBy: textOf(item.droppedBy) || textOf(viewItem.droppedBy) || null,
        droppedReason: textOf(item.droppedReason) || textOf(viewItem.droppedReason) || null,
        ...(deferredNoSlot === true ? { deferredNoSlot: true } : {}),
        //  R2：显式废弃只读标记（仅命中时出现；closure 门同口径排除该项）。
        ...(abandoned === true ? { abandoned: true } : {}),
      }
    }),
    derived: {
      closureReady: view.closureReady === true || derived.closureReady === true,
      progress: isObject(view.progress) ? view.progress : (isObject(derived.progress) ? derived.progress : null),
      counts: isObject(view.counts) ? view.counts : (isObject(derived.counts) ? derived.counts : null),
      deferredNoSlotKeys: Array.isArray(view.deferredNoSlotKeys) ? keysOf(view.deferredNoSlotKeys) : keysOf(derived.deferredNoSlotKeys),
      excludedKeys: Array.isArray(view.excludedKeys) ? keysOf(view.excludedKeys) : keysOf(derived.excludedKeys),
      //  R2：显式废弃汇总（与 excludedKeys 同形；**命中才输出**——空数组不落键 ⇒ 普通
      // scope 的快照字节不回归，与 scopes.js#deriveScopeView 的 abandonedKeys 只读投影同口径）。
      ...(Array.isArray(view.abandonedKeys) && view.abandonedKeys.length > 0
        ? { abandonedKeys: keysOf(view.abandonedKeys) }
        : (Array.isArray(derived.abandonedKeys) && derived.abandonedKeys.length > 0 ? { abandonedKeys: keysOf(derived.abandonedKeys) } : {})),
    },
    // 早期环 V [Q18 ⑬]：drop/add 审核输入（drop=待消项快照 + 待消项理由；add=拟加项清单）；
    // closure 审核不读这两个字段（保持既有输入形状/字节兼容）。
    // 早期版本 / F9-C R1：+abandon（显式废弃；ticket/chain 对象级或 scope item 级）。
    ...((kind === SCOPE_AUDIT_KINDS.DROP || kind === SCOPE_AUDIT_KINDS.ABANDON) && dropSource !== undefined
      ? {
        dropItem: {
          key: textOf(dropSource.key),
          title: textOf(dropSource.title),
          state: textOf(dropSource.state),
          reason: textOf(dropSource.reason),
          ticketId: textOf(dropSource.ticketId) || null,
          chainId: textOf(dropSource.chainId) || null,
          // 早期版本 / F9-B R4：abandon 分支证据（票/链全终态 stopped；非 done）。
          // 普通 drop（未物化软删）不带这些字段 ⇒ prompt/快照字节不回归。
          ...(dropSource.abandon === true || kind === SCOPE_AUDIT_KINDS.ABANDON
            ? {
              abandon: true,
              // 早期版本 / F9-C R3：materialized 事实口径（绑定字段优先；
              // 调用方布尔仅作补充）——快照/prompt 分流同源，⛔ 不再只信 flag。
              materialized: dropSource.materialized === true || textOf(dropSource.ticketId) !== '' || textOf(dropSource.chainId) !== '',
              targetKind: textOf(dropSource.targetKind) || 'scope-item',
              ...(dropSource.cascade === true ? { cascade: true } : {}),
              ...(Array.isArray(dropSource.terminal)
                ? { terminal: dropSource.terminal.filter(isObject).slice(0, 10).map((row) => ({ kind: textOf(row.kind), id: textOf(row.id), status: textOf(row.status) })) }
                : {}),
              ...(Array.isArray(dropSource.targetTickets)
                ? {
                  targetTickets: dropSource.targetTickets.filter(isObject).slice(0, 20).map((row) => ({
                    id: textOf(row.id),
                    status: textOf(row.status),
                    ...(row.current === true ? { current: true } : {}),
                  })),
                }
                : {}),
            }
            : {}),
        },
      }
      : {}),
    ...(kind === SCOPE_AUDIT_KINDS.ADD && Array.isArray(i.proposedItems)
      ? {
        proposedItems: objectsOf(i.proposedItems).slice(0, 100).map((row) => ({
          key: textOf(row.key),
          title: textOf(row.title),
          deps: Array.isArray(row.deps) ? row.deps.filter((token) => typeof token === 'string').slice(0, 50) : [],
          contextRefs: Array.isArray(row.contextRefs) ? row.contextRefs.filter((ref) => typeof ref === 'string').slice(0, 40) : [],
          ...(textOf(row.resource) === '' ? {} : { resource: textOf(row.resource) }),
        })),
        idempotentKeys: Array.isArray(i.idempotentKeys) ? i.idempotentKeys.filter((key) => typeof key === 'string').slice(0, 100) : [],
      }
      : {}),
    // 早期环 F2 [快照字段补全]：相关**未处理** followups（有界投影；筛选/来源在 host
    // `index.js#collectScopeAuditFollowupsOf`——本模块零 IO，⛔ 不读 followups 账本）。
    followups: objectsOf(i.followups).slice(0, 20).map((row) => ({
      id: textOf(row.id) || null,
      where: textOf(row.where) || null,
      kind: textOf(row.kind),
      status: textOf(row.status),
      content: textOf(row.content).slice(0, 300),
      chainId: textOf(row.chainId) || null,
      ticketId: textOf(row.ticketId) || null,
      needsUser: row.needsUser === true,
      pointer: textOf(row.pointer).slice(0, 200) || null,
    })),
    sourceDocs: Array.isArray(i.sourceDocs) ? i.sourceDocs.slice(0, 20) : [],
    // leadContext 放最后（见 JSDoc）：prompt 单独给 14k 摘录；快照 JSON 出口由
    // `buildScopeAuditSnapshotJson` 结构化预算，⛔ 不再把 leadContext 放进快照重复占预算。
    leadContext: textOf(i.leadContext),
  }
}

// ---------------------------------------------------------------------------
// 早期版本链D 环4：**审核快照结构化预算**
//
// 旧实现（closure + drop/add 两处）：`JSON.stringify(a, null, 2).slice(0, 16000)` —— 超大 scope
// （100+ 项 + 巨量 contextRefs/followups）会把 JSON 从中间切掉 ⇒ 审核 AI 收到不可解析的半截 JSON
// （判「快照不可核」）。现在改为：按**明确的裁剪阶梯**逐级收紧数组条数 / 字符串上限，取第一个
// `JSON.stringify(..., null, 2).length ≤ SCOPE_AUDIT_SNAPSHOT_MAX_CHARS` 的级别 ⇒ JSON 恒可解析、
// 体积恒 ≤ 上限；任何被裁的数组/字段/字符串都在 `truncated` 中显式标注（字段 + 原数量/原长度）。
// `leadContext` **永不进快照 JSON**（prompt 已单列 14k 摘录）。
// 正常 scope（快照本身 ≤ 预算）走 `full` 级 ⇒ 快照语义与旧实现逐字段一致（除 leadContext 去重）。
// ---------------------------------------------------------------------------

/**
 * 快照裁剪阶梯（从「完整」到「最小骨架」逐级收紧）；取第一个序列化后不超过
 * `SCOPE_AUDIT_SNAPSHOT_MAX_CHARS` 的级别。字段含义：
 *  - `items/contextRefs/tickets/followups/sourceDocs/proposedItems/idempotentKeys/keys`：数组保留条数上限；
 *  - `itemRefs`：item / proposedItem / ticket 的 `contextRefs`（及 proposedItem.deps）每条保留条数上限；
 *  - `refText`：指针/路径类字符串字符上限；`text`：普通字段字符串字符上限；
 *  - `followupContent`：followups.content 字符上限；`objectChars`：derived.progress/counts、
 *    tickets[].contextRead 等对象 JSON 字符上限（超限 ⇒ 有界摘要 + 标注）。
 */
const SNAPSHOT_BUDGET_LEVELS = Object.freeze([
  { label: 'full', items: Infinity, itemRefs: Infinity, refText: Infinity, text: Infinity, tickets: Infinity, followups: Infinity, followupContent: Infinity, sourceDocs: Infinity, contextRefs: Infinity, proposedItems: Infinity, idempotentKeys: Infinity, keys: Infinity, objectChars: Infinity },
  { label: 'L1', items: 120, itemRefs: 6, refText: 300, text: 500, tickets: 50, followups: 20, followupContent: 300, sourceDocs: 20, contextRefs: 60, proposedItems: 100, idempotentKeys: 100, keys: 50, objectChars: 2000 },
  { label: 'L2', items: 90, itemRefs: 5, refText: 260, text: 420, tickets: 40, followups: 18, followupContent: 280, sourceDocs: 18, contextRefs: 45, proposedItems: 90, idempotentKeys: 90, keys: 45, objectChars: 1800 },
  { label: 'L3', items: 70, itemRefs: 4, refText: 220, text: 340, tickets: 32, followups: 16, followupContent: 250, sourceDocs: 16, contextRefs: 36, proposedItems: 70, idempotentKeys: 70, keys: 40, objectChars: 1500 },
  { label: 'L4', items: 50, itemRefs: 3, refText: 180, text: 260, tickets: 24, followups: 13, followupContent: 220, sourceDocs: 13, contextRefs: 28, proposedItems: 50, idempotentKeys: 50, keys: 32, objectChars: 1200 },
  { label: 'L5', items: 36, itemRefs: 3, refText: 150, text: 200, tickets: 18, followups: 10, followupContent: 180, sourceDocs: 10, contextRefs: 20, proposedItems: 36, idempotentKeys: 36, keys: 24, objectChars: 900 },
  { label: 'L6', items: 26, itemRefs: 2, refText: 130, text: 170, tickets: 14, followups: 8, followupContent: 150, sourceDocs: 8, contextRefs: 15, proposedItems: 26, idempotentKeys: 26, keys: 18, objectChars: 700 },
  { label: 'L7', items: 18, itemRefs: 2, refText: 110, text: 140, tickets: 10, followups: 6, followupContent: 120, sourceDocs: 6, contextRefs: 11, proposedItems: 18, idempotentKeys: 18, keys: 14, objectChars: 500 },
  { label: 'L8', items: 12, itemRefs: 1, refText: 95, text: 115, tickets: 8, followups: 4, followupContent: 100, sourceDocs: 4, contextRefs: 8, proposedItems: 12, idempotentKeys: 12, keys: 10, objectChars: 400 },
  { label: 'L9', items: 8, itemRefs: 1, refText: 80, text: 95, tickets: 6, followups: 3, followupContent: 80, sourceDocs: 3, contextRefs: 6, proposedItems: 8, idempotentKeys: 8, keys: 7, objectChars: 300 },
  { label: 'L10', items: 5, itemRefs: 0, refText: 65, text: 80, tickets: 4, followups: 2, followupContent: 65, sourceDocs: 2, contextRefs: 4, proposedItems: 5, idempotentKeys: 5, keys: 5, objectChars: 220 },
  { label: 'L11', items: 2, itemRefs: 0, refText: 50, text: 65, tickets: 2, followups: 1, followupContent: 50, sourceDocs: 1, contextRefs: 2, proposedItems: 2, idempotentKeys: 2, keys: 3, objectChars: 160 },
  { label: 'L12', items: 1, itemRefs: 0, refText: 40, text: 60, tickets: 1, followups: 1, followupContent: 40, sourceDocs: 1, contextRefs: 1, proposedItems: 1, idempotentKeys: 1, keys: 2, objectChars: 120 },
])

/** 有界列表：返回保留行 + 原数量（`max` 非有限数 ⇒ 全量保留）。 */
function snapshotListOf(value, max) {
  const rows = Array.isArray(value) ? value : []
  const kept = Number.isFinite(max) ? rows.slice(0, Math.max(0, max)) : rows
  return { rows: kept, total: rows.length }
}

/**
 * 有界对象（derived.progress/counts、tickets[].contextRead）：JSON 长度 ≤ `max` ⇒ 原样保留（零语义变化）；
 * 超限 ⇒ 有界摘要（键数/字符串/嵌套裁剪，`_truncated:true`），并回报原 JSON 长度供 `truncated` 标注。
 */
function snapshotObjectOf(value, max) {
  if (!isObject(value)) return { value: null, jsonChars: 0, truncated: false }
  let json = ''
  try { json = JSON.stringify(value) } catch { return { value: null, jsonChars: 0, truncated: false } }
  if (!Number.isFinite(max) || json.length <= max) return { value, jsonChars: json.length, truncated: false }
  const out = {}
  for (const [key, row] of Object.entries(value).slice(0, 12)) {
    if (typeof row === 'number' || typeof row === 'boolean' || row === null) out[key] = row
    else if (typeof row === 'string') out[key] = clipText(row, 80)
    else if (Array.isArray(row)) out[key] = { total: row.length, truncated: true }
    else if (isObject(row)) {
      let sub = ''
      try { sub = JSON.stringify(row) } catch { sub = '' }
      out[key] = sub.length <= 160 ? row : { truncated: true }
    } else out[key] = null
  }
  out._truncated = true
  return { value: out, jsonChars: json.length, truncated: true }
}

/** 按预算级别（`SNAPSHOT_BUDGET_LEVELS` 一项）构造审核快照投影 + 被裁记录（纯函数）。 */
function buildScopeAuditSnapshotOf(a, level) {
  const cuts = []
  const trimmedStrings = new Map()
  const noteCut = (field, total, kept) => {
    if (kept < total) cuts.push({ field, total, kept, dropped: total - kept })
  }
  const noteTrim = (field, originalChars, keptChars) => {
    const prev = trimmedStrings.get(field)
    if (prev === undefined || originalChars > prev.originalChars) trimmedStrings.set(field, { field, originalChars, keptChars })
  }
  const clipField = (value, max, field) => {
    const raw = textOf(value)
    if (!Number.isFinite(max) || raw.length <= max) return raw
    noteTrim(field, raw.length, max)
    return clipText(raw, max)
  }
  const textValue = (value, field) => clipField(value, level.text, field)
  const refValue = (value, field) => clipField(value, level.refText, field)
  const refsOf = (value, field) => {
    const list = snapshotListOf(value, level.itemRefs)
    return { rows: list.rows.map((row) => refValue(row, field)), total: list.total }
  }

  const derivedIn = isObject(a.derived) ? a.derived : {}
  const itemsIn = snapshotListOf(a.items, level.items)
  let itemRefsTotal = 0
  let itemRefsKept = 0
  let itemEvidenceTotal = 0
  let itemEvidenceKept = 0
  const items = itemsIn.rows.map((item) => {
    const row = isObject(item) ? item : {}
    const refs = refsOf(row.contextRefs, 'items[].contextRefs[]')
    const inputRefs = Array.isArray(row.contextRefs) ? row.contextRefs.length : 0
    itemRefsTotal += inputRefs
    itemRefsKept += refs.rows.length
    // 早期环 F7：items 投影补 evidence（条数有界 ≤10、每项按 refText 预算裁剪）
    // 与 note（≤300，走 noteTrim/值内标注口径）。条数/长度被裁 ⇒ 经 noteCut/noteTrim 进 `truncated` 显式标注。
    const evidenceIn = snapshotListOf(row.evidence, 10)
    itemEvidenceTotal += Array.isArray(row.evidence) ? row.evidence.length : 0
    const evidence = evidenceIn.rows.map((ref) => refValue(ref, 'items[].evidence[]'))
    itemEvidenceKept += evidence.length
    return {
      key: textValue(row.key, 'items[].key'),
      title: textValue(row.title, 'items[].title'),
      state: textValue(row.state, 'items[].state'),
      // 阻断/软删原因仅命中时出现（与 `buildScopeAuditInput` 默认快照字节形状一致）。
      ...(textOf(row.reason) === '' ? {} : { reason: textValue(row.reason, 'items[].reason') }),
      ticketId: textOf(row.ticketId) === '' ? null : textValue(row.ticketId, 'items[].ticketId'),
      chainId: textOf(row.chainId) === '' ? null : textValue(row.chainId, 'items[].chainId'),
      contextRefs: refs.rows,
      evidence,
      note: clipField(row.note, 300, 'items[].note'),
      excluded: row.excluded === true,
      // 早期环 V [Q14 ③] 软删语义：保留何时/谁/为什么 excluded（null 形状与旧快照一致）。
      droppedAt: textOf(row.droppedAt) === '' ? null : textValue(row.droppedAt, 'items[].droppedAt'),
      droppedBy: textOf(row.droppedBy) === '' ? null : textValue(row.droppedBy, 'items[].droppedBy'),
      droppedReason: textOf(row.droppedReason) === '' ? null : textValue(row.droppedReason, 'items[].droppedReason'),
      ...(row.deferredNoSlot === true ? { deferredNoSlot: true } : {}),
      //  R2：显式废弃只读标记（仅命中时出现；与 `buildScopeAuditInput` 同口径）。
      ...(row.abandoned === true ? { abandoned: true } : {}),
    }
  })
  noteCut('items', itemsIn.total, items.length)
  noteCut('items[].contextRefs', itemRefsTotal, itemRefsKept)
  noteCut('items[].evidence', itemEvidenceTotal, itemEvidenceKept)

  const ticketsIn = snapshotListOf(a.tickets, level.tickets)
  const tickets = ticketsIn.rows.map((rawTicket) => {
    const ticket = isObject(rawTicket) ? rawTicket : {}
    const contextRead = snapshotObjectOf(ticket.contextRead, level.objectChars)
    if (contextRead.truncated) noteTrim('tickets[].contextRead', contextRead.jsonChars, level.objectChars)
    return {
      ticketId: refValue(ticket.ticketId, 'tickets[].ticketId'),
      itemKey: refValue(ticket.itemKey, 'tickets[].itemKey'),
      status: textValue(ticket.status, 'tickets[].status'),
      evidenceCount: Number.isFinite(ticket.evidenceCount) ? ticket.evidenceCount : 0,
      contextRefs: refsOf(ticket.contextRefs, 'tickets[].contextRefs[]').rows,
      contextRead: contextRead.value,
      // C4（scope 三件套）：票结果摘要作为「交付声明（claims）」核验证据之一（仅非空时出现 ⇒
      // 旧快照/旧测试字节不回归；有界：text 预算 + 值内截断标注）。
      ...(textOf(ticket.resultSummary) === '' ? {} : { resultSummary: clipField(ticket.resultSummary, Math.min(Number.isFinite(level.text) ? level.text : 300, 300), 'tickets[].resultSummary') }),
    }
  })
  noteCut('tickets', ticketsIn.total, tickets.length)

  const progress = snapshotObjectOf(derivedIn.progress, level.objectChars)
  if (progress.truncated) noteTrim('derived.progress', progress.jsonChars, level.objectChars)
  const counts = snapshotObjectOf(derivedIn.counts, level.objectChars)
  if (counts.truncated) noteTrim('derived.counts', counts.jsonChars, level.objectChars)
  const deferredKeys = snapshotListOf(derivedIn.deferredNoSlotKeys, level.keys)
  const excludedKeys = snapshotListOf(derivedIn.excludedKeys, level.keys)
  const abandonedKeys = snapshotListOf(derivedIn.abandonedKeys, level.keys)
  noteCut('derived.deferredNoSlotKeys', deferredKeys.total, deferredKeys.rows.length)
  noteCut('derived.excludedKeys', excludedKeys.total, excludedKeys.rows.length)
  noteCut('derived.abandonedKeys', abandonedKeys.total, abandonedKeys.rows.length)

  const followupsIn = snapshotListOf(a.followups, level.followups)
  const followups = followupsIn.rows.map((rawRow) => {
    const row = isObject(rawRow) ? rawRow : {}
    return {
      id: textOf(row.id) === '' ? null : textValue(row.id, 'followups[].id'),
      where: textOf(row.where) === '' ? null : textValue(row.where, 'followups[].where'),
      kind: textValue(row.kind, 'followups[].kind'),
      status: textValue(row.status, 'followups[].status'),
      content: clipField(row.content, level.followupContent, 'followups[].content'),
      chainId: textOf(row.chainId) === '' ? null : textValue(row.chainId, 'followups[].chainId'),
      ticketId: textOf(row.ticketId) === '' ? null : textValue(row.ticketId, 'followups[].ticketId'),
      needsUser: row.needsUser === true,
      pointer: textOf(row.pointer) === '' ? null : textValue(row.pointer, 'followups[].pointer'),
    }
  })
  noteCut('followups', followupsIn.total, followups.length)

  const sourceDocsIn = snapshotListOf(a.sourceDocs, level.sourceDocs)
  noteCut('sourceDocs', sourceDocsIn.total, sourceDocsIn.rows.length)

  const contextRefsIn = snapshotListOf(a.contextRefs, level.contextRefs)
  noteCut('contextRefs', contextRefsIn.total, contextRefsIn.rows.length)

  const proposedIn = Array.isArray(a.proposedItems) ? snapshotListOf(a.proposedItems, level.proposedItems) : null
  let proposedItems
  if (proposedIn !== null) {
    noteCut('proposedItems', proposedIn.total, proposedIn.rows.length)
    proposedItems = proposedIn.rows.map((rawRow) => {
      const row = isObject(rawRow) ? rawRow : {}
      return {
        key: textValue(row.key, 'proposedItems[].key'),
        title: textValue(row.title, 'proposedItems[].title'),
        deps: refsOf(row.deps, 'proposedItems[].deps[]').rows,
        contextRefs: refsOf(row.contextRefs, 'proposedItems[].contextRefs[]').rows,
        ...(textOf(row.resource) === '' ? {} : { resource: textValue(row.resource, 'proposedItems[].resource') }),
      }
    })
  }
  const idempotentIn = Array.isArray(a.idempotentKeys) ? snapshotListOf(a.idempotentKeys, level.idempotentKeys) : null
  if (idempotentIn !== null) noteCut('idempotentKeys', idempotentIn.total, idempotentIn.rows.length)

  // C4（scope 三件套）：验收契约 / 交付物指针 / scope 摘要快照投影（仅声明时出现；有界）。
  const acceptanceIn = auditAcceptanceOf(a.acceptance)
  let acceptance = null
  if (acceptanceIn !== null) {
    acceptance = {}
    for (const field of AUDIT_ACCEPTANCE_FIELDS) {
      const list = snapshotListOf(acceptanceIn[field], level.itemRefs)
      if (list.rows.length === 0) continue
      noteCut(`acceptance.${field}`, list.total, list.rows.length)
      acceptance[field] = list.rows.map((row) => refValue(row, `acceptance.${field}[]`))
    }
    if (acceptanceIn.deliveryFormat !== undefined) acceptance.deliveryFormat = textValue(acceptanceIn.deliveryFormat, 'acceptance.deliveryFormat')
    if (acceptanceIn.frozenAt !== undefined) acceptance.frozenAt = refValue(acceptanceIn.frozenAt, 'acceptance.frozenAt')
    if (acceptanceIn.frozenBy !== undefined) acceptance.frozenBy = refValue(acceptanceIn.frozenBy, 'acceptance.frozenBy')
    if (Object.keys(acceptance).length === 0) acceptance = null
  }
  const deliverableIn = auditDeliverableOf(a.deliverable)
  const deliverable = deliverableIn === null ? null : {
    path: refValue(deliverableIn.path, 'deliverable.path'),
    ...(deliverableIn.sha256 === undefined ? {} : { sha256: deliverableIn.sha256 }),
    ...(deliverableIn.bytes === undefined ? {} : { bytes: deliverableIn.bytes }),
  }

  const snapshot = {
    auditId: textValue(a.auditId, 'auditId'),
    kind: textValue(a.kind, 'kind'),
    scopeId: textValue(a.scopeId, 'scopeId'),
    title: textValue(a.title, 'title'),
    // C4：scope 摘要 / 验收契约 / 交付物指针（旧 scope 未声明 ⇒ 不出现该键 ⇒ 快照字节不回归）。
    ...(textOf(a.summary) === '' ? {} : { summary: textValue(a.summary, 'summary') }),
    ...(acceptance === null ? {} : { acceptance }),
    ...(deliverable === null ? {} : { deliverable }),
    workspace: textValue(a.workspace, 'workspace'),
    reason: textValue(a.reason, 'reason'),
    note: textValue(a.note, 'note'),
    requestedAt: textValue(a.requestedAt, 'requestedAt'),
    timeoutMs: Number.isFinite(a.timeoutMs) ? a.timeoutMs : null,
    contextRefs: contextRefsIn.rows.map((ref) => refValue(ref, 'contextRefs[]')),
    tickets,
    items,
    derived: {
      closureReady: derivedIn.closureReady === true,
      progress: progress.value,
      counts: counts.value,
      deferredNoSlotKeys: deferredKeys.rows.map((key) => refValue(key, 'derived.deferredNoSlotKeys[]')),
      excludedKeys: excludedKeys.rows.map((key) => refValue(key, 'derived.excludedKeys[]')),
      //  R2：命中才输出（空 ⇒ 不落键 ⇒ 普通 scope 快照字节不回归）。
      ...(abandonedKeys.rows.length > 0
        ? { abandonedKeys: abandonedKeys.rows.map((key) => refValue(key, 'derived.abandonedKeys[]')) }
        : {}),
    },
    // ⛔ leadContext 不投影（prompt 已单列 14k；不许在快照 JSON 重复占预算 ——  要求）。
    ...(isObject(a.dropItem) ? {
      dropItem: {
        key: textValue(a.dropItem.key, 'dropItem.key'),
        title: textValue(a.dropItem.title, 'dropItem.title'),
        state: textValue(a.dropItem.state, 'dropItem.state'),
        reason: textValue(a.dropItem.reason, 'dropItem.reason'),
        ticketId: textOf(a.dropItem.ticketId) === '' ? null : textValue(a.dropItem.ticketId, 'dropItem.ticketId'),
        chainId: textOf(a.dropItem.chainId) === '' ? null : textValue(a.dropItem.chainId, 'dropItem.chainId'),
        // 早期版本 / F9-B R4：abandon（已物化历史项软收口）证据字段（普通 drop 不出现 ⇒ 快照字节不回归）。
        ...(a.dropItem.abandon === true
          ? {
            abandon: true,
            materialized: a.dropItem.materialized === true || textOf(a.dropItem.ticketId) !== '' || textOf(a.dropItem.chainId) !== '',
            ...(Array.isArray(a.dropItem.terminal)
              ? { terminal: a.dropItem.terminal.filter(isObject).slice(0, 10).map((row) => ({ kind: textOf(row.kind), id: textOf(row.id), status: textOf(row.status) })) }
              : {}),
          }
          : {}),
      },
    } : {}),
    ...(proposedItems === undefined ? {} : { proposedItems }),
    ...(idempotentIn === null ? {} : { idempotentKeys: idempotentIn.rows.map((key) => refValue(key, 'idempotentKeys[]')) }),
    followups,
    sourceDocs: sourceDocsIn.rows.map((ref) => refValue(ref, 'sourceDocs[]')),
  }
  return { snapshot, cuts, strings: [...trimmedStrings.values()] }
}

/** 最小骨架兜底（路径极端时保证「JSON 恒可解析且 ≤ 上限」的数学兜底；正常 scope 不会走到）。 */
function minimalScopeAuditSnapshotJson(a) {
  const len = (value) => (Array.isArray(value) ? value.length : 0)
  const snapshot = {
    auditId: clipText(a.auditId, 64),
    kind: clipText(a.kind, 64),
    scopeId: clipText(a.scopeId, 64),
    title: clipText(a.title, 64),
    requestedAt: clipText(a.requestedAt, 64),
    counts: { items: len(a.items), contextRefs: len(a.contextRefs), tickets: len(a.tickets), followups: len(a.followups) },
    truncated: { reason: 'snapshot-budget', budgetChars: SCOPE_AUDIT_SNAPSHOT_MAX_CHARS, level: 'minimal', fields: [], strings: [] },
  }
  return JSON.stringify(snapshot, null, 2)
}

/**
 * 构造**审核快照 JSON**（prompt 注入用；早期版本链D 环4 修复）。
 *
 * 保证：① 返回值**恒为合法 JSON**（⛔ 不再 `slice` 半截）；② 长度 ≤ `SCOPE_AUDIT_SNAPSHOT_MAX_CHARS`；
 * ③ 正常 scope（完整快照 ≤ 预算）逐字段语义与旧快照一致（除 `leadContext` 不在快照中——prompt 已单列）；
 * ④ 超预算 ⇒ 按 `SNAPSHOT_BUDGET_LEVELS` 阶梯裁剪数组条数/字符串长度，并在快照
 * `truncated` 中显式标注被裁字段 + 原数量（数组 total/kept/dropped）与原长度（strings）；
 * ⑤ 保留 title / items(前 N) / derived / tickets / contextRefs 摘要 / followups 摘要等审核必需事实。
 * @param {object} normalized `buildScopeAuditInput()` 结果（已归一快照）
 * @returns {string} JSON 文本（可直接嵌入 prompt）
 */
export function buildScopeAuditSnapshotJson(normalized = {}) {
  const a = isObject(normalized) ? normalized : {}
  try {
    const full = buildScopeAuditSnapshotOf(a, SNAPSHOT_BUDGET_LEVELS[0])
    let originalChars = null
    let fullJson = ''
    try {
      fullJson = JSON.stringify(full.snapshot, null, 2)
      originalChars = fullJson.length
    } catch { fullJson = '' }
    if (fullJson !== '' && originalChars !== null && originalChars <= SCOPE_AUDIT_SNAPSHOT_MAX_CHARS) {
      if (full.cuts.length === 0 && full.strings.length === 0) return fullJson
      // 早期环 F7：体积仍在预算内、但 items.evidence 条数 / note 长度被**有界裁剪** ⇒
      // 仍须显式标注（⛔ 静默丢证据条数；沿用的 truncated.fields/strings 口径）。正常 scope
      // （evidence ≤10/note ≤300）无 cuts ⇒ 逐字返回 fullJson，「正常 scope 无 truncated」契约不回归。
      const truncated = {
        reason: 'snapshot-budget',
        budgetChars: SCOPE_AUDIT_SNAPSHOT_MAX_CHARS,
        originalChars,
        level: SNAPSHOT_BUDGET_LEVELS[0].label,
        fields: full.cuts,
        strings: full.strings,
        snapshotChars: originalChars,
      }
      let withTruncated = ''
      try { withTruncated = JSON.stringify({ ...full.snapshot, truncated }, null, 2) } catch { withTruncated = '' }
      if (withTruncated !== '' && withTruncated.length <= SCOPE_AUDIT_SNAPSHOT_MAX_CHARS) return withTruncated
    }
    for (let index = 1; index < SNAPSHOT_BUDGET_LEVELS.length; index += 1) {
      const built = buildScopeAuditSnapshotOf(a, SNAPSHOT_BUDGET_LEVELS[index])
      if (built.cuts.length === 0 && built.strings.length === 0) continue
      const truncated = {
        reason: 'snapshot-budget',
        budgetChars: SCOPE_AUDIT_SNAPSHOT_MAX_CHARS,
        ...(originalChars === null ? {} : { originalChars }),
        level: SNAPSHOT_BUDGET_LEVELS[index].label,
        fields: built.cuts,
        strings: built.strings,
      }
      let candidate = ''
      try { candidate = JSON.stringify({ ...built.snapshot, truncated }, null, 2) } catch { continue }
      if (candidate.length > SCOPE_AUDIT_SNAPSHOT_MAX_CHARS) continue
      const withChars = { ...truncated, snapshotChars: candidate.length }
      let finalJson = ''
      try { finalJson = JSON.stringify({ ...built.snapshot, truncated: withChars }, null, 2) } catch { continue }
      if (finalJson.length <= SCOPE_AUDIT_SNAPSHOT_MAX_CHARS) return finalJson
    }
    return minimalScopeAuditSnapshotJson(a)
  } catch {
    // 纯函数契约「永不抛」：兜底仍给合法 JSON（与正常运行无关的异常路径）。
    try { return minimalScopeAuditSnapshotJson(a) } catch { return '{"truncated":{"reason":"snapshot-budget","level":"fallback"}}' }
  }
}

/**
 * 构造收口审核 AI 会话 prompt（独立会话；输入=lead 上下文 + scope 快照 + 待收口理由；
 * 输出=结构化结论 + 逐条理由）。
 */
export function buildScopeAuditPrompt(input = {}) {
  return buildScopeAuditPromptOf(buildScopeAuditInput(input))
}

/**
 * **单一归一入口的 last mile**（早期环 F2）：接受 `buildScopeAuditInput()` 的**已归一快照**，
 * ⛔ 不再二次归一。runner 先 `buildScopeAuditInput(raw)` 一次、再调本函数 ⇒ 全程只归一一次；
 * 旧实现 `buildScopeAuditPrompt(已归一)` 会再归一一次 ⇒ 顶层 title/items/derived/dropItem 被当成不存在
 * ⇒ 真机快照全空（F2）。
 * 早期版本链D 环4：快照 JSON 注入改为 `buildScopeAuditSnapshotJson`（结构化预算，JSON 恒可解析）；
 * prompt 的审核标准 / 输出 schema / fail-safe 文案逐字不变。closure 路径的 prompt 正文语义不变。
 */
export function buildScopeAuditPromptOf(normalized = {}) {
  const a = isObject(normalized) ? normalized : {}
  // 早期环 V [Q18 ⑬]：drop/add 复用同一审核门，但审阅项/输出语义按动作分支（closure 路径保持逐字不变）。
  // 早期版本 / F9-C R1：+abandon（显式废弃）同走项级审核分支（按 targetKind 区分 ticket/chain/scope item）。
  if (a.kind === SCOPE_AUDIT_KINDS.DROP || a.kind === SCOPE_AUDIT_KINDS.ADD || a.kind === SCOPE_AUDIT_KINDS.ABANDON) return buildScopeItemAuditPromptOf(a)
  const timeoutSec = Math.round(a.timeoutMs / 1000)
  return [
    '【独立收口审核】你是**继承秘书上下文的独立审核 AI**，职责：依据下方「秘书上下文 + scope 快照 + 待收口理由」**重新审一遍 scope**，裁决「该 scope 是否真的可以收口归档」，输出结构化结论 + 逐条理由。',
    '⛔ 不调用任何工具（含 read/read_image/glob/grep/job_list/session_search 等一切只读工具，无一例外）：不要翻账本/文件/会话记录；你的工具面已全部禁用，任何工具调用都会被拒绝并留痕。',
    '⛔ 不得修改任何文件、账本或状态；⛔ 不得调用归档/暂停/派发类工具。',
    '⛔ 不要多步探索、不要补充取证：下方输入就是唯一事实来源，**一步直接给结论**（目标 1 步完成）。',
    '⚠️ 审核依据**必须包含继承的秘书上下文**：不是只看派生状态（closureReady/counts）；要复看源文档、items、证据、派生状态与待收口理由是否一致。',
    '',
    `工作区：${a.workspace || '-'}`,
    `审核请求：${a.auditId || '-'}（kind=${a.kind}，scope=${a.scopeId || '-'}，请求时间=${a.requestedAt}）`,
    `scope 标题：${a.title || '-'}`,
    `待收口理由：${a.reason || '-'}`,
    `备注：${a.note || '-'}`,
    `超时阈值：${timeoutSec} 秒（超时/不可用 ⇒ 上报用户 + 不执行，⛔ 不默认通过）`,
    '',
    '继承的秘书上下文（已完成轮次，只读；含【触发时刻最新用户原话】段时以该段为最新用户口径；审核要基于这份上下文复核 scope）：',
    a.leadContext.slice(0, 14000) || '（无可用秘书上下文摘录：按下方快照独立复核，并在 reasons 中注明上下文不可得）',
    '',
    'scope 快照（JSON，只读）：',
    buildScopeAuditSnapshotJson(a),
    '',
    '审核标准（逐条判断，给出结论与理由，⛔ 不调工具取证）：',
    '1) 派生 closureReady/counts/progress 与 items 实际状态是否一致（有无未勾销/失败/阻塞项被漏算）；**非阻断口径与 closure 门同源（T-20261128-287）**：`done` / `deferred(no-slot)` / `excluded` 软删 / `abandoned` 显式废弃均不阻断收口（快照 items 上分别以 `deferredNoSlot`/`excluded`/`abandoned` 标记，`derived.abandonedKeys` 汇总显式废弃项）；其余 `deferred/failed/needsUser/blocked/ready/running` 阻断项 ⇒ 拒绝；',
    '2) 每个 item 的证据是否真实可核（ticketId 对应票的 evidence/summary/报告指针；⛔ 只有 done 标记没有证据 ⇒ 不行）；',
    '3) 源文档/授权范围是否已全覆盖（有没有应做未做、被裁掉或范围外夹带）；',
    '4) 待收口理由与秘书上下文中用户口径是否冲突（用户要求继续/未验收/待裁定 ⇒ 不行）；',
    '5) 是否存在未处理的 followups/风险/未决项被收口掩盖；',
    '6) Q12 上下文读取门：有 contextRefs 的票，是否在 `superagent_report.contextRead` 覆盖全部 refs 且引用关键用户原话；未声明/漏读 ⇒ 不行（reason 标 `context-not-read`）。',
    // C4 / 2026-12-01（scope 三件套）：Q12 审阅对象扩到 scope 收口（交付证据包 + 验收契约 + 摘要）。
    '7) 验收契约（快照 `acceptance`，若声明）：交付物类型 / 证据类型 / 审阅清单 / 验证方式 / 交付格式是否逐项满足；**未声明 acceptance ⇒ 该维度不适用（在 reasons 注明即可，⛔ 不得因未声明而误拒）**。',
    '8) 交付物指针与交付声明（快照 `deliverable`，若声明）：path/sha256/bytes 与证据包（`items[].evidence`、`tickets[].resultSummary`）是否一致；逐条核验 claims（无证据的交付声明 ⇒ `ok:false` 并列入 risks/未实现）。',
    '',
    'C4 口径（scope 三件套）：本次收口审阅对象＝**交付证据包**（items[].evidence + tickets[].resultSummary + deliverable 指针）+ **验收契约**（acceptance）+ **scope 摘要**（summary）；只给指针+摘要（⛔ 不读交付物正文/⛔ 不调工具）；超大 scope 由秘书分 scope 审，不在单次审阅里硬塞全文。',
    '',
    '输出要求（必须严格按此格式，最终回复的最后一行是一个 JSON 对象，不要 markdown 代码块/不要前后说明）：',
    '{"decision":"approve","reason":"≤200字结论","reasons":[{"item":"item key/审阅维度","verdict":"pass","why":"为什么通过/为什么不行（具体可核）","pointer":"file:line 或证据路径或 item key"}],"evidence":["证据1"],"claims":[{"claim":"交付声明","evidence":"证据指针","ok":true}],"unimplemented":["未实现项"],"deviations":["偏差/不一致"],"risks":["风险/待查"],"leadActions":["给秘书的动作建议"]}',
    '决策口径不变：decision 只能是 "approve"（同意收口归档）或 "reject"（不同意收口）。**reasons 必须逐条给「为什么通过 / 为什么不行」并带指针**（item key / file:line / 证据路径）；⛔ 无 reasons 的裁决不放行（fail-safe）。',
    'C4 裁决卡字段：`claims`（逐条交付声明 → 证据 → ok|missing；无证据必须 `"ok":false`）、`unimplemented`（未实现）、`deviations`（偏差）、`risks`（风险/待查）、`leadActions`（给 lead 的动作建议）；无内容给空数组。verdict（pass|conditional|fail）由插件按 decision + 上述清单机械映射，⛔ 不需要你输出、⛔ 不得借 verdict 绕过 approve/reject 门。',
  ].join('\n')
}

/**
 * 早期环 V：**scope 项增删（drop/add）审核 prompt**。
 * 复用同一独立审核 AI 通道（继承 lead 上下文，fork 优先/spawn+摘录回退）；输出与 closure 同 schema 的
 * 结构化结论 + 逐条理由（approve=放行执行；reject=不执行并把意见交 lead；无 reasons ⇒ fail-safe 不放行）。
 * @param {object} input `buildScopeAuditInput()` 结果（kind=drop|add）
 */
export function buildScopeItemAuditPrompt(input = {}) {
  return buildScopeItemAuditPromptOf(buildScopeAuditInput(input))
}

/** `buildScopeItemAuditPrompt` 的 last mile：接受已归一快照（⛔ 不再二次归一；早期环 F2）。 */
function buildScopeItemAuditPromptOf(a = {}) {
  const timeoutSec = Math.round(a.timeoutMs / 1000)
  const isDrop = a.kind === SCOPE_AUDIT_KINDS.DROP
  const isAbandonKind = a.kind === SCOPE_AUDIT_KINDS.ABANDON
  const targetKind = textOf(a.dropItem?.targetKind)
  const isTicketAbandon = isAbandonKind && targetKind === 'ticket'
  const isChainAbandon = isAbandonKind && targetKind === 'chain'
  // 早期版本 / F9-B R4：已物化历史项「显式废弃（abandoned）」
  // 复用同一 Q12 通道（kind=drop / abandon），但审核标准按语义分支（需求取消/放弃，非失败/完成；⛔ 不是软删）：
  //  - 已物化项仅在「每个绑定票/链都 stopped/abandoned（已定）+ 非 done」时才允许；
  //  - done 不可废弃；保留票/链/账本/事件（⛔ 物理删除）；被依赖项不可废弃。
  const isAbandon = isAbandonKind || (isDrop && isObject(a.dropItem) && a.dropItem.abandon === true)
  // 早期版本 / F9-C R3：**按 materialized 分流以账本绑定事实为准**——
  // `ticketId`/`chainId` 非空即已物化（⛔ 只信调用方 `materialized` 布尔：旧 B2 未物化路径曾按已物化标准
  // 误拒；未来调用方漏传/传 false 时已物化项也不得被按「未物化」标准误放）。`materialized===true` 保留为
  // 调用方显式声明（有绑定事实应由事实判定，此分支仅防御性兼容）。
  const dropItemBound = isObject(a.dropItem) && (textOf(a.dropItem.ticketId) !== '' || textOf(a.dropItem.chainId) !== '')
  const isMaterializedAbandon = isObject(a.dropItem) && (a.dropItem.materialized === true || dropItemBound)
  const actionWord = isTicketAbandon
    ? '废弃工单（abandoned，需求取消/放弃）'
    : (isChainAbandon
      ? '废弃任务链（abandoned，需求取消/放弃）'
      : (isAbandon ? '显式废弃（abandoned，需求取消/放弃）' : (isDrop ? '软删（excluded）' : '显式加项')))
  const snapshotKey = isDrop ? '待消项快照' : (isAbandon ? '待废弃对象快照' : '拟加项清单')
  const abandonStandardsOfTicket = [
    '1) 目标必须是**工单**且状态 ∈ queued/paused/needs_you（R2：stop 落 paused；非 done；running 必须先在飞 `ticket_stop`）——running/done/abandoned ⇒ 不行；',
    '2) 工单若属活动链且为**当前环票**，不得直接废弃（会卡链）⇒ 不行（先 chain_abandon/chain_stop 或等链终态）；',
    '3) 废弃＝**需求取消/放弃，非失败/完成**：理由必须具体、可核，且与秘书上下文/用户明话一致；「本来该做但难/慢」不得当废弃逃避（不确定 ⇒ reasons 写明疑点并 reject）；',
    '4) 保留票/attempts/evidence/notes/账本/事件（⛔ 物理删除、⛔ 删票）；废弃后默认「已废弃」折叠区可见、可 restore（误废恢复）；',
    '5) 不得把 paused（停止落点）或 abandoned 冒充 done、不得借废弃掩盖失败证据（reasons 需能逐条核对快照字段）。',
  ]
  const abandonStandardsOfChain = [
    '1) 目标必须是**任务链**且非 done（done 不可废弃，只能归档隐藏）；',
    '2) 链上不得有 running 环票（在飞 ⇒ 先 `ticket_stop`，⛔ 不直接断 worker）——有 running ⇒ 不行；',
    '3) 存在 queued/paused/needs_you 环票时，**必须显式 cascade:true** 才允许（级联默认不自动）；快照 cascade/targetTickets 逐条核：未传 cascade 却存在未终态票 ⇒ 不行；',
    '4) 废弃＝**需求取消/放弃，非失败/完成**：理由必须具体、可核，且与秘书上下文/用户明话一致；「本来该做但难/慢」不得当废弃逃避（不确定 ⇒ reasons 写明疑点并 reject）；',
    '5) 保留票/链/账本/事件（⛔ 物理删除）；被级联废弃的环票可逐票 restore；链可 restore（原状态保留在 abandonedFrom）。',
  ]
  const abandonStandardsOfScopeMaterialized = [
    '1) 目标项必须是**已物化历史项**且**票/链已落定 = paused/abandoned**（R2：stop 落 paused 可恢复；待消项快照 terminal 列逐条核：kind/id/status；票 = paused/abandoned，链 = paused/abandoned；done 只能归档隐藏）；票或链缺失/仍活动（queued/running/needs_you）⇒ 不行（⛔ 猜/造数据）；**链绑定项还须核 `chain.ticketIds` 各环票全落定**（快照 terminal 里 `kind:"ticket"` 行；任一 queued/running/needs_you/缺失 ⇒ 不行；⛔ 只看链状态）；',
    '2) `done` 不可废弃（只能归档隐藏）；已完成项 ⇒ 不行；',
    '3) 废弃＝**需求取消/放弃，非失败/完成**（设计卡 §2）：理由必须具体、可核，且与秘书上下文/用户明话一致；「本来该做但难/慢」不得当废弃逃避（不确定 ⇒ reasons 写明疑点并 reject）；',
    '4) 保留票/链/账本/事件（⛔ 物理删除、⛔ 删票、⛔ 改票/链状态）；废弃后默认「已废弃」折叠区可见、可 restore（误废恢复）；',
    '5) 不得有其它 item 通过 deps 依赖该 key（dependents 必须为空）——有依赖 ⇒ 不行（先处理依赖/改 deps）。',
  ]
  const abandonStandardsOfScopeUnmaterialized = [
    '1) 目标项必须是**未物化项**（无 ticketId、无绑定链；快照 ticketId/chainId = null/空）——已物化 ⇒ 不行（已物化废弃走历史项口径；本分支=materialized 分流后的未物化标准）；',
    '2) 不得有其它 item 通过 deps 依赖该 key（dependents 必须为空）——有依赖 ⇒ 不行（先处理依赖/改 deps）；',
    '3) 废弃＝**需求取消/放弃，非失败/完成**：理由必须具体、可核，且与秘书上下文/用户明话一致；理由空泛/用户仍要求该项 ⇒ 不行；',
    '4) 保留账本（可回捞/可 restore），⛔ 不是「30 天软删真删」；软删（excluded）另走 `scope_drop`；',
    '5) 不得把「本来该做但难/慢」的项当废弃逃避（用户口径仍是范围权威；不确定 ⇒ reasons 写明疑点并 reject）。',
  ]
  const standards = isTicketAbandon
    ? abandonStandardsOfTicket
    : (isChainAbandon
      ? abandonStandardsOfChain
      : (isAbandon
        ? (isMaterializedAbandon ? abandonStandardsOfScopeMaterialized : abandonStandardsOfScopeUnmaterialized)
        : (isDrop
          ? [
            '1) 待消项必须**未物化**（无 ticketId、无绑定链）且派生状态非 running/done —— 已物化/已绑定/进行中/已完成 ⇒ 不行（⛔ 不删票、⛔ 不改链）；',
            '2) 不得有其它 item 通过 deps 依赖该 key（dependents 必须为空）—— 有依赖 ⇒ 不行（必须先处理依赖/改 deps）；',
            '3) 消项理由是否**具体、可核**，且与秘书上下文/用户口径一致（用户明确不要该项/范围调整/口径变化）；理由空泛、或用户仍要求该项 ⇒ 不行；',
            '4) 是否把「本来该做但难/慢」的项当消项逃避（用户口径仍是范围权威；不确定 ⇒ 在 reasons 中写明疑点并 reject）；',
            '5) 软删语义复核：账本保留（可回捞/面板灰显）、不勾销、不阻断收口、30 天保留期后**真删**、源文档同 key 再现可恢复 —— 不得要求直接删除或删票。',
          ]
          : [
            '1) 拟加项是否在**授权范围内**（用户/秘书上下文明确要求补项）；有 sourcePath 的 scope 应优先改源文档 + scope_sync，显式加项须理由充分；',
            '2) key 不得与既有项重复（幂等 key 不写入）/不得覆盖既有 item；已 excluded 的 key 不得加；',
            '3) deps 合法：只能引用既有/拟加 item key 或已声明 `gate:<name>`/`resource:<name>`；不得引用已 excluded 项（会永久阻断收口）；',
            '4) `contextRefs`（动工前必读指针）是否覆盖完整相关面（README→对应任务文件→相关指针）；为空 ⇒ 该 item 后续 release 会被 `scope/context-required` 拒绝，应在 reasons 里明确提示；',
            '5) 是否借加项扩大范围/夹带用户未授权的项 —— 有 ⇒ 不行。',
          ])))
  const actionLabel = isTicketAbandon ? '废弃工单' : (isChainAbandon ? '废弃任务链' : (isAbandon ? '废弃' : (isDrop ? '消项' : '加项')))
  return [
    `【独立${actionLabel}审核】你是**继承秘书上下文的独立审核 AI**，职责：依据下方「秘书上下文 + scope 快照 + ${snapshotKey} + 理由」复核「是否允许执行${actionWord}」，输出结构化结论 + 逐条理由。`,
    '⛔ 不调用任何工具（含 read/read_image/glob/grep/job_list/session_search 等一切只读工具，无一例外）：不要翻账本/文件/会话记录；你的工具面已全部禁用，任何工具调用都会被拒绝并留痕。',
    '⛔ 不得修改任何文件、账本或状态；⛔ 不得调用增删/归档/暂停/派发类工具。',
    '⛔ 不要多步探索、不要补充取证：下方输入就是唯一事实来源，**一步直接给结论**（目标 1 步完成）。',
    '⚠️ 审核依据**必须包含继承的秘书上下文**：不是只看快照字段；要判断与用户/秘书口径是否一致。',
    '',
    `工作区：${a.workspace || '-'}`,
    `审核请求：${a.auditId || '-'}（kind=${a.kind}，scope=${a.scopeId || '-'}，请求时间=${a.requestedAt}）`,
    `scope 标题：${a.title || '-'}`,
    `理由：${a.reason || '-'}`,
    `备注：${a.note || '-'}`,
    `超时阈值：${timeoutSec} 秒（超时/不可用 ⇒ 上报用户 + 不执行，⛔ 不默认通过）`,
    '',
    '继承的秘书上下文（已完成轮次，只读；含【触发时刻最新用户原话】段时以该段为最新用户口径；审核要基于这份上下文判断是否符合用户/秘书口径）：',
    a.leadContext.slice(0, 14000) || '（无可用秘书上下文摘录：按下方快照独立复核，并在 reasons 中注明上下文不可得）',
    '',
    'scope / 动作快照（JSON，只读）：',
    buildScopeAuditSnapshotJson(a),
    '',
    '审核标准（逐条判断，给出结论与理由，⛔ 不调工具取证）：',
    ...standards,
    '',
    '输出要求（必须严格按此格式，最终回复的最后一行是一个 JSON 对象，不要 markdown 代码块/不要前后说明）：',
    `{"decision":"approve","reason":"≤200字结论","reasons":[{"item":"item key/审阅维度","verdict":"pass","why":"为什么通过/为什么不行（具体可核）","pointer":"item key / 理由摘要 / 上下文引用"}],"evidence":["证据1"]}`,
    `decision 只能是 "approve"（同意${actionLabel}并执行）或 "reject"（不同意，交秘书处理）。**reasons 必须逐条给「为什么通过 / 为什么不行」并带指针**；⛔ 无 reasons 的裁决不放行（fail-safe）。`,
  ].join('\n')
}

/**
 * 看板/返回体只读视图（审核记录投影；不写 state）。
 * @param {object} record
 */
export function scopeAuditViewOf(record) {
  if (!isObject(record)) return null
  const reasons = normalizePauseAuditReasons(record.reasons)
  return {
    auditId: textOf(record.auditId),
    kind: textOf(record.kind) || SCOPE_AUDIT_KINDS.CLOSURE,
    scopeId: textOf(record.scopeId),
    state: textOf(record.status) || 'pending',
    decision: textOf(record.decision) || null,
    reason: textOf(record.decisionReason ?? record.reason) || null,
    reasons: reasons.map((row) => ({ item: row.item, verdict: row.verdict, why: row.why, pointer: row.pointer })),
    reasonsText: scopeAuditReasonsText(reasons),
    evidence: Array.isArray(record.evidence) ? record.evidence.slice(0, 20) : [],
    contextRefs: Array.isArray(record.contextRefs) ? record.contextRefs.slice(0, 40) : [],
    requestedAt: textOf(record.requestedAt) || null,
    decidedAt: textOf(record.decidedAt) || null,
    timeoutMs: Number.isFinite(record.timeoutMs) ? record.timeoutMs : SCOPE_AUDIT_TIMEOUT_MS,
    sessionId: textOf(record.sessionId) || null,
    needsUser: record.needsUser === true,
    leadNextSteps: Array.isArray(record.leadNextSteps) ? record.leadNextSteps.slice(0, 10) : [],
  }
}

/**
 * **收口裁决卡**（C4 / 2026-12-01·scope 三件套）：审核结果 → `verdict` 卡（纯函数，零 IO、永不抛）。
 *
 * 映射（display/文档层；门禁仍以 decision approve/reject 为权威，⛔ 不弱化门）：
 *  - `reject` ⇒ `fail`；
 *  - `approve` 且无未实现/偏差/风险清单且 claims 全 ok ⇒ `pass`；
 *  - `approve` 但存在未实现/偏差/风险/claims missing ⇒ `conditional`。
 * 无 decision（超时/不可用）⇒ 返回 null（此时不产出裁决卡，走既有 needs-user 上报）。
 * @param {object} outcome 审核结果（host runner 返回体 / settlement.toolResult）
 * @returns {{verdict:'pass'|'conditional'|'fail', decision:'approve'|'reject', claims:object[],
 *   unimplemented:string[], deviations:string[], risks:string[], leadActions:string[],
 *   reason:string, reasons:object[], claimsMissing:number, reasonsFail:number} | null}
 */
export function scopeAuditVerdictCardOf(outcome) {
  const o = isObject(outcome) ? outcome : {}
  const decisionRaw = textOf(o.decision).toLowerCase()
  const decision = decisionRaw === 'approve' || decisionRaw === 'reject' ? decisionRaw : ''
  if (decision === '') return null
  const claims = normalizeScopeAuditClaimsOf(o.claims)
  const unimplemented = auditTextListOf(o.unimplemented)
  const deviations = auditTextListOf(o.deviations)
  const risks = auditTextListOf(o.risks)
  const leadActions = auditTextListOf(o.leadActions)
  const reasons = normalizePauseAuditReasons(o.reasons)
  const claimsMissing = claims.filter((row) => row.ok !== true).length
  const reasonsFail = reasons.filter((row) => row.verdict === 'fail').length
  const verdict = decision === 'reject'
    ? 'fail'
    : ((unimplemented.length > 0 || deviations.length > 0 || risks.length > 0 || claimsMissing > 0) ? 'conditional' : 'pass')
  return {
    verdict,
    decision,
    claims,
    unimplemented,
    deviations,
    risks,
    leadActions,
    reason: clipText(textOf(o.reason), 1000),
    reasons,
    claimsMissing,
    reasonsFail,
  }
}

/**
 * 归一**已存盘** scope 收口裁决记录（`scope.review`；读侧 fail-soft：非法/缺 verdict ⇒ null）。
 * 形状（有界，指针摘要口径）：`{auditId?, verdict, decision, reviewedAt?, claims?, unimplemented?,
 * deviations?, risks?, leadActions?, reason?}`；⛔ 不保留未知字段/脏值。
 * @param {object} raw
 * @returns {object|null}
 */
export function normalizeScopeReviewOf(raw) {
  if (!isObject(raw)) return null
  const verdict = textOf(raw.verdict)
  if (!SCOPE_AUDIT_VERDICTS.includes(verdict)) return null
  const decisionRaw = textOf(raw.decision).toLowerCase()
  const decision = decisionRaw === 'reject' || decisionRaw === 'approve'
    ? decisionRaw
    : (verdict === 'fail' ? 'reject' : 'approve')
  const auditId = clipText(textOf(raw.auditId), 80)
  const reviewedAt = textOf(raw.reviewedAt)
  const claims = normalizeScopeAuditClaimsOf(raw.claims)
  const unimplemented = auditTextListOf(raw.unimplemented)
  const deviations = auditTextListOf(raw.deviations)
  const risks = auditTextListOf(raw.risks)
  const leadActions = auditTextListOf(raw.leadActions)
  const reason = clipText(textOf(raw.reason), 500)
  const out = {
    verdict,
    decision,
    ...(auditId === '' ? {} : { auditId }),
    ...(reviewedAt !== '' && Number.isFinite(Date.parse(reviewedAt)) ? { reviewedAt } : {}),
    ...(claims.length === 0 ? {} : { claims }),
    ...(unimplemented.length === 0 ? {} : { unimplemented }),
    ...(deviations.length === 0 ? {} : { deviations }),
    ...(risks.length === 0 ? {} : { risks }),
    ...(leadActions.length === 0 ? {} : { leadActions }),
    ...(reason === '' ? {} : { reason }),
  }
  return out
}

/**
 * 裁决卡 → **scope.review 存盘记录**（单一入口；archive approve 后写 `state.scopes[].review`）。
 * @param {object} card `scopeAuditVerdictCardOf()` 结果
 * @param {{auditId?:string, reviewedAt?:string}} [options]
 * @returns {object|null}
 */
export function buildScopeReviewRecordOf(card, options = {}) {
  const c = isObject(card) ? card : {}
  const opts = isObject(options) ? options : {}
  if (!SCOPE_AUDIT_VERDICTS.includes(textOf(c.verdict))) return null
  return normalizeScopeReviewOf({
    verdict: textOf(c.verdict),
    decision: textOf(c.decision),
    auditId: textOf(opts.auditId),
    reviewedAt: textOf(opts.reviewedAt),
    claims: c.claims,
    unimplemented: c.unimplemented,
    deviations: c.deviations,
    risks: c.risks,
    leadActions: c.leadActions,
    reason: c.reason,
  })
}

/**
 * 审核结论 → 放行/不放行决策（纯函数；host 层归档路径据此执行，⛔ 不替 lead 决定）。
 *  - approve ⇒ `{ok:true, action:'archive'}`；
 *  - reject ⇒ `{ok:false, code:'scope/audit-rejected', needsLead:true, leadNextSteps:[...]}`（把意见交 lead）；
 *  - timeout/unavailable/reasons-missing ⇒ `{ok:false, code:'scope/audit-<x>', needsUser:true}`（上报用户，不执行）。
 * @param {object} outcome host runner 返回的审核结果
 */
export function decideScopeAuditOutcome(outcome, options = {}) {
  const o = isObject(outcome) ? outcome : {}
  const opts = isObject(options) ? options : {}
  const kind = textOf(opts.kind) || SCOPE_AUDIT_KINDS.CLOSURE
  const isClosure = kind === SCOPE_AUDIT_KINDS.CLOSURE
  const actionName = kind === SCOPE_AUDIT_KINDS.DROP
    ? 'superagent_scope_drop'
    : (kind === SCOPE_AUDIT_KINDS.ADD
      ? 'superagent_scope_add'
      : (kind === SCOPE_AUDIT_KINDS.ABANDON ? 'superagent_{ticket,chain,scope}_abandon' : 'superagent_scope_archive'))
  const label = kind === SCOPE_AUDIT_KINDS.DROP
    ? '消项审核'
    : (kind === SCOPE_AUDIT_KINDS.ADD
      ? '加项审核'
      : (kind === SCOPE_AUDIT_KINDS.ABANDON ? '废弃审核' : '收口审核'))
  const decision = textOf(o.decision)
  if (o.ok === true && decision === 'approve') {
    return { ok: true, action: isClosure ? 'archive' : kind, decision: 'approve', reasons: normalizePauseAuditReasons(o.reasons) }
  }
  if (o.ok === true && decision === 'reject') {
    const reasons = normalizePauseAuditReasons(o.reasons)
    return {
      ok: false,
      code: 'scope/audit-rejected',
      decision: 'reject',
      reasons,
      reasonsText: scopeAuditReasonsText(reasons),
      needsLead: true,
      leadNextSteps: isClosure
        ? [
          '按审核意见修改 scope/证据后重新调用 superagent_scope_archive（重审）',
          '或调整 scope 范围（scope_update/取消未完成项）后再收口',
          '或上报用户裁定（superagent_escalation 由秘书面处理）',
        ]
        : [
          `按审核意见修改后重新调用 ${actionName}（重审）`,
          '或上报用户裁定（不执行本次操作）',
        ],
      message: isClosure
        ? `收口审核不一致（reject）：${textOf(o.reason) || '审核 AI 给出逐条理由'} ⇒ 不自动放行；审核意见已返回秘书，由秘书决定修改后重审/调整 scope/上报。`
        : `${label}不一致（reject）：${textOf(o.reason) || '审核 AI 给出逐条理由'} ⇒ ⛔ 本次未执行；审核意见已返回秘书，由秘书决定修改后重审/上报。`,
    }
  }
  const code = textOf(o.code) || 'unavailable'
  const needsUser = code === 'timeout' || code === 'unavailable' || code === 'audit-session-start-failed' || code === 'audit-session-no-result' || code === 'audit-session-failed' || code === 'audit-reasons-missing' || code === 'verdict-unparsed' || code === 'collection-empty' || code === 'subagent-unavailable' || code === 'parent-agent-missing'
  return {
    ok: false,
    code: `scope/audit-${code}`,
    decision: null,
    needsUser: needsUser === true,
    message: isClosure
      ? `收口审核${code === 'timeout' ? '超时' : '不可用/未裁决'}（${code}）⇒ 已上报用户（needs-user/看板 attention + 审计事件），⛔ 本次不执行归档、⛔ 不自动重试成默认通过。`
      : `${label}${code === 'timeout' ? '超时' : '不可用/未裁决'}（${code}）⇒ 已上报用户（needs-user/看板 attention + 审计事件），⛔ 本次不执行、⛔ 不自动重试成默认通过。`,
    reason: textOf(o.reason),
  }
}
