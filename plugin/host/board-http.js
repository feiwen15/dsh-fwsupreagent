/**
 * board-http.js — 看板 HTTP 层（S14 拆分自 board.js）。
 *
 * 承载：
 *  - HTTP 面：installBoard（9 条路由注册）、sendJson / readJsonBody / guardHandler / sendNoWorkspace
 *  - **鉴权**：originKeyOf / originAllowed / LOOPBACK_HOSTNAMES（同源 + 回环别名归一）、
 *    restrictedPreviewSegmentOf + FILE_PREVIEW_BLOCKED_SEGMENTS（/file-preview 受限子目录）、
 *    工作区归属（sessionIdOf / resolveWorkspaceFrom / resolveWorkspaceForRequest）
 *  - action 分发：dispatchAction + apiOf / findTicketByState / idOf
 *
 * 拆分口径（S14 R2）：**纯移动**——函数体逐字节原样；唯一改动是被兄弟块引用的内部名字加 `export`。
 * 公开契约不变：`board.js` 仍是聚合根，同名 re-export 这些名字（既有调用方零改动）。
 *
 * ⛔ S10 语义不可割裂：originAllowed 的四种 reason + 回环归一 + 受限子目录判定**全部在本文件**。
 * ⛔ installBoard 的闭包（opts/basePath/now/capacityOf/memoryService/serverOrigin/depsForWorkspace）不切分。
 *
 * 依赖方向（⛔ 单向，不得反向 import board.js）：
 *   board.js → board-http.js → { board-settings.js, board-snapshot.js }
 *
 * @module dsh-fwsupreagent/host/board-http
 */

import { open, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { FILE_PREVIEW_MAX_BYTES, isPathInside, previewTypeOf, resolvePreviewPath } from './reference-docs.js'
import { isUnsafeOpenExtension, openWorkspaceFile, resolveExistingWorkspaceFile } from './open-file.js'
import { readState, withState } from './storage.js'
import * as tickets from './tickets.js'
import * as chains from './chain.js'
import { chainRingStopGuardOf } from './chain-ring-guard.js'
import * as workers from './workers.js'
import { createMemoryService, MEMORY_SLOTS } from './memory.js'
import { DEFAULT_GUARD_OPTIONS, GUARD_RULE_IDS } from './guard.js'
import { DEFAULT_ANNOUNCEMENT_PATH, readAnnouncementSnapshot, readWorkspaceAnnouncement } from './announcement.js'
import * as notes from './notes.js'
import { clearNotices, noticesViewOf } from './notices.js'
import { SESSION_BADGES_MAX_NODES } from './session-badges.js'
import { archiveLayerEntries } from './prompt-layers.js'
import { buildBreakdownFromState } from './context-breakdown.js'
import { readMilestoneSkipOf } from './compression-observability.js'
// S14 拆分：settings 层原语（单一来源 = board-settings.js）
import {
  BOARD_ACTIONS,
  BoardError,
  DEFAULT_SETTINGS,
  codeOf,
  fail,
  isObject,
  loadSettings,
  messageOf,
  mirrorMaxConcurrent,
  nowOf,
  perSessionConcurrencyReadingOf,
  readPlatformSubagentCapacity,
  saveSettings,
  workspacePathOf,
} from './board-settings.js'
// S14 拆分：快照层（单一来源 = board-snapshot.js）
import {
  buildBoardSnapshot,
  buildScopesSnapshot,
  countRunningWorkersInRows,
  includeArchivedOf,
  readLastEventAt,
  readScopeSources,
} from './board-snapshot.js'
import {
  PANEL_TIDY_DEFAULT_STALE_DAYS,
  PANEL_TIDY_EVENT_KIND,
  PANEL_TIDY_STATE_KEY,
  planPanelTidy,
} from './panel-tidy.js'
import { DEFAULT_LEDGER_ARCHIVE_SCOPE, LEDGER_ARCHIVE_SCOPES, runArchive as runLedgerArchive } from './ledger-archive.js'

export const BOARD_BASE_PATH = '/superagent/api'
/** HTTP JSON body 上限。 */
const MAX_BODY_BYTES = 64 * 1024
/**
 * `/file-preview` 拒绝预览的工作区子目录名（S10 R2；大小写不敏感，按**路径段**精确匹配）。
 * 理由：这些目录含账本/凭证/依赖体（如 `.superagent/state.json` 全量账本、`.git/config` remote token、
 * `.dsh/` 会话与记忆），不是面板要预览的「参考文档/产物」。
 */
const FILE_PREVIEW_BLOCKED_SEGMENTS = new Set(['.superagent', '.git', 'node_modules', '.dsh'])
/** 允许的 action（POST /action）。 */

function apiOf(namespace, names) {
  for (const name of names) {
    const member = namespace?.[name]
    if (typeof member === 'function') return member
  }
  return undefined
}

/** 工单查找（未知 id 返回 undefined）。 */
function findTicketByState(state, id) {
  const get = apiOf(tickets, ['getTicket', 'get'])
  const ticket = typeof get === 'function' ? get(state, id) : state?.tickets?.[id]
  return isObject(ticket) ? ticket : undefined
}

/** 从 payload 取 id（`id` 或 `ticketId`）。 */
function idOf(payload) {
  const value = payload?.id ?? payload?.ticketId
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * 执行一个看板 action（异步、永不抛；成功 `{ok:true,...}`，失败 `{ok:false,code,message}`）。
 *
 * deps: `{workspace, storage:{readState,withState}, tickets, chains, workers, memory, now}`
 * @param {string} action BOARD_ACTIONS 之一
 * @param {object} payload `{id?, pendingId?, slot?, reason?, date?}`
 * @param {object} deps
 */
export async function dispatchAction(action, payload, deps = {}) {
  const body = isObject(payload) ? payload : {}
  try {
    if (typeof action !== 'string' || !BOARD_ACTIONS.includes(action)) {
      return { ok: false, code: 'board/unknown-action', message: `unknown action: ${String(action)}` }
    }
    const workspace = workspacePathOf(deps.workspace)
    // 早期版本 / 0.6.31 Ring1 [C]：看板动作已知工作区 ⇒ trace 直达该工作区 `_tmp/plugin-apply.log`。
    try { if (typeof deps.traceAt === 'function') deps.traceAt(workspace, `board/action ${action}`) } catch { /* trace 永不阻断 */ }
    const storage = deps.storage ?? { readState, withState }
    const ticketApi = deps.tickets ?? tickets
    const chainApi = deps.chains ?? chains
    const memory = deps.memory ?? createMemoryService(null, {})

    switch (action) {
      case 'ticket.retry': {
        const id = idOf(body)
        if (id === undefined) return { ok: false, code: 'board/invalid-payload', message: 'ticket.retry needs `id`' }
        const retryable = Array.isArray(ticketApi.RETRYABLE_STATUS) ? ticketApi.RETRYABLE_STATUS : ['done', 'needs_you']
        const result = await storage.withState(workspace, (state) => {
          const ticket = findTicketByState(state, id)
          if (ticket === undefined) fail('board/ticket-not-found', `ticket ${id} not found`)
          if (!retryable.includes(ticket.status)) fail('board/not-retryable', `ticket ${id} is "${ticket.status}"; retry is limited to ${retryable.join('/')}`)
          const transition = apiOf(ticketApi, ['transition', 'transitionTicket'])
          if (typeof transition !== 'function') fail('board/missing-api', 'tickets.transition is unavailable')
          const next = transition(state, ticket, 'queued', { lastRetryAt: new Date().toISOString(), retriedBy: 'board' })
          if (isObject(next) && next.ok === false) fail(next.code ?? 'board/ticket-retry-failed', next.message ?? 'retry failed')
          const updated = isObject(next?.ticket) ? next.ticket : next
          return { id: updated?.id ?? id, status: updated?.status ?? 'queued' }
        })
        return { ok: true, action, ticketId: result.id, status: result.status, notice: 'queued for retry' }
      }
      case 'ticket.stop': {
        const id = idOf(body)
        if (id === undefined) return { ok: false, code: 'board/invalid-payload', message: 'ticket.stop needs `id`' }
        const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : ''
        const result = await storage.withState(workspace, (state) => {
          const ticket = findTicketByState(state, id)
          if (ticket === undefined) fail('board/ticket-not-found', `ticket ${id} not found`)
          // R2 判据 11（秘书 2026-12-02 裁定）：看板 stop 路径与 `superagent_ticket_stop` 共用 **host 层单一来源**守卫
          // （`chain-ring-guard.js`，⛔ 不复制实现）。链内当前票 ⇒ 后端直接拒绝（`ok:false` + 结构化载荷）；
          // `fail()` 打断 withState 事务 ⇒ 零写盘。前端二次确认不在本环范围。
          const ringGuard = chainRingStopGuardOf(state, ticket)
          if (ringGuard !== null) {
            const { code, message, ...extra } = ringGuard
            fail(code, message, { ...extra, action, guidance: ringGuard.guidance })
          }
          const transition = apiOf(ticketApi, ['transition', 'transitionTicket'])
          if (typeof transition !== 'function') fail('board/missing-api', 'tickets.transition is unavailable')
          // R2：看板 stop 与 ticket_stop 同口径 ⇒ 落 paused（可恢复），⛔ 不再写 stopped。
          const next = transition(state, ticket, 'paused', { reason: reason === '' ? null : reason })
          if (isObject(next) && next.ok === false) fail(next.code ?? 'board/ticket-stop-failed', next.message ?? 'stop failed')
          const updated = isObject(next?.ticket) ? next.ticket : next
          return { id: updated?.id ?? id, status: updated?.status ?? 'paused' }
        })
        return { ok: true, action, ticketId: result.id, status: result.status }
      }
      case 'chain.start':
      case 'chain.pause':
      case 'chain.stop': {
        // 前端历史版本发 `chainId`，新版发 `id`——两者都认（前后端契约兼容）。
        const rawId = typeof body.id === 'string' && body.id.trim() !== '' ? body.id.trim() : typeof body.chainId === 'string' && body.chainId.trim() !== '' ? body.chainId.trim() : undefined
        if (rawId === undefined) return { ok: false, code: 'board/invalid-payload', message: `${action} needs \`id\`` }
        const id = rawId
        const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : undefined
        // 早期环3：chain.pause/chain.start 走**统一核心**
        // （chain scope ⇒ 链 + 链内活跃票；在飞执行者只打 pauseRequested；resume 按 pausedFrom 恢复 + 补推）。
        // ⛔ 缺失 hook（旧装配/单测）⇒ 自动回退下方旧纯函数路径（行为不回归）。
        {
          const unifiedHook = action === 'chain.pause'
            ? (typeof deps.pauseScope === 'function' ? deps.pauseScope : undefined)
            : (typeof deps.resumeScope === 'function' ? deps.resumeScope : undefined)
          if (unifiedHook !== undefined) {
            const installApprovalUnified = isObject(body.installApproval) ? body.installApproval : undefined
            let unified
            try {
              unified = await unifiedHook({
                workspace,
                scope: 'chain',
                id,
                originSessionId: 'board',
                ...(reason === undefined ? {} : { note: reason }),
                ...(installApprovalUnified === undefined ? {} : { installApproval: installApprovalUnified }),
                // 早期环3：看板「继续」= 显式放行（hold-next-ring 等设计内暂停也放行；安装门仍走 installApproval）。
                ...(action === 'chain.start' ? { allowDesignPauseReasons: true } : {}),
              })
            } catch (error) {
              return { ok: false, code: 'board/chain-op-failed', message: String(error) }
            }
            if (!isObject(unified) || unified.ok !== true) {
              return {
                ok: false,
                code: isObject(unified) && typeof unified.code === 'string' ? unified.code : 'board/chain-op-failed',
                message: isObject(unified) && typeof unified.message === 'string' ? unified.message : `${action} failed`,
              }
            }
            const blockedRow = Array.isArray(unified.blocked) && unified.blocked.length > 0 ? unified.blocked[0] : undefined
            if (isObject(blockedRow)) {
              return {
                ok: false,
                code: typeof blockedRow.code === 'string' ? blockedRow.code : 'board/chain-op-failed',
                message: typeof blockedRow.guidance === 'string' ? blockedRow.guidance : (typeof blockedRow.message === 'string' ? blockedRow.message : `${action} blocked`),
                ...(typeof blockedRow.reason === 'string' ? { reason: blockedRow.reason } : {}),
              }
            }
            const chainState = await storage.readState(workspace)
            const chain = isObject(chainState?.chains?.[id]) ? chainState.chains[id] : undefined
            const chainChanged = Array.isArray(unified.changed?.chains) ? unified.changed.chains[0] : undefined
            return {
              ok: true,
              action,
              chainId: id,
              status: isObject(chain) && typeof chain.status === 'string' ? chain.status : null,
              changed: chainChanged !== undefined,
              ...(chainChanged?.gateCleared === true ? { installGateCleared: true } : {}),
              ...(Array.isArray(unified.redispatch) && unified.redispatch.length > 0 ? { redispatch: unified.redispatch } : {}),
            }
          }
        }
        const fn = action === 'chain.start' ? apiOf(chainApi, ['resumeChain', 'startChain', 'start']) : action === 'chain.pause' ? apiOf(chainApi, ['pauseChain', 'pause']) : apiOf(chainApi, ['stopChain', 'stop'])
        if (typeof fn !== 'function') return { ok: false, code: 'board/missing-api', message: `chain.js is missing ${action} API` }
        // 早期版本：chain.start 与工具链 start **同一路径** —— 安装门 pending 时
        // 未给 installApproval（看板 payload 一般不带）⇒ resumeChainGuarded 拒绝（不绕过用户批准）。
        const guarded = action === 'chain.start' && typeof chainApi.resumeChainGuarded === 'function'
        const installApproval = isObject(body.installApproval) ? body.installApproval : undefined
        const result = await storage.withState(workspace, (state) => guarded
          ? chainApi.resumeChainGuarded(state, id, { installApproval, by: 'board' })
          : fn(state, id, reason))
        if (isObject(result) && result.ok === false) {
          return {
            ok: false,
            code: result.code ?? 'board/chain-op-failed',
            message: result.message ?? `${action} failed`,
            ...(isObject(result.installGate) ? { installGate: result.installGate } : {}),
          }
        }
        const chain = result?.chain ?? result
        // 早期版本 [任务单 C]：chain.start = resume + **补推**（与 chainStarted hook 同口径；失败只记录不阻断 resume）。
        let continuation
        if (action === 'chain.start' && typeof deps.onChainStarted === 'function') {
          try {
            continuation = await deps.onChainStarted({ workspace, chainId: id, chain: chain ?? null })
          } catch (error) {
            continuation = { ok: false, code: 'hook-failed', message: messageOf(error) }
          }
        }
        return {
          ok: true, action, chainId: id, status: chain?.status ?? null, changed: result?.changed ?? null,
          ...(result?.gateCleared === true ? { installGateCleared: true } : {}),
          ...(result?.installApprovalIgnored === true ? { installApprovalIgnored: true } : {}),
          ...(isObject(chain?.installGate) ? { installGate: typeof chains.installGateLite === 'function' ? chains.installGateLite(chain) : chain.installGate } : {}),
          ...(isObject(continuation) ? { continuation } : {}),
        }
      }
      case 'memory.approve':
      case 'memory.reject': {
        const pendingId = typeof body.pendingId === 'string' && body.pendingId.trim() !== '' ? body.pendingId.trim() : undefined
        if (pendingId === undefined) return { ok: false, code: 'board/invalid-payload', message: `${action} needs \`pendingId\`` }
        const result = action === 'memory.approve' ? await memory.approve(workspace, pendingId, { ticketId: body.ticketId }) : await memory.reject(workspace, pendingId, { reason: body.reason })
        return result
      }
      case 'memory.acceptDrift': {
        const slot = typeof body.slot === 'string' && MEMORY_SLOTS.includes(body.slot) ? body.slot : undefined
        if (slot === undefined) return { ok: false, code: 'board/invalid-payload', message: 'memory.acceptDrift needs `slot` (one of MEMORY_SLOTS)' }
        return await memory.acceptDrift(workspace, slot)
      }
      case 'agents.cleanup': {
        // 早期版本：看板/HTTP 触发的手动盘点/补跑（默认 dryRun=true；自动里程碑清理走流程内 run）。
        if (typeof deps.agentsCleanup !== 'function') return { ok: false, code: 'board/agents-cleanup-unavailable' }
        return await deps.agentsCleanup({
          workspace,
          dryRun: payload?.dryRun !== false,
          includeOrphans: payload?.includeOrphans === true,
          reason: typeof payload?.reason === 'string' ? payload.reason : undefined,
        })
      }
      case 'note.add': {
        // 早期版本：面板「给秘书留言」→ `<workspace>/.superagent/notes.json`。
        // 写入即持久；秘书下次激活由 pre-step/会话面注入并标 consumed（本 action 只负责收件）。
        // dev98 T2（D5）：可选 `targetSessionId`（目标会话；缺省=工作区通用，所有秘书会话可读）+
        // `originSessionId`=写留言的面板会话（POST body 的 `sessionId`，由 client postAction 带上）。
        // 非空 target 必须是 string 且命中会话 id 白名单，否则**结构化拒绝**（⛔ 静默当通用/不伪造）。
        const text = typeof body.text === 'string' ? body.text : (typeof body.note === 'string' ? body.note : '')
        const notesApi = isObject(deps.notesApi) ? deps.notesApi : notes
        const noteSessionIdPattern = /^[A-Za-z0-9._-]{1,128}$/
        let targetSessionId
        if (body.targetSessionId !== undefined && body.targetSessionId !== null) {
          if (typeof body.targetSessionId !== 'string') {
            return { ok: false, code: 'board/invalid-payload', message: 'note.add `targetSessionId` must be a string' }
          }
          const trimmed = body.targetSessionId.trim()
          if (trimmed !== '') {
            if (noteSessionIdPattern.test(trimmed) !== true) {
              return { ok: false, code: 'board/invalid-payload', message: `note.add \`targetSessionId\` invalid: ${trimmed.slice(0, 128)}` }
            }
            targetSessionId = trimmed
          }
        }
        let originSessionId
        if (typeof body.sessionId === 'string' && body.sessionId.trim() !== '' && noteSessionIdPattern.test(body.sessionId.trim())) {
          originSessionId = body.sessionId.trim()
        }
        const created = notesApi.addNote(workspace, text, {
          by: 'board',
          ...(targetSessionId === undefined ? {} : { targetSessionId }),
          ...(originSessionId === undefined ? {} : { originSessionId }),
        })
        if (created.ok !== true) return { ok: false, code: created.code ?? 'board/note-add-failed', message: created.message ?? 'note add failed' }
        return {
          ok: true,
          action,
          noteId: created.note?.id ?? null,
          pending: created.pending ?? null,
          // dev98 T2：只增回显目标会话（通用/旧记录 ⇒ null，不伪造）。
          targetSessionId: typeof created.note?.targetSessionId === 'string' && created.note.targetSessionId !== '' ? created.note.targetSessionId : null,
          notice: '已保存，秘书下次激活时读取',
        }
      }
      case 'watchdog.dismiss': {
        // 早期版本 C10 ⑳：dismiss 单条 watchdog 告警（key 形如 `running-timeout:T-…`）。
        // 宿主实现见 watchdog-runner.dismissAlert：移出 alerts → 写 dismissed（TTL 24h 内不再重复）
        // → 审计事件 `watchdog/dismissed`；本 action 只做参数校验与转发（不绕开 TTL/审计）。
        const key = typeof body.key === 'string' && body.key.trim() !== ''
          ? body.key.trim()
          : (typeof body.alertKey === 'string' && body.alertKey.trim() !== '' ? body.alertKey.trim() : undefined)
        if (key === undefined) return { ok: false, code: 'board/invalid-payload', message: 'watchdog.dismiss needs `key`' }
        if (typeof deps.watchdogDismiss !== 'function') return { ok: false, code: 'board/watchdog-dismiss-unavailable', message: 'watchdog dismiss is not wired in this composition' }
        const dismissed = await deps.watchdogDismiss({ workspace, key, reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : '', by: 'board' })
        if (dismissed?.ok !== true) return { ok: false, code: dismissed?.code ?? 'board/watchdog-dismiss-failed', message: dismissed?.message ?? 'watchdog dismiss failed' }
        return { ok: true, action, key, removed: dismissed.removed === true, dismissedCount: dismissed.dismissedCount ?? null, notice: '已忽略该告警（24h 内不再重复；审计事件 watchdog/dismissed）' }
      }
      case 'notice.clear': {
        // 2026-12-02 用户看板：通告 info 行「知道了」——复用 notices.js#clearNotices（按 id 单删；无 id=全清）。
        // 只动 `.superagent/notices.json`：不改 state / 不写事件（写入口仍是秘书面工具；本 action 是面板清除）。
        const id = typeof body.id === 'string' && body.id.trim() !== '' ? body.id.trim() : ''
        const cleared = await clearNotices(workspace, id === '' ? {} : { id })
        if (cleared.ok !== true) {
          return {
            ok: false,
            code: typeof cleared.code === 'string' ? cleared.code : 'notice/write-failed',
            message: typeof cleared.message === 'string' ? cleared.message : 'notice clear failed',
          }
        }
        return {
          ok: true,
          action,
          removed: cleared.removed,
          total: cleared.total,
          changed: cleared.changed,
          ...(id === '' ? { clearedAll: true } : { noticeId: id }),
          notice: cleared.changed === true ? '已清除该告知（只动 notices.json）' : '无需变更（幂等：条目不存在）',
        }
      }
      case 'panel.tidy': {
        // 早期版本 Ring3 C2：把 stale/已办结/已排期项从「待你处理」视图移出。
        //  - 只写 `state.panelTidy.hidden`（**显示侧忽略集合**）：不删/不改工单、链、followups、escalations 账本；
        //  - 幂等：重复调用计算同一集合 ⇒ `changed:false`（不重复改 state）；`dryRun:true` 只算不写；
        //  - 审计：`appendEvent('panel/tidy', {rows,hidden,counts,by,at})`（真跑才写；dryRun 只算）。
        const dryRun = body.dryRun === true
        const staleDays = Number.isInteger(body.staleDays) ? body.staleDays : undefined
        const explicitKeys = Array.isArray(body.keys) ? body.keys.filter((key) => typeof key === 'string') : undefined
        const planOptions = { now: nowOf(deps), staleDays, keys: explicitKeys, by: 'board' }
        let planned
        if (dryRun) {
          const readFn = typeof storage.readState === 'function' ? storage.readState : readState
          const state = await readFn(workspace)
          const plan = planPanelTidy(state, planOptions)
          planned = {
            changed: plan.changed === true,
            hiddenKeys: plan.hiddenKeys,
            counts: plan.counts,
            totalHidden: plan.totalHidden,
            newKeys: plan.newKeys,
            staleDays: plan.staleDays,
            at: plan.at,
          }
        } else {
          planned = await storage.withState(workspace, (state) => {
            const plan = planPanelTidy(state, planOptions)
            if (plan.ok !== true) fail('board/panel-tidy-failed', plan.message ?? 'panel tidy failed')
            if (plan.changed === true) state[PANEL_TIDY_STATE_KEY] = plan.state
            return {
              changed: plan.changed === true,
              hiddenKeys: plan.hiddenKeys,
              counts: plan.counts,
              totalHidden: plan.totalHidden,
              newKeys: plan.newKeys,
              staleDays: plan.staleDays,
              at: plan.at,
            }
          })
        }
        let audit = false
        if (dryRun !== true && typeof deps.appendEvent === 'function') {
          try {
            await deps.appendEvent(workspace, {
              kind: PANEL_TIDY_EVENT_KIND,
              workspace,
              action: 'panel.tidy',
              changed: planned.changed === true,
              rows: planned.newKeys ?? 0,
              hidden: planned.totalHidden ?? 0,
              counts: isObject(planned.counts) ? planned.counts : {},
              staleDays: planned.staleDays ?? PANEL_TIDY_DEFAULT_STALE_DAYS,
              by: 'board',
              at: planned.at ?? nowOf(deps).toISOString(),
            })
            audit = true
          } catch { /* 审计 best-effort；行为结果仍以 state 为准 */ }
        }
        try {
          if (typeof deps.traceAt === 'function') deps.traceAt(workspace, `panel/tidy dryRun=${dryRun} changed=${planned.changed === true} hidden=${planned.totalHidden ?? 0} audit=${audit}`)
        } catch { /* trace 永不阻断 */ }
        return {
          ok: true,
          action,
          dryRun,
          changed: planned.changed === true,
          hidden: planned.totalHidden ?? 0,
          rows: planned.newKeys ?? 0,
          counts: isObject(planned.counts) ? planned.counts : {},
          hiddenKeys: Array.isArray(planned.hiddenKeys) ? planned.hiddenKeys.slice(0, 100) : [],
          staleDays: planned.staleDays ?? PANEL_TIDY_DEFAULT_STALE_DAYS,
          audit,
          notice: dryRun === true
            ? 'dryRun：只计算未写 state'
            : (planned.changed === true ? '已整理面板（显示侧移出 stale/已办结/已排期；账本未改）' : '无需变更（幂等）'),
        }
      }
      case 'panel.organize': {
        // 早期版本 R3：面板统一整理管道人工入口（用户显式说「整理面板」时执行一次；属用户指令非自动触发）。
        //  - 自动触发只走里程碑（链终态/批次收口/安装门结算）；本 action 不注册触发器、不设定时器。
        //  - 每次触发=**全量固定管道**（ledger 归档→逐项重判→agent 退役→会话 trash→purge→scope 归档→events 归档→
        // 证据/回收站清理），规则写死、不做逐项人工判断。
        //  - payload `{dryRun?}`：缺省 dryRun=true 只出重判清单/步骤预览（零写入）；显式 `{dryRun:false}` 才执行。
        if (typeof deps.panelOrganize !== 'function') {
          return { ok: false, code: 'board/panel-organize-unavailable', message: 'panel organize pipeline is not wired in this composition' }
        }
        const dryRun = body.dryRun !== false
        const organized = await deps.panelOrganize({ workspace, dryRun, trigger: 'manual', cause: 'manual', force: true })
        if (organized?.ok !== true) {
          return {
            ok: false,
            code: organized?.code ?? 'board/panel-organize-failed',
            message: organized?.message ?? 'panel organize failed',
            ...(isObject(organized?.counts) ? { counts: organized.counts } : {}),
          }
        }
        return {
          ok: true,
          action,
          dryRun,
          trigger: 'manual',
          counts: isObject(organized.counts) ? organized.counts : null,
          steps: Array.isArray(organized.steps) ? organized.steps.map((row) => ({ step: row.step, ok: row.ok === true, summary: row.summary ?? null })) : [],
          line: typeof organized.line === 'string' ? organized.line : null,
          detailPath: typeof organized.detailPath === 'string' ? organized.detailPath : null,
          notice: dryRun === true
            ? 'dryRun：只计算重判清单/步骤预览，零写入'
            : (organized?.skipped === 'milestone-dedup' ? '幂等：同一里程碑已整理过' : '已跑完全量固定管道（明细见审计 events.jsonl#panel/organize 与明细文件指针）'),
        }
      }
      case 'prompts.archive': {
        // 早期版本 Ring3 C1：env/habits 超限/整理时旧条目移入 `归档/`（只移不删 + README）。
        // API-only（与 docsTidy 同惯例，不做 UI）；payload `{layer, titles?/keepLatest?}`。
        const layer = body.layer === 'env' || body.layer === 'habits' ? body.layer : undefined
        if (layer === undefined) return { ok: false, code: 'board/invalid-payload', message: 'prompts.archive needs `layer` (env|habits)' }
        const titles = Array.isArray(body.titles) ? body.titles.filter((item) => typeof item === 'string' && item.trim() !== '') : []
        const keepLatest = Number.isInteger(body.keepLatest) ? body.keepLatest : undefined
        if (titles.length === 0 && keepLatest === undefined) {
          return { ok: false, code: 'board/invalid-payload', message: 'prompts.archive needs `titles` (entry titles) or `keepLatest` (keep newest N)' }
        }
        const result = archiveLayerEntries(workspace, layer, {
          titles,
          keepLatest,
          reason: typeof body.reason === 'string' ? body.reason.slice(0, 200) : 'board',
          by: 'board',
          now: nowOf(deps),
        })
        if (result.ok !== true) {
          // 早期版本 R1 §3：归档先算后写——移动后仍超预算/单文件超限 ⇒
          // `board/prompt-budget-exceeded`（带 sizes/limits），此时 archiveLayerEntries 已零写入。
          const budgetRejected = result.code === 'prompt-layer/budget-exceeded' || result.code === 'prompt-layer/budget-check-failed'
          return {
            ok: false,
            code: budgetRejected ? 'board/prompt-budget-exceeded' : (result.code ?? 'board/prompts-archive-failed'),
            message: result.message ?? 'prompts archive failed',
            ...(budgetRejected
              ? {
                  layer: result.layer ?? layer,
                  sizes: result.sizes ?? null,
                  limits: result.limits ?? null,
                  over: Array.isArray(result.over) ? result.over : [],
                  surfaces: result.surfaces ?? null,
                }
              : {}),
            ...(Number.isInteger(result.total) ? { total: result.total } : {}),
          }
        }
        let audit = false
        if (typeof deps.appendEvent === 'function') {
          try {
            await deps.appendEvent(workspace, {
              kind: 'prompt-layer/archived',
              workspace,
              layer: result.layer,
              moved: Array.isArray(result.moved) ? result.moved.map((row) => row.title) : [],
              remainingBytes: result.remainingBytes ?? null,
              archivePath: result.archivePath ?? null,
              by: 'board',
              at: result.at ?? nowOf(deps).toISOString(),
            })
            audit = true
          } catch { /* 审计 best-effort */ }
        }
        return {
          ok: true,
          action,
          layer: result.layer,
          moved: Array.isArray(result.moved) ? result.moved : [],
          remainingBytes: result.remainingBytes ?? null,
          limit: result.limit ?? null,
          archivePath: result.archivePath ?? null,
          readmePath: result.readmePath ?? null,
          audit,
          notice: `已归档 ${Array.isArray(result.moved) ? result.moved.length : 0} 条（只移不删 + README）`,
        }
      }
      case 'archive.run': {
        // 早期环3：
        // 两段式：①默认 dryRun（只算清单不写）→ ②apply 必须显式 `{dryRun:false, confirm:true}`
        // （插件**不替 lead/用户确认**；没有确认只回 dryRun 摘要 + confirmRequired）。
        const scope = typeof body.scope === 'string' && LEDGER_ARCHIVE_SCOPES.includes(body.scope)
          ? body.scope
          : (body.scope === undefined || body.scope === null || body.scope === '' ? DEFAULT_LEDGER_ARCHIVE_SCOPE : undefined)
        if (scope === undefined) {
          return { ok: false, code: 'board/invalid-payload', message: `archive.run scope 必须是 ${LEDGER_ARCHIVE_SCOPES.join('/')} 之一` }
        }
        const archiveDeps = {
          readState: typeof storage.readState === 'function' ? storage.readState : readState,
          withState: typeof storage.withState === 'function' ? storage.withState : withState,
          ...(typeof deps.appendEvent === 'function' ? { appendEvent: deps.appendEvent } : {}),
        }
        const archiveInput = {
          workspace,
          scope,
          dryRun: body.dryRun !== false,
          ...(typeof body.before === 'string' && body.before.trim() !== '' ? { before: body.before.trim() } : {}),
          ...(Number.isInteger(body.keepRecent) ? { keepRecent: body.keepRecent } : {}),
          now: nowOf(deps),
          deps: archiveDeps,
        }
        const confirmed = body.confirm === true
        if (archiveInput.dryRun !== true && confirmed !== true) {
          // 两段式第二道门：先给 dryRun 摘要（同一次调用内算好），提醒确认后重发。
          const preview = await runLedgerArchive({ ...archiveInput, dryRun: true })
          try {
            if (typeof deps.traceAt === 'function') deps.traceAt(workspace, `archive.run confirm-required scope=${scope}`)
          } catch { /* trace 永不阻断 */ }
          return {
            ok: false,
            action,
            code: 'board/archive-confirm-required',
            confirmRequired: true,
            dryRun: true,
            scope,
            preview: {
              counts: preview.counts,
              cutoff: preview.cutoff,
              files: Array.isArray(preview.files) ? preview.files.slice(0, 50) : [],
              idempotent: preview.idempotent === true,
            },
            message: '归档会移动账本行/事件/证据（只移不删，可回滚）。请先看 dryRun 摘要，让用户/秘书确认后带 {dryRun:false, confirm:true} 重发。',
          }
        }
        const result = await runLedgerArchive(archiveInput)
        try {
          if (typeof deps.traceAt === 'function') {
            deps.traceAt(workspace, `archive.run dryRun=${archiveInput.dryRun} ok=${result.ok !== false} moved=${result.counts?.files ?? 0}`)
          }
        } catch { /* trace 永不阻断 */ }
        return { ...result, action }
      }
      default:
        return { ok: false, code: 'board/unknown-action', message: `unknown action: ${action}` }
    }
  } catch (error) {
    // R2 判据 11：链内当前票守卫的 `BoardError.details`（ticketId/chainId/ring/guidance/action，同工具面载荷）
    // 平铺到响应顶层 ⇒ 看板拿到可分派的结构化拒绝；其余动作的 details 保持原状（只增不改）。
    const details = error instanceof BoardError && isObject(error.details) ? error.details : undefined
    return { ok: false, code: codeOf(error, 'board/action-failed'), message: messageOf(error), ...(details === undefined ? {} : details) }
  }
}


function sendJson(response, status, payload, { head = false } = {}) {
  const text = JSON.stringify(payload)
  try {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-superagent-board': '1' })
    if (head) response.end()
    else response.end(text)
  } catch {
    try {
      response.end()
    } catch {
      /* response already gone */
    }
  }
}

/** 读 JSON body（有界；非 JSON 给 board/invalid-json）。 */
async function readJsonBody(request, limit = MAX_BODY_BYTES) {
  let size = 0
  const chunks = []
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > limit) fail('board/payload-too-large', `request body exceeds ${limit} bytes`)
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text.trim() === '') return {}
  try {
    return JSON.parse(text)
  } catch {
    fail('board/invalid-json', 'request body is not valid JSON')
  }
}

/** 回环主机名白名单（`new URL().hostname` 口径：WHATWG 已剥端口，IPv6 保留方括号）。 */
const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

/**
 * origin 归一键：仅做 **回环别名** 归一（`localhost` ↔ `127.0.0.1` ↔ `[::1]`，**端口保留** ⇒ 不同端口不同键）。
 * ⛔ 不做 DNS 解析/后缀/前缀匹配（`evil.com` 即便解析到 127.0.0.1 也不是回环）；
 * ⛔ 非回环主机名原样（小写）返回；非 `http(s)`（含字面量 `null`、`file://`）⇒ null = 不可判 = 拒绝。
 *
 * @param {unknown} origin Origin 头
 * @returns {string|null} `loopback:<port>` 或 `<scheme>://<hostname>[:<port>]`；非法 ⇒ null
 */
function originKeyOf(origin) {
  if (typeof origin !== 'string' || origin === '') return null
  let url
  try {
    url = new URL(origin)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase()
  if (host === '') return null
  if (LOOPBACK_HOSTNAMES.has(host)) return `loopback:${url.port}` // 回环别名归一（端口保留；默认端口 = ''）
  return `${url.protocol}//${url.host}` // 非回环：原样主机+端口，⛔ 不参与任何别名归一
}

/**
 * 同源/允许来源校验：有 Origin 时必须匹配 webServer origin 或 options.allowedOrigins。
 *
 * 判据（S10 R2）：
 *  - 无 Origin ⇒ 放行（同源导航/`no-cors` GET 不带 Origin；跨站 `fetch` 必带）；
 *  - Origin 精确命中 allowed（回环别名归一后比较，端口必须一致）⇒ 放行；
 *  - allowed 为空（无 origin 基线，如 `webServer.getOrigin` 缺失/返回空）⇒ **只放行回环源**（纵深防御，
 *    ⛔ 不再全放行——空基线全放行会让 `Origin: null`/外站/DNS 重绑页面直接可写看板）；
 *  - 其余 ⇒ 拒绝（`board/origin-rejected`）。
 */
function originAllowed(request, options, serverOrigin) {
  const origin = request.headers?.origin
  if (typeof origin !== 'string' || origin === '') return { ok: true, reason: 'missing-origin' }
  const originKey = originKeyOf(origin)
  if (originKey === null) return { ok: false, code: 'board/origin-rejected', message: `origin not allowed: ${origin}`, reason: 'unparseable-origin' }
  const allowed = new Set([serverOrigin, ...(Array.isArray(options.allowedOrigins) ? options.allowedOrigins : [])].filter((item) => typeof item === 'string' && item !== ''))
  if (allowed.has(origin)) return { ok: true, reason: 'exact' } // 老语义：字符串精确匹配优先（行为不变）
  for (const candidate of allowed) {
    if (originKeyOf(candidate) === originKey) return { ok: true, reason: 'loopback-alias' }
  }
  if (allowed.size === 0) {
    if (originKey.startsWith('loopback:')) return { ok: true, reason: 'loopback-fallback' }
  }
  return { ok: false, code: 'board/origin-rejected', message: `origin not allowed: ${origin}`, reason: 'not-allowed' }
}

/**
 * `/file-preview` 受限子目录判定（词法判 + realpath 判，双判；S10 R2）。
 *
 * @param {string} relativePath `resolvePreviewPath` 归一后的相对路径（`/` 分隔）
 * @param {string} realWorkspace 工作区 realpath
 * @param {string} realTarget 目标 realpath
 * @returns {string|null} 命中时返回被拦目录名（`<大小写归一>`），否则 null
 */
function restrictedPreviewSegmentOf(relativePath, realWorkspace, realTarget) {
  const hit = (segments) => segments.find((segment) => FILE_PREVIEW_BLOCKED_SEGMENTS.has(String(segment).toLowerCase()))
  // ① 词法判：用户请求的相对路径任一段命中 ⇒ 拒（不依赖盘上状态）。
  const lexical = hit(String(relativePath ?? '').split(/[\\/]+/))
  if (lexical !== undefined) return lexical
  // ② realpath 判：挡住「词法在安全目录、真实落在受限目录」的符号链接/短名绕过。
  if (isPathInside(realWorkspace, realTarget) !== true) return null // 越界由上游 path-outside-workspace 负责
  const realRelative = relative(realWorkspace, realTarget)
  if (realRelative === '' || isAbsolute(realRelative) || realRelative === '..' || realRelative.startsWith(`..${sep}`)) return null
  const actual = hit(realRelative.split(/[\\/]+/))
  return actual === undefined ? null : actual
}

/**
 * 只读打开 workspace（绝对路径校验）。
 *
 * 早期版本：`options.resolveWorkspace` 可以是**同步字符串或 Promise**——看板冷启动需要
 * "每次请求先尝试一次解析、命中含 `.superagent/state.json` 的目录为止"（未命中不缓存 fallback），
 * 因此这里 `await` 解析结果；所有调用方都在 async handler 里。返回形状不变。
 */
async function resolveWorkspaceFrom(options) {
  try {
    const dynamic = typeof options.resolveWorkspace === 'function' ? await options.resolveWorkspace() : undefined
    const raw = typeof dynamic === 'string' && dynamic.trim() !== '' ? dynamic : options.workspace
    return { ok: true, workspace: workspacePathOf(raw) }
  } catch (error) {
    return { ok: false, workspace: null }
  }
}

/**
 * 早期版本：从请求取会话 id。
 * 优先级：query `?sessionId=` → body 顶层 `sessionId` → body.payload.sessionId → body.request.sessionId。
 * 取不到 ⇒ undefined（调用方回退旧全局行为，trace `board/global-workspace`）。
 */
function sessionIdOf(request, body) {
  try {
    const raw = typeof request?.url === 'string' ? request.url : ''
    if (raw !== '') {
      const url = new URL(raw, 'http://127.0.0.1')
      const value = url.searchParams.get('sessionId')
      if (typeof value === 'string' && value.trim() !== '') return value.trim()
    }
  } catch {
    /* 非法 URL ⇒ 继续看 body */
  }
  if (isObject(body)) {
    for (const candidate of [body.sessionId, isObject(body.payload) ? body.payload.sessionId : undefined, isObject(body.request) ? body.request.sessionId : undefined]) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim()
    }
  }
  return undefined
}

/**
 * 早期版本：**按会话解析看板工作区（权威入口）**。
 *
 * - 有 sessionId 且注入了 `options.resolveWorkspaceForSession` ⇒ 只认该会话的解析结果；
 * 解析不到/非法 ⇒ `{ok:false, code:'board/no-workspace', sessionId}`，**绝不回退全局/其它工作区**
 *   （调用方回 409）。
 * - 有 sessionId 但未注入解析器（旧集成）⇒ trace 后回落旧全局行为（向后兼容，不破坏旧调用方）。
 * - 无 sessionId（脚本/旧客户端）⇒ 旧行为 + trace `board/global-workspace`。
 *
 * @param {object} options installBoard options
 * @param {string|undefined} sessionId
 * @returns {Promise<{ok:true, workspace:string, source:'session'|'global', sessionId?:string}
 *   | {ok:false, code:string, message:string, sessionId?:string, workspace?:null}>}
 */
async function resolveWorkspaceForRequest(options, sessionId) {
  const trace = (line) => {
    try {
      if (typeof options?.trace === 'function') options.trace(line)
    } catch {
      /* trace 是诊断通道，不影响请求 */
    }
  }
  const id = typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : ''
  if (id !== '') {
    if (typeof options?.resolveWorkspaceForSession === 'function') {
      let found
      try {
        found = await options.resolveWorkspaceForSession(id)
      } catch {
        found = undefined
      }
      const workspace = typeof found === 'string'
        ? found
        : (isObject(found) && typeof found.workspace === 'string' ? found.workspace : '')
      if (typeof workspace === 'string' && workspace.trim() !== '') {
        try {
          return { ok: true, workspace: workspacePathOf(workspace), source: 'session', sessionId: id }
        } catch {
          return { ok: false, code: 'board/no-workspace', message: `invalid workspace for session ${id}`, sessionId: id }
        }
      }
      trace(`board/session-workspace-unresolved ${id}`)
      return {
        ok: false,
        code: 'board/no-workspace',
        message: `workspace unresolved for session ${id}; refusing to fall back to a global workspace`,
        sessionId: id,
      }
    }
    trace(`board/session-resolver-unavailable ${id} ⇒ fallback global`)
  } else if (typeof options?.resolveWorkspaceForSession === 'function') {
    // 早期版本：生产路径（必注入 session 解析器）
    // 收到**无 sessionId** 的看板/设置/动作请求 ⇒ 409 `board/no-session`，**绝不回落全局 active workspace**
    // （否则多工作区进程里会把"最近活跃工作区"的状态喂给未绑定的页面）。
    trace('board/no-session ⇒ refuse global fallback (F-TIDY-45)')
    return {
      ok: false,
      code: 'board/no-session',
      message: 'no sessionId: board data is bound to a mounted session workspace; refusing to fall back to a global workspace',
      sessionId: '',
    }
  }
  trace('board/global-workspace')
  trace('board/global-workspace (legacy integration; no session resolver injected)')
  return await resolveWorkspaceFrom(options)
}

/** 工作区解析失败的统一响应（会话解析失败/no-session ⇒ 409，旧全局缺配置 ⇒ 500）。 */
function sendNoWorkspace(response, resolved) {
  const isSession = typeof resolved?.sessionId === 'string' && resolved.sessionId !== ''
  const isNoSession = resolved?.code === 'board/no-session'
  const status = isSession || isNoSession ? 409 : 500
  return sendJson(response, status, {
    ok: false,
    code: typeof resolved?.code === 'string' && resolved.code !== '' ? resolved.code : 'board/no-workspace',
    message: typeof resolved?.message === 'string' && resolved.message !== ''
      ? resolved.message
      : 'no workspace configured; pass options.workspace or options.resolveWorkspace',
    ...(isSession ? { sessionId: resolved.sessionId } : {}),
  })
}

/** 当前 guard 状态（guard.js 不暴露注册表，由 Lead 在 options 传入；否则给默认规则 + installed:false）。 */
function guardInfoOf(options) {
  const raw = isObject(options.guard) ? options.guard : {}
  return {
    installed: raw.installed === true || options.guardInstalled === true,
    rules: Array.isArray(raw.rules) ? raw.rules : [...GUARD_RULE_IDS],
    maxBlockingWaitMs: typeof raw.maxBlockingWaitMs === 'number' ? raw.maxBlockingWaitMs : isObject(raw.options) && typeof raw.options.maxBlockingWaitMs === 'number' ? raw.options.maxBlockingWaitMs : DEFAULT_GUARD_OPTIONS.maxBlockingWaitMs,
  }
}

/** 把 handler 包成"永不抛"（异常→500 JSON；账本 schema 闸→409 + 迁移指北）。
 * 早期版本 / v1 兼容退役 R2：
 * v1/未知版本工作区 ⇒ **HTTP 409** + `{code, message, statePath, migrationCommand}`，
 * ⛔ 不渲染 v1 假数据、不静默降级（面板显示可执行迁移命令）。 */
function guardHandler(fn) {
  return async (request, response) => {
    try {
      await fn(request, response)
    } catch (error) {
      const code = codeOf(error, 'board/internal')
      if (code.startsWith('state/schema-')) {
        let projected = {}
        if (typeof error?.toJSON === 'function') {
          try {
            const value = error.toJSON()
            if (value !== null && typeof value === 'object' && !Array.isArray(value)) projected = value
          } catch { projected = {} }
        }
        const migrationFields = {}
        for (const key of ['workspace', 'statePath', 'migrationCommand', 'schemaVersion', 'reason']) {
          const value = projected[key] ?? error?.[key]
          if (value !== undefined) migrationFields[key] = value
        }
        return sendJson(response, 409, { ok: false, code, message: messageOf(error), ...migrationFields })
      }
      const status = error instanceof BoardError && error.code === 'board/payload-too-large' ? 413 : error instanceof BoardError && (error.code === 'board/invalid-json' || error.code === 'board/invalid-payload' || error.code === 'board/unknown-action') ? 400 : 500
      sendJson(response, status, { ok: false, code, message: messageOf(error) })
    }
  }
}

/**
 * 安装看板 HTTP API。
 *
 * 早期版本：
 *  - **按会话工作区**：`GET /board?sessionId=`、`GET/POST /settings`、`POST /action` 都接受 sessionId
 *    （query 或 body），交给 `options.resolveWorkspaceForSession` 解析；解析不到 ⇒ 409 `board/no-workspace`，
 *    **绝不回退全局/其它工作区**。无 sessionId 的请求保持旧行为（兼容脚本），trace `board/global-workspace`。
 *  - **读路径零写入**：GET /board 的 memory 快照走 `memoryService.statusReadOnly`（不 mkdir/init）。
 *
 * @param {any} ctx Host ctx（`ctx.get('webServer')` + 可选 `ctx.effect`）
 * @param {object} [options] `{workspace?, resolveWorkspace?, resolveWorkspaceForSession?, trace?, memory?, guard?,
 *   workersProvider?, allowedOrigins?, basePath?, allowActions?, now?, logger?, referenceDocsProvider?,
 *   settingsReadonlyProvider?}`（settingsReadonlyProvider = R2/H4 只读设置投影派生子；缺失 ⇒ 快照 null）
 * @returns {{ok:true,basePath,routes:Array<{method:string,path:string}>,dispose:()=>void}|{ok:false,code:string,message:string}}
 */
export function installBoard(ctx, options = {}) {
  const opts = isObject(options) ? options : {}
  const basePath = typeof opts.basePath === 'string' && opts.basePath.startsWith('/') ? opts.basePath.replace(/\/+$/, '') : BOARD_BASE_PATH
  const now = typeof opts.now === 'function' ? opts.now : undefined
  const capacityOf = () => readPlatformSubagentCapacity(ctx)
  const memoryService = opts.memory !== undefined && opts.memory !== null ? opts.memory : createMemoryService(null, {})

  const server = (() => {
    try {
      return ctx?.get?.('webServer')
    } catch {
      return undefined
    }
  })()
  if (server === undefined || server === null || typeof server.register !== 'function') {
    return {
      ok: false,
      code: 'web-unavailable',
      message: 'ctx.webServer is unavailable in this composition (desktop Electron may use IPC instead of an HTTP server)',
      basePath,
      routes: [],
    }
  }

  const serverOrigin = (() => {
    try {
      return typeof server.getOrigin === 'function' ? server.getOrigin() : undefined
    } catch {
      return undefined
    }
  })()

  const depsForWorkspace = (workspace) => ({
    workspace,
    storage: { readState, withState },
    tickets,
    chains,
    workers,
    memory: memoryService,
    now,
    // 早期版本 Ring3 C2：panel.tidy 审计事件（events.jsonl；index.js 注入 appendEvent）。
    appendEvent: typeof opts.appendEvent === 'function' ? opts.appendEvent : undefined,
    // 早期版本 Ring3 C1：env+habits 分层只读视图 provider（index.js 注入；缺失 ⇒ 快照 promptLayers=null）。
    promptLayersProvider: typeof opts.promptLayersProvider === 'function' ? opts.promptLayersProvider : undefined,
    // 早期版本 [任务单 C]：board `chain.start`（点「继续」）resume 后由 host 补推/起执行者。
    onChainStarted: typeof opts.onChainStarted === 'function' ? opts.onChainStarted : undefined,
    // 早期环3：看板 chain.pause/chain.start 走统一暂停/恢复核心
    // （index.js 注入 createPauseResumeHooks；缺失 ⇒ 动作回退既有纯函数路径，行为不回归）。
    pauseScope: typeof opts.onPauseScope === 'function' ? opts.onPauseScope : undefined,
    resumeScope: typeof opts.onResumeScope === 'function' ? opts.onResumeScope : undefined,
    // 早期版本：项目公告注入元数据只读提供者（index.js 传 registry 查询）。
    announcementProvider: typeof opts.announcementProvider === 'function' ? opts.announcementProvider : undefined,
    // 早期版本：手动子代理退役（actions[agents.cleanup]；默认 dryRun=true）。
    agentsCleanup: typeof opts.onAgentsCleanup === 'function' ? opts.onAgentsCleanup : undefined,
    // 早期版本 / 0.6.31 Ring2 ⑰：会话行递归运行数徽标 provider（index.js 注入读器；缺失 ⇒ 结构化 unavailable）。
    sessionBadgesProvider: typeof opts.sessionBadgesProvider === 'function' ? opts.sessionBadgesProvider : undefined,
    // 长跑可见性 R1：活动快照 `longRuns` 区只读预读 provider（index.js 注入；缺失/失败 ⇒ 该区不出现，不阻断 /board）。
    activityLongRunsProvider: typeof opts.activityLongRunsProvider === 'function' ? opts.activityLongRunsProvider : undefined,
    // 早期版本：项目参考文档链接（只给路径；客户端打开文件，不做全量渲染）。
    // 早期版本 R2 [H3]：置顶必读 A/C/D/E 分组 + 缺失标记（collectReferenceDocs 单一来源）。
    referenceDocsProvider: typeof opts.referenceDocsProvider === 'function' ? opts.referenceDocsProvider : undefined,
    // 早期版本 R2 [H4]：面板只读「设置」区投影（index.js 注入 `buildSettingsReadonly`/`resolveSettingsReadonly`；
    // 接收已加载 settings 结果，纯派生、⛔ 无写副作用；缺失 ⇒ 快照 settingsReadonly=null，面板显示不可用）。
    settingsReadonlyProvider: typeof opts.settingsReadonlyProvider === 'function' ? opts.settingsReadonlyProvider : undefined,
    // 早期版本：cost（只算总 token；取不到如实标不可得）。
    costProvider: typeof opts.costProvider === 'function' ? opts.costProvider : undefined,
    // 早期版本 / 0.6.31 Ring1 [C]：工作区级 trace 直达（看板动作等已知工作区路径落各自 workspace 日志）。
    traceAt: typeof opts.traceAt === 'function' ? opts.traceAt : undefined,
    // 早期版本 C10 ⑳：watchdog 告警 dismiss（index.js 注入 watchdogRunner.dismissAlert）。
    watchdogDismiss: typeof opts.onWatchdogDismiss === 'function' ? opts.onWatchdogDismiss : undefined,
    // 早期版本 R3：面板统一整理管道**人工入口**执行体（用户显式「整理面板」；自动触发只走里程碑）；
    // 缺失 ⇒ action 返回结构化 `board/panel-organize-unavailable`（fail-soft，不伪造）。
    panelOrganize: typeof opts.panelOrganize === 'function' ? opts.panelOrganize : undefined,
  })

  const routes = [
    {
      method: 'GET',
      path: `${basePath}/board`,
      handler: guardHandler(async (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use GET' })
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        // 早期版本 [任务单 A/B]：带上会话 id 时按该会话工作区解析（不可解析 ⇒ 409，绝不回退全局）。
        const sessionId = sessionIdOf(request)
        const resolved = await resolveWorkspaceForRequest(opts, sessionId)
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        const workspace = resolved.workspace
        const state = await readState(workspace)
        // 早期版本 [任务单 C]：看板读快照走**只读** memory 状态（绝不 mkdir/init `.superagent/memory/`）。
        let memoryStatus
        try {
          memoryStatus = typeof memoryService.statusReadOnly === 'function'
            ? await memoryService.statusReadOnly(workspace)
            : await memoryService.status(workspace)
        } catch (error) {
          memoryStatus = { ok: false, available: false, reason: messageOf(error) }
        }
        const memorySnapshot = memoryStatus?.ok === false ? { available: false, reason: memoryStatus.message ?? memoryStatus.code ?? 'memory-unavailable' } : { available: true, ...memoryStatus }
        const settings = await loadSettings(workspace, { capacity: capacityOf() })
        // 早期版本 R2 [H4]：设置只读投影（中文名/key/当前值/默认/范围/影响/改法/风险；数据派生自 R1 schema）。
        // 由 index.js 注入 provider 并以「已加载 settings」纯派生（⛔ 不二次读文件、不写文件）；失败/缺失 ⇒ null。
        const settingsReadonly = (() => {
          try {
            if (settings === null || typeof settings !== 'object' || settings.ok !== true) return undefined
            return typeof opts.settingsReadonlyProvider === 'function'
              ? opts.settingsReadonlyProvider(workspace, settings)
              : undefined
          } catch {
            return undefined
          }
        })()
        let workerRows = []
        try {
          workerRows = typeof opts.workersProvider === 'function' ? opts.workersProvider() : workers.listWorkers()
        } catch {
          workerRows = []
        }
        // 早期版本 / 0.6.30：cost 改为异步 provider（绑定会话真实用量 + 工作区合计），
        // 第三参传 `{sessionId: resolved.sessionId}`（resolveWorkspaceForRequest 已保证会话工作区绑定）；
        // 同步 provider（旧集成/测试）也兼容（await 同步值原样返回）。失败 ⇒ undefined ⇒ 快照回落不可得。
        let costSnapshot
        try {
          costSnapshot = typeof opts.costProvider === 'function'
            ? await opts.costProvider(workspace, state, { sessionId: resolved.sessionId })
            : undefined
        } catch {
          costSnapshot = undefined
        }
        // 早期版本 / 0.6.40 环2 区只读投影的数据准备（源文档**只读**预读 + 本区 running worker
        // + 并发槽读数；全部 fail-soft，缺失 ⇒ 面板如实显示 source-unavailable/no-slot 而不伪造）。
        const scopeSources = await readScopeSources(workspace, state)
        let scopeMaxConcurrentWorkers
        try {
          const scopeRuntime = typeof opts.scopeRuntimeProvider === 'function' ? await opts.scopeRuntimeProvider(workspace) : undefined
          if (isObject(scopeRuntime) && Number.isFinite(scopeRuntime.maxConcurrentWorkers)) scopeMaxConcurrentWorkers = scopeRuntime.maxConcurrentWorkers
        } catch { /* fail-soft */ }
        // 早期版本 R4：里程碑跳过只读显示的事实预读（只读 events.jsonl 尾部
        // 取最新 `milestone/skipped-below-ratio` 审计事件；文件缺失/不可读 ⇒ null；⛔ 不创建文件、不写 state/事件）。
        const compressionMilestoneSkip = await readMilestoneSkipOf(workspace)
        //  / X1-5：**请求级单时钟**。本请求的 breakdown 预读（含 provider 回退）与
        // 快照顶层 `generatedAt` 必须同源（早期版本已修 buildBoardSnapshot 内 state 回退；此处补 installBoard
        // 预读路径）：只读一次时钟，同时传给 provider / state 回退 / 快照（改前各取墙钟 ⇒ 同 fixture 两读可差 1ms）。
        const requestNow = nowOf({ now })
        const requestGeneratedAt = requestNow.toISOString()
        // F11/R4：CONTEXT BREAKDOWN 只读投影的**事实预读**。
        //  - provider（index.js 接线）用绑定会话的宿主 tokenMeter 节点给分类 token（**不读会话日志**、不新增轮询）；
        //  - 缺失/失败 ⇒ state 只读回退（`buildBreakdownFromState`；tokens 不可得 ⇒ available:false，不伪造）；
        //  - 全程 fail-soft：任何异常 ⇒ null（面板不渲染该段），⛔ 不阻断 /board。
        let compressionBreakdown = null
        try {
          const provided = typeof opts.compressionBreakdownProvider === 'function'
            ? await opts.compressionBreakdownProvider(workspace, state, {
              sessionId: typeof resolved.sessionId === 'string' ? resolved.sessionId : '',
              milestoneSkip: compressionMilestoneSkip,
              // X1-5：请求级时钟（provider 侧 buildBreakdownFromLive/FromState 复用 ⇒ 与快照同源）。
              generatedAt: requestGeneratedAt,
            })
            : undefined
          compressionBreakdown = isObject(provided)
            ? provided
            : buildBreakdownFromState(state, { milestoneSkip: compressionMilestoneSkip, generatedAt: requestGeneratedAt, sessionId: resolved.sessionId })
        } catch {
          compressionBreakdown = null
        }
        // 早期版本 R6：面板子代理五数数据面（DSH subagentCatalog 全量递归读 + 回收站 items +
        // purge manifests；全部只读；读不全 ⇒ provider 返回结构标脏，面板显示 partial/不可用，不伪造）。
        let agentsCatalog
        try {
          agentsCatalog = typeof opts.agentsCatalogProvider === 'function'
            ? await opts.agentsCatalogProvider(workspace, state)
            : undefined
        } catch {
          agentsCatalog = undefined
        }
        // 长跑可见性 R1：活动快照「长跑」区**只读**预读（provider 由 index.js 接线，复用 session-badges 的
        // `runningLongRunsOf` 单一判定来源：jobs 权威/落盘 mtime 证据）。缺失/异常 ⇒ 不传 ⇒ 该区不出现，
        // ⛔ 不编造数字、不阻断 /board、不新增轮询通道（沿用本请求既有刷新节奏）。
        let longRunsActivity
        try {
          longRunsActivity = typeof opts.activityLongRunsProvider === 'function'
            ? await opts.activityLongRunsProvider(workspace, state)
            : undefined
        } catch {
          longRunsActivity = undefined
        }
        const snapshot = buildBoardSnapshot(state, {
          workspace,
          // 早期版本：行级工作区过滤丢弃时写 trace（真机诊断用）。
          trace: typeof opts.trace === 'function' ? opts.trace : undefined,
          workers: workerRows,
          // 早期版本 A2 [E6-4]：每会话并发读数的绑定会话 + 平台物理容量（读不到 ⇒ undefined ⇒ 面板「—」，不伪造）。
          sessionId: typeof resolved.sessionId === 'string' ? resolved.sessionId : '',
          platformCapacity: capacityOf(),
          // 早期环2：授权范围区数据（sourcePath 只读预读结果 + 槽位读数）。
          scopeSources,
          scopeRunningWorkers: countRunningWorkersInRows(workerRows, workspace),
          ...(scopeMaxConcurrentWorkers !== undefined ? { scopeMaxConcurrentWorkers } : {}),
          memory: memorySnapshot,
          guard: guardInfoOf(opts),
          // O5-R2（D3）：子代理四数（catalog/purged；缺失 ⇒ 快照 agentsPanel 标不可用）。
          agentsCatalog,
          // 长跑可见性 R1：活动快照长跑区只读预读（上文 provider 结果；undefined ⇒ 该区不出现）。
          longRunsActivity,
          settings: settings.ok === true ? { ...settings, settings: mirrorMaxConcurrent(settings.settings, capacityOf()) } : { ok: true, settings: { ...DEFAULT_SETTINGS } },
          // 早期版本：项目公告注入元数据（host 侧 registry；缺失/未注入 ⇒ null）。
          // 早期版本：升级为文件快照 {configured,path,exists,bytes,sha16,updatedAt} + addition 注入证据。
          announcement: (() => {
            try {
              const settingsForAnnounce = settings.ok === true && isObject(settings.settings) ? settings.settings : {}
              const snapshot = readAnnouncementSnapshot(workspace, { settings: settingsForAnnounce })
              let injection = null
              try {
                injection = typeof opts.announcementProvider === 'function' ? opts.announcementProvider(workspace) : null
              } catch {
                injection = null
              }
              return { ...snapshot, injection }
            } catch {
              return null
            }
          })(),
          // 早期版本：备注收件箱只读视图（待读计数/最近已读）。
          notes: (() => {
            try {
              return notes.notesViewOf(workspace)
            } catch {
              return null
            }
          })(),
          // 秘书 → 用户「通告」便签只读视图（全部条数；缺失/不可读 ⇒ 空列表；异常 ⇒ null，不阻断 /board）。
          // G4-R2a [生产接线]：real GET /board ⇒ hold 家族（holdNextRing/rotate hold/秘书 hold）并入
          // `counts.needsAttention`（徽标）与 `items`（行）**同源**；纯快照单测（不经本 handler、不传此键）
          // ⇒ 保持聚合面旧口径（与 deps.notices 同一"显式性"惯例）。
          attentionSourcesHold: true,
          notices: (() => {
            try {
              return noticesViewOf(workspace)
            } catch {
              return null
            }
          })(),
          // 早期版本 Ring3 C1：env+habits 分层只读视图（provider 由 index.js 注入；缺失 ⇒ 快照 null）。
          promptLayers: (() => {
            try { return typeof opts.promptLayersProvider === 'function' ? opts.promptLayersProvider(workspace, state) : undefined } catch { return undefined }
          })(),
          // 早期版本b / 0.6.41 环2：历史归档 UI 删除（R2）⇒ 快照 `archiveHistory` 与
          // provider 接线同步删除；后台归档能力（board action `archive.run` / `superagent_archive`）保留。
          // 早期版本 [任务单 A]：活动心跳数据（事件日志尾 + watchdog 最近 tick；只读）。
          lastEventAt: await readLastEventAt(workspace),
          // 早期版本 R4：compression.milestoneSkip 只读投影数据源（预读结果；null ⇒ 视图显示 null）。
          compressionMilestoneSkip,
          // F11/R4：compression.breakdown 只读投影数据源（provider/state 预读；null ⇒ 快照回退 state 纯函数）。
          compressionBreakdown,
          // 早期版本：退役候选统计用的已归档集合 + 历史 archive 种子（只读；opts 未提供则为空）。
          archiveSeeds: (() => {
            try { return typeof opts.archiveSeeds === 'function' ? opts.archiveSeeds(workspace) : undefined } catch { return undefined }
          })(),
          // 早期版本：项目参考文档链接元数据 + cost（只总 token，取不到标不可得）。
          // 早期版本 R9/H2 [R4-07]：传**已加载 settings**（settings.archiveDir 覆盖时「存档」组扫正确目录；
          // provider 内单源归一 = archive-store.archiveSettingsOf，缺省 DEFAULT_ARCHIVE_DIR）。
          referenceDocs: (() => {
            try { return typeof opts.referenceDocsProvider === 'function' ? opts.referenceDocsProvider(workspace, settings.ok === true && isObject(settings.settings) ? settings.settings : {}) : undefined } catch { return undefined }
          })(),
          // 早期版本 R2 [H4]：面板底部只读「设置」区投影（上方已派生；null ⇒ 客户端显示不可用，不伪造 0 键）。
          settingsReadonly,
          // 早期版本 / 0.6.30：cost 已在上方按绑定会话异步取好（第三参 {sessionId}）；旧客户端字段兼容见 buildBoardSnapshot。
          cost: costSnapshot,
          archivedSessionIds: (() => {
            try { return typeof opts.archivedSessionIds === 'function' ? opts.archivedSessionIds() : undefined } catch { return undefined }
          })(),
          heartbeatAt: (() => {
            try {
              const value = typeof opts.heartbeatAt === 'function' ? opts.heartbeatAt() : null
              return typeof value === 'string' && value !== '' ? value : null
            } catch {
              return null
            }
          })(),
          now: requestNow,
        })
        return sendJson(response, 200, snapshot, { head: request.method === 'HEAD' })
      }),
    },
    {
      method: 'GET/POST',
      path: `${basePath}/settings`,
      handler: guardHandler(async (request, response) => {
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        const capacity = capacityOf()
        // 早期版本 [任务单 A/B]：GET 从 query 取 sessionId；POST 从 body（`{settings,revision,sessionId}` 或扁平）取。
        if (request.method === 'GET' || request.method === 'HEAD') {
          const resolved = await resolveWorkspaceForRequest(opts, sessionIdOf(request))
          if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
          const loaded = await loadSettings(resolved.workspace, { capacity })
          if (loaded.ok !== true) return sendJson(response, 500, loaded)
          return sendJson(response, 200, { ok: true, path: loaded.path, exists: loaded.exists, settings: mirrorMaxConcurrent(loaded.settings, capacity), defaults: loaded.defaults, ignored: loaded.ignored, updatedAt: loaded.updatedAt }, { head: request.method === 'HEAD' })
        }
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use GET or POST' })
        const contentType = String(request.headers?.['content-type'] ?? '')
        if (!contentType.includes('application/json')) return sendJson(response, 415, { ok: false, code: 'board/unsupported-media-type', message: 'POST requires Content-Type: application/json' })
        if (opts.allowActions === false) return sendJson(response, 403, { ok: false, code: 'board/actions-disabled', message: 'settings updates are disabled for this board instance' })
        const body = await readJsonBody(request)
        const resolved = await resolveWorkspaceForRequest(opts, sessionIdOf(request, body))
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        // 前端发 `{settings, revision}` 包装体；同时兼容扁平 patch（旧脚本/测试）。
        const patch = isObject(body) && isObject(body.settings) ? body.settings : body
        if (capacity !== undefined && isObject(patch) && 'maxConcurrent' in patch && patch.maxConcurrent !== capacity) {
          return sendJson(response, 400, { ok: false, code: 'board/invalid-setting', message: `setting "maxConcurrent" follows the platform subagent setting (maxActiveSubagents = ${capacity}); change it in DSH settings → 子智能体` })
        }
        const saved = await saveSettings(resolved.workspace, patch, { capacity })
        if (saved.ok !== true) return sendJson(response, 400, saved)
        // 早期版本 C5：settings 保存（并发上限等变化）⇒ 回调触发 drain（幂等；失败不阻断保存）。
        if (typeof opts.onSettingsSaved === 'function') {
          try { await opts.onSettingsSaved({ workspace: resolved.workspace, changed: saved.changed, settings: saved.settings }) } catch { /* fail-soft */ }
        }
        return sendJson(response, 200, { ...saved, settings: mirrorMaxConcurrent(saved.settings, capacity) })
      }),
    },
    {
      method: 'GET',
      // 早期版本：面板公告弹层降级数据源 —— 只读返回本工作区公告 Markdown 文本。
      // 命中 ⇒ 200 {ok:true, exists:true, text, ...}；未配置/不可读 ⇒ 404（客户端回「未配置项目公告」说明）。
      path: `${basePath}/announcement`,
      handler: guardHandler(async (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use GET' })
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        const resolved = await resolveWorkspaceForRequest(opts, sessionIdOf(request))
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        const workspace = resolved.workspace
        const settings = await loadSettings(workspace, { capacity: capacityOf() })
        const settingsObject = settings.ok === true && isObject(settings.settings) ? settings.settings : {}
        const snapshot = readAnnouncementSnapshot(workspace, { settings: settingsObject })
        if (snapshot.exists !== true) {
          return sendJson(response, 404, {
            ok: false,
            code: 'board/announcement-missing',
            message: '本工作区未配置项目公告（或文件不可读）',
            announcement: snapshot,
            hint: `创建 ${snapshot.configuredPath || DEFAULT_ANNOUNCEMENT_PATH} 后刷新看板即可查看/注入（可在 settings.workspaceAnnouncementPath 覆盖路径）`,
          }, { head: request.method === 'HEAD' })
        }
        const meta = readWorkspaceAnnouncement(workspace, { settings: settingsObject })
        return sendJson(response, 200, {
          ok: true,
          exists: true,
          path: snapshot.path,
          configuredPath: snapshot.configuredPath,
          bytes: snapshot.bytes,
          originalBytes: snapshot.originalBytes,
          sha16: snapshot.sha16,
          updatedAt: snapshot.updatedAt,
          workersEnabled: snapshot.workersEnabled,
          // 早期：公告不再截断（全文注入）；面板展示全文。
          text: typeof meta.text === 'string' ? meta.text : '',
        }, { head: request.method === 'HEAD' })
      }),
    },
    {
      // 早期版本 / 0.6.40 环2：**只读「授权范围」API**。
      // 严格工作区隔离（沿用看板口径：无 sessionId ⇒ 409 board/no-session；解析不到 ⇒ 409 board/no-workspace，
      // 绝不回退全局）；行级防线 = scopeRowWorkspaceVerdict（跨区 scope 行丢弃并在 workspaceFilter 计数）。
      // 只读零写入：不建票、不写 state、不写源文档；源文档只读预读失败 ⇒ 结构化 source-unavailable。
      method: 'GET',
      path: `${basePath}/scopes`,
      handler: guardHandler(async (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use GET' })
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        const resolved = await resolveWorkspaceForRequest(opts, sessionIdOf(request))
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        const workspace = resolved.workspace
        const state = await readState(workspace)
        const scopeSources = await readScopeSources(workspace, state)
        let workerRows = []
        try {
          workerRows = typeof opts.workersProvider === 'function' ? opts.workersProvider() : workers.listWorkers()
        } catch {
          workerRows = []
        }
        let scopeMaxConcurrentWorkers
        try {
          const scopeRuntime = typeof opts.scopeRuntimeProvider === 'function' ? await opts.scopeRuntimeProvider(workspace) : undefined
          if (isObject(scopeRuntime) && Number.isFinite(scopeRuntime.maxConcurrentWorkers)) scopeMaxConcurrentWorkers = scopeRuntime.maxConcurrentWorkers
        } catch { /* fail-soft */ }
        // 早期版本 A2 [E6-4]：每会话「已用/上限」读数（数据=worker 记录 + 票 parent；缺失 ⇒ null 不伪造）。
        // 打回修（attempt2）：workerRows 是**全量**（跨工作区）⇒ 必须按本工作区过滤后再派生读数，
        // 否则多工作区并行时 readings.global.running 偏大（与 scopeRunningWorkers 的过滤口径不一致）。
        const scopeSettings = await loadSettings(workspace, { capacity: capacityOf() })
        const scopeTickets = isObject(state?.tickets) ? state.tickets : {}
        const scopePerSession = perSessionConcurrencyReadingOf({
          settings: scopeSettings.ok === true && isObject(scopeSettings.settings) ? scopeSettings.settings : DEFAULT_SETTINGS,
          workers: workerRows,
          tickets: scopeTickets,
          sessionId: typeof resolved.sessionId === 'string' ? resolved.sessionId : '',
          platformCapacity: capacityOf(),
          workspace,
          workspaceOfTicket: (ticketId) => {
            const row = isObject(scopeTickets[ticketId]) ? scopeTickets[ticketId] : undefined
            return typeof row?.workspaceRoot === 'string' && row.workspaceRoot !== '' ? row.workspaceRoot : undefined
          },
        })
        const section = buildScopesSnapshot(state, {
          workspace,
          now: nowOf({ now }),
          scopeSources,
          scopeRunningWorkers: countRunningWorkersInRows(workerRows, workspace),
          ...(scopeMaxConcurrentWorkers !== undefined ? { scopeMaxConcurrentWorkers } : {}),
          scopePerSession,
          // 早期版本 / 0.6.45 环1：可选只读查询 —— 默认排除已收口归档 scope，
          // `?includeArchived=1` 时一并返回（卡片带 archived 标记；⛔ 零写入、不双写状态）。
          includeArchived: includeArchivedOf(request),
        })
        return sendJson(response, 200, { ok: true, ...section }, { head: request.method === 'HEAD' })
      }),
    },
    {
      // 早期版本 / 0.6.31 Ring2 ⑰：会话行递归运行数徽标 API。
      // 严格工作区隔离（resolveWorkspaceForRequest：无 sessionId ⇒ 409；解析不到 ⇒ 409，绝不回退全局）。
      method: 'GET',
      path: `${basePath}/session-badges`,
      handler: guardHandler(async (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use GET' })
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        const sessionId = sessionIdOf(request)
        if (typeof sessionId !== 'string' || sessionId === '') {
          return sendJson(response, 409, {
            ok: false,
            code: 'session-badges/no-session',
            message: 'sessionId is required: the badge data is bound to one Session workspace (no global fallback)',
          }, { head: request.method === 'HEAD' })
        }
        const resolved = await resolveWorkspaceForRequest(opts, sessionId)
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        const workspace = resolved.workspace
        const settings = await loadSettings(workspace, { capacity: capacityOf() })
        const settingsObject = settings.ok === true && isObject(settings.settings) ? settings.settings : { ...DEFAULT_SETTINGS }
        // 开关关闭 ⇒ 不返回成员数据（客户端据此停止轮询；不渲染不占位）。
        if (settingsObject.sessionRowBadge === false) {
          return sendJson(response, 200, {
            ok: true,
            enabled: false,
            sessionId,
            runningDirect: 0,
            runningDescendants: 0,
            maxDepth: 0,
            members: [],
            intervalSeconds: Number.isInteger(settingsObject.sessionRowBadgeIntervalSeconds) ? settingsObject.sessionRowBadgeIntervalSeconds : DEFAULT_SETTINGS.sessionRowBadgeIntervalSeconds,
            note: 'settings.sessionRowBadge=false（仅本工作区；客户端不轮询/不渲染）',
          }, { head: request.method === 'HEAD' })
        }
        let badge
        try {
          badge = typeof opts.sessionBadgesProvider === 'function'
            ? await opts.sessionBadgesProvider(workspace, sessionId)
            : { ok: false, reason: 'session-badges-provider-unavailable' }
        } catch (error) {
          badge = { ok: false, reason: 'session-badges-provider-failed', message: messageOf(error) }
        }
        const intervalSeconds = Number.isInteger(settingsObject.sessionRowBadgeIntervalSeconds) ? settingsObject.sessionRowBadgeIntervalSeconds : DEFAULT_SETTINGS.sessionRowBadgeIntervalSeconds
        const payload = isObject(badge) ? { ...badge } : { ok: false, reason: 'session-badges-provider-bad-result' }
        if (Array.isArray(payload.members) && payload.members.length > SESSION_BADGES_MAX_NODES) {
          payload.members = payload.members.slice(0, SESSION_BADGES_MAX_NODES)
          payload.membersTruncated = true
        }
        return sendJson(response, 200, {
          enabled: true,
          ...payload,
          ok: payload.ok !== false,
          intervalSeconds,
        }, { head: request.method === 'HEAD' })
      }),
    },
    {
      // 早期版本 R2 D1：**同源只读文件预览端点**。
      // 「打开」= 新窗口打开本端点（浏览器必允许 http 同源；`dsh-resource://` 是客户端资源模型地址、
      // 不是可导航协议 ⇒ 不采纳，依据见 `早期证据目录` §判断过程）。
      // 安全/行为口径：仅本工作区内文件；只读零写入（不写 state/事件/文件）；路径穿越 403；
      // 缺文件 404、非普通文件 400、超大 413、不支持类型 415 —— 全部结构化 JSON 错误，客户端可见失败 + 复制路径兜底。
      // 严格工作区隔离沿用 resolveWorkspaceForRequest（无 sessionId ⇒ 409，解析不到 ⇒ 409，绝不回退全局）。
      method: 'GET',
      path: `${basePath}/file-preview`,
      handler: guardHandler(async (request, response) => {
        if (request.method !== 'GET' && request.method !== 'HEAD') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use GET' })
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        const resolved = await resolveWorkspaceForRequest(opts, sessionIdOf(request))
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        const workspace = resolved.workspace
        let rawPath
        try {
          rawPath = new URL(String(request.url ?? ''), 'http://127.0.0.1').searchParams.get('path')
        } catch {
          rawPath = null
        }
        // ① 纯词法归一 + 越界判定（400/403 结构化；相对/绝对/反斜杠/`..` 全在此处理）。
        const target = resolvePreviewPath(workspace, rawPath ?? undefined)
        if (target.ok !== true) {
          return sendJson(response, Number.isInteger(target.status) ? target.status : 400, {
            ok: false,
            code: target.code,
            message: target.message,
            ...(target.path !== undefined ? { path: target.path } : {}),
            ...(target.status === 403 ? { hint: 'only files inside this workspace can be previewed; use the panel "copy path" action for anything else' } : {}),
          }, { head: request.method === 'HEAD' })
        }
        // ② realpath 二次防线：工作区内符号链接指向区外 ⇒ 403（词法检查无法发现）。
        let realTarget
        let realWorkspace
        try {
          realTarget = await realpath(target.absolute)
          realWorkspace = await realpath(workspace)
        } catch {
          return sendJson(response, 404, { ok: false, code: 'file-preview/not-found', message: 'file is not readable (missing or permission denied)', path: target.relative }, { head: request.method === 'HEAD' })
        }
        if (isPathInside(realWorkspace, realTarget) !== true) {
          return sendJson(response, 403, { ok: false, code: 'file-preview/path-outside-workspace', message: 'file resolves outside the workspace (symlink escape is refused)', path: target.relative }, { head: request.method === 'HEAD' })
        }
        // ②b 受限子目录黑名单（词法判 + realpath 判；.superagent/.git/node_modules/.dsh）⇒ 403。
        // 放在 stat/类型判定之前：受限目录内文件不论扩展名一律拒绝（⛔ 不再落到 415 等其它分支）。
        const restricted = restrictedPreviewSegmentOf(target.relative, realWorkspace, realTarget)
        if (restricted !== null) {
          return sendJson(response, 403, {
            ok: false,
            code: 'file-preview/restricted-path',
            message: 'this path is inside a restricted directory (.superagent / .git / node_modules / .dsh) and cannot be previewed',
            path: target.relative,
          }, { head: request.method === 'HEAD' })
        }
        // ③ 文件性 / 大小 / 类型（不读正文即可判 ⇒ 错误响应无内容泄漏）。
        let fileStat
        try {
          fileStat = await stat(realTarget)
        } catch {
          return sendJson(response, 404, { ok: false, code: 'file-preview/not-found', message: 'file is not readable (missing or permission denied)', path: target.relative }, { head: request.method === 'HEAD' })
        }
        if (fileStat.isFile() !== true) {
          return sendJson(response, 400, { ok: false, code: 'file-preview/not-a-file', message: 'path is not a regular file', path: target.relative }, { head: request.method === 'HEAD' })
        }
        if (fileStat.size > FILE_PREVIEW_MAX_BYTES) {
          return sendJson(response, 413, { ok: false, code: 'file-preview/too-large', message: `file is larger than ${FILE_PREVIEW_MAX_BYTES} bytes (preview refused)`, path: target.relative, bytes: fileStat.size }, { head: request.method === 'HEAD' })
        }
        const preview = previewTypeOf(realTarget)
        if (preview.kind === 'unsupported') {
          return sendJson(response, 415, { ok: false, code: 'file-preview/unsupported-type', message: 'this file type cannot be previewed in the browser (text/image/PDF only)', path: target.relative }, { head: request.method === 'HEAD' })
        }
        // ④ 只读响应：文本一律 `text/plain`（⛔ 不按 text/html 返回 ⇒ 同源无脚本执行面）+ nosniff。
        const headers = {
          'content-type': preview.contentType,
          'content-length': String(fileStat.size),
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-superagent-board': '1',
          ...(preview.kind === 'text' ? { 'content-security-policy': "default-src 'none'" } : {}),
        }
        if (request.method === 'HEAD') {
          try {
            response.writeHead(200, headers)
            response.end()
          } catch { /* response already gone */ }
          return
        }
        let body
        try {
          body = await readFile(realTarget)
        } catch {
          return sendJson(response, 404, { ok: false, code: 'file-preview/not-found', message: 'file is not readable (missing or permission denied)', path: target.relative })
        }
        try {
          response.writeHead(200, { ...headers, 'content-length': String(body.length) })
          response.end(body)
        } catch {
          try { response.end() } catch { /* response already gone */ }
        }
      }),
    },
    {
      // 早期版本 A1 / E7：参考文档「打开」= **系统默认程序打开真实文件**。
      // 按用户要求
      // ⇒ 早期版本 T7 起 = Windows 系统默认关联 / 原生「打开方式」选择器，
      // 不是面板预览（桌面应用下 `window.open` 会静默失效）。客户端按设置 `referenceOpenMode` 选择：
      // system ⇒ 调本端点；preview/browser-tab ⇒ 走同源只读预览（`/file-preview`，不经过本端点）。
      // 本端点安全/行为口径：
      //  - 只允许本工作区内**真实普通文件**：路径归一/越界复用 file-preview（reference-docs.js 单一来源），
      // 再 realpath 二次防线（symlink escape 403）；不存在 404、非普通文件 400；
      //  - 严格工作区隔离沿用 resolveWorkspaceForRequest（无 sessionId ⇒ 409，解析不到 ⇒ 409，绝不回退全局）；
      //  - 系统打开只用 `execFile(command, args[], opts, cb)`（args 数组，⛔ 不拼 shell 字符串）；
      // 早期版本 T7
      // **Windows 系统默认关联**（打开前 `reg query` 只读探测
      // 扩展名默认关联，⛔ 不写注册表）：有默认关联 ⇒ `cmd /c start ""`（opener=system）；
      // 无关联 ⇒ OS 原生「打开方式」选择器 `rundll32.exe shell32.dll,OpenAs_RunDLL`（opener=openas）；
      // 选择器不可用 ⇒ 结构化 `open-file/no-association`/501 + 可执行提示（Windows 设置→默认应用）；
      //    darwin=`open`、linux=`xdg-open`，平台未知 ⇒ 501；
      //    ⛔ exit0 ≠ 已打开 ⇒ 成功 code = `open-file/launched`（system）或 `open-file/openas`（选择器）；
      //  - 可执行/脚本类扩展名拒绝（415 open-file/unsafe-type；`溯源标记`）；
      //  - **只读**：不写 state/账本/文件；200 只回相对路径（⛔ 不回传绝对路径）。
      method: 'POST',
      path: `${basePath}/open-file`,
      handler: guardHandler(async (request, response) => {
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use POST' })
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        if (opts.allowActions === false) return sendJson(response, 403, { ok: false, code: 'board/actions-disabled', message: 'actions are disabled for this board instance' })
        const contentType = String(request.headers?.['content-type'] ?? '')
        if (!contentType.includes('application/json')) return sendJson(response, 415, { ok: false, code: 'board/unsupported-media-type', message: 'POST requires Content-Type: application/json' })
        const body = await readJsonBody(request)
        const resolved = await resolveWorkspaceForRequest(opts, sessionIdOf(request, body))
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        // ① 路径归一/越界 + realpath + stat（containment 复用 file-preview；错误码 open-file/*）。
        const file = await resolveExistingWorkspaceFile(resolved.workspace, isObject(body) ? body.path : undefined)
        if (file.ok !== true) {
          return sendJson(response, Number.isInteger(file.status) ? file.status : 400, {
            ok: false,
            code: file.code,
            message: file.message,
            ...(file.path !== undefined ? { path: file.path } : {}),
            ...(file.status === 403 ? { hint: 'only files inside this workspace can be opened; use the panel "copy path" action for anything else' } : {}),
          })
        }
        // ② 可执行/脚本类扩展名 ⇒ 415（不让工作区内可执行文件被系统默认程序启动）。
        if (isUnsafeOpenExtension(file.absolutePath)) {
          return sendJson(response, 415, {
            ok: false,
            code: 'open-file/unsafe-type',
            message: 'refusing to launch executable/script-like file types with the system default program',
            path: file.relativePath,
          })
        }
        // ③ 系统默认关联打开（无关联 ⇒ Windows 原生「打开方式」选择器）→ 结构化失败
        //    （早期版本 T7：去 VSCode 硬编码，跨平台可发布）。
        // 测试注入口：opts.openFileExecFile / opts.openFilePlatform
        //    （fake execFile 记录并应答 reg query / cmd / rundll32，不会真的拉起程序）。
        const opened = await openWorkspaceFile(file.absolutePath, {
          ...(typeof opts.openFilePlatform === 'string' ? { platform: opts.openFilePlatform } : {}),
          ...(typeof opts.openFileExecFile === 'function' ? { execFileImpl: opts.openFileExecFile } : {}),
        })
        if (opened.ok !== true) {
          // 失败 = 结构化 code（⛔ exit0 假成功；no-association 附带可执行提示 hint）。
          return sendJson(response, Number.isInteger(opened.status) ? opened.status : 500, {
            ok: false,
            code: opened.code,
            message: opened.message,
            ...(typeof opened.platform === 'string' ? { platform: opened.platform } : {}),
            ...(typeof opened.hint === 'string' && opened.hint !== '' ? { hint: opened.hint } : {}),
            ...(typeof opened.errorCode === 'string' ? { errorCode: opened.errorCode } : {}),
            path: file.relativePath,
          })
        }
        const opener = typeof opened.opener === 'string' && opened.opener !== '' ? opened.opener : 'system'
        const code = typeof opened.code === 'string' && opened.code !== '' ? opened.code : 'open-file/launched'
        return sendJson(response, 200, {
          ok: true,
          code,
          // `mode` 兼容旧前端（早期版本固定 system）；早期版本起 = 实际 opener（system / openas）。
          mode: opener,
          opener,
          platform: opened.platform,
          ...(Number.isInteger(opened.launcherExit) ? { launcherExit: opened.launcherExit } : {}),
          path: file.relativePath,
        })
      }),
    },
    {
      method: 'POST',
      path: `${basePath}/action`,
      handler: guardHandler(async (request, response) => {
        const origin = originAllowed(request, opts, serverOrigin)
        if (origin.ok !== true) return sendJson(response, 403, origin)
        if (request.method !== 'POST') return sendJson(response, 405, { ok: false, code: 'board/method-not-allowed', message: 'use POST' })
        const contentType = String(request.headers?.['content-type'] ?? '')
        if (!contentType.includes('application/json')) return sendJson(response, 415, { ok: false, code: 'board/unsupported-media-type', message: 'POST requires Content-Type: application/json' })
        if (opts.allowActions === false) return sendJson(response, 403, { ok: false, code: 'board/actions-disabled', message: 'actions are disabled for this board instance' })
        const body = await readJsonBody(request)
        // 早期版本 [任务单 A/B]：动作请求带 sessionId ⇒ 按该会话工作区执行（不串项目，不回落全局）。
        const resolved = await resolveWorkspaceForRequest(opts, sessionIdOf(request, body))
        if (resolved.ok !== true) return sendNoWorkspace(response, resolved)
        const action = typeof body?.action === 'string' ? body.action : undefined
        if (action === undefined) return sendJson(response, 400, { ok: false, code: 'board/invalid-payload', message: 'body.action is required' })
        const result = await dispatchAction(action, body, depsForWorkspace(resolved.workspace))
        return sendJson(response, result.ok === true ? 200 : 400, result)
      }),
    },
    {
      method: 'ANY',
      path: `${basePath}/`,
      kind: 'prefix',
      handler: guardHandler(async (request, response) => {
        return sendJson(response, 404, { ok: false, code: 'board/not-found', message: `unknown board API path: ${String(request.url ?? '')}` })
      }),
    },
  ]

  const disposers = []
  try {
    for (const route of routes) {
      const registration = { kind: route.kind === 'prefix' ? 'prefix' : 'exact', path: route.path, handler: route.handler }
      const dispose = server.register(registration)
      if (typeof dispose === 'function') {
        disposers.push(dispose)
        try {
          ctx?.effect?.(() => dispose, `superagent.board.route:${route.path}`)
        } catch {
          /* effect is optional (tests pass a fake ctx without it) */
        }
      }
    }
  } catch (error) {
    for (const dispose of disposers.splice(0).reverse()) {
      try {
        dispose()
      } catch {
        /* best-effort cleanup */
      }
    }
    return { ok: false, code: 'board/route-conflict', message: `failed to register board routes: ${messageOf(error)}` }
  }

  return {
    ok: true,
    basePath,
    routes: routes.map((route) => ({ method: route.method, path: route.path, kind: route.kind === 'prefix' ? 'prefix' : 'exact' })),
    origin: serverOrigin ?? null,
    dispose: () => {
      for (const dispose of disposers.splice(0).reverse()) {
        try {
          dispose()
        } catch {
          /* best-effort */
        }
      }
    },
  }
}
