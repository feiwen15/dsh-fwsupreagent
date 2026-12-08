/**
 * prompt-budget.js — 早期版本 / R11-F-I
 *
 * **估算器单源**（测试期字节硬门 + 运行期 warn-only 共用同一尺子，⛔ 不得各写一份）：
 *
 * 口径（按用户要求，lead 早期 转述）：
 *  - 单会话系统提示（**插件注入部分**）≤ **10K tokens**；其中 role 正文 ≤ **7K**、env+habits+公告 ≤ **3K**；
 *  - 尺子 ≈ **5.7B/token**（token 数是近似估算；**硬门用字节**，避免 tokenizer/浮点漂移）；
 *  - 计量对象＝**注入块**（含块头/来源/元数据行），不是 live 文件裸字节（早期 lead 补充口径）。
 *
 * 落地（Q1＝A）：
 *  - **测试期硬门**：测试直接调用本模块，超限即红，`message` 打印「哪面/哪项/超多少/指针」；
 *  - **运行期 warn-only**：`measurePromptBudget` 超限时只产出只读告警（trace + status/看板只读字段），
 *    **不阻断会话、不自动截断用户内容**。
 *
 * 早期（/ 按用户要求）：
 *  - **唯一硬门 = 层总量**（env+habits+公告 注入块合计）；env/habits 单文件 6,144B 与公告 4,096B
 * 仅为参考值，不再拒绝写入/跳过注入/截断；
 *  - 层总量预算可经 settings `promptLayersBudgetBytes` 调整（默认 17,100、范围 5,000–50,000；逐次现读即时生效）；
 *  - `role` 固定 39,900B；`face` 自动联动 = role + 有效 layers（默认仍 57,000B，数值默认不变）。
 *
 * 纯逻辑 leaf：零 host 依赖（不 import prompts/announcement/prompt-layers），调用方传入真实函数产出的文本；
 * 因此测试与运行期（session-face 激活 / layerStatusForBoard 只读视图）用**同一实现**。
 *
 * @param {{surface?: 'secretary'|'manager'|'worker', roleText?: string, layersBlock?: string,
 *   announcementBlock?: string}} [input]
 */

/** token 尺子：按用户要求口径 ≈5.7B/token（近似值；硬门用字节）。 */
export const BYTES_PER_TOKEN = 5.7

/** token 预算（用户硬约束 10K/7K/3K）。 */
export const PROMPT_TOKEN_BUDGET = Object.freeze({
  face: 10000,
  role: 7000,
  layers: 3000,
})

/** 字节硬门（token 预算 × 5.7，向下取整；避免浮点边界误判）。 */
export const PROMPT_BYTE_BUDGET = Object.freeze({
  role: Math.floor(PROMPT_TOKEN_BUDGET.role * BYTES_PER_TOKEN), // 39,900B
  layers: Math.floor(PROMPT_TOKEN_BUDGET.layers * BYTES_PER_TOKEN), // 17,100B
  face: Math.floor(PROMPT_TOKEN_BUDGET.face * BYTES_PER_TOKEN), // 57,000B
})

/**
 * 层总量预算（settings 键 `promptLayersBudgetBytes`）范围与默认值。
 * 默认值由既有字节单源派生（⛔ 不写第二份 17,100 字面量）；role 固定 39,900B；face = role + layers。
 */
export const PROMPT_LAYERS_BUDGET_LIMITS = Object.freeze({
  min: 5000,
  max: 50000,
  defaultBytes: PROMPT_BYTE_BUDGET.layers,
})

/** 归一 settings 的层总量预算：整数且在 5,000–50,000 ⇒ 原值；否则回落默认（fail-soft，不抛）。 */
export function normalizeLayersBudgetBytes(value) {
  return Number.isInteger(value) && value >= PROMPT_LAYERS_BUDGET_LIMITS.min && value <= PROMPT_LAYERS_BUDGET_LIMITS.max
    ? value
    : PROMPT_LAYERS_BUDGET_LIMITS.defaultBytes
}

/** 按有效 layers 预算派生三面字节预算（role 固定；face = role + layers 自动联动）。 */
export function byteBudgetFor(layersBytes) {
  const layers = normalizeLayersBudgetBytes(layersBytes)
  return { role: PROMPT_BYTE_BUDGET.role, layers, face: PROMPT_BYTE_BUDGET.role + layers }
}

/** 估算器指针（超限文案/只读视图统一引用；便于从告警直接回到单一来源）。 */
export const PROMPT_BUDGET_POINTER = 'plugin/host/prompt-budget.js（role 7K 固定；layers 默认 3K、settings.promptLayersBudgetBytes 可调；5.7B/token）'

/** 预算作用面（三面 role 均 ≤7K；layers+公告仅秘书/总管两面）。 */
export const PROMPT_BUDGET_SURFACES = Object.freeze(['secretary', 'manager', 'worker'])

const SURFACE_LABELS = Object.freeze({ secretary: '秘书面', manager: '总管面', worker: '执行者面' })
const SCOPE_LABELS = Object.freeze({
  role: 'role 正文',
  'layers+announcement': 'layers(env+habits)+公告',
  face: '单面注入合计',
})

/** UTF-8 字节数（非字符串按空串计，永不抛）。 */
export function byteLengthOf(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8')
}

/** 字节 → 近似 token（尺子 5.7B/token；仅展示/估算，硬门用字节）。 */
export function estimateTokens(bytes) {
  const value = Number.isFinite(bytes) && bytes >= 0 ? bytes : 0
  return value / BYTES_PER_TOKEN
}

/** 面中文名（未知面按秘书面口径，保守）。 */
function surfaceLabelOf(surface) {
  return SURFACE_LABELS[surface] ?? SURFACE_LABELS.secretary
}

/** 归一化面（三条合法面；未知 ⇒ secretary，保守）。 */
function normalizeSurface(surface) {
  return typeof surface === 'string' && Object.prototype.hasOwnProperty.call(SURFACE_LABELS, surface) ? surface : 'secretary'
}

/**
 * 计量一面注入预算（role 正文 / layers+公告 / 单面合计）。
 *
 * @param {{surface?: string, roleText?: string, layersBlock?: string, announcementBlock?: string,
 *   layersLimitBytes?: number}} [input]
 *   layersLimitBytes：有效层总量预算（settings `promptLayersBudgetBytes` 归一值；缺省/非法 ⇒ 默认 17,100）。
 * @returns {{
 *   ok: boolean, surface: string, surfaceLabel: string,
 *   bytes: {role:number, layers:number, announcement:number, layersPlusAnnouncement:number, total:number},
 *   tokens: {role:number, layers:number, announcement:number, layersPlusAnnouncement:number, total:number},
 *   limits: {role:number, layers:number, face:number},
 *   tokenLimits: {role:number, layers:number, face:number},
 *   over: Array<{scope:string, label:string, bytes:number, limit:number, tokenLimit:number, overBytes:number, pointer:string}>,
 *   message: string, pointer: string
 * }}
 */
export function measurePromptBudget(input) {
  if (input === null || typeof input !== 'object') {
    // 非法入参：结构化「读数不可用」（fail-soft，不抛；运行期调用方按告警处理）。
    return {
      ok: false,
      code: 'prompt-budget/invalid-input',
      surface: 'secretary',
      surfaceLabel: SURFACE_LABELS.secretary,
      bytes: { role: 0, layers: 0, announcement: 0, layersPlusAnnouncement: 0, total: 0 },
      tokens: { role: 0, layers: 0, announcement: 0, layersPlusAnnouncement: 0, total: 0 },
      limits: { ...PROMPT_BYTE_BUDGET },
      tokenLimits: { ...PROMPT_TOKEN_BUDGET },
      over: [],
      message: `读数不可用（input 须为对象）⇒ 无法判定注入预算；指针 ${PROMPT_BUDGET_POINTER}`,
      pointer: PROMPT_BUDGET_POINTER,
    }
  }
  const source = input
  const surface = normalizeSurface(source.surface)
  const roleBytes = byteLengthOf(source.roleText)
  const layersBytes = byteLengthOf(source.layersBlock)
  const announcementBytes = byteLengthOf(source.announcementBlock)
  const layersPlusAnnouncement = layersBytes + announcementBytes
  const total = roleBytes + layersPlusAnnouncement
  // 早期：layers 可经 settings 调；face = role + layers 自动联动（role 固定）。
  const limits = byteBudgetFor(source.layersLimitBytes)
  const tokenLimits = { role: estimateTokens(limits.role), layers: estimateTokens(limits.layers), face: estimateTokens(limits.face) }
  const bytes = { role: roleBytes, layers: layersBytes, announcement: announcementBytes, layersPlusAnnouncement, total }
  const tokens = {
    role: estimateTokens(roleBytes),
    layers: estimateTokens(layersBytes),
    announcement: estimateTokens(announcementBytes),
    layersPlusAnnouncement: estimateTokens(layersPlusAnnouncement),
    total: estimateTokens(total),
  }
  const label = surfaceLabelOf(surface)
  const over = []
  const pushIfOver = (scope, value, limit, tokenLimit) => {
    if (value <= limit) return
    over.push({
      scope,
      label: `${label} ${SCOPE_LABELS[scope] ?? scope}`,
      bytes: value,
      limit,
      tokenLimit,
      overBytes: value - limit,
      pointer: PROMPT_BUDGET_POINTER,
    })
  }
  pushIfOver('role', roleBytes, limits.role, tokenLimits.role)
  pushIfOver('layers+announcement', layersPlusAnnouncement, limits.layers, tokenLimits.layers)
  pushIfOver('face', total, limits.face, tokenLimits.face)
  const ok = over.length === 0
  const message = ok
    ? `${label}注入预算在限内：role ${roleBytes}B≤${limits.role}B、layers+公告 ${layersPlusAnnouncement}B≤${limits.layers}B、合计 ${total}B≤${limits.face}B（≈${tokens.total.toFixed(1)} tokens / ${tokenLimits.face.toFixed(0)}；尺子 ${BYTES_PER_TOKEN}B/token；指针 ${PROMPT_BUDGET_POINTER}）`
    : `${label}注入预算超限（warn-only）：${over.map((row) => `${row.label} ${row.bytes}B≈${estimateTokens(row.bytes).toFixed(1)} tokens 超 ${(row.limit / BYTES_PER_TOKEN).toFixed(0)}K 预算（限 ${row.limit}B，超 ${row.overBytes}B）`).join('；')}；指针 ${PROMPT_BUDGET_POINTER}`
  return { ok, surface, surfaceLabel: label, bytes, tokens, limits, tokenLimits, over, message, pointer: PROMPT_BUDGET_POINTER }
}

/** 预算是否在限内（缺省/非法结果按 false，保守）。 */
export function isPromptBudgetOk(measure) {
  return measure !== null && typeof measure === 'object' && measure.ok === true
}

/**
 * 运行期只读告警文案（超限才非空；**warn-only**：明确不阻断/不截断）。
 * 供 session-face trace / 看板/status 字段复用；未超限返回空串（不刷屏）。
 */
export function budgetWarningOf(measure) {
  if (isPromptBudgetOk(measure)) return ''
  const surface = typeof measure?.surfaceLabel === 'string' ? measure.surfaceLabel : surfaceLabelOf(measure?.surface)
  const detail = Array.isArray(measure?.over) && measure.over.length > 0
    ? measure.over.map((row) => `${row.label} ${row.bytes}B（超 ${row.overBytes}B）`).join('；')
    : '读数不可用'
  return `【提示词预算告警｜${surface}｜只读】${detail} ⇒ 超当前注入预算（role 固定 7K、layers 默认 3K 可调；字节硬门；warn-only：不阻断会话、不截断内容；清理指针 ${PROMPT_BUDGET_POINTER}）`
}

/**
 * 只读预算视图（status/看板复用；**不写盘、不抛**）。
 * 调用方给出每面的真实文本（session-face 激活注入块/role 正文/公告块）。
 *
 * @param {{layersLimitBytes?: number, secretary?: object, manager?: object, worker?: object}} [inputs]
 *   surface → measurePromptBudget 入参；`layersLimitBytes` 可放顶层（三面共用）或单面对象内（单面覆盖）。
 * @returns {{ok:boolean, limits:object, tokenLimits:object, surfaces:object, warnings:string[], pointer:string}}
 */
export function promptBudgetViewOf(inputs) {
  const source = inputs !== null && typeof inputs === 'object' ? inputs : {}
  const viewLayersLimit = normalizeLayersBudgetBytes(source.layersLimitBytes)
  const surfaces = {}
  const warnings = []
  for (const surface of PROMPT_BUDGET_SURFACES) {
    const given = source[surface]
    if (given === undefined || given === null) continue
    const input = { ...(typeof given === 'object' ? given : {}), surface }
    if (input.layersLimitBytes === undefined) input.layersLimitBytes = viewLayersLimit
    const measured = measurePromptBudget(input)
    surfaces[surface] = measured
    const warning = budgetWarningOf(measured)
    if (warning !== '') warnings.push(warning)
  }
  const limits = byteBudgetFor(viewLayersLimit)
  return {
    ok: warnings.length === 0,
    limits,
    tokenLimits: { role: estimateTokens(limits.role), layers: estimateTokens(limits.layers), face: estimateTokens(limits.face) },
    surfaces,
    warnings,
    pointer: PROMPT_BUDGET_POINTER,
  }
}
