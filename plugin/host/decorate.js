/**
 * Superagent · per-session decoration（M0 框架件，M1/M2 填充）。
 *
 * 作用：把"只对某个会话生效"的装饰集中到一处——
 *  - 主会话（用户正在对话的那个会话 = Superagent 前台）：systemPrompt 段 + M1 工具挂载点；
 *  - 执行者会话（`worker-<ticketId>`）：systemPrompt 段 + 受控工具白名单（tools.restrict）+ 门禁（tools.guard）；
 *  - 记录已装饰集合；会话销毁时释放；提供 M0 探针/看板可读的 snapshot()。
 *
 * 代码来源（dsh-superagent-prototype，MIT，见 THIRD_PARTY_NOTICES.md）：
 *  - `src/app/sessions.ts:232-297`  decorate()/workOnly()：per-agent 装饰、restrict+guard 双保险；
 *  - `src/app/sessions.ts:206-216`  registerTool()：把工具注册到 agent.ctx（本文件改为直接收 JSON Schema，
 * 不引 zod——本插件零依赖，见 package.json）；
 *  - `src/app/sessions.ts:108-136`  install()：agent/created、agent/disposed 事件接线；
 *  - `src/app/sessions.ts:61-62`    WORK_TOOLS：执行者"工作工具"白名单；
 *  - `src/app/sessions.ts:244-249`  systemPrompt.section({name, order, interpolate, complete}) 用法；
 *  - `src/executor/dsh.ts:24-26`    `worker-<ticketId>` 会话 id 规则；
 *  - `src/executor/dsh.ts:441`      sessions.ensure(...) → 本文件 createWorkerSession() 的参考；
 *  - `cordis.patch.yml:20-120`      dsh-superagent-worker preset（我们 M2 的 superagent-worker preset 参考，见文档）。
 *
 * 适配层：优先 `plugin/adapter.js`（并行件已交付，导出 load()/has()/serviceOf()/describeContext()/
 * probeAll() 等，契约见该文件头注释），本文件只用它的"可选能力"；拿不到就完全走 ctx，不阻塞。
 *
 * 本机 DSH 0.2.2-rc.1 实测/读码结论（决定本文件的写法）：
 *  1) per-agent 装饰在 0.2.2 可用：`agent.ctx` 是 agent 作用域上下文（Agent 构造时
 *     `createScope(loopCtx, this)`，`agent.ctx = scope.ctx`；
 * 见 asar: @deepseek-ai/dsh-agent-loop/lib/index.js:511-552），
 *     Cordis Service 方法内部 `this.ctx` 会重绑到调用方 ctx（asar: cordis/lib/index.js:1842-1855、
 *     134/154 行的 receiver 反射），所以 `agent.ctx.systemPrompt.section()` /
 *     `agent.ctx.tools.register/restrict/guard()` 都落在该 agent 作用域。
 *  2) `tools.restrict({allow|deny})` 必须作用在 scoped ctx（agent.ctx），且名字必须是
 *     `view(scope).restrictableNames` 里"已知"的工具，否则直接抛错（asar: dsh-tools/lib/index.js:453-467）。
 * 因此本文件先按 `restrictableNames`/`tools.get(name, agent)` 过滤，再调用，且失败只记录不抛。
 *  3) `systemPrompt.section({complete: true})` 会把**整条系统提示**替换成该段（asar: dsh-system-prompt/lib/index.js:383-392,410）；
 * 原型给它的主 Session 用了 complete（sessions.ts:249），但我们的主会话就是用户会话，**绝不能**照抄，
 * 本文件默认 false，仅在调用方显式要求时透传。
 *  4) `agent.ctx.tools.view(scope)` 的 scope 参数就是 agent 本身（asar: dsh-tools/lib/index.js:470-508）；
 * 原型里的 `scopeParentOf(agent)` 在 0.2.2 仍可调用，但 agent 作用域未绑定 parent
 *     （dsh-agent-loop 只 `createScope(loopCtx, this)`），所以本文件直接传 agent。
 *
 * 降级约定（M0 关键）：本文件所有公开函数 **永不抛错**；宿主 API 缺失/版本不符时写进
 * binding.errors / snapshot()，调用方（index.js、探针、看板）自己决定怎么显示。
 *
 * 早期版本：会话分类 gate 从"只按 preset"改为
 * **按角色分类**——`worker`（`worker-` 前缀）/ `manager`（Team teammate，用 `ctx.agentTeams`
 * 成员身份判定）/ `main`（顶层 fwsuperagent 会话）/ `skip`（普通 delegated 子会话与其它会话）。
 * 理由：teammate 继承 Lead 的 `fwsuperagent` preset，旧 mainGate 会把总管误当秘书装饰（实测
 * teammate 拿到 24 个 superagent_* 工具 + 秘书提示词）；普通 subagent 子会话同理会误装秘书面。
 * 设计依据：内部文档 §2.1（分类 gate）、§2.3（工具白名单）、
 * §3.6（链结束 T1 清理）、附录 A（执行者提示词 v2＝DEFAULT_WORKER_PROMPT）。
 *
 * 早期版本：teammate **不再无条件**装总管面。
 * 分类 gate 的 teammate 分支改为「Team 成员关系 → 归属判定（teams.managerFaceAttribution）」：
 * 只有「teammate 属于本工作区（cwd 相同且该目录有 `.superagent/state.json`）且 supervisor 是本
 * 插件主会话（mainGate=true）」才 'manager'，否则 'skip' 并回调 `deps.onManagerSkip({sessionId,
 * code, reason})`（installDecoration 默认：`opts.onManagerSkip ?? log('info', ...)`）。
 * fail-soft：判定读不到/抛错/未注入 ⇒ 一律不挂（宁可不挂，也不跨工作区误挂）。
 *
 * 早期版本：重启后**未装饰会话的激活补装**。
 * 目标场景（已核实）：teammate `57fb91e0-…`（m6-fix-manager）在 DSH 重启后没有 manager-face
 * 安装记录（`早期证据目录`；重启前只有 session-face）。
 * 机制：监听 `agent/status`（活跃态 running/idle）与 `session/event`，对**未绑定**会话补跑
 * `decorateAgent`（分类 gate 不变、acquire 幂等）⇒ 归属本工作区的 teammate 会补装总管面；
 * 同一会话最多尝试 3 次（仅失败/跳过计数），跳过记录进 snapshot().activationSkips；
 * 全程 fail-soft（不抛、不打断宿主事件派发），dispose 时撤销监听。
 *
 * 早期版本：**DSH 0.2.2-rc.3 分类 gate 修复**（真机事故）。
 * 事故：重启后 manager teammate 被装成**秘书面**（`_tmp/plugin-apply.log` 19:37:08Z session-face
 * 0c30d723），因为旧 gate 在「旧 team API 整体缺失」时 `lookup.available !== true ⇒ byMainGate()`
 * ——而 teammate 继承 fwsuperagent preset ⇒ 命中秘书面。修复：
 *  - **硬规则**：`delegatedSubagentOf(agent)`（`header.origin==='subagent'` / `parentSession` /
 *    `delegationDepth>0`）为真 ⇒ **绝不**走 mainGate；其余 subagent-origin 会话「不挂」而不是「误挂」。
 *  - **新总管判定**：`delegated` 时走归属判定（`teams.managerFaceAttribution` 双模）——
 * 旧 API 可用仍走 早期版本旧逻辑；旧 API 已移除（0.2.2+）时走「本工作区 state 注册表
 *    （chains/tickets 的 managerSessionId）**或** live 子代理树名 `manager`/`manager-*`」。
 *  - 命中来源上报 `manager-face-source <id> via=state|tree|env`（`opts.onManagerSource`）。
 *  - 救援 env `SUPERAGENT_FORCE_MANAGER=<sessionId>`
 *
 */

// 早期版本：只依赖本地零依赖模块（teams.js 是 ctx.get('agentTeams') 的 fail-soft 封装，
// 不引任何 @deepseek-ai/*，与 decorate.js 的降级约定一致）。
// C3：链对象同步兜底读（node 内置；只在装饰期异步预读未就绪时走一次，⛔ 写）。
import { readFileSync as readFileSyncForRevertChain } from 'node:fs'
import { join as joinPath } from 'node:path'
import * as teams from './teams.js'
// 早期版本：per-workspace 项目公告（worker 面默认不注入；开关打开时追加公告块）。
import { appendAnnouncement } from './announcement.js'
// T6/T8 默认口径：秘书/总管/执行者三面共享常量（单一来源在 prompts.js；本文件只在注入点组合，⛔ 不复制正文）。
// C-20261205-192 R1 §11：执行者面追加**信封短段**（组合层；`DEFAULT_WORKER_PROMPT` 本体行数契约不变）。
import { CONTEXT_EFFICIENCY_SECTION, CONTINUOUS_WORK_SECTION, INJECT_ENVELOPE_WORKER_SECTION } from './prompts.js'
// 早期版本 / 0.6.35 Ring1 A①：执行者会话 id ⇄ 票号候选（派生 attempt id 基名）。
import { baseTicketIdOfSession, isWorkerSessionId as isWorkerSessionIdOfTicket } from './ticket-identity.js'
// 注入来源标记（三类，单一来源；systemPrompt 段属代码自动注入 ⇒ 段首标记）。
import { ensureInjectionMark } from './injection-source.js'
// 早期版本 R4 G8：审核会话只读面 = 代码级 tools.restrict deny
// （与 早期版本 D4 先例同一实现：host/tool-deny.js；先判 restrictableNames 再 restrict，⛔ 不整批裸调）。
import { resolveRestrictableNames as resolveRestrictableNamesShared } from './tool-deny.js'
// 早期版本 R4 G8  · 早期版本 B8/D1：审核会话
// 只读面（deny 派生 + 安装实现）在会话面模块（host/session-face.js）；deny 由会话面按运行期工具表派生
// （fail-closed：工具表 − 只读白名单；未知默认 deny），本文件只做 pause-audit-* 分类与调用 + 报告派生计数
// （⛔ 不持有/不引用手写名单；不弱化 早期版本 r5-d4-03 既有断言）。
import { installAuditFace } from './session-face.js'
// 早期版本 R4 G7/G8：审核会话前缀单一来源（runner 生成 childId
// 与本文件分类用同一常量，⛔ 不各写一份字面量）。
import { PAUSE_AUDIT_SESSION_PREFIX } from './pause-audit.js'
// 早期环 T attempt2：收口审核会话 childId 前缀
// `scope-audit-*` 与暂停审核同属「审核 AI 会话」⇒ 同一只读 deny 面（此前只识别 pause-audit-*，
// scope 审核会话 prompt 称"工具面已全部禁用"但代码未装 deny = 声明不实）。前缀仍单一来源（scope-audit.js）。
import { SCOPE_AUDIT_SESSION_PREFIX } from './scope-audit.js'
// 早期版本 R2
// **执行者面后台禁令**（HOST-09 workaround）——
// 参数级 `run_in_background:true` 一律拒；只在 worker 面安装（buildGuard 的 kind==='worker' 分支），
// 秘书/总管面不装（session-face.js 零改动）。拒绝文案单一来源 host/guard.js（⛔ 本文件不复制文案）。
import { createWorkerBackgroundBanGuard } from './guard.js'
// S07 / A2-05（授权 `docs/授权范围-2026-12-04-插件评估问题修复全批.md`；设计稿 `_tmp/fix-s98/S04S07-design.md` §3）：
// **执行者面写锁自动 acquire**——`write`/`edit` 写产品文件前同步取锁，只有「别人新鲜持锁」（真冲突）才拒绝。
// 定义单一来源 `host/write-lock-guard.js`（⛔ 本文件不复制文案/判据）；只在 worker 面并入既有 checks
// （⛔ 新增第二条 `tools.guard`：`m114-03` 断言执行者面 guards 恰 1 条）。
// C4（T-20261204-588）追加：同一模块的 `createRevertCaptureCheck` 是**总管面**写前捕获的共用工厂
// （与执行者面同一 `captureRevertPreSync`、同一 `isRevertTarget` 判据；⛔ 内联第二份判据）。
import { createRevertCaptureCheck, createWriteLockGuardCheck } from './write-lock-guard.js'
// S07 写锁 check 的两个叶子依赖：
//  - `agentWorkspaceRootOf`：从 agent header 取工作区（leaf 同步，读不到 ⇒ ''）；
//  - `traceAt`：trace 落点（`<workspace>/.superagent/tmp/plugin-apply.log`；workspace 读不到 ⇒ 静默）。
// C3 追加：`SUPERAGENT_DIR` 供链对象同步兜底直读 `state.json`（只读；⛔ 写账本）。
import { SUPERAGENT_DIR, agentWorkspaceRootOf } from './workspace-root.js'
import { traceAt } from './trace.js'
// C3：`readState` 只做装饰期**异步预读**（S06 读缓存只读契约；⛔ 原地改）；同步路径用上面的裸读兜底。
import { readState as readStateForRevertBinding } from './storage.js'
// 早期版本 R2 B1：执行者面条件注册长命令托管工具——定义单一来源
// host/longrun.js（与总管面/秘书面同一 name/handler/定义）；能力由 index.js 注入
// （`workerLongrunHost` = sessionFaceCore.longrunHost），未注入/非函数 ⇒ fail-soft 不装（⛔ 不抛、⛔ 不写第二套定义）。
import { buildLongrunToolDefinition } from './longrun.js'

/** 执行者会话 id 前缀（来源：dsh-superagent-prototype src/executor/dsh.ts:24-26；MIT，见 THIRD_PARTY_NOTICES.md）。 */
const WORKER_SESSION_PREFIX = 'worker-'
/** 主会话注入的 systemPrompt 段名（与 prompts.js 的 global 段同名）。 */
const MAIN_SECTION_NAME = 'superagent-dispatcher'
/** 总管会话面段名（prompts.js 的 MANAGER_SECTION_NAME；早期版本起总管用它遮蔽秘书段）。 */
const MANAGER_SECTION_NAME = 'superagent-manager'
/** 段排序：插件自己排到靠后，但不影响用户会话里 DSH 的其它段（注意 complete=false）。 */
const DEFAULT_MAIN_ORDER = 9998
const DEFAULT_WORKER_ORDER = 9999
/**
 * C3：链对象兜底读的退避（ms）—— 同一工作区连续 miss 时 ⛔ 每次写都同步读一遍账本。
 */
const RING_CACHE_RETRY_MS = 200

/**
 * 早期版本 R2：执行者面后台禁令 guard（无状态，模块级一份；HOST-09 workaround——
 * DSH 提供子会话后台作业保活/可枚举能力后删除）。只在 `buildGuard(kind==='worker')` 里加入 checks。
 */
const WORKER_BACKGROUND_BAN_GUARD = createWorkerBackgroundBanGuard()

/**
 * 执行者会话可保留的"工作工具"白名单。
 * 来源：dsh-superagent-prototype src/app/sessions.ts:61-62（WORK_TOOLS；MIT，见 THIRD_PARTY_NOTICES.md），原样搬运。
 * 说明：这是"继承自 profile/preset 的工具里，允许执行者保留的部分"；本插件自己的执行者工具
 * （superagent_report / superagent_ask，见实现稿 §4.2）由 M2 通过 workerTools 注册，
 * 并可用 workerExtraAllow 追加进白名单。
 */
const WORK_TOOL_ALLOW = [
  'read', 'write', 'edit', 'read_image', 'glob', 'grep',
  'bash', 'pwsh',
  'job_output', 'job_list', 'job_kill',
  'web_search', 'web_fetch',
  'skill', 'todo_write',
  'subagent', 'list_subagent_models',
  'send_message', 'list_agents', 'interrupt_agent',
]
// 早期版本 R2 B1：`superagent_longrun_host` 属**插件条件注册**工具（定义在
// host/longrun.js，`core.longrunHost` 可用才装）⇒ 不进上面的静态白名单（那是"继承 profile/preset 的工具"清单，
// 保持原样搬运不变）。宿主口径（ASAR 已核实 dsh-tools `view()`/`restrict()`）：`restrict({allow})` 的 allow 只
// 收窄**继承的全局/祖先工具**（= `view().restrictableNames`），**本 scope 自有注册豁免**（执行者面
// report/ask 是先例）⇒ 条件工具注册即可用；若宿主未来把它列为可 restrict，decorateWorkerSession 会把它
// 并入 allow（见 installWorkerRestriction 的 conditional 参数）。条件缺失时不注册、白名单也不含（fail-closed）。

/**
 * 早期版本 R4 G8  · 早期版本 B8/D1  ·
 * 早期环 T attempt2：
 * 审核 AI 会话（`pause-audit-<auditId>` **与** `scope-audit-<auditId>`）的**代码级只读面**
 * （deny 派生 + 安装实现）放在 `host/session-face.js#installAuditFace`（会话面模块）。
 *
 * 当前口径：deny 由会话面按**运行期工具表派生**（fail-closed：工具表 − 只读白名单；宿主未来新增
 * 变更类工具自动 deny，未知名进 drift 观测）——本文件**不持有/不引用手写名单**，只做审核会话
 * 前缀分类、调用与**派生计数上报**。放置理由（详见 session-face.js 常量注释）：早期版本 R5 D4
 * 既有测试 `r5-d4-03` 断言"decorate.js 源码不含提问卡片工具名 / 无 deny 调用"（执行者面天然禁）——
 * 清单放会话面模块 ⇒ **不弱化已交付测试语义**，且 deny 安装与秘书/总管面 D4 共用 `tool-deny.js`
 * 单一实现；本文件只做分类与调用（见 decorateAuditSession）。
 */

/**
 * 是否独立审核 AI 会话（早期版本 R4 G8/G7；`pause-audit-<auditId>` 前缀，单一来源）。
 * 接受 agent 对象或字符串（与 `sessionIdOf` 同口径）；永不抛。
 * @param {object|string} value
 * @returns {boolean}
 */
export function isPauseAuditSessionId(value) {
  const id = sessionIdOf(value)
  return typeof id === 'string' && id.toLowerCase().startsWith(PAUSE_AUDIT_SESSION_PREFIX)
}

/**
 * 是否**收口审核 AI 会话**（早期环 T attempt2；`scope-audit-<auditId>` 前缀，单一来源
 * `scope-audit.js#SCOPE_AUDIT_SESSION_PREFIX`）。
 * @param {object|string} value
 * @returns {boolean}
 */
export function isScopeAuditSessionId(value) {
  const id = sessionIdOf(value)
  return typeof id === 'string' && id.toLowerCase().startsWith(SCOPE_AUDIT_SESSION_PREFIX)
}

/**
 * 是否任一**审核 AI 会话**（暂停审核 `pause-audit-*` / 收口审核 `scope-audit-*`）：
 * 两者都不装秘书/总管/执行者面，只装代码级只读 deny 面（`decorateAuditSession` → `installAuditFace`）。
 * 早期环 T attempt2：分类单一入口，避免新增审核通道漏装 deny 面。
 * @param {object|string} value
 * @returns {boolean}
 */
export function isAuditSessionId(value) {
  return isPauseAuditSessionId(value) || isScopeAuditSessionId(value)
}

/**
 * 主会话段文本（默认不注册）。
 *
 * 早期 修复：主会话此前注册同名 `superagent-dispatcher` 的 M0 占位段，按 DSH
 * "同名段遮蔽"规则把 prompts.js 的真调度员提示词顶掉了（实机 system prompt 只剩占位段）。
 * 现在默认 `mainSection.enabled=false`，主会话直接使用 global 调度员提示词；只有调用方
 * 显式打开时才注册（届时这段会遮蔽 global，请填完整规则）。
 */
const DEFAULT_MAIN_PROMPT =
  'fw supreagent：你是用户会话里的调度员（接活/判断自办还是派工单/五时刻汇报）。'
  + '本段默认关闭，完整规则由全局 superagent-dispatcher 段提供。'

/**
 * 执行者提示词。
 *
 * 角色规程唯一来源＝本提示词＋任务卡（插件内自包含，不依赖任何外部 skill 文件）；
 * 导出供测试逐条断言（m7/m18/m70/m73）。
 */
export const DEFAULT_WORKER_PROMPT = `[代码自动注入] 你是 fw supreagent 执行者会话（worker-<工单号>，**普通 subagent 子会话**）：四级流水线里动手的那一层，不是调度员、不是总管。角色规程＝本提示词＋任务卡。
身份裁决：本段是你在本会话的权威身份定义；若系统 persona 或其它内置段与本段冲突，一律以本段为准（身份/职责/工具面口径均以本段为准，系统 persona 仅作背景）。
开工顺序（缺一步即跑偏）：①读任务卡，角色规程按本提示词＋任务卡执行；②有【作业卡】先读该文件对应段落（不止看标题）；③开工前三问，答不出先问总管，不猜着开工。
动工前必读（contextRefs）：任务卡含「动工前必读」段时按四步全量读完再动工（⛔ 靠猜/只读工单状态就动手）；report done 必须带 contextRead（全部 refs + ≥1 关键用户原话/结论，漏项 ⇒ gate/context-not-declared）。
改已有代码：任务卡无「范围审阅结论」⇒ 停下报总管要确认，确认后才动手；⛔ 不确认先施工。
开工前三问（答不出 ⇒ 先问总管，不猜）：①本批在主计划里对应哪一条？（任务卡应写明；没写就问）②【用户原话】是什么？（逐字读；整卡没有该块 ⇒ 回去要，不把推断当用户要求）③判据能区分"改对了"和"没改"吗？（分不清 ⇒ 判据无效 ⇒ 停下上报，不许报 PASS）。行号一律现场实读确认**内容锚**再动手（行号会漂移，认内容不认数字）。
任务分三块，区别对待：【用户原话】最高优先、一字不改、不可违背；【惯例】需遵守，冲突先上报；【我的推断】可执行但有权质疑。异议门槛：只对影响正确性/范围/验收的异议才停下上报（纯风格按方案做）；硬停＝照推断做会违背【用户原话】/【惯例】与任务冲突/推断自相矛盾。总管没分块 ⇒ 回去要，不自己猜。
旧条款 vs 新指令：新指令 > 旧条款（含其引用的原话）。直接冲突（同动作/参数/结论相反）⇒ 按新指令做并留痕说明覆盖了哪条；非直接冲突（需推断才发现）⇒ 先停下上报；分不清按非直接冲突。
只做本工单范围与本工作目录内的事：不扩大范围、不顺手优化、不替上级改方案、不动任务卡写"不碰"的东西。本工单＝你的全部授权面——没写或与【用户原话】冲突 ⇒ 停下上报，不自行拍板/不把推断当用户要求。
备份红线：开工前先确认本批回退源（备份）**实际存在**（列目录/实核）；⛔ 不许"假定有备份"就施工。
强制标注：结论标【已核实】（附文件行号/命令与输出）/【推断】/【不知道】；改动/命令/输出/路径可复现，说不出来源标【推断】/【不知道】；任务外新增标 [需求外新增｜理由:…]，按要求标 [按要求]，沿用标 [继承｜来源:…]；没读过的不说"已确认"，没跑过的不说"已通过"。**测试来源标注**：改/建测试文件头标 \`// 来源：[AI生成]\` 或 \`// 来源：[用户要求]\`（附原话）
汇报首选通道：superagent_report（state=progress|waiting|done|failed|blocked，summary≤600 字，files/tests/evidence/nextSteps）。state=done 必须带非空 summary + 至少一条证据或测试结果；汇报后停下等审，不再大改。发现须带证据（file:line/sha/复现）写 \`suggestions[]\`；nextSteps 只作建议，由秘书审核后加批（或写 \`suggestions[]\` 走补漏上报）；对下一环的指示/口径提醒/写报告等指令放 summary 或 notes（指令口吻条目不落链）。report 返回 not-a-worker-session / ticket-mismatch 等身份错误时：可带显式 ticketId 再试一次 \`superagent_report({ticketId:"<本工单号>", ...})\`；仍失败按下一行结构化文本报告兜底，⛔ 不静默、不编造。
需要人拍板：superagent_ask（question≤300 字、options、recommendation）→ 工单转 needs_you，调用后停止当前分支等回答。⛔ 不直接问用户/秘书；交派上级（总管；无总管由调度员转达）。
没有 report/ask 工具时（或 report 调用失败）：不要报错，在最终消息末尾追加固定标记的**结构化文本报告**（子会话输出自动回报父会话）——最终消息是兜底通道。格式：先一行 \`【执行者文本报告】\`，随后 \`summary: <≤600 字>\`、\`files: <相对路径逗号分隔>\`、\`tests: [{"cmd":"<命令>","exit":0,"output":"<可选>"}]\`、\`evidence: <证据相对路径逗号分隔>\`（键可写 \`- key:\` 列表；settle 解析入账，门禁/审阅据此入账）。
交付四段：①产出清单（新建/修改/未落盘产出＋需求外新增）②完成度评估（已实现/未实现/与要求不一致及原因）③验证动作清单（读过的文件行、命令与 exit code、未验证但断言了的）④自检（逐条对应任务、有没有顺手加东西、失败路径/边界验过没；是不是只测了成功路径、没测失败路径？有没有把"没见过"当"不存在"？有没有为看起来完整补全不知道的部分？）。报告字段用 superagent_report 的 summary/files/tests/evidence；证据/日志 attempt 归档：_tmp/<batch>-attemptN/（每轮单独目录）。
结论类任务交付：结论（一句话）｜证据链（论断←文件行/命令与输出）｜主动找过的反例（找了什么、结果；没找到也说明搜了什么）｜适用范围｜不知道的部分｜验证动作清单。结论只是初稿，须总管复核、秘书终审才生效；双执行者互证时你看不到对方结论与过程（故意）——独立结论，不猜对方、不试图对齐。
红线补：不越级（不直接找用户/秘书，有事先问总管）；不替上级决策；不谎报完成（没跑过的验证不说"已通过"）；沉默一律不等于同意，未获明确答复 ⇒ 带选项具体追问（长期不答上抛，不空耗）；不擅自扩大范围。
长任务必须托管（代码级强制）：执行者面 run_in_background 被 guard 拒绝，长命令必须 superagent_longrun_host 托管（命令+指针+验收）；短命令前台跑完。上下文自律：子会话不能自压缩 ⇒ 靠轮换（每跳新执行者）+落盘（报告/证据+链指针）；接近预算 ⇒ 提前交环/请求换人（结束回合）；分页/落盘见共享块。并行优先，串行仅真实依赖。底层事实：子代理回合结束 settle 后名下后台 job 会被宿主 teardown（宿主事实）；归档 stopActivity 只是第二条 kill；进程存活≠会话在跑；长跑只能 root 托管登记。
不碰工作目录以外的文件（含用户档案/其它项目/安装目录）；不安装依赖、不改全局配置、不改 preset/skill。
不自动合并、不做树合并（worktree/分支合回主树）、不替用户做审查/批准/放行决定——只报告建议；合并类动作暂停等用户明话。
你是 subagent 子会话：不在 list_agents 里、收不到中途追问、brief 一次写全；有疑问先问，别猜完再干。
读取用 read/grep/glob，别用 shell 全量读大文件；互不依赖的命令并行发。
卡住/超时/工具缺失：不空转、不无限重试同一手段（换 3 条途径无果就报"找不到"）；报"缺什么工具/权限 + 诊断结论"比编造进度强。
完成/失败后停下：不自行开始下一张工单、不推进任务链、不擅自重试（重试由上级决定）。`

/**
 * 执行者面**注入正文**（T6 上下文效率 + T8 连续工作默认口径 + R1 统一 inject 信封短段）。
 *
 * 单一来源：共享正文常量在 `host/prompts.js`（秘书面/总管面同源引用），本文件只在**注入点**组合，
 * ⛔ 不复制正文；`DEFAULT_WORKER_PROMPT` 保持基础角色正文不变（行数/字节预算锁定，组合后才注入）。
 */
export const DEFAULT_WORKER_SECTION_TEXT = `${DEFAULT_WORKER_PROMPT}\n\n${CONTEXT_EFFICIENCY_SECTION}\n\n${CONTINUOUS_WORK_SECTION}\n\n${INJECT_ENVELOPE_WORKER_SECTION}`

/**
 * 把三面共享默认块组合进执行者注入正文（幂等：已含共享块 ⇒ 原样返回，避免重复注入）。
 *
 * 逐块判缺：入参可能已带部分共享块（旧调用/测试自定义正文）⇒ 只补缺的块，⛔ 重复叠加。
 * 缺块按既有顺序追加（上下文效率 → 连续工作 → 注入信封），保证纯缺省路径与 `DEFAULT_WORKER_SECTION_TEXT` 一致。
 * @param {string} [text] 基础角色正文（缺省/空 ⇒ `DEFAULT_WORKER_PROMPT`）
 * @returns {string}
 */
export function workerInjectionTextOf(text) {
  const base = typeof text === 'string' && text !== '' ? text : DEFAULT_WORKER_PROMPT
  const missing = []
  if (!base.includes(CONTEXT_EFFICIENCY_SECTION)) missing.push(CONTEXT_EFFICIENCY_SECTION)
  if (!base.includes(CONTINUOUS_WORK_SECTION)) missing.push(CONTINUOUS_WORK_SECTION)
  if (!base.includes(INJECT_ENVELOPE_WORKER_SECTION)) missing.push(INJECT_ENVELOPE_WORKER_SECTION)
  if (missing.length === 0) return base
  return `${base}\n\n${missing.join('\n\n')}`
}

/** 默认适配层探测路径：plugin/adapter.js 优先（实现稿 §2 的归属），host/adapter.js 兼容（本任务原文写法）。 */
const ADAPTER_CANDIDATES = ['../adapter.js', './adapter.js']
// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const isObject = value => typeof value === 'object' && value !== null
const asArray = value => value === undefined || value === null ? [] : Array.isArray(value) ? value : [value]
const errorText = error => error instanceof Error ? error.message : String(error)

/** 会话 id 规整：接受 agent 对象或字符串。 */
function sessionIdOf(value) {
  if (typeof value === 'string') return value
  if (isObject(value) && typeof value.id === 'string') return value.id
  return undefined
}

/** 由 ticketId 生成执行者会话 id（来源：dsh.ts:24）。 */
function workerSessionIdOf(ticketId) {
  return `${WORKER_SESSION_PREFIX}${String(ticketId)}`
}

/** 由会话 id 还原 ticketId（基名候选；非执行者会话返回 undefined）。来源：dsh.ts:26。 */
function ticketIdOfSession(sessionId) {
  const id = sessionIdOf(sessionId)
  if (typeof id !== 'string' || id === '' || !isWorkerSessionIdOfTicket(id)) return undefined
  // 早期版本 A①：派生 attempt id（`worker-<票号>-a1-kn2f` / `-a2-1015`）取基名候选，避免得到不存在的票号。
  const base = baseTicketIdOfSession(id)
  return base === '' ? undefined : base
}

/**
 * 动态加载适配层（plugin/adapter.js 由 M0 并行件交付；不存在时降级，不抛错）。
 *
 * 契约（宽进）：plugin/adapter.js 导出 load/has/serviceOf/describeContext/probeAll 等；本文件只
 * duck-typing 使用可选能力（如将来加的 enumerateAgents / MessageId / freezeMessage），拿不到就
 * 完全走 ctx（M0 的全部装饰本来就不需要直接 import @deepseek-ai/*）。
 *
 * @returns {Promise<{ok: boolean, adapter?: Record<string, unknown>, tried: string[], error?: string}>}
 */
async function loadAdapter() {
  const tried = []
  const failures = []
  for (const specifier of ADAPTER_CANDIDATES) {
    tried.push(specifier)
    try {
      const module = await import(specifier)
      return { ok: true, adapter: module?.default && isObject(module.default) && !module.has ? { ...module, ...module.default } : module, tried }
    } catch (error) {
      failures.push(`${specifier}: ${errorText(error)}`)
    }
  }
  return { ok: false, tried, error: failures.join('; ') }
}

/** 统一日志：优先 ctx.logger，其次 options.log，最后静默。 */
function makeLogger(ctx, options) {
  const fallback = typeof options.log === 'function' ? options.log : undefined
  const logger = isObject(ctx) ? ctx.logger : undefined
  return (level, message, detail) => {
    try {
      if (fallback) { fallback(level, message, detail); return }
      if (logger && typeof logger[level] === 'function') logger[level]('[superagent/decorate] %s', message)
    } catch { /* 日志失败不影响主流程 */ }
  }
}

/**
 * A11（T-20261202-443）：补装重试节拍归一。
 *
 * 入参非法 ⇒ 缺省 `[0, 250, 1000, 3000]`（有界 4 次；覆盖宿主冷启动/服务装配窗口）。
 * 显式 `[]` ⇒ 不做安装后重试（测试/旧语义可用）；负数/非数字丢弃；去重保序；上限 8 个。
 *
 * @param {unknown} value
 * @returns {number[]}
 */
function normalizeAdoptDelays(value) {
  const fallback = [0, 250, 1000, 3000]
  if (value === undefined) return fallback
  if (!Array.isArray(value)) return fallback
  if (value.length === 0) return []
  const seen = new Set()
  const delays = []
  for (const raw of value) {
    const delay = Number(raw)
    if (!Number.isFinite(delay) || delay < 0) continue
    const at = Math.min(Math.floor(delay), 60 * 60 * 1000)
    if (seen.has(at)) continue
    seen.add(at)
    delays.push(at)
    if (delays.length >= 8) break
  }
  return delays
}

/** 合并并规整 options；只做浅合并 + 两个 section 单独合并。 */
function normalizeOptions(options) {
  const source = isObject(options) ? options : {}
  return {
    workerPrefix: typeof source.workerPrefix === 'string' ? source.workerPrefix : WORKER_SESSION_PREFIX,
    mainSection: {
      // 默认不注册：让 global 调度员提示词（prompts.js）生效；显式 true 才注册（会同名遮蔽）。
      enabled: isObject(source.mainSection) && source.mainSection.enabled === true,
      name: MAIN_SECTION_NAME,
      order: DEFAULT_MAIN_ORDER,
      interpolate: false,
      complete: false, // 危险开关：true 会顶掉整条系统提示，默认绝不打开
      text: DEFAULT_MAIN_PROMPT,
      ...(isObject(source.mainSection) ? source.mainSection : {}),
    },
    workerSection: {
      // 与 global 调度员段同名 ⇒ 执行者遮蔽它，不会误以为自己是调度员。
      name: MAIN_SECTION_NAME,
      order: DEFAULT_WORKER_ORDER,
      interpolate: false,
      complete: false,
      text: DEFAULT_WORKER_PROMPT,
      ...(isObject(source.workerSection) ? source.workerSection : {}),
    },
    mainTools: asArray(source.mainTools),
    workerTools: asArray(source.workerTools),
    // 早期版本 A①③：执行者会话被装饰（派发/续会话/唤醒补装）时上报
    // `{sessionId, ticketId, cwd, reason}`，宿主据此幂等登记别名（实际 sessionId ↔ 基名 worker-<票号>）
    // 并落审计事件。未注入 ⇒ 行为不变（fail-soft）。
    onWorkerAlias: typeof source.onWorkerAlias === 'function' ? source.onWorkerAlias : undefined,
    workerAllow: asArray(source.workerAllow ?? WORK_TOOL_ALLOW),
    workerExtraAllow: asArray(source.workerExtraAllow ?? []),
    // 早期版本 R2 B1：执行者面条件注册长命令托管工具的能力注入
    // （contextRefs：单一来源 host/longrun.js；index.js 传 sessionFaceCore.longrunHost=同一 handleLongrunHost）。
    // 未注入/非函数 ⇒ 不注册（fail-soft 不抛），与 core.longrunHost 条件一致。
    workerLongrunHost: typeof source.workerLongrunHost === 'function' ? source.workerLongrunHost : undefined,
    workerPreset: typeof source.workerPreset === 'string' ? source.workerPreset : 'superagent-worker',
    workerPermissionPreset: source.workerPermissionPreset === undefined ? 'workspace-write' : source.workerPermissionPreset,
    reportIntervalMs: Number.isFinite(source.reportIntervalMs) ? source.reportIntervalMs : 0,
    rescanOnInstall: source.rescanOnInstall !== false,
    // A11（T-20261202-443）：安装后补装 live 会话的**有界重试节拍**（ms；递增、末次后停止）。
    // 背景：install 时的 `agents.list()` 可能早于宿主注册表/服务就绪（返回空/抛错），旧实现只跑一次
    // 且失败静默 ⇒ 既有 live root/lead 会话再也等不到装饰（X1 §Q2b/Q4b 实测）。
    // 缺省 [0,250,1000,3000]；仅 `rescanOnInstall !== false` 时生效；测试可注入更短节拍。
    adoptRetryDelaysMs: normalizeAdoptDelays(source.adoptRetryDelaysMs),
    // A11：每次补装尝试的结果上报（index.js 接成 trace；不注入 ⇒ 无副作用）。
    onAdopt: typeof source.onAdopt === 'function' ? source.onAdopt : undefined,
    isTicketLive: typeof source.isTicketLive === 'function' ? source.isTicketLive : undefined,
    workerGuard: typeof source.workerGuard === 'function' ? source.workerGuard : undefined,
    mainGuard: typeof source.mainGuard === 'function' ? source.mainGuard : undefined,
    // 早期 用户要求：插件只作用于 fwsuperagent 会话。mainGate(agent) 返回 false 时
    // 主会话不做任何装饰（无提示词/工具/guard/档案注入），保持 DSH 原生状态。
    // 早期版本：mainGate 只在分类 gate 判为 'main' 时兜底调用；
    // teammate（'manager'）与普通 delegated 子会话（'skip'）不再走 mainGate。
    mainGate: typeof source.mainGate === 'function' ? source.mainGate : undefined,
    // C4（T-20261204-588）：总管面/main 面的**捕获绑定**可选注入（`(agent) => ({ticketId, chain, chainId})`）。
    // 缺省不注入 ⇒ 票号空 ⇒ 捕获只 trace、不落盘（⛔ 拿会话名当票号）。⛔ 新 settings 键、⛔ 新账本键。
    captureBinding: typeof source.captureBinding === 'function' ? source.captureBinding : undefined,
    onMainDecorated: typeof source.onMainDecorated === 'function' ? source.onMainDecorated : undefined,
    // 早期版本：总管会话面 hook（index.js 里装 installManagerFace）。
    // 与 onMainDecorated 一样收 (agent, view, addDisposer)，但**不跑 mainGate、不注入档案**。
    onManagerDecorated: typeof source.onManagerDecorated === 'function' ? source.onManagerDecorated : undefined,
    // 早期版本：总管面归属判定（teammate 用）。
    // 未提供 ⇒ installDecoration 内部用 teams.managerFaceAttribution + opts.mainGate 组默认判定；
    // 直接调用 sessionKindOf 且未注入 attribution ⇒ teammate 一律 skip（fail-soft，宁可不挂）。
    managerFaceAttribution: typeof source.managerFaceAttribution === 'function' ? source.managerFaceAttribution : undefined,
    // 早期版本：归属不满足时上报（index.js 接成 trace `manager-face-skip <id> code=<code>`）；
    // 未提供 ⇒ installDecoration 记一条 info 日志（默认口径）。
    onManagerSkip: typeof source.onManagerSkip === 'function' ? source.onManagerSkip : undefined,
    // 早期版本：归属**命中**时上报来源（index.js 接成 trace
    // `manager-face-source <id> via=state|tree|env`，便于真机审计）；未提供 ⇒ info 日志。
    onManagerSource: typeof source.onManagerSource === 'function' ? source.onManagerSource : undefined,
    onWorkerDecorated: typeof source.onWorkerDecorated === 'function' ? source.onWorkerDecorated : undefined,
    // 早期版本：worker 面项目公告提供者（返回 {block, meta} 才追加；
    // index.js 侧已按 settings.workspaceAnnouncementWorkers 过滤，默认不注入）。
    workerAnnouncement: typeof source.workerAnnouncement === 'function' ? source.workerAnnouncement : undefined,
  }
}

// ---------------------------------------------------------------------------
// 工具面：可限制名字解析 + restrict / guard
// ---------------------------------------------------------------------------

/**
 * 从候选工具名里挑出 DSH 当前允许被 restrict 命名的那些。
 *
 * 0.2.2 的 `tools.restrict` 会拿 `view(scope).restrictableNames` 校验，未知名字整批抛错
 * （asar: dsh-tools/lib/index.js:464-466），所以必须先过滤。
 * 优先用 `tools.view(agent)`；不可用时退回 `tools.get(name, agent)`；两者都不可用则返回空
 * （宁可不下发 restrict，也不要抛错或在执行者上留下不完整白名单）。
 *
 * 早期版本 R4 G8：实现单源到 `host/tool-deny.js#resolveRestrictableNames`（与 session-face deny 共用）。
 */
function resolveRestrictableNames(agent, candidates) {
  return resolveRestrictableNamesShared({ agentCtx: agent?.ctx, agent, candidates })
}

/**
 * 注册执行者的工具白名单。来源：sessions.ts:289-297（workOnly）——把"已知工具"过滤后 restrict；
 * 不同点：0.2.2 下我们把 agent 本身传给 view（agent 是 scope key），并用 restrictableNames 过滤。
 *
 * @param {object} binding
 * @param {object} options normalizeOptions 产物
 * @param {{error:Function}} record
 * @param {string[]} [conditionalAllow] 条件注册成功的插件工具名（早期版本 R2 B1：longrun；仅在**实际注册成功**时
 * 由调用方传入 ⇒ 未装配/注册失败时白名单不含，fail-closed）。
 */
function installWorkerRestriction(binding, options, record, conditionalAllow = []) {
  const agent = binding.agent
  const tools = agent?.ctx?.tools
  if (!tools || typeof tools.restrict !== 'function') {
    record.error('restrict', new Error('agent.ctx.tools.restrict unavailable'))
    return
  }
  const conditional = asArray(conditionalAllow).filter((name) => typeof name === 'string' && name !== '')
  const candidates = [...options.workerAllow, ...options.workerExtraAllow]
  const allowable = resolveRestrictableNames(agent, candidates)
  const missing = candidates.filter(name => !allowable.includes(name))
  if (missing.length) binding.skipped.push(`restrict-not-known: ${missing.join(',')}`)
  // 早期版本 R2 B1：条件注册的插件工具（longrun）与 report/ask 同属**本 scope 自有注册**。
  // 宿主 `view()` 口径（ASAR 已核实 dsh-tools：`view(scope)` 把 `own.tools` 只并入 knownNames/visible，
  // **不并入 restrictableNames**；注释原文 "the viewing scope's own registrations remain exempt"）⇒
  // 自有注册不受 `restrict({allow})` 收窄，所以**不需要**也**不能**硬塞进 allow（塞进去会让宿主整批抛 unknown）。
  // 这里只在"宿主确实把它列为可 restrict"（分层未来变化/测试替身）时才并入 allow，且**不把"不可 restrict"记成
  // missing 噪音**——否则每个执行者会话都会多一条假 `restrict-not-known: superagent_longrun_host`。
  const conditionalAllowable = resolveRestrictableNames(agent, conditional)
  const allowList = [...allowable]
  for (const name of conditionalAllowable) {
    if (!allowList.includes(name)) allowList.push(name)
  }
  if (allowList.length === 0) {
    binding.skipped.push('restrict-no-known-tools')
    return
  }
  try {
    binding.disposers.push(tools.restrict({ allow: allowList }))
    binding.restricted = true
  } catch (error) {
    record.error('restrict', error)
  }
}

/**
 * S07 写锁 check 的**生产接线点**（判据/文案全在 `host/write-lock-guard.js`，这里只注入 binding 事实）。
 *
 * - `workspaceOf`：`agentWorkspaceRootOf(agent)`（header 候选，leaf 同步；读不到 ⇒ guard 放行 + trace，
 *   ⛔ 用 `process.cwd()` 猜）；
 * - `ticketId`：**现取** `binding.ticketId`（装饰可能先于票号落定；空票号 ⇒ guard 跳过 + trace，⛔ 回退会话名）；
 * - `trace`：`traceAt(工作区, …)`（工作区读不到 ⇒ trace 自身静默，⛔ 影响门禁）。
 *
 * C3 写时捕获的**链对象**来源（两段）：
 * ① **装饰期**异步读一次账本（`readState` 只读 + 缓存路径；fire-and-forget，⛔ 阻塞装饰）；
 * ② guard 现取时若链仍未就绪 ⇒ **同步**读一次（`readFileSync`，缓存；同一工作区 200ms 内不重复读；
 *    读失败 `null` 走 `RING_CACHE_RETRY_MS` 退避）——宿主 `checkGuards` 是**同步**调用
 *    （asar `ToolsService.checkGuards`：`const denial = guard(exec)`，⛔ await），所以 capture 不能 await 账本；
 * 读不到/无链/票无 `chainId` ⇒ 捕获回落「票单元」`ticket:<票号>`（⛔ 猜环号；`list` 按单元种类标签区分）。
 */
function createWorkerWriteLockCheck(binding) {
  const agent = binding.agent
  let workspace = ''
  try { workspace = agentWorkspaceRootOf(agent) } catch { workspace = '' }
  // 链对象缓存：{ ticketId, chain, at(ms), pending }
  let chainCache = { ticketId: '', chain: null, at: 0, pending: false }
  let chainCacheWs = ''
  const ticketIdOf = () => {
    try {
      return typeof binding.ticketId === 'string' ? binding.ticketId.trim() : ''
    } catch {
      return ''
    }
  }
  const workspaceNow = () => {
    try { return agentWorkspaceRootOf(agent) } catch { return '' }
  }
  /** 从账本快照取链（票 → chainId → chains[chainId]；任一缺失 ⇒ null）。 */
  const chainFromState = (state, ticket) => {
    const chainId = typeof state?.tickets?.[ticket]?.chainId === 'string' ? state.tickets[ticket].chainId : ''
    return chainId !== '' && isObject(state?.chains?.[chainId]) ? state.chains[chainId] : null
  }
  /**
   * 同步读账本取链（`state.json` 直读；⛔ 写、⛔ 缓存污染）。
   * ⭐ 用 `readState` 的**归一化**再做一遍：`storage.readState` 是异步（`checkGuards` 同步、不能 await），
   * 而裸 `JSON.parse` 的形状可能与它不同（`S06` 读缓存只读契约：⛔ 原地改），故裸解析失败或取不到链时，
   * 由 `queueMicrotask` 里用 `readState` 的结果补一次（守卫下一次调用即命中缓存）。
   */
  const chainFromStateJson = (ws, ticket) => {
    try {
      const raw = readFileSyncForRevertChain(joinPath(ws, SUPERAGENT_DIR, 'state.json'), 'utf8')
      return chainFromState(JSON.parse(String(raw).replace(/^\uFEFF/, '')), ticket)
    } catch {
      return null
    }
  }
  /** ① 装饰期预读（异步；只读缓存路径）。 */
  const prefetchChain = () => {
    const ticket = ticketIdOf()
    const ws = workspaceNow()
    if (ticket === '' || ws === '' || chainCache.pending === true) return
    chainCache = { ...chainCache, pending: true }
    // 连续 miss 时也按 `RING_CACHE_RETRY_MS` 退避（⛔ 每次写都发一次异步读）
    if (Date.now() - chainCache.at < RING_CACHE_RETRY_MS && chainCache.ticketId === ticket && chainCacheWs === ws) {
      chainCache = { ...chainCache, pending: false }
      return
    }
    const at = Date.now()
    try {
      Promise.resolve(readStateForRevertBinding(ws))
        .then((state) => { chainCache = { ticketId: ticket, chain: chainFromState(state, ticket), at, pending: false }; chainCacheWs = ws })
        .catch(() => { chainCache = { ticketId: ticket, chain: null, at, pending: false }; chainCacheWs = ws })
    } catch {
      chainCache = { ...chainCache, pending: false }
    }
  }
  /** ② guard 现取（同步；缓存未命中 ⇒ 同步读一次账本文件）。 */
  const chainOf = () => {
    const ticket = ticketIdOf()
    const ws = workspaceNow()
    if (ticket === '' || ws === '') return null
    if (chainCache.ticketId === ticket && chainCacheWs === ws && chainCache.pending !== true) {
      if (chainCache.chain !== null && isObject(chainCache.chain)) return chainCache.chain
      if (Date.now() - chainCache.at < RING_CACHE_RETRY_MS) return null
    }
    const chain = chainFromStateJson(ws, ticket)
    chainCache = { ticketId: ticket, chain, at: Date.now(), pending: false }
    chainCacheWs = ws
    if (!isObject(chain)) {
      // 裸解析取不到 ⇒ 用归一化的 `readState` 再补一次（异步；下一次守卫调用即命中缓存）
      prefetchChain()
      return null
    }
    return chain
  }
  // 绑定在捕获触发时才读 `binding.ticketId`（`createWriteLockGuardCheck` 的参数只是**值**、没有 getter；
  // 装饰先于票号落定的场景下，构造期读到的是空 ⇒ ⛔ 用构造期值当票号）。
  const revertingBindingOf = () => ({
    workspace: workspaceNow(),
    ticketId: ticketIdOf(),
    chain: chainOf(),
    chainId: '',
    sessionId: typeof binding.sessionId === 'string' ? binding.sessionId : '',
  })
  prefetchChain()
  return createWriteLockGuardCheck({
    ticketId: () => binding.ticketId,
    chainId: '',
    agent,
    workspaceOf: agentWorkspaceRootOf,
    trace: (line) => traceAt(workspace, line),
    // C3 捕获绑定：工作区/票号与写锁**同一解析**（⛔ 两套），链对象现取（缺省 null ⇒ 票单元）；**恒有值** ⇒
    //   捕获触发面 = 回退面 `isRevertTarget`（后缀无关），与写锁目标面 `isLockTarget` **解耦**（打回第 1 次 · 阻断 1）。
    revertBinding: () => revertingBindingOf(),
  })
}

/**
 * 门禁骨架（M2 填内容）。来源：sessions.ts:293-296（Ticket 结束后拒绝工具调用）。
 * 组合顺序：Ticket 存活性（由调用方 isTicketLive 提供）→ 调用方 workerGuard/mainGuard。
 * 这里只搭骨架：没有回调时不注册 guard（M0 不做硬拦截），注册也永远不抛。
 */
function buildGuard(binding, options, kind) {
  const checks = []
  // 早期版本 R2：执行者面**恒定**安装后台禁令（参数级 run_in_background:true 拒）。
  // 这是本批修的关键缺口：旧 buildGuard 只有在调用方传 isTicketLive/workerGuard 时才注册 guard，
  // 生产接线两者都没传 ⇒ worker 面 guarded:false、禁令无处生效。现在 worker 面至少这一条常装；
  // 秘书/总管面（kind !== 'worker'）不装 ⇒ 后台能力不受影响（⛔ 不改 manager/lead 面后台权限）。
  if (kind === 'worker') checks.push(WORKER_BACKGROUND_BAN_GUARD)
  // S07 写锁自动 acquire（紧接上一条、**不改上一条**）：`write`/`edit` 写产品文件前同步取锁，
  // 真冲突（别人新鲜持锁）才返回拒绝文案；无票号/无工作区/非产品文件/锁异常 ⇒ 放行（fail-open，
  // ⛔ 卡死正常开发）。票号用**现取函数**（`binding.ticketId` 可能晚于装饰落定；⛔ 回退会话名）。
  if (kind === 'worker') checks.push(createWorkerWriteLockCheck(binding))
  // C4（T-20261204-588）：**main 面（秘书/lead 的装饰路径）写前捕获**——§3.0 ④「覆盖含总管与秘书」，
  // B3 H-03 ① 实读：main 面「已装 guard，但写锁 check 未入列」，捕获同样**无落点** ⇒ 这里补装。
  // 与总管面**同一**工厂/同一判据（`createRevertCaptureCheck` → `captureRevertPreSync` → `isRevertTarget`）；
  // ⛔ 新增第二条 tools.guard（并入同一 checks 数组：main 面 `installGuard` 只在有 checks 时才装，
  // 本行让它从「无 checks」变为「有 1 条 checks」——这正是补装，计数变化如实记录在报告里）；
  // ⛔ 取写锁（同总管面：写锁 owner 只对执行者票有语义）；只捕获、永不拒绝（唯一返回值 undefined）。
  if (kind === 'main') {
    const mainAgent = binding.agent
    const mainCapture = createRevertCaptureCheck({
      binding: () => {
        let workspace = ''
        try { workspace = agentWorkspaceRootOf(mainAgent) } catch { workspace = '' }
        let extra
        try { extra = typeof options.captureBinding === 'function' ? options.captureBinding(mainAgent) : undefined } catch { extra = undefined }
        return { workspace, ...(isObject(extra) ? extra : {}) }
      },
      faceLabel: `main@${binding.sessionId}`,
      trace: line => traceAt(agentWorkspaceRootOf(mainAgent), line),
    })
    binding.disposers.push(mainCapture.dispose)
    checks.push(mainCapture.guard)
  }
  if (kind === 'worker' && typeof options.isTicketLive === 'function') {
    checks.push(() => {
      let live = true
      try { live = options.isTicketLive(binding.ticketId, binding.agent) } catch { live = true }
      return live === false
        ? 'fw supreagent: ticket ended (or is not live); new work needs a new authorized ticket'
        : undefined
    })
  }
  const custom = kind === 'worker' ? options.workerGuard : options.mainGuard
  if (typeof custom === 'function') {
    checks.push(execution => {
      try { return custom(execution, binding) || undefined } catch { return undefined }
    })
  }
  if (checks.length === 0) return undefined
  return execution => {
    for (const check of checks) {
      const reason = check(execution)
      if (reason) return reason
    }
    return undefined
  }
}

function installGuard(binding, options, kind, record) {
  const guard = buildGuard(binding, options, kind)
  if (!guard) return
  const tools = binding.agent?.ctx?.tools
  if (!tools || typeof tools.guard !== 'function') {
    record.error('guard', new Error('agent.ctx.tools.guard unavailable'))
    return
  }
  try {
    binding.disposers.push(tools.guard(guard))
    binding.guarded = true
  } catch (error) {
    record.error('guard', error)
  }
}

// ---------------------------------------------------------------------------
// 装饰主体
// ---------------------------------------------------------------------------

/** 校验一个"像 agent"的对象：至少要有 id 和 agent.ctx，否则不装饰。 */
function agentLike(agent) {
  return isObject(agent) && typeof agent.id === 'string' && isObject(agent.ctx)
}

/**
 * 这个会话是不是"被委派的子会话"（delegated subagent）？
 *
 * 依据 DSH 会话 header（`agent.session.header`，R1 已核实字段存在）：`parentSession` /
 * `origin:'subagent'` / `delegationDepth>0` 任一命中即视为子会话；执行者前缀另行判定。
 * 用于分类 gate 的**兜底**：Team 服务解析不出身份时，只有子会话才跳过装饰，顶层会话回落
 * mainGate（避免"团队服务/身份一时读不到 ⇒ 秘书面消失"这种灾难性误判）。
 *
 * @param {object} agent
 * @returns {boolean}
 */
function delegatedSubagentOf(agent) {
  try {
    const header = agent?.session?.header
    if (isObject(header)) {
      if (typeof header.parentSession === 'string' && header.parentSession !== '') return true
      if (header.origin === 'subagent') return true
      if (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0) return true
    }
    const id = sessionIdOf(agent)
    return typeof id === 'string' && id.startsWith(WORKER_SESSION_PREFIX)
  } catch {
    return false
  }
}

/**
 * 早期版本：总管面归属不满足时的上报（永不抛）。
 *
 * `deps.onManagerSkip` 缺失就静默——`sessionKindOf` 是纯判定函数，不依赖日志；日志/trace 由
 * `installDecoration` 的默认实现补齐（见 installDecoration 的 reportManagerSkip）。
 *
 * @param {object} deps sessionKindOf 的 deps（可能没有钩子）
 * @param {string|undefined} sessionId
 * @param {object|undefined} attribution `{ok, code, reason, supervisorSessionId?}`
 * @returns {{sessionId?: string, code: string, reason?: string, supervisorSessionId?: string}}
 */
function notifyManagerSkip(deps, sessionId, attribution) {
  const info = {
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    code: typeof attribution?.code === 'string' && attribution.code !== '' ? attribution.code : 'attribution-unavailable',
    ...(typeof attribution?.reason === 'string' && attribution.reason !== '' ? { reason: attribution.reason } : {}),
    ...(typeof attribution?.supervisorSessionId === 'string' && attribution.supervisorSessionId !== ''
      ? { supervisorSessionId: attribution.supervisorSessionId }
      : {}),
  }
  try {
    deps?.onManagerSkip?.(info)
  } catch { /* 上报失败不影响分类 */ }
  return info
}

/**
 * 会话分类 gate（早期版本 §2.1 · P0 核心改动）。
 *
 * ```
 * 1) isWorkerSession(agent.id) → 'worker'
 * 2) Team 成员关系 role==='teammate' → 归属判定（早期版本）通过 ? 'manager' : 'skip'
 * 3) team 服务不可用/查询抛错（旧环境） → 走 5) 的 mainGate 旧逻辑
 * 4) team 服务可用且 m?.role !== 'lead' → 'skip'（普通 subagent 子会话不得装秘书面）
 * 5) 其余：mainGate(agent)===true ? 'main' : 'skip'
 * ```
 *
 * 早期版本：teammate 只有**归属本工作区**才挂总管面——
 * 判定由 `deps.managerFaceAttribution(agent)` 提供（installDecoration 传
 * `teams.managerFaceAttribution(ctx, agent, {mainGate})`）；未注入判定 / 判定 ok!==true ⇒ 'skip'，
 * 并回调 `deps.onManagerSkip({sessionId, code, reason})`。fail-soft：不挂也不抛。
 *
 * "服务不可用"与"非成员"的区别由 `teams.membershipLookup()` 给出（`available` 字段）：
 * 服务缺失/`tryMembership` 抛错 ⇒ 回落 mainGate；正常返回 undefined ＝ 非成员 ⇒
 * **只有被委派的子会话**（header parentSession/origin/delegationDepth，见 delegatedSubagentOf）
 * 才 skip，顶层会话仍回落 mainGate（fail-soft：身份读不到不能把秘书面误删）。
 * 为什么第 4 步不会误杀秘书：DSH 的 `tryMembership(agent)` 对**顶层会话**（无 parentSession 且
 * 无 subagent descriptor）返回 `{role:'lead'}`（`dsh-experimental-agent-team/lib/index.js:873-906`
 * 已核实）⇒ 用户主会话/秘书仍是 'lead'，照常走 mainGate。只有普通 subagent 子会话（teammate
 * 以外的 delegated 会话，带 subagent descriptor）返回 undefined ⇒ 'skip'（修复 §1.3-6 误装）。
 * 服务缺失/抛错一律 fail-soft（返回 'skip' 或回落 mainGate），**永不抛**。
 *
 * 早期版本：**分类硬规则 + 新 DSH 总管判定**。
 *  - 硬规则：`header.origin==='subagent'` 或存在 `header.parentSession`（见 delegatedSubagentOf）的会话
 *    **绝不**走 `byMainGate()`（事故根因：旧 `delegated ? 'skip' : byMainGate()` 在旧 team API
 * 整体缺失时会掉进 byMainGate ⇒ teammate 被误装秘书面）。
 *  - 新 DSH（`ctx.agentTeams.tryMembership` 已移除）顺序：
 *    1) `worker-` ⇒ 'worker'；2) **总管判定**：会话 id ∈ 本工作区 state 注册表（chains/tickets 的
 *    managerSessionId）或 live 子代理树名为 `manager`/`manager-*` ⇒ 'manager'（判定由
 *    `deps.managerFaceAttribution` 注入，生产接线 = `teams.managerFaceAttribution` 双模）；
 *    3) 其余 subagent-origin 会话 ⇒ 'skip'（fail-soft，不挂面）；4) 顶层会话按 mainGate。
 *  - 旧 DSH（有 `tryMembership`）：早期版本逻辑一字节不改（旧环境/旧测试不受影响）。
 *
 * @param {object} ctx Host ctx（root；用于取 `agentTeams` / `subagents`）
 * @param {object|string} agent live agent（或 sessionId 字符串，仅对 worker/audit 前缀判定有效）
 * @param {{isWorkerSession?: Function, workerPrefix?: string, mainGate?: Function,
 *   managerFaceAttribution?: Function, onManagerSkip?: Function}} [deps]
 *   `installDecoration` 内部传入自己的 isWorkerSession（含登记表）、opts.mainGate、归属判定与
 * 归属跳过上报；测试可省略（省略归属判定 ⇒ 一律 skip，fail-soft）。
 * @returns {'worker'|'audit'|'manager'|'main'|'skip'}
 * 早期版本 R4 G8 起新增 `'audit'`：独立审核 AI 子会话（`pause-audit-*`；早期环 T attempt2 [B3] 起
 * 含 `scope-audit-*`）——只装只读 deny 面。
 */
export function sessionKindOf(ctx, agent, deps = {}) {
  try {
    const id = sessionIdOf(agent)
    const isWorker = typeof deps?.isWorkerSession === 'function'
      ? deps.isWorkerSession
      : (value) => {
        const sessionId = sessionIdOf(value)
        const prefix = typeof deps?.workerPrefix === 'string' && deps.workerPrefix !== '' ? deps.workerPrefix : WORKER_SESSION_PREFIX
        return typeof sessionId === 'string' && sessionId.startsWith(prefix)
      }
    if (isWorker(id)) return 'worker'
    // 早期版本 R4 G8：独立审核 AI 子会话（`pause-audit-*` /
    // 早期环 T attempt2 [B3] 起含 `scope-audit-*`）不装秘书/总管/执行者任一面，只装**代码级只读
    // deny 面**（见 decorateAuditSession）。先于 Team/归属/mainGate 判定：审核子会话是 delegated
    // subagent，旧分类会落到 'skip'（无面）。
    if (isAuditSessionId(id)) return 'audit'

    /** 4) 旧逻辑：mainGate 决定 main/skip（顶层会话；委派子会话绝不走这里）。 */
    const byMainGate = () => {
      const mainGate = typeof deps?.mainGate === 'function' ? deps.mainGate : undefined
      if (mainGate === undefined) return 'skip'
      try {
        return mainGate(agent) === true ? 'main' : 'skip'
      } catch (error) {
        // 与旧 decorateMainSession 一致：mainGate 抛错只记录、不打断宿主事件派发。
        try { deps?.onError?.('mainGate', error) } catch { /* 记录失败不影响分类 */ }
        return 'skip'
      }
    }

    /** 早期版本 ·  + 早期版本：归属判定（fail-soft；未注入/抛错/非对象 ⇒ ok:false）。 */
    const attributeOf = () => {
      const attribute = typeof deps?.managerFaceAttribution === 'function' ? deps.managerFaceAttribution : undefined
      if (attribute === undefined) {
        return { ok: false, code: 'attribution-unavailable', reason: '未注入归属判定（fail-soft：不挂总管面）' }
      }
      try {
        const raw = attribute(agent)
        return isObject(raw) ? raw : { ok: false, code: 'attribution-invalid', reason: '归属判定返回非对象' }
      } catch (error) {
        return { ok: false, code: 'attribution-failed', reason: errorText(error) }
      }
    }

    /** 早期版本 · 硬规则：被委派的子会话——永不走 mainGate（不得误装秘书面）。 */
    const delegated = delegatedSubagentOf(agent)

    let lookup
    try {
      lookup = teams.membershipLookup(ctx, agent)
    } catch {
      lookup = { available: false, code: 'membership-failed' }
    }

    // ---- 1) 旧 DSH（Team membership 可用）：早期版本逻辑保持 ----
    if (lookup?.available === true) {
      if (lookup.membership?.role === 'teammate') {
        // 早期版本：teammate 不必然是总管——只有归属
        // 本工作区（cwd 相同 + 有 .superagent/state.json）且 supervisor 是本插件主会话才挂。
        // 判定缺失/不满足/抛错 ⇒ 'skip' + 上报（fail-soft：宁可不挂，也不跨工作区误挂）。
        const attribution = attributeOf()
        if (attribution?.ok === true) return 'manager'
        notifyManagerSkip(deps, id, attribution)
        return 'skip'
      }
      if (lookup.membership?.role === 'lead') return byMainGate()
      // 团队服务正常但解析不出身份：只有**被委派的子会话**才跳过（普通 subagent 不得装秘书面）；
      // 顶层会话回落 mainGate（防止身份一时读不到就把秘书面误删）。
      return delegated ? 'skip' : byMainGate()
    }

    // ---- 2) 新 DSH（0.2.2+，membership API 已移除）----
    if (!delegated) return byMainGate()
    // 其余 subagent-origin 会话：先试总管判定（state 注册表 / live 树名），否则 skip（不挂面）。
    const attribution = attributeOf()
    if (attribution?.ok === true) return 'manager'
    notifyManagerSkip(deps, id, attribution)
    return 'skip'
  } catch {
    return 'skip'
  }
}

/**
 * 早期版本 [B]：激活补装的时间窗节流器（纯逻辑，可单测）。
 *
 * 旧口径：activationAttempts 仅成功清空、累计 3 次失败后**本进程内永久放弃**。
 * 新口径：10 分钟窗口内最多 3 次失败；窗口过期自动重置（重启后首轮=新窗口，前 3 次失败只降频不封死）；
 * 补装成功 ⇒ 立即清空计数。trace 用 `snapshot(id)` 显示当前窗口计数。
 *
 * @param {{limit?:number, windowMs?:number, now?:() => number}} [options]
 * @returns {{shouldAttempt:(id:string)=>{allowed:boolean,count:number,limit:number,windowStart:number|null,resetInMs:number},
 *   recordFailure:(id:string)=>object, recordSuccess:(id:string)=>void, snapshot:(id:string)=>object,
 *   snapshotAll:()=>object, reset:()=>void}}
 */
export function createActivationWindow(options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 3
  const windowMs = Number.isFinite(options.windowMs) && options.windowMs > 0 ? options.windowMs : 10 * 60 * 1000
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  /** @type {Map<string,{count:number, windowStart:number, total:number, lastAt:number}>} */
  const windows = new Map()
  const fresh = (at) => ({ count: 0, windowStart: at, total: 0, lastAt: at })
  const activeWindow = (id) => {
    const at = now()
    const existing = windows.get(id)
    if (existing !== undefined && at - existing.windowStart >= windowMs) {
      const next = { ...fresh(at), total: existing.total }
      windows.set(id, next)
      return next
    }
    if (existing === undefined) {
      const next = fresh(at)
      windows.set(id, next)
      return next
    }
    return existing
  }
  function shouldAttempt(id) {
    const key = String(id ?? '')
    const win = activeWindow(key)
    const resetInMs = Math.max(0, win.windowStart + windowMs - now())
    return { allowed: win.count < limit, count: win.count, limit, windowStart: win.windowStart, resetInMs }
  }
  function recordFailure(id) {
    const key = String(id ?? '')
    const win = activeWindow(key)
    win.count += 1
    win.total += 1
    win.lastAt = now()
    windows.set(key, win)
    return { count: win.count, limit, windowStart: win.windowStart, resetInMs: Math.max(0, win.windowStart + windowMs - now()), total: win.total }
  }
  function recordSuccess(id) {
    windows.delete(String(id ?? ''))
  }
  function snapshot(id) {
    const key = String(id ?? '')
    const win = windows.get(key)
    if (win === undefined) return { count: 0, limit, windowStart: null, total: 0 }
    return { count: win.count, limit, windowStart: win.windowStart, total: win.total, resetInMs: Math.max(0, win.windowStart + windowMs - now()) }
  }
  function snapshotAll() {
    const out = {}
    for (const [id, win] of windows) out[id] = { count: win.count, limit, windowStart: win.windowStart, total: win.total }
    return out
  }
  function reset() {
    windows.clear()
  }
  return { shouldAttempt, recordFailure, recordSuccess, snapshot, snapshotAll, reset }
}

/**
 * 安装装饰器。同步返回 API 对象（适配层异步加载，不阻塞安装）；所有内部失败只记录不抛。
 *
 * @param {object} ctx Cordis 宿主上下文（插件 apply 收到的那个）
 * @param {object} [options] 见 normalizeOptions()
 * @returns {{
 *   decorateMainSession: (agent: object) => object,
 *   decorateWorkerSession: (agent: object, ticketId?: string) => object,
 *   decorateAgent: (agent: object) => object,
 *   redecorateOnActivation: (agentOrId: object|string) => object,
 *   isWorkerSession: (sessionId: string | object) => boolean,
 *   ticketOf: (sessionId: string | object) => string | undefined,
 *   release: (sessionId: string | object) => boolean,
 *   releaseAll: () => void,
 *   rescan: () => Promise<{scanned: number, decorated: number}>,
 *   snapshot: () => object,
 *   createWorkerSession: (request: object) => Promise<object>,
 *   adapterReady: Promise<object>,
 *   getAdapter: () => object | undefined,
 *   dispose: () => void,
 *   options: object,
 * }}
 */
export function installDecoration(ctx, options = {}) {
  const opts = normalizeOptions(options)
  const log = makeLogger(ctx, options)
  const state = {
    bindings: new Map(), // sessionId -> binding
    workerSessionIds: new Set(),
    workerTickets: new Map(), // sessionId -> ticketId
    errors: [],
    // 早期版本：最近的总管面归属跳过记录（snapshot() 可读；只留最近 20 条）。
    managerSkips: [],
    // 早期版本：最近的总管面归属命中来源记录（via=state|tree|env； 真机审计用；只留最近 20 条）。
    managerSources: [],
    // 早期版本：激活补装的尝试计数（sessionId -> 已失败/跳过次数；补装成功后清空）与跳过记录。
    activationAttempts: new Map(),
    activationSkips: [],
    listenerDisposers: [],
    disposed: false,
    adapter: undefined,
    adapterResult: undefined,
    // A11（T-20261202-443）：安装后补装（adoptLiveSessions）的有界重试状态。
    //  - adoptTimers：下一次未触发的 setTimeout 句柄（dispose 时统一清）；
    //  - adoptAttempts：已触发的尝试次数（诊断/trace）；
    //  - adoptStopped：枚举已生效（scanned>0）或已放弃 ⇒ 后续节拍不再跑。
    adoptTimers: [],
    adoptAttempts: 0,
    adoptStopped: false,
    // 激活事件取不到 live agent 时的按需补装节流（ms 时间戳；⛔ 事件风暴下不重扫）。
    lastOnDemandAdoptMs: 0,
  }

  /** 早期版本：归属跳过记录最多保留条数（防止长期运行无限增长）。 */
  const MANAGER_SKIP_LIMIT = 20

  /** 早期版本：同一会话的激活补装尝试上限（仅失败/跳过计数；避免日志风暴）。 */
  const ACTIVATION_ATTEMPT_LIMIT = 3
  /** 早期版本 [B]：失败计数改为时间窗（10 分钟），过期重置；成功立即清空。 */
  const ACTIVATION_ATTEMPT_WINDOW_MS = 10 * 60 * 1000
  const activationWindow = createActivationWindow({ limit: ACTIVATION_ATTEMPT_LIMIT, windowMs: ACTIVATION_ATTEMPT_WINDOW_MS })
  /** A11（T-20261202-443）：激活事件取不到 live agent 时，按需全量补装的最小间隔（防事件风暴重扫）。 */
  const ON_DEMAND_ADOPT_MIN_INTERVAL_MS = 5 * 1000
  /** 早期版本：激活补装跳过记录最多保留条数。 */
  const ACTIVATION_SKIP_LIMIT = 20

  /** 记录失败：全局 + 所属 binding（如果有）。永不抛。 */
  const recordFor = binding => ({
    error(where, error) {
      const entry = { at: new Date().toISOString(), where, message: errorText(error) }
      state.errors.push(entry)
      if (binding) binding.errors.push(entry)
      log('warn', `${where}: ${entry.message}`)
    },
  })
  const record = recordFor(undefined)

  /**
   * 早期版本：总管面归属跳过上报（installDecoration 默认实现）。
   *
   * - 先落 `state.managerSkips`（snapshot() 可读，最近 20 条）；
   * - 有 `opts.onManagerSkip` ⇒ 调它（index.js 接成 trace `manager-face-skip <id> code=<code>`）；
   * - 没有 ⇒ 记一条 info 日志（默认口径：`opts.onManagerSkip ?? log('info', ...)`）。
   * 永不抛：上报/记录失败都不打断宿主事件派发。
   */
  function reportManagerSkip(info) {
    const entry = {
      at: new Date().toISOString(),
      ...(typeof info?.sessionId === 'string' ? { sessionId: info.sessionId } : {}),
      code: typeof info?.code === 'string' && info.code !== '' ? info.code : 'unknown',
      ...(typeof info?.reason === 'string' && info.reason !== '' ? { reason: info.reason } : {}),
      ...(typeof info?.supervisorSessionId === 'string' && info.supervisorSessionId !== ''
        ? { supervisorSessionId: info.supervisorSessionId }
        : {}),
    }
    try {
      state.managerSkips.push(entry)
      if (state.managerSkips.length > MANAGER_SKIP_LIMIT) {
        state.managerSkips.splice(0, state.managerSkips.length - MANAGER_SKIP_LIMIT)
      }
    } catch { /* 记录失败不影响上报 */ }
    if (typeof opts.onManagerSkip === 'function') {
      try {
        opts.onManagerSkip(entry)
      } catch (error) {
        record.error('onManagerSkip', error)
      }
      return
    }
    log('info', `manager-face-skip ${entry.sessionId ?? '?'} code=${entry.code}`)
  }

  /**
   * 早期版本：激活补装跳过上报（installDecoration 默认实现）。
   *
   * 与的 `reportManagerSkip` 分开落账：`manager-face-skip` 的语义是"本应挂总管面但归属不满足"
   * （真机复核按这一行判定），**不能**把"普通 subagent/main/worker 不需要总管面"也写进去，
   * 否则会污染 trace 口径。所以这里只落 `state.activationSkips`（snapshot() 可读，最近 20 条）
   * + 一条 info 日志；teammate 归属不满足的 code 仍由 `sessionKindOf` → `onManagerSkip` 记录。
   * 永不抛：记录失败不影响补装，也不打断宿主事件派发。
   */
  function reportActivationSkip(info) {
    const entry = {
      at: new Date().toISOString(),
      ...(typeof info?.sessionId === 'string' ? { sessionId: info.sessionId } : {}),
      code: typeof info?.code === 'string' && info.code !== '' ? info.code : 'unknown',
      ...(typeof info?.reason === 'string' && info.reason !== '' ? { reason: info.reason } : {}),
    }
    try {
      state.activationSkips.push(entry)
      if (state.activationSkips.length > ACTIVATION_SKIP_LIMIT) {
        state.activationSkips.splice(0, state.activationSkips.length - ACTIVATION_SKIP_LIMIT)
      }
    } catch { /* 记录失败不影响补装 */ }
    log('info', `activation-skip ${entry.sessionId ?? '?'} code=${entry.code}`)
  }

  /**
   * 早期版本：归属**命中**来源上报（index.js 接成
   * `manager-face-source <id> via=state|tree|env`， 真机审计按这一行判定走哪条路）。
   * 先落 `state.managerSources`（snapshot() 可读，最近 20 条）；有 `opts.onManagerSource` 就调它，
   * 否则记 info。永不抛。
   */
  function reportManagerSource(info) {
    const entry = {
      at: new Date().toISOString(),
      ...(typeof info?.sessionId === 'string' ? { sessionId: info.sessionId } : {}),
      via: typeof info?.via === 'string' && info.via !== '' ? info.via : 'unknown',
      ...(typeof info?.name === 'string' && info.name !== '' ? { name: info.name } : {}),
      // 早期版本 Ring1 [B]：把会话 cwd（所属工作区）带出去 —— index.js 的 recordManagerFromAttribution
      // 按「agent 自己 cwd 所属 workspace」写 state.managers（不再用全局解析工作区）。
      ...(typeof info?.cwd === 'string' && info.cwd !== '' ? { cwd: info.cwd } : {}),
    }
    try {
      state.managerSources.push(entry)
      if (state.managerSources.length > MANAGER_SKIP_LIMIT) {
        state.managerSources.splice(0, state.managerSources.length - MANAGER_SKIP_LIMIT)
      }
    } catch { /* 记录失败不影响上报 */ }
    if (typeof opts.onManagerSource === 'function') {
      try {
        opts.onManagerSource(entry)
      } catch (error) {
        record.error('onManagerSource', error)
      }
      return
    }
    log('info', `manager-face-source ${entry.sessionId ?? '?'} via=${entry.via}${entry.cwd ? ` cwd=${entry.cwd}` : ''}`)
  }

  /**
   * 早期版本：总管面归属判定入口（供分类 gate 调用；本模块不 import session-face，避免环）。
   *
   * - 调用方注入 `opts.managerFaceAttribution` ⇒ 直接用（测试/上层可替换）；
   * - 否则用 `teams.managerFaceAttribution(ctx, agent, { mainGate: opts.mainGate })`
   *   （mainGate 由 index.js 传入 = isSuperagentAgent，判定 supervisor 是否本插件主会话）。
   * 早期版本：新 DSH 归属结果带 `via`（state/tree/env）⇒ 命中时上报 `manager-face-source`。
   * 任何抛错都转成 `{ok:false, code:'attribution-failed'}`，**永不抛**。
   */
  function attributeManagerFace(agent) {
    const injected = opts.managerFaceAttribution
    let result
    try {
      result = typeof injected === 'function' ? injected(agent) : teams.managerFaceAttribution(ctx, agent, { mainGate: opts.mainGate })
    } catch (error) {
      return { ok: false, code: 'attribution-failed', reason: errorText(error) }
    }
    try {
      if (result?.ok === true && typeof result?.via === 'string' && result.via !== '') {
        // 早期版本 Ring1 [B]：带上会话 cwd（归属结果优先，其次 agent.header.cwd）⇒ 注册表按 agent 工作区写。
        let cwd = typeof result?.cwd === 'string' ? result.cwd : ''
        if (cwd === '') {
          try { cwd = String(agent?.session?.header?.cwd ?? '') } catch { cwd = '' }
        }
        reportManagerSource({
          sessionId: sessionIdOf(agent),
          via: result.via,
          ...(typeof result?.name === 'string' && result.name !== '' ? { name: result.name } : {}),
          ...(cwd !== '' ? { cwd } : {}),
        })
      }
    } catch { /* 上报失败不影响判定 */ }
    return result
  }

  /**
   * 安全取一个 Host 服务：冷启动时服务可能尚未注册，`ctx.get` 也可能抛错。
   * 与 rescan()/createWorkerSession() 里已有的局部实现语义相同；新增的
   * `agent-preset/selected` 钩子共用这一份（旧局部副本保持原样，不重构）。
   */
  function service(name) {
    try {
      return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    } catch {
      return undefined
    }
  }

  // 适配层：后台加载，失败也只是记录（M0 不依赖它）。
  state.adapterReady = loadAdapter().then(result => {
    state.adapterResult = result
    state.adapter = result.adapter
    if (!result.ok) record.error('adapter', result.error ?? 'adapter unavailable')
    return result
  })

  /** 取 binding，或创建新 binding；已有则原样返回。 */
  function acquire(agent, kind, ticketId) {
    const sessionId = agent?.id
    const existing = state.bindings.get(sessionId)
    if (existing) return { existing }
    const binding = {
      sessionId,
      kind,
      ticketId: kind === 'worker' ? (ticketId ?? ticketIdOfSession(sessionId) ?? '') : null,
      agent,
      disposers: [],
      toolNames: [],
      errors: [],
      skipped: [],
      restricted: false,
      guarded: false,
      decoratedAt: new Date().toISOString(),
    }
    state.bindings.set(sessionId, binding)
    if (kind === 'worker') {
      state.workerSessionIds.add(sessionId)
      if (binding.ticketId) state.workerTickets.set(sessionId, binding.ticketId)
      // 早期版本 A①③：装饰即上报别名（派发/续会话/唤醒补装路径都会到这里；幂等由宿主保证）。
      if (typeof opts.onWorkerAlias === 'function') {
        try {
          let cwd = ''
          try { cwd = String(agent?.session?.header?.cwd ?? '') } catch { cwd = '' }
          opts.onWorkerAlias({
            sessionId,
            ticketId: binding.ticketId || ticketIdOfSession(sessionId) || '',
            cwd,
            reason: 'decorated',
          })
        } catch (error) {
          try { recordFor(binding).error('onWorkerAlias', error) } catch { /* fail-soft */ }
        }
      }
    }
    return { binding }
  }

  /** 注册 systemPrompt 段（来源：sessions.ts:244-249；注意 complete 默认 false，见文件头）。 */
  function registerSection(binding, kind) {
    const local = recordFor(binding)
    const section = kind === 'main' ? opts.mainSection : opts.workerSection
    let text = typeof section.text === 'function' ? section.text : String(section.text ?? '')
    // T6/T8：执行者面注入三面共享默认块（单一来源常量；在注入点组合，基础常量行数/字节不变）。
    if (kind === 'worker') text = workerInjectionTextOf(text)
    // 早期版本：worker 面项目公告（默认不注入；提供者返回 {block} 才追加）。
    if (kind === 'worker' && typeof opts.workerAnnouncement === 'function') {
      try {
        const extra = opts.workerAnnouncement(binding.agent)
        const block = extra !== null && typeof extra === 'object' && typeof extra.block === 'string' ? extra.block : ''
        if (block !== '') {
          text = appendAnnouncement(text, extra)
          log('info', `announce injected surface=worker session=${binding.sessionId} hash=${extra.hash16 ?? '-'} path=${extra.path ?? '-'}`)
        }
      } catch (error) {
        local.error('workerAnnouncement', error)
      }
    }
    const definition = {
      name: section.name,
      order: Number.isFinite(section.order) ? section.order : (kind === 'main' ? DEFAULT_MAIN_ORDER : DEFAULT_WORKER_ORDER),
      interpolate: section.interpolate !== false,
      // 注入来源标记：systemPrompt 段由插件代码注入 ⇒ 段首补 `[代码自动注入]`（幂等，已带不叠加）。
      text: ensureInjectionMark(text, 'code'),
    }
    if (section.complete === true) definition.complete = true
    try {
      const systemPrompt = binding.agent.ctx.systemPrompt
      if (!systemPrompt || typeof systemPrompt.section !== 'function') throw new Error('agent.ctx.systemPrompt.section unavailable')
      binding.disposers.push(systemPrompt.section(definition))
      binding.section = section.name
    } catch (error) {
      local.error('systemPrompt.section', error)
    }
  }

  /** 注册工具（来源：sessions.ts:206-216；我们直接收 JSON Schema，不经过 zod）。 */
  function registerTools(binding, tools) {
    const local = recordFor(binding)
    const toolsService = binding.agent?.ctx?.tools
    if (!toolsService || typeof toolsService.register !== 'function') {
      if (tools.length) local.error('tools.register', new Error('agent.ctx.tools.register unavailable'))
      return
    }
    for (const definition of asArray(tools)) {
      if (!isObject(definition) || typeof definition.name !== 'string' || typeof definition.execute !== 'function') {
        local.error('tools.register', new Error(`invalid tool definition: ${definition?.name ?? '(anonymous)'}`))
        continue
      }
      try {
        binding.disposers.push(toolsService.register(definition))
        binding.toolNames.push(definition.name)
      } catch (error) {
        local.error(`tools.register:${definition.name}`, error)
      }
    }
  }

  /** 装饰结果（对外，不含 agent 引用，便于塞进 JSON/看板）。 */
  function publicView(binding) {
    return {
      ok: binding.errors.length === 0,
      sessionId: binding.sessionId,
      kind: binding.kind,
      ticketId: binding.ticketId || undefined,
      section: binding.section,
      tools: [...binding.toolNames],
      restricted: binding.restricted,
      guarded: binding.guarded,
      // 早期版本 R4 G8：审核会话只读 deny 报告（只对 audit 面存在；其它面保持既有字段集不变）。
      ...(binding.deny === undefined ? {} : { deny: binding.deny }),
      skipped: [...binding.skipped],
      errors: binding.errors.map(item => ({ ...item })),
      decoratedAt: binding.decoratedAt,
    }
  }

  /**
   * 收尾：调用调用方 hook 并返回纯 JSON 视图。
   *
   * `addDisposer`（新增、可选）是给 hook 的第三个参数：hook（例如 session-face）
   * 可以把"绑定在本会话上的额外注册"的撤销函数交回来。若 hook 执行期间该会话已被
   * 释放（binding 已不在表里），立即执行撤销避免泄漏；否则收进 binding.disposers，
   * 由 release()/dispose() 统一 LIFO 撤销。非函数一律忽略，旧 hook 不传即行为不变。
   */
  function finish(binding, hooks, kind, addDisposer) {
    try { hooks?.(binding.agent, publicView(binding), addDisposer) } catch (error) { recordFor(binding).error(`${kind} hook`, error) }
    return publicView(binding)
  }

  /** 装饰主会话：占位 systemPrompt 段 + M1 工具挂载点（mainTools，M0 为空）+ 可选 mainGuard。 */
  function decorateMainSession(agent) {
    try {
      if (state.disposed) return { ok: false, error: 'decoration disposed' }
      if (!agentLike(agent)) return { ok: false, error: 'not an agent (agent.id/agent.ctx missing)' }
      // 早期：只有 fwsuperagent 会话才装插件面；其它 preset 的会话保持原生。
      if (typeof opts.mainGate === 'function') {
        let allowed = false
        try { allowed = opts.mainGate(agent) === true } catch (error) { record.error('mainGate', error) }
        if (!allowed) {
          log('info', `skip main session ${agent.id}: mainGate=false (not a fwsuperagent session)`)
          return { ok: true, skipped: 'main-gate', sessionId: agent.id }
        }
      }
      const acquired = acquire(agent, 'main')
      if (acquired.existing) return publicView(acquired.existing)
      const binding = acquired.binding
      // 交给 onMainDecorated（session-face）登记额外撤销函数：release()/对话切走 preset 时
      // 能反向卸载提示词段/工具/guard，不再依赖 agent.ctx 生命周期才清理。
      const addDisposer = dispose => {
        if (typeof dispose !== 'function') return
        if (state.bindings.get(binding.sessionId) !== binding) {
          // hook 执行期间会话已被释放：立即撤销，避免挂到已删除的 binding 上泄漏。
          try { dispose() } catch (error) { recordFor(binding).error('addDisposer:released', error) }
          return
        }
        binding.disposers.push(dispose)
      }
      // 默认不注册段落：global 的调度员提示词才是主会话该看到的（同名遮蔽已在 早期 修复）。
      if (opts.mainSection.enabled === true) registerSection(binding, 'main')
      else binding.skipped.push('main-section-global')
      registerTools(binding, opts.mainTools)
      installGuard(binding, opts, 'main', recordFor(binding))
      log('info', `decorated main session ${binding.sessionId}`)
      return finish(binding, opts.onMainDecorated, 'main', addDisposer)
    } catch (error) {
      record.error('decorateMainSession', error)
      return { ok: false, error: errorText(error) }
    }
  }

  /**
   * 早期版本 R2 B1：执行者面**条件注册** `superagent_longrun_host`
   * （定义单一来源 host/longrun.js 的 `buildLongrunToolDefinition`；⛔ 不复制第二套）。
   *
   * - 条件=`opts.workerLongrunHost` 是函数（index.js 注入 `sessionFaceCore.longrunHost`，即同一
   *   `handleLongrunHost`）⇒ `core.longrunHost` 缺失时该选项为 undefined ⇒ 不注册（fail-soft 不抛）；
   * - 注册用本模块 `registerTools`（与 workerTools 同路径：disposer 进 binding、toolNames 进 publicView）；
   * - 只有**实际注册成功**才返回工具名（调用方据此把它并入 allow 候选；宿主本 scope 自有注册本就豁免
   *   restrict 收窄，见 installWorkerRestriction 注释；未来可 restrict 时白名单也能覆盖）；
   * 注册缺失/抛错 ⇒ 返回 ''（不谎称可用）；错误由 registerTools 记录。
   *
   * @param {object} binding
   * @returns {string} 注册成功的工具名；未装/失败 ⇒ ''
   */
  function registerWorkerLongrunTool(binding) {
    try {
      const host = opts.workerLongrunHost
      if (typeof host !== 'function') return ''
      const definition = buildLongrunToolDefinition({ longrunHost: host })
      if (!isObject(definition) || typeof definition.name !== 'string' || definition.name === '') return ''
      registerTools(binding, [definition])
      return binding.toolNames.includes(definition.name) ? definition.name : ''
    } catch (error) {
      recordFor(binding).error('workerLongrun', error)
      return ''
    }
  }

  /**
   * 装饰执行者会话：占位 systemPrompt 段 + 执行者工具 + 工具白名单 + 门禁骨架（M2 填充）。
   *
   * 早期版本 R2 B1：执行者面条件注册 `superagent_longrun_host`（同一 name/handler/定义；⛔ 不自动启动进程）。
   * 顺序写死：registerTools(workerTools) → **registerWorkerLongrunTool** → installWorkerRestriction（条件工具
   * 如可 restrict 则并入 allow；本 scope 自有注册本就豁免，见上）→ guard。
   */
  function decorateWorkerSession(agent, ticketId) {
    try {
      if (state.disposed) return { ok: false, error: 'decoration disposed' }
      if (!agentLike(agent)) return { ok: false, error: 'not an agent (agent.id/agent.ctx missing)' }
      const acquired = acquire(agent, 'worker', ticketId)
      if (acquired.existing) return publicView(acquired.existing)
      const binding = acquired.binding
      if (!binding.ticketId) binding.skipped.push('ticket-missing')
      registerSection(binding, 'worker')
      registerTools(binding, opts.workerTools)
      const conditionalAllow = []
      const longrunName = registerWorkerLongrunTool(binding)
      if (longrunName !== '') conditionalAllow.push(longrunName)
      installWorkerRestriction(binding, opts, recordFor(binding), conditionalAllow)
      installGuard(binding, opts, 'worker', recordFor(binding))
      log('info', `decorated worker session ${binding.sessionId} (ticket ${binding.ticketId || '?'})`)
      return finish(binding, opts.onWorkerDecorated, 'worker')
    } catch (error) {
      record.error('decorateWorkerSession', error)
      return { ok: false, error: errorText(error) }
    }
  }

  /**
   * 装饰总管会话（早期版本 §2.1）。
   *
   * 结构对齐 decorateMainSession（disposed/agentLike → acquire → addDisposer → finish），但：
   *  - **不跑 mainGate**（身份已由分类 gate 用 Team 成员关系判定，不再看 preset）；
   *  - **不注册 mainSection / mainTools**（总管面由 index.js 的 onManagerDecorated →
   *    installManagerFace 装：MANAGER_PROMPT 段 + 19+3+probe+ping 工具（另有条件注册 longrun/report）+ guard）；
   *  - **不注入档案**（总管只读档案工具，落档是插件+秘书门禁职责，§4.2）。
   * binding.kind = 'manager'（snapshot() 直接可读，release()/dispose() 与主会话同一机制）。
   */
  function decorateManagerSession(agent) {
    try {
      if (state.disposed) return { ok: false, error: 'decoration disposed' }
      if (!agentLike(agent)) return { ok: false, error: 'not an agent (agent.id/agent.ctx missing)' }
      const acquired = acquire(agent, 'manager')
      if (acquired.existing) return publicView(acquired.existing)
      const binding = acquired.binding
      // C4（T-20261204-588）**总管面写前捕获**（§3.0 ④「覆盖含总管与秘书」；B3 H-04 面表 manager 行）。
      // - 与执行者面**同一**工厂/同一判据（`createRevertCaptureCheck` → `captureRevertPreSync` → `isRevertTarget`）；
      // - **⛔ 不取写锁**：写锁 owner 只对执行者票有语义（`audit-pure.js:721-724` 的「自己人」键集），
      //   总管会话没有执行者票 ⇒ 落 owner 会让闸 2 把总管的写判成「别人持锁」⇒ 写锁面不扩（口径②只扩捕获面）；
      // - 票号**可选注入** `opts.captureBinding(agent)`（旧装配不传 ⇒ 空票号 ⇒ 只 trace，⛔ 拿会话名当票号）；
      // - 只捕获、**永不拒绝**（唯一返回值 undefined ⇒ guards 链不新增拒绝路径）。
      // ⛔ 审核面不装：`decorateAuditSession` 只装只读 deny 面（H-04 面表「审核 AI 会话 ⛔ 不装」）。
      try {
        const capture = createRevertCaptureCheck({
          binding: () => {
            let workspace = ''
            try { workspace = agentWorkspaceRootOf(agent) } catch { workspace = '' }
            let extra
            try { extra = typeof opts.captureBinding === 'function' ? opts.captureBinding(agent) : undefined } catch { extra = undefined }
            return { workspace, ...(isObject(extra) ? extra : {}) }
          },
          faceLabel: `manager@${binding.sessionId}`,
          trace: line => traceAt(agentWorkspaceRootOf(agent), line),
        })
        const captureDispose = binding.agent?.ctx?.tools?.guard?.(capture.guard)
        binding.disposers.push(() => {
          try { capture.dispose() } catch { /* 撤销永不抛 */ }
          return typeof captureDispose === 'function' ? captureDispose() : undefined
        })
        binding.captureGuard = true
      } catch (error) {
        recordFor(binding).error('managerCapture', error)
      }
      const addDisposer = dispose => {
        if (typeof dispose !== 'function') return
        if (state.bindings.get(binding.sessionId) !== binding) {
          try { dispose() } catch (error) { recordFor(binding).error('addDisposer:released', error) }
          return
        }
        binding.disposers.push(dispose)
      }
      // 总管面自己注册提示词段（superagent-manager）；这里不碰 mainSection/mainTools。
      binding.section = MANAGER_SECTION_NAME
      log('info', `decorated manager session ${binding.sessionId}`)
      return finish(binding, opts.onManagerDecorated, 'manager', addDisposer)
    } catch (error) {
      record.error('decorateManagerSession', error)
      return { ok: false, error: errorText(error) }
    }
  }

  /**
   * 早期版本 R4 G8  · 早期版本 B8/D1：
   * 审核会话**代码级只读面**（deny 由会话面派生 + 安装；本文件只调用/上报）。
   *
   * 与执行者面 allow 白名单不同：审核会话继承父 preset 的完整工具面（本地子级加入父方当前
   * preset 代际，ASAR `dsh-subagent` README 已核实），此前只有 prompt 只读约束。这里在
   * `agent/created` 装饰时（= 子会话首轮前）调用 `session-face.js#installAuditFace` 对审核 agent 的
   * scoped ctx 装代码级 deny 面：
   *  - 先按 `view(agent).restrictableNames` 过滤（`host/tool-deny.js`，未知名跳过，⛔ 不整批裸调）；
   *  - **不注册新工具**（restrict 只收窄可见性）；失败 fail-soft（记录 skipped/error，不阻断事件派发）；
   *  - deny 结果写 binding.deny（snapshot/publicView 可核，报告/证据用）。
   */
  function installAuditRestriction(binding, record) {
    const report = installAuditFace({
      agentCtx: binding.agent?.ctx,
      agent: binding.agent,
      disposers: binding.disposers,
    })
    // 早期版本 R4 E4A-2：**被拒调用可观测计数**容器（⛔ 不新增工具/事件 kind）。
    // 计数进 binding.deny.toolCalls（随 publicView 的 deny 引用进 snapshot 可核）+ 逐次尝试 warn 日志；
    // onSessionEvent 收到宿主 `tool/call` 事件时累计（载荷形状已核实含 name，见 observeAuditToolCall）。
    if (isObject(report)) {
      report.toolCalls = {
        total: 0,
        rejected: 0,
        allowed: 0,
        denyActive: report.ok === true,
        last: [],
        lastAt: null,
      }
    }
    binding.deny = report
    if (report.ok === true) {
      binding.restricted = true
      // 早期版本 B8/D1：审核面 deny 由会话面按运行期工具表派生 ⇒ 日志只报派生策略计数（含 unknown drift 观测），
      // ⛔ 不引用/不打印手写名单；policy 缺省（旧报告形状）时只报 denied 数，永不抛。
      const policy = isObject(report.policy) ? report.policy : undefined
      const counts = isObject(policy?.counts) ? policy.counts : undefined
      const countsText = counts === undefined
        ? ''
        : ` (policy face ${counts.face}, allow ${counts.allow}, unknown ${counts.unknown})`
      const unknown = Array.isArray(policy?.unknown) ? policy.unknown : []
      const unknownText = unknown.length === 0
        ? ''
        : ` unknown: ${unknown.slice(0, 10).join(',')}${unknown.length > 10 ? `…(+${unknown.length - 10})` : ''}`
      log('info', `audit face deny ${binding.sessionId}: ${report.denied.length} tools${countsText}${unknownText}`)
      return report
    }
    if (report.code === 'restrict-unavailable') {
      record.error('audit-face-deny', new Error('agent.ctx.tools.restrict unavailable'))
    } else {
      binding.skipped.push(`audit-deny-${report.code}`)
    }
    return report
  }

  /**
   * 装饰独立审核 AI 子会话（早期版本 R4 G8；
   * 早期环 T attempt2 [B3] 起 `pause-audit-*` 与 `scope-audit-*` 同走本面）。
   *
   * 与 worker/manager/main 的差异：
   *  - **不注册** systemPrompt 段 / 插件工具 / guard / 档案（审核会话由 `pause-audit.js#buildPauseAuditPrompt`
   * 注入任务，插件无可加内容）；
   *  - **只装代码级 deny 只读面**（installAuditRestriction；不注册工具 ⇒ 工具计数不变）；
   *  - binding.kind='audit'（snapshot 可读）；agent/disposed / release 时随 disposers LIFO 撤销 restrict。
   */
  function decorateAuditSession(agent) {
    try {
      if (state.disposed) return { ok: false, error: 'decoration disposed' }
      if (!agentLike(agent)) return { ok: false, error: 'not an agent (agent.id/agent.ctx missing)' }
      const acquired = acquire(agent, 'audit')
      if (acquired.existing) return publicView(acquired.existing)
      const binding = acquired.binding
      installAuditRestriction(binding, recordFor(binding))
      log('info', `decorated audit session ${binding.sessionId}`)
      return finish(binding, undefined, 'audit')
    } catch (error) {
      record.error('decorateAuditSession', error)
      return { ok: false, error: errorText(error) }
    }
  }

  /**
   * 自动路由（早期版本分类 gate）：worker → 执行者面；audit → 审核只读面（G8）；manager → 总管面；
   * main → 秘书面；skip → 不装饰。
   *
   * `skip` 的返回形状保留 `skipped: 'session-kind'` 标记，上层（onAgentPresetSelected，
   * M6 反向卸载）据此 release 已安装的会话面。
   */
  function decorateAgent(agent) {
    if (!agentLike(agent)) return { ok: false, error: 'not an agent' }
    const kind = sessionKindOf(ctx, agent, {
      isWorkerSession,
      workerPrefix: opts.workerPrefix,
      mainGate: opts.mainGate,
      // 早期版本：teammate 必须过归属判定（本工作区 + supervisor 是本插件主会话）才装总管面。
      managerFaceAttribution: attributeManagerFace,
      onManagerSkip: reportManagerSkip,
      onError: record.error,
    })
    if (kind === 'worker') return decorateWorkerSession(agent, ticketIdOfSession(agent.id))
    // 早期版本 R4 G8：审核 AI 子会话（`pause-audit-*` / `scope-audit-*`）只装代码级只读 deny 面（不装其它面）。
    if (kind === 'audit') return decorateAuditSession(agent)
    if (kind === 'manager') return decorateManagerSession(agent)
    if (kind === 'main') return decorateMainSession(agent)
    return { ok: true, skipped: 'session-kind', kind, sessionId: agent.id }
  }

  /**
   * 早期版本：把激活事件的载荷解析成 live agent。
   *
   * `session/event` 给的是 session（不是 agent）⇒ 用 `ctx.get('agents').get(id)` 取 live agent；
   * `agent/status` 可能直接带 agent ⇒ 取不到 live 时退回事件里的 agent 对象。
   * 服务缺失/抛错 ⇒ undefined（fail-soft，不抛）。
   *
   * @param {string} id sessionId
   * @param {object|string|undefined} agentOrId 事件里带来的 agent（可能没有）
   * @returns {object|undefined}
   */
  function resolveLiveAgent(id, agentOrId) {
    let live
    try {
      const agents = service('agents')
      live = isObject(agents) && typeof agents.get === 'function' ? agents.get(id) : undefined
      // A11（T-20261202-443）：`get` 缺失/取不到时退到 `list()`（宿主同一注册表；
      // `dsh-agent/lib/index.js:724-729`：list 返回全部 live agent）⇒ 抗「get 与 list 就绪时序不一致」。
      if (!agentLike(live) && isObject(agents) && typeof agents.list === 'function') {
        const all = agents.list()
        if (Array.isArray(all)) live = all.find(candidate => agentLike(candidate) && candidate.id === id)
      }
    } catch (error) {
      record.error('redecorateOnActivation:agents.get', error)
      live = undefined
    }
    if (agentLike(live)) return live
    return agentLike(agentOrId) ? agentOrId : undefined
  }

  /**
   * 早期版本：重启后**未装饰会话的激活补装**。
   *
   * 背景（已核实）：teammate `57fb91e0-…`（m6-fix-manager）重启后没有 manager-face 安装记录
   * （`早期证据目录`）——重启后会话被恢复/激活，但插件
   * 没收到该 agent 的 `agent/created`（rescan 也没覆盖到），一次性装饰永远不再跑。
   *
   * 策略：在会话**激活**（`agent/status` running/idle 或 `session/event` 首个事件）时，若该会话
   * 尚未装饰 ⇒ 走既有 `decorateAgent`（分类 gate 与归属判定完全不变），因此：
   *  - 已在 `state.bindings` ⇒ 直接返回（**不会与 agent/created 双装**，acquire 再兜一层）；
   *  - 分类 skip ⇒ 跳过原因由 `sessionKindOf` 的 `onManagerSkip`（teammate 归属）与本函数的
   *    `activationSkips`（kind/no-live-agent）记录；
   *  - 同一会话最多尝试 3 次（仅失败/跳过计数）⇒ 避免日志风暴；补装成功后清空计数
   *    （release 后再次激活仍可补装）；超过上限后该会话不再尝试。
   * 全程 try/catch：本函数永不抛，监听器异常只记录、不打断宿主事件派发。
   *
   * @param {object|string} agentOrId live agent 或 sessionId（`session/event` 只有 id）
   * @returns {object} 装饰结果（`skipped` 标明未装饰原因）
   */
  function redecorateOnActivation(agentOrId) {
    try {
      if (state.disposed) return { ok: false, skipped: 'disposed' }
      const id = sessionIdOf(agentOrId)
      if (typeof id !== 'string' || id === '') return { ok: false, skipped: 'no-session-id' }
      // 防双装：agent/created / rescan / 上一次激活补装已绑定 ⇒ 什么都不做。
      if (state.bindings.has(id)) return { ok: true, skipped: 'already-decorated', sessionId: id }
      // 早期版本 [B]：时间窗节流（窗口内 ≤3 次失败；过期自动重置，重启后首轮不被永久封死）。
      const gate = activationWindow.shouldAttempt(id)
      if (gate.allowed !== true) {
        log('warn', `activation attempt ${id}: window ${gate.count}/${gate.limit} — skipped (reset in ${Math.round(gate.resetInMs / 1000)}s)`)
        return { ok: true, skipped: 'attempt-limit', sessionId: id, window: gate }
      }

      const live = resolveLiveAgent(id, agentOrId)
      if (!agentLike(live)) {
        const win = activationWindow.recordFailure(id)
        log('warn', `activation attempt ${id}: window ${win.count}/${win.limit} (no-live-agent)`)
        reportActivationSkip({ sessionId: id, code: 'no-live-agent', reason: '激活事件到达但取不到 live agent' })
        // A11（T-20261202-443）：`agents.get/list` 都取不到 ⇒ 按需再枚举一次全量注册表
        // （覆盖「事件先到、注册表后齐」窗口；5s 节流防事件风暴重复重扫）。
        const nowMs = Date.now()
        if (nowMs - state.lastOnDemandAdoptMs >= ON_DEMAND_ADOPT_MIN_INTERVAL_MS) {
          state.lastOnDemandAdoptMs = nowMs
          void adoptLiveSessions({ reason: 'activation-no-live-agent' }).catch((error) => record.error('onDemandAdopt', error))
        }
        return { ok: true, skipped: 'no-live-agent', sessionId: id, window: win }
      }

      const decorated = decorateAgent(live)
      if (state.bindings.has(id)) {
        // 补装成功：清空时间窗计数（release 后再次激活时仍允许补装）。
        activationWindow.recordSuccess(id)
        return decorated
      }
      const win = activationWindow.recordFailure(id)
      log('warn', `activation attempt ${id}: window ${win.count}/${win.limit} (${typeof decorated?.skipped === 'string' ? decorated.skipped : 'skip'})`)
      reportActivationSkip({
        sessionId: id,
        code: typeof decorated?.skipped === 'string' && decorated.skipped !== 'session-kind'
          ? `activation-skip:${decorated.skipped}`
          : `activation-kind:${typeof decorated?.kind === 'string' ? decorated.kind : 'skip'}`,
        ...(typeof decorated?.error === 'string' && decorated.error !== '' ? { reason: decorated.error } : {}),
      })
      return { ...decorated, window: win }
    } catch (error) {
      record.error('redecorateOnActivation', error)
      return { ok: false, error: errorText(error) }
    }
  }

  /**
   * 早期版本：`agent/status` 激活补装。
   *
   * 载荷形状以宿主为准（ASAR 已核实：`dsh-agent-loop` 等以 `{ agent, status }` 派发，也有只有
   * `{ status }` 的 AgentDispatch 形态）⇒ 防御式读法，与 `compress-tool.js:120-126`、
   * `host/workers.js:895` 同口径。只有活跃态（running/idle）才补装；拿不到 agent/session 就忽略。
   */
  function onAgentStatus(payload) {
    try {
      if (state.disposed) return
      const status = payload?.status ?? payload?.agent?.status
      if (status !== 'running' && status !== 'idle') return
      const target = payload?.agent ?? payload?.session ?? payload?.sessionId
      if (target === undefined || target === null) return
      redecorateOnActivation(target)
    } catch (error) {
      record.error('agent/status', error)
    }
  }

  /**
   * 早期版本 R4 E4A-2：审核会话**被拒工具调用可观测计数**（⛔ 不新增工具/事件 kind）。
   *
   * 宿主 `session/event` 的 `tool/call` 事件载荷已核实含 `{turn, step, callId, name, arguments}`
   * （ASAR dsh-api-session-controller 0.2.x `SessionEventMap`）⇒ 对 audit binding 累计：
   *  - `total` 工具调用尝试数；`rejected` 命中 deny 名单数（默认放行集空 ⇒ 应等于 total）；
   *  - 逐次尝试落 `warn` 日志（可观测；⛔ 不静默）；`last` 保留最近 5 次名（有界，防内存膨胀）。
   * 仅计数 + 日志：不改会话面/不调 restrict/不发事件；计数经 `binding.deny.toolCalls` 进 snapshot 可核。
   */
  function observeAuditToolCall(binding, event) {
    try {
      if (!isObject(binding?.deny) || !isObject(binding.deny.toolCalls)) return
      const type = typeof event?.type === 'string' ? event.type : ''
      if (type !== 'tool/call') return
      const counters = binding.deny.toolCalls
      const data = isObject(event?.data) ? event.data : {}
      const name = typeof data.name === 'string' ? data.name.trim() : (typeof event?.name === 'string' ? event.name.trim() : '')
      const deniedList = Array.isArray(binding.deny.denied) ? binding.deny.denied : []
      const isDenied = name !== '' && deniedList.includes(name)
      counters.total += 1
      if (counters.denyActive === true) {
        if (isDenied) counters.rejected += 1
        else counters.allowed += 1
      }
      counters.last.push(name === '' ? '(unknown)' : name)
      if (counters.last.length > 5) counters.last.splice(0, counters.last.length - 5)
      counters.lastAt = typeof event?.time === 'number' ? new Date(event.time).toISOString() : new Date().toISOString()
      const outcome = isDenied ? 'rejected' : (counters.denyActive === true ? 'allowed' : 'observed (deny inactive)')
      log('warn', `audit face tool-call ${binding.sessionId}: ${name || '(unknown)'} ${outcome} (total ${counters.total}, rejected ${counters.rejected})`)
    } catch (error) {
      recordFor(binding).error('audit-tool-call', error)
    }
  }

  /**
   * 早期版本：`session/event` 激活补装（重启后 teammate 的首个事件即触发）。
   *
   * 宿主载荷（ASAR 已核实：`dsh-session` 的 `Session.commit()` 以 `[this, event]` 派发）：
   * 第一个参数是 session（`session.id` 即 header.id），第二个是事件；兼容 event.sessionId。
   * 同一会话的补装尝试由 redecorateOnActivation 限次，这里不做去重。
   */
  function onSessionEvent(session, event) {
    try {
      if (state.disposed) return
      const id = typeof session === 'string'
        ? session
        : (session?.id ?? event?.sessionId ?? session?.header?.id)
      if (typeof id !== 'string' || id === '') return
      // 早期版本 R4 E4A-2：审核会话的 tool/call 尝试 → 被拒调用可观测计数（不静默；不新增事件 kind）。
      const auditBinding = state.bindings.get(id)
      if (isObject(auditBinding) && auditBinding.kind === 'audit') observeAuditToolCall(auditBinding, event)
      redecorateOnActivation(id)
    } catch (error) {
      record.error('session/event', error)
    }
  }

  /** 是否执行者会话：先看登记表，再退回 `worker-` 前缀规则（M0 探针/重启后都能判）。 */
  function isWorkerSession(sessionId) {
    const id = sessionIdOf(sessionId)
    if (typeof id !== 'string') return false
    if (state.workerSessionIds.has(id)) return true
    return id.startsWith(opts.workerPrefix)
  }

  /** 释放一个会话的装饰（LIFO 撤销），可传 sessionId 或 agent；返回是否有东西被释放。 */
  function release(sessionIdOrAgent) {
    const id = sessionIdOf(sessionIdOrAgent)
    if (typeof id !== 'string') return false
    const binding = state.bindings.get(id)
    state.workerSessionIds.delete(id)
    state.workerTickets.delete(id)
    if (!binding) return false
    state.bindings.delete(id)
    for (const dispose of binding.disposers.splice(0).reverse()) {
      try { if (typeof dispose === 'function') dispose() } catch (error) { record.error(`release:${id}`, error) }
    }
    return true
  }

  function releaseAll() {
    for (const id of [...state.bindings.keys()]) release(id)
  }

  /**
   * 启动/重载时补齐已存在会话（实现稿 §5.3）。0.2.2 可直接用 `ctx.agents.list()`
   * （asar: dsh-agent/lib/types/index.js:383-385 返回 Agent[]）；不可用时退回适配层或放弃，
   * 由 agent/created 后续补（探针结果写 docs/API-probe.md）。
   */
  async function rescan() {
    const result = { scanned: 0, decorated: 0, skipped: 0, failed: 0, source: 'none' }
    try {
      let agents
      const service = (name) => {
        try {
          return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
        } catch {
          return undefined
        }
      }
      const agentsService = service('agents')
      if (isObject(agentsService) && typeof agentsService.list === 'function') {
        agents = await Promise.resolve().then(() => agentsService.list())
        result.source = "ctx.get('agents').list"
      } else if (state.adapter && typeof state.adapter.enumerateAgents === 'function') {
        agents = await Promise.resolve().then(() => state.adapter.enumerateAgents(ctx))
        result.source = 'adapter.enumerateAgents'
      }
      if (!Array.isArray(agents)) return result
      result.scanned = agents.length
      for (const agent of agents) {
        if (!agentLike(agent)) { result.failed += 1; continue }
        if (state.bindings.has(agent.id)) { result.skipped += 1; continue }
        const decorated = decorateAgent(agent)
        if (decorated?.ok) result.decorated += 1
        else result.failed += 1
      }
      return result
    } catch (error) {
      record.error('rescan', error)
      return result
    }
  }

  /** 清掉所有未触发的补装节拍（dispose/枚举生效时调用；幂等、永不抛）。 */
  function clearAdoptTimers() {
    for (const handle of state.adoptTimers.splice(0)) {
      try { clearTimeout(handle) } catch { /* fail-soft */ }
    }
  }

  /**
   * A11（T-20261202-443）：安装后**幂等**补装既有 live 会话（重载恢复覆盖的唯一入口）。
   *
   * 语义＝跑一次 `rescan()` + 上报尝试（`opts.onAdopt`），**不**改写任何 state/round：
   *  - 幂等复用 `bindings.has`（rescan 内跳过）+ `decorateAgent` 的 acquire 双保险；
   *  - 子会话排除由 `sessionKindOf`（worker/audit/skip；顶层 mainGate）原样承担，⛔ 第二套判定；
   *  - 失败/异常只记录（`record.error`），永不抛、永不阻断插件加载。
   *
   * @param {{reason?:string}} [input]
   * @returns {Promise<{ok:boolean, scanned:number, decorated:number, skipped:number, failed:number, source:string, reason:string}>}
   */
  async function adoptLiveSessions(input = {}) {
    const reason = typeof input?.reason === 'string' && input.reason !== '' ? input.reason : 'manual'
    if (state.disposed) return { ok: false, scanned: 0, decorated: 0, skipped: 0, failed: 0, source: 'none', reason }
    let result
    try {
      result = await rescan()
    } catch (error) {
      record.error('adoptLiveSessions', error)
      result = { scanned: 0, decorated: 0, skipped: 0, failed: 0, source: 'none' }
    }
    try {
      opts.onAdopt?.({ ...result, reason, attempts: state.adoptAttempts, bindings: state.bindings.size })
    } catch (error) {
      record.error('onAdopt', error)
    }
    return { ok: true, ...result, reason }
  }

  /**
   * 安装后**有界重试**补装（覆盖「install 时 agents 注册表/服务尚未就绪」窗口）。
   *
   * - 节拍＝`opts.adoptRetryDelaysMs`（缺省 [0,250,1000,3000]；测试可缩短；`[]`=不重试）；
   * - 任一次 `source !== 'none' && scanned > 0`（枚举已生效）⇒ 停止后续节拍，避免无谓重扫；
   * - 定时器 `unref()`＋dispose 统一清理，⛔ 不阻止进程退出、⛔ 不泄漏。
   */
  function scheduleAdoption() {
    const delays = Array.isArray(opts.adoptRetryDelaysMs) ? opts.adoptRetryDelaysMs : []
    if (delays.length === 0) return
    for (const [index, delay] of delays.entries()) {
      let handle
      try {
        handle = setTimeout(() => {
          void (async () => {
            if (state.disposed || state.adoptStopped) return
            state.adoptAttempts = index + 1
            const result = await adoptLiveSessions({ reason: `install-retry:${index + 1}` })
            if (result.source !== 'none' && result.scanned > 0) {
              state.adoptStopped = true
              clearAdoptTimers()
            }
          })().catch((error) => record.error('scheduleAdoption', error))
        }, Math.max(0, delay))
      } catch (error) {
        record.error('scheduleAdoption:timer', error)
        continue
      }
      if (typeof handle?.unref === 'function') handle.unref()
      state.adoptTimers.push(handle)
    }
  }

  /**
   * 创建执行者会话（M2 使用；M0 只提供可被探针调用/单测的实现）。
   * 参考：sessions.ts:138-155（resolveAgent/create/rename）+ dsh.ts:441（每 Ticket 一个会话）。
   * 0.2.2 签名：`sessionController.create({sessionId, workspaceId|cwd, agentPreset})`、
   * `workspaceRegistry.create(path, title)`（asar: dsh-api-session-controller/lib/index.js:666-676、
   * dsh-workspace/lib/index.js:408-412）。
   */
  async function createWorkerSession(request = {}) {
    const result = { ok: false, sessionId: undefined, agent: undefined, decoration: undefined, error: undefined }
    // Cordis 4: direct `ctx.<service>` access requires the service in the plugin's
    // `inject` list; `ctx.get(name)` is the inject-free read used here (M2 fix:
    // "cannot get property 'workspaceRegistry' without inject").
    const service = (name) => {
      try {
        return typeof ctx?.get === 'function' ? ctx.get(name) : undefined
      } catch {
        return undefined
      }
    }
    try {
      const ticketId = typeof request.ticketId === 'string' ? request.ticketId : ''
      if (!ticketId) throw new Error('createWorkerSession needs request.ticketId')
      const sessionId = typeof request.sessionId === 'string' && request.sessionId ? request.sessionId : workerSessionIdOf(ticketId)
      result.sessionId = sessionId
      let workspaceId = request.workspaceId
      if (!workspaceId) {
        if (typeof request.cwd !== 'string' || !request.cwd) throw new Error('createWorkerSession needs workspaceId or cwd')
        const workspaceRegistry = service('workspaceRegistry')
        if (!workspaceRegistry || typeof workspaceRegistry.create !== 'function') throw new Error('workspaceRegistry service unavailable')
        const workspace = await workspaceRegistry.create(request.cwd, request.title)
        workspaceId = workspace?.id
        if (!workspaceId) throw new Error('workspaceRegistry.create returned no id')
      }
      const sessionController = service('sessionController')
      if (!sessionController || typeof sessionController.create !== 'function') throw new Error('sessionController service unavailable')
      const created = await sessionController.create({
        sessionId,
        workspaceId,
        agentPreset: typeof request.agentPreset === 'string' && request.agentPreset ? request.agentPreset : opts.workerPreset,
      })
      if (created && created.error) throw created.error
      const resolved = await sessionController.resolveAgent(sessionId)
      if (!resolved || resolved.error || !resolved.agent) throw resolved?.error ?? new Error(`session ${sessionId} did not resolve`)
      const agent = resolved.agent
      const permissionPresets = service('permissionPresets')
      if (opts.workerPermissionPreset && permissionPresets && typeof permissionPresets.set === 'function') {
        try { permissionPresets.set(agent.session, opts.workerPermissionPreset) } catch (error) { record.error('permissionPresets.set', error) }
      }
      if (typeof request.title === 'string' && request.title && typeof sessionController.rename === 'function') {
        try { await sessionController.rename({ sessionId, title: request.title }) } catch (error) { record.error('sessionController.rename', error) }
      }
      result.agent = agent
      result.decoration = decorateWorkerSession(agent, ticketId)
      result.ok = result.decoration?.ok === true
      return result
    } catch (error) {
      record.error('createWorkerSession', error)
      result.error = errorText(error)
      return result
    }
  }

  /** 给探针/看板/自检用的只读快照（纯 JSON 可序列化）。 */
  function snapshot() {
    return {
      version: 'm0-decorate-1',
      disposed: state.disposed,
      sessions: [...state.bindings.values()].map(publicView),
      workers: [...state.workerTickets.entries()].map(([sessionId, ticketId]) => ({ sessionId, ticketId })),
      adapter: state.adapterResult ? { ok: state.adapterResult.ok, tried: state.adapterResult.tried, error: state.adapterResult.error } : { pending: true },
      errors: state.errors.map(item => ({ ...item })),
      // 早期版本：最近的总管面归属跳过（含 code/reason，排障用；最多 20 条）。
      managerSkips: state.managerSkips.map(item => ({ ...item })),
      // 早期版本：最近的总管面归属命中来源（via=state|tree|env， 真机审计用；最多 20 条）。
      managerSources: state.managerSources.map(item => ({ ...item })),
      // 早期版本：最近的激活补装跳过（含 code/reason，排障用；最多 20 条）。
      activationSkips: state.activationSkips.map(item => ({ ...item })),
      options: {
        workerPrefix: opts.workerPrefix,
        mainSection: { name: opts.mainSection.name, order: opts.mainSection.order, complete: opts.mainSection.complete },
        workerSection: { name: opts.workerSection.name, order: opts.workerSection.order, complete: opts.workerSection.complete },
        workerAllow: [...opts.workerAllow],
        workerExtraAllow: [...opts.workerExtraAllow],
        // 早期版本 R2 B1：执行者面是否具备条件注册 longrun 的能力注入（=core.longrunHost 是否可用；只读诊断）。
        workerLongrun: typeof opts.workerLongrunHost === 'function',
      },
    }
  }

  /** 卸载：撤销所有会话装饰与事件监听；可重复调用。 */
  function dispose() {
    if (state.disposed) return
    state.disposed = true
    clearAdoptTimers()
    for (const disposeListener of state.listenerDisposers.splice(0).reverse()) {
      try { if (typeof disposeListener === 'function') disposeListener() } catch (error) { record.error('dispose-listener', error) }
    }
    releaseAll()
  }

  /**
   * `agent-preset/selected` 补偿装饰（M6 修复）。
   *
   * 为什么需要这个钩子：DSH 的 `agentPresets.select()` 只做 recompose +
   * `session.append('agent-preset/selected', …)`，**不重建 Agent、不重发 agent/created**
   * （asar: dsh-agent-preset-registry/lib/index.js:766-786）。fwsuperagent 会话若在首轮之前
   * 从 blank 会话切换 preset，`agent/created` 早已过去，一次性装饰永远不会再跑，会话面
   * （提示词/工具/guard/档案注入）就永远装不上——这是本钩子补的缺口。
   *
   * 为什么必须重读 live composition、**不能信事件 payload 里的 preset**：会话已开轮
   * （locked）时，session-controller 仍会 append `agent-preset/selected`
   * （asar: dsh-api-session-controller/lib/index.js:380-404），事件里的 preset 只是"记录值"，
   * 不一定等于 Agent 当前 composition。唯一可靠判定是让 decorateAgent 重跑 mainGate
   * → isSuperagentAgent → composedPreset(agent.ctx) 读 live 值。
   *
   * 幂等：decorateAgent 对已装饰会话走 acquire 幂等（decorateMainSession 里 existing 直接返回），
   * 同一事件重复触发不会重复注册；反向从 fwsuperagent 切走时 decorateAgent 返回
   * `skipped:'session-kind'`（早期版本分类 gate 统一了跳过标记），这里触发 release() 卸载已安装的
   * 会话面。
   *
   * 早期版本：判定不再只看 preset——分类 gate 会先看 Team 身份
   * （teammate ⇒ 总管面）与 worker 前缀；只有 lead/非团队成员才回到 mainGate(preset)。
   *
   * @param {string|{id?: string}} payload 宿主 `ctx.emit('agent-preset/selected', sessionId, preset)`
   * 的第一个参数（真实宿主是 string；这里兼容 `{id}` 对象形式）。
   */
  function onAgentPresetSelected(payload) {
    try {
      if (state.disposed) return
      const id = sessionIdOf(payload) // 兼容 string 或 { id } 对象
      if (typeof id !== 'string' || id === '') return
      if (isWorkerSession(id)) return // 执行者会话不归本钩子
      const agents = service('agents')
      const agent = isObject(agents) && typeof agents.get === 'function' ? agents.get(id) : undefined
      if (!agentLike(agent)) {
        log('info', `agent-preset/selected: no live agent ${id}`)
        return
      }
      // 内部 mainGate 重跑 = 重读 live composition（关键：不信 payload）。
      const decorated = decorateAgent(agent)
      if (decorated?.ok === true && typeof decorated?.skipped === 'string') {
        if (release(agent)) log('info', `released main session ${id}: ${decorated.skipped}`)
      }
    } catch (error) {
      record.error('agent-preset/selected', error)
    }
  }

  // 事件接线（来源：sessions.ts:108-136 / dsh.ts:476-512）。
  try {
    if (typeof ctx?.on === 'function') {
      state.listenerDisposers.push(ctx.on('agent/created', payload => {
        try { decorateAgent(payload?.agent ?? payload) } catch (error) { record.error('agent/created', error) }
      }))
      state.listenerDisposers.push(ctx.on('agent/disposed', payload => {
        try { release(payload?.agent ?? payload) } catch (error) { record.error('agent/disposed', error) }
      }))
      // M6：preset 切换（blank 会话首轮前切换 / 已开轮后的记录性 append）也要补装饰。
      // 监听器绝不抛：异常只记录，不能打断宿主的事件派发（硬要求）。
      state.listenerDisposers.push(ctx.on('agent-preset/selected', payload => {
        try { onAgentPresetSelected(payload) } catch (error) { record.error('agent-preset/selected', error) }
      }))
      // 早期版本：重启后未装饰会话的激活补装。
      // 只处理"未绑定"会话（redecorateOnActivation 先查 bindings），不会与 agent/created 双装；
      // 监听器内部已 try/catch（异常只记录、不打断宿主派发）。
      state.listenerDisposers.push(ctx.on('agent/status', payload => { onAgentStatus(payload) }))
      state.listenerDisposers.push(ctx.on('session/event', (session, event) => { onSessionEvent(session, event) }))
    } else {
      record.error('install', new Error('ctx.on unavailable: only manual decorate* calls will work'))
    }
  } catch (error) {
    record.error('install', error)
  }

  const api = {
    decorateMainSession,
    decorateWorkerSession,
    // 早期版本：总管会话面（teammate 分类命中时使用）。
    decorateManagerSession,
    decorateAgent,
    // 早期版本：激活补装（agent/status / session/event 自动调；测试/探针也可直接调）。
    redecorateOnActivation,
    // 早期版本 Ring1 [A]：总管面补装重试（`retryManagerFace`）需要清掉该会话的激活补装时间窗计数
    // （旧的 3 次/10 分钟节流会把"指派前补装"卡在 attempt-limit；幂等、永不抛）。
    resetActivationWindow: (agentOrId) => {
      try {
        const id = sessionIdOf(agentOrId)
        if (typeof id !== 'string' || id === '') return false
        activationWindow.recordSuccess(id)
        return true
      } catch {
        return false
      }
    },
    /** 该会话的激活补装时间窗快照（诊断/测试）。 */
    activationWindowOf: (agentOrId) => {
      try {
        const id = sessionIdOf(agentOrId)
        return typeof id === 'string' && id !== '' ? activationWindow.snapshot(id) : undefined
      } catch {
        return undefined
      }
    },
    // 早期版本：分类 gate 也挂到 api 上（看板/探针/测试可直接问"这个会话该装哪张面"）。
    classifySession: agent => sessionKindOf(ctx, agent, {
      isWorkerSession,
      workerPrefix: opts.workerPrefix,
      mainGate: opts.mainGate,
      // 早期版本：探针/看板问"该装哪张面"时走同一套归属判定（与 decorateAgent 一致）。
      managerFaceAttribution: attributeManagerFace,
      onManagerSkip: reportManagerSkip,
      onError: record.error,
    }),
    isWorkerSession,
    ticketOf: ticketIdOfSession,
    release,
    releaseAll,
    rescan,
    // A11（T-20261202-443）：安装后幂等补装（重试调度/测试/探针共用同一实现）。
    adoptLiveSessions,
    /** 补装状态（诊断：已触发尝试次数/是否已停/待触发节拍数）。 */
    adoptionState: () => ({
      attempts: state.adoptAttempts,
      stopped: state.adoptStopped,
      pendingTimers: state.adoptTimers.length,
    }),
    snapshot,
    createWorkerSession,
    getAdapter: () => state.adapter,
    adapterReady: state.adapterReady,
    dispose,
    options: opts,
  }

  // M0：装完顺手补一次已存在会话（不 await，失败不影响安装）。
  // A11（T-20261202-443）：重载恢复覆盖 ⇒ 先跑一次（保持旧语义），再按 `adoptRetryDelaysMs`
  // 有界重试（install 时刻 agents 注册表/服务可能尚未就绪 ⇒ 旧「一次性」会静默漏掉既有 live 会话）。
  if (opts.rescanOnInstall) {
    Promise.resolve().then(() => adoptLiveSessions({ reason: 'install' })).catch(error => record.error('rescan-initial', error))
    scheduleAdoption()
  }

  log('info', 'decoration installed (M0)')
  return api
}
