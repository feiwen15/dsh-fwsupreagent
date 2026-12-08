/**
 * session-face.js — 把 Superagent 的「会话面」装到 **fwsuperagent 会话**上（早期 用户要求）。
 *
 * 背景：M1–M5 时期插件在 host root ctx 上全局注册（systemPrompt 段 / superagent_* 工具 /
 * 前台 guard / 档案注入），导致 profile 内**所有会话**（包括别的项目）都被插件影响。
 * 早期 用户要求：插件功能只限 fwsuperagent 会话，其它会话恢复 DSH 原生状态。
 *
 * 做法：主会话 decoration 检测到 agentPreset === 'fwsuperagent' 时，在这个 **agent.ctx**
 * 里注册（cordis traceable 代理会把方法绑定到调用方 ctx ⇒ 全部落进该 agent 的 scope）：
 *   - 调度员 systemPrompt 段（prompts.js，scoped）
 *   - superagent_* 工具：ticket/chain 组、memory 组、probe、ping、sidebar_cleanup（scoped）
 *   - 前台等待 guard（scoped）
 * 档案注入由 index.js 的 onMainDecorated 负责（同样只在 gate 通过时触发）。
 *
 * ⚠️ 关键实现约束：register* 模块内部必须用属性访问（`ctx.tools` / `ctx.systemPrompt`）
 * 而不是 `ctx.get('tools')`——后者拿 raw service，注册会落进 root scope（= 全局，回归旧 bug）。
 *
 * M6 反向卸载（早期）：DSH 的 preset 切换不会重建 Agent（不重发 agent/created），
 * 用户可能把会话从 fwsuperagent 切回 standard。为支持这种"切走即卸载"，本模块把每个
 * 注册的撤销函数收集进 `disposers`，并返回 `report.dispose()`（LIFO、幂等、永不抛）；
 * decorate.js 的 `onMainDecorated(agent, view, addDisposer)` 会把它并入 binding，
 * release() 时统一撤销。已知边界：档案注入是发给会话的 user-role 消息，**不可撤回**。
 *
 * 早期版本：新增**总管会话面** `installManagerFace`。
 * 总管＝Agent Team teammate（roster name `manager`/`manager-<链号>`），继承秘书的 fwsuperagent
 * preset，但**职责完全不同**（设计稿 §2.3 工具白名单）：装 `superagent-manager` 提示词段 +
 * `MANAGER_TICKET_TOOL_NAMES` 工单/链工具（早期版本b 起含 `superagent_review`；早期版本c 起含 2 个 chain
 * followup 工具；早期版本起含 archive/session_cleanup；早期版本起含只读 `superagent_scope_list`）
 * + 3 个只读档案工具 + probe + ping + longrun（合计见 `MANAGER_TOOL_COUNT`）+ 前台 guard；**不注入档案**、
 * **不给档案写工具**、**不给 sidebar_cleanup**、**不给 superagent_compress**（压缩归秘书里程碑调用，
 * 总管按 §3.6 由插件发 T1 指令）。
 *
 * 早期版本 / 0.6.46 环2 B5
 *
 * `superagent_longrun_host` **三面可用**——总管面（`installManagerFace`，原口径不变）与
 * **秘书/lead 面**（`installSessionFace`）都在 `core.longrunHost` 可用时**条件注册同一工具定义**
 * （`host/longrun.js` 单一来源；⛔ 不新增 TOOL_DEFS 定义 = `ALL_TOOL_NAMES` 不因 B5 变化）。
 * 早期版本 R2 B1：第三面=**执行者面**（`decorate.js#decorateWorkerSession`，
 * 同样 `core.longrunHost` 可用才装、定义=同一 `buildLongrunToolDefinition`；⛔ 不自动启动进程）。
 * 三面语义见工具描述：总管面=登记后由 lead/root 名下 job 执行；秘书/lead 面=登记给自身名下 job；
 * 执行者面=登记 ⇒ 落 `state.longRuns` + 向 lead/root 注入一行（仍 ⛔ 自起后台 job 干等）。
 */
import { readdir as readdirAsync, rm as rmAsync } from 'node:fs/promises'
import { join } from 'node:path'

import { MANAGER_SECTION_NAME, MAIN_PROMPT, MANAGER_PROMPT, registerManagerPrompt, registerPrompt } from './prompts.js'
import { installForegroundGuard } from './guard.js'
// C4（T-20261204-588）：**秘书/lead 面写前捕获**——与执行者面/总管面同一实现
// （`write-lock-guard.js#createRevertCaptureCheck` → `captureRevertPreSync` → `revert-target.js#isRevertTarget`），
// ⛔ 本文件内联第二份判据。落点是下面的 `installForegroundGuard` 装配点（B3 H-03 ④、H-04 面表 secretary 行）。
import { createRevertCaptureCheck } from './write-lock-guard.js'
// C4：捕获绑定要「工作区 + 票号」；工作区走既有 header 解析（leaf，读不到 ⇒ ''），
// 票号走 `ticketIdOfSession` 之外的**显式注入**（本面没有执行者票 ⇒ 默认空 ⇒ 只 trace 不落盘，⛔ 拿会话名当票号）。
import { agentWorkspaceRootOf } from './workspace-root.js'
// 早期版本 R11-I：
// 会话面激活时实测注入 bytes→tokens，超阈值只 **trace + 只读报告字段**（warn-only：不阻断、不截断内容）。
import { budgetWarningOf, measurePromptBudget } from './prompt-budget.js'
// 总管工单/链工具清单的唯一来源＝tools-main.js
// （13 个基础工具 + superagent_review 审阅门 = 14；避免两处白名单漂移）。
import {
  MANAGER_TICKET_TOOL_NAMES as MANAGER_TICKET_TOOL_NAMES_FROM_TOOLS,
  registerRevertTools,
  registerTicketTools,
} from './tools-main.js'
import { registerMemoryTools } from './memory-tools.js'
import { registerProbes } from './probe.js'
// 早期版本 / 0.6.35 Ring2 B7：长命令托管工具（**三面条件注册**：总管面 +
// 早期版本 B5 起秘书/lead 面 + 早期版本 R2 B1 起执行者面，`core.longrunHost` 可用时都装；定义单一来源=host/longrun.js）。
import { LONGRUN_TOOL_NAME, registerLongrunTools } from './longrun.js'
// 早期版本 R7-B2 / R2-14：workspaceRegistry 获取单源。
import { workspaceRegistryOf } from './workspace-registry.js'
import { readState } from './storage.js'
// 早期版本 R4 G8：工具面 deny 共享实现单源（本文件 D4 与
// host/decorate.js 审核会话只读面共用；先判 restrictableNames 再 restrict，fail-soft、注册数不变）。
import { installToolDeny } from './tool-deny.js'
// 早期版本 A6/7：审核面 deny 名单改由**纯策略单一来源**
// 派生（运行期工具表 restrictableNames − 只读白名单；fail-closed，未知默认 deny）。
import { resolveAuditFaceDenyPolicy } from './audit-deny-policy.js'

/** 唯一启用插件面的 agent preset id（与 cordis.patch.yml 的 preset-fwsuperagent 对应）。 */
const SUPERAGENT_PRESET = 'fwsuperagent'

/**
 * 总管会话面的工单/链工具白名单（**19** 个 = MAIN 16 + 总管专属 3）
 *
 *
 * 去 7：`ticket_stop` / `chain_start` / `chain_pause` / `chain_stop` /
 * `archive` / `session_cleanup` / `agent_cleanup` —— 停止/暂停/启动/归档/清理属秘书面或用户级，
 * 总管不再持面（7 个进 `SECRETARY_ONLY_TOOL_NAMES`；秘书面注册数不变 ⇒ 仍 37）。
 * 保留：`ticket_create`（仅 route=executor，代码级拒绝 manager/self）、`chain_create*`/`chain_append`、
 * `ticket_retry`、`ticket_note`、`chain_status`、`review`、`chain_followup_add/update`、
 * `wait_for_report`、`followup_update`、`escalation_list/ack`、`status`、`compression_status`、
 * `ticket_list/show`、`scope_list`（只读）等。定义在 tools-main.js（唯一来源），这里只做再导出。
 */
export const MANAGER_TICKET_TOOL_NAMES = Object.freeze([...MANAGER_TICKET_TOOL_NAMES_FROM_TOOLS])

/**
 * 总管会话面的档案工具白名单（3 个只读，早期版本 §2.3/§4.2）。
 * 总管只读档案来判断口径/历史，**不落档**（落档是插件 + 秘书门禁职责）；
 * 故不给 append/update_status/request_approval/archive。
 */
export const MANAGER_MEMORY_TOOL_NAMES = Object.freeze([
  'superagent_memory_index',
  'superagent_memory_read',
  'superagent_memory_status',
])

/**
 * 总管面 own-registration 的**报告工具**白名单（早期版本 / R2a，0.6.79 批；用户批准方案 A）。
 *
 * 只含 `superagent_report`：与执行者面**同一 name/handler/定义**（定义单一来源
 * `host/tools-worker.js#createWorkerTools`，由 `plugin/index.js` 用总管 handler 构造后经
 * `core.managerReportTools` 注入），`installManagerFace` 条件注册（同 longrun 先例）。
 * 目的：纯交付型 `route=manager` 票（范围审阅/只读调查等，无链/无环）由**本票总管自行 report 收口**
 * （含既有 contextRead/evidence/tests 门禁；链父单/环票/执行者票 fail-closed）。
 *
 * ⛔ 不是 TOOL_DEFS 成员 ⇒ `TOOL_DEFS/ALL_TOOL_NAMES/MAIN_TOOL_NAMES/SECRETARY_ONLY/MANAGER_TICKET`
 * 计数**全不变**（MANAGER_TOOL_COUNT 常量面 24 亦不变）；仅总管面 live 生产 +1（26）。
 * `superagent_ask` **不进**总管面（仍只在执行者面）。
 */
export const MANAGER_REPORT_TOOL_NAMES = Object.freeze(['superagent_report'])

/**
 * 总管工具总数（`MANAGER_TICKET_TOOL_NAMES` 19 + 3 只读档案 +
 * probe + ping = **24**；live 总管面另含**条件注册**的 `superagent_longrun_host` 与
 * `superagent_report` ⇒ 生产实际 **26**（无 longrun 环境=25；本常量只算静态面，同 longrun 口径）。
 * 历史：审阅门 +1、链 followups +2、compression_status +1、followup_update +1、escalation ±2、
 * archive/session_cleanup 曾 +2（本批去 7 后均不在总管面）、scope_list +1、chain_append +1；
 * 去 7 工具进 SECRETARY_ONLY（秘书面注册数不变）。
 */
export const MANAGER_TOOL_COUNT = MANAGER_TICKET_TOOL_NAMES.length + MANAGER_MEMORY_TOOL_NAMES.length + 2

/** Shared output contract: one text block carrying the JSON result. */
const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}

/**
 * 共享：LIFO 幂等撤销（session-face 与 manager-face 两处共用）。
 * report 会被 JSON.stringify 写进 trace —— 函数属性 (`dispose`) 会被丢弃，只留 `disposed` 布尔值。
 * @param {{disposed: boolean}} report
 * @param {Function[]} disposers
 * @returns {() => void} 永不抛、可重复调用
 */
function makeFaceDisposer(report, disposers) {
  return () => {
    if (report.disposed === true) return
    report.disposed = true
    while (disposers.length > 0) {
      const undo = disposers.pop()
      try { if (typeof undo === 'function') undo() } catch { /* 卸载失败不打断宿主 */ }
    }
  }
}

/**
 * token 预算 10K/7K/3K · 会话面激活期**只读计量**（早期版本 R11-I）。
 *
 * 计量对象＝该面真实注入内容（role 正文 + 本面分层块 + 公告块；口径单源 `host/prompt-budget.js`，
 * 尺子 5.7B/token）。早期 起：**唯一硬门＝层总量**（settings `promptLayersBudgetBytes`；默认 17,100B），
 * role 固定 39,900B、face=role+layers 自动联动；单文件 6,144B 与公告长度仅参考（公告不再截断）。
 * 运行期策略＝**warn-only**：超限只写 trace 一行 + 在会话面 report 上给只读字段
 * （`report.budget`，随 trace 留痕；status/看板另有 `promptLayers.budget` 只读视图）。
 * ⛔ 不阻断会话面注册、⛔ 不自动截断用户内容。
 * fail-soft：任何异常 ⇒ 返回 null，不影响会话面。
 *
 * @param {{surface?:string, roleText?:string, layersBlock?:string, announcement?:object,
 *   layersLimitBytes?:number, trace?:Function}} [input]
 * @returns {object|null} measure 结果（JSON 可序列化）
 */
function measureFaceBudget(input = {}) {
  try {
    const i = input !== null && typeof input === 'object' ? input : {}
    const announcement = i.announcement !== null && typeof i.announcement === 'object' ? i.announcement : undefined
    const measured = measurePromptBudget({
      surface: typeof i.surface === 'string' ? i.surface : 'secretary',
      roleText: typeof i.roleText === 'string' ? i.roleText : '',
      layersBlock: typeof i.layersBlock === 'string' ? i.layersBlock : '',
      announcementBlock: typeof announcement?.block === 'string' ? announcement.block : '',
      ...(Number.isInteger(i.layersLimitBytes) ? { layersLimitBytes: i.layersLimitBytes } : {}),
    })
    const warning = budgetWarningOf(measured)
    if (warning !== '' && typeof i.trace === 'function') {
      try { i.trace(warning) } catch { /* trace 只是留痕通道，失败不影响会话面 */ }
    }
    return measured
  } catch {
    return null
  }
}

/**
 * 会话面**禁止**的工具名（deny 白名单，单一来源）。
 *
 *
 * 总管面/秘书面**只 deny 这一个**工具 `ask_user_question`（DSH 原生提问卡片工具）；
 * 执行者面已天然禁（`decorate.js` 的 WORK_TOOL_ALLOW 白名单不含它，无需 deny）。
 * 语义：秘书/总管不用提问卡片，需要用户拍板时在本会话**聊天里一句话直接问**（待确认清单表格式）。
 * ⛔ 不 deny 其它工具（deny 列表长度必须恒为 1；注册数不变——restrict 不注册工具）。
 */
export const FACE_DENY_TOOL_NAMES = Object.freeze(['ask_user_question'])

/**
 * 会话面工具 deny 安装（D4；总管面 + 秘书面共用，执行者面不调用）。
 *
 * - 先按 `restrictableNames` 过滤；命中 `ask_user_question` 才调 `tools.restrict({ deny: ['ask_user_question'] })`
 *   （只 deny 这一个；空 deny 名单不调用，避免宿主 "deny 空集/未知名" 整批抛错）；
 * - disposer 收进会话面 `disposers`（preset 切走 / release 时随会话面 LIFO 卸载）；
 * - 未命中/服务缺失/调用抛错 ⇒ fail-soft（不阻断会话面），结果写 `report.deny` 供 trace/看板/审计；
 * - **注册数不变**：restrict 只收窄可见性，不注册/不注销工具。
 *
 * 早期版本 R4 G8：实现下沉到 `host/tool-deny.js#installToolDeny`（与审核会话只读面同一套过滤/调用；
 * 本函数保持 D4 外部契约零变化：只 deny `ask_user_question`、effect 标签 `superagent.face-deny`）。
 *
 * @param {{agentCtx?:object, agent?:object, disposers?:Function[]}} input
 * @returns {{ok:boolean, code:string, denied:string[], skipped?:string[], message?:string}}
 */
export function installFaceToolDeny({ agentCtx, agent, disposers } = {}) {
  return installToolDeny({
    agentCtx,
    agent,
    disposers,
    deny: FACE_DENY_TOOL_NAMES,
    wrapEffect: true,
    effectTag: 'superagent.face-deny',
  })
}

/**
 * 审核 AI 会话（`pause-audit-<auditId>`）**代码级只读 deny 白名单**（早期版本 R4 G8 唯一来源）。
 *
 *审核 AI 此前**仅 prompt 只读约束**
 * （`pause-audit.js#buildPauseAuditPrompt`「⛔ 不得修改任何文件/账本；不得调用暂停/恢复/派发类工具」），
 * 工具面是继承父 preset 的完整面 ⇒ 代码级未限。本列表给审核子会话装 `tools.restrict({ deny })`：
 *  - **名字来源（早期版本 R4 attempt2 修订，真实工具名）**：①宿主 profile 组合层现读（`dsh-base` /
 *    `dsh-web-app` / `dsh-experimental-tool-worktree` / `dsh-experimental-terminal-bundle` /
 *    `@zzerx/dsh-plugin-notes` / 本插件 `preset-fwsuperagent` 的 cordis.patch.yml）；
 *    ②**继承工具面实测**：spawn 子会话（继承父 preset 代际）实测 56 个工具名
 *    （`早期证据目录`）——其中 `plugin_manager`、便签写类、
 *    `create_worktree`、`superagent_compress` 是本轮按实测补入的真实变更类工具；
 *    ③app.asar 各 `dsh-tool-*`/`dsh-plugin-manager`/`dsh-plan-mode` 源码 `defineTool({name})` 现读。
 * 逐名出处/action-vs-tool 区分见 `早期证据目录`。
 *  - 覆盖：宿主原生**写盘 / 执行 / 派发 / 会话控制 / 办公产物 / 持久终端 / git worktree**、
 *    profile bundle 的真实变更类工具（`plugin_manager` 单工具多 action：安装/启停/移除/版本豁免；
 * 便签写类 `notes_create/update/delete/set_pinned/task_report/task_set_status`；
 *    `create_worktree`）、插件 `superagent_*` 变更类（含 preset 代际内置的 `superagent_compress`）。
 *  - ⚠ 早期版本 R4 E4A-2 起**运行期默认全 deny**：本常量只是 `knownChangeClass` 参考集（deny 细分为
 *    known/unknown 供 drift 观测），运行期 deny 由 `audit-deny-policy.js` 按放行集=空集派生
 *    ⇒ read/grep/glob 等只读工具**同样被 deny**（治理审核 AI 15 步自翻账本超时根因）；
 *    `allowMode='readonly'` 对照模式下才保留旧「只读工具不 deny」语义（⛔ 非运行期默认）。
 *  - 名单里**不再包含非工具名**：`installBundle/updateBundle/removeBundle/setBundleEnabled/
 *    setPluginEnabled/setVersionExemption/cancelInstall` 是 `plugin_manager` 工具的 **action 枚举值**，
 * 不是工具名（旧名单误收 ⇒ 真实 `restrictableNames` 过滤后 skipped，实际未 deny 安装能力）；
 *    attempt2 已改为 deny 真实工具名 `plugin_manager`。
 *  - run 时按 `restrictableNames` 过滤，未注册的自动跳过（fail-soft，⛔ 不整批裸调）；
 *  - **不注册新工具**：restrict 只收窄可见性 ⇒ 工具注册计数不变（`ALL_TOOL_NAMES` 仍 40）。
 *
 * ⚠ 边界（早期版本 A6/7 起）：本常量**不再直接作为 deny 来源**——运行时 deny 名单由
 * `audit-deny-policy.js#resolveAuditFaceDenyPolicy` 按「宿主运行期工具表 `restrictableNames`」派生
 * （fail-closed；早期版本 E4A-2 起默认放行集=空集 ⇒ **全 deny**，未知/新增变更类进 `unknown` 观测）。
 * 本常量降级为 `knownChangeClass` **参考集**（只用于把 deny 细分为 known/unknown，供 drift 观测/trace；不决定放行）。
 * 历史：早期版本 R4 为防工具表漂移手写 78 项负向名单（fail-open 边界已由 早期版本 A5/D5 定档 fail-closed 覆盖）。
 *
 * ⓘ 放置说明：审核面 deny 名单/安装实现放在 session-face.js（会话面
 * 模块）而非 decorate.js —— 早期版本 R5 D4 已有测试 `r5-d4-03` 断言"decorate.js 源码不含
 * ask_user_question / 无 deny 调用（执行者面天然禁）"；本清单移到会话面模块后：
 *  ① 不弱化 早期版本已交付测试断言语义（无需同步契约）；② deny 安装（filter→restrict）与秘书/总管面
 *  D4 共用 `tool-deny.js` 单一实现；③ decorate.js 只留"分类 audit → 调 installAuditFace"。
 */
export const AUDIT_FACE_DENY_TOOL_NAMES = Object.freeze([
  // ── 宿主原生：写盘 / 执行 / 派发 / 会话控制 / 工作区 / git worktree ──
  'write', 'edit', 'apply_patch',
  'bash', 'pwsh',
  'job_kill',
  'todo_write',
  'present',
  'schedule_create', 'schedule_edit',
  'subagent', 'subagent_fork', 'workflow', 'ralph',
  'send_message', 'interrupt_agent',
  'create_goal', 'update_goal',
  'team_task_create', 'team_task_update',
  'exit_plan_mode',
  'working_directory',
  'load_workspace_dependencies',
  'ask_user_question',
  'office_convert', 'office_recalculate', 'office_render',
  'terminal_open', 'terminal_send', 'terminal_signal', 'terminal_close',
  'create_worktree',
  // ── profile bundle 第三方插件：便签写类（notes_get/notes_list 只读不 deny）──
  'notes_create', 'notes_update', 'notes_delete', 'notes_set_pinned', 'notes_task_report', 'notes_task_set_status',
  // ── 宿主当前 profile 的插件管理工具（单工具多 action：安装/启停/移除/版本豁免；action 名≠工具名）──
  'plugin_manager',
  // ── 插件 superagent_* 变更类（暂停/恢复/派发/建票/写档/看板控制/审批/压缩）──
  'superagent_pause', 'superagent_resume', 'superagent_watchdog_control',
  'superagent_ticket_create', 'superagent_ticket_stop', 'superagent_ticket_retry', 'superagent_ticket_note',
  'superagent_chain_create', 'superagent_chain_create_from_plan', 'superagent_chain_append',
  'superagent_chain_start', 'superagent_chain_pause', 'superagent_chain_stop', 'superagent_chain_managers_set',
  'superagent_chain_followup_add', 'superagent_chain_followup_update', 'superagent_followup_update',
  'superagent_review', 'superagent_archive',
  'superagent_session_cleanup', 'superagent_agent_cleanup', 'superagent_sidebar_cleanup',
  'superagent_scope_create', 'superagent_scope_update', 'superagent_scope_sync',
  'superagent_scope_release', 'superagent_scope_archive',
  // 早期环 V [Q14/Q18 ⑬]：scope 项增删（软删/显式加项）同属真实变更类 ⇒ 审核 AI 会话必须 deny。
  'superagent_scope_drop', 'superagent_scope_add',
  'superagent_note_consume', 'superagent_escalation_ack', 'superagent_report', 'superagent_ask',
  'superagent_probe',
  'superagent_memory_append', 'superagent_memory_update_status',
  'superagent_memory_request_approval', 'superagent_memory_archive',
  'superagent_compress',
])

/**
 * 读宿主**运行期工具表**（`tools.view(agent).restrictableNames`，fail-soft：不可得/异常 ⇒ []）。
 *
 * 早期版本 A6/7 接线点（A5《B8 接线补差单》§7.1）：deny 派生单一来源 = 该运行期工具表；宿主今后新增的
 * 变更类工具会**自动出现在表里**并被 fail-closed 派生为 deny（不再依赖手写名单）。
 *
 * @param {{agentCtx?:object, agent?:object}} input
 * @returns {string[]} 工具名数组（不可得 ⇒ []；永不抛）
 */
export function auditFaceRestrictableNamesOf({ agentCtx, agent } = {}) {
  try {
    const ctx = agentCtx !== null && typeof agentCtx === 'object' ? agentCtx : undefined
    const tools = ctx !== undefined ? ctx.tools : undefined
    if (tools === undefined || tools === null || typeof tools.view !== 'function') return undefined
    const view = tools.view(agent ?? agentCtx)
    // 原样交策略归一（undefined/string/Set/iterable 都由 resolveAuditFaceDenyPolicy 判；⛔ 不展开字符串）。
    return view?.restrictableNames
  } catch {
    return undefined
  }
}

/**
 * 独立暂停审核 AI 子会话的**代码级只读面**（早期版本 R4 G8；早期版本 A6/7  D1/D5 接线；
 * 早期版本 R4 E4A-2 允许集参数化 + 默认空集/全 deny）。
 *
 * 由 `host/decorate.js#decorateAuditSession` 在 `agent/created` 装饰时调用（= 子会话首轮前）；
 * 内部走 `tool-deny.js#installToolDeny`（先判 `view(agent).restrictableNames` 再 restrict，fail-soft）。
 * 不注册工具、不装提示词段；结果 {ok, code, denied, skipped?} 供 decoration snapshot/证据可核。
 *
 * **deny 名单派生（单一来源）**：`resolveAuditFaceDenyPolicy({restrictableNames, knownChangeClass, allowMode, readonlyAllow})`
 * - 缺省 `allowMode='none'` ⇒ 放行集=空集 ⇒ `deny = 运行期工具表全量`（**含 read/grep/glob 等只读工具**，
 * 治理审核 AI 自翻账本多步超时；工具面 + prompt 双保险）；
 * - 参数化：`allowMode:'readonly'` 走 早期版本旧只读白名单对照模式；显式 `readonlyAllow` 可任意收窄放行集
 *   （测试/灰度/评估用；⛔ 运行期默认不得放开）；
 * - 空/非法工具表 ⇒ `{ok:false, code:'audit-deny/*', denied:[]}`（fail-soft，不抛、不裸调 restrict）。
 *
 * @param {{agentCtx?:object, agent?:object, disposers?:Function[],
 *   allowMode?:'none'|'readonly', readonlyAllow?:Iterable<string>}} input
 * @returns {{ok:boolean, code:string, denied:string[], skipped?:string[], message?:string,
 *   policy?:object}}
 */
export function installAuditFace({ agentCtx, agent, disposers, allowMode, readonlyAllow } = {}) {
  const policy = resolveAuditFaceDenyPolicy({
    restrictableNames: auditFaceRestrictableNamesOf({ agentCtx, agent }),
    knownChangeClass: AUDIT_FACE_DENY_TOOL_NAMES,
    ...(allowMode === undefined ? {} : { allowMode }),
    ...(readonlyAllow === undefined ? {} : { readonlyAllow }),
  })
  if (policy.ok !== true) {
    // fail-soft：工具表不可得/为空/非法 ⇒ 不下发 restrict（返回结构化 code 供 trace/证据）。
    // code 去掉策略模块的 `audit-deny/` 前缀再返回：decorate.js 会把 `audit-deny-` 加到自己 skipped 里（B 文件，
    // 本环不改）⇒ 避免双前缀 `audit-deny-audit-deny/…`；原始码仍在 `policy.code` 可核（plan §6b）。
    const rawCode = typeof policy.code === 'string' ? policy.code : 'audit-deny/invalid-tool-face'
    const code = rawCode.startsWith('audit-deny/') ? rawCode.slice('audit-deny/'.length) : rawCode
    return { ok: false, code, denied: [], policy }
  }
  const report = installToolDeny({
    agentCtx,
    agent,
    disposers,
    deny: policy.deny,
  })
  return { ...report, policy }
}

/**
 * 共享：注册 `superagent_ping`（版本随包，由 core.version 传入，避免 import package.json）。
 * @returns {boolean} 是否注册成功（永不抛；失败由调用方记 errors）
 */
function registerPingTool(agentCtx, core, disposers) {
  const tools = agentCtx?.tools
  if (tools === undefined || typeof tools.register !== 'function') return false
  const dispose = agentCtx.effect(() => tools.register({
    name: 'superagent_ping',
    description: 'fw supreagent liveness check: return plugin version and milestone.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: OUTPUT,
    async execute() {
      return { ok: true, plugin: 'superagent', version: core.version ?? '0.0.0', milestone: 'M6' }
    },
  }), 'superagent.ping')
  if (typeof dispose === 'function') disposers.push(dispose)
  return true
}

/**
 * 读一个 live agent 实际绑定的 preset id。
 * 先看 agent 的 composition（最精确），退回 session 的 agentPreset projection。
 * @returns {string|undefined} preset id；都读不到时 undefined（= 不启用插件面）
 */
export function agentPresetOf(ctx, agent) {
  try {
    const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined
    if (presets && typeof presets.composedPreset === 'function') {
      const id = presets.composedPreset(agent?.ctx)
      if (typeof id === 'string' && id !== '') return id
    }
  } catch {
    /* 读不到继续退回 projection */
  }
  try {
    const presets = typeof ctx?.get === 'function' ? ctx.get('agentPresets') : undefined
    if (presets && typeof presets.presetForSession === 'function') {
      const id = presets.presetForSession(agent?.session)
      if (typeof id === 'string' && id !== '') return id
    }
  } catch {
    /* 读不到按未知处理 */
  }
  return undefined
}

/** 是否 fwsuperagent 会话（插件面唯一启用条件）。 */
export function isSuperagentAgent(ctx, agent) {
  if (agent === undefined || agent === null) return false
  return agentPresetOf(ctx, agent) === SUPERAGENT_PRESET
}

/**
 * 把会话面装到 agent.ctx（每个 fwsuperagent 主会话一次；重复调用安全，但上层已按 binding 去重）。
 * 所有注册都挂在 agent ctx 的 effect 上，agent 销毁时自动撤销；此外本函数把每个注册的
 * 撤销函数收集进 `report.dispose()`，供 decorate.js 在 preset 切走 / release() 时反向卸载。
 *
 * 早期版本 / 0.6.46 环2 B5：秘书/lead 面也**条件注册**
 * `superagent_longrun_host`（`core.longrunHost` 可用才装；与总管面同一工具定义，见 host/longrun.js）。
 * 因此秘书面 TOOL_DEFS 注册数 = ALL − MANAGER_ONLY = **44**（O4-R2 合并 archive 对后 45→44；总管缩面不改秘书面注册数），live
 * 另含条件注册 longrun ⇒ **46**（总管面常量 24 + 条件注册 longrun + 自注册 `superagent_report` = live **26**；
 * 无 longrun 能力环境 25）。
 * 早期版本 R2 B1：**执行者面**的条件注册在 `decorate.js#decorateWorkerSession`（定义=同一
 * `buildLongrunToolDefinition`；能力=index.js 注入的 `sessionFaceCore.longrunHost`），不计入本文件的面计数。
 *
 * 三面禁提问卡片：秘书面/总管面 `tools.restrict({deny:['ask_user_question']})`
 * （只 deny 这一个；先判名字可 restrict 再调用；restrict 不注册工具 ⇒ 注册计数不变）。
 *
 * @param {object} opts `{ ctx: hostCtx, agent, core: { version, trace, resolveActiveWorkspace, memory, longrunHost } }`
 * @returns {object} 逐项结果（可 JSON 化，写 trace/工单证据）。
 * 额外含 `disposed`（幂等标记）与 `dispose()`（LIFO 撤销、永不抛；JSON.stringify 会忽略函数属性）。
 */
export function installSessionFace({ ctx, agent, core = {} } = {}) {
  /** 已注册项的撤销函数；`report.dispose()` 按 LIFO 消费（reverse unload）。 */
  const disposers = []
  const report = {
    agentId: agent?.id,
    preset: SUPERAGENT_PRESET,
    prompt: false,
    guard: false,
    ticketTools: false,
    // 早期版本 Ring2 B5：长命令托管工具（秘书/lead 面条件注册；[] 表示本装配无 core.longrunHost）。
    longrunTools: [],
    // C6（T-20261204-591）：一环一回退点工具（本面恒注册 `superagent_revert_list` + `superagent_restore`）。
    revertTools: [],
    memoryTools: 0,
    probe: false,
    ping: false,
    cleanup: false,
    // 早期版本：项目公告注入证据（hash/截断/缺失原因；看板/日志可查）。
    announce: null,
    // 三面禁提问卡片：秘书面 tools.restrict({deny:['ask_user_question']})
    // 的安装结果（{ok,code,denied}；restrict 不注册工具 ⇒ 注册计数不变）。
    deny: null,
    // 早期版本 R11-I：token 预算 10K/7K/3K 只读计量结果（warn-only；超限不改注入内容）。
    budget: null,
    // 早期版本 R1 F15：`agent/pre-step` 消息来源中转标注注册结果
    // （独立 handler；core 未注入工厂 ⇒ 不注册、保持 false，向后兼容）。
    sourceMarkerPreStep: false,
    disposed: false,
    errors: [],
  }
  const fail = (where, error) => {
    report.errors.push(`${where}: ${error instanceof Error ? error.message : String(error)}`)
  }
  /**
   * 反向卸载：LIFO 执行已收集的撤销函数，幂等（第二次调用 no-op）且**永不抛**。
   * report 会被 `JSON.stringify` 写进 trace —— 函数属性 (`dispose`) 会被 JSON.stringify
   * 直接丢弃，只保留 `disposed` 布尔值，因此不需要额外序列化处理。
   */
  report.dispose = makeFaceDisposer(report, disposers)
  const agentCtx = agent?.ctx
  if (agentCtx === undefined || agentCtx === null) {
    report.errors.push('agent.ctx missing')
    return report
  }

  try {
    // 早期版本：读本工作区项目公告（core.announcementFor 由 index.js 注入；
    // 缺失/逃逸 fail-soft ⇒ undefined，不阻断会话面）。
    let announcement
    try {
      announcement = typeof core.announcementFor === 'function' ? core.announcementFor(agent) : undefined
    } catch {
      announcement = undefined
    }
    report.announce = announcement !== null && typeof announcement === 'object'
      ? {
        present: announcement.present === true,
        path: typeof announcement.path === 'string' ? announcement.path : null,
        hash16: typeof announcement.hash16 === 'string' ? announcement.hash16 : null,
        bytes: Number.isFinite(announcement.bytes) ? announcement.bytes : 0,
        originalBytes: Number.isFinite(announcement.originalBytes) ? announcement.originalBytes : 0,
        reason: typeof announcement.reason === 'string' ? announcement.reason : null,
      }
      : { present: false, reason: 'not-injected' }
    // 早期版本：秘书会话面激活时读取并清空 User 备注（prompt 注入第一个注入点）。
    let notesBlock = ''
    try {
      const notesGot = typeof core.notesForActivation === 'function' ? core.notesForActivation(agent) : undefined
      notesBlock = notesGot !== null && typeof notesGot === 'object' && typeof notesGot.block === 'string' ? notesGot.block : ''
      report.notes = { injected: Number.isFinite(notesGot?.injected) ? notesGot.injected : 0 }
    } catch {
      report.notes = { injected: 0 }
    }
    // 早期版本 Ring3 C1：env+habits 分层块（激活注入一次；之后每回合由 pre-step 按变更补注）。
    // core.layerActivationBlock 由 index.js 注入（读 `.superagent/prompts/{env,habits}.md`，标注来源/更新时间/size）；
    // 缺失/异常 ⇒ undefined，不阻断会话面（fail-soft）。
    let layersBlock = ''
    let layerHash
    let layersBudgetBytes
    try {
      const layers = typeof core.layerActivationBlock === 'function' ? core.layerActivationBlock(agent, 'secretary') : undefined
      if (layers !== null && typeof layers === 'object' && typeof layers.block === 'string') {
        layersBlock = layers.block
        layerHash = typeof layers.hash === 'string' ? layers.hash : undefined
        if (Number.isInteger(layers.budgetBytes)) layersBudgetBytes = layers.budgetBytes
      }
      report.promptLayers = {
        injected: layersBlock !== '',
        hash: typeof layerHash === 'string' ? layerHash : null,
        bytes: layersBlock === '' ? 0 : Buffer.byteLength(layersBlock, 'utf8'),
        needsReview: layers?.snapshot?.needsReview === true,
        ...(Number.isInteger(layersBudgetBytes) ? { budgetBytes: layersBudgetBytes } : {}),
      }
    } catch {
      report.promptLayers = { injected: false, hash: null, bytes: 0, needsReview: false }
    }
    // 早期版本 Ring3 C2：秘书激活注入一行「请先盘点并在必要时 tidy」（同 sessionId 幂等去重）。
    let tidyHint = ''
    try {
      tidyHint = typeof core.tidyHintForActivation === 'function' ? (core.tidyHintForActivation(agent) ?? '') : ''
      report.tidyHint = { injected: typeof tidyHint === 'string' && tidyHint !== '' }
    } catch {
      report.tidyHint = { injected: false }
    }
    report.prompt = registerPrompt(agentCtx, { disposers, announcement, notesBlock, layersBlock, tidyHint }) === true
    // 早期版本 R11-I：token 预算 10K/7K/3K 运行期 **warn-only** 计量
    // （真实注入内容 = role 正文 + 分层块 + 公告块；超限只 trace + report 只读字段；不阻断、不截断）。
    report.budget = measureFaceBudget({ surface: 'secretary', roleText: MAIN_PROMPT, layersBlock, announcement, layersLimitBytes: layersBudgetBytes, trace: core.trace })
  } catch (error) {
    fail('prompt', error)
  }
  // 早期版本：`agent/pre-step` = 第二个注入点（已存在的秘书会话每回合检查 pending；
  // consume 落盘成功才注入 ⇒ 同一条只注入一次；异常/不可用 ⇒ 不影响会话面安装）。
  try {
    if (typeof core.notesPreStepFactory === 'function' && typeof agentCtx.on === 'function') {
      const handler = core.notesPreStepFactory(agent)
      if (typeof handler === 'function') {
        const dispose = agentCtx.on('agent/pre-step', handler)
        if (typeof dispose === 'function') disposers.push(dispose)
        report.notesPreStep = true
      }
    }
  } catch (error) {
    fail('notesPreStep', error)
  }
  // 早期版本 Ring3 C1：env+habits 编辑后**下回合生效**——pre-step 仅在内容 hash 变化时补注
  // （激活时已注入的 hash 作为 initialHash 传下去 ⇒ 首回合不重复）。
  try {
    if (typeof core.promptLayersPreStepFactory === 'function' && typeof agentCtx.on === 'function') {
      const handler = core.promptLayersPreStepFactory(agent, { surface: 'secretary', initialHash: typeof layerHash === 'string' ? layerHash : undefined })
      if (typeof handler === 'function') {
        const dispose = agentCtx.on('agent/pre-step', handler)
        if (typeof dispose === 'function') disposers.push(dispose)
        report.promptLayersPreStep = true
      }
    }
  } catch (error) {
    fail('promptLayersPreStep', error)
  }
  // 早期版本 R1 F15：`agent/pre-step` **消息来源中转标注**——
  // 宿主原生子代理完成通知 ⇒ 首个 text block 开头插 `[宿主通知]`；宿主转达子 agent 消息 ⇒ `[子agent反馈]`；
  // 真实用户输入（source.kind='user'/缺省）一字不改；识别不可靠 ⇒ 不改（trace 记 unknown）。
  // 独立 handler（不改 notes/promptLayers 既有语义）；core 未注入工厂 ⇒ 不注册（旧装配/测试向后兼容）。
  try {
    if (typeof core.sourceMarkerPreStepFactory === 'function' && typeof agentCtx.on === 'function') {
      const handler = core.sourceMarkerPreStepFactory(agent)
      if (typeof handler === 'function') {
        const dispose = agentCtx.on('agent/pre-step', handler)
        if (typeof dispose === 'function') disposers.push(dispose)
        report.sourceMarkerPreStep = true
      }
    }
  } catch (error) {
    fail('sourceMarkerPreStep', error)
  }
  // 2026-12-04 无链总管提醒（授权文档 M2）：**秘书面（lead）**每回合检查「建了总管但没建链」的情况，
  // 命中 ⇒ 在既有 `agent/pre-step` 末尾追加**一条** user 消息（一行 + 计数）。
  // ⛔ 不是告警：⛔ 不进 state.watchdog / 看板 / 用户通知；只提醒 lead 自己。
  // ⛔ 不新增注入点（与 notes/promptLayers/sourceMarker 共用同一 `agent/pre-step` + 同一 worker 面注册顺序）；
  // 总管面（installManagerFace）⛔ 不注册（只提醒秘书）。
  // 冷却 30 分钟在插件进程内 Map（⛔ 不写 state）；缺 core 工厂 ⇒ 不注册（旧装配/测试零变化）。
  try {
    if (typeof core.orphanManagersPreStepFactory === 'function' && typeof agentCtx.on === 'function') {
      const handler = core.orphanManagersPreStepFactory(agent)
      if (typeof handler === 'function') {
        const dispose = agentCtx.on('agent/pre-step', handler)
        if (typeof dispose === 'function') disposers.push(dispose)
        report.orphanManagersPreStep = true
      }
    }
  } catch (error) {
    fail('orphanManagersPreStep', error)
  }
  try {
    const guardDispose = installForegroundGuard(agentCtx, { enabled: true, maxBlockingWaitMs: 0 })
    if (typeof guardDispose === 'function') disposers.push(guardDispose)
    report.guard = true
  } catch (error) {
    fail('guard', error)
  }
  // C4（T-20261204-588）**秘书/lead 面写前捕获**：与 `installForegroundGuard` **同一装配点**（B3 H-03 ④）。
  // 独立一条 `tools.guard`（前台守卫语义由 m114-07 冻结 ⇒ ⛔ 塞进它的 checks）；只捕获、**永不拒绝**
  // （唯一返回值 undefined ⇒ fail-open 逐字不变）。票号/链由 `core.revertCaptureBindingOf(agent)` **可选**注入
  // （生产 `index.js` 不注入 ⇒ 空票号 ⇒ 只 trace；测试/上层可注入以落「环单元」）。
  try {
    const bindingOf = typeof core.revertCaptureBindingOf === 'function' ? core.revertCaptureBindingOf : null
    const capture = createRevertCaptureCheck({
      binding: () => {
        let workspace = ''
        try { workspace = agentWorkspaceRootOf(agent) } catch { workspace = '' }
        let extra
        try { extra = bindingOf === null ? undefined : bindingOf(agent) } catch { extra = undefined }
        return { workspace, ...(extra !== null && typeof extra === 'object' ? extra : {}) }
      },
      faceLabel: `secretary@${agent?.id ?? ''}`,
      trace: line => core.trace?.(`revert-capture ${agent?.id ?? ''}: ${line}`),
    })
    // ⚠ 必须经 `agentCtx.effect(...)` 注册（与 `installForegroundGuard` 同一路径）：`tools.guard` 直接返回的
    //   撤销函数只删「本面列表」里的那一项，**不**随 decoration binding 的 LIFO 一起撤销 ⇒ 会出现
    //   「face.dispose() 之后该 guard 仍在」（m6 `face.dispose()` 用例实测）。`ctx.effect` 的撤销函数才进
    //   本面的 `disposers`，才随 `report.dispose()` 一起生效。
    //   ⚠ `tools.guard` 必须**直接**放在 `effect` 回调的最后一行返回（不要再包一层 `undo`）：
    //   `ctx.effect` 返回值本身已是撤销函数，多包一层会让撤销被推后一拍（实测：face.dispose 后仍剩 1 条）。
    let captureDispose
    if (typeof agentCtx.effect === 'function') {
      captureDispose = agentCtx.effect(() => agentCtx.tools?.guard?.(capture.guard), 'superagent.revert-capture')
    } else {
      captureDispose = agentCtx.tools?.guard?.(capture.guard)
    }
    if (typeof captureDispose === 'function') disposers.push(captureDispose)
    disposers.push(() => capture.dispose())
    report.revertCapture = true
  } catch (error) {
    fail('revertCapture', error)
  }
  try {
    // 早期版本：registerTicketTools 现在返回注册数量（旧写法 `=== true` 会恒为 false）⇒ 用 `> 0`。
    report.ticketTools = registerTicketTools(agentCtx, { disposers }) > 0
  } catch (error) {
    fail('ticketTools', error)
  }
  // C6（T-20261204-591）一环一回退点：**秘书/lead 面**才注册 `superagent_revert_list` + `superagent_restore`
  // （口径⑤「restore 仅秘书面」）。⛔ 执行者面不注册（`decorate.js` 的 worker 白名单不含这两个名字 ⇒ 结构性不存在）。
  // ⛔ 不进 `TOOL_DEFS / ALL_TOOL_NAMES / MAIN_TOOL_NAMES / SECRETARY_ONLY_TOOL_NAMES`（独立注册函数，见 tools-main.js）。
  // ⚠ **归会话面工具预算，不计入 `TOOL_DEFS` 口径**（`ALL_TOOL_NAMES / MAIN_TOOL_NAMES` 与 m7 的「秘书面 44 / 总管面 24」
  //   冻结断言是「TOOL_DEFS 注册 + 档案/probe/ping」的静态面口径；回退工具经 `registerRevertTools` 独立注册 ⇒
  //   只记 `report.revertTools`，⛔ 撑大冻结数）。
  try {
    const revert = registerRevertTools(agentCtx, {
      disposers,
      trace: (line) => core.trace?.(`session-face ${agent?.id}: ${line}`),
    })
    report.revertTools = revert.registered
  } catch (error) {
    report.revertTools = []
    fail('revertTools', error)
  }
  try {
    report.memoryTools = core.memory === undefined ? 0 : registerMemoryTools(agentCtx, core.memory, { disposers })
  } catch (error) {
    fail('memoryTools', error)
  }
  // 早期版本 / 0.6.46 环2 B5：秘书/lead 面条件注册长命令托管工具
  // （与总管面**同一 handler/name**，定义单一来源=host/longrun.js；能力由 core.longrunHost 注入 ⇒
  // 测试/旧装配缺省不装，生产 index.js 恒提供 ⇒ 秘书/lead 面多 1 个工具）。
  try {
    if (typeof core.longrunHost === 'function') {
      report.longrunTools = registerLongrunTools(agentCtx, core, { disposers }) === true ? [LONGRUN_TOOL_NAME] : []
    } else {
      report.longrunTools = []
    }
  } catch (error) {
    fail('longrunTools', error)
  }
  try {
    report.probe = registerProbes(agentCtx, { disposers }) === true
  } catch (error) {
    fail('probe', error)
  }

  // superagent_ping（版本随包；这里由 core.version 传入，避免 import package.json）
  try {
    report.ping = registerPingTool(agentCtx, core, disposers)
  } catch (error) {
    fail('ping', error)
  }

  // 三面禁提问卡片：秘书面 deny 仅 `ask_user_question`（fail-soft；
  // 先判名字可 restrict 再调用，避免宿主整批抛错；注册数不变）。
  try {
    report.deny = installFaceToolDeny({ agentCtx, agent, disposers })
  } catch (error) {
    fail('deny', error)
  }

  // superagent_sidebar_cleanup：清理 fw supreagent 留在左侧边栏的执行者工作区/会话（dryRun 默认 true）
  try {
    const tools = agentCtx.tools
    if (tools !== undefined && typeof tools.register === 'function') {
      const dispose = agentCtx.effect(() => tools.register({
        name: 'superagent_sidebar_cleanup',
        description: '清理 fw supreagent 留在 DSH 左侧边栏的执行者工作区与会话：移除 worktrees 工作区、归档执行者会话（历史保留）、可选删除 worktrees 目录。默认 dryRun=true 只报告；用户明确要求清理后用 dryRun:false 执行。',
        parameters: {
          type: 'object',
          properties: {
            dryRun: { type: 'boolean', description: '只报告不修改（默认 true）' },
            deleteDirs: { type: 'boolean', description: '同时删除 <workspace>/worktrees 下的目录（默认 false）' },
          },
          additionalProperties: false,
        },
        output: OUTPUT,
        async execute(args = {}) {
          return cleanupSidebar({ ctx, core, args })
        },
      }), 'superagent.sidebar-cleanup')
      if (typeof dispose === 'function') disposers.push(dispose)
      report.cleanup = true
    }
  } catch (error) {
    fail('cleanup', error)
  }

  try {
    // JSON.stringify 会自然忽略 report.dispose（函数），只留下 disposed 布尔值。
    core.trace?.(`session-face ${agent?.id}: ${JSON.stringify(report)}`)
  } catch {
    /* trace never breaks activation */
  }
  return report
}

/**
 * 把**总管会话面**装到 teammate 的 agent.ctx 上（早期版本）。
 *
 * 与 installSessionFace 的差异（设计稿 §2.3 / §4.2 / §3.6）：
 *  - 提示词段：`superagent-manager`（MANAGER_PROMPT＝通用总管正文（已内嵌）+ 插件链专属段），不是秘书段；
 *  - 工具面：**19** 个工单/链（`MANAGER_TICKET_TOOL_NAMES`，含 chain_create* ＝排链权归总管、
 *    `superagent_review`、2 个 chain followup 工具、顶层 followup 收口、`superagent_scope_list` 只读授权范围、
 *    `superagent_chain_append` 追加/编辑环）+ 3 个只读档案
 *    （`MANAGER_MEMORY_TOOL_NAMES`）+ probe + ping ＝ **24 个**（live 另含条件注册 longrun 与
 *    R2a 条件注册 report ⇒ 生产 26；常量口径仍 24，见 MANAGER_TOOL_COUNT 注释）；
 *  - **不给**：档案写工具（append/update_status/request_approval/archive）、`sidebar_cleanup`、
 *    `superagent_compress`（压缩由秘书里程碑调用/T1 指令，§3.6）、以及去面的 7 个工具
 *    （`ticket_stop`/`chain_start`/`chain_pause`/`chain_stop`/`archive`/`session_cleanup`/`agent_cleanup`）；
 *    `superagent_ask` 同样不给（提问卡片/提问工具走执行者面）；
 *  - **R2a 例外（own-registration）**：`superagent_report` 条件注册（与执行者面同一定义）——
 *    纯交付型 `route=manager` 票由本票总管自行收口；链父单/环票/执行者票由宿主判据 fail-closed。
 *  - **不注入档案**（档案注入是秘书侧 onMainDecorated 的事）；
 *  - 前台 guard 同秘书面（`maxBlockingWaitMs:0`；总管也不许堵前台）。
 *
 * 所有注册都挂在 agent ctx 的 effect 上；`report.dispose()` 把撤销函数 LIFO 消费，
 * 幂等、永不抛（与 installSessionFace 同一 helper）。返回对象可 JSON 化写 trace。
 *
 * @param {{ctx?: object, agent?: object, core?: {version?: string, trace?: Function, memory?: object}}} [opts]
 * @returns {object} report（含 section/tools/memoryTools/guard/probe/ping/disposed/errors + dispose()）
 */
export function installManagerFace({ ctx, agent, core = {} } = {}) {
  /** 已注册项的撤销函数；`report.dispose()` 按 LIFO 消费（反向卸载）。 */
  const disposers = []
  const report = {
    agentId: agent?.id,
    preset: SUPERAGENT_PRESET,
    section: MANAGER_SECTION_NAME,
    prompt: false,
    guard: false,
    tools: 0,
    memoryTools: 0,
    // 早期版本 Ring2 B7：长命令托管工具（总管面条件注册；[] 表示本装配无 core.longrunHost）。
    longrunTools: [],
    // 早期版本 / R2a：报告工具（总管面 own-registration；[] 表示本装配无 core.managerReportTools）。
    reportTools: [],
    // C6（T-20261204-591）：一环一回退点工具（总管面同样装 list + restore）。
    revertTools: [],
    probe: false,
    ping: false,
    // 早期版本：项目公告注入证据（与秘书面同口径）。
    announce: null,
    // 三面禁提问卡片：总管面 deny 仅 `ask_user_question`（同秘书面）。
    deny: null,
    // 早期版本 R11-I：token 预算 10K/7K/3K 只读计量结果（warn-only；超限不改注入内容）。
    budget: null,
    // 早期版本 R1 F15：`agent/pre-step` 消息来源中转标注注册结果。
    sourceMarkerPreStep: false,
    disposed: false,
    errors: [],
  }
  const fail = (where, error) => {
    report.errors.push(`${where}: ${error instanceof Error ? error.message : String(error)}`)
  }
  report.dispose = makeFaceDisposer(report, disposers)
  const agentCtx = agent?.ctx
  if (agentCtx === undefined || agentCtx === null) {
    report.errors.push('agent.ctx missing')
    return report
  }

  try {
    // 早期版本：总管面同样注入本工作区项目公告（core.announcementForManager）。
    let announcement
    try {
      announcement = typeof core.announcementForManager === 'function' ? core.announcementForManager(agent) : undefined
    } catch {
      announcement = undefined
    }
    report.announce = announcement !== null && typeof announcement === 'object'
      ? {
        present: announcement.present === true,
        path: typeof announcement.path === 'string' ? announcement.path : null,
        hash16: typeof announcement.hash16 === 'string' ? announcement.hash16 : null,
        bytes: Number.isFinite(announcement.bytes) ? announcement.bytes : 0,
        originalBytes: Number.isFinite(announcement.originalBytes) ? announcement.originalBytes : 0,
        reason: typeof announcement.reason === 'string' ? announcement.reason : null,
      }
      : { present: false, reason: 'not-injected' }
    // 早期版本 Ring3 C1：总管面 env 分层块（F 环：habits 仅秘书面注入；core.layerActivationBlock 注入；缺失 fail-soft）。
    let layersBlock = ''
    let layerHash
    let layers
    let layersBudgetBytes
    try {
      layers = typeof core.layerActivationBlock === 'function' ? core.layerActivationBlock(agent, 'manager') : undefined
      if (layers !== null && typeof layers === 'object' && typeof layers.block === 'string') {
        layersBlock = layers.block
        layerHash = typeof layers.hash === 'string' ? layers.hash : undefined
        if (Number.isInteger(layers.budgetBytes)) layersBudgetBytes = layers.budgetBytes
      }
    } catch {
      layers = undefined
    }
    report.prompt = registerManagerPrompt(agentCtx, { disposers, announcement, layersBlock }) === true
    // 早期版本 R11-I：token 预算 10K/7K/3K 运行期 **warn-only** 计量
    // （总管面 layers 块 = env only（F 环）；超限只 trace + report 只读字段；不阻断、不截断）。
    report.budget = measureFaceBudget({ surface: 'manager', roleText: MANAGER_PROMPT, layersBlock, announcement, layersLimitBytes: layersBudgetBytes, trace: core.trace })
    // 早期版本 Ring3 C1：总管面 env 分层块（F 环：habits 不进总管面；来源/更新时间/size 标注；编辑后 pre-step 下回合生效）。
    report.promptLayers = {
      injected: layersBlock !== '',
      hash: typeof layerHash === 'string' ? layerHash : null,
      bytes: layersBlock === '' ? 0 : Buffer.byteLength(layersBlock, 'utf8'),
      needsReview: layers?.snapshot?.needsReview === true,
    }
    report.promptLayersPreStep = false
    try {
      if (typeof core.promptLayersPreStepFactory === 'function' && typeof agentCtx.on === 'function') {
        const handler = core.promptLayersPreStepFactory(agent, { surface: 'manager', initialHash: typeof layerHash === 'string' ? layerHash : undefined })
        if (typeof handler === 'function') {
          const dispose = agentCtx.on('agent/pre-step', handler)
          if (typeof dispose === 'function') disposers.push(dispose)
          report.promptLayersPreStep = true
        }
      }
    } catch (error) {
      fail('promptLayersPreStep', error)
    }
  } catch (error) {
    fail('prompt', error)
  }
  // 早期版本 R1 F15：总管面同一**消息来源中转标注**（独立 handler；
  // 与秘书面同一 core 工厂 `sourceMarkerPreStepFactory`；真实用户输入不动、识别不可靠不改）。
  try {
    if (typeof core.sourceMarkerPreStepFactory === 'function' && typeof agentCtx.on === 'function') {
      const handler = core.sourceMarkerPreStepFactory(agent)
      if (typeof handler === 'function') {
        const dispose = agentCtx.on('agent/pre-step', handler)
        if (typeof dispose === 'function') disposers.push(dispose)
        report.sourceMarkerPreStep = true
      }
    }
  } catch (error) {
    fail('sourceMarkerPreStep', error)
  }
  try {
    const guardDispose = installForegroundGuard(agentCtx, { enabled: true, maxBlockingWaitMs: 0 })
    if (typeof guardDispose === 'function') disposers.push(guardDispose)
    report.guard = true
  } catch (error) {
    fail('guard', error)
  }
  try {
    // 总管面显式带 `managerRouteGate:true` ⇒ `ticket_create` 只允许
    // route=executor（manager/self 代码拒绝）；⛔ 不靠 only 推断（测试/脚本用 only 注册单工具不受影响）。
    const registered = registerTicketTools(agentCtx, { only: MANAGER_TICKET_TOOL_NAMES, managerRouteGate: true, disposers })
    report.tools = typeof registered === 'number' ? registered : (registered === true ? MANAGER_TICKET_TOOL_NAMES.length : 0)
  } catch (error) {
    fail('tools', error)
  }
  // C6（T-20261204-591）一环一回退点：**总管面**同样装 `superagent_revert_list`（只读）+ `superagent_restore`
  // （B3 V2：恢复面 = 秘书/lead ∪ 总管；**执行者面仍结构性不存在**）。
  // ⚠ `restore` 的 handler 以 `face='manager'` 注入 ⇒ `superagent/face-forbidden` 只在「别处把 handler 装到
  //   secretary/manager 之外的面上」时触发（双保险）；⛔ 不因此放开执行者面。
  // ⚠ **归会话面工具预算，不计入 `MANAGER_TOOL_COUNT`**（那个常量与其测试断言是「工单/链 + 档案 + probe + ping」
  //   的静态面口径；回退工具经 `registerRevertTools` 独立注册 ⇒ 记 `report.revertTools`，⛔ 撑大冻结数）。
  try {
    const revert = registerRevertTools(agentCtx, {
      disposers,
      only: ['list', 'restore'],
      trace: (line) => core.trace?.(`manager-face ${agent?.id}: ${line}`),
    })
    report.revertTools = revert.registered
  } catch (error) {
    report.revertTools = []
    fail('revertTools', error)
  }
  // 早期版本 Ring2 B7：长命令托管工具（**总管面**条件注册；早期版本 Ring2 B5 起秘书/lead 面也条件注册同一工具。
  // 能力由 core.longrunHost 注入 ⇒ 测试/旧装配缺省不装，生产 index.js 恒提供 ⇒ 总管面多 1 个工具；
  // 工具名/数量见 host/longrun.js）。
  try {
    if (typeof core.longrunHost === 'function') {
      report.longrunTools = registerLongrunTools(agentCtx, core, { disposers }) === true ? [LONGRUN_TOOL_NAME] : []
    } else {
      report.longrunTools = []
    }
  } catch (error) {
    fail('longrunTools', error)
  }
  try {
    if (core.memory === undefined) {
      report.memoryTools = 0
    } else {
      const registered = registerMemoryTools(agentCtx, core.memory, { only: MANAGER_MEMORY_TOOL_NAMES, disposers })
      report.memoryTools = typeof registered === 'number' ? registered : 0
    }
  } catch (error) {
    fail('memoryTools', error)
  }
  try {
    report.probe = registerProbes(agentCtx, { disposers }) === true
  } catch (error) {
    fail('probe', error)
  }
  try {
    report.ping = registerPingTool(agentCtx, core, disposers)
  } catch (error) {
    fail('ping', error)
  }

  // 早期版本 / R2a（0.6.79 批，用户批准方案 A）：总管面 **own-registration** `superagent_report`
  // （与执行者面同一 name/handler/定义；定义来源 = `createWorkerTools`，由 index.js 用总管 handler
  // 构造后经 `core.managerReportTools` 注入；同 longrun 条件注册先例）。
  // 纯交付型 route=manager 票 ⇒ 本票总管可自行 report 收口；⛔ 链父单/环票/执行者票 fail-closed
  // （判据单源 `active-tasks.js#managerReportEligibilityOf`，宿主 handler 侧门禁）。
  // 缺省（旧装配/测试不注入）⇒ 不注册（fail-soft）⇒ 既有测试断言全部保持不变。
  try {
    const defs = Array.isArray(core.managerReportTools) ? core.managerReportTools : []
    const tools = agentCtx.tools
    if (defs.length > 0 && tools !== undefined && typeof tools.register === 'function') {
      const registeredNames = []
      for (const definition of defs) {
        if (definition === null || typeof definition !== 'object') continue
        if (typeof definition.name !== 'string' || !MANAGER_REPORT_TOOL_NAMES.includes(definition.name)) continue
        if (typeof definition.execute !== 'function') continue
        const dispose = agentCtx.effect(() => tools.register(definition), `superagent.${definition.name}`)
        if (typeof dispose === 'function') disposers.push(dispose)
        registeredNames.push(definition.name)
      }
      report.reportTools = registeredNames
    }
  } catch (error) {
    fail('reportTools', error)
  }

  // 三面禁提问卡片：总管面 deny 仅 `ask_user_question`（同秘书面；
  // 先判名字可 restrict 再调用；restrict 不注册工具 ⇒ 总管面注册计数不变）。
  try {
    report.deny = installFaceToolDeny({ agentCtx, agent, disposers })
  } catch (error) {
    fail('deny', error)
  }

  try {
    core.trace?.(`manager-face ${agent?.id}: ${JSON.stringify(report)}`)
  } catch {
    /* trace never breaks activation */
  }
  return report
}

/** `superagent_sidebar_cleanup` 的实现（从 index.js 原样搬入；dryRun 默认 true）。 */
async function cleanupSidebar({ ctx, core = {}, args = {} }) {
  const dryRun = args.dryRun !== false
  const deleteDirs = args.deleteDirs === true
  const report = { dryRun, deleteDirs, workspaces: [], archived: [], archiveFailed: [], dirsDeleted: [], dirsFailed: [], notes: [] }
  const workspace = typeof core.resolveActiveWorkspace === 'function' ? await core.resolveActiveWorkspace() : undefined
  // 早期版本 R7-B2 / R2-14：workspaceRegistry 获取单源（原内联三套读法收口）。
  const wsr = workspaceRegistryOf(ctx)
  if (!wsr) {
    report.notes.push('workspaceRegistry unavailable')
  } else {
    try { report.registryMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(wsr)).filter((name) => name !== 'constructor').slice(0, 60) } catch { /* best effort */ }
    let list = []
    try { list = typeof wsr.list === 'function' ? (wsr.list() ?? []) : [] } catch (error) { report.notes.push(`list failed: ${String(error)}`) }
    report.allWorkspaces = list.slice(0, 40).map((w) => {
      let dir
      try { dir = w?.directory ?? w?.directoryPath ?? w?.path ?? w?.cwd } catch { dir = undefined }
      let title
      try { title = w?.title ?? w?.displayTitle } catch { title = undefined }
      return { id: w?.id, title, dir }
    })
    for (const w of list) {
      let dir
      try { dir = w?.directory ?? w?.directoryPath ?? w?.path ?? w?.cwd } catch { dir = undefined }
      if (typeof dir !== 'string' || !/[\\/]worktrees([\\/]|$)/i.test(dir)) continue
      let title
      try { title = w?.title ?? w?.displayTitle } catch { title = undefined }
      const row = { id: w?.id, title, dir, removed: false, error: null }
      if (!dryRun) {
        let removed = false
        try { if (typeof w?.remove === 'function') { await w.remove(); removed = true } } catch (error) { row.error = String(error) }
        if (!removed && typeof wsr.remove === 'function') {
          try { await wsr.remove(w); removed = true } catch (error) { row.error = String(error) }
          if (!removed) { try { await wsr.remove(w?.id); removed = true } catch (error) { row.error = String(error) } }
        }
        if (!removed && typeof wsr.delete === 'function') { try { await wsr.delete(w?.id); removed = true } catch (error) { row.error = String(error) } }
        row.removed = removed
      }
      report.workspaces.push(row)
    }
    if (typeof workspace === 'string' && workspace !== '') {
      try {
        const state = await readState(workspace)
        const ids = new Set()
        for (const ticket of Object.values(state?.tickets ?? {})) {
          if (ticket && typeof ticket.workerSessionId === 'string' && ticket.workerSessionId !== '') ids.add(ticket.workerSessionId)
        }
        for (const sessionId of ids) {
          if (dryRun) { report.archived.push({ sessionId, dryRun: true }); continue }
          try {
            if (typeof wsr.archiveSession === 'function') {
              await wsr.archiveSession(sessionId, { stopActivity: true })
              report.archived.push(sessionId)
            } else {
              report.notes.push('workspaceRegistry.archiveSession unavailable')
            }
          } catch (error) {
            report.archiveFailed.push({ sessionId, error: String(error) })
          }
        }
      } catch (error) {
        report.notes.push(`readState failed: ${String(error)}`)
      }
    }
  }
  if (deleteDirs && !dryRun && typeof workspace === 'string' && workspace !== '') {
    const root = join(workspace, 'worktrees')
    try {
      for (const name of await readdirAsync(root)) {
        try {
          await rmAsync(join(root, name), { recursive: true, force: true })
          report.dirsDeleted.push(name)
        } catch (error) {
          report.dirsFailed.push({ name, error: String(error) })
        }
      }
      try { await rmAsync(root, { recursive: true, force: true }) } catch { /* keep */ }
    } catch (error) {
      report.notes.push(`worktrees dir: ${String(error)}`)
    }
  }
  return { ok: true, ...report }
}
