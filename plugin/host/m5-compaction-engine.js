/**
 * m5-compaction-engine.js — M5 宿主接入纯函数面（早期版本/R2 A1 起源；P4→C1 演进）。
 *
 * 旧「探测 + 包装宿主 stock 实例」
 * 薄壳代码已**删除**（`probeStockEngine`/`attachM5Host`/`installM5RuntimeHooks`/`createM5Host`/
 * `apply` 及包装专用常量 `M5_REQUIRED_METHODS`/`M5_WRAPPED_MARK`）：P4 策略②改由
 * `host/m5-compaction-provider.js`（`extends BasicCompactionEngine`，自 provide `ctx.compaction`）
 * 承载；真机证据 `_tmp/m5-compaction.log:1258-1261` 显示宿主引擎实例方法不可写 ⇒ 包装路径必死。
 * `cordis.patch.yml` 组合配置零引用本模块入口；根 shim `plugin/m5-compaction-engine.js` 仅做
 * 纯函数 re-export（无默认导出）。
 *
 * **保留（行为不变）**：`state.compressionEngine` 读写/合并、开关解析、链终态/切段事实、代次守卫
 * （provider 复用）、诊断日志（`traceTo`）等纯函数，供 provider/bridge/tools 复用。
 *
 * 以下为退役前设计说明（历史留档）：
 *  - 探针结论：cordis service **覆盖不可行**（同 realm 只允许一个 `ctx.compaction` provider，
 * 运行期补不回 stock）⇒ 曾采用**实例薄壳**（包装三方法 + settings/env 开关）。
 *  - 早期版本/M5.2 R3：settings 门槛**运行期逐调用读**；早期版本 U 环起里程碑占比门槛已删除
 *    （链终态默认 cut；不再读旧占比键）。
 *  - 早期版本 M 环：**根会话 turn/end 机械切触发已拆除**——唯一压缩触发点=链终态里程碑。
 *  - 早期版本b R2：只读链事实层 `terminalStatusOfChain` / `chainCutFactsFromState`（fail-closed 只读）。
 *
 * 零 `@deepseek-ai/*` 静态 import；上游类只经 `../adapter.js` 动态 load（provider 面）。
 */
import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join, relative } from 'node:path'

// 早期版本b R2：链终态判定复用 status-normalize 唯一权威六态归一（只读纯函数）。
// R3（T-20261205-655）：终态等价链只返回归一状态（needs_you），⛔ 不再伪造 'failed' 状态值。
import { TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS, UNIFIED_STATUS, deriveChainNeedsYouReason, fromChainStatus } from './status-normalize.js'
// C1 起仅保留 writeEngineStatus 的默认 writer（apply/包装路径已删除，appendEvent/readState 不再需要）。
import { withState } from './storage.js'
import { DEFAULT_ARCHIVE_DIR, normalizeArchiveDirName } from './workspace-root.js'

export const M5_KIND = 'm5'
export const STOCK_KIND = 'stock'
export const ENGINE_SWITCH_SETTING_KEY = 'compressEngine'
export const ENGINE_SWITCH_ENV_KEY = 'SUPERAGENT_COMPRESS_ENGINE'
export const ENGINE_STATUS_STATE_KEY = 'compressionEngine'
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const textOf = (value) => (typeof value === 'string' ? value : '')
const num = (value) => (Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0)
const errorText = (error) => (error instanceof Error ? error.message : String(error))

/** 解析开关（纯函数）：env（合法值）> settings > 默认 m5；非法值忽略。 */
export function resolveEngineSwitch(input = {}) {
  const source = isObject(input) ? input : {}
  const read = (value) => {
    const key = textOf(value).trim().toLowerCase()
    return key === M5_KIND || key === STOCK_KIND ? key : ''
  }
  const env = isObject(source.env) ? source.env : {}
  const settings = isObject(source.settings) ? source.settings : {}
  return read(env[ENGINE_SWITCH_ENV_KEY]) || read(settings[ENGINE_SWITCH_SETTING_KEY]) || M5_KIND
}

/** 引擎实例原型链类名（诊断用；永不抛）。 */
export function classChainOf(engine) {
  const names = []
  try {
    let cursor = engine
    for (let depth = 0; depth < 4 && cursor !== null && cursor !== undefined; depth += 1) {
      const ctor = Object.getPrototypeOf(cursor)?.constructor
      if (typeof ctor?.name !== 'string') break
      names.push(ctor.name)
      cursor = Object.getPrototypeOf(cursor)
    }
  } catch { /* diagnostics only */ }
  return names
}

/** 空状态（不造假成功：计数 0 / lastForce null；R3 可观测字段为空值不伪造）。 */
export function emptyEngineStatus(kind = M5_KIND, reason = '') {
  return {
    engineKind: kind, present: kind === M5_KIND, reason: textOf(reason), attachedAt: null,
    // 早期版本 M：实际生效模式（单态 m5|stock）/ 最近切键 / 会话锚点卡数
    // （缺省空值；由 record 路径写入，读侧不猜）。
    effectiveMode: '', lastCutUserKey: null, cards: 0,
    cuts: 0, savedTokens: 0, rewrites: 0, fallbacks: 0, officialFallbacks: 0, lastCut: null, lastForce: null,
  }
}

/** 归一化 state 引擎状态（读侧永不抛；缺省的计数归 0，不伪造成绩）。 */
export function readEngineStatus(state) {
  try {
    const raw = isObject(state) && isObject(state[ENGINE_STATUS_STATE_KEY]) ? state[ENGINE_STATUS_STATE_KEY] : null
    if (raw === null) return null
    const kind = raw.engineKind === M5_KIND ? M5_KIND : raw.engineKind === STOCK_KIND ? STOCK_KIND : 'unknown'
    const effectiveMode = textOf(raw.effectiveMode)
    return {
      engineKind: kind, present: kind === M5_KIND, reason: textOf(raw.reason), attachedAt: textOf(raw.attachedAt) || null,
      // 早期版本 M：实际生效模式单态（m5 / stock；不再有 off 态）。
      effectiveMode: effectiveMode !== '' ? effectiveMode : (kind === STOCK_KIND ? 'stock' : ''),
      lastCutUserKey: textOf(raw.lastCutUserKey) || null,
      cards: num(raw.cards), cuts: num(raw.cuts), savedTokens: num(raw.savedTokens), rewrites: num(raw.rewrites), fallbacks: num(raw.fallbacks),
      officialFallbacks: num(raw.officialFallbacks),
      lastCut: isObject(raw.lastCut) ? raw.lastCut : null, lastForce: isObject(raw.lastForce) ? raw.lastForce : null,
    }
  } catch { return null }
}

/** 合并写引擎状态（fail-soft：state 写失败只返回 code，不影响会话）。 */
export async function writeEngineStatus(workspace, patch, deps = {}) {
  const writer = typeof deps.withState === 'function' ? deps.withState : withState
  if (textOf(workspace) === '') return { ok: false, code: 'no-workspace' }
  try {
    let next = null
    await writer(workspace, (state) => {
      next = { ...(readEngineStatus(state) ?? emptyEngineStatus()), ...(isObject(patch) ? patch : {}), updatedAt: new Date().toISOString() }
      state[ENGINE_STATUS_STATE_KEY] = next
      return true
    })
    return { ok: true, status: next }
  } catch (error) {
    return { ok: false, code: 'state-write-failed', message: errorText(error).slice(0, 200) }
  }
}

/**
 * 早期版本/M5.2 R3：实际生效模式字段（纯函数，record 路径消费）。
 * `engineKind` 保持 m5|stock 兼容值（bridge `isM5Mounted` 依赖），新增 `effectiveMode` 精确反映
 * engineKind 保持 m5|stock 兼容值（bridge isM5Mounted 依赖），effectiveMode 为单态：m5 / stock（早期版本 M 去开关）。
 * @param {object|null|undefined} settings workspace settings
 * @param {object} [env] process.env（测试可注入）
 */
export function engineStatusFieldsOf(settings, env = process.env) {
  const engineKind = resolveEngineSwitch({ env, settings })
  return {
    engineKind,
    present: engineKind !== STOCK_KIND,
    effectiveMode: engineKind === STOCK_KIND ? 'stock' : 'm5',
  }
}

/**
 * 早期版本/M5.2 R3：一次 record → 下一版 `state.compressionEngine`（纯函数）。
 * 口径：成功（fallback!==true）记 cut/savedTokens/lastCut（mode=m5-force 时同时更新 lastForce）；
 * fallback 记 fallbacks/lastForce（不伪造 cut）；rewrite 记官方 LLM 兜底次数；新增
 * @param {object|null} priorState 当前 state（读 `readEngineStatus` 结果或 state 文档）
 * @param {object} row record 行（behavior 层写）
 * @param {{engineKind:string,present:boolean,effectiveMode:string}} fields
 * @param {string} at ISO 时间
 * @returns {object} 下一版 state.compressionEngine
 */
export function engineStatusAfterRecord(priorState, row, fields, at) {
  const prior = readEngineStatus(isObject(priorState) && isObject(priorState[ENGINE_STATUS_STATE_KEY]) ? priorState : { [ENGINE_STATUS_STATE_KEY]: priorState }) ?? emptyEngineStatus()
  const savings = Number.isFinite(row?.before?.totalTokens) && Number.isFinite(row?.after?.totalTokens)
    ? Math.max(0, row.before.totalTokens - row.after.totalTokens) : 0
  const cut = row?.result === undefined ? null : {
    at, mode: textOf(row.mode) || 'm5', result: row.fallback === true ? 'fallback' : 'done', savedTokens: savings,
    ...(Array.isArray(row.result?.shadowedSeqs) ? { shadowedSeqs: row.result.shadowedSeqs.length } : {}),
    ...(typeof row.result?.compactionId === 'string' ? { compactionId: row.result.compactionId } : {}),
  }
  const mode = isObject(fields) ? fields : engineStatusFieldsOf({}, {})
  return {
    ...prior,
    engineKind: mode.engineKind === STOCK_KIND ? STOCK_KIND : M5_KIND,
    present: mode.present !== false,
    effectiveMode: textOf(mode.effectiveMode) || (mode.engineKind === STOCK_KIND ? 'stock' : 'm5'),
    updatedAt: at,
    ...(textOf(row?.lastCutUserKey) === '' ? {} : { lastCutUserKey: textOf(row.lastCutUserKey) }),
    ...(Number.isInteger(row?.cards) && row.cards >= 0 ? { cards: row.cards } : {}),
    ...(row?.fallback === true
      ? { fallbacks: prior.fallbacks + 1, lastForce: { at, mode: textOf(row.mode) || 'm5', result: 'fallback', reason: textOf(row.reason).slice(0, 120) } }
      : { cuts: prior.cuts + 1, savedTokens: prior.savedTokens + savings, lastCut: cut, ...(textOf(row?.mode) === 'm5-force' ? { lastForce: cut } : {}) }),
    ...(row?.rewrite === true ? { rewrites: prior.rewrites + 1 } : {}),
  }
}

/**
 * 早期版本b R2：链的**终态等价状态**（只读，纯函数，fail-closed）。
 *
 * 权威口径（R2 起）：真终态 = `status-normalize#TERMINAL_STATUSES`（done/abandoned）；
 * 旧 failed 族读时归一 `needs_you(reason=failed/interrupted/memory-blocked)` = 终态等价「失败也报」口径
 * （见 `TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS`）；旧 stopped 读归一为 paused（可恢复 ⇒ 不可切）。
 * R3（T-20261205-655）：failed 只作 needs_you.reason ⇒ 本函数**不再返回伪造的 `'failed'` 状态值**；
 * 终态等价链返回其归一状态 `'needs_you'`（消费方只经 `isTerminalChainStatus` 判真终态，切段行为不变）。
 * ⇒ 本函数：done/abandoned 原样；旧 failed 族 ⇒ `'needs_you'`（终态等价）；
 * 其余（queued/running/paused/needs_you(review-pending/…)/未知）⇒ `''` = 不可切。
 * @param {object} chain state.chains[] 行
 * @returns {'done'|'abandoned'|'needs_you'|''}
 */
export function terminalStatusOfChain(chain) {
  try {
    if (!isObject(chain)) return ''
    const raw = textOf(chain.status).trim().toLowerCase()
    if (raw === 'done' || raw === 'abandoned') return raw
    const normalized = fromChainStatus(chain)
    if (normalized === 'done' || normalized === 'abandoned') return normalized
    if (normalized !== 'needs_you') return ''
    const reason = deriveChainNeedsYouReason(chain)
    return TERMINAL_EQUIVALENT_NEEDS_YOU_REASONS.includes(reason) ? UNIFIED_STATUS.NEEDS_YOU : ''
  } catch {
    return '' // fail-closed：判定不出 ⇒ 不可切
  }
}

/** 合法链号形态（只接受裸 id；防路径注入）。 */
const CUT_FACTS_CHAIN_ID_RE = /^C-\d{8}-\d{1,4}$/u
/** 合法工单号形态（早期版本 R2-2 票号层：只接受裸 id）。 */
const CUT_FACTS_TICKET_ID_RE = /^T-\d{8}-\d{1,4}$/u
/** 默认归档目录名（与 archive-store 默认同源；A1 单根整合后 = `.superagent/artifacts/archive-docs`）。 */
const CUT_FACTS_DEFAULT_ARCHIVE_DIR = DEFAULT_ARCHIVE_DIR

/**
 * 早期版本b R2：从 state 构建 **只读**切段事实快照：
 * `{chainFacts: {chainId: {status, archived}}, archiveDir}`。
 *
 * - 只收**终态/终态等价**链（`terminalStatusOfChain`；非终态链不入表 ⇒ 引擎侧不可切，fail-closed）；
 * - `archived` = `<workspace>/<archiveDir>/C-<chainId>.md` 存在性（**只读** `exists`，默认 `node:fs.existsSync`；
 * 路径复用 archive-store 的 `archiveFileOf`（可注入），⛔ 不新增写路径、不建目录、不改报告内容）；
 * - 读失败/异常 ⇒ 返回空表（零 provenance 切），绝不抛。
 * @param {object} state 账本文档（只读）
 * @param {string} workspace 工作区绝对路径
 * @param {{archiveDir?:string, exists?:Function, archiveFileOf?:Function}} [deps] 测试可注入
 * @returns {{chainFacts:Object<string,{status:string,archived:boolean}>, archiveDir:string,
 *   pathOwnership:Array<object>, ticketChains:Object<string,string>}}
 */
/**
 * 早期版本 U 环：路径/任务键归属事实（只读纯函数）。
 *
 * 从 state 收集「链 → 精确文件路径 / 任务固定 key」：
 *  - 路径来源：链级/环级 `contextRefsResolved[].absolutePath`（T 环建链时解析的绝对路径）+ 票级
 *    `contextRefsResolved[].absolutePath` + 各层 `contextRefs` 原始声明（含相对路径原文）；
 * 工作区内绝对路径同时加入**工作区相对形式**（forward-slash，兼容 read/grep 用相对路径）；
 *  - 任务 key 来源：该链名下票号（`T-YYYYMMDD-N`）与 `<票号>.md` 文件名形式；
 *  - 归属只做**精确匹配**（路径全等 / key 整 token），⛔ 不做目录前缀模糊匹配；同路径/同 key 命中多链 ⇒
 * 由 provenance 层按歧义 fail-closed（无归属）。
 * @param {object} state 账本文档（只读）
 * @param {string} [workspace] 工作区绝对路径（可缺省 ⇒ 不生成相对形式）
 * @returns {Array<{chainId:string, paths:string[], keys:string[]}>}
 */
export function contextOwnershipFromState(state, workspace) {
  try {
    const ws = textOf(workspace).trim()
    const byChain = new Map()
    const rowOf = (chainId) => {
      const id = textOf(chainId).trim()
      if (CUT_FACTS_CHAIN_ID_RE.test(id) !== true) return null
      let row = byChain.get(id)
      if (row === undefined) {
        row = { chainId: id, paths: [], keys: [] }
        byChain.set(id, row)
      }
      return row
    }
    const pushUniq = (list, value) => {
      const text = textOf(value).trim()
      if (text === '' || list.includes(text)) return
      list.push(text)
    }
    const addPath = (row, value) => {
      if (row === null) return
      const text = textOf(value).trim()
      if (text === '') return
      pushUniq(row.paths, text)
      if (ws !== '' && isAbsolute(text)) {
        try {
          const rel = relative(ws, text)
          if (rel !== '' && rel.startsWith('..') !== true && isAbsolute(rel) !== true) pushUniq(row.paths, rel.replace(/\\/gu, '/'))
        } catch { /* 相对化失败 ⇒ 只用绝对路径 */ }
      }
    }
    const addRefs = (row, refs) => {
      for (const ref of Array.isArray(refs) ? refs : []) {
        if (typeof ref !== 'string') continue
        addPath(row, ref)
      }
    }
    const addResolved = (row, entries) => {
      for (const entry of Array.isArray(entries) ? entries : []) {
        if (!isObject(entry)) continue
        addPath(row, entry.absolutePath)
        addPath(row, entry.path)
        addPath(row, entry.ref)
      }
    }
    const chains = isObject(state) && isObject(state.chains) ? state.chains : {}
    for (const chain of Object.values(chains)) {
      if (!isObject(chain)) continue
      const row = rowOf(chain.id)
      if (row === null) continue
      addRefs(row, chain.contextRefs)
      addResolved(row, chain.contextRefsResolved)
      for (const task of Array.isArray(chain.tasks) ? chain.tasks : []) {
        if (!isObject(task)) continue
        addRefs(row, task.contextRefs)
        addResolved(row, task.contextRefsResolved)
      }
    }
    const tickets = isObject(state) && isObject(state.tickets) ? state.tickets : {}
    for (const ticket of Object.values(tickets)) {
      if (!isObject(ticket)) continue
      const row = rowOf(ticket.chainId)
      if (row === null) continue
      const ticketId = textOf(ticket.id).trim()
      if (/^T-\d{8}-\d{1,4}$/u.test(ticketId)) {
        pushUniq(row.keys, ticketId)
        pushUniq(row.keys, `${ticketId}.md`)
      }
      addRefs(row, ticket.contextRefs)
      addResolved(row, ticket.contextRefsResolved)
    }
    return [...byChain.values()].filter((row) => row.paths.length > 0 || row.keys.length > 0)
  } catch {
    return []
  }
}

/**
 * 早期版本 R2-2：**票号 → 链**唯一映射（`state.tickets` 单一只读快照）。
 *
 * 只收「票号合法 + 链号合法」的行；同票号映射到**不同链**（异常/脏数据）⇒ 该票号从表里剔除
 * （歧义 fail-closed，⛔ 不猜）。缺 `chainId`/非法的票号不入表。永不抛。
 * @param {object} state 账本文档（只读）
 * @returns {Object<string,string>} `{ [ticketId]: chainId }`
 */
export function ticketChainsFromState(state) {
  const out = {}
  const conflicted = new Set()
  try {
    const tickets = isObject(state) && isObject(state.tickets) ? state.tickets : {}
    for (const [key, value] of Object.entries(tickets)) {
      if (!isObject(value)) continue
      const valueId = textOf(value.id).trim()
      const ticketId = CUT_FACTS_TICKET_ID_RE.test(valueId) ? valueId
        : (CUT_FACTS_TICKET_ID_RE.test(textOf(key).trim()) ? textOf(key).trim() : '')
      if (ticketId === '') continue
      const chainId = textOf(value.chainId).trim()
      if (CUT_FACTS_CHAIN_ID_RE.test(chainId) !== true) continue
      if (conflicted.has(ticketId)) continue
      if (Object.prototype.hasOwnProperty.call(out, ticketId) && out[ticketId] !== chainId) {
        delete out[ticketId]
        conflicted.add(ticketId)
        continue
      }
      out[ticketId] = chainId
    }
  } catch {
    return {} // fail-closed：读不到 ⇒ 空映射（票号层不生效）
  }
  return out
}

export function chainCutFactsFromState(state, workspace, deps = {}) {
  const d = isObject(deps) ? deps : {}
  const ws = textOf(workspace)
  // A1 单根整合：归一/隐藏目录白名单单源 = workspace-root#normalizeArchiveDirName（旧本地副本删除）。
  const archiveDir = normalizeArchiveDirName(d.archiveDir) || CUT_FACTS_DEFAULT_ARCHIVE_DIR
  const exists = typeof d.exists === 'function' ? d.exists : existsSync
  const fileOf = typeof d.archiveFileOf === 'function'
    ? d.archiveFileOf
    : (workspacePath, id) => join(workspacePath, archiveDir, `${id}.md`)
  const chainFacts = {}
  try {
    const chains = isObject(state) && isObject(state.chains) ? state.chains : {}
    for (const row of Object.values(chains)) {
      if (!isObject(row)) continue
      const chainId = textOf(row.id).trim()
      if (CUT_FACTS_CHAIN_ID_RE.test(chainId) !== true) continue
      const status = terminalStatusOfChain(row)
      if (status === '') continue
      let archived = false
      try {
        archived = ws !== '' && exists(fileOf(ws, chainId, { archiveDir })) === true
      } catch {
        archived = false // 归档存在性读失败 ⇒ 不可切（fail-closed）
      }
      chainFacts[chainId] = { status, archived }
    }
  } catch {
    /* fail-closed：读不到 ⇒ 空事实表（零 provenance 切） */
  }
  // 早期版本 U 环 ⑨f：路径/任务键归属事实（同一次 state 只读快照派生；读不到 ⇒ []）。
  const pathOwnership = contextOwnershipFromState(state, workspace)
  // 早期版本 R2-2：票号→链唯一映射（同一次 state 快照；供 cut 侧票号层）。
  const ticketChains = ticketChainsFromState(state)
  return { chainFacts, archiveDir, pathOwnership, ticketChains }
}

/**
 * G-P1-6：provider 异步 wiring 窗口的**代次取消守卫**（同步登记、可单测）。
 *
 * P4 provider 的异步 wiring 完成前若被卸载（热关），守卫标记置 true ⇒ 异步体完成后不再
 * 写 `state.compressionEngine`/不再挂 wiring（C1 已删除旧包装 `apply()`，本守卫由 provider 复用）。
 *
 * ctx.effect 不可用 ⇒ 永不取消（provider 仍有逐调用 fail-closed 兜底；单测场景无宿主）。
 *
 * @param {object} ctx cordis ctx
 * @returns {{isDisposed:Function, dispose:Function}} `dispose()` = 手工取消（等价 fiber 卸载；幂等）
 */
export function installAttachGenerationGuard(ctx) {
  const state = { disposed: false }
  let off
  try {
    if (typeof ctx?.effect === 'function') {
      off = ctx.effect(() => () => { state.disposed = true })
    }
  } catch { /* effect 不可用：不取消 */ }
  return {
    isDisposed: () => state.disposed === true,
    dispose: () => {
      if (state.disposed === true) return { ok: true, alreadyDisposed: true }
      state.disposed = true
      try { if (typeof off === 'function') off() } catch { /* fail-soft */ }
      return { ok: true, alreadyDisposed: false }
    },
  }
}

/** 诊断日志文件名（仅在 `DSH_SUPERAGENT_DIAG_DIR` 指向目录时使用）。 */
const DIAG_LOG_NAME = 'm5-compaction.log'
/** 诊断日志目录环境变量：未设置/为空 ⇒ 默认不写日志。 */
const DIAG_DIR_ENV = 'DSH_SUPERAGENT_DIAG_DIR'

/**
 * 解析诊断日志路径（调用时解析，不缓存 env）：仅当 `DSH_SUPERAGENT_DIAG_DIR` 指向目录时有值；
 * 否则 `null`（默认不写日志，不落本机绝对路径、也不落 os.tmpdir）。
 * @returns {string|null}
 */
function diagLogPath() {
  const dir = typeof process.env[DIAG_DIR_ENV] === 'string' ? process.env[DIAG_DIR_ENV].trim() : ''
  return dir === '' ? null : join(dir, DIAG_LOG_NAME)
}

/**
 * 生产诊断日志写点（导出供 P4 provider 复用同一 `m5-compaction.log`；装后排查可设
 * `DSH_SUPERAGENT_DIAG_DIR` 指向目录开启，测试可注入 `trace` 替身）。默认不写日志。
 * @param {string} line 单行日志（调用方拼时间戳前缀）
 */
export function traceTo(line) {
  const path = diagLogPath()
  if (path === null) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch { /* diagnostics only */ }
}

