/**
 * board.js — M3 看板后端（Host 平面 HTTP API + workspace 级设置 + action 分发）。
 *
 * 目标（M3 / 实现稿 §9、docs/M2.5-现场记录）：给浏览器侧看板（client.js）一个
 * 只读快照 + 少量操作的 HTTP 面；设置持久化到 `<workspace>/.superagent/settings.json`。
 *
 * 真实宿主 API（早期 从 asar `dsh-host-webserver/lib/index.js` 实读，不是猜）：
 *   ```js
 *   const server = ctx.get('webServer')            // Cordis service 'webServer'
 *   const dispose = server.register({
 *     kind: 'exact' | 'prefix',
 *     path: '/superagent/api/board',
 *     handler(request, response),                  // node:http (req,res)；拥有完整响应生命周期
 *     // 或 resource(request, peer) => Response     // Fetch 风格，但 HTTP 下只服务 GET/HEAD
 *   })                                             // 返回 disposer；同一 (kind,path) 重复注册会 throw
 *   server.getOrigin()                             // e.g. http://127.0.0.1:3080（端口绑定后）
 *   ```
 *   README：`dsh-host-webserver/README.zh.md:59-67`；实现：`lib/index.js:375-395`（register）、
 *   `:427-442`（readResource）、`:459-469`（handler 分发）。Electron 走 file:// + IPC，
 * 不保证有 webServer —— 所以本模块探测 `ctx.get('webServer')`，缺失时只降级返回
 *   `{ok:false, code:'web-unavailable'}`，不抛。
 *
 * 设计约束：
 * - 零 `@deepseek-ai/*` import；只 `node:*` + 本地 host 模块 + `ctx.*`。
 * - 数据组装是纯函数 `buildBoardSnapshot(state, deps)`；action 分发是纯函数
 *   `dispatchAction(action, payload, deps)`（便于单测；IO 由 deps 注入）。
 * - 所有 HTTP handler 不抛：内部异常 → 500 JSON `{ok:false,code,message}`。
 * - 早期版本 [E]判据**显式排除** `_tmp/plugin-apply.log`（插件 append-only 诊断 trace，
 * 非业务写入；该文件不参与看板/工单数据，也不作为验收证据）。
 * - 复用现有模块（tickets/chain/workers/memory），不复制状态机逻辑。
 *
 * 早期版本 / 0.6.11：快照曾新增**顶层 `followups`**（推荐待办数据源）。
 * 早期版本 / F9-E E2：followups 机制退役 ⇒ **面板移除「推荐待办」区**，
 * 快照**不再下发**顶层 `followups`（rows/summary/needsUser）、`counts.followups*`、链行 followups
 * 与 `chains.followupsSummary`；旧账本行只经工具（deprecated 只读）查看，后续迁移归档后删除。
 * 快照其余形状仍是**只增字段**（向后兼容），`BOARD_SCHEMA_VERSION` 不 bump。
 *
 * @module dsh-fwsupreagent/host/board
 */

import { open, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
// 早期版本 R3：产物清理设置视图 + 面板整理视图/人工入口。
import { artifactRetentionViewOf } from './artifact-retention.js'
import { panelOrganizeViewOf } from './panel-organize.js'
// 早期版本 R2 D1：参考文档「打开」= 同源只读预览端点 —— 纯路径归一/越界判定/类型判定来自
// reference-docs.js（单一来源，Node 侧可直接单测；本文件只做 HTTP 路由 + 只读文件响应）。
import { FILE_PREVIEW_MAX_BYTES, isPathInside, previewTypeOf, resolvePreviewPath } from './reference-docs.js'
// 早期版本 A1 / E7；早期版本 T7：参考文档「打开」
// = **Windows 系统默认关联**（无关联走 OS 原生「打开方式」选择器；⛔ 不硬编码任何应用）。
// 路径复核（containment 复用 file-preview）/ 不安全扩展名拒绝 / opener（execFile + args 数组，
// ⛔ 不拼 shell 字符串）全部来自 open-file.js；本文件只做 HTTP 路由 + 状态码映射。
import { isUnsafeOpenExtension, openWorkspaceFile, resolveExistingWorkspaceFile } from './open-file.js'
import { SUPERAGENT_DIR, workspaceKeyOf } from './workspace-root.js'
// 早期 R2：内存水位**比例阈值 + 本机临时覆盖** 5 键的默认值与范围 **单一来源**=`host/memory-watch.js`
// （S14 拆分后由 `host/board-settings.js` 消费，本文件不再直接使用）。
// G2b-1（概念收敛批 R3）：总管上下文阈值两键的**默认值/范围单一来源**=`host/manager-context-guard.js`
// （同上：S14 拆分后由 `host/board-settings.js` 消费，本文件不再直接使用）。
// 2026-12-03 补漏 P2（用户口径「环按实际 worker 产生」）：进度总数单一来源
// —— 原先 board 直接取 `tasks.length`，与 `chain_status` 的 `plannedRingTotalOf` 是两套实现，
// 旧链/异常链下可能不一致（当前等价）。改为复用同一函数，消除第二套来源。
import { plannedRingTotalOf } from './manager-rotation.js'
// S14 拆分：settings 层与其底层原语迁至 board-settings.js（单一来源）；本文件按需导入，
// 同时以同名 re-export 对外保持既有契约（见下方 re-export 块）。
import {
  BOARD_ACTIONS,
  BoardError,
  DEFAULT_SETTINGS,
  NON_SCHEMA_SETTING_KEYS,
  SETTINGS_RULES,
  codeOf,
  fail,
  isObject,
  loadSettings,
  mergeSettings,
  messageOf,
  mirrorMaxConcurrent,
  nowOf,
  perSessionConcurrencyReadingOf,
  readPlatformSubagentCapacity,
  readPlatformSubagentMaxDepth,
  saveSettings,
  settingsPathOf,
  workspacePathOf,
} from './board-settings.js'
// S14 拆分 S2a：行投影/活动快照迁至 board-snapshot.js（单一来源）；本文件按需导入，
// 同时以同名 re-export 对外保持既有契约（见下方 re-export 块）。
import {
  BOARD_SCHEMA_VERSION,
  MAX_SNAPSHOT_ROWS,
  ageMsOf,
  buildActivitySnapshot,
  buildBoardSnapshot,
  buildScopesSnapshot,
  chainRow,
  chainTaskMetaDriftOf,
  countRunningWorkersInRows,
  includeArchivedOf,
  isLiveWorkerRow,
  latestIso,
  lifecycleStateOfWorkerRow,
  pausedReasonLabelOf,
  readLastEventAt,
  readScopeSources,
  rowBelongsToWorkspace,
  sortRows,
  ticketRow,
  waitKindOfChain,
  waitKindOfTicket,
  workerRowForBoard,
} from './board-snapshot.js'


/**
 * 工作区路径归一（resolve + 分隔符统一 + Windows 大小写不敏感 + 去尾分隔符）；失败 ⇒ ''。
 * 早期版本 R5-L：实现收口到 `host/workspace-root.js#workspaceKeyOf`（单一来源）；
 * 本文件保留**同名 re-export** ⇒ 既有调用方（`m31` / host 内 `sameWorkspace`/`rowBelongsToWorkspace`）契约不变。
 */
export { workspaceKeyOf }

// ---------------------------------------------------------------------------
// S14 拆分（2026-12-04）：settings 层已迁至 `host/board-settings.js`。
// 本文件保留**同名 re-export** ⇒ 既有调用方（index.js / apply-wire-* / audit-pure /
// settings-catalog / tools-main / 129 个测试）的 import 契约与行为**逐字不变**。
// ---------------------------------------------------------------------------
export {
  BOARD_ACTIONS,
  DEFAULT_SETTINGS,
  NON_SCHEMA_SETTING_KEYS,
  SETTINGS_RULES,
  loadSettings,
  mergeSettings,
  readPlatformSubagentCapacity,
  readPlatformSubagentMaxDepth,
  saveSettings,
  settingsPathOf,
} from './board-settings.js'

// ---------------------------------------------------------------------------
// S14 拆分 S3（2026-12-04）：HTTP 层 + 鉴权 + action 分发 已迁至 `host/board-http.js`。
// 本文件保留**同名 re-export** ⇒ 既有调用方（index.js / apply-wire-5 / 129 个测试）契约不变。
// ---------------------------------------------------------------------------
export { BOARD_BASE_PATH, dispatchAction, installBoard } from './board-http.js'

// ---------------------------------------------------------------------------
// S14 拆分 S2a：行投影/活动快照已迁至 `host/board-snapshot.js`。
// 本文件保留**同名 re-export** ⇒ 既有调用方契约不变。
// ---------------------------------------------------------------------------
export {
  MANAGER_PREPARING_STALE_MS,
  buildActivitySnapshot,
  buildBoardSnapshot,
  buildScopeCard,
  buildScopesSnapshot,
  chainRow,
  countRunningWorkersInRows,
  readScopeSources,
  ticketRow,
} from './board-snapshot.js'

/**
 * 早期版本：两个工作区路径是否同一个（大小写不敏感；任一为空 ⇒ false）。
 * @param {unknown} left
 * @param {unknown} right
 */
export function sameWorkspace(left, right) {
  const a = workspaceKeyOf(left)
  const b = workspaceKeyOf(right)
  return a !== '' && b !== '' && a === b
}

// ---------------------------------------------------------------------------
// S14 拆分：followup 只读视图（纯模块 `followup-view.js`）同名 re-export。
// 既有调用方（m34/m42/m30 等）契约不变；实现始终单一来源 = followup-view.js。
// ---------------------------------------------------------------------------
export {
  FOLLOWUP_LIST_VIEW_LIMIT,
  FOLLOWUP_LIST_VIEW_MAX_BYTES,
  FOLLOWUP_SOURCE_BADGE_MAX,
  buildFollowupListView,
  followupRow,
  followupSourceBadge,
  summarizeFollowupRows,
} from './followup-view.js'
