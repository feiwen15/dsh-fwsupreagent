/**
 * settings-catalog.js — 早期版本 R1
 *
 * 设置口径的**派生 / 查询 / 文档渲染层**（单一来源仍是 `board.js#SETTINGS_RULES`）：
 *  - 数据不重复：键集合、校验、中文名（label）、别名（aliases）、默认值（default）、影响（impact）、
 * 修改方式（change）、风险等级（risk）全部定义在 `board.js#SETTINGS_RULES`；默认值另以
 *    `DEFAULT_SETTINGS` 为回归锚（m78 测试逐键断言 `rule.default === DEFAULT_SETTINGS[key]` 防漂移）。
 *  - 本文件只做派生：范围文本（由 kind/min/max/values/allowZero/zeroOrMin/stringList 上限派生，⛔ 不手写第二份）、
 * 别名索引 + 查词打分（S4：自然语言→setting key；未知名词 ⇒ 空结果 + 提示）、当前值合并（只读 loadSettings）、
 *    `docs/设置口径.md` 的**确定性渲染**（生成与校验共用同一函数 ⇒ 文档↔schema 不会两处漂移）。
 *  - ⛔ 无写副作用：`resolveSettingsList` 只读 settings（loadSettings 只读文件），不写账本、不 append 事件。
 *
 * 消费方：
 *  - `tools-main.js#superagent_settings_list`（经 index.js `setToolHooks.settingsList` 接线，工具层不 import board）；
 *  - `board.js` GET /board 快照 `settingsReadonly`（R2/H4 面板只读「设置」折叠区；`buildSettingsReadonly` 派生）；
 *  - `plugin/test/m78-早期版本-ring1.test.mjs`（文档↔schema 逐键一致、别名命中、高风险标记、只读 sha 不变）；
 *  - `plugin/test/m78-早期版本-ring2.test.mjs`（R2 只读投影字段/高风险/无写面）。
 */
import { DEFAULT_SETTINGS, SETTINGS_RULES, loadSettings } from './board.js'
import { DEFAULT_ARCHIVE_ASSETS_DIR, DEFAULT_ARCHIVE_DIR, SUPERAGENT_DIR } from './workspace-root.js'

/** 口径 schema 版本（文档/列表返回里带，便于消费方判断字段兼容）。 */
export const SETTINGS_CATALOG_VERSION = 1
/** 生成本（工作区相对路径；R2/H4 面板与 lead 认知共用）。 */
export const SETTINGS_DOC_PATH = 'docs/设置口径.md'
/** 文档标题（测试/生成共用，防两处标题漂移）。 */
export const SETTINGS_DOC_TITLE = '# 设置口径（单一来源：`plugin/host/board.js#SETTINGS_RULES`）'

/** 风险等级 → 中文标签（唯一映射；⛔ 不在别处再写一份）。 */
export const RISK_LABELS = Object.freeze({ low: '低', medium: '中', high: '高' })

/**
 * `settings.json` 里存在、但**不在** `SETTINGS_RULES` 的键（只读说明，不经设置 API 修改）。
 *
 * 用途：① `docs/设置口径.md` 附录（S1「覆盖 settings.json 全部键」——用户打开 settings.json 看到的键
 * 在本表都能查到口径）；② m78 测试断言「真实 settings.json 的键 ⊆ schema 键 ∪ 本清单」。
 * 这些键由 `runtime-config` / `archive-store` 直接读 settings.json，或由插件自动维护；`POST /superagent/api/settings`
 * 会 400 board/unknown-setting ⇒ 修改方式只能是手改文件 / apply config / 插件写入。
 */
export const NON_SCHEMA_SETTINGS_DOC = Object.freeze([
  Object.freeze({
    key: 'schemaVersion',
    label: '设置文件 schema 版本',
    note: 'settings.json 的 schema 版本（插件写入；loadSettings 读取时忽略、mergeSettings 固定为 DEFAULT_SETTINGS.schemaVersion）。',
    change: '插件维护，⛔ 勿手改。',
    risk: 'low',
  }),
  Object.freeze({
    key: 'updatedAt',
    label: '设置最后写入时间',
    note: '最近一次设置写入的 ISO 时间戳（插件自动写入，只读展示用）。',
    change: '插件维护，⛔ 勿手改。',
    risk: 'low',
  }),
  Object.freeze({
    key: 'archiveDir',
    label: '存档目录',
    note: `工作区存档根目录名（workspace 内相对路径；默认 \`${DEFAULT_ARCHIVE_DIR}\`；A1 单根收敛：只允许 \`${SUPERAGENT_DIR}/<子目录>\` 或旧/自定义可见目录，⛔ 裸 \`${SUPERAGENT_DIR}\` 与 \`${SUPERAGENT_DIR}/archive\`；旧 settings 显式值 fw-supreagent 继续生效。archive-store 读取，须 workspace 内相对目录；设置 API 的对应 schema 口没有此键）。`,
    change: '手改 `.superagent/settings.json` 或 apply config 的 settings；插件读取时生效【推断】。',
    risk: 'low',
  }),
  Object.freeze({
    key: 'archiveAssets',
    label: '归档复制资产',
    note: `归档时是否复制证据/中间产物到 assets（默认 true；默认资产面 \`${DEFAULT_ARCHIVE_ASSETS_DIR}\`（旧/自定义 archiveDir 仍 \`<archiveDir>/assets\`）；archive-store 读取；**A2 起资产副本不再永久保留**——满 settings.artifactRetentionDays 天条目级彻底删除；保留期与 archiveAssets 开关无关）。`,
    change: '手改 `.superagent/settings.json` 或 apply config 的 settings；插件读取时生效【推断】。',
    risk: 'low',
  }),
  Object.freeze({
    key: 'limits.maxConcurrentWorkers',
    label: '执行者并发槽位（旧嵌套键）',
    note: '旧嵌套形态的执行者并发读数槽位。runtime-config 读取优先级（E2 对齐现码）：apply config > settings 扁平正式键 `maxConcurrent`（设置 API）> 本旧嵌套键 > 旧扁平 `maxConcurrentWorkers`。该值只作兼容/读数；插件不再以它加全局硬限（每会话上限 = `maxConcurrentPerLead`，全局物理天花板 = 平台 maxActiveSubagents）。',
    change: '手改 `.superagent/settings.json` 或 apply config；建议改用设置 API 的 maxConcurrent。',
    risk: 'medium',
  }),
  Object.freeze({
    key: 'wait.noForegroundWait',
    label: '禁止前台等待（旧嵌套键）',
    note: '旧嵌套形态的前台等待 guard 开关（默认 true=禁止前台阻塞等待）；runtime-config 兼容读取。',
    change: '手改 `.superagent/settings.json` 或 apply config。',
    risk: 'low',
  }),
  Object.freeze({
    key: 'executor.deliveryRequirements',
    label: '执行者交付要求（旧嵌套键）',
    note: '旧嵌套形态的执行者任务卡「交付要求」文案默认值；runtime-config 兼容读取（优先级：config > settings > 内置默认）。',
    change: '手改 `.superagent/settings.json` 或 apply config；运行期真源是 executor.deliveryRequirements（本嵌套键兼容读取）。',
    risk: 'low',
  }),
  Object.freeze({
    key: 'notifyCooldownMs',
    label: '通知冷却毫秒（已从设置表删除）',
    note: '运行期通知去重的旧设置键：已从 SETTINGS_RULES 删除（设置 API 不再接受该键），settings.json 旧键由 loadSettings 代码级放行读取；运行期保留既有 20 分钟通知冷却常量（escalation.js / watchdog-runner.js），本键当前无运行期消费者。',
    change: '手改工作区 settings 文件（插件直接读；⛔ 设置 API 已无此键）；改值不影响运行期冷却。',
    risk: 'low',
  }),
])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/**
 * 把自然语言名词/别名/key 归一成可比较形式（S4 查词唯一入口）：
 * NFKC（全角→半角）+ trim + 小写 + 去掉空白与常见分隔/引号。
 * 例：`「归档天数」` ⇒ `归档天数`；`artifactRetentionDays` ⇒ `artifactretentiondays`。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeSettingTerm(value) {
  const raw = typeof value === 'string' ? value : String(value ?? '')
  return raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s_\-·/\\|()[\]{}<>「」『』"'`：:，,。.、！!？?]+/gu, '')
}

/** 范围/枚举文本（由校验规则派生；⛔ 不在 schema 里再手写一份范围说明）。 */
export function rangeTextOf(rule) {
  if (!isObject(rule)) return '（无校验规则）'
  if (rule.kind === 'const') return `固定值 ${JSON.stringify(rule.value)}`
  if (rule.kind === 'string') return `字符串 ≤${rule.max} 字符`
  if (rule.kind === 'int') {
    const hasZeroOrMin = Number.isInteger(rule.zeroOrMin)
    if (rule.allowZero === true && hasZeroOrMin) return `0 或 ${rule.zeroOrMin}–${rule.max}（整数）`
    if (rule.allowZero === true) return `0 或 ${rule.min}–${rule.max}（整数）`
    return `整数 ${rule.min}–${rule.max}`
  }
  if (rule.kind === 'boolean') return 'true|false'
  if (rule.kind === 'number') return `数值 ${rule.min}–${rule.max}`
  if (rule.kind === 'enum') {
    const values = Array.isArray(rule.values) ? rule.values.filter((item) => typeof item === 'string') : []
    return `枚举 ${values.join('|')}`
  }
  if (rule.kind === 'stringList') {
    return `字符串数组（≤${rule.maxItems} 项 × 每项 ≤${rule.maxItem} 字符；也可逗号分隔）`
  }
  return `（规则 kind=${String(rule.kind)}）`
}

/** 默认值文本（JSON 形态；字符串带引号便于区分空串/false/0）。 */
export function defaultTextOf(value) {
  if (value === undefined) return 'undefined'
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * 单一来源派生：schema 全部键的口径行（顺序 = SETTINGS_RULES 定义顺序，稳定）。
 * @returns {Array<object>} 行字段：key/label/aliases/default/kind/range/impact/change/risk/riskLabel/highRisk/userOnly
 */
export function settingsCatalogRows() {
  return Object.keys(SETTINGS_RULES).map((key) => {
    const rule = SETTINGS_RULES[key]
    const fallbackDefault = DEFAULT_SETTINGS[key]
    const risk = rule.risk === 'high' || rule.risk === 'medium' ? rule.risk : 'low'
    return Object.freeze({
      key,
      label: textOf(rule.label),
      aliases: Object.freeze(Array.isArray(rule.aliases) ? rule.aliases.filter((item) => typeof item === 'string') : []),
      // rule.default 是 schema 内声明的默认值；DEFAULT_SETTINGS[key] 是运行期默认（m78 断言两者相等）。
      default: rule.default !== undefined ? rule.default : fallbackDefault,
      kind: rule.kind,
      range: rangeTextOf(rule),
      impact: textOf(rule.impact),
      change: textOf(rule.change),
      risk,
      riskLabel: RISK_LABELS[risk],
      highRisk: risk === 'high',
      // 用户裁定：高风险键（放行/合并/安装/重试/超时/永久删除等）仅用户明话可改 ⇒ 工具与文档统一标 userOnly。
      userOnly: risk === 'high',
    })
  })
}

/** 高风险键（由 schema risk 派生，⛔ 不另建键清单）。 */
export function highRiskSettingKeys() {
  return settingsCatalogRows().filter((row) => row.highRisk).map((row) => row.key)
}

/** 别名反查索引（由 schema 派生：归一别名 → key[]）。未知名词不在此表 ⇒ 查词返回空 + 提示。 */
export function settingsAliasIndex() {
  const index = new Map()
  for (const row of settingsCatalogRows()) {
    const terms = [row.key, row.label, ...row.aliases]
    for (const term of terms) {
      const normalized = normalizeSettingTerm(term)
      if (normalized === '') continue
      const bucket = index.get(normalized) ?? new Set()
      bucket.add(row.key)
      index.set(normalized, bucket)
    }
  }
  return index
}

/** 打分匹配单行；返回 0 表示不命中。reason 供响应说明命中依据。 */
function matchScoreOf(row, normalizedQuery) {
  if (normalizedQuery === '') return { score: 0, reason: '' }
  const normKey = normalizeSettingTerm(row.key)
  const normLabel = normalizeSettingTerm(row.label)
  const normAliases = row.aliases.map(normalizeSettingTerm)
  if (normKey === normalizedQuery) return { score: 100, reason: 'key' }
  if (normLabel === normalizedQuery) return { score: 95, reason: 'label' }
  if (normAliases.includes(normalizedQuery)) return { score: 90, reason: 'alias' }
  if (normKey.includes(normalizedQuery)) return { score: 70, reason: 'key-partial' }
  if (normLabel.includes(normalizedQuery)) return { score: 65, reason: 'label-partial' }
  if (normAliases.some((alias) => alias.includes(normalizedQuery))) return { score: 60, reason: 'alias-partial' }
  // 反向包含（用户输入比口径词更长，如「把归档天数改小」）：仅当查询 ≥2 字符且口径词 ≥2 字符才有意义。
  const reverseCandidates = [normKey, normLabel, ...normAliases].filter((term) => term.length >= 2)
  if (normalizedQuery.length >= 2 && reverseCandidates.some((term) => normalizedQuery.includes(term))) {
    return { score: 50, reason: 'query-contains-term' }
  }
  return { score: 0, reason: '' }
}

/**
 * 纯函数查词：按 key 精确 / 中文名 / 别名 / 子串打分返回命中口径行（S4）。
 * - `key` 非空 ⇒ 只按该键（精确 key→label→alias→子串）返回；
 * - `query` 非空 ⇒ 全表打分（多命中时按分数降序、key 升序，全部返回）；
 * - 都为空 ⇒ `matches` 为空数组（调用方决定是否列全量）。
 * 未知名词 ⇒ `matches: []` + `hint`（「返回空+提示」，⛔ 不抛错、不猜）。
 * @param {{query?:string, key?:string}} [input]
 * @returns {{matches:Array<object>, hint:string, availableKeys:string[]}}
 */
export function findSettingsEntries(input = {}) {
  const rows = settingsCatalogRows()
  const keyArg = normalizeSettingTerm(textOf(isObject(input) ? input.key : ''))
  const queryArg = normalizeSettingTerm(textOf(isObject(input) ? input.query : ''))
  const availableKeys = rows.map((row) => row.key)
  if (keyArg === '' && queryArg === '') return { matches: [], hint: '', availableKeys }
  const target = keyArg !== '' ? keyArg : queryArg
  const scored = []
  for (const row of rows) {
    const hit = matchScoreOf(row, target)
    if (hit.score > 0) scored.push({ row, score: hit.score, reason: hit.reason })
  }
  scored.sort((left, right) => (right.score - left.score) || left.row.key.localeCompare(right.row.key))
  const matches = scored.map(({ row, score, reason }) => ({ ...row, score, matchedBy: reason }))
  const hint = matches.length === 0
    ? `未找到匹配的设置名词「${keyArg !== '' ? keyArg : queryArg}」：可用 key 精确查（如 artifactRetentionDays / taskContextRoot），或见 ${SETTINGS_DOC_PATH} 的全部 ${rows.length} 键。`
    : ''
  return { matches, hint, availableKeys }
}

/** 当前有效值（只读 loadSettings 归一：非法存储值会被忽略并回落默认；被忽略的键单独返回）。 */
function mergeCurrentValues(loaded, rows) {
  const settings = isObject(loaded?.settings) ? loaded.settings : {}
  const defaults = isObject(loaded?.defaults) ? loaded.defaults : DEFAULT_SETTINGS
  const ignored = Array.isArray(loaded?.ignored) ? loaded.ignored.filter((item) => typeof item === 'string') : []
  const ignoredSet = new Set(ignored)
  return rows.map((row) => {
    const hasCurrent = Object.prototype.hasOwnProperty.call(settings, row.key)
    const current = hasCurrent ? settings[row.key] : (Object.prototype.hasOwnProperty.call(defaults, row.key) ? defaults[row.key] : row.default)
    return {
      ...row,
      current,
      // 值来源：settings = 文件值（已过校验）；default = 缺省/非法被忽略回落默认；invalid-ignored = 文件值非法被忽略。
      valueSource: ignoredSet.has(row.key) ? 'invalid-ignored' : (hasCurrent ? 'settings' : 'default'),
    }
  })
}

/** 平台容量归一（正安全整数；否则 undefined = 不可得）。 */
function normalizePlatformCapacity(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * 按平台容量对口径行做**只读 overlay / 省略**（工具 list 与面板只读投影**共用同一实现**，⛔ 不写第二套）。
 *
 * 早期版本 R9/C（D1）：`maxConcurrent` 显示**真实容量**（来源=平台 maxActiveSubagents，
 * 由 index.js `platformCapacityOf()` 注入）：
 *  - 容量可得 ⇒ `current=容量`、`range=「整数 1–N（跟随平台）」`、`valueSource='platform-capacity'`；
 *  - 容量不可得 ⇒ 从结果中**省略该键**（用户口径「读不到 ⇒ 不显示该键」，⛔ 不回落静态默认假值 1）。
 *
 * @param {Array<object>} rows 已合并当前值的口径行（mergeCurrentValues 输出）
 * @param {number} [platformCapacity]
 * @returns {Array<object>}
 */
export function applyPlatformCapacityOverlay(rows, platformCapacity) {
  const list = Array.isArray(rows) ? rows : []
  const capacity = normalizePlatformCapacity(platformCapacity)
  if (capacity === undefined) return list.filter((row) => row.key !== 'maxConcurrent')
  return list.map((row) => (row.key === 'maxConcurrent'
    ? { ...row, current: capacity, range: `整数 1–${capacity}（跟随平台）`, valueSource: 'platform-capacity' }
    : row))
}

/**
 * 只读查询入口（工具 handler 经 index.js `setToolHooks.settingsList` 调用；**无写副作用、不落账本事件**）。
 *
 * 返回形状：
 *  - 无参：`{ok:true, readonly:true, mode:'list', count, items:[{key,label,current,risk,riskLabel,highRisk}], hint, doc, ignored, updatedAt}`
 *  - 有 query/key：`{ok:true, readonly:true, mode:'query', count, matches:[完整口径+当前值], hint, doc, ignored, updatedAt}`
 *  - 未知名词：`mode:'query', count:0, matches:[], hint`（含全部可用 key 指针）
 *  - settings 读失败：`{ok:false, code:'settings/read-failed', message}`
 *
 * 早期版本 R9/C（D1）：`input.platformCapacity` = 平台真实容量（index.js 经
 * `board.readPlatformSubagentCapacity` 注入）；容量可得 ⇒ maxConcurrent 显示真实值/跟随范围；
 * 容量不可得 ⇒ **该键从 list/query/availableKeys 中省略**（⛔ 不显示假值 1）。
 *
 * @param {{workspace?:string, query?:string, key?:string, platformCapacity?:number}} [input]
 */
export async function resolveSettingsList(input = {}) {
  const source = isObject(input) ? input : {}
  const workspace = textOf(source.workspace)
  if (workspace === '') {
    return { ok: false, code: 'settings/no-workspace', message: 'workspace 缺失（工具需在会话工作区内调用）' }
  }
  // 早期版本 R9/C（D1）：平台容量随 loadSettings 传入（maxConcurrent 校验上限跟随平台）；
  // 显示层再按同一容量做 overlay/省略（容量不可得 ⇒ 该键不列出，⛔ 不回落假值 1）。
  const platformCapacity = normalizePlatformCapacity(source.platformCapacity)
  const loaded = await loadSettings(workspace, { capacity: platformCapacity })
  if (loaded.ok !== true) {
    return { ok: false, code: 'settings/read-failed', message: loaded.message ?? '读 settings 失败' }
  }
  const query = textOf(source.query).trim()
  const key = textOf(source.key).trim()
  const rows = applyPlatformCapacityOverlay(mergeCurrentValues(loaded, settingsCatalogRows()), platformCapacity)
  const compact = (row) => ({
    key: row.key,
    label: row.label,
    current: row.current,
    risk: row.risk,
    riskLabel: row.riskLabel,
    highRisk: row.highRisk,
  })
  if (query === '' && key === '') {
    return {
      ok: true,
      readonly: true,
      mode: 'list',
      workspace,
      doc: SETTINGS_DOC_PATH,
      catalogVersion: SETTINGS_CATALOG_VERSION,
      count: rows.length,
      items: rows.map(compact),
      highRiskKeys: rows.filter((row) => row.highRisk).map((row) => row.key),
      hint: `列表为精简视图（key/中文名/当前值/风险）。按 query（自然语言/别名，如「归档天数」「轮换模式」「安装门」）或 key 查完整口径（默认/范围/影响/改法）；全部口径见 ${SETTINGS_DOC_PATH}。`,
      ignored: Array.isArray(loaded.ignored) ? [...loaded.ignored] : [],
      updatedAt: typeof loaded.updatedAt === 'string' ? loaded.updatedAt : null,
    }
  }
  const found = findSettingsEntries({ query, key })
  const byKey = new Map(rows.map((row) => [row.key, row]))
  // 早期版本 R9/C：匹配集先过「当前显示口径」——容量不可得时 maxConcurrent 已被省略 ⇒ 查询也不命中，
  // 避免「list 不显示但 key 仍可查到」的双口径。
  const matches = found.matches
    .filter((hit) => byKey.has(hit.key))
    .map((hit) => {
      const row = byKey.get(hit.key)
      return {
        key: row.key,
        label: row.label,
        aliases: [...row.aliases],
        current: row.current,
        default: row.default,
        range: row.range,
        impact: row.impact,
        change: row.change,
        risk: row.risk,
        riskLabel: row.riskLabel,
        highRisk: row.highRisk,
        userOnly: row.userOnly,
        valueSource: row.valueSource,
        matchedBy: hit.matchedBy,
      }
    })
  return {
    ok: true,
    readonly: true,
    mode: 'query',
    workspace,
    doc: SETTINGS_DOC_PATH,
    catalogVersion: SETTINGS_CATALOG_VERSION,
    count: matches.length,
    matches,
    hint: matches.length > 0
      ? (matches.some((row) => row.highRisk) ? '命中高风险键：仅用户明话可改（改前报影响、改后回显）。' : '')
      : `未找到匹配的设置名词「${key !== '' ? key : query}」：可用 key 精确查（如 artifactRetentionDays / taskContextRoot），或见 ${SETTINGS_DOC_PATH} 的全部 ${rows.length} 键。`,
    availableKeys: matches.length > 0 ? undefined : rows.map((row) => row.key),
    ignored: Array.isArray(loaded.ignored) ? [...loaded.ignored] : [],
    updatedAt: typeof loaded.updatedAt === 'string' ? loaded.updatedAt : null,
  }
}

// ---------------------------------------------------------------------------
// H4/R2：面板只读「设置」区投影（数据派生自同一 schema；⛔ 不含任何可写面/写接口）
// ---------------------------------------------------------------------------

/**
 * 面板只读设置区投影（早期版本 R2）。
 *
 * 用途：`board.js` GET /board 快照字段 `settingsReadonly`（index.js 以已加载 settings 派生注入）；
 * 客户端面板最下方「设置」折叠区只读渲染 —— 中文名/key/当前值/默认值/范围/影响/改法/风险。
 * **无写副作用**：只由 loadSettings 结果纯派生（不读文件、不写文件、不落事件）；⛔ 不新增可写设置面。
 *
 * 行字段：key/label/currentText/defaultText/range/impact/change/risk/riskLabel/highRisk/userOnly/valueSource
 * （currentText/defaultText 是 JSON 文本，客户端零格式化逻辑；⛔ 不下发 raw 数组/对象以免渲染分叉）。
 *
 * @param {{ok?:boolean, settings?:object, defaults?:object, ignored?:string[], updatedAt?:string|null}} [loaded] loadSettings 返回值
 * @param {number} [platformCapacity] 平台真实容量（可得 ⇒ maxConcurrent overlay；不可得 ⇒ 省略该键）
 * @returns {{ok:true, readonly:true, catalogVersion:number, count:number, doc:string, updatedAt:string|null, ignored:string[], rows:Array<object>}}
 */
export function buildSettingsReadonly(loaded, platformCapacity) {
  const source = isObject(loaded) ? loaded : {}
  // 早期版本 R9/C：与工具 list **同一 overlay/省略实现**（list/panel 同口径；容量不可得 ⇒ 不列 maxConcurrent）。
  const rows = applyPlatformCapacityOverlay(mergeCurrentValues(source, settingsCatalogRows()), normalizePlatformCapacity(platformCapacity))
  return {
    ok: true,
    readonly: true,
    catalogVersion: SETTINGS_CATALOG_VERSION,
    count: rows.length,
    doc: SETTINGS_DOC_PATH,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : null,
    ignored: Array.isArray(source.ignored) ? source.ignored.filter((item) => typeof item === 'string') : [],
    rows: rows.map((row) => ({
      key: row.key,
      label: row.label,
      currentText: defaultTextOf(row.current),
      defaultText: defaultTextOf(row.default),
      range: row.range,
      impact: row.impact,
      change: row.change,
      risk: row.risk,
      riskLabel: row.riskLabel,
      highRisk: row.highRisk === true,
      userOnly: row.userOnly === true,
      valueSource: row.valueSource,
    })),
  }
}

/**
 * 异步只读入口（自身 loadSettings；面板 provider 已有已加载结果时直接用 `buildSettingsReadonly`）。
 * @param {string} workspace
 * @returns {Promise<object>}
 */
export async function resolveSettingsReadonly(workspace, platformCapacity) {
  const capacity = normalizePlatformCapacity(platformCapacity)
  const loaded = await loadSettings(workspace, { capacity })
  if (loaded.ok !== true) {
    return { ok: false, readonly: true, code: 'settings/read-failed', message: loaded.message ?? '读 settings 失败' }
  }
  return buildSettingsReadonly(loaded, capacity)
}

// ---------------------------------------------------------------------------
// docs/设置口径.md —— 确定性渲染（生成与校验同一函数）
// ---------------------------------------------------------------------------

/** Markdown 表格单元转义（`|` 与换行；防注入破坏表格）。 */
function cellOf(value) {
  return String(value ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
}

/**
 * 渲染 `docs/设置口径.md` 全文（纯函数、确定性：同 schema ⇒ 同字节，无时间戳）。
 * 第 1 节 = schema 32 键（中文名/key/别名/默认/范围/影响/改法/风险）；
 * 第 2 节 = settings.json 非 schema 键附录；第 3 节 = 高风险键清单（由 risk 派生）。
 * @returns {string}
 */
export function renderSettingsDoc() {
  const rows = settingsCatalogRows()
  const lines = []
  lines.push(SETTINGS_DOC_TITLE)
  lines.push('')
  lines.push('> **本文件由 schema 生成，⛔ 不手改**：唯一来源 = `plugin/host/board.js#SETTINGS_RULES`（默认值另以 `DEFAULT_SETTINGS` 为回归锚）。')
  lines.push(`> 生成/校验：\`node --test --test-isolation=none plugin/test/m78-dev77-ring1.test.mjs\`（文档与 schema 逐键一致；漂移即 fail）。`)
  lines.push('> 重新生成（改 schema 后）：`node -e "import(\'./plugin/host/settings-catalog.js\').then(async m=>{const fs=await import(\'node:fs/promises\');await fs.writeFile(\'docs/设置口径.md\',m.renderSettingsDoc(),\'utf8\')})"`')
  lines.push('> 只读查询：工具 `superagent_settings_list({query?|key?})` —— 按中文名/别名/key 命中，返回当前值/默认/范围/影响/改法/风险；**无写副作用、不落账本事件**。')
  lines.push('> 修改方式：默认 `POST /superagent/api/settings`（或让秘书在对话中按口径改），无需重启；`const` 键固定不可改。')
  lines.push('> 风险等级：低=展示/通知类；中=行为/自动化/数据保留类；高（★）=放行/合并/安装/重试/超时/永久删除等安全门，**仅用户明话可改**。')
  lines.push('> 范围/枚举由校验规则派生（kind/min/max/values），⛔ 不在本文件重复维护。')
  lines.push('')
  lines.push(`## 1. 设置键（与 \`SETTINGS_RULES\` 逐键一致：${rows.length} 键）`)
  lines.push('')
  lines.push('| # | 中文名 | key | 别名 | 默认值 | 范围/枚举 | 影响 | 修改方式 | 风险 |')
  lines.push('|---|---|---|---|---|---|---|---|---|')
  rows.forEach((row, index) => {
    const riskCell = row.highRisk ? `${row.riskLabel}（★仅用户明话）` : row.riskLabel
    const cells = [
      String(index + 1),
      cellOf(row.label),
      `\`${row.key}\``,
      cellOf(row.aliases.join('、')),
      `\`${cellOf(defaultTextOf(row.default))}\``,
      cellOf(row.range),
      cellOf(row.impact),
      cellOf(row.change),
      riskCell,
    ]
    lines.push(`| ${cells.join(' | ')} |`)
  })
  lines.push('')
  lines.push('## 2. 附：settings.json 中非 schema 键（只读说明，不经设置 API）')
  lines.push('')
  lines.push('> 这些键不在 `SETTINGS_RULES`：`POST /superagent/api/settings` 会 400 board/unknown-setting；由 `runtime-config`/`archive-store` 直接读 settings.json，或由插件自动维护。收录目的 = 打开 `settings.json` 时**每个键都能查到口径**。')
  lines.push('')
  lines.push('| key | 中文名 | 说明 | 修改方式 | 风险 |')
  lines.push('|---|---|---|---|---|')
  for (const row of NON_SCHEMA_SETTINGS_DOC) {
    const cells = [
      `\`${cellOf(row.key)}\``,
      cellOf(row.label),
      cellOf(row.note),
      cellOf(row.change),
      RISK_LABELS[row.risk] ?? cellOf(row.risk),
    ]
    lines.push(`| ${cells.join(' | ')} |`)
  }
  lines.push('')
  lines.push('## 3. 高风险键（★ 仅用户明话可改）')
  lines.push('')
  const highRows = rows.filter((row) => row.highRisk)
  lines.push(highRows.map((row) => `\`${row.key}\`（${row.label}）`).join('、'))
  lines.push('')
  return `${lines.join('\n')}\n`
}
