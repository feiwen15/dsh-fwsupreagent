/**
 * gates.js — M4 完成门禁与证据（Host 半·纯逻辑；零 I/O 副作用，hashFile 除外）。
 *
 * 契约来源：
 * - `实现稿.md` §3.3（WorkerReport：done 必须 summary 非空 + 至少 1 条证据或测试结果）
 *   / §3.2（状态机：running → done 需门禁通过）/ §12（单测：门禁纯逻辑）/ §13 M4；
 * - `项目计划.md` §3.3（证据 sha256 + 验收命令、完成门禁）、M4「空报告不能标完成」；
 * - `analysis/04-t1-chain.md` §5.3/§5.4（T1 证据/验收语义：sha256 sidecar、`exit:N`、
 *   "机械校验不靠自述"、"完成门禁 ≥1 证据"）。
 *
 * 设计约束（与项目其它 Host 模块一致）：
 * - **零 `@deepseek-ai/*` import**：只用 `node:fs` / `node:crypto`，不碰 ctx；
 * - `evaluateCompletion` / `attachEvidence` 是**纯内存函数**（不读写文件、不抛），
 * 便于单测与在 `withState` 事务内调用；
 * - 只有 `hashFile` 做文件 I/O（读文件算 sha256 + bytes），失败返回 `{ok:false, code}`；
 * - `installGates(ctx, options)` 只做"挂载"（module 级单例 + 返回钩子表），
 * 真正的接线由 Lead 在 `index.js` 的 `onReport` done 分支完成（见 `docs/M4-gates.md`）。
 *
 * 门禁顺序（确定性）：
 * 空报告(empty-result) → 摘要(summary) → 证据(evidence) → 验收(acceptance)
 * 失败时 `code` = 第一个失败门禁码，`reasons` 收集**全部**失败原因（方便看板/通知一次说清）。
 * 成功时 `code === 'gate/pass'`。
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { isNonEmptyString } from './status-normalize.js'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

/** 完成门禁的稳定错误码（前端/通知/测试按码分支，不解析文案）。 */
export const GATE_CODES = Object.freeze({
  PASS: 'gate/pass',
  EMPTY_RESULT: 'gate/empty-result',
  SUMMARY: 'gate/summary',
  //  ①「执行者自行测试」代码级硬性化：result.tests 非空且每项 cmd+exit。
  TESTS: 'gate/tests',
  EVIDENCE: 'gate/evidence',
  ACCEPTANCE: 'gate/acceptance',
})

/** 证据项的稳定错误码（attachEvidence / hashFile 用）。 */
export const EVIDENCE_CODES = Object.freeze({
  BAD_PATH: 'evidence/bad-path',
  BAD_SHA256: 'evidence/bad-sha256',
  BAD_BYTES: 'evidence/bad-bytes',
  UNREADABLE: 'evidence/unreadable',
})

/** 默认门禁参数（M4 默认从严：完成必须有证据）。 */
export const DEFAULT_GATE_OPTIONS = Object.freeze({
  /** 是否要求 evidence 非空且每项合法（默认 true）。 */
  requireEvidence: true,
  /**
   * 是否要求 `result.tests` 非空且每项 `{cmd:非空字符串, exit:整数}`（默认 true）。
   * ——没跑测试不算完成。
   */
  requireTests: true,
  /** 结果摘要最少字符数（默认 10）。 */
  minSummaryChars: 10,
  /** ticket 带 acceptance 时是否要求 exit === 0（默认 true）。 */
  requireAcceptancePass: true,
})

/**
 * W2：门禁失败时给**可复制**的
 * `superagent_report` 模板（两类拒因各一份：tests 类 / evidence 类；失败文案可直接粘贴）。
 * 模板只做人读占位说明（`<...>`），复制后按实际命令/文件替换；字段口径与门禁检查一致：
 *  - tests 项：`{cmd: 非空字符串, exit: 整数, output?: 字符串}`；
 *  - evidence 项：`{path: 非空字符串, sha256: 16/64 hex, bytes: 非负整数}`（sha256/bytes 用 `hashFile()` 生成）。
 */
export const REPORT_TEMPLATES = Object.freeze({
  tests: 'tests:[{"cmd":"node --test --test-isolation=none plugin/test/<本批>.test.mjs","exit":0}]',
  evidence: 'evidence:[{"path":".superagent/tmp/<batch>/<file>","sha256":"<64位hex>","bytes":<非负整数>}]',
})

/** 允许的 sha256 表示长度：16 hex（短指针/看板摘要）或 64 hex（完整哈希）。 */
const SHA256_LENGTHS = Object.freeze([16, 64])
const HEX_RE = /^[0-9a-f]+$/i

// ---------------------------------------------------------------------------
// 小工具（不依赖外部）
// ---------------------------------------------------------------------------

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const asText = (value) => (typeof value === 'string' ? value : '')

/** 字符数（按 Unicode code point 计，"字"对中文/emoji 都合理）。 */
export function charCount(text) {
  return typeof text === 'string' ? [...text].length : 0
}

/**
 * 合法 sha256 表示：16 或 64 位十六进制（大小写不敏感）。
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidSha256(value) {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (!SHA256_LENGTHS.includes(text.length)) return false
  return HEX_RE.test(text)
}

/**
 * 归一化门禁参数（缺省/非法值回落默认，永不抛）。
 * @param {object} [raw]
 * @returns {{requireEvidence:boolean, requireTests:boolean, minSummaryChars:number, requireAcceptancePass:boolean}}
 */
export function normalizeGateOptions(raw) {
  const source = isObject(raw) ? raw : {}
  const minSummaryChars =
    Number.isInteger(source.minSummaryChars) && source.minSummaryChars > 0
      ? source.minSummaryChars
      : DEFAULT_GATE_OPTIONS.minSummaryChars
  return {
    requireEvidence: source.requireEvidence !== false,
    requireTests: source.requireTests !== false,
    minSummaryChars,
    requireAcceptancePass: source.requireAcceptancePass !== false,
  }
}

/** 从 state 里解析工单：ticket 参数可以是对象，也可以是 id 字符串。 */
function resolveTicket(state, ticketOrId) {
  if (isObject(ticketOrId) && isNonEmptyString(ticketOrId.id)) {
    const stored = isObject(state) && isObject(state.tickets) ? state.tickets[ticketOrId.id] : undefined
    return isObject(stored) ? stored : ticketOrId
  }
  if (typeof ticketOrId === 'string' && isObject(state) && isObject(state.tickets)) {
    const stored = state.tickets[ticketOrId]
    return isObject(stored) ? stored : undefined
  }
  return undefined
}

// ---------------------------------------------------------------------------
// 证据项校验 / 归一化
// ---------------------------------------------------------------------------

/**
 * 校验一条证据项（`{path, sha256, bytes}` 三件套）。
 * @param {unknown} item
 * @param {{requireSha256?:boolean}} [options] requireSha256=true 时 sha256 必填（evaluateCompletion 用）
 * @returns {{ok:true, value:{path:string, sha256:string|null, bytes:number|null, kind?:string}}|{ok:false, code:string, message:string}}
 */
export function normalizeEvidenceItem(item, options = {}) {
  if (!isObject(item)) {
    return { ok: false, code: EVIDENCE_CODES.BAD_PATH, message: '证据项必须是对象 {path, sha256, bytes}' }
  }
  if (!isNonEmptyString(item.path)) {
    return { ok: false, code: EVIDENCE_CODES.BAD_PATH, message: 'path 必须是非空字符串' }
  }
  const value = { path: item.path.trim(), sha256: null, bytes: null }

  if (item.sha256 !== undefined && item.sha256 !== null) {
    if (!isValidSha256(item.sha256)) {
      return {
        ok: false,
        code: EVIDENCE_CODES.BAD_SHA256,
        message: `sha256 必须是 16/64 位十六进制（收到 ${JSON.stringify(item.sha256)}）`,
      }
    }
    value.sha256 = String(item.sha256).trim().toLowerCase()
  } else if (options.requireSha256 === true) {
    return { ok: false, code: EVIDENCE_CODES.BAD_SHA256, message: 'sha256 必填（先用 hashFile() 计算）' }
  }

  if (item.bytes !== undefined && item.bytes !== null) {
    if (!Number.isInteger(item.bytes) || item.bytes < 0) {
      return {
        ok: false,
        code: EVIDENCE_CODES.BAD_BYTES,
        message: `bytes 必须是非负整数（收到 ${JSON.stringify(item.bytes)}）`,
      }
    }
    value.bytes = item.bytes
  } else if (options.requireBytes === true) {
    return { ok: false, code: EVIDENCE_CODES.BAD_BYTES, message: 'bytes 必填（先用 hashFile() 计算）' }
  }

  if (isNonEmptyString(item.kind)) value.kind = item.kind.trim()
  return { ok: true, value }
}

/**
 * 证据键（**key 的单一来源**）：**只按 path**（trim 后比较）。
 *
 * 写入侧「同一 path 的旧条目被新条目覆盖」= 键相同即替换，不新增槽位。
 * 只有「对象且 path 非空」的条目有键；字符串/非对象/无 path 的畸形项返回 undefined
 * ⇒ 不参与覆盖、原样保留。`flow-core#enrichEvidence` 直接调用 `mergeEvidenceByPath`（本函数是其唯一键源）。
 *
 * @param {unknown} item
 * @returns {string|undefined}
 */
export function evidenceKey(item) {
  if (!isObject(item) || !isNonEmptyString(item.path)) return undefined
  return item.path.trim()
}

/**
 * 按 path 覆盖合并（纯内存、不抛；`attachEvidence` 与 `flow-core#enrichEvidence` 共用）。
 *
 * 语义：
 * - 有键（对象且 path 非空）的条目：同 path 的**全部既有槽位**被**一条**新条目取代
 *   —— 新条目落在原**第一条**同 path 槽位的位置（顺序稳定、只留 1 条），其余同 path 旧槽位被收掉
 *   （旧槽位可能含脏的 `{path,note}` 或同 path 的其他 sha：全部随该 path 的重报一起消失）；
 *   无同 path 既有条目则追加。
 * - 无键的条目（字符串/非对象/无 path）：去重键 = `JSON.stringify(item)`，
 *   已有同形态条目则计 `duplicates` 跳过，否则原样追加；覆盖时**不吞掉**它们。
 * - `incoming` 条目原样写入，**不补算 sha256/bytes**（缺字段由 `evaluateCompletion` 拒）。
 * - 计数（契约定死，`attachEvidence` 原字段语义逐字不变）：
 *   - `added` = **纯新增条数**（新 path 追加 + 无键条目真正追加）；⛔ 不含被覆盖的条目；
 *   - `duplicates` = 因「同 path 且内容完全相同」（或无键条目重复）被跳过的条数；
 *   - `replaced` = `{path, from:{sha256,bytes}|null, to:{sha256,bytes}|null}[]`，**逐项可自证、顺序 = incoming 输入顺序**：
 *     每项 = 一次真实发生的覆盖（`from` = 被覆盖的旧条目，`to` = 写入的新条目；缺字段为 `null`）；
 *   - `replacedCount` = `replaced.length`（数字，供断言；与数组**同源**，不会漂移）；
 *   - `items` = 本次**实际写入**的条目（新增 + 覆盖，语义不变）。
 *   ⇒ 恒等式：`evidence.length === current.length + added - 被收掉的多余槽位数`。
 *
 * @param {unknown[]} current 既有证据数组
 * @param {unknown[]} incoming 新证据条目
 * @returns {{evidence:unknown[], added:number, replaced:Array<{path:string, from:{sha256:string|null,bytes:number|null}|null, to:{sha256:string|null,bytes:number|null}|null}>, replacedCount:number, duplicates:number, items:unknown[]}}
 */
export function mergeEvidenceByPath(current, incoming) {
  const base = Array.isArray(current) ? current : []
  const list = Array.isArray(incoming) ? incoming : []
  const evidence = [...base]
  const items = []
  const replaced = []
  let added = 0
  let duplicates = 0
  const seen = new Set()
  for (const entry of list) {
    const key = evidenceKey(entry)
    if (key === undefined) {
      const dedupe = safeJson(entry)
      if (seen.has(dedupe)) {
        duplicates++
        continue
      }
      seen.add(dedupe)
      evidence.push(entry)
      items.push(entry)
      added++
      continue
    }
    // 同 path ⇒ 覆盖第一条同 path 槽位、收掉其余同 path 旧槽位（脏条目/多 sha 一并消失）
    const hits = []
    for (let index = 0; index < evidence.length; index++) {
      if (evidenceKey(evidence[index]) === key) hits.push(index)
    }
    if (hits.length === 0) {
      evidence.push(entry)
      items.push(entry)
      added++
      continue
    }
    const hit = hits[0]
    const old = evidence[hit]
    if (hits.length === 1 && isObject(old) && safeJson(old) === safeJson(entry)) {
      duplicates++
      continue
    }
    evidence[hit] = entry
    for (let index = evidence.length - 1; index > hit; index--) {
      if (evidenceKey(evidence[index]) === key) evidence.splice(index, 1)
    }
    replaced.push({ path: key, from: evidenceFieldsOf(old), to: evidenceFieldsOf(entry) })
    items.push(entry)
  }
  return { evidence, added, replaced, replacedCount: replaced.length, duplicates, items }
}

/** 覆盖对照用：只取 `{sha256, bytes}`（缺字段 ⇒ null；⛔ 不补算）。 */
function evidenceFieldsOf(item) {
  const sha256 = isObject(item) && isNonEmptyString(item.sha256) ? item.sha256.trim() : null
  const bytes = isObject(item) && Number.isInteger(item.bytes) ? item.bytes : null
  return { sha256, bytes }
}

/** 稳定序列化（去重键用；失败不抛）。 */
function safeJson(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * 追加证据（纯内存；**同 path 覆盖**、其它 path 追加；不改其它字段、不抛）。
 *
 * 入参可以是单条或数组：`{path, sha256?, bytes?, kind?}`。
 * 让 `evaluateCompletion` 通过需要完整三件套：先用 `hashFile()` 算好 sha256/bytes 再追加。
 * 同 path 的旧条目被新条目**原位覆盖**（逐项记入 `replaced`：`{path, from, to}`；完全相同的条目计入 `duplicates` 不动）；
 * 校验失败时**不修改** ticket（原子语义）。
 *
 * @param {object} ticket 工单对象（会就地写 `ticket.evidence`）
 * @param {object|object[]} input 证据项（或数组）
 * @returns {{ok:true, evidence:object[], added:number, replaced:Array<{path:string, from:object|null, to:object|null}>, replacedCount:number, duplicates:number, items:object[]}
 *          |{ok:false, code:string, message:string, evidence:object[]}}
 */
export function attachEvidence(ticket, input) {
  const current = isObject(ticket) && Array.isArray(ticket.evidence) ? ticket.evidence : []
  if (!isObject(ticket)) {
    return { ok: false, code: EVIDENCE_CODES.BAD_PATH, message: 'attachEvidence: ticket 必须是对象', evidence: current }
  }
  const list = Array.isArray(input) ? input : isObject(input) ? [input] : []
  if (list.length === 0) {
    return {
      ok: false,
      code: EVIDENCE_CODES.BAD_PATH,
      message: 'attachEvidence: 需要 {path, sha256, bytes} 或非空数组',
      evidence: current,
    }
  }

  // 先整体校验，全部合法才追加（避免"部分成功"造成半条证据）。
  const normalized = []
  for (let index = 0; index < list.length; index++) {
    const checked = normalizeEvidenceItem(list[index])
    if (checked.ok !== true) {
      return {
        ok: false,
        code: checked.code,
        message: `证据 #${index} 无效：${checked.message}`,
        evidence: current,
      }
    }
    normalized.push(checked.value)
  }

  const merged = mergeEvidenceByPath(current, normalized)
  ticket.evidence = merged.evidence
  return {
    ok: true,
    evidence: merged.evidence,
    added: merged.added,
    replaced: merged.replaced,
    replacedCount: merged.replacedCount,
    duplicates: merged.duplicates,
    items: merged.items,
  }
}

// ---------------------------------------------------------------------------
// 工作基线声明校验（并发基线可见性 B2；纯内存、零 I/O、永不抛）
// ---------------------------------------------------------------------------

/** 工作基线门禁码（**新增门禁码，不是事件 kind**；⛔ 不进 `GATE_CODES` 的 6 项，m4-gates 有其码断言）。 */
export const WORK_BASELINE_CODE = 'gate/work-baseline'

/**
 * 文件锁机制 W4「闸 2」门禁码（[按要求]；**门禁码不是事件 kind**，先例同上）：
 * `superagent_report(state=done)` 的 `files[]` 含**别人正持锁**的文件 ⇒ 拒绝 done。
 * ⚠ 只防「带着别人的锁交付」，⛔ 防不住文件已被改坏（报告期才拦）。
 */
export const WRITE_LOCK_CODE = 'gate/write-lock'

/** 本环只认 **64 位** hex sha256（⛔ 16/32 位一律拒；与 `isValidSha256` 的证据口径不同，故意独立）。 */
const WORK_BASELINE_SHA64_RE = /^[0-9a-fA-F]{64}$/

/**
 * 目标文件口径（秘书 Q1 裁定，B2/B3 **同口径**，写死这一处）：
 * `contextRefs` 中的可写产品文件（`.js/.mjs/.md/.json/.yml`），排除证据目录 `.superagent/tmp/` 与 `state.json`；
 * 工作区外绝对路径**纳入但只读**；比较一律走 `pathKeyOf`（Win 大小写不敏感）。
 */
const WORK_BASELINE_TARGET_SUFFIXES = Object.freeze(['.js', '.mjs', '.md', '.json', '.yml'])
const WORK_BASELINE_EXCLUDED_PREFIXES = Object.freeze(['.superagent/tmp/'])
const WORK_BASELINE_EXCLUDED_BASENAMES = Object.freeze(['state.json'])
/** 目标文件 `missing[]` 回报上限（与 contextRead 的 40 同口径）。 */
const WORK_BASELINE_MAX_REPORTED = 40

/** 与 `context-refs.js#normalizeRefText` 同口径：统一 `/`、去 `./` 前缀、trim（该函数未导出，此处同式实现）。 */
function normalizeBaselinePathText(value) {
  const text = asText(value).trim().replace(/\\/g, '/')
  return text.replace(/^\.\//, '')
}

/** 与 `context-refs.js#pathKeyOf` 同口径（Win 大小写不敏感）。 */
function workBaselinePathKey(value) {
  const text = normalizeBaselinePathText(value)
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** ISO 8601 字符串 → 毫秒（`mtime`/`readAt` 只收 ISO 字符串，⛔ 不收数字时间戳；不可解析 ⇒ undefined）。 */
function isoMsOf(value) {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (text === '') return undefined
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? ms : undefined
}

/**
 * 是否「目标文件」（秘书 Q1 口径）：
 * 后缀 `.js/.mjs/.md/.json/.yml`（大小写不敏感）+ 非 `.superagent/tmp/` 前缀 + 非 `state.json`。
 * @param {unknown} path
 * @returns {boolean}
 */
export function isWorkBaselineTarget(path) {
  const text = normalizeBaselinePathText(path)
  if (text === '') return false
  const key = workBaselinePathKey(text)
  const base = key.slice(key.lastIndexOf('/') + 1)
  if (WORK_BASELINE_EXCLUDED_BASENAMES.includes(base)) return false
  const lowered = text.toLowerCase()
  if (WORK_BASELINE_EXCLUDED_PREFIXES.some((prefix) => lowered === prefix.slice(0, -1) || lowered.startsWith(prefix))) return false
  if (lowered.includes('/.superagent/tmp/')) return false
  return WORK_BASELINE_TARGET_SUFFIXES.some((suffix) => lowered.endsWith(suffix))
}

/**
 * 取本票的「目标文件」清单（`pathKeyOf` 去重；票没有声明 ⇒ `[]`）。
 * 来源：`ticket.contextRefsResolved[].absolutePath` 优先；该数组缺失时回退 `ticket.contextRefs[]` 文本。
 * @param {object} ticket 票对象
 * @returns {string[]} 目标文件路径（保持声明顺序）
 */
export function workBaselineTargetsOf(ticket) {
  const t = isObject(ticket) ? ticket : {}
  const keys = []
  const paths = []
  const push = (value) => {
    if (typeof value !== 'string' || value.trim() === '') return
    if (!isWorkBaselineTarget(value)) return
    const key = workBaselinePathKey(value)
    if (keys.includes(key)) return
    keys.push(key)
    paths.push(value.trim())
  }
  const resolved = Array.isArray(t.contextRefsResolved) ? t.contextRefsResolved : []
  if (resolved.length > 0) {
    for (const row of resolved) {
      if (!isObject(row)) continue
      push(typeof row.absolutePath === 'string' && row.absolutePath.trim() !== '' ? row.absolutePath : row.ref)
    }
    return paths
  }
  const refs = Array.isArray(t.contextRefs) ? t.contextRefs : []
  for (const row of refs) push(row)
  return paths
}

/**
 * 并发基线可见性 B2：**工作基线声明**校验（纯函数；零 I/O、永不抛）。
 *
 * 规则（顺序）：
 * 1. **缺省放行**：`report.workBaseline` 为 `undefined`/`null`/非对象 ⇒ `{ok:true, enforced:false}`。
 *    🔴 硬要求：`m109` 文本兜底路径永远带不出该字段，一拒就全红。
 * 2. **形状校验**：`files[].{path,sha256(64hex),mtime(ISO),readAt(ISO)}` / `drifted[].{path,expectedSha,actualSha(64hex)}`；
 *    `files` 必须是数组且每项合法（空数组合法）。
 * 3. **`readAt` 不早于派单时刻**：基准 = `ticket.flow.dispatchedAt`（`apply-wire-4.js:2415` 派发时写）；
 *    `readAt < dispatchedAt` ⇒ 拒；**相等视为通过**（只拒"明显在派单前"）。
 *    `flow.dispatchedAt` 缺失/不可解析 ⇒ **fail-open**（放行 + `baseline/anchor-missing` 原因回显）。
 * 4. **覆盖目标文件**：`files[].path` 必须覆盖 `workBaselineTargetsOf(ticket)` 全部项；
 *    缺覆盖 ⇒ 拒并列出 `missing[]`（≤40）。票无目标文件 ⇒ `{ok:true, enforced:true, targets:0}`（不拒）。
 * 5. **`drifted` 不参与判定**（本环只做声明与校验；自动比对属 B3 ✅/⛔ 不因 drifted 拒）。
 *
 * @param {{ticket?:object, report?:object}} [input]
 * @returns {{ok:boolean, code:string, enforced:boolean, reasons:string[], computed:object,
 *            missing?:string[], targets?:string[]}}
 */
export function evaluateWorkBaseline(input = {}) {
  const i = isObject(input) ? input : {}
  const report = isObject(i.report) ? i.report : {}
  const ticket = isObject(i.ticket) ? i.ticket : {}
  const raw = report.workBaseline
  const targets = workBaselineTargetsOf(ticket)
  const anchorRaw = isObject(ticket.flow) ? ticket.flow.dispatchedAt : undefined
  const anchorMs = isoMsOf(anchorRaw)
  const computed = {
    declaredFiles: 0,
    declaredDrifted: 0,
    targets: targets.length,
    anchorAt: typeof anchorRaw === 'string' ? anchorRaw : null,
    anchorMs: anchorMs ?? null,
  }
  // 1) 缺省放行（硬要求；文本兜底路径永远带不出该字段）。
  if (!isObject(raw)) {
    return { ok: true, code: WORK_BASELINE_CODE, enforced: false, reasons: [], computed }
  }
  const reasons = []
  const files = Array.isArray(raw.files) ? raw.files : []
  const drifted = Array.isArray(raw.drifted) ? raw.drifted : []
  computed.declaredFiles = files.length
  computed.declaredDrifted = drifted.length
  if (raw.files !== undefined && raw.files !== null && !Array.isArray(raw.files)) {
    reasons.push('workBaseline.files：必须是数组 [{path, sha256, mtime, readAt}]')
  }
  if (raw.drifted !== undefined && raw.drifted !== null && !Array.isArray(raw.drifted)) {
    reasons.push('workBaseline.drifted：必须是数组 [{path, expectedSha, actualSha}]')
  }
  // 2) 形状校验（逐项；⛔ 部分合法不算通过）。
  const declared = []
  for (let index = 0; index < files.length; index++) {
    const row = files[index]
    if (!isObject(row)) {
      reasons.push(`workBaseline.files[${index}]：必须是对象 {path, sha256, mtime, readAt}`)
      continue
    }
    const problems = []
    const path = asText(row.path).trim()
    if (path === '') problems.push('path 必须是非空字符串')
    if (!WORK_BASELINE_SHA64_RE.test(asText(row.sha256).trim())) problems.push('sha256 必须是 64 位十六进制（本批只认 64 位；16/32 位一律拒）')
    if (isoMsOf(row.mtime) === undefined) problems.push('mtime 必须是 ISO 8601 字符串（如 2026-12-02T14:23:21.477Z；⛔ 不收数字时间戳）')
    if (isoMsOf(row.readAt) === undefined) problems.push('readAt 必须是 ISO 8601 字符串（如 2026-12-02T14:23:21.477Z；⛔ 不收数字时间戳）')
    if (problems.length > 0) {
      reasons.push(`workBaseline.files[${index}]（${path === '' ? '<无 path>' : path}）无效：${problems.join('；')}`)
      continue
    }
    declared.push({ path, readAt: asText(row.readAt).trim(), readAtMs: isoMsOf(row.readAt) })
  }
  for (let index = 0; index < drifted.length; index++) {
    const row = drifted[index]
    if (!isObject(row)) {
      reasons.push(`workBaseline.drifted[${index}]：必须是对象 {path, expectedSha, actualSha}`)
      continue
    }
    const problems = []
    if (asText(row.path).trim() === '') problems.push('path 必须是非空字符串')
    if (!WORK_BASELINE_SHA64_RE.test(asText(row.expectedSha).trim())) problems.push('expectedSha 必须是 64 位十六进制')
    if (!WORK_BASELINE_SHA64_RE.test(asText(row.actualSha).trim())) problems.push('actualSha 必须是 64 位十六进制')
    if (problems.length > 0) reasons.push(`workBaseline.drifted[${index}] 无效：${problems.join('；')}`)
  }
  // 3) readAt 不早于派单时刻（相等通过；anchor 缺失 ⇒ fail-open + 原因回显）。
  if (anchorMs === undefined) {
    reasons.push('baseline/anchor-missing：本票缺少可解析的 `flow.dispatchedAt`（老票/合成票）⇒ 派单时刻校验 fail-open 放行（未比较 readAt）')
  } else {
    for (const row of declared) {
      if (row.readAtMs < anchorMs) {
        reasons.push(`workBaseline.files（${row.path}）：readAt=${row.readAt} 早于派单时刻 flow.dispatchedAt=${asText(anchorRaw).trim()} ⇒ 该读取发生在派单之前，不能证明「动手前再读一次」`)
      }
    }
  }
  // 4) 覆盖本票目标文件（票无目标文件 ⇒ 不拒）。
  const declaredKeys = new Set(declared.map((row) => workBaselinePathKey(row.path)))
  const missing = []
  for (const target of targets) {
    if (!declaredKeys.has(workBaselinePathKey(target))) missing.push(target)
  }
  computed.missingCount = missing.length
  if (missing.length > 0) {
    reasons.push(`workBaseline.files：漏声明 ${missing.length}/${targets.length} 个目标文件（contextRefs 口径）：${missing.slice(0, 8).join('、')}${missing.length > 8 ? '…' : ''}`)
  }
  // 5) drifted 不参与判定：只回显计数。
  const hard = reasons.filter((row) => !row.startsWith('baseline/anchor-missing'))
  return {
    ok: hard.length === 0,
    code: WORK_BASELINE_CODE,
    enforced: true,
    reasons,
    computed,
    ...(missing.length > 0 ? { missing: missing.slice(0, WORK_BASELINE_MAX_REPORTED) } : { missing: [] }),
    targets: targets.slice(0, WORK_BASELINE_MAX_REPORTED),
  }
}

// ---------------------------------------------------------------------------
// 文件哈希
// ---------------------------------------------------------------------------

/**
 * 计算文件的 sha256（hex）+ 字节数；失败返回 `{ok:false, code, message}`，永不抛。
 *
 * @param {string} filePath 绝对路径或相对当前进程 cwd 的路径（调用方负责 resolve）
 * @param {{fs?:{readFileSync:Function}, createHash?:Function}} [deps] 测试注入用；缺省用 node:fs / node:crypto
 * @returns {{ok:true, path:string, sha256:string, bytes:number}|{ok:false, code:string, message:string}}
 */
export function hashFile(filePath, deps = {}) {
  if (!isNonEmptyString(filePath)) {
    return { ok: false, code: EVIDENCE_CODES.BAD_PATH, message: 'hashFile: filePath 必须是非空字符串' }
  }
  const fsImpl = isObject(deps) && deps.fs ? deps.fs : { readFileSync }
  const hashFactory = isObject(deps) && typeof deps.createHash === 'function' ? deps.createHash : createHash
  try {
    const buffer = fsImpl.readFileSync(filePath)
    const sha256 = hashFactory('sha256').update(buffer).digest('hex')
    const bytes = buffer !== null && typeof buffer === 'object' && typeof buffer.length === 'number'
      ? buffer.length
      : Buffer.byteLength(String(buffer))
    return { ok: true, path: String(filePath), sha256, bytes }
  } catch (error) {
    const reason = isObject(error) && isNonEmptyString(error.code) ? error.code : String(error?.message ?? error)
    return {
      ok: false,
      code: EVIDENCE_CODES.UNREADABLE,
      message: `hashFile: 读不到 ${String(filePath)}（${reason}）`,
    }
  }
}

// ---------------------------------------------------------------------------
// 完成门禁
// ---------------------------------------------------------------------------

/** 解析工单上的验收声明：优先 `ticket.acceptance`，其次对象形态的 `ticket.task.acceptance`。 */
function acceptanceOf(ticket) {
  if (isObject(ticket?.acceptance)) return ticket.acceptance
  if (isObject(ticket?.task) && isObject(ticket.task.acceptance)) return ticket.task.acceptance
  return undefined
}

/**
 * 完成门禁（纯内存；不读写文件、不抛）。
 *
 * 规则（M4，按顺序）：
 * 1. **empty-result**：`ticket.result` 缺失/不是对象/为空对象 ⇒ 拒绝（空报告不能标完成）；
 * 2. **summary**：`result.summary` 必须是非空字符串且 ≥ `minSummaryChars` 字（默认 10）；
 * 3. **tests**（`requireTests !== false`，默认 true）：
 *    `result.tests` 必须是非空数组，且**每项**都满足 `{cmd: 非空字符串, exit: 整数}`（`output` 可选字符串）；
 * 4. **evidence**（`requireEvidence !== false`）：`ticket.evidence` 非空，且**每项**都满足
 *    `{path: 非空字符串, sha256: 16/64 hex, bytes: 非负整数}`；
 * 5. **acceptance**（`requireAcceptancePass !== false`）：若工单声明了 `acceptance:{cmd,exit}`，
 * 则必须是 `{cmd: 非空字符串, exit: 0}`；未声明 acceptance 视为不要求。
 *
 * @param {object} state 状态文档（ticket 传 id 时用于解析；传对象时可传 null）
 * @param {object|string} ticketOrId 工单对象或工单 id
 * @param {object} [options] 见 DEFAULT_GATE_OPTIONS
 * @returns {{ok:boolean, code:string, reasons:string[],
 *            checks:{summary:object, tests:object, evidence:object, acceptance:object, result:object}}}
 */
export function evaluateCompletion(state, ticketOrId, options) {
  const opts = normalizeGateOptions(options)
  const checks = {
    result: { ok: false },
    summary: { ok: false, chars: 0, min: opts.minSummaryChars },
    tests: { ok: false, required: opts.requireTests, count: 0, invalid: 0 },
    evidence: { ok: false, required: opts.requireEvidence, count: 0, invalid: 0 },
    acceptance: { ok: true, required: opts.requireAcceptancePass, present: false, exit: null, cmd: null },
  }
  const reasons = []
  const finish = (code) => ({ ok: reasons.length === 0, code, reasons, checks })

  const ticket = resolveTicket(state, ticketOrId)
  if (!isObject(ticket)) {
    reasons.push('ticket：工单不存在或不可解析，无法评估完成门禁')
    return finish(GATE_CODES.EMPTY_RESULT)
  }

  // 1) 空报告
  const result = ticket.result
  if (!isObject(result) || Object.keys(result).length === 0) {
    reasons.push('empty-result：工单没有 result（空报告不能标完成），至少要有结果摘要')
    return finish(GATE_CODES.EMPTY_RESULT)
  }
  checks.result = { ok: true }

  // 2) 摘要
  const summary = asText(result.summary).trim()
  const chars = charCount(summary)
  checks.summary = { ok: chars >= opts.minSummaryChars, chars, min: opts.minSummaryChars }
  if (chars < opts.minSummaryChars) {
    reasons.push(`summary：结果摘要至少 ${opts.minSummaryChars} 字（当前 ${chars} 字）`)
  }

  // 3) 自行测试（①：执行者必须交回"跑过的命令 + 退出码"）
  if (opts.requireTests) {
    const tests = Array.isArray(result.tests) ? result.tests : []
    let invalid = 0
    for (let index = 0; index < tests.length; index++) {
      const item = tests[index]
      if (!isObject(item)) {
        invalid++
        reasons.push(`tests：第 ${index} 项必须是对象 {cmd, exit}（可能带 output）`)
        continue
      }
      const problems = []
      if (!isNonEmptyString(item.cmd)) problems.push('cmd 必须是非空字符串')
      if (!Number.isInteger(item.exit)) problems.push(`exit 必须是整数（收到 ${JSON.stringify(item.exit)}）`)
      if (item.output !== undefined && item.output !== null && typeof item.output !== 'string') problems.push('output 必须是字符串（可选）')
      if (problems.length > 0) {
        invalid++
        // W2：无效项也给可复制模板（拒因可直接按模板改正后重报）。
        reasons.push(`tests：第 ${index} 项无效（${problems.join('；')}）；可复制模板：${REPORT_TEMPLATES.tests}`)
      }
    }
    const ok = tests.length > 0 && invalid === 0
    checks.tests = { ok, required: true, count: tests.length, invalid }
    if (tests.length === 0) {
      // W2：失败文案带可复制 report 模板（tests 类）+ 字段说明。
      reasons.push(`tests：完成需要至少 1 条测试/命令记录 {cmd: 非空字符串, exit: 整数}（先真跑验收命令，再 superagent_report 交回）；可复制模板：${REPORT_TEMPLATES.tests}（cmd=实际跑的完整命令，exit=真实退出码；多条测试就多写几项；output 可选）`)
    }
  } else {
    checks.tests = { ok: true, required: false, count: Array.isArray(result.tests) ? result.tests.length : 0, invalid: 0 }
  }

  // 4) 证据
  if (opts.requireEvidence) {
    const evidence = Array.isArray(ticket.evidence) ? ticket.evidence : []
    let invalid = 0
    for (let index = 0; index < evidence.length; index++) {
      const checked = normalizeEvidenceItem(evidence[index], { requireSha256: true, requireBytes: true })
      if (checked.ok !== true) {
        invalid++
        // W2：无效项也给可复制模板（拒因可直接按模板改正后重报）。
        reasons.push(`evidence：证据 #${index} 无效（${checked.message}）；可复制模板：${REPORT_TEMPLATES.evidence}`)
      }
    }
    const ok = evidence.length > 0 && invalid === 0
    checks.evidence = { ok, required: true, count: evidence.length, invalid }
    if (evidence.length === 0) {
      // W2：失败文案带可复制 report 模板（evidence 类）+ 字段说明。
      reasons.push(`evidence：完成需要至少 1 条证据 {path: 非空字符串, sha256: 16/64 hex, bytes: 非负整数}；用 hashFile() 生成后 attachEvidence()；可复制模板：${REPORT_TEMPLATES.evidence}（path=证据文件相对路径，sha256=hashFile() 结果，bytes=文件字节数）`)
    }
  } else {
    checks.evidence = { ok: true, required: false, count: Array.isArray(ticket.evidence) ? ticket.evidence.length : 0, invalid: 0 }
  }

  // 5) 验收
  if (opts.requireAcceptancePass) {
    const acceptance = acceptanceOf(ticket)
    if (acceptance === undefined) {
      checks.acceptance = { ok: true, required: false, present: false, exit: null, cmd: null }
    } else {
      const cmd = isNonEmptyString(acceptance.cmd) ? acceptance.cmd.trim() : ''
      const exit = acceptance.exit
      const wellFormed = cmd !== '' && Number.isInteger(exit)
      const exitOk = wellFormed && exit === 0
      checks.acceptance = { ok: exitOk, required: true, present: true, exit: Number.isInteger(exit) ? exit : null, cmd: cmd || null }
      if (!wellFormed) {
        reasons.push('acceptance：验收声明非法，需要 {cmd: 非空字符串, exit: 整数}')
      } else if (exit !== 0) {
        reasons.push(`acceptance：验收未通过（exit=${exit}，要求 0）`)
      }
    }
  }

  // 门禁码 = 顺序上第一个失败项（summary → tests → evidence → acceptance）。
  let code = GATE_CODES.PASS
  if (checks.summary.ok !== true) code = GATE_CODES.SUMMARY
  else if (checks.tests.ok !== true) code = GATE_CODES.TESTS
  else if (checks.evidence.ok !== true) code = GATE_CODES.EVIDENCE
  else if (checks.acceptance.ok !== true) code = GATE_CODES.ACCEPTANCE
  return finish(code)
}

// ---------------------------------------------------------------------------
// 安装 / 钩子表（可选）
// ---------------------------------------------------------------------------

/** 钩子名（index.js onReport 的 done 分支按名字取用；只此一个）。 */
export const GATE_HOOKS = Object.freeze(['beforeDone'])

/**
 * 创建一个 gates 实例（带默认 options 的绑定函数 + 钩子表）。
 * @param {object} [options] 见 DEFAULT_GATE_OPTIONS
 */
export function createGates(options) {
  const normalized = normalizeGateOptions(options)
  /** 绑定默认 options；extra 可逐次覆盖。 */
  const boundEvaluate = (state, ticketOrId, extra) =>
    evaluateCompletion(state, ticketOrId, isObject(extra) ? { ...normalized, ...extra } : normalized)
  return {
    options: normalized,
    evaluateCompletion: boundEvaluate,
    attachEvidence,
    hashFile,
    /** 钩子表：Lead 在 `onReport` done 分支调用 `hooks.beforeDone(state, ticket)`。 */
    hooks: Object.freeze({ beforeDone: boundEvaluate }),
  }
}

/** module 级单例（installGates 写入；Lead/index.js 可 getInstalledGates() 取用）。 */
let installedGates

/**
 * 安装完成门禁（可选；只做挂载，不做 I/O 副作用）。
 *
 * - 返回 `createGates(options)` 实例（含 `hooks.beforeDone`）；
 * - 若 ctx 提供 `ctx.effect`（cordis），注册 disposer 清理单例；否则静默跳过；
 * - **不**改 ctx 服务、不注册工具：真正的接线点在 `index.js` 的 `onReport`（见 docs/M4-gates.md）。
 *
 * @param {any} ctx 插件 Host ctx（可为空对象；不可用时不报错）
 * @param {object} [options]
 * @returns {{options:object, evaluateCompletion:Function, attachEvidence:Function, hashFile:Function, hooks:object}}
 */
export function installGates(ctx, options) {
  const gates = createGates(options)
  installedGates = gates
  try {
    if (ctx && typeof ctx.effect === 'function') {
      ctx.effect(
        () => () => {
          if (installedGates === gates) installedGates = undefined
        },
        'superagent.gates',
      )
    }
  } catch {
    /* ctx 不完整/宿主拒绝：门禁仍是纯函数，安装失败不影响使用 */
  }
  return gates
}

/** 取当前安装的 gates 实例（未安装返回 undefined）。 */
export function getInstalledGates() {
  return installedGates
}

/** 清空单例（仅供单测隔离使用）。 */
export function resetInstalledGates() {
  installedGates = undefined
}
