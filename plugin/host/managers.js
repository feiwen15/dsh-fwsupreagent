/**
 * managers.js — 早期版本 / 0.6.12：总管**持久注册表**（`state.managers`）fail-soft 逻辑 + 只读 archive 种子迁移。
 *
 * 为什么需要它（早期版本真机复验暴露）：
 *  - 早期版本的总管登记信息只存在于 `state.tickets/chains` 的 `managerSessionId` 上；看板清理归档终态
 * 工单/链后这两个容器为空 ⇒ `managerRegistryOf()` 读不到 ⇒ 已装成总管面的 `0c30d723…` 被判
 *    `not-manager`，`route=manager` 派单退化成 `manager-missing`。
 *  - 新 DSH 的 `ctx.subagents.sendMessage(sender, targetId, content, {signal})` 支持按 **Session id 冷恢复**，
 * 所以注册表项不需要「live」也能作为派单候选（channel=`subagents-cold`）。
 *
 * `state.managers` 形状（schemaVersion 不 bump，只增字段；旧 state 无该字段 ⇒ []）：
 * ```json
 * [{ "sessionId": "<uuid>", "name": "manager", "updatedAt": "<iso>", "source": "assignment|attribution|migration|archive|lead-seed-*" }]
 * ```
 * 来源 `source`（写入口）：
 *  - `assignment`：`assignManagerTicket` 派单成功时 upsert；
 *  - `attribution`：`managerFaceAttribution` 命中（via=state/tree/env）经 index.js onManagerSource upsert；
 * O5-R2（用户裁定 v2 Q5=A）：启动迁移 `migrateWorkspaceManagers`/`planMigration` 已退役（现盘迁移无缺口）；
 *   `migration`/`archive` source 值仅为历史账本兼容保留、不再有新写入；`readArchiveManagerSeeds` 只读保留。
 *
 * 约束：零 `@deepseek-ai/*` import；纯函数（除 archive seeds 只读读盘）；
 * 所有函数 fail-soft：脏输入 ⇒ 空结果，**永不抛**。
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { textOf } from './status-normalize.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/** `state` 里注册表的字段名（顶层数组）。 */
const MANAGER_STATE_FIELD = 'managers'

/** 写入口来源标记。 */
export const MANAGER_SOURCES = Object.freeze({
  assignment: 'assignment',
  attribution: 'attribution',
  migration: 'migration',
  archive: 'archive',
})

/** archive 目录名（workspace 下）。 */
const ARCHIVE_DIR = join(SUPERAGENT_DIR, 'archive')
/** archive 里可能带 managerSessionId 的文件名（只读迁移，缺失 fail-soft）。 */
const ARCHIVE_MANAGER_FILES = Object.freeze(['tickets-archive.json', 'chains-archive.json'])

/** 默认总管名。 */
const DEFAULT_MANAGER_NAME = 'manager'

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 任意错误 → 文本（永不抛）。 */
function errorText(error) {
  try {
    return error instanceof Error ? error.message : String(error)
  } catch {
    return 'unknown error'
  }
}

/** 当前时刻（ISO）。 */
function nowIso() {
  return new Date().toISOString()
}

/**
 * 归一化一条注册表行；sessionId 缺失/非法 ⇒ null。
 * @param {object} row
 * @param {string} [fallbackSource]
 * @returns {{sessionId: string, name: string, updatedAt: string, source: string}|null}
 */
function normalizeManagerRow(row, fallbackSource) {
  try {
    if (!isObject(row)) return null
    const sessionId = textOf(row.sessionId)
    if (sessionId === '') return null
    return {
      sessionId,
      name: textOf(row.name) || DEFAULT_MANAGER_NAME,
      updatedAt: textOf(row.updatedAt) || nowIso(),
      source: textOf(row.source) || textOf(fallbackSource) || MANAGER_SOURCES.migration,
    }
  } catch {
    return null
  }
}

/**
 * 列出注册表（按数组顺序；同 sessionId 只留**第一条**，脏行跳过）。
 * @param {object} state state 文档
 * @returns {Array<{sessionId: string, name: string, updatedAt: string, source: string}>}
 */
export function listManagers(state) {
  try {
    const rows = isObject(state) && Array.isArray(state[MANAGER_STATE_FIELD]) ? state[MANAGER_STATE_FIELD] : []
    const out = []
    const seen = new Set()
    for (const row of rows) {
      const normalized = normalizeManagerRow(row)
      if (normalized === null || seen.has(normalized.sessionId)) continue
      seen.add(normalized.sessionId)
      out.push(normalized)
    }
    return out
  } catch {
    return []
  }
}

/** 注册表 sessionId 集合（永不抛）。 */
function managerIdsOf(state) {
  return new Set(listManagers(state).map(row => row.sessionId))
}

/**
 * upsert 一条注册项（就地修改 `state.managers`；调用方负责 withState 落盘）。
 *
 * @param {object} state
 * @param {{sessionId?: string, name?: string, source?: string, updatedAt?: string}} input
 * @param {{onlyIfMissing?: boolean}} [options] `onlyIfMissing`（迁移用）不覆盖已有项（也接受写在 input 里）
 * @returns {{changed: boolean, inserted: boolean, row?: object}}
 */
export function upsertManager(state, input, options = {}) {
  try {
    if (!isObject(state)) return { changed: false, inserted: false }
    const opts = isObject(options) ? options : {}
    const onlyIfMissing = opts.onlyIfMissing === true || (isObject(input) && input.onlyIfMissing === true)
    const row = normalizeManagerRow(input)
    if (row === null) return { changed: false, inserted: false }
    if (!Array.isArray(state[MANAGER_STATE_FIELD])) state[MANAGER_STATE_FIELD] = []
    const rows = state[MANAGER_STATE_FIELD]
    const index = rows.findIndex(item => isObject(item) && textOf(item.sessionId) === row.sessionId)
    if (index >= 0) {
      if (onlyIfMissing === true) return { changed: false, inserted: false, row: normalizeManagerRow(rows[index]) }
      const current = normalizeManagerRow(rows[index])
      const next = {
        ...current,
        sessionId: row.sessionId,
        name: row.name,
        source: row.source || current?.source || MANAGER_SOURCES.attribution,
        updatedAt: row.updatedAt || nowIso(),
      }
      if (current !== null && current.name === next.name && current.source === next.source) {
        return { changed: false, inserted: false, row: current }
      }
      rows[index] = next
      return { changed: true, inserted: false, row: next }
    }
    rows.push(row)
    return { changed: true, inserted: true, row }
  } catch {
    return { changed: false, inserted: false }
  }
}

/** 删除一条注册项（就地修改；返回是否真的删了）。 */
export function removeManager(state, sessionId) {
  try {
    const id = textOf(sessionId)
    if (id === '' || !isObject(state) || !Array.isArray(state[MANAGER_STATE_FIELD])) return { removed: false }
    const rows = state[MANAGER_STATE_FIELD]
    const next = rows.filter(item => !(isObject(item) && textOf(item.sessionId) === id))
    if (next.length === rows.length) return { removed: false }
    state[MANAGER_STATE_FIELD] = next
    return { removed: true }
  } catch {
    return { removed: false }
  }
}

/**
 * 只读扫描 `<workspace>/.superagent/archive/<日期目录>/(tickets-archive.json|chains-archive.json)`，
 * 提取其中所有 `managerSessionId`（兼容对象/数组/嵌套结构）。缺失/损坏 ⇒ []（永不抛）。
 *
 * @param {string} workspace 工作区目录
 * @returns {Array<{sessionId: string, name: string}>}
 */
export function readArchiveManagerSeeds(workspace) {
  const out = []
  const seen = new Set()
  try {
    const base = textOf(workspace)
    if (base === '') return []
    const archiveRoot = join(base, ARCHIVE_DIR)
    if (existsSync(archiveRoot) !== true) return []
    const visit = (node) => {
      if (Array.isArray(node)) {
        for (const item of node) visit(item)
        return
      }
      if (!isObject(node)) return
      const sessionId = textOf(node.managerSessionId)
      if (sessionId !== '' && seen.has(sessionId) === false) {
        seen.add(sessionId)
        out.push({ sessionId, name: textOf(node.managerName) || DEFAULT_MANAGER_NAME })
      }
      for (const value of Object.values(node)) visit(value)
    }
    for (const entry of readdirSync(archiveRoot)) {
      let isDir = false
      try { isDir = statSync(join(archiveRoot, entry)).isDirectory() } catch { isDir = false }
      if (isDir !== true) continue
      for (const fileName of ARCHIVE_MANAGER_FILES) {
        const path = join(archiveRoot, entry, fileName)
        if (existsSync(path) !== true) continue
        try {
          visit(JSON.parse(readFileSync(path, 'utf8')))
        } catch {
          /* 单个归档文件损坏不影响其它 */
        }
      }
    }
    return out
  } catch {
    return []
  }
}


