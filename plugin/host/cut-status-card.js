/**
 * cut-status-card.js — F11/R5：
 * `superagent_compress({action:"cut"})` 切完后的**只读现状卡**（从 scope/链现状重建）。
 *
 * 口径来源（`早期证据目录` §R5 + 按用户要求修正 + 22:10 口径）：
 *  - 只读读 a) `state.scopes` + 活跃链/当前票/cursor；b) **ctx 归档**（`.superagent/context/<scopeKey>/
 *    <taskKey>.md`，经 `context-tasks.json` 映射按 scope/chain/ticket 定位）；c) 生成「现状卡」随结果返回；
 *  - **⛔ 预读正文/按预算截取已撤销**（按用户要求）：现状卡只给 ctx **全文链接**
 *    （path + size + existence），lead 按需读；缺文件/无映射 **fail-soft** 标「无 ctx」；
 *  - **只读**：本模块不 import storage / 不持有写函数（只 `existsSync`/`statSync` 读存在性与大小）；
 * 不写账本/state/events/settings，也不改压缩行为。
 *
 * 数据面（全部只读、可注入）：
 *  - `state.scopes[]`：`{id, title, items[], archived, ...}`（活跃 = `archived !== true`）；
 *  - `state.chains`：`{chainId: {id, title, status, cursor, ticketIds[], ...}}`（活跃 = 非终态，
 * 终态判定复用 `m5-compaction-engine.js#terminalStatusOfChain` 六态归一单一来源）；
 *  - `state.tickets`：当前票摘要（标题/状态/attempts/contextRefs 计数；⛔ 不返回 task 正文）；
 *  - `<workspace>/.superagent/context-tasks.json`：v2 映射（`flattenContextTasks` 单一遍历来源）→
 * 叶子 `exports`（A 档 ctx 产物）/`files`（人工文件指针）→ ctx 链接。
 *
 * 有界：scopes ≤ 20 / chains ≤ 20 / ctx 行 ≤ 30 / 每叶文件 ≤ 6 / 卡片文本 ≤ 4000 字符（超限标 truncated）。
 */

import { existsSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'

import { flattenContextTasks, loadContextMapping } from './context-export.js'
import { terminalStatusOfChain } from './m5-compaction-engine.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')
const asArray = (value) => (Array.isArray(value) ? value : [])
const clip = (text, max) => {
  const raw = typeof text === 'string' ? text : ''
  return raw.length > max ? `${raw.slice(0, Math.max(0, max - 1))}…` : raw
}

/** 现状卡上限（有界；超限如实 truncated，⛔ 静默截断体量）。 */
export const CUT_STATUS_CARD_LIMITS = Object.freeze({
  scopes: 20,
  chains: 20,
  scopeItems: 12,
  chainTickets: 8,
  ctxRows: 30,
  ctxFiles: 6,
  textMaxChars: 4000,
})

/** 当前票摘要（只读；缺票 ⇒ status='missing'，⛔ 不猜正文）。 */
function ticketSummaryOf(state, ticketId) {
  const id = textOf(ticketId)
  const tickets = isObject(state?.tickets) ? state.tickets : {}
  const ticket = id === '' ? undefined : tickets[id]
  if (!isObject(ticket)) {
    return { ticketId: id, status: 'missing', title: '', attempts: 0, contextRefs: 0, hasWorkerSession: false }
  }
  return {
    ticketId: id,
    title: clip(textOf(ticket.title), 120),
    status: textOf(ticket.status) || 'unknown',
    attempts: asArray(ticket.attempts).length,
    contextRefs: asArray(ticket.contextRefs).length,
    hasWorkerSession: textOf(ticket.workerSessionId) !== '',
  }
}

/** 单条 ctx 文件链接（只读 stat；缺文件 ⇒ exists:false，⛔ 不预读正文）。 */
function ctxFileLinkOf(workspace, file, deps = {}) {
  const path = textOf(file?.path)
  if (path === '') return null
  const existsOf = typeof deps.exists === 'function' ? deps.exists : (target) => existsSync(target)
  const statOf = typeof deps.stat === 'function' ? deps.stat : (target) => statSync(target)
  const absolute = isAbsolute(path) ? normalize(path) : (workspace === '' ? path : join(workspace, path))
  let exists = false
  let bytes = Number.isFinite(file?.bytes) && file.bytes >= 0 ? Math.floor(file.bytes) : null
  try {
    if (workspace !== '' || isAbsolute(path)) {
      exists = existsOf(absolute) === true
      if (exists === true) {
        const stat = statOf(absolute)
        if (stat.isFile() === true) bytes = stat.size
        else exists = false
      }
    }
  } catch {
    exists = false
  }
  return { path, bytes, exists, tier: textOf(file?.tier) || 'a' }
}

/**
 * 构建只读现状卡（永不抛；workspace 空 ⇒ ctx 链接标「无 ctx」而非失败）。
 *
 * @param {object} input
 * @param {string} [input.workspace] 工作区根（ctx 链接 stat 用；'' ⇒ 不读盘）
 * @param {object} input.state 账本文档（只读；`state.scopes`/`state.chains`/`state.tickets`）
 * @param {object} [input.mapping] 已加载 v2 映射（缺省从 `<workspace>/.superagent/context-tasks.json` 只读加载）
 * @param {Function} [input.exists] 注入存在性判断（测试用；缺省 existsSync）
 * @param {Function} [input.stat] 注入 stat（测试用；缺省 statSync）
 * @param {Function} [input.now] 注入时钟（测试用；缺省 new Date().toISOString()）
 * @returns {object} `{ok, readOnly:true, scopes, chains, current, ctxLinks, mappingStatus, counts, notes, text}`
 */
export function buildCutStatusCard(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = textOf(i.workspace)
  const nowOf = typeof i.now === 'function' ? i.now : () => new Date().toISOString()
  const fileDeps = {
    ...(typeof i.exists === 'function' ? { exists: i.exists } : {}),
    ...(typeof i.stat === 'function' ? { stat: i.stat } : {}),
  }
  const state = isObject(i.state) ? i.state : null
  const base = {
    ok: true,
    readOnly: true,
    generatedAt: nowOf(),
    scopes: [],
    chains: [],
    current: [],
    ctxLinks: [],
    mappingStatus: 'none',
    counts: { scopesTotal: 0, scopesActive: 0, chainsTotal: 0, chainsActive: 0, ctxRows: 0, noCtx: 0, ctxFiles: 0 },
    truncated: { scopes: false, chains: false, ctxRows: false, text: false },
    notes: [],
    text: '',
  }
  if (state === null) {
    return { ...base, ok: false, code: 'no-state', message: '现状卡需要 state（只读账本）；未读取到 state，⛔ 不编造', notes: ['state 缺失 ⇒ 只返回结构化空卡（不猜 scope/链/票）'] }
  }
  try {
    // ① scopes（活跃 = 未归档；item 只给 key/chainId 指针，不给正文）
    const scopesRaw = asArray(state.scopes).filter(isObject)
    const activeScopes = scopesRaw.filter((scope) => scope.archived !== true)
    const scopeRows = activeScopes.slice(0, CUT_STATUS_CARD_LIMITS.scopes).map((scope) => {
      const items = asArray(scope.items).filter(isObject)
      const chainIds = [...new Set(items.map((item) => textOf(item.chainId)).filter((id) => id !== ''))]
      return {
        scopeId: textOf(scope.id) || '?',
        title: clip(textOf(scope.title), 120),
        items: items.length,
        itemKeys: items.slice(0, CUT_STATUS_CARD_LIMITS.scopeItems).map((item) => textOf(item.key)).filter((key) => key !== ''),
        chainIds: chainIds.slice(0, CUT_STATUS_CARD_LIMITS.scopeItems),
        archived: false,
      }
    })
    // ② 活跃链 + 当前票/cursor（终态判定单一来源 terminalStatusOfChain）
    const chainsRaw = Object.values(isObject(state.chains) ? state.chains : {}).filter(isObject)
    const activeChains = chainsRaw.filter((chain) => terminalStatusOfChain(chain) === '')
    const chainRows = activeChains.slice(0, CUT_STATUS_CARD_LIMITS.chains).map((chain) => {
      const chainId = textOf(chain.id) || '?'
      const ticketIds = asArray(chain.ticketIds).map((id) => textOf(id)).filter((id) => id !== '')
      const cursor = Number.isInteger(chain.cursor) && chain.cursor >= 0 ? chain.cursor : null
      const currentTicketId = cursor !== null && cursor < ticketIds.length ? ticketIds[cursor] : null
      const scopeIds = scopeRows.filter((scope) => scope.chainIds.includes(chainId)).map((scope) => scope.scopeId)
      return {
        chainId,
        title: clip(textOf(chain.title), 120),
        status: textOf(chain.status) || 'unknown',
        cursor,
        cursorText: cursor === null ? null : `${cursor + 1}/${ticketIds.length}`,
        ticketCount: ticketIds.length,
        currentTicketId,
        ticketIds: ticketIds.slice(0, CUT_STATUS_CARD_LIMITS.chainTickets),
        scopeIds,
      }
    })
    const current = chainRows.map((chain) => (chain.currentTicketId === null
      ? { chainId: chain.chainId, cursor: chain.cursor, cursorText: chain.cursorText, ticketId: null, ticket: null }
      : {
        chainId: chain.chainId,
        cursor: chain.cursor,
        cursorText: chain.cursorText,
        ticketId: chain.currentTicketId,
        ticket: ticketSummaryOf(state, chain.currentTicketId),
      }))
    // ③ ctx 归档链接（映射只读；只给 path+size+existence，⛔ 预读正文）
    let mapping = isObject(i.mapping) ? i.mapping : null
    let mappingStatus = isObject(i.mapping) ? 'injected' : 'none'
    if (mapping === null && workspace !== '') {
      const loaded = loadContextMapping(workspace)
      mapping = loaded.mapping
      mappingStatus = loaded.ok === true ? 'loaded' : `unavailable:${textOf(loaded.code) || 'unreadable'}`
    } else if (mapping === null) {
      mappingStatus = 'no-workspace'
    }
    const scopeIdSet = new Set(scopeRows.map((row) => row.scopeId))
    const chainIdSet = new Set(chainRows.map((row) => row.chainId))
    const flattenRows = mapping === null ? [] : flattenContextTasks(mapping)
    const leafRows = flattenRows.filter((row) => {
      const scopeId = textOf(row.scopeId)
      const chainId = textOf(row.chainId)
      if (scopeId !== '' && scopeIdSet.has(scopeId)) return true
      if (chainId !== '' && chainIdSet.has(chainId)) return true
      return false
    })
    const ctxRows = []
    for (const row of leafRows.slice(0, CUT_STATUS_CARD_LIMITS.ctxRows)) {
      const exportsList = asArray(row.exports).filter((file) => isObject(file) && textOf(file.path) !== '')
      const manualFiles = asArray(row.files).filter((file) => isObject(file) && textOf(file.path) !== '')
      const sourceRows = exportsList.length > 0 ? exportsList : manualFiles
      const kind = exportsList.length > 0 ? 'ctx-export' : (manualFiles.length > 0 ? 'manual-files' : 'none')
      const files = sourceRows
        .slice(0, CUT_STATUS_CARD_LIMITS.ctxFiles)
        .map((file) => ctxFileLinkOf(workspace, file, fileDeps))
        .filter((file) => file !== null)
      const missing = files.length > 0 && files.every((file) => file.exists !== true)
      ctxRows.push({
        address: textOf(row.address) || textOf(row.key),
        key: textOf(row.key),
        node: textOf(row.node),
        ...(textOf(row.scopeId) === '' ? {} : { scopeId: textOf(row.scopeId) }),
        ...(textOf(row.chainId) === '' ? {} : { chainId: textOf(row.chainId) }),
        ...(textOf(row.ticketId) === '' ? {} : { ticketId: textOf(row.ticketId) }),
        kind,
        files,
        noCtx: files.length === 0,
        ...(files.length === 0
          ? { noCtxReason: kind === 'none' && mappingStatus !== 'loaded' && mappingStatus !== 'injected' ? 'no-mapping' : 'no-ctx-file' }
          : {}),
        ...(missing ? { missing: true } : {}),
      })
    }
    // 活跃链/scope 无映射叶 ⇒ 显式补「无 ctx」行（fail-soft，不阻断其它行）。
    for (const chain of chainRows) {
      const covered = ctxRows.some((row) => row.chainId === chain.chainId
        || (row.scopeId !== undefined && chain.scopeIds.includes(row.scopeId)))
      if (covered !== true) {
        ctxRows.push({
          address: `chain/${chain.chainId}`,
          key: chain.chainId,
          node: 'chain',
          chainId: chain.chainId,
          kind: 'none',
          files: [],
          noCtx: true,
          noCtxReason: 'no-ctx',
        })
      }
    }
    for (const scope of scopeRows) {
      const covered = ctxRows.some((row) => row.scopeId === scope.scopeId)
      if (covered !== true) {
        ctxRows.push({
          address: `scope/${scope.scopeId}`,
          key: scope.scopeId,
          node: 'scope',
          scopeId: scope.scopeId,
          kind: 'none',
          files: [],
          noCtx: true,
          noCtxReason: 'no-ctx',
        })
      }
    }
    // ④ 文本卡（有界；只含指针/大小/存在性，⛔ 不贴正文）
    const lines = []
    lines.push(`【现状卡｜cut】readOnly=true｜scopes ${scopeRows.length}/${scopesRaw.length} active｜chains ${chainRows.length} active｜ctx ${ctxRows.length} 行`)
    for (const scope of scopeRows) {
      lines.push(`scope ${scope.scopeId}｜${scope.title || '（无标题）'}｜items ${scope.items}${scope.chainIds.length > 0 ? `｜chains ${scope.chainIds.join(',')}` : ''}`)
    }
    for (const chain of chainRows) {
      lines.push(`chain ${chain.chainId}｜status=${chain.status}｜cursor=${chain.cursorText ?? '?'}｜current=${chain.currentTicketId ?? '无'}`)
    }
    for (const ticketRow of current) {
      if (ticketRow.ticket === null) continue
      lines.push(`  ticket ${ticketRow.ticket.ticketId}｜${ticketRow.ticket.title || '（无标题）'}｜status=${ticketRow.ticket.status}｜attempts=${ticketRow.ticket.attempts}｜contextRefs=${ticketRow.ticket.contextRefs}`)
    }
    for (const row of ctxRows) {
      if (row.noCtx === true) {
        lines.push(`ctx ${row.address}｜无 ctx（${row.noCtxReason ?? 'no-ctx'}）`)
        continue
      }
      for (const file of row.files) {
        lines.push(`ctx ${row.address}｜${file.path}｜${file.bytes === null ? '?' : `${file.bytes}B`}｜${file.exists === true ? 'exists' : 'missing'}${file.tier === 'full' ? '｜full' : ''}`)
      }
    }
    lines.push('注：现状卡只读（state.scopes/活跃链/当前票/cursor + ctx 文件链接：path+size+existence；⛔ 预读正文/⛔ 写账本；秘书按需读 ctx）。')
    const rawText = lines.join('\n')
    const text = clip(rawText, CUT_STATUS_CARD_LIMITS.textMaxChars)
    const counts = {
      scopesTotal: scopesRaw.length,
      scopesActive: activeScopes.length,
      chainsTotal: chainsRaw.length,
      chainsActive: activeChains.length,
      ctxRows: ctxRows.length,
      noCtx: ctxRows.filter((row) => row.noCtx === true).length,
      ctxFiles: ctxRows.reduce((sum, row) => sum + asArray(row.files).length, 0),
    }
    return {
      ...base,
      scopes: scopeRows,
      chains: chainRows,
      current,
      ctxLinks: ctxRows,
      mappingStatus,
      counts,
      truncated: {
        scopes: activeScopes.length > CUT_STATUS_CARD_LIMITS.scopes,
        chains: activeChains.length > CUT_STATUS_CARD_LIMITS.chains,
        ctxRows: leafRows.length > CUT_STATUS_CARD_LIMITS.ctxRows,
        text: rawText.length > CUT_STATUS_CARD_LIMITS.textMaxChars,
      },
      notes: [
        '只读现状卡：scope/链/票/cursor 来自 state 只读快照；ctx 链接来自 context-tasks.json 映射（exports 优先，人工 files 兜底）。',
        '⛔ 不预读正文（用户 2026-11-25 21:52 修正）：只给路径/大小/存在性，秘书按需读。',
        '缺文件/无映射 ⇒ fail-soft 标「无 ctx」，不阻断切动作结果。',
      ],
      text,
    }
  } catch (error) {
    return {
      ...base,
      ok: false,
      code: 'status-card-failed',
      message: `现状卡构建失败（fail-soft，不阻断 cut）：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

export default {
  CUT_STATUS_CARD_LIMITS,
  buildCutStatusCard,
}
