/**
 * attention-subject.js — 早期版本 / F9-D R2
 *
 * **「同一对象只报一次」的 subject 键 / 去重视图单一来源（纯函数叶子）**。
 *
 * 背景（环计划 §D2 ①）：watchdog 告警（`state.watchdog.alerts`）与分层升级（`state.escalations`）
 * 是两本各自如实的账本，但同一个对象（票/链）可能同时命中两边 ⇒ 注入侧会「双报」。本文件只提供
 * **只读** subject 键与合并计划：账本/事件不合并、不删行（`needsAttentionOf` 仍按原五来源计数）。
 *
 * 口径（写死）：
 *  - subject 键优先级：`ticketId` > `chainId` > `sessionId`；都没有 ⇒ `''`（**不参与去重**，避免误合并
 * 无对象引用的 followup/通知行）；
 *  - 消费方：`needs-attention.js`（单视图 `subjects` 派生 + re-export 本文件函数）/
 *    `watchdog-runner.js`（扫描注入成功后的 subject 集合）/ `escalation.js`（同轮跳过重复注入）。
 *  - 纯函数约束：零 IO、零副作用、不修改入参、永不抛；只 import `status-normalize.js#textOf`（叶子）。
 *
 * ⛔ 本文件不写 state、不新增状态值/事件 kind/settings 键；⛔ 不把合并当删除。
 */

import { textOf } from './status-normalize.js'

/** subject 键前缀（稳定字符串；画面/审计可读）。 */
export const ATTENTION_SUBJECT_PREFIX = Object.freeze({
  TICKET: 'ticket',
  CHAIN: 'chain',
  SESSION: 'session',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/**
 * 单行（watchdog 告警 / escalation 行 / needsAttention item）的 subject 键。
 * 无对象引用 ⇒ `''`（调用方据此**不参与**去重；⛔ 不按标题/文案猜对象）。
 * @param {unknown} row
 * @returns {string} `ticket:<id>` | `chain:<id>` | `session:<id>` | ''
 */
export function attentionSubjectKeyOf(row) {
  const i = isObject(row) ? row : {}
  const ticketId = textOf(i.ticketId)
  if (ticketId !== '') return `${ATTENTION_SUBJECT_PREFIX.TICKET}:${ticketId}`
  const chainId = textOf(i.chainId)
  if (chainId !== '') return `${ATTENTION_SUBJECT_PREFIX.CHAIN}:${chainId}`
  const sessionId = textOf(i.sessionId)
  if (sessionId !== '') return `${ATTENTION_SUBJECT_PREFIX.SESSION}:${sessionId}`
  return ''
}

/**
 * 一组行的 subject 键集合（有序、去重；供注入去重 Set 用）。
 * @param {unknown} rows
 * @returns {string[]}
 */
export function attentionSubjectKeysOf(rows) {
  const out = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = attentionSubjectKeyOf(row)
    if (key !== '' && !out.includes(key)) out.push(key)
  }
  return out
}

/**
 * **同 subject 双来源合并计划**（单一只读视图；⛔ 不删任何行）。
 *
 * @param {{alertRows?:unknown, escalationRows?:unknown}} [input]
 * @returns {{subjects:Array<{key:string,sources:string[],alertKeys:string[],escalationKeys:string[],
 *   alertCount:number,escalationCount:number}>,
 *   duplicateSubjectKeys:string[], subjectCount:number, duplicateSubjectCount:number}}
 */
export function attentionDedupPlanOf(input = {}) {
  const i = isObject(input) ? input : {}
  const alerts = Array.isArray(i.alertRows) ? i.alertRows : []
  const escalations = Array.isArray(i.escalationRows) ? i.escalationRows : []
  const byKey = new Map()
  const push = (row, source) => {
    const key = attentionSubjectKeyOf(row)
    if (key === '') return
    let entry = byKey.get(key)
    if (entry === undefined) {
      entry = { key, sources: [], alertKeys: [], escalationKeys: [] }
      byKey.set(key, entry)
    }
    if (!entry.sources.includes(source)) entry.sources.push(source)
    const rowKey = textOf(row?.key) || textOf(row?.id)
    const bucket = source === 'watchdog' ? entry.alertKeys : entry.escalationKeys
    if (rowKey !== '' && !bucket.includes(rowKey)) bucket.push(rowKey)
  }
  try {
    for (const row of alerts) push(row, 'watchdog')
    for (const row of escalations) push(row, 'escalations')
  } catch {
    /* fail-soft：返回已归并部分（不抛） */
  }
  const subjects = [...byKey.values()]
    .map((entry) => ({
      key: entry.key,
      sources: entry.sources.slice().sort(),
      alertKeys: entry.alertKeys.slice(0, 20),
      escalationKeys: entry.escalationKeys.slice(0, 20),
      alertCount: entry.alertKeys.length,
      escalationCount: entry.escalationKeys.length,
    }))
    .sort((left, right) => left.key.localeCompare(right.key))
  const duplicateSubjectKeys = subjects.filter((row) => row.sources.length > 1).map((row) => row.key)
  return {
    subjects,
    duplicateSubjectKeys,
    subjectCount: subjects.length,
    duplicateSubjectCount: duplicateSubjectKeys.length,
  }
}
