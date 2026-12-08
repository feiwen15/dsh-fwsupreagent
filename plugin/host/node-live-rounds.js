/**
 * node-live-rounds.js — X3②（R2）**node 实时切割**计算层（纯函数、零 IO、永不抛）。
 *
 * 用户口径（2026-12-02 逐字）：
 *  - 「然后主要问题是修原来的标记不对的问题。**从node实时读取上下文决定切割范围**」；
 *  - 「好，定口径：ctx还是从会话全量，然后cut和标记这些走node。我怕ctx有些内容出node范围了」
 *    ⇒ 本模块**只**服务 cut/标记；⛔ 不碰 ctx 取材（`context-export.js` 会话全量，本模块零引用）。
 *  - 「不参与」= `text.scan`（`assistantTextScan`/`contentEvidenceScan`）不参与归属。
 *
 * 职责：把宿主 **surface nodes**（模型可见序列，`session.surface.nodes`）+ `eventAt` + `deriveMessage`
 * 折成**轮次区间索引**（`source:'node'`，行形状与 F4-2 状态标注**同形**）：
 *  - 轮次边界**只**由「真实用户 turn」决定 = `role==='user' && kind==='text'` 的块
 *    （复用 `m5-compaction-behavior.js#blockOfSurfaceNode`/`latestRealUserKeyOf` 的同一谓词；
 *    注入行 instruction / 旧卡 card / checkpoint / system 一律不切轮）；
 *  - 区间**无缝无重叠**：第一段从 surface 首个 seq 起，段 k 的 `toSeq` = 段 k+1 的 `fromSeq`-1，
 *    末段到 surface 末个 seq ⇒ 任一块恰好落一个区间（engine `roundAnnotationAt` 首个命中即返回 ⇒ 无歧义）；
 *  - 区间归属只认 **provenance**：`resolved===true && chainId!==''` 且 `sourceKind` **非扫描层**；
 *    扫描层（`assistant-report` = `assistant.text-scan`、`content-derived` = `*.text-scan`/`contentEvidenceScan`）
 *    与 `unknown` 一律**不参与归属**；一条非扫描已解析证据都没有 ⇒ `noOwner:true`（fail-closed）。
 *
 * fail-closed（⛔ 猜）：
 *  - `deriveMessage` 不可用（非函数/undefined）⇒ 返回 `null`（等价「无 node 标注」）；
 *  - 坏输入（nodes 非数组 / 无合法 seq）⇒ `null`；内部异常 ⇒ `null`（永不抛给调用方）。
 *
 * 不放大切割面：本模块只**产行**；行如何消费仍由 `compress-engine.js` 既有判定决定
 * （标注链 ∈ 触发链 / 全终态 / `isAnnotationOpenableBlock` / 每族最新注入保护）⇒ node 标注
 * 不会比「provenance 直接判命中」放开更多块。
 *
 * 零 `@deepseek-ai/*` 静态 import（宿主包由调用方以 `deriveMessage` 注入）。
 */
import { PROVENANCE_SOURCE_KINDS } from './chain-provenance.js'
import { blockOfSurfaceNode } from './m5-compaction-behavior.js'

/**
 * **不参与归属**的 sourceKind（用户明话「不参与」+ 不可判定）：
 *  - `assistant-report`：助手正文/报告正文按正文链号解析（= `assistantTextScan` 文本扫描层）；
 *  - `content-derived`：工具参数/结果正文里的链号、票号映射（= `contentEvidenceScan` 文本扫描层）；
 *  - `unknown`：不可判定。
 */
export const NODE_NON_ATTRIBUTING_SOURCE_KINDS = Object.freeze([
  PROVENANCE_SOURCE_KINDS.assistantReport,
  PROVENANCE_SOURCE_KINDS.contentDerived,
  PROVENANCE_SOURCE_KINDS.unknown,
])

const NON_ATTRIBUTING = new Set(NODE_NON_ATTRIBUTING_SOURCE_KINDS)

/**
 * 无归属的**种类**（窄版 C，lead 2026-12-02 裁定）——把「为什么没有链」保留到行上，
 * 而不是压成一个 `noOwner:boolean`（下游无法区分，只能在排序里二选一，必然踩红另一组断言）：
 *  - `'unresolved'`：**扫描层**（`assistant-report`/`content-derived`＝用户明话「不参与」）或 provenance
 *    缺失/非对象 —— 这类轮**让位给 state 标注**（等价「没有 node 行」）；
 *  - `'confirmed'`：其余 —— 包括 `sourceKind:'unknown'`（**含多链歧义**，`emptyProvenance` 路径）
 *    与「宿主给了参与归属的 sourceKind 却拿不到可采用的链」⇒ 该轮**确实无归属**，保留 node 行、
 *    走 engine 时间地板（判定表 A/D）。
 * ⛔ 歧义一律留在 `confirmed`：让位给 state 等于「正文有歧义时用账本单链粗粒度归属去切」，
 *    正是用户原话「修原来的标记不对的问题」要修的情形（lead 裁定 §一）。
 */
export const NODE_NO_OWNER_KINDS = Object.freeze({ unresolved: 'unresolved', confirmed: 'confirmed' })

/**
 * 该 provenance 的**无归属种类**（仅当不参与归属时有意义）。
 * @param {object|null|undefined} provenance
 * @returns {'unresolved'|'confirmed'}
 */
export function noOwnerKindOf(provenance) {
  if (!isObject(provenance)) return NODE_NO_OWNER_KINDS.unresolved
  const sourceKind = textOf(provenance.sourceKind).trim()
  // ⚠ `unknown` **不**在此列：它含多链歧义 ⇒ 必须走 confirmed（守地板）。
  if (sourceKind === '' || SCAN_ONLY_SOURCE_KINDS.has(sourceKind)) return NODE_NO_OWNER_KINDS.unresolved
  return NODE_NO_OWNER_KINDS.confirmed
}

/**
 * 「不参与归属」且**不构成 conflicting/歧义**的 sourceKind（用户明话「不参与」）。
 * 与 `NODE_NON_ATTRIBUTING_SOURCE_KINDS` 的唯一差别：**不含 `unknown`**。
 * 原因（lead 2026-12-02 裁定 §一）：`unknown` 里含**多链歧义**（`emptyProvenance` 路径），
 * 歧义必须留在 `confirmed`（走时间地板），⛔ 不得让位给 state 用账本单链粗粒度归属去切
 * ——那正是用户原话「修原来的标记不对的问题」要修的情形。
 */
const SCAN_ONLY_SOURCE_KINDS = new Set([
  PROVENANCE_SOURCE_KINDS.assistantReport,
  PROVENANCE_SOURCE_KINDS.contentDerived,
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * 真实用户 turn 边界判定（**单源**）：与 `latestRealUserKeyOf` / engine `isRealUser` 同谓词。
 * 真实块 = `role==='user' && kind==='text'`（注入行 instruction / 旧卡 card / checkpoint / system 不算）。
 * @param {{role?:string, kind?:string}|null|undefined} block
 * @returns {boolean}
 */
export function isRealUserTurnBlock(block) {
  return isObject(block) && block.role === 'user' && block.kind === 'text'
}

/**
 * 该 provenance 是否**参与归属**（已解析 + 链号 + 非扫描层）。
 * @param {object|null|undefined} provenance
 * @returns {string} 链号（参与归属）；不参与 ⇒ ''
 */
export function attributingChainOf(provenance) {
  if (!isObject(provenance)) return ''
  if (provenance.resolved !== true) return ''
  const chainId = textOf(provenance.chainId).trim()
  if (chainId === '') return ''
  const sourceKind = textOf(provenance.sourceKind).trim()
  if (sourceKind === '' || NON_ATTRIBUTING.has(sourceKind)) return ''
  return chainId
}

/** 合法正整数 seq 升序去重列表（坏项丢弃）。 */
function seqsOf(nodes) {
  const seen = new Set()
  const out = []
  for (const node of nodes) {
    const seq = Number(node?.seq)
    if (!Number.isInteger(seq) || seq <= 0 || seen.has(seq)) continue
    seen.add(seq)
    out.push(seq)
  }
  out.sort((left, right) => left - right)
  return out
}

/**
 * surface nodes ⇒ `{seq, block}` 升序视图（只读）。
 * 与 `m5-compaction-behavior.js#blocksFromSurface` **同一派生谓词**（同 `blockOfSurfaceNode` 输入），
 * 但 **⛔ 不带任何文本扫描选项**（`extractOpts` 恒 `{}` ⇒ 不启用 assistantTextScan / contentEvidenceScan）。
 * @param {Array<object>} nodes
 * @param {(seq:number)=>object|undefined} [eventOf]
 * @param {Function} deriveMessage
 * @returns {Array<{seq:number, block:object}>}
 */
function seqViewsOf(nodes, eventOf, deriveMessage) {
  const bySeq = new Map()
  for (const node of nodes) {
    const seq = Number(node?.seq)
    if (!Number.isInteger(seq) || seq <= 0 || bySeq.has(seq)) continue
    bySeq.set(seq, node)
  }
  const views = []
  for (const seq of seqsOf(nodes)) {
    const node = bySeq.get(seq)
    const event = typeof eventOf === 'function' ? eventOf(seq) : undefined
    let message = null
    if (event !== undefined) {
      // fail-closed：`deriveMessage` 抛错 ⇒ 整份索引作废（返回 null），⛔ 不得静默降级成
      // 「消息为空」再产出一份看似正常的区间索引（那会用空 provenance 把真实归属判成 noOwner）。
      message = deriveMessage(event)
    }
    views.push({ seq, block: blockOfSurfaceNode(node, message, event, {}) })
  }
  return views
}

/**
 * 把 surface 视图切成**无缝无重叠**的轮次区间。
 * 首区间从 surface 首个 seq 起（首个真实用户之前的前导块并入首区间，归属统一按区间判定）；
 * 每个真实用户块开启新区间；末区间到 surface 末个 seq。
 *
 * X3②（R2）修正：口径「前导块并入首区间」+「每个真实用户块开启新区间」必须**同时**成立，
 * 且「首区间 fromSeq = surface 首个 seq」。旧实现 `starts = [0]` 把「首块」无条件当成**独立区间起点**，
 * 于是首个真实用户不是首块时，前导块被切成一个**独立的前导区间**（区间数 = 真实用户数 + 1），
 * 与「并入」口径矛盾。
 * ⇒ 现在：区间起点**只由真实用户块产生**；起点集合非空时把**首个真实用户之前的全部前导块**
 *   并进第一个区间（其 `fromSeq` 用 surface 首个 seq，保住「首区间从 surface 首个 seq 起」）；
 *   一个真实用户都没有 ⇒ 整段作为一个区间（noOwner 由 chainIds 自然得出，fail-closed 不猜）。
 * @param {Array<{seq:number, block:object}>} views 已按 seq 升序
 */
function segmentsOf(views) {
  if (views.length === 0) return []
  // 区间起点：只由真实用户块产生（⛔ 不再让「首块」无条件成为起点）。
  const starts = []
  for (let index = 0; index < views.length; index += 1) {
    if (isRealUserTurnBlock(views[index].block)) starts.push(index)
  }
  // 无真实用户 ⇒ 整段一个区间。
  if (starts.length === 0) starts.push(0)
  const out = []
  for (let cursor = 0; cursor < starts.length; cursor += 1) {
    const startIndex = cursor === 0 ? 0 : starts[cursor]
    const endIndex = cursor + 1 < starts.length ? starts[cursor + 1] - 1 : views.length - 1
    const chainIds = []
    let confirmedNoOwner = false
    for (let index = startIndex; index <= endIndex; index += 1) {
      const provenance = views[index].block?.provenance
      const chainId = attributingChainOf(provenance)
      if (chainId !== '') {
        if (chainIds.includes(chainId) !== true) chainIds.push(chainId)
        continue
      }
      // 窄版 C：只要该区间内有**任一**块属于「确实无归属」（非扫描层来源却拿不到链），
      // 该轮就按 `confirmed` 处理（走时间地板）——⛔ 不得因为别的块是 unresolved 而整体让位给 state。
      if (noOwnerKindOf(provenance) === NODE_NO_OWNER_KINDS.confirmed) confirmedNoOwner = true
    }
    const noOwnerKind = chainIds.length === 0
      ? (confirmedNoOwner ? NODE_NO_OWNER_KINDS.confirmed : NODE_NO_OWNER_KINDS.unresolved)
      : ''
    out.push({
      fromSeq: views[startIndex].seq,
      toSeq: views[endIndex].seq,
      chainIds,
      noOwner: chainIds.length === 0,
      noOwnerKind,
    })
  }
  return out
}

/**
 * node 实时轮次索引（`source:'node'`；行形状与 F4-2 `buildRoundAnnotationIndex().byRange` 同形）。
 *
 * @param {Array<{seq:number}>} nodes surface 节点（`session.surface.nodes`；`{seq,heuristicTokens/tokens,time}`）
 * @param {(seq:number)=>object|undefined} eventOf 逐 seq 取会话事件（`session.eventAt`）
 * @param {(event:object)=>object|null} deriveMessage 宿主 `deriveEventMessage`（生产由 provider 注入）
 * @param {{sessionId?:string}} [opts] `sessionId` 写入行（空 = 不限定会话，F4-2 旧行兼容口径）
 * @returns {Array<{fromSeq:number,toSeq:number,roundNo:number,sessionId:string,chainIds:string[],noOwner:boolean,source:'node'}>|null}
 *   `null` = node 不可用/坏输入/异常（fail-closed：调用方按「无 node 标注」处理，⛔ 猜）
 */
export function nodeRoundAnnotationsOf(nodes, eventOf, deriveMessage, opts = {}) {
  try {
    if (typeof deriveMessage !== 'function' || !Array.isArray(nodes)) return null
    const views = seqViewsOf(nodes, eventOf, deriveMessage)
    if (views.length === 0) return null
    const sessionId = textOf(opts?.sessionId)
    return segmentsOf(views).map((segment, index) => ({
      fromSeq: segment.fromSeq,
      toSeq: segment.toSeq,
      // roundNo 仅作证据计数（node 侧不产生跨会话混号；与 F4-2 行同形，正整数）。
      roundNo: index + 1,
      sessionId,
      chainIds: [...segment.chainIds],
      noOwner: segment.noOwner,
      noOwnerKind: segment.noOwnerKind,
      source: 'node',
    }))
  } catch {
    return null
  }
}

/**
 * 诊断视图（只读；供报告/测试核对「哪块落哪个区间、区间为何 noOwner」；永不抛）。
 * @param {Array<object>} nodes
 * @param {(seq:number)=>object|undefined} eventOf
 * @param {Function} deriveMessage
 * @returns {{ok:boolean,segments:Array<object>}|null}
 */
export function describeNodeRounds(nodes, eventOf, deriveMessage) {
  try {
    if (typeof deriveMessage !== 'function' || !Array.isArray(nodes)) return null
    const views = seqViewsOf(nodes, eventOf, deriveMessage)
    return {
      ok: true,
      segments: segmentsOf(views).map((segment, index) => ({
        ...segment,
        roundNo: index + 1,
        blocks: views
          .filter((view) => view.seq >= segment.fromSeq && view.seq <= segment.toSeq)
          .map((view) => {
            const provenance = isObject(view.block?.provenance) ? view.block.provenance : {}
            return {
              seq: view.seq,
              role: textOf(view.block?.role),
              kind: textOf(view.block?.kind),
              realUserTurn: isRealUserTurnBlock(view.block),
              resolved: provenance.resolved === true,
              chainId: textOf(provenance.chainId),
              sourceKind: textOf(provenance.sourceKind),
              attributing: attributingChainOf(provenance) !== '',
            }
          }),
      })),
    }
  } catch {
    return null
  }
}
