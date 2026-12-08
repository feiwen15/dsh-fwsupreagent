/**
 * notes.js — 早期版本（面板「User 备注收件箱」）：
 * **给秘书留言**的持久收件箱（面板写入 → 秘术下次激活读取并清空）。
 *
 * 按用户要求

 *
 * 存储（workspace 作用域，只写工作区）：
 *   `<workspace>/.superagent/notes.json` →
 *   `{ schemaVersion:1, notes:[{id,text,createdAt,status:'pending'|'consumed',consumedAt?,consumedBy?}] }`
 * 上限：单条 text ≤ 4096 UTF-8 字节；pending ≤ 20 条（超出拒绝并提示）；总数软上限 200
 * （超出时裁剪最旧的 consumed 审计行，pending 永不裁剪）。
 *
 * 语义：
 *  - 写入即持久（不依赖 DSH 消息/定时器）；
 *  - 读取与清空：`pendingNotes` → `formatNotesBlock` 注入 + `consumeNotes` 标 consumed（保留审计）；
 *  - 幂等：同一条只注入一次（consume 先落盘再注入；落盘失败 ⇒ 本次不注入、保留 pending 下次重试）；
 *  - fail-soft：文件缺失/损坏 ⇒ 空列表（不抛、不创建文件，除非真的写入）。
 *
 * 零 `@deepseek-ai/*` import；同步 IO（会话面/pre-step 是同步注入点，notes 文件很小）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
// 早期版本b R1：注入 source 结构化 provenance 载体（备注是 workspace 级，
// 无链号 ⇒ 结构化只有 producer/kind；解析侧 fail-closed 为 resolved:false，不可切）。
import { buildInjectionProvenanceSource } from './chain-provenance.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/** 备注文件（workspace 相对路径）。 */
const NOTES_FILE = join(SUPERAGENT_DIR, 'notes.json')
/** 单条备注上限（UTF-8 字节）。 */
export const NOTE_MAX_BYTES = 4096
/** pending 条数上限。 */
export const NOTE_MAX_PENDING = 20
/** 总条数软上限（裁剪最旧 consumed）。 */
const NOTE_HISTORY_LIMIT = 200
/** schema 版本。 */
const NOTES_SCHEMA_VERSION = 1
/**
 * dev98 T2（D4）：会话 id 白名单（只增归属字段用；与 plugin session id 形态一致）。
 * 非法/缺省 ⇒ 不写该字段（通用），⛔ 不猜、⛔ 静默把非法值当通用（写入侧显式拒绝）。
 */
const NOTE_SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')

/** 合法会话 id 文本（trim 后命中白名单；非法/缺省 ⇒ ''）。 */
function sessionIdFieldOf(value) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return NOTE_SESSION_ID_PATTERN.test(trimmed) ? trimmed : ''
}

/**
 * dev98 T2（D4）：备注行对指定会话是否可见（多会话归属**单点口径**，pre-step/activation/工具面共用）。
 *  - 无目标（`targetSessionId` 缺省）⇒ 通用：所有会话可见；
 *  - 有目标 ⇒ 仅目标会话可见（其它会话**保留 pending**、不消费）。
 * @param {object} row
 * @param {string} sessionId
 * @returns {boolean}
 */
export function noteTargetVisibleTo(row, sessionId) {
  if (!isObject(row)) return false
  const target = textOf(row.targetSessionId)
  if (target === '') return true
  return typeof sessionId === 'string' && sessionId !== '' && target === sessionId
}

/** 备注文件绝对路径。 */
function notesPathOf(workspace) {
  return join(String(workspace ?? ''), NOTES_FILE)
}

/** 空文档。 */
function emptyNotesDoc() {
  return { schemaVersion: NOTES_SCHEMA_VERSION, notes: [] }
}

/** 归一化读到的原始 JSON（容错；坏行/坏形状 ⇒ 跳过）。 */
function normalizeDoc(raw) {
  const doc = emptyNotesDoc()
  if (!isObject(raw)) return doc
  const rows = Array.isArray(raw.notes) ? raw.notes : []
  for (const row of rows) {
    if (!isObject(row)) continue
    const id = textOf(row.id)
    const text = textOf(row.text)
    if (id === '' || text.trim() === '') continue
    const status = row.status === 'consumed' ? 'consumed' : 'pending'
    // dev98 T2（D4）：白名单**必须**补 target/origin（否则读回丢字段）；仅合法会话 id 保留（⛔ 不猜）。
    const targetSessionId = sessionIdFieldOf(row.targetSessionId)
    const originSessionId = sessionIdFieldOf(row.originSessionId)
    doc.notes.push({
      id,
      text,
      createdAt: textOf(row.createdAt),
      status,
      ...(targetSessionId === '' ? {} : { targetSessionId }),
      ...(originSessionId === '' ? {} : { originSessionId }),
      ...(status === 'consumed' ? { consumedAt: textOf(row.consumedAt) || null, consumedBy: textOf(row.consumedBy) || null } : {}),
    })
  }
  return doc
}

/**
 * 读 notes（同步；缺失/损坏/不可读 ⇒ 空列表；永不抛）。
 * @param {string} workspace
 * @param {{readFileSync?:Function, existsSync?:Function}} [deps]
 * @returns {{ok:true, path:string, exists:boolean, error:null|string, notes:object[], pending:object[], consumed:object[]}}
 */
export function readNotes(workspace, deps = {}) {
  const d = isObject(deps) ? deps : {}
  const readFileFn = typeof d.readFileSync === 'function' ? d.readFileSync : readFileSync
  const existsFn = typeof d.existsSync === 'function' ? d.existsSync : existsSync
  const path = notesPathOf(workspace)
  const base = { ok: true, path, exists: false, error: null, notes: [], pending: [], consumed: [] }
  if (typeof workspace !== 'string' || workspace.trim() === '') return { ...base, error: 'no-workspace' }
  let raw
  try {
    if (existsFn(path) !== true) return base
    raw = readFileFn(path, 'utf8')
  } catch (error) {
    return { ...base, exists: true, error: `unreadable: ${error instanceof Error ? error.message : String(error)}` }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ...base, exists: true, error: 'malformed-json' }
  }
  const doc = normalizeDoc(parsed)
  return {
    ok: true,
    path,
    exists: true,
    error: null,
    notes: doc.notes,
    pending: doc.notes.filter((row) => row.status === 'pending'),
    consumed: doc.notes.filter((row) => row.status === 'consumed'),
  }
}

/** 原子写 notes 文档（tmp→rename；Windows rename 失败 copy+unlink 兜底；永不抛）。 */
function writeNotesDoc(path, doc) {
  try {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
    const text = `${JSON.stringify(doc, null, 2)}\n`
    writeFileSync(tmp, text, 'utf8')
    try {
      renameSync(tmp, path)
    } catch {
      writeFileSync(path, text, 'utf8')
      try { unlinkSync(tmp) } catch { /* best-effort */ }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, code: 'notes-write-failed', message: error instanceof Error ? error.message : String(error) }
  }
}

/** 裁剪：pending 永不裁；总数超 NOTE_HISTORY_LIMIT ⇒ 从最旧 consumed 开始裁。 */
function trimDoc(doc) {
  if (!Array.isArray(doc.notes) || doc.notes.length <= NOTE_HISTORY_LIMIT) return doc
  const overflow = doc.notes.length - NOTE_HISTORY_LIMIT
  const consumedIndexes = []
  for (let index = 0; index < doc.notes.length; index += 1) {
    if (doc.notes[index]?.status === 'consumed') consumedIndexes.push(index)
  }
  const drop = new Set(consumedIndexes.slice(0, overflow))
  doc.notes = doc.notes.filter((_row, index) => !drop.has(index))
  return doc
}

/**
 * 写入一条备注（同步）。
 * @param {string} workspace
 * @param {string} text 留言正文（必填；≤ NOTE_MAX_BYTES UTF-8）
 * @param {{now?:Function, by?:string, targetSessionId?:string, originSessionId?:string}} [options]
 *   dev98 T2（D4）：可选 `targetSessionId`（目标会话；缺省/'' ⇒ 工作区通用）+ `originSessionId`（来源面板会话）。
 *   非空且非法 ⇒ `notes/invalid-target` / `notes/invalid-origin`（不写盘，⛔ 不静默当通用）。
 * @returns {{ok:true, note:object, pending:number, path:string}
 *   | {ok:false, code:string, message:string, pending?:number}}
 */
export function addNote(workspace, text, options = {}) {
  const opts = isObject(options) ? options : {}
  if (typeof workspace !== 'string' || workspace.trim() === '') return { ok: false, code: 'notes/no-workspace', message: 'workspace is required' }
  // dev98 T2：目标/来源会话（只增字段；''/纯空白/undefined/null ⇒ 通用，字段省略；非空非法 ⇒ 结构化拒绝）。
  const targetSessionId = sessionIdFieldOf(opts.targetSessionId)
  const hasTargetInput = opts.targetSessionId !== undefined && opts.targetSessionId !== null
    && !(typeof opts.targetSessionId === 'string' && opts.targetSessionId.trim() === '')
  if (hasTargetInput && targetSessionId === '') {
    return { ok: false, code: 'notes/invalid-target', message: 'targetSessionId must match /^[A-Za-z0-9._-]{1,128}$/' }
  }
  const originSessionId = sessionIdFieldOf(opts.originSessionId)
  const hasOriginInput = opts.originSessionId !== undefined && opts.originSessionId !== null
    && !(typeof opts.originSessionId === 'string' && opts.originSessionId.trim() === '')
  if (hasOriginInput && originSessionId === '') {
    return { ok: false, code: 'notes/invalid-origin', message: 'originSessionId must match /^[A-Za-z0-9._-]{1,128}$/' }
  }
  const body = textOf(text).trim()
  if (body === '') return { ok: false, code: 'notes/empty', message: '留言不能为空' }
  const bytes = Buffer.byteLength(body, 'utf8')
  if (bytes > NOTE_MAX_BYTES) return { ok: false, code: 'notes/too-large', message: `单条留言超过上限（${bytes} > ${NOTE_MAX_BYTES} 字节）` }
  const read = readNotes(workspace)
  if (read.pending.length >= NOTE_MAX_PENDING) {
    return { ok: false, code: 'notes/pending-full', message: `待读留言已达上限（${NOTE_MAX_PENDING} 条），请等秘书读取后再发`, pending: read.pending.length }
  }
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date()
  let at
  try {
    at = nowFn().toISOString()
  } catch {
    at = new Date().toISOString()
  }
  const note = {
    id: `note-${Date.parse(at) || Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    text: body,
    createdAt: at,
    status: 'pending',
    ...(targetSessionId === '' ? {} : { targetSessionId }),
    ...(originSessionId === '' ? {} : { originSessionId }),
  }
  const doc = { schemaVersion: NOTES_SCHEMA_VERSION, notes: [...read.notes.map((row) => ({ ...row })), note] }
  trimDoc(doc)
  const written = writeNotesDoc(notesPathOf(workspace), doc)
  if (written.ok !== true) return { ok: false, code: written.code, message: written.message ?? '写入失败' }
  return { ok: true, note, pending: doc.notes.filter((row) => row.status === 'pending').length, path: notesPathOf(workspace) }
}

/**
 * 读取并清空 pending（标 consumed；保留审计行）。幂等：无 pending ⇒ changed=false。
 *
 * dev98 T2（D4）：可选 `sessionId` —— 非空 ⇒ 只消费「通用（无目标）+ 目标=该会话」的 pending，
 * **保留他人目标**的 pending（多秘书会话隔离消费）；缺省/空 ⇒ 行为逐字不变（全 pending，兼容脚本/旧调用）。
 * `ids` 过滤与 `sessionId` 取交集。
 * @param {string} workspace
 * @param {{ids?:string[], by?:string, now?:Function, sessionId?:string}} [options]
 * @returns {{ok:true, consumed:object[], changed:boolean, pending:number, path:string}
 *   | {ok:false, code:string, message:string}}
 */
export function consumeNotes(workspace, options = {}) {
  const opts = isObject(options) ? options : {}
  if (typeof workspace !== 'string' || workspace.trim() === '') return { ok: false, code: 'notes/no-workspace', message: 'workspace is required' }
  const read = readNotes(workspace)
  if (read.ok !== true) return { ok: false, code: 'notes/read-failed', message: read.error ?? 'read failed' }
  const wanted = Array.isArray(opts.ids) ? new Set(opts.ids.filter((id) => typeof id === 'string' && id !== '')) : undefined
  const sessionFilter = typeof opts.sessionId === 'string' && opts.sessionId !== '' ? opts.sessionId : undefined
  const targets = read.pending.filter((row) => (wanted === undefined || wanted.has(row.id))
    && (sessionFilter === undefined || noteTargetVisibleTo(row, sessionFilter)))
  if (targets.length === 0) return { ok: true, consumed: [], changed: false, pending: read.pending.length, path: read.path }
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date()
  let at
  try {
    at = nowFn().toISOString()
  } catch {
    at = new Date().toISOString()
  }
  const by = typeof opts.by === 'string' && opts.by !== '' ? opts.by : 'secretary'
  const ids = new Set(targets.map((row) => row.id))
  const consumedAtById = new Map()
  for (const row of targets) consumedAtById.set(row.id, at)
  const doc = {
    schemaVersion: NOTES_SCHEMA_VERSION,
    notes: read.notes.map((row) => {
      if (!ids.has(row.id)) return { ...row }
      return { ...row, status: 'consumed', consumedAt: consumedAtById.get(row.id), consumedBy: by }
    }),
  }
  trimDoc(doc)
  const written = writeNotesDoc(notesPathOf(workspace), doc)
  if (written.ok !== true) return { ok: false, code: written.code, message: written.message ?? '写入失败' }
  const consumed = targets.map((row) => ({ ...row, status: 'consumed', consumedAt: consumedAtById.get(row.id), consumedBy: by }))
  return { ok: true, consumed, changed: true, pending: doc.notes.filter((row) => row.status === 'pending').length, path: read.path }
}

/** 待读备注块（注入提示词/pre-step 消息用；无 pending ⇒ 空串）。 */
export function formatNotesBlock(notes) {
  const rows = (Array.isArray(notes) ? notes : []).filter((row) => isObject(row) && typeof row.text === 'string' && row.text.trim() !== '')
  if (rows.length === 0) return ''
  const lines = [
    // 注入来源标记：User 面板备注＝用户原文 ⇒ `用户原文标记`
    // （逐字块必须带此标记；⛔ 不冒充代码自动注入/子agent反馈）。
    '[用户原话] 【用户备注｜待读取】（以下为用户在面板「给秘书留言」写的逐字原文）',
    '以下是用户在面板「给秘书留言」写下的备注（写入即持久；本段注入后已标记 consumed，不会再次注入）。',
    '处理要求：逐条核对；能自行推进的直接推进（按既有流程/边界），需要用户拍板的汇总到回复里问；不要伪造"已处理"。',
    '',
    // dev98 T2（D4）：有目标会话的行尾只增归属；无目标的行走**逐字不变**（旧断言保持绿）。
    ...rows.map((row, index) => {
      const target = textOf(row.targetSessionId)
      const attribution = target === '' ? '' : `（→ 会话 ${target}）`
      return `${index + 1}. [${typeof row.createdAt === 'string' && row.createdAt !== '' ? row.createdAt : '时间未知'}] ${row.text}${attribution}`
    }),
  ]
  return lines.join('\n')
}

/**
 * 面板/看板只读视图（计数 + 最近 consumed 1-2 条；不暴露全部历史）。
 * @param {{readFileSync?:Function, existsSync?:Function}} [deps]
 * @returns {{ok:true, pending:number, total:number, exists:boolean, error:null|string, recentConsumed:object[], pendingItems:object[]}}
 */
export function notesViewOf(workspace, deps = {}) {
  const read = readNotes(workspace, deps)
  // dev98 T2（D4）：行内**只增** target/origin 归属（旧记录无字段 ⇒ null，⛔ 不伪造）。
  const attributionOf = (row) => ({
    targetSessionId: textOf(row.targetSessionId) === '' ? null : row.targetSessionId,
    originSessionId: textOf(row.originSessionId) === '' ? null : row.originSessionId,
  })
  const recentConsumed = read.consumed.slice(-2).reverse().map((row) => ({ id: row.id, text: row.text.slice(0, 160), createdAt: row.createdAt, consumedAt: row.consumedAt ?? null, ...attributionOf(row) }))
  const pendingItems = read.pending.slice(0, NOTE_MAX_PENDING).map((row) => ({ id: row.id, text: row.text.slice(0, 160), createdAt: row.createdAt, ...attributionOf(row) }))
  return { ok: true, pending: read.pending.length, total: read.notes.length, exists: read.exists, error: read.error, recentConsumed, pendingItems }
}

/** 文件 mtime（看板/诊断用；缺失 ⇒ null）。 */
export function notesUpdatedAtOf(workspace) {
  try {
    const path = notesPathOf(workspace)
    if (existsSync(path) !== true) return null
    const info = statSync(path)
    return Number.isFinite(info.mtimeMs) ? new Date(info.mtimeMs).toISOString() : null
  } catch {
    return null
  }
}

/**
 * 早期版本：`agent/pre-step` 注入器工厂（可单测）。
 *
 * 契约（DSH dsh-agent-loop `preStep`，源码实读）：waterfall 监听器签名 `(payload, next)`，
 * 调 `next()` 拿默认 decision `{kind:'enter', messages:[…inbox, runtimeContext]}`；监听器可返回
 * `{kind:'enter', messages:[...decision.messages, 自定义 user 消息]}`（该消息会被 append 成 user/message）。
 *
 * 本注入器每回合检查一次 workspaces 的 pending 备注：
 *  - 有 pending ⇒ **先 consume 落盘**（标 consumed；写完才算注入成功，失败则保留 pending 下次重试）
 *    ⇒ 返回 decision.messages + 【用户备注｜待读取】消息；
 *  - 无 pending/consume 失败/异常 ⇒ 原样返回 decision（永不阻断回合）。
 * 幂等：consume 与注入同一事务序（先落盘后注入），同一条只注入一次。
 *
 * dev98 T2（D4）：多会话归属 —— deps 可注入 `sessionIdOf(agent)`；每回合只处理「通用 + 目标=本会话」的
 * pending（**他人目标保留**不消费）；当前会话未知（''）⇒ 只消费通用。无匹配 ⇒ 原样返回 decision（不消费他人）。
 *
 * @param {{resolveWorkspace?:(agent:object)=>string|undefined, trace?:Function,
 *   readNotes?:Function, consumeNotes?:Function, now?:Function, sessionIdOf?:(agent:object)=>string}} [deps]
 * @returns {(payload:object, next:Function)=>Promise<object>}
 */
export function createNotesPreStepHandler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const readNotesFn = typeof d.readNotes === 'function' ? d.readNotes : readNotes
  const consumeNotesFn = typeof d.consumeNotes === 'function' ? d.consumeNotes : consumeNotes
  const resolveWorkspace = typeof d.resolveWorkspace === 'function' ? d.resolveWorkspace : () => undefined
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date()
  // dev98 T2：会话 id 读取（deps 注入优先；缺省按 agent.session.id → agent.id 兜底；取不到 ⇒ ''）。
  const sessionIdOfFn = typeof d.sessionIdOf === 'function'
    ? d.sessionIdOf
    : (agent) => {
      try {
        const fromSession = agent?.session?.id
        if (typeof fromSession === 'string' && fromSession !== '') return fromSession
        return typeof agent?.id === 'string' ? agent.id : ''
      } catch {
        return ''
      }
    }
  return async function notesPreStepHandler(payload, next) {
    let decision
    try {
      decision = typeof next === 'function' ? await next() : { kind: 'enter', messages: [] }
    } catch (error) {
      throw error
    }
    try {
      if (!isObject(decision) || decision.kind === 'reject') return decision
      const workspace = resolveWorkspace(payload?.agent)
      if (typeof workspace !== 'string' || workspace === '') return decision
      const read = readNotesFn(workspace)
      const agentSessionId = textOf(sessionIdOfFn(payload?.agent))
      // dev98 T2：只处理「通用 + 目标=本会话」的 pending（他人目标保留；会话未知 ⇒ 只通用）。
      const pending = (Array.isArray(read?.pending) ? read.pending : []).filter((row) => noteTargetVisibleTo(row, agentSessionId))
      if (pending.length === 0) return decision
      const block = formatNotesBlock(pending)
      if (block === '') return decision
      const consumed = consumeNotesFn(workspace, {
        ids: pending.map((row) => row.id),
        by: 'secretary:pre-step',
        now: nowFn,
        ...(agentSessionId === '' ? {} : { sessionId: agentSessionId }),
      })
      if (consumed?.ok !== true) {
        traceFn(`notes pre-step: consume failed ${consumed?.code ?? 'unknown'} ⇒ 保留 pending 下次重试`)
        return decision
      }
      const message = {
        id: `superagent:note:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`,
        role: 'user',
        content: [{ type: 'text', text: block }],
        // DSH ≥0.1.7 V4 只接受 producer-owned source kind（`plugin:<name>`）。
        // 早期版本b R1：加结构化 provenance 载体（备注无链号 ⇒ 只有 producer/kind，
        // 解析侧不可判定 ⇒ resolved:false；⛔ 不猜测来源链）。
        source: {
          kind: 'plugin:superagent-note',
          superagent: buildInjectionProvenanceSource({ kind: 'note' }),
        },
      }
      traceFn(`notes pre-step: injected=${pending.length} consumed=${consumed.consumed?.length ?? pending.length} pending=${consumed.pending ?? 0}`)
      return { ...decision, kind: 'enter', messages: [...(Array.isArray(decision.messages) ? decision.messages : []), message] }
    } catch (error) {
      traceFn(`notes pre-step failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  }
}
