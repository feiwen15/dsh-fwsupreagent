/**
 * failure-report.js — 早期环6 / 0.6.50 R6 A2
 *
 * **统一失败上报出口 `reportFailure`**（纯逻辑可注入，零 `@deepseek-ai/*` import，永不抛）。
 *
 * 背景（A2 验收口径）：旧实现失败分支各写各的（有的只 trace、有的只 notice 一条、有的只落事件），
 * 缺口是「失败结果明确回报给发起方」不统一——真机出现「状态已转 needs_you 但发起打回的总管/秘书
 * 不知道，等人工发现」。本模块收敛为一个出口：
 *  - **默认三层路由（封顶 3）**：①发起方（打回/派活的那个会话）→ ②当前环总管 → ③秘书（lead/root）；
 * 逐层投递，**首个 delivered=true 即停**（不刷屏）；空 session/重复 session 自动跳过/去重；
 *  - **上报失败必兜底降级**：三层都投递不成功 ⇒ `degraded:true` + 写 watchdog 告警（看板 attention 可见）
 *    + 审计事件 `failure/reported`（delivered:false/degraded:true/逐层 reason）+ trace；**绝不静默**；
 *  - **可审计**：无论成功/降级都写一条 `failure/reported` 事件（branch/code/ticketId/chainId/
 *    stateUpdated/逐层投递结果/pointer）；
 *  - **幂等/可测**：notify/appendEvent/pushAlert/now 全部可注入；单测用 fake 断言路由顺序、
 *    3 层封顶、去重、首个成功即停、全失败降级、notify 抛错继续下一层。
 *
 * 与既有通知的关系：既有 `notice(kind, ticket, extra)`（needsYouMerger 唯一出口）保持原语义
 * （用户侧可见通知，R1–R5 已交付断言语义不变）；本模块是**失败上报**的统一出口
 * （发起方/环总管/秘书路由 + 降级兜底 + 审计），两者互补：分支可同时保留既有通知。
 */

import { SUPERAGENT_DIR } from './workspace-root.js'

/** 路由层数上限（硬封顶；⛔ 不因调用方多传而放大）。 */
export const FAILURE_REPORT_MAX_LAYERS = 3

/** 统一失败上报审计事件 kind。 */
export const FAILURE_REPORTED_EVENT = 'failure/reported'

/** 上报降级告警 kind（落既有 watchdog 账本 ⇒ 看板 attention 可见）。 */
const FAILURE_DEGRADED_ALERT_KIND = 'failure-report-degraded'

/** 默认路由层顺序（契约：发起方 → 当前环总管 → 秘书）。 */
export const FAILURE_ROUTE_LAYERS = Object.freeze(['initiator', 'manager', 'secretary'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const errorText = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 解析失败上报路由候选（纯函数，永不抛）。
 *
 * 规则：按 `initiator → manager → secretary` 顺序取非空 sessionId；**重复 session 只保留最前一层**
 * （同一目标不重复打扰）；超过 `maxLayers`（默认/硬封顶 3）截断。
 *
 * @param {{initiatorSessionId?:string, managerSessionId?:string, secretarySessionId?:string, maxLayers?:number}} [input]
 * @returns {Array<{layer:'initiator'|'manager'|'secretary', sessionId:string}>}
 */
export function resolveFailureRouteCandidates(input = {}) {
  const i = isObject(input) ? input : {}
  const maxLayers = Number.isInteger(i.maxLayers) && i.maxLayers > 0
    ? Math.min(i.maxLayers, FAILURE_REPORT_MAX_LAYERS)
    : FAILURE_REPORT_MAX_LAYERS
  const pairs = [
    ['initiator', textOf(i.initiatorSessionId)],
    ['manager', textOf(i.managerSessionId)],
    ['secretary', textOf(i.secretarySessionId)],
  ]
  const seen = new Set()
  const out = []
  for (const [layer, sessionId] of pairs) {
    if (sessionId === '' || seen.has(sessionId)) continue
    seen.add(sessionId)
    out.push({ layer, sessionId })
    if (out.length >= maxLayers) break
  }
  return out
}

/**
 * 构造失败上报正文（≤600 字符；含分支/原因/工单/链/落账状态/下一步/指针）。
 * @param {{workspace?:string, branch?:string, code?:string, message?:string, ticket?:object, chain?:object,
 *   ticketId?:string, chainId?:string, stateUpdated?:boolean}} [input]
 * @returns {string}
 */
export function buildFailureReportText(input = {}) {
  const i = isObject(input) ? input : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const chain = isObject(i.chain) ? i.chain : {}
  const branch = textOf(i.branch) || 'failed'
  const code = textOf(i.code) || branch
  const ticketId = textOf(i.ticketId) || textOf(ticket.id) || '?'
  const chainId = textOf(i.chainId) || textOf(ticket.chainId) || textOf(chain.id)
  const message = textOf(i.message) || '（无明细）'
  const stateUpdated = i.stateUpdated === true
  const pointer = textOf(i.workspace) === '' ? '' : `${textOf(i.workspace)}/${SUPERAGENT_DIR}/state.json`
  const lines = [
    `【失败上报】${code}：${message.slice(0, 300)}`,
    `分支=${branch}｜工单=${ticketId}${chainId === '' ? '' : `｜链=${chainId}`}｜状态=${stateUpdated ? '已落账' : '未落账（请先补记再决定）'}`,
    `下一步：retry=重派 / stop=终止 / 先看证据再定；看板：右侧栏 fw supreagent${pointer === '' ? '' : `；指针=${pointer}`}`,
  ]
  return lines.join('\n').slice(0, 600)
}

/**
 * 创建统一失败上报器。
 *
 * @param {object} [deps]
 * @param {(input:{sessionId:string, text:string, ticketId:string, chainId:string, kind:string}) => Promise<object>} [deps.notify]
 * 向指定会话投递（生产=host 注入；返回 `{delivered:true}` 才算成功；可抛，被捕获后继续下一层）
 * @param {(workspace:string, event:object) => Promise<any>} [deps.appendEvent] 审计事件（可空 ⇒ 只 trace）
 * @param {(workspace:string, alert:object) => Promise<any>} [deps.pushAlert] watchdog 告警落账（可空 ⇒ 仅事件/trace）
 * @param {(line:string) => void} [deps.trace]
 * @param {() => string} [deps.now]
 * @returns {(input:object) => Promise<object>} `reportFailure(input)`（永不抛）
 */
export function createFailureReporter(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const notifyFn = typeof d.notify === 'function' ? d.notify : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const pushAlertFn = typeof d.pushAlert === 'function' ? d.pushAlert : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()

  const summarizeAttempt = (row) => ({
    layer: row.layer,
    delivered: row.delivered === true,
    ...(row.sessionId === '' ? {} : { sessionId: row.sessionId }),
    ...(row.reason === '' ? {} : { reason: row.reason }),
    ...(row.code === '' ? {} : { code: row.code }),
  })

  /**
   * 统一失败上报（永不抛）。
   * @param {{workspace?:string, branch?:string, code?:string, message?:string, ticket?:object, chain?:object,
   *   ticketId?:string, chainId?:string, stateUpdated?:boolean,
   *   initiatorSessionId?:string, managerSessionId?:string, secretarySessionId?:string,
   *   routes?:Array<{layer:string, sessionId:string}>, maxLayers?:number}} [input]
   * @returns {Promise<{ok:boolean, delivered:boolean, degraded:boolean, deliveredLayer:string|null,
   *   routes:object[], eventOk:boolean, alertOk:boolean|null, text:string}>}
   */
  return async function reportFailure(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = textOf(i.workspace)
    const ticket = isObject(i.ticket) ? i.ticket : {}
    const chain = isObject(i.chain) ? i.chain : {}
    const ticketId = textOf(i.ticketId) || textOf(ticket.id)
    const chainId = textOf(i.chainId) || textOf(ticket.chainId) || textOf(chain.id)
    const branch = textOf(i.branch) || 'failed'
    const code = textOf(i.code) || branch
    const at = nowFn()
    const text = buildFailureReportText({ ...i, ticket, chain, ticketId, chainId })
    const routes = Array.isArray(i.routes) && i.routes.length > 0
      ? i.routes.filter(isObject).map((row) => ({ layer: textOf(row.layer) || 'route', sessionId: textOf(row.sessionId) })).slice(0, FAILURE_REPORT_MAX_LAYERS)
      : resolveFailureRouteCandidates({
          initiatorSessionId: i.initiatorSessionId,
          managerSessionId: i.managerSessionId,
          secretarySessionId: i.secretarySessionId,
          ...(Number.isInteger(i.maxLayers) ? { maxLayers: i.maxLayers } : {}),
        })
    const attempts = []
    let deliveredLayer = null
    let delivered = false
    for (const route of routes) {
      const row = { layer: route.layer, sessionId: route.sessionId, delivered: false, reason: '', code: '' }
      if (row.sessionId === '') {
        row.reason = 'no-session'
        attempts.push(row)
        continue
      }
      if (notifyFn === undefined) {
        row.reason = 'notify-unavailable'
        attempts.push(row)
        continue
      }
      try {
        const result = await notifyFn({ sessionId: row.sessionId, text, ticketId, chainId, kind: 'failed', branch, code })
        row.delivered = result?.delivered === true
        if (row.delivered) {
          delivered = true
          deliveredLayer = row.layer
          attempts.push(row)
          break
        }
        row.reason = textOf(result?.reason) || 'not-delivered'
        row.code = textOf(result?.code)
      } catch (error) {
        row.reason = 'notify-threw'
        row.code = errorText(error).slice(0, 200)
      }
      attempts.push(row)
    }
    const degraded = delivered !== true
    // 兜底降级（⛔ 不静默）：三层都失败 ⇒ watchdog 告警（看板 attention）+ 审计事件 + trace。
    let alertOk = null
    if (degraded && pushAlertFn !== undefined) {
      try {
        const alert = {
          key: `failure-report:${ticketId || '?'}:${code}`,
          kind: FAILURE_DEGRADED_ALERT_KIND,
          severity: 'critical',
          title: '失败上报降级',
          message: `${text}｜三层（发起方/环总管/秘书）均未送达，需人造干预（看板/事件留痕）`,
          suggestAction: '检查发起方/环总管/秘书会话是否存在；按看板 pointer 处理该失败；或重试失败操作',
          ...(ticketId === '' ? {} : { ticketId }),
          ...(chainId === '' ? {} : { chainId }),
          ageMs: 0,
          at,
        }
        const pushed = await pushAlertFn(workspace, alert)
        alertOk = pushed?.ok !== false
      } catch (error) {
        alertOk = false
        traceFn(`failure report alert failed ${ticketId || '?'}: ${errorText(error).slice(0, 160)}`)
      }
    }
    let eventOk = false
    if (appendEventFn !== undefined && workspace !== '') {
      try {
        await appendEventFn(workspace, {
          kind: FAILURE_REPORTED_EVENT,
          branch,
          code,
          ...(ticketId === '' ? {} : { ticketId }),
          ...(chainId === '' ? {} : { chainId }),
          stateUpdated: i.stateUpdated === true,
          delivered,
          deliveredLayer,
          degraded,
          ...(degraded ? { alertOk, fallback: 'watchdog-alert' } : {}),
          routes: attempts.map(summarizeAttempt),
          pointer: `${workspace}/${SUPERAGENT_DIR}/state.json`,
          at,
        })
        eventOk = true
      } catch (error) {
        traceFn(`failure report event failed ${ticketId || '?'}: ${errorText(error).slice(0, 160)}`)
      }
    }
    traceFn(`failure report ${branch} ${ticketId || '?'} code=${code} delivered=${delivered ? deliveredLayer : 'none'} degraded=${degraded} routes=${attempts.length}`)
    return { ok: true, delivered, degraded, deliveredLayer, routes: attempts, eventOk, alertOk, text }
  }
}
