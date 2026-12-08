// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 13342–13783，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { isObject } from './index-helpers.js'
import * as managerRotation from './manager-rotation.js'
import { notificationTraceEventFieldsOf } from './notification-address.js'
import { sha256Of as layerBlockHash } from './prompt-layers.js'
import * as tickets from './tickets.js'
import { trace } from './trace.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/**
 * 早期环3：**冻结报告回放**执行体（工厂，可注入测试）。
 *
 * 边界冻结时（flow.handleReport 见 pauseRequested）报告先落 `ticket.flow.pausedFreeze.report`；
 * resume 把票恢复 running 后由本执行体重放同一份报告 ⇒ 完成门禁/审阅/落档/链推进语义**不丢**
 * （pause 只把落账时点后移、不改变结果）。重放走同一 `flow.handleReport`（result merge/followups 去重/
 * advance 全部幂等）；失败只 trace（票保持 running，可人工/重试处置）。
 *
 * @param {object} deps
 *   - withState / readState（必需）
 *   - handleReport(input)->Promise<object>：flow.handleReport
 *   - trace / now（可选）
 * @returns {(workspace:string, ticketId:string)=>Promise<{ok:boolean,code?:string,to?:string}>}
 */
export function createPauseReportReplayer(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const readStateFn = typeof d.readState === 'function' ? d.readState : undefined
  const handleReport = typeof d.handleReport === 'function' ? d.handleReport : async () => ({ ok: false, code: 'no-handler' })
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  /** 冻结报告回放的 report.state 兜底（reportedTo → report.state）。 */
  const reportStateOf = (reportedTo) => {
    const value = typeof reportedTo === 'string' ? reportedTo.trim() : ''
    if (value === 'done') return 'done'
    if (value === 'needs_you') return 'needs_you'
    return 'progress'
  }
  return async function replayPausedReport(workspace, ticketId) {
    try {
      if (typeof withStateFn !== 'function' || typeof readStateFn !== 'function') return { ok: false, code: 'no-state' }
      const state = await readStateFn(workspace)
      const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
      if (!isObject(ticket)) return { ok: false, code: 'ticket-not-found' }
      const freeze = isObject(ticket.flow?.pausedFreeze) ? ticket.flow.pausedFreeze : undefined
      if (!isObject(freeze)) return { ok: true, code: 'nothing-to-replay', to: ticket.status }
      const report = isObject(freeze.report)
        ? freeze.report
        : { state: reportStateOf(freeze.reportedTo), summary: '（暂停前执行者报告未留快照，按完成回放）' }
      const at = nowFn()
      await withStateFn(workspace, (live) => {
        const row = isObject(live?.tickets) ? live.tickets[ticketId] : undefined
        if (!isObject(row)) return false
        const flow = { ...(isObject(row.flow) ? row.flow : {}) }
        delete flow.pausedFreeze
        flow.pausedReplayedAt = at
        row.flow = flow
        row.updatedAt = at
        return true
      })
      const outcome = await handleReport({ workspace, ticketId, report })
      traceFn(`resume replay report ${ticketId}: ${outcome?.ok === false ? (outcome.code ?? 'failed') : (outcome?.to ?? 'progress')}`)
      return { ok: outcome?.ok !== false, ...(outcome?.ok === false ? { code: outcome.code } : {}), ...(typeof outcome?.to === 'string' ? { to: outcome.to } : {}) }
    } catch (error) {
      traceFn(`resume replay report failed ${ticketId}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }
}

/** 早期版本 Ring1 A3：冷投失败聚合事件 kind（`createColdNoticeAudit` 唯一事件）。 */
export const COLD_FAILURE_AUDIT_EVENT = 'cold/send-failed'
/** 早期版本 Ring1 A3：聚合审计同时跟踪的 key 上限（有界，防内存/噪声膨胀）。 */
export const COLD_FAILURE_AUDIT_MAX_KEYS = 64
/** 早期版本 Ring1 A3：单 key 最多计数尝试次数（超出只标 truncated，不再增长）。 */
export const COLD_FAILURE_AUDIT_MAX_ATTEMPTS = 32

/**
 * 早期版本 / 0.6.39 Ring1 A3：冷投失败**聚合审计**
 * （per-attempt 只 trace ⇒ 最终降级时补 **1 条**聚合事件；聚合，不刷屏；有界，永不抛）。
 *
 * 背景：冷投失败旧口径每次尝试只 `trace`（index.js `notice cold <target>: <code>` / chain-driver
 * `chain-driver cold attempt N …`），事件层只有「最终降级」一条（`notice/cold-retry-degraded`），
 * 定位时数不清「同一目标试了几轮、各是什么码」。本工厂在冷通知**尝试层**累积计数：
 *  - `send({sessionId,text,hintSessionId,auditKey?})`：透传底层 coldNotice；成功 ⇒ 丢弃该 key 计数
 *    （**不产生失败事件**），失败 ⇒ 计数 +1（`attemptsByCode[code]++`）；
 *  - `finalize({workspace,…,finalCode})`：降级点调用 ⇒ **只发 1 条** `cold/send-failed` 事件
 *    （字段 key/target/attempts/attemptsByCode/finalCode/chainId/ticketId/ring/reason/at），随后清空；
 *  - 有界：最多 `COLD_FAILURE_AUDIT_MAX_KEYS` 个 key（超出淘汰最旧）、每 key 最多
 *    `COLD_FAILURE_AUDIT_MAX_ATTEMPTS` 次（超出按 truncated 标记，不再增长）。
 *
 * 与既有 `degradeColdNotice` 口径去重（不重复、不冲突）：
 *  - `notice/cold-retry-degraded`（+ 票 note + 通知秘书）仍由 degrade 负责 = **降级决定/落点**；
 *  - 本事件 = **尝试轮次聚合**，一次降级最多 1 条；per-attempt 仍只 trace（不再为每次尝试发事件）。
 *
 * @param {object} deps
 * @param {(input:object)=>Promise<object>} deps.send 底层冷通知发送器（`createColdNoticeSender`）
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent]
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 * @returns {{send:Function, record:Function, discard:Function, finalize:Function, pendingCount:Function}}
 */
export function createColdNoticeAudit(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const sendFn = typeof d.send === 'function' ? d.send : async () => ({ ok: false, code: 'no-sender' })
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  /** @type {Map<string, {key:string, target:string, attempts:number, attemptsByCode:Object, truncated:boolean, firstAt:string, lastAt:string}>} */
  const pending = new Map()

  const keyOf = (input) => {
    const i = isObject(input) ? input : {}
    const auditKey = typeof i.auditKey === 'string' ? i.auditKey.trim() : ''
    if (auditKey !== '') return auditKey
    const target = typeof i.target === 'string' ? i.target.trim() : (typeof i.sessionId === 'string' ? i.sessionId.trim() : '')
    return `cold:${target || '?'}`
  }

  /** 记录一次失败尝试（有界；不写事件）。 */
  function record(input = {}) {
    const i = isObject(input) ? input : {}
    const key = keyOf(i)
    const code = typeof i.code === 'string' && i.code !== '' ? i.code : 'cold-send-failed'
    const at = nowFn()
    let entry = pending.get(key)
    if (entry === undefined) {
      if (pending.size >= COLD_FAILURE_AUDIT_MAX_KEYS) {
        const oldest = pending.keys().next()
        if (oldest.done !== true) pending.delete(oldest.value)
      }
      entry = { key, target: '', attempts: 0, attemptsByCode: {}, truncated: false, firstAt: at, lastAt: at }
      pending.set(key, entry)
    }
    const target = typeof i.target === 'string' ? i.target.trim() : (typeof i.sessionId === 'string' ? i.sessionId.trim() : '')
    if (target !== '') entry.target = target
    if (entry.attempts < COLD_FAILURE_AUDIT_MAX_ATTEMPTS) {
      entry.attempts += 1
      entry.attemptsByCode[code] = (entry.attemptsByCode[code] ?? 0) + 1
    } else {
      entry.truncated = true
    }
    entry.lastAt = at
    return { key, attempts: entry.attempts, attemptsByCode: { ...entry.attemptsByCode }, truncated: entry.truncated }
  }

  /** 成功 ⇒ 丢弃该 key 的失败计数（不产生失败事件）。 */
  function discard(input = {}) {
    pending.delete(keyOf(input))
  }

  /**
   * 最终降级 ⇒ **只发 1 条**聚合事件；随后清空该 key。
   * @param {{workspace?:string, key?:string, auditKey?:string, target?:string, sessionId?:string,
   *   finalCode?:string, code?:string, attempts?:number, attemptsByCode?:object,
   *   chainId?:string, ticketId?:string, ring?:number, reason?:string}} input
   */
  async function finalize(input = {}) {
    const i = isObject(input) ? input : {}
    const key = keyOf({ auditKey: i.key ?? i.auditKey, target: i.target, sessionId: i.sessionId })
    const entry = pending.get(key)
    pending.delete(key)
    const workspace = typeof i.workspace === 'string' ? i.workspace : ''
    const target = typeof i.target === 'string' && i.target !== ''
      ? i.target
      : (typeof i.sessionId === 'string' && i.sessionId !== '' ? i.sessionId : (entry?.target ?? ''))
    const finalCode = typeof i.finalCode === 'string' && i.finalCode !== ''
      ? i.finalCode
      : (typeof i.code === 'string' && i.code !== '' ? i.code : 'cold-send-failed')
    const attempts = Number.isInteger(i.attempts) && i.attempts >= 0
      ? i.attempts
      : (entry?.attempts ?? 0)
    const attemptsByCode = isObject(i.attemptsByCode) && Object.keys(i.attemptsByCode).length > 0
      ? { ...i.attemptsByCode }
      : (entry !== undefined ? { ...entry.attemptsByCode } : {})
    const at = nowFn()
    const event = {
      kind: COLD_FAILURE_AUDIT_EVENT,
      key,
      target: target === '' ? null : target,
      attempts,
      attemptsByCode,
      finalCode,
      ...(typeof i.chainId === 'string' && i.chainId !== '' ? { chainId: i.chainId } : {}),
      ...(typeof i.ticketId === 'string' && i.ticketId !== '' ? { ticketId: i.ticketId } : {}),
      ...(Number.isInteger(i.ring) ? { ring: i.ring } : {}),
      ...(typeof i.reason === 'string' && i.reason !== '' ? { reason: i.reason } : {}),
      ...(entry?.truncated === true ? { attemptsTruncated: true } : {}),
      ...(workspace === '' ? {} : { pointer: `${workspace}/${SUPERAGENT_DIR}/events.jsonl` }),
      at,
    }
    let emitted = false
    if (workspace !== '' && appendEventFn !== undefined) {
      try {
        await appendEventFn(workspace, event)
        emitted = true
      } catch (error) {
        traceFn(`cold notice audit event failed ${key}: ${String(error)}`)
      }
    }
    traceFn(`cold notice audit ${key} target=${target || '?'} attempts=${attempts} finalCode=${finalCode} emitted=${emitted}`)
    return { ok: emitted, event, key, target, attempts, attemptsByCode, finalCode }
  }

  async function send(input = {}) {
    const i = isObject(input) ? input : {}
    const result = await sendFn(i)
    const target = typeof i.sessionId === 'string' ? i.sessionId.trim() : ''
    if (isObject(result) && result.ok === true) discard({ auditKey: i.auditKey, target })
    else record({ auditKey: i.auditKey, target, code: isObject(result) && typeof result.code === 'string' ? result.code : '' })
    return result
  }

  return { send, record, discard, finalize, pendingCount: () => pending.size }
}

/** 早期版本 / 0.6.39 Ring2 C2：状态卡注入审计事件 kind。 */
export const STATUS_CARD_AUDIT_EVENT = 'chain/status-card-injected'
/** 状态卡审计事件里保留的原文**头长度上限**（有界；全文只留 sha256 ⇒ 防事件膨胀）。 */
export const STATUS_CARD_AUDIT_TEXT_LIMIT = 240

/**
 * 早期版本 Ring2 C2：**状态卡原文可观测性**（可观测性口径，不改环数缺陷/不修码路径）。
 *
 * 背景（早期版本/环1 实测）：`chain_managers_set` 注册后状态卡的注入**成功路径只有元数据**（injectWithRetry
 * 返回 ok/attempts），卡原文只会在**冷投降级**时落票 `notes`（`degradeColdNotice` 落点①）才可读 ⇒
 * 复核「计划环数/上一环」时正式卡原文不可审计（只有降级 note 或 lead 补投版）。
 *
 * 方案A（本批采用；理由见报告 §5）：注入后追加 1 条**审计事件**，带
 *  - `textHead`：卡原文前 `STATUS_CARD_AUDIT_TEXT_LIMIT` 字符（有界，够核对）；
 *  - `textSha256` + `textLength`：**全文** sha256 与长度（防膨胀；可用 `buildRingHandoffCard` 复算校验完整性）；
 *  - 注入结果侧字段（ok/degraded/attempts/code/reason/chainId/ring/ticketId/managerSessionId）。
 * 只增事件、不改注入通道/不改 watch 语义；best-effort（事件失败只 trace，永不抛）。
 *
 * @param {object} deps
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent]
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 */
export function createStatusCardAudit(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const traceFn = typeof d.trace === 'function' ? d.trace : trace
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()

  /**
   * 纯逻辑：卡原文 ⇒ 有界头 + 全文 sha256（可单测；sha 复用 prompt-layers 的项目唯一实现）。
   * @param {string} text
   * @param {{textLimit?:number}} [options]
   * @returns {{textHead:string, textSha256:string, textLength:number, truncated:boolean}}
   */
  function payloadOf(text, options = {}) {
    const raw = typeof text === 'string' ? text : (text === undefined || text === null ? '' : String(text))
    const limit = Number.isInteger(options?.textLimit) && options.textLimit > 0 ? options.textLimit : STATUS_CARD_AUDIT_TEXT_LIMIT
    return {
      textHead: raw.length > limit ? raw.slice(0, limit) : raw,
      textSha256: layerBlockHash(raw),
      textLength: raw.length,
      truncated: raw.length > limit,
    }
  }

  /**
   * 记 1 条状态卡注入审计（成功/降级都记；同一次注册最多 1 条 ⇒ 不刷屏）。
   * @param {{workspace?:string, chainId?:string, ring?:number, ticketId?:string, managerSessionId?:string,
   *   text?:string, ok?:boolean, degraded?:boolean, attempts?:number, code?:string, reason?:string,
   *   textLimit?:number}} input
   * @returns {Promise<object>} 事件行（未发出也返回，便于测试/诊断）
   */
  async function recordStatusCardInjected(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace : ''
    const payload = payloadOf(i.text, i.textLimit === undefined ? {} : { textLimit: i.textLimit })
    const at = nowFn()
    const event = {
      kind: STATUS_CARD_AUDIT_EVENT,
      ...(workspace === '' ? {} : { workspace }),
      chainId: typeof i.chainId === 'string' && i.chainId !== '' ? i.chainId : null,
      ring: Number.isInteger(i.ring) ? i.ring : null,
      ticketId: typeof i.ticketId === 'string' && i.ticketId !== '' ? i.ticketId : null,
      managerSessionId: typeof i.managerSessionId === 'string' && i.managerSessionId !== '' ? i.managerSessionId : null,
      ok: i.ok === true,
      degraded: i.degraded === true,
      attempts: Number.isInteger(i.attempts) ? i.attempts : null,
      code: typeof i.code === 'string' && i.code !== '' ? i.code : null,
      reason: typeof i.reason === 'string' && i.reason !== '' ? i.reason : null,
      ...payload,
      at,
    }
    let emitted = false
    if (workspace !== '' && appendEventFn !== undefined) {
      try {
        await appendEventFn(workspace, event)
        emitted = true
      } catch (error) {
        traceFn(`status-card audit event failed ${event.chainId ?? '?'}: ${String(error)}`)
      }
    }
    return { ...event, emitted }
  }

  return { recordStatusCardInjected, payloadOf }
}

/**
 * 早期版本 / 0.6.34 Ring1 A①：cold notice 重试耗尽**降级落点**
 * （从 apply 提出为可注入工厂，便于单测；永不抛）。
 *
 * 降级三落点（全部复用既有结构，⛔ 不自造 state schema/设置）：
 *  ① 状态卡/通知原文落票 `notes`（既有 `{at,text,sessionId}` 行；`sessionId:'plugin'` 标记降级来源）；
 *  ② 通知秘书一行（含 chainId/ring/sessionId/code/pointer；单次发送，失败只 trace 不再递归重试）；
 *  ③ 结构化 trace `notice cold retry degraded session=… attempts=… code=…` + `notice/cold-retry-degraded` 事件。
 *
 * 早期版本 Ring1 A3：若注入 `deps.coldAudit`（`createColdNoticeAudit`），降级时**顺带** finalize
 * 聚合审计（1 条 `cold/send-failed`，字段见上）；失败返回体带 `aggregateEvent` 供调用方/测试核验。
 *
 * @param {object} deps
 * @param {(workspace:string, mutate:Function)=>Promise<any>} deps.withState
 * @param {(workspace:string, event:object)=>Promise<any>} [deps.appendEvent]
 * @param {object} [deps.tickets] tickets 命名空间（默认本模块 import）
 * @param {(input:object)=>Promise<object>} [deps.coldNotice] 单次冷注入（秘书通知用；失败只 trace）
 * @param {object} [deps.coldAudit] `createColdNoticeAudit()` 实例（A3 聚合审计；可选）
 * @param {(workspace:string, chainId:string)=>Promise<string>} [deps.resolveSecretaryOf] 链秘书会话解析
 * @param {(line:string)=>void} [deps.trace]
 * @param {()=>string} [deps.now]
 * @returns {(input:{workspace?:string, chainId?:string, ring?:number, ticketId?:string, sessionId?:string,
 *   text?:string, code?:string, attempts?:number, key?:string, attemptsByCode?:object, reason?:string}) => Promise<object>}
 */
export function createColdNoticeDegrader(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const withStateFn = typeof d.withState === 'function' ? d.withState : undefined
  const appendEventFn = typeof d.appendEvent === 'function' ? d.appendEvent : undefined
  const ticketsNs = isObject(d.tickets) ? d.tickets : tickets
  const coldNoticeFn = typeof d.coldNotice === 'function' ? d.coldNotice : async () => ({ ok: false, code: 'no-injector' })
  // 早期版本 Ring1 A3：聚合审计实例（可选；缺省 ⇒ 不改变既有行为）。
  const coldAudit = isObject(d.coldAudit) && typeof d.coldAudit.finalize === 'function' ? d.coldAudit : undefined
  const resolveSecretaryFn = typeof d.resolveSecretaryOf === 'function' ? d.resolveSecretaryOf : async () => ''
  const traceFn = typeof d.trace === 'function' ? d.trace : trace
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()

  return async function degradeColdNotice(input = {}) {
    const i = isObject(input) ? input : {}
    const workspace = typeof i.workspace === 'string' ? i.workspace : ''
    const chainId = typeof i.chainId === 'string' && i.chainId !== '' ? i.chainId : ''
    const sessionId = typeof i.sessionId === 'string' ? i.sessionId : ''
    const ticketId = typeof i.ticketId === 'string' ? i.ticketId : ''
    const ring = Number.isInteger(i.ring) ? i.ring : undefined
    const code = typeof i.code === 'string' && i.code !== '' ? i.code : 'cold-retry-exhausted'
    const attempts = Number.isInteger(i.attempts) ? i.attempts : undefined
    const auditKey = typeof i.key === 'string' ? i.key : ''
    const text = typeof i.text === 'string' ? i.text : ''
    const reason = typeof i.reason === 'string' && i.reason !== '' ? i.reason : 'cold-notice'
    const pointer = workspace !== '' ? `${workspace}/${SUPERAGENT_DIR}/state.json` : ''
    const at = nowFn()
    // ③ 先留痕：结构化 trace（固定口径，供 apply.log/事件查询）+ 审计事件。
    traceFn(`notice cold retry degraded session=${sessionId || '?'} attempts=${attempts ?? '?'} code=${code} reason=${reason} chain=${chainId || '-'} ring=${ring ?? '-'}`)
    if (workspace !== '' && typeof appendEventFn === 'function') {
      try {
        await appendEventFn(workspace, {
          kind: 'notice/cold-retry-degraded',
          sessionId,
          chainId: chainId === '' ? null : chainId,
          ring: ring ?? null,
          ticketId: ticketId === '' ? null : ticketId,
          code,
          attempts: attempts ?? null,
          reason,
          pointer,
          // 早期版本 R4-B1：既有降级事件可选追加通知四字段（来自统一解析审计；旧字段不变）。
          ...(i.targetSessionId === undefined && i.tracePath === undefined ? {} : notificationTraceEventFieldsOf(i)),
          at,
        })
      } catch { /* best-effort */ }
    }
    // 早期版本 Ring1 A3：最终降级 ⇒ 聚合审计 1 条（`cold/send-failed`：attempts/attemptsByCode/
    // finalCode；与上面的 degrade 事件 1:1 互补、不重复；per-attempt 仍只 trace）。
    let aggregate = null
    if (coldAudit !== undefined) {
      try {
        aggregate = await coldAudit.finalize({
          workspace,
          key: auditKey,
          target: sessionId,
          finalCode: code,
          ...(attempts === undefined ? {} : { attempts }),
          ...(isObject(i.attemptsByCode) ? { attemptsByCode: i.attemptsByCode } : {}),
          chainId,
          ticketId,
          ...(ring === undefined ? {} : { ring }),
          reason,
        })
      } catch (error) {
        traceFn(`notice cold audit finalize failed ${sessionId || '?'}: ${String(error)}`)
      }
    }
    // ① 状态卡原文落票 note（既有 notes 结构，不新增字段）。
    let noteLanded = false
    if (workspace !== '' && ticketId !== '' && typeof withStateFn === 'function') {
      try {
        noteLanded = await withStateFn(workspace, (state) => {
          const live = ticketsNs.getTicket(state, ticketId)
          if (!live) return false
          if (!Array.isArray(live.notes)) live.notes = []
          const head = `【插件降级·cold notice】注入重试耗尽（session=${sessionId || '?'}；chain=${chainId || '-'}；ring=${ring ?? '-'}；attempts=${attempts ?? '?'}；code=${code}；pointer=${pointer}）`
          live.notes.push({ at, text: `${head}\n${text}`, sessionId: 'plugin' })
          live.updatedAt = at
          return true
        })
      } catch (error) {
        traceFn(`notice degraded note failed ${ticketId}: ${String(error)}`)
      }
    }
    // ② 通知秘书一行（单次 best-effort；失败只 trace，避免递归重试风暴）。
    let secretarySessionId = ''
    if (chainId !== '') {
      try { secretarySessionId = await resolveSecretaryFn(workspace, chainId) } catch { secretarySessionId = '' }
    }
    if (secretarySessionId !== '') {
      const line = `【通知降级】cold notice 注入重试耗尽：session=${sessionId || '?'} chain=${chainId || '-'} ring=${ring ?? '-'} attempts=${attempts ?? '?'} code=${code}${ticketId === '' ? '' : ` ticket=${ticketId}`}；状态卡已落票 notes=${noteLanded ? 'ok' : 'failed'}；指针 ${pointer}`
      try { await coldNoticeFn({ sessionId: secretarySessionId, text: line, hintSessionId: secretarySessionId }) } catch { /* best-effort */ }
    }
    return {
      degraded: true,
      noteLanded,
      secretaryNotified: secretarySessionId !== '',
      code,
      attempts: attempts ?? null,
      ...(aggregate === null ? {} : { aggregateEvent: aggregate.event ?? null }),
    }
  }
}

/**
 * 早期版本 [E]：里程碑自动清理是否纳入 stale manager（reuse 绝不自动；手工工具恒 true）。
 * 早期版本 R6：**per-ticket 也纳入**——per-ticket 每环结束归档环总管后，
 * 历史未归档 stale 总管（真机约 15 个）此前只在 per-chain 模式退役 ⇒ 永久堆在「待命」；
 * 现 per-chain ∪ per-ticket 都随里程碑退役（R4 Q1 保护仍在：非终态链 `chain.managers[]` 全部排除）。
 * @param {{cause?:string, workspace?:string, readManagerRotation?:Function}} [input]
 * @returns {Promise<boolean>}
 */
export async function shouldAutoArchiveStaleManagers(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const cause = typeof i.cause === 'string' && i.cause !== '' ? i.cause : 'manual'
  if (cause === 'manual') return true
  if (typeof i.readManagerRotation !== 'function') return false
  try {
    const rotation = await i.readManagerRotation(typeof i.workspace === 'string' ? i.workspace : '')
    return managerRotation.isPerChainRotation(rotation) || managerRotation.isPerTicketRotation(rotation)
  } catch {
    return false
  }
}
