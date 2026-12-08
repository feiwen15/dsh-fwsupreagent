// 来源：[AI生成]
/**
 * revert-target.js — **一环一回退点**的判据与索引模型（C2 / B3 H-01…H-14 修订版）。
 *
 * 契约来源：
 * - 授权：`docs/开批方案-2026-12-04-一环一回退点.md` §3.0 定稿口径（用户 2026-12-04 19:2x 拍板）
 *   ＋ §一「C · 本批」表 C2 行 ＋ §3 修订条文 H-01/H-02/H-09/H-10/H-14/H-15/H-29/H-30；
 * - 口径清单：`_tmp/review-b3/B3-比对与修订清单.md` §3.1（H-01/H-02）、§3.2（H-09/H-10）、
 *   §3.3（H-14/H-15）、§3.4（H-18）、§3.8（H-29/H-30）；
 * - 用户原话（逐字，方案 §3.0「范围检查」段）：
 *   「捕获面 / 写锁面 / 回退面**三套判据必须同一张表**，并用表测试卡死」。
 *
 * **本模块只做两件事（纯叶子）**：
 * 1. **判据**：`isRevertTarget(p, opts)` ＋ 排除表 `REVERT_EXCLUDE_RULES` —— 捕获/扫描/restore 三面共用的唯一判据
 *    （⛔ 后缀无关、⛔ 不复用 `write-lock.js#isLockTarget` 的 5 后缀表）；
 * 2. **索引模型**：`<工作区>/.superagent/revert/` 布局 ＋ 回退单元 `ringKey` 派生（有链票 = 环，用**权威函数**
 *    `manager-rotation.js#ringIndexOfTicketOf`；无链票 = 票）＋ 环索引/单元元数据的**原子写**。
 *
 * 设计约束（硬）：
 * - **leaf 模块**：⛔ import 宿主包（`@deepseek` 系列）；只用 node 内置 ＋ 本仓 leaf（`atomic-write.js` /
 *   `workspace-root.js` / `manager-rotation.js` 三者均零 ctx、零账本）；
 * - **账本零改动**（口径①）：⛔ 读写 `state.json`、⛔ 写事件账本、⛔ 新增账本键、⛔ bump 其 `schemaVersion`；
 *   回退面的全部元数据只落 `<工作区>/.superagent/revert/`；
 * - **自捕获负例**：`.superagent/**`（**含 `revert/**` 自身**）在排除面内 ⇒ 写回退元数据永不进回退面（无递归）；
 * - **不猜环号**：未知票（不在 `chain.ticketIds`）⇒ `{ok:false, code:'ring-unknown'}` 且**不落盘**；
 *   权威 `ringIndexOfTicketOf` 对未知票兜底返回 1 ⇒ 本模块**显式判存在性**，⛔ 把 1 当「环 1」；
 * - **结果码是字符串**（供上层分退出码）；⛔ 事件 kind / ⛔ 门禁码；本模块**永不抛**（IO 失败返回结构化失败）。
 *
 * - **C5（环边界与收口）只在本模块加「索引闭合字段」**：`postKind` / `closeReason` / `closePending` /
 *   `closePendingAt` / `captureLock`（环开始定锚 + 同环写者互斥）。⛔ 事件 / ⛔ 账本 / ⛔ 新目录：
 *   收口元数据全在 `units/<ringKey>/index.json`，审计行走 `<revert>/journal/journal.jsonl`（B3 H-13/H-24）。
 *
 * 不在本模块范围（下游环）：写时捕获执行（C3/C4）、环收口钩子的**调用点**（C5，`revert-ring.js`）、
 * restore（C6）、保留面接入（C7）。
 */

import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join, posix, resolve, win32 } from 'node:path'

import { writeJsonAtomic, writeTextAtomic as atomicTextWrite } from './atomic-write.js'
import { ringIndexOfTicketOf } from './manager-rotation.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

// ---------------------------------------------------------------------------
// 常量：目录布局（<ws>/.superagent/revert/）
// ---------------------------------------------------------------------------

/** 回退点根目录名（相对 `.superagent/`；口径 Q2：按工作区隔离，⛔ 进插件自己的工作区）。 */
export const REVERT_DIRNAME = 'revert'
/** 保留面内的审计目录名（同属 `.superagent/**` 排除面）。 */
export const REVERT_JOURNAL_DIRNAME = 'journal'
/**
 * 收口审计文件名（`<revert>/journal/ 目录下的审计文件`）——**在排除面内**（`.superagent/**` + 排除表 `journal` 行）
 * ⇒ 审计行永不进回退面（自捕获负例）。⛔ 事件账本 `events.jsonl`、⛔ 新事件 kind（B3 H-24）。
 */
export const REVERT_JOURNAL_NAME = ['journal', 'jsonl'].join('.')
/** 回退单元子目录名（`units/<ringKey>/`）。 */
export const REVERT_UNITS_DIRNAME = 'units'
/** 单元元数据文件名（`scanGlobs` 等；⛔ 不进账本，见 H-10）。 */
export const REVERT_UNIT_META_NAME = 'meta.json'
/** 单元索引文件名（`entries` 的 pre/post 登记）。 */
export const REVERT_UNIT_INDEX_NAME = 'index.json'
/** 内容寻址 blob 目录名（`blobs/<sha256>`；sha 相同只存一份）。 */
export const REVERT_BLOBS_DIRNAME = 'blobs'

/** 回退单元种类：有链票 = 环；无链票 = 票（H-10）。 */
export const REVERT_UNIT_KINDS = Object.freeze({ ring: 'ring', ticket: 'ticket' })

/** 回退面结果码（字符串码；⛔ 事件 kind / ⛔ 门禁码）。 */
export const REVERT_CODES = Object.freeze({
  OK: 'revert-ok',
  BAD_INPUT: 'bad-input',
  /** 路径不在回退面（排除表命中 / 越界 / 目录）。 */
  EXCLUDED: 'revert-excluded',
  /** 文件超过 `maxBytes`（R6/H-15：只记 sha，不落 blob）。 */
  TOO_LARGE: 'revert-too-large',
  /** 有链票但票不在 `chain.ticketIds`（H-10：不猜成环 1，不落盘）。 */
  RING_UNKNOWN: 'ring-unknown',
  WRITE_FAILED: 'revert-write-failed',
})

/** 默认大文件阈值：1 MB（H-15 定档 `N=1MB`；超过 ⇒ 只记 sha ＋ 跳过）。 */
export const REVERT_MAX_FILE_BYTES = 1024 * 1024

/**
 * **排除表（硬排除；捕获/扫描/restore 三面共用 —— H-14 修订版逐项落地）**。
 *
 * - `segment`：**任意层级**目录段命中即排除（含首段/末段；`node_modules` 在 `plugin/node_modules` 同样命中）；
 * - `anyLevelFiles`：任意层级的**文件**名（glob，`*` 不跨段）命中即排除；
 * - `atRootDirs`：**仅工作区首段**才排除的目录（本批为空 —— 任务卡令 `target/**`/`dist/**`/`build/**` 按任意层排除）。
 *
 * ⛔ 后缀无关：本表**不**含任何扩展名判据（`.gd/.html/.css/.txt/.csv` 只要不在排除面内就必须可捕获 ——
 * 这是与 `write-lock.js#isLockTarget`（只认 `.js/.mjs/.md/.json/.yml` 5 后缀）的**分离点**）。
 */
export const REVERT_EXCLUDE_RULES = Object.freeze({
  segment: Object.freeze([
    '.git',
    'node_modules',
    '_tmp',
    '.pnpm-store',
    'worktrees',
    SUPERAGENT_DIR, // '.superagent'（**含 revert/** 自身** —— 自捕获负例）
    'registry-cache',
    '.godot',
    '__pycache__',
    'target',
    'dist',
    'build',
    '.venv',
  ]),
  anyLevelFiles: Object.freeze(['events*.jsonl', 'journal.jsonl', 'context-tasks.json']),
  atRootDirs: Object.freeze([]),
})

/** 排除表（给报告/测试/文档引用的**扁平**视图；判据实现见 `excludeReasonOf`）。 */
export const REVERT_EXCLUDE_PATTERNS = Object.freeze([
  ...REVERT_EXCLUDE_RULES.segment.map((name) => `${name}/**`),
  ...REVERT_EXCLUDE_RULES.atRootDirs.map((name) => `${name}/**`),
  ...REVERT_EXCLUDE_RULES.anyLevelFiles.map((name) => `**/${name}`),
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asText = (value) => (typeof value === 'string' ? value : '')
/** 平台路径分隔符（`resolve()` 后做「是否在某目录下」的字符串前缀判定）。 */
const platformSep = () => (process.platform === 'win32' ? '\\' : '/')

const SEGMENT_RULE_SET = new Set(REVERT_EXCLUDE_RULES.segment.map((name) => name.toLowerCase()))
const AT_ROOT_RULE_SET = new Set(REVERT_EXCLUDE_RULES.atRootDirs.map((name) => name.toLowerCase()))

/** glob → RegExp（`**` 跨段、`*` 不跨段、`?` 单字符；大小写不敏感）。 */
export function globToRegExp(pattern) {
  const text = asText(pattern)
  let out = ''
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]
    if (ch === '*') {
      if (text[index + 1] === '*') {
        out += '.*'
        index += 1
        if (text[index + 1] === '/') index += 1
      } else {
        out += '[^/]*'
      }
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      continue
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}$`, 'i')
}

const ANY_LEVEL_FILE_MATCHERS = REVERT_EXCLUDE_RULES.anyLevelFiles.map((pattern) => ({ pattern, re: globToRegExp(pattern) }))

/** 与 `write-lock.js#pathKeyOf` 同口径：统一 `/`、去 `./` 前缀、trim；Win 小写（比较一律走它）。 */
export function revertPathKeyOf(value) {
  const text = asText(value).trim().replace(/\\/g, '/').replace(/^\.\//, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** 是否绝对路径（POSIX `/` 或 Win 盘符/UNC）。 */
function isAbsolutePathText(text) {
  if (text.charAt(0) === '/') return true
  if (text.startsWith('//')) return true
  return /^[A-Za-z]:/.test(text)
}

/**
 * 路径归一（工作区相对）：⛔ 绝对路径（工作区内绝对路径由调用方先转相对）。
 * `\`→`/`、折叠 `.`/空段；含 `..` ⇒ `null`（不可判定 ⇒ 调用方按排除处理）。
 * Win 下小写比较路径 ⇒ 归一后同样小写（与 `write-lock.js#pathKeyOf` / 环索引 `entries` 键同一空间，
 * 否则写锁判据（大小写不敏感）与回退面判据（大小写敏感）会互相矛盾）。
 * @param {unknown} value
 * @returns {string|null}
 */
export function normalizeRevertRelPath(value) {
  const forward = asText(value).trim().replace(/\\/g, '/')
  const raw = forward.trim()
  if (raw === '') return null
  const withoutPrefix = raw.startsWith('./') ? raw.slice(2) : raw
  if (isAbsolutePathText(withoutPrefix)) return null
  const out = []
  for (const segment of withoutPrefix.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') return null
    out.push(segment)
  }
  if (out.length === 0) return null
  const joined = out.join('/')
  return process.platform === 'win32' ? joined.toLowerCase() : joined
}

/**
 * 工作区内的绝对路径 → 工作区相对 posix 路径（⛔ 工作区外 ⇒ `null`；只做字符串层判定，不碰盘）。
 * @param {string} workspace 工作区
 * @param {string} filePath 绝对/相对路径
 * @returns {string|null}
 */
export function workspaceRelativePathOf(workspace, filePath) {
  const root = asText(workspace).trim()
  const target = asText(filePath).trim()
  if (root === '' || target === '') return null
  const useWin = process.platform === 'win32'
  const pathApi = useWin ? win32 : posix
  let absRoot
  let absTarget
  try {
    absRoot = pathApi.resolve(root)
    absTarget = isAbsolutePathText(target) ? pathApi.resolve(target) : pathApi.resolve(absRoot, target)
  } catch {
    return null
  }
  const normalize = (text) => {
    const slashed = text.replace(/\\/g, '/')
    return useWin ? slashed.toLowerCase() : slashed
  }
  const rootText = normalize(absRoot).replace(/\/+$/, '')
  const targetText = normalize(absTarget)
  if (targetText === rootText) return null
  if (!targetText.startsWith(`${rootText}/`)) return null
  return normalizeRevertRelPath(targetText.slice(rootText.length + 1))
}

/**
 * 排除表判据（**单一实现**）：路径落在 H-14 硬排除面内 ⇒ 返回命中的规则文本；否则 `''`。
 *
 * 两遍判定（等价于把路径按 `/` 拆段）：
 * ① **全段**（含末段）逐个查 `segment` 表 —— `.superagent`、`cache/node_modules` 这类「末段即目录」的形式同样命中；
 * ② 若非单段，再查「去掉末段的目录段」＋ 首段 `atRootDirs`；
 * ③ 末段文件名 glob（`events*.jsonl` / `journal.jsonl` / `context-tasks.json`）。
 *
 * @param {unknown} relPath 工作区**相对**路径（绝对路径请先经 `workspaceRelativePathOf`）
 * @returns {string} 命中规则（`''` = 不在排除面）
 */
/**
 * 排除表判据（**单一实现**）：路径落在 H-14 硬排除面内 ⇒ 返回命中的规则文本；否则 `''`。
 *
 * 判定顺序（⛔ 每条规则各管一类，互不吞并）：
 * ① **全段**（含末段）逐个查 `segment` 表 —— `.superagent`（单段、可作同名文件）、`.superagent/state.json`、
 *    `cache/node_modules`（末段即目录名）同样命中；
 * ② 首段 `atRootDirs`（本批为空）；
 * ③ 末段文件名 glob（`events*.jsonl` / `journal.jsonl` / `context-tasks.json`）—— 放在最后判，
 *    所以末段恰好叫 `node_modules` 的**普通文件**（非目录段）不因名称撞规则而被排除
 *    （`m182-01` 表行 `cache/node_modules` 冻结此语义）。
 *
 * @param {unknown} relPath 工作区**相对**路径（绝对路径请先经 `workspaceRelativePathOf`）
 * @returns {string} 命中规则（`''` = 不在排除面）
 */
export function excludeReasonOf(relPath) {
  const normalized = normalizeRevertRelPath(relPath)
  if (normalized === null) return 'inside-or-outside-workspace-unresolvable'
  const segments = normalized.split('/')
  const last = segments.length - 1
  const first = segments[0]
  const fileName = segments[last]
  // `cache/node_modules`：末段是段名表里的名字，但**不是** `.superagent` 这类「目录即面」的隐藏根 ——
  // 判据：末段命中段名表时，接受它是「目录」的写法（首段同样适用）；多段路径的中间段无歧义。
  const isFileNameGlob = ANY_LEVEL_FILE_MATCHERS.some((matcher) => matcher.re.test(fileName))
  for (let index = 0; index <= last; index += 1) {
    const segment = segments[index]
    if (!SEGMENT_RULE_SET.has(segment.toLowerCase())) continue
    if (index === last && last > 0 && isFileNameGlob === false && segment.toLowerCase() !== SUPERAGENT_DIR) {
      // 多段路径末段与段名表撞名（`cache/node_modules`）：按「普通路径」处理（⛔ 当目录规则）
      continue
    }
    return `${segment}/**`
  }
  if (last > 0 && AT_ROOT_RULE_SET.has(first.toLowerCase())) return `${first}/**`
  for (const matcher of ANY_LEVEL_FILE_MATCHERS) {
    if (matcher.re.test(fileName)) return `**/${matcher.pattern}`
  }
  return ''
}

/**
 * **回退面判据（三面唯一来源）**：该路径是否进入回退面（捕获 pre/post、扫描、restore）。
 *
 * 判据（H-02）：排除面之外 ∧ 后缀无关 ∧ 非目录 ∧（可选）未超大小阈值。
 * ⚠ **只做判据**，不读盘/不算 sha（大小阈值需调用方给 `sizeBytes`；拿不到时**不**拦 —— 大文件的
 *   「只记 sha 不落 blob」由捕获阶段标 `skipped:too-large`，见 H-15；走 `revertTargetVerdictOf` 可拿结果码）。
 *
 * @param {unknown} p 路径（工作区相对；给 `opts.workspace` 时可传绝对）
 * @param {{workspace?:string, sizeBytes?:number, maxBytes?:number, isDirectory?:boolean}} [opts]
 * @returns {boolean}
 */
export function isRevertTarget(p, opts = {}) {
  try {
    const o = isObject(opts) ? opts : {}
    const raw = asText(p).trim()
    if (raw === '') return false
    const workspace = asText(o.workspace).trim()
    const rel = workspace === '' ? normalizeRevertRelPath(raw) : workspaceRelativePathOf(workspace, raw)
    if (rel === null) return false
    if (excludeReasonOf(rel) !== '') return false
    // 目录永不进回退面（回退单元只登记文件）；调用方拿不到 isDirectory ⇒ 不拦（落盘失败兜底）。
    if (o.isDirectory === true) return false
    const maxBytes = Number.isFinite(Number(o.maxBytes)) && Number(o.maxBytes) > 0 ? Number(o.maxBytes) : REVERT_MAX_FILE_BYTES
    const size = Number(o.sizeBytes)
    if (Number.isFinite(size) && size > maxBytes) return false
    return true
  } catch {
    // 判据永不抛：异常一律「不在回退面」（保守 —— 宁可少捕获也不误捕获账本/回退目录）。
    return false
  }
}

/**
 * 判据**结果码版**（供 `list`/捕获阶段如实说明「为什么没进回退面」）。
 * @param {unknown} p
 * @param {{workspace?:string, sizeBytes?:number, maxBytes?:number, isDirectory?:boolean}} [opts]
 * @returns {{ok:true, code:string, relPath:string, reason:string}
 *          |{ok:false, code:string, relPath:string|null, reason:string}}
 */
export function revertTargetVerdictOf(p, opts = {}) {
  const o = isObject(opts) ? opts : {}
  const raw = asText(p).trim()
  if (raw === '') return { ok: false, code: REVERT_CODES.BAD_INPUT, relPath: null, reason: 'path-required' }
  const workspace = asText(o.workspace).trim()
  const rel = workspace === '' ? normalizeRevertRelPath(raw) : workspaceRelativePathOf(workspace, raw)
  if (rel === null) return { ok: false, code: REVERT_CODES.EXCLUDED, relPath: null, reason: 'outside-workspace' }
  const excluded = excludeReasonOf(rel)
  if (excluded !== '') return { ok: false, code: REVERT_CODES.EXCLUDED, relPath: rel, reason: excluded }
  if (o.isDirectory === true) return { ok: false, code: REVERT_CODES.EXCLUDED, relPath: rel, reason: 'directory' }
  const maxBytes = Number.isFinite(Number(o.maxBytes)) && Number(o.maxBytes) > 0 ? Number(o.maxBytes) : REVERT_MAX_FILE_BYTES
  const size = Number(o.sizeBytes)
  if (Number.isFinite(size) && size > maxBytes) {
    return { ok: false, code: REVERT_CODES.TOO_LARGE, relPath: rel, reason: `too-large（${size}>${maxBytes}）` }
  }
  return { ok: true, code: REVERT_CODES.OK, relPath: rel, reason: '' }
}

// ---------------------------------------------------------------------------
// 目录布局
// ---------------------------------------------------------------------------

/**
 * 回退面目录布局（全部**绝对路径**；纯函数、零 IO）。
 * @param {string} workspace 工作区
 * @returns {{workspace:string, root:string, unitsDir:string, blobsDir:string, journalDir:string}|null}
 */
export function revertLayoutOf(workspace) {
  const root = asText(workspace).trim()
  if (root === '') return null
  try {
    const abs = resolve(root)
    const base = join(abs, SUPERAGENT_DIR, REVERT_DIRNAME)
    return {
      workspace: abs,
      root: base,
      unitsDir: join(base, REVERT_UNITS_DIRNAME),
      blobsDir: join(base, REVERT_BLOBS_DIRNAME),
      journalDir: join(base, REVERT_JOURNAL_DIRNAME),
    }
  } catch {
    return null
  }
}

/** `ringKey` 安全模式（作单目录名；⛔ `:`/`#`/`/`/`..`）。 */
export const RING_KEY_SAFE_RE = /^(chain\.[A-Za-z0-9._-]+\.ring\.[0-9]+|ticket\.[A-Za-z0-9._-]+)$/

/** `ringKey` 是否安全（可作单个目录名，⛔ 路径穿越）。 */
export function isSafeRingKey(value) {
  return RING_KEY_SAFE_RE.test(asText(value).trim())
}

/** 单元目录与文件名（`units/<ringKey>/{index.json, meta.json}`）。 */
export function revertUnitPathsOf(workspace, ringKey) {
  const layout = revertLayoutOf(workspace)
  if (layout === null) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'revertUnitPathsOf: workspace 必须是非空字符串' }
  const key = asText(ringKey).trim()
  if (!isSafeRingKey(key)) {
    return { ok: false, code: REVERT_CODES.BAD_INPUT, message: `revertUnitPathsOf: ringKey 非法（${JSON.stringify(key)}，须匹配 ${RING_KEY_SAFE_RE}）` }
  }
  const dir = join(layout.unitsDir, key)
  return {
    ok: true,
    dir,
    indexPath: join(dir, REVERT_UNIT_INDEX_NAME),
    metaPath: join(dir, REVERT_UNIT_META_NAME),
  }
}

/** blob 路径（内容寻址；`blobs/<sha256>`）；非法 sha ⇒ `''`。 */
export function revertBlobPathOf(workspace, sha256) {
  const layout = revertLayoutOf(workspace)
  const sha = asText(sha256).trim().toLowerCase()
  if (layout === null || /^[0-9a-f]{64}$/.test(sha) !== true) return ''
  return join(layout.blobsDir, sha)
}
/**
 * 收口审计行文件路径（`<revert>/journal/` 目录下的审计行文件；工作区非法 ⇒ `''`）。
 * ⚠ 该路径在**排除面内**（`.superagent/**` 段 + 末段命中排除表 `journal` 行）⇒ 审计写入永不进回退面。
 * @param {string} workspace
 * @returns {string}
 */
export function revertJournalPathOf(workspace) {
  const layout = revertLayoutOf(workspace)
  if (layout === null) return ''
  return join(layout.journalDir, REVERT_JOURNAL_NAME)
}


    // 唯一临时名 → rename → 回读校验由 atomic-write 承担（⛔ 本模块不直接写 fs：m182-11 红线静态锚）
// ---------------------------------------------------------------------------
// 回退单元 / ringKey（H-10：有链票 = 环，权威函数派生；无链票 = 票）
// ---------------------------------------------------------------------------

/**
 * 有链票 ⇒ 回退单元 = 环。
 *
 * **环号必须用权威函数** `manager-rotation.js#ringIndexOfTicketOf`（⛔ 内联 `chain.ticketIds.indexOf`：
 * 两式对未知票的返回值不同 —— 权威函数兜底返回 1、`indexOf` 返回 -1 ⇒ 内联就是在造第二种语义）。
 * ⚠ 权威函数对**未知票也返回 1** ⇒ 本函数**先显式判存在性**：票不在 `chain.ticketIds` ⇒
 * `{ok:false, code:'ring-unknown'}`（**不落盘、不猜成环 1**）。
 *
 * @param {object} chain 链对象（用 `chain.id` ＋ `chain.ticketIds`）
 * @param {string} ticketId 票号
 * @returns {{ok:true, kind:'ring', ringKey:string, chainId:string, ticketId:string, ring:number}
 *          |{ok:false, code:string, message:string, chainId?:string, ticketId?:string}}
 */
/**
 * 写一个内容寻址 blob（`blobs/<sha256>`；已存在 ⇒ 幂等跳过）。
 *
 * 收口冻结 `post` 的唯一 blob 写入口（捕获侧用同步版 `write-lock-guard.js#writeBlobSync`；本函数是 async，
 * 供 `revert-ring.js` 在 `advanceChain` 事务**之外**调用）。二进制安全：内容按 base64 交给 atomic-write
 * 的唯一临时名 + rename + 回读校验（⛔ 本模块直接写 fs：m182-11 红线静态锚）。
 *
 * @param {string} target 绝对路径（`revertBlobPathOf` 给出）
 * @param {Buffer} buffer
 * @returns {Promise<{ok:true, path:string, existed:boolean}|{ok:false, code:string, message:string}>}
 */
export async function revertBlobWriteOf(target, buffer) {
  const path = asText(target).trim()
  if (path === '') return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'revertBlobWriteOf: target 必填' }
  if (Buffer.isBuffer(buffer) !== true) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'revertBlobWriteOf: buffer 必须是 Buffer' }
  try {
    if (existsSync(path)) return { ok: true, path, existed: true }
    const written = await atomicTextWrite(path, buffer.toString('base64'), { encoding: 'base64' })
    if (written?.ok === false) return { ok: false, code: REVERT_CODES.WRITE_FAILED, message: asText(written.message) || 'atomic write failed' }
    return { ok: true, path, existed: false }
  } catch (error) {
    return { ok: false, code: REVERT_CODES.WRITE_FAILED, message: 'revertBlobWriteOf 失败：' + (error instanceof Error ? error.message : String(error)) }
  }
}


export function ringKeyOfChainTicket(chain, ticketId) {
  const c = isObject(chain) ? chain : {}
  const chainId = asText(c.id).trim()
  const ticket = asText(ticketId).trim()
  if (chainId === '') return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'ringKeyOfChainTicket: chain.id 必须是非空字符串' }
  if (ticket === '') return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'ringKeyOfChainTicket: ticketId 必须是非空字符串' }
  const ids = Array.isArray(c.ticketIds) ? c.ticketIds : []
  const known = ids.some((id) => asText(id).trim() === ticket)
  if (!known) {
    return {
      ok: false,
      code: REVERT_CODES.RING_UNKNOWN,
      message: `ring-unknown：票 ${ticket} 不在链 ${chainId} 的 ticketIds 里（⛔ 不落盘、⛔ 猜成环 1）`,
      chainId,
      ticketId: ticket,
    }
  }
  const ring = ringIndexOfTicketOf(c, ticket)
  if (!(Number.isInteger(ring) && ring > 0)) {
    return { ok: false, code: REVERT_CODES.RING_UNKNOWN, message: `ring-unknown：权威函数返回非法环号 ${String(ring)}（chain=${chainId} ticket=${ticket}）`, chainId, ticketId: ticket }
  }
  return { ok: true, kind: REVERT_UNIT_KINDS.ring, ringKey: ringKeyOfRing(chainId, ring), chainId, ticketId: ticket, ring }
}

/** 环单元 `ringKey`（`chain.<chainId>.ring.<n>`；非法入参 ⇒ `''`）。 */
export function ringKeyOfRing(chainId, ring) {
  const id = asText(chainId).trim()
  const n = Number(ring)
  if (id === '' || !Number.isInteger(n) || n <= 0) return ''
  return `chain.${id}.ring.${n}`
}

/** 无链票 ⇒ 回退单元 = 票（`ticket:<id>`）。@param {string} ticketId @returns {string} */
export function ringKeyOfTicketUnit(ticketId) {
  const id = asText(ticketId).trim()
  return id === '' ? '' : `ticket.${id}`
}

/**
 * 统一入口：按「有没有链」派生回退单元。
 * - `chain` 是对象（有链票）⇒ 环单元（权威函数；未知票 ⇒ `ring-unknown`）；
 * - `chain` 缺失/`null`（无链票）⇒ 票单元（`kind:'ticket'`，`ringKey = ticket.<id>`）。
 *
 * @param {{chain?:object|null, ticketId:string}} input
 * @returns {{ok:true, kind:string, ringKey:string, chainId:string|null, ticketId:string, ring:number|null}
 *          |{ok:false, code:string, message:string, chainId?:string, ticketId?:string}}
 */
export function revertUnitOf(input = {}) {
  const i = isObject(input) ? input : {}
  const ticketId = asText(i.ticketId).trim()
  if (ticketId === '') return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'revertUnitOf: ticketId 必须是非空字符串' }
  const chain = i.chain
  if (chain === undefined || chain === null) {
    const ringKey = ringKeyOfTicketUnit(ticketId)
    if (!isSafeRingKey(ringKey)) {
      return { ok: false, code: REVERT_CODES.BAD_INPUT, message: `revertUnitOf: 票号不可用作 unit 键：${JSON.stringify(ticketId)}` }
    }
    return { ok: true, kind: REVERT_UNIT_KINDS.ticket, ringKey, chainId: null, ticketId, ring: null }
  }
  if (!isObject(chain)) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'revertUnitOf: chain 必须是对象或 null（无链票传 null/undefined）' }
  const ring = ringKeyOfChainTicket(chain, ticketId)
  if (ring.ok !== true) return ring
  if (!isSafeRingKey(ring.ringKey)) {
    return { ok: false, code: REVERT_CODES.BAD_INPUT, message: `revertUnitOf: chainId 不可用作 unit 键：${JSON.stringify(ring.chainId)}` }
  }
  return ring
}

/**
 * 单元键 → 环号/票号（供 `list` 给人读；⛔ 不反推权威环号，只拆键）。
 * @param {string} ringKey
 * @returns {{kind:string, chainId:string|null, ring:number|null, ticketId:string|null}|null}
 */
export function describeRingKey(ringKey) {
  const key = asText(ringKey).trim()
  if (!isSafeRingKey(key)) return null
  if (key.startsWith('ticket.')) {
    return { kind: REVERT_UNIT_KINDS.ticket, chainId: null, ring: null, ticketId: key.slice('ticket.'.length) }
  }
  const match = /^chain\.(.+)\.ring\.(\d+)$/.exec(key)
  if (match === null) return null
  return { kind: REVERT_UNIT_KINDS.ring, chainId: match[1], ring: Number(match[2]), ticketId: null }
}

// ---------------------------------------------------------------------------
// 索引模型（schema ＋ 原子写；账本零改动）
// ---------------------------------------------------------------------------

/** 环索引 doc schema（**回退面私有**；⛔ 与账本 `schemaVersion` 无关、⛔ bump 账本）。 */
export const REVERT_INDEX_SCHEMA_VERSION = 1

/** 单元状态：`open`（本环进行中）/ `closed`（收口，post 已冻结）/ `closed-no-post`（拒/停收口）。 */
export const REVERT_UNIT_STATUS = Object.freeze({
  OPEN: 'open',
  CLOSED: 'closed',
  CLOSED_NO_POST: 'closed-no-post',
})

/**
 * `post` 的冻结种类（B3 H-13「`post` 冻结规则」）：
 * - `approved`：审阅 approve ⇒ **唯一**冻结 `post` 的路径（「退到本环做完」只有这种环有）；
 * - `rejected`：审阅打回 ⇒ 环收口但**不冻结** post（⛔ 不提供「退到本环做完」）；
 * - `stopped`：票/链被停 ⇒ 同上；
 * - `crashed`：崩溃后**惰性收口**（写者已不在，该环不可能再 approve 到原 post）⇒ 同上。
 */
export const REVERT_POST_KINDS = Object.freeze({
  APPROVED: 'approved',
  REJECTED: 'rejected',
  STOPPED: 'stopped',
  CRASHED: 'crashed',
})

/** 冻结 `post` 的**唯一** kind（其它 kind 一律 `post:null` + `closeReason`）。 */
export const REVERT_POST_FROZEN_KIND = REVERT_POST_KINDS.APPROVED

/**
 * 环写者互斥锁的 TTL：**15min**（模块常量，⛔ settings 键）。
 * 写时捕获每次命中都续期（`renewWriterLock`）⇒ 活跃环永不过期；写者崩溃 ⇒ 最坏 15min 后可被惰性收口接管
 * （惰性收口只在**票已终态**时触发，故与「执行者还活着只是没写」不冲突）。
 */
export const REVERT_CAPTURE_LOCK_TTL_MS = 15 * 60 * 1000

/**
 * 空环索引（形状见 H-09/H-10 ＋ C5 闭合字段）。
 * @param {{ringKey:string, kind:string, ticketId:string, chainId?:string|null, ring?:number|null,
 *          workspaceRoot?:string, startedAt?:string, scanGlobs?:string[]}} input
 * @returns {object}
 */
export function emptyRevertIndex(input = {}) {
  const i = isObject(input) ? input : {}
  return {
    schemaVersion: REVERT_INDEX_SCHEMA_VERSION,
    ringKey: asText(i.ringKey),
    chainId: asText(i.chainId) === '' ? null : asText(i.chainId),
    ring: Number.isInteger(i.ring) ? i.ring : null,
    ticketId: asText(i.ticketId),
    kind: asText(i.kind) === REVERT_UNIT_KINDS.ticket ? REVERT_UNIT_KINDS.ticket : REVERT_UNIT_KINDS.ring,
    status: REVERT_UNIT_STATUS.OPEN,
    startedAt: asText(i.startedAt),
    closedAt: null,
    workspaceRoot: asText(i.workspaceRoot),
    scanGlobs: Array.isArray(i.scanGlobs) ? i.scanGlobs.filter((g) => typeof g === 'string' && g.trim() !== '') : [],
    /** `entries[rel] = { relPath, pre: {...}|null, post: {...}|null }`。 */
    entries: {},
    /** 捕获失败清单（V1 裁定「放行 + 降级」；restore 如实报无法还原）。 */
    captureFailed: [],
    /** 大文件等跳过清单（`skipped:too-large`）。 */
    skipped: [],
    // ---- C5 闭合字段（新增键，⛔ 账本；旧索引缺这些键 ⇒ 读取时按缺省理解，无需迁移） ----
    /** `post` 种类（`REVERT_POST_KINDS`；open ⇒ null）。 */
    postKind: null,
    /** 收口原因（`approved` / `rejected` / `rejected-over-limit` / `ticket-stopped` / `chain-stopped` / `crashed-lazy` / `retried`…）。 */
    closeReason: null,
    /** 收口写盘失败 ⇒ `true`（`list` 标 `ring-close-pending`；⛔ 阻断任何推进）。 */
    closePending: false,
    /** 最近一次收口尝试时刻（ISO；失败后保留 ⇒ 可见「试过」）。 */
    closePendingAt: null,
    /** 环写者互斥锁（同环并发保护；`{holder, ticketId, chainId, at, expiresAt}`）。 */
    captureLock: null,
  }
}

/**
 * 环写者互斥锁是否**新鲜**（`expiresAt > nowMs`；空/坏 ⇒ 不新鲜）。
 * @param {unknown} lock `index.captureLock`
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isCaptureLockFresh(lock, nowMs = Date.now()) {
  if (!isObject(lock)) return false
  const expiresAt = Number(lock.expiresAt)
  return Number.isFinite(expiresAt) && expiresAt > Number(nowMs)
}

/**
 * 收口后的索引（**纯函数**；⛔ IO、⛔ 原地改入参）。
 *
 * @param {object} index 环索引（`emptyRevertIndex` 形状）
 * @param {{kind:'approved'|'rejected'|'stopped'|'crashed', reason?:string, at?:string,
 *          entries?:object, captureFailed?:object[]|null, pending?:boolean}} input
 *   `entries` 给了 ⇒ 用它替换（收口时现盘 post 快照）；不给 ⇒ 保留原 `entries`（拒/停/崩溃 ⇒ 不冻结 post）。
 * @returns {{ok:true, index:object, changed:boolean}|{ok:false, code:string, message:string}}
 */
export function closedRevertIndex(index, input = {}) {
  if (!isObject(index)) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'closedRevertIndex: index 必须是对象' }
  const i = isObject(input) ? input : {}
  const kind = asText(i.kind).trim()
  if (Object.values(REVERT_POST_KINDS).includes(kind) !== true) {
    return { ok: false, code: REVERT_CODES.BAD_INPUT, message: `closedRevertIndex: kind 必须是 ${Object.values(REVERT_POST_KINDS).join('|')}（实际 ${JSON.stringify(kind)}）` }
  }
  const at = asText(i.at).trim() === '' ? new Date().toISOString() : asText(i.at).trim()
  const approved = kind === REVERT_POST_FROZEN_KIND
  const next = {
    ...index,
    status: approved ? REVERT_UNIT_STATUS.CLOSED : REVERT_UNIT_STATUS.CLOSED_NO_POST,
    closedAt: at,
    postKind: kind,
    closeReason: asText(i.reason).trim() === '' ? kind : asText(i.reason).trim().slice(0, 200),
    closePending: i.pending === true,
    closePendingAt: i.pending === true ? at : null,
    // 写者已不在 ⇒ 环锁释放（收口后该环只读）
    captureLock: null,
  }
  if (isObject(i.entries) && approved) next.entries = i.entries
  if (Array.isArray(i.captureFailed)) next.captureFailed = i.captureFailed
  const changed = !(index.status === next.status
    && index.postKind === next.postKind
    && index.closeReason === next.closeReason
    && index.closedAt === next.closedAt
    && JSON.stringify(index.entries ?? {}) === JSON.stringify(next.entries ?? {}))
  return { ok: true, index: next, changed }
}

/** 索引是否已收口（`status !== 'open'`）。 */
export function isRevertUnitClosed(index) {
  if (!isObject(index)) return false
  return asText(index.status) !== REVERT_UNIT_STATUS.OPEN
}

/**
 * 登记一条 `pre`/`post`（纯函数；⛔ IO、⛔ 原地改入参）。
 * `pre` **first-write-wins**（同环多次写 ⇒ 首次写的原内容才是「环开工前」）；`post` 覆盖写（最后一版为准）。
 * @param {object} index `emptyRevertIndex` 形状
 * @param {{relPath:string, phase:'pre'|'post', existed:boolean, sha256?:string, bytes?:number, blob?:string|null, at?:string}} input
 * @returns {{ok:true, index:object, applied:boolean}|{ok:false, code:string, message:string}}
 */
/**
 * 环锁采用判定（**纯结构判定，⛔ IO**）：返回 `{ok:true, code, next, acquire}`。
 *
 * 规则（同环并发保护，fail-open）：已收口 ⇒ `ring-closed`；别人**新鲜**持锁 ⇒ `lock-foreign`；
 * 否则（空/过期/自己）⇒ `held` + `next.captureLock` 指向本 holder（`acquire:true` = 从无到有或接管过期锁）。
 * `takeover:true`（C6 起）⇒ 调用方**已判定写者交卷**（票到终局：approve/reject/崩溃惰性收口/停票）：
 * 同一次调用**接管**别人新鲜持有的锁（`code:'held'` + `acquire:true`），⛔ 留到「下一次动作」再夺
 * —— 否则票已终局的环会因写者的 `worker-<票号>` 锁（TTL 15min）一直 `lock-foreign`，`post` 永不冻结。
 * 写者仍在飞（`stop` 而未终局）时调用方**不传** `takeover` ⇒ 照样退避，⛔ 打断在飞写。
 * @param {object} index
 * @param {{holder:string, ticketId?:string, chainId?:string|null, now?:number, ttlMs?:number, takeover?:boolean}} input
 * @returns {{ok:true, code:string, next:object, acquire:boolean}}
 */
export function claimCaptureLockOf(index, input = {}) {
  const i = isObject(input) ? input : {}
  const doc = isObject(index) ? index : {}
  const holder = asText(i.holder).trim()
  const now = Number.isFinite(Number(i.now)) ? Number(i.now) : Date.now()
  const ttlMs = Number(i.ttlMs) > 0 ? Number(i.ttlMs) : REVERT_CAPTURE_LOCK_TTL_MS
  if (isRevertUnitClosed(doc) === true) return { ok: true, code: 'ring-closed', next: doc, acquire: false }
  const prior = isObject(doc.captureLock) ? doc.captureLock : null
  const priorHolder = prior === null ? '' : asText(prior.holder).trim()
  if (prior !== null && priorHolder !== holder && Number(prior.expiresAt) > now && i.takeover !== true) {
    return { ok: true, code: 'lock-foreign', next: doc, acquire: false }
  }
  const next = {
    ...doc,
    captureLock: {
      holder,
      ticketId: asText(i.ticketId).trim(),
      chainId: asText(i.chainId).trim() === '' ? null : asText(i.chainId).trim(),
      at: new Date(now).toISOString(),
      expiresAt: now + ttlMs,
    },
  }
  return { ok: true, code: 'held', next, acquire: true }
}


export function applyRevertEntry(index, input = {}) {
  const i = isObject(input) ? input : {}
  if (!isObject(index)) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'applyRevertEntry: index 必须是对象' }
  const rel = normalizeRevertRelPath(i.relPath)
  if (rel === null) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'applyRevertEntry: relPath 必须是工作区相对路径' }
  const phase = i.phase === 'post' ? 'post' : (i.phase === 'pre' ? 'pre' : '')
  if (phase === '') return { ok: false, code: REVERT_CODES.BAD_INPUT, message: "applyRevertEntry: phase 必须是 'pre'|'post'" }
  const existed = i.existed === true
  const sha = asText(i.sha256).trim().toLowerCase()
  if (existed && /^[0-9a-f]{64}$/.test(sha) !== true) {
    return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'applyRevertEntry: existed=true 时 sha256 必须是 64 位十六进制' }
  }
  const entries = { ...(isObject(index.entries) ? index.entries : {}) }
  const key = revertPathKeyOf(rel)
  const current = isObject(entries[key]) ? entries[key] : { pre: null, post: null }
  if (phase === 'pre' && isObject(current.pre)) {
    return { ok: true, index, applied: false } // first-write-wins
  }
  const row = existed
    ? {
      existed: true,
      sha256: sha,
      bytes: Number.isFinite(Number(i.bytes)) ? Number(i.bytes) : 0,
      blob: asText(i.blob) === '' ? sha : asText(i.blob),
      at: asText(i.at),
    }
    : { existed: false, sha256: null, bytes: 0, blob: null, at: asText(i.at) }
  entries[key] = { ...current, relPath: rel, [phase]: row }
  return { ok: true, index: { ...index, entries }, applied: true }
}

/**
 * 原子写环索引（`units/<ringKey>/index.json`；唯一临时名 → rename → 失败清临时件，见 `atomic-write.js`）。
 * @param {string} workspace
 * @param {string} ringKey
 * @param {object} index
 * @returns {Promise<{ok:true, path:string}|{ok:false, code:string, message:string}>}
 */
export async function writeRevertIndex(workspace, ringKey, index) {
  const paths = revertUnitPathsOf(workspace, ringKey)
  if (paths.ok !== true) return paths
  if (!isObject(index)) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'writeRevertIndex: index 必须是对象' }
  try {
    await writeJsonAtomic(paths.indexPath, index)
    return { ok: true, path: paths.indexPath }
  } catch (error) {
    return { ok: false, code: REVERT_CODES.WRITE_FAILED, message: `writeRevertIndex 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/**
 * 原子写单元元数据（`units/<ringKey>/meta.json`；`scanGlobs` 落这里 —— 口径①零账本键）。
 * @param {string} workspace
 * @param {string} ringKey
 * @param {{scanGlobs?:string[], [key:string]:unknown}} meta
 * @returns {Promise<{ok:true, path:string}|{ok:false, code:string, message:string}>}
 */
export async function writeRevertUnitMeta(workspace, ringKey, meta) {
  const paths = revertUnitPathsOf(workspace, ringKey)
  if (paths.ok !== true) return paths
  const body = isObject(meta) ? meta : {}
  try {
    await writeJsonAtomic(paths.metaPath, {
      ...body,
      schemaVersion: REVERT_INDEX_SCHEMA_VERSION,
      ringKey: asText(ringKey).trim(),
      scanGlobs: Array.isArray(body.scanGlobs) ? body.scanGlobs.filter((g) => typeof g === 'string' && g.trim() !== '') : [],
    })
    return { ok: true, path: paths.metaPath }
  } catch (error) {
    return { ok: false, code: REVERT_CODES.WRITE_FAILED, message: `writeRevertUnitMeta 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 读环索引（缺失 ⇒ `{ok:true, exists:false, index:null}`；解析失败 ⇒ 结构化失败；⛔ 抛）。 */
export function readRevertIndex(workspace, ringKey) {
  const paths = revertUnitPathsOf(workspace, ringKey)
  if (paths.ok !== true) return paths
  let raw
  try {
    raw = readFileSync(paths.indexPath, 'utf8')
  } catch {
    return { ok: true, exists: false, index: null, path: paths.indexPath }
  }
  try {
    const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
    if (!isObject(parsed)) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: `环索引不是对象：${paths.indexPath}`, path: paths.indexPath }
    return { ok: true, exists: true, index: parsed, path: paths.indexPath }
  } catch (error) {
    return { ok: false, code: REVERT_CODES.BAD_INPUT, message: `环索引解析失败：${error instanceof Error ? error.message : String(error)}`, path: paths.indexPath }
  }
}

/** 列全部回退单元键（目录名白名单过滤；目录缺失 ⇒ `[]`；永不抛）。 */
export function listRevertUnitKeys(workspace) {
  const layout = revertLayoutOf(workspace)
  if (layout === null) return []
  try {
    return readdirSync(layout.unitsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() === true)
      .map((entry) => entry.name)
      .filter((name) => isSafeRingKey(name))
      .sort()
  } catch {
    return []
  }
}

/**
 * 删一个单元（C7 保留面用；⚠ blob 引用计数不在本模块 —— 调用方必须自行核对 blob 引用后再删 blob）。
 * **只删 `units/<ringKey>/`**；非环键/穿越一律拒（⛔ 删到工作区外）。
 * @param {string} workspace
 * @param {string} ringKey
 * @returns {{ok:true, removed:string}|{ok:false, code:string, message:string}}
 */
export function removeRevertUnit(workspace, ringKey) {
  const layout = revertLayoutOf(workspace)
  if (layout === null) return { ok: false, code: REVERT_CODES.BAD_INPUT, message: 'removeRevertUnit: workspace 必须是非空字符串' }
  const paths = revertUnitPathsOf(workspace, ringKey)
  if (paths.ok !== true) return paths
  const target = resolve(paths.dir)
  const unitsRoot = resolve(layout.unitsDir)
  if (!target.startsWith(`${unitsRoot}${platformSep()}`)) {
    return { ok: false, code: REVERT_CODES.BAD_INPUT, message: `removeRevertUnit: 目标不在 units 根下（${target}）` }
  }
  try {
    rmSync(target, { recursive: true, force: true })
    return { ok: true, removed: target }
  } catch (error) {
    return { ok: false, code: REVERT_CODES.WRITE_FAILED, message: `removeRevertUnit 失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** 内容 sha256（hex；buffer 形式，二进制安全 —— 文档/图片/场景一视同仁）。 */
export function sha256OfBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}
