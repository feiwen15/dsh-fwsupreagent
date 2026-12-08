/**
 * 自动收尾/轮换归档的「软归档」叶子模块（L2 · 归档口径修正）。
 *
 * 背景（宿主事实，见 `_tmp/lifecycle/review.md` §2.4/§4）：
 * - 不带 `stopActivity` 的 `workspaceRegistry.archiveSession(id)` 在会话仍有活动
 *   （turn / subagent / job / schedule）时会被宿主**拒绝**并抛
 *   `WorkspaceActiveSessionError`（零写入、不隐藏、不 kill）。
 * - `archiveSession(id, { stopActivity: true })` 会先写归档（从分组面隐藏）再并行
 *   `workspace/session-stop` 显式停掉在飞 work（含 kill 会话名下后台 job）——这是插件
 *   自动收尾路径此前「提前杀在飞工作」的第二条 kill 路径。
 *
 * 本模块口径：自动收尾/轮换归档**非活动优先**
 * - 首次一律 `{ stopActivity: false }`；
 * - 成功（宿主 resolve，含 falsy 返回值 / 已归档 no-op）⇒ `archived: true`；
 * - 拒绝且是活动错误 ⇒ `{ ok: true, archived: false, active: true, deferred: true,
 *   code: 'active-deferred' }`（**不抛、不回退强归档**）+ 有界延后重试；
 * - 其它异常 ⇒ `{ ok: false, archived: false, code }`（只 trace，不重试、不 kill）；
 * - 延后重试耗尽 ⇒ 仅 trace 放弃（⛔ 不 kill、⛔ 不新增事件 kind）。
 *
 * 约束：零 `@deepseek-ai/*` import（插件 host 模块按工作区真实路径加载，宿主包不可解析）；
 * 宿主错误按 `name`/`code` 字符串判定；IO / timer / now 全部可注入（单测用 fake timer）。
 *
 * @module host/archive-soft
 */

/** 宿主「会话仍有活动」错误名（宿主 `dsh-workspace` 抛出的 Error.name；插件不 import 宿主包）。 */
export const ACTIVE_SESSION_ERROR_NAME = 'WorkspaceActiveSessionError'

/**
 * 是否「会话仍有活动」错误：`name` 为主、`code` 仅容错；普通 Error / null 不误判。
 * @param {unknown} error
 * @returns {boolean}
 */
export function isActiveSessionErrorOf(error) {
  if (error === null || error === undefined || (typeof error !== 'object' && typeof error !== 'function')) return false
  try {
    if (error.name === ACTIVE_SESSION_ERROR_NAME) return true
    return error.code === ACTIVE_SESSION_ERROR_NAME
  } catch {
    return false
  }
}

/**
 * 活动族提取（`error.activity[].kind`，去重、≤8；结构异常 ⇒ `[]`）。
 * @param {unknown} error
 * @returns {string[]}
 */
export function activeKindsOf(error) {
  const kinds = []
  try {
    if (error === null || error === undefined || typeof error !== 'object') return kinds
    const activity = Array.isArray(error.activity) ? error.activity : []
    for (const item of activity) {
      const kind = item !== null && typeof item === 'object' && typeof item.kind === 'string' ? item.kind.trim() : ''
      if (kind !== '' && !kinds.includes(kind)) kinds.push(kind)
      if (kinds.length >= 8) break
    }
  } catch { /* fail-soft */ }
  return kinds
}

/**
 * 有界延后重试延迟（单一来源；4 档，累计 ≈6.3min）。
 * 形态照既有 `MANAGER_RETRY_DELAYS_MS`（`host/manager-rotation.js`）先例，⛔ 不引第二套抽象。
 */
export const ARCHIVE_SOFT_RETRY_DELAYS_MS = Object.freeze([5000, 15000, 60000, 300000])

/**
 * 创建软归档器（单例/可多实例；永不抛）。
 *
 * @param {object} [deps]
 * @param {(sessionId:string, options:object)=>Promise<unknown>} deps.archive 真实归档底层
 *   （生产=`registry.archiveSession`；测试注入 fake）
 * @param {(line:string)=>void} [deps.trace] trace 出口（缺省 no-op）
 * @param {number[]} [deps.delaysMs] 延后重试档位（缺省 `ARCHIVE_SOFT_RETRY_DELAYS_MS`；测试可注入缩短值）
 * @param {()=>string} [deps.now] 时间（保留给审计扩展；缺省 ISO）
 * @param {Function} [deps.setTimeout] timer 注入（缺省全局 setTimeout；测试 fake timer）
 * @param {Function} [deps.clearTimeout] timer 注入（缺省全局 clearTimeout）
 * @returns {{archive:Function, pending:Function, cancel:Function, cancelAll:Function, closedOf:Function}}
 */
export function createSoftArchiver(deps = {}) {
  const d = deps !== null && typeof deps === 'object' ? deps : {}
  const archiveFn = typeof d.archive === 'function'
    ? d.archive
    : async () => {
        const error = new Error('workspaceRegistry.archiveSession unavailable')
        error.code = 'archive-unavailable'
        throw error
      }
  const traceFn = typeof d.trace === 'function' ? d.trace : () => {}
  const nowFn = typeof d.now === 'function' ? d.now : () => new Date().toISOString()
  const setTimeoutFn = typeof d.setTimeout === 'function' ? d.setTimeout : setTimeout
  const clearTimeoutFn = typeof d.clearTimeout === 'function' ? d.clearTimeout : clearTimeout

  /** sessionId → { timer, attempt, activityKinds }（进行中的延后重试）。 */
  const pendingTimers = new Map()
  /** 关闭标记：cancelAll 后不再接受新调度（timer 全清）。 */
  let closed = false

  /** 有效延迟档位（非法值过滤；测试注入 0ms 也可）。 */
  const delaysOf = () => {
    const configured = Array.isArray(d.delaysMs) && d.delaysMs.length > 0 ? d.delaysMs : ARCHIVE_SOFT_RETRY_DELAYS_MS
    return configured.filter((value) => typeof value === 'number' && Number.isFinite(value) && value >= 0)
  }

  /** 单次归档尝试（永不抛）：成功 / active / 其它失败三态归一。 */
  async function attemptArchiveOf(sessionId) {
    try {
      // 软归档首次/重试同一口径：⛔ 任何一轮都不得出现 stopActivity:true。
      await archiveFn(sessionId, { stopActivity: false })
      // 宿主 resolve 即视为成功（已归档 no-op / 返回 falsy / 返回对象均不改变语义）。
      return { archived: true, active: false, code: '', activityKinds: [] }
    } catch (error) {
      if (isActiveSessionErrorOf(error)) {
        return { archived: false, active: true, code: 'active-deferred', activityKinds: activeKindsOf(error) }
      }
      let code = 'archive-failed'
      try {
        if (error !== null && typeof error === 'object' && typeof error.code === 'string' && error.code !== '') code = error.code
      } catch { /* fail-soft */ }
      return { archived: false, active: false, code, activityKinds: [] }
    }
  }

  /** trace 兜底（trace 注入异常不打断归档主流程）。 */
  const traceSafe = (line) => {
    try { traceFn(line) } catch { /* fail-soft */ }
  }

  /**
   * 调度第 index 档延后重试（index 为 delays 下标；耗尽 ⇒ 清队列 + trace exhausted）。
   * @param {string} sessionId
   * @param {number} index
   * @param {string[]} [lastKinds]
   */
  function scheduleRetryOf(sessionId, index, lastKinds = []) {
    if (closed === true) return
    const delays = delaysOf()
    if (index >= delays.length) {
      pendingTimers.delete(sessionId)
      traceSafe(`archive soft retry exhausted: ${sessionId} attempts=${index} kinds=${lastKinds.join(',') || '-'}`)
      return
    }
    const attempt = index + 1
    const delay = delays[index]
    let timer
    try {
      timer = setTimeoutFn(() => {
        void (async () => {
          const current = pendingTimers.get(sessionId)
          // 已被 cancel/cancelAll/新调度替换 ⇒ 本次 timer 作废。
          if (!current || current.attempt !== attempt) return
          current.timer = null
          if (closed === true) { pendingTimers.delete(sessionId); return }
          const outcome = await attemptArchiveOf(sessionId)
          if (outcome.archived === true) {
            pendingTimers.delete(sessionId)
            traceSafe(`archive soft retry ok: ${sessionId} attempt=${attempt} at=${nowFn()}`)
            return
          }
          if (outcome.active !== true) {
            pendingTimers.delete(sessionId)
            traceSafe(`archive soft retry failed: ${sessionId} attempt=${attempt} code=${outcome.code}`)
            return
          }
          if (index + 1 >= delays.length) {
            pendingTimers.delete(sessionId)
            traceSafe(`archive soft retry exhausted: ${sessionId} attempts=${attempt} kinds=${outcome.activityKinds.join(',') || '-'}`)
            return
          }
          scheduleRetryOf(sessionId, index + 1, outcome.activityKinds)
        })().catch(() => { /* fail-soft：重试链永不抛 */ })
      }, delay)
      if (timer !== null && typeof timer === 'object' && typeof timer.unref === 'function') timer.unref()
    } catch (error) {
      pendingTimers.delete(sessionId)
      traceSafe(`archive soft retry schedule failed: ${sessionId}: ${String(error).slice(0, 160)}`)
      return
    }
    pendingTimers.set(sessionId, { timer, attempt, activityKinds: lastKinds })
  }

  /** 清单个 session 的延后重试（幂等；返回清掉的 timer 数；永不抛）。 */
  function cancel(sessionId) {
    const id = typeof sessionId === 'string' ? sessionId.trim() : ''
    if (id === '') return 0
    const entry = pendingTimers.get(id)
    if (entry === undefined) return 0
    pendingTimers.delete(id)
    let cleared = 0
    try {
      if (entry.timer !== null && entry.timer !== undefined) { clearTimeoutFn(entry.timer); cleared = 1 }
    } catch { /* best-effort */ }
    return cleared
  }

  /** 取消全部延后重试并关闭调度（插件卸载清理；幂等；永不抛）。 */
  function cancelAll() {
    closed = true
    let cleared = 0
    for (const [id, entry] of [...pendingTimers.entries()]) {
      pendingTimers.delete(id)
      try {
        if (entry.timer !== null && entry.timer !== undefined) { clearTimeoutFn(entry.timer); cleared += 1 }
      } catch { /* best-effort */ }
    }
    return cleared
  }

  /**
   * 软归档一个会话（**永不抛**）。
   * @param {string} sessionId
   * @param {{reason?:string}} [options]
   * @returns {Promise<{ok:boolean, archived:boolean, deferred?:boolean, active?:boolean,
   *   code?:string, activityKinds?:string[], deduped?:boolean}>}
   */
  async function archive(sessionId, options = {}) {
    try {
      const id = typeof sessionId === 'string' ? sessionId.trim() : ''
      if (id === '') return { ok: false, archived: false, code: 'bad-session' }
      const reason = options !== null && typeof options === 'object' && typeof options.reason === 'string' && options.reason !== ''
        ? options.reason
        : 'archive-soft'
      const outcome = await attemptArchiveOf(id)
      if (outcome.archived === true) {
        // 已有延后重试（旧 deferred）⇒ 本次成功即清掉，避免多余重试。
        cancel(id)
        traceSafe(`archive soft ${reason}: archived ${id}`)
        return { ok: true, archived: true, deferred: false }
      }
      if (outcome.active === true) {
        const deduped = pendingTimers.has(id)
        if (deduped !== true && closed !== true) scheduleRetryOf(id, 0, outcome.activityKinds)
        traceSafe(`archive soft ${reason}: deferred(active) ${id} code=active-deferred kinds=${outcome.activityKinds.join(',') || '-'}${deduped === true ? ' deduped' : ''}${closed === true ? ' closed' : ''}`)
        return {
          ok: true,
          archived: false,
          active: true,
          deferred: true,
          code: 'active-deferred',
          activityKinds: outcome.activityKinds,
          ...(deduped === true ? { deduped: true } : {}),
        }
      }
      traceSafe(`archive soft ${reason}: failed ${id} code=${outcome.code}`)
      return { ok: false, archived: false, active: false, code: outcome.code }
    } catch (error) {
      // 理论上到不了这里（attempt/trace 均已兜底）；保留永不抛契约。
      return { ok: false, archived: false, code: 'archive-soft-internal', detail: String(error).slice(0, 160) }
    }
  }

  return {
    archive,
    /** 进行中延后重试的 sessionId（去重可见；测试/诊断用）。 */
    pending: () => [...pendingTimers.keys()],
    cancel,
    cancelAll,
    closedOf: () => closed,
  }
}
