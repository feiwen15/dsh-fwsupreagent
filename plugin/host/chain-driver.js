/**
 * chain-driver.js — 链驱动注入器：把链运行固定流程的每一步**在代码级主动注入提示词**。
 *
 * 按用户要求
 * 定性：这是用户明确新要求；**"不注入也能跑"= 验收失败**（施工规格 §9.5）。
 *
 * 设计依据：`早期证据目录` §9（模块/注入点/降级/验收）；设计稿 v3 §3.4/§3.5/§8。
 *
 * 固定五步（代码级不可跳步）：
 *   ① 执行者完成并自行测试 → ② 总管审阅 → ③ 更新链状态 → ④ 压缩记忆（最近 3 任务）→ ⑤ 继续下一任务
 * 注入点（与五步一一对应，见 §9.2）：
 *   I1 onExecutorReported  → 总管（审阅请求 + 窗口卡 + 检查清单）
 *   I2 onReviewRejected    → 执行者（同一工单新 attempt 的任务卡：不符项/复现/期望/上轮摘要）
 *   I3 onReviewApproved    → 总管（T1 压缩指令 + 重建后的窗口卡）
 *   I4 onChainReplanned    → 总管（记忆窗口重置 + 新链上下文）
 *   I5 onChainEnded        → 总管（交接/清理）+ 秘书（链摘要/终局交付口径）
 *   I6 onFailureEscalated  → 总管/秘书（"状态已更新"确认 + 原因 + 指针）
 *
 * 三条硬约束：
 *  1) **幂等**：`<point>:<subject>` 去重键持久在 `ticket.flow.injections[]` / `chain.injections{}`，
 * 与状态更新同一 `withState` 原子 check-and-mark（重复事件不重复注入，不重复记事件）；
 *  2) **唤醒降级**：目标运行中 ⇒ steer；空闲 ⇒ followup；followup 不可用 ⇒ inject；目标解析失败 ⇒
 *     `{ok:false, code:'agent-missing'}`（调用方据此降级，不静默等待）；
 *  3) **可审计**：成功/失败都 `trace('chain-driver inject …')` + `appendEvent({kind:'chain/injection',…})`。
 *
 * 零 `@deepseek-ai/*` import；所有对外方法 try/catch，**永不抛**（拿不到就返回结构化失败）。
 *
 * 早期版本 / F9-B R4 接线说明（⛔ 本模块不写 item.state）：
 * 本模块是**注入/提示词驱动**（I1–I6），不持有票/链状态写路径（全文件 0 处 `tickets.transition`/链状态写）。
 * 票/链驱动 `scope.items[].state` 的唯一写入口因此接在**状态机本身**：
 *     `tickets.js#transition`（票唯一改 status 入口）+ `chain.js#advanceChain/stopChain`（链终态），
 * 装配层 `index.js`（handleReport/decideReview/advance）负责把 before/after 落既有 `scope/updated` 审计。
 *   ⛔ 若在本模块再写一次 state，会形成第二套驱动（违反单一来源）⇒ 本模块只留此接线说明，不重复写。
 */

import { clone, appendEvent, readState, withState } from './storage.js'
import { isNonEmptyString, fromTicketStatus, isTerminalChain, isTerminalStatus, toMs } from './status-normalize.js'
// 早期版本 R2-A1：通知追踪字段白名单单一来源（host/notification-address.js）。
// 早期版本 R4-B1：I5/I6 秘书目标统一解析标签（既有 chain/injection 事件审计字段用）。
import { NOTIFICATION_VIA, notificationViaFromSourceOf, pickNotificationTraceFields } from './notification-address.js'
// 早期版本 R4-B1：冷投递 sender 候选阶梯单点实现（host/teams.js；⛔ 不再本地复制）。
import { coldSenderCandidatesOf } from './teams.js'
import { managerMemoryOf, markCompressionRequested, rebuildManagerMemory, resetManagerMemory } from './chain-memory.js'
// 2026-12-07（authz 记录批 R4 / lead D4）：链审阅卡「授权等级 + 仍要问」解析（单源 scopes.js；只读/可见，⛔ 硬拦）。
import { authzLineForChainOf } from './scopes.js'
import {
  buildChainEndedForManager,
  buildChainEndedForSecretary,
  buildCompressInstruction,
  buildFailureEscalation,
  buildNextTaskCardSuffix,
  buildRejectInstruction,
  buildReviewRequest,
  buildWindowCard,
  buildWindowResetPrompt,
} from './chain-prompts.js'
// 早期版本：链终态完成报告（与 I5 秘书注入合并为同一消息；幂等键 SECREPORT）。
import {
  buildChainReport,
  normalizeSecretaryReportConfig,
  renderReport,
  shouldReportChain,
} from './secretary-report.js'
// 早期版本b R1：注入消息 source 带结构化 provenance（`source.superagent`，缺席时
// 解析侧退化文本前缀/文本链号）。本文件是链侧注入（I1–I6 / PROG / 备注等）的唯一消息构造点。
import { buildInjectionProvenanceSource } from './chain-provenance.js'
// 早期版本 / 0.6.50 R3：链终态「下一步候选」**单一来源**——
// I5 只读提示块（D2）与 `state.followups` 候选行落账（D2b-3）共用同一纯函数；⛔ 不建票/不建链/不派单。
import * as nextBatch from './next-batch.js'
// C-20261205-192 R1：统一 inject 信封（装饰器单一来源；首行 `[代码自动注入] [fw-superagent|<kind>] …｜ptr=…`）。
import { decorateInjectText } from './injection-source.js'

/** 注入点代号（事件/测试按代号断言）。 */
export const INJECTION_POINTS = Object.freeze(['I1', 'I2', 'I3', 'I4', 'I5', 'I6'])

/** 每个存储位最多保留多少条注入记录（有界，防账本膨胀）。 */
const INJECTION_LIMIT = 100

/** 早期版本 [A]：冷唤醒失败后持久化的待补投注入上限（防账本膨胀）。 */
const PENDING_INJECTIONS_LIMIT = 32

/** 早期版本 [A]：每次自动补投最多尝试条数（有界，避免拖慢正常交互）。 */
const PENDING_FLUSH_LIMIT = 3

/**
 * 早期版本 / 0.6.39 Ring2 B1：
 * 待补投注入的**有界终止**常量（治「僵尸 pending 无限重试」：真机 `I1:早期编号:a1`
 * 165 条 trace / 20 波 / ~10h、attempts 不涨、无 TTL/终态清理、仅 1 条事件）。
 *
 *  - `PENDING_INJECTIONS_MAX_ATTEMPTS`：同 key 累计失败尝试上限（首次保存=1，之后每次 flush 失败 +
 * 每次再次保存 +1；达到上限 ⇒ 丢弃 pending 行 + 发 `chain/injection-dropped` 事件，不再跨波重试）；
 *  - `PENDING_INJECTIONS_TTL_MS`：pending 行存活上限（按**首次保存** at 计；超期 ⇒ 丢弃 + 事件）；
 *  - 终态清理：引用方链/票已终态 ⇒ 丢弃 + 事件（僵尸行主要来源；见
 *    `pendingInjectionDropReasonOf`）。
 *
 * 取值口径（工单未给具体数值 ⇒ 按「有界 + 最小成本 + 有证据」取）：MAX_ATTEMPTS=8（真机 20 波 ⇒
 * 最坏 8 波后终止，仍给足冷目标多次恢复机会）；TTL=2h（注入内容=审阅请求/窗口卡，超过 2h 的补投
 * 价值低于「降级三落点」；降级不会静默丢，见 index.js#degradeColdNotice）。两者可测试注入
 * （`flushPendingInjections(workspace, { maxAttempts, ttlMs, now })`），不写死不可调。
 */
export const PENDING_INJECTIONS_MAX_ATTEMPTS = 8
export const PENDING_INJECTIONS_TTL_MS = 2 * 60 * 60 * 1000

/** 早期版本 Ring2 B1：pending 注入被**终止丢弃**时的审计事件 kind（一条一行，含原因）。 */
export const PENDING_INJECTION_DROPPED_EVENT = 'chain/injection-dropped'

/** 稳定 messageId 前缀（`superagent:chain:<key>`）。 */
export const MESSAGE_PREFIX = 'superagent:chain:'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asText = (value) => (typeof value === 'string' ? value : '')
/**
 * 早期版本 R5 P0A：报告会话短哈希（确定性 8 位 hex；用于 I1 幂等键的 session 因子）。
 * 纯函数、不引入 node:crypto（host 模块保持零依赖约束）；只作幂等键区分，不承载安全语义。
 * @param {string} value
 * @returns {string}
 */
function shortStableHashOf(value) {
  const text = typeof value === 'string' ? value : ''
  let hash = 2166136261
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 16777619) >>> 0
  }
  return hash.toString(16).padStart(8, '0').slice(-8)
}
const nowIsoDefault = () => new Date().toISOString()


/**
 * 早期版本 / 0.6.39 Ring2 B1：pending 注入**终止判定**（纯函数，不写 state、永不抛）。
 *
 * 判定顺序（先终态、再 TTL、最后尝试上限）：
 *  1. `bad-row`：行形态非法（无对象/无 key）；
 *  2. `terminal-chain`：引用的链存在且已终态（done/abandoned）⇒ 僵尸行（真机样本 chain 已 done）；
 *  3. `terminal-ticket`：引用的票存在且逻辑状态已终态（done/abandoned）⇒ 同链口径丢弃；
 *  4. `ttl-expired`：首次保存 `at`（缺失时退 `lastAt`）距今 ≥ TTL；
 *  5. `max-attempts`：累计失败尝试 `attempts` ≥ 上限（首次保存=1，每次 flush 失败/再次保存 +1）。
 * 返回 `''` ⇒ 应继续补投（不丢弃）。
 *
 * ⛔ 不因「目标会话已归档」直接丢：目标会话解析不在 state 内（archivedSessionIds 由 index 注入），
 * 且冷目标恢复后仍应能补投（幂等 delivered 路径不回归）——归档场景由 attempts/TTL/终态三闸有界化。
 *
 * @param {object} state 账本 state（读 `state.chains` / `state.tickets`）
 * @param {object} row pending 行
 * @param {{now?:string, ttlMs?:number, maxAttempts?:number}} [options]
 * @returns {''|'bad-row'|'terminal-chain'|'terminal-ticket'|'ttl-expired'|'max-attempts'}
 */
export function pendingInjectionDropReasonOf(state, row, options = {}) {
  try {
    if (!isObject(row) || !isNonEmptyString(row.key)) return 'bad-row'
    const opts = isObject(options) ? options : {}
    const chainId = asText(row.chainId)
    if (chainId !== '' && isObject(state?.chains)) {
      const chain = state.chains[chainId]
      if (isObject(chain) && isTerminalChain(chain) === true) return 'terminal-chain'
    }
    const ticketId = asText(row.ticketId)
    if (ticketId !== '' && isObject(state?.tickets)) {
      const ticket = state.tickets[ticketId]
      const ticketStatus = isObject(ticket) ? fromTicketStatus(ticket.status) : ''
      // R2：终态 = done/abandoned（旧 stopped 归一为 paused ⇒ 可恢复，pending 注入不丢弃）。
      if (isTerminalStatus(ticketStatus)) return 'terminal-ticket'
    }
    const ttlMs = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : PENDING_INJECTIONS_TTL_MS
    const nowMs = toMs(opts.now) ?? Date.now()
    const createdMs = toMs(row.at) ?? toMs(row.lastAt)
    if (createdMs !== undefined && nowMs - createdMs >= ttlMs) return 'ttl-expired'
    const maxAttempts = Number.isInteger(opts.maxAttempts) && opts.maxAttempts > 0 ? opts.maxAttempts : PENDING_INJECTIONS_MAX_ATTEMPTS
    const attempts = Number.isFinite(row.attempts) ? Math.floor(row.attempts) : 1
    if (attempts >= maxAttempts) return 'max-attempts'
    return ''
  } catch {
    return ''
  }
}

/** pending 行 attempts 读取（历史行缺失/非法 ⇒ 1；不伪造增长）。 */
const pendingAttemptsOf = (row) => (isObject(row) && Number.isFinite(row.attempts) ? Math.max(1, Math.floor(row.attempts)) : 1)

/** 注入点 → 语义（写 trace/事件时带上，便于真机逐步骤核对）。 */
const POINT_LABELS = Object.freeze({
  I1: 'executor-reported → manager-review-request',
  I2: 'review-rejected → executor-retry-card',
  I3: 'review-approved → manager-compress-instruction',
  I4: 'chain-replanned → manager-window-reset',
  I5: 'chain-ended → manager-handoff + secretary-summary',
  I6: 'failure-escalated → manager/secretary-escalation',
})

/**
 * 边界压缩事实 → `chain.managerMemory.compression` 的可选增量字段（早期版本）。
 *
 * 口径：`confirmed:true` 仅当边界压缩 `record.result='done'`；
 * fallback/失败/未知 ⇒ `confirmed:false`，并如实带 `fallback:true` + `reason`（不猜"已压缩"）。
 * `record` 是 `compression.onBoundary()` 的返回值（index.js `advance` 透传）；字段缺失按 fallback 记。
 *
 * 早期版本 / 0.6.35 Ring4：子会话无 SessionStore ⇒ 压缩执行上移 lead(root)；
 * 调用方传 `delegateTo:'lead'` 时 `record.delegatedTo='lead'` ⇒ facts 透传 `delegatedTo/delegationKey`，
 * 账本显示"已转派根会话"（仍 `confirmed:false`，**不伪造成功**）。
 *
 * @param {unknown} record `compression.onBoundary()` 返回（或测试 fake）
 * @returns {{mode:string, result:string, action?:string, fallback:boolean, reason:string, confirmed:boolean,
 *   delegatedTo?:string, delegationKey?:string}}
 */
function compressionFactsOf(record) {
  const source = isObject(record) ? record : {}
  const nested = isObject(source.record) ? source.record : undefined
  const result = isNonEmptyString(source.result) ? source.result.trim() : 'unknown'
  const action = isNonEmptyString(source.action)
    ? source.action.trim()
    : (isNonEmptyString(nested?.action) ? nested.action.trim() : undefined)
  // onBoundary 的返回值本身不带 mode：force 只在 `force.enabled` 里体现，其余按默认 fallback。
  const mode = isNonEmptyString(source.mode)
    ? source.mode.trim()
    : (isObject(source.force) && source.force.enabled === true ? 'force' : 'fallback')
  const reason = isNonEmptyString(source.detail)
    ? source.detail.trim()
    : (isNonEmptyString(nested?.detail) ? nested.detail.trim() : (action ?? 'fallback'))
  // 早期版本 Ring4 D1：转派事实（可选；record.record.delegatedTo 兜底兼容最终记录形态）。
  const delegatedTo = isNonEmptyString(source.delegatedTo)
    ? source.delegatedTo.trim()
    : (isNonEmptyString(source.delegation?.delegatedTo) ? source.delegation.delegatedTo.trim() : (isNonEmptyString(nested?.delegatedTo) ? nested.delegatedTo.trim() : undefined))
  const delegationKey = isNonEmptyString(source.delegationKey)
    ? source.delegationKey.trim()
    : (isNonEmptyString(source.delegation?.key) ? source.delegation.key.trim() : (isNonEmptyString(nested?.delegationKey) ? nested.delegationKey.trim() : undefined))
  return {
    mode,
    result,
    ...(action === undefined ? {} : { action }),
    fallback: result !== 'done',
    reason,
    confirmed: result === 'done',
    ...(delegatedTo === undefined ? {} : { delegatedTo }),
    ...(delegationKey === undefined ? {} : { delegationKey }),
  }
}

/** 默认投递：稳定 messageId + 运行中 steer / 空闲 followup / 兜底 inject。 */
function defaultSendToAgent(agent, message) {
  const running = agent !== null && typeof agent === 'object' && agent.status === 'running'
  const modes = running ? ['steer', 'followup', 'inject'] : ['followup', 'inject']
  const errors = []
  for (const mode of modes) {
    try {
      if (typeof agent?.[mode] === 'function') {
        agent[mode](message)
        return { ok: true, mode }
      }
    } catch (error) {
      errors.push(`${mode}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { ok: false, code: 'send-failed', message: errors.join('; ') || 'agent 不支持 followup/inject/steer' }
}

/**
 * 构造一条 user 角色注入消息（v4 要求 source.kind 是生产者 kind；与 notifier/teams 同风格）。
 *
 * 早期版本b R1：`meta.chainId/ticketId/kind` 存在时在 source 里加结构化
 * `superagent={plugin:'superagent',chainId,ticketId,kind}`。宿主契约：v4 只校验 `kind` 非空且 ≠ 'plugin'，
 * 额外字段原样保留（`dsh-session-format-v3-to-v4/src/message-sources.ts:7-12`；`agent.inject` →
 * inbox splice → `user/message` 全程 JSON 透传，`dsh-agent-loop/src/inbox.ts:166-231`）。
 * 结构化不可用（如冷通道 `ctx.subagents.sendMessage` 只收 content blocks、无法带 source）⇒ 解析侧
 * 退化到文本链号（`chain-provenance.js` 的文本前缀/唯一 token 兜底）。
 */
function makeInjectionMessage(key, text, senderSessionId, meta) {
  const provenance = buildInjectionProvenanceSource({
    chainId: isNonEmptyString(meta?.chainId) ? meta.chainId : '',
    ticketId: isNonEmptyString(meta?.ticketId) ? meta.ticketId : '',
    kind: typeof meta?.kind === 'string' ? meta.kind : '',
  })
  return {
    id: `${MESSAGE_PREFIX}${key}`,
    role: 'user',
    content: [{ type: 'text', text: asText(text) }],
    source: {
      kind: 'agent-message',
      form: 'relay',
      ...(isNonEmptyString(senderSessionId) ? { senderSessionId } : {}),
      superagent: provenance,
    },
  }
}

/**
 * 早期版本：目标会话 live 解析不到（冷总管等）⇒ 冷唤醒投递。
 *
 * DSH 0.2.2 契约（与 早期版本 `teams.sendToColdMember` 同源）：
 * `ctx.subagents.sendMessage(senderLiveAgent, targetSessionId, contentBlocks, { signal })` 支持按
 * **Session id 冷恢复**目标。sender 必须是同一棵 subagent 树里的 live agent（优先 input 提示，
 * 其次顶层主会话/lead，最后任一 live agent），否则运行时会报 UNAUTHORIZED。
 *
 * 这里只做**投递**，不做注册表清理（清理是总管派单路径的职责）；失败返回结构化 code 供调用方降级。
 */
function classifyColdError(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (['NOT_RESUMABLE', 'CONTINUATION_UNAVAILABLE', 'UNAUTHORIZED', 'AGENT_NAME_NOT_FOUND'].includes(code)) return 'cold-unresumable'
  if (/not resumable|cannot be resumed|has no supported continuation|no active runtime owner|is not a member of this subagent tree|absent from its creator catalog|tree root is not live|UNAUTHORIZED/i.test(message)) return 'cold-unresumable'
  return 'cold-send-failed'
}

/** agent 是否是 top-level 主会话（无 parentSession 且 origin≠subagent）。 */
function isTopLevelAgent(agent) {
  try {
    const header = agent !== null && typeof agent === 'object' ? agent.session?.header : undefined
    if (header === null || typeof header !== 'object') return false
    return typeof header.parentSession !== 'string' && header.origin !== 'subagent'
  } catch {
    return false
  }
}

/**
 * 早期版本 R4-B1：I5/I6 秘书目标的**审计字段**（既有 `chain/injection` 事件可选追加；
 * 字段 = 通知四字段白名单口径 `targetSessionId/sourceSessionId/tracePath/objectRefs/resolvedVia`）。
 * 只接受统一解析结果（notification-address）或旧兜底来源；写入 injectOnce 的 `audit`。
 * @param {object} target
 * @param {string} [fallbackVia] 旧兜底来源标签（无解析结果时）
 * @returns {object}
 */
function secretaryTargetAuditOf(target, fallbackVia = '') {
  const t = isObject(target) ? target : {}
  const sessionId = isNonEmptyString(t.sessionId) ? t.sessionId.trim() : ''
  const viaRaw = isNonEmptyString(t.resolvedVia) ? t.resolvedVia.trim() : ''
  const attributed = viaRaw === 'attributed' || (viaRaw !== '' && viaRaw !== 'lead-session-fallback' && t.legacy !== true)
  const resolvedVia = attributed
    ? (notificationViaFromSourceOf(t.source) || NOTIFICATION_VIA.EXPLICIT)
    : (viaRaw === 'lead-session-fallback' ? NOTIFICATION_VIA.LEAD_SESSION_FALLBACK : (fallbackVia || NOTIFICATION_VIA.LEGACY_FALLBACK))
  return {
    targetSessionId: sessionId === '' ? null : sessionId,
    ...(attributed && sessionId !== '' ? { sourceSessionId: sessionId } : {}),
    tracePath: isNonEmptyString(t.tracePath) ? t.tracePath.trim() : '',
    objectRefs: isObject(t.objectRefs) ? t.objectRefs : { chainId: null, ticketId: null, scopeId: null },
    resolvedVia,
    ...(t.legacy === true || attributed !== true ? { legacy: true } : {}),
  }
}

/**
 * 创建链驱动注入器。
 *
 * @param {object} ctx Host ctx（默认用 `ctx.get('agents')` / `ctx.get('sessionController')` 解析目标）
 * @param {object} [deps] 可注入（单测/降级用）
 *   - `trace(line)`：dev trace；`now()`：ISO 时间；`appendEvent(workspace, event)`；
 *   - `withState(workspace, fn)` / `readState(workspace)`：状态事务（测试可换 fake）；
 *   - `agentsOf()`：取 agents 服务；`resolveAgent(sessionId)`：异步解析 live agent；
 *   - `subagentsOf()`：取 subagents 服务（冷唤醒默认实现用其 `sendMessage`）；
 *   - `sendToColdMember({targetSessionId, text, point, key, targetRole, senderSessionId})`：冷唤醒投递
 *     （默认实现 = `ctx.subagents.sendMessage(liveSender, targetSessionId, blocks, {signal})`）；
 *   - `resolveSenderAgent(hintSessionId)`：冷投递 sender 解析（缺省：提示会话 → 顶层主会话 → 任一 live agent）；
 *   - `sendToAgent(agent, message, {targetRole})`：投递（默认 steer/followup/inject 降级）；
 *   - `secretaryOf({workspace, chain, state})`：解析秘书会话 id（默认用排链工单的 originSessionId）。
 * @returns {object} driver（injectOnce + 六个注入点方法 + 只读辅助）
 */
export function createChainDriver(ctx, deps = {}) {
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const now = typeof deps.now === 'function' ? deps.now : nowIsoDefault
  const mutate = typeof deps.withState === 'function' ? deps.withState : withState
  const read = typeof deps.readState === 'function' ? deps.readState : readState
  const event = typeof deps.appendEvent === 'function' ? deps.appendEvent : appendEvent
  const sendToAgent = typeof deps.sendToAgent === 'function' ? deps.sendToAgent : defaultSendToAgent
  // 早期版本 / M5.2 R3：里程碑压缩开关读值（缺省 true=保持现状；
  // apply 注入真实 settings 读；测试可注入）。false ⇒ I3 不再注入 T1 压缩指令（窗口重建仍照常落账）。
  const agentsOf = typeof deps.agentsOf === 'function'
    ? deps.agentsOf
    : () => {
        try {
          return typeof ctx?.get === 'function' ? ctx.get('agents') : undefined
        } catch {
          return undefined
        }
      }
  const subagentsOf = typeof deps.subagentsOf === 'function'
    ? deps.subagentsOf
    : () => {
        try {
          return typeof ctx?.get === 'function' ? ctx.get('subagents') : undefined
        } catch {
          return undefined
        }
      }

  /**
   * 早期版本 [任务单 1]：选一个可用的 live sender（冷投递要求 sender 与目标同树）。
   * 优先级：deps.resolveSenderAgent 注入 → input 提示（senderSessionId）→ 顶层主会话/lead → 任一 live agent。
   */
  async function pickColdSender(hintSessionId) {
    if (typeof deps.resolveSenderAgent === 'function') {
      try {
        const injected = await deps.resolveSenderAgent(hintSessionId)
        if (isObject(injected)) return injected
      } catch {
        /* fall through */
      }
    }
    let live = []
    try {
      const agents = agentsOf()
      if (hintSessionId !== undefined && isNonEmptyString(hintSessionId) && agents && typeof agents.get === 'function') {
        const direct = agents.get(hintSessionId)
        if (isObject(direct)) return direct
      }
      live = agents && typeof agents.list === 'function' ? agents.list().filter(isObject) : []
    } catch {
      live = []
    }
    const top = live.find(isTopLevelAgent)
    return top ?? live[0]
  }

  /**
   * 早期版本 [任务单 1]：冷唤醒投递一条注入消息。
   * @returns {Promise<{ok:true, channel:string} | {ok:false, code:string, message:string}>}
   */
  /**
   * 冷投递 sender 候选（早期版本 R4-B1 收敛：**阶梯唯一实现已下沉 `host/teams.js#
   * coldSenderCandidatesOf`**，本函数只做依赖接线；`createColdNoticeSender` 与 chain-driver 共用同一阶梯）。
   *
   * 背景（`溯源标记`）：重启后 manager 会话仍在 lead 树下，但插件此前用
   * `pickColdSender` 随便取顶层 live agent 当 sender ⇒ `ctx.subagents.sendMessage` 抛
   * "agent ... is not a member of this subagent tree"。DSH 的 `send_message` 工具能送达，是因为它用
   * **调用方自身**（同树）作 sender + resolveName；插件没有"以 lead 身份"的 exec.agent，但可以选
   * **目标所在树的 live root** 作 sender（要求 sender/target 同根）。
   *
   * 回退顺序（实现见 teams.js；⛔ 本文件不保留第二套阶梯副本）：① deps.resolveSenderAgent 注入
   * ② target live ⇒ rootOf(target) ③ hint live ⇒ rootOf(hint) ④ live 顶层根中 `listDescendants(rootId)`
   * 包含 target 者 ⑤ 全部 live 顶层 ⑥ 任意 live。
   * 约束（`溯源标记`）：sender **永不含 target**（DSH sendMessage 对 sender.id===targetId
   * 抛 UNAUTHORIZED ⇒ cold-unresolvable；统一阶梯在候选层先排除，不让注定失败的自投进入尝试序列）。
   */
  async function coldSenderCandidates({ service, targetSessionId, hintSessionId } = {}) {
    let liveAgents = []
    try {
      const agents = agentsOf()
      liveAgents = agents && typeof agents.list === 'function' ? agents.list().filter(isObject) : []
    } catch {
      liveAgents = []
    }
    let injectedSender
    if (typeof deps.resolveSenderAgent === 'function') {
      try {
        const injected = await deps.resolveSenderAgent(hintSessionId)
        if (isObject(injected)) injectedSender = injected
      } catch (error) {
        /* fail-soft：注入器解析失败 ⇒ 不采用 injectedSender，候选阶梯照常继续（只留痕）。 */
        trace(`cold sender resolve failed (fail-soft): ${String(error)}`)
      }
    }
    return coldSenderCandidatesOf({ agents: liveAgents, service, targetSessionId, hintSessionId, injectedSender })
  }

  /**
   * 冷唤醒投递（早期版本 [A]）：对候选 sender 逐个尝试，记录每级失败；全部失败返回结构化 code + attempts。
   * @returns {Promise<{ok:true, channel:string, sender?:string, via?:string} | {ok:false, code:string, message:string, attempts?:object[]}>}
   */
  async function sendColdInjection({ input, targetSessionId, targetRole, key, text }) {
    if (typeof deps.sendToColdMember === 'function') {
      try {
        const result = await deps.sendToColdMember({ targetSessionId, text, point: input.point, key, targetRole, senderSessionId: input.senderSessionId })
        return result?.ok === true
          ? { ok: true, channel: typeof result.channel === 'string' ? result.channel : 'subagents-cold' }
          : {
              ok: false,
              code: typeof result?.code === 'string' ? result.code : 'cold-send-failed',
              message: String(result?.message ?? ''),
              ...(Array.isArray(result?.attempts) ? { attempts: result.attempts } : {}),
            }
      } catch (error) {
        return { ok: false, code: classifyColdError(error), message: error instanceof Error ? error.message : String(error) }
      }
    }
    const service = subagentsOf()
    if (service === undefined || service === null || typeof service.sendMessage !== 'function') {
      return { ok: false, code: 'cold-unavailable', message: 'ctx.subagents.sendMessage 不可用' }
    }
    const candidates = await coldSenderCandidates({ service, targetSessionId, hintSessionId: input.senderSessionId })
    if (candidates.length === 0) return { ok: false, code: 'cold-no-sender', message: '没有可用的 live sender（冷投递需要同树 live agent）' }
    const attempts = []
    let last = { code: 'cold-send-failed', message: '' }
    for (const candidate of candidates) {
      try {
        const signal = new AbortController().signal
        await service.sendMessage(candidate.agent, targetSessionId, [{ type: 'text', text: asText(text) }], { signal })
        trace(`chain-driver cold sender=${candidate.sessionId} via=${candidate.via} key=${key} ok`)
        return { ok: true, channel: 'subagents-cold', sender: candidate.sessionId, via: candidate.via }
      } catch (error) {
        const code = classifyColdError(error)
        last = { code, message: error instanceof Error ? error.message : String(error) }
        attempts.push({ sender: candidate.sessionId, via: candidate.via, code, message: last.message.slice(0, 300) })
        trace(`chain-driver cold attempt ${attempts.length} sender=${candidate.sessionId} via=${candidate.via} key=${key} failed: ${code}`)
      }
    }
    return { ok: false, code: last.code, message: last.message, attempts }
  }

  /** 记录"唤醒阻塞"标记（工单/链可见；看板 attention 用）。 */
  async function markWakeBlocked(input, failure) {
    const target = typeof input.targetSessionId === 'string' ? input.targetSessionId : ''
    const key = typeof input.key === 'string' ? input.key : ''
    try {
      await mutate(input.workspace, (state) => {
        const at = now()
        const marker = { key, at, code: failure.code ?? 'cold-send-failed', target, attempts: failure.attempts?.length ?? 1 }
        const ticket = isNonEmptyString(input.ticketId) && isObject(state?.tickets) ? state.tickets[input.ticketId] : undefined
        if (isObject(ticket)) {
          const flow = isObject(ticket.flow) ? ticket.flow : {}
          ticket.flow = { ...flow, wakeBlocked: marker }
          ticket.updatedAt = at
        }
        const chain = isNonEmptyString(input.chainId) && isObject(state?.chains) ? state.chains[input.chainId] : undefined
        if (isObject(chain)) {
          chain.wakeBlocked = marker
          chain.updatedAt = at
        }
        return true
      })
    } catch (error) {
      trace(`chain-driver wake-blocked mark failed ${key}: ${String(error)}`)
    }
  }

  /** 冷唤醒失败 ⇒ 持久化待补投注入 + wake-blocked（避免链永久卡死；永不抛）。 */
  async function rememberPendingInjection(input, failure) {
    const key = typeof input.key === 'string' ? input.key : ''
    if (key === '') return { ok: false, code: 'no-key' }
    // 早期版本 Ring2 B1：再次保存也受 attempts 上限约束（达到上限 ⇒ 丢弃 + 事件，不再重复写行）。
    let dropped = null
    try {
      await mutate(input.workspace, (state) => {
        const at = now()
        const rows = Array.isArray(state?.pendingInjections) ? [...state.pendingInjections] : []
        const index = rows.findIndex((row) => isObject(row) && row.key === key)
        const prior = index >= 0 && isObject(rows[index]) ? rows[index] : undefined
        const attempts = (isObject(prior) && Number.isFinite(prior.attempts) ? Math.max(1, Math.floor(prior.attempts)) : 0) + 1
        const lastCode = failure.code ?? 'cold-send-failed'
        const entry = {
          key,
          point: input.point ?? 'I?',
          targetSessionId: input.targetSessionId ?? '',
          targetRole: input.targetRole ?? 'manager',
          text: typeof input.text === 'string' ? input.text : '',
          store: input.store ?? (isNonEmptyString(input.ticketId) ? 'ticket' : 'chain'),
          ...(isNonEmptyString(input.ticketId) ? { ticketId: input.ticketId } : {}),
          ...(isNonEmptyString(input.chainId) ? { chainId: input.chainId } : {}),
          lastCode,
          lastMessage: typeof failure.message === 'string' ? failure.message.slice(0, 500) : '',
          at: isObject(prior) && isNonEmptyString(prior.at) ? prior.at : at,
          lastAt: at,
          attempts,
        }
        const reason = pendingInjectionDropReasonOf(state, entry, { now: at })
        if (reason !== '') {
          // 有界终止：不再写回该行（已有则删除），留事件证据（在 mutate 外发，避免事件写事务内）。
          if (index >= 0) rows.splice(index, 1)
          dropped = { key, reason, attempts, lastCode, point: entry.point, targetSessionId: entry.targetSessionId, ticketId: entry.ticketId, chainId: entry.chainId }
          state.pendingInjections = rows.slice(-PENDING_INJECTIONS_LIMIT)
          return true
        }
        if (index >= 0) rows[index] = entry
        else rows.push(entry)
        state.pendingInjections = rows.slice(-PENDING_INJECTIONS_LIMIT)
        return true
      })
      if (dropped !== null) {
        await emitPendingDropped(input.workspace, dropped, input)
        await clearWakeBlocked(input.workspace, [key])
        trace(`chain-driver pending injection dropped ${key}: ${dropped.reason} attempts=${dropped.attempts} last=${dropped.lastCode}`)
        return { ok: false, code: 'dropped', reason: dropped.reason, dropped }
      }
      await markWakeBlocked(input, failure)
      trace(`chain-driver pending injection saved ${key}: ${failure.code ?? 'cold-send-failed'}`)
      return { ok: true }
    } catch (error) {
      trace(`chain-driver pending injection save failed ${key}: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  /** 早期版本 Ring2 B1：pending 被**有界终止**时发一条审计事件（失败只 trace，不阻断）。 */
  async function emitPendingDropped(workspace, dropped, input = {}) {
    if (!isObject(dropped)) return
    const row = {
      kind: PENDING_INJECTION_DROPPED_EVENT,
      key: dropped.key,
      point: dropped.point ?? input.point ?? 'I?',
      reason: dropped.reason,
      attempts: dropped.attempts ?? null,
      lastCode: dropped.lastCode ?? null,
      target: isNonEmptyString(dropped.targetSessionId) ? dropped.targetSessionId : null,
      ...(isNonEmptyString(dropped.ticketId) ? { ticketId: dropped.ticketId } : {}),
      ...(isNonEmptyString(dropped.chainId) ? { chainId: dropped.chainId } : {}),
      at: now(),
    }
    try {
      await event(workspace, row)
    } catch (error) {
      trace(`chain-driver pending dropped event failed ${dropped.key}: ${String(error)}`)
    }
  }

  /** 清除已补投 key 对应的 wakeBlocked 标记（best-effort）。 */
  async function clearWakeBlocked(workspace, deliveredKeys) {
    if (!Array.isArray(deliveredKeys) || deliveredKeys.length === 0) return { ok: true }
    const set = new Set(deliveredKeys)
    try {
      await mutate(workspace, (state) => {
        for (const ticket of Object.values(state?.tickets ?? {})) {
          if (!isObject(ticket)) continue
          const marker = isObject(ticket.flow?.wakeBlocked) ? ticket.flow.wakeBlocked : undefined
          if (isObject(marker) && set.has(marker.key)) {
            const flow = { ...ticket.flow }
            delete flow.wakeBlocked
            ticket.flow = flow
            ticket.updatedAt = now()
          }
        }
        for (const chain of Object.values(state?.chains ?? {})) {
          if (!isObject(chain)) continue
          if (isObject(chain.wakeBlocked) && set.has(chain.wakeBlocked.key)) {
            delete chain.wakeBlocked
            chain.updatedAt = now()
          }
        }
        return true
      })
      return { ok: true }
    } catch (error) {
      trace(`chain-driver clear wake-blocked failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    }
  }

  let flushingPending = false
  /**
   * 早期版本 [A]：补投上次冷唤醒失败持久化的注入（下次任意会话成功交互时触发；有界 best-effort）。
   *
   * 早期版本 / 0.6.39 Ring2 B1：**有界终止**（治僵尸行）——
   *  - 进入补投前先按 `pendingInjectionDropReasonOf` 判终态/TTL/attempts ⇒ 丢弃 + `chain/injection-dropped`；
   *  - 补投失败 ⇒ **累加 attempts**（旧实现 flush 失败不写回 ⇒ attempts 永不增长）+ 落 lastCode/lastAt；
   * 累加后达上限 ⇒ 丢弃 + 事件（不再跨波重试）；
   *  - 丢弃/补投成功都清对应 `wakeBlocked` 标记（标记与 pending 行同生命周期，不留僵尸 attention）。
   *  - 未到上限的失败行**保留**（活跃目标恢复后仍可补投；delivered 路径不回归）。
   *
   * @param {string} workspace
   * @param {{limit?:number, senderSessionId?:string, now?:string, ttlMs?:number, maxAttempts?:number}} [options]
   * @returns {Promise<{ok:boolean, delivered?:string[], failed?:object[], dropped?:object[], remaining?:number,
   *   skipped?:string, code?:string}>}
   */
  async function flushPendingInjections(workspace, options = {}) {
    if (flushingPending) return { ok: true, skipped: 'already-flushing' }
    if (!isNonEmptyString(workspace)) return { ok: false, code: 'no-workspace' }
    flushingPending = true
    try {
      const opts = isObject(options) ? options : {}
      const at = isNonEmptyString(opts.now) ? opts.now : now()
      const judgeOptions = {
        now: at,
        ...(Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? { ttlMs: opts.ttlMs } : {}),
        ...(Number.isInteger(opts.maxAttempts) && opts.maxAttempts > 0 ? { maxAttempts: opts.maxAttempts } : {}),
      }
      const state = await read(workspace)
      const rows = Array.isArray(state?.pendingInjections) ? state.pendingInjections.filter(isObject) : []
      if (rows.length === 0) return { ok: true, delivered: [], failed: [], dropped: [], remaining: 0 }
      const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : PENDING_FLUSH_LIMIT
      const delivered = []
      const deliveredRows = []
      const failed = []
      const dropped = []
      /** 失败行 → 待写回的累加后形态（key ⇒ row）。 */
      const failedRows = new Map()
      for (const row of rows.slice(0, limit)) {
        const rowKey = asText(row.key)
        // B1-1：终态 / TTL / 已有 attempts 上限 ⇒ 不进补投，直接丢弃（有界终止）。
        const preReason = pendingInjectionDropReasonOf(state, row, judgeOptions)
        if (preReason !== '') {
          dropped.push({
            key: rowKey,
            reason: preReason,
            attempts: pendingAttemptsOf(row),
            lastCode: asText(row.lastCode) || null,
            point: row.point ?? 'I?',
            targetSessionId: asText(row.targetSessionId),
            ticketId: asText(row.ticketId),
            chainId: asText(row.chainId),
          })
          continue
        }
        const cold = await sendColdInjection({
          input: { point: row.point ?? 'I?', senderSessionId: opts.senderSessionId ?? row.ticketId ?? row.chainId },
          targetSessionId: row.targetSessionId,
          targetRole: row.targetRole,
          key: row.key,
          text: row.text,
        })
        if (cold.ok === true) {
          delivered.push(row.key)
          deliveredRows.push(row)
          trace(`chain-driver pending injection flushed ${row.key} -> ${row.targetSessionId}`)
          continue
        }
        // B1-3：flush 失败也累加 attempts（并落 lastCode/lastAt），达上限 ⇒ 丢弃 + 事件。
        const nextRow = {
          ...row,
          attempts: pendingAttemptsOf(row) + 1,
          lastCode: cold.code ?? 'cold-send-failed',
          lastMessage: isNonEmptyString(cold.message) ? asText(cold.message).slice(0, 500) : (asText(row.lastMessage) || ''),
          lastAt: at,
          at: asText(row.at) || at,
        }
        const postReason = pendingInjectionDropReasonOf(state, nextRow, judgeOptions)
        if (postReason !== '') {
          dropped.push({
            key: rowKey,
            reason: postReason,
            attempts: nextRow.attempts,
            lastCode: nextRow.lastCode,
            point: row.point ?? 'I?',
            targetSessionId: asText(row.targetSessionId),
            ticketId: asText(row.ticketId),
            chainId: asText(row.chainId),
          })
          continue
        }
        failed.push({ key: row.key, code: cold.code ?? 'cold-send-failed', attempts: nextRow.attempts })
        failedRows.set(rowKey, nextRow)
      }
      // 一次性写回：删 delivered/dropped 行、更新 failed 行的 attempts/lastCode/lastAt。
      const removeKeys = new Set([...delivered, ...dropped.map((row) => row.key)])
      if (removeKeys.size > 0 || failedRows.size > 0) {
        await mutate(workspace, (next) => {
          const pending = Array.isArray(next?.pendingInjections) ? next.pendingInjections : []
          const kept = []
          for (const row of pending) {
            if (!isObject(row)) continue
            if (removeKeys.has(row.key)) continue
            const updated = failedRows.get(asText(row.key))
            kept.push(updated === undefined ? row : updated)
          }
          next.pendingInjections = kept
          return true
        })
      }
      const clearedKeys = [...delivered, ...dropped.map((row) => row.key)]
      if (clearedKeys.length > 0) await clearWakeBlocked(workspace, clearedKeys)
      // 早期环6 A3：补投成功 ⇒ **票面/链接口回写 delivered**（可恢复路径可回读：
      // 旧实现只清 pending/wakeBlocked、不更新 ticket.review.delivery，票面会永久停在 failed）。
      // 只改既有字段（review.delivery/delivered/notDelivered/deliveryAt + flow.lastInjection），
      // 不新增事件（补投事件口径沿用下方既有 `chain/injection` 一条，避免重复审计）。
      if (deliveredRows.length > 0) {
        try {
          await mutate(workspace, (state) => {
            let changed = 0
            for (const row of deliveredRows) {
              const at = now()
              const ticketId = isNonEmptyString(row.ticketId) ? row.ticketId : ''
              const chainId = isNonEmptyString(row.chainId) ? row.chainId : ''
              const ticket = ticketId !== '' && isObject(state?.tickets) ? state.tickets[ticketId] : undefined
              if (isObject(ticket)) {
                ticket.flow = {
                  ...(isObject(ticket.flow) ? ticket.flow : {}),
                  lastInjection: { point: row.point ?? 'I?', key: row.key, at, delivery: 'delivered', delivered: true, mode: 'pending-flush' },
                }
                if (row.point === 'I1') {
                  ticket.review = {
                    ...(isObject(ticket.review) ? ticket.review : {}),
                    delivery: 'delivered',
                    delivered: true,
                    notDelivered: false,
                    deliveryAt: at,
                    deliveryKey: row.key,
                    deliveryMode: 'pending-flush',
                  }
                }
                ticket.updatedAt = at
                changed += 1
              }
              const chain = chainId !== '' && isObject(state?.chains) ? state.chains[chainId] : undefined
              if (isObject(chain)) {
                chain.lastInjection = { point: row.point ?? 'I?', key: row.key, at, delivery: 'delivered', delivered: true, mode: 'pending-flush' }
                chain.updatedAt = at
                changed += 1
              }
            }
            return changed > 0
          })
        } catch (error) {
          trace(`chain-driver pending delivered face patch failed: ${String(error)}`)
        }
      }
      for (const deliveredKey of delivered) {
        try {
          await event(workspace, { kind: 'chain/injection', point: 'SECREPORT_FALLBACK', key: deliveredKey, ok: true, mode: 'pending-flush' })
        } catch {
          /* best-effort */
        }
      }
      for (const dropRow of dropped) {
        await emitPendingDropped(workspace, dropRow)
        trace(`chain-driver pending injection dropped ${dropRow.key}: ${dropRow.reason} attempts=${dropRow.attempts} last=${dropRow.lastCode ?? '-'}`)
      }
      return {
        ok: true,
        delivered,
        failed,
        dropped,
        remaining: Math.max(0, rows.length - delivered.length - dropped.length),
      }
    } catch (error) {
      trace(`chain-driver flush pending failed: ${String(error)}`)
      return { ok: false, code: 'internal' }
    } finally {
      flushingPending = false
    }
  }

  /** 解析 live agent：agents.get → sessionController.resolveAgent → deps.resolveAgent。 */
  async function resolveAgentOf(sessionId) {
    if (!isNonEmptyString(sessionId)) return undefined
    try {
      const agents = agentsOf()
      const direct = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined
      if (direct !== undefined && direct !== null) return direct
    } catch {
      /* fall through */
    }
    try {
      const controller = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
      if (controller && typeof controller.resolveAgent === 'function') {
        const found = await controller.resolveAgent(sessionId)
        if (found && isObject(found.agent)) return found.agent
      }
    } catch {
      /* fall through */
    }
    if (typeof deps.resolveAgent === 'function') {
      try {
        return await deps.resolveAgent(sessionId)
      } catch {
        return undefined
      }
    }
    return undefined
  }

  /** 注入记录去重键：`<point>:<subject>`（key 已带点号则原样用）。 */
  function fullKeyOf(point, key, subject) {
    const raw = isNonEmptyString(key) ? key.trim() : `${point}:${asText(subject)}`
    return raw.startsWith(`${point}:`) ? raw : `${point}:${raw}`
  }

  /**
   * 第一步：原子 check-and-mark（与状态更新同一 withState）。
   * - 已**成功**注入 ⇒ `{ok:true, deduped:true}`（**不**写事件、不再投递）；
   * - 未注入 / 上次失败 ⇒ 先落一条 `status:'sending'` 记录（成功/失败后面 finish）。
   * 幂等只对"成功注入"生效：一次失败（如总管会话暂时不在线）
   * 不得变成永久死锁，后续事件可重试同一 key（记录就地覆盖，不膨胀）。
   * 早期版本 R5 P0B：dedupe 返回**命中旧记录的信息**（priorAt/priorTarget），供审计事件与票面
   * 「未投递」标记复用（⛔ 不再只返回 ok:true 让上层误判已送达）。
   * @returns {Promise<{ok:boolean, deduped?:boolean, code?:string, priorAt?:string|null, priorTarget?:string|null}>}
   */
  async function markInjecting({ workspace, point, key, ticketId, chainId, target, store }) {
    return mutate(workspace, (state) => {
      const at = now()
      const where = store === 'chain' || store === 'ticket' ? store : (isNonEmptyString(ticketId) ? 'ticket' : 'chain')
      const record = { key, point, target: asText(target) || null, at, status: 'sending', mode: null, ok: null }
      if (where === 'ticket') {
        const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
        if (!isObject(ticket)) return { ok: false, code: 'ticket-missing' }
        const flow = isObject(ticket.flow) ? ticket.flow : {}
        const rows = Array.isArray(flow.injections) ? [...flow.injections] : []
        const index = rows.findIndex((row) => isObject(row) && row.key === key)
        if (index >= 0) {
          if (rows[index].status === 'sent' || rows[index].ok === true) {
            return { ok: true, deduped: true, priorAt: asText(rows[index].finishedAt) || asText(rows[index].at) || null, priorTarget: asText(rows[index].target) || null }
          }
          rows[index] = record
        } else {
          rows.push(record)
        }
        ticket.flow = { ...flow, injections: rows.slice(-INJECTION_LIMIT) }
        ticket.updatedAt = at
        return { ok: true, deduped: false }
      }
      const chain = isObject(state?.chains) ? state.chains[chainId] : undefined
      if (!isObject(chain)) return { ok: false, code: 'chain-missing' }
      const injections = isObject(chain.injections) ? { ...chain.injections } : {}
      const previous = injections[key]
      if (isObject(previous) && (previous.ok === true || previous.status === 'sent')) {
        return { ok: true, deduped: true, priorAt: asText(previous.finishedAt) || asText(previous.at) || null, priorTarget: asText(previous.target) || null }
      }
      injections[key] = record
      const keys = Object.keys(injections)
      if (keys.length > INJECTION_LIMIT) {
        keys.sort((left, right) => String(injections[left]?.at ?? '').localeCompare(String(injections[right]?.at ?? '')) || left.localeCompare(right))
        for (const drop of keys.slice(0, keys.length - INJECTION_LIMIT)) delete injections[drop]
      }
      chain.injections = injections
      chain.updatedAt = at
      return { ok: true, deduped: false }
    })
  }

  /**
   * 早期版本 R5 P0B：**dedupe 命中的可见化**（审计事件 + 票面/链面「未投递」标记）。
   *
   * 事故根因：dedupe 与真投递都返回 `ok:true` ⇒ 上层把「撞旧幂等键未投递」当「已注入」，
   * 票面/进度行仍写"待审阅（I1 已注入）"=假成功。本函数只在 dedupe 分支调用：
   *  - `ticket.flow.lastInjection={point,key,at,delivery:'deduped',delivered:false}`；
   *    I1 另写 `ticket.review.delivery='deduped'/notDelivered=true/deliveryAt/deliveryKey`
   *    （「票面标未投递」；看板/进度行读 `review.delivery`）；
   *  - chain 存储（I4/I5/I6）⇒ `chain.lastInjection` 同结构；
   *  - 事件 `chain/injection`：`ok:true, delivered:false, deduped:true, mode:'dedupe'`（与真投递
   *    `mode=agent|followup|...`、失败 `ok:false` 三态可区分）。
   * 永不抛（审计失败不影响 dedupe 幂等语义）。
   */
  async function markDedupedInjection({ workspace, point, key, ticketId, chainId, target, store, priorAt, audit }) {
    const at = now()
    try {
      await mutate(workspace, (state) => {
        const where = store === 'chain' || store === 'ticket' ? store : (isNonEmptyString(ticketId) ? 'ticket' : 'chain')
        const face = { point, key, at, delivery: 'deduped', delivered: false, priorAt: isNonEmptyString(priorAt) ? priorAt : null, target: asText(target) || null }
        if (where === 'ticket') {
          const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
          if (!isObject(ticket)) return false
          ticket.flow = { ...(isObject(ticket.flow) ? ticket.flow : {}), lastInjection: face }
          if (point === 'I1') {
            ticket.review = {
              ...(isObject(ticket.review) ? ticket.review : {}),
              delivery: 'deduped',
              delivered: false,
              notDelivered: true,
              deliveryAt: at,
              deliveryKey: key,
            }
          }
          ticket.updatedAt = at
          return true
        }
        const chain = isObject(state?.chains) ? state.chains[chainId] : undefined
        if (!isObject(chain)) return false
        chain.lastInjection = face
        chain.updatedAt = at
        return true
      })
    } catch {
      /* 票面标记失败不影响注入结果/事件 */
    }
    try {
      await event(workspace, {
        kind: 'chain/injection',
        point,
        key,
        target: asText(target) || null,
        mode: 'dedupe',
        ok: true,
        delivered: false,
        deduped: true,
        label: POINT_LABELS[point] ?? null,
        ...(isNonEmptyString(ticketId) ? { ticketId } : {}),
        ...(isNonEmptyString(chainId) ? { chainId } : {}),
        ...(isNonEmptyString(priorAt) ? { priorAt } : {}),
        ...notificationTraceFieldsOf(audit),
      })
    } catch {
      /* 事件是证据，不是阻断 */
    }
    trace(`chain-driver inject ${point} ${key} deduped (未投递：命中旧幂等键${isNonEmptyString(priorAt) ? ` at=${priorAt}` : ''})`)
  }

  /**
   * 早期版本 R8b（收敛版）：
   * 通知回溯审计字段（**可选追加**；缺省 ⇒ 事件字段逐字不变、无 migration）。
   * 由调用方（统一通知漏斗 / 安装门）传入 `audit`，仅白名单字段原样落事件：
   * `targetSessionId/sourceSessionId/tracePath/objectRefs/resolvedVia/ok/code/legacy`。
   * 早期版本 R2-A1：白名单/复制口径收敛到 `host/notification-address.js#pickNotificationTraceFields`
   * （`mode:'raw'` 保持本处既有「`!== undefined` 即透传 ok/code/null」行为；字段集合不变）。
   */
  function notificationTraceFieldsOf(audit) {
    return pickNotificationTraceFields(audit, { mode: 'raw' })
  }

  /** 第二步：把结果写回注入记录 + 事件 + trace（成功/失败都记，供真机核对）。 */
  async function finishInjection({ workspace, point, key, ticketId, chainId, target, mode, ok, error, store, attempts, finalCode, audit }) {
    const at = now()
    // 早期版本 R5 P0B：注入结果三态可区分 delivered/deduped/failed；真投递成功/失败写票面
    // `flow.lastInjection.delivery`，I1 另写 `review.delivery/delivered/notDelivered`（看板/进度行读）。
    const delivery = ok === true ? 'delivered' : 'failed'
    // 早期版本 Ring1 A3：冷投失败聚合（per-attempt 只 trace；最终失败事件带
    // attempts/attemptsByCode/finalCode 一条，不刷屏）——成功事件不带聚合字段（既有一致）。
    const attemptRows = Array.isArray(attempts) ? attempts.filter(isObject) : []
    let attemptsByCode
    if (ok !== true && attemptRows.length > 0) {
      attemptsByCode = {}
      for (const row of attemptRows) {
        const code = isNonEmptyString(row.code) ? row.code : 'unknown'
        attemptsByCode[code] = (attemptsByCode[code] ?? 0) + 1
      }
    }
    const aggregate = attemptsByCode === undefined
      ? {}
      : {
          attempts: attemptRows.length,
          attemptsByCode,
          finalCode: isNonEmptyString(finalCode) ? finalCode : (isNonEmptyString(error) ? error : 'cold-send-failed'),
        }
    try {
      await mutate(workspace, (state) => {
        const where = store === 'chain' || store === 'ticket' ? store : (isNonEmptyString(ticketId) ? 'ticket' : 'chain')
        const apply = (record) => {
          if (!isObject(record) || record.key !== key) return
          record.status = ok === true ? 'sent' : 'failed'
          record.mode = mode ?? null
          record.ok = ok === true
          record.finishedAt = at
          if (isNonEmptyString(error)) record.error = error
        }
        if (where === 'ticket') {
          const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
          const rows = Array.isArray(ticket?.flow?.injections) ? ticket.flow.injections : []
          for (const row of rows) apply(row)
          if (isObject(ticket)) {
            // 早期版本 R5 P0B：票面注入结果（delivered/failed 可区分）。
            ticket.flow = {
              ...(isObject(ticket.flow) ? ticket.flow : {}),
              lastInjection: { point, key, at, delivery, delivered: ok === true, mode: mode ?? null, ...(isNonEmptyString(error) ? { code: error } : {}) },
            }
            if (point === 'I1') {
              ticket.review = {
                ...(isObject(ticket.review) ? ticket.review : {}),
                delivery,
                delivered: ok === true,
                notDelivered: ok !== true,
                deliveryAt: at,
                deliveryKey: key,
              }
            }
            ticket.updatedAt = at
          }
          return true
        }
        const chain = isObject(state?.chains) ? state.chains[chainId] : undefined
        if (!isObject(chain)) return false
        chain.lastInjection = { point, key, at, delivery, delivered: ok === true, mode: mode ?? null, ...(isNonEmptyString(error) ? { code: error } : {}) }
        if (isObject(chain.injections)) apply(chain.injections[key])
        chain.updatedAt = at
        return true
      })
    } catch {
      /* 记录失败不影响注入结果（事件里仍会写 ok/error） */
    }
    try {
      await event(workspace, {
        kind: 'chain/injection',
        point,
        key,
        target: asText(target) || null,
        mode: asText(mode) || null,
        ok: ok === true,
        // 早期版本 R5 P0B：三态可区分（delivered/deduped/failed）。
        delivery,
        delivered: ok === true,
        label: POINT_LABELS[point] ?? null,
        ...(isNonEmptyString(ticketId) ? { ticketId } : {}),
        ...(isNonEmptyString(chainId) ? { chainId } : {}),
        ...(isNonEmptyString(error) ? { error } : {}),
        ...aggregate,
        ...notificationTraceFieldsOf(audit),
      })
    } catch {
      /* 事件是证据，不是阻断 */
    }
    trace(`chain-driver inject ${point} ${key} -> ${asText(target) || '-'} mode=${asText(mode) || '-'} ok=${ok === true}${isNonEmptyString(error) ? ` error=${error}` : ''}${attemptsByCode === undefined ? '' : ` attempts=${attemptRows.length} codes=${JSON.stringify(attemptsByCode)}`}`)
  }

  /**
   * 幂等注入一条提示词（六点共用核心）。
   *
   * @param {{workspace:string, point:string, key?:string, subject?:string, ticketId?:string,
   *   chainId?:string, targetSessionId?:string, targetRole?:'manager'|'secretary'|'executor',
   *   text:string, store?:'ticket'|'chain', senderSessionId?:string,
   *   delivery?:'agent'|'taskCard', delivered?:boolean}} input
   * @returns {Promise<{ok:boolean, injected?:boolean, code?:string, reason?:string, mode?:string|null,
   *   key:string, target?:string, messageId?:string, point:string}>}
   */
  async function injectOnce(input = {}) {
    const point = isNonEmptyString(input.point) ? input.point : 'I?'
    const subject = isNonEmptyString(input.subject) ? input.subject : (input.ticketId ?? input.chainId)
    const key = fullKeyOf(point, input.key, subject)
    const targetSessionId = isNonEmptyString(input.targetSessionId) ? input.targetSessionId : ''
    const targetRole = input.targetRole === 'secretary' || input.targetRole === 'executor' ? input.targetRole : 'manager'
    // 早期版本 R8b：调用方（统一通知漏斗/安装门）可选传入通知回溯审计字段（缺省 ⇒ 事件逐字不变）。
    const audit = isObject(input.audit) ? input.audit : undefined
    const text = typeof input.text === 'string' ? input.text : ''
    // C-20261205-192 R1：**统一 inject 信封**（唯一装饰点＝本投递原语入口）。
    //  - 任务卡（I2 `delivery:'taskCard'`）⛔ 不装饰（任务卡文本边界）；
    //  - kind 顺序：调用方显式 `injectKind` → point 映射（I1..I6/PROG/N1/CTXINJECT/…）→ 文本前缀兜底 → notice；
    //  - ptr 由调用方 `ptr` 或对象 id 派生（`.superagent/state.json#tickets/…`）；无对象 ⇒ `-`；
    //  - 幂等：已带信封（如 ctx 块头）原样保留，冷补投/pending 都存**装饰后文本**。
    const deliveredText = input.delivery === 'taskCard'
      ? text
      : decorateInjectText(text, {
          point,
          injectKind: input.injectKind,
          injectPtr: input.ptr,
          chainId: input.chainId,
          ticketId: input.ticketId,
          scopeId: input.scopeId,
          ...(Number.isInteger(input.maxChars) && input.maxChars > 0 ? { maxChars: input.maxChars } : {}),
          defaultKind: true,
        })
    const base = { point, key, target: targetSessionId || undefined }
    // 早期版本 [A]：任意注入前先尝试补投历史失败注入（下次会话交互即自愈；有界 best-effort）。
    try { await flushPendingInjections(input.workspace) } catch { /* flush never throws */ }
    try {
      // 1) 原子 check-and-mark（重复事件在这里被挡下）。
      let marked
      try {
        marked = await markInjecting({
          workspace: input.workspace,
          point,
          key,
          ticketId: input.ticketId,
          chainId: input.chainId,
          target: targetSessionId,
          store: input.store,
        })
      } catch (error) {
        marked = { ok: false, code: 'mark-failed', message: error instanceof Error ? error.message : String(error) }
      }
      if (marked?.ok === false) {
        trace(`chain-driver inject ${point} ${key} skipped: ${marked.code ?? 'mark-failed'}`)
        return { ok: false, code: marked.code ?? 'mark-failed', delivery: 'failed', delivered: false, key, ...base }
      }
      if (marked?.deduped === true) {
        // 早期版本 R5 P0B：dedupe ≠ 送达 ⇒ 审计事件 + 票面「未投递」标记 + 三态 delivery 可区分。
        await markDedupedInjection({
          workspace: input.workspace, point, key, ticketId: input.ticketId, chainId: input.chainId,
          target: targetSessionId, store: input.store, priorAt: marked.priorAt, audit,
        })
        return { ok: true, injected: false, delivered: false, delivery: 'deduped', reason: 'deduped', priorAt: marked.priorAt ?? null, key, ...base }
      }

      // 2) 任务卡直投（I2）：投递由 workers.start 的 taskCard 完成，这里只记账。
      if (input.delivery === 'taskCard') {
        const ok = input.delivered === true
        await finishInjection({
          workspace: input.workspace, point, key, ticketId: input.ticketId, chainId: input.chainId,
          target: targetSessionId, mode: 'taskCard', ok, error: ok ? undefined : 'task-card-not-delivered', store: input.store, audit,
        })
        return { ok, injected: true, mode: 'taskCard', delivery: ok ? 'delivered' : 'failed', delivered: ok, key, ...base }
      }

      // 3) 目标解析失败 ⇒ 结构化失败（调用方降级，不静默等待）。
      if (targetSessionId === '') {
        await finishInjection({
          workspace: input.workspace, point, key, ticketId: input.ticketId, chainId: input.chainId,
          target: '', mode: null, ok: false, error: 'agent-missing', store: input.store, audit,
        })
        return { ok: false, code: 'agent-missing', delivery: 'failed', delivered: false, key, ...base }
      }
      const agent = await resolveAgentOf(targetSessionId)
      if (!isObject(agent)) {
        // 早期版本：live 解析不到（冷总管）⇒ **冷唤醒投递**
        // （`ctx.subagents.sendMessage(sender, targetSessionId, content, {signal})` 按 Session id 冷恢复）。
        // 成功 ⇒ 与普通注入同口径记账；失败 ⇒ 结构化 code 返回，调用方降级（不静默等待）。
        const cold = await sendColdInjection({ input, targetSessionId, targetRole, key, text: deliveredText })
        if (cold.ok === true) {
          const channel = cold.channel ?? 'subagents-cold'
          await finishInjection({
            workspace: input.workspace, point, key, ticketId: input.ticketId, chainId: input.chainId,
            target: targetSessionId, mode: channel, ok: true, store: input.store, audit,
          })
          trace(`chain-driver inject ${point} ${key} -> ${targetSessionId} mode=${channel} (cold wake)`)
          return {
            ok: true, injected: true, mode: channel, channel, cold: true, delivery: 'delivered', delivered: true, key, ...base,
            // cold 通道只投 content blocks（宿主自建 `agent-message` source）⇒ 结构化 provenance 带不进去；
            // 消息 id 仍按同一构造器生成（id 只用于幂等/审计，不参与来源判定）。
            messageId: makeInjectionMessage(key, deliveredText, input.senderSessionId, { chainId: input.chainId, ticketId: input.ticketId, kind: point }).id,
          }
        }
        trace(`chain-driver inject ${point} ${key} cold wake failed: ${cold.code ?? 'cold-send-failed'}${Array.isArray(cold.attempts) && cold.attempts.length > 0 ? ` (tried ${cold.attempts.length} sender(s))` : ''}`)
        // 早期版本 [A]：失败 ⇒ 持久化待补投 + wake-blocked（看板可介入；避免链永久卡死）。
        // 早期版本 Ring2 B1：返回体 `pendingSaved` 如实反映是否真的写入（达上限被丢弃 ⇒ false + pendingDropReason）。
        let pendingSave = null
        try {
          pendingSave = await rememberPendingInjection({ ...input, key, point, targetSessionId, targetRole, text: deliveredText }, cold)
          if (typeof deps.onWakeBlocked === 'function') {
            try { await deps.onWakeBlocked({ workspace: input.workspace, key, point, targetSessionId, targetRole, code: cold.code, attempts: cold.attempts, saved: pendingSave?.ok === true }) } catch { /* best-effort */ }
          }
        } catch { /* persist never throws */ }
        // 旧组装无 subagents 冷投递能力时保持旧契约（agent-missing），冷唤醒仅作为增强路径。
        const legacyMissing = cold.code === 'cold-unavailable' || cold.code === 'cold-no-sender'
        const compatCode = legacyMissing ? 'agent-missing' : (cold.code ?? 'cold-send-failed')
        await finishInjection({
          workspace: input.workspace, point, key, ticketId: input.ticketId, chainId: input.chainId,
          target: targetSessionId, mode: legacyMissing ? null : (cold.code ?? null), ok: false,
          error: legacyMissing ? 'agent-missing' : `${cold.code ?? 'cold-send-failed'}${isNonEmptyString(cold.message) ? `: ${cold.message}` : ''}`,
          store: input.store,
          attempts: cold.attempts,
          finalCode: legacyMissing ? 'agent-missing' : (cold.code ?? 'cold-send-failed'),
          audit,
        })
        return {
          ok: false,
          code: compatCode,
          cold: true,
          delivery: 'failed',
          delivered: false,
          rawCode: cold.code ?? null,
          attempts: cold.attempts ?? undefined,
          pendingSaved: pendingSave?.ok === true,
          ...(isObject(pendingSave) && pendingSave.ok === false && isNonEmptyString(pendingSave.reason) ? { pendingDropReason: pendingSave.reason } : {}),
          key,
          ...base,
        }
      }

      // 4) 唤醒降级投递（运行中 steer；空闲 followup；兜底 inject）。
      // 早期版本b R1：source 带结构化 provenance（chainId/ticketId/注入点 kind）。
      const message = makeInjectionMessage(key, deliveredText, input.senderSessionId, {
        chainId: input.chainId,
        ticketId: input.ticketId,
        kind: point,
      })
      let sent
      try {
        sent = await sendToAgent(agent, message, { targetRole, point, key })
      } catch (error) {
        sent = { ok: false, code: 'send-failed', message: error instanceof Error ? error.message : String(error) }
      }
      const ok = sent?.ok === true
      await finishInjection({
        workspace: input.workspace, point, key, ticketId: input.ticketId, chainId: input.chainId,
        target: targetSessionId, mode: sent?.mode, ok,
        error: ok ? undefined : `${sent?.code ?? 'send-failed'}${isNonEmptyString(sent?.message) ? `: ${sent.message}` : ''}`,
        store: input.store,
        audit,
      })
      if (!ok) return { ok: false, code: sent?.code ?? 'send-failed', delivery: 'failed', delivered: false, key, ...base }
      return { ok: true, injected: true, mode: sent.mode ?? null, delivery: 'delivered', delivered: true, key, messageId: message.id, ...base }
    } catch (error) {
      trace(`chain-driver inject ${point} ${key} internal: ${error instanceof Error ? error.message : String(error)}`)
      return { ok: false, code: 'internal', delivery: 'failed', delivered: false, key, ...base }
    }
  }

  /** 读链快照 + 归一化窗口账本（不改状态）。 */
  async function chainSnapshotOf(workspace, chainId) {
    try {
      const state = await read(workspace)
      const chain = isNonEmptyString(chainId) && isObject(state?.chains) ? state.chains[chainId] : undefined
      return { chain: isObject(chain) ? clone(chain) : undefined, state, memory: isObject(chain) ? managerMemoryOf(chain, now()) : managerMemoryOf(undefined, now()) }
    } catch {
      return { chain: undefined, state: undefined, memory: managerMemoryOf(undefined, now()) }
    }
  }

  /** 窗口卡文本（I1 用；窗口空也给空窗口卡，保持四要素完整）。 */
  async function windowCardFor(workspace, chainId) {
    const snapshot = await chainSnapshotOf(workspace, chainId)
    return buildWindowCard(snapshot.memory)
  }

  // -------------------------------------------------------------------------
  // I1：执行者 report(done) 通过门禁 ⇒ 总管审阅请求（含窗口卡 + 检查清单）
  // -------------------------------------------------------------------------
  async function onExecutorReported(input = {}) {
    try {
      const ticket = isObject(input.ticket) ? input.ticket : {}
      const chain = isObject(input.chain) ? input.chain : undefined
      const chainId = isNonEmptyString(input.chainId) ? input.chainId : chain?.id
      const targetSessionId = isNonEmptyString(input.managerSessionId)
        ? input.managerSessionId
        : (isNonEmptyString(chain?.managerSessionId) ? chain.managerSessionId : ticket.managerSessionId)
      const windowCard = isNonEmptyString(input.windowCard) ? input.windowCard : await windowCardFor(input.workspace, chainId)
      // 2026-12-07（authz 记录批 R4 / lead D4）：按 `chain.scopeId` 找绑定 item（item.chainId=chain.id）解析
      // 「授权等级 + 仍要问」；无 state/无 item/缺或非法 authz ⇒ ''（旧卡逐字不变）；fail-soft，⛔ 不阻断审阅注入。
      let authzLine = ''
      try {
        const snapshot = await chainSnapshotOf(input.workspace, chainId)
        authzLine = authzLineForChainOf(snapshot?.state, isObject(chain) ? chain : snapshot?.chain)
      } catch { authzLine = '' }
      const text = typeof input.text === 'string' && input.text !== ''
        ? input.text
        : buildReviewRequest({ ticket, chain, report: input.report, windowCard, ...(authzLine === '' ? {} : { authzLine }) })
      // 早期版本 [追加要求 G]：I1 幂等键按 **attempt**（同工单重试后的审阅请求不得被 dedupe）。
      //
      // 早期版本 R5 P0A：**打回重试后 I1 不得撞旧键被吞**。
      // 事故链：I1 旧键 = `a<ticket.attempts.length>`，而复用派发不追加 attempts（P1A 修）⇒ 打回重试后
      // attempts 仍=1 ⇒ 第二次审阅请求键仍是 `a1` ⇒ 撞旧成功记录被 dedupe 静默吞（票面 review=pending、
      // 进度行仍写"I1 已注入"=假成功；R4 §0 真机形状：a1 无 a2、attempts 仅 1 条）。
      // 修（**attempt 序号 + 报告会话**双因子，⛔ 不只靠 attempts 增长）：
      // 键 = `I1:<ticket>:a<attemptNo>s<报告会话短哈希>`：
      //   - `attemptNo` = input.attempt || ticket.attempts.length（重试新增 attempt ⇒ 变；P1A 保证复用派发也增长）；
      //   - `s<短哈希>` = 本次报告的执行者会话（input.workerSessionId || ticket.workerSessionId ||
      // 最近 attempt.sessionId）——**同一 attempt 内重复报告/冷唤醒补投/restoreReviewHandoff 不变 ⇒ 正确
      //     dedupe**；打回重试换新执行者会话 ⇒ 即使 attempts 计数异常（历史 bug 形态）也能区分；
      //   - 两者都无（旧账本/旧测试无 attempts 无 workerSessionId）⇒ 旧键 `I1:<ticketId>`（向后兼容 m9/m17 旧用例）。
      // 取舍：不把 reportAt 入键——handleReport 每次重复报告都会刷新 flow.reportedAt，用它会把
      //   「同 attempt 的重复报告」判成新批次 ⇒ 重复注入（m10-14 口径）；用 attempt+session 才是稳定身份。
      const attemptCount = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject).length : 0
      const attemptNo = Number.isInteger(input.attempt) && input.attempt > 0
        ? input.attempt
        : (attemptCount > 0 ? attemptCount : undefined)
      const reportSessionId = asText(input.workerSessionId)
        || asText(ticket.workerSessionId)
        || asText(Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject).at(-1)?.sessionId : '')
      const sidToken = reportSessionId === '' ? '' : `s${shortStableHashOf(reportSessionId)}`
      const i1Key = (attemptNo === undefined && sidToken === '')
        ? undefined
        : `I1:${String(ticket.id)}:${attemptNo === undefined ? sidToken : `a${attemptNo}${sidToken}`}`
      const result = await injectOnce({
        workspace: input.workspace,
        point: 'I1',
        subject: ticket.id,
        ...(i1Key === undefined ? {} : { key: i1Key }),
        ticketId: ticket.id,
        chainId,
        targetSessionId,
        targetRole: 'manager',
        text,
        store: 'ticket',
        ...(isNonEmptyString(ticket.originSessionId) ? { senderSessionId: ticket.originSessionId } : {}),
      })
      return { ...result, windowCard, text }
    } catch {
      return { ok: false, code: 'internal', point: 'I1' }
    }
  }

  // -------------------------------------------------------------------------
  // I2：审阅 reject ⇒ 执行者新 attempt 的任务卡（打回指令随 workers.start 直投）
  // -------------------------------------------------------------------------
  async function onReviewRejected(input = {}) {
    try {
      const ticket = isObject(input.ticket) ? input.ticket : {}
      const review = isObject(input.review) ? input.review : (isObject(ticket.review) ? ticket.review : {})
      const attempt = Number.isInteger(input.attempt) ? input.attempt : ((Array.isArray(ticket.attempts) ? ticket.attempts.length : 0) + 1)
      const text = typeof input.text === 'string' && input.text !== ''
        ? input.text
        : buildRejectInstruction({ ticket, review, priorSummary: input.priorSummary, chain: input.chain, attempt })
      const result = await injectOnce({
        workspace: input.workspace,
        point: 'I2',
        subject: `${ticket.id}:a${attempt}`,
        key: `I2:${ticket.id}:a${attempt}`,
        ticketId: ticket.id,
        chainId: input.chainId ?? ticket.chainId,
        targetSessionId: input.targetSessionId,
        targetRole: 'executor',
        text,
        store: 'ticket',
        delivery: 'taskCard',
        delivered: input.delivered === true,
      })
      return { ...result, text, attempt, taskCard: text }
    } catch {
      return { ok: false, code: 'internal', point: 'I2' }
    }
  }

  // -------------------------------------------------------------------------
  // I3：approve ⇒ 重建"最近 3 任务"窗口 + 注入 T1 压缩指令
  // -------------------------------------------------------------------------
  async function onReviewApproved(input = {}) {
    try {
      const ticket = isObject(input.ticket) ? input.ticket : {}
      const chainId = isNonEmptyString(input.chainId) ? input.chainId : ticket.chainId
      if (!isNonEmptyString(chainId)) return { ok: false, code: 'no-chain', point: 'I3' }
      // 早期版本：边界压缩事实（index.js advance 透传 `compressionRecord`）。
      const compressionFacts = compressionFactsOf(input.compressionRecord)
      // ① 重建窗口（链状态已由 advanceChain 更新；这里只碰记忆账本）。
      let prepared
      try {
        prepared = await mutate(input.workspace, (state) => {
          const live = isObject(state?.chains) ? state.chains[chainId] : undefined
          if (!isObject(live)) return { ok: false, code: 'chain-missing' }
          const rebuilt = rebuildManagerMemory(live, state.tickets, now())
          const compression = markCompressionRequested(live, {
            requestedAt: now(),
            windowSize: rebuilt.window.length,
            ...compressionFacts,
          })
          live.updatedAt = now()
          return {
            ok: true,
            chain: clone(live),
            memory: managerMemoryOf(live, now()),
            windowCard: buildWindowCard(rebuilt.memory),
            compression: compression.compression,
          }
        })
      } catch {
        prepared = { ok: false, code: 'memory-rebuild-failed' }
      }
      if (prepared?.ok === false) {
        trace(`chain-driver I3 memory rebuild failed ${chainId}: ${prepared.code ?? '?'}`)
        return { ok: false, code: prepared.code ?? 'memory-rebuild-failed', point: 'I3' }
      }
      // 早期版本 M 追加2：里程碑压缩总开关已删除（并入 M5 常开；唯一触发点=链终态里程碑，I3 只是总管
      // 记忆窗口注入，不再承担任何压缩请求/开关判定）。
      const chain = prepared.chain
      const targetSessionId = isNonEmptyString(input.managerSessionId)
        ? input.managerSessionId
        : (isNonEmptyString(chain?.managerSessionId) ? chain.managerSessionId : '')
      const text = typeof input.text === 'string' && input.text !== ''
        ? input.text
        : buildCompressInstruction({
            chain,
            ticket,
            windowCard: prepared.windowCard,
            nextTicketId: input.nextTicketId,
            action: input.action,
            memory: prepared.memory,
            // 早期版本 R2 / M2：一链一总管上下文阈值兜底视图
            // （由调用方 index.js `advance()` 只读判定；缺省 ⇒ 旧输出不变）。
            ...(isObject(input.managerContext) ? { managerContext: input.managerContext } : {}),
          })
      const injected = await injectOnce({
        workspace: input.workspace,
        point: 'I3',
        subject: ticket.id,
        ticketId: ticket.id,
        chainId,
        targetSessionId,
        targetRole: 'manager',
        text,
        store: 'ticket',
        ...(isNonEmptyString(ticket.originSessionId) ? { senderSessionId: ticket.originSessionId } : {}),
      })
      // ② 记录"压缩已请求"：confirmed 由边界压缩事实决定（done ⇒ true；否则 false + fallback/reason），
      // 模型是否真压缩 host 侧仍不可知，但账本不再一律写 false（真实化）。
      const at = now()
      try {
        await mutate(input.workspace, (state) => {
          const live = isObject(state?.chains) ? state.chains[chainId] : undefined
          const liveTicket = isObject(state?.tickets) ? state.tickets[ticket.id] : undefined
          if (isObject(live)) {
            markCompressionRequested(live, {
              requestedAt: at,
              windowSize: Array.isArray(live.managerMemory?.window) ? live.managerMemory.window.length : 0,
              ...compressionFacts,
              error: injected.ok === true ? undefined : `inject-${injected.code ?? 'failed'}`,
            })
            live.updatedAt = at
          }
          if (isObject(liveTicket)) {
            const flow = isObject(liveTicket.flow) ? liveTicket.flow : {}
            liveTicket.flow = {
              ...flow,
              compressedAt: at,
              memoryWindowAt: at,
              ...(injected.ok === true ? {} : { compressionError: injected.code ?? 'failed' }),
            }
            liveTicket.updatedAt = at
          }
          return true
        })
      } catch {
        /* 只记录不阻断（用户裁 ③：压缩失败不阻链） */
      }
      return {
        ok: injected.ok === true,
        injected: injected.injected === true,
        mode: injected.mode,
        code: injected.code,
        windowCard: prepared.windowCard,
        memory: prepared.memory,
        chain,
        text,
        point: 'I3',
      }
    } catch {
      return { ok: false, code: 'internal', point: 'I3' }
    }
  }

  // -------------------------------------------------------------------------
  // I4：链新建/重规划 ⇒ 重置记忆窗口 + 注入重置提示
  // -------------------------------------------------------------------------
  async function onChainReplanned(input = {}) {
    try {
      const chainId = isNonEmptyString(input.chainId) ? input.chainId : input.chain?.id
      if (!isNonEmptyString(chainId)) return { ok: false, code: 'no-chain', point: 'I4' }
      const reason = isNonEmptyString(input.reason) ? input.reason : 'created'
      let prepared
      try {
        prepared = await mutate(input.workspace, (state) => {
          const live = isObject(state?.chains) ? state.chains[chainId] : undefined
          if (!isObject(live)) return { ok: false, code: 'chain-missing' }
          const reset = resetManagerMemory(live, reason, now())
          return { ok: true, changed: reset.changed, chain: clone(live), memory: managerMemoryOf(live, now()) }
        })
      } catch {
        prepared = { ok: false, code: 'memory-reset-failed' }
      }
      if (prepared?.ok === false) return { ok: false, code: prepared.code ?? 'memory-reset-failed', point: 'I4' }
      const chain = prepared.chain
      const targetSessionId = isNonEmptyString(input.managerSessionId)
        ? input.managerSessionId
        : (isNonEmptyString(chain?.managerSessionId) ? chain.managerSessionId : '')
      const text = typeof input.text === 'string' && input.text !== ''
        ? input.text
        : buildWindowResetPrompt({ chain, reason, newChainContext: input.newChainContext, memory: prepared.memory })
      const injected = await injectOnce({
        workspace: input.workspace,
        point: 'I4',
        subject: chainId,
        chainId,
        targetSessionId,
        targetRole: 'manager',
        text,
        store: 'chain',
      })
      return { ok: injected.ok === true, injected: injected.injected === true, code: injected.code, changed: prepared.changed === true, memory: prepared.memory, text, point: 'I4' }
    } catch {
      return { ok: false, code: 'internal', point: 'I4' }
    }
  }

  // -------------------------------------------------------------------------
  // 早期版本 / 0.6.50 R3：链终态「下一步候选」
  // 单一来源 = `next-batch.js`（E1 起只保留**只读**渲染块；followups 落账已停写）。
  //  ⛔ 不建票/不建链/不派单；⛔ 不写 state.followups（E1 停写）。
  // -------------------------------------------------------------------------
  async function prepareNextBatch(input = {}) {
    const workspace = asText(input.workspace)
    const state = isObject(input.state) ? input.state : {}
    const chain = isObject(input.chain) ? input.chain : {}
    const chainId = asText(chain.id)
    const nowIso = asText(input.nowIso) || now()
    if (workspace === '' || chainId === '') return { candidates: null, block: '', applied: null, marker: null }
    let sources
    if (typeof deps.readScopeSources === 'function') {
      try { sources = await deps.readScopeSources(workspace, state) } catch { sources = undefined }
    }
    let candidates
    try {
      candidates = nextBatch.deriveNextBatchCandidates(state, { nowMs: toMs(nowIso) ?? Date.now(), sources, chainId })
    } catch (error) {
      trace(`chain-driver next-batch derive failed ${chainId}: ${String(error)}`)
      return { candidates: null, block: '', applied: null, marker: null }
    }
    const block = nextBatch.renderNextBatchBlock(candidates)
    // 早期版本 / F9-E E1 停写 → E3 清退：批边界**只保留只读候选块**（renderNextBatchBlock）随 I5 展示；
    // `planNextBatchFollowups`/`applyNextBatchFollowups`/`buildNextBatchMarker` 已在本环物理删除。
    // ⛔ 零 ticket/chain 创建、零 `state.followups` 写、零 `chain.cleanup.nextBatch` 标记写；
    // `applied` 保留 retired 形状（added/merged/ids=0）供旧调用方/审计读取，不伪造落账。
    const applied = { ok: true, added: 0, merged: 0, ids: [], count: 0, retired: true }
    trace(`chain-driver next-batch ${chainId}: scopeOpen=${candidates.counts?.scopeOpen ?? 0} awaiting=${candidates.counts?.awaitingReply ?? 0} readOnly=${candidates.counts?.readOnlyDoable ?? 0} followups-written=0 (E1 retired)`)
    return { candidates, block, applied, marker: null, retired: true }
  }

  // -------------------------------------------------------------------------
  // I5：链结束 ⇒ 总管交接 + 秘书链摘要（先落账后上抛，由调用方保证顺序）
  // -------------------------------------------------------------------------
  async function onChainEnded(input = {}) {
    try {
      const snapshot = isNonEmptyString(input.chainId) || isObject(input.chain)
        ? await chainSnapshotOf(input.workspace, isNonEmptyString(input.chainId) ? input.chainId : input.chain?.id)
        : { chain: undefined, state: undefined }
      const chain = isObject(input.chain) ? input.chain : snapshot.chain
      if (!isObject(chain) || !isNonEmptyString(chain.id)) return { ok: false, code: 'no-chain', point: 'I5' }
      const chainId = chain.id
      const summary = isObject(input.summary) ? input.summary : (isObject(chain.cleanup?.summary) ? chain.cleanup.summary : {})
      const state = snapshot.state ?? (await (async () => { try { return await read(input.workspace) } catch { return undefined } })())
      const tickets = isObject(state?.tickets) ? Object.values(state.tickets).filter(isObject) : []
      const managerSessionId = isNonEmptyString(input.managerSessionId) ? input.managerSessionId : chain.managerSessionId
      let secretarySessionId = isNonEmptyString(input.secretarySessionId) ? input.secretarySessionId : ''
      // 早期版本 R4-B1：I5 秘书目标收敛到 notification-address 单一解析（带 considered/
      // resolvedVia 留痕；调用方补参优先 → 注入 resolver → 旧 assignment 兜底逐字保留）。行为对照见
      // `早期证据目录` §R1-04（旧路径无账本/归档过滤，新路径可能改目标 ⇒ 显式留痕）。
      let secretaryAudit = isObject(input.secretaryAudit) ? input.secretaryAudit : undefined
      if (secretarySessionId === '' && typeof deps.resolveSecretaryTarget === 'function') {
        try {
          const target = await deps.resolveSecretaryTarget({ workspace: input.workspace, chain, state })
          if (target?.ok === true && isNonEmptyString(target.sessionId)) {
            secretarySessionId = target.sessionId
            secretaryAudit = secretaryTargetAuditOf(target)
          }
        } catch {
          secretarySessionId = ''
        }
      }
      if (secretarySessionId === '' && typeof deps.secretaryOf === 'function') {
        try {
          secretarySessionId = asText(await deps.secretaryOf({ workspace: input.workspace, chain, state }))
        } catch {
          secretarySessionId = ''
        }
        if (secretarySessionId !== '' && secretaryAudit === undefined) {
          secretaryAudit = secretaryTargetAuditOf({ sessionId: secretarySessionId, resolvedVia: 'lead-session-fallback' }, 'legacyFallback')
        }
      }
      if (secretarySessionId === '' && isObject(state?.tickets)) {
        const assignmentId = chain.parentAssignmentTicketId
        const assignment = isNonEmptyString(assignmentId) ? state.tickets[assignmentId] : undefined
        if (isObject(assignment) && isNonEmptyString(assignment.originSessionId)) {
          secretarySessionId = assignment.originSessionId
          if (secretaryAudit === undefined) {
            secretaryAudit = {
              targetSessionId: secretarySessionId,
              tracePath: `chain:${chainId}→assignment:${assignmentId}`,
              objectRefs: { chainId: chainId, ticketId: assignmentId, scopeId: null },
              resolvedVia: NOTIFICATION_VIA.CHAIN_ASSIGNMENT_TICKET,
              legacy: true,
            }
          }
        }
      }
      // 早期版本 / 0.6.50 R3：链终态「下一步候选」**只读块**照常注入；
      // 早期版本 / F9-E E1：候选行**不再落账** `state.followups`（停写；⛔ 零 ticket/chain 创建）。
      const nextBatchPrepared = await prepareNextBatch({
        workspace: input.workspace,
        state,
        chain,
        nowIso: now(),
      })
      const nextBatchBlock = asText(nextBatchPrepared?.block)
      const managerText = [buildChainEndedForManager({ chain, summary, tickets, cleanup: chain.cleanup }), nextBatchBlock].filter((part) => asText(part) !== '').join('\n\n')
      // 早期版本：链终态 ⇒ 秘书完成报告。与 I5 秘书注入**合并为同一消息**
      // （复用 I5:<chainId>:secretary 幂等键，不重复注入）；报告幂等键 `SECREPORT:<chainId>:<endedAt>`。
      const reportConfig = normalizeSecretaryReportConfig(deps.secretaryReportConfig)
      const reportEnabled = shouldReportChain({ chain, config: reportConfig })
      const report = reportEnabled
        ? buildChainReport({ chain, tickets, followups: chain.followups, now: new Date(), nextBatchBlock, nextBatchCandidates: nextBatchPrepared?.candidates })
        : null
      const previousReport = isObject(chain.lastSecretaryReport) ? chain.lastSecretaryReport : undefined
      const reportDeduped = report !== null && isObject(previousReport) && previousReport.key === report.key && previousReport.ok === true
      const secretaryText = report !== null
        ? renderReport(report)
        : [buildChainEndedForSecretary({ chain, summary, tickets, cleanup: chain.cleanup }), nextBatchBlock].filter((part) => asText(part) !== '').join('\n\n')
      const manager = await injectOnce({
        workspace: input.workspace, point: 'I5', key: `I5:${chainId}:manager`, chainId,
        targetSessionId: managerSessionId, targetRole: 'manager', text: managerText,
        store: 'chain', senderSessionId: secretarySessionId || undefined,
      })
      let secretary
      if (reportDeduped) {
        secretary = { ok: true, injected: false, deduped: true, reason: 'deduped', key: `I5:${chainId}:secretary` }
        trace(`chain-driver I5 ${chainId} secretary report deduped (${report.key})`)
      } else {
        secretary = await injectOnce({
          workspace: input.workspace, point: 'I5', key: `I5:${chainId}:secretary`, chainId,
          targetSessionId: secretarySessionId, targetRole: 'secretary', text: secretaryText,
          store: 'chain', senderSessionId: managerSessionId || undefined,
          // 早期版本 R4-B1：既有 `chain/injection` 事件只增四字段（含目标解析路径/来源）。
          ...(isObject(secretaryAudit) ? { audit: secretaryAudit } : {}),
        })
      }
      // 记 SECREPORT 幂等证据（同一终态只发一次；下次同 key 直接 dedupe）。
      if (report !== null) {
        try {
          await mutate(input.workspace, (state) => {
            const live = isObject(state?.chains) ? state.chains[chainId] : undefined
            if (!isObject(live)) return false
            live.lastSecretaryReport = {
              key: report.key,
              at: new Date().toISOString(),
              ok: secretary?.ok === true,
              channel: typeof secretary?.mode === 'string' ? secretary.mode : null,
              deduped: reportDeduped,
            }
            live.updatedAt = new Date().toISOString()
            return true
          })
        } catch (error) {
          trace(`chain-driver I5 ${chainId} secretary report record failed: ${String(error)}`)
        }
      }
      return {
        ok: manager.ok === true || secretary.ok === true,
        manager,
        secretary,
        text: managerText,
        report: report === null ? undefined : { key: report.key, objectType: 'chain', id: report.id, status: report.status },
        reportEnabled,
        // D2/D5：候选块（只读展示）+ E1 停写事实（applied.retired；ids 恒空，⛔ 不写 state.followups）。
        nextBatch: nextBatchBlock === ''
          ? undefined
          : {
            block: nextBatchBlock,
            suggestedBatch: nextBatchPrepared?.candidates ? asText(nextBatchPrepared.candidates.suggestedBatch) : '',
            applied: isObject(nextBatchPrepared?.applied) ? { ...nextBatchPrepared.applied } : null,
            retired: nextBatchPrepared?.retired === true,
          },
        point: 'I5',
      }
    } catch {
      return { ok: false, code: 'internal', point: 'I5' }
    }
  }

  // -------------------------------------------------------------------------
  // I6：失败/阻塞上抛（状态已更新确认；总管/秘书各一条）
  // -------------------------------------------------------------------------
  async function onFailureEscalated(input = {}) {
    try {
      const ticket = isObject(input.ticket) ? input.ticket : {}
      const chain = isObject(input.chain) ? input.chain : undefined
      const chainId = isNonEmptyString(input.chainId) ? input.chainId : (chain?.id ?? ticket.chainId)
      const reason = isNonEmptyString(input.reason) ? input.reason : 'failed'
      const stateUpdated = input.stateUpdated !== false
      const chainStatus = isNonEmptyString(input.chainStatus) ? input.chainStatus : chain?.status
      const managerSessionId = isNonEmptyString(input.managerSessionId)
        ? input.managerSessionId
        : (isNonEmptyString(chain?.managerSessionId) ? chain.managerSessionId : ticket.managerSessionId)
      let secretarySessionId = isNonEmptyString(input.secretarySessionId) ? input.secretarySessionId : ''
      // 早期版本 R4-B1：I6 秘书目标同 I5（notification-address 单一解析 + 调用方补参优先；
      // 旧 deps.secretaryOf / assignment origin 兜底逐字保留，行为对照见环报告 §R1-04）。
      let secretaryAudit = isObject(input.secretaryAudit) ? input.secretaryAudit : undefined
      let failureState
      const readFailureState = async () => {
        if (failureState !== undefined) return failureState
        try { failureState = await read(input.workspace) } catch { failureState = null }
        return failureState
      }
      if (secretarySessionId === '' && typeof deps.resolveSecretaryTarget === 'function') {
        try {
          const state = await readFailureState()
          const target = await deps.resolveSecretaryTarget({ workspace: input.workspace, chain, ticket, state })
          if (target?.ok === true && isNonEmptyString(target.sessionId)) {
            secretarySessionId = target.sessionId
            secretaryAudit = secretaryTargetAuditOf(target)
          }
        } catch {
          secretarySessionId = ''
        }
      }
      if (secretarySessionId === '' && typeof deps.secretaryOf === 'function') {
        try {
          const state = await readFailureState()
          secretarySessionId = asText(await deps.secretaryOf({ workspace: input.workspace, chain, state }))
        } catch {
          secretarySessionId = ''
        }
        if (secretarySessionId !== '' && secretaryAudit === undefined) {
          secretaryAudit = secretaryTargetAuditOf({ sessionId: secretarySessionId, resolvedVia: 'lead-session-fallback' }, 'legacyFallback')
        }
      }
      if (secretarySessionId === '' && chain?.parentAssignmentTicketId !== undefined) {
        try {
          const state = await readFailureState()
          const assignmentId = chain.parentAssignmentTicketId
          const assignment = isObject(state?.tickets) ? state.tickets[assignmentId] : undefined
          if (isObject(assignment) && isNonEmptyString(assignment.originSessionId)) {
            secretarySessionId = assignment.originSessionId
            if (secretaryAudit === undefined) {
              secretaryAudit = {
                targetSessionId: secretarySessionId,
                tracePath: `chain:${isNonEmptyString(chainId) ? chainId : '?'}→assignment:${assignmentId}`,
                objectRefs: { chainId: isNonEmptyString(chainId) ? chainId : null, ticketId: assignmentId, scopeId: null },
                resolvedVia: NOTIFICATION_VIA.CHAIN_ASSIGNMENT_TICKET,
                legacy: true,
              }
            }
          }
        } catch {
          /* 解析不到就不发秘书那条（总管那条仍然发） */
        }
      }
      const store = isNonEmptyString(chainId) ? 'chain' : 'ticket'
      const subject = isNonEmptyString(ticket.id) ? ticket.id : (chainId ?? 'unknown')
      const base = { workspace: input.workspace, point: 'I6', chainId, store, ticketId: store === 'ticket' ? ticket.id : undefined }
      const managerText = buildFailureEscalation({ ticket, chain, reason, stateUpdated, chainStatus, role: 'manager' })
      const secretaryText = buildFailureEscalation({ ticket, chain, reason, stateUpdated, chainStatus, role: 'secretary' })
      const manager = await injectOnce({ ...base, key: `I6:${subject}:manager`, targetSessionId: managerSessionId, targetRole: 'manager', text: managerText })
      const secretary = await injectOnce({
        ...base,
        key: `I6:${subject}:secretary`,
        targetSessionId: secretarySessionId,
        targetRole: 'secretary',
        text: secretaryText,
        ...(isObject(secretaryAudit) ? { audit: secretaryAudit } : {}),
      })
      return { ok: manager.ok === true || secretary.ok === true, manager, secretary, text: managerText, point: 'I6' }
    } catch {
      return { ok: false, code: 'internal', point: 'I6' }
    }
  }

  return {
    injectOnce,
    flushPendingInjections,
    windowCardFor,
    chainSnapshotOf,
    // 六个注入点（与五步固定流程一一对应，见模块注释）
    onExecutorReported,
    onReviewRejected,
    onReviewApproved,
    onChainReplanned,
    onChainEnded,
    onFailureEscalated,
    // 下一环任务卡尾部（I3 之后由 index.js 拼到 workers.start 的任务卡上）
    buildNextTaskCardSuffix,
    points: INJECTION_POINTS,
  }
}