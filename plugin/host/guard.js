/**
 * guard.js — M2 前台等待禁止（融合 dsh-plugin-sleep-not-permitted 的核心规则）。
 *
 * 用 `ctx.tools.guard(fn)` 注册一条**同步**拒绝门禁（项目计划 §5.10 / 实现稿 §5.10）：
 * - 等待型 shell 命令（sleep / wait / tail -f / watch / 无 -c 的 ping / yes /
 * 无限循环 / 跟随日志）→ 拒绝，并给出"改后台作业"的可执行提示；
 * - 阻塞等待工具（`wait_agent`、`job_output({wait:true})`）→ **一律拒绝**
 *   （`maxBlockingWaitMs: 0`；按用户要求"前台等待代码级禁止"）；
 * - 必须后台的工具（`workflow`）→ 前台拒绝；前台 `terminal_send` → 拒绝（submit:false 除外）；
 * 前台 shell 显式请求超时 > `foregroundTimeoutBudgetMs` → 拒绝；
 * - 轮询：同一命令在窗口内重复超过阈值 → 拒绝（教它包成后台作业）。
 * 原则：前台随时能接新消息——任何任务都后台/后台子代理启动，完成靠通知回来。
 *
 * 参考实现（只读）：dsh-plugin-sleep-not-permitted v0.4.0 `lib/index.js`（MIT，见 THIRD_PARTY_NOTICES.md）
 * 与 `lib/detect.js`（命令位置/引号/heredoc 规则、wrappers、轮询窗口）。本文件是
 * **零 `@deepseek-ai/*` import 的独立实现**，不依赖第三方插件；两者在 M4 之前可同时
 * 生效（都拒绝 = 兼容），M4 验收后按项目计划卸载 sleep 插件。
 *
 * `installForegroundGuard(ctx, opts)` 返回 disposer；`enabled:false`/服务缺失时返回
 * 空 disposer，不抛。`createForegroundGuard(opts)` 供单测直接拿 guard 函数。
 *
 * 早期版本 R2：另导出**执行者面后台禁令** `createWorkerBackgroundBanGuard()`
 * （参数级 `run_in_background:true` 即拒；HOST-09 workaround）——由 `decorate.js#buildGuard` 只在
 * worker 面安装，秘书/总管面不装；不并入 `DEFAULT_GUARD_OPTIONS`/`createForegroundGuard`（既有规则不动）。
 */

import { trace } from './trace.js'

/** 默认工具面（与 sleep 插件默认一致）+ 可配置项。 */
export const DEFAULT_GUARD_OPTIONS = Object.freeze({
  enabled: true,
  tools: Object.freeze(['bash', 'pwsh', 'terminal_send']),
  // 前台阻塞等待：maxBlockingWaitMs=0 ⇒ 一律拒绝（按用户要求"代码级禁止等待"）。
  blockingTools: Object.freeze(['wait_agent']),
  blockingWaitFlagTools: Object.freeze(['job_output']),
  maxBlockingWaitMs: 0,
  // 早期版本：wait.noForegroundWait（默认 true=保持禁止；false=放行前台等待工具）。
  noForegroundWait: true,
  // 必须后台启动的工具（前台一律拒绝）。
  backgroundRequiredTools: Object.freeze(['workflow']),
  // 前台会等待提示符的终端工具（纯输入 submit:false 除外）。
  terminalForegroundTools: Object.freeze(['terminal_send']),
  // shell 工具：前台调用若显式请求超时 > 预算，要求改后台。
  foregroundTimeoutBudgetMs: 30000,
  antiPolling: true,
  pollRepeatThreshold: 3,
  pollWindowMs: 120000,
  exemptTools: Object.freeze([]),
  language: 'zh',
})

/** 内置规则 id（文档/配置可按 id 说明，未实现按 id 关闭）。 */
export const GUARD_RULE_IDS = Object.freeze([
  'sleep',
  'start-sleep',
  'sleep-nested-shell',
  'sleep-script',
  'wait',
  'wait-native',
  'read-host',
  'blocking-flag',
  'tail-follow',
  'watch',
  'ping-forever',
  'timeout-cmd',
  'yes',
  'infinite-loop',
  'follow-logs',
  'foreground-blocking-tool',
  'job-wait',
  'workflow-foreground',
  'long-foreground-shell',
  'terminal-foreground',
])

const RULE_LABELS = {
  sleep: 'sleep',
  'start-sleep': 'Start-Sleep',
  'sleep-nested-shell': 'sleep（嵌套 shell）',
  'sleep-script': 'sleep（脚本调用）',
  wait: 'wait',
  'wait-native': 'Wait-*',
  'read-host': 'Read-Host（等待输入）',
  'blocking-flag': '阻塞开关（-Wait）',
  'tail-follow': 'tail -f',
  watch: 'watch',
  'ping-forever': 'ping 等待',
  'timeout-cmd': 'timeout',
  yes: 'yes',
  'infinite-loop': '无限循环',
  'follow-logs': '跟随日志（-f）',
  'foreground-blocking-tool': '前台阻塞等待工具',
  'job-wait': '前台等待作业',
  'workflow-foreground': '前台工作流',
  'long-foreground-shell': '前台长命令',
  'terminal-foreground': '前台终端会话',
}

/** 出现在命令词前、但后面的词仍算命令位置的包装词。 */
const WRAPPERS = new Set([
  'sudo',
  'do',
  'then',
  'else',
  'elif',
  'if',
  'while',
  'until',
  'time',
  'exec',
  'command',
  'env',
  'nohup',
  'xargs',
  'nice',
  'stdbuf',
  'setsid',
  'unbuffer',
  'builtin',
  'eval',
  'timeout',
  'watch',
])

const ASSUMED_DEFAULT_WAIT_MS = 30000
const EXCERPT_MAX = 120
const POLL_KEY_MAX = 256

/** 把 heredoc 正文替换成等长空白（数据里的 sleep 不算命令）。 */
function maskHeredocBodies(text) {
  const lines = text.split('\n')
  const out = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    out.push(line)
    const start = /<<(-?)\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][\w]*))/.exec(line)
    if (start === null) {
      index += 1
      continue
    }
    const stripTabs = start[1] === '-'
    const delimiter = start[2] ?? start[3] ?? start[4]
    index += 1
    while (index < lines.length) {
      const body = lines[index]
      const candidate = stripTabs ? body.replace(/^\t+/, '') : body
      if (candidate === delimiter) {
        out.push(body)
        break
      }
      out.push(' '.repeat(body.length))
      index += 1
    }
    index += 1
  }
  return out.join('\n')
}

/** 逐字符标记引号区域（1 = 处于引号内），反斜杠转义不关闭引号。 */
function buildQuoteMask(text) {
  const mask = new Uint8Array(text.length)
  let quote = null
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (escaped) {
      if (quote !== null) mask[i] = 1
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      if (quote !== null) mask[i] = 1
      continue
    }
    if (quote !== null) {
      mask[i] = 1
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      mask[i] = 1
    }
  }
  return mask
}

/** 从 index 处的命令词向前判断是否处于命令位置（行首/分隔符/包装词/包装词参数之后）。 */
function atCommandPosition(text, mask, index) {
  let j = index - 1
  for (;;) {
    while (j >= 0 && (text[j] === ' ' || text[j] === '\t' || text[j] === '\r')) j -= 1
    if (j < 0) return true
    const prev = text[j]
    if (prev === ';' || prev === '|' || prev === '&' || prev === '(' || prev === '{' || prev === '\n') return true
    // 读前一个词
    let end = j
    while (j >= 0 && /[A-Za-z0-9_.\-=]/.test(text[j]) && mask[j] === 0) j -= 1
    const word = text.slice(j + 1, end + 1)
    if (word === '') return false
    if (WRAPPERS.has(word)) return true
    if (/^\d+$/.test(word) || word.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      // 包装词的参数（timeout 30 sleep / env X=1 sleep / sudo -u root sleep 的 -u）
      continue
    }
    return false
  }
}

/** 提取（未被引号遮蔽的）词 token：{ word, index }；包含 `-f` 这类选项 token。 */
function wordsOutsideQuotes(text, mask) {
  const words = []
  const regexp = /[A-Za-z_][A-Za-z0-9_.-]*|--?[A-Za-z][A-Za-z-]*/g
  let match
  while ((match = regexp.exec(text)) !== null) {
    if (mask[match.index] === 1) continue
    words.push({ word: match[0], index: match.index })
  }
  return words
}

/** 截取命令片段作为拒绝理由里的引用。 */
function excerptOf(command) {
  const flat = command.replace(/\s+/g, ' ').trim()
  return flat.length > EXCERPT_MAX ? `${flat.slice(0, EXCERPT_MAX - 1)}…` : flat
}

/** 递归检测嵌套 shell 载荷（bash -c "..."）。 */
function detectNestedShell(command, depth) {
  if (depth > 2) return undefined
  const regexp = /\b(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd)(?:\.exe)?\s+(?:(?:-[A-Za-z-]+|\/[A-Za-z-]+)\s+)*[\/-][A-Za-z]*c[A-Za-z]*\s+(["'])([\s\S]*?)\1/g
  let match
  while ((match = regexp.exec(command)) !== null) {
    const payload = match[2]
    const masked = maskHeredocBodies(payload)
    const inner = detectWaitRule(masked, depth + 1)
    if (inner !== undefined) return { ruleId: 'sleep-nested-shell', label: RULE_LABELS['sleep-nested-shell'], excerpt: excerptOf(payload) }
  }
  return undefined
}

/** 规则扫描（纯函数；返回第一条命中）。 */
function detectWaitRule(command, depth = 0) {
  const masked = maskHeredocBodies(command)
  const mask = buildQuoteMask(masked)
  const words = wordsOutsideQuotes(masked, mask)

  // 规则优先：无限循环 → 跟随日志 → 嵌套 shell → 脚本 sleep → 原生命令等待
  if (
    /\bwhile\s+(?:true|:|1)\b/.test(masked.replace(/"[^"]*"|'[^']*'/g, ' "" ')) ||
    /\bwhile\s*\(\s*(?:true|1)\s*\)/.test(masked.replace(/"[^"]*"|'[^']*'/g, ' "" ')) ||
    /\bfor\s*\(\s*;\s*;\s*\)/.test(masked.replace(/"[^"]*"|'[^']*'/g, ' "" ')) ||
    /\buntil\s+false\b/.test(masked.replace(/"[^"]*"|'[^']*'/g, ' "" '))
  ) {
    return { ruleId: 'infinite-loop', label: RULE_LABELS['infinite-loop'], excerpt: excerptOf(command) }
  }
  if (/\b(?:docker|podman|nerdctl)\s+logs\b[^\n;|&]*(?:^|\s)-f\b|\bjournalctl\b[^\n;|&]*(?:^|\s)-f\b|\bkubectl\s+logs\b[^\n;|&]*(?:^|\s)-f\b/.test(masked)) {
    return { ruleId: 'follow-logs', label: RULE_LABELS['follow-logs'], excerpt: excerptOf(command) }
  }
  const nested = detectNestedShell(command, depth)
  if (nested !== undefined) return nested
  if (/\b(?:time|asyncio)\.sleep\s*\(/.test(masked)) {
    return { ruleId: 'sleep-script', label: RULE_LABELS['sleep-script'], excerpt: excerptOf(command) }
  }

  for (let i = 0; i < words.length; i += 1) {
    const { word } = words[i]
    const lw = word.toLowerCase()
    if (!atCommandPosition(masked, mask, words[i].index)) {
      // 阻塞开关（-Wait）不是命令词，但同样会把前台冻住：扫一遍所有 token。
      if (lw === '-wait' || lw === '--wait') {
        return { ruleId: 'blocking-flag', label: RULE_LABELS['blocking-flag'], excerpt: excerptOf(command) }
      }
      continue
    }
    if (lw === 'sleep' || lw === 'start-sleep') {
      return { ruleId: lw === 'start-sleep' ? 'start-sleep' : 'sleep', label: RULE_LABELS[lw === 'start-sleep' ? 'start-sleep' : 'sleep'], excerpt: excerptOf(command) }
    }
    if (lw === 'wait') return { ruleId: 'wait', label: RULE_LABELS.wait, excerpt: excerptOf(command) }
    if (lw === 'wait-process' || lw === 'wait-event' || lw === 'wait-job' || lw === 'wait-input' || lw === 'wait-debugger') {
      return { ruleId: 'wait-native', label: RULE_LABELS['wait-native'], excerpt: excerptOf(command) }
    }
    if (lw === 'read-host') return { ruleId: 'read-host', label: RULE_LABELS['read-host'], excerpt: excerptOf(command) }
    if (lw === 'timeout') {
      // `timeout /t 5`（cmd 等待）与 `timeout 5 <cmd>`（GNU 前台限时）都算前台等待。
      // 注意 `/t` 与纯数字不会被 token 化，所以直接看命令词后面的原文。
      const after = masked.slice(words[i].index + word.length)
      if (/^\s*(?:\/t\b|\d)/i.test(after)) {
        return { ruleId: 'timeout-cmd', label: RULE_LABELS['timeout-cmd'], excerpt: excerptOf(command) }
      }
    }
    if (word === 'tail') {
      const rest = words.slice(i + 1).map((token) => token.word)
      if (rest.some((token) => /^-{1,2}(?:[A-Za-z]*f[A-Za-z]*|follow)(?:=.*)?$/.test(token))) {
        return { ruleId: 'tail-follow', label: RULE_LABELS['tail-follow'], excerpt: excerptOf(command) }
      }
    }
    if (lw === 'watch') return { ruleId: 'watch', label: RULE_LABELS.watch, excerpt: excerptOf(command) }
    if (lw === 'ping') {
      const rest = words.slice(i + 1).map((token) => token.word)
      const bounded = rest.includes('-c') || rest.some((token) => /^-c\d+/.test(token))
      if (!bounded) return { ruleId: 'ping-forever', label: RULE_LABELS['ping-forever'], excerpt: excerptOf(command) }
    }
    if (lw === 'yes') return { ruleId: 'yes', label: RULE_LABELS.yes, excerpt: excerptOf(command) }
  }
  return undefined
}

/**
 * 纯函数：判断一条 shell 命令是否属于"前台等待"。
 * @param {string} command
 * @returns {undefined | { ruleId: string, label: string, excerpt: string }}
 */
export function detectForegroundWait(command) {
  try {
    if (typeof command !== 'string' || command.trim() === '') return undefined
    return detectWaitRule(command, 0)
  } catch {
    return undefined
  }
}

/** 取工具调用请求的阻塞时长（毫秒）；缺省按 30s。 */
function requestedWaitMs(args) {
  const raw = args?.timeout_ms ?? args?.timeoutMs
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw
  return ASSUMED_DEFAULT_WAIT_MS
}

/** 从工具参数里取命令文本。 */
function extractCommand(args) {
  if (typeof args?.command === 'string') return args.command
  if (typeof args?.text === 'string') return args.text
  return undefined
}

/** 按工具给"改后台"的可复制重试形态。 */
function retrySkeleton(toolName, command) {
  const quoted = JSON.stringify(command.length > 160 ? `${command.slice(0, 159)}…` : command)
  if (toolName === 'bash') return `bash({ command: ${quoted}, description: <原描述>, run_in_background: true })`
  if (toolName === 'pwsh') return `pwsh({ command: ${quoted}, description: <原描述>, run_in_background: true })`
  if (toolName === 'terminal_send') return `terminal_send({ sessionId: <原 sessionId>, text: ${quoted}, run_in_background: true })`
  return `${toolName}(<原参数>, run_in_background: true)`
}

/** 拒绝理由：等待型命令。 */
function denyCommand(toolName, hit, command) {
  return `前台等待被拒绝（${hit.label}）：\`${hit.excerpt}\` 在前台会冻住整个会话。请改成后台作业：${retrySkeleton(toolName, command)}，然后结束本轮等完成通知；不要用 sleep 或轮询代替等待。`
}

/** 拒绝理由：阻塞等待工具超预算。 */
function denyBlockingWait(toolName, requestedMs, budgetMs) {
  const budget = budgetMs === 0 ? '当前配置为 0（一律拒绝前台阻塞等待）' : `预算 ${budgetMs}ms`
  return `前台阻塞等待已被代码级禁止（${toolName}）：请求等待 ${requestedMs}ms，${budget}。规则：任何任务都用后台启动——作业用 run_in_background:true，独立长活用后台子代理（subagent）；启动后结束本轮，完成通知会自动回来，不要用等待/轮询把前台占住（前台要随时能接新消息）。`
}

/** 拒绝理由：该工具必须后台启动。 */
function denyBackgroundRequired(toolName) {
  return `前台启动被拒绝（${toolName}）：该工具在前台会阻塞本轮。请加 run_in_background: true 后台启动，结束本轮等完成通知再继续（前台要随时能接新消息）。`
}

/**
 * 早期版本 R2
 *
 * **执行者面后台禁令**（HOST-09 workaround）——参数级：任意工具 `arguments.run_in_background === true`
 * 一律拒绝；manager/lead（秘书/总管）面**不装**本规则（本模块只导出，不并入 DEFAULT_GUARD_OPTIONS）。
 *
 * 为什么参数级、不按工具名单：宿主未来新增带 `run_in_background` 的工具自动纳入（fail-closed），
 * 不需要维护第二份名单；代价是未来若执行者面出现"必须后台"的工具会被拒（当前没有，变更时再评估）。
 * 为什么只拦执行者面：子会话后台 job 在回合结束/轮换归档时被宿主 teardown（HOST-09），长命令必须
 * 登记 `superagent_longrun_host`（由 lead/root 名下 job 执行并保活）或短命令前台跑完；
 * 总管/秘书是长期会话，后台能力不受影响。
 *
 * ⚠️ 属宿主限制 workaround（HOST-09）——DSH 提供子会话后台作业保活/可枚举能力后移除本规则。
 */
export const WORKER_BACKGROUND_BAN_PREFIX = '执行者面后台启动被拒绝（HOST-09）'

/**
 * 执行者面后台禁令的拒绝文案（固定前缀 + 稳定字段顺序；`tools.guard` 只有 string 通道，⛔ 不新造事件/错误码）。
 * @param {string} toolName
 * @returns {string}
 */
export function workerBackgroundBanReason(toolName) {
  const name = typeof toolName === 'string' && toolName !== '' ? toolName : 'tool'
  return `${WORKER_BACKGROUND_BAN_PREFIX}｜${name}｜改用 superagent_longrun_host 登记（命令+落盘指针+验收）｜短命令前台跑完`
}

/**
 * 创建**执行者面后台禁令** guard（纯函数、同步、永不抛；返回理由字符串或 undefined=放行）。
 *
 * 判据只有一条：`exec.arguments.run_in_background === true`。⛔ 不参与前台等待/超时/轮询判定
 * （既有 `createForegroundGuard` 规则一字节不改；本批不装完整 foreground guard）。
 *
 * @returns {(exec:any) => string|undefined}
 */
export function createWorkerBackgroundBanGuard() {
  return (exec) => {
    try {
      const args = exec?.arguments
      if (args === null || typeof args !== 'object') return undefined
      if (args.run_in_background !== true) return undefined
      return workerBackgroundBanReason(typeof exec?.name === 'string' ? exec.name : '')
    } catch (error) {
      // 门禁内部错误按"放行"处理（与 createForegroundGuard 的 fail-open 口径一致）。
      try { trace(`superagent: guard fail-open（worker-background-ban）tool=${typeof exec?.name === 'string' && exec.name !== '' ? exec.name : 'tool'} err=${String(error?.message ?? error).slice(0, 200)}`) } catch { /* 诊断不得影响激活 */ }
      return undefined
    }
  }
}

/** 拒绝理由：前台 terminal_send 会等待提示符。 */
function denyTerminalForeground(toolName) {
  return `前台终端等待被拒绝（${toolName}）：前台 terminal_send 会等提示符，把会话冻住。请加 run_in_background: true 后台执行；如果只是发送纯输入（不等输出），用 submit: false。`
}

/** 拒绝理由：前台 shell 请求了长超时。 */
function denyLongForeground(toolName, requestedMs, budgetMs) {
  return `前台长命令被拒绝（${toolName}）：请求超时 ${requestedMs}ms 超过前台预算 ${budgetMs}ms。请把该命令改成后台作业（run_in_background: true），结束本轮等完成通知；前台要随时能接新消息。`
}

/** 拒绝理由：轮询。 */
function denyPolling(toolName, excerpt, count, windowMs) {
  return `检测到轮询：同一条命令在 ${Math.round(windowMs / 1000)}s 内已出现 ${count} 次（\`${excerpt}\`）。不要用反复检查代替等待——把要等的事包成后台作业（run_in_background: true），结束后会收到通知。`
}

/**
 * 归一化配置（非法值 fail-soft 回落到默认，避免一个坏配置让门禁消失）。
 * @param {object} [raw]
 */
export function normalizeGuardOptions(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const asStrings = (value, fallback) =>
    Array.isArray(value) ? value.filter((item) => typeof item === 'string') : Array.isArray(fallback) ? [...fallback] : []
  const asNumber = (value, fallback, { min = 0, integer = false } = {}) => {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) return fallback
    return integer ? Math.floor(value) : value
  }
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : DEFAULT_GUARD_OPTIONS.enabled,
    tools: asStrings(input.tools, DEFAULT_GUARD_OPTIONS.tools),
    blockingTools: asStrings(input.blockingTools, DEFAULT_GUARD_OPTIONS.blockingTools),
    blockingWaitFlagTools: asStrings(input.blockingWaitFlagTools, DEFAULT_GUARD_OPTIONS.blockingWaitFlagTools),
    maxBlockingWaitMs: asNumber(input.maxBlockingWaitMs, DEFAULT_GUARD_OPTIONS.maxBlockingWaitMs),
    backgroundRequiredTools: asStrings(input.backgroundRequiredTools, DEFAULT_GUARD_OPTIONS.backgroundRequiredTools),
    terminalForegroundTools: asStrings(input.terminalForegroundTools, DEFAULT_GUARD_OPTIONS.terminalForegroundTools),
    foregroundTimeoutBudgetMs: asNumber(input.foregroundTimeoutBudgetMs, DEFAULT_GUARD_OPTIONS.foregroundTimeoutBudgetMs),
    antiPolling: typeof input.antiPolling === 'boolean' ? input.antiPolling : DEFAULT_GUARD_OPTIONS.antiPolling,
    pollRepeatThreshold: Math.max(2, asNumber(input.pollRepeatThreshold, DEFAULT_GUARD_OPTIONS.pollRepeatThreshold, { integer: true })),
    pollWindowMs: Math.max(1000, asNumber(input.pollWindowMs, DEFAULT_GUARD_OPTIONS.pollWindowMs)),
    exemptTools: asStrings(input.exemptTools, DEFAULT_GUARD_OPTIONS.exemptTools),
    language: typeof input.language === 'string' ? input.language : DEFAULT_GUARD_OPTIONS.language,
    // 早期版本：wait.noForegroundWait 透传（false ⇒ 放行前台等待工具）。
    noForegroundWait: typeof input.noForegroundWait === 'boolean' ? input.noForegroundWait : DEFAULT_GUARD_OPTIONS.noForegroundWait,
  }
}

/**
 * 创建 guard 函数（同步、永不抛；返回拒绝理由字符串或 undefined=放行）。
 * @param {object} [rawOptions]
 * @param {{ now?: () => number }} [deps]
 * @returns {{ guard: (exec: any) => string | undefined, options: object, resetPolling: () => void, pollState: Map<string, Map<string, number[]>> }}
 */
export function createForegroundGuard(rawOptions, deps = {}) {
  const options = normalizeGuardOptions(rawOptions)
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const tools = new Set(options.tools)
  const blockingTools = new Set(options.blockingTools)
  const blockingWaitFlagTools = new Set(options.blockingWaitFlagTools)
  const backgroundRequiredTools = new Set(options.backgroundRequiredTools)
  const terminalForegroundTools = new Set(options.terminalForegroundTools)
  const exemptTools = new Set(options.exemptTools)
  /** agent/session key -> normalized command -> timestamps */
  const pollState = new Map()

  function normalizeCommand(command) {
    return command.replace(/\s+/g, ' ').trim()
  }

  function pollKeyOf(exec) {
    const id = exec?.agent?.session?.id ?? exec?.agent?.id
    return typeof id === 'string' && id !== '' ? id : 'global'
  }

  /** 轮询判定（只有非等待型的普通命令会走到这里）。 */
  function pollingReason(exec, command) {
    if (!options.antiPolling) return undefined
    const normalized = normalizeCommand(command)
    if (normalized === '') return undefined
    const key = pollKeyOf(exec)
    let history = pollState.get(key)
    if (history === undefined) {
      history = new Map()
      pollState.set(key, history)
    }
    const at = now()
    const stamps = (history.get(normalized) ?? []).filter((stamp) => at - stamp <= options.pollWindowMs)
    if (stamps.length >= options.pollRepeatThreshold) {
      history.set(normalized, stamps)
      return denyPolling(exec?.name ?? 'tool', excerptOf(normalized), stamps.length, options.pollWindowMs)
    }
    stamps.push(at)
    history.set(normalized, stamps)
    if (history.size > POLL_KEY_MAX) {
      for (const [commandKey, list] of history) {
        const kept = list.filter((stamp) => at - stamp <= options.pollWindowMs)
        if (kept.length === 0) history.delete(commandKey)
        else history.set(commandKey, kept)
      }
    }
    return undefined
  }

  /** 同步门禁：返回拒绝理由（字符串）或 undefined（放行）。 */
  function guard(exec) {
    try {
      if (!options.enabled) return undefined
      const toolName = typeof exec?.name === 'string' ? exec.name : ''
      if (toolName === '' || exemptTools.has(toolName)) return undefined
      const args = exec?.arguments
      if (args === null || typeof args !== 'object') return undefined

      // 1) 阻塞等待型工具（wait_agent 等）：默认一律拒绝（wait.noForegroundWait=false 时放行）。
      if (options.noForegroundWait === false && (blockingTools.has(toolName) || blockingWaitFlagTools.has(toolName))) return undefined
      if (blockingTools.has(toolName)) {
        const requested = requestedWaitMs(args)
        if (options.maxBlockingWaitMs > 0 && requested <= options.maxBlockingWaitMs) return undefined
        return denyBlockingWait(toolName, requested, options.maxBlockingWaitMs)
      }
      if (blockingWaitFlagTools.has(toolName) && args.wait === true) {
        const requested = requestedWaitMs(args)
        if (options.maxBlockingWaitMs > 0 && requested <= options.maxBlockingWaitMs) return undefined
        return denyBlockingWait(toolName, requested, options.maxBlockingWaitMs)
      }

      // 2) 必须后台启动的工具（workflow 等）：前台直接拒绝。
      if (backgroundRequiredTools.has(toolName)) {
        if (args.run_in_background !== true) return denyBackgroundRequired(toolName)
        return undefined
      }

      // 3) 前台 terminal_send 会等提示符：要求后台（纯输入 submit:false 放行）。
      if (terminalForegroundTools.has(toolName) && args.run_in_background !== true && args.submit !== false) {
        return denyTerminalForeground(toolName)
      }

      // 4) shell 工具里的命令。
      if (!tools.has(toolName)) return undefined
      const command = extractCommand(args)
      if (command === undefined) return undefined
      // 已经是后台调用：放行（正是守卫要求的形态）。
      if (args.run_in_background === true) return undefined
      // 前台请求了超过预算的超时 ⇒ 要求改后台。
      const requestedTimeout = requestedWaitMs(args)
      if (requestedTimeout > options.foregroundTimeoutBudgetMs) return denyLongForeground(toolName, requestedTimeout, options.foregroundTimeoutBudgetMs)
      const hit = detectForegroundWait(command)
      if (hit !== undefined) return denyCommand(toolName, hit, command)
      // 5) 轮询：同一命令反复出现。
      return pollingReason(exec, command)
    } catch (error) {
      // 门禁内部错误按"放行"处理，绝不因为守卫自身问题挡住正常调用。
      try { trace(`superagent: guard fail-open（foreground-guard）tool=${typeof exec?.name === 'string' && exec.name !== '' ? exec.name : 'tool'} err=${String(error?.message ?? error).slice(0, 200)}`) } catch { /* 诊断不得影响激活 */ }
      return undefined
    }
  }

  return { guard, options, resetPolling: () => pollState.clear(), pollState }
}

/**
 * 安装前台等待守卫到 Host 的 `ctx.tools.guard`。
 * @param {any} ctx 插件 Host ctx
 * @param {object} [rawOptions] 见 DEFAULT_GUARD_OPTIONS
 * @returns {() => void} disposer（未安装/被禁用时返回空函数）
 */
export function installForegroundGuard(ctx, rawOptions) {
  const options = normalizeGuardOptions(rawOptions)
  const noop = () => {}
  if (!options.enabled) return noop
  const tools = (() => {
    try {
      // 属性访问优先：agent.ctx 调用时把 guard 装进该 agent 的 scope（plugin 只作用于
      // fwsuperagent 会话）；ctx.get 会拿 raw service → root scope（所有会话）。
      return ctx?.tools ?? ctx?.get?.('tools')
    } catch {
      return undefined
    }
  })()
  if (tools === undefined || typeof tools.guard !== 'function') {
    try {
      ctx?.logger?.warn?.('superagent: installForegroundGuard() skipped — ctx.tools.guard is unavailable')
    } catch {
      /* logger optional */
    }
    return noop
  }
  try {
    const { guard } = createForegroundGuard(options)
    const dispose = ctx.effect(() => tools.guard(guard), 'superagent.foreground-guard')
    try {
      ctx?.logger?.info?.(
        `superagent: foreground guard installed (tools=${options.tools.join(',')}, maxBlockingWaitMs=${options.maxBlockingWaitMs}, exempt=${options.exemptTools.length})`,
      )
    } catch {
      /* logger optional */
    }
    return typeof dispose === 'function' ? dispose : noop
  } catch (error) {
    try {
      ctx?.logger?.warn?.(`superagent: foreground guard registration failed: ${error instanceof Error ? error.message : String(error)}`)
    } catch {
      /* logger optional */
    }
    return noop
  }
}
