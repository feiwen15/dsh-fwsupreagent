// 来源：[AI生成]
/**
 * write-lock.js — 文件写锁原语（多文件互斥 + TTL 过期清理 + 原子写）。
 *
 * 契约来源：
 * - `docs/授权范围-2026-12-02-文件锁机制.md` §一 W2 / §二 边界 / §三 验收 1–2；
 * - `.superagent/tmp/filelock/ring-plan.md` §W2（字段/函数签名/验收判据）；
 * - `.superagent/tmp/filelock/w1-review.md` §三（锁文件形态、冲突判定、复用点）。
 * 用户原话（逐字）：「文件锁不需要面板可见。算是watchdog监控的一种，谁要改同一文件拒绝然后给警告就够了。」
 *
 * 设计约束（硬）：
 * - **leaf 模块**：⛔ import `@deepseek-ai/*`；只用 node 内置 + 本仓 leaf（`gates.js` / `storage.js` 均为零 ctx 模块）；
 * - ⛔ import `atomic-write.js`（授权 §二-4：本模块自持「唯一临时名 → rename → 回读校验」，不耦合其语义）；
 * - 锁文件在 `_tmp/write-lock.json`，⛔ 进 state / ⛔ 写事件 / ⛔ 碰 `_tmp/test-run-lock.json`（授权 §二-2/§二-3）；
 * - **fail-closed**：冲突/读不出/写不成一律返回结构化失败，⛔ 自动抢锁、⛔ 重试等待、⛔ 静默成功；
 * - **可观测**（W2 补强）：结果码 `OK`（`WRITE_LOCK_CODES.OK`）的精确值 `write-lock-ok` 用于区分
 *   「本次 acquire/release 是否落盘」；`pruned[]` 一律回传（**含失败路径**），授权 §三-1 要求「记 trace」
 *   由上层（W3/W5）据此落 trace —— 本模块自身 ⛔ 写 trace / ⛔ 写事件（leaf）；
 * - 纯函数（零 I/O）与 IO 函数分层导出，纯函数可单测。
 *
 * 结果码（字符串码，供上层分退出码；⛔ 不是事件 kind / ⛔ 不是门禁码）：
 * `write-lock-ok` / `write-lock-conflict` / `bad-input` / `bad-owner` / `owner-mismatch` /
 * `lock-parse-error` / `lock-read-failed` / `lock-write-failed` / `lock-verify-failed` / `lock-dir-not-directory`
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { isWorkBaselineTarget } from './gates.js'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 锁文件 schema 版本（**锁文档私有**；⛔ 与 state.schemaVersion 无关，⛔ 不 bump state）。 */
export const WRITE_LOCK_SCHEMA_VERSION = 1

/** 锁文件相对工作区路径（⛔ 不进 state；⛔ 与 `_tmp/test-run-lock.json` 混用）。 */
export const WRITE_LOCK_REL = join('_tmp', 'write-lock.json')

/** 默认 TTL：1h（文件互斥跨度长于全量测试的 15min；ring-plan §W3）。 */
export const DEFAULT_TTL_MS = 3_600_000

/** TTL 上限：24h（防止一行锁长期占住产品文件）。 */
export const MAX_TTL_MS = 86_400_000

/** 结果码。 */
export const WRITE_LOCK_CODES = Object.freeze({
  OK: 'write-lock-ok',
  CONFLICT: 'write-lock-conflict',
  BAD_INPUT: 'bad-input',
  BAD_OWNER: 'bad-owner',
  OWNER_MISMATCH: 'owner-mismatch',
  PARSE_ERROR: 'lock-parse-error',
  READ_FAILED: 'lock-read-failed',
  WRITE_FAILED: 'lock-write-failed',
  VERIFY_FAILED: 'lock-verify-failed',
  DIR_NOT_DIRECTORY: 'lock-dir-not-directory',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asText = (value) => (typeof value === 'string' ? value : '')

// ---------------------------------------------------------------------------
// 纯函数：路径归一 / 白名单
// ---------------------------------------------------------------------------

/** 与 `gates.js#normalizeBaselinePathText` 同口径：统一 `/`、去 `./` 前缀、trim。 */
function normalizeLockPathText(value) {
  return asText(value).trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/**
 * 路径归一键（⚠ 与 `gates.js#workBaselinePathKey` **同口径**；该函数未导出，故同式实现，
 * 判据单一来源仍是 `gates.js`——本模块 ⛔ 自造第二套路径规则，只按同一式换算）。
 * @param {unknown} value
 * @returns {string} 归一键（Win 大小写不敏感）；空输入 ⇒ ''
 */
export function pathKeyOf(value) {
  const text = normalizeLockPathText(value)
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * 是否「需要写锁的目标文件」：**直接复用** `gates.js#isWorkBaselineTarget`（⛔ 新造第二套白名单）。
 * 纯机制路径（`.superagent/tmp/**`、`state.json`、`_tmp/**` 等）天然不命中 ⇒ ⛔ 要求持锁（授权 §二-5）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isLockTarget(value) {
  return isWorkBaselineTarget(value)
}

// ---------------------------------------------------------------------------
// 纯函数：锁文档 / 冲突判定
// ---------------------------------------------------------------------------

/** 空锁文档（⛔ 共享同一对象：每次新建，避免调用方互踩）。 */
export function emptyLockDoc() {
  return { schemaVersion: WRITE_LOCK_SCHEMA_VERSION, holders: [], updatedAt: null }
}

/**
 * 文档形状宽松归一（可解析但形状不对 ⇒ 按空 holders 处理；⛔ 抛）。
 * @param {unknown} raw
 * @returns {{schemaVersion:number, holders:object[], updatedAt:string|null}}
 */
export function normalizeLockDoc(raw) {
  const doc = emptyLockDoc()
  if (!isObject(raw)) return doc
  const version = Number(raw.schemaVersion)
  doc.schemaVersion = Number.isFinite(version) ? version : WRITE_LOCK_SCHEMA_VERSION
  doc.holders = Array.isArray(raw.holders) ? raw.holders.filter(isObject) : []
  doc.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null
  return doc
}

/**
 * TTL 判活：`expiresAt > nowMs`（照抄 `tools/test-run-lock.mjs#isFresh` 口径）。
 * @param {unknown} holder
 * @param {number} nowMs
 * @returns {boolean}
 */
export function isFresh(holder, nowMs) {
  if (!isObject(holder)) return false
  const expiresAt = Number(holder.expiresAt)
  if (!Number.isFinite(expiresAt)) return false
  const now = Number(nowMs)
  return Number.isFinite(now) && expiresAt > now
}

/** holder 的归一文件键集（同 owner 重入判定用）。 */
function holderKeysOf(holder) {
  const files = Array.isArray(holder.files) ? holder.files : []
  return files.map((f) => pathKeyOf(f)).filter((k) => k !== '')
}

/**
 * 剔除过期 holder（**TTL 过期自动清理**的核心；⛔ 原地改入参）。
 * @param {unknown} doc
 * @param {number} nowMs
 * @returns {{doc:object, pruned:object[]}}
 */
export function pruneExpired(doc, nowMs) {
  const base = normalizeLockDoc(doc)
  const kept = []
  const pruned = []
  for (const holder of base.holders) {
    if (isFresh(holder, nowMs)) kept.push(holder)
    else pruned.push(holder)
  }
  return { doc: { ...base, holders: kept }, pruned }
}

/**
 * 冲突判定：`wanted` 与**其它 owner** 的活跃 holder 文件交集；**同 owner 自己的文件不算冲突**（重入）。
 * 部分冲突 ⇒ 返回全部冲突项（由上层整体拒绝，⛔ 部分获取）。
 * @param {unknown} doc 已 prune 的文档（或任意文档，本函数内部再过滤一次活跃性）
 * @param {string[]} wantedFiles
 * @param {string} owner
 * @param {number} nowMs
 * @param {{selfOwnerKeys?:string[]}} [input] `selfOwnerKeys`（C6）：这些 owner 与本 owner **同侧** ⇒ 不算冲突
 * @returns {Array<{file:string, owner:string, chainId:string|null, ticketId:string|null, expiresAt:number|null}>}
 */
export function computeConflicts(doc, wantedFiles, owner, nowMs, input = {}) {
  const base = normalizeLockDoc(doc)
  const me = asText(owner).trim()
  const wantedKeys = []
  const wantedLabels = []
  for (const file of Array.isArray(wantedFiles) ? wantedFiles : []) {
    const key = pathKeyOf(file)
    if (key === '' || wantedKeys.includes(key)) continue
    wantedKeys.push(key)
    wantedLabels.push(asText(file).trim())
  }
  const conflicts = []
  // C6（T-20261204-591）：可选的「自己人」键集（`selfOwnerKeys`）——同一方持有的**多把**锁不算冲突。
  // 单一使用点 = `tools/write-lock.mjs`：restore 的 owner 是 `revert-restore-<face>`（没有票号），
  // 传 `['revert-restore-secretary','revert-restore-manager']` ⇒ 秘书面可以接管**自己**上次崩掉留的锁
  // （⛔ 越过别人；缺省不传 ⇒ 语义逐字不变）。
  const selfKeys = new Set((Array.isArray(input?.selfOwnerKeys) ? input.selfOwnerKeys : []).map((key) => asText(key).trim()).filter((key) => key !== ''))
  for (const holder of base.holders) {
    if (!isFresh(holder, nowMs)) continue
    const holderOwner = asText(holder.owner)
    if (holderOwner === me) continue // 同 owner 重入：⛔ 自己撞自己
    if (selfKeys.has(holderOwner) && selfKeys.has(me)) continue // 自己人（同键集）⇒ 不算冲突
    const heldKeys = holderKeysOf(holder)
    const heldFiles = Array.isArray(holder.files) ? holder.files : []
    for (let i = 0; i < wantedKeys.length; i += 1) {
      const at = heldKeys.indexOf(wantedKeys[i])
      if (at < 0) continue
      conflicts.push({
        file: wantedLabels[i],
        heldAs: asText(heldFiles[at]).trim(),
        owner: holderOwner,
        chainId: typeof holder.chainId === 'string' ? holder.chainId : null,
        ticketId: typeof holder.ticketId === 'string' ? holder.ticketId : null,
        expiresAt: Number.isFinite(Number(holder.expiresAt)) ? Number(holder.expiresAt) : null,
      })
      break // 同一 holder 对同一文件只记一条
    }
  }
  return conflicts
}

/** 归一化声明文件清单（trim / 去空 / 去重，保持声明顺序）。 */
export function normalizeWantedFiles(files) {
  const out = []
  const keys = []
  for (const file of Array.isArray(files) ? files : []) {
    const text = asText(file).trim()
    if (text === '') continue
    const key = pathKeyOf(text)
    if (keys.includes(key)) continue
    keys.push(key)
    out.push(text)
  }
  return out
}

/** 校验 acquire 入参（纯函数）：返回 `{ok:true, input}` 或 `{ok:false, code, message}`。 */
export function validateAcquireInput(input) {
  const i = isObject(input) ? input : {}
  const owner = asText(i.owner).trim()
  if (owner === '') return { ok: false, code: WRITE_LOCK_CODES.BAD_OWNER, message: 'acquire 需要非空 owner' }
  if (asText(i.owner) !== owner) return { ok: true, input: { ...i, owner } }
  return { ok: true, input: i }
}

/**
 * 纯函数：在文档上应用一次 acquire（⛔ I/O、⛔ 抛）。
 *
 * 顺序：prune 过期 → 冲突判定（**部分冲突 ⇒ 整体拒绝**）→ 追加/合并 holder 行。
 * 同 owner 再次 acquire：**合并**文件到既有行（并刷新 `expiresAt`；`ttlMs` 以最新声明为准），⛔ 产生重复行。
 *
 * @param {unknown} doc
 * @param {{files:string[], owner:string, ticketId?:string, chainId?:string, note?:string, ttlMs?:number, pid?:number}} input
 * @param {number} nowMs
 * @returns {{ok:true, code:string, doc:object, holder:object, pruned:object[], merged:boolean}
 *          | {ok:false, code:string, message:string, conflicts?:object[], pruned?:object[]}}
 */
export function applyAcquire(doc, input, nowMs) {
  const valid = validateAcquireInput(input)
  if (valid.ok !== true) return { ok: false, code: valid.code, message: valid.message }
  const i = valid.input
  const files = normalizeWantedFiles(i.files)
  if (files.length === 0) return { ok: false, code: WRITE_LOCK_CODES.BAD_INPUT, message: 'acquire 需要至少一个非空 files[]' }
  const ttlRaw = Number(i.ttlMs)
  const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(Math.floor(ttlRaw), MAX_TTL_MS) : DEFAULT_TTL_MS
  const now = Number(nowMs)
  const prunedResult = pruneExpired(doc, now)
  const conflicts = computeConflicts(prunedResult.doc, files, i.owner, now, { selfOwnerKeys: i.selfOwnerKeys })
  if (conflicts.length > 0) {
    // 部分冲突 ⇒ 整体拒绝：⛔ 不返回「拿到没冲突的那几个」。
    return { ok: false, code: WRITE_LOCK_CODES.CONFLICT, message: `文件写锁冲突：${conflicts.map((c) => `${c.file} ← ${c.owner}`).join('；')}`, conflicts, pruned: prunedResult.pruned }
  }
  const me = asText(i.owner).trim()
  const holders = prunedResult.doc.holders.slice()
  const existingAt = holders.findIndex((h) => asText(h.owner) === me)
  const meta = {
    owner: me,
    ticketId: asText(i.ticketId),
    chainId: asText(i.chainId),
    note: asText(i.note),
    ttlMs,
    expiresAt: now + ttlMs,
    pid: Number.isFinite(Number(i.pid)) ? Number(i.pid) : process.pid,
  }
  let holder
  const merged = existingAt >= 0
  if (merged) {
    const prev = holders[existingAt]
    // W2 补强：合并按 `pathKeyOf` 去重（`PLUGIN/HOST/BOARD.JS` 与 `plugin/host/board.js` 是同一文件，
    // ⛔ 在 holder 行里留两条——否则 release 按 key 摘时会只摘一条、留一条假锁）。
    const mergedFiles = normalizeWantedFiles([...(Array.isArray(prev.files) ? prev.files : []), ...files])
    holder = {
      ...prev,
      files: mergedFiles,
      ...(meta.ticketId !== '' ? { ticketId: meta.ticketId } : {}),
      ...(meta.chainId !== '' ? { chainId: meta.chainId } : {}),
      ...(meta.note !== '' ? { note: meta.note } : {}),
      ttlMs,
      expiresAt: meta.expiresAt,
      pid: meta.pid,
      updatedAt: new Date(now).toISOString(),
    }
    holders[existingAt] = holder
  } else {
    holder = {
      files,
      owner: me,
      ...(meta.ticketId !== '' ? { ticketId: meta.ticketId } : {}),
      ...(meta.chainId !== '' ? { chainId: meta.chainId } : {}),
      ...(meta.note !== '' ? { note: meta.note } : {}),
      ttlMs,
      createdAt: new Date(now).toISOString(),
      expiresAt: meta.expiresAt,
      pid: meta.pid,
    }
    holders.push(holder)
  }
  return {
    ok: true,
    code: WRITE_LOCK_CODES.OK,
    doc: { schemaVersion: WRITE_LOCK_SCHEMA_VERSION, holders, updatedAt: new Date(now).toISOString() },
    holder,
    pruned: prunedResult.pruned,
    merged,
  }
}

/**
 * 纯函数：释放（**owner 必须匹配**，⛔ 删别人的锁）。
 * `files` 传入 ⇒ 只摘这些文件；摘空则该行删除。`all === true` ⇒ 删除该 owner 全部行。
 * `exceptFiles` 传入 ⇒ 这些文件**留着**（只摘其余；S07 / R3c：让 `_tmp/` 机制锁目标不被业务 release 顺手放掉）。
 * @param {unknown} doc
 * @param {{owner:string, files?:string[], all?:boolean}} input
 * @returns {{ok:true, code:string, doc:object, released:string[], removedRows:number}
 *          | {ok:false, code:string, message:string}}
 */
export function applyRelease(doc, input) {
  const i = isObject(input) ? input : {}
  const owner = asText(i.owner).trim()
  if (owner === '') return { ok: false, code: WRITE_LOCK_CODES.BAD_OWNER, message: 'release 需要非空 owner' }
  const base = normalizeLockDoc(doc)
  // C6：可选的「自己人」键集（`selfOwnerKeys`；同 `computeConflicts` 的入参）。命中时本 owner 视为
  // **该键集里的任意 holder**：`revert-restore-secretary` 可以放掉 `revert-restore-manager` 留的残锁
  // （同一事务面崩掉的两种情形）。缺省不传 ⇒ 语义逐字不变（只放 `owner` 自己的行）。
  const selfKeys = new Set((Array.isArray(i.selfOwnerKeys) ? i.selfOwnerKeys : []).map((key) => asText(key).trim()).filter((key) => key !== ''))
  const matchesOwner = (holderOwner) => (asText(holderOwner) === owner
    || (selfKeys.has(owner) && selfKeys.has(asText(holderOwner))))
  const mine = base.holders.filter((h) => matchesOwner(h.owner))
  if (mine.length === 0) {
    // 锁不在我手上 ⇒ 结构化失败（上层分 exit 4）；⛔ 静默成功。
    return { ok: false, code: WRITE_LOCK_CODES.OWNER_MISMATCH, message: `owner=${owner} 未持有任何写锁` }
  }
  const released = []
  const removedRows = []
  const keepRows = []
  const wanted = normalizeWantedFiles(i.files)
  const wantedKeys = wanted.map((f) => pathKeyOf(f))
  // `exceptFiles`：匹配了也**不摘**（⛔ 把 `_tmp/` 机制锁目标当成业务锁释放）。
  const exceptKeys = normalizeWantedFiles(i.exceptFiles).map((f) => pathKeyOf(f))
  for (const holder of base.holders) {
    if (!matchesOwner(holder.owner)) {
      keepRows.push(holder)
      continue
    }
    if (i.all === true || wanted.length === 0) {
      // `exceptFiles` + `all:true` ⇒ 留一条只剩 except 文件的残行（⛔ 放掉 `_tmp/` 机制锁目标）。
      const allFiles = Array.isArray(holder.files) ? holder.files : []
      const keptExcept = allFiles.filter((file) => exceptKeys.includes(pathKeyOf(file)))
      const releasable = allFiles.filter((file) => !exceptKeys.includes(pathKeyOf(file)))
      if (keptExcept.length > 0) {
        keepRows.push({ ...holder, files: keptExcept, updatedAt: new Date(Number(i.nowMs) || Date.now()).toISOString() })
      } else {
        removedRows.push(holder)
      }
      released.push(...releasable)
      continue
    }
    const files = Array.isArray(holder.files) ? holder.files : []
    const kept = []
    for (const file of files) {
      // `exceptFiles`（S07 / R3c）：命中的文件原样留在本行（⛔ 释放 `_tmp/` 机制锁目标）。
      if (exceptKeys.includes(pathKeyOf(file))) kept.push(file)
      else if (wantedKeys.includes(pathKeyOf(file))) released.push(file)
      else kept.push(file)
    }
    if (kept.length === 0) {
      removedRows.push(holder)
    } else {
      keepRows.push({ ...holder, files: kept, updatedAt: new Date(Number(i.nowMs) || Date.now()).toISOString() })
    }
  }
  if (released.length === 0) {
    return { ok: false, code: WRITE_LOCK_CODES.BAD_INPUT, message: `owner=${owner} 未持有声明文件中的任何一个：${wanted.join(',')}` }
  }
  return {
    ok: true,
    code: WRITE_LOCK_CODES.OK,
    doc: {
      schemaVersion: WRITE_LOCK_SCHEMA_VERSION,
      holders: keepRows,
      updatedAt: new Date(Number(i.nowMs) || Date.now()).toISOString(),
    },
    released,
    removedRows: removedRows.length,
  }
}

/**
 * 纯函数：续期（owner 必须匹配；`files` 传入 ⇒ 只续含这些文件的那些行）。
 * @param {unknown} doc
 * @param {{owner:string, ttlMs?:number, files?:string[]}} input
 * @param {number} nowMs
 * @returns {{ok:true, code:string, doc:object, renewed:object[]}|{ok:false, code:string, message:string}}
 */
export function applyRenew(doc, input, nowMs) {
  const i = isObject(input) ? input : {}
  const owner = asText(i.owner).trim()
  if (owner === '') return { ok: false, code: WRITE_LOCK_CODES.BAD_OWNER, message: 'renew 需要非空 owner' }
  const now = Number(nowMs)
  const ttlRaw = Number(i.ttlMs)
  const ttlMs = Number.isFinite(ttlRaw) && ttlRaw > 0 ? Math.min(Math.floor(ttlRaw), MAX_TTL_MS) : DEFAULT_TTL_MS
  const base = normalizeLockDoc(doc)
  // C6：`selfOwnerKeys` 同 `applyRelease`（renew 自己人那一侧的残锁）；缺省不传 ⇒ 语义逐字不变。
  const selfKeys = new Set((Array.isArray(i.selfOwnerKeys) ? i.selfOwnerKeys : []).map((key) => asText(key).trim()).filter((key) => key !== ''))
  const matchesOwner = (holderOwner) => (asText(holderOwner) === owner
    || (selfKeys.has(owner) && selfKeys.has(asText(holderOwner))))
  const mine = base.holders.filter((h) => matchesOwner(h.owner))
  if (mine.length === 0) return { ok: false, code: WRITE_LOCK_CODES.OWNER_MISMATCH, message: `owner=${owner} 未持有任何写锁` }
  const wanted = normalizeWantedFiles(i.files)
  const wantedKeys = wanted.map((f) => pathKeyOf(f))
  const renewed = []
  const holders = base.holders.map((holder) => {
    if (!matchesOwner(holder.owner)) return holder
    if (wantedKeys.length > 0) {
      const keys = holderKeysOf(holder)
      if (!wantedKeys.some((k) => keys.includes(k))) return holder
    }
    const next = { ...holder, ttlMs, expiresAt: now + ttlMs, updatedAt: new Date(now).toISOString() }
    renewed.push(next)
    return next
  })
  if (renewed.length === 0) {
    return { ok: false, code: WRITE_LOCK_CODES.BAD_INPUT, message: `owner=${owner} 的行不含声明文件：${wanted.join(',')}` }
  }
  return {
    ok: true,
    code: WRITE_LOCK_CODES.OK,
    doc: { schemaVersion: WRITE_LOCK_SCHEMA_VERSION, holders, updatedAt: new Date(now).toISOString() },
    renewed,
  }
}

/**
 * 只读查询：给定文件现在被谁持锁（活跃行）。
 * @returns {Array<{file:string, heldAs:string, owner:string, chainId:string|null, ticketId:string|null, expiresAt:number|null}>}
 */
export function queryHolders(doc, files, nowMs) {
  const base = normalizeLockDoc(doc)
  const wanted = normalizeWantedFiles(files)
  const out = []
  for (const holder of base.holders) {
    if (!isFresh(holder, nowMs)) continue
    const keys = holderKeysOf(holder)
    const heldFiles = Array.isArray(holder.files) ? holder.files : []
    for (const file of wanted.length > 0 ? wanted : []) {
      const at = keys.indexOf(pathKeyOf(file))
      if (at < 0) continue
      out.push({
        file,
        heldAs: asText(heldFiles[at]).trim(),
        owner: asText(holder.owner),
        chainId: typeof holder.chainId === 'string' ? holder.chainId : null,
        ticketId: typeof holder.ticketId === 'string' ? holder.ticketId : null,
        expiresAt: Number.isFinite(Number(holder.expiresAt)) ? Number(holder.expiresAt) : null,
      })
    }
  }
  return out
}

/** 活跃 holder 清单（`nowMs` 之后过期的不算；⛔ 原地改入参）。 */
export function activeHolders(doc, nowMs) {
  const base = normalizeLockDoc(doc)
  return base.holders.filter((h) => isFresh(h, nowMs))
}

/**
 * 终态释放的 owner 键集（S07 / R3c）：`{ticketId, worker-<ticketId>}` —— **与闸 2「自己人」判据同口径**
 * （`audit-pure.js:721-724`）。空票号 ⇒ `[]`（⛔ 用空键匹配任何人）。
 * @param {unknown} ticketId
 * @returns {string[]}
 */
export function selfOwnerKeysOf(ticketId) {
  const id = asText(ticketId).trim()
  if (id === '') return []
  return id === `worker-${id}` ? [id] : [id, `worker-${id}`]
}

/**
 * 只读预检：该票（或其 `worker-<票号>` 写法）在本工作区是否**还持有活跃写锁** —— 终态 release 的锚。
 *
 * 为什么需要它（S07 / R3c G2）：`report` 的 `files[]` 是**可选**字段，∅ 时按文件 release 会走
 * 「未持有声明文件」失败分支、一个锁也放不掉 ⇒ 锁只能等 TTL。本函数用 owner（票号）而非文件锚定，
 * 让「本票不再有活锁」成为可判的终态条件。**只读**：⛔ 写盘、⛔ 改锁文件、⛔ 抛。
 *
 * ⚠ `_tmp/` 下的锁**不算**（S07 / R3c：`_tmp/write-lock.json` 是锁表自身、`_tmp/test-run-lock.json` 是
 * 全量测试机制锁 —— 写它们会与机制锁互锁）。G4（守卫层 `isLockTarget` 仍判真）属遗留项，本函数绕开。
 * @param {unknown} doc
 * @param {unknown} ticketId
 * @param {number} nowMs
 * @returns {string[]} 本票持有的活跃、且非 `_tmp/` 的文件（归一键去重前的原文；空 ⇒ 无可释放）
 */
export function heldFilesOfTicket(doc, ticketId, nowMs) {
  const owners = selfOwnerKeysOf(ticketId)
  if (owners.length === 0) return []
  const base = normalizeLockDoc(doc)
  const out = []
  const seen = new Set()
  for (const holder of base.holders) {
    if (!owners.includes(asText(holder.owner).trim())) continue
    if (!isFresh(holder, nowMs)) continue
    const files = Array.isArray(holder.files) ? holder.files : []
    for (const file of files) {
      const text = asText(file).trim()
      if (text === '') continue
      if (isInternalTmpRel(text)) continue
      const key = pathKeyOf(text)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(text)
    }
  }
  return out
}

/** 工作区相对路径归一（`\`→`/`、去 `./`），用于判定「是否落在 `_tmp/`」。 */
function internalTmpRelText(value) {
  return asText(value).trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

/** 是否 `_tmp/` 下（绝对或相对；`_tmp/write-lock.json` 自身也算）。⛔ 判 `.superagent/tmp/`（那是另一套白名单）。 */
function isInternalTmpRel(value) {
  const text = internalTmpRelText(value)
  if (text === '') return false
  if (/^_tmp\//i.test(text)) return true
  return /[/\\]_tmp\//i.test(text)
}

// ---------------------------------------------------------------------------
// IO：读 / 原子写（唯一临时名 → rename → 回读校验）
// ---------------------------------------------------------------------------

/** 锁文件绝对路径。 */
export function lockPathOf(workspace) {
  return join(resolve(workspace), WRITE_LOCK_REL)
}

/**
 * 读锁文档（⛔ 抛）。
 * @returns {{exists:boolean, doc:object, raw:string|null, parseError?:string, readError?:string}}
 */
export function readLockDoc(workspace, fs = { readFileSync, existsSync }) {
  const path = lockPathOf(workspace)
  if (!fs.existsSync(path)) return { exists: false, doc: emptyLockDoc(), raw: null }
  let raw
  try {
    raw = fs.readFileSync(path, 'utf8')
  } catch (error) {
    return { exists: true, doc: emptyLockDoc(), raw: null, readError: `读取失败：${error instanceof Error ? error.message : String(error)}` }
  }
  let parsed
  try {
    parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
  } catch (error) {
    return { exists: true, doc: emptyLockDoc(), raw: String(raw), parseError: `解析失败：${error instanceof Error ? error.message : String(error)}` }
  }
  return { exists: true, doc: normalizeLockDoc(parsed), raw: String(raw) }
}

/** 文档内容签名（回读校验用；与写出内容逐字节比较）。 */
function serializeLockDoc(doc) {
  return `${JSON.stringify(doc, null, 2)}\n`
}

/**
 * 原子写锁文档（**唯一临时名** `<lock>.tmp-<pid>-<random8>` → `renameSync` → **回读校验**；
 * 形状照抄 `tools/test-run-lock.mjs` 的 HOST-10 三段式 ①②③）。
 * 临时件在 `renameSync`/`writeFileSync` 抛错时**尽力清理**（⛔ 在 `_tmp` 留垃圾）。
 * @returns {{ok:true, path:string, bytes:number}|{ok:false, code:string, message:string}}
 */
export function writeLockDocAtomic(workspace, doc, fs = { writeFileSync, renameSync, readFileSync, existsSync, statSync, mkdirSync, rmSync }) {
  const path = lockPathOf(workspace)
  const dir = dirname(path)
  const body = serializeLockDoc(doc)
  let tmp = null
  let renamed = false
  try {
    // 硬前置①：`_tmp` 必须是可写目录；是文件 ⇒ 结构化失败（照抄 lock-dir-not-directory）。
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory() === false) {
      return { ok: false, code: WRITE_LOCK_CODES.DIR_NOT_DIRECTORY, message: `锁目录 ${dir} 已存在但不是目录 ⇒ 无法写锁` }
    }
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    // 硬前置②：唯一临时名 + 原子 rename（⛔ 固定临时名，避免并发互踩）。
    tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    fs.writeFileSync(tmp, body, 'utf8')
    fs.renameSync(tmp, path)
    renamed = true
    // 硬前置③：回读校验（写成功但内容不符 = 不可信 ⇒ 失败）。
    let back
    try {
      back = fs.readFileSync(path, 'utf8')
    } catch (error) {
      return { ok: false, code: WRITE_LOCK_CODES.VERIFY_FAILED, message: `回读失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (String(back) !== body) {
      return { ok: false, code: WRITE_LOCK_CODES.VERIFY_FAILED, message: '锁回读校验失败：内容与写入不一致' }
    }
    return { ok: true, path, bytes: Buffer.byteLength(body, 'utf8') }
  } catch (error) {
    if (renamed === false && tmp !== null && typeof fs.rmSync === 'function') {
      // 失败路径尽力清理唯一临时件（⛔ 在 `_tmp` 留垃圾）；清理本身失败不影响主错误码。
      try {
        fs.rmSync(tmp, { force: true })
      } catch {
        /* 忽略：临时件清理是尽力而为 */
      }
    }
    return { ok: false, code: WRITE_LOCK_CODES.WRITE_FAILED, message: `写锁失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

// ---------------------------------------------------------------------------
// IO：acquire / release / renew / status / list
// ---------------------------------------------------------------------------

/**
 * 坏锁备份路径：`<workspace>/_tmp/write-lock.corrupt-<ISO时间戳>.json`
 * （时间戳中 `[:.]` 换成 `-`：Windows 文件名不许 `:`）。
 * @param {string} workspace
 * @param {number} nowMs
 * @returns {string}
 */
export function corruptBackupPathOf(workspace, nowMs = Date.now()) {
  const stamp = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()).toISOString().replace(/[:.]/g, '-')
  return join(resolve(workspace), '_tmp', `write-lock.corrupt-${stamp}.json`)
}

/**
 * 坏锁恢复指引（OP-1）：把**原字节**复制到备份文件，回传 `backupPath` 供 message 使用。
 * **⛔ 删原文件、⛔ 自动重建**——保持 fail-closed：要不要删由人确认后手动做。
 * 备份自身失败（`_tmp` 不可写等）⇒ 回传 `null`，message 退化为不含备份路径的旧口径（⛔ 抛）。
 * @returns {string|null} 备份文件绝对路径；失败 ⇒ null
 */
function backupCorruptLock(workspace, nowMs) {
  const lockPath = lockPathOf(workspace)
  const backupPath = corruptBackupPathOf(workspace, nowMs)
  try {
    const raw = readFileSync(lockPath)
    mkdirSync(dirname(backupPath), { recursive: true })
    writeFileSync(backupPath, raw)
    return backupPath
  } catch {
    return null
  }
}

/**
 * 读文档并对解析错误做 fail-closed（⛔ 覆盖坏文件，否则会吞掉别人的锁）。
 * 解析失败时按 OP-1 先**备份原字节**再回 fail-closed（⛔ 删原文件、⛔ 自动重建）。
 */
function readForWrite(workspace, nowMs = Date.now()) {
  const current = readLockDoc(workspace)
  if (current.parseError !== undefined) {
    const lockPath = lockPathOf(workspace)
    const backupPath = backupCorruptLock(workspace, nowMs)
    const message =
      backupPath === null
        ? `锁文件损坏（${current.parseError}）⇒ fail-closed（备份失败）；请确认无人持锁后删除 ${lockPath} 再重试`
        : `锁文件损坏（${current.parseError}）⇒ 已备份到 ${backupPath}；请确认无人持锁后删除 ${lockPath} 再重试`
    return { ok: false, code: WRITE_LOCK_CODES.PARSE_ERROR, message, backupPath }
  }
  if (current.readError !== undefined) {
    return { ok: false, code: WRITE_LOCK_CODES.READ_FAILED, message: current.readError }
  }
  return current
}

/**
 * 取得写锁（多文件一次声明；冲突 ⇒ fail-closed 返回冲突清单，⛔ 自动抢锁）。
 * TTL 过期行就地清理，清理过的行在 `pruned[]` 中原样回传（供上层记 trace / 告警）。
 *
 * **可观测契约（W2 补强）**：
 * - `pruned[]` 在**所有**返回路径上都在（含失败/冲突/写失败），调用方不必判 `ok` 就能记 trace；
 * - `holder` 只在 `ok:true` 时给；**冲突失败路径 ⛔ 回落 `holder`**（⛔ 让「拿到了一半」看起来像成功）；
 * - `written` 显式标注本次是否落盘（冲突 ⇒ false，⛔ 用「文件存在」推断）。
 * @param {string} workspace
 * @param {{files:string[], owner:string, ticketId?:string, chainId?:string, note?:string, ttlMs?:number, pid?:number, nowMs?:number}} input
 * @param {{nowMs?:number}} [opts]
 * @returns {{ok:true, code:string, acquired:string[], holder:object, pruned:object[], merged:boolean, written:boolean, path:string, bytes:number}
 *          | {ok:false, code:string, message:string, conflicts?:object[], pruned:object[], written:false, path?:string}}
 */
export function acquire(workspace, input, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const current = readForWrite(workspace, nowMs)
  // 读失败也带 pruned:[]（形状统一，⛔ 让调用方判 undefined）。
  if (current.ok === false) return { ...current, pruned: [], written: false }
  const applied = applyAcquire(current.doc, input, nowMs)
  if (applied.ok !== true) {
    return {
      ...applied,
      // ⚠ 冲突前已清理的过期行**必须回传**：授权 §三-1「构造过期锁 ⇒ acquire 成功并记 trace」的前提是
      // 上层能看见「这次清理了什么」；若此处丢弃，acquire 因别的文件冲突而失败时 trace 就断了。
      pruned: Array.isArray(applied.pruned) ? applied.pruned : [],
      written: false,
      path: lockPathOf(workspace),
    }
  }
  const written = writeLockDocAtomic(workspace, applied.doc)
  if (written.ok !== true) return { ...written, pruned: applied.pruned, written: false, path: lockPathOf(workspace) }
  return {
    ok: true,
    code: WRITE_LOCK_CODES.OK,
    acquired: Array.isArray(applied.holder.files) ? applied.holder.files.slice() : [],
    holder: applied.holder,
    pruned: applied.pruned,
    merged: applied.merged,
    written: true,
    path: written.path,
    bytes: written.bytes,
  }
}

/**
 * 释放写锁（owner 必须匹配；`files` 只摘部分；`all` 删该 owner 全部行）。
 * 摘空后锁文档无 holder ⇒ 删掉锁文件（避免 `_tmp` 留空壳）。
 * @returns {{ok:true, code:string, released:string[], removedRows:number, pathDeleted:boolean}|{ok:false, code:string, message:string}}
 */
export function release(workspace, input, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const current = readForWrite(workspace, nowMs)
  if (current.ok === false) return current
  const applied = applyRelease(current.doc, { ...(isObject(input) ? input : {}), nowMs })
  if (applied.ok !== true) return applied
  const path = lockPathOf(workspace)
  if (applied.doc.holders.length === 0) {
    try {
      rmSync(path, { force: true })
      if (existsSync(path)) return { ok: false, code: WRITE_LOCK_CODES.WRITE_FAILED, message: '删除锁文件后仍存在' }
      return { ok: true, code: WRITE_LOCK_CODES.OK, released: applied.released, removedRows: applied.removedRows, pathDeleted: true }
    } catch (error) {
      return { ok: false, code: WRITE_LOCK_CODES.WRITE_FAILED, message: `删锁失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }
  const written = writeLockDocAtomic(workspace, applied.doc)
  if (written.ok !== true) return written
  return { ok: true, code: WRITE_LOCK_CODES.OK, released: applied.released, removedRows: applied.removedRows, pathDeleted: false }
}

/**
 * **终态release**（S07 / R3c G2）：释放该票**所有**活跃写锁（owner 键集 = 闸 2「自己人」口径）。
 *
 * 与 `release()` 的差别（为什么不能只复用 `release`）：
 * - `files[]` 可省 —— `report.files[]` 是可选字段，∅ 时按文件 release 必走「未持有声明文件」失败分支
 *   ⇒ 一个锁也放不掉（R3c 实测根因）；
 * - **只读预检**：无自有活跃锁 ⇒ **不写盘**（`written:false`），坏锁/不可读 ⇒ 直接返回、**不修坏文件**；
 * - ⛔ 删别人的锁：`applyRelease(all:true)` 的 owner 匹配是纯函数既有判据（`write-lock.js:318`）；
 * - `_tmp/` 下的锁不算本票持有（见 `heldFilesOfTicket`）⇒ ⛔ 与机制锁互锁（G4 遗留项的绕行）。
 *
 * **幂等**：重复调用第二次起 `ok:true` + `noop:true`（⛔ 抛、⛔ 失败）。**fail-soft**：不抛（调用方只记 trace）。
 * @param {string} workspace
 * @param {{ticketId?:string}} input
 * @param {{nowMs?:number}} [opts]
 * @returns {{ok:true, code:string, noop:boolean, released:string[], removedRows:number, pathDeleted:boolean, owners:string[]}
 *          | {ok:false, code:string, message:string, pruned:object[], written:false}}
 */
export function releaseTicketLocks(workspace, input, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const owners = selfOwnerKeysOf(isObject(input) ? input.ticketId : '')
  if (owners.length === 0) {
    return { ok: true, code: WRITE_LOCK_CODES.OK, noop: true, released: [], removedRows: 0, pathDeleted: false, owners }
  }
  // ① 只读预检：⛔ 无自有活跃锁就不写盘（坏锁/不可读 ⇒ 这里已 fail-soft 返回，原文件一字不动）。
  const current = readLockDoc(workspace)
  if (current.parseError !== undefined || current.readError !== undefined) {
    return {
      ok: false,
      code: current.parseError !== undefined ? WRITE_LOCK_CODES.PARSE_ERROR : WRITE_LOCK_CODES.READ_FAILED,
      message: String(current.parseError ?? current.readError ?? ''),
      pruned: [],
      written: false,
    }
  }
  const mine = heldFilesOfTicket(current.doc, isObject(input) ? input.ticketId : '', nowMs)
  const mineOwners = new Set(
    current.doc.holders
      .filter((h) => owners.includes(asText(h.owner).trim()) && isFresh(h, nowMs))
      .map((h) => asText(h.owner).trim()),
  )
  if (mine.length === 0 || mineOwners.size === 0) {
    return { ok: true, code: WRITE_LOCK_CODES.OK, noop: true, released: [], removedRows: 0, pathDeleted: false, owners }
  }
  // ② 逐 owner 释放（`all:true` + `exceptFiles=_tmp/*` ⇒ 业务锁全放、机制锁目标不动）。
  let released = []
  let removedRows = 0
  let pathDeleted = false
  let lastError = null
  const heldInternal = current.doc.holders
    .filter((h) => owners.includes(asText(h.owner).trim()))
    .flatMap((h) => (Array.isArray(h.files) ? h.files : []).map((f) => asText(f).trim()))
    .filter((f) => f !== '' && isInternalTmpRel(f))
  for (const owner of mineOwners) {
    const result = release(workspace, { owner, all: true, ...(heldInternal.length > 0 ? { exceptFiles: heldInternal } : {}) }, { nowMs })
    if (result.ok !== true) {
      // `owner-mismatch`（别的路径已释放/被清）不算失败：本次 release 的目标已达成 ⇒ 幂等跳过。
      if (asText(result.code) !== WRITE_LOCK_CODES.OWNER_MISMATCH) lastError = result
      continue
    }
    released = released.concat(Array.isArray(result.released) ? result.released : [])
    removedRows += Number(result.removedRows) || 0
    pathDeleted = pathDeleted || result.pathDeleted === true
  }
  if (lastError !== null && released.length === 0) {
    return { ok: false, code: asText(lastError.code), message: asText(lastError.message), pruned: [], written: false }
  }
  return { ok: true, code: WRITE_LOCK_CODES.OK, noop: released.length === 0, released, removedRows, pathDeleted, owners }
}

/**
 * 续期（owner 必须匹配）。
 * @returns {{ok:true, code:string, renewed:object[]}|{ok:false, code:string, message:string}}
 */
export function renew(workspace, input, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const current = readForWrite(workspace, nowMs)
  if (current.ok === false) return current
  const applied = applyRenew(current.doc, input, nowMs)
  if (applied.ok !== true) return applied
  const written = writeLockDocAtomic(workspace, applied.doc)
  if (written.ok !== true) return written
  return { ok: true, code: WRITE_LOCK_CODES.OK, renewed: applied.renewed }
}

/**
 * 只读：给定文件当前持锁情况。
 * @returns {{ok:true, code:string, exists:boolean, nowMs:number, targets:object[], pruned:object[], parseError:string|null}}
 */
export function statusOf(workspace, files, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const current = readLockDoc(workspace)
  const prunedResult = pruneExpired(current.doc, nowMs)
  return {
    ok: true,
    code: WRITE_LOCK_CODES.OK,
    exists: current.exists,
    nowMs,
    targets: queryHolders(current.doc, files, nowMs),
    pruned: prunedResult.pruned,
    parseError: current.parseError ?? null,
  }
}

/**
 * 只读：全部活跃 holder（过期行回传在 `pruned[]`，⛔ 顺手写盘）。
 * @returns {{ok:true, code:string, exists:boolean, nowMs:number, holders:object[], pruned:object[], parseError:string|null}}
 */
export function listHolders(workspace, opts = {}) {
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now()
  const current = readLockDoc(workspace)
  const prunedResult = pruneExpired(current.doc, nowMs)
  return {
    ok: true,
    code: WRITE_LOCK_CODES.OK,
    exists: current.exists,
    nowMs,
    holders: activeHolders(current.doc, nowMs),
    pruned: prunedResult.pruned,
    parseError: current.parseError ?? null,
  }
}

// ---------------------------------------------------------------------------
// W5 ③（[按要求]）：写锁冲突 ⇒ **既有 watchdog 告警行**（⛔ 面板 / ⛔ 新事件 kind）
// 施工卡 `.superagent/tmp/filelock/w5-card-v2.md` §三（Q3 裁 A 后的新口径）。
// 用户原话（逐字）：「文件锁不需要面板可见。算是watchdog监控的一种，谁要改同一文件拒绝然后给警告就够了。」
//
// 先例（照抄，⛔ 自造第二套形状）：`longrun.js#buildLongrunPendingAlert`（告警行单一构造点）+
// `watchdog-runner.js#pushAlert`（外部告警落账单一入口：写 `state.watchdog.alerts` + `watchdog/alert` 事件）。
//
// set up: 本模块是 **leaf**（⛔ import 宿主/storage）⇒ 这里只造行 + 只写 leaf 允许的 `_tmp`/`.superagent/tmp`
// 明细文件；`state`/事件落盘由调用方注入依赖完成（`recordWriteLockConflictAlert` 的 deps）。
// ---------------------------------------------------------------------------

/** 告警行 kind（＝ `watchdog.js#ALERT_KIND.WRITE_LOCK_CONFLICT` 的字面值；⛔ 事件 kind）。 */
export const WRITE_LOCK_CONFLICT_ALERT_KIND = 'write-lock-conflict'

/** 冲突明细追加文件（相对工作区；授权范围 §一 W5 规则要求落 `.superagent/tmp/filelock/`）。 */
export const WRITE_LOCK_CONFLICT_LOG_REL = join('.superagent', 'tmp', 'filelock', 'conflicts.log')

/** message 里最多展开的冲突条数（其余折成「更多 N 个」；⛔ 超长）。 */
const CONFLICT_MESSAGE_MAX = 3

/** `at` 用 ISO 的合法毫秒 ⇒ ISO；否则 now（⛔ 抛）。 */
function isoOf(ms) {
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString()
}

/** 单条冲突的可读片段：`<file> 被 <owner> 持锁（链 .. / 票 .. / 至 ..）`。 */
function conflictTextOf(conflict) {
  const row = isObject(conflict) ? conflict : {}
  const file = asText(row.file).trim() || '?'
  const owner = asText(row.owner).trim()
  const parts = []
  if (asText(row.chainId).trim() !== '') parts.push(`链 ${asText(row.chainId).trim()}`)
  if (asText(row.ticketId).trim() !== '') parts.push(`票 ${asText(row.ticketId).trim()}`)
  if (Number.isFinite(row.expiresAt)) parts.push(`至 ${isoOf(row.expiresAt)}`)
  const who = owner === '' ? '（未登记 owner）' : owner
  return `${file} 被 ${who} 持锁${parts.length === 0 ? '' : `（${parts.join(' / ')}）`}`
}

/** conflicts 明细行（保持 {file, owner, chainId, ticketId, expiresAt} 形状，⛔ 加字段）。 */
function conflictRowsOf(conflicts) {
  return (Array.isArray(conflicts) ? conflicts : [])
    .filter(isObject)
    .map((row) => ({
      file: asText(row.file).trim(),
      owner: asText(row.owner).trim(),
      chainId: asText(row.chainId) === '' ? null : asText(row.chainId),
      ticketId: asText(row.ticketId) === '' ? null : asText(row.ticketId),
      expiresAt: Number.isFinite(row.expiresAt) ? Number(row.expiresAt) : null,
    }))
}

/**
 * 冲突文件 keys 的稳定取法：按 `pathKeyOf` **字典序**排序，首项作 `key` 后缀、全部冲突文件写进 `files`
 * （施工卡 §形态：「多文件冲突 ⇒ 一行，key 取排在前面/字典序第一个冲突文件的 key，files 列全部冲突文件」）。
 * @param {object[]} conflicts
 * @returns {{firstKey:string, files:string[]}}
 */
function conflictKeysOf(conflicts) {
  const keys = []
  const files = []
  const seen = new Set()
  for (const row of Array.isArray(conflicts) ? conflicts : []) {
    if (!isObject(row)) continue
    const key = pathKeyOf(row.file)
    if (key === '' || seen.has(key)) continue
    seen.add(key)
    keys.push(key)
    files.push(asText(row.file).trim())
  }
  const sorted = keys.slice().sort()
  return { firstKey: sorted.length === 0 ? '' : sorted[0], files }
}

/**
 * 写锁冲突 ⇒ **既有 watchdog 告警行**（`state.watchdog.alerts` 行的构造侧；纯函数、永不抛）。
 *
 * 形状（w5-card-v2 §三）：
 * ```
 * { kind:'write-lock-conflict', severity:'warning', key:'write-lock:<pathKey>',
 *   ticketId, chainId, ageMs:0, message, suggestAction, title, at }
 * ```
 * - `advisory` **不写字面 false**：`mergeWatchdogAlerts` 只在 `advisory === true` 时写该键
 *   （`watchdog-runner.js:1974`）⇒ 写 `false` 会被丢弃、写 `true` 会抑制注入
 *   （`actionableAlertDecisionOf:2161`）。干净路径 = **不写该键**。
 * - 冲突明细 `{file,owner,chainId,ticketId,expiresAt}` **不进告警行**（merge 白名单外，必丢）⇒
 *   由调用方写 `.superagent/tmp/filelock/conflicts.log`（`buildWriteLockConflictLogEntry`）。
 *
 * @param {{workspace?:string, wantedFiles?:unknown, conflicts?:unknown, owner?:unknown,
 *          chainId?:unknown, ticketId?:unknown, nowMs?:number}} [input]
 * @returns {object|null} 告警行；非法（无冲突行）⇒ null
 */
export function buildWriteLockConflictAlert(input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const conflicts = conflictRowsOf(i.conflicts)
    if (conflicts.length === 0) return null
    const nowMs = Number.isFinite(Number(i.nowMs)) ? Number(i.nowMs) : Date.now()
    const { firstKey, files } = conflictKeysOf(conflicts)
    const owner = asText(i.owner).trim()
    const wanted = normalizeWantedFiles(i.wantedFiles)
    const head = conflictTextOf(conflicts[0])
    const more = conflicts.length > CONFLICT_MESSAGE_MAX
      ? `；更多 ${conflicts.length - CONFLICT_MESSAGE_MAX} 个（详见 conflicts.log）`
      : (conflicts.length > 1 ? `；另 ${conflicts.slice(1).map(conflictTextOf).join('；')}` : '')
    const message = `写锁冲突：${head}${more}`
    const conflictLogAbs = join(resolve(asText(i.workspace) === '' ? process.cwd() : asText(i.workspace)), WRITE_LOCK_CONFLICT_LOG_REL)
    return {
      key: `write-lock:${firstKey}`,
      kind: WRITE_LOCK_CONFLICT_ALERT_KIND,
      severity: 'warning',
      ticketId: asText(i.ticketId).trim() === '' ? null : asText(i.ticketId).trim(),
      chainId: asText(i.chainId).trim() === '' ? null : asText(i.chainId).trim(),
      ageMs: 0,
      message,
      suggestAction: '等对方 release 或改用未冲突文件；⛔ 硬抢（acquire 已 fail-closed 拒绝）；需要时找总管协调环序（冲突明细见 pointer/conflicts.log）',
      title: '写锁冲突',
      at: isoOf(nowMs),
      // 以下三项**仅供调用方写明细/日志**用；⛔ 期望它们进账本（merge 白名单外，必丢）。
      files,
      conflicts,
      pointer: conflictLogAbs,
      ...(owner === '' ? {} : { requester: owner }),
      ...(wanted.length === 0 ? {} : { wantedFiles: wanted }),
    }
  } catch {
    return null
  }
}

/**
 * 冲突明细行（追加到 `<workspace>/.superagent/tmp/filelock/conflicts.log`，**一行一条 JSON**）。
 * @param {{owner?:unknown, chainId?:unknown, ticketId?:unknown, files?:unknown, conflicts?:unknown, nowMs?:number}} [input]
 * @returns {string} 单行 JSON（无换行）
 */
export function buildWriteLockConflictLogEntry(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = Number.isFinite(Number(i.nowMs)) ? Number(i.nowMs) : Date.now()
  return JSON.stringify({
    at: isoOf(nowMs),
    kind: WRITE_LOCK_CONFLICT_ALERT_KIND,
    owner: asText(i.owner).trim(),
    chainId: asText(i.chainId).trim() || null,
    ticketId: asText(i.ticketId).trim() || null,
    files: normalizeWantedFiles(i.files),
    conflicts: conflictRowsOf(i.conflicts),
  })
}

/**
 * 追加一行冲突明细（leaf 允许：只写 `.superagent/tmp/**`，⛔ 碰 state / ⛔ 写事件）。
 * @returns {{ok:true, path:string, bytes:number}|{ok:false, message:string}}
 */
export function appendWriteLockConflictLog(workspace, line, opts = {}) {
  try {
    const lineText = asText(line).replace(/[\r\n]+/g, ' ').trim()
    if (lineText === '') return { ok: false, message: '明细行为空' }
    const base = resolve(asText(workspace) === '' ? process.cwd() : asText(workspace))
    const path = join(base, WRITE_LOCK_CONFLICT_LOG_REL)
    mkdirSync(dirname(path), { recursive: true })
    const fs = isObject(opts.fs) ? opts.fs : { appendFileSync }
    fs.appendFileSync(path, `${lineText}\n`, 'utf8')
    return { ok: true, path, bytes: Buffer.byteLength(`${lineText}\n`, 'utf8') }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 把冲突**落三处**（明细文件 + `state.watchdog.alerts` + `watchdog/alert` 事件）：
 *  - 明细：`appendWriteLockConflictLog`（本模块，leaf 允许）；
 *  - 账本/事件：**调用方注入** `deps.withState` / `deps.appendEvent`，body 逐行搬自
 *    `watchdog-runner.js#pushAlert:5205-5257`（⛔ 自创字段 / ⛔ 自造第二套 merge 去重）。
 * 失败**不抛**（冲突语义优先：调用方仍按 exit 2 返回）。
 *
 * @param {string} workspace
 * @param {object} alert `buildWriteLockConflictAlert()` 行
 * @param {{withState?:Function, appendEvent?:Function, logEntry?:string, nowMs?:number}} [deps]
 * @returns {Promise<{ok:boolean, okAll:boolean, log:{ok:boolean}, stateOk:boolean, eventOk:boolean, message?:string}>}
 */
export async function recordWriteLockConflictAlert(workspace, alert, deps = {}) {
  const d = isObject(deps) ? deps : {}
  const row = isObject(alert) ? alert : null
  const result = { ok: false, okAll: false, log: { ok: false }, stateOk: false, eventOk: false }
  if (row === null) return { ...result, message: '告警行为空' }
  const log = appendWriteLockConflictLog(workspace, asText(d.logEntry) === '' ? buildWriteLockConflictLogEntry({
    owner: row.requester,
    chainId: row.chainId,
    ticketId: row.ticketId,
    files: row.wantedFiles,
    conflicts: row.conflicts,
    nowMs: d.nowMs,
  }) : d.logEntry)
  result.log = log.ok === true ? { ok: true, path: log.path } : { ok: false, message: log.message }
  if (typeof d.withState !== 'function') {
    return { ...result, message: '缺少 withState 依赖（⛔ 自建 state 写盘）' }
  }
  try {
    // 逐行搬自 `pushAlert:5209-5216`（⛔ 自创字段）：只保留 merge 白名单内字段 + 本 kind 的 message/suggestAction/title
    const normalized = {
      key: asText(row.key),
      kind: WRITE_LOCK_CONFLICT_ALERT_KIND,
      severity: 'warning',
      ticketId: row.ticketId ?? null,
      chainId: row.chainId ?? null,
      message: asText(row.message),
      suggestAction: asText(row.suggestAction),
      title: asText(row.title) || '写锁冲突',
      at: asText(row.at) || isoOf(d.nowMs),
    }
    let stored = null
    await d.withState(workspace, (live) => {
      const doc = isObject(live) ? live : {}
      const previous = isObject(doc.watchdog) ? doc.watchdog : {}
      const alerts = Array.isArray(previous.alerts) ? previous.alerts.filter(isObject) : []
      // 同 key 更新（⛔ 重复行）；行形状对齐既有账本行（firstAt/lastAt/rounds/notifiedAt）。
      const prior = alerts.find((item) => asText(item.key) === normalized.key)
      const nowIso = normalized.at
      stored = {
        key: normalized.key,
        kind: normalized.kind,
        severity: normalized.severity,
        ticketId: normalized.ticketId,
        chainId: normalized.chainId,
        sessionId: null,
        role: null,
        ageMs: 0,
        message: normalized.message,
        suggestAction: normalized.suggestAction,
        title: normalized.title,
        firstAt: asText(prior?.firstAt) || nowIso,
        lastAt: nowIso,
        rounds: Number.isInteger(prior?.rounds) ? prior.rounds + 1 : 1,
        notifiedAt: nowIso,
        injectedTo: asText(prior?.injectedTo) || null,
        injectedMode: asText(prior?.injectedMode) || null,
        injectedOk: typeof prior?.injectedOk === 'boolean' ? prior.injectedOk : null,
        injectedCode: asText(prior?.injectedCode) || null,
        injectedAt: asText(prior?.injectedAt) || null,
      }
      const nextAlerts = prior === undefined
        ? [...alerts, stored]
        : alerts.map((item) => (asText(item.key) === normalized.key ? stored : item))
      // ⚠ 只改 `state.watchdog.alerts`（⛔ state 顶层新键 / ⛔ 动 dismissed/holds / ⛔ schemaVersion bump）。
      doc.watchdog = { ...previous, alerts: nextAlerts }
      return true
    })
    result.stateOk = isObject(stored)
  } catch (error) {
    return { ...result, message: `写 state.watchdog.alerts 失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof d.appendEvent === 'function') {
    try {
      // 逐行搬自 `pushAlert:5236-5249`；事件 kind **仍是既有 `watchdog/alert`**（⛔ 新事件 kind）。
      await d.appendEvent(workspace, {
        kind: 'watchdog/alert',
        workspace,
        ticketId: row.ticketId ?? null,
        chainId: row.chainId ?? null,
        sessionId: null,
        alertKind: WRITE_LOCK_CONFLICT_ALERT_KIND,
        severity: 'warning',
        ageMs: 0,
        rounds: 1,
        message: asText(row.message),
        at: asText(row.at) || isoOf(d.nowMs),
      })
      result.eventOk = true
    } catch (error) {
      result.message = `写 watchdog/alert 事件失败：${error instanceof Error ? error.message : String(error)}`
    }
  }
  result.ok = result.stateOk
  result.okAll = result.stateOk && result.eventOk && result.log.ok === true
  if (result.message === undefined && result.log.ok !== true) result.message = `明细落盘失败：${asText(result.log.message)}`
  return { ...result, key: asText(row.key) }
}
