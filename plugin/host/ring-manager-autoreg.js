/**
 * ring-manager-autoreg.js — 建链体验修复 A3-1（2026-12-02）
 *
 * 作用（**纯函数**，零 IO / 零 `@deepseek-ai/*` import / 永不抛）：
 *   A3 新口径（lead 2026-12-02 确认；旧「会话名反查」口径作废）的**模式判定单一来源**：
 *   输入「链 + 环号 + rotation 模式（+ 当前会话 id）」⇒ 输出「该环是否要自动注册环总管、注册名是什么」。
 *   接线（建环同一事务内登记 + 会话来源/fail-soft 通知）归 A3-2（R2）；本文件
 *   ⛔ 不读写 state/events、⛔ 不调用 `perTicket.registerManagers`、⛔ 不碰 per-chain 路径。
 *
 * 判定口径（任务卡「A3 新口径」）：
 *   - 判定依据 = **链号 + 环号**两个事实；⛔ 不做会话名反查、⛔ 猜环号；
 *   - 非 per-ticket（per-chain / reuse / 其它）⇒ `{mode:'per-chain', action:'none', name:null, code:'mode-per-chain'}`
 *     **早退**（per-chain 分支零改动）；
 *   - per-ticket 且环号越界（<1 或 > 计划环总数）⇒ `action:'none'` + `code:'ring-out-of-range'`；
 *   - per-ticket 且同 ring 同 sessionId 已注册 ⇒ `action:'none'` + `code:'already-registered'`（幂等，调用方零写零事件）；
 *   - per-ticket 合法 ⇒ `{mode:'per-ticket', action:'register', name: perTicketManagerNameOf(chain, ring)}`；
 *   - 链/环号/模式/计划环总数任一不可得或非法 ⇒ `action:'none'` + 明确 code（⛔ 不猜）。
 *
 * 名字由 `perTicketManagerNameOf`（`manager-rotation.js`，含链短号归一化与 ≤32 截断语义）**唯一**决定，
 * 本文件 ⛔ 自行拼字符串、⛔ 复制该函数体。
 */

import { normalizeChainManagers, perTicketManagerNameOf, plannedRingTotalOf } from './manager-rotation.js'

/** `resolveRingManagerAutoRegister` 的返回代码（供接线层 trace / 测试断言；只读常量）。 */
export const RING_MANAGER_AUTOREG_CODES = Object.freeze({
  /** 非 per-ticket 模式 ⇒ 早退（per-chain 零改动）。 */
  modePerChain: 'mode-per-chain',
  /** 模式不可得/非法（缺失、空串、非字符串）⇒ ⛔ 不猜。 */
  modeUnknown: 'mode-unknown',
  /** 链不可得（缺失/非对象）⇒ ⛔ 不猜。 */
  chainMissing: 'chain-missing',
  /** 链号不可得（`chain.id` 非非空字符串）⇒ 判定依据缺一半。 */
  chainIdMissing: 'chain-id-missing',
  /** 环号不可得（undefined/null）⇒ ⛔ 不猜。 */
  ringMissing: 'ring-missing',
  /** 环号非法（非整数：字符串/小数/NaN）⇒ ⛔ 不猜、不做类型转换。 */
  ringInvalid: 'ring-invalid',
  /** 计划环总数不可得（`tasks`/`progress.total`/`ticketIds`/`rings`/`ringTotal` 都给不出正数）。 */
  ringTotalUnknown: 'ring-total-unknown',
  /** 环号越界（<1 或 > 计划环总数）。 */
  ringOutOfRange: 'ring-out-of-range',
  /** 同 ring 同 sessionId 已注册（幂等）。 */
  alreadyRegistered: 'already-registered',
  /** 防御兜底：入参畸形/内部异常 ⇒ 同样不注册（fail-soft；正常路径不应出现）。 */
  internalError: 'internal-error',
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** 文本归一（非字符串 ⇒ `''`；只 trim，不做其它改写）。 */
const textOf = (value) => (typeof value === 'string' ? value.trim() : '')

/**
 * 统一构造 `action:'none'` 返回体（`name` 恒为 null：未判定出注册名就不给名）。
 * @param {'per-ticket'|'per-chain'} mode
 * @param {string} code
 */
function noneOf(mode, code) {
  return { mode, action: 'none', name: null, code }
}

/**
 * 链的**计划环总数**（判定环号是否越界）。
 *
 * 单一来源仍是 `plannedRingTotalOf`（`tasks.length` ⇒ `progress.total` ⇒ `ticketIds.length`）；
 * 任务卡允许链上直接带「rings 或环总数」，故在它给不出正数时依次回退：
 *   `chain.rings` 数组长度 ⇒ `chain.ringTotal`。仍不可得 ⇒ `undefined`（调用方判 `ring-total-unknown`）。
 * @param {object} chain
 * @returns {number|undefined}
 */
function plannedTotalOf(chain) {
  const candidates = [plannedRingTotalOf(chain)]
  if (Array.isArray(chain?.rings) && chain.rings.length > 0) candidates.push(chain.rings.length)
  if (Number.isInteger(chain?.ringTotal) && chain.ringTotal > 0) candidates.push(chain.ringTotal)
  for (const total of candidates) {
    if (Number.isInteger(total) && total > 0) return total
  }
  return undefined
}

/**
 * A3 模式判定（纯函数，不写任何东西、永不抛）。
 *
 * @param {object} [input]
 * @param {object} [input.chain] 链快照（需 `id`；计划环总数取 `tasks`/`progress.total`/`ticketIds`/`rings`/`ringTotal`）
 * @param {number} [input.ring] 要建/要登记的环号（1-based）
 * @param {unknown} [input.mode] `settings.managerRotation` 原值（`per-ticket` 才继续判定）
 * @param {unknown} [input.sessionId] 当前在位/将要注册的会话 id（提供时做幂等判定；缺省则跳过幂等检查）
 * @returns {{mode:'per-ticket'|'per-chain', action:'register'|'none', name:string|null, code?:string}}
 *
 * 返回语义：
 *  - `register`：仅 per-ticket + 合法链/环号/计划内 + 未注册同会话；`name` = `perTicketManagerNameOf(chain, ring)`；
 *  - `none`：其余全部情形；`code` 见 `RING_MANAGER_AUTOREG_CODES`。
 *    `mode-unknown`/`internal-error` 的 `mode` 字段保守归到 `'per-chain'`（非 per-ticket 桶，含义=「不自动注册」）。
 *
 * ⚠ 保持旧导出形状（`{mode, action, name, code?}`，`code` 只在存在时出现）：环1 的 m120 断言逐字段相等，
 *   本函数 = 下面 detailed 的薄包装，**不改变任何既有返回值**（attempt3：attempt2 的按名反查导出已删除）。
 */
export function resolveRingManagerAutoRegister(input = {}) {
  const verdict = resolveRingManagerAutoRegisterDetailed(input)
  return { mode: verdict.mode, action: verdict.action, name: verdict.name, ...(verdict.code === undefined ? {} : { code: verdict.code }) }
}

/**
 * 同 `resolveRingManagerAutoRegister` 的内部实现（行为与环1 版本逐字一致）。
 * @param {object} [input] 同 `resolveRingManagerAutoRegister`
 * @returns {{mode: 'per-ticket'|'per-chain', action: 'register'|'none', name: string|null, code?: string}}
 */
function resolveRingManagerAutoRegisterDetailed(input = {}) {
  try {
    const rawMode = isObject(input) ? input.mode : undefined
    const mode = textOf(rawMode)
    if (mode === '') return noneOf('per-chain', RING_MANAGER_AUTOREG_CODES.modeUnknown)
    if (mode !== 'per-ticket') return noneOf('per-chain', RING_MANAGER_AUTOREG_CODES.modePerChain)

    const chain = isObject(input) ? input.chain : undefined
    if (!isObject(chain)) return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.chainMissing)
    if (textOf(chain.id) === '') return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.chainIdMissing)

    const ring = input.ring
    if (ring === undefined || ring === null) return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.ringMissing)
    if (!Number.isInteger(ring)) return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.ringInvalid)
    if (ring < 1) return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.ringOutOfRange)

    const plannedTotal = plannedTotalOf(chain)
    if (plannedTotal === undefined) return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.ringTotalUnknown)
    if (ring > plannedTotal) return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.ringOutOfRange)

    const sessionId = textOf(input.sessionId)
    if (sessionId !== '') {
      const existing = normalizeChainManagers(chain).find((row) => row.ring === ring && row.archivedAt === undefined)
      if (existing !== undefined && existing.sessionId === sessionId) {
        return noneOf('per-ticket', RING_MANAGER_AUTOREG_CODES.alreadyRegistered)
      }
    }

    return { mode: 'per-ticket', action: 'register', name: perTicketManagerNameOf(chain, ring) }
  } catch {
    return noneOf('per-chain', RING_MANAGER_AUTOREG_CODES.internalError)
  }
}

