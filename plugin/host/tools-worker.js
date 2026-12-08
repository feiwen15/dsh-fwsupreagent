/**
 * tools-worker.js — the two tools an executor Session may use to talk back to
 * the dispatcher (M2).
 *
 * These are NOT registered on the Host plane: the dispatcher decorates each
 * worker Session with this array (`decorate.js` → `options.workerTools`), so the
 * tools exist only inside worker Sessions. Shaped as plain tool definitions
 * `{ name, description, parameters, output, execute }` — the same definition
 * shape `agent.ctx.tools.register` takes, so `decorate.js` can register them
 * directly without any `@deepseek-ai/*` import.
 *
 * 早期版本 / R2a（0.6.79 批，用户批准方案 A）：**`superagent_report` 同时由总管面
 * own-registration**（`session-face.js#installManagerFace` 条件注册同一 `createWorkerTools` 定义；
 * `core.managerReportTools` 可用才装）——纯交付型 `route=manager` 票可由本票总管自行 report 收口
 * （链父单/环票/执行者票仍 fail-closed，判据见 `active-tasks.js#managerReportEligibilityOf`）。
 * `superagent_ask` 仍**只**在执行者面注册（总管面不装）。⛔ 不新增 TOOL_DEFS / ⛔ 不影响执行者面行为。
 *
 * Wiring: `createWorkerTools({ onReport, onAsk, resolveIdentity, ticketIdOf })` returns the array;
 * `onReport(ticketId, report, context)` / `onAsk(ticketId, question, options)` are
 * supplied by the M2 integration (workers + notifier + chain handoff).
 *
 * 早期版本 / 0.6.35 Ring1 A①：**身份解析改由宿主注入的
 * `resolveIdentity(execution, hint?)` 负责**（注册表 + 别名 + 账本，fail-closed）；本文件只做调用与
 * 「可选 `ticketId` 参数」校验。`ticketIdOfExecution` 保留为无 handler 时的 legacy 兜底
 * （纯字符串基名候选，**不认账**——生产路径必须注入 resolver）。
 */
import { baseTicketIdOfSession } from './ticket-identity.js'
import { textOf } from './status-normalize.js'

/** Worker Session id prefix; mirrors decorate.js. */
const WORKER_PREFIX = 'worker-'

/** Report states a worker may declare. */
const REPORT_STATES = Object.freeze(['progress', 'waiting', 'done', 'failed', 'blocked'])

/** Max length of a report summary (the plan's ≤600 chars rule). */
const SUMMARY_MAX = 600

/** 从 execution 取会话 id（`agent.session.id` 优先，其次 `agent.id`）。 */
function sessionIdOfExecution(execution) {
  const sessionId = execution?.agent?.session?.id ?? execution?.agent?.id
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : undefined
}

/**
 * Legacy 兜底：无 `resolveIdentity`/`ticketIdOf` handler 时由会话 id 取**基名票号候选**。
 * 早期版本 A①：旧实现 `slice('worker-'.length)` 对派生 id（`worker-<票>-a1-kn2f`）得到不存在的票号；
 * 现在返回去 attempt 后缀的基名候选。⚠️ 本函数**不查注册表/账本**，生产路径必须注入 resolver
 * （fail-closed 由宿主解析器负责）；保留导出供单测/降级。
 */
function ticketIdOfExecution(execution) {
  const sessionId = sessionIdOfExecution(execution)
  if (typeof sessionId !== 'string') return undefined
  if (!sessionId.startsWith(WORKER_PREFIX)) return undefined
  const base = baseTicketIdOfSession(sessionId)
  return base === '' ? undefined : base
}

/** JSON text renderer shared by both tools. */
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value) }]

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
/** Build the worker tool array. */
export function createWorkerTools(handlers = {}) {
  const { onReport, onAsk, ticketIdOf, resolveIdentity } = handlers
  const resolveIdentityFn = typeof resolveIdentity === 'function' ? resolveIdentity : undefined

  /**
   * 早期版本 A①：解析本次工具调用所属票（fail-closed）。
   * 优先级：注入的 `resolveIdentity(execution, hint)`（async，注册表→别名→账本）> legacy `ticketIdOf` > 基名候选。
   * R2a 纯增量：`hint`（`{explicitTicketId?}`）作为**第二参**传给 resolver，供总管面在
   * 「同一总管名下多张在途 manager 票」时用显式 `ticketId` 消歧（执行者面 resolver 忽略第二参 ⇒ 行为零变化）。
   * @param {object} execution 工具执行上下文（`execution.agent`）
   * @param {{explicitTicketId?:string}} [hint]
   * @returns {Promise<{ok:true,ticketId:string,sessionId?:string,workspace?:string,via?:string,verified?:boolean}
   *   |{ok:false,code:string,message:string}>}
   */
  async function identityOf(execution, hint = {}) {
    if (resolveIdentityFn !== undefined) {
      try {
        const resolved = await resolveIdentityFn(execution, isObject(hint) ? hint : {})
        if (isObject(resolved) && typeof resolved.ticketId === 'string' && resolved.ticketId !== '' && resolved.ok !== false) {
          return { ...resolved, ok: true, ticketId: resolved.ticketId }
        }
        return {
          ok: false,
          code: isObject(resolved) && typeof resolved.code === 'string' && resolved.code !== '' ? resolved.code : 'not-a-worker-session',
          message: isObject(resolved) && typeof resolved.message === 'string' ? resolved.message : 'superagent_report 只能在执行者会话里调用',
        }
      } catch (error) {
        return { ok: false, code: 'identity-resolver-failed', message: String(error) }
      }
    }
    const sessionId = sessionIdOfExecution(execution)
    const ticketId = typeof ticketIdOf === 'function' ? ticketIdOf(execution) : ticketIdOfExecution(execution)
    if (typeof ticketId !== 'string' || ticketId === '') {
      return { ok: false, code: 'not-a-worker-session', message: 'superagent_report 只能在执行者会话里调用' }
    }
    return { ok: true, ticketId, ...(sessionId === undefined ? {} : { sessionId }), via: 'legacy' }
  }

  return [
    {
      name: 'superagent_report',
      description:
        '向调度员汇报本工单进度/结果（仅执行者会话可用）。state=done 表示完成，必须带非空 summary；waiting=需要用户决定（先调用 superagent_ask），failed=失败，blocked=卡住。汇报后不要再继续大改，等待调度员指示。',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: [...REPORT_STATES], description: 'progress / waiting / done / failed / blocked' },
          summary: { type: 'string', maxLength: SUMMARY_MAX, description: `≤${SUMMARY_MAX} 字的结果摘要（完成时必填）` },
          // 早期版本 A①：可选显式票号——宿主校验「票存在且本会话确为其 worker/attempt」，非法拒绝。
          ticketId: { type: 'string', description: '（可选）显式工单号：会话身份解析异常时由执行者显式声明本工单；插件会校验票存在且本会话确为该票的 worker/attempt，非法一律拒绝。' },
          files: { type: 'array', items: { type: 'string' }, description: '改动/产出的文件（相对工作区）' },
          tests: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                cmd: { type: 'string' },
                exit: { type: 'number' },
                //  ①「执行者自行测试」：允许附带命令输出（可选，≤4000 字；
                // 只存储/展示，门禁只强制 cmd+exit，不强制 output）。
                output: { type: 'string', maxLength: 4000 },
              },
              required: ['cmd'],
              additionalProperties: true,
            },
            description: '跑过的测试/命令与退出码（state=done 必填至少 1 条：{cmd, exit[, output]}）',
          },
          // 证据项必须是三段式对象 `{path, sha256, bytes}`（sha256 为 64 位 hex、bytes 为非负整数）：
          // 完成门禁按对象校验，字符串形式的证据会被整条拒绝。schema 此前声明为 string，
          // 与门禁口径相反 ⇒ 模型照 schema 交字符串、门禁收不下、且证据已入账无法重报（2026-12-03 G6 实证）。
          evidence: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                sha256: { type: 'string' },
                bytes: { type: 'integer' },
              },
              required: ['path', 'sha256', 'bytes'],
              additionalProperties: false,
            },
            description: '证据三件套：[{path, sha256, bytes}]（sha256 实测 64 位 hex，bytes 非负整数）',
          },
          // 早期环 T：动工前必读上下文声明 —— 有 contextRefs 的票
          // report(state=done) 必须带 `contextRead{refs:[全部已读],quotes:}`；
          // 缺失/漏项 ⇒ 完成门禁 `gate/context-not-declared`（不算 done）。无 contextRefs 的票不要求。
          contextRead: {
            type: 'object',
            description: '（有 contextRefs 的票 done 必填）动工前必读声明：{"refs":[全部 contextRefs 文件路径],"quotes":[≥1 条关键用户原话/结论]}；漏一项视为未读 ⇒ 完成门禁拒绝',
            properties: {
              refs: { type: 'array', items: { type: 'string' }, description: '已读的 contextRefs（必须覆盖全部；少一项=未读）' },
              quotes: { type: 'array', items: { type: 'string' }, description: '至少一条关键用户原话/结论引用（逐字/准确摘录）' },
            },
            additionalProperties: true,
          },
          // 并发基线可见性 B2（S-e71ecd1797）：**可选**工作基线声明。
          // 执行者声明「我动手时各文件的 sha256/mtime/readAt」+ 自己观察到的漂移；
          // 报告侧门禁 `gate/work-baseline` 只做最低限度校验（readAt 不早于 `ticket.flow.dispatchedAt`
          // + 覆盖本票目标文件），**缺省不传 ⇒ 门禁放行、返回体与旧版逐字一致**。
          // ⛔ 本环不落账（不写 `ticket.result`；派单基线落 `flow.dispatchResolve` 属 B3）。
          // sha 一律 **64 位** hex（⛔ 不收 16/32 位）；mtime/readAt 用 ISO 8601 字符串（⛔ 不收数字时间戳）。
          workBaseline: {
            type: 'object',
            description: '（可选）工作基线声明：{"files":[{path, sha256(64hex), mtime(ISO), readAt(ISO)}], "drifted":[{path, expectedSha(64hex), actualSha(64hex)}]}。门禁 gate/work-baseline 校验 readAt 不早于派单时刻 + 覆盖本票目标文件；drifted 本环只记录不参与判定；不传 ⇒ 不校验',
            properties: {
              files: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', description: '文件路径（工作区相对或绝对；按 pathKeyOf 归一比较）' },
                    sha256: { type: 'string', description: '动手时读到的 sha256（**64 位**十六进制；16/32 位一律拒）' },
                    mtime: { type: 'string', description: '读到时文件的 mtime（ISO 8601 字符串，可带毫秒）' },
                    readAt: { type: 'string', description: '本次读取的时刻（ISO 8601 字符串，可带毫秒；须不早于派单时刻）' },
                  },
                  required: ['path', 'sha256', 'mtime', 'readAt'],
                  additionalProperties: true,
                },
              },
              drifted: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    path: { type: 'string' },
                    expectedSha: { type: 'string', description: '基线的 sha256（**64 位**十六进制）' },
                    actualSha: { type: 'string', description: '现盘的 sha256（**64 位**十六进制）' },
                  },
                  required: ['path', 'expectedSha', 'actualSha'],
                  additionalProperties: true,
                },
              },
            },
            additionalProperties: true,
          },
          question: { type: 'string', description: 'state=waiting/blocked 时的具体问题' },
          // F11/R3：已核实清单（执行者报告登记面）——
          // 落 `ticket.result.verifiedReadings`；链终态里程碑压缩时自动并入压缩锚点记录（只增字段）。
          verifiedReadings: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 20,
            description: '（可选）本工单已核实的文件:行/章节清单（如 `plugin/host/x.js:12`、`README §压缩`）：落 `ticket.result.verifiedReadings`；链终态里程碑压缩时自动并入压缩锚点记录，并由 `superagent_compression_status.records.verifiedReadings` 只读回显（去重、≤20 条、每条≤240 字；只增字段，不改既有报告语义）。',
          },
          nextSteps: { type: 'array', items: { type: 'string' }, description: '真正需要后续处理的**待办工作项**（⛔ 不再自动落链 followups；F9-E E1 起补漏改走 suggestions[]）；对下一环的指示/口径提醒/"记录/注意/必须/请…"/写报告到 docs 这类指令请放 summary 或 notes（dev42：指令口吻条目不会自动落链）' },
          // 早期版本 / F9-E E1：补漏上报建议（替代 followups 的
          // 「worker → 总管裁定 → lead 加批」漏斗入口）。**必带证据**（file:line / sha256 / 复现）；
          // 无证据/不可核行由 host 拒收（不入账）并留痕 `result.suggestionsRejected`。
          suggestions: {
            type: 'array',
            maxItems: 20,
            description: '（可选）执行中发现的补漏建议：**必须带可核证据**（file:line / sha256 / 复现命令或步骤）；无证据条目被拒收并留痕（result.suggestionsRejected），不计入链终态「补漏上报」段',
            items: {
              type: 'object',
              properties: {
                problem: { type: 'string', description: '问题/缺口描述（必填，≤500 字）' },
                evidence: {
                  type: 'array',
                  items: { type: 'string' },
                  description: '证据（必填 ≥1 条；每条为 file:line（如 plugin/host/x.js:12）、sha256（7–64 位十六进制）、或复现命令/步骤（以「复现：」/repro:/node … 等开头））',
                },
                impact: { type: 'string', description: '影响（可选，≤300 字）' },
                fix: { type: 'string', description: '建议修法（可选，≤500 字）' },
                priority: { type: 'string', enum: ['P0', 'P1', 'P2'], description: '优先级（可选）' },
                domain: { type: 'string', description: '域（可选，如 plugin/面板/文档/测试，≤60 字）' },
              },
              required: ['problem', 'evidence'],
              additionalProperties: true,
            },
          },
        },
        required: ['state', 'summary'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object', additionalProperties: true }, render },
      async execute(args, execution) {
        const raw = isObject(args) ? args : {}
        const patch = { ...raw }
        const explicitTicketId = textOf(patch.ticketId)
        delete patch.ticketId
        // R2a：显式票号作为 hint 第二参交给 resolver（总管面多票消歧；执行者面 resolver 忽略 ⇒ 零变化）。
        const identity = await identityOf(execution, explicitTicketId === '' ? {} : { explicitTicketId })
        if (identity.ok !== true) {
          return { ok: false, code: identity.code ?? 'not-a-worker-session', message: identity.message ?? 'superagent_report 只能在执行者会话里调用' }
        }
        // 可选 ticketId：必须等于本会话解析出的票，且（宿主已给出判据时）确实验证过票/attempt 绑定。
        if (explicitTicketId !== '') {
          if (explicitTicketId !== identity.ticketId) {
            return {
              ok: false,
              code: 'ticket-mismatch',
              message: `superagent_report.ticketId=${explicitTicketId} 与本会话解析出的工单 ${identity.ticketId} 不一致（拒绝，fail-closed）`,
              resolvedTicketId: identity.ticketId,
            }
          }
          if (identity.ticketExists === false || identity.verified === false) {
            return {
              ok: false,
              code: 'not-a-worker-session',
              message: `superagent_report.ticketId=${explicitTicketId} 未经账本/注册表验证（本会话不是该票的 worker/attempt），拒绝`,
            }
          }
        }
        if (typeof onReport !== 'function') {
          return { ok: false, code: 'no-handler', message: '调度器未就绪（onReport 未注入）' }
        }
        try {
          const context = {
            ...(identity.sessionId === undefined ? {} : { sessionId: identity.sessionId }),
            ...(identity.workspace === undefined ? {} : { workspace: identity.workspace }),
            ...(identity.via === undefined ? {} : { via: identity.via }),
            ...(explicitTicketId === '' ? {} : { explicitTicketId }),
          }
          const result = await onReport(identity.ticketId, patch, context)
          return { ok: true, ticketId: identity.ticketId, recorded: true, state: patch.state, result: result ?? undefined }
        } catch (error) {
          return { ok: false, code: 'report-failed', message: String(error) }
        }
      },
    },
    {
      name: 'superagent_ask',
      description:
        '向用户提出一个具体问题（仅执行者会话可用）。问题要短、给出可选项或推荐答案；调用后停止当前分支，等待调度员把用户答复带回来。',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: '一个具体问题（≤300 字）' },
          options: { type: 'array', items: { type: 'string' }, description: '可选答案（建议 ≤5 个）' },
          recommendation: { type: 'string', description: '推荐答案（可选）' },
        },
        required: ['question', 'options'],
        additionalProperties: false,
      },
      output: { schema: { type: 'object', additionalProperties: true }, render },
      async execute(args, execution) {
        const input = isObject(args) ? args : {}
        const identity = await identityOf(execution)
        if (identity.ok !== true) {
          return { ok: false, code: identity.code ?? 'not-a-worker-session', message: identity.message ?? 'superagent_ask 只能在执行者会话里调用' }
        }
        if (typeof onAsk !== 'function') {
          return { ok: false, code: 'no-handler', message: '调度器未就绪（onAsk 未注入）' }
        }
        try {
          const context = {
            ...(identity.sessionId === undefined ? {} : { sessionId: identity.sessionId }),
            ...(identity.workspace === undefined ? {} : { workspace: identity.workspace }),
            ...(identity.via === undefined ? {} : { via: identity.via }),
          }
          await onAsk(identity.ticketId, input.question, input.options, input.recommendation, context)
          return { ok: true, ticketId: identity.ticketId, asked: true }
        } catch (error) {
          return { ok: false, code: 'ask-failed', message: String(error) }
        }
      },
    },
  ]
}

/** Exported for tests (legacy 兜底：基名候选；不认账). */
export { ticketIdOfExecution }
