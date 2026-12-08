/**
 * notifier.js — M2 少打扰通知（五个说话时刻中的四个"插件主动说"时刻）。
 *
 * 语义（实现稿 §8 / 项目计划 §4.2、§5.5、决策 9）：
 * - 只发回发起工单的那个会话（`originSessionId`）；**会话不存在/已关闭 ⇒ 丢弃**，
 * 不跨会话补发、不排队重放；看板仍保留工单。
 * - 五个时刻里"收到"由主会话自己说；插件只发四类：`result` / `needs_you` /
 *   `failed` / `stopped`。
 * - 同工单同 kind 在 30s 窗口内去重（内存 Map）；稳定 messageId 保证重试幂等。
 * - 单条 ≤300 字（模板自带工单号 + 看板提示）；返回 `{ok, delivered, reason}`，**不抛**。
 *
 * Message shape: DSH 的 `agent.inject(input)` 接收一条 user 角色 message
 * （`⟨asar⟩dsh-agent-loop/lib/index.js:570-578`: inject/steer/followup → send）；
 * v4 Session 要求 message 的 `source.kind` 是 non-empty、非 `"plugin"` 的
 * producer kind（`⟨asar⟩dsh-session-format-v3-to-v4/lib/index.js:126`），所以这里用
 * `{ kind: 'plugin:dsh-superagent', form: 'notice', summary }`（额外字段 v4 会保留）。
 *
 * Zero `@deepseek-ai/*` imports: `node:*` + `ctx.*` only (M0 finding). `index.js` /
 * `package.json` are Lead-owned; Lead wires `installForegroundGuard` / notifier usage.
 */
// 早期版本b R1：source 结构化 provenance 载体（纯函数，零宿主 import）。
import { buildInjectionProvenanceSource } from './chain-provenance.js'
// 注入来源标记：工单结果/失败/待裁通知 = 子agent反馈转述。
import { ensureInjectionMark } from './injection-source.js'

/** 插件主动通知的四类 kind（"收到"由主会话自己说）。 */
export const NOTICE_KINDS = Object.freeze(['result', 'needs_you', 'failed', 'stopped'])

/**
 * 早期环6：**状态类通知**（不是"需要你决定"）。
 *
 * 真机事故：`queued(manager-spawn-required)`/`concurrency-deferred`/cold 回退通知套用了 needs_you
 * 模板（`buildNotice('needs_you')` 的「需要你决定」）⇒ 用户侧弹出假待决。这里为它们建独立 kind：
 *  - `queued`：票排队中（等建总管/等面/派单重试等；不是失败、不是用户决策）；
 *  - `deferred`：并发槽位不足延后补派（自动 drain，不是用户决策）。
 * 二者**不进 needs_you 合并层**、不产生「待裁项」、不进看板 attention（看板 attention 由 state 派生，
 * 状态类只写 queuedReason 行）；模板文案明确「无需你决定」。
 */
export const STATUS_NOTICE_KINDS = Object.freeze(['queued', 'deferred'])

/**
 * 早期版本：内部语义 kind 的兼容别名（**不是新增第五类 UI 通知**）。
 *
 * 真机 0.6.28 重启恢复：`host/restart-recovery.js` 与 `index.js` 的 journal 对账传
 * `kind='interrupted'`，但 NOTICE_KINDS 白名单不含 ⇒ `invalid-kind` 通知被静默丢弃（apply.log
 * `notice interrupted T-… : invalid-kind`）。语义上「重启中断恢复」就是要用户处理的动作
 * （retry/stop），与 `needs_you` 同类；这里做**别名归一**并保留原 kind 到 message.source.noticeKindAlias，
 * 不扩四类说话的 UI 口径（文档同步见 docs/口径对照）。
 */
const NOTICE_KIND_ALIASES = Object.freeze({ interrupted: 'needs_you' })

/**
 * 归一通知 kind：四类原样返回；别名映射到白名单 kind；未知 ⇒ undefined（调用方按 invalid-kind 处理）。
 * @param {unknown} kind
 * @returns {string|undefined}
 */
function normalizeNoticeKind(kind) {
  if (typeof kind !== 'string' || kind === '') return undefined
  if (NOTICE_KINDS.includes(kind)) return kind
  // 早期环6：状态类通知（queued/deferred）是合法 kind（≠ 四类说话时刻，也不是 needs_you）。
  if (STATUS_NOTICE_KINDS.includes(kind)) return kind
  const alias = NOTICE_KIND_ALIASES[kind]
  return NOTICE_KINDS.includes(alias) ? alias : undefined
}

/** 单条通知文本上限（字符）。 */
export const MAX_NOTICE_CHARS = 300
/** 同工单同 kind 的默认去重窗口（毫秒）。 */
const DEFAULT_DEDUPE_WINDOW_MS = 30000
/** 看板提示语（模板统一附在末尾）。 */
export const BOARD_HINT = '详情见看板：右侧栏 fw supreagent'
/** source.summary 的上限（⟨asar⟩dsh-llm message.js 的 CONTEXT_SUMMARY_MAX_CHARS）。 */
const SUMMARY_MAX_CHARS = 120

/** 默认选项。 */
const DEFAULT_NOTIFY_OPTIONS = Object.freeze({
  dedupeWindowMs: DEFAULT_DEDUPE_WINDOW_MS,
  maxChars: MAX_NOTICE_CHARS,
  /** 'inject' = 不唤醒（默认，少打扰）；'steer' = 唤醒并进入下一步。 */
  mode: 'inject',
})

/**
 * 截断到上限（按字符数，保留结尾省略号）。
 * @param {string} text
 * @param {number} max
 * @returns {string}
 */
function boundText(text, max) {
  const value = typeof text === 'string' ? text : String(text ?? '')
  if (value.length <= max) return value
  return `${value.slice(0, Math.max(1, max - 1))}…`
}

/** 模板用的安全字符串。 */
function textOf(value, fallback = '') {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

/**
 * 从工单构造四类中文短通知（含工单号与看板提示，≤300 字）。
 * 纯函数，不依赖 ctx；M2 worker 报告 / 链推进处可直接调用。
 * @param {'result'|'needs_you'|'failed'|'stopped'} kind
 * @param {any} ticket 工单（至少 id/title；result/error/pendingDecision 可选）
 * @returns {string}
 */
export function buildNotice(kind, ticket) {
  const id = textOf(ticket?.id, '未知工单')
  const title = textOf(ticket?.title, '')
  const suffix = title === '' ? `工单 ${id}。${BOARD_HINT}` : `工单 ${id}「${title}」。${BOARD_HINT}`
  const summary = textOf(ticket?.result?.summary, '')
  switch (kind) {
    case 'result':
      return boundText(`结果好了：${summary === '' ? '任务完成。' : summary} ${suffix}`, MAX_NOTICE_CHARS)
    case 'needs_you': {
      const question = textOf(ticket?.pendingDecision?.question, textOf(ticket?.result?.question, '需要你做一个决定。'))
      const options = Array.isArray(ticket?.pendingDecision?.options) ? ticket.pendingDecision.options.filter((item) => typeof item === 'string') : []
      const recommendation = textOf(ticket?.pendingDecision?.recommendation, '')
      const hint = recommendation !== '' ? `（推荐：${recommendation}）` : options.length > 0 ? `（选项：${options.slice(0, 3).join(' / ')}）` : ''
      return boundText(`需要你决定：${question}${hint} ${suffix}`, MAX_NOTICE_CHARS)
    }
    case 'failed':
      return boundText(
        `失败：${textOf(ticket?.error, textOf(ticket?.result?.error, '执行失败。'))} 可重试或让看板保留现场。${suffix}`,
        MAX_NOTICE_CHARS,
      )
    case 'stopped':
      return boundText(`已停止：${textOf(ticket?.reason, '按你的要求停止')}。进度已保存，可重试。${suffix}`, MAX_NOTICE_CHARS)
    // 早期环6 [误报 needs_you]：状态类通知模板**绝不出现「需要你决定」**（queued/deferred 不是待裁项）。
    case 'queued': {
      const why = textOf(ticket?.queuedReason, textOf(ticket?.pendingDecision?.question, '等待派发/接手'))
      return boundText(`排队中：${why}。插件会自动补派/重试，无需你决定；${suffix}`, MAX_NOTICE_CHARS)
    }
    case 'deferred': {
      const why = textOf(ticket?.queuedReason, '并发槽位已满，等槽位释放自动补派')
      return boundText(`已延后补派：${why}。插件会自动补派，无需你决定；${suffix}`, MAX_NOTICE_CHARS)
    }
    default:
      return boundText(`工单更新：${kind}。${suffix}`, MAX_NOTICE_CHARS)
  }
}

/**
 * 构造一条可交给 `agent.inject/steer/followup` 的 user 角色 message。
 *
 * 早期版本b R1：source 增加结构化 provenance
 * `superagent={plugin:'superagent',chainId?,ticketId,kind:'notice'}`——宿主 v4 对 user 消息 source
 * 只校验 `kind` 非空且 ≠ 'plugin'，额外字段原样保留（`dsh-session-format-v3-to-v4/src/message-sources.ts:7-12`）；
 * 既有扁平 `ticketId/noticeKind` 字段保留（向后兼容，未消费方零变化）。
 * @param {{ id: string, text: string, kind: string, ticketId: string, chainId?: string, summary?: string, aliasKind?: string }} input
 * @returns {object}
 */
export function buildNotifyMessage(input) {
  // 注入来源标记：工单结果/失败/待裁通知＝子agent反馈转述（标记计入总长上限 ⇒ 先标记再截断）。
  const text = boundText(ensureInjectionMark(input.text, 'subagent'), MAX_NOTICE_CHARS)
  const source = {
    kind: 'plugin:dsh-superagent',
    form: 'notice',
    noticeKind: input.kind,
    ticketId: input.ticketId,
    summary: boundText(`${input.kind}: ${textOf(input.summary, text)}`, SUMMARY_MAX_CHARS),
    superagent: buildInjectionProvenanceSource({ chainId: input.chainId, ticketId: input.ticketId, kind: 'notice' }),
  }
  // 早期版本：别名来源保留（证据可追溯原始 kind='interrupted'），不改变投递语义。
  if (typeof input.aliasKind === 'string' && input.aliasKind !== '' && input.aliasKind !== input.kind) source.noticeKindAlias = input.aliasKind
  return {
    id: input.id,
    role: 'user',
    content: [{ type: 'text', text }],
    source,
  }
}

/**
 * 创建一个通知器（可注入 clock/agents，便于单测）。
 * @param {{ now?: () => number, agents?: () => any, options?: Partial<typeof DEFAULT_NOTIFY_OPTIONS> }} [deps]
 * @returns {{ notify: (ctx: any, payload: any) => Promise<object>, notifyTicket: (ctx: any, kind: string, ticket: any, extra?: any) => Promise<object>, reset: () => void, lastDeliveries: Map<string, number> }}
 */
export function createNotifier(deps = {}) {
  const options = { ...DEFAULT_NOTIFY_OPTIONS, ...(typeof deps.options === 'object' && deps.options !== null ? deps.options : {}) }
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  /** `${ticketId}:${kind}` -> 最近一次投递时间（ms）。 */
  const lastDeliveries = new Map()
  const agentsOf =
    typeof deps.agents === 'function'
      ? deps.agents
      : (ctx) => {
          try {
            return ctx?.get?.('agents')
          } catch {
            return undefined
          }
        }

  /** 去重窗口内已投递过 ⇒ true。 */
  function deduped(ticketId, kind) {
    const at = lastDeliveries.get(`${ticketId}:${kind}`)
    if (typeof at !== 'number') return false
    return now() - at < options.dedupeWindowMs
  }

  /** 清理过期去重记录（防止长跑会话内存增长）。 */
  function prune() {
    if (lastDeliveries.size <= 256) return
    const cutoff = now() - options.dedupeWindowMs
    for (const [key, at] of lastDeliveries) if (at < cutoff) lastDeliveries.delete(key)
  }

  /** 找到目标 agent；不存在/已关闭 ⇒ undefined（丢弃语义）。 */
  function findAgent(ctx, sessionId) {
    const agents = agentsOf(ctx)
    if (agents === undefined || agents === null || typeof agents.get !== 'function') return { error: 'no-agents-service' }
    try {
      const agent = agents.get(sessionId)
      if (agent === undefined || agent === null) return { error: 'session-missing' }
      return { agent }
    } catch {
      return { error: 'session-missing' }
    }
  }

  /**
   * 发一条通知（不抛）。
   * @param {any} ctx
   * @param {{ originSessionId?: string, kind?: string, ticketId?: string, text?: string, ticket?: any, mode?: 'inject'|'steer'|'followup', messageId?: string }} payload
   */
  async function notify(ctx, payload = {}) {
    try {
      const rawKind = payload?.kind
      // 早期版本：interrupted 等内部语义 kind 经别名归一后再走白名单（不丢通知）。
      const kind = normalizeNoticeKind(rawKind)
      const aliasKind = typeof rawKind === 'string' && rawKind !== '' && rawKind !== kind ? rawKind : undefined
      if (kind === undefined) {
        return { ok: false, delivered: false, reason: 'invalid-kind', code: 'superagent/notify-invalid-kind', kind: typeof rawKind === 'string' ? rawKind : null }
      }
      const originSessionId = textOf(payload?.originSessionId, textOf(payload?.ticket?.originSessionId, ''))
      if (originSessionId === '') {
        return { ok: true, delivered: false, reason: 'session-missing' }
      }
      const ticketId = textOf(payload?.ticketId, textOf(payload?.ticket?.id, 'unknown'))
      // 早期版本b R1：通知若来自链内工单则带上链号（结构化 provenance 用；
      // 缺链号 ⇒ 解析侧 fail-closed 为 resolved:false，不影响投递语义）。
      const chainId = textOf(payload?.chainId, textOf(payload?.ticket?.chainId, ''))
      const rawText = textOf(payload?.text, '') || buildNotice(kind, payload?.ticket ?? { id: ticketId })
      const text = boundText(rawText, options.maxChars)
      if (deduped(ticketId, kind)) {
        return { ok: true, delivered: false, reason: 'deduped', ticketId, kind }
      }
      const found = findAgent(ctx, originSessionId)
      if (found.error !== undefined) {
        return { ok: true, delivered: false, reason: found.error, ticketId, kind }
      }
      const agent = found.agent
      const mode = payload?.mode ?? options.mode
      const invoke = mode === 'steer' && typeof agent.steer === 'function' ? agent.steer.bind(agent) : typeof agent.inject === 'function' ? agent.inject.bind(agent) : undefined
      if (invoke === undefined) {
        return { ok: true, delivered: false, reason: 'no-messaging-method', ticketId, kind }
      }
      const at = now()
      const messageId = textOf(payload?.messageId, `superagent:${ticketId}:${kind}:${Math.floor(at / options.dedupeWindowMs)}`)
      const message = buildNotifyMessage({ id: messageId, text, kind, ticketId, chainId, summary: textOf(payload?.ticket?.result?.summary, text), aliasKind })
      await invoke(message)
      lastDeliveries.set(`${ticketId}:${kind}`, at)
      prune()
      return { ok: true, delivered: true, reason: 'delivered', ticketId, kind, ...(aliasKind === undefined ? {} : { kindAlias: aliasKind }), messageId, chars: text.length, mode }
    } catch (error) {
      return {
        ok: false,
        delivered: false,
        reason: 'inject-failed',
        code: 'superagent/notify-failed',
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }

  /**
   * 便捷入口：从工单字段构造文本后发送。
   *
   * 早期版本 F13-R2 attempt2：**状态类通知**
   * （`queued`/`deferred`，见 `STATUS_NOTICE_KINDS`）允许调用方以 `extra.text` 提供自定义正文并**优先采用**；
   * 旧实现一律 `buildNotice(normalized, ticket)` 覆盖 `extra.text` ⇒ 状态类自定义正文在真实送达（inject）时被丢弃
   * （仅冷回退 :185 用到 extra.text）。
   * 四类说话（result/needs_you/failed/stopped）仍保持模板语义不变（共享面回归面最小化：既有自定义 text
   * 调用点的送达文案零变化；状态类模板本身不含「需要你决定」）。
   */
  async function notifyTicket(ctx, kind, ticket, extra = {}) {
    // 早期版本：别名 kind 用适配后的构建器文本（interrupted ⇒ needs_you 的兜底文本，
    // 真实调用方通常已显式传 text，见 restart-recovery）。
    const normalized = normalizeNoticeKind(kind) ?? kind
    const customStatusText = STATUS_NOTICE_KINDS.includes(normalized) ? textOf(extra?.text) : ''
    const text = customStatusText !== '' ? customStatusText : buildNotice(normalized, ticket)
    // 早期版本b R1：链内工单 ⇒ 结构化 provenance 带 chainId/ticketId。
    return notify(ctx, { ...extra, originSessionId: ticket?.originSessionId, kind, ticketId: ticket?.id, chainId: textOf(ticket?.chainId, ''), ticket, text })
  }

  /**
   * R0/X2（2026-12-02）：**无票告知**（系统事实提示：如「链清理期压缩失败」）。
   *
   * 与 `notifyTicket` 的区别只有三点（⛔ 不改既有 `notifyTicket`/`notify` 语义）：
   *  1) 正文**必须**由调用方给定（`extra.text`；空 ⇒ `no-text` 拒绝，⛔ 回落到 `buildNotice` 模板——
   *     模板需要 ticket 的 id/title，无票套模板会产出「工单 未知工单」假票）；
   *  2) 目标会话只从 `extra.originSessionId` 取（⛔ 不伪造 ticket）；
   *  3) `ticketId` 由调用方给定稳定键（去重窗口 / 消息 id 用），不是工单号。
   *
   * kind 仍受 `normalizeNoticeKind` 白名单约束（`NOTICE_KINDS` + `STATUS_NOTICE_KINDS`），
   * 白名单外 ⇒ 底层 `notify` 如实返回 `invalid-kind`（⛔ 本层不扩白名单）。
   * ⛔ 不写 state / ⛔ 不走 needs_you 合并窗（合并窗语义是「待裁项」，无票事实提示不进去）。
   * @param {any} ctx
   * @param {string} kind
   * @param {{originSessionId?:string, ticketId?:string, text?:string, chainId?:string, mode?:string, messageId?:string}} [extra]
   * @returns {Promise<object>}
   */
  async function notifyUnticketed(ctx, kind, extra = {}) {
    const e = extra !== null && typeof extra === 'object' && !Array.isArray(extra) ? extra : {}
    const text = textOf(e.text)
    if (text === '') return { ok: false, delivered: false, reason: 'no-text', code: 'superagent/notify-no-text' }
    return notify(ctx, {
      ...e,
      originSessionId: textOf(e.originSessionId),
      kind,
      ticketId: textOf(e.ticketId, 'unticketed'),
      chainId: textOf(e.chainId, ''),
      text,
    })
  }

  return { notify, notifyTicket, notifyUnticketed, reset: () => lastDeliveries.clear(), lastDeliveries, options }
}

/** 每个 Host ctx 一个默认通知器（去重状态随插件生命周期）。 */
const defaultNotifiers = new WeakMap()

/**
 * 取（或创建）该 ctx 的默认通知器。
 * @param {any} ctx
 * @param {object} [options]
 */
function notifierFor(ctx, options) {
  const key = ctx !== null && typeof ctx === 'object' ? ctx : defaultNotifiers
  let notifier = defaultNotifiers.get(key)
  if (notifier === undefined || options !== undefined) {
    notifier = createNotifier({ options })
    defaultNotifiers.set(key, notifier)
  }
  return notifier
}

/**
 * 模块级便捷入口（Lead/其他 host 模块调用）：发一条通知，永不抛。
 * 注意：生产 needs_you 合并层（`host/needs-you-merge.js`）用本函数发**合并待裁项**（自定义 text）；
 * 单票路径仍走 {@link notifyTicket}（模板/去重语义不变）。
 * @param {any} ctx
 * @param {object} payload 见 createNotifier().notify
 */
export async function notify(ctx, payload) {
  return notifierFor(ctx).notify(ctx, payload)
}

/**
 * 模块级便捷入口：按工单发四类通知之一。
 * @param {any} ctx
 * @param {string} kind
 * @param {any} ticket
 * @param {object} [extra]
 */
export async function notifyTicket(ctx, kind, ticket, extra) {
  return notifierFor(ctx).notifyTicket(ctx, kind, ticket, extra)
}

/**
 * 模块级便捷入口：**无票告知**（R0/X2；见 `createNotifier().notifyUnticketed`）。
 * 生产唯一用途 = 链终态「链清理期压缩失败」告知（`flow-core.js#cleanupManagerChain`）；
 * 同一 ctx 与 needs_you 合并层共用默认通知器 ⇒ 去重窗口（同 ticketId+kind）与 `notifyTicket` 同源。
 * @param {any} ctx
 * @param {string} kind
 * @param {object} [extra]
 */
export async function notifyUnticketed(ctx, kind, extra) {
  return notifierFor(ctx).notifyUnticketed(ctx, kind, extra)
}

// ---------------------------------------------------------------------------
// R0/X2（2026-12-02）：**链清理期压缩失败** —— 无票 `result` 告知的文本/幂等键**单一来源**。
//
// 用途（用户原话「1：压缩失败注入提示你。」）：链终态清理时，若链账本里记的是一次**真失败**
// （`chainCleanupCompressionIsRecordedFailure`；`$ref` 幻影行不算），给 lead 推**一条**可操作告知：
//  - kind=`result`（`NOTICE_KINDS` 既有值；⛔ 不新造 `info`/`attention`）；
//  - **不用 needs_you**：压缩失败不是「要你决定」的事（`buildNotice('needs_you')` 会弹「需要你决定」，
//    属用户 2026-12 明令退掉的假待决口径）；「需要你（处理）」的语义由 result 告知本身承载；
//  - **不伪造 ticket**：走 {@link notifyUnticketed} 承载，`ticketId` = 稳定幂等键（非工单号）；
//  - 平台「看板可见」：若该链**没有**可用 origin 会话（无票告知无处投递）⇒ 退化为工作区看板 info 行
//    （`.superagent/notices.json`；`needsAttentionOf(...).notices` 源，kind='info'）。
// ---------------------------------------------------------------------------

/** 链清理期压缩失败告知的幂等键前缀（同链同失败只告知一次；去重窗口 / 消息 id 用）。 */
export const CHAIN_CLEANUP_COMPRESSION_NOTICE_KEY_PREFIX = 'chain-cleanup-compression-failed'

/**
 * 无票压缩失败告知的稳定幂等键（**不含时间**：同一失败重复清理 ⇒ 同一键 ⇒ 不重复刷屏）。
 * @param {string} chainId
 * @param {{error?:{code?:string}, at?:string}} [compression]
 * @returns {string} 空链号 ⇒ `''`（调用方不推）
 */
export function chainCleanupCompressionNoticeIdOf(chainId, compression) {
  const id = typeof chainId === 'string' ? chainId.trim() : ''
  if (id === '') return ''
  const at = compression !== null && typeof compression === 'object' && typeof compression.at === 'string' ? compression.at.trim() : ''
  return `${CHAIN_CLEANUP_COMPRESSION_NOTICE_KEY_PREFIX}:${id}${at === '' ? '' : `:${at}`}`
}

/**
 * 无票压缩失败告知正文（**纯事实 + 只读指针**，≤{@link MAX_NOTICE_CHARS} 字）。
 * ⛔ 不含自动动作承诺（⛔ 不自动重试/不切引擎）。
 * @param {{chainId?:string, compression?:object, counts?:{failedCount?:number}, chainStatus?:string}} input
 * @returns {string} 无法构成（无链号）⇒ `''`
 */
export function buildChainCleanupCompressionNoticeText(input = {}) {
  try {
    const i = input !== null && typeof input === 'object' ? input : {}
    const chainId = textOf(i.chainId)
    if (chainId === '') return ''
    const compression = i.compression !== null && typeof i.compression === 'object' ? i.compression : {}
    const code = textOf(compression.error?.code, 'compaction-failed')
    const at = textOf(compression.at)
    const failedCount = Number.isInteger(i.counts?.failedCount) && i.counts.failedCount > 0 ? i.counts.failedCount : 1
    const status = textOf(i.chainStatus)
    const parts = [
      `需要你（处理）：链清理期压缩失败｜链 ${chainId}${status === '' ? '' : `（终态 ${status}）`}`,
      `错误码 ${code.length > 80 ? `${code.slice(0, 79)}…` : code}`,
      ...(at === '' ? [] : [`于 ${at}`]),
      `同类失败累计 ${failedCount} 条（$ref 幻影行不计）`,
      '只读提示：⛔ 不自动重试/不切引擎',
      '详情 `superagent_compression_status({compact:false})` 的 `compressionAnomaly`',
    ]
    return boundText(parts.join('；') + `。${BOARD_HINT}`, MAX_NOTICE_CHARS)
  } catch {
    return ''
  }
}
