/**
 * session-identity-card.js — 建链体验修复 B3（2026-12-02）：`superagent_status` 只读「当前身份」段。
 *
 * 缺陷背景（授权文档 §零-2）：`chain_status` 返 `managerSessionId`/`ringManagerSessionId`/
 * `plannerManagerSessionId` 三字段但**无角色说明**；当日把规划总管（`manager-20261201-23`）与环总管
 * （`manager-20261202-123-r1`）搞混并向用户误断言 ⇒ 本模块给「本会话是谁」一个只读身份卡。
 *
 * 边界（授权 §二-3 + ring-plan §R3）：
 *  - **只增段**：只被 `tools/status.js` 两处 return 各追加一个 `identity` 键；⛔ 改任何既有字段。
 *  - **零写入**：只读派生（纯函数），⛔ 写 state / ⛔ 发事件 / ⛔ 改 schema。
 *  - 零 IO、零 `@deepseek-ai/*` import、永不抛（脏输入 ⇒ 兜底值，不炸 status）。
 *
 * 角色值域（**三层收敛**，用户 2026-12-03）：`secretary | manager | worker`
 * （+ `unknown`＝判定不了，如实标注，⛔ 硬凑三层之一）。
 * 架构事实：`lead（秘书）→ manager（总管）→ worker（执行者）`——**只有三层**；
 * 「链总管 / 环总管」只是「哪个总管负责哪一环」的**记账**，⛔ 不是第四层。
 * ⇒ 原 `ring-manager` 取值**降为** `manager` 的子属性 `roleSub`（`'ring-manager' | null`）；
 *   内部字段名（`plannerManagerSessionId` / `ringManagerSessionId` / `state.chains[].managers[]`）与
 *   `roleBasis` **全部保留不改**（字段照旧投影，⛔ 不再据此判角色）。
 * 判定顺序（**保守优先**）：worker ＞ 环总管（ring-manager）＞ `state.managers` 登记总管（roleSub:null）
 * ＞ secretary（root 且非总管）＞ unknown。
 *
 * ⚠ planner 判定删除（2026-12-03，用户裁定「删。归属树补全之后应该是沿着路径走的，从源头就不应该有这些野路子」）：
 *   旧 ③ 段「命中某链 `originSessionId` ⇒ `manager/planner`」是**旁路**——不过滤链终态，导致 lead 会话仅因
 *   创建过一条 stopped 链（实测 C-20261203-143）就被误判 `role:'manager', roleSub:'planner'`。
 *   ⇒ 删除该段；归属沿路径走：root(secretary) → manager(**唯一判据＝`state.managers` 登记**，见下) → worker(执行者)。
 *
 * ⚠ 补 `state.managers` 登记判据（2026-12-03 用户裁决「补——这是你亲口定的判据，不补的话删完反而更乱」）：
 *   本会话在 `state.managers[]` 有**未归档**登记行 ⇒ `role:'manager'`、`roleSub:null`、
 *   `roleBasis:'managers-registered'`（固定值，见 `IDENTITY_ROLE_BASIS`）、`chainId`＝唯一可解析所属链（否则 null）。
 *   位置：② ring-manager **之后**（挂靠链 `managers[]` 优先）、④ worker 弱证据 **之前**（防总管被自己的派单 attempts 判成 worker）。
 *
 * ⚠ attempt3 修正（总管更正 + 真机复现）：worker 判据原先**无条件**把 `ticket.attempts[]` 当执行者认账，但
 * 管理票（`route:'manager'`）的 attempts 记的是**被派单的总管本人**（`manager-assign.js:511`
 * `live.attempts.push({sessionId: member.id})` 同事务写）⇒ 规划总管被判成 worker（真机：链 C-20261202-128 的
 * originSessionId 命中 T-20261202-438 的 attempts）。现改为：**attempts 认账前先排除管理票**（route=manager，
 * 或 attempts 行记的正是该票 managerSessionId），并把 worker 判据拆成**强/弱**两级：
 *   强＝`ticket.workerSessionId` 命中 或 `ticket.id === sessionId`（执行者票本体）；
 *   弱＝执行者票的 `attempts[].sessionId` 命中。
 * 先判强（worker），再判管家（ring-manager）——只有管家没命中时，弱证据才落 worker
 * （⇒ 总管会话**永不被**自己的派单 attempts 判成 worker，执行者的历史 attempts 仍能认账）。
 *
 * 三字段语义**单一来源**＝`tools/views.js#chainManagerSplitOf`（本文件只消费其返回值；
 * ⛔ 第二套判定、⛔ 回退 planner 冒充 ring）。⛔ `originSessionId` 命中**不再**参与角色判定（planner 判定已删）。
 */

/** 角色值域（三层收敛；`unknown`＝证据不足，如实标）。`manager` 的子属性见 `MANAGER_ROLE_SUBS`。 */
export const IDENTITY_ROLES = Object.freeze(['secretary', 'manager', 'worker', 'unknown'])

/**
 * `manager` 的子属性值域（`roleSub`；⛔ 不是角色、⛔ 不是第四层）。
 *
 * - `'ring-manager'`：本会话＝该链 `managers[]` 里的**环总管**（当前环或历史环）；旧 `role:'ring-manager'`；
 * - `null`：其它角色（secretary / worker / unknown）＝**没有**子属性；**以及**「在 `state.managers` 登记但细分不出
 *   （`roleBasis:'managers-registered'`）」的总管——细分不出即 `null`（2026-12-03 用户裁决，⛔ 为此扩本表）。
 *
 * 判据仍由 `roleBasis` 如实给出（`#managers[…]`），本表只做**命名收敛**。
 * ⚠ 旧 `planner` 子属性已删（`originSessionId` 判定段整段移除，2026-12-03）⇒ 值域只剩 `'ring-manager'`。
 */
export const MANAGER_ROLE_SUBS = Object.freeze({ ringManager: 'ring-manager' })

/** `roleDetail` 文案（单一来源；⛔ 第二份副本）。三层收敛后按 `role` 取值，子属性由 `roleSub` 承担。 */
export const IDENTITY_ROLE_DETAILS = Object.freeze({
  secretary: 'secretary＝root 会话（本插件中文口径=秘书/lead）；本会话是用户直接对话的根会话，且不是任何链/票的总管或执行者',
  manager: 'manager＝总管（本会话是某条任务链的总管；具体承担哪个环节见 roleSub，⛔ 总管不存在第二层）',
  worker: 'worker＝执行者会话（票 workerSessionId／attempts[]，或 worker- 前缀派生会话）',
  unknown: 'unknown＝证据不足以为本会话判定角色（本工作区无链/票/总管登记命中，且不能确证是 root 主会话）；⛔ 不猜',
})

/** `notes[].kind` 枚举（notes 为结构化数组；前端/调用方可按 kind 取行）。 */
export const IDENTITY_NOTE_KINDS = Object.freeze({
  fields: 'fields',
  role: 'role',
  worker: 'worker',
  ambiguity: 'ambiguity',
})

/**
 * `roleBasis` 值域**单一来源表**（C2-4 / 环3 gap ①）。
 *
 * 每个 `identitySectionOf` 返回值都取自本表：
 *  - 固定值直接取 `IDENTITY_ROLE_BASIS.<KEY>`（含 `managers-registered`＝`state.managers` 登记命中，无参数）；
 *  - 带参数的三类用 `IDENTITY_ROLE_BASIS_TEMPLATES` 渲染（`chain#…` / `ticket#…`）；
 *  - `unknown` 的 `roleBasis` 只有本表列出的三种（`not-root` / `root-unrecorded` / `missing-session-id`）。
 *
 * ⚠ 逐字兼容：值字符串与改动前**逐字相同**（m173 既有断言 `root-session` / `not-root` /
 * `root-unrecorded` / `missing-session-id` / `chain:C-x#managers[archived]` 全部不变）。
 * R1/T-20261205-676：`root-attach-record` 已删（`state.leadSessions` attach 记录不再作为身份证据）。
 */
export const IDENTITY_ROLE_BASIS = Object.freeze({
  rootSession: 'root-session',
  rootUnrecorded: 'root-unrecorded',
  notRoot: 'not-root',
  missingSessionId: 'missing-session-id',
  // ③ `state.managers` 登记命中（**固定值**，无参数；⛔ 加进 TEMPLATES）。
  managersRegistered: 'managers-registered',
})

/** 带参数的 roleBasis 模板（唯一渲染入口；⛔ 各处手拼字符串）。 */
export const IDENTITY_ROLE_BASIS_TEMPLATES = Object.freeze({
  ringManagerCurrent: (chainId) => `chain:${chainId || '?'}#managers[current]`,
  ringManagerArchived: (chainId) => `chain:${chainId || '?'}#managers[archived]`,
  worker: (ticketId, via, strength) => `ticket:${ticketId ?? ''}#${via ?? ''}${strength === 'weak' ? '#weak' : ''}`,
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 文本归一（非字符串 ⇒ `''`；只 trim）。 */
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
/** 数组字段（非数组 ⇒ `[]`）。 */
const rowsOf = (value) => (Array.isArray(value) ? value.filter(isObject) : [])

/**
 * root 候选集（C2-3 / BL-4；纯函数、去重、保序）。
 *
 * 来源（**只认「未归档 scope 的 leadSessionId」派生证据**；R1/T-20261205-676 起
 * 工作区级 lead 单例 / `leadSessions` attach 记录已整体删除）：
 *  1. `input.rootSessionIds`（生产＝未归档 scope 的 `leadSessionId` 去重集）；
 *  2. `input.rootSessionId`（单值，纯函数向后兼容）。
 * 二者皆空 ⇒ `[]`（调用方据此判 `root-unrecorded`）。⚠ 刻意**不**并入 `panelTidy` / `promptLayersMilestone` /
 *   顶层票链 origin 等弱候选：那些是「推断的 lead」，用来判 secretary 会放大误判（保守优先）。
 *
 * @param {object} input
 * @returns {string[]}
 */
export function rootSessionIdsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const out = []
  const push = (value) => {
    const id = textOf(value)
    if (id !== '' && !out.includes(id)) out.push(id)
  }
  for (const id of Array.isArray(i.rootSessionIds) ? i.rootSessionIds : []) push(id)
  push(i.rootSessionId)
  return out
}

/**
 * 非归档链的 id 集合（只读；`archived:true` 或非空 `archivedAt` ⇒ 归档）。
 * @param {object} state
 * @returns {Array<string>} 活动链 id（**只用于计数/歧义提示**，⛔ 不据此挑链）
 */
export function activeChainIdsOf(state) {
  const doc = isObject(state) ? state : {}
  const chains = isObject(doc.chains) ? Object.values(doc.chains).filter(isObject) : []
  return chains
    .filter((chain) => chain.archived !== true && textOf(chain.archivedAt) === '')
    .map((chain) => textOf(chain.id))
    .filter((id) => id !== '')
}

/** 票是否为「管理票」（`route:'manager'`；缺 route 但记了 managerSessionId/managerName ⇒ 按管家票算）。 */
const isManagerTicket = (ticket) => {
  if (textOf(ticket?.route) === 'manager') return true
  return textOf(ticket?.route) === '' && (textOf(ticket?.managerSessionId) !== '' || textOf(ticket?.managerName) !== '')
}

/**
 * worker 认账判定（**纯 state**；只认账本显式登记，⛔ 不按会话名反查）。
 *
 * 分两级（attempt3 修正；见文件头「attempt3 修正」）：
 *  - **strong**（`workerSessionId` / 同 id 票）：执行者票本体登记 ⇒ 无条件认账（执行者票也不会是管理票）；
 *  - **weak**（`attempts[].sessionId`）：只在**排除管理票**后认账——管理票的 attempts 记的是被派单的总管
 *    （`manager-assign.js:511`），把它当执行者 ⇒ 规划总管被判成 worker（真机缺陷）。
 * 另：attempts 行若记的正是该票 `managerSessionId` ⇒ 该行是管家行，⛔ 不算 worker（双保险，防 route 缺失）。
 *
 * 调用方（`identitySectionOf`）先判 strong、再判 ring-manager（属 `role:'manager'`，靠 `roleSub:'ring-manager'` 区分）、
 * 再判 `state.managers` 登记（`roleBasis:'managers-registered'`、`roleSub:null`），最后才用 weak ——
 * 保证「总管会话」优先按总管判定，而「执行者（含历史 attempts 会话）」仍能认账。
 *
 * ⚠ 本工作区执行者会话 id 由宿主生成（`worker-<票号>-<随机>`，见 `workers.js` 文件头），
 *   不匹配票号 ⇒ 只能靠账本行认账；进程内注册表（`workers.js#isWorkerSession`）**不**在本模块使用
 *   （本模块保持纯函数；零注册表依赖 ⇒ 重启后判定稳定）。
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {{allowWeak?: boolean}} [options] `allowWeak`（缺省 true）＝是否启用 attempts 弱证据
 * @returns {{match:boolean, ticketId?:string, via?:'worker-session-id'|'attempt-session-id'|'ticket-id', strength?:'strong'|'weak'}}
 */
export function workerBindingOf(state, sessionId, options = {}) {
  const sid = textOf(sessionId)
  if (sid === '') return { match: false }
  const allowWeak = !isObject(options) || options.allowWeak !== false
  const doc = isObject(state) ? state : {}
  const tickets = isObject(doc.tickets) ? Object.values(doc.tickets).filter(isObject) : []
  // ── strong ①：执行者票 workerSessionId（管理票不认）
  for (const ticket of tickets) {
    if (isManagerTicket(ticket)) continue
    if (textOf(ticket.workerSessionId) === sid) return { match: true, ticketId: textOf(ticket.id), via: 'worker-session-id', strength: 'strong' }
  }
  // ── strong ②：票 id 即会话 id（且该票有 worker 痕迹）
  for (const ticket of tickets) {
    if (textOf(ticket.id) !== sid) continue
    if (isManagerTicket(ticket)) continue
    if (textOf(ticket.workerSessionId) !== '' || rowsOf(ticket.attempts).length > 0) {
      return { match: true, ticketId: textOf(ticket.id), via: 'ticket-id', strength: 'strong' }
    }
  }
  // ── weak：执行者票 attempts[]（⚠ 排除管理票 + 排除管家行）
  if (!allowWeak) return { match: false }
  for (const ticket of tickets) {
    if (isManagerTicket(ticket)) continue
    const managerSessionId = textOf(ticket.managerSessionId)
    const attempts = rowsOf(ticket.attempts)
    const hit = attempts.some((attempt) => textOf(attempt.sessionId) === sid)
    if (!hit) continue
    if (managerSessionId !== '' && managerSessionId === sid) continue // 管家行（该票派给了本会话）⇒ ⛔ worker
    return { match: true, ticketId: textOf(ticket.id), via: 'attempt-session-id', strength: 'weak' }
  }
  return { match: false }
}

/**
 * 三字段对应说明（结构化；`fields` 值原样来自 `chainManagerSplitOf`，⛔ 重新推导/⛔ 回退）。
 * @param {object|null} fields
 * @returns {Array<{kind:string, text:string}>}
 */
export function fieldNotesOf(fields) {
  const f = isObject(fields) ? fields : {}
  const show = (value) => (textOf(value) === '' ? 'null' : textOf(value))
  return [
    {
      kind: IDENTITY_NOTE_KINDS.fields,
      text: `managerSessionId＝旧字段原样（per-ticket 下链上常为规划总管/排链会话，⛔ 不代表当前环总管）：${show(f.managerSessionId)}`,
    },
    {
      kind: IDENTITY_NOTE_KINDS.fields,
      text: `ringManagerSessionId＝当前环（cursor+1）未归档环总管；未注册/已归档 ⇒ null（⛔ 不回退 planner）：${show(f.ringManagerSessionId)}`,
    },
    {
      kind: IDENTITY_NOTE_KINDS.fields,
      text: `plannerManagerSessionId＝originSessionId 且已在 state.managers 登记（未登记 ⇒ null；originSessionId 原值另给，保留追溯）：${show(f.plannerManagerSessionId)}`,
    },
  ]
}

/**
 * 本会话在账本里的身份投影（**纯函数**；零 IO；永不抛）。
 *
 * @param {{
 *   sessionId?: string,
 *   chains?: Array<object>|object,
 *   tickets?: object,
 *   managers?: Array<object>,
 *   splitOf?: (chain: object, state: object) => object,
 *   rootSessionId?: string,
 *   rootSessionIds?: string[],
 * }} [input]
 *   `chains`：链行数组（或 `state.chains` 映射）；`managers`：`state.managers` 数组；
 *   `splitOf`：三字段投影来源（生产传 `views.js#chainManagerSplitOf`；缺省 ⇒ 退化投影并标 `degraded`）。
 *   root 证据（R1/T-20261205-676）：`rootSessionIds`（未归档 scope 的 `leadSessionId` 候选集）与
 *   `rootSessionId`（单值向后兼容）取并集；scope lead 本身由 `validateSession` 做过根校验
 *   （生产经 `tools/status.js#identityOfStatus` 传入）。⛔ 不再以 `state.leadSession/leadSessions` 为证据。
 * @returns {{
 *   sessionId: string|null,
 *   role: 'secretary'|'manager'|'worker'|'unknown',
 *   roleSub: 'ring-manager'|null,
 *   roleDetail: string,
 *   roleBasis: string,
 *   chainId: string|null,
 *   ring: number|null,
 *   fields: {managerSessionId: string|null, ringManagerSessionId: string|null, plannerManagerSessionId: string|null},
 *   notes: Array<{kind: string, text: string}>,
 *   degraded: boolean,
 * }}
 */
export function identitySectionOf(input = {}) {
  const i = isObject(input) ? input : {}
  const sessionId = textOf(i.sessionId) === '' ? null : textOf(i.sessionId)
  const degraded = typeof i.splitOf !== 'function'

  // 只读归一账本视图（供 splitOf 用：state.managers + state.chains）。
  const chainRows = Array.isArray(i.chains)
    ? i.chains.filter(isObject)
    : (isObject(i.chains) ? Object.values(i.chains).filter(isObject) : [])
  const managerRows = rowsOf(i.managers)
  const stateView = {
    managers: managerRows,
    chains: Object.fromEntries(chainRows.map((chain) => [textOf(chain.id), chain]).filter(([id]) => id !== '')),
    tickets: isObject(i.tickets) ? i.tickets : {},
  }
  /** 低层兜底投影（仅 `degraded` 时用；与 `chainManagerSplitOf` 同形，⛔ 回退 planner）。 */
  const fallbackSplit = (chain) => {
    const currentRing = Number.isInteger(chain?.cursor) ? chain.cursor + 1 : 1
    const ringRow = rowsOf(chain?.managers).find((row) => row.ring === currentRing)
    const originId = textOf(chain?.originSessionId)
    const registered = originId !== '' && managerRows.some((row) => textOf(row.sessionId) === originId)
    return {
      plannerManagerSessionId: registered ? originId : null,
      originSessionId: originId === '' ? null : originId,
      plannerManagerName: null,
      // 当前环命中且未归档 ⇒ 会话 id；否则 null（⛔ 不回退 planner）。
      ringManagerSessionId: ringRow !== undefined && textOf(ringRow.archivedAt) === '' ? (textOf(ringRow.sessionId) || null) : null,
      managerSessionId: textOf(chain?.managerSessionId) || null,
    }
  }
  const splitOf = degraded ? fallbackSplit : i.splitOf

  const empty = () => ({ managerSessionId: null, ringManagerSessionId: null, plannerManagerSessionId: null })
  const base = {
    sessionId,
    role: 'unknown',
    roleSub: null,
    roleDetail: IDENTITY_ROLE_DETAILS.unknown,
    roleBasis: 'none',
    chainId: null,
    ring: null,
    fields: empty(),
    notes: [],
    degraded,
  }
  if (sessionId === null) return { ...base, roleBasis: IDENTITY_ROLE_BASIS.missingSessionId }

  // ① worker（**强证据**）：执行者票 `workerSessionId` / 同 id 票（⛔ 管理票的 attempts 不参与）。
  //    ⚠ attempts 弱证据被**推迟**到 ④（②③ 管家判定之后）：管理票 attempts 记的是被派单的总管本人
  //    （`manager-assign.js:511`），若在此无条件认账 ⇒ 规划总管被判成 worker（attempt3 真机缺陷）。
  const strongWorker = workerBindingOf(stateView, sessionId, { allowWeak: false })
  if (strongWorker.match) return workerSectionOf(base, stateView, chainRows, splitOf, strongWorker)

  // ② ring-manager：命中某链 `managers[]` 的 sessionId（⛔ 未归档 = 当前环口径，与 ringManagerSessionId 同源）。
  //    ⚠ 两遍扫描：**先**找「当前环」命中（跨链优先当前环），一遍都没命中才认「非当前环（已归档环）」——
  //    否则同一会话既在旧链的归档环、又在新链的当前环时，会因链行顺序先返回旧链（2026-12-03 补 managers 判据时修正：
  //    旧实现单循环遇归档环即 return，与新分支合用时会把「当前环总管」误判成 managers-registered/非当前环）。
  for (const chain of chainRows) {
    const split = safeSplit(splitOf, chain, stateView)
    if (textOf(split.ringManagerSessionId) !== sessionId) continue
    const hitRingRow = rowsOf(chain.managers).find((row) => textOf(row.sessionId) === sessionId)
    return {
      ...base,
      role: 'manager',
      roleSub: MANAGER_ROLE_SUBS.ringManager,
      // 首段＝用户裁定措辞「总管」；第二段只写**证据直接支持**的事实（managers[] 当前环命中），
      // ⛔ 不写「承担…职责」这类推断措辞（D1 裁定 2026-12-03）。
      roleDetail: `${IDENTITY_ROLE_DETAILS.manager}（本会话是链 ${textOf(chain.id) || '?'} 当前环的总管：managers[] 当前环命中）`,
      roleBasis: IDENTITY_ROLE_BASIS_TEMPLATES.ringManagerCurrent(textOf(chain.id)),
      chainId: textOf(chain.id) || null,
      ring: Number.isInteger(hitRingRow?.ring) ? hitRingRow.ring : null,
      fields: pickFields(split),
      notes: [
        { kind: IDENTITY_NOTE_KINDS.role, text: '本会话＝该链**当前环**总管（ringManagerSessionId 指向本会话）' },
        ...fieldNotesOf(pickFields(split)),
      ],
    }
  }
  for (const chain of chainRows) {
    const hitRingRow = rowsOf(chain.managers).find((row) => textOf(row.sessionId) === sessionId)
    if (hitRingRow === undefined) continue
    const split = safeSplit(splitOf, chain, stateView)
    // 命中历史环（已归档）⇒ 仍是总管（roleSub='ring-manager'），但如实标「非当前环」。
    return {
      ...base,
      role: 'manager',
      roleSub: MANAGER_ROLE_SUBS.ringManager,
      // 同 ring 分支：只写「登记在 managers[] 但非当前环」这一可核事实（⛔ 推断措辞）。
      roleDetail: `${IDENTITY_ROLE_DETAILS.manager}（本会话登记在链 ${textOf(chain.id) || '?'} 的 managers[] 但非当前环）`,
      roleBasis: IDENTITY_ROLE_BASIS_TEMPLATES.ringManagerArchived(textOf(chain.id)),
      chainId: textOf(chain.id) || null,
      ring: Number.isInteger(hitRingRow.ring) ? hitRingRow.ring : null,
      fields: pickFields(split),
      notes: [
        { kind: IDENTITY_NOTE_KINDS.role, text: '本会话登记在该链 managers[] 但**非当前环**（已归档/已被后续环顶替）⇒ ⛔ 不是当前环总管' },
        ...fieldNotesOf(pickFields(split)),
      ],
    }
  }

  // ③ state.managers 登记：本会话在 `state.managers[]` 有**未归档**登记行 ⇒ `manager`（roleSub:null）。
  //    用户 2026-12-03 裁定「总管身份的唯一判据＝state.managers 登记」；planner 旁路（originSessionId）已删。
  //    ⚠ 位置硬约束：在 ② ring-manager **之后**（挂靠链 managers[] 的仍优先判 ring-manager）、
  //    在 ④ worker 弱证据 **之前**（防总管被自己的派单 attempts 判成 worker）。
  //    roleSub 细分不出 ⇒ `null`（⛔ 扩 MANAGER_ROLE_SUBS）；chainId 仅在**唯一**可解析所属链时给值。
  const managerRow = managerRows.find((row) => textOf(row.sessionId) === sessionId && !isArchivedManagerRow(row))
  if (managerRow !== undefined) {
    const ownedChainIds = chainIdsOfManager(stateView, chainRows, sessionId)
    const ownedChainId = ownedChainIds.length === 1 ? ownedChainIds[0] : null
    return {
      ...base,
      role: 'manager',
      roleSub: null,
      // 只写证据直接支持的事实：登记在 state.managers 且该行未归档（⛔ 推断措辞）。
      roleDetail: `${IDENTITY_ROLE_DETAILS.manager}（本会话登记在 state.managers 且未归档）`,
      roleBasis: IDENTITY_ROLE_BASIS.managersRegistered,
      chainId: ownedChainId,
      ring: null,
      fields: empty(),
      notes: [
        {
          kind: IDENTITY_NOTE_KINDS.role,
          text: ownedChainIds.length === 1
            ? `本会话＝总管（命中 state.managers 登记行且未归档）；所属链唯一可解析 ⇒ chainId=${ownedChainId}`
            : ownedChainIds.length === 0
              ? '本会话＝总管（命中 state.managers 登记行且未归档）；账本无其所属链登记 ⇒ chainId=null（⛔ 按名字/印象猜链）'
              : `本会话＝总管（命中 state.managers 登记行且未归档）；可解析所属链 ${ownedChainIds.length} 条（${ownedChainIds.slice(0, 3).join(', ')}${ownedChainIds.length > 3 ? ' …' : ''}）⇒ 不唯一，chainId=null`,
        },
        ...fieldNotesOf(empty()),
      ],
    }
  }

  // ④ worker（**弱证据**）：执行者票 `attempts[].sessionId` 命中，且①强证据与②③管家判定均未命中
  //    ⇒ 才落 worker（这样「被派单过的总管」优先按管家判，而执行者的历史 attempts 会话仍能认账）。
  const weakWorker = workerBindingOf(stateView, sessionId)
  if (weakWorker.match) return workerSectionOf(base, stateView, chainRows, splitOf, weakWorker)

  // ⑤ 不命中任何总管/执行者 ⇒ root 且非总管 ⇒ secretary（1A 允许）；无法证明是 root ⇒ unknown。
  //
  // R1（T-20261205-676，用户裁定「把工作区 lead 那个设定彻底删干净。兜底是建立 scope 那个会话」）：
  // root 证据 = **未归档 scope 的 `leadSessionId`**（由 `tools/status.js#identityOfStatus` 投影成
  // `rootSessionIds/rootSessionId`；scope lead 本身已由 `validateSession` 做过根校验）。
  // ⛔ 不再以 `state.leadSession` / `state.leadSessions`（attach 记录）为身份证据；无证据 ⇒ `root-unrecorded`（unknown）。
  const rootIds = rootSessionIdsOf(i)
  const activeChainIds = activeChainIdsOf(stateView)
  const ambiguityNotes = []
  if (activeChainIds.length >= 2) {
    ambiguityNotes.push({
      kind: IDENTITY_NOTE_KINDS.ambiguity,
      text: `本工作区有 ${activeChainIds.length} 条活动链（${activeChainIds.slice(0, 5).join(', ')}${activeChainIds.length > 5 ? ' …' : ''}）⇒ 结论：{role:'unknown', chainId:null, ring:null, roleBasis:'chain-ambiguous', activeChainCount:${activeChainIds.length}}；⛔ 不靠推断把任何一条链/环认作本会话所属`,
    })
  } else if (activeChainIds.length === 1) {
    ambiguityNotes.push({
      kind: IDENTITY_NOTE_KINDS.ambiguity,
      text: `本工作区仅 1 条活动链 ${activeChainIds[0]}，但本会话未在该链登记为总管/执行者 ⇒ 不据此认链（chainId/ring 仍为 null）`,
    })
  }
  if (rootIds.length === 0) {
    // attempt3 修正：旧实现此处**兜底判 secretary（root-inferred）**⇒ 无 root 证据时任何陌生会话都冒充秘书。
    // 现改为 unknown：无未归档 scope lead 证据时**无法证明**本会话是 root（root 只为 secretary 的必要条件），
    // 任何「按 root 推断」都与授权 §三-2「正确区分角色」冲突 ⇒ 如实 unknown（⛔ 硬凑 secretary）。
    return {
      ...base,
      role: 'unknown',
      roleDetail: `${IDENTITY_ROLE_DETAILS.unknown}；⚠ 本工作区无未归档 scope 的 leadSessionId 证据 ⇒ 无法证明本会话是 root 主会话（root 是 secretary 的必要条件，⛔ 不按 root 推断 secretary）`,
      roleBasis: IDENTITY_ROLE_BASIS.rootUnrecorded,
      notes: [
        { kind: IDENTITY_NOTE_KINDS.role, text: '账本无未归档 scope lead 证据 ⇒ 角色 unknown（无法证明本会话是 root，⛔ 按 root 推断 secretary）；补证路径=为对象所属 scope 设置 leadSessionId（新建 scope 用 scope_create 显式 lead；既有 scope 改 lead 用 superagent_handover）' },
        ...fieldNotesOf(empty()),
        ...ambiguityNotes,
      ],
    }
  }
  if (rootIds.includes(sessionId)) {
    return {
      ...base,
      role: 'secretary',
      roleDetail: IDENTITY_ROLE_DETAILS.secretary,
      roleBasis: IDENTITY_ROLE_BASIS.rootSession,
      notes: [{
        kind: IDENTITY_NOTE_KINDS.role,
        text: '本会话＝未归档 scope 的 lead（leadSessionId 命中，且已过 validateSession 根校验）且非总管/执行者 ⇒ secretary',
      }, ...fieldNotesOf(empty()), ...ambiguityNotes],
    }
  }
  return {
    ...base,
    roleBasis: IDENTITY_ROLE_BASIS.notRoot,
    notes: [
      {
        kind: IDENTITY_NOTE_KINDS.role,
        text: `本会话 ≠ 账本 root 会话（${rootIds.slice(0, 3).join(', ')}${rootIds.length > 3 ? ' …' : ''}）且未命中任何总管/执行者登记 ⇒ 角色未知（⛔ 不按 root 推断 secretary）`,
      },
      ...fieldNotesOf(empty()),
      ...ambiguityNotes,
    ],
  }
}

/**
 * `state.managers[]` 行是否已归档（`archivedAt` 非空 或 `archived:true`；旧/兼容形状）。
 * ⚠ 同口径【已核实】：`session-cleanup.js:489-503` `archivedManagerRowsOf`（`row.archived === true || textOf(row.archivedAt) !== ''`）
 *   与 `notification-address.js:173-179` 同判据。⛔ 不 import 那两个模块（本模块保持零 IO、零跨模块 import）。
 */
function isArchivedManagerRow(row) {
  return row.archived === true || textOf(row.archivedAt) !== ''
}

/**
 * 本会话作为总管可解析到的所属链 id（唯一化、保序；仅认账本显式登记）。
 *
 * 证据（**只认显式行**，⛔ 按名字/印象推断）：`chain.managers[].sessionId`（任意环，含已归档环）或
 * `chain.managerSessionId`。`chain.originSessionId` **不计入**——它只说明「谁创建了链」，
 * 正是 2026-12-03 用户裁定删除的 planner 旁路（若计入，lead 会因创建过 stopped 链又被认成总管）。
 *
 * @param {{chains: object}} stateView
 * @param {object[]} chainRows
 * @param {string} sessionId
 * @returns {string[]}
 */
function chainIdsOfManager(stateView, chainRows, sessionId) {
  const sid = textOf(sessionId)
  if (sid === '') return []
  const out = []
  for (const chain of chainRows) {
    const chainId = textOf(chain.id)
    if (chainId === '' || out.includes(chainId)) continue
    const inManagers = rowsOf(chain.managers).some((row) => textOf(row.sessionId) === sid)
    if (!inManagers && textOf(chain.managerSessionId) !== sid) continue
    out.push(chainId)
  }
  // `state.chains` 已按 id 去重；`stateView.chains` 只作同源兜底（链行缺 `id` 字段时按映射键认）。
  for (const [chainId, chain] of Object.entries(isObject(stateView?.chains) ? stateView.chains : {})) {
    if (textOf(chainId) === '' || out.includes(chainId) || !isObject(chain)) continue
    const inManagers = rowsOf(chain.managers).some((row) => textOf(row.sessionId) === sid)
    if (inManagers || textOf(chain.managerSessionId) === sid) out.push(chainId)
  }
  return out
}

/** 票所属链 id（无 ⇒ `''`）。 */
function chainIdOfTicket(stateView, ticketId) {
  const id = textOf(ticketId)
  if (id === '') return ''
  const ticket = isObject(stateView.tickets) ? stateView.tickets[id] : undefined
  return isObject(ticket) ? textOf(ticket.chainId) : ''
}

/** worker 段（强/弱证据共用；`strength` 如实写进 roleBasis，⛔ 混说）。 */
function workerSectionOf(base, stateView, chainRows, splitOf, worker) {
  const chain = chainRows.find((row) => textOf(row.id) === chainIdOfTicket(stateView, worker.ticketId))
  const split = chain === undefined ? { managerSessionId: null, ringManagerSessionId: null, plannerManagerSessionId: null } : safeSplit(splitOf, chain, stateView)
  const fields = pickFields(split)
  const strengthText = worker.strength === 'weak' ? '（弱证据：执行者票 attempts[]，且未命中任何总管判定）' : ''
  return {
    ...base,
    role: 'worker',
    roleDetail: IDENTITY_ROLE_DETAILS.worker,
    roleBasis: IDENTITY_ROLE_BASIS_TEMPLATES.worker(worker.ticketId, worker.via, worker.strength),
    chainId: chain === undefined ? null : (textOf(chain.id) || null),
    ring: null,
    fields,
    notes: [{ kind: IDENTITY_NOTE_KINDS.worker, text: `本会话是执行者：命中票 ${worker.ticketId ?? '(未知)'}（${worker.via ?? 'ledger'}）${strengthText}；执行者会话 ⛔ 不是总管，不得注册为环总管` }, ...fieldNotesOf(fields)],
  }
}

/** 调 splitOf（脏输入/抛错 ⇒ 空字段；永不抛）。 */
function safeSplit(splitOf, chain, stateView) {
  try {
    const result = splitOf(chain, stateView)
    return isObject(result) ? result : {}
  } catch {
    return {}
  }
}

/** 三字段投影（`null` 统一；⛔ 回退/⛔ 补值）。 */
function pickFields(split) {
  const s = isObject(split) ? split : {}
  const norm = (value) => (textOf(value) === '' ? null : textOf(value))
  return {
    managerSessionId: norm(s.managerSessionId),
    ringManagerSessionId: norm(s.ringManagerSessionId),
    plannerManagerSessionId: norm(s.plannerManagerSessionId),
  }
}
