/**
 * message-source-marker.js — 早期版本 R1（F15）消息来源标记：`agent/pre-step` **中转标注**。
 *
 * 用户原文（逐字，⛔ 不改写）：
 *  - R785（`早期证据目录`，seq=82452）：
 *  - R786（同文件 `:137`，seq=82517）：「改不了宿主是吧。可以想办法中间中转一下在开头或者结尾标注一下吗？」
 *
 * 做法（写死口径＝`早期证据目录` §4）：
 *  - 在 `agent/pre-step` 的 decision.messages（inbox claim 后的本回合消息）里，对 `role==='user'` 消息
 * 按 **source.kind/结构化来源**分类；只对宿主原生非用户输入在**首个 text block 开头**插来源标记：
 *      · `source.kind='subagent-settled'`（宿主子代理完成通知）⇒ `[宿主通知] `；
 *      · `source.kind='agent-message'` 且正文首行 `Agent <name> sent a message:`（宿主转达子代理）⇒ `[子agent反馈] `；
 *  - 真实用户输入（`source.kind='user'`/缺 source/kind 空）**一字不改**（输入框=唯一真源）；
 *  - 插件自有注入（`source.superagent` 存在 / `kind` 以 `plugin:` 开头）不改写（创建时已 self-mark）；
 *  - 识别不可靠/其它 kind ⇒ **不改**（绝不误标），只计 unknown 走 trace；
 *  - ⛔ 不做 UI 徽标（`plugin/client.js` 零改）；⛔ 不改真实用户消息；⛔ 不伪造。
 *
 * 宿主契约依据（存档副本实读）：`早期证据目录`
 * （`agent/pre-step` waterfall payload.messages=claimed inbox；监听器签名 `(payload, next)`）与 `:846-879`
 * （`step(decision)` 把 decision.messages 逐条 append 成 `user/message` ⇒ 改写会进入会话历史/UI）。
 * 装后真机须复验「宿主通知确实经 pre-step 数组、改写持久可见」（转 followup 验收项）。
 *
 * 本模块零 `@deepseek-ai/*` import、纯函数 + 工厂；handler 全程 fail-soft（异常只 trace，不阻断回合）。
 */
import {
  INJECTION_HOST_KIND,
  ensureInjectionMark,
  hasInjectionMark,
} from './injection-source.js'

/** 宿主转达子代理消息正文首行模板（dsh-subagent continuation-messages；与 chain-provenance.js:91 同源语义）。 */
const AGENT_MESSAGE_HEAD_RE = /^Agent\s+\S+\s+sent a message:/u

/** trace 行前缀（口径写死；每次 pre-step 至多一行，仅 `changed>0 || unknown>0` 才输出）。 */
const TRACE_PREFIX = 'message-source pre-step:'

/** 分类矩阵常量（handler/测试/审阅共用；⛔ 不在别处重写判定）。 */
export const MESSAGE_SOURCE_CATEGORIES = Object.freeze({
  host: 'host',
  subagent: 'subagent',
  plugin: 'plugin',
  realUser: 'real-user',
  other: 'other',
  skip: 'skip',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * 取消息正文：content 为字符串（兼容形态）⇒ 整串；数组 ⇒ 第一个 `{type:'text',text}` block。
 * @param {object} message
 * @returns {{text:string|null, textIndex:number, textContainer:'array'|'string'|''}}
 */
function textContentOf(message) {
  const content = message?.content
  if (typeof content === 'string') return { text: content, textIndex: -1, textContainer: 'string' }
  if (!Array.isArray(content)) return { text: null, textIndex: -1, textContainer: '' }
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index]
    if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
      return { text: block.text, textIndex: index, textContainer: 'array' }
    }
  }
  return { text: null, textIndex: -1, textContainer: '' }
}

/**
 * 单条消息来源分类（纯函数，永不抛；分类矩阵见 `早期证据目录` §4.1）。
 *
 * 判定顺序（与计划一致；命中即停）：
 * 非 user 角色 ⇒ skip；插件注入（source.superagent / kind 前缀 plugin）⇒ plugin；
 *  kind='user'/缺省/空 ⇒ real-user；kind='subagent-settled' ⇒ host；
 *  kind='agent-message' 且首行 `Agent … sent a message:` ⇒ subagent，无首行 ⇒ other(unknown)；
 *  kind='runtime-context' ⇒ other（宿主运行时上下文投影，非用户消息，不计 unknown）；
 * 其余 kind（system-prompt/skill-catalog/compact-checkpoint/未知）⇒ other（计 unknown）。
 *
 * `marked` = 正文首个非空白位置已带四类来源标记之一（幂等判定在 handler 里做，分类本身不受其影响）。
 *
 * @param {unknown} message
 * @returns {{category:'host'|'subagent'|'plugin'|'real-user'|'other'|'skip',
 *   countUnknown:boolean, marked:boolean, text:string|null, textIndex:number,
 *   textContainer:'array'|'string'|''}}
 */
export function classifyMessageSource(message) {
  const empty = { category: MESSAGE_SOURCE_CATEGORIES.skip, countUnknown: false, marked: false, text: null, textIndex: -1, textContainer: '' }
  try {
    if (!isObject(message) || message.role !== 'user') return empty
    const source = isObject(message.source) ? message.source : null
    const kind = textOf(source?.kind)
    const { text, textIndex, textContainer } = textContentOf(message)
    const marked = text === null ? false : hasInjectionMark(text)
    const base = { countUnknown: false, marked, text, textIndex, textContainer }
    // #3 插件自有注入（创建时已 self-mark；未带标记也只记 unknown，⛔ 不重标/不改写）。
    if (source !== null && isObject(source.superagent)) return { ...base, category: MESSAGE_SOURCE_CATEGORIES.plugin, countUnknown: marked !== true }
    if (kind.startsWith('plugin:') === true) return { ...base, category: MESSAGE_SOURCE_CATEGORIES.plugin, countUnknown: marked !== true }
    // #4 真实用户输入（输入框=唯一真源；source.kind='user'/缺 source/kind 空）。
    if (kind === 'user' || kind === '') return { ...base, category: MESSAGE_SOURCE_CATEGORIES.realUser }
    // #5 宿主原生子代理完成通知。
    if (kind === 'subagent-settled') return { ...base, category: MESSAGE_SOURCE_CATEGORIES.host }
    // #6/#7 宿主转达子代理（首行模板可判定）/ 其它 agent-message（插件 relay 或不可判定）。
    if (kind === 'agent-message') {
      const head = text === null ? '' : text.trimStart()
      if (AGENT_MESSAGE_HEAD_RE.test(head)) return { ...base, category: MESSAGE_SOURCE_CATEGORIES.subagent }
      return { ...base, category: MESSAGE_SOURCE_CATEGORIES.other, countUnknown: true }
    }
    // #8 宿主运行时上下文投影（非用户消息；不改、不计 unknown）。
    if (kind === 'runtime-context') return { ...base, category: MESSAGE_SOURCE_CATEGORIES.other }
    // #9 其余 kind（system-prompt/skill-catalog/compact-checkpoint/未知）⇒ 不改 + unknown。
    return { ...base, category: MESSAGE_SOURCE_CATEGORIES.other, countUnknown: true }
  } catch {
    return empty
  }
}

/**
 * 不可变更新：只替换正文（数组 ⇒ 第一个 text block；字符串 ⇒ 整串），其余 block/字段原样保留。
 * ⛔ 不原地 mutate（插件消息常见 `Object.freeze`，见 `workers.js:719-732`）。
 * @param {object} message
 * @param {{textContainer:'array'|'string'|''}} info
 * @param {string} markedText
 * @returns {object} 新消息对象（容器不可判定时原样返回）
 */
function withMarkedText(message, info, markedText) {
  if (info.textContainer === 'string') return { ...message, content: markedText }
  if (info.textContainer === 'array') {
    const content = Array.isArray(message.content) ? message.content : []
    const nextContent = content.map((block, index) => (index === info.textIndex ? { ...block, text: markedText } : block))
    return { ...message, content: nextContent }
  }
  return message
}

/**
 * `agent/pre-step` 中转标注 handler 工厂（独立 handler；可单测）。
 *
 * 契约（DSH dsh-agent-loop preStep，源码实读见模块头）：
 *  - waterfall 监听器签名 `(payload, next)`；`next()` 拿默认 decision `{kind:'enter', messages:[…]}`；
 *  - 本 handler 只改写 decision.messages 中可判定来源的 role='user' 消息正文；**零改动 ⇒ 原样返回同一 decision**；
 *  - `decision` 非对象 / `kind==='reject'` ⇒ 原样返回；
 *  - 全程 fail-soft：分类/改写异常 ⇒ trace + 原样返回 decision（永不阻断回合）；`next()` 抛错 ⇒ trace +
 * 返回最小 `{kind:'enter',messages:[]}`（无 decision 可"原样"；保证不向宿主抛异常，ENV-3 口径）。
 *
 * trace（每次 pre-step 至多一行；`changed>0 || unknown>0` 才输出，口径写死）：
 * `message-source pre-step: role=user total=<n> host=<h> subagent=<s> plugin=<p> realUser=<r> unknown=<u> changed=<c>`
 *
 * @param {{trace?:Function, resolveWorkspace?:(agent:object)=>string|undefined}} [deps]
 *   `resolveWorkspace` 当前实现不需要（标记只看消息本身），保留注入位供后续环/诊断使用。
 * @returns {(payload:object, next:Function)=>Promise<object>}
 */
export function createSourceMarkerPreStepHandler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  /** trace 只是留痕通道：trace 自身抛错不得影响 handler（C8）。 */
  const safeTrace = (line) => {
    try { traceFn(line) } catch { /* never breaks the turn */ }
  }
  return async function sourceMarkerPreStepHandler(payload, next) {
    void payload
    let decision
    try {
      decision = typeof next === 'function' ? await next() : { kind: 'enter', messages: [] }
    } catch (error) {
      safeTrace(`${TRACE_PREFIX} failed next(): ${error instanceof Error ? error.message : String(error)}`)
      return { kind: 'enter', messages: [] }
    }
    try {
      if (!isObject(decision) || decision.kind === 'reject') return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      const counts = { host: 0, subagent: 0, plugin: 0, realUser: 0, other: 0 }
      let total = 0
      let unknown = 0
      let changed = 0
      let nextMessages = messages
      for (let index = 0; index < messages.length; index += 1) {
        const message = messages[index]
        const info = classifyMessageSource(message)
        if (info.category === MESSAGE_SOURCE_CATEGORIES.skip) continue
        total += 1
        if (info.category === MESSAGE_SOURCE_CATEGORIES.host) counts.host += 1
        else if (info.category === MESSAGE_SOURCE_CATEGORIES.subagent) counts.subagent += 1
        else if (info.category === MESSAGE_SOURCE_CATEGORIES.plugin) counts.plugin += 1
        else if (info.category === MESSAGE_SOURCE_CATEGORIES.realUser) counts.realUser += 1
        else counts.other += 1
        // #2 已带四类来源标记 ⇒ 幂等跳过（⛔ 不叠加）；#4 真实用户 ⇒ 一字不改；#7/#8/#9 ⇒ 不改。
        if (info.marked === true) continue
        if (info.category === MESSAGE_SOURCE_CATEGORIES.realUser) continue
        if (info.category === MESSAGE_SOURCE_CATEGORIES.other) {
          if (info.countUnknown === true) unknown += 1
          continue
        }
        // #3 插件注入未 self-mark：不改写，只计 unknown（绝不误标）。
        if (info.category === MESSAGE_SOURCE_CATEGORIES.plugin) {
          if (info.countUnknown === true) unknown += 1
          continue
        }
        // #5/#6 宿主通知/转达：正文不可用（无 text block/空文本）⇒ 不改 + unknown。
        if (info.text === null || info.text.trim() === '') {
          unknown += 1
          continue
        }
        const markKind = info.category === MESSAGE_SOURCE_CATEGORIES.host ? INJECTION_HOST_KIND : 'subagent'
        const markedText = ensureInjectionMark(info.text, markKind)
        if (markedText === info.text) {
          unknown += 1
          continue
        }
        if (nextMessages === messages) nextMessages = messages.slice()
        nextMessages[index] = withMarkedText(message, info, markedText)
        changed += 1
      }
      if (changed > 0 || unknown > 0) {
        safeTrace(
          `${TRACE_PREFIX} role=user total=${total} host=${counts.host} subagent=${counts.subagent}`
          + ` plugin=${counts.plugin} realUser=${counts.realUser} unknown=${unknown} changed=${changed}`,
        )
      }
      if (changed === 0) return decision
      return { ...decision, messages: nextMessages }
    } catch (error) {
      safeTrace(`${TRACE_PREFIX} failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  }
}
