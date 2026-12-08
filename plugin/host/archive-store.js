/**
 * archive-store.js — 早期版本 / 0.6.24：工作区存档体系。
 *
 * 按用户要求

 *
 * 规则：
 *  - 目录：`<workspace>/<settings.archiveDir>`；默认 = workspace-root 单一常量
 *    `DEFAULT_ARCHIVE_DIR`（A1 单根整合后 = `.superagent/artifacts/archive-docs`）。
 *    旧工作区 settings.json 显式 `archiveDir` 值（含旧默认 `fw-supreagent`）逐字生效。
 *  - 每条链一个 `C-*.md`；每个顶层工单一个 `T-*.md`（链内环工单只进所属链文件，不单独建文件）。
 *  - 写入时机：里程碑（chain-terminal / ticket-terminal / ticket-approved / ticket-failed / ticket-stopped），
 * 顺序=完成报告→退役→压缩(现有路径)→**存档写入**→triage 落档。
 *  - 内容：对象/时间线、交接资料（summary/review/notes/followups triage/完成报告引用）、退役会话列表
 *    （+诚实标注 "会话内容经 DSH 归档保留（宿主不提供导出）" 当无导出能力时）、中间产物（证据清单 +
 *    `_tmp/<batch>` 产物；可选复制 assets）、归档元数据（writtenAt/writer/schemaVersion/来源）。
 *  - 只写工作区存档目录（单一根 `.superagent/` 之下；`artifacts` 分级由 workspace-root.ARTIFACTS_DIR 单源）；
 *    不删除任何东西；不写 `~/.dsh`；失败 fail-soft；幂等（同 id+endedAt
 * 且内容哈希未变 ⇒ skip；内容变化才重写）；不搬 `.superagent/state`。
 *
 * 零 `@deepseek-ai/*` import；IO 经 deps 注入（测试可 fake）；永不抛。
 */
import { copyFile, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
// 早期版本 C11：链存档写 per-ticket 各环总管（不只旧 managerSessionId）。
import { managerRingsLineOf } from './manager-rotation.js'
import { durationText, freeArchiveName } from './status-normalize.js'
import { listOf } from './storage.js'
import { ARTIFACTS_DIR, DEFAULT_ARCHIVE_DIR, SUPERAGENT_DIR, TMP_DIR, archiveLayoutOf, normalizeArchiveDirName } from './workspace-root.js'
import { localDateOf } from './time.js'
// 早期版本 R7-B2：路径包含/相对化单源（R2-19；旧 isInsideWorkspace 实现删除）。
import { isPathWithin, relativePosixPathOrRaw } from './path-containment.js'
import { writeTextAtomic } from './atomic-write.js'
/** 存档 schema 版本。 */
export const ARCHIVE_SCHEMA_VERSION = 1
// DEFAULT_ARCHIVE_DIR 单一来源 = host/workspace-root.js（A1 单根整合起 = `.superagent/artifacts/archive-docs`）。
/** writer 标识（写入元数据）。 */
const ARCHIVE_WRITER = 'dsh-superagent/archive-store'
/** 默认 settings。 */
const DEFAULT_ARCHIVE_SETTINGS = Object.freeze({ archiveDir: DEFAULT_ARCHIVE_DIR, archiveAssets: true })
/** 中间产物路径判定：迁移前 `_tmp/` ∪ 迁移后 `${TMP_DIR}/`（与 A2 保留面双路径口径一致；A4/W11）。 */
function isTmpProductPathOf(path) {
  const normalized = String(path).replace(/\\/g, '/')
  return normalized.includes('_tmp/') || normalized.includes(`${TMP_DIR}/`)
}
/** 早期版本 Ring4 F2：旧档归档子目录名（自定义存档目录下的 `<archiveDir>/归档/`；默认布局改用 ARTIFACTS_DIR/old-versions）。 */
export const ARCHIVE_ARCHIVE_DIRNAME = '归档'
/** 归档 README 文件名（诊断/测试用）。 */
export const ARCHIVE_ARCHIVE_README_NAME = 'README.md'
/** 归档 README 内容（规则说明；插件不删除任何内容）。 */
export const ARCHIVE_ARCHIVE_README = [
  '# 工作区存档 · 归档（旧档）',
  '',
  `- 规则：工作区存档（\`settings.archiveDir\`，默认在 \`${ARTIFACTS_DIR}\` 下）**同链/同工单只保留最新**；`,
  '  重写同一对象时，旧版本由插件在写入路径**移动**到本目录（按归档日期分 `<date>/` 子目录），**只移不删**。',
  '- 命名冲突：同日期同文件名 ⇒ 自动加 `-2`/`-3` 后缀，**绝不覆盖**已有旧档。',
  '- `archiveAssets` 开关语义不变（assets 复制与保留策略无关）。',
  '- 本文件由插件生成；旧档原文完整保留，可自行清理，但插件不会自动删除。',
  '',
].join('\n')

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const clip = (value, max = 2000) => {
  const text = textOf(value)
  return text.length <= max ? text : `${text.slice(0, max)}…`
}
/**
 * 解析 settings 并返回归档配置（缺省默认；archiveDir 只允许 workspace 内相对目录）。
 * A1 单根整合：归一/隐藏目录白名单**单源** = workspace-root#normalizeArchiveDirName
 * （⛔ 本模块不再内联判定；非法/空 ⇒ DEFAULT_ARCHIVE_DIR；旧 settings 显式值继续生效）。
 * @param {{archiveDir?:string, archiveAssets?:boolean}} [settings]
 * @returns {{archiveDir:string, archiveAssets:boolean}}
 */
export function archiveSettingsOf(settings) {
  const source = isObject(settings) ? settings : {}
  const dir = normalizeArchiveDirName(source.archiveDir) || DEFAULT_ARCHIVE_DIR
  return { archiveDir: dir, archiveAssets: source.archiveAssets !== false }
}

/** 读 workspace 的 `.superagent/settings.json`（只读；缺失/损坏 ⇒ 默认配置）；永不抛。 */
export async function readArchiveSettings(workspace, deps = {}) {
  try {
    const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
    const raw = await readFileFn(join(workspace, SUPERAGENT_DIR, 'settings.json'), 'utf8')
    return archiveSettingsOf(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_ARCHIVE_SETTINGS }
  }
}

/** 存档目录绝对路径（不创建）。 */
export function archiveDirOf(workspace, settings) {
  return join(workspace, archiveSettingsOf(settings).archiveDir)
}

/** 文件名：`<id>.md`（id 已带 C-/T- 前缀）。 */
export function archiveFileOf(workspace, id, settings) {
  return join(archiveDirOf(workspace, settings), `${textOf(id) || 'unknown'}.md`)
}

/** 本地日期 `YYYY-MM-DD`（单源 = time.js#localDateOf；早期版本 R7-B2 / M-03 别名保持 API）。 */
export const archiveLocalDateOf = localDateOf

/**
 * 早期版本 Ring4 F2：安全 archive id —— 只允许裸文件名（不得含路径分隔符/`..`/`.`）。
 * 写入路径用它兜住"越界写"（`writeArchive` 的 id 来自链/工单号；异常 id ⇒ 拒绝）。
 * @param {unknown} id
 * @returns {string} 合法 id；非法 ⇒ ''
 */
export function safeArchiveIdOf(id) {
  const value = textOf(id).trim()
  if (value === '' || value === '.' || value === '..') return ''
  if (/[\\/]/.test(value) || value.includes('..')) return ''
  return value
}


/**
 * 旧档归档目标根目录（不创建）。
 * - 默认布局（A1）：`<workspace>/.superagent/artifacts/old-versions/<date>/`；
 * - 旧/自定义目录：`<workspace>/<archiveDir>/归档/<date>/`（旧工作区行为逐字不变）。
 * @param {string} workspace
 * @param {{archiveDir?:string, archiveAssets?:boolean}|undefined} settings
 * @param {Date|string|number} [now]
 * @returns {string}
 */
export function archiveOldDirOf(workspace, settings, now) {
  const layout = archiveLayoutOf(archiveSettingsOf(settings).archiveDir)
  return join(workspace, layout.oldVersionsDir, archiveLocalDateOf(now))
}

/**
 * 早期版本 Ring4 F2：把**已存在的旧版存档**移动到旧版本归档目录（只移不删 + README）。
 * A1：默认布局目标 = `<ARTIFACTS_DIR>/old-versions/<date>/`；旧/自定义目录 = `<archiveDir>/归档/<date>/`
 * （由 workspace-root#archiveLayoutOf 单源给出）。
 *
 * 触发：`writeArchive` 判定需要重写同一 id 时（内容/状态变化）；同 id+endedAt+hash 未变 ⇒ 调用方已 skip，
 * 不会进本函数 ⇒ 幂等。写入前先移旧档，移动失败 ⇒ 中止本次写入（**绝不覆盖旧档**，保证只移不删）。
 *
 * @param {{workspace:string, id:string, settings?:object, now?:Date|string|number, deps?:object}} input
 * @returns {Promise<{ok:boolean, moved:boolean, to?:string, relPath?:string, dateDir?:string, code?:string, message?:string}>}
 */
async function archivePreviousVersion(input = {}) {
  const workspace = textOf(input.workspace)
  const id = safeArchiveIdOf(input.id)
  const deps = isObject(input.deps) ? input.deps : {}
  const mkdirFn = typeof deps.mkdir === 'function' ? deps.mkdir : mkdir
  const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
  const renameFn = typeof deps.rename === 'function' ? deps.rename : rename
  const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
  const writeFileFn = typeof deps.writeFile === 'function' ? deps.writeFile : writeFile
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const fail = (code, error) => ({ ok: false, moved: false, code, message: String(error ?? '').slice(0, 300) })
  if (workspace === '' || id === '') return fail('bad-input')
  try {
    const settings = archiveSettingsOf(input.settings)
    const layout = archiveLayoutOf(settings.archiveDir)
    const oldVersionsRoot = join(workspace, layout.oldVersionsDir)
    const targetPath = archiveFileOf(workspace, id, settings)
    if (!existsSync(targetPath)) return { ok: true, moved: false, code: 'no-previous' }
    const dateDir = archiveLocalDateOf(input.now)
    const destDir = join(oldVersionsRoot, dateDir)
    if (!isPathWithin(workspace, destDir) || !isPathWithin(workspace, targetPath)) return fail('outside-workspace')
    await mkdirFn(destDir, { recursive: true })
    const taken = new Set()
    try {
      const existing = await readdirFn(destDir)
      for (const name of Array.isArray(existing) ? existing : []) if (typeof name === 'string') taken.add(name)
    } catch { /* 空目录 */ }
    taken.delete(ARCHIVE_ARCHIVE_README_NAME)
    const fileName = freeArchiveName(`${id}.md`, taken)
    const destination = resolve(join(destDir, fileName))
    if (!isPathWithin(workspace, destination)) return fail('outside-workspace')
    await renameFn(targetPath, destination)
    // 归档 README（内容一致则不重写 ⇒ 幂等）。
    try {
      const readmePath = join(oldVersionsRoot, 'README.md')
      let current = null
      try { current = await readFileFn(readmePath, 'utf8') } catch { current = null }
      if (current !== ARCHIVE_ARCHIVE_README) await writeFileFn(readmePath, ARCHIVE_ARCHIVE_README, 'utf8')
    } catch { /* README 失败不影响移动结果 */ }
    const relPath = relativePosixPathOrRaw(workspace, destination)
    trace(`archive old-version moved ${id} -> ${relPath}`)
    return { ok: true, moved: true, to: destination, relPath, dateDir }
  } catch (error) {
    return fail('archive-old-move-failed', error)
  }
}

/** 归一化证据清单 `[{path,sha256,bytes}]`（兼容字符串）。 */
function evidenceRowsOf(ticket) {
  const rows = []
  const raw = Array.isArray(ticket?.result?.evidence) ? ticket.result.evidence : (Array.isArray(ticket?.evidence) ? ticket.evidence : [])
  for (const item of raw) {
    if (typeof item === 'string' && item !== '') rows.push({ path: item, sha256: null, bytes: null })
    else if (isObject(item) && typeof item.path === 'string' && item.path !== '') {
      rows.push({ path: item.path, sha256: textOf(item.sha256) || null, bytes: Number.isFinite(item.bytes) ? item.bytes : null })
    }
  }
  return rows
}

/** 收集中间产物路径（证据 + 显式 products + `_tmp` 引用）。 */
export function productsOf(ticket, extra = []) {
  const out = []
  const seen = new Set()
  const push = (path) => {
    const value = textOf(path)
    if (value === '' || seen.has(value)) return
    seen.add(value)
    out.push(value)
  }
  for (const row of evidenceRowsOf(ticket)) push(row.path)
  for (const row of listOf(ticket?.result?.products)) push(row.path ?? row.file)
  for (const row of evidenceRowsOf({ evidence: extra })) push(row.path)
  return out
}

/** 工单 notes → markdown bullets。 */
function notesSection(notes) {
  const rows = Array.isArray(notes) ? notes.filter(isObject) : []
  if (rows.length === 0) return ['- （无 notes）']
  return rows.map((row) => `- ${row.at ? `${row.at} ` : ''}${clip(row.text, 500)}${row.sessionId ? `（${row.sessionId}）` : ''}`)
}

/** review 摘要（state/compliance 逐项）。 */
function reviewSection(review) {
  if (!isObject(review)) return ['- （无审阅记录）']
  const lines = [`- state=${textOf(review.state) || 'unknown'}｜decidedAt=${textOf(review.decidedAt) || '—'}｜rejectCount=${Number.isInteger(review.rejectCount) ? review.rejectCount : 0}`]
  if (textOf(review.note) !== '') lines.push(`- note：${clip(review.note, 500)}`)
  const compliance = Array.isArray(review.compliance) ? review.compliance.filter(isObject) : []
  if (compliance.length > 0) {
    lines.push('- compliance：')
    for (const row of compliance) lines.push(`  - ${textOf(row.item) || '（未命名条目）'} ⇒ ${textOf(row.verdict) || 'unknown'}${textOf(row.handling) ? `（${textOf(row.handling)}）` : ''}${textOf(row.note) ? `：${clip(row.note, 300)}` : ''}`)
  } else {
    lines.push('- compliance：（无）')
  }
  return lines
}

/** followups triage 摘要。 */
function followupsSection(chain) {
  const rows = listOf(chain?.followups)
  const counts = { pending: 0, scheduled: 0, done: 0, escalated: 0 }
  for (const row of rows) {
    const status = textOf(row.status)
    if (status === 'pending') counts.pending += 1
    else if (status === 'scheduled') counts.scheduled += 1
    else if (status === 'done') counts.done += 1
    if (row.needsUser === true || row.disposition === 'escalated') counts.escalated += 1
  }
  const lines = [`- followups：total=${rows.length}｜pending=${counts.pending}｜scheduled=${counts.scheduled}｜done=${counts.done}｜escalated=${counts.escalated}`]
  for (const row of rows.slice(0, 50)) {
    lines.push(`  - [${textOf(row.kind) || '—'}][${textOf(row.status) || '—'}] ${clip(row.content, 200)}${row.needsUser === true ? '（待你裁定）' : ''}`)
  }
  if (rows.length === 0) lines.push('  - （无 followups）')
  return lines
}

/** 退役会话分区。 */
function retiredSection(retiredSessions) {
  const rows = Array.isArray(retiredSessions) ? retiredSessions.filter(isObject) : []
  if (rows.length === 0) return ['- 本次里程碑无退役会话']
  const lines = ['| sessionId | name/ticket | archivedAt | 内容 |', '|---|---|---|---|']
  for (const row of rows) {
    const sessionId = textOf(row.sessionId)
    const label = textOf(row.name) || textOf(row.ticketId) || '—'
    const at = textOf(row.archivedAt) || '—'
    const content = row.exported === true ? '宿主导出摘要见下' : '会话内容经 DSH 归档保留（宿主不提供导出）'
    lines.push(`| ${sessionId || '—'} | ${label} | ${at} | ${content} |`)
  }
  return lines
}

/**
 * 生成链存档 Markdown。
 * @param {{chain:object, tickets?:object[], retiredSessions?:object[], report?:object, now?:string,
 *   eventsPath?:string, statePath?:string}} input
 * @returns {{id:string, endedAt:string, markdown:string, sections:string[]}}
 */
export function buildChainArchive(input = {}) {
  const chain = isObject(input.chain) ? input.chain : {}
  const id = textOf(chain.id) || 'C-unknown'
  const nowIso = textOf(input.now) || new Date().toISOString()
  const endedAt = textOf(chain.endedAt) || textOf(chain.cleanup?.at) || textOf(chain.updatedAt) || nowIso
  const tickets = listOf(input.tickets)
  const byId = new Map(tickets.map((row) => [textOf(row.id), row]))
  const ticketIds = Array.isArray(chain.ticketIds) ? chain.ticketIds.map(textOf).filter((value) => value !== '') : []
  const created = textOf(chain.createdAt)
  const duration = created !== '' && endedAt !== '' ? Math.max(0, Date.parse(endedAt) - Date.parse(created)) : undefined
  const lines = [
    `# ${id}｜${textOf(chain.title) || '（无标题链）'}`,
    '',
    '> 由 fw supreagent 自动生成（工作区存档）。内容含交接资料 / 退役会话 / 中间产物；不删除任何原始数据。',
    '',
    '## 对象与时间线',
    `- 对象：链 ${id}`,
    `- 标题：${textOf(chain.title) || '（无）'}`,
    `- 状态：${textOf(chain.status) || 'unknown'}${textOf(chain.pausedReason) ? `｜pausedReason=${textOf(chain.pausedReason)}` : ''}`,
    `- 时间线：created=${created || '—'} → ended=${endedAt || '—'}${Number.isFinite(duration) ? `（耗时 ${durationText(duration)}）` : ''}`,
    `- ${managerRingsLineOf(chain)}｜cursor=${Number.isInteger(chain.cursor) ? chain.cursor : 0}｜ticketCount=${ticketIds.length || (Array.isArray(chain.tasks) ? chain.tasks.length : 0)}`,
    '',
    '## 每环工单',
  ]
  if (ticketIds.length === 0) lines.push('- （无）')
  for (const ticketId of ticketIds) {
    const ticket = byId.get(ticketId)
    lines.push(`- ${ticketId}：${isObject(ticket) ? textOf(ticket.status) || 'unknown' : '（不在 state 中）'}${isObject(ticket) && textOf(ticket.title) ? `｜${clip(ticket.title, 120)}` : ''}`)
  }
  lines.push('', '## 交接资料（汇总）')
  const cleanup = isObject(chain.cleanup) ? chain.cleanup : {}
  if (isObject(cleanup.summary)) {
    lines.push(`- cleanup.summary：chainId=${textOf(cleanup.summary.chainId) || '—'}｜status=${textOf(cleanup.summary.status) || '—'}｜done=${Number.isFinite(cleanup.summary.done) ? cleanup.summary.done : '—'}｜failed=${Number.isFinite(cleanup.summary.failed) ? cleanup.summary.failed : '—'}`)
  }
  if (isObject(cleanup.compression) || isObject(cleanup.compressionObservability)) {
    lines.push(`- 压缩：compressed=${textOf(cleanup.compressed) || '—'}｜result=${textOf(cleanup.compression?.result) || '—'}｜confirmed=${cleanup.compression?.confirmed === true}｜observability=${textOf(cleanup.compressionObservability?.observability) || '—'}${textOf(cleanup.compressionObservability?.reason) ? `｜reason=${textOf(cleanup.compressionObservability.reason)}` : ''}${textOf(cleanup.compression?.error?.code) ? `｜error=${textOf(cleanup.compression.error.code)}` : ''}`)
  }
  if (isObject(cleanup.followupTriage)) {
    lines.push(`- triage：done=${Number.isFinite(cleanup.followupTriage.done) ? cleanup.followupTriage.done : 0}｜scheduled=${Number.isFinite(cleanup.followupTriage.scheduled) ? cleanup.followupTriage.scheduled : 0}｜escalated=${Number.isFinite(cleanup.followupTriage.escalated) ? cleanup.followupTriage.escalated : 0}｜untriaged=${Number.isFinite(cleanup.followupTriage.untriaged) ? cleanup.followupTriage.untriaged : 0}`)
  }
  lines.push('')
  lines.push(...followupsSection(chain))
  lines.push('', '## 完成报告引用')
  const report = isObject(input.report) ? input.report : undefined
  if (report !== undefined) {
    lines.push(`- 报告键：${textOf(report.key) || '—'}｜对象：${textOf(report.objectType) || '—'} ${textOf(report.id) || ''}`)
    if (textOf(report.nextSteps?.join) === '') { /* noop */ }
    const nextSteps = Array.isArray(report.nextSteps) ? report.nextSteps : []
    for (const step of nextSteps.slice(0, 10)) lines.push(`  - 下一步：${clip(step, 300)}`)
  } else {
    lines.push('- （本次未附带完成报告对象；见 I5 秘书注入与 events）')
  }
  lines.push('', '## 退役会话（dev50 里程碑自动归档）', ...retiredSection(input.retiredSessions))
  lines.push('', '## 中间产物（证据与 _tmp 产物）')
  const products = []
  const productSeen = new Set()
  const pushProduct = (path) => { const value = textOf(path); if (value !== '' && !productSeen.has(value)) { productSeen.add(value); products.push(value) } }
  for (const ticketId of ticketIds) {
    const ticket = byId.get(ticketId)
    for (const product of productsOf(ticket)) pushProduct(product)
    for (const row of evidenceRowsOf(ticket)) lines.push(`- ${ticketId}：${row.path}${row.sha256 ? `｜sha256=${row.sha256.slice(0, 16)}…` : ''}${Number.isFinite(row.bytes) ? `｜bytes=${row.bytes}` : ''}`)
  }
  if (products.length === 0) lines.push('- （无证据清单）')
  const tmpProducts = products.filter(isTmpProductPathOf)
  if (tmpProducts.length > 0) {
    lines.push('', '### `_tmp` 中间产物清单')
    for (const path of tmpProducts) lines.push(`- ${path}`)
  }
  lines.push('', '## 归档元数据')
  lines.push(`- schemaVersion=${ARCHIVE_SCHEMA_VERSION}｜writer=${ARCHIVE_WRITER}｜writtenAt=${nowIso}`)
  lines.push(`- 来源：state=${textOf(input.statePath) || '（未提供）'}｜events=${textOf(input.eventsPath) || '（未提供）'}`)
  lines.push('- 边界：只写工作区存档目录；不删除任何会话/日志/文件；不搬 `.superagent/state`。')
  lines.push('')
  return {
    id,
    endedAt,
    sections: ['对象与时间线', '每环工单', '交接资料（汇总）', '退役会话（dev50 里程碑自动归档）', '中间产物（证据与 _tmp 产物）', '归档元数据'],
    markdown: lines.join('\n'),
  }
}

/**
 * 生成顶层工单存档 Markdown（链内环工单不单独建文件）。
 * @param {{ticket:object, chain?:object, retiredSessions?:object[], report?:object, now?:string,
 *   eventsPath?:string, statePath?:string}} input
 */
export function buildTicketArchive(input = {}) {
  const ticket = isObject(input.ticket) ? input.ticket : {}
  const chain = isObject(input.chain) ? input.chain : undefined
  const id = textOf(ticket.id) || 'T-unknown'
  const nowIso = textOf(input.now) || new Date().toISOString()
  const endedAt = textOf(ticket.endedAt) || textOf(ticket.updatedAt) || nowIso
  const created = textOf(ticket.createdAt) || textOf(ticket.startedAt)
  const duration = created !== '' && endedAt !== '' ? Math.max(0, Date.parse(endedAt) - Date.parse(created)) : undefined
  const attempts = Array.isArray(ticket.attempts) ? ticket.attempts.filter(isObject) : []
  const evidence = evidenceRowsOf(ticket)
  const lines = [
    `# ${id}｜${textOf(ticket.title) || '（无标题工单）'}`,
    '',
    '> 由 fw supreagent 自动生成（工作区存档）。内容含交接资料 / 退役会话 / 中间产物；不删除任何原始数据。',
    '',
    '## 对象与时间线',
    `- 对象：工单 ${id}`,
    `- 标题：${textOf(ticket.title) || '（无）'}`,
    `- 状态：${textOf(ticket.status) || 'unknown'}｜route=${textOf(ticket.route) || '—'}`,
    `- 时间线：created=${created || '—'} → ended=${endedAt || '—'}${Number.isFinite(duration) ? `（耗时 ${durationText(duration)}）` : ''}`,
    `- attempts=${attempts.length}${chain !== undefined ? `｜所属链=${textOf(chain.id) || '—'}（链内环不单独建文件，此文件仅顶层工单）` : ''}`,
    '',
    '## 结果与证据',
    `- summary：${clip(ticket.result?.summary, 2000) || '（无）'}`,
    `- 证据：${evidence.length} 项`,
    ...evidence.map((row) => `  - ${row.path}${row.sha256 ? `｜sha256=${row.sha256.slice(0, 16)}…` : ''}${Number.isFinite(row.bytes) ? `｜bytes=${row.bytes}` : ''}`),
    '',
    '## 交接资料（审阅 / 备注）',
    ...reviewSection(ticket.review),
    '',
    '### notes',
    ...notesSection(ticket.notes),
    ...(isObject(chain) ? ['', ...followupsSection(chain)] : []),
    '',
    '## 完成报告引用',
  ]
  const report = isObject(input.report) ? input.report : undefined
  if (report !== undefined) {
    lines.push(`- 报告键：${textOf(report.key) || '—'}｜对象：${textOf(report.objectType) || '—'} ${textOf(report.id) || ''}`)
    for (const step of (Array.isArray(report.nextSteps) ? report.nextSteps : []).slice(0, 10)) lines.push(`  - 下一步：${clip(step, 300)}`)
  } else {
    lines.push('- （本次未附带完成报告对象；见注入与 events）')
  }
  lines.push('', '## 退役会话（dev50 里程碑自动归档）', ...retiredSection(input.retiredSessions))
  lines.push('', '## 中间产物（证据与 _tmp 产物）')
  const products = productsOf(ticket)
  if (products.length === 0) lines.push('- （无证据清单）')
  for (const product of products) lines.push(`- ${product}`)
  const tmpProducts = products.filter(isTmpProductPathOf)
  if (tmpProducts.length > 0) {
    lines.push('', '### `_tmp` 中间产物清单')
    for (const path of tmpProducts) lines.push(`- ${path}`)
  }
  lines.push('', '## 归档元数据')
  lines.push(`- schemaVersion=${ARCHIVE_SCHEMA_VERSION}｜writer=${ARCHIVE_WRITER}｜writtenAt=${nowIso}`)
  lines.push(`- 来源：state=${textOf(input.statePath) || '（未提供）'}｜events=${textOf(input.eventsPath) || '（未提供）'}`)
  lines.push('- 边界：只写工作区存档目录；不删除任何会话/日志/文件；不搬 `.superagent/state`。')
  lines.push('')
  return {
    id,
    endedAt,
    sections: ['对象与时间线', '结果与证据', '交接资料（审阅 / 备注）', '完成报告引用', '退役会话（dev50 里程碑自动归档）', '中间产物（证据与 _tmp 产物）', '归档元数据'],
    markdown: lines.join('\n'),
  }
}

/** 是否应为该工单单独建存档文件（顶层=chainId 空 或 route=manager 排链父单；链内环不单独建）。 */
export function shouldArchiveTicketFile(ticket) {
  if (ticket === null || typeof ticket !== 'object') return false
  const chainId = typeof ticket.chainId === 'string' ? ticket.chainId : ''
  return chainId === '' || ticket.route === 'manager'
}

/** 原子写：tmp + rename（目录不存在则创建；单源 = atomic-write.js#writeTextAtomic：
 * 唯一临时名 + rename + 失败清理；deps 注入口径不变，⛔ 无 copy 降级（与旧实现一致））。 */
async function atomicWrite(path, content, deps) {
  return writeTextAtomic(path, content, { fs: deps })
}

/** 内容 hash（幂等判定）。 */
function hashContent(content) {
  return createHash('sha256').update(content).digest('hex')
}

/**
 * 写存档文件（幂等：同 id+endedAt 且内容 hash 未变 ⇒ skip；内容变化才重写）。
 *
 * 早期版本 Ring4 F2：
 *  - 存档**同链/同工单只保留最新**：重写同一 id（内容/状态变化）时，先把旧档**移动**到
 *    旧版本归档目录（layout.oldVersionsDir/date；只移不删 + README），再写新档；
 *  - 幂等：同 id+endedAt+hash 未变 ⇒ skip（不产生移动/不重写 README）；
 *  - 无越界：id 只允许裸文件名；移动目标必须在 workspace 内；移动失败 ⇒ 中止写入（绝不覆盖旧档）；
 *  - `archiveAssets` 语义不变（assets 复制与保留策略无关）。
 *
 * @param {{workspace:string, archive:object, settings?:object, now?:Date|string|number, deps?:object}} input
 * @returns {Promise<{ok:boolean, skipped?:string, path?:string, bytes?:number, id?:string, endedAt?:string,
 *   archivedOld?:object|null}>}
 */
export async function writeArchive(input = {}) {
  const workspace = textOf(input.workspace)
  const archive = isObject(input.archive) ? input.archive : {}
  const id = safeArchiveIdOf(archive.id)
  const markdown = textOf(archive.markdown)
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  try {
    if (workspace === '') return { ok: false, code: 'no-workspace' }
    if (id === '' || markdown === '') return { ok: false, code: 'bad-archive' }
    const settings = archiveSettingsOf(input.settings)
    const path = archiveFileOf(workspace, id, settings)
    const contentHash = hashContent(markdown)
    const manifestOf = typeof deps.readManifest === 'function'
      ? deps.readManifest
      : (typeof deps.readState === 'function'
        ? async (ws) => { try { const state = await deps.readState(ws); return isObject(state?.archiveFiles) ? state.archiveFiles : undefined } catch { return undefined } }
        : undefined)
    let manifest
    try {
      manifest = manifestOf !== undefined ? await manifestOf(workspace) : undefined
    } catch {
      manifest = undefined
    }
    const previous = isObject(manifest) ? manifest[id] : undefined
    if (isObject(previous) && previous.endedAt === textOf(archive.endedAt) && previous.hash === contentHash) {
      trace(`archive ${id} skipped (unchanged)`)
      return { ok: true, skipped: 'unchanged', id, endedAt: textOf(archive.endedAt), path, archivedOld: null }
    }
    // 早期版本 Ring4 F2：旧档先移入 归档/<date>/（只移不删）；失败 ⇒ 中止写入，不覆盖旧档。
    let archivedOld = null
    if (existsSync(path)) {
      archivedOld = await archivePreviousVersion({ workspace, id, settings, now: input.now, deps })
      if (archivedOld?.ok !== true) {
        trace(`archive ${id} blocked: old version move failed (${archivedOld?.code ?? 'unknown'})`)
        return { ok: false, code: archivedOld?.code ?? 'archive-old-move-failed', id, path, archivedOld }
      }
    }
    const writeFn = deps.atomicWrite ?? atomicWrite
    await writeFn(path, markdown, deps)
    const bytes = Buffer.byteLength(markdown, 'utf8')
    try {
      const recordManifest = typeof deps.writeManifest === 'function' ? deps.writeManifest : undefined
      if (recordManifest !== undefined) {
        await recordManifest(workspace, id, { endedAt: textOf(archive.endedAt), hash: contentHash, path, bytes, writtenAt: new Date().toISOString() })
      } else if (typeof deps.withState === 'function') {
        await deps.withState(workspace, (state) => {
          const files = isObject(state.archiveFiles) ? { ...state.archiveFiles } : {}
          files[id] = { endedAt: textOf(archive.endedAt), hash: contentHash, path, bytes, writtenAt: new Date().toISOString() }
          state.archiveFiles = files
          return true
        })
      }
    } catch (error) {
      trace(`archive ${id} manifest write failed: ${String(error)}`)
    }
    trace(`archive ${id} written -> ${path} (${bytes} bytes)${archivedOld?.moved === true ? `; old version archived -> ${archivedOld.relPath}` : ''}`)
    return { ok: true, path, bytes, id, endedAt: textOf(archive.endedAt), archivedOld: archivedOld?.moved === true ? archivedOld : null }
  } catch (error) {
    trace(`archive ${textOf(archive.id)} write failed: ${String(error)}`)
    return { ok: false, code: 'archive-write-failed', message: String(error) }
  }
}

/**
 * 复制证据/中间产物到布局 assets 目录（settings.archiveAssets 默认 true；fail-soft）。
 * A1：默认布局 = `<ARTIFACTS_DIR>/assets/<id>/`；旧/自定义目录 = `<archiveDir>/assets/<id>/`
 * （由 workspace-root#archiveLayoutOf 单源给出）。
 * @returns {Promise<{ok:boolean, copied:string[], failed:object[]}>}
 */
export async function copyArchiveAssets(input = {}) {
  const workspace = textOf(input.workspace)
  // 早期版本 Ring4 F2：id 同口径安全化（防越界写）；非法 ⇒ 结构化失败。
  const id = safeArchiveIdOf(input.id)
  const products = Array.isArray(input.products) ? input.products : []
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const settings = archiveSettingsOf(input.settings)
  if (settings.archiveAssets !== true) return { ok: true, skipped: 'disabled', copied: [], failed: [] }
  if (workspace === '' || id === '') return { ok: false, code: 'bad-input', copied: [], failed: [] }
  const destDir = join(workspace, archiveLayoutOf(settings.archiveDir).assetsDir, id)
  const copied = []
  const failed = []
  for (const product of products) {
    const sourcePath = textOf(product)
    if (sourcePath === '') continue
    const source = isAbsolute(sourcePath) ? sourcePath : join(workspace, sourcePath)
    try {
      if (!existsSync(source)) throw new Error('missing')
      const copyFn = typeof deps.copyFile === 'function' ? deps.copyFile : copyFile
      const mkdirFn = typeof deps.mkdir === 'function' ? deps.mkdir : mkdir
      await mkdirFn(destDir, { recursive: true })
      const dest = join(destDir, basename(source))
      await copyFn(source, dest)
      copied.push(dest)
      trace(`archive asset copied ${sourcePath} -> ${dest}`)
    } catch (error) {
      failed.push({ path: sourcePath, code: 'copy-failed', message: String(error) })
      trace(`archive asset copy failed ${sourcePath}: ${String(error)}`)
    }
  }
  return { ok: failed.length === 0, copied, failed }
}
