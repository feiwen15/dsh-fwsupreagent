/**
 * m5-compaction-behavior.js — M5 引擎行为层（早期版本/R2 A2；早期版本/R1 触发重构）。
 *
 * 宿主事实（DSH 0.2.2-rc.3 只读 asar：`早期证据目录`）：
 *  - `BasicCompactionEngine` 自动触发在 open turn 内调 `compactIfNeeded`；手动 `compactNow` 用
 *    `agent.runMaintenance`+owner=null；`compactRegion(start,end,agent,signal)` 的 owner=current-turn
 *    （`dsh-compaction-basic/src/region.ts:173-276,382-459`）。
 *  - `summarize()` 允许返回**非 LLM 摘要**（无 `llmStreamCall` 标记即非 LLM 调用；summarizer.ts:86-107）
 *    ⇒ 机械卡片是契约内合法后端。
 *  - surface 形状（早期核对项）：`user/message`=data；`assistant/message`/`tool/result`=data.message；
 * 一条 assistant 多 tool-call ⇒ 单 surface 节点 + `toolCallIds[]`，每个 tool/result 独立节点
 *    （callId 在 `message.source.callId`）。
 *  - 压缩 checkpoint 的 user 消息 source = `{kind:'compact-checkpoint', compactionId}`
 *    （`dsh-compaction/src/checkpoint.ts:19`；旧口径 `{kind:'plugin',plugin:'compact'}` 兼容保留）。
 *  - 真实用户消息 source = `{kind:'user'}`；插件注入必须自报生产者 kind（`plugin:*`/`agent-message`/
 *    `system-prompt` 等，`dsh-llm/src/message.ts:103-121`）⇒ 注入分类 = kind='instruction'（非真实用户回合）。
 *
 * 行为（早期版本/M5.2）：
 *  - `compressEngine!=='m5'` ⇒ 整条委派宿主原实现（officialDepth>0 ⇒ 内部 summarize 走官方 LLM）；
 *  - `compactIfNeeded`/`compactNow` **不再做常规本地机械切**：m5 时一律 `officialFallback` 委派宿主原实现
 *    （officialDepth>0 ⇒ 官方 LLM 摘要；宿主自带 0.8 窗口压力门 / context-overflow 语义原样保留，不覆盖）；
 *  - 早期版本 M 环：**唯一压缩触发点 = 链终态里程碑**
 *    （早期版本 U 环起**默认执行、无占比门槛** + 只切触发链）+ 用户显式手动压缩。`forceLocalCut` 只接受
 *    `milestone-chain-cut`/`manual-chain-cut` 两个 reason；**其它 reason（历史 turn/end 机械切、旧四触发点
 *    cause）⇒ 零切 fail-closed**（不调 compactRegion、不写审计噪音、不记账）。旧 `session/event` turn/end
 * 运行时监听已拆除（旧 M5 包装 runtime hooks 安装随 C1 删除；唯一触发点=链终态里程碑）；
 *  - **里程碑按链全切**（早期版本 M；见 `milestoneChainCutOf`）：链终态**默认执行**（早期版本 U 删占比门槛）、手动始终允许、busy 立即返回、
 * 多段全切（最多 8 pass）、锚点卡带链号+报告指针、`compression/performed` 审计（成功/失败）；
 *  - 早期版本/R2：卡片 = 一行锚点（anchorOnly；无 preamble/无旧卡文本 ⇒ 禁递归）；宿主 checkpoint 里
 *    M5 生产的旧卡识别为 kind='card' ⇒ 可并入切段合并（mergeCards；不再当地板，系统 checkpoint 仍受保护）；
 * 注入行按族去重（dedupeInjections：同族只留最新一条零切，其余旧行可切）；
 *  - 状态记账经注入 deps（真机 = state.compressionEngine，测试 = spy），成功才记 cut，失败/回退如实记
 *    fallback，⛔ 不造假成功。
 *  - **早期版本b R1**：`blockOfSurfaceNode` 每块带 `provenance`
 *    `{chainId, ticketId, sourceKind: injection|subagent-notice|tool-call|tool-result|unknown, resolved, evidence}`
 *    （三层识别见 `chain-provenance.js`；不可判定 ⇒ `resolved:false` fail-closed）；`blocksFromSurface`
 * 返回前按 callId 配对补齐 tool-result 的 provenance。
 *  - **早期版本b R2**：provenance **候选放开接线**——
 *    ①第 4 类识别层：`blocksFromSurface(..., { assistantTextScan: true })` ⇒ 助手正文/报告正文（宿主
 *      `role=assistant`/`source.kind='model'`）按正文**唯一**链号解析为 `assistant-report`（多链/无链 ⇒
 *      unresolved，fail-closed；缺省关闭 = R1 口径）；②`localCut` 经注入的只读 `chainCutFacts(agent)`
 *      （`m5-compaction-engine.chainCutFactsFromState`：`state.chains` 六态归一 + `<archiveDir>/C-*` 存在性）
 * 取链事实，传给 `planCut` 的 `provenanceCut/chainFacts/archiveDir` ⇒ 终态+已归档链的
 *      provenance-resolved 块进候选；③锚点卡经 `anchorOfPlan` 带出报告链接行
 *      `｜链 C-… 报告→<archiveDir>/C-….md`（逐链一行；禁递归/不贴正文）；④ 无开关（核心常开）
 *      ⇒ localCut 始终执行（fail-closed 由链事实/资格谓词保证）；
 * 早期版本既有 tool 对切/keepRounds=3/配对守卫/卡片大小/一行锚点全部保持。
 *  - **A 档保留裁剪（`superagent_compress({action:"trim"})` 手动模式；2026-12-01 新口径）**：
 *    复用 M5 cut 引擎（`planLocalCutOf`→`localCut`→宿主 `compactRegion`，⛔ 不手写 surfaceOp），
 *    新增独立 reason `a-tier-trim`（`aTierTrimOf`）：**只保留 A 档内容**（真实用户消息原文 + 助手正文/
 *    思考随消息块 + system/结构必要块），裁掉其余旧块（工具调用/工具结果/注入 instruction/旧 checkpoint/
 *    旧卡并入切段），**最近 keepRounds 轮整轮保护（默认 3，可经 host config 覆盖）**；多 pass 切非连续段；成功写既有压缩记账
 *    （`localCut` 内 record）+ `compression/performed` 审计（mode=`a-tier-trim`，⛔ 新 kind）；
 *    结构性零切/忙/失败如实结构化（⛔ 谎报成功）；⛔ 自动 hook/timer/里程碑接线（只手动）。
 * 零 `@deepseek-ai/*` 静态 import。
 */
import {
  ANCHOR_MARKER, CARD_PREAMBLE, DEFAULT_OPTS as ENGINE_DEFAULT_OPTS, HOST_CHECKPOINT_FRAME_TOKENS, LONG_TAIL_MAX,
  buildAnchorCardText, planCut, planHardSegments,
} from './compress-engine.js'
// 早期版本b R1：链来源标注 + block provenance 模型（纯函数，fail-closed）。
// 三层识别：①插件注入 source 结构化（`source.superagent`，退化文本前缀/文本链号）②子代理回复/完成通知
// 名字+文本链号 ③`superagent_*` 工具入参 chainId/ticketId（callId→result 沿用 toolCallIds/toolCallId 配对）。
import { annotateBlockProvenance, provenanceOfMessage } from './chain-provenance.js'
// 早期版本 R2-A2：里程碑 cause 集合单点来源 = compression-delegation.js（本文件旧名保留为别名）。
import { COMPRESSION_DELEGATION_CAUSES } from './compression-delegation.js'
// 早期版本 M 环：`compression/performed` 审计事件（成功/失败、trigger=manual|milestone）。
import { compressionPerformedEventOf, MILESTONE_COMPRESSION_CAUSE } from './milestone-compression.js'

/** 机械卡片固定头（与 R1 内核同源；R2 anchorOnly 模式下不再出现在卡片里，仅旧口径/回退用）。 */
const M5_CARD_PREAMBLE = CARD_PREAMBLE
/**
 * 锚点卡标记（与内核同源；早期版本/M5.2 R2）：
 * 宿主 surface 上 M5 旧卡以此识别 ⇒ 分类为 kind='card'（可被并入切段合并，不再当地板）。
 */
export const M5_ANCHOR_MARKER = ANCHOR_MARKER
/** 默认行为参数（可被 row config 覆盖）。 */
export const DEFAULT_M5_BEHAVIOR_OPTS = Object.freeze({
  keepHeadBlocks: 1,
  /** 保留最近 3 轮（早期版本/M5.2；按用户要求）。 */
  keepRounds: 3,
  /**
   * 候选只切工具对（早期版本/M5.2）。
   * `null` = 不限制 kind（旧口径，仅诊断/回退用；host.config 可覆盖）。
   */
  cutKinds: Object.freeze([...ENGINE_DEFAULT_OPTS.cutKinds]),
  /**
   * 早期版本/M5.2 R2：本地机械切卡片 = 一行锚点（无 preamble/无逐块摘录）。
   * 生产本地切默认开启；缺省带 anchor 描述时生效（无描述 = 宿主 compactNow 回退路径，保留旧机械卡）。
   */
  anchorOnly: true,
  /** 早期版本/M5.2 R2：M5 旧锚点卡可并入切段合并（每会话至多 1 条）。 */
  mergeCards: true,
  /** 早期版本/M5.2 R2：注入行按族去重（同族只留最新一条零切，其余可切）。 */
  dedupeInjections: true,
  /**
   * 早期版本b R2：provenance 候选放开（终态+已归档链的
   * 注入播报/子代理通知/工具输出/助手正文·报告正文可进切段）。
   * 早期版本 M 去开关后核心常开：provenance 切由里程碑/手动入口触发（安全边界见 milestoneCut 模式）。
   * 链状态/归档事实由 `deps.chainCutFacts(agent)` 只读取（缺省 null ⇒ 无块放开，fail-closed）。
   */
  provenanceCut: true,
  /**
   * 早期版本 R2-2/R3：**票号层默认关**。
   * 票号层（工具/正文里的工单号经 `state.tickets` 票→链唯一映射归属）只在**显式 opt-in**
   * （`provenanceTicketEvidence:true`）时启用；默认只开**块级内容层**（`contentEvidenceScan`）。
   * 理由（R3 复放实锤）：两层同开时票号层新增候选挤占当时的固定 8 pass 预算 ⇒ 27 个标注候选只切 11/27；
   * 默认只内容层 ⇒ 27/27 + seq 1828 被切。**P2-C C2-1 后 pass 上限已动态化（默认 32）**，但「票号层默认关」
   * 是 lead R3 裁定，不因上限提高而回退（⛔ 不改本默认值；R2 仅同步过时数值前提）。
   * `false` 仍可显式回退；`true` 用于票号层专项复放/测试。
   */
  provenanceTicketEvidence: false,
  /** 注入族去重的 block.kind 集合（behavior 层注水行分类为 instruction）。 */
  injectKinds: Object.freeze([...ENGINE_DEFAULT_OPTS.injectKinds]),
  /** 可并入段内的 kind（R2 旧卡合并；由 mergeCards 自动追加 'card'）。 */
  bridgeKinds: Object.freeze([...ENGINE_DEFAULT_OPTS.bridgeKinds]),
  minCutTokens: 64,
  cardMaxTokens: 256,
  cardBlockChars: 48,
  cardMaxLines: 12,
  longTailMax: LONG_TAIL_MAX,
  longTail: true,
  /** force/compactNow 的最小收益线：低于它不切（避免无意义改写）。 */
  minForceTokens: 512,
  /**
   * P2-C C2-1：
   * 里程碑按链全切的**单次调用 pass 硬上限**（默认 32、clamp `1..32`）。历史固定 8 为人为上限：
   * 早期版本复放 cap8=44 块 / cap16=32=53 块（第 10 pass `framed-not-smaller` 终止）⇒ 8 pass 外仍有 9 块可切。
   * 本项只换「上限来源」——终止仍由既有「无候选 / framed 下限 / surface-unchanged / 会话级失败」决定；
   * 上限只作**绝对有界**兜底（复放饱和 10 pass，32 留 3.2× 余量）。`host.config` 仅测试可覆盖（如 cap=2
   * 有界性用例），产品 provider 不注入 config ⇒ 生产恒用本默认；⛔ 不是 settings/state/事件/工具参数。
   */
  milestoneCutMaxPasses: 32,
  /**
   * 早期版本 M 环：里程碑压缩总开关已删除（并入 M5 常开）。
   * 早期版本 U 环：**占比门槛已删除**——
   * 链终态里程碑默认执行按链 provenance 全切（不再有占比门槛 / 低占比跳过）；
   * ratio 仅作 `compression/performed` 审计展示（可读则记，不可读记 null，不阻断）。
   */
})
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const errorText = (error) => (error instanceof Error ? error.message : String(error))
/**
 * P2-C C2-1：里程碑多 pass 硬上限的绝对值（有界性兜底）。
 * 复放饱和于 10 pass（cap16/32 均 53 块）⇒ 32 留 3.2× 余量；⛔ 不允许无限循环。
 */
const M5_CUT_MAX_PASSES_CEILING = 32
/** 归一 pass 上限：默认 32；非有限值回落默认；取整并 clamp `1..32`（测试可经 `host.config` 传小值）。 */
function normalizedCutMaxPasses(value) {
  const fallback = DEFAULT_M5_BEHAVIOR_OPTS.milestoneCutMaxPasses
  if (typeof value !== 'number' || Number.isFinite(value) !== true) return fallback
  const n = Math.trunc(value)
  if (n < 1) return 1
  return n > M5_CUT_MAX_PASSES_CEILING ? M5_CUT_MAX_PASSES_CEILING : n
}

/**
 * 早期版本 / M5.2 R3：里程碑压缩 cause 集合（早期版本 R2-A2：
 * 单一来源 = `compression-delegation.js#COMPRESSION_DELEGATION_CAUSES`，本处旧名保留为别名）——
 * 这些 cause 经 `superagent_compress` 消费时必须**跳过本地机械切**，直接走宿主官方 LLM 摘要
 * （officialFallback(compactNow)）。
 */
export const MILESTONE_CAUSES = COMPRESSION_DELEGATION_CAUSES

/** cause 是否属于里程碑压缩（纯函数；非字符串/未知 ⇒ false）。 */
export function isMilestoneCause(value) {
  return typeof value === 'string' && MILESTONE_CAUSES.includes(value)
}

/** 注入文本头部标记（族去重的"文本头部"部分）：形如 `【进度】`/`【工单备注】` 的首个方括号标记。 */
const INJECTION_HEAD_MARKER_RE = /^【[^】\n]{1,24}】/u

/**
 * 注入来源分类（早期版本/R1；早期版本/R2 增 M5 卡识别）：kind 自报 `user` = 真实用户；
 * 压缩 checkpoint 按内容分流（R2）：**M5 生产**的（锚点卡 / 旧机械摘录卡）⇒ kind='card'（不 pinned，
 * 可被并入切段合并、不再当地板）；其余（宿主/官方 LLM checkpoint）= 系统级 checkpoint（pinned，受保护+地板）。
 * 其余 producer kind（`plugin:*` / `agent-message` / `system-prompt` …）= 插件/代理注入（instruction）。
 * 注入族 = 生产者 token + 文本头部标记（R2 族去重的输入）。
 * @param {object|null} source message.source
 * @param {string} text message 正文（取头部标记；R2 亦用于识别 M5 卡标记）
 * @returns {{kind:string,pinned:boolean,family:string,sourceKind:string}} kind='' ⇒ 真实用户/无需改写
 */
export function injectionClassificationOf(source, text) {
  const sourceKind = textOf(source?.kind)
  if (sourceKind === 'compact-checkpoint' || (sourceKind === 'plugin' && textOf(source?.plugin) === 'compact')) {
    const body = textOf(text)
    const isM5Card = body.includes(ANCHOR_MARKER) || body.includes(CARD_PREAMBLE)
    return { kind: isM5Card ? 'card' : 'checkpoint', pinned: isM5Card !== true, family: '', sourceKind }
  }
  // T-20261205-613（2026-12-05，类A 修正）：`source.kind='model'` = **模型输出**（assistant/message 正文），
  // 与真实用户/缺省同等 = 真实正文（kind=''）——⛔ 不再落入下方注入兜底被判 instruction。
  // 实测依据 `.superagent/tmp/trim-verify/REPORT.md` §2：41 块助手正文曾被兜底判 instruction ⇒ A 档 trim 可切。
  if (sourceKind === 'user' || sourceKind === 'model' || sourceKind === '') return { kind: '', pinned: false, family: '', sourceKind }
  const plugin = textOf(source?.plugin) || sourceKind
  const head = INJECTION_HEAD_MARKER_RE.exec(String(text ?? '').trim())
  return { kind: 'instruction', pinned: false, family: `${plugin}#${head === null ? '' : head[0]}`, sourceKind }
}

/**
 * Message → R1 Block（真实 surface 形状映射）。
 * 注入 user 消息按 source.kind 分类为 instruction（族/来源经 family/sourceKind 带出，供 R2 去重）；
 * 压缩 checkpoint 分类为 checkpoint（pinned）。真实用户（source.kind='user'/缺省）仍是 kind='text'。
 * @param {{seq:number, heuristicTokens?:number, tokens?:number}} node
 * @param {object|null} message deriveEventMessage 结果
 * @param {object|null} event session event（fallback 取 event.data.message / user/message 的 data）
 * @param {{assistantTextScan?:boolean, contentEvidenceScan?:boolean, ticketChains?:object,
 *   pathOwnership?:Array<object>, chainVerbatims?:Array<object>}} [extractOpts] 识别层开关/事实
 *   （早期版本b R2 第 4 类；早期版本 R2-2 块级内容证据 + 票号映射；缺省全关 = R1 口径）
 */
export function blockOfSurfaceNode(node, message, event, extractOpts) {
  const extract = isObject(extractOpts) ? extractOpts : {}
  const seq = Number(node?.seq)
  const id = Number.isFinite(seq) ? String(seq) : ''
  const tokens = Number.isFinite(node?.heuristicTokens) ? node.heuristicTokens : (Number.isFinite(node?.tokens) ? node.tokens : 0)
  const msg = isObject(message) ? message : isObject(event?.data?.message) ? event.data.message : (event?.type === 'user/message' && isObject(event.data) ? event.data : null)
  const role = textOf(msg?.role) || textOf(event?.type).split('/')[0] || 'assistant'
  const content = Array.isArray(msg?.content) ? msg.content : []
  const toolCallIds = []
  // 早期版本b R1：tool-call 入参（含 name/arguments）供 provenance 提取链号；
  // tool-result 自身无入参 ⇒ provenance 由图级 `annotateBlockProvenance` 按 callId 配对补齐。
  const toolCalls = []
  let text = ''
  let hasToolCall = false
  for (const block of content) {
    if (!isObject(block)) continue
    if (block.type === 'tool-call' && typeof block.id === 'string') {
      toolCallIds.push(block.id)
      hasToolCall = true
      toolCalls.push({
        id: block.id,
        name: textOf(block.name),
        arguments: typeof block.arguments === 'string' ? block.arguments : '',
      })
    }
    else if (block.type === 'text' && typeof block.text === 'string') text += (text === '' ? '' : ' ') + block.text
  }
  const source = isObject(msg?.source) ? msg.source : null
  // 早期版本 M 环 ⑬：会话事件自带 `time`（epoch ms；实测本会话日志事件 `"time":1794501925293`）⇒
  // 透传到 block.timestampMs，供无归属正文时间地板使用；缺时间 ⇒ 不写（时间地板 fail-closed 不切）。
  const timestampMs = Number.isFinite(event?.time)
    ? event.time
    : (Number.isFinite(node?.time) ? node.time : undefined)
  const injection = injectionClassificationOf(source, text)
  const toolResultCallId = role === 'tool' && typeof source?.callId === 'string' ? source.callId : ''
  let kind = 'text'
  if (injection.kind === 'checkpoint') kind = 'checkpoint'
  else if (injection.kind === 'card') kind = 'card'
  else if (role === 'system' || event?.type === 'system/message') kind = 'system'
  else if (hasToolCall) kind = 'tool-call'
  else if (role === 'tool' || event?.type === 'tool/result') kind = 'tool-result'
  // T-20261205-613 防御纵深：assistant 正文永不判 instruction（分类器再出错也不进 A 档 trim 可切集合）；
  // 上面的 checkpoint/card/system/tool-call/tool-result 分支次序不变。
  else if (injection.kind === 'instruction' && role !== 'assistant') kind = 'instruction'
  // 早期版本b R1：block provenance（fail-closed；不可判定 ⇒ resolved:false，绝不猜）。
  // 早期版本b R2：extractOpts.assistantTextScan=true 时启用第 4 类（助手正文/报告正文，文本唯一链号才解析）。
  const provenance = provenanceOfMessage({ role, kind, source, text, toolCalls, opts: extract })
  return {
    id,
    role,
    kind,
    tokens,
    ...(Number.isFinite(timestampMs) ? { timestampMs } : {}),
    ...(text === '' ? {} : { text }),
    ...(toolCallIds.length === 0 ? {} : { toolCallIds }),
    ...(toolResultCallId === '' ? {} : { toolCallId: toolResultCallId }),
    ...(kind === 'instruction' ? { family: injection.family, sourceKind: injection.sourceKind } : {}),
    ...(kind === 'checkpoint' && injection.pinned === true ? { pinned: true } : {}),
    provenance,
  }
}

/**
 * 最新**真实**用户块 id（新用户消息触发键；早期版本/R1）。
 * "真实" = role=user 且 kind=text（真实用户正文）；注入行（instruction）、旧卡/checkpoint、
 * system/skill-catalog 一律不算 ⇒ 插件注入不会虚增"新用户消息"。
 * @param {Array<object>} blocks
 * @returns {string} 最新真实用户块 id；没有 ⇒ ''
 */
export function latestRealUserKeyOf(blocks) {
  if (!Array.isArray(blocks)) return ''
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (!isObject(block)) continue
    if (block.role === 'user' && block.kind === 'text' && typeof block.id === 'string' && block.id !== '') return block.id
  }
  return ''
}

/**
 * X3②（R2）：每轮标注行**单点筛选/消歧**（纯函数、零 IO、永不抛）。
 *
 * 白名单**同时**放行 `source:'state'`（F4-2 账本，兜底）与 `source:'node'`（X3② 实时主通道）；
 * `source:'mapping'` 兜底行无 seq/时间 ⇒ 继续 fail-closed 丢弃。
 * 行级校验与 F4-2 相同：`fromSeq` 正整数、`toSeq>=fromSeq`、`sessionId` 本会话优先（空 = 旧行兼容）。
 * **消歧语义（lead 2026-12-02 精确判定表；⛔ 无任何「让位 / 反让位」变体）**：
 *  - **只有「有归属的 node 行」**（`noOwner!==true` 且 `chainIds` 非空）才裁掉 state 行的重叠区间（块级裁剪）；
 *    state 行剩余片段原样保留（R2 B-01(a)：整行丢弃会把 state 的粗粒度覆盖整段削掉）；
 *  - `noOwner` 的 node 行**不裁剪、不让位**，与「没有 node 行」同等：它照常出现在结果里，engine 走
 *    `timeFloorCut`（`compress-engine.js:760-763`）—— ⛔ 不得被 state 注解成其它链而零切
 *  （判分表 A/C′/D：`state[OTHER] + node noOwner` ⇒ 该轮仍走时间地板）。
 *  - 由此 state 行与 noOwner node 行**可能区间重叠**：engine `roundAnnotationAt` 按行序**首个命中即返回**
 *    ⇒ 合成结果按「有归属 node 行 → 其余行」排列（`fromSeq` 升序为二级键），使重叠段必先命中 node 行，
 *    即「有归属 node 优先、state 仅在该段无 node 归属时兜底」。
 *  - 两处都无 ⇒ `null`（engine 既有 provenance/时间地板）。
 * @param {Array<object>} byRange 索引行（`source:'node'|'state'|'mapping'`）
 * @param {string} sessionId 本会话 id（空 = 不限定）
 * @returns {Array<object>|null}
 */
export function roundAnnotationsForOf(byRange, sessionId) {
  try {
    if (!Array.isArray(byRange)) return null
    const ownSession = textOf(sessionId)
    const nodeRows = []
    const stateRows = []
    for (const row of byRange) {
      if (!isObject(row)) continue
      if (row.source !== 'node' && row.source !== 'state') continue
      if (!Number.isInteger(row.fromSeq) || row.fromSeq <= 0) continue
      if (!Number.isInteger(row.toSeq) || row.toSeq < row.fromSeq) continue
      if (ownSession !== '') {
        const rowSession = textOf(row.sessionId)
        if (rowSession !== '' && rowSession !== ownSession) continue
      }
      if (row.source === 'node') nodeRows.push(row)
      else stateRows.push(row)
    }
    if (nodeRows.length === 0) return stateRows.length === 0 ? null : stateRows
    // 块级裁剪（R2 B-01(a)）+ lead 精确判定表（2026-12-02）：
    //  - 有归属的 node 行（`noOwner!==true` 且 chainIds 非空）⇒ 切掉 state 重叠段，自己占位；
    //  - `noOwner` 的 node 行按 **`noOwnerKind`（窄版 C，lead 2026-12-02 裁定 attempt7）分两类**：
    //    · `'unresolved'`（扫描层/不可判定，用户明话「不参与」）⇒ **让位**：整行丢弃，等价「无 node 行」
    //      ⇒ state 标注兜底，⛔ 不因「判不出」而多切；
    //    · `'confirmed'`（含多链歧义；旧行无此字段亦按此类）⇒ **保留且排前**：该轮确实无归属 ⇒
    //      engine `:760-763` 走时间地板（判定表 A/D）。⛔ 不得让它让位：那会用账本单链粗粒度归属
    //      吞掉本应走地板的轮次 = 用户原话「修原来的标记不对的问题」要修的情形（此前 R2T-E 与判定表
    //      互斥，正是因为这两类被压成同一个 `noOwner` 布尔）。
    //  重叠处理：有归属 node 行最前；其后 node 行与 state 残片**按 `fromSeq` 交错**（同 `fromSeq` ⇒
    //  node 行先，使 confirmed 轮走时间地板而非被 state 注解）。engine `roundAnnotationAt` 首个命中即返回。
    const carvingNodes = nodeRows.filter((row) => row.noOwner !== true && Array.isArray(row.chainIds) && row.chainIds.length > 0)
    const keptNodeRows = nodeRows.filter((row) => row.noOwner !== true || row.noOwnerKind !== 'unresolved')
    const carvedStates = []
    for (const row of stateRows) {
      for (const piece of carveRowByNodes(row, carvingNodes)) carvedStates.push(piece)
    }
    const ownedNodeRows = keptNodeRows.filter((row) => row.noOwner !== true)
    const restNodeRows = keptNodeRows.filter((row) => row.noOwner === true)
    const merged = [...ownedNodeRows.sort((left, right) => left.fromSeq - right.fromSeq)]
    const tailRows = [...restNodeRows, ...carvedStates].sort((left, right) => {
      if (left.fromSeq !== right.fromSeq) return left.fromSeq - right.fromSeq
      // 同 fromSeq：node 行（noOwner:true）先于 state 残片
      if (left.noOwner === true && right.noOwner !== true) return -1
      if (right.noOwner === true && left.noOwner !== true) return 1
      return 0
    })
    merged.push(...tailRows)
    return merged
  } catch {
    return null
  }
}

/**
 * 把一条 state 行按 node 行区间**切除重叠部分**，返回剩余片段（同形行，保留原行其余字段）。
 * 例：state 10–15 与 node 10–13 ⇒ 返回 `[{fromSeq:14,toSeq:15}]`；完全被覆盖 ⇒ `[]`。
 * @param {object} row state 行
 * @param {Array<object>} nodeRows node 行（区间两两按 seq 已校验合法）
 * @returns {Array<object>}
 */
function carveRowByNodes(row, nodeRows) {
  let pieces = [{ fromSeq: row.fromSeq, toSeq: row.toSeq }]
  for (const node of nodeRows) {
    const next = []
    for (const piece of pieces) {
      // 无交集 ⇒ 原样保留
      if (node.toSeq < piece.fromSeq || node.fromSeq > piece.toSeq) {
        next.push(piece)
        continue
      }
      // 左残片
      if (node.fromSeq > piece.fromSeq) next.push({ fromSeq: piece.fromSeq, toSeq: node.fromSeq - 1 })
      // 右残片
      if (node.toSeq < piece.toSeq) next.push({ fromSeq: node.toSeq + 1, toSeq: piece.toSeq })
    }
    pieces = next
    if (pieces.length === 0) break
  }
  return pieces.map((piece) => ({ ...row, fromSeq: piece.fromSeq, toSeq: piece.toSeq }))
}

/**
 * surface → R1 blocks（只读；eventOf/deriveMessage 由调用方注入）。
 * 早期版本b R1：返回前做 tool-call→tool-result 的 provenance 配对补齐
 *  （callId 经既有 `toolCallIds`/`toolCallId`），配对不出 ⇒ tool-result 保持 resolved:false。
 * 早期版本b R2：`extractOpts.assistantTextScan=true` ⇒ 启用第 4 类识别层
 *  （助手正文/报告正文按正文唯一链号解析；多链/无链 ⇒ unresolved，fail-closed）。
 */
export function blocksFromSurface(nodes, eventOf, deriveMessage, extractOpts) {
  try {
    if (!Array.isArray(nodes)) return { ok: false, blocks: [], reason: 'no-nodes' }
    const extract = isObject(extractOpts) ? extractOpts : {}
    const blocks = nodes.map((node) => {
      const event = typeof eventOf === 'function' ? eventOf(node.seq) : undefined
      let message = null
      if (typeof deriveMessage === 'function' && event !== undefined) {
        try { message = deriveMessage(event) } catch { message = null }
      }
      return blockOfSurfaceNode(node, message, event, extract)
    })
    return { ok: true, blocks: annotateBlockProvenance(blocks, { pathOwnership: extract.pathOwnership }), reason: '' }
  } catch (error) {
    return { ok: false, blocks: [], reason: `surface-error:${errorText(error).slice(0, 120)}` }
  }
}

/**
 * 机械卡片文本。两种口径（早期版本/M5.2 R2）：
 *  - **anchorOnly + opts.anchor = {from,to,tokens,cards}**（生产本地切，锚点信息由 selectLocalCut 的
 *    plan 带出）⇒ 一行锚点 `↳ 已折叠 seq A..B（≈Nk tok；含旧卡 M 张）｜原日志可回捞`：
 * 无 preamble、无逐块摘录、不复制任何旧卡文本（禁递归）；
 *  - 旧口径（anchorOnly=false，或宿主 compactNow 回退路径拿不到切段描述）：固定头 + ≤cardMaxLines
 * 行摘录 + 折叠计数（R1 行为保留，诊断/回退用）。
 * @param {Array<object>} messages SummarizationInput.messages
 * @param {object} [opts]
 * @returns {string}
 */
export function mechanicalCardText(messages, opts = {}) {
  const cfg = { ...DEFAULT_M5_BEHAVIOR_OPTS, ...(isObject(opts) ? opts : {}) }
  if (cfg.anchorOnly === true && isObject(cfg.anchor)) return buildAnchorCardText(cfg.anchor)
  const lines = [M5_CARD_PREAMBLE]
  let written = 0
  let total = 0
  for (const raw of Array.isArray(messages) ? messages : []) {
    if (!isObject(raw)) continue
    const content = Array.isArray(raw.content) ? raw.content : []
    const role = textOf(raw.role) || 'assistant'
    for (const block of content) {
      if (!isObject(block)) continue
      const isText = block.type === 'text' && typeof block.text === 'string'
      const isCall = block.type === 'tool-call'
      if (!isText && !isCall) continue
      total += 1
      if (written >= cfg.cardMaxLines) continue
      const body = isCall ? `→ tool ${textOf(block.name) || '?'}` : block.text
      lines.push(`- ${role}: ${body.replace(/\s+/g, ' ').trim().slice(0, cfg.cardBlockChars)}`)
      written += 1
    }
  }
  if (total > written) lines.push(`- … 共 ${total} 块，省略 ${total - written} 块`)
  return lines.join('\n')
}

/** 机械 SummaryResult（契约允许非 LLM 摘要；provider/model 如实标 m5-local/mechanical）。 */
export function mechanicalSummaryResult(input, opts = {}) {
  const messages = isObject(input) && Array.isArray(input.messages) ? input.messages : []
  return { summary: [{ type: 'text', text: mechanicalCardText(messages, opts) }], provider: 'm5-local', model: 'mechanical' }
}

/** 选本地小切计划（复用 R1 内核的守卫/配对/长尾/预算规则）。 */
export function selectLocalCut(blocks, opts = {}) {
  const cfg = { ...DEFAULT_M5_BEHAVIOR_OPTS, ...(isObject(opts) ? opts : {}) }
  const plan = planCut(blocks, cfg.cardMaxTokens, cfg)
  if (plan.ok !== true) return { ok: false, reason: plan.reason ?? 'plan-failed', plan }
  const start = Number(plan.cut.from)
  const end = Number(plan.cut.to)
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { ok: false, reason: 'bad-range', plan }
  return { ok: true, start, end, savedTokens: plan.savedTokens, cardTokens: plan.card.tokens, plan }
}

/**
 * H2（2026-12-03）：hard 段 seq 在执行前**按当前 surface 重定位**为宿主认的**数字** seq。
 *
 * 为什么需要：`planHardSegments` 的段 `from`/`to` 是 **block id（字符串）**
 * （`blockOfSurfaceNode` 用 `String(seq)`，`compress-engine.js` 段对象直接取 `span[0].id`）；
 * 而宿主 `compactRegion` 用 `session.surface.nodes.indexOf(start)` **严格比较数字 seq**
 * （`dsh-compaction-basic/lib/index.js`：找不到即抛
 * `compactRegion: start seq N not found in surface`）⇒ 字符串 `'7946'` 永远找不到 ⇒ 真机
 * hard 每段都失败、`cutBlocks:0`（H1 根因 2；`selectLocalCut` 在 `:459-461` 有 `Number(...)`，
 * 而 R2-A 的 `hardCutOf` 绕过了那一步）。
 *
 * 重定位口径（⛔ 不是简单 `Number(from)`）：
 *  - 段的 seq 在**当前** surface 上 ⇒ 直接用该 surface 上的 seq（数字）；
 *  - 不在 ⇒ 按「切前快照 vs 当前 surface」的**相对偏移**重定位（切前 `fromIndex` 之前已被
 *    折叠掉的事件数 ≤ 已切段数）。这样既挡住类型错误，也挡住并发落新事件/前序段重排造成的漂移；
 *    重定位后仍找不到（该段已被别处折叠）⇒ 返回 `null`，调用方记 `failedSegments` 继续其余段，
 *    ⛔ 不静默、不伪造成功。
 *
 * @param {Array<number>} nodes 当前 surface 的 seq 列表（**数字**，宿主同源）
 * @param {{from:string|number,to:string|number,fromIndex?:number,toIndex?:number}} segment 切前段
 * @param {number} foldedBefore 切前快照前 `fromIndex` 之前已被前序段折叠掉的事件数（新事件 = 负向）
 * @returns {{start:number,end:number,shifted:boolean}|null} 重定位后的数字区间；不可用 ⇒ null
 */
export function relocateSegmentOnSurface(nodes, segment, foldedBefore = 0) {
  if (!Array.isArray(nodes) || !isObject(segment)) return null
  const seqSet = new Set(nodes.filter((seq) => Number.isInteger(seq)))
  const direct = (value) => {
    const raw = textOf(value)
    if (!/^\d+$/u.test(raw)) return null
    const num = Number(raw)
    return seqSet.has(num) ? num : null
  }
  const start = direct(segment.from)
  const end = direct(segment.to)
  if (start !== null && end !== null) return { start, end, shifted: false }
  // 类型/漂移兜底：按切前 index 在当前 surface 上重定位（偏移 = 已被折叠的事件数）。
  if (!Number.isInteger(segment.fromIndex) || !Number.isInteger(segment.toIndex)) return null
  const offset = Number.isInteger(foldedBefore) ? foldedBefore : 0
  const fromIndex = segment.fromIndex - offset
  const toIndex = segment.toIndex - offset
  if (fromIndex < 0 || toIndex < fromIndex || toIndex >= nodes.length) return null
  const relocatedStart = nodes[fromIndex]
  const relocatedEnd = nodes[toIndex]
  if (!Number.isInteger(relocatedStart) || !Number.isInteger(relocatedEnd)) return null
  return { start: relocatedStart, end: relocatedEnd, shifted: true }
}

/**
 * 本地小切"结构性无可切"原因码（fail-closed 语义：不切 ≠ 失败）。
 * 这些原因不记 fallback 噪音；真正异常/失败（`local-cut-failed:*` / `surface-error:*` 等）才如实记 fallback。
 */
/**
 * 早期版本 M：多切段证据聚合（纯函数；供报告 ⑥⑦⑧⑨ 与事件字段单一来源）。
 * 汇总块数/字节/类型分布/归属计数/无归属/时间戳/用户消息/重复注入；锚点卡行/切段 tokens 累加。
 * @param {Array<object>} passes localCut 成功结果数组（每个含 evidence/cut/card）
 * @returns {object}
 */
export function mergeMilestoneCutEvidenceOf(passes) {
  const rows = Array.isArray(passes) ? passes.filter((pass) => isObject(pass?.evidence)) : []
  if (rows.length === 0) {
    return {
      cutBlocks: 0, cutTypes: {}, bytesCut: 0, cutTokens: 0,
      attribution: { targetChain: 0, otherChain: 0, unattributed: 0, system: 0 },
      unattributed: { blocks: 0, chars: 0, tokens: 0 },
      timestamps: { available: 0, missing: 0, source: 'event.time' },
      userMessagesCut: 0, verbatimUserMessagesCut: 0, duplicateInjectionsCut: 0, latestInjectionsCut: 0,
      keptLatestInjections: [], anchorLines: 0, keptRecentRounds: 0, savedTokens: 0, anchorCard: '',
      targetChainId: '', targetChainTerminal: false, invalidation: '',
      // 早期版本-F4-2：每轮标注消费证据（只读计数；多 pass 合并）。
      annotationAttribution: {
        rounds: 0, blocks: 0, target: 0, other: 0, noOwner: 0, unresolved: 0, fallback: 0, sharedPending: 0, protected: 0,
      },
    }
  }
  const out = {
    mode: rows[0].evidence.mode ?? 'milestoneCut',
    targetChainId: textOf(rows[0].evidence.targetChainId),
    targetChainTerminal: rows[0].evidence.targetChainTerminal === true,
    invalidation: '',
    cutBlocks: 0,
    cutTypes: {},
    bytesCut: 0,
    cutTokens: 0,
    attribution: { targetChain: 0, otherChain: 0, unattributed: 0, system: 0 },
    unattributed: { blocks: 0, chars: 0, tokens: 0 },
    timestamps: { available: 0, missing: 0, source: 'event.time' },
    userMessagesCut: 0,
    verbatimUserMessagesCut: 0,
    duplicateInjectionsCut: 0,
    latestInjectionsCut: 0,
    keptLatestInjections: [],
    anchorLines: 0,
    anchorCard: '',
    keptRecentRounds: 0,
    savedTokens: 0,
    // 早期版本-F4-2：每轮标注消费证据（只读计数；多 pass 合并）。
    annotationAttribution: {
      rounds: 0, blocks: 0, target: 0, other: 0, noOwner: 0, unresolved: 0, fallback: 0, sharedPending: 0, protected: 0,
    },
  }
  for (const pass of rows) {
    const e = pass.evidence
    out.cutBlocks += Number.isFinite(e.cutBlocks) ? e.cutBlocks : 0
    out.bytesCut += Number.isFinite(e.bytesCut) ? e.bytesCut : 0
    out.savedTokens += Number.isFinite(pass.savedTokens) ? pass.savedTokens : 0
    out.cutTokens += Number.isFinite(pass.cut?.tokens) ? pass.cut.tokens : 0
    for (const [kind, count] of Object.entries(isObject(e.cutTypes) ? e.cutTypes : {})) {
      if (!Number.isFinite(count)) continue
      out.cutTypes[kind] = (out.cutTypes[kind] ?? 0) + count
    }
    for (const key of Object.keys(out.attribution)) {
      const count = isObject(e.attribution) && Number.isFinite(e.attribution[key]) ? e.attribution[key] : 0
      out.attribution[key] += count
    }
    if (isObject(e.unattributed)) {
      for (const key of ['blocks', 'chars', 'tokens']) {
        if (Number.isFinite(e.unattributed[key])) out.unattributed[key] += e.unattributed[key]
      }
    }
    if (isObject(e.timestamps)) {
      out.timestamps.available += Number.isFinite(e.timestamps.available) ? e.timestamps.available : 0
      out.timestamps.missing += Number.isFinite(e.timestamps.missing) ? e.timestamps.missing : 0
    }
    out.userMessagesCut += Number.isFinite(e.userMessagesCut) ? e.userMessagesCut : 0
    out.verbatimUserMessagesCut += Number.isFinite(e.verbatimUserMessagesCut) ? e.verbatimUserMessagesCut : 0
    out.duplicateInjectionsCut += Number.isFinite(e.duplicateInjectionsCut) ? e.duplicateInjectionsCut : 0
    out.latestInjectionsCut += Number.isFinite(e.latestInjectionsCut) ? e.latestInjectionsCut : 0
    out.anchorLines += Number.isFinite(e.anchorLines) ? e.anchorLines : 0
    out.anchorCard = out.anchorCard === '' ? textOf(e.anchorCard) : `${out.anchorCard}\n${textOf(e.anchorCard)}`
    if (Number.isFinite(e.keptRecentRounds)) out.keptRecentRounds = Math.max(out.keptRecentRounds, e.keptRecentRounds)
    if (Array.isArray(e.keptLatestInjections) && e.keptLatestInjections.length > 0) {
      out.keptLatestInjections = e.keptLatestInjections
    }
    // 早期版本-F4-2：每轮标注消费证据多 pass 合并（只读计数；字段白名单见 compressionPerformedEventOf）。
    if (isObject(e.annotationAttribution)) {
      for (const key of Object.keys(out.annotationAttribution)) {
        const count = Number.isFinite(e.annotationAttribution[key]) ? e.annotationAttribution[key] : 0
        out.annotationAttribution[key] += count
      }
    }
  }
  return out
}

const STRUCTURAL_LOCAL_REASONS = new Set([
  'no-session', 'no-nodes', 'no-blocks', 'invalid-blocks', 'no-candidates', 'no-safe-boundary',
  'no-safe-range', 'too-small', 'long-tail', 'budget-exceeded', 'budget-too-small', 'no-valid-span',
  'bad-range', 'engine-disabled',
  // R2-1：宿主 framed 口径下「收益 ≤0」的小段（宿主必拒）——
  // 结构性零切，不记 fallback 噪音、不伪造成功。
  'framed-not-smaller',
  // F11/R5：硬切结构性零切（无最新真实用户回合/无可切范围）——
  // 不记 fallback 噪音、不伪造成功；调用方按结构化 code 返回。
  'no-latest-user', 'no-hard-cut-range',
])

/**
 * A 档保留裁剪候选 kind 单一来源（2026-12-01 新口径；`superagent_compress({action:"trim"})`）。
 *
 * 保留集合 = `text`（真实用户原文 + 助手正文/思考随消息块保留）+ `system` + `pinned`/结构守卫
 * （首段、最新真实用户回合、最近 keepRounds 轮（默认 3））；本集合是**可裁**集合：旧工具调用/工具结果、注入 instruction、
 * 旧 checkpoint（官方 pinned checkpoint 仍由 pinned 守卫保留）。
 * ⛔ 不含 `text`/`system`/`card`：A 档正文永不进候选；旧 M5 卡只经 `mergeCards` 并入相邻切段（防循环）。
 */
const A_TIER_TRIM_CUT_KINDS = Object.freeze(['instruction', 'skill-catalog', 'tool-call', 'tool-result', 'checkpoint'])

/**
 * A 档保留裁剪 cutOpts **单一来源构造器**（T-20261205-621 R2；模块级导出）。
 *
 * 为什么存在：m179 测试曾手抄一份 `TRIM_PLAN_OPTS` 镜像（写死 `keepRounds:3`）⇒ 产品改成
 * `hostOpts.keepRounds` 取数后，镜像仍写 3；当前恰好一致 ⇒ 测试绿但**测的不是产品实际取数**
 * （埋雷；ENV-24 同理）。提成模块级导出后，产品 `aTierTrimOf` 与该测试用**同一来源**，
 * `host.config` 覆盖（如 `keepRounds`）在两侧同时生效；mutation 回退构造器 ⇒ 测试按名变红。
 *
 * 取数口径＝`createBehaviors` 内 `optsOf(host)`（`DEFAULT_M5_BEHAVIOR_OPTS` + `host.config` 覆盖）；
 * 返回对象与改前 `aTierTrimOf` 内联 `cutOpts` **逐字段一致**（纯重构 + additive export，行为零变化）。
 * `nowMs` 非有限值 ⇒ 回落 `Date.now()`（与 `aTierTrimOf` 原口径逐字一致）。
 *
 * @param {object|null|undefined} host 薄壳 host（只读 `host.config`）
 * @param {number} [nowMs] 本次调用时间（epoch ms）
 * @returns {Readonly<object>} 冻结的 cutOpts（浅冻结；内部数组由引擎 `resolveOpts` 复制后使用）
 */
export function aTierTrimCutOptsOf(host, nowMs) {
  const hostOpts = { ...DEFAULT_M5_BEHAVIOR_OPTS, ...(isObject(host?.config) ? host.config : {}) }
  const stamp = Number.isFinite(nowMs) ? nowMs : Date.now()
  return Object.freeze({
    hardCut: false,
    milestoneCut: false,
    manualCut: false,
    provenanceCut: false,
    userVerbatimCut: false,
    targetChainId: '',
    cutKinds: [...A_TIER_TRIM_CUT_KINDS],
    protectedKinds: ['system'],
    floorKinds: [],
    keepHeadBlocks: 1,
    keepFirstUser: true,
    keepRounds: hostOpts.keepRounds,
    unattributedFloorMs: 0,
    nowMs: stamp,
    longTail: false,
    anchorOnly: true,
    mergeCards: true,
    dedupeInjections: false,
    cardMaxTokens: hostOpts.cardMaxTokens,
    minCutTokens: hostOpts.minCutTokens,
  })
}

/**
 * A 档保留裁剪：单 pass 切段统计（纯函数；trim 不走 milestone/hardCut 证据通道，
 * 从 planCut 的 `removed`/`cut`/`card` 事实推导；⛔ 不伪造，不可得 ⇒ 0/null）。
 * @param {Array<object>} blocks 规划时 surface blocks
 * @param {object|null} plan `planCut` 成功结果
 * @returns {{cutBlocks:number, cutTypes:object, bytesCut:number, userMessagesCut:number,
 *   blocksBefore:number, savedTokens:number, cutTokens:number, cardTokens:number}}
 */
function aTierTrimPassStatsOf(blocks, plan) {
  const removed = new Set(Array.isArray(plan?.removed) ? plan.removed : [])
  const span = (Array.isArray(blocks) ? blocks : []).filter((block) => removed.has(block.id))
  const cutTypes = {}
  let bytesCut = 0
  let userMessagesCut = 0
  for (const block of span) {
    cutTypes[block.kind] = (cutTypes[block.kind] ?? 0) + 1
    bytesCut += textOf(block.text).length
    if (block.role === 'user' && block.kind === 'text') userMessagesCut += 1
  }
  return {
    cutBlocks: span.length,
    cutTypes,
    bytesCut,
    userMessagesCut,
    blocksBefore: Array.isArray(blocks) ? blocks.length : 0,
    savedTokens: Number.isFinite(plan?.savedTokens) ? plan.savedTokens : 0,
    cutTokens: Number.isFinite(plan?.cut?.tokens) ? plan.cut.tokens : 0,
    cardTokens: Number.isFinite(plan?.card?.tokens) ? plan.card.tokens : 0,
  }
}

/**
 * 行为工厂：A1 薄壳通过 `behaviors` 调用。宿主能力全注入（真机/假 ctx 同构）：
 *  deps = { ctx, measure(agent), switchOf(agent), record(agent, {mode,reason,result,before,after,fallback,cards}),
 *           deriveMessage(event), now(), trace(line),
 *           chainCutFacts(agent)       // 早期版本b/R2：只读链事实
 *                                      //   {chainFacts:{chainId:{status,archived}}, archiveDir,
 *                                      //    pathOwnership, ticketChains, verbatims}
 *                                      //   （state.chains 六态归一 + <archiveDir>/C-<chainId>.md 存在性；
 *                                      //    早期版本 R2-2 + ticketChains 票→链唯一映射；缺省 null）
 *           roundAnnotationIndex(agent) // 早期版本-F4-2：每轮标注只读索引（F4-1 buildRoundAnnotationIndex 结果；
 *                                      //   缺省/失败 ⇒ null = 等价无标注，走 provenance 内容推断 fallback）
 *         }
 */
export function createBehaviors(deps = {}) {
  const trace = typeof deps.trace === 'function' ? deps.trace : () => undefined
  const now = typeof deps.now === 'function' ? deps.now : () => new Date().toISOString()
  const optsOf = (host) => ({ ...DEFAULT_M5_BEHAVIOR_OPTS, ...(isObject(host?.config) ? host.config : {}) })
  const measureOf = (agent) => {
    try { return typeof deps.measure === 'function' ? deps.measure(agent) : null } catch { return null }
  }
  const switchOf = async (agent) => {
    try { return typeof deps.switchOf === 'function' ? await deps.switchOf(agent) : 'm5' } catch { return 'stock' }
  }
  /**
   * 早期版本 M 环：本地机械切**不再有开关**——
   * 里程碑（链终态**默认执行**，早期版本 U 删占比门槛）触发即按链 provenance 全切；旧的临时安全关已由控制面
   * （唯一触发点 + 按链 fail-closed + 保留项 + 时间地板）替代并删除。
   */
  /** per-agent 「本轮已切过的最新真实用户块 id」记忆（缺省内存 WeakMap；R3 可注入 state 持久化实现）。 */
    // 早期版本 M 追加2：里程碑压缩总开关已删除（并入 M5 常开）；早期版本 U：占比门槛也删除（默认 cut）。
  /** 宿主上下文窗口（tokenMeter.contextPressure().contextWindow；读不到 ⇒ undefined，不猜）。 */
  const windowOf = (agent) => {
    try { return typeof deps.windowOf === 'function' ? deps.windowOf(agent) : undefined } catch { return undefined }
  }
  /** 审计事件（里程碑成功/失败/读不到窗口等事实；默认 no-op）。 */
  const audit = async (agent, event) => {
    try {
      if (typeof deps.audit === 'function') await deps.audit(agent, event)
    } catch (error) {
      trace(`m5 audit failed: ${errorText(error).slice(0, 120)}`)
    }
  }
  /**
   * 早期版本b R2：**只读**链事实（`{chainFacts, archiveDir}`）——
   * `chainFacts[chainId] = {status, archived}`（status 按 status-normalize 六态归一、终态等价 failed 族读作
   * 'needs_you'（R3：⛔ 不再伪造 'failed' 状态值）；archived = `<archiveDir>/C-<chainId>.md` 存在性）。由 `m5-compaction-engine` 复用
   * `state.chains` + `archive-store` 只读判定后注入；⛔ 不新增写路径。读不到/未注入 ⇒ null
   * （fail-closed：不放开任何 provenance 候选，tool 对切语义不变）。
   */
  const chainCutFactsOf = async (agent) => {
    try {
      return typeof deps.chainCutFacts === 'function' ? await deps.chainCutFacts(agent) : null
    } catch (error) {
      trace(`m5 chainCutFacts read failed (treat none): ${errorText(error).slice(0, 120)}`)
      return null
    }
  }
  /**
   * 早期版本-F4-2：每轮标注消费的**单次只读**接入。
   *
   * `deps.roundAnnotationIndex(agent)`（生产=provider 用 state+mapping 调 F4-1 `buildRoundAnnotationIndex`）
   * **每次 cut 只读一次**（在 `milestoneChainCutOf` 多 pass 循环之前取），多 pass 复用同一份；
   * 缺省/异常/坏索引 ⇒ null（等价无标注 ⇒ 既有 provenance 内容推断 fallback，fail-closed 不放大切割面）。
   * 另按 agent 会话再核一次 `sessionId`（F4-1 交接 §8：同号轮跨会话不混；空 sessionId=旧行兼容）。
   *
   * X3②（R2）**node 实时切割**——消费两个来源，白名单**同时**放行 `'state'` 与 `'node'`：
   *  - `'node'`（主）：`node-live-rounds.js#nodeRoundAnnotationsOf` 由 provider 在同一处只读索引内算出
   *    （surface nodes + `deriveEventMessage` + provenance）；账本空/标记失效时仍能切；
   *  - `'state'`（兜底）：F4-2 账本标注，**保留不删**；
   *  - `'mapping'` 兜底行建 seq/时间 ⇒ 继续 fail-closed 丢弃。
   *
   * **消歧语义（node 优先、区间不重叠）**：合并后的行按 `fromSeq` 升序；与**已收 node 行** seq 区间
   * 有交叠的 `state` 行**整行丢弃**（同一批块只留一条标注 ⇒ engine `roundAnnotationAt` 首个命中即返回，
   * ⛔ 双标注歧义）；不交叠的 state 行照常保留（node 无该轮 ⇒ 用 state）。
   * 两处都无 ⇒ 行为层不传标注 ⇒ engine 既有 provenance/时间地板（⛔ 改保护清单）。
   * @param {object} agent
   * @returns {Promise<Array<object>|null>} `source:'node'|'state'` 且有合法 seq 区间的标注行
   */
  const roundAnnotationsOf = async (agent) => {
    let index = null
    try {
      index = typeof deps.roundAnnotationIndex === 'function' ? await deps.roundAnnotationIndex(agent) : null
    } catch (error) {
      trace(`m5 roundAnnotationIndex read failed (treat none): ${errorText(error).slice(0, 120)}`)
      return null
    }
    if (!isObject(index) || index.ok !== true || !Array.isArray(index.byRange)) return null
    const sessionId = textOf(agent?.session?.id) || textOf(agent?.id)
    return roundAnnotationsForOf(index.byRange, sessionId)
  }
  const record = async (agent, row) => {
    try { if (typeof deps.record === 'function') await deps.record(agent, row) } catch (error) { trace(`m5 record failed: ${errorText(error).slice(0, 120)}`) }
  }
  const blocksOfAgent = (agent, extractOpts) => {
    const session = agent?.session
    if (session === undefined) return { ok: false, blocks: [], reason: 'no-session' }
    const measurement = measureOf(agent)
    const nodes = Array.isArray(measurement?.nodes) ? measurement.nodes : Array.isArray(session?.surface?.nodes) ? session.surface.nodes.map((seq) => ({ seq, heuristicTokens: 0 })) : []
    return blocksFromSurface(nodes, typeof session.eventAt === 'function' ? (seq) => session.eventAt(seq) : undefined, typeof deps.deriveMessage === 'function' ? deps.deriveMessage : undefined, extractOpts)
  }
  /**
   * 本次本地切段的锚点描述（早期版本/M5.2 R2）：宿主 `compactRegion` 内部
   * 动态派发 `this.summarize` 与我们的调用是同一条同步链路（首个 await 之前不 yield）⇒ per-host
   * 单槽位即可把 seq 区间/规模/旧卡数传给 summarize；调用结束（含异常）一律清理。
   */
  const pendingAnchors = new WeakMap()
  const anchorOfPlan = (selected) => {
    const plan = isObject(selected?.plan) ? selected.plan : {}
    const links = Array.isArray(plan.card?.links) ? plan.card.links : []
    return {
      from: plan.cut?.from ?? selected?.start,
      to: plan.cut?.to ?? selected?.end,
      tokens: Number.isFinite(plan.cut?.tokens) ? plan.cut.tokens : (Number.isFinite(plan.card?.tokens) ? plan.card.tokens : 0),
      cards: Number.isInteger(plan.card?.mergedCards) ? plan.card.mergedCards : 0,
      // 早期版本b R2：终态+已归档链的报告链接行（逐链一行；无 ⇒ 不带 links）。
      ...(links.length === 0 ? {} : { links }),
    }
  }
  const rememberPendingAnchor = (host, anchor) => { if (isObject(host)) pendingAnchors.set(host, anchor) }
  const forgetPendingAnchor = (host) => { if (isObject(host)) pendingAnchors.delete(host) }
  const pendingAnchorOf = (host) => (isObject(host) ? pendingAnchors.get(host) : undefined)
  /**
   * 早期版本 M：本地切**规划**（只读；不执行 compactRegion）。
   * 供 `localCut` 与里程碑多段循环共用（多段循环先规划判重，避免表面不变时重复执行同一区间）。
   */
  const planLocalCutOf = async (agent, extraOpts) => {
    const baseOpts = { ...optsOf(extraOpts?.host), ...(isObject(extraOpts) ? extraOpts : {}) }
    // 早期版本b R2：只读链事实（state.chains 归一 + <archiveDir>/C-*.md 存在性）喂
    // 资格谓词；里程碑模式额外用 `verbatims`（链原话）识别触发链用户原文。
    // 读不到 ⇒ 不传 chainFacts（fail-closed：不放开 provenance 候选）。
    const cutFacts = baseOpts.provenanceCut === false ? null : await chainCutFactsOf(agent)
    // 早期版本 U 环：路径/任务键归属 —— 任意工具调用参数或
    // 工具结果命中该链 contextRefs 路径 / 任务固定 key ⇒ 归该链（里程碑随链全切，不等 3 轮/3h 时间地板）。
    const pathOwnership = Array.isArray(cutFacts?.pathOwnership) ? cutFacts.pathOwnership : []
    // 早期版本 R2-2：块级内容证据 + 票号层（默认关；仅 cut 侧——即
    // provenanceCut !== false 时——开启）。票号→链唯一映射由 provider 从 `state.tickets` 同快照派生；
    // 缺表/空表/`provenanceTicketEvidence:false`（回退开关）⇒ 不传 ⇒ 票号层不生效（fail-closed，零额外候选）。
    const ticketChains = isObject(cutFacts?.ticketChains) ? cutFacts.ticketChains : null
    const planBlocks = blocksOfAgent(agent, {
      assistantTextScan: baseOpts.provenanceCut !== false,
      contentEvidenceScan: baseOpts.provenanceCut !== false,
      ...(Array.isArray(cutFacts?.verbatims) ? { chainVerbatims: cutFacts.verbatims } : {}),
      ...(pathOwnership.length > 0 ? { pathOwnership } : {}),
      ...(ticketChains !== null && baseOpts.provenanceTicketEvidence !== false && Object.keys(ticketChains).length > 0
        ? { ticketChains }
        : {}),
    })
    if (planBlocks.ok !== true) return { ok: false, reason: planBlocks.reason }
    const planOpts = {
      ...baseOpts,
      ...(isObject(cutFacts?.chainFacts) ? { chainFacts: cutFacts.chainFacts } : {}),
      ...(textOf(cutFacts?.archiveDir) !== '' ? { archiveDir: textOf(cutFacts.archiveDir) } : {}),
    }
    const selected = selectLocalCut(planBlocks.blocks, planOpts)
    if (selected.ok !== true) return { ok: false, reason: selected.reason, plan: selected.plan }
    return { ok: true, selected, blocks: planBlocks.blocks, planOpts }
  }
  /**
   * H2 统一收口（与 `selectLocalCut` 同一 `Number(...)` 口径）：宿主 `compactRegion` 只认**数字** seq
   * （`session.surface.nodes.indexOf(start)` 严格比较）⇒ 任何调用方传字符串 id 都会在宿主处
   * 「not found in surface」。非纯数字 id（如 normalizeBlocks 兜底生成的 `bN`）不 Number 化（`Number('b1')=NaN`
   * 会被宿主当成非法 seq），原样交宿主如实失败 ⇒ 走 `local-cut-failed` 分支，⛔ 不伪造。
   * R1（2026-12-03）：提升到 createBehaviors 作用域，供 `localCut`（宿主实参收口）与 `hardCutOf`
   * 段循环 / 最终 `cut.spans` **共用同一归一**（纯数字 → Number；非纯数字原样 ⇒ fail-closed 语义不变）。
   */
  const numericSeq = (value) => {
    const raw = textOf(value)
    return /^\d+$/u.test(raw) ? Number(raw) : value
  }
  /**
   * 本地机械小切（需 open turn；失败结构化，不抛）。
   * @param {object} host 薄壳 host
   * @param {object} agent 宿主 agent
   * @param {AbortSignal|undefined} signal
   * @param {string} reason 记账原因
   * @param {object} [extraOpts] 覆盖 host.config 的本次调用参数（turn/end 触发传 `{longTail:false}`）
   * @param {{key?:string, selected?:object, blocks?:Array<object>}} [meta] 记账/复用已规划结果
   */
  const localCut = async (host, agent, signal, reason, extraOpts, meta = {}) => {
    let selected = isObject(meta.selected) ? meta.selected : null
    let planBlocks = isObject(meta.planBlocks) ? meta.planBlocks : null
    if (selected === null) {
      const planned = await planLocalCutOf(agent, { ...(isObject(extraOpts) ? extraOpts : {}), host })
      if (planned.ok !== true) return { ok: false, reason: planned.reason }
      selected = planned.selected
      planBlocks = planned.blocks
    }
    const before = measureOf(agent)
    // R3 §3.8 可观测：切前会话中 M5 锚点卡数（切段并入的旧卡数由 plan.card.mergedCards 带出）⇒ 切后卡数。
    const cardsBefore = (Array.isArray(planBlocks) ? planBlocks : []).filter((block) => isObject(block) && block.kind === 'card').length
    const mergedCards = Number.isInteger(selected.plan?.card?.mergedCards) ? selected.plan.card.mergedCards : 0
    // H2/R1 统一收口：`numericSeq` 已在 createBehaviors 作用域定义（与 hardCutOf 段循环共用）。
    const cutStart = numericSeq(selected.start)
    const cutEnd = numericSeq(selected.end)
    rememberPendingAnchor(host, anchorOfPlan(selected))
    try {
      const result = await host.originals.compactRegion.call(host.engine, cutStart, cutEnd, agent, signal)
      await record(agent, {
        mode: 'm5',
        reason,
        result,
        before,
        after: measureOf(agent),
        fallback: false,
        cards: Math.max(0, cardsBefore - mergedCards + 1),
        ...(textOf(meta.key) === '' ? {} : { lastCutUserKey: textOf(meta.key) }),
      })
      return {
        ok: true,
        applied: true,
        result,
        savedTokens: selected.savedTokens,
        start: cutStart,
        end: cutEnd,
        ...(isObject(selected.plan?.evidence) ? { evidence: selected.plan.evidence } : {}),
        // R1（缺口2）：`cut.from/to` 与宿主实参 / 返回值 `start/end` **三者同源**（都取 `cutStart/cutEnd`），
        // ⛔ 不再把 `plan.cut` 里可能的原段字符串（如硬切段 id）透传给调用方。
        ...(isObject(selected.plan?.cut) ? { cut: { ...selected.plan.cut, from: cutStart, to: cutEnd } } : {}),
        ...(isObject(selected.plan?.card) ? { card: { ...selected.plan.card } } : {}),
        before,
        after: measureOf(agent),
      }
    } catch (error) {
      return { ok: false, reason: `local-cut-failed:${errorText(error).slice(0, 160)}` }
    } finally {
      forgetPendingAnchor(host)
    }
  }
  /**
   * 纯委派宿主原实现（stock 模式；早期版本/M5.2 设计卡 §3.1 #1 / §3.4「stock 仍整条委派」）。
   * officialDepth>0 ⇒ 宿主内部 `summarize` 走官方 LLM 摘要，**零本地机械改写**；不写 M5 记账。
   */
  const delegateOriginal = async (host, method, args) => {
    host.officialDepth += 1
    try {
      return await host.originals[method].apply(host.engine, args)
    } finally { host.officialDepth -= 1 }
  }
  /**
   * 官方兜底（早期版本/M5.2）：`officialDepth>0` ⇒ 宿主原实现 + 官方 summarize
   * （LLM 摘要），⛔ 不覆盖不短路。记账口径：官方路径**不计本地 cut**（cuts 不增）；只有宿主真的产出
   * 官方压缩结果时才记一条 `fallback:true + rewrite:true` 证据，宿主返回 null（无需压缩）时零记录
   * （避免每 pre-step 写 state）。异常照旧如实记 fallback 并抛出（交给宿主/conpress-tool 分类）。
   */
  const officialFallback = async (host, method, agent, args, mode) => {
    host.officialDepth += 1
    try {
      const result = await host.originals[method].apply(host.engine, args)
      if (result !== null && result !== undefined) {
        await record(agent, { mode: `${mode}-official`, result, rewrite: true, fallback: true, reason: 'official-fallback' })
      }
      return result
    } catch (error) {
      await record(agent, { mode: `${mode}-official`, fallback: true, reason: errorText(error) })
      throw error
    } finally { host.officialDepth -= 1 }
  }
  /**
   * 早期版本 M 环：**里程碑按链全切**执行体（唯一压缩触发点；去开关后核心常开）。
   *
   * @param {object} host 薄壳 host
   * @param {object} agent 宿主 agent（root/lead 会话）
   * @param {{chainId?:string, signal?:AbortSignal, nowMs?:number, unattributedFloorMs?:number}} options
   * @param {string} reason `milestone-chain-cut`（自动，链终态默认执行、无占比门槛）| `manual-chain-cut`（手动，始终允许）
   * @returns {Promise<object>} 结构化结果（成功/静默跳过/busy/失败均如实；不排队不延迟）
   */
  const milestoneChainCutOf = async (host, agent, options, reason) => {
    const trigger = reason === 'manual-chain-cut' ? 'manual' : 'milestone'
    const chainId = textOf(options?.chainId)
    const startedAt = Date.now()
    const base = { trigger, chainId, mode: 'chain-cut' }
    const sessionId = textOf(agent?.session?.id) || textOf(agent?.id)
    const eventOf = (payload) => compressionPerformedEventOf({
      trigger,
      chainId,
      mode: 'chain-cut',
      sessionId,
      ...payload,
    })
    let ratio = null
    if (trigger === 'milestone') {
      if (chainId === '') {
        await audit(agent, eventOf({ ok: false, code: 'no-chain', durationMs: Date.now() - startedAt }))
        return { ok: false, applied: false, reason: 'no-chain', ...base }
      }
      // 早期版本 U 环：**占比门槛已删除**。
      // ratio 仅作 compression/performed 审计展示；窗口/占比不可读 ⇒ ratio=null，**不阻断**（链终态默认 cut）。
      const measurement = measureOf(agent)
      const totalTokens = Number.isFinite(measurement?.totalTokens) ? measurement.totalTokens : NaN
      const contextWindow = Number(windowOf(agent))
      const windowReadable = Number.isFinite(contextWindow) && contextWindow > 0 && Number.isFinite(totalTokens)
      ratio = windowReadable ? totalTokens / contextWindow : null
    }
    const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now()
    const cutOpts = {
      milestoneCut: true,
      manualCut: trigger === 'manual',
      targetChainId: trigger === 'milestone' ? chainId : textOf(options?.chainId),
      userVerbatimCut: true,
      keepFirstUser: false,
      keepRounds: optsOf(host).keepRounds,
      // F11/R5：`mode:"milestone"`（只切已标记）传 `noUnattributedFloor`
      // ⇒ 时间地板 0：无归属正文/用户原文**原样保留**（未标记不切）；既有 trigger=milestone/manual
      // 调用不传该选项 ⇒ 3h 时间地板逐字不变。
      unattributedFloorMs: options?.noUnattributedFloor === true
        ? 0
        : (Number.isFinite(options?.unattributedFloorMs)
          ? options.unattributedFloorMs
          : 3 * 60 * 60 * 1000),
      nowMs,
      longTail: false,
      // 早期版本-F3B：**checkpoint 只保护、不当地板**。
      // 引擎默认 floorKinds=['checkpoint','card']（compress-engine DEFAULTS；mergeCards 再把 card 滤掉）⇒
      // 候选扫描区间被压到「最后一个 checkpoint 之前」。DSH 兜底自动压缩在 surface 头部留下 checkpoint 时，
      // 该区间只剩受保护 system 块 ⇒ attempts=[] ⇒ 恒 no-candidates（真机 B 根因，F3 判别实锤）。
      // 显式清空扫描下界：checkpoint **内容**仍由 protectedKinds + pinned 守卫零切（只解除切点不得越过它的限制）。
      floorKinds: [],
      cutKinds: [],
      anchorOnly: true,
      mergeCards: true,
      dedupeInjections: true,
      provenanceCut: true,
    }
    // 早期版本-F4-2：每轮标注优先、内容推断 fallback ——
    // **单次 cut 只读一次**索引（多 pass 复用同一份）；缺省/失败 ⇒ 不传 = 旧行为逐字不变。
    const roundAnnotations = await roundAnnotationsOf(agent)
    if (roundAnnotations !== null) cutOpts.roundAnnotations = roundAnnotations
    const beforeMeasurement = measureOf(agent)
    const beforeTokens = Number.isFinite(beforeMeasurement?.totalTokens) ? beforeMeasurement.totalTokens : null
    // 早期版本 M：一次里程碑压缩可能包含多个不连续切段（最新注入/最近 3 轮把旧内容切成多段）
    // ⇒ 逐步多次 compactRegion（每次后重读 surface），直到无候选/表面不再变化。
    // P2-C C2-1：上限由固定 8 改为**动态有界 32**（只换上限来源；终止仍由
    // 既有「无候选 / framed 下限 / surface-unchanged / 会话级失败」决定；`host.config` 仅测试可覆盖）。
    const MAX_CUT_PASSES = normalizedCutMaxPasses(optsOf(host).milestoneCutMaxPasses)
    const passes = []
    const seenSignatures = new Set()
    // R2-1：**单 pass 失败只跳过该 run**，不得整体 break。
    // 失败段进 `excludedRanges` ⇒ 下一轮规划跳过它、继续尝试下一段；signature 只在**成功后**登记
    // （失败也登记会让下一轮不同计划因同 signature 被误判 surface-unchanged）。
    const excludedRanges = []
    let last = null
    let lastPlanEvidence = null
    let lastFailure = null
    let failedPasses = 0
    let breakReason = 'max-passes'
    for (let pass = 0; pass < MAX_CUT_PASSES; pass += 1) {
      // 先规划：表面不变（宿主未改写/重复区间）⇒ 不再执行同一 compactRegion。
      const planned = await planLocalCutOf(agent, {
        ...cutOpts,
        host,
        ...(excludedRanges.length === 0 ? {} : { excludeRanges: excludedRanges }),
      })
      if (planned.ok !== true) {
        // 零成功后以最后一条真实失败为准：⛔ 不把「所有 run 都被排除后的 no-candidates/excluded」
        // 伪装成结构性无候选（宿主失败必须如实上报）。
        last = passes.length === 0 && lastFailure !== null ? lastFailure : { ok: false, reason: planned.reason }
        // 早期版本-F4-2：零切/结构性原因也保留规划证据（annotationAttribution 可审计；⛔ 不伪造成功）。
        if (isObject(planned.plan?.evidence)) lastPlanEvidence = planned.plan.evidence
        breakReason = textOf(planned.reason) || 'plan-failed'
        break
      }
      const signature = `${planned.selected.start}:${planned.selected.end}`
      if (seenSignatures.has(signature)) { last = { ok: false, reason: 'surface-unchanged' }; breakReason = 'surface-unchanged'; break }
      const local = await localCut(host, agent, options?.signal, reason, cutOpts, {
        selected: planned.selected,
        planBlocks: planned.blocks,
      })
      if (local.ok !== true) {
        last = local
        lastFailure = local
        failedPasses += 1
        // R2-1：失败 reason 落 trace（`compression/performed` 事件 schema 冻结：多 pass 明细只进
        // 日志/trace，⛔ 不新增任何事件字段）。
        trace(`m5 milestone cut pass ${pass + 1}/${MAX_CUT_PASSES} failed run ${signature}: ${textOf(local.reason).slice(0, 180)} (skip run, continue)`)
        // 会话级失败（无 open turn/忙/锁）：继续只会重复失败 ⇒ 收尾（这不是「单 run」失败）。
        if (/no open turn|busy|locked|in-flight/iu.test(textOf(local.reason))) { breakReason = textOf(local.reason); break }
        excludedRanges.push({ from: String(planned.selected.start), to: String(planned.selected.end) })
        continue
      }
      seenSignatures.add(signature)
      passes.push(local)
      last = local
    }
    const durationMs = Date.now() - startedAt
    // C2-1-c：多 pass 明细 + 耗时**只落 trace/日志**（事件 schema 冻结，
    // `compression/performed` 字段零变化）；trace 供 R3 复放/排障核对有界/终止/跳过。
    trace(`m5 milestone cut passes ok=${passes.length} fail=${failedPasses} cap=${MAX_CUT_PASSES} break=${breakReason} elapsedMs=${durationMs}`)
    if (passes.length > 0) {
      const lastPass = passes[passes.length - 1]
      const afterTokens = Number.isFinite(lastPass.after?.totalTokens) ? lastPass.after.totalTokens : null
      const measuredShadowed = beforeTokens !== null && afterTokens !== null ? Math.max(0, beforeTokens - afterTokens) : null
      const evidence = mergeMilestoneCutEvidenceOf(passes)
      const shadowedTokenCount = measuredShadowed !== null
        ? measuredShadowed
        : (Number.isFinite(evidence.savedTokens) ? evidence.savedTokens : 0)
      const compactionId = passes.map((pass) => textOf(pass.result?.compactionId) || textOf(pass.result?.id)).filter((id) => id !== '').at(-1) ?? ''
      const cardText = passes.map((pass) => textOf(pass.card?.text)).filter((text) => text !== '').join('\n')
      await audit(agent, eventOf({
        ok: true,
        ...(compactionId === '' ? {} : { compactionId }),
        shadowedTokenCount,
        durationMs,
        ...(Number.isFinite(ratio) ? { ratio } : {}),
        blocksCut: evidence.cutBlocks,
        bytesCut: evidence.bytesCut,
        cutTypes: evidence.cutTypes,
        unattributedBlocksCut: evidence.unattributed?.blocks,
        userMessagesCut: evidence.userMessagesCut,
        anchorLines: evidence.anchorLines,
        keptRecentRounds: evidence.keptRecentRounds,
        duplicateInjectionsCut: evidence.duplicateInjectionsCut,
        // 早期版本-F4-2：每轮标注消费证据（只读计数；事件白名单字段，⛔ 不新增 kind；K8 四要素不变）。
        annotationAttribution: evidence.annotationAttribution,
      }))
      await record(agent, {
        mode: 'm5',
        reason,
        result: lastPass.result,
        before: beforeMeasurement,
        after: lastPass.after,
        fallback: false,
        cards: passes.length,
      })
      return {
        ok: true,
        applied: true,
        ...base,
        compactionId: compactionId === '' ? null : compactionId,
        shadowedTokenCount,
        beforeTokens,
        afterTokens,
        // F11/R5：切/未切统计（块数事实；不可得 ⇒ null，⛔ 不编造）。
        blocksBefore: Array.isArray(beforeMeasurement?.nodes) ? beforeMeasurement.nodes.length : null,
        blocksAfter: Array.isArray(lastPass.after?.nodes) ? lastPass.after.nodes.length : null,
        keptBlocks: Array.isArray(beforeMeasurement?.nodes)
          ? Math.max(0, beforeMeasurement.nodes.length - (Number.isFinite(evidence.cutBlocks) ? evidence.cutBlocks : 0))
          : null,
        evidence,
        card: { text: cardText, tokens: 0, mergedCards: 0, links: [] },
        cut: {
          from: passes[0].start,
          to: lastPass.end,
          tokens: evidence.cutTokens,
          spans: passes.map((pass) => ({ from: pass.start, to: pass.end })),
        },
        passes: passes.length,
        result: lastPass.result,
        ratio,
        durationMs,
      }
    }
    const busy = /no open turn|busy|locked|in-flight/iu.test(textOf(last?.reason))
    // 早期版本 U 环：cut 为空（结构性无可切）⇒ 已写 compression/performed 事件；调用方（compress-tool）
    // 据此**不注入噪声行**（K8 一行注入仅在有裁剪量时）。这些原因不记 fallback 噪音。
    const structural = STRUCTURAL_LOCAL_REASONS.has(last?.reason)
    await audit(agent, eventOf({
      ok: false,
      code: busy ? 'compaction-busy' : (last?.reason || 'chain-cut-failed'),
      durationMs,
      ...(Number.isFinite(ratio) ? { ratio } : {}),
      // 早期版本-F4-2：零切/结构性原因也带标注消费证据（fail-closed 可审计；无规划证据 ⇒ 不写该字段）。
      ...(isObject(lastPlanEvidence?.annotationAttribution) ? { annotationAttribution: lastPlanEvidence.annotationAttribution } : {}),
    }))
    if (!STRUCTURAL_LOCAL_REASONS.has(last?.reason) && busy !== true) {
      await record(agent, { mode: 'm5', fallback: true, reason: last?.reason })
    }
    return {
      ok: false,
      applied: false,
      ...base,
      busy,
      structural,
      code: busy ? 'compaction-busy' : (last?.reason || 'chain-cut-failed'),
      reason: last?.reason,
      // F11/R5：零切也回传规划证据（openedCount/invalidation 等；调用方据此区分「无标记内容」）。
      ...(isObject(lastPlanEvidence) ? { evidence: { ...lastPlanEvidence, cutBlocks: 0 } } : {}),
      ratio,
      durationMs,
    }
  }

  /**
   * F11/R5：**硬切**（显式 fallback 全量切）。
   *
   * `superagent_compress({action:"cut",mode:"hard"})` 消费：把「系统前缀之后、最新真实用户回合之前」的
   * 全部旧内容（旧卡/旧 checkpoint/旧注入/工具对/助手与早先用户原文）切成**多张**锚点卡
   * （compress-engine `hardCut` 模式；系统块、最新真实用户回合及其后、工具配对安全边界仍保留）。
   * **不受 compressEngine 开关限制**（真机 stock-mode 13 次失败 ⇒ 显式硬切是 fallback 入口），
   * 不要求链终态/归档；失败如实结构化（fail-soft，不伪造成功）。
   *
   * R2-A（lead 2026-12-02）：「**按段一次切到底**」——⛔ 不再靠「反复试 + MAX_CUT_PASSES(32) 兜底」。
   *  1. 切前**一次性**用引擎 `planHardSegments` 算出全部段（`from`/`to` 是切前 seq）；⛔ 每段重算
   *     （第一段切完后 seq 重排、index 全失效）；
   *  2. 按 **newest-first**（文档顺序倒序）逐段 `localCut`：与 `planCut` 既有 run 排序
   *     （`runs.sort(right.end - left.end)`）及 trim/里程碑执行顺序一致 ⇒ 前缀缓存友好、行为与改前可逐段对照；
   *  3. 遍历完即结束；`MAX_CUT_PASSES` **不再是主控**（常量本身不动：仍被 `aTierTrimOf`/里程碑使用）。
   *
   * 部分成功不冒充（R1 审阅阻断）：`partialCut = shortfallBlocks > 0 || sawFailure || touchedCap`，
   * `fullCut = !partialCut`；`breakReason`（`drained` / `segment-failed` / `session-busy` / `no-segments`）
   * 同时进返回体与 evidence。⚠ `fullCut:true` 语义 = **「所有 ≥ minCutTokens 且过宿主帧判据的段都切了」**，
   * ⛔ **不等于**「表面再无任何可切块」（`skipped` 段 = too-small / framed-not-smaller 等，见 evidence.segmentsSkipped）。
   *
   * 记账沿用既有路径：`localCut` 内 `record`（state.compressionEngine）+ `compression/performed`
   * 审计（trigger=manual、mode=hard-cut）；⛔ 不新增 state 写入。
   *
   * @param {object} host 薄壳 host
   * @param {object} agent 宿主 agent
   * @param {{chainId?:string, signal?:AbortSignal, nowMs?:number}} [options]
   * @returns {Promise<object>} 结构化结果（成功/结构性零切/busy/失败均如实）
   */
  const hardCutOf = async (host, agent, options) => {
    const startedAt = Date.now()
    const chainId = textOf(options?.chainId)
    const sessionId = textOf(agent?.session?.id) || textOf(agent?.id)
    const base = { trigger: 'manual', mode: 'hard-cut', chainId }
    const eventOf = (payload) => compressionPerformedEventOf({
      trigger: 'manual',
      chainId,
      mode: 'hard-cut',
      sessionId,
      ...payload,
    })
    const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now()
    const hostOpts = optsOf(host)
    const cutOpts = {
      hardCut: true,
      milestoneCut: false,
      manualCut: false,
      targetChainId: '',
      cutKinds: null,
      protectedKinds: ['system'],
      floorKinds: [],
      keepHeadBlocks: 1,
      keepFirstUser: false,
      // hard ⊃ trim：最近 keepRounds 轮内只保「用户原话 + 助手正文/思考」，工具对/注入照切。
      // ⛔ 不可硬编码 0：`planLocalCutOf` 合并顺序 `{...optsOf(host), ...cutOpts}` ⇒ 此处值覆盖
      // host.config；`keepRounds: 0` 会让最近轮的真实用户消息也被 hard 切掉（违反用户原话）。
      keepRounds: optsOf(host).keepRounds,
      unattributedFloorMs: 0,
      nowMs,
      longTail: false,
      anchorOnly: true,
      mergeCards: true,
      dedupeInjections: false,
      provenanceCut: false,
      cardMaxTokens: hostOpts.cardMaxTokens,
      minCutTokens: hostOpts.minCutTokens,
    }
    const beforeMeasurement = measureOf(agent)
    const beforeTokens = Number.isFinite(beforeMeasurement?.totalTokens) ? beforeMeasurement.totalTokens : null
    // 锚点卡文本与引擎 `buildCard` 同源（anchorOnly 生产口径）：seq 范围 + 段 token + 并入旧卡数。
    const anchorCardTextOf = (segment) => buildAnchorCardText({ from: segment.from, to: segment.to, tokens: segment.tokens, cards: 0 })
    // 单段证据（与引擎 `hardCutEvidenceOf` 同口径；`planHardSegments` 不逐段建卡 ⇒ cutTypes 由此处按块补齐）。
    const segmentEvidenceOf = (segment, spanIds) => {
      const blocks = Array.isArray(planBlocks.blocks) ? planBlocks.blocks : []
      const span = blocks.slice(segment.fromIndex, segment.toIndex + 1)
      const cutTypes = {}
      let bytesCut = 0
      for (const block of span) {
        cutTypes[block?.kind] = (cutTypes[block?.kind] ?? 0) + 1
        bytesCut += textOf(block?.text).length
      }
      const evidence = isObject(planEvidence) ? planEvidence : {}
      const expectedCutBlocks = Number.isFinite(evidence.openedCount) ? evidence.openedCount : span.length
      return {
        ...evidence,
        cutBlocks: spanIds.length,
        cutBlocksCumulative: spanIds.length,
        cutTypes,
        bytesCut,
        blocksBefore: blocks.length,
        blocksAfter: Math.max(1, blocks.length - spanIds.length + 1),
        keptBlocks: Math.max(0, blocks.length - spanIds.length),
        expectedCutBlocks,
        shortfallBlocks: Math.max(0, expectedCutBlocks - spanIds.length),
        fullCut: false,
        partialCut: true,
        keptProtectedInRange: Number.isFinite(evidence.keptProtectedInRange) ? evidence.keptProtectedInRange : 0,
      }
    }
    // ① 切前一次性取块（同一快照既供段规划，也供每段 localCut 复用，⛔ 不重读表面）。
    const planBlocks = blocksOfAgent(agent, { assistantTextScan: false, contentEvidenceScan: false })
    const segmentsPlan = planBlocks.ok === true
      ? planHardSegments(planBlocks.blocks, cutOpts)
      : { ok: false, reason: planBlocks.reason, segments: [] }
    const planEvidence = isObject(segmentsPlan.evidence) ? segmentsPlan.evidence : null
    const allSegments = Array.isArray(segmentsPlan.segments) ? segmentsPlan.segments : []
    const cuttableSegments = allSegments.filter((segment) => segment.skipped === undefined)
    const segmentsSkipped = allSegments.length - cuttableSegments.length
    // ② newest-first：newest 段的 fromIndex 最大 ⇒ 先切它（与 planCut run 排序一致，前缀缓存友好）。
    const ordered = [...cuttableSegments].sort((left, right) => right.fromIndex - left.fromIndex)
    const passes = []
    const failedSegments = []
    let sawFailure = false
    let relocatedSegments = 0
    let breakReason = ordered.length > 0 ? 'drained' : (segmentsPlan.ok === true ? 'no-segments' : (textOf(segmentsPlan.reason) || 'no-segments'))
    for (let index = 0; index < ordered.length; index += 1) {
      const segment = ordered[index]
      const spanIds = Array.isArray(planBlocks.blocks)
        ? planBlocks.blocks.slice(segment.fromIndex, segment.toIndex + 1).map((block) => textOf(block?.id))
        : []
      // H2：段的 from/to 是**字符串** block id，而宿主 `compactRegion` 用
      // `session.surface.nodes.indexOf(start)` **严格比较数字 seq** ⇒ 必须按**当前** surface
      // 重定位成数字（⛔ 直接传 segment.from；真机 7946/1153 零切即此因）。
      // surface 每次按 measure 现取（`measure()` 的 node set 描述当前 surface）；⛔ 不重算段（保持
      // 「切前一次性规划」口径，不做逐段 O(n) 重规划）。重定位不到 ⇒ 直接查询（宿主会如实抛
      // not found）⇒ 记 failedSegments 继续，⛔ 不静默。
      const surfaceMeasurement = measureOf(agent)
      const surfaceNodes = (Array.isArray(surfaceMeasurement?.nodes) ? surfaceMeasurement.nodes : [])
        .map((node) => Number(node?.seq))
      // P1（T-20261203-500 R2·attempt6 步骤 B）：`foldedBefore` 必须是「**排在本段之前**、已被折叠的段数」。
      // ⛔ 循环下标 `index`：`ordered` 是 **newest-first**，第 `index` 个已切段是「较新的段」（在本段**之后**），
      // 折叠它们不改变本段 `fromIndex` 之前的节点数 ⇒ 用 `index` 抵扣会把本段整体**前移**，早期段因而
      // 落进受保护 system 孤岛（m166-08 实测 `[[105,107],[101,102]]`，101 = 受保护 seq）。
      const foldedBefore = ordered
        .slice(0, index)
        .filter((prior) => Number.isInteger(prior?.fromIndex) && prior.fromIndex < segment.fromIndex)
        .length
      const relocated = relocateSegmentOnSurface(surfaceNodes, segment, foldedBefore)
      // R1：段循环统一产出 `cutFrom/cutTo`（**数字为主路径**，与 `localCut` 的 `numericSeq` 同一口径）：
      //  - 重定位成功 ⇒ `relocated.start/end` 本就是当前 surface 上的**数字** seq（再走一次归一为幂等）；
      //  - 重定位不到/不可重定位（`relocated === null`）⇒ 原样保留原段 id（纯数字转 Number；`bN` 类非纯数字
      //    原样）⇒ 交宿主如实抛 not found ⇒ 记 failedSegments，⛔ fail-closed 语义不变、⛔ 不伪造成功。
      // 同一对值同时喂 `selected.start/end`（⇒ `localCut` 返回的 `start/end`/`cut.from/to`）与最终
      // `cut.spans`，保证「宿主实参 == localCut 返回值 == cut.spans」。
      const cutFrom = numericSeq(relocated === null ? segment.from : relocated.start)
      const cutTo = numericSeq(relocated === null ? segment.to : relocated.end)
      if (relocated !== null && relocated.shifted) relocatedSegments += 1
      const local = await localCut(host, agent, options?.signal, 'hard-cut', cutOpts, {
        selected: {
          ok: true,
          start: cutFrom,
          end: cutTo,
          savedTokens: segment.tokens - segment.cardTokens,
          cardTokens: segment.cardTokens,
          plan: {
            cut: {
              from: cutFrom,
              to: cutTo,
              fromIndex: segment.fromIndex,
              toIndex: segment.toIndex,
              tokens: segment.tokens,
              mergedCards: 0,
            },
            // anchorOnly 锚点卡文本由 `localCut` → `anchorOfPlan` 从 `plan.card.links`+`plan.cut` 得出；
            // card.text 是引擎 `buildCard` 同款锚点行（⛔ 不回退到机械逐块摘录卡）。
            card: { text: anchorCardTextOf(segment), tokens: segment.cardTokens, mergedCards: 0, links: [] },
            // 段内每块的证据（`localCut` 直接回传 `plan.evidence`；R1 的 planCut 路径同样携带该对象）。
            evidence: segmentEvidenceOf(segment, spanIds),
            removed: spanIds,
            savedTokens: segment.tokens - segment.cardTokens,
          },
        },
        planBlocks: planBlocks.blocks,
      })
      if (local.ok !== true) {
        sawFailure = true
        failedSegments.push({ from: segment.from, to: segment.to, fromIndex: segment.fromIndex, toIndex: segment.toIndex, reason: textOf(local.reason) })
        // 会话级失败（无 open turn/忙/锁）：继续只会重复失败 ⇒ 立即收尾（不是单段失败）。
        if (/(?:no open turn|busy|locked|in-flight)/iu.test(textOf(local.reason))) {
          breakReason = 'session-busy'
          trace(`m5 hard cut segment ${index + 1}/${ordered.length} session-level failure: ${textOf(local.reason).slice(0, 160)} (stop)`)
          break
        }
        // 单段失败：如实记录后继续下一段（⛔ 不进 excludedRanges、⛔ 不重试同一段）。
        trace(`m5 hard cut segment ${index + 1}/${ordered.length} failed ${segment.from}..${segment.to}: ${textOf(local.reason).slice(0, 180)} (skip, continue)`)
        continue
      }
      passes.push(local)
    }
    if (sawFailure && breakReason === 'drained') breakReason = 'segment-failed'
    const durationMs = Date.now() - startedAt
    trace(`m5 hard cut segments ok=${passes.length}/${ordered.length} failed=${failedSegments.length} skipped=${segmentsSkipped} break=${breakReason} elapsedMs=${durationMs}`)
    // 证据字段（只增）：段口径 + 引擎 keptProtectedInRange（G1：⛔ 不再按 blocksAfter 估算孤岛）。
    const baseEvidence = planEvidence === null ? {} : { ...planEvidence }
    if (passes.length > 0) {
      const lastPass = passes[passes.length - 1]
      const afterTokens = Number.isFinite(lastPass.after?.totalTokens) ? lastPass.after.totalTokens : null
      const measuredShadowed = beforeTokens !== null && afterTokens !== null ? Math.max(0, beforeTokens - afterTokens) : null
      // 多段累计证据（事件 schema 冻结：明细只回传给调用方/trace，⛔ 不新增事件字段）。
      const aggregate = { cutBlocks: 0, cutTypes: {}, bytesCut: 0, userMessagesCut: 0, savedTokens: 0, cutTokens: 0 }
      for (const pass of passes) {
        const ev = isObject(pass.evidence) ? pass.evidence : {}
        aggregate.cutBlocks += Number.isFinite(ev.cutBlocks) ? ev.cutBlocks : 0
        aggregate.bytesCut += Number.isFinite(ev.bytesCut) ? ev.bytesCut : 0
        aggregate.userMessagesCut += Number.isFinite(ev.userMessagesCut) ? ev.userMessagesCut : 0
        aggregate.savedTokens += Number.isFinite(pass.savedTokens) ? pass.savedTokens : 0
        aggregate.cutTokens += Number.isFinite(pass.cut?.tokens) ? pass.cut.tokens : 0
        for (const [kind, count] of Object.entries(isObject(ev.cutTypes) ? ev.cutTypes : {})) {
          aggregate.cutTypes[kind] = (aggregate.cutTypes[kind] ?? 0) + count
        }
      }
      const shadowedTokenCount = measuredShadowed !== null ? measuredShadowed : aggregate.savedTokens
      const compactionId = passes.map((pass) => textOf(pass.result?.compactionId) || textOf(pass.result?.id)).filter((id) => id !== '').at(-1) ?? ''
      const cardText = passes.map((pass) => textOf(pass.card?.text)).filter((text) => text !== '').join('\n')
      const blocksBefore = Array.isArray(beforeMeasurement?.nodes) ? beforeMeasurement.nodes.length : null
      const blocksAfter = Array.isArray(lastPass.after?.nodes) ? lastPass.after.nodes.length : null
      const keptBlocks = blocksBefore !== null ? Math.max(0, blocksBefore - aggregate.cutBlocks) : null
      const expectedCutBlocks = Number.isFinite(baseEvidence.expectedCutBlocks)
        ? baseEvidence.expectedCutBlocks
        : (Number.isFinite(baseEvidence.openedCount) ? baseEvidence.openedCount : aggregate.cutBlocks)
      const shortfallBlocks = Math.max(0, expectedCutBlocks - aggregate.cutBlocks)
      // 按段路径不设 pass 上限 ⇒ touchedCap 恒为 false（保留该键以固定判据形状，便于 R2-B 文案消费）。
      const touchedCap = false
      const partialCut = shortfallBlocks > 0 || sawFailure || touchedCap
      // ⚠ fullCut = 「所有 ≥ minCutTokens 且过宿主帧判据的段都切了」≠「表面再无任何可切块」
      //   （too-small/framed-not-smaller 段本就不切；见 segmentsSkipped）。
      const fullCut = !partialCut
      const protectedIslands = Number.isFinite(baseEvidence.keptProtectedInRange) ? baseEvidence.keptProtectedInRange : null
      const evidence = {
        ...baseEvidence,
        cutBlocks: aggregate.cutBlocks,
        cutBlocksCumulative: aggregate.cutBlocks,
        cutTypes: aggregate.cutTypes,
        bytesCut: aggregate.bytesCut,
        userMessagesCut: aggregate.userMessagesCut,
        savedTokens: aggregate.savedTokens,
        blocksBefore,
        blocksAfter,
        keptBlocks,
        expectedCutBlocks,
        shortfallBlocks,
        fullCut,
        partialCut,
        protectedIslands,
        passes: passes.length,
        cards: passes.length,
        segmentsCuttable: ordered.length,
        segmentsCut: passes.length,
        segmentsSkipped,
        skippedSegments: allSegments
          .filter((segment) => segment.skipped !== undefined)
          .map((segment) => ({ from: segment.from, to: segment.to, fromIndex: segment.fromIndex, toIndex: segment.toIndex, reason: segment.skipped })),
        failedSegments,
        // H2：按当前 surface 重定位过 seq 的段数（类型/漂移诊断；0 = 段 seq 直接可用）。
        relocatedSegments,
        breakReason,
        touchedCap,
      }
      // `cut.spans` 与 R1 同口径用**数值 seq**（`planCut` 的 `cut.from/to` 为 normalized id，生产即 seq 字符串；
      // 非纯数字 seq 原样保留，⛔ 不丢弃/不伪造）。R1：与段循环/localCut 共用 `numericSeq` 归一（纯数字 → Number）。
      const spans = passes.map((pass) => ({ from: numericSeq(pass.start), to: numericSeq(pass.end) }))
      const rangeFrom = Math.min(...spans.map((span) => Number(span.from)))
      const rangeTo = Math.max(...spans.map((span) => Number(span.to)))
      await audit(agent, eventOf({
        ok: true,
        ...(compactionId === '' ? {} : { compactionId }),
        shadowedTokenCount,
        durationMs,
        blocksCut: evidence.cutBlocks,
        bytesCut: evidence.bytesCut,
        cutTypes: evidence.cutTypes,
        userMessagesCut: evidence.userMessagesCut,
      }))
      return {
        ok: true,
        applied: true,
        ...base,
        compactionId: compactionId === '' ? null : compactionId,
        shadowedTokenCount,
        beforeTokens,
        afterTokens,
        blocksBefore,
        blocksAfter,
        keptBlocks,
        evidence,
        fullCut,
        partialCut,
        breakReason,
        expectedCutBlocks,
        shortfallBlocks,
        protectedIslands,
        segmentsCuttable: ordered.length,
        segmentsCut: passes.length,
        segmentsSkipped,
        failedSegments,
        touchedCap,
        card: {
          text: cardText,
          tokens: 0,
          mergedCards: 0,
          links: [],
        },
        cut: {
          from: rangeFrom,
          to: rangeTo,
          tokens: aggregate.cutTokens,
          spans,
        },
        passes: passes.length,
        cards: passes.length,
        result: lastPass.result,
        durationMs,
      }
    }
    // 零段成功（no-segments / 全段失败 / 会话级失败）：fail-closed，如实结构化（⛔ applied:true）。
    const busy = /(?:no open turn|busy|locked|in-flight)/iu.test(textOf(failedSegments.at(-1)?.reason)) || breakReason === 'session-busy'
    const structural = !sawFailure && (breakReason === 'no-segments' || STRUCTURAL_LOCAL_REASONS.has(breakReason))
    const skippedEvidence = {
      ...baseEvidence,
      cutBlocks: 0,
      cutBlocksCumulative: 0,
      expectedCutBlocks: Number.isFinite(baseEvidence.expectedCutBlocks) ? baseEvidence.expectedCutBlocks : (Number.isFinite(baseEvidence.openedCount) ? baseEvidence.openedCount : 0),
      shortfallBlocks: Number.isFinite(baseEvidence.openedCount) ? baseEvidence.openedCount : 0,
      fullCut: false,
      partialCut: true,
      protectedIslands: Number.isFinite(baseEvidence.keptProtectedInRange) ? baseEvidence.keptProtectedInRange : null,
      segmentsCuttable: ordered.length,
      segmentsCut: 0,
      segmentsSkipped,
      skippedSegments: allSegments
        .filter((segment) => segment.skipped !== undefined)
        .map((segment) => ({ from: segment.from, to: segment.to, fromIndex: segment.fromIndex, toIndex: segment.toIndex, reason: segment.skipped })),
      failedSegments,
      breakReason,
      touchedCap: false,
    }
    const code = busy ? 'compaction-busy' : (sawFailure ? 'hard-cut-segment-failed' : (breakReason === 'no-segments' ? 'no-candidates' : (textOf(segmentsPlan.reason) || 'hard-cut-failed')))
    await audit(agent, eventOf({ ok: false, code, durationMs }))
    if (!structural && busy !== true) await record(agent, { mode: 'm5', fallback: true, reason: code })
    return {
      ok: false,
      applied: false,
      ...base,
      busy,
      structural,
      code,
      reason: sawFailure ? textOf(failedSegments[0]?.reason) : (textOf(segmentsPlan.reason) || 'no-candidates'),
      fullCut: false,
      partialCut: true,
      breakReason,
      evidence: skippedEvidence,
      segmentsCuttable: ordered.length,
      segmentsCut: 0,
      segmentsSkipped,
      failedSegments,
      touchedCap: false,
      durationMs,
    }
  }

  /**
   * **A 档保留裁剪**（`superagent_compress({action:"trim"})` 手动模式；2026-12-01 新口径）。
   *
   * 口径（用户原话「按 scope ctx 标准，只保留我的话，你的思考和你的回复。然后最近3轮保护。」）：
   *  - 只保留 A 档内容：真实用户消息原文 + 助手正文/思考（随消息块）+ system/结构必要块；
   *  - 裁掉其余旧块：工具调用/工具结果、注入 instruction（进度/子代理消息/调度事件等）、旧 checkpoint；
   *    旧 M5 卡只经 mergeCards 并入相邻切段（⛔ 不单独作候选，防「切孤卡→原地生新卡」循环）；
   *  - **最近 keepRounds 轮整轮保护**（默认 3，可经 host config 覆盖）+ 首段/最新真实用户回合/工具配对守卫；
   *  - 技术路径 = 复用 M5 cut 引擎：`planLocalCutOf` 规划 → `localCut`（宿主 `compactRegion`）；
   *    旧上下文被保留的 A 档 text 分隔成多段 ⇒ 镜像里程碑多 pass 循环（newest-first、signature 去重、
   *    失败段进 excludedRanges 跳过继续、会话级 busy 立即收尾、上限 32）；
   *  - 记账/审计：`localCut` 内 record（state.compressionEngine，reason='a-tier-trim'）+
   *    `compression/performed` 审计（mode='a-tier-trim'，⛔ 新事件 kind）；结构性零切/忙/失败如实结构化。
   *  - ⛔ 只手动触发：不接任何自动 hook/timer/里程碑；失败不重试、不排队。
   *
   * @param {object} host 薄壳 host
   * @param {object} agent 宿主 agent（root/用户会话）
   * @param {{signal?:AbortSignal, nowMs?:number}} [options]
   * @returns {Promise<object>} 结构化结果（成功/结构性零切/busy/失败均如实；不伪造成功）
   */
  const aTierTrimOf = async (host, agent, options) => {
    const startedAt = Date.now()
    const sessionId = textOf(agent?.session?.id) || textOf(agent?.id)
    const base = { trigger: 'manual', mode: 'a-tier-trim' }
    const eventOf = (payload) => compressionPerformedEventOf({
      trigger: 'manual',
      mode: 'a-tier-trim',
      sessionId,
      ...payload,
    })
    const nowMs = Number.isFinite(options?.nowMs) ? options.nowMs : Date.now()
    // D2（T-20261205-621 R2）：cutOpts **单一来源** = 模块级 `aTierTrimCutOptsOf`（同 `optsOf(host)` 口径：
    // DEFAULT_M5_BEHAVIOR_OPTS + host.config；m179 测试同源取用，⛔ 不再手抄镜像常量）。
    // 候选/保留集合见 A_TIER_TRIM_CUT_KINDS 注释；⛔ 不改 compress-engine（C-098 并行写面）。
    const cutOpts = aTierTrimCutOptsOf(host, nowMs)
    const beforeMeasurement = measureOf(agent)
    const beforeTokens = Number.isFinite(beforeMeasurement?.totalTokens) ? beforeMeasurement.totalTokens : null
    // 块数快照在切割**之前**取（measure.nodes 可能是同一底层数组的活引用，切割后会变；快照避免事后读漂移）。
    const blocksBeforeCount = Array.isArray(beforeMeasurement?.nodes) ? beforeMeasurement.nodes.length : null
    // 多 pass 上限沿用既有动态有界 32（⛔ 不新增配置键）；终止由既有无候选/framed/surface-unchanged/会话级失败决定。
    const MAX_CUT_PASSES = normalizedCutMaxPasses(optsOf(host).milestoneCutMaxPasses)
    const passes = []
    const seenSignatures = new Set()
    const excludedRanges = []
    let last = null
    let lastFailure = null
    let failedPasses = 0
    let framedSkips = 0
    let breakReason = 'max-passes'
    for (let pass = 0; pass < MAX_CUT_PASSES; pass += 1) {
      const planned = await planLocalCutOf(agent, {
        ...cutOpts,
        host,
        ...(excludedRanges.length === 0 ? {} : { excludeRanges: excludedRanges }),
      })
      if (planned.ok !== true) {
        // 零成功以最后一条真实失败为准：⛔ 不把「所有 run 被跳过/排除后的 no-candidates」伪装成正常零切。
        last = passes.length === 0 && lastFailure !== null ? lastFailure : { ok: false, reason: planned.reason }
        breakReason = textOf(planned.reason) || 'plan-failed'
        break
      }
      const signature = `${planned.selected.start}:${planned.selected.end}`
      if (seenSignatures.has(signature)) { last = { ok: false, reason: 'surface-unchanged' }; breakReason = 'surface-unchanged'; break }
      const passStats = aTierTrimPassStatsOf(planned.blocks, planned.selected.plan)
      // D4 终止补充：入选区间块全为 card（mergeCards 未吞并的孤立卡）⇒ 视为无可切并终止（防循环）。
      const removedIds = new Set(Array.isArray(planned.selected.plan?.removed) ? planned.selected.plan.removed : [])
      const spanBlocks = (Array.isArray(planned.blocks) ? planned.blocks : []).filter((block) => removedIds.has(block.id))
      if (spanBlocks.length === 0 || spanBlocks.every((block) => block.kind === 'card')) {
        last = { ok: false, reason: 'no-candidates' }
        breakReason = 'no-candidates'
        break
      }
      // R2-1 framed 口径对齐：trim 与 hard/milestone 走同一宿主 `compactRegion` 路径；
      // engine 的 framed 判据只在 `milestoneCut/hardCut` 模式生效（本模式 ⛔ 不改 mode）⇒ 行为层补等价预检：
      // 「卡片 + 宿主 checkpoint 框架 >= 被遮段」的段宿主必拒（summary is not smaller than the shadowed
      // content）⇒ 不生成 doomed pass，被跳过段进 excludedRanges 继续尝试下一段（与 r5-27 同口径）。
      if (passStats.cardTokens + HOST_CHECKPOINT_FRAME_TOKENS >= passStats.cutTokens) {
        framedSkips += 1
        last = { ok: false, reason: 'framed-not-smaller' }
        lastFailure = last
        trace(`m5 a-tier-trim pass ${pass + 1}/${MAX_CUT_PASSES} skip run ${signature}: framed-not-smaller (host checkpoint frame; skip run, continue)`)
        excludedRanges.push({ from: String(planned.selected.start), to: String(planned.selected.end) })
        continue
      }
      const local = await localCut(host, agent, options?.signal, 'a-tier-trim', cutOpts, {
        selected: planned.selected,
        planBlocks: planned.blocks,
      })
      if (local.ok !== true) {
        last = local
        lastFailure = local
        failedPasses += 1
        // 事件 schema 冻结：多 pass 明细只进 trace/日志（⛔ 不新增事件字段）。
        trace(`m5 a-tier-trim pass ${pass + 1}/${MAX_CUT_PASSES} failed run ${signature}: ${textOf(local.reason).slice(0, 180)} (skip run, continue)`)
        // 会话级失败（无 open turn/忙/锁）：继续只会重复失败 ⇒ 收尾（不是单 run 失败）。
        if (/no open turn|busy|locked|in-flight/iu.test(textOf(local.reason))) { breakReason = textOf(local.reason); break }
        excludedRanges.push({ from: String(planned.selected.start), to: String(planned.selected.end) })
        continue
      }
      seenSignatures.add(signature)
      passes.push({ ...local, trimStats: passStats })
      last = local
    }
    const durationMs = Date.now() - startedAt
    trace(`m5 a-tier-trim passes ok=${passes.length} fail=${failedPasses} skip=${framedSkips} cap=${MAX_CUT_PASSES} break=${breakReason} elapsedMs=${durationMs}`)
    if (passes.length > 0) {
      const lastPass = passes[passes.length - 1]
      const afterTokens = Number.isFinite(lastPass.after?.totalTokens) ? lastPass.after.totalTokens : null
      const measuredShadowed = beforeTokens !== null && afterTokens !== null ? Math.max(0, beforeTokens - afterTokens) : null
      const aggregate = { cutBlocks: 0, cutTypes: {}, bytesCut: 0, userMessagesCut: 0, savedTokens: 0, cutTokens: 0 }
      for (const pass of passes) {
        const stats = pass.trimStats
        aggregate.cutBlocks += stats.cutBlocks
        aggregate.bytesCut += stats.bytesCut
        aggregate.userMessagesCut += stats.userMessagesCut
        aggregate.savedTokens += stats.savedTokens
        aggregate.cutTokens += stats.cutTokens
        for (const [kind, count] of Object.entries(stats.cutTypes)) {
          aggregate.cutTypes[kind] = (aggregate.cutTypes[kind] ?? 0) + count
        }
      }
      const shadowedTokenCount = measuredShadowed !== null ? measuredShadowed : aggregate.savedTokens
      const compactionId = passes.map((pass) => textOf(pass.result?.compactionId) || textOf(pass.result?.id)).filter((id) => id !== '').at(-1) ?? ''
      const blocksBefore = blocksBeforeCount !== null
        ? blocksBeforeCount
        : (Number.isFinite(passes[0]?.trimStats?.blocksBefore) ? passes[0].trimStats.blocksBefore : null)
      const blocksAfter = Array.isArray(lastPass.after?.nodes) ? lastPass.after.nodes.length : null
      const keptBlocks = blocksBefore !== null ? Math.max(0, blocksBefore - aggregate.cutBlocks) : null
      const spans = passes.map((pass) => ({ from: pass.start, to: pass.end }))
      // cut.from/to = **覆盖范围**（min..max；多 pass newest-first 执行顺序不保证单调），供 decompress
      // 的 startSeq/endSeq 选择器直接接受；逐段明细在 spans[]（⛔ 改既有 hard/milestone 的 from/to 口径）。
      const rangeFrom = Math.min(...spans.map((span) => span.from))
      const rangeTo = Math.max(...spans.map((span) => span.to))
      await audit(agent, eventOf({
        ok: true,
        ...(compactionId === '' ? {} : { compactionId }),
        shadowedTokenCount,
        durationMs,
        blocksCut: aggregate.cutBlocks,
        bytesCut: aggregate.bytesCut,
        cutTypes: aggregate.cutTypes,
        userMessagesCut: aggregate.userMessagesCut,
      }))
      return {
        ok: true,
        applied: true,
        ...base,
        compactionId: compactionId === '' ? null : compactionId,
        shadowedTokenCount,
        beforeTokens,
        afterTokens,
        blocksBefore,
        blocksAfter,
        keptBlocks,
        cutBlocks: aggregate.cutBlocks,
        cutTypes: aggregate.cutTypes,
        bytesCut: aggregate.bytesCut,
        userMessagesCut: aggregate.userMessagesCut,
        savedTokens: aggregate.savedTokens,
        cutTokens: aggregate.cutTokens,
        passes: passes.length,
        cut: {
          from: rangeFrom,
          to: rangeTo,
          tokens: aggregate.cutTokens,
          spans,
        },
        card: { text: '', tokens: 0, mergedCards: 0 },
        result: lastPass.result,
        durationMs,
      }
    }
    const busy = /no open turn|busy|locked|in-flight/iu.test(textOf(last?.reason))
    const structural = STRUCTURAL_LOCAL_REASONS.has(last?.reason)
    await audit(agent, eventOf({
      ok: false,
      code: busy ? 'compaction-busy' : (last?.reason || 'a-tier-trim-failed'),
      durationMs,
    }))
    if (!structural && busy !== true) {
      await record(agent, { mode: 'm5', fallback: true, reason: last?.reason })
    }
    return {
      ok: false,
      applied: false,
      ...base,
      busy,
      structural,
      code: busy ? 'compaction-busy' : (last?.reason || 'a-tier-trim-failed'),
      reason: last?.reason,
      beforeTokens,
      afterTokens: null,
      blocksBefore: blocksBeforeCount,
      durationMs,
    }
  }

  return {
    async resolveSwitch(agent) { return switchOf(agent) },
    async summarize(host, args) {
      if (host.officialDepth > 0) return host.originals.summarize.apply(host.engine, args)
      // 早期版本/M5.2 R2：本地切事务内带出切段锚点描述 ⇒ 一行锚点卡（无 preamble / 无旧卡文本）。
      // 非本地切路径（宿主 compactNow 回退，拿不到切段描述）⇒ 保留旧机械卡（R3 里程碑走官方后消失）。
      const anchor = pendingAnchorOf(host)
      return mechanicalSummaryResult(args[0], anchor === undefined ? optsOf(host) : { ...optsOf(host), anchor })
    },
    /**
     * 早期版本/M5.2 R3：`compactIfNeeded` **不再承担常规机械切**。
     *  1) compressEngine!=='m5' ⇒ 纯委派宿主原实现（stock 现状不变）；
     *  2) m5 ⇒ 整条 `officialFallback` 委派宿主原实现（officialDepth>0 ⇒ 官方 LLM 摘要；
     * 宿主自带 0.8 窗口压力门 / context-overflow 语义原样保留，不覆盖）。
     * 机械切只存在于根会话 turn/end 触发的 `forceLocalCut` 路径（turn 关闭时挂起的请求由
     * `runDeferredTurnEndCut` 在下一个合法窗口执行一次）。
     */
    async compactIfNeeded(host, args) {
      const [agent] = args
      if (await switchOf(agent) !== 'm5') return delegateOriginal(host, 'compactIfNeeded', args)
      return officialFallback(host, 'compactIfNeeded', agent, args, 'm5')
    },
    /**
     * 早期版本/M5.2 R3：手动 compactNow（superagent_compress 无 force 队列时的
     * 回退路径）属于里程碑压缩 ⇒ 一律走官方 LLM 摘要；⛔ 不再做本地机械切（机械切只在 turn/end 触发）。
     */
    async compactNow(host, args) {
      const [agent] = args
      if (await switchOf(agent) !== 'm5') return delegateOriginal(host, 'compactNow', args)
      return officialFallback(host, 'compactNow', agent, args, 'm5')
    },
    /**
     * 早期版本 M 环：强制入口**只允许以下原因**——
     *  - `milestone-chain-cut`：链终态里程碑（**默认执行、无占比门槛** + 只切触发链；见 `milestoneChainCutOf`）；
     *  - `manual-chain-cut`：用户显式手动压缩（始终允许；见 `milestoneChainCutOf`）；
     *  - `hard-cut`：显式 hard 全量切 fallback（见 `hardCutOf`）；
     *  - `a-tier-trim`：显式手动 A 档保留裁剪（见 `aTierTrimOf`；只手动、⛔ 自动触发）。
     *
     * 其它 reason（历史 turn/end 机械切、旧四触发点 cause 等）⇒ **零切 fail-closed**：不调 compactRegion、
     * 不写审计噪音、不记账。按用户要求；旧 `session/event` turn/end 运行时监听已拆除
     * （旧 M5 包装 runtime hooks 安装已随 C1 删除）⇒ turn/end 机械切不再是第二触发点。
     */
    async forceLocalCut(host, agent, options = {}) {
      const reason = textOf(options.reason) || 'force'
      // A 档保留裁剪（`superagent_compress({action:"trim"})` 手动）：与 hard-cut 同口径放在
      // compressEngine 开关判断之前（手动工具必须可用；失败/忙由执行体如实结构化，⛔ 谎报成功）。
      if (reason === 'a-tier-trim') return await aTierTrimOf(host, agent, options)
      // F11/R5：显式硬切（action:"cut",mode:"hard"）是 fallback 入口，
      // **不受 compressEngine 开关限制**（真机 stock-mode 13 次失败 ⇒ 硬切必须可用）；仍只走本地机械切，
      // 安全边界（系统块/最新真实用户回合/工具配对）由 compress-engine hardCut 守卫保证。
      if (reason === 'hard-cut') return await hardCutOf(host, agent, options)
      if (await switchOf(agent) !== 'm5') return { ok: false, applied: false, reason: 'stock-mode' }
      if (reason === 'milestone-chain-cut' || reason === 'manual-chain-cut') {
        return await milestoneChainCutOf(host, agent, options, reason)
      }
      trace(`m5 forceLocalCut rejected: reason=${reason === '' ? '-' : reason} (only milestone-chain-cut/manual-chain-cut/hard-cut/a-tier-trim; zero cut fail-closed)`)
      return { ok: false, applied: false, reason: 'trigger-removed', code: 'trigger-removed' }
    },
    /**
     * 早期版本 M 环 [attempt2 审阅 B2]：旧 turn/end 延迟机械切（pre-step 补做）已拆除 ⇒ **恒零切**
     * （不读 pending、不调 compactRegion、不记账；无延迟/无排队）。
     */
    async runDeferredTurnEndCut(host, agent) {
      void host
      void agent
      return { ok: true, skipped: 'trigger-removed' }
    },
  }
}
