/**
 * plugin/host/chain-required.js — G5「取消无链任务」**判据单一来源**（纯函数 / 零 IO / 永不抛）。
 *
 * 口径（授权文档 `docs/授权范围-2026-12-02-概念收敛与动态轮换.md` §一 G5 + §二 边界；
 * 用户原话：「不搞无链任务了，干脆一环链也可以啊」）：
 *  - **轻量小活直接做不建票**（不建票就无事发生）；**建了票（顶层自办/派执行者）的新任务一律走任务链（1 环亦可）**；
 *  - `route='manager'` = 任务链入口（秘书→总管的排链工单）⇒ 天然进链，**不提示**；
 *  - 已在链内（`chainId` / `parentAssignmentTicketId`）⇒ **不提示**；
 *  - **内部路径白名单**：自检/通知/机制自灌的 self 票必须照常（⛔ 硬拒绝会破坏内部路径）⇒ 由调用方传
 *    **代码级可证事实**（`internalOrigin:true` / `face:'internal'`），**⛔ 不按 session 名/票号名单硬编**；
 *  - 其余（顶层 self / 顶层 executor）⇒ `required:true`；
 *
 * 早期版本 R1（环＝监控锚点，2026-12-03 用户原话「需要先有环，但这属于强制总管填插件内容而已
 * （保证插件可以监控到）」）：**顶层 executor ＝ 派执行者，插件必须有环可监控 ⇒ 硬拒绝**（`reject:true`）。
 *  - 判据只看「是否已在链内」，**不看环数**（建链不预设环数；建 1 环也合法）；
 *  - ⛔ 不新增链/环/票/字段/事件 kind——拒绝发生在落票前（零写入），复用 `ticket/chain-required` 码；
 *  - 顶层 self（本会话自办、不派执行者）仍**只做软警告**（照旧落票，⛔ 不拒绝）；
 *  - 内部路径白名单（代码级事实）照旧 ⇒ 机制自灌票不受影响。
 *
 * 其它只产出**提示视图**：不改票字段、不改 state/schema、不新增事件 kind；
 * `ticket_create` 不触发时**不出现** `warning` 键 ⇒ 旧返回体逐字一致。
 */

/** 软警告码（对外唯一标识；`ticket_create` 返回体 `warning.code`）。 */
export const CHAIN_REQUIRED_CODE = 'ticket/chain-required'

/** 判据版本（报告/审计可引用；改判据须同步测试）。 */
export const CHAIN_REQUIRED_POLICY = 'g5-internal-whitelist-v2'

const ROUTES = Object.freeze(['self', 'executor', 'manager'])
/** 内部面标记（代码级事实：内部 hook 显式传入；⛔ 不是 session 名/票号名单）。 */
const INTERNAL_FACES = Object.freeze(['internal'])

const DEFAULT_MESSAGE = '新任务一律走任务链（1 环亦可）：顶层无链票只适合轻量小活；轻量小活直接做、不建票；其余任务请先建链（链内执行单元不受影响）。'

/**
 * 早期版本 R1（环＝监控锚点）：**顶层 executor 硬拒绝**文案。
 * 口径＝用户原话「需要先有环，但这属于强制总管填插件内容而已（保证插件可以监控到）」：
 * 派执行者前必须有环——环是插件盯 worker 的锚点，⛔ 环不控制总管怎么干活。
 */
export const DEFAULT_REJECT_MESSAGE = '派执行者前必须先有环（链）：顶层 executor 票没有 chainId，插件无法监控它。⛔ 未建链、未建票、未派单（零写入）。做法：先 superagent_chain_create({title, tasks:[{title,task}], contextRefs, contextRead}) 建链（1 环亦可，环数不预设：派几个执行者就建几环），再由链驱动建票；轻量小活（问答/查文件/单文件小改/单条命令）直接做、不建票、不派执行者。'

const DEFAULT_GUIDANCE = '先 superagent_chain_create({tasks:[…], contextRefs:[…]}) 建链（1 环亦可，链内执行单元自动带 chainId），再按链派执行单元；已是链内执行单元则忽略本提示。'

/** 建议的后续动作（只作提示文案；本模块不调用任何工具）。 */
const DEFAULT_NEXT_ACTIONS = Object.freeze([
  'superagent_chain_create({title, verbatim, task|tasks:[…], contextRefs:[…], contextRead:{refs,quotes}})',
  'superagent_ticket_create({title, verbatim, task, route:"executor", …}) 只能建顶层执行单元——链内执行单元由链驱动创建（自动带 chainId）',
  '轻量小活（问答/查文件/单文件小改/单条命令）⇒ 直接做、不建票',
])

/** 对象型判定（不读入参属性 ⇒ 不触发 getter；⛔ 非对象一律按空输入 fail-soft）。 */
function isPlainObjectLike(value) {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
  } catch {
    return false
  }
}

function textOf(value) {
  try {
    return typeof value === 'string' ? value.trim() : ''
  } catch {
    return ''
  }
}

/** 归一 route（未知值不抛；只用于判据，不改调用方入参）。 */
function normalizeRoute(value) {
  const text = textOf(value)
  return ROUTES.includes(text) ? text : 'executor'
}

/**
 * 判据：该建票是否应提示「走链」。
 *
 * 入参既可以是**原始参数**（`{route, chainId, parentAssignmentTicketId, face, internalOrigin}`），
 * 也可以是**已算出的判据结果**（同一判据函数的返回值；见 `chainRequiredAuditOf`/`chainRequiredWarningOf`）。
 * 后者只做**归一拷贝**，⛔ 不重新推导 reason（依赖只含 `Object.keys` 等，⛔ 不用 `in`/`Object.hasOwn`）。
 *
 * @param {object} [input]
 * @param {string} [input.route] 请求路由（self/executor/manager；未知 ⇒ 按 executor 保守判）
 * @param {string|null} [input.chainId] 票所属链（已在链内）
 * @param {string|null} [input.parentAssignmentTicketId] 链父单指针（已在链内）
 * @param {string} [input.face] 调用面（'secretary'|'lead'|'manager'|'worker'|'internal'；`internal` = 内部路径白名单）
 * @param {boolean} [input.internalOrigin] 内部机制路径的**代码级标记**（自检/通知等自灌票显式传 true）
 * @returns {{required:boolean, whitelisted:boolean, reason:string, guidance:string, code:string, message:string, nextActions:string[]}}
 *   - `required:true` ⇒ 无链业务票（调用方只做软警告）
 *   - `whitelisted:true` ⇒ 命中白名单（内部路径 / manager 入口 / 已在链内）⇒ 不提示
 *   - `reason`：`internal` | `manager-entry` | `in-chain` | `top-level-self` | `top-level-executor`
 */
export function chainRequiredOf(input) {
  try {
    const source = isPlainObjectLike(input) ? input : {}
    // 已是判据结果 ⇒ 归一拷贝（保持 required/whitelisted/reason 一致，⛔ 不二次推导）
    const keys = Object.keys(source)
    if (keys.includes('required') && keys.includes('reason')) {
      return {
        required: source.required === true,
        whitelisted: source.whitelisted === true,
        reject: source.reject === true,
        reason: textOf(source.reason),
        guidance: textOf(source.guidance),
        code: textOf(source.code) || CHAIN_REQUIRED_CODE,
        message: textOf(source.message),
        nextActions: Array.isArray(source.nextActions) ? source.nextActions.filter((row) => typeof row === 'string') : [],
      }
    }
    const route = normalizeRoute(source.route)
    const face = textOf(source.face).toLowerCase()
    // 内部路径 = 代码级事实之一：① 调用方显式 `internalOrigin:true`；② 注册面 `face:'internal'`；
    // ③ 调用方模块已在 `declareInternalOrigin()` 声明（按调用栈文件名匹配）。
    const internalOrigin = source.internalOrigin === true || declaredCallerOf() !== ''
    const whitelisted = (reason) => ({
      required: false,
      whitelisted: true,
      reject: false,
      reason,
      guidance: '',
      code: CHAIN_REQUIRED_CODE,
      message: '',
      nextActions: [],
    })
    // ① 内部路径白名单（代码级事实；⛔ 不看 session 名/票号）
    if (internalOrigin || INTERNAL_FACES.includes(face)) return whitelisted('internal')
    // ② 任务链入口（秘书→总管排链工单）天然进链
    if (route === 'manager') return whitelisted('manager-entry')
    // ③ 已在链内（链级 chainId，或链父单指针）
    if (textOf(source.chainId) !== '' || textOf(source.parentAssignmentTicketId) !== '') return whitelisted('in-chain')
    // ④ 其余 = 无环业务票（顶层 self / 顶层 executor）。
    //    早期版本 R1：派执行者（executor）＝「插件要监控的 worker」⇒ **必须有环可监控**；
    //    无环 ⇒ 拒（零写入）。顶层 self 不派 worker ⇒ 仍只软警告。
    const reason = route === 'self' ? 'top-level-self' : 'top-level-executor'
    const reject = reason === 'top-level-executor'
    return {
      required: true,
      whitelisted: false,
      reject,
      reason,
      guidance: DEFAULT_GUIDANCE,
      code: CHAIN_REQUIRED_CODE,
      message: reject ? DEFAULT_REJECT_MESSAGE : DEFAULT_MESSAGE,
      nextActions: [...DEFAULT_NEXT_ACTIONS],
    }
  } catch {
    // 永不抛：判据异常 ⇒ fail-soft 不提示（⛔ 不因判据故障阻断建票）
    return { required: false, whitelisted: false, reject: false, reason: 'undetermined', guidance: '', code: CHAIN_REQUIRED_CODE, message: '', nextActions: [] }
  }
}

/**
 * `ticket_create` 返回体要**只增**的 `warning` 对象；不触发 ⇒ `undefined`（调用方据此不加键）。
 * @param {object} input 同 `chainRequiredOf`
 * @returns {{code:string, message:string, guidance:string, nextActions:string[], reason:string}|undefined}
 */
export function chainRequiredWarningOf(input) {
  const verdict = chainRequiredOf(input)
  if (verdict === null || typeof verdict !== 'object' || verdict.required !== true) return undefined
  return {
    code: CHAIN_REQUIRED_CODE,
    message: verdict.message,
    guidance: verdict.guidance,
    nextActions: Array.isArray(verdict.nextActions) ? [...verdict.nextActions] : [],
    reason: verdict.reason,
  }
}

/**
 * `ticket/create` 审计事件**只增**字段：触发 ⇒ `{chainRequired:true, chainRequiredReason}`；否则 `{}`（不加键）。
 * @param {object} input 同 `chainRequiredOf`
 * @returns {object}
 */
export function chainRequiredAuditOf(input) {
  const verdict = chainRequiredOf(input)
  if (verdict === null || typeof verdict !== 'object' || verdict.required !== true) return {}
  return { chainRequired: true, chainRequiredReason: verdict.reason }
}

/**
 * 早期版本 R1（环＝监控锚点）：**无环派执行者**的拒绝载荷（`ticket_create` 落票前返回）。
 *
 * 边界（与 `ticket/chain-not-terminal` 同款形状，复用既有码，⛔ 不新增事件 kind）：
 *  - 只在 `reject === true`（顶层 executor 无环）时返回载荷；其余 ⇒ `undefined`（调用方照旧落票）；
 *  - `ledgerUnchanged:true` ⇒ 零落票、零事件、零 hook（调用方须在落票**之前**返回本载荷）；
 *  - 附 `guidance/message/nextActions` ⇒ 让总管看得到「为什么被拒 + 怎么建链」。
 *
 * @param {object} input 同 `chainRequiredOf`
 * @param {{workspace?:string}} [options]
 * @returns {undefined | {ok:false, code:string, message:string, workspace:string|null, ledgerUnchanged:true,
 *   reason:string, guidance:string, nextActions:string[], reject:true}}
 */
export function chainRequiredRejectPayloadOf(input, options = {}) {
  const verdict = chainRequiredOf(input)
  if (verdict === null || typeof verdict !== 'object' || verdict.reject !== true) return undefined
  const workspace = typeof options?.workspace === 'string' && options.workspace !== '' ? options.workspace : null
  return {
    ok: false,
    code: CHAIN_REQUIRED_CODE,
    message: verdict.message,
    workspace,
    ledgerUnchanged: true,
    reason: verdict.reason,
    guidance: verdict.guidance,
    nextActions: Array.isArray(verdict.nextActions) ? [...verdict.nextActions] : [],
    reject: true,
  }
}

/** 内部路径**显式声明**的模块集合（代码级可证事实；⛔ 不是 session 名/票号名单）。 */
const INTERNAL_ORIGIN_MODULES = new Set()

/**
 * 内部路径显式声明（R1 接线）：机制模块在**自己文件顶层**调用一次，声明「本模块是内部路径」。
 *
 * 调用点被视作**代码级事实**（源码里看得见的一行），而不是按 session 名/票号名单推断；
 * 声明后该模块经 `ticket_create` 建的票一律白名单（`reason:'internal'`）⇒ 不加软警告、不破坏内部路径。
 * - 幂等：重复/空模块名/非法入参 ⇒ 返回 `false`，⛔ 永不抛；
 * - 现盘**无任何模块声明**（自检/通知等机制都不经 `ticket_create` 建票，见 G5 报告内部生产者清单）。
 *
 * @param {string} moduleName 模块标识（建议 `plugin/host/<file>.js` 形式）
 * @returns {boolean} 本次是否新登记
 */
export function declareInternalOrigin(moduleName) {
  try {
    const name = textOf(moduleName)
    if (name === '' || INTERNAL_ORIGIN_MODULES.has(name)) return false
    INTERNAL_ORIGIN_MODULES.add(name)
    return true
  } catch {
    return false
  }
}

/** 路径归一（声明侧与调用栈侧必须用同一口径：⛔ 一侧解码一侧不解码）。 */
function normalizedPathOf(value) {
  try {
    const text = String(value ?? '').replace(/\\/g, '/').replace(/:(\d+)(?::\d+)?$/, '')
    return text
  } catch {
    return ''
  }
}

/**
 * 代码级调用方判定：按已声明模块匹配本次调用栈的文件名（Node 栈里的路径是 percent-encoded ⇒ 两侧都解码）。
 * ⛔ 仅内部路径白名单使用；任何异常 ⇒ `false`（fail-soft：判不出内部 ⇒ 照常提示，⛔ 不因判据故障放行/拒绝）。
 * @returns {string} 命中的声明模块名；未命中 ⇒ ''
 */
function declaredCallerOf() {
  try {
    if (INTERNAL_ORIGIN_MODULES.size === 0) return ''
    const stack = String(new Error().stack ?? '')
    if (stack === '') return ''
    const declared = new Map()
    for (const name of INTERNAL_ORIGIN_MODULES) {
      const key = normalizedPathOf(name)
      if (key !== '') declared.set(key, name)
    }
    const normalizedStack = decodePercentSafe(stack).replace(/\\/g, '/')
    for (const [key, name] of declared) {
      if (normalizedStack.includes(key)) return name
    }
    // 退化口径：栈里是相对路径片段（如 `plugin/host/x.js:12:3`）⇒ 允许后缀匹配
    for (const [key, name] of declared) {
      const segments = key.split('/').filter((row) => row !== '')
      const tail = segments.slice(-2).join('/')
      if (tail !== '' && normalizedStack.includes(tail)) return name
    }
    return ''
  } catch {
    return ''
  }
}

/** 百分号解码（非法序列保持原样；⛔ 永不抛）。 */
function decodePercentSafe(text) {
  try {
    return String(text).replace(/%[0-9A-Fa-f]{2}/g, (match) => {
      try { return decodeURIComponent(match) } catch { return match }
    })
  } catch {
    return String(text)
  }
}

/** 白名单判据（供测试/文档逐条引用；⛔ 生产链路只经 `chainRequiredOf`）。 */
export function chainRequiredPolicyOf() {
  return {
    code: CHAIN_REQUIRED_CODE,
    policy: CHAIN_REQUIRED_POLICY,
    routes: [...ROUTES],
    internalFaces: [...INTERNAL_FACES],
    whitelist: ['internalOrigin === true', "face === 'internal'", 'declareInternalOrigin(<module>) 已声明的调用方模块', "route === 'manager'", 'chainId 非空', 'parentAssignmentTicketId 非空'],
    declaredModules: [...INTERNAL_ORIGIN_MODULES],
    // 早期版本 R1（环＝监控锚点）：拒绝面单列（与软警告区分；⛔ 环数不参与判据）。
    rejected: ['top-level-executor'],
    warned: ['top-level-self'],
    ringCountIndependent: true,
  }
}

export { DEFAULT_GUIDANCE as CHAIN_REQUIRED_GUIDANCE, DEFAULT_MESSAGE as CHAIN_REQUIRED_MESSAGE, DEFAULT_NEXT_ACTIONS as CHAIN_REQUIRED_NEXT_ACTIONS, DEFAULT_REJECT_MESSAGE as CHAIN_REQUIRED_REJECT_MESSAGE }
