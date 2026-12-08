/**
 * orphan-managers-pre-step.js — 无链总管提醒机制 **M2（pre-step 注入）**。
 *
 * 用户原话（逐字）：
 *  - 2026-12-04 12:56「A，B。但不是告警，是提醒你（秘书）」
 *  - 2026-12-04 13:02「你排期，反正肯定需要开工，写进scope」
 * lead 裁定（2026-12-04）：
 *  - M2 注入要能在测试中断言 ⇒ **设计成可注入依赖**（`depsOrphanReader` 之类），测试可以喂假数据；
 *  - 注入格式按授权文档；**只给 lead 会话**；冷却 30 分钟（进程内 Map）；
 *  - ⛔ 不进 watchdog / 看板 / 用户通知。
 *
 * ## 本模块只做「判定 + 冷却 + 组行」，不做「注册」
 * 注册发生在既有 `agent/pre-step` 注入点（`session-face.js` 秘书面，**⛔ 不新增注入点 I1–I6**），
 * 由 `createOrphanManagersPreStepHandler` 产出的 handler 挂上去。本文件零 IO / 零 timer / 永不抛。
 *
 * ## 冷却（进程内 Map，⛔ 不写 state）
 * 同一总管 **30 分钟一次**（{@link ORPHAN_MANAGER_COOLDOWN_MS}）。Map 只活在插件进程里，重启即清空
 * （接受：重启后可能多提醒一次，⛔ 不为此写 state/事件）。
 *
 * ## ⚠ 已知限制（本批，【已核实】实读现盘 2026-12-04）
 * 授权文档设想的「秘书会话的 `subagentCatalog` 列出其直接子会话（= 总管）」在本 DSH 版本**不成立**：
 *  - `subagentCatalog` 定义 = 「Direct children in parent catalog event order」（asar 内 schema 声明）；
 *  - 抽 35 个已绑链总管会话的 projcache 实测：**0 个**有子会话条目（`{inheritedEventCount:0}` 无 head）；
 *  - 反过来看「谁的 catalog 里有会话名 manager-*」比「谁被登记为总管」可靠得多（后者 433 条历史注册）。
 * ⇒ 本 handler 的 catalog 面**按注入的 reader 如实消费**；生产侧能否读到非空 catalog 属**上游待定**，
 *   本模块**不伪造**（读不到 ⇒ 不注入，fail-open，宁漏不误）。
 */

import {
  ORPHAN_MANAGER_COOLDOWN_MS,
  ORPHAN_MANAGER_LIMIT,
  formatOrphanManagerHistoricalLine,
  formatOrphanManagerLines,
  orphanManagerSplitOf,
  orphanManagersOf,
} from './orphan-managers.js'
import { decorateInjectText } from './injection-source.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/** 注入消息 id 前缀（便于 `injection-source.js` 归属与测试断言；⛔ 不入账本）。 */
export const ORPHAN_MANAGERS_INJECTION_ID_PREFIX = 'superagent:orphan-managers'

/**
 * 创建「无链总管」pre-step handler（可单测；全部依赖可注入）。
 *
 * 契约（与 notes.js / message-source-marker.js 同一 DSH waterfall 口径）：
 *  - 监听器签名 `(payload, next)`；`next()` 拿默认 decision `{kind:'enter', messages:[…]}`；
 *  - 命中 ⇒ 返回 `{...decision, messages:[...decision.messages, 提醒消息]}`（一条 user 消息，正文一行）；
 *  - 未命中/不可用/异常 ⇒ **原样返回同一 decision**（永不阻断回合）；
 *  - `decision.kind==='reject'` ⇒ 原样返回。
 *
 * @param {object} [deps]
 * @param {(agent:object)=>string|undefined} [deps.resolveWorkspace] 当前 agent 的工作区（缺省 ⇒ 永不注入）
 * @param {(sessionId:string)=>object|undefined} [deps.sessionIdOf] 当前会话 id（默认读 `agent.session.id`）
 * @param {(args:{workspace:string, sessionId:string})=>Promise<Array<object>>|Array<object>|null} [deps.orphanReader]
 *   **可注入判定器**（lead 裁定「depsOrphanReader」）：返回候选行
 *   `[{id, createdAt, name}]`（catalog 形态）或**已判定的无链行** `[{sessionId, name, ageMs, reason}]`。
 *   传 catalog 形态时本 handler 会调用 `orphanManagersOf` 判定；传已判定行时直接使用（测试最省事）。
 *   缺省 ⇒ 无数据源 ⇒ 永不注入（fail-open）。
 * @param {(workspace:string)=>object|Promise<object>} [deps.readState] 账本读取（**仅当 orphanReader 返回 catalog 形态时**需要）
 * @param {()=>number} [deps.now] 时钟（缺省 `Date.now()`）
 * @param {(line:string)=>void} [deps.trace] 留痕通道（异常安全）
 * @param {(sessionId:string)=>number|undefined} [deps.createdMsOf] 可选创建时间源（缺省不用）
 * @param {Map<string, number>} [deps.cooldown] 冷却 Map（缺省每次工厂一个；测试可注入共享 Map）
 * @param {number} [deps.cooldownMs] 冷却窗口（缺省 {@link ORPHAN_MANAGER_COOLDOWN_MS}）
 * @returns {(payload:object, next:Function)=>Promise<object>}
 */
export function createOrphanManagersPreStepHandler(deps = {}) {
  const d = isObject(deps) ? deps : {}
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const safeTrace = (line) => {
    try { traceFn(line) } catch { /* never breaks the turn */ }
  }
  const resolveWorkspace = typeof d.resolveWorkspace === 'function' ? d.resolveWorkspace : () => undefined
  const sessionIdOfFn = typeof d.sessionIdOf === 'function'
    ? d.sessionIdOf
    : (agent) => {
      try {
        const fromSession = textOf(agent?.session?.id)
        return fromSession !== '' ? fromSession : textOf(agent?.id)
      } catch {
        return ''
      }
    }
  const orphanReader = typeof d.orphanReader === 'function' ? d.orphanReader : undefined
  const readStateFn = typeof d.readState === 'function' ? d.readState : undefined
  const nowFn = typeof d.now === 'function' ? d.now : () => Date.now()
  // 冷却 Map：进程内（⛔ 不写 state）；注入 ⇒ 测试可跨轮共享/断言。
  const cooldown = d.cooldown instanceof Map ? d.cooldown : new Map()
  const cooldownMs = Number.isFinite(d.cooldownMs) && d.cooldownMs >= 0 ? Number(d.cooldownMs) : ORPHAN_MANAGER_COOLDOWN_MS
  /** 冷却 Map 上限（防进程长跑堆积；超限删最老的一半）。 */
  const COOLDOWN_MAX = 500

  /** reader 结果 → 已判定的无链行（兼容「catalog 形态」与「已判定形态」两种）。 */
  async function orphansOf(workspace, sessionId) {
    if (orphanReader === undefined) return []
    let raw
    try {
      raw = await orphanReader({ workspace, sessionId })
    } catch (error) {
      safeTrace(`orphan-managers pre-step: reader failed ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    if (!Array.isArray(raw) || raw.length === 0) return []
    const first = raw[0]
    // 已判定形态：带 sessionId + ageMs（reason 可缺省）⇒ 直接用，不再判一次。
    if (isObject(first) && textOf(first.sessionId) !== '' && Number.isFinite(first.ageMs)) {
      return raw.filter((row) => isObject(row) && textOf(row.sessionId) !== '' && Number.isFinite(row.ageMs))
    }
    // 登记表形态（`state.managers[]`，lead 二次裁定的主数据源）：需要 chains 才能判「有没有绑链」。
    if (readStateFn === undefined) {
      safeTrace('orphan-managers pre-step: manager rows need chains (no readState injected) ⇒ skip')
      return []
    }
    let state
    try {
      state = await readStateFn(workspace)
    } catch (error) {
      safeTrace(`orphan-managers pre-step: readState failed ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    return orphanManagersOf({
      managers: raw,
      chains: isObject(state?.chains) ? state.chains : {},
      nowMs: nowFn(),
      limit: ORPHAN_MANAGER_LIMIT,
    })
  }

  return async function orphanManagersPreStepHandler(payload, next) {
    let decision
    try {
      decision = typeof next === 'function' ? await next() : { kind: 'enter', messages: [] }
    } catch (error) {
      // 与本机制无关的 next() 失败：⛔ 改写/吞掉——交给宿主（与 message-source-marker 同口径的那一半：
      // 这里选择**向上抛**，由既有 handler 的调用链决定，避免把宿主的回合错误静默成成功）。
      safeTrace(`orphan-managers pre-step: next() failed ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
    try {
      if (!isObject(decision) || decision.kind === 'reject') return decision
      const agent = payload?.agent
      const workspace = textOf(resolveWorkspace(agent))
      if (workspace === '') return decision
      const sessionId = textOf(sessionIdOfFn(agent))
      const orphans = await orphansOf(workspace, sessionId)
      if (orphans.length === 0) return decision
      const nowMs = nowFn()
      // lead 裁定 C：≥24h 归历史债（只给数），<24h 才进注入行（已按 ageMs 升序、上限 10）。
      const split = orphanManagerSplitOf(orphans, ORPHAN_MANAGER_LIMIT)
      const due = split.recent.filter((row) => {
        const last = cooldown.get(row.sessionId)
        return !Number.isFinite(last) || nowMs - Number(last) >= cooldownMs
      })
      if (due.length === 0) {
        safeTrace(`orphan-managers pre-step: suppressed by cooldown n=${split.recent.length} historical=${split.historicalCount}`)
        return decision
      }
      // 主行 + 历史债附注行（`M === 0` ⇒ 无附注；两条合进同一条注入消息，逐行分隔）。
      const line = formatOrphanManagerLines(due, { overflow: split.overflow })
      if (line === '') return decision
      const historicalLine = formatOrphanManagerHistoricalLine(split.historicalCount)
      // C-20261205-192 R1：统一 inject 信封（kind=watchdog；只装饰首行，历史债附注行原样保留）。
      const text = decorateInjectText(historicalLine === '' ? line : `${line}\n${historicalLine}`, {
        injectKind: 'watchdog',
        injectPtr: `${SUPERAGENT_DIR}/state.json`,
      })
      // 先记冷却再注入（同进程内不重复提醒）；⛔ 写 state/事件。
      for (const row of due) cooldown.set(row.sessionId, nowMs)
      if (cooldown.size > COOLDOWN_MAX) {
        const oldest = [...cooldown.entries()].sort((a, b) => Number(a[1]) - Number(b[1])).slice(0, cooldown.size - COOLDOWN_MAX)
        for (const [key] of oldest) cooldown.delete(key)
      }
      safeTrace(`orphan-managers pre-step: injected n=${due.length} overflow=${split.overflow} historical=${split.historicalCount}`)
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      return {
        ...decision,
        kind: 'enter',
        messages: [
          ...messages,
          {
            id: `${ORPHAN_MANAGERS_INJECTION_ID_PREFIX}:${nowMs}:${Math.random().toString(36).slice(2, 6)}`,
            role: 'user',
            content: [{ type: 'text', text }],
            // DSH ≥0.1.7 V4 只接受 producer-owned source kind（`plugin:<name>`）。
            source: { kind: 'plugin:orphan-managers' },
          },
        ],
      }
    } catch (error) {
      safeTrace(`orphan-managers pre-step failed: ${error instanceof Error ? error.message : String(error)}`)
      return decision
    }
  }
}

/**
 * `superagent_status` 用的只读视图（**M3**）。
 *
 * 形状（lead 2026-12-04 裁定：「要分成两块」——历史债只需要知道有多少，⛔ 不列 345 个名字）：
 * ```
 * orphanManagers: {
 *   recent:     { count, names: [...] },   // <24h（全量面另给 rows 明细）
 *   historical: { count },                 // ≥24h，只给数
 *   total, pointer,
 *   [rows]                                 // 仅全量面（compact:false）
 * }
 * ```
 * 输入是**全量**判定结果（未按 limit 截断也可以；本函数内部按上限切片）。纯投影、零 IO、永不抛。
 *
 * @param {Array<{sessionId:string,name:string,ageMs:number,reason?:string,historical?:boolean}>} orphans
 * @param {{limit?:number}} [options]
 * @returns {{recent:object, historical:object, total:number, rows:Array<object>, pointer:string}}
 */
export function orphanManagersStatusView(orphans, options = {}) {
  const empty = {
    recent: { count: 0, names: [] },
    historical: { count: 0 },
    total: 0,
    rows: [],
    pointer: ORPHAN_MANAGERS_STATUS_POINTER,
  }
  try {
    const rows = Array.isArray(orphans) ? orphans.filter((row) => isObject(row) && textOf(row.sessionId) !== '') : []
    if (rows.length === 0) return empty
    const opts = isObject(options) ? options : {}
    const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 20
    const recentRows = rows.filter((row) => row.historical !== true)
    const view = recentRows.slice(0, limit).map((row) => ({
      sessionId: textOf(row.sessionId),
      name: textOf(row.name) || textOf(row.sessionId),
      ageMs: Number.isFinite(row.ageMs) ? Number(row.ageMs) : 0,
      reason: textOf(row.reason) || 'no-chain-ref',
    }))
    return {
      recent: { count: recentRows.length, names: view.map((row) => row.name) },
      historical: { count: rows.filter((row) => row.historical === true).length },
      total: rows.length,
      rows: view,
      pointer: ORPHAN_MANAGERS_STATUS_POINTER,
    }
  } catch {
    return empty
  }
}

/** status 字段指针（只读明细入口）。 */
export const ORPHAN_MANAGERS_STATUS_POINTER = 'superagent_status({compact:false}).orphanManagers.rows（明细；compact 只给 count/names/pointer）'
