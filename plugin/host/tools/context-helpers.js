// plugin/host/tools/context-helpers.js — 建票/建链上下文 helper（deliveryClass/contextRefs/scope 确认门）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （1016–1210），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { fail } from './args.js'
import { fireHook } from './hook-state.js'
import { appendEvent } from '../storage.js'
import { normalizeDeliveryClass } from '../ticket-class.js'
import * as contextRefs from '../context-refs.js'
import { scopeActivityOf } from '../idle-activation.js'

/**
 * 环 10：票类型参数归一（建票/建链工具共用单一来源）。
 *
 * - 空/未传 ⇒ `{ok:true, value:''}`（缺省＝不写字段 ⇒ 读侧类A，保守）；
 * - 'a'|'b'|'c'（大小写/空白不敏感）⇒ 归一为 A|B|C；
 * - 显式非法值 ⇒ `{ok:false, code:'superagent/invalid-args', message}`（⛔ 不静默放宽成类A）。
 *
 * @param {unknown} value 工具入参原值
 * @param {string} [field] 错误文案里的字段名
 * @returns {{ok:true, value:''|'A'|'B'|'C'}|{ok:false, code:string, message:string}}
 */
function deliveryClassParamOf(value, field = 'deliveryClass') {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return { ok: true, value: '' }
  const normalized = normalizeDeliveryClass(raw)
  if (normalized === '') {
    return {
      ok: false,
      code: 'superagent/invalid-args',
      message: `\`${field}\` 必须是 A|B|C（类A=代码/改文件票，类B=非代码只读票，类C=verifyOnly 只读验证票）；缺省=类A`,
    }
  }
  return { ok: true, value: normalized }
}

/**
 * 早期环 T：动工前必读上下文（contextRefs）
 * + 无活动 scope 创建确认门（Q12）的**工具层公共 helper**。
 *
 * 分工：
 *  - 纯逻辑/文件只读校验全部在 `host/context-refs.js`（单一来源；本层只做接线 + 事件 + 结构化返回）；
 *  - `taskContextRoot` 由 host 平面注入（`contextSettings` hook，单一来源仍 board.js#SETTINGS_RULES）——
 * 工具层**不 import 看板**（保持 早期版本 S3 架构不变量）；hook 未接线/未配置 ⇒ `''`=不启用；
 *  - 事件全部 `appendEvent`（`context/validated` / `context/missing` / `context/not-read-before-chain`），
 * 看板 events 可见；⛔ 不静默。
 */

/** 读项目设置 `taskContextRoot`（hook 未接线 ⇒ ''=不启用；fail-soft）。 */
async function taskContextRootOf(workspace) {
  const hooked = await fireHook('contextSettings', { workspace })
  if (hooked === null || typeof hooked !== 'object' || Array.isArray(hooked)) return ''
  return typeof hooked.taskContextRoot === 'string' ? hooked.taskContextRoot.trim() : ''
}

/**
 * 早期版本 D2-R2（P3 ④ 用时注入）：读映射表 config 的全文注入阈值（`contextSettings` hook 注入；
 * ⛔ 工具层不 import 看板/映射模块；未接线 ⇒ 0=不启用 ⇒ 旧行为逐字不变）。
 * @param {string} workspace
 * @returns {{inlineMaxBytes:number, inlineTotalMaxBytes:number}}
 */
async function contextInlineSettingsOf(workspace) {
  const hooked = await fireHook('contextSettings', { workspace })
  if (hooked === null || typeof hooked !== 'object' || Array.isArray(hooked)) return { inlineMaxBytes: 0, inlineTotalMaxBytes: 0 }
  const inlineMaxBytes = Number.isFinite(hooked.inlineMaxBytes) && hooked.inlineMaxBytes > 0 ? Math.floor(hooked.inlineMaxBytes) : 0
  const inlineTotalMaxBytes = Number.isFinite(hooked.inlineTotalMaxBytes) && hooked.inlineTotalMaxBytes > 0 ? Math.floor(hooked.inlineTotalMaxBytes) : 0
  return { inlineMaxBytes, inlineTotalMaxBytes }
}

/**
 * 归一 + 存在性校验一组 contextRefs（零写入；返回 `{ok,refs,entries,taskContextRoot}` 或结构化拒绝）。
 * @param {string} workspace
 * @param {unknown} rawValue
 * @param {{field?:string}} [options]
 */
async function contextRefsInputOf(workspace, rawValue, options = {}) {
  const opts = options !== null && typeof options === 'object' ? options : {}
  const normalized = contextRefs.normalizeContextRefs(rawValue, { field: opts.field ?? 'contextRefs' })
  if (normalized.ok !== true) return normalized
  const taskContextRoot = await taskContextRootOf(workspace)
  if (normalized.refs.length === 0) {
    return { ok: true, refs: [], entries: [], taskContextRoot, root: taskContextRoot === '' ? 'workspace' : 'task-context-root' }
  }
  const validated = await contextRefs.validateContextRefs({
    refs: normalized.refs,
    workspace,
    taskContextRoot,
    ...(await contextInlineSettingsOf(workspace)),
  })
  if (validated.ok !== true) {
    return {
      ok: false,
      code: validated.code ?? contextRefs.CONTEXT_REF_CODES.MISSING,
      message: validated.message,
      missing: validated.missing ?? [],
      entries: validated.entries ?? [],
      refs: normalized.refs,
      taskContextRoot,
    }
  }
  return { ok: true, refs: normalized.refs, entries: validated.entries, taskContextRoot, root: validated.root }
}

/** 落 contextRefs 相关审计事件（fail-soft：事件失败不改变门禁结果）。 */
async function appendContextEvent(workspace, kind, payload) {
  try {
    await appendEvent(workspace, { kind, ...payload })
  } catch { /* 审计 best-effort（门禁结果不变） */ }
}

/** contextRefs 创建/追加校验失败 ⇒ 结构化拒绝 + 事件（零写入）。 */
async function contextRefsRejectPayload(workspace, checked, extra = {}) {
  await appendContextEvent(workspace, contextRefs.CONTEXT_REF_EVENTS.MISSING, {
    ...contextRefs.contextEventPayload({ kind: contextRefs.CONTEXT_REF_EVENTS.MISSING, refs: checked.refs, entries: checked.entries, missing: checked.missing, workspace, taskContextRoot: checked.taskContextRoot, ...extra }),
  })
  return {
    ok: false,
    code: checked.code ?? contextRefs.CONTEXT_REF_CODES.MISSING,
    message: checked.message,
    workspace,
    ledgerUnchanged: true,
    contextRefs: checked.refs ?? [],
    missingContextRefs: (checked.missing ?? []).slice(0, 40),
    ...extra,
  }
}

/**
 * 无活动 scope 绑定的创建确认门（Q12）：由 **host hook** 执行（单一来源 scope 活动判定在
 * host/index.js#createScopeConfirmGate，复用 S 环 scopeActivityOf；⛔ 工具层不重复实现）。
 * 工具层只做接线：
 *  - hook 未接线（旧装配/工具层单测）⇒ 不拦（向后兼容；生产 apply() 必接线，新测试覆盖）；
 *  - hook 返回结构化拒绝 `scope-confirm-required`（含警告文案/活动读数）⇒ 调用方原样透出（⛔ 零写入、不派发）；
 *  - 显式确认跳过 scope ⇒ 由 host 落 `scope/skip-confirmed` 审计（链/票号 + 调用方 session + 理由；看板可见）。
 */
async function scopeConfirmGateOf(workspace, args) {
  if (args !== null && typeof args === 'object' && args.confirmSkipScope !== undefined && typeof args.confirmSkipScope !== 'boolean') {
    return { required: false, confirmed: false, invalid: true, message: 'confirmskipscope-must-boolean' }
  }
  const hooked = await fireHook('scopeConfirm', {
    workspace,
    confirmSkipScope: args !== null && typeof args === 'object' && args.confirmSkipScope === true,
    skipScopeReason: typeof args?.skipScopeReason === 'string' ? args.skipScopeReason.trim().slice(0, 300) : '',
  })
  if (hooked === undefined) return { required: false, confirmed: false }
  if (hooked !== null && typeof hooked === 'object' && hooked.ok === false) {
    return { required: true, confirmed: false, rejected: hooked, activity: hooked.activity ?? null }
  }
  return {
    required: hooked?.required === true,
    confirmed: hooked?.confirmed === true,
    activity: hooked?.activity ?? null,
    reason: typeof hooked?.reason === 'string' ? hooked.reason : '',
  }
}

/** 创建确认门拒绝体（结构化 `scope-confirm-required`；文案含用户要求原句；⛔ 零写入）。 */
function scopeConfirmRequiredPayload(workspace, gate, meta = {}) {
  const warning = '未绑定 scope，watchdog 不会监督该任务；如需继续请确认跳过 scope'
  return {
    ok: false,
    code: 'scope-confirm-required',
    needsConfirm: true,
    confirmField: 'confirmSkipScope',
    warning,
    message: `⚠️ ${warning}。当前工作区没有「进行中/排队/暂停/收口中」的 scope（reason=${gate?.activity?.reason ?? 'unknown'}）⇒ 本工具**未创建**链/票、未派发。确认要继续 ⇒ 带 \`confirmSkipScope:true\`（可选 \`skipScopeReason\` 写理由）重新调用；届时落审计事件 \`scope/skip-confirmed\`（链/票号 + 调用方 session + 理由），看板可见。建议优先用 \`superagent_scope_create\`/\`superagent_scope_update\` 登记授权范围后再建链/建票。`,
    scopeActivity: {
      reason: gate?.activity?.reason ?? null,
      openScopeCount: gate?.activity?.openScopeCount ?? 0,
      openItemCount: gate?.activity?.openItemCount ?? 0,
      unarchivedScopeCount: gate?.activity?.unarchivedScopeCount ?? 0,
      scopeIds: Array.isArray(gate?.activity?.scopeIds) ? gate.activity.scopeIds.slice(0, 20) : [],
    },
    workspace,
    ledgerUnchanged: true,
    ...meta,
  }
}

/** 显式确认跳过 scope 后落审计（Q12：链/票号 + 调用方 session + 理由）。 */
async function appendSkipScopeConfirmed(workspace, gate, meta = {}) {
  await appendContextEvent(workspace, 'scope/skip-confirmed', {
    at: new Date().toISOString(),
    warning: '未绑定 scope，watchdog 不会监督该任务',
    reason: typeof gate?.reason === 'string' ? gate.reason : '',
    ...meta,
  })
}

/** 建链前读取门禁（用途 1：全量读后再建链出工作卡，防跑歪）。 */
function contextReadGatePayloadOf(checked, coverage, meta = {}) {
  return {
    ok: false,
    code: coverage.code ?? contextRefs.CONTEXT_REF_CODES.NOT_READ_BEFORE_CHAIN,
    message: coverage.message,
    needsContextRead: true,
    contextReadField: 'contextRead',
    contextReadSchema: { refs: '全部 contextRefs（少一项=未读）', quotes: '≥1 条关键用户原话/结论' },
    requiredRefs: Array.isArray(checked?.refs) ? checked.refs : [],
    missingReads: (coverage.missing ?? []).slice(0, 40),
    quotesOk: coverage.quotesOk === true,
    ledgerUnchanged: true,
    ...meta,
  }
}


export { deliveryClassParamOf, taskContextRootOf, contextRefsInputOf, appendContextEvent, contextRefsRejectPayload, scopeConfirmGateOf, scopeConfirmRequiredPayload, contextReadGatePayloadOf }
