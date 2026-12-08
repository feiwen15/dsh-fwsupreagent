// O2-R1 纯移动：本文件内容自 plugin/index.js 原样外移（源锚 407–645，2026-12-02 现盘）。
// ⛔ 不改函数体/常量值/默认值；index.js 侧经 re-export 保持入口导出面不变。
// 本模块导出 = 原 index 导出名 + 供 index/兄弟模块 import 的原内部名（后者不进 index 导出面）。

import { appendFileSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'
import { sha256Of as layerBlockHash } from './prompt-layers.js'
import { TMP_DIR, workspaceKeyOf } from './workspace-root.js'

/**
 * 早期版本 / 0.6.31 Ring1 [C]：诊断 trace **按工作区分离**（`<workspace>/.superagent/tmp/plugin-apply.log`）。
 *
 * 背景（早期版本-chain-plan §1 C + lead 裁决 ⑤）：旧实现 `DEFAULT_DEV_LOG` 硬编码本仓库路径 ⇒ 任何
 * 工作区（如 godot）的插件 trace 都混写进本工作区文件，诊断串台。
 *
 * 口径：
 *  - `apply(ctx,{applyLogPath})` 注入优先（测试隔离；m29-1 语义不变）⇒ 所有 trace（含 traceAt）都写注入文件；
 *  - 未注入时 = **内存 ring buffer（≤500 行）** → 首个权威 workspace 解析后 flush 到
 *    `<workspace>/.superagent/tmp/plugin-apply.log`；之后 trace 直达该文件；
 *  - `traceAt(workspace,line)`：装饰/派单/看板等**已知工作区**的路径直达对应工作区文件；
 *  - **不写工作区外、不写 `~/.dsh`**：未解析工作区前不写盘（buffer 满丢最旧并记 dropped 计数）。
 */
const TRACE_DIR = TMP_DIR
const TRACE_FILE = 'plugin-apply.log'
/** ring buffer 上限（行）。 */
const TRACE_BUFFER_LIMIT = 500

/** 注入的 trace 路径（测试/多实例）；undefined ⇒ 按工作区。 */
export let DEV_LOG
/** 当前权威工作区（trace 落点；未解析 ⇒ undefined）。 */
let traceWorkspacePath
/** 未解析前缓冲的 trace 行。 */
const traceBuffer = []
/** buffer 溢出丢弃的行数（flush 时写一行说明）。 */
let traceDropped = 0
/** S03 测试专用：`appendTraceLine` 的滚动注入点（null ⇒ 真实 `maybeRotateTrace`）。 */
let traceRotateOverride = null

/** `<workspace>/.superagent/tmp/plugin-apply.log`（workspace 非法 ⇒ undefined）。 */
function traceFileOf(workspace) {
  try {
    if (typeof workspace !== 'string' || workspace.trim() === '') return undefined
    return join(workspace, TRACE_DIR, TRACE_FILE)
  } catch {
    return undefined
  }
}

/** 写一行到指定文件（失败吞掉；诊断绝不打断激活）。 */
function appendTraceLine(file, line) {
  try {
    if (typeof file !== 'string' || file === '') return
    mkdirSync(dirname(file), { recursive: true })
    // S03（C-20261204-149）：写前先按大小滚动（照抄 journal.js:57-81 的 maybeRotate 范式）。
    // 双保险：maybeRotateTrace 自身 try/catch 永不抛；这里再包一层 try/catch，
    // 保证“滚动诊断自身不许抛”——任何滚动异常都只跳过滚动，下面的 append 照常落盘。
    try {
      ;(traceRotateOverride === null ? maybeRotateTrace : traceRotateOverride)(file)
    } catch {
      /* rotation is best-effort: never let it break the trace write */
    }
    appendFileSync(file, `${new Date().toISOString()} ${line}\n`, 'utf8')
  } catch {
    /* diagnostics must never break activation */
  }
}

/**
 * S03（C-20261204-149）：trace 日志滚动阈值与保留份数（照抄 journal.js:22-23 的
 * `JOURNAL_MAX_BYTES`/`JOURNAL_KEEP` 范式，只换成本负载的值）。
 * 定案来源：`_tmp/fix-s98/S02S03-design.md` §2.3 D3 —— 选 16 MiB 而非 journal 的 1MB：
 * 实测 trace ≈3MB/天，1MB/KEEP=3 只留不到 1 天诊断历史。
 */
export const TRACE_ROTATE_MAX_BYTES = 16 * 1024 * 1024
export const TRACE_ROTATE_KEEP = 3

/** 拆 `<stem><ext>`（`plugin-apply.log` ⇒ `{stem:'plugin-apply', ext:'.log'}`）。 */
function traceStemPartsOf(file) {
  const base = basename(file)
  const ext = extname(base)
  return { stem: ext === '' ? base : base.slice(0, base.length - ext.length), ext }
}

/** 归档文件名：`<stem>.<ts><ext>`（同目录；`ts` 已把 `:`/`.` 换成 `-`）。 */
function traceArchiveNameOf(file, ts) {
  const { stem, ext } = traceStemPartsOf(file)
  return `${stem}.${ts}${ext}`
}

/**
 * 归档文件的严格匹配正则（锚定 escaped stem/ext）。
 * ⛔ 红线（design §2.3）：不要照抄 journal.js:70 的 `/^journal\..+\.jsonl$/` —— 过宽。
 * 对 trace 用宽松的 `/^plugin-apply\..+\.log$/` 会误删现盘 `plugin-apply.migrated-20261201T153240Z.log`
 * 等迁移文件（迁移戳无连字符 `20261201T153240Z`，严格正则天然排除）。
 */
function traceArchiveRegexOf(file) {
  const { stem, ext } = traceStemPartsOf(file)
  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`^${escape(stem)}\\.\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d{3}Z(?:-p\\d+)?${escape(ext)}$`)
}

/**
 * S03：按大小滚动单个 trace 文件（`<file>` > TRACE_ROTATE_MAX_BYTES ⇒ rename 成带戳归档，
 * 只保留最近 TRACE_ROTATE_KEEP 个**本机制带戳归档**）。
 * 语义：只移不删主文件（⛔ truncate / ⛔ unlink 主文件）；双写场景两个文件各自独立滚动。
 * **永不抛**：任何 stat/rename/unlink 错误只跳过，返回 `{rotated:false, error}`。
 * @param {string} file
 * @param {{statSync?:Function,renameSync?:Function,readdirSync?:Function,unlinkSync?:Function,now?:Function}} [fsImpl]
 *   测试注入点（默认 node:fs）；`now` 注入归档时间戳（默认 `new Date()`）。
 * @returns {{rotated:boolean, file?:string, pruned?:string[], error?:string, bytes?:number}}
 */
export function maybeRotateTrace(file, fsImpl = {}) {
  try {
    if (typeof file !== 'string' || file === '') return { rotated: false }
    const statFn = typeof fsImpl.statSync === 'function' ? fsImpl.statSync : statSync
    const renameFn = typeof fsImpl.renameSync === 'function' ? fsImpl.renameSync : renameSync
    const readdirFn = typeof fsImpl.readdirSync === 'function' ? fsImpl.readdirSync : readdirSync
    const unlinkFn = typeof fsImpl.unlinkSync === 'function' ? fsImpl.unlinkSync : unlinkSync
    let info
    try {
      info = statFn(file)
    } catch {
      return { rotated: false }
    }
    if (!info || typeof info.size !== 'number' || info.size <= TRACE_ROTATE_MAX_BYTES) {
      return { rotated: false, bytes: info?.size }
    }
    const dir = dirname(file)
    const nowFn = typeof fsImpl.now === 'function' ? fsImpl.now : () => new Date()
    const ts = nowFn().toISOString().replace(/[:.]/g, '-')
    // 同一毫秒内二次滚动 ⇒ 加 `-p<n>` 后缀避免覆盖已存在的归档（正则允许该后缀）。
    const archiveRe = traceArchiveRegexOf(file)
    const names = readdirFn(dir).filter((name) => archiveRe.test(name))
    let archive = traceArchiveNameOf(file, ts)
    for (let n = 2; names.includes(archive) && n < 1000; n += 1) archive = traceArchiveNameOf(file, `${ts}-p${n}`)
    renameFn(file, join(dir, archive))
    const pruned = []
    const archives = readdirFn(dir).filter((name) => archiveRe.test(name)).sort()
    while (archives.length > TRACE_ROTATE_KEEP) {
      const oldest = archives.shift()
      try {
        unlinkFn(join(dir, oldest))
        pruned.push(oldest)
      } catch {
        /* best-effort：删不掉就留着，下轮再试 */
      }
    }
    return { rotated: true, file: archive, pruned, bytes: info.size }
  } catch (error) {
    // 诊断自身绝不抛（rename 被其它进程句柄占用等）⇒ 跳过滚动，append 照常。
    return { rotated: false, error: String(error) }
  }
}

/** 把未解析期的 buffer flush 到目标文件（只 flush 一次；空 buffer 不写盘）。 */
function flushTraceBuffer() {
  const file = DEV_LOG !== undefined ? DEV_LOG : traceFileOf(traceWorkspacePath)
  if (typeof file !== 'string' || file === '') return 0
  if (traceBuffer.length === 0) return 0
  const lines = traceBuffer.splice(0)
  if (traceDropped > 0) {
    appendTraceLine(file, `trace buffer overflow: dropped ${traceDropped} earliest line(s) while workspace unresolved`)
    traceDropped = 0
  }
  for (const line of lines) appendTraceLine(file, line)
  return lines.length
}

// [入口语义·勿删] 0 外部引用属预期：DSH 插件入口/测试桩按名取用（早期版本盘点 g1-index §2.1），非死代码。
// 语义：入口 API——首个权威 workspace 解析后设置 trace 落点（同值幂等）；删除会破坏入口契约/测试可断言性。
/**
 * 设置 trace 工作区（首个权威 workspace 解析后调用；同值幂等）。
 * 导出：测试桩按名驱动 trace 落点（生产由 `apply` 内 onAuthoritative 调用）。
 * @param {string} workspace
 * @returns {boolean} 是否发生了切换
 */
export function setTraceWorkspace(workspace) {
  try {
    if (typeof workspace !== 'string' || workspace.trim() === '') return false
    const next = workspace.trim()
    if (traceWorkspacePath === next) {
      flushTraceBuffer()
      return false
    }
    traceWorkspacePath = next
    flushTraceBuffer()
    return true
  } catch {
    return false
  }
}

/** 当前 trace 落点（诊断/测试：`{injected, workspace, buffered, dropped}`）。 */
export function traceStateOf() {
  return {
    injected: typeof DEV_LOG === 'string' ? DEV_LOG : null,
    workspace: typeof traceWorkspacePath === 'string' ? traceWorkspacePath : null,
    buffered: traceBuffer.length,
    dropped: traceDropped,
  }
}

/**
 * 工作区 trace 标签：`<目录名>#<8 位路径哈希>`。
 * 目的：trace 行可跨工作区 grep 定位，同时**不在行内写本机绝对路径**；
 * 目录名保留原大小写（可读），哈希用 canonical 工作区键
 * （`workspaceKeyOf`：去尾分隔符/分隔符统一/Windows 小写）⇒ 同一工作区标签稳定。
 * @param {string} workspace
 * @returns {string} 非法 workspace ⇒ ''
 */
export function traceWorkspaceLabelOf(workspace) {
  try {
    const value = typeof workspace === 'string' ? workspace.trim() : ''
    if (value === '') return ''
    const key = workspaceKeyOf(value)
    if (key === '') return ''
    const name = basename(value)
    const digest = layerBlockHash(key).slice(0, 8)
    return `${name === '' ? 'workspace' : name}#${digest}`
  } catch {
    return ''
  }
}

/** 行内是否已有 `workspace=` 字段（避免重复追加）。 */
function hasWorkspaceFieldOf(line) {
  return /(^|\s)workspace=/.test(line)
}

/**
 * 给 trace 行补 `workspace=<label>`（已有 workspace 字段 / workspace 非法 ⇒ 原样返回）。
 * `'-'` 表示「首个权威工作区尚未解析」。
 * @param {string} line
 * @param {string} [workspace]
 * @returns {string}
 */
function withWorkspaceFieldOf(line, workspace) {
  try {
    const text = typeof line === 'string' ? line : String(line ?? '')
    if (workspace === '-') return hasWorkspaceFieldOf(text) ? text : `${text} workspace=-`
    if (typeof workspace !== 'string' || workspace.trim() === '') return text
    if (hasWorkspaceFieldOf(text)) return text
    const label = traceWorkspaceLabelOf(workspace)
    return label === '' ? text : `${text} workspace=${label}`
  } catch {
    return typeof line === 'string' ? line : ''
  }
}

/** 当前主 trace 落点文件（注入路径 > 已解析工作区；undefined ⇒ 仍在 ring buffer）。 */
function primaryTraceFileOf() {
  try {
    if (typeof DEV_LOG === 'string') return DEV_LOG
    return traceFileOf(traceWorkspacePath)
  } catch {
    return undefined
  }
}

/** 两个日志路径是否同一落点（Windows 路径不区分大小写）。 */
function sameTracePathOf(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a === '' || b === '') return false
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * Append one dev-trace line（注入路径 > 工作区文件 > ring buffer）；failures are swallowed.
 *
 * 可选第二参 `workspace`：行内补 `workspace=<label>`，并把同一行**双写**到该工作区日志
 * （主落点 + 已知工作区落点；同一文件只写一次）。用途：hook 异常/关键装配的 payload 已带
 * 工作区，而进程级主落点可能是另一个工作区（跨工作区诊断）。
 * 注入 `applyLogPath` 时仍**只写注入文件**（测试隔离/旧契约不变）。
 * @param {string} line
 * @param {string} [workspace] 已知工作区；`'-'` = 尚未解析出工作区（只加字段，不双写）
 */
export function trace(line, workspace) {
  try {
    const text = withWorkspaceFieldOf(line, workspace)
    const primary = primaryTraceFileOf()
    if (typeof primary === 'string') {
      appendTraceLine(primary, text)
    } else {
      traceBuffer.push(text)
      if (traceBuffer.length > TRACE_BUFFER_LIMIT) {
        traceBuffer.shift()
        traceDropped += 1
      }
    }
    if (typeof DEV_LOG === 'string') return
    if (typeof workspace !== 'string' || workspace === '' || workspace === '-') return
    const secondary = traceFileOf(workspace)
    if (typeof secondary !== 'string') return
    if (typeof primary === 'string' && sameTracePathOf(primary, secondary)) return
    appendTraceLine(secondary, text)
  } catch {
    /* diagnostics must never break activation */
  }
}

/**
 * 早期版本 [C]：**已知工作区**路径直达 trace（装饰/派单/看板/里程碑等已有 workspace 参数的调用点用）。
 * 注入 applyLogPath 时优先写注入文件（测试隔离），否则写 `<workspace>/.superagent/tmp/plugin-apply.log`；
 * workspace 非法 ⇒ 回落到全局 trace（buffer/当前工作区）。
 * 行内补 `workspace=<label>`（已有 workspace 字段则不重复）；⛔ 不写本机绝对路径。
 * @param {string} workspace
 * @param {string} line
 */
export function traceAt(workspace, line) {
  try {
    const text = withWorkspaceFieldOf(line, workspace)
    if (typeof DEV_LOG === 'string') {
      appendTraceLine(DEV_LOG, text)
      return
    }
    const file = traceFileOf(workspace)
    if (typeof file === 'string') {
      appendTraceLine(file, text)
      return
    }
    trace(line, workspace)
  } catch {
    /* diagnostics must never break activation */
  }
}

/**
 * S03（C-20261204-149）[需求外新增｜理由：定向测试需要在 `--test-isolation=none` 下把
 * `appendTraceLine` 里的自动滚动短暂关掉，去验证“不滚动”与“滚动抛错不影响 append”两条判据；
 * 生产不会调用，默认 null＝走真实滚动，不改变任何既有行为]：
 * 测试专用滚动注入点（`null` ⇒ `maybeRotateTrace`）。
 * @param {Function|null} fn
 */
export function setTraceRotateForTest(fn) {
  traceRotateOverride = typeof fn === 'function' ? fn : null
}

/**
 * 测试专用：重置模块级 trace 状态（清 buffer/注入路径/工作区），避免 `--test-isolation=none`
 * 下跨测试污染（生产不会调用）。
 */
export function resetTraceState() {
  DEV_LOG = undefined
  traceWorkspacePath = undefined
  traceBuffer.splice(0)
  traceDropped = 0
  traceRotateOverride = null
}

/**
 * O2-R1 [需求外新增｜理由：ESM import 绑定只读，O2-plan R1 边界例外]：
 * index `apply()` 原直写模块内 `DEV_LOG`（`applyLogPath` 注入）的 setter 桥。
 * 语义 = 原 index 内 `DEV_LOG = path`（只赋本模块级变量；不新增状态、不改变 trace 行为）。
 * @param {string|undefined} path
 */
export function setTraceDevLog(path) {
  DEV_LOG = path
}

/**
 * 审阅门开关（插件内常量；配置化留 P1）。
 * 固定五步第 ② 步「总管审阅」：默认 **开**。
 * 关闭（测试/兼容用）时，链工单 done 走旧路径（门禁 → 落档 → done → advance）。
 */
export const REVIEW_ENABLED = true

/** 审阅打回上限：同一工单最多 3 次尝试；第 3 次仍被打回 ⇒ 工单 failed + 链 paused。 */
export const MAX_REVIEW_ATTEMPTS = 3
