/**
 * card-template.js — 执行者任务卡模板：尺寸口径 + 指针解析/定位 + 模板构建（早期版本 R2 / W3）。
 *
 * 唯一权威口径（`早期证据目录` §C1–C3 + `早期证据目录` §1 W3）：
 *  - 尺寸 metric = executor 票 `task` 字符串的 UTF-8 字节数（`CARD_METRIC`）；
 *  - 目标 p90 ≤ `CARD_SIZE_LIMIT_BYTES`（4096B）；p90 用 nearest-rank（`idx=ceil(0.9n)-1`）；
 *  - 长口径改指针（`.superagent/tmp/<batch>/ring-plan.md §RN` / `.superagent/tmp/<batch>/<ring>-manager/plan.md §<标题>` /
 *    `docs/设计-*.md §<小节>`），卡里只留 **判据/证据/禁区**；
 *  - 超限 ⇒ **结构化拒绝**（`card/too-large`），⛔ 不静默截断判据/证据/禁区语义。
 *
 * 导出面（供 plan.js（唯一生产接线）、统计脚本、单测共用）：
 *  - 常量：`CARD_SIZE_LIMIT_BYTES` / `CARD_METRIC` / `CARD_TEMPLATE_VERSION` / 各段上限
 *  - C2 唯一来源：`CARD_READ_VERIFY_REQUIREMENT`（实读校正目标文本；卡与状态卡同源引用，⛔ 复制文案）
 *  - 模板：`buildExecutorCardTemplate`（ok / card-too-large 结构化返回）
 *  - 指针：`parseCardPointer`（纯文本解析）/ `resolveCardPointer`（真实 stat/读文件定位小节）
 *  - 尺寸：`cardByteSize` / `percentile90` / `cardSizeStats`
 *
 * 约束：零 `@deepseek-ai/*` import、⛔ 不 import `plugin/index.js`；除 `resolveCardPointer` 的只读
 * stat/readFile 外无 IO；⛔ 不写任何文件/状态。
 */
import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, relative, resolve as resolvePath } from 'node:path'

// A4 单根整合：tmp 写点单源 = workspace-root#TMP_DIR（`.superagent/tmp`；本地 leaf、零业务依赖）。
import { TMP_DIR } from './workspace-root.js'

/** W3 硬指标：卡尺寸上限（UTF-8 字节，p90 目标）。 */
export const CARD_SIZE_LIMIT_BYTES = 4096

/** 尺寸 metric 标识（统计/报告用；单一来源）。 */
export const CARD_METRIC = 'utf8-bytes-of-task'

/** 模板版本（契约版本；文案微调须升版本或报告说明）。 */
// C2（授权 2026-12-02 §一 C2）：判据段追加「实读校正」固定要求 ⇒ 契约文案变更，升版本；测试锚 m79-dev78-ring2:87 同步。
export const CARD_TEMPLATE_VERSION = 'c2-read-verify-v1'

/**
 * C2 实读校正硬卡「目标文本」（**唯一来源**，逐字用户要求；⛔ 不得改写/增删标点/复制到别处）。
 * 消费点：`CARD_DEFAULT_SECTIONS.criteria`（环卡/任务卡）、`per-ticket.js#buildHandoffCard` 必读段。
 * 实测 UTF-8 192B（无尾句号；环计划估 ≈210B ⇒ 以实测为准）。
 */
export const CARD_READ_VERIFY_REQUIREMENT =
  '授权文档/file:line 仅作语义指引；动手前必须由 R1 环实读现盘确认函数名与行号，⛔ 直接照抄；实读与文档不符 ⇒ 报告标「勘误」并以后者为准'

/** 各段上限（构建期校验；超段 ⇒ 结构化拒绝，⛔ 不静默截断语义）。 */
export const CARD_POINTER_MAX_BYTES = 400
export const CARD_VERBATIM_MAX_BYTES = 800
export const CARD_SECTION_MAX_BYTES = 1200
export const CARD_TITLE_MAX_BYTES = 200
export const CARD_NOTE_MAX_BYTES = 400

/** 模板构建失败码。 */
export const CARD_TOO_LARGE_CODE = 'card/too-large'
export const CARD_BAD_POINTER_CODE = 'card/bad-pointer'

/** 指针路径前缀白名单（W3/A4：只允许工作区内 `.superagent/tmp/`、`_tmp/`（兼容已归档旧计划指针）或 `docs/`）。 */
const POINTER_PREFIXES = [`${TMP_DIR}/`, '_tmp/', 'docs/']

/** 卡里必须保留的三段（语义不得丢）。 */
export const CARD_REQUIRED_SECTIONS = Object.freeze(['criteria', 'evidence', 'forbidden'])
const SECTION_LABELS = Object.freeze({
  criteria: '判据',
  evidence: '证据',
  forbidden: '禁区',
})

/** 固定要求行默认值（C3：插件生成卡固定带上这三段）。 */
export const CARD_DEFAULT_SECTIONS = Object.freeze({
  // C2：判据段末尾追加「实读校正」固定要求（同源常量，⛔ 复制文案）。段总字节 125→317B，
  // 远低于 `CARD_SECTION_MAX_BYTES=1200`；`forbidden` 段逐字不变（m103-f9d-r1:416-417、m111-dev94-r2:532-535 依赖）。
  criteria: `按来源段落里写的验收判据逐条执行；判据无法区分"改对了/没改" ⇒ 停下上报，⛔ 不报 PASS。${CARD_READ_VERIFY_REQUIREMENT}`,
  evidence: '报告必须带 tests[{cmd,exit}] 与 evidence[{path,sha256,bytes}]（相对路径）；写出改动/风险/未完成。',
  // 早期版本 / F9-D R1 旧口径（执行者面不注册该工具 ⇒ 只写 nextSteps）**已被 早期版本 R2 B1 覆盖**：执行者面
  // **已条件注册** `superagent_longrun_host`（同一 name/handler/定义，单一来源 host/longrun.js；`core.longrunHost`
  // 可用才装）⇒ 长命令「先登记托管」（落 `state.longRuns` + 向 lead 注入一行），登记**不启动进程**；仍 ⛔ 自起
  // 后台 job 干等；工具不可用/登记被拒 ⇒ 报告 nextSteps 交总管/lead（旧兜底保留）。文案微调不升
  // `CARD_TEMPLATE_VERSION`（报告单列说明）。
  forbidden: '⛔ 不扩大范围、不顺手优化、不装依赖、不改工作目录外文件；完成后停下等审查。⛔ 不要为了等长命令在自己回合内起后台 job 干等（回合结束/宿主清理会 teardown 你名下 job）；**长命令必须 `superagent_longrun_host` 托管**（执行者面已条件注册：登记=落 `state.longRuns`+向秘书注入一行，由秘书名下 job 执行，⛔ 不自动启动进程；工具不可用/登记被拒 ⇒ 命令+指针+验收写进报告 nextSteps 交总管/秘书）。',
})

/** 指针段占位模板（manager 提示词/报告引用同一份口径）。 */
export const CARD_POINTER_TEMPLATE = `【作业卡】${TMP_DIR}/<batch>/ring-plan.md §R<N>（设计卡：docs/<设计卡>.md §<小节>）`

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''

/** UTF-8 字节数（唯一尺寸口径；非字符串记 0）。 */
export function cardByteSize(text) {
  return isNonEmptyString(text) ? Buffer.byteLength(text, 'utf8') : 0
}

/** 按 UTF-8 字节裁剪（只用于展示/建议文案，不用于静默截断判据/证据/禁区）。 */
function clipBytes(text, maxBytes) {
  const value = typeof text === 'string' ? text : ''
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value
  let bytes = 0
  let out = ''
  for (const char of value) {
    const size = Buffer.byteLength(char, 'utf8')
    if (bytes + size > Math.max(0, maxBytes - 3)) break
    bytes += size
    out += char
  }
  return `${out}…`
}

/** nearest-rank 分位（0-based 排序后 idx=ceil(p/100*n)-1；n=0 ⇒ null）。 */
function percentileNearestRank(values, p) {
  const list = Array.isArray(values) ? values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b) : []
  if (list.length === 0) return null
  const idx = Math.max(0, Math.ceil((p / 100) * list.length) - 1)
  return list[Math.min(idx, list.length - 1)]
}

/**
 * p90（nearest-rank；公式 idx=ceil(0.9*n)-1，0-based 升序取值；n=0 ⇒ null）。
 * @param {number[]} numbers
 */
export function percentile90(numbers) {
  return percentileNearestRank(numbers, 90)
}

/**
 * 卡尺寸统计（before/after 同一口径）。
 * @param {string[]} texts
 * @param {{limit?:number}} [options]
 * @returns {{n:number,avg:number,min:number|null,p50:number|null,p90:number|null,max:number|null,over4096:number,overLimit:number,overLimitPct:number,over:Array<{index:number,bytes:number}>}}
 */
export function cardSizeStats(texts, options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : CARD_SIZE_LIMIT_BYTES
  const list = Array.isArray(texts) ? texts : []
  const sizes = list.map((text) => cardByteSize(text))
  const sorted = sizes.slice().sort((a, b) => a - b)
  const n = sorted.length
  const sum = sorted.reduce((total, size) => total + size, 0)
  const over = []
  for (let index = 0; index < sizes.length; index += 1) {
    if (sizes[index] > limit) over.push({ index, bytes: sizes[index] })
  }
  return {
    n,
    avg: n === 0 ? 0 : Math.round(sum / n),
    min: n === 0 ? null : sorted[0],
    p50: percentileNearestRank(sorted, 50),
    p90: percentile90(sorted),
    max: n === 0 ? null : sorted[n - 1],
    sum,
    over4096: over.length,
    overLimit: over.length,
    overLimitPct: n === 0 ? 0 : Math.round((over.length / n) * 1000) / 10,
    over,
  }
}

// ---------------------------------------------------------------------------
// 指针：解析（文本 → {path,section}）与定位（真实 stat/读文件 → sectionLine）
// ---------------------------------------------------------------------------

/** 工作区相对路径校验（⛔ 绝对路径 / `..` 越界 / 非 `.superagent/tmp/`|`_tmp/`|`docs/` 前缀）。 */
function isCardPointerPath(pointerPath) {
  const value = typeof pointerPath === 'string' ? pointerPath.trim().replace(/\\/g, '/') : ''
  if (value === '') return false
  if (isAbsolute(value) || /^[a-zA-Z]:/.test(value) || value.startsWith('/')) return false
  if (value.split('/').includes('..')) return false
  return POINTER_PREFIXES.some((prefix) => value.startsWith(prefix)) && /\.md$/i.test(value)
}

/** 指针段（首个 `【作业卡】…` 行）抽取。 */
function pointerSegmentOf(text) {
  const value = typeof text === 'string' ? text : ''
  const match = /【作业卡】([^\n]*)/.exec(value)
  return match === null ? '' : match[1].trim()
}

/** 小节号抽取（`§R2` / `§3-2` / `§<标题>`；取首个；到行尾/`（`/`(`/`｜`/`|` 为止）。 */
function sectionTokenOf(segment) {
  const match = /§\s*([^（(｜|）)\n]+)/.exec(typeof segment === 'string' ? segment : '')
  return match === null ? '' : match[1].trim()
}

/**
 * 解析卡内"长口径指针"（首个 `【作业卡】` 段）。
 * 合法路径：`.superagent/tmp/<batch>/ring-plan.md`、`.superagent/tmp/<batch>/<ring>-manager/plan.md`、`_tmp/...`（兼容）、`docs/设计-<...>.md`。
 *
 * @param {string} text
 * @returns {{ok:boolean, reason?:string, path:string, section:string, raw:string}}
 *   ok=false 的 reason 固定 `'bad-pointer'`（空/无【作业卡】/非白名单前缀/绝对路径/含 `..`）。
 */
export function parseCardPointer(text) {
  const segment = pointerSegmentOf(text)
  const raw = typeof segment === 'string' ? segment : ''
  if (raw === '') return { ok: false, reason: 'bad-pointer', path: '', section: '', raw: '' }
  // 指针段里第一个 .md 路径（允许前面带说明文字；只认工作区相对；前缀白名单在 isCardPointerPath 校验）
  const match = /([^\s（(｜|）)"'`,，;；]+?\.md)/i.exec(raw)
  const path = match === null ? '' : match[1].replace(/\\/g, '/')
  // 路径必须位于段首或紧随分隔符（防止 `E:/ws/_tmp/...` 这类绝对路径被截取成合法子串）
  const before = match === null ? '' : raw.slice(0, match.index)
  const boundaryOk = match !== null && (match.index === 0 || /[\s（(【:：｜|]$/u.test(before))
  if (path === '' || !boundaryOk || !isCardPointerPath(path)) return { ok: false, reason: 'bad-pointer', path, section: sectionTokenOf(raw), raw }
  return { ok: true, path, section: sectionTokenOf(raw), raw }
}

/** 绝对路径 → 工作区相对路径（越界 ⇒ ''）。 */
function relativeInside(workspace, absPath) {
  const root = resolvePath(String(workspace ?? ''))
  const target = resolvePath(String(absPath ?? ''))
  const rel = relative(root, target).replace(/\\/g, '/')
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return ''
  return rel
}

/** 在文件文本里按小节号定位行号（1-based）；找不到 ⇒ 0。 */
function findSectionLine(fileText, section) {
  const token = typeof section === 'string' ? section.trim() : ''
  if (token === '') return 0
  const lines = String(fileText ?? '').split(/\r?\n/)
  const headingIndexes = []
  for (let index = 0; index < lines.length; index += 1) if (/^#{1,6}\s+/.test(lines[index])) headingIndexes.push(index)
  const patterns = []
  const roundMatch = /^R(\d+)$/i.exec(token)
  if (roundMatch !== null) {
    const round = Number(roundMatch[1])
    patterns.push(new RegExp(`(?:^|[^A-Za-z0-9])R${round}(?:[^0-9]|$)`, 'i'))
    patterns.push(new RegExp(`第\\s*${round}\\s*环`))
    patterns.push(new RegExp(`环\\s*${round}(?:[^0-9]|$)`))
  }
  const dottedMatch = /^(\d+)[-.](\d+)$/.exec(token)
  if (dottedMatch !== null) {
    patterns.push(new RegExp(`(?:^|[^0-9])${dottedMatch[1]}\\s*[-.]\\s*${dottedMatch[2]}(?:[^0-9]|$)`))
  }
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  patterns.push(new RegExp(`§\\s*${escaped}`, 'i'))
  patterns.push(new RegExp(escaped, 'i'))
  for (const pattern of patterns) {
    for (const index of headingIndexes) if (pattern.test(lines[index])) return index + 1
    for (let index = 0; index < lines.length; index += 1) if (pattern.test(lines[index])) return index + 1
  }
  return 0
}

/**
 * 定位指针（**真实 stat/读文件**；C2 要求）。
 * @param {string} workspace 工作区根目录
 * @param {string|{path?:string,section?:string}} textOrRef 卡文本（含【作业卡】段）或已解析指针
 * @returns {{ok:true,path:string,absPath:string,section:string,sectionLine:number,bytes:number} |
 *   {ok:false,reason:'bad-pointer'|'outside-workspace'|'missing-file'|'missing-section',path:string,section:string}}
 */
export function resolveCardPointer(workspace, textOrRef) {
  const ref = typeof textOrRef === 'string' ? parseCardPointer(textOrRef) : (textOrRef !== null && typeof textOrRef === 'object' ? textOrRef : null)
  if (ref === null || ref.ok === false) return { ok: false, reason: 'bad-pointer', path: String(ref?.path ?? ''), section: String(ref?.section ?? '') }
  const path = String(ref.path ?? '').replace(/\\/g, '/')
  if (!isCardPointerPath(path)) return { ok: false, reason: 'bad-pointer', path, section: String(ref.section ?? '') }
  if (!isNonEmptyString(workspace)) return { ok: false, reason: 'outside-workspace', path, section: String(ref.section ?? '') }
  const absPath = resolvePath(join(String(workspace), path))
  if (relativeInside(workspace, absPath) === '') return { ok: false, reason: 'outside-workspace', path, section: String(ref.section ?? '') }
  let buffer
  try {
    const info = statSync(absPath)
    if (!info.isFile()) return { ok: false, reason: 'missing-file', path, section: String(ref.section ?? '') }
    buffer = readFileSync(absPath)
  } catch {
    return { ok: false, reason: 'missing-file', path, section: String(ref.section ?? '') }
  }
  const text = buffer.toString('utf8')
  const section = String(ref.section ?? '')
  const sectionLine = findSectionLine(text, section)
  if (section !== '' && sectionLine === 0) return { ok: false, reason: 'missing-section', path, section }
  return { ok: true, path, absPath, section, sectionLine: sectionLine === 0 ? 1 : sectionLine, bytes: buffer.length }
}

// ---------------------------------------------------------------------------
// 模板构建（卡片唯一生产形态；超限 ⇒ 结构化拒绝）
// ---------------------------------------------------------------------------

/** 段落内容归一：字符串 → trim；数组 → 逐项 trim 后 `；` 连接。 */
function sectionTextOf(value, fallback) {
  if (Array.isArray(value)) {
    const rows = value.map((row) => (typeof row === 'string' ? row.trim() : '')).filter((row) => row !== '')
    if (rows.length > 0) return rows.join('；')
  }
  if (isNonEmptyString(value)) return value.trim()
  return fallback
}

/**
 * 构建执行者任务卡（指针 + 判据/证据/禁区；长口径不内嵌）。
 *
 * 返回：
 *  - 成功 `{ok:true, text, bytes, sections:{pointer,criteria,evidence,forbidden,title,note?,verbatim?}}`；
 *  - 失败 `{ok:false, code:'card/too-large'|'card/bad-pointer', bytes, limit, overBy, segment?, suggestion?}`。
 *
 * ⛔ 超限不静默截断：判据/证据/禁区任一段超 `CARD_SECTION_MAX_BYTES`、指针段超
 * `CARD_POINTER_MAX_BYTES`、原话段超 `CARD_VERBATIM_MAX_BYTES`、或总字节超 `limit` ⇒ 全部走失败返回。
 *
 * @param {{pointer?:string|{path:string,section?:string}, title?:string, criteria?:string|string[],
 *   evidence?:string|string[], forbidden?:string|string[], verbatim?:string, note?:string, limit?:number}} input
 */
export function buildExecutorCardTemplate(input = {}) {
  const limit = Number.isFinite(input.limit) ? input.limit : CARD_SIZE_LIMIT_BYTES
  const pointerInput = input.pointer
  const pointerText = isNonEmptyString(pointerInput)
    ? pointerInput.trim().replace(/^【作业卡】\s*/, '')
    : (pointerInput !== null && typeof pointerInput === 'object' && isNonEmptyString(pointerInput.path)
      ? `${String(pointerInput.path).replace(/\\/g, '/')}${isNonEmptyString(pointerInput.section) ? ` §${String(pointerInput.section).trim().replace(/^§+/, '')}` : ''}`
      : '')
  const pointerBytes = cardByteSize(pointerText)
  const pointer = parseCardPointer(`【作业卡】${pointerText}`)
  if (pointerText === '' || pointer.ok !== true) {
    return {
      ok: false, code: CARD_BAD_POINTER_CODE, bytes: pointerBytes, limit, overBy: 0, segment: 'pointer',
      message: '指针缺失或不可解析：卡必须带 `【作业卡】.superagent/tmp/<batch>/ring-plan.md §RN` / `.superagent/tmp/<batch>/<ring>-manager/plan.md §<标题>` / `docs/设计-*.md §<小节>`（工作区相对，⛔ 绝对路径/.. 越界）。',
      suggestion: CARD_POINTER_TEMPLATE,
    }
  }
  if (pointerBytes > CARD_POINTER_MAX_BYTES) {
    return {
      ok: false, code: CARD_TOO_LARGE_CODE, bytes: pointerBytes, limit, overBy: pointerBytes - CARD_POINTER_MAX_BYTES,
      segment: 'pointer', message: `指针段 ${pointerBytes}B 超上限 ${CARD_POINTER_MAX_BYTES}B（长口径写进 ring-plan §RN，卡里只留指针）。`,
      suggestion: clipBytes(pointerText, CARD_POINTER_MAX_BYTES),
    }
  }
  const titleRaw = isNonEmptyString(input.title) ? input.title.trim() : pointer.section === '' ? '见来源段落' : pointer.section
  const title = clipBytes(titleRaw, CARD_TITLE_MAX_BYTES)
  const criteria = sectionTextOf(input.criteria, CARD_DEFAULT_SECTIONS.criteria)
  const evidence = sectionTextOf(input.evidence, CARD_DEFAULT_SECTIONS.evidence)
  const forbidden = sectionTextOf(input.forbidden, CARD_DEFAULT_SECTIONS.forbidden)
  for (const [key, value] of [['criteria', criteria], ['evidence', evidence], ['forbidden', forbidden]]) {
    const size = cardByteSize(value)
    if (size > CARD_SECTION_MAX_BYTES) {
      return {
        ok: false, code: CARD_TOO_LARGE_CODE, bytes: size, limit, overBy: size - CARD_SECTION_MAX_BYTES, segment: key,
        message: `${SECTION_LABELS[key]}段 ${size}B 超上限 ${CARD_SECTION_MAX_BYTES}B：⛔ 不静默截断语义，请把长口径移入指针目标（§RN）后重试。`,
        suggestion: clipBytes(value, CARD_SECTION_MAX_BYTES),
      }
    }
  }
  const note = isNonEmptyString(input.note) ? input.note.trim() : ''
  const verbatim = isNonEmptyString(input.verbatim) ? input.verbatim.trim() : ''
  if (cardByteSize(note) > CARD_NOTE_MAX_BYTES) {
    return {
      ok: false, code: CARD_TOO_LARGE_CODE, bytes: cardByteSize(note), limit, overBy: cardByteSize(note) - CARD_NOTE_MAX_BYTES,
      segment: 'note', message: `执行要求段 ${cardByteSize(note)}B 超上限 ${CARD_NOTE_MAX_BYTES}B。`, suggestion: clipBytes(note, CARD_NOTE_MAX_BYTES),
    }
  }
  const verbatimBytes = cardByteSize(verbatim)
  if (verbatimBytes > CARD_VERBATIM_MAX_BYTES) {
    return {
      ok: false, code: CARD_TOO_LARGE_CODE, bytes: verbatimBytes, limit, overBy: verbatimBytes - CARD_VERBATIM_MAX_BYTES,
      segment: 'verbatim', message: `原话段 ${verbatimBytes}B 超上限 ${CARD_VERBATIM_MAX_BYTES}B（原话应进工单 verbatim 字段，卡里只留指针）。`,
      suggestion: clipBytes(verbatim, CARD_VERBATIM_MAX_BYTES),
    }
  }
  const lines = [
    `【作业卡】${pointerText}`,
    `本环任务：${title}`,
    ...(note === '' ? [] : [note]),
    ...(verbatim === '' ? [] : [`原话：${verbatim}`]),
    `判据：${criteria}`,
    `证据：${evidence}`,
    `禁区：${forbidden}`,
  ]
  let text = lines.join('\n')
  let bytes = cardByteSize(text)
  // 段上限已各自校验；总字节仍可能超限（多段叠加）⇒ 结构化拒绝（不静默截断任何段）。
  if (bytes > limit) {
    const suggestionLines = [
      `【作业卡】${clipBytes(pointerText, CARD_POINTER_MAX_BYTES)}`,
      `本环任务：${title}`,
      `判据：${clipBytes(criteria, 240)}`,
      `证据：${clipBytes(evidence, 240)}`,
      `禁区：${clipBytes(forbidden, 240)}`,
    ]
    return {
      ok: false, code: CARD_TOO_LARGE_CODE, bytes, limit, overBy: bytes - limit, segment: 'total',
      message: `卡总字节 ${bytes}B 超过上限 ${limit}B（W3 p90≤4096B）：长口径改指针（§RN），卡里只留 判据/证据/禁区。`,
      suggestion: suggestionLines.join('\n'),
    }
  }
  return {
    ok: true,
    text,
    bytes,
    version: CARD_TEMPLATE_VERSION,
    sections: {
      pointer: pointerText,
      parsedPointer: { path: pointer.path, section: pointer.section },
      title,
      criteria,
      evidence,
      forbidden,
      ...(note === '' ? {} : { note }),
      ...(verbatim === '' ? {} : { verbatim }),
    },
  }
}
