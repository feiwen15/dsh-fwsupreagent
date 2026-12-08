/**
 * injection-source.js — 注入来源标记（三类，**单一来源**）。
 *
 *

 *
 * 三类标记（逐字稳定；测试/看板/审计共用这一份常量，⛔ 不在各模块各写一套）：
 *  - `[代码自动注入]`：插件代码生成的提示词段 / 进度行 / 任务卡 / 链卡 / env+habits 块 / 公告 /
 * 档案注入 / 提示注入等（来源＝插件代码，不是用户也不是子 agent）；
 *  - `[子agent反馈]`：总管/执行者消息、settle 通知、报告转述（来源＝子 agent 产出）；
 *  - `用户原文标记`：用户消息 / 面板备注 / 用户裁定（逐字块必须带此标记）。
 *
 * 第 4 类（早期版本 R1）：
 *  - `[宿主通知]`：宿主原生**非用户输入**消息（子代理完成通知等，由 `agent/pre-step` 中转标注）；
 *    **单列常量**（`INJECTION_HOST_KIND/MARK`），⛔ 不进 `INJECTION_SOURCE_KINDS/MARK_LIST`——
 * 既有三档字面量/顺序/消费方断言（`plugin/test/m79-早期版本-ring5.test.mjs:386-388`）零变化；
 * 但**并入行首检测**（`injectionMarkOf`/`hasInjectionMark`/`stripInjectionMark`/`ensureInjectionMark`），
 * 保证第 4 类同样幂等（⛔ 不叠加、⛔ 不互串）。
 *
 * 硬约束（M3 验收口径）：
 *  1) **每个注入块只带一个来源标记**：已带标记的文本原样返回（不重复叠加）；无标记才按调用方给的
 * 来源补一个（缺省＝代码自动注入）。⇒ 组合块（如 systemPrompt = 代码提示词 + 公告 + 用户备注）
 * 按块各自标记，⛔ 不把整条消息统一改标成"用户原文"。
 *  2) **⛔ 不互串**：代码内容不得冒充用户原文；报告转述不得冒充用户原文/代码要求。
 * 组合块由调用方逐块标记（本模块只提供 `ensureInjectionMark` 单块入口）。
 *  3) 标记只加在文本首部一次；检测用行首正则（容忍前导空白/换行），正文其它位置出现的
 *     `[...]` 不当作标记（避免把正文引用误判为来源）。
 *
 * 零 `@deepseek-ai/*` import；纯函数，永不抛。
 *
 * 统一 inject 信封（C-20261205-192 R1）：
 *  - 代码注入消息首行统一 `[代码自动注入] [fw-superagent|<kind>] <一行摘要>｜ptr=<指针>`；
 *  - kind 由 `INJECT_KIND_BY_POINT`（point 映射）/ 调用方 `injectKind` / `INJECT_KIND_BY_TEXT_PREFIX`
 *    （文本前缀兜底）**单一来源**解析；未知块不装饰（任务卡/子agent/用户块零改动）；
 *  - 幂等：已带信封 ⇒ 原样返回；`[用户原话]`/`[宿主通知]` 永不装饰；`note` 保留 `[子agent反馈]` 来源类。
 */

import { SUPERAGENT_DIR } from './workspace-root.js'

/** 三类标记 kind → 字面量（测试/看板/审计共用；⛔ 不在别处重写）。 */
export const INJECTION_SOURCE_MARKS = Object.freeze({
  code: '[代码自动注入]',
  subagent: '[子agent反馈]',
  user: '[用户原话]',
})

/** 三类 kind（顺序稳定：代码 / 子agent / 用户）。 */
export const INJECTION_SOURCE_KINDS = Object.freeze(['code', 'subagent', 'user'])

/** 三类标记字面量（顺序与 KINDS 一致）。 */
export const INJECTION_SOURCE_MARK_LIST = Object.freeze(INJECTION_SOURCE_KINDS.map((kind) => INJECTION_SOURCE_MARKS[kind]))

/** 第 4 类来源 kind：宿主原生非用户输入消息（子代理完成通知等；`agent/pre-step` 中转标注）。 */
export const INJECTION_HOST_KIND = 'host'
/** 第 4 类来源标记字面量（逐字稳定；与三类标记同一检测/幂等口径）。 */
export const INJECTION_HOST_MARK = '[宿主通知]'

/**
 * 全部标记 kind（既有三类 + 第 4 类 host；**仅本模块内部/检测用**，⛔ 不并入 KINDS/MARK_LIST）。
 * 第 4 类单列是为了保持既有三档常量的形状/顺序零变化（消费方逐字断言见 m79 测试）。
 */
const ALL_MARK_KINDS = Object.freeze([...INJECTION_SOURCE_KINDS, INJECTION_HOST_KIND])

/** 全部标记 kind → 字面量（三类 + 第 4 类单源；正则/反向索引都从这里派生，⛔ 不在别处重写字面量）。 */
const ALL_MARKS_BY_KIND = Object.freeze({ ...INJECTION_SOURCE_MARKS, [INJECTION_HOST_KIND]: INJECTION_HOST_MARK })

/** 块首个非空白位置标记检测（只认行首；⛔ 不把正文引用当来源标记）。 */
const LEADING_MARK_RE = new RegExp(
  `^\\s*\\[(${ALL_MARK_KINDS.map((kind) => ALL_MARKS_BY_KIND[kind].slice(1, -1)).join('|')})\\]`,
  'u',
)

/** 标记字面量 → kind（反向索引；未知 ⇒ ''）。 */
const KIND_OF_MARK = Object.freeze(
  Object.fromEntries(ALL_MARK_KINDS.map((kind) => [ALL_MARKS_BY_KIND[kind], kind])),
)

/** 正则捕获组（去方括号的内文）→ kind（与 KIND_OF_MARK 同源，避免两套字面量）。 */
const KIND_OF_MARK_INNER = Object.freeze(
  Object.fromEntries(ALL_MARK_KINDS.map((kind) => [ALL_MARKS_BY_KIND[kind].slice(1, -1), kind])),
)

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 文本首部是否已带来源标记；是 ⇒ 返回 kind（'code'|'subagent'|'user'|'host'），否 ⇒ ''。
 * @param {unknown} text
 * @returns {'code'|'subagent'|'user'|'host'|''}
 */
export function injectionMarkOf(text) {
  if (typeof text !== 'string' || text === '') return ''
  const match = LEADING_MARK_RE.exec(text)
  if (match === null) return ''
  // 正则捕获的是方括号内文 ⇒ 用内文反查 kind（KIND_OF_MARK 仍保留完整字面量映射供审计/测试）。
  return KIND_OF_MARK_INNER[match[1]] ?? (KIND_OF_MARK[`[${match[1]}]`] ?? '')
}

/**
 * 文本首部是否已带来源标记之一（四类：code/subagent/user/host；只认首个非空白位置）。
 * @param {unknown} text
 * @returns {boolean}
 */
export function hasInjectionMark(text) {
  return injectionMarkOf(text) !== ''
}

/**
 * 给一个注入块补来源标记（幂等：已带标记 ⇒ 原样返回，⛔ 不叠加）。
 *
 * 标记加在块首个非空白字符之前（保留原有前导缩进）；空文本原样返回。
 *
 * @param {unknown} text 注入块文本
 * @param {'code'|'subagent'|'user'|'host'} [kind] 来源类别（缺省 code；未知/非法 ⇒ code）
 * @returns {string}
 */
export function ensureInjectionMark(text, kind = 'code') {
  const raw = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
  if (raw.trim() === '') return raw
  if (hasInjectionMark(raw)) return raw
  const mark = (isObject(ALL_MARKS_BY_KIND) && typeof ALL_MARKS_BY_KIND[kind] === 'string'
    ? ALL_MARKS_BY_KIND[kind]
    : INJECTION_SOURCE_MARKS.code)
  const lead = raw.length - raw.trimStart().length
  return `${raw.slice(0, lead)}${mark} ${raw.slice(lead)}`
}

/**
 * 去掉首部来源标记（只去一个；用于诊断/去重对比，⛔ 不用于注入构造）。
 * @param {unknown} text
 * @returns {string}
 */
export function stripInjectionMark(text) {
  const raw = typeof text === 'string' ? text : ''
  const match = LEADING_MARK_RE.exec(raw)
  if (match === null) return raw
  const end = match[0].length
  return `${raw.slice(0, raw.length - raw.trimStart().length)}${raw.slice(end).replace(/^ +/u, '')}`
}

/**
 * 组合多个已标记块（块间空行）；⛔ 不做"整条消息统一补标记"——每块必须自己带标记，
 * 保证 `用户原文标记` 逐字块与代码块/子agent块不互串。
 *
 * @param {unknown[]} blocks
 * @returns {string}
 */
export function joinInjectionBlocks(blocks) {
  const rows = (Array.isArray(blocks) ? blocks : []).filter((block) => typeof block === 'string' && block.trim() !== '')
  return rows.join('\n\n')
}

// ---------------------------------------------------------------------------
// 统一 inject 信封（单一来源；C-20261205-192 R1）
//   首行：`[代码自动注入] [fw-superagent|<kind>] <一行摘要>｜ptr=<指针>`
//   - kind 只做机器分派；旧 `【进度】/【升级】/…` 标签保留在摘要内（人/模型可读语义）；
//   - key（幂等键）⛔ 不进文案（只留审计/账本）；
//   - ptr 必须是真实可读路径/树地址；无对象 ⇒ `-`（⛔ 编造）。
// ---------------------------------------------------------------------------

/** 信封 tag 前缀（逐字稳定；测试/看板/审计共用）。 */
export const INJECT_ENVELOPE_PREFIX = '[fw-superagent|'

/** 未知/无 kind 时的兜底 kind（只用于「确认是注入」的投递原语；未知块不装饰）。 */
export const INJECT_FALLBACK_KIND = 'notice'

/** kind 枚举（冻结；见 R1 §3.2）。 */
export const INJECT_KINDS = Object.freeze([
  'i1', 'i2', 'i3', 'i4', 'i5', 'i6',
  'progress', 'escalation', 'context-attribution', 'compaction', 'watchdog',
  'ctx-inject', 'ctx-skip', 'ctx-budget',
  'prompt-layers', 'milestone-hint',
  'closure', 'note', 'longrun', 'injection-blocked',
  'install-gate', 'manager-face', 'scope-binding', 'pause-audit',
  'secretary-report', 'resume', 'activation', 'handover-silent',
  'turn-error-retry', 'turn-error-escalation', 'failure-report', 'worker-no-report', 'restart-recovery',
  'notice',
  // T-20261206-684：跨 scope 依赖门开一行（注入信封 kind；⛔ 不是 events.jsonl 事件 kind、⛔ 不是 schema）。
  'scope-ready',
])

const INJECT_KIND_SET = new Set(INJECT_KINDS)

/**
 * 审计 point → kind（单一来源；链驱动/通知漏斗共用的既有 point 词）。
 * 未命中 ⇒ ''（调用方回退文本前缀表；仍未命中 ⇒ 不装饰）。
 */
export const INJECT_KIND_BY_POINT = Object.freeze({
  I1: 'i1',
  I2: 'i2',
  I3: 'i3',
  I4: 'i4',
  I5: 'i5',
  I6: 'i6',
  PROG: 'progress',
  N1: 'note',
  CTXINJECT: 'ctx-inject',
  INSTALLGATE: 'install-gate',
  'MANAGER-FACE': 'manager-face',
  SCOPECLOSURE: 'closure',
  'SCOPECLOSURE-AUDIT': 'closure',
  SCOPEBINDING: 'scope-binding',
  'PAUSE-AUDIT-REJECT': 'pause-audit',
  ESCALATION: 'escalation',
  SECREPORT: 'secretary-report',
  SECREPORT_FALLBACK: 'secretary-report',
  IDLE: 'watchdog',
  WATCHDOG: 'watchdog',
  'WATCHDOG-ATTENTION': 'watchdog',
  'WATCHDOG-SELFCHECK': 'watchdog',
  // T-20261206-684：门开一行（自定义审计 point；key 自带 `SCOPE-READY:` 前缀 ⇒ `fullKeyOf` 原样保留）。
  'SCOPE-READY': 'scope-ready',
})

/**
 * 文本前缀 → kind 兜底表（**仅当 point/显式 injectKind 都缺失时**使用；按顺序首个命中）。
 * 只收「注入消息」的头标签：任务卡/系统提示/用户原话/子agent反馈/账本通知不在表内 ⇒ 零改动。
 */
export const INJECT_KIND_BY_TEXT_PREFIX = Object.freeze([
  ['【总管回合异常未汇报】', 'turn-error-escalation'],
  ['【回合异常】', 'turn-error-retry'],
  ['【失败上报】', 'failure-report'],
  ['【执行者无报告】', 'worker-no-report'],
  ['【重启中断恢复】', 'restart-recovery'],
  ['【提示词分层｜里程碑整理', 'milestone-hint'],
  ['【提示词层】', 'prompt-layers'],
  ['【压缩代办', 'compaction'],
  ['【压缩前置', 'compaction'],
  ['【上下文划分', 'context-attribution'],
  ['【上下文陈旧', 'context-attribution'],
  ['【上下文重整', 'context-attribution'],
  ['【看护】', 'watchdog'],
  ['【无链总管】', 'watchdog'],
  ['继续：scope 未收口', 'watchdog'],
  ['【升级', 'escalation'],
  ['【进度】', 'progress'],
  ['【长命令托管', 'longrun'],
  ['【注入阻塞】', 'injection-blocked'],
  ['【授权范围收口门】', 'closure'],
  ['【安装请求', 'install-gate'],
  ['【总管面】', 'manager-face'],
  ['【建链 scope 归属】', 'scope-binding'],
  ['【暂停审核】', 'pause-audit'],
  ['【工单备注】', 'note'],
  ['【ctx 注入跳过', 'ctx-skip'],
  ['【任务 ctx 注入', 'ctx-inject'],
  ['【链结束｜总管交接】', 'i5'],
  ['【链结束｜秘书交接】', 'i5'],
  ['【链完成｜秘书报告】', 'i5'],
  ['【链废弃｜秘书报告】', 'i5'],
  ['【失败上抛', 'i6'],
  ['【T1 压缩指令】', 'i3'],
  ['【链更新｜记忆窗口已重置】', 'i4'],
  ['【总管审阅请求】', 'i1'],
])

/** 首部任一来来源标记（code/subagent/user/host；用于剥离后做前缀匹配）。 */
const LEADING_ANY_MARK_RE = new RegExp(
  `^\\s*\\[(${ALL_MARK_KINDS.map((kind) => ALL_MARKS_BY_KIND[kind].slice(1, -1)).join('|')})\\]\\s*`,
  'u',
)

/** 信封检测（只看首行；已带 ⇒ 幂等原样返回）。 */
const ENVELOPE_RE = /\[fw-superagent\|([a-z0-9-]{1,32})\]/u

/** kind 归一：合法 ⇒ 原值；未知/非法 ⇒ `fallback`（缺省 notice；传 '' ⇒ 空串表示「未知」）。 */
export function normalizeInjectKindOf(value, fallback = INJECT_FALLBACK_KIND) {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  if (INJECT_KIND_SET.has(text)) return text
  return typeof fallback === 'string' ? fallback : INJECT_FALLBACK_KIND
}

/** point → kind（未知 ⇒ ''）。 */
export function injectKindOfPoint(point) {
  const text = typeof point === 'string' ? point.trim() : ''
  if (text === '') return ''
  return Object.hasOwn(INJECT_KIND_BY_POINT, text) ? INJECT_KIND_BY_POINT[text] : ''
}

/** 文本前缀 → kind（先剥首部来源标记；未知 ⇒ ''）。 */
export function injectKindOfText(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return ''
  const body = raw.replace(LEADING_ANY_MARK_RE, '').trimStart()
  if (body === '') return ''
  for (const row of INJECT_KIND_BY_TEXT_PREFIX) {
    if (body.startsWith(row[0])) return row[1]
  }
  return ''
}

/**
 * 指针解析：显式 ptr 优先；否则按对象 id 派生**真实可读**的 state 指针；无对象 ⇒ 调用方 base 或 `-`。
 * @param {{ptr?:string, base?:string, ticketId?:string, chainId?:string, scopeId?:string}} [input]
 * @returns {string}
 */
export function injectPtrOf(input = {}) {
  const i = isObject(input) ? input : {}
  const explicit = typeof i.ptr === 'string' ? i.ptr.trim() : ''
  if (explicit !== '') return explicit
  const statePath = `${SUPERAGENT_DIR}/state.json`
  const ticketId = typeof i.ticketId === 'string' ? i.ticketId.trim() : ''
  if (ticketId !== '') return `${statePath}#tickets/${ticketId}`
  const chainId = typeof i.chainId === 'string' ? i.chainId.trim() : ''
  if (chainId !== '') return `${statePath}#chains/${chainId}`
  const scopeId = typeof i.scopeId === 'string' ? i.scopeId.trim() : ''
  if (scopeId !== '') return `${statePath}#scopes/${scopeId}`
  const base = typeof i.base === 'string' ? i.base.trim() : ''
  return base !== '' ? base : '-'
}

/** 信封头（合法 kind ⇒ `[fw-superagent|<kind>]`；未知 ⇒ notice）。 */
export function injectEnvelopeHeadOf(kind) {
  return `${INJECT_ENVELOPE_PREFIX}${normalizeInjectKindOf(kind)}]`
}

/** 首行是否已带信封。 */
export function hasInjectEnvelope(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return false
  const firstLine = raw.split('\n', 1)[0]
  return ENVELOPE_RE.test(firstLine)
}

/**
 * 解析信封（测试/诊断用）：`{kind, summary, ptr}`；未带 ⇒ null。
 * @param {unknown} text
 * @returns {{kind:string, summary:string, ptr:string}|null}
 */
export function parseInjectEnvelopeOf(text) {
  const raw = typeof text === 'string' ? text : ''
  if (raw === '') return null
  const firstLine = raw.split('\n', 1)[0]
  const match = ENVELOPE_RE.exec(firstLine)
  if (match === null) return null
  const kind = normalizeInjectKindOf(match[1], '')
  if (kind === '') return null
  const rest = firstLine.slice(match.index + match[0].length).trim()
  const ptrMatch = /｜ptr=([^\s｜]+)/u.exec(rest)
  const summary = rest.split('｜ptr=')[0].trim()
  return { kind, summary, ptr: ptrMatch === null ? '' : ptrMatch[1] }
}

/**
 * 给一个注入块补统一信封（幂等、单行头、ptr）。
 *
 * 语义：
 *  - `[用户原话]` / `[宿主通知]` ⇒ **原样返回**（⛔ 代码不冒充用户/宿主）；
 *  - `[子agent反馈]` ⇒ 只有显式 `injectKind:'note'` 才在来源标记后插信封（note 单列）；
 *  - 无 kind（point/显式/前缀表都未命中）⇒ 只补 `[代码自动注入]`（既有行为；任务卡/未知块不动）；
 *  - 已带信封 ⇒ 原样返回（⛔ 叠第二层）。
 *
 * @param {unknown} text 注入块文本
 * @param {{injectKind?:string, point?:string, injectPtr?:string, ptr?:string, base?:string,
 *   chainId?:string, ticketId?:string, scopeId?:string, summary?:string, maxChars?:number,
 *   defaultKind?:boolean}} [meta]
 *   - `summary`：显式一行摘要（缺省取正文首行；用于档案/多行块，避免改正文首行结构）
 *   - `maxChars`：整块硬上限（先截摘要，⛔ 不截 ptr）
 *   - `defaultKind:true`：无 kind 时回退 `notice`（**仅投递原语**用；普通调用不传）
 * @returns {string}
 */
export function decorateInjectText(text, meta = {}) {
  const raw = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
  if (raw.trim() === '') return raw
  const m = isObject(meta) ? meta : {}
  const markKind = injectionMarkOf(raw)
  if (markKind === 'user' || markKind === 'host') return raw
  const explicitRaw = typeof m.injectKind === 'string' ? m.injectKind.trim() : ''
  // 显式给了非法 kind ⇒ 调用方已声明「这是注入」⇒ 兜底 notice（R1 §3.2）；未给 ⇒ 不强制。
  const explicitKind = explicitRaw === ''
    ? ''
    : (normalizeInjectKindOf(explicitRaw, '') || INJECT_FALLBACK_KIND)
  // 优先级：显式 injectKind → 文本前缀（同一块的真实头标签，含 note/ctx-skip 这类 point 无法区分的场景）
  //        → point 映射（driver 通用投递）→（投递原语）notice。
  let kind = explicitKind || injectKindOfText(raw) || injectKindOfPoint(m.point)
  // `[子agent反馈]` 只有 note 单列加信封（⛔ 报告转述冒充代码注入）。
  if (markKind === 'subagent' && kind !== 'note') return raw
  if (kind === '' && m.defaultKind === true) kind = INJECT_FALLBACK_KIND
  if (kind === '') return ensureInjectionMark(raw, 'code')
  if (hasInjectEnvelope(raw)) return raw
  const ptr = injectPtrOf({ ...m, ptr: m.injectPtr ?? m.ptr })
  const head = injectEnvelopeHeadOf(kind)
  // 剥首标记（保留其前导空白/标记本身；note 保留 [子agent反馈] 来源类）
  let sourceRaw = raw
  if (markKind === '') sourceRaw = ensureInjectionMark(raw, 'code')
  const markMatch = LEADING_ANY_MARK_RE.exec(sourceRaw)
  if (markMatch === null) return ensureInjectionMark(raw, 'code')
  const lead = `${markMatch[0].replace(/\s+$/u, '')} `
  const body = sourceRaw.slice(markMatch[0].length)
  if (body === '') return raw
  const newlineAt = body.indexOf('\n')
  const firstLine = newlineAt < 0 ? body : body.slice(0, newlineAt)
  const rest = newlineAt < 0 ? '' : body.slice(newlineAt)
  const explicitSummary = typeof m.summary === 'string' ? m.summary.replace(/\s+/gu, ' ').trim() : ''
  const summaryRaw = explicitSummary !== '' ? explicitSummary : firstLine
  const suffix = `｜ptr=${ptr}`
  const maxChars = Number.isInteger(m.maxChars) && m.maxChars > 0 ? m.maxChars : 0
  let summary = summaryRaw
  if (maxChars > 0) {
    const fixed = lead.length + head.length + 1 + suffix.length
    const avail = maxChars - fixed
    if (summary.length > Math.max(0, avail - 1)) summary = `${summary.slice(0, Math.max(0, avail - 1))}…`
  }
  const line = `${lead}${head} ${summary}${suffix}`
  if (explicitSummary !== '') {
    // 摘要与正文分离：正文另起一行（档案/多行块保持原结构）。
    const trimmedBody = body.startsWith('\n') ? body.slice(1) : body
    return `${line}\n${trimmedBody}`
  }
  return `${line}${rest}`
}
