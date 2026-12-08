import { isNonEmptyString } from './status-normalize.js'
import { suggestedFollowupIdsOf } from './followup-update.js'
/**
 * chain-followups.js — 链 followups（"推荐后续 / 未完成 / 风险"）账本（**纯函数**，可单测）。
 *
 * 按用户要求
 * ⇒ 符合度里的「待后续」项必须落链，可查、可更新状态、可在看板显示。
 *
 * 设计依据：`早期证据目录` §2/§3；设计稿 v3 §3.0/§3.5/§4.1。
 *
 * 账本形状（写在 chain 文档里；schemaVersion 不变、字段可选、旧链缺失即空）：
 *   chain.followups = [{
 *     id: 'F-<chainId>-<n>',
 *     content: '…',                                  // ≤1000，去重键（同 content 且 status≠done 视为同一条）
 *     kind: '推荐后续' | '未完成' | '风险',
 *     source: { ticketId, reviewId, note },           // 来源工单/审阅/备注（都可空）
 *     suggestedBatch: '早期版本',                        // 建议批次（可空，≤200）
 *     status: 'pending' | 'scheduled' | 'done',
 *     createdAt, updatedAt,                           // ISO 时间
 *   }]
 *
 * 边界：零 `@deepseek-ai/*` import；不读写文件；**永不抛**（脏输入返回 `{ok:false, code, message}`）。
 * 容量：每链 ≤ MAX_FOLLOWUPS（200）；超出时先丢最旧 `done`，仍超则丢最旧一条并返回 `overflow:true`
 * （调用方可另记 `chain/followup-overflow` 事件）。
 */

/** followup 分类（用户口径：推荐后续 / 未完成 / 风险）。 */
export const FOLLOWUP_KINDS = Object.freeze(['推荐后续', '未完成', '风险'])

/** followup 状态：pending（待办）→ scheduled（已排期）→ done（已完成）。 */
export const FOLLOWUP_STATUSES = Object.freeze(['pending', 'scheduled', 'done'])

/**
 * 早期版本：链结束 triage 处置（每个 pending followup 必须给一个）：
 *  - `done`：已办结（带 evidence/note）；
 *  - `scheduled`：并入当前链后续环或明确下一批（带 suggestedBatch/pointer）；
 *  - `escalated`：需用户裁定 ⇒ `needsUser:true`，看板/摘要单列「待你裁定」。
 */
export const FOLLOWUP_DISPOSITIONS = Object.freeze(['done', 'scheduled', 'escalated'])

/** 默认处置：链结束 triage 模式（warn=警告+列出；block=有未 triage ⇒ 阻断 cleanup）。 */
const FOLLOWUP_TRIAGE_MODE = Object.freeze({ WARN: 'warn', BLOCK: 'block' })

/** 每链 followups 上限（容量保护，防 state.json 无限膨胀）。 */
export const MAX_FOLLOWUPS = 200

/**
 * 早期版本 / F9-E E3：
 * **账本退役清退**。E1 停写过渡口（`FOLLOWUPS_AUTOWRITE_RETIRED`）+ E1 前的链终态自动迁移
 * （`migrateChainFollowupsToTopLevel`，含 `legacyWrite` 回放口）已随 E3 归档删账本**物理删除**；
 * 旧 state 里的 `followups` 字段已由 `tools/migrate-followups-e3.mjs` 快照到
 * `.superagent/归档/<date>/followups-*.json` 后删除。
 *
 * 本模块保留的只有：**纯模型/读视图**（`normalizeFollowupInput` / `addFollowup` / `updateFollowup`
 * 供工具收口过渡与旧测试使用；`listFollowups` / `summarizeFollowups` / `triageSummary` /
 * `listFollowupTriageRows` / `formatFollowupRow` 供历史行只读视图与归档展示）。
 * ⛔ 不再有任何自动写路径；⛔ 索引/链终态清理不再调用本模块的迁移/清空函数。
 */

/** 字段长度上限（与工具层一致）。 */
const FOLLOWUP_LIMITS = Object.freeze({
  content: 1000,
  suggestedBatch: 200,
  note: 500,
  evidence: 500,
  pointer: 300,
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const nowIsoDefault = () => new Date().toISOString()

/** 安全单行文本：非字符串 ⇒ ''；超长截断（模板/看板只给指针，不塞全文）。 */
function asLine(value, max = 200) {
  if (typeof value !== 'string') return ''
  const text = value.trim().replace(/\s+/g, ' ')
  if (text === '') return ''
  return text.length > max ? `${text.slice(0, Math.max(1, max - 1))}…` : text
}

/** 空 followups（新链默认值；"链更新重置"的口径之一）。 */
export function emptyFollowups() {
  return []
}

/** 统一的失败对象（永不抛）。 */
function fail(code, message) {
  return { ok: false, code, message }
}

/**
 * 校验/归一化 add/update 的输入。
 *
 * @param {unknown} input `{content, kind?, suggestedBatch?, ticketId?, reviewId?, note?}`
 * @param {{requireContent?: boolean}} [options] update 时 content 可省略
 * @returns {{ok:true, value:{content?:string,kind?:string,suggestedBatch?:string,source?:object,note?:string}}
 *   | {ok:false, code:string, message:string}}
 */
export function normalizeFollowupInput(input, options = {}) {
  try {
    const raw = isObject(input) ? input : {}
    const requireContent = options.requireContent !== false
    const value = {}

    if (raw.content !== undefined && raw.content !== null) {
      if (typeof raw.content !== 'string') return fail('followup/invalid', '`content` 必须是字符串')
      const content = raw.content.trim()
      if (content === '') {
        if (requireContent) return fail('followup/invalid', '`content` 不能为空')
      } else if (content.length > FOLLOWUP_LIMITS.content) {
        return fail('followup/invalid', `\`content\` 过长（最多 ${FOLLOWUP_LIMITS.content} 字符）`)
      } else {
        value.content = content
      }
    } else if (requireContent) {
      return fail('followup/invalid', '`content` 不能为空')
    }

    if (raw.kind !== undefined && raw.kind !== null && raw.kind !== '') {
      if (typeof raw.kind !== 'string' || !FOLLOWUP_KINDS.includes(raw.kind)) {
        return fail('followup/invalid', `\`kind\` 必须是 ${FOLLOWUP_KINDS.join('/')}`)
      }
      value.kind = raw.kind
    }

    if (raw.suggestedBatch !== undefined && raw.suggestedBatch !== null && raw.suggestedBatch !== '') {
      if (typeof raw.suggestedBatch !== 'string') return fail('followup/invalid', '`suggestedBatch` 必须是字符串')
      const batch = raw.suggestedBatch.trim()
      if (batch.length > FOLLOWUP_LIMITS.suggestedBatch) {
        return fail('followup/invalid', `\`suggestedBatch\` 过长（最多 ${FOLLOWUP_LIMITS.suggestedBatch} 字符）`)
      }
      if (batch !== '') value.suggestedBatch = batch
    }

    if (raw.status !== undefined && raw.status !== null && raw.status !== '') {
      if (typeof raw.status !== 'string' || !FOLLOWUP_STATUSES.includes(raw.status)) {
        return fail('followup/invalid', `\`status\` 必须是 ${FOLLOWUP_STATUSES.join('/')}`)
      }
      value.status = raw.status
    }

    // 早期版本 [追加要求 A/B]：triage 处置 / 待裁定标记 / 办结证据 / 排期指针。
    if (raw.disposition !== undefined && raw.disposition !== null && raw.disposition !== '') {
      if (typeof raw.disposition !== 'string' || !FOLLOWUP_DISPOSITIONS.includes(raw.disposition)) {
        return fail('followup/invalid', `\`disposition\` 必须是 ${FOLLOWUP_DISPOSITIONS.join('/')}`)
      }
      value.disposition = raw.disposition
    }
    if (raw.needsUser !== undefined && raw.needsUser !== null) {
      if (typeof raw.needsUser !== 'boolean') return fail('followup/invalid', '`needsUser` 必须是布尔值')
      value.needsUser = raw.needsUser
    }
    if (raw.evidence !== undefined && raw.evidence !== null && raw.evidence !== '') {
      if (typeof raw.evidence !== 'string') return fail('followup/invalid', '`evidence` 必须是字符串')
      const evidence = raw.evidence.trim()
      if (evidence.length > FOLLOWUP_LIMITS.evidence) return fail('followup/invalid', `\`evidence\` 过长（最多 ${FOLLOWUP_LIMITS.evidence} 字符）`)
      if (evidence !== '') value.evidence = evidence
    }
    if (raw.pointer !== undefined && raw.pointer !== null && raw.pointer !== '') {
      if (typeof raw.pointer !== 'string') return fail('followup/invalid', '`pointer` 必须是字符串')
      const pointer = raw.pointer.trim()
      if (pointer.length > FOLLOWUP_LIMITS.pointer) return fail('followup/invalid', `\`pointer\` 过长（最多 ${FOLLOWUP_LIMITS.pointer} 字符）`)
      if (pointer !== '') value.pointer = pointer
    }

    // source 支持两种写法：顶层 `{ticketId, reviewId, note}`（工具/宿主内部传参）或
    // 嵌套 `{source:{ticketId, reviewId, note}}`（直接构造 followup 行时更自然）——合并取非空。
    const rawSource = isObject(raw.source) ? raw.source : {}
    const pick = (name) => {
      const top = raw[name]
      if (top !== undefined && top !== null && top !== '') return top
      return rawSource[name]
    }
    let note
    const noteRaw = pick('note')
    if (noteRaw !== undefined && noteRaw !== null && noteRaw !== '') {
      if (typeof noteRaw !== 'string') return fail('followup/invalid', '`note` 必须是字符串')
      note = noteRaw.trim()
      if (note.length > FOLLOWUP_LIMITS.note) return fail('followup/invalid', `\`note\` 过长（最多 ${FOLLOWUP_LIMITS.note} 字符）`)
    }
    if (note !== undefined) value.note = note

    const source = {}
    const ticketIdRaw = pick('ticketId')
    if (ticketIdRaw !== undefined && ticketIdRaw !== null && ticketIdRaw !== '') {
      if (typeof ticketIdRaw !== 'string') return fail('followup/invalid', '`ticketId` 必须是字符串')
      const ticketId = ticketIdRaw.trim()
      if (ticketId !== '') source.ticketId = ticketId
    }
    const reviewIdRaw = pick('reviewId')
    if (reviewIdRaw !== undefined && reviewIdRaw !== null && reviewIdRaw !== '') {
      if (typeof reviewIdRaw !== 'string') return fail('followup/invalid', '`reviewId` 必须是字符串')
      const reviewId = reviewIdRaw.trim()
      if (reviewId !== '') source.reviewId = reviewId
    }
    if (note !== undefined && note !== '') source.note = note
    if (Object.keys(source).length > 0) value.source = source

    return { ok: true, value }
  } catch (error) {
    return fail('followup/invalid', error instanceof Error ? error.message : String(error))
  }
}

// ---------------------------------------------------------------------------
// 早期版本 / 0.6.15：待办卫生
//   - 规范化去重键（trim/全角半角/去标点/小写）+ 同源近似去重；
//   - 执行者 nextSteps 指令过滤（"环2/本环/记录/注意/必须/请/docs 写报告"等不是真正的后续工作）；
//   - 每链 pending 上限（超出合并为一条"其余 N 条见 note"）；
//   - 链结束 pending 迁移到顶层 `state.followups`（同键合并、已完成不迁移、幂等）。
// ---------------------------------------------------------------------------

/** 每链**未完成** followups 上限（超出合并为一条汇总行）。 */
export const PENDING_PER_CHAIN_LIMIT = 10

/** 执行者 nextSteps 里"指令口吻/元信息"默认过滤规则（可被调用方 options.patterns 覆盖）。 */
const DEFAULT_DIRECTIVE_PATTERNS = Object.freeze([
  /^环\s*\d/i,
  /^第\s*\d+\s*环/,
  /本环/,
  /下一环/,
  /^记录/,
  /记录(到|在|一下)/,
  /注意/,
  /^必须/,
  /^请/,
  /^不要/,
  /^禁止/,
  /^保持/,
  /^确保/,
  /^提醒/,
  /^本工单/,
  /^本批/,
  /^本轮/,
  /^对下一环/,
  /docs\//i,
  /写(到|进)?\s*(报告|docs)/i,
])

/** 全角→半角（ASCII 区）并折叠全角空格。 */
function toHalfWidth(text) {
  if (typeof text !== 'string') return ''
  let out = ''
  for (const ch of text) {
    const code = ch.codePointAt(0)
    if (code >= 0xff01 && code <= 0xff5e) out += String.fromCodePoint(code - 0xfee0)
    else if (code === 0x3000) out += ' '
    else out += ch
  }
  return out
}

const PUNCT_OR_SPACE = /[\p{P}\p{S}\s]/u

/**
 * 规范化内容键：trim → 全角半角归一 → 去标点/符号/空白折叠 → 小写。
 * 用于 followup 去重/近似比较（「请检查 docs 报告。」≡「请检查 docs 报告」）。
 * @param {string} text
 * @returns {string}
 */
function normalizeContentKey(text) {
  if (typeof text !== 'string') return ''
  const half = toHalfWidth(text).toLowerCase()
  let out = ''
  for (const ch of half) out += PUNCT_OR_SPACE.test(ch) ? ' ' : ch
  return out.replace(/\s+/g, ' ').trim()
}

/** followup 去重键（规范化内容；kind 不参与，便于"同键合并"时保留首条 kind）。 */
export function followupDedupeKey(content) {
  return normalizeContentKey(content)
}

/**
 * 两条内容是否近似重复（规范化相同，或同来源工单且一方包含另一方、较短/较长 ≥ 0.6）。
 * @param {string} left
 * @param {string} right
 * @param {{sameSource?: boolean}} [options]
 */
function areNearDuplicate(left, right, options = {}) {
  const a = normalizeContentKey(left)
  const b = normalizeContentKey(right)
  if (a === '' || b === '') return false
  if (a === b) return true
  if (options.sameSource !== true) return false
  if (!(a.includes(b) || b.includes(a))) return false
  const min = Math.min(a.length, b.length)
  const max = Math.max(a.length, b.length)
  return max > 0 && min / max >= 0.6
}

/**
 * 判断一条 nextSteps 是否"指令口吻/元信息"（对下一环的指示、口径提醒、写报告指示等）。
 * 这类条目**不是**后续工作，不应自动落链（可放 summary/notes）。
 * @param {string} text
 * @param {{patterns?: RegExp[]}} [options]
 */
export function isDirectiveStep(text, options = {}) {
  const value = typeof text === 'string' ? text.trim() : ''
  if (value === '') return false
  const half = toHalfWidth(value)
  const patterns = Array.isArray(options.patterns) && options.patterns.length > 0 ? options.patterns : DEFAULT_DIRECTIVE_PATTERNS
  for (const pattern of patterns) {
    try {
      if (pattern instanceof RegExp ? pattern.test(half) : false) return true
    } catch {
      /* 非法正则忽略 */
    }
  }
  return false
}

/**
 * 过滤执行者 nextSteps：只保留"真正后续工作"。
 * @param {unknown} steps
 * @param {{patterns?: RegExp[], limit?: number}} [options]
 * @returns {{actionable: string[], filtered: string[]}}
 */
export function filterActionableNextSteps(steps, options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 20
  const rows = Array.isArray(steps) ? steps.filter((step) => typeof step === 'string' && step.trim() !== '') : []
  const actionable = []
  const filtered = []
  for (const step of rows) {
    const text = step.trim()
    if (isDirectiveStep(text, options)) filtered.push(text)
    else if (!actionable.includes(text)) actionable.push(text)
    if (actionable.length >= limit) break
  }
  return { actionable, filtered }
}

/**
 * 折叠容器识别：新行带 `collapse:true`；旧行按 content 前缀兼容识别（`其余 N 条见 note`）。
 * @param {object} row
 * @returns {boolean}
 */
function isCollapseRow(row) {
  if (!isObject(row)) return false
  if (row.collapse === true) return true
  return typeof row.content === 'string' && /^其余 \d+ 条见 note$/.test(row.content)
}

/** 折叠容器里的子行明细（新增模型 `source.collapsedRows`；旧容器无 ⇒ []）。 */
function collapseChildrenOf(row) {
  if (!isObject(row) || !isObject(row.source) || !Array.isArray(row.source.collapsedRows)) return []
  return row.source.collapsedRows.filter((child) => isObject(child) && typeof child.id === 'string' && child.id !== '')
}

/** 普通行 → 折叠子行（**保留 id/正文/分类/处置/批次/来源/证据指针**，保证可逆向恢复、triage 不静默丢）。 */
function collapseChildOf(row) {
  const child = {
    id: typeof row.id === 'string' ? row.id : '',
    content: typeof row.content === 'string' ? row.content : '',
    kind: FOLLOWUP_KINDS.includes(row.kind) ? row.kind : '未完成',
    status: typeof row.status === 'string' ? row.status : 'pending',
  }
  for (const key of ['disposition', 'suggestedBatch', 'pointer', 'evidence']) {
    if (typeof row[key] === 'string' && row[key] !== '') child[key] = row[key]
  }
  if (row.needsUser === true) child.needsUser = true
  if (isObject(row.source)) {
    const source = {}
    for (const key of ['ticketId', 'reviewId', 'note']) {
      if (typeof row.source[key] === 'string' && row.source[key] !== '') source[key] = row.source[key]
    }
    if (Object.keys(source).length > 0) child.source = source
  }
  if (typeof row.createdAt === 'string') child.createdAt = row.createdAt
  return child
}

/** 折叠子行 → 普通可迁移行（复活/triage 交互用）。 */
function childToRow(child, at) {
  return {
    id: child.id,
    content: typeof child.content === 'string' ? child.content : '',
    kind: FOLLOWUP_KINDS.includes(child.kind) ? child.kind : '未完成',
    status: typeof child.status === 'string' && FOLLOWUP_STATUSES.includes(child.status) ? child.status : 'pending',
    source: isObject(child.source) ? { ...child.source } : {},
    suggestedBatch: typeof child.suggestedBatch === 'string' ? child.suggestedBatch : '',
    ...(typeof child.disposition === 'string' ? { disposition: child.disposition } : {}),
    ...(child.needsUser === true ? { needsUser: true } : {}),
    ...(typeof child.evidence === 'string' ? { evidence: child.evidence } : {}),
    ...(typeof child.pointer === 'string' ? { pointer: child.pointer } : {}),
    createdAt: typeof child.createdAt === 'string' ? child.createdAt : at,
    updatedAt: at,
    resurrectedAt: at,
    ...(typeof child.triagedVia === 'string' ? { triagedVia: child.triagedVia } : {}),
  }
}

/** 折叠容器 note（子行正文连接，≤note 上限；note 是派生展示，triage 备注另存 triageNote）。 */
function collapseNoteOf(children) {
  const lines = children.map((child) => asLine(child.content, 200)).filter((line) => line !== '')
  return lines.join('；').slice(0, FOLLOWUP_LIMITS.note)
}

/** 行是否仍待 triage（pending 且无 disposition/needsUser）——只有这类行可被折叠。 */
function isUntriagedRow(row) {
  if (!isObject(row) || row.status !== 'pending' || row.needsUser === true) return false
  const disposition = isNonEmptyString(row.disposition) && FOLLOWUP_DISPOSITIONS.includes(row.disposition) ? row.disposition : ''
  return disposition === ''
}

/** 子行是否已 triage（已带处置 ⇒ 迁移/可展开，不留在折叠容器里等 triage）。 */
function isTriagedChild(child) {
  if (!isObject(child)) return false
  if (child.needsUser === true) return true
  if (typeof child.status === 'string' && (child.status === 'done' || child.status === 'scheduled')) return true
  return isNonEmptyString(child.disposition) && FOLLOWUP_DISPOSITIONS.includes(child.disposition)
}

/**
 * 把超出上限的旧 **未 triage pending** followups 折叠进一个 `其余 N 条见 note` 容器（就地）。
 *
 * fold-loss 根因修复（早期版本 R3，若干类；用户口径「修根因，⛔ 不静默销项」）：
 *  ① 只折叠未 triage 的 pending：已 triage（scheduled/escalated/done，带 disposition/pointer/evidence）
 * 折叠即丢语义 ⇒ 永不折叠；容量上限只防自动堆积，不吞已处置项；
 *  ② 容器自身**绝不参与折叠**（旧实现可把容器折进新容器后再 splice 掉 ⇒ 累积 note 全丢）；
 *  ③ 被折叠行以 `source.collapsedRows` 完整保留（id/正文/分类/批次/来源/证据指针），
 *    `updateFollowup(containerId)` 的 triage 处置会传播到子行；子行也可按 id 直接 triage（复活）；
 *  ④ `source.note` 是派生展示，triage 备注写 `source.triageNote`（旧实现 triage note 会覆盖合并明细）；
 *  ⑤ 链结束迁移/清空前展开子行（已 triage 的迁顶层、未 triage 的进顶层待 triage 队列，逐条不丢）。
 *
 * @returns {number} 被折叠的行数（0=未触发）
 */
function collapsePendingOverflow(rows, at) {
  try {
    if (!Array.isArray(rows)) return 0
    const active = rows.filter((row) => isObject(row) && row.status !== 'done')
    if (active.length <= PENDING_PER_CHAIN_LIMIT) return 0
    const existing = rows.find((row) => isCollapseRow(row))
    const foldable = active.filter((row) => !isCollapseRow(row) && isUntriagedRow(row))
    if (foldable.length === 0) return 0
    const excess = active.length - PENDING_PER_CHAIN_LIMIT
    const mergeRows = foldable.slice(0, excess)
    if (mergeRows.length === 0) return 0
    let collapse = existing
    if (collapse === undefined) {
      collapse = {
        id: `F-collapse-${maxSequenceOf(rows) + 1}`,
        content: '',
        kind: '未完成',
        source: {},
        suggestedBatch: '',
        status: 'pending',
        collapse: true,
        createdAt: at,
        updatedAt: at,
      }
      rows.push(collapse)
    }
    const previousChildren = collapseChildrenOf(collapse)
    const hadChildrenModel = isObject(collapse.source) && Array.isArray(collapse.source.collapsedRows)
    const previousNote = isObject(collapse.source) && typeof collapse.source.note === 'string' ? collapse.source.note : ''
    const children = [...previousChildren]
    for (const row of mergeRows) {
      const child = collapseChildOf(row)
      if (child.id !== '' && !children.some((item) => item.id === child.id)) children.push(child)
    }
    // 旧容器（无 collapsedRows 模型）已有 note 明细 ⇒ 不覆盖丢弃，拼上新明细。
    const derivedNote = collapseNoteOf(children)
    const note = hadChildrenModel || previousNote === '' ? derivedNote : [previousNote, derivedNote].filter((value) => value !== '').join('；').slice(0, FOLLOWUP_LIMITS.note)
    collapse.collapse = true
    collapse.source = { ...(isObject(collapse.source) ? collapse.source : {}), collapse: true, collapsedRows: children, note }
    collapse.content = `其余 ${children.length} 条见 note`
    collapse.updatedAt = at
    const removeSet = new Set(mergeRows)
    let index = rows.length - 1
    while (index >= 0) {
      if (removeSet.has(rows[index])) rows.splice(index, 1)
      index -= 1
    }
    return mergeRows.length
  } catch {
    return 0
  }
}

/** 展平展示行（折叠容器 → 子行；无子行的旧容器保留自身）——注入/看板/triage 展示用。 */
export function listFollowupTriageRows(rows) {
  const out = []
  for (const row of Array.isArray(rows) ? rows.filter(isObject) : []) {
    const children = isCollapseRow(row) ? collapseChildrenOf(row) : []
    if (children.length === 0) {
      out.push(row)
      continue
    }
    for (const child of children) {
      out.push({
        ...child,
        kind: FOLLOWUP_KINDS.includes(child.kind) ? child.kind : '未完成',
        status: typeof child.status === 'string' ? child.status : 'pending',
        collapsedInto: typeof row.id === 'string' ? row.id : '',
      })
    }
  }
  return out
}

/**
 * 早期版本 / F9-E E3：`expandCollapsedFollowups` 已删除（唯一调用方 finalize/migrate 已清退；读视图用 `listFollowupTriageRows`）。
 */

/**
 * 早期版本 / F9-E E3：`migrateChainFollowupsToTopLevel` 已删除（E1 停写过渡口/legacyWrite 回放口一并清退；
 * 存量已由 `tools/migrate-followups-e3.mjs` 归档快照后删除，⛔ 不再有链终态自动迁移/写顶层路径）。
 */

/** 确保 `chain.followups` 是数组（就地 normalize；返回数组）。 */
function ensureRows(chain) {
  if (!isObject(chain)) return undefined
  if (!Array.isArray(chain.followups)) chain.followups = []
  return chain.followups
}

/** 现有 id 的最大序号（`F-<chainId>-<n>`；解析不出 ⇒ 0）。 */
function maxSequenceOf(rows) {
  let max = 0
  for (const row of rows) {
    const id = isObject(row) && typeof row.id === 'string' ? row.id : ''
    const matched = /^F-(.+)-(\d+)$/.exec(id)
    if (!matched) continue
    const value = Number.parseInt(matched[2], 10)
    if (Number.isSafeInteger(value) && value > max) max = value
  }
  return max
}

/**
 * 追加一条 followup（同链内 content 相同且 status≠done ⇒ 去重：更新 updatedAt/note/suggestedBatch）。
 *
 * @param {object} chain 链对象（就地写 `chain.followups`）
 * @param {object} input `{content, kind?, suggestedBatch?, ticketId?, reviewId?, note?}`
 * @param {{now?:string}} [options]
 * @returns {{ok:true, followup:object, deduped:boolean, overflow:boolean, collapsed:number}
 *   | {ok:false, code:string, message:string}}
 */
export function addFollowup(chain, input, options = {}) {
  try {
    if (!isObject(chain)) return fail('followup/bad-chain', 'followups 只能写进链对象（state.chains[chainId]）')
    const normalized = normalizeFollowupInput(input, { requireContent: true })
    if (normalized.ok !== true) return normalized
    const rows = ensureRows(chain)
    if (rows === undefined) return fail('followup/bad-chain', 'followups 只能写进链对象（state.chains[chainId]）')
    const at = isNonEmptyString(options.now) ? options.now : nowIsoDefault()
    const value = normalized.value
    // 早期版本 [任务单 3]：规范化去重（trim/全角半角/去标点/小写）+ **同源近似**去重；
    // 完全重复/近似重复都不重复落（更新原行的 updatedAt/note/批次/分类）。
    const sourceTicketId = isObject(value.source) && isNonEmptyString(value.source.ticketId) ? value.source.ticketId : ''
    const duplicate = rows.find((row) => {
      if (!isObject(row) || row.status === 'done') return false
      // fold-loss：折叠容器不参与去重合并（容器是展示/容量载体；新内容不得把它当同键目标覆盖掉明细）。
      if (isCollapseRow(row)) return false
      if (typeof row.content !== 'string') return false
      const sameSource = sourceTicketId !== '' && isObject(row.source) && row.source.ticketId === sourceTicketId
      return areNearDuplicate(row.content, value.content, { sameSource })
    })
    if (isObject(duplicate)) {
      duplicate.updatedAt = at
      duplicate.dedupeKey = followupDedupeKey(duplicate.content)
      if (value.note !== undefined && value.note !== '') {
        duplicate.source = { ...(isObject(duplicate.source) ? duplicate.source : {}), note: value.note }
      }
      if (value.suggestedBatch !== undefined && value.suggestedBatch !== '') duplicate.suggestedBatch = value.suggestedBatch
      if (value.kind !== undefined) duplicate.kind = value.kind
      return { ok: true, followup: duplicate, deduped: true, overflow: false, collapsed: 0 }
    }
    let overflow = false
    // 容量保护：≥MAX ⇒ 先丢最旧 done；仍超 ⇒ 丢最旧一条并标 overflow。
    // 早期版本：接近容量上限时不套用"每链 pending 上限合并"（容量测试/历史数据保真；上限只防自动堆积）。
    const nearCapacity = rows.length >= MAX_FOLLOWUPS - 1
    if (rows.length >= MAX_FOLLOWUPS) {
      const doneIndex = rows.findIndex((row) => isObject(row) && row.status === 'done')
      if (doneIndex >= 0) rows.splice(doneIndex, 1)
      if (rows.length >= MAX_FOLLOWUPS) {
        rows.shift()
        overflow = true
      }
    }
    const followup = {
      id: `F-${String(chain.id ?? 'chain')}-${maxSequenceOf(rows) + 1}`,
      content: value.content,
      dedupeKey: followupDedupeKey(value.content),
      kind: value.kind ?? '未完成',
      source: { ...(value.source ?? {}) },
      suggestedBatch: value.suggestedBatch ?? '',
      // 早期版本 [追加要求 A/B]：初始 disposition 可选；escalated ⇒ needsUser 单列。
      ...(value.disposition === undefined ? {} : { disposition: value.disposition }),
      ...(value.needsUser === true || value.disposition === 'escalated' ? { needsUser: true } : {}),
      ...(value.evidence === undefined ? {} : { evidence: value.evidence }),
      ...(value.pointer === undefined ? {} : { pointer: value.pointer }),
      status: value.disposition === 'done'
        ? 'done'
        : (value.disposition === 'scheduled' ? 'scheduled' : (value.status ?? 'pending')),
      createdAt: at,
      updatedAt: at,
    }
    rows.push(followup)
    // 早期版本 [任务单 3]：每链 pending 上限（默认 10）——超出把最旧的合并为一条「其余 N 条见 note」。
    // `options.capPending === false` 可关闭（容量压力测试/兼容旧行为用）。
    const collapsed = options.capPending === false || nearCapacity ? 0 : collapsePendingOverflow(rows, at)
    return { ok: true, followup, deduped: false, overflow, collapsed }
  } catch (error) {
    return fail('followup/internal', error instanceof Error ? error.message : String(error))
  }
}

/**
 * 更新一条 followup（状态迁移 pending→scheduled→done、内容/分类/批注修正）。
 *
 * @param {object} chain 链对象
 * @param {string} id followup id
 * @param {object} patch `{status?, content?, kind?, suggestedBatch?, note?}`
 * @param {{now?:string}} [options]
 * @returns {{ok:true, followup:object} | {ok:false, code:'followup/not-found'|'followup/invalid', message:string}}
 */
export function updateFollowup(chain, id, patch, options = {}) {
  try {
    if (!isObject(chain)) return fail('followup/invalid', 'followups 只能写进链对象（state.chains[chainId]）')
    const rows = Array.isArray(chain.followups) ? chain.followups : []
    if (!isObject(patch)) return fail('followup/invalid', 'patch 必须是对象')
    const normalized = normalizeFollowupInput(patch, { requireContent: false })
    if (normalized.ok !== true) return normalized
    const value = normalized.value
    const at = isNonEmptyString(options.now) ? options.now : nowIsoDefault()
    let target = rows.find((row) => isObject(row) && row.id === id)
    let resurrected = false
    let collapseId = ''
    if (!isObject(target)) {
      // fold-loss 根因③：折叠子行按 id 可交互（triage 不静默丢）⇒ 从容器明细复活为普通行后更新。
      const found = findCollapsedChild(rows, id)
      if (found === undefined) {
        // 早期版本 R4：链内 not-found 也复用**单一反查实现**
        // （`followup-update.suggestedFollowupIdsOf`：migratedFrom + F-⇄FU 形态）→ 只给建议，
        // fail-soft：零写入/零事件/不改 id；未知 id 仍原 not-found 无建议。
        const suggestions = suggestedFollowupIdsOf(rows, id)
        return {
          ...fail('followup/not-found', `followup ${String(id)} 不存在`),
          ...(suggestions.length === 0 ? {} : { suggestedId: suggestions[0] }),
          ...(suggestions.length > 1 ? { suggestedIds: suggestions } : {}),
        }
      }
      collapseId = typeof found.container.id === 'string' ? found.container.id : ''
      const stay = found.children.filter((child) => child.id !== id)
      if (stay.length === 0) {
        const containerIndex = rows.indexOf(found.container)
        if (containerIndex >= 0) rows.splice(containerIndex, 1)
      } else {
        found.container.source = { ...(isObject(found.container.source) ? found.container.source : {}), collapsedRows: stay, note: collapseNoteOf(stay) }
        found.container.content = `其余 ${stay.length} 条见 note`
        found.container.updatedAt = at
      }
      target = childToRow(found.child, at)
      rows.push(target)
      resurrected = true
    }
    if (value.content !== undefined) target.content = value.content
    if (value.kind !== undefined) target.kind = value.kind
    if (value.suggestedBatch !== undefined) target.suggestedBatch = value.suggestedBatch
    // fold-loss 根因④：折叠容器的合并明细 note **不可被 triage备注覆盖** ⇒ triage 备注写 source.triageNote。
    if (value.note !== undefined) {
      const source = isObject(target.source) ? target.source : {}
      if (isCollapseRow(target)) {
        const previous = typeof source.triageNote === 'string' ? source.triageNote : ''
        target.source = { ...source, triageNote: [previous, value.note].filter((item) => item !== '').join('；').slice(0, FOLLOWUP_LIMITS.note) }
      } else {
        target.source = { ...source, note: value.note }
      }
    }
    // 早期版本 [追加要求 A/B]：triage 处置（done ⇒ status=done；scheduled ⇒ status=scheduled；
    // escalated ⇒ needsUser:true 单列「待你裁定」）。显式 status 优先于 disposition 推导。
    if (value.disposition !== undefined) {
      target.disposition = value.disposition
      if (value.disposition === 'done') target.status = 'done'
      else if (value.disposition === 'scheduled') target.status = 'scheduled'
      else if (value.disposition === 'escalated') target.needsUser = true
    }
    if (value.status !== undefined) target.status = value.status
    if (value.needsUser !== undefined) target.needsUser = value.needsUser
    if (value.evidence !== undefined) target.evidence = value.evidence
    if (value.pointer !== undefined) target.pointer = value.pointer
    /**
     * 早期版本 R4：**链内 followup done 路径统一同事务清
     * `needsUser`+`disposition`**（真机：链内行 `status:done` 后仍
     * `needsUser:true`/`disposition:'escalated'`，看板「待你裁定」继续显示）。
     *  - `status=done`（本字段/由 disposition=done 推导）⇒ 无条件清 `needsUser`、`disposition` 归一
     *    `done`（本次显式 escalated 与终态冲突时以终态为准）；
     *  - 非终态 ⇒ 保持旧语义（显式 disposition=escalated ⇒ needsUser:true）。
     */
    if (target.status === 'done') {
      if (target.needsUser !== undefined) delete target.needsUser
      if (target.disposition !== 'done') target.disposition = 'done'
    } else if (target.needsUser !== true) delete target.needsUser
    if (target.disposition === undefined) delete target.disposition
    if (target.evidence === undefined) delete target.evidence
    if (target.pointer === undefined) delete target.pointer
    target.updatedAt = at
    // fold-loss 根因④：对折叠容器的 triage 处置传播到其子行（一次处置覆盖整组；子行带 triagedVia，
    // 后续迁移逐条带 disposition/批次/指针，不丢语义）。
    const propagated = isCollapseRow(target) ? propagateTriageToChildren(target, value, at) : 0
    return {
      ok: true,
      followup: target,
      ...(resurrected ? { resurrected: true, collapseId } : {}),
      ...(propagated > 0 ? { propagated } : {}),
    }
  } catch (error) {
    return fail('followup/invalid', error instanceof Error ? error.message : String(error))
  }
}

/** 在折叠容器里按 id 找子行。 */
function findCollapsedChild(rows, id) {
  for (const container of Array.isArray(rows) ? rows : []) {
    if (!isCollapseRow(container)) continue
    const children = collapseChildrenOf(container)
    const child = children.find((item) => item.id === id)
    if (child !== undefined) return { container, child, children }
  }
  return undefined
}

/**
 * 折叠容器 triage 处置传播到子行（disposition/status/needsUser/suggestedBatch/pointer/evidence）。
 * @returns {number} 传播的子行数
 */
function propagateTriageToChildren(container, value, at) {
  try {
    if (!isCollapseRow(container) || !isObject(value)) return 0
    const keys = ['disposition', 'status', 'needsUser', 'suggestedBatch', 'pointer', 'evidence']
    if (!keys.some((key) => value[key] !== undefined)) return 0
    const children = collapseChildrenOf(container)
    if (children.length === 0) return 0
    for (const child of children) {
      for (const key of keys) {
        if (value[key] === undefined) continue
        if (key === 'needsUser') {
          if (value.needsUser === true) child.needsUser = true
          else delete child.needsUser
          continue
        }
        if (value[key] !== '') child[key] = value[key]
      }
      if (value.disposition === 'done') child.status = 'done'
      else if (value.disposition === 'scheduled') child.status = 'scheduled'
      else if (value.disposition === 'escalated') child.needsUser = true
      // 早期版本 R4 [Q2-③]：折叠容器 `status=done` 处置传播到子行时同样清 needsUser + disposition 归一 done
      // （否则容器已 done、子行仍 needsUser:true 继续计入「待你裁定」噪音）。
      if (child.status === 'done') {
        delete child.needsUser
        child.disposition = 'done'
      }
      child.triagedVia = typeof container.id === 'string' ? container.id : 'collapse'
      child.triagedAt = at
    }
    container.source = { ...(isObject(container.source) ? container.source : {}), collapsedRows: children }
    return children.length
  } catch {
    return 0
  }
}

/**
 * 列出 followups（按创建顺序；`limit` 保留最近的 N 条，缺省 50）。
 *
 * @param {object} chain 链对象
 * @param {{status?:string, kind?:string, limit?:number}} [options]
 * @returns {object[]} 行数组（永不抛；脏输入 ⇒ []）
 */
export function listFollowups(chain, options = {}) {
  try {
    const rows = isObject(chain) && Array.isArray(chain.followups) ? chain.followups.filter(isObject) : []
    const status = isNonEmptyString(options.status) ? options.status : undefined
    const kind = isNonEmptyString(options.kind) ? options.kind : undefined
    const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 50
    const matched = rows.filter((row) => (status === undefined || row.status === status) && (kind === undefined || row.kind === kind))
    return matched.length > limit ? matched.slice(-limit) : matched
  } catch {
    return []
  }
}

/**
 * followups 统计（看板/注入摘要用）。
 *
 * @param {object} chain 链对象
 * @returns {{total:number, pending:number, scheduled:number, done:number, byKind:object}}
 */
export function summarizeFollowups(chain) {
  const summary = { total: 0, pending: 0, scheduled: 0, done: 0, byKind: {} }
  try {
    for (const kind of FOLLOWUP_KINDS) summary.byKind[kind] = 0
    const rows = isObject(chain) && Array.isArray(chain.followups) ? chain.followups.filter(isObject) : []
    for (const row of rows) {
      summary.total += 1
      if (row.status === 'pending' || row.status === 'scheduled' || row.status === 'done') summary[row.status] += 1
      if (FOLLOWUP_KINDS.includes(row.kind)) summary.byKind[row.kind] += 1
    }
    return summary
  } catch {
    return summary
  }
}

/**
 * 早期版本：链结束 triage 统计（纯函数，永不抛）。
 *
 * 口径：**每个 pending（非 done / 非 scheduled）followup 必须给处置**（disposition），
 * 未给处置的是 `untriaged`（cleanup 标记 `pending-triage` 并在秘书摘要里列出）。
 *
 * @param {object} chain 链对象
 * @returns {{total:number, done:number, scheduled:number, escalated:number, untriaged:number,
 *   pendingTriage:Array<{id:string, content:string, kind:string}>}}
 */
export function triageSummary(chain) {
  const summary = { total: 0, done: 0, scheduled: 0, escalated: 0, untriaged: 0, pendingTriage: [] }
  try {
    const rows = isObject(chain) && Array.isArray(chain.followups) ? chain.followups.filter(isObject) : []
    // fold-loss 根因⑥：triage 统计展开折叠容器（子行逐条计入；容器自身不再被当成 1 条"假 triage"），
    // ⇒ cleanup 的 pending-triage 门禁/计数能看见被折叠的未 triage 项（不静默销项）。
    const triageRows = listFollowupTriageRows(rows)
    for (const row of triageRows) {
      summary.total += 1
      const disposition = isNonEmptyString(row.disposition) && FOLLOWUP_DISPOSITIONS.includes(row.disposition) ? row.disposition : ''
      if (row.status === 'done' || disposition === 'done') {
        summary.done += 1
        continue
      }
      if (row.status === 'scheduled' || disposition === 'scheduled') {
        summary.scheduled += 1
        continue
      }
      if (row.needsUser === true || disposition === 'escalated') {
        summary.escalated += 1
        continue
      }
      summary.untriaged += 1
      if (summary.pendingTriage.length < 20) {
        summary.pendingTriage.push({
          id: isNonEmptyString(row.id) ? row.id : '',
          content: asLine(row.content, 120),
          kind: isNonEmptyString(row.kind) ? row.kind : '未完成',
          ...(isNonEmptyString(row.collapsedInto) ? { collapsedInto: row.collapsedInto } : {}),
        })
      }
    }
    return summary
  } catch {
    return summary
  }
}

/**
 * 单行渲染（注入/看板用）：`F-…（未完成·pending）内容｜批次 早期版本｜来源 T-…`。
 *
 * @param {object} followup followup 行
 * @returns {string} 单行文本（永不抛）
 */
export function formatFollowupRow(followup) {
  try {
    if (!isObject(followup)) return '（无效 followup）'
    const id = asLine(followup.id, 80) || 'F-?'
    const kind = asLine(followup.kind, 20) || '未完成'
    const status = asLine(followup.status, 20) || 'pending'
    const content = asLine(followup.content, 120) || '（无内容）'
    const batch = asLine(followup.suggestedBatch, 40)
    const ticketId = isObject(followup.source) ? asLine(followup.source.ticketId, 40) : ''
    const parts = [`${id}（${kind}·${status}）${content}`]
    if (batch !== '') parts.push(`批次 ${batch}`)
    if (ticketId !== '') parts.push(`来源 ${ticketId}`)
    return parts.join('｜')
  } catch {
    return '（无效 followup）'
  }
}
