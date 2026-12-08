import { numOf as toNumber, textOf } from './status-normalize.js'
/**
 * manager-stall.js — 早期版本 / 0.6.35 Ring2 B6
 * 「还有watchdog之前出现总管后台作业被杀停工时静默了，处理一下，静默停工不可接受，至少应该激活lead看怎么处理。」
 *
 * 目标：**总管静默停工绝不静默**——链 running + 总管名下后台 job 被 teardown/消失 +
 * 总管会话 X 分钟无活动/无回执 ⇒ escalation **L2 立即注入 lead**（事件 `job/teardown` +
 * `stall/manager-silent`）；lead 超时未处置 ⇒ **L3 用户**（复用 escalation.js 分层，不改状态机）。
 *
 * DSH 宿主只读信号（**已核实源码**，早期）：
 *  - `ctx.get('jobs')` = `@deepseek-ai/dsh-jobs` 的 `JobRegistry`（实现 `@deepseek-ai/dsh-jobs-local`，
 * 进程内注册表；由 `@deepseek-ai/dsh-tool-jobs` 依赖构成，本会话工具面存在 job_list/job_output/job_kill
 * 即证明该服务已加载）。`jobs.events.subscribe({ owners: 'all' }, listener)` 可收到：
 *    `registered` / `progress` / `stopping` / `settled` / `removed` / `output`；
 *  - `settled` 事件带 `cause: 'producer' | 'kill' | 'teardown'`：**teardown = owner（总管会话 agent）或
 * 服务被销毁时 job 被取消**——正是用户说的「总管后台作业被杀」；`job` 投影含 `id/kind/label/owner/
 *    status/detail/startedAt/finishedAt`（source: dsh-jobs/src/types.ts、view.ts；jobs-local/src/index.ts）。
 *  - `jobs.list(ownerSessionId)`：返「owner-owned + unowned」job 投影（jobs-local `list(caller)`）——
 * 用于「**job 消失**」兜底：上轮列表可见的 live job 本轮不在列表且无 settled 说明 ⇒ 记 vanished
 *    （【推断】；不编造具体死因）。
 *  - 会话活动：index.js 进程内 `sessionActivityMs`（ctx `session/event` 每次提交即更新）+ projcache mtime；
 *    escalation gatherFacts 已用 `bestActivityMsOf`（同源）。
 *  - jobs API 不可得（旧宿主/服务未加载）⇒ **不编造**：仅「总管会话已丢失(lost) + 链 running」这一强信号
 * 组合按【推断】报警（evidence 标 `jobsApi:'unavailable', inferred:true`）；其它情况不升级（宁缺勿噪）。
 *
 * 约束：零 `@deepseek-ai/*` import；纯函数/进程内状态跟踪（不做 IO）；永不抛。
 */

/** 总管会话「无活动」默认阈值（X 分钟；可被调用方覆盖）。 */
export const MANAGER_SILENT_MS = 10 * 60 * 1000
/**
 * teardown/消失证据的新鲜度窗口（默认 24h）：超窗证据不再触发静默停工（避免把很久以前的 job 死亡
 * 与当前无关的静默强行关联；真卡死另有 running-timeout/自检口径）。
 */
const MANAGER_STALL_TEARDOWN_WINDOW_MS = 24 * 60 * 60 * 1000
/** `job/teardown` 审计事件 kind（B6）。 */
export const JOB_TEARDOWN_EVENT = 'job/teardown'
/** `stall/manager-silent` 升级事件 kind（B6；复用 escalation 三落点）。 */
export const MANAGER_SILENT_EVENT = 'stall/manager-silent'
/** 进程内 job 记录上限（防膨胀；LRU 丢最旧）。 */
const MANAGER_JOB_TRACK_LIMIT = 500
/** 视为终态的 job 状态（单一来源；worker settle 的未完成 job 计数同表）。 */
export const TERMINAL_JOB_STATUSES = Object.freeze(['completed', 'killed', 'failed'])

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isTerminalJobStatus = (status) => TERMINAL_JOB_STATUSES.includes(textOf(status))

/**
 * 进程内 job 生命周期跟踪器（B6）。
 *
 * 数据面（全部只读自 jobs 事件/list，不写宿主、不读会话正文）：
 *  - `jobs: Map<jobId, record>`：单 job 最新投影快照（id/owner/kind/label/status/detail/startedAt）；
 *  - `teardownByOwner: Map<ownerSessionId, teardownFact>`：最近一次**异常消失证据**（teardown/vanished）；
 *  - `seenLiveByOwner: Map<ownerSessionId, Set<jobId>>`：上一轮 `jobs.list` 见到的 live job；
 *  - `announced: Set<string>`：已发过 `job/teardown` 审计事件的 key（幂等，防重复注入）。
 *
 * @param {{now?:()=>number, limit?:number}} [options]
 * @returns {object} `{noteJobEvent, noteJobsList, teardownOf, markAnnounced, wasAnnounced, snapshot, reset}`
 */
export function createManagerJobTracker(options = {}) {
  const opts = isObject(options) ? options : {}
  const clock = typeof opts.now === 'function' ? opts.now : () => Date.now()
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : MANAGER_JOB_TRACK_LIMIT
  const jobs = new Map()
  const teardownByOwner = new Map()
  const seenLiveByOwner = new Map()
  const announced = new Set()

  const trim = () => {
    while (jobs.size > limit) {
      const oldest = jobs.keys().next().value
      if (oldest === undefined) break
      jobs.delete(oldest)
    }
    while (announced.size > limit * 2) {
      const oldest = announced.values().next().value
      if (oldest === undefined) break
      announced.delete(oldest)
    }
  }

  /** 记一条 teardown 证据（cause: 'teardown' | 'vanished'；同 owner 只留最近一条，新 job 覆盖旧 job）。 */
  const rememberTeardown = (ownerSessionId, fact) => {
    const owner = textOf(ownerSessionId)
    if (owner === '') return
    const previous = teardownByOwner.get(owner)
    if (isObject(previous) && previous.jobId === fact.jobId) return
    teardownByOwner.set(owner, fact)
  }

  /**
   * 消费一条 `jobs.events` 事件（调用方：index.js 的 jobs.events.subscribe）。
   * @param {object} event JobEvent
   * @returns {boolean} 是否产生了新的「异常消失证据」（供调用方 trace/落账）
   */
  function noteJobEvent(event) {
    try {
      if (!isObject(event)) return false
      const type = textOf(event.type)
      const view = isObject(event.job) ? event.job : undefined
      if (view === undefined) return false
      const jobId = textOf(view.id)
      if (jobId === '') return false
      const owner = textOf(view.owner)
      const previousRecord = jobs.get(jobId)
      const record = {
        id: jobId,
        owner,
        kind: textOf(view.kind),
        label: textOf(view.label),
        status: textOf(view.status),
        detail: textOf(view.detail),
        startedAt: toNumber(view.startedAt),
        finishedAt: toNumber(view.finishedAt),
        at: clock(),
        lastEvent: type,
      }
      jobs.set(jobId, record)
      trim()
      if (type === 'settled' && textOf(event.cause) === 'teardown' && owner !== '') {
        rememberTeardown(owner, { jobId, owner, atMs: record.finishedAt ?? record.at, cause: 'teardown', kind: record.kind, label: record.label, detail: record.detail, inferred: false })
        return true
      }
      if (type === 'removed') {
        // 无 settled 终态记录的 removed ⇒ owner/service 销毁/显式移除后的「消失」（【推断】）。
        const statusBefore = previousRecord !== undefined ? textOf(previousRecord.status) : ''
        if (owner !== '' && statusBefore !== '' && !isTerminalJobStatus(statusBefore)) {
          rememberTeardown(owner, { jobId, owner, atMs: record.at, cause: 'vanished', kind: record.kind, label: record.label, detail: '', inferred: true })
          return true
        }
      }
      return false
    } catch {
      return false
    }
  }

  /**
   * 每轮 watchdog 扫描补充 `jobs.list(ownerSessionId)` 结果（「job 消失」兜底）。
   * 只有**上轮 live、本轮消失、且无终态记录**才记 vanished（避免把正常结束/前台收集误报）。
   *
   * @param {string} ownerSessionId
   * @param {object[]} views jobs.list(ownerSessionId) 的投影数组
   * @returns {object|undefined} 本轮新发现的 vanished 证据
   */
  function noteJobsList(ownerSessionId, views) {
    try {
      const owner = textOf(ownerSessionId)
      if (owner === '') return undefined
      const previous = seenLiveByOwner.get(owner) ?? new Set()
      const live = new Set()
      for (const view of Array.isArray(views) ? views : []) {
        if (!isObject(view)) continue
        if (textOf(view.owner) !== owner) continue
        const jobId = textOf(view.id)
        if (jobId === '') continue
        const status = textOf(view.status)
        const record = {
          id: jobId,
          owner,
          kind: textOf(view.kind),
          label: textOf(view.label),
          status,
          detail: textOf(view.detail),
          startedAt: toNumber(view.startedAt),
          finishedAt: toNumber(view.finishedAt),
          at: clock(),
          lastEvent: 'list',
        }
        jobs.set(jobId, record)
        if (!isTerminalJobStatus(status)) live.add(jobId)
      }
      trim()
      seenLiveByOwner.set(owner, live)
      for (const jobId of previous) {
        if (live.has(jobId)) continue
        const record = jobs.get(jobId)
        if (record !== undefined && isTerminalJobStatus(record.status)) continue
        const existing = teardownByOwner.get(owner)
        if (isObject(existing) && existing.jobId === jobId) continue
        const fact = {
          jobId,
          owner,
          atMs: clock(),
          cause: 'vanished',
          kind: record?.kind ?? '',
          label: record?.label ?? '',
          detail: '',
          inferred: true,
        }
        rememberTeardown(owner, fact)
        return fact
      }
      return undefined
    } catch {
      return undefined
    }
  }

  /** 该 owner 最近一条异常消失证据（teardown/vanished）；无 ⇒ undefined。 */
  function teardownOf(ownerSessionId) {
    try {
      const fact = teardownByOwner.get(textOf(ownerSessionId))
      return isObject(fact) ? { ...fact } : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 早期版本 / F9-D R1：
   * 该 owner（worker/总管会话）名下**未完成**后台 job 行（非终态；只读快照）。
   * 消费点＝worker settle 的 job-teardown 签名（`host/worker-lifecycle.js#createWorkerSettleNoReportGuard`）：
   * settle 时仍有未完成 job ⇒ 文案/审计标注「后台 job 可能被宿主 teardown」（⛔ 只标风险）。
   * 数据面只有本进程见过的 jobs 事件（`jobs.events.subscribe({owners:'all'})`）；⛔ 不新增 timer/订阅。
   *
   * @param {string} ownerSessionId
   * @returns {object[]} 记录行副本（`{id,owner,kind,label,status,detail,startedAt,finishedAt,at,lastEvent}`）
   */
  function unfinishedJobsOf(ownerSessionId) {
    try {
      const owner = textOf(ownerSessionId)
      if (owner === '') return []
      const out = []
      for (const record of jobs.values()) {
        if (record.owner !== owner) continue
        if (isTerminalJobStatus(record.status)) continue
        out.push({ ...record })
      }
      return out
    } catch {
      return []
    }
  }

  /** 标记 `job/teardown` 审计事件已发（幂等去重；key = owner|jobId）。 */
  function markAnnounced(ownerSessionId, jobId) {
    const key = `${textOf(ownerSessionId)}|${textOf(jobId)}`
    if (key === '|') return false
    if (announced.has(key)) return false
    announced.add(key)
    trim()
    return true
  }

  /** 是否已发过该 job 的 `job/teardown` 审计事件。 */
  function wasAnnounced(ownerSessionId, jobId) {
    return announced.has(`${textOf(ownerSessionId)}|${textOf(jobId)}`)
  }

  /** 只读快照（证据/测试用）。 */
  function snapshot() {
    return {
      jobs: [...jobs.values()].map((row) => ({ ...row })),
      teardowns: [...teardownByOwner.entries()].map(([owner, row]) => ({ owner, ...row })),
      seenLive: [...seenLiveByOwner.entries()].map(([owner, ids]) => ({ owner, jobIds: [...ids] })),
      announced: [...announced],
    }
  }

  /** 清空（测试/进程内重置）。 */
  function reset() {
    jobs.clear()
    teardownByOwner.clear()
    seenLiveByOwner.clear()
    announced.clear()
  }

  return { noteJobEvent, noteJobsList, teardownOf, unfinishedJobsOf, markAnnounced, wasAnnounced, snapshot, reset }
}

/**
 * 纯判定：一条「链 running + 总管 job teardown/消失 + 总管会话无活动」的静默停工证据是否成立。
 *
 * 不 fail-open：缺 teardown 证据 ⇒ 不成立（除非总管会话已丢失这一强信号 + jobs API 不可得）；
 * 总管仍活跃/近期有活动 ⇒ 不成立（用户/lead 正在处理，不误报）。
 *
 * @param {object} input
 * @param {boolean} input.chainActive 所属链是否 running（B6 口径：只对 running 链检测）
 * @param {object} [input.teardown] tracker.teardownOf() 结果 `{jobId,cause,atMs,kind,label,detail,inferred}`
 * @param {'alive'|'lost'|'unknown'} [input.managerState] 总管会话存活探测
 * @param {number} [input.managerLastActivityMs] 总管会话最后活动时间（ms）
 * @param {boolean} [input.jobsApiAvailable=true] 宿主 jobs API 是否可得（不可得 ⇒ 只认 lost 强信号）
 * @param {number} [input.nowMs]
 * @param {number} [input.silentMs] 无活动阈值（默认 {@link MANAGER_SILENT_MS}）
 * @returns {{stall:boolean, reason:string, inferred:boolean, silentAgeMs:number|undefined,
 *   jobId?:string, cause?:string}}
 */
export function managerStallVerdict(input = {}) {
  const i = isObject(input) ? input : {}
  const nowMs = toNumber(i.nowMs) ?? Date.now()
  const silentMs = toNumber(i.silentMs) !== undefined && i.silentMs > 0 ? i.silentMs : MANAGER_SILENT_MS
  const managerState = ['alive', 'lost', 'unknown'].includes(textOf(i.managerState)) ? textOf(i.managerState) : 'unknown'
  const lastActivityMs = toNumber(i.managerLastActivityMs)
  const silentAgeMs = lastActivityMs === undefined ? undefined : Math.max(0, nowMs - lastActivityMs)
  const silent = silentAgeMs === undefined ? true : silentAgeMs >= silentMs
  const teardown = isObject(i.teardown) ? i.teardown : undefined
  const jobsApiAvailable = i.jobsApiAvailable !== false
  const base = { stall: false, reason: '', inferred: false, silentAgeMs }
  if (i.chainActive !== true) return { ...base, reason: 'chain-not-active' }
  if (teardown === undefined) {
    // 无 job 证据：仅「总管会话已丢失 + jobs API 不可得」这一强信号组合按【推断】报（不编造死因）。
    if (managerState === 'lost' && jobsApiAvailable !== true) {
      return { ...base, stall: true, reason: 'manager-gone-no-job-signal', inferred: true }
    }
    return { ...base, reason: jobsApiAvailable === true ? 'no-job-teardown' : 'jobs-api-unavailable' }
  }
  // 证据新鲜度（默认 24h）：超窗 teardown 不触发（避免与当前静默强行关联）。
  const teardownWindowMs = toNumber(i.teardownWindowMs) !== undefined && i.teardownWindowMs > 0
    ? i.teardownWindowMs
    : MANAGER_STALL_TEARDOWN_WINDOW_MS
  const teardownAtMs = toNumber(teardown.atMs)
  const teardownAgeMs = teardownAtMs === undefined ? undefined : Math.max(0, nowMs - teardownAtMs)
  if (teardownAgeMs !== undefined && teardownAgeMs > teardownWindowMs) {
    return { ...base, reason: 'teardown-stale', inferred: teardown.inferred === true, jobId: textOf(teardown.jobId) || undefined, cause: textOf(teardown.cause) || undefined }
  }
  const inferred = teardown.inferred === true || jobsApiAvailable !== true
  // 总管仍存活且近期有活动 ⇒ 未静默（lead/用户可能在处理），不报。
  if (managerState !== 'lost' && silent !== true) {
    return { ...base, reason: 'manager-active', inferred, jobId: textOf(teardown.jobId) || undefined, cause: textOf(teardown.cause) || undefined }
  }
  const cause = textOf(teardown.cause) || 'teardown'
  return {
    ...base,
    stall: true,
    reason: cause === 'vanished' ? 'job-vanished-manager-silent' : 'job-teardown-manager-silent',
    inferred,
    jobId: textOf(teardown.jobId) || undefined,
    cause,
  }
}

/**
 * 构造 escalation 事实行（B6 落 L2 用）——纯函数，供 index.js `gatherEscalationFacts` 调用。
 *
 * @param {object} input
 * @param {object} input.chain 链快照（需要 id/title/status/cursor/ticketIds）
 * @param {string} input.managerSessionId
 * @param {string} [input.managerName]
 * @param {string} [input.secretarySessionId] lead/秘书会话（L2 通知对象；空 ⇒ escalation 侧 fail-soft）
 * @param {object} [input.teardown]
 * @param {object} input.verdict {@link managerStallVerdict} 结果
 * @param {string} [input.workspace]
 * @returns {object|undefined}
 */
export function managerStallFactOf(input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const verdict = isObject(i.verdict) ? i.verdict : undefined
    if (verdict === undefined || verdict.stall !== true) return undefined
    const chain = isObject(i.chain) ? i.chain : {}
    const chainId = textOf(chain.id)
    const managerSessionId = textOf(i.managerSessionId)
    if (chainId === '' || managerSessionId === '') return undefined
    const teardown = isObject(i.teardown) ? i.teardown : undefined
    return {
      chainId,
      chainTitle: textOf(chain.title),
      managerSessionId,
      managerName: textOf(i.managerName),
      secretarySessionId: textOf(i.secretarySessionId),
      jobId: textOf(teardown?.jobId) || '',
      jobKind: textOf(teardown?.kind) || '',
      jobLabel: textOf(teardown?.label) || '',
      jobDetail: textOf(teardown?.detail) || '',
      cause: textOf(teardown?.cause) || 'teardown',
      teardownAtMs: toNumber(teardown?.atMs),
      managerLastActivityMs: toNumber(i.managerLastActivityMs),
      silentAgeMs: toNumber(verdict.silentAgeMs),
      silentMs: toNumber(i.silentMs) ?? MANAGER_SILENT_MS,
      inferred: verdict.inferred === true,
      reason: textOf(verdict.reason),
      workspace: textOf(i.workspace) || '',
    }
  } catch {
    return undefined
  }
}

/** 短标题（与 watchdog-runner#shortAlertText / escalation#shortTitleOf 同口径 ≤24 字）。 */
function stallShortTitle(fact) {
  try {
    const i = isObject(fact) ? fact : {}
    const raw = `总管静默停工：${textOf(i.chainId) || '-'}`
    return raw.length > 24 ? `${raw.slice(0, 23)}…` : raw
  } catch {
    return '总管静默停工'
  }
}
