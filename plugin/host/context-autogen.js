/**
 * context-autogen.js — 早期版本 F5 Ring1：**纯逻辑 A 档生成器内核**（单测就绪，⛔ 本环不接线）
 *
 * （链第 1/3 环）；作业卡 `早期证据目录` §R1。
 * 范围审阅：`早期证据目录`（§2.2/§2.3/§2.7、§8-Q1..Q4）；总管审阅 APPROVE。
 *
 * 口径（Q37 写死；⛔ 不得再解释）：
 *  - Q1 A 档收窄：真实用户消息逐字 + 助手思考/回复全文；注入/工具调用/工具结果/子代理消息/调度事件
 *    **不进 A 档**（渲染过滤单源 = `context-export.js#contextRoundItemsForTier`）；全量档 `tier:'full'` 另存。
 *  - Q2 默认绑定 = **未归属区间** `[lastAckedRound+1 .. currentRound]`；区间为空 ⇒ 空骨架合法；
 *    ⛔ 自动 ack、⛔ 代码判归属（按用户要求）；
 * 文件头标「初稿/待 lead 调整」。
 *  - Q3 寻址 = scope→chain→ticket 树地址为一级（新生成默认写 `S-…/<itemKey>`），旧 task key 兼容寻址；
 *    leaf key 全局唯一（重复且归属不同 ⇒ `context/task-key-duplicate` 拒绝，⛔ 覆盖）。
 *  - Q4 产物目录 = `.superagent/context/<scopeId>/<itemKey>.md`（live-state 受保护）；确定性、无时间戳；
 * 先在内存算好 → 临时文件 + rename；初稿阶段 ⛔ 不写/不覆盖 `_manifest.json`。
 *
 * 复用单源（⛔ 另写轮次检测/渲染器）：
 *  - 渲染 / 切轮 / 映射读写 / v1→v2 迁移全部来自 `context-export.js`；
 *  - 账本结构归一来自 `context-attribution.js#normalizeContextAttributionState`（只读，⛔ 不改其语义）。
 *
 * 本环边界（R1.6）：⛔ 接线（`index.js`/`tools-main.js`/`context-attribution.js` 零改动）；
 * ⛔ 改 scope 工具行为；⛔ 真机写真实 `.superagent/context-tasks.json`（单测用假 mapping/临时目录）。
 *
 * @module host/context-autogen
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { normalizeContextAttributionState } from './context-attribution.js'
import { contextEventPayload, mergeContextRefs, normalizeContextRefs, validateContextRefs } from './context-refs.js'
import { SCOPE_LIMITS, findScopeById, normalizeScopes, setItemContextRefs } from './scopes.js'
import {
  CONTEXT_DIR_REL,
  CONTEXT_EXPORT_INTERNALS,
  assignContextTask,
  buildRoundRefsForRowOf,
  buildRoundsFromEvents,
  decodeSessionLogBuffer,
  emptyContextMapping,
  extractItemBodySectionOf,
  flattenContextTasks,
  generateScopeContextArchive,
  legacyRoundSectionsOf,
  loadContextMapping,
  locateSessionLogFile,
  mappingPathOf,
  migrateContextMappingFile,
  normalizeContextMapping,
  parseScopeSourceItemSectionsFromFileOf,
  readScopeFullContextIndexOf,
  renderContextTaskMarkdown,
  resolveContextTaskAddress,
  resolveRoundSessionForItemOf,
  saveContextMapping,
  scopeFullContextPointerOf,
  SCOPE_FULL_CTX_CODES,
  TASK_SPEC_ROUND_HEAD,
  serializeContextMapping,
  updateContextTask,
} from './context-export.js'
import { sha256Of } from './context-log-codec.js'
import { taskSpecOfItem } from './ctx-task-spec.js'
import { loadSessionPinOf, resolveRoundsAcrossSessions } from './ctx-round-sessions.js'
// T-20261206-686：scope.ctx 指针收口——full-A 生成成功后把 `state.scopes[].ctx` 指到正文单源。
// 从 `scope-core.js` 引入（`stampScopeCtx` 的唯一实现；⛔ 复制第二套写路径；⛔ 走 tools/scope 以免循环）。
import { stampScopeCtx } from './tools/scope-core.js'

const { isObject, textOf, displayPathOf } = CONTEXT_EXPORT_INTERNALS

const asArray = (value) => (Array.isArray(value) ? value : [])
const sortedUniqueInts = (rows) => [...new Set(asArray(rows).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
const sortedUniqueStrings = (rows) => [...new Set(asArray(rows).map((row) => textOf(row)).filter((row) => row !== ''))].sort((a, b) => a.localeCompare(b))
const errorMessageOf = (error) => (error instanceof Error ? error.message : String(error))

/**
 * 早期版本 / v1 兼容退役 R2：账本 schema 闸错误（`state/schema-*`，经注入 deps.readState 抛出）
 * ⛔ 不得被外层 catch 掩盖成 `context/*-failed`；保留原 code + 迁移指北（fail-closed，⛔ 静默 undefined）。
 */
const isSchemaGateErrorOf = (error) => error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code.startsWith('state/schema-')

/** 把 schema 闸错误投影到结果对象（ok=false + 原 code + 可执行迁移字段）。 */
function applySchemaBlockedTo(out, error) {
  out.ok = false
  out.code = error.code
  out.message = errorMessageOf(error)
  if (error.statePath !== undefined) out.statePath = error.statePath
  if (error.migrationCommand !== undefined) out.migrationCommand = error.migrationCommand
  out.schemaVersion = error.schemaVersion ?? null
  out.reason = error.reason ?? null
  return out
}

/** 导出产物路径比较键（Windows 大小写不敏感；分隔符统一 `/`）。 */
const exportPathKeyOf = (value) => {
  const text = textOf(value).replace(/\\/g, '/')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** 文件路径安全分量（⛔ 路径穿越/绝对路径/Windows 保留字符）。 */
function safePathComponentOf(value) {
  const text = textOf(value)
  if (text === '' || text === '.' || text === '..') return ''
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(text)) return ''
  if (text.length > 128) return ''
  return text
}

/** 注入式文件 IO（默认 node:fs；单测可注入假实现）。 */
function fsOf(deps) {
  const d = isObject(deps) ? deps : {}
  return {
    existsSync: typeof d.existsSync === 'function' ? d.existsSync : (path) => existsSync(path),
    mkdir: typeof d.mkdir === 'function' ? d.mkdir : (path) => mkdirSync(path, { recursive: true }),
    writeFile: typeof d.writeFile === 'function' ? d.writeFile : (path, data) => writeFileSync(path, data, 'utf8'),
    rename: typeof d.rename === 'function' ? d.rename : (from, to) => renameSync(from, to),
    rm: typeof d.rm === 'function' ? d.rm : (path) => rmSync(path, { force: true }),
    readFile: typeof d.readFile === 'function' ? d.readFile : (path) => readFileSync(path, 'utf8'),
    readFileBuffer: typeof d.readFileBuffer === 'function' ? d.readFileBuffer : (path) => readFileSync(path),
  }
}

/**
 * 原子写文本（临时文件 + rename；失败 ⇒ 结构化 `{ok:false, code, message}`，不留半截文件）。
 * @param {string} absPath
 * @param {string} text
 * @param {ReturnType<typeof fsOf>} fs
 * @returns {{ok:boolean, code?:string, message?:string}}
 */
function writeTextAtomic(absPath, text, fs) {
  let tmp = ''
  try {
    fs.mkdir(dirname(absPath))
    tmp = `${absPath}.tmp-${randomUUID()}`
    fs.writeFile(tmp, text)
    fs.rename(tmp, absPath)
    return { ok: true }
  } catch (error) {
    if (tmp !== '') {
      try { fs.rm(tmp) } catch { /* 清理临时文件失败不覆盖主错误 */ }
    }
    return { ok: false, code: 'context/write-failed', message: errorMessageOf(error) }
  }
}

/**
 * 读/迁移/归一映射表（唯一写前前置）：磁盘存在 ⇒ 先 `migrateContextMappingFile`（备份+回读校验），
 * v1 ⇒ 写回 v2；迁移失败 **fail-loud 拒绝写入**。显式传入 `mapping` ⇒ 纯逻辑模式（不触盘）。
 * @param {{workspace:string, mapping?:object, deps?:object, fs:ReturnType<typeof fsOf>}} input
 * @returns {{ok:true, mapping:object, migrated:object|null} | {ok:false, code:string, message?:string, migration?:object}}
 */
function prepareMappingOf(input) {
  const i = isObject(input) ? input : {}
  if (isObject(i.mapping)) return { ok: true, mapping: normalizeContextMapping(i.mapping).mapping, migrated: null }
  const workspace = textOf(i.workspace)
  const deps = isObject(i.deps) ? i.deps : {}
  const path = mappingPathOf(workspace)
  if (i.fs.existsSync(path)) {
    const migration = migrateContextMappingFile({ workspace, deps })
    if (migration.ok !== true) {
      return {
        ok: false,
        code: migration.code ?? 'context/mapping-migrate-failed',
        message: `映射表 v1→v2 迁移失败（备份保留；⛔ 不写）：${migration.message ?? migration.code ?? ''}`,
        migration,
      }
    }
    const loaded = loadContextMapping(workspace, deps)
    if (loaded.ok !== true) {
      return { ok: false, code: loaded.code ?? 'mapping-invalid', message: `映射表读取失败：${loaded.path}`, mappingPath: loaded.path }
    }
    return { ok: true, mapping: loaded.mapping, migrated: migration.changed === true ? migration : null }
  }
  return { ok: true, mapping: emptyContextMapping(), migrated: null }
}

/** 序列化比较 → 仅变化时写盘（避免无意义 mtime/字节变动，幂等可核）。 */
function saveMappingIfChanged(workspace, before, after, deps) {
  const unchanged = serializeContextMapping(before) === serializeContextMapping(after)
  if (unchanged) return { ok: true, changed: false, path: mappingPathOf(workspace) }
  const saved = saveContextMapping(workspace, after, deps)
  return { ...saved, changed: saved.ok === true }
}

/** 合并 `exports` 行（同 path 覆盖；其余保留；路径排序 ⇒ 确定性）。 */
function mergeExportRows(existing, entry) {
  const key = exportPathKeyOf(entry.path)
  const rows = asArray(existing).filter((row) => exportPathKeyOf(row.path) !== key)
  rows.push(entry)
  return rows.sort((a, b) => textOf(a.path).localeCompare(textOf(b.path)))
}

/**
 * Q2：**未归属轮次区间** = `[lastAckedRound+1 .. currentRound]`（纯计算，⛔ 判归属/⛔ ack）。
 * - `lastAckedRound`：`state.contextAttribution.rounds[]` 中 `status==='acked'` 的最大 roundNo（无 ⇒ 0）；
 * 传 `sessionId` 时按会话过滤（旧行缺 sessionId ⇒ 兼容计入，Q7）。
 * - `sinceRound`：可选下界（scope 创建水位等调用方显式传入；⛔ 不新增 state 键）。
 * - `currentRound` 非法/0 ⇒ 空区间。
 * @param {{state?:object, currentRound?:number, sessionId?:string, sinceRound?:number}} [input]
 * @returns {{from:number, to:number, rounds:number[], lastAckedRound:number, currentRound:number, sinceRound:number, empty:boolean}}
 */
export function unattributedRoundRangeOf(input = {}) {
  const i = isObject(input) ? input : {}
  const doc = normalizeContextAttributionState(isObject(i.state) ? i.state.contextAttribution : undefined)
  const sessionId = textOf(i.sessionId)
  const acked = doc.rounds.filter((row) => row.status === 'acked' && (sessionId === '' || textOf(row.sessionId) === '' || textOf(row.sessionId) === sessionId))
  const lastAckedRound = acked.reduce((max, row) => Math.max(max, row.roundNo), 0)
  const currentRound = Number.isInteger(i.currentRound) && i.currentRound > 0 ? i.currentRound : 0
  const sinceRound = Number.isInteger(i.sinceRound) && i.sinceRound > 0 ? i.sinceRound : 0
  const from = Math.max(lastAckedRound + 1, sinceRound, 1)
  const rounds = []
  for (let round = from; round <= currentRound; round++) rounds.push(round)
  return { from, to: currentRound, rounds, lastAckedRound, currentRound, sinceRound, empty: rounds.length === 0 }
}

/**
 * 既有 ctx 文件是否只是**骨架/占位**（无真轮正文）——纯函数，永不抛。
 *
 * 判据（`commit:true` 正文通道专用；用于决定「能否用正文覆盖旧文件」）：
 *  - 含真轮正文段（行首 `^# 轮 [1-9]\d*`，围栏感知）⇒ **不是**占位（有正文，绝不覆盖）；
 *  - 含 `# 轮 0（task-spec…` 正文段 ⇒ 不是占位（已是正文通道产物）；
 *  - 其余（空骨架 / 只有「轮 N 不存在」注释 / 只有元信息头）⇒ 是占位，可覆盖。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isPlaceholderContextTextOf(text) {
  const source = typeof text === 'string' ? text.replace(/\r\n/g, '\n') : ''
  if (source === '') return true
  let inFence = false
  for (const line of source.split('\n')) {
    if (line.trimStart().startsWith('```')) { inFence = !inFence; continue }
    if (inFence) continue
    if (/^# 轮 [1-9]\d*/.test(line)) return false
    if (line.startsWith('# 轮 0（task-spec')) return false
  }
  return true
}

/**
 * Q3：task key/树地址（新生成默认 `S-…/<itemKey>`；显式 `key` 优先）。
 * @param {{scopeId?:string, itemKey?:string, key?:string}} [input]
 * @returns {string}
 */
export function contextTaskAddressOf(input = {}) {
  const i = isObject(input) ? input : {}
  const key = textOf(i.key)
  if (key !== '') return key
  const scopeId = textOf(i.scopeId)
  const itemKey = textOf(i.itemKey)
  if (scopeId === '' || itemKey === '') return ''
  return `${scopeId}/${itemKey}`
}

/**
 * Q4：F5 生成产物路径 = `<workspace>/.superagent/context/<scopeId>/<itemKey>.md`。
 * @param {{workspace:string, scopeId:string, itemKey:string, tier?:'a'|'full'}} input
 * @returns {string}
 */
export function contextTaskFilePathOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const scopeId = safePathComponentOf(i.scopeId)
  const itemKey = safePathComponentOf(i.itemKey)
  if (workspace === '' || scopeId === '' || itemKey === '') return ''
  const suffix = i.tier === 'full' ? '.full.md' : '.md'
  return join(workspace, CONTEXT_DIR_REL, scopeId, `${itemKey}${suffix}`)
}

/**
 * 生成**初稿骨架**（早期版本 F5 Ring1；确定性、无时间戳、可空轮次；⛔ 不写 `_manifest.json`）。
 *
 * 行为：
 *  1. 映射表（显式 `mapping` 或磁盘加载）：磁盘 v1 ⇒ 先 migrate（备份+回读校验），失败 fail-loud；
 *  2. leaf：`assignContextTask` 建/更新（新 key 默认树地址 `S-…/<itemKey>`；重复且归属不同 ⇒
 *     `context/task-key-duplicate` 拒绝，⛔ 覆盖）；`rounds` 只**并集追加**（⛔ 清空已有/lead 判定的轮次）；
 *  3. 渲染 header-only 骨架：`draft:true`（「初稿/待 lead 调整」）+ 绑定区间 + sessionId（Q7）；
 *  4. 写 `.superagent/context/<scopeId>/<itemKey>.md`（临时文件+rename）；**已存在且内容不同 ⇒ 不覆盖**
 *     （防 repair 擦掉 refresh 产物；返回 `skipped:'existing-content-differs'` 并如实记录现有 sha）；
 *  5. mapping leaf 记 `exports{path,bytes,sha256}`；保存仅在有变化时（幂等）。
 *
 * @param {{workspace:string, mapping?:object, scopeId:string, itemKey:string, key?:string, desc?:string,
 *          rounds?:number[], state?:object, currentRound?:number, sessionId?:string, sinceRound?:number,
 *          range?:{from?:number,to?:number,rounds?:number[]}, draft?:boolean, deps?:object}} input
 * @returns {object} 永不抛：`{ok:true, key, address, path, displayPath, bytes, sha256, rounds, bindRange,
 *          mapping, mappingPath, mappingSha256, mappingChanged, migrated, skipped?, existing?}` 或 `{ok:false, code, message}`
 */
export function ensureContextTaskSkeleton(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace', message: '缺少 workspace' }
  const deps = isObject(i.deps) ? i.deps : {}
  const fs = fsOf(deps)
  const scopeId = safePathComponentOf(i.scopeId)
  const itemKey = safePathComponentOf(i.itemKey)
  if (scopeId === '' || itemKey === '') {
    return { ok: false, code: 'context/scope-item-invalid', message: 'scopeId/itemKey 缺失或含非法路径字符（⛔ 路径穿越）' }
  }
  const prepared = prepareMappingOf({ workspace, mapping: i.mapping, deps, fs })
  if (prepared.ok !== true) return prepared
  const base = prepared.mapping
  const key = contextTaskAddressOf({ scopeId, itemKey, key: i.key })
  if (key === '') return { ok: false, code: 'context/task-key-required', message: '缺少 task key/树地址' }
  // leaf key 全局唯一：已存在但归属不同 ⇒ 拒绝覆盖（⛔ 静默改到别 scope 的叶子）。
  const resolved = resolveContextTaskAddress(base, key)
  if (resolved.ok !== true && resolved.code !== 'context/task-key-not-found') return resolved
  if (resolved.ok === true) {
    const sameOwner = textOf(resolved.row.scopeId) === scopeId && textOf(resolved.row.scopeItemKey) === itemKey
    if (!sameOwner) {
      return {
        ok: false,
        code: 'context/task-key-duplicate',
        message: `task key 已存在且归属不同（${key} → ${resolved.row.address}）；⛔ 拒绝覆盖（Q3 leaf key 全局唯一）`,
        existing: resolved.row.address,
      }
    }
  }
  const hasRangeInput = isObject(i.range) === false && (i.state !== undefined || i.currentRound !== undefined || i.sinceRound !== undefined)
  const computedRange = isObject(i.range)
    ? {
        from: Number.isInteger(i.range.from) ? i.range.from : 0,
        to: Number.isInteger(i.range.to) ? i.range.to : 0,
        rounds: sortedUniqueInts(i.range.rounds),
      }
    : hasRangeInput
      ? unattributedRoundRangeOf({ state: i.state, currentRound: i.currentRound, sessionId: i.sessionId, sinceRound: i.sinceRound })
      : { from: 0, to: 0, rounds: [] }
  const requestedRounds = Array.isArray(i.rounds) ? sortedUniqueInts(i.rounds) : computedRange.rounds
  const assigned = assignContextTask(base, {
    key,
    desc: textOf(i.desc),
    scopeId,
    scopeItemKey: itemKey,
    status: 'active',
  })
  if (assigned.ok !== true) return assigned
  const rows = flattenContextTasks(assigned.mapping)
  const row = rows.find((entry) => entry.key === key)
  if (row === undefined) return { ok: false, code: 'context/task-key-not-found', message: `assign 后寻址失败：${key}` }
  // rounds 只并集追加（⛔ 清空 lead 判定/既有 rounds；⛔ 自动 ack —— 本轮仅机械区间初稿）。
  const mergedRounds = sortedUniqueInts([...asArray(row.rounds), ...requestedRounds])
  const draft = i.draft !== false
  // 2026-12-02「ctx 正文落盘（与轮次解耦）」：`taskSpec` 给出 ⇒ 正文＝任务本体直接落盘（`commit:true`），
  // 映射 rounds 只作附录；缺省（无 taskSpec）⇒ `commit:false` ⇒ 旧骨架字节逐字不变（既有断言零改动）。
  const taskSpec = isObject(i.taskSpec) ? i.taskSpec : null
  const commit = taskSpec !== null
  const skeletonRendered = renderContextTaskMarkdown({
    task: { ...row, attribution: { ...(isObject(row.attribution) ? row.attribution : {}), rounds: mergedRounds } },
    rounds: [],
    tier: 'a',
    workspace,
    draft,
    bindRange: { from: computedRange.from, to: computedRange.to, rounds: sortedUniqueInts(computedRange.rounds) },
    sessionId: textOf(i.sessionId),
    ...(commit ? { taskSpec, commit: true } : {}),
  })
  const skeletonText = skeletonRendered.text
  const absPath = contextTaskFilePathOf({ workspace, scopeId, itemKey })
  let bytes = Buffer.byteLength(skeletonText, 'utf8')
  let sha256 = sha256Of(skeletonText)
  let skipped = ''
  const existsOnDisk = fs.existsSync(absPath)
  if (existsOnDisk) {
    let existingText = ''
    try {
      existingText = fs.readFile(absPath)
    } catch (error) {
      return { ok: false, code: 'context/read-failed', message: `读取既有骨架失败：${errorMessageOf(error)}`, path: absPath }
    }
    const existingSha = sha256Of(existingText)
    if (existingSha === sha256) {
      skipped = 'unchanged'
    } else if (commit && isPlaceholderContextTextOf(existingText)) {
      // 正文通道：既有文件只是**骨架/占位**（无真轮正文、只有「轮 N 不存在」注释）⇒ 用正文覆盖
      // （这是「回填」能生效的前提；有**真轮正文**的文件仍绝不覆盖 —— 见下一分支）。
      const written = writeTextAtomic(absPath, skeletonText, fs)
      if (written.ok !== true) return written
    } else {
      // 不覆盖已有内容（可能是 refresh 写入的整轮正文）；如实记录现有产物 sha 供 repair 通道核对。
      skipped = 'existing-content-differs'
      bytes = Buffer.byteLength(existingText, 'utf8')
      sha256 = existingSha
    }
  } else {
    const written = writeTextAtomic(absPath, skeletonText, fs)
    if (written.ok !== true) return written
  }
  const displayPath = displayPathOf(workspace, absPath)
  const mergedExports = mergeExportRows(row.exports, { path: displayPath, tier: 'a', bytes, sha256 })
  const patched = updateContextTask(assigned.mapping, key, { rounds: mergedRounds, exports: mergedExports })
  if (patched.ok !== true) return patched
  const saved = saveMappingIfChanged(workspace, base, patched.mapping, deps)
  if (saved.ok !== true) return { ok: false, code: saved.code ?? 'mapping-write-failed', message: saved.message ?? '映射表写回失败', path: absPath }
  return {
    ok: true,
    key,
    address: resolved.ok === true ? resolved.row.address : key,
    path: absPath,
    displayPath,
    bytes,
    sha256,
    rounds: mergedRounds,
    bindRange: { from: computedRange.from, to: computedRange.to, rounds: sortedUniqueInts(computedRange.rounds) },
    draft,
    skipped: skipped === '' ? undefined : skipped,
    mapping: patched.mapping,
    mappingPath: saved.path,
    mappingSha256: saved.sha256 ?? '',
    mappingChanged: saved.changed === true,
    migrated: prepared.migrated ?? null,
  }
}

/** 刷新产物路径：scope 任务走 Q4 `<scopeId>/<itemKey>.md`；旧 key 任务兼容 `<key>.md`（保持旧档案路径）。 */
function refreshFilePathOf(workspace, row, tier) {
  const suffix = tier === 'full' ? '.full.md' : '.md'
  const scopeId = textOf(row.scopeId)
  let itemKey = textOf(row.scopeItemKey)
  // 早期版本 F5 Ring3（ring-plan §R3.2-2 + Q4，承接 R1 §13-3「exporter 侧统一留 R3」）：B1 前的手工映射叶只有
  // scopeId、无 scopeItemKey（现盘 `.superagent/context-tasks.json` 即此形态）⇒ itemKey 从树地址末段取
  // （`早期范围/F5` → `F5`），刷新统一落 Q4 `<scopeId>/<itemKey>.md`（⛔ 顶层 `<key>.md`、⛔ 双前缀）。
  if (itemKey === '' && textOf(row.node) === 'scope' && scopeId !== '') {
    const address = textOf(row.address)
    const prefix = `${scopeId}/`
    if (address.startsWith(prefix)) {
      const parts = address.slice(prefix.length).split('/').filter((part) => part !== '')
      itemKey = parts.length === 0 ? '' : parts[parts.length - 1]
    }
  }
  if (scopeId !== '' && itemKey !== '' && safePathComponentOf(scopeId) !== '' && safePathComponentOf(itemKey) !== '') {
    return join(workspace, CONTEXT_DIR_REL, safePathComponentOf(scopeId), `${safePathComponentOf(itemKey)}${suffix}`)
  }
  return join(workspace, CONTEXT_DIR_REL, `${textOf(row.key)}${suffix}`)
}

/** 刷新任务选择（taskKeys 旧 key/树地址皆可；可选 scopeId 过滤；archived 不刷）。 */
function selectRefreshRowsOf(mapping, i) {
  const errors = []
  const taskKeys = asArray(i.taskKeys).map((key) => textOf(key)).filter((key) => key !== '')
  const scopeId = textOf(i.scopeId)
  let rows = flattenContextTasks(mapping).filter((row) => row.status !== 'archived')
  if (taskKeys.length > 0) {
    const keys = new Set()
    for (const token of taskKeys) {
      const resolved = resolveContextTaskAddress(mapping, token)
      if (resolved.ok === true) keys.add(resolved.row.key)
      else errors.push({ code: 'task-key-not-found', key: token, message: `taskKeys 过滤项无法解析（旧 key/树地址）：${token}` })
    }
    if (keys.size === 0) return { ok: false, code: 'context/task-key-not-found', message: `taskKeys 过滤项均无法解析：${taskKeys.join('/')}`, errors }
    rows = rows.filter((row) => keys.has(row.key))
  }
  if (scopeId !== '') rows = rows.filter((row) => textOf(row.scopeId) === scopeId)
  return { ok: true, rows, errors }
}

/** 获得刷新用 rounds（支持注入 `rounds` / `events` / 会话日志 `sessionId`|`logFile`；⛔ 另写切轮器）。 */
async function loadRoundsForRefresh(input) {
  const i = isObject(input) ? input : {}
  const deps = isObject(i.deps) ? i.deps : {}
  const fs = i.fs
  const mapping = i.mapping
  const tier = i.tier
  const buildOptions = { fullTier: tier === 'full', maxToolResultBytes: mapping.config.fullTierMaxBytesPerFile }
  if (Array.isArray(i.rounds)) {
    const rounds = i.rounds.filter((round) => isObject(round) && Number.isInteger(round.round) && round.round > 0)
    if (rounds.length === 0) return { ok: false, code: 'context/no-rounds', message: 'refresh 的 rounds 入参为空（⛔ 不猜）' }
    return { ok: true, rounds, source: { kind: 'rounds' } }
  }
  if (Array.isArray(i.events)) {
    const built = buildRoundsFromEvents(i.events, buildOptions)
    if (built.ok !== true) return built
    return { ok: true, rounds: built.rounds, source: { kind: 'events', stats: built.stats } }
  }
  const located = await locateSessionLogFile({ sessionId: i.sessionId, file: i.logFile, homeDir: deps.homeDir })
  if (located.ok !== true) return { ok: false, code: located.code ?? 'session-log-missing', message: '会话日志定位失败（refresh 需要 sessionId/logFile，或用 rounds/events 注入）' }
  let buffer
  try {
    buffer = fs.readFileBuffer(located.path)
  } catch (error) {
    return { ok: false, code: 'context/log-unreadable', message: `会话日志读取失败：${errorMessageOf(error)}` }
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, code: 'context/empty-log', message: `会话日志为空：${located.path}` }
  const decoded = decodeSessionLogBuffer(buffer, deps)
  if (decoded.ok !== true) return decoded
  const built = buildRoundsFromEvents(decoded.events, buildOptions)
  if (built.ok !== true) return built
  return { ok: true, rounds: built.rounds, source: { kind: 'session-log', path: located.path, stats: decoded.stats } }
}

/**
 * 增量刷新（**纯逻辑形态**；本环只测不接线）：给定受影响 taskKeys → 复用
 * `buildRoundsFromEvents` + `renderContextTaskMarkdown` 重渲染**整文件**（旧轮保留、幂等、确定性）。
 *
 * - 只写选中 task（`taskKeys`/`scopeId` 过滤；其余文件/映射叶不动）；
 * - 零轮 task 写**空骨架**（初稿，合法）；
 * - 同内容（exports sha/bytes 一致且文件存在）⇒ 不重写、不写映射（幂等）；
 * - 写盘失败/轮次缺失 ⇒ 逐条进 `errors`（可见，⛔ 静默）；映射保存仅在真有变化时。
 *
 * @param {{workspace:string, mapping?:object, taskKeys?:string[], scopeId?:string, tier?:'a'|'full',
 *          rounds?:object[], events?:object[], sessionId?:string, logFile?:string, deps?:object}} input
 * @returns {Promise<object>} 永不抛：`{ok:true, tier, changedKeys, files, errors, mappingPath, mappingSha256, mappingChanged}`
 */
export async function refreshContextTasks(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace', message: '缺少 workspace', changedKeys: [], files: [], errors: [], unresolvedRounds: [] }
  try {
    const deps = isObject(i.deps) ? i.deps : {}
    const fs = fsOf(deps)
    const prepared = prepareMappingOf({ workspace, mapping: i.mapping, deps, fs })
    if (prepared.ok !== true) return { ...prepared, changedKeys: [], files: [], errors: [] }
    const base = prepared.mapping
    const tier = i.tier === 'full' ? 'full' : (i.tier === 'a' ? 'a' : base.config.tier)
    const selection = selectRefreshRowsOf(base, i)
    if (selection.ok !== true) return { ...selection, changedKeys: [], files: [], errors: selection.errors ?? [] }
    const errors = [...selection.errors]
    const changedKeys = []
    const files = []
    // T-20261206-692：历史轮未解析（`?`/ambiguous）可见汇总（只增字段，⛔ 阻塞本批刷新）。
    const unresolvedRounds = []
    if (selection.rows.length === 0) {
      return { ok: true, tier, changedKeys, files, errors, unresolvedRounds, mappingPath: mappingPathOf(workspace), mappingSha256: '', mappingChanged: false }
    }
    // 2026-12-03 R4（工单 T-20261203-502）：`preserveDialogue:true` ⇒ 渲染轮次只取
    // `existingRoundsByTask`（item md 既有对话轮）⇒ 只补正文、⛔ 新增/删除对话附录（dialogueSha 不变）。
    const preserveDialogue = i.preserveDialogue === true
    const existingRoundsByTask = isObject(i.existingRoundsByTask) ? i.existingRoundsByTask : null
    const roundsOfRow = (row) => {
      if (preserveDialogue !== true || existingRoundsByTask === null) return sortedUniqueInts(row.rounds)
      const fromKey = existingRoundsByTask[textOf(row.key)]
      const sid = textOf(row.scopeId)
      const ikey = textOf(row.scopeItemKey)
      const fromAddress = sid !== '' && ikey !== '' ? existingRoundsByTask[`${sid}/${ikey}`] : undefined
      return sortedUniqueInts(asArray(fromKey ?? fromAddress))
    }
    // 环A（T-20261206-682）：`intervalRefs:true` ⇒ item md 只出**区间引用**（账本行→sessionId#roundNo+seq），
    // **零会话日志依赖**（⛔ loadRoundsForRefresh）；缺省 ⇒ 旧整轮正文路径逐字不变（既有断言零改动）。
    const intervalRefs = i.intervalRefs === true
    // T-20261206-692：full-A 持久头索引（按 scope；缺省 ⇒ 空 ⇒ 旧行为逐字不变）。
    const fullHeaderRefsByScope = isObject(i.fullHeaderRefsByScope) ? i.fullHeaderRefsByScope : {}
    const loadedRounds = intervalRefs
      ? { ok: true, rounds: [], source: { kind: 'attribution-refs' } }
      : (selection.rows.some((row) => roundsOfRow(row).length > 0)
        ? await loadRoundsForRefresh({ ...i, deps, fs, mapping: base, tier })
        : { ok: true, rounds: [], source: { kind: 'no-rounds' } })
    if (loadedRounds.ok !== true) return { ok: false, code: loadedRounds.code ?? 'context/no-rounds', message: loadedRounds.message ?? '', changedKeys, files, errors, unresolvedRounds }
    const roundByNo = new Map(loadedRounds.rounds.map((round) => [round.round, round]))
    // 2026-12-02「ctx 正文落盘（与轮次解耦）」：`taskSpecs`（{scopeId/itemKey → 正文输入}）或 `taskSpec`（单任务）
    // 给出 ⇒ 正文＝任务本体落盘（`commit:true`）；缺省 ⇒ 旧字节逐字不变（既有断言零改动）。
    const taskSpecOf = (row) => {
      const byKey = isObject(i.taskSpecs) ? i.taskSpecs : null
      if (byKey !== null) {
        const fromKey = isObject(byKey[textOf(row.key)]) ? byKey[textOf(row.key)] : null
        if (fromKey !== null) return fromKey
        const sid = textOf(row.scopeId)
        const ikey = textOf(row.scopeItemKey)
        if (sid !== '' && ikey !== '') {
          const fromAddress = isObject(byKey[`${sid}/${ikey}`]) ? byKey[`${sid}/${ikey}`] : null
          if (fromAddress !== null) return fromAddress
        }
        return null
      }
      return isObject(i.taskSpec) ? i.taskSpec : null
    }
    let current = base
    // 2026-12-02 跨会话附录（lead 裁定 A + 白名单旁路）：当前会话解不到该轮号 ⇒ 按
    // ① pin 白名单 → ② attribution 唯一可判 去**其它会话**取正文；歧义 ⇒ 不追加（⛔ 静默错）。
    // 环A：区间引用模式同样需要账本行（item 生成零日志依赖的唯一来源）⇒ `intervalRefs` 也读取。
    const crossSessionEnabled = i.crossSessionRounds !== false
    // 环A 打回 B1：pin 白名单在 `intervalRefs` 路径也必须接（R1 §2.2 显式旁路）。
    const sessionPin = (crossSessionEnabled || intervalRefs) ? loadSessionPinOf(workspace) : {}
    let attributionRows = []
    if (crossSessionEnabled || intervalRefs) {
      if (Array.isArray(i.attributionRows)) {
        attributionRows = i.attributionRows
      } else if (isObject(i.state) && isObject(i.state.contextAttribution)) {
        attributionRows = asArray(i.state.contextAttribution.rounds)
      } else if (typeof deps.readState === 'function') {
        try {
          const read = await deps.readState(workspace)
          attributionRows = asArray(read?.contextAttribution?.rounds)
        } catch { attributionRows = [] }
      }
    }
    const crossSessionTrace = []
    // 环A：full-A 指针按 scope 每轮只算一次（⛔ 每 item 重读 16MB 档）。
    // ⚠️ item md 只写**路径**：sha256 会随 ack 后同一轮 scope 刷新（full-A 重生成）变化，
    // 写进 item 会让「同内容再调 ⇒ changedKeys=[]」幂等判据破（a3-ack-02）；sha 以 `_scope.md` 指针/
    // full-A 文件头为准（导出 `materialize` 时仍按需带 sha）。
    const fullCtxPointerCache = new Map()
    const fullCtxPointerOfRow = (row) => {
      const sid = textOf(row.scopeId)
      if (sid === '') return null
      if (!fullCtxPointerCache.has(sid)) {
        const pointer = scopeFullContextPointerOf(workspace, sid)
        fullCtxPointerCache.set(sid, pointer === null ? null : { path: pointer.path })
      }
      return fullCtxPointerCache.get(sid)
    }
    for (const row of selection.rows) {
      const taskRounds = []
      const missingRounds = []
      const rowRounds = roundsOfRow(row)
      // 环A 打回 B1：解析顺序与导出/collect 同源（item targets → ack 当前会话 → pin → 账本唯一）。
      const roundRefs = intervalRefs
        ? buildRoundRefsForRowOf({
          rounds: rowRounds,
          attributionRows,
          scopeId: textOf(row.scopeId),
          scopeItemKey: textOf(row.scopeItemKey),
          key: textOf(row.key),
          sessionId: textOf(i.sessionId),
          pin: sessionPin,
          fullHeaderRefs: asArray(fullHeaderRefsByScope[textOf(row.scopeId)]),
        })
        : null
      if (intervalRefs && roundRefs !== null) {
        for (const ref of roundRefs) {
          if (textOf(ref.status) === 'ok' && textOf(ref.sessionId) !== '') continue
          const status = textOf(ref.status)
          unresolvedRounds.push({
            key: row.key,
            roundNo: ref.roundNo,
            status: status === 'ambiguous' ? 'ambiguous' : (status === 'ok' || status === '' ? 'unattributed' : status),
            ...(asArray(ref.candidates).length === 0 ? {} : { candidates: asArray(ref.candidates) }),
          })
        }
      }
      if (!intervalRefs) {
        for (const roundNumber of rowRounds) {
          const round = roundByNo.get(roundNumber)
          if (round === undefined) {
            missingRounds.push(roundNumber)
            continue
          }
          taskRounds.push(round)
        }
        // 当前会话缺的轮 ⇒ 跨会话补（**只补，不覆盖**当前会话已解析到的轮）。
        if (crossSessionEnabled && missingRounds.length > 0) {
          const sid = textOf(row.scopeId)
          const ikey = textOf(row.scopeItemKey)
          const address = sid !== '' && ikey !== '' ? `${sid}/${ikey}` : textOf(row.key)
          try {
            const resolved = await resolveRoundsAcrossSessions({
              workspace,
              address,
              rounds: missingRounds,
              attributionRows,
              pin: sessionPin,
              deps,
            })
            for (const round of resolved.rounds) taskRounds.push(round)
            for (const row2 of resolved.trace) crossSessionTrace.push({ key: row.key, ...row2 })
            missingRounds.length = 0
            for (const entry of resolved.trace) {
              if (entry.adopted !== true) missingRounds.push(entry.round)
            }
          } catch (error) {
            crossSessionTrace.push({ key: row.key, code: 'cross-session-failed', message: errorMessageOf(error) })
          }
        }
        for (const roundNumber of missingRounds) {
          errors.push({ code: 'round-missing', key: row.key, round: roundNumber, message: `轮 ${roundNumber} 在会话日志中不存在（含跨会话兜底；⛔ 不静默忽略）` })
        }
        taskRounds.sort((a, b) => a.round - b.round)
      }
      const rowTaskSpec = taskSpecOf(row)
      const commit = rowTaskSpec !== null
      // 早期版本 F5 Ring3（Q7 跨会话/日志越界 fail-loud）：严格模式下缺任一轮 ⇒ **不重写整文件**，
      // 保留旧文件（⛔ 不把「只找到部分轮」的残缺渲染覆盖旧档），错误可见并交 ack/巡检重试。
      // 2026-12-02 例外：**正文通道**（带 taskSpec）不受此限——正文与轮次解耦，缺轮只是没有附录（⛔ 报错）。
      if (!intervalRefs && i.strictRounds === true && missingRounds.length > 0 && commit !== true) {
        const absPath = refreshFilePathOf(workspace, row, tier)
        errors.push({
          code: 'context/round-missing-strict',
          key: row.key,
          rounds: missingRounds,
          message: `严格刷新：映射轮次在本次会话日志中缺失（跨会话/日志越界）⇒ 保留旧文件不重写：${missingRounds.join(',')}`,
        })
        files.push({ key: row.key, path: displayPathOf(workspace, absPath), bytes: 0, sha256: '', changed: false, tier, rounds: sortedUniqueInts(row.rounds), error: 'round-missing-strict' })
        continue
      }
      const empty = intervalRefs ? rowRounds.length === 0 : taskRounds.length === 0
      const absPath = refreshFilePathOf(workspace, row, tier)
      // 环A 打回 B2（内容保全）：切区间形态时，**未解析轮**保留既有 item md 的 `# 轮 N` 全文；
      // ⛔ 用 `?` 指针覆盖旧正文（旧 item md 兼容：解析失败也⛔ 丢正文）。
      let previousText = ''
      if (intervalRefs) {
        try { if (fs.existsSync(absPath)) previousText = fs.readFile(absPath) } catch { previousText = '' }
      }
      let legacyRounds = null
      if (intervalRefs && roundRefs !== null) {
        const unresolvedRounds = new Set(
          roundRefs
            .filter((ref) => (textOf(ref.status) === '' || textOf(ref.status) === 'ok' ? textOf(ref.sessionId) === '' : true))
            .map((ref) => ref.roundNo),
        )
        if (unresolvedRounds.size > 0 && previousText !== '') {
          const kept = legacyRoundSectionsOf(previousText).filter((section) => unresolvedRounds.has(section.roundNo))
          if (kept.length > 0) legacyRounds = kept
        }
      }
      // 区间形态重渲染会丢 `# 轮 0` 正文段（ack 路径无 taskSpec）⇒ 保留既有正文段（⛔ 内容丢）。
      // ⚠️ 只取正文段：旧文本已是区间形态时，`extractItemBodySectionOf` 会越过区间表（表内无 `^# 轮 N`），
      // 必须手动截到 `[轮次区间]` 之前，否则会把旧区间表/旧全文一起搬回 ⇒ 重刷不幂等。
      let bodySectionLines = null
      if (intervalRefs && commit !== true && previousText !== '') {
        const previousBody = extractItemBodySectionOf(previousText)
        if (previousBody.found) {
          const cutAt = previousBody.lines.findIndex((line) => line.startsWith('## [轮次区间]') || line.startsWith('# [轮次区间]'))
          const bodyLines = cutAt < 0 ? previousBody.lines.slice() : previousBody.lines.slice(0, cutAt)
          // 截断后可能留下区间表前的分隔线/空行（它属于渲染骨架，⛔ 当正文再搬回 ⇒ 重刷不幂等）。
          while (bodyLines.length > 0 && (bodyLines[bodyLines.length - 1].trim() === '' || bodyLines[bodyLines.length - 1].trim() === '---')) bodyLines.pop()
          if (bodyLines.length > 0) bodySectionLines = bodyLines
        }
      }
      // 正文补验收通道：渲染任务只带**既有对话轮**（⛔ 增删附录 ⇒ dialogueSha 不变）。
      const renderTask = preserveDialogue === true
        ? { ...row, rounds: rowRounds, attribution: { ...(isObject(row.attribution) ? row.attribution : {}), rounds: rowRounds } }
        : row
      const fullCtxPointer = intervalRefs ? fullCtxPointerOfRow(row) : null
      const renderedText = renderContextTaskMarkdown({
        task: renderTask,
        rounds: taskRounds,
        tier,
        workspace,
        draft: commit ? false : empty,
        ...(intervalRefs
          ? {
            roundRefs,
            ...(fullCtxPointer === null ? {} : { fullCtx: fullCtxPointer }),
            ...(legacyRounds === null ? {} : { legacyRounds }),
            ...(bodySectionLines === null ? {} : { bodySectionLines }),
          }
          : (commit ? {} : (empty ? { bindRange: { from: 0, to: 0, rounds: [] } } : {}))),
        sessionId: textOf(i.sessionId),
        ...(commit ? { taskSpec: rowTaskSpec, commit: true } : {}),
      }).text
      const text = renderedText
      const bytes = Buffer.byteLength(text, 'utf8')
      const sha256 = sha256Of(text)
      const displayPath = displayPathOf(workspace, absPath)
      const previous = asArray(row.exports).find((entry) => exportPathKeyOf(entry.path) === exportPathKeyOf(displayPath))
      const unchanged = previous !== undefined && previous.sha256 === sha256 && previous.bytes === bytes && fs.existsSync(absPath)
      if (!unchanged) {
        const written = writeTextAtomic(absPath, text, fs)
        if (written.ok !== true) {
          errors.push({ code: written.code ?? 'context/write-failed', key: row.key, message: written.message ?? '', path: absPath })
          files.push({ key: row.key, path: displayPath, bytes, sha256, changed: false, tier, rounds: sortedUniqueInts(row.rounds), error: 'write-failed' })
          continue
        }
        const mergedExports = mergeExportRows(row.exports, { path: displayPath, tier, bytes, sha256 })
        const patched = updateContextTask(current, row.key, { exports: mergedExports })
        if (patched.ok !== true) {
          errors.push({ code: patched.code ?? 'context/mapping-update-failed', key: row.key, message: patched.message ?? '' })
          continue
        }
        current = patched.mapping
        changedKeys.push(row.key)
      }
      files.push({ key: row.key, path: displayPath, bytes, sha256, changed: !unchanged, tier, rounds: sortedUniqueInts(row.rounds), empty })
    }
    const saved = saveMappingIfChanged(workspace, base, current, deps)
    if (saved.ok !== true) {
      return { ok: false, code: saved.code ?? 'mapping-write-failed', message: saved.message ?? '映射表写回失败', tier, changedKeys: sortedUniqueStrings(changedKeys), files, errors, unresolvedRounds, mappingPath: saved.path ?? mappingPathOf(workspace) }
    }
    return {
      ok: true,
      tier,
      changedKeys: sortedUniqueStrings(changedKeys),
      files,
      errors,
      unresolvedRounds,
      ...(crossSessionTrace.length === 0 ? {} : { crossSessionTrace }),
      mappingPath: saved.path,
      mappingSha256: saved.sha256 ?? '',
      mappingChanged: saved.changed === true,
      roundsSource: loadedRounds.source ?? null,
      migrated: prepared.migrated ?? null,
    }
  } catch (error) {
    return { ok: false, code: 'context/refresh-failed', message: errorMessageOf(error), changedKeys: [], files: [], errors: [], unresolvedRounds: [] }
  }
}

/**
 * **2026-12-02（K3）**：item md 刷新后**重生成 `_scope.md`**（scope 级聚合不随 item 自动更新 ⇒ 须显式补）。
 *
 * - 只对 `scopeIds` 去重后逐个调 `generateScopeContextArchive`（**同一渲染器，⛔ 第二套聚合**）；
 * - 手写 `_scope.md` ⇒ 返回 `scope/ctx-manual-handwritten`，**⛔ 覆盖**，记进 `skipped[]`（可见）；
 * - 无任何 item 文件 ⇒ `scope/ctx-no-item-files`（fail-soft 跳过）；
 * - 永不抛（失败逐条进 `errors[]`）。
 *
 * @param {{workspace:string, scopeIds?:string[], state?:object, deps?:object}} input
 * @returns {Promise<{ok:boolean, regenerated:object[], skipped:object[], errors:object[]}>}
 */
export async function regenerateScopeContexts(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const out = { ok: false, regenerated: [], skipped: [], errors: [] }
  if (workspace === '') { out.errors.push({ code: 'no-workspace', message: '缺少 workspace' }); return out }
  const deps = isObject(i.deps) ? i.deps : {}
  const scopeIds = sortedUniqueStrings((Array.isArray(i.scopeIds) ? i.scopeIds : []).map((row) => textOf(row)).filter((row) => row !== ''))
  if (scopeIds.length === 0) { out.ok = true; return out }
  let state = isObject(i.state) ? i.state : undefined
  if (!isObject(state) && typeof deps.readState === 'function') {
    try { state = await deps.readState(workspace) } catch { state = undefined }
  }
  for (const scopeId of scopeIds) {
    const scope = findScopeById(normalizeScopes(state), scopeId)
    if (scope === undefined) { out.errors.push({ code: 'scope/not-found', scopeId }); continue }
    try {
      // 环A：把 state/deps 透传给全量档生成（区间引用/closedAt 只在生成时用一次；切片不反查账本）。
      const generated = await generateScopeContextArchive({ workspace, scope, state, deps })
      if (generated.ok === true) {
        // T-20261206-686（P2-1）：full-A 可用 ⇒ `scope.ctx` 指到正文单源 `_scope.full-A.md`
        // （path/sha256/bytes 取生成结果）；无全量档 ⇒ **保留既有指针**（新 scope_create 已按
        // `generated.path` 回落 `_scope.md`，此处⛔ 用旧 `_scope.md` 覆盖）。
        // 失败不吞：记 `out.errors[]`（可见），但不回滚已落盘的 full-A/`_scope.md`。
        let scopeCtx = null
        if (generated.fullCtx !== null && generated.fullCtx !== undefined) {
          scopeCtx = await stampScopeCtx({
            workspace,
            scopeId,
            path: generated.path,
            sha256: generated.sha256,
            bytes: generated.bytes,
          })
          if (scopeCtx?.ok !== true) {
            out.errors.push({
              scopeId,
              code: textOf(scopeCtx?.code) || 'scope/ctx-stamp-failed',
              message: textOf(scopeCtx?.message) || 'scope.ctx 指针写回失败',
            })
          }
        }
        out.regenerated.push({
          scopeId,
          path: generated.path,
          sha256: generated.sha256,
          bytes: generated.bytes,
          written: generated.written,
          contentOk: generated.contentOk,
          fullCtx: generated.fullCtx ?? null,
          scopeMd: generated.scopeMd ?? null,
          scopeCtx,
        })
      } else if (generated.code === 'scope/ctx-manual-handwritten' || generated.code === 'scope/ctx-manual-secretary' || generated.code === 'scope/archived') {
        out.skipped.push({ scopeId, code: generated.code, reason: textOf(generated.message), path: textOf(generated.path) })
      } else if (generated.code === 'scope/ctx-no-item-files') {
        out.skipped.push({ scopeId, code: generated.code, reason: textOf(generated.message) })
      } else {
        out.errors.push({ scopeId, code: textOf(generated.code) || 'scope/ctx-generate-failed', message: textOf(generated.message) })
      }
    } catch (error) {
      out.errors.push({ scopeId, code: 'scope/ctx-generate-threw', message: errorMessageOf(error) })
    }
  }
  out.ok = out.errors.length === 0
  return out
}

// ---------------------------------------------------------------------------
// scope 级 `_scope.md` 自动刷新（A 档全量上下文，scope 级记录）
//
// 为什么：`regenerateScopeContexts` 此前**生产零调用** ⇒ `_scope.md` 只在 `scope_create` 时生成一次，
// 之后 item 级 A 档刷新它也不更新（冻结在创建时）。本段给它接上两个既有锚点：
//   ① `superagent_scope({action:'update'})` 提交后（`tools/scope.js` `scopeUpdateTool`）；
//   ② 审阅 approve 落账后（`flow-core.js#decideReview`；链推进改 item.state 不走 scope_update）。
// 口径（⛔ 新 settings 键 / ⛔ 新事件 kind / ⛔ 新 timer / ⛔ 新 state 键）：
//   - 复用同一渲染器 `generateScopeContextArchive`（内容不变不重写 ⇒ 幂等；⛔ 第二套聚合）；
//   - **进程内单账户**：同时最多一轮在读盘/渲染；期间新到的请求只记 scopeId，由收尾补跑一轮；
//   - **同 scope 1 秒窗口去重**（近似「本轮结束时已达成的状态」，避免同 tick 多写合并成 N 次读盘）；
//   - 调用方可 `fireAndForget:true`（链推进不等 ctx 刷新；已完成后台兜底，兜底自身永不抛）；
//   - 残余如实进 `skipped[]`：`scope/ctx-no-item-files`（无 item 级 A 档文件，如任务表满建不出骨架）、
//     `scope/ctx-manual-handwritten`/`scope/ctx-manual-secretary`（手写件**拒覆盖**，这是正确保护）。
// ---------------------------------------------------------------------------

/** 同 scope 刷新去重窗口（毫秒；仅进程内）。 */
const SCOPE_CTX_REFRESH_DEDUPE_MS = 1000
/** `scopeId ⇒ 上次刷新开始 ms`（仅进程内；重启后幂等重跑安全）。 */
const scopeCtxRefreshedAt = new Map()
/** 在跑那一轮的 promise（单账户；null=空闲）。 */
let scopeCtxRefreshInFlight = null
/** 在跑期间新到的 scopeId（收尾补跑一轮）。 */
const scopeCtxRefreshQueued = new Set()

/**
 * 记录一次刷新结果（去重表维护；容量上限防无界增长）。
 * @param {string[]} scopeIds
 * @param {number} nowMs
 */
function noteScopeCtxRefreshedOf(scopeIds, nowMs) {
  for (const scopeId of scopeIds) scopeCtxRefreshedAt.set(scopeId, nowMs)
  if (scopeCtxRefreshedAt.size > 512) {
    const exceeding = [...scopeCtxRefreshedAt.keys()].slice(0, scopeCtxRefreshedAt.size - 512)
    for (const key of exceeding) scopeCtxRefreshedAt.delete(key)
  }
}

/**
 * 执行一轮刷新（去重窗口过滤 → `regenerateScopeContexts` → 记时间）。永不抛。
 * @param {{workspace:string, deps:object, scopeIds:string[], nowMs:number}} input
 */
async function runScopeCtxRefreshOf({ workspace, deps, scopeIds, nowMs, state }) {
  const out = { ok: true, regenerated: [], skipped: [], errors: [] }
  const targets = []
  for (const scopeId of scopeIds) {
    const last = scopeCtxRefreshedAt.get(scopeId)
    if (Number.isFinite(last) && nowMs - last < SCOPE_CTX_REFRESH_DEDUPE_MS) continue
    targets.push(scopeId)
  }
  if (targets.length === 0) return out
  try {
    const regenerated = await regenerateScopeContexts({ workspace, scopeIds: targets, deps, state })
    out.ok = regenerated.ok === true
    out.regenerated = asArray(regenerated.regenerated)
    out.skipped = asArray(regenerated.skipped)
    out.errors = asArray(regenerated.errors)
  } catch (error) {
    out.ok = false
    out.errors = [{ code: 'scope/ctx-refresh-threw', message: errorMessageOf(error) }]
  }
  noteScopeCtxRefreshedOf(targets, nowMs)
  return out
}

/**
 * **scope 级 `_scope.md` 刷新通道**（`scope_update` 提交后 / 审阅 approve 后调用）：
 * `regenerateScopeContexts` 的唯一生产调用点。永不抛。
 *
 * - `fireAndForget:true` ⇒ 不 await（调用方不阻塞）；单账户空闲时当场跑且已注册后台兜底，
 *   忙时并入在跑那一轮的补跑队列并立即返回 `queued:true`；
 * - 缺省 await：单账户空闲时当场跑并返回结果；忙时 await 在跑者后**不重跑**（调用方请求已在队列/已完成）。
 *
 * @param {{workspace:string, scopeIds?:string[], deps?:object, fireAndForget?:boolean, nowMs?:number}} input
 * @returns {Promise<{ok:boolean, regenerated:object[], skipped:object[], errors:object[], queued?:boolean, skippedEmpty?:boolean}>}
 */
export async function refreshScopeContextsAfterScopeChange(input = {}) {
  const i = isObject(input) ? input : {}
  const empty = { ok: true, regenerated: [], skipped: [], errors: [] }
  const workspace = textOf(i.workspace)
  const deps = isObject(i.deps) ? i.deps : {}
  if (workspace === '') return { ...empty, ok: false, code: 'no-workspace' }
  const scopeIds = sortedUniqueStrings((Array.isArray(i.scopeIds) ? i.scopeIds : []))
  if (scopeIds.length === 0) return { ...empty, skippedEmpty: true }
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  if (scopeCtxRefreshInFlight !== null) {
    for (const scopeId of scopeIds) scopeCtxRefreshQueued.add(scopeId)
    if (i.fireAndForget === true) return { ...empty, queued: true }
    try { await scopeCtxRefreshInFlight } catch { /* 在跑者永不抛 */ }
    if (scopeCtxRefreshQueued.size === 0) return empty
    // await 过后队列里仍有本批 scope（在跑者尚未补跑）⇒ 当场跑本批。
    for (const scopeId of scopeIds) scopeCtxRefreshQueued.delete(scopeId)
  }
  const run = runScopeCtxRefreshOf({ workspace, deps, scopeIds, nowMs, state: i.state })
  scopeCtxRefreshInFlight = run.then(() => undefined, () => undefined)
  run.catch(() => {})
  if (i.fireAndForget === true) {
    run.then((done) => followQueuedScopeCtxRefreshOf({ workspace, deps, done, state: i.state })).catch(() => {})
    return { ...empty, queued: true }
  }
  const result = await run
  // await 形态同步收尾：若有排队 scope 则一并跑掉（单账户状态由 `followQueued…` 复位）。
  const follow = await followQueuedScopeCtxRefreshOf({ workspace, deps, done: result, state: i.state })
  return follow.merged === undefined ? result : follow.merged
}

/**
 * 收尾补跑：在跑那一轮结束后，把期间排队的 scope 合成**一轮**（单账户保持串行）。
 * @param {{workspace:string, deps:object, done:object}} input
 * @returns {Promise<{ok:boolean, merged?:object}>}
 */
async function followQueuedScopeCtxRefreshOf({ workspace, deps, done, state }) {
  if (scopeCtxRefreshQueued.size === 0) {
    scopeCtxRefreshInFlight = null
    return { ok: done?.ok === true }
  }
  const scopeIds = [...scopeCtxRefreshQueued]
  scopeCtxRefreshQueued.clear()
  const run = runScopeCtxRefreshOf({ workspace, deps, scopeIds, nowMs: Date.now(), state })
  scopeCtxRefreshInFlight = run.then(() => undefined, () => undefined)
  run.catch(() => {})
  const again = await run
  scopeCtxRefreshInFlight = null
  scopeCtxRefreshQueued.clear()
  const merged = {
    ok: (done?.ok !== false) && again.ok !== false,
    regenerated: [...asArray(done?.regenerated), ...asArray(again.regenerated)],
    skipped: [...asArray(done?.skipped), ...asArray(again.skipped)],
    errors: [...asArray(done?.errors), ...asArray(again.errors)],
  }
  return { ok: merged.ok, merged }
}

// ---------------------------------------------------------------------------
// 早期版本 F5 Ring2（工单；ring-plan §R2）—— scope 生命周期接线编排
//   ① `ensureScopeContextTasks`：scope_created / sync·add 新增项 ⇒ 每个**未成链** item 生成初稿骨架
//      （复用 R1 `ensureContextTaskSkeleton`）→ 同源存在性校验（文件已落盘）→ 写 `item.contextRefs`
//      （Q5：保留手写 + 追加自动文件、pathKey 去重）→ 落既有 `context/validated` 事件（⛔ 新事件 kind）。
//      fail-soft：永不抛、errors[] 可见；⛔ 不改 scope_create 返回值 / ⛔ 不动 Q12 审核门。
//   ② `computeScopeContextRepairCandidates` + `repairMissingScopeContexts`：`scope_create` **幂等命中在
//      hook 前早退**（tools-main）⇒ 生成失败无法靠「再 create」修复；沿既有 watchdog 巡检锚点识别
//      「未成链 item + mapping 叶缺失 / F5 导出文件缺失」并**有界**补建（每轮 ≤budget、内存签名冷却、
//      ⛔ 新 timer / ⛔ 新 state 键 / ⛔ 建票派单）。
//   ③ `writeAutoContextRefOf`（内部）：先文件后 refs 的唯一写回顺序（校验失败 ⇒ 不写 + 错误可见）。
// ---------------------------------------------------------------------------

/** 修复通道：每轮默认最多补建数 / 内存签名冷却（⛔ 不新增 settings 键 / state 键）。 */
const F5_REPAIR_BUDGET_DEFAULT = 3
const F5_REPAIR_COOLDOWN_MS_DEFAULT = 10 * 60 * 1000
const F5_REPAIR_COOLDOWN_MAX_KEYS = 512
/** 内存冷却：`<workspace>|<scopeId>|<itemKey>|<reason>` ⇒ 上次尝试 ms（仅进程内；重启后幂等重试安全）。 */
const repairCooldown = new Map()

/** 设置读取归一（`loadSettings` 可返回 `{ok,settings}` 或 settings 本体；失败 ⇒ {}）。 */
async function settingsOf(deps, workspace) {
  const d = isObject(deps) ? deps : {}
  if (typeof d.loadSettings !== 'function') return {}
  try {
    const loaded = await d.loadSettings(workspace)
    if (!isObject(loaded)) return {}
    return isObject(loaded.settings) ? loaded.settings : loaded
  } catch {
    return {}
  }
}

/**
 * 当前会话轮号（Q2 `currentRound`）：
 *  - 显式入参优先；其次注入的 `currentRoundOf`（index.js 用 P5 driver 内存快照）；
 *  - 兜底读 `state.contextAttribution.sessions[sessionId].roundNo`（关闭轮基准；读不到 ⇒ 0=空区间）。
 *  ⛔ 不判归属、⛔ 不自动 ack。
 */
function currentRoundOfFor(input = {}) {
  const i = isObject(input) ? input : {}
  if (Number.isInteger(i.explicit) && i.explicit > 0) return i.explicit
  const deps = isObject(i.deps) ? i.deps : {}
  const sessionId = textOf(i.sessionId)
  const workspace = textOf(i.workspace)
  if (typeof deps.currentRoundOf === 'function') {
    try {
      const value = deps.currentRoundOf({ workspace, sessionId })
      if (Number.isInteger(value) && value > 0) return value
    } catch { /* fallback 到账本基准 */ }
  }
  try {
    const doc = normalizeContextAttributionState(isObject(i.state) ? i.state.contextAttribution : undefined)
    const sessions = isObject(doc.sessions) ? doc.sessions : {}
    if (sessionId !== '' && Number.isInteger(sessions[sessionId]?.roundNo) && sessions[sessionId].roundNo > 0) return sessions[sessionId].roundNo
    let max = 0
    for (const row of Object.values(sessions)) {
      if (Number.isInteger(row?.roundNo) && row.roundNo > max) max = row.roundNo
    }
    return max
  } catch {
    return 0
  }
}

/**
 * 写回自动生成的 ctx 文件指针（内部；**唯一写回顺序**）。
 *
 * 顺序（ring-plan §R2.2-3「顺序 fail-loud」）：
 *  1. 调用方已确认 ctx 文件落盘成功（本函数再走同源存在性校验）；
 *  2. 合并 refs（Q5 保留手写 + 追加自动文件、pathKey 去重、顺序保持）；
 *  3. `context-refs.js#validateContextRefs` 逐条 stat（与 release 门禁/T 环同源；缺失 ⇒ ⛔ 不写）；
 *  4. `withState` 事务内 `scopes.setItemContextRefs(mode:'merge')` 唯一写路径；
 *  5. 落 `context/validated`（复用 `contextEventPayload`，⛔ 不自造事件 kind）。
 *
 * @returns {Promise<{ok:true, changed:boolean, refs:string[]} | {ok:false, code:string, message:string}>} 永不抛
 */
async function writeAutoContextRefOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const scopeId = textOf(i.scopeId)
  const itemKey = textOf(i.itemKey)
  const autoRef = textOf(i.autoRef)
  const deps = isObject(i.deps) ? i.deps : {}
  if (workspace === '' || scopeId === '' || itemKey === '' || autoRef === '') {
    return { ok: false, code: 'context/auto-ref-invalid', message: 'workspace/scopeId/itemKey/autoRef 缺失' }
  }
  const state = isObject(i.state) ? i.state : undefined
  const scope = findScopeById(normalizeScopes(state), scopeId)
  const item = asArray(scope?.items).find((row) => isObject(row) && textOf(row.key) === itemKey)
  if (item === undefined) return { ok: false, code: 'scope/item-not-found', message: `scope ${scopeId} 无 item ${itemKey}` }
  const existing = asArray(item.contextRefs).map((row) => textOf(row)).filter((row) => row !== '')
  const normalized = normalizeContextRefs(mergeContextRefs(existing, [autoRef]), { field: 'contextRefs', max: SCOPE_LIMITS.contextRefs })
  if (normalized.ok !== true) return normalized
  const refs = normalized.refs
  const unchanged = existing.length === refs.length && existing.every((row, index) => exportPathKeyOf(row) === exportPathKeyOf(refs[index]))
  if (unchanged === true) return { ok: true, changed: false, refs }
  // ② 同源存在性校验（先文件后 refs；⛔ 写不存在文件）。
  const taskContextRoot = textOf(i.taskContextRoot)
  const validated = await validateContextRefs({ refs, workspace, taskContextRoot })
  if (validated.ok !== true) {
    return {
      ok: false,
      code: validated.code ?? 'context/missing',
      message: validated.message ?? `contextRefs 存在性校验失败（item ${itemKey}）⇒ ⛔ 不写 refs`,
      missing: Array.isArray(validated.missing) ? validated.missing : [],
    }
  }
  if (typeof deps.withState !== 'function') {
    return { ok: false, code: 'context/ref-write-unavailable', message: 'withState 未注入（F5 自动 refs 需要 state 事务；⛔ 半写）' }
  }
  // ③ 事务内唯一写路径（writeAuto → setItemContextRefs merge；并发下以 live state 为基再次合并）。
  const written = await deps.withState(workspace, (live) => {
    const liveScope = findScopeById(normalizeScopes(live), scopeId)
    if (liveScope === undefined) return { ok: false, code: 'scope/not-found', message: `scope ${scopeId} 不存在（写入事务内）` }
    const result = setItemContextRefs(liveScope, itemKey, [autoRef], { mode: 'merge', field: 'contextRefs' })
    if (result.ok !== true) return result
    const index = Array.isArray(live.scopes) ? live.scopes.findIndex((row) => isObject(row) && textOf(row.id) === scopeId) : -1
    if (index < 0) return { ok: false, code: 'scope/not-found', message: `state.scopes 缺 scope ${scopeId}` }
    live.scopes[index] = liveScope
    return { ok: true, changed: result.changed === true, refs: result.refs }
  })
  if (written === null || typeof written !== 'object' || written.ok !== true) {
    return { ok: false, code: textOf(written?.code) || 'context/ref-write-failed', message: textOf(written?.message) }
  }
  // ④ 审计：复用既有 `context/validated`（⛔ 不自造 kind；仅实际变化时落）。
  if (written.changed === true && typeof deps.appendEvent === 'function') {
    try {
      await deps.appendEvent(workspace, contextEventPayload({
        kind: 'context/validated',
        refs: Array.isArray(written.refs) ? written.refs : refs,
        entries: Array.isArray(validated.entries) ? validated.entries : [],
        workspace,
        taskContextRoot,
        source: 'f5-auto',
      }))
    } catch { /* 审计 best-effort：失败不改写回结果（错误仍由调用方 trace/errors 可见） */ }
  }
  return { ok: true, changed: written.changed === true, refs: Array.isArray(written.refs) ? written.refs : refs }
}

/**
 * scope 创建 / 新增项触发：为**未成链** item 生成初稿骨架 + 自动 item.contextRefs 指针。
 *
 * - `addedKeys`（sync/add 新增项）优先；否则 `itemKeys`（scope 创建 hook payload）；否则全部 items；
 * - 只处理**未绑定链/票**（`chainId`/`ticketId` 均空）且未 `excluded` 的项；已绑定项上下文单一来源=环卡 ⇒ ⛔ 越权；
 * - Q2 默认绑定＝未归属区间 `[lastAcked+1..currentRound]`（空区间 ⇒ 空骨架合法）；
 * - 每项独立 fail-soft（单 item 失败只进 `errors`，不影响其余 item / 不抛）。
 *
 * @param {{workspace:string, scopeId:string, addedKeys?:string[], itemKeys?:string[], originSessionId?:string,
 *          sessionId?:string, currentRound?:number, deps?:object}} input
 * @returns {Promise<{ok:boolean, code?:string, scopeId:string, generated:object[], refsWritten:object[], errors:object[], range?:object}>}
 */
export async function ensureScopeContextTasks(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const scopeId = textOf(i.scopeId)
  const deps = isObject(i.deps) ? i.deps : {}
  const out = { ok: false, code: '', scopeId, generated: [], refsWritten: [], errors: [] }
  if (workspace === '') { out.code = 'no-workspace'; return out }
  if (scopeId === '') { out.code = 'scope/id-required'; return out }
  if (typeof deps.readState !== 'function') { out.code = 'state-unavailable'; return out }
  try {
    const state = await deps.readState(workspace)
    const scope = findScopeById(normalizeScopes(state), scopeId)
    if (scope === undefined) { out.code = 'scope/not-found'; return out }
    if (scope.archived === true) { out.code = 'scope/archived'; return out }
    // 早期版本 F5 Ring3（lead 追加 ④ / followup）：`addedKeys`/`itemKeys` **显式传入**
    // 但为空 ⇒ 早退（无目标项），⛔ 回退「全量 items 扫描」；仅在两个入参都**未提供**时保留全量回退
    // （兼容手动/CLI 调用形态）。scope_sync 无新增项时 hook 传 `addedKeys:[]` 不再全量扫描。
    const hasAddedInput = i.addedKeys !== undefined
    const hasItemKeysInput = i.itemKeys !== undefined
    if ((hasAddedInput || hasItemKeysInput) && asArray(i.addedKeys).length === 0 && asArray(i.itemKeys).length === 0) {
      out.ok = true
      out.code = 'context/no-target-items'
      return out
    }
    const requested = asArray(i.addedKeys).length > 0
      ? asArray(i.addedKeys)
      : (asArray(i.itemKeys).length > 0 ? asArray(i.itemKeys) : asArray(scope.items).map((row) => row?.key))
    const itemKeys = [...new Set(requested.map((row) => textOf(row)).filter((row) => row !== ''))]
    const sessionId = textOf(i.originSessionId) || textOf(i.sessionId)
    const currentRound = currentRoundOfFor({ state, workspace, sessionId, deps, explicit: i.currentRound })
    const range = unattributedRoundRangeOf({ state, currentRound, sessionId })
    const settings = await settingsOf(deps, workspace)
    const taskContextRoot = textOf(settings.taskContextRoot)
    const ensureFn = typeof deps.ensureSkeleton === 'function' ? deps.ensureSkeleton : ensureContextTaskSkeleton
    // 映射 leaf（正文补充源：desc/files/exports/status；读取失败 ⇒ 空对象，正文仍由 item 本体产出）。
    let mappingForSpec = {}
    try {
      const loadedMapping = loadContextMapping(workspace, deps)
      if (loadedMapping?.ok === true && isObject(loadedMapping.mapping)) mappingForSpec = loadedMapping.mapping
    } catch { mappingForSpec = {} }
    for (const itemKey of itemKeys) {
      const item = asArray(scope.items).find((row) => isObject(row) && textOf(row.key) === itemKey)
      if (item === undefined) { out.errors.push({ code: 'scope/item-not-found', key: itemKey }); continue }
      if (item.excluded === true) continue
      // 已绑定链/票 item：refs 单一来源=环卡 contextRefs（T/V 口径）⇒ F5 ⛔ 不生成/不改 refs（越权）。
      if (textOf(item.chainId) !== '' || textOf(item.ticketId) !== '') continue
      let skeleton
      try {
        // 2026-12-02「ctx 正文落盘（与轮次解耦）」：正文＝任务本体（item.title 主源 + 映射 leaf desc 补充），
        // 传 `taskSpec` ⇒ 渲染器走 `commit:true` 正文通道（⛔ 依赖轮次；映射 rounds 只作附录）。
        const leafRow = (isObject(mappingForSpec) && isObject(mappingForSpec.scopes) && isObject(mappingForSpec.scopes[scopeId]) && isObject(mappingForSpec.scopes[scopeId].tasks))
          ? (isObject(mappingForSpec.scopes[scopeId].tasks[`${scopeId}/${itemKey}`]) ? mappingForSpec.scopes[scopeId].tasks[`${scopeId}/${itemKey}`] : {})
          : {}
        skeleton = await ensureFn({
          workspace,
          scopeId,
          itemKey,
          desc: textOf(item.title),
          state,
          currentRound,
          sessionId,
          range: { from: range.from, to: range.to, rounds: range.rounds },
          draft: true,
          // 2026-12-03 R1（授权 §三-1「item md 含…验收」）：验收/边界正文＝`scope.sourcePath` 授权文档该
          // item 段落原文（解析器在此注入 ⇒ `ctx-task-spec.js` 保持纯函数）；解析不到 ⇒ 留空 + 指针（⛔ 编造）。
          taskSpec: taskSpecOfItem({
            item,
            leaf: leafRow,
            scope,
            parseSourceItemSections: ({ sourcePath, itemKey, itemKeys }) => parseScopeSourceItemSectionsFromFileOf({ workspace, sourcePath, itemKey, itemKeys }),
          }),
          deps,
        })
      } catch (error) {
        out.errors.push({ code: 'context/ensure-threw', key: itemKey, message: errorMessageOf(error) })
        continue
      }
      if (!isObject(skeleton) || skeleton.ok !== true) {
        out.errors.push({ code: textOf(skeleton?.code) || 'context/ensure-failed', key: itemKey, message: textOf(skeleton?.message) })
        continue
      }
      const displayPath = textOf(skeleton.displayPath)
      const absPath = textOf(skeleton.path)
      out.generated.push({
        key: itemKey,
        path: displayPath,
        absolutePath: absPath,
        bytes: Number.isFinite(skeleton.bytes) ? skeleton.bytes : 0,
        sha256: textOf(skeleton.sha256),
        skipped: textOf(skeleton.skipped),
      })
      const refForWrite = displayPath !== '' ? displayPath : absPath
      if (refForWrite === '') {
        out.errors.push({ code: 'context/auto-ref-empty', key: itemKey, message: '生成器未返回产物路径' })
        continue
      }
      const refWrite = await writeAutoContextRefOf({
        workspace, scopeId, itemKey, autoRef: refForWrite, taskContextRoot, deps, state,
      })
      if (refWrite.ok !== true) {
        out.errors.push({ code: textOf(refWrite.code) || 'context/ref-write-failed', key: itemKey, message: textOf(refWrite.message) })
        continue
      }
      if (refWrite.changed === true) out.refsWritten.push({ key: itemKey, refs: refWrite.refs })
    }
    out.ok = out.errors.length === 0
    if (out.ok !== true) out.code = textOf(out.errors[0].code) || 'context/ensure-scope-failed'
    out.range = { from: range.from, to: range.to, rounds: [...range.rounds] }
    return out
  } catch (error) {
    out.ok = false
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 掩盖成 ensure-scope-failed）。
    if (isSchemaGateErrorOf(error)) return applySchemaBlockedTo(out, error)
    out.code = 'context/ensure-scope-failed'
    out.message = errorMessageOf(error)
    return out
  }
}

/**
 * 计算「未成链 item 上下文缺失」修复候选（纯函数；⛔ 判归属/⛔ 建票）。
 *
 * 判定（ring-plan §R2.2-4）：
 *  - 只算未成链/未建链（`chainId`/`ticketId` 均空）、未 `excluded`、scope 未归档的 item；
 *  - 映射树无对应叶（scopeId + scopeItemKey 匹配；旧叶 `scopeItemKey` 空 ⇒ 用 key 同名兜底）⇒ `mapping-missing`；
 *  - 叶存在且有 `exports`（F5 生成物件）但导出文件缺失 ⇒ `ctx-missing`；无 `exports` 的旧人工叶**不算**
 *    （⛔ 不把旧 `_tmp` 档案当 F5 产物重造）。
 *
 * @param {{state?:object, mapping?:object, fileExistsOf?:(relativePath:string)=>boolean}} [input]
 * @returns {object[]} 候选行（`{scopeId, itemKey, reason, taskKeys, missing?}`；确定性排序）
 */
export function computeScopeContextRepairCandidates(input = {}) {
  const i = isObject(input) ? input : {}
  const state = isObject(i.state) ? i.state : {}
  const mapping = isObject(i.mapping) ? i.mapping : emptyContextMapping()
  const fileExistsOf = typeof i.fileExistsOf === 'function' ? i.fileExistsOf : null
  let rows = []
  try { rows = flattenContextTasks(mapping) } catch { rows = [] }
  const leavesByItem = new Map()
  for (const row of rows) {
    const scopeId = textOf(row.scopeId)
    if (scopeId === '') continue
    const scopeItemKey = textOf(row.scopeItemKey)
    const targetKey = scopeItemKey !== '' ? scopeItemKey : textOf(row.key)
    if (targetKey === '') continue
    const mapKey = `${scopeId}|${targetKey}`
    if (!leavesByItem.has(mapKey)) leavesByItem.set(mapKey, [])
    leavesByItem.get(mapKey).push(row)
  }
  const candidates = []
  for (const scope of asArray(state.scopes)) {
    if (!isObject(scope) || scope.archived === true) continue
    const scopeId = textOf(scope.id)
    if (scopeId === '') continue
    for (const item of asArray(scope.items)) {
      if (!isObject(item) || item.excluded === true) continue
      const itemKey = textOf(item.key)
      if (itemKey === '') continue
      if (textOf(item.chainId) !== '' || textOf(item.ticketId) !== '') continue
      const leaves = leavesByItem.get(`${scopeId}|${itemKey}`) ?? []
      if (leaves.length === 0) {
        candidates.push({ scopeId, itemKey, reason: 'mapping-missing', taskKeys: [] })
        continue
      }
      if (fileExistsOf === null) continue
      const missing = []
      for (const row of leaves) {
        for (const file of asArray(row.exports)) {
          const path = textOf(isObject(file) ? file.path : file)
          if (path === '') continue
          if (fileExistsOf(path) !== true) missing.push(path)
        }
      }
      if (missing.length > 0) {
        candidates.push({ scopeId, itemKey, reason: 'ctx-missing', taskKeys: leaves.map((row) => textOf(row.key)).filter((key) => key !== ''), missing: missing.slice(0, 8) })
      }
    }
  }
  candidates.sort((a, b) => `${a.scopeId}|${a.itemKey}`.localeCompare(`${b.scopeId}|${b.itemKey}`))
  return candidates
}

/**
 * 修复通道（watchdog 既有巡检锚点调用；**有界**：每轮 ≤budget、内存签名冷却）。
 *
 * - 只补建骨架 + 自动 refs（复用 `ensureScopeContextTasks`），⛔ 建票/派单/改链；
 * - 成功/失败都落 `repaired`/`errors`（可见），并写内存冷却防热循环（⛔ 新 timer/state 键）；
 * - 永不抛；`loaded mapping` 读取失败 ⇒ 只按 mapping-missing 处理（不误判 ctx-missing）。
 *
 * @param {{workspace:string, deps?:object, budget?:number, nowMs?:number, cooldownMs?:number}} input
 * @returns {Promise<{ok:boolean, code?:string, workspace:string, candidates:number, repaired:object[], skipped:number, errors:object[], budget:number}>}
 */
export async function repairMissingScopeContexts(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const deps = isObject(i.deps) ? i.deps : {}
  const budget = Number.isInteger(i.budget) && i.budget > 0 ? Math.min(i.budget, 10) : F5_REPAIR_BUDGET_DEFAULT
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const cooldownMs = Number.isFinite(i.cooldownMs) && i.cooldownMs >= 0 ? i.cooldownMs : F5_REPAIR_COOLDOWN_MS_DEFAULT
  const out = { ok: false, code: '', workspace, candidates: 0, repaired: [], skipped: 0, errors: [], budget }
  if (workspace === '') { out.code = 'no-workspace'; return out }
  if (typeof deps.readState !== 'function') { out.code = 'state-unavailable'; return out }
  try {
    const state = await deps.readState(workspace)
    const loaded = loadContextMapping(workspace, deps)
    const mapping = loaded?.ok === true && isObject(loaded.mapping) ? loaded.mapping : emptyContextMapping()
    const candidates = computeScopeContextRepairCandidates({
      state,
      mapping,
      fileExistsOf: (path) => { try { return existsSync(join(workspace, path)) } catch { return false } },
    })
    out.candidates = candidates.length
    const selected = []
    for (const candidate of candidates) {
      const cooldownKey = `${workspace}|${candidate.scopeId}|${candidate.itemKey}|${candidate.reason}`
      const last = repairCooldown.get(cooldownKey)
      if (Number.isFinite(last) && nowMs - last < cooldownMs) { out.skipped += 1; continue }
      selected.push({ candidate, cooldownKey })
      if (selected.length >= budget) break
    }
    if (selected.length === 0) { out.ok = true; return out }
    for (const { candidate, cooldownKey } of selected) {
      let result
      try {
        result = await ensureScopeContextTasks({
          workspace,
          scopeId: candidate.scopeId,
          addedKeys: [candidate.itemKey],
          deps,
        })
      } catch (error) {
        result = { ok: false, code: 'context/ensure-threw', errors: [{ code: 'context/ensure-threw', message: errorMessageOf(error) }] }
      }
      repairCooldown.set(cooldownKey, nowMs)
      const generated = asArray(result?.generated)
      if (result?.ok === true && generated.length > 0) {
        out.repaired.push({
          scopeId: candidate.scopeId,
          itemKey: candidate.itemKey,
          reason: candidate.reason,
          key: textOf(generated[0].key),
          path: textOf(generated[0].path),
        })
      } else {
        const first = isObject(asArray(result?.errors)[0]) ? asArray(result?.errors)[0] : {}
        out.errors.push({
          scopeId: candidate.scopeId,
          itemKey: candidate.itemKey,
          reason: candidate.reason,
          code: textOf(result?.code) || textOf(first.code) || 'context/repair-failed',
          message: textOf(result?.message) || textOf(first.message),
        })
      }
    }
    if (repairCooldown.size > F5_REPAIR_COOLDOWN_MAX_KEYS) {
      const exceeding = [...repairCooldown.keys()].slice(0, repairCooldown.size - F5_REPAIR_COOLDOWN_MAX_KEYS)
      for (const key of exceeding) repairCooldown.delete(key)
    }
    out.ok = out.errors.length === 0
    if (out.ok !== true) out.code = textOf(out.errors[0].code) || 'context/repair-failed'
    if (typeof deps.trace === 'function' && (out.repaired.length > 0 || out.errors.length > 0 || out.skipped > 0)) {
      try { deps.trace(`f5 repair workspace=${workspace} candidates=${out.candidates} repaired=${out.repaired.length} skipped=${out.skipped} errors=${out.errors.length}`) } catch { /* trace fail-soft */ }
    }
    return out
  } catch (error) {
    out.ok = false
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 掩盖成 repair-failed）。
    if (isSchemaGateErrorOf(error)) return applySchemaBlockedTo(out, error)
    out.code = 'context/repair-failed'
    out.message = errorMessageOf(error)
    return out
  }
}

// ---------------------------------------------------------------------------
// 早期版本 F5 Ring3（工单；ring-plan §R3）—— ack 后增量刷新 + Q7 跨会话
//   ① `sessionRoundConflictsOf`（纯函数）：Q7「同号轮跨会话冲突」检测——受影响 task 的映射轮次在账本中
//      **只属于其它 lead 会话** ⇒ 冲突；冲突时 **fail-loud**（不重写文件、结果带 conflicts + trace），
// 交 lead 人工处理（mapping schema 不动）。
//   ② `refreshContextAfterAck`：ack 写 mapping 成功后调用（由 index 注入；依赖方向 attribution→export 不变）——
// 仅对 rounds 实际变化的 task 调 `refreshContextTasks`（strictRounds ⇒ 缺轮不重写、旧文件保留）；
// 失败 fail-soft：结果 ok=false + trace，并登记**进程内存**重试队列（⛔ 新 state 键/settings 键/timer），
// 由既有 watchdog 巡检锚点有界重试。
//   ③ `retryPendingAckRefreshes`：巡检重试（每轮 ≤budget；⛔ 建票/派单）。
// ---------------------------------------------------------------------------

/** ack 刷新失败的内存重试队列：signature ⇒ {workspace, sessionId, taskKeys}（⛔ 不写 state；重启自然清空）。 */
const pendingAckRefreshes = new Map()
const ACK_REFRESH_RETRY_MAX = 16
const ACK_REFRESH_TASKKEY_MAX = 32

const ackRefreshSignatureOf = (workspace, sessionId, taskKeys) => `${workspace}|${sessionId}|${taskKeys.join(',')}`

/**
 * 入队（同签名覆盖）：`ackedRounds` 可选——携带时重放按**本批 ack 轮**判冲突（T-20261206-692），
 * 不携带 ⇒ 重放回退旧整叶语义（旧队列/直接调用兼容）。签名仍只含 workspace/sessionId/taskKeys
 * ⇒ `clearPendingAckRefresh` 成功路径可正常清队列（⛔ 把 ackedRounds 混进签名）。
 */
function rememberPendingAckRefresh(workspace, sessionId, taskKeys, ackedRounds) {
  const keys = sortedUniqueStrings(taskKeys).slice(0, ACK_REFRESH_TASKKEY_MAX)
  if (keys.length === 0) return
  const signature = ackRefreshSignatureOf(workspace, sessionId, keys)
  const acked = sortedUniqueInts(ackedRounds)
  pendingAckRefreshes.set(signature, {
    workspace,
    sessionId,
    taskKeys: keys,
    ...(acked.length === 0 ? {} : { ackedRounds: acked }),
    failedAt: Date.now(),
  })
  if (pendingAckRefreshes.size > ACK_REFRESH_RETRY_MAX) {
    const exceeding = [...pendingAckRefreshes.keys()].slice(0, pendingAckRefreshes.size - ACK_REFRESH_RETRY_MAX)
    for (const key of exceeding) pendingAckRefreshes.delete(key)
  }
}

function clearPendingAckRefresh(workspace, sessionId, taskKeys) {
  const signature = ackRefreshSignatureOf(workspace, sessionId, sortedUniqueStrings(taskKeys))
  pendingAckRefreshes.delete(signature)
}

/** 账本会话行（roundNo ⇒ 非空 sessionId 集合；只读）。 */
function ledgerSessionsByRoundOf(state) {
  const doc = normalizeContextAttributionState(isObject(state) ? state.contextAttribution : undefined)
  const byRound = new Map()
  for (const row of asArray(doc.rounds)) {
    if (!isObject(row) || !Number.isInteger(row.roundNo)) continue
    const sessionId = textOf(row.sessionId)
    if (sessionId === '') continue
    const set = byRound.get(row.roundNo) ?? new Set()
    set.add(sessionId)
    byRound.set(row.roundNo, set)
  }
  return byRound
}

/**
 * Q7：跨会话同号轮冲突（纯计算，⛔ 判归属/⛔ 写盘）。
 *
 * 口径：受影响 task 的**映射轮次**若在账本轮次行中只出现于其它会话（当前 `sessionId` 不在其中）⇒ 冲突。
 * 旧行缺 sessionId ⇒ 兼容不计冲突（C6 兼容）；`sessionId` 空（无会话上下文）⇒ 不检测（返回空）。
 *
 * @param {{state?:object, mapping?:object, taskKeys?:string[], sessionId?:string}} [input]
 * @returns {{ok:boolean, conflicts:object[]}} `conflicts[]={key, address, rounds:[{roundNo, sessions:string[]}]}`
 */
export function sessionRoundConflictsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = textOf(i.sessionId)
  const taskKeys = sortedUniqueStrings(i.taskKeys)
  if (sessionId === '' || taskKeys.length === 0) return { ok: true, conflicts: [] }
  const mapping = isObject(i.mapping) ? i.mapping : emptyContextMapping()
  const byRound = ledgerSessionsByRoundOf(i.state)
  if (byRound.size === 0) return { ok: true, conflicts: [] }
  let rows = []
  try { rows = flattenContextTasks(mapping) } catch { rows = [] }
  const rowByKey = new Map(rows.map((row) => [row.key, row]))
  const conflicts = []
  for (const token of taskKeys) {
    const row = rowByKey.get(token)
      ?? (() => { try { const resolved = resolveContextTaskAddress(mapping, token); return resolved.ok === true ? resolved.row : undefined } catch { return undefined } })()
    if (!isObject(row)) continue
    const foreignRounds = []
    for (const roundNo of sortedUniqueInts(row.rounds)) {
      const sessions = byRound.get(roundNo)
      if (sessions === undefined || sessions.size === 0) continue
      if (!sessions.has(sessionId)) foreignRounds.push({ roundNo, sessions: [...sessions].sort() })
    }
    if (foreignRounds.length > 0) conflicts.push({ key: textOf(row.key), address: textOf(row.address), rounds: foreignRounds })
  }
  return { ok: true, conflicts }
}

/**
 * T-20261206-692：ack 刷新**按需**读取受影响 scope 的 full-A 持久轮索引（头索引）。
 *
 * 只在「受影响叶存在账本会话数 ≠ 1 的轮」时读该 scope 的 `_scope.full-A.md`（每 scope 一次；
 * 避免每次 ack 读 16MB 档）；读取失败 ⇒ 该 scope `[]`（不新增失败路径，历史轮保持可见 `?`）。
 *
 * @param {{workspace:string, mapping?:object, taskKeys?:string[], state?:object}} input
 * @returns {Record<string, object[]>} scopeId ⇒ headerRefs
 */
function ackHeaderRefsByScopeOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const mapping = isObject(i.mapping) ? i.mapping : emptyContextMapping()
  const byRound = ledgerSessionsByRoundOf(i.state)
  let rows = []
  try { rows = flattenContextTasks(mapping) } catch { rows = [] }
  const rowByKey = new Map(rows.map((row) => [row.key, row]))
  const wanted = new Set()
  for (const token of sortedUniqueStrings(i.taskKeys)) {
    const row = rowByKey.get(token)
      ?? (() => { try { const resolved = resolveContextTaskAddress(mapping, token); return resolved.ok === true ? resolved.row : undefined } catch { return undefined } })()
    if (!isObject(row)) continue
    const scopeId = textOf(row.scopeId)
    if (scopeId === '') continue
    for (const roundNo of sortedUniqueInts(row.rounds)) {
      const sessions = byRound.get(roundNo)
      if (sessions === undefined || sessions.size !== 1) { wanted.add(scopeId); break }
    }
  }
  const out = {}
  for (const scopeId of wanted) {
    let refs = []
    try {
      const index = readScopeFullContextIndexOf({ workspace, scopeId })
      if (index?.ok === true) refs = asArray(index.headerRefs)
    } catch { refs = [] }
    out[scopeId] = refs
  }
  return out
}

/**
 * T-20261206-692：ack 刷新的**同号轮冲突闸（按本批 ack 轮）**——替代 `sessionRoundConflictsOf`
 * 的「整叶历史轮」语义：只把 `ackedRounds ∩ row.rounds` 当 blocking 逐轮解析；历史轮解析失败只进
 * `unresolvedRounds`（可见、非阻塞）。
 *
 * 判据（纯计算，⛔ 写盘）：
 *  - `sessionId===''` / 无 taskKeys ⇒ 不检测（与旧函数同短路）；
 *  - **无 ackedRounds** ⇒ 回退旧整叶语义（直接调用/旧测试零变化）；
 *  - blocking 轮按 caller → item-target → pin → 账本唯一 → full-A 头索引 逐轮解析；
 *    **guard**：blocking 轮无本会话非空账本行 ⇒ ⛔ 静默采用其它会话（`callerMissing` 可见 + fail-loud）；
 *    仍多义 ⇒ conflict（带 `sessions`[账本集合] + `source` + `candidates`）。
 *  - 历史轮（非 blocking）解析失败 ⇒ `unresolvedRounds[{key,roundNo,status,candidates,source}]`。
 *
 * @param {{state?:object, mapping?:object, taskKeys?:string[], sessionId?:string, ackedRounds?:number[],
 *          pin?:Record<string,string>, headerRefsByScope?:Record<string,object[]>}} [input]
 * @returns {{ok:boolean, conflicts:object[], unresolvedRounds:object[]}}
 *   `conflicts[]={key, address, rounds:[{roundNo, sessions:string[], source:string, candidates:string[], callerMissing?:boolean}]}`
 */
export function ackRoundConflictsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = textOf(i.sessionId)
  const taskKeys = sortedUniqueStrings(i.taskKeys)
  if (sessionId === '' || taskKeys.length === 0) return { ok: true, conflicts: [], unresolvedRounds: [] }
  const ackedRounds = sortedUniqueInts(i.ackedRounds)
  // 无本批轮证据 ⇒ 旧整叶语义（f5-r3-09/10 保持绿）；⚠️ 该类冲突入队后重放仍按旧语义（不承诺自愈）。
  if (ackedRounds.length === 0) {
    return { ...sessionRoundConflictsOf({ state: i.state, mapping: i.mapping, taskKeys, sessionId }), unresolvedRounds: [] }
  }
  const mapping = isObject(i.mapping) ? i.mapping : emptyContextMapping()
  const byRound = ledgerSessionsByRoundOf(i.state)
  const attributionRows = asArray(isObject(i.state) && isObject(i.state.contextAttribution) ? i.state.contextAttribution.rounds : [])
  let rows = []
  try { rows = flattenContextTasks(mapping) } catch { rows = [] }
  const rowByKey = new Map(rows.map((row) => [row.key, row]))
  const pin = isObject(i.pin) ? i.pin : {}
  const headerByScope = isObject(i.headerRefsByScope) ? i.headerRefsByScope : {}
  const conflicts = []
  const unresolvedRounds = []
  for (const token of taskKeys) {
    const row = rowByKey.get(token)
      ?? (() => { try { const resolved = resolveContextTaskAddress(mapping, token); return resolved.ok === true ? resolved.row : undefined } catch { return undefined } })()
    if (!isObject(row)) continue
    const key = textOf(row.key)
    const scopeId = textOf(row.scopeId)
    const scopeItemKey = textOf(row.scopeItemKey)
    const headerRefs = asArray(headerByScope[scopeId])
    const blocking = new Set(sortedUniqueInts(row.rounds).filter((roundNo) => ackedRounds.includes(roundNo)))
    const bad = []
    for (const roundNo of sortedUniqueInts(row.rounds)) {
      const resolved = resolveRoundSessionForItemOf({
        roundNo,
        attributionRows,
        scopeId,
        scopeItemKey,
        key,
        sessionId,
        pin,
        callerFirst: true,
        fullHeaderRefs: headerRefs,
      })
      const sessions = [...(byRound.get(roundNo) ?? new Set())].sort()
      if (blocking.has(roundNo)) {
        if (resolved.status === 'ok' && resolved.sessionId === sessionId) continue
        // guard：本批 ack 轮必须由**本会话非空账本行**兜底；缺行 ⇒ ⛔ 静默串台（fail-loud + 可见原因）。
        const callerMissing = !sessions.includes(sessionId)
        const candidates = resolved.status === 'ambiguous'
          ? asArray(resolved.candidates)
          : (textOf(resolved.sessionId) === '' ? [] : [textOf(resolved.sessionId)])
        bad.push({
          roundNo,
          sessions,
          source: textOf(resolved.source) || 'ledger',
          candidates,
          ...(callerMissing ? { callerMissing: true } : {}),
        })
        continue
      }
      if (resolved.status !== 'ok' || textOf(resolved.sessionId) === '') {
        unresolvedRounds.push({
          key,
          roundNo,
          status: resolved.status === 'ambiguous' ? 'ambiguous' : 'unattributed',
          ...(asArray(resolved.candidates).length === 0 ? {} : { candidates: asArray(resolved.candidates) }),
          source: textOf(resolved.source) || 'ledger',
        })
      }
    }
    if (bad.length > 0) conflicts.push({ key, address: textOf(row.address), rounds: bad })
  }
  return { ok: true, conflicts, unresolvedRounds }
}

/** item md 里「已有 task-spec 正文段」判据（R4 工单 T-20261203-502）。 */
const ITEM_HAS_TASK_SPEC_BODY = (text) => String(text ?? '').includes(TASK_SPEC_ROUND_HEAD)

/** item md 里「已含验收」判据（`### [验收]`；`_scope.md` 聚合后为 `####`，按 3~4 个 `#` 认）。 */
const ITEM_HAS_ACCEPTANCE = /^#{3,4} \[验收\]/m

/**
 * 从 item md 提取**既有对话轮号**（`^# 轮 N`，N≠0；围栏内的示例文本不算）。
 * 用途：`forceBodyRefresh` 只补正文，**⛔ 新增/删除对话附录**（dialogueSha 必须逐 item 不变）。
 * @param {string} text
 * @returns {number[]}
 */
function existingDialogueRoundsOf(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const out = new Set()
  let fenceOpen = false
  for (const line of lines) {
    if (/^(?:```|~~~)/.test(line.trimStart())) { fenceOpen = !fenceOpen; continue }
    if (fenceOpen) continue
    const matched = /^# 轮 ([1-9]\d*)/.exec(line)
    if (matched !== null) out.add(Number(matched[1]))
  }
  return [...out].sort((a, b) => a - b)
}

/**
 * 正文补验收的候选计划（2026-12-03 / 工单 T-20261203-502 的 A/B 共用口径）。
 *
 * 只挑**同时满足**的 item：
 *  1. 已有 task-spec 正文段（`# 轮 0（task-spec，无轮次正文）`）；
 *  2. 缺 `### [验收]`；
 *  3. 来源文档 `scope.sourcePath` 能解析出验收原文（否则重渲染无收益 ⇒ 不动）。
 *
 * ⛔ 关键保护：**无 task-spec 正文段**的 A 档 item（如 `G4`）**绝不入选**——重渲染会把 A 档
 * 对话正文换成骨架（数据破坏）。已有完整正文（含 `[验收]`）同样不入选。
 *
 * 纯读（读 item md 判形态；⛔ 不写盘 / ⛔ 改 state / ⛔ 编造验收）。`taskKeys` 缺省/为空 ⇒ 全量活跃行
 * （回填用）；ack 路径传显式 `taskKeys`（只在该批变更内挑选）。
 *
 * @param {{workspace:string, mapping?:object, state?:object, taskKeys?:string[], deps?:object}} input
 * @returns {{ok:boolean, code?:string, message?:string, taskKeys:string[], taskSpecs:Record<string,object>,
 *   candidates:object[], skipped:object[], errors:object[]}}
 */
export function planTaskSpecBodyRefreshOf(input = {}) {
  const i = isObject(input) ? input : {}
  const out = { ok: true, taskKeys: [], taskSpecs: {}, candidates: [], skipped: [], errors: [] }
  const workspace = textOf(i.workspace)
  if (workspace === '') { out.ok = false; out.code = 'no-workspace'; out.message = '缺少 workspace'; return out }
  const state = isObject(i.state) ? i.state : null
  if (state === null) {
    out.ok = false
    out.code = 'context/state-unavailable'
    out.message = '正文补验收需要 state（scope items / sourcePath）；⛔ 猜'
    return out
  }
  const deps = isObject(i.deps) ? i.deps : {}
  const fs = fsOf(deps)
  const mapping = isObject(i.mapping) ? i.mapping : emptyContextMapping()
  let rows = []
  try { rows = flattenContextTasks(mapping) } catch { rows = [] }
  const requested = asArray(i.taskKeys).map((row) => textOf(row)).filter((row) => row !== '')
  let selected = rows.filter((row) => textOf(row.status) !== 'archived')
  if (requested.length > 0) {
    const byKey = new Map()
    for (const token of requested) {
      const resolved = resolveContextTaskAddress(mapping, token)
      if (resolved.ok === true && isObject(resolved.row)) byKey.set(textOf(resolved.row.key), resolved.row)
      else out.errors.push({ code: 'context/task-key-not-found', key: token, message: `taskKeys 过滤项无法解析：${token}` })
    }
    selected = [...byKey.values()]
  }
  const scopes = normalizeScopes(state)
  for (const row of selected) {
    const key = textOf(row.key)
    const scopeId = textOf(row.scopeId)
    const itemKey = textOf(row.scopeItemKey)
    const skip = (code, message = '') => out.skipped.push({ key, code, ...(message === '' ? {} : { message }) })
    if (scopeId === '' || itemKey === '') { skip('context/scope-item-missing', '映射行缺 scopeId/scopeItemKey'); continue }
    const scope = findScopeById(scopes, scopeId)
    if (scope === undefined) { skip('scope/not-found', `scope ${scopeId} 不存在`); continue }
    if (scope.archived === true) { skip('scope/archived', `scope ${scopeId} 已归档`); continue }
    const item = asArray(scope.items).find((entry) => isObject(entry) && textOf(entry.key) === itemKey)
    if (item === undefined) { skip('scope/item-not-found', `scope ${scopeId} 无 item ${itemKey}`); continue }
    if (item.excluded === true) { skip('item-excluded', `item ${itemKey} 已软删`); continue }
    const absPath = refreshFilePathOf(workspace, row, 'a')
    let text = ''
    try {
      if (fs.existsSync(absPath) !== true) { skip('file-missing', displayPathOf(workspace, absPath)); continue }
      text = String(fs.readFile(absPath))
    } catch (error) {
      skip('context/read-failed', `${displayPathOf(workspace, absPath)}：${errorMessageOf(error)}`)
      continue
    }
    // ① 无 task-spec 正文段（G4 形态）⇒ 绝对不动（重渲染会把 A 档对话正文换成骨架）。
    if (ITEM_HAS_TASK_SPEC_BODY(text) !== true) { skip('no-task-spec-body', '无 task-spec 正文段 ⇒ ⛔ 不重渲染（防 A 档正文破坏）'); continue }
    // ② 已有完整正文（含验收）⇒ 不动。
    if (ITEM_HAS_ACCEPTANCE.test(text)) { skip('already-has-acceptance', '已含 `### [验收]` ⇒ 不动'); continue }
    // ③ 验收原文可解析才重渲染（解析不到 ⇒ 重渲染无收益，⛔ 造字）。
    const spec = taskSpecOfItem({
      item,
      leaf: row,
      scope,
      parseSourceItemSections: ({ sourcePath, itemKey: requestedKey, itemKeys }) => parseScopeSourceItemSectionsFromFileOf({ workspace, sourcePath, itemKey: requestedKey, itemKeys }),
    })
    if (textOf(spec.acceptance).trim() === '' && asArray(spec.verbatim).length === 0) {
      skip('no-acceptance-source', `scope.sourcePath 未解析出验收原文（${textOf(scope.sourcePath) || 'sourcePath 为空'}）⇒ 不动`)
      continue
    }
    out.taskKeys.push(key)
    out.taskSpecs[key] = spec
    out.candidates.push({
      key,
      address: `${scopeId}/${itemKey}`,
      path: displayPathOf(workspace, absPath),
      preSha256: sha256Of(text),
      preBytes: Buffer.byteLength(text, 'utf8'),
      acceptanceChars: textOf(spec.acceptance).length,
      verbatimBlocks: asArray(spec.verbatim).length,
      // 只补正文：refresh 时把渲染轮次限制为**本文件既有对话轮**（⛔ 新增附录 ⇒ dialogueSha 必须不变）。
      dialogueRounds: existingDialogueRoundsOf(text),
    })
  }
  if (out.errors.length > 0) {
    out.ok = false
    out.code = 'context/body-refresh-plan-incomplete'
    out.message = `候选计划有 ${out.errors.length} 条解析失败`
  }
  return out
}

/**
 * ack 后 item 级刷新命中的 key ⇒ 受影响 scopeId（T-20261205-636）。
 *
 * 现盘 `changedKeys` = mapping 叶 key（`refreshContextTasks` 返回 `row.key`；新生成叶=树地址
 * `S-…/<itemKey>`，旧 key 如 `F5` 无 scope 前缀）。口径：只认 `S-…` 前缀 + state 里 scope
 * 存在且未归档；旧 key / archived ⇒ 不进 scope 级刷新（⛔ 猜归属）。
 *
 * @param {string[]} changedKeys
 * @param {object|undefined} state
 * @returns {string[]} 去重升序 scopeId
 */
function scopeIdsForAckRefreshOf(changedKeys, state) {
  const scopes = normalizeScopes(state)
  const scopeIds = []
  for (const key of asArray(changedKeys)) {
    const prefix = textOf(key).split('/')[0]
    if (!/^S-[A-Za-z0-9]+$/.test(prefix)) continue
    const scope = findScopeById(scopes, prefix)
    if (scope === undefined || scope.archived === true) continue
    scopeIds.push(prefix)
  }
  return sortedUniqueStrings(scopeIds)
}

/**
 * ack 后增量刷新（ring-plan §R3.2-1/2/3；由 index 装配注入 `context-attribution` tool handler，同异步链 await）。
 *
 * - 只刷 `taskKeys`（= ack 时 mapping rounds 实际变化的 task；旧轮保留由整文件重渲染保证）；
 * - Q7：先做跨会话冲突检测（fail-loud，不重写）；`refreshContextTasks({strictRounds:true})` 缺轮不重写；
 * - 失败 fail-soft：**永不抛**、ack 结果不变；返回 `ok:false` + `errors`，并登记内存重试队列（trace 可见）；
 * - 渲染 header 带 `sessionId`（Q7），`(sessionId,roundNo)` 幂等由确定性渲染保证。
 *
 * @param {{workspace:string, sessionId?:string, taskKeys?:string[], rounds?:object[], events?:object[], state?:object,
 *          deps?:object, trigger?:string, forceBodyRefresh?:boolean}} input
 *   `forceBodyRefresh:true` ⇒ 仅对「有 task-spec 正文段但缺 `### [验收]`、且来源文档可解析」的 item 重渲染正文
 *   （默认关；完整正文/无正文段 A 档不动，见 `planTaskSpecBodyRefreshOf`）。
 * @returns {Promise<{ok:boolean, code?:string, message?:string, trigger:string, changedKeys:string[],
 *   files:object[], errors:object[], conflicts:object[], skipped:boolean, durationMs:number,
 *   scopeRefresh?:{ok:boolean, regenerated:object[], skipped:object[], errors:object[]}}>}
 */
export async function refreshContextAfterAck(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const sessionId = textOf(i.sessionId)
  const taskKeys = sortedUniqueStrings(i.taskKeys)
  const ackedRounds = sortedUniqueInts(i.ackedRounds)
  const deps = isObject(i.deps) ? i.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const trigger = textOf(i.trigger) || 'ack'
  const tier = i.tier === 'full' ? 'full' : (i.tier === 'a' ? 'a' : '')
  const out = { ok: false, code: '', trigger, changedKeys: [], files: [], errors: [], conflicts: [], unresolvedRounds: [], skipped: false, durationMs: 0 }
  if (workspace === '') { out.code = 'no-workspace'; return out }
  if (taskKeys.length === 0) { out.ok = true; out.code = 'context/no-changed-tasks'; out.skipped = true; return out }
  const startedAt = Date.now()
  try {
    let mapping
    try {
      const loaded = loadContextMapping(workspace, deps)
      if (loaded?.ok !== true) {
        out.code = textOf(loaded?.code) || 'context/mapping-unreadable'
        out.message = `映射表读取失败：${textOf(loaded?.path)}`
        rememberPendingAckRefresh(workspace, sessionId, taskKeys, ackedRounds)
        try { trace(`context-autogen: ack refresh skipped (mapping-unreadable) workspace=${workspace} tasks=${taskKeys.join(',')}`) } catch { /* fail-soft */ }
        out.durationMs = Date.now() - startedAt
        return out
      }
      mapping = loaded.mapping
    } catch (error) {
      out.code = 'context/mapping-unreadable'
      out.message = errorMessageOf(error)
      rememberPendingAckRefresh(workspace, sessionId, taskKeys, ackedRounds)
      out.durationMs = Date.now() - startedAt
      return out
    }
    let state = isObject(i.state) ? i.state : undefined
    if (!isObject(state) && typeof deps.readState === 'function') {
      // 早期版本 / v1 兼容退役 R2：schema 闸错误上抛（⛔ 吞成 undefined ⇒ 归因基线静默降级）。
      try {
        state = await deps.readState(workspace)
      } catch (error) {
        if (isSchemaGateErrorOf(error)) throw error
        state = undefined
      }
    }
    // T-20261206-692：闸收窄到**本批 ack 轮**（`ackedRounds ∩ row.rounds`）；历史轮只做可见
    // `unresolvedRounds`（非阻塞）。full-A 持久头索引按需读（仅账本会话数 ≠ 1 的受影响 scope）。
    let sessionPin = {}
    try { sessionPin = loadSessionPinOf(workspace) } catch { sessionPin = {} }
    const headerRefsByScope = ackHeaderRefsByScopeOf({ workspace, mapping, taskKeys, state })
    const conflictCheck = ackRoundConflictsOf({ state, mapping, taskKeys, sessionId, ackedRounds, pin: sessionPin, headerRefsByScope })
    out.unresolvedRounds = conflictCheck.unresolvedRounds
    if (conflictCheck.conflicts.length > 0) {
      out.code = 'context/session-round-conflict'
      out.conflicts = conflictCheck.conflicts
      out.skipped = true
      out.message = `跨会话同号轮冲突（本批 ack 轮无法唯一归属）：${conflictCheck.conflicts.map((row) => `${row.key}(${row.rounds.map((item) => `R${item.roundNo}${item.callerMissing === true ? ' 无调用方账本行' : ''}`).join('/')})`).join('、')} ⇒ ⛔ 不重写，交秘书人工处理（mapping schema 不动）`
      rememberPendingAckRefresh(workspace, sessionId, taskKeys, ackedRounds)
      try { trace(`context-autogen: ack refresh fail-loud (session-round-conflict) session=${sessionId} ${out.message}`) } catch { /* fail-soft */ }
      out.durationMs = Date.now() - startedAt
      return out
    }
    // 2026-12-03 R4（工单 T-20261203-502）：**显式开关**的正文补验收通道（默认关 ⇒ 既有 ack 流量逐字不变）。
    // 开关开 ⇒ 只在「有 task-spec 正文段但缺 `### [验收]`、且来源文档可解析」的 item 上重渲染；
    // 完整正文（含验收）/ 无正文段 A 档（如 G4）**不进入 refresh**（⛔ 数据破坏）。
    const forceBodyRefresh = i.forceBodyRefresh === true
    let refreshTaskKeys = taskKeys
    let bodyRefreshSpecs = null
    let bodyRefreshPlan = null
    if (forceBodyRefresh) {
      bodyRefreshPlan = planTaskSpecBodyRefreshOf({ workspace, mapping, state, taskKeys, deps })
      out.bodyRefresh = {
        enabled: true,
        ok: bodyRefreshPlan.ok === true,
        candidates: asArray(bodyRefreshPlan.candidates).map((row) => ({ ...row })),
        skipped: asArray(bodyRefreshPlan.skipped).map((row) => ({ ...row })),
        errors: asArray(bodyRefreshPlan.errors).map((row) => ({ ...row })),
      }
      if (bodyRefreshPlan.ok !== true) {
        out.code = textOf(bodyRefreshPlan.code) || 'context/body-refresh-plan-failed'
        out.message = textOf(bodyRefreshPlan.message) || '正文补验收候选计划失败'
        out.durationMs = Date.now() - startedAt
        try { trace(`context-autogen: ack body-refresh plan failed session=${sessionId} code=${out.code}`) } catch { /* fail-soft */ }
        return out
      }
      refreshTaskKeys = bodyRefreshPlan.taskKeys
      bodyRefreshSpecs = bodyRefreshPlan.taskSpecs
      if (refreshTaskKeys.length === 0) {
        out.ok = true
        out.code = 'context/no-body-refresh-candidates'
        out.skipped = true
        out.durationMs = Date.now() - startedAt
        try { trace(`context-autogen: ack body-refresh no candidates session=${sessionId} tasks=${taskKeys.length}`) } catch { /* fail-soft */ }
        return out
      }
    }
    const refreshed = await refreshContextTasks({
      workspace,
      mapping,
      taskKeys: refreshTaskKeys,
      sessionId,
      strictRounds: true,
      // 环A（T-20261206-682）：生产 ack 路径改 item md 为**区间引用**（零会话日志依赖）；
      // 账本行只在当轮 ack 后提供 `(sessionId,roundNo,seq)`（随后持久化进 item md 与 full-A 头）。
      // `forceBodyRefresh`（正文补验收，2026-12-03 R4）保持旧整轮渲染：该通道承诺 dialogueSha 零破坏。
      intervalRefs: forceBodyRefresh !== true,
      // T-20261206-692：区间引用渲染接 full-A 头索引兜底（历史轮 `?` ⇒ 可解析；⛔ 传 callerFirst，历史轮仍 targets-first）。
      fullHeaderRefsByScope: headerRefsByScope,
      ...(isObject(state) && isObject(state.contextAttribution) ? { attributionRows: asArray(state.contextAttribution.rounds) } : {}),
      ...(forceBodyRefresh ? {
        taskSpecs: bodyRefreshSpecs,
        preserveDialogue: true,
        existingRoundsByTask: Object.fromEntries(asArray(bodyRefreshPlan.candidates).map((row) => [textOf(row.key), asArray(row.dialogueRounds)])),
      } : {}),
      ...(tier === '' ? {} : { tier }),
      ...(Array.isArray(i.rounds) ? { rounds: i.rounds } : {}),
      ...(Array.isArray(i.events) ? { events: i.events } : {}),
      deps,
    })
    out.durationMs = Date.now() - startedAt
    out.tier = textOf(refreshed?.tier)
    out.changedKeys = asArray(refreshed?.changedKeys).map((key) => textOf(key)).filter((key) => key !== '')
    out.files = asArray(refreshed?.files)
    out.errors = asArray(refreshed?.errors)
    // 只增字段：历史轮未解析（可见、非阻塞）回填给调用方/trace。
    if (Array.isArray(refreshed?.unresolvedRounds)) out.unresolvedRounds = asArray(refreshed.unresolvedRounds)
    if (refreshed?.ok === true && out.errors.length === 0) {
      out.ok = true
      clearPendingAckRefresh(workspace, sessionId, taskKeys)
      // T-20261205-636：ack 后 item 级 A 档刷新成功 ⇒ 同一异步链重生成受影响 scope 的 `_scope.md` 聚合。
      // 复用唯一生产通道 `refreshScopeContextsAfterScopeChange`（手写拒覆盖 / 单账户 / 1s 去重原样）；
      // 失败只回填 `scopeRefresh`（fail-soft，⛔ 不改 out.ok / ack 结果；⛔ 第二套聚合）。
      const scopeIds = scopeIdsForAckRefreshOf(out.changedKeys, state)
      if (scopeIds.length > 0) {
        try {
          const scopeRefresh = await refreshScopeContextsAfterScopeChange({ workspace, scopeIds, deps, state })
          out.scopeRefresh = {
            ok: scopeRefresh?.ok === true,
            regenerated: asArray(scopeRefresh?.regenerated),
            skipped: asArray(scopeRefresh?.skipped),
            errors: asArray(scopeRefresh?.errors),
          }
        } catch (error) {
          out.scopeRefresh = { ok: false, regenerated: [], skipped: [], errors: [{ code: 'scope/ctx-refresh-threw', message: errorMessageOf(error) }] }
          try { trace(`context-autogen: ack scope refresh threw: ${errorMessageOf(error)}`) } catch { /* fail-soft */ }
        }
      }
      try { trace(`context-autogen: ack refresh ok trigger=${trigger} session=${sessionId} changed=${out.changedKeys.length} files=${out.files.length} ${out.durationMs}ms`) } catch { /* fail-soft */ }
      return out
    }
    out.code = textOf(refreshed?.code) || 'context/refresh-incomplete'
    out.message = textOf(refreshed?.message) || `刷新未完成：errors=${out.errors.length}`
    rememberPendingAckRefresh(workspace, sessionId, taskKeys, ackedRounds)
    try { trace(`context-autogen: ack refresh fail-soft trigger=${trigger} session=${sessionId} code=${out.code} errors=${out.errors.length} ${out.durationMs}ms`) } catch { /* fail-soft */ }
    return out
  } catch (error) {
    // 早期版本 / v1 兼容退役 R2：schema 闸错误保留原 code + 迁移指北（⛔ 掩盖成 refresh-failed）。
    if (isSchemaGateErrorOf(error)) {
      out.durationMs = Date.now() - startedAt
      return applySchemaBlockedTo(out, error)
    }
    out.ok = false
    out.code = 'context/refresh-failed'
    out.message = errorMessageOf(error)
    out.durationMs = Date.now() - startedAt
    rememberPendingAckRefresh(workspace, sessionId, taskKeys, ackedRounds)
    try { trace(`context-autogen: ack refresh threw: ${out.message}`) } catch { /* fail-soft */ }
    return out
  }
}

/**
 * 巡检重试：重放 ack 刷新失败队列（watchdog 既有巡检锚点调用；每轮 ≤budget；⛔ 新 timer/state 键）。
 *
 * @param {{workspace:string, deps?:object, budget?:number, refreshFn?:(input:object)=>Promise<object>}} [input]
 * @returns {Promise<{ok:boolean, retried:number, failed:number, errors:object[]}>}
 */
export async function retryPendingAckRefreshes(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const deps = isObject(i.deps) ? i.deps : {}
  const budget = Number.isInteger(i.budget) && i.budget > 0 ? Math.min(i.budget, ACK_REFRESH_RETRY_MAX / 2) : 2
  const refreshFn = typeof i.refreshFn === 'function' ? i.refreshFn : refreshContextAfterAck
  const out = { ok: true, retried: 0, failed: 0, errors: [] }
  if (workspace === '') return out
  const entries = [...pendingAckRefreshes.entries()]
    .filter(([, entry]) => entry.workspace === workspace)
    .slice(0, budget)
  for (const [signature, entry] of entries) {
    out.retried += 1
    let result
    try {
      result = await refreshFn({
        workspace,
        sessionId: entry.sessionId,
        taskKeys: entry.taskKeys,
        // T-20261206-692：透传本批 ack 轮（⚠️ 旧 entry 无该字段 ⇒ 不传，重放保留旧整叶语义）。
        ...(Array.isArray(entry.ackedRounds) && entry.ackedRounds.length > 0 ? { ackedRounds: entry.ackedRounds } : {}),
        deps,
        trigger: 'retry',
      })
    } catch (error) {
      result = { ok: false, code: 'context/refresh-threw', message: errorMessageOf(error) }
    }
    if (result?.ok === true) {
      pendingAckRefreshes.delete(signature)
    } else {
      out.failed += 1
      out.errors.push({ key: signature, code: textOf(result?.code) || 'context/refresh-incomplete', message: textOf(result?.message) })
      entry.failedAt = Date.now()
    }
  }
  if (out.retried > 0 && typeof deps.trace === 'function') {
    try { deps.trace(`context-autogen: ack refresh retry workspace=${workspace} retried=${out.retried} failed=${out.failed}`) } catch { /* fail-soft */ }
  }
  return out
}

export const CONTEXT_AUTOGEN_INTERNALS = Object.freeze({
  asArray,
  sortedUniqueInts,
  exportPathKeyOf,
  safePathComponentOf,
  fsOf,
  writeTextAtomic,
  mergeExportRows,
  // 早期版本 F5 R2：修复通道内存冷却（诊断/测试；⛔ 不写 state）。
  repairCooldowns: repairCooldown,
  F5_REPAIR_BUDGET_DEFAULT,
  F5_REPAIR_COOLDOWN_MS_DEFAULT,
  // 早期版本 F5 R3：ack 刷新失败重试队列（诊断/测试；进程内存，⛔ 不写 state/settings）。
  pendingAckRefreshes,
  ACK_REFRESH_RETRY_MAX,
  sessionRoundConflictsOf,
  // T-20261206-692：按本批 ack 轮的冲突闸（纯函数；测试/诊断用）。
  ackRoundConflictsOf,
})

