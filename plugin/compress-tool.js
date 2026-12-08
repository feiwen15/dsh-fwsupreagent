/**
 * compress-tool.js — M5-W3：模型可主动触发的压缩工具（注册在 preset 的隔离压缩域内）。
 *
 * 挂载位置：新工具组 `fwsuperagent`（见 `plugin/cordis.patch.yml` 插入的 preset 声明：
 * id/name = fwsuperagent）里的 `compaction` 隔离组
 * （isolate: {compaction:true, toolResultPruner:true}）——只有这个域的插件能拿到该会话的
 * `ctx.compaction` 引擎（compaction-basic）。
 * 注意：早期 用户指示不再覆盖随发行版交付的 `preset-standard`；本工具只在 fwsuperagent 里出现。
 *
 * 语义：
 *  - 工具调用发生在回合中，而宿主 `compactNow()` 要求空闲接纳；因此工具**先排队**，
 * 等 agent/status 变为 idle（或 turn/end 后）再执行压缩；
 *  - 压缩完成后把结果注入本会话（user-role 通知），模型/用户下一轮就能看到；
 *  - 全部 try/catch，不打断会话；诊断日志默认关闭（仅 `DSH_SUPERAGENT_DIAG_DIR` 指向目录时写）。
 *
 * 零 `@deepseek-ai/*` import。
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readState, withState } from './host/storage.js'
// 早期版本 / 0.6.35 Ring4：子会话 SessionStore 限制分类 + fallback 保留最近 N/归档/状态。
import {
  applyCompressionFallbackRetention,
  classifyCompressionAttempt,
  COMPRESSION_COUNTER_CLASSES,
  COMPRESSION_FALLBACK_DIR as FALLBACK_DIR,
  COMPRESSION_SUBAGENT_UNSUPPORTED_CODE,
  DEFAULT_COMPRESSION_FALLBACK_KEEP,
  isSessionStoreUnavailable,
} from './host/compression-observability.js'
// 早期版本 / 0.6.35 Ring4：子会话请求记 delegatedTo:lead（不期待子会话成功；根会话执行）。
import { COMPRESSION_DELEGATION_REASON } from './host/compression-delegation.js'
// 注入来源标记：压缩提示由插件代码生成 ⇒ `[代码自动注入]`。
import { ensureInjectionMark } from './host/injection-source.js'
// 早期版本 R2：M5 force 优先（历史）。早期版本 M 环去排队后：本工具**立即执行**——
// 手动/里程碑调用直接调 preset realm 引擎 `forceLocalCut`（无 pending/无 force 队列消费），忙即返回 busy。
import { workspaceOf as bridgeWorkspaceOf } from './host/m5-compaction-bridge.js'
// 早期版本 M 环：里程碑压缩结果写回幂等账本（去重入账/防重注入）。
import { markMilestoneResult } from './host/milestone-compression.js'
import { DEFAULT_ARCHIVE_DIR, SUPERAGENT_DIR } from './host/workspace-root.js'
// 早期版本 M 环 [attempt2 审阅 B3/K8]：压缩完成摘要行需要链报告指针（`<archiveDir>/<chain>.md`）。
import { readArchiveSettings } from './host/archive-store.js'
// F11/R1：`action:"decompress"` **只读**从本会话
// append-only 日志恢复被折叠原文（复用 context-export 的定位/解码；不压缩、不写账本/state）。
import { decompressCompactionLog } from './host/context-decompress.js'
// F11/R2：`action:"search"` **只读**检索压缩块摘要 +
// 被遮蔽原文（复用 context-export 定位/解码 + context-decompress 块账本/事件渲染；不压缩、不写账本/state）。
import { searchContextFromSession } from './host/context-search.js'
// F11/R3：`verifiedReadings`（已核实清单）单一来源——
// 压缩卡参数 / 执行者报告（ticket.result）/ 里程碑按链汇集；随既有 compaction 记录持久化
// （**字段只增不改**，⛔ schemaVersion bump），compression_status 只读回显（去重/有界；旧记录无字段 ⇒ 空清单）。
import {
  collectVerifiedReadingsFromTickets,
  mergeVerifiedReadings,
  normalizeVerifiedReadings,
  renderVerifiedReadingsSegment,
  verifiedReadingsOfRecord,
} from './host/verified-readings.js'
// F11/R5：`action:"cut"` 切完后的**只读现状卡**
// （`state.scopes` + 活跃链/当前票/cursor + ctx 文件链接；⛔ 预读正文、⛔ 写账本）。
import { buildCutStatusCard } from './host/cut-status-card.js'
// F11/R7：`action:"gen-ctx"` **手动生成 ctx 文件**——
// 复用 context-export 的解码/构建/渲染单源，只写 `.superagent/context/_manual/<label>.md`（不挂 scope）；
// 幂等（同内容 0 写）/ force 才覆盖 / 失败 fail-soft；⛔ 改 state、⛔ 改映射、⛔ 新工具。
// gen-ctx 由
// scope 模式改为无 scope 手动导出（label 模式；schema 删 scopeId/taskKey）；自动 ctx（F6）不受影响。
import { generateContextFile } from './host/context-gen-ctx.js'

/** 诊断日志文件名（仅在 `DSH_SUPERAGENT_DIAG_DIR` 指向目录时使用）。 */
const DIAG_LOG_NAME = 'compress-tool.log'
/** 诊断日志目录环境变量：未设置/为空 ⇒ 默认不写日志。 */
const DIAG_DIR_ENV = 'DSH_SUPERAGENT_DIAG_DIR'

/** 显式注入的诊断日志路径（空串 = 未注入；默认无）。 */
let LOG = ''

/**
 * 解析诊断日志路径（调用时解析，不缓存 env）：显式注入优先；否则 `DSH_SUPERAGENT_DIAG_DIR` 目录；
 * 都没有 ⇒ `null`（默认不写日志，不落本机绝对路径、也不落 os.tmpdir）。
 * @returns {string|null}
 */
function diagLogPath() {
  if (typeof LOG === 'string' && LOG !== '') return LOG
  const dir = typeof process.env[DIAG_DIR_ENV] === 'string' ? process.env[DIAG_DIR_ENV].trim() : ''
  return dir === '' ? null : join(dir, DIAG_LOG_NAME)
}

/** 注入压缩工具诊断日志路径（测试隔离用；优先级高于 env，产品默认不写日志）。 */
export function setCompressLogPath(path) {
  if (typeof path === 'string' && path !== '') LOG = path
}

function trace(line) {
  const path = diagLogPath()
  if (path === null) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* diagnostics only */
  }
}

function engineOf(ctx) {
  try {
    return typeof ctx.get === 'function' ? ctx.get('compaction') : undefined
  } catch {
    return undefined
  }
}

/**
 * 早期版本 / 0.6.35 Ring4：调用会话是否**子会话**（总管/执行者）——子会话结构上不可压缩。
 *
 * 真机会话 header 证据（`早期证据目录` 首行）：
 *   `{"type":"session",...,"parentSession":"session-…","origin":"subagent","delegationDepth":1,...}`
 * ⇒ 有 `parentSession` / `origin==='subagent'` / `delegationDepth>0` 任一即子会话。
 * 子会话**不再尝试 `compactNow`**（不再期待子会话成功）：工具直接记 `delegatedTo:lead` 并返回结构化
 * 「未执行」，由宿主侧 D1 注入 lead(root) 代压缩；⛔ 不伪造成功。
 *
 * @param {object|undefined} agent live Agent（`agent.session.header`）
 * @returns {{isSubagent:boolean, parentSession:string, origin:string, delegationDepth:number}}
 */
export function subagentCompressionVerdictOf(agent) {
  try {
    const header = agent?.session?.header
    const parentSession = typeof header?.parentSession === 'string' ? header.parentSession : ''
    const origin = typeof header?.origin === 'string' ? header.origin : ''
    const delegationDepth = Number.isFinite(header?.delegationDepth) ? header.delegationDepth : 0
    return {
      isSubagent: parentSession !== '' || origin === 'subagent' || delegationDepth > 0,
      parentSession,
      origin,
      delegationDepth,
    }
  } catch {
    return { isSubagent: false, parentSession: '', origin: '', delegationDepth: 0 }
  }
}

function deliver(agent, text) {
  try {
    const message = {
      id: `superagent:compress:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
      role: 'user',
      // 注入来源标记：压缩指令/提示＝代码自动注入（幂等不叠加）。
      content: [{ type: 'text', text: ensureInjectionMark(String(text ?? ''), 'code') }],
      source: { kind: 'plugin:dsh-superagent' },
    }
    if (agent && typeof agent.inject === 'function') agent.inject(message)
    else if (agent && typeof agent.followup === 'function') agent.followup(message)
    return true
  } catch (error) {
    trace(`deliver failed: ${String(error).slice(0, 160)}`)
    return false
  }
}

/**
 * 早期版本 [C·真机缺陷]：AbortSignal 兜底。
 *
 * 真机报错 `Cannot read properties of undefined (reading 'throwIfAborted')` 的根因：
 * 工具 execute 里 `exec?.signal` 在真实宿主调用中可能为 **undefined**，而宿主
 * `dsh-compaction-basic` 的 `compactNow(agent, signal, sourceCommandId)` 第一行就调用
 * `signal.throwIfAborted()`（src/index.ts:414）⇒ 裸 TypeError。
 * 这里统一兜底成真实 AbortSignal（新控制器），并兼容"类 signal 对象"。
 * @param {unknown} candidate
 * @returns {AbortSignal}
 */
export function ensureAbortSignal(candidate) {
  const isSignal = candidate !== null
    && typeof candidate === 'object'
    && typeof candidate.throwIfAborted === 'function'
    && typeof candidate.addEventListener === 'function'
    && typeof candidate.aborted === 'boolean'
  if (isSignal) return candidate
  const controller = new AbortController()
  try {
    if (candidate !== null && typeof candidate === 'object' && typeof candidate.addEventListener === 'function') {
      candidate.addEventListener('abort', () => {
        try { controller.abort(candidate.reason) } catch { /* ignore */ }
      })
      if (candidate.aborted === true) controller.abort()
    }
  } catch {
    /* ignore */
  }
  return controller.signal
}

/**
 * 结果摘要（JSON 安全；字段与 M5 交付一致）。
 *
 * 早期版本：白名单补 M5 实机返回字段并**存值**（此前只认 6 个旧字段，真机压缩成功后
 * `state.lastCompression.result` 只剩 `{kind,id}` 或空 ⇒ `superagent_compression_status` 看不到
 * compactionId/seqs/摘要）。新增：compactionId/sourceCommandId/startSeq/summarySeq/endSeq/
 * shadowedRange/shadowedSeqs/shadowedTokenCount/summary（字符串截断到 2000 字符）；未命中白名单
 * 时仍保留原结果键名列表（行为兼容）。
 */
export function summarizeCompactionResult(result) {
  try {
    if (result === null || result === undefined) return null
    if (typeof result === 'object') {
      const plain = {}
      const legacyKeys = ['compactedEvents', 'removedItems', 'replacedEvents', 'savedTokens', 'tokensSaved', 'kind', 'id']
      const m5Keys = ['compactionId', 'sourceCommandId', 'startSeq', 'summarySeq', 'endSeq', 'shadowedRange', 'shadowedSeqs', 'shadowedTokenCount']
      for (const key of [...legacyKeys, ...m5Keys]) {
        if (result[key] !== undefined) plain[key] = result[key]
      }
      if (typeof result.summary === 'string') plain.summary = result.summary.slice(0, 2000)
      else if (result.summary !== undefined && result.summary !== null && typeof result.summary === 'object') plain.summary = result.summary
      return Object.keys(plain).length > 0 ? plain : Object.keys(result).slice(0, 12)
    }
    return result
  } catch {
    return null
  }
}

/**
 * 早期版本 R2 B5：压缩结果 → **通知用**结构化摘要
 * `{compactionId,startSeq,endSeq,shadowed,confirmed}`；长字段带 `…`。
 *
 * ⛔ 不复用 `summarizeCompactionResult`（那是 state 落账白名单、保留数组等原值）；
 * 通知只取它需要的五个字段，避免把被切断的 JSON 片段注入会话（旧缺陷见计划 §5 批2 B5）。
 */
const COMPACTION_NOTICE_FIELD_MAX = 64
const COMPACTION_NOTICE_MESSAGE_MAX = 200

function clipNoticeText(value, max) {
  const text = typeof value === 'string' ? value : ''
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/**
 * @param {unknown} result 压缩结果（`outcome.result`）
 * @param {{confirmed?:boolean}} [options] 是否已确认成功（默认 false；成功路径传 true）
 * @returns {{compactionId:string|null, startSeq:number|null, endSeq:number|null, shadowed:number|null, confirmed:boolean}}
 */
export function summarizeCompactionNotice(result, options = {}) {
  const confirmed = options?.confirmed !== false
  const empty = { compactionId: null, startSeq: null, endSeq: null, shadowed: null, confirmed }
  try {
    if (result === null || result === undefined || typeof result !== 'object') return empty
    const summary = { ...empty }
    const id = typeof result.compactionId === 'string' ? result.compactionId.trim() : ''
    if (id !== '') summary.compactionId = clipNoticeText(id, COMPACTION_NOTICE_FIELD_MAX)
    if (Number.isInteger(result.startSeq)) summary.startSeq = result.startSeq
    if (Number.isInteger(result.endSeq)) summary.endSeq = result.endSeq
    if (Number.isInteger(result.shadowedTokenCount)) summary.shadowed = result.shadowedTokenCount
    else if (Array.isArray(result.shadowedSeqs)) summary.shadowed = result.shadowedSeqs.length
    else if (Number.isInteger(result.shadowedRange?.startSeq) && Number.isInteger(result.shadowedRange?.endSeq)) {
      summary.shadowed = result.shadowedRange.endSeq - result.shadowedRange.startSeq + 1
    }
    return summary
  } catch {
    return empty
  }
}

/** 通知里的「结果段」唯一格式（成功/未执行/失败三路同形）。 */
function compactionNoticeLineOf(summary) {
  const valueOf = (value) => (value === null || value === undefined ? '—' : String(value))
  return `compactionId=${valueOf(summary.compactionId)}｜startSeq=${valueOf(summary.startSeq)}｜endSeq=${valueOf(summary.endSeq)}｜shadowed=${valueOf(summary.shadowed)}｜confirmed=${summary.confirmed === true}`
}

/** K8 摘要行里的锚点卡片段最大字符数（一行注入，禁贴正文/禁递归）。 */
const K8_CARD_CHAR_MAX = 80

/**
 * 早期版本 M 环 [attempt2 审阅 B3/K8]：压缩完成后的**可观测摘要段**（四要素）——
 * ①已裁剪 ②链号 ③切 N tokens（X 块 / Y 段）④内容找回（会话日志可回捞 + 锚点卡 + 链报告指针）。
 * @param {object} [cut] {trigger, chainId, shadowedTokenCount, blocksCut, passes, cardText, reportPath}
 * @returns {string} 摘要段（无 cut 信息 ⇒ ''，旧文案逐字不变）
 */
export function buildCutRecoverySegmentOf(cut) {
  if (cut === null || typeof cut !== 'object') return ''
  const trigger = cut.trigger === 'manual' ? 'manual' : 'milestone'
  const chainId = typeof cut.chainId === 'string' ? cut.chainId.trim() : ''
  const chainText = chainId !== '' ? `链 ${chainId}` : (trigger === 'manual' ? 'manual（无链号）' : '—')
  const tokens = Number.isFinite(cut.shadowedTokenCount) ? String(Math.max(0, Math.round(cut.shadowedTokenCount))) : '?'
  const blocks = Number.isFinite(cut.blocksCut) ? String(Math.max(0, Math.round(cut.blocksCut))) : '?'
  const passes = Number.isFinite(cut.passes) ? String(Math.max(0, Math.round(cut.passes))) : '?'
  const card = typeof cut.cardText === 'string' ? cut.cardText.replace(/\s+/gu, ' ').trim() : ''
  const cardSegment = card === ''
    ? '｜锚点卡（见本会话锚点行）'
    : `｜锚点卡「${card.length > K8_CARD_CHAR_MAX ? `${card.slice(0, K8_CARD_CHAR_MAX - 1)}…` : card}」`
  const reportPath = typeof cut.reportPath === 'string' ? cut.reportPath.trim() : ''
  const reportSegment = reportPath === '' ? '' : `｜链报告→${reportPath}`
  return `已裁剪 ${chainText}：切掉 ${tokens} tokens（${blocks} 块 / ${passes} 段）；内容找回：会话日志可回捞（被折叠原文）${cardSegment}${reportSegment}。`
}

/**
 * 早期版本 R2 B5：压缩通知文案（纯函数；可单测）。
 * 早期版本 M 环 [attempt2 审阅 B3/K8]：成功路径带**已裁剪摘要段**（custom cut 传入时）。
 * @param {{kind?:'success'|'noop'|'unsupported'|'failure', reason?:string, result?:unknown,
 *   code?:string, message?:string, retryable?:boolean, pointerSuffix?:string,
 *   verifiedReadings?:string[],
 *   cut?:{trigger?:string, chainId?:string, shadowedTokenCount?:number, blocksCut?:number,
 *     passes?:number, cardText?:string, reportPath?:string}}} [input]
 *   F11/R3：`verifiedReadings` 仅成功路径追加一行「已验证清单」（空/缺省 ⇒ 旧文案逐字不变）。
 * @returns {string}
 */
export function buildCompactionNotice(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const kind = typeof i.kind === 'string' ? i.kind : 'success'
  const reason = typeof i.reason === 'string' && i.reason !== '' ? i.reason : 'model-request'
  const summary = summarizeCompactionNotice(i.result ?? null, { confirmed: kind === 'success' })
  const line = compactionNoticeLineOf(summary)
  const pointerSuffix = typeof i.pointerSuffix === 'string' ? i.pointerSuffix : ''
  if (kind === 'success') {
    // F11/R3：成功行追加「已验证清单」（有登记才出现；≤8 条/≤400 字符）。
    const readingsSegment = renderVerifiedReadingsSegment(i.verifiedReadings)
    // K8：manual/milestone 成功各注入一行（已裁剪/链号/切 N tokens（X 块/Y 段）/内容找回）。
    const cutSegment = buildCutRecoverySegmentOf(i.cut)
    if (cutSegment === '') return `【压缩完成】已手动压缩本会话上下文（reason=${reason}）。结果：${line}${readingsSegment}`
    return `【压缩完成】${cutSegment}（reason=${reason}）结果：${line}${readingsSegment}`
  }
  if (kind === 'noop') {
    return `【压缩未执行｜无可压缩区间】宿主 compactNow 返回空（没有可压缩区间/上下文未达压缩条件）；未写成功记录、不计成功数（⛔ 不伪造「压缩完成」）。结果：${line}；reason=${reason}`
  }
  if (kind === 'unsupported') {
    const code = typeof i.code === 'string' && i.code !== '' ? i.code : 'session-store-unavailable'
    return `【压缩未执行｜子会话限制】${code}：本会话无宿主 SessionStore（cannot append outside a SessionStore），压缩只能由秘书(root) 根会话执行；插件已记 delegatedTo:lead（不计 failure，⛔ 不要反复重试）${pointerSuffix}。结果：${line}`
  }
  const code = typeof i.code === 'string' && i.code !== '' ? i.code : 'unknown'
  const message = clipNoticeText(typeof i.message === 'string' ? i.message : '', COMPACTION_NOTICE_MESSAGE_MAX)
  const retryHint = i.retryable === true ? '可重试（本会话稍后再调一次即可）' : '不可重试（见 code/message）'
  return `【压缩失败】${code} ${message}（${retryHint}；已如实记录到 state.lastCompressionFailure${pointerSuffix}，链不阻断）。结果：${line}`
}

/**
 * F11/R5：`action:"cut"` 的**一行结果通知**
 * （成功/未切两路同形；≤~400 字符；⛔ 不贴正文/不贴现状卡全文——现状卡随工具结果返回）。
 * @param {{mode?:string, applied?:boolean, chainId?:string|null, compactionId?:string|null,
 *   cutBlocks?:number|null, cutTokens?:number|null, cardTokens?:number|null,
 *   code?:string, message?:string}} [input]
 * @returns {string}
 */
export function buildCutNotice(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const mode = i.mode === 'hard' ? 'hard' : 'milestone'
  const chain = typeof i.chainId === 'string' && i.chainId !== '' ? `链 ${i.chainId}` : '无链号'
  const num = (value) => (Number.isFinite(value) ? String(Math.max(0, Math.round(value))) : '?')
  if (i.applied === true) {
    const compaction = typeof i.compactionId === 'string' && i.compactionId !== '' ? `｜compactionId=${i.compactionId}` : ''
    return `【切完成｜mode=${mode}】${chain}：切掉 ${num(i.cutTokens)} tokens（${num(i.cutBlocks)} 块 / 1 张锚点卡，卡 ${num(i.cardTokens)} tok）${compaction}。内容找回：会话日志可回捞（action:"decompress"）+ 现状卡（scope/链/当前票/cursor/ctx 链接）随结果返回；⛔ 不排队。`
  }
  const code = typeof i.code === 'string' && i.code !== '' ? i.code : 'cut-not-applied'
  const message = clipNoticeText(typeof i.message === 'string' ? i.message : '', COMPACTION_NOTICE_MESSAGE_MAX)
  return `【切未执行｜mode=${mode}】${chain}：${code}${message === '' ? '' : ` ${message}`}（未标记内容原样保留/或当前无可切范围；⛔ 不伪造成功；已如实记录 state.lastCompressionFailure）。`
}

/**
 * 早期版本 R2 attempt2：压缩结果是否「未执行」——`ok:true` 但 result 为空
 *（宿主 compactNow 返回空 = 没有可压缩区间）。调用方据此如实告知「未执行」，
 * ⛔ 不写 lastCompressionSuccess/成功计数、不发「压缩完成」（attempt1 假成功修复的下游护栏）。
 * @param {{ok?:boolean, result?:unknown}} [outcome]
 * @returns {boolean}
 */
export function compactionOutcomeIsNoop(outcome) {
  return outcome?.ok === true && (outcome.result === null || outcome.result === undefined)
}

/**
 * 早期版本：
 * 压缩失败分类（可单测）。
 *
 * 真机证据（`_tmp/compress-tool.log` 08:15:46 / 08:47:35，0.6.27/0.6.28）：
 *   1) 第 1/2 次 form 尝试失败 = `ManualCompactionError: manual compaction requires an idle agent
 *      with no waking queued work` —— **真因是空闲窗口未到（有唤醒排队）**，不是代码 bug；
 *   2) 第 3 次 form 尝试 `compactNow(agent)` **丢了 signal**（宿主首行 `signal.throwIfAborted()`）
 *      ⇒ 裸 `TypeError: Cannot read properties of undefined (reading 'throwIfAborted')` **掩盖**了真因，
 * 也是 state.lastCompression 里被记录的假错误。
 * 修法：所有 form 都带真实 AbortSignal；busy 类错误**不换 form 重试**（同一条链上换参数不会变空闲），
 * 而是带 `retryable:true` 交给排队器退避重试；返回值保留每次 form 的 attempts 供如实记录。
 *
 * @param {unknown} error
 * @returns {{code:string, message:string, retryable:boolean}}
 */
export function classifyCompactionError(error) {
  const message = String(error?.message ?? error ?? '').slice(0, 300)
  const name = typeof error?.name === 'string' ? error.name : ''
  const code = typeof error?.code === 'string' ? error.code : ''
  const lowered = message.toLowerCase()
  // 早期版本 / 0.6.35 Ring4：宿主 SessionStore 结构限制（子会话）⇒ 不是压缩失败、不可重试，
  // 计 `unsupportedSubagent`（code=session-store-unavailable）；由 D1 转派 lead 根会话执行。
  if (code === COMPRESSION_SUBAGENT_UNSUPPORTED_CODE || isSessionStoreUnavailable({ code, message })) {
    return { code: COMPRESSION_SUBAGENT_UNSUPPORTED_CODE, message, retryable: false, unsupportedSubagent: true }
  }
  if (name === 'ManualCompactionError' || code === 'busy' || lowered.includes('busy') || lowered.includes('waking queued work') || lowered.includes('requires an idle agent') || lowered.includes('agent is running')) {
    return { code: 'compaction-busy', message, retryable: true }
  }
  if (lowered.includes('throwifaborted')) {
    // 只可能是我们自己传错参数（不应再出现；保留可诊断信息与重试）。
    return { code: 'compaction-signal-contract', message, retryable: true }
  }
  if (code === 'ETIMEOUT' || lowered.includes('timed out') || lowered.includes('exceeded')) {
    return { code: 'compaction-timeout', message, retryable: true }
  }
  return { code: 'compaction-failed', message, retryable: false }
}

/** 压缩调用 form（参数形态；全部带真实 AbortSignal —— 宿主 compactNow 首行 throwIfAborted）。 */
const COMPACT_FORMS = Object.freeze([
  { name: 'agent,signal,command', invoke: (engine, agent, signal, command) => engine.compactNow(agent, signal, command) },
  // 兼容旧签名：第二参仍是 signal（commandId 交宿主生成）；**绝不**再尝试 (agent) 单参形态。
  { name: 'agent,signal', invoke: (engine, agent, signal) => engine.compactNow(agent, signal) },
])

/**
 * 压缩调用（可单测）：始终传**真实 AbortSignal**（宿主契约要求），适配 3/2 参数形态。
 * busy 类错误不换 form（会浪费一次调用且掩盖真因），直接返回 retryable。
 * @returns {Promise<{ok:boolean, result?:unknown, code?:string, message?:string,
 *   retryable?:boolean, attempts?:Array<{form:string, code:string, message:string}>}>}
 */
export async function compactNowWithEngine({ engine, agent, signal, commandId } = {}) {
  if (engine === undefined || engine === null) return { ok: false, code: 'compaction-unavailable', message: 'compaction service unavailable', retryable: false, attempts: [] }
  if (typeof engine.compactNow !== 'function') return { ok: false, code: 'compact-now-missing', message: 'compactNow is not a function', retryable: false, attempts: [] }
  const safeSignal = ensureAbortSignal(signal)
  const command = typeof commandId === 'string' && commandId !== '' ? commandId : `superagent-${Date.now()}`
  const attempts = []
  for (const form of COMPACT_FORMS) {
    try {
      const result = await form.invoke(engine, agent, safeSignal, command)
      return { ok: true, result: summarizeCompactionResult(result), attempts }
    } catch (error) {
      const classified = classifyCompactionError(error)
      attempts.push({ form: form.name, code: classified.code, message: classified.message })
      trace(`compact form attempt failed (${form.name}): ${classified.code} ${String(error).slice(0, 200)}`)
      if (classified.retryable === true) {
        // busy/timeout 与参数形态无关 ⇒ 继续换 form 无意义，如实返回（由排队器退避重试）。
        return { ok: false, code: classified.code, message: classified.message, retryable: true, attempts }
      }
      if (classified.unsupportedSubagent === true) {
        // 早期版本 Ring4 D2：SessionStore 结构限制与 form/重试无关 ⇒ 不再换 form（不浪费调用），
        // 直接返回 `unsupportedSubagent`，由落账层计「子会话：待 lead 代压缩」而非 failure。
        return { ok: false, code: classified.code, message: classified.message, retryable: false, unsupportedSubagent: true, attempts }
      }
    }
  }
  const last = attempts[attempts.length - 1]
  return { ok: false, code: last?.code ?? 'compaction-failed', message: last?.message ?? 'compaction failed', retryable: last?.code === 'compaction-busy', attempts }
}

/**
 * 早期版本：成功/失败记录分离的纯合并器（可单测；不写盘）。
 *
 * `state.lastCompression` 只表示**最近一次尝试**（兼容旧读者）；`lastCompressionSuccess` 只在成功时更新
 * （失败**不覆盖**成功样本 ⇒ compression_status 永远能看到"最近成功"与"最近失败"两条事实）。
 *
 * @param {{lastCompression?:object,lastCompressionSuccess?:object,lastCompressionFailure?:object,
 *   compressionCounters?:object}} previous state 中的旧字段
 * @param {object} outcome compactNowWithEngine 的返回值
 * @param {{at?:string, reason?:string, sessionId?:string, attemptsMade?:number,
 *   pointer?:string, verifiedReadings?:string[]}} [meta]
 * 早期版本 Ring2 ⑦：`pointer` 仅失败记录写入（外置降级文件路径；成功路径不写 pointer，不覆盖旧失败记录）。
 *   F11/R3：`verifiedReadings` 仅成功记录写入（去重/有界；未带新清单 ⇒ 沿用上次成功清单），
 * 失败记录不带该字段（⛔ 不伪造）；旧读者忽略新字段，旧字段语义逐字不变。
 * @returns {{lastCompression:object, lastCompressionSuccess:object|null, lastCompressionFailure:object|null,
 *   compressionCounters:object}}
 */
export function mergeCompressionRecord(previous, outcome, meta = {}) {
  const prior = previous !== null && typeof previous === 'object' ? previous : {}
  const at = typeof meta.at === 'string' && meta.at !== '' ? meta.at : new Date().toISOString()
  const ok = outcome?.ok === true
  // 早期版本 / 0.6.35 Ring4：子会话 SessionStore 结构限制 = `unsupportedSubagent`
  // （不是压缩失败）⇒ 单独计数、不计入 failure/consecutiveFailures，并记 delegatedTo:lead。
  const unsupportedSubagent = ok !== true && (outcome?.unsupportedSubagent === true || isSessionStoreUnavailable(outcome))
  // 早期版本 Ring2 ⑦：失败记录的**外置降级指针**（成功记录不带 pointer；不伪造成功）。
  const pointer = typeof meta.pointer === 'string' && meta.pointer.trim() !== '' ? meta.pointer.trim() : ''
  // F11/R3：已核实清单随**成功**锚点记录持久化（只增字段）：
  //  - 本次带新清单 ⇒ 新清单 + 上次成功清单（去重/≤20，先到先留）；
  //  - 本次未带 ⇒ 沿用上次成功清单（压缩锚点不丢已核实事实）；
  //  - 失败 ⇒ 不写该字段（失败不是锚点，⛔ 不伪造）。
  const priorSuccess = prior.lastCompressionSuccess !== null && typeof prior.lastCompressionSuccess === 'object' ? prior.lastCompressionSuccess : null
  const verifiedReadings = ok === true
    ? mergeVerifiedReadings(meta.verifiedReadings, verifiedReadingsOfRecord(priorSuccess)).items
    : []
  const record = {
    at,
    ok,
    code: ok ? null : (outcome?.code ?? 'compaction-failed'),
    message: ok ? null : String(outcome?.message ?? '').slice(0, 500),
    result: ok ? (outcome?.result ?? null) : null,
    reason: typeof meta.reason === 'string' ? meta.reason : null,
    sessionId: typeof meta.sessionId === 'string' && meta.sessionId !== '' ? meta.sessionId : 'unknown',
    // 早期版本：如实记录尝试明细（几次 form / 是否可重试），失败不再是"裸 TypeError"。
    attemptsMade: Number.isFinite(meta.attemptsMade) ? meta.attemptsMade : (Array.isArray(outcome?.attempts) ? outcome.attempts.length : 0),
    retryable: ok ? null : outcome?.retryable === true,
    attempts: Array.isArray(outcome?.attempts) ? outcome.attempts.map((row) => ({ form: row.form, code: row.code, message: String(row.message ?? '').slice(0, 200) })) : [],
    ...(verifiedReadings.length > 0 ? { verifiedReadings } : {}),
    ...(ok || pointer === '' ? {} : { pointer }),
    ...(unsupportedSubagent ? { unsupportedSubagent: true, delegatedTo: 'lead', reason: COMPRESSION_DELEGATION_REASON } : {}),
  }
  const priorCounters = prior.compressionCounters !== null && typeof prior.compressionCounters === 'object' ? prior.compressionCounters : {}
  const priorConsecutive = Number.isFinite(priorCounters.consecutiveFailures) ? priorCounters.consecutiveFailures : 0
  const counters = {
    success: (Number.isFinite(priorCounters.success) ? priorCounters.success : 0) + (ok ? 1 : 0),
    // D2：只有**真实失败**才进 failure/consecutiveFailures；SessionStore 结构限制不进。
    failure: (Number.isFinite(priorCounters.failure) ? priorCounters.failure : 0) + (ok || unsupportedSubagent ? 0 : 1),
    consecutiveFailures: ok ? 0 : (unsupportedSubagent ? priorConsecutive : priorConsecutive + 1),
    unsupportedSubagent: (Number.isFinite(priorCounters.unsupportedSubagent) ? priorCounters.unsupportedSubagent : 0) + (unsupportedSubagent ? 1 : 0),
    lastSuccessAt: ok ? at : (typeof priorCounters.lastSuccessAt === 'string' ? priorCounters.lastSuccessAt : null),
    lastFailureAt: (ok || unsupportedSubagent) ? (typeof priorCounters.lastFailureAt === 'string' ? priorCounters.lastFailureAt : null) : at,
    lastUnsupportedAt: unsupportedSubagent ? at : (typeof priorCounters.lastUnsupportedAt === 'string' ? priorCounters.lastUnsupportedAt : null),
  }
  return {
    lastCompression: record,
    lastCompressionSuccess: ok
      ? record
      : (prior.lastCompressionSuccess !== null && typeof prior.lastCompressionSuccess === 'object' ? prior.lastCompressionSuccess : null),
    lastCompressionFailure: ok
      ? (prior.lastCompressionFailure !== null && typeof prior.lastCompressionFailure === 'object' ? prior.lastCompressionFailure : null)
      : record,
    compressionCounters: counters,
  }
}

// ===========================================================================
// dev98 T2：per-session 压缩账本（`state.compressionBySession`，**只增**字段）
//
// 用户诉求：「同一工作区多个秘书会话，根本不知道这是哪个会话的上下文分布」。
// `state.lastCompression*` 是工作区单槽（后来者覆盖前者）⇒ 只增 per-session 小账本，
// 面板 breakdown / `superagent_compression_status.sessions[]` 由此做会话归属。
//
// 口径（只增、不伪造、控体积）：
//  - 每会话一行，**只存小字段**（不存 result 全量/摘要/attempts）；
//  - cap 20（按 updatedAt 降序，同 updatedAt 按 sessionId 字典序稳定淘汰最旧）；
//  - `sessionId` 空/`'unknown'` ⇒ 不写（changed:false，⛔ 不伪造会话）；
//  - 旧 state 无该键/坏形状 ⇒ 从空对象起步；⛔ 不覆盖不相关字段、不 bump schemaVersion；
//  - 纯函数（不写盘、不抛；坏输入忽略）。
// ===========================================================================

/** per-session 账本 cap（只保留最近写过的 N 个会话）。 */
export const COMPRESSION_BY_SESSION_CAP = 20

/**
 * 合并一次压缩结果为 per-session 账本（纯函数；同事务落账用）。
 * @param {object|null|undefined} previous state.compressionBySession 旧值（缺失/坏形状 ⇒ 空对象起步）
 * @param {{sessionId?:string, record?:object|null, successRecord?:object|null, failureRecord?:object|null, at?:string}} [options]
 *   `record` = 本次落账的 `lastCompression` 记录（ok/code/reason/result 由此取；`successRecord`/`failureRecord`
 *   仅作口径标注入参，行内 lastSuccessAt/lastFailureAt 由本次 ok + 旧行沿用推导，⛔ 不伪造）。
 * @returns {{changed:boolean, map:object}} `changed:true` ⇒ 调用方写回 state
 */
export function mergeCompressionBySession(previous, options = {}) {
  const priorMap = isObjectLike(previous) ? previous : {}
  const opts = isObjectLike(options) ? options : {}
  const sessionId = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : ''
  // ⛔ 空/未知会话不写（'unknown' 是旧记录的缺省占位，不是真实会话 id —— 不伪造归属）。
  if (sessionId === '' || sessionId === 'unknown') return { changed: false, map: { ...priorMap } }
  const record = isObjectLike(opts.record) ? opts.record : null
  if (record === null) return { changed: false, map: { ...priorMap } }
  const at = typeof opts.at === 'string' && opts.at !== '' ? opts.at : new Date().toISOString()
  const priorRow = isObjectLike(priorMap[sessionId]) ? priorMap[sessionId] : {}
  const result = isObjectLike(record.result) ? record.result : {}
  const ok = record.ok === true
  const row = {
    sessionId,
    at,
    ok,
    code: ok ? null : (typeof record.code === 'string' && record.code !== '' ? record.code : 'compaction-failed'),
    reason: typeof record.reason === 'string' && record.reason !== '' ? record.reason : null,
    kind: typeof result.kind === 'string' && result.kind !== '' ? result.kind : null,
    compactionId: typeof result.compactionId === 'string' && result.compactionId !== '' ? result.compactionId : null,
    shadowedTokenCount: Number.isFinite(result.shadowedTokenCount) ? result.shadowedTokenCount : null,
    // 成功/失败时间分别沿用：本次 ok ⇒ lastSuccessAt=at（失败时间沿用旧值），反之亦然。
    lastSuccessAt: ok
      ? at
      : (typeof priorRow.lastSuccessAt === 'string' && priorRow.lastSuccessAt !== '' ? priorRow.lastSuccessAt : null),
    lastFailureAt: ok
      ? (typeof priorRow.lastFailureAt === 'string' && priorRow.lastFailureAt !== '' ? priorRow.lastFailureAt : null)
      : at,
    updatedAt: at,
  }
  const next = { ...priorMap, [sessionId]: row }
  // cap：按 updatedAt 降序保留最新 20（同 updatedAt 按 sessionId 字典序，稳定可判）。
  const entries = Object.entries(next).filter(([, value]) => isObjectLike(value))
  entries.sort((a, b) => {
    const atA = typeof a[1].updatedAt === 'string' ? a[1].updatedAt : ''
    const atB = typeof b[1].updatedAt === 'string' ? b[1].updatedAt : ''
    if (atA !== atB) return atA < atB ? 1 : -1
    return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0)
  })
  const map = {}
  for (const [key, value] of entries.slice(0, COMPRESSION_BY_SESSION_CAP)) map[key] = value
  return { changed: true, map }
}

// ===========================================================================
// 早期版本 / 0.6.33 Ring2 ⑦：子会话/总管会话压缩失败降级
//
// 真机事实（`state.lastCompressionFailure` + `_tmp/compress-tool.log` 14:17/15:06/15:31）：
//   code=compaction-failed / message=`session "<id>" cannot append outside a SessionStore` /
//   retryable=false / attemptsMade=1–5。这是**宿主 session-store 限制**（详见
//   `早期证据目录`；宿主证据 dsh-session `publicationEntry()`：
//   `attachments.get(this)===null ⇒ throw "cannot append outside a SessionStore"`），插件侧不可修。
//
// 降级（不写假成功）：
//  - 失败时 `ok` 保持 false、`lastCompressionSuccess` 不被覆盖（既有 早期版本语义不变）；
//  - 写外置摘要/指针 `<workspace>/.superagent/tmp/compress-fallback/<sessionId>.md`（sessionId/code/链票指针/
// 建议动作/宿主限制说明），失败 fail-soft（写不出也不抛、不阻断链）；
//  - `state.lastCompressionFailure.pointer` 增该文件路径（成功路径不写 pointer）；
//  - 装后由根会话/链总管控：新会话/新总管接手时读外置文件 + 链票指针（见文档）。
// ===========================================================================

/** 外置降级文件目录（相对 workspace；任务卡指定 `.superagent/tmp/compress-fallback/<sessionId>.md`；
 * 早期版本 Ring4 D3 起与 compression-observability 的保留策略同源，避免两处口径漂移）。 */
export const COMPRESSION_FALLBACK_DIR = FALLBACK_DIR
/** 压缩失败降级指针在 state 里所属字段（文档/建议动作用）。 */
export const COMPRESSION_FAILURE_FIELD = 'lastCompressionFailure'

/** 安全文本（非字符串 ⇒ ''）。 */
function fallbackTextOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 普通对象判定（不用 JSON 形态）。 */
function isObjectLike(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** sessionId ⇒ 安全文件名（非法字符归一 `-`；空 ⇒ 'unknown'）。 */
function safeSessionFileName(sessionId) {
  const raw = fallbackTextOf(sessionId).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')
  return raw === '' ? 'unknown' : raw.slice(0, 120)
}

/** 外置降级文件路径（workspace 空 ⇒ ''；不创建目录）。 */
export function fallbackPointerPathOf(workspace, sessionId) {
  const base = fallbackTextOf(workspace)
  if (base === '') return ''
  return join(base, COMPRESSION_FALLBACK_DIR, `${safeSessionFileName(sessionId)}.md`)
}

/**
 * 链/票指针（只读；state 中引用该会话的账本位置）。用于外置摘要被根会话/新总管接手时定位上下文。
 * @param {object} state
 * @param {string} sessionId
 * @returns {string[]} 形如 `chains/C-xxx.managerSessionId` / `tickets/T-xxx.workerSessionId`
 */
export function collectCompressionPointers(state, sessionId) {
  const sid = fallbackTextOf(sessionId)
  const out = []
  if (sid === '' || state === null || typeof state !== 'object') return out
  try {
    const chains = state.chains !== null && typeof state.chains === 'object' ? state.chains : {}
    for (const chain of Object.values(chains)) {
      if (chain === null || typeof chain !== 'object') continue
      const chainId = fallbackTextOf(chain.id) || '?'
      if (fallbackTextOf(chain.managerSessionId) === sid) out.push(`chains/${chainId}.managerSessionId`)
      for (const row of Array.isArray(chain.managers) ? chain.managers : []) {
        if (row !== null && typeof row === 'object' && fallbackTextOf(row.sessionId) === sid) {
          out.push(`chains/${chainId}.managers[ring=${Number.isInteger(row.ring) ? row.ring : '?'}].sessionId`)
        }
      }
    }
    const tickets = state.tickets !== null && typeof state.tickets === 'object' ? state.tickets : {}
    for (const ticket of Object.values(tickets)) {
      if (ticket === null || typeof ticket !== 'object') continue
      const ticketId = fallbackTextOf(ticket.id) || '?'
      if (fallbackTextOf(ticket.managerSessionId) === sid) out.push(`tickets/${ticketId}.managerSessionId`)
      if (fallbackTextOf(ticket.workerSessionId) === sid) out.push(`tickets/${ticketId}.workerSessionId`)
      for (const attempt of Array.isArray(ticket.attempts) ? ticket.attempts : []) {
        if (attempt !== null && typeof attempt === 'object' && fallbackTextOf(attempt.sessionId) === sid) out.push(`tickets/${ticketId}.attempts[].sessionId`)
      }
    }
  } catch {
    /* fail-soft：指针缺失不阻断降级 */
  }
  return [...new Set(out)]
}

/**
 * 外置降级摘要内容（Markdown；纯函数，便于测试断言）。
 * @param {{workspace?:string, sessionId?:string, outcome?:object, reason?:string, at?:string,
 *   pointers?:string[]}} input
 * @returns {string}
 */
function buildCompressionFallbackNote(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const workspace = fallbackTextOf(i.workspace)
  const sessionId = fallbackTextOf(i.sessionId) || 'unknown'
  const outcome = i.outcome !== null && typeof i.outcome === 'object' ? i.outcome : {}
  const at = fallbackTextOf(i.at) || new Date().toISOString()
  const code = fallbackTextOf(outcome.originalCode) || fallbackTextOf(outcome.code) || 'compaction-failed'
  const message = String(outcome.message ?? '').slice(0, 500) || `session "${sessionId}" cannot append outside a SessionStore`
  const retryable = outcome.retryable === true
  // 早期版本 / 0.6.35 Ring4：子会话 SessionStore 结构限制 ⇒ 记 unsupportedSubagent + delegatedTo:lead
  const unsupportedSubagent = outcome.unsupportedSubagent === true || isSessionStoreUnavailable(outcome)
  const attemptsMade = Number.isFinite(outcome.attemptsMade) ? outcome.attemptsMade : (Array.isArray(outcome.attempts) ? outcome.attempts.length : 0)
  const reason = fallbackTextOf(i.reason)
  const pointers = Array.isArray(i.pointers) ? i.pointers.filter((row) => typeof row === 'string' && row !== '') : []
  const statePath = workspace === '' ? `${SUPERAGENT_DIR}/state.json` : join(workspace, SUPERAGENT_DIR, 'state.json')
  const lines = [
    '# 压缩失败降级指针（外置摘要）',
    '',
    `- at: ${at}`,
    `- sessionId: ${sessionId}`,
    `- code: ${code}`,
    `- message: ${message}`,
    `- retryable: ${retryable === true}`,
    ...(unsupportedSubagent ? ['- unsupportedSubagent: true（宿主 SessionStore 结构限制，不是压缩失败）', '- delegatedTo: lead（压缩执行上移根会话）'] : []),
    `- attemptsMade: ${attemptsMade}`,
    ...(reason === '' ? [] : [`- reason: ${reason}`]),
    `- state 指针: ${statePath} → ${COMPRESSION_FAILURE_FIELD}（ok=false 如实记录）`,
    `- 链/票指针: ${pointers.length > 0 ? pointers.join('；') : '（state 中未找到该会话引用；可用 sessionId 在 .superagent/state.json 检索）'}`,
    '',
    '## 为什么失败（宿主限制，插件侧不可修）',
    '- 该会话的 Session 未挂在 SessionStore 上：宿主 `dsh-session` 的 `publicationEntry()` 在',
    '  `attachments.get(session) === null` 时抛 `cannot append outside a SessionStore`；压缩需要向会话日志',
    '  append 压缩 marker ⇒ 必失败。宿主证据（只读提取）：',
    '  `_tmp/dsh-src/dsh__node_modules__@deepseek-ai__dsh-session__lib__index.js:1648-1654`（抛错点）、',
    '  `:1893/:1915`（prepare/fromRestore 时 attachments=null）、`:1977`（detach 置 null）；',
    '  插件侧无公开「把已 detached Session 重新挂回 SessionStore」的安全 API（`SessionStore.enter()` 拒绝已存在 id，',
    '  且绕开 agent 生命周期会丢持久化 writer/重复 session/created）。⇒ `retryable=false`，重试无意义。',
    '',
    '## 建议动作（装后由根会话/链总管控）',
    '1. **不要手改 state、不要反复重试期待成功**；把本文件当作该会话的压缩降级证据。',
    '2. 根会话（秘书）在稳定窗口用 `superagent_compress` 压缩**根会话**上下文；子会话压缩=宿主限制，',
    '   **dev62 起链边界/里程碑/总管记忆/cleanup 压缩由插件注入秘书代压缩（delegatedTo:lead，幂等键去重）**，',
    '   子会话只记录请求、不再期待本会话成功；本文件与 state.lastCompressionFailure 同源（计数分类见 D2）。',
    '3. 链/工单接手方先读本文件 + 上方链/票指针，恢复上下文后再继续；state 里 `lastCompressionFailure` 与本文件同源。',
    '4. 兜底：DSH 内置自动压缩（≈80% 水位）仍会对可达会话生效；本轮失败仅针对 detached 子会话。',
    '',
  ]
  return `${lines.join('\n')}\n`
}

/**
 * 写外置降级文件（fail-soft；永不抛）。
 * @param {{workspace?:string, sessionId?:string, outcome?:object, reason?:string, at?:string,
 *   pointers?:string[], noteWriter?:Function}} input
 * @returns {{ok:boolean, path?:string, code?:string, message?:string}}
 */
export function writeCompressionFallback(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const workspace = fallbackTextOf(i.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace' }
  const path = fallbackPointerPathOf(workspace, i.sessionId)
  try {
    if (typeof i.noteWriter === 'function') i.noteWriter(path, buildCompressionFallbackNote(i))
    else {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, buildCompressionFallbackNote(i), 'utf8')
    }
    return { ok: true, path }
  } catch (error) {
    return { ok: false, code: 'fallback-write-failed', message: String(error).slice(0, 200) }
  }
}

/**
 * 落一次压缩结果（成功/失败如实分流；失败走外置降级 + pointer；不写假成功）。
 *
 * 早期版本 / 0.6.35 Ring4：
 *  - D2：子会话 SessionStore 结构限制（`cannot append outside a SessionStore`）归一为
 *    `unsupportedSubagent`（code=session-store-unavailable）⇒ 计 `unsupportedSubagent`，
 *    **不计入 failure/consecutiveFailures**；`lastCompressionSuccess` 不写（无假成功）。
 *  - D1：该记录带 `delegatedTo:'lead'`（压缩执行上移根会话；子会话请求只记录）。
 *  - D3：失败落盘后执行 fallback 保留策略（最近 N 默认 20，更早移动进 `归档/<date>/`；只移不删）。
 *
 * @param {{workspace:string, sessionId:string, outcome:object, reason?:string, attemptsMade?:number,
 *   verifiedReadings?:string[], now?:string, fallbackKeep?:number,
 *   deps?:{stateWriter?:Function, stateReader?:Function, fallbackWriter?:Function, fallbackRetention?:Function}}} input
 *   F11/R3：`verifiedReadings` = 本次压缩登记的已核实清单（成功才落记录；未带 ⇒ 沿用上次成功清单）。
 * @returns {Promise<{ok:boolean, recorded:boolean, pointer:string, fallback:object|null,
 *   at:string, sessionId:string, code?:string, unsupportedSubagent:boolean, delegatedTo:string|null,
 *   retention:object|null, verifiedReadings:string[]}>}
 */
export async function persistCompressionOutcome(input = {}) {
  const i = input !== null && typeof input === 'object' ? input : {}
  const deps = i.deps !== null && typeof i.deps === 'object' ? i.deps : {}
  const stateWriter = typeof deps.stateWriter === 'function' ? deps.stateWriter : withState
  const stateReader = typeof deps.stateReader === 'function' ? deps.stateReader : readState
  const fallbackWriter = typeof deps.fallbackWriter === 'function' ? deps.fallbackWriter : writeCompressionFallback
  const fallbackRetention = typeof deps.fallbackRetention === 'function' ? deps.fallbackRetention : applyCompressionFallbackRetention
  const workspace = fallbackTextOf(i.workspace)
  const sessionId = fallbackTextOf(i.sessionId) || 'unknown'
  const rawOutcome = i.outcome !== null && typeof i.outcome === 'object' ? i.outcome : { ok: false, code: 'compaction-failed', message: '' }
  // D2：先分类（成功 / 子会话结构限制 / 真实失败），结构限制归一 code 后落账。
  const counterClass = classifyCompressionAttempt(rawOutcome)
  const unsupportedSubagent = counterClass === COMPRESSION_COUNTER_CLASSES.SUBAGENT_UNSUPPORTED
  const outcome = unsupportedSubagent && rawOutcome.unsupportedSubagent !== true
    ? { ...rawOutcome, unsupportedSubagent: true, code: COMPRESSION_SUBAGENT_UNSUPPORTED_CODE, originalCode: rawOutcome.code ?? null }
    : rawOutcome
  const reason = fallbackTextOf(i.reason)
  const at = fallbackTextOf(i.now) || new Date().toISOString()
  // F11/R3：本次登记的已核实清单（未传/非法 ⇒ undefined ⇒ 落账层沿用上次成功清单；⛔ 不猜）。
  const requestedReadings = Array.isArray(i.verifiedReadings) ? i.verifiedReadings : undefined
  const ok = outcome.ok === true
  const delegatedTo = ok ? null : (unsupportedSubagent ? 'lead' : (typeof i.delegatedTo === 'string' && i.delegatedTo !== '' ? i.delegatedTo : null))
  // 空 workspace ⇒ 结构化 early-return（⛔ 绝不把相对路径 state 写到进程 cwd；fail-soft）。
  if (workspace === '') return { ok, recorded: false, pointer: '', fallback: null, at, sessionId, code: 'no-workspace', unsupportedSubagent, delegatedTo, retention: null, verifiedReadings: [] }
  let pointer = ''
  let fallback = null
  if (ok !== true) {
    // 失败：外置摘要/指针（fail-soft；写不出也如实记录失败，不阻断链）。
    let previousState = null
    try { previousState = await stateReader(workspace) } catch { previousState = null }
    const pointers = collectCompressionPointers(previousState, sessionId)
    try {
      fallback = await fallbackWriter({ workspace, sessionId, outcome, reason, at, pointers })
    } catch (error) {
      fallback = { ok: false, code: 'fallback-write-failed', message: String(error).slice(0, 200) }
    }
    pointer = fallback !== null && fallback.ok === true && typeof fallback.path === 'string' ? fallback.path : ''
  }
  let retention = null
  try {
    // D3：保留最近 N（默认 20）+ 超期移入归档；失败 fail-soft（不阻断落账）。
    retention = await fallbackRetention({
      workspace,
      ...(Number.isInteger(i.fallbackKeep) ? { keep: i.fallbackKeep } : { keep: DEFAULT_COMPRESSION_FALLBACK_KEEP }),
      now: at,
      ...(isObjectLike(deps.fallbackRetentionDeps) ? { deps: deps.fallbackRetentionDeps } : {}),
    })
  } catch (error) {
    retention = { ok: false, code: 'retention-failed', message: String(error).slice(0, 200) }
  }
  let persistedReadings = []
  try {
    await stateWriter(workspace, (state) => {
      const merged = mergeCompressionRecord({
        lastCompression: state.lastCompression,
        lastCompressionSuccess: state.lastCompressionSuccess,
        lastCompressionFailure: state.lastCompressionFailure,
        compressionCounters: state.compressionCounters,
      }, outcome, {
        at,
        reason,
        sessionId,
        ...(pointer === '' ? {} : { pointer }),
        ...(Number.isFinite(i.attemptsMade) ? { attemptsMade: i.attemptsMade } : {}),
        ...(requestedReadings === undefined ? {} : { verifiedReadings: requestedReadings }),
      })
      state.lastCompression = merged.lastCompression
      state.lastCompressionSuccess = merged.lastCompressionSuccess
      state.lastCompressionFailure = merged.lastCompressionFailure
      state.compressionCounters = merged.compressionCounters
      // dev98 T2（D1）：per-session 账本**同事务**只增写（与 legacy 三槽/counters 同一次 withState；
      // 旧 state 无该键 ⇒ 新建；空/'unknown' 会话 ⇒ 不写，⛔ 不伪造归属）。
      const mergedBySession = mergeCompressionBySession(state.compressionBySession, {
        sessionId,
        record: merged.lastCompression,
        successRecord: merged.lastCompressionSuccess,
        failureRecord: merged.lastCompressionFailure,
        at,
      })
      if (mergedBySession.changed === true) state.compressionBySession = mergedBySession.map
      // F11/R3：回显/工具结果用「本次落账后的锚点清单」（成功记录；失败记录无字段 ⇒ []）。
      persistedReadings = verifiedReadingsOfRecord(merged.lastCompression)
      return true
    })
    return { ok, recorded: true, pointer, fallback, at, sessionId, unsupportedSubagent, delegatedTo, retention, verifiedReadings: persistedReadings }
  } catch (error) {
    return { ok, recorded: false, pointer, fallback, at, sessionId, code: 'state-write-failed', message: String(error).slice(0, 200), unsupportedSubagent, delegatedTo, retention, verifiedReadings: [] }
  }
}

export function apply(ctx) {
  trace('compress-tool apply')
  /**
   * G-P1-2：卸载标记 —— 插件热关后不得再 compactNow / 写 state / deliver。
   * 早期版本 M：**已删除排队/退避重试/idle flush/force 队列消费**——
   * 手动与里程碑调用一律**立即执行**；忙 ⇒ 当场返回 `compaction-busy`（不排队、不延迟、不静默）。
   */
  let disposed = false
  /**
   * 早期版本 M 环 [attempt2 审阅 B3/K8]：**同一 compactionId 的成功摘要行只注入一次**（幂等；插件生命周期内
   * 有界集合，cap 200，fail-soft）。防「宿主/重试重复返回同一压缩结果 ⇒ 重复注入噪声」。
   */
  const deliveredCompactionIds = new Set()
  try {
    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => () => {
        disposed = true
        trace('compress-tool disposed: immediate mode (no queue/timer/force-queue)')
      })
    }
  } catch (error) {
    trace(`dispose effect register failed: ${String(error).slice(0, 120)}`)
  }

  /**
   * 压缩结果写回 workspace state（best-effort）。
   *
   * 早期版本：`lastCompression`（最近尝试）+ `lastCompressionSuccess`（最近成功，失败不覆盖）+
   * `lastCompressionFailure`（最近失败）+ `compressionCounters`；失败可重试的如实标 retryable。
   * 早期版本 Ring2 ⑦：失败时额外写外置降级指针（`.superagent/tmp/compress-fallback/<sessionId>.md`）并把路径写进
   * `lastCompressionFailure.pointer`；成功不改失败记录、不写 pointer（**不伪造成功**）。
   * F11/R3：成功记录可带 `verifiedReadings`（已核实清单；只增字段）。
   * @param {{verifiedReadings?:string[]}} [options]
   * @returns {Promise<object|undefined>} persistCompressionOutcome 结果（失败时含 pointer）
   */
  async function rememberCompression(agent, outcome, reason, options = {}) {
    try {
      const workspace = bridgeWorkspaceOf(agent, ctx)
      if (workspace === '') return undefined
      const readings = Array.isArray(options?.verifiedReadings) ? options.verifiedReadings : []
      return await persistCompressionOutcome({
        workspace,
        sessionId: String(agent?.session?.id ?? agent?.id ?? 'unknown'),
        outcome,
        reason,
        ...(readings.length === 0 ? {} : { verifiedReadings: readings }),
        deps: { stateWriter: withState, stateReader: readState, trace },
      })
    } catch (error) {
      trace(`rememberCompression failed: ${String(error).slice(0, 160)}`)
      return undefined
    }
  }

  /**
   * 早期版本 M 环 [attempt2 审阅 B3/K8]：链报告指针（`<archiveDir>/<chainId>.md`；settings 读不到 ⇒ 默认
   * archiveDir，仍给出可解析指针；无链号 ⇒ ''）。fail-soft，永不抛。
   * @param {object} agent 宿主 agent
   * @param {string} chainId 链号
   * @returns {Promise<string>}
   */
  async function chainReportPathOf(agent, chainId) {
    const id = typeof chainId === 'string' ? chainId.trim() : ''
    if (id === '') return ''
    let workspace = ''
    try { workspace = bridgeWorkspaceOf(agent, ctx) } catch { workspace = '' }
    if (typeof workspace !== 'string' || workspace === '') return `${DEFAULT_ARCHIVE_DIR}/${id}.md`
    try {
      const archive = await readArchiveSettings(workspace)
      return `${archive.archiveDir}/${id}.md`
    } catch {
      return `${DEFAULT_ARCHIVE_DIR}/${id}.md`
    }
  }

  /**
   * F11/R3：本次压缩要登记的已核实清单（只读、fail-soft）：
   *  - 显式参数 `verifiedReadings`（压缩卡登记）；
   *  - `trigger=milestone` + `chainId` ⇒ 自动汇集该链各票已报告清单（`ticket.result.verifiedReadings`；
   * 执行者报告登记的面）。state 读不到/无 workspace ⇒ 只用显式清单，不阻断压缩。
   * @param {object} agent
   * @param {object} args 工具参数
   * @param {string} trigger
   * @param {string} chainId
   * @returns {Promise<string[]>} 去重/有界后的清单（空 ⇒ []）
   */
  async function verifiedReadingsForCompression(agent, args, trigger, chainId) {
    const explicit = normalizeVerifiedReadings(args?.verifiedReadings).items
    if (trigger !== 'milestone' || typeof chainId !== 'string' || chainId === '') return explicit
    try {
      const workspace = bridgeWorkspaceOf(agent, ctx)
      if (typeof workspace !== 'string' || workspace === '') return explicit
      const state = await readState(workspace)
      return mergeVerifiedReadings(explicit, collectVerifiedReadingsFromTickets(state, chainId)).items
    } catch {
      return explicit // 只读汇集失败 ⇒ 只用显式清单（不阻断压缩/不伪造）
    }
  }

  try {
    ctx.effect(() => ctx.tools.register({
      name: 'superagent_compress',
      description:
        '立即触发本会话的上下文压缩（模型/秘书可主动调用，**不排队**）。两种触发：trigger=manual（用户显式要求/手动压缩，始终允许）与 trigger=milestone（链终态里程碑自动请求，**默认按链处理、无占比门槛**）。**三档同源口径（hard ⊃ 里程碑 ⊃ trim，前者完全包含后者）**：① `hard`（`cut mode:"hard"`，兜底全量）= 系统前缀之后、最新真实用户回合之前的**全部**切成 1 张锚点卡；最近 3 轮（keepRounds）内**只保用户原话（role=user 且 kind=text）与助手正文/思考（role=assistant 且 kind∈{text,thinking}）**，其余（工具调用/工具结果/注入/旧卡/skill-catalog/旧 checkpoint）照切；**不保留每族最新注入**（连最新注入也切）。② `milestone`（链终态 / `cut mode:"milestone"`）= **本链**按 provenance 全切（含对话与思考，只留锚点卡）+ **其它链只放开 `tool-call`/`tool-result`**（其余内容按既有规则保留）；保留面＝系统前缀/最新公告/最新真实用户回合/最近 keepRounds 轮/每族最新注入；无归属正文按 3 小时时间地板；未标记内容原样保留（⛔ 整段清）。③ `trim`（`action:"trim"`，手动 A 档）= 只留真实用户消息原话 + 助手正文/思考，裁掉工具/注入/旧卡，最近 3 轮保护。已知限制：keepRounds 闸先行 ⇒ 短会话（单轮）整段落在窗口内时，规则「其它链只放开工具对」无效果。忙 ⇒ 当场返回 compaction-busy（不延迟、不排队）。⚠ 只有 **root/用户会话**能真正压缩；总管/执行者**子会话**调用不会尝试压缩（无 SessionStore），只记 delegatedTo:lead。另支持 action:"decompress"（**只读**，任何会话可用）：按 compactionId / 压缩块号 bN / startSeq-endSeq 从**本会话 append-only 会话日志**分页恢复被折叠原文（默认 ~7K 字符/页，offset/limit 续页；同任务内合并去重、跨任务各自保留并带归属；不压缩、不写账本/state）。另支持 action:"search"（**只读**，任何会话可用）：在「压缩块摘要 + 被遮蔽原文」上检索关键词（中英混合；CJK bigram + 英文词干 + 子串，大小写不敏感；scope=summaries|originals|both，limit 默认 10/上限 50），命中返回块号 bN/compactionId/摘要片段/原文 seq 范围与片段；不压缩、不写账本/state。另支持 action:"cut"（统一切动作，**显式**，root/用户会话）：mode:"hard" 与 mode:"milestone" 语义见上「三档同源口径」①②；两模式均返回切/未切统计 + 只读「现状卡」（state.scopes + 活跃链/当前票/cursor + ctx 文件链接：path/size/existence，⛔ 预读正文、⛔ 写账本），切动作沿用既有压缩记账（state.lastCompression/压缩记录照旧；⛔ 新增其它 state 写入）；失败 fail-soft 结构化如实报错。另支持 action:"gen-ctx"（**手动生成 ctx 文件 · 不挂 scope**，任何会话可用；只写 ' + SUPERAGENT_DIR + '/context/_manual/<label>.md）：不解析 scope、不读映射/账本；label? 可选（缺省 manual-<session 短号>；仅 [A-Za-z0-9._-]、≤128、禁 . / .. / 路径分隔符 / 尾点 / Windows 保留名），rounds? 缺省=本会话日志里的全部真实用户轮次（显式传仅收窄）；复用 context-export 的日志解码/整轮构建/渲染单源生成 A 档（真实用户消息逐字 + 助手思考/回复原文；⛔ 注入/工具调用/工具结果/子代理消息/调度事件不进本档）；幂等（同内容 0 写），目标已存在且内容不同 ⇒ 结构化 target-exists（`force:true` 才覆盖），日志缺失/轮次越界/坏 label ⇒ fail-soft 结构化错误；旧 scopeId/taskKey ⇒ 结构化 unsupported-legacy-scope（⛔ 静默降级）；⛔ 新工具、⛔ 改 state/映射/events；自动 ctx（context-export/F6）不受影响。另支持 action:"trim"（**手动 A 档保留裁剪**，root/用户会话）：按 scope ctx 的 A 档标准**只保留真实用户消息原文 + 助手正文/思考（随消息块保留）**，裁掉其余旧内容（工具调用/工具结果/注入 instruction/旧 checkpoint；旧 M5 卡并入相邻切段），**最近 3 轮整轮原样不动**；分多 pass 切非连续旧段；返回裁剪前后统计（beforeTokens/afterTokens/blocksBefore/blocksAfter/cutBlocks/keptBlocks/cutTypes/passes/spans）；成功沿用既有压缩记账（state.lastCompression 兼容）+ `compression/performed` 审计（mode=a-tier-trim，⛔ 新事件 kind）；结构性命中空 ⇒ ok:true/applied:false/code:"no-trimmable-content"（不写压缩记录、不伪造）；忙/不可用/失败 ⇒ 结构化错误（⛔ 谎报成功）；⛔ 只手动触发（不接自动 hook/timer/里程碑）。另支持 verifiedReadings（可选参数）：本会话已核实的文件:行/章节清单，随压缩锚点记录持久化（成功才写、字段只增、去重/≤20 条/每条≤240 字），并在本工具成功结果与 superagent_compression_status.records.verifiedReadings 只读回显；trigger=milestone+chainId 时自动并入该链各票 superagent_report.verifiedReadings（执行者报告登记），⛔ 不伪造、不改既有压缩行为。',
      parameters: {
        type: 'object',
        properties: {
          reason: { type: 'string', description: '压缩原因（可选，会写进通知/日志/事件）' },
          trigger: { type: 'string', enum: ['manual', 'milestone'], description: '触发来源；缺省 manual（始终允许）' },
          chainId: { type: 'string', description: '里程碑触发链号（trigger=milestone 必填；C-YYYYMMDD-N）' },
          wait: { type: 'boolean', description: '保留字段（忽略：本工具立即执行，不排队）' },
          // F11/R1：以下**只增不改**（未传 action / action="compress"
          // 时现有压缩行为逐字不变；decompress 纯只读）。
          // F11/R2：action 枚举增 search；新增 query/scope（search 专用只读）。
          // F11/R5：action 枚举增 cut；新增 mode（cut 专用）。
          // F11/R7：action 枚举增 gen-ctx。
          // 2026-12-01 trim 环：action 枚举增 trim（A 档保留裁剪，手动）。
          // gen-ctx 改为手动导出（label 模式）；schema 删 scopeId/taskKey、增 label。
          action: { type: 'string', enum: ['compress', 'decompress', 'search', 'cut', 'gen-ctx', 'trim'], description: '操作：缺省/compress＝执行压缩（现有行为逐字不变）；decompress＝只读恢复被折叠原文；search＝只读检索压缩块摘要+被遮蔽原文；cut＝统一切动作（需 mode，见下；返回切/未切统计 + 只读现状卡）；gen-ctx＝手动生成 A 档 ctx 文件到 ' + SUPERAGENT_DIR + '/context/_manual/<label>.md（不挂 scope；只写 ctx 目录；幂等，force 才覆盖）；trim＝A 档保留裁剪（手动；只保留真实用户消息原文 + 助手正文/思考，裁掉旧工具调用/工具结果/注入/旧 checkpoint；最近 3 轮保护；返回裁剪前后统计；结构零裁/忙/失败结构化如实）' },
          mode: { type: 'string', enum: ['hard', 'milestone'], description: 'cut 专用：hard＝全量切 1 张锚点卡（系统前缀之后、最新真实用户回合之前的全部旧内容；不受 compressEngine 开关限制）；milestone＝只切已标记（归属链/里程碑 provenance）内容、未标记原样保留（缺省 milestone）' },
          compactionId: { type: 'string', description: 'decompress：压缩块记录 id（compactionId；与 blockId、startSeq/endSeq 三选一）' },
          blockId: { type: 'string', description: 'decompress：压缩块号 bN（本会话日志顺序第 N 块，从 1 起）或 compactionId（记录 id）' },
          startSeq: { type: 'integer', minimum: 0, description: 'decompress：seq 范围起点（含；只给一个 ⇒ 单 seq）' },
          endSeq: { type: 'integer', minimum: 0, description: 'decompress：seq 范围终点（含）' },
          offset: { type: 'integer', minimum: 0, description: 'decompress：页内字符偏移（默认 0；续页传上页 nextOffset）' },
          limit: { type: 'integer', minimum: 1, description: 'decompress：每页字符数（默认 7000，上限 70000）；search：命中条数上限（默认 10，上限 50）' },
          // F11/R2：search 只读参数（query/scope；limit 复用上一条）。
          query: { type: 'string', description: 'search：检索关键词（中英混合；CJK 按 bigram、英文按词干+子串匹配，大小写不敏感；空/超长/无可检索词 ⇒ 结构化空结果，不报错）' },
          scope: { type: 'string', enum: ['summaries', 'originals', 'both'], description: 'search：检索范围——summaries=压缩块摘要；originals=被遮蔽原文；both=两者（缺省 both）' },
          // F11/R7：gen-ctx 专用参数（手动导出；只写 `_manual/`；不改 state/映射）。
          label: { type: 'string', description: 'gen-ctx：手动导出文件名 label（缺省 manual-<session 短号>；仅 [A-Za-z0-9._-]、≤128、禁 . / .. / 路径分隔符 / 尾点 / Windows 保留名）；目标 ' + SUPERAGENT_DIR + '/context/_manual/<label>.md' },
          rounds: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
            maxItems: 5000,
            description: 'gen-ctx：目标轮次（≥1 整数；缺省=本会话日志里的全部真实用户轮次；跨会话/越界轮次 ⇒ 结构化 round-not-found，⛔ 不出残缺文件）',
          },
          force: { type: 'boolean', description: 'gen-ctx：目标 ctx 已存在且内容不同时才写（缺省 false ⇒ 结构化 target-exists；原子覆盖）' },
          // F11/R3：已核实清单（只增参数；成功才随锚点记录落账，失败不写）。
          verifiedReadings: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 20,
            description: '（可选）本会话已核实的文件:行/章节清单（如 `plugin/compress-tool.js:775`、`README §压缩`）：随本次压缩锚点记录持久化（成功才写；去重、≤20 条、每条≤240 字），并回显在本工具成功结果与 `superagent_compression_status.records.verifiedReadings`。`trigger:"milestone"`+`chainId` 时自动并入该链各票 `superagent_report.verifiedReadings`（执行者报告登记）。字段只增，不改既有压缩行为。',
          },
        },
        additionalProperties: false,
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute(args, exec) {
        const agent = exec?.agent
        if (!agent) return { ok: false, code: 'no-agent', message: 'superagent_compress 需要调用会话的 Agent' }
        if (disposed === true) return { ok: false, code: 'disposed', message: '插件已卸载，本次压缩不执行' }
        // F11/R1：action=decompress ⇒ **只读**恢复
        // 本会话日志原文；不压缩、不写账本/state，**子会话也可用**（只读不依赖 SessionStore，无需 lead 代压缩）。
        // ⛔ 连诊断日志也不写（`trace` 会 append `_tmp/compress-tool.log`）——decompress 路径**零写入**，
        // 失败信息全部经结构化 `{ok:false,code,message}` 返回。
        const action = args?.action === undefined ? 'compress' : String(args.action)
        // F11/R2：action=search ⇒ **只读**检索压缩块
        // 摘要 + 被遮蔽原文；不压缩、不写账本/state，**子会话也可用**（只读不依赖 SessionStore）。
        // ⛔ 连诊断日志也不写（`trace` 会 append `_tmp/compress-tool.log`）——search 路径**零写入**，
        // 失败/不可得信息全部经结构化 `{ok:false,...}` 或 `sources.*.available=false` 返回。
        if (action === 'search') {
          let workspace = ''
          try { workspace = bridgeWorkspaceOf(agent, ctx) } catch { workspace = '' }
          return await searchContextFromSession({
            sessionId: String(agent.session?.id ?? agent.id ?? ''),
            args,
            workspace,
          })
        }
        if (action === 'decompress') {
          let workspace = ''
          try { workspace = bridgeWorkspaceOf(agent, ctx) } catch { workspace = '' }
          return await decompressCompactionLog({
            sessionId: String(agent.session?.id ?? agent.id ?? ''),
            args,
            workspace,
          })
        }
        // F11/R7：action=gen-ctx ⇒ **手动生成 ctx 文件**
        // （只写 `.superagent/context/_manual/<label>.md`，不挂 scope；幂等/force；⛔ 改 state/映射）。
        // 手动导出（label 模式）；legacy 参数透传给 core 做单一守卫拒绝。
        // **子会话也可用**（不依赖 SessionStore；产物是文件不是压缩）。⛔ 连诊断日志也不写
        // （trace 会 append `_tmp/compress-tool.log`）——gen-ctx 的唯一写面 = ctx 目录，
        // 失败信息全部经结构化 `{ok:false,code,message}` 返回。
        if (action === 'gen-ctx') {
          let workspace = ''
          try { workspace = bridgeWorkspaceOf(agent, ctx) } catch { workspace = '' }
          return await generateContextFile({
            workspace,
            sessionId: String(agent.session?.id ?? agent.id ?? ''),
            ...(args?.label === undefined ? {} : { label: args.label }),
            ...(args?.scopeId === undefined ? {} : { scopeId: args.scopeId }),
            ...(args?.taskKey === undefined ? {} : { taskKey: args.taskKey }),
            ...(args?.rounds === undefined ? {} : { rounds: args.rounds }),
            force: args?.force === true,
          })
        }
        // 2026-12-01 trim 环：A 档保留裁剪（手动；root/用户会话）——与 compress/cut 共用主路径
        // （子会话/引擎可用性/忙失败分类/既有压缩记账复用；trim 专属口径用 isTrim 区分）。
        if (action !== 'compress' && action !== 'cut' && action !== 'trim') {
          return { ok: false, code: 'bad-action', message: `unsupported action: ${action}（只支持 compress / decompress / search / cut / gen-ctx / trim）` }
        }
        const isCut = action === 'cut'
        const isTrim = action === 'trim'
        // F11/R5：cut 两模式（缺省 milestone=只切已标记）。
        const cutModeRaw = isCut ? (args?.mode === undefined ? 'milestone' : String(args.mode)) : ''
        const cutMode = isCut && (cutModeRaw === 'hard' || cutModeRaw === 'milestone') ? cutModeRaw : ''
        if (isCut && cutMode === '') {
          return {
            ok: false,
            action: 'cut',
            code: 'bad-mode',
            message: `action:"cut" 只支持 mode:"hard"|"milestone"（缺省 milestone）；收到 mode=${String(args?.mode)}`,
          }
        }
        const sessionId = String(agent.session?.id ?? agent.id ?? 'unknown')
        // 早期版本 Ring4 D1：子会话（总管/执行者）**不再尝试 compactNow**（宿主结构上必失败）——
        // 直接记 delegatedTo:lead（不计 failure/consecutiveFailures），由插件注入 lead(root) 代压缩。
        // F11/R5：cut 动作同样需要 root SessionStore ⇒ 子会话请求沿用既有 delegatedTo:lead 记账。
        const verdict = subagentCompressionVerdictOf(agent)
        if (verdict.isSubagent === true) {
          const requestReason = typeof args?.reason === 'string' ? args.reason : (isCut ? `cut-${cutMode}-request` : (isTrim ? 'a-tier-trim-request' : 'subagent-request'))
          const persisted = await rememberCompression(agent, {
            ok: false,
            code: COMPRESSION_SUBAGENT_UNSUPPORTED_CODE,
            message: `session "${sessionId}" cannot append outside a SessionStore (subagent session; parentSession=${verdict.parentSession || '-'})`,
            retryable: false,
            unsupportedSubagent: true,
            attempts: [],
          }, requestReason)
          trace(`subagent ${sessionId} ${isTrim ? 'trim ' : ''}compression delegated to lead (no compactNow attempt)`)
          return {
            ok: false,
            ...(isCut ? { action: 'cut', mode: cutMode } : (isTrim ? { action: 'trim', mode: 'a-tier-trim' } : {})),
            sessionId,
            code: COMPRESSION_SUBAGENT_UNSUPPORTED_CODE,
            unsupportedSubagent: true,
            delegatedTo: 'lead',
            attempted: false,
            pointer: typeof persisted?.pointer === 'string' ? persisted.pointer : null,
            note: isCut
              ? '子会话（parentSession/delegationDepth 判定）无宿主 SessionStore：**未尝试切**；本次请求只记 delegatedTo:lead（不计 failure/consecutiveFailures），切动作由秘书(root) 根会话执行（⛔ 不要反复重试）。'
              : isTrim
                ? '子会话（parentSession/delegationDepth 判定）无宿主 SessionStore：**未尝试 trim**；本次请求只记 delegatedTo:lead（不计 failure/consecutiveFailures），trim 动作由秘书(root) 根会话执行（⛔ 不要反复重试）。'
                : '子会话（parentSession/delegationDepth 判定）无宿主 SessionStore：**未尝试 compactNow**；本次请求只记 delegatedTo:lead（不计 failure/consecutiveFailures），压缩由插件注入秘书(root) 根会话执行（⛔ 不要反复重试）。',
          }
        }
        // trim 只手动：不读 trigger/chainId（args 里即使带也忽略；⛔ 不接里程碑/自动触发）。
        const trigger = isCut || isTrim ? 'manual' : (args?.trigger === 'milestone' ? 'milestone' : 'manual')
        const chainId = isTrim ? '' : (typeof args?.chainId === 'string' ? args.chainId.trim() : '')
        const requestReason = typeof args?.reason === 'string' && args.reason !== ''
          ? (isTrim ? 'a-tier-trim' : args.reason)
          : (isCut ? `cut-${cutMode}-request` : (isTrim ? 'a-tier-trim' : `${trigger}-request`))
        const engine = engineOf(ctx)
        if (engine === undefined || typeof engine.forceLocalCut !== 'function') {
          trace(`compress ${sessionId}: no m5 force entry (engine=${engine === undefined ? 'undefined' : 'no-forceLocalCut'})`)
          return {
            ok: false,
            ...(isCut ? { action: 'cut', mode: cutMode } : (isTrim ? { action: 'trim', mode: 'a-tier-trim' } : {})),
            sessionId,
            execution: 'immediate',
            trigger,
            code: 'engine-unavailable',
            note: 'M5 引擎未挂载（preset realm 隔离域）：未执行压缩（⛔ 不伪造成功）。',
          }
        }
        if (!isCut && !isTrim && trigger === 'milestone' && chainId === '') {
          return { ok: false, sessionId, execution: 'immediate', trigger, code: 'no-chain', note: 'trigger=milestone 必须带 chainId（否则无法按链归属，fail-closed）' }
        }
        const nowMs = Date.now()
        const startedAt = nowMs
        let outcome
        try {
          outcome = await engine.forceLocalCut(agent, {
            reason: isCut
              ? (cutMode === 'hard' ? 'hard-cut' : 'manual-chain-cut')
              : (isTrim ? 'a-tier-trim' : (trigger === 'milestone' ? 'milestone-chain-cut' : 'manual-chain-cut')),
            ...(chainId === '' ? {} : { chainId }),
            // F11/R5：mode:"milestone" = 只切已标记内容 ⇒ **不做无归属时间地板**（未标记原样保留）。
            ...(isCut && cutMode === 'milestone' ? { noUnattributedFloor: true } : {}),
            nowMs,
            signal: ensureAbortSignal(exec?.signal),
            commandId: `superagent-${isTrim ? 'trim' : (isCut ? `cut-${cutMode}` : trigger)}-${nowMs}`,
          })
        } catch (error) {
          outcome = { ok: false, applied: false, reason: `immediate-cut-threw:${String(error).slice(0, 160)}` }
        }
        if (disposed === true) return { ok: false, code: 'disposed', sessionId, ...(isCut ? { action: 'cut', mode: cutMode } : (isTrim ? { action: 'trim', mode: 'a-tier-trim' } : {})) }
        const durationMs = Date.now() - startedAt
        const ok = outcome !== null && typeof outcome === 'object' && outcome.ok === true && outcome.applied === true
        const busy = outcome !== null && typeof outcome === 'object' && outcome.busy === true
        // 早期版本 U 环：结构性「cut 为空」⇒ 行为层已写 compression/performed 事件；
        // 本工具**不注入噪声行**、不计失败（noop），K8 一行注入仅在有裁剪量时。
        const structural = outcome !== null && typeof outcome === 'object' && outcome.structural === true
        const cutBlocks = Number.isFinite(outcome?.evidence?.cutBlocks) ? outcome.evidence.cutBlocks : 0
        const cutPasses = Number.isFinite(outcome?.passes) ? outcome.passes : 0
        const cutShadowed = Number.isFinite(outcome?.shadowedTokenCount) ? outcome.shadowedTokenCount : 0
        const hasCutAmount = ok === true && (cutBlocks > 0 || cutPasses > 0 || cutShadowed > 0)
        const noopStructural = ok !== true && busy !== true && structural
        const code = ok ? null : (outcome?.code ?? (busy ? 'compaction-busy' : 'compression-failed'))
        const compactionIdText = typeof outcome?.compactionId === 'string' ? outcome.compactionId.trim() : ''
        // F11/R5：cut 结构性零切 = 稳定结构化 code（③ 无标记 ⇒ 「无标记内容」，
        // ⛔ 不伪造成功）；hard 模式无内容 ⇒ no-content。
        const cutStructuralCode = isCut ? (cutMode === 'milestone' ? 'no-marked-content' : 'no-content') : null
        const finalCode = ok ? null : (structural === true && cutStructuralCode !== null ? cutStructuralCode : code)
        // trim 统计（事实字段；不可得 ⇒ null，⛔ 不编造）。结构零裁也回可读事实（零/空）。
        const trimStats = isTrim
          ? {
            beforeTokens: Number.isFinite(outcome?.beforeTokens) ? outcome.beforeTokens : null,
            afterTokens: Number.isFinite(outcome?.afterTokens) ? outcome.afterTokens : null,
            shadowedTokenCount: Number.isFinite(outcome?.shadowedTokenCount) ? outcome.shadowedTokenCount : null,
            blocksBefore: Number.isFinite(outcome?.blocksBefore) ? outcome.blocksBefore : null,
            blocksAfter: Number.isFinite(outcome?.blocksAfter) ? outcome.blocksAfter : null,
            cutBlocks: Number.isFinite(outcome?.cutBlocks) ? outcome.cutBlocks : null,
            keptBlocks: Number.isFinite(outcome?.keptBlocks) ? outcome.keptBlocks : null,
            cutTypes: isObjectLike(outcome?.cutTypes) ? outcome.cutTypes : {},
            passes: Number.isFinite(outcome?.passes) ? outcome.passes : null,
            cardTokens: Number.isFinite(outcome?.card?.tokens) ? outcome.card.tokens : null,
            spans: Array.isArray(outcome?.cut?.spans) ? outcome.cut.spans : [],
            compactionId: compactionIdText === '' ? null : compactionIdText,
          }
          : null
        // D6：trim 结构性零裁 = **noop 语义**（ok:true/applied:false、不写压缩记录、不污染 success/failure）；
        // 审计由行为层如实写 ok:false 事件（⛔ 不把零裁记成失败，也不伪造成功）。与 cut「structural 如实记失败」口径不同。
        const trimNoop = isTrim && ok !== true && busy !== true && structural === true
        const normalizedOutcome = ok
          ? {
            ok: true,
            result: isTrim
              ? {
                kind: 'a-tier-trim',
                ...(compactionIdText === '' ? {} : { compactionId: compactionIdText }),
                ...(Number.isFinite(outcome?.cut?.from) ? { startSeq: outcome.cut.from } : {}),
                ...(Number.isFinite(outcome?.cut?.to) ? { endSeq: outcome.cut.to } : {}),
                ...(Number.isFinite(outcome?.shadowedTokenCount) ? { shadowedTokenCount: outcome.shadowedTokenCount } : {}),
              }
              : (outcome.result !== null && outcome.result !== undefined)
                ? outcome.result
                : (compactionIdText !== '' ? { compactionId: compactionIdText } : null),
            attempts: [],
          }
          : isCut && structural === true
            // cut 未切：**如实记失败**（不伪装 noop 成功；沿用既有压缩记账 = lastCompressionFailure/counters）。
            ? {
              ok: false,
              code: finalCode,
              message: typeof outcome?.reason === 'string' && outcome.reason !== ''
                ? outcome.reason
                : (cutMode === 'milestone' ? '没有可切的已标记内容（未标记原样保留）' : '当前没有可切范围'),
              retryable: false,
              attempts: [],
            }
            : noopStructural
              ? { ok: true, result: null, attempts: [] }
              : {
                ok: false,
                code: busy ? 'compaction-busy' : (typeof code === 'string' && code !== '' ? code : 'compression-failed'),
                message: typeof outcome?.reason === 'string' ? outcome.reason : (busy ? '会话/引擎忙' : String(outcome?.reason ?? '压缩失败')),
                retryable: false,
                attempts: [],
              }
        const requestedReadings = ok === true && isCut !== true && isTrim !== true
          ? await verifiedReadingsForCompression(agent, args, trigger, chainId)
          : []
        // trim 结构零裁不写压缩记录（D6：不写假成功/不污染计数）；其余路径沿用既有压缩记账。
        const persisted = trimNoop
          ? undefined
          : await rememberCompression(agent, normalizedOutcome, requestReason, { verifiedReadings: requestedReadings })
        // F11/R3：回显用「本次落账后的锚点清单」；落账失败/失败压缩 ⇒ []（⛔ 不伪造已持久化）。
        const echoedReadings = Array.isArray(persisted?.verifiedReadings) ? persisted.verifiedReadings : []
        // 里程碑账本：写回 performed/failed（供「已切掉的注入不再重注入」与审计查询）。cut 动作不写该账本。
        if (!isCut && trigger === 'milestone' && chainId !== '') {
          const workspace = bridgeWorkspaceOf(agent, ctx)
          try {
            await markMilestoneResult(withState, workspace, {
              chainId,
              ok,
              ...(compactionIdText !== '' ? { compactionId: compactionIdText } : {}),
              ...(Number.isFinite(outcome?.shadowedTokenCount) ? { shadowedTokenCount: outcome.shadowedTokenCount } : {}),
              code: ok ? null : (busy ? 'compaction-busy' : (typeof outcome?.reason === 'string' && outcome.reason !== '' ? outcome.reason : (typeof code === 'string' ? code : 'compression-failed'))),
              mode: 'chain-cut',
              at: new Date().toISOString(),
            })
          } catch { /* fail-soft：账本写失败不影响结果如实返回 */ }
        }
        // F11/R5：cut 现状卡（**只读**：state.scopes/活跃链/当前票/cursor +
        // ctx 文件链接；⛔ 预读正文/⛔ 写账本）。构建失败 fail-soft，不阻断切结果。
        let statusCard = null
        if (isCut) {
          let workspace = ''
          try { workspace = bridgeWorkspaceOf(agent, ctx) } catch { workspace = '' }
          let cardState = null
          if (workspace !== '') {
            try { cardState = await readState(workspace) } catch { cardState = null }
          }
          try {
            statusCard = buildCutStatusCard({ workspace, state: cardState })
          } catch (error) {
            statusCard = { ok: false, readOnly: true, code: 'status-card-threw', message: String(error).slice(0, 200) }
          }
        }
        // cut 切/未切统计（事实字段；不可得 ⇒ null，⛔ 不编造）。
        const cutStats = isCut
          ? {
            mode: cutMode,
            applied: ok === true,
            passes: Number.isFinite(outcome?.passes) ? outcome.passes : null,
            blocksBefore: Number.isFinite(outcome?.blocksBefore) ? outcome.blocksBefore : null,
            blocksAfter: Number.isFinite(outcome?.blocksAfter) ? outcome.blocksAfter : null,
            cutBlocks: Number.isFinite(outcome?.evidence?.cutBlocks) ? outcome.evidence.cutBlocks : null,
            keptBlocks: Number.isFinite(outcome?.keptBlocks) ? outcome.keptBlocks : null,
            cutTokens: Number.isFinite(outcome?.cut?.tokens) ? outcome.cut.tokens : null,
            cardTokens: Number.isFinite(outcome?.card?.tokens) ? outcome.card.tokens : null,
            savedTokens: Number.isFinite(outcome?.shadowedTokenCount) ? outcome.shadowedTokenCount : null,
            cutTypes: isObjectLike(outcome?.evidence?.cutTypes) ? outcome.evidence.cutTypes : {},
            openedCount: Number.isFinite(outcome?.evidence?.openedCount) ? outcome.evidence.openedCount : null,
            otherChainKept: Number.isFinite(outcome?.evidence?.otherChainKept) ? outcome.evidence.otherChainKept : null,
            userMessagesCut: Number.isFinite(outcome?.evidence?.userMessagesCut) ? outcome.evidence.userMessagesCut : null,
            duplicateInjectionsCut: Number.isFinite(outcome?.evidence?.duplicateInjectionsCut) ? outcome.evidence.duplicateInjectionsCut : null,
            keptRecentRounds: Number.isFinite(outcome?.evidence?.keptRecentRounds) ? outcome.evidence.keptRecentRounds : null,
            invalidation: typeof outcome?.evidence?.invalidation === 'string' ? outcome.evidence.invalidation : '',
          }
          : null
        trace(`compress ${sessionId} ${isCut ? `cut mode=${cutMode} ` : (isTrim ? 'trim mode=a-tier-trim ' : '')}trigger=${trigger} chain=${chainId || '-'}: ${ok ? 'ok' : `fail ${finalCode ?? ''}`} ${busy ? '(busy, no queue)' : ''} duration=${durationMs}ms ${JSON.stringify(outcome?.compactionId ?? null)}`)
        // 早期版本 M 环 [attempt2 审阅 B3/K8]：成功摘要行 = 一行（已裁剪/链号/切 N tokens（X 块/Y 段）/
        // 内容找回：会话日志可回捞 + 锚点卡 + 链报告指针）；同一 compactionId 幂等只注入一次；fail-soft。
        let notice = null
        if (isTrim) {
          // D6【推断】：trim **不注入 notice 行**（手动工具结果即回执；⛔ 不新增注入面；事件/账本已记录）。
          trace(`compress ${sessionId}: trim notice skipped (manual tool result is the receipt)`)
        } else if (ok) {
          const duplicateNotice = compactionIdText !== '' && deliveredCompactionIds.has(compactionIdText)
          if (isCut) {
            if (duplicateNotice === true) {
              notice = { delivered: false, duplicate: true, compactionId: compactionIdText }
              trace(`compress ${sessionId}: cut notice skipped (same compactionId already delivered: ${compactionIdText})`)
            } else {
              // F11/R5：cut 成功一行（两模式同形；现状卡全文只在结果里，⛔ 不注入长文本）。
              const deliveredNotice = deliver(agent, buildCutNotice({
                mode: cutMode,
                applied: true,
                chainId,
                compactionId: compactionIdText === '' ? null : compactionIdText,
                cutBlocks: cutStats.cutBlocks,
                cutTokens: cutStats.savedTokens,
                cardTokens: cutStats.cardTokens,
              }))
              if (compactionIdText !== '') {
                deliveredCompactionIds.add(compactionIdText)
                while (deliveredCompactionIds.size > 200) {
                  const oldest = deliveredCompactionIds.values().next()
                  if (oldest.done === true) break
                  deliveredCompactionIds.delete(oldest.value)
                }
              }
              notice = { delivered: deliveredNotice === true, duplicate: false, compactionId: compactionIdText === '' ? null : compactionIdText }
            }
          } else if (hasCutAmount !== true) {
            // 早期版本 U ⑨d：无裁剪量 ⇒ K8 一行不注入（避免空压缩噪声行）；事件/账本已记录。
            notice = { delivered: false, reason: 'no-cut-amount' }
            trace(`compress ${sessionId}: success notice skipped (no cut amount blocks=${cutBlocks} passes=${cutPasses})`)
          } else if (duplicateNotice === true) {
            notice = { delivered: false, duplicate: true, compactionId: compactionIdText }
            trace(`compress ${sessionId}: success notice skipped (same compactionId already delivered: ${compactionIdText})`)
          } else {
            const cut = {
              trigger,
              chainId,
              shadowedTokenCount: Number.isFinite(outcome.shadowedTokenCount) ? outcome.shadowedTokenCount : null,
              blocksCut: Number.isFinite(outcome?.evidence?.cutBlocks) ? outcome.evidence.cutBlocks : null,
              passes: Number.isFinite(outcome?.passes) ? outcome.passes : null,
              cardText: typeof outcome?.card?.text === 'string' ? outcome.card.text : '',
              reportPath: await chainReportPathOf(agent, chainId),
            }
            const deliveredNotice = deliver(agent, buildCompactionNotice({
              kind: 'success',
              reason: requestReason,
              result: outcome.result ?? normalizedOutcome.result,
              cut,
              verifiedReadings: echoedReadings,
            }))
            if (compactionIdText !== '') {
              deliveredCompactionIds.add(compactionIdText)
              while (deliveredCompactionIds.size > 200) {
                const oldest = deliveredCompactionIds.values().next()
                if (oldest.done === true) break
                deliveredCompactionIds.delete(oldest.value)
              }
            }
            notice = { delivered: deliveredNotice === true, duplicate: false, compactionId: compactionIdText === '' ? null : compactionIdText }
          }
        } else if (busy) {
          if (isCut) {
            deliver(agent, buildCutNotice({ mode: cutMode, applied: false, chainId, code: 'compaction-busy', message: '引擎忙（不排队、不延迟）' }))
          } else {
            deliver(agent, buildCompactionNotice({ kind: 'failure', code: 'compaction-busy', message: '引擎忙（不排队、不延迟）；请稍后手动重试或等宿主自动压缩兜底。', retryable: false }))
          }
        } else if (structural) {
          // 早期版本 U ⑨c：cut 为空 ⇒ 事件已记（compression/performed ok:false），**不注入噪声行**。
          notice = { delivered: false, reason: isCut ? cutStructuralCode : 'no-cut-candidates' }
          trace(`compress ${sessionId}: structural no-cut (${typeof outcome?.reason === 'string' ? outcome.reason : '-'}) ⇒ no notice (event recorded)`)
        } else {
          const pointerText = typeof persisted?.pointer === 'string' && persisted.pointer !== ''
            ? `；已写外置降级指针 ${persisted.pointer}`
            : ''
          if (isCut) {
            deliver(agent, buildCutNotice({
              mode: cutMode,
              applied: false,
              chainId,
              code: typeof finalCode === 'string' ? finalCode : 'cut-failed',
              message: typeof outcome?.reason === 'string' ? outcome.reason : '切失败（如实记录，不伪造成功）',
            }))
          } else {
            deliver(agent, buildCompactionNotice({
              kind: 'failure',
              code: typeof code === 'string' ? code : 'compression-failed',
              message: typeof outcome?.reason === 'string' ? outcome.reason : '压缩失败（如实记录，不伪造成功）',
              retryable: false,
              pointerSuffix: pointerText,
            }))
          }
        }
        // 2026-12-01 trim 环：A 档保留裁剪结果（手动；返回裁剪前后统计 + 既有压缩记账回执；
        // 结构零裁 = ok:true/applied:false/code:"no-trimmable-content"（不写压缩记录）；
        // 忙/失败如实结构化（⛔ 谎报成功）；⛔ 不注入 notice）。
        if (isTrim) {
          return {
            ok: trimNoop ? true : ok,
            action: 'trim',
            mode: 'a-tier-trim',
            trigger: 'manual',
            execution: 'immediate',
            sessionId,
            applied: ok === true,
            ...(trimNoop ? { structural: true, code: 'no-trimmable-content' } : {}),
            ...(ok !== true && trimNoop !== true
              ? {
                code: busy ? 'compaction-busy' : (typeof finalCode === 'string' && finalCode !== '' ? finalCode : 'a-tier-trim-failed'),
                ...(busy ? { busy: true } : {}),
                message: typeof outcome?.reason === 'string' && outcome.reason !== ''
                  ? outcome.reason
                  : (busy ? '引擎忙（不排队、不延迟）' : 'trim 未执行（如实记录，不伪造成功）'),
              }
              : {}),
            ...trimStats,
            ...(persisted === undefined
              ? {}
              : { accounting: { path: 'state.lastCompression', recorded: persisted?.recorded === true, at: persisted?.at } }),
            durationMs,
            note: ok === true
              ? '已立即执行 A 档保留裁剪（只保留真实用户消息原文/助手正文与思考；最近 3 轮保护；沿用既有压缩记账 + compression/performed 审计 mode=a-tier-trim）。'
              : trimNoop
                ? '当前无可裁剪内容（结构性零裁）：不写压缩记录、不污染 success/failure 计数（audit 已如实记 ok:false），⛔ 不伪造成功。'
                : busy
                  ? '忙 ⇒ 立即返回 compaction-busy（不排队、不延迟、不静默）。'
                  : 'trim 失败已如实记账（state.lastCompressionFailure），不伪造成功。',
          }
        }
        // F11/R5：cut 结果（两模式带切/未切统计 + 只读现状卡；
        // 记账=既有压缩记账：state.lastCompression / lastCompressionSuccess|Failure / counters 照旧，
        // ⛔ 新增其它 state 写入；现状卡/decompress/search 只读；gen-ctx 只写 ctx 目录（`_manual/`））。
        if (isCut) {
          return {
            ok,
            action: 'cut',
            mode: cutMode,
            sessionId,
            execution: 'immediate',
            trigger: 'manual',
            chainId: chainId || null,
            durationMs,
            cutStats,
            ...(ok
              ? {
                applied: true,
                ...(compactionIdText === '' ? {} : { compactionId: compactionIdText }),
                shadowedTokenCount: Number.isFinite(outcome?.shadowedTokenCount) ? outcome.shadowedTokenCount : null,
                blocksBefore: cutStats.blocksBefore,
                blocksAfter: cutStats.blocksAfter,
                card: {
                  text: typeof outcome?.card?.text === 'string' ? outcome.card.text : '',
                  tokens: Number.isFinite(outcome?.card?.tokens) ? outcome.card.tokens : 0,
                  mergedCards: Number.isInteger(outcome?.card?.mergedCards) ? outcome.card.mergedCards : 0,
                },
                cut: {
                  from: outcome?.cut?.from ?? null,
                  to: outcome?.cut?.to ?? null,
                  tokens: cutStats.cutTokens,
                  spans: Array.isArray(outcome?.cut?.spans) ? outcome.cut.spans : [],
                },
              }
              : {
                applied: false,
                code: busy ? 'compaction-busy' : finalCode,
                ...(busy ? { busy: true } : {}),
                ...(structural === true ? { structural: true } : {}),
                message: typeof outcome?.reason === 'string' && outcome.reason !== ''
                  ? outcome.reason
                  : (busy ? '引擎忙（不排队、不延迟）' : '切未执行'),
              }),
            ...(notice === null ? {} : { notice }),
            statusCard,
            accounting: {
              path: 'state.lastCompression',
              recorded: persisted?.recorded === true,
              ...(typeof persisted?.pointer === 'string' && persisted.pointer !== '' ? { pointer: persisted.pointer } : {}),
            },
            readOnlyParts: { statusCard: true, decompress: true, search: true },
            note: ok
              ? `已立即执行切动作（mode=${cutMode}；沿用既有压缩记账）；现状卡只读随结果返回（scope/链/当前票/cursor/ctx 链接）。`
              : busy
                ? '忙 ⇒ 立即返回 compaction-busy（不排队、不延迟、不静默）。'
                : structural === true
                  ? (cutMode === 'milestone'
                    ? '无可切的已标记内容（未标记内容原样保留）：结构化 no-marked-content，⛔ 不伪造成功。'
                    : '当前没有可切范围：结构化 no-content，⛔ 不伪造成功。')
                  : '切失败已如实记账（state.lastCompressionFailure + 通知），不伪造成功。',
          }
        }
        return {
          ok,
          sessionId,
          execution: 'immediate',
          trigger,
          chainId: chainId || null,
          ...(ok ? {} : { code: busy ? 'compaction-busy' : code }),
          durationMs,
          ...(ok ? {} : { busy }),
          ...(ok === true || busy === true ? {} : structural === true
            ? { applied: false, skipped: 'no-cut-candidates', structural: true, reason: typeof outcome?.reason === 'string' ? outcome.reason : null }
            : {}),
          ...(notice === null ? {} : { notice }),
          // F11/R3：成功结果回显已核实清单（已持久化到锚点记录；无登记/旧记录 ⇒ []，不报错）。
          ...(ok ? { verifiedReadings: echoedReadings } : {}),
          note: ok
            ? '已立即执行按链压缩（锚点卡+审计 compression/performed）；不排队。'
            : busy
              ? '忙 ⇒ 立即返回 compaction-busy（不排队、不延迟、不静默）。'
              : structural === true
                ? '链终态默认 cut 但当前无可切内容（结构性命中空）：已写 compression/performed 事件，不注入噪声行（等下一次里程碑/宿主兜底）。'
                : '压缩失败已如实记账（state.lastCompressionFailure + 通知），不伪造成功。',
        }
      },
    }), 'superagent.compress-tool')
    trace('superagent_compress registered (immediate mode)')
  } catch (error) {
    trace(`register failed: ${String(error).slice(0, 160)}`)
  }

  trace('compress-tool apply end')
}

export const name = 'superagent-compress-tool'
// 注册工具需要 tools 服务；preset 隔离域里该服务由 preset 作用域提供（必须声明 inject，
// 否则 Cordis 会拦属性访问：cannot get property "tools" without inject）。
export const inject = ['tools']
export default { name, inject, apply }
