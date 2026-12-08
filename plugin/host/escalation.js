import { SUPERAGENT_DIR } from './workspace-root.js'
import { textOf } from './status-normalize.js'
// 早期版本 / F9-D R2：同 subject 单注入——escalation 注入前查本轮 watchdog 告警
// 已注入的 subject 集合（键单一来源=attention-subject.js；⛔ 本文件不写第二套判据）。
import { attentionSubjectKeyOf } from './attention-subject.js'
// 早期版本 R7-B2 / M-03：时间解析单源（原本地 toMs 副本删除）。
import { toMs } from './time.js'
/**
 * escalation.js — 早期版本 / 0.6.31 Ring2 ⑭
 *

 *
 * 20 分钟分层进度自查 + 逐级上报（L1→L4）：
 *  - L1：派发写 `ticket.flow.dispatchedAt`；20min 内无「启动汇报」（子会话创建 + 首次活动）⇒ stalled，
 * 注入该工单**总管** + event `escalation/worker->manager`；
 *  - L2：L1 注入后 10min 总管无活动/无 ack ⇒ 注入**秘书** + event `escalation/manager->secretary` + 看板 attention；
 *  - L3：L2 后 20min 秘书无动作/未回执 ⇒ 升级**用户**（row needsUser:true + 看板「需要你做什么」+ event
 *    `escalation/secretary->user`）；
 *  - L4：用户可见，不再自动升级。
 *
 * 幂等/冷却/升级（设计稿 §7.2）：同 (chain,ticket,layer) 20min 内最多一次通知；连续两轮未处置 ⇒ layer+1 +
 * severity 升；处置（目标会话活动前进或显式 ack）⇒ cleared + 清看板行。
 *
 * 取舍（报告说明）：数据写 **workspace 级 `state.escalations`（cap 100）**，**不改 chain/ticket 状态机**
 * （避免把"没人响应"这种观察性信号耦合进工单状态；看板/工具读 state.escalations 即可）。
 *
 * 约束：零 `@deepseek-ai/*` import；纯规则（`planEscalationTick` + 文本/ACK）+ 注入 IO 的引擎；永不抛。
 */

/** 分层（字符串稳定）。 */
const ESCALATION_LAYERS = Object.freeze(['L1', 'L2', 'L3', 'L4'])

/** 分层时限（ms）。 */
const ESCALATION_TIMEOUTS_MS = Object.freeze({
  L1: 20 * 60 * 1000, // 派发→启动汇报
  L2: 10 * 60 * 1000, // L1 注入→总管活动/ack
  L3: 20 * 60 * 1000, // L2 注入→秘书动作/回执
})

/** 同 (chain,ticket,layer) 通知冷却（20min）。 */
const ESCALATION_NOTIFY_COOLDOWN_MS = 20 * 60 * 1000

/** `state.escalations` 上限。 */
export const ESCALATION_CAP = 100

/** 连续两轮未处置 ⇒ 升层阈值。 */
const ESCALATION_ADVANCE_ROUNDS = 2

/** 状态枚举。 */
const ESCALATION_STATES = Object.freeze(['open', 'acked', 'cleared'])

/** 事件 kind。 */
export const ESCALATION_EVENTS = Object.freeze({
  WORKER_TO_MANAGER: 'escalation/worker->manager',
  MANAGER_TO_SECRETARY: 'escalation/manager->secretary',
  SECRETARY_TO_USER: 'escalation/secretary->user',
  ACKED: 'escalation/acked',
  CLEARED: 'escalation/cleared',
  /**
   * 早期版本 / 0.6.35 Ring2 B6：总管静默停工（链 running + 总管名下 job
   * teardown/消失 + 总管会话无活动）⇒ 直接 L2 注入 lead 的事件（按用户要求）
 *
   */
  MANAGER_SILENT: 'stall/manager-silent',
})

/**
 * 早期版本 Ring2 B6：升级行来源（稳定字符串）。`ticket`=既有执行者启动自查；`manager-silent`=总管静默停工。
 * 早期版本 R5 P0C：新增 `review-pending` = 审阅等待超时（review.pending +
 * 总管 inactive > 3min ⇒ L2 注入 lead/秘书）——事故「审阅请求被静默吞、链卡死 40 分钟零告警」的兜底。
 */
export const ESCALATION_SOURCES = Object.freeze({
  TICKET: 'ticket',
  MANAGER_SILENT: 'manager-silent',
  REVIEW_PENDING: 'review-pending',
})
/** B6：总管静默停工行从 L2（注入 lead）起步；不经过 L1（L1 是「执行者未启动」，与本场景无关）。 */
const MANAGER_SILENT_START_LAYER = 'L2'
/** B6：静默停工行最多升到 L3（用户可见），不再继续 L4 刷屏。 */
const MANAGER_SILENT_MAX_LAYER = 'L3'
/** P0C：review.pending + 总管 inactive 的判定阈值（3 分钟；按用户要求的反向收紧）。 */
export const REVIEW_PENDING_INACTIVE_MS = 3 * 60 * 1000
/** P0C：审阅等待行从 L2（注入 lead/秘书）起步。 */
const REVIEW_PENDING_START_LAYER = 'L2'
/** P0C：审阅等待行最多升到 L3（用户可见），不再继续 L4 刷屏。 */
const REVIEW_PENDING_MAX_LAYER = 'L3'

/** severity 序（升层用）。 */
const SEVERITY_ORDER = Object.freeze(['info', 'warning', 'critical'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/**
 * 早期版本 C9b：短标题（≤24 字符/汉字；首句优先；超长截断加 …）。
 * 与 `watchdog-runner.js#shortAlertText` / `client.js#shortTitleOf` 同口径（面板只渲染短标题）。
 */
const SHORT_TITLE_MAX = 24
const shortTitleOf = (value, max = SHORT_TITLE_MAX) => {
  const limit = Number.isInteger(max) && max > 3 ? max : SHORT_TITLE_MAX
  const raw = textOf(value).replace(/\s+/g, ' ')
  if (raw === '') return ''
  const firstClause = raw.split(/[。！？；;!?\n]/)[0]?.trim() ?? ''
  const base = firstClause !== '' ? firstClause : raw
  return base.length > limit ? `${base.slice(0, limit - 1)}…` : base
}

/** 层号的数字序（L1=1）。 */
function layerIndex(layer) {
  const index = ESCALATION_LAYERS.indexOf(textOf(layer))
  return index >= 0 ? index + 1 : 1
}

/** 下一层（L4 封顶）。 */
function nextLayer(layer) {
  const index = Math.min(layerIndex(layer) + 1, ESCALATION_LAYERS.length)
  return ESCALATION_LAYERS[index - 1]
}

/** severity 升一级（critical 封顶）。 */
function bumpSeverity(current) {
  const at = SEVERITY_ORDER.indexOf(textOf(current))
  const next = Math.min((at >= 0 ? at : 0) + 1, SEVERITY_ORDER.length - 1)
  return SEVERITY_ORDER[next]
}

/** 本层对应的通知对象（L1=总管；L2=秘书；L3+/L4=用户）。 */
export function notifyTargetOfLayer(layer) {
  const index = layerIndex(layer)
  if (index <= 1) return 'manager'
  if (index === 2) return 'secretary'
  return 'user'
}

/** 本层对应的事件 kind。 */
function eventOfLayer(layer) {
  const index = layerIndex(layer)
  if (index <= 1) return ESCALATION_EVENTS.WORKER_TO_MANAGER
  if (index === 2) return ESCALATION_EVENTS.MANAGER_TO_SECRETARY
  return ESCALATION_EVENTS.SECRETARY_TO_USER
}

/** 本层等待时限（ms）。 */
function timeoutOfLayer(layer) {
  const index = layerIndex(layer)
  if (index === 1) return ESCALATION_TIMEOUTS_MS.L1
  if (index === 2) return ESCALATION_TIMEOUTS_MS.L2
  return ESCALATION_TIMEOUTS_MS.L3
}

/** 稳定 key：同 (chain,ticket) 一条升级行。 */
function escalationKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  const chainId = textOf(i.chainId) || '-'
  const ticketId = textOf(i.ticketId) || '-'
  return `${chainId}|${ticketId}`
}

/** 归一化一行（缺失/非法字段兜底；不猜状态）。 */
export function normalizeEscalationRow(raw) {
  if (!isObject(raw)) return undefined
  const chainId = textOf(raw.chainId)
  const ticketId = textOf(raw.ticketId)
  if (chainId === '' && ticketId === '') return undefined
  const layer = ESCALATION_LAYERS.includes(textOf(raw.layer)) ? textOf(raw.layer) : 'L1'
  const state = ESCALATION_STATES.includes(textOf(raw.state)) ? textOf(raw.state) : 'open'
  const createdAt = textOf(raw.createdAt) || new Date(0).toISOString()
  const row = {
    id: textOf(raw.id) || escalationKeyOf({ chainId, ticketId }),
    key: textOf(raw.key) || escalationKeyOf({ chainId, ticketId }),
    chainId: chainId || null,
    ticketId: ticketId || null,
    layer,
    state,
    // 早期版本 C9b：数据层补 `title` 短字段（无 title/reason 时由层号 + 链/票生成并截断）；
    // 原文 `reason`/`history` 等字段保留供工具/接口查询，看板只渲染短标题。
    title: shortTitleOf(textOf(raw.title) || textOf(raw.reason) || `升级 ${layer}：${chainId || '-'} / ${ticketId || '-'}`),
    // 早期版本 C9b：原文 reason 保留（面板长文默认隐藏，不删数据；工具/接口可查）。
    reason: textOf(raw.reason) || null,
    severity: SEVERITY_ORDER.includes(textOf(raw.severity)) ? textOf(raw.severity) : 'warning',
    createdAt,
    updatedAt: textOf(raw.updatedAt) || createdAt,
    deadlineAt: textOf(raw.deadlineAt) || createdAt,
    lastNotifyAt: textOf(raw.lastNotifyAt) || null,
    rounds: Number.isInteger(raw.rounds) && raw.rounds >= 0 ? raw.rounds : 0,
    needsUser: raw.needsUser === true,
    ackedAt: textOf(raw.ackedAt) || null,
    ackBy: textOf(raw.ackBy) || null,
    ackNote: textOf(raw.ackNote) || null,
    clearedAt: textOf(raw.clearedAt) || null,
    clearReason: textOf(raw.clearReason) || null,
    history: Array.isArray(raw.history) ? raw.history.filter(isObject).slice(-20) : [],
  }
  if (isObject(raw.lastProbe)) row.lastProbe = { ...raw.lastProbe }
  // 早期版本 Ring2 B6：总管静默停工行附加字段（只读保留；旧行缺省 ⇒ 不新增键，保证旧 state 归一不变）。
  const source = textOf(raw.source)
  if (source !== '' && source !== ESCALATION_SOURCES.TICKET) row.source = source
  const managerSessionId = textOf(raw.managerSessionId)
  if (managerSessionId !== '') row.managerSessionId = managerSessionId
  const secretarySessionId = textOf(raw.secretarySessionId)
  if (secretarySessionId !== '') row.secretarySessionId = secretarySessionId
  if (isObject(raw.evidence)) row.evidence = { ...raw.evidence }
  return row
}

/** 读 state.escalations（非数组/缺失 ⇒ []；cap 保留）。 */
export function escalationsOf(state) {
  try {
    const raw = Array.isArray(state?.escalations) ? state.escalations : []
    return raw.map(normalizeEscalationRow).filter(isObject).slice(-ESCALATION_CAP)
  } catch {
    return []
  }
}

/** 看板汇总：open 计数 + 行（needsUser 单列）。 */
export function summarizeEscalations(state) {
  const rows = escalationsOf(state)
  const open = rows.filter((row) => row.state === 'open')
  const rowsOut = open.slice().sort((left, right) => (
    layerIndex(right.layer) - layerIndex(left.layer)
    || String(right.updatedAt).localeCompare(String(left.updatedAt))
  ))
  return {
    total: rows.length,
    open: open.length,
    needsUser: open.filter((row) => row.needsUser === true).length,
    byLayer: open.reduce((acc, row) => {
      acc[row.layer] = (acc[row.layer] ?? 0) + 1
      return acc
    }, {}),
    rows: rowsOut.slice(0, 50),
  }
}

/** 一行升级通知文本（按层区分对象）。 */
export function buildEscalationText(row, extra = {}) {
  const i = isObject(row) ? row : {}
  const x = isObject(extra) ? extra : {}
  const ticket = textOf(i.ticketId) || '?'
  const chain = textOf(i.chainId)
  const layer = textOf(i.layer) || 'L1'
  const rounds = Number.isInteger(i.rounds) ? i.rounds : 0
  const ageText = textOf(x.ageText) || ''
  const pointer = `${chain !== '' ? `链 ${chain} / ` : ''}工单 ${ticket}`
  const roundText = rounds > 0 ? `（第 ${rounds + 1} 轮未处置）` : ''
  // 早期版本 Ring2 B6：总管静默停工（job teardown/消失 + 总管会话无活动）——非工单启动类文案。
  if (textOf(i.source) === ESCALATION_SOURCES.MANAGER_SILENT) {
    const evidence = isObject(i.evidence) ? i.evidence : {}
    const managerSessionId = textOf(i.managerSessionId) || '?'
    const jobId = textOf(evidence.jobId) || '?'
    const jobKind = textOf(evidence.jobKind)
    const jobLabel = textOf(evidence.jobLabel)
    const cause = textOf(evidence.cause) || 'teardown'
    const causeText = cause === 'vanished' ? '已消失（无终态记录）' : '被 teardown'
    const silentText = textOf(x.ageText) || (Number.isFinite(evidence.silentAgeMs) ? formatAge(evidence.silentAgeMs) : '')
    const inferredText = evidence.inferred === true ? '（【推断】：宿主 jobs 信号不完整，未编造具体死因）' : ''
    const jobText = `${jobId}${jobKind !== '' ? `/${jobKind}` : ''}${jobLabel !== '' ? `（${jobLabel}）` : ''}`
    if (layer !== 'L3' && layer !== 'L4') {
      return `【升级 L2·总管静默停工】链 ${chain || '?'} 总管会话 ${managerSessionId} 名下后台作业 ${jobText} ${causeText}${silentText !== '' ? `，且该会话已 ${silentText} 无活动/无回执` : ''}${inferredText}。请秘书立即处置：确认链是否继续（chain_start 放行/重派总管/停止链），并把长命令改由秘书名下 job 托管（superagent_longrun_host 登记）。证据指针：${pointer} / key=${textOf(i.key) || '-'} / state.watchdog`
    }
    return `【升级 L3·需用户裁定】链 ${chain || '?'} 总管静默停工（后台作业 ${jobText} ${causeText} + 总管会话 ${managerSessionId} 无活动）已 L2 注入秘书后 ${silentText || '超时'} 仍无人处置/回执${roundText}，看板已列入「需要你做什么」。建议：确认该链是否继续（继续 ⇒ 让秘书重派/放行；停止 ⇒ 看板停链）；长命令以后交秘书托管。证据指针：${pointer} / key=${textOf(i.key) || '-'}`
  }
  // 早期版本 R5 P0C：**审阅等待超时**（review.pending + 总管 inactive > 3min
  // ⇒ L2 注入 lead/秘书）——事故「审阅请求被静默吞、链卡死 40 分钟零告警，靠人工唤醒」的代码级兜底。
  // 该行独立 key（`review:<chain>|<ticket>`），与既有 L1/L2/L3 行、B6 静默停工行互不覆盖。
  if (textOf(i.source) === ESCALATION_SOURCES.REVIEW_PENDING) {
    const managerSessionId = textOf(i.managerSessionId) || '?'
    if (layer !== 'L3' && layer !== 'L4') {
      return `【升级 L2·审阅请求无响应】${pointer}：review.pending 已 ${ageText || '超过 3 分钟'} 且总管会话 ${managerSessionId} 无活动/未回执${roundText}。请秘书处置：确认总管会话在线并补投审阅请求（superagent_review）；必要时重派/重建总管或停止链。证据指针：${textOf(x.pointer) || `${SUPERAGENT_DIR}/state.json escalations/${textOf(i.key) || '-'}`}`
    }
    return `【升级 L3·需用户裁定】${pointer}：review.pending + 总管 ${managerSessionId} 无活动已 L2 注入秘书后 ${ageText || '仍无人处置'}${roundText}，看板已列入「需要你做什么」。建议：确认该链是否继续（继续 ⇒ 让秘书重派/放行总管；停止 ⇒ 看板停链）。证据指针：${textOf(x.pointer) || `${SUPERAGENT_DIR}/state.json escalations/${textOf(i.key) || '-'}`}`
  }
  if (layer === 'L1') {
    return `【升级 L1·未启动】${pointer} 派发后 ${ageText || '超过 20 分钟'} 仍无启动汇报（子会话未创建/无首次活动）${roundText}。请先确认执行者会话是否真的在跑；若不在 ⇒ 重派/停止并回报秘书。证据指针：${textOf(x.pointer) || `${SUPERAGENT_DIR}/state.json 工单 ${ticket}`}`
  }
  if (layer === 'L2') {
    return `【升级 L2·总管无响应】${pointer}：L1 已注入总管 ${ageText || '10 分钟'} 仍无活动/未回执${roundText}。请秘书处置：检查总管会话、必要时重派/重建总管或回复回执（superagent_escalation_ack）。证据指针：${textOf(x.pointer) || `${SUPERAGENT_DIR}/state.json escalations/${ticket}`}`
  }
  return `【升级 L3·需用户裁定】${pointer}：升级链已到 L2 后 ${ageText || '20 分钟'} 仍无人处置/回执${roundText}，看板已列入「需要你做什么」。建议：确认该工单是否继续（继续⇒通知秘书重派；停止⇒看板 stop）。证据指针：${textOf(x.pointer) || `${SUPERAGENT_DIR}/state.json escalations/${ticket}`}`
}

/**
 * 纯规划：计算一轮升级 tick 应做的动作（不写 state、不做 IO）。
 *
 * @param {object} input
 * @param {object} input.state workspace state
 * @param {number} input.nowMs 当前时间（ms）
 * @param {object} [input.facts] 由宿主**同步**汇总的客观事实（引擎在 tick 里异步采集后传入）：
 *   `{tickets: {[ticketId]: {dispatchedAtMs?:number, started?:boolean, terminal?:boolean,
 *      managerSessionId?:string, secretarySessionId?:string}}, activities: {[sessionId]: lastActivityMs}}`
 * @param {number} [input.notifyCooldownMs]
 * @returns {{actions:object[], rows:object[]}}
 *   action: `{type:'open'|'renotify'|'advance'|'clear'|'needs-user', key, row, layer, severity,
 *             notify:'manager'|'secretary'|'user', eventKind:string|null, reason:string, textInput:object}`
 */
export function planEscalationTick(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const cooldownMs = Number.isFinite(i.notifyCooldownMs) && i.notifyCooldownMs > 0 ? i.notifyCooldownMs : ESCALATION_NOTIFY_COOLDOWN_MS
  const state = isObject(i.state) ? i.state : {}
  const facts = isObject(i.facts) ? i.facts : {}
  const ticketFacts = isObject(facts.tickets) ? facts.tickets : {}
  const activities = isObject(facts.activities) ? facts.activities : {}
  const factOf = (ticketId) => (isObject(ticketFacts[textOf(ticketId)]) ? ticketFacts[textOf(ticketId)] : {})
  const rows = escalationsOf(state)
  const byKey = new Map(rows.map((row) => [row.key, row]))
  const actions = []

  /** 有活动/已 ack ⇒ 视为已处置。 */
  const handledOf = (row) => {
    if (row.state === 'acked') return { handled: true, reason: 'acked' }
    const fact = factOf(row.ticketId)
    if (fact.terminal === true) return { handled: true, reason: 'ticket-terminal' }
    // L1：启动汇报出现 ⇒ 清除"未启动"升级（后续层不再有意义）。
    if (fact.started === true && layerIndex(row.layer) === 1) return { handled: true, reason: 'worker-started' }
    const since = toMs(row.lastNotifyAt) ?? toMs(row.createdAt) ?? nowMs
    const relevant = [textOf(fact.managerSessionId), textOf(fact.secretarySessionId)].filter((id) => id !== '')
    for (const sessionId of relevant) {
      const lastActivityMs = activities[sessionId]
      if (Number.isFinite(lastActivityMs) && lastActivityMs >= since) {
        return { handled: true, reason: `session-active:${sessionId}` }
      }
    }
    return { handled: false, reason: 'no-response' }
  }

  /** 找到需要自查的在途工单（dispatched + 未终态）。只处理有 dispatchedAt 的执行者工单。 */
  const tickets = isObject(state.tickets) ? Object.values(state.tickets).filter(isObject) : []
  const candidates = []
  for (const ticket of tickets) {
    const fact = factOf(ticket.id)
    if (fact.terminal === true) continue
    if (fact.dispatchedAtMs === undefined || !Number.isFinite(fact.dispatchedAtMs)) continue
    candidates.push({ ticket, fact })
  }

  for (const { ticket, fact } of candidates) {
    const key = escalationKeyOf({ chainId: textOf(ticket.chainId), ticketId: textOf(ticket.id) })
    const existing = byKey.get(key)
    if (isObject(existing) && (existing.state === 'cleared' || existing.state === 'acked')) {
      // 终态行保留审计（cap 内），不再生成动作。
      continue
    }
    const row = existing ?? normalizeEscalationRow({
      id: key,
      key,
      chainId: textOf(ticket.chainId) || null,
      ticketId: textOf(ticket.id) || null,
      layer: 'L1',
      state: 'open',
      severity: 'warning',
      createdAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
      deadlineAt: new Date(fact.dispatchedAtMs + ESCALATION_TIMEOUTS_MS.L1).toISOString(),
      rounds: 0,
    })
    if (!isObject(row)) continue
    const handled = handledOf(row)
    if (handled.handled === true) {
      actions.push({
        type: 'clear',
        key,
        row: { ...row },
        layer: row.layer,
        severity: row.severity,
        notify: null,
        eventKind: ESCALATION_EVENTS.CLEARED,
        reason: handled.reason,
        textInput: { ageText: '', pointer: `${SUPERAGENT_DIR}/state.json 工单 ${ticket.id}` },
      })
      continue
    }
    // 刚到点：创建 L1 行（若尚未）或按层推进。
    const createdAtMs = toMs(row.createdAt) ?? nowMs
    const lastNotifyMs = toMs(row.lastNotifyAt)
    if (existing === undefined) {
      const deadline = fact.dispatchedAtMs + ESCALATION_TIMEOUTS_MS.L1
      if (nowMs < deadline) continue // 还在 20min 内 ⇒ 不动作（静默）
      const opened = {
        ...row,
        lastNotifyAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
        deadlineAt: new Date(nowMs + ESCALATION_TIMEOUTS_MS.L2).toISOString(),
        history: [...row.history, { at: new Date(nowMs).toISOString(), layer: 'L1', event: 'opened', notifyOk: null }].slice(-20),
      }
      actions.push({
        type: 'open',
        key,
        row: opened,
        layer: 'L1',
        severity: 'warning',
        notify: 'manager',
        eventKind: ESCALATION_EVENTS.WORKER_TO_MANAGER,
        reason: 'startup-missing',
        textInput: {
          ageText: formatAge(nowMs - fact.dispatchedAtMs),
          pointer: `${SUPERAGENT_DIR}/state.json 工单 ${ticket.id} / ticket.flow.dispatchedAt`,
          managerSessionId: textOf(fact.managerSessionId),
          secretarySessionId: textOf(fact.secretarySessionId),
        },
      })
      continue
    }
    // 已有 open 行：先看本层是否到时限（L1 等总管回执 = L2 的 10min；L2 等秘书 = L3 的 20min）。
    const nextLayerOfRow = nextLayer(row.layer)
    const layerWaitMs = timeoutOfLayer(nextLayerOfRow)
    const waited = lastNotifyMs === undefined ? nowMs - createdAtMs : nowMs - lastNotifyMs
    const lastWarned = row.lastNotifyAt !== null
    // 连续两轮未处置：若已在本层通知过且冷却已过 ⇒ 升层 + severity 升（一次）。
    if (lastWarned && waited >= cooldownMs && layerIndex(row.layer) < ESCALATION_LAYERS.length) {
      const layer = nextLayer(row.layer)
      const severity = bumpSeverity(row.severity)
      const advanced = {
        ...row,
        layer,
        severity,
        rounds: 0,
        state: 'open',
        updatedAt: new Date(nowMs).toISOString(),
        deadlineAt: new Date(nowMs + timeoutOfLayer(layer)).toISOString(),
        lastNotifyAt: new Date(nowMs).toISOString(),
        needsUser: layerIndex(layer) >= 3,
        history: [...row.history, { at: new Date(nowMs).toISOString(), layer, event: 'advanced', notifyOk: null }].slice(-20),
      }
      actions.push({
        type: 'advance',
        key,
        row: advanced,
        layer,
        severity,
        notify: notifyTargetOfLayer(layer),
        eventKind: eventOfLayer(layer),
        reason: `no-handling-rounds:${row.rounds}`,
        textInput: {
          ageText: formatAge(waited),
          pointer: `${SUPERAGENT_DIR}/state.json escalations/${textOf(ticket.id)}`,
          managerSessionId: textOf(fact.managerSessionId),
          secretarySessionId: textOf(fact.secretarySessionId),
        },
      })
      if (layerIndex(layer) >= 3) {
        actions.push({
          type: 'needs-user',
          key,
          row: advanced,
          layer,
          severity,
          notify: 'user',
          eventKind: null,
          reason: 'needs-user-attention',
          textInput: { pointer: `${SUPERAGENT_DIR}/state.json escalations/${textOf(ticket.id)}` },
        })
      }
      continue
    }
    // 本层等待超时（L1→L2 / L2→L3）：目标无活动 ⇒ 升层。
    if (lastWarned && waited >= layerWaitMs && layerIndex(row.layer) < ESCALATION_LAYERS.length) {
      const layer = nextLayer(row.layer)
      const severity = bumpSeverity(row.severity)
      const advanced = {
        ...row,
        layer,
        severity,
        rounds: 0,
        state: 'open',
        updatedAt: new Date(nowMs).toISOString(),
        deadlineAt: new Date(nowMs + timeoutOfLayer(layer)).toISOString(),
        lastNotifyAt: new Date(nowMs).toISOString(),
        needsUser: layerIndex(layer) >= 3,
        history: [...row.history, { at: new Date(nowMs).toISOString(), layer, event: `timeout-${row.layer}`, notifyOk: null }].slice(-20),
      }
      actions.push({
        type: 'advance',
        key,
        row: advanced,
        layer,
        severity,
        notify: notifyTargetOfLayer(layer),
        eventKind: eventOfLayer(layer),
        reason: `${row.layer}-timeout-without-response`,
        textInput: {
          ageText: formatAge(waited),
          pointer: `${SUPERAGENT_DIR}/state.json escalations/${textOf(ticket.id)}`,
          managerSessionId: textOf(fact.managerSessionId),
          secretarySessionId: textOf(fact.secretarySessionId),
        },
      })
      if (layerIndex(layer) >= 3) {
        actions.push({
          type: 'needs-user',
          key,
          row: advanced,
          layer,
          severity,
          notify: 'user',
          eventKind: null,
          reason: 'needs-user-attention',
          textInput: { pointer: `${SUPERAGENT_DIR}/state.json escalations/${textOf(ticket.id)}` },
        })
      }
      continue
    }
    // 仍在冷却内/本层等待内 ⇒ 不动（静默）。
  }

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.35 Ring2 B6：
  // **总管静默停工**——链 running + 总管名下 job teardown/消失 + 总管会话无活动 ⇒ **直接 L2 注入 lead**
  // （不经过 L1；L1 是「执行者未启动」，与本场景无关）；lead 超时未处置 ⇒ L3 用户（看板 needsUser）。
  // 幂等：row key = `stall:<managerSessionId>:<jobId>`，同 job 重复扫描只更新不重复开行。
  // -------------------------------------------------------------------------
  const chainsOfState = isObject(state.chains) ? state.chains : {}
  const managerStalls = Array.isArray(facts.managerStalls) ? facts.managerStalls.filter(isObject) : []
  const stallKeyOf = (stall) => {
    const managerSessionId = textOf(stall.managerSessionId)
    const jobId = textOf(stall.jobId) || '-'
    return managerSessionId === '' ? '' : `stall:${managerSessionId}:${jobId}`
  }
  const activitySince = (sessionId, since) => {
    const value = activities[textOf(sessionId)]
    return Number.isFinite(value) && value >= since
  }
  const stallPointerOf = (row) => `${textOf(row.chainId) !== '' ? `链 ${textOf(row.chainId)} / ` : ''}总管会话 ${textOf(row.managerSessionId) || '?'}（state.escalations/${textOf(row.key) || '-'}）`
  // A) 既有 B6 open 行：链不再 running ⇒ 处置完成；总管/lead 恢复活动 ⇒ 视为已响应；L2 静默超时 ⇒ 升 L3。
  for (const row of rows) {
    if (textOf(row.source) !== ESCALATION_SOURCES.MANAGER_SILENT || row.state !== 'open') continue
    const chain = isObject(chainsOfState[row.chainId]) ? chainsOfState[row.chainId] : undefined
    // 早期环2：六态口径——链在流水线中 = queued/running（挂起/待处理不算继续跑；本文件保持零依赖）。
    const chainStatus = isObject(chain) ? textOf(chain.status) : ''
    const chainRunning = chainStatus === 'running' || chainStatus === 'queued'
    // 当前环总管（per-ticket：cursor+1 环行且未 archivedAt；per-chain：chain.managerSessionId）。
    const currentManagerId = (() => {
      if (!isObject(chain)) return ''
      const ring = Number.isInteger(chain.cursor) ? chain.cursor + 1 : 1
      const ringRows = Array.isArray(chain.managers) ? chain.managers : []
      const ringRow = ringRows.find((item) => isObject(item) && Number.isInteger(item.ring) && item.ring === ring)
      if (isObject(ringRow) && textOf(ringRow.archivedAt) === '' && textOf(ringRow.sessionId) !== '') return textOf(ringRow.sessionId)
      if (ringRows.length === 0) return textOf(chain.managerSessionId)
      return ''
    })()
    const lastNotifyMs = toMs(row.lastNotifyAt)
    const createdAtMs = toMs(row.createdAt) ?? nowMs
    const since = lastNotifyMs ?? createdAtMs
    const waited = nowMs - (lastNotifyMs ?? createdAtMs)
    const managerActive = activitySince(row.managerSessionId, since)
    const leadActive = activitySince(row.secretarySessionId, since)
    const canAdvance = lastNotifyMs !== undefined
      && waited >= cooldownMs
      && layerIndex(row.layer) < layerIndex(MANAGER_SILENT_MAX_LAYER)
    if (chainRunning !== true) {
      actions.push({
        type: 'clear', key: row.key, row: { ...row }, layer: row.layer, severity: row.severity,
        notify: null, eventKind: ESCALATION_EVENTS.CLEARED, reason: 'chain-not-running', textInput: {},
      })
      continue
    }
    // 环已轮换（当前总管≠停工行总管）⇒ 链已推进，旧静默停工行不再有效（清行保留审计）。
    if (currentManagerId !== '' && currentManagerId !== textOf(row.managerSessionId)) {
      actions.push({
        type: 'clear', key: row.key, row: { ...row }, layer: row.layer, severity: row.severity,
        notify: null, eventKind: ESCALATION_EVENTS.CLEARED, reason: 'manager-rotated', textInput: {},
      })
      continue
    }
    if (managerActive === true) {
      actions.push({
        type: 'clear', key: row.key, row: { ...row }, layer: row.layer, severity: row.severity,
        notify: null, eventKind: ESCALATION_EVENTS.CLEARED, reason: 'manager-active', textInput: {},
      })
      continue
    }
    if (leadActive === true) {
      actions.push({
        type: 'clear', key: row.key, row: { ...row }, layer: row.layer, severity: row.severity,
        notify: null, eventKind: ESCALATION_EVENTS.CLEARED, reason: 'lead-active', textInput: {},
      })
      continue
    }
    if (canAdvance === true) {
      const layer = nextLayer(row.layer)
      const severity = bumpSeverity(row.severity)
      const advanced = {
        ...row,
        layer,
        severity,
        rounds: 0,
        state: 'open',
        updatedAt: new Date(nowMs).toISOString(),
        deadlineAt: new Date(nowMs + timeoutOfLayer(layer)).toISOString(),
        lastNotifyAt: new Date(nowMs).toISOString(),
        needsUser: layerIndex(layer) >= 3,
        history: [...row.history, { at: new Date(nowMs).toISOString(), layer, event: 'manager-silent-timeout', notifyOk: null }].slice(-20),
      }
      actions.push({
        type: 'advance', key: row.key, row: advanced, layer, severity,
        notify: notifyTargetOfLayer(layer), eventKind: eventOfLayer(layer),
        reason: 'manager-silent-timeout-without-response',
        textInput: { ageText: formatAge(waited), pointer: stallPointerOf(row) },
      })
      if (layerIndex(layer) >= 3) {
        actions.push({
          type: 'needs-user', key: row.key, row: advanced, layer, severity,
          notify: 'user', eventKind: null, reason: 'needs-user-attention',
          textInput: { pointer: stallPointerOf(row) },
        })
      }
      continue
    }
    // 未到升层时限且无人响应 ⇒ 保持 open 等待（不重复注入，escalation emitNotify 只在动作时触发）。
  }
  // B) 本轮新证据：无既有行 ⇒ 建 L2 行并**立即**注入 lead（notify=secretary ⇒ index.js injectSecretary）。
  for (const stall of managerStalls) {
    const key = stallKeyOf(stall)
    if (key === '') continue
    if (byKey.has(key)) continue
    const chainId = textOf(stall.chainId)
    const managerSessionId = textOf(stall.managerSessionId)
    const createdAt = new Date(nowMs).toISOString()
    const jobId = textOf(stall.jobId)
    const evidence = {
      jobId,
      jobKind: textOf(stall.jobKind),
      jobLabel: textOf(stall.jobLabel),
      jobDetail: textOf(stall.jobDetail),
      cause: textOf(stall.cause) || 'teardown',
      teardownAtMs: Number.isFinite(stall.teardownAtMs) ? stall.teardownAtMs : undefined,
      managerLastActivityMs: Number.isFinite(stall.managerLastActivityMs) ? stall.managerLastActivityMs : undefined,
      silentAgeMs: Number.isFinite(stall.silentAgeMs) ? stall.silentAgeMs : undefined,
      silentMs: Number.isFinite(stall.silentMs) ? stall.silentMs : undefined,
      inferred: stall.inferred === true,
      reason: textOf(stall.reason),
      workspace: textOf(stall.workspace),
    }
    const title = `总管静默停工：${chainId}`.length > 24 ? `总管静默停工：${chainId}`.slice(0, 23) + '…' : `总管静默停工：${chainId}`
    const reasonText = `${textOf(stall.reason) || 'job-teardown-manager-silent'}: 总管 ${managerSessionId} 名下 job ${jobId || '?'} ${evidence.cause === 'vanished' ? '消失' : '被 teardown'}，会话无活动 ⇒ L2 注入秘书`
    const row = normalizeEscalationRow({
      id: key,
      key,
      chainId,
      ticketId: null,
      source: ESCALATION_SOURCES.MANAGER_SILENT,
      managerSessionId,
      secretarySessionId: textOf(stall.secretarySessionId),
      layer: MANAGER_SILENT_START_LAYER,
      state: 'open',
      severity: 'warning',
      title,
      reason: reasonText,
      evidence,
      createdAt,
      updatedAt: createdAt,
      deadlineAt: new Date(nowMs + timeoutOfLayer(MANAGER_SILENT_START_LAYER)).toISOString(),
      rounds: 0,
    })
    if (!isObject(row)) continue
    const opened = {
      ...row,
      lastNotifyAt: createdAt,
      updatedAt: createdAt,
      history: [...row.history, { at: createdAt, layer: MANAGER_SILENT_START_LAYER, event: 'opened', notifyOk: null }].slice(-20),
    }
    byKey.set(key, opened)
    actions.push({
      type: 'open',
      key,
      row: opened,
      layer: MANAGER_SILENT_START_LAYER,
      severity: 'warning',
      notify: 'secretary',
      eventKind: ESCALATION_EVENTS.MANAGER_SILENT,
      reason: textOf(stall.reason) || 'job-teardown-manager-silent',
      textInput: {
        ageText: Number.isFinite(stall.silentAgeMs) ? formatAge(stall.silentAgeMs) : '',
        pointer: `${chainId !== '' ? `链 ${chainId} / ` : ''}总管会话 ${managerSessionId}（state.escalations/${key}）`,
      },
    })
  }

  // -------------------------------------------------------------------------
  // C) 早期版本 R5 P0C：**review.pending + 总管 inactive > 3min ⇒ L2**。
  // 事故：审阅请求被静默吞/总管无响应，链卡死 40 分钟零告警（靠人工唤醒）；旧 L2 只按「总管无活动
  // 10min」且只对已派发票的 L1 链生效，review-pending 票（running、无 L1）永不告警。
  // 行 key 独立（`review:<chain>|<ticket>`），与 L1/L2/L3、B6 静默停工行互不覆盖；幂等：
  // 同证据只开 1 行、总管恢复活动 ⇒ clear、冷却后可升 L3（用户可见）。
  // -------------------------------------------------------------------------
  const reviewKeyOf = (chainId, ticketId) => `review:${textOf(chainId) || '-'}|${textOf(ticketId) || '-'}`
  const reviewPointerOf = (chainId, ticketId, key) => `${chainId !== '' ? `链 ${chainId} / ` : ''}工单 ${ticketId}（state.escalations/${key}）`
  const reviewCandidates = new Map()
  for (const [ticketId, fact] of Object.entries(ticketFacts)) {
    if (!isObject(fact) || fact.reviewPending !== true) continue
    if (fact.terminal === true) continue
    const chainId = textOf(fact.chainId)
    reviewCandidates.set(reviewKeyOf(chainId, ticketId), { ticketId, chainId, fact })
  }
  // C1) 既有 review-pending open 行：证据消失（不再 pending / 链不 running）⇒ clear；
  // 总管在行创建/最近通知后恢复活动 ⇒ clear；静默超冷却 ⇒ 升 L3（needs-user）。
  for (const row of rows) {
    if (textOf(row.source) !== ESCALATION_SOURCES.REVIEW_PENDING || row.state !== 'open') continue
    const key = row.key
    const candidate = reviewCandidates.get(key)
    const chain = isObject(chainsOfState[row.chainId]) ? chainsOfState[row.chainId] : undefined
    const chainStatus = textOf(chain?.status)
    const chainRunning = chainStatus === 'running' || chainStatus === 'queued'
    if (candidate === undefined || chainRunning !== true) {
      actions.push({
        type: 'clear', key, row: { ...row }, layer: row.layer, severity: row.severity,
        notify: null, eventKind: ESCALATION_EVENTS.CLEARED,
        reason: candidate === undefined ? 'review-not-pending' : 'chain-not-running', textInput: {},
      })
      continue
    }
    const lastNotifyMs = toMs(row.lastNotifyAt)
    const since = lastNotifyMs ?? toMs(row.createdAt) ?? nowMs
    if (activitySince(row.managerSessionId, since) === true) {
      actions.push({
        type: 'clear', key, row: { ...row }, layer: row.layer, severity: row.severity,
        notify: null, eventKind: ESCALATION_EVENTS.CLEARED, reason: 'manager-active', textInput: {},
      })
      continue
    }
    const waited = nowMs - since
    const canAdvance = lastNotifyMs !== undefined
      && waited >= cooldownMs
      && layerIndex(row.layer) < layerIndex(REVIEW_PENDING_MAX_LAYER)
    if (canAdvance === true) {
      const layer = nextLayer(row.layer)
      const severity = bumpSeverity(row.severity)
      const advanced = {
        ...row,
        layer,
        severity,
        rounds: 0,
        state: 'open',
        updatedAt: new Date(nowMs).toISOString(),
        deadlineAt: new Date(nowMs + timeoutOfLayer(layer)).toISOString(),
        lastNotifyAt: new Date(nowMs).toISOString(),
        needsUser: layerIndex(layer) >= 3,
        history: [...row.history, { at: new Date(nowMs).toISOString(), layer, event: 'review-pending-timeout', notifyOk: null }].slice(-20),
      }
      actions.push({
        type: 'advance', key, row: advanced, layer, severity,
        notify: notifyTargetOfLayer(layer), eventKind: eventOfLayer(layer),
        reason: 'review-pending-manager-inactive-timeout',
        textInput: { ageText: formatAge(waited), pointer: reviewPointerOf(row.chainId, row.ticketId, key), managerSessionId: textOf(row.managerSessionId) },
      })
      if (layerIndex(layer) >= 3) {
        actions.push({
          type: 'needs-user', key, row: advanced, layer, severity,
          notify: 'user', eventKind: null, reason: 'needs-user-attention',
          textInput: { pointer: reviewPointerOf(row.chainId, row.ticketId, key) },
        })
      }
    }
  }
  // C2) 本轮新证据：评审 pending 超 3min 且总管 inactive > 3min ⇒ 开 L2 行并注入 lead/秘书。
  for (const [key, candidate] of reviewCandidates) {
    if (byKey.has(key)) continue
    const { ticketId, chainId, fact } = candidate
    const chain = isObject(chainsOfState[chainId]) ? chainsOfState[chainId] : undefined
    const chainStatus = textOf(chain?.status)
    if (!(chainStatus === 'running' || chainStatus === 'queued')) continue
    const managerSessionId = textOf(fact.managerSessionId)
    if (managerSessionId === '') continue // 无总管会话不伪造告警（缺注册由 N4/per-ticket 通知覆盖）
    const pendingAtMs = Number.isFinite(fact.reviewRequestedAtMs) ? fact.reviewRequestedAtMs : undefined
    if (pendingAtMs === undefined || !Number.isFinite(nowMs)) continue // 时间不可判定 ⇒ 不动（不猜）
    const pendingAgeMs = Math.max(0, nowMs - pendingAtMs)
    const lastActivityMs = activities[managerSessionId]
    const inactiveMs = Number.isFinite(lastActivityMs) ? nowMs - lastActivityMs : undefined
    const managerInactive = inactiveMs === undefined || inactiveMs > REVIEW_PENDING_INACTIVE_MS
    if (!(pendingAgeMs > REVIEW_PENDING_INACTIVE_MS && managerInactive === true)) continue
    const createdAt = new Date(nowMs).toISOString()
    const row = normalizeEscalationRow({
      id: key,
      key,
      chainId,
      ticketId,
      source: ESCALATION_SOURCES.REVIEW_PENDING,
      managerSessionId,
      layer: REVIEW_PENDING_START_LAYER,
      state: 'open',
      severity: 'warning',
      title: `审阅无响应：${ticketId}`,
      reason: `review.pending ${Math.floor(pendingAgeMs / 60000)}m + 总管 ${managerSessionId} ${inactiveMs === undefined ? '无活动' : `inactive ${Math.floor(inactiveMs / 60000)}m`} ⇒ L2`,
      createdAt,
      updatedAt: createdAt,
      deadlineAt: new Date(nowMs + timeoutOfLayer(REVIEW_PENDING_START_LAYER)).toISOString(),
      rounds: 0,
    })
    if (!isObject(row)) continue
    const opened = {
      ...row,
      lastNotifyAt: createdAt,
      updatedAt: createdAt,
      history: [...row.history, { at: createdAt, layer: REVIEW_PENDING_START_LAYER, event: 'opened', notifyOk: null }].slice(-20),
    }
    byKey.set(key, opened)
    actions.push({
      type: 'open',
      key,
      row: opened,
      layer: REVIEW_PENDING_START_LAYER,
      severity: 'warning',
      notify: 'secretary',
      eventKind: ESCALATION_EVENTS.MANAGER_TO_SECRETARY,
      reason: 'review-pending-manager-inactive',
      textInput: { ageText: formatAge(pendingAgeMs), pointer: reviewPointerOf(chainId, ticketId, key), managerSessionId },
    })
  }

  // 输出合并后的行集合：把动作里的新行合入（其余原样）。
  const actionRowByKey = new Map()
  // clear 动作不写行（从 open 集合中移除 ⇒ 写 cleared 行需要审计；这里也合入 cleared 行）
  for (const action of actions) {
    if (isObject(action.row)) {
      actionRowByKey.set(action.key, {
        ...action.row,
        state: action.type === 'clear' ? 'cleared' : 'open',
        ...(action.type === 'clear' ? { clearedAt: new Date(nowMs).toISOString(), clearReason: action.reason } : {}),
        updatedAt: new Date(nowMs).toISOString(),
      })
    }
  }
  const merged = []
  const used = new Set()
  for (const row of rows) {
    if (actionRowByKey.has(row.key)) {
      merged.push(actionRowByKey.get(row.key))
      used.add(row.key)
      continue
    }
    // 未产生动作的行：保留原行（open 行继续等待）。
    merged.push(row)
  }
  for (const [key, row] of actionRowByKey) if (!used.has(key)) merged.push(row)
  // cap：保留最近 ESCALATION_CAP（按 updatedAt）。
  const capped = merged
    .slice()
    .sort((left, right) => String(left.updatedAt).localeCompare(String(right.updatedAt)))
    .slice(-ESCALATION_CAP)
  return { actions, rows: capped }
}

/** 人类时长（ms → 20m/1h10m）。 */
export function formatAge(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0m'
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return `${Math.max(1, Math.floor(ms / 1000))}s`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return hours > 0 ? (rest === 0 ? `${hours}h` : `${hours}h${rest}m`) : `${rest}m`
}

/**
 * 显式回执（工具 `superagent_escalation_ack` 的纯逻辑）：ack 一条 open 行。
 * @param {object[]} rows 变更前的 state.escalations
 * @param {{id?:string,key?:string,by?:string,note?:string,at?:string}} input
 * @returns {{ok:boolean,code?:string,row?:object,index?:number,changed?:boolean}}
 */
export function ackEscalationRow(rows, input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const list = Array.isArray(rows) ? rows : []
    const id = textOf(i.id)
    const key = textOf(i.key)
    const index = list.findIndex((row) => isObject(row) && (
      (id !== '' && (row.id === id || row.key === id))
      || (key !== '' && row.key === key)
    ))
    if (index < 0) return { ok: false, code: 'escalation/not-found' }
    const row = normalizeEscalationRow(list[index])
    if (!isObject(row)) return { ok: false, code: 'escalation/invalid' }
    if (row.state !== 'open') return { ok: true, changed: false, row, index, code: 'escalation/not-open' }
    const at = textOf(i.at) || new Date().toISOString()
    const next = {
      ...row,
      state: 'acked',
      needsUser: false,
      ackedAt: at,
      ackBy: textOf(i.by) || null,
      ackNote: textOf(i.note) || null,
      updatedAt: at,
      history: [...row.history, { at, layer: row.layer, event: 'acked', notifyOk: true }].slice(-20),
    }
    return { ok: true, changed: true, row: next, index }
  } catch {
    return { ok: false, code: 'escalation/internal' }
  }
}

/**
 * 升级引擎（注入 IO）：每 tick 对一个 workspace 规划 + 落账 + 通知。
 *
 * @param {object} deps
 * @param {(workspace:string)=>Promise<object>} deps.readState
 * @param {(workspace:string, mutate:(state:object)=>any)=>Promise<any>} deps.withState
 * @param {(workspace:string, event:object)=>Promise<void>} deps.appendEvent
 * @param {(workspace:string)=>Promise<object>} [deps.gatherFacts] 客观事实采集（见 planEscalationTick 的 facts）：
 * 派发时间/启动证据/终态/当前环总管/秘书会话 + 相关会话 lastActivityMs（live 事件表 → projcache mtime 兜底）。
 * @param {(input:{workspace:string, row:object, text:string, layer:string, sessionId?:string})=>Promise<object>} [deps.injectManager]
 * @param {(input:{workspace:string, row:object, text:string})=>Promise<object>} [deps.injectSecretary]
 * @param {(line:string)=>void} [deps.trace]
 * @param {(workspace:string)=>void} [deps.traceAt] 可选（工作区级 trace）
 * @param {()=>number} [deps.now]
 * @returns {{tick:(workspace:string, options?:object)=>Promise<object>, ack:(workspace:string,input:object)=>Promise<object>, lastError:()=>string|null}}
 */
export function createEscalationEngine(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const clock = typeof d.now === 'function' ? d.now : () => Date.now()
  let lastError = null

  /**
   * 一轮检测 + 落账 + 通知（幂等；失败 fail-soft；无动作 ⇒ 静默）。
   * @param {string} workspace
   * @param {{suppressedSubjectKeys?:Set<string>|string[]}} [options]
   * 早期版本 / F9-D R2：本轮 watchdog 告警**已注入成功**的 subject 集合（同 subject 本轮不再重复注入；
   * 账本/事件照写并标 `notifySuppressed`）。
   * @returns {Promise<{ok:boolean, actions?:number, notified?:number, suppressed?:number, rows?:number, code?:string}>}
   */
  async function tick(workspace, options = {}) {
    try {
      if (typeof workspace !== 'string' || workspace === '') return { ok: false, code: 'no-workspace' }
      if (typeof d.readState !== 'function' || typeof d.withState !== 'function') return { ok: false, code: 'not-configured' }
      const opts = isObject(options) ? options : {}
      // 注入去重集合（只读；非法值忽略）。键形状=attention-subject#attentionSubjectKeyOf。
      const suppressedSubjectKeys = opts.suppressedSubjectKeys instanceof Set
        ? new Set([...opts.suppressedSubjectKeys].filter((key) => typeof key === 'string' && key !== ''))
        : new Set((Array.isArray(opts.suppressedSubjectKeys) ? opts.suppressedSubjectKeys : []).filter((key) => typeof key === 'string' && key !== ''))
      let suppressedCount = 0
      const nowMs = typeof clock() === 'number' ? clock() : Date.now()
      // ① 异步采集客观事实（live 事件表 + projcache 兜底；失败 ⇒ 空事实，不阻断规划）。
      let facts = {}
      if (typeof d.gatherFacts === 'function') {
        try { facts = await d.gatherFacts(workspace) } catch (error) {
          traceFn(`escalation gatherFacts failed ${workspace}: ${String(error)}`)
          facts = {}
        }
      }
      // ② 纯规划 + 单事务写回（state.escalations）。
      const plan = await d.withState(workspace, (state) => {
        const planned = planEscalationTick({
          state,
          nowMs,
          facts,
          notifyCooldownMs: d.notifyCooldownMs,
        })
        state.escalations = planned.rows
        return planned
      })
      // ② 事件 + 通知（state 已落账；IO 失败不影响后续 tick）。
      const actions = Array.isArray(plan?.actions) ? plan.actions : []
      let notified = 0
      for (const action of actions) {
        try {
          // 早期版本 / F9-D R2：**同 subject 单注入**——本轮 watchdog 告警已注入同一对象 ⇒ 本动作不再注入
          // （账本行已在上方 withState 落账、事件照写在下方并标 `notifySuppressed`；⛔ 不删/不改账本）。
          // clear/needs-user 本来不投递外部会话（user 层由看板承载）⇒ 不参与去重。
          const injectable = action.type !== 'clear' && action.type !== 'needs-user' && action.notify !== 'user'
          const suppressed = injectable && suppressedSubjectKeys.has(attentionSubjectKeyOf(action.row))
          if (suppressed) suppressedCount += 1
          if (typeof d.appendEvent === 'function' && typeof action.eventKind === 'string') {
            await d.appendEvent(workspace, {
              kind: action.eventKind,
              escalation: {
                key: action.key,
                chainId: action.row?.chainId ?? null,
                ticketId: action.row?.ticketId ?? null,
                layer: action.layer,
                severity: action.severity,
                reason: action.reason,
                rounds: action.row?.rounds ?? 0,
              },
              // 同 subject 去重如实标注（既有 event kind 的可选追加字段；旧读者零变化）。
              ...(suppressed ? { notifySuppressed: true, notifySuppressedBy: 'watchdog-alert' } : {}),
              at: new Date(nowMs).toISOString(),
            })
          }
          if (suppressed) {
            traceFn(`escalation notify suppressed (same subject already injected by watchdog alert) ${workspace}: ${action.type}:${action.layer}:${action.key}`)
            continue
          }
          const result = await emitNotify(workspace, action, nowMs)
          if (result?.ok === true) notified += 1
          await appendNotifyAudit(workspace, action, result)
        } catch (error) {
          traceFn(`escalation action failed ${action.key}: ${String(error)}`)
        }
      }
      if (actions.length > 0) {
        const summary = actions.map((action) => `${action.type}:${action.layer}:${action.key}`).join(', ')
        traceFn(`escalation tick ${workspace}: actions=${actions.length} notified=${notified} suppressed=${suppressedCount} [${summary.slice(0, 400)}]`)
      }
      return { ok: true, actions: actions.length, notified, suppressed: suppressedCount, rows: Array.isArray(plan?.rows) ? plan.rows.length : 0 }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      traceFn(`escalation tick failed ${workspace}: ${lastError}`)
      return { ok: false, code: 'internal', message: lastError }
    }
  }

  /**
   * 早期版本 R8b（收敛版）：
   * 通知漏斗审计字段落**既有事件 kind**（⛔ 不新增事件 kind；字段可选追加、无 migration）：
   * `injected{targetSessionId,tracePath,objectRefs,resolvedVia,ok,code}` —— 可沿中间量追到最初会话。
   * 注入器未返回审计（旧路径/测试 fake）⇒ 不落审计事件（行为逐字不变）。
   */
  async function appendNotifyAudit(workspace, action, result) {
    try {
      if (!isObject(result?.audit)) return
      const kind = textOf(action?.eventKind)
      if (kind === '' || typeof d.appendEvent !== 'function') return
      await d.appendEvent(workspace, {
        kind,
        escalation: {
          key: action.key,
          chainId: action.row?.chainId ?? null,
          ticketId: action.row?.ticketId ?? null,
          layer: action.layer,
          severity: action.severity,
          reason: action.reason,
        },
        injected: { ...result.audit },
        notifyAudit: true,
        at: new Date(nowMsOf()).toISOString(),
      })
    } catch {
      /* 审计 best-effort：不阻断升级主流程 */
    }
  }

  /** 按层投递通知（manager/secretary/user）；user 层不额外注入（看板 needsUser 行即可）。 */
  async function emitNotify(workspace, action, nowMs) {
    const row = isObject(action.row) ? action.row : {}
    const text = buildEscalationText(row, action.textInput)
    if (action.type === 'clear') return { ok: true, mode: 'none' }
    if (action.notify === 'manager') {
      const sessionId = textOf(action.textInput?.managerSessionId)
      if (sessionId !== '' && typeof d.injectManager === 'function') {
        return d.injectManager({ workspace, row, text, layer: action.layer, sessionId })
      }
      return { ok: false, code: 'manager-session-missing' }
    }
    if (action.notify === 'secretary') {
      if (typeof d.injectSecretary === 'function') return d.injectSecretary({ workspace, row, text })
      return { ok: false, code: 'secretary-injector-missing' }
    }
    // user：由看板 needsUser 行承载；这里只记录（不直接打扰用户）。
    traceFn(`escalation needs-user ${row.key}: ${text.slice(0, 200)}`)
    return { ok: true, mode: 'board' }
  }

  /**
   * 显式回执（工具面）：ack 后 append `escalation/acked` 事件（幂等：已非 open ⇒ changed=false 不发事件）。
   * @param {string} workspace
   * @param {{id?:string,key?:string,by?:string,note?:string}} input
   */
  async function ack(workspace, input = {}) {
    try {
      if (typeof workspace !== 'string' || workspace === '') return { ok: false, code: 'no-workspace' }
      const result = await d.withState(workspace, (state) => {
        const rows = Array.isArray(state.escalations) ? state.escalations : []
        const acked = ackEscalationRow(rows, { ...input, at: new Date(nowMsOf()).toISOString() })
        if (acked.ok !== true) return acked
        if (acked.changed === true) {
          state.escalations = rows.map((row, index) => (index === acked.index ? acked.row : row))
        }
        return acked
      })
      if (result?.ok === true && result.changed === true && typeof d.appendEvent === 'function') {
        await d.appendEvent(workspace, {
          kind: ESCALATION_EVENTS.ACKED,
          escalation: {
            key: result.row?.key ?? null,
            chainId: result.row?.chainId ?? null,
            ticketId: result.row?.ticketId ?? null,
            layer: result.row?.layer ?? null,
          },
          by: textOf(input.by) || null,
          note: textOf(input.note) || null,
          at: new Date(nowMsOf()).toISOString(),
        })
      }
      return result
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      return { ok: false, code: 'internal', message: lastError }
    }
  }

  function nowMsOf() {
    const value = clock()
    return typeof value === 'number' ? value : Date.now()
  }

  return { tick, ack, lastError: () => lastError }
}
