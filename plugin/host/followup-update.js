import { textOf } from './status-normalize.js'
/**
 * followup-update.js — 早期版本 / 0.6.31 Ring1 ⑫


 *
 * 顶层 followup（`state.followups`）triage 写入的**纯逻辑**（无 IO / 无 ctx）：
 *  - 按 id 找行（只碰顶层数组；链内 id 由工具层委托 `chain-followups.updateFollowup`）；
 *  - 可更新 `status`（枚举 pending|scheduled|done|dismissed）、`needsUser`、`disposition`/`suggestedBatch`、
 *    `evidence`（路径数组）、`note`（**追加**不覆盖）；
 *  - **幂等**：同状态/同字段值 ⇒ no-op（调用方不发事件）；
 *  - 结构化错误：`followup/not-found`、`followup/invalid-status`、`followup/invalid`。
 *
 * 与链内 followup 的差异（有意）：
 *  - 顶层行 `evidence` 是**路径数组**（链内是字符串；迁移行可能仍是字符串 ⇒ 更新时归一为数组）；
 *  - 顶层 status 多一个 `dismissed`（用户/总管明确撤销/忽略）；done/dismissed 视为终态：
 *    `needsUser` 清空、`disposition` 缺省补 `done`（保持看板 triage 计数一致）。
 *
 * 早期版本 / 0.6.39 Ring2 C4：写入时**清 `triagePending` 残留** ——
 * 终态（done/dismissed）或已给 `disposition` 的行不再是「待分诊」；本处即时清（维护期另清，见
 * followups-maintenance.clearTriagedTriagePending），避免看板幽灵计数。
 */

/** 顶层 followup 可写状态枚举（法定值）。 */
export const TOP_LEVEL_FOLLOWUP_STATUSES = Object.freeze(['pending', 'scheduled', 'done', 'dismissed'])

/** 顶层 followup triage 处置枚举（与链内一致）。 */
export const TOP_LEVEL_FOLLOWUP_DISPOSITIONS = Object.freeze(['done', 'scheduled', 'escalated'])

/** 视为「终态」的顶层状态（needsUser 清空 / 30 天归档口径）。 */
const TERMINAL_FOLLOWUP_STATUSES = Object.freeze(['done', 'dismissed'])

/** 上限（与 chain-followups.FOLLOWUP_LIMITS 同数量级；防模型一次写入过大）。 */
export const FOLLOWUP_UPDATE_LIMITS = Object.freeze({
  suggestedBatch: 200,
  note: 500,
  evidenceItems: 50,
  evidenceItem: 500,
  id: 120,
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const fail = (code, message) => ({ ok: false, code, message })

/**
 * 早期版本 R5：not-found 时按
 * `migratedFrom` 与旧 id 形态（`F-` 旧前缀 ⇄ `FU` 新前缀）反查候选 id（**只读**、fail-soft、⛔ 不写账本/不发事件）。
 *
 * 背景：链终态迁移把旧 id（日期式 followup 号）的编号段改为顶层序号（`chain-followups.migrateFollowupsToTopLevel` /
 * `followups-maintenance` 写 `migratedFrom`）⇒ 用旧 id 调 `followup_update` 只回 not-found，调用方无法改对。
 * 本函数只给 `suggestedId`（仍返回原 `followup/not-found`；⛔ 不自动改名解析/不静默改账本）。
 *
 * 早期版本 R4：改 export —— 链内 `chain-followups.updateFollowup`
 * not-found 反查**复用本单一实现**（⛔ 不复制第二套）。
 *
 * @param {object[]} rows `state.followups`（只读；链内调用传 `chain.followups`）
 * @param {string} id 未找到的 id
 * @returns {string[]} 候选 id（`migratedFrom` 命中优先，其次旧/新形态映射）
 */
export function suggestedFollowupIdsOf(rows, id) {
  const list = Array.isArray(rows) ? rows : []
  const candidates = []
  const push = (value) => {
    const text = textOf(value)
    if (text === '' || text === id || candidates.includes(text)) return
    candidates.push(text)
  }
  // ① 迁移行保留 `migratedFrom`（旧 id ⇒ 新 id）。
  for (const row of list) {
    if (isObject(row) && textOf(row.migratedFrom) === id) push(row.id)
  }
  // ② 旧 id 形态映射（`F-` 旧前缀 ⇄ `FU` 新前缀）：同源行本身是旧/新形态之一（或 migratedFrom 记录该形态）。
  const mapped = id.startsWith('FU-') ? `F-${id.slice(3)}` : (id.startsWith('F-') ? `FU-${id.slice(2)}` : '')
  if (mapped !== '') {
    for (const row of list) {
      if (!isObject(row)) continue
      const rowId = textOf(row.id)
      if (rowId === mapped || textOf(row.migratedFrom) === mapped) push(rowId)
    }
  }
  return candidates
}

/** 归一化 evidence：字符串（兼容迁移行，按换行/逗号拆）或数组 ⇒ 去重路径数组。 */
function normalizeEvidencePaths(value) {
  if (value === undefined || value === null || value === '') return undefined
  const rawItems = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/[\n,]/) : undefined)
  if (rawItems === undefined) return undefined
  const out = []
  for (const item of rawItems) {
    if (typeof item !== 'string') return { error: '`evidence` 必须是文件路径字符串数组' }
    const text = item.trim()
    if (text === '') continue
    if (text.length > FOLLOWUP_UPDATE_LIMITS.evidenceItem) return { error: `\`evidence\` 单项过长（最多 ${FOLLOWUP_UPDATE_LIMITS.evidenceItem} 字符）` }
    if (!out.includes(text)) out.push(text)
  }
  if (out.length > FOLLOWUP_UPDATE_LIMITS.evidenceItems) return { error: `\`evidence\` 项数过多（最多 ${FOLLOWUP_UPDATE_LIMITS.evidenceItems}）` }
  return out
}

/** 把行现有 evidence 归一为数组（字符串/数组/缺失）。 */
export function evidenceArrayOf(row) {
  const normalized = normalizeEvidencePaths(isObject(row) ? row.evidence : undefined)
  if (normalized === undefined || Array.isArray(normalized)) return Array.isArray(normalized) ? normalized : []
  return []
}

/**
 * 早期版本 / 0.6.38 Ring2：本次 patch 是否「办结」请求
 *（`disposition=done` 或 `status=done`；链内/顶层同口径，⛔ 不看 dismissed）。
 */
export function isFollowupDoneRequestOf(patch = {}) {
  const p = isObject(patch) ? patch : {}
  return p.disposition === 'done' || p.status === 'done'
}

/**
 * 行 evidence 是否为空：顶层=路径数组（空/无不含有效字符串）、链内=字符串（trim 空）；
 * 其它形态（数字/对象）一律按空处理（保守告警，不假装有证据）。
 */
export function followupRowEvidenceEmpty(row) {
  const value = isObject(row) ? row.evidence : undefined
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item.trim() !== '').length === 0
  if (typeof value === 'string') return value.trim() === ''
  return true
}

/**
 * 早期版本 / 0.6.38 Ring2：`disposition=done` 但 followup 无 evidence ⇒ fail-soft warning。
 *
 * 口径：只提示、不阻断（调用方返回 `ok:true` + `warning`，状态照常迁移）；带 evidence 或非 done ⇒ undefined。
 * 顶层/链内共用本函数（evidence 形态两种都认）。
 *
 * @param {{status?:string, disposition?:string, row?:object}} [options]
 * @returns {{code:string, message:string}|undefined}
 */
export function followupEvidenceWarningOf(options = {}) {
  const o = isObject(options) ? options : {}
  if (isFollowupDoneRequestOf({ status: o.status, disposition: o.disposition }) !== true) return undefined
  if (followupRowEvidenceEmpty(o.row) !== true) return undefined
  return {
    code: 'followup/evidence-missing',
    message: 'disposition=done 但 followup 无 evidence：已按 fail-soft 办结（ok:true，不阻断）；建议补证据文件路径（superagent_followup_update evidence:[...]）或在 note 写明依据。',
  }
}

/**
 * 纯函数：更新顶层 followup 行。
 *
 * @param {object[]} rows `state.followups`（就地更新目标行）
 * @param {{id:string, status?:string, needsUser?:boolean, disposition?:string, suggestedBatch?:string,
 *   evidence?:string[]|string, note?:string, by?:string, now?:string, reason?:string}} patch
 * @returns {{ok:true, row:object, changed:boolean, noop:boolean, fromStatus:string, toStatus:string,
 *   changedFields:string[], by:string, at:string, reason:string, evidenceUpdated:string[]|undefined}
 *   | {ok:false, code:string, message:string}}
 */
export function updateTopLevelFollowup(rows, patch = {}) {
  try {
    const p = isObject(patch) ? patch : {}
    const id = textOf(p.id)
    if (id === '') return fail('followup/invalid', '`id` 不能为空')
    if (id.length > FOLLOWUP_UPDATE_LIMITS.id) return fail('followup/invalid', `\`id\` 过长（最多 ${FOLLOWUP_UPDATE_LIMITS.id} 字符）`)
    if (!Array.isArray(rows)) return fail('followup/not-found', `followup ${id} 不存在（顶层 state.followups 为空）`)
    const row = rows.find((item) => isObject(item) && item.id === id)
    if (!isObject(row)) {
      // 早期版本 R5/N6：fail-soft 建议（只读反查；仍返回原 followup/not-found，⛔ 不自动改 id/不写账本）。
      const suggestions = suggestedFollowupIdsOf(rows, id)
      return {
        ...fail('followup/not-found', `followup ${id} 不存在（顶层 state.followups 无此 id）`),
        ...(suggestions.length === 0 ? {} : { suggestedId: suggestions[0] }),
        ...(suggestions.length > 1 ? { suggestedIds: suggestions } : {}),
      }
    }

    // ---- 参数校验（结构化错误）----
    let status
    if (p.status !== undefined && p.status !== null && p.status !== '') {
      if (typeof p.status !== 'string' || !TOP_LEVEL_FOLLOWUP_STATUSES.includes(p.status)) {
        return fail('followup/invalid-status', `\`status\` 必须是 ${TOP_LEVEL_FOLLOWUP_STATUSES.join('|')}`)
      }
      status = p.status
    }
    let disposition
    if (p.disposition !== undefined && p.disposition !== null && p.disposition !== '') {
      if (typeof p.disposition !== 'string' || !TOP_LEVEL_FOLLOWUP_DISPOSITIONS.includes(p.disposition)) {
        return fail('followup/invalid', `\`disposition\` 必须是 ${TOP_LEVEL_FOLLOWUP_DISPOSITIONS.join('|')}`)
      }
      disposition = p.disposition
    }
    let needsUser
    if (p.needsUser !== undefined && p.needsUser !== null) {
      if (typeof p.needsUser !== 'boolean') return fail('followup/invalid', '`needsUser` 必须是布尔值')
      needsUser = p.needsUser
    }
    let suggestedBatch
    if (p.suggestedBatch !== undefined && p.suggestedBatch !== null) {
      if (typeof p.suggestedBatch !== 'string') return fail('followup/invalid', '`suggestedBatch` 必须是字符串')
      const batch = p.suggestedBatch.trim()
      if (batch.length > FOLLOWUP_UPDATE_LIMITS.suggestedBatch) return fail('followup/invalid', `\`suggestedBatch\` 过长（最多 ${FOLLOWUP_UPDATE_LIMITS.suggestedBatch} 字符）`)
      suggestedBatch = batch
    }
    let evidence
    if (p.evidence !== undefined && p.evidence !== null && p.evidence !== '') {
      const normalized = normalizeEvidencePaths(p.evidence)
      if (isObject(normalized) && typeof normalized.error === 'string') return fail('followup/invalid', normalized.error)
      evidence = normalized
    }
    let note
    if (p.note !== undefined && p.note !== null && p.note !== '') {
      if (typeof p.note !== 'string') return fail('followup/invalid', '`note` 必须是字符串')
      note = p.note.trim()
      if (note.length > FOLLOWUP_UPDATE_LIMITS.note) return fail('followup/invalid', `\`note\` 过长（最多 ${FOLLOWUP_UPDATE_LIMITS.note} 字符）`)
    }

    const by = textOf(p.by) || 'unknown'
    const at = textOf(p.now) || new Date().toISOString()
    const reason = typeof p.reason === 'string' ? p.reason.trim() : ''
    const fromStatus = textOf(row.status) || 'pending'
    const fromTerminal = TERMINAL_FOLLOWUP_STATUSES.includes(fromStatus)
    const changedFields = []
    let evidenceUpdated

    // ---- 应用字段（先算后写：失败/非法时不留半改）----
    const statusChanged = status !== undefined && status !== fromStatus
    if (statusChanged) {
      row.status = status
      changedFields.push('status')
    }
    if (disposition !== undefined) {
      if (row.disposition !== disposition) { row.disposition = disposition; changedFields.push('disposition') }
      if (disposition === 'done' && !TERMINAL_FOLLOWUP_STATUSES.includes(textOf(row.status))) {
        row.status = 'done'
        changedFields.push('status')
      } else if (disposition === 'scheduled' && textOf(row.status) !== 'scheduled' && textOf(row.status) !== 'done' && textOf(row.status) !== 'dismissed') {
        row.status = 'scheduled'
        changedFields.push('status')
      } else if (disposition === 'escalated' && row.needsUser !== true) {
        row.needsUser = true
        changedFields.push('needsUser')
      }
    }
    /**
     * 早期版本 R4：**done/dismissed 路径统一同事务清 `needsUser`+`disposition`**
     * （真机：`followup_update(status:done)` 后仍 needsUser:true/disposition:escalated，
     * 看板「待你裁定」一直显示）。
     *  - 终态（done/dismissed）⇒ **无条件**清 `needsUser`、`disposition` 归一为 `done`（含本次显式传
     *    `disposition:escalated` 的冲突组合；状态迁移优先于旧 triage 处置）；
     *  - 非终态 ⇒ 保持原语义（显式 disposition=escalated ⇒ needsUser:true；显式 needsUser 可改）。
     * 幂等：同状态/同字段值重复调用 ⇒ 零变化（completedAt 只在缺失时补一次）。
     */
    const terminalNow = TERMINAL_FOLLOWUP_STATUSES.includes(textOf(row.status) || 'pending')
    if (terminalNow) {
      if (row.needsUser !== undefined) { delete row.needsUser; changedFields.push('needsUser') }
      if (textOf(row.disposition) !== 'done') { row.disposition = 'done'; changedFields.push('disposition') }
      // 幂等口径：**只有本次写入确有变化（状态迁移/终态簿记归一等）才补 completedAt**；
      // 已是终态且字段已干净的同状态 no-op 调用保持零变化（既有 m34-25 口径）。
      const terminalTransition = statusChanged || fromTerminal !== true || changedFields.length > 0
      if (row.completedAt === undefined && terminalTransition) { row.completedAt = at; changedFields.push('completedAt') }
    } else if (needsUser !== undefined && row.needsUser !== needsUser) {
      row.needsUser = needsUser
      changedFields.push('needsUser')
    }
    if (suggestedBatch !== undefined && (row.suggestedBatch ?? '') !== suggestedBatch) {
      row.suggestedBatch = suggestedBatch
      changedFields.push('suggestedBatch')
    }
    if (evidence !== undefined) {
      const before = Array.isArray(row.evidence) ? row.evidence : (textOf(row.evidence) !== '' ? [row.evidence] : [])
      const same = before.length === evidence.length && before.every((item, index) => item === evidence[index])
      if (!same) {
        row.evidence = evidence
        evidenceUpdated = evidence
        changedFields.push('evidence')
      }
    }
    if (note !== undefined) {
      const previousNote = typeof row.note === 'string' ? row.note : ''
      if (!previousNote.split('\n').includes(note)) {
        row.note = previousNote === '' ? note : `${previousNote}\n${note}`
        changedFields.push('note')
      }
    }
    if (p.reason !== undefined && textOf(p.reason) !== '' && row.lastReason !== reason) {
      row.lastReason = reason
      changedFields.push('lastReason')
    }
    // 早期版本 / 0.6.39 Ring2 C4：**已 triage / 已终态 ⇒ 清 `triagePending` 残留**
    // （旧版只写不清：真机 36 行幽灵——28 行终态、8 行已给 disposition）。口径与维护期
    // `followups-maintenance.isTriagePendingEffective` 一致：终态(done/dismissed) 或已给 disposition ⇒ 非待分诊。
    // ⚠️ 只在**本次写入确有变化**时清（`changedFields.length > 0`）：同状态 no-op 调用必须保持幂等
    // （既有 m34-25 口径：no-op 不发事件/不改账本）；纯终态残留由维护期 clearTriagedTriagePending 清。
    if (row.triagePending === true && changedFields.length > 0) {
      const statusNow = textOf(row.status) || 'pending'
      const terminalNow = TERMINAL_FOLLOWUP_STATUSES.includes(statusNow)
      const triagedNow = textOf(row.disposition) !== ''
      if (terminalNow || triagedNow) {
        delete row.triagePending
        changedFields.push('triagePending')
      }
    }

    const changed = changedFields.length > 0
    if (changed) {
      row.updatedAt = at
      row.updatedBy = by
    }
    return {
      ok: true,
      row,
      changed,
      noop: !changed,
      fromStatus,
      toStatus: textOf(row.status) || fromStatus,
      changedFields,
      by,
      at,
      reason,
      ...(evidenceUpdated === undefined ? {} : { evidenceUpdated }),
    }
  } catch (error) {
    return fail('followup/invalid', error instanceof Error ? error.message : String(error))
  }
}
