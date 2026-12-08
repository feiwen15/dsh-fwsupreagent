/**
 * docs-tidy.js — 早期版本 / 0.6.30：代码级里程碑「参考文档整理」。
 *
 * 按用户要求（lead 原文）
 * 口径裁决（lead 早期，见 `口径/记忆与档案口径.md` §8.4）：
 *  1) 同类「最新 N」排序 = **文件名倒序**（tie-break = mtime 倒序）；N=settings.docsTidyKeepLatest 默认 1；
 *  2) `restart-dsh.md` **固定保留**（settings 只能额外 keep，不能把它移走）；
 *  3) 只处理 `<workspace>/docs/` **顶层** `.md`（不递归 `docs/归档/`；目录缺失/0 文件 ⇒ no-op）；
 *  4) 历史文档移动到 `<workspace>/docs/归档/<YYYY-MM-DD>/`（本地日期；now 可注入便于测试）；
 * 同名已存在 ⇒ `-2`/`-3` 后缀，**绝不覆盖**；
 *  5) 归档目录 README.md 存在则**追加**一段（日期/规则/映射表），不存在新建；
 *  6) **只移动、不删除**；移动前 `path.relative` 校验源/目标都在 workspace 内（越界 ⇒ skipped）；
 *  7) 幂等：第二次运行无新移动 ⇒ archived=[]（不重写 README）；fail-soft：单文件失败进 skipped，永不抛；
 *  8)  **scope 源文档硬保护**：计划阶段跳过任何
 *     `state.scopes[].sourcePath` 指向的 `docs/` 顶层 `.md`（与 `settings.docsTidyKeep` 并集；
 *     ⛔ 不新增 settings 键）——源文档被归档会导致收口门 source-unavailable（已实证，见 早期版本b 立项卡）。
 *  9)  **`docs/设置口径.md` 固定保留**（与 restart-dsh.md 并列）：
 * 该文档由 `host/settings-catalog.js#renderSettingsDoc()` 确定性生成、被 m78-11/m78-12 锁定为「设置
 * 单一来源文档」；其分类是「其它」，按 ②/旧规则会被自动归档（早期版本链终态 milestone docs/tidy 实证：
 *     events `早期` archived=["设置口径.md"]）⇒ 文档缺失使 m78-11/12 假红（非代码
 * 回归）。⇒ 纳入 `DOCS_FIXED_KEEP`，任何分类都不自动归档（settings.docsTidyKeep 只能额外加保留）。
 * 10)  **授权/口径/流程类文档代码级硬保护**：
 *     `docs/` 顶层「`授权范围-*`」「`任务流程口径-*`」「名称含「口径」」「`公告变更记录*`」文档**任何分类
 * 都不自动归档**（清单=`DOCS_PROTECTED_PREFIXES`+`DOCS_PROTECTED_INCLUDE_MARKERS`，单一来源可扩展；
 * 判定唯一入口=`isDocsProtectedName`）。与 ②`DOCS_FIXED_KEEP` / ⑧ scope 源文档保护 / settings.docsTidyKeep
 *     **取并集**（不是替换；⛔ 不新增 settings 键）。真机事故（早期）：链终态里程碑把
 *     `内部文档` 归档（events `早期` kind=docs/tidy
 *     cause=chain-terminal archived=["任务流程口径-早期-早期版本.md"]）⇒ A1 测试 10 红
 *     （a1-doc-1..8/a1-ptr-3/a1-term-1）；该类文档是流程/授权单一来源，被归档即破坏引用。
 *
 * 分层：`classifyDocsCategory`/`collectScopeSourceDocNames`/`planDocsTidy` 是**纯函数**（只算不写）；
 * `readDocsEntries`（含读 `.superagent/state.json` 取 scope 源文档保护名单）/`applyDocsTidy` 才做 IO
 * （fs/promises；测试用 mkdtemp 临时 workspace）。
 * 零 `@deepseek-ai/*` import。
 */
import { copyFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { textOf } from './status-normalize.js'
import { SUPERAGENT_DIR } from './workspace-root.js'
// 早期版本 R7-B2：路径包含单源（R2-19；旧 insideWorkspace 实现删除）。
import { isPathWithinRelative as insideWorkspace } from './path-containment.js'

/** docs 子目录名（workspace-relative）。 */
const DOCS_DIR = 'docs'
/** 归档子目录名（docs 下）。 */
const DOCS_ARCHIVE_DIR = '归档'
/** 归档 README 文件名。 */
const DOCS_ARCHIVE_README = 'README.md'
/**
 * 固定保留文件（settings.docsTidyKeep 只能额外保留，不能移除它们）。
 *
 * `设置口径.md`：由 `host/settings-catalog.js#renderSettingsDoc()` 按
 * `board.js#SETTINGS_RULES` 确定性生成，并被 m78-11/m78-12 锁定为「设置单一来源文档」；分类为「其它」，
 * 旧规则下会被自动归档（早期版本链终态 milestone docs/tidy 实证：events `早期`
 * archived=["设置口径.md"] ⇒ m78-11/12 因文件缺失假红，非代码回归）。⇒ 固定保留，防再次被归档。
 */
export const DOCS_FIXED_KEEP = Object.freeze(['restart-dsh.md', '设置口径.md'])
/**
 * 授权/口径/流程类文档族的**硬保护前缀清单**（代码级、单一来源、可扩展）。
 *
 * - `授权范围-*`：授权范围/授权文档（当前批授权源，被归档即丢授权依据）；
 * - `任务流程口径-*`：流程口径单一来源（真机事故文档族，见文件头 10）；
 * - `公告变更记录*`：公告变更台账（越归档越难追溯）。
 *
 * 新增文档族 ⇒ 只改本常量（判定入口唯一＝`isDocsProtectedName`；⛔ 不新增 settings 键）。
 */
export const DOCS_PROTECTED_PREFIXES = Object.freeze(['授权范围-', '任务流程口径-', '公告变更记录'])
/**
 * 硬保护**文件名包含标记**清单：覆盖「口径对照-*」「设置口径.md」「施工口径-*」等
 * 一切名称含「口径」的 docs 顶层 `.md`（口径类文档=规则/表述单一来源，任何分类都不自动归档）。
 */
export const DOCS_PROTECTED_INCLUDE_MARKERS = Object.freeze(['口径'])
/** docs tidy 设置默认值（关闭态；本工作区由 lead 装后置 true）。 */
const DOCS_TIDY_DEFAULTS = Object.freeze({
  docsTidyEnabled: false,
  docsTidyKeepLatest: 1,
  docsTidyKeep: Object.freeze([]),
})
/** 同类自动保留 N 的上限（与 board.js SETTINGS_RULES 的 int 0–10 对齐）。 */
const DOCS_TIDY_MAX_LATEST = 10
/** settings.docsTidyKeep 上限（项数 / 单项字符数；与 board.js stringList 规则对齐）。 */
const DOCS_TIDY_MAX_KEEP = 50
const DOCS_TIDY_MAX_KEEP_NAME = 200

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isMarkdownName = (name) => /\.md$/i.test(name)

/**
 * 纯函数：docs 顶层 `.md` 文件名是否属「授权/口径/流程类」**代码级硬保护**
 * （任何分类都不自动归档；单一来源判定，`planDocsTidy` 只经此函数）。
 *
 * 口径：前缀命中 `DOCS_PROTECTED_PREFIXES`（授权范围-/任务流程口径-/公告变更记录）或
 * 文件名包含 `DOCS_PROTECTED_INCLUDE_MARKERS`（口径）；非 `.md`/空名 ⇒ false。
 * 与 `DOCS_FIXED_KEEP` + scope sourcePath 保护（M7）+ settings.docsTidyKeep **取并集**。
 *
 * @param {string} name 文件名（basename）
 * @returns {boolean}
 */
export function isDocsProtectedName(name) {
  const base = textOf(name)
  if (base === '' || !isMarkdownName(base)) return false
  for (const prefix of DOCS_PROTECTED_PREFIXES) {
    if (base.startsWith(prefix)) return true
  }
  for (const marker of DOCS_PROTECTED_INCLUDE_MARKERS) {
    if (base.includes(marker)) return true
  }
  return false
}

/**
 * 从 `state.scopes[].sourcePath` 收集 **docs 顶层 `.md` 文件名**
 * （纯函数；计划阶段硬保护名单）。
 *
 * 归一/安全口径：只认**本工作区 `docs/<name>.md`（顶层，不递归 `docs/归档/`）**：
 *  - 相对路径（`docs/x.md` / `docs\\x.md`）直接归一；
 *  - 绝对路径（真实 state 的常见形态，如 `E:\\ws\\docs\\x.md`）需传 `workspace` 才能判定归属：
 *    `path.relative(workspace, sourcePath)` 落在 `docs/` 顶层才算（工作区外/越界 ⇒ 忽略）；
 *  - 非 `.md`、子目录、`..` 越界 ⇒ 一律忽略（不误保护其它文件）。
 *
 * @param {object} state 本工作区 state（可为 undefined/非法 ⇒ 空集）
 * @param {string} [workspace] 本工作区（绝对 sourcePath 归一用；缺省时绝对路径忽略）
 * @returns {Set<string>} docs 顶层文件名集合
 */
export function collectScopeSourceDocNames(state, workspace = '') {
  const names = new Set()
  const workspaceText = textOf(workspace)
  const scopes = Array.isArray(state?.scopes) ? state.scopes : []
  for (const scope of scopes) {
    if (!isObject(scope)) continue
    const raw = textOf(scope.sourcePath)
    if (raw === '') continue
    let relativeText = ''
    if (isAbsolute(raw)) {
      // 绝对路径：只有落在本工作区内的才可能对应本区 docs 顶层文件。
      if (workspaceText === '') continue
      const rel = relative(resolve(workspaceText), resolve(raw))
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
      relativeText = rel
    } else {
      relativeText = raw
    }
    const parts = relativeText.replace(/\\/g, '/').split('/').filter((part) => part !== '' && part !== '.')
    if (parts.length !== 2 || parts[0] !== DOCS_DIR) continue
    const name = parts[1]
    if (name === '..' || name.includes('..') || /[\\/]/.test(name)) continue
    if (!isMarkdownName(name)) continue
    names.add(name)
  }
  return names
}

/**
 * 读 `<workspace>/.superagent/state.json` 的 scope 源文档保护名单（只读；缺失/损坏 ⇒ 空集；永不抛）。
 * @param {string} workspace
 * @returns {Promise<Set<string>>}
 */
async function readScopeSourceDocNames(workspace) {
  const base = textOf(workspace)
  if (base === '') return new Set()
  try {
    const raw = await readFile(join(base, SUPERAGENT_DIR, 'state.json'), 'utf8')
    return collectScopeSourceDocNames(JSON.parse(raw), base)
  } catch {
    return new Set()
  }
}

/**
 * 分类：验收-* / 设计-* / 计划-* / 口径对照* / 其它（纯函数）。
 * @param {string} name 文件名（basename）
 * @returns {'验收'|'设计'|'计划'|'口径对照'|'其它'}
 */
export function classifyDocsCategory(name) {
  const base = textOf(name)
  if (base.startsWith('验收-')) return '验收'
  if (base.startsWith('设计-')) return '设计'
  if (base.startsWith('计划-')) return '计划'
  if (base.startsWith('口径对照')) return '口径对照'
  return '其它'
}

/**
 * 归一台账设置（防御式；非法值回落默认，永不抛）。
 * @param {object} [settings] `.superagent/settings.json` 解析结果（可含嵌套；只认顶层三键）
 * @returns {{enabled:boolean, keepLatest:number, keep:string[]}}
 */
export function normalizeDocsTidySettings(settings) {
  const source = isObject(settings) ? settings : {}
  const enabled = source.docsTidyEnabled === true
  const latestRaw = source.docsTidyKeepLatest
  const keepLatest = Number.isInteger(latestRaw) && latestRaw >= 0 && latestRaw <= DOCS_TIDY_MAX_LATEST
    ? latestRaw
    : DOCS_TIDY_DEFAULTS.docsTidyKeepLatest
  const keep = []
  const pushKeep = (value) => {
    const name = textOf(value)
    if (name === '' || name.length > DOCS_TIDY_MAX_KEEP_NAME) return
    if (keep.length >= DOCS_TIDY_MAX_KEEP) return
    if (!keep.includes(name)) keep.push(name)
  }
  const rawKeep = source.docsTidyKeep
  if (Array.isArray(rawKeep)) {
    for (const item of rawKeep) pushKeep(item)
  } else if (typeof rawKeep === 'string') {
    // 手写 settings.json 允许逗号分隔字符串（API 的 stringList 会归一成数组）。
    for (const part of rawKeep.split(',')) pushKeep(part)
  }
  return { enabled, keepLatest, keep }
}

/** 文件名倒序（纯字典序；tie-break 用 mtime 倒序）。 */
function compareNameDesc(a, b) {
  if (a.name !== b.name) return a.name < b.name ? 1 : -1
  const am = Number.isFinite(a.mtime) ? a.mtime : 0
  const bm = Number.isFinite(b.mtime) ? b.mtime : 0
  return bm - am
}

/**
 * 纯函数：根据 docs 顶层条目算整理计划（不碰磁盘）。
 *
 * 保留集 =（各分类最新 N，N=settings.docsTidyKeepLatest）∪ settings.docsTidyKeep（精确名）∪ 固定 restart-dsh.md
 *          ∪ **scope 源文档硬保护**（`entry.scopeSource === true`，由 `readDocsEntries` 从
 *          `state.scopes[].sourcePath` 标注；早期版本b R2 M7）
 *          ∪ **授权/口径/流程类文档硬保护**（`isDocsProtectedName`，早期版本 D2；任何分类都不归档）：
 * 其它分类不自动保留（只能靠显式 keep / 固定名 / scope 源文档保护 / 授权口径流程类保护）。
 *
 * 顺序（只影响 kept 的 reason 标签，均不归档）：fixed → scope → protected → keep → latest/其它。
 *
 * @param {Array<{name:string, mtime?:number, scopeSource?:boolean}>} entries docs 顶层文件条目（目录不存在/空数组 ⇒ 空计划）
 * @param {object} [settings]
 * @returns {{ok:boolean, kept:Array<{name:string,category:string,reason:string}>, archived:Array<{name:string,category:string,mtime:number}>, keepLatest:number, keep:string[], fixedKeep:string[]}}
 */
export function planDocsTidy(entries, settings) {
  const config = normalizeDocsTidySettings(settings)
  const files = (Array.isArray(entries) ? entries : [])
    .filter((entry) => isObject(entry) && typeof entry.name === 'string' && isMarkdownName(entry.name))
    .map((entry) => ({
      name: entry.name,
      mtime: Number.isFinite(entry.mtime) ? entry.mtime : 0,
      category: classifyDocsCategory(entry.name),
      // 早期版本b R2 M7：scope 源文档标记（readDocsEntries 依 state.scopes[].sourcePath 打标）。
      scopeSource: entry.scopeSource === true,
    }))
  const kept = []
  const archived = []
  const fixedKeep = [...DOCS_FIXED_KEEP]
  const keepSet = new Set(config.keep)
  const fixedSet = new Set(fixedKeep)
  const latestBuckets = new Map()
  for (const file of files) {
    if (fixedSet.has(file.name)) {
      kept.push({ name: file.name, category: file.category, reason: 'fixed' })
      continue
    }
    // 硬保护：scope 源文档**任何分类都不归档**（与 docsTidyKeep 并集；防 source-unavailable）。
    if (file.scopeSource) {
      kept.push({ name: file.name, category: file.category, reason: 'scope' })
      continue
    }
    // 硬保护：授权/口径/流程类文档**任何分类都不归档**（与 fixed/scope/keep 并集）。
    if (isDocsProtectedName(file.name)) {
      kept.push({ name: file.name, category: file.category, reason: 'protected' })
      continue
    }
    if (keepSet.has(file.name)) {
      kept.push({ name: file.name, category: file.category, reason: 'keep' })
      continue
    }
    // 其它分类不自动保留。
    if (file.category === '其它') {
      archived.push({ name: file.name, category: file.category, mtime: file.mtime })
      continue
    }
    const bucket = latestBuckets.get(file.category) ?? []
    bucket.push(file)
    latestBuckets.set(file.category, bucket)
  }
  for (const [category, bucket] of latestBuckets) {
    bucket.sort(compareNameDesc)
    for (let index = 0; index < bucket.length; index += 1) {
      const file = bucket[index]
      if (index < config.keepLatest) kept.push({ name: file.name, category, reason: 'latest' })
      else archived.push({ name: file.name, category, mtime: file.mtime })
    }
  }
  kept.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  archived.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return { ok: true, kept, archived, keepLatest: config.keepLatest, keep: config.keep, fixedKeep }
}

/**
 * 读 `<workspace>/docs/` 顶层 `.md` 条目（只读；目录缺失/不可读 ⇒ []；永不抛）。
 * 不递归：`docs/归档/` 是目录，不在条目里。
 *
 * 早期版本b / 0.6.41 环2：同时读 `<workspace>/.superagent/state.json`，把
 * `state.scopes[].sourcePath` 指向的 docs 顶层文档条目标 `scopeSource: true`（计划阶段硬保护；
 * 读不到/损坏 ⇒ 不保护任何文件，fail-soft）。
 *
 * @param {string} workspace
 * @returns {Promise<Array<{name:string, mtime:number, scopeSource?:boolean}>>}
 */
export async function readDocsEntries(workspace) {
  const base = textOf(workspace)
  if (base === '') return []
  const dir = join(base, DOCS_DIR)
  const protectedNames = await readScopeSourceDocNames(base)
  try {
    const items = await readdir(dir, { withFileTypes: true })
    const rows = []
    for (const item of Array.isArray(items) ? items : []) {
      const name = typeof item?.name === 'string' ? item.name : ''
      if (name === '' || !isMarkdownName(name)) continue
      if (typeof item.isFile === 'function' && item.isFile() === false) continue
      let mtime = 0
      try {
        const info = await stat(join(dir, name))
        if (typeof info?.isFile === 'function' && info.isFile() === false) continue
        mtime = Number.isFinite(info?.mtimeMs) ? info.mtimeMs : 0
      } catch {
        mtime = 0
      }
      rows.push({
        name,
        mtime,
        ...(protectedNames.has(name) ? { scopeSource: true } : {}),
      })
    }
    return rows
  } catch {
    return []
  }
}

import { localDateOf } from './time.js'
/** 本地日期 `YYYY-MM-DD`（单源 = time.js#localDateOf；早期版本 R7-B2 / M-03 re-export 保持 API）。 */
export { localDateOf }


/** 生成不覆盖的目标文件名：`a.md` 已存在 ⇒ `a-2.md` ⇒ `a-3.md`… */
function freeTargetName(destDir, name, taken) {
  const suffixIndex = name.toLowerCase().endsWith('.md') ? name.length - 3 : name.length
  const stem = name.slice(0, suffixIndex)
  const ext = name.slice(suffixIndex)
  let candidate = name
  let counter = 1
  while (taken.has(candidate)) {
    counter += 1
    candidate = `${stem}-${counter}${ext}`
  }
  taken.add(candidate)
  return candidate
}

/** 归档 README 段（日期/规则/映射表）。 */
function readmeSection(dateDir, rows) {
  const lines = [
    `## ${dateDir} 参考文档整理（docs tidy）`,
    '',
    '- 触发：里程碑（顶层工单终态 / 链终态；环级工单不触发）。',
    '- 规则：`docs/` 顶层同类保留最新 N（N=settings.docsTidyKeepLatest；文件名倒序，tie-break=mtime 倒序）；`restart-dsh.md`/`设置口径.md` 固定保留；**授权/口径/流程类文档代码级硬保护（`授权范围-*`/`任务流程口径-*`/名称含「口径」/`公告变更记录*`，任何分类都不归档）**；`settings.docsTidyKeep` 额外保留；**`state.scopes[].sourcePath` 指向的 docs 顶层文档硬保护（不归档）；其它全部归档**。**只移动、不删除、幂等**。',
    '',
    '| 原文件 | 归档为 | 分类 |',
    '|---|---|---|',
  ]
  for (const row of rows) lines.push(`| ${row.name} | ${row.target} | ${row.category} |`)
  lines.push('')
  return lines.join('\n')
}

/**
 * 执行整理计划：把 `plan.archived` 里的文件移动到 `docs/归档/<本地日期>/`（只移不删；fail-soft）。
 *
 * @param {string} workspace
 * @param {object} plan planDocsTidy 的返回值
 * @param {{now?:Date|string|number, deps?:object}} [options] now 可注入（测试固定日期）；deps 供测试注入 fs
 * @returns {Promise<{ok:boolean, kept:Array, archived:Array<{name:string,to:string,category:string,target:string}>, skipped:Array<{name:string,reason:string,message?:string}>, dateDir:string|null}>}
 */
export async function applyDocsTidy(workspace, plan, options = {}) {
  const deps = isObject(options?.deps) ? options.deps : {}
  const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
  const writeFileFn = typeof deps.writeFile === 'function' ? deps.writeFile : writeFile
  const mkdirFn = typeof deps.mkdir === 'function' ? deps.mkdir : mkdir
  const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
  const renameFn = typeof deps.rename === 'function' ? deps.rename : rename
  const copyFileFn = typeof deps.copyFile === 'function' ? deps.copyFile : copyFile
  const unlinkFn = typeof deps.unlink === 'function' ? deps.unlink : unlink
  const empty = { ok: false, kept: [], archived: [], skipped: [], dateDir: null }
  const base = textOf(workspace)
  if (base === '') return { ...empty, skipped: [{ name: '', reason: 'no-workspace' }] }
  const root = resolve(base)
  const planned = isObject(plan) && Array.isArray(plan.archived) ? plan.archived : []
  const result = {
    ok: true,
    kept: isObject(plan) && Array.isArray(plan.kept) ? plan.kept : [],
    archived: [],
    skipped: [],
    dateDir: null,
  }
  if (planned.length === 0) return result // 幂等：无新移动 ⇒ no-op（不建目录、不写 README）
  const dateDirName = localDateOf(options?.now)
  const docsDir = join(root, DOCS_DIR)
  const archiveDir = join(docsDir, DOCS_ARCHIVE_DIR)
  const destDir = join(archiveDir, dateDirName)
  const taken = new Set()
  try {
    await mkdirFn(destDir, { recursive: true })
    // 目标目录已有文件 ⇒ 预置重名集合（同名 ⇒ -2/-3 后缀，绝不覆盖）。
    try {
      const existing = await readdirFn(destDir)
      for (const name of Array.isArray(existing) ? existing : []) taken.add(name)
    } catch { /* 空目录/不可读 ⇒ 无重名 */ }
    for (const entry of planned) {
      try {
        if (!isObject(entry) || !isMarkdownName(textOf(entry.name))) {
          result.skipped.push({ name: isObject(entry) ? String(entry.name ?? '') : '', reason: 'bad-entry' })
          continue
        }
        const name = entry.name
        // 只允许 docs 顶层的裸文件名（不得带目录/上级跳转）。
        if (name !== textOf(name) || /[\\/]/.test(name)) {
          result.skipped.push({ name, reason: 'outside-workspace' })
          continue
        }
        const source = resolve(join(docsDir, name))
        if (!insideWorkspace(root, source)) {
          result.skipped.push({ name, reason: 'outside-workspace' })
          continue
        }
        const target = freeTargetName(destDir, name, taken)
        const destination = resolve(join(destDir, target))
        if (!insideWorkspace(root, destination)) {
          result.skipped.push({ name, reason: 'outside-workspace' })
          continue
        }
        let moved = false
        try {
          await renameFn(source, destination)
          moved = true
        } catch (error) {
          // 跨卷等 rename 失败 ⇒ copy+unlink 兜底（仍是"移动"，不是删除源内容）。
          try {
            await copyFileFn(source, destination)
            await unlinkFn(source)
            moved = true
          } catch (fallbackError) {
            result.skipped.push({ name, reason: 'move-failed', message: String(fallbackError ?? error) })
          }
        }
        if (!moved) continue
        const category = classifyDocsCategory(name)
        result.archived.push({ name, to: relative(root, destination), category, target })
      } catch (error) {
        result.skipped.push({ name: isObject(entry) ? String(entry.name ?? '') : '', reason: 'move-failed', message: String(error) })
      }
    }
    if (result.archived.length > 0) {
      // README：存在则追加，不存在新建（每轮一段；同一天多次里程碑追加多段）。
      const readmePath = join(destDir, DOCS_ARCHIVE_README)
      let existing = ''
      try {
        existing = await readFileFn(readmePath, 'utf8')
      } catch {
        existing = ''
      }
      const section = readmeSection(dateDirName, result.archived)
      const content = existing.trim() === ''
        ? `# 归档 ${dateDirName}\n\n${section}`
        : `${existing.replace(/\s+$/, '')}\n\n${section}`
      try {
        await writeFileFn(readmePath, content, 'utf8')
      } catch (error) {
        result.skipped.push({ name: DOCS_ARCHIVE_README, reason: 'readme-write-failed', message: String(error) })
      }
      result.dateDir = relative(root, destDir)
    }
    return result
  } catch (error) {
    return { ...empty, skipped: [{ name: '', reason: 'internal', message: String(error) }] }
  }
}
