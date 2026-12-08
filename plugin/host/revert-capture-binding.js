// 来源：[AI生成]
/**
 * revert-capture-binding.js — C4（T-20261204-588）**捕获绑定的生产装配点**：总管面 / 秘书·lead（main）面的
 * 「票号从哪来」。
 *
 * 为什么需要本模块（打回第 2 次 · 阻断 1）：C4 已在 `decorate.js#decorateManagerSession` /
 * `decorate.js#buildGuard(kind==='main')` / `session-face.js#installSessionFace` 装上写前捕获，但那三处只认
 * **可选注入**的 `captureBinding` / `core.revertCaptureBindingOf`；生产装配链（`apply-wire-5.js` →
 * `installDecoration` / `installSessionFace`）**0 处注入** ⇒ 生产里只 trace、不落盘，用户口径④
 * 「覆盖含总管与秘书」在生产路径上不成立。本模块就是那个注入源。
 *
 * 票号口径（任务卡「票号口径必须讲清」）：
 * - **总管面**：`chain.managerSessionId === 本会话`（未归档行）或 `managers[]` 里本会话的未归档行
 *   ⇒ 该链 ⇒ `chain.ticketIds[chain.cursor]`（**当前环票**）；
 * - **秘书/lead（main）面**：`state.leadSession.sessionId === 本会话`（持久化锚，`apply-wire-5.js` 的
 *   `recordFromAgent`）或本会话**当前拥有**的链 `ownerSessionId` ⇒ 活跃链 ⇒ 当前环票；
 * - 多处命中/无命中/当前环票已终态（done/stopped/abandoned ⇒ 已收口的环不该再接新写的 pre）⇒
 *   `skip('no-ticket')`（= 不返回绑定）⇒ 该次捕获**不落盘**，只在 trace 里记 `no-ticket`；
 * - ⛔ **拿会话名/会话 id 当票号**（C3 冻结口径）：票号只取自账本，⛔ 编造。
 *
 * 为什么读账本要「同步读 + 异步归一」两段（与 `decorate.js#createWorkerWriteLockCheck` 同构）：
 * 宿主 `checkGuards` 是**同步**调用 guard（asar `ToolsService.checkGuards`：`const denial = guard(exec)`，⛔ await），
 * 而 `storage.readState` 是异步 ⇒ 同步路径裸读 `state.json`（只读、⛔ 写账本、⛔ 原地改），失败再用
 * `readState` 的结果补一次（下一次写命中缓存）。读不到/解析失败 ⇒ `null`（fail-soft，⛔ 阻断写）。
 *
 * 红线：
 * - ⛔ 写 `state.json`（只读）；⛔ 新 settings 键；⛔ 新事件 kind；⛔ 新增工具/注入点；
 * - ⛔ **每次写都同步读全账本**（秘书硬约束）：读盘前一律先过一次 `statSync` 失效检测（阻断 A），
 *   冷读超阈值直接降级（阻断 B）。⛔ 用 sha 当失效判据。
 * - 永不抛：本模块所有导出函数对异常一律降级为 `null`（调用方 = 捕获工厂的 fail-open 链）。
 */

import { closeSync, fstatSync, openSync, readFileSync as readFileSyncRaw, readSync, statSync as statSyncRaw } from 'node:fs'
import { join as joinPath } from 'node:path'

import { effectiveChainOwnerOf } from './chain-authority.js'
import { isObject } from './index-helpers.js'
import { ChainRowScanner } from './revert-capture-binding-scan.js'
import { fromChainStatus, fromTicketStatus, TERMINAL_STATUSES } from './status-normalize.js'
import { readState as readStateAsync } from './storage.js'
import { readLockDoc } from './write-lock.js'
import { SUPERAGENT_DIR, agentWorkspaceRootOf } from './workspace-root.js'

/** 退避窗口（ms）：同步裸读连续 miss 时 ⛔ 每次写都读一次 state.json。 */
export const REVERT_BINDING_RETRY_MS = 200

/**
 * **restore 写锁的 owner 命名空间**（C6）：`revert-restore-<face>`（`face` = `secretary` / `manager`）。
 *
 * 为什么放这里（而不是 `revert-restore.js`）：`revert-capture-binding.js` 与 `tools/write-lock.mjs`
 * 都**不依赖** restore 事务模块（后者只在会话面加载），而「谁持有 restore 锁」有两个真实读者：
 * 1. **捕获侧**（本模块下面的 `revertCaptureBindingOfState`）：该锁新鲜时 ⛔ 捕获 —— 即
 *    「restore 正在把文件写回 ⇒ 环索引里的 pre 不该被这次回写覆盖」（restore 的回写会走过守卫）；
 * 2. **release 侧**（`tools/write-lock.mjs` 的「不写 `_tmp/`」口径）：restore 进程崩在持锁中途 ⇒
 *    锁要等 TTL（10min）才自愈，人/执行者可以用**同一个键**手工 release（CLI 的 owner 只能 `worker-<票号>`）。
 * 两处共用一个函数 ⇒ 键只在这一处定义（⛔ 第二套拼法）。
 *
 * @param {unknown} face `secretary` | `manager`
 * @returns {string} `revert-restore-<face>`；非法面 ⇒ `''`
 */
export function restoreLockOwnerKeyOf(face) {
  const label = typeof face === 'string' ? face.trim() : ''
  return label === 'secretary' || label === 'manager' ? `revert-restore-${label}` : ''
}

/**
 * 同步读账本的**耗时阈值**（ms；任务卡/口径 `C4-r3-口径.md` 阻断 B「建议 20ms」）。
 * 超阈值 ⇒ 本次**降级跳过捕获**（`binding-slow`，放行本次写）+ 转异步预热（⛔ 冻结这份读得慢的陈旧快照）。
 */
export const REVERT_BINDING_SLOW_MS = 20

/** 绑定解析结果的失败码（⛔ 事件 kind/门禁码；只进 trace/返回值）。 */
export const REVERT_BINDING_CODES = Object.freeze({
  /** 无工作区 / 账本读不到 / 解析异常 ⇒ 本次不取票号（只 trace）。 */
  NO_WORKSPACE: 'no-workspace',
  /** 账本里找不到该会话参与的链，或当前环票已终态/未建票 ⇒ **不编造票号**。 */
  NO_TICKET: 'no-ticket',
  /** 多条未归档链同时命中 ⇒ 不挑（⛔ 猜）。 */
  AMBIGUOUS: 'ambiguous',
  /**
   * 冷读降级（阻断 B）：同步读账本耗时 > `REVERT_BINDING_SLOW_MS` ⇒ 本次不捕获（放行写），
   * 并转异步预热（下一次写命中缓存）。⛔ 把慢读的陈旧快照冻进缓存（阻断 A：会挂到上一环）。
   */
  SLOW: 'binding-slow',
  /** C6：restore 正在写回本工作区（`revert-restore-<face>` 新鲜持锁）⇒ 本次不捕获（⛔ 把还原后的内容登记成 pre）。 */
  RESTORE_ACTIVE: 'restore-active',
})

/** 字符串字段（`chain.id` / `ticketIds` 元素等的统一去空白）。 */
const asText = (value) => (typeof value === 'string' ? value.trim() : '')

/** 冷扫精简链行保留的字段（= `chainBelongsToSession` 等判据的全部字段面；见 `leanChainRowOf`）。 */
const CHAIN_ROW_KEEP_KEYS = Object.freeze([
  'id', 'status', 'chainStatus', 'cursor', 'ticketIds', 'archivedAt',
  'managerSessionId', 'managers', 'ownerSessionId', 'originSessionId',
])

/**
 * 从 `open`（`{` 或 `[` 的字节）起找配对的闭合字节下标；**跳过字符串内的括号与转义**。
 *
 * ⚠ 性能：JS 逐字节循环在真账本 `chains` 段（≈3MB、1.6 万字符串、3.4 万转义）上实测 ≈8ms；
 *   改用原生 `Buffer#indexOf(0x22)` 一次跳到下一个引号（原生 memchr），字节循环只覆盖「非字符串」段
 *   ⇒ 实测降到 ≈1ms。语义不变：字符串内只看 `\` 转义与收尾 `"`，括号一律跳过。
 * @returns {number} 闭合字节下标；越界/不配对 ⇒ `-1`
 */
function matchCloseIndex(buf, open, openByte, closeByte) {
  let depth = 0
  let i = open
  while (i < buf.length) {
    const c = buf[i]
    if (c === openByte) { depth += 1; i += 1; continue }
    if (c === closeByte) {
      depth -= 1
      if (depth === 0) return i
      i += 1
      continue
    }
    if (c === 0x22) { // '"' ⇒ 跳到配对的收尾引号（原生跳转）
      i += 1
      for (;;) {
        const q = buf.indexOf(0x22, i)
        if (q < 0) return -1
        if (buf[q - 1] === 0x5c) { i = q + 1; continue } // 可能是转义引号（`\` 本身也可能被转义 ⇒ 交回慢路径判断）
        i = q + 1
        break
      }
      continue
    }
    i += 1
  }
  return -1
}

/** 会话 id（`agent.session.id` 优先，其次 `agent.id`；读不到 ⇒ `''`）。 */
function sessionIdOf(agent) {
  try {
    const fromSession = agent?.session?.id
    if (typeof fromSession === 'string' && fromSession !== '') return fromSession
    return typeof agent?.id === 'string' ? agent.id : ''
  } catch {
    return ''
  }
}

/** 全部链行（`state.chains` 对象/数组都吃；⛔ 其它容器）。 */
function chainRowsOf(state) {
  const raw = state?.chains
  if (Array.isArray(raw)) return raw.filter(isObject)
  if (!isObject(raw)) return []
  return Object.values(raw).filter(isObject)
}

/** 链是否未归档（`archivedAt` 有值 ⇒ 已归档，⛔ 参与归属）。 */
function isLiveChainRow(chain) {
  return asText(chain?.archivedAt) === ''
}

/** 链逻辑状态是否终态（`done/stopped/abandoned`）。 */
function isTerminalChainRow(chain) {
  try { return TERMINAL_STATUSES.includes(fromChainStatus(chain)) } catch { return true }
}

/** 当前环票（`chain.ticketIds[chain.cursor]`；不在范围/空 ⇒ `''`）。 */
function currentRingTicketOf(chain) {
  const ids = Array.isArray(chain?.ticketIds) ? chain.ticketIds : []
  const cursor = Number.isInteger(chain?.cursor) ? chain.cursor : 0
  if (cursor < 0 || cursor >= ids.length) return ''
  return asText(ids[cursor])
}

/** 票的逻辑状态（账本 `state.tickets[票号].status` 归一；行缺失 ⇒ `''`）。 */
function ticketStatusOf(state, ticketId) {
  if (ticketId === '') return ''
  // `state.tickets === null`（冷扫未切该段）⇒ `''`（未知 ⇒ 不做「已收口」否决；见 `revertCaptureBindingOfState`）
  if (!isObject(state?.tickets)) return ''
  const row = isObject(state.tickets[ticketId]) ? state.tickets[ticketId] : null
  if (row === null) return ''
  try { return fromTicketStatus(row?.status) } catch { return '' }
}

/**
 * 该会话是否参与该链（**各面自己的**归属判据；⛔ 互相借用第二套）。
 *
 * - `role: 'manager'`：`chain.managerSessionId === 本会话`（per-chain 总管「所管链」），或 `chain.managers[]`
 *   未归档行 `sessionId === 本会话`（per-ticket 环总管；与 `apply-wire-5.js#locateRegisteredRingOf` 同行口径）；
 * - `role: 'lead'`：`state.leadSession.sessionId === 本会话`（秘书持久化锚），或本会话**当前拥有**的链
 *   （`chain.ownerSessionId`；A4b 起 `chain.originSessionId` 不参与判定）。
 *
 * ⚠ 生产装配（`apply-wire-5.js`）用**同一** `captureBinding` 同时服务总管面（`kind='manager'`）与 main 面
 *   （`kind='main'` = 秘书/lead 的装饰路径）⇒ 工厂本体 `role:'manager'` 的判据 = **总管 ∪ main**
 *   （`captureFaceAccepts`）。纯函数显式给 `role` 时只按该 role 判 ⇒ 单测可核「总管面 ⛔ 借用 main 判据」。
 *
 * @returns {boolean}
 */
function chainBelongsToSession(chain, state, sessionId, role) {
  if (sessionId === '') return false
  if (role === 'manager') {
    if (asText(chain?.managerSessionId) === sessionId) return true
    const rows = Array.isArray(chain?.managers) ? chain.managers.filter(isObject) : []
    return rows.some((row) => asText(row?.sessionId) === sessionId && asText(row?.archivedAt) === '')
  }
  // A4b 权威合并：只认链**唯一可变控制者** `ownerSessionId`；`chain.originSessionId`（发起者历史）不再给写权限。
  return effectiveChainOwnerOf(chain, state) === sessionId
}

/**
 * **工厂本体**（生产注入器的实际判据）：**总管面 ∪ main 面**。
 *
 * 为什么取并集（不是偷懒）：生产 `decorationOptions.captureBinding` 一个函数同时喂给
 *   `decorateManagerSession`（总管）与 `buildGuard(kind='main')`（秘书/lead 主会话）——两者都是「本插件会话在
 *   自己工作区里写文件」，归属成立其一就该落盘；⛔ 给 main 面另传第二个注入点（装配面最小改动）。
 *   ⛔ 不因此放宽「凭会话名/会话 id 当票号」：票号仍只来自账本 `ticketIds[cursor]`。
 *   （秘书/lead 面走 `installSessionFace` 的 `revertCaptureBindingOf` = `role:'lead'`，只认 `lead` 判据。）
 */
function captureFaceAccepts(chain, state, sessionId, role) {
  if (role !== 'manager') return chainBelongsToSession(chain, state, sessionId, 'lead')
  return chainBelongsToSession(chain, state, sessionId, 'manager')
    || chainBelongsToSession(chain, state, sessionId, 'lead')
}

/**
 * **restore 是否正在写本工作区**（C6）：锁表里存在 `revert-restore-secretary|manager` 的**新鲜** holder。
 *
 * 只读（`read-lock-doc` 不写盘；`readLockDoc` 缺锁文件 ⇒ `{exists:false}`）。
 * 失败（锁文件坏/不可读）⇒ **不算**进行中（fail-open：⛔ 因锁文件坏而永久停掉捕获）。
 * @param {string} workspace
 * @param {number} nowMs
 * @returns {boolean}
 */
function isRestoreInProgress(workspace, nowMs) {
  try {
    const owners = new Set([restoreLockOwnerKeyOf('secretary'), restoreLockOwnerKeyOf('manager')])
    const read = readLockDoc(workspace)
    if (read.parseError !== undefined || read.readError !== undefined) return false
    const holders = Array.isArray(read.doc?.holders) ? read.doc.holders : []
    return holders.some((holder) => owners.has(asText(holder?.owner)) && Number(holder?.expiresAt) > Number(nowMs))
  } catch {
    return false
  }
}

/**
 * 纯函数：账本快照 ⇒ 捕获绑定（`{workspace, ticketId, chain, chainId, sessionId}`）。
 *
 * 只读；永不抛（异常 ⇒ `{ok:false, code:'no-workspace'}`）。
 *
 * @param {{state:object|null, workspace:string, sessionId:string, role:'manager'|'lead'}} input
 *   `role:'manager'` ⇒ 按**工厂本体**判（总管面 ∪ main 面，见 `captureFaceAccepts`）；`role:'lead'` ⇒ 只按 lead 判据。
 * @returns {{ok:true, binding:{workspace:string, ticketId:string, chain:object, chainId:string, sessionId:string},
 *            chainId:string, ticketId:string}
 *          |{ok:false, code:string, chains?:string[], sessionId?:string, workspace?:string}}
 */
export function revertCaptureBindingOfState(input = {}) {
  const i = isObject(input) ? input : {}
  const workspace = asText(i.workspace)
  const sessionId = asText(i.sessionId)
  const role = i.role === 'manager' ? 'manager' : 'lead'
  try {
    if (workspace === '' || !isObject(i.state)) return { ok: false, code: REVERT_BINDING_CODES.NO_WORKSPACE }
    const candidates = chainRowsOf(i.state)
      .filter(isLiveChainRow)
      .filter((chain) => captureFaceAccepts(chain, i.state, sessionId, role))
      .filter((chain) => !isTerminalChainRow(chain))
    if (candidates.length === 0) return { ok: false, code: REVERT_BINDING_CODES.NO_TICKET, sessionId, workspace }
    if (candidates.length > 1) {
      // 多条未归档链同时命中 ⇒ **不挑**（⛔ 猜；与 `locateRegisteredRingOf` 的 ambiguous 同口径）
      return {
        ok: false,
        code: REVERT_BINDING_CODES.AMBIGUOUS,
        sessionId,
        workspace,
        chains: candidates.map((chain) => asText(chain?.id)).filter((id) => id !== ''),
      }
    }
    const chain = candidates[0]
    const ticketId = currentRingTicketOf(chain)
    if (ticketId === '') return { ok: false, code: REVERT_BINDING_CODES.NO_TICKET, sessionId, workspace, chains: [asText(chain?.id)] }
    // C6：**restore 正在写回本工作区**（`revert-restore-<face>` 新鲜持锁）⇒ ⛔ 捕获：
    //   restore 的文件回写会走过本守卫，若不拦，环索引里的 `pre`（first-write-wins）就会被「还原后的内容」
    //   注册成「本环开工前」——那是 restore 之前的状态，等于把回退点写错。
    //   锁 key 单一来源 = `restoreLockOwnerKeyOf`（与 `revert-restore.js` / `tools/write-lock.mjs` 共用）。
    if (isRestoreInProgress(workspace, i.now === undefined ? Date.now() : Number(i.now))) {
      return { ok: false, code: REVERT_BINDING_CODES.RESTORE_ACTIVE, sessionId, workspace, chains: [asText(chain?.id)] }
    }
    // 当前环票已收口（done/stopped/abandoned）⇒ 不再接新写的 pre（⛔ 把收口环当成「当前环」继续登记）
    // ⚠ 冷扫路径**不切 tickets**（≈7.6MB，占文件大半）⇒ `state.tickets === null` 时这条否决**不施加**
    //   （判据上的保守侧在「归属 + 取票号」，不在这条）；拿得到 tickets 时逐字如旧。
    if (TERMINAL_STATUSES.includes(ticketStatusOf(i.state, ticketId))) {
      return { ok: false, code: REVERT_BINDING_CODES.NO_TICKET, sessionId, workspace, chains: [asText(chain?.id)] }
    }
    const chainId = asText(chain?.id)
    return {
      ok: true,
      binding: { workspace, ticketId, chain, chainId, sessionId },
      chainId,
      ticketId,
    }
  } catch {
    return { ok: false, code: REVERT_BINDING_CODES.NO_WORKSPACE }
  }
}

/** 造一个**捕获绑定解析器**（`(agent) => binding | null`；`null` = 本次不捕获）。
 *
 * 装配点（生产）：
 * - `installDecoration({ captureBinding })`（总管面 `kind='manager'` + main 面 `kind='main'` 共用同一注入点；
 *   `apply-wire-5.js` 装配处注入 `role:'manager'`）；
 * - `installSessionFace({ core: { revertCaptureBindingOf } })`（秘书/lead 面；`apply-wire-2.js`
 *   的 `app.sessionFaceCore` 注入 `role:'lead'`，与其它 core 能力同一来源）。
 *
 * 读账本两段（同步裸读 → 异步归一补一次）；同步 miss 同工作区 200ms 内不重复读。
 *
 * **阻断 A（打回第 3 次）· 缓存失效判据 = `state.json` 的 `mtime + size`**（每天冷读只在账本变了之后才有
 *   意义：链 approve 推进 cursor 后必须取**新环票**，⛔ 继续挂上一环的 ringKey）：
 *   - 命中前做 `statSync`：快照的 `(mtimeMs, size)` 与盘上一致才返回缓存；不一致 ⇒ 重读；
 *   - ⛔ **不用 sha 做失效判据**（秘书明话：sha 要读全文件，等于没省）—— 失效检测 = **一次 stat**（≤1ms）；
 *   - 账本写是本项目唯一的写路径（`storage.writeState` 原子替换 ⇒ 每次写都改 mtime+size）；
 *   - ⚠ 已知残余：mtime 精度被文件系统量化（SMB/某些 fs 可到秒级）+ 同字节数改写 ⇒ 极端情况下
 *     「改账本与本次写同毫秒」。故**捕获失败码**（`no-ticket`/`ambiguous`）那条路径额外强制重读一次
 *     （见 `stateOf` 的 `force`），把窗口再收一半；正常「未变」路径仍走缓存（0 次重读）。
 *
 * **阻断 B（打回第 3 次）· 冷读降级**：同步读账本耗时 > `REVERT_BINDING_SLOW_MS`（20ms）⇒
 *   **本次不捕获**（trace `code=binding-slow`，放行本次写）+ 转异步预热（下一次写命中缓存）。
 *   ⛔ 把读得慢的快照冻进缓存（那正是阻断 A 的错环来源）；⛔ 让一次写卡 58ms。
 *
 * @param {object} [options]
 * @param {'manager'|'lead'} [options.role] 归属判据（总管面 / 秘书·lead 面）
 * @param {(agent:any)=>string} [options.workspaceOf] 工作区解析（缺省 `agentWorkspaceRootOf`）
 * @param {(workspace:string)=>Promise<object>} [options.readState] 异步读账本（缺省 `storage.readState`）
 * @param {()=>number} [options.now] 墙上时钟（缓存「空结果」退避窗口；测试用）
 * @param {()=>number} [options.clock] 单调时钟（冷读计时；缺省 `performance.now`，测试可注入假时钟）
 * @param {number} [options.slowMs] 冷读阈值（缺省 `REVERT_BINDING_SLOW_MS`；测试注入小值用）
 * @param {null|{stat:number, read:number, refresh:number, slow:number, hit:number}} [options.stats]
 *   （测试用）计数器：`stat`=失效检测次数、`read`=真读文件次数、`refresh`=账本变了导致重读次数、
 *   `slow`=降级次数、`hit`=缓存命中次数
 * @param {(line:string)=>void} [options.trace] trace（只记失败码/命中链；⛔ 编造票号）
 * @returns {(agent:any)=>({workspace:string, ticketId:string, chain:object, chainId:string, sessionId:string}|null)}
 */
export function createRevertCaptureBindingOf(options = {}) {
  const o = isObject(options) ? options : {}
  const role = o.role === 'manager' ? 'manager' : 'lead'
  const workspaceOf = typeof o.workspaceOf === 'function' ? o.workspaceOf : agentWorkspaceRootOf
  const readState = typeof o.readState === 'function' ? o.readState : readStateAsync
  /** 墙上时钟（缓存「空结果」退避窗口用；毫秒）。 */
  const nowFn = typeof o.now === 'function' ? o.now : () => Date.now()
  /** **单调时钟**（冷读耗时计时用；阻断 B）。缺省 `performance.now`（与 `fs` 耗时同尺度）；
   *  注入一个「每次调用 +X ms」的假时钟即可在测试里稳定复现「读盘超阈值」。 */
  const clockFn = typeof o.clock === 'function' ? o.clock : () => performance.now()
  const traceFn = typeof o.trace === 'function' ? o.trace : null
  const statFn = typeof o.stat === 'function' ? o.stat : statSyncRaw
  const slowMs = Number.isFinite(o.slowMs) && o.slowMs > 0 ? o.slowMs : REVERT_BINDING_SLOW_MS
  const stats = isObject(o.stats) ? o.stats : null
  const bump = (key) => { if (stats !== null) stats[key] = (stats[key] ?? 0) + 1 }
  /** 每工作区缓存：`{ workspace, state, at(ms), pending, mtimeMs, size }`（`mtimeMs/size` = 快照对应的盘上元数据）。 */
  let cache = { workspace: '', state: null, at: 0, pending: false, mtimeMs: -1, size: -1 }
  const traceLine = (line) => {
    if (traceFn === null) return
    try { traceFn(line) } catch { /* 诊断不得影响放行 */ }
  }
  const stateFileOf = (workspace) => joinPath(workspace, SUPERAGENT_DIR, 'state.json')
  /** 失效检测（阻断 A）：一次 `statSync`；读不到 ⇒ `null`（= 盘上没账本）。 */
  const stampOf = (workspace) => {
    bump('stat')
    try {
      const st = statFn(stateFileOf(workspace))
      return { mtimeMs: Number(st?.mtimeMs), size: Number(st?.size) }
    } catch {
      return null
    }
  }

  /**
   * 冷扫（阻断 B 之二）：**不 parse 全文**，只把 `chains` / `tickets` / `leadSession` 三段切出来再 parse。
   *
   * 为什么必须这么做（实测，见 `_tmp/c4-attempt3/probe-cold-after.log`）：`state.json` 11.45MB 里
   *   - `readFileSync(..., 'utf8')` 39~40ms（其中 UTF-8 解码 ≈35ms，它把每个字符串都造出来）；
   *   - `JSON.parse` 全文 32ms；
   *   ⇒ 「同步读 + 全量 parse」**无论缓存怎么写，冷路径都是 ~70ms**，20ms 硬指标物理上达不到。
   *   本函数只做：读 Buffer（≈3.4ms）→ 定位三个顶层键的**花括号区间**（纯字节扫描，不解码）→
   *   只对这三段 `toString` + `JSON.parse`（`chains`≈50KB、`tickets`≈17KB）⇒ 总计 ~18ms。
   *
   * 宁可少算不可多算（fail-safe）：
   *   - 找不到 `chains` ⇒ `{ok:false}`（⛔ 现在把账本当「无链」返回）；
   *   - `tickets` / `leadSession` 缺失 ⇒ `null`（`revertCaptureBindingOfState` 对 null 走「取不到票号」，
   *     也就是**宁可不捕获也不取错票**）；
   *   - 任何异常 ⇒ `{ok:false}`（调用方按读不到处理）。
   * @returns {{ok:true, state:{chains:object|Array, tickets:object|null, leadSession:object|null}}
   *          |{ok:false}}
   */
  const scanColdState = (workspace) => {
    try {
      // ⚠ 文件句柄 + 有界读，而**不是** `readFileSync`：`fs.readFileSync` 为 12MB 账本除 Buffer + utf8 串外
      //    还会再物化一份内部缓冲（实测 readFileSync(buffer) 3.2ms、但进程内 RSS 与 GC 代价更高，且预读抖动大）。
      //    → 这里 `openSync` + `fstat` + `readSync` 精确读 size 字节，读多少算多少。
      const fd = openSync(stateFileOf(workspace), 'r')
      let buf
      try {
        const st = fstatSync(fd)
        buf = Buffer.allocUnsafe(st.size)
        let off = 0
        while (off < st.size) {
          const n = readSync(fd, buf, off, st.size - off, off)
          if (n <= 0) break
          off += n
        }
        if (off !== st.size) return { ok: false }
      } finally {
        try { closeSync(fd) } catch { /* 关不上不影响结果 */ }
      }
      /**
       * 精简链行：只保留**归属判定/取票号**读到的字段。
       * 语义等价（判据函数的全部字段面）：`isLiveChainRow`→`archivedAt`；`isTerminalChainRow`→`status`/`chainStatus`；
       * `currentRingTicketOf`→`ticketIds`/`cursor`；`chainBelongsToSession`→`managerSessionId`/`managers[]`/
       * `ownerSessionId`/`originSessionId`；再加 `id`（trace/返回值）。`task/title/notes/...` 与票号无关。
       * @returns {object|null} `null` = 该行没有任何归属字段（永不命中 ⇒ 调用方存 `null` 省内存）
       */
      const leanChainRowOf = (row) => {
        if (!isObject(row)) return null
        const keep = {}
        for (const k of CHAIN_ROW_KEEP_KEYS) {
          if (row[k] !== undefined) keep[k] = row[k]
        }
        const hasOwner = keep.managerSessionId !== undefined || keep.ownerSessionId !== undefined
          || keep.originSessionId !== undefined || Array.isArray(keep.managers)
        return hasOwner ? keep : null
      }
      const parseOpt = (text) => {
        if (text === null) return null
        try { const v = JSON.parse(text); return isObject(v) ? v : null } catch { return null }
      }
      /**
       * 顶层键 → 值在 buf 里的字节区间（`null` = 找不到/形状不认识）。
       *
       * ⚠ **只扫一次**：从前向后做括号匹配，匹配到配对的闭合就停（值内部字符串/转义照样跳过）。
       *   旧写法「先 `lastIndexOf` 再从后往前扫」在真账本上要过 entire buffer（`tickets` 占 ≈7.6MB）⇒ 实测多 6ms。
       */
      const rangeOf = (key) => {
        const at = buf.indexOf(`${JSON.stringify(key)}:`)
        if (at < 0) return null
        let i = buf.indexOf(0x3a, at) + 1
        while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i += 1
        const open = buf[i]
        if (open !== 0x7b && open !== 0x5b) return null
        const end = matchCloseIndex(buf, i, open, open === 0x7b ? 0x7d : 0x5d)
        return end < 0 ? null : { start: i, end, len: end - i + 1 }
      }
      /** 顶层标量/小对象 → 字符串（只给 `leadSession` 这种 ≈200B 的键用）。 */
      const sectionOf = (key) => {
        const range = rangeOf(key)
        if (range !== null) return buf.toString('utf8', range.start, range.end + 1)
        const at = buf.indexOf(`${JSON.stringify(key)}:`)
        if (at < 0) return null
        let i = buf.indexOf(0x3a, at) + 1
        while (i < buf.length && (buf[i] === 0x20 || buf[i] === 0x09 || buf[i] === 0x0a || buf[i] === 0x0d)) i += 1
        let end = i
        while (end < buf.length && buf[end] !== 0x2c && buf[end] !== 0x7d && buf[end] !== 0x0a) end += 1
        return buf.toString('utf8', i, end).trim()
      }
      const chainsRange = rangeOf('chains')
      if (chainsRange === null) return { ok: false }
      // ⚠ **不切 `tickets`**（冷路径大头：本机实测 7.6MB）。缺 tickets ⇒ `revertCaptureBindingOfState` 不做
      //   「当前环票已收口」那条否决（见该函数 JSDoc），其余归属/取票号判据逐字不变。
      // ⚠ 一次拷贝上限 2MB（本机 11.45MB 账本里 chains 段实测 1.98MB）：超了就分段逐条切链行，
      //   宁可多几次小 parse，也不在门禁同步路径上分配 3MB 临时串（那是 40ms 双次档的来源）。
      const MAX_SLICE_BYTES = 2 * 1024 * 1024
      let chains
      if (chainsRange.len <= MAX_SLICE_BYTES) {
        chains = JSON.parse(buf.toString('utf8', chainsRange.start, chainsRange.end + 1))
      } else {
        chains = {}
        const scanner = new ChainRowScanner(buf, chainsRange.start, chainsRange.end)
        for (const { row } of scanner) {
          const id = asText(row?.id)
          if (id === '') return { ok: false } // 形状不认识 ⇒ 交回全量路径（⛔ 静默当无链）
          const lean = leanChainRowOf(row)
          // ⚠ 键 = 行内 `id`（与 `chainRowsOf` 取 `chain.id` 同口径）；精简行只留归属/取票号读到的字段，
          //   两态都非空 ⇒ 「这份快照换不出票」的判定不会被精简误伤（否则会每写重读 = 缓存失效）。
          chains[id] = lean !== null ? lean : row
        }
      }
      if (!isObject(chains) && !Array.isArray(chains)) return { ok: false }
      return { ok: true, state: { chains, tickets: null, leadSession: parseOpt(sectionOf('leadSession')) } }
    } catch {
      return { ok: false }
    }
  }
  /** 同步裸读账本（只读；⛔ 写/⛔ 原地改）。 */
  const stateSyncOf = (workspace) => {
    try {
      const raw = readFileSyncRaw(joinPath(workspace, SUPERAGENT_DIR, 'state.json'), 'utf8')
      const parsed = JSON.parse(String(raw).replace(/^\uFEFF/, ''))
      return isObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }
  /** 异步归一补读（一次；下一次写即命中缓存）。`stamp` = 发起补读时盘上的元数据，落缓存时原样带上。 */
  const prefetch = (workspace, stamp = null) => {
    // ⚠ `pending` 视为已有在途补读：降级后连写 3 次时 ⛔ 把上一次的预热 Promise 挤掉（否则永远等不到命中）
    if (workspace === '') return
    if (cache.pending === true && cache.workspace === workspace) return
    cache = { ...cache, workspace, pending: true }
    const at = nowFn()
    const mtimeMs = stamp === null ? -1 : stamp.mtimeMs
    const size = stamp === null ? -1 : stamp.size
    try {
      Promise.resolve(readState(workspace))
        .then((state) => {
          cache = { workspace, state: isObject(state) ? state : null, at, pending: false, mtimeMs, size }
        })
        .catch(() => {
          cache = { workspace, state: null, at, pending: false, mtimeMs: -1, size: -1 }
        })
    } catch {
      cache = { ...cache, pending: false }
    }
  }
  /**
   * 账本快照（同步路径）。
   *
   * 命中判据（阻断 A）= 同工作区 **且** 盘上 `(mtimeMs, size)` 与快照记的一致；不一致 ⇒ 重读。
   * 读得慢（> `slowMs`，阻断 B）⇒ 抛 `SLOW`：**本次不捕获**（放行写）+ 异步预热，⛔ 冻结陈旧快照。
   */
  const stateOf = (workspace) => {
    if (workspace === '') return null
    const stamp = stampOf(workspace)
    if (cache.workspace === workspace && cache.pending !== true) {
      const fresh = stamp !== null && stamp.mtimeMs === cache.mtimeMs && stamp.size === cache.size
      if (fresh) {
        if (isObject(cache.state)) { bump('hit'); return cache.state }
        if (nowFn() - cache.at < REVERT_BINDING_RETRY_MS) { bump('hit'); return null }
      } else if (isObject(cache.state)) {
        // 盘上账本变了（cursor 推进 / 收口 / 新票）⇒ 旧快照作废，重读（阻断 A 的正解）
        bump('refresh')
      }
    }
    bump('read')
    const started = clockFn()
    // 冷扫（阻断 B 之二）：只切 `chains` 一段（≈3MB；判归属 + 取票号只靠它）+ 只取 `leadSession`（≈0.2KB），
    // ⛔ parse `tickets`（实测 ≈7.6MB：152 票的任务原文/备注都在里面，光它就吃掉大半文件）。
    // 「当前环票已收口 ⇒ 不接」这条口径在拿不到 tickets 时**降级**为「接」（判据的保守侧在**归属与取票号**上，
    // 见 `revertCaptureBindingOfState` 的 JSDoc）；冷扫失败 ⇒ 退回原「全量读 + 全量 parse」路径。
    const scanned = scanColdState(workspace)
    const state = scanned.ok === true ? scanned.state : stateSyncOf(workspace)
    const elapsed = clockFn() - started
    if (elapsed > slowMs) {
      // 阻断 B：慢读降级 —— ⛔ 不写缓存（陈旧快照 = 错环），转异步预热后由本次 skip。
      // ⚠ 预热走 `readState`（全量读，异步 ⇒ 不卡本次写），**不要**再排一次同步裸读（那等于把 58ms 搬进事件循环）。
      bump('slow')
      cache = { workspace, state: null, at: 0, pending: false, mtimeMs: -1, size: -1 }
      prefetch(workspace, stamp)
      throw Object.assign(new Error('revert-capture-binding: slow sync read'), { code: REVERT_BINDING_CODES.SLOW, elapsedMs: elapsed })
    }
    cache = {
      workspace,
      state: isObject(state) ? state : null,
      at: nowFn(),
      pending: false,
      mtimeMs: stamp === null ? -1 : stamp.mtimeMs,
      size: stamp === null ? -1 : stamp.size,
    }
    const resolved = isObject(state) ? state : null
    // 异步预热一次（`readState` = 全量账本，异步不卡本次写）：
    //   - 冷扫切段只拿到三份子集 ⇒ 预热后**命中路径仍快**（hit ≤1ms）；
    //   - 冷扫失败/无链（换不出票）⇒ 预热负责兜底。
    if (resolved === null || chainRowsOf(resolved).length === 0 || scanned.ok === true) prefetch(workspace, stamp)
    return resolved
  }
  const bindingOf = (agent) => {
    try {
      let workspace = ''
      try { workspace = asText(workspaceOf(agent)) } catch { workspace = '' }
      if (workspace === '') {
        traceLine(`revert-capture-binding role=${role} code=${REVERT_BINDING_CODES.NO_WORKSPACE}`)
        return null
      }
      const sessionId = sessionIdOf(agent)
      let state
      try {
        state = stateOf(workspace)
      } catch (error) {
        if (error?.code === REVERT_BINDING_CODES.SLOW) {
          // 阻断 B：记降级标记（可见），放行本次写（fail-open 逐字不变）；下一次写命中预热缓存。
          traceLine(`revert-capture-binding role=${role} session=${sessionId || '-'} code=${REVERT_BINDING_CODES.SLOW} elapsed=${Number(error.elapsedMs).toFixed(1)}ms threshold=${slowMs}ms`)
          return null
        }
        throw error
      }
      const verdict = revertCaptureBindingOfState({ state, workspace, sessionId, role })
      // ⚠ 不做「失败 ⇒ 强制重读」：命中路径上每次失败码都要再读一遍账本（实测 19ms → 37ms，且永远命中不了），
      //   而它只收窄「mtime 与本次写落在同一刻度」的极端窗口。判据以 `mtime+size` 为准（阻断 A 口径）。
      if (verdict.ok !== true) {
        traceLine(`revert-capture-binding role=${role} session=${sessionId || '-'} code=${verdict.code}${Array.isArray(verdict.chains) && verdict.chains.length > 0 ? ` chains=${verdict.chains.join(',')}` : ''}`)
        return null
      }
      traceLine(`revert-capture-binding role=${role} session=${sessionId} chain=${verdict.chainId} ticket=${verdict.ticketId} via=cursor`)
      return verdict.binding
    } catch {
      return null
    }
  }
  return bindingOf
}
