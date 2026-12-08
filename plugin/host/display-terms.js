/**
 * display-terms.js — R5 / G3a（概念收敛 · 展示层）对外词表**单一来源**。
 *
 * 授权：`docs/授权范围-2026-12-02-概念收敛与动态轮换.md`（用户明话「不搞无链任务了，干脆一环链也可以啊」+
 * 「同意概念收敛」）⇒ G3 施工 B（概念收敛·展示层）：对外只讲三词。
 *
 * **对外三词口径**（用户可见/模型可见的**显示文案**只用这三个名词）：
 *   1. 授权范围（scope）
 *   2. 任务链（chain）
 *   3. 执行单元（ticket；环票=链内的执行单元，与「工单/票/环票」是**同一物**，展示层合并为一个词）
 *
 * 内部标识**一律保留、不改**（授权文档 §二「概念收敛只改对外展示/文案/提示词，不动数据模型」）：
 *   `state.tickets` / `state.chains` / `state.scopes`、`ticketId` / `chainId` / `scopeId`、
 *   `counts.activeTasks.topTickets`、`chain.tasks[]`、`ringTicket` / `chainParent` 行标记、
 *   `tickets.total/byStatus/rows`、`counts.ticketsScope` 键名 —— 这些是**字段名**，不是对外名词。
 *
 * 展示层结构（本环落的两个结构事实）：
 *   - **任务链父单折叠**：链入口票（父单/排链工单）不面向用户单列为一条任务，而是折进链卡片（`chain.parent`，
 *     `fold: 'chain'`）；历史仍可查（票表「显示已完成」+ 链卡片展开区 parent 行）。
 *   - **执行单元合并**：链内环票不并列成「票/环/环票」三个名词，统一叫「执行单元」（`executionUnitOfTask`）；
 *     链卡片展开区逐个执行单元显示，并标注「环 n/N」只为**结构/历史定位**，不再作为名词并列。
 *
 * 约束（ring-plan §0.1-2 / §R5.3）：
 *   - **纯常量 + 纯函数，零 IO、零副作用、永不抛**；不 import 任何模块（leaf，避免环）；
 *   - ⛔ 不新增 state 字段 / 事件 kind / 工具名 / 参数 / 返回字段；⛔ 不改计数语义
 *     （本模块只产出**字符串与只读编号**，`activeTasks`/`tickets` 计数一律不经过本模块）。
 *   - 单一来源：host 侧（board 显示文案 / 工具描述）与 client 侧（i18n 词表片段 / 测试）都从这里取词；
 *     client 是浏览器模块（不能 import host）⇒ 它只内联本模块产出的 `CLIENT_TERMS_SNIPPET`
 *     与 `buildClientChainParentLabels()` 的**产物**，由测试断言逐字一致（单一来源可校验）。
 */

// ---------------------------------------------------------------------------
// 一、三词常量（对外名词；⛔ 非字段名、非枚举值）
// ---------------------------------------------------------------------------

/** 对外三词（zh）。 */
export const DISPLAY_TERMS_ZH = Object.freeze({
  scope: '授权范围',
  chain: '任务链',
  unit: '执行单元',
})

/** 对外三词（en）。 */
export const DISPLAY_TERMS_EN = Object.freeze({
  scope: 'authorization scope',
  chain: 'task chain',
  unit: 'execution unit',
})

/** 三词键序（稳定顺序，供文档/汇报模板引用）。 */
export const DISPLAY_TERM_KEYS = Object.freeze(['scope', 'chain', 'unit'])

/**
 * 展示层「旧词 → 三词」映射（只映射**名词**；⛔ 不动字段名/状态词/枚举）。
 *
 * `legacy`=旧对外名词；`term`=替代的三词键；`where`=该旧词出现过的展示面（R5 只处理 panel/board）。
 */
export const LEGACY_TERM_MAP = Object.freeze([
  Object.freeze({ legacy: '工单', term: 'unit', where: 'panel/board 名词（ticket）', note: '顶层任务也叫执行单元（不另立第四词）' }),
  Object.freeze({ legacy: '票', term: 'unit', where: 'panel/board 简称（ticket）', note: '与工单同物，展示层不再简称「票」' }),
  Object.freeze({ legacy: '环票', term: 'unit', where: 'panel/board 链内票名（ring ticket）', note: '环票 = 链内执行单元，合并为一个词' }),
  Object.freeze({ legacy: '链父单', term: 'chain', where: 'panel/board 链入口票名（parent assignment）', note: '父单**折叠**进链卡片，不单列' }),
  Object.freeze({ legacy: '排链工单', term: 'chain', where: 'panel/board 父单全称（parent assignment）', note: '同上：折叠进链卡片' }),
])

/** 内部标识保留说明（文档/README 用同一段，避免多处手写）。 */
export const INTERNAL_ID_POLICY = Object.freeze({
  kept: Object.freeze(['state.tickets', 'state.chains', 'state.scopes', 'ticketId', 'chainId', 'scopeId', 'counts.ticketsScope']),
  text: '内部标识（scope/chain/ticket 字段名、状态枚举、计数键）一律保留，不改名、不改语义；仅对外展示名词收敛为「授权范围 / 任务链 / 执行单元」。',
})

// ---------------------------------------------------------------------------
// 二、host 侧展示文案（单一来源；board.js 直接调用）
// ---------------------------------------------------------------------------

/**
 * 计数口径说明（`counts.ticketsScope`；看板快照投影）。
 *
 * ⚠ 语义逐字不变，只换名词：`tickets.total/byStatus/rows` 仍**含链内执行单元明细**，
 * ⛔ 仍不可与 `activeTasks` 相加（相加会重复计任务）。
 * 单一来源：R6/G3b 起 `superagent_status.tickets.scope`（`host/tools/status.js`）与本函数同源（S-R5-2）。
 * @returns {string}
 */
export function buildTicketsScopeText() {
  return 'tickets.total/byStatus/rows 含执行单元明细（执行单元折叠进任务链行；⛔ 不与 activeTasks 相加）'
}

/**
 * 任务身份折叠口径说明（看板快照 `taskSummary.scope`）。
 *
 * 顶层执行单元已取消（2026-12-02）：现在是**两分**——链内执行单元（折叠进链 = 链进度 x/y）+ 链入口（不单列）。
 * `ticketsTotal` **定义 = 两个折叠项之和**（非顶层票总数），故恒等式 `executionUnits + chainEntries === ticketsTotal`
 * 按构造成立；顶层票只进只读诊断 `topLevelExcluded`（不计任务、不计 ticketsTotal）。
 * ⚠ 只加文案，不改任何计数语义；与 `tickets.total/byStatus`（含执行单元明细）的旧口径
 * （`buildTicketsScopeText`）并存，⛔ 二者不得分叉/互相覆盖。
 * @returns {string}
 */
export function buildTaskSummaryScopeText() {
  return 'taskSummary = 任务链（主）+ 折叠明细（链内执行单元折叠进链、链入口不计任务）；顶层执行单元已取消（不单列、不计 ticketsTotal；ticketsTotal = 折叠两项之和）'
}

/**
 * 计数口径说明（`superagent_status.tickets.scope`；模型/工具返回面）。
 *
 * 与 `buildTicketsScopeText()` **同一口径**（同源同义），只是措辞适配工具返回体的简短风格；
 * 二者不得分叉 —— 由测试断言两段含同一口径锚（「含执行单元明细」+「不可相加」）。
 * @returns {string}
 */
export function buildStatusTicketsScopeText() {
  return 'total/byStatus = 含执行单元明细（执行单元不单独计任务；活跃任务见 activeTasks，⛔ 不可相加）'
}

/**
 * `superagent_status.tickets` 的 **deprecated 标记**（展示层收口 R2，panel/ring-plan §R2-2/§R2-3）。
 *
 * 背景（用户原话「面板里面执行单元是什么玩意？和任务链合并了。」）：`tickets.total(367)` 与
 * `chains.total(103)` 平级并列，让人把「含链内执行单元明细的行数」误读成「367 个执行单元/任务」。
 * 秘书裁定第 3 条：**保留值 + 追加 deprecated 标注 + 新增 `tasks` 主读入口**（向后兼容，⛔ 改值）。
 *
 * 本函数只产出**一句话标记**（⛔ 零 IO、永不抛），单一来源：
 *  - `superagent_status.tickets.deprecated`（compact 与全量两处同源同值）；
 *  - 工具描述（`plugin/host/tools-main.js`）以指针引用，⛔ 各写一份。
 *
 * 三个锚（测试断言）：`deprecated` / `tickets.total`+`含执行单元明细` / `tasks`。
 * @returns {string}
 */
export function buildTicketsDeprecatedText() {
  return 'deprecated：tickets.total/byStatus 含执行单元明细（链内执行单元 + 链入口），仅兼容保留、⛔ 不可当任务数；读任务口径请用 tasks（任务链为主）或 activeTasks'
}

/**
 * 新增顶层 `tasks` 段的口径说明（`superagent_status.tasks.note`；单一来源，panel/ring-plan §R2-1）。
 *
 * 主读入口＝**任务链**：链内执行单元折叠在链里（看链进度 x/y）。
 * 顶层执行单元已取消（2026-12-02）⇒ 不再有「顶层单独列出」一说。
 * @returns {string}
 */
export function buildStatusTasksNoteText() {
  return '主区＝任务链；链内执行单元折叠在链里（看链进度 x/y）；顶层执行单元已取消（不单列、不计任务）'
}

/**
 * 活跃任务口径说明（`activeTasks.total`；工具描述/提示词共用）。
 *
 * 顶层执行单元已取消（2026-12-02）⇒ `activeTasks.total` ＝ **非终态任务链数**（链内执行单元折叠进任务链＝1、链入口不计）。
 * 原「+ 非终态顶层执行单元数」一项已删除（顶层票通道已关）。单一来源（R6/G3b）：工具描述不再手写该句。
 * @param {{en?: boolean}} [options] en=true ⇒ 英文版（client/README 用）
 * @returns {string}
 */
export function buildActiveTasksScopeText(options) {
  const en = isObject(options) && options.en === true
  return en
    ? 'activeTasks.total = non-terminal task chains (chain execution units fold into the chain = 1; chain entries are not counted; top-level execution units retired 2026-12-02)'
    : 'activeTasks.total = 非终态任务链数（链内执行单元折叠进任务链=1、链入口不计；顶层执行单元已于 2026-12-02 取消）'
}

/**
 * 对外三词口径一句话（README / 汇报模板 / 文档共用；单一来源）。
 *
 * @param {{en?: boolean}} [options] en=true ⇒ 英文版
 * @returns {string}
 */
export function buildThreeTermsLine(options) {
  const en = isObject(options) && options.en === true
  const terms = en ? DISPLAY_TERMS_EN : DISPLAY_TERMS_ZH
  return en
    ? `External vocabulary (three nouns only): ${terms.scope} / ${terms.chain} / ${terms.unit}.`
    : `对外三词口径：${terms.scope} / ${terms.chain} / ${terms.unit}（⛔ 不再并列「工单 / 票 / 环票 / 父单 / 独立票」作名词）`
}

/**
 * 内部字段命名说明（README / 文档用同一段，避免多处手写）。
 *
 * ⛔ 只讲**字段名保留**，不改数据模型：scope/chain/ticket 字段、状态枚举、工具名/参数/返回字段均不变。
 * @returns {string}
 */
export function buildFieldNamingNote() {
  return `${INTERNAL_ID_POLICY.text}（保留项：${INTERNAL_ID_POLICY.kept.join('、')}；工具名/参数/返回字段同样不变）`
}

/**
 * 「任务链入口」结构称呼定稿（R6/G3b S-R5-1）。
 *
 * R5 落了两种称呼：`chains.parents` 区标题＝「链入口（折叠）」、`tickets.delivery`＝「任务链入口」。
 * R6 定稿：**结构称呼统一用「任务链入口」**（对外完整名词），「链入口」仅作同一段内的简称/徽标；
 * 二者指同一物（父单折叠进链卡片），不引入第二个名词。client i18n 值须逐字等于本产物。
 * @returns {{primary: string, alias: string, zh: {section: string, badge: string}, en: {section: string, badge: string}}}
 */
export function buildChainEntryNaming() {
  return {
    primary: '任务链入口',
    alias: '链入口',
    zh: { section: '任务链入口（折叠）', badge: '任务链入口' },
    en: { section: 'task chain entry (folded)', badge: 'task chain entry' },
  }
}

/**
 * 元数据漂移提示（链行 `metaHint`；只在确有漂移时出现）。
 * @returns {string}
 */
export function buildMetaHintText() {
  return '执行单元元数据与票面不一致：以任务正文为准（已动工票不再回写票面）'
}

/**
 * 父单折叠徽标（链卡片；zh）。父单不单列 ⇒ 在链卡片上标「任务链入口」让历史可查。
 * R6/G3b（S-R5-1）定稿：结构称呼＝「任务链入口」（R5 的「链入口」降为同段简称，单一来源见 `buildChainEntryNaming`）。
 * @returns {string}
 */
export function buildChainParentBadgeText() {
  return buildChainEntryNaming().zh.badge
}

/**
 * 父单折叠说明（链卡片展开区 parent 行用；zh）。
 * @returns {string}
 */
export function buildChainParentNoteText() {
  return '任务链入口（父单已折叠进本链，不单列为任务）'
}

/** 票行（执行单元）上的历史标记文案：父单折叠 / 环内执行单元。 */
export function buildTicketFoldLabels() {
  return { chainParent: buildChainParentBadgeText(), ringUnit: '执行单元' }
}

// ---------------------------------------------------------------------------
// 三、client 侧词表片段（浏览器模块不能 import host ⇒ 逐字内联本产物）
// ---------------------------------------------------------------------------

/**
 * client i18n 词表片段源（zh/en）。
 *
 * client.js 里对应字段**逐字**等于 `CLIENT_TERMS_SNIPPET.zh[key]` / `.en[key]`；
 * 测试（本环新增）断言 client 源码逐字包含这些产物 ⇒ 单一来源可校验。
 *
 * 命名沿用 client 既有 i18n 键（只改**值**，⛔ 不改键名）。
 */
export const CLIENT_TERMS_SNIPPET = Object.freeze({
  zh: Object.freeze({
    'guide.description': '授权范围 / 任务链 / 执行单元',
    'board.showDoneTickets': '显示已完成执行单元',
    'board.hideDoneTickets': '隐藏已完成执行单元',
    'board.activity.chain': '链 {id} · 执行单元 {step}',
    'board.row.chainStep': '执行单元 {index}/{total}',
    'status.waitingNextRing': '等待下一执行单元启动中',
    'tickets.title': '执行单元',
    'tickets.countTasks': '任务链（{chains}）· 活跃任务（{active}）',
    'tickets.title.col': '执行单元 / 标题',
    'tickets.empty': '还没有执行单元。在会话里说一件事，调度员会建链。',
    'tickets.hiddenDone': '已完成/终态执行单元已隐藏（可点“显示已完成”展开）。',
    'tickets.filter.none': '该状态下没有执行单元。',
    'chains.round': '执行单元 {index}/{total}',
    'chains.round.ticket': '执行单元',
    // R2（进度口径）：⛔ 不再出现「计划」（暗示未来预估）；「共有」= 建链时已声明的环总量（事实），
    // 「已做」= 已完成环数（board `progress.done`）。⛔ 不写「已开」——`chain.tasks` 是声明值不是已开值。
    'chains.progress.planned': '已做 {done} / 共有 {total} 个执行单元 · 剩余 {remaining}',
    // R5：链卡片内折叠区的**区标题**（说明行由 buildClientChainParentLabels().note 提供）；
    // R6/G3b 定稿（S-R5-1）：结构称呼＝「任务链入口」（`chains.parents` 与 `tickets.delivery` 同一名词）。
    'chains.parents': '任务链入口（折叠）',
    'tickets.delivery': '已交付 {delivered} · 已交接/已转化的任务链入口 {convertedParents}（不计入已交付）',
  }),
  en: Object.freeze({
    'guide.description': 'authorization scope / task chain / execution unit',
    'board.showDoneTickets': 'Show completed execution units',
    'board.hideDoneTickets': 'Hide completed execution units',
    'board.activity.chain': 'chain {id} · execution unit {step}',
    'board.row.chainStep': 'execution unit {index}/{total}',
    'status.waitingNextRing': 'waiting for next execution unit',
    'tickets.title': 'Execution units',
    'tickets.countTasks': 'task chains ({chains}) · active tasks ({active})',
    'tickets.title.col': 'Execution unit / title',
    'tickets.empty': 'No execution units yet. Say something in a session and the dispatcher creates a chain.',
    'tickets.hiddenDone': 'Completed/terminal execution units are hidden (toggle “Show completed” to expand).',
    'tickets.filter.none': 'No execution units in this status.',
    'chains.round': 'execution unit {index}/{total}',
    'chains.round.ticket': 'execution unit',
    'chains.progress.planned': '{done} done / {total} execution units · {remaining} left',
    'chains.parents': 'task chain entry (folded)',
    'tickets.delivery': 'delivered {delivered} · converted task chain entries {convertedParents} (not counted as delivered)',
  }),
})

/**
 * 父单折叠区（链卡片展开区顶部）的标签（zh/en）。
 *
 * 结构：链卡片展开区新增一段只读「任务链入口」行 —— 由 board 链行 `parent`（父单折叠字段）驱动；
 * 旧服务端无 `parent` ⇒ 不渲染该段（回退逐字不变）。
 * R6/G3b（S-R5-1）定稿：`section` 用完整名词「任务链入口」（= `CLIENT_TERMS_SNIPPET['chains.parents']` 口径，
 * 徽标 `buildChainParentBadgeText()` 同源），「链入口」只作同段简称。
 */
export function buildClientChainParentLabels(locale) {
  const en = locale === 'en'
  const naming = buildChainEntryNaming()
  return {
    section: en ? 'Task chain entry (parent folded)' : '任务链入口（父单已折叠）',
    note: en
      ? 'the parent assignment is folded into this chain and is not listed as a task'
      : '任务链入口（父单已折叠进本链，不单列为任务）',
    ticket: en ? 'ticket' : '票号',
    status: en ? 'status' : '状态',
    history: en ? 'history still searchable (Show completed)' : '历史仍可查（显示已完成）',
    badge: en ? naming.en.badge : naming.zh.badge,
  }
}

// ---------------------------------------------------------------------------
// 四、纯判定（只读；不改 state、不参与判定）
// ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : (value === undefined || value === null ? undefined : String(value)))

/**
 * 链父单指针键（与 `status-normalize.js#CHAIN_PARENT_POINTER_KEYS` 同源同序；本 leaf 不 import ⇒ 测试断言一致）。
 * ⛔ 不是新字段：这 4 个键是既有账本键。
 */
export const CHAIN_PARENT_POINTER_KEYS = Object.freeze([
  'parentAssignmentTicketId',
  'parentTicketId',
  'assignmentTicketId',
  'managerAssignmentTicketId',
])

/**
 * 链行 → 父单折叠展示字段（只读派生；⛔ 不改计数/不加 state 字段）。
 *
 * 输入是 **board 链行/链账本行**（`parentAssignmentTicketId` / `parentTicketId` /
 * `assignmentTicketId` / `managerAssignmentTicketId`）。这 4 个键与 `active-tasks.js#collectTaskIdentity`
 * （`status-normalize.js#CHAIN_PARENT_POINTER_KEYS`）**同源同序** —— 本 leaf 模块不 import（避免环），
 * 由测试断言两处逐字一致（单一来源可校验）。
 *
 * @param {object} chain 链行（state.chains[id] 或 board 链行）
 * @returns {{ticketId: string, fold: 'chain', listed: false}|undefined} 无父单指针 ⇒ undefined（不出现新键）
 */
export function chainParentFoldOf(chain) {
  if (!isObject(chain)) return undefined
  for (const key of CHAIN_PARENT_POINTER_KEYS) {
    const ticketId = textOf(chain[key])
    if (ticketId !== undefined && ticketId !== '') {
      // fold/listed 是**展示结构标记**（不是新账本字段）：父单折进链卡片、不单列。
      return { ticketId, fold: 'chain', listed: false }
    }
  }
  return undefined
}

/**
 * 执行单元编号（链内环票 ⇄ 执行单元 的**同一物**映射；只读）。
 *
 * @param {object} task board 链行 `tasks[]` 明细行（含 index/ticketId/status/workerSessionId）
 * @param {number} [total] 计划环数（缺省 ⇒ 不产出 label 的总数部分）
 * @returns {{index: number, total: number|undefined, term: string, label: string}}
 */
export function executionUnitOfTask(task, total) {
  const source = isObject(task) ? task : {}
  const index = Number.isFinite(source.index) ? source.index : 1
  const totalNumber = Number.isFinite(total) && total > 0 ? total : undefined
  const term = DISPLAY_TERMS_ZH.unit
  return {
    index,
    total: totalNumber,
    term,
    // 结构/历史定位用（「环 n/N」只作位置标注，不再是并列名词）。
    label: totalNumber === undefined ? `${term} ${index}` : `${term} ${index}/${totalNumber}`,
  }
}

/**
 * 词表自检（纯函数；供测试/门禁用，不参与生产路径）。
 *
 * @returns {{ok: boolean, missingKeys: string[], legacyInClient: string[]}}
 */
export function verifyDisplayTermsSnippet(clientSource) {
  const missingKeys = []
  const source = typeof clientSource === 'string' ? clientSource : ''
  // 原型键守卫（同仓 r4-15 扫描口径）：动态键查表前先 `Object.hasOwn`，⛔ 不裸查普通对象表。
  const snippetOf = (locale) => (Object.hasOwn(CLIENT_TERMS_SNIPPET, locale) ? CLIENT_TERMS_SNIPPET[locale] : {})
  for (const locale of ['zh', 'en']) {
    for (const [key, value] of Object.entries(snippetOf(locale))) {
      if (!source.includes(`'${key}': '${value}'`)) missingKeys.push(`${locale}:${key}`)
    }
  }
  // 三词之外不得再出现第四名词「工单/环票/父单」作为 i18n 值（键名/内部标识不受限）。
  const legacyInClient = []
  for (const locale of ['zh', 'en']) {
    for (const [key, value] of Object.entries(snippetOf(locale))) {
      if (/工单|环票|父单/.test(value)) legacyInClient.push(`${locale}:${key}`)
    }
  }
  return { ok: missingKeys.length === 0 && legacyInClient.length === 0, missingKeys, legacyInClient }
}
