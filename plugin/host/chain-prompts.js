/**
 * chain-prompts.js — 链驱动注入器的提示词模板（**纯函数**，可单测；不碰 ctx / 不写盘）。
 *
 * 按用户要求
 * 设计依据：`早期证据目录` §9.1/§9.4；设计稿 v3 §3.4/§3.5/§4.1/§8。
 *
 * 每个模板都必须含「四要素」（m9 逐条断言）：
 *   1) 下一步动作   → `## 下一步动作`（收件人该做什么，一条一条可执行）
 *   2) 输入指针     → `## 输入指针`（工单号/链号/证据 path·sha/测试命令；只给指针不复制全文）
 *   3) 清单         → 标题含「清单」（审阅三查两查 / 验收 / 压缩口径 / 上抛口径）
 *   4) 产出格式     → `## 产出格式`（工具调用形状或一行回报格式；含失败/不适用时的写法）
 *
 * 约束：零 `@deepseek-ai/*` import；所有函数**永不抛**（脏输入回落占位文本），返回 string。
 * 模板只描述"插件已经做了什么/接下来该做什么"，不承诺宿主做不到的事（压缩是"请求"不是"已压缩"）。
 */

// 早期版本 / F9-E E3：followups 账本已归档删除 ⇒ 注入模板不再展示
// 存量 followups（I1/I3/下一环卡/I5 triage 段均已清退）；补漏上报走 `secretary-report.js#gapReportOf`。
// 早期版本 R2 / M2：一链一总管上下文阈值兜底提示（纯文本小节；无副作用）。
import { managerContextSectionOf } from './manager-context-guard.js'
// 注入来源标记（三类，单一来源）：链卡/窗口卡/注入模板按块标记。
import { INJECTION_SOURCE_MARKS } from './injection-source.js'

/** 安全文本：非空字符串取 trim；否则用占位。 */
const text = (value, fallback = '（未提供）') =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback

/** 数字/字符串化文本。 */
const scalar = (value, fallback = '（未提供）') => {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return text(value, fallback)
}

/** 字符串数组（过滤空项）。 */
const list = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()) : [])

/** 列表渲染：`- a` 多行；空列表给占位一行。 */
function bullets(items, { max = 6, fallback = '（无）', prefix = '- ' } = {}) {
  const rows = list(items).slice(0, max)
  if (rows.length === 0) return `${prefix}${fallback}`
  return rows.map((row) => `${prefix}${row}`).join('\n')
}

/** 超长文本截断（模板只给指针/摘要，不塞全文）。 */
function clip(value, max = 300) {
  const value_ = typeof value === 'string' ? value.trim() : ''
  if (value_ === '') return ''
  const chars = [...value_]
  return chars.length > max ? `${chars.slice(0, Math.max(1, max - 1)).join('')}…` : value_
}

/** 证据项渲染：`path · sha256[:16] · N bytes`（容忍字符串/对象两种形态）。 */
function evidenceRows(evidence, max = 6) {
  const rows = []
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (rows.length >= max) break
    if (typeof item === 'string' && item.trim() !== '') {
      rows.push(item.trim())
      continue
    }
    if (item !== null && typeof item === 'object' && typeof item.path === 'string' && item.path.trim() !== '') {
      const sha = typeof item.sha256 === 'string' && item.sha256 !== '' ? ` · sha256:${item.sha256.slice(0, 16)}` : ''
      const bytes = Number.isInteger(item.bytes) ? ` · ${item.bytes}B` : ''
      rows.push(`${item.path.trim()}${sha}${bytes}`)
    }
  }
  return rows
}

/** 测试项渲染：`cmd ⇒ exit N`（output 只给指针，不复制）。 */
function testRows(tests, max = 6) {
  const rows = []
  for (const item of Array.isArray(tests) ? tests : []) {
    if (rows.length >= max) break
    if (item === null || typeof item !== 'object') continue
    const cmd = text(item.cmd, '')
    if (cmd === '') continue
    const exit = Number.isInteger(item.exit) ? `exit ${item.exit}` : 'exit（缺）'
    const output = typeof item.output === 'string' && item.output !== '' ? ' · output 见工单' : ''
    rows.push(`${clip(cmd, 160)} ⇒ ${exit}${output}`)
  }
  return rows
}

/** 一条工单的紧凑指针（工单号/标题/状态/摘要）。 */
function ticketPointer(ticket) {
  if (ticket === null || typeof ticket !== 'object') return '（未知工单）'
  const id = text(ticket.id, '（未知工单号）')
  const title = clip(text(ticket.title, '（未命名）'), 80)
  const status = text(ticket.status, 'unknown')
  return `${id} · ${title}（${status}）`
}

/** 链的一行指针。 */
function chainPointer(chain) {
  if (chain === null || typeof chain !== 'object') return '（未知链）'
  const id = text(chain.id, '（未知链号）')
  const status = text(chain.status, 'unknown')
  const cursor = Number.isInteger(chain.cursor) ? chain.cursor : 0
  const total = Array.isArray(chain.tasks) ? chain.tasks.length : Array.isArray(chain.ticketIds) ? chain.ticketIds.length : 0
  return `${id}｜status=${status}｜cursor=${cursor}/${total}`
}

// ---------------------------------------------------------------------------
// 窗口卡（总管记忆窗口：最近 3 个任务）
// ---------------------------------------------------------------------------

/**
 * 总管「窗口卡」：最近 3 个已审阅任务（window）+ 更早指针（history）+ 压缩指令。
 *
 *
 * @param {{window?: object[], history?: string[], resetAt?: string|null}} [memory]
 * @returns {string}
 */
export function buildWindowCard(memory) {
  const source = memory !== null && typeof memory === 'object' ? memory : {}
  const window = Array.isArray(source.window) ? source.window.filter((row) => row !== null && typeof row === 'object') : []
  const history = list(source.history).slice(0, 20)
  const lines = ['[代码自动注入] ## 总管记忆窗口（最近3任务）']
  if (window.length === 0) {
    lines.push('（窗口为空：本链尚无已审阅通过的任务，或链刚被重建导致窗口重置）')
  } else {
    window.slice(0, 3).forEach((row, index) => {
      const id = text(row.ticketId, '（未知工单号）')
      lines.push(`### ${index + 1}. ${id} · ${clip(text(row.title, '（未命名）'), 80)}`)
      lines.push(`- 摘要：${clip(text(row.summary, '（无摘要）'), 300)}`)
      lines.push(`- 文件：${list(row.files).slice(0, 6).join('、') || '（无）'}`)
      lines.push(`- 证据：${evidenceRows(row.evidence, 4).join('；') || '（无）'}`)
    })
  }
  lines.push('## 更早指针')
  lines.push(history.length > 0 ? `- 更早任务（只留工单号，按需 superagent_ticket_show）：${history.join('、')}` : '- 更早任务：（无）')
  lines.push('- 指令：T1 压缩执行已上移秘书(root) 根会话（子会话无宿主 SessionStore，⛔ 不要调用 superagent_compress）；此后只依赖本窗口卡 + 工单/证据指针，⛔ 不引用窗口外的细节。')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// I1 审阅请求（总管）
// ---------------------------------------------------------------------------

/**
 * I1：执行者 report(done) 且测试证据门禁通过 ⇒ 注入总管「审阅请求」。
 *
 * @param {{ticket?: object, chain?: object, report?: object, windowCard?: string}} [input]
 * @returns {string}
 */
export function buildReviewRequest(input = {}) {
  const ticket = input.ticket !== null && typeof input.ticket === 'object' ? input.ticket : {}
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const result = ticket.result !== null && typeof ticket.result === 'object' ? ticket.result : {}
  const ticketId = text(ticket.id, '（未知工单号）')
  const tests = testRows(result.tests)
  const evidence = evidenceRows(result.evidence ?? ticket.evidence)
  const files = list(result.files)
  // 2026-12-07（authz 记录批 R4 / lead D4/D5）：链审阅卡注入「授权等级 + 仍要问」——
  // 由 caller（`chain-driver.js#onExecutorReported`）按 `chain.scopeId` 绑定 item 解析后传入；
  // 缺省 '' ⇒ 旧卡逐字不变（不插行、不造假）。只记录/可见，⛔ 不做执行层/硬拦。
  const authzLine = text(input.authzLine, '')
  const lines = [
    `[代码自动注入] 【总管审阅请求】${ticketPointer(ticket)}`,
    '',
    '## 下一步动作',
    '1) 按问题导向审阅本工单的交付物（读文件、跑命令、验分支）；',
    `2) 调用 \`superagent_review({ticketId:"${ticketId}", decision:"approve"|"reject", note:"…"})\` 给出结论；`,
    '3) approve 后插件自动执行固定流程：更新链状态 → 重建"最近 3 任务"记忆窗口 → 注入 T1 压缩指令 → 派下一环；reject 则同一工单重试（链不推进）。',
    '',
    '## 输入指针',
    `- 链：${chainPointer(chain)}`,
    `- 工单：${ticketId}（superagent_ticket_show {id:"${ticketId}"}）`,
    ...(authzLine === '' ? [] : [`- ${authzLine}`]),
    '',
    // 注入来源标记：以下 4 项＝执行者报告转述 ⇒ `[子agent反馈]`
    // （子块单独标记，⛔ 不把整条代码指令冒充成子agent反馈、也不冒充用户原文）。
    `${INJECTION_SOURCE_MARKS.subagent} 以下 4 项为执行者报告转述（结果摘要/改动文件/证据/测试）：`,
    `- 结果摘要：${clip(text(result.summary, '（无摘要）'), 300)}`,
    `- 改动文件：${files.slice(0, 8).join('、') || '（无）'}`,
    `- 提交证据（path · sha256[:16] · bytes）：\n${bullets(evidence, { fallback: '（无证据）' })}`,
    `- 测试命令与退出码：\n${bullets(tests, { fallback: '（无测试项：门禁应已挡下）' })}`,
    `- 链号：${text(chain.id, '（未知链号）')}；工单：${ticketId}`,
    '',
    // 早期版本c：按用户要求
    // （E2 起 followups 退役 ⇒ 待后续改走「补漏上报」）。
    '## 符合度与补漏上报（必须先做）',
    // 早期版本 / 0.6.56 批1 B9：
    // scope 审阅口径的**同源一行指针**（正文单一来源 = `prompts.js` 总管面「审阅符合度与补漏上报」段；
    // ⛔ 此处不重复 compliance 长文）。审阅目的是查「没做的」，不是给「已做的」打分。
    '- 审阅目的=查**未做项/遗漏项/受阻但可做项**（⛔ 不评价已做项质量）；依据=秘书/插件提供的快照（`superagent_scope_list` 等），⛔ 不为审阅单独找证据、**节约 token（有界读取）**；口径同源见总管提示词「审阅符合度与补漏上报（followups 已退役）」（单一来源，本行只作指针）。',
    '- 逐条对照项目计划/口径/设计稿（按项目公告与 scope 指向的权威文档）的对应条目，给「条目 → 符合/不符」；',
    '- 不符分两类：①【阻断：本次必须修】⇒ reject（approve 里写 `handling:"blocked"` 会被代码拒绝）；②【待后续】⇒ **不写 followups**：在审阅意见写 gap+followup（可选 evidence/impact/fix/priority/domain），进链终态报告「补漏上报」段交秘书加批；',
    '- 执行者报告 `suggestions[]` 也要**逐条裁定**：真实有效 ⇒ 并入补漏上报；无效/超范围 ⇒ 驳回并在审阅意见写理由；',
    `- 再调 \`superagent_review({ticketId:"${ticketId}", decision:"approve", compliance:[{item:"…", verdict:"met"|"gap", handling?:"blocked"|"followup", note?:"…"}], note:"…"})\`；链工单 approve 必须带**非空 compliance**（缺/空 ⇒ \`review/compliance-required\`，状态不变）；`,
    '',
    '## 审阅检查清单（三查两查）',
    '- 三查：① 有没有私加机制（需求外的自愈/重试/缓存/兜底/额外配置/参数）；② 有没有做歪（与方案不符、顺手重构、动不该动）；③ 是不是半成品（分支未覆盖、只测成功路径）。',
    '- 两查：④ 证据链是否支撑结论（无证据的论断一律打回，⛔ 不替它补证据）；⑤ 有没有把【我的推断】当【用户原话】执行。',
    // 2026-12-07（authz 记录批 R4 / 授权文档 §0⑥）：审阅清单加「授权合规」（与 `prompts.js` 总管审阅段同口径；
    // 本行只作清单指针，⛔ 复制长文、⛔ 执行层/硬拦）。
    '- 授权合规：对照工单所属 scope item 的 `authz`（L0–L4）核是否越级执行；升级必须有用户原话/批准记录（只有用户能升，秘书可降不可升）；L2 机制内变通须在报告留痕；L4 必问项（安装/重启/发布、不可逆数据、树合并/提交、目标本身变化）不得自行执行。',
    '- 门禁：approve 时会**重跑**测试证据门禁（result.tests 非空且每项 cmd+exit；evidence 每项 path+sha256+bytes），不过 ⇒ 工单回 needs_you。',
    '- 符合度：逐条对照项目计划/口径/设计稿（按项目公告与 scope 指向的权威文档）；不符分【阻断→打回】/【待后续→补漏上报（gap+followup）】；链工单 approve 的 compliance 非空且 gap 全部分类（blocked/followup）。',
    '',
    // 早期版本 [E]：review.pending 窗口的看板原始 JSON 落盘惯例（只是要求，不新增机制）。
    '- review.pending 窗口建议把看板原始 JSON 落盘：`.superagent/tmp/<batch>-evidence/board-review-pending.json`（验收证据惯例；插件不自动写该文件）。',
    '',
    '## 产出格式',
    `- 通过：\`superagent_review({ticketId:"${ticketId}", decision:"approve", compliance:[{item:"计划 §X", verdict:"met"}], note:"三查两查 + 符合度结论 + 已读过/跑过的文件与命令"})\``,
    `- 打回：\`superagent_review({ticketId:"${ticketId}", decision:"reject", note:"具体不符项 + 复现方式 + 期望"})\`（同一工单新 attempt；连续 3 次超限 ⇒ 工单 needs_you(reason=failed) + 链 needs_you）`,
    '- 需要用户口径：不要 appove/reject 含糊放行；写明问题+选项+推荐交秘书（⛔ 不直接找用户）。**只有「安装/重启/发布、不可逆数据操作、格式机制变更、方向性裁定、树合并/提交」这 5 类值得上抛**；其余（怎么实现/拆几环/先做哪个/重派/收窄）你自己裁并留依据，⛔ 把白名单外的问题推给秘书。',
    '',
    input.windowCard !== undefined && typeof input.windowCard === 'string' && input.windowCard !== ''
      ? input.windowCard
      : buildWindowCard({ window: [] }),
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// I2 打回指令（执行者新 attempt 的任务卡）
// ---------------------------------------------------------------------------

/**
 * I2：审阅 reject ⇒ 执行者同一工单新 attempt 的任务卡（随 workers.start 的 taskCard 直投）。
 *
 * @param {{ticket?: object, review?: object, priorSummary?: string, chain?: object, attempt?: number}} [input]
 * @returns {string}
 */
export function buildRejectInstruction(input = {}) {
  const ticket = input.ticket !== null && typeof input.ticket === 'object' ? input.ticket : {}
  const review = input.review !== null && typeof input.review === 'object' ? input.review : {}
  const result = ticket.result !== null && typeof ticket.result === 'object' ? ticket.result : {}
  const ticketId = text(ticket.id, '（未知工单号）')
  const attempt = Number.isInteger(input.attempt) ? input.attempt : (Number.isInteger(review.rejectCount) ? review.rejectCount + 1 : 2)
  const note = clip(text(review.note, ''), 1200) || clip(text(ticket.pendingDecision?.question, ''), 1200)
  const priorTests = testRows(result.tests, 4)
  const priorSummary = clip(text(input.priorSummary, clip(text(result.summary, ''), 600)), 600)
  const lines = [
    `[代码自动注入] 【审阅打回｜第 ${attempt} 次尝试】${ticketPointer(ticket)}`,
    '',
    '## 下一步动作',
    '1) 逐条处理下面「不符项」，只改与不符项相关的文件；',
    '2) 重跑测试/验收命令（改动后再跑一次，拿新退出码）；',
    '3) 用 `superagent_report({state:"done", summary, files, tests:[{cmd,exit,output?}], evidence:[…]})` 交回；⛔ 未过审不得自称完成。',
    '',
    '## 输入指针',
    `- 工单：${ticketId}（只做本工单；链 ${text(ticket.chainId, '（无）')} 不因打回推进）`,
    `- 任务说明：${clip(text(ticket.task, '（见任务卡上文）'), 600)}`,
    `- 交付要求：${clip(text(ticket.delivery, '（见任务卡上文）'), 400)}`,
    `- 上一轮测试命令：\n${bullets(priorTests, { fallback: '（上一轮没有测试项——本轮必须补）' })}`,
    '',
    '## 不符项（必须逐条处理）',
    // 注入来源标记：不符项来自总管审阅结论 ⇒ `[子agent反馈]`。
    `${INJECTION_SOURCE_MARKS.subagent} 以下不符项为总管审阅结论转述：`,
    note !== '' ? note : '（总管未写具体不符项：先按交付要求/验收标准自查，列出你确认过的检查点）',
    '',
    '## 复现方式与期望',
    '- 复现：在你的工作目录内重跑上一轮测试命令，记录改动前后的输出与退出码；',
    '- 期望：每条不符项对应一个可验证结果；证据用工作区相对路径（插件会补 sha256/bytes）；',
    `- 上一轮摘要（不要重复已完成的工作）：${priorSummary !== '' ? priorSummary : '（无摘要）'}`,
    '',
    '## 清单（重试边界）',
    '- 只改与不符项相关的文件；不扩大范围、不顺手重构、不新增需求外机制；',
    '- 测试必须真跑：每条 tests 项 cmd 非空 + exit 整数（可带 output ≤4000 字）；',
    '- 证据至少 1 条（path+sha256+bytes）；说不清"我改了/我测了"的不算完成。',
    `- attempt 证据归档路径惯例：\`.superagent/tmp/<batch>-attemptN/\`（本工单第 ${attempt} 次尝试的日志/截图/对比输出放这里，便于总管复查）。`,
    '',
    '## 产出格式',
    '- `superagent_report({state:"done", summary:"≤600 字：改了哪些文件 + 测试命令与结果 + 风险", files:[…], tests:[{cmd,exit}], evidence:["相对路径…"]})`',
    '- 仍卡住 ⇒ `superagent_report({state:"failed"|"blocked", summary:"卡在哪 + 已试过什么 + 需要什么"})`；⛔ 不问用户、不静默长调试。',
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// I3 T1 压缩指令（总管）
// ---------------------------------------------------------------------------

/**
 * I3：approve 后（链状态已更新）⇒ 注入总管「T1 压缩指令 + 窗口卡」。
 *
 * @param {{chain?: object, ticket?: object, windowCard?: string, nextTicketId?: string,
 *   action?: string, memory?: object, managerContext?: object}} [input]
 * @returns {string}
 */
export function buildCompressInstruction(input = {}) {
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const ticket = input.ticket !== null && typeof input.ticket === 'object' ? input.ticket : {}
  const memory = input.memory !== null && typeof input.memory === 'object' ? input.memory : {}
  const windowCount = Array.isArray(memory.window) ? memory.window.length : 0
  const historyCount = list(memory.history).length
  const windowCard = typeof input.windowCard === 'string' && input.windowCard !== '' ? input.windowCard : buildWindowCard(memory)
  // 早期版本 R2 / M2：一链一总管上下文阈值兜底小节（可选；
  // 缺省/空 ⇒ 不追加，旧调用输出逐字不变）。
  const managerContextSection = input.managerContext !== null && typeof input.managerContext === 'object'
    ? managerContextSectionOf(input.managerContext)
    : ''
  const lines = [
    `[代码自动注入] 【T1 压缩指令】链状态已更新：${chainPointer(chain)}`,
    '',
    '## 下一步动作',
    '- **压缩执行已上移到秘书(root) 根会话**：插件已注入「请秘书调 superagent_compress」指令（`delegatedTo:lead`，幂等键去重）；你（总管会话）**不要再调用** `superagent_compress`（子会话无宿主 SessionStore，会报 cannot append outside a SessionStore）。',
    '- 你的动作：核对窗口卡 + 本环补漏上报裁定是否齐全（有效项已进链终态报告「补漏上报」段、驳回项已写理由），按产出格式回报一行；压缩本身由根会话执行（插件不伪造成功）。',
    '',
    '## 输入指针',
    `- 刚通过审阅的工单：${ticketPointer(ticket)}`,
    `- 链：${chainPointer(chain)}`,
    `- 下一环：${text(input.nextTicketId, input.action === 'done' ? '（本链已完成，无下一环）' : '（待派发）')}`,
    `- 窗口：最近 ${windowCount}/3 条；更早 ${historyCount} 条只留工单号`,
    '',
    '## 清单（压缩口径）',
    '- 先确认本环新识别的 gap+followup 已由你逐条裁定并写进审阅意见（有效 ⇒ 补漏上报段；无效 ⇒ 驳回写理由）；⛔ 不再新增/写 followups 账本（已随 E3 归档删除，只读历史在 `归档/<date>/followups-*.json`）；',
    '- 压缩前确认窗口卡 3 条与链指针完整（缺则先补）；',
    '- 只保留最近 3 个任务的摘要/文件/证据；更早只留工单号/结论/证据指针；',
    '- 链被重规划/重建（I4）时窗口重置；不是每推进一环都重置；',
    '- 压缩失败/未确认只记录，不阻断下一环。',
    ...(managerContextSection === '' ? [] : ['', managerContextSection]),
    '',
    '## 产出格式',
    `- 回报一行：\`T1 窗口重建｜链 ${text(chain.id, '（链号）')}｜窗口 ${windowCount}/3｜历史 ${historyCount} 条｜未决项：…\`；`,
    '- 压缩由秘书根会话执行（delegatedTo:lead）⇒ 你只回报窗口/未决项，⛔ 不要声称"压缩完成"（插件不伪造成功，结果以根会话报告为准）。',
    '',
    windowCard,
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 下一环任务卡尾部（执行者）
// ---------------------------------------------------------------------------

/**
 * 下一环任务卡尾部：上一环结果摘要 / 审阅结论 / 窗口卡指针（轻量，不复制全文）。
 *
 * @param {{chain?: object, prevTicket?: object, review?: object, windowCard?: string, nextTicketId?: string}} [input]
 * @returns {string}
 */
export function buildNextTaskCardSuffix(input = {}) {
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const prev = input.prevTicket !== null && typeof input.prevTicket === 'object' ? input.prevTicket : {}
  const review = input.review !== null && typeof input.review === 'object' ? input.review : {}
  const memory = chain.managerMemory !== null && typeof chain.managerMemory === 'object' ? chain.managerMemory : {}
  const windowCount = Array.isArray(memory.window) ? memory.window.length : 0
  const lines = [
    '',
    // 注入来源标记：下一环任务卡尾部＝链驱动代码注入。
    '[代码自动注入] ## 上一环交接（总管已审阅通过）',
    `- 上一环：${ticketPointer(prev)}｜审阅：${text(review.state, 'approved')} ${text(review.decidedAt, '')}`.trim(),
    // 注入来源标记：结果摘要由上一环执行者报告转述 ⇒ `[子agent反馈]`。
    `${INJECTION_SOURCE_MARKS.subagent} 上一环结果摘要（执行者报告转述）：`,
    `- 结果摘要：${clip(text(prev.result?.summary, '（无摘要）'), 300)}`,
    `- 你的边界：只做本工单；窗口卡只给指针（链 ${text(chain.id, '（无）')} 的记忆窗口 ${windowCount}/3 条在链账本里），不引用未落入证据的细节。`,
    '',
    '## 下一步动作',
    `按任务卡上文完成本工单（${text(input.nextTicketId, '本环')}），完成后跑测试并用 superagent_report(state="done", tests=[{cmd,exit}], evidence=[…]) 交回。`,
    '',
    '## 输入指针',
    `- 链：${chainPointer(chain)}｜本环工单见任务卡标题`,
    `- 上一环证据/结果：superagent_ticket_show {id:"${text(prev.id, 'T-…')}"}`,
    '- 发现新待后续 ⇒ 带证据（file:line/sha/复现）写进 report.suggestions[] 走补漏上报；report.nextSteps 只作建议，由秘书审核后加批（指令口吻条目不作为工作项）。',
    '',
    '## 清单（本环硬要求）',
    '- 先读任务卡与来源小节，再动手；测试必须真跑（cmd+exit），证据 path+sha256+bytes；',
    '- 不越界：只改本工单范围；不改插件/配置；不自动合并。',
    // 文件锁机制 W4（[按要求]）：派单前查锁。只增第 3 条，⛔ 改既有两条。
    '- 派单前查锁：`write-lock status --files <目标文件>`；已被他链持锁 ⇒ 本环排队或改环序（⛔ 硬抢）。',
    '',
    '## 产出格式',
    '- `superagent_report({state:"done", summary:"≤600 字", files:[…], tests:[{cmd,exit}], evidence:[…]})`；卡住 ⇒ state="failed"|"blocked" + 具体问题。',
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// I4 链重建 / 记忆窗口重置（总管）
// ---------------------------------------------------------------------------

/**
 * I4：链新建/重规划 ⇒ 总管「记忆窗口已重置 + 新链上下文」。
 *
 * @param {{chain?: object, reason?: string, newChainContext?: string, memory?: object}} [input]
 * @returns {string}
 */
export function buildWindowResetPrompt(input = {}) {
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const reason = text(input.reason, 'created')
  const memory = input.memory !== null && typeof input.memory === 'object' ? input.memory : {}
  const ticketIds = list(chain.ticketIds)
  const chainId = text(chain.id, '（未知链号）')
  const lines = [
    `[代码自动注入] 【链更新｜记忆窗口已重置】${chainPointer(chain)}（原因：${reason}）`,
    '',
    '## 下一步动作',
    '按新链上下文排链/继续：逐环派执行者；总管记忆窗口已清空，只依赖本提示 + 之后每环的窗口卡 + 工单/证据指针。',
    '',
    '## 输入指针',
    `- 新链：${chainId} · ${clip(text(chain.title, '（未命名链）'), 120)}`,
    `- 任务数：${Array.isArray(chain.tasks) ? chain.tasks.length : 0}｜已建工单：${ticketIds.join('、') || '（无）'}`,
    `- 来源/排链工单：${text(chain.parentAssignmentTicketId, '（无）')}`,
    `- 新链上下文：${clip(text(input.newChainContext, text(chain.delivery, '（见排链工单）')), 600)}`,
    `- 窗口重置时间：${text(memory.resetAt, '（刚刚）')}`,
    '',
    '## 清单（重置口径）',
    '- 链被新建/重规划才重置窗口；**不是**每推进一环都重置；',
    '- 不引用旧链/窗口外细节；追问先查工单与证据；',
    '- 每环固定流程：执行者自测 → 总管审阅 → 更新链状态 → 压缩记忆（只留最近 3）→ 下一环。',
    '',
    '## 产出格式',
    `- 排链/续跑完成回一行：\`链 ${chainId}｜n 步｜首单 <ticketId>\`；有口径问题交秘书（写问题+选项+推荐）。`,
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// I5 链结束（总管 + 秘书）
// ---------------------------------------------------------------------------

/** 链状态汇总行（每环工单+状态）。 */
function chainTicketRows(chain, ticketRows) {
  const ids = list(chain?.ticketIds)
  const rows = []
  for (const id of ids) {
    let status = 'unknown'
    if (Array.isArray(ticketRows)) {
      const found = ticketRows.find((row) => row !== null && typeof row === 'object' && row.id === id)
      if (found && typeof found.status === 'string') status = found.status
    }
    rows.push(`${id}:${status}`)
  }
  return rows
}

/**
 * I5a：链结束 ⇒ 总管交接 + T1 清理。
 * @param {{chain?: object, summary?: object, tickets?: object[], cleanup?: object}} [input]
 * @returns {string}
 */
export function buildChainEndedForManager(input = {}) {
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const summary = input.summary !== null && typeof input.summary === 'object' ? input.summary : {}
  const cleanup = input.cleanup !== null && typeof input.cleanup === 'object' ? input.cleanup : {}
  const rows = chainTicketRows(chain, input.tickets)
  const chainId = text(chain.id, '（未知链号）')
  const lines = [
    `[代码自动注入] 【链结束｜总管交接】${chainPointer(chain)}`,
    '',
    '## 下一步动作',
    '0) 本链补漏上报已由你的审阅裁定 + 链终态报告「补漏上报」段承担（followups 账本已随 F9-E E3 归档删除，⛔ 不再 triage/迁移/新增 followup）；1) 产出链交接摘要（链号/终态/每环工单+结果指针/未决项/待你裁定）；2) 用 send_message 发秘书；3) **T1 里程碑压缩已转派秘书(root) 根会话**（插件注入，见 delegatedTo:lead；子会话无 SessionStore，⛔ 不要在本会话调 superagent_compress）；4) 同会话/同名 manager 保留复用于下一条链。',
    '',
    '## 输入指针',
    `- 链：${chainId}｜终态 ${text(chain.status, 'unknown')}`,
    `- 每环工单：${rows.join('、') || '（无）'}`,
    `- cleanup 账本：chain.cleanup（mode=${text(summary.mode, text(input.cleanup?.mode, 'T1-compress'))}｜done=${scalar(summary.done, '?')}｜failed=${scalar(summary.failed, '?')}）`,
    '',
    '## 清单（交接与清理）',
    '- 交接摘要必含：链号/终态/每环工单+结果指针/未决项/待你裁定；',
    '- 清理后不引用已清理细节；秘书追问先查工单/证据指针；',
    '- 未决项交秘书汇总给用户，不自己找用户。',
    '',
    '## 产出格式',
    `- send_message 给秘书：\`链 ${chainId}｜<终态>｜每环 <工单号>:<状态>｜未决项：…｜待你裁定：…\`；压缩由秘书根会话执行（delegatedTo:lead，⛔ 不声称"压缩完成"）。`,
  ]
  return lines.join('\n')
}

/**
 * I5b：链结束 ⇒ 秘书「链摘要 + 用户侧交付口径」。
 * C4 / 2026-12-01（scope 三件套）：审阅上移到 **scope 收口**（Q12 扩对象）——链终态不再要求 lead 逐证据审，
 * 文案改为「链已交付，等 scope 收口审阅」（scope 已收口 ⇒ 按 Q12 裁决交付）；⛔ 不新增每链独立审阅。
 * @param {{chain?: object, summary?: object, tickets?: object[], cleanup?: object}} [input]
 * @returns {string}
 */
export function buildChainEndedForSecretary(input = {}) {
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const summary = input.summary !== null && typeof input.summary === 'object' ? input.summary : {}
  const cleanup = input.cleanup !== null && typeof input.cleanup === 'object' ? input.cleanup : {}
  const rows = chainTicketRows(chain, input.tickets)
  const chainId = text(chain.id, '（未知链号）')
  const lines = [
    `[代码自动注入] 【链结束｜秘书交接】${chainPointer(chain)}`,
    '',
    '## 下一步动作',
    '0) **链已交付，等 scope 收口审阅**（scope 已收口时按 Q12 裁决交付；reject/conditional 先按审核意见处理，⛔ 不抢跑交付）；1) 按七段交付用户：结果 / 已实现（逐条对应需求+证据）/ 未实现或不一致 / 推断与不知道 / 判断过程 / 遗留与风险 / 验证动作清单。',
    '',
    '## 输入指针',
    `- 链：${chainId}｜终态 ${text(chain.status, 'unknown')}｜每环：${rows.join('、') || '（无）'}`,
    `- 每环证据：按工单号 superagent_ticket_show / 看板；总管交接摘要（若已收到）`,
    `- scope 收口：摘要/验收契约/交付物指针见 superagent_scope_list（scope 级单一来源）；Q12 裁决卡见 superagent_scope_archive 返回体「review/verdictCard」+ 审计事件（lead 只收摘要+裁决，⛔ 不逐链读原始证据）`,
    `- 账本：chain.cleanup（compressed=${text(input.cleanup?.compressed, 'requested')}）；补漏上报清单见链终态完成报告「⑩ 补漏上报」段（followups 账本已随 F9-E E3 归档删除）`,
    '',
    '## 清单（终审）',
    '- 不转述未核实的进度：只用工单/证据/事件；',
    '- scope 收口：交付摘要 + 验收契约 + Q12 裁决卡（verdict pass|conditional|fail / claims / 未实现 / 风险 / lead 建议）→ 由秘书决定交付/打回/上抛；',
    '- 有未决项 ⇒ 列「待确认清单表」（问题 + 我的推荐）；**待你裁定单独一区**（是/否/选项），不与普通待办混排；',
    '- 不替用户做放行/合并决定。',
    '',
    '## 产出格式',
    `- 用户交付七段 + 一句：\`链 ${chainId} <终态>：n 环（done=x / failed=y）\` + scope 收口裁决（pass/conditional/fail）+ 「待你裁定」表。`,
  ]
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// I6 失败上抛（总管/秘书）
// ---------------------------------------------------------------------------

/**
 * I6：失败/阻塞（执行者 failed、审阅超限、注入失败等）⇒ 「状态已更新」确认 + 上抛。
 * @param {{ticket?: object, chain?: object, reason?: string, stateUpdated?: boolean,
 *   chainStatus?: string, role?: 'manager'|'secretary'}} [input]
 * @returns {string}
 */
export function buildFailureEscalation(input = {}) {
  const ticket = input.ticket !== null && typeof input.ticket === 'object' ? input.ticket : {}
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const role = input.role === 'secretary' ? '秘书' : '总管'
  const reason = text(input.reason, 'failed')
  const stateUpdated = input.stateUpdated !== false
  const chainStatus = text(input.chainStatus, text(chain.status, 'unknown'))
  return [
    `[代码自动注入] 【失败上抛｜${role}】${ticketPointer(ticket)}（原因：${reason}）`,
    '',
    '## 下一步动作',
    stateUpdated
      ? `状态已更新：工单 ${text(ticket.status, 'unknown')}｜链 ${text(chain.id, '（无链）')} ${chainStatus}。请据此决定：打回 / 重派 / 收窄范围 / 停链；**只有白名单 5 类（安装/重启/发布、不可逆数据操作、格式机制变更、方向性裁定、树合并/提交）**才汇总成待确认清单交秘书，其余自行处置并留依据。`
      : `状态更新失败或未能落账：请先补记状态（工单 needs_you(+reason)、链 needs_you/paused），再决定打回/重派/收窄/停链。`,
    '',
    '## 输入指针',
    `- 工单：${text(ticket.id, '（未知）')}｜status=${text(ticket.status, 'unknown')}｜attempts=${Array.isArray(ticket.attempts) ? ticket.attempts.length : 0}`,
    // 注入来源标记：错误文本由失败方报告转述 ⇒ `[子agent反馈]`。
    `${INJECTION_SOURCE_MARKS.subagent} 以下错误文本为失败方报告转述：`,
    `- 错误：${clip(text(ticket.error, text(ticket.result?.summary, '（无错误文本）')), 400)}`,
    `- 链：${chainPointer(chain)}｜status=${chainStatus}｜needsYouReason=${text(chain.needsYouReason, '（无）')}｜pausedReason=${text(chain.pausedReason, '（无）')}`,
    '',
    '## 清单（上抛口径）',
    '- 先诊断（读证据/复现）再决定；⛔ 原样重跑、⛔ 无限重试；',
    '- 状态必须先落账再上抛（"只口头报错、不落状态"= 违规）；',
    '- 说清：失败原因 / 已试过什么 / 选项 / 推荐。',
    '',
    '## 产出格式',
    `- 一行：\`${stateUpdated ? '状态已更新' : '状态未落账'}｜原因 ${reason}｜下一步 <重派|打回|停链|问用户>\`。`,
  ].join('\n')
}

// ---------------------------------------------------------------------------
// IGATE 安装审批门：环结束需安装 ⇒ 注入秘书「安装请求」（五要素+重启）
// ---------------------------------------------------------------------------

/**
 * 早期版本 / 0.6.27：安装审批门注入给**秘书**的「安装请求」。
 * 用户硬规则（执行口径 §5c）：到安装点必须先报 版本 / 包路径 / sha16 / 回退件 / 影响面（是否需重启），
 * 等按用户要求再动；⛔ 不自动安装/重启、不跳过批准推进。
 *
 * @param {{chain?:object, ticket?:object, gate?:object, request?:object}} [input]
 * @returns {string}
 */
export function buildInstallRequestMessage(input = {}) {
  const chain = input.chain !== null && typeof input.chain === 'object' ? input.chain : {}
  const ticket = input.ticket !== null && typeof input.ticket === 'object' ? input.ticket : {}
  const gate = input.gate !== null && typeof input.gate === 'object' ? input.gate : {}
  const request = input.request !== null && typeof input.request === 'object'
    ? input.request
    : (gate.request !== null && typeof gate.request === 'object' ? gate.request : {})
  const chainId = text(chain.id, '（未知链号）')
  const ticketId = text(ticket.id, text(gate.ticketId, '（未知工单）'))
  const restart = request.restartNeeded === true ? '需要重启 DSH' : '不需要重启（见影响面）'
  const lines = [
    `[代码自动注入] 【安装请求｜等待用户批准】${chainId} · ${ticketId}`,
    '',
    '## 下一步动作',
    '1) 把本安装请求按「待确认清单表」报用户，**等用户明确批准**；',
    '2) 用户批准后由你执行安装（固化脚本 `tools/install-plugin.mjs`），并按需重启 DSH；',
    `3) 安装+重启完成后调 \`superagent_chain_start({id:"${chainId}", installApproval:{by:"<你的会话id>", note:"已安装 <版本> 并重启"}})\` 恢复链；链会从当前环继续推进。`,
    '⛔ 不得自动安装/重启，不得跳过批准直接 chain_start（会被安装门拒绝）。',
    '',
    '## 安装请求（五要素）',
    `- 版本：${text(request.version, '（未提供）')}`,
    `- 包路径：${text(request.packagePath, '（未提供）')}`,
    `- sha16：${text(request.sha16, '（未提供）')}`,
    `- 回退件：${text(request.rollback, '（未提供）')}`,
    `- 影响面：${text(request.impact, '（未提供）')}`,
    `- 是否需重启：${restart}`,
    '',
    '## 输入指针',
    `- 链：${chainPointer(chain)}｜pausedReason=${text(chain.pausedReason, 'awaiting-install-approval')}｜installGate=${text(gate.state, 'pending')}@${text(gate.requestedAt, '?')}`,
    `- 当前环工单：${ticketPointer(ticket)}｜已 done（审阅已通过）`,
    `- 账本字段：\`chain.installGate={state,request,requestedAt,ticketId}\`；安装后清除记 \`state:"approved",clearedAt,approvedBy\``,
    '',
    '## 清单（批准前必核）',
    '- 五要素齐全（版本/包路径/sha16/回退件/影响面+是否需重启）；',
    '- 回退件真实存在且未改动；影响面写清会替换哪些 bundle/是否需要重启；',
    '- 用户明确说「批/安装」才动作；沉默≠同意（需追问）。',
    '',
    '## 产出格式',
    `- 给用户：\`安装请求｜版本 <v>｜sha16 <…>｜回退 <…>｜影响面 <…>｜需重启 <是/否>｜等你批准\`；批准并安装后回：\`已安装 <v> 并重启，恢复链 ${chainId}\`。`,
  ]
  return lines.join('\n')
}
