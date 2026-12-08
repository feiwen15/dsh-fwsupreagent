/**
 * audit-deny-policy.js — 早期版本 A5/7 D5：审核 AI 会话（`pause-audit-*`）工具面
 * 「宿主未来新增变更类工具」的 deny 口径（fail-closed vs allow）**纯策略定档 + 单一来源派生**。
 *
 * 定位：**纯函数模块**（零 import、零副作用：不注册/不注销工具、不调 `tools.restrict`、不读 state、不读文件）。
 * 消费方 = D1/B8 单一来源实现环 + A6 session-face 接线（**均已落地**）：A6/7 [C2] 已把
 * `plugin/host/session-face.js#installAuditFace` 改为由本模块 `resolveAuditFaceDenyPolicy` 派生。
 * 早期版本 R4 E4A-2 /：运行期默认改为 **放行集=空集/全 deny**（`allowMode='none'`；早期版本的
 * 「56 面 23 放行/33 deny」只读白名单口径降级为 `allowMode='readonly'` 对照模式）。
 * B8/D1 已收口 `plugin/host/decorate.js`（删手写 78 名单 import、日志改 `report.policy` 派生计数 + unknown drift）。
 * ⛔ 本模块仍是纯策略单一来源（不承载接线/IO）。策略文档见
 * `内部文档`（docs-tidy 只移不删：原 `docs/口径-审核会话deny-fail-closed.md`
 * 主路径已失效，按归档路径读取）。
 *
 * 背景（【已核实】）：
 *  - 早期版本 R4 G8 在 `host/session-face.js` 手写 78 项「已知变更类」deny 名单，运行时按
 *    `tools.view(agent).restrictableNames` 过滤后 `tools.restrict({deny})`（`host/tool-deny.js` 共享实现）；
 *  - 该口径是**负向名单**：宿主将来新增的变更类工具名不在名单 ⇒ 默认**可见**（fail-open）。
 *    `session-face.js` 注释（`AUDIT_FACE_DENY_TOOL_NAMES` 段「已知边界」）已如实登记；
 * 早期版本 triage `早期编号` 定级 escalated，并入 早期版本评估（`早期证据目录` §6 补录要点 -13）。
 *
 * 定档结论（早期版本定档 + 早期版本 E4A-2 收窄，早期）：**fail-closed + 默认全 deny**：
 *   ① 默认 `allowMode='none'` ⇒ 放行集为空集，**运行期工具表全量 deny**（含 read/grep/glob 等只读工具）；
 *   ② 已知变更类 / 宿主未来新增 / 未分类 / 名字漂移 ⇒ 一律 **deny**；
 *   ③ 单一来源 = 宿主运行期工具表 `restrictableNames`（正向枚举）；`deny = 工具表全量`（**派生**，不手写名单）；
 *   ④ 旧只读白名单 `AUDIT_FACE_READONLY_ALLOW` 保留为 `allowMode='readonly'` **对照/评估**模式（⛔ 非默认）。
 * 真机根因【已核实】：早期版本 R4 审核子会话 steps=15/toolMs=28090/messageTokens=76199（用只读工具自翻账本
 *   ⇒ 上下文滚大后 90s 内未裁决）—— 只 deny 变更类不解决，默认放行集必须收窄到空集
 *   （`早期证据目录` §1/§3）。
 * 评估矩阵/理由/风险/适用范围/B8 接线契约见
 *   `内部文档`（归档路径；docs-tidy 只移不删）。
 *
 * ⚠ 本模块**不判**「某名字是只读还是变更」以外的语义（不判断 action、不探测宿主）；
 * 只对「给定运行期工具表 + 放行集（默认空集/可选只读白名单对照）」派生每个名字的最终裁决，
 * 以及「表外/未分类名」如何处置。
 */

/** 策略版本（口径变更时 +1；测试锁定）。早期版本 R4 E4A-2 /：1 → 2（默认放行集=空集/全 deny）。 */
export const AUDIT_FACE_DENY_POLICY_VERSION = 2
/** 未知/未分类工具名的默认裁决（**定档结论**：fail-closed）。 */
export const AUDIT_FACE_UNKNOWN_TOOL_POLICY = 'fail-closed'
/**
 * 可配置的未知工具裁决枚举：`'allow'` 仅保留为**评估/回归对照**（能复现旧「负向名单」口径），
 * ⛔ 生产默认不得切到 `'allow'`；非法值 ⇒ 归一回 fail-closed（配置错误也 fail-closed）。
 */
export const AUDIT_FACE_UNKNOWN_TOOL_POLICIES = Object.freeze(['fail-closed', 'allow'])
/**
 * 放行模式（早期版本 R4 E4A-2：**允许集参数化**，策略层保留入参、缺省最小化）。
 *
 * 背景【已核实】（`早期证据目录` §1）：真机审核子会话 turns=1、steps=**15**、
 * toolMs=**28090**、messageTokens=**76199** —— 它用**只读工具**（read/grep/glob/session_search…）
 * 自己翻账本，把上下文滚大后 90s 内没说完 ⇒ 超时。只禁「变更类」不够：只读工具同样会把审核会话拖成
 * 多步探索。⇒ 运行期默认放行集收窄为**空集**（全 deny，含只读），工具面 + prompt 双保险。
 *
 * - `'none'`（运行期默认）：放行集 = 空集 ⇒ deny = 运行期工具表全量；审核 AI 只能据 prompt 快照单步裁决。
 * - `'readonly'`：早期版本 fail-closed 旧口径（放行 `AUDIT_FACE_READONLY_ALLOW` 只读白名单）——**仅评估/回归对照**，
 *   ⛔ 不得作为运行期默认（会重新打开 15 步自翻账本的根因）。
 * 显式 `readonlyAllow` 入参优先于 `allowMode`（参数化对照用）；非法 allowMode ⇒ 归一回 `'none'`（配置错误不放大权限）。
 */
const AUDIT_FACE_ALLOW_MODE_NONE = 'none'
const AUDIT_FACE_ALLOW_MODE_READONLY = 'readonly'
/** 可配置放行模式枚举（`'readonly'` 仅供对照；生产默认 `'none'`）。 */
export const AUDIT_FACE_ALLOW_MODES = Object.freeze([AUDIT_FACE_ALLOW_MODE_NONE, AUDIT_FACE_ALLOW_MODE_READONLY])
/** 运行期默认放行模式（空集/全 deny）。 */
export const AUDIT_FACE_DEFAULT_ALLOW_MODE = AUDIT_FACE_ALLOW_MODE_NONE
/** 裁决值。 */
export const AUDIT_FACE_TOOL_DECISIONS = Object.freeze({ ALLOW: 'allow', DENY: 'deny' })
/**
 * 审核 AI 子会话**只读允许清单（⚠ 早期版本 E4A-2 起降级为参考集/对照模式专用，⛔ 运行期默认不启用）**。
 *
 * 早期版本 A5/D5 时代本清单是 fail-closed 策略下**唯一放行来源**（56 面 23 放行/33 deny）；
 * 早期版本 R4 E4A-2 起运行期默认 `allowMode='none'`（放行集=空集，连只读工具也 deny —— 治理 15 步自翻账本超时根因），
 * 本清单保留为：①`allowMode='readonly'` **对照/回归模式**的放行来源（可复现 早期版本口径用于对比评估）；
 * ②只读工具名的**单一维护参考集**（新增只读工具只改这一处）。⛔ 生产默认不得切到 readonly 模式。
 *
 * 来源【已核实】：`早期证据目录`
 * （早期版本 R4 attempt2 实测「继承工具面 56 名」的 23 个只读工具 + 4 个 profile/宿主只读工具：
 * `session_search`/`session_trace`/`cordis_inspect_list`/`cordis_inspect_query`；后者不在本次 56 名实测面内，
 * 但属真实只读工具名，按单一来源一并列入，运行期由 `restrictableNames` 过滤/去重）。
 * 维护规则：新增只读工具 ⇒ **只改这一处**并重跑工具面 probe；新增变更类工具 ⇒ **不需要改本表**
 * （全 deny 下自然 deny，且会出现在 `unknown` 名单供 drift 观测）。
 */
export const AUDIT_FACE_READONLY_ALLOW = Object.freeze([
  // 检索/查看/联网/技能
  'read', 'read_image', 'glob', 'grep',
  'web_search', 'web_fetch', 'skill',
  // 目标/agent 只读
  'get_goal', 'list_agents', 'list_subagent_models', 'wait_agent',
  // 后台作业只读
  'job_list', 'job_output',
  // 终端只读（宿主另有 subagent 调用保护；只读查看不属变更类）
  'terminal_list', 'terminal_read', 'user_terminal_list', 'user_terminal_read',
  // 会话检索/轨迹只读
  'session_search', 'session_trace',
  // 计划/团队/日程只读
  'schedule_list', 'schedule_view', 'team_task_get', 'team_task_list',
  // notes 只读（写类 notes_create/update/delete/set_pinned/task_report/task_set_status 不在白名单）
  'notes_get', 'notes_list',
  // cordis 只读探针
  'cordis_inspect_list', 'cordis_inspect_query',
])

const isObject = (value) => value !== null && typeof value === 'object'
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/** 名字集合归一（接受数组/Set/任意可迭代；过滤空串；永不抛）。 */
function nameSetOf(value) {
  const out = new Set()
  if (value === undefined || value === null) return out
  let iterable
  if (Array.isArray(value)) iterable = value
  else if (value instanceof Set) iterable = value
  else if (typeof value === 'object' && typeof value[Symbol.iterator] === 'function') iterable = value
  else return out
  try {
    for (const item of iterable) {
      const name = textOf(item)
      if (name !== '') out.add(name)
    }
  } catch {
    /* 迭代器异常 ⇒ 空集（保守：下游按未知处置） */
  }
  return out
}

/** 名字列表归一（**保序**去重；用于稳定输出/测试）。 */
function uniqueNamesOf(value) {
  const out = []
  const seen = new Set()
  if (Array.isArray(value)) {
    for (const item of value) {
      const name = textOf(item)
      if (name === '' || seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
    return out
  }
  for (const name of nameSetOf(value)) out.push(name)
  return out
}

/**
 * 未知工具裁决归一：非法/缺省 ⇒ 定档默认 `fail-closed`（配置错误不放大权限）。
 * @param {string|undefined} value
 * @returns {'fail-closed'|'allow'}
 */
export function normalizeUnknownToolPolicy(value) {
  return value === 'allow' ? 'allow' : AUDIT_FACE_UNKNOWN_TOOL_POLICY
}

/**
 * 放行模式归一：非法/缺省 ⇒ 运行期默认 `'none'`（空集/全 deny；配置错误不放大权限）。
 * @param {string|undefined} value
 * @returns {'none'|'readonly'}
 */
export function normalizeAuditFaceAllowMode(value) {
  return value === AUDIT_FACE_ALLOW_MODE_READONLY ? AUDIT_FACE_ALLOW_MODE_READONLY : AUDIT_FACE_DEFAULT_ALLOW_MODE
}

/** 放行集合一：显式 `readonlyAllow` 优先；否则按 allowMode（none ⇒ 空集；readonly ⇒ 参考白名单）。 */
function readonlyAllowSetOf(source) {
  const s = isObject(source) ? source : {}
  if (s.readonlyAllow !== undefined) return nameSetOf(s.readonlyAllow)
  return normalizeAuditFaceAllowMode(s.allowMode) === AUDIT_FACE_ALLOW_MODE_READONLY
    ? new Set(AUDIT_FACE_READONLY_ALLOW)
    : new Set()
}

/**
 * 单个工具名的最终裁决（纯函数；永不抛）。
 *
 * 裁决顺序：① 显式放行集内 ⇒ allow；② 已知变更类 ⇒ deny（known）；③ 只读参考集内但**放行集未包含**
 * （= 默认全 deny 下被收窄掉的只读工具）⇒ deny（`readonly-tool-blocked`，readonly 标注但**不算 unknown**，
 * 避免 drift 观测把 read/grep 误报成「未分类新工具」）；④ 未分类 ⇒ 按 unknownPolicy（默认 fail-closed deny）。
 *
 * @param {{toolName?:string, readonlyAllow?:Iterable<string>, allowMode?:'none'|'readonly',
 *   readonlyReference?:Iterable<string>, knownChangeClass?:Iterable<string>,
 *   unknownPolicy?:'fail-closed'|'allow'}} [input]
 * @returns {{toolName:string, decision:'allow'|'deny', reason:string, unknown:boolean,
 *   readonly:boolean, readonlyBlocked:boolean, knownChangeClass:boolean}}
 */
export function classifyAuditFaceTool(input = {}) {
  const source = isObject(input) ? input : {}
  const toolName = textOf(source.toolName)
  const readonly = readonlyAllowSetOf(source)
  const readonlyReference = nameSetOf(source.readonlyReference ?? AUDIT_FACE_READONLY_ALLOW)
  const knownChangeClass = nameSetOf(source.knownChangeClass)
  const unknownPolicy = normalizeUnknownToolPolicy(source.unknownPolicy)
  const base = { toolName, unknown: false, readonly: false, readonlyBlocked: false, knownChangeClass: false }
  if (toolName === '') {
    return { ...base, decision: AUDIT_FACE_TOOL_DECISIONS.DENY, reason: 'invalid-name' }
  }
  if (readonly.has(toolName)) {
    return { ...base, readonly: true, decision: AUDIT_FACE_TOOL_DECISIONS.ALLOW, reason: 'readonly-allowlist' }
  }
  if (knownChangeClass.has(toolName)) {
    return { ...base, knownChangeClass: true, decision: AUDIT_FACE_TOOL_DECISIONS.DENY, reason: 'known-change-class' }
  }
  if (readonlyReference.has(toolName)) {
    return { ...base, readonly: true, readonlyBlocked: true, decision: AUDIT_FACE_TOOL_DECISIONS.DENY, reason: 'readonly-tool-blocked' }
  }
  if (unknownPolicy === 'allow') {
    return { ...base, unknown: true, decision: AUDIT_FACE_TOOL_DECISIONS.ALLOW, reason: 'unknown-tool-allow' }
  }
  return { ...base, unknown: true, decision: AUDIT_FACE_TOOL_DECISIONS.DENY, reason: 'unknown-tool-fail-closed' }
}

/**
 * **单一来源入口**：对宿主运行期工具表逐名派生审核面 deny 策略（B8/D1 接线用；纯函数，永不抛）。
 *
 * 早期版本 R4 E4A-2：**放行集参数化 + 默认空集/全 deny**。
 * `allowMode` 缺省 `'none'` ⇒ 放行集空 ⇒ deny = 运行期工具表全量（含 read/grep/glob 等只读工具）；
 * `allowMode:'readonly'` 是 早期版本旧口径的**对照/评估**模式（放行 `AUDIT_FACE_READONLY_ALLOW`），
 * 显式 `readonlyAllow` 入参可任意收窄/替换放行集（测试/灰度用）。⛔ 运行期默认不得切 readonly。
 *
 * @param {{restrictableNames?:Iterable<string>, readonlyAllow?:Iterable<string>, allowMode?:'none'|'readonly',
 *   knownChangeClass?:Iterable<string>, unknownPolicy?:'fail-closed'|'allow'}} [input]
 *   - `restrictableNames`：宿主运行期工具表（`tools.view(agent).restrictableNames`；**正向枚举**，单一来源）；
 *   - `readonlyAllow`：显式放行集（参数化；缺省按 `allowMode` 派生，none ⇒ 空集）；
 *   - `allowMode`：`'none'`（默认，全 deny）/`'readonly'`（对照模式，放行只读白名单）；非法值 ⇒ 回归 `'none'`；
 *   - `knownChangeClass`：可选「已知变更类」参考集，**只用于把 deny 细分为 known / unknown 供 drift 观测**
 *     （默认全 deny 下不影响裁决：表外名本就 deny）；缺省 ⇒ `unknown` = 全部非放行名（未分类）；
 *   - `unknownPolicy`：缺省/非法 ⇒ `fail-closed`；`'allow'` 仅供评估对照。
 * @returns {{ok:boolean, mode:'fail-closed'|'allow', allowMode:'none'|'readonly', policyVersion:number, code?:string,
 *   deny:string[], allow:string[], unknown:string[], knownChange: string[], readonlyBlocked: string[],
 *   counts:{face:number, allow:number, deny:number, unknown:number}}}
 */
export function resolveAuditFaceDenyPolicy(input = {}) {
  const source = isObject(input) ? input : {}
  const mode = normalizeUnknownToolPolicy(source.unknownPolicy)
  const allowMode = normalizeAuditFaceAllowMode(source.allowMode)
  const baseResult = { mode, allowMode, policyVersion: AUDIT_FACE_DENY_POLICY_VERSION, deny: [], allow: [], unknown: [], knownChange: [] }
  const rawFace = source.restrictableNames
  if (rawFace === undefined || rawFace === null) {
    return { ok: false, code: 'audit-deny/invalid-tool-face', ...baseResult, counts: { face: 0, allow: 0, deny: 0, unknown: 0 } }
  }
  if (typeof rawFace === 'string' || (typeof rawFace === 'object' && typeof rawFace[Symbol.iterator] !== 'function')) {
    return { ok: false, code: 'audit-deny/invalid-tool-face', ...baseResult, counts: { face: 0, allow: 0, deny: 0, unknown: 0 } }
  }
  const face = uniqueNamesOf(rawFace)
  if (face.length === 0) {
    return { ok: false, code: 'audit-deny/empty-tool-face', ...baseResult, counts: { face: 0, allow: 0, deny: 0, unknown: 0 } }
  }
  const readonly = readonlyAllowSetOf(source)
  const known = nameSetOf(source.knownChangeClass)
  const decisions = face.map((toolName) => classifyAuditFaceTool({
    toolName,
    readonlyAllow: readonly,
    knownChangeClass: known,
    unknownPolicy: mode,
  }))
  const allow = []
  const deny = []
  const unknown = []
  const knownChange = []
  const readonlyBlocked = []
  for (const row of decisions) {
    if (row.decision === AUDIT_FACE_TOOL_DECISIONS.ALLOW) allow.push(row.toolName)
    else deny.push(row.toolName)
    if (row.knownChangeClass === true) knownChange.push(row.toolName)
    if (row.readonlyBlocked === true) readonlyBlocked.push(row.toolName)
    if (row.unknown === true) unknown.push(row.toolName)
  }
  return {
    ok: true,
    mode,
    allowMode,
    policyVersion: AUDIT_FACE_DENY_POLICY_VERSION,
    deny,
    allow,
    unknown,
    knownChange,
    readonlyBlocked,
    counts: { face: decisions.length, allow: allow.length, deny: deny.length, unknown: unknown.length },
  }
}

/**
 * 便捷派生：直接给可传给 `installToolDeny({deny})` 的名单（默认 = 运行期工具表全量；allowMode 参数化）。
 * 非 ok（空/非法工具表）⇒ 空数组（fail-soft，不抛；调用方按 `resolveAuditFaceDenyPolicy().code` 观测）。
 * @param {{restrictableNames?:Iterable<string>, readonlyAllow?:Iterable<string>, allowMode?:'none'|'readonly',
 *   knownChangeClass?:Iterable<string>, unknownPolicy?:'fail-closed'|'allow'}} [input]
 * @returns {string[]}
 */
export function deriveAuditFaceDenyList(input = {}) {
  const result = resolveAuditFaceDenyPolicy(input)
  return result.ok === true ? result.deny : []
}

/**
 * 口径摘要（供 trace/审计/文档断言使用；纯文本、稳定）。
 * @returns {{version:number, mode:string, allowMode:string, rule:string}}
 */
export function describeAuditDenyPolicy() {
  return {
    version: AUDIT_FACE_DENY_POLICY_VERSION,
    mode: AUDIT_FACE_UNKNOWN_TOOL_POLICY,
    allowMode: AUDIT_FACE_DEFAULT_ALLOW_MODE,
    rule: '审核 AI 会话工具面 fail-closed + 默认全 deny（dev83 E4A-2）：运行期默认 allowMode=none ⇒ 放行集为空集，deny = 运行期工具表 restrictableNames 全量（含 read/grep/glob 等只读工具；治理 15 步自翻账本超时根因）；已知变更类/宿主未来新增/未分类一律 deny。旧只读白名单 AUDIT_FACE_READONLY_ALLOW 降级为 allowMode=readonly 的**对照/回归**模式（仅评估用，⛔ 不得作为运行期默认）。',
  }
}
