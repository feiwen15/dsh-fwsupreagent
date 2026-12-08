/**
 * path-containment.js — 早期版本 R7-B2 / R2-19
 *
 * **路径包含判定 / 相对化 helper 单一实现文件**（原 7 份本地副本收口）：
 *  - `isPathWithin`：`path.relative` 严格口径（rel==='' ⇒ true；`..` 前缀/绝对 ⇒ false）
 *    ——旧 ledger-archive / archive-store / docs-tidy 副本逐字语义；
 *  - `isPathWithinNormalized`：归一化分隔符后的越界口径（rel==='' ⇒ true；绝对 ⇒ false；
 *    `'..'` 与 `'../'` 前缀拒绝）——旧 session-cleanup.isPathInside 逐字语义；
 *  - `isUnderLowerPrefix`：大小写不敏感前缀口径（Windows 友好）——旧 memory.isUnder 逐字语义；
 *  - `isSamePosixPathOrChild`：posix 相对路径「等于或位于其下」——旧 artifact-retention.samePathOrChild；
 *  - `workspaceRelativePosixOf`：workspace 相对 posix 路径（越界/异常 ⇒ ''）——旧 artifact-retention.relPathOf；
 *  - `relativePosixPathOrRaw`：相对 posix 展示路径（异常 ⇒ 原路径字符串）——旧 ledger-archive.relPathOf；
 *  - `relativePathBetween` / `posixPathOf`：底层原语（resolve+relative / 分隔符统一）。
 *
 * ⛔ **不统一越界保护强度**（R2-19 口径）：各变体语义按旧实现逐字保留，只收口实现位置；
 * 调用方不得跨口径互换（例如安全守卫不得从 `isPathWithin` 换成前缀口径）。
 *
 * 约束：只 import `node:path`（leaf；零业务依赖，避免环）。
 */
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** posix 化：`\` ⇒ `/`、去前导 `./`（trim；非字符串 ⇒ ''）。 */
export function posixPathOf(value) {
  const text = typeof value === 'string' ? value.trim().replace(/\\/g, '/') : ''
  return text === '' ? '' : text.replace(/^\.\//, '')
}

/**
 * 两路径相对（resolve 后 path.relative；不抛：异常 ⇒ undefined）。
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {string|undefined}
 */
export function relativePathBetween(baseDir, targetPath) {
  try {
    return relative(resolve(baseDir), resolve(targetPath))
  } catch {
    return undefined
  }
}

/**
 * 目标是否在 parent 内（`path.relative` 严格口径；rel==='' ⇒ true；`..` 前缀/绝对 ⇒ false）。
 * 旧实现：ledger-archive.isInsideWorkspace / archive-store.isInsideWorkspace / docs-tidy.insideWorkspace。
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isPathWithin(parent, child) {
  try {
    const rel = relative(resolve(parent), resolve(child))
    if (rel === '') return true
    return !rel.startsWith('..') && !isAbsolute(rel)
  } catch {
    return false
  }
}

/**
 * 目标是否在 parent 内（旧 docs-tidy.insideWorkspace 口径：**不 resolve**，直接 path.relative；
 * 调用方保证绝对路径；rel==='' ⇒ true；`..` 前缀/绝对 ⇒ false）。
 * ⚠ 与 `isPathWithin` 只在「相对入参」时不同（旧调用面均为绝对路径）——按旧语义保留，⛔ 不互换。
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isPathWithinRelative(parent, child) {
  const rel = relative(parent, child)
  if (rel === '') return true
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * 目标是否在 parent 内（旧 session-cleanup.isPathInside 口径：归一化分隔符后只拒绝 `'..'`/`'../'`）。
 * ⚠ 与 `isPathWithin` **不等价**（`..foo` 目录：本口径判内、严格口径判外）——按调用方旧语义选择，⛔ 不互换。
 * @param {string} parent
 * @param {string} child
 * @returns {boolean}
 */
export function isPathWithinNormalized(parent, child) {
  try {
    const rel = relative(resolve(parent), resolve(child))
    if (rel === '') return true
    if (isAbsolute(rel)) return false
    const normalized = rel.split('\\').join('/')
    return normalized !== '..' && !normalized.startsWith('../')
  } catch {
    return false
  }
}

/**
 * 大小写不敏感前缀判定（旧 memory.isUnder 口径；resolve 后 lower 比较）。
 * @param {string} childPath
 * @param {string} parentPath
 * @returns {boolean}
 */
export function isUnderLowerPrefix(childPath, parentPath) {
  const a = resolve(childPath).toLowerCase()
  const b = resolve(parentPath).toLowerCase()
  return a === b || a.startsWith(`${b}${sep}`)
}

/**
 * posix 相对路径 `child` 是否等于 `parent` 或位于其下（旧 artifact-retention.samePathOrChild 口径）。
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
export function isSamePosixPathOrChild(child, parent) {
  const childText = posixPathOf(child)
  const parentText = posixPathOf(parent).replace(/\/+$/, '')
  if (childText === '' || parentText === '') return false
  return childText === parentText || childText.startsWith(`${parentText}/`)
}

/**
 * workspace 相对 posix 路径（旧 artifact-retention.relPathOf 口径：rel==='' / `..` 前缀 / 含 `..${sep}`
 * ⇒ ''；其余 posix 化）。入参非法时与旧实现一致（resolve 抛错向外传播）。
 * @param {string} workspace
 * @param {string} absolutePath
 * @returns {string}
 */
export function workspaceRelativePosixOf(workspace, absolutePath) {
  const rel = relative(resolve(workspace), resolve(absolutePath))
  if (rel === '' || rel.startsWith('..') || rel.includes(`..${sep}`)) return ''
  return posixPathOf(rel)
}

/**
 * 相对 posix 展示路径（旧 ledger-archive.relPathOf 口径：异常 ⇒ `String(targetPath)`，⛔ 不抛）。
 * @param {string} baseDir
 * @param {string} targetPath
 * @returns {string}
 */
export function relativePosixPathOrRaw(baseDir, targetPath) {
  try {
    return relative(resolve(baseDir), resolve(targetPath)).replace(/\\/g, '/')
  } catch {
    return String(targetPath)
  }
}
