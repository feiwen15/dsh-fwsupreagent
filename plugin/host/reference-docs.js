/**
 * reference-docs.js — 「项目参考文档」模块数据源（只读链接元数据；不读正文、不做渲染）。
 *
 * 早期版本既有口径（按用户要求裁决）：
 *   「档案页 →『项目参考文档』模块（单独模块只给链接，点击打开文件，不做全量渲染）」
 *   ⇒ 后端只产出**链接元数据**（标签/相对路径/是否存在/字节/更新时间），客户端渲染成链接列表并打开文件。
 *
 * 早期版本 R2 追加**置顶必读区**（固定组序 A→C→D→E，
 * 置顶于其余既有扫描顺序 root→convention→docs→archive 之前；组顺序与文件清单**单一来源在本文件**，
 * 面板 `client.js` 与 `memory.js#refreshIndex` 的「项目参考文档（必读）」区共用）：
 *   A 组 = `.superagent/公告.md` + `.superagent/prompts/env.md` + `.superagent/prompts/habits.md`
 *   C 组 = memory 七槽位（`.superagent/memory/` 下的 索引/介绍/总纲/状态/流程/历史/待办）
 *   D 组 = `.superagent/tmp/PAUSE_STATE.md` + `.superagent/tmp/交接/`（最新一份 .md 交接）+ `docs/授权范围-*.md`
 *   E 组 = 用户级 AGENTS / 技术记忆：**只列路径 pointer**，⛔ 不跨区读内容（exists=null 表示"未核"，
 * 不伪造存在性，也不返回 bytes/updatedAt）。
 *
 * 判据（H3）：置顶文件存在时列链接、缺失时 `exists:false`（UI 显示「缺失」）不伪造；
 * 置顶组内顺序固定；置顶行永不被 `limits.references` 截断；E 组只有路径。
 *
 * 零 `@deepseek-ai/*` import；读失败只跳过（不抛）；只读（existsSync/readdirSync/statSync 元数据）。
 */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isNonEmptyString as isText } from './status-normalize.js'
import { SUPERAGENT_DIR, TMP_DIR, workspaceKeyOf } from './workspace-root.js'
// 早期版本 R9/H2 [R4-07]：存档目录解析**单源** = archive-store.archiveSettingsOf（settings.archiveDir 生效）。
import { archiveSettingsOf } from './archive-store.js'

/** 每个目录最多列出条数（控制看板体积）。 */
const REFERENCE_LIMITS = Object.freeze({ docs: 40, archives: 20, references: 80 })

/** 置顶必读组顺序（H3 定稿：A→C→D→E）。 */
export const REQUIRED_REFERENCE_GROUP_ORDER = Object.freeze(['A', 'C', 'D', 'E'])

/** 分组中文标签（面板分组头 + 索引置顶区共用；组序仍以 REQUIRED_REFERENCE_GROUP_ORDER 为准）。 */
export const REFERENCE_GROUP_LABELS = Object.freeze({
  A: 'A · 项目公告与环境口径',
  C: 'C · 项目档案七槽位',
  D: 'D · 暂停 / 交接 / 授权范围',
  E: 'E · 用户级 AGENTS / 技术记忆（仅路径 pointer）',
  root: '根目录',
  convention: '口径',
  docs: 'docs',
  archive: '存档',
})

/** 既有扫描组（置顶组之后）的固定顺序；未登记组按 99 追加。 */
export const REQUIRED_REFERENCE_LEGACY_ORDER = Object.freeze(['root', 'convention', 'docs', 'archive'])

/**
 * 置顶组文件清单（workspace 相对路径；**唯一来源**）。
 *  - A 组：项目公告 + 提示词三层 env/habits（用户在对话中先读的必读项）。
 *  - C 组：memory 七槽位（顺序固定 = `memory.js#MEMORY_SLOTS` 的对外顺序；文件名与默认槽位文件一致）。
 *  - D 组：暂停状态 + 最新交接（目录取 mtime 最新 .md）+ 授权范围文档（glob，按 mtime 倒序）。
 */
const REQUIRED_FILES = Object.freeze({
  A: Object.freeze([
    Object.freeze({ path: `${SUPERAGENT_DIR}/公告.md`, label: '项目公告' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/prompts/env.md`, label: '环境限制（env）' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/prompts/habits.md`, label: '用户习惯（habits）' }),
  ]),
  C: Object.freeze([
    Object.freeze({ path: `${SUPERAGENT_DIR}/memory/索引.md`, label: '索引' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/memory/介绍.md`, label: '介绍' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/memory/总纲.md`, label: '总纲' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/memory/状态.md`, label: '状态' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/memory/流程.md`, label: '流程' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/memory/历史.md`, label: '历史' }),
    Object.freeze({ path: `${SUPERAGENT_DIR}/memory/待办.md`, label: '待办' }),
  ]),
  D: Object.freeze([
    Object.freeze({ path: `${TMP_DIR}/PAUSE_STATE.md`, label: '暂停状态（PAUSE_STATE）', kind: 'file' }),
    Object.freeze({ dir: `${TMP_DIR}/交接`, label: '最新交接', kind: 'latest-in-dir' }),
    Object.freeze({ dir: 'docs', pattern: /^授权范围-.*\.md$/i, labelPrefix: '授权范围', kind: 'glob' }),
  ]),
})

/** 绝对路径 → workspace 相对路径（统一 `/` 分隔，便于客户端拼 file:// 链接）。 */
function relativeOf(workspace, absolute) {
  try {
    return relative(workspace, absolute).split(/[\\/]+/).join('/')
  } catch {
    return absolute
  }
}

/** 统一 `/` 分隔（E 组跨区绝对路径同样只用 `/`，客户端不拼 file:// 打开）。 */
function slashPath(value) {
  return String(value ?? '').split(/[\\/]+/).join('/')
}

/** 文件元数据（存在才返回；读失败 ⇒ undefined）。 */
function metaOf(workspace, absolute, label, group) {
  try {
    if (!existsSync(absolute)) return undefined
    const stat = statSync(absolute)
    if (!stat.isFile()) return undefined
    return {
      id: relativeOf(workspace, absolute),
      label,
      path: relativeOf(workspace, absolute),
      absolutePath: absolute,
      group,
      groupLabel: REFERENCE_GROUP_LABELS[group] ?? group,
      // 既有扫描组排在置顶 A/C/D/E 之后（客户端按 pinned/groupOrder/组序稳定渲染）。
      groupOrder: REQUIRED_REFERENCE_LEGACY_ORDER.indexOf(group) + REQUIRED_REFERENCE_GROUP_ORDER.length,
      pinned: false,
      kind: 'file',
      exists: true,
      bytes: stat.size,
      updatedAt: new Date(stat.mtimeMs).toISOString(),
    }
  } catch {
    return undefined
  }
}

/** 列目录下 `.md` 文件（按 mtime 倒序；失败 ⇒ []）。 */
function listMarkdown(dir, limit) {
  try {
    if (!existsSync(dir)) return []
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name))
      .map((entry) => {
        const absolute = join(dir, entry.name)
        let mtimeMs = 0
        try { mtimeMs = statSync(absolute).mtimeMs } catch { /* skip */ }
        return { name: entry.name, absolute, mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    return entries.slice(0, Math.max(0, limit))
  } catch {
    return []
  }
}

/** 解析 DSH 用户目录（E 组 pointer 用；显式 homeDir > env DSH_HOME > ~/.dsh；永不抛）。 */
function dshHomeOf(options = {}) {
  const explicit = options !== null && typeof options === 'object' && isText(options.homeDir) ? options.homeDir.trim() : ''
  if (explicit !== '') return explicit
  const env = typeof process !== 'undefined' && process !== null && process.env !== null && typeof process.env === 'object'
    && typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (env !== '') return env
  try { return join(homedir(), '.dsh') } catch { return '' }
}

/** 置顶组单行（存在：完整元数据；缺失：exists=false 且 bytes/updatedAt=null ⇒ UI 显示「缺失」不伪造）。 */
function pinnedRowOf(group, relativePath, absolutePath, label, kind) {
  const rel = slashPath(relativePath)
  const base = {
    id: `${group}:${rel}`,
    label,
    path: rel,
    absolutePath,
    group,
    groupLabel: REFERENCE_GROUP_LABELS[group],
    groupOrder: REQUIRED_REFERENCE_GROUP_ORDER.indexOf(group),
    pinned: true,
    kind: kind === undefined ? 'file' : kind,
  }
  try {
    if (existsSync(absolutePath)) {
      const stat = statSync(absolutePath)
      if (stat.isFile()) {
        return { ...base, exists: true, bytes: stat.size, updatedAt: new Date(stat.mtimeMs).toISOString() }
      }
    }
  } catch { /* 读失败 ⇒ 按缺失处理（不伪造） */ }
  return { ...base, exists: false, bytes: null, updatedAt: null }
}

/** E 组 pointer 行（⛔ 不调用 existsSync/statSync：不跨区读用户级文件/目录；exists=null 表示未核）。 */
function pointerRowOf(label, absolutePath, kind) {
  const path = slashPath(absolutePath)
  return {
    id: `E:${path}`,
    label,
    path,
    absolutePath: slashPath(absolutePath),
    group: 'E',
    groupLabel: REFERENCE_GROUP_LABELS.E,
    groupOrder: REQUIRED_REFERENCE_GROUP_ORDER.indexOf('E'),
    pinned: true,
    kind: kind === undefined ? 'pointer' : kind,
    pointer: true,
    exists: null,
    bytes: null,
    updatedAt: null,
  }
}

/**
 * 置顶必读区 A/C/D/E 行的**唯一**构建入口（面板 + `memory.js#refreshIndex` 共用，避免两处漂移）。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {{homeDir?: string}} [options] homeDir 仅用于 E 组 pointer 解析（测试可注入，默认 env DSH_HOME/~/.dsh）
 * @returns {Array<object>} 行：id/label/path/absolutePath/group/groupLabel/groupOrder/pinned/kind/exists/bytes/updatedAt(+pointer)
 */
export function requiredReferenceEntries(workspace, options = {}) {
  const root = isText(workspace) ? workspace : ''
  if (root === '') return []
  const rows = []
  // A 组（固定顺序）。
  for (const spec of REQUIRED_FILES.A) {
    rows.push(pinnedRowOf('A', spec.path, join(root, spec.path), spec.label, 'file'))
  }
  // C 组（七槽位固定顺序）。
  for (const spec of REQUIRED_FILES.C) {
    rows.push(pinnedRowOf('C', spec.path, join(root, spec.path), spec.label, 'file'))
  }
  // D 组：暂停状态 → 最新交接 → 授权范围（每组缺失各给一条缺失行，不伪造）。
  rows.push(pinnedRowOf('D', `${TMP_DIR}/PAUSE_STATE.md`, join(root, ...TMP_DIR.split('/'), 'PAUSE_STATE.md'), '暂停状态（PAUSE_STATE）', 'file'))
  const latest = listMarkdown(join(root, ...TMP_DIR.split('/'), '交接'), 1)[0]
  if (latest !== undefined) {
    rows.push(pinnedRowOf('D', relativeOf(root, latest.absolute), latest.absolute, `最新交接 / ${latest.name}`, 'latest-in-dir'))
  } else {
    rows.push({
      id: `D:${TMP_DIR}/交接/`,
      label: `最新交接（${TMP_DIR}/交接/ 下无 .md）`,
      path: `${TMP_DIR}/交接/`,
      absolutePath: join(root, ...TMP_DIR.split('/'), '交接'),
      group: 'D',
      groupLabel: REFERENCE_GROUP_LABELS.D,
      groupOrder: REQUIRED_REFERENCE_GROUP_ORDER.indexOf('D'),
      pinned: true,
      kind: 'latest-in-dir',
      exists: false,
      bytes: null,
      updatedAt: null,
    })
  }
  const scopeDocs = (() => {
    try {
      const dir = join(root, 'docs')
      if (!existsSync(dir)) return []
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && REQUIRED_FILES.D[2].pattern.test(entry.name))
        .map((entry) => {
          const absolute = join(dir, entry.name)
          let mtimeMs = 0
          try { mtimeMs = statSync(absolute).mtimeMs } catch { /* skip */ }
          return { name: entry.name, absolute, mtimeMs }
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, 5)
    } catch {
      return []
    }
  })()
  if (scopeDocs.length === 0) {
    rows.push({
      id: 'D:docs/授权范围-*.md',
      label: '授权范围（docs/授权范围-*.md 未找到）',
      path: 'docs/授权范围-*.md',
      absolutePath: join(root, 'docs'),
      group: 'D',
      groupLabel: REFERENCE_GROUP_LABELS.D,
      groupOrder: REQUIRED_REFERENCE_GROUP_ORDER.indexOf('D'),
      pinned: true,
      kind: 'glob',
      exists: false,
      bytes: null,
      updatedAt: null,
    })
  } else {
    for (const entry of scopeDocs) {
      rows.push(pinnedRowOf('D', relativeOf(root, entry.absolute), entry.absolute, `授权范围 / ${entry.name}`, 'glob'))
    }
  }
  // E 组：只列路径 pointer（⛔ 不跨区读内容；exists=null=未核，不伪造）。
  const home = dshHomeOf(options)
  if (home !== '') {
    rows.push(pointerRowOf('用户级 AGENTS.md（跨区 pointer，不读内容）', join(home, 'AGENTS.md'), 'pointer'))
    rows.push(pointerRowOf('用户级技术记忆目录（跨区 pointer，不读内容）', join(home, 'memory'), 'pointer-dir'))
  }
  return rows
}

/**
 * 收集项目参考文档链接（置顶 A/C/D/E + 既有 root→convention→docs→archive 扫描；永不抛）。
 *
 * 兼容性：返回值仍是「链接元数据行」数组；新增枚举字段 group/groupLabel/groupOrder/pinned/kind/exists。
 * 置顶行永不被截断（limits.references 只约束既有扫描行）。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {{limits?: Partial<typeof REFERENCE_LIMITS>, homeDir?: string, settings?: object}} [options]
 *   `settings` = 已加载 workspace settings（早期版本 R9/H2 [R4-07]：`archiveDir` 解析单源 =
 *   archive-store.archiveSettingsOf；缺省 DEFAULT_ARCHIVE_DIR；⛔ 不再硬编码目录名）。
 * @returns {Array<object>}
 */
export function collectReferenceDocs(workspace, options = {}) {
  const root = isText(workspace) ? workspace : ''
  if (root === '') return []
  // 早期版本 R9/H2 [R4-07]：「存档」组扫描目录跟随 settings.archiveDir（单源归一；缺省默认目录）。
  const archiveDir = archiveSettingsOf(options !== null && typeof options === 'object' ? options.settings : undefined).archiveDir
  const limits = { ...REFERENCE_LIMITS, ...(options.limits !== null && typeof options.limits === 'object' ? options.limits : {}) }
  const pinnedRows = requiredReferenceEntries(root, options)
  const docs = [...pinnedRows]
  const pinnedPaths = new Set(pinnedRows.map((row) => row.path))
  const push = (row) => {
    if (row === undefined) return
    if (pinnedPaths.has(row.path)) return // 置顶区已含该路径（如公告/授权范围）⇒ 既有扫描不重复列
    if (docs.length >= limits.references) return
    docs.push(row)
  }
  // 既有扫描顺序：根目录关键文档 → 口径 → docs → 存档。
  for (const name of ['项目计划.md', '实现稿.md', 'README.md', 'AGENTS.md']) {
    push(metaOf(root, join(root, name), name, 'root'))
  }
  for (const entry of listMarkdown(join(root, '口径'), 20)) {
    push(metaOf(root, entry.absolute, `口径 / ${entry.name}`, 'convention'))
  }
  for (const entry of listMarkdown(join(root, 'docs'), limits.docs)) {
    push(metaOf(root, entry.absolute, `docs / ${entry.name}`, 'docs'))
  }
  for (const entry of listMarkdown(join(root, archiveDir), limits.archives)) {
    push(metaOf(root, entry.absolute, `存档 / ${entry.name}`, 'archive'))
  }
  // 稳定排序：置顶组按 A→C→D→E 且组内保持构建顺序；既有组按 root→convention→docs→archive（组内按扫描顺序）。
  const legacyIndex = (group) => {
    const index = REQUIRED_REFERENCE_LEGACY_ORDER.indexOf(group)
    return index < 0 ? 99 : index
  }
  return docs
    .map((row, index) => ({ row, index }))
    .sort((left, right) => {
      const a = left.row
      const b = right.row
      const pinnedA = a.pinned === true
      const pinnedB = b.pinned === true
      if (pinnedA !== pinnedB) return pinnedA ? -1 : 1
      if (pinnedA && pinnedB) {
        const orderA = Number.isFinite(a.groupOrder) ? a.groupOrder : 99
        const orderB = Number.isFinite(b.groupOrder) ? b.groupOrder : 99
        if (orderA !== orderB) return orderA - orderB
        return left.index - right.index // 组内保持构建顺序（A 公告→env→habits；C 七槽位固定序）
      }
      const legacyA = legacyIndex(a.group)
      const legacyB = legacyIndex(b.group)
      if (legacyA !== legacyB) return legacyA - legacyB
      return left.index - right.index
    })
    .map((item) => item.row)
}

/** 把行按组切分（组顺序 = 置顶 A→C→D→E + 既有 root→convention→docs→archive；空组省略）。 */
export function groupReferenceDocs(rows) {
  const list = Array.isArray(rows) ? rows.filter((row) => row !== null && typeof row === 'object') : []
  const groups = new Map()
  for (const row of list) {
    const group = isText(row.group) ? row.group : 'root'
    const bucket = groups.get(group) ?? []
    bucket.push(row)
    groups.set(group, bucket)
  }
  return [...groups.entries()]
    .map(([group, items], index) => ({ group, items, index }))
    .sort((left, right) => {
      const pinnedLeft = REQUIRED_REFERENCE_GROUP_ORDER.indexOf(left.group)
      const pinnedRight = REQUIRED_REFERENCE_GROUP_ORDER.indexOf(right.group)
      if (pinnedLeft !== pinnedRight) {
        if (pinnedLeft >= 0) return pinnedRight >= 0 ? pinnedLeft - pinnedRight : -1
        return 1
      }
      const legacyLeft = REQUIRED_REFERENCE_LEGACY_ORDER.indexOf(left.group)
      const legacyRight = REQUIRED_REFERENCE_LEGACY_ORDER.indexOf(right.group)
      if (legacyLeft !== legacyRight) {
        if (legacyLeft >= 0) return legacyRight >= 0 ? legacyLeft - legacyRight : -1
        return 1
      }
      return left.index - right.index
    })
    // 早期版本 / F9-C R4：group 来自行数据（可含未知/原型键），
    // 先核自有键 ⇒ 未知组用原值作 label（⛔ 不返回 Function 当文案）。
    .map(({ group, items }) => ({ group, label: Object.hasOwn(REFERENCE_GROUP_LABELS, group) ? REFERENCE_GROUP_LABELS[group] : group, items }))
}

// ---------------------------------------------------------------------------
// 早期版本 R2 D1
// 「打开」= 插件同源**只读预览端点** `GET <basePath>/file-preview?sessionId=..&path=..`
// （HTTP route 在 `host/board.js#installBoard`；本段只放**纯函数**：路径归一 / 越界判定 / 类型判定，
//  ⛔ 不触盘、不读正文、不写任何文件/账本，便于 Node 侧单测）。
//
// 选路依据（见 `早期证据目录` §判断过程）：DSH 原生 `dsh-resource://file/session/<id>/<path>`
// 是**客户端资源模型地址**（`dsh-client-resources` 的 `RESOURCE_SCHEME='dsh-resource'`，由 React
// `useResource` + provider 读取），不是浏览器可导航协议：web GUI 页面 `window.open('dsh-resource://…')`
// 没有注册任何 protocol handler（Electron 主进程只注册 `dsh-app` scheme；`dsh` 只做外链深链）。
// ⇒ 主路径用同源 HTTP 端点（浏览器必允许），`dsh-resource://` 不采纳。
// ---------------------------------------------------------------------------

/** 预览端点单次响应体上限（字节）：超过 ⇒ 413 结构化错误（前端可见失败 + 复制路径兜底）。 */
export const FILE_PREVIEW_MAX_BYTES = 2 * 1024 * 1024

/**
 * 文本类扩展名：一律以 `text/plain; charset=utf-8` 返回（**绝不按 text/html 返回**；
 * `.svg` 同为 XML/可携带脚本，也按纯文本 ⇒ 同源无脚本执行面）。
 */
const PREVIEW_TEXT_EXTENSIONS = Object.freeze([
  '.md', '.markdown', '.txt', '.log', '.json', '.jsonl', '.yml', '.yaml', '.toml', '.ini',
  '.csv', '.tsv', '.xml', '.html', '.htm', '.svg', '.css', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.ps1', '.sh', '.bat', '.cmd', '.diff', '.patch',
])

/** 图片类扩展名（按真实 image/* 返回；二进制安全）。 */
const PREVIEW_IMAGE_CONTENT_TYPES = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
})

/**
 * 预览请求 `path` 的**纯词法**归一：反斜杠→`/`、去前导 `./`、拒绝空值/NUL/控制字符。
 * ⛔ 不解析 `..`（越界判定交给 `resolvePreviewPath`，先归一后判界＝顺序固定）。
 *
 * @param {unknown} rawPath 请求 query `path`
 * @returns {{ok:true, path:string}|{ok:false, code:string, message:string}}
 */
export function normalizePreviewRequestPath(rawPath) {
  if (typeof rawPath !== 'string') {
    return { ok: false, code: 'file-preview/path-required', message: 'query parameter "path" is required' }
  }
  // NUL/控制字符：任何合法文件路径都不含（Windows 也不允许）⇒ 直接 400，不进文件系统。
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    return { ok: false, code: 'file-preview/invalid-path', message: 'path contains control characters' }
  }
  const normalized = rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  if (normalized.trim() === '') {
    return { ok: false, code: 'file-preview/path-required', message: 'query parameter "path" is required' }
  }
  return { ok: true, path: normalized }
}

/**
 * 把请求 `path` 解析成工作区内的**绝对目标路径**（纯词法，不触盘），并做路径穿越防护：
 * - 相对路径 ⇒ 相对工作区根解析；绝对路径（`E:\…`/`/…`/UNC）⇒ 解析后必须仍落在工作区内；
 * - 解析结果越界（`..`/其它盘/UNC 等）⇒ `status:403` 结构化拒绝；
 * - 空/非法 path ⇒ `status:400`。
 *
 * @param {string} workspace 工作区绝对路径
 * @param {unknown} rawPath 请求 query `path`
 * @returns {{ok:true, absolute:string, relative:string}
 *   |{ok:false, status:number, code:string, message:string, path?:string}}
 */
export function resolvePreviewPath(workspace, rawPath) {
  const root = isText(workspace) && workspace.trim() !== '' ? resolve(workspace.trim()) : ''
  if (root === '') {
    return { ok: false, status: 500, code: 'file-preview/no-workspace', message: 'workspace is not configured' }
  }
  const normalized = normalizePreviewRequestPath(rawPath)
  if (normalized.ok !== true) {
    return { ok: false, status: 400, code: normalized.code, message: normalized.message }
  }
  const candidate = isAbsolute(normalized.path) ? resolve(normalized.path) : resolve(root, normalized.path)
  const rel = relative(root, candidate)
  const escaped = rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)
  if (escaped) {
    return {
      ok: false,
      status: 403,
      code: 'file-preview/path-outside-workspace',
      message: 'path resolves outside the workspace (path traversal is refused)',
      path: normalized.path,
    }
  }
  return { ok: true, absolute: candidate, relative: rel.split(/[\\/]+/).join('/') }
}

/**
 * 纯比较：`candidate` 是否位于 `root` 内（大小写不敏感；供 realpath 复核复用；不触盘）。
 * 前缀比较带分隔符，防 `E:\ws2` 误判为 `E:\ws` 的子路径。
 * 早期版本 R5-L：比较键收口到 host/workspace-root.js#workspaceKeyOf（`/` 分隔）。
 *
 * @param {string} root 工作区根（realpath 后）
 * @param {string} candidate 目标（realpath 后）
 * @returns {boolean}
 */
export function isPathInside(root, candidate) {
  try {
    if (!isText(root) || !isText(candidate)) return false
    const rootKey = workspaceKeyOf(root)
    const candidateKey = workspaceKeyOf(candidate)
    if (rootKey === '' || candidateKey === '') return false
    if (candidateKey === rootKey) return true
    return candidateKey.startsWith(rootKey.endsWith('/') ? rootKey : `${rootKey}/`)
  } catch {
    return false
  }
}

/**
 * 预览类型判定（按扩展名，不读文件内容）。
 * @param {string} filePath 目标路径（扩展名大小写不敏感）
 * @returns {{kind:'text'|'image'|'pdf', contentType:string}|{kind:'unsupported', contentType:null}}
 */
export function previewTypeOf(filePath) {
  const ext = extname(isText(filePath) ? filePath : '').toLowerCase()
  if (PREVIEW_TEXT_EXTENSIONS.includes(ext)) return { kind: 'text', contentType: 'text/plain; charset=utf-8' }
  // 早期版本 / F9-C R4：只认自有键（文件名扩展名 `.constructor` 不得返回 Function 当 content-type）。
  const image = Object.hasOwn(PREVIEW_IMAGE_CONTENT_TYPES, ext) ? PREVIEW_IMAGE_CONTENT_TYPES[ext] : undefined
  if (image !== undefined) return { kind: 'image', contentType: image }
  if (ext === '.pdf') return { kind: 'pdf', contentType: 'application/pdf' }
  return { kind: 'unsupported', contentType: null }
}

