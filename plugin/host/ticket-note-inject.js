import { textOf } from './status-normalize.js'
// 注入来源标记：工单备注由 lead/总管填写后注入 ⇒ `[子agent反馈]`
// （非插件代码生成、非用户逐字；⛔ 不冒充用户原文）。
import { INJECTION_SOURCE_MARKS } from './injection-source.js'
/**
 * ticket-note-inject.js — 早期版本 / 0.6.33 Ring2 ⑧（二选一 ①：补 hook）。
 *
 * 背景（缺口）：`superagent_ticket_note` 旧实现只把 note push 进 `ticket.notes` + 写 `ticket/note`
 * 事件，**运行中执行者（worker）收不到**——note 要等换轮/重试时由上游任务卡带上。用户补充的
 * 上下文（修改验收口径/补充线索）在运行中丢失本轮信息窗口。
 *
 * 方案（任务卡二选一，选 ① 补 hook；理由：note 的语义是"给正在干活的人补上下文"，仅文档说明
 * 不能解决运行中丢失；hook 复用既有 `chainDriver.injectOnce`（幂等 + 冷唤醒 + 失败可重试）风险低）：
 *  - 仅当票 `status === 'running'` 且 `workerSessionId` 非空 ⇒ 注入一行
 *    `【工单备注】<text>`（换行归一为空格；≤MAX 字截断）；
 *  - 其它状态 / 无运行中 worker ⇒ 只入账本（`skipped`），换轮时任务卡仍会带上 notes；
 *  - 幂等键 `N1:<ticketId>:n<noteIndex>`：同一 note 重复触发被 injectOnce 持久化去重（`ticket.flow.injections`）；
 *  - fail-soft：injectOnce 抛错/失败 ⇒ 结构化 `{ok:false, code}` 返回、**不抛**，`ticket_note` 工具仍成功；
 *  - 零 `@deepseek-ai/*` import；工厂 + 注入 IO ⇒ 单测 mock `injectOnce` 断言。
 */

/** 注入行前缀（稳定字符串；口径/测试共用）。 */
export const TICKET_NOTE_INJECTION_PREFIX = '【工单备注】'
/** 注入文本上限（一行摘要；完整 note 始终在账本 `ticket.notes`）。 */
const TICKET_NOTE_INJECTION_MAX = 800

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * 早期版本 R3 P2-2：单行化 + **截断统计**（不再静默截断）。
 * - `originalChars` = 空白归一（`\s+`→空格 + trim）后的**原始字符数**（截断判断的输入长度）；
 * - `truncated` = 是否因上限被截断（末字符改 `…`，总长仍 ≤ limit）；
 * - `text` = 实际注入正文（空 note ⇒ ''）。
 * @param {unknown} value
 * @param {number} [max]
 * @returns {{text:string, truncated:boolean, originalChars:number}}
 */
export function analyzeNote(value, max = TICKET_NOTE_INJECTION_MAX) {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  const limit = Number.isInteger(max) && max > 1 ? max : TICKET_NOTE_INJECTION_MAX
  const truncated = raw.length > limit
  const text = raw === '' ? '' : (truncated ? `${raw.slice(0, limit - 1)}…` : raw)
  return { text, truncated, originalChars: raw.length }
}

/** 单行化（空白归一 + 截断）；保留旧内部调用形状（正文串）。 */
function oneLineNote(value, max = TICKET_NOTE_INJECTION_MAX) {
  return analyzeNote(value, max).text
}

/** 注入文本：`[子agent反馈]【工单备注】<text>`（空 text ⇒ ''）。 */
export function buildTicketNoteInjectionText(noteText) {
  const line = oneLineNote(noteText)
  return line === '' ? '' : `${INJECTION_SOURCE_MARKS.subagent}${TICKET_NOTE_INJECTION_PREFIX}${line}`
}

/**
 * 幂等键（同一票同一 note 序号 ⇒ 同 key；`noteIndex` 缺省=0）。
 * @param {{ticketId?:string, noteIndex?:number}} input
 * @returns {string}
 */
export function noteInjectionKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticketId = textOf(i.ticketId) || '?'
  const noteIndex = Number.isInteger(i.noteIndex) && i.noteIndex > 0 ? i.noteIndex : 0
  return `N1:${ticketId}:n${noteIndex}`
}

/**
 * 创建「工单备注 ⇒ 运行中 worker」注入器（注入 IO 可 mock；永不抛）。
 *
 * @param {object} deps
 * @param {(input:object)=>Promise<object>} deps.injectOnce `chainDriver.injectOnce`（幂等 + 冷唤醒）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {{notifyNoteAdded:(input:object)=>Promise<object>}}
 */
export function createTicketNoteInjector(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const injectOnceFn = typeof d.injectOnce === 'function' ? d.injectOnce : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}

  /**
   * note 写入后调用：运行中 worker ⇒ 注入一行【工单备注】；否则只入账本。
   *
   * 早期版本 R3 P2-2：返回值新增截断统计（**不再静默截断**）——
   * `truncated`（是否截断）+ `originalChars`（单行化原始字符数）；所有路径（成功/跳过/失败）
   * 都带该统计，调用方（`superagent_ticket_note` ⇒ `noteInjection`）可如实告知模型/用户。
   *
   * @param {object} input `{workspace, ticket:{id,status,workerSessionId,chainId?,title?}, note:{text,at?},
   *   noteIndex?, originSessionId?}`
   * @returns {Promise<{ok:boolean, injected:boolean, skipped?:string, deduped?:boolean,
   *   code?:string, key?:string, target?:string, mode?:string,
   *   truncated:boolean, originalChars:number}>}
   */
  async function notifyNoteAdded(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const ticket = isObject(i.ticket) ? i.ticket : {}
    const ticketId = textOf(ticket.id) || textOf(i.ticketId)
    const note = isObject(i.note) ? i.note : {}
    const stats = analyzeNote(note.text ?? i.text)
    const statsFields = { truncated: stats.truncated, originalChars: stats.originalChars }
    const text = buildTicketNoteInjectionText(note.text ?? i.text)
    const status = textOf(ticket.status)
    const workerSessionId = textOf(ticket.workerSessionId)
    if (text === '') return { ok: true, injected: false, skipped: 'empty-note', ...statsFields }
    if (status !== 'running') return { ok: true, injected: false, skipped: 'not-running', ...statsFields }
    if (workerSessionId === '') return { ok: true, injected: false, skipped: 'no-worker-session', ...statsFields }
    if (ticketId === '') return { ok: true, injected: false, skipped: 'bad-ticket', ...statsFields }
    if (workspace === '') return { ok: false, injected: false, skipped: 'no-workspace', code: 'no-workspace', ...statsFields }
    const key = noteInjectionKeyOf({ ticketId, noteIndex: i.noteIndex })
    if (injectOnceFn === undefined) {
      traceFn(`ticket note inject ${ticketId}: no injector`)
      return { ok: false, injected: false, code: 'no-injector', key, ...statsFields }
    }
    try {
      const result = await injectOnceFn({
        workspace,
        point: 'N1',
        key,
        subject: ticketId,
        ticketId,
        ...(textOf(ticket.chainId) === '' ? {} : { chainId: textOf(ticket.chainId) }),
        targetSessionId: workerSessionId,
        targetRole: 'executor',
        text,
        // 幂等记录落工单（`ticket.flow.injections`，与 PROG worker 注入同源账本）。
        store: 'ticket',
      })
      const ok = result?.ok === true
      const injected = ok && result?.injected !== false
      const deduped = result?.reason === 'deduped'
      if (ok !== true) {
        traceFn(`ticket note inject ${ticketId}: failed ${textOf(result?.code) || 'inject-failed'}`)
        return { ok: false, injected: false, code: textOf(result?.code) || 'inject-failed', key, target: workerSessionId, ...statsFields }
      }
      return {
        ok: true,
        injected,
        ...(deduped ? { deduped: true } : {}),
        key: textOf(result?.key) || key,
        target: textOf(result?.target) || workerSessionId,
        ...(textOf(result?.mode) === '' ? {} : { mode: textOf(result.mode) }),
        ...statsFields,
      }
    } catch (error) {
      // fail-soft：注入失败不阻断 note 入账本/工具成功。
      traceFn(`ticket note inject ${ticketId}: threw ${String(error).slice(0, 160)}`)
      return { ok: false, injected: false, code: 'inject-failed', key, ...statsFields }
    }
  }

  return { notifyNoteAdded }
}

// ---------------------------------------------------------------------------
// D95-3
// 派单卡「票面备注与裁决（派单快照）」段（纯函数；单一来源＝本模块，`workers.js` 只接线）。
//
// 目标：派单时由代码把「票面 notes（含 lead 裁决 note）」+「pendingDecision 摘要」注入执行者
// 任务卡/brief，执行者**动工前直接看到**，不依赖卡面「动工前必读」指令。
//
// 口径（lead R3 裁决，早期）：
//  - 取**最新 N=3** 条手写备注；`kind:'spec'` / `auto:true` 的环 SPEC 自动注**排除**
//    （其标题/任务/交付/原话已在卡的 `## 用户原文`/`## 任务说明`，重复占预算）；
//  - 单条正文 ≤200 字符、整段 ≤600 字符；超限**截断并标注**（`…` + 「另有 K 条较早备注未展开」；
// 原文始终留在票面 `ticket.notes` 账本，⛔ 不丢）；
//  - 段头 `[代码自动注入]`（插件代码生成），每行 `【工单备注】[<at>] 来源=<sessionId 前 8> <text>`
//    ——⛔ 不再叠加 `[子agent反馈]`/`用户原文标记`（口径 ③：note 由 lead/总管写入、不是子 agent 转述，
// 更不是用户逐字）；
//  - `pendingDecision` 如实标 **【待裁】**（⛔ 不写"已裁决"），来源=ticket.pendingDecision；
//  - **只用数据自带 `at`**（note.at / pendingDecision.at），⛔ 不用墙钟
//    （否则派单卡不再逐字确定，破坏 m82 rB4-06「同输入重复构建逐字一致」）；
//  - 段内按 `(at|text 单行归一)` 去重；跨派单**不持久化**（每次派单是该 attempt 的新上下文）；
//  - 脏数据（非数组/非对象/空 text/抛错 getter）⇒ 返回 `''`（fail-soft，不阻断派单；无 IO）；
//  - ⛔ 不改 state/事件/settings/工具，不新增预算体系（整段上限即本模块常量）。
// ---------------------------------------------------------------------------

/** 段头（稳定锚点；`workers.js` 幂等守卫与测试共用）。 */
export const BRIEF_NOTES_SECTION_HEAD = '[代码自动注入] ## 票面备注与裁决（派单快照）'
/** 展示条数上限（最新 N 条）。 */
export const BRIEF_NOTES_SHOW_MAX = 3
/** 单条备注正文字符上限。 */
export const BRIEF_NOTE_TEXT_MAX = 200
/** 整段字符上限（含段头/行前缀/尾部标注）。 */
export const BRIEF_SECTION_MAX_CHARS = 600
/** 备注正文压缩下限（整段超限时逐轮压缩用；⛔ 低于此值不再压）。 */
const BRIEF_NOTE_TEXT_MIN = 40
/** 待裁问题/单个选项/建议的初始上限与压缩下限。 */
const BRIEF_PENDING_QUESTION_MAX = 200
const BRIEF_PENDING_ITEM_MAX = 60
const BRIEF_PENDING_MIN = 12
/** 来源会话标记最长显示长度（`sessionId` 前 8）。 */
const BRIEF_SOURCE_TAG_MAX = 8
/** 时间戳字段最长显示长度（防脏数据撑爆段）。 */
const BRIEF_AT_MAX = 40

/** 单行化（空白归一 + trim；非字符串 ⇒ ''）。 */
function oneLineBrief(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/** 单行化 + 按字符裁剪（尾部 `…`；用于时间/来源等短字段）。 */
function clipBriefChars(value, max) {
  const text = oneLineBrief(value)
  const limit = Number.isInteger(max) && max > 0 ? max : 0
  if (text === '' || limit === 0 || text.length <= limit) return text
  return `${text.slice(0, limit - 1)}…`
}

/**
 * 来源会话短标记（`sessionId` 前 8 位的**可区分片段**）。
 *
 * 真机 sessionId 形如 `session-6b3c62d6-6135-43c4`：恒定前缀 `session-` 恰好占满前 8 位 ⇒
 * 逐字取前 8 会全部渲染成 `来源=session-`（零区分力）。故去掉恒定 `session-`/`worker-` 前缀后
 * 取前 8 位；无该前缀/短 id 原样截前 8。
 * @param {unknown} value
 * @returns {string} '' = 未记录
 */
function briefSourceTagOf(value) {
  const text = oneLineBrief(value)
  if (text === '') return ''
  return text.replace(/^(?:session|worker)-/i, '').slice(0, BRIEF_SOURCE_TAG_MAX)
}

/**
 * 归一票面备注 → 展示行（**最新在前**；排除 SPEC 自动注；段内去重；返回省略条数）。
 *
 * @param {unknown} notes 票面 `ticket.notes`（`[{at,text,sessionId,kind?,auto?}]`）
 * @param {number} showMax 展示条数上限
 * @returns {{rows:Array<{at:string,sessionId:string,text:string}>, omitted:number}}
 */
function collectBriefNoteRows(notes, showMax) {
  const list = Array.isArray(notes) ? notes : []
  const seen = new Set()
  const rows = []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const note = list[index]
    if (note === null || typeof note !== 'object' || Array.isArray(note)) continue
    if (note.kind === 'spec' || note.auto === true) continue
    const text = oneLineBrief(note.text)
    if (text === '') continue
    const at = clipBriefChars(note.at, BRIEF_AT_MAX)
    const sessionId = briefSourceTagOf(note.sessionId)
    const key = `${at}|${text}`
    if (seen.has(key)) continue
    seen.add(key)
    rows.push({ at, sessionId, text })
  }
  return { rows: rows.slice(0, showMax), omitted: Math.max(0, rows.length - showMax) }
}

/**
 * 归一 `pendingDecision`（如实标「待裁」；空 question/非对象 ⇒ undefined）。
 * @param {unknown} pendingDecision
 * @returns {{question:string, options:string[], recommendation:string, at:string}|undefined}
 */
function collectBriefPending(pendingDecision) {
  if (pendingDecision === null || typeof pendingDecision !== 'object' || Array.isArray(pendingDecision)) return undefined
  const question = oneLineBrief(pendingDecision.question)
  if (question === '') return undefined
  const options = Array.isArray(pendingDecision.options)
    ? pendingDecision.options.map((item) => oneLineBrief(item)).filter((item) => item !== '').slice(0, 5)
    : []
  return {
    question,
    options,
    recommendation: oneLineBrief(pendingDecision.recommendation),
    at: clipBriefChars(pendingDecision.at, BRIEF_AT_MAX),
  }
}

/** 可压缩文本体（每轮按最富余者压缩；`max`=初始上限、`min`=压缩下限）。 */
function briefBodiesOf(rows, pending, noteMax) {
  const bodies = []
  const entries = []
  for (const row of rows) {
    const bodyIndex = bodies.length
    bodies.push({ text: row.text, max: noteMax, min: Math.min(BRIEF_NOTE_TEXT_MIN, noteMax) })
    entries.push({ kind: 'note', bodyIndex, at: row.at, source: row.sessionId === '' ? '未记录' : row.sessionId })
  }
  if (pending !== undefined) {
    const questionIndex = bodies.length
    bodies.push({
      text: pending.question,
      max: BRIEF_PENDING_QUESTION_MAX,
      min: Math.min(BRIEF_PENDING_MIN, BRIEF_PENDING_QUESTION_MAX),
    })
    const optionIndexes = pending.options.map((option) => {
      const index = bodies.length
      bodies.push({ text: option, max: BRIEF_PENDING_ITEM_MAX, min: Math.min(BRIEF_PENDING_MIN, BRIEF_PENDING_ITEM_MAX) })
      return index
    })
    let recommendationIndex
    if (pending.recommendation !== '') {
      recommendationIndex = bodies.length
      bodies.push({
        text: pending.recommendation,
        max: BRIEF_PENDING_ITEM_MAX,
        min: Math.min(BRIEF_PENDING_MIN, BRIEF_PENDING_ITEM_MAX),
      })
    }
    entries.push({
      kind: 'pending',
      questionIndex,
      optionIndexes,
      ...(recommendationIndex === undefined ? {} : { recommendationIndex }),
      at: pending.at,
    })
  }
  return { bodies, entries }
}

/**
 * 渲染段正文（段头 + 备注行 + 待裁行；不含尾部标注）。纯函数，永不抛。
 * @param {object[]} entries
 * @param {{text:string,max:number,min:number}[]} bodies
 * @param {number[]} caps 各 body 当前字符上限
 * @returns {string}
 */
function renderBriefSection(entries, bodies, caps) {
  const lines = [BRIEF_NOTES_SECTION_HEAD]
  const clipped = (index) => analyzeNote(bodies[index].text, Math.max(2, caps[index])).text
  for (const entry of entries) {
    if (entry.kind === 'note') {
      lines.push(`${TICKET_NOTE_INJECTION_PREFIX}[${entry.at === '' ? '时间未记录' : entry.at}] 来源=${entry.source} ${clipped(entry.bodyIndex)}`)
      continue
    }
    const pieces = [`【待裁】${clipped(entry.questionIndex)}`]
    if (entry.optionIndexes.length > 0) pieces.push(`选项：${entry.optionIndexes.map((index) => clipped(index)).join(' / ')}`)
    if (entry.recommendationIndex !== undefined) pieces.push(`建议：${clipped(entry.recommendationIndex)}`)
    pieces.push(`（at=${entry.at === '' ? '时间未记录' : entry.at}；来源=ticket.pendingDecision；截至派单仍待裁）`)
    lines.push(pieces.join('｜'))
  }
  return lines.join('\n')
}

/**
 * 构造执行者派单卡「票面备注与裁决（派单快照）」段（纯函数，永不抛）。
 *
 * 触发：有可展示的手写备注 或 有 `pendingDecision.question`；否则返回 `''`（调用方不追加，
 * 不出现空标题/空段）。展示口径见文件头 D95-3 段；整段自限 `BRIEF_SECTION_MAX_CHARS`，
 * 超限按「最富余 body 先压」确定性地压缩并标 `…`；仍有省略条数则尾行标「另有 K 条…」。
 *
 * @param {unknown} notes 票面 `ticket.notes`
 * @param {unknown} pendingDecision 票面 `ticket.pendingDecision`
 * @param {{limit?:number, showMax?:number, noteTextMax?:number}} [options] 覆写（测试/未来口径用，缺省即本模块常量）
 * @returns {string} 段文本（不含首尾多余空行）；'' = 不注入
 */
export function buildTicketNotesCardSection(notes, pendingDecision, options = {}) {
  try {
    const opts = isObject(options) ? options : {}
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : BRIEF_SECTION_MAX_CHARS
    const showMax = Number.isInteger(opts.showMax) && opts.showMax > 0 ? opts.showMax : BRIEF_NOTES_SHOW_MAX
    const noteMax = Number.isInteger(opts.noteTextMax) && opts.noteTextMax > 0 ? opts.noteTextMax : BRIEF_NOTE_TEXT_MAX
    const collected = collectBriefNoteRows(notes, showMax)
    const pending = collectBriefPending(pendingDecision)
    if (collected.rows.length === 0 && pending === undefined) return ''
    const { bodies, entries } = briefBodiesOf(collected.rows, pending, noteMax)
    // 尾部标注最坏长度预留（省略条数 + 截断说明）⇒ 保证最终整段 ≤ limit。
    const worstTailParts = []
    if (collected.omitted > 0) worstTailParts.push(`另有 ${collected.omitted} 条较早备注未展开`)
    worstTailParts.push('截断处标 …')
    const worstTail = `（${worstTailParts.join('；')}；原文见票面 notes 账本）`
    const budget = Math.max(0, limit - worstTail.length - 1)
    const caps = bodies.map((body) => Math.min(body.max, body.text.length))
    let rendered = renderBriefSection(entries, bodies, caps)
    for (let round = 0; round < 16 && rendered.length > budget; round += 1) {
      let pick = -1
      let spare = 0
      for (let index = 0; index < bodies.length; index += 1) {
        const room = caps[index] - bodies[index].min
        if (room > spare) { spare = room; pick = index }
      }
      if (pick < 0) break
      const over = rendered.length - budget
      caps[pick] = Math.max(bodies[pick].min, caps[pick] - Math.max(1, over))
      rendered = renderBriefSection(entries, bodies, caps)
    }
    const truncated = bodies.some((body, index) => caps[index] < body.text.length)
    const tailParts = []
    if (collected.omitted > 0) tailParts.push(`另有 ${collected.omitted} 条较早备注未展开`)
    if (truncated) tailParts.push('截断处标 …')
    const tail = tailParts.length === 0 ? '' : `（${tailParts.join('；')}；原文见票面 notes 账本）`
    let text = tail === '' ? rendered : `${rendered}\n${tail}`
    if (text.length > limit) text = `${text.slice(0, Math.max(0, limit - 1))}…`
    return text
  } catch {
    // fail-soft：脏数据/抛错 getter ⇒ 不注入（⛔ 不阻断派单）。
    return ''
  }
}
