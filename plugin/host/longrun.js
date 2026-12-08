/**
 * longrun.js — 早期版本 / 0.6.35 Ring2 B7
 *
 * 背景（真机，按用户要求——总管是**短生命周期子会话**
 * （per-ticket 轮换 / 链终态归档 ⇒ owner agent 销毁 ⇒ 其名下后台 job 被 teardown，见 B6 证据链），
 * 所以长命令不能跑在总管名下。用户选 **a+b**：
 *  (a) **机制**：总管面 `superagent_longrun_host` 登记长命令 ⇒ 插件注入 **lead/root 会话一行**
 *      （命令 + 落盘指针 + 验收），由 **lead 会话名下 job 执行/存活**（lead 是长期会话，job 不随总管
 * 回合结束/轮换被杀）；登记幂等（同 command+cwd+pointer ⇒ 同 key，不重复注入） + 审计
 *      `longrun/registered` / `longrun/injected`；
 *  (a2) **早期版本 / 0.6.46 环2 B5：总管+秘书/lead 面可用**——同一工具定义也条件
 * 注册到**秘书/lead 面**（`installSessionFace`）。总管面语义不变（登记后由 lead/root 名下 job 执行）；
 *      **lead 面=登记给自身名下 job**（lead 自己就是长期会话，登记后自行用后台 job 执行/保持存活）。
 *  (a3) **早期版本 R2 B1：执行者面条件注册**——同一 name/handler/定义（本模块
 *      `buildLongrunToolDefinition` 单一来源）也接进**执行者会话**（`decorate.js#decorateWorkerSession`，
 *      `core.longrunHost` 可用才装、缺失 fail-soft 不装）：执行者登记 ⇒ 落 `state.longRuns` + 向 lead/root
 * 注入一行 + 审计/幂等（复用同一 `handleLongrunHost`）；⛔ 不自动启动进程。非执行者/非总管/非 lead 面
 *      （普通 delegated/审核）不注册（fail-closed）。
 *      ⛔ 不新增 TOOL_DEFS 定义（本模块自包含定义，`ALL_TOOL_NAMES` 不变）；⛔ 不新建执行器。
 *  (b) **提示词**：总管面明确「不跑长后台命令，长命令交 lead/root」（见 host/prompts.js 链职责段）。
 * ⛔ 不新建重执行器（方案 c 不做）：本模块**只做登记/去重/注入一行/审计**，不启动任何进程、不写会话正文。
 *  (c) **执行回执（长跑可见性 R1）**：`state.longRuns[]` 只增 `execution{state,claimedBy,jobId,startedAt,
 *      finishedAt,lastProofAt}` + 纯函数 `planLongrunTransition`（claim/done/cancel；幂等、不改旧 status）⇒
 *      面板/看板据此把「回合已结束但 longrun job 在跑」纳入既有在跑显示；⛔ 仍不启动任何进程。
 *      （R1-attempt2 审阅 B1）同命令在 execution 终态后可重新登记，重新登记行**派生唯一 id**（`-2`/`-3` 后缀），
 *      transition 按该 id 唯一定位 ⇒ 「登记→claim→done→重新登记→再 claim」闭环不断裂。
 *
 * 边界：零 `@deepseek-ai/*` import；纯函数（规划/文本）+ 注入 IO（宿主角色的 index.js 实现 host hook）。
 */
import { createHash } from 'node:crypto'
import { numOf as toNumber, textOf, toMs } from './status-normalize.js'
// 早期版本 R1-A：巡检告警 kind / 告警行沿用 watchdog 既有登记面
// （`ALERT_KIND` 单点来源；kind 是既有 `state.watchdog.alerts` 行的字段取值 ⇒ 不构成 state/events 格式变更）。
import { ALERT_KIND } from './watchdog.js'
// A4 单根整合：tmp 写点单源 = workspace-root#TMP_DIR（`.superagent/tmp`；本地 leaf、零业务依赖）。
import { TMP_DIR } from './workspace-root.js'

/** 工具名（**三面条件注册**：`installManagerFace`、`installSessionFace` 与执行者面 `decorateWorkerSession` 在 `core.longrunHost` 可用时都装）。 */
export const LONGRUN_TOOL_NAME = 'superagent_longrun_host'
/** 审计事件 kind（稳定字符串，看板/测试断言用）。 */
export const LONGRUN_EVENTS = Object.freeze({
  REGISTERED: 'longrun/registered',
  INJECTED: 'longrun/injected',
})
/**
 * 长跑**执行态**合法集合（`state.longRuns[].execution.state`；只读侧合法值）。
 *
 * 本环只写 `running` / `done` / `cancelled`；`failed` 仅读侧容忍（旧账本/未来写侧）。
 * ⛔ 不改旧 `status`（pending/injected/cancelled）字段语义：`status`=登记/注入相位，
 * `execution`=执行回执相位（调度与显示互不覆盖）。
 */
export const LONGRUN_EXECUTION_STATES = Object.freeze(['running', 'done', 'cancelled', 'failed'])
/** 执行态终态集合：`done/cancelled/failed`（claim 拒绝；完成后允许同命令重新登记）。 */
const LONGRUN_EXECUTION_TERMINAL_STATES = Object.freeze(['done', 'cancelled', 'failed'])
/** `state.longRuns` 保留上限（旧行只移不删会膨胀，保留最近 N 条）。 */
const LONGRUN_STATE_CAP = 50
/** 缺省落盘目录（相对工作区；本批可用 `早期证据目录` 显式传）。 */
const LONGRUN_DEFAULT_POINTER_DIR = `${TMP_DIR}/longruns`
/** 参数长度上限。 */
const LONGRUN_LIMITS = Object.freeze({ command: 2000, purpose: 500, acceptance: 500, pointer: 400 })

/**
 * 早期版本 R1-A：**巡检超时阈值（代码常量 10min；⛔ 新 settings 键）**。
 * - `status='pending'`：从 `at`（登记时刻）起算；
 * - `status='injected'`：从 `injectedAt` 起算（登记结构**无执行/完成态字段** ⇒ 只能说「未收到执行记录」）。
 * `age >= 阈值` ⇒ 经既有告警账本/merge 冷却/注入通道提醒本区 lead。
 */
export const LONGRUN_PENDING_ALERT_TIMEOUT_MS = 10 * 60 * 1000
/** 巡检告警去重 key 前缀（`state.watchdog.alerts` 行 key=`longrun:<id>`；同登记行只一行）。 */
export const LONGRUN_PENDING_ALERT_KEY_PREFIX = 'longrun:'

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** 登记指纹（幂等判据）：command + cwd + outputPointer 的 sha256 前 16 hex。永不抛。 */
function longrunRegistryKeyOf(input = {}) {
  const i = isObject(input) ? input : {}
  const command = textOf(i.command).replace(/\s+/g, ' ')
  const cwd = textOf(i.cwd)
  const pointer = textOf(i.outputPointer)
  try {
    return createHash('sha256').update(`${command}\n${cwd}\n${pointer}`).digest('hex').slice(0, 16)
  } catch {
    return ''
  }
}

/** 缺省落盘指针：`.superagent/tmp/longruns/<LR-id>.log`（稳定、可 grep）。 */
function defaultLongrunPointerOf(id) {
  const value = textOf(id)
  return value === '' ? `${LONGRUN_DEFAULT_POINTER_DIR}/unknown.log` : `${LONGRUN_DEFAULT_POINTER_DIR}/${value}.log`
}

/**
 * 纯规划：登记一条长命令（幂等）。不写 state、不做 IO。
 *
 * @param {object} input
 * @param {object} input.state workspace state（读 `state.longRuns`）
 * @param {string} input.command 要托管的长命令（必填，≤2000）
 * @param {string} [input.cwd] 执行目录（建议绝对路径）
 * @param {string} [input.outputPointer] 落盘指针（建议 `.superagent/tmp/<batch>/longruns/<name>.log`）
 * @param {string} [input.acceptance] 验收口径（lead 执行完怎么判成功）
 * @param {string} [input.purpose] 用途/背景（≤500）
 * @param {string} [input.requestedBy] 登记会话 id（审计）
 * @param {string} [input.requestedName] 登记会话名（审计）
 * @param {number} [input.nowMs]
 * @returns {{ok:boolean, code?:string, changed?:boolean, deduped?:boolean, row?:object, rows?:object[]}}
 *   ok=false：`longrun/invalid-command`（空/超长）；ok=true：`changed=true` 新建，或 `deduped=true` 命中同指纹旧行。
 *   新建行 `id` 在账本内**唯一**（`LR-<key8>` 已被占用 ⇒ 追加确定性后缀 `-2`/`-3`…；见 B1 修复注释）。
 */
export function planLongrunRegistration(input = {}) {
  const i = isObject(input) ? input : {}
  const command = textOf(i.command)
  if (command === '') return { ok: false, code: 'longrun/invalid-command', message: '`command` is required' }
  if (command.length > LONGRUN_LIMITS.command) {
    return { ok: false, code: 'longrun/invalid-command', message: `\`command\` is too long (max ${LONGRUN_LIMITS.command} characters)` }
  }
  const state = isObject(i.state) ? i.state : {}
  const rows = Array.isArray(state.longRuns) ? state.longRuns.filter(isObject) : []
  const nowMs = toNumber(i.nowMs) ?? Date.now()
  const now = new Date(nowMs).toISOString()
  const cwd = textOf(i.cwd)
  const purpose = textOf(i.purpose).slice(0, LONGRUN_LIMITS.purpose)
  const acceptance = textOf(i.acceptance).slice(0, LONGRUN_LIMITS.acceptance)
  const explicitPointer = textOf(i.outputPointer).slice(0, LONGRUN_LIMITS.pointer)
  // 先算指纹（显式 pointer 参与）；无显式 pointer ⇒ 用「未定指针」指纹，创建后再按 id 生成缺省指针。
  const key = longrunRegistryKeyOf({ command, cwd, outputPointer: explicitPointer })
  if (key === '') return { ok: false, code: 'longrun/internal', message: 'hash unavailable' }
  // 幂等：同指纹且未取消 ⇒ 复用旧行（不重复登记/注入）。
  // 长跑可见性 R1：执行回执已终态（execution.state=done/cancelled/failed）的行**不参与去重**
  // （已完成的长跑允许同命令重新登记；旧行无 execution ⇒ 行为与 0.6.77 逐字一致）。
  const existing = rows.find((row) => {
    if (textOf(row.key) !== key || textOf(row.status) === 'cancelled') return false
    const execution = isObject(row.execution) ? row.execution : null
    if (execution === null) return true
    return !LONGRUN_EXECUTION_TERMINAL_STATES.includes(textOf(execution.state))
  })
  if (existing !== undefined) {
    return { ok: true, changed: false, deduped: true, row: { ...existing }, rows: rows.map((row) => ({ ...row })) }
  }
  // 长跑可见性 R1-attempt2（审阅 B1）：**登记主键 `id` 必须账本内唯一**。
  // 背景：execution 终态行允许同命令重新登记（上面的去重排除）；若重新登记复用 `LR-<key8>` 同 id，
  // `planLongrunTransition` 按 id 定位会命中更早的终态旧行 ⇒ 新行永远无法 claim/done/cancel（闭环断裂）。
  // 规则：基 id 已被账本任何行占用 ⇒ 追加确定性序号后缀 `-2`/`-3`…（旧行只增不改；无序号冲突空间）。
  const baseId = `LR-${key.slice(0, 8)}`
  const usedIds = new Set(rows.map((row) => textOf(row.id)).filter((id) => id !== ''))
  let id = baseId
  for (let suffix = 2; usedIds.has(id); suffix += 1) id = `${baseId}-${suffix}`
  const outputPointer = explicitPointer === '' ? defaultLongrunPointerOf(id) : explicitPointer
  const row = {
    id,
    key,
    command,
    cwd,
    purpose,
    acceptance,
    outputPointer,
    status: 'pending',
    requestedBy: textOf(i.requestedBy),
    requestedName: textOf(i.requestedName),
    at: now,
    injectedAt: null,
    injectedTo: null,
    injectedMode: null,
    injectedOk: null,
  }
  const nextRows = [...rows, row].slice(-LONGRUN_STATE_CAP)
  return { ok: true, changed: true, deduped: false, row: { ...row }, rows: nextRows }
}

/**
 * 纯规划：长跑**执行回执**状态流转（claim/done/cancel；幂等、不写 state、不做 IO、永不抛）。
 *
 * 契约（`state.longRuns[].execution` 只增；⛔ 不改旧 `status` 字段语义、⛔ 不加行）：
 * - `claim`：写 `execution={state:'running',claimedBy,jobId,startedAt,finishedAt:null,lastProofAt}`；
 *   `jobId` 可选（无 jobId 时显示侧须另有落盘新鲜度证据，否则只算"已登记"不判在跑）；
 * - `done` / `cancel`：写 `state:'done'|'cancelled'` + `finishedAt/lastProofAt`，保留 `claimedBy/jobId/startedAt`；
 * - 行 `status='cancelled'` 或 execution 已 cancelled ⇒ claim 返回 `longrun/cancelled`；
 * - 已终态（done/cancelled/failed）的反方向流转 ⇒ `longrun/already-terminal`；
 * - 同方向已终态 / 同 jobId 重复 claim ⇒ `changed:false`（幂等零写）；
 * - id 定位：正常账本 id 唯一（R1-attempt2：同命令重登记派生 `-2` 后缀）；异常重复 id ⇒ 选**最后一条**（最新登记）。
 *
 * @param {object} input
 * @param {object} input.state workspace state（读 `state.longRuns`；⛔ 不回写入参）
 * @param {'claim'|'done'|'cancel'} input.action
 * @param {string} input.id 登记行 id（`LR-*`）
 * @param {string} [input.jobId] claim 时绑定的宿主后台 job id
 * @param {string} [input.claimedBy] 执行方会话 id（claim）
 * @param {number} [input.nowMs]
 * @returns {{ok:boolean, changed?:boolean, row?:object, rows?:object[], code?:string, message?:string}}
 *   ok=false：`longrun/not-found`（id 空/不存在，零写）、`longrun/cancelled`、`longrun/already-terminal`、
 *   `longrun/invalid-action`、`longrun/internal`（异常兜底，不抛）。
 */
export function planLongrunTransition(input = {}) {
  try {
    const i = isObject(input) ? input : {}
    const action = textOf(i.action)
    const id = textOf(i.id)
    const state = isObject(i.state) ? i.state : {}
    const rows = Array.isArray(state.longRuns) ? state.longRuns.filter(isObject) : []
    if (action !== 'claim' && action !== 'done' && action !== 'cancel') {
      return { ok: false, code: 'longrun/invalid-action', message: `unknown action: ${action || '(empty)'}` }
    }
    // 长跑可见性 R1-attempt2（审阅 B1）：`id` 由 `planLongrunRegistration` 保证账本内唯一
    // （重登记生成 `-2`/`-3` 后缀），正常账本按 id 即唯一定位。对**异常账本**中可能存在的重复 id，
    // 显式选**最后一条**（最新登记）行做流转 —— ⛔ 不静默命中更早的旧终态行（那会让新行永远无法 claim/done/cancel）。
    let index = -1
    for (let cursor = rows.length - 1; cursor >= 0; cursor -= 1) {
      if (textOf(rows[cursor].id) === id) { index = cursor; break }
    }
    if (id === '' || index < 0) {
      return { ok: false, code: 'longrun/not-found', message: `long run not found: ${id || '(empty)'}` }
    }
    const row = rows[index]
    const nowMs = toNumber(i.nowMs) ?? Date.now()
    const now = new Date(nowMs).toISOString()
    const existingExecution = isObject(row.execution) ? row.execution : null
    const executionState = existingExecution === null ? '' : textOf(existingExecution.state)
    const rowStatus = textOf(row.status)
    const cancelledAlready = executionState === 'cancelled' || rowStatus === 'cancelled'
    const unchanged = () => ({ ok: true, changed: false, row: { ...row }, rows: rows.map((item) => ({ ...item })) })
    const write = (nextRow) => ({
      ok: true,
      changed: true,
      row: nextRow,
      rows: rows.map((item, idx) => (idx === index ? nextRow : { ...item })),
    })
    if (action === 'claim') {
      if (cancelledAlready) return { ok: false, code: 'longrun/cancelled', message: 'long run is cancelled' }
      if (LONGRUN_EXECUTION_TERMINAL_STATES.includes(executionState)) {
        return { ok: false, code: 'longrun/already-terminal', message: `long run is already ${executionState}` }
      }
      const jobId = textOf(i.jobId)
      const existingJobId = existingExecution === null ? '' : textOf(existingExecution.jobId)
      // 幂等：已 running 且 jobId 同值（都空或相等）⇒ 零写。
      if (executionState === 'running' && existingJobId === jobId) return unchanged()
      const claimedBy = textOf(i.claimedBy)
      const startedAt = existingExecution !== null && textOf(existingExecution.startedAt) !== ''
        ? textOf(existingExecution.startedAt)
        : now
      const nextExecution = {
        ...(existingExecution ?? {}),
        state: 'running',
        // claim 的 claimedBy 缺省时保留既有值（⛔ 不拿空串覆盖已认领方）。
        claimedBy: claimedBy !== '' ? claimedBy : textOf(existingExecution?.claimedBy),
        jobId: jobId !== '' ? jobId : existingJobId,
        startedAt,
        finishedAt: null,
        lastProofAt: now,
      }
      return write({ ...row, execution: nextExecution })
    }
    const isDone = action === 'done'
    // 同方向已终态 ⇒ 幂等零写（done 的 done / cancel 的 cancelled）。
    if (isDone ? (executionState === 'done' && rowStatus !== 'cancelled') : cancelledAlready) return unchanged()
    // 反方向终态 ⇒ 语义冲突，结构化拒绝（零写）。
    if (isDone
      ? (cancelledAlready || executionState === 'failed')
      : (executionState === 'done' || executionState === 'failed')) {
      return {
        ok: false,
        code: 'longrun/already-terminal',
        message: `long run is already ${cancelledAlready ? 'cancelled' : executionState}`,
      }
    }
    const nextExecution = {
      ...(existingExecution ?? {}),
      state: isDone ? 'done' : 'cancelled',
      finishedAt: now,
      lastProofAt: now,
    }
    return write({ ...row, execution: nextExecution })
  } catch (error) {
    return { ok: false, code: 'longrun/internal', message: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * 注入指令的公共字段（`buildLongrunInstruction` 与巡检注入行共用；单点格式化，⛔ 两套命令/指针写法）。
 * @param {object} row 登记行
 * @returns {{id:string, command:string, pointer:string, acceptance:string, cwd:string, who:string}}
 */
function longrunInstructionFieldsOf(row) {
  const i = isObject(row) ? row : {}
  const id = textOf(i.id) || 'LR-?'
  return {
    id,
    command: textOf(i.command).replace(/\s+/g, ' '),
    pointer: textOf(i.outputPointer) || defaultLongrunPointerOf(id),
    acceptance: textOf(i.acceptance),
    cwd: textOf(i.cwd),
    who: textOf(i.requestedName) || textOf(i.requestedBy),
  }
}

/** 时长文案（分钟粒度；`11m` / `1h30m`；纯函数、永不抛）。 */
function longrunDurationTextOf(ms) {
  const totalMinutes = Math.max(1, Math.floor((Number.isFinite(ms) && ms > 0 ? ms : 0) / 60000))
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  return minutes === 0 ? `${hours}h` : `${hours}h${minutes}m`
}

/**
 * 注入给 lead/root 会话的**一行**指令（命令 + 落盘指针 + 验收；C9 口径：一行 + 指针，不贴长文）。
 * @param {object} row plan 产出的登记行
 * @returns {string}
 */
export function buildLongrunInstruction(row) {
  const { id, command, pointer, acceptance, cwd, who } = longrunInstructionFieldsOf(row)
  const parts = [
    `【长命令托管 ${id}】命令：\`${command}\``,
    `落盘：${pointer}`,
    ...(cwd !== '' ? [`cwd：${cwd}`] : []),
    ...(acceptance !== '' ? [`验收：${acceptance}`] : []),
    ...(who !== '' ? [`登记人：${who}`] : []),
    '请秘书在 root 会话用后台 job 执行（run_in_background:true 或后台子代理）并保持会话存活；命令由秘书会话名下 job 运行/存活，不要派回总管跑。',
  ]
  return parts.join('｜')
}

/**
 * 早期版本 R1-A：**巡检扫描**（纯函数、只读、单行坏数据跳过自身）。
 *
 * 判定（写死）：
 * - `status='pending'`：锚点 `at`（登记时刻）；`now-at >= timeoutMs` ⇒ `phase='pending'`
 *   （登记后未注入/未执行——注入失败/lead 缺失/忘执行都会停在 pending）；
 * - `status='injected'`：锚点 `injectedAt`；`now-injectedAt >= timeoutMs` ⇒ `phase='injected'`
 *   （已托管但**登记结构无执行/完成态字段** ⇒ 只能说「未收到执行记录」，⛔ 不猜已执行）；
 * - 其它 status（cancelled / done / executed / 未知终态）⇒ 跳过（⛔ 不注入）；
 * - 锚点不可解析 / id 空 ⇒ 跳过（fail-closed，不猜）；
 * - 容器级异常（如 longRuns 迭代抛错）**不在此吞掉**，由调用方（watchdog scanOnce）fail-soft 包住
 *   （⛔ 不阻断主巡检；纯函数本身不做 IO、不写 state）。
 *
 * @param {{state?:object, nowMs?:number, timeoutMs?:number}} [input]
 * @returns {Array<{id:string,key:string,phase:'pending'|'injected',ageMs:number,anchorAt:string,row:object}>}
 */
export function longrunOverdueRowsOf(input = {}) {
  const i = isObject(input) ? input : {}
  const state = isObject(i.state) ? i.state : {}
  const nowMs = Number.isFinite(i.nowMs) ? i.nowMs : Date.now()
  const timeoutMs = Number.isFinite(i.timeoutMs) && i.timeoutMs > 0 ? i.timeoutMs : LONGRUN_PENDING_ALERT_TIMEOUT_MS
  const raw = Array.isArray(state.longRuns) ? state.longRuns : []
  const out = []
  const seenIds = new Set()
  for (const row of raw) {
    try {
      if (!isObject(row)) continue
      const status = textOf(row.status)
      if (status !== 'pending' && status !== 'injected') continue
      // 长跑可见性 R1：已有执行回执（claim/done/cancel/failed）的行 ⇒ **跳过不告警**
      // （避免 claim/done 后仍报「未收到执行记录」；旧行无 execution ⇒ 原行为逐字不变）。
      if (isObject(row.execution) && LONGRUN_EXECUTION_STATES.includes(textOf(row.execution.state))) continue
      // id 是登记行主键（`planLongrunRegistration` 恒写入）；缺失 ⇒ fail-closed 跳过（不拿 key 猜身份）。
      const id = textOf(row.id)
      if (id === '') continue
      // 同 id 重复行（异常账本）⇒ 只取第一行，保证同登记行不重复注入。
      if (seenIds.has(id)) continue
      seenIds.add(id)
      const anchorMs = status === 'injected' ? toMs(row.injectedAt) : toMs(row.at)
      if (anchorMs === undefined) continue
      const ageMs = nowMs - anchorMs
      if (!(ageMs >= timeoutMs)) continue
      out.push({
        id,
        key: `${LONGRUN_PENDING_ALERT_KEY_PREFIX}${id}`,
        phase: status,
        ageMs: Math.floor(ageMs),
        anchorAt: new Date(anchorMs).toISOString(),
        row: { ...row },
      })
    } catch { /* 单行异常 fail-soft：跳过该行（不阻断其它登记行） */ }
  }
  return out
}

/**
 * 由巡检扫描行生成**既有 watchdog 告警行**（`state.watchdog.alerts` 形状；key=`longrun:<id>`）。
 * 只使用既有字段（⛔ 不加字段；`rounds`/`notifiedAt`/`injected*` 由既有 merge/injection 审计写回）。
 *
 * @param {object} entry `longrunOverdueRowsOf()` 行
 * @param {{nowMs?:number}} [options]
 * @returns {object|null} 告警行；非法 ⇒ null（永不抛）
 */
export function buildLongrunPendingAlert(entry, options = {}) {
  try {
    const e = isObject(entry) ? entry : {}
    const row = isObject(e.row) ? e.row : {}
    const id = textOf(e.id) || textOf(row.id)
    if (id === '') return null
    const opts = isObject(options) ? options : {}
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now()
    const phase = e.phase === 'injected' ? 'injected' : 'pending'
    const ageMs = Number.isFinite(e.ageMs) && e.ageMs > 0 ? Math.floor(e.ageMs) : 0
    const who = textOf(row.requestedName) || textOf(row.requestedBy)
    const command = textOf(row.command).replace(/\s+/g, ' ')
    const commandText = command.length > 80 ? `${command.slice(0, 79)}…` : command
    const message = phase === 'injected'
      ? `长命令托管 ${id} 已托管 ${longrunDurationTextOf(ageMs)} 未收到执行记录（无完成态字段；请确认已跑或取消）；命令：${commandText}`
      : `长命令托管 ${id} 自登记 ${longrunDurationTextOf(ageMs)} 仍未注入/未执行（status=pending）；命令：${commandText}`
    return {
      key: textOf(e.key) || `${LONGRUN_PENDING_ALERT_KEY_PREFIX}${id}`,
      kind: ALERT_KIND.LONGRUN_PENDING,
      severity: 'warning',
      ticketId: null,
      chainId: null,
      ageMs,
      message,
      suggestAction: '确认秘书已用后台 job 执行该长命令（看落盘文件）；未执行请补跑，已执行请取消该登记',
      title: phase === 'injected' ? `长命令未收到执行记录 ${id}` : `长命令未执行 ${id}`,
      at: new Date(nowMs).toISOString(),
    }
  } catch {
    return null
  }
}

/**
 * 巡检命中后注入本区 lead 的**一行**指令（命令 + 落盘指针 + 验收 + 登记人；⛔ 换行）。
 * pending：登记超时仍未执行；injected：已托管但未收到执行记录（无完成态字段 ⇒ 如实提示确认/取消）。
 *
 * @param {object} entry `longrunOverdueRowsOf()` 行
 * @param {{thresholdMs?:number}} [options]
 * @returns {string}
 */
export function buildLongrunPendingInstruction(entry, options = {}) {
  try {
    const e = isObject(entry) ? entry : {}
    const row = isObject(e.row) ? e.row : {}
    const opts = isObject(options) ? options : {}
    const { id, command, pointer, acceptance, cwd, who } = longrunInstructionFieldsOf(row)
    const thresholdMs = Number.isFinite(opts.thresholdMs) && opts.thresholdMs > 0
      ? opts.thresholdMs
      : LONGRUN_PENDING_ALERT_TIMEOUT_MS
    const phase = e.phase === 'injected' ? 'injected' : 'pending'
    const ageText = longrunDurationTextOf(e.ageMs)
    const thresholdText = longrunDurationTextOf(thresholdMs)
    const head = phase === 'injected'
      ? `【长命令 ${id}·已托管 ${ageText} 未收到执行记录（阈值 ${thresholdText}；登记无完成态字段）⇒ 请确认已跑或取消】`
      : `【长命令 ${id}·登记 ${ageText} 仍未注入/未执行（阈值 ${thresholdText}；status=pending）⇒ 请安排执行】`
    const parts = [
      `${head}｜命令：\`${command}\``,
      `落盘：${pointer}`,
      `验收：${acceptance || '（登记未填）'}`,
      `登记人：${who || '（未知）'}`,
      ...(cwd !== '' ? [`cwd：${cwd}`] : []),
      phase === 'injected'
        ? '请秘书确认落盘文件/命令已跑；无执行记录请立即用后台 job 补跑（run_in_background:true 或后台子代理），已执行请取消该登记。'
        : '请秘书在 root 会话用后台 job 执行（run_in_background:true 或后台子代理）并保持会话存活；命令由秘书会话名下 job 运行/存活，不要派回总管跑。',
    ]
    return parts.join('｜')
  } catch {
    return '【长命令】巡检生成注入行失败（见 watchdog 告警账本 longrun:<id>）'
  }
}

/**
 * 早期版本 R2 B1：**三面共用**工具定义工厂（定义单一来源，⛔ 不复制第二套）。
 *
 * - 总管面（`installManagerFace`）／秘书·lead 面（`installSessionFace`）／**执行者面**（早期版本 R2 B1 起
 *   `decorate.js#decorateWorkerSession` 条件注册）都由本函数产出同一 `{name, description, parameters, execute}`；
 * - `execute` 恒转发 `core.longrunHost`（生产=同一 `handleLongrunHost`）⇒ 三面登记语义同源：落
 *   `state.longRuns` + 向 lead/root 注入一行 + 审计 `longrun/registered`/`longrun/injected` + 幂等；
 * - ⛔ 不启动任何进程、⛔ 不写第二套 handler；
 * - `core.longrunHost` 缺失/非函数 ⇒ 定义仍可产出（`execute` 返回 `longrun/no-handler`），**装配面自行条件
 * 注册**（session-face/manager-face 已先判类型；执行者面只在能力是函数时注册 ⇒ 缺失 fail-soft 不装）。
 *
 * @param {object} core 需要 `longrunHost(args, exec)`
 * @returns {{name:string, description:string, parameters:object, output:object, execute:Function}}
 */
export function buildLongrunToolDefinition(core = {}) {
  const host = typeof core?.longrunHost === 'function' ? core.longrunHost : undefined
  return {
    name: LONGRUN_TOOL_NAME,
    description:
      '长命令托管（**总管面＋秘书面＋执行者面（条件注册）**）：总管/子会话的后台 job 会在回合结束/轮换归档时被 teardown（真机事故：后台作业被杀停工且静默）。**总管面**：总管不要自己跑长后台命令（>~2 分钟 / 测试套件 / 构建 / 打包 / 长轮询）——用本工具登记，插件向秘书/root 注入一行（命令+落盘指针+验收），由秘书/root 名下 job 执行并保持存活。**秘书面**：秘书可直接登记，**登记给自身名下 job**（本会话自行用后台 job 执行/保持存活）。**执行者面（条件注册：core.longrunHost 可用才装）**：执行者可登记同一工具（登记落 state.longRuns + 向秘书/root 注入一行，由秘书会话名下 job 执行）；登记本身**不启动任何进程**，执行者仍 ⛔ 自起后台 job 干等、⛔ 把「已登记」当「已执行」。登记幂等；审计 `longrun/registered` + `longrun/injected`。⛔ 不启动任何进程（只登记+注入一行），短命令/只读核查仍自己跑。**执行回执（长跑可见性 R1）**：另支持 `action: claim/done/cancel`（claim 需 id、可带 jobId；done/cancel 需 id）——回执只写 `state.longRuns[].execution`（幂等；⛔ 不新增 events kind/不注入/不启动进程），供面板/看板把「回合已结束但长跑 job 在跑」纳入既有在跑显示。',
    parameters: {
      type: 'object',
      properties: {
        // 长跑可见性 R1：执行回执动作（只写 state.longRuns[].execution；⛔ 不启动进程/不注入/不写事件）。
        action: {
          type: 'string',
          enum: ['register', 'claim', 'done', 'cancel'],
          description: '（可选）操作：register=登记（缺省，需 command）；claim=执行回执（id 必填，jobId 可选：宿主后台 job id）；done=完成回执（id 必填）；cancel=取消（id 必填）。回执幂等，只写 state.longRuns[].execution',
        },
        command: { type: 'string', description: '要托管的长命令（shell；≤2000 字符；action=register 时必填）' },
        id: { type: 'string', description: '（action=claim/done/cancel 必填）长跑登记行 id（LR-xxxxxxxx；register 返回里有）' },
        jobId: { type: 'string', description: '（action=claim 可选）宿主后台 job id（用于与宿主 jobs API 交叉验证「在跑」，settle 即归零）' },
        outputPointer: { type: 'string', description: '（可选）落盘指针（缺省 .superagent/tmp/longruns/<LR-id>.log；无 jobId 时其 mtime 新鲜度=在跑证据）' },
        purpose: { type: 'string', description: '（可选）用途/背景（≤500）' },
        acceptance: { type: 'string', description: '（可选）验收口径（秘书执行完怎么判成功；≤500）' },
        cwd: { type: 'string', description: '（可选）执行目录（建议绝对路径）' },
      },
      // 多 action 工具口径：全可选（action 缺省 register；register 缺 command 由 execute 返回
      // 结构化 `longrun/invalid-command`，claim/done/cancel 用 id —— ⛔ 不能把 command 设硬 required）。
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      if (host === undefined) {
        return { ok: false, code: 'longrun/no-handler', message: 'longrunHost 未接线（index.js sessionFaceCore.longrunHost）' }
      }
      try {
        return await host(isObject(args) ? args : {}, exec)
      } catch (error) {
        return { ok: false, code: 'longrun/internal', message: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

/**
 * 注册 `superagent_longrun_host`（**三面条件注册**：`installManagerFace` 总管面 +
 * 早期版本 B5 起 `installSessionFace` 秘书/lead 面 + 早期版本 R2 B1 起执行者面 `decorateWorkerSession`，
 * 均在 `core.longrunHost` 可用时调用；同一工具定义/同一 `execute` ⇒ 三面行为同源，⛔ 不写两套 handler）。
 * 定义由 `buildLongrunToolDefinition` 单点产出（执行者面复用同一工厂）。
 * 与 memory-tools/probe 同模式：工具定义在本模块自包含；宿主执行体经 core 注入。
 *
 * @param {object} agentCtx 会话 ctx（`ctx.tools`/`ctx.effect`）
 * @param {object} core session-face core（需要 `longrunHost(args, exec)`）
 * @param {{disposers?:Function[]}} [options]
 * @returns {boolean} 是否注册成功（永不抛）
 */
export function registerLongrunTools(agentCtx, core = {}, options = {}) {
  try {
    const tools = agentCtx?.tools
    if (tools === undefined || typeof tools.register !== 'function') return false
    const disposers = Array.isArray(options?.disposers) ? options.disposers : undefined
    // 单一来源：定义=buildLongrunToolDefinition（执行者面同一工厂；⛔ 不写第二套 name/描述/参数）。
    const definition = buildLongrunToolDefinition(core)
    const dispose = agentCtx.effect(() => tools.register(definition), `superagent.${LONGRUN_TOOL_NAME}`)
    if (typeof dispose === 'function' && disposers) disposers.push(dispose)
    return true
  } catch {
    return false
  }
}
