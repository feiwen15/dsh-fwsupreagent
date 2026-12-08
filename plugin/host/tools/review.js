// plugin/host/tools/review.js — review 族（ticketReview）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （6122–6226），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { LIMITS, enumArg, fail, sessionIdOf, stringArg } from './args.js'
import { apiOf } from './views.js'
import { appendContextEvent, taskContextRootOf } from './context-helpers.js'
import { fireHook } from './hook-state.js'
import { normalizeCompliance, normalizeInstallRequest, normalizeReviewTests } from './ticket.js'
import { readState, resolveWorkspace } from '../storage.js'
import * as tickets from '../tickets.js'
import * as contextRefs from '../context-refs.js'

/**
 * `superagent_review`：总管对"待审阅"工单做 approve / reject。
 *
 * 职责分工：本工具只做**参数校验 + 只读预检（存在性）+ 交给 index.js 的 `reviewDecided` hook**；
 * **授权（谁是当前总管）与状态机都在 host 平面权威校验**（早期版本 C12：工具层不再重复 manager 比对，
 * 否则 per-ticket 环总管会被未同步的旧预检挡住）。预检失败返回 `{ok:false, code:'review/not-found'}`，
 * **不改任何状态**（幂等、可重试）。
 */
async function ticketReview(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const ticketId = stringArg(args, 'ticketId', { required: true, max: 80 })
  const decision = enumArg(args, 'decision', ['approve', 'reject'], { required: true })
  const note = stringArg(args, 'note', { max: LIMITS.reviewNote, fallback: '' })
  const tests = normalizeReviewTests(args?.tests)
  // 符合度表（结构校验；链工单 approve 的"必须非空"由 host 平面校验）。
  const compliance = normalizeCompliance(args?.compliance)
  // 早期版本安装审批门：可选 installRequest（五要素+是否需重启）。
  // 只做结构校验；是否生效（settings.installApprovalGate）在 host 平面决定。
  const installRequest = normalizeInstallRequest(args?.installRequest)
  // 早期版本 A②：approve 环末 hold（不派下一环；链 pausedReason=hold-next-ring）。只接受显式 boolean。
  if (args?.holdNextRing !== undefined && typeof args.holdNextRing !== 'boolean') {
    fail('superagent/invalid-args', '`holdNextRing` must be a boolean')
  }
  const holdNextRing = args?.holdNextRing === true
  const originSessionId = sessionIdOf(exec)
  if (originSessionId === null) {
    return { ok: false, code: 'review/not-allowed', message: '没有调用会话 id，无法校验审阅权限' }
  }
  // 早期版本 C12：**工具层不再做总管身份比对**。
  // 旧预检（只用 ticket/chain.managerSessionId 比对）与宿主 `reviewDecided`（plugin/index.js
  // decideReview，支持 per-ticket「当前环总管」+ 已归档过滤）重复且未同步 ⇒ 真机把环总管挡在宿主前
  // （review/not-allowed expected=已归档旧总管）。授权/状态机一律交宿主权威校验；本层只做参数校验
  // + `not-found` 快速反馈（不改账本），宿主返回什么就原样回什么。
  const state = await readState(workspace)
  const get = apiOf(tickets, ['getTicket', 'get'])
  const ticket = get(state, ticketId)
  if (ticket === null || typeof ticket !== 'object') {
    return { ok: false, code: 'review/not-found', message: `工单 ${ticketId} 不存在` }
  }
  // -------------------------------------------------------------------------
  // 早期环 T：**审阅门 contextRefs 读取项** ——
  // 有 contextRefs 的票 approve 必须带 `contextRead` 覆盖全部 refs + ≥1 条关键引用；
  // 未读/未声明 ⇒ reject（reason=context-not-read；不自动通过、不落档、不推进链）。
  // -------------------------------------------------------------------------
  const ticketRefs = contextRefs.contextRefsOf(ticket)
  if (decision === 'approve' && ticketRefs.length > 0) {
    const taskContextRoot = await taskContextRootOf(workspace)
    const coverage = contextRefs.validateContextReadCoverage({
      requiredRefs: ticketRefs,
      contextRead: args?.contextRead,
      workspace,
      taskContextRoot,
    })
    if (coverage.ok !== true) {
      const reasons = [{
        item: `contextRefs 读取声明（票 ${ticketId}）`,
        verdict: 'fail',
        why: coverage.message,
        pointer: ticketRefs.slice(0, 8).join('；'),
      }]
      await appendContextEvent(workspace, 'review/rejected', {
        at: new Date().toISOString(),
        ticketId,
        decision: 'reject',
        reason: contextRefs.CONTEXT_REF_CODES.REVIEW_NOT_READ,
        reasons,
        requiredRefs: ticketRefs,
        missingReads: (coverage.missing ?? []).slice(0, 40),
        originSessionId,
        by: 'review-context-gate',
      })
      return {
        ok: false,
        code: 'context-not-read',
        decision: 'reject',
        ticketId,
        reasons,
        requiredRefs: ticketRefs,
        missingReads: (coverage.missing ?? []).slice(0, 40),
        message: `审阅打回（context-not-read）：本票有 contextRefs（${ticketRefs.length} 项），approve 前必须审阅全部并带 \`contextRead{refs:[全部],quotes:[≥1 条关键用户原话/结论]}\`。${coverage.message ?? ''}（已落事件 review/rejected；请读全后重审）`,
      }
    }
  }
  // 交给 host 平面：状态机/门禁/落档/链推进/注入 + 审阅授权（per-ticket 当前环总管/已归档拒绝）都由
  // reviewDecided hook 执行（返回结果即工具结果）。
  const decided = await fireHook('reviewDecided', {
    workspace,
    ticketId,
    decision,
    note,
    tests,
    // 符合度表透传：host 平面校验（非空/gap 分类）并给 gap+followup 落链。
    compliance,
    // 早期版本：安装请求透传（host 平面按 settings.installApprovalGate 决定暂停链+注入秘书安装请求）。
    installRequest,
    // 早期版本 A②：approve 环末 hold 透传（host 平面暂停链 hold-next-ring，不派下一环）。
    holdNextRing,
    originSessionId,
    agent: exec?.agent,
  })
  if (decided === undefined) {
    return { ok: false, code: 'review/no-handler', message: '审阅处理器未就绪（插件未注册 reviewDecided hook）' }
  }
  return { ...decided, workspace }
}

export { ticketReview }
