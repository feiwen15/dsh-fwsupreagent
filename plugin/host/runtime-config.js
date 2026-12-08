/**
 * runtime-config.js — 早期版本 / 0.6.26：配置生效（config 优先 > board settings > 默认）。
 * 早期版本 / 0.6.27：新增项目管理三键——
 *  - `workspaceAnnouncementPath`（默认 `.superagent/公告.md`）：per-workspace 项目公告路径；
 *  - `workspaceAnnouncementWorkers`（默认 false）：公告是否也注入 worker 面；
 *  - `installApprovalGate`（默认 false）：安装审批门开关（true ⇒ review.installRequest /
 *    chain_start.installApproval 生效，环结束暂停 awaiting-install-approval）。
 * 早期版本 A2：并发配置接线——
 *  - `maxConcurrentWorkers`：**兼容/读数**槽位值。settings 层优先读设置 API 正式扁平键 `maxConcurrent`，
 * 旧嵌套 `limits.maxConcurrentWorkers`/旧扁平 `maxConcurrentWorkers` 降为兼容回退；
 * 派发闸门**不再用它做全局硬限**（插件不额外加全局并发上限，全局=平台 maxActiveSubagents 物理天花板）。
 *  - `maxConcurrentPerLead`（默认 8，范围 1–8）：**每会话（lead/总管）** 同时下辖执行者上限；
 * 按 `parentSessionId` 分组计数（实现见 `host/concurrency.js`），超限新票保持 queued（deferred）。
 *  - `wait.noForegroundWait`（默认 true）：guard 是否禁止前台等待（false ⇒ 放行 blocking 工具）。
 *  - `executor.deliveryRequirements`（默认沿用现有交付要求文案）：worker 任务卡「交付要求」。
 *
 * 来源优先级：apply(config) 的显式值 > workspace `.superagent/settings.json` > DEFAULT_RUNTIME_CONFIG。
 * 零 @deepseek-ai import；永不抛。
 */
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { DEFAULT_ANNOUNCEMENT_PATH } from './announcement.js'
import { DEFAULT_MAX_CONCURRENT_PER_LEAD, normalizePerLeadLimit } from './concurrency.js'
import { textOf } from './status-normalize.js'
import { SUPERAGENT_DIR } from './workspace-root.js'

/** 现有交付要求默认文案（与 workers.js DEFAULT_DELIVERY 对齐；配置缺省时保持原文本）。 */
export const DEFAULT_DELIVERY_REQUIREMENTS = '完成后报告：改了哪些文件、测试命令与结果、风险点、未完成项；完成后停下等待审查，不自动合并、不替用户做审查决定。并行优先：能并行的子任务/验证尽量并行（串行只用于真实依赖），长任务先起以最快完成。'

export const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  // 兼容/读数槽位（✅ E2：settings 扁平正式键 maxConcurrent 优先；旧 limits.maxConcurrentWorkers 兼容回退）。
  // ⛔ 不作插件全局硬限：派发闸门=每会话 maxConcurrentPerLead + 平台 maxActiveSubagents 物理天花板。
  // 缺省值 8 = 每会话上限默认（不再保留旧「默认 1」= 默认串行）；全局不额外封顶。
  maxConcurrentWorkers: DEFAULT_MAX_CONCURRENT_PER_LEAD,
  // E6：每会话（lead/总管）同时下辖执行者上限（默认 8；设置 API 可调 1–8，写后即生效）。
  maxConcurrentPerLead: DEFAULT_MAX_CONCURRENT_PER_LEAD,
  noForegroundWait: true,
  deliveryRequirements: DEFAULT_DELIVERY_REQUIREMENTS,
  // 早期版本：项目管理三键（per-workspace 公告 + 安装审批门；默认关闭/通用）。
  workspaceAnnouncementPath: DEFAULT_ANNOUNCEMENT_PATH,
  workspaceAnnouncementWorkers: false,
  installApprovalGate: false,
})

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const positiveInt = (value) => (Number.isInteger(value) && value > 0 ? value : undefined)
/** 从嵌套/扁平 settings 里读一个键（兼容 `limits.maxConcurrentWorkers` 与 `maxConcurrentWorkers`）。 */
function readSetting(settings, path, flatKeys = []) {
  if (!isObject(settings)) return undefined
  let node = settings
  for (const part of path.slice(0, -1)) {
    node = isObject(node) ? node[part] : undefined
  }
  const leaf = node !== null && typeof node === 'object' ? node[path[path.length - 1]] : undefined
  if (leaf !== undefined) return leaf
  for (const key of flatKeys) if (settings[key] !== undefined) return settings[key]
  return undefined
}

/**
 * 归一生效配置：config 优先，其次 settings，最后默认。
 * @param {{config?:object, settings?:object}} [input]
 */
export function resolveRuntimeConfig(input = {}) {
  const source = isObject(input) ? input : {}
  const config = isObject(source.config) ? source.config : {}
  const settings = isObject(source.settings) ? source.settings : {}
  const configLimits = isObject(config.limits) ? config.limits : {}
  const configWait = isObject(config.wait) ? config.wait : {}
  const configExecutor = isObject(config.executor) ? config.executor : {}
  // E2：settings 层**优先设置 API 正式扁平键 `maxConcurrent`**，旧 `limits.maxConcurrentWorkers`
  // 与旧扁平 `maxConcurrentWorkers` 降为兼容回退（apply config 的显式值仍最高）。
  // ⛔ 该值只作兼容/读数（scope 槽位等）；派发闸门不再用它做全局硬限（E6：全局=平台容量）。
  const maxConcurrentWorkers = positiveInt(configLimits.maxConcurrentWorkers)
    ?? positiveInt(config.maxConcurrentWorkers)
    ?? positiveInt(config.maxConcurrent)
    ?? positiveInt(settings.maxConcurrent)
    ?? positiveInt(readSetting(settings, ['limits', 'maxConcurrentWorkers'], ['maxConcurrentWorkers']))
    ?? DEFAULT_RUNTIME_CONFIG.maxConcurrentWorkers
  // E6：每会话并发上限（默认 8、范围 1–8；非法/超范围 ⇒ 归一回落 8，fail-soft 不抛）。
  // 打回修（attempt2，审阅建议 4）：settings 层**优先扁平正式键 `maxConcurrentPerLead`**，旧嵌套
  // `limits.maxConcurrentPerLead` 降为兼容回退（与 E2 `maxConcurrent` 同口径：旧 limits 键不得覆盖正式键）。
  const maxConcurrentPerLead = normalizePerLeadLimit(
    config.maxConcurrentPerLead
    ?? configLimits.maxConcurrentPerLead
    ?? positiveInt(settings.maxConcurrentPerLead)
    ?? readSetting(settings, ['limits', 'maxConcurrentPerLead']),
  )
  const noForegroundRaw = configWait.noForegroundWait
    ?? config.noForegroundWait
    ?? readSetting(settings, ['wait', 'noForegroundWait'], ['noForegroundWait'])
  const noForegroundWait = typeof noForegroundRaw === 'boolean' ? noForegroundRaw : DEFAULT_RUNTIME_CONFIG.noForegroundWait
  const delivery = textOf(configExecutor.deliveryRequirements)
    || textOf(config.deliveryRequirements)
    || textOf(readSetting(settings, ['executor', 'deliveryRequirements'], ['deliveryRequirements']))
    || DEFAULT_RUNTIME_CONFIG.deliveryRequirements
  // 早期版本：项目管理三键（config 显式值 > settings > 默认）。
  const announcementPath = textOf(config.workspaceAnnouncementPath)
    || textOf(readSetting(settings, ['workspace', 'announcementPath'], ['workspaceAnnouncementPath']))
    || DEFAULT_RUNTIME_CONFIG.workspaceAnnouncementPath
  const workersRaw = config.workspaceAnnouncementWorkers
    ?? readSetting(settings, ['workspace', 'announcementWorkers'], ['workspaceAnnouncementWorkers'])
  const workspaceAnnouncementWorkers = typeof workersRaw === 'boolean' ? workersRaw : DEFAULT_RUNTIME_CONFIG.workspaceAnnouncementWorkers
  const gateRaw = config.installApprovalGate
    ?? readSetting(settings, ['install', 'approvalGate'], ['installApprovalGate'])
  const installApprovalGate = typeof gateRaw === 'boolean' ? gateRaw : DEFAULT_RUNTIME_CONFIG.installApprovalGate
  return {
    maxConcurrentWorkers,
    maxConcurrentPerLead,
    noForegroundWait,
    deliveryRequirements: delivery,
    workspaceAnnouncementPath: announcementPath,
    workspaceAnnouncementWorkers,
    installApprovalGate,
  }
}

/** 读 workspace `.superagent/settings.json`（只读；缺失/损坏 ⇒ {}；永不抛）。 */
export async function readWorkspaceSettings(workspace, deps = {}) {
  try {
    const readFileFn = typeof deps.readFile === 'function' ? deps.readFile : readFile
    const raw = await readFileFn(join(workspace, SUPERAGENT_DIR, 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 同步读 workspace `.superagent/settings.json`（D6：R2 新增；供同步路径逐次现读 settings，
 * 如 `prompt-layers.js` 解析 `promptLayersBudgetBytes`——改后下一次注入/写入/看板即生效，无需缓存）。
 * 缺失/损坏/不可读 ⇒ `{}`；**永不抛**。
 * @param {string} workspace
 * @param {{readFileSync?:Function}} [deps]
 * @returns {object}
 */
export function readWorkspaceSettingsSync(workspace, deps = {}) {
  try {
    const readFileFn = typeof deps.readFileSync === 'function' ? deps.readFileSync : readFileSync
    const raw = readFileFn(join(workspace, SUPERAGENT_DIR, 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw)
    return isObject(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 派发是否应 defer（纯函数；running 数 ≥ 上限 ⇒ true）。
 *
 * E2-2 [兼容保留]：语义与旧版一致（legacy 调用方/既有测试不回归）；**每会话闸门**用
 * `concurrency.js#evaluateDispatchGate`（两者不混用；插件派发不再以本函数做全局硬限）。
 */
export function shouldDeferDispatch(runningWorkers, maxConcurrentWorkers) {
  const running = Number.isInteger(runningWorkers) ? runningWorkers : 0
  const limit = positiveInt(maxConcurrentWorkers) ?? DEFAULT_RUNTIME_CONFIG.maxConcurrentWorkers
  return running >= limit
}
