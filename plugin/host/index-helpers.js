// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 647–698，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { normalizeReportVerifiedReadings } from './verified-readings.js'

/** Project root from a worker workspace dir: strip `/worktrees/<ticket>`. */
export function projectRootOf(dir) {
  if (typeof dir !== 'string' || dir === '') return undefined
  const parts = dir.split(/[\\/]+/)
  const index = parts.indexOf('worktrees')
  if (index > 0) return parts.slice(0, index).join('\\')
  return undefined
}

/**
 * Map a worker report to a ticket transition target（早期环2 六态口径）：
 *  - waiting/blocked ⇒ `needs_you` + reason `user-question`（执行者提问/待用户回答）；
 *  - done ⇒ `done`；
 *  - failed ⇒ `needs_you` + reason `failed`（旧 failed 统一并入 needs_you）。
 * @returns {{to:'needs_you'|'done'|'paused'|'stopped', reason?:string}|undefined}
 */
export function reportTarget(report) {
  if (report.state === 'waiting' || report.state === 'blocked') return { to: 'needs_you', reason: 'user-question' }
  if (report.state === 'done') return { to: 'done' }
  if (report.state === 'failed') return { to: 'needs_you', reason: 'failed' }
  return undefined
}

/** Group report fields into the ticket's result object. */
export function reportResult(report) {
  // Keep 状态.md/看板 readable: first paragraph, ≤300 chars (M2.5 收尾口径).
  const summarize = (text) => {
    if (typeof text !== 'string') return ''
    const first = text.split(/\n{2,}/)[0].replace(/\s+/g, ' ').trim()
    return first.length > 300 ? `${first.slice(0, 299)}…` : first
  }
  const out = { summary: summarize(report.summary) }
  if (Array.isArray(report.files)) out.files = report.files
  if (Array.isArray(report.tests)) out.tests = report.tests
  if (Array.isArray(report.evidence)) out.evidence = report.evidence
  if (Array.isArray(report.nextSteps)) out.nextSteps = report.nextSteps
  // F11/R3：已核实清单（去重/≤20/每条≤240；未提供 ⇒ 不写字段；提供但全无效 ⇒ 如实空数组）。
  const verifiedReadings = normalizeReportVerifiedReadings(report.verifiedReadings)
  if (verifiedReadings !== undefined) out.verifiedReadings = verifiedReadings
  if (typeof report.question === 'string' && report.question !== '') out.question = report.question
  out.reportedAt = new Date().toISOString()
  return out
}

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
export const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== ''
export const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))

// ---------------------------------------------------------------------------
// 早期版本总管职位：纯函数（导出供测试直接断言；不碰 ctx / 不写盘）
// 设计稿 §3.6（链结束 T1 清理）+ §3.0（两级派单）
// ---------------------------------------------------------------------------
