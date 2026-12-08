// plugin/host/tools/archive-cleanup.js — archive（O4-R2 起含原 archive_restore 合并）/session_cleanup/agent_cleanup/watchdog_control（工具层参数校验 + hook 转发）
//
// O3-R1 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （1863–2095），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。
//
// O4-R2（类A · 用户裁定 A：硬合并）：`superagent_archive` + `superagent_archive_restore` 合并为单工具
// `superagent_archive({action:'list'|'apply'|'restore'})`（缺省 list 只读）——原 archiveRestoreTool 逻辑
// 并入 archiveTool 的 action=restore 分支（复用 ledger-archive.js 既有 runLedgerRestore，⛔ 未重写语义）；
// 安全门不变（dryRun 缺省 true；apply/restore 需显式 dryRun:false；恢复只加缺失行/不删不改归档文件）。

import { LIMITS, enumArg, fail, intArg, sessionIdOf, stringArg } from './args.js'
import { fireHook, setToolHooks } from './hook-state.js'
import { appendEvent, readState, resolveWorkspace, withState } from '../storage.js'
import * as followups from '../chain-followups.js'
import { AGENT_CLEANUP_LIMITS_NOTE } from '../agents-cleanup.js'
import * as managers from '../managers.js'
import { DEFAULT_LEDGER_ARCHIVE_SCOPE, LEDGER_ARCHIVE_SCOPES, listLedgerArchives, runArchive as runLedgerArchive, runLedgerRestore } from '../ledger-archive.js'
import { MAX_BATCH_IDS as SESSION_CLEANUP_MAX_IDS, SESSION_CLEANUP_ACTIONS, SESSION_CLEANUP_LIMITS_NOTE } from '../session-cleanup.js'
import { WATCHDOG_CONTROL_ACTIONS, WATCHDOG_CONTROL_LIMITS, WATCHDOG_HOLD_SCOPES } from '../watchdog-control.js'

async function agentCleanup(ctx, args, exec) {
  // 早期版本：参数校验（boolean 显式；避免字符串被静默当真/当假）。
  if (args?.dryRun !== undefined && typeof args.dryRun !== 'boolean') fail('superagent/invalid-args', '`dryRun` must be a boolean')
  if (args?.includeOrphans !== undefined && typeof args.includeOrphans !== 'boolean') fail('superagent/invalid-args', '`includeOrphans` must be a boolean')
  const workspace = resolveWorkspace(ctx, exec)
  const dryRun = args?.dryRun !== false
  const includeOrphans = args?.includeOrphans === true
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  // 早期版本 C3：误归档恢复入口（workspaceRegistry.unarchiveSession 可用时工具化恢复；
  // 不可用 ⇒ 宿主返回 unarchive-unavailable，由 manager-archived critical 告警 + 强轮换接管兜底）。
  const recoverSessionId = stringArg(args, 'recoverSessionId', { max: 200, fallback: '' })
  if (recoverSessionId !== '') {
    const recovered = await fireHook('managerRecover', { workspace, sessionId: recoverSessionId })
    if (recovered === undefined) {
      return { ok: false, code: 'agent-cleanup-unavailable', message: 'manager recover hook 未接线（index.js setToolHooks.managerRecover）', limits: AGENT_CLEANUP_LIMITS_NOTE }
    }
    return recovered
  }
  const result = await fireHook('agentCleanup', { workspace, dryRun, includeOrphans, reason })
  if (result === undefined) {
    return { ok: false, code: 'agent-cleanup-unavailable', message: 'agent cleanup hook 未接线（index.js setToolHooks.agentCleanup）', limits: AGENT_CLEANUP_LIMITS_NOTE }
  }
  return result
}

/**
 * 账本归档 / 恢复统一入口（`superagent_archive`；O4-R2 硬合并自原 `superagent_archive` + `superagent_archive_restore`）。
 *
 * - `action`：`list`（缺省，只读；零写入）｜`apply`（账本全量归档）｜`restore`（manifest 回注恢复）。
 * - `list`：列 `.superagent/归档/` 各日期目录的账本归档（manifest 存在/运行数/账本文件数/可回注行数/bytes/
 *   文件清单，零写入）；`date` 可用作过滤。
 * - `apply`（原 archive 语义）：
 *   - `scope`：ledger（终态链/票 + followups/escalations/watchdog.dismissed/managers/旧快照超期摘除）｜
 *     events（events.jsonl 按日期/行数滚动）｜archives（fw-supreagent/归档 保留最新，更旧下沉）｜
 *     evidence（.superagent/tmp 超期证据白名单）｜all；
 *   - `dryRun` 缺省 **true**（只出清单零写入）；显式 `dryRun:false` 才真正搬运；
 *   - 写入只走 `withState`（账本摘除 + `state.archiveFiles.__ledger__` 指针）；只移不删 + manifest/README + 幂等；
 *   - 返回清单/计数/bytes/路径；审计事件 `archive/run`（apply 才写）。
 * - `restore`（原 archive_restore 语义；需 `date`）：
 *   - `dryRun` 缺省 **true**（只出恢复清单：逐文件 sha256/bytes 校验 + 逐行 可回注/已存在/冲突）；
 *     显式 `dryRun:false` 才经 `withState` 把缺失行加回账本；
 *   - 安全：完整性失败（manifest 缺 path/sha256/bytes/movedFrom、文件缺失/sha 不符/未知 kind）⇒ 整批不写；
 *     账本现行行不覆盖（冲突跳过并报告）；幂等（重复 apply restored=0）；审计事件 `archive/restore`；
 *   - 仅秘书面注册（恢复=用户侧回退动作；总管面/执行者面不装，避免总管自行改账本历史）。
 */
async function archiveTool(ctx, args, exec) {
  if (args?.dryRun !== undefined && typeof args.dryRun !== 'boolean') fail('superagent/invalid-args', '`dryRun` must be a boolean')
  const workspace = resolveWorkspace(ctx, exec)
  const action = enumArg(args, 'action', ['list', 'apply', 'restore'], { fallback: 'list' })
  if (action === 'list') {
    const date = stringArg(args, 'date', { max: 20, fallback: '' })
    const rows = await listLedgerArchives(workspace, { date: date === '' ? undefined : date })
    return {
      ok: true,
      action: 'list',
      dryRun: true,
      workspace,
      count: rows.length,
      archives: rows,
      note: '只读清单（零写入）；归档用 action=apply（缺省 dryRun:true，确认清单后显式 dryRun:false），恢复用 action=restore + date（缺省 dryRun:true）',
    }
  }
  if (action === 'restore') {
    const date = stringArg(args, 'date', { max: 20, fallback: '' })
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('superagent/invalid-args', '`date` is required for action=restore (YYYY-MM-DD)')
    const dryRun = args?.dryRun !== false
    const result = await runLedgerRestore({ workspace, date, dryRun, deps: { readState, withState, appendEvent } })
    return result
  }
  // action === 'apply'：原 archive 语义（参数解析/写入路径/返回体逐字保留）。
  const scope = enumArg(args, 'scope', [...LEDGER_ARCHIVE_SCOPES], { fallback: DEFAULT_LEDGER_ARCHIVE_SCOPE })
  const before = stringArg(args, 'before', { max: 40, fallback: '' })
  const keepRecent = intArg(args, 'keepRecent', { min: 1, max: 3650, fallback: undefined })
  const dryRun = args?.dryRun !== false
  const result = await runLedgerArchive({
    workspace,
    scope,
    ...(before === '' ? {} : { before }),
    ...(keepRecent === undefined ? {} : { keepRecent }),
    dryRun,
    deps: { readState, withState, appendEvent },
  })
  return result
}

/**
 * 早期版本 / 0.6.36 环4：
 * 会话/子代理**真删核心**（`superagent_session_cleanup`）。
 *
 * - `action`：`list`（只读候选清单；零写入）｜`purge`（手动永久删 DSH 会话目录，默认 dryRun=true + 二次确认；
 *   回收站 trash/restore 已于 O5-R2 下线，不再提供）；
 * - `ids`：显式目标会话 id 列表（purge 执行时必须显式；dryRun 可省=预览候选）；
 * - `dryRun` 缺省 **true**（零写入清单）；`confirm`：purge 专用，单 id 传 `'<id>'`，批量传 `true`
 *   （且须先在同一进程跑过 purge dryRun 出清单）；`force`：活跃/非候选会话的显式放行（会进报告）；
 * - 执行体走 index.js `setToolHooks.sessionCleanup`（真实 DSH seam：dshHomePath/sessions/
 *   workspaceRegistry/storageDomain/schedule/subagents/ctx.emit），工具层只做参数校验；
 * - ⛔ 不得未经用户/lead 确认直接删：默认 dryRun；purge 二次确认；真实删除留用户批准后。
 */
async function sessionCleanupTool(ctx, args, exec) {
  if (args?.dryRun !== undefined && typeof args.dryRun !== 'boolean') fail('superagent/invalid-args', '`dryRun` must be a boolean')
  if (args?.force !== undefined && typeof args.force !== 'boolean') fail('superagent/invalid-args', '`force` must be a boolean')
  const action = enumArg(args, 'action', [...SESSION_CLEANUP_ACTIONS], { fallback: 'list' })
  const ids = (() => {
    if (args?.ids === undefined) return undefined
    if (!Array.isArray(args.ids)) fail('superagent/invalid-args', '`ids` must be an array of session id strings')
    const out = []
    for (const value of args.ids) {
      if (typeof value !== 'string' || value.trim() === '') fail('superagent/invalid-args', '`ids[]` must be non-empty strings')
      out.push(value.trim())
    }
    if (out.length > SESSION_CLEANUP_MAX_IDS) fail('superagent/invalid-args', `At most ${SESSION_CLEANUP_MAX_IDS} ids per call`)
    return out
  })()
  const confirm = (() => {
    if (args?.confirm === undefined) return undefined
    if (typeof args.confirm === 'string') return args.confirm.trim()
    if (typeof args.confirm === 'boolean') return args.confirm
    fail('superagent/invalid-args', '`confirm` must be a boolean or a session id string')
    return undefined
  })()
  const reason = stringArg(args, 'reason', { max: LIMITS.reason, fallback: '' })
  const dryRun = args?.dryRun !== false
  const force = args?.force === true
  const workspace = resolveWorkspace(ctx, exec)
  const result = await fireHook('sessionCleanup', {
    workspace,
    action,
    ...(ids === undefined ? {} : { ids }),
    dryRun,
    ...(confirm === undefined ? {} : { confirm }),
    force,
    ...(reason === '' ? {} : { reason }),
  })
  if (result === undefined) {
    return {
      ok: false,
      code: 'session-cleanup-unavailable',
      message: 'session cleanup hook 未接线（index.js setToolHooks.sessionCleanup）',
      limits: SESSION_CLEANUP_LIMITS_NOTE,
    }
  }
  return result
}

/**
 * 早期版本 / 0.6.37 环6：秘书面 `superagent_watchdog_control`。
 *
 * 工具层只做**参数校验/整形**（与 executor 双重校验：工具层给模型可读错误，executor 再兜一层）；
 * 执行体在 index.js `setToolHooks.watchdogControl`：
 *  - `set` ⇒ `board.saveSettings({selfCheckMinutes})` + **立即** `watchdogRunner.reschedule()`（不重启 DSH）；
 *  - `hold`/`resume` ⇒ 写 `state.watchdog.holds`（per-workspace 账本，供 watchdog-runner 叠加静默）；
 *  - 审计事件 `watchdog/settings-updated|hold-set|hold-clear|hold-expired`。
 * ⛔ 仅影响周期自检：不能关真异常告警/L1–L3（阈值/层级不变）。
 */
async function watchdogControlTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const action = enumArg(args, 'action', [...WATCHDOG_CONTROL_ACTIONS], { fallback: 'status' })
  const originSessionId = sessionIdOf(exec)
  /** @type {object} */
  const payload = { action, workspace, by: originSessionId }
  if (action === 'set') {
    if (args?.enabled !== undefined && typeof args.enabled !== 'boolean') {
      fail('superagent/invalid-args', '`enabled` must be a boolean')
    }
    if (args?.intervalMinutes !== undefined && args.intervalMinutes !== null) {
      const value = typeof args.intervalMinutes === 'number' ? args.intervalMinutes : Number(args.intervalMinutes)
      const { min, max } = WATCHDOG_CONTROL_LIMITS.intervalMinutes
      if (!Number.isInteger(value) || (value !== 0 && (value < min || value > max))) {
        fail('superagent/invalid-args', `\`intervalMinutes\` must be 0 (off) or an integer between ${min} and ${max}`)
      }
      payload.intervalMinutes = value
    }
    if (args?.enabled !== undefined) payload.enabled = args.enabled
    if (payload.enabled === undefined && payload.intervalMinutes === undefined) {
      fail('superagent/invalid-args', '`set` requires `enabled` or `intervalMinutes`')
    }
  } else if (action === 'hold') {
    const scope = enumArg(args, 'scope', [...WATCHDOG_HOLD_SCOPES], { required: true })
    const id = stringArg(args, 'id', { max: 80, fallback: '' })
    if (scope !== 'workspace' && id === '') fail('superagent/invalid-args', `\`id\` is required when scope=${scope}`)
    if (scope === 'workspace' && id !== '') fail('superagent/invalid-args', '`id` is not allowed when scope=workspace')
    payload.scope = scope
    if (id !== '') payload.id = id
    payload.reason = stringArg(args, 'reason', { required: true, max: WATCHDOG_CONTROL_LIMITS.reasonMax })
    const note = stringArg(args, 'note', { max: WATCHDOG_CONTROL_LIMITS.noteMax, fallback: '' })
    if (note !== '') payload.note = note
    const hasTtl = args?.ttlMinutes !== undefined && args.ttlMinutes !== null
    const hasExpiresAt = args?.expiresAt !== undefined && args.expiresAt !== null && String(args.expiresAt).trim() !== ''
    const { min, max } = WATCHDOG_CONTROL_LIMITS.ttlMinutes
    if (hasTtl) {
      const value = typeof args.ttlMinutes === 'number' ? args.ttlMinutes : Number(args.ttlMinutes)
      if (!Number.isInteger(value) || value < min || value > max) {
        fail('superagent/invalid-args', `\`ttlMinutes\` must be an integer between ${min} and ${max}`)
      }
      payload.ttlMinutes = value
    }
    if (hasExpiresAt) {
      const expiresAt = stringArg(args, 'expiresAt', { max: 60 })
      const ms = Date.parse(expiresAt)
      if (Number.isNaN(ms)) fail('superagent/invalid-args', '`expiresAt` must be an ISO timestamp')
      if (!hasTtl) payload.expiresAt = new Date(ms).toISOString()
    }
    if (!hasTtl && !hasExpiresAt) {
      fail('superagent/invalid-args', '`ttlMinutes` (5–1440) or `expiresAt` (ISO, future) is required — infinite silence is not allowed')
    }
  } else if (action === 'resume') {
    const holdId = stringArg(args, 'holdId', { max: 120, fallback: '' })
    const scopeArg = args?.scope === undefined || args.scope === null || args.scope === ''
      ? ''
      : enumArg(args, 'scope', [...WATCHDOG_HOLD_SCOPES], {})
    const id = stringArg(args, 'id', { max: 80, fallback: '' })
    if (holdId === '' && scopeArg === '') fail('superagent/invalid-args', '`resume` requires `holdId` or `scope`')
    if (scopeArg !== '' && scopeArg !== 'workspace' && id === '') {
      fail('superagent/invalid-args', `\`id\` is required when scope=${scopeArg}`)
    }
    if (holdId !== '') payload.holdId = holdId
    if (scopeArg !== '') payload.scope = scopeArg
    if (id !== '') payload.id = id
  }
  const result = await fireHook('watchdogControl', payload)
  if (result === undefined) {
    return {
      ok: false,
      code: 'superagent/watchdog-control-unavailable',
      message: 'watchdog control hook 未接线（index.js setToolHooks.watchdogControl）；请检查插件装配（旧看板 settings 仍可用）',
    }
  }
  return result
}


export { agentCleanup, archiveTool, sessionCleanupTool, watchdogControlTool }
