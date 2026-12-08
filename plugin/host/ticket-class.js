/**
 * ticket-class.js — 票类型分级（类A/类B/类C）与轻量通道判定（纯逻辑；零 I/O、零 ctx）。
 *
 * 口径来源（早期环 12 /，按按用户要求追加）：
 *  - **类A 代码/改文件票（缺省，保守）**：evidence 三件套 + tests + summary 全强制；审阅照常。
 *  - **类B 非代码票**（只读统计/查询/解释/验证/结论）：evidence 不强制、tests 不强制；
 *    summary 强制（≥10 字，与 gates 默认一致）；**审阅保留**（有证据核证据，无证据核结论自洽）。
 *  - **类C verifyOnly**（测试/验证类纯只读票）：在类B 基础上**再免总管审阅** ⇒ 执行者报告 done 即自动通过
 *    （`review/auto-approved`，reason=verify-only），链照常推进/终态；链终态照常触发里程碑。
 *  - **判定**：建链/建票时**显式标记**（`deliveryClass`；`verifyOnly:true` 等价于 C）；**缺省一律类A**
 *    （⛔ 不静默放宽）；执行者不得自标（执行者面无建票/建链工具，代码结构保证）。
 *  - **安全保护**：标类C 但报告声明改了源码/配置（`report.files` 非空且不在 `_tmp/` / `.superagent/tmp/` 下）⇒ 视为误标：
 * 按类A 门禁重判 + **转人工审阅 + 告警**（`review/auto-approve-blocked`）；⛔ 该标记不得绕过写面管控。
 *  - **与 D5 关系**：D5 范围审阅针对「改已有代码」的任务（类A）；类C 是纯只读/测试票，两者不冲突：
 * 类C 不改代码 ⇒ 无需范围审阅；一旦声明改文件 ⇒ 自动降回类A 走 D5 流程。
 *
 * 说明：本模块只给「判定」，不写事件/不改状态（事件由 flow 层落 `gate/*`、`review/*`）。
 */

// A4 单根整合：tmp 写点单源 = workspace-root#TMP_DIR（`.superagent/tmp`；本地 leaf、零 IO）。
import { TMP_DIR } from './workspace-root.js'

/** 三档票类型（稳定值；看板/事件/测试按值分支，不解析文案）。 */
export const DELIVERY_CLASS = Object.freeze({
  A: 'A',
  B: 'B',
  C: 'C',
})

/** 合法票类型值集合。 */
const DELIVERY_CLASS_VALUES = Object.freeze(['A', 'B', 'C'])

/** 人类可读标签（事件/看板/错误文案用）。 */
export const DELIVERY_CLASS_LABELS = Object.freeze({
  A: '类A 代码票（evidence+tests+summary 全强制，审阅照常）',
  B: '类B 非代码票（evidence/tests 不强制，summary 强制，审阅保留）',
  C: '类C verifyOnly 只读验证票（类B + 免总管审阅）',
})

/** 事件 reason 常量（审计字段；⛔ 不静默）。 */
export const DELIVERY_CLASS_REASONS = Object.freeze({
  VERIFY_ONLY: 'verify-only',
  CLASS_B: 'ticket-class-B',
  CLASS_C: 'ticket-class-C',
  WRITE_DETECTED: 'verify-only-write-detected',
})

/**
 * 归一化显式票类型：'A'|'B'|'C'（大小写不敏感、trim），非法/空 ⇒ ''。
 * ⛔ 非法值不静默当 A：调用方（工具层）对显式非法值返回结构化错误；此处只做纯归一。
 * @param {unknown} value
 * @returns {'A'|'B'|'C'|''}
 */
export function normalizeDeliveryClass(value) {
  if (typeof value !== 'string') return ''
  const text = value.trim().toUpperCase()
  return DELIVERY_CLASS_VALUES.includes(text) ? text : ''
}

/**
 * 票类型判定（缺省＝类A；兼容旧账本/旧票）。
 * 优先级：`ticket.deliveryClass` > 旧布尔别名 `ticket.verifyOnly===true` > 类A。
 * @param {object} [ticket]
 * @returns {'A'|'B'|'C'}
 */
export function deliveryClassOf(ticket) {
  const explicit = normalizeDeliveryClass(ticket?.deliveryClass)
  if (explicit !== '') return explicit
  if (ticket?.verifyOnly === true) return DELIVERY_CLASS.C
  return DELIVERY_CLASS.A
}

/** 是否 verifyOnly（类C）。 */
export function isVerifyOnly(ticket) {
  return deliveryClassOf(ticket) === DELIVERY_CLASS.C
}

/**
 * 完成门禁参数（按票类型；`host/gates.js#evaluateCompletion` 的 options 口径）。
 *
 * - 类A：evidence 三件套 + tests + summary 全强制（现状不变）；
 * - 类B/C：evidence/tests 不强制；**summary 不放松**（≥minSummaryChars，默认 10）；
 * - acceptance：全部类型保持强制（工单声明了 acceptance 就必须 exit 0）。
 *
 * @param {object} [ticket]
 * @returns {{requireEvidence:boolean, requireTests:boolean, minSummaryChars:number, requireAcceptancePass:boolean, deliveryClass:'A'|'B'|'C'}}
 */
export function gateOptionsForTicket(ticket) {
  const deliveryClass = deliveryClassOf(ticket)
  const light = deliveryClass !== DELIVERY_CLASS.A
  return {
    requireEvidence: light !== true,
    requireTests: light !== true,
    // 类B/C 的 summary 门禁不得放宽（与 gates DEFAULT 一致；显式写出防漂移）。
    minSummaryChars: 10,
    requireAcceptancePass: true,
    deliveryClass,
  }
}

/** 类C 是否免总管审阅（类C＝类B + 免审）。 */
export function reviewWaivedOf(ticket) {
  return isVerifyOnly(ticket)
}

/** 允许的只读票产物前缀（报告/证据落盘区；其它路径视为声明改了文件）。 */
const READ_ONLY_ARTIFACT_PREFIXES = Object.freeze(['_tmp/', `${TMP_DIR}/`])
/** 报告/证据里可能出现的绝对路径前缀归一（workspace 由调用方给出）。 */
function normalizeReportedPath(raw) {
  if (typeof raw !== 'string') return ''
  let text = raw.trim().replace(/\\/g, '/')
  while (text.startsWith('./')) text = text.slice(2)
  return text
}

/**
 * 类C 误标检测：报告 `result.files` 是否声明改了源码/配置/其它非 `_tmp/` / `.superagent/tmp/` 文件。
 *
 * 口径（保守）：类C = **纯只读/测试票** ⇒ 允许的落盘产物只有 `_tmp/**` / `.superagent/tmp/**`（报告/证据）；
 * 其余任何路径（`plugin/**`、`.superagent/**`、`docs/**`、源码/配置、任意工作区文件）
 * 都视为「声明改了文件」⇒ 误标保护生效（降回类A 门禁 + 转人工审阅 + 告警）。
 *
 * 局限（如实标注）：只能看执行者**自报**的 `files`；静默改文件而不声明无法从报告层发现
 * （写面管控仍由既有工作区/工作区外限制与审计承担，⛔ 该标记不是写权限绕过）。
 *
 * @param {object} [ticket] 工单（读 result.files）
 * @param {{workspace?:string}} [options]
 * @returns {{misMark:boolean, files:string[], violations:string[]}}
 */
export function verifyOnlyWriteCheck(ticket, options = {}) {
  const raw = Array.isArray(ticket?.result?.files) ? ticket.result.files : []
  const workspace = typeof options.workspace === 'string' ? options.workspace : ''
  const workspacePrefix = workspace !== '' ? `${normalizeReportedPath(workspace)}/` : ''
  const files = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') continue
    let path = normalizeReportedPath(item)
    if (workspacePrefix !== '' && path.startsWith(workspacePrefix)) path = path.slice(workspacePrefix.length)
    if (path === '') continue
    files.push(path)
  }
  const violations = files.filter((path) => {
    // 明确允许：`_tmp/**` / `.superagent/tmp/**`（报告/证据/日志落盘区）。
    if (READ_ONLY_ARTIFACT_PREFIXES.some((prefix) => path.startsWith(prefix))) return false
    // 其余一律视为「改了文件/产物」⇒ 误标。
    return true
  })
  return { misMark: violations.length > 0, files, violations }
}

/** 面/工具层文案（建票/建链参数说明复用；单一来源）。 */
export const DELIVERY_CLASS_PARAM_DESCRIPTION =
  '票类型（dev87 轻量通道，Q9）：A=代码/改文件票（缺省；evidence 三件套+tests+summary 全强制，审阅照常）｜B=非代码票（只读统计/查询/解释/验证/结论：evidence/tests 不强制，summary 仍强制，审阅保留）｜C=verifyOnly 测试/验证类**纯只读**票（在 B 基础上再免总管审阅，报告 done 即自动通过；⛔ 不得用 C 绕过写面管控——声明改了源码/配置会自动转人工审阅+告警）。缺省 A（保守）。执行者不得自标。'
