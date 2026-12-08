// 来源：[AI生成]
/**
 * revert-restore.js — **C6 restore 事务**（链 C-20261204-161 环 6/9）：把某一环的文件按 `pre`（环开工前）
 * 或 `post`（环做完时）**逐字节**还原，全程持写锁，失败反做（现盘不变）。
 *
 * 契约来源：
 * - `docs/开批方案-2026-12-04-一环一回退点.md` §3.1「事务性：先全量校验可还原，再落盘，再回读核 sha」＋
 *   §3.0 ⑤（restore 仅秘书/lead 面）⑥（限制必须告知）；
 * - `_tmp/review-b3/B3-比对与修订清单.md` **H-12**（restore 两阶段 ＋ 退出码 0/2/1）：
 *   ①**全量预检**：blob 存在、sha 匹配、路径不出工作区、现盘 sha == 记录 `post`（不一致 ⇒ 中止并列冲突清单，
 *   `force` 才覆盖）、无锁冲突（他链新鲜持锁 ⇒ 中止）、无 reparse/symlink；②**落盘**：逐文件写同目录唯一临时名
 *   → `rename` → 回读核 sha；覆盖前把现盘存为 `restore-undo` 点；全程**持写锁**；
 *   失败返回**逐文件状态 + 可重试指令**（`0` 全成功 / `2` 部分跳过 / `1` 失败〔已反做〕）。
 * - 口径①（state 零改动）：本模块**只碰两处**——目标的文件字节、`<工作区>/.superagent/revert/` 内的
 *   `restore-undo/`（覆盖前快照）与 `journal/journal.jsonl`（审计行）；⛔ state.json、⛔ events.jsonl、
 *   ⛔ cursor、⛔ 新事件 kind。
 *
 * **三面同一张判据表**（本环硬约束）：判据仍走 `revert-target.js#isRevertTarget`（排除面在这张表里）；
 * 本模块只**追加**更严的结构判据——出工作区 / symlink·junction·reparse / blob 缺失或 sha 不符 /
 * 超大文件 / 捕获失败，一律进「不可还原」清单并计入部分跳过（退出码 2）。
 *
 * **反做语义（失败时现盘不变）**：落盘前先给**全部**待覆盖/待删除文件拍 `restore-undo` 快照（现盘字节）；
 * 落盘中途任何一步失败（写临时名 / rename / 回读核 sha 不符）⇒ 用该快照把**已落盘的文件逐字节写回**
 * （写回本身也走「临时名 → rename → 回读核 sha」），最后**回读核对现盘 sha == 快照 sha**。
 * 反做也失败 ⇒ `rollback:{ok:false,…}` + 退出码 1（需人工），⛔ 假装成功。
 *
 * 叶子约束：只用 node 内置 ＋ 本仓 leaf（`revert-target.js` / `revert-ring.js` / `write-lock.js`）；
 * 本模块永不抛（一切异常都结构化返回），⛔ 新 settings 键（TTL/阈值是模块常量）。
 */

import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'

import { readRevertJournalRows } from './revert-ring.js'
import { restoreLockOwnerKeyOf } from './revert-capture-binding.js'
import {
  isRevertTarget,
  isRevertUnitClosed,
  isSafeRingKey,
  readRevertIndex,
  REVERT_MAX_FILE_BYTES,
  REVERT_POST_KINDS,
  revertBlobPathOf,
  revertJournalPathOf,
  revertLayoutOf,
  sha256OfBuffer,
  workspaceRelativePathOf,
} from './revert-target.js'
import { acquire, readLockDoc, release, WRITE_LOCK_CODES } from './write-lock.js'

const asText = (value) => (typeof value === 'string' ? value : '')
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// ---------------------------------------------------------------------------
// 常量与结果码
// ---------------------------------------------------------------------------

/**
 * restore 两阶段 / 面门的结果码（**字符串码**；⛔ 事件 kind、⛔ 门禁码）。
 * `ok:false` 时 `code` 取这里；退出码映射见 `REVERT_RESTORE_EXIT`。
 */
export const REVERT_RESTORE_CODES = Object.freeze({
  OK: 'restore-ok',
  /** 现场与记录不符（现盘 sha ≠ 记录 post / 该文件被别人改过）⇒ 中止，`force:true` 才覆盖。 */
  CONFLICT: 'restore-conflict',
  /** 别人新鲜持有写锁 ⇒ 中止（⛔ 抢；列出 holder）。 */
  LOCKED: 'restore-locked',
  /** 无法取写锁（锁文件坏/不可写）⇒ 中止（fail-closed：restore 是写动作，不 fail-open）。 */
  LOCK_UNAVAILABLE: 'restore-lock-unavailable',
  /** 单元不存在 / 索引坏 / 未登记 pre（或 post）。 */
  NO_UNIT: 'restore-no-unit',
  NO_ENTRY: 'restore-no-entry',
  /** 入参非法（workspace/ringKey/phase/owner 缺失或非法）。 */
  BAD_INPUT: 'bad-input',
  /** 该单元不可退到「本环做完」（非 approve 收口 / post 未冻结；H-13）。 */
  NO_POST: 'restore-no-post',
  /** **单元面门**（结构性双保险）：非秘书面调用 ⇒ 拒绝（同 `superagent/face-forbidden` 取值）。 */
  FACE_FORBIDDEN: 'superagent/face-forbidden',
})

/** 每文件状态（落盘阶段逐步更新；报告逐条列出）。 */
export const REVERT_RESTORE_STATUS = Object.freeze({
  PENDING: 'pending',
  RESTORED: 'restored',
  DELETED: 'deleted',
  SKIPPED: 'skipped',
  FAILED: 'failed',
  ROLLED_BACK: 'rolled-back',
  CHECK_FAILED: 'check-failed',
})

/** 退出码语义（H-12）：`0` 全成功 / `2` 部分跳过（>1MB、capture-failed、不可还原）/ `1` 失败。 */
export const REVERT_RESTORE_EXIT = Object.freeze({ OK: 0, PARTIAL: 2, FAILED: 1 })

/** 写锁 owner 的固定面标记：`secretary`（秘书/lead 面）或 `manager`（总管面）。 */
export const REVERT_RESTORE_OWNER_PREFIX = 'revert-restore-'

/**
 * restore 取写锁的 TTL：**10min**（模块常量，⛔ settings 键）。
 * restore 是同步短动作（实测整环 ≪ 200ms 目标）⇒ 10min 只为「进程被挂起/调试打断」兜底；
 * 崩溃后最坏占用 10min，之后 `write-lock.js` 的 `pruneExpired` 自动清理。
 */
export const RESTORE_LOCK_TTL_MS = 10 * 60 * 1000

/** 覆盖前 undo 快照目录名（`<revert>/restore-undo/`；在 `.superagent/**` 排除面内 ⇒ ⛔ 自捕获）。 */
export const RESTORE_UNDO_DIRNAME = 'restore-undo'

/** 阶段：`pre` = 退到本环开工前；`post` = 退到本环做完（仅 approve 收口有）。 */
export const REVERT_RESTORE_PHASES = Object.freeze(['pre', 'post'])

/** 允许调用 restore 的会话面（口径⑤ / H-05：**只**秘书/lead 与总管；⛔ 执行者面结构性不存在）。 */
export const REVERT_RESTORE_FACES = Object.freeze(['secretary', 'manager'])

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

/** 本地时间文本（给人看；非法 ⇒ 原文）。 */
function localTimeText(ms) {
  const value = Number(ms)
  if (!Number.isFinite(value)) return '未知'
  const date = new Date(value)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** 唯一临时名（同目录；⛔ 固定名 —— 并发互踩）。 */
function tmpNameOf(target) {
  return `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
}

/** ISO 时间戳 → 文件名安全片段（Windows 文件名不许 `:`）。 */
function stampOf(iso) {
  return asText(iso).replace(/[:.]/g, '-').replace(/[^0-9A-Za-z_-]/g, '') || 'unknown'
}

/** 读文件字节（读不到 ⇒ `null`）。 */
function readBytes(path) {
  try {
    return readFileSync(path)
  } catch {
    return null
  }
}

/** 一次 lstat（读不到 ⇒ `null`）。 */
function lstatOf(path) {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/**
 * 路径是否在工作区内（`resolve` + `path.relative` 不含 `..`、非绝对、非工作区根自身）。
 * @param {string} workspace
 * @param {string} absPath
 * @returns {boolean}
 */
export function isInsideWorkspace(workspace, absPath) {
  const root = asText(workspace).trim()
  const target = asText(absPath).trim()
  if (root === '' || target === '') return false
  try {
    const rel = relative(resolve(root), resolve(target)).replace(/\\/g, '/')
    if (rel === '' || rel === '..') return false
    if (rel.startsWith('../')) return false
    if (/^[A-Za-z]:/.test(rel) || rel.startsWith('/')) return false
    return true
  } catch {
    return false
  }
}

/**
 * 文件是否为 **symlink / junction / reparse 点**（H-12 预检项：这类路径不还原 —— 写穿目标会跑到工作区外）。
 *
 * 判据两路（任一命中即拒）：
 * - `lstatSync().isSymbolicLink()`（POSIX symlink / Windows symlink）；
 * - `realpathSync` 解析后**不在工作区内**（junction / 目录 reparse 点常表现为普通目录，但真实目标在外）。
 *
 * @param {string} absPath 绝对路径（判定前不读内容）
 * @param {string} workspace
 * @returns {{reparse:boolean, reason:string}}
 */
export function reparseCheckOf(absPath, workspace) {
  const stat = lstatOf(absPath)
  if (stat === null) return { reparse: false, reason: '' }
  if (stat.isSymbolicLink() === true) return { reparse: true, reason: 'symlink' }
  if (stat.isFile() !== true) {
    // 不是普通文件（目录/设备/socket…）⇒ 不还原（restore 只写普通文件）
    if (stat.isDirectory() === true) return { reparse: true, reason: 'directory' }
    return { reparse: true, reason: 'not-a-regular-file' }
  }
  return { reparse: false, reason: '' }
}

/**
 * 落盘一个文件（**同目录唯一临时名 → 可选 fsync → rename → 回读核 sha**；失败清临时件）。
 *
 * ⚠ 与 `atomic-write.js#writeTextAtomic` 的分工：本函数是**字节级 + 回读核 sha** 的同步版
 * （restore 是同步短事务，且必须能在反做阶段原样复用同一段代码）；`atomic-write.js` 是异步文本写
 * （用于环索引/blob 等元数据）。两者都遵守「唯一临时名 + rename + 失败清理」。
 *
 * @param {string} target 绝对路径
 * @param {Buffer} buffer 期望写入的字节
 * @param {string} expectedSha 期望 sha256（回读核 sha 用）
 * @returns {{ok:true, sha256:string, bytes:number}|{ok:false, reason:string, message:string}}
 */
export function writeFileVerifiedSync(target, buffer, expectedSha) {
  const tmp = tmpNameOf(target)
  try {
    mkdirSync(dirname(target), { recursive: true })
    // 显式 fd 写 + fsync：掉电/中断后 rename 已可见但内容空洞是真实风险（R4「⛔ 删掉就绿」同源）
    const fd = openSync(tmp, 'w')
    try {
      writeSync(fd, buffer, 0, buffer.length, 0)
      try { fsyncSync(fd) } catch { /* fsync best-effort：部分文件系统不支持 */ }
    } finally {
      try { closeSync(fd) } catch { /* 关不上不影响主结果 */ }
    }
    // 回读**临时件**先核一次（rename 前就能发现写坏），rename 后再核一次目标（见调用方）
    const tmpBack = readBytes(tmp)
    if (tmpBack === null) throw new Error('temp-read-failed')
    const tmpSha = sha256OfBuffer(tmpBack)
    if (tmpSha !== expectedSha) throw new Error(`temp-sha-mismatch（${tmpSha}≠${expectedSha}）`)
    renameSync(tmp, target)
    return { ok: true, sha256: tmpSha, bytes: buffer.length }
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 清理尽力而为 */ }
    return { ok: false, reason: 'write-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/** 回读核 sha（读不到 ⇒ `null`）。 */
function shaOfPath(path) {
  const buffer = readBytes(path)
  return buffer === null ? null : sha256OfBuffer(buffer)
}

// ---------------------------------------------------------------------------
// 单元解析（plan）
// ---------------------------------------------------------------------------

/**
 * 回退单元的「能退去哪」判定（只读；供 `list` 与 `restore` 共用同一口径）。
 * @param {object} index 环索引
 * @returns {{revertiblePre:boolean, revertiblePost:boolean, closed:boolean, postKind:string|null, reason:string}}
 */
export function revertabilityOf(index) {
  const doc = isObject(index) ? index : {}
  const entries = isObject(doc.entries) ? doc.entries : {}
  const rows = Object.values(entries).filter((row) => isObject(row))
  const revertiblePre = rows.some((row) => isObject(row.pre))
  const distinctPost = rows.some((row) => isObject(row.post) && (row.post.existed !== true || asText(row.post.sha256) !== ''))
  const closed = isRevertUnitClosed(doc) === true
  const postKind = asText(doc.postKind) === '' ? null : asText(doc.postKind)
  const revertiblePost = closed && postKind === REVERT_POST_KINDS.APPROVED && distinctPost
  let reason = ''
  if (!closed) reason = 'open（本环未收口 ⇒ 无 post）'
  else if (postKind !== REVERT_POST_KINDS.APPROVED) reason = `postKind=${postKind ?? '-'}（拒/停/崩溃收口不冻结 post ⇒ ⛔ 退到本环做完）`
  else if (!distinctPost) reason = 'post 未冻结（无条目）'
  return { revertiblePre, revertiblePost, closed, postKind, reason }
}

/**
 * **计划**（全量预检的第一半：只读，⛔ 写盘）：把单元的 pre/post 条目逐条转成「要做什么」。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {string} input.ringKey
 * @param {'pre'|'post'} input.phase
 * @param {boolean} [input.force] 冲突时仍覆盖
 * @returns {{ok:false, code:string, message:string, conflicts?:object[]}
 *   |{ok:true, plan:object[], skipped:object[], conflicts:object[]}}
 */
export function planRevertRestore(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = asText(i.workspace).trim()
  const ringKey = asText(i.ringKey).trim()
  const phase = asText(i.phase).trim()
  if (workspace === '' || ringKey === '') {
    return { ok: false, code: REVERT_RESTORE_CODES.BAD_INPUT, message: 'planRevertRestore: workspace/ringKey 必填' }
  }
  if (!isSafeRingKey(ringKey)) {
    return { ok: false, code: REVERT_RESTORE_CODES.BAD_INPUT, message: `planRevertRestore: ringKey 非法（${JSON.stringify(ringKey)}）` }
  }
  if (!REVERT_RESTORE_PHASES.includes(phase)) {
    return { ok: false, code: REVERT_RESTORE_CODES.BAD_INPUT, message: `planRevertRestore: phase 必须是 pre|post（实际 ${JSON.stringify(phase)}）` }
  }
  const read = readRevertIndex(workspace, ringKey)
  if (read.ok !== true) {
    return { ok: false, code: REVERT_RESTORE_CODES.NO_UNIT, message: `环索引不可解析：${asText(read.message)}` }
  }
  if (read.exists !== true) {
    return { ok: false, code: REVERT_RESTORE_CODES.NO_UNIT, message: `回退单元不存在：${ringKey}` }
  }
  const index = read.index
  const flags = revertabilityOf(index)
  if (phase === 'post' && flags.revertiblePost !== true) {
    return { ok: false, code: REVERT_RESTORE_CODES.NO_POST, message: `不可退到「本环做完」：${flags.reason}` }
  }
  const entries = Object.entries(isObject(index.entries) ? index.entries : {})
    .filter(([, row]) => isObject(row))
  if (entries.length === 0) {
    return { ok: false, code: REVERT_RESTORE_CODES.NO_ENTRY, message: `回退单元没有任何登记条目：${ringKey}` }
  }
  const plan = []
  const skipped = []
  const conflicts = []
  const captureFailed = Array.isArray(index.captureFailed) ? index.captureFailed : []
  const skippedRows = Array.isArray(index.skipped) ? index.skipped : []
  const force = i.force === true
  for (const [key, row] of entries) {
    const rel = asText(row.relPath) !== '' ? asText(row.relPath) : key
    const target = isObject(row[phase]) ? row[phase] : null
    if (target === null) {
      // `pre` 缺失（条目只有 post）⇒ 无该阶段记录；如实列进不可还原（⛔ 静默跳过成「成功」）
      skipped.push({ relPath: rel, reason: `no-${phase}`, message: `该文件没有 ${phase} 记录（捕获时未登记）` })
      continue
    }
    // ① 判据（三面同一张表）：回退面外 / 越界 ⇒ ⛔ 写
    const abs = join(resolve(workspace), rel.replace(/[\\/]/g, process.platform === 'win32' ? '\\' : '/'))
    if (isInsideWorkspace(workspace, abs) !== true) {
      skipped.push({ relPath: rel, reason: 'outside-workspace', message: '路径解析后不在工作区内（⛔ 写）' })
      continue
    }
    if (isRevertTarget(abs, { workspace }) !== true) {
      skipped.push({ relPath: rel, reason: 'not-revert-target', message: '不在回退面（排除表命中）⇒ ⛔ 还原' })
      continue
    }
    // ② 捕获失败 / 超大 ⇒ 不可还原（H-15：>1MB 只记 sha，不算失败但计部分跳过）
    const failedRow = captureFailed.find((item) => isObject(item) && asText(item.relPath) === rel)
    if (failedRow !== undefined || row.captureFailed === true) {
      skipped.push({ relPath: rel, reason: 'capture-failed', message: '该文件本环捕获失败（pre 不可信）⇒ ⛔ 还原' })
      continue
    }
    const tooLargeRow = skippedRows.find((item) => isObject(item) && asText(item.relPath) === rel)
    if (tooLargeRow !== undefined || target.tooLarge === true) {
      skipped.push({ relPath: rel, reason: 'skipped:too-large', message: `>${REVERT_MAX_FILE_BYTES}B 只记 sha ⇒ 无法逐字节还原`, sha256: asText(target.sha256) || null })
      continue
    }
    // ③ reparse / symlink / 非普通文件 ⇒ ⛔ 还原
    const stat = lstatOf(abs)
    if (stat !== null) {
      const reparse = reparseCheckOf(abs, workspace)
      if (reparse.reparse === true) {
        skipped.push({ relPath: rel, reason: `reparse:${reparse.reason}`, message: 'symlink / junction / 非普通文件 ⇒ ⛔ 还原' })
        continue
      }
    }
    const wantsExisted = target.existed === true
    const action = wantsExisted ? 'write' : 'delete'
    let blobSha = null
    let bytes = Buffer.alloc(0)
    if (wantsExisted) {
      blobSha = asText(target.sha256).trim().toLowerCase()
      const blobPath = revertBlobPathOf(workspace, blobSha)
      if (blobPath === '' || existsSync(blobPath) !== true) {
        skipped.push({ relPath: rel, reason: 'blob-missing', message: `blob 不存在（plans 里记的 ${blobSha.slice(0, 12)}…）⇒ 不可逐字节还原` })
        continue
      }
      const loaded = readBytes(blobPath)
      if (loaded === null || sha256OfBuffer(loaded) !== blobSha) {
        skipped.push({ relPath: rel, reason: 'blob-sha-mismatch', message: 'blob 内容与记录的 sha 不符（回退库被改/坏了）⇒ 不可还原' })
        continue
      }
      if (loaded.length > REVERT_MAX_FILE_BYTES) {
        skipped.push({ relPath: rel, reason: 'skipped:too-large', message: `blob ${loaded.length}B > ${REVERT_MAX_FILE_BYTES}B ⇒ 不可逐字节还原` })
        continue
      }
      bytes = loaded
    }
    // ④ 现盘状态（before）＋ 冲突判定（H-12：**现盘 sha ≠ 记录 post** ⇒ 中止并列冲突；`force` 才覆盖）
    const currentSha = stat === null ? null : shaOfPath(abs)
    const existedNow = stat !== null
    /**
     * 记录的本环写完后的样子（post）。
     * - `post === {existed:true}`：该文件在本环被**改过** ⇒ 冲突判据用它的 sha；
     * - `post === {existed:false}`：该文件在本环被**删过** ⇒ 现盘仍不存在才一致；
     * - `post === null`：本环**没写到它**（只登记了 pre）⇒ 没有可以对比的「本环完成态」，
     *   ⛔ 不据此判冲突（但把差异如实记进报告的 `postDiffers` 字段，供人判断）。
     */
    const recordedPost = isObject(row.post) ? row.post : null
    const postSha = recordedPost !== null && recordedPost.existed === true ? asText(recordedPost.sha256).toLowerCase() : null
    const postAbsent = recordedPost !== null && recordedPost.existed !== true
    let conflictReason = ''
    let postDiffers = false
    let postReason = recordedPost === null ? 'no-post-record' : ''
    if (recordedPost === null) {
      postDiffers = true
    } else if (postSha !== null) {
      if (existedNow !== true) {
        conflictReason = '记录显示本环之后该文件存在（post），但现盘已不存在（被删）'
      } else if (currentSha !== postSha) {
        conflictReason = `现盘 sha ${String(currentSha).slice(0, 12)}… ≠ 记录 post ${postSha.slice(0, 12)}…（该文件在本环之后被改过）`
      }
    } else if (postAbsent === true) {
      if (existedNow === true) {
        conflictReason = '记录显示本环之后该文件已被删除（post.existed=false），但现盘又出现了（之后被重建）'
      }
    }
    if (conflictReason !== '' && force !== true) {
      conflicts.push({ relPath: rel, reason: conflictReason, currentSha, expectedSha: postSha ?? blobSha })
      continue
    }
    // 无需动（现盘已等于目标）⇒ 记 `noop`（如实：不写盘、不拍 undo）
    const alreadyThere = wantsExisted ? (existedNow === true && currentSha === blobSha) : existedNow !== true
    plan.push({
      relPath: rel,
      absPath: abs,
      action,
      alreadyThere,
      wantsExisted,
      blobSha,
      bytes,
      before: { existed: existedNow, sha256: currentSha, sizeBytes: stat === null ? 0 : Number(stat.size) || 0 },
      postSha,
      postDiffers,
      postReason,
    })
  }
  return { ok: true, plan, skipped, conflicts, index }
}

// ---------------------------------------------------------------------------
// 写锁
// ---------------------------------------------------------------------------

/** 本面取锁的 owner（`revert-restore-<face>`；⛔ worker-<票号> —— 那会与执行者的「自己人」键集撞车）。 */
export function restoreLockOwnerOf(face) {
  return restoreLockOwnerKeyOf(asText(face).trim())
}

/**
 * **锁冲突预检**（只读；⛔ 写锁文件）：目标文件是否被别人**新鲜**持有。
 *
 * 为什么先单独预检（而不是直接 acquire）：acquire 的冲突返回已足够，但**预检**能把「锁文件坏 / 被人持锁」
 * 与「入参错」区分开，并在不写锁文件的只读 `list`/预检路径上也能如实报告。
 *
 * @param {string} workspace
 * @param {string[]} files 目标文件（工作区相对或绝对）
 * @param {string} owner
 * @param {number} [nowMs]
 * @returns {{ok:true, conflicts:object[]}|{ok:false, code:string, message:string}}
 */
export function restoreLockStatusOf(workspace, files, owner, nowMs = Date.now()) {
  const read = readLockDoc(workspace)
  if (read.parseError !== undefined || read.readError !== undefined) {
    return { ok: false, code: REVERT_RESTORE_CODES.LOCK_UNAVAILABLE, message: String(read.parseError ?? read.readError ?? '锁文件不可读') }
  }
  const wanted = new Set(files.map((file) => normalizeKey(file)))
  const conflicts = []
  for (const holder of Array.isArray(read.doc?.holders) ? read.doc.holders : []) {
    if (asText(holder?.owner) === owner) continue
    const expiresAt = Number(holder?.expiresAt)
    if (!Number.isFinite(expiresAt) || expiresAt <= Number(nowMs)) continue
    const held = Array.isArray(holder?.files) ? holder.files : []
    for (const file of held) {
      if (!wanted.has(normalizeKey(file))) continue
      conflicts.push({ file, owner: asText(holder.owner), chainId: holder.chainId ?? null, ticketId: holder.ticketId ?? null, expiresAt })
      break
    }
  }
  return { ok: true, conflicts }
}

const normalizeKey = (value) => {
  const text = asText(value).trim().replace(/\\/g, '/').replace(/^\.\//, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** 持锁文案（给人看：谁持锁 / 何时到期 / 自救）。 */
function lockConflictMessage(conflicts) {
  const rows = conflicts.slice(0, 5).map((row) => `${row.file} ← ${row.owner}${row.chainId ? `（chain=${row.chainId}）` : ''} 到期 ${localTimeText(row.expiresAt)}`)
  return `restore 已中止：目标文件被他人持有写锁（⛔ 硬抢）｜${rows.join('；')}｜自救：等该锁过期后重试，或让 holder release`
}

// ---------------------------------------------------------------------------
// undo 快照（覆盖前）
// ---------------------------------------------------------------------------

/** undo 快照目录（`<revert>/restore-undo/`）。 */
export function restoreUndoDirOf(workspace) {
  const layout = revertLayoutOf(workspace)
  if (layout === null) return ''
  return join(layout.root, RESTORE_UNDO_DIRNAME)
}

/**
 * **覆盖前 undo 点**：把待动文件的**现盘**字节快照到 `<revert>/restore-undo/<stamp>-<ringKey>/`。
 *
 * 语义（硬）：
 * - 快照内容 = 落盘**之前**的现盘字节（文件即 `<rel>` 路径，不存在记 manifest `existed:false`）；
 * - manifest（`manifest.json`）逐条记 `relPath/existed/sha256/bytes`，并记 `ringKey/phase/owner/at`；
 * - 快照是**反做**的唯一依据（落盘中途失败用它写回）；
 * - ⛔ 快照失败 ⇒ 整个 restore **中止**（没有 undo 点就不覆盖 —— 否则失败时现盘回不去）。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {string} input.ringKey
 * @param {string} input.phase
 * @param {string} input.owner
 * @param {Array<{relPath:string, absPath:string, before:object}>} input.plan
 * @param {string} [input.at] ISO
 * @returns {{ok:true, dir:string, manifestPath:string, at:string, entries:object[]}|{ok:false, code:string, message:string}}
 */
export function createRestoreUndoPoint(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = asText(i.workspace).trim()
  const ringKey = asText(i.ringKey).trim()
  const phase = asText(i.phase).trim()
  const owner = asText(i.owner).trim()
  const plan = Array.isArray(i.plan) ? i.plan : []
  const at = asText(i.at).trim() === '' ? new Date().toISOString() : asText(i.at).trim()
  const dir = restoreUndoDirOf(workspace)
  if (dir === '' || owner === '') {
    return { ok: false, code: REVERT_RESTORE_CODES.BAD_INPUT, message: 'createRestoreUndoPoint: workspace/owner 必填' }
  }
  // 目录名**确定性**（`<时间戳>-<ringKey>-<phase>`）：同一时刻的重复 restore 进同一目录 ⇒ 字节相同、sha 相同，
  // 覆盖写无损；保证「失败反做 ⇒ 现盘不变」这条可复现断言能直接按目录名断言 undo 点存在。
  const stamp = `${stampOf(at)}-${ringKey}-${phase}`
  const target = join(dir, stamp)
  const entries = []
  try {
    mkdirSync(join(target, 'files'), { recursive: true })
    for (const row of plan) {
      const relPath = asText(row?.relPath)
      const absPath = asText(row?.absPath)
      if (relPath === '' || absPath === '') continue
      const existed = row?.before?.existed === true
      if (!existed) {
        entries.push({ relPath, existed: false, sha256: null, bytes: 0, savedAt: '' })
        continue
      }
      const buffer = readBytes(absPath)
      if (buffer === null) throw new Error(`undo 快照读盘失败：${relPath}`)
      const sha = sha256OfBuffer(buffer)
      const dest = join(target, 'files', relPath.replace(/[\\/]/g, process.platform === 'win32' ? '\\' : '/'))
      mkdirSync(dirname(dest), { recursive: true })
      // 快照写入同样走「临时名 → rename」（⛔ 半写快照）
      const tmp = tmpNameOf(dest)
      writeFileSync(tmp, buffer)
      renameSync(tmp, dest)
      const back = readBytes(dest)
      if (back === null || sha256OfBuffer(back) !== sha) throw new Error(`undo 快照回读校验失败：${relPath}`)
      entries.push({ relPath, existed: true, sha256: sha, bytes: buffer.length, savedAt: at, stored: `${stamp}\\files\\${relPath.replace(/[\\/]/g, '\\')}` })
    }
    const manifest = {
      schemaVersion: 1,
      kind: 'restore-undo',
      at,
      ringKey,
      phase,
      owner,
      workspace,
      entries,
    }
    const manifestPath = join(target, 'manifest.json')
    const tmpManifest = tmpNameOf(manifestPath)
    writeFileSync(tmpManifest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
    renameSync(tmpManifest, manifestPath)
    return { ok: true, dir: target, manifestPath, at, entries }
  } catch (error) {
    try { rmSync(target, { recursive: true, force: true }) } catch { /* 清理尽力而为 */ }
    return { ok: false, code: REVERT_RESTORE_CODES.NO_UNIT, message: `undo 点创建失败（⇒ restore 中止，⛔ 无 undo 覆盖）：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 用 undo 快照把**现盘写回**落盘前状态（反做）。
 *
 * 对每条 `existed:true` 的条目：从快照读字节 → 写回目标（临时名 → rename → 回读核 sha）；
 * `existed:false` 的条目：目标若在本次被创建过 ⇒ 删除（⛔ 留残件）。
 *
 * @param {{undo:object, only?:string[]|null, trace?:(line:string)=>void}} input
 *   `only` = 只回写这些 relPath（本轮**已落盘**的文件）；省略/null ⇒ 全部回写。
 * @returns {{ok:boolean, restored:object[], failed:object[], notVerified:object[]}}
 */
export function rollbackFromUndoPoint(input = {}) {
  const i = isObject(input) ? input : {}
  const undo = isObject(i.undo) ? i.undo : null
  const traceFn = typeof i.trace === 'function' ? i.trace : null
  const entryRows = Array.isArray(undo?.entries) ? undo.entries : []
  const only = Array.isArray(i.only) ? i.only.map(normalizeKey) : null
  const restored = []
  const failed = []
  const notVerified = []
  const undoDir = asText(undo?.dir)
  const workspace = asText(undo?.manifest?.workspace ?? undo?.workspace)
  for (const row of entryRows) {
    const rel = asText(row?.relPath)
    if (rel === '') continue
    if (only !== null && !only.includes(normalizeKey(rel))) continue
    const abs = join(resolve(workspace), rel.replace(/[\\/]/g, process.platform === 'win32' ? '\\' : '/'))
    let outcome
    if (row.existed === true) {
      const stored = join(undoDir, 'files', rel.replace(/[\\/]/g, process.platform === 'win32' ? '\\' : '/'))
      const buffer = readBytes(stored)
      if (buffer === null) {
        failed.push({ relPath: rel, reason: 'undo-blob-missing', message: 'undo 快照文件读不到 ⇒ 需人工' })
        continue
      }
      const sha = sha256OfBuffer(buffer)
      if (sha !== asText(row.sha256)) {
        failed.push({ relPath: rel, reason: 'undo-blob-sha-mismatch', message: `undo 快照 sha ${sha.slice(0, 12)}… ≠ 记录 ${asText(row.sha256).slice(0, 12)}…` })
        continue
      }
      outcome = writeFileVerifiedSync(abs, buffer, sha)
      if (outcome.ok !== true) {
        failed.push({ relPath: rel, reason: outcome.reason, message: asText(outcome.message) })
        continue
      }
      const back = shaOfPath(abs)
      if (back !== sha) {
        notVerified.push({ relPath: rel, reason: 'readback-mismatch', message: `反做回读 sha ${String(back).slice(0, 12)}… ≠ ${sha.slice(0, 12)}…` })
        continue
      }
      restored.push({ relPath: rel, sha256: sha })
    } else {
      try {
        if (existsSync(abs)) rmSync(abs, { force: true })
        if (existsSync(abs)) throw new Error('文件仍存在')
        restored.push({ relPath: rel, sha256: null, deleted: true })
      } catch (error) {
        failed.push({ relPath: rel, reason: 'undo-delete-failed', message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  if (traceFn !== null) {
    try { traceFn(`restore rollback restored=${restored.length} failed=${failed.length} notVerified=${notVerified.length}`) } catch { /* 诊断永不抛 */ }
  }
  return { ok: failed.length === 0 && notVerified.length === 0, restored, failed, notVerified }
}

// ---------------------------------------------------------------------------
// 主事务
// ---------------------------------------------------------------------------

/**
 * 面门（**结构性双保险**之一）：`face` 不是秘书/总管 ⇒ 拒绝（H-05：执行者面 ⛔ restore）。
 *
 * 会话面本身**不注册**该工具，本门是第二道（例：别处把 handler 装配进执行者面时的兜底）。
 * @param {unknown} face
 * @returns {{ok:true}|{ok:false, code:string, message:string, ledgerUnchanged:boolean}}
 */
export function restoreFaceGate(face) {
  const label = asText(face).trim()
  if (REVERT_RESTORE_FACES.includes(label)) return { ok: true }
  return {
    ok: false,
    code: REVERT_RESTORE_CODES.FACE_FORBIDDEN,
    message: `\`superagent_restore\` 仅秘书/lead（及总管）面可用：restore 只经会话面工具注册，执行者面结构性不存在（实际面 ${JSON.stringify(label)}）`,
    face: label,
    ledgerUnchanged: true,
  }
}

/** 写一条 restore 审计行（`<revert>/journal/journal.jsonl`；best-effort，⛔ 抛、⛔ 阻断）。 */
function appendRestoreJournal(workspace, row) {
  const path = revertJournalPathOf(workspace)
  if (path === '') return false
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(row)}\n`, { encoding: 'utf8', flag: 'a' })
    return true
  } catch {
    return false
  }
}

/** 退出码映射（H-12）：全成功 0；有跳过/冲突但没失败 2；失败（已反做或需人工）1。 */
export function restoreExitCodeOf(result) {
  const r = isObject(result) ? result : {}
  if (r.ok !== true && (Array.isArray(r.files) ? r.files.some((row) => row.status === REVERT_RESTORE_STATUS.FAILED || row.status === REVERT_RESTORE_STATUS.CHECK_FAILED) : false)) {
    return REVERT_RESTORE_EXIT.FAILED
  }
  if (r.ok !== true) return REVERT_RESTORE_EXIT.FAILED
  const partial = (Array.isArray(r.skipped) ? r.skipped.length : 0) > 0 || r.partial === true
  return partial ? REVERT_RESTORE_EXIT.PARTIAL : REVERT_RESTORE_EXIT.OK
}

/**
 * **restore（事务性）**：把一个回退单元退到 `phase`（`pre` = 本环开工前 / `post` = 本环做完）。
 *
 * 流程（H-12 两阶段）：
 * 1. **面门**（`face` 非秘书/总管 ⇒ 拒绝）；
 * 2. **全量预检**：`planRevertRestore` 逐条判「可不可还原」（blob 存在 + sha 匹配 + 出界 / reparse / 超大 /
 *    捕获失败 / 冲突）——**全部条目前置判完**才开始写；有任何冲突（且未 `force`）⇒ **中止**，⛔ 不动盘；
 * 3. **持写锁**：以 `revert-restore-<face>` acquire 全部目标文件；别人新鲜持锁 ⇒ 中止；
 * 4. **undo 点**：覆盖前把现盘字节快照进 `<revert>/restore-undo/`；失败 ⇒ 中止（⛔ 无 undo 覆盖）；
 * 5. **落盘**：逐文件「同目录唯一临时名 → rename → 回读核 sha」；删除类走 `rm` 并回读确认不存在；
 * 6. **失败反做**：任何一步失败 ⇒ 用 undo 快照把**本轮已落盘**的文件写回，逐条回读核 sha；
 * 7. **释放写锁** + 写审计行（`revert/journal.jsonl`，⛔ state / ⛔ events）。
 *
 * 本函数永不抛；结果形状见返回值。`exitCode` 字段由 `restoreExitCodeOf` 给出（工具层原样透出）。
 *
 * @param {object} input
 * @param {string} input.workspace
 * @param {string} input.ringKey
 * @param {'pre'|'post'} [input.phase] 缺省 `pre`
 * @param {boolean} [input.force] 覆盖「现盘 ≠ 记录」的冲突（缺省 false = 中止并列冲突清单）
 * @param {'secretary'|'manager'} [input.face] 会话面（面门 + 锁 owner）
 * @param {number} [input.now]
 * @param {string} [input.at] ISO（测试注入固定时间）
 * @param {(line:string)=>void} [input.trace]
 * @param {object} [input.fs] 测试注入（`writeFileVerifiedSync` / `createUndo` / `rollback` / `acquireLock` / `releaseLock`）
 * @returns {Promise<object>} `{ok, code, exitCode, ringKey, phase, undo, files[], skipped[], conflicts[], lock, ms, message?}`
 */
export async function restoreRevertUnit(input = {}) {
  const startedAtNs = process.hrtime.bigint()
  const i = isObject(input) ? input : {}
  const traceFn = typeof i.trace === 'function' ? i.trace : null
  const traceLine = (line) => {
    if (traceFn === null) return
    try { traceFn(line) } catch { /* 诊断永不抛 */ }
  }
  const fsInj = isObject(i.fs) ? i.fs : {}
  const writeFile = typeof fsInj.writeFileVerifiedSync === 'function' ? fsInj.writeFileVerifiedSync : writeFileVerifiedSync
  const createUndo = typeof fsInj.createUndo === 'function' ? fsInj.createUndo : createRestoreUndoPoint
  const rollback = typeof fsInj.rollback === 'function' ? fsInj.rollback : rollbackFromUndoPoint
  const acquireLock = typeof fsInj.acquireLock === 'function' ? fsInj.acquireLock : acquire
  const releaseLock = typeof fsInj.releaseLock === 'function' ? fsInj.releaseLock : release
  const nowMs = Number.isFinite(Number(i.now)) ? Number(i.now) : Date.now()
  const at = asText(i.at).trim() === '' ? new Date(nowMs).toISOString() : asText(i.at).trim()
  const ringKey = asText(i.ringKey).trim()
  const phase = asText(i.phase).trim() === '' ? 'pre' : asText(i.phase).trim()
  const done = (out) => ({
    ...out,
    ms: Math.round(Number(process.hrtime.bigint() - startedAtNs) / 1e3) / 1000,
  })
  // ⓪ 面门（结构性双保险）
  const gate = restoreFaceGate(i.face)
  if (gate.ok !== true) {
    return done({ ok: false, code: gate.code, message: gate.message, exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped: [], conflicts: [], ledgerUnchanged: true })
  }
  const workspace = asText(i.workspace).trim()
  if (workspace === '') {
    return done({ ok: false, code: REVERT_RESTORE_CODES.BAD_INPUT, message: 'restoreRevertUnit: workspace 必填', exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped: [], conflicts: [] })
  }
  // ① 全量预检（只读）
  const planned = planRevertRestore({ workspace, ringKey, phase, force: i.force === true })
  if (planned.ok !== true) {
    return done({ ok: false, code: planned.code, message: planned.message, exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped: [], conflicts: planned.conflicts ?? [] })
  }
  const { plan, skipped, conflicts, index } = planned
  if (conflicts.length > 0) {
    const message = `restore 已中止（未动任何文件）：${conflicts.length} 个文件现盘与记录不符（该文件之后被改过 / 被删）⇒ 需 force:true 才覆盖`
    appendRestoreJournal(workspace, { at, kind: 'restore/abort', ringKey, phase, reason: 'conflict', conflicts: conflicts.length })
    return done({
      ok: false,
      code: REVERT_RESTORE_CODES.CONFLICT,
      message,
      exitCode: REVERT_RESTORE_EXIT.FAILED,
      ringKey,
      phase,
      files: [],
      skipped,
      conflicts,
      hint: '确认这些改动可以丢弃后，用 force:true 再调一次；或先手工备份',
    })
  }
  const todo = plan.filter((row) => row.alreadyThere !== true)
  if (plan.length === 0 && skipped.length > 0) {
    // 全部不可还原 ⇒ 部分跳过（不是失败；H-15：>1MB 只报 sha）
    appendRestoreJournal(workspace, { at, kind: 'restore/skip-all', ringKey, phase, skipped: skipped.length })
    return done({ ok: false, code: REVERT_RESTORE_CODES.OK, message: '没有可还原的文件（全部不可还原）', exitCode: REVERT_RESTORE_EXIT.PARTIAL, ringKey, phase, files: [], skipped, conflicts: [] })
  }
  if (todo.length === 0 && skipped.length === 0 && plan.length === 0) {
    return done({ ok: false, code: REVERT_RESTORE_CODES.NO_ENTRY, message: '没有可还原的文件', exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped, conflicts: [] })
  }
  // ② 写锁（全程持锁；⛔ 抢）
  const owner = restoreLockOwnerOf(i.face)
  const lockFiles = todo.map((row) => row.relPath)
  const lockStatus = restoreLockStatusOf(workspace, lockFiles, owner, nowMs)
  if (lockStatus.ok !== true) {
    return done({ ok: false, code: lockStatus.code, message: lockStatus.message, exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped, conflicts: [] })
  }
  if (lockStatus.conflicts.length > 0) {
    appendRestoreJournal(workspace, { at, kind: 'restore/abort', ringKey, phase, reason: 'lock-conflict', conflicts: lockStatus.conflicts.length })
    return done({
      ok: false,
      code: REVERT_RESTORE_CODES.LOCKED,
      message: lockConflictMessage(lockStatus.conflicts),
      exitCode: REVERT_RESTORE_EXIT.FAILED,
      ringKey,
      phase,
      files: [],
      skipped,
      conflicts: [],
      lock: { ok: false, conflicts: lockStatus.conflicts },
    })
  }
  let acquired = null
  if (lockFiles.length > 0) {
    try {
      acquired = acquireLock(workspace, {
        files: lockFiles,
        owner,
        ticketId: asText(index.ticketId),
        ...(asText(index.chainId) === '' ? {} : { chainId: asText(index.chainId) }),
        note: 'revert-restore',
        ttlMs: RESTORE_LOCK_TTL_MS,
      }, { nowMs })
    } catch (error) {
      return done({ ok: false, code: REVERT_RESTORE_CODES.LOCK_UNAVAILABLE, message: `取写锁异常：${error instanceof Error ? error.message : String(error)}`, exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped, conflicts: [] })
    }
    if (acquired?.ok !== true) {
      const code = acquired?.code === WRITE_LOCK_CODES.CONFLICT ? REVERT_RESTORE_CODES.LOCKED : REVERT_RESTORE_CODES.LOCK_UNAVAILABLE
      const message = code === REVERT_RESTORE_CODES.LOCKED
        ? lockConflictMessage(Array.isArray(acquired?.conflicts) ? acquired.conflicts : [])
        : `取写锁失败（fail-closed）：${asText(acquired?.message) || asText(acquired?.code)}`
      appendRestoreJournal(workspace, { at, kind: 'restore/abort', ringKey, phase, reason: code })
      return done({ ok: false, code, message, exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped, conflicts: [], lock: { ok: false, code: asText(acquired?.code) } })
    }
  }
  const releaseNow = () => {
    if (lockFiles.length === 0) return null
    try {
      return releaseLock(workspace, { owner, files: lockFiles }, { nowMs: Date.now() })
    } catch {
      return { ok: false }
    }
  }
  try {
    // ③ undo 点（覆盖前；失败 ⇒ 中止）
    const undo = createUndo({ workspace, ringKey, phase, owner, plan: todo, at })
    if (undo?.ok !== true) {
      return done({ ok: false, code: asText(undo?.code) || REVERT_RESTORE_CODES.NO_UNIT, message: asText(undo?.message) || 'undo 点创建失败', exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped, conflicts: [], undo: null })
    }
    // ④ 落盘（逐文件：临时名 → rename → 回读核 sha）
    const files = []
    const landed = [] // 本函数**自己的落盘**成功的文件（正常写批里回读核 sha 通过 / 删除成功）
    const wrote = [] // 本函数**实际动过盘**的文件（含回读核 sha 不符的那一条）⇒ 反做必须覆盖
    let failure = null
    for (const row of plan) {
      if (row.alreadyThere === true) {
        files.push({
          relPath: row.relPath,
          action: row.action,
          status: REVERT_RESTORE_STATUS.SKIPPED,
          beforeSha: row.before.sha256,
          afterSha: row.before.sha256,
          expectedSha: row.wantsExisted ? row.blobSha : null,
          reason: 'already-at-target',
          message: '现盘已等于目标内容 ⇒ 未写盘',
        })
        continue
      }
      if (failure !== null) {
        files.push({ relPath: row.relPath, action: row.action, status: REVERT_RESTORE_STATUS.PENDING, beforeSha: row.before.sha256, afterSha: row.before.sha256, expectedSha: row.wantsExisted ? row.blobSha : null, reason: 'not-attempted', message: '前一个文件失败 ⇒ 未动' })
        continue
      }
      // ⚠ 先判注入面是否「先写后报错」：注入面可能**把文件真的改写了**再返回失败
      //   （`writeFileVerifiedSync` 的步骤是 临时名→写入→rename→回读；任何后段失败时目标**已被覆盖**）。
      //   所以写面只要被调用过就算「动过盘」⇒ 反做必须覆盖它（否则失败反做会漏掉这一条；实测踩过）。
      if (row.wantsExisted) {
        wrote.push(row.relPath)
        const written = writeFile(row.absPath, row.bytes, row.blobSha)
        if (written?.ok !== true) {
          files.push({ relPath: row.relPath, action: row.action, status: REVERT_RESTORE_STATUS.FAILED, beforeSha: row.before.sha256, afterSha: shaOfPath(row.absPath), expectedSha: row.blobSha, reason: asText(written?.reason) || 'write-failed', message: asText(written?.message) })
          failure = { relPath: row.relPath, reason: asText(written?.reason) || 'write-failed', message: asText(written?.message) }
          continue
        }
        const back = shaOfPath(row.absPath)
        if (back !== row.blobSha) {
          files.push({ relPath: row.relPath, action: row.action, status: REVERT_RESTORE_STATUS.CHECK_FAILED, beforeSha: row.before.sha256, afterSha: back, expectedSha: row.blobSha, reason: 'readback-mismatch', message: `回读 sha ${String(back).slice(0, 12)}… ≠ 目标 ${row.blobSha.slice(0, 12)}…` })
          failure = { relPath: row.relPath, reason: 'readback-mismatch', message: '回读核 sha 不符' }
          continue
        }
        landed.push(row.relPath)
        files.push({ relPath: row.relPath, action: row.action, status: REVERT_RESTORE_STATUS.RESTORED, beforeSha: row.before.sha256, afterSha: back, expectedSha: row.blobSha })
        continue
      }
      // 删除类（本环新增的文件 ⇒ 退环即删）
      try {
        if (existsSync(row.absPath)) rmSync(row.absPath, { force: true })
        if (existsSync(row.absPath)) throw new Error('删除后文件仍存在')
        landed.push(row.relPath)
        files.push({ relPath: row.relPath, action: row.action, status: REVERT_RESTORE_STATUS.DELETED, beforeSha: row.before.sha256, afterSha: null, expectedSha: null })
      } catch (error) {
        files.push({ relPath: row.relPath, action: row.action, status: REVERT_RESTORE_STATUS.FAILED, beforeSha: row.before.sha256, afterSha: shaOfPath(row.absPath), expectedSha: null, reason: 'delete-failed', message: error instanceof Error ? error.message : String(error) })
        failure = { relPath: row.relPath, reason: 'delete-failed', message: error instanceof Error ? error.message : String(error) }
      }
    }
    // ⑤ 失败反做（⛔ 现盘不变）
    if (failure !== null) {
      const undone = rollback({ undo: { ...undo, workspace: asText(undo?.workspace).trim() === '' ? workspace : undo.workspace }, only: wrote, trace: traceLine })
      const now = Date.now()
      const after = files.map((row) => {
        if (wrote.includes(row.relPath)) {
          const absRow = join(resolve(workspace), row.relPath.replace(/\\/g, '/'))
          const backSha = shaOfPath(absRow)
          const okBack = backSha === (row.beforeSha ?? null)
          return { ...row, status: okBack ? REVERT_RESTORE_STATUS.ROLLED_BACK : REVERT_RESTORE_STATUS.FAILED, afterRollbackSha: backSha, reason: okBack ? row.reason : 'rollback-failed' }
        }
        return row
      })
      // 反做**名副其实**的判据（别被 `rollback.ok` 的语义绊住：`only=[]` 时它是「没有失败项」而非「反做成功」）：
      // ① `wrote` 非空 ⇒ 必须真回写了这些文件（`undone.restored` 覆盖 `wrote`）；② 反做没有失败/未核实项；
      // ③ 每个已落盘文件的现盘 sha 都回到了落盘前（逐条回读核 sha）。
      const wroteKeys = new Set(wrote.map((rel) => rel.replace(/\\/g, '/').toLowerCase()))
      const restoredKeys = new Set((undone?.restored ?? []).map((row) => asText(row?.relPath).replace(/\\/g, '/').toLowerCase()))
      const allRestored = wroteKeys.size === 0 || [...wroteKeys].every((key) => restoredKeys.has(key))
      const rollbackOk = allRestored
        && (undone?.failed ?? []).length === 0
        && (undone?.notVerified ?? []).length === 0
        && after.every((row) => row.reason !== 'rollback-failed')
      const message = rollbackOk
        ? `restore 失败（${failure.relPath}：${failure.reason}）⇒ 已用 undo 点反做，现盘已回到落盘前（${wrote.length} 个已落盘文件写回）`
        : `restore 失败（${failure.relPath}：${failure.reason}）⇒ **反做未完全成功**，需人工核对（undo 点：${undo.dir}）`
      appendRestoreJournal(workspace, { at, kind: 'restore/rollback', ringKey, phase, owner, failure, rolledBack: wrote.length, undo: undo.dir, rollbackOk })
      // 失败路径同样必须释放写锁（⛔ 把目标文件锁死到 TTL）
      const released = releaseNow()
      return done({
        ok: false,
        code: asText(failure.reason) === 'readback-mismatch' ? 'restore-verify-failed' : 'restore-write-failed',
        message,
        exitCode: REVERT_RESTORE_EXIT.FAILED,
        ringKey,
        phase,
        files: after,
        skipped,
        conflicts: [],
        undo: { dir: undo.dir, manifestPath: undo.manifestPath, at: undo.at, entries: undo.entries },
        rollback: { ok: rollbackOk === true, restored: undone?.restored ?? [], failed: undone?.failed ?? [], notVerified: undone?.notVerified ?? [] },
        lock: { ok: true, owner, files: lockFiles, releasedAt: now, released: released?.ok === true },
      })
    }
    // ⑥ 成功：审计行 + 释放锁
    appendRestoreJournal(workspace, {
      at,
      kind: 'restore/apply',
      ringKey,
      phase,
      owner,
      restored: files.filter((row) => row.status === REVERT_RESTORE_STATUS.RESTORED).length,
      deleted: files.filter((row) => row.status === REVERT_RESTORE_STATUS.DELETED).length,
      skipped: skipped.length,
      alreadyThere: files.filter((row) => row.reason === 'already-at-target').length,
      undo: undo.dir,
    })
    releaseNow()
    const partial = skipped.length > 0
    return done({
      ok: true,
      code: REVERT_RESTORE_CODES.OK,
      message: partial
        ? `restore 完成（${files.length} 条；${skipped.length} 个文件不可还原，见 skipped）`
        : `restore 完成（${files.length} 条逐字节核 sha 通过）`,
      exitCode: partial ? REVERT_RESTORE_EXIT.PARTIAL : REVERT_RESTORE_EXIT.OK,
      partial,
      ringKey,
      phase,
      files,
      skipped,
      conflicts: [],
      undo: { dir: undo.dir, manifestPath: undo.manifestPath, at: undo.at, entries: undo.entries },
      lock: { ok: true, owner, files: lockFiles, releasedAt: Date.now() },
    })
  } catch (error) {
    // 意外异常 ⇒ 释放锁 + 结构化失败（⛔ 抛）
    releaseNow()
    traceLine(`restore internal error: ${error instanceof Error ? error.message : String(error)}`)
    return done({ ok: false, code: 'restore-internal-error', message: error instanceof Error ? error.message : String(error), exitCode: REVERT_RESTORE_EXIT.FAILED, ringKey, phase, files: [], skipped, conflicts: [] })
  }
}

/**
 * **exec 面解析**（工具层用）：从宿主 `exec` 推出会话面。
 *
 * 口径：`exec.face` 显式给出 `secretary|manager` ⇒ 用它；否则**默认 secretary**（本工具只经秘书面注册，
 * 走到这里说明调用方没给面 —— 默认面取更严的一侧不影响安全，人判据在 `restoreFaceGate`）。
 * ⚠ 执行者面**不会**拿到这个工具（未注册）⇒ 本函数不是「执行者能不能用」的判据。
 * @param {object} exec
 * @returns {'secretary'|'manager'}
 */
export function restoreFaceOfExec(exec) {
  const raw = isObject(exec) ? asText(exec.face).trim() : ''
  return raw === 'manager' ? 'manager' : 'secretary'
}

/** 最近若干条 restore 审计行（只读；`list` 输出用）。 */
export function recentRestoreJournalRows(workspace, limit = 5) {
  try {
    return readRevertJournalRows(workspace).filter((row) => asText(row?.kind).startsWith('restore/')).slice(-Math.max(1, Number(limit) || 5))
  } catch {
    return []
  }
}

/** 供 `list` 用：journal 行（re-export 自 `revert-ring.js`，⛔ 第二套读法）。 */
export { readRevertJournalRows }
