/**
 * handover-silent.js — handover 后**旧 lead 会话静默指令**（机制 A；无状态、纯逻辑 + IO 注入）。
 *
 *


 *
 * 语义（A 通道 = 既有 inbox→pre-step，**不唤醒**）：
 *  - 旧 lead live 且 `status==='running'` ⇒ `agent.steer(message)`（当前轮尽快看到）；
 *  - live 且 idle ⇒ `agent.inject(message)`（只入 next-step inbox，**⛔ 不起轮**）；
 *  - 非 live / 找不到 agent ⇒ `{ok:false, code:'old-session-not-live'}`（⛔ 冷唤醒/⛔ resume/⛔ followup）。
 *
 * 幂等：消息 id 唯一来源 `<chainId>:<cursor>:<fromSessionId>`（= handover 迁移 id），宿主持久化在会话日志
 * `user/message.id`，可 grep/对账；**不落 state**（投递门控见 `handover.js` 的 `scopeLeadChangedNow` 事务实测）。
 *
 * ⛔ 边界：不写 state/不落事件/不读配置/零宿主包 import；永不抛（异常归一为 code）。
 */

import { decorateInjectText } from './injection-source.js'

/** 静默消息 id 前缀（单一来源；测试/审计对账用）。 */
export const HANDOVER_SILENT_MESSAGE_PREFIX = 'superagent:handover-silent:'

/** 文案上限（字符；有界长度，⛔ 让会话 id 异常长时炸上下文）。 */
export const HANDOVER_SILENT_MAX_CHARS = 1000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 字符串归一（非字符串 ⇒ ''；去首尾空白）。 */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 单行归一（空白折叠，⛔ 含换行）。 */
function singleLineOf(value) {
  return textOf(value).replace(/\s+/gu, ' ')
}

/**
 * 静默指令文案（**唯一构造点**，逐字）。
 *
 * `[代码自动注入] 已交接给新会话 <toSessionId>（<at>）；本会话进入静默只读：⛔ 不再派单/审阅/改链票/改状态；仅回答用户直接提问。`
 *
 * @param {{toSessionId?:string, at?:string}} [input]
 * @returns {string} 单行文本（首部已带来源标记；≤ `HANDOVER_SILENT_MAX_CHARS`）
 */
export function buildHandoverSilentLine(input = {}) {
  const i = isObject(input) ? input : {}
  const toSessionId = singleLineOf(i.toSessionId)
  const at = singleLineOf(i.at)
  const body = `已交接给新会话 ${toSessionId}（${at}）；本会话进入静默只读：⛔ 不再派单/审阅/改链票/改状态；仅回答用户直接提问。`
  // C-20261205-192 R1：统一 inject 信封（kind=handover-silent；无 state 对象 ⇒ ptr=`-`；
  // maxChars 由装饰器先截摘要再兜底截断，保证最终仍 ≤ HANDOVER_SILENT_MAX_CHARS）。
  const line = decorateInjectText(body, {
    injectKind: 'handover-silent',
    injectPtr: '-',
    maxChars: HANDOVER_SILENT_MAX_CHARS,
  })
  return line.length <= HANDOVER_SILENT_MAX_CHARS ? line : `${line.slice(0, HANDOVER_SILENT_MAX_CHARS - 1)}…`
}

/**
 * 迁移 id / 消息 id（照 handover 的 `<chainId>:<cursor>:<fromSessionId>`；缺段用空串，⛔ 猜补）。
 *
 * @param {{chainId?:string, cursor?:number, fromSessionId?:string}} [input]
 * @returns {string} 消息 id（`superagent:handover-silent:<chainId>:<cursor>:<fromSessionId>`）
 */
export function handoverSilentMessageIdOf(input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = singleLineOf(i.chainId)
  const cursor = Number.isInteger(i.cursor) ? i.cursor : 0
  const fromSessionId = singleLineOf(i.fromSessionId)
  return `${HANDOVER_SILENT_MESSAGE_PREFIX}${chainId}:${cursor}:${fromSessionId}`
}

/**
 * 注入消息形状（与 `plugin/index.js` 内存注入先例一致；v4 producer-owned kind）。
 *
 * @param {{chainId?:string, cursor?:number, fromSessionId?:string, toSessionId?:string, at?:string}} [input]
 * @returns {{id:string, role:'user', content:Array<{type:'text',text:string}>, source:{kind:'agent-message',form:'relay'}}}
 */
export function buildHandoverSilentMessage(input = {}) {
  const i = isObject(input) ? input : {}
  return {
    id: handoverSilentMessageIdOf(i),
    role: 'user',
    content: [{ type: 'text', text: buildHandoverSilentLine({ toSessionId: i.toSessionId, at: i.at }) }],
    source: { kind: 'agent-message', form: 'relay' },
  }
}

/**
 * 旧 lead 静默投递器工厂（**IO 全注入**；返回函数永不抛）。
 *
 * @param {object} [deps]
 * @param {(sessionId:string)=>any} [deps.agentOf] live agent 解析（缺失/抛错 ⇒ 视为非 live）
 * @param {(line:string)=>void} [deps.trace]
 * @returns {(input:{workspace?:string, chainId?:string, cursor?:number, fromSessionId?:string, toSessionId?:string, at?:string, reason?:string}) => Promise<object>}
 *   `{ok, injected, mode?, targetSessionId?, messageId?, code?, skipped?}`
 */
export function createHandoverSilentDeliverer(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const agentOfFn = typeof d.agentOf === 'function' ? d.agentOf : () => undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}

  return async function deliverHandoverSilent(input = {}) {
    const i = isObject(input) ? input : {}
    const fromSessionId = singleLineOf(i.fromSessionId)
    const toSessionId = singleLineOf(i.toSessionId)
    if (fromSessionId === '') return { ok: false, injected: false, code: 'old-owner-missing', targetSessionId: null }
    if (fromSessionId === toSessionId) return { ok: true, injected: false, skipped: 'already-target', targetSessionId: fromSessionId }
    let agent
    try {
      agent = agentOfFn(fromSessionId)
    } catch (error) {
      traceFn(`handover silent agent lookup failed: ${String(error)}`)
      return { ok: false, injected: false, code: 'agent-lookup-failed', targetSessionId: fromSessionId }
    }
    // 非 live/非对象 ⇒ 明确 skipped（⛔ 冷唤醒/⛔ resume/⛔ followup）。
    if (!isObject(agent)) return { ok: false, injected: false, code: 'old-session-not-live', targetSessionId: fromSessionId }
    const message = buildHandoverSilentMessage({
      chainId: i.chainId,
      cursor: i.cursor,
      fromSessionId,
      toSessionId,
      at: i.at,
    })
    let status = ''
    try {
      status = typeof agent.status === 'string' ? agent.status.trim() : ''
    } catch {
      status = ''
    }
    try {
      if (status === 'running' && typeof agent.steer === 'function') {
        await agent.steer(message)
        return { ok: true, injected: true, mode: 'steer', targetSessionId: fromSessionId, messageId: message.id }
      }
      if (typeof agent.inject === 'function') {
        await agent.inject(message)
        return { ok: true, injected: true, mode: 'inject', targetSessionId: fromSessionId, messageId: message.id }
      }
      if (typeof agent.steer === 'function') {
        await agent.steer(message)
        return { ok: true, injected: true, mode: 'steer', targetSessionId: fromSessionId, messageId: message.id }
      }
      return { ok: false, injected: false, code: 'inject-unavailable', targetSessionId: fromSessionId }
    } catch (error) {
      traceFn(`handover silent inject failed: ${String(error)}`)
      return { ok: false, injected: false, code: 'internal', targetSessionId: fromSessionId }
    }
  }
}
