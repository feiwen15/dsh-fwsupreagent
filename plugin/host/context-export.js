/**
 * context-export.js — 早期版本 D2-R2（P3）上下文档案导出器 + 映射表 + 入 scope 归属 + 里程碑清理
 *
 * 归属：早期批 / 链第 2 环。
 * 口径来源（逐字/裁定见 `早期证据目录`、`早期证据目录` Q18 追加 1–11 / Q26 追加、
 * `内部文档` §八 + 长期口径）：
 *
 *  ① **导出器**：多帧 zstd（复用 `parent-catalog-retire.js#splitZstdFrames/probeZstdCapability` +
 *     `lead-session.js#readSessionLogHeader` 会话日志定位）→ 事件 → turn → round（**只按真实用户消息切轮**：
 *     `source.kind==='user'`；注入/子代理不切轮；无用户消息 turn 继承上一 round）→ **全量信息整轮**
 *     （用户逐字/助手思考与回复全文/子代理消息与完成通知/插件注入/time·runtime-context/schedule/
 *      skill-catalog/agent-instructions/compaction 摘要/system/job 通知/agent-inbox/工具调用（名+入参前 4000 字符）/
 * 工具结果（仅 marker: seq/bytes，原文按 seq 回捞）；不摘要不截断）→ A 档 md + `_manifest.json`。
 * 默认只产 A 档；全量档（内联工具结果 payload）按需（`tier:'full'`，受 `fullTierMaxBytesPerFile` 上限）。
 *  ② **映射表** `${SUPERAGENT_DIR}/context-tasks.json`：rounds→task/chain→files→状态 active/done/archived；
 *     **人工指派可维护**（新任务＝加映射重跑，⛔ 非自动语义分类）；本文件同时承载导出/注入/清理配置
 *     （阈值/上限放这里，⛔ 不新增 settings 键——Q21 键数 25 口径）。
 *  ③ **入 scope 归属判断**：机械候选（**唯一链号** + **精确路径/任务键**；⛔ 目录前缀模糊）＋ lead 入 scope 时
 * 二次判断（映射表 `leadRounds` / CLI `assign`）合并，生成带归属标注的 A 档。
 *  ④ **用时注入**：任务卡按 contextRefs 注入（小文件全文注入、大文件指针+强制读）——
 * 实现在 `context-refs.js#buildPreWorkContextSection`（本模块提供 `inlineInjectionOptionsOf` 配置读取）。
 *  ⑤ **里程碑清理**：任务/链/scope 完成 ⇒ 按映射把该任务全部相关上下文（A 档/全量档/相关 rounds/
 * 会话内可归属块标注）归档/删除 + manifest 审计，⛔ 留半截（文件不齐 ⇒ fail-loud 不执行）；
 * 与 W 环统一保留期衔接：**归档到 SUPERAGENT_ARCHIVE_DIR（workspace-root 单一来源）**（由 W 环 30 天真删口径统一回收）**；
 *     M 压缩按链全切仍在既有里程碑管道（本模块只补「按任务映射精确识别 + 外置档案生命周期」；
 * 无归属 rounds 永不进清理清单，仍按 3 轮/3h 时间地板）。
 *  ⑥ **默认只产 A 档、不复制会话原文、总盘有界**（`config.maxTotalBytes` 可配；超限 fail-loud，不静默截断）。
 *
 * 边界：本模块不新增工具/事件 kind/settings 键；审计事件复用既有 `artifact/retention`（face=context-export）；
 * 清理默认 **dryRun**（`config.cleanup.mode='apply'` 才真归档），供装后 lead 先 dryRun 再 apply。
 *
 * 早期版本 B1（工单  / scope item B1）
 *
 * **上下文一级归属改 scope** —— 映射表 v2 = `scopes`（一级）→ `chains`（二级）→ `tickets`/叶子（三级）；
 * `tasks` 保留为**旧 task key 兼容寻址层**（v1 行形状镜像）；无 scopeId 旧键进 `legacy` 区（rounds/files 0 丢）；
 * 导出/映射/清理(dryRun+apply)/manifest 全按 **scope 一级遍历**（`flattenContextTasks` 单一来源）；
 * scope 归档 ⇒ 该 scope 下全部任务上下文清理（既有 `scopeArchived` 里程碑接线不变，过滤按树归属）。
 * 压缩 provenance 主键**不变**（仍是 chainId；本模块只改归属/寻址/清理，⛔ 不碰压缩管道）。
 *
 * 修复（早期版本 chainB-r2 / 工单  / scope item C2·q70）：`planContextCleanup` 过滤
 * mapping.status=archived 的任务——已归档任务的文件已由前次 apply 移走后，后续里程碑重复触发不再刷
 * `context/cleanup-incomplete` 噪声（不移动不删除、不改映射 schema）；**非 archived 的已完成任务缺文件仍
 * fail-loud**（⛔ 吞真异常）。
 */
import { createHash, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from 'node:path'

import { probeZstdCapability, sha256Of, splitZstdFrames } from './context-log-codec.js'
import { readSessionLogHeader } from './lead-session.js'
import { normalizeRefText } from './context-refs.js'
import { SUPERAGENT_ARCHIVE_DIR, SUPERAGENT_DIR } from './workspace-root.js'
// R2（T-20261205-654）：终态判定单一来源（删除本模块第二份 done/stopped/failed 字面量）。
import { fromChainStatus, fromTicketStatus, TERMINAL_STATUSES } from './status-normalize.js'

// ---------------------------------------------------------------------------
// 常量 / 默认配置
// ---------------------------------------------------------------------------

/**
 * 映射表 schema 版本（**单一来源常量**；早期版本 B1 起 v2 = scope 一级树）。
 * v1 → v2 读时归一（`normalizeContextMapping`）、写回 v2（`serializeContextMapping`）；
 * 运行态迁移唯一代码路径 = `migrateContextMappingFile`（备份+sha+回读校验）。
 */
export const CONTEXT_MAPPING_VERSION = 2
/** 导出目录（工作区内相对；根为 `workspace-root.js#SUPERAGENT_DIR` 单一来源 ⇒ ⛔ 不硬编码根字面量）。 */
export const CONTEXT_DIR_REL = `${SUPERAGENT_DIR}/context`
/** 映射表（工作区内相对，固定不随 taskContextRoot 漂移，便于人工维护与审计）。 */
export const CONTEXT_MAPPING_REL = `${SUPERAGENT_DIR}/context-tasks.json`
/** 导出 manifest 文件名（导出目录内）。 */
export const CONTEXT_MANIFEST_NAME = '_manifest.json'
/** 清理审计 manifest 文件名（归档目录内每次里程碑一份）。 */
export const CONTEXT_CLEANUP_MANIFEST_NAME = 'manifest.json'
/** 任务状态（active=仍在用；done=任务完成待清理；archived=已归档到保留期）。 */
export const CONTEXT_TASK_STATUSES = Object.freeze(['active', 'done', 'archived'])
/** A 档 / 全量档。 */
export const CONTEXT_TIERS = Object.freeze(['a', 'full'])
/** 轮次切分口径（与 Q26 追加一致）：只有真实用户消息切轮。 */
export const CONTEXT_ROUND_SOURCE_KIND = 'user'
/** 真实用户消息前缀黑名单（防御旧注入形态；当前 source.kind 已是权威判据）。 */
export const CONTEXT_INJECTION_PREFIXES = Object.freeze(['[代码自动注入]', '<system-reminder>', '[fw supreagent'])
/** 工具入参保留字符数（Q26 追加：「工具调用（名+入参前 4000 字符）」）。 */
export const CONTEXT_TOOL_INPUT_MAX_CHARS = 4000
/** 其它信息事件 JSON 保留字符数（与 早期版本临时版同口径）。 */
export const CONTEXT_INFO_JSON_MAX_CHARS = 4000
/** 其它事件 JSON 保留字符数。 */
export const CONTEXT_OTHER_EVENT_MAX_CHARS = 2000
/** 单次全量档内联工具结果 payload 上限（每文件；超限如实截断并标注）。 */
export const CONTEXT_FULL_TIER_MAX_BYTES_PER_FILE = 16 * 1024 * 1024

/** 默认配置（全部放映射表 `config`；⛔ 不新增 settings 键）。 */
export const CONTEXT_EXPORT_DEFAULTS = Object.freeze({
  tier: 'a',
  /** 小文件全文注入阈值（单文件字节）——任务卡注入用。 */
  inlineMaxBytes: 32 * 1024,
  /** 小文件全文注入合计阈值（单卡字节；超出部分回落「指针+强制读」）。 */
  inlineTotalMaxBytes: 128 * 1024,
  /** 单任务最多 rounds（防映射失控）。 */
  maxRoundsPerTask: 5000,
  /** 最多任务数。 */
  maxTasks: 200,
  /** 导出总盘上限（全部产出文件合计字节；默认 64MB；超限 fail-loud）。 */
  maxTotalBytes: 64 * 1024 * 1024,
  /** 全量档单文件内联工具结果上限。 */
  fullTierMaxBytesPerFile: CONTEXT_FULL_TIER_MAX_BYTES_PER_FILE,
  /** 里程碑清理：mode=dry-run|apply（默认 dry-run，装后 lead 先 dryRun 再 apply）；enabled 只表示「钩子是否运行计划」。 */
  cleanup: Object.freeze({ enabled: true, mode: 'dry-run', retentionDays: 30 }),
})

const INFO_JSON_TYPES = new Set([
  'compaction/summary', 'system/message', 'job/settled', 'job/registered', 'agent/inbox/spliced',
  'request/header', 'session-log-deepseek/delivery-accepted', 'compact-checkpoint',
])
/** 这些事件只记 type+seq（无信息价值或纯渲染内部事件）。 */
const SKIP_EVENT_TYPES = new Set(['turn/start', 'step/start', 'step/end', 'turn/end', 'workspace/changes', 'subagent/catalog'])
const CHAIN_ID_RE = /\bC-\d{8}-\d{3}\b/g
const TASK_FILE_KEY_RE = /(?:^|[/\\])(T-[A-Za-z0-9_.-]+\.md)$/

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const asArray = (value) => (Array.isArray(value) ? value : [])
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const clip = (text, max) => {
  const raw = typeof text === 'string' ? text : JSON.stringify(text ?? null)
  if (raw === undefined || raw === null) return ''
  return raw.length > max ? `${raw.slice(0, max)}…[截断，原长 ${raw.length}]` : raw
}
const pathKey = (value) => {
  const text = normalizeRefText(value)
  return process.platform === 'win32' ? text.toLowerCase() : text
}
const sortedUniqueInts = (rows) => [...new Set(asArray(rows).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
const displayPathOf = (workspace, file) => {
  try {
    const rel = normalizeRefText(relative(workspace, file))
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return normalizeRefText(file)
    return rel.split(sep).join('/')
  } catch {
    return normalizeRefText(file)
  }
}

// ---------------------------------------------------------------------------
// 配置 / 映射表
// ---------------------------------------------------------------------------

/**
 * 归一配置（缺省合并默认；非法值回落默认，⛔ 不抛）。
 * @param {unknown} raw
 * @returns {object}
 */
export function normalizeContextConfig(raw) {
  const source = isObject(raw) ? raw : {}
  const numberOr = (value, fallback, min, max) => {
    const n = Number(value)
    if (!Number.isFinite(n) || n < min || n > max) return fallback
    return Math.floor(n)
  }
  const cleanup = isObject(source.cleanup) ? source.cleanup : {}
  const mode = cleanup.mode === 'apply' ? 'apply' : 'dry-run'
  const tier = CONTEXT_TIERS.includes(source.tier) ? source.tier : CONTEXT_EXPORT_DEFAULTS.tier
  return {
    tier,
    inlineMaxBytes: numberOr(source.inlineMaxBytes, CONTEXT_EXPORT_DEFAULTS.inlineMaxBytes, 0, 8 * 1024 * 1024),
    inlineTotalMaxBytes: numberOr(source.inlineTotalMaxBytes, CONTEXT_EXPORT_DEFAULTS.inlineTotalMaxBytes, 0, 64 * 1024 * 1024),
    maxRoundsPerTask: numberOr(source.maxRoundsPerTask, CONTEXT_EXPORT_DEFAULTS.maxRoundsPerTask, 1, 100000),
    maxTasks: numberOr(source.maxTasks, CONTEXT_EXPORT_DEFAULTS.maxTasks, 1, 5000),
    maxTotalBytes: numberOr(source.maxTotalBytes, CONTEXT_EXPORT_DEFAULTS.maxTotalBytes, 1024, 4 * 1024 * 1024 * 1024),
    fullTierMaxBytesPerFile: numberOr(source.fullTierMaxBytesPerFile, CONTEXT_EXPORT_DEFAULTS.fullTierMaxBytesPerFile, 1024, 512 * 1024 * 1024),
    cleanup: {
      enabled: cleanup.enabled !== false,
      mode,
      retentionDays: numberOr(cleanup.retentionDays, CONTEXT_EXPORT_DEFAULTS.cleanup.retentionDays, 1, 3650),
    },
  }
}

// ---------------------------------------------------------------------------
// 早期版本 B1（工单  / scope item B1）：
// **上下文一级归属 = scope** —— v2 映射树 `scopes`（一级）→ `chains`（二级）→ `tickets`/叶子（三级）。
//   - 权威结构 = `scopes` 树；`tasks` = **旧 task key 兼容寻址层**（v1 行形状全量镜像：
// 旧读者/旧 key ack/旧测试继续可用，⛔ 不是第二套语义）；`legacy` = 无法归属 scope 的旧键
//     （无 scopeId；rounds/files 0 丢、可寻址/可清理，但不进 scope 一级遍历）。
//   - 压缩 provenance 主键不变（仍是 chainId；本树只改**归属/寻址/清理**，⛔ 不碰压缩管道）。
//   - version bump 单一来源 = `CONTEXT_MAPPING_VERSION`；v1 读时归一、写回 v2；序列化确定性（重跑字节一致）。
// ---------------------------------------------------------------------------

/** 空映射表（v2；纯函数）。 */
export function emptyContextMapping() {
  return {
    version: CONTEXT_MAPPING_VERSION,
    config: normalizeContextConfig({}),
    scopes: {},
    legacy: { tasks: {} },
    tasks: {},
  }
}

/** 稳定对象排序（键升序；保证序列化/内存投影确定性）。 */
function sortedObjectOf(map) {
  const out = {}
  for (const key of Object.keys(map).sort((a, b) => a.localeCompare(b))) out[key] = map[key]
  return out
}

/** 归一文件指针数组（人工 `files` / 导出器 `exports` 共用；与 v1 同口径）。 */
function normalizeMappingFileRows(raw) {
  return asArray(raw)
    .map((file) => {
      if (typeof file === 'string') return { path: normalizeRefText(file), tier: 'a' }
      if (!isObject(file)) return null
      const path = normalizeRefText(file.path)
      if (path === '') return null
      return {
        path,
        tier: CONTEXT_TIERS.includes(file.tier) ? file.tier : 'a',
        ...(Number.isFinite(file.bytes) && file.bytes >= 0 ? { bytes: Math.floor(file.bytes) } : {}),
        ...(typeof file.sha256 === 'string' && file.sha256 !== '' ? { sha256: file.sha256 } : {}),
      }
    })
    .filter((file) => file !== null)
}

/** 归一任务叶子内容（⛔ 不含结构归属字段 scopeId/chainId/ticketId；结构由树祖先/兼容层提供）。 */
function normalizeTaskLeafOf(raw, fallbackKey = '') {
  const source = isObject(raw) ? raw : {}
  const key = textOf(source.key) || textOf(fallbackKey)
  const rounds = sortedUniqueInts(source.rounds)
  const leadRounds = sortedUniqueInts(source.leadRounds)
  const files = normalizeMappingFileRows(source.files)
  const exportsList = normalizeMappingFileRows(source.exports)
  return {
    key,
    desc: textOf(source.desc),
    ...(textOf(source.scopeItemKey) !== '' ? { scopeItemKey: textOf(source.scopeItemKey) } : {}),
    rounds,
    ...(leadRounds.length > 0 ? { leadRounds } : {}),
    files,
    ...(exportsList.length > 0 ? { exports: exportsList } : {}),
    status: CONTEXT_TASK_STATUSES.includes(source.status) ? source.status : 'active',
    ...(textOf(source.notes) !== '' ? { notes: textOf(source.notes) } : {}),
    ...(isObject(source.attribution) ? { attribution: clone(source.attribution) } : {}),
    ...(textOf(source.archivedDir) !== '' ? { archivedDir: textOf(source.archivedDir) } : {}),
    ...(textOf(source.archiveManifest) !== '' ? { archiveManifest: textOf(source.archiveManifest) } : {}),
    ...(textOf(source.ticketId) !== '' ? { ticketId: textOf(source.ticketId) } : {}),
  }
}

/** 结构归属（v2 树按祖先补全；兼容层/legacy 行按自身字段）。 */
function placementOfRawRow(raw) {
  const source = isObject(raw) ? raw : {}
  const scopeId = textOf(source.scopeId)
  const chainId = textOf(source.chainId)
  const ticketId = textOf(source.ticketId)
  if (scopeId === '') return { legacy: true, ...(chainId === '' ? {} : { chainId }) }
  return {
    scopeId,
    ...(chainId === '' ? {} : { chainId }),
    ...(ticketId === '' ? {} : { ticketId }),
  }
}

/** 一行（v1 task 行 / v2 叶子 + 祖先结构）→ {key, leaf, placement}；坏行记 errors（⛔ 静默丢弃）。 */
function taskEntryOf(raw, fallbackKey, errors, sourceLabel = 'tasks') {
  if (!isObject(raw)) {
    errors.push({ code: 'task-not-object', key: textOf(fallbackKey), source: sourceLabel })
    return null
  }
  const key = textOf(raw.key) || textOf(fallbackKey)
  if (key === '') {
    errors.push({ code: 'task-key-empty', source: sourceLabel })
    return null
  }
  return { key, leaf: normalizeTaskLeafOf(raw, key), placement: placementOfRawRow(raw) }
}

/** 树节点只读投影（派生计数/状态；⛔ 不参与寻址，读时重算 ⇒ 不会与叶子漂移）。 */
function projectionOfLeaves(leaves, childCount = 0) {
  const statusOf = (rows) => {
    if (rows.length > 0 && rows.every((row) => row.status === 'archived')) return 'archived'
    if (rows.length > 0 && rows.every((row) => row.status === 'done' || row.status === 'archived')) return 'done'
    return 'active'
  }
  return {
    tasks: leaves.length,
    chains: childCount,
    rounds: leaves.reduce((sum, row) => sum + asArray(row.rounds).length, 0),
    files: leaves.reduce((sum, row) => sum + asArray(row.files).length, 0),
    status: statusOf(leaves),
  }
}

/** 收集 scope 下全部叶子（scope 级 + 链级 + ticket 级；供投影/遍历）。 */
function scopeLeavesOf(scope) {
  const rows = []
  for (const task of Object.values(isObject(scope.tasks) ? scope.tasks : {})) rows.push(task)
  for (const chain of Object.values(isObject(scope.chains) ? scope.chains : {})) {
    for (const task of Object.values(isObject(chain.tasks) ? chain.tasks : {})) rows.push(task)
    for (const ticket of Object.values(isObject(chain.tickets) ? chain.tickets : {})) rows.push(ticket)
  }
  return rows
}

/**
 * 由扁平行（兼容层/legacy/树）构建 v2 映射：scope 一级 → chain 二级 → ticket/叶子三级。
 * @param {{entries:object[], config:object, scopeMeta?:object, chainMeta?:object, errors:object[]}} input
 */
function buildContextMappingTree(input) {
  const i = isObject(input) ? input : {}
  const errors = asArray(i.errors)
  const scopes = {}
  const legacyTasks = {}
  const compatTasks = {}
  const seenKeys = new Set()
  for (const entry of asArray(i.entries)) {
    if (!isObject(entry) || !isObject(entry.leaf)) continue
    const key = textOf(entry.leaf.key)
    if (key === '') { errors.push({ code: 'task-key-empty' }); continue }
    if (seenKeys.has(key)) { errors.push({ code: 'task-key-duplicate', key }); continue }
    seenKeys.add(key)
    const placement = isObject(entry.placement) ? entry.placement : { legacy: true }
    const leaf = entry.leaf
    const compat = {
      key,
      desc: leaf.desc,
      ...(textOf(placement.scopeId) === '' ? {} : { scopeId: textOf(placement.scopeId) }),
      ...(textOf(placement.chainId) === '' ? {} : { chainId: textOf(placement.chainId) }),
      ...(textOf(placement.ticketId) === '' ? {} : { ticketId: textOf(placement.ticketId) }),
      ...(leaf.scopeItemKey === undefined ? {} : { scopeItemKey: leaf.scopeItemKey }),
      rounds: sortedUniqueInts(leaf.rounds),
      leadRounds: sortedUniqueInts(leaf.leadRounds),
      files: [...asArray(leaf.files)].sort((a, b) => a.path.localeCompare(b.path)),
      ...(asArray(leaf.exports).length === 0 ? {} : { exports: [...asArray(leaf.exports)].sort((a, b) => a.path.localeCompare(b.path)) }),
      status: leaf.status,
      ...(leaf.notes === undefined ? {} : { notes: leaf.notes }),
      ...(leaf.attribution === undefined ? {} : { attribution: leaf.attribution }),
      ...(leaf.archivedDir === undefined ? {} : { archivedDir: leaf.archivedDir }),
      ...(leaf.archiveManifest === undefined ? {} : { archiveManifest: leaf.archiveManifest }),
    }
    compatTasks[key] = compat
    if (placement.legacy === true) {
      legacyTasks[key] = { ...compat, ...(textOf(leaf.ticketId) === '' ? {} : { ticketId: textOf(leaf.ticketId) }), legacyReason: 'no-scope' }
      continue
    }
    const scopeId = textOf(placement.scopeId)
    const scope = scopes[scopeId] ?? (scopes[scopeId] = { id: scopeId, desc: '', tasks: {}, chains: {} })
    const chainId = textOf(placement.chainId)
    if (chainId === '') {
      const scopeLeaf = { ...leaf }
      if (textOf(placement.ticketId) !== '') scopeLeaf.ticketId = textOf(placement.ticketId)
      scope.tasks[key] = scopeLeaf
      continue
    }
    const chain = scope.chains[chainId] ?? (scope.chains[chainId] = { chainId, desc: '', tasks: {}, tickets: {} })
    const ticketId = textOf(placement.ticketId)
    if (ticketId === '') {
      const chainLeaf = { ...leaf }
      delete chainLeaf.ticketId
      chain.tasks[key] = chainLeaf
    } else {
      const ticketLeaf = { ...leaf }
      delete ticketLeaf.ticketId
      chain.tickets[ticketId] = ticketLeaf
    }
  }
  // 元数据（desc/archived/sourcePath；v2 文件手维护字段）按 scope/chain 回填
  const scopeMeta = isObject(i.scopeMeta) ? i.scopeMeta : {}
  const chainMeta = isObject(i.chainMeta) ? i.chainMeta : {}
  for (const [scopeId, scope] of Object.entries(scopes)) {
    const meta = isObject(scopeMeta[scopeId]) ? scopeMeta[scopeId] : {}
    if (textOf(meta.desc) !== '') scope.desc = textOf(meta.desc)
    if (meta.archived === true) scope.archived = true
    if (textOf(meta.sourcePath) !== '') scope.sourcePath = textOf(meta.sourcePath)
    for (const [chainId, chain] of Object.entries(scope.chains)) {
      const chainKey = `${scopeId}/${chainId}`
      const chainMetaRow = isObject(chainMeta[chainKey]) ? chainMeta[chainKey] : {}
      if (textOf(chainMetaRow.desc) !== '') chain.desc = textOf(chainMetaRow.desc)
      const chainLeaves = [...Object.values(chain.tasks), ...Object.values(chain.tickets)]
      chain.projection = projectionOfLeaves(chainLeaves, Object.keys(chain.tickets).length)
    }
    scope.projection = {
      ...projectionOfLeaves(scopeLeavesOf(scope), Object.keys(scope.chains).length),
      tickets: Object.values(scope.chains).reduce((sum, chain) => sum + Object.keys(chain.tickets).length, 0),
    }
  }
  return {
    version: CONTEXT_MAPPING_VERSION,
    config: normalizeContextConfig(isObject(i.config) ? i.config : {}),
    scopes: sortedObjectOf(scopes),
    legacy: { tasks: sortedObjectOf(legacyTasks) },
    tasks: sortedObjectOf(compatTasks),
  }
}

/** 读 v2 `scopes` 树 → 扁平行 + scope/chain 元数据（损坏节点记 errors，⛔ 静默丢）。 */
function readTreeRows(rawScopes, errors) {
  const entries = []
  const scopeMeta = {}
  const chainMeta = {}
  const source = isObject(rawScopes) ? rawScopes : {}
  for (const [rawScopeId, rawScope] of Object.entries(source)) {
    const scopeId = textOf(rawScopeId)
    if (scopeId === '' || !isObject(rawScope)) {
      // `nodeNotObject`：区分「节点值非对象（归一不可承载 ⇒ 删除风险）」与「scopeId 为空（叶子落 legacy、保留）」
      // ——T-20261205-617 入口拦截需要精确判别，否则会把 m204 r2-06 / m183 r3-05 的「空 scopeId 照常清理」挡掉。
      errors.push({ code: 'scope-invalid', scopeId, ...(isObject(rawScope) ? {} : { nodeNotObject: true }) })
      continue
    }
    scopeMeta[scopeId] = {
      desc: textOf(rawScope.desc),
      archived: rawScope.archived === true,
      ...(textOf(rawScope.sourcePath) === '' ? {} : { sourcePath: textOf(rawScope.sourcePath) }),
    }
    for (const [rawChainId, rawChain] of Object.entries(isObject(rawScope) && isObject(rawScope.chains) ? rawScope.chains : {})) {
      const chainId = textOf(rawChainId)
      if (chainId === '' || !isObject(rawChain)) {
        errors.push({ code: 'chain-invalid', scopeId, chainId, ...(isObject(rawChain) ? {} : { nodeNotObject: true }) })
        continue
      }
      chainMeta[`${scopeId}/${chainId}`] = { desc: textOf(rawChain.desc) }
      for (const [rawKey, rawLeaf] of Object.entries(isObject(rawChain.tasks) ? rawChain.tasks : {})) {
        const entry = taskEntryOf(rawLeaf, rawKey, errors, 'chain.tasks')
        if (entry === null) continue
        entries.push({ ...entry, placement: { scopeId, chainId } })
      }
      for (const [rawTicketId, rawTicket] of Object.entries(isObject(rawChain.tickets) ? rawChain.tickets : {})) {
        const ticketId = textOf(rawTicketId)
        if (ticketId === '') { errors.push({ code: 'ticket-invalid', scopeId, chainId }); continue }
        const entry = taskEntryOf(rawTicket, rawTicketId, errors, 'chain.tickets')
        if (entry === null) continue
        entries.push({ ...entry, placement: { scopeId, chainId, ticketId } })
      }
    }
    for (const [rawKey, rawLeaf] of Object.entries(isObject(rawScope.tasks) ? rawScope.tasks : {})) {
      const entry = taskEntryOf(rawLeaf, rawKey, errors, 'scope.tasks')
      if (entry === null) continue
      const ticketId = textOf(rawLeaf?.ticketId)
      entries.push({ ...entry, placement: { scopeId, ...(ticketId === '' ? {} : { ticketId }) } })
    }
  }
  return { entries, scopeMeta, chainMeta }
}

/**
 * 归一映射表（人工可编辑；v1/v2 双读 → 内存 v2；坏行**不静默丢弃**——进 `errors`）。
 * - v1：`tasks{key→行}` ⇒ 读时归一到 v2 树（有 scopeId 进树；无 scopeId 进 legacy 区）。
 * - v2：`scopes` 树为结构 + `tasks` 兼容层为内容覆盖 + `legacy.tasks` 为旧键区（同映射的兼容表示）。
 * @param {unknown} raw
 * @returns {{mapping:object, errors:object[]}}
 */
export function normalizeContextMapping(raw) {
  const errors = []
  const source = isObject(raw) ? raw : {}
  const rawVersion = Number(source.version)
  const compatTasks = isObject(source.tasks) ? source.tasks : {}
  const legacyTasks = isObject(source.legacy) && isObject(source.legacy.tasks) ? source.legacy.tasks : {}
  const tree = readTreeRows(source.scopes, errors)
  const entriesByKey = new Map()
  const put = (entry) => {
    if (entry === null) return
    entriesByKey.set(entry.key, entry)
  }
  for (const entry of tree.entries) put(entry)
  const useCompatLayer = rawVersion >= 2 || tree.entries.length > 0
  if (useCompatLayer) {
    for (const [rawKey, row] of Object.entries(legacyTasks)) put(taskEntryOf(row, rawKey, errors, 'legacy.tasks'))
    for (const [rawKey, row] of Object.entries(compatTasks)) put(taskEntryOf(row, rawKey, errors, 'tasks'))
  } else {
    for (const [rawKey, row] of Object.entries(compatTasks)) put(taskEntryOf(row, rawKey, errors, 'tasks'))
  }
  const mapping = buildContextMappingTree({
    entries: [...entriesByKey.values()],
    config: source.config,
    scopeMeta: tree.scopeMeta,
    chainMeta: tree.chainMeta,
    errors,
  })
  return { mapping, errors }
}

/** 叶子序列化（树内：内容 + scopeItemKey；键即 key；结构由祖先/节点键表达）。 */
function serializeLeafOf(leaf) {
  const out = {
    key: leaf.key,
    desc: leaf.desc,
    ...(leaf.scopeItemKey === undefined ? {} : { scopeItemKey: leaf.scopeItemKey }),
    ...(leaf.ticketId === undefined ? {} : { ticketId: leaf.ticketId }),
    rounds: sortedUniqueInts(leaf.rounds),
    ...(asArray(leaf.leadRounds).length === 0 ? {} : { leadRounds: sortedUniqueInts(leaf.leadRounds) }),
    files: [...asArray(leaf.files)].sort((a, b) => a.path.localeCompare(b.path)),
    ...(asArray(leaf.exports).length === 0 ? {} : { exports: [...asArray(leaf.exports)].sort((a, b) => a.path.localeCompare(b.path)) }),
    status: leaf.status,
    ...(leaf.notes === undefined ? {} : { notes: leaf.notes }),
    ...(leaf.attribution === undefined ? {} : { attribution: leaf.attribution }),
    ...(leaf.archivedDir === undefined ? {} : { archivedDir: leaf.archivedDir }),
    ...(leaf.archiveManifest === undefined ? {} : { archiveManifest: leaf.archiveManifest }),
  }
  return out
}

/** 顺序化叶子表（键排序）。 */
function serializeLeafMapOf(leafMap) {
  const out = {}
  for (const key of Object.keys(isObject(leafMap) ? leafMap : {}).sort((a, b) => a.localeCompare(b))) out[key] = serializeLeafOf(leafMap[key])
  return out
}

/** 兼容层行序列化（v1 行形状 + 结构归属；旧读者/旧 key 可直接寻址）。 */
function serializeCompatRowOf(row) {
  return {
    key: row.key,
    desc: row.desc,
    ...(row.scopeId === undefined ? {} : { scopeId: row.scopeId }),
    ...(row.chainId === undefined ? {} : { chainId: row.chainId }),
    ...(row.ticketId === undefined ? {} : { ticketId: row.ticketId }),
    ...(row.scopeItemKey === undefined ? {} : { scopeItemKey: row.scopeItemKey }),
    rounds: sortedUniqueInts(row.rounds),
    leadRounds: sortedUniqueInts(row.leadRounds),
    files: [...asArray(row.files)].sort((a, b) => a.path.localeCompare(b.path)),
    ...(asArray(row.exports).length === 0 ? {} : { exports: [...asArray(row.exports)].sort((a, b) => a.path.localeCompare(b.path)) }),
    status: row.status,
    ...(row.notes === undefined ? {} : { notes: row.notes }),
    ...(row.attribution === undefined ? {} : { attribution: row.attribution }),
    ...(row.archivedDir === undefined ? {} : { archivedDir: row.archivedDir }),
    ...(row.archiveManifest === undefined ? {} : { archiveManifest: row.archiveManifest }),
    ...(row.legacyReason === undefined ? {} : { legacyReason: row.legacyReason }),
  }
}


/** 映射表绝对路径（相对工作区；⛔ 不硬编码本机路径）。 */
export function mappingPathOf(workspace) {
  return join(textOf(workspace), CONTEXT_MAPPING_REL)
}

/**
 * 读映射表（只读；缺失 ⇒ 空表 + `code:'mapping-missing'`，fail-soft）。
 * @param {string} workspace
 * @param {{readFile?:Function}} [deps]
 * @returns {{ok:boolean, code?:string, mapping:object, errors:object[], path:string}}
 */
export function loadContextMapping(workspace, deps = {}) {
  const path = mappingPathOf(workspace)
  const read = typeof deps.readFile === 'function' ? deps.readFile : (file) => readFileSync(file, 'utf8')
  if (!existsSync(path)) return { ok: false, code: 'mapping-missing', mapping: emptyContextMapping(), errors: [], path }
  try {
    const raw = JSON.parse(read(path))
    const normalized = normalizeContextMapping(raw)
    return { ok: true, mapping: normalized.mapping, errors: normalized.errors, path }
  } catch (error) {
    return {
      ok: false,
      code: 'mapping-invalid',
      mapping: emptyContextMapping(),
      errors: [{ code: 'mapping-invalid', message: error instanceof Error ? error.message : String(error) }],
      path,
    }
  }
}

/**
 * 稳定序列化（v2 写回：scopes 树 + legacy 区 + tasks 兼容寻址层；键/链/票/文件排序 ⇒ 重跑字节一致）。
 * 兼容层 `tasks` 是旧 task key 的**完整镜像**（旧插件/旧读者读到 v1 行形状 ⇒ 零数据丢失；见迁移风险说明）。
 * @param {object} mapping
 * @returns {string}
 */
export function serializeContextMapping(mapping) {
  const normalized = normalizeContextMapping(mapping).mapping
  const scopes = {}
  for (const scopeId of Object.keys(normalized.scopes).sort((a, b) => a.localeCompare(b))) {
    const scope = normalized.scopes[scopeId]
    const chains = {}
    for (const chainId of Object.keys(scope.chains).sort((a, b) => a.localeCompare(b))) {
      const chain = scope.chains[chainId]
      const tickets = {}
      for (const ticketId of Object.keys(chain.tickets).sort((a, b) => a.localeCompare(b))) tickets[ticketId] = serializeLeafOf(chain.tickets[ticketId])
      chains[chainId] = {
        chainId,
        ...(chain.desc === undefined || chain.desc === '' ? {} : { desc: chain.desc }),
        projection: chain.projection,
        tasks: serializeLeafMapOf(chain.tasks),
        tickets,
      }
    }
    scopes[scopeId] = {
      id: scopeId,
      ...(scope.desc === undefined || scope.desc === '' ? {} : { desc: scope.desc }),
      ...(scope.archived === true ? { archived: true } : {}),
      ...(scope.sourcePath === undefined ? {} : { sourcePath: scope.sourcePath }),
      projection: scope.projection,
      tasks: serializeLeafMapOf(scope.tasks),
      chains,
    }
  }
  const legacyTasks = {}
  for (const key of Object.keys(normalized.legacy.tasks).sort((a, b) => a.localeCompare(b))) legacyTasks[key] = serializeCompatRowOf(normalized.legacy.tasks[key])
  const compatTasks = {}
  for (const key of Object.keys(normalized.tasks).sort((a, b) => a.localeCompare(b))) compatTasks[key] = serializeCompatRowOf(normalized.tasks[key])
  const file = {
    version: CONTEXT_MAPPING_VERSION,
    config: normalizeContextConfig(normalized.config),
    scopes,
    legacy: { tasks: legacyTasks },
    tasks: compatTasks,
  }
  return `${JSON.stringify(file, null, 2)}\n`
}

/**
 * 写映射表（原子替换；只读失败/写失败 ⇒ `{ok:false, code, message}`，永不抛）。
 * @param {string} workspace
 * @param {object} mapping
 * @param {{writeFile?:Function}} [deps]
 */
export function saveContextMapping(workspace, mapping, deps = {}) {
  const path = mappingPathOf(workspace)
  const write = typeof deps.writeFile === 'function' ? deps.writeFile : (file, text) => writeFileSync(file, text, 'utf8')
  try {
    const text = serializeContextMapping(mapping)
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${randomUUID()}`
    write(tmp, text)
    renameSync(tmp, path)
    return { ok: true, path, bytes: Buffer.byteLength(text), sha256: sha256Of(text) }
  } catch (error) {
    return { ok: false, code: 'mapping-write-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 人工指派（v2：新任务=加映射重跑；旧方式 `{key, chainId}` 兼容落 legacy 区）。
 * - 输入带 `scopeId` ⇒ 进 scope 树（可选 chainId → 二级、ticketId → 三级）；
 * - 输入只有 chainId/无 scopeId ⇒ legacy 区（v1 旧用法零破坏，rounds/files 不丢）；
 * - 已存在（按旧 key 寻址）⇒ 更新字段（⛔ 不换 key、不改结构归属除非显式给字段）。
 * @param {object} mapping
 * @param {{key:string, desc?:string, chainId?:string, scopeId?:string, scopeItemKey?:string, ticketId?:string,
 *          rounds?:number[], leadRounds?:number[], files?:string[], status?:string, notes?:string}} input
 * @returns {{ok:true, mapping:object, changed:string[]} | {ok:false, code:string, message:string}}
 */
export function assignContextTask(mapping, input = {}) {
  const i = isObject(input) ? input : {}
  const key = textOf(i.key)
  if (key === '') return { ok: false, code: 'context/task-key-required', message: 'assign 需要 task key（固定任务键，如 P3 / T-xxx）' }
  const base = normalizeContextMapping(mapping).mapping
  if (Object.keys(base.tasks).length >= base.config.maxTasks && base.tasks[key] === undefined) {
    return { ok: false, code: 'context/too-many-tasks', message: `任务数超上限 ${base.config.maxTasks}（config.maxTasks 可配）` }
  }
  const rounds = i.rounds === undefined ? undefined : sortedUniqueInts(i.rounds)
  if (rounds !== undefined && rounds.length > base.config.maxRoundsPerTask) {
    return { ok: false, code: 'context/too-many-rounds', message: `rounds 超上限 ${base.config.maxRoundsPerTask}（config.maxRoundsPerTask 可配）` }
  }
  const before = base.tasks[key]
  const changed = []
  const next = before === undefined
    ? { key, desc: '', rounds: [], leadRounds: [], files: [], status: 'active' }
    : clone(before)
  const setField = (field, value, valid = (v) => v !== undefined) => {
    if (value === undefined) return
    if (!valid(value)) return
    if (JSON.stringify(next[field]) === JSON.stringify(value)) return
    next[field] = value
    changed.push(field)
  }
  if (i.desc !== undefined) setField('desc', textOf(i.desc))
  if (i.chainId !== undefined) setField('chainId', textOf(i.chainId) === '' ? undefined : textOf(i.chainId))
  if (i.scopeId !== undefined) setField('scopeId', textOf(i.scopeId) === '' ? undefined : textOf(i.scopeId))
  if (i.scopeItemKey !== undefined) setField('scopeItemKey', textOf(i.scopeItemKey) === '' ? undefined : textOf(i.scopeItemKey))
  if (i.ticketId !== undefined) setField('ticketId', textOf(i.ticketId) === '' ? undefined : textOf(i.ticketId))
  if (i.notes !== undefined) setField('notes', textOf(i.notes) === '' ? undefined : textOf(i.notes))
  if (i.status !== undefined) {
    if (!CONTEXT_TASK_STATUSES.includes(i.status)) return { ok: false, code: 'context/bad-status', message: `status 必须是 ${CONTEXT_TASK_STATUSES.join('/')}` }
    setField('status', i.status)
  }
  if (rounds !== undefined) {
    setField('rounds', rounds)
    // 人工 rounds 同时记 leadRounds（入 scope 二次判断）。
    if (rounds.length > 0) setField('leadRounds', rounds)
  }
  if (i.leadRounds !== undefined) setField('leadRounds', sortedUniqueInts(i.leadRounds))
  if (i.files !== undefined) {
    const current = new Map(asArray(next.files).map((file) => [file.path, file]))
    const rows = asArray(i.files).map((file) => (typeof file === 'string' ? { path: normalizeRefText(file), tier: 'a' } : null)).filter((row) => row !== null)
    const merged = [...current.values()]
    for (const row of rows) if (!current.has(row.path)) merged.push(row)
    setField('files', merged.sort((a, b) => a.path.localeCompare(b.path)))
  }
  const rows = Object.values(base.tasks).map((row) => clone(row))
  const index = rows.findIndex((row) => row.key === key)
  if (index >= 0) rows[index] = next
  else rows.push(next)
  if (changed.length === 0 && before !== undefined) return { ok: true, mapping: base, changed: [] }
  const rebuilt = normalizeContextMapping({ version: CONTEXT_MAPPING_VERSION, config: base.config, scopes: base.scopes, tasks: Object.fromEntries(rows.map((row) => [row.key, row])) }).mapping
  return { ok: true, mapping: rebuilt, changed }
}

// ---------------------------------------------------------------------------
// 早期版本 B1：scope 一级遍历 / 树寻址 / 映射写回（P3 发布/清理 + P5 ack 共用单一来源）
// ---------------------------------------------------------------------------

/** 兼容层行 → 遍历行（含绝对结构归属 + 稳定树地址）。 */
function flattenRowOf(entry) {
  const { leaf, placement } = entry
  const scopeId = placement.legacy === true ? undefined : textOf(placement.scopeId)
  const chainId = textOf(placement.chainId) === '' ? undefined : textOf(placement.chainId)
  const ticketId = textOf(placement.ticketId) === '' ? undefined : textOf(placement.ticketId)
  const node = placement.legacy === true ? 'legacy' : ticketId !== undefined ? 'ticket' : chainId !== undefined ? 'chain' : 'scope'
  // 早期版本 F5 Ring1（Q3）：新生成 leaf 的 key 本身即树地址 `S-…/<itemKey>`（leaf key 全局唯一）⇒
  // scope 级地址直接用 key，避免 `S-x/S-x/<itemKey>` 双前缀；旧 key（如 `F5`）行为逐字不变。
  const scopeLeafAddress = node === 'scope' && leaf.key.startsWith(`${scopeId}/`) ? leaf.key : `${scopeId}/${leaf.key}`
  const address = node === 'legacy'
    ? `legacy/${leaf.key}`
    : node === 'ticket'
      ? `${scopeId}/${chainId}/${ticketId}`
      : node === 'chain'
        ? `${scopeId}/${chainId}/${leaf.key}`
        : scopeLeafAddress
  return {
    ...clone(leaf),
    key: leaf.key,
    address,
    node,
    ...(scopeId === undefined ? {} : { scopeId }),
    ...(chainId === undefined ? {} : { chainId }),
    ...(ticketId === undefined ? {} : { ticketId }),
    ...(placement.legacy === true ? { legacyReason: 'no-scope' } : {}),
  }
}

/**
 * **scope 一级遍历单一来源**：顶层 `scopes`（scope id 升序）→ 二级 `chains`（chainId 升序）→
 * 三级 `tickets`（ticketId 升序）/叶子（key 升序）；scope 级叶子先于链级；legacy 行最后。
 * 导出/清理/manifest/P5 寻址全部消费本函数（⛔ 第二套遍历）。
 * @param {object} mapping
 * @returns {object[]} 每行 = 叶子内容 + `{address, node, scopeId?, chainId?, ticketId?}`
 */
export function flattenContextTasks(mapping) {
  const normalized = normalizeContextMapping(mapping).mapping
  const rows = []
  for (const scopeId of Object.keys(normalized.scopes).sort((a, b) => a.localeCompare(b))) {
    const scope = normalized.scopes[scopeId]
    for (const key of Object.keys(scope.tasks).sort((a, b) => a.localeCompare(b))) {
      rows.push(flattenRowOf({ leaf: scope.tasks[key], placement: { scopeId, ...(scope.tasks[key].ticketId === undefined ? {} : { ticketId: scope.tasks[key].ticketId }) } }))
    }
    for (const chainId of Object.keys(scope.chains).sort((a, b) => a.localeCompare(b))) {
      const chain = scope.chains[chainId]
      for (const key of Object.keys(chain.tasks).sort((a, b) => a.localeCompare(b))) {
        rows.push(flattenRowOf({ leaf: chain.tasks[key], placement: { scopeId, chainId } }))
      }
      for (const ticketId of Object.keys(chain.tickets).sort((a, b) => a.localeCompare(b))) {
        rows.push(flattenRowOf({ leaf: chain.tickets[ticketId], placement: { scopeId, chainId, ticketId } }))
      }
    }
  }
  for (const key of Object.keys(normalized.legacy.tasks).sort((a, b) => a.localeCompare(b))) {
    const row = normalized.legacy.tasks[key]
    rows.push({
      ...clone(row),
      key,
      address: `legacy/${key}`,
      node: 'legacy',
      ...(row.chainId === undefined ? {} : { chainId: row.chainId }),
      legacyReason: 'no-scope',
    })
  }
  return rows
}

/**
 * scope→chain→ticket 只读投影（导出 manifest / P5 check / 报告用；⛔ 不参与寻址）。
 * @param {object} mapping
 * @returns {object[]} `[{scopeId, id, desc, status, taskCount, roundsCount, chains:[{chainId, ...}] , tasks:[{key,address,...}]}]`
 */
export function contextMappingScopes(mapping) {
  const normalized = normalizeContextMapping(mapping).mapping
  const out = []
  for (const scopeId of Object.keys(normalized.scopes).sort((a, b) => a.localeCompare(b))) {
    const scope = normalized.scopes[scopeId]
    const scopeTasks = Object.keys(scope.tasks).sort((a, b) => a.localeCompare(b)).map((key) => ({
      key,
      address: `${scopeId}/${key}`,
      status: scope.tasks[key].status,
      rounds: sortedUniqueInts(scope.tasks[key].rounds),
    }))
    const chains = Object.keys(scope.chains).sort((a, b) => a.localeCompare(b)).map((chainId) => {
      const chain = scope.chains[chainId]
      return {
        chainId,
        desc: chain.desc,
        status: chain.projection.status,
        taskCount: Object.keys(chain.tasks).length,
        ticketCount: Object.keys(chain.tickets).length,
        tasks: Object.keys(chain.tasks).sort((a, b) => a.localeCompare(b)).map((key) => ({
          key,
          address: `${scopeId}/${chainId}/${key}`,
          status: chain.tasks[key].status,
          rounds: sortedUniqueInts(chain.tasks[key].rounds),
        })),
        tickets: Object.keys(chain.tickets).sort((a, b) => a.localeCompare(b)).map((ticketId) => ({
          ticketId,
          key: chain.tickets[ticketId].key,
          address: `${scopeId}/${chainId}/${ticketId}`,
          status: chain.tickets[ticketId].status,
          rounds: sortedUniqueInts(chain.tickets[ticketId].rounds),
        })),
      }
    })
    out.push({
      scopeId,
      id: scopeId,
      desc: scope.desc,
      status: scope.projection.status,
      taskCount: scope.projection.tasks,
      roundsCount: scope.projection.rounds,
      filesCount: scope.projection.files,
      chains,
      tasks: scopeTasks,
    })
  }
  return out
}

/**
 * 树寻址（P5 ack / 诊断用）：接受
 *  - 旧 task key（兼容层，如 `P3`）；
 *  - scope 地址 `S-…[/C-…[/T-…]]`（前缀命中唯一叶子才解析；多叶子 ⇒ ambiguous，⛔ 不猜）；
 *  - legacy 地址 `legacy/<key>`；`scope:` 前缀兼容写法。
 * @param {object} mapping
 * @param {string} address
 * @returns {{ok:true, row:object} | {ok:false, code:string, message?:string, candidates?:string[]}}
 */
export function resolveContextTaskAddress(mapping, address) {
  const raw = textOf(address)
  if (raw === '') return { ok: false, code: 'context/task-key-not-found', message: '地址为空' }
  const needle = raw.replace(/^scope:/i, '').replace(/^legacy:/i, 'legacy/')
  const rows = flattenContextTasks(mapping)
  const byKey = rows.filter((row) => row.key === needle)
  const byAddress = rows.filter((row) => row.address === needle || row.address.startsWith(`${needle}/`))
  const seen = new Set()
  const matches = []
  for (const row of [...byKey, ...byAddress]) {
    if (seen.has(row.key)) continue
    seen.add(row.key)
    matches.push(row)
  }
  if (matches.length === 1) return { ok: true, row: matches[0] }
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'context/task-address-ambiguous',
      message: `地址 ${raw} 命中 ${matches.length} 个任务（改用更精确的 scope→chain→ticket 地址；⛔ 代码不猜）`,
      candidates: matches.map((row) => row.address),
    }
  }
  return { ok: false, code: 'context/task-key-not-found', message: `映射表无该 task key/树地址：${raw}（先人工加映射；⛔ 代码不自动建任务）` }
}

/**
 * 写回单个叶子（按 key/树地址寻址；v2 重建树 + 兼容层同步；⛔ 不改结构归属除非 patch 显式给）。
 * @param {object} mapping
 * @param {string} addressOrKey
 * @param {object|Function} patch 叶子字段补丁（或 (row)=>patch）
 * @returns {{ok:true, mapping:object, row:object} | {ok:false, code:string, message?:string}}
 */
export function updateContextTask(mapping, addressOrKey, patch) {
  const resolved = resolveContextTaskAddress(mapping, addressOrKey)
  if (resolved.ok !== true) return resolved
  const rows = flattenContextTasks(mapping).map((row) => ({ ...row }))
  const index = rows.findIndex((row) => row.key === resolved.row.key)
  if (index < 0) return { ok: false, code: 'context/task-key-not-found', message: `内部寻址失败：${resolved.row.key}` }
  const delta = typeof patch === 'function' ? patch(clone(rows[index])) : patch
  if (!isObject(delta)) return { ok: false, code: 'context/task-patch-invalid', message: 'patch 必须是对象或返回对象' }
  rows[index] = { ...rows[index], ...clone(delta), key: rows[index].key }
  const base = normalizeContextMapping(mapping).mapping
  const rebuilt = normalizeContextMapping({
    version: CONTEXT_MAPPING_VERSION,
    config: base.config,
    scopes: base.scopes,
    tasks: Object.fromEntries(rows.map((row) => [row.key, row])),
  }).mapping
  return { ok: true, mapping: rebuilt, row: flattenContextTasks(rebuilt).find((row) => row.key === rows[index].key) }
}

/**
 * 按 scope 一级分组（导出 manifest / 清理计划与审计共用）。
 * @param {object[]} rows 遍历行（含 node/scopeId）
 * @returns {{scopes:object[], legacy:object[]}}
 */
export function groupContextTasksByScope(rows) {
  const scopes = []
  const legacy = []
  const byScope = new Map()
  for (const row of asArray(rows)) {
    if (row.node === 'legacy') { legacy.push(row); continue }
    const scopeId = textOf(row.scopeId)
    if (scopeId === '') { legacy.push(row); continue }
    let group = byScope.get(scopeId)
    if (group === undefined) {
      group = { scopeId, address: scopeId, tasks: [] }
      byScope.set(scopeId, group)
      scopes.push(group)
    }
    group.tasks.push(row)
  }
  return { scopes, legacy }
}

/** rounds 摘要（迁移回读校验：按旧 key 对照，0 丢）。 */
function mappingRoundsDigestOf(mapping) {
  const out = {}
  for (const [key, row] of Object.entries(normalizeContextMapping(mapping).mapping.tasks)) out[key] = sortedUniqueInts(row.rounds)
  return out
}

/** 迁移文件名时间戳（本地时间 yyyyMMdd-HHmmss；不可读时钟 ⇒ 0 填充仍确定性唯一）。 */
function migrationStampOf(now) {
  const at = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`
}

/**
 * **运行态映射迁移唯一代码路径**（v1→v2）：备份 `context-tasks.json.bak-<时间>` + 拍照 sha →
 * 归一/写回 v2 → 回读校验（旧 key 全寻址 / rounds 0 丢）。⛔ 不手改文本；幂等（已 v2 ⇒ changed=false）。
 * @param {{workspace:string, now?:Date, deps?:object}} input
 * @returns {object}
 */
export function migrateContextMappingFile(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace', message: '缺少 workspace' }
  const deps = isObject(i.deps) ? i.deps : {}
  const path = mappingPathOf(workspace)
  if (!existsSync(path)) return { ok: false, code: 'mapping-missing', mappingPath: path }
  let rawText = ''
  let raw = null
  try {
    rawText = readFileSync(path, 'utf8')
    raw = JSON.parse(rawText)
  } catch (error) {
    return { ok: false, code: 'mapping-invalid', mappingPath: path, message: error instanceof Error ? error.message : String(error) }
  }
  if (!isObject(raw)) return { ok: false, code: 'mapping-invalid', mappingPath: path, message: '映射表顶层不是对象' }
  // 坏结构 fail-closed（⛔ 归一成空表后写回 = 数据丢失；备份/写回都不做）。
  if (raw.tasks !== undefined && !isObject(raw.tasks)) return { ok: false, code: 'mapping-invalid', mappingPath: path, message: '`tasks` 不是对象（fail-closed，⛔ 不归一成空表）' }
  if (raw.scopes !== undefined && !isObject(raw.scopes)) return { ok: false, code: 'mapping-invalid', mappingPath: path, message: '`scopes` 不是对象（fail-closed）' }
  if (raw.legacy !== undefined && !isObject(raw.legacy)) return { ok: false, code: 'mapping-invalid', mappingPath: path, message: '`legacy` 不是对象（fail-closed）' }
  if (raw.version === undefined && raw.tasks === undefined && raw.scopes === undefined) return { ok: false, code: 'mapping-invalid', mappingPath: path, message: '既非 v1（tasks）也非 v2（scopes）结构（fail-closed）' }
  const beforeSha256 = sha256Of(rawText)
  const beforeVersion = Number(raw.version) === CONTEXT_MAPPING_VERSION ? CONTEXT_MAPPING_VERSION : (Number(raw.version) === 2 ? 2 : 1)
  const normalized = normalizeContextMapping(raw)
  // T-20261205-620（ring-plan §R1）：**非对象节点同口径拦截**（与 `planContextTaskPrune` /
  // `pruneContextTaskOrphans` 的 C-170 R1 判据逐字同口径）。
  // 背景：`normalizeContextMapping` 会把非对象叶/scope/chain 节点记进 `errors` 并从 mapping 里**丢掉**；
  // 旧实现不看 `normalized.errors` 就直接写回 ⇒ 自动迁移路径（context-autogen `prepareMappingOf` / CLI `migrate`）
  // 会返回 `ok:true/changed:true` 且**静默删除**这些节点（比显式 prune 更隐蔽）。
  // ⇒ 三类结构不可承载错误任一非空：整次跳过、零写盘（⛔ 备份、⛔ 写回；文件 sha/bytes/mtime 不变）。
  // 空 scopeId/chainId（节点本身是对象）不在此列：继续走既有 legacy/保留语义，⛔ 误挡。
  const undecidableNodes = []
  for (const row of asArray(normalized.errors)) {
    if (!isObject(row)) continue
    if (row.code === 'task-not-object') {
      undecidableNodes.push({ code: 'leaf-not-object', key: textOf(row.key), reason: '叶非对象 ⇒ 保留原文件不迁移（⛔ 删除）' })
      continue
    }
    if (row.code === 'scope-invalid' && row.nodeNotObject === true) {
      undecidableNodes.push({ code: 'scope-not-object', scopeId: textOf(row.scopeId), reason: 'scope 节点非对象 ⇒ 保留原文件不迁移（⛔ 删除）' })
      continue
    }
    if (row.code === 'chain-invalid' && row.nodeNotObject === true) {
      undecidableNodes.push({ code: 'chain-not-object', scopeId: textOf(row.scopeId), chainId: textOf(row.chainId), reason: 'chain 节点非对象 ⇒ 保留原文件不迁移（⛔ 删除）' })
    }
  }
  if (undecidableNodes.length > 0) {
    return {
      ok: false,
      changed: false,
      code: 'mapping-invalid',
      reason: 'non-object-node',
      mappingPath: path,
      backupPath: '',
      beforeVersion,
      afterVersion: beforeVersion,
      beforeSha256,
      errors: normalized.errors,
      undecidable: undecidableNodes,
      message: `映射表含非对象节点（${undecidableNodes.map((row) => row.code).join('/')}）⇒ 整次跳过、零写盘（与 prune 同口径；⛔ 静默删除）`,
    }
  }
  const roundsBefore = mappingRoundsDigestOf(normalized.mapping)
  const oldKeys = Object.keys(isObject(raw.tasks) ? raw.tasks : {})
  const afterText = serializeContextMapping(normalized.mapping)
  if (beforeVersion === CONTEXT_MAPPING_VERSION && sha256Of(afterText) === beforeSha256 && normalized.errors.length === 0) {
    return {
      ok: true,
      changed: false,
      mappingPath: path,
      backupPath: '',
      beforeVersion,
      afterVersion: CONTEXT_MAPPING_VERSION,
      beforeSha256,
      afterSha256: beforeSha256,
      errors: [],
      verified: { addressableKeys: oldKeys.filter((key) => resolveContextTaskAddress(normalized.mapping, key).ok === true), missingKeys: [], roundsBefore: Object.values(roundsBefore).flat().length, roundsAfter: Object.values(roundsBefore).flat().length, lostRounds: [] },
    }
  }
  const backupPath = `${path}.bak-${migrationStampOf(i.now)}`
  try {
    copyFileSync(path, backupPath)
  } catch (error) {
    return { ok: false, code: 'context/migration-backup-failed', mappingPath: path, message: error instanceof Error ? error.message : String(error) }
  }
  const saved = saveContextMapping(workspace, normalized.mapping, deps)
  if (saved.ok !== true) {
    return { ok: false, code: saved.code ?? 'mapping-write-failed', mappingPath: path, backupPath, beforeSha256, message: saved.message ?? '' }
  }
  const afterSha256 = saved.sha256
  const reloaded = loadContextMapping(workspace, deps)
  const afterRounds = reloaded.ok === true ? mappingRoundsDigestOf(reloaded.mapping) : {}
  const addressableKeys = []
  const missingKeys = []
  for (const key of oldKeys) {
    if (reloaded.ok === true && resolveContextTaskAddress(reloaded.mapping, key).ok === true) addressableKeys.push(key)
    else missingKeys.push(key)
  }
  const lostRounds = []
  for (const [key, rounds] of Object.entries(roundsBefore)) {
    const after = new Set(afterRounds[key] ?? [])
    for (const round of rounds) if (!after.has(round)) lostRounds.push({ key, round })
  }
  const verifiedOk = reloaded.ok === true && missingKeys.length === 0 && lostRounds.length === 0
  return {
    ok: verifiedOk,
    ...(verifiedOk ? {} : { code: 'context/migration-verify-failed', message: '回读校验失败（备份保留；⛔ 不伪造成功）' }),
    changed: true,
    mappingPath: path,
    backupPath,
    beforeVersion,
    afterVersion: CONTEXT_MAPPING_VERSION,
    beforeSha256,
    afterSha256,
    errors: normalized.errors,
    verified: {
      addressableKeys,
      missingKeys,
      roundsBefore: Object.values(roundsBefore).flat().length,
      roundsAfter: Object.values(afterRounds).flat().length,
      lostRounds,
      reloadOk: reloaded.ok === true,
    },
  }
}

// ---------------------------------------------------------------------------
// ① 导出器：多帧 zstd 解码 → 事件 → turn → round
// ---------------------------------------------------------------------------

/** 定位会话日志（复用 lead-session.js 的定位/首帧解码；只读）。 */
export async function locateSessionLogFile(input = {}) {
  const i = isObject(input) ? input : {}
  const explicit = textOf(i.file)
  if (explicit !== '') return existsSync(explicit) ? { ok: true, path: explicit } : { ok: false, code: 'session-log-missing', path: explicit }
  const sessionId = textOf(i.sessionId)
  if (sessionId === '') return { ok: false, code: 'session-id-required' }
  try {
    const header = await readSessionLogHeader(sessionId, { ...(textOf(i.homeDir) === '' ? {} : { homeDir: textOf(i.homeDir) }) })
    if (header.ok !== true) return { ok: false, code: header.code ?? 'session-log-missing' }
    const path = textOf(header.path)
    if (path === '') return { ok: false, code: 'session-log-missing' }
    return { ok: true, path, header: header.header ?? null }
  } catch (error) {
    return { ok: false, code: 'session-log-locate-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 解码多帧 zstd 日志 buffer → 事件数组（复用 `splitZstdFrames` + `probeZstdCapability`）。
 * 帧结构撕裂（torn-tail）⇒ 只解到撕裂点前，`stats.tornTail=true`（fail-loud 由调用方展示，不静默丢）。
 * @param {Buffer} buffer
 * @param {{zstd?:object, trace?:Function}} [deps]
 * @returns {{ok:true, events:object[], stats:object} | {ok:false, code:string, message:string, stats?:object}}
 */
export function decodeSessionLogBuffer(buffer, deps = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, code: 'context/empty-log', message: '会话日志为空（⛔ 不猜）' }
  }
  const probe = probeZstdCapability(deps)
  if (probe.ok !== true) {
    return { ok: false, code: probe.code ?? 'context/zstd-unavailable', message: probe.message ?? 'node:zlib zstd 不可用' }
  }
  const split = splitZstdFrames(buffer)
  let frames = split.ok === true ? split.frames : []
  let tornTail = false
  let splitCode = ''
  if (split.ok !== true) {
    // 容忍尾部撕裂：按 magic 扫描 + 逐帧 try-decode（参考 早期版本 extract-rounds 口径）。
    tornTail = split.code === 'catalog-retire/torn-tail'
    splitCode = split.code ?? ''
    frames = []
    let offset = 0
    const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    while (offset < buffer.length) {
      const start = buffer.indexOf(magic, offset)
      if (start < 0) break
      // 用下一次 magic 作为帧尾（zstd 帧内不会出现同 magic 的概率可忽略；截断帧 decode 会失败跳过）。
      const next = buffer.indexOf(magic, start + 4)
      const end = next < 0 ? buffer.length : next
      frames.push({ start, end, skippable: false })
      offset = end
    }
  }
  const events = []
  let skippedFrames = 0
  let seqCounter = 0
  const decompress = probe.decompress
  for (let index = 0; index < frames.length; index++) {
    const frame = frames[index]
    if (frame.skippable === true) { skippedFrames += 1; continue }
    let out
    try {
      out = decompress(buffer.subarray(frame.start, frame.end))
    } catch {
      // 容忍：截断帧/撕裂帧 ⇒ 跳过并计数（stats 留痕；调用方决定是否 fail-loud）。
      skippedFrames += 1
      continue
    }
    for (const line of out.toString('utf8').split('\n')) {
      if (line.trim() === '') continue
      let event
      try { event = JSON.parse(line) } catch { continue }
      if (!isObject(event)) continue
      seqCounter += 1
      if (event.seq === undefined) event.seq = seqCounter
      events.push(event)
    }
  }
  if (events.length === 0) {
    return { ok: false, code: 'context/no-events', message: '会话日志解码后 0 事件（⛔ 不产空档案）', stats: { frames: frames.length, skippedFrames, splitCode } }
  }
  return {
    ok: true,
    events,
    stats: { frames: frames.length, decodedFrames: frames.length - skippedFrames, skippedFrames, tornTail, splitCode, events: events.length, bytes: buffer.length, sha256: sha256Of(buffer) },
  }
}

/** 从 user/message 事件取文本（content 数组 text 段拼接）。
 * R2：改为 export ⇒ Q12 审核「最新用户原文」段复用同一文本口径（⛔ 第二套提取）。 */
export function userTextOf(data) {
  const content = isObject(data) ? data.content : undefined
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((part) => isObject(part) && part.type === 'text').map((part) => textOf(part.text)).join('\n')
}

/** assistant/message 事件取 reasoning/text 全文。 */
function assistantTextOf(data) {
  const message = isObject(data) ? data.message : undefined
  const parts = isObject(message) && Array.isArray(message.content) ? message.content : []
  const thinking = parts.filter((part) => isObject(part) && part.type === 'reasoning').map((part) => (typeof part.text === 'string' ? part.text : '')).join('\n')
  const reply = parts.filter((part) => isObject(part) && part.type === 'text').map((part) => (typeof part.text === 'string' ? part.text : '')).join('\n')
  return { thinking, reply }
}

/**
 * 早期版本 D2-R3（P5）：**切轮口径单一来源** —— 判定一条 `user/message` 事件是否
 * 「真实用户消息」（即是否切一个新 round）：`source.kind==='user'` 且文本不以注入前缀开头。
 *
 * 该判定同时被：
 *  - P3 导出器 `buildRoundsFromEvents`（历史轮次编号 = 会话内全局 round 序号；映射表 rounds 657–670 同口径）；
 *  - P5 实时轮次检测（`host/context-attribution.js` 的 tracker 用同一函数 ⇒ ⛔ 第二套 round 检测/编号）。
 *
 * @param {object} event 会话事件（`{type, data, seq, time}`）
 * @returns {boolean}
 */
export function isRealUserRoundMessageEvent(event) {
  if (!isObject(event) || event.type !== 'user/message') return false
  const data = isObject(event.data) ? event.data : {}
  const source = isObject(data.source) ? data.source : {}
  if (source.kind !== CONTEXT_ROUND_SOURCE_KIND) return false
  const text = textOf(userTextOf(data))
  if (CONTEXT_INJECTION_PREFIXES.some((prefix) => text.startsWith(prefix))) return false
  return true
}

/**
 * R2：
 * Q12 审核「触发时刻最新用户原文」段的**默认口径**（单一来源常量）：
 * 最新 5 条真实用户原文 / 每条 ≤400 字 / 段总量 ≤3000 字（远小于 prompt 的 14000/12000 截断，置头部不被裁）。
 */
export const LATEST_USER_TURNS_DEFAULTS = Object.freeze({ limit: 5, perTurnMax: 400, maxChars: 3000 })

/**
 * R2：从 lead 会话日志事件流取**最近 N 条真实用户原文**，产出带 seq 锚点的只读段（纯函数，永不抛）。
 *
 * 为什么需要它（根因，可核）：宿主 fork provider 的种子只到父级最后一个 `turn/end`
 * （`dsh-subagent-fork-in-process/lib/index.js:14-27` + README:36「that in-flight turn is never included」）
 * ⇒ Q12 审核由 lead **在本轮工具调用中**触发，用户刚说出的那一轮（撤销/改口）永远进不了 fork 种子上下文；
 * 旧 `leadContext` 摘录只读账本 verbatim（建链/建票时写一次）/审计事件/公告，同样没有「刚说的话」。
 * 本段由 host 侧在**触发时刻**读 lead 会话日志补齐（`plugin/index.js#readAuditLeadContextDigest` 置摘录头部）。
 *
 * 口径（⛔ 第二套判定/提取）：
 *  - 「真实用户原文」判定 = `isRealUserRoundMessageEvent`（`source.kind==='user'` 且不以注入前缀开头）；
 *  - 文本提取 = `userTextOf`（content 数组 text 段拼接）；
 *  - turn 锚点依 `turn/start` 推进（`user/message` 事件本身不带 turn 字段）。
 *
 * @param {object[]} events 会话日志事件（`{type,seq,time,data}`；只读）
 * @param {{limit?:number, perTurnMax?:number, maxChars?:number}} [options]
 * @returns {string} 段文本（含标题行）；0 条真实用户原文 ⇒ `''`（调用方按「不可得」处理）
 */
export function latestUserTurnsDigestOf(events, options = {}) {
  const opts = isObject(options) ? options : {}
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : LATEST_USER_TURNS_DEFAULTS.limit
  const perTurnMax = Number.isInteger(opts.perTurnMax) && opts.perTurnMax > 0 ? opts.perTurnMax : LATEST_USER_TURNS_DEFAULTS.perTurnMax
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : LATEST_USER_TURNS_DEFAULTS.maxChars
  const list = Array.isArray(events) ? events : []
  const rows = []
  let turn = 0
  for (const event of list) {
    if (!isObject(event)) continue
    if (event.type === 'turn/start') {
      const data = isObject(event.data) ? event.data : {}
      turn = Number.isInteger(data.turn) ? data.turn : turn + 1
      continue
    }
    if (!isRealUserRoundMessageEvent(event)) continue
    const text = textOf(userTextOf(isObject(event.data) ? event.data : {}))
    if (text === '') continue
    rows.push({
      seq: Number.isInteger(event.seq) ? event.seq : null,
      turn,
      at: isoTimeOf(event.time),
      text: text.slice(0, perTurnMax),
    })
  }
  if (rows.length === 0) return ''
  // 取最后 N 条（从新到旧累积以守 maxChars），输出按 seq 升序（旧→新，便于审核 AI 看出「撤销/改口」轨迹）。
  const picked = []
  let used = 0
  for (let index = rows.length - 1; index >= 0 && picked.length < limit; index -= 1) {
    const row = rows[index]
    const anchor = [
      row.seq === null ? '#?' : `#${row.seq}`,
      row.turn > 0 ? `turn ${row.turn}` : '',
      row.at,
    ].filter((part) => part !== '').join(' / ')
    const line = `- [${anchor}] ${row.text}`
    if (picked.length > 0 && used + line.length + 1 > maxChars) break
    picked.push(line)
    used += line.length + 1
  }
  picked.reverse()
  return `【触发时刻最新用户原话（逐字；来源=lead 会话日志 seq 锚点）】\n${picked.join('\n')}`
}

/** epoch 毫秒 → 紧凑 ISO（秒级）；不可用 ⇒ ''（⛔ 不伪造时间）。 */
function isoTimeOf(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : NaN
  if (!Number.isFinite(n)) return ''
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.toISOString().slice(0, 19)}Z`
}

/**
 * 事件 → turns → rounds（**只按真实用户消息切轮**；无用户消息 turn 继承上一 round）。
 * 每轮 `items` 按 seq 顺序保存全量信息事件（Q26 追加口径）。
 * @param {object[]} events
 * @param {{fullTier?:boolean, maxToolResultBytes?:number}} [options]
 * @returns {{ok:boolean, code?:string, rounds:object[], turns:number, stats:object}}
 */
export function buildRoundsFromEvents(events, options = {}) {
  const list = asArray(events).filter(isObject)
  if (list.length === 0) return { ok: false, code: 'context/no-events', rounds: [], turns: 0, stats: {} }
  const opts = isObject(options) ? options : {}
  const fullTier = opts.fullTier === true
  const maxToolResultBytes = Number.isFinite(opts.maxToolResultBytes) && opts.maxToolResultBytes > 0 ? opts.maxToolResultBytes : 16 * 1024 * 1024
  /** @type {Map<number, object[]>} */
  const turns = new Map()
  let curTurn = 0
  for (const event of list) {
    const data = isObject(event.data) ? event.data : {}
    if (event.type === 'turn/start') {
      curTurn = Number.isInteger(data.turn) ? data.turn : curTurn + 1
      if (!turns.has(curTurn)) turns.set(curTurn, [])
    }
    const turn = Number.isInteger(data.turn) ? data.turn : curTurn
    // session/header 等首个 turn/start 之前的事件不属于任何 turn（⛔ 不虚增 turns）。
    if (turn <= 0) continue
    if (!turns.has(turn)) turns.set(turn, [])
    turns.get(turn).push(event)
  }
  // ① 每个 turn 是否含「真实用户消息」⇒ round +1；② 无用户消息 turn 继承上一 round。
  const roundOfTurn = new Map()
  let roundNo = 0
  const turnOrder = [...turns.keys()].sort((a, b) => a - b)
  for (const turn of turnOrder) {
    for (const event of turns.get(turn)) {
      if (!isRealUserRoundMessageEvent(event)) continue
      roundNo += 1
      roundOfTurn.set(turn, roundNo)
      break
    }
  }
  let lastRound = 0
  const effRound = new Map()
  for (const turn of turnOrder) {
    const rn = roundOfTurn.get(turn)
    if (rn !== undefined) lastRound = rn
    effRound.set(turn, lastRound)
  }
  const roundsMap = new Map()
  const ensure = (round) => {
    if (!roundsMap.has(round)) {
      roundsMap.set(round, { round, turns: [], seqMin: Infinity, seqMax: 0, items: [], users: [], assistants: [] })
    }
    return roundsMap.get(round)
  }
  for (const turn of turnOrder) {
    const round = effRound.get(turn)
    if (round === undefined || round === 0) continue
    const row = ensure(round)
    row.turns.push(turn)
    for (const event of turns.get(turn)) {
      const data = isObject(event.data) ? event.data : {}
      const seq = Number.isInteger(event.seq) ? event.seq : 0
      if (seq < row.seqMin) row.seqMin = seq
      if (seq > row.seqMax) row.seqMax = seq
      const kind = typeof data.source?.kind === 'string' ? data.source.kind : ''
      if (event.type === 'user/message') {
        const text = userTextOf(data)
        if (textOf(text) === '') continue
        row.items.push({ seq, type: 'user', kind, text })
        if (kind === CONTEXT_ROUND_SOURCE_KIND) row.users.push({ seq, time: Number.isFinite(event.time) ? event.time : null, text })
      } else if (event.type === 'assistant/message') {
        const { thinking, reply } = assistantTextOf(data)
        if (thinking === '' && reply === '') continue
        row.items.push({ seq, type: 'assistant', thinking, reply })
        row.assistants.push({ seq, time: Number.isFinite(event.time) ? event.time : null, thinking, reply })
      } else if (event.type === 'tool/call') {
        const name = typeof data.name === 'string' ? data.name : (typeof data.tool === 'string' ? data.tool : '')
        row.items.push({ seq, type: 'tool-call', name, input: clip(data.input ?? data.args ?? data.params ?? {}, CONTEXT_TOOL_INPUT_MAX_CHARS) })
      } else if (event.type === 'tool/result') {
        const payload = JSON.stringify(data)
        const bytes = Buffer.byteLength(payload ?? '', 'utf8')
        if (fullTier) {
          const raw = payload.length > maxToolResultBytes ? `${payload.slice(0, maxToolResultBytes)}…[全量档截断：原 ${bytes}B，上限 ${maxToolResultBytes}B]` : payload
          row.items.push({ seq, type: 'tool-result', bytes, payload: raw, truncated: payload.length > maxToolResultBytes })
        } else {
          row.items.push({ seq, type: 'tool-result-marker', bytes, note: '工具结果原文见会话日志同 seq（A 档不复制 payload）' })
        }
      } else if (INFO_JSON_TYPES.has(event.type)) {
        row.items.push({ seq, type: event.type, text: clip(data, CONTEXT_INFO_JSON_MAX_CHARS) })
      } else if (!SKIP_EVENT_TYPES.has(event.type)) {
        row.items.push({ seq, type: event.type, text: clip(data, CONTEXT_OTHER_EVENT_MAX_CHARS) })
      }
    }
  }
  const rounds = [...roundsMap.values()].sort((a, b) => a.round - b.round)
  const seqMin = rounds.length > 0 ? rounds[0].seqMin : 0
  const seqMax = rounds.length > 0 ? rounds[rounds.length - 1].seqMax : 0
  return {
    ok: true,
    rounds,
    turns: turns.size,
    stats: {
      events: list.length,
      turns: turns.size,
      rounds: rounds.length,
      items: rounds.reduce((sum, row) => sum + row.items.length, 0),
      seqRange: [seqMin, seqMax],
      roundsWithoutTurns: 0,
    },
  }
}

// ---------------------------------------------------------------------------
// ③ 入 scope 归属判断：机械候选（唯一链号 + 精确路径/任务键）＋ lead 二次判断
// ---------------------------------------------------------------------------

/**
 * 从 state 收归属面：链/票/scope item 的 contextRefs、ticketId、任务键（T-*.md 文件名）。
 * @param {object} state
 * @returns {{owners:object[], taskKeys:string[], refPaths:string[]}}
 */
export function ownershipOfState(state) {
  const s = isObject(state) ? state : {}
  const owners = []
  const pushOwner = (row) => {
    const refs = asArray(row.refs).map(normalizeRefText).filter((ref) => ref !== '')
    if (refs.length === 0 && !row.chainId && !row.ticketId) return
    owners.push({ ...row, refs })
  }
  for (const [chainId, chain] of Object.entries(isObject(s.chains) ? s.chains : {})) {
    if (!isObject(chain)) continue
    pushOwner({ key: `chain:${chainId}`, chainId, refs: asArray(chain.contextRefs) })
    for (const [index, task] of asArray(chain.tasks).entries()) {
      if (!isObject(task)) continue
      pushOwner({
        key: `chain:${chainId}#task${index}`,
        chainId,
        refs: [...asArray(chain.contextRefs), ...asArray(task.contextRefs)],
      })
    }
  }
  for (const [ticketId, ticket] of Object.entries(isObject(s.tickets) ? s.tickets : {})) {
    if (!isObject(ticket)) continue
    pushOwner({ key: `ticket:${ticketId}`, ticketId, ...(textOf(ticket.chainId) !== '' ? { chainId: textOf(ticket.chainId) } : {}), refs: asArray(ticket.contextRefs) })
  }
  for (const scope of asArray(s.scopes)) {
    if (!isObject(scope)) continue
    for (const item of asArray(scope.items)) {
      if (!isObject(item)) continue
      pushOwner({
        key: `scope:${textOf(scope.id)}/${textOf(item.key)}`,
        ...(textOf(scope.id) !== '' ? { scopeId: textOf(scope.id) } : {}),
        ...(textOf(item.key) !== '' ? { scopeItemKey: textOf(item.key) } : {}),
        ...(textOf(item.chainId) !== '' ? { chainId: textOf(item.chainId) } : {}),
        ...(textOf(item.ticketId) !== '' ? { ticketId: textOf(item.ticketId) } : {}),
        refs: asArray(item.contextRefs),
      })
    }
  }
  const taskKeys = new Set()
  const refPaths = new Set()
  for (const owner of owners) {
    for (const ref of owner.refs) {
      refPaths.add(ref)
      const match = ref.match(TASK_FILE_KEY_RE)
      if (match) taskKeys.add(match[1])
    }
    if (owner.ticketId) taskKeys.add(owner.ticketId)
    if (owner.scopeItemKey) taskKeys.add(owner.scopeItemKey)
  }
  return { owners, taskKeys: [...taskKeys].sort(), refPaths: [...refPaths].sort() }
}

/** 轮内可搜索文本（用户/助手/工具入参/信息事件；工具结果 marker 不算内容）。 */
function searchableTextOf(round) {
  const parts = []
  for (const item of asArray(round?.items)) {
    if (item.type === 'user') parts.push(item.text)
    else if (item.type === 'assistant') parts.push(item.thinking, item.reply)
    else if (item.type === 'tool-call') parts.push(item.name, item.input)
    else if (typeof item.text === 'string') parts.push(item.text)
  }
  return parts.join('\n')
}

/** 精确 token 匹配（尾随不得续写字母数字/下划线/点/连字符——防 `T-P3.md.bak` 被误认）。
 *  `strictPath`=true 时前导也不得是路径分隔符（路径必须从自身起点精确出现，⛔ 嵌套/前缀匹配）。 */
function containsTaskToken(lowerText, token, { strictPath = false } = {}) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  if (escaped === '') return false
  const lead = strictPath ? '[^a-z0-9_.\\-\\/\\\\]' : '[^a-z0-9_.\\-]'
  return new RegExp(`(^|${lead})${escaped.toLowerCase()}([^a-z0-9_.\\-\\/\\\\]|$)`, 'i').test(lowerText)
}

/**
 * 机械候选：对每个 round 找**唯一链号** + **精确路径/任务键**匹配（⛔ 目录前缀模糊）。
 * @param {object[]} rounds
 * @param {{owners:object[], taskKeys:string[], refPaths:string[]}} ownership
 * @returns {{ok:true, rounds:object[], summary:object}}
 */
export function roundAttributionCandidates(rounds, ownership) {
  const own = isObject(ownership) ? ownership : { owners: [], taskKeys: [], refPaths: [] }
  const refs = asArray(own.refPaths).map((ref) => ({ raw: ref, key: pathKey(ref) })).filter((row) => row.key !== '')
  const taskKeys = asArray(own.taskKeys).map((key) => ({ raw: key, key: pathKey(key) })).filter((row) => row.key !== '')
  const byOwnerKey = new Map(asArray(own.owners).map((owner) => [owner.key, owner]))
  const rows = []
  for (const round of asArray(rounds)) {
    const text = searchableTextOf(round)
    const lower = text.toLowerCase()
    // 反斜杠分隔符归一（Windows 路径写法也能精确匹配；⛔ 不因此放宽为前缀/目录匹配）。
    const lowerNorm = lower.replace(/\\/g, '/')
    const chainIds = [...new Set(text.match(CHAIN_ID_RE) ?? [])].sort()
    const matches = []
    const matchedOwners = new Set()
    for (const ref of refs) {
      // 路径：严格起点匹配（⛔ 目录前缀/嵌套路径；尾随不得续写 `.bak` 等）。
      if (!containsTaskToken(lowerNorm, ref.key, { strictPath: true })) continue
      for (const owner of asArray(own.owners)) {
        if (asArray(owner.refs).some((row) => pathKey(row) === ref.key)) {
          matchedOwners.add(owner.key)
          matches.push({ kind: 'path', value: ref.raw, ownerKey: owner.key, ...(owner.chainId === undefined ? {} : { chainId: owner.chainId }) })
        }
      }
    }
    for (const key of taskKeys) {
      if (!containsTaskToken(lower, key.key)) continue
      for (const owner of asArray(own.owners)) {
        const ownerKeys = [owner.ticketId, owner.scopeItemKey, ...asArray(owner.refs).map((ref) => {
          const match = normalizeRefText(ref).match(TASK_FILE_KEY_RE)
          return match ? match[1] : ''
        })].filter((row) => typeof row === 'string' && row !== '')
        if (!ownerKeys.some((row) => pathKey(row) === key.key)) continue
        matchedOwners.add(owner.key)
        matches.push({ kind: 'taskKey', value: key.raw, ownerKey: owner.key, ...(owner.chainId === undefined ? {} : { chainId: owner.chainId }) })
      }
    }
    const chainId = chainIds.length === 1 ? chainIds[0] : undefined
    const uniqueMatches = []
    const seenMatches = new Set()
    for (const match of matches) {
      const id = `${match.kind}|${match.value}|${match.ownerKey}`
      if (seenMatches.has(id)) continue
      seenMatches.add(id)
      uniqueMatches.push(match)
    }
    rows.push({
      round: round.round,
      seqMin: round.seqMin,
      seqMax: round.seqMax,
      chainIds,
      ...(chainId === undefined ? {} : { chainId }),
      ambiguousChain: chainIds.length > 1,
      matches: uniqueMatches,
      ownerKeys: [...matchedOwners].sort(),
    })
  }
  return {
    ok: true,
    rounds: rows,
    summary: {
      rounds: rows.length,
      withUniqueChain: rows.filter((row) => row.chainId !== undefined).length,
      ambiguous: rows.filter((row) => row.ambiguousChain === true).length,
      withPathOrTaskKey: rows.filter((row) => row.matches.length > 0).length,
      unattributed: rows.filter((row) => row.chainId === undefined && row.matches.length === 0).length,
    },
  }
}

/**
 * 合并「机械候选 + lead 二次判断」→ 每任务 rounds（带来源标注）。
 * - 机械候选：唯一链号 ⇒ 归该链全部任务；精确路径/任务键 ⇒ 归匹配 owner 对应任务；
 * - lead 判断：mapping 叶子 leadRounds（人工 rounds）优先/并集；
 * - 判不了 ⇒ 不进任何任务（无归属，3 轮/3h 时间地板保护）。
 * - 早期版本 B1：遍历 = scope 一级（scope→chain→ticket）+ legacy 最后；输出行带树地址供导出/审计。
 * @param {{mapping:object, candidates:object, state?:object}} input
 * @returns {{tasks:object[], unattributedRounds:number[], notes:object[]}}
 */
export function mergeAttribution(input = {}) {
  const i = isObject(input) ? input : {}
  const mapping = normalizeContextMapping(i.mapping).mapping
  const candidates = isObject(i.candidates) ? i.candidates : { rounds: [] }
  const owners = ownershipOfState(i.state).owners
  const ownersByKey = new Map(owners.map((owner) => [owner.key, owner]))
  const candidateByRound = new Map(asArray(candidates.rounds).map((row) => [row.round, row]))
  const taskOwnerKeys = (key, task) => {
    const keys = new Set()
    if (task.chainId !== undefined) keys.add(`chain:${task.chainId}`)
    if (task.ticketId !== undefined) keys.add(`ticket:${task.ticketId}`)
    if (task.scopeId !== undefined && task.scopeItemKey !== undefined) keys.add(`scope:${task.scopeId}/${task.scopeItemKey}`)
    for (const owner of owners) {
      if (task.chainId !== undefined && owner.chainId === task.chainId) keys.add(owner.key)
      if (task.scopeId !== undefined && owner.scopeId === task.scopeId && (task.scopeItemKey === undefined || owner.scopeItemKey === task.scopeItemKey)) keys.add(owner.key)
      if (task.ticketId !== undefined && owner.ticketId === task.ticketId) keys.add(owner.key)
    }
    return keys
  }
  const tasks = []
  const assigned = new Set()
  for (const task of flattenContextTasks(mapping)) {
    const key = task.key
    const ownerKeys = taskOwnerKeys(key, task)
    const mechanicalRounds = []
    for (const round of asArray(candidates.rounds)) {
      let hit = false
      if (round.chainId !== undefined && task.chainId !== undefined && round.chainId === task.chainId) hit = true
      if (!hit) hit = asArray(round.matches).some((match) => ownerKeys.has(match.ownerKey))
      // 机械候选未命中但 round 的唯一链号所属链有任务键匹配 ⇒ 不再放宽（⛔ 目录/前缀模糊）。
      if (hit) mechanicalRounds.push(round.round)
    }
    const leadRounds = sortedUniqueInts([...asArray(task.rounds), ...sortedUniqueInts(task.leadRounds)])
    const rounds = sortedUniqueInts([...mechanicalRounds, ...leadRounds])
    for (const round of rounds) assigned.add(round)
    tasks.push({
      key,
      desc: task.desc,
      address: task.address,
      node: task.node,
      ...(task.chainId === undefined ? {} : { chainId: task.chainId }),
      ...(task.scopeId === undefined ? {} : { scopeId: task.scopeId }),
      ...(task.scopeItemKey === undefined ? {} : { scopeItemKey: task.scopeItemKey }),
      ...(task.ticketId === undefined ? {} : { ticketId: task.ticketId }),
      rounds,
      attribution: {
        mechanicalRounds: sortedUniqueInts(mechanicalRounds),
        leadRounds,
        rounds,
        /** 每轮来源标注（A 档 md 头部「带归属标注」用）。 */
        byRound: Object.fromEntries(rounds.map((round) => [round, {
          mechanical: mechanicalRounds.includes(round),
          lead: leadRounds.includes(round),
          ownerKeys: [...(candidateByRound.get(round)?.ownerKeys ?? [])],
          ...(candidateByRound.get(round)?.chainId === undefined ? {} : { chainId: candidateByRound.get(round).chainId }),
        }])),
      },
      status: task.status,
      /** 人工维护的相关文件指针（渲染进 md 头部「相关文件指针」；导出产物另记 exports）。 */
      files: clone(task.files ?? []),
    })
  }
  const allRounds = asArray(candidates.rounds).map((row) => row.round)
  const unattributedRounds = allRounds.filter((round) => !assigned.has(round)).sort((a, b) => a - b)
  return {
    tasks,
    unattributedRounds,
    notes: {
      policy: '无归属 rounds 不进任何任务（M 压缩 3 轮/3h 时间地板保护）；机械候选只认唯一链号+精确路径/任务键（⛔ 目录前缀模糊）。',
      ownerCount: ownersByKey.size,
      mappingVersion: CONTEXT_MAPPING_VERSION,
    },
  }
}

// ---------------------------------------------------------------------------
// A 档 / 全量档渲染（确定性=重跑字节一致）
//
// 早期版本 F5 Ring1（Q37-Q1；按用户要求）：
// **A 档口径收窄** —— 只收「真实用户消息逐字（user/message + source.kind==='user'）＋
// 助手思考/回复全文（assistant/message）」；注入/工具调用/工具结果/子代理消息/调度事件**不进 A 档**；
// 全量档（`tier:'full'`）才含全部信息事件 + 工具结果原文。过滤**单源**＝`contextRoundItemsForTier`
// （渲染/轮头 items 计数共用本函数；mutation 放宽任一类 ⇒ A 档断言红）。
// ---------------------------------------------------------------------------

/**
 * 按档位过滤整轮 items（**渲染过滤单源**；导出器 / 生成器 / 测试共用）。
 * - `a`（默认）：仅 `type==='user' && kind==='user'`（真实用户逐字）与 `type==='assistant'`（思考/回复全文）；
 * - `full`：全部 items 原样（含 tool-call / tool-result payload / 子代理消息 / 注入 / 调度事件）。
 * @param {object[]} items
 * @param {'a'|'full'} [tier]
 * @returns {object[]}
 */
export function contextRoundItemsForTier(items, tier = 'a') {
  const rows = asArray(items)
  if (tier === 'full') return rows
  return rows.filter((item) => isObject(item) && (item.type === 'assistant' || (item.type === 'user' && item.kind === CONTEXT_ROUND_SOURCE_KIND)))
}

// ---------------------------------------------------------------------------
// task-spec 正文段（2026-12-02 授权范围「scope/item ctx 正文落盘（与轮次解耦）」）
//
// 口径（用户原话「正文应该直接裁出来存着，不是现在注入时现场拼接」）：
//  - **正文来源＝任务本体**（`item.title` 主源 / 映射 leaf `desc` 补充 / 授权文档与各指针只写**指针**）；
//    ⛔ 依赖轮次：映射 rounds 为空或无效时正文**照出**，只是没有附录（⛔ 报错、⛔ 写「轮 N 不存在」）。
//  - 版式：`# 轮 0（task-spec，无轮次正文）` 作**正文段头**——`context-inject.js#splitRoundSegmentsOf`
//    只认行首 `^# 轮 (\d+)`，故必须用该形态才能被既有注入侧识别为 A 档正文；**⛔ 不改注入侧**。
//  - 开关：`taskSpec` 给出且 `commit===true` 才渲染（缺省 ⇒ 旧字节逐字不变，既有断言零改动）。
// ---------------------------------------------------------------------------

/** task-spec 正文段头（固定；`轮 0` 是保留号，不占用真实会话轮次）。 */
export const TASK_SPEC_ROUND_HEAD = '# 轮 0（task-spec，无轮次正文）'

/**
 * **秘书手写维护**标记（2026-12-02 lead 裁定 C）：`_scope.md` 含该段头 ⇒ 视为秘书维护，⛔ 被自动覆盖。
 * 与 `TASK_SPEC_ROUND_HEAD` 同形（都能被注入侧识别为 A 档正文段），但语义是「人工正文，勿覆盖」。
 */
export const SECRETARY_SPEC_HEAD = '# 轮 0（task-spec · 秘书手写）'

/** 正文段字段标签（按此顺序输出；确定性）。 */
const TASK_SPEC_SECTIONS = Object.freeze([
  Object.freeze({ tag: '任务', heading: '##' }),
  Object.freeze({ tag: '描述', heading: '###' }),
  Object.freeze({ tag: '验收', heading: '###' }),
  Object.freeze({ tag: '边界', heading: '###' }),
  Object.freeze({ tag: '交付', heading: '###' }),
  Object.freeze({ tag: '指针', heading: '###' }),
  Object.freeze({ tag: '状态', heading: '###' }),
])

/**
 * 归一名 single-line 值（正文段用：去首尾空白、压掉换行 ⇒ 每字段一行，不破坏 md 结构）。
 * @param {unknown} value
 * @returns {string}
 */
function taskSpecLineOf(value) {
  const text = typeof value === 'string' ? value : (textOf(value) || '')
  return text.replace(/\s*\r?\n\s*/g, ' ').trim()
}

/**
 * 归一 task-spec 正文输入（纯函数；永不抛）。
 *
 * 允许字段：`title` / `desc` / `acceptance` / `boundaries`（兼容别名 `边界`）/ `delivery` /
 * `pointers`（字符串数组）/ `status`；其余忽略。全部经 `taskSpecLineOf`（每字段一行）。
 *
 * @param {unknown} raw
 * @returns {{title:string, desc:string, acceptance:string, boundaries:string, delivery:string, pointers:string[], status:string, verbatim:string[], present:boolean}}
 */
export function normalizeTaskSpecOf(raw) {
  const out = { title: '', desc: '', acceptance: '', boundaries: '', delivery: '', pointers: [], status: '', verbatim: [], present: false }
  if (!isObject(raw)) return out
  out.title = taskSpecLineOf(raw.title)
  out.desc = taskSpecLineOf(raw.desc)
  out.acceptance = taskSpecLineOf(raw.acceptance)
  out.boundaries = taskSpecLineOf(raw.boundaries ?? raw['边界'])
  out.delivery = taskSpecLineOf(raw.delivery)
  out.status = taskSpecLineOf(raw.status)
  const pointers = asArray(raw.pointers).map((row) => taskSpecLineOf(row)).filter((row) => row !== '')
  out.pointers = [...new Set(pointers)]
  // 段落原文（多行；**不压成一行**——md 表格/列表逐行保留才有判别力；去尾空白、去首尾空行）
  out.verbatim = asArray(raw.verbatim)
    .map((row) => String(textOf(row)).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n').map((line) => line.replace(/\s+$/, '')).join('\n'))
    .map((row) => row.replace(/^\n+/, '').replace(/\s+$/, ''))
    .filter((row) => row !== '')
  out.present = [out.title, out.desc, out.acceptance, out.boundaries, out.delivery, out.status].some((row) => row !== '') || out.pointers.length > 0 || out.verbatim.length > 0
  return out
}

/**
 * 渲染 task-spec 正文段（纯函数；确定性=同输入同字节；无时间戳）。
 *
 * 输出形态（`# 轮 0` 起，到行尾）：
 * ```
 * # 轮 0（task-spec，无轮次正文）
 * ## [任务] <title>
 * ### [描述]  <desc>
 * ### [验收]  <acceptance>
 * ### [边界]  <boundaries>
 * ### [交付]  <delivery>
 * ### [指针]  - p1 / - p2
 * ### [状态]  <status>
 * ```
 * 空字段**整段省略**（⛔ 写空标题/⛔ 写占位）；全空 ⇒ 返回 `''`（调用方按「无正文」处理）。
 *
 * @param {unknown} rawSpec
 * @returns {string}
 */
export function renderTaskSpecSectionOf(rawSpec) {
  const spec = normalizeTaskSpecOf(rawSpec)
  if (spec.present !== true) return ''
  const lines = [TASK_SPEC_ROUND_HEAD]
  const fields = new Map([
    ['任务', spec.title],
    ['描述', spec.desc],
    ['验收', spec.acceptance],
    ['边界', spec.boundaries],
    ['交付', spec.delivery],
  ])
  for (const section of TASK_SPEC_SECTIONS) {
    if (section.tag === '指针') {
      if (spec.pointers.length === 0) continue
      lines.push(`${section.heading} [指针]`)
      lines.push('')
      for (const pointer of spec.pointers) lines.push(`- ${pointer}`)
      continue
    }
    if (section.tag === '状态') {
      if (spec.status === '') continue
      lines.push(`${section.heading} [状态] ${spec.status}`)
      continue
    }
    const value = fields.get(section.tag) ?? ''
    if (value === '') continue
    lines.push(`${section.heading} [${section.tag}] ${value}`)
  }
  // 来源文档段落原文（2026-12-03 R1）：`### [验收]` 之后逐行缩进 4 空格
  // ⇒ ①注入侧只认 `^# 轮 N`，`###` 不切段；②md 渲染器把它当缩进代码块，**逐字保留**原文（不吞行）；
  //   ③`### [验收] <单行原文>` 的旧形态字节零变化（既有断言 m150-01 依赖该形态）。
  if (spec.verbatim.length > 0) {
    if (spec.acceptance !== '') {
      for (const line of spec.verbatim) lines.push(`    ${line}`.replace(/\s+$/, ''))
    } else {
      lines.push('### [验收]')
      lines.push('')
      for (const line of spec.verbatim) lines.push(`    ${line}`.replace(/\s+$/, ''))
    }
  }
  return lines.join('\n')
}

/**
 * 渲染任务 md（确定性）。
 *
 * 档位：
 *  - `tier:'a'`（默认）＝A 档：仅真实用户消息 + 助手思考/回复全文（`contextRoundItemsForTier` 单源过滤）；
 *  - `tier:'full'`＝全量档：全部信息事件 + 工具结果原文内联。
 * 骨架/初稿（早期版本 F5 Ring1）：`draft:true` ⇒ 标题加「· 初稿」+「待 lead 调整」行；
 * `bindRange:{from,to,rounds}` ⇒ 写「绑定区间」行（区间为空=空骨架，合法）；`sessionId` ⇒ 写会话行（Q7）。
 *
 * task-spec 正文段（2026-12-02）：`taskSpec` + `commit:true` ⇒ 在元信息头之后、轮循环之前插入
 * `# 轮 0（task-spec，无轮次正文）` 段（正文＝任务本体）；映射里查不到的轮**不再写占位注释**，
 * 只把轮号记进返回体 `trace`（调用方可审计/落 trace）。**缺省（`commit` 非 true）⇒ 旧字节逐字不变**。
 *
 * @param {{task:object, rounds:object[], tier?:'a'|'full', workspace?:string, draft?:boolean,
 *          bindRange?:{from?:number,to?:number,rounds?:number[]}, sessionId?:string,
 *          taskSpec?:object, commit?:boolean}} input
 * @returns {{key:string, text:string, trace?:object}} `commit:true` 时附 `trace:{missingRounds:number[], taskSpec:boolean}`
 */
export function renderContextTaskMarkdown(input = {}) {
  const i = isObject(input) ? input : {}
  const task = isObject(i.task) ? i.task : { key: 'unknown' }
  const tier = i.tier === 'full' ? 'full' : 'a'
  const draft = i.draft === true
  const bindRange = isObject(i.bindRange) ? i.bindRange : null
  const sessionId = textOf(i.sessionId)
  const rounds = asArray(i.rounds)
  const roundByNo = new Map(rounds.map((round) => [round.round, round]))
  const attribution = isObject(task.attribution) ? task.attribution : {}
  const assigned = sortedUniqueInts(attribution.rounds ?? task.rounds)
  const hasRoundRefs = Array.isArray(i.roundRefs)
  // 2026-12-02 task-spec 正文段（`commit:true` 才生效；缺省 ⇒ 旧字节逐字不变）。
  const commit = i.commit === true
  const taskSpecSection = commit ? renderTaskSpecSectionOf(i.taskSpec) : ''
  // 环A 打回 B2：区间形态重渲染时保留既有 `# 轮 0` 正文段（ack 路径无 taskSpec；⛔ 内容丢）。
  const bodySectionLines = asArray(i.bodySectionLines).filter((line) => typeof line === 'string')
  const missingRounds = []
  const parts = []
  parts.push(`# ctx · ${task.key}（${tier === 'full' ? '全量档' : 'A 档'}${draft ? ' · 初稿' : ''}）`)
  parts.push('')
  parts.push(`> 任务：${task.desc || `（未填写 desc；请在 ${CONTEXT_MAPPING_REL} 维护）`}`)
  const owners = [task.chainId ? `chain ${task.chainId}` : '', task.scopeId ? `scope ${task.scopeId}${task.scopeItemKey ? ` / item ${task.scopeItemKey}` : ''}` : '', task.ticketId ? `ticket ${task.ticketId}` : ''].filter((row) => row !== '')
  parts.push(`> 归属：${owners.length > 0 ? owners.join('｜') : '（无链/scope 归属；按任务键维护）'}`)
  parts.push(`> 相关轮次：${assigned.length > 0 ? assigned.join(', ') : '（无）'}${hasRoundRefs ? '（区间引用；正文单源=scope 全量 A 档，按区间切片）' : '（整轮全文，未提炼；同一轮可能被多个任务共享）'}`)
  if (draft) parts.push('> 初稿：待秘书调整（代码只生成骨架/增量；归属判断归秘书；⛔ 不自动 ack）')
  if (bindRange !== null) {
    const from = Number.isInteger(bindRange.from) ? bindRange.from : 0
    const to = Number.isInteger(bindRange.to) ? bindRange.to : 0
    const rangeRounds = sortedUniqueInts(bindRange.rounds)
    parts.push(rangeRounds.length > 0
      ? `> 绑定区间：R${from}–R${to}（未归属区间；初稿，秘书调整后才算确认）`
      : '> 绑定区间：（空区间——无未归属轮次；空骨架合法，待秘书调整）')
  }
  if (sessionId !== '') parts.push(`> 会话：${sessionId}`)
  const mechanical = sortedUniqueInts(attribution.mechanicalRounds)
  const lead = sortedUniqueInts(attribution.leadRounds)
  if (mechanical.length > 0 || lead.length > 0) {
    parts.push(`> 归属标注：机械候选=[${mechanical.join(', ')}]；秘书判断=[${lead.join(', ')}]`)
  }
  const pointers = asArray(task.files).map((file) => (typeof file === 'string' ? file : file.path)).filter((row) => typeof row === 'string' && row !== '')
  if (pointers.length > 0) {
    parts.push('> 相关文件指针：')
    for (const pointer of pointers) parts.push(`> - ${pointer}`)
  }
  parts.push(`> 档位：${tier === 'full' ? '**全量档**（全部信息事件 + 工具结果原文内联；按需生成；⛔ 与 A 档不混）' : '**A 档**＝仅真实用户消息逐字 + 助手思考/回复全文（Q37-Q1 / 用户 R731）；注入/工具调用/工具结果/子代理消息/调度事件不进本档（全量档 tier:\'full\' 另存）'}`)
  parts.push(`> 生成：context-export.js（自动整轮渲染；映射表 ${CONTEXT_MAPPING_REL}）`)
  parts.push('')
  // task-spec 正文段（`commit:true`）：正文＝任务本体，**与轮次无关**；无有效 rounds 时这就是全部正文。
  if (taskSpecSection !== '') {
    parts.push(taskSpecSection)
    parts.push('')
  } else if (bodySectionLines.length > 0) {
    // 既有正文段逐字保留（⛔ 丢；区间表在正文段之后）。
    for (const line of bodySectionLines) parts.push(line)
    parts.push('')
  }
  // 环A（T-20261206-682）：**区间引用形态** —— 给 `roundRefs` 时不再复制轮正文，只写区间表 + full-A 指针。
  // 缺省（无 `roundRefs`）⇒ 旧字节逐字不变（既有 assert 零改动）。
  const roundRefs = Array.isArray(i.roundRefs) ? i.roundRefs.filter(isObject) : null
  if (roundRefs !== null) {
    const fullCtx = isObject(i.fullCtx) ? i.fullCtx : null
    parts.push('---')
    parts.push('')
    parts.push('## [轮次区间] 正文单源：scope 全量 A 档（本文件不复制正文；导出时按区间切片）')
    parts.push('')
    parts.push('| # | 会话 | 轮 | seq 区间 | turn | 状态 |')
    parts.push('|---|---|---|---|---|---|')
    roundRefs.forEach((ref, index) => {
      const sessionCell = textOf(ref.sessionId) === '' ? '?' : textOf(ref.sessionId)
      const seqCell = Number.isInteger(ref.seqMin) && ref.seqMin > 0 ? `${ref.seqMin}–${ref.seqMax}` : '?'
      const turnCell = ref.turn === null || ref.turn === undefined ? '?' : String(ref.turn)
      const status = roundRefStatusOf(ref.status)
      parts.push(`| ${index + 1} | ${sessionCell} | ${ref.roundNo} | ${seqCell} | ${turnCell} | ${status} |`)
    })
    parts.push('')
    if (fullCtx !== null && textOf(fullCtx.path) !== '') {
      parts.push(`> 正文：${textOf(fullCtx.path)}${textOf(fullCtx.sha256) === '' ? '（生成中；导出时按上表切片）' : `（sha256=${textOf(fullCtx.sha256)}）`}`)
    }
    const missing = roundRefs.filter((ref) => roundRefStatusOf(ref.status) !== 'ok')
    if (missing.length > 0) {
      parts.push(`> 缺轮：${missing.map((ref) => `${textOf(ref.sessionId) || '?'}#${ref.roundNo}（${roundRefStatusOf(ref.status)}）`).join('；')}（⛔ 不编造正文）`)
    }
    // 打回 B2：切区间形态时**未解析轮保留既有 `# 轮 N` 全文**（⛔ 用 `?` 指针覆盖正文 ⇒ 内容保全）。
    const legacyRounds = asArray(i.legacyRounds)
      .filter((row) => isObject(row) && Number.isInteger(row.roundNo) && row.roundNo > 0 && typeof row.text === 'string' && row.text.trim() !== '')
    if (legacyRounds.length > 0) {
      parts.push(`> 保留旧全文：${legacyRounds.map((row) => `R${row.roundNo}`).join('、')}（区间未解析；⛔ 不丢既有正文）`)
      parts.push('')
      for (const legacy of legacyRounds) {
        parts.push(legacy.text)
        parts.push('')
      }
    }
    parts.push(`> 说明：seq 为会话内序号，跨会话不可比；\`# 轮 N\` 正文由全量档按上表切片${legacyRounds.length === 0 ? '，本文件不含正文' : '；未解析轮保留旧全文（见上）'}。`)
    parts.push('')
    const text = parts.join('\n')
    return commit
      ? { key: task.key, text, trace: { missingRounds: [], taskSpec: taskSpecSection !== '', intervalRefs: roundRefs.length, legacyRounds: legacyRounds.length } }
      : { key: task.key, text }
  }
  for (const roundNumber of assigned) {
    const round = roundByNo.get(roundNumber)
    if (round === undefined) {
      // `commit:true`：⛔ 不写「轮 N 不存在」占位（用户：正文不依赖轮次）——只记 trace 一行，正文照出。
      if (commit) { missingRounds.push(roundNumber); continue }
      parts.push(`<!-- 轮 ${roundNumber} 不存在（映射越界；请在映射表修正，⛔ 不静默忽略） -->`)
      parts.push('')
      continue
    }
    const visibleItems = contextRoundItemsForTier(round.items, tier)
    parts.push('---')
    parts.push('')
    const seqText = Number.isFinite(round.seqMin) && Number.isFinite(round.seqMax) ? `seq ${round.seqMin}–${round.seqMax}` : 'seq ?'
    const turnText = asArray(round.turns).length > 0 ? `turns ${round.turns[0]}–${round.turns[round.turns.length - 1]}` : 'turns ?'
    const mark = attribution.byRound?.[roundNumber]
    const markText = isObject(mark) ? `；归属=${[mark.mechanical ? '机械' : '', mark.lead ? '秘书' : ''].filter((row) => row !== '').join('+') || '映射'}${mark.chainId ? `（链 ${mark.chainId}）` : ''}` : ''
    parts.push(`# 轮 ${round.round}（${seqText}，${turnText}，items ${visibleItems.length}${markText}）`)
    parts.push('')
    for (const item of visibleItems) {
      if (item.type === 'user') {
        const label = item.kind !== undefined && item.kind !== 'user' && item.kind !== '' ? `｜${item.kind}` : ''
        parts.push(`## [用户${label}] seq=${item.seq}`)
        parts.push('')
        parts.push(item.text)
        parts.push('')
      } else if (item.type === 'assistant') {
        parts.push(`## [助手] seq=${item.seq}`)
        if (textOf(item.thinking) !== '') { parts.push(''); parts.push('### [思考]'); parts.push(''); parts.push(item.thinking) }
        if (textOf(item.reply) !== '') { parts.push(''); parts.push('### [回复]'); parts.push(''); parts.push(item.reply) }
        parts.push('')
      } else if (item.type === 'tool-call') {
        parts.push(`## [工具调用] seq=${item.seq} ${item.name ?? ''}`)
        parts.push('')
        parts.push('```')
        parts.push(item.input ?? '')
        parts.push('```')
        parts.push('')
      } else if (item.type === 'tool-result') {
        parts.push(`## [工具结果｜全量档] seq=${item.seq}（${item.bytes} B${item.truncated === true ? '；已按 fullTierMaxBytesPerFile 截断并标注' : ''}）`)
        parts.push('')
        parts.push('```')
        parts.push(item.payload ?? '')
        parts.push('```')
        parts.push('')
      } else if (item.type === 'tool-result-marker') {
        parts.push(`## [工具结果] seq=${item.seq}（${item.bytes} B；原文见会话日志同 seq）`)
        parts.push('')
      } else {
        parts.push(`## [${item.type}] seq=${item.seq}`)
        parts.push('')
        parts.push(item.text ?? '')
        parts.push('')
      }
    }
  }
  const text = parts.join('\n')
  // `commit:true` 才返回 trace（缺省 ⇒ 返回体逐字不变，调用方零感知）。
  return commit ? { key: task.key, text, trace: { missingRounds, taskSpec: taskSpecSection !== '' } } : { key: task.key, text }
}

// ---------------------------------------------------------------------------
// 来源文档 item 段落解析（2026-12-03 R1 / K2 补全「验收」正文）
//
// 口径（授权 `docs/授权范围-2026-12-02-ctx正文落盘.md` §三-1「item md 含任务标题/描述/验收」；
// 秘书 Q1 裁定「解析不到的留空 + 指针，⛔ 编造」）：
//  - 来源＝`scope.sourcePath` 指向的 **授权文档原文**（只读；⛔ 写回、⛔ 联网）；
//  - 定位＝**按 item key 精确定位**（⛔ 跨 item 猜测、⛔ 位置启发式兜底）：
//    ① `### <key> <title>` / `### **[key] <title>**` 小节体（到下一个同级或更高级标题为止）；
//    ② `| <key> | 任务 | … |` 表格行（到该表结束）；`## 三、验收` / `## 三、验收：<key>` 等
//       「验收」小节按**同名 item 存在性**绑定（同名 items ≠ 1 ⇒ 全部不取）；
//  - 确定性：同输入同字节（无时间戳/无随机）；失败一律返回 `ok:false`（调用方留空，⛔ 抛）。
// ---------------------------------------------------------------------------

/** 小节标题行（ATX；至多 6 级；无 `#` 前缀 ⇒ 非标题）。 */
/* eslint-disable no-template-curly-in-string */
// 注意：本块的注释里**不使用反引号**（历史事故：注释中的反引号会延迟闭合上一行的模板字面量，
// 导致整个解析函数体被当作字符串吞掉，运行时恒返回空；见 `.superagent/tmp/ctxfix/r1-report.md`）。
/** 小节标题行（ATX；至多 6 级；无 # 前缀 ⇒ 非标题）。 */
const SOURCE_SECTION_HEAD_RE = /^(#{1,6})[ \t]+(.*)$/
/** 必填的 key 形态（与 SCOPE_CTX_TASK_KEY_RE 同形；匹配前先校验 ⇒ 无注入面）。 */
const SOURCE_ITEM_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
/** 「验收」小节标题须以此开头（三、验收 / 验收（判据） / 三、验收：K2 均命中；反验收 ⛔）。 */
const SOURCE_SECTION_ACCEPTANCE_RE = /^验收/
/** 验收：<key> 形态（key 后须为空白或行尾 ⇒ K2abc ⛔ 误绑 K2）。 */
const SOURCE_SECTION_KEY_SPLIT_RE = /^验收\s*[：:]\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*$/
/** 序号前缀（一、/3、/三. 等）。 */
const SOURCE_SECTION_ORDINAL_RE = /^[一二三四五六七八九十0-9]+([、.．]|\s)+/

/**
 * 解析来源 md 的标题结构（纯函数；忽略代码围栏内的 #）。
 * @param {string} text
 * @returns {{lines:string[], headings:Array<{at:number, level:number, title:string}>}}
 */
function sourceHeadingsOf(text) {
  const fence = String.fromCharCode(96, 96, 96)
  const lines = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const headings = []
  let inFence = false
  for (let at = 0; at < lines.length; at += 1) {
    const line = lines[at]
    if (line.trimStart().slice(0, fence.length) === fence) { inFence = !inFence; continue }
    if (inFence) continue
    const matched = SOURCE_SECTION_HEAD_RE.exec(line)
    if (matched === null) continue
    headings.push({ at, level: matched[1].length, title: matched[2].trim() })
  }
  return { lines, headings }
}

/**
 * 小节体（标题行之后 ⇒ 到下一个同级或更高级标题之前）。
 * @returns {string[]}
 */
function sourceSectionBodyOf(lines, headings, index) {
  const start = headings[index].at + 1
  const stop = headings[index].level
  let end = lines.length
  for (let next = index + 1; next < headings.length; next += 1) {
    if (headings[next].level <= stop) { end = headings[next].at; break }
  }
  return lines.slice(start, end)
}

/** 表格数据行 → 单元格数组（无表格行 ⇒ null）。 */
function sourceTableCellsOf(line) {
  const trimmed = String(line ?? '').trim()
  if (trimmed.slice(0, 1) !== '|') return null
  const inner = trimmed.slice(-1) === '|' ? trimmed.slice(1, -1) : trimmed.slice(1)
  return inner.split('|').map((cell) => cell.trim())
}

/**
 * 从来源 md 解析单个 item 的「验收/边界」原文（纯函数；确定性；永不抛）。
 *
 * 定位口径（⛔ 跨 item 猜测）：
 *  ① 标题小节：<key> <title> 或 [<key>] <title>（到下一个同级/更高级标题）⇒ 边界原文；
 *  ② 表格行 | <key> | …（取该行首格之外全部单元格）⇒ 验收原文；
 *  ③ 「验收」小节：无 key 绑定时仅当**由唯一 item 的表格行直接指向**该标题时才取（see sourceAcceptanceBindingsOf）。
 *
 * @param {{text?:string, itemKey?:string, itemKeys?:string[]}} input
 *   itemKeys＝本 scope 的**全部 item key**（表格行指向标题的绑定判定必需；缺省 ⇒ 退化为只按 key 绑定，⛔ 猜测）。
 * @returns {{ok:true, itemKey:string, acceptance:string, boundaries:string,
 *            acceptanceSource:('section'|'table'|''), boundariesSection:string, trace:string[]}
 *          | {ok:false, code:string, message:string, itemKey:string}}
 */
export function parseScopeSourceItemSectionsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const itemKey = textOf(i.itemKey).trim()
  if (itemKey === '' || !SOURCE_ITEM_KEY_RE.test(itemKey)) {
    return { ok: false, code: 'source/item-key-invalid', message: 'item key 缺失或非法（不解析；⛔ 猜）', itemKey }
  }
  const text = textOf(i.text)
  if (text.trim() === '') return { ok: false, code: 'source/text-empty', message: '来源文档为空 ⇒ 不解析（⛔ 编造）', itemKey }
  const scopeKeys = asArray(i.itemKeys).map((row) => textOf(row).trim()).filter((row) => SOURCE_ITEM_KEY_RE.test(row))

  const { lines, headings } = sourceHeadingsOf(text)
  const trace = []
  const hitKeys = []
  const acceptanceLines = []
  const boundaryLines = []
  let acceptanceSource = ''
  let sectionBoundaries = ''

  // ① 标题小节 <key> <title> / [<key>] <title>（允许 `**<key>**` 粗体包裹；后界须空白/行尾/`]`）
  const bracketForm = '[' + itemKey + ']'
  const boldKey = '**' + itemKey + '**'
  for (let index = 0; index < headings.length; index += 1) {
    const rawTitle = headings[index].title.replace(/^\*\*(.+)\*\*$/, '$1').trim()
    let after = null
    if (rawTitle === itemKey) after = ''
    else if (rawTitle.slice(0, itemKey.length + 1) === itemKey + ' ') after = rawTitle.slice(itemKey.length)
    else if (rawTitle.slice(0, bracketForm.length) === bracketForm) after = rawTitle.slice(bracketForm.length)
    else if (rawTitle.slice(0, boldKey.length) === boldKey) after = rawTitle.slice(boldKey.length)
    if (after === null) continue
    // 后界：行尾 / 空白 / `]` —— 或原文形如「**X3**」被 boldKey 匹配后紧跟正文（`**X3** 子标题` 归一后即 X3 子标题）
    if (!(after === '' || after.slice(0, 1) === ' ' || after.slice(0, 1) === '\t' || after.slice(0, 1) === ']')) continue
    hitKeys.push('h' + String(headings[index].level))
    sectionBoundaries = hitKeys.includes('h2') ? 'h2' : 'h3'
    const bodyRows = sourceSectionBodyOf(lines, headings, index)
    for (let row = 0; row < bodyRows.length; row += 1) boundaryLines.push(bodyRows[row])
  }

  // ② 表格行 | <key> | …
  // 先收集「验收」小节标题（语义名）——表格行末格若**恰好是这些标题**，该行是**指针**，
  // ⛔ 把标题名当验收正文（否则正文＝标题复读 ⇒ 等于编造）。
  const acceptanceHeads = []
  const acceptanceHeadNames = new Set()
  for (let index = 0; index < headings.length; index += 1) {
    const title = headings[index].title.replace(/^\*\*(.+)\*\*$/, '$1').trim()
    const semantic = title.replace(SOURCE_SECTION_ORDINAL_RE, '')
    if (!SOURCE_SECTION_ACCEPTANCE_RE.test(semantic)) continue
    const bound = SOURCE_SECTION_KEY_SPLIT_RE.exec(semantic)
    acceptanceHeads.push({ index, boundKey: bound === null ? '' : bound[1], semantic, title, ordinal: title.slice(0, Math.max(0, title.length - semantic.length)).trim() })
    acceptanceHeadNames.add(semantic)
    acceptanceHeadNames.add(title)
  }
  const rowsByHeadingAt = new Map()
  for (const line of lines) {
    const cells = sourceTableCellsOf(line)
    if (cells === null || cells.length === 0) continue
    const rowKey = cells[0].replace(/[\u0060\uFF40]/g, '').replace(/\*\*/g, '').trim()
    if (!SOURCE_ITEM_KEY_RE.test(rowKey)) continue
    const rest = cells.slice(1).filter((cell) => cell !== '' && !/^-{2,}$|^:{0,1}-{2,}/.test(cell))
    if (rest.length === 0) continue
    const rowText = rest.join(' | ')
    rowsByHeadingAt.set(rowKey, [...(rowsByHeadingAt.get(rowKey) ?? []), rowText])
    const pointerRow = rest.length >= 1 && acceptanceHeadNames.has(rest[0])
    if (pointerRow) continue
    if (rowKey === itemKey) {
      hitKeys.push('row')
      acceptanceLines.push(rowText)
    }
  }
  if (acceptanceLines.length > 0) acceptanceSource = 'table'

  // ③ 「验收」小节绑定：无 key 绑定 ⇒ 仅由**唯一 item 的表格行直接指向**该标题时才取（⛔ 跨 item 猜测）
  if (acceptanceHeads.length > 0 && acceptanceLines.length === 0) {
    const owners = sourceAcceptanceOwnersOf({ headings, acceptanceHeads, rowsByHeadingAt, scopeKeys })
    const own = owners.get(itemKey) ?? []
    if (own.length > 0) {
      for (const headIndex of own) {
        const bodyRows = sourceSectionBodyOf(lines, headings, headIndex)
        for (let at = 0; at < bodyRows.length; at += 1) acceptanceLines.push(bodyRows[at])
      }
      acceptanceSource = 'section'
    } else {
      trace.push('验收小节存在但无法唯一绑定到 ' + itemKey + '（⛔ 取：不做跨 item 猜测）')
    }
  }

  const tidy = (rows) => rows.map((line) => String(line).replace(/\s+$/, '')).join('\n').replace(/^\n+/, '').replace(/\s+$/, '')
  const acceptance = tidy(acceptanceLines)
  const boundaries = tidy(boundaryLines)
  const ok = acceptance !== '' || boundaries !== ''
  return {
    ok,
    ...(ok ? {} : { code: 'source/item-section-missing', message: '来源文档里找不到 ' + itemKey + ' 的验收/边界段落 ⇒ 留空 + 指针（⛔ 编造）' }),
    itemKey,
    acceptance,
    boundaries,
    acceptanceSource,
    boundariesSection: sectionBoundaries,
    trace,
  }
}

/**
 * 「验收」小节的归属判定（纯函数；确定性）。
 *  - 标题写明 key（验收：K2）⇒ 直接归该 key；
 *  - 否则：若某 item 的表格行**首格即该标题**（单元格去掉序号前缀后与标题逐字相同）⇒ 归该 item；
 *  - 一个标题被 ≥2 个 item 指向 ⇒ 不归任何 item（trace 说明）；
 *  - itemKeys 之外的 key 见及 ⇒ 该标题视为已被占用（⛔ 再归给别的 item）。
 * @returns {Map<string, number[]>} itemKey → 标题下标数组（按文档顺序）
 */
function sourceAcceptanceOwnersOf({ headings, acceptanceHeads, rowsByHeadingAt, scopeKeys }) {
  const owners = new Map()
  const claimed = new Set()
  for (const head of acceptanceHeads) {
    if (head.boundKey !== '') { claimed.add(head.index); continue }
  }
  for (const head of acceptanceHeads) {
    if (head.boundKey !== '') {
      owners.set(head.boundKey, [...(owners.get(head.boundKey) ?? []), head.index])
      continue
    }
    if (claimed.has(head.index)) continue
    const pointers = []
    for (const [rowKey, rowList] of rowsByHeadingAt) {
      // 首格后的**首个单元格**若指向该标题（语义名 / 序号+语义名 / 原样标题任一形态）⇒ 指针行
      const matches = (cell) => {
        const text = String(cell).replace(/[\u0060\uFF40]/g, '').trim()
        if (text === '') return false
        return text === head.semantic || text === (head.ordinal + head.semantic) || text === head.title
      }
      if (rowList.some((rowText) => matches(rowText.split(' | ')[0]))) pointers.push(rowKey)
    }
    if (pointers.length !== 1) continue
    const pointer = pointers[0]
    if (!scopeKeys.includes(pointer)) continue
    owners.set(pointer, [...(owners.get(pointer) ?? []), head.index])
  }
  return owners
}

/**
 * 读取并解析来源文档（文件 IO 集中在调用方边界；解析本体是纯函数）。
 * 路径解析：绝对路径直接用；相对路径按 workspace 解析。读不到 ⇒ ok:false（调用方留空 + 指针）。
 * @param {{workspace?:string, sourcePath?:string, itemKey?:string, itemKeys?:string[], readText?:(absolutePath:string)=>string}} input
 */
export function parseScopeSourceItemSectionsFromFileOf(input = {}) {
  const i = isObject(input) ? input : {}
  const itemKey = textOf(i.itemKey).trim()
  const rawPath = textOf(i.sourcePath).trim()
  if (rawPath === '') return { ok: false, code: 'source/path-empty', message: 'scope.sourcePath 为空 ⇒ 无来源可解析（留空 + 指针）', itemKey }
  const workspace = textOf(i.workspace)
  const absolutePath = isAbsolute(rawPath) ? rawPath : (workspace === '' ? rawPath : join(workspace, rawPath))
  let text = ''
  try {
    const readText = typeof i.readText === 'function' ? i.readText : (file) => readFileSync(file, 'utf8')
    text = readText(absolutePath)
  } catch (error) {
    return {
      ok: false,
      code: 'source/unreadable',
      message: `来源文档不可读（${String(error?.code ?? error?.message ?? error)}）⇒ 留空 + 指针（⛔ 编造）`,
      itemKey,
      sourcePath: absolutePath,
    }
  }
  const parsed = parseScopeSourceItemSectionsOf({ text, itemKey, itemKeys: asArray(i.itemKeys).map((row) => textOf(row)) })
  return { ...parsed, sourcePath: absolutePath }
}

// ---------------------------------------------------------------------------
// C2 / 2026-12-01（scope 三件套）：scope 级单文件 A 档 ctx（总管裁定 R-8d）
//
// 口径：
//  - 输入＝**item 级 A 档文件**（`.superagent/context/<scopeId>/<itemKey>.md`；正文仍由
//    `renderContextTaskMarkdown` 单源生成）。本函数只做**确定性聚合 + 轮次去重**（同一轮可能被多个
//    item 共享），⛔ 不新增第二套轮次渲染器、⛔ 不提炼/不改写正文、⛔ 不把全量 ctx 注入执行者。
//  - 产物＝`.superagent/context/<scopeId>/_scope.md`（path+sha256+bytes 落 scope.ctx；由 scope 写路径存指针）。
//  - 幂等：同输入 ⇒ 同字节（无时间戳/无随机）；内容不变 ⇒ 不重写文件（written=false）。
//  - 失败：返回结构化 `{ok:false, code, message}`（调用方 fail-soft：不阻断 scope 创建/更新）。
// ---------------------------------------------------------------------------

/** scope 级 A 档聚合文件名（固定；与 item 级 `<itemKey>.md` 并列）。 */
export const SCOPE_CTX_FILE_NAME = '_scope.md'
const SCOPE_CTX_TASK_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const scopeCtxSafeComponentOf = (value) => {
  const text = textOf(value)
  return SCOPE_CTX_TASK_KEY_RE.test(text) ? text : ''
}

/** scope 级 ctx 绝对路径（workspace + `.superagent/context/<scopeId>/_scope.md`；非法 scopeId ⇒ ''）。 */
export function scopeContextFilePathOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ws = textOf(i.workspace)
  const safeScope = scopeCtxSafeComponentOf(i.scopeId)
  if (ws === '' || safeScope === '') return ''
  return join(ws, CONTEXT_DIR_REL, safeScope, SCOPE_CTX_FILE_NAME)
}

const SCOPE_CTX_ROUND_HEAD_RE = /^# 轮 (\d+)/
const SCOPE_CTX_ROUND_MISSING_RE = /^<!-- 轮 (\d+) 不存在/
const SCOPE_CTX_ROUNDS_LINE_RE = /^> 相关轮次：(.+)$/m

/** 从 item 级 A 档文件中抽取轮次段落（去自身 header；轮次/越界占位均按 round 号归组）。
 * 2026-12-03 R2：**围栏感知**——围栏代码块里的 `# 轮 99` 是示例文本，⛔ 当轮段头（否则会被当成「独立轮段」重复输出）。 */
function scopeCtxRoundSectionsOf(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const sections = []
  let current = null
  let fenceOpen = false
  for (const [at, line] of lines.entries()) {
    if (FENCE_LINE_RE.test(line.trimStart())) { fenceOpen = !fenceOpen; if (current !== null) current.lines.push(line); continue }
    const head = fenceOpen ? null : SCOPE_CTX_ROUND_HEAD_RE.exec(line)
    const missing = fenceOpen ? null : SCOPE_CTX_ROUND_MISSING_RE.exec(line)
    if (head !== null || missing !== null) {
      const round = Number((head ?? missing)[1])
      current = { round, headAt: at, lines: [line] }
      sections.push(current)
      continue
    }
    if (current !== null) current.lines.push(line)
  }
  return sections
}

/**
 * 抽取 item md 里既有的**真实轮段**（`# 轮 N`，N>0；围栏感知）。
 *
 * 用途（T-20261206-682 打回 B2）：item md 切区间引用形态时，**未解析轮**必须保留既有全文，
 * ⛔ 用 `?` 指针覆盖正文；`_scope.md` 聚合也用它做 legacy 回落。
 *
 * @param {string} text
 * @returns {Array<{roundNo:number, text:string}>}
 */
export function legacyRoundSectionsOf(text) {
  return scopeCtxRoundSectionsOf(text)
    .filter((section) => section.round > 0)
    .map((section) => {
      const lines = section.lines.slice()
      // 截掉渲染器自己的尾部元信息（`> 说明：`/`> 保留旧全文：` 等）：否则二次刷新会把它们
      // 当旧正文再搬回 ⇒ 重复行/不幂等（m221-11）。
      while (lines.length > 0) {
        const tail = lines[lines.length - 1].trim()
        if (tail === '' || tail.startsWith('> 说明：') || tail.startsWith('> 保留旧全文：') || tail.startsWith('> 缺轮：') || tail.startsWith('> 正文：')) {
          lines.pop()
          continue
        }
        break
      }
      return { roundNo: section.round, text: lines.join('\n').replace(/\s+$/, '') }
    })
}

/** 围栏行标记（**行首** ```` ``` ````/`~~~`；⛔ 不用 `\s`——`\s` 含换行，空行会被误判成围栏标记，历史坑）。 */
const FENCE_LINE_RE = /^(?:```|~~~)/

/**
 * 正文段级别的「下移」（供 scope 聚合逐字复用 item md 正文段）。
 *
 * 只在 `#`/`~` 围栏**外**、对**标题行**（行首至多 3 个空格 + 1~6 个 `#`）整体下移一级
 * （`# 轮 0` ⇒ `## 轮 0`；`## [任务]` ⇒ `### [任务]`；`### [验收]` ⇒ `#### [验收]`）。
 * 判据：`^ {0,3}(#{1,6})(\s|$)` ⇒ 6 级标题**不动**（无处可比更深，保证可逆性）。
 * ⛔ 不动非标题行、⛔ 不动围栏内内容 ⇒ 正文行逐字保留（**可逆**：把结果标题整体上升一级即还原原文）。
 * 围栏配对**逐行顺序配对**（开/闭）；遇到未闭合的围栏则其后都按围栏内处理。
 *
 * @param {string} text
 * @returns {string[]} 下移后的行
 */
function demoteMarkdownHeadingsOf(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const out = []
  // 围栏配对（⛔ 下移围栏里的 `# 轮 99`，否则 **不可逆**）；围栏标记正则**不能带 `\s`**（`\s` 含换行，历史坑）。
  let fenceOpen = false
  for (const line of lines) {
    if (FENCE_LINE_RE.test(line.trimStart())) {
      fenceOpen = !fenceOpen
      out.push(line)
      continue
    }
    if (fenceOpen) { out.push(line); continue }
    const matched = /^( {0,3})(#{1,6})([ \t]|$)/.exec(line)
    if (matched !== null) {
      const level = matched[2].length
      // 6 级不动；其它级别统一加一级
      const hashes = '#'.repeat(level >= 6 ? level : level + 1)
      out.push(`${matched[1]}${hashes}${line.slice(matched[1].length + level)}`)
      continue
    }
    out.push(line)
  }
  return out
}

/**
 * **正文段整体在 `_scope.md` 里的标题处理**（2026-12-03 R3：修 R2 回归）。
 *
 * 口径：正文段**首行保持单 `#`**（`TASK_SPEC_ROUND_HEAD` / `SECRETARY_SPEC_HEAD` 原样），
 * 只把**段内**标题下移一级（`## [任务]` ⇒ `### [任务]`、`### [验收]` ⇒ `#### [验收]`…）。
 *
 * 为什么不再整块下移：注入侧 `context-inject.js#splitRoundSegmentsOf` 只认行首 `^# 轮 N`；
 * 整块下移（`# 轮 0` ⇒ `## 轮 0`）会让正文段对注入侧不可见（planner-r2-review §3 回归）。
 *
 * @param {string[]} bodyLines `extractItemBodySectionOf(...).lines`（首行必为正文段头）
 * @returns {string[]} 首行原样 + 其余行经 `demoteMarkdownHeadingsOf` 下移
 */
function demoteItemBodyForScopeOf(bodyLines) {
  const rows = Array.isArray(bodyLines) ? bodyLines : []
  if (rows.length === 0) return []
  if (rows.length === 1) return [rows[0]]
  return [rows[0], ...demoteMarkdownHeadingsOf(rows.slice(1).join('\n'))]
}

/**
 * 逐 item 正文段抽取（纯函数；确定性）。
 *
 * **正文段** 定义（2026-12-03 R2 收紧；与 `renderContextTaskMarkdown` 输出严格对应）：
 *  - 起点＝首行 `TASK_SPEC_ROUND_HEAD`（`# 轮 0（task-spec，无轮次正文）`）或首行 `SECRETARY_SPEC_HEAD`；
 *  - 终点＝下一个**行首** `^# 轮 (\d+)`（首个真实对话轮头）之前，或文件末尾；
 *  - 无正文段 ⇒ `text:''`（调用方不得用其它 item 的轮段顶替）。
 * 返回**未下移**的原始行（sha 判据对原文比较）。
 *
 * @param {string} text
 * @param {{fenceAware?:boolean}} [options] `fenceAware` 缺省 true（围栏感知）；显式 `false` ⇒ 旧口径（围栏内也算边界）
 * @returns {{found:boolean, start:number, end:number, lines:string[], head:string}}
 */
export function extractItemBodySectionOf(text, options = {}) {
  // 围栏代码块内的 `# 轮 99` 只是示例文本 ⇒ ⛔ 当段边界（显式 `fenceAware:false` = 旧「围栏内也算边界」口径）。
  const fenceAware = !(isObject(options) && options.fenceAware === false)
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  let startAt = -1
  for (let at = 0; at < lines.length; at += 1) {
    if (lines[at].startsWith(TASK_SPEC_ROUND_HEAD) || lines[at].startsWith(SECRETARY_SPEC_HEAD)) { startAt = at; break }
  }
  if (startAt < 0) return { found: false, start: -1, end: -1, lines: [], head: '' }
  // 段边界：正文段 = `# 轮 0` 起，到**首个围栏外**的真对话轮头（行首 `^# 轮 N`）之前；未闭合围栏 ⇒ 其后都算围栏内。
  // ⚠️ 围栏标记正则**不能带 `\s`**（`\s` 含换行：空行会被误判成围栏标记，历史坑）。
  let endAt = lines.length
  // 围栏配对（逐行顺序配对；遇到未闭合的开标记 ⇒ 其后所有行都算围栏内）。
  // ⚠️ 围栏标记正则**不能带 `\s`**（`\s` 含换行：空行会被误判成围栏标记，历史坑）。
  const fenceMarks = []
  for (let at = 0; at < lines.length; at += 1) {
    if (FENCE_LINE_RE.test(lines[at].trimStart())) fenceMarks.push(at)
  }
  const inFenceAt = []
  let fenceOpen = false
  for (let at = 0; at < lines.length; at += 1) {
    const isMark = fenceMarks.includes(at)
    if (isMark) fenceOpen = !fenceOpen
    inFenceAt.push(fenceAware && (isMark || fenceOpen))
  }
  for (let at = startAt + 1; at < lines.length; at += 1) {
    if (inFenceAt[at]) continue
    if (SCOPE_CTX_ROUND_HEAD_RE.test(lines[at])) { endAt = at; break }
  }
  // 去尾空白行（⛔ 去内部行 ⇒ 正文段内部逐字保留）
  const bodyLines = lines.slice(startAt, endAt)
  while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop()
  return {
    found: true,
    start: startAt,
    end: endAt,
    lines: bodyLines,
    head: lines[startAt].startsWith(SECRETARY_SPEC_HEAD) ? SECRETARY_SPEC_HEAD : TASK_SPEC_ROUND_HEAD,
  }
}

/**
 * 渲染 scope 级 A 档聚合正文（纯函数；确定性=同输入同字节；无时间戳）。
 *
 * **2026-12-02（授权范围「ctx 正文落盘（与轮次解耦）」K3）**：聚合口径改为
 * **按 item 声明序**逐 item 输出「该 item md 的正文段」，⛔ 再只抽轮次段落。
 *
 * **2026-12-03 R2（链 C-20261203-137 / 秘书 Q4 裁定「同 sha ⇒ 逐 item 正文段同 sha」）**：
 *   - 顺序：`itemEntries` 的顺序（由 `generateScopeContextArchive` 按 `scope.items[]` 声明序传入）；
 *   - 每 item 一段：`## [item] <key> <title>` + **该 item md 正文段的逐字原文**；
 *   - **2026-12-03 R3（修 R2 回归；秘书 04:1x 裁定）**：正文段**首行保持单 `#`**（`TASK_SPEC_ROUND_HEAD` /
 *     `SECRETARY_SPEC_HEAD` 原样）——注入侧 `splitRoundSegmentsOf` 只认行首 `^# 轮 N`，整块下移会让正文段
 *     对注入侧不可见；**段内**标题才下移一级（`## [任务]` ⇒ `### [任务]`、`### [验收]` ⇒ `#### [验收]`），
 *     见 `demoteItemBodyForScopeOf`；
 *     ⇒ 判据（测试 `m155-scope-ctx-aggregate-sha.test.mjs`）：把 `_scope.md` 里该 item 段的**段内子标题**
 *       上升一级（段头 `# 轮 0` 不动）⇒ 与 item md 正文段 **逐行 sha256 相等**（规范化换行/尾空白后）；
 *       ⛔ 报「整文件同 sha」（父文件必有 header）。
 *   - ⛔ **跨 item 顶替**：item md 无正文段 ⇒ 该 item 段只写可见提示 + 只放**属于该 item 自身**的轮段
 *     （⛔ 用别的 item 的正文/轮段冒充）；
 *   - 轮次去重：同一轮号在多个 item 里出现 ⇒ 只在**首个 item** 保留（确定性=与 item 顺序绑定），
 *     后续 item 处写一行 `> （轮 N 已在前面 item 输出，此处去重）`；
 *   - **兼容**：item md 若只有轮段（无 `# 轮 0` 正文段）⇒ 行为与旧版一致（只聚合轮段）。
 *   - 返回体**只增字段**：`bodyHashes`（每 item 正文段原文 sha256；无正文段 ⇒ null）供测试/审计直接用。
 *
 * @param {{scope:object, itemEntries:Array<{key:string,title:string,text:string}>}} input
 * @returns {{text:string, rounds:number[], itemKeys:string[], sectionCount:number, bodyItems:string[],
 *   bodyHashes:Array<{key:string, sha256:string|null, lines:number}>}}
 */
export function renderScopeContextMarkdownOf(input = {}) {
  const i = isObject(input) ? input : {}
  const scope = isObject(i.scope) ? i.scope : {}
  const scopeId = textOf(scope.id)
  const title = textOf(scope.title)
  const entries = asArray(i.itemEntries).filter(isObject)
  // 环A（T-20261206-682）：full-A 索引给出时，轮段正文＝按 item 区间**从 full-A 切片**（⛔ 再读 item 轮段）。
  // 缺省 ⇒ 旧行为逐字不变（m151/m155 判据不受影响）。
  const fullCtx = isObject(i.fullCtx) ? i.fullCtx : null
  const fullIndex = fullCtx !== null && isObject(fullCtx.index) ? fullCtx.index : null
  const fullByKey = fullIndex !== null && fullIndex.byKey instanceof Map ? fullIndex.byKey : null
  // 轮次段落：按 round 号去重（首个 item 顺序命中优先），最终按 round 升序（确定性=与 item 顺序无关）。
  const sectionByRound = new Map()
  const itemKeys = []
  const missingKeys = []
  const bodyItems = []
  for (const entry of entries) {
    const key = textOf(entry.key)
    itemKeys.push(key)
    const text = typeof entry.text === 'string' ? entry.text : ''
    if (text === '') { missingKeys.push(key); continue }
    for (const section of scopeCtxRoundSectionsOf(text)) {
      if (section.round === 0) continue
      if (!sectionByRound.has(section.round)) sectionByRound.set(section.round, section)
    }
    if (text.includes(TASK_SPEC_ROUND_HEAD) || text.includes(SECRETARY_SPEC_HEAD)) bodyItems.push(key)
  }
  let rounds = [...sectionByRound.keys()].sort((a, b) => a - b)
  if (fullByKey !== null) {
    const slicedRounds = new Set()
    for (const entry of entries) {
      const text = typeof entry.text === 'string' ? entry.text : ''
      if (text === '') continue
      const interval = parseItemIntervalRefsOf(text)
      if (!interval.found) continue
      for (const ref of interval.refs) {
        if (roundRefStatusOf(ref.status) === 'ok' && textOf(ref.sessionId) !== '') slicedRounds.add(ref.roundNo)
      }
    }
    // 打回 I3：混存时 legacy item 的轮段仍要进表头（⛔ 只由区间 refs 重算导致旧轮号消失）。
    rounds = [...new Set([...slicedRounds, ...sectionByRound.keys()])].sort((a, b) => a - b)
  }
  const parts = []
  parts.push(`# ctx · ${scopeId} / ${SCOPE_CTX_FILE_NAME}（A 档 · scope 级聚合）`)
  parts.push('')
  parts.push(`> scope：${scopeId}${title === '' ? '' : `「${title}」`}`)
  parts.push(`> 归属：scope ${scopeId}（上下文一级归属；item 级 A 档正文确定性聚合，轮次去重）`)
  parts.push(`> item：${entries.length === 0 ? '（无）' : entries.map((entry) => `${textOf(entry.key) || '?'}${textOf(entry.title) === '' ? '' : ` ${textOf(entry.title)}`}`).join(' / ')}`)
  parts.push(`> 相关轮次：${rounds.length === 0 ? '（无；item 级 A 档仍为空骨架——空骨架合法，待秘书 ack 归属后刷新）' : rounds.join(', ')}（整轮全文，未提炼；同一轮可能被多个 item 共享）`)
  parts.push(`> 档位：**A 档**＝仅真实用户消息逐字 + 助手思考/回复全文（Q37-Q1）；注入/工具调用/工具结果/子代理消息/调度事件不进本档（全量档 tier:'full' 另存）`)
  parts.push(`> 来源：item 级 A 档文件（${CONTEXT_DIR_REL}/<scopeId>/<itemKey>.md，正文单源 = context-export.js#renderContextTaskMarkdown）；本文件只做聚合/去重`)
  if (fullCtx !== null && textOf(fullCtx.path) !== '') {
    parts.push(`> 正文单源：${textOf(fullCtx.path)}（sha256=${textOf(fullCtx.sha256) || '（生成中）'}；本文件轮段=相应 item 区间切片，⛔ 复制全文）`)
  }
  parts.push('> 生成：context-export.js#generateScopeContextArchive（scope 级聚合；path+sha256+bytes 存 scope.ctx；⛔ 不注入执行者）')
  if (missingKeys.length > 0) parts.push(`> 缺 item 级 A 档文件：${missingKeys.join(', ')}（该项暂无正文；不阻断）`)
  parts.push('')
  // ── 逐 item 段（**声明序**；正文优先，轮段去重）────────────────────────────
  const emittedRounds = new Set()
  const emittedFullKeys = new Set()
  const bodyHashes = []
  let refsSliced = 0
  for (const entry of entries) {
    const key = textOf(entry.key)
    const text = typeof entry.text === 'string' ? entry.text : ''
    parts.push('---')
    parts.push('')
    parts.push(`## [item] ${key}${textOf(entry.title) === '' ? '' : ` ${textOf(entry.title)}`}`)
    parts.push('')
    if (text === '') {
      parts.push('> （该 item 暂无 ctx 文件；不阻断）')
      parts.push('')
      bodyHashes.push({ key, sha256: null, lines: 0 })
      continue
    }
    // 正文段（`# 轮 0`/`# 轮 0（…秘书手写）` … 到第一个真实轮头之前）：**逐字原文 + 标题下移一级**。
    // ⚠️ 正文段是**按 item 的**（每 item 各自的任务本体）⇒ ⛔ 跨 item 去重、⛔ 借用别的 item 的正文。
    const interval = fullByKey === null ? { found: false, refs: [] } : parseItemIntervalRefsOf(text)
    // 打回 B2/I3：legacy 轮段（旧全文 / 区间形态里保留的未解析轮）供 `_scope.md` 回落，⛔ 丢正文。
    const legacyByRound = fullByKey !== null && interval.found
      ? new Map(legacyRoundSectionsOf(text).map((section) => [section.roundNo, section.text]))
      : new Map()
    const body = extractItemBodySectionOf(text)
    // 环A：区间表本身 **不** 复制进 `_scope.md` 正文（正文/区间分别由「切片段」与 item md 承载）。
    let bodyLines = body.lines
    if (fullByKey !== null && interval.found) {
      const cutAt = bodyLines.findIndex((line) => line.startsWith('## [轮次区间]') || line.startsWith('# [轮次区间]'))
      if (cutAt >= 0) {
        bodyLines = bodyLines.slice(0, cutAt)
        while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1].trim() === '') bodyLines.pop()
      }
    }
    bodyHashes.push({ key, sha256: body.found ? sha256Of(bodyLines.join('\n')) : null, lines: bodyLines.length })
    if (body.found) {
      // 2026-12-03 R3：段头保持单 `#`（注入可见），只把段内标题下移一级。
      for (const line of demoteItemBodyForScopeOf(bodyLines)) parts.push(line)
      parts.push('')
    } else {
      // 无正文段 ⇒ 可见提示（⛔ 拿其它 item 的正文顶替；旧版此情形会写出看似有正文的空段）。
      parts.push('> （该 item md 无 task-spec 正文段；不阻断，待正文落盘后刷新）')
      parts.push('')
    }
    // 环A：有 full-A 索引且 item 带区间表 ⇒ **按区间切片**（轮去重键升级为 `(sessionId,roundNo)`）。
    if (fullByKey !== null && interval.found && interval.refs.length > 0) {
      for (const ref of interval.refs) {
        const status = roundRefStatusOf(ref.status)
        if (status !== 'ok' || textOf(ref.sessionId) === '') {
          // 未解析轮：优先保留既有 `# 轮 N` 全文（B2 内容保全）；无旧正文才写可见缺轮。
          const legacyText = legacyByRound.get(ref.roundNo)
          if (legacyText !== undefined) {
            if (emittedRounds.has(ref.roundNo)) {
              parts.push(`> （轮 ${ref.roundNo} 已在前面 item 输出，此处去重）`)
            } else {
              emittedRounds.add(ref.roundNo)
              parts.push(legacyText)
            }
            parts.push('')
            continue
          }
          parts.push(`> 缺轮：${textOf(ref.sessionId) || '?'}#${ref.roundNo}（${status}；全量档未解析到该会话）`)
          parts.push('')
          continue
        }
        const sliceKey = roundRefKeyOf(ref)
        if (emittedFullKeys.has(sliceKey)) {
          parts.push(`> （轮 ${sliceKey} 已在前面 item 输出，此处去重）`)
          parts.push('')
          continue
        }
        const section = fullByKey.get(sliceKey)
        if (section === undefined || typeof section.text !== 'string') {
          parts.push(`> 缺轮：${sliceKey}（全量档无该段；⛔ 不编造正文）`)
          parts.push('')
          continue
        }
        emittedFullKeys.add(sliceKey)
        refsSliced += 1
        parts.push(section.text)
        parts.push('')
      }
      continue
    }
    // 轮段（跨 item 去重；同一轮只出一次；`轮 0` 是正文段已单独输出 ⇒ 不参与轮去重；
    // ⚠️ 正文段**内部**的轮头（未闭合围栏里）已随正文段输出 ⇒ 这里跳过，避免重复）
    for (const section of scopeCtxRoundSectionsOf(text)) {
      if (section.round === 0) continue
      // 正文段**内部**的轮头（未闭合围栏里）已随正文段原样输出 ⇒ 这里跳过，⛔ 重复输出。
      if (body.found && section.headAt > body.start && section.headAt < body.end) continue
      if (emittedRounds.has(section.round)) {
        parts.push(`> （轮 ${section.round} 已在前面 item 输出，此处去重）`)
        parts.push('')
        continue
      }
      emittedRounds.add(section.round)
      parts.push(section.lines.join('\n').replace(/\s+$/, ''))
      parts.push('')
    }
  }
  return { text: parts.join('\n'), rounds, itemKeys, sectionCount: rounds.length, bodyItems, bodyHashes, refsSliced, fullCtxUsed: fullByKey !== null }
}

/** 原子写（唯一临时名 + rename；失败清理临时件 ⇒ 不产生半写文件）。 */
function writeScopeCtxAtomicOf(absolutePath, text) {
  const tmp = `${absolutePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    mkdirSync(dirname(absolutePath), { recursive: true })
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, absolutePath)
    return { ok: true }
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    return { ok: false, cause: String(error?.code ?? error?.message ?? error) }
  }
}

/**
 * 诊断单个 item 级 A 档文件的正文状态（纯函数；永不抛）。
 *
 * 分类（2026-12-02「建 scope 时就该知道 ctx 是空骨架」）：
 *  - `'missing'`：文件不存在/不可读（无任何 ctx）；
 *  - `'skeleton'`：只是骨架/占位——含「轮 N 不存在（映射越界」注释，或**无实质正文行**
 *    （无 `# 轮 0（task-spec` 正文段、无任何 `^# 轮 N` 真轮段；正文行数 < 阈值）；
 *  - `'body'`：含实质正文（`# 轮 0` task-spec 正文段，或至少一个 `^# 轮 N` 真轮段）。
 *
 * @param {string} text
 * @returns {'missing'|'skeleton'|'body'}
 */
export function classifyItemContextTextOf(text) {
  if (typeof text !== 'string' || text.trim() === '') return 'missing'
  const source = text.replace(/\r\n/g, '\n')
  if (/<!--\s*轮 \d+ 不存在（映射越界/.test(source)) return 'skeleton'
  let inFence = false
  let bodyLines = 0
  let hasBodySection = false
  for (const line of source.split('\n')) {
    if (line.trimStart().startsWith('```')) { inFence = !inFence; continue }
    if (inFence) continue
    if (line.startsWith('# 轮 0（task-spec')) { hasBodySection = true; continue }
    if (/^# 轮 [1-9]\d*/.test(line)) { hasBodySection = true; continue }
    // 实质正文行：非空、非元信息引用行（`> `）、非标题、非分隔线
    if (line.trim() === '' || line.startsWith('>') || line.startsWith('#') || line.startsWith('---') || line.startsWith('<!--')) continue
    bodyLines += 1
  }
  if (hasBodySection && bodyLines > 0) return 'body'
  return 'skeleton'
}

/**
 * **生成/刷新** scope 级 A 档单文件 ctx（`_scope.md`；幂等=内容不变不重写）。
 * @param {{workspace:string, scope:object}} input
 * @returns {Promise<{ok:true, path:string, absolutePath:string, sha256:string, bytes:number, written:boolean,
 *   rounds:number[], itemCount:number, missingItemFiles:string[],
 *   contentOk:boolean, skeletonItems:string[], emptyItems:string[]}
 *   | {ok:false, code:string, message:string}>}
 */
export async function generateScopeContextArchive(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const scope = isObject(i.scope) ? i.scope : null
  if (workspace === '' || scope === null) return { ok: false, code: 'scope/ctx-invalid', message: 'scope 级 ctx 生成缺少 workspace/scope' }
  const scopeId = textOf(scope.id)
  const safeScope = scopeCtxSafeComponentOf(scopeId)
  if (safeScope === '') return { ok: false, code: 'scope/ctx-invalid', message: `scopeId="${scopeId}" 含非法路径字符（⛔ 路径穿越）` }
  // 环A（M9）：归档 scope 是只读终态 ⇒ **冻结**全量档/聚合档（⛔ 生成/刷新；文件留在原目录供审计）。
  if (scope.archived === true) return { ok: false, code: 'scope/archived', message: 'scope 已归档 ⇒ 冻结 ctx（⛔ 生成/刷新）', archived: true }
  try {
    const entries = []
    const missing = []
    // 诊断（只增字段，不改既有键）：哪些 item 是骨架、哪些连文件都没有。
    const skeletonItems = []
    const emptyItems = []
    for (const item of asArray(scope.items)) {
      if (!isObject(item)) continue
      const key = textOf(item.key)
      const safeKey = scopeCtxSafeComponentOf(key)
      let text = ''
      if (safeKey !== '') {
        const itemPath = join(workspace, CONTEXT_DIR_REL, safeScope, `${safeKey}.md`)
        if (existsSync(itemPath)) {
          try { text = readFileSync(itemPath, 'utf8') } catch { text = '' }
        }
      }
      const itemState = classifyItemContextTextOf(text)
      if (itemState === 'body') { /* 有正文 */ } else if (itemState === 'missing') emptyItems.push(key)
      else skeletonItems.push(key)
      if (text === '') missing.push(key)
      entries.push({ key, title: textOf(item.title) || key, text })
    }
    // ⚠️ 关键：**文件齐但全是骨架**必须被诊断出来（旧实现照样返回 written:true ⇒ 调用方看不出）。
    const contentOk = entries.length > 0 && skeletonItems.length === 0 && emptyItems.length === 0
    // 无任何 item 级 A 档文件（F5 未接线/生成失败）⇒ **跳过**（⛔ 写空文件/⛔ 建空目录；旧行为零变化）。
    if (entries.length === 0 || missing.length === entries.length) {
      return { ok: false, code: 'scope/ctx-no-item-files', message: '无 item 级 A 档文件可聚合（F5 未生成/未接线）⇒ 跳过 scope 级 ctx（fail-soft；⛔ 不写空文件）', contentOk: false, skeletonItems, emptyItems }
    }
    const absolutePath = scopeContextFilePathOf({ workspace, scopeId })
    if (absolutePath === '') return { ok: false, code: 'scope/ctx-invalid', message: `ctx 路径非法：scopeId=${scopeId}` }
    // 2026-12-02（lead 裁定 Q4 + K4 裁定 C）：**跳过非生成物**——秘书手写/维护的 `_scope.md` ⛔ 覆盖。
    // 判据优先级（第 4 条最高，先判）：
    //  ④ 含 `# 轮 0（task-spec · 秘书手写）` ⇒ **秘书手写维护**，⛔ 覆盖（即使首行是生成器标记）；
    //  ①②③ 任一命中 ⇒ 视为生成物（可覆盖）：
    //     ① `# ctx · <sid> / _scope.md（A 档 · scope 级聚合）`（本生成器）
    //     ② `# ctx · <sid> / _scope.md（A 档 · scope 级聚合 · 回填）`（lead 回填工具）
    //     ③ 内容含 `> 生成：tools/ctx-backfill-pre-k1.mjs`
    //   其余（都不命中）⇒ 亦视为手写，⛔ 覆盖。
    let generatedFileExists = false
    try { generatedFileExists = existsSync(absolutePath) } catch { generatedFileExists = false }
    if (generatedFileExists && i.overwriteManual !== true) {
      let existingText = ''
      try { existingText = readFileSync(absolutePath, 'utf8') } catch { existingText = '' }
      if (existingText !== '') {
        const secretaryMaintained = existingText.includes(SECRETARY_SPEC_HEAD)
        const generatorHead = existingText.startsWith(`# ctx · ${scopeId} / ${SCOPE_CTX_FILE_NAME}（A 档 · scope 级聚合）`)
        const backfillHead = existingText.startsWith(`# ctx · ${scopeId} / ${SCOPE_CTX_FILE_NAME}（A 档 · scope 级聚合 · 回填）`)
        const backfillFooter = existingText.includes('> 生成：tools/ctx-backfill-pre-k1.mjs')
        const isGenerated = generatorHead || backfillHead || backfillFooter
        // 第 4 条优先级最高：即使首行是生成器标记，只要有「秘书手写」段头 ⇒ 视为秘书维护。
        if (secretaryMaintained || !isGenerated) {
          return {
            ok: false,
            code: secretaryMaintained ? 'scope/ctx-manual-secretary' : 'scope/ctx-manual-handwritten',
            message: `${secretaryMaintained ? `含「${SECRETARY_SPEC_HEAD}」⇒ 秘书手写维护` : '_scope.md 非本生成器产物（疑似手写）'} ⇒ ⛔ 自动覆盖（如需覆盖请显式 overwriteManual:true）：${absolutePath}`,
            path: displayPathOf(workspace, absolutePath),
            contentOk,
            skeletonItems,
            emptyItems,
            manual: true,
          }
        }
      }
    }
    // 环A：先产 scope 全量 A 档（正文单源），再产 `_scope.md`（摘要 + full-A 指针 + 区间切片）。
    // 全量档失败（无会话归属/超预算/无区间）⇒ fail-soft 回落旧聚合（⛔ 阻断 scope_create/update）。
    let full = { ok: false, code: SCOPE_FULL_CTX_CODES.NO_REFS, message: '未生成全量档' }
    try {
      full = await generateScopeFullContextArchive({
        workspace,
        scope,
        state: i.state,
        itemTexts: entries,
        deps: i.deps,
        maxBytes: i.fullCtxMaxBytes,
        keepRounds: i.fullCtxKeepRounds,
        budgetBytes: i.fullCtxBudgetBytes,
      })
    } catch (error) {
      full = { ok: false, code: SCOPE_FULL_CTX_CODES.WRITE_FAILED, message: error instanceof Error ? error.message : String(error) }
    }
    // 打回 B2：full-A 可能落盘但**没有任何已解析轮**（全 unattributed/ambiguous/log-missing）——
    // 此时文件仍保留「头索引 + 可见缺口标记」供审计，但⛔ 不把它当 `_scope.md`/scope.ctx 的正文单源
    // （空态不 stamp；避免「指向只有占位标记的文件」）。有 1 轮可解析即正常切片。
    const fullUsable = full.ok === true && asArray(full.index?.headerRefs).some((ref) => textOf(ref.status) === 'ok')
    const fullCtx = fullUsable ? { path: full.path, sha256: full.sha256, index: full.index } : null
    const rendered = renderScopeContextMarkdownOf({ scope, itemEntries: entries, ...(fullCtx === null ? {} : { fullCtx }) })
    const sha256 = sha256Of(rendered.text)
    const bytes = Buffer.byteLength(rendered.text, 'utf8')
    let exists = false
    let same = false
    try { exists = existsSync(absolutePath) } catch { exists = false }
    if (exists) {
      try { same = readFileSync(absolutePath, 'utf8') === rendered.text } catch { same = false }
    }
    let written = false
    if (same !== true) {
      const write = writeScopeCtxAtomicOf(absolutePath, rendered.text)
      if (write.ok !== true) return { ok: false, code: 'scope/ctx-write-failed', message: `scope 级 ctx 写入失败：${write.cause ?? ''}` }
      written = true
    }
    const scopeMdPath = displayPathOf(workspace, absolutePath)
    return {
      ok: true,
      // 环A：`scope.ctx` 指针优先指 full-A（正文单源）；无全量档时回落 `_scope.md`（旧行为逐字兼容）。
      path: fullCtx === null ? scopeMdPath : full.path,
      absolutePath: fullCtx === null ? absolutePath : full.absolutePath,
      sha256: fullCtx === null ? sha256 : full.sha256,
      bytes: fullCtx === null ? bytes : full.bytes,
      written: fullCtx === null ? written : (full.written === true || written),
      rounds: rendered.rounds,
      itemCount: entries.length,
      missingItemFiles: missing,
      contentOk,
      skeletonItems,
      emptyItems,
      scopeMd: { path: scopeMdPath, absolutePath, sha256, bytes, written },
      fullCtx: fullCtx === null ? null : {
        path: full.path,
        sha256: full.sha256,
        bytes: full.bytes,
        written: full.written,
        trim: full.trim,
        trimmedRounds: full.trimmedRounds,
        sessions: full.sessions,
        roundCount: full.roundCount,
      },
      ...(full.ok === true
        ? (fullUsable === true ? {} : { fullCtxError: { code: 'scope/full-ctx-no-resolved-rounds', message: '全量档已落盘但无已解析轮（仅头索引+缺口标记）⇒ 不作正文单源/不 stamp' } })
        : { fullCtxError: { code: full.code ?? '', message: full.message ?? '' } }),
      refsSliced: rendered.refsSliced === true || Number.isInteger(rendered.refsSliced) ? rendered.refsSliced : 0,
    }
  } catch (error) {
    return { ok: false, code: 'scope/ctx-generate-failed', message: `scope 级 ctx 生成失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

// ---------------------------------------------------------------------------
// scope 全量 A 档（环A / T-20261206-682）：单文件 + 持久轮索引 + 区间切片
//
// 口径（任务卡·环A；R1-review §2/§3；总管 P1 拍板）：
//  - **正文单源**＝`<workspace>/.superagent/context/<S>/_scope.full-A.md`：只存 A 档（真实用户逐字 +
//    助手思考/回复全文）；item md 只写区间引用（sessionId#roundNo + seq 区间），⛔ 每 item 复制全文。
//  - **切片零账本反查**：文件头自带持久轮索引（`> - <sid>#<roundNo> seq=a–b turn=t status=...`），
//    切片只读本文件，⛔ 依赖 `state.contextAttribution`（账本仅 500 条）；账本只在**旧 item md**
//    （无区间表）升级时作一次性旁路。
//  - 预算＝常量（16MB / keepRounds=3，⛔ 不写 context-tasks.json）：超限按**整轮**丢最旧 + 可见标记；
//    单轮仍超 ⇒ `scope/full-ctx-too-large` fail-loud、⛔ 不写文件。
//  - 确定性：输出无时间戳；同输入同字节（重跑字节一致）。
// ---------------------------------------------------------------------------

/** scope 全量 A 档文件名（与 `_scope.md` 并列；⛔ 不命中全量档 `.full.md` 后缀判定）。 */
export const SCOPE_FULL_CTX_FILE_NAME = '_scope.full-A.md'
/** 预算 / 保留轮常量（P1：常量，⛔ 不新增 settings / context-tasks.json 配置）。 */
export const SCOPE_FULL_CTX_LIMITS = Object.freeze({
  maxBytes: 16 * 1024 * 1024,
  headerReserveBytes: 64 * 1024,
  keepRounds: 3,
})
/** 区间引用状态（item md 表 / full-A 头索引共用词表）。 */
export const SCOPE_FULL_CTX_STATUSES = Object.freeze(['ok', 'unattributed', 'ambiguous', 'log-missing', 'budget-trim'])
export const SCOPE_FULL_CTX_CODES = Object.freeze({
  INVALID: 'scope/full-ctx-invalid',
  EMPTY: 'scope/full-ctx-empty',
  NO_REFS: 'scope/full-ctx-no-refs',
  TOO_LARGE: 'scope/full-ctx-too-large',
  WRITE_FAILED: 'scope/full-ctx-write-failed',
})

const SCOPE_FULL_SAFE_COMPONENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const scopeFullSafeComponentOf = (value) => {
  const text = textOf(value)
  return SCOPE_FULL_SAFE_COMPONENT_RE.test(text) ? text : ''
}
const roundRefKeyOf = (ref) => `${textOf(isObject(ref) ? ref.sessionId : '')}#${Number.isInteger(ref?.roundNo) ? ref.roundNo : 0}`
const roundRefStatusOf = (value) => (SCOPE_FULL_CTX_STATUSES.includes(value) ? value : 'ok')
const roundStatusReasonOf = (status) => {
  if (status === 'log-missing') return 'log-missing（会话日志不可得，⛔ 不编正文）'
  if (status === 'unattributed') return 'unattributed（账本无该轮会话归属）'
  if (status === 'ambiguous') return 'ambiguous（同号轮多会话，⛔ 猜）'
  if (status === 'budget-trim') return 'budget-trim（超预算按整轮裁剪）'
  return textOf(status) === '' ? 'ok' : textOf(status)
}

/** full-A 绝对路径（非法 scopeId ⇒ ''）。 */
export function scopeFullContextFilePathOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ws = textOf(i.workspace)
  const safeScope = scopeFullSafeComponentOf(i.scopeId)
  if (ws === '' || safeScope === '') return ''
  return join(ws, CONTEXT_DIR_REL, safeScope, SCOPE_FULL_CTX_FILE_NAME)
}

/** full-A 工作区相对路径（display/pointer；非法 scopeId ⇒ ''）。 */
export function scopeFullContextRelPathOf(scopeId) {
  const safeScope = scopeFullSafeComponentOf(scopeId)
  return safeScope === '' ? '' : `${CONTEXT_DIR_REL}/${safeScope}/${SCOPE_FULL_CTX_FILE_NAME}`
}

/** full-A 指针（存在时带 sha256；不存在 ⇒ `{path}` 只给路径；非法 ⇒ null）。 */
export function scopeFullContextPointerOf(workspace, scopeId) {
  const rel = scopeFullContextRelPathOf(scopeId)
  if (rel === '') return null
  const abs = scopeFullContextFilePathOf({ workspace, scopeId })
  try {
    if (abs !== '' && existsSync(abs)) {
      const text = readFileSync(abs, 'utf8')
      return { path: rel, sha256: sha256Of(text) }
    }
  } catch { /* best-effort：指针不因读失败而阻断 */ }
  return { path: rel }
}

/**
 * round→session 解析（**生成 / 导出 / collect 三处同源**；T-20261206-682 打回 B1）。
 *
 * 顺序（R1 §2.2 + 打回修复期望）：
 *  ① 本 item 命中行（`row.attribution.targets` 含 `${scopeId}/${scopeItemKey}` 或入参 `key`）唯一会话；
 *  ② 否则 ack/调用方会话在账本有该轮（`sessionId`，当前会话优先）；
 *  ③ 否则 pin 白名单 `pin[address]`（显式旁路；⛔ 当默认依赖）；
 *  ④ 仍多会话 ⇒ `ambiguous`（带 `candidates`，⛔ 猜）；0 会话 ⇒ `unattributed`。
 *
 * T-20261206-692：ack 闸专用 `callerFirst:true`（本批 ack 轮以调用方账本行为充要证据，压过可能过期的
 * 旧 targets）；`fullHeaderRefs` = full-A 持久轮索引（**只在账本 0/多会话无法判定时**兜底，⛔ 覆盖账本唯一）。
 * `ok` 返回统一带 `ref`（规范引用：sessionId/roundNo/seqMin/seqMax/turn/closedAt）——账本来源由账本行构造，
 * header 来源直接取头索引条目（seq/turn 口径各按各的，⛔ 混用/⛔ 回退 0–0）。
 *
 * @param {{roundNo?:number, attributionRows?:object[], scopeId?:string, scopeItemKey?:string, key?:string,
 *          sessionId?:string, pin?:Record<string,string>, callerFirst?:boolean, fullHeaderRefs?:object[]}} [input]
 * @returns {{status:'ok'|'ambiguous'|'unattributed', sessionId:string, candidates:string[], row:object|null, source:string,
 *   ref:object|null}}
 */
export function resolveRoundSessionForItemOf(input = {}) {
  const i = isObject(input) ? input : {}
  const roundNo = Number.isInteger(i.roundNo) ? i.roundNo : 0
  const unattributed = { status: 'unattributed', sessionId: '', candidates: [], row: null, source: 'ledger', ref: null }
  if (roundNo <= 0) return unattributed
  const rows = asArray(i.attributionRows).filter(isObject)
  const hits = rows.filter((row) => Number.isInteger(row.roundNo) && row.roundNo === roundNo && textOf(row.sessionId) !== '')
  const scopeId = textOf(i.scopeId)
  const scopeItemKey = textOf(i.scopeItemKey)
  const address = scopeId !== '' && scopeItemKey !== '' ? `${scopeId}/${scopeItemKey}` : ''
  const keys = [...new Set([address, textOf(i.key)].filter((key) => key !== ''))]
  const targetsOfRow = (row) => asArray(isObject(row.attribution) ? row.attribution.targets : []).map(textOf).filter((key) => key !== '')
  const itemHits = keys.length === 0
    ? []
    : hits.filter((row) => {
      const targets = targetsOfRow(row)
      return keys.some((key) => targets.includes(key))
    })
  const itemSessions = [...new Set(itemHits.map((row) => textOf(row.sessionId)))].sort()
  const preferred = textOf(i.sessionId)
  const pin = isObject(i.pin) ? i.pin : {}
  let pinned = ''
  for (const key of keys) {
    const sid = textOf(pin[key])
    if (sid !== '') { pinned = sid; break }
  }
  const callerFirst = i.callerFirst === true
  // full-A 持久头索引：只认 status=ok 且 sessionId 非空（`?#… ambiguous` 不可作来源，⛔ 猜）。
  const headerRefs = asArray(i.fullHeaderRefs).filter((ref) => isObject(ref) && Number.isInteger(ref.roundNo) && ref.roundNo === roundNo && textOf(ref.status) === 'ok' && textOf(ref.sessionId) !== '')
  const headerSessions = [...new Set(headerRefs.map((ref) => textOf(ref.sessionId)))].sort()
  const rowOf = (sessionId) => hits.find((row) => textOf(row.sessionId) === sessionId) ?? null
  const refOfRow = (row, sessionId) => ({
    sessionId,
    roundNo,
    seqMin: Number.isInteger(row.seqMin) && row.seqMin >= 0 ? row.seqMin : 0,
    seqMax: Number.isInteger(row.seqMax) && row.seqMax >= 0 ? row.seqMax : 0,
    turn: Number.isInteger(row.turn) ? row.turn : null,
    closedAt: textOf(row.closedAt),
  })
  const okOf = (sessionId, source, refOverride = null) => {
    const row = rowOf(sessionId)
    return {
      status: 'ok',
      sessionId,
      candidates: [],
      row,
      source,
      ref: isObject(refOverride) ? refOverride : refOfRow(isObject(row) ? row : {}, sessionId),
    }
  }
  // ① ack 闸模式：调用方会话优先（仅本批 acked 轮；默认 targets-first 不变）。
  if (callerFirst && preferred !== '' && hits.some((row) => textOf(row.sessionId) === preferred)) return okOf(preferred, 'caller-session')
  // ② 本 item 命中行唯一会话（targets 是显式归属，优先于「同号轮唯一」）。
  if (itemSessions.length === 1) return okOf(itemSessions[0], 'item-target')
  // ③ ack/调用方会话优先（默认模式；即使同号轮在多个历史会话里都存在）。
  if (preferred !== '' && hits.some((row) => textOf(row.sessionId) === preferred)) return okOf(preferred, 'caller-session')
  // ④ pin 白名单旁路（显式人工确认；⛔ 当默认依赖）。
  if (pinned !== '') return okOf(pinned, 'pinned')
  // ⑤ item targets 多会话 ⇒ 仍歧义（⛔ 猜）；否则回退「账本唯一」，再 header 兜底/无归属。
  //    「真无归属」= 账本该轮没有任何会话行 ⇒ unattributed；多会话 ⇒ ambiguous（带 candidates）。
  if (itemSessions.length > 1) return { status: 'ambiguous', sessionId: '', candidates: itemSessions, row: null, source: 'item-target', ref: null }
  const allSessions = [...new Set(hits.map((row) => textOf(row.sessionId)))].sort()
  if (allSessions.length === 1) return okOf(allSessions[0], 'unique')
  // ⑥ full-A 持久头索引兜底：账本 0/多会话（无法判定）才生效；多会话 ⇒ ambiguous（⛔ 取第一个）。
  if (headerSessions.length === 1) {
    const hit = headerRefs.find((ref) => textOf(ref.sessionId) === headerSessions[0])
    return okOf(headerSessions[0], 'full-a-header', {
      sessionId: headerSessions[0],
      roundNo,
      seqMin: Number.isInteger(hit.seqMin) && hit.seqMin >= 0 ? hit.seqMin : 0,
      seqMax: Number.isInteger(hit.seqMax) && hit.seqMax >= 0 ? hit.seqMax : 0,
      turn: Number.isInteger(hit.turn) ? hit.turn : null,
      closedAt: '',
    })
  }
  if (headerSessions.length > 1) return { status: 'ambiguous', sessionId: '', candidates: headerSessions, row: null, source: 'full-a-header', ref: null }
  if (allSessions.length === 0) return unattributed
  return { status: 'ambiguous', sessionId: '', candidates: allSessions, row: null, source: 'ledger', ref: null }
}

/**
 * 由映射轮号 + 归属账本行构造**区间引用**（item 生成用；零会话日志依赖）。
 * - 解析顺序与 full-A/导出**同源**（`resolveRoundSessionForItemOf`）；
 * - `ok` ⇒ **只消费解析器返回的 `ref`**（seq/turn/closedAt 按来源：账本行或 full-A 头索引）；
 *   无 `ref` ⇒ 不写 `ok`（fail-visible，⛔ 用 0–0/turn ? 静默错档）；未解析 ⇒ `unattributed`/`ambiguous`（⛔ 猜）。
 *
 * @param {{rounds?:number[], attributionRows?:object[], scopeId?:string, scopeItemKey?:string, key?:string,
 *          sessionId?:string, pin?:Record<string,string>, fullHeaderRefs?:object[]}} [input]
 * @returns {object[]}
 */
export function buildRoundRefsForRowOf(input = {}) {
  const i = isObject(input) ? input : {}
  const rounds = sortedUniqueInts(i.rounds)
  const refs = []
  for (const roundNo of rounds) {
    const resolved = resolveRoundSessionForItemOf({ ...i, roundNo })
    if (resolved.status === 'ok' && textOf(resolved.sessionId) !== '' && isObject(resolved.ref)) {
      const ref = resolved.ref
      refs.push({
        sessionId: textOf(ref.sessionId) || textOf(resolved.sessionId),
        roundNo,
        seqMin: Number.isInteger(ref.seqMin) && ref.seqMin >= 0 ? ref.seqMin : 0,
        seqMax: Number.isInteger(ref.seqMax) && ref.seqMax >= 0 ? ref.seqMax : 0,
        turn: Number.isInteger(ref.turn) ? ref.turn : null,
        closedAt: textOf(ref.closedAt),
        status: 'ok',
      })
      continue
    }
    refs.push({
      sessionId: '',
      roundNo,
      seqMin: 0,
      seqMax: 0,
      turn: null,
      closedAt: '',
      status: resolved.status === 'ambiguous' ? 'ambiguous' : 'unattributed',
      ...(asArray(resolved.candidates).length === 0 ? {} : { candidates: asArray(resolved.candidates) }),
    })
  }
  return refs
}

/**
 * 解析 item md 的区间引用（新形态 `## [轮次区间]` 表；旧形态回落 `# 轮 N` 轮段 + `> 会话：`）。
 * @param {string} text
 * @returns {{found:boolean, refs:object[], pointer:object|null, sessionId:string, legacy:boolean}}
 */
export function parseItemIntervalRefsOf(text) {
  const source = String(text ?? '').replace(/\r\n/g, '\n')
  const lines = source.split('\n')
  const headAt = lines.findIndex((line) => line.startsWith('## [轮次区间]'))
  let pointer = null
  const sessionLine = lines.find((line) => line.startsWith('> 会话：'))
  const sessionId = sessionLine === undefined ? '' : textOf(sessionLine.slice('> 会话：'.length))
  if (headAt >= 0) {
    for (let at = headAt; at < lines.length; at += 1) {
      const line = lines[at].trim()
      if (!line.startsWith('> 正文：')) continue
      const path = textOf(line.slice('> 正文：'.length).split('（')[0])
      const sha = /（sha256=([0-9a-f]{64})/.exec(line)
      pointer = { path, ...(sha === null ? {} : { sha256: sha[1] }) }
      break
    }
    const refs = []
    for (const line of lines.slice(headAt)) {
      const trimmed = line.trim()
      if (!trimmed.startsWith('|')) continue
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
      if (cells.length < 6) continue
      if (cells[0] === '#' || /^-+$/.test(cells[0])) continue
      const roundNo = Number(cells[2])
      if (!Number.isInteger(roundNo) || roundNo <= 0) continue
      const sessionId = cells[1] === '?' || cells[1] === '' ? '' : cells[1]
      const seq = /^(\d+)\s*[–—−-]\s*(\d+)$/.exec(cells[3])
      refs.push({
        sessionId,
        roundNo,
        seqMin: seq === null ? 0 : Number(seq[1]),
        seqMax: seq === null ? 0 : Number(seq[2]),
        turn: /^\d+$/.test(cells[4]) ? Number(cells[4]) : null,
        closedAt: '',
        status: SCOPE_FULL_CTX_STATUSES.includes(cells[5]) ? cells[5] : (sessionId !== '' ? 'ok' : 'unattributed'),
      })
    }
    if (refs.length > 0) return { found: true, refs, pointer, sessionId, legacy: false }
  }
  // 旧 item md（全文轮段）：`> 会话：<sid>` + `# 轮 N（seq a–b，turns …，items n）`（围栏感知）
  const refs = []
  let fenceOpen = false
  for (const line of lines) {
    if (FENCE_LINE_RE.test(line.trimStart())) { fenceOpen = !fenceOpen; continue }
    if (fenceOpen) continue
    const matched = /^# 轮 (\d+)(?:（seq\s*(\d+)\s*[–—−-]\s*(\d+)[^）]*）)?/.exec(line)
    if (matched === null) continue
    const roundNo = Number(matched[1])
    if (roundNo === 0) continue
    refs.push({
      sessionId,
      roundNo,
      seqMin: matched[2] === undefined ? 0 : Number(matched[2]),
      seqMax: matched[3] === undefined ? 0 : Number(matched[3]),
      turn: null,
      closedAt: '',
      status: sessionId === '' ? 'unattributed' : 'ok',
    })
  }
  return { found: refs.length > 0, refs, pointer, sessionId, legacy: true }
}

/**
 * 采集 scope 下全部 item 的轮次区间引用（声明序读取；同一 `(sessionId,roundNo)` 只保留一份）。
 * 新 item md 的区间表自带会话；旧 item md 缺会话时用账本行**一次性**补全（⛔ 猜多会话）。
 *
 * @param {{workspace:string, scope:object, itemTexts?:Array<{key:string,title?:string,text:string}>|Record<string,string>,
 *          attributionRows?:object[], pin?:Record<string,string>}} [input]
 * @returns {{ok:true, refs:object[], itemTexts:Array<{key:string,text:string}>, sources:object[], scopeId:string}}
 */
export function collectScopeRoundRefsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const scope = isObject(i.scope) ? i.scope : {}
  const scopeId = textOf(scope.id)
  const rows = asArray(i.attributionRows).filter(isObject)
  const pin = isObject(i.pin) ? i.pin : {}
  const byKey = new Map()
  const pushRef = (ref, itemKey, preferredSessionId) => {
    let resolved = ref
    if (textOf(ref.sessionId) === '') {
      // 与 item 生成/full-A 同源解析：item targets → 当前会话 → pin → 账本唯一；⛔ 裸 roundNo 猜。
      const resolution = resolveRoundSessionForItemOf({
        roundNo: ref.roundNo,
        attributionRows: rows,
        scopeId,
        scopeItemKey: itemKey,
        key: `${scopeId}/${itemKey}`,
        sessionId: preferredSessionId,
        pin,
      })
      if (resolution.status === 'ok' && textOf(resolution.sessionId) !== '') {
        const row = isObject(resolution.row) ? resolution.row : {}
        resolved = {
          ...ref,
          sessionId: textOf(resolution.sessionId),
          seqMin: ref.seqMin > 0 ? ref.seqMin : (Number.isInteger(row.seqMin) ? row.seqMin : 0),
          seqMax: ref.seqMax > 0 ? ref.seqMax : (Number.isInteger(row.seqMax) ? row.seqMax : 0),
          turn: ref.turn ?? (Number.isInteger(row.turn) ? row.turn : null),
          closedAt: textOf(row.closedAt),
          status: 'ok',
        }
      } else if (resolution.status === 'ambiguous') {
        resolved = { ...ref, status: 'ambiguous', candidates: asArray(resolution.candidates) }
      } else {
        resolved = { ...ref, status: 'unattributed' }
      }
    }
    const key = roundRefKeyOf(resolved)
    const existing = byKey.get(key)
    if (existing === undefined) {
      byKey.set(key, { ...resolved, itemKeys: itemKey === '' ? [] : [itemKey] })
      return
    }
    if (resolved.status === 'ok' && existing.status !== 'ok') {
      existing.status = 'ok'
      existing.seqMin = resolved.seqMin > 0 ? resolved.seqMin : existing.seqMin
      existing.seqMax = resolved.seqMax > 0 ? resolved.seqMax : existing.seqMax
      existing.turn = resolved.turn ?? existing.turn
      existing.closedAt = textOf(resolved.closedAt) || existing.closedAt
    }
    if (itemKey !== '' && !existing.itemKeys.includes(itemKey)) existing.itemKeys.push(itemKey)
  }
  const sources = []
  const itemTexts = []
  const itemTextOf = (entry) => {
    if (isObject(i.itemTexts)) {
      const direct = i.itemTexts[textOf(entry.key)]
      if (typeof direct === 'string') return direct
    }
    if (Array.isArray(i.itemTexts)) {
      const hit = i.itemTexts.find((row) => isObject(row) && textOf(row.key) === textOf(entry.key))
      if (hit !== undefined && typeof hit.text === 'string') return hit.text
    }
    return ''
  }
  for (const item of asArray(scope.items)) {
    if (!isObject(item)) continue
    const key = textOf(item.key)
    if (key === '') continue
    let text = itemTextOf(item)
    if (text === '' && workspace !== '') {
      const safeKey = scopeFullSafeComponentOf(key)
      const abs = safeKey === '' ? '' : join(workspace, CONTEXT_DIR_REL, scopeId, `${safeKey}.md`)
      if (abs !== '' && existsSync(abs)) {
        try { text = readFileSync(abs, 'utf8') } catch { text = '' }
      }
    }
    if (text === '') {
      sources.push({ key, refs: 0, found: false })
      continue
    }
    itemTexts.push({ key, text })
    const parsed = parseItemIntervalRefsOf(text)
    for (const ref of parsed.refs) pushRef(ref, key, parsed.sessionId)
    sources.push({ key, refs: parsed.refs.length, found: parsed.found })
  }
  const refs = [...byKey.values()].sort((a, b) => {
    const left = textOf(a.sessionId) === '' ? '\uffff' : textOf(a.sessionId)
    const right = textOf(b.sessionId) === '' ? '\uffff' : textOf(b.sessionId)
    if (left !== right) return left.localeCompare(right)
    return a.roundNo - b.roundNo
  })
  return { ok: true, refs, itemTexts, sources, scopeId }
}

/** 渲染 full-A 的单个轮段（A 档过滤单源＝`contextRoundItemsForTier`；不可得轮只写一行可见标记）。 */
function renderScopeFullRoundSectionOf(round) {
  const ref = isObject(round) ? round : {}
  const sessionId = textOf(ref.sessionId) || '?'
  const seqMin = Number.isInteger(ref.seqMin) ? ref.seqMin : 0
  const seqMax = Number.isInteger(ref.seqMax) ? ref.seqMax : 0
  const turn = ref.turn === null || ref.turn === undefined ? '?' : ref.turn
  const status = roundRefStatusOf(ref.status)
  if (status !== 'ok') {
    return `# 轮 ${ref.roundNo}（会话 ${sessionId}，seq ${seqMin}–${seqMax}，turn ${turn}，items 0）\n> [轮不可得｜会话 ${sessionId}#${ref.roundNo}，seq ${seqMin}–${seqMax}，原因 ${roundStatusReasonOf(status)}]`
  }
  const items = contextRoundItemsForTier(ref.items, 'a')
  const lines = [`# 轮 ${ref.roundNo}（会话 ${sessionId}，seq ${seqMin}–${seqMax}，turn ${turn}，items ${items.length}）`]
  for (const item of items) {
    if (item.type === 'user') {
      const label = item.kind !== undefined && item.kind !== 'user' && item.kind !== '' ? `｜${item.kind}` : ''
      lines.push(`## [用户${label}] seq=${item.seq}`)
      lines.push('')
      lines.push(item.text)
      lines.push('')
    } else if (item.type === 'assistant') {
      lines.push(`## [助手] seq=${item.seq}`)
      if (textOf(item.thinking) !== '') { lines.push(''); lines.push('### [思考]'); lines.push(''); lines.push(item.thinking) }
      if (textOf(item.reply) !== '') { lines.push(''); lines.push('### [回复]'); lines.push(''); lines.push(item.reply) }
      lines.push('')
    }
  }
  while (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
  return lines.join('\n')
}

/**
 * 渲染 scope 全量 A 档全文（纯函数；确定性=同输入同字节；无时间戳）。
 * @param {{scope:object, rounds:object[], maxBytes?:number, keepRounds?:number}} [input]
 * @returns {{ok:true, text:string, contentBytes:number, budget:number, trim:string, trimmedRounds:object[], sessions:string[], rounds:number[], roundCount:number, userCount:number, assistantCount:number}
 *   | {ok:false, code:string, message:string, contentBytes?:number, budget?:number, trimmedRounds?:number[]}}
 */
export function renderScopeFullContextMarkdownOf(input = {}) {
  const i = isObject(input) ? input : {}
  const scope = isObject(i.scope) ? i.scope : {}
  const scopeId = textOf(scope.id)
  if (scopeId === '') return { ok: false, code: SCOPE_FULL_CTX_CODES.INVALID, message: '缺少 scope.id' }
  const maxBytes = Number.isInteger(i.maxBytes) && i.maxBytes > 0 ? i.maxBytes : SCOPE_FULL_CTX_LIMITS.maxBytes
  const keepRounds = Number.isInteger(i.keepRounds) && i.keepRounds >= 1 ? i.keepRounds : SCOPE_FULL_CTX_LIMITS.keepRounds
  // `budgetBytes` 仅测试/诊断用（生产走常量 16MB-64KB 预留；⛔ 不写 settings/context-tasks.json）。
  const budget = Number.isInteger(i.budgetBytes) && i.budgetBytes > 0
    ? i.budgetBytes
    : Math.max(0, maxBytes - SCOPE_FULL_CTX_LIMITS.headerReserveBytes)
  const allRounds = asArray(i.rounds).filter(isObject)
  if (allRounds.length === 0) return { ok: false, code: SCOPE_FULL_CTX_CODES.NO_REFS, message: '该 scope 无区间引用（item 无轮次）⇒ 不产全量档' }
  const sections = allRounds.map((round) => ({ ref: round, text: renderScopeFullRoundSectionOf(round) }))
  const bodyBytesOf = (list) => Buffer.byteLength(list.map((section) => section.text).join('\n\n'), 'utf8')
  const recencyOf = (section) => {
    const ref = section.ref
    const time = Date.parse(textOf(ref.closedAt))
    if (Number.isFinite(time)) return time
    if (Number.isInteger(ref.seqMax) && ref.seqMax > 0) return ref.seqMax
    return Number.isInteger(ref.roundNo) ? ref.roundNo : 0
  }
  let included = sections.slice()
  const dropped = []
  let trim = 'none'
  while (bodyBytesOf(included) > budget && included.length > keepRounds) {
    let oldestAt = 0
    let oldestValue = Infinity
    for (let at = 0; at < included.length; at += 1) {
      const value = recencyOf(included[at])
      if (value < oldestValue) { oldestValue = value; oldestAt = at }
    }
    const [removed] = included.splice(oldestAt, 1)
    dropped.push({ ...removed.ref, status: 'budget-trim' })
    trim = 'oldest-rounds'
  }
  const contentBytes = bodyBytesOf(included)
  if (contentBytes > budget) {
    return {
      ok: false,
      code: SCOPE_FULL_CTX_CODES.TOO_LARGE,
      message: `整轮裁剪后仍超预算（${contentBytes}B > ${budget}B；keepRounds=${keepRounds}；⛔ 不写）`,
      contentBytes,
      budget,
      trimmedRounds: dropped.map((row) => row.roundNo),
    }
  }
  let userCount = 0
  let assistantCount = 0
  for (const section of included) {
    const status = roundRefStatusOf(section.ref.status)
    if (status !== 'ok') continue
    const items = contextRoundItemsForTier(section.ref.items, 'a')
    userCount += items.filter((item) => item.type === 'user').length
    assistantCount += items.filter((item) => item.type === 'assistant').length
  }
  const sessions = [...new Set(included.map((section) => textOf(section.ref.sessionId)).filter((row) => row !== ''))].sort()
  const title = textOf(scope.title)
  const parts = []
  parts.push(`# ctx · ${scopeId}（A 档 · scope 全量）`)
  parts.push('')
  parts.push(`> scope：${scopeId}${title === '' ? '' : `「${title}」`}`)
  parts.push(`> 归属：scope ${scopeId}（正文单源；item 只引用区间；⛔ 每 item 不复制全文）`)
  parts.push(`> 采集：真实用户轮 ${userCount} / 助手正文块 ${assistantCount} / 会话 ${sessions.length}（${sessions.length === 0 ? '（无已解析会话）' : sessions.join(', ')}）`)
  parts.push('> 排序：会话按 sessionId 字典序 → 轮 roundNo 升序 → 事件 seq 升序（seq 仅会话内可比；跨会话 ⛔ 比 seq）')
  parts.push('> 档位：**A 档**＝仅真实用户消息逐字 + 助手思考/回复全文；注入/工具调用/工具结果/子代理消息/调度事件不进本档')
  parts.push('> 生成：context-export.js#generateScopeFullContextArchive（确定性；无时间戳）')
  parts.push(`> 预算：content-bytes=${contentBytes}/${budget}；trim=${trim}；trimmedRounds=${dropped.length === 0 ? '[]' : `[${dropped.map((row) => `${textOf(row.sessionId) || '?'}#${row.roundNo}`).join(', ')}]`}`)
  parts.push('> 轮索引（持久；sessionId#roundNo seq 区间/turn/status；切片只读本索引，⛔ 不回查账本）：')
  const droppedKeys = new Set(dropped.map((row) => roundRefKeyOf(row)))
  for (const round of allRounds) {
    const status = droppedKeys.has(roundRefKeyOf(round)) ? 'budget-trim' : roundRefStatusOf(round.status)
    parts.push(`> - ${textOf(round.sessionId) || '?'}#${round.roundNo} seq=${Number.isInteger(round.seqMin) ? round.seqMin : 0}–${Number.isInteger(round.seqMax) ? round.seqMax : 0} turn=${round.turn ?? '?'} status=${status}`)
  }
  parts.push('')
  parts.push('---')
  parts.push('')
  if (dropped.length > 0) {
    parts.push('## [预算裁剪｜已丢弃最旧轮次（整轮）]')
    parts.push('')
    for (const round of dropped) {
      parts.push(`- [轮不可得｜会话 ${textOf(round.sessionId) || '?'}#${round.roundNo}，seq ${Number.isInteger(round.seqMin) ? round.seqMin : 0}–${Number.isInteger(round.seqMax) ? round.seqMax : 0}，原因 budget-trim]`)
    }
    parts.push('')
  }
  for (const section of included) {
    parts.push(section.text)
    parts.push('')
  }
  const text = parts.join('\n')
  // 硬上限：文件总量（含头索引/标记）≤ 16MB；头索引超预留也不得突破上限（fail-loud，⛔ 静默超盘）。
  const fileBytes = Buffer.byteLength(text, 'utf8')
  if (fileBytes > maxBytes) {
    return {
      ok: false,
      code: SCOPE_FULL_CTX_CODES.TOO_LARGE,
      message: `全量档文件 ${fileBytes}B 超上限 ${maxBytes}B（头索引/标记超预留）⇒ ⛔ 不写`,
      contentBytes,
      budget,
      fileBytes,
      trimmedRounds: dropped.map((row) => row.roundNo),
    }
  }
  return {
    ok: true,
    text,
    contentBytes,
    budget,
    trim,
    trimmedRounds: dropped.map((row) => ({ sessionId: textOf(row.sessionId), roundNo: row.roundNo, seqMin: row.seqMin, seqMax: row.seqMax })),
    sessions,
    rounds: included.map((section) => section.ref.roundNo),
    roundCount: included.length,
    userCount,
    assistantCount,
  }
}

/**
 * 生成/刷新 scope 全量 A 档（唯一 IO；幂等：内容不变不重写）。
 * 会话正文按 `sessionId` 从会话日志索引取（进程内缓存 `ctx-round-sessions#loadSessionRoundIndex`）；
 * 日志不可得 / 归属不可判 ⇒ 写可见标记，⛔ 编造正文。
 * @param {{workspace:string, scope:object, state?:object, itemTexts?:object[]|Record<string,string>, deps?:object,
 *          maxBytes?:number, keepRounds?:number}} [input]
 * @returns {Promise<object>} 永不抛：`{ok:true, path, absolutePath, sha256, bytes, written, index, ...}` 或 `{ok:false, code, message}`
 */
export async function generateScopeFullContextArchive(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const scope = isObject(i.scope) ? i.scope : null
  if (workspace === '' || scope === null) return { ok: false, code: SCOPE_FULL_CTX_CODES.INVALID, message: '缺少 workspace/scope' }
  const scopeId = textOf(scope.id)
  if (scopeFullSafeComponentOf(scopeId) === '') return { ok: false, code: SCOPE_FULL_CTX_CODES.INVALID, message: `scopeId="${scopeId}" 非法` }
  if (scope.archived === true) return { ok: false, code: 'scope/archived', message: 'scope 已归档 ⇒ 冻结全量档（⛔ 生成/刷新）' }
  const deps = isObject(i.deps) ? i.deps : {}
  const attributionRows = asArray(isObject(i.state) && isObject(i.state.contextAttribution)
    ? i.state.contextAttribution.rounds
    : i.attributionRows).filter(isObject)
  // 环A 打回 B1：pin 白名单是**显式旁路**（R1 §2.2）；collect 解析与 item 生成/导出同源。
  let loadSessionRoundIndex = typeof deps.loadSessionRoundIndex === 'function' ? deps.loadSessionRoundIndex : undefined
  let loadSessionPinOf = typeof deps.loadSessionPinOf === 'function' ? deps.loadSessionPinOf : undefined
  if (loadSessionRoundIndex === undefined || loadSessionPinOf === undefined) {
    try {
      const mod = await import('./ctx-round-sessions.js')
      if (loadSessionRoundIndex === undefined) loadSessionRoundIndex = mod.loadSessionRoundIndex
      if (loadSessionPinOf === undefined) loadSessionPinOf = mod.loadSessionPinOf
    } catch { /* index/pin 不可用 ⇒ 后续按 fail-visible 处理 */ }
  }
  const pin = isObject(i.pin) ? i.pin : (typeof loadSessionPinOf === 'function' ? loadSessionPinOf(workspace) : {})
  const collected = collectScopeRoundRefsOf({ workspace, scope, itemTexts: i.itemTexts, attributionRows, pin })
  const refs = collected.refs
  if (refs.length === 0) {
    return { ok: false, code: SCOPE_FULL_CTX_CODES.NO_REFS, message: '该 scope 无区间引用可采集（item 无轮次/无区间表）', sources: collected.sources }
  }
  const cache = new Map()
  const trace = []
  const rounds = []
  for (const ref of refs) {
    const status = roundRefStatusOf(ref.status)
    const base = {
      sessionId: textOf(ref.sessionId),
      roundNo: ref.roundNo,
      seqMin: ref.seqMin,
      seqMax: ref.seqMax,
      turn: ref.turn,
      closedAt: textOf(ref.closedAt),
      status,
    }
    if (status !== 'ok' || base.sessionId === '') {
      rounds.push({ ...base, items: [] })
      trace.push({ sessionId: base.sessionId, round: base.roundNo, status })
      continue
    }
    let index = cache.get(base.sessionId)
    if (index === undefined) {
      index = typeof loadSessionRoundIndex === 'function'
        ? await loadSessionRoundIndex({ sessionId: base.sessionId, deps })
        : { ok: false, code: 'context/session-index-unavailable', byRound: new Map() }
      cache.set(base.sessionId, index)
    }
    if (index?.ok !== true || !(index.byRound instanceof Map) || !index.byRound.has(base.roundNo)) {
      rounds.push({ ...base, status: 'log-missing', items: [] })
      trace.push({ sessionId: base.sessionId, round: base.roundNo, status: 'log-missing' })
      continue
    }
    const round = index.byRound.get(base.roundNo)
    rounds.push({
      ...base,
      seqMin: Number.isInteger(round.seqMin) ? round.seqMin : base.seqMin,
      seqMax: Number.isInteger(round.seqMax) ? round.seqMax : base.seqMax,
      turn: Number.isInteger(round.turn) ? round.turn : base.turn,
      items: asArray(round.items),
      status: 'ok',
    })
    trace.push({ sessionId: base.sessionId, round: base.roundNo, status: 'ok' })
  }
  // 打回 B2 口径（R1 §2.3/§2.6）：refs 存在但**全不可解**（unattributed/ambiguous/log-missing）不得返回 NO_REFS
  // ——空态只属于「无 items 且无 rounds」。此处照写**头索引 + 可见缺口标记**（⛔ 编正文），供审计/后续补解析。
  const rendered = renderScopeFullContextMarkdownOf({ scope, rounds, maxBytes: i.maxBytes, keepRounds: i.keepRounds, budgetBytes: i.budgetBytes })
  if (rendered.ok !== true) return { ...rendered, trace }
  const absolutePath = scopeFullContextFilePathOf({ workspace, scopeId })
  if (absolutePath === '') return { ok: false, code: SCOPE_FULL_CTX_CODES.INVALID, message: `full-A 路径非法：scopeId=${scopeId}` }
  let same = false
  try { same = existsSync(absolutePath) && readFileSync(absolutePath, 'utf8') === rendered.text } catch { same = false }
  if (same !== true) {
    const write = writeScopeCtxAtomicOf(absolutePath, rendered.text)
    if (write.ok !== true) return { ok: false, code: SCOPE_FULL_CTX_CODES.WRITE_FAILED, message: `scope 全量档写入失败：${write.cause ?? ''}` }
  }
  const sha256 = sha256Of(rendered.text)
  const bytes = Buffer.byteLength(rendered.text, 'utf8')
  const index = {
    byKey: new Map(rounds.map((round) => [roundRefKeyOf(round), {
      sessionId: round.sessionId,
      roundNo: round.roundNo,
      seqMin: round.seqMin,
      seqMax: round.seqMax,
      turn: round.turn,
      status: round.status,
      text: renderScopeFullRoundSectionOf(round),
    }])),
    headerRefs: rounds.map((round) => ({ sessionId: round.sessionId, roundNo: round.roundNo, seqMin: round.seqMin, seqMax: round.seqMax, turn: round.turn, status: round.status })),
    sha256,
    bytes,
  }
  return {
    ok: true,
    path: displayPathOf(workspace, absolutePath),
    absolutePath,
    sha256,
    bytes,
    written: same !== true,
    contentBytes: rendered.contentBytes,
    trim: rendered.trim,
    trimmedRounds: rendered.trimmedRounds,
    sessions: rendered.sessions,
    rounds: rendered.rounds,
    roundCount: rendered.roundCount,
    userCount: rendered.userCount,
    assistantCount: rendered.assistantCount,
    trace,
    index,
  }
}

/**
 * 读 full-A 的**持久轮索引**（切片入口；⛔ 不查账本、⛔ 不解会话日志）。
 * @param {{workspace:string, scopeId:string}} [input]
 * @returns {{ok:true, path:string, absolutePath:string, sha256:string, bytes:number,
 *   rounds:object[], byKey:Map<string,object>, headerRefs:object[]}
 *   | {ok:false, code:string, message:string}}
 */
export function readScopeFullContextIndexOf(input = {}) {
  const i = isObject(input) ? input : {}
  const absolutePath = scopeFullContextFilePathOf(i)
  if (absolutePath === '') return { ok: false, code: SCOPE_FULL_CTX_CODES.INVALID, message: '缺少 workspace/scopeId（或 scopeId 非法）' }
  let text
  try { text = readFileSync(absolutePath, 'utf8') } catch {
    return { ok: false, code: 'scope/full-ctx-missing', message: `scope 全量档不存在：${absolutePath}` }
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const headerRefs = []
  for (const line of lines) {
    const matched = /^> - (\S+)#(\d+) seq=(\d+)–(\d+) turn=(\S+) status=([a-z-]+)$/.exec(line.trim())
    if (matched === null) continue
    headerRefs.push({
      sessionId: matched[1] === '?' ? '' : matched[1],
      roundNo: Number(matched[2]),
      seqMin: Number(matched[3]),
      seqMax: Number(matched[4]),
      turn: /^\d+$/.test(matched[5]) ? Number(matched[5]) : null,
      status: roundRefStatusOf(matched[6]),
    })
  }
  const sections = []
  let current = null
  let fenceOpen = false
  for (const line of lines) {
    if (FENCE_LINE_RE.test(line.trimStart())) {
      fenceOpen = !fenceOpen
      if (current !== null) current.lines.push(line)
      continue
    }
    const head = fenceOpen ? null : /^# 轮 (\d+)（会话 (.+?)，seq (\d+)–(\d+)，turn (\S+)，items \d+）$/.exec(line)
    if (head !== null) {
      current = {
        roundNo: Number(head[1]),
        sessionId: textOf(head[2]) === '?' ? '' : textOf(head[2]),
        seqMin: Number(head[3]),
        seqMax: Number(head[4]),
        turn: /^\d+$/.test(head[5]) ? Number(head[5]) : null,
        lines: [line],
      }
      sections.push(current)
      continue
    }
    if (current !== null) current.lines.push(line)
  }
  const rounds = sections.map((section) => {
    const sectionText = section.lines.join('\n').replace(/\s+$/, '')
    return { ...section, text: sectionText, sha256: sha256Of(sectionText), lines: section.lines.length }
  })
  const byKey = new Map()
  for (const round of rounds) byKey.set(roundRefKeyOf(round), round)
  return {
    ok: true,
    path: displayPathOf(textOf(i.workspace), absolutePath),
    absolutePath,
    sha256: sha256Of(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    rounds,
    byKey,
    headerRefs,
  }
}

/**
 * 按区间引用从 full-A 索引切片（导出/聚合共用；缺失段写可见「轮不可得」标记）。
 * @param {object} index `readScopeFullContextIndexOf` 结果
 * @param {object[]} refs 区间引用
 * @returns {{ok:true, text:string, missing:object[], rounds:number[]}}
 */
export function sliceRoundsOf(index, refs) {
  const byKey = isObject(index) && index.byKey instanceof Map ? index.byKey : new Map()
  const rows = asArray(refs).filter(isObject)
  const parts = []
  const missing = []
  for (const ref of rows) {
    const key = roundRefKeyOf(ref)
    const found = byKey.get(key)
    if (found !== undefined && typeof found.text === 'string') {
      parts.push(found.text)
      continue
    }
    const status = roundRefStatusOf(ref.status)
    missing.push({ sessionId: textOf(ref.sessionId), roundNo: ref.roundNo, status })
    parts.push(`# 轮 ${ref.roundNo}（会话 ${textOf(ref.sessionId) || '?'}，seq ${Number.isInteger(ref.seqMin) ? ref.seqMin : 0}–${Number.isInteger(ref.seqMax) ? ref.seqMax : 0}，turn ${ref.turn ?? '?'}，items 0）`)
    parts.push('')
    parts.push(`> [轮不可得｜会话 ${textOf(ref.sessionId) || '?'}#${ref.roundNo}，seq ${Number.isInteger(ref.seqMin) ? ref.seqMin : 0}–${Number.isInteger(ref.seqMax) ? ref.seqMax : 0}，原因 ${status === 'ok' ? 'full-index-missing' : status}]`)
  }
  return { ok: true, text: parts.join('\n\n'), missing, rounds: rows.map((ref) => ref.roundNo) }
}

// ---------------------------------------------------------------------------
// ① 导出主流程（A 档默认；全量档按需；确定性=重跑字节一致）
// ---------------------------------------------------------------------------

const readFileBufferOf = (file, deps) => {
  const read = typeof deps.readFileBuffer === 'function' ? deps.readFileBuffer : (path) => readFileSync(path)
  return read(file)
}
const writeFileTextOf = (file, text, deps) => {
  const write = typeof deps.writeFile === 'function' ? deps.writeFile : (path, data) => writeFileSync(path, data, 'utf8')
  return write(file, text)
}
const mkdirOf = (dir, deps) => (typeof deps.mkdir === 'function' ? deps.mkdir(dir) : mkdirSync(dir, { recursive: true }))

/**
 * 导出上下文档案（A 档默认；`tier:'full'` 按需）。
 *
 * @param {object} input
 * @param {string} input.workspace 工作区根（产出目录默认 `<workspace>/<CONTEXT_DIR_REL>`）
 * @param {string} [input.sessionId] 会话 id（与 `logFile` 二选一；复用 lead-session 定位）
 * @param {string} [input.logFile] 显式会话日志文件（测试/fixture 用）
 * @param {object} [input.mapping] 已加载映射表（缺省从磁盘读）
 * @param {object} [input.state] 已读 state（归属面；缺省空）
 * @param {'a'|'full'} [input.tier] 档位覆盖（缺省 mapping.config.tier）
 * @param {string} [input.outputDir] 产出目录覆盖（缺省 `<workspace>/<CONTEXT_DIR_REL>`）
 * @param {boolean} [input.writeEmptyTasks] 零轮任务写**空骨架**（早期版本 F5 Ring1；缺省 false=旧行为 skip 不写）
 * @param {string[]} [input.taskKeys] 只渲染/写回这些 task（旧 key/树地址皆可；早期版本 F5 Ring1 增量刷新用）
 * @param {string} [input.scopeId] 只渲染/写回该 scope 下的 task（早期版本 F5 Ring1）
 * @param {object} [input.deps] 注入面（readFileBuffer/writeFile/mkdir/readFile/homeDir/zstd）
 * @returns {Promise<object>} 永不抛：`{ok:false, code, message}` 或导出结果
 */
export async function exportContextArchives(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace', message: '缺少 workspace' }
  const deps = isObject(i.deps) ? i.deps : {}
  // 环A 打回 B1：导出解析与 item 生成/collect 同源；pin 白名单为显式旁路。
  const pin = isObject(i.pin)
    ? i.pin
    : await (async () => {
      try {
        const mod = await import('./ctx-round-sessions.js')
        return typeof mod.loadSessionPinOf === 'function' ? mod.loadSessionPinOf(workspace) : {}
      } catch { return {} }
    })()
  try {
    const loaded = isObject(i.mapping) ? { ok: true, mapping: normalizeContextMapping(i.mapping).mapping, errors: [] } : loadContextMapping(workspace, deps)
    const mapping = loaded.mapping
    const tier = CONTEXT_TIERS.includes(i.tier) ? i.tier : mapping.config.tier
    const outputDir = textOf(i.outputDir) !== '' ? textOf(i.outputDir) : join(workspace, CONTEXT_DIR_REL)
    mkdirOf(outputDir, deps)
    const located = await locateSessionLogFile({ sessionId: i.sessionId, file: i.logFile, homeDir: deps.homeDir })
    if (located.ok !== true) return { ok: false, code: located.code ?? 'session-log-missing', message: '会话日志定位失败（用 --session 或 --log 指定；⛔ 不猜）' }
    const buffer = readFileBufferOf(located.path, deps)
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return { ok: false, code: 'context/empty-log', message: `会话日志为空：${located.path}` }
    const decoded = decodeSessionLogBuffer(buffer, deps)
    if (decoded.ok !== true) return { ok: false, code: decoded.code, message: decoded.message, stats: decoded.stats }
    const built = buildRoundsFromEvents(decoded.events, {
      fullTier: tier === 'full',
      maxToolResultBytes: mapping.config.fullTierMaxBytesPerFile,
    })
    if (built.ok !== true) return { ok: false, code: built.code, message: '无 rounds 可导出' }
    const ownership = ownershipOfState(i.state)
    const candidates = roundAttributionCandidates(built.rounds, ownership)
    const merged = mergeAttribution({ mapping, candidates, state: i.state })
    const roundByNo = new Map(built.rounds.map((round) => [round.round, round]))
    const writes = []
    const tasksOut = []
    let totalBytes = 0
    const errors = []
    // 早期版本 F5 Ring1（显式选项；缺省=false/空 ⇒ 旧行为逐字不变）：
    //  - `writeEmptyTasks`：零轮任务由「skip 不写」改为写**空骨架**（初稿 header，合法；Ring1 判据）；
    //  - `taskKeys` / `scopeId`：只渲染/写回受影响 task（增量刷新用；其余文件/映射叶不动）。
    const writeEmptyTasks = i.writeEmptyTasks === true
    // 环A：导出物化模式（缺省 '' ⇒ 旧行为逐字不变）。
    const materialize = i.materialize === 'slice' ? 'slice' : (i.materialize === 'refs' ? 'refs' : '')
    const taskKeyFilter = asArray(i.taskKeys).map((key) => textOf(key)).filter((key) => key !== '')
    const scopeIdFilter = textOf(i.scopeId)
    let selectedTasks = merged.tasks
    if (taskKeyFilter.length > 0) {
      const selectedKeys = new Set()
      for (const token of taskKeyFilter) {
        const resolved = resolveContextTaskAddress(mapping, token)
        if (resolved.ok === true) selectedKeys.add(resolved.row.key)
        else errors.push({ code: 'task-key-not-found', key: token, message: `taskKeys 过滤项无法解析（旧 key/树地址）：${token}` })
      }
      if (selectedKeys.size === 0) {
        return { ok: false, code: 'context/task-key-not-found', message: `taskKeys 过滤项均无法解析：${taskKeyFilter.join('/')}（⛔ 不静默导出全部）`, errors }
      }
      selectedTasks = selectedTasks.filter((task) => selectedKeys.has(task.key))
    }
    if (scopeIdFilter !== '') selectedTasks = selectedTasks.filter((task) => task.scopeId === scopeIdFilter)
    for (const task of selectedTasks) {
      const taskRounds = []
      for (const roundNumber of task.rounds) {
        const round = roundByNo.get(roundNumber)
        if (round === undefined) {
          errors.push({ code: 'round-missing', taskKey: task.key, round: roundNumber, message: `轮 ${roundNumber} 在会话日志中不存在（映射越界；⛔ 不静默忽略）` })
          continue
        }
        taskRounds.push(round)
      }
      if (taskRounds.length === 0) {
        if (!writeEmptyTasks) {
          tasksOut.push({
            key: task.key,
            desc: task.desc,
            status: task.status,
            address: task.address,
            node: task.node,
            ...(task.scopeId === undefined ? {} : { scopeId: task.scopeId }),
            ...(task.chainId === undefined ? {} : { chainId: task.chainId }),
            ...(task.ticketId === undefined ? {} : { ticketId: task.ticketId }),
            attribution: { mechanicalRounds: task.attribution.mechanicalRounds, leadRounds: task.attribution.leadRounds, rounds: [] },
            files: [],
            skipped: 'no-rounds',
          })
          continue
        }
        // 空轮次合法：写空骨架（初稿 header；本轮 ⛔ 不写/不覆盖 _manifest 之外无副作用）。
        const emptySuffix = tier === 'full' ? `${task.key}.full.md` : `${task.key}.md`
        const emptyPath = join(outputDir, emptySuffix)
        const emptyRendered = renderContextTaskMarkdown({
          task: { ...task, files: task.files },
          rounds: [],
          tier,
          workspace,
          draft: true,
          bindRange: { from: 0, to: 0, rounds: [] },
          sessionId: textOf(i.sessionId),
        })
        const emptyBytes = Buffer.byteLength(emptyRendered.text, 'utf8')
        const emptySha256 = sha256Of(emptyRendered.text)
        writes.push({ path: emptyPath, text: emptyRendered.text })
        totalBytes += emptyBytes
        tasksOut.push({
          key: task.key,
          desc: task.desc,
          status: task.status,
          address: task.address,
          node: task.node,
          ...(task.chainId === undefined ? {} : { chainId: task.chainId }),
          ...(task.scopeId === undefined ? {} : { scopeId: task.scopeId }),
          ...(task.scopeItemKey === undefined ? {} : { scopeItemKey: task.scopeItemKey }),
          ...(task.ticketId === undefined ? {} : { ticketId: task.ticketId }),
          tier,
          attribution: { mechanicalRounds: task.attribution.mechanicalRounds, leadRounds: task.attribution.leadRounds, rounds: [], byRound: {} },
          files: [{ path: displayPathOf(workspace, emptyPath), bytes: emptyBytes, sha256: emptySha256 }],
          emptySkeleton: true,
        })
        continue
      }
      // 环A（T-20261206-682）：导出切片模式（显式 `materialize:'refs'|'slice'`；缺省 ⇒ 旧行为逐字不变）。
      //  - `'refs'`：item 只出区间表 + full-A 指针（⛔ 复制正文）；
      //  - `'slice'`：区间表之后按区间把 full-A 正文切片进导出文件（逐行等于 full-A 原文）。
      let rendered
      if (materialize !== '' && tier !== 'full') {
        let attributionRows = asArray(isObject(i.state) && isObject(i.state.contextAttribution) ? i.state.contextAttribution.rounds : []).filter(isObject)
        let refs = buildRoundRefsForRowOf({
          rounds: task.rounds,
          attributionRows,
          scopeId: textOf(task.scopeId),
          scopeItemKey: textOf(task.scopeItemKey),
          key: textOf(task.key),
          sessionId: textOf(i.sessionId),
          pin,
        })
        const ptr = textOf(task.scopeId) === '' ? null : scopeFullContextPointerOf(workspace, task.scopeId)
        rendered = renderContextTaskMarkdown({
          task: { ...task, files: task.files },
          rounds: [],
          tier: 'a',
          workspace,
          roundRefs: refs,
          ...(ptr === null ? {} : { fullCtx: ptr }),
          commit: true,
          taskSpec: null,
        })
        if (materialize === 'slice' && textOf(task.scopeId) !== '') {
          const index = readScopeFullContextIndexOf({ workspace, scopeId: task.scopeId })
          if (index.ok === true) {
            const sliced = sliceRoundsOf(index, refs)
            rendered = { key: rendered.key, text: `${rendered.text}\n\n${sliced.text}\n` }
          }
        }
      } else {
        rendered = renderContextTaskMarkdown({ task: { ...task, files: task.files }, rounds: taskRounds, tier, workspace, sessionId: textOf(i.sessionId) })
      }
      const suffix = tier === 'full' ? `${task.key}.full.md` : `${task.key}.md`
      const filePath = join(outputDir, suffix)
      const bytes = Buffer.byteLength(rendered.text, 'utf8')
      const sha256 = sha256Of(rendered.text)
      writes.push({ path: filePath, text: rendered.text })
      totalBytes += bytes
      tasksOut.push({
        key: task.key,
        desc: task.desc,
        status: task.status,
        address: task.address,
        node: task.node,
        ...(task.chainId === undefined ? {} : { chainId: task.chainId }),
        ...(task.scopeId === undefined ? {} : { scopeId: task.scopeId }),
        ...(task.scopeItemKey === undefined ? {} : { scopeItemKey: task.scopeItemKey }),
        ...(task.ticketId === undefined ? {} : { ticketId: task.ticketId }),
        tier,
        attribution: {
          mechanicalRounds: task.attribution.mechanicalRounds,
          leadRounds: task.attribution.leadRounds,
          rounds: task.rounds,
          byRound: task.attribution.byRound,
        },
        files: [{ path: displayPathOf(workspace, filePath), bytes, sha256 }],
      })
    }
    if (totalBytes > mapping.config.maxTotalBytes) {
      return {
        ok: false,
        code: 'context/export-quota-exceeded',
        message: `导出总盘超上限：${totalBytes}B > config.maxTotalBytes=${mapping.config.maxTotalBytes}B（⛔ 不静默截断；调映射表 config 或先清理）`,
        totalBytes,
        maxTotalBytes: mapping.config.maxTotalBytes,
      }
    }
    const manifest = {
      schema: CONTEXT_MAPPING_VERSION,
      kind: 'context-export-manifest',
      tier,
      outputDir: displayPathOf(workspace, outputDir),
      source: {
        sessionId: textOf(i.sessionId),
        log: { path: displayPathOf(workspace, located.path), bytes: decoded.stats.bytes, sha256: decoded.stats.sha256 },
        frames: decoded.stats.frames,
        decodedFrames: decoded.stats.decodedFrames,
        skippedFrames: decoded.stats.skippedFrames,
        tornTail: decoded.stats.tornTail === true,
        events: built.stats.events,
        turns: built.stats.turns,
        rounds: built.stats.rounds,
        seqRange: built.stats.seqRange,
      },
      tasks: tasksOut,
      // 早期版本 B1：manifest 按 **scope 一级** 分组（tasks 保留平铺便于旧读者/审计；scopes 为一级视图）。
      scopes: groupContextTasksByScope(tasksOut).scopes.map((group) => ({
        scopeId: group.scopeId,
        address: group.address,
        tasks: group.tasks.map((task) => ({ key: task.key, address: task.address, tier: task.tier, files: asArray(task.files).map((file) => file.path) })),
      })),
      legacy: groupContextTasksByScope(tasksOut).legacy.map((task) => ({ key: task.key, address: task.address, tier: task.tier })),
      mappingVersion: CONTEXT_MAPPING_VERSION,
      unattributed: {
        policy: merged.notes.policy,
        rounds: merged.unattributedRounds,
        protected: true,
        note: '无归属 rounds 不进任何任务档案、不进清理清单；仍按 M 压缩 3 轮/3h 时间地板处理（⛔ 硬塞任务）',
      },
      totals: {
        tasks: tasksOut.length,
        exportedTasks: tasksOut.filter((task) => task.skipped === undefined).length,
        files: writes.length,
        bytes: totalBytes,
        rounds: built.stats.rounds,
      },
      limits: {
        maxTotalBytes: mapping.config.maxTotalBytes,
        inlineMaxBytes: mapping.config.inlineMaxBytes,
        inlineTotalMaxBytes: mapping.config.inlineTotalMaxBytes,
        fullTierMaxBytesPerFile: mapping.config.fullTierMaxBytesPerFile,
      },
      errors,
      regenerable: true,
      note: '确定性导出：同一日志+映射重跑字节一致（无时间戳）；全量档按需（tier=full）',
    }
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`
    const manifestPath = join(outputDir, CONTEXT_MANIFEST_NAME)
    mkdirOf(join(outputDir), deps)
    for (const write of writes) {
      mkdirOf(dirname(write.path), deps)
      writeFileTextOf(write.path, write.text, deps)
    }
    writeFileTextOf(manifestPath, manifestText, deps)
    // 映射表回写：导出产物写入 `task.exports`（与人工维护的 `files` 指针分离 ⇒ 重跑字节一致）。
    // 早期版本 B1：按 **树地址** 写回叶子（v2），兼容层由 normalize/serialize 同步（⛔ 平铺改法）。
    let nextMapping = normalizeContextMapping(mapping).mapping
    for (const taskOut of tasksOut) {
      if (asArray(taskOut.files).length === 0) continue
      const target = taskOut.address ?? taskOut.key
      const resolved = resolveContextTaskAddress(nextMapping, target)
      if (resolved.ok !== true) continue
      const byPath = new Map(asArray(resolved.row.exports).map((file) => [file.path, file]))
      for (const file of taskOut.files) byPath.set(file.path, { path: file.path, tier, bytes: file.bytes, sha256: file.sha256 })
      const updated = updateContextTask(nextMapping, target, { exports: [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)) })
      if (updated.ok === true) nextMapping = updated.mapping
    }
    const saved = saveContextMapping(workspace, nextMapping, deps)
    if (saved.ok !== true) {
      return { ok: false, code: saved.code ?? 'mapping-write-failed', message: saved.message ?? '映射表回写失败', manifestPath, totalBytes }
    }
    return {
      ok: true,
      tier,
      outputDir,
      manifestPath,
      manifestBytes: Buffer.byteLength(manifestText, 'utf8'),
      manifestSha256: sha256Of(manifestText),
      totalBytes,
      tasks: tasksOut,
      unattributed: merged.unattributedRounds,
      source: manifest.source,
      errors,
      mappingPath: saved.path,
      mappingSha256: saved.sha256,
    }
  } catch (error) {
    return { ok: false, code: 'context/export-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

// ---------------------------------------------------------------------------
// ⑤ 里程碑清理（按映射精确切；文件不齐 ⇒ fail-loud 不执行；默认 dryRun）
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ⑤-pre 索引表条目自动清理（T-20261205-612 · 授权：docs/授权范围-2026-12-05-上下文索引表自动清理.md）
//
// 问题：`mapping.tasks` 兼容层被「scope 已归档 / scope 已不存在」的死条目占满 `config.maxTasks`
// （`assignContextTask:646` 数的是 `Object.keys(base.tasks).length`）⇒ 新 scope 建不出 task。
// 范式照搬 `compression-delegation.js#pruneCompressionDelegations`：
//  - **纯函数**（⛔ 不改入参 mapping；返回新 mapping 或 null）、**幂等**（changed=false ⇒ 调用方零写盘）、
//  - **不可判定 ⇒ 保留**（结构异常 / scopeId 空 / state 读不到 / 共用子树 ⇒ 进 `undecidable` 不动）。
// 写回必须「归一后整体重建保留集」：`normalizeContextMapping` 会把带 scopeId 的兼容层行按行内 scopeId
// **重新落回树**（只删树 ⇒ 复活），也会让兼容层**覆盖树**（只删兼容层 ⇒ 静默迁址）⇒ 两处同时收敛。
// 边界：⛔ 新 schemaVersion / ⛔ 新 settings 键 / ⛔ 新事件 kind（审计走 trace）/ ⛔ 新 timer / ⛔ 升 maxTasks。
// ---------------------------------------------------------------------------

/** 已清 scopeId 列表截断上限（可观测字段有界）。 */
export const CONTEXT_TASK_PRUNE_LIST_MAX = 20

/**
 * state.scopes → Map<scopeId, scope 记录>（**兼容数组与对象两种形状**；记录非法 ⇒ 原样放入，
 * 由判定处按「非对象 ⇒ 不可判定」处理，⛔ 在这里静默当「不存在」）。
 * @param {unknown} scopes
 * @returns {Map<string, unknown>} 非法输入 ⇒ 空 Map
 */
function scopeIndexOf(scopes) {
  const index = new Map()
  try {
    if (Array.isArray(scopes)) {
      for (const row of scopes) {
        if (!isObject(row)) continue
        const id = textOf(row.id)
        if (id !== '' && !index.has(id)) index.set(id, row)
      }
      return index
    }
    if (isObject(scopes)) {
      for (const [rawId, row] of Object.entries(scopes)) {
        const id = textOf(rawId)
        if (id !== '') index.set(id, row)
      }
    }
  } catch {
    return new Map()
  }
  return index
}

/** 树叶子容器（冻结空对象；只读遍历用）。 */
const EMPTY_LEAF_MAP = Object.freeze({})

/** 节点下的三类叶子容器（scope.tasks / chains[].tasks / chains[].tickets；非对象 ⇒ 空）。 */
function leafMapsOfNode(scope) {
  const chains = isObject(scope?.chains) ? scope.chains : EMPTY_LEAF_MAP
  return {
    scopeTasks: isObject(scope?.tasks) ? scope.tasks : EMPTY_LEAF_MAP,
    chains,
  }
}

/** 遍历节点全部叶子：回调 (key, leaf, path:('task'|'chainTask'|'ticket'), chainId, ticketId)。 */
function forEachLeafOfNode(scope, visit) {
  const { scopeTasks, chains } = leafMapsOfNode(scope)
  for (const [key, leaf] of Object.entries(scopeTasks)) visit(key, leaf, 'task', '', '')
  for (const [chainId, chain] of Object.entries(chains)) {
    if (!isObject(chain)) continue
    const chainTasks = isObject(chain.tasks) ? chain.tasks : EMPTY_LEAF_MAP
    const chainTickets = isObject(chain.tickets) ? chain.tickets : EMPTY_LEAF_MAP
    for (const [key, leaf] of Object.entries(chainTasks)) visit(key, leaf, 'chainTask', chainId, '')
    for (const [ticketId, leaf] of Object.entries(chainTickets)) visit(key, leaf, 'ticket', chainId, ticketId)
  }
}

/** 清空节点叶子（保留 id/desc/archived/sourcePath；投影按空叶重算 ⇒ 不残留旧计数）。 */
function clearLeavesOfNode(scope) {
  const next = isObject(scope) ? { ...scope } : {}
  next.tasks = {}
  const chains = {}
  for (const [chainId, chain] of Object.entries(leafMapsOfNode(scope).chains)) {
    if (!isObject(chain)) continue
    chains[chainId] = { ...chain, tasks: {}, tickets: {}, projection: projectionOfLeaves([], Object.keys(isObject(chain.tickets) ? chain.tickets : {}).length) }
  }
  next.chains = chains
  next.projection = {
    ...projectionOfLeaves([], Object.keys(chains).length),
    tickets: 0,
  }
  return next
}

/** 节点是否已无叶子（stdout 投影/计数一致性用）。 */
function nodeHasNoLeaves(scope) {
  let found = false
  forEachLeafOfNode(scope, () => { found = true })
  return found === false
}

/**
 * **纯函数**：规划索引表孤儿条目清理（判据见授权文档 §四 + 2026-12-05 勘误）。
 *
 * 可清 ⇔ 叶子位于 `mapping.scopes[scopeId]` 之下 **且**：
 *   - `scopeId` 为空 ⇒ 不可判定（保留）；
 *   - `scopeId` ∉ `state.scopes`（数组/对象两种形状） ⇒ **孤儿，清**；
 *   - `state.scopes[scopeId]` 非对象 ⇒ 不可判定（保留，⛔ 当「不存在」）；
 *   - `state.scopes[scopeId].archived === true` ⇒ **宿主已归档，清**；
 *   - 存在且未归档（`archived !== true`）⇒ **⛔ 绝对保护**。
 * 另外：叶子非对象 ⇒ 不可判定；`mapping.legacy.tasks` 一律不动（无 scopeId，判据 #3）。
 *
 * 共用子树（同 key 出现在多个 scope 节点）：
 *   - key 被可清节点与保留节点的叶子**共用** ⇒ 该 key 不动（宁可留不可误删）；
 *   - 多个可清节点共用同 key ⇒ 保留其中一个承载（其余节点同 key 处删除，避免 key 序号丢失）。
 *
 * 兼容层同步收敛：写回的 `tasks` 只保留「仍在 scope 树里被承载的 key」∪「`legacy.tasks` 的 key」
 * （`serializeContextMapping` 会由 `normalized.tasks` 重建兼容层 ⇒ 一并收敛）。
 *
 * ⛔ 不改入参 `mapping`/`state`（只在无变更时把入参 mapping 原样返回、`changed=false`）。
 *
 * @param {object} mapping 映射表（任意形状；内部先 `normalizeContextMapping` 再判定）
 * @param {object} state workspace state（**只读**；`scopes` 兼容数组/对象）
 * @param {{maxIds?:number}} [options]
 * @returns {{ok:boolean, changed:boolean, beforeCount:number, afterCount:number,
 *   keysBefore:number, keysAfter:number, targetBefore:number, targetAfter:number,
 *   prunedScopeIds:string[], prunedCount:number, archivedScopes:number, orphanScopes:number,
 *   leafCount:number, keptCount:number,
 *   undecidable:object[], mapping:object|null}}
 */
export function planContextTaskPrune(mapping, state, options = {}) {
  const opts = isObject(options) ? options : {}
  const listMax = Number.isInteger(opts.maxIds) && opts.maxIds > 0 ? opts.maxIds : CONTEXT_TASK_PRUNE_LIST_MAX
  try {
    const normalized = normalizeContextMapping(mapping)
    const base = normalized.mapping
    const undecidable = []
    const keysBefore = Object.keys(base.tasks).length
    const targetBefore = keysBefore
    // 判据 #3（T-20261205-614 / T-20261205-617）：结构不可承载 ⇒ 归一化会静默丢弃该行/节点。
    // 若继续按归一结果重建写回，它会在写回时**静默消失**（= 删除）⇒ 整个清理跳过、原文件一字不动。
    // 三类（任一非空即整体跳过，与既有 task-not-object 同口径）：
    //   - 叶非对象（`task-not-object`）；
    //   - scope 节点非对象（`scope-invalid` 且 `nodeNotObject`）；
    //   - chain 节点非对象（`chain-invalid` 且 `nodeNotObject`）。
    // 空 scopeId/chainId 不在此列：其叶子落 legacy 且**保留**（m204 r2-06 / m183 r3-05），属可判定不删、⛔ 不挡清理。
    for (const row of asArray(normalized.errors)) {
      if (!isObject(row)) continue
      if (row.code === 'task-not-object') {
        undecidable.push({
          code: 'leaf-not-object',
          key: textOf(row.key),
          reason: '叶非对象 ⇒ 保留原文件不重建（⛔ 删除）',
        })
        continue
      }
      if (row.code === 'scope-invalid' && row.nodeNotObject === true) {
        undecidable.push({
          code: 'scope-not-object',
          scopeId: textOf(row.scopeId),
          reason: 'scope 节点非对象 ⇒ 保留原文件不重建（⛔ 删除）',
        })
        continue
      }
      if (row.code === 'chain-invalid' && row.nodeNotObject === true) {
        undecidable.push({
          code: 'chain-not-object',
          scopeId: textOf(row.scopeId),
          chainId: textOf(row.chainId),
          reason: 'chain 节点非对象 ⇒ 保留原文件不重建（⛔ 删除）',
        })
      }
    }
    if (undecidable.length > 0) {
      return {
        ok: false,
        changed: false,
        beforeCount: keysBefore,
        afterCount: keysBefore,
        keysBefore,
        keysAfter: keysBefore,
        targetBefore,
        targetAfter: targetBefore,
        leafCount: 0,
        keptCount: keysBefore,
        prunedScopeIds: [],
        prunedCount: 0,
        archivedScopes: 0,
        orphanScopes: 0,
        undecidable,
        mapping: null,
      }
    }
    // state 读不到 / scopes 形状不可判定 ⇒ 整个清理跳过（⛔ 猜）。
    const stateDoc = isObject(state) ? state : null
    const rawScopes = stateDoc === null ? undefined : stateDoc.scopes
    // null / undefined（state 没有 scopes 事实）⇒ 不可判定（⛔ 把「不知道」当「空集合=全是孤儿」清光）；
    // 只接受数组或对象两种形状（授权：必须兼容两种形状）。
    if (rawScopes === undefined || rawScopes === null || (Array.isArray(rawScopes) !== true && isObject(rawScopes) !== true)) {
      undecidable.push({
        code: stateDoc === null ? 'state-unavailable' : 'state-scopes-undecidable',
        reason: stateDoc === null ? 'state 不可读 ⇒ 不猜' : `state.scopes 形状不支持（${rawScopes === null ? 'null' : typeof rawScopes}）`,
      })
      return {
        ok: false,
        changed: false,
        beforeCount: base.scopes === undefined ? 0 : Object.keys(base.scopes).length,
        afterCount: Object.keys(isObject(base.scopes) ? base.scopes : {}).length,
        keysBefore,
        keysAfter: keysBefore,
        targetBefore,
        targetAfter: targetBefore,
        leafCount: 0,
        keptCount: 0,
        prunedScopeIds: [],
        prunedCount: 0,
        archivedScopes: 0,
        orphanScopes: 0,
        undecidable,
        mapping: null,
      }
    }
    const scopeIndex = scopeIndexOf(rawScopes)
    // ① 逐 scope 节点逐叶判定（只判定位于 mapping.scopes[scopeId] 之下的叶子）。
    const verdictOfScope = new Map()
    const leafTotalByNode = new Map()
    for (const [scopeId, scope] of Object.entries(isObject(base.scopes) ? base.scopes : {})) {
      const decisionOf = () => {
        if (scopeIndex.has(scopeId) === false) return { verdict: 'prune', reason: 'scope-missing' }
        const row = scopeIndex.get(scopeId)
        if (!isObject(row)) return { verdict: 'undecidable', reason: 'scope-record-not-object' }
        if (row.archived === true) return { verdict: 'prune', reason: 'scope-archived' }
        return { verdict: 'keep', reason: 'scope-active' }
      }
      const decision = scopeId === '' ? { verdict: 'undecidable', reason: 'scope-id-empty' } : decisionOf()
      let leafTotal = 0
      let prunable = 0
      if (!isObject(scope)) {
        undecidable.push({ code: 'scope-node-not-object', scopeId })
      } else {
        forEachLeafOfNode(scope, (key, leaf) => {
          leafTotal += 1
          if (!isObject(leaf)) { undecidable.push({ code: 'leaf-not-object', scopeId, key }); return }
          if (decision.verdict === 'keep') return
          if (decision.verdict === 'undecidable') return
          prunable += 1
        })
      }
      leafTotalByNode.set(scopeId, leafTotal)
      verdictOfScope.set(scopeId, {
        ...decision,
        leafTotal,
        prunable,
        // 整节点可清 ⇔ 有叶子、全部叶子可清；否则节点保留（只清其可清叶子）。
        wholeNode: decision.verdict === 'prune' && leafTotal > 0 && prunable === leafTotal,
      })
    }
    // ② 共用子树：可清节点里的 key 若同时被保留节点（或不可判定节点）承载 ⇒ 该 key 不动。
    //   `protectedKeys` = 保留节点 ∪ 不可判定节点承载的 key（宁可留不可误删）；
    //   **可清节点之间**共用不下发（按出现顺序先登记者承载，其余节点同 key 处让位）。
    const keptLeafKeys = new Set()
    const undecidableLeafKeys = new Set()
    const protectedKeys = new Set()
    for (const [scopeId, verdict] of verdictOfScope.entries()) {
      if (verdict.verdict === 'prune') continue
      forEachLeafOfNode(base.scopes[scopeId], (key, leaf) => {
        if (!isObject(leaf)) return
        protectedKeys.add(key)
        if (verdict.verdict === 'keep') { keptLeafKeys.add(key); return }
        undecidableLeafKeys.add(key)
        // 不可判定节点的叶子逐条如实上报（保留 ≠ 静默）。
        undecidable.push({ code: verdict.reason, scopeId, key })
      })
    }
    const isRemovableLeafKey = (key) => protectedKeys.has(key) !== true
    const sharedPruned = new Set()
    for (const [scopeId, verdict] of verdictOfScope.entries()) {
      if (verdict.verdict !== 'prune') continue
      forEachLeafOfNode(base.scopes[scopeId], (key, leaf) => {
        if (!isObject(leaf) || isRemovableLeafKey(key)) return
        // 只有「可清节点之间」共用才算需要裁决的共用；与保留/不可判定节点共用是正常保护。
        if (keptLeafKeys.has(key) || undecidableLeafKeys.has(key)) return
        sharedPruned.add(key)
        undecidable.push({ code: 'shared-key-across-nodes', scopeId, key })
      })
    }
    // ③ 重建保留集（⛔ 不改入参：全部新建对象）。
    const nextScopes = {}
    const survivorOwnerOf = new Map()
    const removedLeafKeys = []
    for (const scopeId of Object.keys(isObject(base.scopes) ? base.scopes : {})) {
      const scope = base.scopes[scopeId]
      const verdict = verdictOfScope.get(scopeId)
      if (!isObject(scope) || verdict === undefined) continue
      if (verdict.wholeNode !== true) {
        nextScopes[scopeId] = scope
        forEachLeafOfNode(scope, (key) => { if (!survivorOwnerOf.has(key)) survivorOwnerOf.set(key, scopeId) })
        continue
      }
      // 整节点可清（其下全部叶子都可清）：先收集必须留的叶子（与别的可清节点共用 ⇒ 保留本节点承载）。
      const forced = []
      forEachLeafOfNode(scope, (key, leaf, path, chainId, ticketId) => {
        if (!isObject(leaf)) return
        if (isRemovableLeafKey(key)) { removedLeafKeys.push(key); return }
        forced.push({ key, leaf, path, chainId, ticketId })
      })
      if (forced.length === 0) {
        // 整节点删除（T-20261205-614 · R3 修空壳）：全叶可清的节点**整体不出现在结果映射**。
        // 旧实现「清空叶子后保留空壳」会让 plan.mapping.scopes 残留可清节点，与卡面「整节点删除」不符；
        // 节点元数据（id/desc/archived/sourcePath）事实在 state.scopes / 归一前原始层，⛔ 不靠空壳保存。
        continue
      }
      // 有共用 key ⇒ 节点保留，只清其余叶子（该节点不再「整节点删除」，但 key 序号照样减少）。
      const rebuilt = { ...scope, tasks: {} }
      const chains = {}
      for (const [chainId, chain] of Object.entries(leafMapsOfNode(scope).chains)) {
        if (!isObject(chain)) { chains[chainId] = chain; continue }
        chains[chainId] = { ...chain, tasks: {}, tickets: {} }
      }
      rebuilt.chains = chains
      let keptInNode = 0
      for (const row of forced) {
        if (row.path === 'task') { rebuilt.tasks[row.key] = row.leaf; keptInNode += 1; continue }
        const chain = chains[row.chainId] ?? (chains[row.chainId] = { chainId: row.chainId, desc: '', tasks: {}, tickets: {} })
        if (row.path === 'ticket') { chain.tickets[row.ticketId] = row.leaf; keptInNode += 1; continue }
        chain.tasks[row.key] = row.leaf
        keptInNode += 1
      }
      // 投影按当前叶子重算（导出/清理/看板都读投影 ⇒ 不能残留旧计数）。
      for (const chain of Object.values(chains)) {
        if (!isObject(chain)) continue
        const chainLeaves = [...Object.values(chain.tasks ?? {}), ...Object.values(chain.tickets ?? {})]
        chain.projection = projectionOfLeaves(chainLeaves, Object.keys(chain.tickets ?? {}).length)
      }
      rebuilt.projection = {
        ...projectionOfLeaves(scopeLeavesOf(rebuilt), Object.keys(chains).length),
        tickets: Object.values(chains).reduce((sum, chain) => sum + (isObject(chain) ? Object.keys(chain.tickets ?? {}).length : 0), 0),
      }
      nextScopes[scopeId] = keptInNode > 0 ? rebuilt : clearLeavesOfNode(scope)
      forEachLeafOfNode(nextScopes[scopeId], (key) => {
        if (!survivorOwnerOf.has(key)) survivorOwnerOf.set(key, scopeId)
      })
    }
    // 无叶子可清 ⇒ 直接零变更返回（⛔ 不重建、不改入参；映射表原样不动）。
    if (removedLeafKeys.length === 0) {
      return {
        ok: true,
        changed: false,
        beforeCount: keysBefore,
        afterCount: keysBefore,
        keysBefore,
        keysAfter: keysBefore,
        targetBefore,
        targetAfter: targetBefore,
        leafCount: 0,
        keptCount: keysBefore,
        prunedScopeIds: [],
        prunedCount: 0,
        archivedScopes: 0,
        orphanScopes: 0,
        undecidable,
        mapping: null,
      }
    }
    // ④ 兼容层收敛：只保留「仍被 scope 树承载」∪「legacy 行」的 key（保留行内容字节等价）。
    const legacyKeys = new Set(Object.keys(isObject(base.legacy?.tasks) ? base.legacy.tasks : {}))
    const nextTasks = {}
    let removedCompat = 0
    for (const [key, row] of Object.entries(isObject(base.tasks) ? base.tasks : {})) {
      if (survivorOwnerOf.has(key) || legacyKeys.has(key)) { nextTasks[key] = row; continue }
      removedCompat += 1
    }
    // 保持归一层的稳定顺序（serialize 会再排一次；这里保证 changed=false 时可原样返回）。
    const rebuiltMapping = {
      version: CONTEXT_MAPPING_VERSION,
      config: base.config,
      scopes: sortedObjectOf(nextScopes),
      legacy: { tasks: base.legacy?.tasks ?? {} },
      tasks: sortedObjectOf(nextTasks),
    }
    const afterKeys = Object.keys(rebuiltMapping.tasks)
    const removedKeys = [...new Set([...removedLeafKeys, ...Object.keys(base.tasks).filter((key) => !Object.prototype.hasOwnProperty.call(rebuiltMapping.tasks, key))])]
    const changed = removedKeys.length > 0 && removedCompat > 0
    const archivedScopeSet = new Set()
    const orphanScopeSet = new Set()
    for (const [scopeId, verdict] of verdictOfScope.entries()) {
      if (verdict.verdict !== 'prune' || verdict.prunable === 0) continue
      if (verdict.reason === 'scope-archived') archivedScopeSet.add(scopeId)
      else orphanScopeSet.add(scopeId)
    }
    for (const key of removedKeys) {
      for (const [scopeId, scope] of Object.entries(isObject(base.scopes) ? base.scopes : {})) {
        if (verdictOfScope.get(scopeId)?.verdict !== 'prune') continue
        let hit = false
        forEachLeafOfNode(scope, (leafKey) => { if (leafKey === key) hit = true })
        if (hit !== true) continue
        if (verdictOfScope.get(scopeId).reason === 'scope-archived') archivedScopeSet.add(scopeId)
        else orphanScopeSet.add(scopeId)
      }
    }
    const scopeIdsAll = [...archivedScopeSet, ...orphanScopeSet].filter((id) => !sharedPruned.has(id))
    const beforeCount = Object.keys(isObject(base.scopes) ? base.scopes : {}).length
    return {
      ok: true,
      changed,
      // before/after 条目数 = 兼容层键数（= maxTasks 计数的口径），见授权 §四-5。
      beforeCount: keysBefore,
      afterCount: afterKeys.length,
      keysBefore,
      keysAfter: afterKeys.length,
      targetBefore,
      targetAfter: afterKeys.length,
      prunedScopeIds: scopeIdsAll.slice(0, listMax),
      prunedCount: scopeIdsAll.length,
      archivedScopes: archivedScopeSet.size,
      orphanScopes: orphanScopeSet.size,
      leafCount: removedKeys.length,
      keptCount: afterKeys.length,
      undecidable,
      beforeScopes: beforeCount,
      // changed=false ⇒ 返回 null（调用方零写盘；入参 mapping 原样可用）。
      mapping: changed ? rebuiltMapping : null,
    }
  } catch (error) {
    return {
      ok: false,
      changed: false,
      beforeCount: 0, afterCount: 0, keysBefore: 0, keysAfter: 0, targetBefore: 0, targetAfter: 0,
      prunedScopeIds: [], prunedCount: 0, archivedScopes: 0, orphanScopes: 0, leafCount: 0, keptCount: 0,
      undecidable: [{ code: 'plan-threw', reason: error instanceof Error ? error.message : String(error) }],
      mapping: null,
    }
  }
}

/**
 * 幂等写回入口：读映射（`loadContextMapping`）+ 读 state（只读）⇒ `planContextTaskPrune` ⇒
 * `changed===true` 才 `saveContextMapping`（⛔ changed=false 零写盘）；审计走 trace 一行（⛔ 新事件 kind）。
 * fail-soft：任何异常 ⇒ `{ok:false, written:false}`（⛔ 抛给调用方的里程碑钩子）。
 * @param {string} workspace
 * @param {{readState?:Function, readFile?:Function, writeFile?:Function, trace?:Function,
 *          mapping?:object, state?:object, maxIds?:number}} [deps]
 * @returns {Promise<object>} plan 字段 + `{written, path, sha256, bytes, trace}`
 */
export async function pruneContextTaskOrphans(workspace, deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => undefined
  const ws = textOf(workspace)
  const resultOf = (plan, extra) => ({
    ok: plan.ok === true && extra.failed !== true,
    changed: plan.changed === true,
    beforeCount: plan.beforeCount ?? 0,
    afterCount: plan.afterCount ?? 0,
    keysBefore: plan.keysBefore ?? 0,
    keysAfter: plan.keysAfter ?? 0,
    targetBefore: plan.targetBefore ?? 0,
    targetAfter: plan.targetAfter ?? 0,
    prunedScopeIds: asArray(plan.prunedScopeIds),
    prunedCount: plan.prunedCount ?? 0,
    archivedScopes: plan.archivedScopes ?? 0,
    orphanScopes: plan.orphanScopes ?? 0,
    leafCount: plan.leafCount ?? 0,
    undecidable: asArray(plan.undecidable),
    written: extra.written === true,
    path: textOf(extra.path),
    sha256: textOf(extra.sha256),
    bytes: Number.isFinite(extra.bytes) ? extra.bytes : 0,
    ...(extra.code === undefined ? {} : { code: extra.code }),
    ...(extra.trace === undefined ? {} : { trace: extra.trace }),
  })
  const currentShaOf = (path) => {
    try {
      if (path === '' || !existsSync(path)) return { sha256: '', bytes: 0 }
      const text = readFileSync(path, 'utf8')
      return { sha256: sha256Of(text), bytes: Buffer.byteLength(text) }
    } catch {
      return { sha256: '', bytes: 0 }
    }
  }
  try {
    if (ws === '') return resultOf({ ok: false, undecidable: [{ code: 'no-workspace' }] }, { code: 'no-workspace', path: '' })
    const loaded = isObject(d.mapping) ? { ok: true, mapping: d.mapping, path: mappingPathOf(ws) } : loadContextMapping(ws, d)
    const path = textOf(loaded.path) || mappingPathOf(ws)
    const before = currentShaOf(path)
    const state = d.state !== undefined
      ? d.state
      : (typeof d.readState === 'function' ? await d.readState(ws) : undefined)
    // 判据 #3（T-20261205-614 / T-20261205-617）：`loadContextMapping` 已把映射归一（坏行/坏节点已被丢掉、
    // 只留 errors）。若直接拿归一结果继续，写回会**静默删除**这些内容 ⇒ 入口先看 errors，整次跳过、原文件一字不动。
    // 三类与 plan 同口径：叶非对象 / scope 节点非对象 / chain 节点非对象（空 scopeId/chainId 不在此列）。
    const loadedErrors = isObject(d.mapping) ? normalizeContextMapping(d.mapping).errors : asArray(loaded.errors)
    const undecidable = []
    const skipCounts = { leaf: 0, scope: 0, chain: 0 }
    for (const row of asArray(loadedErrors)) {
      if (!isObject(row)) continue
      if (row.code === 'task-not-object') {
        skipCounts.leaf += 1
        undecidable.push({
          code: 'leaf-not-object',
          key: textOf(row.key),
          reason: '叶非对象 ⇒ 保留原文件不重建（⛔ 删除）',
        })
        continue
      }
      if (row.code === 'scope-invalid' && row.nodeNotObject === true) {
        skipCounts.scope += 1
        undecidable.push({
          code: 'scope-not-object',
          scopeId: textOf(row.scopeId),
          reason: 'scope 节点非对象 ⇒ 保留原文件不重建（⛔ 删除）',
        })
        continue
      }
      if (row.code === 'chain-invalid' && row.nodeNotObject === true) {
        skipCounts.chain += 1
        undecidable.push({
          code: 'chain-not-object',
          scopeId: textOf(row.scopeId),
          chainId: textOf(row.chainId),
          reason: 'chain 节点非对象 ⇒ 保留原文件不重建（⛔ 删除）',
        })
      }
    }
    if (undecidable.length > 0) {
      const keys = Object.keys(isObject(loaded.mapping?.tasks) ? loaded.mapping.tasks : {}).length
      const line = `context-tasks prune ${ws}: skipped (leaf-not-object=${skipCounts.leaf}, scope-not-object=${skipCounts.scope}, chain-not-object=${skipCounts.chain}, maxTasksCount ${keys} -> ${keys})`
      traceFn(line)
      return resultOf(
        {
          ok: false,
          changed: false,
          beforeCount: keys,
          afterCount: keys,
          keysBefore: keys,
          keysAfter: keys,
          targetBefore: keys,
          targetAfter: keys,
          leafCount: 0,
          keptCount: keys,
          prunedScopeIds: [],
          prunedCount: 0,
          archivedScopes: 0,
          orphanScopes: 0,
          undecidable,
        },
        { path, sha256: before.sha256, bytes: before.bytes, code: 'prune-undecidable', trace: line },
      )
    }
    const plan = planContextTaskPrune(loaded.mapping, state, { maxIds: d.maxIds })
    const line = `context-tasks prune ${ws}: ${plan.beforeCount ?? 0} -> ${plan.afterCount ?? 0} (pruned=${plan.prunedCount ?? 0}, maxTasksCount ${plan.targetBefore ?? 0} -> ${plan.targetAfter ?? 0})`
    if (plan.ok !== true) {
      traceFn(line)
      return resultOf(plan, { path, sha256: before.sha256, bytes: before.bytes, code: 'prune-undecidable', trace: line })
    }
    if (plan.changed !== true) {
      traceFn(line)
      return resultOf(plan, { written: false, path, sha256: before.sha256, bytes: before.bytes, trace: line })
    }
    // 安全阀（授权 §四-6）：apply 前写 `.bak-20261205-*` 并回读校验（JSON.parse + 条目数 + sha）。
    let backupPath = ''
    try {
      if (existsSync(path)) {
        const rawText = readFileSync(path, 'utf8')
        const beforeSha = sha256Of(rawText)
        const parsed = JSON.parse(rawText)
        const beforeKeyCount = Object.keys(isObject(parsed?.tasks) ? parsed.tasks : {}).length
        backupPath = `${path}.bak-20261205-${new Date().toISOString().replace(/[:.]/g, '')}-${process.pid}`
        writeFileSync(backupPath, rawText, 'utf8')
        const backText = readFileSync(backupPath, 'utf8')
        const backParsed = JSON.parse(backText)
        const backKeyCount = Object.keys(isObject(backParsed?.tasks) ? backParsed.tasks : {}).length
        if (sha256Of(backText) !== beforeSha || backKeyCount !== beforeKeyCount) {
          throw new Error(`backup-verify-failed sha/keys mismatch（before=${beforeKeyCount}, backup=${backKeyCount}）`)
        }
      }
    } catch (error) {
      traceFn(`context-tasks prune ${ws}: backup failed (fail-soft, zero write): ${error instanceof Error ? error.message : String(error)}`)
      return resultOf(plan, { path, sha256: before.sha256, bytes: before.bytes, code: 'backup-failed', trace: line })
    }
    const saved = saveContextMapping(ws, plan.mapping, d)
    if (saved.ok !== true) {
      traceFn(`context-tasks prune ${ws}: write failed code=${saved.code ?? '?'} (rollback from bak)`)
      try {
        if (backupPath !== '' && existsSync(backupPath)) { copyFileSync(backupPath, path) }
      } catch { /* rollback best-effort：失败也如实报 written=false */ }
      return resultOf(plan, { path, sha256: before.sha256, bytes: before.bytes, code: saved.code ?? 'mapping-write-failed', trace: line })
    }
    // 回读校验（apply 成功但内容对不上 ⇒ 用 bak 恢复并如实报，⛔ 留半截）。
    try {
      const after = JSON.parse(readFileSync(path, 'utf8'))
      const afterKeys = Object.keys(isObject(after?.tasks) ? after.tasks : {}).length
      if (afterKeys !== plan.afterCount) {
        if (backupPath !== '' && existsSync(backupPath)) copyFileSync(backupPath, path)
        traceFn(`context-tasks prune ${ws}: verify failed keys ${afterKeys} != ${plan.afterCount} (rolled back)`)
        return resultOf(plan, { path, sha256: before.sha256, bytes: before.bytes, code: 'verify-failed', trace: line })
      }
    } catch {
      if (backupPath !== '' && existsSync(backupPath)) {
        try { copyFileSync(backupPath, path) } catch { /* rollback best-effort */ }
      }
      return resultOf(plan, { path, sha256: saved.sha256, bytes: saved.bytes, code: 'verify-read-failed', trace: line })
    }
    traceFn(`${line} written=${saved.bytes}B sha=${String(saved.sha256).slice(0, 12)} bak=${backupPath === '' ? '-' : basename(backupPath)}`)
    return resultOf(plan, { written: true, path, sha256: saved.sha256 ?? '', bytes: saved.bytes ?? 0, trace: line })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    try { traceFn(`context-tasks prune failed (fail-soft): ${message}`) } catch { /* trace 自身失败不抛 */ }
    return resultOf({ ok: false, undecidable: [{ code: 'prune-threw', reason: message }] }, { code: 'prune-threw', path: '' })
  }
}


// 早期版本 / F9-C R2：`abandoned`（显式废弃＝需求取消）同属终态——
// 废弃链/票绑定的上下文任务可按既有「终态触发」口径清理；⛔ 非失败/完成。
// R2（T-20261205-654）：终态单一来源 = status-normalize#TERMINAL_STATUSES（done/abandoned）；
// 旧 stopped 读归一为 paused（可恢复 ⇒ 不再按终态清理）；`superseded` 是本模块历史清理别名（非账本状态）。
// R4（T-20261205-656）：票集合**不并入 needs_you**——needs_you 是工作状态，其终态等价判定统一入口是
// status-normalize#isTerminalEquivalentTicket（完成报告/归档口径）；本清理保持历史行为（只认真终态 + superseded）。
const TERMINAL_CHAIN_STATUSES = new Set(TERMINAL_STATUSES)
const TERMINAL_TICKET_STATUSES = new Set([...TERMINAL_STATUSES, 'superseded'])

/** 任务完成判定（manual status + 派生自 state：链终态/scope 归档/票终态）。 */
function doneReasonsOf(task, state) {
  const reasons = []
  if (task.status === 'done' || task.status === 'archived') reasons.push(`mapping-status:${task.status}`)
  const s = isObject(state) ? state : {}
  if (task.chainId !== undefined) {
    const chain = isObject(s.chains) ? s.chains[task.chainId] : undefined
    // 读时归一（旧 stopped ⇒ paused；旧 failed ⇒ needs_you）⇒ 只认真终态。
    if (isObject(chain) && TERMINAL_CHAIN_STATUSES.has(fromChainStatus(chain))) reasons.push('chain-terminal')
  }
  if (task.ticketId !== undefined) {
    const ticket = isObject(s.tickets) ? s.tickets[task.ticketId] : undefined
    // `superseded` 为历史别名，按原值匹配；其余按逻辑状态（旧 stopped 归一 paused ⇒ 不清理）。
    if (isObject(ticket) && (TERMINAL_TICKET_STATUSES.has(textOf(ticket.status)) || TERMINAL_TICKET_STATUSES.has(fromTicketStatus(ticket.status)))) {
      reasons.push('ticket-terminal')
    }
  }
  if (task.scopeId !== undefined) {
    const scopesList = asArray(s.scopes)
    const scope = scopesList.find((row) => isObject(row) && textOf(row.id) === task.scopeId)
    if (isObject(scope) && scope.archived === true) reasons.push('scope-archived')
  }
  return [...new Set(reasons)]
}

/**
 * 清理计划（只读；默认 dryRun 依据也在此算出）。
 * - **scope 一级遍历**（早期版本 B1）：顶层 scope → 二级 chain → 三级 ticket/叶子；legacy 行最后单列
 *   （不进 scope 树，但可寻址/可清理，⛔ 不丢 rounds/files）。
 * - scope 归档触发：`scopeId` 过滤选中**该 scope 下全部已完成任务**（含未单独完成、仅 scope 归档的叶子）。
 * @param {object} input {workspace, mapping?, state, trigger?, chainId?, scopeId?, ticketId?, outputDir?}
 * @returns {object} `{ok, dryRun, scopes, legacy, tasks:[...], unattributed, totals, warnings}`
 */
export function planContextCleanup(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace', message: '缺少 workspace' }
  const deps = isObject(i.deps) ? i.deps : {}
  const loaded = isObject(i.mapping) ? { ok: true, mapping: normalizeContextMapping(i.mapping).mapping, errors: [] } : loadContextMapping(workspace, deps)
  const mapping = loaded.mapping
  const outputDir = textOf(i.outputDir) !== '' ? textOf(i.outputDir) : join(workspace, CONTEXT_DIR_REL)
  const dryRun = i.dryRun !== undefined ? i.dryRun === true : mapping.config.cleanup.mode !== 'apply'
  const trigger = textOf(i.trigger) || 'manual'
  const state = isObject(i.state) ? i.state : {}
  const warnings = []
  // 导出 manifest（若存在）：提供「任务→导出文件/rounds/无归属 rounds」的精确来源（mapping 缺失时的只读补充）。
  const exportManifest = (() => {
    try {
      const file = join(outputDir, CONTEXT_MANIFEST_NAME)
      if (!existsSync(file)) return null
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      return isObject(parsed) ? parsed : null
    } catch {
      return null
    }
  })()
  const exportedTaskOf = (key) => asArray(exportManifest?.tasks).find((row) => isObject(row) && row.key === key)
  if (loaded.ok !== true) warnings.push(`mapping-${loaded.code ?? 'unreadable'}（空表；无任务可清理）`)
  const candidates = []
  // 早期版本 B1：scope 一级遍历（scope→chain→ticket）+ legacy 最后（⛔ 不再按 task key 平铺排序）。
  for (const row of flattenContextTasks(mapping)) {
    const key = row.key
    const task = row
    const placement = {
      address: task.address,
      node: task.node,
      ...(task.scopeId === undefined ? {} : { scopeId: task.scopeId }),
      ...(task.chainId === undefined ? {} : { chainId: task.chainId }),
      ...(task.ticketId === undefined ? {} : { ticketId: task.ticketId }),
    }
    // 已归档任务：apply 回写 status=archived 后，其 exports 指针刻意保留作审计/回捞，
    // 而文件已由前次 apply 移入归档目录（由 W 环 30 天保留期统一真删）⇒ 后续里程碑重复触发同链/同 scope 时
    // ⛔ 不得再把该任务按「裁剪全」判成 incomplete 噪声（不移动不删除，但会刷 warnings / skipped.incomplete）。
    // 过滤只认 mapping.status 权威状态；**非 archived 的已完成任务声明文件缺失仍 fail-loud**（⛔ 吞真异常）。
    if (task.status === 'archived') {
      candidates.push({ key, task, ...placement, selected: false, reasons: [], files: [], complete: false, skipped: 'already-archived' })
      continue
    }
    const reasons = doneReasonsOf(task, state)
    if (reasons.length === 0) {
      candidates.push({ key, task, ...placement, selected: false, reasons: [], files: [], complete: false, skipped: 'not-done' })
      continue
    }
    // 范围过滤（链终态触发只处理该链；scope 归档只处理该 scope；票终态只处理该票）。
    if (i.chainId !== undefined && i.chainId !== '' && task.chainId !== i.chainId) {
      candidates.push({ key, task, ...placement, selected: false, reasons, files: [], complete: false, skipped: 'other-chain' })
      continue
    }
    if (i.scopeId !== undefined && i.scopeId !== '' && task.scopeId !== i.scopeId) {
      candidates.push({ key, task, ...placement, selected: false, reasons, files: [], complete: false, skipped: 'other-scope' })
      continue
    }
    if (i.ticketId !== undefined && i.ticketId !== '' && task.ticketId !== i.ticketId) {
      candidates.push({ key, task, ...placement, selected: false, reasons, files: [], complete: false, skipped: 'other-ticket' })
      continue
    }
    // 「裁剪全」：清理产物＝导出器回写的 `exports` ∪ 导出 manifest 记录（A 档 + 全量档）；
    // 人工维护的 `files` 是文件指针（未导出/可能不在工作区），⛔ 不作清理产物。
    // 不存在 ⇒ 路径识别 fallback（导出目录同名文件，只认精确文件名）。
    const exported = exportedTaskOf(key)
    const declaredRaw = [
      ...asArray(task.exports),
      ...asArray(exported?.files),
    ]
    const declaredSeen = new Set()
    const declared = declaredRaw
      .filter((file) => isObject(file) && textOf(file.path) !== '' && !declaredSeen.has(pathKey(file.path)) && declaredSeen.add(pathKey(file.path)))
      .map((file) => ({ path: normalizeRefText(file.path), tier: CONTEXT_TIERS.includes(file.tier) ? file.tier : 'a' }))
    const found = []
    const missing = []
    for (const file of declared) {
      const absolute = isAbsolute(file.path) ? file.path : join(workspace, file.path)
      if (!existsSync(absolute)) { missing.push(file.path); continue }
      const stat = statSync(absolute)
      if (!stat.isFile()) { missing.push(file.path); continue }
      found.push({ path: file.path, absolute, tier: file.tier ?? 'a', bytes: stat.size, sha256: sha256Of(readFileBytesOf(absolute, deps)) })
    }
    // fallback：导出目录下按任务键找（只认 `<key>.md` / `<key>.full.md` 精确文件名，⛔ 目录前缀/模糊）。
    if (found.length === 0) {
      for (const suffix of [`${key}.md`, `${key}.full.md`]) {
        const absolute = join(outputDir, suffix)
        if (!existsSync(absolute)) continue
        const stat = statSync(absolute)
        if (!stat.isFile()) continue
        found.push({ path: displayPathOf(workspace, absolute), absolute, tier: suffix.endsWith('.full.md') ? 'full' : 'a', bytes: stat.size, sha256: sha256Of(readFileBytesOf(absolute, deps)), fallback: 'path-name' })
      }
    }
    const hasA = found.some((file) => file.tier !== 'full')
    const complete = found.length > 0 && hasA && missing.length === 0
    if (missing.length > 0) warnings.push(`task ${key}: 映射声明文件缺失 ${missing.length} 项（按「裁剪全」fail-loud ⇒ 该任务不执行清理）`)
    if (found.length > 0 && !hasA) warnings.push(`task ${key}: 只有全量档无 A 档（按「裁剪全」fail-loud ⇒ 不执行）`)
    const taskRounds = (() => {
      const fromTask = sortedUniqueInts(task.attribution?.rounds ?? task.rounds)
      if (fromTask.length > 0) return fromTask
      return sortedUniqueInts(exported?.attribution?.rounds)
    })()
    candidates.push({
      key,
      task,
      ...placement,
      selected: true,
      reasons,
      files: found.map(({ absolute, ...rest }) => rest),
      filesAbsolute: found,
      rounds: taskRounds,
      complete,
      skipped: complete ? undefined : (found.length === 0 && missing.length === 0) ? 'no-exported-files' : 'incomplete',
      missing,
      sessionBlocks: {
        policy: 'm-compression（既有链终态里程碑按链全切；本计划只精确标注该任务 rounds，供审计/回捞）',
        rounds: taskRounds,
      },
    })
  }
  const selected = candidates.filter((row) => row.selected === true)
  const executable = selected.filter((row) => row.complete === true)
  const incomplete = selected.filter((row) => row.complete !== true && row.skipped !== 'no-exported-files')
  const noFiles = selected.filter((row) => row.skipped === 'no-exported-files')
  const unattributedRounds = sortedUniqueInts(exportManifest?.unattributed?.rounds ?? mapping.unattributedRounds ?? [])
  // 早期版本 B1：按 scope 一级输出投影（tasks = 全部候选；executable = 可执行任务 key）。
  const groups = groupContextTasksByScope(candidates)
  const scopeRows = groups.scopes.map((group) => ({
    scopeId: group.scopeId,
    address: group.address,
    tasks: group.tasks.map((row) => ({
      key: row.key,
      address: row.address,
      node: row.node,
      reasons: row.reasons,
      selected: row.selected === true,
      skipped: row.skipped === undefined ? null : row.skipped,
    })),
    executable: group.tasks.filter((row) => row.selected === true && row.complete === true).map((row) => row.key),
  }))
  const legacyRows = groups.legacy.map((row) => ({
    key: row.key,
    address: row.address,
    chainId: row.chainId ?? null,
    reasons: row.reasons,
    selected: row.selected === true,
    skipped: row.skipped === undefined ? null : row.skipped,
  }))
  return {
    ok: true,
    dryRun,
    trigger,
    chainId: textOf(i.chainId),
    scopeId: textOf(i.scopeId),
    ticketId: textOf(i.ticketId),
    mappingVersion: CONTEXT_MAPPING_VERSION,
    cleanupEnabled: mapping.config.cleanup.enabled !== false,
    retentionDays: mapping.config.cleanup.retentionDays,
    tasks: executable.map((row) => ({
      key: row.key,
      desc: row.task.desc,
      address: row.address ?? row.key,
      node: row.node ?? 'scope',
      ...(row.scopeId === undefined ? {} : { scopeId: row.scopeId }),
      ...(row.chainId === undefined ? {} : { chainId: row.chainId }),
      ...(row.ticketId === undefined ? {} : { ticketId: row.ticketId }),
      reasons: row.reasons,
      rounds: row.rounds,
      files: row.files,
      complete: true,
      sessionBlocks: row.sessionBlocks,
    })),
    // 早期版本 B1：scope 一级视图（dryRun/apply 共用；legacy 单列，⛔ 不混进 scope 树）。
    scopes: scopeRows,
    legacy: legacyRows,
    skipped: {
      incomplete: incomplete.map((row) => ({ key: row.key, address: row.address, reasons: row.reasons, missing: row.missing, code: 'context/cleanup-incomplete' })),
      noFiles: noFiles.map((row) => ({ key: row.key, address: row.address, reasons: row.reasons, code: 'context/cleanup-no-files' })),
      // [C2/q70] 已归档任务的结构化跳过（仅观测信息：不再进 incomplete/warning，也不移动/删除）。
      archived: candidates.filter((row) => row.skipped === 'already-archived').map((row) => ({ key: row.key, address: row.address, code: 'context/cleanup-already-archived' })),
      notDone: candidates.filter((row) => row.selected !== true && row.skipped !== 'already-archived').map((row) => ({ key: row.key, address: row.address, skipped: row.skipped })),
    },
    unattributed: {
      policy: '无归属 rounds 不进清理清单（M 压缩 3 轮/3h 时间地板保护）',
      rounds: unattributedRounds,
      protected: true,
    },
    warnings,
    totals: {
      candidates: selected.length,
      executable: executable.length,
      incomplete: incomplete.length,
      noFiles: noFiles.length,
      scopes: scopeRows.length,
      legacy: legacyRows.length,
      files: executable.reduce((sum, row) => sum + row.files.length, 0),
      bytes: executable.reduce((sum, row) => sum + row.files.reduce((s, file) => s + file.bytes, 0), 0),
    },
  }
}

const readFileBytesOf = (file, deps) => {
  const read = typeof deps.readFileBuffer === 'function' ? deps.readFileBuffer : (path) => readFileSync(path)
  return read(file)
}
const moveFileOf = (deps, from, to) => {
  if (typeof deps.moveFile === 'function') return deps.moveFile(from, to)
  mkdirSync(dirname(to), { recursive: true })
  try {
    renameSync(from, to)
  } catch {
    // 跨卷/占用 ⇒ copy+remove（仍只移不删原文：先复制再删源；失败则抛）。
    copyFileSync(from, to)
    rmSync(from, { force: true })
  }
  return true
}

/**
 * 执行清理（默认 dryRun；apply 时**移动到归档目录** ⇒ 由 W 环 30 天真删口径统一回收；
 * 每任务全部相关文件一并处理（裁剪全）＋ manifest 审计；永不半截静默）。
 *
 * @param {object} input {workspace, plan?, mapping?, state?, dryRun?, trigger?, archiveDir?, deps?{appendEvent,trace}
 *                        , now?}
 * @returns {object}
 */
/**
 * 执行清理（默认 dryRun；apply 时**移动到归档目录** ⇒ 由 W 环 30 天真删口径统一回收；
 * 每任务全部相关文件一并处理（裁剪全）＋ manifest 审计；永不半截静默）。
 * 早期版本 B1：apply 目录按 **scope 一级**（`<archiveRoot>/<scopeId>/<key>`；legacy ⇒ `_legacy/<key>`），
 * manifest 增加 scope 一级分组/legacy 单列；状态回写按树叶子（兼容层同步）。
 *
 * @param {object} input {workspace, plan?, mapping?, state?, dryRun?, trigger?, archiveDir?, deps?{appendEvent,trace}
 *                        , now?}
 * @returns {object}
 */
export function runContextCleanup(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  if (workspace === '') return { ok: false, code: 'no-workspace', message: '缺少 workspace' }
  const deps = isObject(i.deps) ? i.deps : {}
  const plan = isObject(i.plan) ? i.plan : planContextCleanup({ ...i, workspace })
  if (plan.ok !== true) return plan
  if (plan.cleanupEnabled === false) return { ok: true, skipped: 'cleanup-disabled', dryRun: true, plan }
  const dryRun = i.dryRun !== undefined ? i.dryRun === true : plan.dryRun === true
  const loaded = isObject(i.mapping) ? { ok: true, mapping: normalizeContextMapping(i.mapping).mapping } : loadContextMapping(workspace, deps)
  const mapping = loaded.mapping
  const now = i.now instanceof Date && Number.isFinite(i.now.getTime()) ? i.now : new Date()
  const localDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
  const archiveDir = textOf(i.archiveDir) !== '' ? textOf(i.archiveDir) : join(workspace, SUPERAGENT_ARCHIVE_DIR)
  const archiveRoot = join(archiveDir, `${localDate}-context-export`)
  const trigger = plan.trigger
  const manifestTasks = []
  const archivedDirs = new Map()
  let moved = 0
  let movedBytes = 0
  const errors = []
  for (const task of plan.tasks) {
    if (task.complete !== true) { errors.push({ key: task.key, code: 'context/cleanup-incomplete' }); continue }
    // 早期版本 B1：scope 一级目录（legacy 单列 _legacy；⛔ 仍只移不删）。
    const scopeSegment = textOf(task.scopeId) === '' ? '_legacy' : textOf(task.scopeId)
    const taskDir = join(archiveRoot, scopeSegment, task.key)
    const files = []
    for (const file of task.files) {
      const source = isAbsolute(file.path) ? file.path : join(workspace, file.path)
      const target = join(taskDir, basename(source))
      if (!dryRun) {
        try {
          moveFileOf(deps, source, target)
          moved += 1
          movedBytes += file.bytes
        } catch (error) {
          errors.push({ key: task.key, file: file.path, code: 'context/cleanup-move-failed', message: error instanceof Error ? error.message : String(error) })
          continue
        }
      }
      files.push({ from: file.path, to: displayPathOf(workspace, join(taskDir, basename(source))), tier: file.tier, bytes: file.bytes, sha256: file.sha256 })
    }
    archivedDirs.set(task.key, displayPathOf(workspace, taskDir))
    manifestTasks.push({
      key: task.key,
      desc: task.desc,
      address: task.address ?? task.key,
      node: task.node ?? 'scope',
      ...(task.scopeId === undefined ? {} : { scopeId: task.scopeId }),
      ...(task.chainId === undefined ? {} : { chainId: task.chainId }),
      ...(task.ticketId === undefined ? {} : { ticketId: task.ticketId }),
      reasons: task.reasons,
      rounds: task.rounds,
      files,
      sessionBlocks: task.sessionBlocks,
      complete: true,
    })
  }
  // 早期版本 B1：状态回写按树叶子（scope→chain→ticket 寻址；兼容层由 normalize/serialize 同步）。
  if (!dryRun) {
    try {
      let nextMapping = normalizeContextMapping(mapping).mapping
      for (const task of plan.tasks) {
        if (task.complete !== true) continue
        const updated = updateContextTask(nextMapping, task.address ?? task.key, {
          status: 'archived',
          archivedDir: archivedDirs.get(task.key) ?? '',
          archiveManifest: displayPathOf(workspace, join(archiveRoot, CONTEXT_CLEANUP_MANIFEST_NAME)),
        })
        if (updated.ok === true) nextMapping = updated.mapping
      }
      const saved = saveContextMapping(workspace, nextMapping, deps)
      if (saved.ok !== true) errors.push({ code: saved.code ?? 'mapping-write-failed', message: saved.message ?? '' })
    } catch (error) {
      errors.push({ code: 'context/cleanup-status-writeback-failed', message: error instanceof Error ? error.message : String(error) })
    }
  }
  const executed = groupContextTasksByScope(manifestTasks)
  const manifest = {
    schema: CONTEXT_MAPPING_VERSION,
    kind: 'context-cleanup-manifest',
    trigger,
    dryRun,
    at: now.toISOString(),
    retentionDays: plan.retentionDays,
    retentionOwner: 'W 环统一保留期（artifact-retention，满 retentionDays 天真删；本模块只移不删）',
    scope: { chainId: plan.chainId, scopeId: plan.scopeId, ticketId: plan.ticketId },
    tasks: manifestTasks,
    // 早期版本 B1：manifest 按 scope 一级分组（tasks 平铺保留；legacy 单列）。
    scopes: executed.scopes.map((group) => ({ scopeId: group.scopeId, address: group.address, tasks: group.tasks.map((task) => task.key) })),
    legacy: executed.legacy.map((task) => ({ key: task.key, address: task.address, chainId: task.chainId ?? null })),
    incomplete: plan.skipped?.incomplete ?? [],
    noFiles: plan.skipped?.noFiles ?? [],
    archived: plan.skipped?.archived ?? [],
    unattributed: plan.unattributed,
    warnings: plan.warnings,
    totals: { tasks: manifestTasks.length, files: moved, bytes: movedBytes, dryRun, scopes: executed.scopes.length, legacy: executed.legacy.length },
    errors,
    note: '裁剪全：任务 A 档+全量档+相关 rounds 一次处理；无归属 rounds 永不进清单；归档由 W 环保留期统一真删',
  }
  let manifestPath = ''
  try {
    mkdirSync(archiveRoot, { recursive: true })
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`
    if (dryRun) {
      // dryRun 也落 manifest 审计（规划证据；与 apply 产物分开命名，便于装后先 dryRun 复核再 apply）。
      manifestPath = join(archiveRoot, 'dry-run.json')
      writeFileTextOf(manifestPath, manifestText, deps)
    } else {
      // apply：latest manifest + 带 trigger 的历史副本（裁剪全审计可回捞；归档目录由 W 环保留期统一清理）。
      manifestPath = join(archiveRoot, `${trigger}-${now.toISOString().replace(/[:.]/g, '').replace('T', '-')}-${process.pid}.json`)
      writeFileTextOf(manifestPath, manifestText, deps)
      writeFileTextOf(join(archiveRoot, CONTEXT_CLEANUP_MANIFEST_NAME), manifestText, deps)
    }
  } catch (error) {
    errors.push({ code: 'context/cleanup-manifest-failed', message: error instanceof Error ? error.message : String(error) })
  }
  const eventRow = {
    kind: 'artifact/retention',
    at: now.toISOString(),
    face: 'context-export',
    trigger,
    dryRun,
    tasks: manifestTasks.length,
    files: moved,
    bytes: movedBytes,
    archiveDir: displayPathOf(workspace, archiveRoot),
    manifest: manifestPath === '' ? '' : displayPathOf(workspace, manifestPath),
    unattributedRounds: plan.unattributed?.rounds?.length ?? 0,
    errors: errors.length,
  }
  // 审计事件复用既有 `artifact/retention` kind（⛔ 不新造事件 kind）。
  if (typeof deps.appendEvent === 'function') {
    try { deps.appendEvent(workspace, eventRow) } catch { /* fail-soft：审计失败不改变清理结果 */ }
  }
  const ok = errors.length === 0
  return {
    ok,
    ...(ok ? {} : { code: 'context/cleanup-partial', message: `${errors.length} 项失败（已保真列在 errors；⛔ 不留半截静默）` }),
    dryRun,
    trigger,
    archiveRoot: dryRun ? '' : displayPathOf(workspace, archiveRoot),
    manifestPath: manifestPath === '' ? '' : displayPathOf(workspace, manifestPath),
    manifest,
    event: eventRow,
    tasks: manifestTasks,
    errors,
    totals: manifest.totals,
    warnings: plan.warnings,
    unattributed: plan.unattributed,
  }
}

// ---------------------------------------------------------------------------
// ④ 用时注入配置（供任务卡 buildPreWorkContextSection 读取；⛔ 不新增 settings 键）
// ---------------------------------------------------------------------------

/**
 * 读取用时注入配置（小文件全文注入阈值；`contextSettings` hook 用）。
 * - 映射表存在 ⇒ `configured:true` + config 阈值（唯一来源；⛔ 不新增 settings 键）；
 * - 映射表缺失/不可读 ⇒ `configured:false` + 0（旧行为逐字不变；fail-soft 永不抛）。
 * @param {string} workspace
 * @returns {{configured:boolean, inlineMaxBytes:number, inlineTotalMaxBytes:number, config:object}}
 */
export function inlineInjectionOptionsOf(workspace) {
  try {
    const loaded = loadContextMapping(textOf(workspace))
    const config = loaded.mapping.config
    if (loaded.ok !== true) return { configured: false, inlineMaxBytes: 0, inlineTotalMaxBytes: 0, config: normalizeContextConfig({}) }
    return { configured: true, inlineMaxBytes: config.inlineMaxBytes, inlineTotalMaxBytes: config.inlineTotalMaxBytes, config }
  } catch {
    return { configured: false, inlineMaxBytes: 0, inlineTotalMaxBytes: 0, config: normalizeContextConfig({}) }
  }
}

// ---------------------------------------------------------------------------
// 诊断：rounds 索引 / 归属候选（CLI 与报告用；只读）
// ---------------------------------------------------------------------------

/** 紧凑 rounds 索引（报告/CLI 用）。 */
export function roundsIndexRows(rounds, { limit = 500 } = {}) {
  const rows = []
  for (const round of asArray(rounds).slice(0, limit)) {
    const firstUser = asArray(round.users)[0]
    const chars = asArray(round.items).reduce((sum, item) => sum + Buffer.byteLength(item.text ?? item.thinking ?? item.reply ?? item.input ?? '', 'utf8'), 0)
    rows.push({
      round: round.round,
      turns: Array.isArray(round.turns) ? [round.turns[0], round.turns[round.turns.length - 1]] : [],
      seq: [round.seqMin, round.seqMax],
      items: asArray(round.items).length,
      bytes: chars,
      userPreview: textOf(firstUser?.text).replace(/\s+/g, ' ').slice(0, 120),
    })
  }
  return rows
}

export const CONTEXT_EXPORT_INTERNALS = Object.freeze({ isObject, textOf, clone, displayPathOf, searchableTextOf })

// ---------------------------------------------------------------------------
// CLI（导出器可执行入口；不新增工具面 ⇒ 装后 lead 可直接用 node 调 CLI）
//   node plugin/host/context-export.js export --workspace . --session <id> [--tier a|full] [--log <file>]
//   node plugin/host/context-export.js cleanup --workspace . [--apply] [--trigger manual] [--chain C-...]
//   node plugin/host/context-export.js rounds --workspace . --session <id>（分类候选诊断，只读）
//   node plugin/host/context-export.js migrate --workspace .（v1→v2 映射迁移：备份+sha+回读校验；幂等）
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const args = { _: [] }
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index]
    if (token.startsWith('--')) {
      const key = token.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) { args[key] = next; index += 1 } else args[key] = true
    } else args._.push(token)
  }
  return args
}

async function cliMain(argv) {
  const args = parseCliArgs(argv)
  const command = args._[0] ?? 'export'
  const workspace = textOf(args.workspace) || process.cwd()
  if (command === 'export') {
    const result = await exportContextArchives({
      workspace,
      ...(textOf(args.session) === '' ? {} : { sessionId: textOf(args.session) }),
      ...(textOf(args.log) === '' ? {} : { logFile: textOf(args.log) }),
      ...(typeof args.tier === 'string' ? { tier: args.tier } : {}),
      ...(textOf(args.output) === '' ? {} : { outputDir: textOf(args.output) }),
    })
    console.log(JSON.stringify(result, null, 2))
    return result.ok === true ? 0 : 1
  }
  if (command === 'cleanup') {
    const loadedState = (() => { try { return JSON.parse(readFileSync(join(workspace, SUPERAGENT_DIR, 'state.json'), 'utf8')) } catch { return {} } })()
    const plan = planContextCleanup({
      workspace,
      state: loadedState,
      trigger: textOf(args.trigger) || 'manual',
      ...(textOf(args.chain) === '' ? {} : { chainId: textOf(args.chain) }),
      ...(textOf(args.scope) === '' ? {} : { scopeId: textOf(args.scope) }),
      ...(textOf(args.ticket) === '' ? {} : { ticketId: textOf(args.ticket) }),
      ...(args.apply === true ? { dryRun: false } : {}),
    })
    const run = runContextCleanup({
      workspace,
      state: loadedState,
      plan,
      dryRun: args.apply === true ? false : plan.dryRun === true,
      trigger: plan.trigger,
    })
    console.log(JSON.stringify(run, null, 2))
    return run.ok === true ? 0 : 1
  }
  if (command === 'migrate') {
    const result = migrateContextMappingFile({ workspace })
    console.log(JSON.stringify(result, null, 2))
    return result.ok === true ? 0 : 1
  }
  if (command === 'rounds') {
    const located = await locateSessionLogFile({ sessionId: textOf(args.session), file: textOf(args.log) })
    if (located.ok !== true) { console.error(JSON.stringify(located)); return 1 }
    const decoded = decodeSessionLogBuffer(readFileSync(located.path))
    if (decoded.ok !== true) { console.error(JSON.stringify(decoded)); return 1 }
    const built = buildRoundsFromEvents(decoded.events)
    const loaded = loadContextMapping(workspace)
    const candidates = roundAttributionCandidates(built.rounds, ownershipOfState({}))
    console.log(JSON.stringify({ stats: built.stats, mapping: loaded.path, candidates: candidates.summary, rounds: roundsIndexRows(built.rounds, { limit: 500 }) }, null, 2))
    return 0
  }
  console.error(`unknown command: ${command}（export|cleanup|rounds|migrate）`)
  return 1
}

const isCliEntry = (() => {
  try {
    const entry = process.argv[1]
    if (typeof entry !== 'string' || entry === '') return false
    return normalize(entry) === normalize(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (isCliEntry) {
  cliMain(process.argv.slice(2)).then((code) => { process.exitCode = code }).catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error))
    process.exitCode = 1
  })
}
