// 来源：[AI生成]
// plugin/host/tools/family-params.js — 家族工具（ticket / scope）的 action 分发 + 参数合并 + 薄壳构造
//
// O7-R1（2026-12-03 领导裁定 E1 · note #10/#11 终裁）：
//   `ticket_*` 7 个（create/list/show/retry/note/abandon/stop）→ `superagent_ticket({action})`
//   `scope_*` 9 个（create/sync/list/update/release/archive/drop/add/abandon）→ `superagent_scope({action})`
//   16 个旧名各留一个**薄壳**（原样转发旧 handler；不进 TOOL_DEFS/ALL_TOOL_NAMES）。
//
// 本模块只做三件事：
//   ① action → 旧子定义（**逐字提取的 TOOL_DEFS 原对象**）的纯分发（⛔ 不改子 handler 逻辑）；
//   ② 家族参数 schema 合并（同名参数共享同一叶引用 ⇒ JSON 序列化天然去重，省 token）；
//   ③ 总管面 **action 级权限下沉**（⛔ 不得因合并而放宽）。

import { objectSchema } from '../storage.js'

// ── action 枚举（顺序=文档顺序）──
export const TICKET_ACTIONS = Object.freeze(['create', 'list', 'show', 'retry', 'note', 'abandon', 'stop'])
export const SCOPE_ACTIONS = Object.freeze(['create', 'sync', 'list', 'update', 'release', 'archive', 'drop', 'add', 'abandon'])

/** 家族描述（⛔ 冗长：逐 action 说明放 `action` 参数 description 里，不重复两遍）。 */
export const TICKET_FAMILY_DESCRIPTION =
  '执行单元统一入口（action 选动作；旧工具名仍可用=兼容薄壳）。'
export const SCOPE_FAMILY_DESCRIPTION =
  '授权范围账本统一入口（action 选动作；旧工具名仍可用=兼容薄壳）。'

/** action 参数说明（逐 action 一句话；这是模型选动作的唯一依据，保持紧凑）。 */
export const TICKET_ACTION_DESCRIPTION =
  'create=建票（主会话核心；写用户原话/任务/交付）｜list=列执行单元（可按 status/route 过滤）｜show=看单个详情｜retry=重试 done/needs_you（含旧 failed/interrupted）｜note=追加备注（不覆盖）｜abandon=显式废弃(需求取消；仅秘书面；过 Q12 审核)｜stop=暂停(仅秘书面；R2 起=paused 可恢复；链内当前环需 confirm:\"chain-ring\")'
export const SCOPE_ACTION_DESCRIPTION =
  'create=建账本｜sync=源文档对账｜list=只读查询（秘书+总管面）｜update=更新/绑定/写 state｜release=唯一建票入口（仅秘书面）｜archive=归档已收口账本（仅秘书面）｜drop=软删项（仅秘书面；过 Q12）｜add=显式加项（仅秘书面；过 Q12）｜abandon=显式废弃 item（仅秘书面；过 Q12）'

/**
 * 合并子定义的 parameters → 家族参数 schema。
 *
 * 关键取舍（token 优先，不牺牲可调用性）：
 *  - 家族层**不设 required**：required 随 action 变化，写死任一集合都会被宿主前置拒绝（dsh-tools 会校验）；
 *    旧工具各自的必填校验**在子 handler 内本来就有**（stringArg({required:true})/fail()）⇒ 语义不丢。
 *  - 同名参数只留**一个叶对象引用**；不同源时取字段更全者（单一引用 + 信息最全）。
 *  - ⚠️ **必须跳过 `action`**：子定义里的 action 是旧工具自己的子动作（如 ticket_abandon 的 abandon|restore），
 *    合并进来会覆盖家族 action 枚举（实测事故：enum 变成 ["abandon","restore"]，其余 action 无法调用）。
 *
 * @param {Array<object>} defs 旧子定义（含 parameters）
 * @returns {object} JSON Schema
 */
export function mergeFamilyParameters(defs) {
  const properties = {}
  const sizeOf = (v) => (v !== null && typeof v === 'object' ? Object.keys(v).length : 0)
  for (const def of defs) {
    const props = def?.parameters?.properties
    if (props === null || typeof props !== 'object') continue
    for (const [key, value] of Object.entries(props)) {
      if (key === 'action') continue
      const existing = properties[key]
      if (existing === undefined || sizeOf(value) > sizeOf(existing)) properties[key] = value
    }
  }
  return { type: 'object', properties, additionalProperties: false }
}

/**
 * 构造家族工具定义（TOOL_DEFS 元素形态）。
 *
 * @param {object} input
 * @param {string} input.name 家族工具名
 * @param {string} input.description 家族描述
 * @param {readonly string[]} input.actions
 * @param {string} input.actionDescription `action` 参数说明
 * @param {string} input.defaultAction 缺省 action
 * @param {(args:object)=>string|undefined} [input.legacyAction] 旧调用形状兼容（可选）：
 *        返回 undefined ⇒ 用 defaultAction；返回字符串 ⇒ 用它（须在枚举内）。
 *        ⚠️ 存在意义：合并前的**两个工具都可省略参数调用**时（如旧 `notice_clear({})` 全清），
 *        单靠 defaultAction 会把旧调用错分派到另一半 ⇒ 用本钩子按参数形状还原旧语义。
 *        抛出的错误按 invalid-args 处理（不把形状错误吞成 defaultAction）。
 * @param {Array<[string, object]>} input.entries [action, 旧子定义] 对
 * @param {(action:string, ctx:object)=>object|undefined} input.faceGate 面级权限门
 * @returns {object}
 */
export function buildFamilyDef({ name, description, actions, actionDescription, defaultAction, entries, faceGate, legacyAction }) {
  const actionList = Object.freeze([...actions])
  // 未给面门 ⇒ 放行（面级权限已由「该工具是否注册在本面」保证；禁止在 handler 里调用 undefined）。
  const gate = typeof faceGate === 'function' ? faceGate : () => undefined
  const map = new Map()
  for (const [action, def] of entries) {
    if (!actionList.includes(action)) throw new Error(`family ${name}: action ${action} 不在枚举`)
    if (typeof def?.handler !== 'function') throw new Error(`family ${name}: action ${action} 缺 handler`)
    if (map.has(action)) throw new Error(`family ${name}: action ${action} 重复登记`)
    map.set(action, def)
  }
  if (map.size !== actionList.length) throw new Error(`family ${name}: action 数与 handler 数不一致（${map.size}/${actionList.length}）`)
  const merged = mergeFamilyParameters(entries.map(([, def]) => def))
  // ⚠️ action 必须在 spread **之后**写，确保枚举不被任何子定义的 action 覆盖
  const parameters = objectSchema({ ...merged.properties, action: { type: 'string', enum: [...actionList], description: actionDescription } })
  const resolveAction = (args) => {
    const raw = args?.action
    if (raw === undefined || raw === null || raw === '') {
      // 旧调用形状兼容：无 action 时按参数形状还原合并前的分派（见 legacyAction 文档）。
      const inferred = typeof legacyAction === 'function' ? legacyAction(args ?? {}) : undefined
      if (inferred === undefined) return defaultAction
      return actionList.includes(inferred) ? inferred : undefined
    }
    return typeof raw === 'string' && actionList.includes(raw) ? raw : undefined
  }
  return {
    name,
    description,
    parameters,
    handler: async (ctx, args, exec, face, guard) => {
      const action = resolveAction(args)
      if (action === undefined) {
        return { ok: false, code: 'superagent/invalid-args', message: `\`action\` must be one of: ${actionList.join(', ')}`, actions: [...actionList] }
      }
      // ① 面级权限（合并前由「该工具是否注册在本面」保证；合并后在此等价保证）
      const denied = gate(action, { face, guard })
      if (denied !== undefined) return denied
      // ② 分发到旧 handler（ctx/args/exec/face/guard 原样透传 ⇒ 子 handler 业务逻辑零改动）
      return map.get(action).handler(ctx, args, exec, face, guard)
    },
  }
}

// ---------------------------------------------------------------------------
// O7-R1 档2：五对成对合并（2026-12-03 领导裁定 E1 / 本工单 T-20261203-507）
//
//   note_list + note_consume        → superagent_note({action:"list"|"consume"})
//   notice_write + notice_clear     → superagent_notice({action:"write"|"clear"})
//   escalation_list + escalation_ack→ superagent_escalation({action:"list"|"ack"})
//   pause + resume                  → superagent_pause({action:"pause"|"resume"})
//   chain_pause + chain_start       → superagent_chain_start({resume:true})
//
// 复用既有先例（archive / session_cleanup / watchdog_control / context_attribution 的 action 形态）。
// ⇒ 全部走同一套 `buildFamilyDef`（action 分发 + 参数合并去重），⛔ 不另造机制。
//
// ⚠️ **action 值 = 旧工具名后缀**（note_list → action:"list"），与任务书逐字一致；
//    pause 家族例外：两半都叫 pause（pause/resume），故 action 枚举写成 ["pause","resume"]。
// ⚠️ 子定义自带 `action` 参数的情形（已有先例：ticket_abandon / scope_abandon 的子动作 abandon|restore）：
//    `mergeFamilyParameters` 一律跳过 `action` ⇒ 家族 action 枚举不被覆盖；档2 五对子定义无 `action` 参数。
// ---------------------------------------------------------------------------

/** note 家族：list（只读）/ consume（读并清空）。 */
export const NOTE_ACTIONS = Object.freeze(['list', 'consume'])
/** notice 家族：write / clear。 */
export const NOTICE_ACTIONS = Object.freeze(['write', 'clear'])
/** escalation 家族：list / ack。 */
export const ESCALATION_ACTIONS = Object.freeze(['list', 'ack'])
/** pause 家族：pause / resume（两半都是"暂停/恢复"语义）。 */
export const PAUSE_ACTIONS = Object.freeze(['pause', 'resume'])

export const NOTE_FAMILY_DESCRIPTION =
  '用户备注收件箱（action 选动作；旧工具名 note_list/note_consume 仍可用=兼容薄壳）。'
export const NOTICE_FAMILY_DESCRIPTION =
  '秘书 → 用户 通告便签（action 选动作；旧工具名 notice_write/notice_clear 仍可用=兼容薄壳）。'
export const ESCALATION_FAMILY_DESCRIPTION =
  '分层升级（action 选动作；旧工具名 escalation_list/escalation_ack 仍可用=兼容薄壳）。'
export const PAUSE_FAMILY_DESCRIPTION =
  '统一暂停/恢复（action 选动作；旧工具名 pause/resume 仍可用=兼容薄壳）。⛔ 不是停止（用 ticket_stop/chain_stop）。子代理处理：subagents 缺省 keep（在飞执行者只打暂停请求、到边界冻结，不打断）；`interrupt`=取消当前 turn 立即冻结并登记 pauseState.subagents[]，恢复反向续跑/重派。'

/** note 家族 action 说明（模型选动作的唯一依据，保持紧凑）。 */
export const NOTE_ACTION_DESCRIPTION =
  'list=只读列收件箱（待读 + 最近已读；不写）｜consume=读取并清空（标记 consumed，返回【用户备注｜待读取】块；幂等）'
export const NOTICE_ACTION_DESCRIPTION =
  'write=追加一条通告（正文 text 必填；空/全空白拒绝；返回 {id,total,path}）｜clear=清除（传 id 删单条；不传 id 全清；幂等 changed:false）'
export const ESCALATION_ACTION_DESCRIPTION =
  'list=只读列 open 升级（不写账本/不改执行单元）｜ack=回执一条（state=acked + escalation/acked 事件；幂等）；⛔ 只回执不处置=静默升层'
export const PAUSE_ACTION_DESCRIPTION =
  'pause=暂停（scope=chain|ticket|workspace）｜resume=按 pausedFrom 恢复并补推；⛔ 安装门 pending 的链须 chain_start({installApproval})'

/** 总管面可用的 ticket action（= 合并前 `MANAGER_TICKET_TOOL_NAMES` 里那 5 个）。 */
export const TICKET_MANAGER_ACTIONS = Object.freeze(['create', 'list', 'show', 'retry', 'note'])
/** 总管面可用的 scope action（= 合并前的 `scope_list`）。 */
export const SCOPE_MANAGER_ACTIONS = Object.freeze(['list'])

const faceForbidden = (action, tool, reason) => ({
  ok: false,
  code: 'superagent/face-forbidden',
  message: `\`${tool}({action:"${action}"})\` 仅秘书面可用（总管面 ⛔）：${reason}；合并后权限不变`,
  action,
  ledgerUnchanged: true,
})

/** ticket 家族面门：总管面只放行 5 个 action。 */
export function ticketFamilyFaceGate(action, { face, guard } = {}) {
  if (face !== 'manager') return undefined
  if (TICKET_MANAGER_ACTIONS.includes(action) || guard?.includes === true) return undefined
  return faceForbidden(action, 'superagent_ticket', `action "${action}" 原为 SECRETARY_ONLY / 不在总管面`)
}

/** scope 家族面门：总管面只放行 list。 */
export function scopeFamilyFaceGate(action, { face, guard } = {}) {
  if (face !== 'manager') return undefined
  if (SCOPE_MANAGER_ACTIONS.includes(action) || guard?.includes === true) return undefined
  return faceForbidden(action, 'superagent_scope', `action "${action}" 原为 SECRETARY_ONLY / 不在总管面`)
}

// ---------------------------------------------------------------------------
// 薄壳（SHIM）：旧名兼容转发。⛔ 不进 TOOL_DEFS / ALL_TOOL_NAMES（两个数只数家族的新名）。
// ---------------------------------------------------------------------------

/** 领导规定的薄壳描述模板（⛔ 逐字采用；`<新工具>` = superagent_ticket / superagent_scope）。 */
export const shimDescriptionOf = (newTool, action) =>
  `⛔ 已弃用（2026-12-03）：请改用 ${newTool}({action:"${action}"})。此工具仅为兼容旧调用保留，新代码 ⛔ 使用。`

/**
 * 薄壳参数形态（note #11 实测结论：取最小可行）。
 *
 * 实测（`_tmp/r1-attempt1/probe-shim-params.log`，对宿主同源校验实现等价实测）：
 *   ① `{type:'object',additionalProperties:false,properties:{}}` ⇒ **REJECT**（`.id additional property not allowed`）
 *   ② `{type:'object',additionalProperties:true,properties:{}}`  ⇒ **ACCEPT**（≈6 tok/个）
 *   ③ 保留原 params                                              ⇒ ACCEPT（基线）
 * ⇒ 采用 ②：旧调用带任何参数都能到 handler（旧 handler 自己校验参数，报错文案/门禁与合并前一致），
 *   同时避开 ① 的拒绝与「缺 additionalProperties 标志 ⇒ authorError」。
 */
export function shimParametersOf() {
  return { type: 'object', additionalProperties: true, properties: {} }
}

/**
 * 构造薄壳定义。
 *
 * @param {object} input
 * @param {string} input.legacyName 旧工具名（= 宿主看到的工具名）
 * @param {string} input.newTool 新家族工具名
 * @param {string} input.action 对应 action
 * @param {object} input.source 旧子定义（提供 handler）
 * @returns {{name:string,description:string,parameters:object,handler:Function,legacy:boolean}}
 */
export function buildShimDef({ legacyName, newTool, action, source }) {
  if (typeof source?.handler !== 'function') throw new Error(`shim ${legacyName}: 缺源 handler`)
  return {
    name: legacyName,
    description: shimDescriptionOf(newTool, action),
    parameters: shimParametersOf(),
    legacy: true,
    handler: source.handler,
  }
}
