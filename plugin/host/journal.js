/**
 * journal.js — 早期版本 / 0.6.26：最小写前意图 journal + 启动对账。
 *
 * 文件：`<workspace>/.superagent/journal.jsonl`（append-only；只写工作区 .superagent）；
 *  - 关键写操作先写 `intent`（{kind:'intent', txnId, op, target, at, payload}）；
 *  - 成功写 `commit`（{kind:'commit', txnId, at}）；失败写 `abort`（{kind:'abort', txnId, at, code}）。
 *  - 启动对账：找无 commit/abort 的 intent：
 *    · state 实际已达成 ⇒ 补写 commit（幂等）；
 *    · 未达成 ⇒ 执行单元标 needs_you(reason=interrupted)（六态口径）；链 cleanup 补发通知；archive 记录失败（trace）；
 *    · 结果写 events（kind=`journal/reconcile`）。
 *  - 边界：文件缺失/损坏 fail-soft；滚动（>1MB ⇒ journal.<ts>.jsonl，保留最近 3 个）；不改动现有 state 写成功语义。
 *
 * 零 @deepseek-ai import；IO 经 deps 注入；永不抛。
 */
import { appendFile, mkdir, readFile, rename, stat, readdir, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
// 早期环2：journal 对账写路径只写六态（needs_you(reason=interrupted)）。
import { fromTicketStatus } from './status-normalize.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

export const JOURNAL_FILE = join(SUPERAGENT_DIR, 'journal.jsonl')
export const JOURNAL_MAX_BYTES = 1024 * 1024
const JOURNAL_KEEP = 3

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

let seq = 0
/** 生成 txnId（时间 + 进程 + 序号；可读）。 */
function newTxnId(now = Date.now()) {
  seq += 1
  const suffix = Math.random().toString(36).slice(2, 8)
  return `txn-${now}-${process.pid}-${seq}-${suffix}`
}

function journalPathOf(workspace) {
  return join(workspace, JOURNAL_FILE)
}

/** 追加一行 JSON（append-only；永不抛；返回 ok）。 */
async function appendJournalLine(workspace, entry, deps = {}) {
  try {
    const path = journalPathOf(workspace)
    const appendFileFn = typeof deps.appendFile === 'function' ? deps.appendFile : appendFile
    const mkdirFn = typeof deps.mkdir === 'function' ? deps.mkdir : mkdir
    await mkdirFn(dirname(path), { recursive: true })
    // 先轮转（若上一轮文件已 >1MB），再 append 新行——保证 journal.jsonl 始终存在且可继续追加。
    await maybeRotate(workspace, deps)
    await appendFileFn(path, `${JSON.stringify(entry)}\n`, 'utf8')
    return { ok: true, path }
  } catch (error) {
    ;(typeof deps.trace === 'function' ? deps.trace : () => {})(`journal append failed: ${String(error)}`)
    return { ok: false, code: 'journal-append-failed', message: String(error) }
  }
}

/** 滚动：>1MB ⇒ 改名 journal.<ts>.jsonl，保留最近 3 个（更旧的删除——仅限 journal 轮转文件）。 */
async function maybeRotate(workspace, deps = {}) {
  try {
    const path = journalPathOf(workspace)
    const statFn = typeof deps.stat === 'function' ? deps.stat : stat
    const info = await statFn(path)
    if (!info || info.size <= JOURNAL_MAX_BYTES) return { rotated: false }
    const ts = new Date().toISOString().replace(/[:.]/g, '-')
    const renameFn = typeof deps.rename === 'function' ? deps.rename : rename
    await renameFn(path, join(workspace, SUPERAGENT_DIR, `journal.${ts}.jsonl`))
    const readdirFn = typeof deps.readdir === 'function' ? deps.readdir : readdir
    const unlinkFn = typeof deps.unlink === 'function' ? deps.unlink : unlink
    const dir = join(workspace, SUPERAGENT_DIR)
    const files = (await readdirFn(dir)).filter((name) => /^journal\..+\.jsonl$/.test(name)).sort()
    while (files.length > JOURNAL_KEEP) {
      const oldest = files.shift()
      try { await unlinkFn(join(dir, oldest)) } catch { /* best-effort */ }
    }
    ;(typeof deps.trace === 'function' ? deps.trace : () => {})(`journal rotated -> journal.${ts}.jsonl`)
    return { rotated: true, file: `journal.${ts}.jsonl` }
  } catch (error) {
    ;(typeof deps.trace === 'function' ? deps.trace : () => {})(`journal rotate failed: ${String(error)}`)
    return { rotated: false, error: String(error) }
  }
}

/** 写 intent（返回 txnId；失败也返回可继续的 txnId）。 */
export async function beginIntent(workspace, op, target = {}, payload = {}, deps = {}) {
  const txnId = textOf(payload?.txnId) || newTxnId()
  const at = typeof deps.now === 'function' ? deps.now() : new Date().toISOString()
  const entry = { kind: 'intent', txnId, op: textOf(op), target: isObject(target) ? target : {}, payload: isObject(payload) ? payload : {}, at }
  const written = await appendJournalLine(workspace, entry, deps)
  return { ok: written.ok, txnId, entry }
}

/** 写 commit / abort。 */
export async function finishIntent(workspace, txnId, kind = 'commit', extra = {}, deps = {}) {
  const at = typeof deps.now === 'function' ? deps.now() : new Date().toISOString()
  const entry = { kind: kind === 'abort' ? 'abort' : 'commit', txnId, at, ...(isObject(extra) ? extra : {}) }
  return appendJournalLine(workspace, entry, deps)
}

/** 读 journal 行（缺失/损坏行 fail-soft 跳过）。 */
export async function readJournal(workspace, deps = {}) {
  try {
    const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
    const raw = await readFileFn(journalPathOf(workspace), 'utf8')
    const entries = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed === '') continue
      try {
        const parsed = JSON.parse(trimmed)
        if (isObject(parsed) && typeof parsed.kind === 'string') entries.push(parsed)
      } catch {
        /* 损坏行跳过（fail-soft） */
      }
    }
    return entries
  } catch {
    return []
  }
}

/** 找出无 commit/abort 的 intent（保持原顺序）。 */
export function pendingIntentsOf(entries) {
  const done = new Set()
  for (const entry of entries) {
    if (entry.kind === 'commit' || entry.kind === 'abort') done.add(textOf(entry.txnId))
  }
  return entries.filter((entry) => entry.kind === 'intent' && !done.has(textOf(entry.txnId)))
}

/**
 * 启动对账（幂等；永不抛）。
 * @param {{workspace:string, deps:object}} input deps: readState, withState, ticketsNs, appendEvent, notify, trace, now, fileExists?
 * @returns {Promise<{ok:boolean, pending:number, committed:string[], interrupted:string[], notified:string[], failed:number}>}
 */
export async function reconcileJournal(input = {}) {
  const workspace = textOf(input.workspace)
  const deps = isObject(input.deps) ? input.deps : {}
  const trace = typeof deps.trace === 'function' ? deps.trace : () => {}
  const summary = { ok: true, pending: 0, committed: [], interrupted: [], notified: [], failed: 0 }
  try {
    if (workspace === '') return { ...summary, ok: false, code: 'no-workspace' }
    const entries = await readJournal(workspace, deps)
    const pending = pendingIntentsOf(entries)
    summary.pending = pending.length
    if (pending.length === 0) return summary
    const state = typeof deps.readState === 'function' ? await deps.readState(workspace) : undefined
    const at = typeof deps.now === 'function' ? deps.now() : new Date().toISOString()
    for (const intent of pending) {
      const txnId = textOf(intent.txnId)
      try {
        if (intent.op === 'ticket.transition') {
          const ticketId = textOf(intent.target?.ticketId)
          const to = textOf(intent.target?.to)
          const ticket = isObject(state?.tickets) ? state.tickets[ticketId] : undefined
          if (isObject(ticket) && fromTicketStatus(ticket.status) === fromTicketStatus(to)) {
            await finishIntent(workspace, txnId, 'commit', { at, reconciled: true }, deps)
            summary.committed.push(txnId)
            trace(`journal reconcile ${txnId}: ticket ${ticketId} 已达成 ${to} ⇒ commit`)
            continue
          }
          // 未达成 ⇒ 标 interrupted（仅 running/queued 才动，避免误改终态）
          if (isObject(ticket) && ['running', 'queued'].includes(fromTicketStatus(ticket.status)) && typeof deps.withState === 'function' && deps.ticketsNs?.transition) {
            await deps.withState(workspace, (live) => {
              const row = isObject(live?.tickets) ? live.tickets[ticketId] : undefined
              if (!isObject(row) || !['running', 'queued'].includes(fromTicketStatus(row.status))) return false
              // 六态口径：未达成的执行中票 ⇒ needs_you(reason=interrupted)；保留原 result/attempts 证据。
              deps.ticketsNs.transition(live, row, 'needs_you', { needsYouReason: 'interrupted', reason: 'journal-reconcile' })
              return true
            })
            summary.interrupted.push(ticketId)
            trace(`journal reconcile ${txnId}: ticket ${ticketId} 未达成 ${to} ⇒ needs_you(interrupted)`)
          }
          await finishIntent(workspace, txnId, 'abort', { at, reconciled: true, reason: 'unachieved' }, deps)
          continue
        }
        if (intent.op === 'chain.cleanup') {
          const chainId = textOf(intent.target?.chainId)
          const chain = isObject(state?.chains) ? state.chains[chainId] : undefined
          if (isObject(chain) && isObject(chain.cleanup)) {
            await finishIntent(workspace, txnId, 'commit', { at, reconciled: true }, deps)
            summary.committed.push(txnId)
            trace(`journal reconcile ${txnId}: chain ${chainId} cleanup 已达成 ⇒ commit`)
          } else if (typeof deps.notify === 'function') {
            await deps.notify(chainId, { text: `journal 对账：链 ${chainId} 的 cleanup 意图未达成（可能进程中断），请检查链状态/清理。` })
            summary.notified.push(chainId)
            await finishIntent(workspace, txnId, 'abort', { at, reconciled: true, reason: 'cleanup-unachieved' }, deps)
          }
          continue
        }
        if (intent.op === 'archive.write') {
          const path = textOf(intent.target?.path)
          const exists = typeof deps.fileExists === 'function' ? await deps.fileExists(path) : true
          await finishIntent(workspace, txnId, exists ? 'commit' : 'abort', { at, reconciled: true }, deps)
          if (exists) summary.committed.push(txnId)
          else summary.failed += 1
          continue
        }
        // 未知 op：保守 abort（避免永久悬挂）
        await finishIntent(workspace, txnId, 'abort', { at, reconciled: true, reason: 'unknown-op' }, deps)
        summary.failed += 1
      } catch (error) {
        summary.failed += 1
        trace(`journal reconcile ${txnId} failed: ${String(error)}`)
      }
    }
    if (typeof deps.appendEvent === 'function') {
      try {
        await deps.appendEvent(workspace, { kind: 'journal/reconcile', pending: summary.pending, committed: summary.committed.length, interrupted: summary.interrupted, notified: summary.notified, failed: summary.failed, at })
      } catch { /* best-effort */ }
    }
    trace(`journal reconcile: pending=${summary.pending} committed=${summary.committed.length} interrupted=${summary.interrupted.length} notified=${summary.notified.length} failed=${summary.failed}`)
    return summary
  } catch (error) {
    trace(`journal reconcile internal: ${String(error)}`)
    return { ...summary, ok: false, code: 'internal', message: String(error) }
  }
}
