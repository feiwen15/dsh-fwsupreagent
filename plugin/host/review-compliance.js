// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 700–1079，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { compressionObservabilityRecord } from './compression-observability.js'
// R0/X2 [真值修正]：链清理期压缩「已记录失败」判据 + `$ref` 未解识别（单源=chain-cleanup-compression.js）。
import {
  CHAIN_CLEANUP_COMPRESSION_UNRESOLVED_CODE,
  isUnresolvedCompressionRecord,
  shouldProcessChainCleanupCompression,
} from './chain-cleanup-compression.js'
import { isObject } from './index-helpers.js'
import { injectionAddressEligibleOf } from './injection-address.js'
import { LEAD_SESSION_MISSING_CODE } from './lead-session.js'
import { GAP_REPORT_PRIORITIES } from './secretary-report.js'
import * as statusNorm from './status-normalize.js'
import * as tickets from './tickets.js'

/**
 * 纯函数：这条链还需要做总管 T1 清理吗？（幂等判断，§3.6/§5.4）
 *
 * 规则：`managerSessionId` 存在（＝链归某个总管）且还没有 `cleanup` 记录 ⇒ 需要清理；
 * 已有 `cleanup`（哪怕中断后只剩记录）⇒ **不再清理**（重启补做按记录判断，不重复注入）。
 *
 * @param {object|undefined} chainSnapshot state.json 里的 chain（或事件快照）
 * @returns {boolean}
 */
export function chainCleanupNeeded(chainSnapshot) {
  try {
    if (chainSnapshot === null || typeof chainSnapshot !== 'object') return false
    if (typeof chainSnapshot.managerSessionId !== 'string' || chainSnapshot.managerSessionId === '') return false
    return chainSnapshot.cleanup === undefined || chainSnapshot.cleanup === null
  } catch {
    return false
  }
}

/**
 * 纯函数：构造 `chain.cleanup` 记录（**先落账再动作**，§3.6）。
 *
 * @param {object} chain state.json 里的 chain
 * @param {object[]} ticketRows 该 state 的工单行（用来数 done/failed）
 * @param {string} [at] ISO 时间戳（缺省 now）
 * @returns {{at: string, mode: string, by: string,
 *   compression: {mode: 'manager-requested', confirmed: false, reason: string},
 *   summary: {chainId: string|null, status: string|null,
 *   tickets: string[], done: number, failed: number}, compressed: boolean}}
 */
export function buildChainCleanupRecord(chain, ticketRows, at = new Date().toISOString(), options = {}) {
  const ids = Array.isArray(chain?.ticketIds) ? chain.ticketIds.filter(id => typeof id === 'string' && id !== '') : []
  const rows = Array.isArray(ticketRows) ? ticketRows.filter(row => row !== null && typeof row === 'object') : []
  const viewOf = (id) => {
    const row = rows.find((item) => item.id === id)
    return row === undefined ? undefined : statusNorm.normalizeTicket(row)
  }
  let done = 0
  let failed = 0
  for (const id of ids) {
    const view = viewOf(id)
    if (!isObject(view)) continue
    if (view.status === 'done') done += 1
    // 早期环2：六态口径下「失败」= needs_you(reason∈failed/interrupted/memory-blocked)（终态等价，报告口径保留）。
    else if (view.status === 'needs_you' && statusNorm.TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.includes(view.needsYouReason)) failed += 1
  }
  const record = {
    at,
    mode: 'T1-compress',
    by: 'manager-requested',
    summary: {
      chainId: typeof chain?.id === 'string' ? chain.id : null,
      status: typeof chain?.status === 'string' ? chain.status : null,
      tickets: ids,
      done,
      failed,
    },
    // host 侧无法直接调 preset realm 的压缩：账本先记 false，注入 T1 指令后改成 'requested'（如实标注）。
    compressed: false,
    // 早期版本：T1 清理的压缩也是"总管被请求压缩"，host 观察不到 preset realm
    // 的压缩结果 ⇒ 明确标 confirmed:false + 原因（不把"已请求"冒充"已压缩"）。
    compression: {
      mode: 'manager-requested',
      confirmed: false,
      reason: 'host-cannot-observe-preset-compaction',
    },
    // 早期版本 [C]：压缩可观测口径（不可伪称 confirmed；见 host/compression-observability.js）。
    compressionObservability: compressionObservabilityRecord(null, { observed: false }),
    ...(() => {
      // 早期版本 [C·真机缺陷]：superagent_compress 的结果（preset realm 实测）写进 cleanup compression：
      // 成功 ⇒ confirmed:true/result:done/observable；失败 ⇒ result:failed + error{code,message}（不再只 confirmed:false）。
      // R0/X2 [真值修正｜2026-12-02]：`withState` 读视图不解 `$ref`（storage.js:660-668），写盘去重把
      // `lastCompression` 换成 `{$ref:'lastCompressionSuccess'}` ⇒ 改前 isObject 为真 ⇒ 把**成功**判成 failed
      // （形态 at:null + code=compaction-failed + 空 message；账本 59~61 条幻影）。未解记录 ⇒ **不据其判失败、也不伪称成功**：
      // 保持既有 `mode:manager-requested / confirmed:false / reason` 分支，只**追加** `reasonCode` 供审计。
      const last = options !== null && typeof options === 'object' && options.lastCompression !== null && typeof options.lastCompression === 'object'
        ? options.lastCompression
        : undefined
      if (last === undefined) return {}
      // 既有「传入真实对象（成功/失败）」分支逐字不变（成功/失败判据照旧）。
      if (!shouldProcessChainCleanupCompression(last)) {
        if (!isUnresolvedCompressionRecord(last)) return {}
        return {
          compression: {
            mode: 'manager-requested',
            confirmed: false,
            reason: 'host-cannot-observe-preset-compaction',
            reasonCode: CHAIN_CLEANUP_COMPRESSION_UNRESOLVED_CODE,
          },
        }
      }
      const failed = last.ok !== true
      return {
        compression: failed
          ? {
            mode: 'superagent-compress',
            confirmed: false,
            result: 'failed',
            error: {
              code: typeof last.code === 'string' && last.code !== '' ? last.code : 'compaction-failed',
              message: typeof last.message === 'string' ? last.message : '',
            },
            at: typeof last.at === 'string' ? last.at : null,
          }
          : { mode: 'superagent-compress', confirmed: true, result: 'done', at: typeof last.at === 'string' ? last.at : null },
        compressionObservability: compressionObservabilityRecord(
          failed ? { confirmed: false } : { confirmed: true },
          { observed: true },
        ),
      }
    })(),
  }
  // 早期版本 / 0.6.35 Ring4：压缩执行者上移 —— 清理触发点的压缩由 lead(root) 执行，
  // 账本记 `delegatedTo:'lead'`（可选；未传不写 ⇒ 旧形状/旧测试兼容；不伪造成功）。
  if (options !== null && typeof options === 'object' && isObject(options.delegation)) {
    record.compression = {
      ...record.compression,
      delegatedTo: 'lead',
      ...(typeof options.delegation.delegationKey === 'string' && options.delegation.delegationKey !== ''
        ? { delegationKey: options.delegation.delegationKey }
        : {}),
      ...(typeof options.delegation.delegatedAt === 'string' && options.delegation.delegatedAt !== ''
        ? { delegatedAt: options.delegation.delegatedAt }
        : {}),
      ...(typeof options.delegation.reason === 'string' && options.delegation.reason !== ''
        ? { delegationReason: options.delegation.reason }
        : {}),
    }
  }
  return record
}

// ---------------------------------------------------------------------------
// 早期版本c 审阅符合度（compliance）
// 按用户要求
// ---------------------------------------------------------------------------

// [入口语义·勿删] 0 外部引用属预期：DSH 插件入口/测试桩按名取用（早期版本盘点 g1-index §2.1），非死代码。
// 语义：入口公开常量——早期版本c 审阅符合度单条上限（items≤50/item≤300/note≤500，与 tools-main LIMITS 对齐）；删除会破坏入口契约。
/** compliance 单条上限（item ≤300、note ≤500、最多 50 条；与 tools-main.js 的 LIMITS 对齐）。 */
export const COMPLIANCE_LIMITS = Object.freeze({
  items: 50,
  item: 300,
  note: 500,
  // 早期版本 / F9-E E1：gap 行补漏上报可选字段上限（与 secretary-report.GAP_REPORT_LIMITS 同量级）。
  evidenceItem: 300,
  evidenceItems: 8,
  impact: 300,
  fix: 500,
  domain: 60,
})

/**
 * 纯函数：校验/归一化符合度表 `[{item, verdict:'met'|'gap', handling?:'blocked'|'followup', note?, evidence?, impact?, fix?, priority?, domain?}]`。
 *
 * 规则（代码级，不靠提示词）：
 *  - 链工单 approve ⇒ `compliance` 必须为**非空数组**（缺/空 ⇒ `review/compliance-required`）；
 *  - 每项 `item` 非空 ≤300、`verdict ∈ met|gap`；`gap` 必须给 `handling`；
 *  - approve 时 `gap+blocked` ⇒ `review/compliance-blocked`（本次必须修，不得放行）；
 *  - reject 时 `gap+blocked` 是正常语义（这就是打回理由），`compliance` 可为空。
 *
 * 早期版本 / F9-E E1：`gap+followup` 语义 = 进入链终态「补漏上报」段（**不再落链
 * followups**）；可选补漏字段 `evidence/impact/fix/priority/domain` 校验后随 review 落账，供报告聚合。
 *
 * @param {unknown} raw `compliance` 参数
 * @param {{required?:boolean, allowBlocked?:boolean}} [options]
 * @returns {{ok:true, items:object[]} | {ok:false, code:string, message:string, detail?:object}}
 */
export function checkCompliance(raw, options = {}) {
  const required = options.required !== false
  const allowBlocked = options.allowBlocked === true
  try {
    const invalid = (message, detail) => ({ ok: false, code: 'review/invalid-compliance', message, ...(detail === undefined ? {} : { detail }) })
    if (raw === undefined || raw === null) {
      if (!required) return { ok: true, items: [] }
      return {
        ok: false,
        code: 'review/compliance-required',
        message: '链工单 approve 必须带非空 `compliance`（逐条对照 项目计划/口径/设计稿 的符合度表）',
      }
    }
    if (!Array.isArray(raw)) return invalid('`compliance` 必须是数组（每项 {item, verdict, handling?, note?}）')
    if (required && raw.length === 0) {
      return {
        ok: false,
        code: 'review/compliance-required',
        message: '链工单 approve 必须带非空 `compliance`；空数组视为没有做符合度审阅',
      }
    }
    if (raw.length > COMPLIANCE_LIMITS.items) return invalid(`\`compliance\` 最多 ${COMPLIANCE_LIMITS.items} 项`)
    const items = []
    for (const [index, entry] of raw.entries()) {
      if (!isObject(entry)) return invalid(`compliance[${index}] 必须是对象`)
      const item = typeof entry.item === 'string' ? entry.item.trim() : ''
      if (item === '') return invalid(`compliance[${index}].item 不能为空`)
      if (item.length > COMPLIANCE_LIMITS.item) return invalid(`compliance[${index}].item 过长（最多 ${COMPLIANCE_LIMITS.item} 字符）`)
      const verdict = entry.verdict
      if (verdict !== 'met' && verdict !== 'gap') return invalid(`compliance[${index}].verdict 必须是 met|gap`)
      let handling
      if (entry.handling !== undefined && entry.handling !== null && entry.handling !== '') {
        if (entry.handling !== 'blocked' && entry.handling !== 'followup') {
          return invalid(`compliance[${index}].handling 必须是 blocked|followup`)
        }
        handling = entry.handling
      }
      if (verdict === 'gap' && handling === undefined) {
        return invalid(`compliance[${index}]（gap）必须给 handling: blocked（本次打回）|followup（进入链终态「补漏上报」，不再写 followups）`)
      }
      const note = typeof entry.note === 'string' ? entry.note.trim() : ''
      if (note.length > COMPLIANCE_LIMITS.note) return invalid(`compliance[${index}].note 过长（最多 ${COMPLIANCE_LIMITS.note} 字符）`)
      // 早期版本 / F9-E E1：补漏上报可选字段（仅 gap+followup 有意义；非法类型/超长 fail-closed）。
      let evidence
      if (entry.evidence !== undefined && entry.evidence !== null && entry.evidence !== '') {
        const list = Array.isArray(entry.evidence) ? entry.evidence : [entry.evidence]
        if (list.length > COMPLIANCE_LIMITS.evidenceItems) return invalid(`compliance[${index}].evidence 最多 ${COMPLIANCE_LIMITS.evidenceItems} 条`)
        evidence = []
        for (const rawEvidence of list) {
          if (typeof rawEvidence !== 'string') return invalid(`compliance[${index}].evidence 必须是字符串或字符串数组`)
          const text = rawEvidence.trim()
          if (text === '') continue
          if (text.length > COMPLIANCE_LIMITS.evidenceItem) return invalid(`compliance[${index}].evidence 单条过长（最多 ${COMPLIANCE_LIMITS.evidenceItem} 字符）`)
          if (!evidence.includes(text)) evidence.push(text)
        }
        if (evidence.length === 0) evidence = undefined
      }
      const impact = typeof entry.impact === 'string' ? entry.impact.trim() : ''
      if (impact.length > COMPLIANCE_LIMITS.impact) return invalid(`compliance[${index}].impact 过长（最多 ${COMPLIANCE_LIMITS.impact} 字符）`)
      const fix = typeof entry.fix === 'string' ? entry.fix.trim() : ''
      if (fix.length > COMPLIANCE_LIMITS.fix) return invalid(`compliance[${index}].fix 过长（最多 ${COMPLIANCE_LIMITS.fix} 字符）`)
      const domain = typeof entry.domain === 'string' ? entry.domain.trim() : ''
      if (domain.length > COMPLIANCE_LIMITS.domain) return invalid(`compliance[${index}].domain 过长（最多 ${COMPLIANCE_LIMITS.domain} 字符）`)
      let priority = ''
      if (entry.priority !== undefined && entry.priority !== null && entry.priority !== '') {
        const normalizedPriority = typeof entry.priority === 'string' ? entry.priority.trim().toUpperCase() : ''
        if (!GAP_REPORT_PRIORITIES.includes(normalizedPriority)) return invalid(`compliance[${index}].priority 必须是 ${GAP_REPORT_PRIORITIES.join('/')}`)
        priority = normalizedPriority
      }
      if (verdict === 'gap' && handling === 'blocked' && !allowBlocked) {
        return {
          ok: false,
          code: 'review/compliance-blocked',
          message: `compliance[${index}] 是 gap+blocked（${item}）：本次必须修复，不得 approve；改 handling=followup（进入补漏上报）或先打回`,
          detail: { index, item, note },
        }
      }
      items.push({
        item,
        verdict,
        ...(handling === undefined ? {} : { handling }),
        ...(note === '' ? {} : { note }),
        ...(evidence === undefined ? {} : { evidence }),
        ...(impact === '' ? {} : { impact }),
        ...(fix === '' ? {} : { fix }),
        ...(priority === '' ? {} : { priority }),
        ...(domain === '' ? {} : { domain }),
      })
    }
    return { ok: true, items }
  } catch (error) {
    return { ok: false, code: 'review/invalid-compliance', message: error instanceof Error ? error.message : String(error) }
  }
}

/** 早期版本 / F9-E E3：`complianceFollowupEvidenceOf` / `landComplianceFollowups` 已删除（followups 账本退役；
 * gap+followup 只记 `ticket.review.compliance`，由 `secretary-report.js#gapReportOf` 聚合为补漏上报段）。 */

// ---------------------------------------------------------------------------
// 早期版本b 链运行固定流程（Flow core）
// ---------------------------------------------------------------------------

/**
 * 创建"链运行固定流程"核心（**全依赖可注入**，便于 m8 用临时工作区单测）。
 *
 * 负责五步顺序 + 三处硬性化：
 *  - ① 测试证据门禁（`gate/tests`；`evaluateCompletion` 传 `requireEvidence+requireTests`）；
 *  - ② 审阅门（链工单 done ⇒ needs_you(review.pending)，不 done、不 advance）；
 *  - ③ 顺序戳（`ticket.flow.reportedAt/reviewedAt/chainUpdatedAt/compressedAt`）+ `advance` 守卫
 *    （done 工单没有 `reviewedAt` ⇒ `flow/order-violation` 且不推进）；
 *  - ④ 总管记忆窗口（`host/chain-memory.js`，只记最近 3 个任务）；
 *  - ⑤ 下一环（`startWorker` 最后执行，任务卡带上一环交接）。
 *
 * @param {object} deps 依赖注入（apply 传真实实现；测试传 fake）
 *   - `withState/readState/appendEvent`：状态层（必需 withState）；
 *   - `tickets/chains/workers`：纯逻辑命名空间（默认用本模块 import 的真实实现）；
 *   - `memory`：档案服务（`onTicketEnd`，可空）；`notice(kind,ticket,extra)`：通知（可空）；
 *   - `compression`：边界压缩器（可空）；
 *   - `evaluateCompletion/hashFile`：门禁与证据哈希（默认真实实现）；
 *   - `startWorker(workspace,ticket,originSessionId,parentAgent,options)`：派执行者（必需）；
 *   - `resolveMainAgent(sessionId)`：解析发起会话的 live agent（可空）；
 *   - `driver`：链驱动注入器（`createChainDriver()`，可空 ⇒ 不注入但流程仍可跑通，测试用）；
 *   - `reviewEnabled`：审阅门开关（默认 `REVIEW_ENABLED`）。
 * @returns {object} flow core（handleReport / decideReview / advance / cleanupManagerChain / enrichEvidence）
 */
// ---------------------------------------------------------------------------
// 早期版本 R4：安装门注入目标 = **lead/root（秘书面）** + role 校验
//
// 真机事故（早期， R5 approve）：`installGate.injectTarget=ba564d09…`
// = `chain.originSessionId`（链创建总管子会话），不是 lead/root；总管收到「由你执行安装」秘书面文案后
// 按边界正确拒绝。根因：旧解析优先级回落到 `chain.originSessionId` **且未校验 role**。
//
// R4 口径（scope 早期 更正）：
//  - 注入目标**必须**由校验型 lead 解析器给出（生产=`createLeadSessionResolver().resolve`：
//    state.leadSession 主源 + 回退链 + root 主会话校验 + 账本总管/执行者排除）；
//  - **role 校验**：目标不得是账本总管/执行者会话（`managers/chain.managers/tickets managerSessionId/
//    workerSessionId/attempts` 集合、`worker-*` 前缀）⇒ 违者 fail-closed **不注入**；
//  - 子会话侧（总管/执行者）fail-closed 不当真：收到安装类指令只提示转 lead（提示词面既有口径）。
//
// 早期版本 R8 覆盖 R4 的**目标选择顺序**：
//  - 先按链/票归属 origin 精确匹配（复用 `host/injection-address.js` 候选/过滤/considered；见
//    `createFlowCore#resolveSecretarySessionIdFor`），origin 命中后仍过上述 role 校验；
//  - 仅在 origin 不可解析/已归档时回退 `state.leadSession`（其次 R4 的校验型 lead resolver）并写事件留痕；
//  - ⛔ 不再「state.leadSession/最近接入 lead 首选」；裸 `chain.originSessionId` 只作为 injection-address
// 候选③b（≠链总管且过账本过滤），不会把链创建总管误当目标。
// ---------------------------------------------------------------------------

/**
 * 安装门目标 role 校验（纯函数、永不抛）：目标必须是 lead/root，⛔ 不得是账本总管/执行者会话。
 *
 * 早期版本 R2-A1：role/账本过滤**薄封装统一真源** —— 直接复用
 * `host/injection-address.js#injectionAddressEligibleOf`（其内部 = `lead-session.js#managerOrWorkerSessionIdsOf`
 * + `worker-*` 前缀；与通知侧 `notificationTargetEligibleOf` 同一基础过滤），本函数只把 code 映射为安装门
 * 既有 `role/reason` 词表（行为不变）。
 * 新增可选 `archivedSessionIds`（Set/数组/string；**行为加严**）：命中已归档 ⇒ fail-closed
 * （`role='archived'`，reason=`archived-session`）；缺省不传 ⇒ 与旧版逐字一致。
 *
 * @param {object} state
 * @param {string} sessionId
 * @param {Set<string>|string[]|string} [archivedSessionIds] 已归档会话集合（缺省 ⇒ 不排除）
 * @returns {{ok:boolean, role:string, code?:string, reason?:string}}
 */
export function installGateTargetRoleVerdictOf(state, sessionId, archivedSessionIds) {
  const id = statusNorm.textOf(sessionId)
  if (id === '') return { ok: false, role: 'unknown', code: 'install-gate/target-role-invalid', reason: 'empty-session-id' }
  // 单一真源 = injection-address（worker-* 前缀 + 账本总管/执行者集合；fail-closed、永不抛）。
  const eligible = injectionAddressEligibleOf(isObject(state) ? state : {}, id)
  if (eligible.ok !== true) {
    const code = statusNorm.textOf(eligible.code)
    if (code === 'worker-session') return { ok: false, role: 'worker', code: 'install-gate/target-role-invalid', reason: 'worker-prefix' }
    if (code === 'manager-or-worker-session') return { ok: false, role: 'manager-or-worker', code: 'install-gate/target-role-invalid', reason: 'ledger-manager-or-worker' }
    return { ok: false, role: 'unknown', code: 'install-gate/target-role-invalid', reason: code || 'role-invalid' }
  }
  // 早期版本 R2-A1：安装门**补 archived 参数**（与通知侧 `notificationTargetEligibleOf` 同层语义；
  // 缺省/空集合 ⇒ 不改变旧行为）。集合归一：Set 直接用；数组/string 过滤空值。
  const archived = archivedSessionIds instanceof Set
    ? archivedSessionIds
    : new Set((Array.isArray(archivedSessionIds) ? archivedSessionIds : (typeof archivedSessionIds === 'string' ? [archivedSessionIds] : []))
      .filter((value) => typeof value === 'string' && value.trim() !== '').map((value) => value.trim()))
  if (archived.has(id)) return { ok: false, role: 'archived', code: 'install-gate/target-role-invalid', reason: 'archived-session' }
  return { ok: true, role: 'lead/root' }
}

/**
 * 解析安装门注入目标（fail-closed）：只接受**校验型** lead 解析器结果，并通过 role 校验。
 *
 * @param {{workspace?:string, state?:object, resolveLead?:Function, archivedSessionIds?:Set<string>|string[]|string}} input
 *   `resolveLead(workspace, state)` ⇒ `{ok, sessionId, source, code?, rejected?}`（生产=leadSessionResolver.resolve）
 *   `archivedSessionIds`（早期版本 R1-15）：已归档会话集合 ⇒ role 校验加严（fail-closed）；缺省不变。
 * @returns {Promise<{ok:boolean, sessionId:string, code?:string, source?:string|null, role?:string,
 *   reason?:string, validated:boolean}>}
 */
export async function resolveInstallGateTargetSessionId(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = typeof i.workspace === 'string' ? i.workspace.trim() : ''
  const state = isObject(i.state) ? i.state : undefined
  const resolveLead = typeof i.resolveLead === 'function' ? i.resolveLead : undefined
  if (typeof resolveLead !== 'function') {
    return { ok: false, sessionId: '', code: LEAD_SESSION_MISSING_CODE, reason: 'no-lead-resolver', validated: false }
  }
  let resolved
  try {
    resolved = await resolveLead(workspace, state)
  } catch (error) {
    return { ok: false, sessionId: '', code: 'lead-session-resolve-failed', reason: String(error).slice(0, 160), validated: false }
  }
  const sessionId = statusNorm.textOf(resolved?.sessionId)
  if (resolved?.ok !== true || sessionId === '') {
    return {
      ok: false,
      sessionId: '',
      code: statusNorm.textOf(resolved?.code) || LEAD_SESSION_MISSING_CODE,
      ...(Array.isArray(resolved?.rejected) ? { rejected: resolved.rejected } : {}),
      validated: false,
    }
  }
  const role = installGateTargetRoleVerdictOf(state, sessionId, i.archivedSessionIds)
  if (role.ok !== true) {
    return { ok: false, sessionId, code: role.code, reason: role.reason, role: role.role, validated: false }
  }
  return {
    ok: true,
    sessionId,
    source: statusNorm.textOf(resolved.source) || null,
    validated: true,
    role: role.role,
  }
}
