// plugin/host/tools/manager-name.js — 总管命名/恢复纯逻辑 helper
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （896–1015），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { fail } from './args.js'
import { readState } from '../storage.js'
import { archivedSessionIdsOfCtx } from '../workspace-registry.js'
import * as tickets from '../tickets.js'
import * as chains from '../chain.js'
import { normalizeManagerRotation } from '../manager-rotation.js'
import { buildManagerMissingActions, managerFailureOf } from '../manager-naming.js'
import * as managers from '../managers.js'
import { managerCandidates } from '../teams.js'
import { readWorkspaceSettings } from '../runtime-config.js'

/**
 *
 * **总管面建票路由约束（代码级）**：总管面只允许 `route="executor"` 派执行者；
 * `route="manager"`（排链工单）与 `route="self"`（自办）属秘书面语义 ⇒ 代码拒绝（不落账、不派单）。
 *
 * 纯函数（便于单测与工具层共用，永不抛）。返回 `undefined` ⇒ 放行；否则返回结构化拒绝结果。
 * ⚠️ 只有 `managerRouteGate === true`（`installManagerFace` 注册总管面时显式传）才启用——
 * ⛔ 不靠 `only` 白名单推断，避免测试/脚本用 only 注册单工具时被误判为总管面。
 *
 * @param {boolean} managerRouteGate 是否总管面（显式注册选项）
 * @param {string} route 请求路由
 * @returns {object|undefined}
 */
export function managerTicketCreateRouteErrorOf(managerRouteGate, route) {
  if (managerRouteGate !== true) return undefined
  const requested = typeof route === 'string' && route !== '' ? route : 'executor'
  if (requested === 'executor') return undefined
  return {
    ok: false,
    code: 'manager-ticket-route-not-allowed',
    allowed: ['executor'],
    requested,
    message: '总管面建票只允许 route="executor"（派执行者）；route=manager/self 由秘书面发起，代码级拒绝',
  }
}

// ---------------------------------------------------------------------------
// 早期版本 Chain A · A3/7：manager 默认名可恢复性（A 面）
//  ① per-ticket 缺名 ⇒ 结构化错误「必须传 manager 名」（⛔ 不猜默认名 `manager`；零落票/零 hook）；
//  ② per-chain/reuse 缺名 ⇒ 解析本工作区已注册且存活（未归档）总管；解析不到 ⇒ 结构化错误 + nextActions；
//  ③ manager-missing 失败票 ⇒ 工具结果/next 文案附 nextActions（建议名+占用检测+换 manager 重试示例）；
//     attempt2：**按现盘票状态分流** —— queued ⇒ nextActions 无换名 retry（注册/自动补派/重发），
// 仅终态票（done/needs_you/stopped）保留换名 retry 示例（`managerRecoveryOf` 传 liveTicket 给 helper）；
//  ④ ticket_retry 可选 manager（换名重试，不新增工具）。
// 派单主路径（index.js `failAssignment('manager-missing')` ⇒ 票保持 queued 而不是 failed）归 **Chain B2**，
// 本环只出《index 补差单》；A 面硬保证：**创建路径不把缺省名交给 hook、不产出 failed 票**。
// ---------------------------------------------------------------------------

/** 读 workspace 的 `managerRotation`（settings 缺失/非法 ⇒ 默认 per-chain；永不抛）。 */
async function managerRotationOfWorkspace(workspace) {
  try {
    const settings = await readWorkspaceSettings(workspace)
    return normalizeManagerRotation(settings.managerRotation)
  } catch {
    return 'per-chain'
  }
}

/* 早期版本 R7-B2 / R2-14：宿主归档会话集合 provider 已下沉
 * `host/workspace-registry.js#archivedSessionIdsOfCtx`（单一实现；不可得 ⇒ undefined 保守语义保持不变）。 */

/**
 * 总管命名事实收集（只读；全部 fail-soft）：`state`（state.managers / chains / tickets）+ 归档 seeds +
 * 宿主归档集合 + live/注册候选（`teams.managerCandidates`，供 per-chain/reuse 解析）。永不抛。
 */
async function collectManagerNamingInputOf(ctx, workspace, exec) {
  const input = { state: {}, archiveSeeds: [], candidates: [] }
  try {
    input.state = await readState(workspace)
  } catch {
    input.state = {}
  }
  try {
    input.archiveSeeds = managers.readArchiveManagerSeeds(workspace)
  } catch {
    input.archiveSeeds = []
  }
  const archivedSessionIds = archivedSessionIdsOfCtx(ctx)
  if (archivedSessionIds !== undefined) input.archivedSessionIds = archivedSessionIds
  try {
    const candidates = await managerCandidates(ctx, exec?.agent, '', { workspace })
    input.candidates = Array.isArray(candidates) ? candidates : []
  } catch {
    input.candidates = []
  }
  return input
}

/**
 * manager-missing 恢复载荷（工具结果 `nextActions` / 读侧 next 文案用）。
 * 仅在「失败票（needs_you + manager-missing）」或「queued reason=manager-missing」时返回；剔除内部 `facts` 集合。
 *
 * attempt2：**传现盘票（liveTicket）给 helper** ⇒ helper 按票状态分流——
 * queued 票 ⇒ `retryExample=''`、nextActions 不含换名 retry（走注册/自动补派/重发口径）；
 * 终态票 ⇒ 现状保留换名 retry 示例。
 */
async function managerRecoveryOf(ctx, workspace, exec, ticket, rotation) {
  const failure = managerFailureOf(ticket)
  if (failure === undefined) return undefined
  if (failure.kind !== 'failed' && failure.code !== 'manager-missing') return undefined
  const naming = await collectManagerNamingInputOf(ctx, workspace, exec)
  const actions = buildManagerMissingActions({
    ...naming,
    ticketId: typeof ticket?.id === 'string' ? ticket.id : '',
    ticket,
    rotation,
  })
  const { facts, ...rest } = actions
  return rest
}

/** 结构化错误载荷（helper plan → 工具结果；剔除内部 `facts`，保持 JSON 安全）。 */
function managerNameErrorPayloadOf(plan, workspace) {
  const rest = plan !== null && typeof plan === 'object' ? plan : {}
  return {
    ok: false,
    workspace,
    route: 'manager',
    code: rest.code,
    message: rest.message,
    rotation: rest.rotation,
    ...(rest.suggestedManagerName === undefined ? {} : { suggestedManagerName: rest.suggestedManagerName }),
    ...(Array.isArray(rest.suggestedNames) ? { suggestedNames: rest.suggestedNames } : {}),
    ...(rest.occupancy === undefined ? {} : { occupancy: rest.occupancy }),
    ...(Array.isArray(rest.nextActions) ? { nextActions: rest.nextActions } : {}),
    ...(Array.isArray(rest.candidates) ? { candidates: rest.candidates } : {}),
    ...(rest.degraded === true ? { degraded: true } : {}),
  }
}


export { managerRotationOfWorkspace, collectManagerNamingInputOf, managerRecoveryOf, managerNameErrorPayloadOf }
