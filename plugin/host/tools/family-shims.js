// 来源：[AI生成]
// plugin/host/tools/family-shims.js — O7 旧名兼容薄壳表（R1 家族化 16 + 档2 成对合并 8 = 24）
//
// 定位：**不进 `TOOL_DEFS` / `ALL_TOOL_NAMES` / `MAIN_TOOL_NAMES` / `MANAGER_TICKET_TOOL_NAMES`**
//      （⇒ `TOOL_DEFS.length` 只数家族新名；`MANAGER_TOOL_COUNT` 只数总管面白名单里的新名）。
//      `registerTicketTools` 负责把它们注册到宿主（旧调用零回归）。
//
// 薄壳 = 原样转发旧 handler（⛔ 不复制业务逻辑）；参数形态见 `family-params.js#shimParametersOf`（note #11 实测取 ②）。

import { buildShimDef } from './family-params.js'

/**
 * 旧名 → (新工具, action) 映射表。顺序 = 审计/报告可见顺序。
 * ⚠️ ticket_abandon / scope_abandon 也在这 16 个之内（它们在 tools-main.js 里原属 F9-C 段，不在 ticket/scope 主段）。
 */
export const SHIM_MAP = Object.freeze([
  ['superagent_ticket_create', 'superagent_ticket', 'create'],
  ['superagent_ticket_list', 'superagent_ticket', 'list'],
  ['superagent_ticket_show', 'superagent_ticket', 'show'],
  ['superagent_ticket_retry', 'superagent_ticket', 'retry'],
  ['superagent_ticket_note', 'superagent_ticket', 'note'],
  ['superagent_ticket_abandon', 'superagent_ticket', 'abandon'],
  ['superagent_ticket_stop', 'superagent_ticket', 'stop'],
  ['superagent_scope_create', 'superagent_scope', 'create'],
  ['superagent_scope_sync', 'superagent_scope', 'sync'],
  ['superagent_scope_list', 'superagent_scope', 'list'],
  ['superagent_scope_update', 'superagent_scope', 'update'],
  ['superagent_scope_release', 'superagent_scope', 'release'],
  ['superagent_scope_archive', 'superagent_scope', 'archive'],
  ['superagent_scope_drop', 'superagent_scope', 'drop'],
  ['superagent_scope_add', 'superagent_scope', 'add'],
  ['superagent_scope_abandon', 'superagent_scope', 'abandon'],
  // ── O7-R1 档2：五对成对合并的旧名（+8；本工单 T-20261203-507）──
  // 命名照旧（action 值 = 旧名后缀）；pause 家族两半都叫 pause 语义。
  ['superagent_note_list', 'superagent_note', 'list'],
  ['superagent_note_consume', 'superagent_note', 'consume'],
  ['superagent_notice_write', 'superagent_notice', 'write'],
  ['superagent_notice_clear', 'superagent_notice', 'clear'],
  ['superagent_escalation_list', 'superagent_escalation', 'list'],
  ['superagent_escalation_ack', 'superagent_escalation', 'ack'],
  // ⚠️ `superagent_pause` 不在此表：它**就是**合并后的家族名（pause/resume 两半都叫 pause 语义），
  //    家族 def 已注册 ⇒ 再列薄壳会重复注册同名工具（实测回放 S0b 发现）。
  //    旧 `superagent_pause({scope})` 调用照样可用（家族缺省 action="pause"），零回归。
  ['superagent_resume', 'superagent_pause', 'resume'],
  // chain_pause 并入 chain_start（resume:true）；同对另一半 chain_start 仍是 TOOL_DEFS 成员（⛔ 不做薄壳）。
  ['superagent_chain_pause', 'superagent_chain_start', 'resume'],
])

/**
 * 构造全部薄壳定义。
 *
 * @param {Record<string, object>} sources 旧子定义表：{ 'superagent_ticket_create': def, ... }
 * @returns {Array<object>} 薄壳定义数组（每条含 name/description/parameters/handler/legacy）
 */
export function buildShimTools(sources) {
  return SHIM_MAP.map(([legacyName, newTool, action]) => {
    const source = sources?.[legacyName]
    if (source === undefined) throw new Error(`family-shims: 缺少源定义 ${legacyName}`)
    return buildShimDef({ legacyName, newTool, action, source })
  })
}

/** 薄壳名字清单（测试/审计用；⛔ 不是 TOOL_DEFS 成员）。 */
export const SHIM_TOOL_NAMES = Object.freeze(SHIM_MAP.map(([legacyName]) => legacyName))

/** 档2 新增的 8 个旧名（`superagent_pause` 不在内＝它已复用为家族名；集合冻结：本工单 ⛔ 改）。 */
export const PAIR_SHIM_TOOL_NAMES = Object.freeze([
  'superagent_note_list',
  'superagent_note_consume',
  'superagent_notice_write',
  'superagent_notice_clear',
  'superagent_escalation_list',
  'superagent_escalation_ack',
  'superagent_resume',
  'superagent_chain_pause',
])
