// plugin/host/tools/session-ops.js — 会话运营只读/轻写工具族（notes/notices/settings/context_attribution）
//
// O3-R2 纯移动（类A）：本文件内容逐字取自 plugin/host/tools-main.js 的对应段
// （3290–3527），未改 handler 函数体/参数解析/schema/描述/工具名。
// 只新增：本文件头 import 语句 + 文末 export 名单（供 tools-main.js / 兄弟模块引用）。

import { appendEvent, readState, resolveWorkspace, withState } from '../storage.js'
import { CONTEXT_ATTRIBUTION_ACTIONS, createContextAttributionToolHandler } from '../context-attribution.js'
import { consumeNotes, formatNotesBlock, noteTargetVisibleTo, readNotes } from '../notes.js'
import { clearNotices, writeNotice } from '../notices.js'
import { enumArg, fail, sessionIdOf, stringArg } from '../tools/args.js'
import { fireHook, setToolHooks, toolHooks } from '../tools/hook-state.js'

// ---------------------------------------------------------------------------
// User 备注收件箱（早期版本）
// ---------------------------------------------------------------------------

/**
 * `superagent_note_list`：只读列出待读 + 最近已读（面板「待读 N 条」同源）。
 *
 * dev98 T2（D6）：可选 `sessionId` —— 只列「通用（无目标）+ 目标=该会话」的待读（保留其它会话目标）；
 * 缺省=全部（兼容旧调用）。行内只增 `targetSessionId`/`originSessionId`（旧记录无字段 ⇒ null，不伪造）。
 */
async function noteListTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const read = readNotes(workspace)
  const requestedSessionId = typeof args?.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId.trim() : undefined
  const visiblePending = requestedSessionId === undefined
    ? read.pending
    : read.pending.filter((row) => noteTargetVisibleTo(row, requestedSessionId))
  const listRowOf = (row, textLimit) => ({
    id: row.id,
    text: row.text.slice(0, textLimit),
    createdAt: row.createdAt,
    targetSessionId: typeof row.targetSessionId === 'string' && row.targetSessionId !== '' ? row.targetSessionId : null,
    originSessionId: typeof row.originSessionId === 'string' && row.originSessionId !== '' ? row.originSessionId : null,
  })
  return {
    ok: true,
    workspace,
    ...(requestedSessionId === undefined ? {} : { sessionId: requestedSessionId }),
    pending: visiblePending.length,
    total: read.notes.length,
    pendingItems: visiblePending.map((row) => listRowOf(row, 500)),
    recentConsumed: read.consumed.slice(-5).reverse().map((row) => ({
      ...listRowOf(row, 200),
      consumedAt: row.consumedAt ?? null,
      consumedBy: row.consumedBy ?? null,
    })),
    error: read.error ?? null,
  }
}

/**
 * `superagent_note_consume`：读取 pending 并**标记 consumed**（返回可注入块；幂等）。
 *
 * dev98 T2（D6）：多会话过滤 —— 显式 `sessionId` 参数优先，缺省=调用方会话（`sessionIdOf(exec)`）；
 * 只消费「通用 + 目标=本会话」，**保留其它会话目标**的 pending。两者都取不到（脚本/旧调用）⇒ 旧全消费。
 */
async function noteConsumeTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const read = readNotes(workspace)
  const explicitSessionId = typeof args?.sessionId === 'string' && args.sessionId.trim() !== '' ? args.sessionId.trim() : undefined
  const sessionFilter = explicitSessionId ?? (sessionIdOf(exec) ?? undefined)
  const visiblePending = sessionFilter === undefined
    ? read.pending
    : read.pending.filter((row) => noteTargetVisibleTo(row, sessionFilter))
  const sessionExtra = sessionFilter === undefined ? {} : { sessionId: sessionFilter }
  if (read.pending.length === 0) {
    return { ok: true, workspace, ...sessionExtra, consumed: 0, pending: 0, block: '', note: '没有待读备注' }
  }
  if (visiblePending.length === 0) {
    return {
      ok: true,
      workspace,
      ...sessionExtra,
      consumed: 0,
      pending: read.pending.length,
      block: '',
      note: '没有发给本会话/通用的待读备注（其它会话目标保留 pending）',
    }
  }
  const consumed = consumeNotes(workspace, {
    ids: visiblePending.map((row) => row.id),
    by: 'secretary:note_consume',
    ...(sessionFilter === undefined ? {} : { sessionId: sessionFilter }),
  })
  if (consumed.ok !== true) {
    return { ok: false, code: consumed.code ?? 'notes-consume-failed', message: consumed.message ?? 'consume failed', pending: read.pending.length }
  }
  return {
    ok: true,
    workspace,
    ...sessionExtra,
    consumed: consumed.consumed.length,
    pending: consumed.pending,
    block: formatNotesBlock(consumed.consumed),
  }
}

// ---------------------------------------------------------------------------
// 秘书 → 用户 通告便签（面板只读展示；写入口仅秘书面工具）
// ---------------------------------------------------------------------------

/** `superagent_notice_write`：追加一条通告（落 `<workspace>/.superagent/notices.json`）。 */
async function noticeWriteTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const text = args?.text
  if (typeof text !== 'string') fail('superagent/invalid-args', '`text` must be a string')
  const written = await writeNotice(workspace, text)
  if (written.ok !== true) {
    return { ok: false, code: written.code ?? 'notice/write-failed', message: written.message ?? 'write failed' }
  }
  await appendEvent(workspace, {
    kind: 'notice/write',
    noticeId: written.id,
    textBytes: written.textBytes,
    total: written.total,
    originSessionId: sessionIdOf(exec),
  })
  return { ok: true, workspace, id: written.id, total: written.total, path: written.path }
}

/** `superagent_notice_clear`：按 id 删单条 / 无 id 全清（幂等；只写通告文件）。 */
async function noticeClearTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const id = args?.id
  if (id !== undefined && id !== null && typeof id !== 'string') fail('superagent/invalid-args', '`id` must be a string')
  const wanted = typeof id === 'string' ? id.trim() : ''
  const cleared = await clearNotices(workspace, wanted === '' ? {} : { id: wanted })
  if (cleared.ok !== true) {
    return { ok: false, code: cleared.code ?? 'notice/write-failed', message: cleared.message ?? 'clear failed' }
  }
  // 幂等 no-op（changed:false）不发事件：避免同值无变化留下审计噪音。
  if (cleared.changed === true) {
    await appendEvent(workspace, {
      kind: 'notice/clear',
      ...(wanted === '' ? {} : { noticeId: wanted }),
      textBytes: 0,
      total: cleared.total,
      originSessionId: sessionIdOf(exec),
    })
  }
  return {
    ok: true,
    workspace,
    removed: cleared.removed,
    total: cleared.total,
    changed: cleared.changed,
    path: cleared.path,
  }
}

// ---------------------------------------------------------------------------
// 设置口径（早期版本 R1）
// ---------------------------------------------------------------------------

/**
 * `superagent_settings_list`：按自然语言名词/别名/key **只读**查询设置口径（S3：按需查询；
 * ⛔ 设置清单不常驻提示词）。
 *
 * - 返回：中文名/key/别名/当前值/默认值/范围枚举/影响/修改方式/风险等级；高风险键标 `highRisk`+`userOnly`
 *   （仅用户明话可改）；无参 ⇒ 全部键精简列表；未知名词 ⇒ `matches:[]` + `hint`（⛔ 不猜、不抛错）。
 * - **只读**：执行体由 index.js `setToolHooks.settingsList` 接线（`board.loadSettings` 只读 + schema 派生；
 * 不写 settings、不写账本、不 append 事件）。工具层只做参数校验 + hook 转发（与 watchdog_control 同模式，
 * 保持「工具层零看板依赖」架构不变量；单一来源仍是 board.js#SETTINGS_RULES）。
 */
async function settingsListTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const query = stringArg(args, 'query', { max: 200, fallback: '' })
  const key = stringArg(args, 'key', { max: 80, fallback: '' })
  const result = await fireHook('settingsList', {
    workspace,
    ...(query !== '' ? { query } : {}),
    ...(key !== '' ? { key } : {}),
  })
  if (result === undefined) {
    return {
      ok: false,
      code: 'superagent/settings-catalog-unavailable',
      message: '设置口径 hook 未接线（index.js setToolHooks.settingsList）；全量口径见 docs/设置口径.md。',
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// 上下文划分 ack/check（早期版本 D2-R3 / P5）
// ---------------------------------------------------------------------------

/** 惰性单例（工具处理器无状态；readState/withState 为 storage 单源）。 */
let contextAttributionToolExecutor = null
function contextAttributionToolExecutorOf() {
  if (contextAttributionToolExecutor === null) {
    contextAttributionToolExecutor = createContextAttributionToolHandler({
      readState,
      withState,
      now: () => new Date().toISOString(),
      // 早期版本 F5 Ring3（ring-plan §R3.2-1）：ack 后增量刷新依赖由 index.js 经 toolHooks 装配注入
      // （工具层零 F5 依赖；未接线 ⇒ 返回 undefined ⇒ handler 不刷新＝旧行为逐字不变）。
      refreshContext: (input) => {
        const fn = toolHooks?.contextAttributionRefresh
        return typeof fn === 'function' ? fn(input) : Promise.resolve(undefined)
      },
    })
  }
  return contextAttributionToolExecutor
}

/**
 * `superagent_context_attribution`：上下文归属 ack/check（**仅秘书/lead 面**=SECRETARY_ONLY）。
 *
 * - `action:'check'`：只读返回未 ack 轮次/最近 acked/scope 重整/会话基准 + 映射表 task 列表（零写副作用）；
 * - `action:'ack'`：lead 判断后记账：`targets`（旧 task key 或 scope→chain→ticket 树地址，写回 `.superagent/context-tasks.json` v2 叶子，rounds 去重升序）
 * 或 `noOwner:true`（判无归属；⛔ 不写 mapping，留会话 3 轮/3h 地板）或 `scopeId`（清该 scope 的重整提醒 +
 * 陈旧提醒收口：整 scope 一条 ack；⛔ 不隐式 ack 未判断轮次）；
 * 幂等（重复 ack 同一轮 ⇒ alreadyAcked，不重复写）；映射缺 task key ⇒ fail-closed（⛔ 代码不自动建任务）。
 * - 交接修复 A3：`sessionId`（可选）=**目标会话**
 *   （显式收口旧 lead 会话的轮次；缺省=本会话）；`by` 单独传**调用者会话** ⇒ 审计 ackBy 记谁 ack。
 * - ⛔ 归属判断归 lead（模型判断）；⛔ 代码不自动判定；⛔ 不改链派发门禁（不是链门，不阻断链/票派发）。
 */
async function contextAttributionTool(ctx, args, exec) {
  const workspace = resolveWorkspace(ctx, exec)
  const action = enumArg(args, 'action', [...CONTEXT_ATTRIBUTION_ACTIONS], { fallback: 'check' })
  const callerSessionId = sessionIdOf(exec) ?? ''
  // A3：显式 `sessionId` = 目标会话作用域（旧 lead 跨会话收口）；缺省=调用者（旧行为逐字不变）。
  const sessionId = stringArg(args, 'sessionId', { max: 120, fallback: '' }) || callerSessionId
  const rounds = args?.rounds
  if (rounds !== undefined && !Array.isArray(rounds)) fail('superagent/invalid-args', '`rounds` must be an array of positive integers')
  const targets = args?.targets
  if (targets !== undefined && !Array.isArray(targets)) fail('superagent/invalid-args', '`targets` must be an array of task keys')
  const noOwner = args?.noOwner === true
  const reason = stringArg(args, 'reason', { max: 500, fallback: '' })
  const note = stringArg(args, 'note', { max: 1000, fallback: '' })
  const scopeId = stringArg(args, 'scopeId', { max: 80, fallback: '' })
  return contextAttributionToolExecutorOf()({
    workspace,
    sessionId,
    // A3：审计 ackBy 记调用者（不是目标会话；调用者不可得 ⇒ 执行体按 sessionId/'lead' 兼容）。
    by: callerSessionId,
    action,
    ...(Array.isArray(rounds) ? { rounds } : {}),
    ...(Array.isArray(targets) ? { targets } : {}),
    ...(noOwner ? { noOwner: true } : {}),
    ...(reason === '' ? {} : { reason }),
    ...(note === '' ? {} : { note }),
    ...(scopeId === '' ? {} : { scopeId }),
  })
}



export { noteListTool, noteConsumeTool, noticeWriteTool, noticeClearTool, settingsListTool, contextAttributionTool }
